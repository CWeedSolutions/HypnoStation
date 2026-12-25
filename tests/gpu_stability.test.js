/**
 * GPU Stability, Dolby Vision HDR Protection & Rendering Performance Verification Suite
 *
 * Verifies:
 *  1. Electron main.js GPU stability flags (removes --enable-experimental-web-platform-features,
 *     locks Windows DXGI swap chain to sRGB, disables DirectComposition MPO video overlays,
 *     enforces single-instance lock, handles child-process-gone GPU crashes & render-process-gone)
 *  2. Demand-driven backpressure in main.js createCancelSafeFileStream (no unbounded RAM reads)
 *  3. Photo-only cells allocate ZERO video decoders (getBufferSrc returns '', setCellMediaType
 *     releases both A/B buffers, video template guards autoplay & preload)
 *  4. Concurrent hardware decoder pre-staging cap & GPU error-storm circuit breaker in layout_editor.js
 *  5. Off-screen bounded-concurrency async image pre-decoding with stale-token cancellation
 *  6. CSS GPU compositing hygiene (scoped will-change, disabled backdrop-filter on hidden panels/HUD,
 *     GPU-composited translate3d for bilateral ocular orb, paint containment on fullscreen overlays)
 *  7. Effect engine GPU optimizations (rAF + translate3d CSS vars in bilateralOcularEffect,
 *     scoped CSS vars in harmonicGridSync & chromaticPulseEffect, gradient caching in breathingVignetteEffect,
 *     bounded scale3d zoom in zoomEffect)
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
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
    console.log('\n=== GPU Stability, Dolby Vision HDR & Rendering Performance Tests ===\n');

    await test('1. main.js & preload.cjs harden Windows HDR/Dolby Vision flags and GPU crash recovery', () => {
        const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
        const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.cjs'), 'utf8');

        assert.strictEqual(
            mainSrc.includes("appendSwitch('enable-experimental-web-platform-features')"),
            false,
            'main.js must not pass blanket --enable-experimental-web-platform-features'
        );
        assert.ok(mainSrc.includes("appendSwitch('enable-web-bluetooth')"), 'WebBluetooth switch remains enabled');
        assert.ok(mainSrc.includes("appendSwitch('force-color-profile', 'srgb')"), 'Windows sRGB swap-chain lock prevents Dolby Vision HDR resets');
        assert.ok(mainSrc.includes("appendSwitch('disable-direct-composition-video-overlays')"), 'DirectComposition MPO video overlays disabled on Windows');
        assert.ok(mainSrc.includes('DirectCompositionVideoOverlays'), 'DirectCompositionVideoOverlays feature disabled');
        assert.ok(mainSrc.includes("app.on('child-process-gone'"), 'main.js handles GPU process crashes via child-process-gone');
        assert.ok(mainSrc.includes("render-process-gone"), 'main.js handles renderer crashes');
        assert.ok(mainSrc.includes('requestSingleInstanceLock'), 'main.js guards against duplicate colliding Electron instances');
        assert.ok(mainSrc.includes("headers['Cache-Control'] = 'private, max-age=1800'"), 'media:// caches static images');
        assert.ok(preloadSrc.includes("onGpuStatus:"), 'preload.cjs exposes onGpuStatus listener');
    });

    await test('2. createCancelSafeFileStream enforces pull-based backpressure and cleans up on cancel', async () => {
        const { createCancelSafeFileStream, getActiveMediaStreamCount } = await import(
            pathToFileURL(path.join(ROOT, 'src/services/MediaStreamHelper.js')).href
        );
        assert.strictEqual(typeof createCancelSafeFileStream, 'function', 'createCancelSafeFileStream must be exported');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hypno-gpu-stream-'));
        const tmpFile = path.join(tmpDir, 'sample.bin');
        // 1.2 MB test payload (multiple 256 KB chunks)
        const payload = Buffer.alloc(1200 * 1024, 0x5a);
        fs.writeFileSync(tmpFile, payload);

        try {
            // Read full stream and verify byte integrity
            const streamFull = createCancelSafeFileStream(tmpFile);
            const readerFull = streamFull.getReader();
            let totalBytes = 0;
            while (true) {
                const { done, value } = await readerFull.read();
                if (done) break;
                totalBytes += value.byteLength;
            }
            assert.strictEqual(totalBytes, payload.length, 'Stream must deliver exact file size');

            // Read 1 chunk and cancel cleanly without leaking active stream handles
            const streamCancel = createCancelSafeFileStream(tmpFile);
            const readerCancel = streamCancel.getReader();
            const first = await readerCancel.read();
            assert.strictEqual(first.done, false);
            assert.ok(first.value.byteLength > 0);
            await readerCancel.cancel('test-cancel');
            assert.strictEqual(getActiveMediaStreamCount(), 0, 'Cancelled stream must be removed from activeMediaStreams');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    await test('3. Photo-only cells allocate zero video decoders and release A/B buffers on mode switch', async () => {
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const editorSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');

        assert.ok(editorSrc.includes(':autoplay="isCellVideoActive(index) || undefined"'), 'Video buffer A gates autoplay on active video cells');
        assert.ok(editorSrc.includes('preload="none"'), 'Video buffer B uses preload="none" until needed');

        // Verify getBufferSrc returns '' for photo-only cells unless video-interrupted
        const mockVm = {
            selection_media_type: ['picture', 'video', 'picture'],
            layout_cells: [{ media_type: 'picture' }, { media_type: 'video' }, { media_type: 'picture' }],
            selections: ['files/clips/a.mp4', 'files/clips/b.mp4', 'files/clips/c.mp4'],
            cell_active_buffer: { 0: 'a', 1: 'a', 2: 'a' },
            cell_secondary_selections: {},
            interruption_effects: {
                2: {
                    isInterrupted: () => true,
                    getActiveInterruptionMode: () => 'video'
                }
            },
            getCellMediaType: layoutEditor.methods.getCellMediaType,
            _isCellVideoAllowed: layoutEditor.methods._isCellVideoAllowed,
            getActiveBuffer: layoutEditor.methods.getActiveBuffer,
            getVideoUrl: (v) => (v ? `media://local/${v}` : '')
        };

        assert.strictEqual(layoutEditor.methods.getBufferSrc.call(mockVm, 0, 'a'), '', 'Photo cell must NOT bind a video src');
        assert.strictEqual(layoutEditor.methods.getBufferSrc.call(mockVm, 1, 'a'), 'media://local/files/clips/b.mp4', 'Video cell binds its video src');
        assert.strictEqual(layoutEditor.methods.getBufferSrc.call(mockVm, 2, 'a'), 'media://local/files/clips/c.mp4', 'Video-interrupted photo cell binds video src temporarily');

        // Verify _releaseCellVideoBuffers unloads both A and B buffers
        const actions = [];
        const makeMockVid = (id) => ({
            id,
            muted: false,
            style: { visibility: 'visible' },
            hasAttribute: (k) => k === 'src',
            pause: () => actions.push(`${id}:pause`),
            removeAttribute: (k) => actions.push(`${id}:remove:${k}`),
            load: () => actions.push(`${id}:load`)
        });
        const vA = makeMockVid('cell_video_0_a');
        const vB = makeMockVid('cell_video_0_b');
        const origDoc = global.document;
        global.document = {
            getElementById: (id) => (id === 'cell_video_0_a' ? vA : (id === 'cell_video_0_b' ? vB : null))
        };
        try {
            const relVm = {
                _releaseVideoElement: layoutEditor.methods._releaseVideoElement,
                cell_secondary_selections: { 0: 'next.mp4' }
            };
            layoutEditor.methods._releaseCellVideoBuffers.call(relVm, 0);
            assert.ok(actions.includes('cell_video_0_a:remove:src'), 'Buffer A src removed');
            assert.ok(actions.includes('cell_video_0_a:load'), 'Buffer A load() called to free decoder');
            assert.ok(actions.includes('cell_video_0_b:remove:src'), 'Buffer B src removed');
            assert.ok(actions.includes('cell_video_0_b:load'), 'Buffer B load() called to free decoder');
            assert.strictEqual(relVm.cell_secondary_selections[0], '');
        } finally {
            global.document = origDoc;
        }
    });

    await test('4. Pre-staging caps concurrent hardware decoders & onVideoError trips circuit breaker on error storms', async () => {
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);

        // Pre-staging must be skipped when > 6 active video cells
        let loadCalled = false;
        const origDoc = global.document;
        global.document = {
            getElementById: () => ({
                muted: false,
                volume: 1,
                preload: 'none',
                getAttribute: () => '',
                load: () => { loadCalled = true; }
            })
        };
        try {
            const heavyVm = {
                _isCellVideoAllowed: () => true,
                _gpuRecoveryInProgress: false,
                _countActiveVideoCells: () => 8,
                _countActiveStagingBuffers: () => 0,
                getActiveBuffer: () => 'a',
                getVideoUrl: (v) => v
            };
            layoutEditor.methods._prestageVideoIntoInactiveBuffer.call(heavyVm, 0, 'clip.mp4');
            assert.strictEqual(loadCalled, false, 'Pre-staging must skip when >6 active video cells to avoid NVDEC exhaustion');
        } finally {
            global.document = origDoc;
        }

        // onVideoError circuit breaker trips GPU decoder recovery on 3 errors within 3s
        let recoveryReason = null;
        const stormVm = {
            _gpuRecoveryInProgress: false,
            _recentVideoErrorTimestamps: [],
            selections: ['a.mp4', 'b.mp4', 'c.mp4'],
            _isCellVideoAllowed: () => true,
            getVideoElement: () => ({ readyState: 0, videoWidth: 0, ended: false, currentTime: 0 }),
            getVideoUrl: (v) => `media://local/${v}`,
            _scheduleStaggeredCellSwap: async () => {},
            _triggerGpuDecoderRecovery: (reason) => { recoveryReason = reason; }
        };
        await layoutEditor.methods.onVideoError.call(stormVm, 0, null);
        await layoutEditor.methods.onVideoError.call(stormVm, 1, null);
        assert.strictEqual(recoveryReason, null, '2 errors should not yet trip circuit breaker');
        await layoutEditor.methods.onVideoError.call(stormVm, 2, null);
        assert.strictEqual(recoveryReason, 'multi_cell_error_storm', '3rd rapid error must trip GPU decoder recovery');
    });

    await test('5. Bounded-concurrency async photo pre-decode discards stale loads', async () => {
        const { default: layoutEditor } = await import(pathToFileURL(path.join(ROOT, 'src/modules/layout_editor.js')).href);
        const origImage = global.Image;
        const decodeResolvers = [];
        global.Image = class MockImage {
            constructor() {
                this.decoding = '';
                this.src = '';
            }
            decode() {
                return new Promise((resolve) => {
                    decodeResolvers.push({ src: this.src, resolve });
                });
            }
        };
        try {
            const applied = [];
            const vm = {
                _cellPhotoLoadTokens: { 0: 1, 1: 1, 2: 1, 3: 1 },
                _photoDecodeQueue: [],
                _activePhotoDecodes: 0,
                _enqueuePhotoDecode: layoutEditor.methods._enqueuePhotoDecode,
                _drainPhotoDecodeQueue: layoutEditor.methods._drainPhotoDecodeQueue
            };
            // Enqueue 4 cells simultaneously -> max 3 should start decoding immediately
            for (let i = 0; i < 4; i++) {
                vm._enqueuePhotoDecode(i, `img_${i}.jpg`, 1, () => applied.push(`cell_${i}_v1`));
            }
            assert.strictEqual(decodeResolvers.length, 3, 'At most 3 concurrent image decodes should run at once');

            // Invalidate cell 0 token before its decode resolves
            vm._cellPhotoLoadTokens[0] = 2;
            decodeResolvers[0].resolve();
            await new Promise(r => setImmediate(r));
            assert.strictEqual(applied.includes('cell_0_v1'), false, 'Stale photo decode must not overwrite newer cell photo');
            assert.strictEqual(decodeResolvers.length, 4, 'Queued 4th cell decode should start after slot frees');
        } finally {
            global.Image = origImage;
        }
    });

    await test('6. CSS GPU hygiene: scoped will-change, no hidden backdrop-filter, translate3d bilateral orb', () => {
        const shufflerCss = fs.readFileSync(path.join(ROOT, 'src/styles/shuffler.css'), 'utf8');
        const appCss = fs.readFileSync(path.join(ROOT, 'src/styles/app.css'), 'utf8');
        const toolbarCss = fs.readFileSync(path.join(ROOT, 'src/styles/toolbar.css'), 'utf8');

        // Unconditional will-change on idle cell containers/video buffers removed
        assert.strictEqual(shufflerCss.includes('will-change: filter, transform;'), false, 'Idle .vid_container must not unconditionally promote filter+transform');
        const videoBufBlock = shufflerCss.match(/\.cell-video-buffer\s*\{[^}]*\}/);
        assert.ok(videoBufBlock && !videoBufBlock[0].includes('will-change'), 'Idle .cell-video-buffer must not unconditionally promote opacity');

        // Hidden menus & auto-hidden HUD disable backdrop-filter
        assert.ok(shufflerCss.includes('.context-menu {') && shufflerCss.includes('visibility: hidden;'), 'Hidden menus set visibility: hidden');
        assert.ok(shufflerCss.includes('.active-engines-dock.auto-hidden') && shufflerCss.includes('backdrop-filter: none;'), 'Auto-hidden dock disables backdrop-filter');
        assert.ok(toolbarCss.includes('.unified-floating-stage-controls.auto-hidden') && toolbarCss.includes('backdrop-filter: none !important;'), 'Auto-hidden floating HUD disables backdrop-filter');
        assert.ok(toolbarCss.includes('.floating-window-chrome-corner.auto-hidden') && toolbarCss.includes('backdrop-filter: none;'), 'Auto-hidden chrome corner disables backdrop-filter');

        // Bilateral orb uses GPU-composited translate3d, not layout-thrashing will-change: left, top
        assert.strictEqual(appCss.includes('will-change: left, top, opacity;'), false, 'Bilateral orb must not animate layout left/top');
        assert.ok(appCss.includes('translate3d(var(--bilateral-x-vw, 50vw), var(--bilateral-y-vh, 50vh), 0)'), 'Bilateral orb uses GPU translate3d');
        assert.ok(appCss.includes('contain: layout style paint;'), 'Fullscreen effect overlays use CSS paint/layout containment');
    });

    await test('7. Visual effect engines optimize DOM/GPU writes (zoomEffect clamp, scoped vars, rAF bilateral)', async () => {
        const { bilateralOcularEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/bilateralOcularEffect.js')).href);
        const { chromaticPulseEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/chromaticPulseEffect.js')).href);
        const { harmonicGridSync } = await import(pathToFileURL(path.join(ROOT, 'src/effects/harmonicGridSync.js')).href);
        const { breathingVignetteEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/breathingVignetteEffect.js')).href);
        const { zoomEffect } = await import(pathToFileURL(path.join(ROOT, 'src/effects/zoomEffect.js')).href);

        // Bilateral writes --bilateral-x-vw / --bilateral-y-vh
        const bilateralVars = {};
        const origDoc = global.document;
        global.document = {
            getElementById: () => ({
                isConnected: true,
                style: {
                    opacity: '',
                    setProperty: (k, v) => { bilateralVars[k] = v; }
                }
            })
        };
        try {
            const bi = new bilateralOcularEffect();
            bi.running = true;
            bi._tick();
            assert.ok(String(bilateralVars['--bilateral-x-vw'] || '').endsWith('vw'), 'Bilateral sets --bilateral-x-vw for translate3d');
            assert.ok(String(bilateralVars['--bilateral-y-vh'] || '').endsWith('vh'), 'Bilateral sets --bilateral-y-vh for translate3d');
            bi.stop();
        } finally {
            global.document = origDoc;
        }

        // Chromatic & Harmonic scope CSS vars to stage container rather than <html> when present
        const stageVars = {};
        const rootVars = {};
        const stageEl = { isConnected: true, style: { setProperty: (k, v) => { stageVars[k] = v; } } };
        global.document = {
            documentElement: {
                classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
                style: { setProperty: (k, v) => { rootVars[k] = v; } }
            },
            querySelector: (sel) => (sel === '.shuffler-component-container' || sel === '.shuffler-custom-grid' ? stageEl : null)
        };
        try {
            const ch = new chromaticPulseEffect();
            ch.running = true;
            ch.applyBreathWave(0.5);
            assert.ok(stageVars['--chromatic-hue'], 'Chromatic writes CSS vars to scoped stage container');
            assert.strictEqual(rootVars['--chromatic-hue'], undefined, 'Chromatic avoids dirtying root <html> CSS vars when stage exists');
            ch.stop();

            const hg = new harmonicGridSync();
            hg.running = true;
            hg._startTime = performance.now() - 1000;
            hg._tick();
            assert.ok(stageVars['--harmonic-breath-scale'], 'Harmonic writes breath scale to .shuffler-custom-grid');
            hg.stop();
        } finally {
            global.document = origDoc;
        }

        // Breathing vignette caches identical gradient strings instead of re-rasterizing on every audio tick
        let bgWriteCount = 0;
        let currentBg = '';
        global.document = {
            documentElement: { style: { setProperty: () => {} } },
            getElementById: (id) => (id === 'breathing_vignette_overlay' ? {
                isConnected: true,
                style: {
                    setProperty: () => {},
                    get background() { return currentBg; },
                    set background(v) { bgWriteCount++; currentBg = v; }
                }
            } : null)
        };
        try {
            const vig = new breathingVignetteEffect();
            vig._applyVisuals();
            vig._applyVisuals();
            assert.strictEqual(bgWriteCount, 1, 'breathingVignetteEffect skips redundant identical radial-gradient writes');
            vig.stop();
        } finally {
            global.document = origDoc;
        }

        // zoomEffect uses scale3d and clamps max scale
        const zoomSrc = fs.readFileSync(path.join(ROOT, 'src/effects/zoomEffect.js'), 'utf8');
        assert.ok(zoomSrc.includes('MAX_ZOOM_SCALE'), 'zoomEffect clamps maximum scale to protect GPU tile memory');
        assert.ok(zoomSrc.includes('scale3d('), 'zoomEffect uses GPU scale3d transform');
        assert.strictEqual(typeof zoomEffect, 'function');
    });

    console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
    if (failed > 0) process.exit(1);
})();
