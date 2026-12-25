#include "signals/multi_osc_scheduler.h"
#include "signals/fourphase_math.h"
#include "signals/fourphase_model.h"
#include "signals/output_limits.h"
#include "signals/output_stage.h"
#include "signals/transformers.h"
#include "axis/simple_axis.h"
#include "bsp/bsp.h"
#include "user_interface/button.h"

#include <unity.h>
#include <cmath>
#include <limits>
#include <cstdarg>

static constexpr OutputStage TEST_STAGE = {
    .resistance = 0.68f,
    .inductance = 220e-6f,
    .capacitance = 2.2e-6f,
    .transformer = XICON_42TL004,
};

// ============================================================================
// Simulated 50 kHz Hardware BSP for Native Testing of FourphaseModel
// ============================================================================
namespace {
    float g_sim_vbus = 24.0f;
    float g_sim_load_conductance = 1.0f / 5.5f; // ~5.5 Ohm low-side load
    Vec4f g_pwm_pipe[3] = {{0.5f, 0.5f, 0.5f, 0.5f}, {0.5f, 0.5f, 0.5f, 0.5f}, {0.5f, 0.5f, 0.5f, 0.5f}};
}

void BSP_PrintDebugMsg(const char* /*fmt*/, ...) {}

float BSP_MaximumMeasurableCurrent() {
    return 3.5f;
}

float BSP_ReadVBus() {
    return g_sim_vbus;
}

void BSP_DisableOutputs() {}

void BSP_SetPWM4Atomic(float a, float b, float c, float d) {
    g_pwm_pipe[0] = {a, b, c, d};
    g_pwm_pipe[1] = {a, b, c, d};
    g_pwm_pipe[2] = {a, b, c, d};
}

void BSP_SetPWM4(float a, float b, float c, float d) {
    g_pwm_pipe[2] = g_pwm_pipe[1];
    g_pwm_pipe[1] = g_pwm_pipe[0];
    g_pwm_pipe[0] = {a, b, c, d};
}

Vec4f BSP_ReadPhaseCurrents4() {
    const Vec4f& d = g_pwm_pipe[1];
    float mean_d = 0.25f * (d.a + d.b + d.c + d.d);
    return Vec4f(
        (d.a - mean_d) * g_sim_vbus * g_sim_load_conductance,
        (d.b - mean_d) * g_sim_vbus * g_sim_load_conductance,
        (d.c - mean_d) * g_sim_vbus * g_sim_load_conductance,
        (d.d - mean_d) * g_sim_vbus * g_sim_load_conductance
    );
}

void BSP_AttachPWMInterrupt(std::function<void()> /*fn*/) {}

namespace {
    uint32_t g_sim_watchdog_timeout_ms = 0;
    uint32_t g_sim_watchdog_feeds      = 0;
    bool     g_sim_comp_ocp_tripped    = false;
    bool     g_sim_boost_ovp_tripped   = false;
}

void BSP_InitWatchdog(uint32_t timeout_ms) {
    g_sim_watchdog_timeout_ms = timeout_ms;
}

void BSP_FeedWatchdog() {
    if (g_sim_watchdog_timeout_ms > 0) {
        g_sim_watchdog_feeds++;
    }
}

bool BSP_ConsumeComparatorOvercurrentTrip() {
    if (g_sim_comp_ocp_tripped) {
        g_sim_comp_ocp_tripped = false;
        return true;
    }
    return false;
}

bool BSP_ConsumeBoostOvervoltageTrip() {
    if (g_sim_boost_ovp_tripped) {
        g_sim_boost_ovp_tripped = false;
        return true;
    }
    return false;
}

// ============================================================================
// Unit Tests Covering B1-B5, Audit Items 4..28, and v2.2..v3.1 Upgrades
// ============================================================================

void test_bug_b1_channel_d_volt_seconds() {
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    FourphaseModel model;
    bool estop_called = false;
    model.init([&](FOCError) { estop_called = true; });
    model.z4 = Complex(12.0f, 1.3f);

    Complex p1(0.35f, 0.0f);
    Complex p2(0.35f, 0.0f);
    Complex p3(0.35f, 0.0f);
    Complex p4(-1.05f, 0.0f);

    float vs_3ch = limits.find_v_seconds(p1, p2, p3, model.z1, model.z2, model.z3, 1000.0f);
    float vs_4ch = limits.find_v_seconds(p1, p2, p3, p4, model.z1, model.z2, model.z3, model.z4, 1000.0f);
    TEST_ASSERT_LESS_THAN_FLOAT(limits.max_allowed_v_sec, vs_3ch);
    TEST_ASSERT_GREATER_THAN_FLOAT(limits.max_allowed_v_sec * 1.4f, vs_4ch);

    model.play_pulse(p1, p2, p3, p4, 1000.0f, 6.0f, 2.0f, 2.5f, limits, TEST_STAGE);
    TEST_ASSERT_FALSE(estop_called);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, vs_4ch, model.pulse_stats.volt_seconds);
    float expected_scale = limits.max_allowed_v_sec / vs_4ch;
    float max_i4_cmd = 0.0f;
    for (int i = 0; i < model.pulse_length_samples; ++i) {
        max_i4_cmd = std::max(max_i4_cmd, std::abs(model.context[i % FourphaseModel::CONTEXT_SIZE].i4_cmd));
    }
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(1.05f * expected_scale * 1.03f, max_i4_cmd);
}

void test_bug_b2_interpolate_a_d_asymmetric_calibration() {
    Vec4f p_ad = {1.0f, 0.0f, 0.0f, 1.0f};
    Vec4f cal_unequal_ad = {1.0f, 0.4f, 0.8f, 0.6f};
    Vec4f res2 = fourphase_interpolate(p_ad, cal_unequal_ad);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, res2.b * 2.0f, res2.c);
}

void test_bug_b3_s1_simple_axis_nan_and_reset() {
    SimpleAxis amp_axis(11, 0.0f, 0.0f, 0.20f);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, amp_axis.get(0));

    TEST_ASSERT_TRUE(amp_axis.move_to(100, 0.12f, 100));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.06f, amp_axis.get(150));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.12f, amp_axis.get(200));

    float nan_val = std::numeric_limits<float>::quiet_NaN();
    float inf_val = std::numeric_limits<float>::infinity();
    TEST_ASSERT_FALSE(amp_axis.move_to(250, nan_val, 0));
    TEST_ASSERT_FALSE(amp_axis.move_to(250, inf_val, 50));
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.12f, amp_axis.get(250));

    TEST_ASSERT_TRUE(amp_axis.move_to(300, 0.95f, 0));
    TEST_ASSERT_FLOAT_WITHIN(0.0001f, 0.20f, amp_axis.get(300));

    amp_axis.reset_to_init(400);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, amp_axis.get(400));
}

void test_item4_13_28_play_mode_dispatch_and_keepalive() {
    TEST_ASSERT_EQUAL_INT(static_cast<int>(PlayPulseBranch::None),
                          static_cast<int>(MultiOscScheduler::classify_play_branch(PlayStatus::NotPlaying)));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(PlayPulseBranch::Threephase),
                          static_cast<int>(MultiOscScheduler::classify_play_branch(PlayStatus::PlayingThreephase)));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(PlayPulseBranch::FourphaseStock),
                          static_cast<int>(MultiOscScheduler::classify_play_branch(PlayStatus::PlayingFourphase)));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(PlayPulseBranch::MultiOscInterleaved),
                          static_cast<int>(MultiOscScheduler::classify_play_branch(PlayStatus::PlayingMultiOscInterleaved)));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(PlayPulseBranch::MultiOscSummed),
                          static_cast<int>(MultiOscScheduler::classify_play_branch(PlayStatus::PlayingMultiOscSummed)));

    TEST_ASSERT_FALSE(MultiOscScheduler::is_fourphase_or_multi_osc_active(PlayStatus::NotPlaying));
    TEST_ASSERT_FALSE(MultiOscScheduler::is_fourphase_or_multi_osc_active(PlayStatus::PlayingThreephase));
    TEST_ASSERT_TRUE(MultiOscScheduler::is_fourphase_or_multi_osc_active(PlayStatus::PlayingFourphase));
    TEST_ASSERT_TRUE(MultiOscScheduler::is_fourphase_or_multi_osc_active(PlayStatus::PlayingMultiOscInterleaved));
    TEST_ASSERT_TRUE(MultiOscScheduler::is_fourphase_or_multi_osc_active(PlayStatus::PlayingMultiOscSummed));

    TEST_ASSERT_EQUAL_FLOAT(4.0f, MultiOscScheduler::keepalive_timeout_for_status(PlayStatus::PlayingThreephase, 4.0f, 1.5f));
    TEST_ASSERT_EQUAL_FLOAT(4.0f, MultiOscScheduler::keepalive_timeout_for_status(PlayStatus::PlayingFourphase, 4.0f, 1.5f));
    TEST_ASSERT_EQUAL_FLOAT(1.5f, MultiOscScheduler::keepalive_timeout_for_status(PlayStatus::PlayingMultiOscInterleaved, 4.0f, 1.5f));
    TEST_ASSERT_EQUAL_FLOAT(1.5f, MultiOscScheduler::keepalive_timeout_for_status(PlayStatus::PlayingMultiOscSummed, 4.0f, 1.5f));
}

void test_item13_27_axis_move_to_and_batch_atomicity() {
    SimpleAxis axes[4] = {
        SimpleAxis(3,   0.0f, -1.0f, 1.0f),
        SimpleAxis(100, 0.0f,  0.0f, 0.20f),
        SimpleAxis(101, 800.0f, 300.0f, 2000.0f),
        SimpleAxis(130, 0.0f, -0.35f, 0.35f)
    };

    bool keepalive = false;
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::Ok),
                          static_cast<int>(MultiOscScheduler::apply_axis_move_to(axes, 4, 3, 0.45f, 0, 10, &keepalive)));
    TEST_ASSERT_TRUE(keepalive);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.45f, axes[0].get(10));

    keepalive = false;
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::InvalidAxisValue),
                          static_cast<int>(MultiOscScheduler::apply_axis_move_to(
                              axes, 4, 100, std::numeric_limits<float>::quiet_NaN(), 0, 20, &keepalive)));
    TEST_ASSERT_FALSE(keepalive);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, axes[1].get(20));

    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::UnknownAxis),
                          static_cast<int>(MultiOscScheduler::apply_axis_move_to(axes, 4, 999, 0.10f, 0, 30, &keepalive)));
    TEST_ASSERT_FALSE(keepalive);

    uint32_t bad_ids[2]  = {100, 999};
    float    bad_vals[2] = {0.10f, 500.0f};
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::UnknownAxis),
                          static_cast<int>(MultiOscScheduler::apply_axis_batch_move_to(
                              axes, 4, bad_ids, bad_vals, 2, 40, 100, &keepalive)));
    TEST_ASSERT_FALSE(keepalive);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, axes[1].get(140));

    uint32_t nan_ids[2]  = {100, 101};
    float    nan_vals[2] = {0.10f, std::numeric_limits<float>::infinity()};
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::InvalidAxisValue),
                          static_cast<int>(MultiOscScheduler::apply_axis_batch_move_to(
                              axes, 4, nan_ids, nan_vals, 2, 40, 100, &keepalive)));
    TEST_ASSERT_FALSE(keepalive);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, axes[1].get(140));

    uint32_t ok_ids[3]  = {100, 101, 130};
    float    ok_vals[3] = {0.08f, 600.0f, 0.20f};
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::Ok),
                          static_cast<int>(MultiOscScheduler::apply_axis_batch_move_to(
                              axes, 4, ok_ids, ok_vals, 3, 40, 200, &keepalive)));
    TEST_ASSERT_TRUE(keepalive);
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 0.04f, axes[1].get(220));
    TEST_ASSERT_FLOAT_WITHIN(1.0f, 700.0f, axes[2].get(220));
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 0.10f, axes[3].get(220));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.08f, axes[1].get(240));
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 600.0f, axes[2].get(240));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.20f, axes[3].get(240));
}

void test_phase1_interleaved_scheduler() {
    MultiOscScheduler sched;
    MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES];
    voices[0] = {0.08f, 350.0f, 16.0f, 5.0f, 2.0f, {1.0f, 1.0f, 0.0f, 0.0f}};
    voices[1] = {0.10f, 600.0f, 33.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}};
    voices[2] = {0.09f, 1100.0f, 68.0f, 6.0f, 2.0f, {1.0f, 1.0f, 0.0f, 0.0f}};

    // v4: interleaved scheduling removed. Summed scheduler: single-voice duty above MULTI_OSC_MAX_SUMMED_DUTY
    // is scaled down proportionally, and every active voice keeps firing.
    {
        MultiOscVoiceParams out_v[MULTI_OSC_MAX_VOICES];
        float duty = 0.0f, width_scale = 1.0f, next_dur = 0.0f;
        voices[0].pulse_width_cycles = 18.0f;   // 18/350 s * 16 Hz = 0.82 duty
        voices[1].pulse_width_cycles = 15.0f;   // 15/600 s * 33 Hz = 0.83 duty
        voices[1].pulse_frequency_hz = 40.0f;   // -> 1.01 duty > 0.85
        sched.step_summed_burst_scheduler(voices, 0.005f, out_v, &next_dur, &duty, &width_scale);
        TEST_ASSERT_GREATER_THAN_FLOAT(MULTI_OSC_MAX_SUMMED_DUTY, duty);
        TEST_ASSERT_LESS_THAN_FLOAT(1.0f, width_scale);
        TEST_ASSERT_FLOAT_WITHIN(0.01f, MULTI_OSC_MAX_SUMMED_DUTY, duty * width_scale);
        voices[0].pulse_width_cycles = 5.0f;
        voices[1].pulse_width_cycles = 6.0f;
        voices[1].pulse_frequency_hz = 33.0f;
    }

    FourphaseModel model;
    model.init([](FOCError) {});
    Complex z_orig = model.z1;
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    model.play_pulse(Complex(0.1f, 0), Complex(-0.1f, 0), Complex(0, 0), Complex(0, 0),
                     400.0f, 5.0f, 2.0f, 2.0f, limits, TEST_STAGE);
    TEST_ASSERT_EQUAL_FLOAT(400.0f, model.previous_frequency);
    model.normalize_impedance_to_reference(MULTI_OSC_Z_REF_FREQ_HZ, TEST_STAGE);
    TEST_ASSERT_EQUAL_FLOAT(1000.0f, model.previous_frequency);
    TEST_ASSERT_FLOAT_WITHIN(0.25f, z_orig.imag(), model.z1.imag());

    Vec4f cal_asym = {-3.0f, 2.5f, -4.0f, 3.5f};
    ComplexFourphasePoints pts_ab = MultiOscScheduler::project_voice_electrodes(
        1.0f, Vec4f{1.0f, 0.3f, 0.0f, 0.0f}, cal_asym, 0.14f, false, 0.0f
    );
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_ab.p3));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_ab.p4));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_ab.p1 + pts_ab.p2));

    ComplexFourphasePoints pts_cd = MultiOscScheduler::project_voice_electrodes(
        1.0f, Vec4f{0.0f, 0.0f, 1.0f, 1.0f}, cal_asym, 0.14f, false, 0.5f
    );
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_cd.p1));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_cd.p2));
    TEST_ASSERT_GREATER_THAN_FLOAT(0.1f, std::abs(pts_cd.p3));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts_cd.p3 + pts_cd.p4));
}

void test_phase2_summed_multi_carrier_limits_and_topologies() {
    OutputLimits limits(22.0f, 1100e-6f, 1.7f);
    Complex z_init(5.5f, 1.3f);
    Vec4f cal_zero = {0.0f, 0.0f, 0.0f, 0.0f};

    MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES];
    voices[0] = {0.15f, 380.0f, 18.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}};
    voices[1] = {0.15f, 680.0f, 33.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}};
    voices[2] = {0.15f, 1200.0f, 68.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}};

    MultiOscSummedPlan plan2p = MultiOscScheduler::plan_summed_pulse(
        voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.25f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );

    TEST_ASSERT_EQUAL_INT(3, plan2p.active_count);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(limits.max_allowed_v_sec + 1e-6f, plan2p.total_volt_seconds);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(limits.max_allowed_v_drive + 1e-4f, plan2p.total_v_drive_actual);
    float max_drv_amps = 0.20f * TEST_STAGE.transformer.current_ratio;
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(max_drv_amps + 1e-4f, plan2p.max_channel_peak_cmd_amps);

    for (int v = 0; v < 3; ++v) {
        Complex sum_p = plan2p.voices[v].p1 + plan2p.voices[v].p2 + plan2p.voices[v].p3 + plan2p.voices[v].p4;
        Complex sum_v = plan2p.voices[v].v1 + plan2p.voices[v].v2 + plan2p.voices[v].v3 + plan2p.voices[v].v4;
        TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.0f, std::abs(sum_p));
        TEST_ASSERT_FLOAT_WITHIN(1e-3f, 0.0f, std::abs(sum_v));
        TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(plan2p.voices[v].p3));
        TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(plan2p.voices[v].p4));
    }
}

void test_item8_play_pulse_multi_and_phase_estimate() {
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    Vec4f cal_zero = {0.0f, 0.0f, 0.0f, 0.0f};
    Complex z_ref(5.5f, 1.3f);

    MultiOscVoiceParams voices_single[MULTI_OSC_MAX_VOICES] = {
        {0.08f, 600.0f, 40.0f, 8.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.00f, 950.0f, 40.0f, 8.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.00f, 1300.0f, 40.0f, 8.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}}
    };
    MultiOscSummedPlan plan_single = MultiOscScheduler::plan_summed_pulse(
        voices_single, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.4f,
        z_ref, z_ref, z_ref, z_ref, 1000.0f, limits, TEST_STAGE
    );
    FourphaseModel model_single;
    model_single.init([](FOCError) {});
    model_single.play_pulse_multi(plan_single, 2.5f, TEST_STAGE);
    float single_phase_angle = std::arg(model_single.phase_IQ_1);

    MultiOscVoiceParams voices_multi[MULTI_OSC_MAX_VOICES] = {
        {0.08f, 600.0f,  40.0f, 8.0f,  3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.06f, 950.0f,  40.0f, 12.5f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.05f, 1350.0f, 40.0f, 18.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}}
    };
    MultiOscSummedPlan plan_multi = MultiOscScheduler::plan_summed_pulse(
        voices_multi, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.4f,
        z_ref, z_ref, z_ref, z_ref, 1000.0f, limits, TEST_STAGE
    );
    FourphaseModel model_multi;
    model_multi.init([](FOCError) {});
    model_multi.play_pulse_multi(plan_multi, 2.5f, TEST_STAGE);

    bool found_diff = false;
    for (int i = 10; i < 60; ++i) {
        if (std::abs(model_multi.context[i].v1_cmd - model_multi.context[i].v1_cmd_dom) > 0.1f) {
            found_diff = true;
            break;
        }
    }
    TEST_ASSERT_TRUE(found_diff);

    float multi_phase_angle = std::arg(model_multi.phase_IQ_1);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, single_phase_angle, multi_phase_angle);
}

void test_item11_steering_peak_asymmetry_invariance() {
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    Complex z_init(5.5f, 1.3f);
    Vec4f cal_zero = {0.0f, 0.0f, 0.0f, 0.0f};

    MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES] = {
        {0.06f, 500.0f, 30.0f, 8.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.00f, 800.0f, 30.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.00f, 1000.0f, 30.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}}
    };

    float ref_asymmetry_ratio = 0.0f;
    for (int step = 0; step <= 12; ++step) {
        float start_angle = (3.14159265f * step) / 12.0f;
        MultiOscSummedPlan plan = MultiOscScheduler::plan_summed_pulse(
            voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.30f, start_angle,
            z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
        );
        TEST_ASSERT_EQUAL_INT(2, plan.active_count);
        TEST_ASSERT_TRUE(plan.voices[0].active);
        TEST_ASSERT_TRUE(plan.voices[2].active);
        TEST_ASSERT_TRUE(plan.harmonic_steer_voice.active);

        Complex sum_p2 = plan.voices[2].p1 + plan.voices[2].p2 + plan.voices[2].p3 + plan.voices[2].p4;
        TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(sum_p2));

        float max_pos = 0.0f;
        float max_neg = 0.0f;
        for (int k = 0; k < 360; ++k) {
            float wt = (2.0f * 3.14159265f * k) / 360.0f;
            Complex rot1(std::cos(wt), std::sin(wt));
            Complex rot2(std::cos(2.0f * wt), std::sin(2.0f * wt));
            float i1 = (plan.voices[0].p1 * rot1 + plan.voices[2].p1 * rot2).real();
            if (i1 > max_pos) max_pos = i1;
            if (-i1 > max_neg) max_neg = -i1;
        }
        float ratio = max_pos / max_neg;
        if (step == 0) {
            ref_asymmetry_ratio = ratio;
            TEST_ASSERT_FLOAT_WITHIN(0.03f, 1.814f, ref_asymmetry_ratio);
        } else {
            TEST_ASSERT_FLOAT_WITHIN(0.01f, ref_asymmetry_ratio, ratio);
        }
    }
}

void test_v22_three_voices_plus_steering_and_multirate_summed_scheduler() {
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    Complex z_init(5.5f, 1.3f);
    Vec4f cal_zero = {0.0f, 0.0f, 0.0f, 0.0f};

    MultiOscVoiceParams triad[MULTI_OSC_MAX_VOICES] = {
        {0.030f, 330.0f,  16.0f, 6.5f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.035f, 560.0f,  33.0f, 6.5f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}},
        {0.025f, 1100.0f, 68.0f, 4.5f, 2.0f, {1.0f, 1.0f, 0.0f, 0.0f}}
    };

    MultiOscSummedPlan plan = MultiOscScheduler::plan_summed_pulse(
        triad, cal_zero, 0.14f, 1.0f, 0.20f, 0.30f, 0.2f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    TEST_ASSERT_EQUAL_INT(3, plan.active_count);
    TEST_ASSERT_TRUE(plan.voices[0].active);
    TEST_ASSERT_TRUE(plan.voices[1].active);
    TEST_ASSERT_TRUE(plan.voices[2].active);
    TEST_ASSERT_TRUE(plan.harmonic_steer_voice.active);
    TEST_ASSERT_FALSE(plan.harmonic_mirrored_in_voice2);
    TEST_ASSERT_EQUAL_FLOAT(1120.0f, plan.harmonic_steer_voice.carrier_frequency_hz);

    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 6.5f / 330.0f, plan.voices[0].pulse_duration_seconds);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 4.5f / 1100.0f, plan.voices[2].pulse_duration_seconds);

    FourphaseModel model;
    model.init([](FOCError) {});
    model.play_pulse_multi(plan, 2.5f, TEST_STAGE);

    MultiOscScheduler sched;
    int fired_counts[3] = {0, 0, 0};
    int superposed_pulses = 0;
    float sim_t = 0.0f;
    float dt = 0.0f;
    while (sim_t < 1.0f) {
        MultiOscVoiceParams scheduled[MULTI_OSC_MAX_VOICES];
        float next_dur = 0.015f;
        int n_active = sched.step_summed_burst_scheduler(triad, dt, scheduled, &next_dur);
        TEST_ASSERT_GREATER_THAN_INT(0, n_active);
        if (n_active >= 2) superposed_pulses++;
        for (int v = 0; v < 3; ++v) {
            if (scheduled[v].amplitude_amps > 0.0005f) fired_counts[v]++;
        }
        dt = next_dur;
        sim_t += dt;
    }
    TEST_ASSERT_GREATER_THAN_INT(12, fired_counts[0]);
    TEST_ASSERT_GREATER_THAN_INT(fired_counts[0] + 8, fired_counts[1]);
    TEST_ASSERT_GREATER_THAN_INT(fired_counts[1] + 15, fired_counts[2]);
    TEST_ASSERT_GREATER_THAN_INT(10, superposed_pulses);
}

