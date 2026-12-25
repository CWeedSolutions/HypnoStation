#include "fourphase_model.h"

// v4: the 50 kHz pulse producer and interrupt path are latency-critical; build this file for speed, not size.
#pragma GCC optimize ("O2")
#if defined(ARDUINO)
// Run the 50 kHz producer / ISR / updater from zero-wait-state SRAM (copied at boot by the startup code, see
// ".RamFunc" in custom_variants/focstim_v4/ldscript.ld) instead of wait-stated flash shared with the ISRs.
#define FOCSTIM_HOT_FN __attribute__((section(".RamFunc"), noinline))
#define FOCSTIM_CPU_HZ SystemCoreClock
#else
#define FOCSTIM_HOT_FN
#define FOCSTIM_CPU_HZ 170000000UL
#endif

#include "bsp/bsp.h"

#if defined(BSP_ENABLE_FOURPHASE)

#include "foc_utils.h"
#include "utils.h"
#include <algorithm>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif
using std::min;
using std::max;

static inline uint32_t read_cpu_cycle_counter() {
#if defined(ARDUINO) && defined(DWT)
    return DWT->CYCCNT;
#else
    static uint32_t s_host_sim_cycles = 0;
    s_host_sim_cycles += 120u; // Deterministic non-zero cycle step for host unit tests
    return s_host_sim_cycles;
#endif
}

// Producer hot-loop helpers: only the real (or imaginary) part of a complex product is needed per channel,
// so compute it directly (2 multiplies) instead of a full std::complex multiply, which GCC otherwise lowers to an
// out-of-line call into the NaN/Inf-safe __mulsc3 library routine (~70 calls per 20 us sample with 3 voices +
// harmonics -> "Producer too slow"). All operands are finite (validated before the pulse).
__attribute__((always_inline)) static inline float re_mul(const Complex& a, const Complex& b) {
    return a.real() * b.real() - a.imag() * b.imag();
}
__attribute__((always_inline)) static inline float im_mul(const Complex& a, const Complex& b) {
    return a.real() * b.imag() + a.imag() * b.real();
}
__attribute__((always_inline)) static inline Complex cmul(const Complex& a, const Complex& b) {
    return Complex(re_mul(a, b), im_mul(a, b));
}
__attribute__((always_inline)) static inline Complex cscale(const Complex& a, float k) {
    return Complex(a.real() * k, a.imag() * k);
}

static inline void feed_watchdog_safe() {
#if defined(ARDUINO) && defined(BOARD_FOCSTIM_V4)
    BSP_FeedWatchdog();
#endif
}

static inline void halt_in_safe_error_loop() {
    while (1) {
        BSP_DisableOutputs();
#if defined(ARDUINO) && defined(BOARD_FOCSTIM_V4)
        BSP_SetBoostEnable(false);
        BSP_FeedWatchdog();
        delay(50);
#endif
    }
}

void FourphaseModel::init(std::function<void(FOCError)> emergency_stop_fn) {
    this->emergency_stop_fn = emergency_stop_fn;

#if defined(ARDUINO) && defined(CoreDebug) && defined(DWT)
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
#endif

    z1 = MODEL_IMPEDANCE_INIT;
    z2 = MODEL_IMPEDANCE_INIT;
    z3 = MODEL_IMPEDANCE_INIT;
    z4 = MODEL_IMPEDANCE_INIT;
    phase_IQ_avg_1 = z1 / std::abs(z1) * 0.1f;
    phase_IQ_avg_2 = z2 / std::abs(z2) * 0.1f;
    phase_IQ_avg_3 = z3 / std::abs(z3) * 0.1f;
    phase_IQ_avg_4 = z4 / std::abs(z4) * 0.1f;
    previous_frequency = 1000;
    total_stats.min_producer_queue_lead = max_producer_queue_length;
    total_stats.max_producer_sample_cycles = 0;
    for (int i = 0; i < CONTEXT_SIZE; i++) {
        context[i] = {};
    }
}

