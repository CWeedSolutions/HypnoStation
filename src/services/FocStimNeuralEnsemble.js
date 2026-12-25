/**
 * FocStimNeuralEnsemble.js
 * Pure JavaScript (zero-dependency) Deep Ensemble Surrogate Neural Network for
 * Ideal Sensation Space (iS) modeling, uncertainty-aware acquisition (Thompson / Safe UCB),
 * Bradley-Terry pairwise preference learning, and Repulsive Langevin Smart Mode morphing.
 *
 * Architecture per ensemble member (M = 6):
 *   x (D=20) -> Linear(20 -> 48) + SiLU [h1]
 *            -> Linear(48 -> 48) + Residual(h1) + SiLU [h2]
 *            -> Linear(48 -> 2) -> [mu, aversion_logit]
 */

import {
    SENSATION_SPACE_DIM,
    WARPED_FEATURE_DIM,
    applyWarpJacobianT,
    clamp01,
    coordinateDistance,
    warpCoordinateForKernel
} from './FocStimSensationSpace.js';

const DEFAULT_M = 6;
const DEFAULT_H = 48;

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function silu(z) {
    const s = z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
    return z * s;
}

function siluDeriv(z) {
    const s = z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z));
    return s * (1 + z * (1 - s));
}

function deterministicBootstrapHash(mIdx, key) {
    const str = `${mIdx}:${String(key)}`;
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 10000) / 10000;
}

function sigmoid(z) {
    if (z >= 0) return 1 / (1 + Math.exp(-z));
    const ez = Math.exp(z);
    return ez / (1 + ez);
}

function createMember(D, H, seed) {
    const rng = mulberry32(seed);
    const randn = () => {
        const u1 = Math.max(1e-7, rng());
        const u2 = rng();
        return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    };
    const initMat = (rows, cols, scale) => {
        const arr = new Float32Array(rows * cols);
        for (let i = 0; i < arr.length; i++) arr[i] = randn() * scale;
        return arr;
    };
    const w1 = initMat(H, D, Math.sqrt(2 / D));
    const b1 = new Float32Array(H);
    const w2 = initMat(H, H, Math.sqrt(1 / H));
    const b2 = new Float32Array(H);
    const w3 = initMat(2, H, Math.sqrt(1 / H));
    const b3 = new Float32Array(2);
    b3[1] = -1.2; // slight prior toward safe (low p_bad)

    const params = [w1, b1, w2, b2, w3, b3];
    const anchorParams = [
        new Float32Array(w1),
        new Float32Array(b1),
        new Float32Array(w2),
        new Float32Array(b2),
        new Float32Array(w3),
        new Float32Array(b3)
    ];
    const adamM = params.map(p => new Float32Array(p.length));
    const adamV = params.map(p => new Float32Array(p.length));

    return {
        D, H,
        w1, b1, w2, b2, w3, b3,
        params,
        anchorParams,
        adamM,
        adamV,
        step: 0,
        rng
    };
}

function forwardMember(m, x, cache = null) {
    const { D, H, w1, b1, w2, b2, w3, b3 } = m;
    const z1 = cache ? cache.z1 : new Float32Array(H);
    const s1 = cache ? cache.s1 : new Float32Array(H);
    const h1 = cache ? cache.h1 : new Float32Array(H);
    const z2 = cache ? cache.z2 : new Float32Array(H);
    const s2 = cache ? cache.s2 : new Float32Array(H);
    const h2 = cache ? cache.h2 : new Float32Array(H);

    for (let i = 0; i < H; i++) {
        let sum = b1[i];
        const off = i * D;
        for (let j = 0; j < D; j++) sum += w1[off + j] * x[j];
        const sig1 = sigmoid(sum);
        z1[i] = sum;
        s1[i] = sig1;
        h1[i] = sum * sig1;
    }

    for (let i = 0; i < H; i++) {
        let sum = b2[i];
        const off = i * H;
        for (let j = 0; j < H; j++) sum += w2[off + j] * h1[j];
        const pre = sum + h1[i]; // residual skip
        const sig2 = sigmoid(pre);
        z2[i] = pre;
        s2[i] = sig2;
        h2[i] = pre * sig2;
    }

    let mu = b3[0];
    let avLogit = b3[1];
    for (let j = 0; j < H; j++) {
        mu += w3[j] * h2[j];
        avLogit += w3[H + j] * h2[j];
    }
    return { mu, avLogit, pBad: sigmoid(avLogit) };
}

function backwardMemberToInput(m, x, cache, dMu, dAvLogit, outDx = null) {
    const { D, H, w1, w2, w3 } = m;
    const { z1, s1, h1, z2, s2, h2 } = cache;

    const dH2 = cache.dH2;
    for (let j = 0; j < H; j++) {
        dH2[j] = dMu * w3[j] + dAvLogit * w3[H + j];
    }

    const dZ2 = cache.dZ2;
    for (let i = 0; i < H; i++) {
        const sig = s2[i];
        dZ2[i] = dH2[i] * sig * (1 + z2[i] * (1 - sig));
    }

    const dH1 = cache.dH1;
    dH1.set(dZ2); // residual skip
    for (let i = 0; i < H; i++) {
        const dz2 = dZ2[i];
        const off = i * H;
        for (let j = 0; j < H; j++) {
            dH1[j] += dz2 * w2[off + j];
        }
    }

    const dZ1 = cache.dZ1;
    for (let i = 0; i < H; i++) {
        const sig = s1[i];
        dZ1[i] = dH1[i] * sig * (1 + z1[i] * (1 - sig));
    }

    if (outDx) {
        outDx.fill(0);
        for (let i = 0; i < H; i++) {
            const dz1 = dZ1[i];
            const off = i * D;
            for (let j = 0; j < D; j++) {
                outDx[j] += dz1 * w1[off + j];
            }
        }
    }
    return { h1, h2, dZ1, dZ2 };
}

