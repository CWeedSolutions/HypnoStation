/**
 * FocStimGaussianProcess.js
 * Pure-JS Float64 20-Dimensional ARD Matérn-5/2 Gaussian Process Surrogate
 * for Ideal Sensation Space (iS) discovery and Geodesic Smart Mode navigation.
 *
 * Implements:
 * - Hvarfner et al. (ICML 2024) dimension-scaled LogNormal lengthscale prior:
 *     ln(l_d) ~ N(mu_0 + 0.5 * ln(D), sigma_0^2)
 * - Psychophysical informative prior (pad sting floors, receptor tuning bands)
 * - Unified Whitened Newton-Laplace Posterior supporting:
 *     1. Huber-damped uncensored dwell rewards
 *     2. Right-censored Tobit survival likelihood (edge/summit/good-disarm interruptions)
 *     3. Bradley-Terry pairwise preference duels (Feel Lab + implicit session transitions)
 * - Dedicated Laplace GP Aversion Head with MacKay probit calibration & pBadUcb
 * - Exact analytical ARD marginal-likelihood optimization & exact analytical input gradients
 * - Pivoted-Cholesky low-rank packing for zero-branch WebGPU evaluation
 */

import {
    SENSATION_SPACE_DIM,
    WARPED_FEATURE_DIM,
    QD_TOTAL_CELLS,
    applyWarpJacobianT,
    clamp01,
    computePerceptualDescriptor,
    sanitizeCoordinate,
    warpCoordinateForKernel
} from './FocStimSensationSpace.js';

const SQRT5 = Math.sqrt(5);
const INV_SQRT2 = Math.SQRT1_2;
const INV_SQRT2PI = 1 / Math.sqrt(2 * Math.PI);
export const MAX_GP_POINTS = 240;
export const GP_PAIR_SLOT_RESERVE = 80;
const PRIOR_AVERSION_LOGIT = -2.6;
const DEFAULT_SIGNAL_VAR_AV = 0.90;
const AVERSION_UCB_Z = 1.00;
const STING_PRIOR_MAX_LOGIT = 2.6;
const MIN_ARD_LOG_L = Math.log(0.24);
const MAX_ARD_LOG_L = Math.log(8.0);

function sigmoid(z) {
    if (z >= 0) return 1 / (1 + Math.exp(-z));
    const ez = Math.exp(z);
    return ez / (1 + ez);
}

/**
 * Standard normal PDF phi(z) and CDF Phi(z).
 */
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
 * Numerically stable inverse Mill's ratio h(z) = phi(z) / Phi(z)
 * and log Phi(z), avoiding 0/0 underflow for z < -5.
 */
function tobitLogPhiAndMills(z) {
    if (z >= -5.0) {
        const cdf = Math.max(1e-15, normCdf(z));
        const pdf = normPdf(z);
        return { logPhi: Math.log(cdf), mills: pdf / cdf };
    }
    const invZ = 1 / z; // negative
    const invZ2 = invZ * invZ;
    // Asymptotic expansion: phi(z)/Phi(z) ~= -z - 1/z + 2/z^3
    const mills = -z - invZ + 2 * invZ2 * invZ;
    const logPhi = -0.5 * z * z - Math.log(-z) - 0.5 * Math.log(2 * Math.PI) - invZ2;
    return { logPhi, mills };
}

/**
 * Lower-triangular Cholesky decomposition A = L * L^T with automatic jitter escalation.
 */
function choleskyDecompose(A, n, baseJitter = 1e-7) {
    const L = new Float64Array(n * n);
    const jitters = [baseJitter, 1e-6, 1e-5, 1e-4, 1e-3, 1e-2];
    for (let attempt = 0; attempt < jitters.length; attempt++) {
        const jit = jitters[attempt];
        L.fill(0);
        let ok = true;
        for (let i = 0; i < n; i++) {
            const rowI = i * n;
            for (let j = 0; j <= i; j++) {
                const rowJ = j * n;
                let sum = A[rowI + j];
                if (i === j) sum += jit;
                for (let k = 0; k < j; k++) {
                    sum -= L[rowI + k] * L[rowJ + k];
                }
                if (i === j) {
                    if (!(sum > 1e-14)) {
                        ok = false;
                        break;
                    }
                    L[rowI + j] = Math.sqrt(sum);
                } else {
                    L[rowI + j] = sum / L[rowJ + j];
                }
            }
            if (!ok) break;
        }
        if (ok) return { L, jitter: jit };
    }
    // Fallback diagonal
    L.fill(0);
    for (let i = 0; i < n; i++) L[i * n + i] = Math.sqrt(Math.max(1e-3, A[i * n + i] + 1e-2));
    return { L, jitter: 1e-2 };
}

function solveLower(L, n, b, out = null) {
    const x = out || new Float64Array(n);
    for (let i = 0; i < n; i++) {
        let sum = b[i];
        const row = i * n;
        for (let j = 0; j < i; j++) sum -= L[row + j] * x[j];
        x[i] = sum / L[row + i];
    }
    return x;
}

function solveUpperFromLowerT(L, n, b, out = null) {
    const x = out || new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) {
        let sum = b[i];
        for (let j = i + 1; j < n; j++) sum -= L[j * n + i] * x[j];
        x[i] = sum / L[i * n + i];
    }
    return x;
}

/**
 * Inverts a lower-triangular matrix L (n x n) directly without computing L^-T * L^-1.
 */
function invertLowerTriangular(L, n) {
    const Linv = new Float64Array(n * n);
    for (let j = 0; j < n; j++) {
        for (let i = j; i < n; i++) {
            let sum = (i === j) ? 1.0 : 0.0;
            const row = i * n;
            for (let k = j; k < i; k++) sum -= L[row + k] * Linv[k * n + j];
            Linv[row + j] = sum / L[row + i];
        }
    }
    return Linv;
}

/**
 * Computes full inverse of SPD matrix from its lower-triangular Cholesky L.
 */
function invertFromCholesky(L, n) {
    const Linv = invertLowerTriangular(L, n);
    const Ainv = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        for (let j = i; j < n; j++) {
            let sum = 0.0;
            for (let k = j; k < n; k++) sum += Linv[k * n + i] * Linv[k * n + j];
            Ainv[i * n + j] = sum;
            Ainv[j * n + i] = sum;
        }
    }
    return { Linv, Ainv };
}

/**
 * Pivoted Cholesky factorization of symmetric PSD matrix M (n x n) up to rank maxRank:
 *   M ~= R^T * R, where R is (r x n) row-major.
 */
function pivotedCholesky(M, n, maxRank = 64, tol = 1e-6) {
    const rMax = Math.min(n, Math.max(1, maxRank));
    const R = new Float32Array(rMax * n);
    const diag = new Float64Array(n);
    for (let i = 0; i < n; i++) diag[i] = Math.max(0, M[i * n + i]);

    const used = new Uint8Array(n);
    let rank = 0;
    for (let r = 0; r < rMax; r++) {
        let bestIdx = -1;
        let bestVal = tol;
        for (let i = 0; i < n; i++) {
            if (!used[i] && diag[i] > bestVal) {
                bestVal = diag[i];
                bestIdx = i;
            }
        }
        if (bestIdx < 0) break;
        used[bestIdx] = 1;

        const pivot = Math.sqrt(bestVal);
        const rowOff = r * n;
        const mRow = bestIdx * n;
        for (let j = 0; j < n; j++) {
            let s = M[mRow + j];
            for (let prev = 0; prev < r; prev++) {
                const pOff = prev * n;
                s -= R[pOff + bestIdx] * R[pOff + j];
            }
            const val = s / pivot;
            R[rowOff + j] = val;
        }
        R[rowOff + bestIdx] = pivot;
        for (let j = 0; j < n; j++) {
            const v = R[rowOff + j];
            diag[j] = Math.max(0, diag[j] - v * v);
        }
        rank++;
    }
    return { R: rank < rMax ? R.subarray(0, rank * n) : R, rank };
}

function isRightCensoredTrial(t) {
    if (!t) return false;
    if (t.censored) return true;
    return t.source === 'sweep' && !t.isRecoil && (t.aversion ?? 0) < 0.30 && (t.reward ?? 0) >= 0.50;
}

function computeTrialNoiseStd(t, baseNoiseStd) {
    let mult = 1.0;
    if (t.bookmarked) {
        mult = 0.72;
    } else if (t.isRecoil || (t.recoilCount || 0) > 0) {
        mult = 0.76;
    } else if (t.source === 'sweep') {
        // Sweep dwellSec measures total line-exploration time, not stationary dwell on a single point
        mult = 1.05;
    } else if (Number.isFinite(Number(t.dwellSec)) && Number(t.dwellSec) > 0) {
        const dw = Number(t.dwellSec);
        if (dw >= 120 && (t.potSlope == null || Math.abs(Number(t.potSlope)) <= 1.5)) {
            mult = 0.82;
        } else if (dw < 20) {
            mult = 1.15 + 0.55 * (1 - dw / 20);
        }
    }
    if ((Number(t.clampedFrac) || 0) > 0.35) {
        mult *= (1 + 0.5 * Math.min(1, Number(t.clampedFrac)));
    }
    const std = baseNoiseStd * mult;
    return { noiseStd: std, noiseVar: std * std };
}

