/**
 * FocStimNeuralWorker.js
 * Off-main-thread Web Worker for Next-Gen Ideal Sensation Space (iS):
 * - 20D ARD Matérn-5/2 Gaussian Process (Float64 Newton-Laplace + Tobit + Bradley-Terry)
 * - 36-Cell Quality-Diversity Archive + 24-Particle SVGD + 8-Waypoint Geodesic Planning
 * - RX 7900 XTX WebGPU Compute (65,536 candidates + 128x128 contour grid) with CPU fallback
 */

import { FocStimGaussianProcess } from './FocStimGaussianProcess.js';
import { FocStimNeuralEnsemble } from './FocStimNeuralEnsemble.js';
import {
    computeQDAtlas,
    generateRidgeSweepLine,
    refineTopCandidatesWithGrad,
    runSVGDParticles,
    clusterIslands,
    planGeodesicMorph
} from './FocStimQualityDiversity.js';
import { FocStimWebGPUCompute } from './FocStimWebGPUCompute.js';
import {
    SENSATION_SPACE_DIM,
    extractDuelPseudoTrials,
    getBuiltInModePrototypes,
    sampleCandidatePoolFlat
} from './FocStimSensationSpace.js';

let gp = new FocStimGaussianProcess();
let ensemble = new FocStimNeuralEnsemble();
const webgpu = new FocStimWebGPUCompute();
const prototypes = getBuiltInModePrototypes();

let cachedTrials = [];
let cachedPairs = [];
let svgdParticles = [];
let qdAtlas = null;
let suggestionCounter = 0;

function computeBounds(projection2D, extraPts = []) {
    const allPts = [
        ...(projection2D?.points || []),
        ...(projection2D?.trail || []),
        ...(projection2D?.current ? [projection2D.current] : []),
        ...(Array.isArray(extraPts) ? extraPts.filter(Boolean) : [])
    ];
    if (allPts.length === 0) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of allPts) {
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null;
    const padX = Math.max(0.15, (maxX - minX) * 0.12);
    const padY = Math.max(0.15, (maxY - minY) * 0.12);
    return {
        minX: minX - padX,
        maxX: maxX + padX,
        minY: minY - padY,
        maxY: maxY + padY
    };
}

function attachTrialCoordsForLifting(projection2D, trials) {
    const pts = projection2D?.points || [];
    const valid = (trials || []).filter(t => t && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM);
    return pts.map((p, idx) => ({
        x: p.x,
        y: p.y,
        reward: p.reward ?? valid[idx]?.reward ?? 0,
        bookmarked: Boolean(p.bookmarked ?? valid[idx]?.bookmarked),
        aversion: p.aversion,
        u: (Array.isArray(p.u) && p.u.length === SENSATION_SPACE_DIM) ? p.u : (valid[idx]?.u || null)
    })).filter(p => p.u !== null);
}

function computeNnPriorBlend(trialCount, pairCount) {
    const effN = trialCount + 0.5 * pairCount;
    return effN < 8 ? 0.0 : Math.min(0.75, 0.25 + 0.50 * Math.min(1, (effN - 8) / 172));
}

function appendGpTransferBuffers(gpTransfer, transfer) {
    if (!gpTransfer || !Array.isArray(transfer)) return;
    for (const key of ['trainX', 'trainPhi', 'alphaMu', 'mRedMu', 'alphaAv', 'mRedAv', 'logLengthscalesMu', 'logLengthscalesAv', 'dimStd']) {
        if (gpTransfer[key]?.buffer) transfer.push(gpTransfer[key].buffer);
    }
}

let msgQueue = Promise.resolve();

self.onmessage = (event) => {
    msgQueue = msgQueue.then(() => handleMessage(event)).catch(() => {});
};

