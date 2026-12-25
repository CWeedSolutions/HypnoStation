#include "signals/multi_osc_scheduler.h"
#include "foc_utils.h"

namespace {
Vec4f g_electrode_calib_db{0.0f, 0.0f, 0.0f, 0.0f};
float g_center_reduction = 0.14f;
float g_pulse_interval_random = 0.0f;
float   g_pulse_floor_frac   = 0.0f;
uint8_t g_doublet_mask       = 0u;
float   g_doublet_gap_sec    = 0.005f;
// v4/v3 engine 2
float   g_tau_sec            = 0.0f;     // chronaxie; 0 = currents are plain mA (no Q0 carrier compensation)
float   g_area_cm2           = 10.0f;    // smallest active electrode area (default 10 cm2 for wrapped Glans 2"x2" pad)
float   g_shannon_k          = 1.55f;    // v3.3 comfort-safe default k = 1.55 (true half-cycle Q_phys = I / (pi * f), well below Shannon 1.85)
float   g_level_cap_amps     = 0.0f;     // user's power cap (body amps) from MOSC_CMD_SET_LEVEL_CAP; 0 = unknown
bool    g_shape_active       = false;    // last 0xA5 frame carried per-voice shape codes
MultiOscVoiceShape g_voice_shape[MULTI_OSC_MAX_VOICES] = {};
uint32_t g_charge_limit_events = 0;
uint32_t g_carrier_adapt_events = 0;
// v3: 3P Sagittal-Chain Clarke carrier ellipticity (e in [0,1]), handedness (false=C->B->A, true=A->B->C)
// and site-specific effective contact areas (A Glans=10, B Scrotum=18, C Perineum=22, D=18 cm2)
float   g_carrier_ellipticity = 0.0f;
bool    g_carrier_hand_abc    = false;
float   g_pad_area_cm2[4]     = {10.0f, 18.0f, 22.0f, 18.0f};
} // namespace

void MultiOscScheduler::set_global_safety_params(float tau_sec, float area_cm2, float shannon_k) {
    g_tau_sec    = (std::isfinite(tau_sec) && tau_sec > 0.0f) ? std::clamp(tau_sec, 100e-6f, 1000e-6f) : 0.0f;
    g_area_cm2   = (std::isfinite(area_cm2) && area_cm2 > 0.0f) ? std::clamp(area_cm2, 0.25f, 64.0f) : 10.0f;
    g_shannon_k  = std::isfinite(shannon_k) ? std::clamp(shannon_k, 0.94f, 2.0f) : 1.55f;
}
float MultiOscScheduler::get_global_tau_sec() { return g_tau_sec; }
float MultiOscScheduler::get_global_area_cm2() { return g_area_cm2; }
float MultiOscScheduler::get_global_shannon_k() { return g_shannon_k; }
float MultiOscScheduler::charge_limit_coulomb() {
    // Shannon-type criterion log10(Q^2 / A) <= k  ->  Q_max = sqrt(10^k * A)  [uC, cm2]
    return std::sqrt(std::pow(10.0f, g_shannon_k) * g_area_cm2) * 1e-6f;
}
float MultiOscScheduler::charge_limit_coulomb_for_pad(int ch) {
    const float a = get_global_pad_area_cm2(ch);
    return std::sqrt(std::pow(10.0f, g_shannon_k) * a) * 1e-6f;
}
float MultiOscScheduler::rms_limit_amps(float carrier_hz) {
    float lim = (carrier_hz < 400.0f) ? 0.050f : ((carrier_hz < 1500.0f) ? 0.080f : 0.100f);
    if (g_area_cm2 < 2.0f) lim *= std::max(0.125f, g_area_cm2 / 2.0f);
    return lim;
}
float MultiOscScheduler::rms_limit_amps_for_pad(int ch, float carrier_hz) {
    float lim = (carrier_hz < 400.0f) ? 0.050f : ((carrier_hz < 1500.0f) ? 0.080f : 0.100f);
    const float a = get_global_pad_area_cm2(ch);
    if (a < 2.0f) lim *= std::max(0.125f, a / 2.0f);
    return lim;
}
void MultiOscScheduler::set_global_field_config(float ellipticity, bool handedness_abc, const float pad_areas_cm2[4]) {
    g_carrier_ellipticity = std::isfinite(ellipticity) ? std::clamp(ellipticity, 0.0f, 1.0f) : 0.0f;
    g_carrier_hand_abc    = handedness_abc;
    if (pad_areas_cm2 != nullptr) {
        for (int c = 0; c < 4; ++c) {
            if (std::isfinite(pad_areas_cm2[c]) && pad_areas_cm2[c] >= 0.25f) {
                g_pad_area_cm2[c] = std::clamp(pad_areas_cm2[c], 0.25f, 64.0f);
            }
        }
    }
}
float MultiOscScheduler::get_global_carrier_ellipticity() { return g_carrier_ellipticity; }
bool  MultiOscScheduler::get_global_carrier_handedness_abc() { return g_carrier_hand_abc; }
float MultiOscScheduler::get_global_pad_area_cm2(int ch) {
    if (ch >= 0 && ch < 4 && std::isfinite(g_pad_area_cm2[ch]) && g_pad_area_cm2[ch] >= 0.25f) {
        return g_pad_area_cm2[ch];
    }
    return g_area_cm2;
}
MultiOscBinaryControlPacket MultiOscScheduler::encode_field_config_control_packet(
    float ellipticity, bool handedness_abc, const float pad_areas_cm2[4]
) {
    MultiOscBinaryControlPacket pkt{};
    pkt.magic = MULTI_OSC_CONTROL_MAGIC;
    pkt.cmd   = MOSC_CMD_SET_FIELD_CONFIG;
    const uint32_t e_pct = static_cast<uint32_t>(std::clamp(std::lround(
        (std::isfinite(ellipticity) ? std::clamp(ellipticity, 0.0f, 1.0f) : 0.0f) * 100.0f), 0L, 100L));
    pkt.param_u8 = static_cast<uint8_t>((e_pct & 0x7Fu) | (handedness_abc ? 0x80u : 0x00u));
    pkt.flags    = 0;
    uint32_t req = 0u;
    for (int c = 0; c < 4; ++c) {
        const float a = (pad_areas_cm2 && std::isfinite(pad_areas_cm2[c]) && pad_areas_cm2[c] > 0.0f)
                            ? std::clamp(pad_areas_cm2[c], 0.25f, 63.75f)
                            : 0.0f;
        const uint32_t q = static_cast<uint32_t>(std::clamp(std::lround(a / 0.25f), 0L, 255L));
        req |= (q << (c * 8));
    }
    pkt.req_id = req;
    return pkt;
}
bool MultiOscScheduler::apply_field_config_control_packet(const MultiOscBinaryControlPacket& pkt) {
    if (pkt.magic != MULTI_OSC_CONTROL_MAGIC || pkt.cmd != MOSC_CMD_SET_FIELD_CONFIG) return false;
    const float e = static_cast<float>(std::min<uint8_t>(pkt.param_u8 & 0x7Fu, 100u)) * 0.01f;
    const bool hand_abc = (pkt.param_u8 & 0x80u) != 0;
    float areas[4] = {g_pad_area_cm2[0], g_pad_area_cm2[1], g_pad_area_cm2[2], g_pad_area_cm2[3]};
    for (int c = 0; c < 4; ++c) {
        const uint32_t q = (pkt.req_id >> (c * 8)) & 0xFFu;
        if (q > 0u) areas[c] = static_cast<float>(q) * 0.25f;
    }
    set_global_field_config(e, hand_abc, areas);
    return true;
}
void MultiOscScheduler::set_global_level_cap_amps(float cap_amps) {
    g_level_cap_amps = (std::isfinite(cap_amps) && cap_amps > 0.0f) ? std::min(cap_amps, 0.200f) : 0.0f;
}
float MultiOscScheduler::get_global_level_cap_amps() { return g_level_cap_amps; }
MultiOscBinaryControlPacket MultiOscScheduler::encode_level_cap_control_packet(float cap_amps) {
    MultiOscBinaryControlPacket pkt{};
    pkt.magic = MULTI_OSC_CONTROL_MAGIC;
    pkt.cmd   = MOSC_CMD_SET_LEVEL_CAP;
    float c = (std::isfinite(cap_amps) && cap_amps > 0.0f) ? cap_amps : 0.0f;
    std::memcpy(&pkt.req_id, &c, sizeof(c));
    return pkt;
}
bool MultiOscScheduler::apply_level_cap_control_packet(const MultiOscBinaryControlPacket& pkt) {
    if (pkt.magic != MULTI_OSC_CONTROL_MAGIC || pkt.cmd != MOSC_CMD_SET_LEVEL_CAP) return false;
    float c = 0.0f;
    std::memcpy(&c, &pkt.req_id, sizeof(c));
    if (!std::isfinite(c) || c < 0.0f) return false;
    set_global_level_cap_amps(c);
    return true;
}
bool MultiOscScheduler::get_global_shape_active() { return g_shape_active; }
void MultiOscScheduler::set_global_shape_active(bool active) { g_shape_active = active; }
MultiOscVoiceShape MultiOscScheduler::get_global_voice_shape(int v) {
    return (v >= 0 && v < MULTI_OSC_MAX_VOICES) ? g_voice_shape[v] : MultiOscVoiceShape{};
}
void MultiOscScheduler::set_global_voice_shape_for(int v, const MultiOscVoiceShape& sh) {
    if (v >= 0 && v < MULTI_OSC_MAX_VOICES) g_voice_shape[v] = sh;
}
uint32_t MultiOscScheduler::get_global_charge_limit_events() { return g_charge_limit_events; }
uint32_t MultiOscScheduler::get_global_carrier_adapt_events() { return g_carrier_adapt_events; }

void MultiOscScheduler::scale_plan(MultiOscSummedPlan& plan, float scale) {
    if (!(scale < 1.0f)) return;
    scale = std::max(0.0f, scale);
    auto sc = [scale](MultiOscProjectedVoice& pv) {
        pv.p1 = pv.p1 * scale; pv.p2 = pv.p2 * scale; pv.p3 = pv.p3 * scale; pv.p4 = pv.p4 * scale;
        pv.v1 = pv.v1 * scale; pv.v2 = pv.v2 * scale; pv.v3 = pv.v3 * scale; pv.v4 = pv.v4 * scale;
        if (pv.harmonic_active) {
            pv.h_p1 = pv.h_p1 * scale; pv.h_p2 = pv.h_p2 * scale; pv.h_p3 = pv.h_p3 * scale; pv.h_p4 = pv.h_p4 * scale;
            pv.h_v1 = pv.h_v1 * scale; pv.h_v2 = pv.h_v2 * scale; pv.h_v3 = pv.h_v3 * scale; pv.h_v4 = pv.h_v4 * scale;
        }
        pv.driving_current_amps *= scale;
        pv.volt_seconds         *= scale;
        pv.v_drive              *= scale;
    };
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (plan.voices[v].active) sc(plan.voices[v]);
    }
    if (plan.harmonic_steer_voice.active) sc(plan.harmonic_steer_voice);
    plan.total_volt_seconds        *= scale;
    plan.total_v_drive_actual      *= scale;
    plan.max_channel_peak_cmd_amps *= scale;
    plan.scale_factor              *= scale;
}

