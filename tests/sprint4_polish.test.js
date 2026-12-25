/**
 * Sprint 4 Polish & Firmware/Playback/UX Verification Test Suite
 *
 * Covers:
 *  1. Shared binary protocol header + STM32/ESP32 firmware polish (knob soft-start, OLED fault codes,
 *     "PRESS BTN" standalone prompt, 1.5s long-press fault clear, ESP32 dadt breath-apex prediction)
 *  2. Unified Harmonic master clock + latency-compensated tactile phase + synced breathing vignette
 *  3. Warm fractionation velvet hold + 1.2 s raised-cosine recovery swell
 *  4. 1-click USB-to-Wi-Fi handoff wizard (FocStimDeviceManager.handoffUsbToWifi)
 *  5. Rule-based Smart Playlists (SmartPlaylistEngine + video_browser.js wiring)
 *  6. Live SQLite duration metadata & last_position persistence (MediaRepository + ThumbnailService)
 *  7. Gapless pre-staging & staggered multi-cell swaps (layout_editor.js)
 *  8. Resume Last Session card (layout_selector.js) & long-video resume (video_player.js)
 *  9. 2-step playlist delete confirmation & smart playlist badge (PlaylistSidebar.js)
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import assert from 'assert';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  PASS: ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL: ${name}`);
        console.error(`        ${err && err.stack ? err.stack : err}`);
    }
}

(async () => {
    console.log('\n=== Sprint 4 Polish & Integration Tests ===\n');

    // 1. Shared Binary Protocol Header + STM32 / ESP32 Firmware Polish
    await test('1. Shared focstim_binary_protocol.h + STM32 & ESP32 firmware polish', async () => {
        const sharedHdr = fs.readFileSync(path.join(ROOT, 'Firmware/shared/focstim_binary_protocol.h'), 'utf8');
        const stm32Sched = fs.readFileSync(path.join(ROOT, 'Firmware/FOC-Stim-master/src/signals/multi_osc_scheduler.h'), 'utf8');
        const stm32Main = fs.readFileSync(path.join(ROOT, 'Firmware/FOC-Stim-master/src/main_focstim_v4.cpp'), 'utf8');
        const stm32Ui = fs.readFileSync(path.join(ROOT, 'Firmware/FOC-Stim-master/src/user_interface/user_interface.cpp'), 'utf8');
        const esp32Fw = fs.readFileSync(path.join(ROOT, 'Firmware/ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp'), 'utf8');

        assert.ok(sharedHdr.includes('MOSC_CMD_SET_STANDALONE_PROMPT'), 'shared header defines standalone prompt command');
        assert.ok(sharedHdr.includes('static_assert(sizeof(MultiOscBinaryControlPacket) == 8'), 'shared header asserts 8-byte control packet');
        assert.ok(sharedHdr.includes('static_assert(sizeof(MultiOscBinaryStatePacket) == 68'), 'shared header asserts 68-byte state packet');
        assert.ok(stm32Sched.includes('focstim_binary_protocol.h'), 'STM32 scheduler includes shared protocol header');
        assert.ok(stm32Sched.includes('KnobSoftStartController'), 'STM32 defines KnobSoftStartController');
        assert.ok(stm32Sched.includes('clamp_host_volume_request'), 'STM32 enforces physical knob ceiling on host volume');
        assert.ok(stm32Main.includes('knob_soft_start.step('), 'STM32 main loop steps 400ms knob soft-start');
        assert.ok(stm32Main.includes('poll_fault_clear_long_press'), 'STM32 supports 1.5s rotary long-press fault clear');
        assert.ok(stm32Main.includes('set_standalone_prompt'), 'STM32 forwards standalone arm prompt to OLED');

        for (const code of ['OCP', 'OVP', 'UVP', 'TEMP', 'I2C', 'TIME']) {
            assert.ok(stm32Main.includes(`"${code}"`), `STM32 main maps diagnostic fault code ${code}`);
        }
        assert.ok(stm32Ui.includes('FAULT:'), 'STM32 OLED renders FAULT: prefix');
        assert.ok(stm32Ui.includes('PRESS BTN'), 'STM32 OLED renders PRESS BTN standalone arm prompt');
        assert.ok(stm32Ui.includes('HOLD BTN 1.5s CLR'), 'STM32 OLED prompts 1.5s button hold to clear transient fault');

        assert.ok(esp32Fw.includes('focstim_binary_protocol.h'), 'ESP32 includes shared protocol header');
        assert.ok(esp32Fw.includes('prev_breath_dadt_'), 'ESP32 tracks breath dadt deceleration');
        assert.ok(esp32Fw.includes('kInhaleCrestDurationS'), 'ESP32 predicts respiratory apex ahead of zero crossing');
    });

    // 2. Unified Harmonic Master Clock + Latency-Compensated Tactile Phase + Synced Vignette
    await test('2. Unified Harmonic clock drives tactile offset & synced breathing vignette without drift', async () => {
        const { harmonicGridSync } = await import(pathToFileURL(path.join(ROOT, 'src/effects/harmonicGridSync.js')).href);
        const { breathingVignetteEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/breathingVignetteEffect.js')).href);

        const clock = new harmonicGridSync({ tactileLatencyOffsetMs: 250 });
        clock.cycle_period_s = 10.0;
        clock.inhale_ratio = 0.4;
        clock.running = true;
        clock._isPaused = false;
        clock._startTime = performance.now() - 2000; // progress ~0.20 (inhale)

        const basePhase = clock.getPhaseAtOffset(0);
        const tactilePhase = clock.getTactilePhase();
        assert.strictEqual(basePhase.phase, 'inhale');
        assert.strictEqual(tactilePhase.phase, 'inhale');

        // +250 ms out of 10,000 ms period = +0.025 progress lead
        const delta = (tactilePhase.cycleProgress - basePhase.cycleProgress + 1.0) % 1.0;
        assert.ok(Math.abs(delta - 0.025) < 0.005, `Expected ~0.025 progress advance for 250ms offset, got ${delta}`);

        // Negative/positive offset clamps safely inside [-500, +500]
        clock.setTactileLatencyOffsetMs(5000);
        assert.strictEqual(clock.tactile_latency_offset_ms, 500);
        clock.setTactileLatencyOffsetMs(-5000);
        assert.strictEqual(clock.tactile_latency_offset_ms, -500);

        // Breathing vignette syncToPhase cancels internal timer and maps breathWave (-1 exhale..+1 inhale) to [max_intensity..min_intensity]
        const vignette = new breathingVignetteEffect('test_vignette', 0.8, 0.4);
        vignette.min_intensity = 0.2;
        vignette.running = true;
        vignette._timeoutId = setTimeout(() => {}, 60000);
        vignette.syncToPhase(0.4, 0.4, 1.0); // peak inhale -> min_intensity (aperture opens)
        assert.strictEqual(vignette._externallyDriven, true);
        assert.strictEqual(vignette._timeoutId, null, 'syncToPhase cancels independent timer to prevent drift');
        assert.ok(Math.abs(vignette._lastRenderedOpacity - 0.2) < 1e-6, `Expected inhale opacity 0.2, got ${vignette._lastRenderedOpacity}`);

        vignette.syncToPhase(0.0, 0.4, -1.0); // trough exhale -> max_intensity (vignette darkens)
        assert.ok(Math.abs(vignette._lastRenderedOpacity - 0.8) < 1e-6, `Expected exhale opacity 0.8, got ${vignette._lastRenderedOpacity}`);
        vignette.stop();
        clock.stop();

        const editorSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');
        assert.ok(editorSrc.includes('vignette_effect.syncToPhase('), 'layout_editor drives breathingVignetteEffect from harmonic master clock');
        assert.ok(editorSrc.includes('getTactilePhase()'), 'layout_editor feeds latency-compensated tactile phase to coyote engine');
    });

    // 3. Warm Fractionation Velvet Hold + 1.2 s Cosine Recovery Swell
    await test('3. CoyoteSafetyGatekeeper warm fractionation hold + 1.2s cosine swell + 0% full cut', async () => {
        const { CoyoteSafetyGatekeeper } = await import(pathToFileURL(path.join(ROOT, 'src/services/CoyoteSafetyGatekeeper.js')).href);
        const gk = new CoyoteSafetyGatekeeper({ userLimitA: 80, userLimitB: 80, fractionationFloorPct: 70 });
        const t0 = 50000;
        gk.setArmed(true, t0);
        gk.setTargetStrength('A', 60);
        gk.currentStrengthA = 60;

        const baseFrame = {
            freqHzA: [50, 50, 50, 50],
            intA: [90, 90, 90, 90],
            freqHzB: [50, 50, 50, 50],
            intB: [90, 90, 90, 90]
        };

        // 70% floor (after 1.5s soft-start completes) -> warm velvet hold (not 101 cutoff)
        gk.setFractionationDrop(true, t0 + 2000);
        const warmFrame = gk.buildSafeB0Frame(baseFrame, t0 + 2100);
        assert.strictEqual(warmFrame.warmHold, true);
        assert.strictEqual(warmFrame.active, true);
        assert.ok(warmFrame.intA.every(v => v >= 20 && v <= 50), `Warm velvet hold slices should be gentle, got ${warmFrame.intA}`);

        // Recovery starts 1.2 s cosine swell from velvet hold back to full waveform intensity
        gk.setFractionationDrop(false, t0 + 3500);
        const startSwell = gk.buildSafeB0Frame(baseFrame, t0 + 3550);
        const midSwell = gk.buildSafeB0Frame(baseFrame, t0 + 4100);
        const endSwell = gk.buildSafeB0Frame(baseFrame, t0 + 4900);
        assert.ok(startSwell.intA[0] < midSwell.intA[0], `Swell should ramp smoothly (${startSwell.intA[0]} < ${midSwell.intA[0]})`);
        assert.ok(midSwell.intA[0] < endSwell.intA[0], `Swell should finish higher (${midSwell.intA[0]} < ${endSwell.intA[0]})`);
        assert.strictEqual(endSwell.intA[0], 90, 'After 1.2s swell completes, intensity reaches full 90');

        // 0% floor -> full 0 / 101 cutoff
        gk.setFractionationFloorPct(0);
        gk.setFractionationDrop(true, t0 + 5500);
        const hardCut = gk.buildSafeB0Frame(baseFrame, t0 + 5600);
        assert.strictEqual(hardCut.active, false);
        assert.deepStrictEqual(hardCut.intA, [101, 101, 101, 101]);
    });

    // 4. 1-Click USB-to-Wi-Fi Handoff Wizard
    await test('4. FocStimDeviceManager.handoffUsbToWifi provisions Wi-Fi, disconnects USB, connects TCP', async () => {
        const { FocStimDeviceManager } = await import(pathToFileURL(path.join(ROOT, 'src/services/FocStimDeviceManager.js')).href);
        const mgr = new FocStimDeviceManager();

        const steps = [];
        mgr.transportMode = 'usb';
        mgr.usbConnected = true;
        mgr.pairingToken = 'existing-strong-token-123456';
        mgr.telemetry.tok_prov = true;
        mgr.telemetry.ip = '192.168.4.42';

        mgr.configureWifiOverUsb = async (ssid, pass) => {
            steps.push(`wifi:${ssid}`);
            mgr.deviceIp = '192.168.1.77';
            mgr.tcpHost = '192.168.1.77';
            return { ok: true, ip: '192.168.1.77' };
        };
        mgr.connectWifiTcp = async ({ host, port, token }) => {
            steps.push(`connectWifiTcp:${host}:${port}:${token}`);
            mgr.transportMode = 'tcp';
            mgr.connectionState = 'connected';
            mgr.telemetry.tcp_auth = true;
            return { ok: true, transportMode: 'tcp', authenticated: true };
        };

        const res = await mgr.handoffUsbToWifi({ ssid: 'StudioNet', password: 'secret', port: 4433 });
        assert.strictEqual(res.ok, true);
        assert.strictEqual(res.ip, '192.168.1.77');
        assert.strictEqual(res.transportMode, 'tcp');
        assert.deepStrictEqual(steps, [
            'wifi:StudioNet',
            'connectWifiTcp:192.168.1.77:4433:existing-strong-token-123456'
        ]);
    });

    // 5. Rule-based Smart Playlists + video_browser.js wiring
    await test('5. SmartPlaylistEngine boolean queries, duration/view filters & video_browser wiring', async () => {
        const { evaluateSmartPlaylist, BUILT_IN_SMART_PLAYLISTS } = await import(
            pathToFileURL(path.join(ROOT, 'src/services/SmartPlaylistEngine.js')).href
        );

        const files = [
            'files/clips/ambient_loop.mp4',
            'files/clips/fast_ambient.mp4',
            'files/clips/deep_session.mp4',
            'files/clips/untouched_short.mp4'
        ];
        const meta = {
            tagsMap: {
                'files/clips/ambient_loop.mp4': ['ambient', 'calm'],
                'files/clips/fast_ambient.mp4': ['ambient', 'fast'],
                'files/clips/deep_session.mp4': ['trance', 'calm'],
                'files/clips/untouched_short.mp4': ['loop']
            },
            viewCountsMap: {
                'files/clips/ambient_loop.mp4': 3,
                'files/clips/fast_ambient.mp4': 1,
                'files/clips/deep_session.mp4': 5,
                'files/clips/untouched_short.mp4': 0
            },
            durationsMap: {
                'files/clips/ambient_loop.mp4': 18.5,
                'files/clips/fast_ambient.mp4': 45,
                'files/clips/deep_session.mp4': 420,
                'files/clips/untouched_short.mp4': 12
            }
        };

        // Boolean NOT
        const r1 = evaluateSmartPlaylist(files, { query: 'tag:ambient AND NOT tag:fast' }, meta);
        assert.deepStrictEqual(r1, ['files/clips/ambient_loop.mp4']);

        // Parentheses + OR + numeric views
        const r2 = evaluateSmartPlaylist(files, { query: '(tag:trance OR tag:loop) AND (views:>=5 OR unwatched)' }, meta);
        assert.deepStrictEqual(r2, ['files/clips/deep_session.mp4', 'files/clips/untouched_short.mp4']);

        // Built-in Smart Playlists
        const unwatchedRule = BUILT_IN_SMART_PLAYLISTS.find(p => p.id === 'smart_unwatched').rule;
        assert.deepStrictEqual(evaluateSmartPlaylist(files, unwatchedRule, meta), ['files/clips/untouched_short.mp4']);

        const shortLoopsRule = BUILT_IN_SMART_PLAYLISTS.find(p => p.id === 'smart_short_loops').rule;
        assert.deepStrictEqual(evaluateSmartPlaylist(files, shortLoopsRule, meta), [
            'files/clips/ambient_loop.mp4',
            'files/clips/untouched_short.mp4'
        ]);

        const longRule = BUILT_IN_SMART_PLAYLISTS.find(p => p.id === 'smart_long_sessions').rule;
        assert.deepStrictEqual(evaluateSmartPlaylist(files, longRule, meta), ['files/clips/deep_session.mp4']);

        const vbSrc = fs.readFileSync(path.join(ROOT, 'src/modules/video_browser.js'), 'utf8');
        assert.ok(vbSrc.includes('SmartPlaylistEngine.js'), 'video_browser imports SmartPlaylistEngine');
        assert.ok(vbSrc.includes('allPlaylistsForSidebar'), 'video_browser exposes built-in Smart Playlists in sidebar');
        assert.ok(vbSrc.includes('evaluateSmartPlaylist('), 'video_browser evaluates smart playlist rules');
        assert.ok(vbSrc.includes('getAllDurations'), 'video_browser loads duration metadata map');
    });

    // 6. Live SQLite MediaRepository: duration & last_position persistence
    await test('6. MediaRepository SQLite duration & last_position persistence + ThumbnailService probeDuration', async () => {
        const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypno-s4-'));
        const dbPath = path.join(tmpDbDir, 'test.db');
        const schemaPath = path.join(ROOT, 'src/database/schema.sql');
        const { MediaRepository } = await import(pathToFileURL(path.join(ROOT, 'src/database/MediaRepository.js')).href);

        const repo = new MediaRepository(dbPath, schemaPath);
        try {
            repo.upsertItem('files/clips/session1.mp4', 'clip');
            repo.setDuration('files/clips/session1.mp4', 372.5);
            assert.strictEqual(repo.getDuration('files/clips/session1.mp4'), 372.5);
            const allDurs = repo.getAllDurations();
            assert.strictEqual(allDurs['files/clips/session1.mp4'], 372.5);

            repo.setLastPosition('files/clips/session1.mp4', 142.3);
            assert.ok(Math.abs(repo.getLastPosition('files/clips/session1.mp4') - 142.3) < 0.01);

            // Clearing when < 1s removes saved position
            repo.setLastPosition('files/clips/session1.mp4', 0);
            assert.strictEqual(repo.getLastPosition('files/clips/session1.mp4'), 0);
        } finally {
            repo.close();
            fs.rmSync(tmpDbDir, { recursive: true, force: true });
        }

        const thumbSrc = fs.readFileSync(path.join(ROOT, 'src/services/ThumbnailService.js'), 'utf8');
        assert.ok(thumbSrc.includes('probeDuration('), 'ThumbnailService exports ffprobe probeDuration');
        assert.ok(thumbSrc.includes('onDurationProbed'), 'ThumbnailService invokes onDurationProbed callback during scan');
    });

    // 7. Gapless Pre-Staging & Staggered Multi-Cell Swaps
    await test('7. layout_editor.js gapless pre-staging & 150ms staggered multi-cell swap scheduling', async () => {
        const editorSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');
        assert.ok(editorSrc.includes('onCellVideoTimeUpdate('), 'layout_editor hooks @timeupdate for pre-staging');
        assert.ok(editorSrc.includes('_prestageVideoIntoInactiveBuffer('), 'layout_editor pre-stages into inactive video buffer');
        assert.ok(editorSrc.includes('_scheduleStaggeredCellSwap('), 'layout_editor staggers simultaneous multi-cell swaps');
        assert.ok(editorSrc.includes('@timeupdate="onCellVideoTimeUpdate('), 'video elements bind @timeupdate');

        // Verify stagger spacing behavior directly on the method logic
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const scheduledDelays = [];
        const origSetTimeout = global.setTimeout;
        global.setTimeout = (fn, delay) => {
            scheduledDelays.push(delay);
            return { _mock: true };
        };
        try {
            const mockVm = {
                size: 3,
                _cellSwapStaggerTimers: {},
                _cellSwapSlotAtMs: {},
                _nextGlobalSwapAtMs: 0
            };
            layoutEditor.methods._scheduleStaggeredCellSwap.call(mockVm, 0, () => {});
            layoutEditor.methods._scheduleStaggeredCellSwap.call(mockVm, 1, () => {});
            layoutEditor.methods._scheduleStaggeredCellSwap.call(mockVm, 2, () => {});
            // Cell 0 runs immediately (0ms), cell 1 at ~150ms, cell 2 at ~300ms
            assert.strictEqual(scheduledDelays.length, 2, 'Cell 0 runs immediately, cells 1 & 2 are staggered');
            assert.ok(scheduledDelays[0] >= 130 && scheduledDelays[0] <= 170, `Expected ~150ms delay for cell 1, got ${scheduledDelays[0]}`);
            assert.ok(scheduledDelays[1] >= 280 && scheduledDelays[1] <= 320, `Expected ~300ms delay for cell 2, got ${scheduledDelays[1]}`);
        } finally {
            global.setTimeout = origSetTimeout;
        }
    });

    // 8. Resume Last Session Card & Long-Video last_position Restore
    await test('8. layout_selector.js Resume Last Session card & video_player.js last_position resume', async () => {
        const selectorSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_selector.js'), 'utf8');
        const playerSrc = fs.readFileSync(path.join(ROOT, 'src/modules/video_player.js'), 'utf8');

        assert.ok(selectorSrc.includes('resume-last-session-card'), 'layout_selector renders Resume Last Session card');
        assert.ok(selectorSrc.includes('resumeLastSession('), 'layout_selector implements resumeLastSession');
        assert.ok(selectorSrc.includes('dismissLastSession('), 'layout_selector implements dismissLastSession');
        assert.ok(selectorSrc.includes('saveLastSession'), 'layout_selector persists last session on launch');

        assert.ok(playerSrc.includes('getLastPosition'), 'video_player restores last_position on metadata load');
        assert.ok(playerSrc.includes('setLastPosition'), 'video_player persists last_position for long videos');
    });

    // 9. 2-Step Playlist Delete Confirmation & Smart Playlist Badge
    await test('9. PlaylistSidebar.js 2-step delete confirmation & smart playlist badge', async () => {
        const { PlaylistSidebar } = await import(pathToFileURL(path.join(ROOT, 'src/components/PlaylistSidebar.js')).href);

        assert.strictEqual(PlaylistSidebar.methods.getPlaylistItemCount({ is_smart: true }), '⚡');

        const emitted = [];
        const mockVm = {
            pendingDeleteId: null,
            _deleteConfirmTimer: null,
            $emit: (ev, payload) => emitted.push({ ev, payload })
        };

        // Step 1: requestDeletePlaylist arms confirmation without deleting
        PlaylistSidebar.methods.requestDeletePlaylist.call(mockVm, 'vpl_123');
        assert.strictEqual(mockVm.pendingDeleteId, 'vpl_123');
        assert.strictEqual(emitted.length, 0, 'First click must NOT emit delete-playlist');

        // Cancel clears pending state
        PlaylistSidebar.methods.cancelDeletePlaylist.call(mockVm);
        assert.strictEqual(mockVm.pendingDeleteId, null);
        assert.strictEqual(emitted.length, 0);

        // Step 2: confirmDeletePlaylist emits delete-playlist and clears timer
        PlaylistSidebar.methods.requestDeletePlaylist.call(mockVm, 'vpl_123');
        PlaylistSidebar.methods.confirmDeletePlaylist.call(mockVm, 'vpl_123');
        assert.strictEqual(mockVm.pendingDeleteId, null);
        assert.strictEqual(mockVm._deleteConfirmTimer, null);
        assert.deepStrictEqual(emitted, [{ ev: 'delete-playlist', payload: 'vpl_123' }]);

        // beforeUnmount cleans up dangling timer
        PlaylistSidebar.methods.requestDeletePlaylist.call(mockVm, 'vpl_456');
        PlaylistSidebar.beforeUnmount.call(mockVm);
        assert.strictEqual(mockVm._deleteConfirmTimer, null);
    });

    // 10. Regression Fix 1: CoyoteSafetyGatekeeper never jumps 0 -> floor during drop, clears drop on arm/unmute/disarm, soft-starts warm hold
    await test('10. CoyoteSafetyGatekeeper drop never jumps upward from 0, clears on arm/unmute, soft-starts warm hold', async () => {
        const { CoyoteSafetyGatekeeper } = await import(pathToFileURL(path.join(ROOT, 'src/services/CoyoteSafetyGatekeeper.js')).href);
        const gk = new CoyoteSafetyGatekeeper({ userLimitA: 80, fractionationFloorPct: 65 });
        const t0 = 100000;
        gk.setArmed(true, t0);
        gk.setTargetStrength('A', 60);

        // Scenario A: currentStrengthA is 0 (just armed or pulled target to 0 and back) when drop begins -> MUST stay 0, never jump to 39!
        assert.strictEqual(gk.currentStrengthA, 0);
        gk.setFractionationDrop(true, t0 + 100);
        assert.strictEqual(gk.currentStrengthA, 0, 'Drop starting at 0 must NOT jump to floor 39');
        const fZero = gk.buildSafeB0Frame({ freqHzA: [50, 50, 50, 50], intA: [80, 80, 80, 80] }, t0 + 200);
        assert.strictEqual(fZero.safeStrengthA, 0, 'buildSafeB0Frame during drop at 0 must stay at 0');

        // Scenario B: currentStrengthA is 15 (below floor 39) -> MUST hold at 15, never jump up to 39, and warm hold obeys 1.5s soft-start!
        gk.currentStrengthA = 15;
        const fEarly = gk.buildSafeB0Frame({ freqHzA: [50, 50, 50, 50], intA: [80, 80, 80, 80] }, t0 + 300); // 300ms / 1500ms = 0.2
        assert.strictEqual(fEarly.safeStrengthA, 15, 'Drop must clamp downward only, never raise 15 -> 39');
        assert.ok(fEarly.intA[0] <= 10, `Warm-hold wave intensity at +300ms post-arm must respect 1.5s soft-start, got ${fEarly.intA[0]}`);
        const fLater = gk.buildSafeB0Frame({ freqHzA: [50, 50, 50, 50], intA: [80, 80, 80, 80] }, t0 + 1600);
        assert.strictEqual(fLater.intA[0], 34, 'After 1.5s soft-start, warm-hold reaches full velvet intensity 34');

        // Scenario C: arming, disarming, muting, and unmuting all clear inFractionationDrop
        assert.strictEqual(gk.inFractionationDrop, true);
        gk.setMuted(true, t0 + 2000);
        assert.strictEqual(gk.inFractionationDrop, false, 'Muting clears inFractionationDrop');
        gk.setMuted(false, t0 + 2100);
        assert.strictEqual(gk.inFractionationDrop, false, 'Unmuting keeps inFractionationDrop cleared');
        gk.setFractionationDrop(true, t0 + 2200);
        gk.disarmClean('test', t0 + 2300);
        assert.strictEqual(gk.inFractionationDrop, false, 'disarmClean clears inFractionationDrop');
        gk.inFractionationDrop = true;
        gk.setArmed(true, t0 + 2400);
        assert.strictEqual(gk.inFractionationDrop, false, 'setArmed clears stale inFractionationDrop');
    });

    // 11. Regression Fix 2: ESP32 urgent cut zeros v2_test_amps_ so test tone ramps smoothly instead of snapping
    await test('11. ESP32 urgent cut zeroes v2_test_amps_ via resetV2TestToneRamp()', async () => {
        const esp32Fw = fs.readFileSync(path.join(ROOT, 'Firmware/ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp'), 'utf8');
        const defs = esp32Fw.match(/void resetV2TestToneRamp\(\)/g) || [];
        assert.strictEqual(defs.length, 1, 'resetV2TestToneRamp() must be defined exactly once');
        assert.ok(esp32Fw.includes('g_synth.resetV2TestToneRamp();'), 'Urgent cut path resets Engine-2 test tone ramp when k_cut <= 0');
    });

    // 12. Regression Fix 3: layout_editor abortStaging recovers via random() with retry cap (never freezes cell)
    await test('12. layout_editor transitionCellToVideo recovers on staging error/timeout with retry cap', async () => {
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const editorSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');
        assert.ok(editorSrc.includes('MAX_STAGE_RETRIES'), 'abortStaging enforces a retry cap');
        assert.ok(editorSrc.includes('abortStaging(true)'), 'error & stall timeout pass isFailure=true');
        assert.ok(editorSrc.includes('abortStaging(false)'), 'intentional cancellation passes isFailure=false');

        // Simulate a failed staging error on a cell with a mock DOM video element
        const listeners = {};
        const makeMockEl = (id) => ({
            id,
            readyState: 0,
            volume: 1,
            muted: false,
            ended: true,
            currentSrc: '',
            _src: '',
            getAttribute: (k) => (k === 'src' ? '' : null),
            removeAttribute: () => {},
            pause: () => {},
            load: () => {},
            addEventListener: (ev, fn) => { listeners[ev] = fn; },
            removeEventListener: (ev, fn) => { if (listeners[ev] === fn) delete listeners[ev]; }
        });
        const oldEl = makeMockEl('cell_video_0_a');
        const newEl = makeMockEl('cell_video_0_b');
        const origDoc = global.document;
        global.document = {
            getElementById: (id) => (id === 'cell_video_0_a' ? oldEl : (id === 'cell_video_0_b' ? newEl : null))
        };
        let randomCalls = 0;
        const mockVm = {
            selections: ['old.mp4'],
            cell_active_buffer: { 0: 'a' },
            cell_secondary_selections: {},
            getActiveBuffer: () => 'a',
            getEffectiveCellVolume: () => 0.5,
            getVideoUrl: (v) => v,
            getCellMediaType: () => 'video',
            random: () => { randomCalls++; }
        };
        try {
            const p = layoutEditor.methods.transitionCellToVideo.call(mockVm, 0, 'broken.mp4');
            assert.strictEqual(typeof listeners.error, 'function', 'error listener registered on staging buffer');
            listeners.error(); // trigger staging failure
            await p;
            await new Promise(r => setTimeout(r, 90));
            assert.strictEqual(randomCalls, 1, 'Failed staging must trigger fallback random() so cell does not freeze');

            // Verify retry cap stops runaway retries after MAX_STAGE_RETRIES (4)
            mockVm._cellStageFailState[0] = { count: 4, lastAt: Date.now() };
            const p2 = layoutEditor.methods.transitionCellToVideo.call(mockVm, 0, 'broken2.mp4');
            listeners.error();
            await p2;
            await new Promise(r => setTimeout(r, 90));
            assert.strictEqual(randomCalls, 1, 'Retry cap must prevent infinite retry loop past 4 consecutive failures');
        } finally {
            global.document = origDoc;
        }
    });

    // 13. Regression Fix 4: _scheduleStaggeredCellSwap caps backlog <= 150 * cellCount across rapid bulk changes
    await test('13. layout_editor _scheduleStaggeredCellSwap reclaims cancelled slots & caps backlog', async () => {
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const scheduledDelays = [];
        const origSetTimeout = global.setTimeout;
        const origClearTimeout = global.clearTimeout;
        global.setTimeout = (fn, delay) => {
            scheduledDelays.push(delay);
            return { _id: scheduledDelays.length };
        };
        global.clearTimeout = () => {};
        try {
            const mockVm = {
                size: 16,
                _cellSwapStaggerTimers: {},
                _cellSwapSlotAtMs: {},
                _nextGlobalSwapAtMs: 0
            };
            // Simulate 3 rapid bulk reshuffles of all 16 cells (48 calls in < 5ms)
            for (let pass = 0; pass < 3; pass++) {
                for (let c = 0; c < 16; c++) {
                    layoutEditor.methods._scheduleStaggeredCellSwap.call(mockVm, c, () => {});
                }
            }
            const maxDelay = Math.max(...scheduledDelays);
            assert.ok(maxDelay <= 150 * 16 + 20, `Max stagger delay must be capped at <= 2400ms (150 * 16), got ${maxDelay}ms`);
        } finally {
            global.setTimeout = origSetTimeout;
            global.clearTimeout = origClearTimeout;
        }
    });

    // 14. Regression Fix 5: Unified BlobUrlLruCache revokes legacy plain Map & protects active collage cell URLs
    await test('14. Unified BlobUrlLruCache revokes legacy Map without leak and protects active cell URLs', async () => {
        const { BlobUrlLruCache, getGlobalBlobUrlCache } = await import(
            pathToFileURL(path.join(ROOT, 'src/services/BlobUrlLruCache.js')).href
        );
        const revoked = [];
        const origWin = global.window;
        const origRevoke = URL.revokeObjectURL;
        URL.revokeObjectURL = (u) => { revoked.push(u); };
        try {
            // Simulate a legacy plain Map left on window._hypnostationBlobUrlCache
            global.window = {
                _hypnostationBlobUrlCache: new Map([
                    ['a.mp4', 'blob:legacy-1'],
                    ['b.mp4', 'blob:legacy-2']
                ])
            };
            const cache = getGlobalBlobUrlCache();
            assert.ok(cache instanceof BlobUrlLruCache, 'getGlobalBlobUrlCache replaces legacy Map with BlobUrlLruCache');
            assert.deepStrictEqual(revoked.sort(), ['blob:legacy-1', 'blob:legacy-2'], 'Legacy Map blob URLs must be revoked on replacement');

            // Verify protected URL provider prevents eviction of active collage cells
            const smallEvicted = [];
            const smallCache = new BlobUrlLruCache({
                maxEntries: 2,
                maxBytes: 10 * 1024 * 1024,
                revokeFn: (u) => smallEvicted.push(u)
            });
            const unregister = smallCache.registerProtectedUrlsProvider(() => ['blob:cell-0', 'blob:cell-1']);
            smallCache.set('c0', 'blob:cell-0', 1000);
            smallCache.set('c1', 'blob:cell-1', 1000);
            smallCache.set('c2', 'blob:cell-2', 1000); // exceeds maxEntries=2, but c0 & c1 are protected!
            smallCache.set('c3', 'blob:cell-3', 1000); // should evict c2 (unprotected), NEVER c0 or c1!
            assert.ok(smallCache.has('c0') && smallCache.has('c1'), 'Protected active cell blob URLs must NOT be evicted');
            assert.deepStrictEqual(smallEvicted, ['blob:cell-2'], 'Only unprotected entry should be evicted');
            unregister();
        } finally {
            URL.revokeObjectURL = origRevoke;
            global.window = origWin;
        }
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