void FourphaseModel::play_pulse(
    Complex p1, Complex p2, Complex p3, Complex p4,
    float carrier_frequency,
    float pulse_width, float rise_time,
    float estop_current_limit, OutputLimits limits, OutputStage stage)
{
    if (std::abs(p1 + p2 + p3 + p4) > .001f) {
        BSP_PrintDebugMsg("Invalid pulse coordinates");
        return;
    }

    // reduce the current limit if the caller gave us values outside the
    // measurable range of the hardware
    estop_current_limit = std::min<float>(estop_current_limit, BSP_MaximumMeasurableCurrent());

    // reset variables for pulse playback
    producer_index = 0;
    interrupt_index = 0;
    updater_index = 0;
    interrupt_finished = false;
    skipped_update_steps = 0;
    current_limit_exceeded = 0;
    current_limit = estop_current_limit;

    cmd_IQ_1 = {};
    cmd_IQ_2 = {};
    cmd_IQ_3 = {};
    cmd_IQ_4 = {};

    meas_IQ_1 = {};
    meas_IQ_2 = {};
    meas_IQ_3 = {};
    meas_IQ_4 = {};

    phase_IQ_1 = {};
    phase_IQ_2 = {};
    phase_IQ_3 = {};
    phase_IQ_4 = {};

    // reset pulse stats
    pulse_stats.current_squared = {0, 0, 0, 0};
    pulse_stats.current_max = {0, 0, 0, 0};
    pulse_stats.v_bus_min = 99;
    pulse_stats.v_bus_max = 0;
    pulse_stats.v_drive_requested = 0;
    pulse_stats.v_drive_actual = 0;
    pulse_stats.min_producer_queue_slack = 256;
    pulse_stats.max_producer_queue_lead = 0;
    pulse_stats.min_producer_queue_lead = max_producer_queue_length;
    pulse_stats.max_producer_sample_cycles = 0;
    pulse_stats.early_cut_triggered = false;

    // Item 3 Optimization: Avoid zeroing all 19.4 kB of context[256] before every pulse.
    // Only zero the 2 interrupt-headstart slots here; active slots are overwritten in the producer loop
    // (including clearing i1_meas..i4_meas) and the 3 tail slots are zeroed at pulse end.
    context[0] = {};
    context[1] = {};

    // adjust impedance for new carrier frequency (if needed)
    if (carrier_frequency != previous_frequency) {
        z1 = stage.convert_impedance(z1, previous_frequency, carrier_frequency);
        z2 = stage.convert_impedance(z2, previous_frequency, carrier_frequency);
        z3 = stage.convert_impedance(z3, previous_frequency, carrier_frequency);
        z4 = stage.convert_impedance(z4, previous_frequency, carrier_frequency);
        phase_IQ_avg_1 = std::polar(std::abs(phase_IQ_avg_1), std::arg(z1));
        phase_IQ_avg_2 = std::polar(std::abs(phase_IQ_avg_2), std::arg(z2));
        phase_IQ_avg_3 = std::polar(std::abs(phase_IQ_avg_3), std::arg(z3));
        phase_IQ_avg_4 = std::polar(std::abs(phase_IQ_avg_4), std::arg(z4));
        previous_frequency = carrier_frequency;
    }

    // reduce amplitude if this pulse would result in transformer saturation (volt*seconds)
    float volt_seconds = limits.find_v_seconds(p1, p2, p3, p4, z1, z2, z3, z4, carrier_frequency);
    if (volt_seconds >= limits.max_allowed_v_sec) {
        float factor = limits.max_allowed_v_sec / volt_seconds;
        p1 *= factor;
        p2 *= factor;
        p3 *= factor;
        p4 *= factor;
    }

    pulse_stats.volt_seconds = volt_seconds;
    total_stats.volt_seconds = std::max(total_stats.volt_seconds, volt_seconds);

    // compute voltage with these equations:
    // p1 * z1 = v1 - N
    // p2 * z2 = v2 - N
    // p3 * z3 = v3 - N
    // p4 * z4 = v4 - N
    // v1 + v2 + v3 + v4 = 0
    Complex N = (p1 * z1 + p2 * z2 + p3 * z3 + p4 * z4) * (-1.0f/4);
    Complex v1 = p1 * z1 + N;
    Complex v2 = p2 * z2 + N;
    Complex v3 = p3 * z3 + N;
    Complex v4 = p4 * z4 + N;

    // check for max vdrive
    float v_drive = limits.find_v_drive(v1, v2, v3, v4);
    pulse_stats.v_drive_requested = v_drive;
    if (v_drive > limits.max_allowed_v_drive) {
        float factor = limits.max_allowed_v_drive / v_drive;
        p1 = p1 * factor;
        p2 = p2 * factor;
        p3 = p3 * factor;
        p4 = p4 * factor;
        N = N * factor;
        v1 = v1 * factor;
        v2 = v2 * factor;
        v3 = v3 * factor;
        v4 = v4 * factor;
        v_drive = v_drive * factor;
    }
    pulse_stats.v_drive_actual = v_drive;

    // compute pulse length etc.
    int samples = int(STIM_PWM_FREQ * pulse_width / carrier_frequency);
    pulse_length_samples = samples;

    if (rise_time * 2 >= pulse_width) {
        rise_time = pulse_width / 2;
    }
    int rise_endpoint = std::max(2, int(STIM_PWM_FREQ * rise_time / carrier_frequency));
    int fall_begin = samples - rise_endpoint;

    const float dt = 1 / float(STIM_PWM_FREQ);
    Complex proj(1, 0);
    Complex rotator(cosf(dt * _2PI * carrier_frequency), sinf(dt * _2PI * carrier_frequency));
    // Item 21: True C^1 raised-cosine (Hann) envelope 0.5 * (1 - cos(pi * t / T_rise))
    Complex envelope(-1, 0);
    Complex envelope_rotator(cosf(_2PI / rise_endpoint / 2), sinf(_2PI / rise_endpoint / 2));

    bool mid_pulse_cut_latched = false;
    int  mid_pulse_cut_step    = 0;
    int  last_polled_sample    = -1;

    // enable pwm and interrupt
    BSP_SetPWM4Atomic(.5f, .5f, .5f, .5f);
    BSP_AttachPWMInterrupt([&]{interrupt_fn();});

    // start producer, pulse plays in backgroud
    for (int i = 0; i < samples; i++) {
        if ((i & 63) == 0) {
            feed_watchdog_safe();
        }
        uint32_t cyc_start = read_cpu_cycle_counter();
        if (i < rise_endpoint) {
            envelope = envelope * envelope_rotator;
        } else if (i >= fall_begin) {
            envelope = envelope * envelope_rotator;
        } else {
            envelope = Complex(1, 0);
        }

        float cut_atten = 1.0f;
        if (mid_pulse_cut_latched) {
            mid_pulse_cut_step++;
            if (mid_pulse_cut_step < FAST_CUT_TAPER_SAMPLES) {
                cut_atten = 0.5f * (1.0f + cosf(float(mid_pulse_cut_step) * (3.14159265f / float(FAST_CUT_TAPER_SAMPLES))));
            } else {
                cut_atten = 0.0f;
            }
        }

        float env_mag = std::clamp(0.5f * (1.0f + envelope.real()), 0.0f, 1.0f) * cut_atten;
        Complex q = proj * env_mag;
        proj = proj * rotator;
        context[i % CONTEXT_SIZE].cosine = proj.real();
        context[i % CONTEXT_SIZE].sine = proj.imag();
        context[i % CONTEXT_SIZE].i1_cmd = re_mul(p1, q);  // desired current, used for update step.
        context[i % CONTEXT_SIZE].i2_cmd = re_mul(p2, q);
        context[i % CONTEXT_SIZE].i3_cmd = re_mul(p3, q);
        context[i % CONTEXT_SIZE].i4_cmd = re_mul(p4, q);
        context[i % CONTEXT_SIZE].v1_cmd = re_mul(v1, q);  // cmd voltage.
        context[i % CONTEXT_SIZE].v2_cmd = re_mul(v2, q);
        context[i % CONTEXT_SIZE].v3_cmd = re_mul(v3, q);
        context[i % CONTEXT_SIZE].v4_cmd = re_mul(v4, q);
        context[i % CONTEXT_SIZE].v1_cmd_dom = re_mul(v1, q);
        context[i % CONTEXT_SIZE].v2_cmd_dom = re_mul(v2, q);
        context[i % CONTEXT_SIZE].v3_cmd_dom = re_mul(v3, q);
        context[i % CONTEXT_SIZE].v4_cmd_dom = re_mul(v4, q);
        context[i % CONTEXT_SIZE].v1_cmd_quadrature = im_mul(v1, q);  // cmd voltage shifted 90 deg.
        context[i % CONTEXT_SIZE].v2_cmd_quadrature = im_mul(v2, q);
        context[i % CONTEXT_SIZE].v3_cmd_quadrature = im_mul(v3, q);
        context[i % CONTEXT_SIZE].v4_cmd_quadrature = im_mul(v4, q);
        context[i % CONTEXT_SIZE].i1_meas = 0.0f;
        context[i % CONTEXT_SIZE].i2_meas = 0.0f;
        context[i % CONTEXT_SIZE].i3_meas = 0.0f;
        context[i % CONTEXT_SIZE].i4_meas = 0.0f;

        atomic_signal_fence(std::memory_order_release);
        producer_index = i;
        uint32_t cyc_elapsed = read_cpu_cycle_counter() - cyc_start;
        if (cyc_elapsed > pulse_stats.max_producer_sample_cycles) {
            pulse_stats.max_producer_sample_cycles = cyc_elapsed;
        }

        // perform update steps when queue has plenty of items.
        int cur_lead = i - interrupt_index;
        int cur_slack = max_producer_queue_length - cur_lead;
        if (cur_lead > pulse_stats.max_producer_queue_lead) pulse_stats.max_producer_queue_lead = cur_lead;
        if (cur_slack < pulse_stats.min_producer_queue_slack) pulse_stats.min_producer_queue_slack = cur_slack;
        if (i >= interrupt_headstart && cur_lead < pulse_stats.min_producer_queue_lead) {
            pulse_stats.min_producer_queue_lead = cur_lead;
        }
        while ((i - interrupt_index) >= max_producer_queue_length && !interrupt_finished) {
            if (!mid_pulse_cut_latched && mid_pulse_fast_cut_poll_fn && ((i & 7) == 0) && last_polled_sample != i) {
                last_polled_sample = i;
                if (mid_pulse_fast_cut_poll_fn()) {
                    mid_pulse_cut_latched = true;
                    pulse_stats.early_cut_triggered = true;
                }
            }
            accumulate_errors();
        }

        if (interrupt_finished) {
            break;
        }
        if (mid_pulse_cut_latched && mid_pulse_cut_step >= FAST_CUT_TAPER_SAMPLES) {
            samples = i + 1;
            pulse_length_samples = samples;
            break;
        }
    }
    if (!interrupt_finished) {
        // Zero all tail slots including context[samples % CONTEXT_SIZE] so pulses >= 256 samples never replay a stale slot
        context[samples % CONTEXT_SIZE] = {};
        context[(samples + 1) % CONTEXT_SIZE] = {};
        context[(samples + 2) % CONTEXT_SIZE] = {};
        std::atomic_signal_fence(std::memory_order_release);
        producer_index = samples + 2;
    }

    // wait until pulse completion
    while (!interrupt_finished) {
        accumulate_errors();
    }

    // stop pwm, all phases to ground.
    BSP_AttachPWMInterrupt(nullptr);
    BSP_SetPWM4Atomic(0, 0, 0, 0);

    if (current_limit_exceeded) {
        BSP_DisableOutputs();
        BSP_PrintDebugMsg("Current limit exceeded");
        int i = (interrupt_index - 2) % CONTEXT_SIZE;
        BSP_PrintDebugMsg("currents were: %f %f %f %f", context[i].i1_meas, context[i].i2_meas, context[i].i3_meas, context[i].i4_meas);
        emergency_stop_fn(FOCError::OUTPUT_OVER_CURRENT);
        halt_in_safe_error_loop();
    }

    if (interrupt_index != producer_index) {
        BSP_DisableOutputs();
        BSP_PrintDebugMsg("Producer too slow %i %i", (int)interrupt_index, (int)producer_index);
        emergency_stop_fn(FOCError::MODEL_TIMING_ERROR);
        halt_in_safe_error_loop();
    }

    // process all update steps.
    while (updater_index != (interrupt_index - 2)) {
        accumulate_errors();
    }

    if (!pulse_stats.early_cut_triggered) {
        model_update(p1, p2, p3, p4);
    }

    // update stats
    total_stats.current_max = {
        std::max(total_stats.current_max.a, + pulse_stats.current_max.a),
        std::max(total_stats.current_max.b, + pulse_stats.current_max.b),
        std::max(total_stats.current_max.c, + pulse_stats.current_max.c),
        std::max(total_stats.current_max.d, + pulse_stats.current_max.d),
    };
    total_stats.current_squared = total_stats.current_squared + pulse_stats.current_squared;
    total_stats.min_producer_queue_lead = std::min(total_stats.min_producer_queue_lead, pulse_stats.min_producer_queue_lead);
    total_stats.max_producer_sample_cycles = std::max(total_stats.max_producer_sample_cycles, pulse_stats.max_producer_sample_cycles);
}


