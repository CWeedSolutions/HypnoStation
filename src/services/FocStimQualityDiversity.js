/**
 * FocStimQualityDiversity.js
 * Tier 2 Next-Generation Ideal Sensation Space (iS) Engine:
 * - Numerically stable LogEI (Ament et al., NeurIPS 2023) & Safe Straddle Level-Set Estimation
 * - 36-Cell Perceptual Quality-Diversity Archive (QD-iS)
 * - 24-Particle Stein Variational Gradient Descent (SVGD) & Island Clustering
 * - 8-Waypoint Minimum-Barrier Geodesic Morphing + Catmull-Rom Trajectory Evaluation
 */

import {
    SENSATION_SPACE_DIM,
    QD_ANATOMY_BINS,
    QD_RHYTHM_BINS,
    QD_FIELD_BINS,
    QD_TOTAL_CELLS,
    applyLockedDimsToCoord,
    clamp01,
    sanitizeCoordinate,
    getDefaultCoordinate,
    coordinateDistance,
    computePerceptualDescriptor,
    extractDuelPseudoTrials,
    projectCoordinateAboveStingFloor,
    synthesizeNicheSeedCoordinate,
    summarizeCoordinateComparison
} from './FocStimSensationSpace.js';

const INV_SQRT2 = Math.SQRT1_2;
const INV_SQRT2PI = 1 / Math.sqrt(2 * Math.PI);

function normPdf(z) {
    return INV_SQRT2PI * Math.exp(-0.5 * z * z);
}

function erfApprox(x) {
    const sign = x >= 0 ? 1 : -1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
    return sign * y;
}

function normCdf(z) {
    return 0.5 * (1 + erfApprox(z * INV_SQRT2));
}

/**
 * Numerically stable log(z * Phi(z) + phi(z)) from Ament et al. (NeurIPS 2023).
 * Never underflows to -Infinity or NaN even at extreme negative z (e.g. z = -35).
 */
export function logExpectedImprovementTerm(z) {
    if (!Number.isFinite(z)) return -1e6;
    if (z > 4.0) {
        // For large positive z, z*Phi(z) + phi(z) ~= z + exp(-z^2/2)/(sqrt(2pi)*z^2)
        return Math.log(z + normPdf(z) / (z * z));
    }
    if (z >= -5.0) {
        const val = Math.max(1e-18, z * normCdf(z) + normPdf(z));
        return Math.log(val);
    }
    // Asymptotic branch for z < -5:
    // z*Phi(z) + phi(z) ~= phi(z) / z^2 * (1 - 3/z^2)
    const invZ2 = 1 / (z * z);
    const corr = Math.max(0.1, 1 - 3 * invZ2);
    return -0.5 * z * z - 0.5 * Math.log(2 * Math.PI) - 2 * Math.log(-z) + Math.log(corr);
}

/**
 * Logistic-BALD mutual information gain I(y_duel; f | D) via 3-point Gauss-Hermite quadrature.
 */
export function computeBaldDuelInfoGain(muCand, stdCand, muAnchor, stdAnchor, temp = 0.65) {
    const varSum = Math.max(0, stdCand * stdCand + stdAnchor * stdAnchor);
    if (varSum <= 1e-10) return 0;
    const s = Math.sqrt(varSum) / temp;
    const m = (muCand - muAnchor) / temp;
    const sig = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
    const binH = (p) => {
        const pc = Math.max(1e-7, Math.min(1 - 1e-7, p));
        return -(pc * Math.log(pc) + (1 - pc) * Math.log(1 - pc));
    };
    const d = 1.7320508075688772 * s;
    const pLo = sig(m - d);
    const pMid = sig(m);
    const pHi = sig(m + d);
    const pMarg = (pLo + 4 * pMid + pHi) / 6;
    const condH = (binH(pLo) + 4 * binH(pMid) + binH(pHi)) / 6;
    return Math.max(0, binH(pMarg) - condH);
}

function _sanitizeDim(u, dim = SENSATION_SPACE_DIM) {
    if (dim === SENSATION_SPACE_DIM) return sanitizeCoordinate(u);
    const out = new Array(dim);
    for (let d = 0; d < dim; d++) {
        const v = Array.isArray(u) || ArrayBuffer.isView(u) ? Number(u[d]) : 0.5;
        out[d] = Number.isFinite(v) ? clamp01(v) : 0.5;
    }
    return out;
}

function _applyLocksDim(u, lockedDims, dim = SENSATION_SPACE_DIM) {
    if (dim === SENSATION_SPACE_DIM) return applyLockedDimsToCoord(u, lockedDims);
    const out = _sanitizeDim(u, dim);
    if (lockedDims && typeof lockedDims === 'object') {
        for (const [k, v] of Object.entries(lockedDims)) {
            const idx = Number(k);
            if (Number.isInteger(idx) && idx >= 0 && idx < dim && Number.isFinite(Number(v))) {
                out[idx] = clamp01(Number(v));
            }
        }
    }
    return out;
}

function _distDim(a, b, dim = SENSATION_SPACE_DIM) {
    if (dim === SENSATION_SPACE_DIM) return coordinateDistance(a, b);
    let s = 0;
    for (let d = 0; d < dim; d++) {
        const df = (Number(a[d]) || 0) - (Number(b[d]) || 0);
        s += df * df;
    }
    return Math.sqrt(s / Math.max(1, dim));
}

/**
 * Scores a candidate prediction `{ muMean, muStd, pBadMean, pBadUcb }` under the selected strategy.
 */
export function scoreCandidateAcquisition(pred, ctx = {}) {
    const strategy = ctx.strategy || 'qd_logei';
    const fBest = Number(ctx.fBest ?? 0.5);
    const beta = Number(ctx.beta ?? 1.25);
    const maxAversion = Math.max(0.05, Number(ctx.maxAversion ?? 0.28));
    const tau = Number(ctx.tau ?? 0.70);
    const descFn = typeof ctx.descriptorFn === 'function' ? ctx.descriptorFn : computePerceptualDescriptor;
    const counts = ctx.visitCounts || ctx.qdAtlas?.visitCounts || ctx.qdAtlas?.cellCounts || null;
    let derivedCellVisits = Number(ctx.cellVisits);
    if (!Number.isFinite(derivedCellVisits) && Array.isArray(ctx.u) && counts) {
        const cIdx = descFn(ctx.u).cellIdx;
        derivedCellVisits = Number(counts[cIdx] ?? 0);
    }
    const nicheNovelty = ctx.nicheNovelty !== undefined
        ? Number(ctx.nicheNovelty)
        : (Number.isFinite(derivedCellVisits) ? (1.0 / Math.sqrt(1.0 + Math.max(0, derivedCellVisits))) : 0);

    const mu = Number(pred.muMean) || 0;
    const std = Math.max(1e-4, Number(pred.muStd) || 0.1);
    const pBad = Number(pred.pBadUcb ?? pred.pBadMean ?? 0);

    if (strategy === 'straddle' || (strategy === 'qd_logei' && ctx.probeMode === 'straddle')) {
        const straddle = 1.96 * std - Math.abs(mu - tau);
        const riskPen = pBad > maxAversion ? 12.0 * (pBad - maxAversion) : 0;
        return straddle - riskPen + 0.25 * nicheNovelty;
    }

    if (strategy === 'ucb') {
        const riskPen = pBad > maxAversion
            ? (1.5 * maxAversion + 8.0 * (pBad - maxAversion))
            : 1.5 * pBad;
        return mu + beta * std - riskPen;
    }

    if (strategy === 'thompson') {
        const rng = ctx.rng || Math.random;
        const u1 = Math.max(1e-7, rng());
        const u2 = rng();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        const riskPen = pBad > maxAversion
            ? (1.5 * maxAversion + 8.0 * (pBad - maxAversion))
            : 1.5 * pBad;
        return mu + beta * std * z - riskPen;
    }

    if (strategy === 'frontier') {
        const emptyBonus = (Number.isFinite(derivedCellVisits) && derivedCellVisits < 0.5) ? 0.65 : 0.0;
        const safePen = pBad > maxAversion
            ? (1.2 * maxAversion + 18.0 * (pBad - maxAversion))
            : 1.2 * pBad;
        const muTie = 0.15 * Math.max(-0.5, Math.min(0.8, mu));
        return 2.2 * std + 1.35 * nicheNovelty + emptyBonus + muTie - safePen;
    }

    // Default: 'qd_logei' (Constrained LogEI + QD niche novelty + optional BALD duel info gain)
    const z = (mu - fBest) / std;
    const logEi = logExpectedImprovementTerm(z) + Math.log(std);
    const safeMargin = pBad <= maxAversion
        ? Math.log(Math.max(1e-3, 1 - 0.7 * (pBad / maxAversion)))
        : -6.0 - 15.0 * (pBad - maxAversion);
    let duelGain = 0;
    if (ctx.duelAnchorPred && Number.isFinite(ctx.duelAnchorPred.muMean) && pBad <= maxAversion) {
        const dw = Number(ctx.duelInfoWeight ?? 0.45);
        const rawAStd = Number(ctx.duelAnchorPred.muStd);
        const aStd = Math.max(0.05, Number.isFinite(rawAStd) ? rawAStd : 0.25);
        duelGain = dw * computeBaldDuelInfoGain(mu, std, ctx.duelAnchorPred.muMean, aStd);
    }
    return logEi + safeMargin + 0.35 * nicheNovelty + duelGain;
}