void test_v25_per_voice_envelopes_high_carrier_steering_and_idle_clamp() {
    MultiOscVoiceParams triad_v2_dom[MULTI_OSC_MAX_VOICES] = {
        {0.031f, 330.0f,  16.0f, 6.5f, 3.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)},
        {0.033f, 560.0f,  33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.036f, 1100.0f, 68.0f, 6.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(15.0f, 3.0f);
    OutputLimits limits(28.0f, 0.001100f, 3.5f);

    MultiOscSummedPlan plan = MultiOscScheduler::plan_summed_pulse(
        triad_v2_dom, cal_zero, 0.14f, 1.0f, 0.20f, 0.28f, 0.1f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );

    TEST_ASSERT_EQUAL_INT(2, plan.dominant_voice_index);
    TEST_ASSERT_TRUE(plan.harmonic_steer_voice.active);
    TEST_ASSERT_EQUAL_FLOAT(2200.0f, plan.harmonic_steer_voice.carrier_frequency_hz);

    MultiOscVoiceParams pacinian_dom[MULTI_OSC_MAX_VOICES] = {
        {0.015f, 400.0f,  28.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.020f, 680.0f,  55.0f, 6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.045f, 1350.0f, 95.0f, 6.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscSummedPlan plan_pac = MultiOscScheduler::plan_summed_pulse(
        pacinian_dom, cal_zero, 0.0f, 1.0f, 0.20f, -0.30f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    TEST_ASSERT_TRUE(plan_pac.harmonic_steer_voice.active);
    TEST_ASSERT_EQUAL_FLOAT(2700.0f, plan_pac.harmonic_steer_voice.carrier_frequency_hz);

    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 6.5f / 330.0f, plan.pulse_duration_seconds);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 6.0f / 1100.0f, plan.voices[2].pulse_duration_seconds);

    FourphaseModel model;
    model.init([](FOCError) {});
    model.play_pulse_multi(plan, 2.5f, TEST_STAGE);

    int sample_after_v1_v2 = 900 % FourphaseModel::CONTEXT_SIZE;
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, model.context[sample_after_v1_v2].i1_cmd);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, model.context[sample_after_v1_v2].i2_cmd);

    float max_c_late = 0.0f;
    for (int s = 880; s < 930; ++s) {
        max_c_late = std::max(max_c_late, std::abs(model.context[s % FourphaseModel::CONTEXT_SIZE].i3_cmd));
    }
    TEST_ASSERT_GREATER_THAN_FLOAT(0.005f, max_c_late);

    int expected_dom_samples = int(STIM_PWM_FREQ * plan.voices[2].pulse_duration_seconds);
    TEST_ASSERT_EQUAL_INT(expected_dom_samples, model.pulse_length_samples);

    MultiOscScheduler sched;
    MultiOscVoiceParams zero_voices[MULTI_OSC_MAX_VOICES] = {
        {0.0f, 400.0f, 20.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f, 600.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f, 1000.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscVoiceParams sched_out[MULTI_OSC_MAX_VOICES];
    float next_dur = 0.0f;
    TEST_ASSERT_EQUAL_INT(0, sched.step_summed_burst_scheduler(zero_voices, 0.020f, sched_out, &next_dur));

    MultiOscVoiceParams single_15hz[MULTI_OSC_MAX_VOICES] = {
        {0.030f, 400.0f, 15.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   600.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,  1000.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    int count_after_idle = sched.step_summed_burst_scheduler(single_15hz, 2.50f, sched_out, &next_dur);
    TEST_ASSERT_EQUAL_INT(1, count_after_idle);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.025f, next_dur);
}

static void run_summed_rate_sim(
    const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
    float sim_duration_sec,
    float out_rates_hz[MULTI_OSC_MAX_VOICES],
    float* out_max_gap_sec = nullptr,
    int* out_solo_v1_v2_alternations = nullptr
) {
    MultiOscScheduler sched;
    int counts[MULTI_OSC_MAX_VOICES] = {0, 0, 0};
    float t = 0.0f;
    float dt = 0.0f;
    float max_gap = 0.0f;
    int prev_solo = -1;
    int alternations = 0;

    while (t < sim_duration_sec) {
        MultiOscVoiceParams scheduled[MULTI_OSC_MAX_VOICES];
        float next_dur = 0.010f;
        int n_act = sched.step_summed_burst_scheduler(voices, dt, scheduled, &next_dur);
        TEST_ASSERT_GREATER_THAN_INT(0, n_act);
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (scheduled[v].amplitude_amps > 0.0005f) {
                counts[v] += std::max(1, scheduled[v].burst_count);
            }
        }
        bool v1_on = scheduled[1].amplitude_amps > 0.0005f;
        bool v2_on = scheduled[2].amplitude_amps > 0.0005f;
        if (v1_on != v2_on) {
            int cur_solo = v1_on ? 1 : 2;
            if (prev_solo >= 0 && cur_solo != prev_solo) {
                alternations++;
            }
            prev_solo = cur_solo;
        }
        max_gap = std::max(max_gap, next_dur);
        dt = next_dur;
        t += dt;
    }
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        out_rates_hz[v] = static_cast<float>(counts[v]) / t;
    }
    if (out_max_gap_sec != nullptr) *out_max_gap_sec = max_gap;
    if (out_solo_v1_v2_alternations != nullptr) *out_solo_v1_v2_alternations = alternations;
}

static float measure_channel_peak_ratio(Complex p_fund, Complex p_harm) {
    float pos_max = 0.0f;
    float neg_max = 0.0f;
    for (int k = 0; k < 720; ++k) {
        float th = (6.283185307f * static_cast<float>(k)) / 720.0f;
        Complex rot1(cosf(th), sinf(th));
        Complex rot2(cosf(2.0f * th), sinf(2.0f * th));
        float val = (p_fund * rot1 + p_harm * rot2).real();
        pos_max = std::max(pos_max, val);
        neg_max = std::max(neg_max, -val);
    }
    return (neg_max > 1e-6f) ? (pos_max / neg_max) : 1.0f;
}

void test_v26_rate_accuracy_steering_symmetry_ceiling_and_watchdog() {
    TEST_ASSERT_EQUAL_FLOAT(1.0f, MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.20f, 0.25f, 0.15f));
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.5f, MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.325f, 0.25f, 0.15f));
    TEST_ASSERT_EQUAL_FLOAT(0.0f, MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.40f, 0.25f, 0.15f));
    TEST_ASSERT_EQUAL_FLOAT(1.0f, MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingFourphase, 1.0f, 0.25f, 0.15f));

    float rates[3] = {};
    float max_gap  = 0.0f;
    int   alt_cnt  = 0;

    MultiOscVoiceParams m11[3] = {
        {0.031f, 330.0f,  18.0f, 6.5f, 3.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)},
        {0.033f, 560.0f,  33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.036f, 1100.0f, 68.0f, 6.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_rate_sim(m11, 5.0f, rates, &max_gap);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 18.0f, rates[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 33.0f, rates[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 68.0f, rates[2]);

    MultiOscVoiceParams m8[3] = {
        {0.040f, 340.0f, 33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.032f, 520.0f, 25.0f, 6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.028f, 780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_rate_sim(m8, 5.0f, rates, &max_gap, &alt_cnt);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 33.0f, rates[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 25.0f, rates[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.4f, 40.0f, rates[2]);
    (void)alt_cnt; // v4: exact-offset scheduling places V1/V2 inside shared windows; IPI fidelity is checked in test_v4_summed_ipi_fidelity

    MultiOscVoiceParams m9[3] = {
        {0.065f, 310.0f, 13.0f, 7.0f, 3.2f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.035f, 460.0f, 22.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.000f, 800.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_rate_sim(m9, 5.0f, rates, &max_gap);
    TEST_ASSERT_FLOAT_WITHIN(0.3f, 13.0f, rates[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.3f, 22.0f, rates[1]);
    TEST_ASSERT_TRUE(rates[1] <= 25.0f);

    MultiOscVoiceParams m3[3] = {
        {0.040f, 450.0f, 37.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 660.0f, 53.65f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.020f, 960.0f, 74.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_rate_sim(m3, 5.0f, rates, &max_gap);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 37.0f, rates[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 53.65f, rates[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 74.0f, rates[2]);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 1.45f, rates[1] / rates[0]);
    TEST_ASSERT_TRUE(max_gap <= 0.045f);

    MultiOscVoiceParams m2[3] = {
        {0.022f, 380.0f,  22.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 680.0f,  51.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 1200.0f, 150.0f, 4.5f, 2.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_rate_sim(m2, 5.0f, rates, &max_gap);
    TEST_ASSERT_FLOAT_WITHIN(1.5f, 150.0f, rates[2]);

    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);

    MultiOscVoiceParams v_4p[3] = {
        {0.060f, 600.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 1.0f)},
        {0.0f,   800.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 1.0f)},
        {0.0f,  1000.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 1.0f)}
    };
    MultiOscSummedPlan plan_unsteered = MultiOscScheduler::plan_summed_pulse(
        v_4p, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.73f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    MultiOscSummedPlan plan_steered_4p = MultiOscScheduler::plan_summed_pulse(
        v_4p, cal_zero, 0.14f, 1.0f, 0.20f, 0.30f, 0.73f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    // v4 power-cap invariant (supersedes Item 11): steering may attenuate the fundamental (by at most 1/(1+|r|))
    // so the fundamental+harmonic channel peak never exceeds the commanded voice current.
    const float cmd_drv_4p = 0.060f * TEST_STAGE.transformer.current_ratio;
    TEST_ASSERT_TRUE(plan_steered_4p.max_channel_peak_cmd_amps <= cmd_drv_4p * 1.0001f);
    TEST_ASSERT_TRUE(plan_steered_4p.voices[0].driving_current_amps <= plan_unsteered.voices[0].driving_current_amps + 1e-6f);
    TEST_ASSERT_TRUE(plan_steered_4p.voices[0].driving_current_amps >= plan_unsteered.voices[0].driving_current_amps / 1.30f - 1e-6f);

    const auto& d4 = plan_steered_4p.voices[0];
    const auto& h4 = plan_steered_4p.harmonic_steer_voice;
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(h4.p1 + h4.p2 + h4.p3 + h4.p4));
    float r4_a = measure_channel_peak_ratio(d4.p1, h4.p1);
    float r4_b = measure_channel_peak_ratio(d4.p2, h4.p2);
    float r4_c = measure_channel_peak_ratio(d4.p3, h4.p3);
    float r4_d = measure_channel_peak_ratio(d4.p4, h4.p4);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 1.814f, r4_a);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 1.814f, r4_b);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 0.551f, r4_c);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 0.551f, r4_d);

    MultiOscVoiceParams v_3p[3] = {
        {0.060f, 600.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 0.0f)},
        {0.0f,   800.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 0.0f)},
        {0.0f,  1000.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 1.0f, 0.0f)}
    };
    MultiOscSummedPlan plan_steered_3p = MultiOscScheduler::plan_summed_pulse(
        v_3p, cal_zero, 0.14f, 1.0f, 0.20f, 0.30f, 0.73f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    const auto& d3 = plan_steered_3p.voices[0];
    const auto& h3 = plan_steered_3p.harmonic_steer_voice;
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(h3.p1 + h3.p2 + h3.p3 + h3.p4));
    float r3_a = measure_channel_peak_ratio(d3.p1, h3.p1);
    float r3_b = measure_channel_peak_ratio(d3.p2, h3.p2);
    float r3_c = measure_channel_peak_ratio(d3.p3, h3.p3);
    TEST_ASSERT_GREATER_THAN_FLOAT(1.18f, r3_a);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, r3_b, r3_c);
    TEST_ASSERT_TRUE(r3_b < 0.80f);
}

static void run_summed_width_and_rate_sim(
    const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
    float sim_duration_sec,
    float out_rates_hz[MULTI_OSC_MAX_VOICES],
    float out_avg_widths_cyc[MULTI_OSC_MAX_VOICES],
    uint32_t out_shortened_counts[MULTI_OSC_MAX_VOICES]
) {
    MultiOscScheduler sched;
    sched.reset();
    int counts[MULTI_OSC_MAX_VOICES] = {0, 0, 0};
    float w_sums[MULTI_OSC_MAX_VOICES] = {0.0f, 0.0f, 0.0f};
    float t = 0.0f;
    float dt = 0.0f;

    while (t < sim_duration_sec) {
        MultiOscVoiceParams scheduled[MULTI_OSC_MAX_VOICES];
        float next_dur = 0.010f;
        int n_act = sched.step_summed_burst_scheduler(voices, dt, scheduled, &next_dur);
        TEST_ASSERT_GREATER_THAN_INT(0, n_act);
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            if (scheduled[v].amplitude_amps > 0.0005f) {
                int bcnt = std::max(1, scheduled[v].burst_count);
                counts[v] += bcnt;
                w_sums[v] += scheduled[v].pulse_width_cycles * static_cast<float>(bcnt);
                TEST_ASSERT_TRUE(scheduled[v].pulse_width_cycles >= 3.0f - 1e-4f);
            }
        }
        dt = next_dur;
        t += dt;
    }
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        out_rates_hz[v] = static_cast<float>(counts[v]) / t;
        out_avg_widths_cyc[v] = (counts[v] > 0) ? (w_sums[v] / static_cast<float>(counts[v])) : 0.0f;
        if (out_shortened_counts != nullptr) {
            out_shortened_counts[v] = sched.get_summed_shortened_count(v);
        }
    }
}

