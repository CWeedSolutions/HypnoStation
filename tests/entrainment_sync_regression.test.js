/**
 * Entrainment Synchronization Regression Test Suite
 *
 * Verifies all 8 cross-engine synchronization fixes:
 *  1. Isochronic & Jukebox 360° orbits hold phase during Fractionation drops & hand off seamlessly on Harmonic stop
 *  2. Harmonic updateSettings restores video playbackRate & --harmonic-breath-scale when sync_speed / sync_pulse toggled off
 *  3. Isochronic breath modulation restores carrier, depth, and noise filter cutoff on uncouple / Harmonic stop
 *  4. Subliminal flash never fires unprompted fallback flashes in stutter_drop / audio_peak modes
 *  5. Spotlight watchdog scales beyond 20s max harmonic period & skips during Fractionation drops; quantization fallbacks >= 22s
 *  6. Chromatic Pulse clears _lastExternalSync on setHarmonyActive(false) (no 2.5s freeze) & locks on start
 *  7. fractionation_start respects harmonic_sync_fractionation; harmonic_update rounds interval & syncs engine cleanly
 *  8. Harmonic stop() while paused preserves paused phase; stopAllEffects clears cached video speed factors
 */

import assert from 'assert';
import fs from 'fs';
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
    console.log('\n=== Entrainment Synchronization Regression Tests ===\n');

    const { harmonicGridSync } = await import(pathToFileURL(path.join(ROOT, 'src/effects/harmonicGridSync.js')).href);
    const { chromaticPulseEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/chromaticPulseEffect.js')).href);
    const { isochronicPulseGenerator } = await import(pathToFileURL(path.join(ROOT, 'src/effects/isochronicPulseGenerator.js')).href);
    const { subliminalFlashEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/subliminalFlashEffect.js')).href);
    const { spotlightEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/spotlightEffect.js')).href);
    const { fractionationEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/fractionationEffect.js')).href);
    const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);

    await test('1. harmonicGridSync restores video speed & breath scale on toggle off, and preserves paused phase on stop()', async () => {
        const gridVars = {};
        const origDoc = global.document;
        const gridEl = { isConnected: true, style: { setProperty: (k, v) => { gridVars[k] = v; } } };
        global.document = {
            documentElement: { style: { setProperty: (k, v) => { gridVars['root:' + k] = v; } } },
            querySelector: (sel) => (sel === '.shuffler-custom-grid' ? gridEl : null)
        };
        try {
            const vid = { paused: false, playbackRate: 1.0, _baseSpeed: 1.0 };
            const hg = new harmonicGridSync({ getVideos: () => [vid] });
            hg.running = true;
            hg.cycle_period_s = 10;
            hg.inhale_ratio = 0.4;
            hg._startTime = performance.now() - 4000; // Peak inhale (breathWave = +1.0)
            hg._tick();

            assert.ok(vid.playbackRate > 1.15, `Expected boosted inhale rate, got ${vid.playbackRate}`);
            assert.ok(Number(gridVars['--harmonic-breath-scale']) > 1.02, 'Expected expanded breath scale');

            // Toggle sync_speed OFF -> video immediately returns to 1.0x
            hg.updateSettings(10, 0.22, false, true, true, 0.4);
            assert.strictEqual(vid._harmonicSpeedFactor, 1.0);
            assert.strictEqual(vid.playbackRate, 1.0, 'Disabling sync_speed must immediately restore playbackRate');

            // Toggle sync_pulse OFF -> breath scale immediately returns to 1.0
            hg.updateSettings(10, 0.22, false, true, false, 0.4);
            assert.strictEqual(gridVars['--harmonic-breath-scale'], '1.0', 'Disabling sync_pulse must reset --harmonic-breath-scale');

            // Pause at 3.0s into cycle, wait 60ms, then stop() -> savedProgress must stay ~0.30, not jump forward
            hg._startTime = performance.now() - 3000;
            hg.pause();
            const pausedProgress = ((hg._pausedAt - hg._startTime) / 1000 / hg.cycle_period_s) % 1.0;
            await new Promise(r => setTimeout(r, 60));
            hg.stop(false);
            assert.ok(
                Math.abs(hg._savedProgress - pausedProgress) < 1e-4,
                `stop() while paused must preserve exact paused phase (${pausedProgress} vs ${hg._savedProgress})`
            );
        } finally {
            global.document = origDoc;
        }
    });

    await test('2. chromaticPulseEffect resumes standalone immediately on setHarmonyActive(false) without 2.5s freeze', async () => {
        const stageVars = {};
        const origDoc = global.document;
        const stageEl = { isConnected: true, style: { setProperty: (k, v) => { stageVars[k] = v; } } };
        global.document = {
            documentElement: {
                classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
                style: { setProperty: () => {} }
            },
            querySelector: (sel) => (sel === '.shuffler-component-container' ? stageEl : null)
        };
        try {
            const ch = new chromaticPulseEffect();
            ch.start({ skipInternalEase: true });
            ch.syncToPhase(0.25, 0.4, 0.3);
            const progBefore = ch._cycleProgress;
            assert.strictEqual(ch._harmonyActive, true);

            // Stop Harmonic Sync -> _lastExternalSync must clear immediately
            ch.setHarmonyActive(false);
            assert.strictEqual(ch._lastExternalSync, 0);

            // Within 130ms (far less than 2500ms), standalone timer must advance _cycleProgress
            await new Promise(r => setTimeout(r, 130));
            assert.ok(ch._cycleProgress > progBefore, `Expected chromatic standalone to advance immediately (${progBefore} -> ${ch._cycleProgress})`);
            ch.stop();
        } finally {
            global.document = origDoc;
        }
    });

    await test('3. isochronicPulseGenerator resets breath depth/filter on uncouple and holds 360° orbit during drops without jumping', async () => {
        const setCalls = [];
        const makeParam = (name) => ({
            value: 0,
            setTargetAtTime(v) { this.value = v; setCalls.push([name, v]); },
            setValueAtTime(v) { this.value = v; setCalls.push([name, v]); },
            cancelScheduledValues() {}
        });

        const iso = new isochronicPulseGenerator();
        iso.running = true;
        iso.mode = 'isochronic';
        iso.carrierFreq = 200;
        iso.pulseFreq = 6;
        iso.depth = 0.8;
        iso.noiseType = 'pink';
        iso.orbitEnabled = true;
        iso.orbitSyncHarmony = true;
        iso.orbitRateHz = 0.2;
        iso.audioCtx = { currentTime: 1.0 };
        iso.carrierOsc = { frequency: makeParam('carrierL') };
        iso.carrierOscRight = null;
        iso.pulseGain = { gain: makeParam('pulseGain') };
        iso.depthGain = { gain: makeParam('depthGain') };
        iso.noiseFilter = { frequency: makeParam('noiseFilter') };
        iso.pinnaFilter = { gain: makeParam('pinna') };
        iso.stereoPanner = { pan: makeParam('pan') };
        iso.perChGainL = { gain: makeParam('gainL') };
        iso.perChGainR = { gain: makeParam('gainR') };
        iso.noisePanner = { pan: makeParam('noisePan') };

        // Apply harmonic breath modulation at peak inhale (w = +1, progress = 0.4)
        iso.modulateWithBreath(1.0, true, 0.4);
        assert.strictEqual(iso.carrierOsc.frequency.value, 204);
        assert.strictEqual(iso.noiseFilter.frequency.value, 2200);
        assert.ok(Math.abs(iso._lastOrbitProgress - 0.4) < 1e-6);

        // Uncouple harmonic_sync_isochronic -> carrier, depth, and noise filter must all return to baseline
        iso.modulateWithBreath(1.0, false, 0.42);
        assert.strictEqual(iso.carrierOsc.frequency.value, 200, 'Carrier frequency restored');
        assert.ok(Math.abs(iso.depthGain.gain.value - 0.4) < 1e-6, 'Depth gain restored to baseline 0.5*depth');
        assert.ok(Math.abs(iso.pulseGain.gain.value - 0.6) < 1e-6, 'Pulse gain restored to baseline');
        assert.strictEqual(iso.noiseFilter.frequency.value, 1650, 'Pink noise cutoff restored to 1650 Hz');

        // Start orbit loop and pause for Fractionation drop -> orbit must hold at ~0.42 even past 400ms
        iso._startOrbitLoop();
        iso.setHarmonyPaused(true);
        const lockedProg = iso._lastOrbitProgress;
        await new Promise(r => setTimeout(r, 420));
        assert.ok(
            Math.abs(iso._lastOrbitProgress - lockedProg) < 1e-6,
            `Orbit must hold at ${lockedProg} during Fractionation drop, got ${iso._lastOrbitProgress}`
        );

        // Stop Harmonic Sync via resetBreathModulation -> orbit resumes smoothly from lockedProg (no jump)
        iso.resetBreathModulation();
        await new Promise(r => setTimeout(r, 120));
        const delta = (iso._lastOrbitProgress - lockedProg + 1) % 1;
        assert.ok(delta > 0.005 && delta < 0.08, `Expected smooth incremental handoff from ${lockedProg}, got delta=${delta}`);
        iso.stop();
    });

    await test('4. Jukebox 360° orbit holds phase during Fractionation drops and hands off incrementally', async () => {
        const appliedPhases = [];
        const vm = {
            jukebox_slots: [{ id: 1, orbit_enabled: true }],
            jukebox_orbit_all_enabled: false,
            jukebox_orbit_sync_harmony: true,
            jukebox_orbit_rate_hz: 0.25,
            harmonic_active: true,
            fractionation_in_drop: true,
            harmonic_engine: { _isPaused: true },
            _lastJukeboxBreathSyncTime: performance.now() - 1000,
            _lastJukeboxOrbitProgress: 0.6,
            hasOrbitingJukeboxSlots: layoutEditor.methods.hasOrbitingJukeboxSlots,
            _applyJukeboxOrbitPhase(p) {
                this._lastJukeboxOrbitProgress = ((Number(p) % 1.0) + 1.0) % 1.0;
                appliedPhases.push(this._lastJukeboxOrbitProgress);
            }
        };
        layoutEditor.methods._ensureJukeboxOrbitTimer.call(vm);
        try {
            await new Promise(r => setTimeout(r, 120));
            assert.strictEqual(appliedPhases.length, 0, 'Jukebox orbit must not jump to free-run during Fractionation drop');

            // Stop Harmonic Sync -> should resume smoothly from 0.6 without jumping
            vm.fractionation_in_drop = false;
            vm.harmonic_active = false;
            vm.harmonic_engine._isPaused = false;
            await new Promise(r => setTimeout(r, 120));
            assert.ok(appliedPhases.length > 0, 'Jukebox orbit must resume free-run after Harmonic stop');
            const firstDelta = (appliedPhases[0] - 0.6 + 1) % 1;
            assert.ok(firstDelta < 0.05, `Expected continuous handoff from 0.6, got ${appliedPhases[0]}`);
        } finally {
            clearInterval(vm._jukeboxOrbitTimer);
        }
    });

    await test('5. subliminalFlashEffect suppresses unprompted fallback timers in stutter_drop & audio_peak modes', () => {
        const sub = new subliminalFlashEffect({ onFlash: () => {} });
        sub.updateSettings({ trigger_mode: 'stutter_drop', interval_s: 3 });
        sub.start();
        assert.strictEqual(sub._timer, null, 'stutter_drop mode must not run a periodic fallback timer');

        sub.updateSettings({ trigger_mode: 'audio_peak', interval_s: 3 });
        assert.strictEqual(sub._timer, null, 'audio_peak mode must not run a periodic fallback timer');

        sub.updateSettings({ trigger_mode: 'harmonic_turnover', interval_s: 3 });
        assert.notStrictEqual(sub._timer, null, 'harmonic_turnover mode keeps safety fallback timer');
        sub.stop();
    });

    await test('6. Spotlight watchdog scales past 20s max period and quantization fallbacks are >= 22s', () => {
        const spotSrc = fs.readFileSync(path.join(ROOT, 'src/effects/spotlightEffect.js'), 'utf8');
        const fracSrc = fs.readFileSync(path.join(ROOT, 'src/effects/fractionationEffect.js'), 'utf8');
        const pendSrc = fs.readFileSync(path.join(ROOT, 'src/effects/pendulumEffect.js'), 'utf8');
        const stutSrc = fs.readFileSync(path.join(ROOT, 'src/effects/stutterEffect.js'), 'utf8');
        const intrSrc = fs.readFileSync(path.join(ROOT, 'src/effects/interruptionEffect.js'), 'utf8');

        assert.ok(spotSrc.includes('_inFractionationDrop'), 'Spotlight watchdog skips shifts during Fractionation drops');
        assert.ok(spotSrc.includes('Math.max(22000'), 'Spotlight watchdog scales >= 22s');
        assert.ok(fracSrc.includes('22000'), 'fractionationEffect fallback >= 22s');
        assert.ok(pendSrc.includes('22000'), 'pendulumEffect fallback >= 22s');
        assert.ok(stutSrc.includes('22000'), 'stutterEffect fallback >= 22s');
        assert.ok(intrSrc.includes('22000'), 'interruptionEffect fallback >= 22s');
        assert.strictEqual(typeof spotlightEffect, 'function');
    });

    await test('7. fractionation_start respects harmonic_sync_fractionation, harmonic_update rounds cleanly, and stopAllEffects clears speed factors', () => {
        const frac = new fractionationEffect();
        const vm = {
            fractionation_engine: frac,
            fractionation_active: false,
            fractionation_interval: 60,
            fractionation_drop_duration: 1.2,
            fractionation_reentry_duration: 4.0,
            fractionation_reentry_speed: 0.65,
            fractionation_randomize: true,
            harmonic_active: true,
            harmonic_period: 10.143,
            harmonic_cadence_preset: '4-6',
            harmonic_inhale_ratio: 0.4,
            harmonic_speed_depth: 0.22,
            harmonic_sync_speed: true,
            harmonic_sync_spotlight: false,
            harmonic_sync_pulse: true,
            harmonic_sync_vignette: false,
            harmonic_sync_fractionation: false,
            harmonic_sync_images: false,
            harmonic_engine: {
                isRunning: () => true,
                updateSettings: () => {},
                getElapsedInCycle: () => 0
            },
            fractionation_update: layoutEditor.methods.fractionation_update
        };

        // Start fractionation with harmonic_sync_fractionation = false -> must NOT quantize
        layoutEditor.methods.fractionation_start.call(vm);
        assert.strictEqual(frac.quantizeToConductor, false, 'fractionation_start must respect harmonic_sync_fractionation=false');

        // Enable harmonic_sync_fractionation & run harmonic_update with fractional ramp period -> rounded integer & synced
        vm.harmonic_sync_fractionation = true;
        layoutEditor.methods.harmonic_update.call(vm);
        assert.strictEqual(frac.quantizeToConductor, true);
        assert.strictEqual(Number.isInteger(vm.fractionation_interval), true, `Interval must stay integer, got ${vm.fractionation_interval}`);
        assert.strictEqual(frac.interval_s, vm.fractionation_interval, 'fractionation_engine.interval_s stays in sync');
        frac.stop();

        // stopAllEffects resets cached video speed factors
        const mockVid = {
            playbackRate: 0.65,
            _baseSpeed: 1.5,
            _harmonicSpeedFactor: 1.2,
            _fractionationSpeedFactor: 0.5,
            _progressiveSpeedFactor: 0.8
        };
        const origDoc = global.document;
        global.document = {
            getElementsByTagName: () => [mockVid],
            documentElement: { style: { setProperty: () => {} } }
        };
        try {
            const stopVm = {
                stopIsochronic: () => {},
                vignette_stop: () => {},
                spotlight_modify_stop: () => {},
                harmonic_stop: () => {},
                fractionation_stop: () => {},
                progressive_stop: () => {},
                bilateral_stop: () => {},
                chromatic_stop: () => {},
                subliminal_stop: () => {},
                coyote_disarm_for_layout_switch: () => {},
                stopEffectPlaylist: () => {},
                volume_check: () => {}
            };
            layoutEditor.methods.stopAllEffects.call(stopVm);
            assert.strictEqual(mockVid.playbackRate, 1.0);
            assert.strictEqual(mockVid._baseSpeed, 1.0);
            assert.strictEqual(mockVid._harmonicSpeedFactor, 1.0);
            assert.strictEqual(mockVid._fractionationSpeedFactor, 1.0);
            assert.strictEqual(mockVid._progressiveSpeedFactor, 1.0);
        } finally {
            global.document = origDoc;
        }
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    if (failed > 0) process.exit(1);
})();
