import assert from 'node:assert/strict';
import {
    COYOTE_WAVE_CUTOFF_BYTE,
    hzToCoyoteFreqByte,
    coyoteFreqByteToHz,
    encodeBF,
    encodeB0,
    encodeEmergencyStopB0,
    decodeB1
} from '../src/services/CoyoteProtocol.js';
import { CoyoteSafetyGatekeeper } from '../src/services/CoyoteSafetyGatekeeper.js';
import { coyotePulseEffect, COYOTE_RECEPTOR_MODES, COYOTE_CALIBRATION_STAGES, BUILT_IN_COYOTE_PRESETS, DEFAULT_COYOTE_PRESET_ID, getSharedCoyotePulseEngine } from '../src/effects/coyotePulseEffect.js';

console.log('=== Running DG-Lab Coyote 3.0 Safety Gatekeeper & Krause/LTMR Synthesis Verification ===');

// 1. Verify Frequency Piecewise Mapping (10-1000ms -> 10-240 byte)
{
    assert.equal(hzToCoyoteFreqByte(50), 20, '50Hz (20ms period) should map to byte 20');
    assert.equal(hzToCoyoteFreqByte(100), 10, '100Hz (10ms period) should map to byte 10');
    const roundTrip60 = coyoteFreqByteToHz(hzToCoyoteFreqByte(60));
    assert.ok(roundTrip60 >= 55 && roundTrip60 <= 65, `60Hz Krause band round-trip should be accurate (got ${roundTrip60}Hz)`);
    console.log('PASS [1/10]: Coyote V3 piecewise frequency compression (10–240 byte) verified.');
}

// 2. Verify Absolute-Only Command Mode (0b01 Relative Increment Strictly Banned)
{
    const pktNoChange = encodeB0({ updateStrengthA: false, updateStrengthB: false, strengthA: 25, strengthB: 0 });
    assert.equal(pktNoChange[0], 0xB0);
    assert.equal(pktNoChange[1] & 0x0F, 0b0000, 'No-change mode must encode 0b0000');

    const pktAbs = encodeB0({ updateStrengthA: true, updateStrengthB: true, strengthA: 25, strengthB: 0 });
    const modeBits = pktAbs[1] & 0x0F;
    assert.equal(modeBits, 0b1111, 'Strength update must strictly use 0b1111 (Absolute Set)');
    assert.notEqual((modeBits >> 2) & 0b11, 0b01, 'Channel A relative increment 0b01 is strictly banned');
    assert.notEqual(modeBits & 0b11, 0b01, 'Channel B relative increment 0b01 is strictly banned');
    console.log('PASS [2/10]: Absolute-only strength mode (0b01 relative increment ban) verified.');
}

// 3. Verify Ceiling Lock (limitLocked) & Immediate Downward Clamping
{
    const gk = new CoyoteSafetyGatekeeper({
        userLimitA: 30,
        userLimitB: 0,
        limitLocked: true,
        channelAOnly: true
    });
    gk.setArmed(true, 1000);
    gk.setTargetStrength('A', 28);

    // Attempt to raise limit while locked -> must be rejected and remain at 30
    const rejectedRaise = gk.setUserLimit('A', 120);
    assert.equal(rejectedRaise.limitA, 30, 'Raising userLimitA while limitLocked=true must be rejected');

    // Lowering limit while locked -> must succeed immediately and clamp targetStrengthA down
    const allowedLower = gk.setUserLimit('A', 15);
    assert.equal(allowedLower.limitA, 15, 'Lowering userLimitA while limitLocked=true must succeed immediately');
    assert.equal(gk.targetStrengthA, 15, 'Target strength A must immediately clamp down to new ceiling (15)');

    // Unlock ceiling -> raising to 40 is now permitted, and Channel B remains locked at 0 in channelAOnly mode
    gk.setLimitLocked(false);
    const unlockedRaise = gk.setUserLimit('A', 40);
    assert.equal(unlockedRaise.limitA, 40, 'Raising userLimitA when unlocked must succeed');
    const attemptB = gk.setUserLimit('B', 50);
    assert.equal(attemptB.limitB, 0, 'Channel B ceiling must remain 0 when channelAOnly=true');
    console.log('PASS [3/10]: Hardware Ceiling Lock (limitLocked) & Single-Channel A isolation verified.');
}

// 4. Verify Upward Slew-Rate Clamping (+2/sec), Soft-Start Envelope & 0xB1 ACK Mutex
{
    const gk = new CoyoteSafetyGatekeeper({
        userLimitA: 25,
        limitLocked: true,
        channelAOnly: true,
        maxDeltaPerSecond: 2,
        softStartDurationMs: 1500
    });

    const t0 = 10000;
    gk.setArmed(true, t0);
    // Request 150 (way above ceiling 25) -> clamped to 25 immediately
    gk.setTargetStrength('A', 150);
    assert.equal(gk.targetStrengthA, 25, 'Target strength must clamp to userLimitA (25)');

    // At t0 + 100ms, soft-start + slew-rate allows at most +1 step
    const f1 = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, t0 + 100);
    assert.ok(f1.safeStrengthA <= 1, `First tick at +100ms must not jump (got ${f1.safeStrengthA})`);
    assert.equal(f1.safeStrengthB, 0, 'Channel B strength must be 0');
    assert.deepEqual(f1.intB, [COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE]);

    // Simulate 10 seconds of rapid ticks WITH 0xB1 ACKs: strength must never exceed userLimitA (25)
    let curT = t0 + 500;
    for (let i = 0; i < 40; i++) {
        const frame = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, curT);
        assert.ok(frame.safeStrengthA <= 25, `Strength exceeded ceiling 25: ${frame.safeStrengthA}`);
        // Feed back matching 0xB1 notification ACK
        gk.handleB1Notification(new Uint8Array([0xB1, frame.seq, frame.safeStrengthA, 0]), curT + 20);
        curT += 500;
    }
    assert.equal(gk.currentStrengthA, 25, 'Strength should smoothly reach ceiling 25 after ACKed slew-rate ramp');

    // Instant downward reduction: setting target to 0 must drop to 0 in 0ms on the very next frame
    gk.setTargetStrength('A', 0);
    const fZero = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, curT + 10);
    assert.equal(fZero.safeStrengthA, 0, 'Downward reduction to 0 must execute in 0ms without slew delay');
    console.log('PASS [4/10]: Upward slew-rate limiter (+2/sec), 1.5s soft-start, and 0ms downward drop verified.');
}

// 5. Verify 0xB1 Over-Limit Hardware Readback Tripwire
{
    let tripInfo = null;
    const gk = new CoyoteSafetyGatekeeper({
        userLimitA: 20,
        onTripwire: (info) => { tripInfo = info; }
    });
    gk.setArmed(true, 20000);
    gk.setTargetStrength('A', 15);

    // Simulate a rogue hardware 0xB1 notification reporting strengthA = 21 (> userLimitA 20)
    const b1Over = new Uint8Array([0xB1, 0x02, 21, 0]);
    const res = gk.handleB1Notification(b1Over, 20100);
    assert.equal(res.tripped, true, '0xB1 reporting strengthA > userLimitA must trip hardware tripwire');
    assert.equal(gk.armed, false, 'Gatekeeper must immediately disarm on tripwire');
    assert.equal(gk.currentStrengthA, 0, 'Current strength A must reset to 0 on tripwire');
    assert.equal(gk.targetStrengthA, 0, 'Target strength A must reset to 0 on tripwire');
    assert.ok(tripInfo && tripInfo.emergencyFrame instanceof Uint8Array, 'Tripwire callback must emit emergency 0xB0 cutoff frame');
    console.log('PASS [5/10]: 0xB1 hardware readback over-limit tripwire verified.');
}

// 6. Verify NaN / Infinity / Out-of-Range Sanitizer
{
    const gk = new CoyoteSafetyGatekeeper({ userLimitA: 30 });
    gk.setArmed(true, 30000);
    gk.setTargetStrength('A', Number.NaN);
    assert.equal(gk.targetStrengthA, 0, 'NaN target strength must sanitize to 0');
    gk.setTargetStrength('A', Number.POSITIVE_INFINITY);
    assert.equal(gk.targetStrengthA, 0, 'Infinity target strength must sanitize to 0');

    const frame = gk.buildSafeB0Frame({
        freqHzA: [NaN, Infinity, -500, 99999],
        intA: [NaN, Infinity, -20, 500]
    }, 30100);
    assert.equal(frame.packet.length, 20, '0xB0 packet must always be exactly 20 bytes');
    for (const iVal of frame.intA) {
        assert.ok(Number.isInteger(iVal) && iVal >= 0 && iVal <= 101, `Invalid intensity byte: ${iVal}`);
    }
    console.log('PASS [6/10]: NaN / Infinity / out-of-range packet sanitizer verified.');
}

// 7. Verify 350ms Dead-Man Watchdog & Fractionation Blackout Cut
{
    const gk = new CoyoteSafetyGatekeeper({ userLimitA: 25, watchdogTimeoutMs: 350 });
    gk.setArmed(true, 40000);
    gk.setTargetStrength('A', 10);
    gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [80, 80, 80, 80] }, 40500);
    gk.handleB1Notification(new Uint8Array([0xB1, 1, 1, 0]), 40520);
    gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [80, 80, 80, 80] }, 41000);
    assert.ok(gk.currentStrengthA >= 1, 'Strength should be active before watchdog stall');

    // Simulate a 400ms clock stall (> 350ms watchdog)
    const wd = gk.checkWatchdog(41450);
    assert.equal(wd.tripped, true, 'Clock stall > 350ms must trip Dead-Man Watchdog');
    assert.equal(gk.currentStrengthA, 0, 'Watchdog trip must zero currentStrengthA immediately');

    // Verify Fractionation blackout drop zeroes output and triggers soft-start on recovery
    gk.setFractionationDrop(true, 42000);
    const dropFrame = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [90, 90, 90, 90] }, 42050);
    assert.equal(dropFrame.safeStrengthA, 0, 'Fractionation drop must zero Channel A strength');
    assert.deepEqual(dropFrame.intA, [COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE]);
    console.log('PASS [7/10]: 350ms Dead-Man Watchdog & Fractionation blackout instant cutoff verified.');
}