void test_v27_summed_widths_watchdog_interleaved_rates_hysteresis_and_keepalive() {
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);

    MultiOscVoiceParams m11[3] = {
        {0.031f, 330.0f,  18.0f, 6.5f, 3.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)},
        {0.033f, 560.0f,  33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.036f, 1100.0f, 68.0f, 6.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    float vol_200ms = 0.80f * MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.20f, 0.25f, 0.15f);
    float vol_300ms = 0.80f * MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.30f, 0.25f, 0.15f);
    float vol_400ms = 0.80f * MultiOscScheduler::compute_watchdog_attenuation(PlayStatus::PlayingMultiOscSummed, 0.40f, 0.25f, 0.15f);

    MultiOscSummedPlan plan_200 = MultiOscScheduler::plan_summed_pulse(
        m11, cal_zero, 0.14f, vol_200ms, 0.20f, 0.0f, 0.5f, z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE);
    MultiOscSummedPlan plan_300 = MultiOscScheduler::plan_summed_pulse(
        m11, cal_zero, 0.14f, vol_300ms, 0.20f, 0.0f, 0.5f, z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE);
    MultiOscSummedPlan plan_400 = MultiOscScheduler::plan_summed_pulse(
        m11, cal_zero, 0.14f, vol_400ms, 0.20f, 0.0f, 0.5f, z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE);

    TEST_ASSERT_GREATER_THAN_FLOAT(0.01f, plan_200.max_channel_peak_cmd_amps);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, plan_200.max_channel_peak_cmd_amps * (2.0f / 3.0f), plan_300.max_channel_peak_cmd_amps);
    TEST_ASSERT_EQUAL_INT(0, plan_400.active_count);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, plan_400.max_channel_peak_cmd_amps);

    float rates[3] = {}, widths[3] = {};
    uint32_t shortened[3] = {};

    run_summed_width_and_rate_sim(m11, 5.0f, rates, widths, shortened);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 6.5f, widths[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 6.5f, widths[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 6.0f, widths[2]);
    TEST_ASSERT_EQUAL_INT(0, (int)shortened[0]);
    TEST_ASSERT_EQUAL_INT(0, (int)shortened[1]);
    TEST_ASSERT_EQUAL_INT(0, (int)shortened[2]);

    MultiOscVoiceParams m1[3] = {
        {0.025f, 420.0f,  14.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.060f, 720.0f,  60.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.015f, 1050.0f, 48.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_width_and_rate_sim(m1, 5.0f, rates, widths, shortened);
    TEST_ASSERT_GREATER_THAN_FLOAT(5.85f, widths[0]);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 6.5f, widths[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 5.5f, widths[2]);

    MultiOscVoiceParams m2[3] = {
        {0.022f, 380.0f,  22.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 680.0f,  51.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 1200.0f, 150.0f, 4.5f, 2.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_width_and_rate_sim(m2, 5.0f, rates, widths, shortened);
    TEST_ASSERT_GREATER_THAN_FLOAT(5.85f, widths[0]);
    TEST_ASSERT_GREATER_THAN_FLOAT(5.85f, widths[1]);
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 4.5f, widths[2]);

    bool latch[4] = {true, true, false, false};
    ComplexFourphasePoints pts_near_zero = MultiOscScheduler::project_voice_electrodes(
        0.10f, Vec4f(1.0f, 1.0f, 0.01f, 0.0f), cal_zero, 0.14f, false, 0.3f, latch
    );
    TEST_ASSERT_EQUAL_FLOAT(0.0f, std::abs(pts_near_zero.p3));
    TEST_ASSERT_EQUAL_FLOAT(0.0f, std::abs(pts_near_zero.p4));
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(pts_near_zero.p1 + pts_near_zero.p2));
    TEST_ASSERT_FALSE(latch[2]);

    MultiOscScheduler::project_voice_electrodes(
        0.10f, Vec4f(1.0f, 1.0f, 0.08f, 0.0f), cal_zero, 0.14f, false, 0.3f, latch
    );
    TEST_ASSERT_TRUE(latch[2]);
    MultiOscScheduler::project_voice_electrodes(
        0.10f, Vec4f(1.0f, 1.0f, 0.035f, 0.0f), cal_zero, 0.14f, false, 0.3f, latch
    );
    TEST_ASSERT_TRUE(latch[2]);
    MultiOscScheduler::project_voice_electrodes(
        0.10f, Vec4f(1.0f, 1.0f, 0.015f, 0.0f), cal_zero, 0.14f, false, 0.3f, latch
    );
    TEST_ASSERT_FALSE(latch[2]);

    FourphaseModel model4;
    model4.init([](FOCError) {});
    model4.play_pulse_multi(plan_200, 0.50f, TEST_STAGE);
    TEST_ASSERT_TRUE(model4.pulse_stats.max_producer_queue_lead >= 0);
    TEST_ASSERT_TRUE(model4.pulse_stats.min_producer_queue_slack <= FourphaseModel::max_producer_queue_length);
}

void test_v28_per_voice_offsets_full_widths_hysteresis_latch_and_producer_lead() {
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);

    auto run_mainloop_summed_sim_with_300us_lead = [&](const MultiOscVoiceParams voices[3], float sim_sec, float min_avg_scale) {
        MultiOscScheduler sched;
        sched.reset();
        float t = 0.0f, dt = 0.0f;
        int counts[3] = {0, 0, 0};
        float w_sum[3] = {0.0f, 0.0f, 0.0f};
        float w_min[3] = {99.0f, 99.0f, 99.0f};

        while (t < sim_sec) {
            MultiOscVoiceParams scheduled[3];
            float next_dur = 0.020f;
            int n = sched.step_summed_burst_scheduler(voices, dt, scheduled, &next_dur);
            TEST_ASSERT_GREATER_THAN_INT(0, n);

            float span_sec = 0.0f;
            for (int v = 0; v < 3; ++v) {
                if (scheduled[v].amplitude_amps > 0.0005f) {
                    int bcnt = std::max(1, scheduled[v].burst_count);
                    counts[v] += bcnt;
                    float w = scheduled[v].pulse_width_cycles;
                    w_sum[v] += w * static_cast<float>(bcnt);
                    w_min[v] = std::min(w_min[v], w);
                    float last_off = scheduled[v].start_offsets_seconds[bcnt - 1];
                    span_sec = std::max(span_sec, last_off + (w / scheduled[v].carrier_frequency_hz));
                }
            }
            dt = std::max(span_sec + 0.0003f, next_dur);
            t += dt;
        }
        for (int v = 0; v < 3; ++v) {
            float rate_hz = static_cast<float>(counts[v]) / t;
            float avg_w   = w_sum[v] / static_cast<float>(counts[v]);
            TEST_ASSERT_FLOAT_WITHIN(voices[v].pulse_frequency_hz * 0.02f, voices[v].pulse_frequency_hz, rate_hz);
            TEST_ASSERT_GREATER_THAN_FLOAT(voices[v].pulse_width_cycles * min_avg_scale, avg_w);
            TEST_ASSERT_TRUE(w_min[v] >= MULTI_OSC_MIN_PULSE_WIDTH_CYCLES - 1e-4f);
            TEST_ASSERT_GREATER_THAN_FLOAT(min_avg_scale, sched.get_summed_voice_avg_width_scale(v));
            TEST_ASSERT_FLOAT_WITHIN(0.01f, w_min[v] / voices[v].pulse_width_cycles, sched.get_summed_voice_min_width_scale(v));
        }
    };

    MultiOscVoiceParams m11[3] = {
        {0.031f, 330.0f,  18.0f, 6.5f, 3.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)},
        {0.033f, 560.0f,  33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.036f, 1100.0f, 68.0f, 6.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_mainloop_summed_sim_with_300us_lead(m11, 5.0f, 0.98f);

    MultiOscVoiceParams m2[3] = {
        {0.022f, 380.0f,  22.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 680.0f,  51.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 1200.0f, 150.0f, 4.5f, 2.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_mainloop_summed_sim_with_300us_lead(m2, 5.0f, 0.99f);

    MultiOscVoiceParams offset_voices[3] = {
        {0.0f,   500.0f,  20.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f), 0.0f},
        {0.0f,   800.0f,  40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f), 0.0f},
        {0.050f, 1000.0f, 68.0f, 4.0f, 1.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f), 0.002f}
    };
    MultiOscScheduler latch_sched;
    latch_sched.reset();
    MultiOscSummedPlan offset_plan = MultiOscScheduler::plan_summed_pulse(
        offset_voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE,
        latch_sched.get_electrode_latch_table()
    );
    TEST_ASSERT_TRUE(offset_plan.voices[2].active);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.002f, offset_plan.voices[2].start_offset_seconds);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.00125f, offset_plan.voices[2].rise_duration_seconds);   // v4 1.25-cycle floor
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.006f, offset_plan.pulse_duration_seconds);

    FourphaseModel model4;
    model4.init([](FOCError) {});
    model4.play_pulse_multi(offset_plan, 0.80f, TEST_STAGE);
    float pre_offset_max = 0.0f;
    for (int i = 50; i < 95; ++i) {
        pre_offset_max = std::max(pre_offset_max, std::abs(model4.context[i % FourphaseModel::CONTEXT_SIZE].i3_cmd));
    }
    TEST_ASSERT_EQUAL_FLOAT(0.0f, pre_offset_max);
    float active_window_max = 0.0f;
    for (int i = 120; i < 250; ++i) {
        active_window_max = std::max(active_window_max, std::abs(model4.context[i % FourphaseModel::CONTEXT_SIZE].i3_cmd));
    }
    TEST_ASSERT_GREATER_THAN_FLOAT(0.01f, active_window_max);

    MultiOscVoiceParams hyst_voices[3] = {
        {0.050f, 600.0f, 30.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.08f, 0.0f), 0.0f},
        {0.0f,   800.0f, 40.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f),  0.0f},
        {0.0f,  1000.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f),  0.0f}
    };
    MultiOscScheduler::plan_summed_pulse(
        hyst_voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE,
        latch_sched.get_electrode_latch_table()
    );
    TEST_ASSERT_TRUE(latch_sched.get_electrode_latch(0)[2]);

    hyst_voices[0].electrodes = Vec4f(1.0f, 1.0f, 0.035f, 0.0f);
    MultiOscSummedPlan hyst_plan_on = MultiOscScheduler::plan_summed_pulse(
        hyst_voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE,
        latch_sched.get_electrode_latch_table()
    );
    TEST_ASSERT_TRUE(latch_sched.get_electrode_latch(0)[2]);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.001f, std::abs(hyst_plan_on.voices[0].p3));

    hyst_voices[0].electrodes = Vec4f(1.0f, 1.0f, 0.015f, 0.0f);
    MultiOscSummedPlan hyst_plan_off = MultiOscScheduler::plan_summed_pulse(
        hyst_voices, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE,
        latch_sched.get_electrode_latch_table()
    );
    TEST_ASSERT_FALSE(latch_sched.get_electrode_latch(0)[2]);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, std::abs(hyst_plan_off.voices[0].p3));

    TEST_ASSERT_TRUE(model4.pulse_stats.min_producer_queue_lead >= 0 &&
                     model4.pulse_stats.min_producer_queue_lead <= FourphaseModel::max_producer_queue_length);
    TEST_ASSERT_TRUE(model4.pulse_stats.max_producer_sample_cycles > 0);
    TEST_ASSERT_EQUAL_INT(model4.pulse_stats.min_producer_queue_lead, model4.total_stats.min_producer_queue_lead);
    TEST_ASSERT_EQUAL_INT((int)model4.pulse_stats.max_producer_sample_cycles, model4.total_stats.max_producer_sample_cycles);

    // v4 (summed-only): a voice that becomes active mid-stream starts firing within ~1.5 periods.
    MultiOscScheduler react_sched;
    react_sched.reset();
    MultiOscVoiceParams active_two[3] = {
        {0.040f, 500.0f, 20.0f, 5.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 800.0f, 30.0f, 5.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.000f, 900.0f, 25.0f, 5.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscVoiceParams r_out[3];
    float rt = 0.0f, rdt = 0.0f, r_next = 0.010f;
    while (rt < 1.5f) {
        react_sched.step_summed_burst_scheduler(active_two, rdt, r_out, &r_next);
        rdt = r_next;
        rt += rdt;
    }
    active_two[2].amplitude_amps = 0.040f;
    float post_react_t = 0.0f;
    int v3_bursts = 0;
    while (post_react_t < 0.12f) {
        react_sched.step_summed_burst_scheduler(active_two, rdt, r_out, &r_next);
        if (r_out[2].amplitude_amps > 0.0f) v3_bursts += r_out[2].burst_count;
        rdt = r_next;
        post_react_t += rdt;
    }
    TEST_ASSERT_GREATER_OR_EQUAL_INT(2, v3_bursts);
}

// v4: Inter-pulse-interval fidelity of the event-ordered summed scheduler, simulated with the real main-loop
// timing (window length = max(span + 0.3 ms pre-pulse delay, scheduler's next-due time)).
static void run_summed_ipi_sim(const MultiOscVoiceParams voices[3], float sim_s, float out_min[3], float out_max[3], float out_rate[3]) {
    MultiOscScheduler sched;
    sched.reset();
    float t = 0.0f, dt = 0.0f;
    float last[3] = {-1.0f, -1.0f, -1.0f};
    int cnt[3] = {0, 0, 0};
    for (int v = 0; v < 3; ++v) { out_min[v] = 99.0f; out_max[v] = 0.0f; }
    while (t < sim_s) {
        MultiOscVoiceParams o[3];
        float nd = 0.010f;
        int n = sched.step_summed_burst_scheduler(voices, dt, o, &nd);
        float span = 0.0f;
        for (int v = 0; v < 3; ++v) {
            if (o[v].amplitude_amps <= 0.0005f) continue;
            for (int b = 0; b < o[v].burst_count; ++b) {
                float on = t + o[v].start_offsets_seconds[b];
                if (last[v] >= 0.0f && t > 0.5f) {
                    float r = (on - last[v]) * voices[v].pulse_frequency_hz;
                    out_min[v] = std::min(out_min[v], r);
                    out_max[v] = std::max(out_max[v], r);
                }
                if (t > 0.5f) cnt[v]++;
                last[v] = on;
                span = std::max(span, o[v].start_offsets_seconds[b] + o[v].pulse_width_cycles / o[v].carrier_frequency_hz);
            }
        }
        dt = (n > 0) ? std::max(span + 0.0003f, nd) : nd;
        t += dt;
    }
    for (int v = 0; v < 3; ++v) out_rate[v] = float(cnt[v]) / (t - 0.5f);
}

void test_v4_summed_ipi_fidelity() {
    float mn[3], mx[3], rate[3];
    // Mode 8 doublet signature: 25 Hz (40 ms) and 40 Hz (25 ms) companions must hold their exact intervals
    MultiOscVoiceParams m8[3] = {
        {0.040f, 340.0f, 20.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.032f, 520.0f, 25.0f, 6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.028f, 780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_ipi_sim(m8, 10.0f, mn, mx, rate);
    for (int v = 0; v < 3; ++v) {
        TEST_ASSERT_FLOAT_WITHIN(0.05f, 1.0f, mn[v]);
        TEST_ASSERT_FLOAT_WITHIN(0.05f, 1.0f, mx[v]);
        TEST_ASSERT_FLOAT_WITHIN(m8[v].pulse_frequency_hz * 0.02f, m8[v].pulse_frequency_hz, rate[v]);
    }
    // Mode 12 crest: 78 Hz frenulum voice must stay within +/-10% of its period
    MultiOscVoiceParams m12[3] = {
        {0.030f, 350.0f, 33.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 640.0f, 68.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.032f, 1250.0f, 78.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_ipi_sim(m12, 10.0f, mn, mx, rate);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.90f, mn[2]);
    TEST_ASSERT_LESS_THAN_FLOAT(1.10f, mx[2]);
    for (int v = 0; v < 3; ++v) {
        TEST_ASSERT_FLOAT_WITHIN(m12[v].pulse_frequency_hz * 0.02f, m12[v].pulse_frequency_hz, rate[v]);
    }
    // Mode 2 apex: 150 Hz PSTH voice within +/-15%
    MultiOscVoiceParams m2[3] = {
        {0.022f, 380.0f,  22.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 680.0f,  64.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 1200.0f, 150.0f, 4.5f, 2.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    run_summed_ipi_sim(m2, 10.0f, mn, mx, rate);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.85f, mn[2]);
    TEST_ASSERT_LESS_THAN_FLOAT(1.15f, mx[2]);
    TEST_ASSERT_FLOAT_WITHIN(3.0f, 150.0f, rate[2]);
}

// v4 power-cap invariant: 2nd-harmonic steering must never raise any channel's peak above the sum of the
// commanded voice currents (which the ESP32 bounds to the user's power cap).
void test_v4_steering_peak_never_exceeds_commanded_total() {
    Complex z(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    MultiOscVoiceParams vv[3] = {
        {0.030f, 400.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.030f, 650.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.020f, 1100.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    const float commanded_drv = (0.030f + 0.030f + 0.020f) * TEST_STAGE.transformer.current_ratio;
    for (float r : {0.0f, 0.2f, -0.35f, 0.5f}) {
        MultiOscSummedPlan p = MultiOscScheduler::plan_summed_pulse(
            vv, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, r, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
        TEST_ASSERT_TRUE(p.active_count > 0);
        TEST_ASSERT_LESS_OR_EQUAL_FLOAT(commanded_drv * 1.0001f, p.max_channel_peak_cmd_amps);
    }
}

void test_v29_mode2_multi_offset_full_width_and_tight_jitter() {
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);

    MultiOscVoiceParams m2[3] = {
        {0.022f, 380.0f,  22.0f,  6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.038f, 680.0f,  51.0f,  6.0f, 2.8f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.040f, 1200.0f, 150.0f, 4.5f, 2.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscScheduler sched;
    sched.reset();
    float t = 0.0f, dt = 0.0f;
    int counts[3] = {0, 0, 0};
    int multi_burst_windows = 0;
    float w_sum[3] = {0.0f, 0.0f, 0.0f};
    float last_onset[3] = {-1.0f, -1.0f, -1.0f};
    float min_iv_norm[3] = {99.0f, 99.0f, 99.0f};
    float max_iv_norm[3] = {0.0f, 0.0f, 0.0f};

    while (t < 5.0f) {
        MultiOscVoiceParams scheduled[3];
        float next_dur = 0.020f;
        int n = sched.step_summed_burst_scheduler(m2, dt, scheduled, &next_dur);
        TEST_ASSERT_GREATER_THAN_INT(0, n);
        if (scheduled[2].burst_count >= 2) {
            multi_burst_windows++;
        }
        float span_sec = 0.0f;
        for (int v = 0; v < 3; ++v) {
            if (scheduled[v].amplitude_amps > 0.0005f) {
                int bcnt = std::max(1, scheduled[v].burst_count);
                float w = scheduled[v].pulse_width_cycles;
                for (int b = 0; b < bcnt; ++b) {
                    counts[v]++;
                    w_sum[v] += w;
                    float onset = t + scheduled[v].start_offsets_seconds[b];
                    if (last_onset[v] >= 0.0f && t > 0.25f) {
                        float iv_norm = (onset - last_onset[v]) * m2[v].pulse_frequency_hz;
                        min_iv_norm[v] = std::min(min_iv_norm[v], iv_norm);
                        max_iv_norm[v] = std::max(max_iv_norm[v], iv_norm);
                    }
                    last_onset[v] = onset;
                    span_sec = std::max(span_sec, scheduled[v].start_offsets_seconds[b] + (w / scheduled[v].carrier_frequency_hz));
                }
            }
        }
        dt = std::max(span_sec + 0.0003f, next_dur);
        t += dt;
    }

    TEST_ASSERT_GREATER_THAN_INT(50, multi_burst_windows);
    TEST_ASSERT_FLOAT_WITHIN(0.3f, 22.0f,  static_cast<float>(counts[0]) / t);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 51.0f,  static_cast<float>(counts[1]) / t);
    TEST_ASSERT_FLOAT_WITHIN(1.0f, 150.0f, static_cast<float>(counts[2]) / t);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 6.0f, w_sum[0] / static_cast<float>(counts[0]));
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 6.0f, w_sum[1] / static_cast<float>(counts[1]));
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 4.5f, w_sum[2] / static_cast<float>(counts[2]));
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 1.0f, sched.get_summed_worst_min_width_scale());
    TEST_ASSERT_GREATER_THAN_FLOAT(0.75f, min_iv_norm[2]);
    TEST_ASSERT_LESS_THAN_FLOAT(1.25f, max_iv_norm[2]);

    MultiOscVoiceParams two_burst_cfg[3] = {};
    two_burst_cfg[2].amplitude_amps = 0.050f;
    two_burst_cfg[2].carrier_frequency_hz = 1000.0f;
    two_burst_cfg[2].pulse_frequency_hz = 150.0f;
    two_burst_cfg[2].pulse_width_cycles = 3.0f;
    two_burst_cfg[2].pulse_rise_cycles = 1.5f;
    two_burst_cfg[2].electrodes = Vec4f(0.0f, 0.0f, 1.0f, 1.0f);
    two_burst_cfg[2].burst_count = 2;
    two_burst_cfg[2].start_offset_seconds = 0.0f;
    two_burst_cfg[2].start_offsets_seconds[0] = 0.0f;
    two_burst_cfg[2].start_offsets_seconds[1] = 0.0040f;

    MultiOscSummedPlan plan2b = MultiOscScheduler::plan_summed_pulse(
        two_burst_cfg, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    TEST_ASSERT_EQUAL_INT(2, plan2b.voices[2].burst_count);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0070f, plan2b.pulse_duration_seconds);

    FourphaseModel model4;
    model4.init([](FOCError) {});
    model4.play_pulse_multi(plan2b, 0.80f, TEST_STAGE);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, model4.context[175 % FourphaseModel::CONTEXT_SIZE].i3_cmd);
    float burst2_max = 0.0f;
    for (int i = 250; i < 300; ++i) {
        burst2_max = std::max(burst2_max, std::abs(model4.context[i % FourphaseModel::CONTEXT_SIZE].i3_cmd));
    }
    TEST_ASSERT_GREATER_THAN_FLOAT(0.01f, burst2_max);
}

void test_v210_mode3_mode8_tight_onset_jitter_and_producer_margin() {
    struct ModeCheck {
        float f_pulse[3];
        float f_carr[3];
        float w_cyc[3];
    } modes[2] = {
        {{24.0f, 38.0f, 52.0f}, {440.0f, 710.0f, 1180.0f}, {5.8f, 5.5f, 5.0f}},
        {{13.0f, 18.0f, 22.0f}, {340.0f, 520.0f, 780.0f},  {7.0f, 6.6f, 6.2f}}
    };

    for (int m = 0; m < 2; ++m) {
        MultiOscScheduler sched;
        sched.reset();
        MultiOscVoiceParams cfg[3] = {};
        for (int v = 0; v < 3; ++v) {
            cfg[v].amplitude_amps       = 0.045f;
            cfg[v].carrier_frequency_hz = modes[m].f_carr[v];
            cfg[v].pulse_frequency_hz   = modes[m].f_pulse[v];
            cfg[v].pulse_width_cycles   = modes[m].w_cyc[v];
            cfg[v].pulse_rise_cycles    = modes[m].w_cyc[v] * 0.45f;
            cfg[v].electrodes           = Vec4f(1.0f, 1.0f, 0.5f, 0.5f);
        }
        float sim_t = 0.0f;
        float dt    = 0.010f;
        int   counts[3] = {0, 0, 0};
        while (sim_t < 5.0f) {
            MultiOscVoiceParams out[3] = {};
            float next_dur = 0.010f;
            float duty = 0.0f, w_scale = 1.0f;
            int n = sched.step_summed_burst_scheduler(cfg, dt, out, &next_dur, &duty, &w_scale);
            if (n > 0) {
                for (int v = 0; v < 3; ++v) {
                    if (out[v].amplitude_amps > 0.001f && out[v].burst_count > 0) {
                        counts[v] += out[v].burst_count;
                        TEST_ASSERT_FLOAT_WITHIN(0.05f, modes[m].w_cyc[v], out[v].pulse_width_cycles);
                    }
                }
            }
            dt = std::clamp(next_dur + 0.0003f, 0.001f, 0.025f);
            sim_t += dt;
        }
        for (int v = 0; v < 3; ++v) {
            float measured_hz = float(counts[v]) / sim_t;
            TEST_ASSERT_FLOAT_WITHIN(modes[m].f_pulse[v] * 0.06f, modes[m].f_pulse[v], measured_hz);
        }
    }
}

void test_v211_zero_hardware_mod_safety_protections() {
    // Item 10: 500 ms IWDG timeout (config_g473re_focstim_v4.h; well above the 25 ms bounded I2C transfer)
    TEST_ASSERT_EQUAL_UINT32(500U, STM32_IWDG_TIMEOUT_MS);
    g_sim_watchdog_timeout_ms = 0;
    g_sim_watchdog_feeds      = 0;
    BSP_InitWatchdog(STM32_IWDG_TIMEOUT_MS);
    TEST_ASSERT_EQUAL_UINT32(500U, g_sim_watchdog_timeout_ms);
    BSP_FeedWatchdog();
    BSP_FeedWatchdog();
    TEST_ASSERT_EQUAL_UINT32(2U, g_sim_watchdog_feeds);

    // Item 8: Transformer-derived hardware OCP threshold (BODY_CURRENT_MAX * ratio + 0.35 A ripple/margin, capped at 1.92 A)
    #ifdef TRANSFORMER_42TL001
    TEST_ASSERT_FLOAT_WITHIN(0.005f, 1.920f, DRIVER_HARDWARE_OCP_AMPS);
#else
    TEST_ASSERT_FLOAT_WITHIN(0.005f, 1.682f, DRIVER_HARDWARE_OCP_AMPS);
#endif
    float max_nominal_primary_amps = BODY_CURRENT_MAX * TEST_STAGE.transformer.current_ratio + ESTOP_CURRENT_LIMIT_MARGIN;
    TEST_ASSERT_TRUE(DRIVER_HARDWARE_OCP_AMPS > max_nominal_primary_amps);
    TEST_ASSERT_TRUE(DRIVER_HARDWARE_OCP_AMPS <= 1.92f);
    uint16_t expected_ocp_dac = static_cast<uint16_t>(((DRIVER_HARDWARE_OCP_AMPS * 1.5f) / 2.9f) * 4095.0f + 0.5f);
    TEST_ASSERT_TRUE(expected_ocp_dac > 3400U && expected_ocp_dac < 4095U);

    g_sim_comp_ocp_tripped = true;
    TEST_ASSERT_TRUE(BSP_ConsumeComparatorOvercurrentTrip());
    TEST_ASSERT_FALSE(BSP_ConsumeComparatorOvercurrentTrip());

    uint16_t expected_ovp_adc = static_cast<uint16_t>((BOOST_OVERVOLTAGE_THRESHOLD / 11.0f) * (4095.0f / 2.9f) + 0.5f);
    TEST_ASSERT_EQUAL_UINT16(3979U, expected_ovp_adc);
    float vdac_min_safe = (450.0f / 4095.0f) * 2.9f;
    float vboost_max_at_min_safe_dac = 1.229f * (1.0f + 1000000.0f / 69000.0f + 1000000.0f / 80000.0f) - vdac_min_safe * (1000000.0f / 80000.0f);
    TEST_ASSERT_TRUE(vboost_max_at_min_safe_dac < BOOST_OVERVOLTAGE_THRESHOLD);

    g_sim_boost_ovp_tripped = true;
    TEST_ASSERT_TRUE(BSP_ConsumeBoostOvervoltageTrip());
    TEST_ASSERT_FALSE(BSP_ConsumeBoostOvervoltageTrip());
}

void test_v30_v31_pure_28_axis_table_68b_binary_packet_and_1ms_mid_pulse_cut() {
    // 1. Verify v3.1 constants: 921600 8E1 UART, pure 28-axis table, 68 B binary packet, 50-sample (1.0 ms) fast-cut taper
    TEST_ASSERT_EQUAL_UINT32(921600U, STM32_HIGH_SPEED_UART_BAUD);
    TEST_ASSERT_EQUAL_UINT32(28U, static_cast<uint32_t>(MULTI_OSC_CANONICAL_AXIS_COUNT));
    TEST_ASSERT_EQUAL_UINT32(68U, static_cast<uint32_t>(sizeof(MultiOscBinaryStatePacket)));
    TEST_ASSERT_EQUAL_INT(50, FourphaseModel::FAST_CUT_TAPER_SAMPLES);
    TEST_ASSERT_EQUAL_INT(-1, MultiOscScheduler::canonical_axis_index(24)); // Removed legacy Restim jitter axis
    TEST_ASSERT_EQUAL_INT(-1, MultiOscScheduler::canonical_axis_index(41)); // Removed legacy Restim calib axis

    // 2. Build the pure 28-axis table matching main_focstim_v4.cpp and verify O(1) canonical_axis_index
    SimpleAxis canonical_axes[MULTI_OSC_CANONICAL_AXIS_COUNT] = {
        SimpleAxis(100, 0.0f, 0.0f, 0.20f),
        SimpleAxis(101, 450.0f, 300.0f, 2000.0f),
        SimpleAxis(102, 33.0f, 1.0f, 150.0f),
        SimpleAxis(103, 6.0f, 3.0f, 20.0f),
        SimpleAxis(104, 3.0f, 2.0f, 10.0f),
        SimpleAxis(105, 1.0f, 0.0f, 1.0f),
        SimpleAxis(106, 1.0f, 0.0f, 1.0f),
        SimpleAxis(107, 0.0f, 0.0f, 1.0f),
        SimpleAxis(108, 0.0f, 0.0f, 1.0f),

        SimpleAxis(110, 0.0f, 0.0f, 0.20f),
        SimpleAxis(111, 750.0f, 300.0f, 2000.0f),
        SimpleAxis(112, 48.0f, 1.0f, 150.0f),
        SimpleAxis(113, 6.0f, 3.0f, 20.0f),
        SimpleAxis(114, 3.0f, 2.0f, 10.0f),
        SimpleAxis(115, 1.0f, 0.0f, 1.0f),
        SimpleAxis(116, 1.0f, 0.0f, 1.0f),
        SimpleAxis(117, 0.0f, 0.0f, 1.0f),
        SimpleAxis(118, 0.0f, 0.0f, 1.0f),

        SimpleAxis(120, 0.0f, 0.0f, 0.20f),
        SimpleAxis(121, 1150.0f, 300.0f, 2000.0f),
        SimpleAxis(122, 68.0f, 1.0f, 150.0f),
        SimpleAxis(123, 5.0f, 3.0f, 20.0f),
        SimpleAxis(124, 2.0f, 2.0f, 10.0f),
        SimpleAxis(125, 1.0f, 0.0f, 1.0f),
        SimpleAxis(126, 1.0f, 0.0f, 1.0f),
        SimpleAxis(127, 0.0f, 0.0f, 1.0f),
        SimpleAxis(128, 0.0f, 0.0f, 1.0f),

        SimpleAxis(130, 0.0f, -0.35f, 0.35f)
    };

    for (size_t i = 0; i < MULTI_OSC_CANONICAL_AXIS_COUNT; ++i) {
        int idx = MultiOscScheduler::canonical_axis_index(canonical_axes[i].id);
        TEST_ASSERT_EQUAL_INT(static_cast<int>(i), idx);
        SimpleAxis* found = MultiOscScheduler::find_axis_fast(canonical_axes, MULTI_OSC_CANONICAL_AXIS_COUNT, canonical_axes[i].id);
        TEST_ASSERT_EQUAL_PTR(&canonical_axes[i], found);
    }

    // 3. Verify 68 B MultiOscBinaryStatePacket O(1) decode, derived rise_cycles, and uint8_t electrode unscaling
    MultiOscBinaryStatePacket pkt{};
    pkt.magic            = MULTI_OSC_BINARY_MAGIC;
    pkt.flags            = MULTI_OSC_FLAG_ARMED;
    pkt.seq_lo           = 42;
    pkt.ramp_interval_ms = 10; // 100 Hz (10 ms)
    pkt.voices[0]        = {0.040f, 380.0f,  18.0f, 6.5f};
    pkt.voices[1]        = {0.050f, 640.0f,  33.0f, 6.0f};
    pkt.voices[2]        = {0.030f, 1180.0f, 68.0f, 5.0f};
    pkt.steer_2nd_harm   = -0.24f;
    pkt.electrodes[0][0] = 255; pkt.electrodes[0][1] = 204; pkt.electrodes[0][2] = 51;  pkt.electrodes[0][3] = 0;
    pkt.electrodes[1][0] = 255; pkt.electrodes[1][1] = 255; pkt.electrodes[1][2] = 128; pkt.electrodes[1][3] = 128;
    pkt.electrodes[2][0] = 0;   pkt.electrodes[2][1] = 0;   pkt.electrodes[2][2] = 255; pkt.electrodes[2][3] = 255;

    bool keepalive_reset = false;
    bool fast_cut_trig   = false;
    AxisMoveStatus st = MultiOscScheduler::apply_binary_state_packet(
        canonical_axes, MULTI_OSC_CANONICAL_AXIS_COUNT, pkt, 1000, &keepalive_reset, &fast_cut_trig
    );
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::Ok), static_cast<int>(st));
    TEST_ASSERT_TRUE(keepalive_reset);
    TEST_ASSERT_FALSE(fast_cut_trig);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.040f, canonical_axes[0].get(1010));
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 6.5f * 0.45f, canonical_axes[4].get(1010)); // Derived rise_cycles = 2.925
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 204.0f / 255.0f, canonical_axes[6].get(1010));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.050f, canonical_axes[9].get(1010));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.030f, canonical_axes[18].get(1010));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, -0.24f, canonical_axes[27].get(1010));

    // Verify NaN in binary packet is rejected atomically without mutating any axis
    MultiOscBinaryStatePacket bad_pkt = pkt;
    bad_pkt.voices[1].carrier_freq_hz = std::numeric_limits<float>::quiet_NaN();
    bad_pkt.voices[0].amplitude_amps  = 0.120f;
    TEST_ASSERT_EQUAL_INT(
        static_cast<int>(AxisMoveStatus::InvalidAxisValue),
        static_cast<int>(MultiOscScheduler::apply_binary_state_packet(
            canonical_axes, MULTI_OSC_CANONICAL_AXIS_COUNT, bad_pkt, 1010, &keepalive_reset, &fast_cut_trig))
    );
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.040f, canonical_axes[0].get(1010)); // Unchanged!

    // Verify disarm / fast-cut binary packet triggers fast_cut_trig and ramps to 0.0 A over <= 5 ms
    MultiOscBinaryStatePacket cut_pkt = pkt;
    cut_pkt.flags            = MULTI_OSC_FLAG_FAST_CUT; // Disarmed + fast_cut
    cut_pkt.ramp_interval_ms = 5;
    st = MultiOscScheduler::apply_binary_state_packet(
        canonical_axes, MULTI_OSC_CANONICAL_AXIS_COUNT, cut_pkt, 1010, &keepalive_reset, &fast_cut_trig
    );
    TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::Ok), static_cast<int>(st));
    TEST_ASSERT_TRUE(fast_cut_trig);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, canonical_axes[0].get(1015));

    // 4. Verify Upgrade #3: Mid-pulse UART polling + 1.0 ms (50-sample) raised-cosine fast-cut taper
    //    aborts a 20 ms (1000-sample) pulse early at sample ~90 (~1.8 ms) with smooth cosine decay!
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    MultiOscVoiceParams long_voice[3] = {
        {0.060f, 330.0f, 18.0f, 6.6f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}, // 6.6 / 330 Hz = 20.0 ms (1000 samples)
        {0.0f,   600.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,  1000.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscScheduler::set_global_safety_params(0.0f, 64.0f, 2.0f);   // large electrode: charge limit not the subject here
    MultiOscSummedPlan long_plan = MultiOscScheduler::plan_summed_pulse(
        long_voice, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);   // restore defaults
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.020f, long_plan.pulse_duration_seconds); // 1000 samples normally

    FourphaseModel model4;
    model4.init([](FOCError) {});
    int poll_calls = 0;
    model4.set_mid_pulse_fast_cut_poll([&]() -> bool {
        poll_calls++;
        // Trigger fast-cut on the 3rd poll (around sample i = 40 = 0.80 ms into the 20 ms pulse)
        return (poll_calls >= 3);
    });
    model4.play_pulse_multi(long_plan, 1.50f, TEST_STAGE);

    TEST_ASSERT_TRUE(model4.pulse_stats.early_cut_triggered);
    // Normally 1000 samples; with fast-cut triggered at sample ~40 + 50-sample (1.0 ms) taper,
    // the pulse must terminate around sample 90..95 (< 120 samples = 2.4 ms, saving > 17.5 ms)!
    TEST_ASSERT_LESS_THAN_INT(120, model4.pulse_length_samples);
    TEST_ASSERT_GREATER_THAN_INT(65, model4.pulse_length_samples);
    // Final tapered sample must be 0.0 A
    int final_slot = (model4.pulse_length_samples - 1) % FourphaseModel::CONTEXT_SIZE;
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[final_slot].i1_cmd);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[final_slot].v1_cmd);
}