/**
 * Builds the 36-cell Perceptual Quality-Diversity Archive (QD-iS).
 */
export function computeQDAtlas(surrogate, trials = [], svgdParticles = [], options = {}) {
    const D = Number(options.dim) || Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof options.descriptorFn === 'function' ? options.descriptorFn : computePerceptualDescriptor;
    const maxAversion = Number(options.maxAversion ?? 0.28);
    const cachedTrialPreds = [];
    const safeJScores = [];
    const safeRewards = [];
    const baseTrials = Array.isArray(trials) ? trials : [];
    const duelPseudo = (D === SENSATION_SPACE_DIM && Array.isArray(options.pairs) && options.pairs.length > 0)
        ? extractDuelPseudoTrials(options.pairs).filter(dp => !baseTrials.some(t => t && Array.isArray(t.u) && _distDim(t.u, dp.u, D) < 0.03))
        : [];
    const obsList = duelPseudo.length > 0 ? [...baseTrials, ...duelPseudo] : baseTrials;
    for (const t of obsList) {
        if (!t || !Array.isArray(t.u) || t.u.length < D) continue;
        const pred = surrogate.predict(t.u);
        cachedTrialPreds.push({ t, pred });
        if (Number.isFinite(t.reward) && (t.aversion ?? 0) < 0.35) {
            safeRewards.push(t.reward);
            const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
            if (surrogate.fitted && pBad <= maxAversion + 0.06) {
                safeJScores.push(pred.muMean - 0.35 * pred.muStd);
            }
        }
    }

    let autoTau = 0.55;
    if (safeJScores.length >= 4) {
        safeJScores.sort((a, b) => a - b);
        autoTau = safeJScores[Math.min(safeJScores.length - 1, Math.floor(safeJScores.length * 0.72))];
    } else if (safeRewards.length >= 4) {
        safeRewards.sort((a, b) => a - b);
        autoTau = safeRewards[Math.min(safeRewards.length - 1, Math.floor(safeRewards.length * 0.72))] - 0.18;
    }
    const tau = Math.max(0.45, Math.min(1.15, Number(options.tau ?? autoTau)));

    const cells = new Array(QD_TOTAL_CELLS).fill(null);
    const visitCounts = new Int32Array(QD_TOTAL_CELLS);

    const considerPoint = (u, rewardHint = null, isParticle = false, precomputedPred = null) => {
        if (!Array.isArray(u) || u.length < D) return;
        const desc = descFn(u);
        if (!isParticle) visitCounts[desc.cellIdx] += 1;

        const pred = precomputedPred || surrogate.predict(u);
        const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
        if (pBad > maxAversion + 0.06) return;

        const jScore = pred.muMean - 0.35 * pred.muStd;
        const existing = cells[desc.cellIdx];
        if (!existing || jScore > existing.jScore) {
            cells[desc.cellIdx] = {
                cellIdx: desc.cellIdx,
                cellLabel: desc.cellLabel,
                anatomyBin: desc.anatomyBin,
                rhythmBin: desc.rhythmBin,
                fieldBin: desc.fieldBin,
                u: _sanitizeDim(u, D),
                jScore: Math.round(jScore * 1000) / 1000,
                muMean: Math.round(pred.muMean * 1000) / 1000,
                muStd: Math.round(pred.muStd * 1000) / 1000,
                pBadUcb: Math.round(pBad * 1000) / 1000,
                rewardHint: rewardHint !== null ? Math.round(rewardHint * 1000) / 1000 : null,
                inIS: jScore >= tau && pBad <= maxAversion,
                visitCount: visitCounts[desc.cellIdx]
            };
        }
    };

    for (const item of cachedTrialPreds) {
        if ((item.t.aversion ?? 0) < 0.50) {
            considerPoint(item.t.u, item.t.reward ?? null, false, item.pred);
        }
    }
    for (const p of (svgdParticles || [])) {
        considerPoint(p, null, true, null);
    }

    let coverageCount = 0;
    let isCellCount = 0;
    const elites = [];
    for (let c = 0; c < QD_TOTAL_CELLS; c++) {
        if (cells[c]) {
            cells[c].visitCount = visitCounts[c];
            coverageCount++;
            if (cells[c].inIS) isCellCount++;
            elites.push(cells[c]);
        }
    }
    elites.sort((a, b) => b.jScore - a.jScore);

    return {
        totalCells: QD_TOTAL_CELLS,
        coverageCount,
        isCellCount,
        isThresholdTau: Math.round(tau * 1000) / 1000,
        visitCounts: Array.from(visitCounts),
        cells,
        elites
    };
}

/**
 * Refines top candidate seeds via 12 projected gradient-ascent steps on the GP surrogate.
 */