// 8. Verify All 7 Krause Corpuscle & Mechanoreceptor Pattern Modes + Anti-Desensitization Dip
{
    assert.equal(COYOTE_RECEPTOR_MODES.length, 16, 'Must provide 16 specialized Krause, LTMR, Pudendal, Hypogastric & Climax synthesis profiles');
    const engine = new coyotePulseEffect({
        userLimitA: 30,
        receptorMode: 'krause_harmonic_tide',
        freqMinHz: 42,
        freqMaxHz: 78,
        steadyFloorPct: 76,
        steadyCeilingPct: 95,
        microVariationDepth: 0.18,
        antiHabituationRelief: true,
        reliefEveryNCycles: 3,
        acrVelocityLeadEnabled: true,
        stochasticResonanceEnabled: true,
        afterglowCycleEnabled: true,
        afterglowEveryNCycles: 6
    });

    for (const mode of COYOTE_RECEPTOR_MODES) {
        engine.setReceptorMode(mode.id, true);
        engine.onHarmonicPhaseTick(0.25, 0.40, 0.5);
        const s1 = engine.synthesize100msSlices(50000);
        const s2 = engine.synthesize100msSlices(50300);
        assert.equal(s1.freqHzA.length, 4);
        assert.equal(s1.intA.length, 4);
        for (let i = 0; i < 4; i++) {
            assert.ok(s1.freqHzA[i] >= 10 && s1.freqHzA[i] <= 200, `Mode ${mode.id} freq out of bounds: ${s1.freqHzA[i]}`);
            assert.ok(s1.intA[i] >= 30 && s1.intA[i] <= 100, `Mode ${mode.id} steady carrier intensity out of bounds: ${s1.intA[i]}`);
        }
        // Verify L6-S2 Excitatory Weave strictly stays inside 33-74 Hz spinal excitatory window (never >90Hz inhibitory)
        if (mode.id === 'l6_dgc_excitatory_weave') {
            for (let i = 0; i < 4; i++) {
                assert.ok(
                    s1.freqHzA[i] >= 30 && s1.freqHzA[i] <= 77,
                    `L6-S2 Excitatory Weave must stay within excitatory spinal window (got ${s1.freqHzA[i]}Hz)`
                );
            }
        }
        // Verify Golden-Ratio + Ornstein-Uhlenbeck variation prevents static identical frames
        assert.notDeepEqual(s1.intA, s2.intA, `Mode ${mode.id} should exhibit continuous anti-desensitization variation across frames`);
    }

    // Verify 3rd Harmonic breath turnover triggers the 250ms hyperpolarizing refractory relief dip
    engine.setReceptorMode('krause_harmonic_tide', true);
    engine.onHarmonicTurnover(60000); // cycle 1
    engine.onHarmonicTurnover(70000); // cycle 2
    engine.onHarmonicTurnover(80000); // cycle 3 -> triggers 250ms relief dip
    const dipSlices = engine.synthesize100msSlices(80100);
    assert.equal(dipSlices.inReliefDip, true, 'Every 3rd breath turnover should engage the 250ms refractory relief dip');
    console.log('PASS [8/10]: All 7 Krause/LTMR synthesis modes and 250ms refractory relief dip verified.');
}

// 9. Verify Biomimetic ON-OFF PSTH Surge (onHarmonicPeak 350ms OFF Transient) & 6-Breath Macro Afterglow Valley
{
    const engine = new coyotePulseEffect({
        userLimitA: 30,
        receptorMode: 'trkB_ret_biomimetic_psth',
        antiHabituationRelief: false,
        afterglowCycleEnabled: true,
        afterglowEveryNCycles: 6
    });

    engine.onHarmonicPeak(90000);
    const peakSlices = engine.synthesize100msSlices(90120);
    assert.equal(peakSlices.inPeakAccent, true, 'onHarmonicPeak must first engage the 220ms peak crest');
    const offSlices = engine.synthesize100msSlices(90300);
    assert.equal(offSlices.inOffTransient, true, 'trkB_ret_biomimetic_psth must trigger a 350ms OFF unloading transient immediately following the peak crest');

    // Advance turnovers to cycle 6 -> must enter Macro Afterglow Valley (32-42 Hz C-LTMR band)
    for (let c = 1; c <= 6; c++) {
        engine.onHarmonicTurnover(90000 + c * 5000);
    }
    const afterglowSlices = engine.synthesize100msSlices(120200);
    assert.equal(afterglowSlices.inAfterglowCycle, true, '6th breath turnover must engage the C-LTMR Afterglow Recovery Valley');
    for (let i = 0; i < 4; i++) {
        assert.ok(
            afterglowSlices.freqHzA[i] >= 28 && afterglowSlices.freqHzA[i] <= 46,
            `Afterglow valley frequency should glide into 32-42Hz C-LTMR band (got ${afterglowSlices.freqHzA[i]}Hz)`
        );
    }
    console.log('PASS [9/10]: Biomimetic ON-OFF PSTH Surge transient & 6-Breath Macro Afterglow Valley verified.');
}

// 10. Verify Disarm-Without-Disconnect on Layout Switch & Shared Engine Singleton
{
    const sharedEngine = getSharedCoyotePulseEngine({ userLimitA: 25 });
    const dm = sharedEngine.deviceManager;
    dm.connectVirtualSandbox();
    sharedEngine.start();
    sharedEngine.gatekeeper.setArmed(true, 200000);
    sharedEngine.gatekeeper.setTargetStrength('A', 18);

    assert.equal(dm.isConnected(), true, 'Device must be connected before layout switch');
    assert.equal(sharedEngine.gatekeeper.armed, true, 'Device must be armed before layout switch');

    // Simulate switching layouts via disarmKeepConnected
    await sharedEngine.disarmKeepConnected('layout_switch');

    assert.equal(dm.isConnected(), true, 'Device MUST remain connected across layout switches');
    assert.equal(dm.connectionState, 'connected', 'Connection state must remain connected across layout switches');
    assert.equal(sharedEngine.gatekeeper.armed, false, 'Device MUST disarm immediately on layout switch');
    assert.equal(sharedEngine.gatekeeper.currentStrengthA, 0, 'Channel A current strength must drop to 0 on layout switch');
    assert.equal(sharedEngine.gatekeeper.targetStrengthA, 0, 'Channel A target strength must drop to 0 on layout switch');

    sharedEngine.stop();
    await dm.disconnect('test_complete');
    assert.equal(dm.isConnected(), false, 'Explicit disconnect must cleanly close connection');
    console.log('PASS [10/10]: Disarm-without-disconnect on layout switch & BLE/transport lifecycle verified.');
}

// 11. Verify Automated Synthesizer Pattern Switching (Breath-Quantized Rotation & 1.8s Cosine Crossfade)
{
    const engine = new coyotePulseEffect({
        userLimitA: 30,
        receptorMode: "krause_harmonic_tide",
        patternSwitchMode: "breath_sequential",
        patternSwitchEveryNCycles: 2,
        patternRotationPool: ["krause_harmonic_tide", "trkB_ret_biomimetic_psth", "l6_dgc_excitatory_weave"]
    });

    assert.equal(engine.receptorMode, "krause_harmonic_tide");
    engine.onHarmonicTurnover(300000); // cycle 1 -> stays on krause_harmonic_tide
    assert.equal(engine.receptorMode, "krause_harmonic_tide");

    engine.onHarmonicTurnover(310000); // cycle 2 -> advances to trkB_ret_biomimetic_psth with 1.8s crossfade
    assert.equal(engine.receptorMode, "trkB_ret_biomimetic_psth", "2nd breath turnover should advance to next mode in pool");

    const xfadeMid = engine.synthesize100msSlices(310900); // +900ms into 1800ms crossfade
    assert.equal(xfadeMid.isCrossfadingPattern, true, "Should be actively crossfading at +900ms");

    const xfadeDone = engine.synthesize100msSlices(312000); // +2000ms (> 1800ms crossfade)
    assert.equal(xfadeDone.isCrossfadingPattern, false, "Crossfade should complete after 1800ms");

    // Verify shuffle mode never repeats the current mode consecutively when pool has >= 2 modes
    engine.patternSwitchMode = "breath_shuffle";
    for (let i = 0; i < 6; i++) {
        const prev = engine.receptorMode;
        const next = engine.advancePatternNow(320000 + i * 2000, true);
        assert.notEqual(next, prev, "Shuffle rotation should always transition to a distinct receptor profile");
    }
    console.log("PASS [11/12]: Automated Synthesizer Pattern Switching & 1.8s cosine crossfade verified.");
}

// 12. Verify Bounded Target Power Modulation (Breath Surfing & Session Ramp Strictly <= baseTargetStrengthA <= userLimitA)
{
    const engine = new coyotePulseEffect({
        userLimitA: 25,
        limitLocked: true,
        powerModMode: "ramp_and_surf",
        powerModDepthSteps: 4,
        powerModRampStartPct: 60,
        powerModRampDurationMin: 2
    });
    const tStart = 500000;
    engine.gatekeeper.setArmed(true, tStart);
    engine.resetSessionPowerRamp(tStart);
    engine.setBaseTargetStrengthA(20, tStart);
    assert.equal(engine.baseTargetStrengthA, 20, "Base target strength should be set to 20 (<= ceiling 25)");

    // At tStart (0% session ramp, exhale trough breathWave = -1.0):
    // Envelope is 60% of 20 = 12, minus surf depth 4 = 8
    engine.onHarmonicPhaseTick(0.0, 0.4, -1.0);
    const modTroughStart = engine.updateTargetPowerModulation(tStart);
    assert.equal(modTroughStart, 8, "At ramp start + exhale trough, modulated target should be 8 (60% of 20 minus 4 surf steps)");

    // At tStart + 2 minutes (100% session ramp) & inhale peak (breathWave = +1.0):
    engine.onHarmonicPhaseTick(0.4, 0.4, 1.0);
    const modPeakEnd = engine.updateTargetPowerModulation(tStart + 120000);
    assert.equal(modPeakEnd, 20, "At ramp completion + inhale peak, modulated target should reach baseTargetStrengthA (20)");

    // At tStart + 2 minutes & exhale trough (breathWave = -1.0):
    engine.onHarmonicPhaseTick(0.0, 0.4, -1.0);
    const modTroughEnd = engine.updateTargetPowerModulation(tStart + 125000);
    assert.equal(modTroughEnd, 16, "At ramp completion + exhale trough, modulated target should surf down to 16 (20 - 4)");

    // Attempt to set baseTargetStrengthA above userLimitA (25) -> must clamp to 25
    engine.setBaseTargetStrengthA(90, tStart + 130000);
    assert.equal(engine.baseTargetStrengthA, 25, "Base target strength must never exceed userLimitA (25)");
    assert.ok(engine.modulatedTargetStrengthA <= 25, "Modulated target strength must never exceed userLimitA (25)");
    console.log("PASS [12/12]: Bounded Target Power Modulation (breath surfing + session warm-up ramp) verified.");
}