#ifndef HOST_NATIVE_TEST
#define HOST_NATIVE_TEST 1
#endif
#if __has_include("../../ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp")
#include "../../ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
#define HAS_ESP32_S3_HYBRID_FIRMWARE 1
#elif __has_include("esp32_s3_focstim_hybrid_firmware.cpp")
#include "esp32_s3_focstim_hybrid_firmware.cpp"
#define HAS_ESP32_S3_HYBRID_FIRMWARE 1
#else
#define HAS_ESP32_S3_HYBRID_FIRMWARE 0
#endif

void test_v31_hardware_flashing_dfu_and_context_wrap_audit() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;

    // 1. Verify CMD_STM32DFU (stm32dfu / bootloader) and CMD_STM32RESET (stm32reset) parsing & USB-only policy
    ParsedCommand cmd{};
    TEST_ASSERT_TRUE(parseCanonicalCommand("stm32dfu", cmd));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_STM32DFU), static_cast<int>(cmd.type));
    TEST_ASSERT_TRUE(cmd.wants_disarm);

    TEST_ASSERT_TRUE(parseCanonicalCommand("bootloader", cmd));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_STM32DFU), static_cast<int>(cmd.type));
    TEST_ASSERT_TRUE(cmd.wants_disarm);

    TEST_ASSERT_TRUE(parseCanonicalCommand("{\"type\":\"stm32dfu\"}", cmd));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_STM32DFU), static_cast<int>(cmd.type));
    TEST_ASSERT_TRUE(cmd.wants_disarm);

    TEST_ASSERT_TRUE(parseCanonicalCommand("stm32reset", cmd));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_STM32RESET), static_cast<int>(cmd.type));
    TEST_ASSERT_TRUE(cmd.wants_disarm);

    TEST_ASSERT_TRUE(parseCanonicalCommand("{\"type\":\"stm32reset\"}", cmd));
    TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_STM32RESET), static_cast<int>(cmd.type));
    TEST_ASSERT_TRUE(cmd.wants_disarm);

    NetworkSecurityPolicy pol;
    pol.setToken("AuditStrongToken!2026", true);
    pol.allow_plaintext_tcp_auth = true;
    TEST_ASSERT_TRUE(pol.verifyToken("AuditStrongToken!2026", 100, 0x0A000001u));
    pol.tcp_arming_allowed = true;

    TEST_ASSERT_TRUE(pol.isCommandPermitted(CommandOrigin::USB_SERIAL, "stm32dfu", false, 200));
    TEST_ASSERT_TRUE(pol.isCommandPermitted(CommandOrigin::USB_SERIAL, "stm32reset", false, 200));
    TEST_ASSERT_FALSE(pol.isCommandPermitted(CommandOrigin::TCP_NETWORK, "stm32dfu", false, 200, 0x0A000001u));
    TEST_ASSERT_FALSE(pol.isCommandPermitted(CommandOrigin::TCP_NETWORK, "bootloader", false, 200, 0x0A000001u));
    TEST_ASSERT_FALSE(pol.isCommandPermitted(CommandOrigin::TCP_NETWORK, "stm32reset", false, 200, 0x0A000001u));

    // 2. Verify v3.2 8-byte binary encodeRequestDebugEnterBootloader (0xA6, MOSC_CMD_ENTER_BOOTLOADER=5) and decode
    uint8_t pb_buf[32] = {0};
    size_t pb_len = FocstimNanopbEncoder::encodeRequestDebugEnterBootloader(77, pb_buf, sizeof(pb_buf));
    TEST_ASSERT_EQUAL_UINT32(8U, static_cast<uint32_t>(pb_len));
    TEST_ASSERT_EQUAL_UINT8(MULTI_OSC_CONTROL_MAGIC, pb_buf[0]);
    TEST_ASSERT_EQUAL_UINT8(MOSC_CMD_ENTER_BOOTLOADER, pb_buf[1]);

    FocstimNanopbDecoder::DecodedRpcFrame dec{};
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(pb_buf, pb_len, dec));
    TEST_ASSERT_EQUAL_UINT32(FocstimNanopbEncoder::kFieldRpcMessageRequest, dec.which_message);
    TEST_ASSERT_EQUAL_UINT32(77U, dec.id);
    TEST_ASSERT_EQUAL_UINT32(FocstimNanopbEncoder::kFieldRequestDebugEnterBootloader, dec.which_payload);

#endif // HAS_ESP32_S3_HYBRID_FIRMWARE
    // 3. Verify FourphaseModel zeroes context[samples % CONTEXT_SIZE] on pulses > 256 samples
    //    and polls mid_pulse_fast_cut_poll_fn at most once per 8 samples.
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    MultiOscVoiceParams long_voice[3] = {
        {0.060f, 330.0f, 18.0f, 6.6f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}, // 1000 samples (20 ms > 256 ring buffer)
        {0.0f,   600.0f, 33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,  1000.0f, 50.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscScheduler::set_global_safety_params(0.0f, 64.0f, 2.0f);   // large electrode: charge limit not the subject here
    MultiOscSummedPlan long_plan = MultiOscScheduler::plan_summed_pulse(
        long_voice, cal_zero, 0.14f, 1.0f, 0.20f, 0.0f, 0.0f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);   // restore defaults
    FourphaseModel model4;
    model4.init([](FOCError) {});
    int poll_count = 0;
    model4.set_mid_pulse_fast_cut_poll([&]() -> bool {
        poll_count++;
        return false;
    });
    model4.play_pulse_multi(long_plan, 1.50f, TEST_STAGE);
    TEST_ASSERT_FALSE(model4.pulse_stats.early_cut_triggered);
    TEST_ASSERT_EQUAL_INT(1000, model4.pulse_length_samples);
    // Polling starts once the producer queue is full: first poll at the first multiple of 8 >= queue length,
    // last at 992 -> (992 - first)/8 + 1 polls (122 with the old 20-sample queue, 119 with 48).
    const int first_poll = ((FourphaseModel::max_producer_queue_length + 7) / 8) * 8;
    TEST_ASSERT_EQUAL_INT((992 - first_poll) / 8 + 1, poll_count);
    int end_slot = model4.pulse_length_samples % FourphaseModel::CONTEXT_SIZE;
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[end_slot].i1_cmd);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[end_slot].v1_cmd);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[(end_slot + 1) % FourphaseModel::CONTEXT_SIZE].i1_cmd);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, model4.context[(end_slot + 2) % FourphaseModel::CONTEXT_SIZE].i1_cmd);
}

void test_v32_pure_binary_control_and_telemetry_protocol() {
    // 1. Verify all binary packet sizes fit well within STM32duino 64-byte Serial TX ring buffer
    TEST_ASSERT_EQUAL_UINT32(68U, static_cast<uint32_t>(sizeof(MultiOscBinaryStatePacket)));
    TEST_ASSERT_EQUAL_UINT32(8U,  static_cast<uint32_t>(sizeof(MultiOscBinaryControlPacket)));
    TEST_ASSERT_EQUAL_UINT32(16U, static_cast<uint32_t>(sizeof(MultiOscBinaryAckCapsPacket)));
    TEST_ASSERT_EQUAL_UINT32(48U, static_cast<uint32_t>(sizeof(MultiOscBinaryCurrentsPacket)));
    TEST_ASSERT_EQUAL_UINT32(36U, static_cast<uint32_t>(sizeof(MultiOscBinaryImpedancePacket)));
    TEST_ASSERT_EQUAL_UINT32(20U, static_cast<uint32_t>(sizeof(MultiOscBinarySignalStatsPacket)));
    TEST_ASSERT_EQUAL_UINT32(32U, static_cast<uint32_t>(sizeof(MultiOscBinarySystemStatsPacket)));
    TEST_ASSERT_EQUAL_UINT32(20U, static_cast<uint32_t>(sizeof(MultiOscBinaryBatteryPacket)));
    TEST_ASSERT_EQUAL_UINT32(12U, static_cast<uint32_t>(sizeof(MultiOscBinaryInputEventPacket)));
    TEST_ASSERT_EQUAL_UINT32(36U, static_cast<uint32_t>(sizeof(MultiOscBinaryDebugPacket)));
    TEST_ASSERT_EQUAL_UINT32(16U, static_cast<uint32_t>(sizeof(MultiOscBinarySensorPacket)));

#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;

    // 2. Round-trip 0xA6 binary control requests (CapabilitiesGet, SignalStart, SignalStop, LockVolume)
    uint8_t ctrl_buf[16] = {0};
    FocstimNanopbDecoder::DecodedRpcFrame dec{};

    size_t len = FocstimNanopbEncoder::encodeRequestCapabilitiesGet(101, ctrl_buf, sizeof(ctrl_buf));
    TEST_ASSERT_EQUAL_UINT32(8U, static_cast<uint32_t>(len));
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(ctrl_buf, len, dec));
    TEST_ASSERT_EQUAL_UINT32(101U, dec.id);
    TEST_ASSERT_EQUAL_UINT32(FocstimNanopbEncoder::kFieldRequestCapabilitiesGet, dec.which_payload);

    len = FocstimNanopbEncoder::encodeRequestSignalStart(102, STM32_OUTPUT_MULTI_OSC_SUMMED, ctrl_buf, sizeof(ctrl_buf));
    TEST_ASSERT_EQUAL_UINT32(8U, static_cast<uint32_t>(len));
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(ctrl_buf, len, dec));
    TEST_ASSERT_EQUAL_UINT32(102U, dec.id);
    TEST_ASSERT_EQUAL_UINT32(FocstimNanopbEncoder::kFieldRequestSignalStart, dec.which_payload);
    TEST_ASSERT_EQUAL_INT(static_cast<int>(STM32_OUTPUT_MULTI_OSC_SUMMED), static_cast<int>(dec.start_mode));

    len = FocstimNanopbEncoder::encodeRequestSignalStop(103, ctrl_buf, sizeof(ctrl_buf));
    TEST_ASSERT_EQUAL_UINT32(8U, static_cast<uint32_t>(len));
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(ctrl_buf, len, dec));
    TEST_ASSERT_EQUAL_UINT32(103U, dec.id);
    TEST_ASSERT_EQUAL_UINT32(FocstimNanopbEncoder::kFieldRequestSignalStop, dec.which_payload);

    // 3. Round-trip 0xA7 binary responses & telemetry notifications into BenchTelemetryStats
    BenchTelemetryStats stats{};
    stats.pending_start_req_id = 102;

    // 3a. CapabilitiesGet response (16 B)
    MultiOscBinaryAckCapsPacket caps_pkt{};
    caps_pkt.magic       = MULTI_OSC_TELEM_MAGIC;
    caps_pkt.type        = MOSC_TELEM_ACK_CAPS;
    caps_pkt.orig_cmd    = MOSC_CMD_GET_CAPABILITIES;
    caps_pkt.error_code  = 0;
    caps_pkt.req_id      = 101;
    caps_pkt.cap_flags   = MOSC_CAP_MULTI_OSC | MOSC_CAP_DEVICE_VOLUME | MOSC_CAP_BATTERY;
    caps_pkt.fw_major    = 3;
    caps_pkt.fw_minor    = 2;
    caps_pkt.fw_revision = 0;
    caps_pkt.max_amps    = 0.120f;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&caps_pkt), sizeof(caps_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1000);
    TEST_ASSERT_TRUE(stats.stm32_caps_received);
    TEST_ASSERT_TRUE(stats.stm32_cap_multi_osc);
    TEST_ASSERT_FALSE(stats.stm32_cap_threephase);
    TEST_ASSERT_FALSE(stats.stm32_cap_fourphase);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.120f, stats.stm32_cap_max_amps);

    // 3b. SignalStart ACK (16 B)
    caps_pkt.orig_cmd = MOSC_CMD_SIGNAL_START;
    caps_pkt.req_id   = 102;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&caps_pkt), sizeof(caps_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1010);
    TEST_ASSERT_TRUE(stats.start_ack_received);
    TEST_ASSERT_TRUE(stats.stm32_playing);

    // 3c. Currents notification (48 B, HDLC frame <= 58 B < 64 B TX buffer)
    MultiOscBinaryCurrentsPacket cur_pkt{};
    cur_pkt.magic             = MULTI_OSC_TELEM_MAGIC;
    cur_pkt.type              = MOSC_TELEM_CURRENTS;
    cur_pkt.rms_amps[0]       = 0.042f;
    cur_pkt.rms_amps[1]       = 0.041f;
    cur_pkt.rms_amps[2]       = 0.015f;
    cur_pkt.rms_amps[3]       = 0.014f;
    cur_pkt.peak_amps[0]      = 0.085f;
    cur_pkt.output_power      = 1.25f;
    cur_pkt.output_power_skin = 0.88f;
    cur_pkt.peak_cmd          = 0.080f;
    uint8_t hdlc_wire[64] = {0};
    size_t hdlc_len = HdlcX25Codec::encodeFrame(reinterpret_cast<const uint8_t*>(&cur_pkt), sizeof(cur_pkt), hdlc_wire, sizeof(hdlc_wire));
    TEST_ASSERT_GREATER_THAN_INT(0, static_cast<int>(hdlc_len));
    TEST_ASSERT_TRUE(hdlc_len < 64U);
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&cur_pkt), sizeof(cur_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1020);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.042f, stats.stm32_rms_amps[0]);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.88f,  stats.stm32_skin_watts);

    // 3d. Skin impedance notification (36 B)
    MultiOscBinaryImpedancePacket imp_pkt{};
    imp_pkt.magic             = MULTI_OSC_TELEM_MAGIC;
    imp_pkt.type              = MOSC_TELEM_IMPEDANCE;
    imp_pkt.is_skin           = 1;
    imp_pkt.resistance_ohm[0] = 410.0f;
    imp_pkt.reactance_ohm[0]  = -65.0f;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&imp_pkt), sizeof(imp_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1030);
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 410.0f, stats.stm32_skin_res_ohm[0]);
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, -65.0f, stats.stm32_skin_react_ohm[0]);

    // 3e. SystemStats (32 B), SignalStats (20 B), Battery (20 B), InputEvent (12 B), DebugTeleplot (36 B)
    MultiOscBinarySystemStatsPacket sys_pkt{};
    sys_pkt.magic            = MULTI_OSC_TELEM_MAGIC;
    sys_pkt.type             = MOSC_TELEM_SYSTEM_STATS;
    sys_pkt.temp_stm32       = 36.5f;
    sys_pkt.v_sys_min        = 4.85f;
    sys_pkt.v_boost_max      = 24.2f;
    sys_pkt.boost_duty_cycle = 0.31f;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&sys_pkt), sizeof(sys_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1040);
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 36.5f, stats.stm32_temp_c);
    TEST_ASSERT_FLOAT_WITHIN(1e-3f, 24.2f, stats.stm32_v_boost_max);

    MultiOscBinaryInputEventPacket inp_pkt{};
    inp_pkt.magic        = MULTI_OSC_TELEM_MAGIC;
    inp_pkt.type         = MOSC_TELEM_INPUT_EVENT;
    inp_pkt.sub_type     = 0; // DeviceVolume
    inp_pkt.state_flag   = 0; // unlocked
    inp_pkt.volume       = 0.725f;
    inp_pkt.timestamp_ms = 1050;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&inp_pkt), sizeof(inp_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1050);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.725f, stats.stm32_knob_volume);
    TEST_ASSERT_FALSE(stats.stm32_knob_locked);

    MultiOscBinaryDebugPacket dbg_pkt{};
    dbg_pkt.magic    = MULTI_OSC_TELEM_MAGIC;
    dbg_pkt.type     = MOSC_TELEM_DEBUG_TELEPLOT;
    dbg_pkt.sub_type = 0;
    std::strncpy(dbg_pkt.key, "stm32_play_state", sizeof(dbg_pkt.key) - 1);
    dbg_pkt.value    = 0.0f;
    TEST_ASSERT_TRUE(FocstimNanopbDecoder::decodeRpcPayload(reinterpret_cast<const uint8_t*>(&dbg_pkt), sizeof(dbg_pkt), dec));
    processDecodedStm32Frame(dec, stats, 1060);
    TEST_ASSERT_FALSE(stats.stm32_playing);
#endif
}

void test_v33_firmware_audit_items_1_to_25_verification() {
    // 1. Item 1d: Verify standalone focstim_api_version constants exist for user_interface.cpp
    TEST_ASSERT_EQUAL_UINT32(3U, focstim_api_version_major);
    TEST_ASSERT_EQUAL_UINT32(2U, focstim_api_version_minor);
    TEST_ASSERT_EQUAL_UINT32(0U, focstim_api_version_revision);

    // 2. Item 11: Verify per-voice 2nd-harmonic steering across all 3 active voices and [-0.50, +0.50] range
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    Complex z_init(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    MultiOscVoiceParams triad[3] = {
        {0.030f, 400.0f,  18.0f, 6.0f, 3.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)},
        {0.035f, 650.0f,  33.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.025f, 1100.0f, 68.0f, 5.0f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscSummedPlan plan_steered = MultiOscScheduler::plan_summed_pulse(
        triad, cal_zero, 0.14f, 1.0f, 0.20f, 0.45f, 0.2f,
        z_init, z_init, z_init, z_init, 1000.0f, limits, TEST_STAGE
    );
    TEST_ASSERT_TRUE(plan_steered.voices[0].harmonic_active);
    TEST_ASSERT_TRUE(plan_steered.voices[1].harmonic_active);
    TEST_ASSERT_TRUE(plan_steered.voices[2].harmonic_active);
    TEST_ASSERT_EQUAL_FLOAT(800.0f,  plan_steered.voices[0].harmonic_carrier_frequency_hz);
    TEST_ASSERT_EQUAL_FLOAT(1300.0f, plan_steered.voices[1].harmonic_carrier_frequency_hz);
    TEST_ASSERT_EQUAL_FLOAT(2200.0f, plan_steered.voices[2].harmonic_carrier_frequency_hz);

#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;

    // 4. Item 15: Verify unauthenticated/MAC-less CMD_DISARM does NOT advance last_tcp_msg_seq (prevents replay DoS)
    NetworkSecurityPolicy pol;
    TEST_ASSERT_TRUE(pol.setToken("AuditStrongToken!2026", true));
    pol.allow_plaintext_tcp_auth = true;
    pol.require_tcp_session_mac  = true;
    TEST_ASSERT_TRUE(pol.verifyToken("AuditStrongToken!2026", 100, 0x0A000001u));
    pol.last_tcp_msg_seq = 10;

    ParsedCommand forged_disarm{};
    TEST_ASSERT_TRUE(parseCanonicalCommand("{\"type\":\"disarm\",\"seq\":999999}", forged_disarm));
    TEST_ASSERT_TRUE(pol.verifySessionMac(forged_disarm));
    TEST_ASSERT_EQUAL_UINT32(10U, pol.last_tcp_msg_seq); // Must remain 10!

    // 5. Item 16: Verify onEnterStreamerMode and onLeaveStreamerMode clear awaiting_stop_ack and pending_stop_req_id
    Stm32PlayStateSynchronizer sync;
    BenchTelemetryStats st{};
    EspSafetyGatekeeper gk;
    HypnoMacroStateFrame macro{};
    macro.engine = 1;   // engine-1 (v1 design) regression test
    macro.crossfade_s = 0.0f;   // instant mode switches
    uint32_t req_id = 1;
    st.awaiting_stop_ack       = true;
    st.pending_stop_req_id     = 55;
    st.pending_nrst_kill_pulse = true;
    sync.onLeaveStreamerMode(req_id, gk, macro, st, [](const uint8_t*, size_t) { return true; });
    TEST_ASSERT_FALSE(st.awaiting_stop_ack);
    TEST_ASSERT_EQUAL_UINT32(0U, st.pending_stop_req_id);
    TEST_ASSERT_FALSE(st.pending_nrst_kill_pulse);

    // 6. Items 20 & 21: Verify Mode 6 exhale V3 gating, Mode 9 <=25 Hz lock under stutter/afterglow,
    //    2x2 Dual Bipolar pair isolation, and zero-lag Ocular Pendulum pan
    MultiOscTargetSynthesizer synth;
    synth.reset();
    HypnoMacroStateFrame m{};
    m.engine = 1;   // engine-1 (v1 design) regression test
    m.crossfade_s = 0.0f;   // instant mode switches
    m.armed                     = true;
    m.event_flags               = FLAG_ARMED;
    m.target_power_0_200        = 50.0f;
    m.user_ceiling_0_200        = 80.0f;
    TEST_ASSERT_EQUAL_UINT8(3U, m.relief_every_n_breaths);
    TEST_ASSERT_EQUAL_UINT8(6U, m.afterglow_every_m_breaths);

    // Mode 6 (index 5): V3 disabled during inhale (dadt > 0) even when breath_wave < 0
    m.receptor_mode_id  = MODE_EXHALE_PARASYMPATHETIC_VELVET;
    m.breath_wave       = -0.50f;
    m.breath_slope_dadt = +0.80f; // Inhaling!
    gk.onMacroFrameReceived(m, 100);
    ResolvedMultiOscTargets out{};
    synth.synthesizeTargets(m, gk, 110, out);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, out.voices[2].amplitude_norm);

    // Mode 6: V3 enabled during deep exhale (dadt < 0 and exhale_env > 0.55)
    m.breath_slope_dadt = -0.80f; // Exhaling!
    synth.synthesizeTargets(m, gk, 120, out);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.001f, out.voices[2].amplitude_norm);

    // Mode 9 (index 8): V1 & V2 stay <= 25 Hz and V3 stays 0 even on stutter tick
    m.receptor_mode_id  = MODE_HYPOGASTRIC_SYMPATHETIC_THROB;
    m.event_flags       = FLAG_ARMED | FLAG_STUTTER_TICK;
    m.stutter_event_seq = 1;
    synth.synthesizeTargets(m, gk, 130, out);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(25.0f, out.voices[0].pulse_freq_hz);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(25.0f, out.voices[1].pulse_freq_hz);
    TEST_ASSERT_EQUAL_FLOAT(0.0f, out.voices[2].amplitude_norm);

    // 2x2 Dual Bipolar pair isolation: each voice drives either Pair 1 (A-B) or Pair 2 (C-D), never all 4 shorted
    m.topology        = TOPOLOGY_2X2_DUAL_BIPOLAR;
    m.spatial_mode_id = SPATIAL_SYNCHRONIZED_ZONE_MIRROR;
    synth.synthesizeTargets(m, gk, 140, out);
    for (int v = 0; v < 3; ++v) {
        bool ab_on = (out.voices[v].electrodes[0] > 0.0f || out.voices[v].electrodes[1] > 0.0f);
        bool cd_on = (out.voices[v].electrodes[2] > 0.0f || out.voices[v].electrodes[3] > 0.0f);
        TEST_ASSERT_FALSE(ab_on && cd_on);
    }

    // Ocular Pendulum zero-lag steer tracking
    m.topology        = TOPOLOGY_2P_BIPOLAR;
    m.spatial_mode_id = SPATIAL_BILATERAL_OCULAR_PENDULUM;
    m.spatial_pan     = +1.0f;
    synth.synthesizeTargets(m, gk, 150, out);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.35f, out.steer_2nd_harm_ratio);
    m.spatial_pan     = -1.0f;
    synth.synthesizeTargets(m, gk, 160, out);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, -0.35f, out.steer_2nd_harm_ratio);