FOCSTIM_HOT_FN void FourphaseModel::play_pulse_multi(
    const MultiOscSummedPlan& plan,
    float estop_current_limit,
    OutputStage stage)
{
    if (plan.active_count <= 0) {
        return;
    }

    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!plan.voices[v].active) continue;
        if (std::abs(plan.voices[v].p1 + plan.voices[v].p2 + plan.voices[v].p3 + plan.voices[v].p4) > .001f) {
            BSP_PrintDebugMsg("Invalid multi-osc pulse coordinates");
            return;
        }
        if (plan.voices[v].harmonic_active &&
            std::abs(plan.voices[v].h_p1 + plan.voices[v].h_p2 + plan.voices[v].h_p3 + plan.voices[v].h_p4) > .001f) {
            BSP_PrintDebugMsg("Invalid per-voice harmonic steer coordinates");
            return;
        }
    }
    if (plan.harmonic_steer_voice.active &&
        std::abs(plan.harmonic_steer_voice.p1 + plan.harmonic_steer_voice.p2 +
                 plan.harmonic_steer_voice.p3 + plan.harmonic_steer_voice.p4) > .001f) {
        BSP_PrintDebugMsg("Invalid harmonic steer coordinates");
        return;
    }

    estop_current_limit = std::min<float>(estop_current_limit, BSP_MaximumMeasurableCurrent());

    producer_index = 0;
    interrupt_index = 0;
    updater_index = 0;
    interrupt_finished = false;
    skipped_update_steps = 0;
    current_limit_exceeded = 0;
    current_limit = estop_current_limit;

    cmd_IQ_1 = {};
    cmd_IQ_2 = {};
    cmd_IQ_3 = {};
    cmd_IQ_4 = {};

    meas_IQ_1 = {};
    meas_IQ_2 = {};
    meas_IQ_3 = {};
    meas_IQ_4 = {};

    phase_IQ_1 = {};
    phase_IQ_2 = {};
    phase_IQ_3 = {};
    phase_IQ_4 = {};

    pulse_stats.current_squared = {0, 0, 0, 0};
    pulse_stats.current_max = {0, 0, 0, 0};
    pulse_stats.v_bus_min = 99;
    pulse_stats.v_bus_max = 0;
    pulse_stats.v_drive_requested = plan.total_v_drive_requested;
    pulse_stats.v_drive_actual = plan.total_v_drive_actual;
    pulse_stats.volt_seconds = plan.total_volt_seconds;
    pulse_stats.min_producer_queue_slack = 256;
    pulse_stats.max_producer_queue_lead = 0;
    pulse_stats.min_producer_queue_lead = max_producer_queue_length;
    pulse_stats.max_producer_sample_cycles = 0;
    pulse_stats.early_cut_triggered = false;
    total_stats.volt_seconds = std::max(total_stats.volt_seconds, plan.total_volt_seconds);

    // Item 3 Optimization: Only zero the 2 interrupt-headstart slots before pulse start;
    // active slots (including i1_meas..i4_meas) are cleared in the producer loop and tail slots at pulse end.
    context[0] = {};
    context[1] = {};

    const int dom_idx = plan.dominant_voice_index;
    const MultiOscProjectedVoice& dom_voice = plan.voices[dom_idx];
    const float dom_freq = dom_voice.carrier_frequency_hz;

    // Convert stored reference impedance to dominant voice frequency for post-pulse model_update
    if (dom_freq != previous_frequency) {
        z1 = stage.convert_impedance(z1, previous_frequency, dom_freq);
        z2 = stage.convert_impedance(z2, previous_frequency, dom_freq);
        z3 = stage.convert_impedance(z3, previous_frequency, dom_freq);
        z4 = stage.convert_impedance(z4, previous_frequency, dom_freq);
        phase_IQ_avg_1 = std::polar(std::abs(phase_IQ_avg_1), std::arg(z1));
        phase_IQ_avg_2 = std::polar(std::abs(phase_IQ_avg_2), std::arg(z2));
        phase_IQ_avg_3 = std::polar(std::abs(phase_IQ_avg_3), std::arg(z3));
        phase_IQ_avg_4 = std::polar(std::abs(phase_IQ_avg_4), std::arg(z4));
        previous_frequency = dom_freq;
    }

    int samples = std::max(10, int(STIM_PWM_FREQ * plan.pulse_duration_seconds));

    const float dt = 1.0f / float(STIM_PWM_FREQ);
    Complex proj[MULTI_OSC_MAX_VOICES]      = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};
    Complex rotator[MULTI_OSC_MAX_VOICES]   = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};
    Complex proj_h[MULTI_OSC_MAX_VOICES]    = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};
    Complex rotator_h[MULTI_OSC_MAX_VOICES] = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};
    int     v_burst_cnt[MULTI_OSC_MAX_VOICES] = {1, 1, 1};
    int     v_starts[MULTI_OSC_MAX_VOICES][MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {};
    int     v_samples[MULTI_OSC_MAX_VOICES] = {0, 0, 0};
    int     v_rise_end[MULTI_OSC_MAX_VOICES]= {2, 2, 2};
    int     v_fall_beg[MULTI_OSC_MAX_VOICES]= {0, 0, 0};
    Complex v_env[MULTI_OSC_MAX_VOICES][MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {};
    Complex v_env_rot[MULTI_OSC_MAX_VOICES] = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};
    Complex v_env_rot_fall[MULTI_OSC_MAX_VOICES] = {Complex(1, 0), Complex(1, 0), Complex(1, 0)};   // v4: own fall rate

    bool any_per_voice_harmonic = false;
    int max_v_end_samples = 0;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) {
            v_env[v][b] = Complex(-1, 0); // Item 21: True C^1 raised-cosine (Hann) envelope start
        }
        if (plan.voices[v].active) {
            float theta = dt * _2PI * plan.voices[v].carrier_frequency_hz;
            rotator[v] = Complex(cosf(theta), sinf(theta));
            if (plan.voices[v].harmonic_active) {
                any_per_voice_harmonic = true;
                float theta_h = dt * _2PI * plan.voices[v].harmonic_carrier_frequency_hz;
                rotator_h[v] = Complex(cosf(theta_h), sinf(theta_h));
            }

            float dur_s  = (plan.voices[v].pulse_duration_seconds > 0.0f)
                               ? plan.voices[v].pulse_duration_seconds
                               : plan.pulse_duration_seconds;
            float rise_s = (plan.voices[v].rise_duration_seconds > 0.0f)
                               ? plan.voices[v].rise_duration_seconds
                               : plan.rise_duration_seconds;
            // v4: asymmetric envelope -- independent rise and fall (fall 0 = same as rise), so a 5-cycle burst with
            // a 1.25-cycle rise and 1.0-cycle fall holds 55 % of its length at the flat-top peak.
            float fall_s = (plan.voices[v].fall_duration_seconds > 0.0f) ? plan.voices[v].fall_duration_seconds : rise_s;
            int vsamp  = std::max(10, int(STIM_PWM_FREQ * dur_s));
            int vrise  = std::max(2, int(STIM_PWM_FREQ * rise_s));
            int vfall  = std::max(2, int(STIM_PWM_FREQ * fall_s));
            if (vrise + vfall > vsamp) {
                vrise = std::max(1, (vsamp * vrise) / (vrise + vfall));
                vfall = std::max(1, vsamp - vrise);
            }
            int bcnt = std::clamp(plan.voices[v].burst_count, 1, MULTI_OSC_MAX_BURSTS_PER_WINDOW);
            v_burst_cnt[v] = bcnt;
            for (int b = 0; b < bcnt; ++b) {
                float off_s = (b == 0 && plan.voices[v].start_offsets_seconds[0] == 0.0f && plan.voices[v].start_offset_seconds > 0.0f)
                                  ? plan.voices[v].start_offset_seconds
                                  : plan.voices[v].start_offsets_seconds[b];
                int vstart = std::max(0, int(STIM_PWM_FREQ * std::max(0.0f, off_s)));
                v_starts[v][b] = vstart;
                max_v_end_samples = std::max(max_v_end_samples, vstart + vsamp);
            }
            v_samples[v]  = vsamp;
            v_rise_end[v] = vrise;
            v_fall_beg[v] = vsamp - vfall;
            v_env_rot[v]  = Complex(cosf(_2PI / vrise / 2), sinf(_2PI / vrise / 2));
            v_env_rot_fall[v] = Complex(cosf(_2PI / vfall / 2), sinf(_2PI / vfall / 2));
        }
    }
    if (max_v_end_samples > samples) {
        samples = max_v_end_samples;
    }
    int max_allowed_samples = int(STIM_PWM_FREQ * MULTI_OSC_MAX_PULSE_DURATION_SEC);
    if (samples > max_allowed_samples) {
        samples = max_allowed_samples;
    }
    pulse_length_samples = samples;

    const bool use_fallback_dom_harmonic = plan.harmonic_steer_voice.active &&
                                           !plan.harmonic_mirrored_in_voice2 &&
                                           !any_per_voice_harmonic;
    Complex proj_harm(1, 0);
    Complex rotator_harm(1, 0);
    if (use_fallback_dom_harmonic) {
        float theta_h = dt * _2PI * plan.harmonic_steer_voice.carrier_frequency_hz;
        rotator_harm = Complex(cosf(theta_h), sinf(theta_h));
    }

    bool mid_pulse_cut_latched = false;
    int  mid_pulse_cut_step    = 0;
    int  last_polled_sample    = -1;

    // Enable PWM and attach 50 kHz ADC3 injected conversion ISR
    BSP_SetPWM4Atomic(.5f, .5f, .5f, .5f);
    BSP_AttachPWMInterrupt([&]{interrupt_fn();});

    // Producer loop: advances per-voice complex rotators and per-voice C^1 raised-cosine envelopes
    // with per-voice start offsets `v_starts[v][b]` and per-voice 2nd-harmonic steering (Item 11 & Item 21)
    for (int i = 0; i < samples; i++) {
        if ((i & 63) == 0) {
            feed_watchdog_safe();
        }
        uint32_t cyc_start = read_cpu_cycle_counter();
        float i1_sum = 0.0f, i2_sum = 0.0f, i3_sum = 0.0f, i4_sum = 0.0f;
        float v1_sum = 0.0f, v2_sum = 0.0f, v3_sum = 0.0f, v4_sum = 0.0f;
        float v1_dom = 0.0f, v2_dom = 0.0f, v3_dom = 0.0f, v4_dom = 0.0f;
        float v1_quad_dom = 0.0f, v2_quad_dom = 0.0f, v3_quad_dom = 0.0f, v4_quad_dom = 0.0f;
        float dom_cos = 0.0f, dom_sin = 0.0f;
        float dom_env_real = 0.0f;

        float cut_atten = 1.0f;
        if (mid_pulse_cut_latched) {
            mid_pulse_cut_step++;
            if (mid_pulse_cut_step < FAST_CUT_TAPER_SAMPLES) {
                cut_atten = 0.5f * (1.0f + cosf(float(mid_pulse_cut_step) * (3.14159265f / float(FAST_CUT_TAPER_SAMPLES))));
            } else {
                cut_atten = 0.0f;
            }
        }

        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (!plan.voices[v].active) continue;
            const auto& pv = plan.voices[v];
            float env_v = 0.0f;
            bool in_any_burst = false;
            for (int b = 0; b < v_burst_cnt[v]; ++b) {
                int local_i = i - v_starts[v][b];
                if (local_i >= 0 && local_i < v_samples[v]) {
                    in_any_burst = true;
                    if (local_i < v_rise_end[v]) {
                        v_env[v][b] = cmul(v_env[v][b], v_env_rot[v]);
                    } else if (local_i >= v_fall_beg[v]) {
                        if (local_i == v_fall_beg[v]) v_env[v][b] = Complex(1, 0);   // exact fall start (no plateau case)
                        v_env[v][b] = cmul(v_env[v][b], v_env_rot_fall[v]);
                    } else {
                        v_env[v][b] = Complex(1, 0);
                    }
                    float b_env = std::clamp(0.5f * (1.0f + v_env[v][b].real()), 0.0f, 1.0f);
                    env_v = std::max(env_v, b_env);
                }
            }
            env_v *= cut_atten;
            if (!in_any_burst) {
                continue;   // contributes exactly zero this sample (dom_* stay at their per-sample zero defaults)
            }

            Complex q = cscale(proj[v], env_v);
            proj[v] = cmul(proj[v], rotator[v]);

            i1_sum += re_mul(pv.p1, q);
            i2_sum += re_mul(pv.p2, q);
            i3_sum += re_mul(pv.p3, q);
            i4_sum += re_mul(pv.p4, q);

            const float fv1 = re_mul(pv.v1, q);
            const float fv2 = re_mul(pv.v2, q);
            const float fv3 = re_mul(pv.v3, q);
            const float fv4 = re_mul(pv.v4, q);
            v1_sum += fv1;
            v2_sum += fv2;
            v3_sum += fv3;
            v4_sum += fv4;

            if (pv.harmonic_active) {
                Complex qh(0.0f, 0.0f);
                if (in_any_burst) {
                    qh = cscale(proj_h[v], env_v);
                    proj_h[v] = cmul(proj_h[v], rotator_h[v]);
                }
                i1_sum += re_mul(pv.h_p1, qh);
                i2_sum += re_mul(pv.h_p2, qh);
                i3_sum += re_mul(pv.h_p3, qh);
                i4_sum += re_mul(pv.h_p4, qh);

                v1_sum += re_mul(pv.h_v1, qh);
                v2_sum += re_mul(pv.h_v2, qh);
                v3_sum += re_mul(pv.h_v3, qh);
                v4_sum += re_mul(pv.h_v4, qh);
            }

            if (v == dom_idx) {
                dom_env_real = env_v;
                if (in_any_burst) {
                    dom_cos = proj[v].real();
                    dom_sin = proj[v].imag();
                }
                v1_dom = fv1;
                v2_dom = fv2;
                v3_dom = fv3;
                v4_dom = fv4;
                v1_quad_dom = im_mul(pv.v1, q);
                v2_quad_dom = im_mul(pv.v2, q);
                v3_quad_dom = im_mul(pv.v3, q);
                v4_quad_dom = im_mul(pv.v4, q);
            }
        }

        if (use_fallback_dom_harmonic) {
            const auto& pvh = plan.harmonic_steer_voice;
            Complex qh(0.0f, 0.0f);
            if (dom_env_real > 0.0f) {
                qh = cscale(proj_harm, dom_env_real);
                proj_harm = cmul(proj_harm, rotator_harm);
            }
            i1_sum += re_mul(pvh.p1, qh);
            i2_sum += re_mul(pvh.p2, qh);
            i3_sum += re_mul(pvh.p3, qh);
            i4_sum += re_mul(pvh.p4, qh);
            v1_sum += re_mul(pvh.v1, qh);
            v2_sum += re_mul(pvh.v2, qh);
            v3_sum += re_mul(pvh.v3, qh);
            v4_sum += re_mul(pvh.v4, qh);
        }

        auto& slot = context[i % CONTEXT_SIZE];
        slot.cosine = dom_cos;
        slot.sine   = dom_sin;
        slot.i1_cmd = i1_sum;
        slot.i2_cmd = i2_sum;
        slot.i3_cmd = i3_sum;
        slot.i4_cmd = i4_sum;
        slot.v1_cmd = v1_sum;
        slot.v2_cmd = v2_sum;
        slot.v3_cmd = v3_sum;
        slot.v4_cmd = v4_sum;
        slot.v1_cmd_dom = v1_dom;
        slot.v2_cmd_dom = v2_dom;
        slot.v3_cmd_dom = v3_dom;
        slot.v4_cmd_dom = v4_dom;
        slot.v1_cmd_quadrature = v1_quad_dom;
        slot.v2_cmd_quadrature = v2_quad_dom;
        slot.v3_cmd_quadrature = v3_quad_dom;
        slot.v4_cmd_quadrature = v4_quad_dom;
        slot.i1_meas = 0.0f;
        slot.i2_meas = 0.0f;
        slot.i3_meas = 0.0f;
        slot.i4_meas = 0.0f;

        atomic_signal_fence(std::memory_order_release);
        producer_index = i;
        uint32_t cyc_elapsed = read_cpu_cycle_counter() - cyc_start;
        if (cyc_elapsed > pulse_stats.max_producer_sample_cycles) {
            pulse_stats.max_producer_sample_cycles = cyc_elapsed;
        }

        int cur_lead = i - interrupt_index;
        int cur_slack = max_producer_queue_length - cur_lead;
        if (cur_lead > pulse_stats.max_producer_queue_lead) pulse_stats.max_producer_queue_lead = cur_lead;
        if (cur_slack < pulse_stats.min_producer_queue_slack) pulse_stats.min_producer_queue_slack = cur_slack;
        if (i >= interrupt_headstart && cur_lead < pulse_stats.min_producer_queue_lead) {
            pulse_stats.min_producer_queue_lead = cur_lead;
        }
        while ((i - interrupt_index) >= max_producer_queue_length && !interrupt_finished) {
            if (!mid_pulse_cut_latched && mid_pulse_fast_cut_poll_fn && ((i & 7) == 0) && last_polled_sample != i) {
                last_polled_sample = i;
                if (mid_pulse_fast_cut_poll_fn()) {
                    mid_pulse_cut_latched = true;
                    pulse_stats.early_cut_triggered = true;
                }
            }
            accumulate_errors();
        }
        if (interrupt_finished) {
            break;
        }
        if (mid_pulse_cut_latched && mid_pulse_cut_step >= FAST_CUT_TAPER_SAMPLES) {
            samples = i + 1;
            pulse_length_samples = samples;
            break;
        }
    }

    if (!interrupt_finished) {
        // Zero all tail slots including context[samples % CONTEXT_SIZE] so pulses >= 256 samples never replay a stale slot
        context[samples % CONTEXT_SIZE] = {};
        context[(samples + 1) % CONTEXT_SIZE] = {};
        context[(samples + 2) % CONTEXT_SIZE] = {};
        std::atomic_signal_fence(std::memory_order_release);
        producer_index = samples + 2;
    }

    while (!interrupt_finished) {
        accumulate_errors();
    }

    BSP_AttachPWMInterrupt(nullptr);
    BSP_SetPWM4Atomic(0, 0, 0, 0);

    if (current_limit_exceeded) {
        BSP_DisableOutputs();
        BSP_PrintDebugMsg("Current limit exceeded");
        int i = (interrupt_index - 2) % CONTEXT_SIZE;
        BSP_PrintDebugMsg("currents were: %f %f %f %f", context[i].i1_meas, context[i].i2_meas, context[i].i3_meas, context[i].i4_meas);
        emergency_stop_fn(FOCError::OUTPUT_OVER_CURRENT);
        halt_in_safe_error_loop();
    }

    if (interrupt_index != producer_index) {
        BSP_DisableOutputs();
        BSP_PrintDebugMsg("Producer too slow %i %i", (int)interrupt_index, (int)producer_index);
        {
            int n_act = 0, n_harm = 0, n_burst = 0;
            for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
                if (!plan.voices[v].active) continue;
                n_act++;
                n_burst += plan.voices[v].burst_count;
                if (plan.voices[v].harmonic_active) n_harm++;
            }
            BSP_PrintDebugMsg("producer max %lu cyc/sample (budget %lu), min lead %i, samples %i",
                              (unsigned long)pulse_stats.max_producer_sample_cycles,
                              (unsigned long)(FOCSTIM_CPU_HZ / STIM_PWM_FREQ),
                              (int)pulse_stats.min_producer_queue_lead, (int)samples);
            BSP_PrintDebugMsg("voices %i harmonics %i bursts %i fallback_harm %i",
                              n_act, n_harm, n_burst, use_fallback_dom_harmonic ? 1 : 0);
        }
        emergency_stop_fn(FOCError::MODEL_TIMING_ERROR);
        halt_in_safe_error_loop();
    }

    while (updater_index != (interrupt_index - 2)) {
        accumulate_errors();
    }

    if (!pulse_stats.early_cut_triggered) {
        // Normalize dominant-voice I/Q correlation over the dominant voice active sample count (fixes I-1)
        if (v_samples[dom_idx] >= 10) {
            pulse_length_samples = v_samples[dom_idx];
        }
        // Update impedance on the dominant voice
        model_update(dom_voice.p1, dom_voice.p2, dom_voice.p3, dom_voice.p4);
    }

    total_stats.current_max = {
        std::max(total_stats.current_max.a, + pulse_stats.current_max.a),
        std::max(total_stats.current_max.b, + pulse_stats.current_max.b),
        std::max(total_stats.current_max.c, + pulse_stats.current_max.c),
        std::max(total_stats.current_max.d, + pulse_stats.current_max.d),
    };
    total_stats.current_squared = total_stats.current_squared + pulse_stats.current_squared;
    total_stats.min_producer_queue_lead = std::min(total_stats.min_producer_queue_lead, pulse_stats.min_producer_queue_lead);
    total_stats.max_producer_sample_cycles = std::max(total_stats.max_producer_sample_cycles, pulse_stats.max_producer_sample_cycles);
}