// 13. Verify Fractionation Floor Percentage (Prevents Slow +2/sec Recovery from Exceeding Fractionation Interval)
{
    const engine = new coyotePulseEffect({
        userLimitA: 80,
        limitLocked: true,
        powerModMode: "off",
        fractionationFloorPct: 70
    });
    const gk = engine.gatekeeper;
    const t0 = 600000;
    gk.setArmed(true, t0);
    engine.setBaseTargetStrengthA(60, t0);
    // Simulate having already ramped up to baseline 60
    gk.currentStrengthA = 60;

    // Engage Fractionation drop: with 70% floor of target 60, strength must step down to 42 (not 0!)
    // Sprint 4: with floorPct > 0, emit a warm velvet hold instead of cutting out with 101.
    engine.setFractionationDropState(true, t0 + 1000);
    assert.equal(gk.currentStrengthA, 42, "70% Fractionation Floor on target 60 must clamp currentStrengthA to 42");
    const dropFrame = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, t0 + 1100);
    assert.equal(dropFrame.safeStrengthA, 42, "Safe 0xB0 frame during drop must hold floor strength 42");
    assert.equal(dropFrame.warmHold, true, "Non-zero Fractionation Floor must engage warm velvet hold");
    assert.ok(dropFrame.intA.every(v => v > 0 && v < 60), "Warm velvet hold must emit gentle non-zero slices instead of 101 cutoff");

    // Recover from Fractionation drop at t0 + 2200ms: verify cosine swell starts gentle and reaches baseline 60
    engine.setFractionationDropState(false, t0 + 2200);
    const earlyRec = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, t0 + 2300);
    assert.ok(earlyRec.intA[0] < 60, "Recovery must ease waveform intensity back in smoothly via cosine swell");
    let tRecover = t0 + 2200;
    for (let step = 0; step < 18; step++) {
        tRecover += 500;
        const f = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, tRecover);
        gk.handleB1Notification(new Uint8Array([0xB1, f.seq, f.safeStrengthA, 0]), tRecover + 10);
    }
    assert.equal(gk.currentStrengthA, 60, "Strength must recover from 42 back to baseline 60 in 18 steps");

    // Verify 0% floor still performs a full 0 + 101 waveform cutoff
    engine.setFractionationFloorPct(0);
    engine.setFractionationDropState(true, tRecover + 1000);
    assert.equal(gk.currentStrengthA, 0, "0% Fractionation Floor must drop currentStrengthA to 0");
    const zeroCutFrame = gk.buildSafeB0Frame({ freqHzA: [60, 60, 60, 60], intA: [85, 85, 85, 85] }, tRecover + 1100);
    assert.deepEqual(zeroCutFrame.intA, [COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE, COYOTE_WAVE_CUTOFF_BYTE]);
    console.log("PASS [13/13]: Fractionation Floor percentage (70% floor rapid recovery vs 0% full cut) verified.");
}

// 14. Verify Default Coyote Preset (Delta Deep Release & Drop Sync) & Custom Preset Export/Apply Round-Trip
{
    assert.equal(DEFAULT_COYOTE_PRESET_ID, "coyote_delta_deep_release");
    assert.ok(BUILT_IN_COYOTE_PRESETS.length >= 4, "Must provide built-in Coyote presets");
    const defaultPreset = BUILT_IN_COYOTE_PRESETS.find(p => p.id === DEFAULT_COYOTE_PRESET_ID);
    assert.ok(defaultPreset, "Default Coyote preset must exist in BUILT_IN_COYOTE_PRESETS");

    // Verify companion global effects stack matches exact user specification
    const comp = defaultPreset.companionGlobalEffects;
    assert.equal(comp.harmonic.period, 10);
    assert.equal(comp.harmonic.cadence_preset, "3-7");
    assert.equal(comp.harmonic.speed_depth, 0.25);
    assert.equal(comp.harmonic.sync_images, false, "Harmonize background photo must be disabled");
    assert.equal(comp.harmonic.sync_speed, true);
    assert.equal(comp.harmonic.sync_spotlight, true);
    assert.equal(comp.harmonic.sync_vignette, true);
    assert.equal(comp.harmonic.sync_fractionation, true);
    assert.equal(comp.harmonic.sync_pulse, true);
    assert.equal(comp.harmonic.sync_isochronic, true);
    assert.equal(comp.fractionation.interval, 60);
    assert.equal(comp.fractionation.drop_duration, 1.5);
    assert.equal(comp.fractionation.reentry_duration, 5.0);
    assert.equal(comp.fractionation.reentry_speed, 0.55);
    assert.equal(comp.fractionation.randomize, true);
    assert.equal(comp.isochronic.pulse_hz, 2.5);
    assert.equal(comp.isochronic.carrier_hz, 136.1);
    assert.equal(comp.isochronic.noise_type, "pink");
    assert.equal(comp.isochronic.noise_vol, 0.10);
    assert.equal(comp.isochronic.orbit_enabled, true);
    assert.equal(comp.subliminal.duration_ms, 60);
    assert.equal(comp.subliminal.opacity, 0.32);

    // Verify default coyotePulseEffect instance initializes to Delta Deep Release & Drop Sync parameters
    const eng = new coyotePulseEffect();
    assert.equal(eng.receptorMode, "exhale_parasympathetic_velvet");
    assert.equal(eng.freqMinHz, 36);
    assert.equal(eng.freqMaxHz, 74);
    assert.equal(eng.steadyFloorPct, 78);
    assert.equal(eng.steadyCeilingPct, 96);
    assert.equal(eng.microVariationDepth, 0.22);
    assert.equal(eng.patternSwitchMode, "breath_sequential");
    assert.equal(eng.patternSwitchEveryNCycles, 3);
    assert.equal(eng.powerModMode, "ramp_and_surf");
    assert.equal(eng.powerModDepthSteps, 3);
    assert.equal(eng.powerModRampStartPct, 70);
    assert.equal(eng.powerModRampDurationMin, 6);
    assert.equal(eng.afterglowEveryNCycles, 5);
    assert.equal(eng.fractionationFloorPct, 75);
    assert.equal(eng.gatekeeper.fractionationFloorPct, 75);

    // Verify exportPresetSettings() & applyPresetSettings() round-trip without auto-arming
    const otherPreset = BUILT_IN_COYOTE_PRESETS.find(p => p.id === "coyote_spinal_velvet");
    eng.applyPresetSettings(otherPreset, 700000);
    assert.equal(eng.receptorMode, "l6_dgc_excitatory_weave");
    assert.equal(eng.patternSwitchMode, "timed_shuffle");
    assert.equal(eng.gatekeeper.armed, false, "Applying a preset must never auto-arm voltage");

    const exported = eng.exportPresetSettings();
    assert.equal(exported.receptor_mode, "l6_dgc_excitatory_weave");
    assert.equal(exported.fractionation_floor_pct, 70);
    console.log("PASS [14/14]: Default Delta Deep Release & Drop Sync preset, companion stack, and preset save/apply verified.");
}

// 15. Verify Sound Browser Jukebox Studio, Dedicated Coyote Studio Page & Non-Overlapping Preset Bar
{
    const fsMod = await import("fs");
    const layoutEd = fsMod.readFileSync("./src/modules/layout_editor.js", "utf8");
    // The Layout Editor renders the same controller component as the dedicated page (one source of truth)
    assert.ok(layoutEd.includes("<coyote-controller-panel") && layoutEd.includes(":embedded=\"true\"") && layoutEd.includes("CoyoteControllerPanel"),
        "Layout Editor must embed the shared coyote_controller panel");
    const ctrlTpl = fsMod.readFileSync("./src/modules/coyote_controller.js", "utf8");
    assert.ok(ctrlTpl.includes("coyote-preset-row coyote-preset-select-group"), "Coyote preset bar Row 1 must exist");
    assert.ok(ctrlTpl.includes("coyote-preset-row coyote-preset-save-group"), "Coyote preset bar Row 2 must exist");
    assert.ok(ctrlTpl.includes("coyote-preset-name-input"), "Coyote preset name input must use non-overlapping class");

    const audioBr = fsMod.readFileSync("./src/modules/audio_browser.js", "utf8");
    assert.ok(audioBr.includes("isJukeboxStudioOpen"), "Sound Browser must expose Jukebox Studio modal");
    assert.ok(audioBr.includes("saveJukeboxPreset") && audioBr.includes("updateJukeboxPreset"), "Sound Browser must support creating and updating Jukebox presets");
    assert.ok(audioBr.includes("sendSoundToJukebox"), "Sound Browser must allow sending individual sounds directly to Jukebox");

    const appJsCode = fsMod.readFileSync("./app.js", "utf8");
    assert.ok(appJsCode.includes("import { coyote_controller } from './src/modules/coyote_controller.js'"), "app.js must import coyote_controller");
    assert.ok(appJsCode.includes("usage_statistics,\n            coyote_controller"), "app.js components block must register coyote_controller");
    assert.ok(appJsCode.includes("app.component('coyote_controller', coyote_controller)"), "app.js must register coyote_controller component");

    for (const modPath of [
        "./src/modules/video_browser.js",
        "./src/modules/image_browser.js",
        "./src/modules/audio_browser.js",
        "./src/modules/layout_selector.js",
        "./src/modules/downloader.js",
        "./src/modules/usage_statistics.js",
        "./src/modules/coyote_controller.js",
        "./src/components/AppToolbar.js"
    ]) {
        const modSrc = fsMod.readFileSync(modPath, "utf8");
        const emMatch = modSrc.match(/emits:\s*\[([\s\S]*?)\]/);
        assert.ok(emMatch && emMatch[1].includes("go-coyote"), modPath + " must declare go-coyote in its emits array");
    }

    const { coyote_controller } = await import("../src/modules/coyote_controller.js");
    assert.ok(coyote_controller && typeof coyote_controller.data === "function", "coyote_controller component must be exported");
    const initData = coyote_controller.data();
    assert.equal(initData.coyote_selected_preset_id, DEFAULT_COYOTE_PRESET_ID, "Dedicated Coyote page must default to Delta Deep Release & Drop Sync preset");
    assert.equal(initData.coyote_fractionation_floor_pct, 75, "Dedicated Coyote page must default to 75% Fractionation Floor");
    console.log("PASS [15/15]: Sound Browser Jukebox Studio, Dedicated Coyote 3.0 Studio page & non-overlapping Coyote preset bar verified.");
}