export function refineTopCandidatesWithGrad(surrogate, seedCoords = [], ctx = {}, options = {}) {
    if (!Array.isArray(seedCoords) || seedCoords.length === 0) return null;
    const steps = Math.max(4, Math.min(20, Number(options.steps ?? 12)));
    const lr = Number(options.lr ?? 0.022);
    const trustRadius = Math.max(0.05, Number(options.trustRadius ?? 0.18));
    const D = Number(options.dim ?? ctx.dim) || Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof (options.descriptorFn || ctx.descriptorFn) === 'function' ? (options.descriptorFn || ctx.descriptorFn) : computePerceptualDescriptor;
    const recentCoords = Array.isArray(ctx.recentCoords) ? ctx.recentCoords : [];
    const minDist = Number(ctx.minDist ?? 0.08);
    const visitCounts = ctx.visitCounts || null;
    const rawLocks = (ctx.lockedDims && typeof ctx.lockedDims === 'object')
        ? ctx.lockedDims
        : ((options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null);
    const lockedDims = rawLocks;
    const refineCenterU = (Array.isArray(ctx.refineCenterU) && ctx.refineCenterU.length === D)
        ? _sanitizeDim(ctx.refineCenterU, D)
        : null;
    const refineRadius = Number.isFinite(Number(ctx.refineRadius)) ? Math.max(0.05, Number(ctx.refineRadius)) : null;

    let bestItem = null;
    let bestScore = -Infinity;

    const evalScore = (u) => {
        const pred = surrogate.predict(u);
        const desc = descFn(u);
        const vc = visitCounts ? (visitCounts[desc.cellIdx] || 0) : 1;
        const nicheNovelty = 1.0 / Math.sqrt(1.0 + Math.max(0, vc));
        const sc = scoreCandidateAcquisition(pred, { ...ctx, descriptorFn: descFn, nicheNovelty, cellVisits: vc });
        return { pred, sc };
    };

    for (let s = 0; s < seedCoords.length; s++) {
        const seed = _applyLocksDim(seedCoords[s], lockedDims, D);
        const cur = [...seed];
        let bestSeedCoord = [...seed];
        let bestSeedEv = evalScore(bestSeedCoord);

        if (surrogate.fitted) {
            for (let it = 0; it < steps; it++) {
                const { gradMu, gradVarMu, gradPBad, muMean, muStd, pBadUcb } = surrogate.objectiveAndGrad(cur, {
                    betaUncertainty: 0.0,
                    safeThreshold: ctx.maxAversion ?? 0.28,
                    safeLambda: 5.0
                });
                const isStraddle = ctx.strategy === 'straddle' || (ctx.strategy === 'qd_logei' && ctx.probeMode === 'straddle');
                const maxAv = Math.max(0.05, Number(ctx.maxAversion ?? 0.28));
                const fBest = Number(ctx.fBest ?? 0.5);
                const std = Math.max(1e-4, muStd);
                const inv2Std = 1 / (2 * std);

                let gScaleMu = 1.0;
                let gScaleStd = 0.25;
                if (ctx.strategy === 'frontier') {
                    gScaleMu = 0.10;
                    gScaleStd = 2.40;
                } else if (!isStraddle) {
                    const z = (muMean - fBest) / std;
                    const pNorm = normCdf(z);
                    gScaleMu = Math.max(0.05, pNorm);
                    gScaleStd = Math.max(0.02, normPdf(z));
                } else {
                    const signTau = muMean >= (ctx.tau ?? 0.7) ? -1 : 1;
                    gScaleMu = signTau;
                    gScaleStd = 1.96;
                }
                if (ctx.strategy !== 'frontier' && !isStraddle && ctx.duelAnchorPred && Number.isFinite(ctx.duelAnchorPred.muMean) && pBadUcb <= maxAv) {
                    const dw = Number(ctx.duelInfoWeight ?? 0.45);
                    const aMu = ctx.duelAnchorPred.muMean;
                    const rawAStd = Number(ctx.duelAnchorPred.muStd);
                    const aStd = Math.max(0.05, Number.isFinite(rawAStd) ? rawAStd : 0.25);
                    const epsB = 1e-3;
                    const dBaldMu = (computeBaldDuelInfoGain(muMean + epsB, std, aMu, aStd) - computeBaldDuelInfoGain(muMean - epsB, std, aMu, aStd)) / (2 * epsB);
                    const stdLo = Math.max(1e-4, std - epsB);
                    const dBaldStd = (computeBaldDuelInfoGain(muMean, std + epsB, aMu, aStd) - computeBaldDuelInfoGain(muMean, stdLo, aMu, aStd)) / Math.max(1e-6, (std + epsB) - stdLo);
                    gScaleMu += dw * dBaldMu;
                    gScaleStd += dw * dBaldStd;
                }
                const penScale = ctx.strategy === 'frontier'
                    ? (pBadUcb > maxAv ? -14.0 : -1.5)
                    : (pBadUcb > maxAv ? -10.0 : -1.0);

                for (let d = 0; d < D; d++) {
                    if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                        cur[d] = clamp01(Number(lockedDims[d]));
                        continue;
                    }
                    const isDisc = (d === 5 || d === 11 || d === 21);
                    const gStd = inv2Std * gradVarMu[d];
                    let gTot;
                    if (!isDisc) {
                        gTot = gScaleMu * gradMu[d] + gScaleStd * gStd + penScale * gradPBad[d];
                        if (gTot > 0 && cur[d] > 0.88) {
                            gTot *= Math.max(0.05, (1.0 - cur[d]) / 0.12);
                        } else if (gTot < 0 && cur[d] < 0.12) {
                            gTot *= Math.max(0.05, cur[d] / 0.12);
                        }
                        if (cur[d] > 0.94) {
                            gTot -= 0.45 * ((cur[d] - 0.94) / 0.06);
                        } else if (cur[d] < 0.06) {
                            gTot += 0.45 * ((0.06 - cur[d]) / 0.06);
                        }
                    } else {
                        const edgeTaper = Math.min(1.0, cur[d] / 0.08, (1.0 - cur[d]) / 0.08);
                        gTot = gScaleMu * gradMu[d] + gScaleStd * edgeTaper * gStd + penScale * gradPBad[d];
                    }
                    let lo = Math.max(isDisc ? 0 : 0.02, seed[d] - trustRadius);
                    let hi = Math.min(isDisc ? 1 : 0.98, seed[d] + trustRadius);
                    if (lo > hi) {
                        const clampedSeed = isDisc ? clamp01(seed[d]) : Math.max(0.02, Math.min(0.98, seed[d]));
                        lo = clampedSeed;
                        hi = clampedSeed;
                    }
                    if (refineCenterU && refineRadius !== null) {
                        lo = Math.max(lo, clamp01(refineCenterU[d] - refineRadius));
                        hi = Math.min(hi, clamp01(refineCenterU[d] + refineRadius));
                        if (!isDisc) {
                            lo = Math.max(0.02, lo);
                            hi = Math.min(0.98, hi);
                        }
                        if (lo > hi) {
                            const refMid = clamp01(refineCenterU[d]);
                            const clampedRef = isDisc ? refMid : Math.max(0.02, Math.min(0.98, refMid));
                            lo = clampedRef;
                            hi = clampedRef;
                        }
                    }
                    const nextVal = cur[d] + lr * Math.max(-2.5, Math.min(2.5, gTot));
                    cur[d] = nextVal < lo ? lo : (nextVal > hi ? hi : nextVal);
                }

                const stepEv = evalScore(cur);
                if (stepEv.sc > bestSeedEv.sc) {
                    bestSeedCoord = [...cur];
                    bestSeedEv = stepEv;
                } else if (stepEv.sc < bestSeedEv.sc - 1.5) {
                    for (let d = 0; d < D; d++) {
                        cur[d] = 0.5 * (cur[d] + bestSeedCoord[d]);
                    }
                }
            }
        }

        let minRecentD = Infinity;
        for (const rc of recentCoords) {
            const dist = coordinateDistance(bestSeedCoord, rc);
            if (dist < minRecentD) minRecentD = dist;
        }
        const tooClose = minRecentD < minDist;
        const crowdPen = (recentCoords.length > 0 && minRecentD < 0.18)
            ? 0.9 * (1.0 - minRecentD / 0.18)
            : 0.0;
        const { pred, sc } = bestSeedEv;
        const adjScore = (tooClose ? sc - 5.0 : sc) - crowdPen;
        if (adjScore > bestScore) {
            bestScore = adjScore;
            bestItem = { u: bestSeedCoord, prediction: pred, score: adjScore };
        }
    }

    return bestItem;
}

/**
 * Runs K = 24 Stein Variational Gradient Descent (SVGD) particles targeting the
 * safe Ideal Sensation Space density p(x) ~ exp(J(x) / T).
 */