void FourphaseModel::normalize_impedance_to_reference(float ref_frequency_hz, OutputStage stage)
{
    if (ref_frequency_hz > 0.0f && previous_frequency != ref_frequency_hz) {
        z1 = stage.convert_impedance(z1, previous_frequency, ref_frequency_hz);
        z2 = stage.convert_impedance(z2, previous_frequency, ref_frequency_hz);
        z3 = stage.convert_impedance(z3, previous_frequency, ref_frequency_hz);
        z4 = stage.convert_impedance(z4, previous_frequency, ref_frequency_hz);
        phase_IQ_avg_1 = std::polar(std::abs(phase_IQ_avg_1), std::arg(z1));
        phase_IQ_avg_2 = std::polar(std::abs(phase_IQ_avg_2), std::arg(z2));
        phase_IQ_avg_3 = std::polar(std::abs(phase_IQ_avg_3), std::arg(z3));
        phase_IQ_avg_4 = std::polar(std::abs(phase_IQ_avg_4), std::arg(z4));
        previous_frequency = ref_frequency_hz;
    }
}

Vec4f FourphaseModel::estimate_rms_current(float dt)
{
    dt = dt * STIM_PWM_FREQ;
#if defined(CURRENT_SENSE_SCALE_FULL)
    return Vec4f(
        sqrtf(total_stats.current_squared.a / dt),
        sqrtf(total_stats.current_squared.b / dt),
        sqrtf(total_stats.current_squared.c / dt),
        sqrtf(total_stats.current_squared.d / dt)
    );
#elif defined(CURRENT_SENSE_SCALE_HALF)
    return Vec4f(
        sqrtf(total_stats.current_squared.a / dt) * _SQRT2,
        sqrtf(total_stats.current_squared.b / dt) * _SQRT2,
        sqrtf(total_stats.current_squared.c / dt) * _SQRT2,
        sqrtf(total_stats.current_squared.d / dt) * _SQRT2
    );
#else
#error unknown current sense method
#endif
}