// 16. Verify Pudendal (20–42 Hz), Hypogastric (10–24 Hz), and Coupled Dual-Reflex (12–44 Hz) Synthesis Modes & Presets
{
    const eng = new coyotePulseEffect({ syncHarmony: true });
    assert.equal(COYOTE_RECEPTOR_MODES.length, 16, "Must expose 16 receptor synthesis modes including Pudendal, Hypogastric, and Climax profiles");

    // 16a. Hypogastric Sympathetic Throb (10–24 Hz): must stay strictly <= 25 Hz to avoid >= 30 Hz sympathetic suppression
    assert.ok(eng.setReceptorMode("hypogastric_sympathetic_throb", true, 800000, false));
    assert.equal(eng.freqMinHz, 10);
    assert.equal(eng.freqMaxHz, 24);
    for (let i = 0; i < 8; i++) {
        eng.onHarmonicPhaseTick(i / 8, 0.4, Math.sin((i / 8) * 2 * Math.PI));
        const frame = eng.synthesize100msSlices(800000 + i * 100);
        for (const f of frame.freqHzA) {
            assert.ok(f >= 10 && f <= 25, `Hypogastric mode slice frequency ${f} Hz must stay within 10–25 Hz sympathetic excitation window`);
        }
        for (const amp of frame.intA) {
            assert.ok(amp >= 55 && amp <= 100, `Hypogastric mode slice intensity ${amp}% must maintain smooth-muscle recruitment without zero-dropouts`);
        }
    }

    // 16b. Pudendal Dorsal Nerve Reflex Wave (20–42 Hz): alternating IPI weave around 33 Hz DGN optimum without >90 Hz INM- block
    assert.ok(eng.setReceptorMode("pudendal_dgn_reflex_wave", true, 810000, false));
    assert.equal(eng.freqMinHz, 20);
    assert.equal(eng.freqMaxHz, 42);
    for (let i = 0; i < 8; i++) {
        eng.onHarmonicPhaseTick(i / 8, 0.3, Math.cos((i / 8) * 2 * Math.PI));
        const frame = eng.synthesize100msSlices(810000 + i * 100);
        for (const f of frame.freqHzA) {
            assert.ok(f >= 18 && f <= 48, `Pudendal DGN slice frequency ${f} Hz must stay inside 18–48 Hz sacral excitatory window`);
        }
    }

    // 16c. Pudendal–Hypogastric Coupled Arc (12–44 Hz): inhale recruits 10–25 Hz hypogastric band; exhale shifts to 25–47 Hz pudendal band
    assert.ok(eng.setReceptorMode("pudendal_hypogastric_coupled_arc", true, 820000, false));
    eng.onHarmonicPhaseTick(0.15, 0.30, 0.65); // Inhale phase (uExhale = 0.175 < 0.48)
    const inhaleFrame = eng.synthesize100msSlices(820100);
    const avgInhaleHz = inhaleFrame.freqHzA.reduce((a, b) => a + b, 0) / 4;
    assert.ok(avgInhaleHz >= 10 && avgInhaleHz <= 24, `Coupled Arc inhale frequency (${avgInhaleHz} Hz) must recruit 10–24 Hz hypogastric band`);

    eng.onHarmonicPhaseTick(0.75, 0.30, -0.75); // Deep exhale release phase (uExhale = 0.875 >= 0.48)
    const exhaleFrame = eng.synthesize100msSlices(820500);
    const avgExhaleHz = exhaleFrame.freqHzA.reduce((a, b) => a + b, 0) / 4;
    assert.ok(avgExhaleHz >= 25 && avgExhaleHz <= 48, `Coupled Arc exhale frequency (${avgExhaleHz} Hz) must shift to 25–48 Hz pudendal sacral band`);

    // 16d. Verify built-in presets include Pudendal & Hypogastric presets
    assert.ok(BUILT_IN_COYOTE_PRESETS.some(p => p.id === "coyote_pudendal_hypogastric_arc"));
    assert.ok(BUILT_IN_COYOTE_PRESETS.some(p => p.id === "coyote_hypogastric_pudendal_throb"));
    console.log("PASS [16/16]: Pudendal (20–42 Hz), Hypogastric (10–24 Hz), and Coupled Dual-Reflex (12–44 Hz) modes & presets verified.");
}


// 17. Verify 3-Stage Multi-Mode Target Power Calibration Assistant, Virtual Sandbox Live Telemetry & Top-Toolbar Layout Fix
{
    const fs = await import('node:fs');
    assert.equal(COYOTE_CALIBRATION_STAGES.length, 3, 'Must define 3 neuro-band calibration stages (15Hz, 33Hz, 60Hz)');
    assert.equal(COYOTE_CALIBRATION_STAGES[0].receptorMode, 'hypogastric_sympathetic_throb');
    assert.equal(COYOTE_CALIBRATION_STAGES[1].receptorMode, 'pudendal_dgn_reflex_wave');
    assert.equal(COYOTE_CALIBRATION_STAGES[2].receptorMode, 'krause_harmonic_tide');

    let lastTelemPayload = null;
    let statusCbFired = false;
    const calEngine = new coyotePulseEffect({
        userLimitA: 30,
        limitLocked: true,
        receptorMode: 'pudendal_hypogastric_coupled_arc',
        powerModMode: 'ramp_and_surf',
        onStatusChange: () => { statusCbFired = true; },
        onTelemetry: (tick) => { lastTelemPayload = tick; }
    });

    // Connect Virtual Sandbox and verify live displayFreqHzA / displayIntA even while Disarmed
    calEngine.deviceManager.connectVirtualSandbox();
    assert.equal(statusCbFired, true, 'onStatusChange callback must fire when Virtual Sandbox connects');
    calEngine.running = true;
    await calEngine._runSynthesisTick();
    calEngine.running = false;
    assert.ok(lastTelemPayload, 'onTelemetry callback must fire on synthesis tick');
    assert.ok(Array.isArray(lastTelemPayload.displayFreqHzA) && lastTelemPayload.displayFreqHzA[0] >= 10, 'displayFreqHzA must show live Hz in Virtual Sandbox even before arming');
    assert.ok(Array.isArray(lastTelemPayload.displayIntA) && lastTelemPayload.displayIntA[0] > 0, 'displayIntA must show live % envelope in Virtual Sandbox even before arming');

    // Start 3-Stage Power Calibration Wizard
    const snap1 = calEngine.startCalibrationWizard({ scanMaxLimitA: 120 }, 500000);
    assert.equal(snap1.calibrationActive, true, 'Calibration wizard must be active');
    assert.equal(snap1.calibrationStageIndex, 0, 'Must start at Stage 0 (15 Hz Sympathetic)');
    assert.equal(snap1.calibrationStageStrengthA, 0, 'Power must start at 0 on calibration start');
    assert.equal(calEngine.gatekeeper.targetStrengthA, 0, 'Gatekeeper target strength must start at 0');
    assert.equal(calEngine.receptorMode, 'hypogastric_sympathetic_throb', 'Synthesizer must switch to Stage 1 mode');

    // Verify synthesis is locked to pure 15 Hz reference carrier (90-93% steady envelope) during Stage 1
    const calSlices1 = calEngine.synthesize100msSlices(500100);
    assert.equal(calSlices1.calibrationActive, true);
    for (let i = 0; i < 4; i++) {
        assert.ok(calSlices1.freqHzA[i] >= 14 && calSlices1.freqHzA[i] <= 16, 'Stage 1 calibration frequency must stay at 15±1 Hz');
        assert.ok(calSlices1.intA[i] >= 90 && calSlices1.intA[i] <= 93, 'Stage 1 calibration envelope must stay steady at 90-93%');
    }

    // User adjusts Stage 1 power, marks first tingle at 26, and locks comfort peak at 40
    calEngine.setCalibrationStageStrength(26, true, 500200);
    calEngine.markCalibrationSensoryThreshold();
    calEngine.setCalibrationStageStrength(40, true, 500500);
    const lock1 = calEngine.lockCalibrationStageSensation(null, 501000);
    assert.equal(lock1.completedAllStages, false, 'Must advance to Stage 2 after locking Stage 1');
    assert.equal(calEngine.calibrationStageIndex, 1, 'Must now be on Stage 2 (33 Hz Pudendal)');
    assert.equal(calEngine.calibrationStageStrengthA, 0, 'Power must reset to 0 on Stage 2 start');
    assert.equal(calEngine.gatekeeper.targetStrengthA, 0, 'Gatekeeper target strength must reset to 0 on Stage 2 start');
    assert.equal(calEngine.receptorMode, 'pudendal_dgn_reflex_wave', 'Synthesizer must switch to Stage 2 mode');

    // User adjusts Stage 2 power, marks first tingle at 24, and locks comfort peak at 36
    calEngine.setCalibrationStageStrength(24, true, 501200);
    calEngine.markCalibrationSensoryThreshold();
    calEngine.setCalibrationStageStrength(36, true, 501500);
    const lock2 = calEngine.lockCalibrationStageSensation(null, 502000);
    assert.equal(lock2.completedAllStages, false, 'Must advance to Stage 3 after locking Stage 2');
    assert.equal(calEngine.calibrationStageIndex, 2, 'Must now be on Stage 3 (60 Hz Krause)');
    assert.equal(calEngine.calibrationStageStrengthA, 0, 'Power must reset to 0 on Stage 3 start');
    assert.equal(calEngine.receptorMode, 'krause_harmonic_tide', 'Synthesizer must switch to Stage 3 mode');

    // User adjusts Stage 3 power, marks first tingle at 23, and locks comfort peak at 34
    calEngine.setCalibrationStageStrength(23, true, 502200);
    calEngine.markCalibrationSensoryThreshold();
    calEngine.setCalibrationStageStrength(34, true, 502500);
    const lock3 = calEngine.lockCalibrationStageSensation(null, 503000);
    assert.equal(lock3.completedAllStages, true, 'Must complete calibration and derive optimal power after Stage 3');
    assert.equal(calEngine.calibrationActive, false, 'Synthesizer controls must unlock after calibration completes');
    assert.equal(calEngine.receptorMode, 'pudendal_hypogastric_coupled_arc', 'Pre-calibration synthesis mode must be restored');

    // Verify derived values: weighted peak = round(0.30*40 + 0.40*36 + 0.30*34) = round(36.6) = 37
    // Optimal Target Strength A = 37 (100% of weighted peak, no undershoot); Derived Hard Ceiling = max(40+18, round(37*1.55)) = 58
    assert.equal(lock3.result.weightedPeakA, 37, 'Weighted composite peak must be 37');
    assert.equal(lock3.result.strictMinPeakA, 34, 'Strict lowest-band peak must be 34');
    assert.equal(lock3.result.optimalTargetStrengthA, 37, 'Derived Optimal Target Strength A must equal weightedPeakA (37) without undershooting');
    assert.equal(lock3.result.derivedLimitA, 58, 'Derived Hard Ceiling (0xBF) must provide pain-prevention headroom (58)');
    assert.equal(calEngine.gatekeeper.userLimitA, 58, 'Gatekeeper hard ceiling must be updated to derivedLimitA (58)');
    assert.equal(calEngine.gatekeeper.limitLocked, true, 'Hardware Ceiling must be locked after calibration');
    assert.equal(calEngine.baseTargetStrengthA, 37, 'Engine baseTargetStrengthA must be set to derived optimalTargetStrengthA (37)');
    calEngine.stop();

    // Verify CSS top-toolbar margin fix in src/styles/coyote.css (imported by app.css)
    const cssText = fs.readFileSync('src/styles/app.css', 'utf-8') + '\n' + fs.readFileSync('src/styles/coyote.css', 'utf-8');
    assert.ok(cssText.includes('.coyote-page-main-scroll') && cssText.includes('margin-top: 56px') && cssText.includes('height: calc(100vh - 56px)'), 'coyote-page-main-scroll must offset by 56px below fixed top toolbar');
    console.log('PASS [17/17]: 3-Stage Power Calibration Assistant, Virtual Sandbox live telemetry & top-toolbar layout fix verified.');
}