export function runSVGDParticles(surrogate, initialParticles = [], options = {}) {
    const K = Math.max(6, Math.min(36, Number(options.numParticles ?? 24)));
    const D = Number(options.dim) || Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof options.descriptorFn === 'function' ? options.descriptorFn : computePerceptualDescriptor;
    const iters = Math.max(4, Math.min(30, Number(options.iters ?? 16)));
    const stepSize = Number(options.stepSize ?? 0.08);
    const temp = Math.max(0.05, Number(options.temperature ?? 0.30));
    const prototypes = Array.isArray(options.prototypes) ? options.prototypes : [];
    const trials = Array.isArray(options.trials) ? options.trials : [];
    const pairs = Array.isArray(options.pairs) ? options.pairs : [];
    const lockedDims = (options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null;

    const countPinnedContDims = (u) => {
        let pinned = 0;
        for (let d = 0; d < D; d++) {
            if (D === SENSATION_SPACE_DIM && (d === 5 || d === 11 || d === 21)) continue;
            if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) continue;
            const v = Number(u[d]);
            if (v <= 0.015 || v >= 0.985) pinned++;
        }
        return pinned;
    };

    const scoreObs = (u, rewardHint = 0) => {
        let q = Number(rewardHint) || 0;
        if (surrogate && surrogate.fitted) {
            const pred = surrogate.predict(u);
            q = pred.muMean - 0.25 * pred.muStd;
        }
        if (countPinnedContDims(u) >= Math.floor(D * 0.35)) q -= 0.50;
        return q;
    };

    const duelPseudo = (D === SENSATION_SPACE_DIM && pairs.length > 0) ? extractDuelPseudoTrials(pairs) : [];
    const allObs = duelPseudo.length > 0 ? [...trials, ...duelPseudo] : trials;
    const safeObs = allObs.filter(t => t && Array.isArray(t.u) && t.u.length === D && (t.aversion ?? 0) < 0.30);

    const byCell = new Map();
    for (const t of safeObs) {
        const cleanU = _applyLocksDim(t.u, lockedDims, D);
        const desc = descFn(cleanU);
        const q = scoreObs(cleanU, t.reward || 0);
        if (!byCell.has(desc.cellIdx)) byCell.set(desc.cellIdx, []);
        byCell.get(desc.cellIdx).push({ u: cleanU, q });
    }
    const cellList = [];
    for (const [cellIdx, list] of byCell.entries()) {
        list.sort((a, b) => b.q - a.q);
        cellList.push({ cellIdx, items: list, topQ: list[0].q, cursor: 0 });
    }
    cellList.sort((a, b) => b.topQ - a.topQ);

    const particles = [];
    const usedCellCounts = new Map();
    const warmLimit = Math.floor(K * 0.5);
    const warmCands = [];
    for (const p of (initialParticles || [])) {
        if (!Array.isArray(p) || p.length !== D) continue;
        const cleanP = _applyLocksDim(p, lockedDims, D);
        if (countPinnedContDims(cleanP) >= Math.floor(D * 0.35)) continue;
        const desc = descFn(cleanP);
        warmCands.push({ u: cleanP, cellIdx: desc.cellIdx, q: scoreObs(cleanP, 0) });
    }
    warmCands.sort((a, b) => b.q - a.q);
    for (const wc of warmCands) {
        if (particles.length >= warmLimit) break;
        const cc = usedCellCounts.get(wc.cellIdx) || 0;
        if (cc >= 2) continue;
        particles.push(wc.u);
        usedCellCounts.set(wc.cellIdx, cc + 1);
    }

    // Seed 1 best safe obs per unrepresented distinct cell first
    for (const cell of cellList) {
        if (particles.length >= K) break;
        if ((usedCellCounts.get(cell.cellIdx) || 0) > 0) continue;
        particles.push([...cell.items[0].u]);
        cell.cursor = 1;
        usedCellCounts.set(cell.cellIdx, 1);
    }

    // Fill remaining slots round-robin across distinct cells (skipping near-duplicates when possible)
    let madeProgress = true;
    while (particles.length < K && madeProgress) {
        madeProgress = false;
        for (const cell of cellList) {
            if (particles.length >= K) break;
            while (cell.cursor < cell.items.length) {
                const cand = cell.items[cell.cursor++].u;
                const isDup = particles.some(existing => coordinateDistance(existing, cand) < 0.01);
                if (!isDup) {
                    particles.push([...cand]);
                    madeProgress = true;
                    break;
                }
            }
        }
    }

    for (let i = 0; particles.length < K && i < prototypes.length; i++) {
        particles.push(applyLockedDimsToCoord(prototypes[i].u, lockedDims));
    }
    while (particles.length < K) {
        particles.push(applyLockedDimsToCoord(Array.from({ length: D }, (_, d) => clamp01(0.06 + 0.88 * (((particles.length * 37 + d * 19) % 97) / 97))), lockedDims));
    }

    const grads = Array.from({ length: K }, () => new Float64Array(D));
    const distSqMat = new Float64Array(K * K);
    const nextParticles = Array.from({ length: K }, () => new Array(D));

    for (let it = 0; it < iters; it++) {
        for (let i = 0; i < K; i++) {
            const { gradX } = surrogate.objectiveAndGrad(particles[i], {
                betaUncertainty: options.betaUncertainty ?? 0.35,
                safeThreshold: options.safeThreshold ?? 0.16,
                safeLambda: options.safeLambda ?? 5.0
            });
            grads[i].set(gradX);
        }

        // Pairwise normalized squared distances & median bandwidth heuristic
        const dists = [];
        for (let i = 0; i < K; i++) {
            for (let j = i + 1; j < K; j++) {
                let d2 = 0;
                for (let d = 0; d < D; d++) {
                    const df = particles[i][d] - particles[j][d];
                    d2 += df * df;
                }
                d2 /= D;
                distSqMat[i * K + j] = d2;
                distSqMat[j * K + i] = d2;
                dists.push(d2);
            }
        }
        dists.sort((a, b) => a - b);
        const med = dists.length > 0 ? Math.max(0.012, dists[Math.floor(dists.length * 0.5)]) : 0.05;
        const h = Math.max(0.015, med / Math.log(K + 1));
        const invDh = 1 / (D * h);

        for (let i = 0; i < K; i++) {
            for (let d = 0; d < D; d++) {
                if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                    nextParticles[i][d] = clamp01(Number(lockedDims[d]));
                    continue;
                }
                const isDisc = (d === 5 || d === 11 || d === 21);
                let phi = 0;
                for (let j = 0; j < K; j++) {
                    const d2 = distSqMat[j * K + i];
                    const kij = Math.exp(-d2 / h);
                    const gradScore = grads[j][d] / temp;
                    const gradK = 2 * invDh * (particles[i][d] - particles[j][d]) * kij;
                    phi += kij * gradScore + gradK;
                }
                phi /= K;
                const x = particles[i][d];
                if (!isDisc) {
                    if (phi > 0 && x > 0.86) {
                        phi *= Math.max(0.05, (1.0 - x) / 0.14);
                    } else if (phi < 0 && x < 0.14) {
                        phi *= Math.max(0.05, x / 0.14);
                    }
                    if (x > 0.94) {
                        phi -= 0.85 * ((x - 0.94) / 0.06);
                    } else if (x < 0.06) {
                        phi += 0.85 * ((0.06 - x) / 0.06);
                    }
                }
                const step = Math.max(-0.08, Math.min(0.08, stepSize * phi));
                const rawNext = clamp01(x + step);
                nextParticles[i][d] = isDisc ? rawNext : Math.max(0.02, Math.min(0.98, rawNext));
            }
        }
        for (let i = 0; i < K; i++) {
            particles[i] = [...nextParticles[i]];
        }
    }

    return particles;
}

/**
 * Clusters SVGD particles inside iS into distinct connected sensation islands.
 */
export function clusterIslands(particles, surrogate, tau = 0.65, maxAversion = 0.28, mergeDist = 0.22, descriptorFn = computePerceptualDescriptor) {
    const D = Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof descriptorFn === 'function' ? descriptorFn : computePerceptualDescriptor;
    const safe = [];
    for (const u of (particles || [])) {
        const pred = surrogate.predict(u);
        const J = pred.muMean - 0.35 * pred.muStd;
        if ((pred.pBadUcb ?? pred.pBadMean) <= maxAversion && J >= tau - 0.30) {
            safe.push({ u, J, muMean: pred.muMean, pBadUcb: pred.pBadUcb ?? pred.pBadMean });
        }
    }
    safe.sort((a, b) => b.J - a.J);

    const islands = [];
    for (const item of safe) {
        let assigned = false;
        for (const isl of islands) {
            if (_distDim(item.u, isl.bestU, D) < mergeDist) {
                isl.members.push(item.u);
                assigned = true;
                break;
            }
        }
        if (!assigned) {
            const desc = descFn(item.u);
            islands.push({
                id: islands.length,
                bestU: item.u,
                J: item.J,
                muMean: item.muMean,
                pBadUcb: item.pBadUcb,
                cellLabel: desc.cellLabel,
                members: [item.u]
            });
        }
    }
    return { islandCount: islands.length, islands };
}

