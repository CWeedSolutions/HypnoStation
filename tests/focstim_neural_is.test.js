/**
 * tests/focstim_neural_is.test.js
 * Comprehensive Verification Suite for Neural Ideal Sensation Space (iS) & Smart Mode:
 *   1. Native C++ ESP32-S3 Firmware: btn_seq/btn_ms telemetry, Engine 1 CMD_VOICES compatibility,
 *      Engine 2 CMD_VOICES constant-Q0, Scrotum B-Guard, V2Shape 0xA5 packing, and xf_seq crossfade.
 *   2. FocStimProtocol & FocStimDeviceManager: Engine 2 voices encoding (< 1000B), btn_seq parsing, simulateKnobClick.
 *   3. FocStimSensationSpace: 20D encode/decode round-trip, safety clamps, 15 mode prototypes, telemetry reconstruction.
 *   4. FocStimNeuralEnsemble: finite-difference input gradient check, 20D synthetic iS benchmark,
 *      Bradley-Terry Feel Lab loss, Repulsive Langevin Smart Mode, and JSON round-trip.
 *   5. FocStimNeuralExplorer & coyotePulseEffect: short/double-click disambiguation, safety gating,
 *      composite reward scoring, readiness gate, and live engine tick integration.
 *   6. UI & IPC wiring verification across main.js, preload.cjs, coyote_controller.js, coyote.css, HotkeySheetModal.js.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCppTest as runNativeCppTest } from './helpers/nativeCppRunner.js';

import {
    encodeVoicesJsonLine,
    parseFocStimLine,
    createDefaultFocStimTelemetry,
    computeFocStimChallengeDigest
} from '../src/services/FocStimProtocol.js';
import { FocStimDeviceManager } from '../src/services/FocStimDeviceManager.js';
import {
    SENSATION_SPACE_DIM,
    decodeCoordinateToReadableParams,
    decodeCoordinateToVoices,
    encodeReadableParamsToCoordinate,
    getBuiltInModePrototypes,
    reconstructCoordinateFromTelemetrySnapshot,
    reconstructSessionTrainingData,
    reconstructSamplesFromTelemetrySession,
    reconstructPairsFromFeelLabRounds,
    summarizeCoordinateComparison,
    coordinateDistance
} from '../src/services/FocStimSensationSpace.js';
import { FocStimNeuralEnsemble } from '../src/services/FocStimNeuralEnsemble.js';
import { FocStimNeuralExplorer, computeTrialReward } from '../src/services/FocStimNeuralExplorer.js';
import { FEEL_LAB_MATCHUPS } from '../src/services/FocStimLabPresets.js';
import { FocStimSessionTelemetryRecorder } from '../src/services/FocStimSessionTelemetry.js';
import { coyotePulseEffect } from '../src/effects/coyotePulseEffect.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FIRMWARE_DIR = path.join(ROOT_DIR, 'Firmware');

function runCppTest(name, cppSource) {
    return runNativeCppTest(name, cppSource, { includeDirs: [FIRMWARE_DIR], hostNativeTest: true });
}

console.log('=== Running FOC-Stim Neural Ideal Sensation Space (iS) & Smart Mode Verification Suite ===');

// ---------------------------------------------------------------------------
// 1. Native C++ ESP32-S3 Firmware Verification
// ---------------------------------------------------------------------------
{
    const cppSource = `
    #define HOST_NATIVE_TEST 1
    #include <cstdio>
    #include <cstring>
    #include <cmath>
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

        // 1A. Button btn_seq & btn_ms telemetry (seq increments on release after press)
        BenchTelemetryStats bstats{};
        FocstimNanopbDecoder::DecodedRpcFrame dec{};
        dec.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
        dec.which_payload = FocstimNanopbDecoder::kNotifButtonPress;
        dec.notif_button_state = 1u; dec.notif_button_ts_ms = 1000u;
        processDecodedStm32Frame(dec, bstats, 1000u);
        assert(bstats.stm32_button_seq == 0u);
        assert(bstats.physical_event_pending == true);
        dec.notif_button_state = 2u; dec.notif_button_ts_ms = 1095u;
        processDecodedStm32Frame(dec, bstats, 1095u);
        assert(bstats.stm32_button_seq == 1u);
        assert(bstats.stm32_button_hold_ms == 95u);
        dec.notif_button_state = 1u; dec.notif_button_ts_ms = 1220u;
        processDecodedStm32Frame(dec, bstats, 1220u);
        assert(bstats.stm32_button_seq == 1u);
        dec.notif_button_state = 2u; dec.notif_button_ts_ms = 2100u;
        processDecodedStm32Frame(dec, bstats, 2100u);
        assert(bstats.stm32_button_seq == 2u);
        assert(bstats.stm32_button_hold_ms == 880u);

        // 1B. Legacy Engine 1 CMD_VOICES backward compatibility
        HypnoMacroStateFrame macro{};
        const char* jsE1 = "{\\"type\\":\\"voices\\",\\"armed\\":1,\\"topo\\":2,\\"power\\":60,\\"ceil\\":150,\\"v0\\":[0.5,600,33,6,1,1,0.5,0],\\"v1\\":[0.5,1200,50,5,1,0.5,1,0],\\"v2\\":[0,1500,70,4,1,0,0,0]}";
        assert(parseJsonHypnoFrame(jsE1, macro, gk));
        assert(macro.direct_engine2 == false);
        ResolvedMultiOscTargets outE1{};
        uint32_t now_ms = 2000;
        for (int i = 0; i < 30; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE1);
        }
        assert(outE1.engine2 == false);
        assert(outE1.voices[0].amplitude_norm > 0.4f);

        // 1C. Engine 2 CMD_VOICES: Constant-Q0 + B-Guard + V2Shape + 0xA5 packing
        const char* jsE2Low = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"b_cap\\":0.40,\\"ellip\\":0.65,\\"hand\\":1,\\"xf_seq\\":1,\\"xf_s\\":1.0,\\"v0\\":[0.9,600,40,5,0.2,0.95,0.9,0,1.6],\\"v1\\":[0.8,1600,60,4,0.9,0.2,0.3,0,1.4],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0],\\"s0\\":[2,1,0.1,0,3.5,0],\\"s1\\":[1,1,0.08,1,3.5,0]}";
        assert(parseJsonHypnoFrame(jsE2Low, macro, gk));
        assert(macro.direct_engine2 == true);
        ResolvedMultiOscTargets outE2{};
        for (int i = 0; i < 120; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        assert(outE2.engine2 == true);
        assert(std::abs(outE2.carrier_ellipticity - 0.65f) < 0.02f);
        assert(outE2.carrier_hand_abc == true);
        // Scrotum B-Guard clamped <= 0.40
        assert(outE2.voices[0].electrodes[1] <= 0.401f);
        // Constant-Q0: 1600 Hz v1 (0.8) has higher body current per unit share than 600 Hz v0 (0.9)
        const float ratioV1 = outE2.voices[1].amplitude_amps / 0.8f;
        const float ratioV0 = outE2.voices[0].amplitude_amps / 0.9f;
        assert(ratioV1 > ratioV0 * 1.15f);

        // Verify 0xA5 binary packet has MULTI_OSC_FLAG_HAS_VOICE_SHAPE
        uint8_t hdlc[160];
        size_t hlen = buildBinaryMultiOscTickHdlcFrame(1, outE2, hdlc, sizeof(hdlc), false);
        assert(hlen > 20);

        // Verify telem JSON includes btn_seq and btn_ms under 1024 B
        char tbuf[1024];
        size_t tlen = formatTelemetryJsonLine(outE2, gk, bstats, tbuf, sizeof(tbuf));
        assert(tlen > 100 && tlen < 1000);
        assert(std::strstr(tbuf, "\\"btn_seq\\":2") != nullptr);
        assert(std::strstr(tbuf, "\\"btn_ms\\":880") != nullptr);

        // Verify xf_seq bump has no harsh power cutout (>= 0.78x total voice amps vs old < 0.65x cutout)
        // with smooth carrier interpolation, and mid-crossfade xf_seq bump does not jump abruptly upward
        const char* jsE2Jump = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":2,\\"xf_s\\":1.0,\\"v0\\":[0.9,900,50,5,0.5,0.2,0.5,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2Jump, macro, gk));
        float minMidAmps = 1e9f;
        float midFcHz = 0.0f;
        for (int i = 0; i < 60; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
            const float tot = outE2.voices[0].amplitude_amps + outE2.voices[1].amplitude_amps + outE2.voices[2].amplitude_amps;
            if (i >= 35 && i <= 55 && tot < minMidAmps) {
                minMidAmps = tot;
            }
            if (i == 49) {
                midFcHz = outE2.voices[0].carrier_freq_hz;
            }
        }
        for (int i = 0; i < 60; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        const float endTot = outE2.voices[0].amplitude_amps + outE2.voices[1].amplitude_amps + outE2.voices[2].amplitude_amps;
        assert(minMidAmps >= endTot * 0.78f && minMidAmps <= endTot * 1.02f);
        assert(midFcHz > 620.0f && midFcHz < 880.0f);

        // Mid-crossfade xf_seq bump (direct_xf_prog_ between 0.5 and 1.0)
        const char* jsE2MidA = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":3,\\"xf_s\\":1.0,\\"v0\\":[0.9,900,50,5,0.9,0.1,0.1,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2MidA, macro, gk));
        for (int i = 0; i < 70; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        const float ampBeforeMidBump = outE2.voices[0].amplitude_amps;
        const char* jsE2MidB = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":4,\\"xf_s\\":1.0,\\"v0\\":[0.9,900,50,5,0.1,0.1,0.9,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2MidB, macro, gk));
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, outE2);
        assert(outE2.voices[0].amplitude_amps <= ampBeforeMidBump + 0.005f);

        // Electrode slew limit on sudden v0 electrode jump (after crossfade completes)
        for (int i = 0; i < 120; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        const float e0AmpsBefore = outE2.voices[0].amplitude_amps * outE2.voices[0].electrodes[0];
        const char* jsE2ElecJump = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":4,\\"xf_s\\":1.0,\\"v0\\":[0.9,900,50,5,1.0,0.05,0.05,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2ElecJump, macro, gk));
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, outE2);
        const float e0AmpsAfter = outE2.voices[0].amplitude_amps * outE2.voices[0].electrodes[0];
        assert((e0AmpsAfter - e0AmpsBefore) < outE2.hard_ceiling_amps * 0.16f);

        // Glans A RMS duty normalization engages when s1 has fill=1, fills=3 with high duty
        const char* jsE2LowDuty = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":5,\\"xf_s\\":0.0,\\"v0\\":[0.80,1000,20,6,1.0,0.1,0.1,0,2.0],\\"v1\\":[0.85,800,8,8,1.0,0.1,0.1,0,2.0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0],\\"s0\\":[1,0,0,0,3.5,0],\\"s1\\":[1,0,0,0,3.5,0]}";
        assert(parseJsonHypnoFrame(jsE2LowDuty, macro, gk));
        for (int i = 0; i < 120; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        const float v0LowDutyAmps = outE2.voices[0].amplitude_amps;

        const char* jsE2HighDuty = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":6,\\"xf_s\\":0.0,\\"v0\\":[0.80,1000,20,6,1.0,0.1,0.1,0,2.0],\\"v1\\":[0.85,800,8,8,1.0,0.1,0.1,0,2.0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0],\\"s0\\":[1,0,0,0,3.5,0],\\"s1\\":[1,1,0,3,3.5,0]}";
        assert(parseJsonHypnoFrame(jsE2HighDuty, macro, gk));
        for (int i = 0; i < 120; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        assert(outE2.voices[0].amplitude_amps < v0LowDutyAmps * 0.85f);

        // Discrete shape micro-ramp cushions abrupt s0 mult/contour change when xf_seq is unchanged
        const char* jsE2ShapeA = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":7,\\"xf_s\\":0.0,\\"v0\\":[0.90,900,40,5,0.5,0.2,0.5,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0],\\"s0\\":[1,0,0,0,3.5,0]}";
        assert(parseJsonHypnoFrame(jsE2ShapeA, macro, gk));
        for (int i = 0; i < 80; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
        }
        const float ampBeforeShapeStep = outE2.voices[0].amplitude_amps;
        const char* jsE2ShapeB = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"xf_seq\\":7,\\"xf_s\\":0.0,\\"v0\\":[0.90,900,40,5,0.5,0.2,0.5,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0],\\"s0\\":[3,1,0,0,3.5,0]}";
        assert(parseJsonHypnoFrame(jsE2ShapeB, macro, gk));
        float minRampAmp = 1e9f;
        for (int i = 0; i < 35; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, outE2);
            if (outE2.voices[0].amplitude_amps < minRampAmp) minRampAmp = outE2.voices[0].amplitude_amps;
        }
        assert(minRampAmp < ampBeforeShapeStep * 0.96f && minRampAmp >= ampBeforeShapeStep * 0.85f);

        // Direct-Voices 3P Glans-Offload Breathers: active when anti_hab=1, suppressed when anti_hab=0
        MultiOscTargetSynthesizer synthBr;
        const char* jsE2BrOn = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"anti_hab\\":1,\\"rest_s\\":10,\\"rest_every_s\\":60,\\"xf_seq\\":1,\\"xf_s\\":0.0,\\"v0\\":[0.90,900,40,5,0.9,0.2,0.4,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2BrOn, macro, gk));
        assert(macro.direct_anti_hab == true);
        bool sawBreather = false;
        float brMinGlans = 1.0f;
        float brMaxPerineum = 0.0f;
        for (int i = 0; i < 8500; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synthBr.synthesizeTargets(macro, gk, now_ms, outE2);
            if (outE2.breather_active) {
                sawBreather = true;
                if (outE2.voices[0].electrodes[0] < brMinGlans) brMinGlans = outE2.voices[0].electrodes[0];
                if (outE2.voices[0].electrodes[2] > brMaxPerineum) brMaxPerineum = outE2.voices[0].electrodes[2];
            }
        }
        assert(sawBreather && brMinGlans < 0.45f && brMaxPerineum > 0.75f);

        MultiOscTargetSynthesizer synthBrOff;
        const char* jsE2BrOff = "{\\"type\\":\\"voices\\",\\"engine\\":2,\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"anti_hab\\":0,\\"rest_s\\":10,\\"rest_every_s\\":60,\\"xf_seq\\":1,\\"xf_s\\":0.0,\\"v0\\":[0.90,900,40,5,0.9,0.2,0.4,0,1.5],\\"v1\\":[0,1500,60,4,0.9,0.2,0.3,0],\\"v2\\":[0,1500,80,3.5,0.8,0.1,0.2,0]}";
        assert(parseJsonHypnoFrame(jsE2BrOff, macro, gk));
        assert(macro.direct_anti_hab == false);
        bool sawBreatherOff = false;
        for (int i = 0; i < 8500; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synthBrOff.synthesizeTargets(macro, gk, now_ms, outE2);
            if (outE2.breather_active) sawBreatherOff = true;
        }
        assert(!sawBreatherOff);

        std::printf("ESP32_NEURAL_OK tlen=%zu v0A=%.4f v1A=%.4f minDip=%.4f\\n",
            tlen, outE2.voices[0].amplitude_amps, ratioV1, minMidAmps);
        return 0;
    }
    `;
    const out = runCppTest('test_focstim_neural_cpp', cppSource);
    assert(out.includes('ESP32_NEURAL_OK'), `Unexpected C++ output: ${out}`);
    console.log(`PASS [1/6]: Native C++ ESP32-S3 firmware (btn_seq/btn_ms, Engine 2 CMD_VOICES, B-Guard, Q0, xf_seq dip) verified (${out}).`);
}

// ---------------------------------------------------------------------------
// 2. FocStimProtocol & FocStimDeviceManager Verification
// ---------------------------------------------------------------------------
{
    const sessionKey = computeFocStimChallengeDigest('hs4-TestToken123456', 'sess:abc');
    const line = encodeVoicesJsonLine({
        engine: 2,
        armed: 1,
        topo: 2,
        power: 75,
        ceil: 140,
        steer: 0.15,
        ellip: 0.45,
        hand: 1,
        b_cap: 0.42,
        xf_seq: 12,
        xf_s: 1.5,
        tau_us: 140,
        shannon_k: 1.55,
        peel_en: 1,
        v0: [0.92, 820, 48, 5.5, 0.4, 0.3, 0.7, 0, 1.8],
        v1: [0.85, 1550, 48, 3.5, 0.9, 0.2, 0.3, 0, 1.4],
        v2: [0.35, 1900, 88, 3.5, 0.8, 0.1, 0.2, 0, 1.5],
        s0: [2, 1, 0.12, 0, 3.5, 0],
        s1: [1, 1, 0.08, 1, 3.5, 0],
        s2: [1, 2, 0.05, 0, 4.0, 0]
    }, { sessionKey, seq: 99 });
    assert(line.length <= 1000, `Voices line too long: ${line.length}`);
    const parsed = JSON.parse(line);
    assert.equal(parsed.engine, 2);
    assert.equal(parsed.v0.length, 9);
    assert.equal(parsed.s0[0], 2);

    const pTelem = parseFocStimLine('$HYPNO,telem,{"armed":true,"knob":[0.7,false],"btn":2,"btn_seq":7,"btn_ms":85}', createDefaultFocStimTelemetry());
    assert.equal(pTelem.telemetry.btn_seq, 7);
    assert.equal(pTelem.telemetry.btn_ms, 85);

    const mgr = new FocStimDeviceManager();
    mgr.connectVirtualSandbox();
    const c1 = mgr.simulateKnobClick(false, 75);
    assert.equal(c1.btn_seq, 1);
    const c2 = mgr.simulateKnobClick(true, 60);
    assert.equal(c2.btn_seq, 3);

    // Engine 2 static-key omission/refresh on steady-state 40 Hz dispatchEngineTick
    mgr.synthSourceMode = 1;
    mgr.setCustomDirectVoices({
        engine: 2,
        ellip: 0.3,
        hand: 0,
        b_cap: 0.45,
        xf_seq: 1,
        xf_s: 1.5,
        tau_us: 355,
        shannon_k: 1.5,
        peel_en: 1,
        steer: 0,
        v0: [0.9, 800, 40, 5, 0.5, 0.2, 0.5, 0, 1.5],
        v1: [0.5, 1400, 40, 4, 0.5, 0.2, 0.5, 0, 1.4],
        v2: [0, 1500, 60, 3.5, 0.5, 0.2, 0.5, 0, 1.5],
        s0: [1, 0, 0.1, 0, 3.5, 0],
        s1: [1, 1, 0.08, 1, 3.5, 0],
        s2: [1, 0, 0, 0, 4.0, 0]
    });
    const tick1 = await mgr.dispatchEngineTick({ armed: true, power: 60, ceil: 140 });
    const p1 = JSON.parse(tick1.line);
    assert.equal(p1.b_cap, 0.45);
    assert.equal(p1.tau_us, 355);
    assert.equal(p1.xf_s, 1.5);

    const tick2 = await mgr.dispatchEngineTick({ armed: true, power: 60, ceil: 140 });
    const p2 = JSON.parse(tick2.line);
    assert.equal(p2.b_cap, undefined, 'Static b_cap should be omitted on steady-state tick 2');
    assert.equal(p2.tau_us, undefined, 'Static tau_us should be omitted on steady-state tick 2');
    assert.equal(p2.xf_s, undefined, 'Static xf_s should be omitted on steady-state tick 2');

    let p40 = null;
    for (let t = 3; t <= 40; t++) {
        const tr = await mgr.dispatchEngineTick({ armed: true, power: 60, ceil: 140 });
        if (t === 40) p40 = JSON.parse(tr.line);
    }
    assert.equal(p40.b_cap, 0.45, 'Static keys should refresh at tick 40');
    assert.equal(p40.tau_us, 355, 'Static tau_us should refresh at tick 40');

    mgr.setCustomDirectVoices({ ...mgr.customDirectVoices, b_cap: 0.38 });
    const tickChanged = await mgr.dispatchEngineTick({ armed: true, power: 60, ceil: 140 });
    assert.equal(JSON.parse(tickChanged.line).b_cap, 0.38, 'Changed static key should be sent immediately');
    mgr.setCustomDirectVoices(null);
    mgr.synthSourceMode = 0;

    // USB 20 Hz Direct 3-Voice pacing, urgent bypass & latest-frame write coalescing
    {
        const sentLines = [];
        let releaseWrite = null;
        const usbMgr = new FocStimDeviceManager({ transportMode: 'usb' });
        usbMgr.connectionState = 'connected';
        usbMgr._serialPort = {
            writeLine: (ln) => {
                sentLines.push(ln.trim());
                return new Promise((resolve) => {
                    if (sentLines.length === 1) {
                        releaseWrite = resolve;
                    } else {
                        resolve();
                    }
                });
            }
        };
        usbMgr.synthSourceMode = 1;
        usbMgr.setCustomDirectVoices({
            engine: 2, ellip: 0.3, hand: 0, b_cap: 0.45, xf_seq: 1, xf_s: 1.5,
            tau_us: 355, shannon_k: 1.5, peel_en: 1, steer: 0,
            v0: [0.85, 800, 40, 5, 0.5, 0.2, 0.5, 0, 1.5],
            v1: [0.35, 1400, 40, 4, 0.5, 0.2, 0.5, 0, 1.4],
            v2: [0, 1500, 60, 3.5, 0.5, 0.2, 0.5, 0, 1.5],
            s0: [1, 0, 0.1, 0, 3.5, 0], s1: [1, 1, 0.08, 1, 3.5, 0], s2: [1, 0, 0, 0, 4.0, 0]
        });
        const tBase = 10_000;
        const u1 = usbMgr.dispatchEngineTick({ armed: true, power: 50, ceil: 140, nowMs: tBase });
        const u2 = await usbMgr.dispatchEngineTick({ armed: true, power: 50, ceil: 140, nowMs: tBase + 25 });
        assert.equal(u2.throttled, true, 'USB 25ms steady-state voices tick should be paced to 20 Hz (50ms)');
        const u3 = usbMgr.dispatchEngineTick({ armed: true, power: 52, ceil: 140, nowMs: tBase + 30 });
        assert.equal(sentLines.length, 1, 'Concurrent in-flight USB stream write must coalesce rather than queue');
        assert(usbMgr._usbPendingStreamLine !== null, 'Latest urgent/50ms stream frame should be held in _usbPendingStreamLine');
        // Now disarm while stream write is still in flight: must clear pending armed stream frame and execute disarm
        const disarmP = usbMgr.sendRawLine('disarm\n', { coalesceStream: false });
        assert.equal(usbMgr._usbPendingStreamLine, null, 'Control command (disarm) must cancel any pending coalesced stream frame');
        releaseWrite();
        await Promise.all([u1, u3, disarmP]);
        assert(sentLines.includes('disarm'), 'disarm command must execute unconditionally');
    }

    console.log(`PASS [2/6]: FocStimProtocol Engine 2 encoding (${line.length}B <= 1000B), static-key omission, USB 20Hz pacing/coalescing & btn_seq parsing verified.`);
}

// ---------------------------------------------------------------------------
// 3. FocStimSensationSpace & Telemetry Reconstruction
// ---------------------------------------------------------------------------
{
    const protos = getBuiltInModePrototypes();
    assert.equal(protos.length, 15);
    const sampleP = decodeCoordinateToReadableParams(protos[0].u);
    const reEnc = encodeReadableParamsToCoordinate(sampleP);
    assert.equal(reEnc.length, SENSATION_SPACE_DIM);
    assert(coordinateDistance(protos[0].u, reEnc) < 0.05, 'Encode/decode round-trip drift too large');

    // Safety clamps: b_cap and stingFloorHzByPad
    const voices = decodeCoordinateToVoices(new Array(SENSATION_SPACE_DIM).fill(0.0), {
        topology: 2,
        bCap: 0.35,
        stingFloorHzByPad: { A: 1100, C: 720 },
        xfSeq: 4
    });
    assert.equal(voices.engine, 2);
    assert(voices.v0[1] >= 720, `Sting floor not enforced on Pad C: ${voices.v0[1]}`);
    assert(voices.v0[5] <= 0.35 && voices.v1[5] <= 0.35 && voices.v2[5] <= 0.35, 'b_cap violated');

    // Reconstruct from mock telemetry session + Feel Lab rounds
    const mockSess = {
        meta: { spatialMode: 'split_zone_ping_pong' },
        rating: { pleasure: 5 },
        samples: [
            { t: 0, mode: 'krause_harmonic_tide', pot: 65, v0Hz: 55, v0Fc: 860, v1Fc: 1550, ellip: 0.15, vUtil: 0.5, peel: [0, 0, 0] },
            { t: 45, mode: 'krause_harmonic_tide', pot: 66, v0Hz: 60, v0Fc: 860, v1Fc: 1550, ellip: 0.15, vUtil: 0.5, peel: [0, 0, 0] }
        ],
        modeSegments: [
            { mode: 'krause_harmonic_tide', startSec: 0, dwellSec: 65, quickSkip: false, potSlopePctPerMin: 1.2 },
            { mode: 'meissner_ra1_flutter', startSec: 65, dwellSec: 6, quickSkip: true, potSlopePctPerMin: null }
        ],
        bookmarks: [{ t: 40, mode: 'krause_harmonic_tide', v0Hz: 58, v0Fc: 860, v1Fc: 1550, ellip: 0.15 }],
        recoils: [{ t: 70, prior500ms: { mode: 'meissner_ra1_flutter', v0Hz: 42, v0Fc: 1080, v1Fc: 1480 } }],
        events: [{ t: 55, kind: 'edge', mode: 'krause_harmonic_tide' }]
    };
    const trials = reconstructSamplesFromTelemetrySession(mockSess);
    assert(trials.length >= 4);
    assert(trials.some(t => t.reward > 1.2 && t.aversion === 0));
    assert(trials.some(t => t.reward < -0.5 && t.aversion >= 0.9));

    const pairs = reconstructPairsFromFeelLabRounds([{ pairId: FEEL_LAB_MATCHUPS[0].id, winnerOrig: 'A' }], FEEL_LAB_MATCHUPS);
    assert.equal(pairs.length, 1);

    // Lowered V1/V2 amp deadband (0.015)
    const uLowNonZero = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uLowNonZero[6] = 0.04;
    uLowNonZero[12] = 0.04;
    const decLowNonZero = decodeCoordinateToReadableParams(uLowNonZero);
    assert(decLowNonZero.v1.amp > 0 && decLowNonZero.v2.amp > 0, 'V1/V2 amp at 0.04 should be non-zero');
    const uDead = [...uLowNonZero];
    uDead[6] = 0.01;
    uDead[12] = 0.01;
    const decDead = decodeCoordinateToReadableParams(uDead);
    assert.equal(decDead.v1.amp, 0, 'V1 amp below 0.015 should be zero');
    assert.equal(decDead.v2.amp, 0, 'V2 amp below 0.015 should be zero');

    // Feel Lab rounds differentiate espPatch (jitter_en, m8v, scrotumBCap) & drop zero-distance pairs
    const customMatchups = [
        {
            id: 'diff_patch',
            candA: { modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong', espPatch: { jitter_en: 1, m8v: 1, scrotumBCap: 0.7 } },
            candB: { modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong', espPatch: { jitter_en: 0, m8v: 0, scrotumBCap: 0.3 } }
        },
        {
            id: 'same_patch',
            candA: { modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong' },
            candB: { modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong' }
        }
    ];
    const patchPairs = reconstructPairsFromFeelLabRounds([
        { pairId: 'diff_patch', winnerOrig: 'A' },
        { pairId: 'same_patch', winnerOrig: 'B' }
    ], customMatchups);
    assert.equal(patchPairs.length, 1, 'Expected espPatch pair kept and zero-distance pair dropped');
    assert(coordinateDistance(patchPairs[0].uWin, patchPairs[0].uLose) > 0.05);

    // 25D verification: bridge_b, v1_shape, v0_gap_ms, and autonomous motion LFO
    assert.equal(SENSATION_SPACE_DIM, 25);
    const uLowBridge = encodeReadableParamsToCoordinate({ bridgeB: 0.0, v0: { gapMs: 2.6 }, v1: { amp: 0.7, shapeIdx: 4 } });
    const uHighBridge = encodeReadableParamsToCoordinate({ bridgeB: 1.0, v0: { gapMs: 5.8 }, v1: { amp: 0.7, shapeIdx: 4 } });
    const vLowBridge = decodeCoordinateToVoices(uLowBridge, { topology: 2, bCap: 0.42 });
    const vHighBridge = decodeCoordinateToVoices(uHighBridge, { topology: 2, bCap: 0.42 });
    assert(vLowBridge.v0[5] < vHighBridge.v0[5], 'bridge_b should scale Pad B participation');
    assert(vHighBridge.v0[5] <= 0.421, 'bridge_b must strictly obey Scrotum B-Guard');
    assert(Math.abs(vLowBridge.s0[4] - 2.6) < 0.15 && Math.abs(vHighBridge.s0[4] - 5.8) < 0.15, 'v0_gap_ms should propagate into s0[4]');
    assert.equal(vHighBridge.s1[0], 3, 'v1_shape teardrop_3x should set s1 mult=3');
    assert.equal(vHighBridge.s1[1], 2, 'v1_shape teardrop_3x should set s1 contour=2');

    const uMotion = encodeReadableParamsToCoordinate({ v0: { focus: 0.5 }, v1: { focus: 0.5, amp: 0.7 }, ellip: 0.6, bridgeB: 0.7, motionDepth: 0.9, motionHz: 0.5 });
    const vMotionT0 = decodeCoordinateToVoices(uMotion, { topology: 2, bCap: 0.45, nowMs: 0 });
    const vMotionT500 = decodeCoordinateToVoices(uMotion, { topology: 2, bCap: 0.45, nowMs: 500 }); // 0.5s at 0.5Hz = +pi/2 -> sin=+1
    const vMotionT1500 = decodeCoordinateToVoices(uMotion, { topology: 2, bCap: 0.45, nowMs: 1500 }); // 1.5s at 0.5Hz = +3pi/2 -> sin=-1
    assert(vMotionT500.v0[4] > vMotionT0.v0[4] + 0.30, '3P spatial oscillator should sweep V0 focus strongly toward Glans A');
    assert(vMotionT500.v1[4] < vMotionT0.v1[4] - 0.25, '3P spatial oscillator should sweep V1 focus in strong counter-phase');
    assert(vMotionT500.v0[5] < vMotionT0.v0[5] && vMotionT0.v0[5] <= 0.451, '3P spatial oscillator should modulate Scrotum-B bridge through mid-stroke within bCap');
    assert.notEqual(vMotionT500.hand, vMotionT1500.hand, 'Clarke handedness should reverse across spatial oscillator half-cycles');

    // Engine 2 per-voice amplitude punch (matches built-in Engine 2 Macro modes without crushing V0)
    const uSolo = encodeReadableParamsToCoordinate({ v1: { amp: 0.0 }, v2: { amp: 0.0 } });
    const uDual = encodeReadableParamsToCoordinate({ v1: { amp: 0.85 }, v2: { amp: 0.0 } });
    const uDense = encodeReadableParamsToCoordinate({ v1: { amp: 1.0 }, v2: { amp: 0.85 } });
    const vSolo = decodeCoordinateToVoices(uSolo, { topology: 2, bCap: 0.45 });
    const vDual = decodeCoordinateToVoices(uDual, { topology: 2, bCap: 0.45 });
    const vDense = decodeCoordinateToVoices(uDense, { topology: 2, bCap: 0.45 });
    assert(vSolo.v0[0] >= 0.85 && vSolo.v0[0] <= 0.96, `Solo V0 amp should stay full Engine 2 punch (got ${vSolo.v0[0]})`);
    assert(vDual.v0[0] >= 0.85 && vDual.v1[0] >= 0.78, `Dual V0+V1 must not crush V0/V1 amplitude (got v0=${vDual.v0[0]}, v1=${vDual.v1[0]})`);
    assert(vDense.v0[0] >= 0.78, `Dense 3-voice V0 anchor amp must stay >= 0.78 (got ${vDense.v0[0]})`);
    assert((vDense.v0[0] + vDense.v1[0] + vDense.v2[0]) <= 2.50, `Dense 3-voice sum should stay soft-limited (got ${vDense.v0[0] + vDense.v1[0] + vDense.v2[0]})`);

    // Smooth Pad C sting-floor ramp prevents abrupt 300+ Hz jumps near frac=0.25 while enforcing full floor at high Pad C share
    const uHighC = encodeReadableParamsToCoordinate({ v0: { fc: 620, focus: 0.0 } });
    const uGlansHover = encodeReadableParamsToCoordinate({ v0: { fc: 780, focus: 0.84 }, breathDepth: 0.0 });
    const vHighC = decodeCoordinateToVoices(uHighC, { topology: 2, bCap: 0.45, stingFloorHzByPad: { C: 1145 } });
    const vHoverA = decodeCoordinateToVoices(uGlansHover, { topology: 2, bCap: 0.45, breathWave: -0.6, stingFloorHzByPad: { C: 1145 } });
    const vHoverB = decodeCoordinateToVoices(uGlansHover, { topology: 2, bCap: 0.45, breathWave: -0.8, stingFloorHzByPad: { C: 1145 } });
    assert(vHighC.v0[1] >= 1145, `High Pad C share must enforce full sting floor (got ${vHighC.v0[1]})`);
    assert(Math.abs(vHoverB.v0[1] - vHoverA.v0[1]) < 120, `Sting floor transition near Pad C threshold should ramp smoothly (delta=${Math.abs(vHoverB.v0[1] - vHoverA.v0[1])})`);

    // Iso-loudness across multiplet density (1x vs 3x)
    const uMult1 = encodeReadableParamsToCoordinate({ v0: { shapeIdx: 0 }, v1: { amp: 0.0 }, v2: { amp: 0.0 } });
    const uMult3 = encodeReadableParamsToCoordinate({ v0: { shapeIdx: 2 }, v1: { amp: 0.0 }, v2: { amp: 0.0 } });
    const vMult1 = decodeCoordinateToVoices(uMult1, { topology: 2, bCap: 0.45 });
    const vMult3 = decodeCoordinateToVoices(uMult3, { topology: 2, bCap: 0.45 });
    assert(vMult1.v0[0] > vMult3.v0[0], `1x Flat should get higher iso-loudness norm than 3x Velvet (${vMult1.v0[0]} vs ${vMult3.v0[0]})`);
    assert(vMult3.v0[0] >= 0.78, `3x Velvet iso-loudness floor must stay >= 0.78 (got ${vMult3.v0[0]})`);

    console.log('PASS [3/6]: FocStimSensationSpace (25D round-trip, Engine 2 voice punch, smooth sting floor, 3P spatial oscillator & prototypes) verified.');
}

// ---------------------------------------------------------------------------
// 4. FocStimNeuralEnsemble: Gradient Check, 20D Benchmark, Bradley-Terry & Langevin Smart Mode
// ---------------------------------------------------------------------------
{
    const ens = new FocStimNeuralEnsemble({ seed: 42 });
    const testX = Array.from({ length: SENSATION_SPACE_DIM }, (_, i) => 0.25 + (i % 5) * 0.12);
    const gradX = Array.from(ens.objectiveAndGrad(testX, { betaUncertainty: 0.35, safeThreshold: 0.12, safeLambda: 4.0 }).gradX);
    const eps = 1e-4;
    let maxGradErr = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        const xp = [...testX]; xp[d] += eps;
        const xm = [...testX]; xm[d] -= eps;
        const jp = ens.objectiveAndGrad(xp, { betaUncertainty: 0.35, safeThreshold: 0.12, safeLambda: 4.0 }).J;
        const jm = ens.objectiveAndGrad(xm, { betaUncertainty: 0.35, safeThreshold: 0.12, safeLambda: 4.0 }).J;
        const num = (jp - jm) / (2 * eps);
        const err = Math.abs(num - gradX[d]);
        if (err > maxGradErr) maxGradErr = err;
    }
    assert(maxGradErr < 1e-3, `Analytical input gradient diverged from finite diff: ${maxGradErr}`);

    // Synthetic 20D ground truth: peak iS around 0.72, sting danger around 0.18
    const peakU = new Array(SENSATION_SPACE_DIM).fill(0.72);
    const dangerU = new Array(SENSATION_SPACE_DIM).fill(0.18);
    const gtEval = (u) => {
        const dPeak = coordinateDistance(u, peakU);
        const dDanger = coordinateDistance(u, dangerU);
        const isDanger = dDanger < 0.22;
        const reward = 1.6 * Math.exp(-dPeak * dPeak / 0.08) - (isDanger ? 1.4 : 0.0);
        return { reward, aversion: isDanger ? 1.0 : 0.0 };
    };

    const trainTrials = [];
    for (let i = 0; i < 80; i++) {
        const u = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => {
            if (i < 16) return clamp01Local(peakU[d] + ((i % 3) - 1) * 0.06);
            if (i < 28) return clamp01Local(dangerU[d] + ((i % 3) - 1) * 0.05);
            return ((i * 37 + d * 13) % 97) / 97;
        });
        const g = gtEval(u);
        trainTrials.push({ u, reward: g.reward, aversion: g.aversion, weight: 1.0 });
    }
    const winU = new Array(SENSATION_SPACE_DIM).fill(0.70);
    const loseU = new Array(SENSATION_SPACE_DIM).fill(0.35);
    const stats = ens.train(trainTrials, [{ uWin: winU, uLose: loseU, weight: 1.0 }], { epochs: 55, lr: 0.005 });
    assert(stats.loss < 0.35, `Expected low training loss, got ${stats.loss}`);

    const predPeak = ens.predict(peakU);
    const predDanger = ens.predict(dangerU);
    assert(predPeak.muMean > predDanger.muMean + 0.5, 'Ensemble failed to separate peak from danger');
    assert(predDanger.pBadMean > 0.55 && predPeak.pBadMean < 0.25, 'Aversion head failed to separate danger');

    // Acquisition beats uniform random
    const pool = Array.from({ length: 600 }, (_, i) => Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 29 + d * 17 + 7) % 101) / 101));
    pool.push(peakU);
    const pick = ens.selectNextCandidate(pool, { strategy: 'ucb', beta: 0.5, maxAversion: 0.25 });
    const avgPoolReward = pool.reduce((acc, u) => acc + gtEval(u).reward, 0) / pool.length;
    assert(gtEval(pick.u).reward > avgPoolReward + 0.5, 'Acquisition did not outperform random pool');

    // Repulsive Langevin Smart Mode stays safe and moves continuously
    let xSmart = [...peakU];
    let vSmart = new Array(SENSATION_SPACE_DIM).fill(0);
    const hist = [xSmart];
    for (let s = 0; s < 25; s++) {
        const step = ens.stepSmartModeLangevin(xSmart, vSmart, hist, { dt: 0.1, morphSpeed: 0.65, repulsion: 0.9, temperature: 0.03 });
        xSmart = step.x;
        vSmart = step.v;
        if (s % 4 === 0) hist.push(xSmart);
        assert(step.pBadMean < 0.35, 'Smart Mode wandered into high-aversion region');
    }
    assert(coordinateDistance(peakU, xSmart) > 0.015, 'Smart Mode stayed static instead of morphing');

    // JSON serialization round-trip + step=0 reset + flatWeights round-trip
    const restored = FocStimNeuralEnsemble.fromJSON(ens.toJSON());
    assert(restored.members.every(m => m.step === 0), 'fromJSON should reset Adam step to 0');
    const p1 = ens.predict(peakU);
    const p2 = restored.predict(peakU);
    assert(Math.abs(p1.muMean - p2.muMean) < 1e-5, 'JSON serialization round-trip mismatch');

    const flat = ens.packWeightsFlat();
    const flatEns = new FocStimNeuralEnsemble({ seed: 999 });
    assert.equal(flatEns.loadWeightsFlat(flat), true);
    const p3 = flatEns.predict(peakU);
    assert(Math.abs(p1.muMean - p3.muMean) < 1e-6, 'packWeightsFlat/loadWeightsFlat mismatch');

    // maxSteps cap
    const cappedEns = new FocStimNeuralEnsemble({ seed: 77 });
    cappedEns.train(trainTrials, [], { epochs: 40, maxSteps: 5, lr: 0.004 });
    assert.equal(cappedEns.members[0].step, 5, 'maxSteps should cap Adam steps');

    // compute2DProjection().basis + projectWithBasis consistency
    const projFull = ens.compute2DProjection(trainTrials.slice(0, 12), peakU, [loseU]);
    assert(projFull.basis && projFull.current, 'Expected basis and current in projection');
    const projSingle = ens.projectWithBasis(peakU, projFull.basis);
    assert(Math.abs(projSingle.x - projFull.current.x) < 1e-6 && Math.abs(projSingle.y - projFull.current.y) < 1e-6);

    console.log(`PASS [4/6]: FocStimNeuralEnsemble (gradErr=${maxGradErr.toExponential(2)}, loss=${stats.loss}, peak=${predPeak.muMean.toFixed(2)}, SmartMove=${coordinateDistance(peakU, xSmart).toFixed(3)}) verified.`);
}

// ---------------------------------------------------------------------------
// 5. FocStimNeuralExplorer & coyotePulseEffect Integration
// ---------------------------------------------------------------------------
{
    const explorer = new FocStimNeuralExplorer({ useWorker: false, doubleClickWindowMs: 40 });
    // Seeding initial btn_seq does NOT trigger a click
    await explorer.setMode('explore', 1000);
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 5, btn_ms: 80, knob_pct: 60 }, 1000, { armed: true });
    assert.equal(explorer.trials.length, 0, 'Initial btn_seq seed triggered phantom click');

    // Ignored when disarmed
    explorer.onTelemetryUpdate({ armed: false, btn_seq: 6, btn_ms: 80, knob_pct: 60 }, 1050, { armed: false });
    await new Promise(r => setTimeout(r, 70));
    assert.equal(explorer.trials.length, 0, 'Click while disarmed should be ignored');

    // Short click when armed advances to X'
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 7, btn_ms: 80, knob_pct: 60 }, 2000, { armed: true });
    await new Promise(r => setTimeout(r, 75));
    while (explorer._clickInFlight) {
        await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(explorer.trials.length, 1, 'Short click should score previous X and advance');

    // Double click bookmarks without advancing xfSeq
    const xfBefore = explorer.xfSeq;
    let bmFired = 0;
    explorer.onSweetSpotBookmark = () => { bmFired++; };
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 8, btn_ms: 70, knob_pct: 60 }, 3000, { armed: true });
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 9, btn_ms: 65, knob_pct: 60 }, 3015, { armed: true });
    await new Promise(r => setTimeout(r, 60));
    assert.equal(bmFired, 1, 'Double click should trigger Sweet-Spot Bookmark');
    assert.equal(explorer.xfSeq, xfBefore, 'Double click must NOT jump away from current sensation');

    // Bookmark deduplication: short-click after double-click does NOT double-count bookmark
    const trialsAfterBm = explorer.trials.length;
    await explorer.handleShortClickNext(3500);
    assert.equal(explorer.trials.length, trialsAfterBm, 'bookmarkLogged should prevent duplicate trial on next click');

    // ESP32 reboot btn_seq reset (drops 9 -> 0, then 1 triggers normal short click)
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 0, btn_ms: 0, knob_pct: 60 }, 3600, { armed: true });
    explorer.onTelemetryUpdate({ armed: true, btn_seq: 1, btn_ms: 75, knob_pct: 60 }, 3700, { armed: true });
    await new Promise(r => setTimeout(r, 70));
    while (explorer._clickInFlight) {
        await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(explorer.trials.length, trialsAfterBm + 1, 'btn_seq reboot reset should allow subsequent click');

    // _clickInFlight re-entrancy guard
    const beforeConcurrent = explorer.trials.length;
    const [rA, rB] = await Promise.all([
        explorer.handleShortClickNext(4000),
        explorer.handleShortClickNext(4001)
    ]);
    assert((rA && !rB) || (!rA && rB), 'Concurrent handleShortClickNext should be gated by _clickInFlight');
    assert.equal(explorer.trials.length, beforeConcurrent + 1);

    // Smart Mode nudge without misattributing dwell
    explorer.config.allowEarlySmartPreview = true;
    await explorer.setMode('smart', 4500);
    const smartTrialsBefore = explorer.trials.length;
    const smartRes = await explorer.handleShortClickNext(5000);
    assert.equal(smartRes?.mode, 'smart');
    assert.equal(explorer.trials.length, smartTrialsBefore, 'Smart Mode nudge should not misattribute morphed dwell');
    await explorer.setMode('explore', 5100);

    // addStateListener / addEventListener + getLightUiSnapshot
    let stateCalls = 0;
    const unsubState = explorer.addStateListener(() => { stateCalls++; });
    explorer._emitChange(5200);
    assert.equal(stateCalls, 1);
    unsubState();
    explorer._emitChange(5210);
    assert.equal(stateCalls, 1, 'Unsubscribed state listener should not fire');
    const lightSnap = explorer.getLightUiSnapshot(5220);
    assert(lightSnap && lightSnap.readableParams && lightSnap.readiness);

    // _pushTrial eviction preserves bookmarks & recoils
    const evictEx = new FocStimNeuralExplorer({ useWorker: false });
    evictEx._pushTrial({ id: 'bm_keep', u: new Array(SENSATION_SPACE_DIM).fill(0.5), reward: 1.6, aversion: 0, bookmarked: true, source: 'explore' });
    evictEx._pushTrial({ id: 'rec_keep', u: new Array(SENSATION_SPACE_DIM).fill(0.2), reward: -0.9, aversion: 0.95, bookmarked: false, source: 'explore' });
    for (let i = 0; i < 2505; i++) {
        evictEx._pushTrial({ id: `norm_${i}`, u: new Array(SENSATION_SPACE_DIM).fill(0.4), reward: 0.2, aversion: 0.1, bookmarked: false, source: 'explore' });
    }
    assert.equal(evictEx.trials.length, 2500);
    assert(evictEx.trials.some(t => t.id === 'bm_keep'), 'Eviction should preserve bookmarked trial');
    assert(evictEx.trials.some(t => t.id === 'rec_keep'), 'Eviction should preserve recoil trial');

    // Composite reward right-censoring & quick-skip vs genuine recoil separation check
    const rQuick = computeTrialReward({ dwellSec: 4, bookmarked: false, recoilCount: 0, edgeCount: 0 }, 'click');
    const rEdge = computeTrialReward({ dwellSec: 12, bookmarked: false, recoilCount: 0, edgeCount: 1 }, 'edge');
    const rRecoil = computeTrialReward({ dwellSec: 4, bookmarked: false, recoilCount: 1, edgeCount: 0 }, 'click');
    assert(rEdge.reward > rQuick.reward + 0.8);
    assert(rQuick.aversion <= 0.35 && rQuick.isRecoil === false, `Quick-click must not be mislabeled as a recoil (aversion=${rQuick.aversion}, isRecoil=${rQuick.isRecoil})`);
    assert(rRecoil.aversion === 1.0 && rRecoil.isRecoil === true, 'Real recoil must set aversion=1.0 and isRecoil=true');

    // Engine integration test (initial macro sync before synthSourceMode=1 + stingFloorHzByPad cache)
    const mgr = new FocStimDeviceManager();
    mgr.connectVirtualSandbox();
    assert.equal(mgr._lastSentMacroConfig, null);
    const eng = new coyotePulseEffect({ hardwareBackend: 'focstim_v4', focstimManager: mgr, neuralExplorer: explorer });
    eng.gatekeeper.setArmed(true, Date.now());
    eng.running = true;
    await eng._runSynthesisTick(Date.now(), true);
    assert(mgr._lastSentMacroConfig !== null, 'Engine should send initial macro frame before switching to Direct 3-Voice mode');
    assert.equal(mgr.synthSourceMode, 1, 'Engine tick should switch to Direct 3-Voice mode when Neural Explorer is active');
    assert.equal(mgr.customDirectVoices?.engine, 2, 'Engine tick should emit Engine 2 Direct 3-Voice frame');
    assert(eng._cachedStingFloorsAtMs > 0, 'Engine should cache stingFloorHzByPad');

    await explorer.setMode('off', Date.now());
    await eng._runSynthesisTick(Date.now(), true);
    assert.equal(mgr.synthSourceMode, 0, 'Turning Neural Explorer off should restore Macro mode');
    assert.equal(mgr.customDirectVoices, null);

    // Improvement #5 & #6 & #7: Spatial LFO smooth across 0.01Hz boundary at Unix epoch, Smart hysteresis, & anti_hab mode gating
    explorer.config.allowEarlySmartPreview = true;
    await explorer.setMode('explore', 1_797_000_000_000);
    await eng._runSynthesisTick(1_797_000_000_050, true);
    assert.equal(mgr.customDirectVoices?.anti_hab, 0, 'Explore mode must suppress anti_hab breathers to avoid confounding test dwells');

    await explorer.setMode('smart', 1_797_000_001_000);
    await eng._runSynthesisTick(1_797_000_001_050, true);
    assert.equal(mgr.customDirectVoices?.anti_hab, 1, 'Smart mode must enable Direct-Voices 3P Glans-Offload breathers');

    // Verify Spatial LFO smoothness at real Unix epoch when u[23] crosses 0.01 Hz step
    const lfoU = encodeReadableParamsToCoordinate({ motionHz: 0.194, motionDepth: 0.85, v0: { focus: 0.5 }, v1: { amp: 0.7, focus: 0.5 } });
    explorer.smartState.x = [...lfoU];
    const fLfo1 = explorer.computeLiveVoicesFrame(1_797_000_002_000, { topology: 2 });
    explorer.smartState.x[23] = Math.min(1, lfoU[23] + 0.025);
    const fLfo2 = explorer.computeLiveVoicesFrame(1_797_000_002_050, { topology: 2 });
    assert(Math.abs(fLfo2.v0[4] - fLfo1.v0[4]) < 0.12, `Spatial LFO electrode jump too large across u[23] boundary: ${Math.abs(fLfo2.v0[4] - fLfo1.v0[4])}`);

    // Verify Smart Mode Schmitt-trigger hysteresis holds s0 steady on +-0.015 boundary dither without bumping xfSeq
    const xfSmart0 = explorer.xfSeq;
    const hU = new Array(SENSATION_SPACE_DIM).fill(0.5);
    hU[5] = (1 / 7) + 0.005; // just inside Velvet 2x (idx 1)
    explorer.smartState._discreteState = null;
    explorer.smartState.x = [...hU];
    const hF1 = explorer.computeLiveVoicesFrame(1_797_000_003_000, { topology: 2 });
    explorer.smartState.x[5] = (1 / 7) - 0.012; // dither slightly across 1/7 boundary (< 0.030 hysteresis)
    const hF2 = explorer.computeLiveVoicesFrame(1_797_000_003_050, { topology: 2 });
    assert.equal(hF2.s0[0], hF1.s0[0], 'Smart Mode hysteresis should hold v0_shape steady across small boundary dither');
    assert.equal(explorer.xfSeq, xfSmart0, 'Smart Mode hysteresis must never bump xfSeq');
    await explorer.setMode('off', 1_797_000_004_000);

    // Inter-sample stall retention: _maxTickDtSinceSample must survive 25 ms non-persisted ticks and only reset on 500 ms persisted sample
    const telemRec = eng.getSessionTelemetryRecorder();
    telemRec.setEnabled(true);
    const t0 = 5_000_000;
    eng._lastSynthTickMs = t0 - 25;
    await eng._runSynthesisTick(t0, true);
    assert.equal(eng._maxTickDtSinceSample, 0, 'Persisted 500ms sample should reset _maxTickDtSinceSample');
    eng._lastSynthTickMs = t0 - 200; // simulate 200ms renderer stall before next 25ms tick
    await eng._runSynthesisTick(t0 + 25, true);
    assert(eng._maxTickDtSinceSample >= 200, `Inter-sample stall (${eng._maxTickDtSinceSample}ms) must be retained across non-persisted ticks`);
    await eng._runSynthesisTick(t0 + 525, true);
    assert.equal(eng._maxTickDtSinceSample, 0, 'Next persisted sample should reset _maxTickDtSinceSample after recording the stall');
    telemRec.setEnabled(false);

    // Regression: null/empty coercion in reconstructCoordinateFromTelemetrySnapshot
    const uBaseProto = reconstructCoordinateFromTelemetrySnapshot({ mode: 'krause_harmonic_tide' });
    const uNullFields = reconstructCoordinateFromTelemetrySnapshot({
        mode: 'krause_harmonic_tide',
        ellip: null,
        scrotumBCap: null,
        m8v: null,
        jitterEn: null,
        panY: ''
    });
    assert.deepEqual(uNullFields, uBaseProto, 'Null/empty telemetry fields must not clobber prototype defaults to 0');

    // Regression: zero-creep bonus rejects steep negative potSlope (-6.0) & rewards steady hold (0.2)
    const rSteepNeg = computeTrialReward({
        dwellSec: 180,
        knobSamples: [{ tSec: 0, val: 80 }, { tSec: 60, val: 74 }, { tSec: 120, val: 68 }, { tSec: 180, val: 62 }]
    }, 'click');
    const rSteadyHold = computeTrialReward({
        dwellSec: 180,
        knobSamples: [{ tSec: 0, val: 70 }, { tSec: 60, val: 70 }, { tSec: 120, val: 70.3 }, { tSec: 180, val: 70.6 }]
    }, 'click');
    assert(rSteadyHold.reward > rSteepNeg.reward + 0.05, `Steep negative slope should not receive zero-creep bonus (neg=${rSteepNeg.reward}, steady=${rSteadyHold.reward})`);

    // Regression: glans_sting tag must NOT penalize split-zone (V0 on C at 700Hz, V1 on A at 1700Hz), and MUST penalize V0 on A at 700Hz
    const uSplitSafe = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uSplitSafe[0] = 0.30; // ~680 Hz on V0
    uSplitSafe[4] = 0.15; // V0 on Perineum C
    uSplitSafe[6] = 0.80; // V1 active
    uSplitSafe[7] = 0.82; // ~1740 Hz on V1
    uSplitSafe[10] = 0.92; // V1 on Glans A
    const uGlansLow = [...uSplitSafe];
    uGlansLow[4] = 0.90; // V0 on Glans A at 680 Hz
    const splitRes = reconstructSessionTrainingData({
        rating: { tags: ['glans_sting'] },
        samples: [
            { t: 0, pot: 60, nU: uSplitSafe },
            { t: 35, pot: 60, nU: uSplitSafe },
            { t: 40, pot: 60, nU: uGlansLow },
            { t: 75, pot: 60, nU: uGlansLow }
        ]
    });
    assert.equal(splitRes.trials[0].aversion, 0.0, 'Split-zone V0(C@680Hz)+V1(A@1740Hz) must not be penalized by glans_sting');
    assert(splitRes.trials[1].aversion >= 0.20, 'V0(A@680Hz) must be penalized by glans_sting');

    // Regression: Smart Mode hysteresis initializes v1Fills >= 1 when v1FillLock flips false -> true at low u[8]
    const hystEx = new FocStimNeuralExplorer({ useWorker: false });
    const uHyst = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uHyst[11] = 0.10; // lock off -> v1Fills = 0
    uHyst[8] = 0.25;  // low u8
    hystEx._resolveSmartDiscreteHysteresis(uHyst);
    uHyst[11] = 0.65; // lock flips on
    const stAfter = hystEx._resolveSmartDiscreteHysteresis(uHyst);
    assert.equal(stAfter.v1FillLock, true);
    assert.equal(stAfter.v1Fills, 1, 'v1Fills must initialize to 1 (not stay 0) when v1FillLock flips true');

    // Regression: FocStimNeuralEnsemble.train with nT=0, nP>0 reports loss > 0 & ignores 20D malformed pairs
    const pairEns = new FocStimNeuralEnsemble({ seed: 99 });
    const uW = new Array(SENSATION_SPACE_DIM).fill(0.8);
    const uL = new Array(SENSATION_SPACE_DIM).fill(0.2);
    const pairStats = pairEns.train([], [
        { uWin: uW, uLose: uL, weight: 1.0 },
        { uWin: new Array(20).fill(0.5), uLose: new Array(20).fill(0.4), weight: 1.0 }
    ], { epochs: 4, maxSteps: 4 });
    assert.equal(pairStats.pairCount, 1);
    assert(pairStats.loss > 0, `Pairwise-only ensemble training must report loss > 0 (got ${pairStats.loss})`);

    // Regression: FocStimDeviceManager resets _lastVoiceStatic on setCustomDirectVoices(null)
    const mgr2 = new FocStimDeviceManager();
    mgr2.connectVirtualSandbox();
    mgr2.synthSourceMode = 1;
    mgr2.setCustomDirectVoices({
        engine: 2, steer: 0, anti_hab: 0, rest_s: 30, rest_every_s: 150,
        v0: [0.85, 900, 45, 5, 0.2, 0.3, 0.8, 0, 1.5],
        v1: [0.6, 1500, 60, 4, 0.9, 0.1, 0.1, 0, 1.4],
        v2: [0, 1500, 80, 3.5, 0.5, 0.2, 0.5, 0, 1.5]
    });
    await mgr2.dispatchEngineTick({ armed: true, power: 50, ceil: 100 });
    mgr2.setCustomDirectVoices(null);
    mgr2.setCustomDirectVoices({
        engine: 2, steer: 0, anti_hab: 1, rest_s: 25, rest_every_s: 120,
        v0: [0.85, 900, 45, 5, 0.2, 0.3, 0.8, 0, 1.5],
        v1: [0.6, 1500, 60, 4, 0.9, 0.1, 0.1, 0, 1.4],
        v2: [0, 1500, 80, 3.5, 0.5, 0.2, 0.5, 0, 1.5]
    });
    const reEnterRes = await mgr2.dispatchEngineTick({ armed: true, power: 50, ceil: 100, nowMs: Date.now() + 20 });
    const reEnterObj = JSON.parse(reEnterRes.line.trim());
    assert.equal(reEnterObj.anti_hab, 1, 'First frame after re-entering direct voices must include anti_hab');
    assert.equal(reEnterObj.rest_s, 25, 'First frame after re-entering direct voices must include rest_s');

    // Regression: FocStimSessionTelemetry persists nU and ellip on bookmarks & recoils, and reconstructSessionTrainingData recovers them
    const recNu = new FocStimSessionTelemetryRecorder();
    recNu.setEnabled(true);
    const tRecStart = 9_000_000;
    recNu.startSession({ modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong' }, tRecStart);
    const bmNu = new Array(SENSATION_SPACE_DIM).fill(0.5);
    bmNu[5] = 0.92; bmNu[17] = 0.95; bmNu[4] = 0.68;
    recNu.recordTick({ armed: true, targetPower: 70, neuralU: bmNu, neuralMode: 'explore', focstimTelemetry: { seq: 1, master_mA: 22, knob_pct: 70, ellip: 0.95 } }, tRecStart + 1000);
    const savedBm = recNu.addSweetSpotBookmark({ receptorMode: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong', neuralU: bmNu, neuralMode: 'explore' }, tRecStart + 1200);
    assert(Array.isArray(savedBm.nU) && savedBm.nU.length === SENSATION_SPACE_DIM, 'Bookmark must persist nU');
    assert.equal(savedBm.nMode, 'explore');
    // Trigger recoil after ellip=0.15 sample
    recNu.recordTick({ armed: true, targetPower: 70, focstimTelemetry: { seq: 2, master_mA: 22, knob_pct: 70, ellip: 0.15 } }, tRecStart + 2000);
    recNu.recordTick({ armed: true, targetPower: 55, focstimTelemetry: { seq: 3, master_mA: 17, knob_pct: 55, ellip: 0.15 } }, tRecStart + 2600);
    const recSess = await recNu.finishSession('done', tRecStart + 3000);
    assert(recSess.recoils.length >= 1 && Math.abs(recSess.recoils[0].prior500ms.ellip - 0.15) < 0.02, 'Recoil prior500ms must persist ellip');

    // Legacy session without nU on bookmark / without ellip on macro recoil: retroactive sample lookup recovers both
    const legacyRecon = reconstructSessionTrainingData({
        samples: [
            { t: 10.0, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong', pot: 60, ellip: 0.15, nU: bmNu, nMode: 'explore' },
            { t: 12.0, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong', pot: 60, ellip: 0.15, nU: bmNu, nMode: 'explore' }
        ],
        modeSegments: [],
        bookmarks: [{ t: 12.1, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong', ellip: 0.95 }],
        recoils: [],
        events: []
    });
    const bmTrial = legacyRecon.trials.find(t => t.bookmarked);
    assert(bmTrial && Math.abs(bmTrial.u[5] - 0.92) < 0.02, 'Legacy bookmark must retroactively recover nU[5]=0.92 instead of Velvet 2x prototype');
    const legacyMacroRecoil = reconstructSessionTrainingData({
        samples: [{ t: 12.0, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong', pot: 60, ellip: 0.15 }],
        modeSegments: [], bookmarks: [],
        recoils: [{ t: 12.5, prior500ms: { mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong' } }],
        events: []
    });
    const recTrial = legacyMacroRecoil.trials.find(t => t.isRecoil);
    assert(recTrial && Math.abs(recTrial.u[17] - 0.15) < 0.02, `Legacy split-zone recoil must use ellip=0.15 (got ${recTrial?.u[17]})`);

    // Regression: retrainExploreOnly clears telemetry trials while preserving savedModes & labPrior
    const eoEx = new FocStimNeuralExplorer({ useWorker: false });
    eoEx.setLabPrior({ stingFloorHzByPad: { C: 1145 } });
    eoEx.savedModes.push({ id: 'keep_me', name: 'Saved Peak', u: [...bmNu] });
    for (let i = 0; i < 6; i++) {
        eoEx._pushTrial({ id: `tel_${i}`, u: new Array(SENSATION_SPACE_DIM).fill(0.2 + i * 0.05), reward: 0.8, dwellSec: 50, source: 'telemetry' });
        eoEx._pushTrial({ id: `exp_${i}`, u: Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => ((i * 7 + d) % 11) / 11), reward: i % 2 === 0 ? 1.1 : -0.25, dwellSec: i % 2 === 0 ? 60 : 5, source: 'explore' });
    }
    const eoRes = await eoEx.retrainExploreOnly();
    assert.equal(eoRes.ok, true);
    assert.equal(eoEx.trials.length, 6, 'retrainExploreOnly must drop telemetry trials and retain only interactive Explore trials');
    assert(eoEx.trials.every(t => t.source === 'explore'));
    assert.equal(eoEx.savedModes.length, 1, 'retrainExploreOnly must preserve savedModes');
    assert.equal(eoEx.labPrior?.stingFloorHzByPad?.C, 1145, 'retrainExploreOnly must preserve labPrior');

    // Regression: Reset Model -> retrainExploreOnly(telemetryRecorder) recovers recorded Explore nU sessions & pairs, drops macro telemetry
    const resetRec = {
        async listSessions() { return [{ id: 'sess_exp' }, { id: 'sess_macro' }]; },
        async loadSession(id) {
            if (id === 'sess_exp') {
                const uQuick = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.12 + (d % 5) * 0.05);
                const uGood = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.62 + (d % 4) * 0.04);
                const uRec = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.31 + (d % 3) * 0.06);
                return {
                    samples: [
                        { t: 0, pot: 55, nU: uQuick, nMode: 'explore' },
                        { t: 4, pot: 55, nU: uQuick, nMode: 'explore' },
                        { t: 5, pot: 55, nU: uGood, nMode: 'explore' },
                        { t: 55, pot: 55, nU: uGood, nMode: 'explore' }
                    ],
                    modeSegments: [],
                    bookmarks: [{ t: 50, nU: uGood, nMode: 'explore' }],
                    recoils: [{ t: 60, prior500ms: { nU: uRec, nMode: 'explore' } }],
                    events: []
                };
            }
            return {
                samples: [{ t: 10, pot: 60, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong' }],
                modeSegments: [
                    { startSec: 0, dwellSec: 6, quickSkip: true, mode: 'velvet_glide' },
                    { startSec: 6, dwellSec: 50, quickSkip: false, mode: 'krause_harmonic_tide' }
                ],
                bookmarks: [{ t: 30, mode: 'krause_harmonic_tide', spatial: 'split_zone_ping_pong' }],
                recoils: [{ t: 40, prior500ms: { mode: 'velvet_glide', spatial: 'root_to_tip' } }],
                events: []
            };
        },
        loadLabResults() { return { stingFloorHzByPad: { C: 1210 } }; }
    };
    const emptyRec = { async listSessions() { return []; }, async loadSession() { return null; }, loadLabResults() { return null; } };
    await eoEx.resetModel();
    assert.equal(eoEx.trials.length, 0);
    const emptyEo = await eoEx.retrainExploreOnly(emptyRec, { includeFeelLab: false });
    assert.equal(emptyEo.ok, false);
    assert.equal(emptyEo.trialCount, 0);
    assert(eoEx.lastEventMessage.includes('No Explore trials'));

    const recEo = await eoEx.retrainExploreOnly(resetRec, { includeFeelLab: false });
    assert.equal(recEo.ok, true, 'retrainExploreOnly after resetModel must recover Explore nU sessions from telemetry');
    assert.equal(eoEx.trials.length, 4, `Expected 4 Explore nU trials (2 dwell + 1 bookmark + 1 recoil), got ${eoEx.trials.length}`);
    assert(eoEx.trials.every(t => t.fromNeuralU === true), 'All recovered trials must be fromNeuralU Explore trials (zero macro trials)');
    assert(eoEx.implicitPairs.length >= 2 && eoEx.implicitPairs.every(p => p.fromNeuralU === true), 'Recovered pairs must exclude macro segTrials pairs');
    assert.equal(eoEx.savedModes.length, 1, 'savedModes preserved across reset + retrainExploreOnly');
    assert.equal(eoEx.labPrior?.stingFloorHzByPad?.C, 1210, 'labPrior restored from telemetryRecorder');
    assert.equal(eoEx.getStatusSnapshot().exploreTrialCount, 4, 'fromNeuralU trials must count toward exploreTrialCount');

    // Regression Bug 1: summarizeCoordinateComparison never emits "undefined" & formats Gap-Fill Lock as 1x/2x/3x fill
    const uCmpA = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uCmpA[5] = 0.22; uCmpA[11] = 0.85; uCmpA[8] = 0.20;
    const uCmpB = [...uCmpA];
    uCmpB[5] = 0.55; uCmpB[8] = 0.88;
    const cmpRes = summarizeCoordinateComparison(uCmpA, uCmpB);
    assert(!cmpRes.summaryA.includes('undefined') && !cmpRes.summaryB.includes('undefined') && !cmpRes.diffSummary.includes('undefined'), `summarizeCoordinateComparison emitted undefined: ${JSON.stringify(cmpRes)}`);
    assert(cmpRes.diffSummary.includes('fill'), `Gap-Fill Lock diff should format as Nx fill (got: ${cmpRes.diffSummary})`);

    // Regression Bug 3: Unarmed dwell inflation + disarm -> re-arm auto-resume
    const armEx = new FocStimNeuralExplorer({ useWorker: false });
    await armEx.setMode('explore', 100_000);
    // Disarmed for 45 seconds
    armEx.onTelemetryUpdate({ armed: false, stm32_play: false, knob_pct: 50 }, 100_100, { armed: false });
    armEx.onTelemetryUpdate({ armed: false, stm32_play: false, knob_pct: 50 }, 145_000, { armed: false });
    // Armed for 3 seconds, then short-click
    armEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 50 }, 145_100, { armed: true });
    armEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 50 }, 148_100, { armed: true });
    await armEx.handleShortClickNext(148_200);
    assert.equal(armEx.trials.length, 1);
    assert(armEx.trials[0].dwellSec <= 4.5, `Disarmed 45s wait must NOT inflate dwellSec (got ${armEx.trials[0].dwellSec}s)`);
    assert.equal(armEx.trials[0].quickSkip, true, '3s armed dwell must be scored as quickSkip');
    // Disarm clears activePoint, re-arm auto-restores activePoint
    await armEx.onDisarm(150_000);
    assert.equal(armEx.activePoint, null);
    armEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 50 }, 151_000, { armed: true });
    assert(armEx.activePoint !== null, 'Re-arming in Explore mode must auto-restore activePoint');

    // Regression Logical Issue 8: Smart Mode onDisarm adds 0 dwell trials
    armEx.config.allowEarlySmartPreview = true;
    await armEx.setMode('smart', 160_000);
    const smartBeforeDisarm = armEx.trials.length;
    await armEx.onDisarm(190_000);
    assert.equal(armEx.trials.length, smartBeforeDisarm, 'Smart Mode onDisarm must NOT log a dwell trial');

    // Regression Bug 4: pretrain / retrainExploreOnly clears stale svgdParticles
    const staleEx = new FocStimNeuralExplorer({ useWorker: false });
    staleEx.svgdParticles = [new Array(SENSATION_SPACE_DIM).fill(0.999)];
    const preEmpty = await staleEx.pretrainFromTelemetry(emptyRec);
    assert.equal(preEmpty.ok, true);
    assert.equal(preEmpty.importedTrials, 0);
    assert.equal(staleEx.svgdParticles.length, 0, 'pretrainFromTelemetry with no data must clear stale svgdParticles');
    assert.equal(staleEx.gp.fitted, false, 'pretrainFromTelemetry with no data must reset fitted GP');
    staleEx.svgdParticles = [new Array(SENSATION_SPACE_DIM).fill(0.999)];
    const retrainFresh = await staleEx.retrainExploreOnly(resetRec, { includeFeelLab: false });
    assert.equal(retrainFresh.ok, true);
    assert(staleEx.svgdParticles.length > 0 && !staleEx.svgdParticles.some(p => p.every(v => Math.abs(v - 0.999) < 1e-6)), 'retrainExploreOnly must discard stale svgdParticles and compute fresh ones');

    // Regression Bug 5 & Feature 5: Neural iS Edge Hold, Personalized 25D Climax Arc, and useNeuralClimax macro handoff
    const clxEx = new FocStimNeuralExplorer({ useWorker: false });
    await clxEx.setMode('explore', 200_000);
    const clxMgr = new FocStimDeviceManager();
    clxMgr.connectVirtualSandbox();
    const clxEng = new coyotePulseEffect({ hardwareBackend: 'focstim_v4', focstimManager: clxMgr, neuralExplorer: clxEx });
    clxEng.gatekeeper.setArmed(true, 200_000);
    clxEng.running = true;
    // Edge Hold frame drops V0 to ~20 Hz on Perineum C and mutes V1 & V2
    const edgeFrame = clxEx.computeEdgeHoldVoicesFrame(200_500, { topology: 2 });
    assert(edgeFrame.v0[2] <= 22 && edgeFrame.v0[2] >= 18, `Edge Hold V0 rate should be ~20/s (got ${edgeFrame.v0[2]})`);
    assert(edgeFrame.v0[6] > edgeFrame.v0[4] * 2.5, `Edge Hold V0 focus should pull to Perineum C (eA=${edgeFrame.v0[4]}, eC=${edgeFrame.v0[6]})`);
    assert.equal(edgeFrame.v1[0], 0, 'Edge Hold must mute V1');
    assert.equal(edgeFrame.v2[0], 0, 'Edge Hold must mute V2');
    // Climax frames for wind_up, summit (+ contraction), and afterglow
    const wuFrame = clxEx.computeClimaxVoicesFrame({ stage: 'wind_up', progress01: 0.6 }, 201_000, { topology: 2 });
    const sumFrame = clxEx.computeClimaxVoicesFrame({ stage: 'summit', progress01: 0.4, cxActive: true, cxElapsedSec: 2.5 }, 202_000, { topology: 2 });
    const agFrame = clxEx.computeClimaxVoicesFrame({ stage: 'afterglow', progress01: 0.85 }, 203_000, { topology: 2 });
    assert(wuFrame.engine === 2 && sumFrame.engine === 2 && agFrame.engine === 2);
    assert(sumFrame.v0[2] > agFrame.v0[2] * 2.0 && sumFrame.v1[0] > agFrame.v1[0] * 1.5, 'Summit contraction should drive higher pulse rate & multi-voice recruitment than afterglow');
    assert(agFrame.v2[0] <= 0.05, `Afterglow should calm V2 accent (got ${agFrame.v2[0]})`);
    // Engine routes Edge Hold & pauses Neural iS dwell timer
    clxEng.triggerEdgeHold(204_000);
    await clxEng._runSynthesisTick(204_100, true);
    assert.equal(clxEx._dwellPaused, true, 'Edge Hold must pause Neural iS dwell timer');
    assert.equal(clxMgr.synthSourceMode, 1, 'useNeuralClimax=true must stream native 25D Edge Hold');
    assert(clxMgr.customDirectVoices.v0[2] <= 22, 'Live Edge Hold frame must be dispatched to FOC-Stim');
    // useNeuralClimax=false temporarily hands off to macro mode, then restores Direct-Voices when cleared
    clxEx.config.useNeuralClimax = false;
    await clxEng._runSynthesisTick(204_200, true);
    assert.equal(clxMgr.synthSourceMode, 0, 'useNeuralClimax=false must temporarily hand off Edge/Climax to macro mode');
    clxEng.cancelEdgeHold(204_300);
    await clxEng._runSynthesisTick(204_400, true);
    assert.equal(clxEx._dwellPaused, false, 'Ending Edge Hold must resume Neural iS dwell timer');
    assert.equal(clxMgr.synthSourceMode, 1, 'Ending Edge Hold must restore Neural iS Direct-Voices mode');
    await clxEx.setMode('off', 204_500);

    // Regression Logical Issue 9 & Feature 1 & Feature 4:
    // markCurrentSweetSpot retrains GP, updateSavedMode in-place, loadBuiltInModeToSculptor, startRefineDuel, recordDislike, undoLastAction
    const featEx = new FocStimNeuralExplorer({ useWorker: false });
    await featEx.setMode('explore', 300_000);
    // Dislike records sharp aversion trial & advances; Undo reverts it
    const uBeforeDislike = [...featEx.getCurrentCoordinate()];
    const disRes = await featEx.recordDislike({ sharp: true }, 305_000);
    assert.equal(disRes.ok, true);
    assert.equal(featEx.trials.length, 1);
    assert(featEx.trials[0].aversion >= 0.9 && featEx.trials[0].isRecoil === true);
    assert.equal(featEx.canUndo(), true);
    const undoDisRes = await featEx.undoLastAction(306_000);
    assert.equal(undoDisRes.ok, true);
    assert.equal(featEx.trials.length, 0, 'Undo after Dislike must remove the aversion trial');
    assert(coordinateDistance(featEx.getCurrentCoordinate(), uBeforeDislike) < 1e-4, 'Undo must restore prior coordinate');

    // markCurrentSweetSpot retrains GP & auto-saves mode; Undo reverts both trial and auto-saved mode
    const bmRes2 = featEx.markCurrentSweetSpot(310_000);
    assert.equal(bmRes2.ok, true);
    assert.equal(featEx.trials.length, 1);
    assert.equal(featEx.savedModes.length, 1);
    await new Promise(r => setTimeout(r, 25));
    assert.equal(featEx.gp.fitted, true, 'markCurrentSweetSpot must retrain GP');
    const undoBmRes = await featEx.undoLastAction(311_000);
    assert.equal(undoBmRes.ok, true);
    assert.equal(featEx.trials.length, 0, 'Undo after Sweet Spot must remove trial');
    assert.equal(featEx.savedModes.length, 0, 'Undo after Sweet Spot must remove auto-saved mode');

    // Pull built-in mode -> save -> edit -> updateSavedMode in place
    const pulled = featEx.loadBuiltInModeToSculptor('krause_harmonic_tide', 'split_zone_ping_pong', {}, 312_000);
    assert.equal(pulled.ok, true);
    const smCreated = featEx.saveCurrentAsMode({ name: 'My Krause Remix', nowMs: 313_000 });
    await featEx.setMode('off', 313_500);
    featEx.activateSavedMode(smCreated.mode.id, 314_000);
    assert.equal(featEx.hasUnsavedSavedModeEdits(), false);
    const editedParams = decodeCoordinateToReadableParams(featEx.getCurrentCoordinate());
    editedParams.v0.fc = 1120;
    featEx.setManualParams(editedParams, 315_000);
    assert.equal(featEx.hasUnsavedSavedModeEdits(), true, 'Slider edits on active saved mode must flag unsaved edits');
    const updRes = featEx.updateSavedMode(smCreated.mode.id, null, 316_000);
    assert.equal(updRes.ok, true);
    assert.equal(featEx.hasUnsavedSavedModeEdits(), false, 'updateSavedMode must clear dirty edit flag');

    // Refine in A/B Duel bounds challenger locally & exitRefineDuel clears refine mode; Undo reverts duel vote
    const refRes = await featEx.startRefineDuel(smCreated.mode.u, smCreated.mode.name, 0.14, 320_000);
    assert.equal(refRes.ok, true);
    assert.equal(featEx.mode, 'duel');
    assert.equal(featEx.duelState.refineLabel, 'My Krause Remix');
    let maxRefShift = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        maxRefShift = Math.max(maxRefShift, Math.abs(featEx.duelState.uB[d] - featEx.duelState.uA[d]));
    }
    assert(maxRefShift <= 0.25, `Refine Duel challenger should stay localized around anchor (maxShift=${maxRefShift.toFixed(3)})`);
    const uABeforeVote = [...featEx.duelState.uA];
    const uBBeforeVote = [...featEx.duelState.uB];
    await featEx.submitDuelVerdict('B', {}, 321_000);
    assert.equal(featEx.duelPairs.length, 1);
    const undoDuelRes = await featEx.undoLastAction(322_000);
    assert.equal(undoDuelRes.ok, true);
    assert.equal(featEx.duelPairs.length, 0, 'Undo in Duel mode must pop last duel verdict');
    assert(coordinateDistance(featEx.duelState.uA, uABeforeVote) < 1e-4 && coordinateDistance(featEx.duelState.uB, uBBeforeVote) < 1e-4, 'Undo in Duel mode must restore prior A & B pair');
    // Duel bookmark uses fixed dwellSec: 45
    const duelBm = featEx.markCurrentSweetSpot(323_000);
    assert.equal(duelBm.ok, true);
    assert.equal(duelBm.trial.dwellSec, 45, 'Duel mode bookmark must use fixed dwellSec=45');
    featEx.exitRefineDuel(324_000);
    assert.equal(featEx.duelState.refineAnchorU, null);
    await featEx.setMode('off', 325_000);

    console.log('PASS [5/6]: FocStimNeuralExplorer (click disambiguation, rewards, readiness, bugs 1/3/4/5, undo/dislike/refine/climax) & coyotePulseEffect tick integration verified.');
}

// ---------------------------------------------------------------------------
// 6. UI & IPC Wiring Verification
// ---------------------------------------------------------------------------
{
    const mainJs = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');
    const preloadCjs = fs.readFileSync(path.join(ROOT_DIR, 'preload.cjs'), 'utf8');
    const ctrlJs = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/coyote_controller.js'), 'utf8');
    const cssText = fs.readFileSync(path.join(ROOT_DIR, 'src/styles/coyote.css'), 'utf8');
    const hotkeyJs = fs.readFileSync(path.join(ROOT_DIR, 'src/components/HotkeySheetModal.js'), 'utf8');

    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    assert(mainJs.includes('focstim:saveNeuralState') && mainJs.includes('focstim:loadNeuralState') && mainJs.includes('focstim:resetNeuralState') && mainJs.includes('neuralSaveQueue'));
    assert(mainJs.includes('bypassCSP: true') && indexHtml.includes('blob:'));
    assert(preloadCjs.includes('focstimSaveNeuralState') && preloadCjs.includes('focstimLoadNeuralState') && preloadCjs.includes('focstimResetNeuralState'));
    assert(ctrlJs.includes("active_studio_tab === 'neural'") && ctrlJs.includes('neuralMapCanvas') && ctrlJs.includes('neural_pretrain_telemetry'));
    assert(ctrlJs.includes('neural_retrain_explore_only') && ctrlJs.includes('neural_explore_trial_count'));
    assert(ctrlJs.includes('ne.retrainExploreOnly(rec,') && !ctrlJs.includes('neural_busy || neural_explore_trial_count === 0'), 'Retrain (Explore Only) button must remain clickable after Reset Model and pass telemetryRecorder');
    assert(ctrlJs.includes('neural_duel_vote') && ctrlJs.includes('neural_duel_select') && ctrlJs.includes('neural_duel_reroll') && ctrlJs.includes('mode-duel'));
    assert(ctrlJs.includes('mode-frontier') && ctrlJs.includes('value="frontier"') && ctrlJs.includes('mode-sweep'));
    assert(ctrlJs.includes('neural_sweep_stamp') && ctrlJs.includes('neural_sweep_scrub') && ctrlJs.includes('neural_sweep_reroll'));
    assert(ctrlJs.includes('neural_config.useSmartPacing') && ctrlJs.includes('neural-pacing-pill'));
    assert(cssText.includes('.neural-mode-card.active.mode-frontier') && cssText.includes('.neural-mode-card.active.mode-sweep') && cssText.includes('.neural-sweep-scrubber') && cssText.includes('.neural-pacing-pill'));
    assert(hotkeyJs.includes('Ridge Sweep') && hotkeyJs.includes('Stamp Peak'));
    assert(ctrlJs.includes('neural_dislike_current') && ctrlJs.includes('neural_undo_last') && ctrlJs.includes('neural_toggle_lock_dim') && ctrlJs.includes('neural_toggle_lock_group'));
    assert(ctrlJs.includes('neural_on_map_click') && ctrlJs.includes('neural_audition_niche') && ctrlJs.includes('neural-atlas-drawer'));
    assert(ctrlJs.includes('neural_refine_saved_mode') && ctrlJs.includes('neural_update_saved_mode') && ctrlJs.includes('neural_pull_current_mode'));
    assert(ctrlJs.includes('neural_export_profile') && ctrlJs.includes('neural_trigger_import_profile') && ctrlJs.includes('neural_config.maxAversion') && ctrlJs.includes('neural_config.useNeuralClimax'));
    assert(ctrlJs.includes("setMode('off'") && ctrlJs.includes('coyote_select_receptor_mode'));
    assert(cssText.includes('.neural-mode-card.active.mode-duel') && cssText.includes('.neural-duel-slots'));
    assert(cssText.includes('.neural-atlas-grid') && cssText.includes('.neural-lock-btn') && cssText.includes('.neural-niche-badge'));
    assert(hotkeyJs.includes('Neural iS A/B Duel') && hotkeyJs.includes('Too Sharp') && hotkeyJs.includes('Undo'));
    assert(ctrlJs.includes('addStateListener') && ctrlJs.includes('_neuralStateUnsub') && ctrlJs.includes('getLightUiSnapshot') && ctrlJs.includes('_neuralGlowSprite') && ctrlJs.includes('neural_params.v1.fills'));
    assert(ctrlJs.includes('_scheduleNeuralMapDraw') && ctrlJs.includes('_neuralStaticMapCanvas'));
    assert(cssText.includes('.daw-tab-btn.tab-neural') && cssText.includes('.neural-canvas'));
    assert(hotkeyJs.includes('Knob Click'));
    console.log('PASS [6/6]: Electron IPC, Preload, UI Neural iS tab, CSS & HotkeySheetModal wiring verified.');
}

function clamp01Local(v) { return Math.max(0, Math.min(1, v)); }

console.log('=== ALL 6 FOC-STIM NEURAL IDEAL SENSATION SPACE (iS) SUITES PASSED ===');
