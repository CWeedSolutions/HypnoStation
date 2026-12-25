/**
 * tests/focstim_section8_lab_telemetry.test.js
 * Comprehensive Verification Suite for FOC-Stim Section 8:
 *   1. Native C++ ESP32-S3 firmware: test_pad routing (0=all, 1=A, 2=B, 3=C, 4=AB, 5=BC, 6=AC, 7=3P Center w/ e=0.85),
 *      2 Hz Tap-to-Sync crisp 3.5-cycle Teardrop bursts, and `"lim":[charge_lim,carrier_adapt,rms_lim]` telemetry output.
 *   2. FocStimProtocol & FocStimDeviceManager: test_pad delta-encoding, `lim`/`stm` normalization, and RX gap / p99 tracking.
 *   3. FocStimSessionTelemetry & FocStimLabPresets: chronaxie solver, Stevens midpoint b solver, OLS knob adaptation slope,
 *      opt-in default=false, fast downward knob recoil 500 ms lookback markers, edge/climax kinematics & rebuild overshoot,
 *      mode dwell & <20s quick-skips, keyboard Sweet-Spot Bookmarks, Post-Session Rating Card persistence, and Blind Feel Lab tallies.
 *   4. UI & Hotkey wiring verification across coyote_controller.js, layout_editor.js, HotkeySheetModal.js, main.js, preload.cjs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCppTest as runNativeCppTest } from './helpers/nativeCppRunner.js';

import {
    encodeMacroJsonLine,
    parseFocStimLine,
    createDefaultFocStimTelemetry
} from '../src/services/FocStimProtocol.js';
import { FocStimDeviceManager } from '../src/services/FocStimDeviceManager.js';
import {
    FocStimSessionTelemetryRecorder,
    solveChronaxieUs,
    combinePerPadChronaxieUs,
    solveStevensExponentFromMidpoint,
    computeSlopePerMin
} from '../src/services/FocStimSessionTelemetry.js';
import {
    FEEL_LAB_MATCHUPS,
    constantQ0CurrentMa,
    createBlindPairAssignment,
    summarizeFeelLabRounds
} from '../src/services/FocStimLabPresets.js';
import {
    coyotePulseEffect,
    BUILT_IN_COYOTE_PRESETS,
    FOCSTIM_DEFAULT_ROTATION_POOL,
    FOCSTIM_DEFAULT_CENTER_BALANCE
} from '../src/effects/coyotePulseEffect.js';
import { STAGE_HOTKEY_GROUPS } from '../src/components/HotkeySheetModal.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FIRMWARE_DIR = path.join(ROOT_DIR, 'Firmware');

function runCppTest(name, cppSource) {
    return runNativeCppTest(name, cppSource, { includeDirs: [FIRMWARE_DIR], hostNativeTest: true });
}

console.log('=== Running FOC-Stim Section 8 (Lab Utilities & Opt-In Session Telemetry) Verification Suite ===');

// ---------------------------------------------------------------------------
// 1. Native C++ ESP32-S3 Firmware Verification (test_pad, 2 Hz Tap-to-Sync, lim telemetry)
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

        HypnoMacroStateFrame macro{};
        const char* jsA = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"power\\":60,\\"ceil\\":150,\\"test_hz\\":1600,\\"test_ma\\":20,\\"test_pps\\":50,\\"test_pad\\":1}";
        assert(parseJsonHypnoFrame(jsA, macro, gk));
        assert(macro.test_pad == 1u);

        ResolvedMultiOscTargets out{};
        uint32_t now_ms = 1000;
        for (int i = 0; i < 40; ++i) {
            now_ms += 10;
            gk.onMacroFrameReceived(macro, now_ms);
            synth.synthesizeTargets(macro, gk, now_ms, out);
        }
        // Pad A Glans focal: A=1.0, B=0.08, C=0.08
        assert(out.voices[0].electrodes[0] > 0.95f);
        assert(out.voices[0].electrodes[1] < 0.12f);
        assert(out.voices[0].electrodes[2] < 0.12f);
        assert(std::fabs(out.voices[0].carrier_freq_hz - 1600.0f) < 1.0f);

        // Midpoint BC (test_pad = 5): A=0.08, B=1.0, C=1.0
        macro.test_pad = 5u;
        macro.test_refresh_seq++;
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, out);
        assert(out.voices[0].electrodes[0] < 0.12f);
        assert(out.voices[0].electrodes[1] > 0.95f);
        assert(out.voices[0].electrodes[2] > 0.95f);

        // 3P Center (test_pad = 7): A=B=C=1.0 with carrier_ellipticity = 0.85
        macro.test_pad = 7u;
        macro.test_refresh_seq++;
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, out);
        assert(out.voices[0].electrodes[0] > 0.95f && out.voices[0].electrodes[1] > 0.95f && out.voices[0].electrodes[2] > 0.95f);
        assert(std::fabs(out.carrier_ellipticity - 0.85f) < 0.02f);

        // 2 Hz Tap-to-Sync on Pad A: crisp 3.5-cycle burst
        macro.test_pad = 1u;
        macro.test_pps = 2.0f;
        macro.test_refresh_seq++;
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, out);
        assert(std::fabs(out.voices[0].pulse_width_cycles - 3.5f) < 0.05f);

        // Regression Bug 1: 2 Hz Tap-to-Sync phase-locked to host iso_hz=2.0 / iso_ph peak (0.25 ON, 0.75 OFF)
        macro.iso_hz = 2.0f;
        macro.iso_phase_0_1 = 0.25f;
        macro.iso_phase_seq++;
        macro.test_refresh_seq++;
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, out);
        assert(out.voices[0].amplitude_amps > 0.010f);
        assert(out.master_body_current_amps > 0.010f);

        macro.iso_phase_0_1 = 0.75f;
        macro.iso_phase_seq++;
        macro.test_refresh_seq++;
        now_ms += 10;
        gk.onMacroFrameReceived(macro, now_ms);
        synth.synthesizeTargets(macro, gk, now_ms, out);
        assert(out.voices[0].amplitude_amps == 0.0f);
        assert(out.master_body_current_amps == 0.0f);

        // Regression Bug 6: Stopping test tone (test_hz=0, test_ma=0) clears stale test_pad back to 0
        const char* jsStop = "{\\"type\\":\\"macro\\",\\"test_hz\\":0,\\"test_ma\\":0}";
        assert(parseJsonHypnoFrame(jsStop, macro, gk));
        assert(macro.test_pad == 0u);

        // Headroom limit teleplots -> formatTelemetryJsonLine "lim":[charge,adapt,rms]
        BenchTelemetryStats stats{};
        FocstimNanopbDecoder::DecodedRpcFrame dec{};
        dec.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
        dec.which_payload = FocstimNanopbDecoder::kNotifDebugTeleplot;
        std::strcpy(dec.notif_teleplot_id, "mo_charge_limit_events");
        dec.notif_teleplot_val = 7.0f;
        processDecodedStm32Frame(dec, stats, 1000);
        std::strcpy(dec.notif_teleplot_id, "mo_carrier_adapt_events");
        dec.notif_teleplot_val = 12.0f;
        processDecodedStm32Frame(dec, stats, 1000);
        std::strcpy(dec.notif_teleplot_id, "mo_rms_limited_pulses");
        dec.notif_teleplot_val = 3.0f;
        processDecodedStm32Frame(dec, stats, 1000);

        char buf[1024];
        size_t len = formatTelemetryJsonLine(out, gk, stats, buf, sizeof(buf));
        assert(len > 100 && len < sizeof(buf));
        assert(std::strstr(buf, "\\"lim\\":[7,12,3]") != nullptr);
        assert(std::strstr(buf, "\\"e2\\":[2,") != nullptr);
        std::printf("ESP32_SEC8_OK len=%zu\\n", len);
        return 0;
    }
    `;
    const out = runCppTest('test_esp32_section8', cppSource);
    assert.ok(out.includes('ESP32_SEC8_OK'), `Unexpected C++ output: ${out}`);
    console.log(`PASS [1/5]: Native C++ ESP32-S3 test_pad (A/B/C/AB/BC/AC/Center), 2 Hz Teardrop & lim telemetry verified (${out}).`);
}

// ---------------------------------------------------------------------------
// 2. Protocol & DeviceManager Verification (test_pad, lim/stm normalization, RX jitter)
// ---------------------------------------------------------------------------
{
    const deltaState = { synced: {}, maxBytes: 480 };
    const line = encodeMacroJsonLine({
        armed: 1, topo: 2, power: 40, ceil: 100,
        test_hz: 1600, test_ma: 18, test_pps: 50, test_pad: 2
    }, { deltaState });
    const parsedFrame = JSON.parse(line);
    assert.equal(parsedFrame.test_pad, 2, 'test_pad must be encoded when test tone is active');

    const telemStr = '$HYPNO,telem,{"armed":true,"knob":[0.72,false],"skin_z":[[540,-90],[490,-75],[460,-65],[0,0]],"sys":[31.2,11.8,0.62,0.88,50.0],"lim":[5,9,2],"stm":[0.72,1.0,0.94,0.98,100,0,42.5,45.0]}\n';
    const res = parseFocStimLine(telemStr, createDefaultFocStimTelemetry());
    assert.equal(res.kind, 'telemetry');
    assert.equal(res.telemetry.charge_lim, 5);
    assert.equal(res.telemetry.carrier_adapt_lim, 9);
    assert.equal(res.telemetry.rms_lim, 2);
    assert.equal(res.telemetry.plan_scale_min, 0.94);
    assert.equal(res.telemetry.rms_scale_min, 0.98);
    assert.equal(res.telemetry.knob_pct, 72.0);

    // Virtual Sandbox test_pad & RX jitter tracking + Regression Bug 7 reset across reconnects
    const mgr = new FocStimDeviceManager({ topology: 2 });
    mgr.connectVirtualSandbox();
    await mgr.dispatchEngineTick({
        armed: true, topology: 2, power: 50, ceil: 120,
        testHz: 1100, testMa: 20, testPps: 2, testPad: 1
    });
    assert.ok(mgr.telemetry.rms_mA[0] > mgr.telemetry.rms_mA[1] * 5, 'test_pad=1 should concentrate RMS on Pad A');
    mgr._lastTelemRxMs = 123456;
    mgr._rxGapWindowMs = [12, 99, 45];
    await mgr.disconnect();
    assert.equal(mgr._lastTelemRxMs, 0, 'disconnect() must clear stale _lastTelemRxMs');
    assert.equal(mgr._rxGapWindowMs.length, 0, 'disconnect() must clear stale _rxGapWindowMs');
    mgr._lastTelemRxMs = 999999;
    mgr._rxGapWindowMs = [88];
    mgr.connectVirtualSandbox();
    assert.equal(mgr._lastTelemRxMs, 0, 'connectVirtualSandbox() must clear stale _lastTelemRxMs');
    assert.equal(mgr._rxGapWindowMs.length, 0, 'connectVirtualSandbox() must clear stale _rxGapWindowMs');
    console.log('PASS [2/5]: FocStimProtocol test_pad & lim/stm headroom telemetry + FocStimDeviceManager verified.');
}

// ---------------------------------------------------------------------------
// 3. Section 8.1 Math + Section 8.2 Opt-In Session Telemetry & Kinematics
// ---------------------------------------------------------------------------
{
    // 3A. Psychophysical math helpers
    // For true tau = 355 us: I_1600 / I_600 = (1600 + 1/(2*355e-6)) / (600 + 1/(2*355e-6)) = 3008.45 / 2008.45 = 1.4979
    const tauSolved = solveChronaxieUs(600, 15.0, 1600, 15.0 * 1.4979);
    assert.ok(tauSolved >= 350 && tauSolved <= 360, `Expected ~355 us, got ${tauSolved}`);

    const maAt1600 = constantQ0CurrentMa(1600, 600, 15.0, 355);
    assert.ok(Math.abs(maAt1600 - 22.47) < 0.15, `Expected ~22.47 mA, got ${maAt1600}`);

    // For true Stevens b = 2.0: boost = sqrt(2) = 1.4142
    const fit = solveStevensExponentFromMidpoint(20.0, 28.284);
    assert.ok(fit && Math.abs(fit.b - 2.0) < 0.05, `Expected b ~= 2.0, got ${JSON.stringify(fit)}`);

    // OLS knob slope: +3%/min over 120 s (50% -> 56%)
    const pts = Array.from({ length: 121 }, (_, s) => ({ tSec: s, val: 50 + (3.0 / 60.0) * s }));
    const slope = computeSlopePerMin(pts);
    assert.ok(Math.abs(slope - 3.0) < 0.05, `Expected +3.0%/min, got ${slope}`);

    // 3B. Blind Feel Lab randomization & scoreboard summary
    const rnd = createBlindPairAssignment(FEEL_LAB_MATCHUPS[0], () => 0.8); // swapped = true
    assert.equal(rnd.swapped, true);
    assert.equal(rnd.slot1.orig, 'B');
    assert.equal(rnd.slot2.orig, 'A');
    const summary = summarizeFeelLabRounds([
        { pairId: 'p1', pairName: 'Test Pair', labelA: 'Theta', labelB: 'Cont99', winnerOrig: 'A', tags: ['smoother'] },
        { pairId: 'p1', pairName: 'Test Pair', labelA: 'Theta', labelB: 'Cont99', winnerOrig: 'A', tags: ['deeper'] },
        { pairId: 'p1', pairName: 'Test Pair', labelA: 'Theta', labelB: 'Cont99', winnerOrig: 'tie', tags: [] }
    ]);
    assert.equal(summary[0].winsA, 2);
    assert.equal(summary[0].winsB, 0);
    assert.equal(summary[0].ties, 1);

    // 3C. Opt-In Session Telemetry Recorder lifecycle
    const memStore = new Map();
    const fakeStorage = {
        getItem: (k) => memStore.has(k) ? memStore.get(k) : null,
        setItem: (k, v) => memStore.set(k, String(v))
    };
    const rec = new FocStimSessionTelemetryRecorder({ storage: fakeStorage, sampleIntervalMs: 500 });
    assert.equal(rec.enabled, false, 'Session telemetry MUST be opt-in (off by default)');
    assert.equal(rec.startSession({}, 1000), null, 'Cannot start recording while opt-in is OFF');

    rec.setEnabled(true);
    const t0 = 100000;
    const sess = rec.startSession({ modeId: 'krause_harmonic_tide', topology: 2 }, t0);
    assert.ok(sess && rec.isRecording());

    // Simulate 12 s in krause_harmonic_tide (quick skip < 20s), then 40 s in theta_burst_spinal_windup with +2%/min creep + 1 fast knob recoil + 1 bookmark + 2 edges
    for (let s = 0; s <= 12; s += 0.5) {
        rec.recordTick({
            armed: true, receptorMode: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong',
            climaxStage: 'off', edgePhase: 'off', targetPower: 50, breathWave: 0.3, panX: 0, panY: 0.7,
            focstimTelemetry: { knob_pct: 60, master_mA: 24, skin_ohm: [580, 520, 490, 0], skin_react_ohm: [-80, -70, -60, 0], rms_mA: [12, 5, 11, 0], volt_util: 0.65, xfmr_util: 0.55, plan_scale_min: 1.0, rms_scale_min: 1.0, charge_lim: 0, carrier_adapt_lim: 0, rms_lim: 0, v0: { Hz: 55, fc: 860 }, v1: { Hz: 55, fc: 1550 } }
        }, t0 + s * 1000);
    }
    for (let s = 13; s <= 52; s += 0.5) {
        const isRecoil = (s >= 30 && s <= 31);
        const pot = isRecoil ? 46 : (60 + (s - 13) * (2.0 / 60.0)); // sudden -14.5% drop at t=30s!
        rec.recordTick({
            armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
            climaxStage: 'wind_up', edgePhase: 'off', targetPower: 55, breathWave: 0.8, panX: 0, panY: 0.9,
            focstimTelemetry: { knob_pct: pot, master_mA: 30, skin_ohm: [520, 480, 460, 0], skin_react_ohm: [-65, -60, -55, 0], rms_mA: [16, 6, 14, 0], volt_util: 0.82, xfmr_util: 0.70, plan_scale_min: 0.96, rms_scale_min: 1.0, charge_lim: 3, carrier_adapt_lim: 4, rms_lim: 0, v0: { Hz: 33, fc: 800 }, v1: { Hz: 75, fc: 1600 } }
        }, t0 + s * 1000);
    }
    const bm = rec.addSweetSpotBookmark({ receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong', character: 0.4, scrotumBCap: 0.45 }, t0 + 35000);
    assert.ok(bm && bm.mode === 'theta_burst_spinal_windup');

    rec.recordEvent('edge', { mode: 'theta_burst_spinal_windup' }, t0 + 40000);
    rec.recordEvent('edge', { mode: 'theta_burst_spinal_windup' }, t0 + 50000);

    const finished = await rec.finishSession('user_disarmed', t0 + 53000);
    assert.ok(finished && finished.summary);
    assert.equal(finished.summary.recoilCount, 1, 'Must detect exactly 1 fast downward knob recoil');
    assert.equal(finished.recoils[0].source, 'knob');
    assert.equal(finished.recoils[0].prior500ms.mode, 'theta_burst_spinal_windup');
    assert.equal(finished.summary.bookmarkCount, 1);
    assert.equal(finished.summary.edgeCount, 2);
    assert.equal(finished.summary.timeToFirstEdgeSec, 40);
    assert.deepEqual(finished.summary.interEdgeIntervalsSec, [10]);
    assert.equal(finished.summary.modeStats.krause_harmonic_tide.quickSkips, 1);
    assert.equal(finished.summary.headroom.chargeLimitDelta, 3);
    assert.equal(finished.summary.headroom.minPlanScale, 0.96);

    // Attach Post-Session Rating Card
    assert.ok(rec.getPendingRatingSession()?.id === finished.id);
    const rated = await rec.attachPostSessionRating(finished.id, {
        pleasure: 5, climaxDepth: 4, tags: ['great_flow'], notes: 'Theta-burst felt silky'
    });
    assert.equal(rated.rating.pleasure, 5);
    assert.equal(rated.rating.climaxDepth, 4);
    assert.equal(rec.getPendingRatingSession(), null);

    const listed = await rec.listSessions();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].rating.pleasure, 5);

    // Regression Bug 3: Automatic drops (afterglow landing, breather, edgeSurfInHold, <2s post-stage transition)
    // must NOT generate false-positive recoil markers!
    const tAuto = 300000;
    rec.startSession({ modeId: 'theta_burst_spinal_windup', topology: 2 }, tAuto);
    // Steady plateau at targetPower=70
    for (let s = 0; s <= 5; s += 0.5) {
        rec.recordTick({
            armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
            climaxStage: 'summit', edgePhase: 'off', targetPower: 70, breather: false, edgeSurfInHold: false,
            focstimTelemetry: { knob_pct: 60, master_mA: 30, skin_ohm: [500, 480, 460, 0], rms_mA: [12, 6, 11, 0] }
        }, tAuto + s * 1000);
    }
    // 1) Summit -> Afterglow landing drops targetPower 70 -> 30 automatically
    rec.recordTick({
        armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'afterglow', edgePhase: 'off', targetPower: 30, breather: false, edgeSurfInHold: false,
        focstimTelemetry: { knob_pct: 60, master_mA: 14, skin_ohm: [500, 480, 460, 0], rms_mA: [6, 3, 5, 0] }
    }, tAuto + 5500);
    // 2) Breather rest dip while off climax
    rec.recordTick({
        armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'off', edgePhase: 'off', targetPower: 70, breather: false, edgeSurfInHold: false,
        focstimTelemetry: { knob_pct: 60, master_mA: 30, skin_ohm: [500, 480, 460, 0], rms_mA: [12, 6, 11, 0] }
    }, tAuto + 10000);
    rec.recordTick({
        armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'off', edgePhase: 'off', targetPower: 25, breather: true, edgeSurfInHold: false,
        focstimTelemetry: { knob_pct: 60, master_mA: 10, skin_ohm: [500, 480, 460, 0], rms_mA: [4, 2, 4, 0] }
    }, tAuto + 10500);
    // 3) Autonomous Edge-Surf auto-hold drop
    rec.recordTick({
        armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'wind_up', edgePhase: 'off', targetPower: 75, breather: false, edgeSurfInHold: false,
        focstimTelemetry: { knob_pct: 60, master_mA: 30, skin_ohm: [500, 480, 460, 0], rms_mA: [12, 6, 11, 0] }
    }, tAuto + 15000);
    rec.recordTick({
        armed: true, receptorMode: 'theta_burst_spinal_windup', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'wind_up', edgePhase: 'off', targetPower: 42, breather: false, edgeSurfInHold: true,
        focstimTelemetry: { knob_pct: 60, master_mA: 16, skin_ohm: [500, 480, 460, 0], rms_mA: [6, 3, 6, 0] }
    }, tAuto + 15500);
    const autoFinished = await rec.finishSession('user_disarmed', tAuto + 16500);
    assert.equal(autoFinished.summary.recoilCount, 0, 'Automatic drops (afterglow, breather, edgeSurfInHold) must not trigger false recoil markers');

    // Regression: Modulated targetPower swings (e.g., 155 <-> 140) with steady baseTargetStrengthA must NOT trigger false slider recoils,
    // while genuine user slider drops (baseTargetStrengthA 150 -> 130) DO trigger; qUc fallback, wd/tickDt stats & groupId/partIndex linking work!
    const tMod = 340000;
    const modSess = rec.startSession({ modeId: 'pudendal_krause_climax_burst', topology: 2, tauUs: 355 }, tMod);
    assert.equal(modSess.groupId, autoFinished.groupId, 'Session starting within 10 min must inherit previous groupId');
    assert.equal(modSess.partIndex, (autoFinished.partIndex || 1) + 1, 'Session starting within 10 min must increment partIndex');
    for (let s = 0; s < 10; s += 0.5) {
        const modLvl = (Math.round(s * 2) % 2 === 0) ? 155 : 138; // -17 modulated swing every 0.5 s!
        rec.recordTick({
            armed: true, receptorMode: 'pudendal_krause_climax_burst', spatialMode: 'split_zone_ping_pong',
            climaxStage: 'off', edgePhase: 'off', targetPower: modLvl, baseTargetStrengthA: 150, tickDtMs: s === 5 ? 210 : 25,
            focstimTelemetry: { knob_pct: 78.6, master_mA: 25.0, q_uc: 0, wd_trip: s === 5, latch: false, v0: { Hz: 33, fc: 780 }, skin_ohm: [320, 310, 300, 0], rms_mA: [9, 4.5, 5, 0] }
        }, tMod + s * 1000);
    }
    const modSample0 = modSess.samples[0];
    assert.ok(modSample0.qUc > 1.5 && modSample0.qUc < 2.2, `Expected Weiss-Lapicque fallback qUc ~1.82 uC when ft.q_uc=0, got ${modSample0.qUc}`);
    assert.equal(modSess.recoils.length, 0, 'Modulated targetPower swings must NOT trigger false slider recoils');
    // Now simulate a genuine manual slider pull (baseTargetStrengthA 150 -> 130)
    rec.recordTick({
        armed: true, receptorMode: 'pudendal_krause_climax_burst', spatialMode: 'split_zone_ping_pong',
        climaxStage: 'off', edgePhase: 'off', targetPower: 130, baseTargetStrengthA: 130, tickDtMs: 25,
        focstimTelemetry: { knob_pct: 78.6, master_mA: 22.0, q_uc: 0, v0: { Hz: 33, fc: 780 }, skin_ohm: [320, 310, 300, 0], rms_mA: [8, 4, 4.5, 0] }
    }, tMod + 10500);
    const modFinished = await rec.finishSession('focstim_watchdog_latch', tMod + 11000);
    assert.equal(modFinished.summary.recoilCount, 1, 'Genuine manual baseTargetStrengthA drop must still trigger slider recoil');
    assert.equal(modFinished.recoils[0].source, 'slider');
    assert.equal(modFinished.summary.headroom.maxTickDtMs, 210);
    assert.equal(modFinished.summary.headroom.rendererStallCount, 1);
    assert.equal(modFinished.summary.headroom.wdTripSamples, 1);

    // Regression: Fast zero-clone { id, jsonText } IPC save + Live checkpointing + IPC failure fallback merge
    let seenIpcPayload = null;
    const fbStore = new Map();
    const fbRec = new FocStimSessionTelemetryRecorder({
        storage: { getItem: (k) => fbStore.get(k) ?? null, setItem: (k, v) => fbStore.set(k, String(v)) },
        electronAPI: {
            focstimSaveTelemetrySession: async (arg) => { seenIpcPayload = arg; return { ok: false, error: 'Simulated disk error' }; },
            focstimListTelemetrySessions: async () => [] // Disk empty!
        },
        sampleIntervalMs: 500,
        checkpointIntervalMs: 2000
    });
    fbRec.setEnabled(true);
    fbRec.startSession({ modeId: 'theta_burst_spinal_windup', topology: 2 }, 400000);
    fbRec.recordTick({ armed: true, receptorMode: 'theta_burst_spinal_windup', targetPower: 50, baseTargetStrengthA: 50, focstimTelemetry: { knob_pct: 55, master_mA: 20 } }, 400000);
    await fbRec._persistChain;
    assert.ok(seenIpcPayload && typeof seenIpcPayload.jsonText === 'string' && seenIpcPayload.id, 'persistSession must send pre-serialized { id, jsonText } to avoid IPC StructuredClone stalls');
    // Even BEFORE finishSession(), live checkpoint must have persisted & merged into listSessions()
    const cpList = await fbRec.listSessions();
    assert.equal(cpList.length, 1, 'Live checkpoint must persist on first sample and merge localStorage fallback even if disk IPC returns []');
    assert.ok(fbRec.lastPersistError.includes('Simulated disk error'), 'IPC error must be surfaced in lastPersistError');
    fbRec.flushBeforeUnload('window_unload', 406000);
    await fbRec._persistChain;
    assert.equal(fbRec.isRecording(), false, 'flushBeforeUnload() must finalize active session');
    console.log('PASS [3/5]: Section 8.1 psychophysical solvers & Blind Feel Lab + Section 8.2 Opt-In Telemetry, recoils, bookmarks & rating card verified.');
}

// ---------------------------------------------------------------------------
// 4. Engine Integration, Hotkeys & UI Wiring Verification
// ---------------------------------------------------------------------------
{
    const eng = new coyotePulseEffect();
    await eng.setHardwareBackend('focstim_v4');
    eng.focstimManager.connectVirtualSandbox();
    eng.setFocStimTestTone(1400, 18, 2, 1);
    assert.equal(eng._focstimTestPad, 1);
    assert.equal(eng._focstimTestPps, 2);

    // Regression Bug 1 (JS): Tap-to-Sync provider flows through _buildFocStimStateSnapshot with focstimIsoLeadMs trim
    eng.focstimIsoLeadMs = 50; // +50 ms at 2 Hz = +0.10 cycle lead
    eng.setFocStimSyncTestProvider(() => ({ hz: 2.0, phase01: 0.15, latencySec: 0 }));
    const syncSnap = eng._buildFocStimStateSnapshot(Date.now(), false);
    assert.equal(syncSnap.isoHz, 2.0);
    assert.ok(Math.abs(syncSnap.isoPh - 0.25) < 1e-6, `Expected isoPh=0.25 after +50ms trim, got ${syncSnap.isoPh}`);
    eng.setFocStimSyncTestProvider(null);

    // Regression Bug 2 (JS): disarmKeepConnected() and stop() must finalize active opt-in telemetry sessions
    const engStore = new Map();
    eng.sessionTelemetry = new FocStimSessionTelemetryRecorder({
        storage: { getItem: (k) => engStore.get(k) ?? null, setItem: (k, v) => engStore.set(k, String(v)) },
        sampleIntervalMs: 500
    });
    eng.setTelemetryRecordingEnabled(true);
    let finishedReason = null;
    eng.onSessionTelemetryFinished = (s) => { finishedReason = s?.endReason || null; };
    eng._ensureTelemetrySessionStarted(500000);
    assert.equal(eng.sessionTelemetry.isRecording(), true);
    await eng.disarmKeepConnected('user_disarmed', 506000);
    assert.equal(eng.sessionTelemetry.isRecording(), false, 'disarmKeepConnected() must finalize active telemetry session');
    assert.equal(finishedReason, 'user_disarmed');

    finishedReason = null;
    eng._ensureTelemetrySessionStarted(510000);
    assert.equal(eng.sessionTelemetry.isRecording(), true);
    eng.stop();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(eng.sessionTelemetry.isRecording(), false, 'stop() must finalize active telemetry session');
    assert.equal(finishedReason, 'effect_stopped');

    // Regression: Unexpected FOC-Stim disconnect while armed must disarm gatekeeper and finalize telemetry session
    finishedReason = null;
    eng.focstimManager.connectVirtualSandbox();
    eng.gatekeeper.setArmed(true, Date.now());
    eng.start();
    await new Promise(r => setTimeout(r, 40));
    assert.equal(eng.sessionTelemetry.isRecording(), true, 'Armed FOC-Stim tick must start opt-in telemetry');
    await eng.focstimManager.disconnect('cable_unplugged');
    await new Promise(r => setTimeout(r, 45));
    assert.equal(eng.gatekeeper.armed, false, 'FOC-Stim disconnect must disarm gatekeeper');
    assert.equal(eng.sessionTelemetry.isRecording(), false, 'FOC-Stim disconnect must finalize telemetry session');
    assert.equal(finishedReason, 'focstim_disconnected');
    eng.stop();

    // Verify B hotkey is documented in HotkeySheetModal
    const allHotkeys = STAGE_HOTKEY_GROUPS.flatMap(g => g.items.flatMap(i => i.keys));
    assert.ok(allHotkeys.includes('B'), 'HotkeySheetModal must list B Sweet-Spot Bookmark hotkey');

    // Verify UI & IPC strings exist cleanly across files
    const ctrlSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'coyote_controller.js'), 'utf8');
    assert.ok(ctrlSrc.includes("active_studio_tab === 'lab'"), 'coyote_controller must render Lab & Telemetry tab');
    assert.ok(ctrlSrc.includes('telem-rating-card'), 'coyote_controller must render Post-Session Rating Card modal');
    assert.ok(ctrlSrc.includes('focstim_bookmark_sweet_spot'), 'coyote_controller must wire B bookmark handler');

    const leSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'layout_editor.js'), 'utf8');
    assert.ok(leSrc.includes("k === 'b'") && leSrc.includes('focstim_bookmark_sweet_spot'), 'layout_editor must wire B bookmark hotkey');

    const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(ROOT_DIR, 'preload.cjs'), 'utf8');
    assert.ok(mainSrc.includes("focstim:saveTelemetrySession") && mainSrc.includes("shell.openPath"), 'main.js must provide telemetry IPC handlers with shell imported');
    assert.ok(preloadSrc.includes('focstimSaveTelemetrySession') && preloadSrc.includes('focstimOpenTelemetryFolder'), 'preload.cjs must expose telemetry IPC bridge');
    console.log('PASS [4/5]: Engine integration, B/1/2 hotkeys, UI Lab & Rating Card, and Electron IPC bridge verified.');
}

// ---------------------------------------------------------------------------
// 5. Telemetry-Driven Synthesis & Desensitization Protections Verification
//    (RMS-Equivalence Mode Gain Normalization, 3P Glans-Offload Breathers,
//     High-Power adapt_comp Auto-Pause, Climax Headroom Reserve & Plateau Dose Guard)
// ---------------------------------------------------------------------------
{
    const cppSourceP0 = `
    #define HOST_NATIVE_TEST 1
    #include <cstdio>
    #include <cstring>
    #include <cmath>
    #include <cassert>
    #include <algorithm>
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"

    using namespace focstim_hybrid;

    static void setupGatekeeper(EspSafetyGatekeeper& gk, float ceil_val) {
        gk.setStm32CapabilitiesVerified(true, true);
        gk.setStm32MultiOscCapability(true);
        gk.setCalibration(0.002f, 0.120f, true);
        gk.setUserLimit0_200(ceil_val, true);
    }

    static HypnoMacroStateFrame baseMacro(uint8_t mode_id, float power, float ceil_val) {
        HypnoMacroStateFrame m{};
        m.armed = true;
        m.event_flags = FLAG_ARMED;
        m.topology = TOPOLOGY_3P_STAR;
        m.stm32_output_mode = STM32_OUTPUT_MULTI_OSC_SUMMED;
        m.engine = 2u;
        m.receptor_mode_id = mode_id;
        m.spatial_mode_id = SPATIAL_SPLIT_ZONE_PING_PONG;
        m.target_power_0_200 = power;
        m.user_ceiling_0_200 = ceil_val;
        m.upward_slew_per_sec = 50.0f;
        m.character_0_1 = 0.0f;
        m.scrotum_b_cap = 0.45f;
        m.breath_enabled = false;
        m.anti_habituation_events_en = false;
        m.adapt_comp = false;
        m.climax_stage = CLIMAX_STAGE_0_PLATEAU;
        m.climax_boost_pct = 25.0f;
        m.rest_hold_s = 0.0f;
        m.rest_every_s = 60.0f;
        return m;
    }

    int main() {
        // ---- 5A: RMS-Equivalence Mode Gain Normalization ----
        // High-duty plateau mode (MODE_FRACTAL_OCEAN_DRIFT = stochastic_anti_habituation) must be attenuated
        // relative to Climax Wind-Up (1.0x), while low-duty MODE_ROOT_HOLD_TIP_SHIMMER stays unattenuated (1.0x).
        {
            MultiOscTargetSynthesizer synth;
            EspSafetyGatekeeper gk;
            setupGatekeeper(gk, 150.0f);
            ResolvedMultiOscTargets out{};
            uint32_t now_ms = 1000;

            HypnoMacroStateFrame mStoch = baseMacro(MODE_FRACTAL_OCEAN_DRIFT, 90.0f, 150.0f);
            for (int i = 0; i < 400; ++i) { // 4.0 s settle
                now_ms += 10;
                gk.onMacroFrameReceived(mStoch, now_ms);
                synth.synthesizeTargets(mStoch, gk, now_ms, out);
            }
            const float stoch_v0_amp = out.voices[0].amplitude_amps;
            // Theoretical unnormalized v0 amp for same q_level_uc at out.voices[0].carrier_freq_hz:
            const float tau = 355e-6f;
            const float kf_v0 = 2.0f * 3.14159265f * (out.voices[0].carrier_freq_hz + 0.5f / tau);
            const float unnorm_v0_amp = out.voices[0].amplitude_norm * (out.q_level_uc * 1e-6f) * kf_v0;
            const float stoch_ratio = (unnorm_v0_amp > 1e-6f) ? (stoch_v0_amp / unnorm_v0_amp) : 1.0f;
            assert(stoch_ratio < 0.88f && stoch_ratio >= 0.70f);

            // Switch to MODE_ROOT_HOLD_TIP_SHIMMER: low Glans duty (< 0.18) -> recovers back to ~1.00x
            HypnoMacroStateFrame mRoot = baseMacro(MODE_ROOT_HOLD_TIP_SHIMMER, 90.0f, 150.0f);
            for (int i = 0; i < 400; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(mRoot, now_ms);
                synth.synthesizeTargets(mRoot, gk, now_ms, out);
            }
            const float kf_root = 2.0f * 3.14159265f * (out.voices[0].carrier_freq_hz + 0.5f / tau);
            const float unnorm_root_amp = out.voices[0].amplitude_norm * (out.q_level_uc * 1e-6f) * kf_root;
            const float root_ratio = (unnorm_root_amp > 1e-6f) ? (out.voices[0].amplitude_amps / unnorm_root_amp) : 0.0f;
            assert(root_ratio > 0.96f);

            // Switch back to stochastic_anti_habituation, then enter Climax Wind-Up -> rms_norm unlocks to 1.00x!
            for (int i = 0; i < 300; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(mStoch, now_ms);
                synth.synthesizeTargets(mStoch, gk, now_ms, out);
            }
            const float pre_climax_amp = out.voices[0].amplitude_amps;
            HypnoMacroStateFrame mClimax = mStoch;
            mClimax.climax_stage = CLIMAX_STAGE_1_SPINAL_WINDUP;
            for (int i = 0; i < 300; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(mClimax, now_ms);
                synth.synthesizeTargets(mClimax, gk, now_ms, out);
            }
            assert(out.voices[0].amplitude_amps > pre_climax_amp * 1.15f);
            std::printf("RMS_NORM_OK stoch_ratio=%.3f root_ratio=%.3f climax_boost=%.3f\\n",
                        stoch_ratio, root_ratio, out.voices[0].amplitude_amps / pre_climax_amp);
        }

        // ---- 5B: 3P Glans-Offload Breather (40-48% recovery dip + Glans A offload + Perineum C warm) ----
        {
            MultiOscTargetSynthesizer synth;
            EspSafetyGatekeeper gk;
            setupGatekeeper(gk, 150.0f);
            ResolvedMultiOscTargets out{};
            uint32_t now_ms = 1000;

            HypnoMacroStateFrame m = baseMacro(MODE_KRAUSE_HARMONIC_TIDE, 90.0f, 150.0f);
            m.anti_habituation_events_en = true;
            m.rest_hold_s = 15.0f;
            m.rest_every_s = 60.0f;
            m.scrotum_b_cap = 0.45f;

            // Settle 5 s pre-breather
            for (int i = 0; i < 500; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gk, now_ms, out);
            }
            assert(!out.breather_active);
            const float pre_amp = out.voices[0].amplitude_amps;
            assert(pre_amp > 0.005f);

            // Step until breather activates (rest_every_s=60s * [0.8..1.2] = 48..72s)
            bool saw_breather = false;
            for (int i = 0; i < 8500; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gk, now_ms, out);
                if (out.breather_active) {
                    saw_breather = true;
                    break;
                }
            }
            assert(saw_breather);

            // Advance 4.0 s into hold phase (phase 1 ease-in is 3.0 s)
            for (int i = 0; i < 400; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gk, now_ms, out);
            }
            assert(out.breather_active);
            const float hold_ratio = out.voices[0].amplitude_amps / pre_amp;
            assert(hold_ratio >= 0.45f && hold_ratio <= 0.66f);
            // 3P Glans-Offload check on active voices
            bool checked_voice = false;
            for (int v = 0; v < 3; ++v) {
                if (out.voices[v].amplitude_norm > 0.01f) {
                    checked_voice = true;
                    assert(out.voices[v].electrodes[0] <= 0.45f); // Glans A offloaded (~0.35x)
                    assert(out.voices[v].electrodes[1] <= 0.46f); // Scrotum B capped
                    assert(out.voices[v].electrodes[2] >= 0.80f); // Perineum C held warm
                }
            }
            assert(checked_voice);
            std::printf("BREATHER_3P_OK hold_ratio=%.3f eA=%.2f eB=%.2f eC=%.2f\\n",
                        hold_ratio, out.voices[0].electrodes[0], out.voices[0].electrodes[1], out.voices[0].electrodes[2]);
        }

        // ---- 5C: High-Power adapt_comp Auto-Pause & Taper (u >= 0.70 stops creep) ----
        {
            auto runAdaptCheck = [](float power_val) -> float {
                MultiOscTargetSynthesizer synth;
                EspSafetyGatekeeper gk;
                setupGatekeeper(gk, 200.0f);
                ResolvedMultiOscTargets out{};
                uint32_t now_ms = 1000;
                HypnoMacroStateFrame m = baseMacro(MODE_ROOT_HOLD_TIP_SHIMMER, power_val, 200.0f);
                m.adapt_comp = true;
                m.jitter_enabled = false;
                // Settle 20 s at 100 Hz (kStreamDtSec = 0.010 s per tick) so gatekeeper soft-start + slew reaches steady state
                for (int i = 0; i < 2000; ++i) {
                    now_ms += 10;
                    gk.onMacroFrameReceived(m, now_ms);
                    synth.synthesizeTargets(m, gk, now_ms, out);
                }
                const float amp_start = out.voices[0].amplitude_amps;
                // Run 6 minutes (360 s = 36000 ticks) -> +0.5%/min gives ~+3.0% at low u, 0.0% at u >= 0.75
                for (int i = 0; i < 36000; ++i) {
                    now_ms += 10;
                    gk.onMacroFrameReceived(m, now_ms);
                    synth.synthesizeTargets(m, gk, now_ms, out);
                }
                return (amp_start > 1e-6f) ? (out.voices[0].amplitude_amps / amp_start) : 1.0f;
            };
            const float low_u_growth  = runAdaptCheck(90.0f);  // u = 0.45 -> adapt active
            const float high_u_growth = runAdaptCheck(160.0f); // u = 0.80 -> adapt paused & tapered to 0
            assert(low_u_growth > 1.020f);
            assert(high_u_growth < 1.003f);
            std::printf("ADAPT_TAPER_OK low_u=%.4f high_u=%.4f\\n", low_u_growth, high_u_growth);
        }

        // ---- 5D: Low Chronaxie Range (50..600 us, e.g. 87 us for A-beta genital fibers) ----
        {
            MultiOscTargetSynthesizer synth;
            EspSafetyGatekeeper gk;
            setupGatekeeper(gk, 150.0f);
            HypnoMacroStateFrame m = baseMacro(MODE_ROOT_HOLD_TIP_SHIMMER, 90.0f, 150.0f);
            const char* jsTau = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"topo\\":2,\\"engine\\":2,\\"power\\":90,\\"ceil\\":150,\\"tau_us\\":87}";
            assert(parseJsonHypnoFrame(jsTau, m, gk));
            assert(std::fabs(m.tau_us - 87.0f) < 0.5f);
            ResolvedMultiOscTargets out{};
            uint32_t now_ms = 1000;
            for (int i = 0; i < 200; ++i) {
                now_ms += 10;
                gk.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gk, now_ms, out);
            }
            assert(std::fabs(out.tau_s * 1e6f - 87.0f) < 0.5f);
            std::printf("LOW_TAU_OK tau_us=%.1f\\n", out.tau_s * 1e6f);
        }

        // ---- 5E: Breather Starvation Fix (50s valleys never starve breathers) & Plateau Climax-Mode Breathers ----
        {
            // (1) Live 8.33s breath wave -> 6-breath valley every 50s; rest_every_s=80s must STILL fire a breather!
            MultiOscTargetSynthesizer synth;
            EspSafetyGatekeeper gk;
            setupGatekeeper(gk, 150.0f);
            HypnoMacroStateFrame m = baseMacro(MODE_ROOT_HOLD_TIP_SHIMMER, 90.0f, 150.0f);
            m.breath_enabled = true;
            m.breath_period_s = 8.33f;
            m.afterglow_every_m_breaths = 6u;
            m.anti_habituation_events_en = true;
            m.rest_hold_s = 15.0f;
            m.rest_every_s = 80.0f;
            ResolvedMultiOscTargets out{};
            uint32_t now_ms = 1000;
            bool saw_valley = false, saw_breather = false;
            const float omega = 2.0f * 3.14159265f / 8.33f;
            for (int i = 0; i < 14000; ++i) { // 140 s
                now_ms += 10;
                const float ts = i * 0.010f;
                m.breath_wave = std::sin(omega * ts);
                m.breath_slope_dadt = omega * std::cos(omega * ts);
                gk.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gk, now_ms, out);
                if (out.in_afterglow_valley) saw_valley = true;
                if (out.breather_active) { saw_breather = true; break; }
            }
            assert(saw_valley);
            assert(saw_breather);

            // (2) Plateau Climax-class mode (MODE_PUDENDAL_KRAUSE_CLIMAX_BURST with climax_stage=OFF) must run breathers,
            //     and active Summit (CLIMAX_STAGE_2_LST_SUMMIT) must cancel breathers immediately!
            MultiOscTargetSynthesizer synth2;
            EspSafetyGatekeeper gk2;
            setupGatekeeper(gk2, 150.0f);
            HypnoMacroStateFrame mc = baseMacro(MODE_PUDENDAL_KRAUSE_CLIMAX_BURST, 90.0f, 150.0f);
            mc.anti_habituation_events_en = true;
            mc.rest_hold_s = 15.0f;
            mc.rest_every_s = 60.0f;
            uint32_t t2 = 1000;
            bool plateau_breather = false;
            for (int i = 0; i < 8500; ++i) {
                t2 += 10;
                gk2.onMacroFrameReceived(mc, t2);
                synth2.synthesizeTargets(mc, gk2, t2, out);
                if (out.breather_active) { plateau_breather = true; break; }
            }
            assert(plateau_breather);
            mc.climax_stage = CLIMAX_STAGE_2_LST_SUMMIT;
            t2 += 10;
            gk2.onMacroFrameReceived(mc, t2);
            synth2.synthesizeTargets(mc, gk2, t2, out);
            assert(!out.breather_active);
            std::printf("BREATHER_STARV_CLIMAX_OK\\n");
        }

        // ---- 5F: Peel Guard Drive-Vector Re-Baselining (pan/mode shift no false trip; real peel still trips) ----
        {
            MultiOscTargetSynthesizer synth;
            HypnoMacroStateFrame m = baseMacro(MODE_PUDENDAL_KRAUSE_CLIMAX_BURST, 120.0f, 150.0f);
            m.peel_guard_en = true;
            float r_base[4] = {318.0f, 405.0f, 366.0f, 0.0f};
            float x_base[4] = {-180.0f, -210.0f, -240.0f, 0.0f};
            float rms_base[4] = {0.0081f, 0.0054f, 0.0083f, 0.0f};
            // Warm up 5 s at pan_y = 0
            for (int i = 0; i < 500; ++i) {
                synth.stepImpedanceGuard(m, true, r_base, x_base, rms_base, 0.01f);
            }
            assert(synth.getPadContactMonitor().peel_state[0] == 0);

            // Simulate Frag 4 t=2009.8s pan jump (pan_y 0 -> 0.8) + +32% apparent |Z_A| & -20% |Z_B,Z_C|
            m.spatial_pan_y = 0.8f;
            float r_pan[4] = {425.0f, 315.0f, 305.0f, 0.0f};
            float x_pan[4] = {-240.0f, -165.0f, -210.0f, 0.0f};
            float rms_pan[4] = {0.0105f, 0.0053f, 0.0053f, 0.0f};
            for (int i = 0; i < 300; ++i) { // 3.0 s re-baseline settle
                synth.stepImpedanceGuard(m, true, r_pan, x_pan, rms_pan, 0.01f);
                assert(synth.getPadContactMonitor().peel_state[0] == 0);
            }
            // Now simulate a REAL Pad A peel (+35% jump on Pad A while B & C stay steady)
            float r_peel[4] = {575.0f, 315.0f, 305.0f, 0.0f};
            float x_peel[4] = {-325.0f, -165.0f, -210.0f, 0.0f};
            for (int i = 0; i < 120; ++i) { // 1.2 s persistence
                synth.stepImpedanceGuard(m, true, r_peel, x_peel, rms_pan, 0.01f);
            }
            assert(synth.getPadContactMonitor().peel_state[0] == 1);
            assert(synth.getPadContactMonitor().peel_gain[0] < 0.85f);
            std::printf("PEEL_REBASE_OK gainA=%.2f\\n", synth.getPadContactMonitor().peel_gain[0]);
        }
        return 0;
    }
    `;
    const outP0 = runCppTest('test_esp32_p0_protections', cppSourceP0);
    assert.ok(
        outP0.includes('RMS_NORM_OK') &&
        outP0.includes('BREATHER_3P_OK') &&
        outP0.includes('ADAPT_TAPER_OK') &&
        outP0.includes('LOW_TAU_OK') &&
        outP0.includes('BREATHER_STARV_CLIMAX_OK') &&
        outP0.includes('PEEL_REBASE_OK'),
        `Unexpected C++ P0 output: ${outP0}`
    );

    // JS Body Curve Lab Fixes: Low Chronaxie (50..600 us), 3P Center Stevens Solver & Q0 700 Hz Anchor Preservation
    assert.equal(solveChronaxieUs(600, 19.0, 1600, 22.0), 87, 'Pad A Body Curve match (19/22 mA) must solve to 87 us');
    assert.equal(solveChronaxieUs(600, 17.0, 1600, 19.0), 63, 'Pad B Body Curve match (17/19 mA) must solve to 63 us');
    assert.equal(solveChronaxieUs(600, 20.0, 1600, 24.0), 114, 'Pad C Body Curve match (20/24 mA) must solve to 114 us');
    const sweepMa87 = constantQ0CurrentMa(1600, 600, 19.0, 87);
    assert.ok(Math.abs(sweepMa87 - 22.0) < 0.25, `Expected constantQ0CurrentMa at tau=87 us to be ~22.0 mA, got ${sweepMa87}`);
    const fitBC = solveStevensExponentFromMidpoint(24.0, 29.0, false);
    assert.ok(fitBC && Math.abs(fitBC.b - 1.37) < 0.05 && Math.abs(fitBC.centerBalance - 0.107) < 0.01);
    const fitCenter = solveStevensExponentFromMidpoint(27.0, 26.0, true);
    assert.ok(fitCenter && fitCenter.centerBalance >= 0.05 && fitCenter.centerBalance <= 0.10, `3P Center match (27/26 mA) must solve cleanly, got ${JSON.stringify(fitCenter)}`);
    const macroLowTau = JSON.parse(encodeMacroJsonLine({ armed: 1, topo: 2, power: 80, ceil: 150, tau_us: 87 }));
    assert.equal(macroLowTau.tau_us, 87, 'encodeMacroJsonLine must preserve low chronaxie tau_us=87 without clamping to 200');

    // JS Engine: Climax Headroom Reserve + Plateau Dose Guard + Persistence + Tau Q0-Anchor Invariance
    const engP0 = new coyotePulseEffect();
    await engP0.setHardwareBackend('focstim_v4');
    engP0.focstimManager.connectVirtualSandbox();
    engP0.powerModMode = 'off';
    engP0.gatekeeper.setLimitLocked(false);
    engP0.gatekeeper.setUserLimit('A', 150);
    engP0.setBaseTargetStrengthA(150);
    engP0.gatekeeper.setArmed(true, 100000);
    engP0.setFocStimEspSettings({ climax_reserve_pct: 15, dose_guard_en: true, adapt_comp: true });

    // Changing tau_us from 355 -> 95 must preserve exact 700 Hz reference current of stored Q0 anchors
    engP0.setFocStimEspSettings({ tau_us: 355, q_det: 0.80, q_comf: 1.60, q_max: 2.50 });
    const i700Before = engP0.focstimQMax * 1e-6 * 2 * Math.PI * (700 + 0.5 / (355e-6)) * 1000;
    // Simulate full UI settings push (where old q_* values are echoed alongside new tau_us)
    engP0.setFocStimEspSettings({ tau_us: 95, q_det: 0.80, q_comf: 1.60, q_max: 2.50 });
    assert.equal(engP0.focstimTauUs, 95);
    const i700After = engP0.focstimQMax * 1e-6 * 2 * Math.PI * (700 + 0.5 / (95e-6)) * 1000;
    assert.ok(Math.abs(i700Before - i700After) < 0.25, `Changing tau_us must preserve 700 Hz current: before=${i700Before.toFixed(2)} mA, after=${i700After.toFixed(2)} mA`);
    engP0.setFocStimEspSettings({ tau_us: 355, q_det: 0, q_comf: 0, q_max: 0 });

    const snapPlateau = engP0._buildFocStimStateSnapshot(100000, false);
    assert.equal(snapPlateau.power, 127.5, 'Plateau power must be clamped by 15% Climax Headroom Reserve (150 * 0.85 = 127.5)');
    assert.equal(engP0.getGlansDoseSnapshot(100000).reserveActive, true);
    assert.equal(engP0.getGlansDoseSnapshot(100000).plateauCeil, 127.5);

    // Entering Climax unlocks 100% of Hard Ceiling
    engP0.startClimaxEscalation({}, 101000);
    const snapClimax = engP0._buildFocStimStateSnapshot(101100, false);
    assert.equal(snapClimax.power, 150, 'Climax stage must unlock full 100% Hard Ceiling above plateau reserve');
    assert.equal(engP0.getGlansDoseSnapshot(101100).reserveActive, false);
    engP0.stopClimaxEscalation(102000);

    // Plateau Dose Guard & cumulative Glans A RMS dose tracker
    engP0.resetGlansDoseTracker(200000);
    assert.equal(engP0.getGlansDoseSnapshot(200000).fatigueLevel, 'fresh');
    engP0.focstimManager.telemetry.rms_mA = [12.0, 4.0, 6.0, 0];
    engP0.focstimManager.telemetry.knob_pct = 58.0;
    for (let s = 1; s <= 1800; s++) { // 30 minutes at 12 mA Glans RMS -> 360 mA*min & 10m avg 12 mA
        engP0._updateGlansDoseTracker(200000 + s * 1000, true);
    }
    const doseSnap = engP0.getGlansDoseSnapshot(200000 + 1800 * 1000);
    assert.ok(doseSnap.glansDoseMaMin >= 355 && doseSnap.glansDoseMaMin <= 365, `Expected ~360 mA*min, got ${doseSnap.glansDoseMaMin}`);
    assert.equal(doseSnap.rolling10mGlansRmsMa, 12.0);
    assert.equal(doseSnap.fatigueLevel, 'saturated');
    assert.equal(doseSnap.adaptPausedByGuard, true);
    const snapGuarded = engP0._buildFocStimStateSnapshot(200000 + 1800 * 1000, false);
    assert.equal(snapGuarded.adaptComp, 0, 'Plateau Dose Guard must pause adaptComp when Glans fatigue is elevated/saturated');

    // Disabling Dose Guard re-enables adaptComp
    engP0.setFocStimEspSettings({ dose_guard_en: false });
    const snapUnguarded = engP0._buildFocStimStateSnapshot(200000 + 1800 * 1000, false);
    assert.equal(snapUnguarded.adaptComp, 1, 'Disabling Plateau Dose Guard must allow adaptComp again');

    // Export / Apply settings round-trip + manual dose reset
    const exported = engP0.exportPresetSettings();
    assert.equal(exported.focstim_climax_reserve_pct, 15);
    assert.equal(exported.focstim_dose_guard_en, false);
    engP0.applyPresetSettings({ focstim_climax_reserve_pct: 20, focstim_dose_guard_en: true });
    assert.equal(engP0.focstimClimaxReservePct, 20);
    assert.equal(engP0.focstimDoseGuardEn, true);
    engP0.resetGlansDoseTracker(3000000);
    assert.equal(engP0.getGlansDoseSnapshot(3000000).glansDoseMaMin, 0);
    assert.equal(engP0.getGlansDoseSnapshot(3000000).fatigueLevel, 'fresh');

    // UI wiring check in coyote_controller.js
    const ctrlSrcP0 = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'coyote_controller.js'), 'utf8');
    assert.ok(ctrlSrcP0.includes('focstim_climax_reserve_pct'), 'coyote_controller must wire Climax Headroom Reserve slider');
    assert.ok(ctrlSrcP0.includes('focstim_dose_guard_en'), 'coyote_controller must wire Plateau Dose Guard checkbox');
    assert.ok(ctrlSrcP0.includes('focstim_reset_glans_dose'), 'coyote_controller must wire Glans dose reset control');
    assert.ok(ctrlSrcP0.includes('focstim_dose.fatigueLevel'), 'coyote_controller must render live Glans fatigue indicator');
    assert.ok(ctrlSrcP0.includes('min="50" max="600" step="5" v-model.number="focstim_tau_us"'), 'coyote_controller must expose 50–600 us Chronaxie tau slider');

    console.log(`PASS [5/6]: Telemetry-driven P0 protections verified (${outP0.replace(/\r?\n/g, ' | ')}).`);
}

// ---------------------------------------------------------------------------
// 6. Calibration Fixes: High-Hz Test-Tone Charge Ceiling, Per-Pad Tau Combine,
//    Layout Editor v3 Settings Preservation, anti_hab Default & Breather/Valley Telemetry
// ---------------------------------------------------------------------------
{
    // 6A. Native C++ ESP32 verification: 1600 Hz & 2000 Hz test tones use charge-equivalent ceiling q_cap * kf(test_hz)
    const cppS5 = `
    #include <cassert>
    #include <cmath>
    #include <cstdio>
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    using namespace focstim_hybrid;

    int main() {
        EspSafetyGatekeeper gk;
        gk.setStm32CapabilitiesVerified(true, true);
        gk.setStm32MultiOscCapability(true);
        gk.setCalibration(0.002f, 0.080f, true);
        gk.setUserLimit0_200(150.0f, true);

        MultiOscTargetSynthesizer synth;
        HypnoMacroStateFrame m{};
        m.armed = true;
        m.event_flags = FLAG_ARMED;
        m.engine = 2;
        m.topology = TOPOLOGY_3P_STAR;
        m.receptor_mode_id = MODE_ROOT_HOLD_TIP_SHIMMER;
        m.user_ceiling_0_200 = 150.0f;
        m.target_power_0_200 = 50.0f;
        m.tau_us = 107.0f; // Fast chronaxie benchmark on Pad B
        // Set q_max so 1000 Hz ceiling is ~25.6 mA: kf(1000) = 2*pi*(1000 + 0.5/107e-6) = 35644.1 -> q_cap = 0.0256 / 35644.1 = 0.7182 uC
        m.q_det_uc = 0.15f;
        m.q_comf_uc = 0.45f;
        m.q_max_uc = 0.7182f;
        m.q_comf_pos_0_200 = 75.0f;
        m.q_max_pos_0_200 = 150.0f;

        // Play 1600 Hz test tone at 28.0 mA on Pad C: at 1600 Hz, same q_cap = 0.7182 uC allows ~28.31 mA (> 25.6 mA)!
        m.test_hz = 1600.0f;
        m.test_ma = 28.0f;
        m.test_pps = 50.0f;
        m.test_pad = 3;
        m.test_refresh_seq = 1;

        ResolvedMultiOscTargets out{};
        for (int i = 0; i < 160; ++i) {
            uint32_t now_ms = 1000 + i * 10;
            m.test_refresh_seq++;
            gk.onMacroFrameReceived(m, now_ms);
            synth.synthesizeTargets(m, gk, now_ms, out);
        }
        const float delivered_1600_ma = out.master_body_current_amps * 1000.0f;
        const float ceil_1600_ma = out.hard_ceiling_amps * 1000.0f;
        assert(delivered_1600_ma >= 27.9f && delivered_1600_ma <= 28.1f);
        assert(ceil_1600_ma >= 28.1f && ceil_1600_ma <= 28.6f);

        // Requesting 90 mA must still be strictly bounded by charge-equivalent ceiling (~28.3 mA) and <= Max Cal (80 mA)
        m.test_ma = 90.0f;
        for (int i = 0; i < 160; ++i) {
            uint32_t now_ms = 2600 + i * 10;
            m.test_refresh_seq++;
            gk.onMacroFrameReceived(m, now_ms);
            synth.synthesizeTargets(m, gk, now_ms, out);
        }
        const float clamped_1600_ma = out.master_body_current_amps * 1000.0f;
        assert(clamped_1600_ma >= 28.1f && clamped_1600_ma <= 28.6f);

        std::printf("S5_TEST_CEIL_OK deliv=%.2f ceil1600=%.2f clamped=%.2f\\n",
                    delivered_1600_ma, ceil_1600_ma, clamped_1600_ma);
        return 0;
    }
    `;
    const outS5 = runCppTest('test_esp32_s5_fixes', cppS5);
    assert.ok(outS5.includes('S5_TEST_CEIL_OK'), `Unexpected C++ calibration regression output: ${outS5}`);

    // 6B. Per-pad chronaxie combination helper (median for 3 pads protects against single outlier)
    assert.equal(combinePerPadChronaxieUs({}), null);
    assert.equal(combinePerPadChronaxieUs({ A: 87 }), 87);
    assert.equal(combinePerPadChronaxieUs({ A: 87, B: 107 }), 97);
    assert.equal(combinePerPadChronaxieUs({ A: 87, B: 107, C: 127 }), 107);
    assert.equal(combinePerPadChronaxieUs({ A: 87, B: 107, C: 288 }), 107, '3-pad median must resist a single outlier pad');

    // 6C. Protocol parsing of breather (e2[3]) and valley (events[3]) + Telemetry meta/sample observability
    const telemBV = '$HYPNO,telem,{"armed":true,"events":[0,0,0,1],"e2":[2,1.25,2.50,1,-1],"knob":[0.45,false]}\n';
    const parsedBV = parseFocStimLine(telemBV, createDefaultFocStimTelemetry());
    assert.equal(parsedBV.telemetry.breather, true, 'parseFocStimLine must parse e2[3] into telemetry.breather');
    assert.equal(parsedBV.telemetry.valley, true, 'parseFocStimLine must parse events[3] into telemetry.valley');

    const memStoreS5 = new Map();
    const fakeStoreS5 = {
        getItem: (k) => memStoreS5.has(k) ? memStoreS5.get(k) : null,
        setItem: (k, v) => memStoreS5.set(k, String(v))
    };
    const recS5 = new FocStimSessionTelemetryRecorder({ storage: fakeStoreS5, sampleIntervalMs: 500 });
    recS5.setEnabled(true);
    const sessS5 = recS5.startSession({
        modeId: 'sacral_reflex_driver',
        tauUs: 107,
        antiHab: true,
        restS: 30,
        restEveryS: 150,
        afterglowM: 6,
        adaptComp: true,
        climaxReservePct: 15,
        doseGuardEn: true,
        centerBalance: 0.064,
        scrotumBCap: 0.45
    }, 500000);
    assert.equal(sessS5.meta.antiHab, true);
    assert.equal(sessS5.meta.restS, 30);
    assert.equal(sessS5.meta.restEveryS, 150);
    assert.equal(sessS5.meta.afterglowM, 6);
    assert.equal(sessS5.meta.climaxReservePct, 15);
    assert.equal(sessS5.meta.doseGuardEn, true);
    assert.equal(sessS5.meta.centerBalance, 0.064);
    recS5.recordTick({
        armed: true, receptorMode: 'sacral_reflex_driver', targetPower: 40, breather: true, valley: false,
        focstimTelemetry: { knob_pct: 40, master_mA: 18, breather: true, valley: false, v0: { Hz: 34, fc: 800 } }
    }, 500000);
    recS5.recordTick({
        armed: true, receptorMode: 'sacral_reflex_driver', targetPower: 40, breather: false, valley: true,
        focstimTelemetry: { knob_pct: 40, master_mA: 18, breather: false, valley: true, v0: { Hz: 34, fc: 800 } }
    }, 500600);
    assert.equal(sessS5.samples.length, 2);
    assert.equal(sessS5.samples[0].br, 1);
    assert.equal(sessS5.samples[0].val, 0);
    assert.equal(sessS5.samples[1].br, 0);
    assert.equal(sessS5.samples[1].val, 1);

    // 6D. Structural regression guards in coyote_controller.js & layout_editor.js
    const ctrlSrcS5 = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'coyote_controller.js'), 'utf8');
    const layoutSrcS5 = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'layout_editor.js'), 'utf8');
    assert.ok(ctrlSrcS5.includes('es.anti_hab !== undefined ? Boolean(es.anti_hab) : true'), 'coyote_controller must default missing anti_hab to true');
    assert.ok(ctrlSrcS5.includes('labBcTauClampWarning'), 'coyote_controller must warn and solve with actual delivered mA on test clamp');
    assert.ok(ctrlSrcS5.includes('combinePerPadChronaxieUs'), 'coyote_controller must combine per-pad chronaxie estimates');
    assert.ok(layoutSrcS5.includes('es.anti_hab !== undefined ? Boolean(es.anti_hab) : true'), 'layout_editor must default missing anti_hab to true');
    assert.ok(layoutSrcS5.includes('climax_reserve_pct:') && layoutSrcS5.includes('dose_guard_en:') && layoutSrcS5.includes('rest_s:'),
        'layout_editor _focstimEspSettingsFromState must preserve all v3 fields');
    assert.ok(layoutSrcS5.includes("localStorage.getItem('focstim_v4_esp_settings')"),
        'layout_editor layout load must merge over existing saved focstim_v4_esp_settings instead of wiping calibration');

    console.log(`PASS [6/7]: High-Hz charge ceiling & calibration fixes verified (${outS5.trim()}).`);
}

// ---------------------------------------------------------------------------
// 7. Proposals A, B, C & E: Automatic Boot Repair, Per-Pad Differential Chronaxie (tau_p),
//    CSP Worker Unlock + Layout HUD Throttle, and Split-Zone Sweet-Spot Continuity
// ---------------------------------------------------------------------------
{
    // 7A. Native C++ ESP32 verification: per-pad tau_p [87, 107, 120] + seamless Split-Zone crossfade
    const cppABCE = `
    #define HOST_NATIVE_TEST 1
    #include <cassert>
    #include <cmath>
    #include <cstdio>
    #include <cstring>
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    using namespace focstim_hybrid;

    int main() {
        EspSafetyGatekeeper gk;
        gk.setStm32CapabilitiesVerified(true, true);
        gk.setStm32MultiOscCapability(true);
        gk.setCalibration(0.002f, 0.100f, true);
        gk.setUserLimit0_200(150.0f, true);

        // Verify JSON parser accepts tau_p array
        HypnoMacroStateFrame parsed{};
        uint32_t nan_rej = 0;
        const char* line = "{\\"type\\":\\"macro\\",\\"armed\\":1,\\"topo\\":2,\\"power\\":80,\\"ceil\\":150,\\"tau_us\\":107,\\"tau_p\\":[87,107,120]}";
        assert(parseJsonHypnoFrame(line, parsed, gk, nullptr, CommandOrigin::USB_SERIAL, &nan_rej));
        assert(std::fabs(parsed.tau_pad_us[0] - 87.0f) < 0.1f);
        assert(std::fabs(parsed.tau_pad_us[1] - 107.0f) < 0.1f);
        assert(std::fabs(parsed.tau_pad_us[2] - 120.0f) < 0.1f);

        // Compare Glans A shimmer (v1 @ 1600 Hz) with global tau=120 vs per-pad tau_p=[87,107,120] (700 Hz anchored):
        // Faster Glans A chronaxie (87 us) must deliver LOWER (smoother) 1600 Hz current than 120 us at the same 700 Hz level!
        auto runMode = [&](float tauA, float tauB, float tauC) {
            MultiOscTargetSynthesizer synth;
            EspSafetyGatekeeper gkLocal;
            gkLocal.setStm32CapabilitiesVerified(true, true);
            gkLocal.setStm32MultiOscCapability(true);
            gkLocal.setCalibration(0.002f, 0.100f, true);
            gkLocal.setUserLimit0_200(150.0f, true);
            HypnoMacroStateFrame m{};
            m.armed = true;
            m.event_flags = FLAG_ARMED;
            m.engine = 2;
            m.topology = TOPOLOGY_3P_STAR;
            m.spatial_mode_id = SPATIAL_SPLIT_ZONE_PING_PONG;
            m.receptor_mode_id = MODE_ROOT_HOLD_TIP_SHIMMER;
            m.user_ceiling_0_200 = 150.0f;
            m.target_power_0_200 = 80.0f;
            m.upward_slew_per_sec = 50.0f;
            m.breath_enabled = false;
            m.anti_habituation_events_en = false;
            m.tau_us = 120.0f;
            m.tau_pad_us[0] = tauA;
            m.tau_pad_us[1] = tauB;
            m.tau_pad_us[2] = tauC;
            ResolvedMultiOscTargets out{};
            for (int i = 0; i < 400; ++i) {
                uint32_t now_ms = 1000 + i * 10;
                gkLocal.onMacroFrameReceived(m, now_ms);
                synth.synthesizeTargets(m, gkLocal, now_ms, out);
            }
            return out;
        };
        const ResolvedMultiOscTargets outGlobal120 = runMode(0.0f, 0.0f, 0.0f);
        const ResolvedMultiOscTargets outDiffPad   = runMode(87.0f, 107.0f, 120.0f);
        assert(outDiffPad.voices[1].amplitude_amps < outGlobal120.voices[1].amplitude_amps * 0.985f);
        // Perineum C anchor (v0 @ 780 Hz) stays nearly identical (within 2%)
        assert(std::fabs(outDiffPad.voices[0].amplitude_amps - outGlobal120.voices[0].amplitude_amps) / outGlobal120.voices[0].amplitude_amps < 0.025f);

        // Proposal E: Seamless Split-Zone crossfade (MODE_SACRAL_REFLEX_DRIVER -> MODE_ROOT_HOLD_TIP_SHIMMER)
        MultiOscTargetSynthesizer synthXf;
        HypnoMacroStateFrame mx{};
        mx.armed = true;
        mx.event_flags = FLAG_ARMED;
        mx.engine = 2;
        mx.topology = TOPOLOGY_3P_STAR;
        mx.spatial_mode_id = SPATIAL_SPLIT_ZONE_PING_PONG;
        mx.receptor_mode_id = MODE_SACRAL_REFLEX_DRIVER;
        mx.user_ceiling_0_200 = 150.0f;
        mx.target_power_0_200 = 80.0f;
        mx.upward_slew_per_sec = 50.0f;
        mx.crossfade_s = 1.8f;
        mx.breath_enabled = false;
        mx.anti_habituation_events_en = false;
        ResolvedMultiOscTargets outXf{};
        uint32_t t_ms = 1000;
        for (int i = 0; i < 300; ++i) {
            t_ms += 10;
            gk.onMacroFrameReceived(mx, t_ms);
            synthXf.synthesizeTargets(mx, gk, t_ms, outXf);
        }
        const float pre_v1 = outXf.voices[1].amplitude_amps;
        assert(pre_v1 > 0.005f);
        mx.receptor_mode_id = MODE_ROOT_HOLD_TIP_SHIMMER;
        float min_mid_v1 = 999.0f;
        for (int i = 0; i < 180; ++i) {
            t_ms += 10;
            gk.onMacroFrameReceived(mx, t_ms);
            synthXf.synthesizeTargets(mx, gk, t_ms, outXf);
            if (outXf.voices[1].amplitude_amps < min_mid_v1) min_mid_v1 = outXf.voices[1].amplitude_amps;
        }
        const float xf_ratio = min_mid_v1 / pre_v1;
        assert(xf_ratio >= 0.65f);

        std::printf("PROPOSALS_BE_OK v1_120=%.4f v1_diff=%.4f xf_ratio=%.3f\\n",
                    outGlobal120.voices[1].amplitude_amps, outDiffPad.voices[1].amplitude_amps, xf_ratio);
        return 0;
    }
    `;
    const outABCE = runCppTest('test_esp32_proposals_be', cppABCE);
    assert.ok(outABCE.includes('PROPOSALS_BE_OK'), `Unexpected C++ Proposals B/E output: ${outABCE}`);

    // 7B. Protocol delta encoding of tau_p (0 bytes when unset, emitted cleanly across delta frames when active)
    const dsTau = { synced: {}, maxBytes: 480 };
    const lineNoTauP = encodeMacroJsonLine({ armed: 1, topo: 2, power: 40, ceil: 150, tau_p: [0, 0, 0] }, { deltaState: dsTau });
    assert.equal(JSON.parse(lineNoTauP).tau_p, undefined, 'Unset tau_p [0,0,0] must not add wire overhead');
    Object.assign(dsTau.synced, dsTau.lastEmittedValues || {});
    let foundTauP = null;
    for (let f = 0; f < 4 && !foundTauP; f++) {
        const ln = encodeMacroJsonLine({ armed: 1, topo: 2, power: 40, ceil: 150, tau_p: [87, 107, 120] }, { deltaState: dsTau });
        Object.assign(dsTau.synced, dsTau.lastEmittedValues || {});
        const obj = JSON.parse(ln);
        if (obj.tau_p) foundTauP = obj.tau_p;
    }
    assert.deepEqual(foundTauP, [87, 107, 120], 'Active tau_p must encode cleanly');

    // 7C. Proposal A: One-time idempotent boot repair from legacy localStorage snapshot
    const origLS = globalThis.localStorage;
    const mockMap = new Map();
    globalThis.localStorage = {
        getItem: (k) => mockMap.has(k) ? mockMap.get(k) : null,
        setItem: (k, v) => mockMap.set(k, String(v)),
        removeItem: (k) => mockMap.delete(k)
    };
    try {
        mockMap.set('focstim_adapt_default_on_v1', '1');
        mockMap.set('focstim_v4_esp_settings', JSON.stringify({
            anti_hab: false,
            rest_s: 0,
            tau_us: 288,
            q_det: 0.40,
            q_comf: 0.90,
            q_max: 1.40,
            center_balance: 0.14
        }));
        mockMap.set('focstim_lab_results_v1', JSON.stringify({
            bodyCurve: { tauByPad: { A: 87, B: 107, C: 288 }, centerBalance: 0.064 }
        }));

        const q700Before = 1.40 * 1e-6 * 2 * Math.PI * (700 + 0.5 / (288e-6)) * 1000;
        const engBoot = new coyotePulseEffect();
        assert.equal(engBoot.focstimAntiHab, true, 'Boot repair must re-enable anti_hab once');
        assert.equal(engBoot.focstimRestSec, 30, 'Boot repair must restore rest_s=30 once');
        assert.deepEqual(engBoot.focstimTauPad, [87, 107, 123], 'Boot repair must clean clamped Pad C outlier (288 -> 123) and populate tau_pad');
        assert.equal(engBoot.focstimTauUs, 107, 'Boot repair must apply 3-pad combined tau_us=107');
        assert.equal(engBoot.focstimCenterBalance, 0.064, 'Boot repair must apply saved Body Curve centerBalance=0.064');
        const q700After = engBoot.focstimQMax * 1e-6 * 2 * Math.PI * (700 + 0.5 / (107e-6)) * 1000;
        assert.ok(Math.abs(q700Before - q700After) < 0.25, `Boot repair tau change must preserve 700 Hz Q0 anchor: before=${q700Before.toFixed(2)}, after=${q700After.toFixed(2)}`);

        // Idempotency: subsequent manual user disable of anti_hab must stick across restart
        engBoot.setFocStimEspSettings({ anti_hab: false }, true);
        const engRestart = new coyotePulseEffect();
        assert.equal(engRestart.focstimAntiHab, false, 'Post-migration manual anti_hab=false must persist across restarts');

        // Proposal E: Switching to focstim_v4 upgrades untouched Coyote rotation pool to Split-Zone sweet-spot pool
        await engRestart.setHardwareBackend('focstim_v4');
        assert.deepEqual(engRestart.patternRotationPool, [...FOCSTIM_DEFAULT_ROTATION_POOL]);
        assert.equal(FOCSTIM_DEFAULT_CENTER_BALANCE, 0.08);
    } finally {
        if (origLS === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = origLS;
    }

    // 7D. Proposal C: CSP worker-src blob: / hypno-src: unlock & Layout Editor 5 Hz HUD throttle check
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    assert.ok(/worker-src[^;]*'self'[^;]*blob:[^;]*hypno-src:/.test(indexHtml), 'index.html CSP must allow blob: and hypno-src: Web Workers for FOC-Stim clock & neural worker');
    const layoutSrcC = fs.readFileSync(path.join(ROOT_DIR, 'src', 'modules', 'layout_editor.js'), 'utf8');
    assert.ok(layoutSrcC.includes('_lastLayoutFocTelemHudMs') && layoutSrcC.includes('_lastLayoutTickHudMs'),
        'layout_editor.js must throttle routine telemetry HUD commits to 5 Hz while keeping critical transitions immediate');

    // 7E. Telemetry-tuned ideal FOC-Stim preset verification (applies all v3 settings while preserving personal calibration)
    const idealPreset = BUILT_IN_COYOTE_PRESETS.find(p => p.id === 'focstim_telemetry_sweet_spot');
    assert.ok(idealPreset, 'BUILT_IN_COYOTE_PRESETS must include focstim_telemetry_sweet_spot');
    const engPreset = new coyotePulseEffect();
    engPreset.setFocStimEspSettings({ tau_us: 107, tau_pad: [87, 107, 123], q_max: 1.50 }, false);
    engPreset.applyPresetSettings(idealPreset);
    assert.equal(engPreset.receptorMode, 'sacral_reflex_driver');
    assert.equal(engPreset.focstimSpatialMode, 'split_zone_ping_pong');
    assert.equal(engPreset.climaxProfile, 'rolling_multi_summit');
    assert.equal(engPreset.focstimCenterBalance, 0.064);
    assert.equal(engPreset.focstimScrotumBCap, 0.35);
    assert.equal(engPreset.focstimM8Variant, 1);
    assert.equal(engPreset.focstimRestSec, 25);
    assert.equal(engPreset.focstimAntiHab, true);
    assert.equal(engPreset.focstimClimaxReservePct, 15);
    assert.equal(engPreset.focstimDoseGuardEn, true);
    assert.deepEqual(engPreset.patternRotationPool, ['sacral_reflex_driver', 'root_hold_tip_shimmer', 'krause_harmonic_tide', 'arousal_gatekeeper_tease', 'three_phase_deep_vortex']);
    assert.equal(engPreset.focstimTauUs, 107, 'Applying ideal preset must preserve personal tau_us');
    assert.deepEqual(engPreset.focstimTauPad, [87, 107, 123], 'Applying ideal preset must preserve personal per-pad tau_pad');
    assert.equal(engPreset.focstimQMax, 1.50, 'Applying ideal preset must preserve personal Q0 calibration');

    console.log(`PASS [7/7]: Proposals A, B, C & E + Ideal Preset verified (${outABCE.trim()}).`);
}

console.log('=== ALL 7 FOC-STIM SECTION 8 LAB, TELEMETRY & PROPOSAL A/B/C/E SUITES PASSED ===');