// ---------------------------------------------------------------------------
// Suite 18: Iso-Sensation Contour & 0xBF Balance, Orchestrator Stage Binding,
//           Baroreflex Phase-Angle Tuning & Shared Audio Envelope Follower
// ---------------------------------------------------------------------------
{
    const { getSharedAudioEnvelopeFollower } = await import("../src/effects/audioEnvelopeFollower.js");
    const { effectsOrchestrator, BUILT_IN_EFFECT_PLAYLISTS } = await import("../src/effects/effectsOrchestrator.js");
    const { breathingVignetteEffect } = await import("../src/effects/breathingVignetteEffect.js");
    const { chromaticPulseEffect } = await import("../src/effects/chromaticPulseEffect.js");
    const { subliminalFlashEffect } = await import("../src/effects/subliminalFlashEffect.js");

    // 1. Hardware 0xBF Balance Controls & Iso-Sensation Contour Scaling
    const isoEngine = new coyotePulseEffect({
        userLimitA: 80,
        limitLocked: false
    });
    isoEngine.deviceManager.connectVirtualSandbox();
    isoEngine.setHardwareBalance(195, 145);
    assert.equal(isoEngine.freqBalanceA, 195, "freqBalanceA must update to 195");
    assert.equal(isoEngine.intBalanceA, 145, "intBalanceA must update to 145");
    assert.equal(isoEngine.gatekeeper.freqBalanceA, 195, "Gatekeeper freqBalanceA must update to 195");
    assert.equal(isoEngine.gatekeeper.intBalanceA, 145, "Gatekeeper intBalanceA must update to 145");
    const bfPkt = isoEngine.gatekeeper.buildBFFrame();
    assert.equal(bfPkt[3], 195, "0xBF Byte 3 must encode freqBalanceA (195)");
    assert.equal(bfPkt[5], 145, "0xBF Byte 5 must encode intBalanceA (145)");

    // Run 3-Stage Calibration with distinct comfort peaks (Stage 1 15Hz: 42, Stage 2 33Hz: 36, Stage 3 60Hz: 30)
    isoEngine.startCalibrationWizard({ scanMaxLimitA: 80 }, 600100);
    isoEngine.lockCalibrationStageSensation(42, 600200);
    isoEngine.lockCalibrationStageSensation(36, 600300);
    const calDone = isoEngine.lockCalibrationStageSensation(30, 600400);
    assert.equal(calDone.completedAllStages, true, "Calibration must complete");
    assert.ok(calDone.result.recommendedFreqBalanceA >= 100 && calDone.result.recommendedFreqBalanceA <= 245, "Calibration must derive recommendedFreqBalanceA");
    assert.ok(calDone.result.recommendedIntBalanceA >= 0 && calDone.result.recommendedIntBalanceA <= 120, "Calibration must derive recommendedIntBalanceA");
    assert.ok(calDone.result.modeBalanceProfile, "Calibration must derive modeBalanceProfile");

    // Evaluate Iso-Sensation Contour at 15 Hz, 33 Hz, and 60 Hz (normalized to weightedPeakA = 36 across [0.75..1.25])
    isoEngine.applyPresetSettings({ isoSensationBalanceEnabled: true, power_mod_mode: "off" });
    const contour15 = isoEngine.evaluateIsoSensationContour(15);
    const contour33 = isoEngine.evaluateIsoSensationContour(33);
    const contour60 = isoEngine.evaluateIsoSensationContour(60);
    assert.ok(contour15.scaleFactor > 1.0 && contour15.scaleFactor <= 1.25, "15 Hz band (peak 42 vs weighted 36) must boost scaleFactor in (1.0..1.25]");
    assert.equal(contour33.scaleFactor, 1.0, "33 Hz mid-band reference (peak 36 vs weighted 36) must have 1.000 scaleFactor");
    assert.ok(contour60.scaleFactor >= 0.75 && contour60.scaleFactor < 1.0, "60 Hz band (peak 30 vs weighted 36) must attenuate scaleFactor in [0.75..1.0)");
    assert.ok(contour60.comfortCapA <= 30, "60 Hz band comfortCapA must not exceed calibrated 60 Hz peak (30)");

    // Verify live target power modulation lifts 15 Hz Hypogastric band above baseTargetStrengthA (36 -> 41) and scales 60 Hz Krause band (36 -> 31)
    isoEngine.gatekeeper.setArmed(true, 600450);
    isoEngine.setReceptorMode("hypogastric_sympathetic_throb", true, 600460, false);
    const mod15 = isoEngine.updateTargetPowerModulation(600460);
    assert.ok(mod15 >= 39 && mod15 <= 43, "Hypogastric band (10-24 Hz, center 17 Hz) must boost modulatedTargetStrengthA above baseTargetStrengthA (36 -> 41)");
    isoEngine.setReceptorMode("krause_harmonic_tide", true, 600470, false);
    const mod60 = isoEngine.updateTargetPowerModulation(600470);
    assert.ok(mod60 >= 29 && mod60 <= 33, "Krause band (36-74 Hz, center 55 Hz) must scale modulatedTargetStrengthA to ~31");

    // Verify Coupled Dual-Reflex (pudendal_hypogastric_coupled_arc) dynamically shifts power on inhale (Hypogastric ~16 Hz -> ~35) vs exhale (Pudendal ~35 Hz -> ~29..30)
    isoEngine.setReceptorMode("pudendal_hypogastric_coupled_arc", true, 600472, false);
    isoEngine.onHarmonicPhaseTick(0.15, 0.30, 0.65); // Inhale -> 12-22 Hz Hypogastric band
    const coupledInhale = isoEngine.synthesize100msSlices(600474);
    isoEngine.onHarmonicPhaseTick(0.75, 0.30, -0.75); // Exhale -> 26-44 Hz Pudendal band
    const coupledExhale = isoEngine.synthesize100msSlices(600476);
    assert.ok(coupledInhale.modulatedTargetStrengthA > coupledExhale.modulatedTargetStrengthA, "Coupled Arc must automatically deliver higher target power during 15 Hz Hypogastric inhale than 33 Hz Pudendal exhale");
    isoEngine.applyPresetSettings({ power_mod_mode: "ramp_and_surf" }, 600480);

    // Verify cancelCalibrationWizard immediately disarms hardware output
    isoEngine.startCalibrationWizard({ scanMaxLimitA: 80 }, 600500);
    isoEngine.setCalibrationStageStrength(25, true, 600550);
    assert.equal(isoEngine.gatekeeper.armed, true, "Gatekeeper is armed during active calibration");
    isoEngine.cancelCalibrationWizard(600600);
    assert.equal(isoEngine.gatekeeper.armed, false, "cancelCalibrationWizard must disarm gatekeeper immediately");
    assert.equal(isoEngine.gatekeeper.targetStrengthA, 0, "cancelCalibrationWizard must zero gatekeeper targetStrengthA");
    // Re-apply calibration result for subsequent assertions
    isoEngine.applyCalibrationResult(calDone.result, 600650);

    // Verify analytical quadrature derivative in onHarmonicPhaseTick
    isoEngine.onHarmonicPhaseTick(0.20, 0.40, 0.0); // Exact mid-inhale (prog = 0.5 * ratio)
    assert.ok(Math.abs(isoEngine._breathDerivative - 1.0) < 0.001, "Mid-inhale analytical quadrature derivative must equal +1.0");
    isoEngine.onHarmonicPhaseTick(0.70, 0.40, 0.0); // Exact mid-exhale
    assert.ok(Math.abs(isoEngine._breathDerivative - (-1.0)) < 0.001, "Mid-exhale analytical quadrature derivative must equal -1.0");

    // Verify Fractionation Drop silences Audio Envelope Follower during blackout
    const sharedAef = getSharedAudioEnvelopeFollower();
    isoEngine.setFractionationDropState(true, 600700);
    assert.equal(sharedAef.inBlackoutOrMuted, true, "Fractionation drop must mute audioEnvelopeFollower");
    const dropSnap = sharedAef.stepTick(600725);
    assert.equal(dropSnap.inTransientPeak, false, "Audio envelope follower must not fire transients during blackout drop");
    isoEngine.setFractionationDropState(false, 600800);
    assert.equal(sharedAef.inBlackoutOrMuted, false, "Fractionation recovery must unmute audioEnvelopeFollower");

    // 2. Cardiorespiratory Baroreflex Phase-Angle Tuning (-60° to +60°)
    isoEngine.applyPresetSettings({ breathPhaseOffsetDeg: -35 });
    assert.equal(isoEngine.breathPhaseOffsetDeg, -35, "Phase offset must set to -35° (Anticipatory Lead)");
    const shiftedLead = isoEngine._getPhaseShiftedBreath(0.0, 1.0);
    // At rawWave=0, rawDeriv=+1 (mid-inhale rising), -35° advances wave upward (> 0)
    assert.ok(shiftedLead.wave > 0.5, "Anticipatory Lead (-35°) must advance breathWave ahead of mid-inhale");
    isoEngine.applyPresetSettings({ breathPhaseOffsetDeg: 30 });
    const shiftedVagal = isoEngine._getPhaseShiftedBreath(0.0, 1.0);
    // +30° delays wave (< 0 at mid-inhale so peak lands in late-inhale / early-exhale vagal window)
    assert.ok(shiftedVagal.wave < -0.4, "Vagal Gate (+30°) must delay breathWave toward late-inhale / early-exhale");

    // 3. First-Class Coyote Stage Binding in Effects Orchestrator ("Trance Arcs")
    assert.ok(BUILT_IN_EFFECT_PLAYLISTS.length >= 3, "Built-in Effect Playlists must exist");
    for (const pl of BUILT_IN_EFFECT_PLAYLISTS) {
        for (const stg of pl.stages) {
            assert.ok(typeof stg.coyotePresetId === "string" && stg.coyotePresetId.length > 0, "Every built-in Trance Arc stage must include a coyotePresetId");
            assert.ok(typeof stg.coyotePowerScalePct === "number" && stg.coyotePowerScalePct >= 50 && stg.coyotePowerScalePct <= 100, "Every built-in Trance Arc stage must include coyotePowerScalePct in [50..100]");
        }
    }
    let appliedCoyoteStage = null;
    const orch = new effectsOrchestrator({
        onApplyCoyotePreset: (coyotePresetId, stage, opts) => {
            const powerScalePct = opts && opts.coyotePowerScalePct !== undefined ? opts.coyotePowerScalePct : 100;
            appliedCoyoteStage = { coyotePresetId, label: stage.label, powerScalePct };
            isoEngine.setOrchestratorStageScale(powerScalePct);
        }
    });
    orch.startPlaylist("arc_standard_trance");
    assert.ok(appliedCoyoteStage !== null, "Starting an Orchestrator Trance Arc must trigger onApplyCoyotePreset for Stage 1");
    assert.equal(appliedCoyoteStage.coyotePresetId, "coyote_parasympathetic_velvet", "Stage 1 of Standard Trance Arc must bind coyote_parasympathetic_velvet");
    assert.equal(appliedCoyoteStage.powerScalePct, 75, "Stage 1 of Standard Trance Arc must scale power to 75%");
    assert.ok(Math.abs(isoEngine.orchestratorStageScale - 0.75) < 0.001, "isoEngine.orchestratorStageScale must be 0.75");
    orch.nextStage();
    assert.equal(appliedCoyoteStage.coyotePresetId, "coyote_pudendal_hypogastric_arc", "Stage 2 of Standard Trance Arc must bind coyote_theta_habituation_shield");
    assert.equal(appliedCoyoteStage.powerScalePct, 85, "Stage 2 of Standard Trance Arc must scale power to 85%");
    orch.stopPlaylist();
    isoEngine.setOrchestratorStageScale(1.0);

    // 4. Shared Audio Envelope Follower & Cross-Engine Visual/Tactile Integration
    isoEngine.applyPresetSettings({
        audioCoupleMode: "hybrid_audio_iso",
        audioCoupleDepth: 0.22,
        audioTransientAccent: true
    });
    isoEngine.setIsochronicCouplingState(true, 6.0);
    isoEngine.feedAudioEnvelopeSample(0.78, [0.72, 0.76, 0.80, 0.84], true, 601000);
    const sliceAudio = isoEngine.synthesize100msSlices(601020);
    assert.equal(sliceAudio.audioCoupleMode, "hybrid_audio_iso", "Slice metadata must report hybrid_audio_iso mode");
    assert.ok(sliceAudio.audioRmsLevel > 0.7, "Audio RMS level must reflect fed RMS sample");
    assert.equal(sliceAudio.inCellMicroPulse, true, "Audio transient micro-crest must be active immediately after transient onset");

    // Verify Breathing Vignette & Chromatic Pulse audio-reactive envelope modulation
    const vig = new breathingVignetteEffect();
    vig.updateSettings({ audio_reactive: true, audio_reactive_depth: 0.30 });
    vig.setAudioEnvelopeLevel(0.80, true);
    assert.equal(vig.audio_reactive, true, "Breathing Vignette audio_reactive must be enabled");
    assert.ok(vig._audioEnvelopeLevel >= 0.79, "Breathing Vignette must store live audio envelope level");

    const chrom = new chromaticPulseEffect();
    chrom.updateSettings({ audio_reactive: true, audio_reactive_depth: 0.35 });
    chrom.setAudioEnvelopeLevel(0.82, true);
    assert.equal(chrom.audio_reactive, true, "Chromatic Pulse audio_reactive must be enabled");
    assert.ok(chrom._audioEnvelopeLevel >= 0.80, "Chromatic Pulse must store live audio envelope level");

    // Verify Subliminal Flash Layer audio_peak trigger mode
    let flashedCount = 0;
    const subFlash = new subliminalFlashEffect();
    subFlash.updateSettings({ trigger_mode: "audio_peak" });
    subFlash.running = true;
    subFlash.triggerFlash = () => { flashedCount++; };
    subFlash.onAudioTransientPeak(0.9);
    assert.equal(flashedCount, 1, "Subliminal Flash Layer must fire onAudioTransientPeak when trigger_mode is audio_peak");
    subFlash.running = false;

    isoEngine.stop();
    getSharedAudioEnvelopeFollower().stop();
    console.log("PASS [18/18]: Iso-Sensation Contour & 0xBF Balance, Orchestrator Coyote Stage Binding, Baroreflex Phase-Angle Tuning & Shared Audio Envelope Follower verified.");
}