float MultiOscScheduler::rms_limit_step(const MultiOscSummedPlan& plan, float dt_since_last_sec, float drv_per_body_ratio) {
    const float ratio = (std::isfinite(drv_per_body_ratio) && drv_per_body_ratio > 1e-6f) ? drv_per_body_ratio : 1.0f;
    const float dt    = (std::isfinite(dt_since_last_sec) && dt_since_last_sec > 0.0f) ? std::min(dt_since_last_sec, 10.0f) : 0.0f;
    const float decay = std::exp(-dt);   // 1 s time constant
    float energy[4] = {0.0f, 0.0f, 0.0f, 0.0f};   // integral of I^2 dt (body amps^2 * s) this pulse
    float min_f_ch[4] = {1e9f, 1e9f, 1e9f, 1e9f}; // lowest active carrier frequency on each electrode
    float f_dom = 800.0f;
    if (plan.active_count > 0) f_dom = plan.voices[plan.dominant_voice_index].carrier_frequency_hz;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        const auto& pv = plan.voices[v];
        if (!pv.active) continue;
        const float fall = (pv.fall_duration_seconds > 0.0f) ? pv.fall_duration_seconds : pv.rise_duration_seconds;
        // raised-cosine ramps carry 3/8 of the plateau energy; sine carrier rms^2 = peak^2 / 2
        const float eff = std::max(0.0f, pv.pulse_duration_seconds - 0.625f * (pv.rise_duration_seconds + fall)) *
                          static_cast<float>(std::clamp(pv.burst_count, 1, MULTI_OSC_MAX_BURSTS_PER_WINDOW));
        const float mags[4] = {std::abs(pv.p1), std::abs(pv.p2), std::abs(pv.p3), std::abs(pv.p4)};
        const float hmag[4] = {pv.harmonic_active ? std::abs(pv.h_p1) : 0.0f, pv.harmonic_active ? std::abs(pv.h_p2) : 0.0f,
                               pv.harmonic_active ? std::abs(pv.h_p3) : 0.0f, pv.harmonic_active ? std::abs(pv.h_p4) : 0.0f};
        for (int c = 0; c < 4; ++c) {
            const float ib = mags[c] / ratio, ih = hmag[c] / ratio;
            if (ib > 1e-6f || ih > 1e-6f) {
                min_f_ch[c] = std::min(min_f_ch[c], pv.carrier_frequency_hz);
            }
            energy[c] += 0.5f * (ib * ib + ih * ih) * eff;
        }
    }
    float scale = 1.0f;
    for (int c = 0; c < 4; ++c) {
        const float f_c   = (min_f_ch[c] < 1e8f) ? min_f_ch[c] : f_dom;
        const float lim_c = rms_limit_amps_for_pad(c, f_c);
        const float lim2_c = lim_c * lim_c;
        const float base = rms_ms_[c] * decay;
        if (energy[c] > 1e-12f && base + energy[c] > lim2_c) {
            const float s2 = std::max(0.0f, lim2_c - base) / energy[c];
            scale = std::min(scale, std::sqrt(s2));
        }
    }
    for (int c = 0; c < 4; ++c) {
        rms_ms_[c] = rms_ms_[c] * decay + energy[c] * scale * scale;
    }
    return scale;
}

int MultiOscScheduler::step_event_scheduler(
    const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
    float dt_seconds,
    MultiOscVoiceParams out[MULTI_OSC_MAX_VOICES],
    float* out_next_total_duration_sec
) {
    if (!std::isfinite(dt_seconds) || dt_seconds < 0.0f) dt_seconds = 0.0f;
    if (dt_seconds > MULTI_OSC_MAX_SCHEDULER_DT_SEC) dt_seconds = MULTI_OSC_MAX_SCHEDULER_DT_SEC;

    bool  valid[MULTI_OSC_MAX_VOICES] = {false, false, false};
    float f_pulse[MULTI_OSC_MAX_VOICES] = {50.0f, 50.0f, 50.0f};
    float dur[MULTI_OSC_MAX_VOICES] = {0.005f, 0.005f, 0.005f};
    MultiOscVoiceShape sh[MULTI_OSC_MAX_VOICES];
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        out[v] = voices[v];
        out[v].amplitude_amps = 0.0f;
        out[v].burst_count = 0;
        out[v].start_offset_seconds = 0.0f;
        for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) out[v].start_offsets_seconds[b] = 0.0f;
        sh[v] = g_voice_shape[v];
        const auto& vp = voices[v];
        valid[v] = std::isfinite(vp.amplitude_amps) && std::isfinite(vp.carrier_frequency_hz) &&
                   std::isfinite(vp.pulse_frequency_hz) && vp.amplitude_amps > 0.0005f && vp.electrodes.max() > 0.001f;
        if (!valid[v]) {
            phase_accum_[v] = 0.0f;
            pend_n_[v] = 0;
            continue;
        }
        f_pulse[v] = std::clamp(vp.pulse_frequency_hz, 1.0f, 150.0f);
        const float f_carr = std::clamp(vp.carrier_frequency_hz, 300.0f, MULTI_OSC_MAX_CARRIER_FREQ_HZ);
        const float w = std::clamp(vp.pulse_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f);
        dur[v] = std::min(MULTI_OSC_MAX_PULSE_DURATION_SEC, w / f_carr);
    }
    // a fill voice whose anchor is gone has nothing to lock to
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (valid[v] && sh[v].fill_role && (sh[v].anchor == v || !valid[sh[v].anchor])) {
            pend_n_[v] = 0;
            valid[v] = false;
        }
    }

    // advance time
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!valid[v]) continue;
        if (!sh[v].fill_role) phase_accum_[v] = std::min(6.0f, phase_accum_[v] + dt_seconds * f_pulse[v]);
        for (int k = 0; k < pend_n_[v]; ++k) pend_wait_[v][k] -= dt_seconds;
    }

    // earliest event (ties -> lowest voice index, i.e. the anchor)
    int   pick = -1, pick_pend = -1;
    float best = 1e9f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!valid[v]) continue;
        if (!sh[v].fill_role) {
            const float ttc = (1.0f - phase_accum_[v]) / f_pulse[v];
            if (ttc < best - 1e-7f) { best = ttc; pick = v; pick_pend = -1; }
        }
        for (int k = 0; k < pend_n_[v]; ++k) {
            if (pend_wait_[v][k] < best - 1e-7f) { best = pend_wait_[v][k]; pick = v; pick_pend = k; }
        }
    }
    auto next_event_after = [&](float now_offset) {
        float nxt = 1.0f;
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (!valid[v]) continue;
            if (!sh[v].fill_role) nxt = std::min(nxt, (1.0f - phase_accum_[v]) / f_pulse[v]);
            for (int k = 0; k < pend_n_[v]; ++k) nxt = std::min(nxt, pend_wait_[v][k]);
        }
        return std::max(now_offset, nxt);
    };
    constexpr float kTol = 0.0004f;
    if (pick < 0) {
        if (out_next_total_duration_sec) *out_next_total_duration_sec = 0.020f;
        return 0;
    }
    if (best > kTol) {
        if (out_next_total_duration_sec) *out_next_total_duration_sec = best;
        return 0;
    }

    float gain = 1.0f;
    bool  fire = true;
    if (pick_pend >= 0) {
        gain = pend_gain_[pick][pick_pend];
        for (int k = pick_pend; k + 1 < pend_n_[pick]; ++k) {
            pend_wait_[pick][k] = pend_wait_[pick][k + 1];
            pend_gain_[pick][k] = pend_gain_[pick][k + 1];
        }
        pend_n_[pick]--;
    } else {
        // primary beat of a free voice: v3 replaces white jitter & pulse drops with bounded 1/f pink-noise wander
        // (< 8% adjacent-beat step so Smooth/Flutter class never breaks) and adds shaped multiplet contours + CIT onsets.
        const MultiOscVoiceShape& s0 = sh[pick];
        const float T = 1.0f / f_pulse[pick];
        const float j = std::clamp(s0.jitter, 0.0f, 0.35f);
        const float mod = (j > 0.0f) ? next_pink_wander(pick, j) : 0.0f;
        phase_accum_[pick] = std::clamp(phase_accum_[pick] - (1.0f + mod), -4.0f, 5.0f);
        // After a stall (e.g. boost not ready) the accumulator can hold several whole beats. Discard them instead of
        // replaying them back to back 0.3 ms apart: keep only the fractional phase.
        if (phase_accum_[pick] >= 1.0f) phase_accum_[pick] -= std::floor(phase_accum_[pick]);
        if (s0.accent_alternate) {
            accent_phase_[pick] = !accent_phase_[pick];
            gain = accent_phase_[pick] ? 1.0f : (1.0f / 1.15f);
        }
        // v3 shaped multiplet contour helper (all bursts strictly >= 0.35 Rule 2 floor)
        auto contour_gain = [](uint8_t contour, int m, int k) -> float {
            if (m <= 1 || contour == CONTOUR_FLAT) return 1.0f;
            if (contour == CONTOUR_VELVET_SWELL) {
                static constexpr float k2[2] = {0.72f, 1.00f};
                static constexpr float k3[3] = {0.60f, 0.85f, 1.00f};
                static constexpr float k4[4] = {0.55f, 0.72f, 0.88f, 1.00f};
                return (m == 2) ? k2[k] : ((m == 3) ? k3[k] : k4[k]);
            }
            if (contour == CONTOUR_TEARDROP) {
                static constexpr float k2[2] = {1.00f, 0.72f};
                static constexpr float k3[3] = {1.00f, 0.78f, 0.58f};
                static constexpr float k4[4] = {1.00f, 0.84f, 0.68f, 0.54f};
                return (m == 2) ? k2[k] : ((m == 3) ? k3[k] : k4[k]);
            }
            // CONTOUR_PEARL (Symmetric Pearl)
            static constexpr float k2[2] = {0.85f, 1.00f};
            static constexpr float k3[3] = {0.70f, 1.00f, 0.70f};
            static constexpr float k4[4] = {0.65f, 0.92f, 1.00f, 0.72f};
            return (m == 2) ? k2[k] : ((m == 3) ? k3[k] : k4[k]);
        };

        const bool cit_rising_edge = s0.cit_onset && !cit_prev_[pick];
        cit_prev_[pick] = s0.cit_onset;

        if (fire) {
            const int   m   = std::clamp<int>(s0.multiplet, 1, 4);
            const float gap = std::clamp(s0.multiplet_gap_sec, 0.002f, 0.008f);
            float group = dur[pick];
            if (s0.cit_onset && m == 3) {
                // v3 Catch-Like Bulbocavernosus Throb: [1.0, 1.0, 0.75] with 5 ms CIT onset doublet
                const float cit_gap = 0.005f;
                push_pending(pick, dur[pick] + cit_gap, gain * 1.00f);
                push_pending(pick, 2.0f * dur[pick] + cit_gap + gap, gain * 0.75f);
                group = 3.0f * dur[pick] + cit_gap + gap;
            } else if (s0.cit_onset && m == 1) {
                // v3 Surge-onset CIT doublet: prepend a single 5.5 ms full-level doublet strictly on surge onset
                if (cit_rising_edge && (dur[pick] * 2.0f + 0.0055f) < T) {
                    push_pending(pick, dur[pick] + 0.0055f, gain * 1.00f);
                    group = 2.0f * dur[pick] + 0.0055f;
                }
            } else {
                const float g0 = contour_gain(s0.contour, m, 0);
                for (int k = 1; k < m; ++k) {
                    const float gk = contour_gain(s0.contour, m, k);
                    push_pending(pick, static_cast<float>(k) * (dur[pick] + gap), gain * gk);
                }
                gain *= g0;
                group = static_cast<float>(m) * dur[pick] + static_cast<float>(m - 1) * gap;
            }
            // phase-locked gap fills of every voice anchored to this one: equal silent gaps across the beat
            for (int u = 0; u < MULTI_OSC_MAX_VOICES; ++u) {
                if (u == pick || !valid[u] || !sh[u].fill_role || sh[u].anchor != pick) continue;
                pend_n_[u] = 0;   // a new beat supersedes any fill of the previous beat that did not get to fire
                const float avail = T - group;
                int n = std::clamp<int>(sh[u].fill_count, 1, 4);
                while (n > 0 && (avail - static_cast<float>(n) * dur[u]) / static_cast<float>(n + 1) < 0.0005f) n--;
                if (n <= 0) continue;
                const float sgap = (avail - static_cast<float>(n) * dur[u]) / static_cast<float>(n + 1);
                for (int k = 1; k <= n; ++k) {
                    const float fg = contour_gain(sh[u].contour, n, k - 1);
                    push_pending(u, group + static_cast<float>(k) * sgap + static_cast<float>(k - 1) * dur[u], fg);
                }
            }
        }
    }

    if (!fire) {
        if (out_next_total_duration_sec) *out_next_total_duration_sec = std::max(0.0002f, next_event_after(0.0f));
        return 0;
    }
    out[pick].amplitude_amps       = voices[pick].amplitude_amps * gain;
    out[pick].burst_count          = 1;
    out[pick].start_offset_seconds = 0.0f;
    out[pick].start_offsets_seconds[0] = 0.0f;
    out[pick].pulse_fall_cycles    = sh[pick].fall_cycles;
    // Nothing else may start before this burst has ended (+0.3 ms): voices due meanwhile wait for the gap.
    if (out_next_total_duration_sec) *out_next_total_duration_sec = next_event_after(dur[pick] + 0.0003f);
    return 1;
}