export class FocStimGaussianProcess {
    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.D = Number(options.inputDim) || SENSATION_SPACE_DIM;
        this._descriptorFn = typeof options.descriptorFn === 'function' ? options.descriptorFn : computePerceptualDescriptor;
        this.useFeatureWarp = (this.D === SENSATION_SPACE_DIM);
        this.KD = this.useFeatureWarp ? WARPED_FEATURE_DIM : this.D;
        // Hvarfner et al. (ICML 2024) dimension-scaled LogNormal prior:
        // ln(l_d) ~ N(ln(0.32) + 0.5 * ln(D), 0.70^2)
        this.priorLogMean = Math.log(0.32) + 0.5 * Math.log(this.D);
        this.priorLogStd = 0.70;
        const initL = Math.exp(this.priorLogMean);

        this.logLengthscalesMu = new Float64Array(this.D).fill(Math.log(initL));
        this.logLengthscalesAv = new Float64Array(this.D).fill(Math.log(initL));
        this.dimStd = new Float64Array(this.D);
        this.signalVarMu = Number(options.signalVarMu ?? 0.85);
        this.noiseStdMu = Number(options.noiseStdMu ?? 0.24);
        this.signalVarAv = Number(options.signalVarAv ?? DEFAULT_SIGNAL_VAR_AV);

        this.labPrior = options.labPrior || null; // { stingFloorHzByPad: { A, B, C }, padTauUs: ... }
        this.priorEnsemble = null;
        this.nnPriorBlend = 0.0;

        // Fitted state
        this.N = 0;
        this.trainX = new Float64Array(0); // N * D
        this.trainPhi = new Float64Array(0); // N * KD
        this.alphaMu = new Float64Array(0);
        this.mRedMu = new Float64Array(0);
        this.alphaAv = new Float64Array(0);
        this.mRedAv = new Float64Array(0);

        this.fitted = false;
        this.lastFitStats = {
            pointCount: 0,
            pairCount: 0,
            censoredCount: 0,
            durationMs: 0,
            ardOptimized: false,
            topDims: []
        };