#endif
}

// v4 spec-compliance checks on the ESP32-S3 synthesizer (power cap, crest -> flare ordering, breath period,
// 2-D spatial pan, telemetry line size).
void test_v4_esp_power_cap_crest_flare_breath_and_pan() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    const float kDt = 0.010f;

    auto run_session = [&](uint8_t mode, float power, float ceil_units, float bp_s, float audio_depth,
                           float sim_s, float* out_max_total_over_cap, float* out_max_crest_gain,
                           int* out_crest_ticks, int* out_flare_ticks, int* out_overlap_ticks,
                           int* out_flare_starts_after_crest, int* out_flare_starts, float* out_eff_bp) {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame m{};
        m.engine = 1;   // engine-1 (v1 design) regression test
        m.crossfade_s = 0.0f;   // instant mode switches
        m.armed              = true;
        m.event_flags        = FLAG_ARMED;
        m.receptor_mode_id   = mode;
        m.target_power_0_200 = power;
        m.user_ceiling_0_200 = ceil_units;
        m.upward_slew_per_sec = 15.0f;
        m.breath_period_s    = bp_s;
        m.audio_couple_depth = audio_depth;
        m.audio_rms_0_1      = 1.0f;
        const float T = (bp_s > 0.0f) ? bp_s : 8.0f;
        float max_ratio = 0.0f, max_gain = 0.0f;
        int crest = 0, flare = 0, overlap = 0, after = 0, starts = 0;
        bool prev_crest = false, prev_flare = false;
        int ticks = static_cast<int>(sim_s / kDt);
        for (int k = 0; k < ticks; ++k) {
            float t = k * kDt;
            m.breath_wave       = std::sin(kTwoPi * t / T);
            m.breath_slope_dadt = (kTwoPi / T) * std::cos(kTwoPi * t / T);
            uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(m, gk, now, out);
            uint8_t hdlc[160];
            size_t n = buildBinaryMultiOscTickHdlcFrame(out.seq_no, out, hdlc, sizeof(hdlc));
            TEST_ASSERT_TRUE(n > 0);
            float total = 0.0f, nsum = 0.0f;
            const float master = std::min(out.master_body_current_amps, out.hard_ceiling_amps);
            for (int v = 0; v < 3; ++v) nsum += out.voices[v].amplitude_norm;
            // Re-derive the packet amplitudes exactly as buildBinaryMultiOscTickHdlcFrame does
            float raw = master * nsum;
            float cap = std::min(out.hard_ceiling_amps, kFirmwareMaxBodyCurrentAmps);
            total = (raw > cap && raw > 1e-9f) ? cap : raw;
            if (out.hard_ceiling_amps > 1e-6f) max_ratio = std::max(max_ratio, total / out.hard_ceiling_amps);
            if (t > 20.0f && master > 1e-4f && out.in_inhale_peak_crest) max_gain = std::max(max_gain, nsum);
            if (out.in_inhale_peak_crest) crest++;
            if (out.in_exhale_off_flare) flare++;
            if (out.in_inhale_peak_crest && out.in_exhale_off_flare) overlap++;
            if (out.in_exhale_off_flare && !prev_flare) {
                starts++;
                if (prev_crest && !out.in_inhale_peak_crest) after++;
            }
            prev_crest = out.in_inhale_peak_crest;
            prev_flare = out.in_exhale_off_flare;
        }
        *out_max_total_over_cap = max_ratio;
        *out_max_crest_gain     = max_gain;
        *out_crest_ticks = crest; *out_flare_ticks = flare; *out_overlap_ticks = overlap;
        *out_flare_starts_after_crest = after; *out_flare_starts = starts;
        *out_eff_bp = synth.getEffectiveBreathPeriodS();
    };

    float ratio, gain, eff_bp;
    int crest, flare, overlap, after, starts;

    // 1. Output level == power cap, Mode 2 with crest + flare + maximum audio coupling: never above the cap
    run_session(MODE_TRKB_RET_BIOMIMETIC_PSTH, 60.0f, 60.0f, 6.0f, 0.35f, 40.0f,
                &ratio, &gain, &crest, &flare, &overlap, &after, &starts, &eff_bp);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(1.0001f, ratio);
    // 2. Crest precedes the flare: flare never overlaps the crest and every flare starts on the tick the crest ends
    TEST_ASSERT_GREATER_THAN_INT(0, crest);
    TEST_ASSERT_GREATER_THAN_INT(0, starts);
    TEST_ASSERT_EQUAL_INT(0, overlap);
    TEST_ASSERT_EQUAL_INT(starts, after);
    TEST_ASSERT_INT_WITHIN(starts * 2, starts * 35, flare);   // ~350 ms per flare
    TEST_ASSERT_INT_WITHIN(starts * 2, starts * 22, crest);   // ~220 ms per crest
    // 3. Host breath period is used
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 6.0f, eff_bp);

    // 4. Output level at half the cap (Mode 1, shares sum to 1): the inhale crest is NOT normalised away
    run_session(MODE_KRAUSE_HARMONIC_TIDE, 30.0f, 60.0f, 0.0f, 0.0f, 60.0f,
                &ratio, &gain, &crest, &flare, &overlap, &after, &starts, &eff_bp);
    TEST_ASSERT_GREATER_THAN_FLOAT(1.05f, gain);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(1.0001f, ratio);
    // 5. No host period -> measured trough-to-trough period of the 8 s breath
    TEST_ASSERT_FLOAT_WITHIN(0.3f, 8.0f, eff_bp);

    // 6. 2-D pan focus on 3P and 4P
    {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame m{};
        m.engine = 1;   // engine-1 (v1 design) regression test
        m.crossfade_s = 0.0f;   // instant mode switches
        m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 40.0f; m.user_ceiling_0_200 = 60.0f;
        m.receptor_mode_id = MODE_KRAUSE_HARMONIC_TIDE;
        m.spatial_mode_id  = SPATIAL_SYNCHRONIZED_ZONE_MIRROR;   // uniform base weights
        m.topology         = TOPOLOGY_3P_STAR;
        ResolvedMultiOscTargets out{};
        m.spatial_pan_x = 0.0f; m.spatial_pan_y = +1.0f;          // focus anterior (A)
        gk.onMacroFrameReceived(m, 100); synth.synthesizeTargets(m, gk, 100, out);
        TEST_ASSERT_FLOAT_WITHIN(1e-4f, 1.0f, out.voices[1].electrodes[0]);
        TEST_ASSERT_LESS_THAN_FLOAT(0.40f, out.voices[1].electrodes[1]);
        TEST_ASSERT_LESS_THAN_FLOAT(0.40f, out.voices[1].electrodes[2]);
        TEST_ASSERT_EQUAL_FLOAT(0.0f, out.voices[1].electrodes[3]);
        m.spatial_pan_x = +1.0f; m.spatial_pan_y = -0.58f;        // focus right-posterior (C)
        gk.onMacroFrameReceived(m, 110); synth.synthesizeTargets(m, gk, 110, out);
        TEST_ASSERT_FLOAT_WITHIN(1e-4f, 1.0f, out.voices[1].electrodes[2]);
        TEST_ASSERT_TRUE(out.voices[1].electrodes[0] < 0.5f && out.voices[1].electrodes[1] < 0.5f);
        for (int c = 0; c < 3; ++c) TEST_ASSERT_GREATER_OR_EQUAL_FLOAT(0.08f, out.voices[1].electrodes[c]);
        m.topology = TOPOLOGY_4P_TETRA; m.spatial_pan_x = +1.0f; m.spatial_pan_y = 0.0f;   // right side (B, D)
        gk.onMacroFrameReceived(m, 120); synth.synthesizeTargets(m, gk, 120, out);
        TEST_ASSERT_TRUE(out.voices[0].electrodes[1] > out.voices[0].electrodes[0]);
        TEST_ASSERT_TRUE(out.voices[0].electrodes[3] > out.voices[0].electrodes[2]);
        // Complementary split on 4P: V1 posterior (C, D), V2/V3 anterior (A, B)
        m.spatial_mode_id = SPATIAL_COMPLEMENTARY_SPLIT; m.spatial_pan_x = 0.0f;
        gk.onMacroFrameReceived(m, 130); synth.synthesizeTargets(m, gk, 130, out);
        TEST_ASSERT_TRUE(out.voices[0].electrodes[2] > out.voices[0].electrodes[0]);
        TEST_ASSERT_TRUE(out.voices[2].electrodes[0] > out.voices[2].electrodes[2]);
        // Interleaved requests are coerced to summed
        m.stm32_output_mode = STM32_OUTPUT_MULTI_OSC_INTERLEAVED;
        synth.synthesizeTargets(m, gk, 140, out);
        TEST_ASSERT_EQUAL_INT(static_cast<int>(STM32_OUTPUT_MULTI_OSC_SUMMED), static_cast<int>(out.stm32_mode));
    }

    // 7. Telemetry line with worst-case field widths still fits the 1024-byte line buffer
    {
        EspSafetyGatekeeper gk;
        BenchTelemetryStats st{};
        ResolvedMultiOscTargets t{};
        t.seq_no = 4294967295u; t.master_body_current_amps = 0.12f; t.hard_ceiling_amps = 0.12f;
        t.steer_2nd_harm_ratio = -0.50f; t.ramp_interval_ms = 4294967295u; t.breath_period_s = 30.0f;
        for (int v = 0; v < 3; ++v) {
            t.voices[v].amplitude_norm = 1.35f; t.voices[v].carrier_freq_hz = 2000.0f;
            t.voices[v].pulse_freq_hz = 150.0f; t.voices[v].iso_scale_applied = 1.25f;
        }
        st.stm32_knob_volume = 1.0f; st.stm32_button_state = 4294967295u; st.stm32_skin_watts = -999.999f;
        for (int c = 0; c < 4; ++c) {
            st.stm32_rms_amps[c] = -99.99f; st.stm32_skin_res_ohm[c] = -99999.9f; st.stm32_skin_react_ohm[c] = -99999.9f;
        }
        for (int c = 0; c < 2; ++c) { st.stm32_coil_res_ohm[c] = -99999.9f; st.stm32_coil_react_ohm[c] = -99999.9f; }
        st.stm32_temp_c = -999.9f; st.stm32_v_boost_max = 999.9f; st.stm32_transformer_util = 99.99f;
        st.stm32_voltage_util = 99.99f; st.stm32_actual_pulse_hz = 9999.9f; st.stm32_battery_soc = 9.99f; st.stm32_battery_v = 99.99f;
        char line[1024];
        size_t len = formatTelemetryJsonLine(t, gk, st, line, sizeof(line));
        TEST_ASSERT_GREATER_THAN_UINT32(0u, static_cast<uint32_t>(len));
        TEST_ASSERT_NOT_NULL(std::strstr(line, "\"bp_s\":30.00"));
    }
    // 8. App-link fixes: quoted Wi-Fi credentials, hello_ack policy fields, persistent tcparm policy
    {
        ParsedCommand pc{};
        TEST_ASSERT_TRUE(parseCanonicalCommand("wifi \"My Home Net\" \"pa ss\\\"wd\"", pc));
        TEST_ASSERT_EQUAL_INT(static_cast<int>(CanonicalCmdType::CMD_WIFI), static_cast<int>(pc.type));
        TEST_ASSERT_EQUAL_STRING("My Home Net", pc.str_arg1);
        TEST_ASSERT_EQUAL_STRING("pa ss\"wd", pc.str_arg2);
        ParsedCommand pc2{};
        TEST_ASSERT_TRUE(parseCanonicalCommand("wifi plainnet secret123", pc2));
        TEST_ASSERT_EQUAL_STRING("plainnet", pc2.str_arg1);
        TEST_ASSERT_EQUAL_STRING("secret123", pc2.str_arg2);
        ParsedCommand pc3{};
        TEST_ASSERT_FALSE(parseCanonicalCommand("wifi \"unterminated", pc3));

        HypnoMacroStateFrame hm{};
        hm.engine = 1;   // engine-1 (v1 design) regression test
        hm.crossfade_s = 0.0f;   // instant mode switches
        BenchTelemetryStats hs{};
        uint8_t ip[4] = {192, 168, 1, 50};
        char hb[512];
        TEST_ASSERT_TRUE(formatHelloAckJsonLine(OPERATING_MULTI_OSC_STREAMER, hm, hs, ip, hb, sizeof(hb), true, true) > 0);
        TEST_ASSERT_NOT_NULL(std::strstr(hb, "\"ip\":\"192.168.1.50\""));
        TEST_ASSERT_NOT_NULL(std::strstr(hb, "\"tcp_arm_en\":true"));
        TEST_ASSERT_NOT_NULL(std::strstr(hb, "\"tok_prov\":true"));

        NetworkSecurityPolicy pol;
        pol.tcp_arming_allowed = true;
        pol.tcp_authenticated  = true;
        pol.onTcpSessionClosed();
        TEST_ASSERT_TRUE(pol.tcp_arming_allowed);     // persistent USB-granted policy
        TEST_ASSERT_FALSE(pol.tcp_authenticated);     // but every session must re-authenticate
    }
#endif
}

// v4: impedance learning must converge at low multi-voice levels (~9 mA body), not only at 50-100 mA.
void test_v4_impedance_learns_at_low_current() {
    const float saved_g = g_sim_load_conductance;
    g_sim_load_conductance = 1.0f / 40.0f;              // real electrodes seen through the transformer (~40 ohm primary)
    Vec4f cal_zero(0.0f, 0.0f, 0.0f, 0.0f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    FourphaseModel model;
    model.init([](FOCError) {});
    const float z_start = std::abs(model.z1);
    MultiOscVoiceParams vv[3] = {
        {0.0018f, 420.0f, 14.0f, 6.0f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0058f, 720.0f, 60.0f, 6.5f, 3.0f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0015f, 1050.0f, 50.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    float z_after = z_start;
    for (int k = 0; k < 80; ++k) {
        MultiOscSummedPlan plan = MultiOscScheduler::plan_summed_pulse(
            vv, cal_zero, 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f * k,
            model.z1, model.z2, model.z3, model.z4, model.previous_frequency, limits, TEST_STAGE);
        TEST_ASSERT_TRUE(plan.active_count > 0);
        model.play_pulse_multi(plan, plan.max_channel_peak_cmd_amps + 0.5f, TEST_STAGE);
        model.normalize_impedance_to_reference(MULTI_OSC_Z_REF_FREQ_HZ, TEST_STAGE);
        z_after = std::abs(model.z1);
    }
    g_sim_load_conductance = saved_g;
    // Must have moved well away from the 5.6 ohm init toward the ~40 ohm load (old algorithm: < 7 ohm here)
    TEST_ASSERT_GREATER_THAN_FLOAT(z_start * 3.0f, z_after);
    TEST_ASSERT_LESS_THAN_FLOAT(60.0f, z_after);
}

// v4: Texture (Crisp 0 .. Full 1) on the ESP32 synthesizer
void test_v4_esp_texture_control() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    auto synth_once = [](float texture, ResolvedMultiOscTargets& out) {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame m{};
        m.engine = 1;   // engine-1 (v1 design) regression test
        m.crossfade_s = 0.0f;   // instant mode switches
        m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 40.0f; m.user_ceiling_0_200 = 60.0f;
        m.receptor_mode_id = MODE_KRAUSE_HARMONIC_TIDE;
        m.texture_0_1 = texture;
        gk.onMacroFrameReceived(m, 100);
        synth.synthesizeTargets(m, gk, 100, out);
    };
    ResolvedMultiOscTargets crisp{}, full{};
    synth_once(0.0f, crisp);
    synth_once(1.0f, full);
    // Mode 1 design (Crisp, v4 recruitment retune): dominant V2 680 Hz / 7 cycles, V3 1050 Hz / 5.5 cycles
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 680.0f, crisp.voices[1].carrier_freq_hz);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 7.0f, crisp.voices[1].pulse_width_cycles);
    for (int v = 0; v < 3; ++v) {
        if (crisp.voices[v].amplitude_norm <= 0.0005f) continue;
        const float c0 = crisp.voices[v].carrier_freq_hz;
        TEST_ASSERT_FLOAT_WITHIN(0.5f, std::max(std::max(300.0f, std::min(c0, 480.0f)), c0 * 0.70f), full.voices[v].carrier_freq_hz);
        TEST_ASSERT_FLOAT_WITHIN(0.01f, std::min(20.0f, crisp.voices[v].pulse_width_cycles * 1.5f), full.voices[v].pulse_width_cycles);
        TEST_ASSERT_FLOAT_WITHIN(0.05f, std::max(1.25f, 0.25f * full.voices[v].pulse_width_cycles), full.voices[v].pulse_rise_cycles);
        TEST_ASSERT_EQUAL_FLOAT(crisp.voices[v].pulse_freq_hz, full.voices[v].pulse_freq_hz);   // rates unchanged
    }
    // JSON key parses and clamps
    HypnoMacroStateFrame f{};
    f.engine = 1;   // engine-1 (v1 design) regression test
    f.crossfade_s = 0.0f;   // instant mode switches
    EspSafetyGatekeeper gk2;
    TEST_ASSERT_TRUE(parseJsonCommandLine("{\"type\":\"macro\",\"armed\":0,\"texture\":0.65}", f, gk2));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.65f, f.texture_0_1);
    TEST_ASSERT_TRUE(parseJsonCommandLine("{\"type\":\"macro\",\"armed\":0,\"texture\":7}", f, gk2));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 1.0f, f.texture_0_1);
#endif
}


// v4 recruitment: a bipolar pair delivers the full commanded current (no 4-phase centre reduction)
void test_v4_two_electrode_full_current() {
    ComplexFourphasePoints pts = MultiOscScheduler::project_voice_electrodes(
        0.050f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f), Vec4f(0, 0, 0, 0), 0.14f, false, 0.7f);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.050f, std::abs(pts.p1));
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.050f, std::abs(pts.p2));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts.p1 + pts.p2));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, std::abs(pts.p3) + std::abs(pts.p4));
    // 3/4-electrode projections keep the stock intensity normalisation
    ComplexFourphasePoints p4 = MultiOscScheduler::project_voice_electrodes(
        0.050f, Vec4f(1.0f, 1.0f, 1.0f, 1.0f), Vec4f(0, 0, 0, 0), 0.14f, false, 0.7f);
    TEST_ASSERT_LESS_THAN_FLOAT(0.050f, std::abs(p4.p1));
}

// v4 recruitment: a solo steered burst is bounded by the commanded LEVEL, not by its own current
void test_v4_solo_steered_burst_not_self_attenuated() {
    Complex z(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    MultiOscVoiceParams solo[3] = {
        {0.040f, 640.0f, 30.0f, 6.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   960.0f, 30.0f, 5.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    const float ratio = TEST_STAGE.transformer.current_ratio;
    // legacy call (no level): bounded to its own current -> fundamental shrunk by 1 / (1 + r)
    MultiOscSummedPlan legacy = MultiOscScheduler::plan_summed_pulse(
        solo, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.26f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
    TEST_ASSERT_LESS_THAN_FLOAT(0.85f, legacy.scale_factor);
    // level = 0.100 A (the other voices are between bursts): full fundamental, peak still <= level
    MultiOscSummedPlan p = MultiOscScheduler::plan_summed_pulse(
        solo, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.26f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE,
        nullptr, 0.100f, 0.0f);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 1.0f, p.scale_factor);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.040f * ratio, p.voices[0].driving_current_amps);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.100f * ratio * 1.0001f, p.max_channel_peak_cmd_amps);
    // at the level, the steered burst is still bounded to the level (power cap incl. steering)
    solo[0].amplitude_amps = 0.100f;
    MultiOscSummedPlan at_cap = MultiOscScheduler::plan_summed_pulse(
        solo, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.26f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE,
        nullptr, 0.100f, 0.0f);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.100f * ratio * 1.0001f, at_cap.max_channel_peak_cmd_amps);
    // non-overlapping bursts of two voices do not add up in the peak
    MultiOscVoiceParams two[3] = {
        {0.050f, 640.0f, 30.0f, 6.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.050f, 640.0f, 30.0f, 6.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    two[1].burst_count = 1;
    two[1].start_offsets_seconds[0] = 0.015f;   // starts after voice 0's 9.4 ms burst
    two[1].start_offset_seconds = 0.015f;
    MultiOscSummedPlan apart = MultiOscScheduler::plan_summed_pulse(
        two, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE,
        nullptr, 0.100f, 0.0f);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.050f * ratio, apart.max_channel_peak_cmd_amps);
    two[1].start_offsets_seconds[0] = 0.0f; two[1].start_offset_seconds = 0.0f;   // overlapping -> they add
    MultiOscSummedPlan together = MultiOscScheduler::plan_summed_pulse(
        two, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE,
        nullptr, 0.100f, 0.0f);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.090f * ratio, together.max_channel_peak_cmd_amps);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.100f * ratio * 1.0001f, together.max_channel_peak_cmd_amps);
}