void MultiOscScheduler::set_global_voice_shape(float pulse_floor_frac, uint8_t doublet_mask, float doublet_gap_sec) {
    g_pulse_floor_frac = std::isfinite(pulse_floor_frac) ? std::clamp(pulse_floor_frac, 0.0f, 0.90f) : 0.0f;
    g_doublet_mask     = static_cast<uint8_t>(doublet_mask & 0x07u);
    g_doublet_gap_sec  = std::isfinite(doublet_gap_sec) ? std::clamp(doublet_gap_sec, 0.002f, 0.010f) : 0.005f;
}
float MultiOscScheduler::get_global_pulse_floor() { return g_pulse_floor_frac; }
uint8_t MultiOscScheduler::get_global_doublet_mask() { return g_doublet_mask; }
float MultiOscScheduler::get_global_doublet_gap_sec() { return g_doublet_gap_sec; }

MultiOscBinaryControlPacket MultiOscScheduler::encode_voice_shape_control_packet(
    float pulse_floor_frac, uint8_t doublet_mask, float doublet_gap_sec
) {
    MultiOscBinaryControlPacket pkt{};
    pkt.magic    = MULTI_OSC_CONTROL_MAGIC;
    pkt.cmd      = MOSC_CMD_SET_VOICE_SHAPE;
    pkt.param_u8 = static_cast<uint8_t>(doublet_mask & 0x07u);
    pkt.flags    = 0;
    const float floor_pct = std::isfinite(pulse_floor_frac) ? std::clamp(pulse_floor_frac * 100.0f, 0.0f, 90.0f) : 0.0f;
    const float gap_tenth = std::isfinite(doublet_gap_sec) ? std::clamp(doublet_gap_sec * 10000.0f, 20.0f, 100.0f) : 50.0f;
    pkt.req_id = static_cast<uint32_t>(std::lround(floor_pct)) |
                 (static_cast<uint32_t>(std::lround(gap_tenth)) << 8);
    return pkt;
}

bool MultiOscScheduler::apply_voice_shape_control_packet(const MultiOscBinaryControlPacket& pkt) {
    if (pkt.magic != MULTI_OSC_CONTROL_MAGIC || pkt.cmd != MOSC_CMD_SET_VOICE_SHAPE) return false;
    const uint32_t floor_pct = pkt.req_id & 0xFFu;
    const uint32_t gap_tenth = (pkt.req_id >> 8) & 0xFFu;
    const uint32_t tau_code  = (pkt.req_id >> 16) & 0xFFu;   // tau / 5 us (0 = plain mA)
    const uint32_t area_code = (pkt.req_id >> 24) & 0xFFu;   // 0.25 cm2 units (0 = default 9 cm2)
    const uint32_t k_code    = (pkt.param_u8 >> 3) & 0x1Fu;
    if (floor_pct > 90u) return false;
    set_global_voice_shape(static_cast<float>(floor_pct) * 0.01f,
                           static_cast<uint8_t>(pkt.param_u8 & 0x07u),
                           (gap_tenth >= 20u && gap_tenth <= 100u) ? static_cast<float>(gap_tenth) * 1e-4f : 0.005f);
    const float k = (k_code == 0u) ? 1.30f : std::min(2.0f, 0.90f + 0.04f * static_cast<float>(k_code));
    set_global_safety_params(static_cast<float>(tau_code) * 5e-6f,
                             (area_code == 0u) ? 10.0f : static_cast<float>(area_code) * 0.25f,
                             k);
    return true;
}

void MultiOscScheduler::set_global_pulse_interval_random(float random_fraction) {
    if (!std::isfinite(random_fraction)) {
        g_pulse_interval_random = 0.0f;
        return;
    }
    g_pulse_interval_random = std::clamp(random_fraction, 0.0f, 0.15f);
}

float MultiOscScheduler::get_global_pulse_interval_random() {
    return g_pulse_interval_random;
}

void MultiOscScheduler::set_global_electrode_calibration(Vec4f calib_db, float reduction_in_center) {
    g_electrode_calib_db = Vec4f{
        std::isfinite(calib_db.a) ? std::clamp(calib_db.a, -6.0f, 6.0f) : 0.0f,
        std::isfinite(calib_db.b) ? std::clamp(calib_db.b, -6.0f, 6.0f) : 0.0f,
        std::isfinite(calib_db.c) ? std::clamp(calib_db.c, -6.0f, 6.0f) : 0.0f,
        std::isfinite(calib_db.d) ? std::clamp(calib_db.d, -6.0f, 6.0f) : 0.0f
    };
    if (std::isfinite(reduction_in_center) && reduction_in_center > 0.0f) {
        g_center_reduction = std::clamp(reduction_in_center, 0.001f, 0.200f);
    } else {
        g_center_reduction = 0.14f;
    }
}

Vec4f MultiOscScheduler::get_global_electrode_calib_db() {
    return g_electrode_calib_db;
}

float MultiOscScheduler::get_global_center_reduction() {
    return g_center_reduction;
}

MultiOscBinaryControlPacket MultiOscScheduler::encode_electrode_calib_control_packet(
    Vec4f calib_db,
    float reduction_in_center,
    uint8_t flags
) {
    MultiOscBinaryControlPacket pkt{};
    pkt.magic = MULTI_OSC_CONTROL_MAGIC;
    pkt.cmd   = MOSC_CMD_SET_ELECTRODE_CALIB;
    pkt.flags = flags;
    float c_red = (std::isfinite(reduction_in_center) && reduction_in_center > 0.0f)
                      ? std::clamp(reduction_in_center, 0.001f, 0.200f)
                      : 0.14f;
    pkt.param_u8 = static_cast<uint8_t>(std::clamp(std::round(c_red * 1000.0f), 1.0f, 200.0f));
    const float raw_db[4] = {calib_db.a, calib_db.b, calib_db.c, calib_db.d};
    uint8_t packed_trims[4] = {0, 0, 0, 0};
    for (int i = 0; i < 4; ++i) {
        float v = std::isfinite(raw_db[i]) ? std::clamp(raw_db[i], -6.0f, 6.0f) : 0.0f;
        int8_t tenth_db = static_cast<int8_t>(std::clamp(std::round(v * 10.0f), -60.0f, 60.0f));
        packed_trims[i] = static_cast<uint8_t>(tenth_db);
    }
    uint32_t packed_req_id = static_cast<uint32_t>(packed_trims[0]) |
                             (static_cast<uint32_t>(packed_trims[1]) << 8) |
                             (static_cast<uint32_t>(packed_trims[2]) << 16) |
                             (static_cast<uint32_t>(packed_trims[3]) << 24);
    pkt.req_id = packed_req_id;
    return pkt;
}

bool MultiOscScheduler::apply_electrode_calib_control_packet(const MultiOscBinaryControlPacket& pkt) {
    if (pkt.magic != MULTI_OSC_CONTROL_MAGIC || pkt.cmd != MOSC_CMD_SET_ELECTRODE_CALIB) {
        return false;
    }
    const uint32_t packed = pkt.req_id;
    const int8_t t_a = static_cast<int8_t>(packed & 0xFFu);
    const int8_t t_b = static_cast<int8_t>((packed >> 8) & 0xFFu);
    const int8_t t_c = static_cast<int8_t>((packed >> 16) & 0xFFu);
    const int8_t t_d = static_cast<int8_t>((packed >> 24) & 0xFFu);
    Vec4f db{
        std::clamp(static_cast<float>(t_a) * 0.1f, -6.0f, 6.0f),
        std::clamp(static_cast<float>(t_b) * 0.1f, -6.0f, 6.0f),
        std::clamp(static_cast<float>(t_c) * 0.1f, -6.0f, 6.0f),
        std::clamp(static_cast<float>(t_d) * 0.1f, -6.0f, 6.0f)
    };
    float c_red = (pkt.param_u8 >= 1u && pkt.param_u8 <= 200u)
                      ? (static_cast<float>(pkt.param_u8) * 0.001f)
                      : 0.14f;
    set_global_electrode_calibration(db, c_red);
    return true;
}

