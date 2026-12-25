/**
 * smart_loop_fullscreen.test.js
 * Automated verification for Smart Loop & Fullscreen:
 *   1. SQLite MediaRepository: layout_interaction_events CRUD, tag JSON parsing, sinceMs/limit, clear
 *   2. Context & geometry helpers (computeCellRegion, getSessionPhase, getDurationBucket, getStimBand)
 *   3. Cold-start prior scoring & smooth blending with learned signals
 *   4. Learning WHERE (slot/region), WHEN (phase/context), WHICH (clip/tags), & HOW LONG (dwell + loop counts)
 *   5. Negative feedback (smart_fs_cancel / smart_loop_cancel) & re-entry dwell nudge (smart_fs_reenter)
 *   6. Autonomy guardrails: observe-only never triggers, active honors toggles, cooldowns & maxSmartLoops
 *   7. Cross-app wiring checks (main.js, preload.cjs, DataService.js, layout_editor.js) + live onVideoEnded smart loop
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err && err.stack ? err.stack : err}`);
    }
}

(async () => {
    console.log('\n=== Smart Loop & Fullscreen Tests ===\n');

    const { MediaRepository } = await import(pathToFileURL(path.join(ROOT, 'src/database/MediaRepository.js')).href);
    const {
        SmartLoopFullscreenEngine,
        computeCellRegion,
        getSessionPhase,
        getDurationBucket,
        getStimBand,
        buildSubsetStats
    } = await import(pathToFileURL(path.join(ROOT, 'src/services/SmartLoopFullscreenEngine.js')).href);

    await test('1. SQLite MediaRepository layout_interaction_events CRUD & tag JSON parsing', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypno-slf-'));
        const dbPath = path.join(tmpDir, 'test.db');
        const schemaPath = path.join(ROOT, 'src/database/schema.sql');
        const repo = new MediaRepository(dbPath, schemaPath);
        try {
            const count = repo.recordLayoutInteractionBatch([
                {
                    tsMs: 1000,
                    eventType: 'manual_loop_on',
                    layoutId: 'lay_1',
                    cellIndex: 0,
                    cellRegion: 'center_hero',
                    videoPath: 'files\\clips\\a.mp4',
                    tags: ['Ambient', 'Calm'],
                    durationSec: 18.5,
                    sessionElapsedSec: 600,
                    timeBucket: 'evening',
                    stimIntensity: 0.6,
                    climaxStage: 'off',
                    source: 'manual'
                },
                {
                    tsMs: 2000,
                    eventType: 'manual_fs_exit',
                    layoutId: 'lay_1',
                    cellIndex: 1,
                    cellRegion: 'edge_small',
                    videoPath: 'files/clips/b.mp4',
                    tags: ['fast'],
                    dwellSec: 38.4,
                    source: 'manual'
                }
            ]);
            assert.strictEqual(count, 2);

            const all = repo.getLayoutInteractions({ limit: 50 });
            assert.strictEqual(all.length, 2);
            assert.strictEqual(all[0].videoPath, 'files/clips/a.mp4');
            assert.deepStrictEqual(all[0].tags, ['ambient', 'calm']);
            assert.strictEqual(all[1].dwellSec, 38.4);

            const recentOnly = repo.getLayoutInteractions({ sinceMs: 1500 });
            assert.strictEqual(recentOnly.length, 1);
            assert.strictEqual(recentOnly[0].eventType, 'manual_fs_exit');

            assert.strictEqual(repo.clearLayoutInteractions(), true);
            assert.strictEqual(repo.getLayoutInteractions().length, 0);
        } finally {
            repo.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await test('2. Context & geometry helpers (computeCellRegion, phase, duration, stim band)', () => {
        const hero = computeCellRegion({ x: 0, y: 0, w: 100, h: 100 }, 0, 1);
        assert.strictEqual(hero.regionKey, 'center_hero');

        const corner = computeCellRegion({ x: 0, y: 0, w: 25, h: 25 }, 0, 4);
        assert.strictEqual(corner.zone, 'edge');
        assert.strictEqual(corner.size, 'small');

        assert.strictEqual(getSessionPhase(120), 'early');
        assert.strictEqual(getSessionPhase(400), 'mid');
        assert.strictEqual(getSessionPhase(1200), 'deep');
        assert.strictEqual(getSessionPhase(2400), 'late');

        assert.strictEqual(getDurationBucket(0), 'unknown');
        assert.strictEqual(getDurationBucket(12), 'short');
        assert.strictEqual(getDurationBucket(45), 'medium');
        assert.strictEqual(getDurationBucket(180), 'long');
        assert.strictEqual(getDurationBucket(600), 'extended');

        assert.strictEqual(getStimBand(-1), 'off');
        assert.strictEqual(getStimBand(0.2), 'low');
        assert.strictEqual(getStimBand(0.5), 'mid');
        assert.strictEqual(getStimBand(0.9), 'high');
    });

    await test('3. Cold-start prior scoring favors favorites, high relative views, and short loop clips', () => {
        const eng = new SmartLoopFullscreenEngine({ mode: 'active', sensitivity: 0.55 });
        const subset = buildSubsetStats(
            ['files/clips/fav.mp4', 'files/clips/plain.mp4', 'files/clips/long.mp4'],
            { 'files/clips/fav.mp4': 10, 'files/clips/plain.mp4': 0, 'files/clips/long.mp4': 1 }
        );

        const sFav = eng.scoreCandidate('loop', {
            videoPath: 'files/clips/fav.mp4',
            tags: ['favorited'],
            durationSec: 16,
            viewCount: 10
        }, subset);
        const sLong = eng.scoreCandidate('loop', {
            videoPath: 'files/clips/long.mp4',
            tags: [],
            durationSec: 360,
            viewCount: 1
        }, subset);

        assert.ok(sFav.score > sLong.score, `Expected fav short clip (${sFav.score}) > long clip (${sLong.score})`);
        assert.ok(sFav.reasons.includes('Favorite'));
        assert.strictEqual(sFav.priorWeight, 1);
    });

    await test('4. Learns WHERE, WHEN, WHICH, loop count, and fullscreen dwell duration from manual events', () => {
        const eng = new SmartLoopFullscreenEngine({
            mode: 'active',
            sensitivity: 0.55,
            maxSmartLoops: 5,
            fsMinDwellSec: 10,
            fsMaxDwellSec: 120
        });

        // Baseline cold-start dwell prior is ~25s
        assert.strictEqual(eng.predictFullscreenDwellSec({}).baseDwellSec, 25);

        // Simulate repeated manual loops (3x) and manual fullscreens (~48s) on #ambient clips in cell 0 during deep phase
        for (let i = 0; i < 6; i++) {
            const evBase = {
                layoutId: 'lay_a',
                cellIndex: 0,
                cellRegion: 'center_large',
                videoPath: 'files/clips/ambient_1.mp4',
                tags: ['ambient'],
                durationSec: 22,
                sessionElapsedSec: 1200,
                tsMs: 10000 + i * 1000
            };
            eng.ingestEvent({ ...evBase, eventType: 'manual_loop_on' });
            eng.ingestEvent({ ...evBase, eventType: 'manual_loop_off', loopCount: 3 });
            eng.ingestEvent({ ...evBase, eventType: 'manual_fs_enter' });
            eng.ingestEvent({ ...evBase, eventType: 'manual_fs_exit', dwellSec: 48 });
        }
        // Negative exposures on an unrelated clip in cell 1 during early phase
        for (let i = 0; i < 8; i++) {
            eng.ingestEvent({
                eventType: 'video_complete',
                layoutId: 'lay_a',
                cellIndex: 1,
                cellRegion: 'edge_small',
                videoPath: 'files/clips/boring.mp4',
                tags: ['other'],
                durationSec: 40,
                sessionElapsedSec: 60
            });
        }

        const unseenAmbient = eng.scoreCandidate('loop', {
            layoutId: 'lay_a',
            cellIndex: 0,
            cellRegion: 'center_large',
            videoPath: 'files/clips/ambient_new.mp4',
            tags: ['ambient'],
            durationSec: 20,
            sessionElapsedSec: 1100
        });
        const boringEarly = eng.scoreCandidate('loop', {
            layoutId: 'lay_a',
            cellIndex: 1,
            cellRegion: 'edge_small',
            videoPath: 'files/clips/boring.mp4',
            tags: ['other'],
            durationSec: 40,
            sessionElapsedSec: 60
        });

        assert.ok(unseenAmbient.score > boringEarly.score, `Expected unseen #ambient in deep/cell0 (${unseenAmbient.score}) > boring early (${boringEarly.score})`);
        assert.ok(unseenAmbient.priorWeight < 0.7, `priorWeight should decay as manual events accumulate (${unseenAmbient.priorWeight})`);
        assert.strictEqual(eng.predictLoopCount({ videoPath: 'files/clips/ambient_1.mp4', durationSec: 22 }), 3);

        const dwell = eng.predictFullscreenDwellSec({ videoPath: 'files/clips/ambient_1.mp4', tags: ['ambient'], sessionElapsedSec: 1200 });
        assert.ok(dwell.baseDwellSec > 32, `Expected learned dwell to move toward ~48s from 25s prior, got ${dwell.baseDwellSec}s`);
        assert.ok(dwell.baseDwellSec <= 120);
    });

    await test('5. Negative feedback penalizes score and smart_fs_reenter nudges dwell upward', () => {
        const eng = new SmartLoopFullscreenEngine({ mode: 'active', fsMinDwellSec: 10, fsMaxDwellSec: 120 });
        const cand = {
            layoutId: 'lay_1',
            cellIndex: 0,
            cellRegion: 'center_large',
            videoPath: 'files/clips/clip_x.mp4',
            tags: ['neon'],
            durationSec: 25,
            sessionElapsedSec: 300
        };
        const before = eng.scoreCandidate('fullscreen', cand).score;
        eng.ingestEvent({ ...cand, eventType: 'smart_fs_cancel', dwellSec: 5 });
        const afterCancel = eng.scoreCandidate('fullscreen', cand).score;
        assert.ok(afterCancel < before, `smart_fs_cancel must reduce score (${afterCancel} < ${before})`);

        const dwellBefore = eng.predictFullscreenDwellSec(cand).baseDwellSec;
        eng.ingestEvent({ ...cand, eventType: 'smart_fs_reenter' });
        const dwellAfter = eng.predictFullscreenDwellSec(cand).baseDwellSec;
        assert.ok(dwellAfter > dwellBefore, `smart_fs_reenter must nudge dwell upward (${dwellAfter} > ${dwellBefore})`);
    });

    await test('6. Guardrails: observe mode never triggers; active mode enforces cooldowns', () => {
        const eng = new SmartLoopFullscreenEngine({ mode: 'observe', sensitivity: 0.85, fsCooldownSec: 60, loopCooldownSec: 30 });
        const c0 = {
            layoutId: 'l1', cellIndex: 0, cellRegion: 'center_hero',
            videoPath: 'files/clips/fav.mp4', tags: ['favorited'], durationSec: 20, viewCount: 10
        };
        const c1 = {
            layoutId: 'l1', cellIndex: 1, cellRegion: 'edge_small',
            videoPath: 'files/clips/other.mp4', tags: [], durationSec: 20, viewCount: 0
        };

        assert.strictEqual(eng.decideSmartLoop(c0, null, 1000).shouldLoop, false);
        assert.strictEqual(eng.decideSmartFullscreen([c0, c1], null, 1000).shouldFullscreen, false);

        eng.configure({ mode: 'active' });
        const loopDec = eng.decideSmartLoop(c0, null, 1000);
        assert.strictEqual(loopDec.shouldLoop, true);
        eng.ingestEvent({ ...c0, eventType: 'smart_loop_trigger', tsMs: 1000 });
        assert.strictEqual(eng.decideSmartLoop(c0, null, 5000).shouldLoop, false, 'Loop cooldown must block immediate re-trigger');
        assert.strictEqual(eng.decideSmartLoop(c0, null, 35000).shouldLoop, true, 'Loop allowed after cooldown');

        const fsDec = eng.decideSmartFullscreen([c0, c1], null, 1000);
        assert.strictEqual(fsDec.shouldFullscreen, true);
        assert.strictEqual(fsDec.cellIndex, 0);
        eng.ingestEvent({ ...c0, eventType: 'smart_fs_trigger', tsMs: 1000 });
        assert.strictEqual(eng.decideSmartFullscreen([c0, c1], null, 10000).shouldFullscreen, false, 'FS cooldown must block immediate re-trigger');
        assert.strictEqual(eng.decideSmartFullscreen([c0, c1], null, 65000).shouldFullscreen, true, 'FS allowed after cooldown');
    });

    await test('7. Cross-app wiring & layout_editor.methods.onVideoEnded smart loop execution', async () => {
        const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
        const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8');
        const dsSrc = fs.readFileSync(path.join(ROOT, 'src/services/DataService.js'), 'utf8');
        const leSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');

        assert.ok(mainSrc.includes('smartDirector:recordBatch'));
        assert.ok(preloadSrc.includes('recordLayoutInteractions'));
        assert.ok(dsSrc.includes('recordLayoutInteractions'));
        assert.ok(leSrc.includes('SmartLoopFullscreenEngine'));
        assert.ok(leSrc.includes('id="smart_director_menu"'));
        assert.ok(leSrc.includes('smart_fs_active_info'));

        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        let restarts = 0;
        let randoms = 0;
        const fakeEng = new SmartLoopFullscreenEngine({ mode: 'active', sensitivity: 0.85, maxSmartLoops: 4 });
        const mockVm = {
            isChildWindow: false,
            selections: ['files/clips/fav_short.mp4'],
            layout_cells: [{ x: 0, y: 0, w: 100, h: 100 }],
            size: 1,
            files: ['files/clips/fav_short.mp4'],
            media_tags_map: { 'files/clips/fav_short.mp4': ['favorited'] },
            media_durations_map: { 'files/clips/fav_short.mp4': 14 },
            media_view_counts: { 'files/clips/fav_short.mp4': 5 },
            cell_loop: [false],
            smart_remaining_loops: {},
            smart_director_mode: 'active',
            smart_loop_enabled: true,
            _smartDirector: fakeEng,
            _smartEventQueue: [],
            _smartActiveLoopMeta: {},
            _smartSessionStartMs: Date.now() - 60000,
            getActiveBuffer: () => 'a',
            getVideoElement: () => ({ paused: false }),
            recordView: () => {},
            isCellAutoLoopEnabled: () => false,
            _restartCellVideoLoop: () => { restarts++; },
            random: () => { randoms++; },
            _buildSmartContext: layoutEditor.methods._buildSmartContext,
            _getLayoutVideoSubsetStats: layoutEditor.methods._getLayoutVideoSubsetStats,
            _recordSmartEvent: layoutEditor.methods._recordSmartEvent,
            _refreshSmartDirectorUi: layoutEditor.methods._refreshSmartDirectorUi,
            _flushSmartEventQueue: () => {}
        };

        layoutEditor.methods.onVideoEnded.call(mockVm, 0, { target: { paused: false } }, 'a');
        assert.strictEqual(restarts, 1, 'Smart Loop must restart video on end');
        assert.strictEqual(randoms, 0, 'Smart Loop must prevent advancing while looping');
        assert.strictEqual(mockVm.cell_loop[0], false, 'Smart Loop must NEVER mutate manual cell_loop');
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    process.exit(failed > 0 ? 1 : 0);
})();
