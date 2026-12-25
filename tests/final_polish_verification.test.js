/**
 * tests/final_polish_verification.test.js
 * Comprehensive verification suite for HypnoStation final public-release polish:
 *   1. Coyote 3.0 Parity (16 modes, presets, climax, dose, spatial, audio sync,
 *      telemetry, Feel Lab, 14D Neural iS, BLE/WS/watchdog/keep-awake)
 *   2. Logical Bug Regressions across main, database, services, modules & effects
 *   3. Multi-Platform & UI Invariants (BinaryResolver, macOS chrome, packaging,
 *      entitlements, PII-free icon assets, CSS @layer/--z-estop, dead scripts removed)
 *   4. Automated Anonymization Gate across active source, config, docs, firmware & tests
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    coyotePulseEffect,
    COYOTE_RECEPTOR_MODES,
    COYOTE_MODE_CATEGORIES,
    BUILT_IN_COYOTE_PRESETS,
    setSharedIsochronicPhaseProvider
} from '../src/effects/coyotePulseEffect.js';
import { COYOTE_FEEL_LAB_MATCHUPS } from '../src/services/FocStimLabPresets.js';
import {
    COYOTE_SENSATION_DIM,
    decodeCoyoteCoordinateToSlices,
    sanitizeCoyoteCoordinate
} from '../src/services/CoyoteSensationSpace.js';
import { CoyoteNeuralExplorer } from '../src/services/CoyoteNeuralExplorer.js';
import {
    ensureCrossPlatformPath,
    resolveBinary,
    getBinaryDir
} from '../src/services/BinaryResolver.js';
import { MediaRepository } from '../src/database/MediaRepository.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        console.log(`  PASS  ${name}`);
        passed++;
    } catch (err) {
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err && err.stack ? err.stack : err}`);
        failed++;
    }
}

console.log('\n=== HypnoStation Final Public-Release Polish Verification ===\n');

// ---------------------------------------------------------------------------
// 1. Coyote 3.0 Parity
// ---------------------------------------------------------------------------

await test('1.1 Coyote 3.0 has 16 mapped modes + COYOTE_MODE_CATEGORIES', () => {
    const newModes = [
        'theta_burst_spinal_windup',
        'arousal_gatekeeper_tease',
        'root_hold_tip_shimmer',
        'phantom_caress_saltation'
    ];
    assert.equal(COYOTE_RECEPTOR_MODES.length, 16, 'Expected 16 COYOTE_RECEPTOR_MODES');
    for (const id of newModes) {
        assert.ok(
            COYOTE_RECEPTOR_MODES.some((m) => m.id === id),
            `Missing parity mode: ${id}`
        );
    }
    assert.ok(Array.isArray(COYOTE_MODE_CATEGORIES) && COYOTE_MODE_CATEGORIES.length >= 3,
        'COYOTE_MODE_CATEGORIES must be a non-empty array');

    const eng = new coyotePulseEffect({ hardwareBackend: 'coyote_v3', userLimitA: 40 });
    for (const id of newModes) {
        eng.setReceptorMode(id, true);
        const sl = eng.synthesize100msSlices(120000);
        assert.equal(sl.freqHzA.length, 4);
        assert.equal(sl.intA.length, 4);
        for (let i = 0; i < 4; i++) {
            assert.ok(Number.isFinite(sl.freqHzA[i]) && sl.freqHzA[i] >= 1 && sl.freqHzA[i] <= 200);
            assert.ok(Number.isFinite(sl.intA[i]) && sl.intA[i] >= 0 && sl.intA[i] <= 100);
        }
    }
});

await test('1.2 BUILT_IN_COYOTE_PRESETS targetBackend tags & timed_sequential typo fixed', () => {
    assert.ok(Array.isArray(BUILT_IN_COYOTE_PRESETS) && BUILT_IN_COYOTE_PRESETS.length > 0);
    const validBackends = new Set(['coyote_v3', 'focstim_v4', 'both']);
    for (const preset of BUILT_IN_COYOTE_PRESETS) {
        assert.ok(
            validBackends.has(preset.targetBackend),
            `Preset ${preset.id} has invalid targetBackend: ${preset.targetBackend}`
        );
        const json = JSON.stringify(preset);
        assert.equal(json.includes('time_sequential'), false, `Preset ${preset.id} still has time_sequential typo`);
    }
    assert.ok(
        BUILT_IN_COYOTE_PRESETS.some((p) => p.settings?.pattern_switch_mode === 'timed_sequential' || p.pattern_switch_mode === 'timed_sequential'),
        'Expected at least one preset with timed_sequential'
    );
});

await test('1.3 Coyote Climax profiles, triggerClimaxSummitNow, Dose, Spatial, Audio Sync & Diagnostics', () => {
    const eng = new coyotePulseEffect({
        hardwareBackend: 'coyote_v3',
        userLimitA: 50,
        userLimitB: 40,
        baseTargetStrengthA: 25,
        baseTargetStrengthB: 20,
        climaxReservePct: 15,
        restEverySec: 120,
        restSec: 20
    });

    // Trigger Climax Summit Now [N]
    assert.equal(typeof eng.triggerClimaxSummitNow, 'function');
    eng.triggerClimaxSummitNow(200000);

    // Dose / Reserve / Creep / Breathers snapshot
    assert.equal(typeof eng.getSessionDoseSnapshot, 'function');
    const dose = eng.getSessionDoseSnapshot(200000);
    assert.ok(dose && typeof dose === 'object', 'getSessionDoseSnapshot must return an object');

    // 1D A↔B Spatial Modulator
    assert.equal(typeof eng.configureSpatialModulator, 'function');
    eng.configureSpatialModulator({
        source: 'lfo',
        shape: 'sine',
        rateHz: 0.4,
        depthPct: 60,
        dwellRatioAB: 0.5
    });

    // Audio phase-locked isochronic coupling + Event Accents
    let phaseCalls = 0;
    setSharedIsochronicPhaseProvider(() => {
        phaseCalls++;
        return { phase: 0.25, active: true, freqHz: 4.0 };
    });
    try {
        eng.triggerFlashPulse?.(0.5);
        eng.synthesize100msSlices(200500);
        assert.ok(typeof eng.triggerFlashPulse === 'function', 'triggerFlashPulse must exist');
    } finally {
        setSharedIsochronicPhaseProvider(null);
    }

    // Diagnostics snapshot
    assert.equal(typeof eng.getCoyoteDiagnosticsSnapshot, 'function');
    const diag = eng.getCoyoteDiagnosticsSnapshot(200500);
    assert.ok(diag && typeof diag === 'object' && diag.dose, 'getCoyoteDiagnosticsSnapshot must include dose');

    // Feel Lab matchups
    assert.ok(Array.isArray(COYOTE_FEEL_LAB_MATCHUPS) && COYOTE_FEEL_LAB_MATCHUPS.length > 0,
        'COYOTE_FEEL_LAB_MATCHUPS must be populated');

    // Source checks for latency learning, 20 Hz Edge Hold & Zone-A Shield
    const pulseSrc = fs.readFileSync(path.join(ROOT, 'src/effects/coyotePulseEffect.js'), 'utf8');
    assert.ok(pulseSrc.includes('getClimaxLatencyStats'), 'coyotePulseEffect must support climax latency learning');
    assert.ok(pulseSrc.includes('phasic_expulsion') && pulseSrc.includes('rolling_multi_summit') &&
        pulseSrc.includes('reflex_overdrive') && pulseSrc.includes('autonomous_edge_surf'),
        'All 4 climax profiles must be wired in coyotePulseEffect');
});

await test('1.4 Coyote 14D Neural iS end-to-end (decode bounds, trial, duel, sweep, projection2D, export/import)', () => {
    assert.equal(COYOTE_SENSATION_DIM, 14);

    // Decode bounds across random extremes: 1–100 Hz, 0–100% duty
    const extremes = [
        new Array(14).fill(0),
        new Array(14).fill(0.5),
        new Array(14).fill(1),
        [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]
    ];
    for (const raw of extremes) {
        const u = sanitizeCoyoteCoordinate(raw);
        assert.equal(u.length, 14);
        const frame = decodeCoyoteCoordinateToSlices(u, { nowMs: 50000, breathPhase: 0.3 });
        assert.equal(frame.freqHzA.length, 4);
        assert.equal(frame.intA.length, 4);
        for (let i = 0; i < 4; i++) {
            assert.ok(frame.freqHzA[i] >= 1 && frame.freqHzA[i] <= 100, `freqHzA out of 1..100: ${frame.freqHzA[i]}`);
            assert.ok(frame.intA[i] >= 0 && frame.intA[i] <= 100, `intA out of 0..100: ${frame.intA[i]}`);
            assert.ok(frame.freqHzB[i] >= 1 && frame.freqHzB[i] <= 100, `freqHzB out of 1..100: ${frame.freqHzB[i]}`);
            assert.ok(frame.intB[i] >= 0 && frame.intB[i] <= 100, `intB out of 0..100: ${frame.intB[i]}`);
        }
    }

    const explorer = new CoyoteNeuralExplorer();
    explorer.setActive(true);
    explorer.recordTrial(new Array(14).fill(0.4), 0.72, { label: 't1' });
    explorer.recordTrial(new Array(14).fill(0.7), 0.88, { label: 't2' });
    assert.ok(explorer.trials.length >= 2);

    explorer.prepareDuel();
    assert.ok(explorer.candidateA && explorer.candidateB, 'prepareDuel must produce A and B candidates');
    explorer.recordDuelChoice('A');
    assert.ok(explorer.pairs.length >= 1, 'recordDuelChoice must record a preference pair');

    explorer.prepareSweep();
    explorer.setSweepPosition(0.65);
    explorer.lockSweepPeak();

    const proj = explorer.getProjection2D(10);
    assert.ok(proj && Array.isArray(proj.grid || proj.cells || proj.points), 'getProjection2D must return grid data');

    const exported = explorer.exportState();
    assert.ok(exported && typeof exported === 'object');
    const restored = new CoyoteNeuralExplorer();
    const importOk = restored.importState(exported);
    assert.ok(importOk !== false, 'importState must succeed');
    assert.equal(restored.trials.length, explorer.trials.length);
    assert.equal(restored.pairs.length, explorer.pairs.length);
});

await test('1.5 CoyoteDeviceManager BLE write serialization, stale WS guard, watchdog & keep-awake', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/services/CoyoteDeviceManager.js'), 'utf8');
    assert.match(src, /while\s*\(this\._writeInFlight\s*&&\s*this\._activeWritePromise\)/,
        'BLE write path must serialize concurrent writes via _activeWritePromise');
    assert.match(src, /if\s*\(this\._ws\s*!==\s*ws\)\s*return;/,
        'WS handlers must guard against stale socket events');
    assert.match(src, /_startWatchdogTimer/, 'Active watchdog timer must be wired');
    assert.match(src, /tactileSetKeepAwake/, 'Keep-awake IPC must be wired');
});

// ---------------------------------------------------------------------------
// 2. Logical Bug Regressions
// ---------------------------------------------------------------------------

await test('2.1 main.js F12 E-Stop, resolveLocalMediaFullPath & sanitizeFileBaseName', () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.match(mainSrc, /input\.key\s*===\s*'F12'[\s\S]{0,250}sendEmergencyDisarm\(\)/,
        'F12 must trigger sendEmergencyDisarm() in main.js');
    assert.doesNotMatch(mainSrc, /input\.key\s*===\s*'F12'[^;\n]*toggleDevTools/,
        'F12 must not be hijacked by toggleDevTools');
    assert.match(mainSrc, /allowExtensionFallback/, 'resolveLocalMediaFullPath must support allowExtensionFallback');
    assert.match(mainSrc, /sanitizeFileBaseName/, 'sanitizeFileBaseName must be present');
});

await test('2.2 layout_editor E-Stop zeroes Ch.B & MediaRepository LIKE escape / safe reconciliation', () => {
    const leSrc = fs.readFileSync(path.join(ROOT, 'src/modules/layout_editor.js'), 'utf8');
    assert.match(leSrc, /baseTargetStrengthB\s*=\s*0/, 'layout_editor E-Stop must zero baseTargetStrengthB');

    const repoSrc = fs.readFileSync(path.join(ROOT, 'src/database/MediaRepository.js'), 'utf8');
    assert.match(repoSrc, /isLegacyDuplicate/, 'reconcileLegacyMediaItems must check isLegacyDuplicate before deleting');
    assert.match(repoSrc, /ESCAPE\s*'\\\\'/, 'deleteFolderPrefix must escape LIKE wildcards');
    assert.equal(typeof MediaRepository.prototype.reconcileLegacyMediaItems, 'function');
    assert.equal(typeof MediaRepository.prototype.deleteFolderPrefix, 'function');
});

await test('2.3 DataService.fetchByTags fallback, usage_statistics dailyAvg & openTopMediaItem', () => {
    const dsSrc = fs.readFileSync(path.join(ROOT, 'src/services/DataService.js'), 'utf8');
    assert.match(dsSrc, /dirs:\s*\[\]/, 'DataService.fetchByTags WS fallback must return dirs: []');

    const usSrc = fs.readFileSync(path.join(ROOT, 'src/modules/usage_statistics.js'), 'utf8');
    assert.match(usSrc, /Math\.max\(1,\s*spanDays\)/, 'usage_statistics dailyAvg must divide by Math.max(1, spanDays)');
    assert.equal(usSrc.includes('Math.min(spanDays, 30)'), false, 'Old Math.min(spanDays, 30) cap must be removed');
    assert.match(usSrc, /'video_player',\s*item\.file_path/, 'openTopMediaItem must emit video_player with item.file_path');
});

await test('2.4 Effect & MediaStreamHelper lifecycle guards', () => {
    const isoSrc = fs.readFileSync(path.join(ROOT, 'src/effects/isochronicPulseGenerator.js'), 'utf8');
    assert.match(isoSrc, /if\s*\(!this\.running\s*\|\|\s*!this\.audioCtx\s*\|\|\s*!this\.masterGain\)\s*return;/,
        'isochronicPulseGenerator must guard after await audioCtx.resume()');

    const intSrc = fs.readFileSync(path.join(ROOT, 'src/effects/interruptionEffect.js'), 'utf8');
    assert.match(intSrc, /wasInterrupted/, 'interruptionEffect.stop() must guard resume behind wasInterrupted');

    const fracSrc = fs.readFileSync(path.join(ROOT, 'src/effects/fractionationEffect.js'), 'utf8');
    assert.match(fracSrc, /triggerDropNow[\s\S]{0,200}clearTimeout/, 'fractionationEffect.triggerDropNow must clear pending timers');

    const pendSrc = fs.readFileSync(path.join(ROOT, 'src/effects/pendulumEffect.js'), 'utf8');
    assert.match(pendSrc, /v\.duration\s*-\s*0\.15/, 'pendulumEffect must clamp target/anchor time to duration - 0.15');

    const mshSrc = fs.readFileSync(path.join(ROOT, 'src/services/MediaStreamHelper.js'), 'utf8');
    assert.match(mshSrc, /nodeStream\.on\('close'[\s\S]{0,350}controller\.close\(\)/,
        'MediaStreamHelper must close controller when nodeStream closes');
});

// ---------------------------------------------------------------------------
// 3. Multi-Platform & UI Invariants
// ---------------------------------------------------------------------------

await test('3.1 BinaryResolver exports & WindowControlsGroup darwin handling', () => {
    assert.equal(typeof ensureCrossPlatformPath, 'function');
    assert.equal(typeof resolveBinary, 'function');
    assert.equal(typeof getBinaryDir, 'function');

    const wcSrc = fs.readFileSync(path.join(ROOT, 'src/components/WindowControlsGroup.js'), 'utf8');
    assert.match(wcSrc, /darwin/, 'WindowControlsGroup must handle macOS darwin platform');
});

await test('3.2 package.json multi-platform targets, entitlements & metadata-free icons', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.build?.win?.target?.length >= 1, 'package.json must define win targets');
    assert.ok(pkg.build?.mac?.target?.length >= 1, 'package.json must define mac targets');
    assert.ok(pkg.build?.linux?.target?.length >= 1, 'package.json must define linux targets');
    assert.ok(fs.existsSync(path.join(ROOT, 'build/entitlements.mac.plist')), 'build/entitlements.mac.plist must exist');
    assert.ok(fs.existsSync(path.join(ROOT, 'build/icon.ico')), 'build/icon.ico must exist');
    assert.ok(fs.existsSync(path.join(ROOT, 'build/icon.icns')), 'build/icon.icns must exist');

    const pngFiles = [
        path.join(ROOT, 'build/icon.png'),
        ...fs.readdirSync(path.join(ROOT, 'build/icons'))
            .filter((f) => f.endsWith('.png'))
            .map((f) => path.join(ROOT, 'build/icons', f))
    ];
    assert.ok(pngFiles.length >= 2, 'Expected build/icon.png and build/icons/*.png');

    const forbiddenChunks = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf']);
    for (const pngPath of pngFiles) {
        const buf = fs.readFileSync(pngPath);
        assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG signature: ${pngPath}`);
        let offset = 8;
        while (offset + 8 <= buf.length) {
            const len = buf.readUInt32BE(offset);
            const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
            assert.equal(forbiddenChunks.has(type), false, `PNG ${path.basename(pngPath)} contains forbidden metadata chunk ${type}`);
            offset += 12 + len;
            if (type === 'IEND') break;
        }
    }
});

await test('3.3 CSS @layer cascade, --z-estop strictly topmost (3000) & src/scripts/ deleted', () => {
    const appCss = fs.readFileSync(path.join(ROOT, 'src/styles/app.css'), 'utf8');
    const baseCss = fs.readFileSync(path.join(ROOT, 'src/styles/base.css'), 'utf8');
    assert.match(appCss, /@layer\s+base,\s*themes,\s*layout,\s*components,\s*overrides;/);
    const zEstop = Number((baseCss.match(/--z-estop:\s*(\d+)/) || [])[1]);
    assert.equal(zEstop, 3000, `--z-estop must be 3000 (got ${zEstop})`);
    assert.equal(fs.existsSync(path.join(ROOT, 'src/scripts')), false, 'Legacy src/scripts/ directory must be deleted');
});

// ---------------------------------------------------------------------------
// 4. Automated Anonymization Gate
// ---------------------------------------------------------------------------

await test('4.1 Automated Anonymization Gate (zero PII, local paths, or legacy brand tokens)', () => {
    const excludeDirs = new Set([
        'node_modules',
        'dist',
        '.idea',
        '.git',
        'files',
        'stock_originals_backup',
        'FOC-Stim-master'
    ]);
    const textExts = new Set([
        '.js', '.cjs', '.mjs', '.json', '.html', '.css',
        '.sql', '.md', '.txt', '.yml', '.yaml', '.ini',
        '.py', '.cpp', '.h', '.hpp', '.c', '.plist', '.svg'
    ]);

    // Build tokens dynamically so this verifier file does not trip its own scan.
    const rules = [
        { label: 'personal-first', re: new RegExp('\\b' + ['av', 'ery'].join('') + '\\b', 'i') },
        { label: 'personal-last', re: new RegExp('\\b' + ['run', 'dle'].join('') + '\\b', 'i') },
        { label: 'win-user-path', re: new RegExp(['C:', '\\\\', 'Users', '\\\\'].join(''), 'i') },
        { label: 'mac-user-path', re: new RegExp(['/', 'Users', '/'].join('')) },
        { label: 'linux-user-path', re: new RegExp(['/', 'home', '/'].join('')) },
        { label: 'ide-project-path', re: new RegExp(['CLion', 'Projects'].join(''), 'i') },
        { label: 'ide-vendor', re: new RegExp(['Jet', 'Brains'].join(''), 'i') },
        { label: 'legacy-brand', re: new RegExp(['nar', 'whal'].join(''), 'i') },
        { label: 'legacy-tool', re: new RegExp(['Easy', 'WEBM'].join(''), 'i') },
        { label: 'legacy-php', re: new RegExp(['WEBM', 'crush\\.php'].join(''), 'i') },
        { label: 'legacy-redis-script', re: new RegExp(['migrate_redis_', 'to_sqlite\\.js'].join(''), 'i') },
        { label: 'personal-session-range', re: new RegExp(['Sessions', ' 1', '[\\u2013\\u2014-]', '5'].join(''), 'i') },
        { label: 'personal-session-5', re: new RegExp(['Session', ' 5'].join(''), 'i') }
    ];

    const hits = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (excludeDirs.has(entry.name)) continue;
                walk(full);
            } else if (entry.isFile()) {
                if (entry.name === 'package-lock.json') continue;
                const ext = path.extname(entry.name).toLowerCase();
                if (!textExts.has(ext) && entry.name !== '.gitignore') continue;
                const content = fs.readFileSync(full, 'utf8');
                const rel = path.relative(ROOT, full).replace(/\\/g, '/');
                for (const rule of rules) {
                    if (rule.re.test(content)) {
                        const lines = content.split(/\r?\n/);
                        const lineIdx = lines.findIndex((l) => rule.re.test(l));
                        hits.push(`${rel}:${lineIdx + 1} [${rule.label}]`);
                    }
                }
            }
        }
    };
    walk(ROOT);

    assert.equal(
        hits.length,
        0,
        `Anonymization gate found ${hits.length} hit(s):\n  ${hits.slice(0, 40).join('\n  ')}`
    );
});

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