ComplexFourphasePoints MultiOscScheduler::project_voice_electrodes(
    float driving_current_amps,
    Vec4f electrodes,
    Vec4f calibration_db,
    float reduction_in_center,
    bool flip_polarity,
    float start_angle,
    bool* io_active_latch
) {
    // Issue #28 & v2.8 Issue #27: Use a 5% relative activation threshold (with 2.5% off-threshold
    // hysteresis when io_active_latch is provided) and zero out sub-threshold residual weights BEFORE
    // calling project_fourphase_2 so an electrode ramping near zero (e.g. (1, 1, 0.01, 0)) stays cleanly
    // in 2-electrode projection without jumping abruptly into 3-electrode projection.
    const float raw_e[4] = {
        std::isfinite(electrodes.a) ? std::max(0.0f, electrodes.a) : 0.0f,
        std::isfinite(electrodes.b) ? std::max(0.0f, electrodes.b) : 0.0f,
        std::isfinite(electrodes.c) ? std::max(0.0f, electrodes.c) : 0.0f,
        std::isfinite(electrodes.d) ? std::max(0.0f, electrodes.d) : 0.0f
    };
    const float max_e = std::max({raw_e[0], raw_e[1], raw_e[2], raw_e[3]});
    if (max_e <= 1e-5f || !std::isfinite(driving_current_amps) || driving_current_amps <= 1e-6f) {
        return ComplexFourphasePoints{
            Complex(0.0f, 0.0f), Complex(0.0f, 0.0f), Complex(0.0f, 0.0f), Complex(0.0f, 0.0f)
        };
    }

    const float on_thresh  = max_e * MULTI_OSC_ELECTRODE_ON_THRESHOLD;
    const float off_thresh = max_e * MULTI_OSC_ELECTRODE_OFF_THRESHOLD;
    bool act[4] = {false, false, false, false};
    float clean_e[4] = {0.0f, 0.0f, 0.0f, 0.0f};

    for (int k = 0; k < 4; ++k) {
        if (io_active_latch != nullptr) {
            if (io_active_latch[k]) {
                act[k] = (raw_e[k] >= off_thresh);
            } else {
                act[k] = (raw_e[k] >= on_thresh);
            }
            io_active_latch[k] = act[k];
        } else {
            act[k] = (raw_e[k] >= on_thresh);
        }
        clean_e[k] = act[k] ? raw_e[k] : 0.0f;
    }

    const int active_electrodes = (act[0] ? 1 : 0) + (act[1] ? 1 : 0) + (act[2] ? 1 : 0) + (act[3] ? 1 : 0);
    if (active_electrodes < 2) {
        return ComplexFourphasePoints{
            Complex(0.0f, 0.0f), Complex(0.0f, 0.0f), Complex(0.0f, 0.0f), Complex(0.0f, 0.0f)
        };
    }

    ComplexFourphasePoints pts = project_fourphase_2(
        driving_current_amps,
        Vec4f{clean_e[0], clean_e[1], clean_e[2], clean_e[3]},
        calibration_db,
        reduction_in_center,
        flip_polarity,
        start_angle
    );

    Complex* p_arr[4] = {&pts.p1, &pts.p2, &pts.p3, &pts.p4};

    if (active_electrodes == 2) {
        int idx0 = -1;
        int idx1 = -1;
        for (int k = 0; k < 4; ++k) {
            if (act[k]) {
                if (idx0 < 0) idx0 = k;
                else idx1 = k;
            } else {
                *p_arr[k] = Complex(0.0f, 0.0f);
            }
        }
        if (idx0 >= 0 && idx1 >= 0) {
            Complex half_diff = (*p_arr[idx0] - *p_arr[idx1]) * 0.5f;
            // v4: a bipolar pair carries ALL of the commanded current from one electrode to the other. The 4-phase
            // intensity normalisation (reduction_in_center, ~14 %) only makes sense when current can also return
            // through a third/fourth electrode, so restore the full magnitude here (phase/polarity unchanged).
            const float mag = std::abs(half_diff);
            if (mag > 1e-9f) half_diff = half_diff * (driving_current_amps / mag);
            *p_arr[idx0] = half_diff;
            *p_arr[idx1] = half_diff * (-1.0f);
        }
    } else if (active_electrodes == 3) {
        // v3.3 Exact Kirchhoff-Triangle 3P Projection (ellip in [0, 1]):
        // Strictly preserves relative commanded electrode weights [wA, wB, wC] (never artificially boosts Scrotum B
        // toward equal magnitude with Glans A), guarantees exact zero-sum (p0 + p1 + p2 == 0) across all ellip in [0, 1],
        // and rotates cleanly from focal dipole (ellip=0) to 120 deg rotating Clarke field (ellip=1) with handedness.
        int idx[3] = {0, 1, 2};
        int ni = 0;
        for (int k = 0; k < 4; ++k) {
            if (act[k] && ni < 3) idx[ni++] = k;
            else *p_arr[k] = Complex(0.0f, 0.0f);
        }
        if (ni == 3) {
            const Vec4f cal_amp = fourphase_calibration_to_amplitude(calibration_db);
            const float cal_arr[4] = {cal_amp.a, cal_amp.b, cal_amp.c, cal_amp.d};
            float m_w[3] = {
                std::max(0.0f, clean_e[idx[0]] * cal_arr[idx[0]]),
                std::max(0.0f, clean_e[idx[1]] * cal_arr[idx[1]]),
                std::max(0.0f, clean_e[idx[2]] * cal_arr[idx[2]])
            };
            int dom = 0;
            if (m_w[1] > m_w[dom]) dom = 1;
            if (m_w[2] > m_w[dom]) dom = 2;
            const int n1 = (dom + 1) % 3;
            const int n2 = (dom + 2) % 3;
            const float a = std::max(1e-6f, m_w[dom]);
            float b = m_w[n1];
            float c = m_w[n2];
            // Enforce Kirchhoff triangle inequality (b + c >= a) minimally while preserving b:c return-path ratio
            if (b + c < a) {
                if (b + c > 1e-6f) {
                    const float sc = a / (b + c);
                    b *= sc;
                    c *= sc;
                } else {
                    b = 0.5f * a;
                    c = 0.5f * a;
                }
            }
            const float cos_ac = std::clamp((a * a + c * c - b * b) / std::max(1e-9f, 2.0f * a * c), -1.0f, 1.0f);
            const float sin_ac = std::sqrt(std::max(0.0f, 1.0f - cos_ac * cos_ac));
            const float ellip  = std::clamp(g_carrier_ellipticity, 0.0f, 1.0f);
            // Handedness: false = C->B->A, true = A->B->C
            const float sgn    = g_carrier_hand_abc ? +1.0f : -1.0f;
            Complex c3[3];
            c3[dom] = Complex(a, 0.0f);
            c3[n2]  = Complex(-c * cos_ac, +sgn * ellip * c * sin_ac);
            c3[n1]  = (c3[dom] + c3[n2]) * (-1.0f);

            const float mag0 = std::abs(c3[0]);
            const float mag1 = std::abs(c3[1]);
            const float mag2 = std::abs(c3[2]);
            const float max_m = std::max({mag0, mag1, mag2, 1e-6f});
            const float min_m = std::min({mag0, mag1, mag2});
            // Gentle neutral-center trim only when energy is genuinely spread across all 3 pads
            const float spread_ratio = std::clamp(min_m / max_m, 0.0f, 1.0f);
            const float center_trim  = 1.0f - std::clamp(reduction_in_center, 0.001f, 0.20f) * spread_ratio * ellip;
            const float gain         = (driving_current_amps * center_trim) / max_m;
            const Complex rot(std::cos(start_angle) * (flip_polarity ? -1.0f : 1.0f),
                              std::sin(start_angle) * (flip_polarity ? -1.0f : 1.0f));
            for (int m = 0; m < 3; ++m) {
                *p_arr[idx[m]] = c3[m] * rot * gain;
            }
        }
    }

    return pts;
}

AxisMoveStatus MultiOscScheduler::apply_axis_move_to(
    SimpleAxis* axes,
    int num_axes,
    uint32_t axis_id,
    float value,
    uint32_t interval_ms,
    uint32_t now_ms,
    bool* out_keepalive_reset
) {
    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = false;
    }
    if (!std::isfinite(value)) {
        return AxisMoveStatus::InvalidAxisValue;
    }
    SimpleAxis* target = find_axis_fast(axes, num_axes, axis_id);
    if (target == nullptr) {
        return AxisMoveStatus::UnknownAxis;
    }
    if (!target->move_to(now_ms, value, interval_ms)) {
        return AxisMoveStatus::InvalidAxisValue;
    }
    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = true;
    }
    return AxisMoveStatus::Ok;
}

AxisMoveStatus MultiOscScheduler::apply_axis_batch_move_to(
    SimpleAxis* axes,
    int num_axes,
    const uint32_t* axis_ids,
    const float* values,
    size_t entry_count,
    uint32_t shared_interval_ms,
    uint32_t now_ms,
    bool* out_keepalive_reset
) {
    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = false;
    }
    if (axes == nullptr || num_axes <= 0 || axis_ids == nullptr || values == nullptr ||
        entry_count == 0 || entry_count > MULTI_OSC_MAX_BATCH_AXES) {
        return AxisMoveStatus::UnknownAxis;
    }

    // Pass 1 (O(1) per entry): Resolve and validate every entry before mutating any axis (atomic batch guarantee)
    SimpleAxis* resolved_targets[MULTI_OSC_MAX_BATCH_AXES];
    for (size_t e = 0; e < entry_count; ++e) {
        if (!std::isfinite(values[e])) {
            return AxisMoveStatus::InvalidAxisValue;
        }
        SimpleAxis* target = find_axis_fast(axes, num_axes, axis_ids[e]);
        if (target == nullptr) {
            return AxisMoveStatus::UnknownAxis;
        }
        resolved_targets[e] = target;
    }

    // Pass 2 (O(1) direct pointer write): Apply all moves with shared_interval_ms without re-scanning
    for (size_t e = 0; e < entry_count; ++e) {
        resolved_targets[e]->move_to(now_ms, values[e], shared_interval_ms);
    }

    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = true;
    }
    return AxisMoveStatus::Ok;
}