void FourphaseModel::debug_stats_teleplot()
{
    BSP_PrintDebugMsg("    i     V1     V2     V3     V4 i1_cmd i2_cmd i3_cmd i4_cmd     i1     i2     i3     i4");
    int start_index = std::max(0, producer_index - CONTEXT_SIZE + 1);
    for (int i = start_index; i <= producer_index; i++) {
        const auto &c = context[i % CONTEXT_SIZE];

        BSP_PrintDebugMsg(
            "%5i %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f %6.3f",
            i,
            c.v1_cmd, c.v2_cmd, c.v3_cmd, c.v4_cmd,
            c.i1_cmd, c.i2_cmd, c.i3_cmd, c.i4_cmd,
            c.i1_meas, c.i2_meas, c.i3_meas, c.i4_meas
        );
    }
}

FOCSTIM_HOT_FN void FourphaseModel::interrupt_fn()
{
    Vec4f currents = BSP_ReadPhaseCurrents4();
    int i = interrupt_index;
    int queued_items = producer_index - i;
    std::atomic_signal_fence(std::memory_order_acquire);

    if (interrupt_finished) {
        return;
    }
    if (queued_items == 0) {
        if (i == 0) {
            // pulse just started, no items produced yet.
            return;
        }

        // end of produced items reached. Either end of pulse or race condition.
        interrupt_finished = true;
        return;
    }

    int read_index = i % CONTEXT_SIZE;
    int write_index = (i - 2) % CONTEXT_SIZE;
    if (i == 0) {
        if (queued_items < interrupt_headstart) {
            return; // wait for the queue to be populated with at least a few items before starting.
        }
    }

    #ifdef STIM_DYNAMIC_VOLTAGE
    float vbus = BSP_ReadVBus();
    pulse_stats.v_bus_max = std::max(pulse_stats.v_bus_max, vbus);
    pulse_stats.v_bus_min = std::min(pulse_stats.v_bus_min, vbus);
#else
    float vbus = STIM_PSU_VOLTAGE;
#endif

#if defined(DEADTIME_COMPENSATION_ENABLE)
    const auto dtcomp = [=](float voltage, float current) {
        float comp_percent = 0;
        if (current >= DEADTIME_COMPENSATION_CURRENT_THRESHOLD) {
            comp_percent = DEADTIME_COMPENSATION_PERCENTAGE;
        }
        else if (current <= -DEADTIME_COMPENSATION_CURRENT_THRESHOLD) {
            comp_percent = -DEADTIME_COMPENSATION_PERCENTAGE;
        } else {
            comp_percent = DEADTIME_COMPENSATION_PERCENTAGE * current / DEADTIME_COMPENSATION_CURRENT_THRESHOLD;
        }
        return voltage + comp_percent * vbus;
    };
#else
    auto dtcomp = [&](float voltage, float current) {
        return voltage;
    };
#endif
    float v1 = dtcomp(context[read_index].v1_cmd, context[read_index].i1_cmd);
    float v2 = dtcomp(context[read_index].v2_cmd, context[read_index].i2_cmd);
    float v3 = dtcomp(context[read_index].v3_cmd, context[read_index].i3_cmd);
    float v4 = dtcomp(context[read_index].v4_cmd, context[read_index].i4_cmd);

    // compute duty cycle center (Item 2: use nested binary std::min/std::max for toolchain portability)
    float v_min = std::min(std::min(v1, v2), std::min(v3, v4));
    float v_max = std::max(std::max(v1, v2), std::max(v3, v4));
    (void)v_min;

    float center = vbus / 2;
    if (center + v_max > (vbus * STIM_PWM_MAX_DUTY_CYCLE)) {
        center = (vbus * STIM_PWM_MAX_DUTY_CYCLE) - v_max;
    }

    // write pwm
    BSP_SetPWM4(
        (v1 + center) / vbus,
        (v2 + center) / vbus,
        (v3 + center) / vbus,
        (v4 + center) / vbus
    );

    // read currents
    if (i >= 2) {
        context[write_index].i1_meas = currents.a;
        context[write_index].i2_meas = currents.b;
        context[write_index].i3_meas = currents.c;
        context[write_index].i4_meas = currents.d;

        // log stats
        pulse_stats.current_squared = Vec4f(
            pulse_stats.current_squared.a + currents.a * currents.a,
            pulse_stats.current_squared.b + currents.b * currents.b,
            pulse_stats.current_squared.c + currents.c * currents.c,
            pulse_stats.current_squared.d + currents.d * currents.d
        );
        pulse_stats.current_max = Vec4f(
            std::max(pulse_stats.current_max.a, std::abs(currents.a)),
            std::max(pulse_stats.current_max.b, std::abs(currents.b)),
            std::max(pulse_stats.current_max.c, std::abs(currents.c)),
            std::max(pulse_stats.current_max.d, std::abs(currents.d))
        );
    }

    // check current limits
    if (std::abs(currents.a) > current_limit ||
        std::abs(currents.b) > current_limit ||
        std::abs(currents.c) > current_limit ||
        std::abs(currents.d) > current_limit)
    {
        BSP_DisableOutputs();
        current_limit_exceeded = true;
        interrupt_finished = true;
        return;
    }

    atomic_signal_fence(std::memory_order_release);
    interrupt_index = i + 1;
}