function allocCache(D, H) {
    return {
        z1: new Float32Array(H),
        s1: new Float32Array(H),
        h1: new Float32Array(H),
        z2: new Float32Array(H),
        s2: new Float32Array(H),
        h2: new Float32Array(H),
        dH2: new Float32Array(H),
        dZ2: new Float32Array(H),
        dH1: new Float32Array(H),
        dZ1: new Float32Array(H)
    };
}

export class FocStimNeuralEnsemble {
    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.D = Number(options.inputDim) || SENSATION_SPACE_DIM;
        this.useFeatureWarp = (this.D === SENSATION_SPACE_DIM);
        this.featureDim = this.useFeatureWarp ? WARPED_FEATURE_DIM : this.D;
        this.H = Number(options.hiddenDim) || DEFAULT_H;
        this.M = Number(options.ensembleSize) || DEFAULT_M;
        this.baseSeed = Number(options.seed) || 1337;
        this.members = [];
        for (let m = 0; m < this.M; m++) {
            this.members.push(createMember(this.featureDim, this.H, this.baseSeed + m * 977));
        }
        this._caches = this.members.map(() => allocCache(this.featureDim, this.H));
        this._cacheLose = allocCache(this.featureDim, this.H);
        this._musBuf = new Float64Array(this.M);
        this._avLogitsBuf = new Float64Array(this.M);
        this._pBadsBuf = new Float64Array(this.M);
        this._phiScratch = new Float64Array(this.featureDim);
        this._featScratch = new Float32Array(this.featureDim);
        this._dPhiBuf = new Float64Array(this.featureDim);
        this._gradXBuf = new Float32Array(this.D);
        this._memberDxFeatBuf = new Float32Array(this.featureDim);
        this._memberDxBuf = new Float32Array(this.D);
        this._meanGradMuBuf = new Float32Array(this.D);
        this._meanGradAvBuf = new Float32Array(this.D);
        this._memberGrads = this.members.map(mem => mem.params.map(p => new Float32Array(p.length)));
        this.trained = false;
        this.lastTrainStats = { epochs: 0, trialCount: 0, pairCount: 0, loss: 0, durationMs: 0 };
    }

    _prepareFeatures(u, outFeat = null) {
        const feat = outFeat || this._featScratch;
        if (this.useFeatureWarp) {
            warpCoordinateForKernel(u, this._phiScratch);
            for (let k = 0; k < this.featureDim; k++) {
                feat[k] = 2 * this._phiScratch[k] - 1;
            }
        } else {
            for (let k = 0; k < this.featureDim; k++) {
                feat[k] = 2 * clamp01(u?.[k]) - 1;
            }
        }
        return feat;
    }

    predict(x) {
        const feat = this._prepareFeatures(x, this._featScratch);
        const mus = new Array(this.M);
        const pBads = new Array(this.M);
        let muSum = 0;
        let avLogitSum = 0;
        let pSum = 0;
        let pMax = 0;
        for (let m = 0; m < this.M; m++) {
            const res = forwardMember(this.members[m], feat, this._caches[m]);
            mus[m] = res.mu;
            pBads[m] = res.pBad;
            muSum += res.mu;
            avLogitSum += res.avLogit;
            pSum += res.pBad;
            if (res.pBad > pMax) pMax = res.pBad;
        }
        const muMean = muSum / this.M;
        const avLogitMean = avLogitSum / this.M;
        let varSum = 0;
        for (let m = 0; m < this.M; m++) {
            const d = mus[m] - muMean;
            varSum += d * d;
        }
        const muStd = Math.sqrt(varSum / this.M + 1e-6);
        const pBadMean = pSum / this.M;
        return { muMean, avLogitMean, muStd, pBadMean, pBadMax: pMax, memberMus: mus, memberPBads: pBads };
    }

    /**
     * Fast mean-only prediction (no allocation, no backprop) for GP priorMean / priorAversionLogit.
     */
    predictMean(x) {
        const feat = this._prepareFeatures(x, this._featScratch);
        let muSum = 0;
        let avLogitSum = 0;
        for (let m = 0; m < this.M; m++) {
            const res = forwardMember(this.members[m], feat, this._caches[m]);
            muSum += res.mu;
            avLogitSum += res.avLogit;
        }
        const muMean = muSum / this.M;
        const avLogitMean = avLogitSum / this.M;
        return { muMean, avLogitMean, pBadMean: sigmoid(avLogitMean) };
    }

    /**
     * Evaluates ensemble mean + exact analytical input gradients d(muMean)/dx and d(avLogitMean)/dx.
     */
    predictMeanAndGrad(x, outGradMu = null, outGradAv = null) {
        const feat = this._prepareFeatures(x, this._featScratch);
        let muSum = 0;
        let avLogitSum = 0;
        for (let m = 0; m < this.M; m++) {
            const res = forwardMember(this.members[m], feat, this._caches[m]);
            muSum += res.mu;
            avLogitSum += res.avLogit;
        }
        const muMean = muSum / this.M;
        const avLogitMean = avLogitSum / this.M;
        const gMu = outGradMu || this._meanGradMuBuf;
        const gAv = outGradAv || this._meanGradAvBuf;
        const mDxFeat = this._memberDxFeatBuf;
        const dPhi = this._dPhiBuf;

        dPhi.fill(0);
        for (let m = 0; m < this.M; m++) {
            backwardMemberToInput(this.members[m], feat, this._caches[m], 1 / this.M, 0, mDxFeat);
            for (let k = 0; k < this.featureDim; k++) dPhi[k] += 2 * mDxFeat[k];
        }
        if (this.useFeatureWarp) applyWarpJacobianT(x, dPhi, gMu, false);
        else for (let d = 0; d < this.D; d++) gMu[d] = dPhi[d];

        dPhi.fill(0);
        for (let m = 0; m < this.M; m++) {
            backwardMemberToInput(this.members[m], feat, this._caches[m], 0, 1 / this.M, mDxFeat);
            for (let k = 0; k < this.featureDim; k++) dPhi[k] += 2 * mDxFeat[k];
        }
        if (this.useFeatureWarp) applyWarpJacobianT(x, dPhi, gAv, false);
        else for (let d = 0; d < this.D; d++) gAv[d] = dPhi[d];

        return { muMean, avLogitMean, pBadMean: sigmoid(avLogitMean), gradMu: gMu, gradAv: gAv };
    }

    /**
     * Evaluates conservative objective J(x) and its exact analytical input gradient dJ/dx:
     *   J(x) = muMean(x) - betaCons * muStd(x) - safeLambda * max(0, pBadMean(x) - safeThreshold)^2
     */
    objectiveAndGrad(x, options = {}) {
        const betaCons = Number(options.betaUncertainty ?? 0.35);
        const safeThreshold = Number(options.safeThreshold ?? 0.12);
        const safeLambda = Number(options.safeLambda ?? 4.0);

        const feat = this._prepareFeatures(x, this._featScratch);
        const mus = this._musBuf;
        const pBads = this._pBadsBuf;
        let muSum = 0;
        let pSum = 0;
        for (let m = 0; m < this.M; m++) {
            const res = forwardMember(this.members[m], feat, this._caches[m]);
            mus[m] = res.mu;
            pBads[m] = res.pBad;
            muSum += res.mu;
            pSum += res.pBad;
        }
        const muMean = muSum / this.M;
        const pBadMean = pSum / this.M;
        let varSum = 0;
        for (let m = 0; m < this.M; m++) {
            const d = mus[m] - muMean;
            varSum += d * d;
        }
        const muStd = Math.sqrt(varSum / this.M + 1e-6);
        const excessBad = Math.max(0, pBadMean - safeThreshold);
        const J = muMean - betaCons * muStd - safeLambda * excessBad * excessBad;

        const gradX = this._gradXBuf;
        const dPhi = this._dPhiBuf;
        dPhi.fill(0);
        const memberDxFeat = this._memberDxFeatBuf;
        const dPenaltyDp = excessBad > 0 ? (-2 * safeLambda * excessBad) : 0;

        for (let m = 0; m < this.M; m++) {
            const dMu = (1 / this.M) - betaCons * ((mus[m] - muMean) / (this.M * muStd));
            const p = pBads[m];
            const dAvLogit = (dPenaltyDp / this.M) * p * (1 - p);
            backwardMemberToInput(this.members[m], feat, this._caches[m], dMu, dAvLogit, memberDxFeat);
            for (let k = 0; k < this.featureDim; k++) dPhi[k] += 2 * memberDxFeat[k];
        }
        if (this.useFeatureWarp) {
            applyWarpJacobianT(x, dPhi, gradX, false);
        } else {
            for (let d = 0; d < this.D; d++) gradX[d] = dPhi[d];
        }
        return { J, muMean, muStd, pBadMean, gradX };
    }

    /**
     * Trains the Deep Ensemble using bootstrapped + confidence-weighted Huber/Tobit loss,
     * anchored weight decay (preserving OOD spread), cosine LR schedule, and interleaved
     * Bradley-Terry / Davidson-tie / aversion pairwise duels.
     */
    train(trials = [], pairs = [], options = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const validTrials = (trials || []).filter(t => t && Array.isArray(t.u) && t.u.length === this.D && Number.isFinite(t.reward));
        const validPairs = (pairs || []).filter(p => p && Array.isArray(p.uWin) && p.uWin.length === this.D && Array.isArray(p.uLose) && p.uLose.length === this.D);
        if (validTrials.length === 0 && validPairs.length === 0) {
            return this.lastTrainStats;
        }

        const epochs = Math.max(1, Number(options.epochs ?? 45));
        const maxSteps = Math.max(0, Number(options.maxSteps ?? 0));
        const lr = Number(options.lr ?? 0.004);
        const weightDecay = Number(options.weightDecay ?? 2e-3);
        const huberDelta = Number(options.huberDelta ?? 0.5);
        const nT = validTrials.length;
        const nP = validPairs.length;
        const batchSize = nT > 0 ? Math.min(32, Math.max(4, nT)) : 0;
        const estBatchesPerEpoch = nT > 0 ? Math.max(1, Math.ceil(nT / batchSize)) : 1;
        const targetTotalSteps = maxSteps > 0 ? maxSteps : (epochs * estBatchesPerEpoch);

        // Precompute warped centered features once across all M=6 members
        const trialFeats = new Array(nT);
        const trialConfW = new Float32Array(nT);
        for (let i = 0; i < nT; i++) {
            const tr = validTrials[i];
            const fArr = new Float32Array(this.featureDim);
            this._prepareFeatures(tr.u, fArr);
            trialFeats[i] = fArr;
            let cw = Math.max(0.1, Number(tr.weight ?? 1.0));
            if (tr.bookmarked) cw *= 1.35;
            else if (tr.isRecoil || (tr.recoilCount || 0) > 0) cw *= 1.25;
            else if (Number.isFinite(Number(tr.dwellSec)) && Number(tr.dwellSec) > 0) {
                const dw = Number(tr.dwellSec);
                if (dw >= 120 && (tr.potSlope == null || Math.abs(Number(tr.potSlope)) <= 1.5)) cw *= 1.20;
                else if (dw < 15) cw *= 0.65;
            }
            if ((Number(tr.clampedFrac) || 0) > 0.35) cw *= 0.75;
            trialConfW[i] = cw;
        }
        const pairWinFeats = new Array(nP);
        const pairLoseFeats = new Array(nP);
        for (let k = 0; k < nP; k++) {
            const fw = new Float32Array(this.featureDim);
            const fl = new Float32Array(this.featureDim);
            this._prepareFeatures(validPairs[k].uWin, fw);
            this._prepareFeatures(validPairs[k].uLose, fl);
            pairWinFeats[k] = fw;
            pairLoseFeats[k] = fl;
        }

        let totalLossSum = 0;
        let totalLossCount = 0;
        let anyStepTaken = false;

        for (let mIdx = 0; mIdx < this.M; mIdx++) {
            const mem = this.members[mIdx];
            const cache = this._caches[mIdx];
            const cacheLose = this._cacheLose;
            const { D, H } = mem;

            const bootW = new Float32Array(nT);
            for (let i = 0; i < nT; i++) {
                const r = deterministicBootstrapHash(mIdx, validTrials[i].id || i);
                const mult = r < 0.28 ? 0.25 : (r < 0.72 ? 1.0 : 1.75);
                bootW[i] = mult * trialConfW[i];
            }

            const grads = this._memberGrads[mIdx];
            const [gW1, gB1, gW2, gB2, gW3, gB3] = grads;
            const order = Array.from({ length: nT }, (_, i) => i);

            const zeroGrads = () => {
                for (let g = 0; g < grads.length; g++) grads[g].fill(0);
            };
            const accumGrad = (x, cObj, dMu, dAv) => {
                const { h1, h2, dZ1, dZ2 } = backwardMemberToInput(mem, x, cObj, dMu, dAv, null);
                for (let j = 0; j < H; j++) {
                    gW3[j] += dMu * h2[j];
                    gW3[H + j] += dAv * h2[j];
                }
                gB3[0] += dMu;
                gB3[1] += dAv;
                for (let i = 0; i < H; i++) {
                    const dz2 = dZ2[i];
                    gB2[i] += dz2;
                    const off2 = i * H;
                    for (let j = 0; j < H; j++) gW2[off2 + j] += dz2 * h1[j];
                }
                for (let i = 0; i < H; i++) {
                    const dz1 = dZ1[i];
                    gB1[i] += dz1;
                    const off1 = i * D;
                    for (let j = 0; j < D; j++) gW1[off1 + j] += dz1 * x[j];
                }
            };
            const stepAdam = (normDiv, effLr) => {
                mem.step += 1;
                anyStepTaken = true;
                const b1c = 1 - Math.pow(0.9, mem.step);
                const b2c = 1 - Math.pow(0.999, mem.step);
                for (let pIdx = 0; pIdx < mem.params.length; pIdx++) {
                    const p = mem.params[pIdx];
                    const anc = mem.anchorParams[pIdx];
                    const g = grads[pIdx];
                    const am = mem.adamM[pIdx];
                    const av = mem.adamV[pIdx];
                    const isWeight = (pIdx % 2 === 0);
                    for (let k = 0; k < p.length; k++) {
                        let gk = g[k] / normDiv;
                        // Anchored L2 regularization toward initial draw preserves OOD ensemble diversity
                        if (isWeight) gk += weightDecay * (p[k] - anc[k]);
                        if (gk > 5) gk = 5;
                        else if (gk < -5) gk = -5;
                        am[k] = 0.9 * am[k] + 0.1 * gk;
                        av[k] = 0.999 * av[k] + 0.001 * gk * gk;
                        const mHat = am[k] / b1c;
                        const vHat = av[k] / b2c;
                        p[k] -= effLr * mHat / (Math.sqrt(vHat) + 1e-8);
                    }
                }
            };

            const accumPairsSample = (maxPairsToSample, recordLoss = false) => {
                if (nP === 0) return 0;
                const count = Math.min(nP, maxPairsToSample);
                let pwSum = 0;
                const btTemp = 0.65;
                const thetaTie = 0.75;
                for (let s = 0; s < count; s++) {
                    const k = count === nP ? s : Math.floor(mem.rng() * nP);
                    const pair = validPairs[k];
                    const pw = Math.max(0.2, Number(pair.weight ?? 1.0));
                    const fw = pairWinFeats[k];
                    const fl = pairLoseFeats[k];
                    const rW = forwardMember(mem, fw, cache);
                    const rL = forwardMember(mem, fl, cacheLose);

                    if (pair.isTie) {
                        const halfD = (rW.mu - rL.mu) / (2 * btTemp);
                        const clampedHalf = Math.max(-12, Math.min(12, halfD));
                        const ch = Math.cosh(clampedHalf);
                        const dDiff = (0.5 * Math.sinh(clampedHalf) / (ch + thetaTie)) / btTemp;
                        accumGrad(fw, cache, pw * dDiff, 0);
                        accumGrad(fl, cacheLose, -pw * dDiff, 0);
                        if (recordLoss) {
                            totalLossSum += Math.log(ch + thetaTie) - Math.log(thetaTie);
                            totalLossCount++;
                        }
                    } else {
                        const probWin = sigmoid((rW.mu - rL.mu) / btTemp);
                        const dDiff = (probWin - 1.0) / btTemp;
                        let dAvWin = 0;
                        let dAvLose = 0;
                        let avNll = 0;
                        if (pair.aversionDuel) {
                            const avTemp = 0.85;
                            const probAv = sigmoid((rL.avLogit - rW.avLogit) / avTemp);
                            const dAvDiff = (probAv - 1.0) / avTemp;
                            dAvWin = -pw * 0.65 * dAvDiff;
                            dAvLose = pw * 0.65 * dAvDiff;
                            if (recordLoss) {
                                avNll = -0.65 * Math.log(Math.max(1e-6, probAv));
                            }
                        }
                        accumGrad(fw, cache, pw * dDiff, dAvWin);
                        accumGrad(fl, cacheLose, -pw * dDiff, dAvLose);
                        if (recordLoss) {
                            totalLossSum += -Math.log(Math.max(1e-6, probWin)) + avNll;
                            totalLossCount++;
                        }
                    }
                    pwSum += pw * 0.5;
                }
                return pwSum;
            };

            let stepsTaken = 0;
            for (let ep = 0; ep < epochs; ep++) {
                if (maxSteps > 0 && stepsTaken >= maxSteps) break;
                const progress = Math.min(1, stepsTaken / Math.max(1, targetTotalSteps));
                const effLr = lr * (0.15 + 0.85 * 0.5 * (1 + Math.cos(Math.PI * progress)));

                if (nT > 0) {
                    for (let i = nT - 1; i > 0; i--) {
                        const j = Math.floor(mem.rng() * (i + 1));
                        const tmp = order[i];
                        order[i] = order[j];
                        order[j] = tmp;
                    }

                    for (let start = 0; start < nT; start += batchSize) {
                        if (maxSteps > 0 && stepsTaken >= maxSteps) break;
                        const end = Math.min(nT, start + batchSize);
                        zeroGrads();
                        let wSum = 0;
                        for (let idx = start; idx < end; idx++) {
                            const ti = order[idx];
                            const tr = validTrials[ti];
                            const feat = trialFeats[ti];
                            const w = bootW[ti];
                            const res = forwardMember(mem, feat, cache);
                            const err = res.mu - tr.reward;
                            const absErr = Math.abs(err);
                            let lossMu = 0;
                            let dMu = 0;
                            if (tr.censored && err >= 0) {
                                // Tobit right-censored: never pull mu down when already >= censored reward
                                lossMu = err > 1.0 ? 0.01 * (err - 1.0) * (err - 1.0) : 0;
                                dMu = err > 1.0 ? 0.02 * (err - 1.0) : 0;
                            } else if (absErr <= huberDelta) {
                                lossMu = 0.5 * err * err;
                                dMu = err;
                            } else {
                                lossMu = huberDelta * (absErr - 0.5 * huberDelta);
                                dMu = err > 0 ? huberDelta : -huberDelta;
                            }
                            const targetAv = clamp01(tr.aversion ?? 0);
                            const p = Math.max(1e-5, Math.min(1 - 1e-5, res.pBad));
                            const lossAv = -(targetAv * Math.log(p) + (1 - targetAv) * Math.log(1 - p));
                            const dAv = 0.65 * (res.pBad - targetAv);
                            accumGrad(feat, cache, w * dMu, w * dAv);
                            wSum += w;
                            if (ep === epochs - 1 || (maxSteps > 0 && stepsTaken + 1 >= maxSteps)) {
                                totalLossSum += lossMu + 0.65 * lossAv;
                                totalLossCount++;
                            }
                        }
                        const isFinalStep = (ep === epochs - 1 || (maxSteps > 0 && stepsTaken + 1 >= maxSteps));
                        if (nP > 0) {
                            wSum += accumPairsSample(12, isFinalStep);
                        }
                        if (wSum > 1e-6) {
                            const pNow = Math.min(1, stepsTaken / Math.max(1, targetTotalSteps));
                            const stepLr = lr * (0.15 + 0.85 * 0.5 * (1 + Math.cos(Math.PI * pNow)));
                            stepAdam(wSum, stepLr);
                            stepsTaken++;
                        }
                    }
                } else if (nP > 0) {
                    const isFinalStep = (ep === epochs - 1 || (maxSteps > 0 && stepsTaken + 1 >= maxSteps));
                    zeroGrads();
                    const pwSum = accumPairsSample(24, isFinalStep);
                    if (pwSum > 1e-6) {
                        stepAdam(pwSum, effLr);
                        stepsTaken++;
                    }
                }
            }
        }

        if (anyStepTaken) this.trained = true;
        const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        this.lastTrainStats = {
            epochs,
            trialCount: nT,
            pairCount: nP,
            loss: totalLossCount > 0 ? Number((totalLossSum / totalLossCount).toFixed(4)) : 0,
            durationMs: Number((t1 - t0).toFixed(2))
        };
        return this.lastTrainStats;
    }

    /**
     * Selects the next candidate coordinate X' from a pool using Thompson Sampling or Safe UCB.
     */
    selectNextCandidate(candidates, options = {}) {
        if (!Array.isArray(candidates) || candidates.length === 0) return null;
        const strategy = options.strategy === 'ucb' ? 'ucb' : 'thompson';
        const beta = Number(options.beta ?? 1.25);
        const maxAversion = Number(options.maxAversion ?? 0.28);
        const recentCoords = Array.isArray(options.recentCoords) ? options.recentCoords : [];
        const minDist = Number(options.minDist ?? 0.08);
        const rng = options.rng || Math.random;
        const memberIdx = Math.floor(rng() * this.M);

        const scored = candidates.map((u) => {
            const pred = this.predict(u);
            let tooClose = false;
            for (const rc of recentCoords) {
                if (coordinateDistance(u, rc) < minDist) {
                    tooClose = true;
                    break;
                }
            }
            return { u, pred, tooClose };
        });

        let safe = scored.filter(s => s.pred.pBadMean <= maxAversion && !s.tooClose);
        if (safe.length === 0) safe = scored.filter(s => s.pred.pBadMean <= maxAversion);
        if (safe.length === 0) safe = [...scored].sort((a, b) => a.pred.pBadMean - b.pred.pBadMean).slice(0, Math.max(10, Math.floor(scored.length * 0.2)));

        let best = safe[0];
        let bestScore = -Infinity;
        for (const item of safe) {
            const score = strategy === 'thompson'
                ? ((item.pred.muMean + beta * (item.pred.memberMus[memberIdx] - item.pred.muMean)) - 1.5 * item.pred.memberPBads[memberIdx])
                : (item.pred.muMean + beta * item.pred.muStd - 1.5 * item.pred.pBadMean);
            if (score > bestScore) {
                bestScore = score;
                best = item;
            }
        }
        return { u: best.u, prediction: best.pred, score: bestScore };
    }

    /**
     * Advances Smart Mode by one smooth Repulsive Langevin step inside Ideal Sensation Space (iS).
     */
    stepSmartModeLangevin(xCur, velocity, historyRing = [], options = {}) {
        const D = this.D;
        const dt = Math.max(0.02, Math.min(0.5, Number(options.dt ?? 0.1)));
        const morphSpeed = Math.max(0.05, Math.min(2.0, Number(options.morphSpeed ?? 0.55)));
        const repulsionStrength = Math.max(0.0, Math.min(2.5, Number(options.repulsion ?? 0.75)));
        const temperature = Math.max(0.0, Math.min(0.25, Number(options.temperature ?? 0.045)));
        const maxAversion = Math.max(0.05, Number(options.maxAversion ?? 0.28));
        const rng = options.rng || Math.random;

        const { muMean, muStd, pBadMean, pBadUcb, gradX } = this.objectiveAndGrad(xCur, {
            betaUncertainty: options.betaUncertainty ?? 0.35,
            safeThreshold: options.safeThreshold ?? 0.22,
            safeLambda: options.safeLambda ?? 4.5
        });

        // Anti-habituation repulsion from recently visited coordinates (normalized & clamped so it never pins to walls)
        const repel = new Float32Array(D);
        const sigmaR = 0.22;
        const twoSigmaSq = 2 * sigmaR * sigmaR;
        const nHist = historyRing.length;
        let validHist = 0;
        for (let hIdx = 0; hIdx < nHist; hIdx++) {
            const h = historyRing[hIdx];
            if (!Array.isArray(h)) continue;
            validHist += 1;
            const ageWeight = 0.4 + 0.6 * ((hIdx + 1) / Math.max(1, nHist));
            let distSq = 0;
            for (let d = 0; d < D; d++) {
                const diff = xCur[d] - h[d];
                distSq += diff * diff;
            }
            distSq /= D;
            const factor = ageWeight * Math.exp(-distSq / twoSigmaSq) / (distSq + 0.02);
            for (let d = 0; d < D; d++) {
                repel[d] += factor * (xCur[d] - h[d]);
            }
        }
        if (validHist > 0) {
            const invH = 1 / validHist;
            for (let d = 0; d < D; d++) {
                const r = repel[d] * invH;
                repel[d] = r < -1.5 ? -1.5 : (r > 1.5 ? 1.5 : r);
            }
        }

        const anchorU = Array.isArray(options.anchorU) && options.anchorU.length === D ? options.anchorU : null;
        const vNext = new Array(D);
        const xNext = new Array(D);
        const alpha = Math.exp(-dt * 2.5);
        let speedSq = 0;

        for (let d = 0; d < D; d++) {
            const u1 = Math.max(1e-7, rng());
            const u2 = rng();
            const xi = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
            const gClamped = Math.max(-2.5, Math.min(2.5, gradX[d]));
            let wallPush = 0;
            if (xCur[d] < 0.10) wallPush = 4.0 * (0.10 - xCur[d]);
            else if (xCur[d] > 0.90) wallPush = -4.0 * (xCur[d] - 0.90);
            const anchorPull = anchorU ? 0.14 * (clamp01(anchorU[d]) - xCur[d]) : 0;
            const force = 0.35 * gClamped + repulsionStrength * 0.22 * repel[d] + wallPush + anchorPull;
            const vn = alpha * (velocity?.[d] || 0) + dt * morphSpeed * force + Math.sqrt(2 * dt * morphSpeed) * temperature * xi;
            vNext[d] = vn;
            speedSq += vn * vn;
        }

        const maxStep = morphSpeed * 0.09 * dt * Math.sqrt(D);
        const norm = Math.sqrt(speedSq);
        const scale = norm > maxStep && norm > 1e-9 ? (maxStep / norm) : 1.0;
        const lockedDims = (options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null;

        for (let d = 0; d < D; d++) {
            if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                vNext[d] = 0;
                xNext[d] = clamp01(Number(lockedDims[d]));
                continue;
            }
            vNext[d] *= scale;
            let xn = xCur[d] + vNext[d];
            if (xn < 0.02) { xn = 0.02 + (0.02 - xn) * 0.5; vNext[d] = Math.abs(vNext[d]) * 0.5; }
            if (xn > 0.98) { xn = 0.98 - (xn - 0.98) * 0.5; vNext[d] = -Math.abs(vNext[d]) * 0.5; }
            xNext[d] = clamp01(xn);
        }

        // Post-step safety pullback guard if step entered high-aversion region
        const postPred = this.predict(xNext);
        const postPBad = postPred.pBadUcb ?? postPred.pBadMean ?? 0;
        if (postPBad > maxAversion) {
            for (let d = 0; d < D; d++) {
                if (lockedDims && lockedDims[d] !== undefined && Number.isFinite(Number(lockedDims[d]))) {
                    xNext[d] = clamp01(Number(lockedDims[d]));
                    vNext[d] = 0;
                    continue;
                }
                xNext[d] = clamp01(0.5 * xCur[d] + 0.5 * xNext[d]);
                vNext[d] *= 0.25;
            }
        }

        return { x: xNext, v: vNext, muMean, muStd, pBadMean, pBadUcb: pBadUcb ?? pBadMean };
    }

    /**
     * Computes a fast 2D PCA projection (power iteration on D x D covariance) for live iS map rendering.
     */
    compute2DProjection(trials = [], currentX = null, smartTrail = [], extraPseudoTrials = []) {
        const pts = [];
        for (const t of trials) {
            if (t && Array.isArray(t.u) && t.u.length === this.D) {
                const isRecoil = Boolean(t.isRecoil || (t.recoilCount || 0) > 0 || ((t.aversion ?? 0) >= 0.98 && !t.quickSkip));
                pts.push({
                    u: t.u,
                    reward: Number(t.reward ?? 0),
                    aversion: Number(t.aversion ?? 0),
                    isRecoil,
                    recoilCount: Number(t.recoilCount) || (isRecoil ? 1 : 0),
                    quickSkip: Boolean(t.quickSkip),
                    bookmarked: Boolean(t.bookmarked),
                    source: t.source || 'explore'
                });
            }
        }
        if (Array.isArray(extraPseudoTrials) && extraPseudoTrials.length > 0) {
            for (const et of extraPseudoTrials) {
                if (!et || !Array.isArray(et.u) || et.u.length !== this.D) continue;
                if (pts.some(p => coordinateDistance(p.u, et.u) < 0.025)) continue;
                const isRecoil = Boolean(et.isRecoil || (et.aversion ?? 0) >= 0.85);
                pts.push({
                    u: et.u,
                    reward: Number(et.reward ?? 0),
                    aversion: Number(et.aversion ?? 0),
                    isRecoil,
                    recoilCount: isRecoil ? 1 : 0,
                    quickSkip: false,
                    bookmarked: Boolean(et.bookmarked),
                    source: et.source || 'duel_pseudo'
                });
            }
        }
        if (pts.length < 3) {
            const basis = { fallback: true };
            return {
                points: pts.map(p => ({ ...this.projectWithBasis(p.u, basis), u: p.u, reward: p.reward, aversion: p.aversion, isRecoil: p.isRecoil, recoilCount: p.recoilCount, quickSkip: p.quickSkip, bookmarked: p.bookmarked, source: p.source })),
                current: currentX ? this.projectWithBasis(currentX, basis) : null,
                trail: (smartTrail || []).map(u => this.projectWithBasis(u, basis)),
                basis
            };
        }

        const D = this.D;
        const mean = new Float64Array(D);
        for (const p of pts) {
            for (let d = 0; d < D; d++) mean[d] += p.u[d];
        }
        for (let d = 0; d < D; d++) mean[d] /= pts.length;

        const cov = new Float64Array(D * D);
        for (const p of pts) {
            for (let i = 0; i < D; i++) {
                const di = p.u[i] - mean[i];
                for (let j = i; j < D; j++) {
                    cov[i * D + j] += di * (p.u[j] - mean[j]);
                }
            }
        }
        for (let i = 0; i < D; i++) {
            for (let j = i; j < D; j++) {
                const val = cov[i * D + j] / pts.length;
                cov[i * D + j] = val;
                cov[j * D + i] = val;
            }
        }

        const powerVec = (deflateVec = null, deflateLambda = 0) => {
            const v = new Float64Array(D);
            for (let d = 0; d < D; d++) v[d] = ((d % 3) - 1) * 0.4 + 0.3;
            const normV = (arr) => {
                let s = 0;
                for (let d = 0; d < D; d++) s += arr[d] * arr[d];
                const n = Math.sqrt(s) || 1;
                for (let d = 0; d < D; d++) arr[d] /= n;
            };
            normV(v);
            const next = new Float64Array(D);
            for (let it = 0; it < 16; it++) {
                next.fill(0);
                for (let i = 0; i < D; i++) {
                    let s = 0;
                    for (let j = 0; j < D; j++) s += cov[i * D + j] * v[j];
                    next[i] = s;
                }
                if (deflateVec) {
                    let dot = 0;
                    for (let d = 0; d < D; d++) dot += deflateVec[d] * v[d];
                    for (let d = 0; d < D; d++) next[d] -= deflateLambda * dot * deflateVec[d];
                }
                normV(next);
                v.set(next);
            }
            let lam = 0;
            for (let i = 0; i < D; i++) {
                let s = 0;
                for (let j = 0; j < D; j++) s += cov[i * D + j] * v[j];
                lam += v[i] * s;
            }
            return { vec: v, lambda: lam };
        };

        const pc1 = powerVec();
        const pc2 = powerVec(pc1.vec, pc1.lambda);
        const basis = {
            fallback: false,
            mean: Array.from(mean),
            pc1: Array.from(pc1.vec),
            pc2: Array.from(pc2.vec)
        };

        return {
            points: pts.map(p => ({ ...this.projectWithBasis(p.u, basis), u: p.u, reward: p.reward, aversion: p.aversion, isRecoil: p.isRecoil, recoilCount: p.recoilCount, quickSkip: p.quickSkip, bookmarked: p.bookmarked, source: p.source })),
            current: currentX ? this.projectWithBasis(currentX, basis) : null,
            trail: (smartTrail || []).map(u => this.projectWithBasis(u, basis)),
            basis
        };
    }

    projectWithBasis(u, basis) {
        if (!Array.isArray(u) || u.length < this.D) return null;
        if (!basis || basis.fallback) {
            return {
                x: Math.round(((u[0] + u[7] - u[4]) / 2) * 1000) / 1000,
                y: Math.round(((u[1] + u[17] + u[6]) / 3) * 1000) / 1000
            };
        }
        let px = 0;
        let py = 0;
        const { mean, pc1, pc2 } = basis;
        for (let d = 0; d < this.D; d++) {
            const c = u[d] - mean[d];
            px += c * pc1[d];
            py += c * pc2[d];
        }
        return {
            x: Math.round(px * 10000) / 10000,
            y: Math.round(py * 10000) / 10000
        };
    }

    getFlatWeightCount() {
        let total = 0;
        for (const p of this.members[0].params) total += p.length;
        return total * this.M;
    }

    packWeightsFlat(outArr = null) {
        const count = this.getFlatWeightCount();
        const flat = outArr instanceof Float32Array && outArr.length === count
            ? outArr
            : new Float32Array(count);
        let offset = 0;
        for (let m = 0; m < this.M; m++) {
            for (const p of this.members[m].params) {
                flat.set(p, offset);
                offset += p.length;
            }
        }
        return flat;
    }

    loadWeightsFlat(flatArr, trainedFlag = undefined) {
        if (!(flatArr instanceof Float32Array) || flatArr.length !== this.getFlatWeightCount()) {
            return false;
        }
        let offset = 0;
        for (let m = 0; m < this.M; m++) {
            const mem = this.members[m];
            for (const p of mem.params) {
                p.set(flatArr.subarray(offset, offset + p.length));
                offset += p.length;
            }
            mem.step = 0;
            for (let i = 0; i < mem.adamM.length; i++) {
                mem.adamM[i].fill(0);
                mem.adamV[i].fill(0);
            }
        }
        if (trainedFlag !== undefined) {
            this.trained = Boolean(trainedFlag);
        }
        return true;
    }

    toJSON() {
        return {
            version: 2,
            D: this.D,
            featureDim: this.featureDim,
            H: this.H,
            M: this.M,
            baseSeed: this.baseSeed,
            trained: Boolean(this.trained),
            lastTrainStats: this.lastTrainStats,
            members: this.members.map(m => ({
                step: m.step,
                w1: Array.from(m.w1),
                b1: Array.from(m.b1),
                w2: Array.from(m.w2),
                b2: Array.from(m.b2),
                w3: Array.from(m.w3),
                b3: Array.from(m.b3)
            }))
        };
    }

    static fromJSON(data) {
        if (!data || typeof data !== 'object' || !Array.isArray(data.members)) return null;
        const ens = new FocStimNeuralEnsemble({
            inputDim: data.D || SENSATION_SPACE_DIM,
            hiddenDim: data.H || DEFAULT_H,
            ensembleSize: data.members.length || DEFAULT_M,
            seed: data.baseSeed || 1337
        });
        if (data.featureDim && Number(data.featureDim) !== ens.featureDim) {
            return null;
        }
        for (let i = 0; i < ens.M; i++) {
            const src = data.members[i];
            const dst = ens.members[i];
            if (!src || !dst) continue;
            if (!Array.isArray(src.w1) || src.w1.length !== dst.w1.length) return null;
            dst.step = 0;
            dst.w1.set(src.w1);
            if (Array.isArray(src.b1) && src.b1.length === dst.b1.length) dst.b1.set(src.b1);
            if (Array.isArray(src.w2) && src.w2.length === dst.w2.length) dst.w2.set(src.w2);
            if (Array.isArray(src.b2) && src.b2.length === dst.b2.length) dst.b2.set(src.b2);
            if (Array.isArray(src.w3) && src.w3.length === dst.w3.length) dst.w3.set(src.w3);
            if (Array.isArray(src.b3) && src.b3.length === dst.b3.length) dst.b3.set(src.b3);
        }
        if (data.lastTrainStats) ens.lastTrainStats = { ...data.lastTrainStats };
        ens.trained = Boolean(data.trained || (data.lastTrainStats?.trialCount > 0) || (data.lastTrainStats?.pairCount > 0));
        return ens;
    }
}
