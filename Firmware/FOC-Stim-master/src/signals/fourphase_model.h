#ifndef FOCSTIM_FOURPHASE_MODEL
#define FOCSTIM_FOURPHASE_MODEL

#include "bsp/bsp.h"

#if defined(BSP_ENABLE_FOURPHASE)

#include "complex.h"
#include "vec.h"
#include "foc_error.h"
#include "signals/output_limits.h"
#include "signals/multi_osc_scheduler.h"

#include <atomic>
#include <cstdint>
#include <functional>

class FourphaseModel {
public:
    FourphaseModel() {};

    void init(std::function<void(FOCError)> emergency_stop_fn);

    // v3.1 Upgrade #3: Register mid-pulse UART poll callback invoked inside the producer queue wait loop
    // (every 8 samples = 160 us when producer lead >= 16 samples). When the callback returns true (e.g.
    // disarm or fractionation fast-cut received), the active pulse smoothly tapers to 0.0 A over
    // FAST_CUT_TAPER_SAMPLES (50 samples = 1.0 ms at 50 kHz) and terminates early (~1.5 ms total cut latency).
    void set_mid_pulse_fast_cut_poll(std::function<bool()> poll_fn) {
        this->mid_pulse_fast_cut_poll_fn = poll_fn;
    }

    void play_pulse(
        Complex p1, Complex p2, Complex p3, Complex p4,
        float carrier_frequency,
        float pulse_width, float rise_time,
        float estop_current_limit, OutputLimits limits, OutputStage stage);

    void play_pulse_multi(
        const MultiOscSummedPlan& plan,
        float estop_current_limit,
        OutputStage stage);

    // Converts z1..z4 from previous_frequency back to ref_frequency_hz (Item 15)
    void normalize_impedance_to_reference(float ref_frequency_hz, OutputStage stage);

    Vec4f estimate_rms_current(float dt);

    void debug_stats_teleplot();

    void interrupt_fn();
    void accumulate_errors();
    void model_update(Complex p1, Complex p2, Complex p3, Complex p4);

    // electrode impedance
    Complex z1 = Complex(0, 0);
    Complex z2 = Complex(0, 0);
    Complex z3 = Complex(0, 0);
    Complex z4 = Complex(0, 0);


    // stats for one pulse, reset after every pulse.
    struct {
        Vec4f current_squared = Vec4f(0, 0, 0, 0);
        Vec4f current_max = Vec4f(0, 0, 0, 0);
        float v_bus_min = 0;    // the min/max bus voltage observed during the pulse
        float v_bus_max = 0;
        float v_drive_requested = 0;
        float v_drive_actual = 0;         // v_drive of the pulse
        float volt_seconds = 0;
        int min_producer_queue_slack = 256; // Minimum queue slack before producer stall
        int max_producer_queue_lead = 0;    // Peak producer queue lead (samples)
        int min_producer_queue_lead = 20;   // v2.8 Issue #28: Minimum post-warmup producer lead (samples; <0 means underrun)
        uint32_t max_producer_sample_cycles = 0; // v2.8 Issue #28: Worst-case CPU cycles per producer sample step
        bool early_cut_triggered = false;   // v3.1: True if mid-pulse 1.0 ms fast-cut taper aborted the pulse early
    } pulse_stats;

    // total stats, can be reset by caller.
    struct {
        Vec4f current_squared = Vec4f(0, 0, 0, 0);
        Vec4f current_max = Vec4f(0, 0, 0, 0);
        float volt_seconds = 0;
        int min_producer_queue_lead = 20;        // v2.8 Issue #28: Worst-case (minimum) post-warmup producer lead across window
        uint32_t max_producer_sample_cycles = 0; // v2.8 Issue #28: Worst-case CPU cycles per producer sample across window
    } total_stats;

    static constexpr int CONTEXT_SIZE = 256;
    static constexpr int max_producer_queue_length = 48;    // v4: ~1 ms of lead absorbs ISR/UART/poll stalls
    static constexpr int min_producer_queue_length = 10;    // (producer_index - interrupt_index) % CONTEXT_SIZE
    static constexpr int interrupt_headstart = 48;          // v4: start the 50 kHz ISR with a full ~1 ms queue
    static constexpr int max_updater_lag = 50;              // (interrupt_index - updater_index)  % CONTEXT_SIZE
    static constexpr int FAST_CUT_TAPER_SAMPLES = 50;       // v3.1: 50 samples = 1.0 ms raised-cosine fast-cut taper at 50 kHz

    int producer_index;
    int updater_index;
    volatile int interrupt_index;
    volatile bool interrupt_finished;
    int skipped_update_steps;
    int pulse_length_samples = 0;

    float current_limit;
    bool current_limit_exceeded;

    Complex cmd_IQ_1 = {};
    Complex cmd_IQ_2 = {};
    Complex cmd_IQ_3 = {};
    Complex cmd_IQ_4 = {};

    Complex meas_IQ_1 = {};
    Complex meas_IQ_2 = {};
    Complex meas_IQ_3 = {};
    Complex meas_IQ_4 = {};

    Complex phase_IQ_1 = {};
    Complex phase_IQ_2 = {};
    Complex phase_IQ_3 = {};
    Complex phase_IQ_4 = {};

    Complex phase_IQ_avg_1 = {};
    Complex phase_IQ_avg_2 = {};
    Complex phase_IQ_avg_3 = {};
    Complex phase_IQ_avg_4 = {};

    Vec4f integrated_cmd = {};
    Vec4f integrated_meas = {};

    std::function<void(FOCError)> emergency_stop_fn;
    std::function<bool()> mid_pulse_fast_cut_poll_fn;

    float previous_frequency;

    struct {
        float sine;     // just sin(theta)
        float cosine;   // just cos(theta)

        float i1_cmd;   // commanded current (summed across voices for PWM deadtime comp)
        float i2_cmd;
        float i3_cmd;
        float i4_cmd;

        float v1_cmd;   // commanded voltage (summed across voices for PWM)
        float v2_cmd;
        float v3_cmd;
        float v4_cmd;

        float v1_cmd_dom; // dominant voice in-phase voltage for phase_IQ estimation (Item 8)
        float v2_cmd_dom;
        float v3_cmd_dom;
        float v4_cmd_dom;

        float v1_cmd_quadrature;   // dominant voice voltage shifted 90 deg
        float v2_cmd_quadrature;
        float v3_cmd_quadrature;
        float v4_cmd_quadrature;

        float i1_meas;  // measured current
        float i2_meas;
        float i3_meas;
        float i4_meas;
    } context[CONTEXT_SIZE];
};

#endif
#endif
