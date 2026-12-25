/**
 * tests/focstim_v27_integration.test.js
 * Comprehensive End-to-End Verification Suite for the FOC-Stim V4 (v2.7) Multi-Oscillator
 * Integration into HypnoStation.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCppTest as runNativeCppTest } from './helpers/nativeCppRunner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FIRMWARE_DIR = path.join(ROOT_DIR, 'Firmware');

function runCppCheck(name, cppSource, extraFlags = []) {
    return runNativeCppTest(name, cppSource, {
        includeDirs: [FIRMWARE_DIR],
        extraFlags,
        hostNativeTest: false,
        warnings: false
    });
}
import {
    FOCSTIM_FIRMWARE_VERSION,
    FOCSTIM_MAX_JSON_LINE_BYTES,
    FOCSTIM_HARD_CEILING_MAX,
    FOCSTIM_HARD_MAX_BODY_AMPS,
    FOCSTIM_EVENT_FLAGS,
    FOCSTIM_RECEPTOR_MODE_IDS,
    FOCSTIM_SPATIAL_MODE_IDS,
    FOCSTIM_TOPOLOGIES,
    FOCSTIM_STM32_OUTPUT_MODES,
    computeFocStimChallengeDigest,
    deriveFocStimSessionKey,
    computeFocStimSessionMessageMac,
    attachFocStimSessionMac,
    encodeDisarmLine,
    encodeHelloLine,
    validateFocStimToken,
    generateRandomFocStimToken,
    encodeMacroJsonLine,
    encodeVoicesJsonLine,
    encodeCalJsonLine,
    encodeStandaloneJsonLine,
    synthesizeFocStimVoiceTriadForMode,
    crossfadeFocStimVoiceTriads,
    parseFocStimLine
} from '../src/services/FocStimProtocol.js';
import { FocStimDeviceManager } from '../src/services/FocStimDeviceManager.js';
import { FocStimTcpKeepaliveBridge } from '../src/services/FocStimTcpKeepaliveBridge.js';
import { coyotePulseEffect } from '../src/effects/coyotePulseEffect.js';

console.log('=== Running FOC-Stim V4 (v2.7) Multi-Oscillator Protocol, Security & Engine Integration Suite ===');

// ---------------------------------------------------------------------------
// 1. Verify 64-Bit FNV-1a Challenge-Response Digest against C++ Reference
// ---------------------------------------------------------------------------
{
    const cppSource = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cstdio>
    int main() {
        const char* tokens[] = {"hs4-TestSecretToken099", "f4-9a8b7c6d5e4f3a2b", "Custom_Token_2026_V28!"};
        const char* nonces[] = {"a1b2c3d400112233445566778899aabb", "deadbeefcafebabe0123456789abcdef", "0123456789abcdeffedcba9876543210"};
        for (int i = 0; i < 3; ++i) {
            char hex[65] = {0};
            focstim_hybrid::NetworkSecurityPolicy::computeChallengeDigest(tokens[i], nonces[i], hex);
            printf("%s\\n", hex);
        }
        return 0;
    }
    `;
    const cppOut = runCppCheck('test_hmac_v28', cppSource)
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean);

    const testVectors = [
        ['hs4-TestSecretToken099', 'a1b2c3d400112233445566778899aabb'],
        ['f4-9a8b7c6d5e4f3a2b', 'deadbeefcafebabe0123456789abcdef'],
        ['Custom_Token_2026_V28!', '0123456789abcdeffedcba9876543210']
    ];

    for (let i = 0; i < testVectors.length; i++) {
        const [tok, nonce] = testVectors[i];
        const jsDigest = computeFocStimChallengeDigest(tok, nonce);
        assert.equal(jsDigest.length, 64, 'HMAC-SHA256 digest must be 64 hex characters');
        assert.equal(jsDigest, cppOut[i], `JS HMAC-SHA256 digest (${jsDigest}) must match C++ firmware (${cppOut[i]})`);
    }

    // Validate token policy (v2.7 Issue #3)
    assert.equal(validateFocStimToken('hypnostation-v4').valid, false, 'Legacy default token must be rejected');
    assert.equal(validateFocStimToken('short').valid, false, 'Tokens < 12 chars must be rejected');
    assert.equal(validateFocStimToken('has space in token').valid, false, 'Tokens with spaces must be rejected');
    const randTok = generateRandomFocStimToken(22);
    assert.equal(validateFocStimToken(randTok).valid, true, 'Generated random token must be valid');

    console.log('PASS [1/6]: 64-bit FNV-1a challenge-response HMAC matches C++ firmware bit-for-bit & token policy verified.');
}

// ---------------------------------------------------------------------------
// 2. Verify < 512B Line Bounds, NaN/Inf Sanitizer & 12-Mode / 4-Topology Coverage
// ---------------------------------------------------------------------------
{
    for (let modeIdx = 0; modeIdx < FOCSTIM_RECEPTOR_MODE_IDS.length; modeIdx++) {
        const modeId = FOCSTIM_RECEPTOR_MODE_IDS[modeIdx];
        for (let spatialIdx = 0; spatialIdx < FOCSTIM_SPATIAL_MODE_IDS.length; spatialIdx++) {
            for (const topoObj of FOCSTIM_TOPOLOGIES) {
                for (const stmObj of FOCSTIM_STM32_OUTPUT_MODES) {
                    const macroLine = encodeMacroJsonLine({
                        armed: 1,
                        mode: modeId,
                        topo: topoObj.id,
                        stm_mode: stmObj.id,
                        spatial: FOCSTIM_SPATIAL_MODE_IDS[spatialIdx],
                        climax: 2,
                        climax_prog: NaN, // Inject NaN to test sanitizer (v2.7 Issue #24)
                        power: Infinity,  // Inject Infinity
                        ceil: 999.0,      // Exceeds 80.0 hard ceiling
                        slew: -50.0,
                        breath: NaN,
                        dadt: -Infinity,
                        pan: 5.0,
                        boost: 200.0,
                        baro_deg: -999.0,
                        floor_pct: 150.0,
                        audio_rms: NaN,
                        audio_depth: 9.0,
                        iso_mod: Infinity,
                        iso_depth: -3.0,
                        inDrop: true,
                        stutterTick: true,
                        stut_seq: 42,
                        drop_seq: 19
                    });

                    assert.ok(macroLine.endsWith('\n'), 'Macro line must end with newline');
                    assert.ok(macroLine.length <= FOCSTIM_MAX_JSON_LINE_BYTES, `Macro line (${macroLine.length}B) must be <= ${FOCSTIM_MAX_JSON_LINE_BYTES}B`);
                    assert.ok(!macroLine.includes('NaN') && !macroLine.includes('Infinity'), 'Macro line must never contain NaN or Infinity');

                    const parsedMacro = JSON.parse(macroLine.trim());
                    assert.equal(parsedMacro.type, 'macro');
                    assert.equal(parsedMacro.mode, modeIdx);
                    assert.equal(parsedMacro.topo, topoObj.id);
                    assert.equal(parsedMacro.stm_mode, stmObj.id);
                    assert.equal(parsedMacro.ceil, FOCSTIM_HARD_CEILING_MAX);
                    assert.ok(parsedMacro.power <= parsedMacro.ceil);
                    assert.ok((parsedMacro.flags & FOCSTIM_EVENT_FLAGS.FLAG_FRACTIONATION_DROP) !== 0);
                    assert.ok((parsedMacro.flags & FOCSTIM_EVENT_FLAGS.FLAG_STUTTER_TICK) !== 0);

                    const triad = synthesizeFocStimVoiceTriadForMode(modeId, {
                        armed: 1,
                        topo: topoObj.id,
                        stm_mode: stmObj.id,
                        power: 50.0,
                        ceil: 75.0,
                        breath: 0.65,
                        dadt: 0.35,
                        pan: -0.4
                    });
                    const voicesLine = encodeVoicesJsonLine(triad);
                    assert.ok(voicesLine.length <= FOCSTIM_MAX_JSON_LINE_BYTES, `Voices line (${voicesLine.length}B) must be <= ${FOCSTIM_MAX_JSON_LINE_BYTES}B`);
                    const parsedVoices = JSON.parse(voicesLine.trim());
                    const ampSum = parsedVoices.v0[0] + parsedVoices.v1[0] + parsedVoices.v2[0];
                    assert.ok(ampSum <= 1.001, `Voice amplitudes must sum to <= 1.0 (got ${ampSum})`);
                    if (topoObj.id === 1) {
                        assert.equal(parsedVoices.v0[6], 0, '2P Bipolar must zero Ch. C');
                        assert.equal(parsedVoices.v0[7], 0, '2P Bipolar must zero Ch. D');
                    }
                }
            }
        }
    }

    const calLine = encodeCalJsonLine({ cal15: NaN, cal33: 40, cal60: 45, zero_amps: -1, max_amps: 0.500 });
    const parsedCal = JSON.parse(calLine.trim());
    assert.equal(parsedCal.max_amps, FOCSTIM_HARD_MAX_BODY_AMPS, 'max_amps must clamp to 0.120 A');
    assert.equal(parsedCal.zero_amps, 0, 'zero_amps must clamp to >= 0');

    console.log('PASS [2/6]: All 12 modes × 5 spatial × 4 topologies × 2 STM32 modes obey < 512B limit & zero-NaN sanitizer.');
}

// ---------------------------------------------------------------------------
// 3. Verify Wi-Fi TCP (Port 55533) Challenge-Response Authentication & Urgent Disarm
// ---------------------------------------------------------------------------
{
    const deviceSecret = 'hs4-TestDeviceSecret2026';
    const serverNonce = '7f8e9a0b1c2d3e4f';
    const sentLines = [];

    const mockTcpTransport = {
        onLine: null,
        async connect() {
            return true;
        },
        async send(line) {
            const trimmed = line.trim();
            sentLines.push(trimmed);
            if (trimmed === 'getchallenge') {
                setTimeout(() => {
                    this.onLine && this.onLine(JSON.stringify({ type: 'challenge', nonce: serverNonce }));
                }, 5);
            } else if (trimmed.startsWith('auth_hmac ')) {
                const clientDigest = trimmed.slice(10).trim();
                const expectedDigest = computeFocStimChallengeDigest(deviceSecret, serverNonce);
                setTimeout(() => {
                    if (clientDigest === expectedDigest) {
                        this.onLine && this.onLine(JSON.stringify({ type: 'ack', cmd: 'auth_hmac', tcp_auth: true }));
                    } else {
                        this.onLine && this.onLine(JSON.stringify({ type: 'error', reason: 'auth_hmac_failed' }));
                    }
                }, 5);
            } else if (trimmed.startsWith('{"type":"hello"')) {
                setTimeout(() => {
                    this.onLine && this.onLine(`$HYPNO,telem,${JSON.stringify({
                        fw: FOCSTIM_FIRMWARE_VERSION,
                        op_mode: 'STREAMER',
                        armed: false,
                        tcp_auth: true,
                        tok_prov: true,
                        tick_hz: 25.0,
                        knob_pct: 72.5
                    })}`);
                }, 5);
            }
        },
        async disconnect() {}
    };

    const dm = new FocStimDeviceManager({ pairingToken: deviceSecret });
    const connRes = await dm.connectWifiTcp({
        host: '192.168.4.1',
        port: 55533,
        token: deviceSecret,
        mockTcpTransport
    });
    assert.equal(connRes.ok, true, 'TCP challenge-response connection should succeed with matching token');
    assert.ok(sentLines.includes('getchallenge'), 'Must request challenge nonce');
    assert.ok(sentLines.some(l => l.startsWith('auth_hmac ')), 'Must send auth_hmac digest');
    assert.ok(sentLines.some(l => l.startsWith('{"type":"hello"') && l.includes('"seq":1') && l.includes('"mac":"')), 'Must send session-MAC-signed hello after authentication');

    await new Promise(r => setTimeout(r, 20));
    assert.equal(dm.telemetry.tcp_auth, true);
    assert.equal(dm.telemetry.knob_pct, 72.5);

    // Test urgent emergency stop over authenticated TCP (must send signed JSON disarm)
    await dm.emergencyStop('unit_test_estop');
    const estopLine = sentLines[sentLines.length - 1];
    assert.ok(estopLine.startsWith('{"type":"disarm"') && estopLine.includes('"seq":2') && estopLine.includes('"mac":"'), 'Emergency stop over authenticated TCP must immediately flush signed disarm');
    await dm.disconnect();

    // Verify wrong token fails authentication
    const badDm = new FocStimDeviceManager({ pairingToken: 'hs4-WrongSecretToken000' });
    const badRes = await badDm.connectWifiTcp({
        host: '192.168.4.1',
        port: 55533,
        token: 'hs4-WrongSecretToken000',
        mockTcpTransport
    });
    assert.equal(badRes.ok, false, 'Wrong pairing token must fail TCP challenge-response');

    console.log('PASS [3/6]: Wi-Fi TCP (:55533) getchallenge -> auth_hmac -> hello -> disarm flow verified.');
}

// ---------------------------------------------------------------------------
// 4. Verify USB WebSerial Provisioning & Telemetry Normalization
// ---------------------------------------------------------------------------
{
    const usbLines = [];
    let readableController = null;
    const mockSerialPort = {
        readable: new ReadableStream({
            start(controller) {
                readableController = controller;
            }
        }),
        async open() {},
        async writeLine(line) {
            const trimmed = line.trim();
            usbLines.push(trimmed);
            // Firmware v3.3+: connect waits for hello_ack; tcparm replies with an ack
            if (trimmed === '$HYPNO,hello' && readableController) {
                readableController.enqueue(new TextEncoder().encode(
                    '$HYPNO,hello_ack,{"fw":"3.3","ip":"0.0.0.0","tcp_port":55533,"tcp_arm_en":false,"tok_prov":true}\r\n'
                ));
            }
            if (trimmed.startsWith('tcparm ') && readableController) {
                const allow = trimmed.endsWith('1');
                readableController.enqueue(new TextEncoder().encode(
                    `{"type":"ack","tcp_arming_allowed":${allow},"tcp_arm_en":${allow}}\r\n`
                ));
            }
            if (trimmed === 'showtoken' && readableController) {
                const reply = JSON.stringify({
                    type: 'token_info',
                    token: 'f4-usbProvisionedToken99',
                    provisioned: true,
                    tcp_arm_en: false,
                    tcp_bridge_en: false
                }) + '\n';
                readableController.enqueue(new TextEncoder().encode(reply));
            }
        },
        async close() {
            if (readableController) {
                try { readableController.close(); } catch (_) {}
            }
        }
    };

    const dm = new FocStimDeviceManager();
    const res = await dm.connectUsbSerial({ mockSerialPort });
    assert.equal(res.ok, true);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(dm.pairingToken, 'f4-usbProvisionedToken99', 'USB showtoken should populate pairingToken');

    await dm.setTcpArmPolicy(true);
    assert.ok(usbLines.includes('tcparm 1'));
    await dm.setHarmonicSteerSign(-1);
    assert.ok(usbLines.includes('steersign -1'));
    await dm.syncCalibration({ cal15: 30, cal33: 36, cal60: 42, zero_amps: 0.0025, max_amps: 0.115 });
    assert.ok(usbLines.includes('setcal 0.0025 0.115'), 'USB syncCalibration must send setcal <zero> <max>');

    await dm.disconnect();
    console.log('PASS [4/6]: USB WebSerial startup handshake, token discovery & setcal/tcparm/steersign provisioning verified.');
}

// ---------------------------------------------------------------------------
// 5. Verify Standalone 10s Physical Button Confirmation & Watchdog Latch Recovery
// ---------------------------------------------------------------------------
{
    const dm = new FocStimDeviceManager();
    dm.connectVirtualSandbox();

    // Request Standalone Mode (v2.7 Issue #4)
    const saRes = await dm.requestStandaloneMode({
        enable: true,
        armed: true,
        mode: 'krause_harmonic_tide',
        topo: 4,
        power: 38.0,
        ceil: 72.0
    });
    assert.equal(saRes.ok, true);
    assert.equal(dm.telemetry.sa_pend, true, 'Standalone must enter sa_pend (awaiting physical button) before arming');
    assert.equal(dm.telemetry.armed, false, 'Standalone must NOT arm before physical button press');

    // Simulate physical rotary button press within 10s window
    const btnRes = dm.simulatePhysicalButtonPress();
    assert.equal(btnRes.ok, true);
    assert.equal(dm.telemetry.sa_pend, false);
    assert.equal(dm.telemetry.sa_conf, true);
    assert.equal(dm.telemetry.armed, true, 'Standalone must arm after physical button press');
    assert.ok(dm.telemetry.master_mA > 0, 'Virtual sandbox must report positive master_mA once armed');

    // Simulate Watchdog Latched Disarm (v2.7 Issue #8)
    dm._handleIncomingLine(JSON.stringify({ type: 'error', reason: 'watchdog_latched_disarm' }));
    assert.equal(dm.telemetry.latch, true);
    assert.equal(dm.telemetry.armed, false);

    // Clear Watchdog Latch via explicit disarm
    await dm.clearWatchdogLatch();
    assert.equal(dm.telemetry.latch, false);

    await dm.disconnect();
    console.log('PASS [5/6]: Standalone 10s physical button confirmation (sa_pend -> sa_conf) & Watchdog Latch recovery verified.');
}

// ---------------------------------------------------------------------------
// 6. Verify Unified coyotePulseEffect Dual-Backend Streaming, Crossfade Voices & Rising-Edge Drop Cut
// ---------------------------------------------------------------------------
{
    let lastTickPayload = null;
    const engine = new coyotePulseEffect({
        hardwareBackend: 'focstim_v4',
        userLimitA: 72,
        limitLocked: false,
        receptorMode: 'l3_lst_tri_band_climax_drive',
        onTelemetryTick: (payload) => {
            lastTickPayload = payload;
        }
    });

    engine.focstimManager.connectVirtualSandbox();
    engine.focstimManager.topology = 3; // 4P Quad
    engine.deviceManager.connectVirtualSandbox();
    engine.running = true;
    engine.setBaseTargetStrengthA(44);
    engine.gatekeeper.setArmed(true, Date.now());

    await engine._runSynthesisTick();
    assert.ok(lastTickPayload, 'Telemetry tick payload must be emitted');
    assert.equal(lastTickPayload.hardwareBackend, 'focstim_v4');
    assert.ok(lastTickPayload.focstimVoiceTriad, '3-Voice triad must be included in tick payload');
    assert.ok(engine.focstimManager.lastSentLine.includes('"type":"macro"'), 'Normal tick must stream macro JSON frame');
    assert.ok(engine.focstimManager.telemetry.master_mA > 0, 'Armed macro frame must drive positive master_mA');

    // Trigger 1.8s pattern crossfade -> v4 keeps crossfades on macro frames (device-side xf_s crossfade)
    engine.advancePatternNow(Date.now());
    await engine._runSynthesisTick();
    assert.ok(engine.focstimManager.lastSentLine.includes('"type":"macro"'), 'v4 pattern crossfade must stay on macro frames for device-side xf_s crossfading');

    // Trigger rising-edge Fractionation Drop -> should immediately increment drop_seq and flush cut frame
    const prevDropSeq = engine.focstimManager.dropSeq;
    engine.onFractionationDrop(true, Date.now());
    await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.focstimManager.dropSeq, prevDropSeq + 1, 'Fractionation drop rising edge must increment drop_seq');
    assert.ok(engine.focstimManager.lastSentLine.includes(`"drop_seq":${prevDropSeq + 1}`), 'Urgent drop frame must carry incremented drop_seq');

    // Stop / E-Stop must disarm both backends
    engine.stop();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(engine.focstimManager.armed, false);
    assert.equal(engine.focstimManager.telemetry.master_mA, 0);

    console.log('PASS [6/6]: Unified coyotePulseEffect 20Hz macro streaming, 1.8s crossfade 3-voice override, rising-edge drop cut & E-Stop verified.');
}


// ---------------------------------------------------------------------------
// 7. Verify v2.10 Full-Payload Session MAC (JS <-> C++ Byte-Identical), Weak Token Reject & Error "msg" Parsing
// ---------------------------------------------------------------------------
{
    // Issue #11: Weak patterns ("password1234", "qwerty123456") rejected by validateFocStimToken
    assert.equal(validateFocStimToken('password1234').valid, false);
    assert.equal(validateFocStimToken('qwerty123456').valid, false);

    // Issue #15: parseFocStimLine reads firmware "msg" field on error replies
    const errObj = parseFocStimLine('{"type":"error","msg":"unauthorized_or_policy_denied"}');
    assert.equal(errObj.kind, 'error');
    assert.equal(errObj.msg, 'unauthorized_or_policy_denied');
    assert.equal(errObj.reason, 'unauthorized_or_policy_denied');

    // Issue #15: computeFocStimSessionMessageMac does NOT coerce seq=0 to 1
    const sessKey = deriveFocStimSessionKey('hs4-TestSecretToken099', 'a1b2c3d400112233445566778899aabb');
    const macSeq0 = computeFocStimSessionMessageMac(sessKey, 0, 'macro', '{"type":"macro","seq":0}');
    const macSeq1 = computeFocStimSessionMessageMac(sessKey, 1, 'macro', '{"type":"macro","seq":1}');
    assert.notEqual(macSeq0, macSeq1, 'seq=0 must not be coerced to seq=1');

    // Issue #1 & #4: Encode MAC-wrapped macro, voices, disarm, hello, and cal lines in JS and verify in C++
    const macMacroLine = encodeMacroJsonLine({ armed: 0, power: 35.0, ceil: 75.0, boost: 40.0, climax: 1 }, { sessionKey: sessKey, seq: 1 }).trim();
    const macVoicesLine = encodeVoicesJsonLine({ armed: 0, power: 25.0, ceil: 70.0 }, { sessionKey: sessKey, seq: 2 }).trim();
    const macDisarmLine = encodeDisarmLine(true, { sessionKey: sessKey, seq: 3 }).trim();
    const macHelloLine = encodeHelloLine(false, { sessionKey: sessKey, seq: 4 }).trim();
    const macCalLine = encodeCalJsonLine({ zero_amps: 0.002, max_amps: 0.100 }, { sessionKey: sessKey, seq: 5 }).trim();

    // Tampered macro line where attacker changes power from 0.0 to 180.0 while keeping seq=1 and mac:
    const tamperedMacroLine = macMacroLine.replace('"power":0', '"power":180');

    const cppMacTest = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cstdio>
    int main() {
        focstim_hybrid::NetworkSecurityPolicy pol;
        assert(pol.setToken("hs4-TestSecretToken099", true));
        pol.require_tcp_session_mac = true;
        std::strncpy(pol.active_challenge, "a1b2c3d400112233445566778899aabb", sizeof(pol.active_challenge) - 1);
        char digest[65] = {0};
        focstim_hybrid::computeFocStimChallengeDigest("hs4-TestSecretToken099", "a1b2c3d400112233445566778899aabb", digest);
        assert(pol.verifyChallengeResponse(digest, 1000, 0xC0A8010Au));

        // 1) Tampered macro line must be rejected!
        assert(!pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(tamperedMacroLine)}, false, 1010, 0xC0A8010Au));
        // 2) Authentic JS-encoded macro, voices, disarm, hello, cal lines must all pass verifySessionMac!
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(macMacroLine)}, false, 1020, 0xC0A8010Au));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(macVoicesLine)}, false, 1030, 0xC0A8010Au));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(macDisarmLine)}, false, 1040, 0xC0A8010Au));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(macHelloLine)}, false, 1050, 0xC0A8010Au));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(macCalLine)}, false, 1060, 0xC0A8010Au));
        puts("CPP_MAC_OK");
        return 0;
    }
    `;
    const macOut = runCppCheck('test_js_cpp_mac_v210', cppMacTest, ['-Wall', '-Wextra']);
    assert.equal(macOut, 'CPP_MAC_OK');
    // Item 1 (v2.10 Final Compact Patch): Auto-incrementing monotonic seq (macro -> macro -> disarm)
    // and unconditional C++ verifySessionMac acceptance of MAC'd disarm even with stale seq
    const autoKey = deriveFocStimSessionKey('hs4-TestSecretToken099', 'feedfacecafebabe0123456789abcdef');
    const autoMacro1 = encodeMacroJsonLine({ armed: 1, power: 22.0, ceil: 70.0 }, { sessionKey: autoKey }).trim();
    const autoMacro2 = encodeMacroJsonLine({ armed: 1, power: 28.0, ceil: 70.0 }, { sessionKey: autoKey }).trim();
    const autoDisarm3 = encodeDisarmLine(true, { sessionKey: autoKey }).trim();
    const staleMacDisarm = encodeDisarmLine(true, { sessionKey: autoKey, seq: 1 }).trim();
    const staleMacMacroDisarm = encodeMacroJsonLine({ armed: 0, power: 0.0, ceil: 70.0 }, { sessionKey: autoKey, seq: 1 }).trim();

    assert.equal(JSON.parse(autoMacro1).seq, 1, 'First auto-seq MAC frame must have seq=1');
    assert.equal(JSON.parse(autoMacro2).seq, 2, 'Second auto-seq MAC frame must have seq=2');
    assert.equal(JSON.parse(autoDisarm3).seq, 3, 'Third auto-seq MAC frame (disarm) must have seq=3');

    const cppCompactPatchTest = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cstdio>
    int main() {
        focstim_hybrid::NetworkSecurityPolicy pol;
        assert(pol.setToken("hs4-TestSecretToken099", true));
        pol.tcp_arming_allowed = true;
        pol.require_tcp_session_mac = true;
        std::strncpy(pol.active_challenge, "feedfacecafebabe0123456789abcdef", sizeof(pol.active_challenge) - 1);
        char digest[65] = {0};
        focstim_hybrid::computeFocStimChallengeDigest("hs4-TestSecretToken099", "feedfacecafebabe0123456789abcdef", digest);
        assert(pol.verifyChallengeResponse(digest, 2000, 0xC0A8010Bu));

        // 1) Consecutive macro -> macro -> disarm with auto-seq (1 -> 2 -> 3) must all succeed
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(autoMacro1)}, false, 2010, 0xC0A8010Bu));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(autoMacro2)}, false, 2020, 0xC0A8010Bu));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(autoDisarm3)}, false, 2030, 0xC0A8010Bu));

        // 2) Even if a MAC'd disarm or armed:0 macro frame arrives with a stale seq=1, verifySessionMac MUST accept it (safe direction)
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(staleMacDisarm)}, false, 2040, 0xC0A8010Bu));
        assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, ${JSON.stringify(staleMacMacroDisarm)}, false, 2050, 0xC0A8010Bu));

        // 3) Item 9: Late Start ACK when pending_start_req_id == 0 must NOT latch start_ack_received / stm32_playing
        focstim_hybrid::BenchTelemetryStats stats{};
        stats.pending_start_req_id = 0;
        focstim_hybrid::FocstimNanopbDecoder::DecodedRpcFrame dec{};
        dec.which_message = focstim_hybrid::FocstimNanopbEncoder::kFieldRpcMessageResponse;
        dec.which_payload = focstim_hybrid::FocstimNanopbEncoder::kFieldRequestSignalStart;
        dec.error_code = focstim_hybrid::STM32_ERR_NONE;
        dec.id = 42;
        focstim_hybrid::processDecodedStm32Frame(dec, stats, 1000);
        assert(!stats.start_ack_received);
        assert(!stats.stm32_playing);
        // When pending_start_req_id matches dec.id (42), it MUST latch start_ack_received & stm32_playing
        stats.pending_start_req_id = 42;
        focstim_hybrid::processDecodedStm32Frame(dec, stats, 1010);
        assert(stats.start_ack_received);
        assert(stats.stm32_playing);

        puts("COMPACT_PATCH_OK");
        return 0;
    }
    `;
    const patchOut = runCppCheck('test_compact_patch_v210', cppCompactPatchTest, ['-Wall', '-Wextra']);
    assert.equal(patchOut, 'COMPACT_PATCH_OK');

    console.log('PASS [7/7]: v2.10 JS <-> C++ full-payload session MACs, monotonic seq (macro->macro->disarm), unconditional disarm acceptance & Start ACK guard verified.');
}

// ---------------------------------------------------------------------------
// 8. Verify v3.1 Custom-Only Binary Fast-Path: 921600 Baud, 100 Hz (10 ms) Loop & 68B Binary State Packet (~74B HDLC)
// ---------------------------------------------------------------------------
{
    const cppV31Test = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cstdio>
    #include <cmath>
    int main() {
        static_assert(focstim_hybrid::kStreamHz == 100.0f, "kStreamHz must be 100.0 Hz");
        static_assert(focstim_hybrid::kStreamDtMs == 10, "kStreamDtMs must be 10 ms");
        static_assert(focstim_hybrid::kStreamPeriodUs == 10000ULL, "kStreamPeriodUs must be 10000 us");
        static_assert(sizeof(focstim_hybrid::MultiOscBinaryStatePacket) == 68, "MultiOscBinaryStatePacket must be 68 B");

        focstim_hybrid::ResolvedMultiOscTargets targets{};
        targets.armed = true;
        targets.master_body_current_amps = 0.080f;
        targets.hard_ceiling_amps = 0.100f;
        targets.steer_2nd_harm_ratio = 0.22f;
        targets.ramp_interval_ms = focstim_hybrid::kStreamDtMs;

        for (int v = 0; v < 3; ++v) {
            targets.voices[v].amplitude_norm     = (v == 0) ? 0.40f : ((v == 1) ? 0.35f : 0.25f);
            targets.voices[v].carrier_freq_hz    = 400.0f + v * 350.0f;
            targets.voices[v].pulse_freq_hz      = 20.0f + v * 22.0f;
            targets.voices[v].pulse_width_cycles = 6.0f;
            targets.voices[v].pulse_rise_cycles  = 2.7f;
            targets.voices[v].electrodes[0]      = 1.0f;
            targets.voices[v].electrodes[1]      = 0.8f;
            targets.voices[v].electrodes[2]      = 0.4f;
            targets.voices[v].electrodes[3]      = 0.2f;
        }

        // Encode 68 B binary state packet into HDLC + CRC16-X25 frame (~74 B on wire = 0.80 ms @ 921600 8E1)
        uint8_t hdlcBin[256] = {0};
        size_t lenBin = focstim_hybrid::buildBinaryMultiOscTickHdlcFrame(501, targets, hdlcBin, sizeof(hdlcBin), false);
        assert(lenBin >= 72 && lenBin <= 86);

        focstim_hybrid::HdlcX25StreamDecoder decBin;
        int rBin = 0;
        for (size_t i = 0; i < lenBin; ++i) {
            rBin = decBin.feedByte(hdlcBin[i]);
            if (rBin == 1) break;
        }
        assert(rBin == 1);
        assert(decBin.payloadLength() == 68);

        focstim_hybrid::MultiOscBinaryStatePacket pkt{};
        assert(focstim_hybrid::decodeBinaryMultiOscStatePacket(decBin.payload(), decBin.payloadLength(), pkt));
        assert(pkt.magic == focstim_hybrid::MULTI_OSC_BINARY_MAGIC);
        assert((pkt.flags & focstim_hybrid::MULTI_OSC_FLAG_ARMED) != 0);
        assert((pkt.flags & focstim_hybrid::MULTI_OSC_FLAG_FAST_CUT) == 0);
        assert(pkt.seq_lo == (501 & 0xFF));
        assert(pkt.ramp_interval_ms == 10);
        assert(std::abs(pkt.voices[0].amplitude_amps - 0.032f) < 1e-5f);
        assert(std::abs(pkt.voices[1].amplitude_amps - 0.028f) < 1e-5f);
        assert(std::abs(pkt.voices[2].amplitude_amps - 0.020f) < 1e-5f);
        assert(std::abs(pkt.steer_2nd_harm - 0.22f) < 1e-5f);
        assert(pkt.electrodes[0][0] == 255);
        assert(pkt.electrodes[0][1] == 204);

        printf("V31_OK lenBin=%zu payload=%zu", lenBin, decBin.payloadLength()); puts("");
        return 0;
    }
    `;
    const v31Out = runCppCheck('test_v31_binary_frame', cppV31Test, ['-Wall', '-Wextra']);
    assert.ok(v31Out.startsWith('V31_OK'), `Expected V31_OK, got ${v31Out}`);
    console.log(`PASS [8/8]: v3.1 Custom-Only 100 Hz (10 ms) loop, 921600 8E1 link & 68 B binary fast-path verified (${v31Out}).`);
}

// ---------------------------------------------------------------------------
// 9. Verify v3.2 HypnoStation Updates: Dual-Schema Telemetry, TCP Session MAC Signing,
//    Layout Editor Method Aliases, and STM32 DFU / Reset Commands
// ---------------------------------------------------------------------------
{
    // A. Verify 10 Hz $HYPNO,telem compact array schema normalization
    const compactTelemLine = '$HYPNO,telem,{"seq":420,"src":0,"armed":true,"playing":true,"wd_trip":false,"wd_latch":false,"tick_hz":100.1,"power":[45.0,45.0,75.0],"i_body_mA":36.25,"i_ceil_mA":75.00,"steer":0.22,"ramp_ms":10,"duty":0.64,"rate_ratio":0.98,"v_deliv":[1.00,0.98,0.95],"events":[1,0,0,0],"v0":[0.38,380,16.5,0.95],"v1":[0.42,650,33.0,1.00],"v2":[0.20,1180,68.0,1.06],"knob":[0.740,false],"btn":1,"rms_mA":[18.20,18.05,12.40,12.10],"skin_W":0.412,"skin_z":[[512.4,-48.2],[518.0,-50.1],[534.2,-52.0],[540.8,-53.5]],"coil_z":[[1.8,4.2],[1.9,4.3]],"sys":[31.4,18.6,0.54,0.48,33.0],"bat":[88.0,12.35,true]}';
    const parsedCompact = parseFocStimLine(compactTelemLine);
    assert.equal(parsedCompact.kind, 'telemetry');
    const tc = parsedCompact.telemetry;
    assert.equal(tc.synth_src, 0);
    assert.equal(tc.armed, true);
    assert.equal(tc.stm32_play, true);
    assert.equal(tc.latch, false);
    assert.equal(tc.tick_hz, 100.1);
    assert.equal(tc.master_mA, 36.25);
    assert.equal(tc.ceil_mA, 75.0);
    assert.equal(tc.rate_deliv, 0.98);
    assert.equal(tc.v0.amp, 0.38);
    assert.equal(tc.v0.fc, 380);
    assert.equal(tc.v0.Hz, 16.5);
    assert.equal(tc.v0.iso, 0.95);
    assert.equal(tc.v1.amp, 0.42);
    assert.equal(tc.v1.fc, 650);
    assert.equal(tc.v1.Hz, 33.0);
    assert.equal(tc.v2.amp, 0.20);
    assert.equal(tc.v2.fc, 1180);
    assert.equal(tc.v2.Hz, 68.0);
    assert.equal(tc.knob_pct, 74.0);
    assert.equal(tc.knob_lock, false);
    assert.deepEqual(tc.skin_ohm, [512.4, 518.0, 534.2, 540.8]);
    assert.deepEqual(tc.skin_react_ohm, [-48.2, -50.1, -52.0, -53.5]);
    assert.equal(tc.temp_C, 31.4);
    assert.equal(tc.v_drive, 18.6);
    assert.equal(tc.xfmr_util, 0.54);
    assert.equal(tc.volt_util, 0.48);
    assert.equal(tc.bat_soc, 88);
    assert.equal(tc.bat_V, 12.35);
    assert.equal(tc.wall, true);

    // B. Verify on-demand status flat-key telemetry schema normalization
    const statusTelemLine = '{"type":"telemetry","fw":"3.2.0-s3","op_mode":"STREAMER","synth_src":1,"seq":421,"armed":true,"latch":false,"stm32_play":true,"stm32_mode":5,"topo":3,"v0_Hz":18.0,"v1_Hz":35.0,"v2_Hz":72.0,"v0_a":0.35,"v1_a":0.40,"v2_a":0.25,"master_mA":40.5,"ceil_mA":75.0,"tick_hz":100.0}';
    const parsedStatus = parseFocStimLine(statusTelemLine, tc);
    const ts = parsedStatus.telemetry;
    assert.equal(ts.stm_mode, 5);
    assert.equal(ts.stm32_mode, 5);
    assert.equal(ts.topo, 3);
    assert.equal(ts.topology, 3);
    assert.equal(ts.v0.Hz, 18.0);
    assert.equal(ts.v0.amp, 0.35);
    assert.equal(ts.v1.Hz, 35.0);
    assert.equal(ts.v1.amp, 0.40);
    assert.equal(ts.v2.Hz, 72.0);
    assert.equal(ts.v2.amp, 0.25);

    // C. Verify Layout Editor compatibility methods & STM32 DFU helpers on FocStimDeviceManager
    const dm = new FocStimDeviceManager();
    dm.connectVirtualSandbox();
    assert.equal(dm.setTopology(3).topology, 3);
    assert.equal(dm.setStm32OutputMode(5).stm32OutputMode, 6);
    assert.equal(dm.setSynthSource(1).synthSourceMode, 1);
    await dm.setSteerSign(-1);
    assert.equal(dm.getStatus().steerSign, -1);
    await dm.setBodyCurrentCalibration(2.5, 95.0);
    assert.equal(dm.getStatus().bodyCurrentZeroMa, 2.5);
    assert.equal(dm.getStatus().bodyCurrentMaxMa, 95.0);
    await dm.syncHardwareLimits(68.0);
    assert.equal(dm.hardCeiling, 68.0);

    const dfuRes = await dm.enterStm32DfuMode();
    assert.equal(dfuRes.ok, true);
    assert.equal(dm.telemetry.stm32_dfu, true);
    assert.equal(dm.telemetry.op_mode, 'BRIDGE');

    const rstRes = await dm.resetStm32ToApp();
    assert.equal(rstRes.ok, true);
    assert.equal(dm.telemetry.stm32_dfu, false);
    assert.equal(dm.telemetry.op_mode, 'STREAMER');

    const badTok = validateFocStimToken('short');
    assert.equal(badTok.valid, false);
    assert.equal(badTok.ok, false);
    assert.equal(badTok.error, badTok.reason);
    const goodTok = validateFocStimToken('hs4-TestSecretToken099');
    assert.equal(goodTok.valid, true);
    assert.equal(goodTok.ok, true);

    // D. Verify cross-stack voice clamp alignment ([300..2200] Hz carrier, [1..150] Hz pulse, [3..20] cycles, [-0.50..0.50] steer)
    //    and 2x2 Dual Bipolar (topo === 4) strict Pair 1 (A-B) vs Pair 2 (C-D) isolation
    const clampedVoices = JSON.parse(encodeVoicesJsonLine({
        armed: 1,
        topo: 4,
        power: 40,
        ceil: 75,
        steer: -0.48,
        v0: [0.3, 250, 0.5, 2.0, 0.2, 0.2, 0.9, 0.9],
        v1: [0.4, 2500, 180, 25.0, 0.9, 0.9, 0.3, 0.3],
        v2: [0.3, 1200, 68, 5.5, 1.0, 1.0, 0.5, 0.5]
    }).trim());
    assert.equal(clampedVoices.steer, -0.48);
    assert.equal(clampedVoices.v0[1], 300.0);
    assert.equal(clampedVoices.v0[2], 1.0);
    assert.equal(clampedVoices.v0[3], 3.0);
    assert.equal(clampedVoices.v1[1], 2200.0);
    assert.equal(clampedVoices.v1[2], 150.0);
    assert.equal(clampedVoices.v1[3], 20.0);
    // Pair 2 dominant on v0 -> Pair 1 zeroed
    assert.equal(clampedVoices.v0[4] + clampedVoices.v0[5], 0);
    assert.ok(clampedVoices.v0[6] + clampedVoices.v0[7] > 0);
    // Pair 1 dominant on v1 & v2 -> Pair 2 zeroed
    assert.ok(clampedVoices.v1[4] + clampedVoices.v1[5] > 0);
    assert.equal(clampedVoices.v1[6] + clampedVoices.v1[7], 0);
    assert.ok(clampedVoices.v2[4] + clampedVoices.v2[5] > 0);
    assert.equal(clampedVoices.v2[6] + clampedVoices.v2[7], 0);

    // E. Verify Mode 8 (hypogastric_sympathetic_throb) disables V3 (v2[0] === 0) and Mode 5 Stage 3 Afterglow bounds V1 <= 52 Hz with V3 disabled
    const m8Triad = synthesizeFocStimVoiceTriadForMode('hypogastric_sympathetic_throb', { topo: 4, breath: 0.5, engine: 1 });
    assert.equal(m8Triad.v2[0], 0);
    const m5Stage3 = synthesizeFocStimVoiceTriadForMode('exhale_parasympathetic_velvet', { topo: 3, climax: 'afterglow', breath: -0.8, dadt: -0.5, engine: 1 });
    assert.equal(m5Stage3.v2[0], 0);
    assert.ok(m5Stage3.v1[2] <= 52.0);

    // F. Verify encodeCalJsonLine supports optional per-electrode dB calibration trims (pad_db) & center reduction (center_red)
    const calWithPadDb = JSON.parse(encodeCalJsonLine({
        cal15: 32,
        cal33: 38,
        cal60: 44,
        iso_en: 1,
        zero_amps: 0.002,
        max_amps: 0.095,
        pad_db: [-1.5, 0.0, -2.5, 1.0],
        center_red: 0.12
    }).trim());
    assert.deepEqual(calWithPadDb.pad_db, [-1.5, 0.0, -2.5, 1.0]);
    assert.equal(calWithPadDb.center_red, 0.12);

    console.log('PASS [9/10]: v3.2/v3.4 Dual-schema telemetry, TCP session MAC signing, Layout Editor aliases, pad_db calibration & STM32 DFU helpers verified.');
}

// ---------------------------------------------------------------------------
// 10. Sprint 1: Signed TCP Disconnect & Per-Instance Serialized Monotonic Seq Queue
// ---------------------------------------------------------------------------
{
    const makeMockTcp = (token, nonce) => {
        const sent = [];
        let delayIdx = 0;
        const delays = [15, 2, 10, 1, 8, 2]; // Variable async latency to expose any seq race
        const transport = {
            onLine: null,
            async connect() { return true; },
            async send(line) {
                const trimmed = String(line).trim();
                const d = delays[delayIdx++ % delays.length];
                await new Promise(r => setTimeout(r, d));
                sent.push(trimmed);
                if (trimmed === 'getchallenge') {
                    this.onLine && this.onLine(JSON.stringify({ type: 'challenge', nonce }));
                } else if (trimmed.startsWith('auth_hmac ')) {
                    const expected = computeFocStimChallengeDigest(token, nonce);
                    const got = trimmed.slice(10).trim();
                    if (got === expected) {
                        this.onLine && this.onLine(JSON.stringify({ type: 'ack', cmd: 'auth_hmac', tcp_auth: true, tcp_arm_en: true }));
                    } else {
                        this.onLine && this.onLine(JSON.stringify({ type: 'error', reason: 'auth_hmac_failed' }));
                    }
                } else if (trimmed.startsWith('{')) {
                    const obj = JSON.parse(trimmed);
                    if (obj.type === 'hello') {
                        this.onLine && this.onLine(`$HYPNO,hello_ack,{"fw":"3.4","ip":"192.168.1.99","tcp_port":55533,"tcp_arm_en":true,"tok_prov":true}`);
                    }
                }
            },
            async disconnect() {}
        };
        return { transport, sent };
    };

    const tokA = 'hs4-Sprint1InstanceAToken';
    const tokB = 'hs4-Sprint1InstanceBToken';
    const nonceA = '11223344556677889900aabbccddeeff';
    const nonceB = 'ffeeddccbbaa00998877665544332211';
    const mockA = makeMockTcp(tokA, nonceA);
    const mockB = makeMockTcp(tokB, nonceB);

    const dmA = new FocStimDeviceManager({ pairingToken: tokA, tcpHost: '192.168.1.99' });
    const dmB = new FocStimDeviceManager({ pairingToken: tokB, tcpHost: '192.168.1.98' });

    const [resA, resB] = await Promise.all([
        dmA.connectWifiTcp({ host: '192.168.1.99', port: 55533, token: tokA, mockTcpTransport: mockA.transport }),
        dmB.connectWifiTcp({ host: '192.168.1.98', port: 55533, token: tokB, mockTcpTransport: mockB.transport })
    ]);
    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);

    // Fire concurrent macro ticks + calibration + emergencyStop on dmA while dmB also ticks concurrently
    await Promise.all([
        dmA.dispatchEngineTick({ armed: true, power: 20, ceil: 60, receptorMode: 'krause_harmonic_tide' }),
        dmA.syncCalibration({ zero_amps: 0.002, max_amps: 0.080 }),
        dmA.dispatchEngineTick({ armed: true, power: 25, ceil: 60, receptorMode: 'krause_harmonic_tide' }),
        dmB.dispatchEngineTick({ armed: true, power: 15, ceil: 50, receptorMode: 'krause_harmonic_tide' }),
        dmA.emergencyStop('sprint1_race_test')
    ]);

    // Disconnect dmA and dmB -> BOTH must send a SIGNED JSON disarm (with seq + valid mac)!
    await Promise.all([
        dmA.disconnect('sprint1_signed_disconnect'),
        dmB.disconnect('sprint1_signed_disconnect')
    ]);

    const verifySignedWireOrder = (label, sentLines, sessionKey) => {
        const jsonFrames = sentLines.filter(l => l.startsWith('{')).map(l => JSON.parse(l));
        assert.ok(jsonFrames.length >= 3, `${label}: expected >= 3 signed JSON frames`);
        // First signed frame (hello) must start at instance-scoped seq=1 (independent of other instances!)
        assert.equal(jsonFrames[0].seq, 1, `${label}: instance-scoped seq must start at 1`);
        for (let i = 0; i < jsonFrames.length; i++) {
            const f = jsonFrames[i];
            assert.equal(f.seq, i + 1, `${label}: wire frame ${i} must have strictly monotonic seq=${i + 1}, got ${f.seq}`);
            const expectedMac = computeFocStimSessionMessageMac(sessionKey, f.seq, f);
            assert.equal(f.mac, expectedMac, `${label}: wire frame ${i} (${f.type}) must carry valid session MAC`);
        }
        const last = jsonFrames[jsonFrames.length - 1];
        assert.equal(last.type, 'disarm', `${label}: final TCP frame before disconnect must be a signed JSON disarm`);
        assert.ok(typeof last.mac === 'string' && last.mac.length === 16, `${label}: disconnect disarm must be signed`);
    };

    verifySignedWireOrder('dmA', mockA.sent, deriveFocStimSessionKey(tokA, nonceA));
    verifySignedWireOrder('dmB', mockB.sent, deriveFocStimSessionKey(tokB, nonceB));

    console.log('PASS [10/10]: Sprint 1 signed TCP disconnect & per-instance serialized monotonic seq queue verified.');
}

// ---------------------------------------------------------------------------
// 11. Watchdog Latch Regression Suite: Macro Size Bounds, Delta Sync, Stale Telemetry Guard & ACK Storm Fix
// ---------------------------------------------------------------------------
{
    const sessKey = deriveFocStimSessionKey('hs4-WatchdogRegressionTok99', '0123456789abcdef0123456789abcdef');

    // 11A. Worst-case standalone encodeMacroJsonLine with ALL v3.3 fields + negative 3-decimal floats + per-pad cal + TCP MAC
    // Previously threw "FOC-Stim macro frame exceeds 1000B limit (1066B)" and silently starved the 220ms ESP32 watchdog!
    const worstCaseParams = {
        armed: 1,
        power: 65.5,
        ceil: 145.5,
        mode: 'three_phase_deep_vortex',
        topo: 2,
        spatial: 'split_zone_ping_pong',
        breath: -0.732,
        dadt: -0.418,
        pan: -0.312,
        pan_x: -0.521,
        pan_y: -0.614,
        bp_s: 10.25,
        climax: 'wind_up',
        climax_prog: 0.456,
        boost: 45.5,
        baro_deg: -15.5,
        floor_pct: 75.5,
        audio_rms: 0.342,
        audio_depth: 0.165,
        iso_mod: -0.412,
        iso_depth: 0.125,
        q_det: 1.255,
        q_comf: 4.525,
        q_max: 9.875,
        pad_cm2: [10.5, 18.5, 22.5, 18.5],
        q_det_p: [1.25, 2.25, 2.75],
        q_max_p3: [12.25, 14.25, 16.25],
        ellip: 0.85,
        hand: 1,
        c_bal: 0.145,
        b_cap: 0.45,
        tip_lock: 1,
        peel_en: 1,
        iso_hz: 10.25,
        iso_ph: 0.742,
        stut_seq: 123,
        drop_seq: 45,
        beat_seq: 678,
        flash_seq: 91
    };
    const worstLine = encodeMacroJsonLine(worstCaseParams, { sessionKey: sessKey, seq: 12345 }).trim();
    assert.ok(worstLine.length <= FOCSTIM_MAX_JSON_LINE_BYTES, `Worst-case standalone macro (${worstLine.length}B) must be <= ${FOCSTIM_MAX_JSON_LINE_BYTES}B`);

    // 11B. Delta-compressed live streaming over TCP stays <= 480 B per frame and converges all v3.3 keys (including off/auto resets)
    const sentLines = [];
    const mockTcp = {
        onLine: null,
        async connect() { return true; },
        async send(line) {
            const t = String(line).trim();
            sentLines.push(t);
            if (t === 'getchallenge') {
                this.onLine && this.onLine(JSON.stringify({ type: 'challenge', nonce: '0123456789abcdef0123456789abcdef' }));
            } else if (t.startsWith('auth_hmac ')) {
                this.onLine && this.onLine(JSON.stringify({ type: 'ack', cmd: 'auth_hmac', tcp_auth: true, tcp_arm_en: true }));
            } else if (t.startsWith('{"type":"hello"')) {
                this.onLine && this.onLine('$HYPNO,hello_ack,{"fw":"3.4","ip":"192.168.1.50","tcp_port":55533,"tcp_arm_en":true,"tok_prov":true}');
            }
        },
        async disconnect() {}
    };
    const dm = new FocStimDeviceManager({ pairingToken: 'hs4-WatchdogRegressionTok99', tcpHost: '192.168.1.50' });
    const cRes = await dm.connectWifiTcp({ host: '192.168.1.50', port: 55533, token: 'hs4-WatchdogRegressionTok99', mockTcpTransport: mockTcp });
    assert.equal(cRes.ok, true);

    const richTickState = {
        armed: true,
        power: 65.5,
        ceil: 145.5,
        receptorMode: 'three_phase_deep_vortex',
        spatialMode: 'split_zone_ping_pong',
        climaxStage: 'wind_up',
        climaxProfile: 'autonomous_edge_surf',
        climaxProgress01: 0.456,
        climaxBoostPct: 45.5,
        breath: -0.732,
        dadt: -0.418,
        pan: -0.312,
        panX: -0.521,
        panY: -0.614,
        breathPeriodSec: 10.25,
        baroreflexPhaseDeg: -15.5,
        fractionationFloorPct: 75.5,
        audioRms: 0.342,
        audioCoupleDepth: 0.165,
        isochronicMod: -0.412,
        isochronicDepth: 0.125,
        isoHz: 10.25,
        isoPh: 0.742,
        qDet: 1.255,
        qComf: 4.525,
        qMax: 9.875,
        padAreasCm2: [10.5, 18.5, 22.5, 18.5],
        qDetPad: [1.25, 2.25, 2.75],
        qMaxPad: [12.25, 14.25, 16.25],
        carrierEllipticity: 0.85,
        carrierHandedness: 1,
        centerBalance: 0.145,
        scrotumBCap: 0.35,
        tipLockEn: true,
        peelGuardEn: true
    };
    for (let i = 0; i < 6; i++) {
        const tickRes = await dm.dispatchEngineTick({ ...richTickState, breath: -0.7 + i * 0.1 });
        assert.equal(tickRes.ok, true, `Tick ${i} must succeed without throwing`);
    }
    // Now reset tipLockEn -> false and carrierEllipticity / carrierHandedness -> -1 (Auto)
    for (let i = 0; i < 3; i++) {
        const tickRes = await dm.dispatchEngineTick({
            ...richTickState,
            tipLockEn: false,
            carrierEllipticity: -1,
            carrierHandedness: -1
        });
        assert.equal(tickRes.ok, true);
    }

    const macroWireLines = sentLines.filter(l => l.startsWith('{"type":"macro"'));
    assert.equal(macroWireLines.length, 9);
    for (const ml of macroWireLines) {
        assert.ok(ml.length <= 480, `Delta macro wire frame (${ml.length}B) must stay <= 480B`);
    }

    // Verify in native C++ that every delta frame passes MAC verification and converges ESP32 HypnoMacroStateFrame
    const cppDeltaTest = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cmath>
    #include <cstdio>
    int main() {
        focstim_hybrid::NetworkSecurityPolicy pol;
        assert(pol.setToken("hs4-WatchdogRegressionTok99", true));
        pol.tcp_arming_allowed = true;
        pol.require_tcp_session_mac = true;
        std::strncpy(pol.active_challenge, "0123456789abcdef0123456789abcdef", sizeof(pol.active_challenge) - 1);
        char digest[65] = {0};
        focstim_hybrid::computeFocStimChallengeDigest("hs4-WatchdogRegressionTok99", "0123456789abcdef0123456789abcdef", digest);
        assert(pol.verifyChallengeResponse(digest, 1000, 0xC0A80132u));

        const char* frames[] = {
            ${macroWireLines.map(l => JSON.stringify(l)).join(',\n            ')}
        };
        focstim_hybrid::HypnoMacroStateFrame st{};
        focstim_hybrid::EspSafetyGatekeeper gk{};
        gk.setStm32CapabilitiesVerified(true, true);
        for (size_t i = 0; i < sizeof(frames)/sizeof(frames[0]); ++i) {
            assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, frames[i], false, 1010 + static_cast<uint32_t>(i * 25), 0xC0A80132u));
            assert(focstim_hybrid::parseJsonHypnoFrame(frames[i], st, gk, nullptr, focstim_hybrid::CommandOrigin::TCP_NETWORK));
            if (i == 5) {
                assert(st.tip_lock_en == true);
                assert(std::fabs(st.carrier_ellipticity - 0.85f) < 0.02f);
                assert(st.carrier_hand_override == 1);
                assert(std::fabs(st.scrotum_b_cap - 0.35f) < 0.01f);
                assert(std::fabs(st.q_max_pad_uc[2] - 16.25f) < 0.05f);
            }
        }
        // After ticks 6..8, resets to off/auto must have been explicitly synced to ESP32!
        assert(st.tip_lock_en == false);
        assert(st.carrier_ellipticity < 0.0f);
        assert(st.carrier_hand_override == -1);
        puts("DELTA_SYNC_OK");
        return 0;
    }
    `;
    const deltaOut = runCppCheck('test_delta_sync_v34', cppDeltaTest, ['-Wall', '-Wextra']);
    assert.equal(deltaOut, 'DELTA_SYNC_OK');

    // 11C. Stale in-flight 10 Hz wd_latch:true telemetry must not immediately re-latch after clearWatchdogLatch()
    dm._handleIncomingLine('$HYPNO,telem,{"armed":false,"wd_latch":true}');
    assert.equal(dm.telemetry.latch, true);
    await dm.clearWatchdogLatch();
    assert.equal(dm.telemetry.latch, false);
    // In-flight stale packet arrives immediately after clearWatchdogLatch
    dm._handleIncomingLine('$HYPNO,telem,{"armed":false,"wd_latch":true}');
    assert.equal(dm.telemetry.latch, false, 'Stale in-flight wd_latch:true right after clearWatchdogLatch must be suppressed');
    // Device confirms latch cleared
    dm._handleIncomingLine('$HYPNO,telem,{"armed":false,"wd_latch":false}');
    assert.equal(dm.telemetry.latch, false);
    // Subsequent genuine watchdog trip MUST immediately latch again (Safety Invariant #8 preserved)
    dm._handleIncomingLine('$HYPNO,telem,{"armed":false,"wd_latch":true}');
    assert.equal(dm.telemetry.latch, true, 'Genuine subsequent wd_latch:true must immediately re-latch');

    // 11D. Routine 40 Hz stream ACKs with unchanged latch/armed state must NOT spam onStatusChange
    await dm.clearWatchdogLatch();
    dm._handleIncomingLine('$HYPNO,telem,{"armed":true,"wd_latch":false}');
    let statusEmitCount = 0;
    dm.onStatusChange = () => { statusEmitCount++; };
    for (let s = 1; s <= 20; s++) {
        dm._handleIncomingLine(`{"type":"ack","seq":${s},"armed":true,"master_mA":32.5,"latch":false}`);
    }
    assert.equal(statusEmitCount, 0, 'Routine 40 Hz stream ACKs must not spam onStatusChange');

    await dm.disconnect();
    assert.equal(dm.telemetry.latch, false, 'disconnect() must clear stale latch flag');
    console.log('PASS [11/12]: Watchdog latch regression suite (<=480B delta framing, worst-case <=1000B standalone, stale-telem guard & ACK storm fix) verified.');
}

// ---------------------------------------------------------------------------
// 12. Two-Stage Firmware Watchdog, Zero-Drive STM32 Guard & Main-Process TCP Keepalive Bridge
// ---------------------------------------------------------------------------
{
    // 12A. C++ Firmware: Two-stage watchdog (450 ms soft-mute / 1500 ms hard-latch) + zero-drive signal_stats guard
    const cppTwoStageWdTest = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cmath>
    #include <cstdio>
    int main() {
        using namespace focstim_hybrid;
        static_assert(EspSafetyGatekeeper::kWatchdogTimeoutMs == 450, "Soft watchdog timeout must be 450 ms");
        static_assert(EspSafetyGatekeeper::kWatchdogLatchTimeoutMs == 1500, "Hard latch timeout must be 1500 ms");
        static_assert(kStm32StopAckTimeoutMs == 500, "Stop ACK timeout must be 500 ms");

        EspSafetyGatekeeper gk{};
        gk.setStm32CapabilitiesVerified(true, true);

        HypnoMacroStateFrame f{};
        f.armed = true;
        f.event_flags = FLAG_ARMED;
        f.target_power_0_200 = 0.0f; // Armed at 0 power — previously instant-latched at 221 ms!
        f.user_ceiling_0_200 = 80.0f;
        f.upward_slew_per_sec = 20.0f;
        gk.onPairedMacroFrameReceived(f, 1000);
        assert(gk.isArmed());

        float out_a = 0.0f, out_ceil = 0.0f;
        bool out_armed = false;
        // 300 ms silence at power 0 (e.g. single Wi-Fi TCP RTO): must NOT trip or latch
        gk.stepGatekeeper(1300, 0.01f, out_a, out_ceil, out_armed);
        assert(out_armed == true);
        assert(gk.isWatchdogTripped() == false);
        assert(gk.isWatchdogLatchedDisarm() == false);

        // Ramp up to power 40 and simulate 700 ms silence -> soft-mute to 0 mA WITHOUT permanent latch
        f.target_power_0_200 = 40.0f;
        gk.onPairedMacroFrameReceived(f, 2000);
        for (uint32_t t = 2010; t <= 4000; t += 10) {
            if ((t % 20) == 0) gk.onPairedMacroFrameReceived(f, t);
            gk.stepGatekeeper(t, 0.01f, out_a, out_ceil, out_armed);
        }
        assert(gk.getLivePower0_200() > 35.0f);

        for (uint32_t t = 4010; t <= 4700; t += 10) {
            gk.stepGatekeeper(t, 0.01f, out_a, out_ceil, out_armed);
        }
        assert(gk.isWatchdogTripped() == true);
        assert(gk.getLivePower0_200() <= 0.01f);
        assert(out_a == 0.0f);
        assert(gk.isArmed() == true);
        assert(gk.isWatchdogLatchedDisarm() == false);

        // Frames resume at 4750 ms -> recovers smoothly from 0 via upward slew (no jolt, no latch!)
        gk.onPairedMacroFrameReceived(f, 4750);
        gk.stepGatekeeper(4760, 0.01f, out_a, out_ceil, out_armed);
        assert(gk.isWatchdogTripped() == false);
        assert(gk.isWatchdogLatchedDisarm() == false);
        assert(gk.getLivePower0_200() > 0.0f && gk.getLivePower0_200() < 1.0f);

        // Sustained silence >= 1500 ms -> MUST disarm and latch (v2.7 Safety Invariant #8 preserved)
        for (uint32_t t = 4770; t <= 6300; t += 10) {
            gk.stepGatekeeper(t, 0.01f, out_a, out_ceil, out_armed);
        }
        assert(gk.isArmed() == false);
        assert(gk.isWatchdogLatchedDisarm() == true);
        assert(out_a == 0.0f);

        // Armed frames are rejected while latched
        gk.onPairedMacroFrameReceived(f, 6400);
        assert(gk.isArmed() == false);
        assert(gk.isWatchdogLatchedDisarm() == true);

        // Explicit disarm clears the latch
        f.armed = false;
        f.event_flags = FLAG_DISARM_CLEAN;
        gk.onPairedMacroFrameReceived(f, 6450, true);
        assert(gk.isWatchdogLatchedDisarm() == false);

        // Zero-drive kNotifSignalStats while armed must NOT falsely clear stm32_playing
        BenchTelemetryStats st{};
        st.start_ack_received = true;
        st.stm32_playing = true;
        FocstimNanopbDecoder::DecodedRpcFrame sig0{};
        sig0.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
        sig0.which_payload = FocstimNanopbDecoder::kNotifSignalStats;
        sig0.notif_actual_pulse_hz = 0.0f;
        sig0.notif_v_drive = 0.0f;
        sig0.notif_transformer_util = 0.0f;
        sig0.notif_voltage_util = 0.0f;
        processDecodedStm32Frame(sig0, st, 7000);
        assert(st.stm32_playing == true);

        // Explicit stm32_play_state=0 MUST still immediately clear stm32_playing
        FocstimNanopbDecoder::DecodedRpcFrame stopHb{};
        stopHb.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
        stopHb.which_payload = FocstimNanopbDecoder::kNotifDebugTeleplot;
        std::strcpy(stopHb.notif_teleplot_id, "stm32_play_state");
        stopHb.notif_teleplot_val = 0.0f;
        processDecodedStm32Frame(stopHb, st, 7010);
        assert(st.stm32_playing == false);

        puts("TWO_STAGE_WD_OK");
        return 0;
    }
    `;
    const wdOut = runCppCheck('test_two_stage_wd_v34', cppTwoStageWdTest, ['-Wall', '-Wextra']);
    assert.equal(wdOut, 'TWO_STAGE_WD_OK');

    // 12B. Main-Process FocStimTcpKeepaliveBridge: monotonic seq, C++ MAC validity, renderer stall survival & 2.5s fail-safe disarm
    let simNow = 10000;
    const bridgeWire = [];
    let autoDisarmGap = 0;
    const bridge = new FocStimTcpKeepaliveBridge({
        repeatIntervalMs: 50,
        stallThresholdMs: 75,
        maxRendererStallMs: 2500,
        nowFn: () => simNow,
        writeFn: (line) => bridgeWire.push(line.trim()),
        isWritableFn: () => true,
        onAutoDisarm: (gap) => { autoDisarmGap = gap; }
    });
    const bridgeSessKey = deriveFocStimSessionKey('hs4-KeepaliveBridgeTok99', 'fedcba9876543210fedcba9876543210');
    bridge.setSession(bridgeSessKey, 0);

    // Send armed macro with one-shot STUTTER flag from renderer
    const unsignedMacro = encodeMacroJsonLine({
        armed: 1,
        power: 42.5,
        ceil: 80.0,
        mode: 'krause_harmonic_tide',
        topo: 2,
        stutterTick: true,
        stut_seq: 7
    }, { reserveMacBytes: true, deltaState: { synced: {}, maxBytes: 480 } });
    const send1 = bridge.sendFromRenderer(unsignedMacro);
    assert.equal(send1.ok, true);
    assert.equal(send1.seq, 1);

    // Within 50 ms (< 75 ms stall threshold): repeater stays quiet
    simNow += 50;
    assert.equal(bridge.stepKeepalive(simNow).action, 'fresh');
    assert.equal(bridgeWire.length, 1);

    // Renderer stalls for 600 ms (e.g. Windows window drag): repeater emits valid signed keepalives every 50 ms
    for (let step = 0; step < 10; step++) {
        simNow += 50;
        const r = bridge.stepKeepalive(simNow);
        assert.equal(r.action, 'keepalive_sent');
        assert.equal(r.ok, true);
    }
    assert.equal(bridgeWire.length, 11);
    const keepaliveParsed = JSON.parse(bridgeWire[1]);
    assert.equal(keepaliveParsed.armed, 1);
    assert.equal((keepaliveParsed.flags & FOCSTIM_EVENT_FLAGS.FLAG_STUTTER_TICK), 0, 'Keepalive repeats must clear one-shot stutter flag');
    assert.ok(bridgeWire[1].length <= 480, 'Keepalive repeat must stay <= 480B');

    // Renderer recovers and sends a fresh frame -> monotonic seq continues seamlessly
    simNow += 20;
    const send2 = bridge.sendFromRenderer(unsignedMacro);
    assert.equal(send2.ok, true);
    assert.equal(send2.seq, 12);

    // Renderer permanently hangs (> 2500 ms) -> fail-safe signed disarm!
    simNow += 2600;
    const fsRes = bridge.stepKeepalive(simNow);
    assert.equal(fsRes.action, 'fail_safe_disarm');
    assert.equal(fsRes.ok, true);
    assert.ok(autoDisarmGap >= 2500);
    const disarmParsed = JSON.parse(bridgeWire[bridgeWire.length - 1]);
    assert.equal(disarmParsed.type, 'disarm');
    assert.equal(disarmParsed.seq, 13);
    assert.equal(bridge.stepKeepalive(simNow + 100).action, 'idle', 'Repeater must stay idle after fail-safe disarm');
    bridge.reset();

    // Verify ALL 13 interleaved renderer + keepalive + fail-safe disarm frames pass C++ NetworkSecurityPolicy MAC & monotonic seq checks!
    const cppBridgeMacTest = `
    #define HOST_NATIVE_TEST 1
    #include "ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp"
    #include <cassert>
    #include <cstdio>
    int main() {
        focstim_hybrid::NetworkSecurityPolicy pol;
        assert(pol.setToken("hs4-KeepaliveBridgeTok99", true));
        pol.tcp_arming_allowed = true;
        pol.require_tcp_session_mac = true;
        std::strncpy(pol.active_challenge, "fedcba9876543210fedcba9876543210", sizeof(pol.active_challenge) - 1);
        char digest[65] = {0};
        focstim_hybrid::computeFocStimChallengeDigest("hs4-KeepaliveBridgeTok99", "fedcba9876543210fedcba9876543210", digest);
        assert(pol.verifyChallengeResponse(digest, 1000, 0xC0A80155u));

        const char* lines[] = {
            ${bridgeWire.map(l => JSON.stringify(l)).join(',\n            ')}
        };
        for (size_t i = 0; i < sizeof(lines)/sizeof(lines[0]); ++i) {
            assert(pol.isCommandPermitted(focstim_hybrid::CommandOrigin::TCP_NETWORK, lines[i], true, 1050 + static_cast<uint32_t>(i * 50), 0xC0A80155u));
        }
        assert(pol.last_tcp_msg_seq == 13);
        puts("BRIDGE_MAC_OK");
        return 0;
    }
    `;
    const bridgeMacOut = runCppCheck('test_bridge_mac_v34', cppBridgeMacTest, ['-Wall', '-Wextra']);
    assert.equal(bridgeMacOut, 'BRIDGE_MAC_OK');

    // 12C. FocStimDeviceManager: unchanged 10 Hz $HYPNO,telem must not spam onStatusChange, and stale latch:true ACK must not resolve disarm waiter
    const dm12 = new FocStimDeviceManager();
    dm12.connectVirtualSandbox();
    dm12._handleIncomingLine('$HYPNO,telem,{"armed":true,"wd_latch":false}');
    let statusSpamCount = 0;
    dm12.onStatusChange = () => { statusSpamCount++; };
    for (let i = 0; i < 10; i++) {
        dm12._handleIncomingLine(`$HYPNO,telem,{"seq":${i + 1},"armed":true,"wd_latch":false,"i_body_mA":${(20 + i * 0.5).toFixed(2)}}`);
    }
    assert.equal(statusSpamCount, 0, 'Unchanged 10 Hz telemetry must not spam onStatusChange');
    dm12._handleIncomingLine('$HYPNO,telem,{"seq":11,"armed":false,"wd_latch":true}');
    assert.equal(statusSpamCount, 1, 'Latch transition must immediately emit onStatusChange');

    let disarmAckResolved = false;
    dm12._pendingDisarmAckResolver = () => { disarmAckResolved = true; };
    dm12._handleIncomingLine('{"type":"ack","seq":10,"armed":false,"master_mA":0.00,"latch":true}');
    assert.equal(disarmAckResolved, false, 'Stale latch:true ACK must NOT prematurely resolve clearWatchdogLatch waiter');
    dm12._handleIncomingLine('{"type":"ack","armed":false}');
    assert.equal(disarmAckResolved, true, 'Explicit disarm ACK must resolve clearWatchdogLatch waiter');

    console.log('PASS [12/12]: Two-stage firmware watchdog (450ms/1500ms), zero-drive STM32 guard, main-process TCP keepalive bridge & status-spam fix verified.');
}

console.log('=== ALL 12 FOC-STIM V4 (v3.2 Pure Binary + HypnoStation Sync + Watchdog Resilience) INTEGRATION SUITES PASSED 100% ===');
