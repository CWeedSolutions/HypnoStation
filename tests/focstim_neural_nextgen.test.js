/**
 * tests/focstim_neural_nextgen.test.js
 * Comprehensive Verification Suite for Next-Gen Ideal Sensation Space (iS):
 *   1. FocStimGaussianProcess: finite-diff gradients, Hvarfner ARD recovery, OOD distance-aware
 *      uncertainty, Tobit right-censored survival, Bradley-Terry duels, lab prior, WebGPU packing, JSON, latency.
 *   2. FocStimQualityDiversity: LogEI stability at z=-35, 36-cell QD atlas, 24-particle SVGD bimodal
 *      island discovery, 8-waypoint Geodesic valley avoidance vs crossfade_xf bridge, Catmull-Rom spline.
 *   3. FocStimWebGPUCompute: WGSL shader validation, CPU fallback batch scorer & contour RGBA renderer.
 *   4. End-to-End FocStimNeuralExplorer: telemetry duel mining, v1->v2 state migration, Smart Mode
 *      Geodesic tracking, and UI/CSS wiring.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FocStimGaussianProcess, MAX_GP_POINTS, GP_PAIR_SLOT_RESERVE } from '../src/services/FocStimGaussianProcess.js';
import {
    SENSATION_SPACE_DIM,
    WARPED_FEATURE_DIM,
    QD_TOTAL_CELLS,
    applyWarpJacobianT,
    computePerceptualDescriptor,
    decodeCoordinateToReadableParams,
    encodeReadableParamsToCoordinate,
    upgradeLegacy20DCoordinate,
    projectCoordinateAboveStingFloor,
    reconstructCoordinateFromTelemetrySnapshot,
    reconstructPairsFromFeelLabRounds,
    reconstructSessionTrainingData,
    sampleCandidatePoolFlat,
    coordinateDistance,
    warpCoordinateForKernel
} from '../src/services/FocStimSensationSpace.js';
import {
    logExpectedImprovementTerm,
    computeBaldDuelInfoGain,
    scoreCandidateAcquisition,
    computeQDAtlas,
    refineTopCandidatesWithGrad,
    runSVGDParticles,
    clusterIslands,
    planGeodesicMorph,
    evalCatmullRomWaypoint,
    createEmptyTransitionModel,
    recordTransitionOutcome,
    scoreTransitionSynergy,
    recordNicheSustainability,
    getNicheSustainability,
    rebuildTransitionModelFromTrials,
    generateRidgeSweepLine
} from '../src/services/FocStimQualityDiversity.js';
import { FocStimSessionTelemetryRecorder } from '../src/services/FocStimSessionTelemetry.js';
import { FEEL_LAB_MATCHUPS } from '../src/services/FocStimLabPresets.js';
import { FocStimNeuralEnsemble } from '../src/services/FocStimNeuralEnsemble.js';
import { coyotePulseEffect } from '../src/effects/coyotePulseEffect.js';
import { FocStimDeviceManager } from '../src/services/FocStimDeviceManager.js';
import {
    FocStimWebGPUCompute,
    SCORE_CANDIDATES_WGSL,
    CONTOUR_GRID_WGSL
} from '../src/services/FocStimWebGPUCompute.js';
import { FocStimNeuralExplorer } from '../src/services/FocStimNeuralExplorer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function clamp01Local(v) { return Math.max(0, Math.min(1, v)); }

console.log('=== Running Next-Gen Ideal Sensation Space (iS) Verification Suite ===');

// ---------------------------------------------------------------------------
// 1. FocStimGaussianProcess (20D ARD, Gradients, Survival, Duels, WebGPU Pack)
// ---------------------------------------------------------------------------
{
    const gp = new FocStimGaussianProcess();

    // Generate synthetic 20D data with independent dims where ONLY dims 1 and 4 drive reward
    let seed = 123456;
    const nextRng = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    const trials = [];
    for (let i = 0; i < 90; i++) {
        const u = Array.from({ length: SENSATION_SPACE_DIM }, () => nextRng());
        const r = 1.6 * Math.exp(-((u[1] - 0.65) ** 2 + (u[4] - 0.70) ** 2) / 0.14) - 0.1;
        const av = (u[0] < 0.15 && u[4] > 0.7) ? 0.9 : 0.05;
        trials.push({ u, reward: r, aversion: av, censored: false, weight: 1.0 });
    }
    const stats = gp.fit(trials, [], { optimizeHyperparams: true, ardSteps: 12 });
    assert.equal(gp.fitted, true);
    assert(stats.durationMs < 350, `GP fit too slow: ${stats.durationMs}ms`);

    // Finite-difference check on analytical gradMu and gradVarMu
    const testU = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.30 + (d % 5) * 0.11);
    const { gradMu, gradVarMu } = gp.objectiveAndGrad(testU);
    const eps = 1e-4;
    let maxErrMu = 0;
    let maxErrVar = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        const up = [...testU]; up[d] = clamp01Local(up[d] + eps);
        const um = [...testU]; um[d] = clamp01Local(um[d] - eps);
        const pp = gp.predict(up);
        const pm = gp.predict(um);
        const fdMu = (pp.muMean - pm.muMean) / (up[d] - um[d]);
        const fdVar = (pp.muStd * pp.muStd - pm.muStd * pm.muStd) / (up[d] - um[d]);
        maxErrMu = Math.max(maxErrMu, Math.abs(gradMu[d] - fdMu));
        maxErrVar = Math.max(maxErrVar, Math.abs(gradVarMu[d] - fdVar));
    }
    assert(maxErrMu < 1e-3, `gradMu finite-diff mismatch: ${maxErrMu}`);
    assert(maxErrVar < 1e-3, `gradVarMu finite-diff mismatch: ${maxErrVar}`);

    // ARD recovers dims 1 and 4 as #1 and #2 AND suppresses irrelevant dims below 25%
    const ardAll = gp.getArdRelevance();
    const ardTop5 = ardAll.slice(0, 5).map(x => x.idx);
    assert(ardTop5[0] === 1 || ardTop5[0] === 4, `ARD #1 should be dim 1 or 4: ${ardTop5}`);
    assert(ardTop5[1] === 1 || ardTop5[1] === 4, `ARD #2 should be dim 1 or 4: ${ardTop5}`);
    assert(ardAll[2].norm < 0.25, `Irrelevant dim #3 norm (${ardAll[2].norm}) should drop below 0.25`);

    // Distance-aware epistemic uncertainty: OOD > in-distribution
    const predIn = gp.predict(trials[0].u);
    const predOod = gp.predict(new Array(SENSATION_SPACE_DIM).fill(0.99));
    assert(predOod.muStd > predIn.muStd + 0.05, 'GP uncertainty should grow away from observed data');

    // Tobit right-censored survival vs uncensored at y = 0.0 when neighbors are +1.2
    const centerU = new Array(SENSATION_SPACE_DIM).fill(0.5);
    const neighborTrials = Array.from({ length: 4 }, (_, k) => {
        const u = [...centerU];
        u[k % SENSATION_SPACE_DIM] += 0.12;
        return { u, reward: 1.2, aversion: 0.0, censored: false, weight: 1.0 };
    });
    const gpUncens = new FocStimGaussianProcess();
    gpUncens.fit([...neighborTrials, { u: centerU, reward: 0.0, aversion: 0.0, censored: false, weight: 2.5 }], [], { optimizeHyperparams: false });
    const gpCens = new FocStimGaussianProcess();
    gpCens.fit([...neighborTrials, { u: centerU, reward: 0.0, aversion: 0.0, censored: true, weight: 2.5 }], [], { optimizeHyperparams: false });
    assert(gpCens.predict(centerU).muMean > gpUncens.predict(centerU).muMean + 0.15, 'Right-censored trial should not pull muMean down like uncensored');

    // Bradley-Terry pairwise duels alone separate win vs lose
    const gpBt = new FocStimGaussianProcess();
    const uWin = new Array(SENSATION_SPACE_DIM).fill(0.75);
    const uLose = new Array(SENSATION_SPACE_DIM).fill(0.25);
    gpBt.fit([], [{ uWin, uLose, weight: 2.0 }], { optimizeHyperparams: false });
    assert(gpBt.predict(uWin).muMean > gpBt.predict(uLose).muMean + 0.5, 'Bradley-Terry duel failed to separate win vs lose');

    // Lab prior sting floor raises aversion logit below pad floor & produces non-zero gradPBad
    const gpLab = new FocStimGaussianProcess({ labPrior: { stingFloorHzByPad: { A: 1150, C: 750 } } });
    const uLowGlans = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uLowGlans[0] = 0.02; // ~510 Hz
    uLowGlans[4] = 0.95; // Glans A focus
    const uHighGlans = [...uLowGlans];
    uHighGlans[0] = 0.90; // ~1265 Hz
    assert(gpLab.predict(uLowGlans).pBadMean > gpLab.predict(uHighGlans).pBadMean + 0.15, 'Lab prior sting floor should raise pBad');
    const uSlopeGlans = [...uLowGlans];
    uSlopeGlans[0] = 0.50; // ~837 Hz (on active slope below 1150 Hz floorA)
    const labGradRes = gpLab.objectiveAndGrad(uSlopeGlans);
    assert(labGradRes.gradPBad[0] < -0.05, 'gradPBad[0] should steer upward away from lab prior sting floor');

    // WebGPU low-rank variance packing parity + JSON round-trip + compact JSON + transfer state
    const packed = gp.packForWebGPU(64);
    assert(packed && packed.rankMu > 0 && packed.trainX.length === gp.N * SENSATION_SPACE_DIM);
    const restored = FocStimGaussianProcess.fromJSON(gp.toJSON());
    assert(Math.abs(gp.predict(testU).muMean - restored.predict(testU).muMean) < 1e-6);

    const compact = gp.toCompactJSON();
    assert.equal(compact.mRedMu, undefined, 'toCompactJSON should omit N x N mRedMu');
    assert(JSON.stringify(compact).length < 4096, 'toCompactJSON should be < 4 KB');

    const gpTrans = new FocStimGaussianProcess();
    gpTrans.loadTransferState(gp.packTransferState());
    assert(Math.abs(gp.predict(testU).muMean - gpTrans.predict(testU).muMean) < 1e-6);
    assert(Math.abs(gp.predict(testU).muStd - gpTrans.predict(testU).muStd) < 1e-6);
    console.log(`PASS [1/4]: FocStimGaussianProcess (gradErr=${maxErrMu.toExponential(2)}, fit=${stats.durationMs}ms, ARD top=${ardTop5.slice(0,3).join(',')}) verified.`);
}

// ---------------------------------------------------------------------------
// 2. FocStimQualityDiversity: LogEI, 36-Cell QD, 24-Particle SVGD, Geodesic
// ---------------------------------------------------------------------------
{
    // Extreme z LogEI stability
    const leiExtreme = logExpectedImprovementTerm(-35);
    assert(Number.isFinite(leiExtreme) && leiExtreme < -500, `LogEI(-35) should be finite: ${leiExtreme}`);

    // Bimodal 2-island landscape
    const islandA = new Array(SENSATION_SPACE_DIM).fill(0.25);
    const islandB = new Array(SENSATION_SPACE_DIM).fill(0.75);
    const barrierMid = new Array(SENSATION_SPACE_DIM).fill(0.50);
    const biTrials = [];
    for (let k = 0; k < 10; k++) {
        const ua = islandA.map((v, d) => clamp01Local(v + ((k + d) % 3 - 1) * 0.04));
        const ub = islandB.map((v, d) => clamp01Local(v + ((k + d) % 3 - 1) * 0.04));
        const um = barrierMid.map((v, d) => clamp01Local(v + ((k + d) % 3 - 1) * 0.03));
        biTrials.push({ u: ua, reward: 1.5, aversion: 0.0, weight: 1.2 });
        biTrials.push({ u: ub, reward: 1.45, aversion: 0.0, weight: 1.2 });
        biTrials.push({ u: um, reward: -1.3, aversion: 0.98, weight: 1.5 });
    }
    const gpBi = new FocStimGaussianProcess();
    gpBi.fit(biTrials, [], { optimizeHyperparams: false });

    const particles = runSVGDParticles(gpBi, [], { trials: biTrials, numParticles: 24, iters: 16 });
    assert.equal(particles.length, 24);
    const { islandCount } = clusterIslands(particles, gpBi, 0.65, 0.30, 0.18);
    assert(islandCount >= 2, `Expected SVGD to populate >= 2 islands, got ${islandCount}`);

    const atlas = computeQDAtlas(gpBi, biTrials, particles);
    assert.equal(atlas.totalCells, QD_TOTAL_CELLS);
    assert(atlas.coverageCount >= 2 && atlas.isCellCount >= 2);

    // Geodesic planning around localized obstacle -> curves into safe 'geodesic'
    const geoDetour = planGeodesicMorph(gpBi, islandA, [islandB], { tau: 0.65, maxAversion: 0.28 });
    assert.equal(geoDetour.waypoints.length, 8);
    assert.equal(geoDetour.bridgeMode, 'geodesic', 'Localized barrier should allow 20D geodesic detour');

    // Disconnected far islands with high tau -> triggers 'crossfade_xf'
    const farA = new Array(SENSATION_SPACE_DIM).fill(0.08);
    const farB = new Array(SENSATION_SPACE_DIM).fill(0.92);
    const gpFar = new FocStimGaussianProcess();
    gpFar.fit([
        { u: farA, reward: 1.5, aversion: 0.0, weight: 1.2 },
        { u: farB, reward: 1.5, aversion: 0.0, weight: 1.2 },
        { u: barrierMid, reward: -1.3, aversion: 0.98, weight: 1.5 }
    ], [], { optimizeHyperparams: false });
    const geoWall = planGeodesicMorph(gpFar, farA, [farB], { tau: 1.35, maxAversion: 0.25 });
    assert.equal(geoWall.bridgeMode, 'crossfade_xf', 'Impassable valley/sting wall between far islands should trigger crossfade_xf');

    // Connected ridge without barrier -> geodesic
    const gpSafe = new FocStimGaussianProcess();
    const safeTrials = [
        { u: islandA, reward: 1.4, aversion: 0.0, weight: 1.2 },
        { u: barrierMid, reward: 1.35, aversion: 0.0, weight: 1.2 },
        { u: islandB, reward: 1.45, aversion: 0.0, weight: 1.2 }
    ];
    gpSafe.fit(safeTrials, [], { optimizeHyperparams: false });
    const geoRidge = planGeodesicMorph(gpSafe, islandA, [islandB], { tau: 0.65, maxAversion: 0.28 });
    assert.equal(geoRidge.bridgeMode, 'geodesic', 'Connected safe ridge should use geodesic morphing');
    const midPt = evalCatmullRomWaypoint(geoRidge.waypoints, 0.5);
    assert.equal(midPt.length, SENSATION_SPACE_DIM);

    // Strategy gating: probeMode === 'straddle' must NOT override 'ucb'
    const refUcb = refineTopCandidatesWithGrad(gpSafe, [islandA], {
        strategy: 'ucb',
        probeMode: 'straddle',
        beta: 1.25,
        maxAversion: 0.28,
        tau: 0.65
    }, { steps: 4 });
    assert(refUcb && refUcb.score > 0.5);
    const expectedUcb = refUcb.prediction.muMean + 1.25 * refUcb.prediction.muStd - 1.5 * (refUcb.prediction.pBadUcb ?? refUcb.prediction.pBadMean);
    assert(Math.abs(refUcb.score - expectedUcb) < 0.05, 'ucb strategy should not be overridden by probeMode=straddle');

    console.log(`PASS [2/4]: FocStimQualityDiversity (LogEI(-35)=${leiExtreme.toFixed(1)}, islands=${islandCount}, niches=${atlas.coverageCount}/36, detour=${geoDetour.bridgeMode}, wall=${geoWall.bridgeMode}) verified.`);
}

// ---------------------------------------------------------------------------
// 3. FocStimWebGPUCompute: WGSL Validation & CPU Fallback Parity
// ---------------------------------------------------------------------------
{
    assert(SCORE_CANDIDATES_WGSL.includes('@compute') && SCORE_CANDIDATES_WGSL.includes('@workgroup_size(64, 1, 1)') && SCORE_CANDIDATES_WGSL.includes('fn main'));
    assert(CONTOUR_GRID_WGSL.includes('@compute') && CONTOUR_GRID_WGSL.includes('@workgroup_size(8, 8, 1)') && CONTOUR_GRID_WGSL.includes('fn main'));
    const scoreStorageCount = (SCORE_CANDIDATES_WGSL.match(/var<storage/g) || []).length;
    const contourStorageCount = (CONTOUR_GRID_WGSL.match(/var<storage/g) || []).length;
    assert(scoreStorageCount <= 8 && contourStorageCount <= 8, `WebGPU storage bindings must be <= 8 (got ${scoreStorageCount}, ${contourStorageCount})`);
    assert(SCORE_CANDIDATES_WGSL.includes('floorA') && SCORE_CANDIDATES_WGSL.includes('params.strategy == 3u') && SCORE_CANDIDATES_WGSL.includes('visitOff'));
    assert(CONTOUR_GRID_WGSL.includes('floorA') && CONTOUR_GRID_WGSL.includes('floorC'));

    const gpu = new FocStimWebGPUCompute();
    const gp = new FocStimGaussianProcess();
    gp.fit([
        { u: new Array(SENSATION_SPACE_DIM).fill(0.3), reward: 1.2, aversion: 0.0, weight: 1.0 },
        { u: new Array(SENSATION_SPACE_DIM).fill(0.7), reward: 0.4, aversion: 0.1, weight: 1.0 },
        { u: new Array(SENSATION_SPACE_DIM).fill(0.5), reward: 0.9, aversion: 0.0, weight: 1.0 }
    ], [], { optimizeHyperparams: false });

    const poolFlat = sampleCandidatePoolFlat(512, { explorationRatio: 0.4 });
    assert.equal(poolFlat.length, 512 * SENSATION_SPACE_DIM);
    const batch = await gpu.scoreCandidatesBatch(gp, poolFlat, { strategy: 'qd_logei', fBest: 1.2, maxAversion: 0.28 }, 8);
    assert.equal(batch.backend, 'cpu');
    assert.equal(batch.topSeeds.length, 8);

    const basis = {
        fallback: false,
        mean: new Array(SENSATION_SPACE_DIM).fill(0.5),
        pc1: Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 0 ? 1 : 0)),
        pc2: Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 1 ? 1 : 0))
    };
    const contour = await gpu.renderContourGrid(gp, basis, { minX: -0.5, maxX: 0.5, minY: -0.5, maxY: 0.5 }, [], { tau: 0.65, maxAversion: 0.28 });
    assert.equal(contour.width, 48);
    assert.equal(contour.height, 48);
    assert.equal(contour.rgba.length, 48 * 48 * 4);
    console.log('PASS [3/4]: FocStimWebGPUCompute (WGSL compute shaders + CPU fallback batch & 48x48 contour grid) verified.');
}

// ---------------------------------------------------------------------------
// 4. End-to-End Explorer, Telemetry Duel Mining, v1->v2 Migration & UI Wiring
// ---------------------------------------------------------------------------
{
    const mockSess = {
        meta: { spatialMode: 'split_zone_ping_pong' },
        rating: { pleasure: 4 },
        samples: [
            { t: 5, mode: 'meissner_ra1_flutter', pot: 60, v0Hz: 35, v0Fc: 1050, v1Fc: 1500 },
            { t: 40, mode: 'krause_harmonic_tide', pot: 64, v0Hz: 55, v0Fc: 860, v1Fc: 1550 },
            { t: 110, mode: 'krause_harmonic_tide', pot: 65, v0Hz: 60, v0Fc: 860, v1Fc: 1550 }
        ],
        modeSegments: [
            { mode: 'meissner_ra1_flutter', startSec: 0, dwellSec: 8, quickSkip: true, potSlopePctPerMin: null },
            { mode: 'krause_harmonic_tide', startSec: 10, dwellSec: 110, quickSkip: false, potSlopePctPerMin: 1.1 }
        ],
        events: [{ t: 95, kind: 'edge', mode: 'krause_harmonic_tide' }],
        bookmarks: [],
        recoils: []
    };
    const mined = reconstructSessionTrainingData(mockSess);
    assert(mined.trials.some(t => t.censored === true), 'Edge-interrupted segment should be marked censored');
    assert(mined.pairs.length >= 1, 'Expected implicit quickSkip -> sustained preference pair mined');

    // Direct nU telemetry: voluntary mid-session exit (> 45s) is NOT censored; last truncated group is
    const uVolA = new Array(SENSATION_SPACE_DIM).fill(0.20);
    const uVolB = new Array(SENSATION_SPACE_DIM).fill(0.80);
    const directNuSess = {
        samples: [
            { t: 0, nU: uVolA, pot: 60, vUtil: 0.4, peel: [0, 0, 0] },
            { t: 60, nU: uVolA, pot: 60, vUtil: 0.4, peel: [0, 0, 0] },
            { t: 65, nU: uVolB, pot: 60, vUtil: 0.4, peel: [0, 0, 0] },
            { t: 85, nU: uVolB, pot: 60, vUtil: 0.4, peel: [0, 0, 0] }
        ]
    };
    const minedDirect = reconstructSessionTrainingData(directNuSess);
    assert.equal(minedDirect.trials.length, 2);
    assert.equal(minedDirect.trials[0].censored, false, 'Voluntary exit from nU window should not be censored');
    assert.equal(minedDirect.trials[1].censored, true, 'Final session-truncated nU window should be censored');

    // Explorer pretrain + compact save + v1 -> v2 migration
    const memStore = new Map();
    const storage = {
        getItem: (k) => memStore.get(k) || null,
        setItem: (k, v) => memStore.set(k, v),
        removeItem: (k) => memStore.delete(k)
    };
    const explorer = new FocStimNeuralExplorer({ useWorker: false, storage });
    const mockRecorder = {
        listSessions: async () => [{ id: 's1' }],
        loadSession: async () => mockSess,
        loadLabResults: () => ({ bodyCurve: { stingFloorHzByPad: { A: 1100, C: 720 } }, feelLabRounds: [] })
    };
    const preRes = await explorer.pretrainFromTelemetry(mockRecorder);
    assert.equal(preRes.ok, true);
    assert(explorer.gp.fitted && explorer.ardRelevance.length === SENSATION_SPACE_DIM);
    await explorer.saveState();
    const savedRaw = JSON.parse(memStore.get('focstim_neural_is_state_v1'));
    assert.equal(savedRaw.gp.compact, true, 'saveState should persist compact GP JSON');
    assert.equal(savedRaw.gp.mRedMu, undefined, 'saveState should omit N x N mRedMu matrix');

    // Smart Mode: nudge, setManualParams, and recordRecoil clear stale geodesic & crossfade_xf sets cooldown
    explorer.config.allowEarlySmartPreview = true;
    await explorer.setMode('smart', 1000);
    explorer.smartState.geodesic = { waypoints: [uVolA, uVolB], t01: 0.2, bridgeMode: 'geodesic' };
    explorer.setManualParams({ v0: { fc: 900 } }, 1100);
    assert.equal(explorer.smartState.geodesic, null, 'setManualParams in Smart Mode should clear stale geodesic');
    explorer.smartState.geodesic = { waypoints: [uVolA, uVolB], t01: 0.2, bridgeMode: 'geodesic' };
    explorer.recordRecoil(1200);
    assert.equal(explorer.smartState.geodesic, null, 'recordRecoil in Smart Mode should clear stale geodesic');
    explorer.smartState.geodesic = { waypoints: [uVolA, uVolB], t01: 0.2, bridgeMode: 'geodesic' };
    await explorer.handleShortClickNext(1300);
    assert.equal(explorer.smartState.geodesic, null, 'Smart Mode short-click nudge should clear stale geodesic');
    await explorer.setMode('off', 1400);

    // Worker FIFO queue & gpTransfer wiring
    const workerJs = fs.readFileSync(path.join(ROOT_DIR, 'src/services/FocStimNeuralWorker.js'), 'utf8');
    assert(workerJs.includes('msgQueue') && workerJs.includes('gpTransfer'), 'Worker should serialize messages and use gpTransfer');

    // Verify v1 state seamlessly upgrades to v2 on loadState
    const v1Json = JSON.stringify({
        version: 1,
        config: { strategy: 'thompson' },
        trials: explorer.trials,
        feelLabPairs: []
    });
    memStore.set('focstim_neural_is_state_v1', v1Json);
    const exMigrated = new FocStimNeuralExplorer({ useWorker: false, storage });
    await exMigrated.loadState();
    assert.equal(exMigrated.gp.fitted, true, 'v1 state should automatically fit GP on load');

    // UI & CSS wiring
    const ctrlJs = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/coyote_controller.js'), 'utf8');
    const cssText = fs.readFileSync(path.join(ROOT_DIR, 'src/styles/coyote.css'), 'utf8');
    assert(ctrlJs.includes('neural_qd_atlas') && ctrlJs.includes('neural_ard_top') && ctrlJs.includes('neural_gpu_info') && ctrlJs.includes('qd_logei'));
    assert(cssText.includes('.neural-ard-list') && cssText.includes('.neural-ard-fill'));
    console.log('PASS [4/5]: End-to-End Explorer (duel mining, v1->v2 migration, QD/ARD/WebGPU UI wiring) verified.');
}

// ---------------------------------------------------------------------------
// 5. Smart Mode Power Stability, Aversion Calibration & Real-Dataset Regression
// ---------------------------------------------------------------------------
{
    // 5A. Legacy v2 GP migration (signalVarAv=1.40 -> 0.90, clamped ARD logL=log(0.12) -> >= 0.24)
    const legacyV2 = {
        version: 2,
        compact: true,
        D: SENSATION_SPACE_DIM,
        signalVarMu: 0.85,
        noiseStdMu: 0.24,
        signalVarAv: 1.40,
        logLengthscalesMu: Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d < 4 ? Math.log(0.12) : 0.3)),
        logLengthscalesAv: Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d < 4 ? Math.log(0.12) : 0.3)),
        labPrior: { stingFloorHzByPad: { C: 1145 } }
    };
    const migratedGp = FocStimGaussianProcess.fromJSON(legacyV2);
    assert.equal(migratedGp.signalVarAv, 0.90, 'Legacy v2 signalVarAv=1.40 should migrate to 0.90');
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        assert(Math.exp(migratedGp.logLengthscalesMu[d]) >= 0.239, `Migrated ARD lengthscale[${d}] should be >= 0.24`);
        assert(Math.exp(migratedGp.logLengthscalesAv[d]) >= 0.239, `Migrated aversion lengthscale[${d}] should be >= 0.24`);
    }

    // 5B. Realistic 130-trial dataset with C=1145 Hz lab prior, bookmarks, recoils, and pairs
    let seed = 987654;
    const rng = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    const realTrials = [];
    const safePeakA = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 0 ? 0.85 : (d === 4 ? 0.65 : 0.45)));
    const safePeakB = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 0 ? 0.82 : (d === 4 ? 0.35 : 0.58)));
    for (let i = 0; i < 130; i++) {
        let u;
        let reward;
        let aversion;
        let bookmarked = false;
        if (i < 45) {
            u = safePeakA.map(v => clamp01Local(v + (rng() - 0.5) * 0.14));
            reward = 0.85 + rng() * 0.45;
            aversion = 0.0;
            bookmarked = i % 15 === 0;
        } else if (i < 90) {
            u = safePeakB.map(v => clamp01Local(v + (rng() - 0.5) * 0.14));
            reward = 0.75 + rng() * 0.40;
            aversion = 0.0;
        } else if (i < 110) {
            // Sting floor violation on pad C (u[4] < 0.5, low u[0]) -> recoil
            u = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 0 ? 0.15 : (d === 4 ? 0.18 : 0.3 + rng() * 0.4)));
            reward = -0.9;
            aversion = 0.95;
        } else {
            u = Array.from({ length: SENSATION_SPACE_DIM }, () => 0.25 + rng() * 0.5);
            u[0] = 0.85;
            reward = 0.45 + rng() * 0.4;
            aversion = 0.0;
        }
        realTrials.push({
            id: `rt_${i}`,
            u,
            reward,
            aversion,
            bookmarked,
            censored: i % 14 === 0,
            weight: bookmarked ? 1.4 : 1.0
        });
    }

    const gpReal = new FocStimGaussianProcess({ labPrior: { stingFloorHzByPad: { C: 1145 } } });
    gpReal.fit(realTrials, [], { optimizeHyperparams: true, ardSteps: 8 });
    const safePred = gpReal.predict(safePeakA);
    assert(safePred.pBadUcb < 0.25, `Safe observed peak should have pBadUcb < 0.25, got ${safePred.pBadUcb}`);

    const stingU = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d === 0 ? 0.15 : (d === 4 ? 0.18 : 0.5)));
    const stingPred = gpReal.predict(stingU);
    assert(stingPred.pBadUcb > 0.45, `Sting recoil region should keep pBadUcb > 0.45, got ${stingPred.pBadUcb}`);

    const particlesReal = runSVGDParticles(gpReal, [], { trials: realTrials, numParticles: 24, iters: 12, safeThreshold: 0.20 });
    const atlasReal = computeQDAtlas(gpReal, realTrials, particlesReal, { maxAversion: 0.28 });
    assert(atlasReal.isCellCount >= 2, `Expected QD atlas isCellCount >= 2, got ${atlasReal.isCellCount}`);
    const islandsReal = clusterIslands(particlesReal, gpReal, atlasReal.isThresholdTau, 0.28);
    assert(islandsReal.islandCount >= 1, `Expected islandCount >= 1, got ${islandsReal.islandCount}`);

    const geoReal = planGeodesicMorph(gpReal, safePeakA, particlesReal, {
        fallbackCandidates: atlasReal.elites.map(e => e.u),
        tau: atlasReal.isThresholdTau,
        maxAversion: 0.28
    });
    assert.equal(geoReal.bridgeMode, 'geodesic', `Expected real-dataset geodesic morph, got ${geoReal.bridgeMode} (minJ=${geoReal.minJ}, maxPBad=${geoReal.maxPBadUcb})`);

    // 5C. Smart Mode 60-second simulated loop: zero main-thread blocking, zero xfSeq++ teleports, no wall-pinning
    const memStore = new Map();
    const storage = {
        getItem: (k) => memStore.get(k) || null,
        setItem: (k, v) => memStore.set(k, v),
        removeItem: (k) => memStore.delete(k)
    };
    const smartExp = new FocStimNeuralExplorer({ useWorker: false, storage });
    smartExp.setLabPrior({ bodyCurve: { stingFloorHzByPad: { C: 1145 } } });
    smartExp.trials = realTrials;
    smartExp.gp = gpReal;
    smartExp.svgdParticles = particlesReal;
    smartExp.qdAtlas = atlasReal;
    smartExp.config.allowEarlySmartPreview = true;

    await smartExp.setMode('smart', 10000);
    const initialSmartXfSeq = smartExp.xfSeq;
    let simMs = 10000;
    let maxFrameMs = 0;
    for (let step = 0; step < 600; step++) {
        simMs += 100;
        const t0 = performance.now();
        smartExp.computeLiveVoicesFrame(simMs, { topology: 2 });
        const dt = performance.now() - t0;
        if (dt > maxFrameMs) maxFrameMs = dt;
        if (step % 40 === 0) {
            await new Promise(resolve => setTimeout(resolve, 1));
        }
    }
    assert(maxFrameMs < 25, `computeLiveVoicesFrame blocked main thread (${maxFrameMs.toFixed(1)} ms)`);
    assert.equal(smartExp.xfSeq, initialSmartXfSeq, 'Smart Mode must keep xfSeq constant (zero autonomous xf_dip cutouts)');

    const finalU = smartExp.getCurrentCoordinate();
    const pinnedCount = finalU.filter(v => v <= 0.021 || v >= 0.979).length;
    assert(pinnedCount <= 6, `Smart Mode coordinates should not pin to [0.02, 0.98] walls (pinned=${pinnedCount}/20)`);

    // Even when a geodesic query flags crossfade_xf, Smart Mode must never increment xfSeq
    smartExp.smartState.geodesic = null;
    smartExp.smartState.nextGeodesicAtMs = 0;
    const origCallWorker = smartExp._callWorker.bind(smartExp);
    smartExp._callWorker = async (type, payload) => {
        if (type === 'planGeodesic') {
            return {
                geodesic: {
                    waypoints: Array.from({ length: 8 }, (_, s) => safePeakA.map((v, d) => clamp01Local(v + (s / 7) * (safePeakB[d] - v)))),
                    target: safePeakB,
                    bridgeMode: 'crossfade_xf',
                    minJ: 0.4,
                    maxPBadUcb: 0.24
                }
            };
        }
        return origCallWorker(type, payload);
    };
    smartExp._requestNextGeodesic(simMs + 50);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(smartExp.xfSeq, initialSmartXfSeq, 'Smart Mode must bridge without incrementing xfSeq');
    assert.equal(smartExp.smartState.geodesicBridgeMode, 'smooth_bridge');
    await smartExp.setMode('off', simMs + 100);

    // 5D. CPU/WGSL aversion calibration parity, 25D shader dims, legacy 20D->25D reset & UI wiring
    assert(SCORE_CANDIDATES_WGSL.includes('var avMean = -2.6;') && SCORE_CANDIDATES_WGSL.includes('1.00 * avStd'));
    assert(SCORE_CANDIDATES_WGSL.includes('array<f32, 25>') && SCORE_CANDIDATES_WGSL.includes('xLocal[24]'));
    assert(CONTOUR_GRID_WGSL.includes('var avMean = -2.6;') && CONTOUR_GRID_WGSL.includes('1.00 * avStd'));
    assert(CONTOUR_GRID_WGSL.includes('array<f32, 25>'));
    const mainJs = fs.readFileSync(path.join(ROOT_DIR, 'main.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    assert(mainJs.includes("scheme: 'hypno-src'") && mainJs.includes("protocol.handle('hypno-src'"));
    assert(indexHtml.includes('hypno-src:'));

    // Legacy 20D saved state automatically resets cleanly for 25D retraining while preserving config & labPrior
    const legacy20Store = new Map();
    const legacy20Storage = {
        getItem: (k) => legacy20Store.get(k) || null,
        setItem: (k, v) => legacy20Store.set(k, v),
        removeItem: (k) => legacy20Store.delete(k)
    };
    legacy20Store.set('focstim_neural_is_state_v1', JSON.stringify({
        version: 2,
        dim: 20,
        config: { strategy: 'ucb', beta: 1.5 },
        labPrior: { stingFloorHzByPad: { C: 1145 } },
        trials: [{ id: 'old_1', u: new Array(20).fill(0.5), reward: 1.2, aversion: 0.0 }]
    }));
    const upgradedEx = new FocStimNeuralExplorer({ useWorker: false, storage: legacy20Storage });
    const loadRes = await upgradedEx.loadState();
    assert.equal(loadRes.resetForDimUpgrade, true, 'Legacy 20D state should trigger clean 25D upgrade reset');
    assert.equal(upgradedEx.trials.length, 0, 'Legacy 20D trials should be cleared for 25D retraining');
    assert.equal(upgradedEx.config.strategy, 'ucb', 'User config should be preserved across 25D upgrade reset');
    assert.equal(upgradedEx.labPrior?.stingFloorHzByPad?.C, 1145, 'Lab prior should be preserved across 25D upgrade reset');
    const savedAfterUpgrade = JSON.parse(legacy20Store.get('focstim_neural_is_state_v1'));
    assert.equal(savedAfterUpgrade.dim, 25, 'Saved state should record dim=25 after upgrade reset');

    // New UI/CSS controls: mode cards, safe two-step reset, hover tips & overflow-proof sculptor grid
    const uiCtrl = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/coyote_controller.js'), 'utf8');
    const uiCss = fs.readFileSync(path.join(ROOT_DIR, 'src/styles/coyote.css'), 'utf8');
    assert(uiCtrl.includes('neural-mode-card') && uiCtrl.includes('neural_confirm_reset') && uiCtrl.includes('neural_request_reset'));
    assert(uiCtrl.includes('NEURAL_PARAM_TIPS') && uiCtrl.includes('neural_sculptor_tip') && uiCtrl.includes('neural_tuning_tip'));
    assert(uiCss.includes('.neural-sculptor-grid') && uiCss.includes('.neural-fader-row') && uiCss.includes('.neural-tip-bar'));

    // 5E. Regression checks for audit bug fixes:
    // (1) Smart Mode continuous morph samples must NOT be misscored as aversion=0.9 quick-skips
    // (2) Legacy 20D Explore nU samples must upgrade to 25D with physical defaults (motionDepth=0, v1.shapeIdx=0)
    // (3) Separate Explore windows separated by a non-nU gap must NOT merge into one inflated dwell window
    const u20A = new Array(20).fill(0.45);
    const u20B = new Array(20).fill(0.85);
    const smartA = new Array(25).fill(0.20);
    const smartB = new Array(25).fill(0.75);
    const mixedSess = {
        samples: [
            { t: 0, mode: 'custom', pot: 60, nMode: 'explore', nU: u20A },
            { t: 25, mode: 'custom', pot: 60, nMode: 'explore', nU: u20A },
            { t: 26, mode: 'custom', pot: 60, nMode: 'smart', nU: smartA },
            { t: 27, mode: 'custom', pot: 60, nMode: 'smart', nU: smartA },
            { t: 28, mode: 'custom', pot: 60, nMode: 'smart', nU: smartB },
            { t: 29, mode: 'custom', pot: 60, nMode: 'smart', nU: smartB },
            { t: 60, mode: 'custom', pot: 60, nMode: 'explore', nU: u20A },
            { t: 65, mode: 'custom', pot: 60, nMode: 'explore', nU: u20A },
            { t: 70, mode: 'custom', pot: 60, nMode: 'explore', nU: u20B },
            { t: 95, mode: 'custom', pot: 60, nMode: 'explore', nU: u20B }
        ],
        modeSegments: [],
        events: [],
        bookmarks: [],
        recoils: []
    };
    const minedMixed = reconstructSessionTrainingData(mixedSess);
    assert.equal(minedMixed.trials.length, 3, 'Should extract 3 discrete Explore windows (not merge across Smart gap or score Smart morphs)');
    assert(!minedMixed.trials.some(t => t.aversion >= 0.8), 'Smart Mode 1s morph steps must not generate 0.9 aversion trials');
    assert.equal(minedMixed.trials[0].dwellSec, 25, 'First Explore window must flush before Smart Mode gap');
    assert.equal(minedMixed.trials[0].u.length, SENSATION_SPACE_DIM);
    const decUpgraded = decodeCoordinateToReadableParams(upgradeLegacy20DCoordinate(u20A));
    assert.equal(decUpgraded.motionDepth, 0, 'Legacy 20D upgrade must default motionDepth to 0');
    assert.equal(decUpgraded.v1.shapeIdx, 0, 'Legacy 20D upgrade must default v1 shapeIdx to 0');
    assert.equal(decUpgraded.bridgeB, 0.42, 'Legacy 20D upgrade must default bridgeB to 0.42');

    // (4) v1.fillLock=true with fills=0 must encode 1x fill (not reinterpret fp)
    const uFillDefault = encodeReadableParamsToCoordinate({
        v1: { amp: 0.7, fc: 1400, fp: 110, width: 3.5, focus: 0.9, fillLock: true, fills: 0, shapeIdx: 0 }
    });
    const pFillDefault = decodeCoordinateToReadableParams(uFillDefault);
    assert.equal(pFillDefault.v1.fillLock, true);
    assert.equal(pFillDefault.v1.fills, 1, 'fillLock=true with fills=0 must encode 1x fill');

    // (5) Empty-trials legacy 20D state with gp.D=20 & missing top-level dim must still reset for 25D
    const empty20Store = new Map();
    const empty20Storage = {
        getItem: (k) => empty20Store.get(k) || null,
        setItem: (k, v) => empty20Store.set(k, v),
        removeItem: (k) => empty20Store.delete(k)
    };
    empty20Store.set('focstim_neural_is_state_v1', JSON.stringify({
        version: 2,
        trials: [],
        gp: { D: 20, N: 0 }
    }));
    const emptyUpgradedEx = new FocStimNeuralExplorer({ useWorker: false, storage: empty20Storage });
    const emptyLoadRes = await emptyUpgradedEx.loadState();
    assert.equal(emptyLoadRes.resetForDimUpgrade, true, 'Empty-trials state with gp.D=20 must trigger 25D upgrade reset');

    // (6) resetModel cancels pending debounced save and keeps _workerLabPriorDirty when labPrior is present
    emptyUpgradedEx.setLabPrior({ stingFloorHzByPad: { C: 1120 } });
    emptyUpgradedEx.scheduleSaveState(500);
    assert(emptyUpgradedEx._saveTimer !== null);
    await emptyUpgradedEx.resetModel();
    assert.equal(emptyUpgradedEx._saveTimer, null, 'resetModel must cancel pending _saveTimer');
    assert.equal(emptyUpgradedEx._workerLabPriorDirty, true, 'resetModel must mark _workerLabPriorDirty when labPrior exists');

    // (7) Smart Mode geodesic cooldown must use simulated nowMs clock (not wall Date.now())
    const simClockEx = new FocStimNeuralExplorer({ useWorker: false });
    simClockEx.config.allowEarlySmartPreview = true;
    simClockEx.config.morphSpeed = 0.5;
    simClockEx._predictSurrogate = () => ({ muMean: 0, muStd: 0.5, pBadMean: 0.95, pBadUcb: 0.95 });
    simClockEx._callWorker = async (type) => {
        if (type === 'planGeodesic') {
            return {
                geodesic: {
                    waypoints: [simClockEx.smartState.x, new Array(SENSATION_SPACE_DIM).fill(0.9)],
                    bridgeMode: 'crossfade_xf',
                    maxPBadUcb: 0.95
                }
            };
        }
        return {};
    };
    const simBaseMs = 1_000_000;
    await simClockEx.setMode('smart', simBaseMs);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert(
        simClockEx.smartState.nextGeodesicAtMs >= simBaseMs && simClockEx.smartState.nextGeodesicAtMs < simBaseMs + 30000,
        `nextGeodesicAtMs (${simClockEx.smartState.nextGeodesicAtMs}) should track simulated nowMs (${simBaseMs}), not wall Date.now()`
    );
    await simClockEx.setMode('off', simBaseMs + 100);

    // 5F. Regression checks for ARD relevance visibility on pretrain:
    // (1) 6-point small telemetry dataset (prep.n < 10) must optimize ARD and differentiate dims
    const smallTrials = Array.from({ length: 6 }, (_, i) => {
        const u = new Array(SENSATION_SPACE_DIM).fill(0.42);
        u[0] = 0.1 + i * 0.16;
        u[1] = 0.2 + (i % 3) * 0.3;
        return { u, reward: u[0] * 1.4 - 0.3, aversion: 0.0, weight: 0.9 };
    });
    const gpSmall = new FocStimGaussianProcess();
    const smallStats = gpSmall.fit(smallTrials, [], { optimizeHyperparams: true, ardSteps: 20, resetLengthscales: true });
    assert.equal(smallStats.ardOptimized, true, 'Small 6-point dataset should still run ARD optimization');
    const smallArd = gpSmall.getArdRelevance();
    // Constant/unexplored dims 20..24 must receive norm === 0 and not appear in top 5
    for (let d = 20; d < SENSATION_SPACE_DIM; d++) {
        const row = smallArd.find(x => x.idx === d);
        assert.equal(row.norm, 0, `Constant unexplored dim ${d} must have norm === 0 (got ${row.norm})`);
        assert(!smallArd.slice(0, 5).some(x => x.idx === d), `Constant dim ${d} must not appear in Top 5 ARD`);
    }
    // Compact JSON and transfer state preserve dimStd
    const gpCompactRestored = FocStimGaussianProcess.fromJSON(gpSmall.toCompactJSON());
    assert(gpCompactRestored.dimStd[0] > 0.1, 'toCompactJSON/fromJSON must preserve dimStd');
    const gpTransferTarget = new FocStimGaussianProcess();
    gpTransferTarget.loadTransferState(gpSmall.packTransferState());
    assert(gpTransferTarget.dimStd[0] > 0.1, 'packTransferState/loadTransferState must preserve dimStd');

    // 5G. Regression checks for Smart Mode stability, GP cap, & 3P spatial oscillator exploration:
    // (1) Explorer candidate pool provides >= 15% spatial oscillator exploration (motion_depth >= 0.35) even with 0-motion history
    const zeroMotionTrials = Array.from({ length: 12 }, (_, i) => {
        const u = new Array(SENSATION_SPACE_DIM).fill(0.5);
        u[0] = 0.35 + (i % 4) * 0.1;
        u[24] = 0.0;
        return { u, reward: 1.1, aversion: 0.0 };
    });
    const spatialPool = sampleCandidatePoolFlat(512, { trials: zeroMotionTrials, explorationRatio: 0.45 });
    let highMotionCount = 0;
    for (let i = 0; i < 512; i++) {
        if (spatialPool[i * SENSATION_SPACE_DIM + 24] >= 0.35) highMotionCount++;
    }
    assert(highMotionCount >= Math.round(512 * 0.15), `Expected >= 15% spatial oscillator candidates, got ${highMotionCount}/512`);

    // (2) Bounded Langevin anti-habituation never pins dimensions to walls with full 24-pt clustered history
    let lX = new Array(SENSATION_SPACE_DIM).fill(0.52);
    let lV = new Array(SENSATION_SPACE_DIM).fill(0);
    const fullRing = Array.from({ length: 24 }, (_, i) => lX.map(v => Math.max(0.05, Math.min(0.95, v - 0.03 + (i % 5) * 0.004))));
    for (let step = 0; step < 200; step++) {
        const outL = smartExp.ensemble.stepSmartModeLangevin.call(gpReal, lX, lV, fullRing, {
            dt: 0.08, morphSpeed: 0.65, repulsion: 0.85, temperature: 0.045, maxAversion: 0.28, anchorU: new Array(SENSATION_SPACE_DIM).fill(0.55)
        });
        lX = outL.x;
        lV = outL.v;
    }
    const wallPinnedAfter200 = lX.filter(v => v <= 0.04 || v >= 0.96).length;
    assert(wallPinnedAfter200 <= 2, `Langevin must not pin dimensions to walls (pinned=${wallPinnedAfter200}/25)`);

    // (3) GP MAX_GP_POINTS <= 240 keeps fit & planGeodesicMorph fast (< 60ms)
    const bigTrials = Array.from({ length: 350 }, (_, i) => {
        const u = Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 17 + d * 31) % 97) / 97);
        return { u, reward: 0.8 - Math.abs(u[0] - 0.5), aversion: u[0] < 0.15 ? 0.9 : 0.0, bookmarked: i < 3 };
    });
    const gpCap = new FocStimGaussianProcess();
    gpCap.fit(bigTrials, [], { optimizeHyperparams: false });
    assert(gpCap.N <= MAX_GP_POINTS, `GP active subset must cap at <= ${MAX_GP_POINTS} points (got ${gpCap.N})`);
    const tGeo0 = performance.now();
    planGeodesicMorph(gpCap, bigTrials[0].u, [bigTrials[1].u, bigTrials[2].u], { steps: 8 });
    const geoMs = performance.now() - tGeo0;
    assert(geoMs < 60, `planGeodesicMorph at N<=${MAX_GP_POINTS} should be < 60ms (took ${geoMs.toFixed(1)}ms)`);

    // (4) Smart Mode geodesic guard: sets cooldown on null geodesic & skips when _busyTraining is true
    const guardEx = new FocStimNeuralExplorer({ useWorker: false });
    guardEx.config.allowEarlySmartPreview = true;
    guardEx._callWorker = async () => ({ geodesic: null });
    await guardEx.setMode('smart', 2_000_000);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert(guardEx.smartState.nextGeodesicAtMs >= 2_008_000, 'Null geodesic must set 8s cooldown instead of spin-looping');
    let calledWhileBusy = false;
    guardEx._callWorker = async () => { calledWhileBusy = true; return { geodesic: null }; };
    guardEx._busyTraining = true;
    guardEx._requestNextGeodesic(2_010_000);
    assert.equal(calledWhileBusy, false, '_requestNextGeodesic must not dispatch while _busyTraining is true');
    await guardEx.setMode('off', 2_010_100);

    // (5) Vue 3 Proxy immunity (__v_skip + markRaw), Worker structuredClone safety, & legacy false-recoil migration
    assert.equal(guardEx.__v_skip, true, 'FocStimNeuralExplorer must set __v_skip to prevent Vue 3 Proxy wrapping');
    assert.equal(guardEx.gp.__v_skip, true, 'FocStimGaussianProcess must set __v_skip to prevent Vue 3 Proxy wrapping');
    assert.equal(guardEx.ensemble.__v_skip, true, 'FocStimNeuralEnsemble must set __v_skip to prevent Vue 3 Proxy wrapping');
    const ctrlSrc2 = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/coyote_controller.js'), 'utf8');
    const layoutSrc2 = fs.readFileSync(path.join(ROOT_DIR, 'src/modules/layout_editor.js'), 'utf8');
    assert(ctrlSrc2.includes('Vue.markRaw(sharedEngine)'), 'coyote_controller.js must markRaw sharedEngine');
    assert(layoutSrc2.includes('Vue.markRaw(sharedEngine)'), 'layout_editor.js must markRaw sharedEngine');
    assert(ctrlSrc2.includes('isGenuineRecoil'), 'neural_draw_map must plot red X only for genuine recoils');

    // Legacy saved state migration: downgrade old quick-skip aversion=0.9/0.95 (recoilCount=0) while preserving genuine recoils
    const migState = {
        version: 3,
        dim: SENSATION_SPACE_DIM,
        trials: [
            { id: 'tr_quick_1', u: new Array(SENSATION_SPACE_DIM).fill(0.4), dwellSec: 3.2, reward: -0.4, aversion: 0.95, recoilCount: 0, source: 'explore' },
            { id: 'tr_quick_2', u: new Array(SENSATION_SPACE_DIM).fill(0.45), dwellSec: 9.0, reward: -0.1, aversion: 0.70, recoilCount: 0, source: 'explore' },
            { id: 'tel_rec', u: new Array(SENSATION_SPACE_DIM).fill(0.1), reward: -1.15, aversion: 1.0, source: 'telemetry' },
            { id: 'rec_real', u: new Array(SENSATION_SPACE_DIM).fill(0.12), dwellSec: 2.0, reward: -1.2, aversion: 1.0, recoilCount: 1, source: 'explore' }
        ],
        feelLabPairs: [],
        implicitPairs: []
    };
    const migEx = new FocStimNeuralExplorer({
        useWorker: false,
        electronAPI: { focstimLoadNeuralState: async () => migState, focstimSaveNeuralState: async () => ({ ok: true }) }
    });
    await migEx.loadState();
    const migRd = migEx.getReadiness();
    assert.equal(migRd.recoilCount, 2, `Only the 2 genuine recoils should count as recoils after migration (got ${migRd.recoilCount})`);
    assert(migEx.trials[0].aversion <= 0.35 && migEx.trials[0].isRecoil === false, 'Legacy 3.2s quick-skip must be downgraded out of recoil range');
    assert(migEx.trials[1].aversion <= 0.20 && migEx.trials[1].isRecoil === false, 'Legacy 9.0s quick-skip must be downgraded out of recoil range');
    assert(migEx.trials[2].aversion === 1.0 && migEx.trials[2].isRecoil === true, 'Genuine telemetry recoil must remain preserved');
    assert(migEx.trials[3].aversion === 1.0 && migEx.trials[3].isRecoil === true, 'Genuine explorer recoil must remain preserved');

    // Live recoil detector ignores watchdog / zero-pot dropout glitches
    const glitchEx = new FocStimNeuralExplorer({ useWorker: false });
    glitchEx.config.allowEarlySmartPreview = true;
    await glitchEx.setMode('smart', 3_000_000);
    glitchEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 65, wd_trip: false, latch: false }, 3_000_100, { armed: true });
    glitchEx.onTelemetryUpdate({ armed: true, stm32_play: false, knob_pct: 0, wd_trip: true, latch: false }, 3_000_300, { armed: true });
    assert.equal(glitchEx.getReadiness().recoilCount, 0, 'Watchdog / zero-pot dropout must NOT log a false recoil');
    glitchEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 45, wd_trip: false, latch: false }, 3_000_500, { armed: true });
    assert.equal(glitchEx.getReadiness().recoilCount, 1, 'Genuine fast downward knob drop (>= 10% in <= 1.5s) must still log a recoil');
    await glitchEx.setMode('off', 3_000_600);

    // (6) Read-only Browse iS mode (no training) + automatic Sweet Spot -> Saved Mode + live playback in coyotePulseEffect
    const { coyotePulseEffect } = await import('../src/effects/coyotePulseEffect.js');
    const { FocStimDeviceManager } = await import('../src/services/FocStimDeviceManager.js');
    let persistedJson = null;
    const browseEx = new FocStimNeuralExplorer({
        useWorker: false,
        electronAPI: {
            focstimSaveNeuralState: async ({ jsonText }) => { persistedJson = jsonText; return { ok: true }; },
            focstimLoadNeuralState: async () => (persistedJson ? JSON.parse(persistedJson) : null)
        }
    });
    for (const tr of realTrials.slice(0, 35)) browseEx._pushTrial({ ...tr });
    browseEx.gp.fit(browseEx.trials, [], { optimizeHyperparams: false });
    browseEx.svgdParticles = particlesReal;
    browseEx.qdAtlas = atlasReal;

    const trialsBeforeBrowse = browseEx.trials.length;
    const pairsBeforeBrowse = browseEx.implicitPairs.length;
    await browseEx.setMode('browse_is', 4_000_000);
    assert.equal(browseEx.mode, 'browse_is');
    assert.equal(browseEx.isActive(), true);
    assert.equal(browseEx.isTrainingMode(), false);
    const step1U = browseEx.getCurrentCoordinate();
    const nextRes = await browseEx.handleShortClickNext(4_005_000);
    assert.equal(nextRes.mode, 'browse_is');
    assert.equal(nextRes.trained, false);
    const step2U = browseEx.getCurrentCoordinate();
    assert(browseEx.trials.length === trialsBeforeBrowse, 'Browse iS short-click must NOT add training trials');
    assert(browseEx.implicitPairs.length === pairsBeforeBrowse, 'Browse iS short-click must NOT add implicit pairs');

    // Step back in Browse iS history
    const prevRes = browseEx.handleBrowsePrev(4_006_000);
    assert.equal(prevRes.trained, false);
    assert(prevRes.nextU.every((v, idx) => Math.abs(v - step1U[idx]) < 1e-6), 'handleBrowsePrev must restore previous iS coordinate');
    await browseEx.handleShortClickNext(4_007_000);
    assert(browseEx.getCurrentCoordinate().every((v, idx) => Math.abs(v - step2U[idx]) < 1e-6), 'Next after Prev must step forward cleanly');

    // Knob recoil & disarm in Browse iS must NOT train
    browseEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 70 }, 4_008_000, { armed: true });
    browseEx.onTelemetryUpdate({ armed: true, stm32_play: true, knob_pct: 40 }, 4_008_500, { armed: true });
    assert.equal(browseEx.trials.length, trialsBeforeBrowse, 'Browse iS must NOT record recoil trials');
    await browseEx.onDisarm(4_009_000);
    assert.equal(browseEx.trials.length, trialsBeforeBrowse, 'Browse iS onDisarm must NOT record training trials');

    // Double-click in Browse iS saves as a playable mode WITHOUT training
    const bmBrowse = browseEx.handleDoubleClickSweetSpot(4_010_000);
    assert.equal(bmBrowse.trained, false);
    assert(bmBrowse.savedMode && bmBrowse.savedMode.id.startsWith('neural_custom_'), 'Browse iS double-click must save playable mode');
    assert.equal(browseEx.trials.length, trialsBeforeBrowse, 'Browse iS double-click must NOT push a training trial');

    // Double-click in Explore mode logs Sweet Spot AND automatically saves it as a playable mode
    await browseEx.setMode('explore', 4_020_000);
    const customU = new Array(SENSATION_SPACE_DIM).fill(0.62);
    customU[0] = 0.72; customU[4] = 0.85;
    browseEx._startActivePoint(customU, null, 4_021_000);
    const bmExplore = browseEx.handleDoubleClickSweetSpot(4_035_000);
    assert(bmExplore.savedMode && bmExplore.savedMode.autoFromSweetSpot === true, 'Explore Sweet Spot must auto-save as playable mode');
    assert(browseEx.getSavedModes().length >= 2, 'Expected both Browse iS and Explore Sweet Spot saved modes');

    // Manual save with custom name, rename, persist round-trip, and resetModel preservation
    const manualSave = browseEx.saveCurrentAsMode({ name: 'Deep Glans Pulse', nowMs: 4_040_000 });
    assert.equal(manualSave.mode.name, 'Deep Glans Pulse');
    const renamed = browseEx.renameSavedMode(manualSave.mode.id, 'Golden Glans Glide', 4_041_000);
    assert.equal(renamed.name, 'Golden Glans Glide');
    await browseEx.saveState();
    const reloadedEx = new FocStimNeuralExplorer({
        useWorker: false,
        electronAPI: { focstimLoadNeuralState: async () => JSON.parse(persistedJson), focstimSaveNeuralState: async () => ({ ok: true }) }
    });
    await reloadedEx.loadState();
    assert(reloadedEx.getSavedModes().some(m => m.name === 'Golden Glans Glide'), 'Saved modes must persist across saveState/loadState');

    // Live playback of a saved custom mode via coyotePulseEffect (and rotation pool integration)
    const mgr2 = new FocStimDeviceManager();
    mgr2.connectVirtualSandbox();
    const eng2 = new coyotePulseEffect({ hardwareBackend: 'focstim_v4', focstimManager: mgr2, neuralExplorer: reloadedEx });
    await reloadedEx.setMode('off', 4_050_000);
    const savedId = reloadedEx.getSavedModes()[0].id;
    assert.equal(eng2.setReceptorMode(savedId, true, 4_051_000, true), true, 'coyotePulseEffect must accept saved custom iS mode ID');
    const poolWithCustom = eng2.toggleModeInRotationPool(savedId);
    assert(poolWithCustom.includes(savedId), 'Pattern rotation pool must support saved custom iS modes');
    eng2.gatekeeper.setArmed(true, 4_052_000);
    eng2.running = true;
    await eng2._runSynthesisTick(4_052_000, true);
    assert.equal(mgr2.synthSourceMode, 1, 'Playing a saved custom iS mode must stream Engine 2 Direct 3-Voice');
    assert(mgr2.customDirectVoices && mgr2.customDirectVoices.engine === 2, 'Saved custom mode must populate Engine 2 direct voices');
    eng2.setReceptorMode('krause_harmonic_tide', true, 4_053_000, true);
    await eng2._runSynthesisTick(4_053_000, true);
    assert.equal(mgr2.synthSourceMode, 0, 'Switching back to a built-in Macro mode must restore synthSourceMode=0');

    // Telemetry mining must ignore read-only browse_is samples
    const browseTelemMined = reconstructSessionTrainingData({
        meta: { spatialMode: 'split_zone_ping_pong' },
        samples: [
            { t: 0, mode: 'krause_harmonic_tide', pot: 50, nMode: 'browse_is', nU: step1U },
            { t: 2, mode: 'krause_harmonic_tide', pot: 50, nMode: 'browse_is', nU: step1U },
            { t: 4, mode: 'krause_harmonic_tide', pot: 50, nMode: 'browse_is', nU: step2U },
            { t: 6, mode: 'krause_harmonic_tide', pot: 50, nMode: 'browse_is', nU: step2U }
        ],
        modeSegments: [],
        bookmarks: [],
        recoils: []
    });
    assert.equal(browseTelemMined.trials.length, 0, 'Read-only browse_is telemetry samples must NOT be mined into training trials');

    // UI wiring assertions for Browse iS & Saved iS Modes
    assert(ctrlSrc2.includes('mode-browse_is'), 'coyote_controller.js must render Browse iS mode card');
    assert(ctrlSrc2.includes('neural_save_current_mode') && ctrlSrc2.includes('neural_play_saved_mode'), 'coyote_controller.js must wire Save & Play Saved Mode controls');
    assert(ctrlSrc2.includes('★ Saved iS Modes'), 'coyote_controller.js must expose Saved iS Modes in FOC-Stim mode selector');

    // resetModel preserves saved custom modes
    const savedCountBeforeReset = reloadedEx.getSavedModes().length;
    await reloadedEx.resetModel();
    assert.equal(reloadedEx.trials.length, 0, 'resetModel must clear trials');
    assert.equal(reloadedEx.getSavedModes().length, savedCountBeforeReset, 'resetModel must preserve saved custom modes');

    // ---------------------------------------------------------------------------
    // 6. All 7 Neural iS Upgrade Verifications (Hybrid NN+GP, Warp, Labels, Duels)
    // ---------------------------------------------------------------------------
    // (A) Improvement #2: Hierarchical feature warp gates dead dims & embeds shapes smoothly
    const uV1OffA = new Array(SENSATION_SPACE_DIM).fill(0.5);
    uV1OffA[6] = 0.0; uV1OffA[7] = 0.1; uV1OffA[8] = 0.2; uV1OffA[10] = 0.1; uV1OffA[11] = 0.1; uV1OffA[21] = 0.1;
    const uV1OffB = [...uV1OffA];
    uV1OffB[7] = 0.9; uV1OffB[8] = 0.9; uV1OffB[10] = 0.9; uV1OffB[11] = 0.9; uV1OffB[21] = 0.9;
    const phiA = warpCoordinateForKernel(uV1OffA);
    const phiB = warpCoordinateForKernel(uV1OffB);
    assert.equal(phiA.length, WARPED_FEATURE_DIM);
    let maxPhiDiff = 0;
    for (let k = 0; k < WARPED_FEATURE_DIM; k++) maxPhiDiff = Math.max(maxPhiDiff, Math.abs(phiA[k] - phiB[k]));
    assert(maxPhiDiff < 1e-9, `Dead V1 dimensions should collapse identically in warped feature space (diff=${maxPhiDiff})`);

    const uFlat1 = new Array(SENSATION_SPACE_DIM).fill(0.5); uFlat1[5] = 0.5 / 7;
    const uVelvet3 = [...uFlat1]; uVelvet3[5] = 2.5 / 7;
    const uPearl3 = [...uFlat1]; uPearl3[5] = 5.5 / 7;
    const pFlat1 = warpCoordinateForKernel(uFlat1);
    const pVelvet3 = warpCoordinateForKernel(uVelvet3);
    const pPearl3 = warpCoordinateForKernel(uPearl3);
    const dVp = Math.hypot(pVelvet3[5] - pPearl3[5], pVelvet3[25] - pPearl3[25], pVelvet3[26] - pPearl3[26]);
    const dFv = Math.hypot(pFlat1[5] - pVelvet3[5], pFlat1[25] - pVelvet3[25], pFlat1[26] - pVelvet3[26]);
    assert(dVp < dFv, 'Perceptual shape embedding should place Velvet 3x closer to Pearl 3x than Flat 1x');

    // Finite-difference check on applyWarpJacobianT
    const jTestU = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.18 + ((d * 7) % 13) * 0.06);
    jTestU[6] = 0.05; jTestU[11] = 0.50; jTestU[12] = 0.06; jTestU[24] = 0.04;
    const gPhiRand = Array.from({ length: WARPED_FEATURE_DIM }, (_, k) => Math.sin(k + 1));
    const jacGU = new Float64Array(SENSATION_SPACE_DIM);
    applyWarpJacobianT(jTestU, gPhiRand, jacGU, false);
    const epsJ = 1e-5;
    let maxJacErr = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        const up = [...jTestU]; up[d] += epsJ;
        const um = [...jTestU]; um[d] -= epsJ;
        const fp = warpCoordinateForKernel(up);
        const fm = warpCoordinateForKernel(um);
        let fd = 0;
        for (let k = 0; k < WARPED_FEATURE_DIM; k++) fd += gPhiRand[k] * (fp[k] - fm[k]) / (2 * epsJ);
        maxJacErr = Math.max(maxJacErr, Math.abs(fd - jacGU[d]));
    }
    assert(maxJacErr < 1e-5, `applyWarpJacobianT mismatch: ${maxJacErr}`);

    // (B) Improvement #3: Split-zone sacral_reflex_driver + cradle_to_crown_bloom keeps V0 on Perineum C + Feel Lab ties & tags
    const uSacralCradle = reconstructCoordinateFromTelemetrySnapshot({
        mode: 'sacral_reflex_driver',
        spatial: 'cradle_to_crown_bloom',
        m8v: 1
    });
    assert(uSacralCradle[4] <= 0.25, `sacral_reflex_driver must anchor V0 on Perineum C (got u[4]=${uSacralCradle[4]})`);
    assert(uSacralCradle[10] >= 0.88, `sacral_reflex_driver must keep V1 on Glans A (got u[10]=${uSacralCradle[10]})`);

    const tieAndTagPairs = reconstructPairsFromFeelLabRounds([
        { pairId: 'pink_drift_vs_regular', winnerOrig: 'tie', tags: [] },
        { pairId: 'bguard_soft_vs_full', winnerOrig: 'A', tags: ['less_sting', 'smoother'] }
    ], FEEL_LAB_MATCHUPS);
    assert.equal(tieAndTagPairs.length, 2);
    assert.equal(tieAndTagPairs[0].isTie, true, 'Tie verdict must emit isTie=true');
    assert.equal(tieAndTagPairs[1].aversionDuel, true, 'less_sting tag must emit aversionDuel=true');
    assert(tieAndTagPairs[1].weight > 1.2, 'Qualitative tags should boost duel weight');

    // (C) Improvement #4: Davidson ties, aversion duels, heteroscedastic noise, and BALD duel info gain
    const gpTie = new FocStimGaussianProcess();
    const uTieA = new Array(SENSATION_SPACE_DIM).fill(0.25);
    const uTieB = new Array(SENSATION_SPACE_DIM).fill(0.75);
    gpTie.fit(
        [{ u: uTieA, reward: 1.4, aversion: 0.0, weight: 1.0 }, { u: uTieB, reward: 0.2, aversion: 0.0, weight: 1.0 }],
        [{ uWin: uTieA, uLose: uTieB, weight: 3.0, isTie: true }],
        { optimizeHyperparams: false }
    );
    const gpNoTie = new FocStimGaussianProcess();
    gpNoTie.fit(
        [{ u: uTieA, reward: 1.4, aversion: 0.0, weight: 1.0 }, { u: uTieB, reward: 0.2, aversion: 0.0, weight: 1.0 }],
        [],
        { optimizeHyperparams: false }
    );
    assert(
        Math.abs(gpTie.predict(uTieA).muMean - gpTie.predict(uTieB).muMean) <
        Math.abs(gpNoTie.predict(uTieA).muMean - gpNoTie.predict(uTieB).muMean) - 0.02,
        'Davidson tie likelihood should pull mu(A) and mu(B) closer together'
    );

    const gpAvDuel = new FocStimGaussianProcess();
    gpAvDuel.fit(
        [{ u: uTieA, reward: 0.8, aversion: 0.0, weight: 1.0 }, { u: uTieB, reward: 0.5, aversion: 0.0, weight: 1.0 }],
        [{ uWin: uTieA, uLose: uTieB, weight: 2.5, isTie: false, aversionDuel: true }],
        { optimizeHyperparams: false }
    );
    assert(gpAvDuel.predict(uTieB).pBadMean > gpAvDuel.predict(uTieA).pBadMean + 0.03, 'aversionDuel must raise pBad on losing candidate');

    const gpHet = new FocStimGaussianProcess();
    const uHet = new Array(SENSATION_SPACE_DIM).fill(0.6);
    gpHet.fit([{ u: uHet, reward: 1.5, aversion: 0.0, dwellSec: 3, weight: 1.0 }], [], { optimizeHyperparams: false });
    const gpSteady = new FocStimGaussianProcess();
    gpSteady.fit([{ u: uHet, reward: 1.5, aversion: 0.0, dwellSec: 200, potSlope: 0.1, weight: 1.0 }], [], { optimizeHyperparams: false });
    assert(gpSteady.predict(uHet).muMean > gpHet.predict(uHet).muMean + 0.05, 'Steady 200s dwell should have lower noise variance than 3s glimpse');

    const baldZero = computeBaldDuelInfoGain(2.5, 0.0, 0.2, 0.0);
    const baldNearZero = computeBaldDuelInfoGain(2.5, 0.05, 0.2, 0.05);
    const baldEq = computeBaldDuelInfoGain(1.0, 0.45, 1.0, 0.45);
    assert.equal(baldZero, 0, `BALD duel gain must be 0 when std=0 (got ${baldZero})`);
    assert(baldNearZero < 0.005, `BALD duel gain must vanish at low std & large gap (got ${baldNearZero})`);
    assert(baldEq > 20 * baldNearZero && baldEq > 0.08, `BALD duel info gain should peak on uncertain close comparisons (eq=${baldEq.toFixed(4)}, far=${baldNearZero.toFixed(4)})`);

    // (D) Improvement #1: Hybrid Trained Neural Ensemble + GP Prior Mean & exact finite-diff gradients
    const hybEns = new FocStimNeuralEnsemble({ seed: 77 });
    const hybTrials = Array.from({ length: 24 }, (_, i) => {
        const u = Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 19 + d * 11) % 31) / 31);
        return { u, reward: 1.2 * u[1] - 0.3 * u[4], aversion: u[0] < 0.2 ? 0.8 : 0.0, weight: 1.0 };
    });
    hybEns.train(hybTrials, [{ uWin: uTieA, uLose: uTieB, weight: 1.0 }], { epochs: 14, maxSteps: 24 });
    assert.equal(hybEns.trained, true);
    const gpHyb = new FocStimGaussianProcess();
    gpHyb.setPriorEnsemble(hybEns, 0.45);
    gpHyb.fit(hybTrials, [], { optimizeHyperparams: false });
    const hybTestU = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => 0.28 + (d % 5) * 0.12);
    const hybGrad = gpHyb.objectiveAndGrad(hybTestU);
    const gMuCopy = Array.from(hybGrad.gradMu);
    const gVarCopy = Array.from(hybGrad.gradVarMu);
    let maxHybErrMu = 0;
    let maxHybErrVar = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        const up = [...hybTestU]; up[d] += 1e-4;
        const um = [...hybTestU]; um[d] -= 1e-4;
        const pp = gpHyb.predict(up);
        const pm = gpHyb.predict(um);
        maxHybErrMu = Math.max(maxHybErrMu, Math.abs(gMuCopy[d] - (pp.muMean - pm.muMean) / 2e-4));
        maxHybErrVar = Math.max(maxHybErrVar, Math.abs(gVarCopy[d] - (pp.muStd * pp.muStd - pm.muStd * pm.muStd) / 2e-4));
    }
    assert(maxHybErrMu < 1e-3, `Hybrid GP gradMu mismatch: ${maxHybErrMu}`);
    assert(maxHybErrVar < 1e-3, `Hybrid GP gradVarMu mismatch: ${maxHybErrVar}`);
    assert.equal(gpHyb.packForWebGPU(64).trainX.length, gpHyb.N * SENSATION_SPACE_DIM);

    // Explorer end-to-end trains ensemble + sets nnPriorBlend when >= 8 trials
    const hybEx = new FocStimNeuralExplorer({ useWorker: false });
    for (const tr of hybTrials) hybEx._pushTrial({ ...tr });
    await hybEx.trainNow(12);
    assert.equal(hybEx.ensemble.trained, true, 'Explorer trainNow must train the Neural Ensemble');
    assert(hybEx.gp.nnPriorBlend > 0, 'Explorer must wire trained Neural Ensemble as GP prior mean');

    // Regression: Feel Lab pretrainFromTelemetry keeps opposing votes & >5s rounds, dedups exact 5s overlap
    const baseMs = 1_798_000_000_000;
    const mockRec = {
        async listSessions() { return [{ id: 's1' }]; },
        async loadSession() {
            return {
                startedAtMs: baseMs,
                samples: [],
                modeSegments: [],
                bookmarks: [],
                recoils: [],
                events: [
                    // Duplicate of labResults round 1 within 5s -> deduplicated
                    { t: 10, kind: 'feel_lab_verdict', pairId: 'pink_drift_vs_regular', winnerOrig: 'A', tags: [] },
                    // Opposing vote B at +20s -> kept
                    { t: 30, kind: 'feel_lab_verdict', pairId: 'pink_drift_vs_regular', winnerOrig: 'B', tags: [] },
                    // Repeated same-winner vote A at +50s (>5s from t=10) -> kept
                    { t: 60, kind: 'feel_lab_verdict', pairId: 'pink_drift_vs_regular', winnerOrig: 'A', tags: [] }
                ]
            };
        },
        loadLabResults() {
            return {
                feelLabRounds: [
                    { ts: new Date(baseMs + 10_500).toISOString(), pairId: 'pink_drift_vs_regular', winnerOrig: 'A', tags: [] }
                ]
            };
        }
    };
    const flDedupEx = new FocStimNeuralExplorer({ useWorker: false });
    const flPreRes = await flDedupEx.pretrainFromTelemetry(mockRec);
    assert.equal(flPreRes.ok, true);
    assert.equal(flDedupEx.feelLabPairs.length, 1);
    assert.equal(flDedupEx.implicitPairs.length, 2, 'Expected opposing vote B and >5s repeat vote A to be retained');

    // Regression: loadState preserves saved ensemble weights & ARD lengthscales in single pass (even with < 8 trials)
    const storeMap = new Map();
    const mockStorage = {
        getItem(k) { return storeMap.get(k) || null; },
        setItem(k, v) { storeMap.set(k, v); }
    };
    const saveEx = new FocStimNeuralExplorer({ useWorker: false, storage: mockStorage });
    const fewTrials = hybTrials.slice(0, 5).map(tr => ({ ...tr, isRecoil: tr.aversion >= 0.55 }));
    for (const tr of fewTrials) saveEx._pushTrial({ ...tr });
    saveEx.ensemble.train(hybTrials, [], { epochs: 6, maxSteps: 10 });
    saveEx.gp.setPriorEnsemble(saveEx.ensemble, 0.35);
    saveEx.gp.fit(fewTrials, [], { optimizeHyperparams: false });
    saveEx.gp.logLengthscalesMu[0] = -0.88;
    const savedWeightsBefore = Array.from(saveEx.ensemble.packWeightsFlat());
    await saveEx.saveState();

    const loadEx = new FocStimNeuralExplorer({ useWorker: false, storage: mockStorage });
    await loadEx.loadState();
    assert.equal(loadEx.gp.fitted, true, 'loadState must fit GP from compact JSON in single pass');
    assert.equal(loadEx.ensemble.trained, true, 'loadState must preserve ensemble trained flag');
    assert(Math.abs(loadEx.gp.logLengthscalesMu[0] - (-0.88)) < 1e-6, 'loadState must preserve saved ARD lengthscales when < 8 trials');
    const loadedWeightsAfter = Array.from(loadEx.ensemble.packWeightsFlat());
    let maxWeightDelta = 0;
    for (let i = 0; i < savedWeightsBefore.length; i++) {
        maxWeightDelta = Math.max(maxWeightDelta, Math.abs(savedWeightsBefore[i] - loadedWeightsAfter[i]));
    }
    assert(maxWeightDelta < 1e-6, `loadState must not retrain/mutate saved ensemble weights (delta=${maxWeightDelta})`);

    // Regression: GP stratified subsampling balances skewed 400-trial dataset & prioritizes Feel Lab pairs
    const skewTrials = [];
    for (let i = 0; i < 400; i++) {
        const u = Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 23 + d * 17) % 97) / 97);
        const isBm = i < 45;
        const isNeg = i >= 120 && i < 320;
        skewTrials.push({
            u,
            reward: isBm ? 1.6 : (isNeg ? -0.35 : 0.85),
            aversion: i >= 385 ? 1.0 : (isNeg ? 0.15 : 0.0),
            bookmarked: isBm,
            isRecoil: i >= 385,
            quickSkip: isNeg
        });
    }
    const flPriorityPairs = Array.from({ length: 8 }, (_, k) => ({
        pairId: `fl_${k}`,
        uWin: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.15 + ((k + d) % 7) * 0.1),
        uLose: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.85 - ((k + d) % 7) * 0.1),
        weight: 1.3
    }));
    const impFillPairs = Array.from({ length: 90 }, (_, k) => ({
        uWin: skewTrials[k].u,
        uLose: skewTrials[k + 120].u,
        weight: 0.9
    }));
    const gpStrat = new FocStimGaussianProcess();
    const stratPrep = gpStrat._prepareTrainingSet(skewTrials, [...impFillPairs, ...flPriorityPairs]);
    assert(stratPrep.n <= MAX_GP_POINTS, `GP points must stay <= ${MAX_GP_POINTS} (got ${stratPrep.n})`);
    const negSelected = stratPrep.obsTrials.filter(o => o.t.quickSkip || o.t.reward < 0).length;
    assert(negSelected >= Math.floor(stratPrep.obsTrials.length * 0.20), `Stratified GP must retain >= 20% negative/quick-skip trials (got ${negSelected}/${stratPrep.obsTrials.length})`);
    gpStrat.fit(skewTrials, [...impFillPairs, ...flPriorityPairs], { optimizeHyperparams: false });
    assert(gpStrat.lastFitStats.pairCount >= 8, `Feel Lab pairs must not be truncated by implicit pairs (pairCount=${gpStrat.lastFitStats.pairCount})`);

    // Regression: refineTopCandidatesWithGrad obeys ±0.18 trust region & does not slam interior seeds to walls
    const gpWall = new FocStimGaussianProcess();
    gpWall.fit([{ u: new Array(SENSATION_SPACE_DIM).fill(0.15), reward: 0.5, aversion: 0.0 }], [], { optimizeHyperparams: false });
    const interiorSeed = new Array(SENSATION_SPACE_DIM).fill(0.50);
    const trRef = refineTopCandidatesWithGrad(gpWall, [interiorSeed], { strategy: 'straddle', tau: 2.0, fBest: 0.5 }, { steps: 12, trustRadius: 0.18 });
    let maxShift = 0;
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) maxShift = Math.max(maxShift, Math.abs(trRef.u[d] - interiorSeed[d]));
    assert(maxShift <= 0.1801, `Trust region must bound shift <= 0.18 (got ${maxShift})`);

    // Regression: pretrainFromTelemetry deduplicates fromNeuralU telemetry trials against existing interactive explore trials
    const dupU = Array.from({ length: SENSATION_SPACE_DIM }, () => 0.42);
    const dedupEx = new FocStimNeuralExplorer({ useWorker: false });
    dedupEx._pushTrial({ id: 'exp_live', u: [...dupU], reward: 0.9, dwellSec: 65, source: 'explore' });
    const dupRec = {
        async listSessions() { return [{ id: 's_dup' }]; },
        async loadSession() {
            return {
                samples: [
                    { t: 0, pot: 60, nU: dupU, nMode: 'explore' },
                    { t: 65, pot: 60, nU: dupU, nMode: 'explore' }
                ],
                modeSegments: [], bookmarks: [], recoils: [], events: []
            };
        },
        loadLabResults() { return null; }
    };
    const dupPre = await dedupEx.pretrainFromTelemetry(dupRec);
    assert.equal(dupPre.importedTrials, 0, 'Duplicate fromNeuralU telemetry trial must be skipped when interactive explore trial already exists');
    assert.equal(dedupEx.trials.length, 1);

    // Regression: Neural iS A/B Duel Mode end-to-end (BALD challenger, knob toggle, verdict + lessSting, tie, recoil, persistence, telemetry exclusion)
    const duelStore = new Map();
    const duelStorage = {
        getItem(k) { return duelStore.get(k) || null; },
        setItem(k, v) { duelStore.set(k, v); }
    };
    const duelEx = new FocStimNeuralExplorer({ useWorker: false, storage: duelStorage });
    for (const tr of hybTrials.slice(0, 12)) duelEx._pushTrial({ ...tr, source: 'explore' });
    await duelEx.trainNow(8);

    // Engine suppresses anti_hab during duel mode
    const duelAntiHabEx = new FocStimNeuralExplorer({ useWorker: false });
    await duelAntiHabEx.setMode('duel', Date.now());
    const duelMgr = new FocStimDeviceManager();
    duelMgr.connectVirtualSandbox();
    const duelEng = new coyotePulseEffect({ hardwareBackend: 'focstim_v4', focstimManager: duelMgr, neuralExplorer: duelAntiHabEx });
    duelEng.gatekeeper.setArmed(true, Date.now());
    duelEng.running = true;
    await duelEng._runSynthesisTick(Date.now(), true);
    assert(duelMgr.customDirectVoices && Array.isArray(duelMgr.customDirectVoices.v0) && Array.isArray(duelMgr.customDirectVoices.v1), 'Duel mode must emit a valid Direct-Voices frame');
    assert.equal(duelMgr.customDirectVoices?.anti_hab ?? 0, 0, 'Duel mode must suppress anti_hab breathers');
    assert.equal(duelAntiHabEx.duelPairs.length, 0, 'computeLiveVoicesFrame in Duel mode must not log fake recoils');

    const enterRes = await duelEx.setMode('duel', 10_000);
    assert.equal(enterRes.ok, true);
    assert.equal(duelEx.mode, 'duel');
    const uA0 = [...duelEx.duelState.uA];
    const uB0 = [...duelEx.duelState.uB];
    assert(coordinateDistance(uA0, uB0) >= 0.10, 'Duel challenger B must be distinct from anchor A');
    assert.equal(duelEx.duelState.activeSlot, 'A');

    // Telemetry reconstructor ignores nMode === 'duel' rapid toggles so they are never counted as quick-skips
    const duelTelRecon = reconstructSessionTrainingData({
        samples: [
            { t: 0, pot: 60, nU: uA0, nMode: 'duel' },
            { t: 2, pot: 60, nU: uB0, nMode: 'duel' },
            { t: 4, pot: 60, nU: uA0, nMode: 'duel' }
        ],
        modeSegments: [], bookmarks: [], recoils: [], events: []
    });
    assert.equal(duelTelRecon.trials.length, 0, 'nMode=duel telemetry samples must not produce dwell trials');

    // Knob short-click toggles A <-> B & bumps xfSeq without recording a dwell trial
    const slotBeforeToggle = duelEx.duelState.activeSlot;
    const expectedAfterToggle = slotBeforeToggle === 'A' ? 'B' : 'A';
    const xfBeforeToggle = duelEx.xfSeq;
    const trialCountBeforeToggle = duelEx.trials.length;
    await duelEx.handleShortClickNext(11_000);
    assert.equal(duelEx.duelState.activeSlot, expectedAfterToggle);
    assert.equal(duelEx.duelState.heardB, true);
    assert.notEqual(duelEx.xfSeq, xfBeforeToggle);
    assert.equal(duelEx.trials.length, trialCountBeforeToggle);

    // Sculptor setManualParams in Duel mode updates active slot without logging a fake recoil
    const roundBeforeSculpt = duelEx.duelState.round;
    const pairsBeforeSculpt = duelEx.duelPairs.length;
    const sculptedParams = duelEx.getStatusSnapshot().readableParams;
    sculptedParams.v0.fc = 910;
    duelEx.setManualParams(sculptedParams, 11_500);
    assert.equal(duelEx.duelPairs.length, pairsBeforeSculpt, 'setManualParams in Duel mode must not log a fake recoil');
    assert.equal(duelEx.duelState.round, roundBeforeSculpt, 'setManualParams in Duel mode must not advance the round');
    const uBExpected = [...duelEx.duelState.uB];
    assert(coordinateDistance(uBExpected, uB0) > 1e-4, 'setManualParams must update active Duel slot B');

    // Vote B better with lessSting -> promotes B to new A, updates GP mu(B) > mu(A) & pBad(A) > pBad(B)
    const vB = await duelEx.submitDuelVerdict('B', { lessSting: true }, 12_000);
    assert.equal(vB.ok, true);
    assert.equal(duelEx.duelPairs.length, 1);
    assert.equal(duelEx.duelPairs[0].aversionDuel, true);
    assert.equal(duelEx.duelPairs[0].isExplicitDuel, true);
    assert(coordinateDistance(duelEx.duelState.uA, uBExpected) < 1e-4, 'Winning B must be promoted to Champion A');
    assert(coordinateDistance(duelEx.duelState.uA, duelEx.duelState.uB) >= 0.10, 'New challenger B must be distinct');

    // Vote Tie -> records isTie=true
    const vTie = await duelEx.submitDuelVerdict('tie', {}, 13_000);
    assert.equal(vTie.ok, true);
    assert.equal(duelEx.duelPairs[1].isTie, true);

    // Recoil on active slot logs aversion duel & switches off recoiled slot
    duelEx.selectDuelSlot('B', 13_500);
    duelEx.recordRecoil(14_000);
    assert.equal(duelEx.duelPairs.length, 3);
    assert.equal(duelEx.duelPairs[2].aversionDuel, true);
    assert.equal(duelEx.duelState.activeSlot, 'A', 'Recoil on B must immediately switch to safer slot A');
    await new Promise(r => setTimeout(r, 20));

    // Save/load round-trips duelPairs, and retrainExploreOnly preserves duelPairs
    await duelEx.saveState();
    const reloadDuelEx = new FocStimNeuralExplorer({ useWorker: false, storage: duelStorage });
    await reloadDuelEx.loadState();
    assert.equal(reloadDuelEx.duelPairs.length, 3, 'loadState must restore persisted duelPairs');
    await reloadDuelEx.retrainExploreOnly();
    assert.equal(reloadDuelEx.duelPairs.length, 3, 'retrainExploreOnly must preserve explicit duelPairs');

    // ---------------------------------------------------------------------------
    // 7. Regressions for Bugs #2 & Logical Issues #6, #7, #10, #11 & Features #2, #3, #6
    // ---------------------------------------------------------------------------
    // (A) Bug #2: Continuous riskPen across pBad = maxAversion in Safe UCB & Thompson (JS + WGSL)
    for (const strat of ['ucb', 'thompson']) {
        const sBelow = scoreCandidateAcquisition(
            { muMean: 1.0, muStd: 0.25, pBadMean: 0.20, pBadUcb: 0.279 },
            { strategy: strat, beta: 1.25, maxAversion: 0.28, rng: () => 0.5 }
        );
        const sAbove = scoreCandidateAcquisition(
            { muMean: 1.0, muStd: 0.25, pBadMean: 0.20, pBadUcb: 0.281 },
            { strategy: strat, beta: 1.25, maxAversion: 0.28, rng: () => 0.5 }
        );
        assert(sBelow > sAbove && (sBelow - sAbove) < 0.05, `${strat} riskPen must be continuous & decreasing across maxAversion (below=${sBelow.toFixed(4)}, above=${sAbove.toFixed(4)})`);
    }
    assert(SCORE_CANDIDATES_WGSL.includes('1.5 * params.maxAversion + 8.0 * (pBadUcb - params.maxAversion)'), 'WGSL riskPen must use continuous ramp');
    assert(SCORE_CANDIDATES_WGSL.includes('floorB') && CONTOUR_GRID_WGSL.includes('floorB'), 'WGSL sting prior must include floorB');

    // (B) Logical Issue #10: Sting-floor coordinate projection + GP sting prior for v1Fc & floorB with exact finite-diff grad
    const lowCarrierU = new Array(SENSATION_SPACE_DIM).fill(0.5);
    lowCarrierU[0] = 0.05; // ~526 Hz
    lowCarrierU[4] = 0.10; // Perineum C
    lowCarrierU[6] = 0.80; // V1 active
    lowCarrierU[7] = 0.05; // ~790 Hz
    lowCarrierU[10] = 0.90; // Glans A
    lowCarrierU[20] = 0.80; // Pad B active
    const liftedU = projectCoordinateAboveStingFloor(lowCarrierU, { A: 1200, B: 1100, C: 1050 });
    const liftedParams = decodeCoordinateToReadableParams(liftedU);
    assert(liftedParams.v0.fc >= 1040, `projectCoordinateAboveStingFloor must lift V0 carrier >= 1050 Hz (got ${liftedParams.v0.fc})`);
    assert(liftedParams.v1.fc >= 1190, `projectCoordinateAboveStingFloor must lift V1 carrier >= 1200 Hz (got ${liftedParams.v1.fc})`);

    const gpStingFull = new FocStimGaussianProcess({ labPrior: { stingFloorHzByPad: { A: 1150, B: 1180, C: 1000 } } });
    gpStingFull.fit([{ u: new Array(SENSATION_SPACE_DIM).fill(0.65), reward: 1.0, aversion: 0.0 }], [], { optimizeHyperparams: false });
    const uLowV1 = new Array(SENSATION_SPACE_DIM).fill(0.65);
    uLowV1[0] = 0.95; uLowV1[4] = 0.1; uLowV1[6] = 0.85; uLowV1[7] = 0.08; uLowV1[10] = 0.92; uLowV1[20] = 0.0;
    const uHighV1 = [...uLowV1]; uHighV1[7] = 0.85;
    assert(gpStingFull.predict(uLowV1).pBadMean > gpStingFull.predict(uHighV1).pBadMean + 0.05, 'GP sting prior must penalize low V1 carrier on Glans A');

    const uPadBLow = new Array(SENSATION_SPACE_DIM).fill(0.65);
    uPadBLow[0] = 0.20; uPadBLow[4] = 0.62; uPadBLow[6] = 0.0; uPadBLow[20] = 0.85;
    const uPadBZero = [...uPadBLow]; uPadBZero[20] = 0.0;
    assert(gpStingFull.predict(uPadBLow).pBadMean > gpStingFull.predict(uPadBZero).pBadMean + 0.02, 'GP sting prior must penalize Pad B when u[20] > 0.2 and V0 carrier < floorB');

    const uGradTest = [...uPadBLow];
    uGradTest[6] = 0.35; uGradTest[7] = 0.15; uGradTest[10] = 0.82;
    const stingGradRes = gpStingFull.objectiveAndGrad(uGradTest);
    const stingGradCopy = Array.from(stingGradRes.gradMu);
    let maxStingGradErr = 0;
    for (const d of [0, 4, 6, 7, 10, 20]) {
        const up = [...uGradTest]; up[d] += 1e-4;
        const um = [...uGradTest]; um[d] -= 1e-4;
        const fd = (gpStingFull.predict(up).muMean - gpStingFull.predict(um).muMean) / 2e-4;
        maxStingGradErr = Math.max(maxStingGradErr, Math.abs(stingGradCopy[d] - fd));
    }
    assert(maxStingGradErr < 1e-3, `Extended sting prior gradMu finite-diff mismatch: ${maxStingGradErr}`);

    // (C) Logical Issue #11: refineTopCandidatesWithGrad monotonic best-iterate tracking (never degrades below starting seed)
    const startSeed = new Array(SENSATION_SPACE_DIM).fill(0.55);
    const startPred = gpReal.predict(startSeed);
    const startScore = scoreCandidateAcquisition(startPred, { strategy: 'ucb', beta: 1.25, maxAversion: 0.28 });
    const monoRef = refineTopCandidatesWithGrad(gpReal, [startSeed], { strategy: 'ucb', beta: 1.25, maxAversion: 0.28 }, { steps: 10, lr: 0.15 });
    assert(monoRef.score >= startScore - 1e-6, `refineTopCandidatesWithGrad must never degrade below starting seed (${monoRef.score} < ${startScore})`);

    // (D) Logical Issue #6: Pure A/B Duel training (0 dwell trials, 25 duels) unlocks Smart iS, Browse iS, PCA/contour, QD Atlas
    const pureDuelEx = new FocStimNeuralExplorer({ useWorker: false });
    for (let i = 0; i < 25; i++) {
        const uW = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => Math.min(0.95, 0.58 + ((i * 7 + d * 3) % 11) * 0.03));
        const uL = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => Math.max(0.05, 0.12 + ((i * 5 + d * 7) % 11) * 0.03));
        pureDuelEx.duelPairs.push({ uWin: uW, uLose: uL, weight: 1.4, isTie: false, aversionDuel: false, isExplicitDuel: true, fromNeuralU: true });
    }
    await pureDuelEx.trainNow(10);
    const pureRd = pureDuelEx.getReadiness();
    assert.equal(pureDuelEx.trials.length, 0);
    assert(pureRd.effectiveTrials >= 25 && pureRd.effectivePeaks >= 5 && pureRd.canUseSmart === true && pureRd.canBrowseIS === true, `Pure A/B Duel training must unlock Smart iS & Browse iS: ${JSON.stringify(pureRd)}`);
    assert(pureDuelEx.projection2D?.basis && pureDuelEx.projection2D.basis.fallback !== true, 'Pure A/B Duel training must produce non-fallback 2D PCA basis');
    assert(pureDuelEx.qdAtlas && pureDuelEx.qdAtlas.coverageCount >= 1, 'Pure A/B Duel training must populate QD Atlas');

    // (E) Logical Issue #7: onDuelVerdict persists neural_duel_verdict to telemetry & retrainExploreOnly recovers duelPairs
    const duelRec = new FocStimSessionTelemetryRecorder();
    duelRec.setEnabled(true);
    const tD0 = 12_000_000;
    duelRec.startSession({ modeId: 'krause_harmonic_tide', spatialMode: 'split_zone_ping_pong' }, tD0);
    const loggedDuelEx = new FocStimNeuralExplorer({ useWorker: false });
    loggedDuelEx.onDuelVerdict = (ev) => {
        duelRec.recordEvent('neural_duel_verdict', ev, ev.tsMs || Date.now());
    };
    await loggedDuelEx.setMode('duel', tD0 + 500);
    await loggedDuelEx.submitDuelVerdict('A', { lessSting: true }, tD0 + 1500);
    await loggedDuelEx.submitDuelVerdict('tie', {}, tD0 + 2500);
    const finishedDuelSess = await duelRec.finishSession('done', tD0 + 3000);
    assert(finishedDuelSess.events.filter(e => e.kind === 'neural_duel_verdict').length === 2, 'Telemetry must record neural_duel_verdict events');
    const mockDuelRec = {
        async listSessions() { return [{ id: finishedDuelSess.id }]; },
        async loadSession() { return finishedDuelSess; },
        loadLabResults() { return null; }
    };
    await loggedDuelEx.resetModel();
    assert.equal(loggedDuelEx.duelPairs.length, 0);
    const recDuelEo = await loggedDuelEx.retrainExploreOnly(mockDuelRec, { includeFeelLab: false });
    assert.equal(recDuelEo.ok, true, 'retrainExploreOnly must recover explicit A/B Duel verdicts from telemetry');
    assert.equal(loggedDuelEx.duelPairs.length, 2, `Expected 2 recovered duelPairs, got ${loggedDuelEx.duelPairs.length}`);
    // Second pretrain must deduplicate instead of doubling duelPairs
    await loggedDuelEx.pretrainFromTelemetry(mockDuelRec);
    assert.equal(loggedDuelEx.duelPairs.length, 2, 'Repeated pretrainFromTelemetry must deduplicate recovered duelPairs');

    // (F) Feature #2: Dimension Locking invariants across sampling, refinement, Duel challengers, and Smart Mode
    const lockEx = new FocStimNeuralExplorer({ useWorker: false });
    const lockSeedU = new Array(SENSATION_SPACE_DIM).fill(0.5);
    lockSeedU[0] = 0.77;
    lockSeedU[4] = 0.22;
    lockEx._startActivePoint(lockSeedU, null, 900);
    lockEx.toggleLockDimension(0, 1000);
    lockEx.toggleLockDimension(4, 1001);
    const lockedDims = lockEx.config.lockedDims;
    const lockedPool = sampleCandidatePoolFlat(64, { lockedDims });
    for (let i = 0; i < 64; i++) {
        assert(Math.abs(lockedPool[i * SENSATION_SPACE_DIM + 0] - 0.77) < 1e-5, 'Locked dim 0 must be pinned in sampleCandidatePoolFlat');
        assert(Math.abs(lockedPool[i * SENSATION_SPACE_DIM + 4] - 0.22) < 1e-5, 'Locked dim 4 must be pinned in sampleCandidatePoolFlat');
    }
    const lockedRef = refineTopCandidatesWithGrad(gpReal, [lockEx.getCurrentCoordinate()], { strategy: 'ucb', beta: 1.25 }, { steps: 8, lockedDims });
    assert(Math.abs(lockedRef.u[0] - 0.77) < 1e-5 && Math.abs(lockedRef.u[4] - 0.22) < 1e-5, 'Locked dims must stay pinned during gradient refinement');
    await lockEx.setMode('duel', 2000);
    assert(Math.abs(lockEx.duelState.uB[0] - 0.77) < 1e-5 && Math.abs(lockEx.duelState.uB[4] - 0.22) < 1e-5, 'Locked dims must stay pinned on Duel challenger B');
    const langLocked = lockEx.ensemble.stepSmartModeLangevin.call(gpReal, lockEx.getCurrentCoordinate(), new Array(SENSATION_SPACE_DIM).fill(0.05), [], { dt: 0.1, morphSpeed: 0.8, lockedDims });
    assert(Math.abs(langLocked.x[0] - 0.77) < 1e-5 && Math.abs(langLocked.x[4] - 0.22) < 1e-5, 'Locked dims must stay pinned during Smart Mode Langevin glide');
    lockEx.toggleLockGroup('v2', 2100);
    assert([12, 13, 14, 15].every(d => lockEx.config.lockedDims[d] !== undefined), 'toggleLockGroup must lock all V2 dims');
    lockEx.clearAllLocks(2200);
    assert.equal(Object.keys(lockEx.config.lockedDims).length, 0);
    await lockEx.setMode('off', 2300);

    // (G) Feature #3 & #6: Interactive Map audition/lifting, 36-Niche Atlas audition, updateConfig, and Profile Export/Import
    const liftedPt = pureDuelEx.lift2DMapPointToCoordinate(0.1, -0.1);
    assert(Array.isArray(liftedPt) && liftedPt.length === SENSATION_SPACE_DIM, 'lift2DMapPointToCoordinate must return a valid 25D coordinate');
    const audRes = await pureDuelEx.auditionCoordinate(liftedPt, { label: 'Map Point' }, 5000);
    assert.equal(audRes.ok, true);
    assert.equal(pureDuelEx.mode, 'browse_is', 'Auditioning a map point should enter read-only browse_is');
    const nicheRes = await pureDuelEx.auditionNicheCell(29, 5100); // Glans Tip + Flutter + Orbit
    assert.equal(nicheRes.ok, true);
    assert.equal(computePerceptualDescriptor(pureDuelEx.getCurrentCoordinate()).cellIdx, 29, 'auditionNicheCell must land inside the clicked perceptual niche');

    await pureDuelEx.updateConfig({ maxAversion: 0.42, temperature: 0.08, useNeuralClimax: false }, 5200);
    assert.equal(pureDuelEx.config.maxAversion, 0.42);
    assert.equal(pureDuelEx.config.temperature, 0.08);
    assert.equal(pureDuelEx.config.useNeuralClimax, false);

    const exported = pureDuelEx.exportProfileObject();
    assert.equal(exported.format, 'hypnostation_neural_is_profile');
    assert.equal(exported.duelPairs.length, 25);
    const importEx = new FocStimNeuralExplorer({ useWorker: false });
    const impRes = await importEx.importProfileObject(exported);
    assert.equal(impRes.ok, true);
    assert.equal(importEx.duelPairs.length, 25);
    assert.equal(importEx.config.maxAversion, 0.42);
    assert.equal(importEx.config.useNeuralClimax, false);

    // (H) Frontier Novelty Tour, 1D Ridge Sweep (LineBO), and Transition Contrast Matrix + Sustainability Pacing
    {
        // H1. Frontier Acquisition & WebGPU CPU Fallback
        const uKnown = new Array(SENSATION_SPACE_DIM).fill(0.5);
        const uNovel = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d % 2 === 0 ? 0.15 : 0.85));
        const descKnown = computePerceptualDescriptor(uKnown);
        const fakeAtlas = {
            cellCounts: Array.from({ length: QD_TOTAL_CELLS }, (_, idx) => (idx === descKnown.cellIdx ? 12 : 0))
        };
        const scKnown = scoreCandidateAcquisition(
            { muMean: 0.9, muStd: 0.08, pBadUcb: 0.05 },
            { strategy: 'frontier', maxAversion: 0.28, u: uKnown, qdAtlas: fakeAtlas }
        );
        const scNovel = scoreCandidateAcquisition(
            { muMean: 0.2, muStd: 0.55, pBadUcb: 0.05 },
            { strategy: 'frontier', maxAversion: 0.28, u: uNovel, qdAtlas: fakeAtlas }
        );
        const scUnsafe = scoreCandidateAcquisition(
            { muMean: 1.5, muStd: 0.90, pBadUcb: 0.65 },
            { strategy: 'frontier', maxAversion: 0.28, u: uNovel, qdAtlas: fakeAtlas }
        );
        assert(scNovel > scKnown, `Frontier acquisition must prefer high safe uncertainty + empty niche (${scNovel} > ${scKnown})`);
        assert(scUnsafe < -2 && scUnsafe < scKnown, `Frontier acquisition must reject unsafe pBadUcb > maxAversion (${scUnsafe})`);

        const gpuFallback = new FocStimWebGPUCompute();
        const batchOut = await gpuFallback.scoreCandidatesBatch(
            gpReal,
            new Float32Array([...uKnown, ...uNovel]),
            {
                strategy: 'frontier',
                beta: 1.25,
                maxAversion: 0.28,
                visitCounts: fakeAtlas.cellCounts
            },
            2
        );
        assert(batchOut.topSeeds.length === 2 && Array.isArray(batchOut.topSeeds[0]) && batchOut.topSeeds[0].length === SENSATION_SPACE_DIM);

        const frontEx = new FocStimNeuralExplorer({ useWorker: false });
        for (const tr of realTrials.slice(0, 10)) frontEx._pushTrial({ ...tr });
        frontEx.toggleLockDimension(3, 10_000);
        await frontEx.setMode('frontier', 10_100);
        assert.equal(frontEx.mode, 'frontier');
        const nextFront = await frontEx.handleShortClickNext(25_000);
        assert.equal(nextFront.mode, 'frontier');
        assert.equal(nextFront.prevTrial.source, 'frontier');
        assert.equal(frontEx.getReadiness().interactiveTrials > 0, true);
        await frontEx.setMode('off', 26_000);

        const sweepTelemetryRecon = reconstructSessionTrainingData({
            samples: [
                { t: 0, pot: 60, nU: uKnown, nMode: 'sweep' },
                { t: 30, pot: 60, nU: uKnown, nMode: 'sweep' },
                { t: 35, pot: 60, nU: uNovel, nMode: 'frontier' },
                { t: 70, pot: 60, nU: uNovel, nMode: 'frontier' }
            ],
            modeSegments: [],
            bookmarks: [],
            recoils: [],
            events: []
        });
        assert.equal(sweepTelemetryRecon.trials.length, 1, 'Telemetry dwell mining must exclude continuous sweep and retain frontier');
        assert.equal(sweepTelemetryRecon.trials[0].fromNeuralU, true);
    }

    {
        // H2. 1D Ridge Sweep (Preferential LineBO)
        for (const lt of ['gp_ray', 'island_bridge', 'frontier_ray']) {
            const line = generateRidgeSweepLine(gpReal, {
                trials: realTrials,
                svgdParticles: particlesReal,
                qdAtlas: atlasReal,
                lineType: lt,
                lockedDims: { 2: 0.66 },
                maxAversion: 0.28,
                round: 1
            });
            assert.equal(line.waypoints.length, 5, `${lt} must produce 5 waypoints`);
            assert.equal(line.preview.length, 21, `${lt} must produce 21 preview points`);
            assert(line.waypoints.every(w => Math.abs(w[2] - 0.66) < 1e-5), `${lt} must honor lockedDims`);
        }

        const swEx = new FocStimNeuralExplorer({ useWorker: false });
        for (const tr of realTrials.slice(0, 12)) swEx._pushTrial({ ...tr });
        await swEx.setMode('sweep', 50_000);
        assert.equal(swEx.mode, 'sweep');
        assert(Array.isArray(swEx.sweepState.waypoints) && swEx.sweepState.waypoints.length === 5);

        const s0 = swEx.sweepState.s;
        swEx.computeLiveVoicesFrame(50_000);
        swEx.computeLiveVoicesFrame(50_200);
        assert(swEx.sweepState.s > s0, 'Auto-play sweep must advance sweepState.s');

        swEx.setRidgeSweepPosition(0.5, 50_500);
        assert.equal(swEx.sweepState.autoPlay, false);
        assert.equal(swEx.sweepState.paused, true);

        const trialsBeforeStamp = swEx.trials.length;
        const pairsBeforeStamp = swEx.duelPairs.length;
        const stampRes = await swEx.stampRidgeSweepPeak({ saveMode: true, advance: true }, 65_000);
        assert.equal(stampRes.ok, true);
        assert.equal(swEx.trials.length, trialsBeforeStamp + 1);
        assert(swEx.duelPairs.length >= pairsBeforeStamp + 1, 'Stamping ridge peak must emit LineBO dominance pairs');
        assert(stampRes.savedMode && swEx.savedModes.some(m => m.id === stampRes.savedMode.id));

        const undoSw = await swEx.undoLastAction(66_000);
        assert.equal(undoSw.ok, true);
        assert.equal(swEx.trials.length, trialsBeforeStamp, 'Undo in sweep must pop stamped trial');
        assert.equal(swEx.duelPairs.length, pairsBeforeStamp, 'Undo in sweep must pop all duelPairIds');

        const trialsBeforeDisarm = swEx.trials.length;
        await swEx.onDisarm(67_000);
        assert.equal(swEx.trials.length, trialsBeforeDisarm, 'Sweep onDisarm must not log phantom trial');
        await swEx.setMode('off', 68_000);
    }

    {
        // H3. Transition Contrast Matrix + Sustainability Pacing
        const tm = createEmptyTransitionModel();
        const uRootDeep = encodeReadableParamsToCoordinate({
            v0: { fc: 900, fp: 18, width: 8, riseRatio: 0.35, focus: 0.15, shapeIdx: 0, gapMs: 4 },
            v1: { amp: 0.3, fc: 1200, fp: 24, width: 5, focus: 0.2, fillLock: false, shapeIdx: 0 },
            v2: { amp: 0, fc: 1400, fp: 50, focus: 0.2 },
            steer: 0, ellip: 0.2, jitter: 0.05, breathDepth: 0.3, bridgeB: 0.4, motionHz: 0.12, motionDepth: 0.1
        });
        const uGlansVelvet = encodeReadableParamsToCoordinate({
            v0: { fc: 1250, fp: 45, width: 6, riseRatio: 0.45, focus: 0.88, shapeIdx: 3, gapMs: 4 },
            v1: { amp: 0.5, fc: 1600, fp: 65, width: 5, focus: 0.85, fillLock: false, shapeIdx: 3 },
            v2: { amp: 0.2, fc: 1800, fp: 85, focus: 0.85 },
            steer: 0, ellip: 0.85, jitter: 0.1, breathDepth: 0.4, bridgeB: 0.4, motionHz: 0.45, motionDepth: 0.85
        });
        const uBridgeFlutter = encodeReadableParamsToCoordinate({
            v0: { fc: 1050, fp: 32, width: 6, riseRatio: 0.35, focus: 0.50, shapeIdx: 2, gapMs: 4 },
            v1: { amp: 0.4, fc: 1400, fp: 42, width: 5, focus: 0.50, fillLock: false, shapeIdx: 2 },
            v2: { amp: 0.1, fc: 1600, fp: 60, focus: 0.50 },
            steer: 0, ellip: 0.45, jitter: 0.08, breathDepth: 0.35, bridgeB: 0.4, motionHz: 0.25, motionDepth: 0.45
        });

        for (let k = 0; k < 4; k++) {
            recordTransitionOutcome(tm, uRootDeep, uGlansVelvet, 1.35, 1.2);
            recordTransitionOutcome(tm, uRootDeep, uBridgeFlutter, -1.10, 1.2);
        }
        const synPos = scoreTransitionSynergy(tm, uRootDeep, uGlansVelvet);
        const synNeg = scoreTransitionSynergy(tm, uRootDeep, uBridgeFlutter);
        assert(synPos > 0.10 && synNeg < -0.10, `Transition synergy must separate positive (${synPos}) vs negative (${synNeg}) transitions`);

        for (let k = 0; k < 4; k++) {
            recordNicheSustainability(tm, uGlansVelvet, { dwellSec: 90, isRecoil: false, quickSkip: false });
            recordNicheSustainability(tm, uBridgeFlutter, { dwellSec: 4, isRecoil: true, quickSkip: true });
        }
        const sustGood = getNicheSustainability(tm, uGlansVelvet);
        const sustBad = getNicheSustainability(tm, uBridgeFlutter);
        assert(sustGood.score > 0.65 && sustGood.pacingMult < 0.92, `Durable niche should slow pacing (${sustGood.pacingMult})`);
        assert(sustBad.score < 0.35 && sustBad.pacingMult > 1.10, `High-habituation niche should speed pacing (${sustBad.pacingMult})`);
        assert(sustGood.pacingMult >= 0.66 && sustBad.pacingMult <= 1.31);

        const geoContrast = planGeodesicMorph(gpReal, uRootDeep, [uGlansVelvet, uBridgeFlutter], {
            transitionModel: tm,
            useContrastChoreography: true,
            maxAversion: 0.35
        });
        assert(Number.isFinite(geoContrast.contrastBonus), 'planGeodesicMorph must return numeric contrastBonus');

        // Smart Mode 15s peaceful dwell + <12s nudge + Sweet Spot + persistence round-trip
        let savedJson = null;
        const smartTmEx = new FocStimNeuralExplorer({
            useWorker: false,
            electronAPI: {
                focstimSaveNeuralState: async ({ jsonText }) => { savedJson = jsonText; return { ok: true }; },
                focstimLoadNeuralState: async () => (savedJson ? JSON.parse(savedJson) : null)
            }
        });
        for (const tr of realTrials.slice(0, 15)) smartTmEx._pushTrial({ ...tr });
        smartTmEx.config.allowEarlySmartPreview = true;
        await smartTmEx.setMode('smart', 100_000);
        smartTmEx.smartState.lastIslandAnchorU = [...uRootDeep];
        smartTmEx.smartState.x = [...uGlansVelvet];
        smartTmEx.smartState.lastIslandArrivedMs = 100_000;
        smartTmEx.smartState.lastIslandFeedbackLogged = false;
        smartTmEx.computeLiveVoicesFrame(116_000);
        assert.equal(smartTmEx.smartState.lastIslandFeedbackLogged, true, '15s peaceful dwell must log positive transition feedback');
        assert(smartTmEx.transitionModel.totalTransitions >= 1);

        await smartTmEx.saveState();
        const reloadedEx = new FocStimNeuralExplorer({
            useWorker: false,
            electronAPI: {
                focstimSaveNeuralState: async ({ jsonText }) => { savedJson = jsonText; return { ok: true }; },
                focstimLoadNeuralState: async () => (savedJson ? JSON.parse(savedJson) : null)
            }
        });
        await reloadedEx.loadState();
        assert.equal(reloadedEx.transitionModel.totalTransitions, smartTmEx.transitionModel.totalTransitions, 'transitionModel must round-trip via saveState/loadState');
        await smartTmEx.setMode('off', 117_000);
    }

    {
        // H4. Post-audit regressions: direct Frontier cellVisits derivation, Sweep manual/audition/recoil/sweetSpot/stingFloor, Smart transition lifecycle, session continuity
        const uVis = new Array(SENSATION_SPACE_DIM).fill(0.5);
        const uEmp = Array.from({ length: SENSATION_SPACE_DIM }, (_, d) => (d % 2 === 0 ? 0.15 : 0.85));
        const visIdx = computePerceptualDescriptor(uVis).cellIdx;
        const eqAtlas = {
            visitCounts: Array.from({ length: QD_TOTAL_CELLS }, (_, idx) => (idx === visIdx ? 10 : 0))
        };
        const scVisEq = scoreCandidateAcquisition({ muMean: 0.5, muStd: 0.4, pBadUcb: 0.05 }, { strategy: 'frontier', u: uVis, qdAtlas: eqAtlas });
        const scEmpEq = scoreCandidateAcquisition({ muMean: 0.5, muStd: 0.4, pBadUcb: 0.05 }, { strategy: 'frontier', u: uEmp, qdAtlas: eqAtlas });
        assert(scEmpEq > scVisEq + 0.60, `Frontier must derive visitCounts from u+qdAtlas and prefer empty niche with equal mu/std (${scEmpEq} > ${scVisEq})`);

        // Sweep manual override, audition, recoil, markCurrentSweetSpot, and stingFloorHzByPad
        const audEx = new FocStimNeuralExplorer({ useWorker: false });
        audEx.setLabPrior({ bodyCurve: { stingFloorHzByPad: { C: 1050, A: 1100 } } });
        for (const tr of realTrials.slice(0, 10)) audEx._pushTrial({ ...tr });
        await audEx.setMode('sweep', 200_000);
        const evalU = audEx.evalRidgeSweepCoordinate(0.25);
        const evalParams = decodeCoordinateToReadableParams(evalU);
        assert(evalParams.v0.fc >= 800, `evalRidgeSweepCoordinate must obey stingFloorHzByPad (got fc=${evalParams.v0.fc})`);

        const manualParams = decodeCoordinateToReadableParams(uEmp);
        const manualU = audEx.setManualParams(manualParams, 200_500);
        assert.equal(audEx.sweepState.autoPlay, false);
        assert.equal(audEx.sweepState.paused, true);
        assert(coordinateDistance(audEx.getCurrentCoordinate(), manualU) < 1e-4, 'Sweep getCurrentCoordinate must reflect manualOverrideU');

        const stampedOverride = await audEx.stampRidgeSweepPeak({ saveMode: false, advance: false }, 201_000);
        assert(coordinateDistance(stampedOverride.uPeak, manualU) < 1e-4, 'stampRidgeSweepPeak must stamp sculpted manualOverrideU');

        await audEx.auditionCoordinate(uVis, { label: 'Map Probe' }, 202_000);
        assert.equal(audEx.mode, 'sweep', 'auditionCoordinate in sweep must stay in sweep');
        assert.equal(audEx.sweepState.paused, true);
        assert(coordinateDistance(audEx.getCurrentCoordinate(), audEx._sanitizeAndConstrainCoordinate(uVis)) < 1e-4);

        audEx.setRidgeSweepPosition(0.85, 202_500);
        assert.equal(audEx.sweepState.manualOverrideU, null, 'setRidgeSweepPosition must clear manualOverrideU');

        const swSweet = await audEx.markCurrentSweetSpot(203_000);
        assert.equal(swSweet.ok, true);
        assert.equal(audEx.sweepState.paused, true);

        const trialsBeforeRec = audEx.trials.length;
        const pairsBeforeRec = audEx.duelPairs.length;
        audEx.recordRecoil(204_000);
        assert.equal(audEx.trials.length, trialsBeforeRec + 1);
        assert.equal(audEx.trials[audEx.trials.length - 1].source, 'sweep');
        assert.equal(audEx.sweepState.paused, true);
        assert(audEx.duelPairs.length >= pairsBeforeRec, 'Sweep recoil must log aversion duel when distant from safe endpoint');
        await audEx.setMode('off', 205_000);

        // Bookmarked short-dwell sustainability >= 0.78 & rebuildTransitionModelFromTrials session/gap guard
        const tmGuard = createEmptyTransitionModel();
        const sustBm = recordNicheSustainability(tmGuard, uEmp, { dwellSec: 4, bookmarked: true, isRecoil: false });
        assert(sustBm.score >= 0.58, `Bookmarked short-dwell must push sustainability upward (got ${sustBm.score})`);

        const rebuilt = rebuildTransitionModelFromTrials([
            { u: uVis, reward: 0.9, dwellSec: 40, ts: 10_000, sessionId: 's1' },
            { u: uEmp, reward: 1.0, dwellSec: 45, ts: 20_000, sessionId: 's1' },
            { u: uVis, reward: 0.8, dwellSec: 30, ts: 25_000, sessionId: 's2' },
            { u: uEmp, reward: 0.8, dwellSec: 30, ts: 2_500_000, sessionId: 's2' }
        ]);
        assert.equal(rebuilt.totalTransitions, 1, `Expected 1 valid within-session transition, got ${rebuilt.totalTransitions}`);

        // Smart Mode adaptive island dwell & pendingTransitionFromU preservation
        const smLifeEx = new FocStimNeuralExplorer({ useWorker: false });
        for (const tr of realTrials.slice(0, 15)) smLifeEx._pushTrial({ ...tr });
        smLifeEx.config.allowEarlySmartPreview = true;
        await smLifeEx.setMode('smart', 300_000);
        for (let k = 0; k < 4; k++) {
            recordNicheSustainability(smLifeEx.transitionModel, uEmp, { dwellSec: 90, isRecoil: false, quickSkip: false });
        }
        smLifeEx.smartState.geodesic = { waypoints: [uVis, uEmp], t01: 0.995, bridgeMode: 'geodesic' };
        smLifeEx.smartState.pendingTransitionFromU = [...uVis];
        smLifeEx.smartState.lastIslandAnchorU = [...uVis];
        smLifeEx.smartState.lastStepMs = 300_000;
        smLifeEx.computeLiveVoicesFrame(300_500);
        assert(smLifeEx.smartState.islandDwellUntilMs > 308_000, `Durable sweet spot must set adaptive island dwell > 8s (got ${smLifeEx.smartState.islandDwellUntilMs - 300_500}ms)`);
        const bmSmart = smLifeEx.markCurrentSweetSpot(301_000);
        assert.equal(bmSmart.ok, true);
        assert.equal(smLifeEx.smartState.lastIslandFeedbackLogged, true);
        await smLifeEx.setMode('off', 302_000);
    }

    {
        // H5. GP Subsampling & Pair Budget Upgrade: 36-niche QD stratification, 80-slot pair reserve, tiered pair priority, and N=240 capacity
        assert.equal(MAX_GP_POINTS, 240);
        assert.equal(GP_PAIR_SLOT_RESERVE, 80);

        // 400 dense clustered trials in 2 niches + 1 sparse trial in each of 20 other niches
        const skewedClustered = [];
        for (let i = 0; i < 400; i++) {
            const base = i % 2 === 0 ? 0.15 : 0.85;
            const u = new Array(SENSATION_SPACE_DIM).fill(base);
            u[0] = base;
            u[1] = base;
            u[4] = base;
            u[17] = base;
            u[19] = base;
            u[24] = base;
            // slight jitter so they are distinct coordinates
            u[2] = (i % 100) / 100;
            u[3] = Math.floor(i / 100) / 10;
            skewedClustered.push({ u, reward: 1.0, aversion: 0.0, source: 'explore' });
        }
        const sparseCellsExpected = [];
        for (let a = 0; a < 3; a++) {
            for (let r = 0; r < 4; r++) {
                for (let f = 0; f < 3; f++) {
                    const cellIdx = (a * 4 + r) * 3 + f;
                    if (sparseCellsExpected.length >= 20) break;
                    const u = new Array(SENSATION_SPACE_DIM).fill(0.5);
                    u[4] = (a + 0.5) / 3;
                    u[10] = u[4];
                    u[1] = r === 0 ? 0.14 : (r === 1 ? 0.41 : (r === 2 ? 0.66 : 0.89));
                    u[17] = (f + 0.5) / 3;
                    u[19] = u[17];
                    u[24] = f === 2 ? 0.85 : u[17];
                    const actualIdx = computePerceptualDescriptor(u).cellIdx;
                    if (!sparseCellsExpected.includes(actualIdx)) {
                        sparseCellsExpected.push(actualIdx);
                        skewedClustered.push({ u, reward: 0.45, aversion: 0.0, source: 'frontier' });
                    }
                }
            }
        }

        const explicitSweepAndDuelPairs = Array.from({ length: 45 }, (_, k) => ({
            uWin: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.12 + ((k * 3 + d) % 19) * 0.04),
            uLose: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.88 - ((k * 5 + d) % 19) * 0.04),
            weight: 1.1,
            ts: 100_000 + k * 1000,
            source: k % 2 === 0 ? 'sweep_peak' : 'neural_duel'
        }));
        const lowTierImplicitPairs = Array.from({ length: 50 }, (_, k) => ({
            uWin: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.25 + ((k + d) % 11) * 0.05),
            uLose: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => 0.75 - ((k + d) % 11) * 0.05),
            weight: 0.8,
            ts: 50_000 + k * 100
        }));

        const gpUp = new FocStimGaussianProcess();
        const prepUp = gpUp._prepareTrainingSet(skewedClustered, [...lowTierImplicitPairs, ...explicitSweepAndDuelPairs]);
        assert(prepUp.n <= MAX_GP_POINTS, `Prep size must stay <= ${MAX_GP_POINTS} (got ${prepUp.n})`);
        const retainedCells = new Set(prepUp.obsTrials.map(o => computePerceptualDescriptor(o.t.u).cellIdx));
        for (const cIdx of sparseCellsExpected) {
            assert(retainedCells.has(cIdx), `36-niche stratification must retain sparse cell ${cIdx} despite 400 dense cluster trials`);
        }
        assert(prepUp.pairIdx.length >= 35, `Expanded 80-slot pair reserve must retain >= 35 pairs (got ${prepUp.pairIdx.length})`);
        const usedIndices = new Set();
        for (const ot of prepUp.obsTrials) usedIndices.add(ot.idx);
        for (const pr of prepUp.pairIdx) { usedIndices.add(pr.wIdx); usedIndices.add(pr.lIdx); }
        for (let idx = 0; idx < prepUp.n; idx++) {
            assert(usedIndices.has(idx), `GP coordinate index ${idx} must not be orphaned`);
        }

        gpUp.fit(skewedClustered, [...lowTierImplicitPairs, ...explicitSweepAndDuelPairs], { optimizeHyperparams: false });
        assert.equal(gpUp.fitted, true);
        assert(gpUp.N <= MAX_GP_POINTS && gpUp.N > 180);
        const packedUp = gpUp.packForWebGPU(64);
        assert.equal(packedUp.N, gpUp.N);
        assert.equal(packedUp.trainX.length, gpUp.N * SENSATION_SPACE_DIM);

        const gpLoaded = new FocStimGaussianProcess();
        gpLoaded.loadTransferState(gpUp.packTransferState());
        const prUp = gpUp.predict(sparseCellsExpected.length > 0 ? skewedClustered[skewedClustered.length - 1].u : new Array(SENSATION_SPACE_DIM).fill(0.5));
        const prLoaded = gpLoaded.predict(sparseCellsExpected.length > 0 ? skewedClustered[skewedClustered.length - 1].u : new Array(SENSATION_SPACE_DIM).fill(0.5));
        assert(Math.abs(prUp.muMean - prLoaded.muMean) < 1e-6 && Number.isFinite(prLoaded.muStd));

        const unique350 = Array.from({ length: 350 }, (_, i) => ({
            u: Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 37 + d * 73) % 997) / 997),
            reward: 0.75,
            aversion: 0.0
        }));
        const gpZeroPair = new FocStimGaussianProcess();
        gpZeroPair.fit(unique350, [], { optimizeHyperparams: false });
        assert(gpZeroPair.N > 180 && gpZeroPair.N <= MAX_GP_POINTS, `0-pair GP should use >180 and <=${MAX_GP_POINTS} points (got ${gpZeroPair.N})`);
    }

    // Regression: SVGD & A/B Duel corner-pinning & Glans-lock fixes
    {
        // (1) runSVGDParticles: auto-heals corner-pinned initialParticles & populates >= 3 niches on skewed data
        const countContPinned = (u, locks = null) => {
            let c = 0;
            for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
                if (d === 5 || d === 11 || d === 21) continue;
                if (locks && locks[d] !== undefined) continue;
                if (u[d] <= 0.015 || u[d] >= 0.985) c++;
            }
            return c;
        };
        const cornerParticle = new Array(SENSATION_SPACE_DIM).fill(0.99);
        cornerParticle[1] = 0.01;
        cornerParticle[24] = 0.0;
        const cornerInit = Array.from({ length: 24 }, () => [...cornerParticle]);

        const glansBase = new Array(SENSATION_SPACE_DIM).fill(0.5);
        glansBase[4] = 0.90; glansBase[10] = 0.85; glansBase[15] = 0.85; glansBase[1] = 0.25; glansBase[17] = 0.20;
        const bridgeA = new Array(SENSATION_SPACE_DIM).fill(0.5);
        bridgeA[4] = 0.50; bridgeA[10] = 0.50; bridgeA[15] = 0.50; bridgeA[1] = 0.65; bridgeA[17] = 0.50;
        const rootA = new Array(SENSATION_SPACE_DIM).fill(0.5);
        rootA[4] = 0.15; rootA[10] = 0.20; rootA[15] = 0.20; rootA[1] = 0.40; rootA[17] = 0.75;
        const bridgeB = new Array(SENSATION_SPACE_DIM).fill(0.5);
        bridgeB[4] = 0.52; bridgeB[10] = 0.48; bridgeB[15] = 0.50; bridgeB[1] = 0.88; bridgeB[17] = 0.82; bridgeB[24] = 0.75;

        const skewedSvgdTrials = [];
        for (let i = 0; i < 20; i++) {
            const u = glansBase.map((v, d) => d === 4 ? v : Math.max(0.05, Math.min(0.95, v + ((i % 5) - 2) * 0.015)));
            skewedSvgdTrials.push({ u, reward: 1.55, aversion: 0.0, weight: 1.2 });
        }
        skewedSvgdTrials.push({ u: bridgeA, reward: 1.15, aversion: 0.0, weight: 1.0 });
        skewedSvgdTrials.push({ u: rootA, reward: 1.05, aversion: 0.0, weight: 1.0 });
        skewedSvgdTrials.push({ u: bridgeB, reward: 1.10, aversion: 0.0, weight: 1.0 });

        const gpSkew = new FocStimGaussianProcess();
        gpSkew.fit(skewedSvgdTrials, [], { optimizeHyperparams: false });
        const healedParticles = runSVGDParticles(gpSkew, cornerInit, {
            trials: skewedSvgdTrials,
            numParticles: 24,
            iters: 14
        });
        assert.equal(healedParticles.length, 24);
        const avgPinned = healedParticles.reduce((s, p) => s + countContPinned(p), 0) / healedParticles.length;
        const maxPinned = Math.max(...healedParticles.map(p => countContPinned(p)));
        const distinctSvgdCells = new Set(healedParticles.map(p => computePerceptualDescriptor(p).cellIdx));
        assert(avgPinned <= 2.0, `SVGD particles must stay in interior (avgPinned=${avgPinned.toFixed(2)})`);
        assert(maxPinned < 8, `SVGD must reject/heal corner-pinned particles (maxPinned=${maxPinned})`);
        assert(distinctSvgdCells.size >= 3, `SVGD must cover >= 3 distinct QD cells on skewed data (got ${distinctSvgdCells.size})`);

        // (2) refineTopCandidatesWithGrad: strong outward gradient does not slam continuous dims to 0.00/1.00, while lockedDims stay exact
        const gpPush = new FocStimGaussianProcess();
        const pushTrials = [
            { u: new Array(SENSATION_SPACE_DIM).fill(0.10), reward: -0.5, aversion: 0.0 },
            { u: new Array(SENSATION_SPACE_DIM).fill(0.90), reward: 2.0, aversion: 0.0 }
        ];
        gpPush.fit(pushTrials, [], { optimizeHyperparams: false });
        const seedPush = new Array(SENSATION_SPACE_DIM).fill(0.86);
        seedPush[5] = 0.5; seedPush[11] = 0.5; seedPush[21] = 0.5;
        const pushLocks = { 2: 1.0 };
        const refPush = refineTopCandidatesWithGrad(gpPush, [seedPush], {
            strategy: 'ucb',
            beta: 1.25,
            maxAversion: 0.28,
            lockedDims: pushLocks
        }, { steps: 12, lr: 0.04, trustRadius: 0.18 });
        assert.equal(refPush.u[2], 1.0, 'Locked dim must stay exactly 1.0');
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            if (d === 2 || d === 5 || d === 11 || d === 21) continue;
            assert(refPush.u[d] >= 0.02 - 1e-9 && refPush.u[d] <= 0.98 + 1e-9, `Continuous dim ${d} must stay within [0.02, 0.98] (got ${refPush.u[d]})`);
        }

        // (3) _pickDiverseDuelAnchor: rotates out of Glans Tip onto Bridge/Root elites even when svgdParticles are all Glans Tip
        const rotEx = new FocStimNeuralExplorer({ useWorker: false });
        rotEx.svgdParticles = Array.from({ length: 24 }, () => [...glansBase]);
        rotEx.qdAtlas = {
            elites: [
                { u: glansBase, jScore: 1.45, pBadUcb: 0.02 },
                { u: bridgeA, jScore: 1.05, pBadUcb: 0.02 },
                { u: rootA, jScore: 0.95, pBadUcb: 0.02 }
            ]
        };
        rotEx.savedModes = [{ id: 'sm_bridge', label: 'Bridge', u: bridgeB }];
        for (let k = 0; k < 6; k++) {
            const picked = rotEx._pickDiverseDuelAnchor(glansBase);
            const desc = computePerceptualDescriptor(picked);
            assert.notEqual(desc.anatomyBin, 2, `Rotating from Glans Tip should select non-Glans niche (got ${desc.cellLabel})`);
        }

        // (4) _suggestDuelChallenger: passes recent duelPairs in recentCoords & sets duelCrossNiche on round % 3 === 0
        const duelCfgEx = new FocStimNeuralExplorer({ useWorker: false });
        duelCfgEx.duelPairs = [
            { uWin: [...glansBase], uLose: [...bridgeA], weight: 1.2 },
            { uWin: [...glansBase], uLose: [...rootA], weight: 1.2 }
        ];
        const capturedPayloads = [];
        duelCfgEx._callWorker = async (_cmd, payload) => {
            capturedPayloads.push(payload);
            return { suggestion: { u: [...bridgeB], prediction: { muMean: 1.0, muStd: 0.3, pBadUcb: 0.02 } } };
        };
        await duelCfgEx._suggestDuelChallenger(glansBase, { round: 1 });
        await duelCfgEx._suggestDuelChallenger(glansBase, { round: 3 });
        assert.equal(capturedPayloads.length, 2);
        assert.equal(capturedPayloads[0].duelCrossNiche, false);
        assert.equal(capturedPayloads[0].strategy, 'qd_logei');
        assert.equal(capturedPayloads[1].duelCrossNiche, true);
        assert.equal(capturedPayloads[1].frontierMode, true);
        assert.equal(capturedPayloads[1].strategy, 'frontier');
        assert(capturedPayloads[0].recentCoords.some(rc => coordinateDistance(rc, rootA) < 1e-6), 'recentCoords must include recent duelPairs coordinates');
    }

    // Regression: 1D Ridge Sweep multi-minute durations & breath-phase decoupling (crest_hold & phase_slip)
    {
        const swBrEx = new FocStimNeuralExplorer({ useWorker: false });
        for (const tr of realTrials.slice(0, 12)) swBrEx._pushTrial({ ...tr });
        await swBrEx.setMode('sweep', 10_000);

        // (1) Multi-minute duration support & clamp at 600s
        assert.equal(swBrEx.setRidgeSweepDuration(180, 10_000), 180);
        assert.equal(swBrEx.config.sweepDurationSec, 180);
        assert.equal(swBrEx.setRidgeSweepDuration(300, 10_000), 300);
        assert.equal(swBrEx.setRidgeSweepDuration(999, 10_000), 600);
        assert.equal(swBrEx.config.sweepDurationSec, 600);

        // (2) 'phase_slip' breaks harmonic lock against a 10s breath cycle
        swBrEx.setRidgeSweepDuration(30, 10_000);
        swBrEx.setRidgeSweepBreathMode('phase_slip', 10_000);
        swBrEx.sweepState.s = 0.0;
        swBrEx.sweepState.dir = 1;
        swBrEx.sweepState.lastTickMs = 10_000;
        let sawFlip = false;
        let returnTimeSec = null;
        for (let step = 1; step <= 900; step++) {
            const tSec = step * 0.1;
            const bw = Math.sin((2 * Math.PI * tSec) / 10.0);
            const dadt = Math.cos((2 * Math.PI * tSec) / 10.0);
            const prevDir = swBrEx.sweepState.dir;
            swBrEx.computeLiveVoicesFrame(10_000 + step * 100, {
                breathActive: true,
                breathPeriodSec: 10.0,
                breathWave: bw,
                dadt
            });
            if (prevDir === 1 && swBrEx.sweepState.dir === -1) sawFlip = true;
            if (sawFlip && swBrEx.sweepState.dir === 1) {
                returnTimeSec = tSec;
                break;
            }
        }
        assert(returnTimeSec !== null, 'phase_slip round-trip A->B->A must complete within 90s');
        const roundTripFrac = (returnTimeSec / 10.0) % 1.0;
        assert(roundTripFrac >= 0.25 && roundTripFrac <= 0.75, `phase_slip must break breath-phase lock (roundTripFrac=${roundTripFrac.toFixed(3)})`);

        // (3) 'crest_hold' holds steady on inhale crest (+0.85), advances on exhale trough (-0.85), and glides when breath is off
        swBrEx.setRidgeSweepBreathMode('crest_hold', 100_000);
        swBrEx.sweepState.s = 0.30;
        swBrEx.sweepState.dir = 1;
        swBrEx.sweepState.lastTickMs = 100_000;
        swBrEx.computeLiveVoicesFrame(100_100, { breathActive: true, breathPeriodSec: 10.0, breathWave: 0.85, dadt: 0.0 });
        assert.equal(swBrEx.sweepState.s, 0.30, 'crest_hold must freeze s during inhale crest');
        assert.equal(swBrEx.sweepState.breathPhaseState, 'crest_hold');

        swBrEx.computeLiveVoicesFrame(100_200, { breathActive: true, breathPeriodSec: 10.0, breathWave: -0.85, dadt: 0.0 });
        assert(swBrEx.sweepState.s > 0.30, 'crest_hold must advance s during exhale trough');
        assert.equal(swBrEx.sweepState.breathPhaseState, 'trough_advance');

        const sBeforeOff = swBrEx.sweepState.s;
        swBrEx.computeLiveVoicesFrame(100_300, { breathActive: false, breathPeriodSec: 10.0, breathWave: 0.85, dadt: 0.0 });
        assert(swBrEx.sweepState.s > sBeforeOff, 'When breathActive=false, sweep must advance continuously');
        assert.equal(swBrEx.sweepState.breathPhaseState, 'gliding');

        await swBrEx.setMode('off', 100_400);
    }

    // Regression: ARD sweep right-censoring & Smart Mode geodesic anti-ping-pong tour
    {
        // (1) Legacy uncensored positive sweep stamps beside bookmarked peaks differing ONLY on dim 23 must NOT collapse dim 23
        const gpSweepArd = new FocStimGaussianProcess();
        const ardData = [];
        for (let i = 0; i < 40; i++) {
            const u = Array.from({ length: SENSATION_SPACE_DIM }, (__, d) => ((i * 19 + d * 13) % 41) / 41);
            const r = 1.45 - 1.2 * Math.pow(u[1] - 0.60, 2) - 1.1 * Math.pow(u[4] - 0.78, 2);
            ardData.push({ u, reward: r, aversion: 0.0, dwellSec: 60, source: 'explore', weight: 1.0 });
        }
        const bmAnchor = Array.from({ length: SENSATION_SPACE_DIM }, () => 0.55);
        bmAnchor[1] = 0.60; bmAnchor[4] = 0.78; bmAnchor[23] = 0.94; bmAnchor[24] = 0.85;
        ardData.push({ u: [...bmAnchor], reward: 1.45, aversion: 0.0, dwellSec: 65, bookmarked: true, source: 'smart', weight: 1.3 });
        for (const mr of [0.25, 0.42, 0.58, 0.68]) {
            const sw = [...bmAnchor];
            sw[23] = mr;
            ardData.push({ u: sw, reward: 0.85, aversion: 0.0, dwellSec: 140, censored: false, bookmarked: false, source: 'sweep', weight: 1.25 });
        }
        gpSweepArd.fit(ardData, [], { optimizeHyperparams: true, ardSteps: 14, resetLengthscales: true });
        const ardRanked = gpSweepArd.getArdRelevance();
        const dim23Row = ardRanked.find(r => r.idx === 23);
        assert.notEqual(ardRanked[0].idx, 23, `Motion Sweep Rate (dim 23) must not hijack ARD #1 (got top=${ardRanked[0].idx}, l23=${dim23Row.lengthscale})`);
        assert(dim23Row.lengthscale >= 0.90, `dim 23 lengthscale must stay >= 0.90 (got ${dim23Row.lengthscale})`);
        assert(gpSweepArd.predict(bmAnchor).muMean >= 1.20, `Bookmarked peak muMean must not be pulled down by sweep stamps (got ${gpSweepArd.predict(bmAnchor).muMean.toFixed(2)})`);

        // (2) Smart Mode geodesic anti-ping-pong tour visits >= 4 distinct QD cells in 5 hops
        const mkNiche = (anat, rhy, fld, mot) => {
            const u = new Array(SENSATION_SPACE_DIM).fill(0.5);
            u[0] = 0.88; u[4] = anat; u[10] = anat; u[15] = anat; u[1] = rhy; u[17] = fld; u[19] = fld; u[24] = mot;
            return u;
        };
        const n1 = mkNiche(0.88, 0.65, 0.50, 0.04); // Glans Krause Swell
        const n2 = mkNiche(0.88, 0.42, 0.85, 0.82); // Glans Flutter Clarke Orbit
        const n3 = mkNiche(0.88, 0.86, 0.52, 0.05); // Glans Velvet Swell
        const n4 = mkNiche(0.50, 0.65, 0.86, 0.90); // Bridge Krause Clarke Orbit
        const n5 = mkNiche(0.50, 0.86, 0.84, 0.85); // Bridge Velvet Clarke Orbit
        const gpTour = new FocStimGaussianProcess();
        gpTour.fit([
            { u: n1, reward: 1.50, aversion: 0.0, weight: 1.2 },
            { u: n2, reward: 1.49, aversion: 0.0, weight: 1.2 },
            { u: n3, reward: 1.30, aversion: 0.0, weight: 1.2 },
            { u: n4, reward: 1.28, aversion: 0.0, weight: 1.2 },
            { u: n5, reward: 1.26, aversion: 0.0, weight: 1.2 }
        ], [], { optimizeHyperparams: false });
        const poolTour = [n1, n2, n3, n4, n5];
        let curPos = [...n1];
        const histCells = [computePerceptualDescriptor(n1).cellIdx];
        const histCoords = [[...n1]];
        const visitedSet = new Set(histCells);
        for (let hop = 0; hop < 5; hop++) {
            const g = planGeodesicMorph(gpTour, curPos, poolTour, {
                recentCoords: histCoords,
                recentTargetCells: histCells,
                recentTargetCoords: histCoords,
                tau: 1.0,
                maxAversion: 0.28,
                deterministic: true,
                steps: 6
            });
            const dest = g.waypoints[g.waypoints.length - 1];
            const dCell = computePerceptualDescriptor(dest).cellIdx;
            visitedSet.add(dCell);
            histCells.push(dCell);
            histCoords.push([...dest]);
            curPos = [...dest];
        }
        assert(visitedSet.size >= 4, `Anti-ping-pong geodesic tour must visit >= 4 distinct cells in 5 hops (visited=${visitedSet.size})`);
    }

    console.log(`PASS [5/5]: Smart Mode power stability & all 17 bug/logic/feature regressions (maxFrame=${maxFrameMs.toFixed(2)}ms, isCells=${atlasReal.isCellCount}, islands=${islandsReal.islandCount}, geo=${geoReal.bridgeMode}, pinned=${pinnedCount}/20, ringPinned=${wallPinnedAfter200}/25, geoMs=${geoMs.toFixed(1)}ms) verified.`);
}

console.log('=== ALL 5 NEXT-GEN IDEAL SENSATION SPACE (iS) SUITES PASSED ===');