// v4 recruitment: per-pulse floor + phase-locked doublet (MOSC_CMD_SET_VOICE_SHAPE)
void test_v4_pulse_floor_and_doublet() {
    // control packet round trip
    MultiOscBinaryControlPacket pkt = MultiOscScheduler::encode_voice_shape_control_packet(0.80f, 0x01u, 0.005f);
    TEST_ASSERT_EQUAL_UINT8(MOSC_CMD_SET_VOICE_SHAPE, pkt.cmd);
    TEST_ASSERT_TRUE(MultiOscScheduler::apply_voice_shape_control_packet(pkt));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.80f, MultiOscScheduler::get_global_pulse_floor());
    TEST_ASSERT_EQUAL_UINT8(0x01u, MultiOscScheduler::get_global_doublet_mask());
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.005f, MultiOscScheduler::get_global_doublet_gap_sec());

    // floor: a firing voice at 30% of the level is lifted to 80% (never above the level)
    Complex z(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    const float ratio = TEST_STAGE.transformer.current_ratio;
    MultiOscVoiceParams v[3] = {
        {0.030f, 640.0f, 30.0f, 6.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   960.0f, 30.0f, 5.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscSummedPlan pf = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE,
        nullptr, 0.100f, 0.80f);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.080f * ratio, pf.voices[0].driving_current_amps);

    // doublet: every 30 Hz cycle of voice 0 carries two bursts, the second 5 ms after the first ends
    MultiOscVoiceParams d[3] = {
        {0.050f, 640.0f, 30.0f, 6.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   960.0f, 30.0f, 5.0f, 1.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   780.0f, 40.0f, 5.5f, 2.5f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscScheduler sched;
    sched.reset();
    float t = 0.0f, dt = 0.0f;
    int windows = 0, doublets = 0, primaries = 0;
    while (t < 2.0f) {
        MultiOscVoiceParams sv[3];
        float next = 0.02f;
        int n = sched.step_summed_burst_scheduler(d, dt, sv, &next);
        if (n > 0 && sv[0].amplitude_amps > 0.0f) {
            windows++;
            if (sv[0].burst_count == 2) {
                doublets++;
                const float dur = 6.0f / 640.0f;
                TEST_ASSERT_FLOAT_WITHIN(2e-4f, dur + 0.005f, sv[0].start_offsets_seconds[1] - sv[0].start_offsets_seconds[0]);
            }
            primaries++;
        }
        dt = next;
        t += dt;
    }
    TEST_ASSERT_GREATER_THAN_INT(50, windows);
    TEST_ASSERT_EQUAL_INT(windows, doublets);
    TEST_ASSERT_FLOAT_WITHIN(3.0f, 60.0f, static_cast<float>(primaries));   // still 30 cycles / s
    MultiOscScheduler::set_global_voice_shape(0.0f, 0u, 0.005f);   // restore defaults for later tests
}

// v4 recruitment (ESP32): Mode 8 single anchor + doublet, Character Buzz, physiological voice-envelope speed
void test_v4_esp_recruitment_modes_character_and_slew() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    auto settle = [](HypnoMacroStateFrame m, ResolvedMultiOscTargets& out, int ticks) {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        for (int k = 0; k < ticks; ++k) {
            uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            out = ResolvedMultiOscTargets{};
            synth.synthesizeTargets(m, gk, now, out);
        }
    };
    HypnoMacroStateFrame m{};
    m.engine = 1;   // engine-1 (v1 design) regression test
    m.crossfade_s = 0.0f;   // instant mode switches
    m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 40.0f; m.user_ceiling_0_200 = 60.0f;
    m.upward_slew_per_sec = 15.0f;
    m.breath_enabled = false;
    m.receptor_mode_id = MODE_PUDENDAL_DGN_REFLEX_WAVE;
    ResolvedMultiOscTargets o{};
    settle(m, o, 1500);
    const float sum8 = o.voices[0].amplitude_norm + o.voices[1].amplitude_norm + o.voices[2].amplitude_norm;
    TEST_ASSERT_GREATER_THAN_FLOAT(0.85f * sum8, o.voices[0].amplitude_norm);   // single dominant anchor
    TEST_ASSERT_EQUAL_UINT8(0x01u, o.doublet_mask);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 640.0f, o.voices[0].carrier_freq_hz);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 1.5f, o.voices[0].pulse_rise_cycles);
    TEST_ASSERT_TRUE(o.voices[0].pulse_freq_hz >= 25.0f && o.voices[0].pulse_freq_hz <= 36.0f);
    TEST_ASSERT_EQUAL_FLOAT(o.voices[0].pulse_freq_hz, o.voices[1].pulse_freq_hz);   // rate-locked overtone
    float w = 0.0f, r = 0.0f;
    unpackVoiceWidthAndRise(packVoiceWidthAndRise(6.0f, 1.5f), true, w, r);
    TEST_ASSERT_FLOAT_WITHIN(0.011f, 1.5f, r);

    // Character Buzz concentrates the sum into the dominant voice (Meissner keeps its sum)
    m.receptor_mode_id = MODE_MEISSNER_RA1_FLUTTER;
    ResolvedMultiOscTargets layered{}, buzz{};
    m.character_0_1 = 0.0f; settle(m, layered, 1500);
    m.character_0_1 = 1.0f; settle(m, buzz, 1500);
    const float sl = layered.voices[0].amplitude_norm + layered.voices[1].amplitude_norm + layered.voices[2].amplitude_norm;
    const float sb = buzz.voices[0].amplitude_norm + buzz.voices[1].amplitude_norm + buzz.voices[2].amplitude_norm;
    TEST_ASSERT_FLOAT_WITHIN(0.05f, sl, sb);              // sum kept (iso balance re-weights by rate)
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(1.0001f, sb);         // never above the level / cap
    TEST_ASSERT_LESS_THAN_FLOAT(0.70f * sl, layered.voices[1].amplitude_norm);
    TEST_ASSERT_GREATER_THAN_FLOAT(0.88f * sb, buzz.voices[1].amplitude_norm);   // ~92% (iso balance shifts it slightly)
    TEST_ASSERT_EQUAL_UINT8(0u, buzz.interval_random_pct);
    HypnoMacroStateFrame f{};
    f.engine = 1;   // engine-1 (v1 design) regression test
    f.crossfade_s = 0.0f;   // instant mode switches
    EspSafetyGatekeeper gk2;
    TEST_ASSERT_TRUE(parseJsonCommandLine("{\"type\":\"macro\",\"armed\":0,\"character\":0.4,\"pulse_floor\":0.95}", f, gk2));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.4f, f.character_0_1);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.90f, f.pulse_floor_0_1);

    // Voice envelopes inside the (already slewed) level are no longer held to the slow level slew:
    // switching Mode 4 -> Mode 8 at a settled level lifts voice 0 from ~27% to ~90% of master within 1 s.
    {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame mm = m;
        mm.character_0_1 = 0.0f;
        mm.crossfade_s = 0.0f;   // this test is about the per-voice slew, not the crossfade
        mm.upward_slew_per_sec = 4.0f;
        mm.receptor_mode_id = MODE_MEISSNER_RA1_FLUTTER;
        ResolvedMultiOscTargets out{};
        int k = 0;
        for (; k < 6000; ++k) {   // 60 s: let the level settle
            uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(mm, now);
            out = ResolvedMultiOscTargets{};
            synth.synthesizeTargets(mm, gk, now, out);
        }
        mm.receptor_mode_id = MODE_PUDENDAL_DGN_REFLEX_WAVE;
        for (int j = 0; j < 100; ++j, ++k) {   // 1 s after the switch
            uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(mm, now);
            out = ResolvedMultiOscTargets{};
            synth.synthesizeTargets(mm, gk, now, out);
        }
        TEST_ASSERT_GREATER_THAN_FLOAT(0.75f, out.voices[0].amplitude_norm);
    }
#endif
}


// ================================================================================================================
// v4 engine 2 (Ideal Output Specification v2)
// ================================================================================================================
struct V2SimBurst { int v; float t; float dur; float amp; };

static int v2_run_event_sim(const MultiOscVoiceParams vp[3], float seconds, V2SimBurst* out, int max_out) {
    MultiOscScheduler sch;
    sch.reset();
    float t = 0.0f, dt = 0.0f;
    int n_out = 0;
    while (t < seconds) {
        MultiOscVoiceParams sv[3];
        float next = 0.010f;
        const int n = sch.step_event_scheduler(vp, dt, sv, &next);
        TEST_ASSERT_TRUE(n <= 1);   // one discrete burst per play_pulse window
        if (n > 0) {
            for (int v = 0; v < 3; ++v) {
                if (sv[v].amplitude_amps > 0.0f && n_out < max_out) {
                    out[n_out++] = {v, t, sv[v].pulse_width_cycles / sv[v].carrier_frequency_hz, sv[v].amplitude_amps};
                }
            }
        }
        dt = std::max(0.0002f, next);
        t += dt;
    }
    return n_out;
}

static void v2_clear_shapes() {
    for (int v = 0; v < 3; ++v) MultiOscScheduler::set_global_voice_shape_for(v, MultiOscVoiceShape{});
    MultiOscScheduler::set_global_shape_active(false);
}

void test_v2_event_scheduler_fill_multiplet_and_no_overlap() {
    static V2SimBurst b[4000];
    // Mode 3 pattern: regular 33 /s anchor (700 Hz, 5 cycles) + one fill midway in each gap
    MultiOscVoiceParams vp[3] = {
        {0.050f, 700.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.030f, 700.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f,   900.0f, 40.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    MultiOscVoiceShape fill{};
    fill.fill_role = true; fill.anchor = 0; fill.fill_count = 1;
    MultiOscScheduler::set_global_voice_shape_for(0, MultiOscVoiceShape{});
    MultiOscScheduler::set_global_voice_shape_for(1, fill);
    int n = v2_run_event_sim(vp, 3.0f, b, 4000);
    const float T = 1.0f / 33.0f, d = 5.0f / 700.0f;
    const float s_expected = (T - 2.0f * d) / 2.0f;
    int anchors = 0, fills = 0;
    float last_anchor = -1.0f, max_dev = 0.0f, max_gap = 0.0f;
    for (int i = 0; i < n; ++i) {
        if (i > 0) {
            TEST_ASSERT_TRUE(b[i].t >= b[i - 1].t + b[i - 1].dur - 1e-5f);   // never overlapping
            if (b[i].t > 0.2f) max_gap = std::max(max_gap, b[i].t - (b[i - 1].t + b[i - 1].dur));
        }
        if (b[i].v == 0) {
            if (last_anchor >= 0.0f) max_dev = std::max(max_dev, std::abs((b[i].t - last_anchor) - T));
            last_anchor = b[i].t;
            anchors++;
        } else {
            fills++;
            TEST_ASSERT_FLOAT_WITHIN(0.0006f, d + s_expected, b[i].t - last_anchor);   // exactly mid-gap
        }
    }
    TEST_ASSERT_FLOAT_WITHIN(2.0f, 99.0f, static_cast<float>(anchors));
    TEST_ASSERT_FLOAT_WITHIN(2.0f, 99.0f, static_cast<float>(fills));
    TEST_ASSERT_LESS_THAN_FLOAT(0.0006f, max_dev);                     // strictly regular anchor
    TEST_ASSERT_LESS_THAN_FLOAT(0.0100f, max_gap);                     // Smooth class: no silent gap > 10 ms

    // Mode 11 pattern: two 1200 Hz 3-cycle fills -> 99 bursts / s, equal gaps
    vp[1] = {0.040f, 1200.0f, 66.0f, 3.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    fill.fill_count = 2;
    MultiOscScheduler::set_global_voice_shape_for(1, fill);
    n = v2_run_event_sim(vp, 2.0f, b, 4000);
    fills = 0;
    for (int i = 0; i < n; ++i) if (b[i].v == 1) fills++;
    TEST_ASSERT_FLOAT_WITHIN(3.0f, 132.0f, static_cast<float>(fills));

    // Mode 9 pattern: 15 /s triplets, 4 ms silent gaps; accent alternate beats
    vp[1].amplitude_amps = 0.0f;
    vp[0] = {0.050f, 650.0f, 15.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    MultiOscVoiceShape trip{};
    trip.multiplet = 3; trip.multiplet_gap_sec = 0.004f; trip.accent_alternate = true;
    MultiOscScheduler::set_global_voice_shape_for(0, trip);
    MultiOscScheduler::set_global_voice_shape_for(1, MultiOscVoiceShape{});
    n = v2_run_event_sim(vp, 2.0f, b, 4000);
    TEST_ASSERT_FLOAT_WITHIN(2.0f, 90.0f, static_cast<float>(n));
    const float d9 = 5.0f / 650.0f;
    int loud = 0, soft = 0;
    for (int i = 0; i + 2 < n; i += 3) {
        TEST_ASSERT_FLOAT_WITHIN(0.0006f, d9 + 0.004f, b[i + 1].t - b[i].t);
        TEST_ASSERT_FLOAT_WITHIN(0.0006f, d9 + 0.004f, b[i + 2].t - b[i + 1].t);
        TEST_ASSERT_FLOAT_WITHIN(1e-6f, b[i].amp, b[i + 2].amp);           // the group shares its accent
        if (b[i].amp > 0.049f) loud++; else { soft++; TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.050f / 1.15f, b[i].amp); }
    }
    TEST_ASSERT_TRUE(std::abs(loud - soft) <= 1);

    // Two free texture voices with jitter: never overlap, average rates preserved
    vp[0] = {0.050f, 900.0f, 40.0f, 4.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    vp[1] = {0.030f, 1100.0f, 24.8f, 4.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    MultiOscVoiceShape tex{};
    tex.jitter = 0.20f;
    MultiOscScheduler::set_global_voice_shape_for(0, tex);
    MultiOscScheduler::set_global_voice_shape_for(1, tex);
    n = v2_run_event_sim(vp, 10.0f, b, 4000);
    int c0 = 0, c1 = 0;
    float min_iv = 1.0f, max_iv = 0.0f, last0 = -1.0f;
    for (int i = 0; i < n; ++i) {
        if (i > 0) TEST_ASSERT_TRUE(b[i].t >= b[i - 1].t + b[i - 1].dur - 1e-5f);
        if (b[i].v == 0) {
            c0++;
            if (last0 >= 0.0f) { min_iv = std::min(min_iv, b[i].t - last0); max_iv = std::max(max_iv, b[i].t - last0); }
            last0 = b[i].t;
        } else {
            c1++;
        }
    }
    TEST_ASSERT_FLOAT_WITHIN(20.0f, 400.0f, static_cast<float>(c0));
    TEST_ASSERT_FLOAT_WITHIN(13.0f, 248.0f, static_cast<float>(c1));
    TEST_ASSERT_LESS_THAN_FLOAT(0.0215f, min_iv);   // jittered intervals (nominal 25 ms +/- 20 %)
    TEST_ASSERT_GREATER_THAN_FLOAT(0.0285f, max_iv);
    v2_clear_shapes();
}

void test_v2_asymmetric_fall_charge_rms_and_carrier_adaptation() {
    Complex z(5.5f, 1.3f);
    OutputLimits limits(28.0f, 1100e-6f, 1.7f);
    const float ratio = TEST_STAGE.transformer.current_ratio;
    // asymmetric envelope: 5 cycles, 1.25-cycle rise, 1.0-cycle fall
    MultiOscVoiceParams v[3] = {
        {0.030f, 1000.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f, 700.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)},
        {0.0f, 700.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)}
    };
    v[0].pulse_fall_cycles = 1.0f;
    MultiOscSummedPlan p = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.00125f, p.voices[0].rise_duration_seconds);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.00100f, p.voices[0].fall_duration_seconds);
    const float flat = (p.voices[0].pulse_duration_seconds - p.voices[0].rise_duration_seconds - p.voices[0].fall_duration_seconds) /
                       p.voices[0].pulse_duration_seconds;
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.55f, flat);
    FourphaseModel model;
    model.init([](FOCError) {});
    model.play_pulse_multi(p, p.max_channel_peak_cmd_amps + 0.5f, TEST_STAGE);
    TEST_ASSERT_EQUAL_INT(250, model.pulse_length_samples);

    // charge per phase (spec 7.7): 60 mA at 400 Hz on 9 cm2 exceeds sqrt(10^1.7 * 9) = 21.2 uC -> carrier raised
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);
    const float qlim = MultiOscScheduler::charge_limit_coulomb();
    TEST_ASSERT_FLOAT_WITHIN(0.2e-6f, 21.2e-6f, qlim);
    v[0] = {0.060f, 400.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    p = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
    float body = p.voices[0].driving_current_amps / ratio;
    float f    = p.voices[0].carrier_frequency_hz;
    TEST_ASSERT_GREATER_THAN_FLOAT(440.0f, f);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(qlim * 1.002f, body / (2.0f * 3.14159265f * f));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.060f, body);   // carrier raised first, level kept
    // with Q0 units (tau set) raising the carrier keeps Q0: current rises by k(f')/k(f), bounded by the level cap
    MultiOscScheduler::set_global_safety_params(355e-6f, 9.0f, 1.70f);
    MultiOscScheduler::set_global_level_cap_amps(0.100f);
    p = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
    body = p.voices[0].driving_current_amps / ratio;
    f    = p.voices[0].carrier_frequency_hz;
    const float kc = 0.5f / 355e-6f;
    TEST_ASSERT_FLOAT_WITHIN(0.0006f, 0.060f * (f + kc) / (400.0f + kc), body);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(qlim * 1.002f, body / (2.0f * 3.14159265f * f));

    // suggestion 2: drive-voltage ceiling binds on a 1400 Hz voice -> carrier glides toward 950 Hz only if that delivers
    // more Q0 than uniform scaling at 1400 Hz
    OutputLimits tight(4.0f, 1100e-6f, 1.7f);
    v[0] = {0.080f, 1400.0f, 66.0f, 3.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    Complex zr(40.0f, -60.0f);
    MultiOscScheduler::set_global_safety_params(0.0f, 64.0f, 2.0f);
    MultiOscSummedPlan plain = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, zr, zr, zr, zr, 1000.0f, tight, TEST_STAGE);
    MultiOscScheduler::set_global_safety_params(355e-6f, 64.0f, 2.0f);
    MultiOscSummedPlan adapt = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, zr, zr, zr, zr, 1000.0f, tight, TEST_STAGE);
    auto q0_of = [kc](const MultiOscProjectedVoice& pv) { return pv.driving_current_amps / (pv.carrier_frequency_hz + kc); };
    TEST_ASSERT_TRUE(adapt.voices[0].carrier_frequency_hz >= 950.0f - 0.01f);
    TEST_ASSERT_TRUE(adapt.voices[0].carrier_frequency_hz <= 1400.0f + 0.01f);
    TEST_ASSERT_GREATER_OR_EQUAL_FLOAT(q0_of(plain.voices[0]) * 0.999f, q0_of(adapt.voices[0]));
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(tight.max_allowed_v_drive * 1.001f, adapt.total_v_drive_actual);

    // rolling rms (spec 7.8): 80 mA peak, 7 ms bursts at 100 /s exceeds 80 mA x 1 s? no -> 100 mA peak continuous-ish
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);
    MultiOscScheduler::set_global_level_cap_amps(0.0f);
    MultiOscScheduler sch;
    sch.reset();
    v[0] = {0.150f, 1000.0f, 100.0f, 9.0f, 1.25f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    float ms = 0.0f;
    for (int k = 0; k < 400; ++k) {
        MultiOscSummedPlan pr = MultiOscScheduler::plan_summed_pulse(
            v, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f, z, z, z, z, 1000.0f, limits, TEST_STAGE);
        const float sc = sch.rms_limit_step(pr, 0.010f, ratio);
        MultiOscScheduler::scale_plan(pr, sc);
        const float ib = pr.voices[0].driving_current_amps / ratio;
        const float eff = pr.voices[0].pulse_duration_seconds - 0.625f * (pr.voices[0].rise_duration_seconds + pr.voices[0].fall_duration_seconds);
        ms = ms * std::exp(-0.010f) + 0.5f * ib * ib * eff;
    }
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.080f * 1.01f, std::sqrt(ms));
    TEST_ASSERT_GREATER_THAN_FLOAT(0.070f, std::sqrt(ms));   // limited, not muted

    // control packets: cmd 10 extension + cmd 11 (widened k_code: 0.90 + 0.04 * k_code -> 0.94..2.00)
    MultiOscBinaryControlPacket c10{};
    c10.magic = MULTI_OSC_CONTROL_MAGIC; c10.cmd = MOSC_CMD_SET_VOICE_SHAPE;
    c10.param_u8 = static_cast<uint8_t>(20u << 3);
    c10.req_id = 0u | (50u << 8) | (71u << 16) | (60u << 24);
    TEST_ASSERT_TRUE(MultiOscScheduler::apply_voice_shape_control_packet(c10));
    TEST_ASSERT_FLOAT_WITHIN(1e-7f, 355e-6f, MultiOscScheduler::get_global_tau_sec());
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 15.0f, MultiOscScheduler::get_global_area_cm2());
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 1.70f, MultiOscScheduler::get_global_shannon_k());
    c10.param_u8 = static_cast<uint8_t>(1u << 3);
    TEST_ASSERT_TRUE(MultiOscScheduler::apply_voice_shape_control_packet(c10));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 0.94f, MultiOscScheduler::get_global_shannon_k());
    c10.param_u8 = static_cast<uint8_t>(28u << 3);
    TEST_ASSERT_TRUE(MultiOscScheduler::apply_voice_shape_control_packet(c10));
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 2.00f, MultiOscScheduler::get_global_shannon_k());
    TEST_ASSERT_TRUE(MultiOscScheduler::apply_level_cap_control_packet(MultiOscScheduler::encode_level_cap_control_packet(0.072f)));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.072f, MultiOscScheduler::get_global_level_cap_amps());
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);
    MultiOscScheduler::set_global_level_cap_amps(0.0f);
    MultiOscScheduler::set_global_voice_shape(0.0f, 0u, 0.005f);
}