// Audit Item 7: Restore validated upstream half-wave IPROPI I/Q accumulation and gradient-descent impedance model
FOCSTIM_HOT_FN void FourphaseModel::accumulate_errors()
{
#ifndef ARDUINO
    if (!interrupt_finished) {
        interrupt_fn();
    }
#endif
    int samples_available = (interrupt_index - 2) - updater_index;
    if (samples_available <= 0) {
        return;
    }
    if (samples_available >= max_updater_lag) {
        skipped_update_steps++;
        updater_index++;
        return;
    }
    int i = updater_index++;

    if (i == 0) {
        return;
    }

    atomic_signal_fence(std::memory_order_acquire);
    int read_index = i % CONTEXT_SIZE;

#if defined(CURRENT_SENSE_SCALE_FULL)
    const float minimum_current = INFINITY;
#elif defined(CURRENT_SENSE_SCALE_HALF)
    const float minimum_current = -0.02f;
#else
#error unknown current sense method
#endif

    // Use I/Q sampling gated on the conducting low-side half-wave (i_cmd < -20 mA on DRV8231A IPROPI)
    const Complex rotator(context[read_index].cosine, context[read_index].sine);
    if (context[read_index].i1_cmd < minimum_current) {
        meas_IQ_1 = complex_fma(rotator, context[read_index].i1_meas, meas_IQ_1);
        cmd_IQ_1  = complex_fma(rotator, context[read_index].i1_cmd,  cmd_IQ_1);
    }
    if (context[read_index].i2_cmd < minimum_current) {
        meas_IQ_2 = complex_fma(rotator, context[read_index].i2_meas, meas_IQ_2);
        cmd_IQ_2  = complex_fma(rotator, context[read_index].i2_cmd,  cmd_IQ_2);
    }
    if (context[read_index].i3_cmd < minimum_current) {
        meas_IQ_3 = complex_fma(rotator, context[read_index].i3_meas, meas_IQ_3);
        cmd_IQ_3  = complex_fma(rotator, context[read_index].i3_cmd,  cmd_IQ_3);
    }
    if (context[read_index].i4_cmd < minimum_current) {
        meas_IQ_4 = complex_fma(rotator, context[read_index].i4_meas, meas_IQ_4);
        cmd_IQ_4  = complex_fma(rotator, context[read_index].i4_cmd,  cmd_IQ_4);
    }

    // Use dominant-voice voltage (v1_cmd_dom..v4_cmd_dom) and quadrature voltage for phase estimation
    phase_IQ_1 = complex_fma(Complex(context[read_index].v1_cmd_dom, context[read_index].v1_cmd_quadrature), context[read_index].i1_meas, phase_IQ_1);
    phase_IQ_2 = complex_fma(Complex(context[read_index].v2_cmd_dom, context[read_index].v2_cmd_quadrature), context[read_index].i2_meas, phase_IQ_2);
    phase_IQ_3 = complex_fma(Complex(context[read_index].v3_cmd_dom, context[read_index].v3_cmd_quadrature), context[read_index].i3_meas, phase_IQ_3);
    phase_IQ_4 = complex_fma(Complex(context[read_index].v4_cmd_dom, context[read_index].v4_cmd_quadrature), context[read_index].i4_meas, phase_IQ_4);
}