/**
 * Plans an 8-waypoint Minimum-Barrier Geodesic trajectory from startU to a fresh iS peak
 * among the SVGD particles. Returns `bridgeMode: 'crossfade_xf'` if the ridge drops into
 * a dangerous/low-pleasure valley, or `'geodesic'` for smooth continuous morphing.
 */
export function planGeodesicMorph(surrogate, startU, svgdParticles = [], options = {}) {
    const D = Number(options.dim) || Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof options.descriptorFn === 'function' ? options.descriptorFn : computePerceptualDescriptor;
    const M = 8; // waypoints 0..7
    const lockedDims = (options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null;
    const start = _applyLocksDim(startU, lockedDims, D);
    const recentCoords = Array.isArray(options.recentCoords) ? options.recentCoords : [];
    const tau = Number(options.tau ?? 0.65);
    const maxAversion = Number(options.maxAversion ?? 0.28);
    const fallbackCandidates = Array.isArray(options.fallbackCandidates) ? options.fallbackCandidates : [];
    const steps = Math.max(4, Math.min(20, Number(options.steps ?? 18)));
    const transitionModel = options.transitionModel || null;
    const useContrast = options.useContrastChoreography !== false;
    const recentTargetCells = Array.isArray(options.recentTargetCells) ? options.recentTargetCells : [];
    const recentTargetCoords = Array.isArray(options.recentTargetCoords) ? options.recentTargetCoords : [];
    const deterministic = Boolean(options.deterministic);
    const rng = typeof options.rng === 'function' ? options.rng : Math.random;
    const startCellIdx = descFn(start).cellIdx;

    const cellCooldownMap = new Map();
    const numRecentCells = recentTargetCells.length;
    for (let idx = 0; idx < numRecentCells; idx++) {
        const cIdx = Number(recentTargetCells[idx]);
        if (!Number.isInteger(cIdx)) continue;
        const rec = (idx + 1) / Math.max(1, numRecentCells);
        const pen = 0.18 + 0.47 * rec;
        const prevPen = cellCooldownMap.get(cIdx) || 0;
        if (pen > prevPen) cellCooldownMap.set(cIdx, pen);
    }

    // Build unified deduplicated candidate pool across SVGD particles and fallback elites/modes
    const rawPool = [...(svgdParticles || []), ...(fallbackCandidates || [])];
    const unifiedPool = [];
    for (const candRaw of rawPool) {
        if (!Array.isArray(candRaw) || candRaw.length < D) continue;
        const cand = applyLockedDimsToCoord(candRaw, lockedDims);
        const pred = surrogate.predict(cand);
        const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
        const J = pred.muMean - 0.35 * pred.muStd;
        const cellIdx = computePerceptualDescriptor(cand).cellIdx;
        let dupIdx = -1;
        for (let k = 0; k < unifiedPool.length; k++) {
            if (unifiedPool[k].cellIdx === cellIdx && coordinateDistance(cand, unifiedPool[k].cand) < 0.07) {
                dupIdx = k;
                break;
            }
        }
        if (dupIdx >= 0) {
            if (J > unifiedPool[dupIdx].J) {
                unifiedPool[dupIdx] = { cand, pred, pBad, J, cellIdx };
            }
        } else {
            unifiedPool.push({ cand, pred, pBad, J, cellIdx });
        }
    }

    const pickTargetFromPool = (poolEntries, requireSafePBad = true, minDStart = 0.06, minJFloor = -Infinity) => {
        const eligible = [];
        for (const entry of poolEntries) {
            const { cand, pBad, J, cellIdx } = entry;
            const dStart = coordinateDistance(start, cand);
            if (dStart < minDStart) continue;
            if (requireSafePBad && pBad > maxAversion) continue;
            if (J < minJFloor) continue;
            let minRecent = 1.0;
            for (const rc of recentCoords) {
                const d = coordinateDistance(cand, rc);
                if (d < minRecent) minRecent = d;
            }
            const contrastBonus = (useContrast && transitionModel)
                ? scoreTransitionSynergy(transitionModel, start, cand)
                : 0;
            const sameCellPen = cellIdx === startCellIdx ? 0.40 : 0.0;
            const cellCooldownPen = cellCooldownMap.get(cellIdx) || 0.0;
            let targetProxPen = 0.0;
            for (const rt of recentTargetCoords) {
                if (!Array.isArray(rt) || rt.length < D) continue;
                const dT = coordinateDistance(cand, rt);
                if (dT < 0.18) {
                    const p = 0.45 * (1.0 - dT / 0.18);
                    if (p > targetProxPen) targetProxPen = p;
                }
            }
            const score = requireSafePBad
                ? (J + 0.45 * Math.min(0.4, minRecent) + 0.20 * Math.min(0.4, dStart) + contrastBonus - sameCellPen - cellCooldownPen - targetProxPen)
                : (-pBad * 10.0 + J + 0.25 * Math.min(0.4, minRecent) + 0.5 * contrastBonus - 0.5 * cellCooldownPen);
            eligible.push({ target: cand, contrastBonus, score });
        }
        if (eligible.length === 0) return null;
        eligible.sort((a, b) => b.score - a.score);
        if (deterministic || eligible.length === 1) {
            return { target: eligible[0].target, contrastBonus: eligible[0].contrastBonus };
        }
        const topScore = eligible[0].score;
        const nearTop = [];
        for (let i = 0; i < eligible.length && nearTop.length < 4; i++) {
            if (eligible[i].score >= topScore - 0.16) {
                nearTop.push(eligible[i]);
            }
        }
        if (nearTop.length <= 1) {
            return { target: eligible[0].target, contrastBonus: eligible[0].contrastBonus };
        }
        const weights = nearTop.map(c => Math.exp((c.score - topScore) / 0.08));
        const wSum = weights.reduce((a, b) => a + b, 0);
        let r = rng() * wSum;
        for (let i = 0; i < nearTop.length; i++) {
            r -= weights[i];
            if (r <= 0) {
                return { target: nearTop[i].target, contrastBonus: nearTop[i].contrastBonus };
            }
        }
        return { target: nearTop[nearTop.length - 1].target, contrastBonus: nearTop[nearTop.length - 1].contrastBonus };
    };

    // Tiered selection: high-J safe iS manifold -> any safe candidate -> safety fallback
    let picked = pickTargetFromPool(unifiedPool, true, 0.06, tau - 0.12);
    if (!picked) {
        picked = pickTargetFromPool(unifiedPool, true, 0.06, -Infinity);
    }
    if (!picked && unifiedPool.length > 0) {
        picked = pickTargetFromPool(unifiedPool, false, 0.04, -Infinity);
    }
    let target = picked?.target || null;
    const contrastBonus = Number((picked?.contrastBonus || 0).toFixed(3));
    if (!target) {
        target = applyLockedDimsToCoord(start.map((v, d) => clamp01(0.82 * v + 0.18 * (d % 2 === 0 ? 0.55 : 0.45))), lockedDims);
    }

    // Initialize 8 waypoints with a small deterministic orthogonal arch on continuous interior points to break saddle symmetry
    const waypoints = Array.from({ length: M }, (_, s) => {
        const a = s / (M - 1);
        const arch = (s > 0 && s < M - 1) ? Math.sin(Math.PI * a) * 0.14 : 0;
        return Array.from({ length: D }, (__, d) => {
            if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                return clamp01(Number(lockedDims[d]));
            }
            const isDisc = (d === 5 || d === 11 || d === 21);
            const archD = isDisc ? 0 : arch * ((d % 2 === 0) ? 1 : -1);
            return clamp01((1 - a) * start[d] + a * target[d] + archD);
        });
    });

    // Optimize interior waypoints 1..M-2 against valley + safety + elastic tension
    const lr = 0.06;
    const baseTension = 0.75;
    const riskTension = 0.25;
    for (let it = 0; it < steps; it++) {
        for (let s = 1; s < M - 1; s++) {
            const { J, pBadUcb, gradX, gradPBad } = surrogate.objectiveAndGrad(waypoints[s], {
                betaUncertainty: 0.35,
                safeThreshold: maxAversion * 0.75,
                safeLambda: 5.0
            });
            const valleyDeficit = Math.max(0, tau - J);
            const riskExcess = Math.max(0, pBadUcb - maxAversion);
            const effTension = riskExcess > 0 ? riskTension : baseTension;
            for (let d = 0; d < D; d++) {
                if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                    waypoints[s][d] = clamp01(Number(lockedDims[d]));
                    continue;
                }
                const isDisc = (d === 5 || d === 11 || d === 21);
                const tensionD = isDisc ? effTension * 1.5 : effTension;
                const gradDamp = isDisc ? 0.25 : 1.0;
                const elastic = tensionD * (waypoints[s - 1][d] - 2 * waypoints[s][d] + waypoints[s + 1][d]);
                const valleyPush = (valleyDeficit > 0 ? 1.8 * valleyDeficit * gradX[d] : 0.35 * gradX[d]) * gradDamp;
                const riskPush = (riskExcess > 0 ? -16.0 * riskExcess * gradPBad[d] : 0) * gradDamp;
                const g = Math.max(-2.0, Math.min(2.0, valleyPush + riskPush + elastic));
                waypoints[s][d] = clamp01(waypoints[s][d] + lr * g);
            }
        }
    }

    // Evaluate worst barrier along interior waypoints
    let minJ = Infinity;
    let maxPBadUcb = 0;
    for (let s = 1; s < M - 1; s++) {
        const pred = surrogate.predict(waypoints[s]);
        const J = pred.muMean - 0.35 * pred.muStd;
        const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
        if (J < minJ) minJ = J;
        if (pBad > maxPBadUcb) maxPBadUcb = pBad;
    }

    const bridgeMode = (maxPBadUcb > maxAversion + 0.06 || minJ < tau - 0.65)
        ? 'crossfade_xf'
        : 'geodesic';

    return {
        waypoints,
        target,
        bridgeMode,
        minJ: Math.round(minJ * 1000) / 1000,
        maxPBadUcb: Math.round(maxPBadUcb * 1000) / 1000,
        contrastBonus
    };
}