async function handleMessage(event) {
    const msg = event?.data;
    if (!msg || !msg.id) return;
    const { id, type, payload } = msg;

    try {
        if (type === 'setLabPrior') {
            gp.setLabPrior(payload?.labPrior || null);
            self.postMessage({ id, ok: true, data: { ok: true } });
            return;
        }

        if (type === 'syncTrials') {
            if (Array.isArray(payload?.trials)) cachedTrials = payload.trials;
            if (Array.isArray(payload?.pairs)) cachedPairs = payload.pairs;
            if (payload?.labPrior !== undefined) gp.setLabPrior(payload.labPrior);
            self.postMessage({ id, ok: true, data: { trialCount: cachedTrials.length, pairCount: cachedPairs.length } });
            return;
        }

        if (type === 'addTrial') {
            if (payload?.trial) {
                cachedTrials.push(payload.trial);
                if (cachedTrials.length > 2500) {
                    const evictIdx = cachedTrials.findIndex(t => !t.bookmarked && (t.aversion ?? 0) < 0.85);
                    cachedTrials.splice(evictIdx >= 0 ? evictIdx : 0, 1);
                }
            }
            self.postMessage({ id, ok: true, data: { trialCount: cachedTrials.length } });
            return;
        }

        if (type === 'loadWeights') {
            if (payload?.flatWeights instanceof Float32Array && payload.flatWeights.byteLength > 0) {
                ensemble.loadWeightsFlat(payload.flatWeights, payload?.ensembleTrained);
            } else if (payload?.weights) {
                const loaded = FocStimNeuralEnsemble.fromJSON(payload.weights);
                if (loaded) ensemble = loaded;
            } else if (payload?.ensembleTrained === false) {
                ensemble.trained = false;
            }
            if (payload?.gpTransfer) {
                gp.loadTransferState(payload.gpTransfer);
            } else if (payload?.gpState) {
                const loadedGp = FocStimGaussianProcess.fromJSON(payload.gpState);
                if (loadedGp) gp = loadedGp;
            }
            if (payload?.labPrior !== undefined) gp.setLabPrior(payload.labPrior);
            if (Array.isArray(payload?.trials)) cachedTrials = payload.trials;
            if (Array.isArray(payload?.pairs)) cachedPairs = payload.pairs;
            const blend = Number.isFinite(Number(payload?.nnPriorBlend))
                ? Number(payload.nnPriorBlend)
                : computeNnPriorBlend(cachedTrials.length, cachedPairs.length);
            gp.setPriorEnsemble(ensemble, blend);
            if (!gp.fitted && (cachedTrials.length > 0 || cachedPairs.length > 0)) {
                gp.fit(cachedTrials, cachedPairs, { optimizeHyperparams: false });
            }
            const gpuInfo = await webgpu.init();
            const maxAv = Number(payload?.maxAversion ?? 0.28);
            const lockedDims = payload?.lockedDims || null;
            const duelPseudo = extractDuelPseudoTrials(cachedPairs);
            if (gp.fitted) {
                svgdParticles = runSVGDParticles(gp, svgdParticles, {
                    trials: cachedTrials,
                    pairs: cachedPairs,
                    lockedDims,
                    prototypes,
                    iters: 6,
                    safeThreshold: maxAv * 0.72
                });
            }
            qdAtlas = (cachedTrials.length > 0 || duelPseudo.length > 0 || svgdParticles.length > 0)
                ? computeQDAtlas(gp, cachedTrials, svgdParticles, { maxAversion: maxAv, pairs: cachedPairs })
                : null;
            if (qdAtlas) {
                const islandRes = clusterIslands(svgdParticles, gp, qdAtlas.isThresholdTau, maxAv);
                qdAtlas.islands = islandRes.islands;
                qdAtlas.islandCount = islandRes.islandCount;
            }
            const projection2D = ensemble.compute2DProjection(cachedTrials, payload?.currentX || null, payload?.smartTrail || [], duelPseudo);
            const svgdProj = (svgdParticles || []).map(p => ensemble.projectWithBasis(p, projection2D.basis));
            const bounds = computeBounds(projection2D, svgdProj);
            const liftedAnchors = attachTrialCoordsForLifting(projection2D, cachedTrials);
            const contourMap = gp.fitted && bounds
                ? await webgpu.renderContourGrid(gp, projection2D.basis, bounds, liftedAnchors, {
                    tau: qdAtlas?.isThresholdTau ?? 0.65,
                    maxAversion: maxAv
                })
                : null;
            const gpTransfer = gp.packTransferState();
            const transfer = [];
            if (contourMap?.rgba?.buffer) transfer.push(contourMap.rgba.buffer);
            appendGpTransferBuffers(gpTransfer, transfer);
            self.postMessage(
                {
                    id,
                    ok: true,
                    data: {
                        stats: { ...gp.lastFitStats, ensembleLoss: ensemble.lastTrainStats?.loss ?? 0, nnPriorBlend: gp.nnPriorBlend },
                        gpTransfer,
                        ensembleTrained: ensemble.trained,
                        nnPriorBlend: gp.nnPriorBlend,
                        qdAtlas,
                        svgdParticles,
                        ardRelevance: gp.getArdRelevance(),
                        gpuInfo,
                        contourMap,
                        projection2D
                    }
                },
                transfer
            );
            return;
        }

        if (type === 'reset') {
            gp = new FocStimGaussianProcess({ labPrior: gp.labPrior });
            ensemble = new FocStimNeuralEnsemble();
            gp.setPriorEnsemble(null, 0);
            cachedTrials = [];
            cachedPairs = [];
            svgdParticles = [];
            qdAtlas = null;
            suggestionCounter = 0;
            const flatWeights = ensemble.packWeightsFlat();
            const gpTransfer = gp.packTransferState();
            const transfer = [flatWeights.buffer];
            appendGpTransferBuffers(gpTransfer, transfer);
            self.postMessage(
                { id, ok: true, data: { flatWeights, ensembleTrained: false, nnPriorBlend: 0, gpTransfer, stats: gp.lastFitStats } },
                transfer
            );
            return;
        }

        if (type === 'pretrain' || type === 'trainAndSuggest') {
            if (Array.isArray(payload?.trials)) cachedTrials = payload.trials;
            if (Array.isArray(payload?.pairs)) cachedPairs = payload.pairs;
            if (payload?.labPrior !== undefined) gp.setLabPrior(payload.labPrior);

            const isPretrain = type === 'pretrain';
            const isDuel = Boolean(payload?.duelMode);
            const lockedDims = payload?.lockedDims || null;
            const duelPseudo = extractDuelPseudoTrials(cachedPairs);
            const doTrain = payload?.doTrain !== false && (cachedTrials.length > 0 || cachedPairs.length > 0);
            if (doTrain) {
                if (isPretrain) {
                    ensemble = new FocStimNeuralEnsemble();
                    svgdParticles = [];
                    suggestionCounter = 0;
                }
                if ((cachedTrials.length + 0.5 * cachedPairs.length) >= 8) {
                    ensemble.train(cachedTrials, cachedPairs, {
                        epochs: isPretrain ? 32 : 12,
                        maxSteps: isPretrain ? 96 : 24,
                        lr: isPretrain ? 0.0045 : 0.0025
                    });
                }
                const nnBlend = ensemble.trained ? computeNnPriorBlend(cachedTrials.length, cachedPairs.length) : 0.0;
                gp.setPriorEnsemble(ensemble, nnBlend);
                const shouldOptArd = isPretrain || !gp.fitted || ((cachedTrials.length + cachedPairs.length) % 5 === 0);
                gp.fit(cachedTrials, cachedPairs, {
                    optimizeHyperparams: shouldOptArd,
                    ardSteps: isPretrain ? 20 : 10,
                    resetLengthscales: isPretrain
                });
            }

            if (gp.fitted) {
                svgdParticles = runSVGDParticles(gp, isPretrain ? [] : svgdParticles, {
                    trials: cachedTrials,
                    pairs: cachedPairs,
                    lockedDims,
                    prototypes,
                    iters: isPretrain ? 16 : 10,
                    safeThreshold: Number(payload?.maxAversion ?? 0.28) * 0.72
                });
            }

            qdAtlas = computeQDAtlas(gp, cachedTrials, svgdParticles, {
                maxAversion: Number(payload?.maxAversion ?? 0.28),
                pairs: cachedPairs
            });
            const islandRes = clusterIslands(svgdParticles, gp, qdAtlas.isThresholdTau, Number(payload?.maxAversion ?? 0.28));
            qdAtlas.islands = islandRes.islands;
            qdAtlas.islandCount = islandRes.islandCount;

            const gpuInfo = await webgpu.init();
            let suggestion = null;
            if (payload?.suggest !== false) {
                const isDuelCrossNiche = Boolean(isDuel && payload?.duelCrossNiche && !payload?.refineCenterU);
                const isFrontier = Boolean(payload?.frontierMode || payload?.strategy === 'frontier' || isDuelCrossNiche);
                const poolCount = Number(payload?.poolSize ?? (gpuInfo.available ? 65536 : 4096));
                const poolFlat = sampleCandidatePoolFlat(poolCount, {
                    trials: cachedTrials,
                    pairs: cachedPairs,
                    lockedDims,
                    frontierMode: isFrontier,
                    refineCenterU: payload?.refineCenterU || null,
                    refineRadius: payload?.refineRadius,
                    prototypes,
                    explorationRatio: Number(payload?.explorationRatio ?? 0.45)
                });
                const safeRew = [...cachedTrials, ...duelPseudo].filter(t => (t.aversion ?? 0) < 0.30).map(t => t.reward || 0);
                const fBestGlobal = safeRew.length > 0 ? Math.max(...safeRew) : 0.5;
                const probeMode = isDuel ? (isDuelCrossNiche ? 'frontier' : 'logei') : (isFrontier ? 'frontier' : ((suggestionCounter++ % 10 >= 7) ? 'straddle' : 'logei'));
                const anchorCoord = (Array.isArray(payload?.anchorU) && payload.anchorU.length === SENSATION_SPACE_DIM)
                    ? payload.anchorU
                    : payload?.currentX;
                const duelAnchorPred = (Array.isArray(anchorCoord) && anchorCoord.length === SENSATION_SPACE_DIM && gp.fitted)
                    ? gp.predict(anchorCoord)
                    : null;
                let fBest = fBestGlobal;
                if (isDuel && duelAnchorPred && Number.isFinite(duelAnchorPred.muMean)) {
                    const anchorRef = duelAnchorPred.muMean + 0.15;
                    fBest = payload?.refineCenterU
                        ? anchorRef
                        : Math.min(fBestGlobal, Math.max(anchorRef, 0.35 * fBestGlobal + 0.65 * duelAnchorPred.muMean));
                }
                const duelInfoWeight = Number.isFinite(Number(payload?.duelInfoWeight))
                    ? Number(payload.duelInfoWeight)
                    : (isDuel ? 1.35 : 0.45);
                const minDist = isDuel
                    ? Math.max(payload?.refineCenterU ? 0.045 : 0.14, Number(payload?.minDist ?? 0.14))
                    : (isFrontier ? Math.max(0.14, Number(payload?.minDist ?? 0.14)) : Number(payload?.minDist ?? 0.08));
                const recentCoords = Array.isArray(payload?.recentCoords) ? [...payload.recentCoords] : [];
                if (isDuel && Array.isArray(anchorCoord) && anchorCoord.length === SENSATION_SPACE_DIM) {
                    recentCoords.push(anchorCoord);
                }
                const ctx = {
                    strategy: isDuel ? (isDuelCrossNiche ? 'frontier' : 'qd_logei') : (payload?.strategy || 'qd_logei'),
                    probeMode,
                    fBest,
                    beta: Number(payload?.beta ?? 1.25),
                    maxAversion: Number(payload?.maxAversion ?? 0.28),
                    tau: qdAtlas.isThresholdTau,
                    recentCoords,
                    minDist,
                    visitCounts: qdAtlas.visitCounts,
                    duelAnchorPred,
                    duelInfoWeight,
                    lockedDims,
                    refineCenterU: payload?.refineCenterU || null,
                    refineRadius: payload?.refineRadius
                };
                const batchRes = await webgpu.scoreCandidatesBatch(gp, poolFlat, ctx, 16);
                suggestion = refineTopCandidatesWithGrad(gp, batchRes.topSeeds, ctx, { steps: 12 });
            }

            const currentX = suggestion ? suggestion.u : (payload?.currentX || null);
            const projection2D = ensemble.compute2DProjection(cachedTrials, currentX, payload?.smartTrail || [], duelPseudo);
            const extraBoundPts = [
                ...(svgdParticles || []).map(p => ensemble.projectWithBasis(p, projection2D.basis)),
                ...(Array.isArray(payload?.duelCoords) ? payload.duelCoords.map(c => ensemble.projectWithBasis(c, projection2D.basis)) : []),
                ...(Array.isArray(payload?.sweepWaypoints) ? payload.sweepWaypoints.map(c => ensemble.projectWithBasis(c, projection2D.basis)) : [])
            ];
            const bounds = computeBounds(projection2D, extraBoundPts);
            const liftedAnchors = attachTrialCoordsForLifting(projection2D, cachedTrials);
            const contourMap = gp.fitted && bounds
                ? await webgpu.renderContourGrid(gp, projection2D.basis, bounds, liftedAnchors, {
                    tau: qdAtlas.isThresholdTau,
                    maxAversion: Number(payload?.maxAversion ?? 0.28)
                })
                : null;

            const gpTransfer = gp.packTransferState();
            const flatWeights = ensemble.trained ? ensemble.packWeightsFlat() : null;
            const transfer = [];
            if (contourMap?.rgba?.buffer) transfer.push(contourMap.rgba.buffer);
            if (flatWeights?.buffer) transfer.push(flatWeights.buffer);
            appendGpTransferBuffers(gpTransfer, transfer);

            self.postMessage(
                {
                    id,
                    ok: true,
                    data: {
                        stats: { ...gp.lastFitStats, ensembleLoss: ensemble.lastTrainStats?.loss ?? 0, nnPriorBlend: gp.nnPriorBlend },
                        suggestion,
                        gpTransfer,
                        flatWeights,
                        ensembleTrained: ensemble.trained,
                        nnPriorBlend: gp.nnPriorBlend,
                        qdAtlas,
                        svgdParticles,
                        ardRelevance: gp.getArdRelevance(),
                        gpuInfo,
                        contourMap,
                        projection2D
                    }
                },
                transfer
            );
            return;
        }

        if (type === 'planRidgeSweep') {
            if (Array.isArray(payload?.trials)) cachedTrials = payload.trials;
            if (Array.isArray(payload?.pairs)) cachedPairs = payload.pairs;
            if (payload?.labPrior !== undefined) gp.setLabPrior(payload.labPrior);
            if (!gp.fitted && (cachedTrials.length > 0 || cachedPairs.length > 0)) {
                gp.fit(cachedTrials, cachedPairs, { optimizeHyperparams: false });
            }
            if (!qdAtlas && (cachedTrials.length > 0 || cachedPairs.length > 0)) {
                qdAtlas = computeQDAtlas(gp, cachedTrials, svgdParticles, {
                    maxAversion: Number(payload?.maxAversion ?? 0.28),
                    pairs: cachedPairs
                });
            }
            const ridge = generateRidgeSweepLine(gp, {
                trials: cachedTrials,
                pairs: cachedPairs,
                svgdParticles,
                qdAtlas,
                prototypes,
                lockedDims: payload?.lockedDims || null,
                stingFloorHzByPad: gp.labPrior?.stingFloorHzByPad || null,
                maxAversion: Number(payload?.maxAversion ?? 0.28),
                round: Number(payload?.round ?? 1),
                lineType: payload?.lineType || 'auto',
                anchorU: payload?.anchorU || null,
                refineRadius: payload?.refineRadius || null
            });
            self.postMessage({ id, ok: true, data: { ridge } });
            return;
        }

        if (type === 'planGeodesic') {
            if (!gp.fitted && (cachedTrials.length > 0 || cachedPairs.length > 0)) {
                gp.fit(cachedTrials, cachedPairs, { optimizeHyperparams: false });
            }
            const duelPseudo = extractDuelPseudoTrials(cachedPairs);
            const fallbackCandidates = Array.isArray(payload?.fallbackCandidates) && payload.fallbackCandidates.length > 0
                ? payload.fallbackCandidates
                : [...cachedTrials, ...duelPseudo]
                    .filter(t => t && Array.isArray(t.u) && (t.aversion ?? 0) < 0.30)
                    .sort((a, b) => (b.reward || 0) - (a.reward || 0))
                    .slice(0, 12)
                    .map(t => t.u);
            const geodesic = planGeodesicMorph(gp, payload?.startU, svgdParticles, {
                recentCoords: payload?.recentCoords || [],
                recentTargetCells: payload?.recentTargetCells || [],
                recentTargetCoords: payload?.recentTargetCoords || [],
                fallbackCandidates,
                lockedDims: payload?.lockedDims || null,
                transitionModel: payload?.transitionModel || null,
                useContrastChoreography: payload?.useContrastChoreography !== false,
                tau: qdAtlas?.isThresholdTau ?? 0.65,
                maxAversion: Number(payload?.maxAversion ?? 0.28)
            });
            self.postMessage({ id, ok: true, data: { geodesic } });
            return;
        }

        if (type === 'projection') {
            const trials = Array.isArray(payload?.trials) ? payload.trials : cachedTrials;
            const pairs = Array.isArray(payload?.pairs) ? payload.pairs : cachedPairs;
            const maxAv = Number(payload?.maxAversion ?? 0.28);
            const duelPseudo = extractDuelPseudoTrials(pairs);
            if (gp.fitted && (trials.length > 0 || duelPseudo.length > 0 || svgdParticles.length > 0)) {
                qdAtlas = computeQDAtlas(gp, trials, svgdParticles, { maxAversion: maxAv, pairs });
                const islandRes = clusterIslands(svgdParticles, gp, qdAtlas.isThresholdTau, maxAv);
                qdAtlas.islands = islandRes.islands;
                qdAtlas.islandCount = islandRes.islandCount;
            }
            const projection2D = ensemble.compute2DProjection(trials, payload?.currentX || null, payload?.smartTrail || [], duelPseudo);
            const extraBoundPts = [
                ...(svgdParticles || []).map(p => ensemble.projectWithBasis(p, projection2D.basis)),
                ...(Array.isArray(payload?.duelCoords) ? payload.duelCoords.map(c => ensemble.projectWithBasis(c, projection2D.basis)) : []),
                ...(Array.isArray(payload?.sweepWaypoints) ? payload.sweepWaypoints.map(c => ensemble.projectWithBasis(c, projection2D.basis)) : [])
            ];
            const bounds = computeBounds(projection2D, extraBoundPts);
            const liftedAnchors = attachTrialCoordsForLifting(projection2D, trials);
            const contourMap = gp.fitted && bounds
                ? await webgpu.renderContourGrid(gp, projection2D.basis, bounds, liftedAnchors, {
                    tau: qdAtlas?.isThresholdTau ?? 0.65,
                    maxAversion: maxAv
                })
                : null;
            const transfer = [];
            if (contourMap?.rgba?.buffer) transfer.push(contourMap.rgba.buffer);
            self.postMessage({ id, ok: true, data: { projection2D, qdAtlas, contourMap, gpuInfo: webgpu.info } }, transfer);
            return;
        }

        self.postMessage({ id, ok: false, error: `Unknown worker message type: ${type}` });
    } catch (err) {
        self.postMessage({ id, ok: false, error: err?.message || String(err) });
    }
}