void FourphaseModel::model_update(Complex p1, Complex p2, Complex p3, Complex p4)
{
    if (skipped_update_steps > 5 || pulse_length_samples <= 0) {
        return;
    }

    // Step 1: Update impedance magnitude via upstream proportional gradient descent
    {
        float multiplier = (1.0f / float(pulse_length_samples)) * 2.0f;
#if defined(CURRENT_SENSE_SCALE_HALF)
        multiplier *= 2.0f;
#endif

        float meas_1 = std::abs(meas_IQ_1) * multiplier;
        float meas_2 = std::abs(meas_IQ_2) * multiplier;
        float meas_3 = std::abs(meas_IQ_3) * multiplier;
        float meas_4 = std::abs(meas_IQ_4) * multiplier;
        float cmd_1  = std::abs(cmd_IQ_1)  * multiplier;
        float cmd_2  = std::abs(cmd_IQ_2)  * multiplier;
        float cmd_3  = std::abs(cmd_IQ_3)  * multiplier;
        float cmd_4  = std::abs(cmd_IQ_4)  * multiplier;

        float decay = 0.002f;
        integrated_meas = integrated_meas * (1.0f - decay) + Vec4f(meas_1, meas_2, meas_3, meas_4) * decay;
        integrated_cmd  = integrated_cmd  * (1.0f - decay) + Vec4f(cmd_1,  cmd_2,  cmd_3,  cmd_4)  * decay;

        float error_ratio = (integrated_cmd - integrated_meas).abs_sum() / std::max(integrated_cmd.sum(), 0.05f);
        float step_size   = interpolate(error_ratio, 0.01f, 0.3f, 0.1f, 1.0f);

        // v4: Amplitude-normalised impedance learning. The upstream step (step * |p*z| * (meas - cmd)) scales with
        // current^2, so at low multi-voice levels (~10 mA body, ~40 mA primary) |z| adapted ~100x slower than at
        // the 50-100 mA levels it was tuned for: the model stayed at its 5.5 ohm init, the drive voltage stayed
        // sized for a near-short and delivered current was a fraction of the command. Use the relative error
        // instead (scale-free), bounded to +/-10 % per pulse, and only above an 8 mA primary noise floor.
        auto learn = [&](Complex& z, float meas, float cmd) {
            constexpr float kMinCmdPrimaryAmps = 0.008f;
            constexpr float kGain              = 0.20f;
            constexpr float kMaxRelStep        = 0.10f;
            if (cmd < kMinCmdPrimaryAmps) return;
            float rel_err  = (cmd - meas) / cmd;                       // > 0: under-delivering -> raise |z|
            float rel_step = std::clamp(kGain * step_size * rel_err, -kMaxRelStep, kMaxRelStep);
            z = Complex(std::abs(z) * (1.0f + rel_step), 0.0f);
        };
        learn(z1, meas_1, cmd_1);
        learn(z2, meas_2, cmd_2);
        learn(z3, meas_3, cmd_3);
        learn(z4, meas_4, cmd_4);
        (void)p1; (void)p2; (void)p3; (void)p4;
    }

    // Step 2: Update impedance phase angle with upstream 0.01 learning rate gated on >= 20 mA
    {
        float minimum_current_for_update = 0.02f;

        phase_IQ_1 /= float(pulse_length_samples);
        phase_IQ_2 /= float(pulse_length_samples);
        phase_IQ_3 /= float(pulse_length_samples);
        phase_IQ_4 /= float(pulse_length_samples);

        float learning_rate = 0.01f;
        if (std::abs(p1) > minimum_current_for_update) {
            phase_IQ_avg_1 = phase_IQ_avg_1 * (1.0f - learning_rate) + phase_IQ_1 * learning_rate;
        }
        if (std::abs(p2) > minimum_current_for_update) {
            phase_IQ_avg_2 = phase_IQ_avg_2 * (1.0f - learning_rate) + phase_IQ_2 * learning_rate;
        }
        if (std::abs(p3) > minimum_current_for_update) {
            phase_IQ_avg_3 = phase_IQ_avg_3 * (1.0f - learning_rate) + phase_IQ_3 * learning_rate;
        }
        if (std::abs(p4) > minimum_current_for_update) {
            phase_IQ_avg_4 = phase_IQ_avg_4 * (1.0f - learning_rate) + phase_IQ_4 * learning_rate;
        }

        float minimum_magnitude = 0.01f;
        if (std::abs(phase_IQ_avg_1) <= minimum_magnitude && std::abs(phase_IQ_avg_1) > 1e-9f) {
            phase_IQ_avg_1 *= minimum_magnitude / std::abs(phase_IQ_avg_1);
        }
        if (std::abs(phase_IQ_avg_2) <= minimum_magnitude && std::abs(phase_IQ_avg_2) > 1e-9f) {
            phase_IQ_avg_2 *= minimum_magnitude / std::abs(phase_IQ_avg_2);
        }
        if (std::abs(phase_IQ_avg_3) <= minimum_magnitude && std::abs(phase_IQ_avg_3) > 1e-9f) {
            phase_IQ_avg_3 *= minimum_magnitude / std::abs(phase_IQ_avg_3);
        }
        if (std::abs(phase_IQ_avg_4) <= minimum_magnitude && std::abs(phase_IQ_avg_4) > 1e-9f) {
            phase_IQ_avg_4 *= minimum_magnitude / std::abs(phase_IQ_avg_4);
        }

        z1 = std::polar(std::abs(z1), std::arg(phase_IQ_avg_1));
        z2 = std::polar(std::abs(z2), std::arg(phase_IQ_avg_2));
        z3 = std::polar(std::abs(z3), std::arg(phase_IQ_avg_3));
        z4 = std::polar(std::abs(z4), std::arg(phase_IQ_avg_4));
    }

    z1 = constrain_in_bound(z1, MODEL_RESISTANCE_MIN, MODEL_RESISTANCE_MAX, MODEL_PHASE_ANGLE_MIN, MODEL_PHASE_ANGLE_MAX);
    z2 = constrain_in_bound(z2, MODEL_RESISTANCE_MIN, MODEL_RESISTANCE_MAX, MODEL_PHASE_ANGLE_MIN, MODEL_PHASE_ANGLE_MAX);
    z3 = constrain_in_bound(z3, MODEL_RESISTANCE_MIN, MODEL_RESISTANCE_MAX, MODEL_PHASE_ANGLE_MIN, MODEL_PHASE_ANGLE_MAX);
    z4 = constrain_in_bound(z4, MODEL_RESISTANCE_MIN, MODEL_RESISTANCE_MAX, MODEL_PHASE_ANGLE_MIN, MODEL_PHASE_ANGLE_MAX);
}

#endif