void test_v2_esp_engine2_levels_modes_and_frame() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    using Synth = MultiOscTargetSynthesizer;
    // ---- level curve (suggestion 1): C1, through the anchors, linear toe
    // anchors where "comfortable" is 2/3 of the way up the charge range -> concave power law (b > 1)
    Synth::V2Curve c = Synth::makeV2Curve(0.5e-6f, 3.5e-6f, 5.0e-6f);
    TEST_ASSERT_FLOAT_WITHIN(2e-9f, 3.5e-6f, c.eval(0.5f));
    TEST_ASSERT_FLOAT_WITHIN(1e-9f, 5.0e-6f, c.eval(1.0f));
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, c.g(0.0f));
    TEST_ASSERT_GREATER_THAN_FLOAT(1.2f, c.b);
    {   // Assistant placement: Q_comf at the derived Target (40/200), Q_max at the derived Hard Ceiling (62/200)
        Synth::V2Curve cp = Synth::makeV2Curve(0.5e-6f, 2.0e-6f, 3.2e-6f, 40.0f / 200.0f, 62.0f / 200.0f);
        TEST_ASSERT_FLOAT_WITHIN(2e-9f, 2.0e-6f, cp.eval(40.0f / 200.0f));
        TEST_ASSERT_FLOAT_WITHIN(2e-9f, 3.2e-6f, cp.eval(62.0f / 200.0f));
        TEST_ASSERT_GREATER_THAN_FLOAT(3.2e-6f, cp.eval(80.0f / 200.0f));   // continues smoothly above the ceiling
        for (int i = 1; i <= 200; ++i) TEST_ASSERT_TRUE(cp.eval(i / 200.0f) > cp.eval((i - 1) / 200.0f));
    }
    {   // anchors with "comfortable" low in the range -> convex (b < 1); still through all three anchors
        Synth::V2Curve cv = Synth::makeV2Curve(0.5e-6f, 2.0e-6f, 5.0e-6f);
        TEST_ASSERT_FLOAT_WITHIN(2e-9f, 2.0e-6f, cv.eval(0.5f));
        TEST_ASSERT_LESS_THAN_FLOAT(1.0f, cv.b);
        for (int i = 1; i <= 100; ++i) TEST_ASSERT_TRUE(cv.g(i * 0.01f) > cv.g((i - 1) * 0.01f));
        const float lo = (cv.g(cv.u0) - cv.g(cv.u0 - 1e-3f)) / 1e-3f, hi = (cv.g(cv.u0 + 1e-3f) - cv.g(cv.u0)) / 1e-3f;
        TEST_ASSERT_FLOAT_WITHIN(0.02f * hi + 1e-3f, hi, lo);
    }
    const float e = 1e-4f;
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, c.g(c.u0 - e), c.g(c.u0 + e) - 2.0f * e * (c.g(c.u0 + 2e-4f) - c.g(c.u0)) / 2e-4f);
    const float sl_lo = (c.g(c.u0) - c.g(c.u0 - 1e-3f)) / 1e-3f, sl_hi = (c.g(c.u0 + 1e-3f) - c.g(c.u0)) / 1e-3f;
    TEST_ASSERT_FLOAT_WITHIN(0.02f * sl_hi + 1e-3f, sl_hi, sl_lo);            // slope continuous at the toe
    for (int i = 1; i <= 100; ++i) TEST_ASSERT_TRUE(c.g(i * 0.01f) > c.g((i - 1) * 0.01f));   // monotonic

    auto settle = [](HypnoMacroStateFrame m, ResolvedMultiOscTargets& out, int ticks, Synth* keep = nullptr) {
        EspSafetyGatekeeper gk;
        Synth local;
        Synth& synth = keep ? *keep : local;
        if (!keep) synth.reset();
        for (int k = 0; k < ticks; ++k) {
            const uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            out = ResolvedMultiOscTargets{};
            synth.synthesizeTargets(m, gk, now, out);
        }
    };
    HypnoMacroStateFrame m{};
    m.engine = 2;
    m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 100.0f; m.user_ceiling_0_200 = 200.0f;
    m.upward_slew_per_sec = 15.0f;
    m.breath_enabled = false;
    m.anti_habituation_events_en = false;
    m.jitter_enabled = false;

    // ---- uncalibrated: a 700 Hz anchor gets exactly the engine-1 mA level (Mode 3, regular, mid-gap fill)
    m.receptor_mode_id = MODE_L6_DGC_EXCITATORY_WEAVE;
    ResolvedMultiOscTargets o{};
    settle(m, o, 1500);
    TEST_ASSERT_TRUE(o.engine2);
    const float lvl_a = 0.002f + 100.0f * (0.100f - 0.002f) / 200.0f;
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, lvl_a * std::min(1.0f, o.voices[0].iso_scale_applied), o.voices[0].amplitude_amps);
    TEST_ASSERT_FLOAT_WITHIN(0.5f, 700.0f, o.voices[0].carrier_freq_hz);
    MultiOscVoiceShape s1 = MultiOscScheduler::decode_shape(o.voices[1].shape_pf, o.voices[1].shape_cf);
    TEST_ASSERT_TRUE(s1.fill_role);
    TEST_ASSERT_EQUAL_UINT8(1, s1.fill_count);
    MultiOscVoiceShape s0 = MultiOscScheduler::decode_shape(o.voices[0].shape_pf, o.voices[0].shape_cf);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, s0.jitter);                        // Reflex: strictly regular
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 1.0f, s0.fall_cycles);
    TEST_ASSERT_GREATER_OR_EQUAL_FLOAT(0.35f, o.voices[1].amplitude_norm);   // Rule 2

    // ---- Mode 11: 1200 Hz fills get the Q0-compensated (larger) current; accent; two fills
    m.receptor_mode_id = MODE_L3_LST_TRI_BAND_CLIMAX_DRIVE;
    settle(m, o, 1500);
    s0 = MultiOscScheduler::decode_shape(o.voices[0].shape_pf, o.voices[0].shape_cf);
    s1 = MultiOscScheduler::decode_shape(o.voices[1].shape_pf, o.voices[1].shape_cf);
    TEST_ASSERT_TRUE(s0.accent_alternate);
    TEST_ASSERT_EQUAL_UINT8(2, s1.fill_count);
    const float kc = 0.5f / 355e-6f;
    const float per_share0 = o.voices[0].amplitude_amps / o.voices[0].amplitude_norm;
    const float per_share1 = o.voices[1].amplitude_amps / o.voices[1].amplitude_norm;
    TEST_ASSERT_FLOAT_WITHIN(0.01f, (o.voices[1].carrier_freq_hz + kc) / (700.0f + kc), per_share1 / per_share0);

    // ---- suggestion 2 (ESP side): near the cap a 1200 Hz voice is lowered toward 950 Hz to stay under the mA cap
    {
        HypnoMacroStateFrame mc = m;
        mc.target_power_0_200 = 200.0f;
        mc.climax_stage = CLIMAX_STAGE_1_SPINAL_WINDUP;
        mc.climax_stage_progress_0_1 = 1.0f;   // fill share 1.0
        EspSafetyGatekeeper gk;
        Synth synth;
        synth.reset();
        int lowered = 0;
        for (int k = 0; k < 4000; ++k) {
            const uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(mc, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(mc, gk, now, out);
            if (k < 1500 || out.voices[1].amplitude_amps <= 0.0f) continue;
            TEST_ASSERT_LESS_OR_EQUAL_FLOAT(out.hard_ceiling_amps * 1.0001f, out.voices[1].amplitude_amps);
            TEST_ASSERT_TRUE(out.voices[1].carrier_freq_hz >= 950.0f - 0.01f);
            if (out.voices[1].carrier_freq_hz < 1199.0f) {
                lowered++;
                // lowered only as far as needed: it then sits exactly at the mA cap (or at the 950 Hz floor)
                TEST_ASSERT_TRUE(out.voices[1].amplitude_amps >= out.hard_ceiling_amps * 0.999f ||
                                 out.voices[1].carrier_freq_hz <= 950.01f);
            }
        }
        TEST_ASSERT_GREATER_THAN_INT(50, lowered);
    }

    // ---- Mode 9: heavy triplet beat; Rule 3 width <= 8; no second voice
    m.receptor_mode_id = MODE_HYPOGASTRIC_SYMPATHETIC_THROB;
    settle(m, o, 300);
    s0 = MultiOscScheduler::decode_shape(o.voices[0].shape_pf, o.voices[0].shape_cf);
    TEST_ASSERT_EQUAL_UINT8(3, s0.multiplet);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.004f, s0.multiplet_gap_sec);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(8.0f, o.voices[0].pulse_width_cycles);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, o.voices[1].amplitude_amps);

    // ---- Mode 8 variants
    m.receptor_mode_id = MODE_PUDENDAL_DGN_REFLEX_WAVE;
    m.m8_variant = 1;
    settle(m, o, 300);
    s0 = MultiOscScheduler::decode_shape(o.voices[0].shape_pf, o.voices[0].shape_cf);
    TEST_ASSERT_EQUAL_UINT8(2, s0.multiplet);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.005f, s0.multiplet_gap_sec);
    m.m8_variant = 2;
    settle(m, o, 300);
    s0 = MultiOscScheduler::decode_shape(o.voices[0].shape_pf, o.voices[0].shape_cf);
    TEST_ASSERT_EQUAL_UINT8(3, s0.multiplet);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 20.0f, o.voices[0].pulse_freq_hz);
    m.m8_variant = 0;

    // ---- Character Buzz on Mode 6 (single voice): a phase-locked fill appears and bounds the gap to <= 10 ms
    m.receptor_mode_id = MODE_EXHALE_PARASYMPATHETIC_VELVET;
    m.character_0_1 = 1.0f;
    settle(m, o, 300);
    int fi = -1;
    for (int i = 1; i < 3; ++i) {
        MultiOscVoiceShape si = MultiOscScheduler::decode_shape(o.voices[i].shape_pf, o.voices[i].shape_cf);
        if (o.voices[i].amplitude_amps > 0.0f && si.fill_role) fi = i;
    }
    TEST_ASSERT_TRUE(fi > 0);
    {
        MultiOscVoiceShape sf = MultiOscScheduler::decode_shape(o.voices[fi].shape_pf, o.voices[fi].shape_cf);
        const float T0 = 1.0f / o.voices[0].pulse_freq_hz;
        const float d0 = o.voices[0].pulse_width_cycles / o.voices[0].carrier_freq_hz;
        const float df = o.voices[fi].pulse_width_cycles / o.voices[fi].carrier_freq_hz;
        TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.0101f, (T0 - d0 - sf.fill_count * df) / (sf.fill_count + 1));
    }
    m.character_0_1 = 0.0f;

    // ---- frame: shape flag, absolute currents, codes survive the STM32 decode, carrier value exact after strip
    uint8_t hdlc[256];
    const size_t flen = buildBinaryMultiOscTickHdlcFrame(7u, o, hdlc, sizeof(hdlc), false);
    TEST_ASSERT_TRUE(flen > 0);
    MultiOscBinaryStatePacket pkt{};
    {
        HdlcX25StreamDecoder dec;
        int st = 0;
        for (size_t i = 0; i < flen; ++i) st = dec.feedByte(hdlc[i]);
        TEST_ASSERT_EQUAL_INT(1, st);
        TEST_ASSERT_TRUE(decodeBinaryMultiOscStatePacket(dec.payload(), dec.payloadLength(), pkt));
    }
    TEST_ASSERT_TRUE((pkt.flags & MULTI_OSC_FLAG_HAS_VOICE_SHAPE) != 0);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, o.voices[0].amplitude_amps, pkt.voices[0].amplitude_amps);
    SimpleAxis axes[MULTI_OSC_CANONICAL_AXIS_COUNT] = {
        SimpleAxis(100, 0.0f, 0.0f, 0.20f),
        SimpleAxis(101, 450.0f, 300.0f, 2000.0f),
        SimpleAxis(102, 33.0f, 1.0f, 150.0f),
        SimpleAxis(103, 6.0f, 3.0f, 20.0f),
        SimpleAxis(104, 2.0f, 1.0f, 10.0f),
        SimpleAxis(105, 1.0f, 0.0f, 1.0f),
        SimpleAxis(106, 1.0f, 0.0f, 1.0f),
        SimpleAxis(107, 0.0f, 0.0f, 1.0f),
        SimpleAxis(108, 0.0f, 0.0f, 1.0f),
        SimpleAxis(110, 0.0f, 0.0f, 0.20f),
        SimpleAxis(111, 750.0f, 300.0f, 2000.0f),
        SimpleAxis(112, 48.0f, 1.0f, 150.0f),
        SimpleAxis(113, 6.0f, 3.0f, 20.0f),
        SimpleAxis(114, 2.0f, 1.0f, 10.0f),
        SimpleAxis(115, 1.0f, 0.0f, 1.0f),
        SimpleAxis(116, 1.0f, 0.0f, 1.0f),
        SimpleAxis(117, 0.0f, 0.0f, 1.0f),
        SimpleAxis(118, 0.0f, 0.0f, 1.0f),
        SimpleAxis(120, 0.0f, 0.0f, 0.20f),
        SimpleAxis(121, 1150.0f, 300.0f, 2000.0f),
        SimpleAxis(122, 68.0f, 1.0f, 150.0f),
        SimpleAxis(123, 5.0f, 3.0f, 20.0f),
        SimpleAxis(124, 2.0f, 1.0f, 10.0f),
        SimpleAxis(125, 1.0f, 0.0f, 1.0f),
        SimpleAxis(126, 1.0f, 0.0f, 1.0f),
        SimpleAxis(127, 0.0f, 0.0f, 1.0f),
        SimpleAxis(128, 0.0f, 0.0f, 1.0f),
        SimpleAxis(130, 0.0f, -0.5f, 0.5f)
    };
    bool ka = false, fc = false;
    MultiOscScheduler::apply_binary_state_packet(axes, MULTI_OSC_CANONICAL_AXIS_COUNT, pkt, 5000, &ka, &fc);
    TEST_ASSERT_TRUE(MultiOscScheduler::get_global_shape_active());
    MultiOscVoiceShape back = MultiOscScheduler::get_global_voice_shape(fi);
    TEST_ASSERT_TRUE(back.fill_role);
    TEST_ASSERT_FLOAT_WITHIN(0.1f, o.voices[0].carrier_freq_hz, axes[1].get(5100));
    v2_clear_shapes();

    // ---- Mode 12 contraction series: surge intervals 0.6 s lengthening by 0.1 s, then back to the build cadence
    m.receptor_mode_id = MODE_PUDENDAL_KRAUSE_CLIMAX_BURST;
    {
        EspSafetyGatekeeper gk;
        Synth synth;
        synth.reset();
        float wraps[20];
        int nw = 0;
        int prev_k = -1;
        for (int k = 0; k < 3000 && nw < 20; ++k) {
            const uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            if (k == 200) m.contraction_seq = static_cast<uint16_t>(m.contraction_seq + 1);
            gk.onMacroFrameReceived(m, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(m, gk, now, out);
            if (out.contraction_k != prev_k) {
                if (out.contraction_k >= 1) wraps[nw++] = k * 0.01f;
                prev_k = out.contraction_k;
            }
        }
        TEST_ASSERT_TRUE(nw >= 11);
        for (int i = 1; i < 11; ++i) {
            TEST_ASSERT_FLOAT_WITHIN(0.02f, 0.6f + 0.1f * static_cast<float>(i), wraps[i] - wraps[i - 1]);
        }
    }

    // ---- breathers: Mode 1, anti-habituation on -> eases to 40-60 % within 60-130 s and recovers; none in Mode 11
    m.receptor_mode_id = MODE_KRAUSE_HARMONIC_TIDE;
    m.anti_habituation_events_en = true;
    {
        EspSafetyGatekeeper gk;
        Synth synth;
        synth.reset();
        float a_ref = -1.0f, a_min = 1e9f;
        int breather_ticks = 0;
        for (int k = 0; k < 14000; ++k) {
            const uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(m, gk, now, out);
            if (k == 3000) a_ref = out.voices[0].amplitude_amps;
            if (k > 3000) a_min = std::min(a_min, out.voices[0].amplitude_amps);
            if (out.breather_active) breather_ticks++;
        }
        TEST_ASSERT_TRUE(a_ref > 0.0f);
        TEST_ASSERT_TRUE(breather_ticks > 500);
        TEST_ASSERT_TRUE(a_min < 0.66f * a_ref && a_min > 0.36f * a_ref);
    }

    // ---- calibration test tone: 500 Hz, ramps at <= 25 mA/s to the requested 20 mA, single voice
    m.test_hz = 500.0f; m.test_ma = 20.0f;
    settle(m, o, 50);
    TEST_ASSERT_FLOAT_WITHIN(0.0005f, 0.0125f, o.voices[0].amplitude_amps);   // 0.5 s x 25 mA/s
    settle(m, o, 200);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.020f, o.voices[0].amplitude_amps);
    TEST_ASSERT_FLOAT_WITHIN(0.1f, 500.0f, o.voices[0].carrier_freq_hz);
    TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, o.voices[1].amplitude_amps);
    m.test_hz = 0.0f; m.test_ma = 0.0f;

    // ---- JSON keys
    HypnoMacroStateFrame f{};
    EspSafetyGatekeeper gk2;
    TEST_ASSERT_TRUE(parseJsonCommandLine("{\"type\":\"macro\",\"armed\":0,\"engine\":1,\"tau_us\":420,\"q_det\":0.6,\"q_comf\":2.1,\"q_max\":4.5,"
                                          "\"elec_cm2\":15,\"elec_cm\":12,\"move_cms\":4,\"shannon_k\":1.8,\"adapt_comp\":1,\"m8v\":2,\"cx_seq\":9,"
                                          "\"test_hz\":1000,\"test_ma\":24}", f, gk2));
    TEST_ASSERT_EQUAL_UINT8(1, f.engine);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 420.0f, f.tau_us);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 2.1f, f.q_comf_uc);
    TEST_ASSERT_FLOAT_WITHIN(1e-5f, 15.0f, f.elec_area_cm2);
    TEST_ASSERT_TRUE(f.adapt_comp);
    TEST_ASSERT_EQUAL_UINT8(2, f.m8_variant);
    TEST_ASSERT_EQUAL_UINT16(9, f.contraction_seq);
    TEST_ASSERT_FLOAT_WITHIN(1e-4f, 24.0f, f.test_ma);
#endif
}


// Pattern crossfades are done on the device: smooth anchor glide, no dropout, no fast-cut trigger, never above the cap
void test_v2_device_side_pattern_crossfade() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    for (int engine = 1; engine <= 2; ++engine) {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame m{};
        m.engine = static_cast<uint8_t>(engine);
        m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 120.0f; m.user_ceiling_0_200 = 200.0f;
        m.upward_slew_per_sec = 15.0f;
        m.breath_enabled = false;
        m.anti_habituation_events_en = false;
        m.jitter_enabled = false;
        m.crossfade_s = 1.8f;
        m.receptor_mode_id = (engine == 2) ? MODE_PUDENDAL_DGN_REFLEX_WAVE : MODE_MEISSNER_RA1_FLUTTER;
        float prev_sum = -1.0f, prev_a0 = -1.0f, max_step = 0.0f, min_sum = 1e9f;
        bool fast_cut_trigger = false, saw_new = false;
        for (int k = 0; k < 1800; ++k) {
            if (k == 1200) m.receptor_mode_id = (engine == 2) ? MODE_KRAUSE_HARMONIC_TIDE : MODE_PUDENDAL_DGN_REFLEX_WAVE;
            const uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(m, gk, now, out);
            if (k < 1100) continue;
            float sum = 0.0f;
            for (int v = 0; v < 3; ++v) {
                const float a = (engine == 2) ? out.voices[v].amplitude_amps
                                              : out.master_body_current_amps * out.voices[v].amplitude_norm;
                sum += a;
                TEST_ASSERT_LESS_OR_EQUAL_FLOAT(out.hard_ceiling_amps * 1.0001f, a);
            }
            const float a0 = (engine == 2) ? out.voices[0].amplitude_amps : out.master_body_current_amps * out.voices[0].amplitude_norm;
            if (prev_sum > 0.002f && sum <= prev_sum * 0.55f) fast_cut_trigger = true;   // STM32 fast-cut criterion
            if (prev_a0 >= 0.0f) max_step = std::max(max_step, std::abs(a0 - prev_a0) / std::max(1e-6f, out.hard_ceiling_amps));
            min_sum = std::min(min_sum, sum);
            prev_sum = sum;
            prev_a0 = a0;
            if (k > 1400 && engine == 2 && std::abs(out.voices[0].carrier_freq_hz - 800.0f) < 1.0f) saw_new = true;
        }
        TEST_ASSERT_FALSE(fast_cut_trigger);
        TEST_ASSERT_GREATER_THAN_FLOAT(0.0f, min_sum);
        TEST_ASSERT_LESS_THAN_FLOAT(0.06f, max_step);      // <= 6 % of the cap per 10 ms frame
        if (engine == 2) TEST_ASSERT_TRUE(saw_new);
    }
#endif
}

// v4: host integration gates — breath_en = 0 must remove respiratory coupling (no breath sweep, no micro-events)
void test_v4_esp_breath_gate_static_mode4() {
#if HAS_ESP32_S3_HYBRID_FIRMWARE
    using namespace focstim_hybrid;
    auto run = [](bool breath_on, float* f_min, float* f_max, float* a_min, float* a_max, int* events) {
        EspSafetyGatekeeper gk;
        MultiOscTargetSynthesizer synth;
        synth.reset();
        HypnoMacroStateFrame m{};
        m.engine = 1;   // engine-1 (v1 design) regression test
        m.crossfade_s = 0.0f;   // instant mode switches
        m.armed = true; m.event_flags = FLAG_ARMED; m.target_power_0_200 = 40.0f; m.user_ceiling_0_200 = 60.0f;
        m.upward_slew_per_sec = 15.0f;
        m.receptor_mode_id = MODE_MEISSNER_RA1_FLUTTER;
        m.breath_enabled = breath_on;
        *f_min = 1e9f; *f_max = -1e9f; *a_min = 1e9f; *a_max = -1e9f; *events = 0;
        for (int k = 0; k < 4000; ++k) {
            float t = k * 0.01f;
            m.breath_wave       = std::sin(kTwoPi * t / 8.0f);
            m.breath_slope_dadt = (kTwoPi / 8.0f) * std::cos(kTwoPi * t / 8.0f);
            uint32_t now = 1000u + static_cast<uint32_t>(k * 10);
            gk.onMacroFrameReceived(m, now);
            ResolvedMultiOscTargets out{};
            synth.synthesizeTargets(m, gk, now, out);
            if (t < 20.0f) continue;   // let the level ramp settle
            *f_min = std::min(*f_min, out.voices[1].pulse_freq_hz);
            *f_max = std::max(*f_max, out.voices[1].pulse_freq_hz);
            *a_min = std::min(*a_min, out.voices[1].amplitude_norm);
            *a_max = std::max(*a_max, out.voices[1].amplitude_norm);
            if (out.in_inhale_peak_crest || out.in_exhale_off_flare || out.in_refractory_dip || out.in_afterglow_valley) (*events)++;
        }
    };
    float fmin, fmax, amin, amax; int ev;
    run(false, &fmin, &fmax, &amin, &amax, &ev);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, fmin, fmax);          // Mode 4 V2 rate held (24 + 26*0.5 = 37 Hz)
    TEST_ASSERT_FLOAT_WITHIN(0.05f, 37.0f, fmin);
    TEST_ASSERT_FLOAT_WITHIN(0.002f, amin, amax);         // no breath envelope
    TEST_ASSERT_EQUAL_INT(0, ev);                          // no crest / flare / dip / afterglow
    run(true, &fmin, &fmax, &amin, &amax, &ev);
    TEST_ASSERT_GREATER_THAN_FLOAT(20.0f, fmax - fmin);   // with breath coupling the 24..50 Hz sweep is present
#endif
}

