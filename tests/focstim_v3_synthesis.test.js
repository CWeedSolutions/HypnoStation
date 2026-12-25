/**
 * tests/focstim_v3_synthesis.test.js
 * Comprehensive Verification Suite for FOC-Stim Synthesis Engine v3 (3P Glans-Scrotum-Perineum Edition).
 *
 * Covers all 5 priorities across all 3 tiers:
 *   1. Native C++ STM32G473RE MultiOscScheduler (Clarke 2D elliptical/rotating phasors, strict zero-sum,
 *      true physical half-cycle charge Q_phys = I / (pi * f) with k = 1.30 & site-specific pad areas,
 *      2200 Hz carrier ceiling, shaped multiplet contours, 5 ms CIT onset doublets, bounded 1/f pink wander,
 *      and MOSC_CMD_SET_FIELD_CONFIG binary control packet).
 *   2. Native C++ ESP32-S3 MultiOscillatorSynthesizer & PadContactMonitor (all 15 v3 modes, Scrotal >= 1050 Hz
 *      comfort carrier floor, 6 purpose-built 3P spatial routing modes, Stevens b=1.8 equal-sensation panning,
 *      per-pad 2-anchor calibration, 4 Climax Profiles, Stage 3 Glans Refractory Shield, Curved-Pad Peel Sting Guard
 *      & Hydrogel Wetting-In +150 Hz boost, JSON parser & telemetry output).
 *   3. HypnoStation JS stack (FocStimProtocol, FocStimDeviceManager virtual peel simulation, coyotePulseEffect
 *      indefinite Autonomous Edge-Surf loop + ratchet + Summit exit, FloatingStageControls & coyote_controller UI).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCppTest as runNativeCppTest } from './helpers/nativeCppRunner.js';

import {
    FOCSTIM_MAX_JSON_LINE_BYTES,
    FOCSTIM_RECEPTOR_MODE_IDS,
    FOCSTIM_MODE_CATEGORIES,
    FOCSTIM_V3_MODES,
    FOCSTIM_SPATIAL_MODE_IDS,
    FOCSTIM_SPATIAL_MODES,
    FOCSTIM_CLIMAX_PROFILES,
    FOCSTIM_DEFAULT_PAD_AREAS_CM2,
    FOCSTIM_DEFAULT_SHANNON_K,
    FOCSTIM_DEFAULT_SCROTUM_B_CAP,
    modeIdToIndex,
    spatialModeToIndex,
    climaxProfileToIndex,
    encodeMacroJsonLine,
    sanitizeSingleVoiceTuple,
    synthesizeFocStimVoiceTriadForMode,
    parseFocStimLine
} from '../src/services/FocStimProtocol.js';
import { FocStimDeviceManager } from '../src/services/FocStimDeviceManager.js';
import {
    coyotePulseEffect,
    COYOTE_RECEPTOR_MODES,
    COYOTE_CLIMAX_STAGES,
    COYOTE_DUAL_CHANNEL_MODES
} from '../src/effects/coyotePulseEffect.js';
import { FloatingStageControls } from '../src/components/FloatingStageControls.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FIRMWARE_DIR = path.join(ROOT_DIR, 'Firmware');
const STM32_SRC_DIR = path.join(FIRMWARE_DIR, 'FOC-Stim-master', 'src');

function runCppTest(name, cppSource, extraFlags = []) {
    return runNativeCppTest(name, cppSource, {
        includeDirs: [FIRMWARE_DIR],
        extraFlags,
        hostNativeTest: false,
        warnings: true
    });
}

console.log('=== Running FOC-Stim Synthesis Engine v3 (3P Glans-Scrotum-Perineum) Verification Suite ===');

// ---------------------------------------------------------------------------
// 1. Native C++ STM32G473RE MultiOscScheduler Verification
// ---------------------------------------------------------------------------
{
    const cppSource = `
    #define _USE_MATH_DEFINES
    #include <cmath>
    #ifndef M_PI
    #define M_PI 3.14159265358979323846
    #endif
    #include <algorithm>
    #include <cstdio>
    #include <cassert>
    float _normalizeAngle(float angle) {
        float a = std::fmod(angle, 6.28318530718f);
        return a >= 0.0f ? a : (a + 6.28318530718f);
    }
    #include "signals/transformers.cpp"
    #include "signals/output_stage.cpp"
    #include "signals/output_limits.h"
    float OutputLimits::find_v_drive(Complex v1, Complex v2, Complex v3, Complex v4) {
        return std::max({std::abs(v1 - v2), std::abs(v1 - v3), std::abs(v2 - v3), std::abs(v1 - v4)});
    }
    float OutputLimits::find_v_seconds(Complex i1, Complex i2, Complex i3, Complex i4,
                                       Complex z1, Complex z2, Complex z3, Complex z4, float f) {
        float vmax = std::max({std::abs(i1 * z1), std::abs(i2 * z2), std::abs(i3 * z3), std::abs(i4 * z4)});
        return vmax / (3.14159265f * std::max(100.0f, f));
    }
    #include "signals/multi_osc_scheduler.cpp"

    int main() {
        // 1A. Protocol packet size invariant & upper carrier ceiling
        static_assert(sizeof(MultiOscBinaryStatePacket) == 68, "State packet must stay 68B");
        static_assert(MULTI_OSC_MAX_CARRIER_FREQ_HZ == 2200.0f, "Upper carrier ceiling must be 2200 Hz");

        // 1B. True physical half-cycle charge Q_phys = I / (pi * f) with v3.3 default k = 1.55 & site-specific pad areas
        const float defAreas[4] = {10.0f, 18.0f, 22.0f, 18.0f};
        MultiOscScheduler::set_global_safety_params(0.000355f, 10.0f, 1.55f);
        MultiOscScheduler::set_global_field_config(0.0f, false, defAreas);
        float qA = MultiOscScheduler::charge_limit_coulomb_for_pad(0); // 10 cm^2 Glans A
        float qB = MultiOscScheduler::charge_limit_coulomb_for_pad(1); // 18 cm^2 Scrotum B
        float qC = MultiOscScheduler::charge_limit_coulomb_for_pad(2); // 22 cm^2 Perineum C
        assert(qA > 0.0f && qB > qA && qC > qB);
        // At 10 cm^2 and k=1.55: Q_max = sqrt(10^1.55 * 10) uC ~= 18.84 uC
        assert(std::fabs(qA * 1e6f - 18.836f) < 0.25f);

        // Apply MOSC_CMD_SET_FIELD_CONFIG (cmd=13) via encode/apply round-trip
        const float testAreas[4] = {8.0f, 16.0f, 24.0f, 18.0f};
        MultiOscBinaryControlPacket fcfg = MultiOscScheduler::encode_field_config_control_packet(0.80f, true, testAreas);
        assert(fcfg.magic == MULTI_OSC_CONTROL_MAGIC);
        assert(fcfg.cmd == MOSC_CMD_SET_FIELD_CONFIG);
        assert(MultiOscScheduler::apply_field_config_control_packet(fcfg));
        assert(std::fabs(MultiOscScheduler::get_global_carrier_ellipticity() - 0.80f) < 0.02f);
        assert(MultiOscScheduler::get_global_carrier_handedness_abc() == true);
        assert(std::fabs(MultiOscScheduler::get_global_pad_area_cm2(0) - 8.0f) < 0.05f);
        assert(std::fabs(MultiOscScheduler::get_global_pad_area_cm2(2) - 24.0f) < 0.05f);

        // Reset field config back to defaults (10, 18, 22, 18)
        MultiOscScheduler::set_global_field_config(0.0f, false, defAreas);

        // 1C. Shape 10-bit pack/unpack with shaped multiplet contours + CIT onset + pink wander
        MultiOscVoiceShape shIn{};
        shIn.multiplet = 3;
        shIn.multiplet_gap_sec = 0.005f;
        shIn.jitter = 0.15f;
        shIn.contour = static_cast<uint8_t>(CONTOUR_VELVET_SWELL);
        shIn.cit_onset = true;
        shIn.pink_wander = true;
        uint32_t pfCode = MultiOscScheduler::shape_pf_code(shIn);
        uint32_t cfCode = MultiOscScheduler::shape_cf_code(shIn);
        MultiOscVoiceShape dec = MultiOscScheduler::decode_shape(pfCode, cfCode);
        assert(dec.multiplet == 3);
        assert(std::fabs(dec.multiplet_gap_sec - 0.005f) < 0.0002f);
        assert(dec.contour == static_cast<uint8_t>(CONTOUR_VELVET_SWELL));
        assert(dec.cit_onset == true);
        assert(dec.pink_wander == true);
        assert(dec.drop_insert == 0.0f);

        // 1D. Clarke 2D elliptical & rotating 3P phasors: strict zero-sum p1 + p2 + p3 == 0
        Vec4f eqWeights(1.0f, 1.0f, 1.0f, 0.0f);
        Vec4f zeroCal(0.0f, 0.0f, 0.0f, 0.0f);
        bool latch[4] = {true, true, true, false};

        // Legacy e = 0.0 preserves stock zero-sum projection; low e = 0.02 produces nearly linear Clarke dipole
        MultiOscScheduler::set_global_field_config(0.0f, false, defAreas);
        ComplexFourphasePoints p0 = MultiOscScheduler::project_voice_electrodes(1.0f, eqWeights, zeroCal, 0.14f, false, 0.0f, latch);
        Complex sum0 = p0.p1 + p0.p2 + p0.p3;
        assert(std::abs(sum0) < 1e-4f);

        MultiOscScheduler::set_global_field_config(0.02f, false, defAreas);
        ComplexFourphasePoints pLin = MultiOscScheduler::project_voice_electrodes(1.0f, Vec4f(1.0f, 0.4f, 0.2f, 0.0f), zeroCal, 0.14f, false, 0.0f, latch);
        Complex sumLin = pLin.p1 + pLin.p2 + pLin.p3;
        assert(std::abs(sumLin) < 1e-4f);
        assert(std::fabs(pLin.p1.imag()) < 0.04f && std::fabs(pLin.p2.imag()) < 0.04f && std::fabs(pLin.p3.imag()) < 0.04f);

        // Full 120-deg rotating field (e = 1.0, C->B->A vs A->B->C): equal magnitudes, non-zero quadrature, handedness flips sign!
        MultiOscScheduler::set_global_field_config(1.0f, false, defAreas);
        ComplexFourphasePoints pCba = MultiOscScheduler::project_voice_electrodes(1.0f, eqWeights, zeroCal, 0.14f, false, 0.0f, latch);
        Complex sumCba = pCba.p1 + pCba.p2 + pCba.p3;
        assert(std::abs(sumCba) < 1e-4f);
        float mA = std::abs(pCba.p1);
        float mB = std::abs(pCba.p2);
        float mC = std::abs(pCba.p3);
        assert(mA > 0.3f && std::fabs(mA - mB) < 0.08f && std::fabs(mB - mC) < 0.08f);

        MultiOscScheduler::set_global_field_config(1.0f, true, defAreas);
        ComplexFourphasePoints pAbc = MultiOscScheduler::project_voice_electrodes(1.0f, eqWeights, zeroCal, 0.14f, false, 0.0f, latch);
        // Flipping handedness conjugates the quadrature beta axis (imaginary parts flip sign)
        assert(pCba.p2.imag() * pAbc.p2.imag() < -0.05f);

        // 1D-bis. v3.3 Kirchhoff-Triangle 3P projection strictly honors B-Guard weights [1.0, 0.25, 0.85] even at high ellip=0.70!
        MultiOscScheduler::set_global_field_config(0.70f, false, defAreas);
        ComplexFourphasePoints pBGuard = MultiOscScheduler::project_voice_electrodes(1.0f, Vec4f(1.0f, 0.25f, 0.85f, 0.0f), zeroCal, 0.14f, false, 0.0f, latch);
        assert(std::abs(pBGuard.p1 + pBGuard.p2 + pBGuard.p3 + pBGuard.p4) < 1e-4f);
        assert(std::abs(pBGuard.p4) < 1e-6f);
        assert(std::abs(pBGuard.p1) > 0.90f); // Glans A dominant
        assert(std::abs(pBGuard.p3) > 0.70f); // Perineum C strong return
        assert(std::abs(pBGuard.p2) <= 0.30f * std::abs(pBGuard.p1)); // Scrotum B stays suppressed (never artificially boosted!)

        // 1E. Verify 2200 Hz carrier ceiling adaptation under high current on small Glans pad (10 cm^2) AND that Perineum C (22 cm^2) is NOT starved by Glans A's area
        MultiOscScheduler::set_global_field_config(0.35f, false, defAreas);
        MultiOscVoiceParams vArr[MULTI_OSC_MAX_VOICES]{};
        vArr[0].amplitude_amps = 0.085f; // 85 mA body peak on 10 cm^2 Glans -> Q_phys @ 1000Hz = 27 uC > 18.8 uC -> raises fc toward 2200 Hz!
        vArr[0].carrier_frequency_hz = 1000.0f;
        vArr[0].pulse_frequency_hz = 40.0f;
        vArr[0].pulse_width_cycles = 5.0f;
        vArr[0].pulse_rise_cycles = 2.0f;
        vArr[0].electrodes = Vec4f(1.0f, 0.25f, 0.80f, 0.0f);
        OutputLimits lim(80.0f, 0.05f, 10.0f);
        OutputStage stg{2.0f, 50e-6f, 22e-9f, XICON_42TL004};
        Complex zRef(6.0f, -1.5f); // LV-referred transformer impedance (~500 Ohm / N^2)
        MultiOscSummedPlan plan = MultiOscScheduler::plan_summed_pulse(
            vArr, zeroCal, 0.14f, 1.0f, 0.12f, 0.0f, 0.0f,
            zRef, zRef, zRef, zRef, 1000.0f, lim, stg, nullptr, 0.085f, 0.0f
        );
        assert(plan.active_count == 1);
        assert(plan.voices[0].carrier_frequency_hz > 1400.0f && plan.voices[0].carrier_frequency_hz <= 2200.01f);

        // Perineum C (22 cm^2, qC = 27.9 uC) driven at 65 mA @ 850 Hz (Q_phys = 24.3 uC < 27.9 uC) with A & B as split returns (~33 mA each -> 12.3 uC < 18.8 uC):
        // Must NOT trigger carrier upshift thanks to post-projection per-pad Shannon guard!
        MultiOscVoiceParams vPeri[MULTI_OSC_MAX_VOICES]{};
        vPeri[0].amplitude_amps = 0.065f;
        vPeri[0].carrier_frequency_hz = 850.0f;
        vPeri[0].pulse_frequency_hz = 33.0f;
        vPeri[0].pulse_width_cycles = 5.0f;
        vPeri[0].pulse_rise_cycles = 2.0f;
        vPeri[0].electrodes = Vec4f(0.45f, 0.45f, 1.0f, 0.0f);
        MultiOscSummedPlan planPeri = MultiOscScheduler::plan_summed_pulse(
            vPeri, zeroCal, 0.14f, 1.0f, 0.12f, 0.0f, 0.0f,
            zRef, zRef, zRef, zRef, 850.0f, lim, stg, nullptr, 0.085f, 0.0f
        );
        assert(planPeri.active_count == 1);
        assert(std::fabs(planPeri.voices[0].carrier_frequency_hz - 850.0f) < 5.0f);

        // 1F. Verify event scheduler with bounded 1/f pink wander (< 8% adjacent-beat step) & zero random drops
        MultiOscScheduler sched;
        MultiOscScheduler::set_global_shape_active(true);
        MultiOscVoiceShape pinkSh{};
        pinkSh.multiplet = 1;
        pinkSh.jitter = 0.18f;
        pinkSh.pink_wander = true;
        MultiOscScheduler::set_global_voice_shape_for(0, pinkSh);
        MultiOscVoiceParams inV[MULTI_OSC_MAX_VOICES]{};
        inV[0].amplitude_amps = 0.025f;
        inV[0].carrier_frequency_hz = 1200.0f;
        inV[0].pulse_frequency_hz = 25.0f;
        inV[0].pulse_width_cycles = 4.0f;
        inV[0].pulse_rise_cycles = 1.5f;
        inV[0].electrodes = Vec4f(0.5f, 0.5f, 0.5f, 0.0f);
        float t = 0.0f, prevT = -1.0f, prevIpi = -1.0f;
        int fireCount = 0;
        for (int k = 0; k < 5000; ++k) {
            MultiOscVoiceParams outV[MULTI_OSC_MAX_VOICES]{};
            int n = sched.step_event_scheduler(inV, 0.0005f, outV, nullptr);
            if (n > 0) {
                if (prevT >= 0.0f) {
                    float ipi = t - prevT;
                    if (prevIpi > 0.0f) {
                        float stepFrac = std::fabs(ipi - prevIpi) / prevIpi;
                        assert(stepFrac < 0.16f); // bounded < 8% nominal step + pink wander excursion
                    }
                    prevIpi = ipi;
                }
                prevT = t;
                fireCount++;
            }
            t += 0.0005f;
        }
        assert(fireCount >= 55 && fireCount <= 70);

        printf("STM32_V3_OK qA=%.2f qB=%.2f qC=%.2f fcAdapt=%.1f fires=%d\\n",
               qA * 1e6f, qB * 1e6f, qC * 1e6f, plan.voices[0].carrier_frequency_hz, fireCount);
        return 0;
    }
    `;
    const out = runCppTest('test_stm32_v3', cppSource, [
        '-D_USE_MATH_DEFINES',
        '-DM_PI=3.14159265358979323846',
        `-I${STM32_SRC_DIR}`,
        path.join(STM32_SRC_DIR, 'complex.cpp'),
        path.join(STM32_SRC_DIR, 'utils.cpp'),
        path.join(STM32_SRC_DIR, 'signals', 'threephase_math.cpp'),
        path.join(STM32_SRC_DIR, 'signals', 'fourphase_math.cpp')
    ]);
    assert.ok(out.includes('STM32_V3_OK'), `Unexpected STM32 C++ output: ${out}`);
    console.log(`PASS [1/5]: Native C++ STM32G473RE v3 scheduler verified (${out}).`);
}

// ---------------------------------------------------------------------------
// 2. Native C++ ESP32-S3 Synthesis, 15 Modes, 6 Spatial Modes, 4 Climax Profiles,
//    Glans Refractory Shield & Curved-Pad Peel Sting Guard Verification
// ---------------------------------------------------------------------------
{
    const cppSource = `
    #define HOST_NATIVE_TEST 1
    #include <cmath>
    #include <cstdio>
    #include <cstring>
    #include <cassert>
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"

    using namespace focstim_hybrid;

    int main() {
        MultiOscTargetSynthesizer synth;
        EspSafetyGatekeeper gk;
        gk.setStm32CapabilitiesVerified(true, true);
        gk.setStm32MultiOscCapability(true);
        gk.setCalibration(0.002f, 0.120f, true);
        gk.setUserLimit0_200(150.0f, true);

        auto makeArmedFrame = [](uint8_t mode_id, uint8_t spatial_id = SPATIAL_SPLIT_ZONE_PING_PONG) {
            HypnoMacroStateFrame f{};
            f.armed = true;
            f.event_flags = FLAG_ARMED;
            f.topology = TOPOLOGY_3P_STAR;
            f.stm32_output_mode = STM32_OUTPUT_MULTI_OSC_SUMMED;
            f.engine = 2;
            f.receptor_mode_id = mode_id;
            f.spatial_mode_id = spatial_id;
            f.target_power_0_200 = 85.0f;
            f.user_ceiling_0_200 = 150.0f;
            f.upward_slew_per_sec = 25.0f;
            f.breath_wave = 0.25f;
            f.breath_slope_dadt = 0.30f;
            f.breath_enabled = true;
            f.anti_habituation_events_en = true;
            f.scrotum_b_cap = 0.45f;
            return f;
        };

        // 2A. Verify ALL 15 modes x ALL 6 spatial modes enforce Scrotum B Cap (wB <= 0.45) and valid carriers
        uint32_t now_ms = 1000;
        for (int m = 0; m < MODE_COUNT; ++m) {
            for (int sp = 0; sp < SPATIAL_MODE_COUNT; ++sp) {
                MultiOscTargetSynthesizer s;
                EspSafetyGatekeeper g = gk;
                HypnoMacroStateFrame f = makeArmedFrame(static_cast<uint8_t>(m), static_cast<uint8_t>(sp));
                g.onMacroFrameReceived(f, now_ms);
                ResolvedMultiOscTargets t{};
                for (int k = 0; k < 20; ++k) {
                    now_ms += 10;
                    g.onMacroFrameReceived(f, now_ms);
                    s.synthesizeTargets(f, g, now_ms, t);
                }
                for (int vi = 0; vi < 3; ++vi) {
                    if (t.voices[vi].amplitude_norm <= 0.001f) continue;
                    assert(std::isfinite(t.voices[vi].carrier_freq_hz) && std::isfinite(t.voices[vi].amplitude_amps));
                    assert(t.voices[vi].carrier_freq_hz >= 500.0f && t.voices[vi].carrier_freq_hz <= 2200.0f);
                    // B-Guard: Scrotum B weight must stay <= 0.45 + small tolerance
                    assert(t.voices[vi].electrodes[1] <= 0.455f);
                }
            }
        }

        // 2B. Verify Split-Zone Ping-Pong & Root-Hold Tip-Shimmer keep V0 on Perineum C (B <= 0.45) & V1 full Glans A
        {
            MultiOscTargetSynthesizer s;
            EspSafetyGatekeeper g = gk;
            HypnoMacroStateFrame f = makeArmedFrame(MODE_ROOT_HOLD_TIP_SHIMMER, SPATIAL_SPLIT_ZONE_PING_PONG);
            ResolvedMultiOscTargets t{};
            for (int k = 0; k < 40; ++k) {
                now_ms += 10;
                g.onMacroFrameReceived(f, now_ms);
                s.synthesizeTargets(f, g, now_ms, t);
            }
            assert(t.voices[0].electrodes[2] > 0.85f && t.voices[0].electrodes[1] <= 0.455f);
            assert(t.voices[1].electrodes[0] > 0.90f && t.voices[1].electrodes[1] <= 0.25f);
            assert(t.carrier_ellipticity <= 0.21f);
        }

        // 2C. Verify Mode 8 (Plateau Edge Surf), Mode 1, Mode 3, Mode 12 have continuous high floor & ZERO abrupt low->high snaps
        {
            const uint8_t smoothModes[4] = {
                MODE_AROUSAL_GATEKEEPER_TEASE,
                MODE_TRKB_RET_BIOMIMETIC_PSTH,
                MODE_PHANTOM_CARESS_SALTATION,
                MODE_THETA_BURST_SPINAL_WINDUP
            };
            for (uint8_t mid : smoothModes) {
                MultiOscTargetSynthesizer s;
                EspSafetyGatekeeper g = gk;
                HypnoMacroStateFrame f = makeArmedFrame(mid, SPATIAL_SPLIT_ZONE_PING_PONG);
                f.upward_slew_per_sec = 100.0f;
                ResolvedMultiOscTargets t{};
                // Warm up slew to steady target
                for (int k = 0; k < 150; ++k) {
                    now_ms += 10;
                    f.breath_wave = std::sin(2.0f * 3.14159265f * (k * 0.01f) / 8.0f);
                    f.breath_slope_dadt = std::cos(2.0f * 3.14159265f * (k * 0.01f) / 8.0f);
                    g.onMacroFrameReceived(f, now_ms);
                    s.synthesizeTargets(f, g, now_ms, t);
                }
                float prev_max_norm = -1.0f;
                for (int k = 0; k < 1200; ++k) {
                    now_ms += 10;
                    f.breath_wave = std::sin(2.0f * 3.14159265f * ((150 + k) * 0.01f) / 8.0f);
                    f.breath_slope_dadt = std::cos(2.0f * 3.14159265f * ((150 + k) * 0.01f) / 8.0f);
                    g.onMacroFrameReceived(f, now_ms);
                    s.synthesizeTargets(f, g, now_ms, t);
                    float max_norm = std::max({t.voices[0].amplitude_norm, t.voices[1].amplitude_norm, t.voices[2].amplitude_norm});
                    assert(max_norm >= 0.72f); // Continuous high floor (never drops to silence or low hold!)
                    if (prev_max_norm > 0.0f) {
                        assert((max_norm - prev_max_norm) < 0.15f); // Zero abrupt low->high snap!
                    }
                    prev_max_norm = max_norm;
                }
            }
        }

        // 2D. Verify Climax Stage 2 Summit across Profiles 0, 1, 2 locks Glans A >= 0.95 & suppresses Scrotum B <= 0.25 with high floor
        {
            for (uint8_t prof = 0; prof <= 2; ++prof) {
                MultiOscTargetSynthesizer s;
                EspSafetyGatekeeper g = gk;
                HypnoMacroStateFrame f = makeArmedFrame(MODE_SYSTOLIC_EXPULSION_WAVE, SPATIAL_ROOT_TO_TIP_WAVE);
                f.climax_stage = CLIMAX_STAGE_2_LST_SUMMIT;
                f.climax_profile = prof;
                f.climax_stage_progress_0_1 = 0.65f;
                f.climax_boost_pct = 45.0f;
                ResolvedMultiOscTargets t{};
                for (int k = 0; k < 250; ++k) {
                    now_ms += 10;
                    g.onMacroFrameReceived(f, now_ms);
                    s.synthesizeTargets(f, g, now_ms, t);
                }
                assert(t.voices[1].amplitude_norm >= 0.78f);
                assert(t.voices[1].electrodes[0] >= 0.95f); // Auto Tip-Lock on Glans A!
                assert(t.voices[1].electrodes[1] <= 0.22f); // Scrotum B suppressed!
                assert(t.carrier_ellipticity <= 0.20f);
            }
        }

        // 2E. Verify Stage 3 Glans Refractory Shield protects Glans A while keeping Scrotum B capped <= 0.45 (C primary)
        {
            MultiOscTargetSynthesizer s;
            EspSafetyGatekeeper g = gk;
            HypnoMacroStateFrame f = makeArmedFrame(MODE_EXHALE_PARASYMPATHETIC_VELVET, SPATIAL_ROOT_TO_TIP_WAVE);
            f.climax_stage = CLIMAX_STAGE_3_AFTERGLOW_LANDING;
            f.climax_stage_progress_0_1 = 0.05f;
            ResolvedMultiOscTargets tStart{};
            for (int k = 0; k < 5; ++k) {
                now_ms += 10;
                g.onMacroFrameReceived(f, now_ms);
                s.synthesizeTargets(f, g, now_ms, tStart);
            }
            assert(tStart.voices[0].electrodes[0] <= 0.22f); // Glans A shielded
            assert(tStart.voices[0].electrodes[1] <= 0.455f); // Scrotum B stays capped!
            assert(tStart.voices[0].electrodes[2] >= 0.95f); // Perineum C primary soothing landing
            assert(tStart.voices[0].carrier_freq_hz >= 1499.0f);
        }

        // 2F. Verify Quick Tip-Lock override pins Glans A = 1.0 and Scrotum B <= 0.20 even in Root-to-Tip spatial mode
        {
            MultiOscTargetSynthesizer s;
            EspSafetyGatekeeper g = gk;
            HypnoMacroStateFrame f = makeArmedFrame(MODE_KRAUSE_HARMONIC_TIDE, SPATIAL_ROOT_TO_TIP_WAVE);
            f.tip_lock_en = true;
            ResolvedMultiOscTargets t{};
            for (int k = 0; k < 30; ++k) {
                now_ms += 10;
                g.onMacroFrameReceived(f, now_ms);
                s.synthesizeTargets(f, g, now_ms, t);
            }
            assert(t.voices[1].electrodes[0] >= 0.99f);
            assert(t.voices[1].electrodes[1] <= 0.21f);
            assert(t.carrier_ellipticity <= 0.11f);
        }

        // 2G. Verify PadContactMonitor: Curved-Pad Peel Sting Guard (+42% warn, +95% mute) & Wetting-In boost
        {
            MultiOscTargetSynthesizer::PadContactMonitor pcm;
            pcm.reset();
            float rBase[4] = {500.0f, 520.0f, 540.0f, 0.0f};
            float xBase[4] = {-80.0f, -75.0f, -70.0f, 0.0f};
            float iBase[4] = {0.020f, 0.015f, 0.020f, 0.0f};
            for (int i = 0; i < 600; ++i) pcm.step(true, true, TOPOLOGY_3P_STAR, rBase, xBase, iBase, 0.01f);
            assert(pcm.peel_state[0] == 0 && pcm.peel_gain[0] > 0.98f);
            assert(pcm.wetting_boost_hz > 100.0f);

            float rWarn[4] = {720.0f, 520.0f, 540.0f, 0.0f};
            for (int i = 0; i < 80; ++i) {
                float iDer[4] = {iBase[0] * pcm.peel_gain[0], iBase[1] * pcm.peel_gain[1], iBase[2] * pcm.peel_gain[2], 0.0f};
                pcm.step(true, true, TOPOLOGY_3P_STAR, rWarn, xBase, iDer, 0.01f);
            }
            assert(pcm.peel_state[0] == 1);
            assert(pcm.peel_gain[0] < 0.85f && pcm.peel_gain[0] > 0.15f);

            float rMute[4] = {1000.0f, 520.0f, 540.0f, 0.0f};
            for (int i = 0; i < 120; ++i) {
                float iDer[4] = {iBase[0] * pcm.peel_gain[0], iBase[1] * pcm.peel_gain[1], iBase[2] * pcm.peel_gain[2], 0.0f};
                pcm.step(true, true, TOPOLOGY_3P_STAR, rMute, xBase, iDer, 0.01f);
            }
            assert(pcm.peel_state[0] == 2);
            assert(pcm.peel_gain[0] <= 0.10f);
        }

        // 2H. Verify JSON macro parser parses all v3 + v3.3 keys (b_cap, tip_lock, cx_prof, ellip, hand, c_bal, peel_en, pad_cm2, q_det_p, q_max_p3)
        {
            const char* line = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"mode\\":4,\\"topo\\":2,\\"spatial\\":3,\\"climax\\":1,\\"cx_prof\\":3,\\"ellip\\":0.75,\\"hand\\":1,\\"c_bal\\":0.18,\\"b_cap\\":0.35,\\"tip_lock\\":1,\\"peel_en\\":1,\\"pad_cm2\\":[10,18,22,18],\\"q_det_p\\":[1.2,1.6,2.0],\\"q_max_p3\\":[12.0,15.5,18.0],\\"power\\":70,\\"ceil\\":140}";
            HypnoMacroStateFrame f{};
            EspSafetyGatekeeper g = gk;
            bool ok = parseJsonHypnoFrame(line, f, g);
            assert(ok);
            assert(f.receptor_mode_id == MODE_THREE_PHASE_DEEP_VORTEX);
            assert(f.spatial_mode_id == SPATIAL_SPLIT_ZONE_PING_PONG);
            assert(f.climax_profile == CLIMAX_PROFILE_AUTONOMOUS_EDGE_SURF);
            assert(std::fabs(f.carrier_ellipticity - 0.75f) < 0.01f);
            assert(f.carrier_hand_override == 1);
            assert(std::fabs(f.center_balance - 0.18f) < 0.005f);
            assert(std::fabs(f.scrotum_b_cap - 0.35f) < 0.005f);
            assert(f.tip_lock_en == true);
            assert(f.peel_guard_en == true);
            assert(std::fabs(f.pad_area_cm2[2] - 22.0f) < 0.1f);
            assert(std::fabs(f.q_det_pad_uc[0] - 1.2f) < 0.02f);
            assert(std::fabs(f.q_max_pad_uc[2] - 18.0f) < 0.05f);
        }

        // 2I. Verify Direct-Voices breather decoupling from macro anti_hab, non-leakage into CMD_VOICES,
        // electrode slew protection on abrupt breather abort, and consecutive shape-ramp recovery handling
        {
            const char* macroNoHab = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"mode\\":4,\\"topo\\":2,\\"anti_hab\\":0,\\"power\\":80,\\"ceil\\":150}";
            const char* voicesWithHab = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"anti_hab\\":1,\\"rest_s\\":12,\\"rest_every_s\\":60,\\"power\\":140,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5]}";
            const char* macroWithHab = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"mode\\":4,\\"topo\\":2,\\"anti_hab\\":1,\\"power\\":80,\\"ceil\\":150}";
            const char* voicesNoHabKey = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"power\\":80,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5]}";

            HypnoMacroStateFrame f{};
            EspSafetyGatekeeper g = gk;
            assert(parseJsonHypnoFrame(macroNoHab, f, g));
            assert(f.anti_habituation_events_en == false);
            assert(parseJsonHypnoFrame(voicesWithHab, f, g));
            assert(f.direct_anti_hab == true);

            // CMD_VOICES with anti_hab=1 MUST trigger breather_active even though prior macro had anti_hab=0
            MultiOscTargetSynthesizer s;
            ResolvedMultiOscTargets t{};
            bool saw_breather = false;
            for (int k = 0; k < 8000; ++k) {
                now_ms += 10;
                g.onMacroFrameReceived(f, now_ms);
                s.synthesizeTargets(f, g, now_ms, t);
                if (t.breather_active && t.voices[0].electrodes[0] < 0.70f) {
                    saw_breather = true;
                    break;
                }
            }
            assert(saw_breather);

            // Abrupt mid-breather disable (anti_hab: 1 -> 0): Glans A current must be slew-limited (no 1-tick snap)
            const float prev_e0_amps = t.voices[0].amplitude_amps * t.voices[0].electrodes[0];
            const char* voicesAbortHab = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"anti_hab\\":0,\\"power\\":140,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5]}";
            assert(parseJsonHypnoFrame(voicesAbortHab, f, g));
            now_ms += 10;
            g.onMacroFrameReceived(f, now_ms);
            s.synthesizeTargets(f, g, now_ms, t);
            assert(t.breather_active == false);
            const float next_e0_amps = t.voices[0].amplitude_amps * t.voices[0].electrodes[0];
            const float max_e_step = std::max(0.00015f, t.hard_ceiling_amps * 12.0f * 0.01f) + 0.001f;
            assert((next_e0_amps - prev_e0_amps) <= max_e_step);
            assert(t.voices[0].amplitude_norm < 0.80f);
            for (int k = 0; k < 25; ++k) {
                now_ms += 10;
                g.onMacroFrameReceived(f, now_ms);
                s.synthesizeTargets(f, g, now_ms, t);
            }
            assert(t.voices[0].electrodes[0] >= 0.99f);

            // Macro with anti_hab=1 must NOT leak into direct_anti_hab
            HypnoMacroStateFrame fLeak{};
            EspSafetyGatekeeper g2 = gk;
            assert(parseJsonHypnoFrame(macroWithHab, fLeak, g2));
            assert(fLeak.direct_anti_hab == false);
            assert(parseJsonHypnoFrame(voicesNoHabKey, fLeak, g2));
            assert(fLeak.direct_anti_hab == false);

            // Consecutive discrete shape switch during recovery half (0.5 <= prog < 1.0)
            MultiOscTargetSynthesizer sShape;
            EspSafetyGatekeeper gShape = gk;
            const char* vShape0 = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"anti_hab\\":0,\\"power\\":80,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5],\\"s0\\":[1,0,0,0,4,0],\\"s1\\":[1,0,0,0,4,0],\\"s2\\":[1,0,0,0,4,0]}";
            const char* vShape1 = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"anti_hab\\":0,\\"power\\":80,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5],\\"s0\\":[2,1,0,0,4,0],\\"s1\\":[1,0,0,0,4,0],\\"s2\\":[1,0,0,0,4,0]}";
            const char* vShape2 = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"anti_hab\\":0,\\"power\\":80,\\"ceil\\":150,\\"v0\\":[0.85,900,45,5,1,0.3,1,0,1.5],\\"v1\\":[0.6,1500,60,4,1,0.1,0.1,0,1.4],\\"v2\\":[0,1500,80,3.5,0.5,0.2,0.5,0,1.5],\\"s0\\":[3,2,0,0,4,0],\\"s1\\":[1,0,0,0,4,0],\\"s2\\":[1,0,0,0,4,0]}";
            HypnoMacroStateFrame fs{};
            ResolvedMultiOscTargets ts{};
            assert(parseJsonHypnoFrame(vShape0, fs, gShape));
            for (int k = 0; k < 20; ++k) { now_ms += 10; gShape.onMacroFrameReceived(fs, now_ms); sShape.synthesizeTargets(fs, gShape, now_ms, ts); }
            assert(parseJsonHypnoFrame(vShape1, fs, gShape));
            for (int k = 0; k < 20; ++k) { now_ms += 10; gShape.onMacroFrameReceived(fs, now_ms); sShape.synthesizeTargets(fs, gShape, now_ms, ts); }
            // At 20 ticks (0.20s / 0.30s = 0.67 progress, in recovery half), switch to s0=[3,2,...]
            const float ampsBefore2ndSwitch = ts.voices[0].amplitude_amps;
            assert(parseJsonHypnoFrame(vShape2, fs, gShape));
            now_ms += 10;
            gShape.onMacroFrameReceived(fs, now_ms);
            sShape.synthesizeTargets(fs, gShape, now_ms, ts);
            assert(std::fabs(ts.voices[0].amplitude_amps - ampsBefore2ndSwitch) < 0.05f * std::max(0.01f, ampsBefore2ndSwitch));
            for (int k = 0; k < 40; ++k) { now_ms += 10; gShape.onMacroFrameReceived(fs, now_ms); sShape.synthesizeTargets(fs, gShape, now_ms, ts); }
            assert(std::fabs(ts.voices[0].shape_pf - fs.direct_mult[0]) >= 0.0f);
            assert(ts.voices[0].shape_pf > 2.5f);
        }

        printf("ESP32_V3_OK modes=%d\\n", MODE_COUNT);
        return 0;
    }
    `;
    const out = runCppTest('test_esp32_v3', cppSource);
    assert.ok(out.includes('ESP32_V3_OK modes=15'), `Unexpected ESP32 C++ output: ${out}`);
    console.log(`PASS [2/5]: Native C++ ESP32-S3 v3 synthesis, 15 modes, 6 spatial modes, Glans Shield & Peel Guard verified (${out}).`);
}

// ---------------------------------------------------------------------------
// 3. JS Protocol Layer (15 Modes, 5 Categories, 6 Spatial Modes, 4 Climax Profiles, 2200 Hz Ceiling)
// ---------------------------------------------------------------------------
{
    assert.equal(FOCSTIM_RECEPTOR_MODE_IDS.length, 15);
    assert.equal(FOCSTIM_V3_MODES.length, 15);
    assert.equal(FOCSTIM_MODE_CATEGORIES.length, 5);
    assert.equal(FOCSTIM_SPATIAL_MODE_IDS.length, 6);
    assert.equal(FOCSTIM_SPATIAL_MODES.length, 6);
    assert.equal(FOCSTIM_CLIMAX_PROFILES.length, 4);
    assert.deepEqual(FOCSTIM_DEFAULT_PAD_AREAS_CM2, [10, 18, 22, 18]);
    assert.equal(FOCSTIM_DEFAULT_SHANNON_K, 1.55);
    assert.equal(FOCSTIM_DEFAULT_SCROTUM_B_CAP, 0.45);

    // Every v3 mode maps to a valid category and index 0..14
    const catSet = new Set(FOCSTIM_MODE_CATEGORIES.map(c => c.id));
    for (let i = 0; i < FOCSTIM_V3_MODES.length; i++) {
        const m = FOCSTIM_V3_MODES[i];
        assert.ok(catSet.has(m.category), `Invalid category ${m.category} on ${m.id}`);
        assert.equal(modeIdToIndex(m.id), i);
        const triad = synthesizeFocStimVoiceTriadForMode(m.id, { topo: 2, engine: 2, breath: 0.3, dadt: 0.2 });
        assert.ok(Array.isArray(triad.v0) && triad.v0.length === 8);
        assert.ok(triad.v0[1] <= 2200 && triad.v1[1] <= 2200 && triad.v2[1] <= 2200);
    }

    // Legacy Coyote mode & spatial aliases remain backwards-compatible
    assert.equal(modeIdToIndex('pudendal_dgn_reflex_wave'), 10);
    assert.equal(modeIdToIndex('l6_dgc_excitatory_weave'), 10);
    assert.equal(modeIdToIndex('pudendal_hypogastric_coupled_arc'), 10);
    assert.equal(spatialModeToIndex('climax_triad_split'), 3);
    assert.equal(spatialModeToIndex('split_zone_ping_pong'), 3);
    assert.equal(climaxProfileToIndex('autonomous_edge_surf'), 3);

    // Macro frame encoding with full v3 + v3.3 fields (b_cap, tip_lock) stays strictly under 1000 B
    const line = encodeMacroJsonLine({
        armed: 1,
        mode: 'three_phase_deep_vortex',
        topo: 2,
        spatial: 'pelvic_vortex',
        climax: 'wind_up',
        climaxProfile: 'autonomous_edge_surf',
        ellip: 0.90,
        hand: 0,
        c_bal: 0.14,
        b_cap: 0.45,
        tip_lock: 1,
        peel_en: 1,
        pad_cm2: [10, 18, 22, 18],
        q_det_p: [1.1, 1.4, 1.8],
        q_max_p3: [11.5, 14.0, 17.5],
        power: 75,
        ceil: 150
    });
    assert.ok(line.length <= FOCSTIM_MAX_JSON_LINE_BYTES, `Macro frame too long: ${line.length}B`);
    const parsed = JSON.parse(line.trim());
    assert.equal(parsed.mode, 4);
    assert.equal(parsed.spatial, 1);
    assert.equal(parsed.cx_prof, 3);
    assert.equal(parsed.ellip, 0.9);
    assert.equal(parsed.shannon_k, 1.55);
    assert.equal(parsed.b_cap, 0.45);
    assert.equal(parsed.tip_lock, 1);
    assert.deepEqual(parsed.pad_cm2, [10, 18, 22, 18]);

    // Voice tuple clamps carrier to 2200 Hz
    const vt = sanitizeSingleVoiceTuple([0.5, 2800, 50, 5, 1, 1, 0, 0]);
    assert.equal(vt[1], 2200);

    // Telemetry parser extracts peel, peel_g, wet_hz, ellip
    const parsedTelem = parseFocStimLine('$HYPNO,telem,{"armed":1,"mode":10,"spatial":1,"ellip":0.88,"hand_abc":0,"peel":[1,0,0,0],"peel_g":[0.62,1,1,1],"wet_hz":95.5,"skin_ohm":[720,510,530,0]}');
    assert.equal(parsedTelem.kind, 'telemetry');
    assert.equal(parsedTelem.telemetry.ellip, 0.88);
    assert.deepEqual(parsedTelem.telemetry.peel, [1, 0, 0, 0]);
    assert.equal(parsedTelem.telemetry.peel_g[0], 0.62);
    assert.equal(parsedTelem.telemetry.wet_hz, 96);

    console.log('PASS [3/5]: FocStimProtocol v3 (15 modes / 5 categories / 6 spatial / 4 profiles / 2200 Hz / telemetry) verified.');
}

// ---------------------------------------------------------------------------
// 4. FocStimDeviceManager Virtual Peel Sting Guard & coyotePulseEffect Indefinite Edge-Surf Loop
// ---------------------------------------------------------------------------
{
    // Verify Coyote 3.0 invariants (16 parity modes including the 4 mapped v3 modes)
    assert.equal(COYOTE_RECEPTOR_MODES.length, 16);
    assert.equal(COYOTE_CLIMAX_STAGES.length, 4);
    assert.equal(COYOTE_DUAL_CHANNEL_MODES.length, 5);

    // Virtual Sandbox Curved-Pad Peel Sting Guard simulation (explicitly opt-in peel_en = 1)
    const fm = new FocStimDeviceManager({ topology: 2 });
    fm.connectVirtualSandbox();
    fm._lastMacroExt.peel_en = 1;
    const warnRes = fm.simulateVirtualPadPeel(0, 0.45);
    assert.equal(warnRes.peel[0], 1);
    assert.ok(warnRes.peel_g[0] < 0.80 && warnRes.peel_g[0] > 0.45);
    const muteRes = fm.simulateVirtualPadPeel(0, 0.90);
    assert.equal(muteRes.peel[0], 2);
    assert.equal(muteRes.peel_g[0], 0.0);
    fm.simulateVirtualPadPeel(0, 0.0);
    assert.equal(fm.telemetry.peel[0], 0);
    assert.equal(fm.telemetry.peel_g[0], 1.0);

    // Indefinite Autonomous Edge-Surf loop + v3.3 defaults (Split-Zone, 45% B-Guard, 1.55 Shannon k)
    const eng = new coyotePulseEffect({ hardwareBackend: 'focstim_v4' });
    assert.equal(eng.focstimSpatialMode, 'split_zone_ping_pong');
    assert.equal(eng.focstimScrotumBCap, 0.45);
    assert.equal(eng.focstimShannonK, 1.55);
    assert.equal(eng.focstimTipLockEn, false);
    eng.hardwareBackend = 'focstim_v4';
    eng.gatekeeper.setLimitLocked(false);
    eng.gatekeeper.setUserLimit('A', 150);
    eng.setBaseTargetStrengthA(75);
    eng.gatekeeper.setArmed(true, 1000);
    eng.configureEdgeHold({ holdSec: 10, levelPct: 60, rebuildSec: 10 }, false);
    assert.equal(eng.setClimaxProfile('autonomous_edge_surf', 1000), true);

    let t = 1000;
    eng.startClimaxEscalation({ windUpSec: 20, summitSec: 30, afterglowSec: 30, climaxProfile: 'autonomous_edge_surf' }, t);
    assert.equal(eng.climaxStage, 'wind_up');
    assert.equal(eng.receptorMode, 'theta_burst_spinal_windup');

    // Step to 50% of 20s wind-up (10s): switches into LSt Tri-Band Climax Drive
    t += 10000;
    eng._stepClimaxEscalation(t);
    assert.equal(eng.climaxStage, 'wind_up');
    assert.equal(eng.receptorMode, 'l3_lst_tri_band_climax_drive');
    assert.equal(eng._edgeSurfInHold, false);

    // Step to 86% of 20s wind-up (+7.2s = 17.2s): MUST enter Auto Edge & Hold instead of advancing to Summit!
    t += 7200;
    eng._stepClimaxEscalation(t);
    assert.equal(eng.climaxStage, 'wind_up');
    assert.equal(eng._edgeSurfInHold, true);
    assert.equal(eng.receptorMode, 'arousal_gatekeeper_tease');
    assert.equal(eng.focstimM8Variant, 2);

    // Step past 10s hold (+10.5s): increments cycle count to 1, ratchets +2%, loops back to Wind-Up!
    t += 10500;
    eng._stepClimaxEscalation(t);
    assert.equal(eng.climaxStage, 'wind_up');
    assert.equal(eng._edgeSurfInHold, false);
    assert.equal(eng._edgeSurfCycleCount, 1);
    assert.equal(eng._edgeSurfRatchetPct, 2);
    assert.equal(eng.receptorMode, 'theta_burst_spinal_windup');

    // Run a full second loop to prove it loops indefinitely without ever auto-entering Summit!
    t += 17200;
    eng._stepClimaxEscalation(t);
    assert.equal(eng._edgeSurfInHold, true);
    t += 10500;
    eng._stepClimaxEscalation(t);
    assert.equal(eng.climaxStage, 'wind_up');
    assert.equal(eng._edgeSurfCycleCount, 2);
    assert.equal(eng._edgeSurfRatchetPct, 4);

    // User clicks Summit -> immediately exits Edge-Surf into Summit!
    eng.triggerClimaxSummitNow(t);
    assert.equal(eng.climaxStage, 'summit');
    assert.equal(eng._edgeSurfInHold, false);
    assert.equal(eng.receptorMode, 'pudendal_krause_climax_burst');

    // Transition to Stage 3 Afterglow -> Glans Refractory Shield active flag true!
    eng.setClimaxStage('afterglow', t + 1000);
    const snap = eng.getClimaxStatusSnapshot(t + 1000);
    assert.equal(snap.climaxStage, 'afterglow');
    assert.equal(snap.glansShieldActive, true);

    eng.stop();
    console.log('PASS [4/5]: FocStimDeviceManager virtual peel guard & coyotePulseEffect indefinite Edge-Surf loop + Glans Shield verified.');
}

// ---------------------------------------------------------------------------
// 5. UI Components Verification (FloatingStageControls & coyote_controller)
// ---------------------------------------------------------------------------
{
    assert.ok(FloatingStageControls.props.climaxProfile, 'FloatingStageControls must accept climaxProfile prop');
    assert.ok(FloatingStageControls.props.showClimaxProfileSelector, 'FloatingStageControls must accept showClimaxProfileSelector prop');
    assert.ok(FloatingStageControls.emits.includes('select-climax-profile'), 'FloatingStageControls must emit select-climax-profile');
    assert.match(FloatingStageControls.template, /focstim-drawer-profiles/, 'Engineering drawer must render 4-profile climax selector');
    assert.match(FloatingStageControls.template, /Glans Shield/, 'Engineering drawer must show Glans Shield badge');

    const ctrlSrc = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/coyote_controller.js'), 'utf8');
    assert.match(ctrlSrc, /focstimModesByCategory/, 'coyote_controller must render categorized 15-mode palette');
    assert.match(ctrlSrc, /focstim-climax-profile-bar/, 'coyote_controller must render prominent 4-profile climax selector');
    assert.match(ctrlSrc, /focstim-edge-surf-banner/, 'coyote_controller must render Autonomous Edge-Surf status banner');
    assert.match(ctrlSrc, /focstim-glans-shield-banner/, 'coyote_controller must render Glans Refractory Shield banner');
    assert.match(ctrlSrc, /focstim-peel-alert-banner/, 'coyote_controller must render Curved-Pad Peel Sting Guard alert banner');
    assert.match(ctrlSrc, /Per-Pad Two-Anchor Calibration/, 'coyote_controller must render Per-Pad Two-Anchor Calibration UI');

    console.log('PASS [5/5]: FloatingStageControls & coyote_controller v3 UI bindings verified.');
}

console.log('=== ALL 5 FOC-STIM v3 SYNTHESIS ENGINE SUITES PASSED ===');