AxisMoveStatus MultiOscScheduler::apply_binary_state_packet(
    SimpleAxis* axes,
    int num_axes,
    const MultiOscBinaryStatePacket& pkt,
    uint32_t now_ms,
    bool* out_keepalive_reset,
    bool* out_fast_cut_triggered
) {
    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = false;
    }
    if (out_fast_cut_triggered != nullptr) {
        *out_fast_cut_triggered = false;
    }
    if (pkt.magic != MULTI_OSC_BINARY_MAGIC || axes == nullptr ||
        num_axes < static_cast<int>(MULTI_OSC_CANONICAL_AXIS_COUNT)) {
        return AxisMoveStatus::UnknownAxis;
    }

    // Pass 1: Validate all 13 floating-point fields before mutating any SimpleAxis (atomic guarantee)
    if (!std::isfinite(pkt.steer_2nd_harm)) {
        return AxisMoveStatus::InvalidAxisValue;
    }
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!std::isfinite(pkt.voices[v].amplitude_amps) ||
            !std::isfinite(pkt.voices[v].carrier_freq_hz) ||
            !std::isfinite(pkt.voices[v].pulse_freq_hz) ||
            !std::isfinite(pkt.voices[v].pulse_width_cycles)) {
            return AxisMoveStatus::InvalidAxisValue;
        }
    }

    const bool is_armed        = (pkt.flags & MULTI_OSC_FLAG_ARMED) != 0;
    const bool explicit_fcut   = (pkt.flags & MULTI_OSC_FLAG_FAST_CUT) != 0;
    const bool has_packed_rise = (pkt.flags & MULTI_OSC_FLAG_HAS_VOICE_RISE) != 0;
    const bool has_shape       = (pkt.flags & MULTI_OSC_FLAG_HAS_VOICE_SHAPE) != 0;
    g_shape_active = has_shape;
    if (!has_shape) {
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) g_voice_shape[v] = MultiOscVoiceShape{};
    }
    set_global_pulse_interval_random(is_armed ? unpack_interval_random_fraction(pkt.flags) : 0.0f);
    const uint32_t interval_ms = explicit_fcut
                                     ? std::min<uint32_t>(pkt.ramp_interval_ms, 5u)
                                     : static_cast<uint32_t>(pkt.ramp_interval_ms);

    // Check if an active pulse is being cut to zero (or > 40% instant drop) so mid-pulse fast-cut taper triggers
    float prev_amp_sum = 0.0f;
    float new_amp_sum  = 0.0f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        const int base_idx = v * 9;
        prev_amp_sum += axes[base_idx + 0].get(now_ms);
        float new_v_amp = is_armed ? std::max(0.0f, pkt.voices[v].amplitude_amps) : 0.0f;
        new_amp_sum  += new_v_amp;
    }
    const bool should_fast_cut = explicit_fcut ||
                                 (!is_armed && prev_amp_sum > 0.0005f) ||
                                 (prev_amp_sum > 0.002f && new_amp_sum <= prev_amp_sum * 0.55f);

    constexpr float kInv255 = 1.0f / 255.0f;

    // Pass 2: Direct O(1) array writes across all 28 canonical Multi-Oscillator axes (< 3 us on Cortex-M4F)
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        const int base_idx = v * 9;
        const float v_amp  = is_armed ? std::max(0.0f, pkt.voices[v].amplitude_amps) : 0.0f;
        float v_carr = pkt.voices[v].carrier_freq_hz;
        float v_pf   = pkt.voices[v].pulse_freq_hz;
        if (has_shape) {
            uint32_t pf_code = 0, cf_code = 0;
            v_pf   = strip_low10(v_pf, &pf_code);
            v_carr = strip_low10(v_carr, &cf_code);
            g_voice_shape[v] = decode_shape(pf_code, cf_code);
        }
        float v_w = 6.0f;
        float v_rise = 2.7f;
        unpack_voice_width_and_rise(pkt.voices[v].pulse_width_cycles, has_packed_rise, &v_w, &v_rise);

        axes[base_idx + 0].move_to(now_ms, v_amp,  interval_ms);
        axes[base_idx + 1].move_to(now_ms, v_carr, interval_ms);
        axes[base_idx + 2].move_to(now_ms, v_pf,   interval_ms);
        axes[base_idx + 3].move_to(now_ms, v_w,    interval_ms);
        axes[base_idx + 4].move_to(now_ms, v_rise, interval_ms);
        axes[base_idx + 5].move_to(now_ms, static_cast<float>(pkt.electrodes[v][0]) * kInv255, interval_ms);
        axes[base_idx + 6].move_to(now_ms, static_cast<float>(pkt.electrodes[v][1]) * kInv255, interval_ms);
        axes[base_idx + 7].move_to(now_ms, static_cast<float>(pkt.electrodes[v][2]) * kInv255, interval_ms);
        axes[base_idx + 8].move_to(now_ms, static_cast<float>(pkt.electrodes[v][3]) * kInv255, interval_ms);
    }
    axes[27].move_to(now_ms, pkt.steer_2nd_harm, interval_ms);

    if (out_keepalive_reset != nullptr) {
        *out_keepalive_reset = true;
    }
    if (out_fast_cut_triggered != nullptr) {
        *out_fast_cut_triggered = should_fast_cut;
    }
    return AxisMoveStatus::Ok;
}

int MultiOscScheduler::step_summed_burst_scheduler(
    const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
    float dt_seconds,
    MultiOscVoiceParams out_scheduled_voices[MULTI_OSC_MAX_VOICES],
    float* out_next_total_duration_sec,
    float* out_combined_duty_cycle,
    float* out_width_scale,
    float coalesce_threshold
) {
    if (!std::isfinite(dt_seconds) || dt_seconds < 0.0f) {
        dt_seconds = 0.0f;
    } else if (dt_seconds > MULTI_OSC_MAX_SCHEDULER_DT_SEC) {
        dt_seconds = MULTI_OSC_MAX_SCHEDULER_DT_SEC;
    }
    (void)coalesce_threshold;

    bool is_active[MULTI_OSC_MAX_VOICES]    = {false, false, false};
    float f_pulse_arr[MULTI_OSC_MAX_VOICES] = {50.0f, 50.0f, 50.0f};
    float f_carr_arr[MULTI_OSC_MAX_VOICES]  = {800.0f, 800.0f, 800.0f};
    float width_c_arr[MULTI_OSC_MAX_VOICES] = {6.0f, 6.0f, 6.0f};
    float voice_duty[MULTI_OSC_MAX_VOICES]  = {0.0f, 0.0f, 0.0f};
    float max_voice_duty = 0.0f;

    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        out_scheduled_voices[v] = voices[v];
        out_scheduled_voices[v].start_offset_seconds = 0.0f;
        out_scheduled_voices[v].burst_count          = 0;
        for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) {
            out_scheduled_voices[v].start_offsets_seconds[b] = 0.0f;
        }
        const auto& vp = voices[v];
        bool valid = std::isfinite(vp.amplitude_amps) &&
                     std::isfinite(vp.carrier_frequency_hz) &&
                     std::isfinite(vp.pulse_frequency_hz) &&
                     (vp.amplitude_amps > 0.0005f) &&
                     (vp.electrodes.max() > 0.001f);
        if (!valid) {
            out_scheduled_voices[v].amplitude_amps = 0.0f;
            phase_accum_[v]              = 0.0f;
            summed_voice_width_scale_[v] = 1.0f;
            continue;
        }
        is_active[v] = true;
        float f_pulse = std::clamp(vp.pulse_frequency_hz, 1.0f, 150.0f);
        float f_carr  = std::clamp(vp.carrier_frequency_hz, 300.0f, MULTI_OSC_MAX_CARRIER_FREQ_HZ);
        // Issue #7: Restore 3.0-cycle minimum width (MULTI_OSC_MIN_PULSE_WIDTH_CYCLES = 3.0f)
        float width_c = std::min(std::clamp(vp.pulse_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f),
                                 MULTI_OSC_MAX_PULSE_DURATION_SEC * f_carr);
        f_pulse_arr[v] = f_pulse;
        f_carr_arr[v]  = f_carr;
        width_c_arr[v] = width_c;
        voice_duty[v]  = ((width_c / f_carr) + 0.0003f) * f_pulse;
        if ((g_doublet_mask >> v) & 1u) voice_duty[v] *= 2.0f;   // a doublet voice fires two bursts per cycle
        max_voice_duty = std::max(max_voice_duty, voice_duty[v]);

        phase_accum_[v] = std::min(6.0f, phase_accum_[v] + dt_seconds * f_pulse);
    }

    // Issue #7: Base the duty limit on the time the overlapping bursts actually cover
    // (bounded by the longest/highest-duty burst), NOT the sequential sum of all 3 voices!
    float union_duty = max_voice_duty;
    if (out_combined_duty_cycle != nullptr) {
        *out_combined_duty_cycle = union_duty;
    }
    float width_scale = (union_duty > MULTI_OSC_MAX_SUMMED_DUTY && union_duty > 1e-6f)
                            ? (MULTI_OSC_MAX_SUMMED_DUTY / union_duty)
                            : 1.0f;
    if (out_width_scale != nullptr) {
        *out_width_scale = width_scale;
    }

    // Find the active voice with the earliest due time: ttc[v] = (1.0f - phase_accum_[v]) / f_pulse_arr[v]
    int lead_voice = -1;
    float best_ttc = 1e9f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!is_active[v]) continue;
        float ttc = (1.0f - phase_accum_[v]) / f_pulse_arr[v];
        if (ttc < best_ttc) {
            best_ttc   = ttc;
            lead_voice = v;
        }
    }

    if (lead_voice < 0) {
        if (out_next_total_duration_sec != nullptr) {
            *out_next_total_duration_sec = 0.020f;
        }
        return 0;
    }

    // Never fire a window before its lead voice is due. Callers may arrive early (fixed idle waits, or the
    // inter-pulse micro-dither shortening a pause); tolerate up to 8% of the lead's period (so the dither
    // still varies onsets) and otherwise report the remaining wait and fire nothing.
    if (best_ttc > std::max(0.0005f, 0.08f / f_pulse_arr[lead_voice])) {
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            out_scheduled_voices[v].amplitude_amps = 0.0f;
        }
        if (out_next_total_duration_sec != nullptr) {
            *out_next_total_duration_sec = best_ttc;
        }
        return 0;
    }

    float req_w_arr[MULTI_OSC_MAX_VOICES]   = {0.0f, 0.0f, 0.0f};
    float req_dur_arr[MULTI_OSC_MAX_VOICES] = {0.0f, 0.0f, 0.0f};
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!is_active[v]) continue;
        req_w_arr[v]   = std::max(MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, std::min(20.0f, width_c_arr[v] * width_scale));
        req_dur_arr[v] = std::min(MULTI_OSC_MAX_PULSE_DURATION_SEC, req_w_arr[v] / f_carr_arr[v]);
    }

    float lead_dur_sec = req_dur_arr[lead_voice];
    const float window_start_ttc = std::max(0.0f, best_ttc);

    // Pass 1+2 (v4 IPI fidelity): event-ordered greedy window fill. The lead voice fires at offset 0;
    // then, repeatedly, the voice whose NEXT due time is earliest is placed at its exact sub-window offset
    // whenever that due time falls inside the window's current span (and the burst still ends within the
    // 35 ms cap). Each voice may fire up to MULTI_OSC_MAX_BURSTS_PER_WINDOW bursts, separated from its own
    // previous burst by >= 0.4 ms. Voices due after the span are left for the next window, which the caller
    // starts exactly at that due time (min_time_to_next_sec), so no voice is pulled early or held late
    // except when its due time collides with the 35 ms window cap.
    bool  fired[MULTI_OSC_MAX_VOICES] = {false, false, false};
    bool  exhausted[MULTI_OSC_MAX_VOICES] = {false, false, false};
    int   burst_cnt[MULTI_OSC_MAX_VOICES] = {0, 0, 0};
    float offsets_sec[MULTI_OSC_MAX_VOICES][MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {};
    float window_span_sec = 0.0f;
    bool  any_fired = false;

    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!is_active[v]) {
            out_scheduled_voices[v].amplitude_amps = 0.0f;
            exhausted[v] = true;
        }
    }

    for (int iter = 0; iter < MULTI_OSC_MAX_VOICES * MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++iter) {
        int   pick = -1;
        float pick_delay = 1e9f;
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (exhausted[v] || burst_cnt[v] >= MULTI_OSC_MAX_BURSTS_PER_WINDOW) continue;
            float ttc_v   = (1.0f - phase_accum_[v]) / f_pulse_arr[v];
            float delay_v = std::max(0.0f, ttc_v - window_start_ttc);
            if (burst_cnt[v] > 0) {
                delay_v = std::max(delay_v, offsets_sec[v][burst_cnt[v] - 1] + req_dur_arr[v] + 0.0004f);
            }
            if (delay_v < pick_delay) {
                pick_delay = delay_v;
                pick = v;
            }
        }
        if (pick < 0) break;
        if (any_fired && !(pick_delay < window_span_sec - 0.0005f)) {
            break;  // earliest remaining event is outside this window -> it leads the next window on time
        }
        if (pick_delay + req_dur_arr[pick] > MULTI_OSC_MAX_PULSE_DURATION_SEC) {
            exhausted[pick] = true;  // would overrun the 35 ms window cap: defer this voice to the next window
            continue;
        }
        fired[pick] = true;
        offsets_sec[pick][burst_cnt[pick]++] = pick_delay;
        window_span_sec = std::max(window_span_sec, pick_delay + req_dur_arr[pick]);
        phase_accum_[pick] = std::clamp(phase_accum_[pick] - 1.0f, -4.0f, 5.0f);
        any_fired = true;
        // v4 doublet: a phase-locked second burst `gap` after the end of the primary one (same cycle, no phase
        // advance). Dropped if it would overrun the 35 ms window cap or the per-window burst budget.
        if (((g_doublet_mask >> pick) & 1u) && burst_cnt[pick] < MULTI_OSC_MAX_BURSTS_PER_WINDOW) {
            const float d2 = pick_delay + req_dur_arr[pick] + g_doublet_gap_sec;
            if (d2 + req_dur_arr[pick] <= MULTI_OSC_MAX_PULSE_DURATION_SEC) {
                offsets_sec[pick][burst_cnt[pick]++] = d2;
                window_span_sec = std::max(window_span_sec, d2 + req_dur_arr[pick]);
            }
        }
    }
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!fired[v]) {
            out_scheduled_voices[v].amplitude_amps = 0.0f;
        }
    }
    (void)lead_dur_sec;

    // Pass 3: Compute delivered width per firing voice.
    int scheduled_count  = 0;
    float pulse_span_sec = 0.0f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!fired[v]) continue;
        float req_w   = req_w_arr[v];
        float req_dur = req_dur_arr[v];

        float min_active_f_pulse = f_pulse_arr[v];
        for (int k = 0; k < MULTI_OSC_MAX_VOICES; ++k) {
            if (is_active[k]) min_active_f_pulse = std::min(min_active_f_pulse, f_pulse_arr[k]);
        }
        float max_dur_allowed = MULTI_OSC_MAX_PULSE_DURATION_SEC;
        for (int u = 0; u < MULTI_OSC_MAX_VOICES; ++u) {
            if (is_active[u] && f_pulse_arr[u] > f_pulse_arr[v]) {
                float duty_margin_u   = std::max(0.0f, 0.92f - voice_duty[u]);
                float catchup_slack_u = std::clamp(duty_margin_u * (f_pulse_arr[u] / min_active_f_pulse) * 1.5f, 0.35f, 2.90f);
                float rem_u           = std::max(0.0f, (1.0f + catchup_slack_u - phase_accum_[u]) / f_pulse_arr[u]);
                max_dur_allowed       = std::min(max_dur_allowed, rem_u);
            }
        }

        float deliv_w = req_w;
        if (req_dur > max_dur_allowed) {
            deliv_w = std::max(MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, max_dur_allowed * f_carr_arr[v]);
            if (deliv_w < req_w - 0.05f) {
                summed_voice_shortened_count_[v]++;
            }
        }
        float w_ratio = (req_w > 1e-5f) ? (deliv_w / req_w) : 1.0f;
        summed_voice_width_scale_[v]      = w_ratio;
        summed_voice_width_scale_sum_[v] += w_ratio * static_cast<float>(burst_cnt[v]);
        if (summed_voice_burst_count_[v] == 0 || w_ratio < summed_voice_min_width_scale_[v]) {
            summed_voice_min_width_scale_[v] = w_ratio;
        }
        summed_voice_burst_count_[v] += static_cast<uint32_t>(burst_cnt[v]);

        out_scheduled_voices[v].pulse_width_cycles   = deliv_w;
        out_scheduled_voices[v].burst_count          = burst_cnt[v];
        out_scheduled_voices[v].start_offset_seconds = offsets_sec[v][0];
        for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) {
            out_scheduled_voices[v].start_offsets_seconds[b] = (b < burst_cnt[v]) ? offsets_sec[v][b] : 0.0f;
        }
        if (out_scheduled_voices[v].pulse_rise_cycles * 2.0f > deliv_w) {
            out_scheduled_voices[v].pulse_rise_cycles = deliv_w * 0.5f;
        }
        float last_off = offsets_sec[v][burst_cnt[v] - 1];
        float dur      = std::min(MULTI_OSC_MAX_PULSE_DURATION_SEC, last_off + (deliv_w / f_carr_arr[v]));
        pulse_span_sec = std::max(pulse_span_sec, dur);
        scheduled_count++;
    }

    float min_time_to_next_sec = 1.0f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!is_active[v]) continue;
        float remaining_phase = std::max(0.0f, 1.0f - phase_accum_[v]);
        float dt_to_fire = remaining_phase / f_pulse_arr[v];
        min_time_to_next_sec = std::min(min_time_to_next_sec, dt_to_fire);
    }

    if (out_next_total_duration_sec != nullptr) {
        *out_next_total_duration_sec = std::max(pulse_span_sec, min_time_to_next_sec);
    }

    return scheduled_count;
}