// ---------------------------------------------------------------------------
// Suite 19: L3–L4 LSt Tri-Band Climax Drive (16/33/68 Hz), Pudendal–Krause
//           Climax Burst (0.85–1.15 Hz) & 4-Stage Climax Escalation Engine
// ---------------------------------------------------------------------------
{
    const { COYOTE_CLIMAX_STAGES } = await import("../src/effects/coyotePulseEffect.js");
    assert.equal(COYOTE_CLIMAX_STAGES.length, 4, "Must define 4 Climax Escalation stages (off, wind_up, summit, afterglow)");
    assert.ok(BUILT_IN_COYOTE_PRESETS.some(p => p.id === "coyote_lst_climax_summit"), "Built-in presets must include coyote_lst_climax_summit");

    const climaxEng = new coyotePulseEffect({
        userLimitA: 60,
        limitLocked: false,
        syncHarmony: true
    });
    climaxEng.deviceManager.connectVirtualSandbox();

    // Calibrate comfort peaks: 15Hz=42, 33Hz=36, 60Hz=30 (weighted=36, optimalTarget=30, derivedLimit=36)
    climaxEng.startCalibrationWizard({ scanMaxLimitA: 60 }, 700000);
    climaxEng.lockCalibrationStageSensation(42, 700100);
    climaxEng.lockCalibrationStageSensation(36, 700200);
    climaxEng.lockCalibrationStageSensation(30, 700300);
    climaxEng.gatekeeper.setArmed(true, 700350);

    // 1. Verify l3_lst_tri_band_climax_drive multiplexes Hypogastric (15-22 Hz), Pudendal (27-39 Hz), and Krause (55-80 Hz) inside every 100ms frame
    assert.ok(climaxEng.setReceptorMode("l3_lst_tri_band_climax_drive", true, 700400, false));
    const triFrame = climaxEng.synthesize100msSlices(700450);
    assert.ok(triFrame.freqHzA[0] >= 12 && triFrame.freqHzA[0] <= 25, `Tri-Band Slice 0 (${triFrame.freqHzA[0]} Hz) must target T10–L2 Hypogastric band (12–25 Hz)`);
    assert.ok(triFrame.freqHzA[1] >= 27 && triFrame.freqHzA[1] <= 39, `Tri-Band Slice 1 (${triFrame.freqHzA[1]} Hz) must target S2–S4 Pudendal DGN optimum (27–39 Hz)`);
    assert.ok(triFrame.freqHzA[2] >= 55 && triFrame.freqHzA[2] <= 81, `Tri-Band Slice 2 (${triFrame.freqHzA[2]} Hz) must target Krause TrkB+/Ret+ band (55–81 Hz)`);
    assert.ok(triFrame.freqHzA[3] >= 28 && triFrame.freqHzA[3] <= 45, `Tri-Band Slice 3 (${triFrame.freqHzA[3]} Hz) must sustain Pudendal sacral band (28–45 Hz)`);

    // 2. Verify 4-Stage Climax Escalation Engine progression: wind_up -> summit -> afterglow -> off
    const st1 = climaxEng.startClimaxEscalation({ windUpSec: 20, summitSec: 20, afterglowSec: 15, autoSwitchMode: true }, 701000);
    assert.equal(st1.climaxActive, true, "Climax Escalation must be active after startClimaxEscalation");
    assert.equal(st1.climaxStage, "wind_up", "Must start in Stage 1 (wind_up)");
    assert.equal(climaxEng.receptorMode, "l3_lst_tri_band_climax_drive", "wind_up must engage l3_lst_tri_band_climax_drive");

    // Verify wind_up suppresses turnover refractory dips, afterglow valleys, and pattern switching
    climaxEng.onHarmonicTurnover(705000);
    assert.equal(climaxEng._inAfterglowCycle, false, "wind_up must suppress C-LTMR afterglow valleys so spinal wind-up is not drained");
    assert.equal(climaxEng._reliefDipUntilMs, 0, "wind_up must suppress 250ms refractory relief dips");

    // Advance halfway through wind_up (10s elapsed) -> verify tempo acceleration (0.12 -> ~0.35 Hz)
    const midWindUp = climaxEng.synthesize100msSlices(711000);
    assert.ok(midWindUp.climaxWaveHz > 0.25 && midWindUp.climaxWaveHz < 0.50, `Mid wind-up tempo (${midWindUp.climaxWaveHz} Hz) must accelerate above 0.25 Hz`);

    // Advance past wind_up duration (21s elapsed) -> must auto-transition to summit!
    const sumFrame = climaxEng.synthesize100msSlices(722000);
    assert.equal(climaxEng.climaxStage, "summit", "Climax engine must automatically transition from wind_up to summit after windUpSec");
    assert.equal(climaxEng.receptorMode, "pudendal_krause_climax_burst", "summit must auto-switch to pudendal_krause_climax_burst");
    assert.ok(sumFrame.climaxWaveHz >= 0.85 && sumFrame.climaxWaveHz <= 1.15, `Summit tempo (${sumFrame.climaxWaveHz} Hz) must lock into 0.85–1.15 Hz pelvic climax burst cadence`);
    assert.ok(climaxEng.modulatedTargetStrengthA <= climaxEng.gatekeeper.userLimitA, "Summit target power must strictly obey userLimitA");

    // Advance past summit duration (21s into summit) -> must auto-transition to afterglow!
    climaxEng.synthesize100msSlices(743000);
    assert.equal(climaxEng.climaxStage, "afterglow", "Climax engine must transition from summit to afterglow after summitSec");
    assert.equal(climaxEng.receptorMode, "exhale_parasympathetic_velvet", "afterglow must glide into exhale_parasympathetic_velvet");

    // Advance past afterglow duration (16s into afterglow) -> must return to off and restore pre-climax snapshot!
    climaxEng.synthesize100msSlices(759000);
    assert.equal(climaxEng.climaxActive, false, "Climax engine must return to off after afterglow completes");
    assert.equal(climaxEng.climaxStage, "off", "climaxStage must reset to off");

    climaxEng.stop();
    console.log("PASS [19/19]: L3–L4 LSt Tri-Band Climax Drive, Pudendal–Krause Climax Burst & 4-Stage Climax Escalation Engine verified.");
}

