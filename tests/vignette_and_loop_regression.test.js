/**
 * Regression test suite for:
 *  1. Breathing Vignette phase lock with Harmonic Breath Sync (no stale multi-second transition cache,
 *     continuous syncToPhase during syncTo/updateSettings, accurate 3-7 cadence ratio, clean unsync).
 *  2. Layout Editor / Player Loop Cell reliability (cancelled fadeCellVideoAudio promises never hang,
 *     onVideoEnded reliably restarts cell_loop and auto_loop even on play() rejection or EOF seek stall,
 *     toggling Loop clears pre-staged clips and restarts an already-ended video).
 */

import assert from 'assert';
import path from 'path';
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
    console.log('\n=== Breathing Vignette Phase Sync & Loop Cell Regression Tests ===\n');

    const { breathingVignetteEffect } = await import(
        pathToFileURL(path.join(ROOT, 'src/effects/breathingVignetteEffect.js')).href
    );
    const { harmonicGridSync } = await import(
        pathToFileURL(path.join(ROOT, 'src/effects/harmonicGridSync.js')).href
    );
    const { default: layoutEditor } = await import(
        pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href
    );

    await test('1. breathingVignetteEffect never gets stuck on a multi-second transition after syncTo / updateSettings', () => {
        const mockStyle = {
            transition: '',
            opacity: '',
            background: '',
            setProperty: () => {}
        };
        const mockEl = { isConnected: true, style: mockStyle };
        const origDoc = global.document;
        global.document = {
            getElementById: (id) => (id === 'breathing_vignette_overlay' ? mockEl : null)
        };

        try {
            const vig = new breathingVignetteEffect('breathing_vignette_overlay', 0.8, 0.4);
            vig.min_intensity = 0.2;

            // Start standalone first (sets a multi-second cubic-bezier transition)
            vig.start(0, { skipInternalEase: true });
            assert.ok(mockStyle.transition.includes('cubic-bezier'), 'Standalone start installs smooth phase transition');

            // First Harmonic 20 Hz tick takes over -> MUST overwrite transition to 50ms linear
            vig.syncToPhase(0.2, 0.4, 0.0);
            assert.strictEqual(vig._externallyDriven, true);
            assert.strictEqual(vig._timeoutId, null);
            assert.strictEqual(mockStyle.transition, 'opacity 50ms linear', 'syncToPhase must replace standalone transition');
            assert.strictEqual(Number(mockStyle.opacity), 0.5);

            // Simulate harmonic_update / vignette_update calling syncTo() while externally driven
            vig.syncTo(10, 4.0, { skipInternalEase: true });
            assert.strictEqual(vig._timeoutId, null, 'syncTo must not start an independent timer while externally driven');
            assert.strictEqual(mockStyle.transition, 'opacity 50ms linear', 'syncTo must not re-install a multi-second transition');
            // At 4.0s of 10s (inhale_ratio=0.4), breathWave = +1.0 -> min_intensity (0.2)
            assert.ok(Math.abs(Number(mockStyle.opacity) - 0.2) < 1e-3, `Expected apex opacity 0.2, got ${mockStyle.opacity}`);

            // Simulate slider/Progressive Descent updateSettings() mid-breath (wave = 0.0)
            vig.syncToPhase(0.2, 0.4, 0.0);
            vig.updateSettings(10, 0.9, 0.1, '0, 0, 0', '4-6');
            // At breathWave = 0.0, midpoint of [0.1, 0.9] is 0.5 (must NOT snap to 0.1 or 0.9!)
            assert.ok(Math.abs(Number(mockStyle.opacity) - 0.5) < 1e-3, `Expected midpoint opacity 0.5 after updateSettings, got ${mockStyle.opacity}`);
            assert.strictEqual(mockStyle.transition, 'opacity 50ms linear');

            // Verify 3-7 cadence matches harmonicGridSync (0.30) while 4-8 stays 0.33
            assert.strictEqual(vig._resolveRatioValue('3-7'), 0.30);
            assert.strictEqual(vig._resolveRatioValue('4-8'), 0.33);
            assert.strictEqual(vig._resolveRatioValue('4-6'), 0.40);
            assert.strictEqual(vig._resolveRatioValue('5-5'), 0.50);

            // Verify breathWave math matches harmonicGridSync.computeBreathWaveAtProgress
            for (const p of [0.0, 0.15, 0.30, 0.55, 0.85]) {
                const expected = harmonicGridSync.computeBreathWaveAtProgress(p, 0.30);
                const actual = vig._computeBreathWave(p, 0.30);
                assert.ok(Math.abs(actual - expected) < 1e-9, `Wave mismatch at p=${p}: ${actual} vs ${expected}`);
            }

            // Verify unsync restores standalone CSS transition and timer cleanly
            vig.unsync(10);
            assert.strictEqual(vig._externallyDriven, false);
            assert.ok(mockStyle.transition.includes('cubic-bezier'), 'unsync restores standalone CSS transition');
            assert.notStrictEqual(vig._timeoutId, null, 'unsync restarts standalone breath timer');

            // Re-coupling via syncToPhase must immediately override the standalone transition again
            vig.syncToPhase(0.0, 0.4, -1.0);
            assert.strictEqual(mockStyle.transition, 'opacity 50ms linear', 'Re-coupling after unsync restores 50ms linear transition');
            assert.ok(Math.abs(Number(mockStyle.opacity) - 0.9) < 1e-3);

            vig.stop();
        } finally {
            global.document = origDoc;
        }
    });

    await test('2. fadeCellVideoAudio always resolves superseded promises when cancelled by updateCellVolume or another fade', async () => {
        const video = { volume: 0.8, muted: false };
        const vm = {
            _cancelVideoAudioFade: layoutEditor.methods._cancelVideoAudioFade,
            fadeCellVideoAudio: layoutEditor.methods.fadeCellVideoAudio,
            updateCellVolume: layoutEditor.methods.updateCellVolume,
            getActiveBuffer: () => 'a',
            getVideoElement: () => video,
            getEffectiveCellVolume: () => 0.6
        };

        const p1 = vm.fadeCellVideoAudio(video, 0, 100);
        // Interrupt fade immediately via updateCellVolume (e.g. Foveal Focus shift or volume slider)
        vm.updateCellVolume(0);
        const res1 = await Promise.race([
            p1,
            new Promise((_, reject) => setTimeout(() => reject(new Error('p1 hung forever')), 250))
        ]);
        assert.strictEqual(res1, false, 'Cancelled fade promise must resolve false instead of hanging');
        assert.strictEqual(video.volume, 0.6);

        // Interrupt one fade with a second fade
        const p2 = vm.fadeCellVideoAudio(video, 0, 100);
        const p3 = vm.fadeCellVideoAudio(video, 0.9, 25);
        const [res2, res3] = await Promise.all([p2, p3]);
        assert.strictEqual(res2, false, 'Superseded fade resolves false');
        assert.strictEqual(res3, true, 'Winning fade completes true');
        assert.ok(Math.abs(video.volume - 0.9) < 1e-6);
    });

    await test('3. onVideoEnded restarts cell_loop reliably even when play() initially rejects or EOF seeks stall', async () => {
        // Case A: Standard loop restart + concurrent updateCellVolume
        let playCount = 0;
        const vidA = {
            currentTime: 12.5,
            volume: 0.7,
            muted: false,
            ended: true,
            paused: true,
            readyState: 4,
            play() {
                playCount++;
                this.paused = false;
                this.ended = false;
                return Promise.resolve();
            }
        };
        let randomCalled = 0;
        const vmA = {
            selections: ['clip_a.mp4'],
            cell_loop: [true],
            cell_active_buffer: { 0: 'a' },
            getActiveBuffer: () => 'a',
            getVideoElement: () => vidA,
            getEffectiveCellVolume: () => 0.75,
            _isCellVideoAllowed: () => true,
            _cancelVideoAudioFade: layoutEditor.methods._cancelVideoAudioFade,
            fadeCellVideoAudio: layoutEditor.methods.fadeCellVideoAudio,
            _restartCellVideoLoop: layoutEditor.methods._restartCellVideoLoop,
            recordView: () => {},
            isCellAutoLoopEnabled: () => false,
            random: () => { randomCalled++; }
        };

        layoutEditor.methods.onVideoEnded.call(vmA, 0, { target: vidA }, 'a');
        assert.strictEqual(vidA.currentTime, 0, 'Loop restart resets currentTime to 0 immediately');
        assert.strictEqual(playCount, 1, 'Loop restart calls play() without waiting on a fade-out');
        assert.strictEqual(randomCalled, 0, 'Looping cell must not advance to random clip');
        await new Promise(r => setTimeout(r, 80));
        assert.strictEqual(vidA.muted, false);
        assert.ok(Math.abs(vidA.volume - 0.75) < 1e-6, `Expected restored volume 0.75, got ${vidA.volume}`);

        // Case B: First unmuted play() rejects (e.g. autoplay/seek race), muted retry succeeds
        let attemptsB = 0;
        const vidB = {
            currentTime: 9.2,
            volume: 0.8,
            muted: false,
            ended: true,
            paused: true,
            readyState: 4,
            play() {
                attemptsB++;
                if (attemptsB === 1) return Promise.reject(new Error('AbortError'));
                this.paused = false;
                this.ended = false;
                return Promise.resolve();
            }
        };
        const vmB = { ...vmA, getVideoElement: () => vidB };
        layoutEditor.methods.onVideoEnded.call(vmB, 0, { target: vidB }, 'a');
        await new Promise(r => setTimeout(r, 90));
        assert.strictEqual(attemptsB, 2, 'Should fall back to muted play retry on first rejection');
        assert.strictEqual(vidB.paused, false, 'Video must be playing after retry');
        assert.strictEqual(vidB.muted, false, 'Volume/unmute must be restored after muted retry succeeds');
        assert.ok(Math.abs(vidB.volume - 0.75) < 1e-6);

        // Case C: Both initial & muted play() reject at EOF -> recovers on seeked/canplay + load()
        let attemptsC = 0;
        let loadCalls = 0;
        const listeners = {};
        const vidC = {
            currentTime: 15.0,
            volume: 0.6,
            muted: false,
            ended: true,
            paused: true,
            readyState: 1,
            addEventListener(ev, fn) { listeners[ev] = fn; },
            removeEventListener(ev) { delete listeners[ev]; },
            load() { loadCalls++; this.readyState = 4; this.ended = false; },
            play() {
                attemptsC++;
                if (attemptsC <= 2) return Promise.reject(new Error('EOF decoder stall'));
                this.paused = false;
                this.ended = false;
                return Promise.resolve();
            }
        };
        const vmC = { ...vmA, getVideoElement: () => vidC };
        layoutEditor.methods.onVideoEnded.call(vmC, 0, { target: vidC }, 'a');
        await new Promise(r => setTimeout(r, 20));
        assert.ok(typeof listeners.canplay === 'function', 'Should attach canplay/seeked recovery listener');
        listeners.canplay();
        await new Promise(r => setTimeout(r, 90));
        assert.strictEqual(loadCalls, 1, 'Should reload video when stuck at readyState < 2');
        assert.strictEqual(vidC.paused, false, 'Video must resume playing after EOF recovery');
        assert.strictEqual(vidC.muted, false);
    });

    await test('4. handleContextOption("Loop") clears pre-staged clip and restarts already-ended video', () => {
        let restarted = 0;
        const endedVid = { ended: true, paused: true };
        const origDoc = global.document;
        global.document = { getElementById: () => null };
        try {
            const vm = {
                active_index: 1,
                selections: ['a.mp4', 'b.mp4'],
                cell_loop: [false, false],
                _cellPrestagedNext: { 1: 'c.mp4' },
                _cellPrestagedFor: { 1: 'b.mp4' },
                getVideoElement: () => endedVid,
                _restartCellVideoLoop: () => { restarted++; },
                closeMenu: () => {}
            };
            layoutEditor.methods.handleContextOption.call(vm, 'Loop');
            assert.strictEqual(vm.cell_loop[1], true);
            assert.strictEqual(vm._cellPrestagedNext[1], null, 'Enabling loop clears pre-staged next clip');
            assert.strictEqual(vm._cellPrestagedFor[1], null);
            assert.strictEqual(restarted, 1, 'Enabling loop on an already-ended video immediately restarts it');
        } finally {
            global.document = origDoc;
        }
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    if (failed > 0) process.exit(1);
})();