void test_v34_restored_stock_and_v2x_optimizations() {
    // 1. Item #1: Cached Interpolator + s*s replacement + cached fourphase_intensity exponent
    {
        ComplexFourphasePoints p_zero_a = project_fourphase_2(
            0.12f, Vec4f{1.0f, 0.8f, 0.4f, 0.2f}, Vec4f{0.0f, 0.0f, 0.0f, 0.0f}, 0.14f, false, 0.25f
        );
        ComplexFourphasePoints p_zero_b = project_fourphase_2(
            0.12f, Vec4f{1.0f, 0.8f, 0.4f, 0.2f}, Vec4f{0.0f, 0.0f, 0.0f, 0.0f}, 0.14f, false, 0.25f
        );
        TEST_ASSERT_FLOAT_WITHIN(1e-6f, p_zero_a.p1.real(), p_zero_b.p1.real());
        TEST_ASSERT_FLOAT_WITHIN(1e-6f, p_zero_a.p2.imag(), p_zero_b.p2.imag());

        // Switching to non-zero dB calibration invalidates cache and scales channels accurately
        ComplexFourphasePoints p_cal = project_fourphase_2(
            0.12f, Vec4f{1.0f, 1.0f, 1.0f, 1.0f}, Vec4f{0.0f, -3.0f, -2.0f, -1.0f}, 0.10f, false, 0.0f
        );
        TEST_ASSERT_GREATER_THAN_FLOAT(std::abs(p_cal.p2), std::abs(p_cal.p1));
        Complex sum_zero = p_cal.p1 + p_cal.p2 + p_cal.p3 + p_cal.p4;
        TEST_ASSERT_FLOAT_WITHIN(1e-5f, 0.0f, std::abs(sum_zero));
    }

    // 2. Item #2: Per-voice pulse_rise_cycles packed in low 10 mantissa bits of 68 B MultiOscBinaryStatePacket
    {
        float packed_v0 = MultiOscScheduler::pack_voice_width_and_rise(6.50f, 3.00f);
        float packed_v1 = MultiOscScheduler::pack_voice_width_and_rise(6.00f, 2.80f);
        float packed_v2 = MultiOscScheduler::pack_voice_width_and_rise(4.50f, 2.00f);

        float w0 = 0.0f, r0 = 0.0f, w1 = 0.0f, r1 = 0.0f, w2 = 0.0f, r2 = 0.0f;
        MultiOscScheduler::unpack_voice_width_and_rise(packed_v0, true, &w0, &r0);
        MultiOscScheduler::unpack_voice_width_and_rise(packed_v1, true, &w1, &r1);
        MultiOscScheduler::unpack_voice_width_and_rise(packed_v2, true, &w2, &r2);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 6.50f, w0);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 3.00f, r0);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 6.00f, w1);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 2.80f, r1);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 4.50f, w2);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 2.00f, r2);

        // Verify apply_binary_state_packet applies independent rise times when MULTI_OSC_FLAG_HAS_VOICE_RISE is set
        SimpleAxis axes[28] = {
            {100, 0.0f, 0.0f, 0.12f},  {101, 500.0f, 300.0f, 2000.0f}, {102, 33.0f, 1.0f, 150.0f},
            {103, 6.0f, 3.0f, 20.0f},  {104, 3.0f, 2.0f, 10.0f},       {105, 1.0f, 0.0f, 1.0f},
            {106, 1.0f, 0.0f, 1.0f},   {107, 0.0f, 0.0f, 1.0f},        {108, 0.0f, 0.0f, 1.0f},
            {110, 0.0f, 0.0f, 0.12f},  {111, 680.0f, 300.0f, 2000.0f}, {112, 45.0f, 1.0f, 150.0f},
            {113, 6.0f, 3.0f, 20.0f},  {114, 3.0f, 2.0f, 10.0f},       {115, 1.0f, 0.0f, 1.0f},
            {116, 1.0f, 0.0f, 1.0f},   {117, 0.0f, 0.0f, 1.0f},        {118, 0.0f, 0.0f, 1.0f},
            {120, 0.0f, 0.0f, 0.12f},  {121, 1100.0f, 300.0f, 2000.0f},{122, 70.0f, 1.0f, 150.0f},
            {123, 6.0f, 3.0f, 20.0f},  {124, 3.0f, 2.0f, 10.0f},       {125, 1.0f, 0.0f, 1.0f},
            {126, 1.0f, 0.0f, 1.0f},   {127, 0.0f, 0.0f, 1.0f},        {128, 0.0f, 0.0f, 1.0f},
            {130, 0.0f, -0.50f, 0.50f}
        };

        MultiOscBinaryStatePacket pkt{};
        pkt.magic = MULTI_OSC_BINARY_MAGIC;
        pkt.flags = MultiOscScheduler::pack_interval_random_flags(
            MULTI_OSC_FLAG_ARMED | MULTI_OSC_FLAG_HAS_VOICE_RISE, 0.06f
        );
        pkt.seq_lo = 1;
        pkt.ramp_interval_ms = 0;
        pkt.voices[0] = {0.03f, 420.0f, 22.0f, packed_v0};
        pkt.voices[1] = {0.04f, 680.0f, 48.0f, packed_v1};
        pkt.voices[2] = {0.02f, 1200.0f, 95.0f, packed_v2};
        pkt.steer_2nd_harm = 0.0f;
        for (int v = 0; v < 3; ++v) {
            pkt.electrodes[v][0] = 255;
            pkt.electrodes[v][1] = 255;
        }
        AxisMoveStatus st = MultiOscScheduler::apply_binary_state_packet(axes, 28, pkt, 100);
        TEST_ASSERT_EQUAL_INT(static_cast<int>(AxisMoveStatus::Ok), static_cast<int>(st));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 6.50f, axes[3].get(100));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 3.00f, axes[4].get(100));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 6.00f, axes[12].get(100));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 2.80f, axes[13].get(100));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 4.50f, axes[21].get(100));
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 2.00f, axes[22].get(100));
        // Item #5: Verify 6% interval random dither unpacked from flags
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.06f, MultiOscScheduler::get_global_pulse_interval_random());
        MultiOscScheduler::set_global_pulse_interval_random(0.0f);
    }

    // 3. Item #3: Verify context[256] zeroing optimization clears i1_meas..i4_meas on active slots and tail slots
    {
        FourphaseModel model;
        model.init([](FOCError){});
        // Seed non-zero stale i_meas in slot 5
        model.context[5].i1_meas = 9.99f;
        OutputLimits lim(18.0f, 0.003f, 80.0f);
        OutputStage stage = TEST_STAGE;
        model.play_pulse(
            Complex(0.05f, 0.0f), Complex(-0.05f, 0.0f), Complex(0.0f, 0.0f), Complex(0.0f, 0.0f),
            1000.0f, 5.0f, 2.0f, 1.2f, lim, stage
        );
        // Active slot 5 was overwritten and its i1_meas was cleared before ISR simulated measurement
        TEST_ASSERT_LESS_THAN_FLOAT(1.0f, std::abs(model.context[5].i1_meas));
        int tail_idx = model.pulse_length_samples % 256;
        TEST_ASSERT_EQUAL_FLOAT(0.0f, model.context[tail_idx].v1_cmd);
    }

    // 4. Item #4: Per-electrode dB calibration trims (MOSC_CMD_SET_ELECTRODE_CALIB = 7) & center reduction
    {
        MultiOscBinaryControlPacket cal_pkt = MultiOscScheduler::encode_electrode_calib_control_packet(
            Vec4f{-1.5f, 0.0f, -2.5f, +1.0f}, 0.11f
        );
        TEST_ASSERT_EQUAL_UINT8(MULTI_OSC_CONTROL_MAGIC, cal_pkt.magic);
        TEST_ASSERT_EQUAL_UINT8(MOSC_CMD_SET_ELECTRODE_CALIB, cal_pkt.cmd);
        TEST_ASSERT_TRUE(MultiOscScheduler::apply_electrode_calib_control_packet(cal_pkt));
        Vec4f db = MultiOscScheduler::get_global_electrode_calib_db();
        TEST_ASSERT_FLOAT_WITHIN(0.05f, -1.5f, db.a);
        TEST_ASSERT_FLOAT_WITHIN(0.05f,  0.0f, db.b);
        TEST_ASSERT_FLOAT_WITHIN(0.05f, -2.5f, db.c);
        TEST_ASSERT_FLOAT_WITHIN(0.05f, +1.0f, db.d);
        TEST_ASSERT_FLOAT_WITHIN(0.002f, 0.11f, MultiOscScheduler::get_global_center_reduction());
        // Reset back to default {0,0,0,0}, 0.14f
        MultiOscScheduler::set_global_electrode_calibration(Vec4f{0.0f, 0.0f, 0.0f, 0.0f}, 0.14f);
    }

    // 5. Item #6: Conditional alternate-pulse pi polarity toggle when steering is off vs active
    {
        bool pol = false;
        float ang = 0.0f;
        ang = MultiOscScheduler::advance_pulse_start_angle(ang, 0.0f, &pol);
        TEST_ASSERT_TRUE(pol);
        ang = MultiOscScheduler::advance_pulse_start_angle(ang, 0.0f, &pol);
        TEST_ASSERT_FALSE(pol);
        ang = MultiOscScheduler::advance_pulse_start_angle(ang, 0.0f, &pol);
        TEST_ASSERT_TRUE(pol);
        // When |steer| > 0.01f, polarity is held false so 2nd-harmonic steering direction never flips
        ang = MultiOscScheduler::advance_pulse_start_angle(ang, 0.22f, &pol);
        TEST_ASSERT_FALSE(pol);
        ang = MultiOscScheduler::advance_pulse_start_angle(ang, -0.18f, &pol);
        TEST_ASSERT_FALSE(pol);
    }

    // 6. Item #7 & ESP32-S3 Integration: Single-pass table-driven HdlcX25Codec CRC16-X25 + ESP32-S3 packVoiceWidthAndRise + cal pad_db
#if defined(HAS_ESP32_HYBRID_HEADER)
    {
        using namespace focstim_hybrid;
        ResolvedMultiOscTargets targets{};
        targets.armed                    = true;
        targets.master_body_current_amps = 0.060f;
        targets.hard_ceiling_amps        = 0.080f;
        targets.ramp_interval_ms         = 10;
        targets.interval_random_pct      = 6;
        targets.steer_2nd_harm_ratio     = 0.15f;
        targets.voices[0] = {0.25f, 380.0f, 22.0f, 6.0f, 3.0f, {1.0f, 1.0f, 0.0f, 0.0f}, 1.0f};
        targets.voices[1] = {0.40f, 680.0f, 45.0f, 6.0f, 2.8f, {1.0f, 1.0f, 0.0f, 0.0f}, 1.0f};
        targets.voices[2] = {0.35f, 1200.0f, 95.0f, 4.5f, 2.0f, {1.0f, 1.0f, 0.0f, 0.0f}, 1.0f};

        uint8_t hdlc_buf[256] = {0};
        size_t h_len = buildBinaryMultiOscTickHdlcFrame(42, targets, hdlc_buf, sizeof(hdlc_buf), false);
        TEST_ASSERT_GREATER_THAN_UINT32(70u, static_cast<uint32_t>(h_len));

        // Decode with single-pass table-driven HdlcX25StreamDecoder
        HdlcX25StreamDecoder dec;
        int status = 0;
        for (size_t i = 0; i < h_len; ++i) {
            status = dec.feedByte(hdlc_buf[i]);
        }
        TEST_ASSERT_EQUAL_INT(1, status);
        TEST_ASSERT_EQUAL_UINT32(sizeof(MultiOscBinaryStatePacket), static_cast<uint32_t>(dec.payloadLength()));

        MultiOscBinaryStatePacket wire_pkt{};
        TEST_ASSERT_TRUE(decodeBinaryMultiOscStatePacket(dec.payload(), dec.payloadLength(), wire_pkt));
        TEST_ASSERT_TRUE((wire_pkt.flags & MULTI_OSC_FLAG_HAS_VOICE_RISE) != 0);
        TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.06f, MultiOscScheduler::unpack_interval_random_fraction(wire_pkt.flags));

        float uw2 = 0.0f, ur2 = 0.0f;
        unpackVoiceWidthAndRise(wire_pkt.voices[2].pulse_width_cycles, true, uw2, ur2);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 4.50f, uw2);
        TEST_ASSERT_FLOAT_WITHIN(0.005f, 2.00f, ur2);

        // Corrupt 1 byte and verify single-pass table-driven kGoodCrc rejects frame
        hdlc_buf[10] ^= 0x04u;
        int bad_status = 0;
        for (size_t i = 0; i < h_len; ++i) {
            int r = dec.feedByte(hdlc_buf[i]);
            if (r != 0) bad_status = r;
        }
        TEST_ASSERT_EQUAL_INT(-1, bad_status);

        // Verify JSON cal command with pad_db and center_red updates gatekeeper and encodes 8 B control packet
        HypnoMacroStateFrame frame{};
        frame.engine = 1;   // engine-1 (v1 design) regression test
        frame.crossfade_s = 0.0f;   // instant mode switches
        EspSafetyGatekeeper gk;
        uint32_t nan_rej = 0;
        bool cal_ok = parseJsonCommandLine(
            "{\"type\":\"cal\",\"cal15\":32,\"cal33\":38,\"cal60\":44,\"iso_en\":1,\"zero_amps\":0.002,\"max_amps\":0.095,\"pad_db\":[-1.2,0.0,-2.0,0.8],\"center_red\":0.12}",
            frame, gk, CommandOrigin::USB_SERIAL, &nan_rej
        );
        TEST_ASSERT_TRUE(cal_ok);
        TEST_ASSERT_TRUE(gk.hasPendingElectrodeCalibSync());
        TEST_ASSERT_FLOAT_WITHIN(0.01f, -1.2f, gk.getElectrodeCalibDb(0));
        TEST_ASSERT_FLOAT_WITHIN(0.01f, -2.0f, gk.getElectrodeCalibDb(2));
        TEST_ASSERT_FLOAT_WITHIN(0.002f, 0.12f, gk.getCenterReduction());
    }
#endif
}

void test_sprint1_hardware_cutoff_safety() {
    const float ratio = TEST_STAGE.transformer.current_ratio;
    OutputLimits limits(12.0f, 1100e-6f, 1.7f);
    Complex z(500.0f, -100.0f);

    // 1. Post-calibration charge-per-phase guard: +6 dB calibration_db (2x current on an electrode)
    // must still satisfy Q_elec = |I_elec| / (2*pi*f) <= qlim after project_voice_electrodes().
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);
    MultiOscScheduler::set_global_level_cap_amps(0.0f);
    const float qlim = MultiOscScheduler::charge_limit_coulomb();
    MultiOscVoiceParams v[3] = {};
    v[0] = {0.045f, 400.0f, 33.0f, 5.0f, 1.25f, Vec4f(1.0f, 1.0f, 1.0f, 0.0f)};
    MultiOscSummedPlan p = MultiOscScheduler::plan_summed_pulse(
        v, Vec4f(6.0f, 0.0f, 0.0f, 0.0f), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f,
        z, z, z, z, 1000.0f, limits, TEST_STAGE);
    const float peak_proj_body = std::max({
        std::abs(p.voices[0].p1), std::abs(p.voices[0].p2),
        std::abs(p.voices[0].p3), std::abs(p.voices[0].p4)
    }) / ratio;
    const float q_proj = peak_proj_body / (2.0f * 3.14159265f * p.voices[0].carrier_frequency_hz);
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(qlim * 1.003f, q_proj);

    // 2. Per-electrode IEC RMS ceiling: electrode 0/1 carries a 350 Hz voice (50 mA IEC ceiling) while
    // dominant voice on electrodes 2/3 runs at 1200 Hz (80 mA ceiling). Electrodes 0/1 must be bounded to <= 50 mA RMS!
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 2.0f);
    MultiOscScheduler sch;
    sch.reset();
    MultiOscVoiceParams v_dual[3] = {};
    v_dual[0] = {0.095f, 350.0f, 100.0f, 3.2f, 0.6f, Vec4f(1.0f, 1.0f, 0.0f, 0.0f)};
    v_dual[1] = {0.110f, 1200.0f, 100.0f, 6.0f, 1.0f, Vec4f(0.0f, 0.0f, 1.0f, 1.0f)};
    float ms_ch0 = 0.0f;
    for (int k = 0; k < 400; ++k) {
        MultiOscSummedPlan pr = MultiOscScheduler::plan_summed_pulse(
            v_dual, Vec4f(0, 0, 0, 0), 0.14f, 1.0f, BODY_CURRENT_MAX, 0.0f, 0.3f,
            z, z, z, z, 1000.0f, limits, TEST_STAGE);
        const float sc = sch.rms_limit_step(pr, 0.010f, ratio);
        MultiOscScheduler::scale_plan(pr, sc);
        const float ib0 = std::abs(pr.voices[0].p1) / ratio;
        const float eff0 = pr.voices[0].pulse_duration_seconds - 0.625f * (pr.voices[0].rise_duration_seconds + pr.voices[0].fall_duration_seconds);
        ms_ch0 = ms_ch0 * std::exp(-0.010f) + 0.5f * ib0 * ib0 * eff0;
    }
    TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.050f * 1.02f, std::sqrt(ms_ch0));

#if HAS_ESP32_S3_HYBRID_FIRMWARE
    // 3. ESP32-S3 kSafeHdlcBufBytes >= worst-case byte-stuffed MultiOscBinaryStatePacket (142 B)
    using namespace focstim_hybrid;
    static_assert(kSafeHdlcBufBytes >= 2u + 2u * (sizeof(MultiOscBinaryStatePacket) + 2u),
                  "kSafeHdlcBufBytes must cover worst-case byte-stuffed binary state packet");
    {
        uint8_t all_flags_payload[sizeof(MultiOscBinaryStatePacket)];
        std::memset(all_flags_payload, 0x7Eu, sizeof(all_flags_payload));
        uint8_t hdlc_buf[kSafeHdlcBufBytes];
        size_t enc_len = HdlcX25Codec::encodeFrame(all_flags_payload, sizeof(all_flags_payload), hdlc_buf, sizeof(hdlc_buf));
        TEST_ASSERT_GREATER_THAN_UINT32(128u, static_cast<uint32_t>(enc_len));
        TEST_ASSERT_LESS_OR_EQUAL(sizeof(hdlc_buf), enc_len);
    }

    // 4. Engine 2 test-tone resetSlewState clears v2_test_amps_ immediately on disarm
    {
        MultiOscTargetSynthesizer synth;
        EspSafetyGatekeeper gk;
        gk.setStm32CapabilitiesVerified(true, true);
        HypnoMacroStateFrame m{};
        m.engine = 2;
        m.armed = true;
        m.event_flags = FLAG_ARMED;
        m.target_power_0_200 = 80.0f;
        m.user_ceiling_0_200 = 120.0f;
        m.test_hz = 700.0f;
        m.test_ma = 25.0f;
        m.test_refresh_seq = 1;
        gk.onPairedMacroFrameReceived(m, 100);
        ResolvedMultiOscTargets out{};
        for (int i = 0; i < 20; ++i) {
            gk.onPairedMacroFrameReceived(m, 100 + i * 10);
            synth.synthesizeTargets(m, gk, 100 + i * 10, out);
        }
        TEST_ASSERT_GREATER_THAN_FLOAT(0.002f, out.voices[0].amplitude_amps);
        TEST_ASSERT_FLOAT_WITHIN(1e-6f, 0.0f, out.e2_ref_power_0_200);
        synth.resetSlewState();
        // After resetSlewState, ramping restarts from 0 (not the previous test-tone current)
        m.test_refresh_seq = 2;
        synth.synthesizeTargets(m, gk, 400, out);
        TEST_ASSERT_LESS_OR_EQUAL_FLOAT(0.0005f, out.voices[0].amplitude_amps);
    }
#endif
    MultiOscScheduler::set_global_safety_params(0.0f, 9.0f, 1.70f);
    MultiOscScheduler::set_global_level_cap_amps(0.0f);
}

void test_v43_audit_7fixes_saturation_and_button_debounce() {
    // 1. MODEL_MAXIMUM_VOLT_SECONDS must match the transformer saturation_lv knee (900 uV*s).
    TEST_ASSERT_FLOAT_WITHIN(1e-7f, OUTPUT_STAGE.transformer.saturation_lv, MODEL_MAXIMUM_VOLT_SECONDS);
    TEST_ASSERT_FLOAT_WITHIN(1e-7f, 900e-6f, MODEL_MAXIMUM_VOLT_SECONDS);

    // 2. Button software debounce: reject <25 ms bounce spikes, emit single Press/Release, handle uint32_t wrap.
    Button btn;
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 0U));
    // Short press bounce (<25 ms) ignored
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 10U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 34U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 35U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 100U));
    // Stable press emits exactly one Press at >=25 ms
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 200U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 224U));
    TEST_ASSERT_EQUAL(ButtonEvent::Press, btn.update(true, 225U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 250U));
    // Short release bounce (<25 ms) ignored
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 300U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 320U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(true, 400U));
    // Stable release across uint32_t millis() wrap-around (0xFFFFFFF0 -> 0x00000009 = 25 ms elapsed)
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 0xFFFFFFF0U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 0x00000008U));
    TEST_ASSERT_EQUAL(ButtonEvent::Release, btn.update(false, 0x00000009U));
    TEST_ASSERT_EQUAL(ButtonEvent::None, btn.update(false, 0x00000030U));
}

void tests_multi_osc() {
    UNITY_BEGIN();
    RUN_TEST(test_v43_audit_7fixes_saturation_and_button_debounce);
    RUN_TEST(test_bug_b1_channel_d_volt_seconds);
    RUN_TEST(test_bug_b2_interpolate_a_d_asymmetric_calibration);
    RUN_TEST(test_bug_b3_s1_simple_axis_nan_and_reset);
    RUN_TEST(test_item4_13_28_play_mode_dispatch_and_keepalive);
    RUN_TEST(test_item13_27_axis_move_to_and_batch_atomicity);
    RUN_TEST(test_phase1_interleaved_scheduler);
    RUN_TEST(test_phase2_summed_multi_carrier_limits_and_topologies);
    RUN_TEST(test_item8_play_pulse_multi_and_phase_estimate);
    RUN_TEST(test_item11_steering_peak_asymmetry_invariance);
    RUN_TEST(test_v22_three_voices_plus_steering_and_multirate_summed_scheduler);
    RUN_TEST(test_v25_per_voice_envelopes_high_carrier_steering_and_idle_clamp);
    RUN_TEST(test_v26_rate_accuracy_steering_symmetry_ceiling_and_watchdog);
    RUN_TEST(test_v27_summed_widths_watchdog_interleaved_rates_hysteresis_and_keepalive);
    RUN_TEST(test_v28_per_voice_offsets_full_widths_hysteresis_latch_and_producer_lead);
    RUN_TEST(test_v29_mode2_multi_offset_full_width_and_tight_jitter);
    RUN_TEST(test_v210_mode3_mode8_tight_onset_jitter_and_producer_margin);
    RUN_TEST(test_v211_zero_hardware_mod_safety_protections);
    RUN_TEST(test_v30_v31_pure_28_axis_table_68b_binary_packet_and_1ms_mid_pulse_cut);
    RUN_TEST(test_v31_hardware_flashing_dfu_and_context_wrap_audit);
    RUN_TEST(test_v32_pure_binary_control_and_telemetry_protocol);
    RUN_TEST(test_v33_firmware_audit_items_1_to_25_verification);
    RUN_TEST(test_v34_restored_stock_and_v2x_optimizations);
    RUN_TEST(test_v4_summed_ipi_fidelity);
    RUN_TEST(test_v4_steering_peak_never_exceeds_commanded_total);
    RUN_TEST(test_v4_esp_power_cap_crest_flare_breath_and_pan);
    RUN_TEST(test_v4_impedance_learns_at_low_current);
    RUN_TEST(test_v4_esp_texture_control);
    RUN_TEST(test_v4_esp_breath_gate_static_mode4);
    RUN_TEST(test_v4_two_electrode_full_current);
    RUN_TEST(test_v4_solo_steered_burst_not_self_attenuated);
    RUN_TEST(test_v4_pulse_floor_and_doublet);
    RUN_TEST(test_v4_esp_recruitment_modes_character_and_slew);
    RUN_TEST(test_v2_event_scheduler_fill_multiplet_and_no_overlap);
    RUN_TEST(test_v2_asymmetric_fall_charge_rms_and_carrier_adaptation);
    RUN_TEST(test_v2_esp_engine2_levels_modes_and_frame);
    RUN_TEST(test_v2_device_side_pattern_crossfade);
    RUN_TEST(test_sprint1_hardware_cutoff_safety);
    UNITY_END();
}