/**
 * Evaluates a smooth C1 Catmull-Rom spline along an array of 20D waypoints for t in [0, 1].
 */
export function evalCatmullRomWaypoint(waypoints, t01, dim = null) {
    if (!Array.isArray(waypoints) || waypoints.length === 0) return null;
    const D = Number(dim) || waypoints[0]?.length || SENSATION_SPACE_DIM;
    if (waypoints.length === 1) return _sanitizeDim(waypoints[0], D);
    const n = waypoints.length;
    const tClamped = Math.max(0, Math.min(1, Number(t01) || 0));
    const scaled = tClamped * (n - 1);
    const idx = Math.min(n - 2, Math.floor(scaled));
    const u = scaled - idx;
    const u2 = u * u;
    const u3 = u2 * u;

    const p0 = waypoints[Math.max(0, idx - 1)];
    const p1 = waypoints[idx];
    const p2 = waypoints[Math.min(n - 1, idx + 1)];
    const p3 = waypoints[Math.min(n - 1, idx + 2)];

    const out = new Array(D);
    for (let d = 0; d < D; d++) {
        const v0 = p0[d], v1 = p1[d], v2 = p2[d], v3 = p3[d];
        const val = 0.5 * (
            (2 * v1) +
            (-v0 + v2) * u +
            (2 * v0 - 5 * v1 + 4 * v2 - v3) * u2 +
            (-v0 + 3 * v1 - 3 * v2 + v3) * u3
        );
        out[d] = clamp01(val);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Transition Contrast Matrix & Per-Niche Sustainability Model
// ---------------------------------------------------------------------------

function makeZeroMatrix(rows, cols) {
    return Array.from({ length: rows }, () =>
        Array.from({ length: cols }, () => ({ sum: 0, w: 0 }))
    );
}

export function createEmptyTransitionModel() {
    return {
        version: 1,
        anatomy: makeZeroMatrix(QD_ANATOMY_BINS, QD_ANATOMY_BINS),
        rhythm: makeZeroMatrix(QD_RHYTHM_BINS, QD_RHYTHM_BINS),
        field: makeZeroMatrix(QD_FIELD_BINS, QD_FIELD_BINS),
        cellPairs: {},
        sustainability: Array.from({ length: QD_TOTAL_CELLS }, () => ({ sum: 0, w: 0, count: 0 })),
        totalTransitions: 0
    };
}

export function sanitizeTransitionModel(raw) {
    const out = createEmptyTransitionModel();
    if (!raw || typeof raw !== 'object') return out;
    const copyMat = (src, dst, rows, cols) => {
        if (!Array.isArray(src)) return;
        for (let r = 0; r < rows; r++) {
            if (!Array.isArray(src[r])) continue;
            for (let c = 0; c < cols; c++) {
                const cell = src[r][c];
                if (cell && Number.isFinite(Number(cell.sum)) && Number.isFinite(Number(cell.w)) && Number(cell.w) >= 0) {
                    dst[r][c] = { sum: Number(cell.sum), w: Number(cell.w) };
                }
            }
        }
    };
    copyMat(raw.anatomy, out.anatomy, QD_ANATOMY_BINS, QD_ANATOMY_BINS);
    copyMat(raw.rhythm, out.rhythm, QD_RHYTHM_BINS, QD_RHYTHM_BINS);
    copyMat(raw.field, out.field, QD_FIELD_BINS, QD_FIELD_BINS);
    if (raw.cellPairs && typeof raw.cellPairs === 'object') {
        for (const [k, v] of Object.entries(raw.cellPairs).slice(0, 200)) {
            if (v && Number.isFinite(Number(v.sum)) && Number.isFinite(Number(v.w)) && Number(v.w) > 0) {
                out.cellPairs[k] = { sum: Number(v.sum), w: Number(v.w), count: Math.max(1, Math.round(Number(v.count) || 1)) };
            }
        }
    }
    if (Array.isArray(raw.sustainability)) {
        for (let i = 0; i < QD_TOTAL_CELLS; i++) {
            const s = raw.sustainability[i];
            if (s && Number.isFinite(Number(s.sum)) && Number.isFinite(Number(s.w)) && Number(s.w) >= 0) {
                out.sustainability[i] = {
                    sum: Number(s.sum),
                    w: Number(s.w),
                    count: Math.max(0, Math.round(Number(s.count) || 0))
                };
            }
        }
    }
    out.totalTransitions = Math.max(0, Math.round(Number(raw.totalTransitions) || 0));
    return out;
}

export function recordTransitionOutcome(model, fromU, toU, outcomeScore, weight = 1.0) {
    if (!model || !Array.isArray(fromU) || !Array.isArray(toU)) return model;
    const dFrom = computePerceptualDescriptor(fromU);
    const dTo = computePerceptualDescriptor(toU);
    const val = Math.max(-1.2, Math.min(1.5, Number(outcomeScore) || 0));
    const w = Math.max(0.1, Math.min(3.0, Number(weight) || 1.0));

    if (model.anatomy?.[dFrom.anatomyBin]?.[dTo.anatomyBin]) {
        model.anatomy[dFrom.anatomyBin][dTo.anatomyBin].sum += val * w;
        model.anatomy[dFrom.anatomyBin][dTo.anatomyBin].w += w;
    }
    if (model.rhythm?.[dFrom.rhythmBin]?.[dTo.rhythmBin]) {
        model.rhythm[dFrom.rhythmBin][dTo.rhythmBin].sum += val * w;
        model.rhythm[dFrom.rhythmBin][dTo.rhythmBin].w += w;
    }
    if (model.field?.[dFrom.fieldBin]?.[dTo.fieldBin]) {
        model.field[dFrom.fieldBin][dTo.fieldBin].sum += val * w;
        model.field[dFrom.fieldBin][dTo.fieldBin].w += w;
    }
    if (model.cellPairs && typeof model.cellPairs === 'object') {
        const key = `${dFrom.cellIdx}->${dTo.cellIdx}`;
        if (!model.cellPairs[key]) {
            const keys = Object.keys(model.cellPairs);
            if (keys.length >= 200) {
                keys.sort((a, b) => (model.cellPairs[a]?.w || 0) - (model.cellPairs[b]?.w || 0));
                delete model.cellPairs[keys[0]];
            }
            model.cellPairs[key] = { sum: 0, w: 0, count: 0 };
        }
        model.cellPairs[key].sum += val * w;
        model.cellPairs[key].w += w;
        model.cellPairs[key].count += 1;
    }
    model.totalTransitions = (model.totalTransitions || 0) + 1;
    return model;
}

export function scoreTransitionSynergy(model, fromU, toU) {
    if (!Array.isArray(fromU) || !Array.isArray(toU)) return 0;
    const dFrom = computePerceptualDescriptor(fromU);
    const dTo = computePerceptualDescriptor(toU);

    // Psychophysical contrast priors (opposing anatomy/rhythm/field prevents habituation)
    const anatPrior = dFrom.anatomyBin !== dTo.anatomyBin
        ? (Math.abs(dFrom.anatomyBin - dTo.anatomyBin) >= 2 ? 0.22 : 0.16)
        : -0.06;
    const rhyPrior = dFrom.rhythmBin !== dTo.rhythmBin ? 0.12 : -0.04;
    const fldPrior = dFrom.fieldBin !== dTo.fieldBin ? 0.08 : -0.03;

    const shrink = (cell, prior, priorW = 1.5) => {
        if (!cell || !(cell.w > 0)) return prior;
        const obsMean = Math.max(-0.5, Math.min(0.6, (cell.sum / cell.w) * 0.35));
        return (priorW * prior + cell.w * obsMean) / (priorW + cell.w);
    };

    const anatScore = shrink(model?.anatomy?.[dFrom.anatomyBin]?.[dTo.anatomyBin], anatPrior);
    const rhyScore = shrink(model?.rhythm?.[dFrom.rhythmBin]?.[dTo.rhythmBin], rhyPrior);
    const fldScore = shrink(model?.field?.[dFrom.fieldBin]?.[dTo.fieldBin], fldPrior);

    let bonus = 0.45 * anatScore + 0.35 * rhyScore + 0.20 * fldScore;
    const pairCell = model?.cellPairs?.[`${dFrom.cellIdx}->${dTo.cellIdx}`];
    if (pairCell && pairCell.count >= 2 && pairCell.w > 0) {
        const pairMean = Math.max(-0.20, Math.min(0.20, (pairCell.sum / pairCell.w) * 0.20));
        const pairWeight = Math.min(0.6, pairCell.w / (pairCell.w + 3.0));
        bonus += pairWeight * pairMean;
    }
    return Math.max(-0.35, Math.min(0.55, Number(bonus.toFixed(4))));
}

export function recordNicheSustainability(model, u, stats = {}) {
    if (!model || !Array.isArray(model.sustainability) || !Array.isArray(u)) return null;
    const desc = computePerceptualDescriptor(u);
    const cell = model.sustainability[desc.cellIdx] || (model.sustainability[desc.cellIdx] = { sum: 0, w: 0, count: 0 });
    const dwellSec = Math.max(0, Number(stats.dwellSec) || 0);
    const potSlope = stats.potSlope !== null && stats.potSlope !== undefined ? Number(stats.potSlope) : null;
    const isRecoil = Boolean(stats.isRecoil || (Number(stats.aversion) || 0) >= 0.85);
    const isQuickSkip = Boolean(stats.quickSkip);

    let sObs = 0.50;
    let wObs = 0.6;
    if (isRecoil) {
        sObs = 0.08;
        wObs = 1.2;
    } else if (isQuickSkip || dwellSec < 10) {
        sObs = 0.20;
        wObs = 0.7;
    } else {
        const dwellFactor = Math.min(1.0, Math.max(0.15, (dwellSec - 10) / 80));
        const creepPen = (potSlope !== null && Number.isFinite(potSlope) && potSlope > 1.2)
            ? Math.min(0.45, (potSlope - 1.2) * 0.12)
            : 0;
        const steadyBonus = (dwellSec >= 45 && (potSlope === null || !Number.isFinite(potSlope) || Math.abs(potSlope) <= 1.2))
            ? 0.15
            : 0;
        sObs = Math.max(0.08, Math.min(0.98, 0.25 + 0.65 * dwellFactor + steadyBonus - creepPen));
        wObs = Math.min(2.0, 0.4 + dwellSec / 60);
    }
    if (!isRecoil && stats.bookmarked) {
        sObs = Math.max(sObs, 0.78);
        wObs = Math.max(wObs, 1.0);
    }

    cell.sum += sObs * wObs;
    cell.w += wObs;
    cell.count += 1;
    return getNicheSustainability(model, u);
}

export function getNicheSustainability(model, u) {
    const desc = computePerceptualDescriptor(u);
    const cell = model?.sustainability?.[desc.cellIdx];
    const priorW = 1.5;
    const priorMean = 0.50;
    const score = (cell && cell.w > 0)
        ? Math.max(0.05, Math.min(0.98, (priorW * priorMean + cell.sum) / (priorW + cell.w)))
        : priorMean;
    const pacingMult = Number((1.35 - 0.70 * score).toFixed(3));
    return {
        cellIdx: desc.cellIdx,
        cellLabel: desc.cellLabel,
        score: Number(score.toFixed(3)),
        pacingMult,
        observations: cell?.count || 0
    };
}

export function rebuildTransitionModelFromTrials(trials = []) {
    const model = createEmptyTransitionModel();
    const list = (Array.isArray(trials) ? trials : [])
        .map((t, idx) => ({ t, idx }))
        .filter(({ t }) => t && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM && t.source !== 'browse_is')
        .sort((a, b) => {
            const ta = Number(a.t.ts);
            const tb = Number(b.t.ts);
            if (Number.isFinite(ta) && ta > 0 && Number.isFinite(tb) && tb > 0 && ta !== tb) {
                return ta - tb;
            }
            return a.idx - b.idx;
        })
        .map(({ t }) => t);

    let prev = null;
    for (const tr of list) {
        if ((Number(tr.dwellSec) || 0) > 0 || tr.isRecoil || (tr.aversion ?? 0) >= 0.85 || tr.bookmarked) {
            recordNicheSustainability(model, tr.u, tr);
        }
        if (prev && coordinateDistance(prev.u, tr.u) >= 0.04) {
            let sameSession = true;
            if (prev.sessionId !== undefined || tr.sessionId !== undefined) {
                sameSession = Boolean(prev.sessionId && tr.sessionId && prev.sessionId === tr.sessionId);
            }
            const tPrev = Number(prev.ts);
            const tCur = Number(tr.ts);
            if (sameSession && Number.isFinite(tPrev) && tPrev > 0 && Number.isFinite(tCur) && tCur > 0) {
                const dtMs = tCur - tPrev;
                if (dtMs < 0 || dtMs > 30 * 60 * 1000) sameSession = false;
            }
            if (sameSession) {
                const outcome = (Number(tr.reward) || 0) - 0.35;
                recordTransitionOutcome(model, prev.u, tr.u, outcome, tr.weight || 1.0);
            }
        }
        prev = tr;
    }
    return model;
}

// ---------------------------------------------------------------------------
// 1D Ridge Sweep (Preferential LineBO) Generator
// ---------------------------------------------------------------------------

export function generateRidgeSweepLine(surrogate, options = {}) {
    const D = Number(options.dim) || Number(surrogate?.D) || SENSATION_SPACE_DIM;
    const descFn = typeof options.descriptorFn === 'function' ? options.descriptorFn : computePerceptualDescriptor;
    const trials = Array.isArray(options.trials) ? options.trials : [];
    const pairs = Array.isArray(options.pairs) ? options.pairs : [];
    const svgdParticles = Array.isArray(options.svgdParticles) ? options.svgdParticles : [];
    const qdAtlas = options.qdAtlas || null;
    const prototypes = Array.isArray(options.prototypes) ? options.prototypes : [];
    const lockedDims = (options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null;
    const stingFloor = options.stingFloorHzByPad || null;
    const maxAversion = Math.max(0.05, Number(options.maxAversion ?? 0.28));
    const round = Math.max(1, Math.round(Number(options.round) || 1));
    const reqType = String(options.lineType || 'auto');

    const constrain = (u) => {
        let c = _applyLocksDim(u, lockedDims, D);
        if (D === SENSATION_SPACE_DIM && stingFloor) {
            c = projectCoordinateAboveStingFloor(c, stingFloor);
            c = _applyLocksDim(c, lockedDims, D);
        }
        return c;
    };

    const duelPseudo = (D === SENSATION_SPACE_DIM && pairs.length > 0) ? extractDuelPseudoTrials(pairs) : [];
    const safePool = [];
    for (const p of svgdParticles) {
        if (Array.isArray(p) && p.length === D) safePool.push(constrain(p));
    }
    for (const e of (qdAtlas?.elites || [])) {
        if (e && Array.isArray(e.u) && (e.pBadUcb ?? 0) <= maxAversion) safePool.push(constrain(e.u));
    }
    const sortedTrials = [...trials, ...duelPseudo]
        .filter(t => t && Array.isArray(t.u) && !t.isRecoil && (t.aversion ?? 0) < 0.30)
        .sort((a, b) => (b.reward || 0) - (a.reward || 0));
    for (const t of sortedTrials.slice(0, 16)) safePool.push(constrain(t.u));
    for (const pr of prototypes.slice(0, 8)) {
        if (pr && Array.isArray(pr.u)) safePool.push(constrain(pr.u));
    }
    if (safePool.length === 0) safePool.push(constrain(getDefaultCoordinate()));

    const anchorValid = Array.isArray(options.anchorU) && options.anchorU.length === D ? constrain(options.anchorU) : null;
    let resolvedType = reqType;
    if (resolvedType === 'auto') {
        const cycle = (round - 1) % 3;
        resolvedType = cycle === 0 ? 'gp_ray' : (cycle === 1 ? 'island_bridge' : 'frontier_ray');
    }

    let waypoints = null;

    if (resolvedType === 'island_bridge') {
        const uA = anchorValid || safePool[(round - 1) % safePool.length];
        const farPool = safePool.filter(u => coordinateDistance(uA, u) >= 0.16);
        if (farPool.length > 0) {
            const uB = farPool[(round * 3) % farPool.length];
            if (surrogate && surrogate.fitted) {
                const geo = planGeodesicMorph(surrogate, uA, [uB], {
                    fallbackCandidates: [uB],
                    lockedDims,
                    maxAversion,
                    steps: 6
                });
                const wp8 = geo?.waypoints;
                if (Array.isArray(wp8) && wp8.length >= 5) {
                    waypoints = [wp8[0], wp8[2], wp8[3], wp8[5], wp8[wp8.length - 1]].map(constrain);
                }
            }
            if (!waypoints) {
                waypoints = [0, 0.25, 0.5, 0.75, 1.0].map(a =>
                    constrain(uA.map((v, d) => (1 - a) * v + a * uB[d]))
                );
            }
        } else {
            resolvedType = 'gp_ray';
        }
    }

    if (resolvedType === 'frontier_ray') {
        const uStart = anchorValid || safePool[(round - 1) % safePool.length];
        const visitCounts = qdAtlas?.visitCounts || [];
        const emptyCells = [];
        for (let c = 0; c < QD_TOTAL_CELLS; c++) {
            if ((visitCounts[c] || 0) === 0) emptyCells.push(c);
        }
        const targetCell = emptyCells.length > 0
            ? emptyCells[(round * 7) % emptyCells.length]
            : ((round * 11) % QD_TOTAL_CELLS);
        const uEnd = constrain(synthesizeNicheSeedCoordinate(targetCell, {
            surrogate,
            lockedDims,
            stingFloorHzByPad: stingFloor,
            maxAversion
        }));
        waypoints = [0, 0.25, 0.5, 0.75, 1.0].map(a =>
            constrain(uStart.map((v, d) => (1 - a) * v + a * uEnd[d]))
        );
    }

    if (!waypoints) {
        resolvedType = 'gp_ray';
        const uMid = anchorValid || safePool[(round - 1) % safePool.length];
        const dir = new Array(D).fill(0);
        if (surrogate && typeof surrogate.objectiveAndGrad === 'function') {
            const obj = surrogate.objectiveAndGrad(uMid, { betaUncertainty: 0.0, safeThreshold: maxAversion });
            const std = Math.max(1e-4, obj.muStd || 0.1);
            for (let d = 0; d < D; d++) {
                const gStd = (obj.gradVarMu?.[d] || 0) / (2 * std);
                dir[d] = (obj.gradMu?.[d] || 0) + 0.8 * gStd;
            }
        }
        let normSq = 0;
        for (let d = 0; d < D; d++) {
            if (lockedDims && lockedDims[d] !== undefined) { dir[d] = 0; continue; }
            normSq += dir[d] * dir[d];
        }
        if (normSq < 1e-6) {
            for (let d = 0; d < D; d++) {
                if (lockedDims && lockedDims[d] !== undefined) { dir[d] = 0; continue; }
                dir[d] = (((d + round) % 3) - 1) * 0.5 + ((d % 2 === 0) ? 0.35 : -0.35);
            }
            normSq = dir.reduce((acc, v) => acc + v * v, 0) || 1;
        }
        const invNorm = 1 / Math.sqrt(normSq);
        for (let d = 0; d < D; d++) dir[d] *= invNorm;

        const radius = Math.max(0.10, Math.min(0.40, Number(options.refineRadius) || 0.26)) * Math.sqrt(D) * 0.55;
        const makeEndpoint = (sign) => {
            let scale = 1.0;
            let cand = constrain(uMid.map((v, d) => v + sign * radius * scale * dir[d]));
            if (surrogate && typeof surrogate.predict === 'function') {
                for (let k = 0; k < 3; k++) {
                    const pr = surrogate.predict(cand);
                    if ((pr.pBadUcb ?? pr.pBadMean ?? 0) <= maxAversion + 0.05) break;
                    scale *= 0.55;
                    cand = constrain(uMid.map((v, d) => v + sign * radius * scale * dir[d]));
                }
            }
            return cand;
        };
        const uNeg = makeEndpoint(-1);
        const uPos = makeEndpoint(+1);
        waypoints = [
            uNeg,
            constrain(uMid.map((v, d) => 0.5 * (uNeg[d] + v))),
            uMid,
            constrain(uMid.map((v, d) => 0.5 * (v + uPos[d]))),
            uPos
        ];
    }

    const preview = [];
    for (let k = 0; k <= 20; k++) {
        const s = k / 20;
        const u = constrain(evalCatmullRomWaypoint(waypoints, s));
        const pr = (surrogate && typeof surrogate.predict === 'function')
            ? surrogate.predict(u)
            : { muMean: 0, muStd: 0.3, pBadUcb: 0.08 };
        preview.push({
            s: Number(s.toFixed(2)),
            muMean: Number((pr.muMean ?? 0).toFixed(3)),
            muStd: Number((pr.muStd ?? 0.3).toFixed(3)),
            pBadUcb: Number((pr.pBadUcb ?? pr.pBadMean ?? 0).toFixed(3))
        });
    }

    const startU = waypoints[0];
    const endU = waypoints[waypoints.length - 1];
    const cmp = summarizeCoordinateComparison(startU, endU);
    return {
        waypoints,
        lineType: resolvedType,
        preview,
        startU,
        endU,
        summaryA: cmp.summaryA,
        summaryB: cmp.summaryB,
        diffSummary: cmp.diffSummary
    };
}