MultiOscSummedPlan MultiOscScheduler::plan_summed_pulse(
    const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
    Vec4f calibration_db,
    float reduction_in_center,
    float encoder_volume,
    float max_body_current_amps,
    float steer_2nd_harmonic_ratio,
    float base_random_angle,
    Complex z1_ref, Complex z2_ref, Complex z3_ref, Complex z4_ref,
    float z_ref_frequency_hz,
    OutputLimits limits,
    OutputStage stage,
    bool (*io_voice_electrode_latch)[4],
    float commanded_level_body_amps,
    float pulse_floor_frac
) {
    MultiOscSummedPlan plan{};
    encoder_volume = std::isfinite(encoder_volume) ? std::clamp(encoder_volume, 0.0f, 1.0f) : 0.0f;
    max_body_current_amps = std::isfinite(max_body_current_amps) ? std::max(0.0f, max_body_current_amps) : 0.0f;
    float max_driving_current = max_body_current_amps * encoder_volume * stage.transformer.current_ratio;

    if (max_driving_current <= 1e-6f) {
        return plan;
    }

    constexpr float kVoicePhaseOffsets[MULTI_OSC_MAX_VOICES] = {0.0f, 2.3999632f, 4.7999265f};

    float max_voice_drv_amps = -1.0f;
    float commanded_total_drv_amps = 0.0f;   // sum of the firing fundamentals' commanded currents
    // v4: the power-cap bound is the commanded LEVEL (sum of all voices' currents, as sent by the ESP32), not just
    // the voices that happen to fire in this window -- otherwise every solo burst carrying 2nd-harmonic steering was
    // cut to 1 / (1 + |r|) of its own current even when far below the cap.
    const float level_drv_amps = (std::isfinite(commanded_level_body_amps) && commanded_level_body_amps > 0.0f)
                                     ? std::min(commanded_level_body_amps, max_body_current_amps) * encoder_volume *
                                           stage.transformer.current_ratio
                                     : -1.0f;
    const float floor_frac = (std::isfinite(pulse_floor_frac) && level_drv_amps > 0.0f)
                                 ? std::clamp(pulse_floor_frac, 0.0f, 0.90f)
                                 : 0.0f;
    float max_pulse_dur_sec  = 0.0f;
    float dominant_width_sec = 0.008f;
    float dominant_rise_sec  = 0.003f;

    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        const auto& vp = voices[v];
        if (!std::isfinite(vp.amplitude_amps) ||
            !std::isfinite(vp.carrier_frequency_hz) ||
            vp.amplitude_amps <= 0.0005f ||
            vp.electrodes.max() <= 0.001f) {
            continue;
        }

        float body_amps = std::clamp(vp.amplitude_amps, 0.0f, max_body_current_amps) * encoder_volume;
        float drv_amps  = body_amps * stage.transformer.current_ratio;
        if (drv_amps <= 1e-5f) continue;
        if (floor_frac > 0.0f) {
            // v4 per-pulse floor: lift the firing voice toward floor x level (never above the level itself).
            drv_amps = std::min(level_drv_amps, std::max(drv_amps, floor_frac * level_drv_amps));
        }

        float f_carr = std::clamp(vp.carrier_frequency_hz, 300.0f, MULTI_OSC_MAX_CARRIER_FREQ_HZ);
        float body_now = drv_amps / stage.transformer.current_ratio;
        // Never let a carrier adaptation lift a voice above what the host allowed for it (its own commanded current,
        // or the user's power cap when the host sent one) or the knob/hardware limit.
        const float body_cap = std::min(max_body_current_amps * encoder_volume,
                                        (g_level_cap_amps > 0.0f) ? g_level_cap_amps * encoder_volume : body_now);
        const float tau = g_tau_sec;
        auto kf = [tau](float f) { return _2PI * (f + 0.5f / tau); };   // A per C of Q0 (strength-duration corrected)
        const float rabs = std::isfinite(steer_2nd_harmonic_ratio) ? std::min(0.5f, std::abs(steer_2nd_harmonic_ratio)) : 0.0f;
        const float hfac = 1.0f + 0.5f * rabs;                           // 2nd harmonic adds |r| at 2f -> |r|/2 charge
        const float qlim = charge_limit_coulomb();
        float f_charge_min = 300.0f;

        // v3.3 Invariant 7: TRUE physical sine half-cycle charge Q_phys = I / (pi * f) <= sqrt(10^k * A_eff[c]).
        // Enforce per-pad post-projection when pad areas are configured so larger pads (e.g. Perineum C 22 cm2)
        // are not prematurely clamped by Glans A's 10 cm2 area before electrode projection; fall back to global
        // pre-projection clamp only when per-pad areas are disabled.
        const bool has_per_pad_areas = (g_pad_area_cm2[0] > 0.0f && g_pad_area_cm2[1] > 0.0f);
        if (qlim > 0.0f && !has_per_pad_areas) {
            float q_phase = body_now * hfac / (_PI * f_carr);
            if (tau > 0.0f) {
                const float q0h = 2.0f * (body_now / kf(f_carr)) * hfac; // Q_phys = 2 * Q0 * (1 + 1/(2*f*tau))
                f_charge_min = (qlim > q0h) ? (0.5f / tau) * q0h / (qlim - q0h) : 1e9f;
            } else {
                f_charge_min = body_now * hfac / (_PI * qlim);
            }
            if (q_phase > qlim * 1.0005f) {
                g_charge_limit_events++;
                const float f_hi  = std::max(f_carr, MULTI_OSC_MAX_CARRIER_FREQ_HZ);
                const float f_new = std::clamp(f_charge_min * 1.001f, f_carr, f_hi);
                if (tau > 0.0f) body_now *= kf(f_new) / kf(f_carr);
                f_carr = f_new;
                body_now = std::min(body_now, body_cap);
                q_phase = body_now * hfac / (_PI * f_carr);
                if (q_phase > qlim) body_now *= qlim / q_phase;
                drv_amps = body_now * stage.transformer.current_ratio;
            }
        }

        float angle = _normalizeAngle(base_random_angle + kVoicePhaseOffsets[v]);
        bool* voice_latch = (io_voice_electrode_latch != nullptr) ? io_voice_electrode_latch[v] : nullptr;
        ComplexFourphasePoints pts = project_voice_electrodes(
            drv_amps,
            vp.electrodes,
            calibration_db,
            reduction_in_center,
            false,
            angle,
            voice_latch
        );

        if (std::abs(pts.p1 + pts.p2 + pts.p3 + pts.p4) > 0.001f) {
            continue;
        }

        // Post-calibration site-specific charge-per-phase guard: each pad c has its own effective area A_eff[c]
        // (10 cm2 Glans A, 18 cm2 Scrotum B, 22 cm2 Perineum C) and may carry calibration_db trim.
        {
            const float proj_drv[4] = {std::abs(pts.p1), std::abs(pts.p2), std::abs(pts.p3), std::abs(pts.p4)};
            float worst_ratio = 0.0f;
            float worst_f_req = f_charge_min;
            for (int c = 0; c < 4; ++c) {
                if (proj_drv[c] <= 1e-6f) continue;
                const float qlim_c = charge_limit_coulomb_for_pad(c);
                if (qlim_c <= 0.0f) continue;
                const float proj_body_c = proj_drv[c] / stage.transformer.current_ratio;
                const float q_c = proj_body_c * hfac / (_PI * f_carr);
                float f_req_c = proj_body_c * hfac / (_PI * qlim_c);
                if (tau > 0.0f) {
                    const float q0h_c = 2.0f * (proj_body_c / kf(f_carr)) * hfac;
                    f_req_c = (qlim_c > q0h_c) ? (0.5f / tau) * q0h_c / (qlim_c - q0h_c) : 1e9f;
                }
                worst_f_req = std::max(worst_f_req, f_req_c);
                worst_ratio = std::max(worst_ratio, q_c / qlim_c);
            }
            f_charge_min = std::max(f_charge_min, worst_f_req);
            if (worst_ratio > 1.0005f) {
                g_charge_limit_events++;
                const float f_hi  = std::max(f_carr, MULTI_OSC_MAX_CARRIER_FREQ_HZ);
                const float f_new = std::clamp(worst_f_req * 1.001f, f_carr, f_hi);
                float gain = 1.0f;
                if (tau > 0.0f && f_new > f_carr) {
                    gain = kf(f_new) / kf(f_carr);
                    if (body_now * gain > body_cap && body_now > 1e-9f) {
                        gain = body_cap / body_now;
                    }
                }
                f_carr = f_new;
                float worst_after = 0.0f;
                for (int c = 0; c < 4; ++c) {
                    if (proj_drv[c] <= 1e-6f) continue;
                    const float qlim_c = charge_limit_coulomb_for_pad(c);
                    if (qlim_c <= 0.0f) continue;
                    const float q_after_c = ((proj_drv[c] / stage.transformer.current_ratio) * gain) * hfac / (_PI * f_carr);
                    worst_after = std::max(worst_after, q_after_c / qlim_c);
                }
                if (worst_after > 1.0f) {
                    gain /= worst_after;
                }
                if (std::abs(gain - 1.0f) > 1e-6f) {
                    pts.p1 = pts.p1 * gain;
                    pts.p2 = pts.p2 * gain;
                    pts.p3 = pts.p3 * gain;
                    pts.p4 = pts.p4 * gain;
                    drv_amps *= gain;
                    body_now *= gain;
                }
            }
        }

        auto vd_at = [&](float f, float a) {
            Complex z1 = (f == z_ref_frequency_hz) ? z1_ref : stage.convert_impedance(z1_ref, z_ref_frequency_hz, f);
            Complex z2 = (f == z_ref_frequency_hz) ? z2_ref : stage.convert_impedance(z2_ref, z_ref_frequency_hz, f);
            Complex z3 = (f == z_ref_frequency_hz) ? z3_ref : stage.convert_impedance(z3_ref, z_ref_frequency_hz, f);
            Complex z4 = (f == z_ref_frequency_hz) ? z4_ref : stage.convert_impedance(z4_ref, z_ref_frequency_hz, f);
            Complex q1 = pts.p1 * a, q2 = pts.p2 * a, q3 = pts.p3 * a, q4 = pts.p4 * a;
            Complex N = (q1 * z1 + q2 * z2 + q3 * z3 + q4 * z4) * (-0.25f);
            return limits.find_v_drive(q1 * z1 + N, q2 * z2 + N, q3 * z3 + N, q4 * z4 + N);
        };
        // v4 (suggestion 2): when a high-carrier voice's Q0-compensated current hits the drive-voltage ceiling, glide its
        // carrier down toward 950 Hz (never below the charge-limit carrier) if that delivers more Q0, before the uniform
        // scale below clamps it, so it does not drop in loudness relative to the ~700 Hz anchor.
        if (tau > 0.0f && f_carr > 950.0f && limits.max_allowed_v_drive > 0.0f) {
            const float vmax = limits.max_allowed_v_drive;
            const float vd0  = vd_at(f_carr, 1.0f);
            if (vd0 > vmax) {
                const float f_lo = std::min(f_carr, std::max(950.0f, f_charge_min));
                float best_f = f_carr;
                float best_score = vmax / vd0;
                for (int c = 1; c <= 4; ++c) {
                    const float fc = f_carr - (f_carr - f_lo) * static_cast<float>(c) / 4.0f;
                    const float a  = kf(fc) / kf(f_carr);
                    const float score = std::min({1.0f, vmax / std::max(1e-9f, vd_at(fc, a)),
                                                  body_cap / std::max(1e-9f, body_now * a)});
                    if (score > best_score + 1e-4f) { best_score = score; best_f = fc; }
                }
                if (best_f != f_carr) {
                    g_carrier_adapt_events++;
                    const float a = kf(best_f) / kf(f_carr);
                    pts.p1 = pts.p1 * a; pts.p2 = pts.p2 * a; pts.p3 = pts.p3 * a; pts.p4 = pts.p4 * a;
                    drv_amps *= a;
                    body_now *= a;
                    f_carr = best_f;
                }
            }
        }

        // Issue #7 & v2.8 Issue #29: Enforce 3.0-cycle minimum width and the minimum rise
        float width_cycles = std::min(std::clamp(vp.pulse_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f),
                                      MULTI_OSC_MAX_PULSE_DURATION_SEC * f_carr);
        float rise_cycles  = std::clamp(vp.pulse_rise_cycles, MULTI_OSC_MIN_PULSE_RISE_CYCLES, 10.0f);
        float fall_cycles  = (std::isfinite(vp.pulse_fall_cycles) && vp.pulse_fall_cycles > 0.01f)
                                 ? std::clamp(vp.pulse_fall_cycles, 0.5f, 10.0f)
                                 : rise_cycles;
        if (rise_cycles + fall_cycles > width_cycles) {
            const float k = width_cycles / (rise_cycles + fall_cycles);
            rise_cycles *= k;
            fall_cycles *= k;
        }

        float v_dur_sec  = std::min(width_cycles / f_carr, MULTI_OSC_MAX_PULSE_DURATION_SEC);
        float v_rise_sec = std::min(rise_cycles / f_carr, v_dur_sec * 0.5f);
        float v_fall_sec = std::min(fall_cycles / f_carr, v_dur_sec - v_rise_sec);
        int   b_cnt      = std::clamp(vp.burst_count, 1, MULTI_OSC_MAX_BURSTS_PER_WINDOW);
        float max_off    = std::max(0.0f, MULTI_OSC_MAX_PULSE_DURATION_SEC - v_dur_sec);

        float v_offsets[MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {0.0f, 0.0f, 0.0f};
        for (int b = 0; b < b_cnt; ++b) {
            float raw_off = (b == 0 && vp.start_offsets_seconds[0] == 0.0f && vp.start_offset_seconds > 0.0f)
                                ? vp.start_offset_seconds
                                : vp.start_offsets_seconds[b];
            v_offsets[b] = std::isfinite(raw_off) ? std::clamp(raw_off, 0.0f, max_off) : 0.0f;
        }

        Complex zv1 = (f_carr == z_ref_frequency_hz) ? z1_ref : stage.convert_impedance(z1_ref, z_ref_frequency_hz, f_carr);
        Complex zv2 = (f_carr == z_ref_frequency_hz) ? z2_ref : stage.convert_impedance(z2_ref, z_ref_frequency_hz, f_carr);
        Complex zv3 = (f_carr == z_ref_frequency_hz) ? z3_ref : stage.convert_impedance(z3_ref, z_ref_frequency_hz, f_carr);
        Complex zv4 = (f_carr == z_ref_frequency_hz) ? z4_ref : stage.convert_impedance(z4_ref, z_ref_frequency_hz, f_carr);

        Complex N_v = (pts.p1 * zv1 + pts.p2 * zv2 + pts.p3 * zv3 + pts.p4 * zv4) * (-0.25f);
        Complex vv1 = pts.p1 * zv1 + N_v;
        Complex vv2 = pts.p2 * zv2 + N_v;
        Complex vv3 = pts.p3 * zv3 + N_v;
        Complex vv4 = pts.p4 * zv4 + N_v;

        float vs = limits.find_v_seconds(pts.p1, pts.p2, pts.p3, pts.p4, zv1, zv2, zv3, zv4, f_carr);
        float vd = limits.find_v_drive(vv1, vv2, vv3, vv4);

        MultiOscProjectedVoice& pv = plan.voices[v];
        pv.p1 = pts.p1;
        pv.p2 = pts.p2;
        pv.p3 = pts.p3;
        pv.p4 = pts.p4;
        pv.v1 = vv1;
        pv.v2 = vv2;
        pv.v3 = vv3;
        pv.v4 = vv4;
        pv.carrier_frequency_hz   = f_carr;
        pv.driving_current_amps   = drv_amps;
        pv.volt_seconds           = vs;
        pv.v_drive                = vd;
        pv.pulse_duration_seconds = v_dur_sec;
        pv.rise_duration_seconds  = v_rise_sec;
        pv.fall_duration_seconds  = v_fall_sec;
        pv.start_offset_seconds   = v_offsets[0];
        pv.burst_count            = b_cnt;
        for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) {
            pv.start_offsets_seconds[b] = v_offsets[b];
        }
        pv.active                 = true;

        plan.active_count++;
        commanded_total_drv_amps     += drv_amps;
        plan.total_volt_seconds      += vs;
        plan.total_v_drive_requested += vd;
        max_pulse_dur_sec             = std::max(max_pulse_dur_sec, v_offsets[b_cnt - 1] + v_dur_sec);

        if (drv_amps > max_voice_drv_amps) {
            max_voice_drv_amps        = drv_amps;
            plan.dominant_voice_index = v;
            dominant_width_sec        = v_dur_sec;
            dominant_rise_sec         = v_rise_sec;
        }
    }

    // Audit Item 11: Compute phase-locked 2nd-harmonic (2*f_v) steering phasors for EVERY active voice,
    // widened to [-0.50, +0.50] (the theoretical 2:1 peak asymmetry maximum for 1f + 2f).
    if (plan.active_count > 0 &&
        std::isfinite(steer_2nd_harmonic_ratio) &&
        std::abs(steer_2nd_harmonic_ratio) > 0.01f) {
        const float ratio = std::clamp(steer_2nd_harmonic_ratio, -0.50f, 0.50f) * float(MULTI_OSC_STEER_POLARITY_SIGN);

        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            auto& pv = plan.voices[v];
            if (!pv.active) continue;
            float f_2nd = pv.carrier_frequency_hz * 2.0f;
            if (f_2nd < 300.0f || f_2nd > MULTI_OSC_MAX_2ND_HARMONIC_FREQ_HZ) continue;

            const Complex vp_ch[4] = {pv.p1, pv.p2, pv.p3, pv.p4};
            bool act_ch[4] = {false, false, false, false};
            int n_act = 0;
            for (int k = 0; k < 4; ++k) {
                if (std::abs(vp_ch[k]) > 1e-6f) {
                    act_ch[k] = true;
                    n_act++;
                }
            }
            if (n_act < 2) continue;

            float signs[4] = {0.0f, 0.0f, 0.0f, 0.0f};
            if (n_act == 4) {
                signs[0] = +1.0f; signs[1] = +1.0f; signs[2] = -1.0f; signs[3] = -1.0f;
            } else {
                bool first = true;
                for (int k = 0; k < 4; ++k) {
                    if (act_ch[k]) {
                        signs[k] = first ? +1.0f : -1.0f;
                        first = false;
                    }
                }
            }
            Complex h_ch[4] = {};
            Complex h_sum(0.0f, 0.0f);
            for (int k = 0; k < 4; ++k) {
                if (act_ch[k]) {
                    float mag = std::abs(vp_ch[k]);
                    h_ch[k] = (vp_ch[k] * vp_ch[k]) * ((signs[k] * ratio) / mag);
                    h_sum   = h_sum + h_ch[k];
                }
            }
            Complex h_mean = h_sum * (1.0f / static_cast<float>(n_act));
            for (int k = 0; k < 4; ++k) {
                if (act_ch[k]) {
                    h_ch[k] = h_ch[k] - h_mean;
                }
            }

            Complex zv1 = stage.convert_impedance(z1_ref, z_ref_frequency_hz, f_2nd);
            Complex zv2 = stage.convert_impedance(z2_ref, z_ref_frequency_hz, f_2nd);
            Complex zv3 = stage.convert_impedance(z3_ref, z_ref_frequency_hz, f_2nd);
            Complex zv4 = stage.convert_impedance(z4_ref, z_ref_frequency_hz, f_2nd);
            Complex N_2 = (h_ch[0] * zv1 + h_ch[1] * zv2 + h_ch[2] * zv3 + h_ch[3] * zv4) * (-0.25f);

            pv.harmonic_active               = true;
            pv.harmonic_carrier_frequency_hz = f_2nd;
            pv.h_p1 = h_ch[0];
            pv.h_p2 = h_ch[1];
            pv.h_p3 = h_ch[2];
            pv.h_p4 = h_ch[3];
            pv.h_v1 = h_ch[0] * zv1 + N_2;
            pv.h_v2 = h_ch[1] * zv2 + N_2;
            pv.h_v3 = h_ch[2] * zv3 + N_2;
            pv.h_v4 = h_ch[3] * zv4 + N_2;

            float h_vs = limits.find_v_seconds(pv.h_p1, pv.h_p2, pv.h_p3, pv.h_p4, zv1, zv2, zv3, zv4, f_2nd);
            float h_vd = limits.find_v_drive(pv.h_v1, pv.h_v2, pv.h_v3, pv.h_v4);
            plan.total_volt_seconds      += h_vs;
            plan.total_v_drive_requested += h_vd;

            if (v == plan.dominant_voice_index) {
                MultiOscProjectedVoice& pv2 = plan.harmonic_steer_voice;
                pv2.p1 = pv.h_p1;
                pv2.p2 = pv.h_p2;
                pv2.p3 = pv.h_p3;
                pv2.p4 = pv.h_p4;
                pv2.v1 = pv.h_v1;
                pv2.v2 = pv.h_v2;
                pv2.v3 = pv.h_v3;
                pv2.v4 = pv.h_v4;
                pv2.carrier_frequency_hz   = f_2nd;
                pv2.driving_current_amps   = pv.driving_current_amps * std::abs(ratio);
                pv2.volt_seconds           = h_vs;
                pv2.v_drive                = h_vd;
                pv2.pulse_duration_seconds = pv.pulse_duration_seconds;
                pv2.rise_duration_seconds  = pv.rise_duration_seconds;
                pv2.fall_duration_seconds  = pv.fall_duration_seconds;
                pv2.start_offset_seconds   = pv.start_offset_seconds;
                pv2.burst_count            = pv.burst_count;
                for (int b = 0; b < MULTI_OSC_MAX_BURSTS_PER_WINDOW; ++b) {
                    pv2.start_offsets_seconds[b] = pv.start_offsets_seconds[b];
                }
                pv2.active = true;
            }
        }

        if (plan.harmonic_steer_voice.active && !plan.voices[2].active) {
            plan.voices[2] = plan.harmonic_steer_voice;
            plan.voices[2].harmonic_active = false;
            plan.voices[plan.dominant_voice_index].harmonic_active = false;
            plan.harmonic_mirrored_in_voice2 = true;
            plan.active_count++;
        }
    }

    if (plan.active_count == 0) {
        return plan;
    }

    // Worst-case per-channel peak. v4: only bursts that actually overlap in time add up (summed mode places each
    // voice's bursts at explicit offsets), so evaluate the sum at every burst onset -- the peak of a sum of
    // interval-supported envelopes always occurs at some onset. A voice's own 2nd-harmonic phasor rides on it.
    float ch_mag[MULTI_OSC_MAX_VOICES][4] = {};
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (!plan.voices[v].active) continue;
        const auto& pv = plan.voices[v];
        ch_mag[v][0] = std::abs(pv.p1) + (pv.harmonic_active ? std::abs(pv.h_p1) : 0.0f);
        ch_mag[v][1] = std::abs(pv.p2) + (pv.harmonic_active ? std::abs(pv.h_p2) : 0.0f);
        ch_mag[v][2] = std::abs(pv.p3) + (pv.harmonic_active ? std::abs(pv.h_p3) : 0.0f);
        ch_mag[v][3] = std::abs(pv.p4) + (pv.harmonic_active ? std::abs(pv.h_p4) : 0.0f);
    }
    auto burst_covers = [&](const MultiOscProjectedVoice& pv, float t) {
        const int bc = std::clamp(pv.burst_count, 1, MULTI_OSC_MAX_BURSTS_PER_WINDOW);
        for (int b = 0; b < bc; ++b) {
            const float o = pv.start_offsets_seconds[b];
            if (t >= o - 1e-6f && t < o + pv.pulse_duration_seconds) return true;
        }
        return false;
    };
    float max_ch_peak = 0.0f;
    for (int u = 0; u < MULTI_OSC_MAX_VOICES; ++u) {
        if (!plan.voices[u].active) continue;
        const int bcu = std::clamp(plan.voices[u].burst_count, 1, MULTI_OSC_MAX_BURSTS_PER_WINDOW);
        for (int b = 0; b < bcu; ++b) {
            const float t = plan.voices[u].start_offsets_seconds[b];
            float sum_ch[4] = {0.0f, 0.0f, 0.0f, 0.0f};
            for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
                if (!plan.voices[v].active || !burst_covers(plan.voices[v], t)) continue;
                for (int c = 0; c < 4; ++c) sum_ch[c] += ch_mag[v][c];
            }
            max_ch_peak = std::max({max_ch_peak, sum_ch[0], sum_ch[1], sum_ch[2], sum_ch[3]});
        }
    }

    // Power-cap invariant: the ESP32 commands per-voice amplitudes whose SUM never exceeds the user's power
    // cap (master current <= effective ceiling). Bound every channel's worst-case peak -- fundamentals PLUS the
    // 2nd-harmonic steering phasors, which add up to |r| on top -- to that commanded total (and to the absolute
    // BODY_CURRENT_MAX * knob limit), so steering redistributes current but can never push the peak above the cap.
    // v4: the bound is the commanded LEVEL (all voices) when the caller supplies it, so a solo burst with steering
    // only scales when its own peak (fundamental + harmonic) would exceed the level.
    const float effective_drv_ceiling = std::min(max_driving_current,
                                                 (level_drv_amps > 0.0f) ? std::max(level_drv_amps, 1e-6f)
                                                                         : commanded_total_drv_amps);

    float scale = 1.0f;
    if (plan.total_volt_seconds > limits.max_allowed_v_sec && plan.total_volt_seconds > 1e-9f) {
        scale = std::min(scale, limits.max_allowed_v_sec / plan.total_volt_seconds);
    }
    if (plan.total_v_drive_requested > limits.max_allowed_v_drive && plan.total_v_drive_requested > 1e-9f) {
        scale = std::min(scale, limits.max_allowed_v_drive / plan.total_v_drive_requested);
    }
    if (max_ch_peak > effective_drv_ceiling && max_ch_peak > 1e-9f) {
        scale = std::min(scale, effective_drv_ceiling / max_ch_peak);
    }

    plan.scale_factor = scale;
    if (scale < 1.0f) {
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (!plan.voices[v].active) continue;
            auto& pv = plan.voices[v];
            pv.p1 = pv.p1 * scale;
            pv.p2 = pv.p2 * scale;
            pv.p3 = pv.p3 * scale;
            pv.p4 = pv.p4 * scale;
            pv.v1 = pv.v1 * scale;
            pv.v2 = pv.v2 * scale;
            pv.v3 = pv.v3 * scale;
            pv.v4 = pv.v4 * scale;
            if (pv.harmonic_active) {
                pv.h_p1 = pv.h_p1 * scale;
                pv.h_p2 = pv.h_p2 * scale;
                pv.h_p3 = pv.h_p3 * scale;
                pv.h_p4 = pv.h_p4 * scale;
                pv.h_v1 = pv.h_v1 * scale;
                pv.h_v2 = pv.h_v2 * scale;
                pv.h_v3 = pv.h_v3 * scale;
                pv.h_v4 = pv.h_v4 * scale;
            }
            pv.driving_current_amps *= scale;
            pv.volt_seconds         *= scale;
            pv.v_drive              *= scale;
        }
        if (plan.harmonic_steer_voice.active) {
            auto& pvh = plan.harmonic_steer_voice;
            pvh.p1 = pvh.p1 * scale;
            pvh.p2 = pvh.p2 * scale;
            pvh.p3 = pvh.p3 * scale;
            pvh.p4 = pvh.p4 * scale;
            pvh.v1 = pvh.v1 * scale;
            pvh.v2 = pvh.v2 * scale;
            pvh.v3 = pvh.v3 * scale;
            pvh.v4 = pvh.v4 * scale;
            pvh.driving_current_amps *= scale;
            pvh.volt_seconds         *= scale;
            pvh.v_drive              *= scale;
        }
        plan.total_volt_seconds *= scale;
    }

    plan.total_v_drive_actual      = plan.total_v_drive_requested * scale;
    plan.max_channel_peak_cmd_amps = max_ch_peak * scale;
    plan.pulse_duration_seconds    = (max_pulse_dur_sec > 0.0f) ? max_pulse_dur_sec : dominant_width_sec;
    plan.rise_duration_seconds     = dominant_rise_sec;
    return plan;
}