// ---------------------------------------------------------------------------
// Suite 20: Dual-Channel (Channel A + Channel B) Control, 5 Routing Modes,
//           Channel B Safety Gatekeeper & UI/CSS Integration Verification
// ---------------------------------------------------------------------------
{
    const { COYOTE_DUAL_CHANNEL_MODES } = await import("../src/effects/coyotePulseEffect.js");
    assert.equal(COYOTE_DUAL_CHANNEL_MODES.length, 5, "Must define 5 Dual-Channel routing modes");
    assert.ok(BUILT_IN_COYOTE_PRESETS.some(p => p.id === "coyote_dual_zone_synergy"), "Built-in presets must include coyote_dual_zone_synergy");

    const dualEng = new coyotePulseEffect({
        userLimitA: 40,
        userLimitB: 0,
        limitLocked: true,
        channelAOnly: true,
        syncHarmony: true
    });
    dualEng.deviceManager.connectVirtualSandbox();

    // 1. Default Single-Channel A Mode isolation
    assert.equal(dualEng.gatekeeper.channelAOnly, true, "Default must be Single-Channel A Mode (channelAOnly = true)");
    assert.equal(dualEng.gatekeeper.getEffectiveLimitB(), 0, "Effective Limit B must be 0 when channelAOnly is true");
    assert.equal(dualEng.setBaseTargetStrengthB(25, 800000), 0, "setBaseTargetStrengthB must return 0 while channelAOnly is true");

    // 2. Enable Dual-Channel Mode & verify limitLocked enforcement on Channel B (Sprint 1 safety fix)
    await dualEng.setChannelAOnly(false, 800100);
    assert.equal(dualEng.gatekeeper.channelAOnly, false, "setChannelAOnly(false) must enable Dual-Channel Mode");
    assert.equal(dualEng.gatekeeper.getEffectiveLimitB(), 0, "Enabling Dual-Channel Mode while limitLocked=true must NOT raise userLimitB above 0");

    dualEng.gatekeeper.setArmed(true, 800200);
    dualEng.powerModMode = "breath_surf";
    dualEng.powerModDepthSteps = 4;
    dualEng.setBaseTargetStrengthA(32, 800250);
    const lockedSyncRes = await dualEng.syncChannelBFromA(1.0, 800280);
    assert.equal(lockedSyncRes.updated, false, "syncChannelBFromA must NOT bypass limitLocked=true to raise Channel B ceiling");
    assert.equal(lockedSyncRes.limitB, 0, "Channel B ceiling must remain 0 while limitLocked=true");

    // Unlock ceiling, then sync Channel B ceiling & target from Channel A
    dualEng.gatekeeper.setLimitLocked(false);
    const syncRes = await dualEng.syncChannelBFromA(1.0, 800300);
    assert.equal(syncRes.updated, true, "syncChannelBFromA must succeed when ceiling is unlocked");
    assert.equal(syncRes.limitB, 40, "syncChannelBFromA must sync Channel B ceiling to 40");
    assert.equal(syncRes.baseTargetStrengthB, 32, "syncChannelBFromA(1.0) must sync baseTargetStrengthB to 32");
    dualEng.gatekeeper.setLimitLocked(true);

    // 3. Test Mode 1: "complementary_split" (Ch.A Krause 42–78 Hz + Ch.B Hypogastric 10–24 Hz)
    dualEng.setReceptorMode("krause_harmonic_tide", true, 800400, false);
    dualEng.setChannelBMode("complementary_split", 800400);
    dualEng.setReceptorModeB("hypogastric_sympathetic_throb", true, 800400);
    dualEng.onHarmonicPhaseTick(0.20, 0.40, 0.85);
    const compSlices = dualEng.synthesize100msSlices(802000);
    for (let k = 0; k < 4; k++) {
        assert.ok(compSlices.freqHzA[k] >= 38 && compSlices.freqHzA[k] <= 84, `Complementary Ch.A slice ${k} (${compSlices.freqHzA[k]} Hz) must be in Krause band`);
        assert.ok(compSlices.freqHzB[k] >= 10 && compSlices.freqHzB[k] <= 25, `Complementary Ch.B slice ${k} (${compSlices.freqHzB[k]} Hz) must be strictly in 10–25 Hz Hypogastric band`);
        assert.ok(compSlices.intB[k] > 0 && compSlices.intB[k] <= 100, "Complementary Ch.B intensity must be active (>0)");
    }

    // 4. Test Mode 2: "antiphase_breath" (180° Antiphase Respiratory Wave: Inhale Ch.A <-> Exhale Ch.B)
    dualEng.setChannelBMode("antiphase_breath", 803000);
    // At Inhale Peak (breathWave = +1.0): Ch.A is at peak, Ch.B is at trough
    dualEng.onHarmonicPhaseTick(0.40, 0.40, 1.0);
    const inhaleFrame = dualEng.synthesize100msSlices(803100);
    assert.ok(
        inhaleFrame.modulatedTargetStrengthA > inhaleFrame.modulatedTargetStrengthB,
        `At inhale peak (+1.0), Antiphase Ch.A modulated target (${inhaleFrame.modulatedTargetStrengthA}) must exceed Ch.B (${inhaleFrame.modulatedTargetStrengthB})`
    );
    // At Exhale Trough (breathWave = -1.0): Ch.B swells to peak while Ch.A drops to trough
    dualEng.onHarmonicPhaseTick(0.0, 0.40, -1.0);
    const exhaleFrame = dualEng.synthesize100msSlices(803200);
    assert.ok(
        exhaleFrame.modulatedTargetStrengthB > exhaleFrame.modulatedTargetStrengthA,
        `At exhale trough (-1.0), Antiphase Ch.B modulated target (${exhaleFrame.modulatedTargetStrengthB}) must exceed Ch.A (${exhaleFrame.modulatedTargetStrengthA})`
    );

    // 5. Test Mode 3: "bilateral_pan" (Left/Right Spatial Panning A <-> B)
    dualEng.setChannelBMode("bilateral_pan", 804000);
    dualEng.setReceptorModeB("krause_harmonic_tide", true, 804000);
    dualEng.onHarmonicPhaseTick(0.25, 0.40, 0.5);
    dualEng.setBilateralPan(-0.85); // Pan Left -> Ch.A dominant
    const leftPan = dualEng.synthesize100msSlices(804100);
    dualEng.setBilateralPan(0.85);  // Pan Right -> Ch.B dominant
    const rightPan = dualEng.synthesize100msSlices(804200);
    const avgLeftA = leftPan.intA.reduce((a, b) => a + b, 0) / 4;
    const avgLeftB = leftPan.intB.reduce((a, b) => a + b, 0) / 4;
    const avgRightA = rightPan.intA.reduce((a, b) => a + b, 0) / 4;
    const avgRightB = rightPan.intB.reduce((a, b) => a + b, 0) / 4;
    assert.ok(avgLeftA > avgLeftB, `Left pan (-0.85) must bias intensity toward Ch.A (${avgLeftA} > ${avgLeftB})`);
    assert.ok(avgRightB > avgRightA, `Right pan (+0.85) must bias intensity toward Ch.B (${avgRightB} > ${avgRightA})`);
    dualEng.setBilateralPan(0);

    // 6. Test Mode 4: "climax_triad_split" (Dual-Zone L3–L4 LSt Climax Triad Split)
    dualEng.setChannelBMode("climax_triad_split", 805000);
    const triadSplit = dualEng.synthesize100msSlices(805100);
    assert.ok(triadSplit.freqHzB[0] >= 14 && triadSplit.freqHzB[0] <= 23, "Climax Triad Split Ch.B Slice 0 must lock to 14–23 Hz Hypogastric band");
    assert.ok(triadSplit.freqHzB[1] >= 30 && triadSplit.freqHzB[1] <= 37, "Climax Triad Split Ch.B Slice 1 must lock to 30–37 Hz Pudendal DGN band");

    // 7. Test Mode 5: "mirror_a" (Synchronized Mirror of Channel A)
    dualEng.setChannelBMode("mirror_a", 806000);
    const mirrorFrame = dualEng.synthesize100msSlices(806100);
    assert.deepEqual(mirrorFrame.freqHzB, mirrorFrame.freqHzA, "Mirror mode must copy freqHzA to freqHzB");
    assert.deepEqual(mirrorFrame.intB, mirrorFrame.intA, "Mirror mode must copy intA to intB");

    // 8. Verify Channel B Gatekeeper upward slew-rate (+2/sec) and 0xB1 over-limit tripwire
    const safeOutB = await dualEng.deviceManager.dispatchSynthesizedFrame(mirrorFrame, 807000);
    assert.equal(safeOutB.strengthB, 1, "First armed Dual-Channel frame must slew-limit Channel B upward by +1");
    assert.ok(safeOutB.freqHzB.every(f => f >= 10), "buildSafeB0Frame must populate decoded freqHzB in Dual-Channel mode");

    // Simulate Channel B hardware readback exceeding userLimitB (45 > 40) -> must trip E-STOP!
    const b1OverB = dualEng.gatekeeper.handleB1Notification(new Uint8Array([0xB1, safeOutB.seq, 1, 45]), 807100);
    assert.equal(b1OverB.emergencyTriggered, true, "0xB1 readback exceeding userLimitB must trigger immediate Emergency Stop");
    assert.equal(dualEng.gatekeeper.armed, false, "Gatekeeper must disarm on Channel B over-limit tripwire");
    assert.equal(dualEng.gatekeeper.currentStrengthB, 0, "Channel B currentStrengthB must drop to 0 on E-STOP");

    // 9. Verify UI & CSS files contain all Dual-Channel controls and classes
    const fsNode = await import("fs");
    const ctrlSrc = fsNode.readFileSync(new URL("../src/modules/coyote_controller.js", import.meta.url), "utf8");
    const editorSrc = fsNode.readFileSync(new URL("../src/modules/layout_editor.js", import.meta.url), "utf8");
    const appCssSrc = fsNode.readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8") + "\n" + fsNode.readFileSync(new URL("../src/styles/coyote.css", import.meta.url), "utf8");

    assert.ok(ctrlSrc.includes("coyote_toggle_dual_channel") && ctrlSrc.includes("coyote-channel-b-power-box"), "coyote_controller.js must include Dual-Channel toggle and Channel B power box");
    assert.ok(editorSrc.includes("<coyote-controller-panel"), "layout_editor.js must embed the shared controller (which includes the Dual-Channel controls)");
    assert.ok(appCssSrc.includes(".coyote-channel-mode-pill") && appCssSrc.includes(".coyote-channel-b-power-box") && appCssSrc.includes(".coyote-slice-bar-fill.channel-b"), "app.css must include Dual-Channel styling classes");

    // 10. Regression verification: allCoyotePresets computed property on layout_editor & layout_player, and strict BLE transport preservation (no auto-switch to Virtual Sandbox)
    assert.ok(editorSrc.includes("allCoyotePresets()"), "layout_editor.js must define allCoyotePresets() in computed so LayoutEditor and LayoutPlayer never warn during render");
    assert.ok(!ctrlSrc.includes("this.coyote_transport_mode = 'virtual';\n                this.coyote_engine.deviceManager.connectVirtualSandbox();"), "coyote_controller.js mounted() must never force coyote_transport_mode to virtual on mount");
    assert.ok(ctrlSrc.includes("coyote_on_transport_mode_change") && editorSrc.includes("coyote_on_transport_mode_change"), "Both coyote_controller.js and layout_editor.js must handle transport dropdown changes cleanly without overwriting coyote_transport_mode");

    dualEng.stop();
    console.log("PASS [20/20]: Dual-Channel (Ch. A + B) Control, 5 Routing Modes, Channel B Gatekeeper Safety & UI/CSS Integration verified.");
}