        // Preallocated inference & cached lengthscale buffers
        this._invL2Mu = new Float64Array(this.D);
        this._invL2Av = new Float64Array(this.D);
        this._invL2MuPhi = new Float64Array(this.KD);
        this._invL2AvPhi = new Float64Array(this.KD);
        this._phiU = new Float64Array(this.KD);
        this._refreshInvL2();
        this._kVecMu = new Float64Array(MAX_GP_POINTS);
        this._kVecAv = new Float64Array(MAX_GP_POINTS);
        this._cMuBuf = new Float64Array(MAX_GP_POINTS);
        this._cAvBuf = new Float64Array(MAX_GP_POINTS);
        this._mKVecMu = new Float64Array(MAX_GP_POINTS);
        this._mKVecAv = new Float64Array(MAX_GP_POINTS);
        this._gPhiMu = new Float64Array(this.KD);
        this._gPhiVarMu = new Float64Array(this.KD);
        this._gPhiAv = new Float64Array(this.KD);
        this._gPhiVarAv = new Float64Array(this.KD);
        this._ensGradMu = new Float32Array(this.D);
        this._ensGradAv = new Float32Array(this.D);
        this._gradMu = new Float64Array(this.D);
        this._gradVarMu = new Float64Array(this.D);
        this._gradAv = new Float64Array(this.D);
        this._gradVarAv = new Float64Array(this.D);
        this._gradX = new Float64Array(this.D);
        this._gradPBad = new Float64Array(this.D);
        this._priorGradTmp = new Float64Array(this.D);
    }

    _sanitize(u) {
        if (this.D === SENSATION_SPACE_DIM) return sanitizeCoordinate(u);
        const out = new Array(this.D);
        for (let d = 0; d < this.D; d++) {
            const v = Array.isArray(u) || ArrayBuffer.isView(u) ? Number(u[d]) : 0.5;
            out[d] = Number.isFinite(v) ? clamp01(v) : 0.5;
        }
        return out;
    }

    _ensureScratchCapacity(n) {
        if (!Number.isFinite(n) || n <= this._kVecMu.length) return;
        this._kVecMu = new Float64Array(n);
        this._kVecAv = new Float64Array(n);
        this._cMuBuf = new Float64Array(n);
        this._cAvBuf = new Float64Array(n);
        this._mKVecMu = new Float64Array(n);
        this._mKVecAv = new Float64Array(n);
    }

    _expandInvL2(logLs, outPhiInvL2) {
        for (let d = 0; d < this.D; d++) {
            const l = Math.exp(logLs[d]);
            const inv = 1 / (l * l);
            outPhiInvL2[d] = (this.useFeatureWarp && (d === 5 || d === 21)) ? 0.5 * inv : inv;
        }
        if (this.useFeatureWarp && this.KD === WARPED_FEATURE_DIM) {
            outPhiInvL2[25] = outPhiInvL2[5];
            outPhiInvL2[26] = outPhiInvL2[5];
            outPhiInvL2[27] = outPhiInvL2[21];
            outPhiInvL2[28] = outPhiInvL2[21];
        }
        return outPhiInvL2;
    }

    _refreshInvL2() {
        for (let d = 0; d < this.D; d++) {
            const lM = Math.exp(this.logLengthscalesMu[d]);
            const lA = Math.exp(this.logLengthscalesAv[d]);
            this._invL2Mu[d] = 1 / (lM * lM);
            this._invL2Av[d] = 1 / (lA * lA);
        }
        this._expandInvL2(this.logLengthscalesMu, this._invL2MuPhi);
        this._expandInvL2(this.logLengthscalesAv, this._invL2AvPhi);
    }

    setPriorEnsemble(ensemble = null, blendAlpha = 0.0) {
        this.priorEnsemble = (ensemble && ensemble.trained) ? ensemble : null;
        this.nnPriorBlend = this.priorEnsemble ? Math.max(0, Math.min(0.75, Number(blendAlpha) || 0)) : 0.0;
    }

    setLabPrior(labResults = null) {
        if (!labResults || typeof labResults !== 'object') {
            this.labPrior = null;
            return;
        }
        const stingFloorHzByPad = labResults.bodyCurve?.stingFloorHzByPad || labResults.stingFloorHzByPad || null;
        this.labPrior = stingFloorHzByPad ? { stingFloorHzByPad: { ...stingFloorHzByPad } } : null;
    }

    _evalStingPriorPenalty(u) {
        const sf = this.labPrior?.stingFloorHzByPad;
        if (!sf) return { muPen: 0, avPen: 0 };
        const floorA = Number(sf.A) || 0;
        const floorB = Number(sf.B) || 0;
        const floorC = Number(sf.C) || 0;
        let muPen = 0;
        let avPen = 0;

        const v0Fc = 500 * Math.pow(2.8, clamp01(u[0]));
        const v0Focus = clamp01(u[4]);
        const bridgeB = clamp01(u[20]);
        if (floorA > 300 && v0Focus > 0.5 && v0Fc < floorA) {
            muPen -= Math.min(0.6, ((floorA - v0Fc) / 250) * v0Focus);
            avPen += Math.min(STING_PRIOR_MAX_LOGIT, ((floorA - v0Fc) / 160) * v0Focus);
        }
        if (floorC > 300 && v0Focus < 0.5 && v0Fc < floorC) {
            muPen -= Math.min(0.6, ((floorC - v0Fc) / 250) * (1 - v0Focus));
            avPen += Math.min(STING_PRIOR_MAX_LOGIT, ((floorC - v0Fc) / 160) * (1 - v0Focus));
        }
        if (floorB > 300 && bridgeB > 0.25 && v0Fc < floorB) {
            const bWeight = 0.65 * bridgeB;
            muPen -= Math.min(0.45, ((floorB - v0Fc) / 250) * bWeight);
            avPen += Math.min(2.0, ((floorB - v0Fc) / 170) * bWeight);
        }

        const v1Amp = clamp01(u[6]);
        if (v1Amp > 0.10) {
            const v1Gate = Math.min(1.0, (v1Amp - 0.10) / 0.40);
            const v1Fc = 750 * Math.pow(2.8, clamp01(u[7]));
            const v1Focus = clamp01(u[10]);
            if (floorA > 300 && v1Focus > 0.5 && v1Fc < floorA) {
                muPen -= v1Gate * Math.min(0.45, ((floorA - v1Fc) / 260) * v1Focus);
                avPen += v1Gate * Math.min(2.0, ((floorA - v1Fc) / 180) * v1Focus);
            }
            if (floorC > 300 && v1Focus < 0.5 && v1Fc < floorC) {
                muPen -= v1Gate * Math.min(0.45, ((floorC - v1Fc) / 260) * (1 - v1Focus));
                avPen += v1Gate * Math.min(2.0, ((floorC - v1Fc) / 180) * (1 - v1Focus));
            }
            if (floorB > 300 && bridgeB > 0.25 && v1Fc < floorB) {
                muPen -= v1Gate * Math.min(0.35, ((floorB - v1Fc) / 260) * 0.5 * bridgeB);
                avPen += v1Gate * Math.min(1.6, ((floorB - v1Fc) / 180) * 0.5 * bridgeB);
            }
        }
        return { muPen, avPen };
    }

    /**
     * Psychophysical informative prior mean m0(u) for reward (blended with trained Neural Ensemble when active).
     */
    priorMean(u) {
        // Gentle preference for established mechanoreceptor rate sweet spot (u[1] ~ 0.35..0.80 => 18..55 Hz)
        const rateDist = (u[1] - 0.58);
        let m = 0.25 - 0.20 * rateDist * rateDist;

        if (this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0) {
            const ens = this.priorEnsemble.predictMean(u);
            const nnMu = 2.2 * Math.tanh(ens.muMean / 2.2);
            m = (1 - this.nnPriorBlend) * m + this.nnPriorBlend * nnMu;
        }

        if (this.labPrior?.stingFloorHzByPad) {
            m += this._evalStingPriorPenalty(u).muPen;
        }
        return m;
    }

    /**
     * Psychophysical informative prior logit for aversion pBad (blended with trained Neural Ensemble when active).
     */
    priorAversionLogit(u) {
        let logit = PRIOR_AVERSION_LOGIT;
        if (this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0) {
            const ens = this.priorEnsemble.predictMean(u);
            const nnAv = 4.0 * Math.tanh(ens.avLogitMean / 4.0);
            logit = (1 - this.nnPriorBlend) * logit + this.nnPriorBlend * nnAv;
        }
        if (this.labPrior?.stingFloorHzByPad) {
            logit += this._evalStingPriorPenalty(u).avPen;
        }
        return logit;
    }

    _priorMeanGrad(u, outGrad) {
        outGrad.fill(0);
        const a = (this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0) ? this.nnPriorBlend : 0;
        outGrad[1] = (1 - a) * (-0.40 * (u[1] - 0.58));
        if (a > 0) {
            const ens = this.priorEnsemble.predictMeanAndGrad(u, this._ensGradMu, this._ensGradAv);
            const th = Math.tanh(ens.muMean / 2.2);
            const sech2 = 1 - th * th;
            for (let d = 0; d < this.D; d++) {
                outGrad[d] += a * sech2 * this._ensGradMu[d];
            }
        }
        if (this.labPrior?.stingFloorHzByPad) {
            const eps = 1e-4;
            const tmp = Array.from(u);
            for (const d of [0, 4, 6, 7, 10, 20]) {
                if (d >= this.D) continue;
                const orig = tmp[d];
                const uPlus = clamp01(orig + eps);
                const uMinus = clamp01(orig - eps);
                const span = Math.max(1e-7, uPlus - uMinus);
                tmp[d] = uPlus;
                const pPlus = this._evalStingPriorPenalty(tmp).muPen;
                tmp[d] = uMinus;
                const pMinus = this._evalStingPriorPenalty(tmp).muPen;
                outGrad[d] += (pPlus - pMinus) / span;
                tmp[d] = orig;
            }
        }
    }

    _priorAversionGrad(u, outGrad) {
        outGrad.fill(0);
        const a = (this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0) ? this.nnPriorBlend : 0;
        if (a > 0) {
            const ens = this.priorEnsemble.predictMeanAndGrad(u, this._ensGradMu, this._ensGradAv);
            const th = Math.tanh(ens.avLogitMean / 4.0);
            const sech2 = 1 - th * th;
            for (let d = 0; d < this.D; d++) {
                outGrad[d] += a * sech2 * this._ensGradAv[d];
            }
        }
        if (this.labPrior?.stingFloorHzByPad) {
            const eps = 1e-4;
            const tmp = Array.from(u);
            for (const d of [0, 4, 6, 7, 10, 20]) {
                if (d >= this.D) continue;
                const orig = tmp[d];
                const uPlus = clamp01(orig + eps);
                const uMinus = clamp01(orig - eps);
                const span = Math.max(1e-7, uPlus - uMinus);
                tmp[d] = uPlus;
                const pPlus = this._evalStingPriorPenalty(tmp).avPen;
                tmp[d] = uMinus;
                const pMinus = this._evalStingPriorPenalty(tmp).avPen;
                outGrad[d] += (pPlus - pMinus) / span;
                tmp[d] = orig;
            }
        }
    }

    _priorMeanAndAversionGrads(u, outGradMu, outGradAv) {
        outGradMu.fill(0);
        outGradAv.fill(0);
        const a = (this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0) ? this.nnPriorBlend : 0;
        outGradMu[1] = (1 - a) * (-0.40 * (u[1] - 0.58));
        if (a > 0) {
            const ens = this.priorEnsemble.predictMeanAndGrad(u, this._ensGradMu, this._ensGradAv);
            const thM = Math.tanh(ens.muMean / 2.2);
            const sech2M = 1 - thM * thM;
            const thA = Math.tanh(ens.avLogitMean / 4.0);
            const sech2A = 1 - thA * thA;
            for (let d = 0; d < this.D; d++) {
                outGradMu[d] += a * sech2M * this._ensGradMu[d];
                outGradAv[d] += a * sech2A * this._ensGradAv[d];
            }
        }
        if (this.labPrior?.stingFloorHzByPad) {
            const eps = 1e-4;
            const tmp = this._priorGradTmp;
            for (let d = 0; d < this.D; d++) tmp[d] = u[d];
            for (const d of [0, 4, 6, 7, 10, 20]) {
                if (d >= this.D) continue;
                const orig = tmp[d];
                const uPlus = clamp01(orig + eps);
                const uMinus = clamp01(orig - eps);
                const span = Math.max(1e-7, uPlus - uMinus);
                tmp[d] = uPlus;
                const pPlus = this._evalStingPriorPenalty(tmp);
                tmp[d] = uMinus;
                const pMinus = this._evalStingPriorPenalty(tmp);
                outGradMu[d] += (pPlus.muPen - pMinus.muPen) / span;
                outGradAv[d] += (pPlus.avPen - pMinus.avPen) / span;
                tmp[d] = orig;
            }
        }
    }

    /**
     * Evaluates Matérn-5/2 ARD kernel matrix K (n x n) over warped feature matrix Phi (n x KD).
     */
    _buildKernelMatrix(Phi, n, logLs, signalVar) {
        const KD = this.KD;
        const invL2Phi = this._expandInvL2(logLs, new Float64Array(KD));
        const K = new Float64Array(n * n);
        for (let i = 0; i < n; i++) {
            K[i * n + i] = signalVar;
            const offI = i * KD;
            for (let j = i + 1; j < n; j++) {
                const offJ = j * KD;
                let r2 = 0;
                for (let d = 0; d < KD; d++) {
                    const diff = Phi[offI + d] - Phi[offJ + d];
                    r2 += diff * diff * invL2Phi[d];
                }
                const r = Math.sqrt(r2);
                const u = SQRT5 * r;
                const val = signalVar * (1 + u + (5 / 3) * r2) * Math.exp(-u);
                K[i * n + j] = val;
                K[j * n + i] = val;
            }
        }
        return { K, invL2Phi };
    }

    /**
     * Selects up to MAX_GP_POINTS informative coordinates from trials + pair endpoints.
     */
    _prepareTrainingSet(trials, pairs) {
        const D = this.D;
        const validTrials = (trials || []).filter(t => t && Array.isArray(t.u) && t.u.length === D && Number.isFinite(t.reward));
        const validPairs = (pairs || []).filter(p => p && Array.isArray(p.uWin) && p.uWin.length === D && Array.isArray(p.uLose) && p.uLose.length === D);

        let selectedTrials = validTrials;
        const pairReserve = validPairs.length > 0
            ? Math.min(GP_PAIR_SLOT_RESERVE, validPairs.length * 2)
            : 0;
        const cap = Math.max(0, MAX_GP_POINTS - pairReserve);
        if (validTrials.length > cap) {
            const chosenSet = new Set();
            const chosenCoords = [];
            const isFarEnough = (u, minSep) => {
                if (minSep <= 0) return true;
                const thrSq = minSep * minSep * D;
                for (let k = 0; k < chosenCoords.length; k++) {
                    const c = chosenCoords[k];
                    let d2 = 0;
                    for (let d = 0; d < D; d++) {
                        const df = u[d] - c[d];
                        d2 += df * df;
                    }
                    if (d2 < thrSq) return false;
                }
                return true;
            };
            const pickDiverse = (items, limit, minSep = 0.06) => {
                let picked = 0;
                const deferred = [];
                for (const item of items) {
                    if (picked >= limit || chosenSet.size >= cap) break;
                    if (chosenSet.has(item.i)) continue;
                    if (isFarEnough(item.t.u, minSep)) {
                        chosenSet.add(item.i);
                        chosenCoords.push(item.t.u);
                        picked++;
                    } else {
                        deferred.push(item);
                    }
                }
                for (const item of deferred) {
                    if (picked >= limit || chosenSet.size >= cap) break;
                    if (chosenSet.has(item.i)) continue;
                    chosenSet.add(item.i);
                    chosenCoords.push(item.t.u);
                    picked++;
                }
            };

            // Pass 1: 36-Niche QD Stratification — guarantee 1 representative per visited niche before dense clusters
            const cellSafeBest = new Array(QD_TOTAL_CELLS).fill(null);
            const cellNegBest = new Array(QD_TOTAL_CELLS).fill(null);
            const recoils = [];
            const bookmarks = [];
            const positives = [];
            const negatives = [];
            for (let i = 0; i < validTrials.length; i++) {
                const t = validTrials[i];
                const cellIdx = this._descriptorFn(t.u).cellIdx;
                const isRec = Boolean(t.isRecoil || (t.aversion ?? 0) >= 0.85);
                const isSafe = !isRec && (t.aversion ?? 0) < 0.50;
                if (isSafe) {
                    const interactiveBonus = (t.source !== 'telemetry' || t.fromNeuralU) ? 0.35 : 0.0;
                    const bmBonus = t.bookmarked ? 2.0 : 0.0;
                    const rankScore = bmBonus + interactiveBonus + (Number(t.reward) || 0);
                    if (!cellSafeBest[cellIdx] || rankScore > cellSafeBest[cellIdx].rankScore) {
                        cellSafeBest[cellIdx] = { t, i, rankScore };
                    }
                }
                if (!isRec && ((t.reward ?? 0) < 0.05 || t.quickSkip)) {
                    const negRank = -(Number(t.reward) || 0) + (t.quickSkip ? 0.2 : 0);
                    if (!cellNegBest[cellIdx] || negRank > cellNegBest[cellIdx].negRank) {
                        cellNegBest[cellIdx] = { t, i, negRank };
                    }
                }

                if (isRec) recoils.push({ t, i });
                else if (t.bookmarked) bookmarks.push({ t, i });
                else if ((t.reward ?? 0) > 0.25) positives.push({ t, i });
                else if ((t.reward ?? 0) < 0.05 || t.quickSkip) negatives.push({ t, i });
            }

            const nicheSafeList = cellSafeBest.filter(Boolean).sort((a, b) => b.rankScore - a.rankScore);
            let nichePosPicked = 0;
            let nicheNegPicked = 0;
            for (const item of nicheSafeList) {
                if (chosenSet.size >= cap) break;
                if (!chosenSet.has(item.i)) {
                    chosenSet.add(item.i);
                    chosenCoords.push(item.t.u);
                    if ((item.t.reward ?? 0) < 0.05 || item.t.quickSkip) {
                        nicheNegPicked++;
                    } else {
                        nichePosPicked++;
                    }
                }
            }

            const nicheNegLimit = Math.floor(cap * 0.12);
            const nicheNegList = cellNegBest.filter(Boolean).sort((a, b) => b.negRank - a.negRank);
            let nicheNegAdded = 0;
            for (const item of nicheNegList) {
                if (nicheNegAdded >= nicheNegLimit || chosenSet.size >= cap) break;
                if (!chosenSet.has(item.i)) {
                    chosenSet.add(item.i);
                    chosenCoords.push(item.t.u);
                    nicheNegAdded++;
                    nicheNegPicked++;
                }
            }

            // Pass 2: Balanced diversity fill across recoils, bookmarks, negatives, positives, and recency
            recoils.reverse();
            bookmarks.sort((a, b) => ((b.t.reward || 0) - (a.t.reward || 0)) || (b.i - a.i));
            positives.sort((a, b) => (b.t.reward || 0) - (a.t.reward || 0));
            negatives.sort((a, b) => (a.t.reward || 0) - (b.t.reward || 0));

            pickDiverse(recoils, Math.floor(cap * 0.13), 0.05);
            pickDiverse(bookmarks, Math.floor(cap * 0.14), 0.06);
            pickDiverse(negatives, Math.max(0, Math.floor(cap * 0.30) - nicheNegPicked), 0.06);
            pickDiverse(positives, Math.max(0, Math.floor(cap * 0.38) - nichePosPicked), 0.07);
            for (let i = validTrials.length - 1; i >= 0 && chosenSet.size < cap; i--) {
                if (!chosenSet.has(i)) {
                    chosenSet.add(i);
                    chosenCoords.push(validTrials[i].u);
                }
            }
            selectedTrials = Array.from(chosenSet).sort((a, b) => a - b).map(idx => validTrials[idx]);
        }

        const coords = [];
        const obsTrials = [];
        const findCoordIdx = (clean) => {
            for (let i = 0; i < coords.length; i++) {
                const c = coords[i];
                let d2 = 0;
                for (let d = 0; d < D; d++) {
                    const df = clean[d] - c[d];
                    d2 += df * df;
                }
                if (d2 < 1e-7) return i;
            }
            return -1;
        };
        const addCoord = (u) => {
            const clean = this._sanitize(u);
            const existing = findCoordIdx(clean);
            if (existing >= 0) return existing;
            if (coords.length >= MAX_GP_POINTS) return -1;
            coords.push(clean);
            return coords.length - 1;
        };

        for (const t of selectedTrials) {
            const idx = addCoord(t.u);
            if (idx >= 0) {
                const { noiseStd, noiseVar } = computeTrialNoiseStd(t, this.noiseStdMu);
                obsTrials.push({ idx, t, noiseStd, noiseVar });
            }
        }

        const getPairTier = (p) => {
            if (p.aversionDuel) return 3;
            if (
                p.isExplicitDuel ||
                p.pairId ||
                p.source === 'neural_duel' ||
                p.source === 'sweep_peak' ||
                p.source === 'sweep_dislike' ||
                p.source === 'sweep_recoil'
            ) return 2;
            if (p.fromNeuralU) return 1;
            return 0;
        };
        const orderedPairs = validPairs
            .map((p, idx) => ({ p, idx, tier: getPairTier(p), ts: Number(p.ts) || 0 }))
            .sort((a, b) => (b.tier - a.tier) || (b.ts - a.ts) || (b.idx - a.idx))
            .map(item => item.p);
        const pairIdx = [];
        for (const p of orderedPairs) {
            const cleanW = this._sanitize(p.uWin);
            const cleanL = this._sanitize(p.uLose);
            let selfD2 = 0;
            for (let d = 0; d < D; d++) {
                const df = cleanW[d] - cleanL[d];
                selfD2 += df * df;
            }
            if (selfD2 < 1e-7) continue;
            const wExist = findCoordIdx(cleanW);
            const lExist = findCoordIdx(cleanL);
            const needed = (wExist < 0 ? 1 : 0) + (lExist < 0 ? 1 : 0);
            if (coords.length + needed > MAX_GP_POINTS) continue;
            const wIdx = wExist >= 0 ? wExist : addCoord(cleanW);
            const lIdx = lExist >= 0 ? lExist : addCoord(cleanL);
            if (wIdx >= 0 && lIdx >= 0 && wIdx !== lIdx) {
                pairIdx.push({
                    wIdx,
                    lIdx,
                    weight: Math.max(0.2, Number(p.weight ?? 1.0)),
                    isTie: Boolean(p.isTie),
                    aversionDuel: Boolean(p.aversionDuel)
                });
            }
        }

        const n = coords.length;
        const X = new Float64Array(n * D);
        const Phi = new Float64Array(n * this.KD);
        const phiBuf = new Float64Array(this.KD);
        for (let i = 0; i < n; i++) {
            const off = i * D;
            for (let d = 0; d < D; d++) X[off + d] = coords[i][d];
            if (this.useFeatureWarp) {
                warpCoordinateForKernel(coords[i], phiBuf);
                Phi.set(phiBuf, i * this.KD);
            } else {
                for (let d = 0; d < D; d++) Phi[i * this.KD + d] = coords[i][d];
            }
        }
        return { X, Phi, n, coords, obsTrials, pairIdx };
    }

    /**
     * Runs Whitened Newton-Laplace optimization for either the Reward/Preference head or Aversion head.
     */
    _solveWhitenedLaplace({ X, Phi, n, obsTrials, pairIdx, mode, logLs, signalVar }) {
        const { K } = this._buildKernelMatrix(Phi, n, logLs, signalVar);
        const { L: LK } = choleskyDecompose(K, n, 1e-6);

        const m0 = new Float64Array(n);
        for (let i = 0; i < n; i++) {
            const u = X.subarray(i * this.D, (i + 1) * this.D);
            m0[i] = mode === 'mu' ? this.priorMean(u) : this.priorAversionLogit(u);
        }

        const v = new Float64Array(n);
        const f = new Float64Array(m0);
        const gF = new Float64Array(n);
        const wDiag = new Float64Array(n);
        const pairEdges = [];
        const huberDelta = 0.65;
        const btTemp = 0.65;
        const thetaTie = 0.75;

        const evalLikelihood = (fVec) => {
            gF.fill(0);
            wDiag.fill(0);
            pairEdges.length = 0;
            let logLik = 0;

            if (mode === 'mu') {
                for (let k = 0; k < obsTrials.length; k++) {
                    const { idx, t, noiseStd, noiseVar } = obsTrials[k];
                    const w = Math.max(0.15, Number(t.weight ?? 1.0));
                    const y = Number(t.reward);
                    const fi = fVec[idx];

                    if (isRightCensoredTrial(t)) {
                        const z = (fi - y) / noiseStd;
                        const { logPhi, mills } = tobitLogPhiAndMills(z);
                        logLik += w * logPhi;
                        const d1 = (w / noiseStd) * mills;
                        const d2 = (w / noiseVar) * Math.max(1e-6, mills * (mills + z));
                        gF[idx] += d1;
                        wDiag[idx] += d2;
                    } else {
                        const r = fi - y;
                        const absR = Math.abs(r);
                        if (absR <= huberDelta) {
                            logLik -= 0.5 * w * (r * r) / noiseVar;
                            gF[idx] -= w * r / noiseVar;
                            wDiag[idx] += w / noiseVar;
                        } else {
                            // Smooth pseudo-Huber quadratic tail
                            const scale = huberDelta / absR;
                            logLik -= w * huberDelta * (absR - 0.5 * huberDelta) / noiseVar;
                            gF[idx] -= w * (r > 0 ? huberDelta : -huberDelta) / noiseVar;
                            wDiag[idx] += (w * scale) / noiseVar;
                        }
                    }
                }

                for (let k = 0; k < pairIdx.length; k++) {
                    const { wIdx, lIdx, weight, isTie } = pairIdx[k];
                    if (isTie) {
                        const dScaled = (fVec[wIdx] - fVec[lIdx]) / btTemp;
                        const halfD = Math.max(-12, Math.min(12, 0.5 * dScaled));
                        const ch = Math.cosh(halfD);
                        const sh = Math.sinh(halfD);
                        const denom = ch + thetaTie;
                        logLik += weight * (Math.log(thetaTie) - Math.log(denom));
                        const g = -weight * (0.5 * sh / denom) / btTemp;
                        const h = weight * (0.25 * (1 + thetaTie * ch) / (denom * denom)) / (btTemp * btTemp);
                        gF[wIdx] += g;
                        gF[lIdx] -= g;
                        wDiag[wIdx] += h;
                        wDiag[lIdx] += h;
                        if (h > 1e-9) pairEdges.push({ wIdx, lIdx, h });
                    } else {
                        const diff = (fVec[wIdx] - fVec[lIdx]) / btTemp;
                        const p = sigmoid(diff);
                        logLik += weight * (diff > 0 ? -Math.log1p(Math.exp(-diff)) : (diff - Math.log1p(Math.exp(diff))));
                        const g = weight * (1 - p) / btTemp;
                        const h = weight * p * (1 - p) / (btTemp * btTemp);
                        gF[wIdx] += g;
                        gF[lIdx] -= g;
                        wDiag[wIdx] += h;
                        wDiag[lIdx] += h;
                        if (h > 1e-9) pairEdges.push({ wIdx, lIdx, h });
                    }
                }
            } else {
                // Aversion head: weighted Bernoulli-logit over t.aversion in [0, 1] + aversion pairwise duels
                for (let k = 0; k < obsTrials.length; k++) {
                    const { idx, t } = obsTrials[k];
                    const w = Math.max(0.15, Number(t.weight ?? 1.0));
                    const target = clamp01(t.aversion ?? 0);
                    const fi = fVec[idx];
                    const p = sigmoid(fi);
                    const pc = Math.max(1e-6, Math.min(1 - 1e-6, p));
                    logLik += w * (target * Math.log(pc) + (1 - target) * Math.log(1 - pc));
                    gF[idx] += w * (target - p);
                    wDiag[idx] += w * p * (1 - p);
                }
                const btAvTemp = 0.85;
                for (let k = 0; k < pairIdx.length; k++) {
                    const { wIdx, lIdx, weight, isTie, aversionDuel } = pairIdx[k];
                    if (isTie || !aversionDuel) continue;
                    const avW = weight * 0.9;
                    const diff = (fVec[lIdx] - fVec[wIdx]) / btAvTemp;
                    const p = sigmoid(diff);
                    logLik += avW * (diff > 0 ? -Math.log1p(Math.exp(-diff)) : (diff - Math.log1p(Math.exp(diff))));
                    const g = avW * (1 - p) / btAvTemp;
                    const h = avW * p * (1 - p) / (btAvTemp * btAvTemp);
                    gF[lIdx] += g;
                    gF[wIdx] -= g;
                    wDiag[lIdx] += h;
                    wDiag[wIdx] += h;
                    if (h > 1e-9) pairEdges.push({ wIdx: lIdx, lIdx: wIdx, h });
                }
            }
            return logLik;
        };

        const gV = new Float64Array(n);
        const tmpN = new Float64Array(n);
        const Hv = new Float64Array(n * n);
        const stepV = new Float64Array(n);
        const vCand = new Float64Array(n);
        const fCand = new Float64Array(n);

        const buildHessian = () => {
            Hv.fill(0);
            for (let i = 0; i < n; i++) Hv[i * n + i] = 1.0;

            // Diagonal part: sum_k wDiag[k] * LK[k, i] * LK[k, j]
            for (let k = 0; k < n; k++) {
                const wk = wDiag[k];
                if (wk <= 1e-12) continue;
                const rowK = k * n;
                for (let i = 0; i <= k; i++) {
                    const lki = wk * LK[rowK + i];
                    if (lki === 0) continue;
                    const hvRow = i * n;
                    for (let j = i; j <= k; j++) {
                        Hv[hvRow + j] += lki * LK[rowK + j];
                    }
                }
            }
            // Off-diagonal Bradley-Terry cross terms: -h * (LK[w,i]*LK[l,j] + LK[l,i]*LK[w,j])
            for (let e = 0; e < pairEdges.length; e++) {
                const { wIdx, lIdx, h } = pairEdges[e];
                const lim = Math.max(wIdx, lIdx);
                const rowW = wIdx * n;
                const rowL = lIdx * n;
                for (let i = 0; i <= lim; i++) {
                    const lwi = i <= wIdx ? LK[rowW + i] : 0;
                    const lli = i <= lIdx ? LK[rowL + i] : 0;
                    if (lwi === 0 && lli === 0) continue;
                    const hvRow = i * n;
                    for (let j = i; j <= lim; j++) {
                        const lwj = j <= wIdx ? LK[rowW + j] : 0;
                        const llj = j <= lIdx ? LK[rowL + j] : 0;
                        Hv[hvRow + j] -= h * (lwi * llj + lli * lwj);
                    }
                }
            }
            for (let i = 0; i < n; i++) {
                for (let j = i + 1; j < n; j++) Hv[j * n + i] = Hv[i * n + j];
            }
        };

        let lastLH = null;
        let lastLogLik = 0;
        let hessianFresh = false;

        for (let iter = 0; iter < 8; iter++) {
            const logLik = evalLikelihood(f);
            lastLogLik = logLik;
            let vNorm2 = 0;
            for (let i = 0; i < n; i++) vNorm2 += v[i] * v[i];
            const obj = -0.5 * vNorm2 + logLik;

            // gV = -v + LK^T * gF
            for (let i = 0; i < n; i++) {
                let s = 0;
                for (let j = i; j < n; j++) s += LK[j * n + i] * gF[j];
                gV[i] = -v[i] + s;
            }

            let gNorm = 0;
            for (let i = 0; i < n; i++) gNorm += gV[i] * gV[i];
            if (gNorm < 1e-8) {
                // Keep fresh LH if already built at this f; otherwise build once below
                break;
            }

            buildHessian();
            const { L: LH } = choleskyDecompose(Hv, n, 1e-7);
            lastLH = LH;
            hessianFresh = true;
            solveLower(LH, n, gV, tmpN);
            solveUpperFromLowerT(LH, n, tmpN, stepV);

            // Backtracking line search
            let alphaStep = 1.0;
            let accepted = false;
            for (let ls = 0; ls < 6; ls++) {
                for (let i = 0; i < n; i++) vCand[i] = v[i] + alphaStep * stepV[i];
                for (let i = 0; i < n; i++) {
                    let s = m0[i];
                    const row = i * n;
                    for (let j = 0; j <= i; j++) s += LK[row + j] * vCand[j];
                    fCand[i] = s;
                }
                const candLik = evalLikelihood(fCand);
                let cNorm2 = 0;
                for (let i = 0; i < n; i++) cNorm2 += vCand[i] * vCand[i];
                if (-0.5 * cNorm2 + candLik >= obj - 1e-7) {
                    v.set(vCand);
                    f.set(fCand);
                    lastLogLik = candLik;
                    hessianFresh = false;
                    accepted = true;
                    break;
                }
                alphaStep *= 0.5;
            }
            if (!accepted) break;
        }

        // Final evaluation & posterior covariance M_red = LK^{-T} (I - Hv^{-1}) LK^{-1}
        let finalLogLik = lastLogLik;
        let LH = lastLH;
        if (!hessianFresh || !LH) {
            finalLogLik = evalLikelihood(f);
            buildHessian();
            LH = choleskyDecompose(Hv, n, 1e-7).L;
        }
        const { Ainv: HvInv } = invertFromCholesky(LH, n);
        const LKinv = invertLowerTriangular(LK, n);

        // alpha = LK^{-T} * v
        const alpha = solveUpperFromLowerT(LK, n, v);

        // M_red = LK^{-T} * (I - HvInv) * LK^{-1}
        // First B = (I - HvInv) * LK^{-1} (n x n)
        const B = new Float64Array(n * n);
        for (let i = 0; i < n; i++) {
            const rowI = i * n;
            for (let j = 0; j < n; j++) {
                let s = 0;
                for (let k = j; k < n; k++) {
                    const iMinusH = (i === k ? 1.0 : 0.0) - HvInv[rowI + k];
                    s += iMinusH * LKinv[k * n + j];
                }
                B[rowI + j] = s;
            }
        }
        const Mred = new Float64Array(n * n);
        for (let i = 0; i < n; i++) {
            for (let j = i; j < n; j++) {
                let s = 0;
                for (let k = i; k < n; k++) {
                    s += LKinv[k * n + i] * B[k * n + j];
                }
                Mred[i * n + j] = s;
                Mred[j * n + i] = s;
            }
        }

        // Laplace log marginal likelihood: -0.5*||v||^2 + logLik - sum(log(diag(LH)))
        let vNorm2 = 0;
        let logDetH = 0;
        for (let i = 0; i < n; i++) {
            vNorm2 += v[i] * v[i];
            logDetH += Math.log(Math.max(1e-12, LH[i * n + i]));
        }
        const lml = -0.5 * vNorm2 + finalLogLik - logDetH;

        return { alpha, Mred, lml };
    }

    /**
     * Optimizes ARD lengthscales using exact Laplace marginal-likelihood gradients + Hvarfner prior.
     */
    _optimizeARD({ X, Phi, n, obsTrials, pairIdx }, mode, initialLogLs, signalVar, steps = 10) {
        const D = this.D;
        const KD = this.KD;
        const logLs = new Float64Array(initialLogLs);
        const adamM = new Float64Array(D);
        const adamV = new Float64Array(D);
        const grad = new Float64Array(D);
        const minLogL = MIN_ARD_LOG_L;
        const maxLogL = MAX_ARD_LOG_L;
        const priorVar = this.priorLogStd * this.priorLogStd;

        let bestLml = -Infinity;
        let bestLogLs = new Float64Array(logLs);
        let bestRes = null;
        const invL2Phi = new Float64Array(KD);

        for (let st = 1; st <= steps; st++) {
            const res = this._solveWhitenedLaplace({ X, Phi, n, obsTrials, pairIdx, mode, logLs, signalVar });
            let priorLogP = 0;
            for (let d = 0; d < D; d++) {
                const diff = logLs[d] - this.priorLogMean;
                priorLogP -= 0.5 * (diff * diff) / priorVar;
            }
            const totalObj = res.lml + priorLogP;
            if (totalObj > bestLml) {
                bestLml = totalObj;
                bestLogLs = new Float64Array(logLs);
                bestRes = res;
            }
            if (st === steps) break;

            // Exact gradient wrt logLs[d]: 0.5 * sum_{i,j} (alpha_i alpha_j - Mred_{ij}) * dK_{ij}/d(logL_d) - (logL_d - priorMean)/priorVar
            grad.fill(0);
            const { alpha, Mred } = res;
            this._expandInvL2(logLs, invL2Phi);
            for (let i = 0; i < n; i++) {
                const offI = i * KD;
                const aI = alpha[i];
                for (let j = i + 1; j < n; j++) {
                    const offJ = j * KD;
                    let r2 = 0;
                    for (let d = 0; d < KD; d++) {
                        const df = Phi[offI + d] - Phi[offJ + d];
                        r2 += df * df * invL2Phi[d];
                    }
                    const u = SQRT5 * Math.sqrt(r2);
                    const factor = (5 / 3) * signalVar * (1 + u) * Math.exp(-u);
                    const coeff = aI * alpha[j] - Mred[i * n + j]; // symmetric factor 2x for (i,j) & (j,i) -> cancels 0.5!
                    const w = coeff * factor;
                    for (let d = 0; d < D; d++) {
                        const df = Phi[offI + d] - Phi[offJ + d];
                        grad[d] += w * df * df * invL2Phi[d];
                    }
                    if (this.useFeatureWarp && KD === WARPED_FEATURE_DIM) {
                        const df25 = Phi[offI + 25] - Phi[offJ + 25];
                        const df26 = Phi[offI + 26] - Phi[offJ + 26];
                        grad[5] += w * (df25 * df25 + df26 * df26) * invL2Phi[25];
                        const df27 = Phi[offI + 27] - Phi[offJ + 27];
                        const df28 = Phi[offI + 28] - Phi[offJ + 28];
                        grad[21] += w * (df27 * df27 + df28 * df28) * invL2Phi[27];
                    }
                }
            }
            for (let d = 0; d < D; d++) {
                grad[d] -= (logLs[d] - this.priorLogMean) / priorVar;
                const g = Math.max(-5, Math.min(5, grad[d]));
                adamM[d] = 0.85 * adamM[d] + 0.15 * g;
                adamV[d] = 0.99 * adamV[d] + 0.01 * g * g;
                const mHat = adamM[d] / (1 - Math.pow(0.85, st));
                const vHat = adamV[d] / (1 - Math.pow(0.99, st));
                logLs[d] = Math.max(minLogL, Math.min(maxLogL, logLs[d] + 0.14 * mHat / (Math.sqrt(vHat) + 0.05)));
            }
        }

        return { logLs: bestLogLs, res: bestRes };
    }

    /**
     * Fits both the Reward/Preference GP and Aversion GP on trials + pairwise duels.
     */
    fit(trials = [], pairs = [], options = {}) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const prep = this._prepareTrainingSet(trials, pairs);
        if (prep.n === 0) {
            this.N = 0;
            this.fitted = false;
            this.dimStd.fill(0);
            return this.lastFitStats;
        }

        this._ensureScratchCapacity(prep.n);
        const D = this.D;
        for (let d = 0; d < D; d++) {
            let mean = 0;
            for (let i = 0; i < prep.n; i++) mean += prep.X[i * D + d];
            mean /= prep.n;
            let v = 0;
            for (let i = 0; i < prep.n; i++) {
                const df = prep.X[i * D + d] - mean;
                v += df * df;
            }
            this.dimStd[d] = Math.sqrt(v / prep.n);
        }

        const optimizeHyperparams = options.optimizeHyperparams !== false && prep.n >= 4;
        let muRes;
        let avRes;

        if (optimizeHyperparams) {
            const steps = Math.max(4, Math.min(24, Number(options.ardSteps ?? 12)));
            const initMu = new Float64Array(D);
            const initAv = new Float64Array(D);
            for (let d = 0; d < D; d++) {
                initMu[d] = options.resetLengthscales
                    ? this.priorLogMean
                    : (0.75 * this.logLengthscalesMu[d] + 0.25 * this.priorLogMean);
                initAv[d] = options.resetLengthscales
                    ? this.priorLogMean
                    : (0.75 * this.logLengthscalesAv[d] + 0.25 * this.priorLogMean);
            }
            const optMu = this._optimizeARD(prep, 'mu', initMu, this.signalVarMu, steps);
            this.logLengthscalesMu.set(optMu.logLs);
            muRes = optMu.res;

            const optAv = this._optimizeARD(prep, 'av', initAv, this.signalVarAv, Math.max(4, Math.floor(steps * 0.7)));
            this.logLengthscalesAv.set(optAv.logLs);
            avRes = optAv.res;
        } else {
            muRes = this._solveWhitenedLaplace({ ...prep, mode: 'mu', logLs: this.logLengthscalesMu, signalVar: this.signalVarMu });
            avRes = this._solveWhitenedLaplace({ ...prep, mode: 'av', logLs: this.logLengthscalesAv, signalVar: this.signalVarAv });
        }

        this.N = prep.n;
        this.trainX = prep.X;
        this.trainPhi = prep.Phi;
        this.alphaMu = muRes.alpha;
        this.mRedMu = muRes.Mred;
        this.alphaAv = avRes.alpha;
        this.mRedAv = avRes.Mred;
        this.fitted = true;
        this._refreshInvL2();

        const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const censoredCount = prep.obsTrials.reduce((acc, o) => acc + (isRightCensoredTrial(o.t) ? 1 : 0), 0);
        this.lastFitStats = {
            pointCount: this.N,
            pairCount: prep.pairIdx.length,
            censoredCount,
            durationMs: Math.round((t1 - t0) * 100) / 100,
            ardOptimized: optimizeHyperparams,
            topDims: this.getArdRelevance().slice(0, 6)
        };
        return this.lastFitStats;
    }

    /**
     * Returns dimensions ranked by data-supported ARD precision: support * (1 / l^2).
     */
    getArdRelevance() {
        const out = [];
        let maxScore = 0;
        let maxSens = 1e-9;
        for (let d = 0; d < this.D; d++) {
            const l = Math.exp(this.logLengthscalesMu[d]);
            const sens = 1 / l;
            const precision = sens * sens;
            const spread = this.dimStd ? this.dimStd[d] : 0;
            const support = (this.fitted && this.N >= 2 && this.dimStd) ? Math.min(1.0, spread / 0.08) : 1.0;
            const score = support * precision;
            if (score > maxScore) maxScore = score;
            if (sens > maxSens) maxSens = sens;
            out.push({
                idx: d,
                lengthscale: Math.round(l * 1000) / 1000,
                sensitivity: sens,
                spread: Math.round(spread * 1000) / 1000,
                _score: score
            });
        }
        const useRawSens = maxScore <= 1e-12;
        const denom = useRawSens ? maxSens : maxScore;
        for (const item of out) {
            const raw = useRawSens ? item.sensitivity : item._score;
            item.norm = Math.round((raw / denom) * 1000) / 1000;
            item.sensitivity = Math.round(item.sensitivity * 1000) / 1000;
            delete item._score;
        }
        out.sort((a, b) => (b.norm - a.norm) || (b.sensitivity - a.sensitivity));
        return out;
    }

    /**
     * Predicts posterior mean, std, and MacKay-calibrated aversion probabilities at coordinate x.
     */
    predict(x) {
        const u = this._sanitize(x);
        if (!this.fitted || this.N === 0) {
            const muMean = this.priorMean(u);
            const muStd = Math.sqrt(this.signalVarMu);
            const avMean = this.priorAversionLogit(u);
            const avStd = Math.sqrt(this.signalVarAv);
            const denom = Math.sqrt(1 + (Math.PI / 8) * this.signalVarAv);
            return {
                muMean,
                muStd,
                avMean,
                avStd,
                pBadMean: sigmoid(avMean / denom),
                pBadUcb: sigmoid(avMean + AVERSION_UCB_Z * avStd)
            };
        }

        const n = this.N;
        const KD = this.KD;
        const Phi = this.trainPhi;
        const phiU = this.useFeatureWarp ? warpCoordinateForKernel(u, this._phiU) : u;
        const kMu = this._kVecMu;
        const kAv = this._kVecAv;
        const invL2Mu = this._invL2MuPhi;
        const invL2Av = this._invL2AvPhi;

        let muMean = this.priorMean(u);
        let avMean = this.priorAversionLogit(u);

        for (let i = 0; i < n; i++) {
            const off = i * KD;
            let r2M = 0;
            let r2A = 0;
            for (let d = 0; d < KD; d++) {
                const df = phiU[d] - Phi[off + d];
                const df2 = df * df;
                r2M += df2 * invL2Mu[d];
                r2A += df2 * invL2Av[d];
            }
            const uM = SQRT5 * Math.sqrt(r2M);
            const km = this.signalVarMu * (1 + uM + (5 / 3) * r2M) * Math.exp(-uM);
            kMu[i] = km;
            muMean += km * this.alphaMu[i];

            const uA = SQRT5 * Math.sqrt(r2A);
            const ka = this.signalVarAv * (1 + uA + (5 / 3) * r2A) * Math.exp(-uA);
            kAv[i] = ka;
            avMean += ka * this.alphaAv[i];
        }

        let redMu = 0;
        let redAv = 0;
        for (let i = 0; i < n; i++) {
            const row = i * n;
            let sM = 0;
            let sA = 0;
            for (let j = 0; j < n; j++) {
                sM += this.mRedMu[row + j] * kMu[j];
                sA += this.mRedAv[row + j] * kAv[j];
            }
            redMu += kMu[i] * sM;
            redAv += kAv[i] * sA;
        }

        const muVar = Math.max(1e-6, this.signalVarMu - redMu);
        const avVar = Math.max(1e-6, this.signalVarAv - redAv);
        const muStd = Math.sqrt(muVar);
        const avStd = Math.sqrt(avVar);
        const denom = Math.sqrt(1 + (Math.PI / 8) * avVar);

        return {
            muMean,
            muStd,
            avMean,
            avStd,
            pBadMean: sigmoid(avMean / denom),
            pBadUcb: sigmoid(avMean + AVERSION_UCB_Z * avStd)
        };
    }

    /**
     * Evaluates conservative iS objective J(x) and exact analytical gradient dJ/dx:
     *   J(x) = mu(x) - betaCons * std(x) - safeLambda * max(0, pBadUcb(x) - safeThreshold)^2
     */
    objectiveAndGrad(x, options = {}) {
        const u = this._sanitize(x);
        const betaCons = Number(options.betaUncertainty ?? 0.35);
        const safeThreshold = Number(options.safeThreshold ?? 0.20);
        const safeLambda = Number(options.safeLambda ?? 4.5);

        const gradX = this._gradX;
        const gradMu = this._gradMu;
        const gradVarMu = this._gradVarMu;
        const gradAv = this._gradAv;
        const gradVarAv = this._gradVarAv;
        const gradPBad = this._gradPBad;

        this._priorMeanAndAversionGrads(u, gradMu, gradAv);
        gradVarMu.fill(0);
        gradVarAv.fill(0);

        if (!this.fitted || this.N === 0) {
            const pred = this.predict(u);
            const excess = Math.max(0, pred.pBadUcb - safeThreshold);
            const J = pred.muMean - betaCons * pred.muStd - safeLambda * excess * excess;
            const dPenDp = excess > 0 ? (-2 * safeLambda * excess) : 0;
            const pDeriv = pred.pBadUcb * (1 - pred.pBadUcb);
            for (let d = 0; d < this.D; d++) {
                gradPBad[d] = pDeriv * gradAv[d];
                gradX[d] = gradMu[d] + dPenDp * gradPBad[d];
            }
            return {
                J,
                muMean: pred.muMean,
                muStd: pred.muStd,
                pBadMean: pred.pBadMean,
                pBadUcb: pred.pBadUcb,
                gradX,
                gradMu,
                gradVarMu,
                gradPBad
            };
        }

        const n = this.N;
        const D = this.D;
        const KD = this.KD;
        const Phi = this.trainPhi;
        const phiU = this.useFeatureWarp ? warpCoordinateForKernel(u, this._phiU) : u;
        const kMu = this._kVecMu;
        const kAv = this._kVecAv;
        const cMu = this._cMuBuf;
        const cAv = this._cAvBuf;
        const mKMu = this._mKVecMu;
        const mKAv = this._mKVecAv;
        const invL2Mu = this._invL2MuPhi;
        const invL2Av = this._invL2AvPhi;

        let muMean = this.priorMean(u);
        let avMean = this.priorAversionLogit(u);

        for (let i = 0; i < n; i++) {
            const off = i * KD;
            let r2M = 0;
            let r2A = 0;
            for (let d = 0; d < KD; d++) {
                const df = phiU[d] - Phi[off + d];
                const df2 = df * df;
                r2M += df2 * invL2Mu[d];
                r2A += df2 * invL2Av[d];
            }
            const uM = SQRT5 * Math.sqrt(r2M);
            const expM = Math.exp(-uM);
            const km = this.signalVarMu * (1 + uM + (5 / 3) * r2M) * expM;
            kMu[i] = km;
            cMu[i] = -(5 / 3) * this.signalVarMu * (1 + uM) * expM;
            muMean += km * this.alphaMu[i];

            const uA = SQRT5 * Math.sqrt(r2A);
            const expA = Math.exp(-uA);
            const ka = this.signalVarAv * (1 + uA + (5 / 3) * r2A) * expA;
            kAv[i] = ka;
            cAv[i] = -(5 / 3) * this.signalVarAv * (1 + uA) * expA;
            avMean += ka * this.alphaAv[i];
        }

        let redMu = 0;
        let redAv = 0;
        for (let i = 0; i < n; i++) {
            const row = i * n;
            let sM = 0;
            let sA = 0;
            for (let j = 0; j < n; j++) {
                sM += this.mRedMu[row + j] * kMu[j];
                sA += this.mRedAv[row + j] * kAv[j];
            }
            mKMu[i] = sM;
            mKAv[i] = sA;
            redMu += kMu[i] * sM;
            redAv += kAv[i] * sA;
        }

        const muVar = Math.max(1e-6, this.signalVarMu - redMu);
        const avVar = Math.max(1e-6, this.signalVarAv - redAv);
        const muStd = Math.sqrt(muVar);
        const avStd = Math.sqrt(avVar);
        const denom = Math.sqrt(1 + (Math.PI / 8) * avVar);
        const pBadMean = sigmoid(avMean / denom);
        const avUcbLogit = avMean + AVERSION_UCB_Z * avStd;
        const pBadUcb = sigmoid(avUcbLogit);

        // Analytical spatial derivatives in warped feature space, pulled back via J_Phi(u)^T
        const gPhiMu = this._gPhiMu;
        const gPhiVarMu = this._gPhiVarMu;
        const gPhiAv = this._gPhiAv;
        const gPhiVarAv = this._gPhiVarAv;
        gPhiMu.fill(0);
        gPhiVarMu.fill(0);
        gPhiAv.fill(0);
        gPhiVarAv.fill(0);

        for (let i = 0; i < n; i++) {
            const off = i * KD;
            const wMu = cMu[i] * this.alphaMu[i];
            const wVarMu = -2 * cMu[i] * mKMu[i];
            const wAv = cAv[i] * this.alphaAv[i];
            const wVarAv = -2 * cAv[i] * mKAv[i];

            for (let d = 0; d < KD; d++) {
                const df = phiU[d] - Phi[off + d];
                const gM = df * invL2Mu[d];
                gPhiMu[d] += wMu * gM;
                gPhiVarMu[d] += wVarMu * gM;

                const gA = df * invL2Av[d];
                gPhiAv[d] += wAv * gA;
                gPhiVarAv[d] += wVarAv * gA;
            }
        }
        if (this.useFeatureWarp) {
            applyWarpJacobianT(u, gPhiMu, gradMu, true);
            applyWarpJacobianT(u, gPhiVarMu, gradVarMu, false);
            applyWarpJacobianT(u, gPhiAv, gradAv, true);
            applyWarpJacobianT(u, gPhiVarAv, gradVarAv, false);
        } else {
            for (let d = 0; d < D; d++) {
                gradMu[d] += gPhiMu[d];
                gradVarMu[d] = gPhiVarMu[d];
                gradAv[d] += gPhiAv[d];
                gradVarAv[d] = gPhiVarAv[d];
            }
        }

        const excess = Math.max(0, pBadUcb - safeThreshold);
        const J = muMean - betaCons * muStd - safeLambda * excess * excess;
        const dPenDp = excess > 0 ? (-2 * safeLambda * excess) : 0;
        const pDeriv = pBadUcb * (1 - pBadUcb);
        const inv2MuStd = 1 / (2 * muStd);
        const inv2AvStd = 1 / (2 * avStd);

        for (let d = 0; d < D; d++) {
            const dAvUcb = gradAv[d] + AVERSION_UCB_Z * inv2AvStd * gradVarAv[d];
            gradPBad[d] = pDeriv * dAvUcb;
            gradX[d] = gradMu[d] - betaCons * inv2MuStd * gradVarMu[d] + dPenDp * gradPBad[d];
        }

        return {
            J,
            muMean,
            muStd,
            pBadMean,
            pBadUcb,
            gradX,
            gradMu,
            gradVarMu,
            gradPBad
        };
    }

    /**
     * Packs GP posterior + low-rank variance factors (pivoted Cholesky of Mred) for WebGPU.
     */
    packForWebGPU(maxRank = 64) {
        if (!this.fitted || this.N === 0) return null;
        const n = this.N;
        const D = this.D;
        const KD = this.KD;
        const cholMu = pivotedCholesky(this.mRedMu, n, maxRank);
        const cholAv = pivotedCholesky(this.mRedAv, n, maxRank);

        const invL2Mu = new Float32Array(KD);
        const invL2Av = new Float32Array(KD);
        for (let d = 0; d < KD; d++) {
            invL2Mu[d] = this._invL2MuPhi[d];
            invL2Av[d] = this._invL2AvPhi[d];
        }

        const nnActive = Boolean(this.priorEnsemble && this.priorEnsemble.trained && this.nnPriorBlend > 0);
        return {
            N: n,
            D,
            KD,
            rankMu: cholMu.rank,
            rankAv: cholAv.rank,
            signalVarMu: this.signalVarMu,
            signalVarAv: this.signalVarAv,
            trainX: new Float32Array(this.trainX),
            trainPhi: new Float32Array(this.trainPhi),
            alphaMu: new Float32Array(this.alphaMu),
            rMu: cholMu.R,
            alphaAv: new Float32Array(this.alphaAv),
            rAv: cholAv.R,
            invL2Mu,
            invL2Av,
            nnBlend: nnActive ? this.nnPriorBlend : 0.0,
            nnM: nnActive ? this.priorEnsemble.M : 0,
            nnH: nnActive ? this.priorEnsemble.H : 0,
            nnWeights: nnActive ? this.priorEnsemble.packWeightsFlat() : null
        };
    }

    /**
     * Compact JSON for disk persistence (omits N x N mRed matrices; refits in < 5ms on load).
     */
    toCompactJSON() {
        return {
            version: 3,
            compact: true,
            D: this.D,
            signalVarMu: this.signalVarMu,
            noiseStdMu: this.noiseStdMu,
            signalVarAv: this.signalVarAv,
            nnPriorBlend: this.nnPriorBlend,
            logLengthscalesMu: Array.from(this.logLengthscalesMu),
            logLengthscalesAv: Array.from(this.logLengthscalesAv),
            dimStd: Array.from(this.dimStd),
            labPrior: this.labPrior,
            lastFitStats: this.lastFitStats
        };
    }

    /**
     * Packs GP posterior into Transferable Float64Array copies for zero-clone Worker RPC.
     */
    packTransferState() {
        return {
            D: this.D,
            KD: this.KD,
            N: this.N,
            fitted: this.fitted,
            signalVarMu: this.signalVarMu,
            noiseStdMu: this.noiseStdMu,
            signalVarAv: this.signalVarAv,
            nnPriorBlend: this.nnPriorBlend,
            logLengthscalesMu: new Float64Array(this.logLengthscalesMu),
            logLengthscalesAv: new Float64Array(this.logLengthscalesAv),
            dimStd: new Float64Array(this.dimStd),
            labPrior: this.labPrior,
            trainX: new Float64Array(this.trainX),
            trainPhi: new Float64Array(this.trainPhi),
            alphaMu: new Float64Array(this.alphaMu),
            mRedMu: new Float64Array(this.mRedMu),
            alphaAv: new Float64Array(this.alphaAv),
            mRedAv: new Float64Array(this.mRedAv),
            lastFitStats: this.lastFitStats
        };
    }

    loadTransferState(state) {
        if (!state || typeof state !== 'object') return false;
        if (state.logLengthscalesMu?.length === this.D) this.logLengthscalesMu.set(state.logLengthscalesMu);
        if (state.logLengthscalesAv?.length === this.D) this.logLengthscalesAv.set(state.logLengthscalesAv);
        if (state.dimStd?.length === this.D) this.dimStd.set(state.dimStd);
        else this.dimStd.fill(0);
        if (Number.isFinite(state.signalVarMu)) this.signalVarMu = state.signalVarMu;
        if (Number.isFinite(state.noiseStdMu)) this.noiseStdMu = state.noiseStdMu;
        if (Number.isFinite(state.signalVarAv)) this.signalVarAv = state.signalVarAv;
        if (Number.isFinite(state.nnPriorBlend)) this.nnPriorBlend = Math.max(0, Math.min(0.75, state.nnPriorBlend));
        if (state.labPrior !== undefined) this.labPrior = state.labPrior;
        const n = Number(state.N) || 0;
        if (state.fitted && n > 0 && state.trainX?.length === n * this.D) {
            this._ensureScratchCapacity(n);
            this.N = n;
            this.trainX = state.trainX instanceof Float64Array ? state.trainX : Float64Array.from(state.trainX);
            if (state.trainPhi?.length === n * this.KD) {
                this.trainPhi = state.trainPhi instanceof Float64Array ? state.trainPhi : Float64Array.from(state.trainPhi);
            } else {
                this.trainPhi = this._rebuildTrainPhiFromX(this.trainX, n);
            }
            this.alphaMu = state.alphaMu instanceof Float64Array ? state.alphaMu : Float64Array.from(state.alphaMu);
            this.mRedMu = state.mRedMu instanceof Float64Array ? state.mRedMu : Float64Array.from(state.mRedMu);
            this.alphaAv = state.alphaAv instanceof Float64Array ? state.alphaAv : Float64Array.from(state.alphaAv);
            this.mRedAv = state.mRedAv instanceof Float64Array ? state.mRedAv : Float64Array.from(state.mRedAv);
            this.fitted = (this.alphaMu.length === n && this.mRedMu.length === n * n && this.alphaAv.length === n && this.mRedAv.length === n * n);
        } else {
            this.N = 0;
            this.fitted = false;
        }
        if (state.lastFitStats) this.lastFitStats = { ...state.lastFitStats };
        this._refreshInvL2();
        return true;
    }

    _rebuildTrainPhiFromX(trainX, n) {
        if (!this.useFeatureWarp) return new Float64Array(trainX);
        const Phi = new Float64Array(n * this.KD);
        const phiBuf = new Float64Array(this.KD);
        for (let i = 0; i < n; i++) {
            warpCoordinateForKernel(trainX.subarray(i * this.D, (i + 1) * this.D), phiBuf);
            Phi.set(phiBuf, i * this.KD);
        }
        return Phi;
    }

    toJSON() {
        return {
            version: 3,
            D: this.D,
            N: this.N,
            fitted: this.fitted,
            signalVarMu: this.signalVarMu,
            noiseStdMu: this.noiseStdMu,
            signalVarAv: this.signalVarAv,
            nnPriorBlend: this.nnPriorBlend,
            logLengthscalesMu: Array.from(this.logLengthscalesMu),
            logLengthscalesAv: Array.from(this.logLengthscalesAv),
            dimStd: Array.from(this.dimStd),
            labPrior: this.labPrior,
            trainX: Array.from(this.trainX),
            alphaMu: Array.from(this.alphaMu),
            mRedMu: Array.from(this.mRedMu),
            alphaAv: Array.from(this.alphaAv),
            mRedAv: Array.from(this.mRedAv),
            lastFitStats: this.lastFitStats
        };
    }

    static fromJSON(data) {
        if (!data || typeof data !== 'object') return null;
        const dataVersion = Number(data.version) || 1;
        const migratedSignalVarAv = (dataVersion < 3 && Number(data.signalVarAv) > 1.0)
            ? DEFAULT_SIGNAL_VAR_AV
            : data.signalVarAv;
        const gp = new FocStimGaussianProcess({
            inputDim: data.D || SENSATION_SPACE_DIM,
            signalVarMu: data.signalVarMu,
            noiseStdMu: data.noiseStdMu,
            signalVarAv: migratedSignalVarAv,
            labPrior: data.labPrior || null
        });
        if (Number.isFinite(data.nnPriorBlend)) {
            gp.nnPriorBlend = Math.max(0, Math.min(0.75, Number(data.nnPriorBlend)));
        }
        if (Array.isArray(data.logLengthscalesMu) && data.logLengthscalesMu.length === gp.D) {
            for (let d = 0; d < gp.D; d++) {
                const v = Number(data.logLengthscalesMu[d]);
                gp.logLengthscalesMu[d] = Number.isFinite(v)
                    ? Math.max(MIN_ARD_LOG_L, Math.min(MAX_ARD_LOG_L, v))
                    : gp.priorLogMean;
            }
        }
        if (Array.isArray(data.logLengthscalesAv) && data.logLengthscalesAv.length === gp.D) {
            for (let d = 0; d < gp.D; d++) {
                const v = Number(data.logLengthscalesAv[d]);
                gp.logLengthscalesAv[d] = Number.isFinite(v)
                    ? Math.max(MIN_ARD_LOG_L, Math.min(MAX_ARD_LOG_L, v))
                    : gp.priorLogMean;
            }
        }
        if (Array.isArray(data.dimStd) && data.dimStd.length === gp.D) {
            for (let d = 0; d < gp.D; d++) {
                const v = Number(data.dimStd[d]);
                gp.dimStd[d] = Number.isFinite(v) && v >= 0 ? v : 0;
            }
        }
        const n = Number(data.N) || 0;
        if (data.fitted && n > 0 && Array.isArray(data.trainX) && data.trainX.length === n * gp.D) {
            gp._ensureScratchCapacity(n);
            gp.N = n;
            gp.trainX = Float64Array.from(data.trainX);
            gp.trainPhi = gp._rebuildTrainPhiFromX(gp.trainX, n);
            if (Array.isArray(data.alphaMu) && data.alphaMu.length === n) gp.alphaMu = Float64Array.from(data.alphaMu);
            if (Array.isArray(data.mRedMu) && data.mRedMu.length === n * n) gp.mRedMu = Float64Array.from(data.mRedMu);
            if (Array.isArray(data.alphaAv) && data.alphaAv.length === n) gp.alphaAv = Float64Array.from(data.alphaAv);
            if (Array.isArray(data.mRedAv) && data.mRedAv.length === n * n) gp.mRedAv = Float64Array.from(data.mRedAv);
            gp.fitted = (gp.alphaMu.length === n && gp.mRedMu.length === n * n && gp.alphaAv.length === n && gp.mRedAv.length === n * n);
        }
        if (data.lastFitStats) gp.lastFitStats = { ...data.lastFitStats };
        gp._refreshInvL2();
        return gp;
    }
}