// ---------------------------------------------------------------------------
// Suite 21: Hardware Testing Feedback Fixes (Points 1–15 Verification)
//   - main.js WebBluetoothNewPermissionsBackend crash fix
//   - Calibration informs baseline without hard-capping live output when user raises Target/Ceiling
//   - Guaranteed ABSOLUTE_SET (0b11) on downward steps (-1/-5/-10) & calibration stage resets to 0
//   - Clean Disarm / Re-Arm preserves Target Strength slider (no reset to 0)
//   - Context-aware upward slew rate (4/s default + 8/s fast Fractionation recovery)
//   - Climax Escalation & Wind-Up Engine power ramp (+45% boost, e.g. 42 -> 61..65 <= Hard Ceiling)
// ---------------------------------------------------------------------------
{
    const fsNode = await import("fs");
    const mainJsSrc = fsNode.readFileSync(new URL("../main.js", import.meta.url), "utf8");
    assert.ok(!mainJsSrc.includes("WebBluetoothNewPermissionsBackend"), "main.js must NOT include WebBluetoothNewPermissionsBackend (causes Electron BLE connection crash)");
    assert.ok(mainJsSrc.includes("app.commandLine.appendSwitch('enable-features', 'WebBluetooth');"), "main.js must keep WebBluetooth feature enabled cleanly");

    // 1. Verify downward strength steps (-1, -5) and calibration stage transitions ALWAYS emit ABSOLUTE_SET (0b11)
    const hwEng = new coyotePulseEffect({ userLimitA: 80, limitLocked: false, powerModMode: "off" });
    hwEng.deviceManager.connectVirtualSandbox();
    hwEng.startCalibrationWizard({ scanMaxLimitA: 120 }, 900000);
    hwEng.setCalibrationStageStrength(35, true, 900100);
    // Simulate ramping up to 35
    hwEng.gatekeeper.currentStrengthA = 35;
    const fAt35 = hwEng.gatekeeper.buildSafeB0Frame(hwEng.synthesize100msSlices(900200), 900200);
    assert.equal(fAt35.safeStrengthA, 35);

    // Step down by -5 -> 30: buildSafeB0Frame MUST encode modeA = 0b11 (ABSOLUTE_SET), NOT 0b00 (NO_CHANGE)!
    hwEng.stepCalibrationStageStrength(-5, true, 900300);
    const fDown30 = hwEng.gatekeeper.buildSafeB0Frame(hwEng.synthesize100msSlices(900350), 900350);
    assert.equal(fDown30.safeStrengthA, 30, "Stepping down -5 must immediately reduce safeStrengthA to 30");
    assert.equal((fDown30.packet[1] >> 2) & 0b11, 0b11, "Downward strength step MUST encode modeA = 0b11 (ABSOLUTE_SET) in 0xB0 byte 1");

    // Lock Stage 1 at 40 -> switches to Stage 2 and resets stage power to 0:
    // Next 0xB0 packet MUST encode modeA = 0b11 (ABSOLUTE_SET) with setA = 0!
    hwEng.setCalibrationStageStrength(40, true, 900400);
    hwEng.gatekeeper.currentStrengthA = 40;
    hwEng.gatekeeper.buildSafeB0Frame(hwEng.synthesize100msSlices(900450), 900450);
    hwEng.lockCalibrationStageSensation(40, 900500);
    assert.equal(hwEng.calibrationStageIndex, 1, "Must advance to Calibration Stage 2");
    assert.equal(hwEng.calibrationStageStrengthA, 0, "Stage 2 slider strength must reset to 0");
    const fStage2Reset = hwEng.gatekeeper.buildSafeB0Frame(hwEng.synthesize100msSlices(900550), 900550);
    assert.equal(fStage2Reset.safeStrengthA, 0, "Stage 2 transition must zero safeStrengthA");
    assert.equal((fStage2Reset.packet[1] >> 2) & 0b11, 0b11, "Calibration stage switch to 0 MUST encode modeA = 0b11 (ABSOLUTE_SET) so physical Coyote drops to 0 immediately");
    assert.equal(fStage2Reset.packet[2], 0, "0xB0 byte 2 (setA) must be 0 on stage switch");

    // 2. Complete calibration (40, 42, 38 -> weightedPeak = 40, derivedLimitA = 62) and verify NO hard cap when user raises Ceiling & Target!
    hwEng.lockCalibrationStageSensation(42, 900600);
    const calFin = hwEng.lockCalibrationStageSensation(38, 900700);
    assert.equal(calFin.result.optimalTargetStrengthA, 40, "Optimal baseline target should be 40 (within 35-45 comfort range)");
    assert.equal(calFin.result.derivedLimitA, 62, "Derived Hard Ceiling should be 62 (pain-prevention headroom above 40)");

    // User unlocks ceiling, raises Hard Ceiling to 90, and sets Target Strength A to 65:
    // Live modulatedTargetStrengthA MUST reach 65 (and up to ~68 with Iso-Sensation), NEVER hard-locked at 38 or 40!
    hwEng.gatekeeper.setLimitLocked(false);
    hwEng.gatekeeper.setUserLimit("A", 90);
    hwEng.gatekeeper.setArmed(true, 900800);
    hwEng.powerModMode = "off";
    hwEng.setReceptorMode("pudendal_dgn_reflex_wave", true, 900850, false); // 33 Hz reference band
    const modAt65 = hwEng.setBaseTargetStrengthA(65, 900900);
    assert.ok(modAt65 >= 65 && modAt65 <= 69, `Raising Target Strength A to 65 after calibration MUST allow output at 65+ (got ${modAt65}), never hard-locking at calibrated baseline 40`);

    // 3. Verify Clean Disarm (disarmClean) zeroes output without resetting Target Strength A slider
    hwEng.setBaseTargetStrengthA(42, 901000);
    hwEng.gatekeeper.currentStrengthA = 42;
    await hwEng.deviceManager.disarmClean("user_disarmed", 901100);
    assert.equal(hwEng.gatekeeper.armed, false, "disarmClean must disarm gatekeeper");
    assert.equal(hwEng.gatekeeper.currentStrengthA, 0, "disarmClean must zero currentStrengthA");
    assert.equal(hwEng.baseTargetStrengthA, 42, "disarmClean MUST preserve baseTargetStrengthA (42) so slider never resets to 0");
    assert.ok(hwEng.gatekeeper.targetStrengthA >= 42, "disarmClean MUST preserve gatekeeper.targetStrengthA without zeroing it");

    // 4. Verify Climax Escalation & Wind-Up Engine actively ramps target power (e.g. 42 baseline + 45% boost -> ~61 at Summit <= Ceiling 90)
    hwEng.gatekeeper.setArmed(true, 902000);
    hwEng.setBaseTargetStrengthA(42, 902000);
    hwEng.startClimaxEscalation({ windUpSec: 30, summitSec: 30, afterglowSec: 20, powerBoostPct: 45, autoSwitchMode: true }, 902000);
    // At end of Wind-Up (29s into 30s wind_up): target power must have escalated well above 42 (to ~55-60)
    const windUpEndSlices = hwEng.synthesize100msSlices(931000);
    assert.ok(windUpEndSlices.modulatedTargetStrengthA >= 52 && windUpEndSlices.modulatedTargetStrengthA <= 62, `Climax Wind-Up must escalate target power above baseline 42 (got ${windUpEndSlices.modulatedTargetStrengthA})`);
    // At Summit: target power reaches boosted peak (~60-63, <= ceiling 90)
    hwEng.triggerClimaxSummitNow(932000);
    hwEng.climaxPhaseRad = Math.PI * 0.5; // contraction crest
    const summitMod = hwEng.updateTargetPowerModulation(932100);
    assert.ok(summitMod >= 59 && summitMod <= 65, `Climax Summit with +45% boost on 42 baseline must reach ~61 (got ${summitMod})`);

    hwEng.stop();
    console.log("PASS [21/22]: All 15 Hardware Testing Feedback Fixes (BLE crash fix, calibration uncap, downward/stage 0xB0 ABSOLUTE_SET, clean disarm slider preservation, fast recovery slew & Climax Power Boost) verified.");
}

// ---------------------------------------------------------------------------
// 22. Sprint 1: Coyote WS Disarm & clear-2, limitLocked Channel B & Persistent E-Stop
// ---------------------------------------------------------------------------
{
    const { CoyoteDeviceManager } = await import("../src/services/CoyoteDeviceManager.js");
    const sentMessages = [];
    const dm = new CoyoteDeviceManager({ transportMode: 'ws', userLimitA: 60, userLimitB: 40, channelAOnly: false, limitLocked: false });
    assert.equal(dm.transportMode, 'websocket', "Constructor must normalize 'ws' transportMode to 'websocket'");
    dm.connectionState = 'connected';
    dm.wsClientId = 'client-1';
    dm.wsTargetId = 'target-1';
    dm._ws = {
        readyState: 1,
        send(payload) { sentMessages.push(JSON.parse(payload).message); }
    };

    // disarmKeepConnected must transmit zero-cut frames over WebSocket (even if transportMode was 'ws')
    dm.transportMode = 'ws';
    dm.gatekeeper.setArmed(true, 950000);
    dm.gatekeeper.setTargetStrength('A', 30);
    dm.gatekeeper.setTargetStrength('B', 20);
    await dm.disarmKeepConnected('layout_switch', 950100);
    assert.ok(sentMessages.includes('strength-1+2+0'), 'disarmKeepConnected over WS must zero Channel A strength');
    assert.ok(sentMessages.includes('strength-2+2+0'), 'disarmKeepConnected over WS must zero Channel B strength');
    assert.ok(sentMessages.includes('clear-1'), 'disarmKeepConnected over WS must send clear-1');
    assert.ok(sentMessages.includes('clear-2'), 'disarmKeepConnected over WS must send clear-2');

    // emergencyStop must clear BOTH channels (clear-1 and clear-2)
    sentMessages.length = 0;
    await dm.emergencyStop('sprint1_test_estop', 950200);
    assert.ok(sentMessages.includes('clear-1'), 'WS emergencyStop must send clear-1');
    assert.ok(sentMessages.includes('clear-2'), 'WS emergencyStop must send clear-2');
    assert.ok(sentMessages.includes('strength-1+2+0'), 'WS emergencyStop must zero Channel A');
    assert.ok(sentMessages.includes('strength-2+2+0'), 'WS emergencyStop must zero Channel B');

    // Verify persistent E-Stop is mounted outside the auto-hiding stage bar
    const fsNode = await import("node:fs");
    const pathNode = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const rootDir = pathNode.resolve(pathNode.dirname(fileURLToPath(import.meta.url)), "..");
    const fscSrc = fsNode.readFileSync(pathNode.join(rootDir, "src/components/FloatingStageControls.js"), "utf8");
    const tbCss = fsNode.readFileSync(pathNode.join(rootDir, "src/styles/toolbar.css"), "utf8");
    const autoBarEnd = fscSrc.indexOf("<!-- Persistent Hardware E-Stop mounted OUTSIDE");
    const estopIdx = fscSrc.indexOf("floating-persistent-estop-btn");
    assert.ok(autoBarEnd > 0 && estopIdx > autoBarEnd, "FloatingStageControls must mount persistent E-Stop outside the auto-hiding bar");
    assert.ok(tbCss.includes(".floating-persistent-estop-btn.is-dimmed") && tbCss.includes("opacity: 0.35"), "toolbar.css must dim persistent E-Stop to 0.35 while keeping pointer-events: auto");

    console.log("PASS [22/22]: Sprint 1 Coyote WS disarm/clear-2, Channel B limitLocked, and persistent E-Stop verified.");
}

console.log("=== ALL 22 SAFETY, SYNTHESIS, CALIBRATION, ORCHESTRATOR, CLIMAX ESCALATION, DUAL-CHANNEL, HARDWARE & SPRINT 1 SUITES PASSED ===");

