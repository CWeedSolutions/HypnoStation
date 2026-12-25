/**
 * FocStimWebGPUCompute.js
 * Tier 3 Pure-JS + WGSL WebGPU Compute Accelerator for AMD RX 7900 XTX (with automatic CPU fallback).
 *
 * Strictly uses <= 4 storage buffers per shader stage (universal WebGPU spec compliance):
 * 1. SCORE_CANDIDATES_WGSL: 65,536-candidate 20D GP batch acquisition (qd_logei / straddle / ucb / thompson)
 * 2. CONTOUR_GRID_WGSL: 128x128 manifold-lifted non-linear iS RGBA contour heatmap
 */

import {
    SENSATION_SPACE_DIM,
    WARPED_FEATURE_DIM,
    clamp01,
    computePerceptualDescriptor
} from './FocStimSensationSpace.js';
import { scoreCandidateAcquisition } from './FocStimQualityDiversity.js';

const WGSL_WARP_AND_NN_HELPERS = /* wgsl */`
fn smoothstep01(x: f32, a: f32, b: f32) -> f32 {
    if (x <= a) { return 0.0; }
    if (x >= b) { return 1.0; }
    let t = (x - a) / (b - a);
    return t * t * (3.0 - 2.0 * t);
}

fn shapeFeat(idx: u32, attr: u32) -> f32 {
    if (attr == 0u) {
        if (idx == 0u) { return 0.0; }
        if (idx == 1u || idx == 3u) { return 0.5; }
        if (idx == 6u) { return 0.15; }
        return 1.0;
    }
    if (attr == 1u) {
        if (idx == 0u) { return 0.0; }
        if (idx == 1u || idx == 2u) { return 0.90; }
        if (idx == 3u || idx == 4u) { return 0.45; }
        if (idx == 5u) { return 0.65; }
        return 0.05;
    }
    if (attr == 2u) {
        return select(0.0, 1.0, idx == 6u);
    }
    return select(1.0, 0.0, idx == 0u);
}

fn evalShapeAttr(uVal: f32, attr: u32) -> f32 {
    let step = 1.0 / 7.0;
    let c0 = 0.5 * step;
    let cLast = 6.5 * step;
    if (uVal <= c0) { return shapeFeat(0u, attr); }
    if (uVal >= cLast) { return shapeFeat(6u, attr); }
    let k = min(5u, u32(max(0.0, floor((uVal - c0) / step))));
    let ck = (f32(k) + 0.5) * step;
    let t = (uVal - ck) / step;
    let s = t * t * (3.0 - 2.0 * t);
    let v0 = shapeFeat(k, attr);
    let v1 = shapeFeat(k + 1u, attr);
    return v0 + (v1 - v0) * s;
}

fn warpToPhi(x: array<f32, 25>) -> array<f32, 29> {
    var phi: array<f32, 29>;
    phi[0] = clamp(x[0], 0.0, 1.0);
    phi[1] = clamp(x[1], 0.0, 1.0);
    phi[2] = clamp(x[2], 0.0, 1.0);
    phi[3] = clamp(x[3], 0.0, 1.0);
    phi[4] = clamp(x[4], 0.0, 1.0);
    phi[6] = clamp(x[6], 0.0, 1.0);
    phi[12] = clamp(x[12], 0.0, 1.0);
    phi[16] = clamp(x[16], 0.0, 1.0);
    phi[17] = clamp(x[17], 0.0, 1.0);
    phi[18] = clamp(x[18], 0.0, 1.0);
    phi[19] = clamp(x[19], 0.0, 1.0);
    phi[20] = clamp(x[20], 0.0, 1.0);
    phi[24] = clamp(x[24], 0.0, 1.0);

    let u5 = clamp(x[5], 0.0, 1.0);
    phi[5] = evalShapeAttr(u5, 0u);
    phi[25] = evalShapeAttr(u5, 1u);
    phi[26] = evalShapeAttr(u5, 2u);
    let gGap = evalShapeAttr(u5, 3u);
    phi[22] = 0.5 + gGap * (clamp(x[22], 0.0, 1.0) - 0.5);

    let g1 = smoothstep01(phi[6], 0.015, 0.08);
    phi[7] = 0.5 + g1 * (clamp(x[7], 0.0, 1.0) - 0.5);
    phi[9] = 0.5 + g1 * (clamp(x[9], 0.0, 1.0) - 0.5);
    phi[10] = 0.5 + g1 * (clamp(x[10], 0.0, 1.0) - 0.5);
    let sLock = smoothstep01(clamp(x[11], 0.0, 1.0), 0.38, 0.62);
    phi[11] = 0.5 + g1 * (sLock - 0.5);
    let u8 = clamp(x[8], 0.0, 1.0);
    let fill8 = 0.15 * u8 + 0.85 * (0.5 * smoothstep01(u8, 0.38, 0.52) + 0.5 * smoothstep01(u8, 0.73, 0.87));
    let psi8 = (1.0 - sLock) * u8 + sLock * fill8;
    phi[8] = 0.5 + g1 * (psi8 - 0.5);
    let u21 = clamp(x[21], 0.0, 1.0);
    phi[21] = 0.5 + g1 * (evalShapeAttr(u21, 0u) - 0.5);
    phi[27] = 0.5 + g1 * (evalShapeAttr(u21, 1u) - 0.5);
    phi[28] = 0.5 + g1 * (evalShapeAttr(u21, 2u) - 0.5);

    let g2 = smoothstep01(phi[12], 0.015, 0.08);
    phi[13] = 0.5 + g2 * (clamp(x[13], 0.0, 1.0) - 0.5);
    phi[14] = 0.5 + g2 * (clamp(x[14], 0.0, 1.0) - 0.5);
    phi[15] = 0.5 + g2 * (clamp(x[15], 0.0, 1.0) - 0.5);

    let gM = smoothstep01(phi[24], 0.01, 0.08);
    phi[23] = 0.5 + gM * (clamp(x[23], 0.0, 1.0) - 0.5);
    return phi;
}

fn applyWgslStingPrior(x: array<f32, 25>, floorA: f32, floorB: f32, floorC: f32) -> vec2<f32> {
    var muPen: f32 = 0.0;
    var avPen: f32 = 0.0;
    let v0Fc = 500.0 * pow(2.8, clamp(x[0], 0.0, 1.0));
    let v0Focus = clamp(x[4], 0.0, 1.0);
    let bridgeB = clamp(x[20], 0.0, 1.0);
    if (floorA > 300.0 && v0Focus > 0.5 && v0Fc < floorA) {
        muPen = muPen - min(0.6, ((floorA - v0Fc) / 250.0) * v0Focus);
        avPen = avPen + min(2.6, ((floorA - v0Fc) / 160.0) * v0Focus);
    }
    if (floorC > 300.0 && v0Focus < 0.5 && v0Fc < floorC) {
        muPen = muPen - min(0.6, ((floorC - v0Fc) / 250.0) * (1.0 - v0Focus));
        avPen = avPen + min(2.6, ((floorC - v0Fc) / 160.0) * (1.0 - v0Focus));
    }
    if (floorB > 300.0 && bridgeB > 0.25 && v0Fc < floorB) {
        let bW = 0.65 * bridgeB;
        muPen = muPen - min(0.45, ((floorB - v0Fc) / 250.0) * bW);
        avPen = avPen + min(2.0, ((floorB - v0Fc) / 170.0) * bW);
    }
    let v1Amp = clamp(x[6], 0.0, 1.0);
    if (v1Amp > 0.10) {
        let v1Gate = min(1.0, (v1Amp - 0.10) / 0.40);
        let v1Fc = 750.0 * pow(2.8, clamp(x[7], 0.0, 1.0));
        let v1Focus = clamp(x[10], 0.0, 1.0);
        if (floorA > 300.0 && v1Focus > 0.5 && v1Fc < floorA) {
            muPen = muPen - v1Gate * min(0.45, ((floorA - v1Fc) / 260.0) * v1Focus);
            avPen = avPen + v1Gate * min(2.0, ((floorA - v1Fc) / 180.0) * v1Focus);
        }
        if (floorC > 300.0 && v1Focus < 0.5 && v1Fc < floorC) {
            muPen = muPen - v1Gate * min(0.45, ((floorC - v1Fc) / 260.0) * (1.0 - v1Focus));
            avPen = avPen + v1Gate * min(2.0, ((floorC - v1Fc) / 180.0) * (1.0 - v1Focus));
        }
        if (floorB > 300.0 && bridgeB > 0.25 && v1Fc < floorB) {
            muPen = muPen - v1Gate * min(0.35, ((floorB - v1Fc) / 260.0) * 0.5 * bridgeB);
            avPen = avPen + v1Gate * min(1.6, ((floorB - v1Fc) / 180.0) * 0.5 * bridgeB);
        }
    }
    return vec2<f32>(muPen, avPen);
}
`;

export const SCORE_CANDIDATES_WGSL = /* wgsl */`
struct Params {
    N: u32,
    D: u32,
    KD: u32,
    rankMu: u32,
    rankAv: u32,
    count: u32,
    strategy: u32, // 0=qd_logei, 1=straddle, 2=ucb, 3=thompson, 4=frontier
    seed: u32,
    hasVisitCounts: u32,
    nnM: u32,
    nnH: u32,
    nnOff: u32,
    signalVarMu: f32,
    signalVarAv: f32,
    fBest: f32,
    beta: f32,
    maxAversion: f32,
    tau: f32,
    floorA: f32,
    floorC: f32,
    nnBlend: f32,
    duelMu: f32,
    duelStd: f32,
    duelWeight: f32,
    floorB: f32,
    pad0: f32,
    pad1: f32,
    pad2: f32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> trainPack: array<f32>; // [trainPhi(N*KD), alphaMu(N), alphaAv(N), invL2Mu(KD), invL2Av(KD), visitCounts(36)]
@group(0) @binding(2) var<storage, read> rPack: array<f32>;     // [rMu(rankMu*N), rAv(rankAv*N), nnWeights(...)]
@group(0) @binding(3) var<storage, read> candidates: array<f32>;
@group(0) @binding(4) var<storage, read_write> scores: array<f32>;

fn sigmoid(z: f32) -> f32 {
    if (z >= 0.0) {
        return 1.0 / (1.0 + exp(-z));
    }
    let ez = exp(z);
    return ez / (1.0 + ez);
}

${WGSL_WARP_AND_NN_HELPERS}

fn evalNnPriorScore(phi: array<f32, 29>, nnOff: u32, nnM: u32, nnH: u32) -> vec2<f32> {
    let fDim = 29u;
    let w1Sz = nnH * fDim;
    let w2Sz = nnH * nnH;
    let w3Sz = 2u * nnH;
    let memStride = w1Sz + nnH + w2Sz + nnH + w3Sz + 2u;
    var muSum: f32 = 0.0;
    var avSum: f32 = 0.0;
    var feat: array<f32, 29>;
    for (var k: u32 = 0u; k < 29u; k = k + 1u) {
        feat[k] = 2.0 * phi[k] - 1.0;
    }
    for (var m: u32 = 0u; m < nnM; m = m + 1u) {
        let base = nnOff + m * memStride;
        let b1Off = base + w1Sz;
        let w2Off = b1Off + nnH;
        let b2Off = w2Off + w2Sz;
        let w3Off = b2Off + nnH;
        let b3Off = w3Off + w3Sz;
        var h1: array<f32, 48>;
        for (var i: u32 = 0u; i < nnH; i = i + 1u) {
            var s: f32 = rPack[b1Off + i];
            let rOff = base + i * fDim;
            for (var j: u32 = 0u; j < fDim; j = j + 1u) {
                s = s + rPack[rOff + j] * feat[j];
            }
            h1[i] = s * sigmoid(s);
        }
        var muM: f32 = rPack[b3Off];
        var avM: f32 = rPack[b3Off + 1u];
        for (var i: u32 = 0u; i < nnH; i = i + 1u) {
            var s: f32 = rPack[b2Off + i];
            let rOff = w2Off + i * nnH;
            for (var j: u32 = 0u; j < nnH; j = j + 1u) {
                s = s + rPack[rOff + j] * h1[j];
            }
            let pre = s + h1[i];
            let h2i = pre * sigmoid(pre);
            muM = muM + rPack[w3Off + i] * h2i;
            avM = avM + rPack[w3Off + nnH + i] * h2i;
        }
        muSum = muSum + muM;
        avSum = avSum + avM;
    }
    let invM = 1.0 / max(1.0, f32(nnM));
    return vec2<f32>(muSum * invM, avSum * invM);
}

fn normCdfApprox(z: f32) -> f32 {
    let sign = select(-1.0, 1.0, z >= 0.0);
    let ax = abs(z) * 0.70710678;
    let t = 1.0 / (1.0 + 0.3275911 * ax);
    let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-ax * ax);
    return 0.5 * (1.0 + sign * y);
}

fn logEiTerm(z: f32) -> f32 {
    let invSqrt2Pi = 0.39894228;
    if (z > 4.0) {
        let pdf = invSqrt2Pi * exp(-0.5 * z * z);
        return log(z + pdf / (z * z));
    }
    if (z >= -5.0) {
        let pdf = invSqrt2Pi * exp(-0.5 * z * z);
        let cdf = normCdfApprox(z);
        return log(max(1e-18, z * cdf + pdf));
    }
    let invZ2 = 1.0 / (z * z);
    let corr = max(0.1, 1.0 - 3.0 * invZ2);
    return -0.5 * z * z - 0.91893853 - 2.0 * log(-z) + log(corr);
}

fn pcgRand(state: u32) -> f32 {
    var s = state * 747796405u + 2891336453u;
    var word = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    word = (word >> 22u) ^ word;
    return f32(word) / 4294967296.0;
}

fn computeCellIdx(x0: f32, x1: f32, x4: f32, x6: f32, x10: f32, x12: f32, x15: f32, x17: f32, x19: f32, x24: f32) -> u32 {
    let v1w = select(0.0, 0.30 * x6, x6 >= 0.015);
    let v2w = select(0.0, 0.20 * x12, x12 >= 0.015);
    let wSum = 1.0 + v1w + v2w;
    let anat = clamp((x4 + v1w * x10 + v2w * x15) / wSum, 0.0, 1.0);
    let rhy = clamp(x1, 0.0, 1.0);
    let fld = clamp(0.40 * x17 + 0.15 * x19 + 0.45 * x24, 0.0, 1.0);
    let aBin = select(select(2u, 1u, anat < 0.65), 0u, anat < 0.35);
    let rBin = select(select(3u, 2u, rhy < 0.78), select(1u, 0u, rhy < 0.28), rhy < 0.54);
    let fBin = select(select(2u, 1u, fld < 0.66), 0u, fld < 0.33);
    return (aBin * 4u + rBin) * 3u + fBin;
}

fn binEntropy(p: f32) -> f32 {
    let pc = clamp(p, 1e-6, 1.0 - 1e-6);
    return -(pc * log(pc) + (1.0 - pc) * log(1.0 - pc));
}

fn computeBaldDuelGain(muC: f32, stdC: f32, muA: f32, stdA: f32) -> f32 {
    let varSum = max(0.0, stdC * stdC + stdA * stdA);
    if (varSum <= 1e-10) { return 0.0; }
    let temp: f32 = 0.65;
    let s = sqrt(varSum) / temp;
    let m = (muC - muA) / temp;
    let d = 1.73205081 * s;
    let pLo = sigmoid(m - d);
    let pMid = sigmoid(m);
    let pHi = sigmoid(m + d);
    let pMarg = (pLo + 4.0 * pMid + pHi) / 6.0;
    let condH = (binEntropy(pLo) + 4.0 * binEntropy(pMid) + binEntropy(pHi)) / 6.0;
    return max(0.0, binEntropy(pMarg) - condH);
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.x;
    if (idx >= params.count) {
        return;
    }

    let D = params.D;
    let KD = params.KD;
    let N = params.N;
    let cOff = idx * D;

    var xLocal: array<f32, 25>;
    for (var d: u32 = 0u; d < D; d = d + 1u) {
        xLocal[d] = candidates[cOff + d];
    }
    let phiLocal = warpToPhi(xLocal);

    let alphaMuOff = N * KD;
    let alphaAvOff = alphaMuOff + N;
    let invL2MuOff = alphaAvOff + N;
    let invL2AvOff = invL2MuOff + KD;
    let visitOff = invL2AvOff + KD;
    let rAvOff = params.rankMu * N;

    var accMu: array<f32, 64>;
    var accAv: array<f32, 64>;
    for (var r: u32 = 0u; r < 64u; r = r + 1u) {
        accMu[r] = 0.0;
        accAv[r] = 0.0;
    }

    let rateDist = xLocal[1] - 0.58;
    var muMean = 0.25 - 0.20 * rateDist * rateDist;
    var avMean = -2.6;
    if (params.nnBlend > 0.0 && params.nnM > 0u && params.nnH > 0u && params.nnH <= 48u) {
        let nn = evalNnPriorScore(phiLocal, params.nnOff, params.nnM, params.nnH);
        let nnMu = 2.2 * tanh(nn.x / 2.2);
        let nnAv = 4.0 * tanh(nn.y / 4.0);
        muMean = (1.0 - params.nnBlend) * muMean + params.nnBlend * nnMu;
        avMean = (1.0 - params.nnBlend) * avMean + params.nnBlend * nnAv;
    }
    let stingPen = applyWgslStingPrior(xLocal, params.floorA, params.floorB, params.floorC);
    muMean = muMean + stingPen.x;
    avMean = avMean + stingPen.y;

    let sqrt5 = 2.23606798;
    for (var i: u32 = 0u; i < N; i = i + 1u) {
        let tOff = i * KD;
        var r2M: f32 = 0.0;
        var r2A: f32 = 0.0;
        for (var d: u32 = 0u; d < KD; d = d + 1u) {
            let df = phiLocal[d] - trainPack[tOff + d];
            let df2 = df * df;
            r2M = r2M + df2 * trainPack[invL2MuOff + d];
            r2A = r2A + df2 * trainPack[invL2AvOff + d];
        }
        let uM = sqrt5 * sqrt(r2M);
        let km = params.signalVarMu * (1.0 + uM + 1.66666667 * r2M) * exp(-uM);
        muMean = muMean + km * trainPack[alphaMuOff + i];

        let uA = sqrt5 * sqrt(r2A);
        let ka = params.signalVarAv * (1.0 + uA + 1.66666667 * r2A) * exp(-uA);
        avMean = avMean + ka * trainPack[alphaAvOff + i];

        for (var r: u32 = 0u; r < params.rankMu; r = r + 1u) {
            accMu[r] = accMu[r] + km * rPack[r * N + i];
        }
        for (var r: u32 = 0u; r < params.rankAv; r = r + 1u) {
            accAv[r] = accAv[r] + ka * rPack[rAvOff + r * N + i];
        }
    }

    var redMu: f32 = 0.0;
    for (var r: u32 = 0u; r < params.rankMu; r = r + 1u) {
        redMu = redMu + accMu[r] * accMu[r];
    }
    var redAv: f32 = 0.0;
    for (var r: u32 = 0u; r < params.rankAv; r = r + 1u) {
        redAv = redAv + accAv[r] * accAv[r];
    }

    let muStd = sqrt(max(1e-6, params.signalVarMu - redMu));
    let avStd = sqrt(max(1e-6, params.signalVarAv - redAv));
    let pBadUcb = sigmoid(avMean + 1.00 * avStd);

    var nicheNovelty: f32 = 0.0;
    var cellVc: f32 = 1.0;
    if (params.hasVisitCounts != 0u) {
        let cellIdx = computeCellIdx(xLocal[0], xLocal[1], xLocal[4], xLocal[6], xLocal[10], xLocal[12], xLocal[15], xLocal[17], xLocal[19], xLocal[24]);
        cellVc = max(0.0, trainPack[visitOff + cellIdx]);
        nicheNovelty = 1.0 / sqrt(1.0 + cellVc);
    }

    var sc: f32 = 0.0;
    if (params.strategy == 1u) {
        let riskPen = select(0.0, 12.0 * (pBadUcb - params.maxAversion), pBadUcb > params.maxAversion);
        sc = 1.96 * muStd - abs(muMean - params.tau) - riskPen + 0.25 * nicheNovelty;
    } else if (params.strategy == 2u) {
        let riskPen = select(1.5 * pBadUcb, 1.5 * params.maxAversion + 8.0 * (pBadUcb - params.maxAversion), pBadUcb > params.maxAversion);
        sc = muMean + params.beta * muStd - riskPen;
    } else if (params.strategy == 3u) {
        let u1 = max(1e-6, pcgRand(idx ^ params.seed));
        let u2 = pcgRand((idx * 1664525u + 1013904223u) ^ params.seed);
        let zNorm = sqrt(-2.0 * log(u1)) * cos(6.2831853 * u2);
        let riskPen = select(1.5 * pBadUcb, 1.5 * params.maxAversion + 8.0 * (pBadUcb - params.maxAversion), pBadUcb > params.maxAversion);
        sc = muMean + params.beta * muStd * zNorm - riskPen;
    } else if (params.strategy == 4u) {
        let emptyBonus = select(0.0, 0.65, params.hasVisitCounts != 0u && cellVc < 0.5);
        let safePen = select(1.2 * pBadUcb, 1.2 * params.maxAversion + 18.0 * (pBadUcb - params.maxAversion), pBadUcb > params.maxAversion);
        let muTie = 0.15 * clamp(muMean, -0.5, 0.8);
        sc = 2.2 * muStd + 1.35 * nicheNovelty + emptyBonus + muTie - safePen;
    } else {
        let z = (muMean - params.fBest) / max(1e-4, muStd);
        let lei = logEiTerm(z) + log(max(1e-4, muStd));
        let safeMargin = select(
            -6.0 - 15.0 * (pBadUcb - params.maxAversion),
            log(max(1e-3, 1.0 - 0.7 * (pBadUcb / params.maxAversion))),
            pBadUcb <= params.maxAversion
        );
        var duelGain: f32 = 0.0;
        if (params.duelWeight > 0.0 && pBadUcb <= params.maxAversion) {
            duelGain = params.duelWeight * computeBaldDuelGain(muMean, muStd, params.duelMu, params.duelStd);
        }
        sc = lei + safeMargin + 0.35 * nicheNovelty + duelGain;
    }

    scores[idx] = sc;
}
`;

export const CONTOUR_GRID_WGSL = /* wgsl */`
struct GridParams {
    N: u32,
    D: u32,
    KD: u32,
    rankMu: u32,
    rankAv: u32,
    width: u32,
    height: u32,
    anchorCount: u32,
    nnM: u32,
    nnH: u32,
    nnOff: u32,
    pad0: u32,
    signalVarMu: f32,
    signalVarAv: f32,
    minX: f32,
    maxX: f32,
    minY: f32,
    maxY: f32,
    tau: f32,
    maxAversion: f32,
    floorA: f32,
    floorC: f32,
    nnBlend: f32,
    floorB: f32,
};

@group(0) @binding(0) var<uniform> gp: GridParams;
@group(0) @binding(1) var<storage, read> trainPack: array<f32>;       // [trainPhi, alphaMu, alphaAv, invL2Mu, invL2Av]
@group(0) @binding(2) var<storage, read> rPack: array<f32>;           // [rMu, rAv, nnWeights...]
@group(0) @binding(3) var<storage, read> basisAndAnchors: array<f32>; // [mean(D), pc1(D), pc2(D), anchors...]
@group(0) @binding(4) var<storage, read_write> outRgba: array<u32>;

fn sigmoid(z: f32) -> f32 {
    if (z >= 0.0) {
        return 1.0 / (1.0 + exp(-z));
    }
    let ez = exp(z);
    return ez / (1.0 + ez);
}

${WGSL_WARP_AND_NN_HELPERS}

fn evalNnPriorGrid(phi: array<f32, 29>, nnOff: u32, nnM: u32, nnH: u32) -> vec2<f32> {
    let fDim = 29u;
    let w1Sz = nnH * fDim;
    let w2Sz = nnH * nnH;
    let w3Sz = 2u * nnH;
    let memStride = w1Sz + nnH + w2Sz + nnH + w3Sz + 2u;
    var muSum: f32 = 0.0;
    var avSum: f32 = 0.0;
    var feat: array<f32, 29>;
    for (var k: u32 = 0u; k < 29u; k = k + 1u) {
        feat[k] = 2.0 * phi[k] - 1.0;
    }
    for (var m: u32 = 0u; m < nnM; m = m + 1u) {
        let base = nnOff + m * memStride;
        let b1Off = base + w1Sz;
        let w2Off = b1Off + nnH;
        let b2Off = w2Off + w2Sz;
        let w3Off = b2Off + nnH;
        let b3Off = w3Off + w3Sz;
        var h1: array<f32, 48>;
        for (var i: u32 = 0u; i < nnH; i = i + 1u) {
            var s: f32 = rPack[b1Off + i];
            let rOff = base + i * fDim;
            for (var j: u32 = 0u; j < fDim; j = j + 1u) {
                s = s + rPack[rOff + j] * feat[j];
            }
            h1[i] = s * sigmoid(s);
        }
        var muM: f32 = rPack[b3Off];
        var avM: f32 = rPack[b3Off + 1u];
        for (var i: u32 = 0u; i < nnH; i = i + 1u) {
            var s: f32 = rPack[b2Off + i];
            let rOff = w2Off + i * nnH;
            for (var j: u32 = 0u; j < nnH; j = j + 1u) {
                s = s + rPack[rOff + j] * h1[j];
            }
            let pre = s + h1[i];
            let h2i = pre * sigmoid(pre);
            muM = muM + rPack[w3Off + i] * h2i;
            avM = avM + rPack[w3Off + nnH + i] * h2i;
        }
        muSum = muSum + muM;
        avSum = avSum + avM;
    }
    let invM = 1.0 / max(1.0, f32(nnM));
    return vec2<f32>(muSum * invM, avSum * invM);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let gx = gid.x;
    let gy = gid.y;
    if (gx >= gp.width || gy >= gp.height) {
        return;
    }

    let px = gp.minX + (f32(gx) / max(1.0, f32(gp.width - 1u))) * (gp.maxX - gp.minX);
    let py = gp.maxY - (f32(gy) / max(1.0, f32(gp.height - 1u))) * (gp.maxY - gp.minY);
    let D = gp.D;
    let KD = gp.KD;
    let N = gp.N;

    var u: array<f32, 25>;
    for (var d: u32 = 0u; d < D; d = d + 1u) {
        u[d] = clamp(basisAndAnchors[d] + px * basisAndAnchors[D + d] + py * basisAndAnchors[2u * D + d], 0.0, 1.0);
    }

    let anchorBase = 3u * D;
    if (gp.anchorCount > 0u) {
        var wSum: f32 = 0.05;
        var lifted: array<f32, 25>;
        for (var d: u32 = 0u; d < D; d = d + 1u) {
            lifted[d] = 0.05 * u[d];
        }
        let span = max(0.2, max(gp.maxX - gp.minX, gp.maxY - gp.minY));
        let bw = (span * 0.24) * (span * 0.24);
        for (var a: u32 = 0u; a < gp.anchorCount; a = a + 1u) {
            let aOff = anchorBase + a * (2u + D);
            let dx = px - basisAndAnchors[aOff];
            let dy = py - basisAndAnchors[aOff + 1u];
            let w = exp(-(dx * dx + dy * dy) / max(1e-4, bw));
            wSum = wSum + w;
            for (var d: u32 = 0u; d < D; d = d + 1u) {
                lifted[d] = lifted[d] + w * basisAndAnchors[aOff + 2u + d];
            }
        }
        for (var d: u32 = 0u; d < D; d = d + 1u) {
            u[d] = clamp(lifted[d] / wSum, 0.0, 1.0);
        }
    }
    let phi = warpToPhi(u);

    let alphaMuOff = N * KD;
    let alphaAvOff = alphaMuOff + N;
    let invL2MuOff = alphaAvOff + N;
    let invL2AvOff = invL2MuOff + KD;
    let rAvOff = gp.rankMu * N;

    var accMu: array<f32, 64>;
    var accAv: array<f32, 64>;
    for (var r: u32 = 0u; r < 64u; r = r + 1u) {
        accMu[r] = 0.0;
        accAv[r] = 0.0;
    }

    let rateDist = u[1] - 0.58;
    var muMean = 0.25 - 0.20 * rateDist * rateDist;
    var avMean = -2.6;
    if (gp.nnBlend > 0.0 && gp.nnM > 0u && gp.nnH > 0u && gp.nnH <= 48u) {
        let nn = evalNnPriorGrid(phi, gp.nnOff, gp.nnM, gp.nnH);
        let nnMu = 2.2 * tanh(nn.x / 2.2);
        let nnAv = 4.0 * tanh(nn.y / 4.0);
        muMean = (1.0 - gp.nnBlend) * muMean + gp.nnBlend * nnMu;
        avMean = (1.0 - gp.nnBlend) * avMean + gp.nnBlend * nnAv;
    }
    let stingPen = applyWgslStingPrior(u, gp.floorA, gp.floorB, gp.floorC);
    muMean = muMean + stingPen.x;
    avMean = avMean + stingPen.y;

    let sqrt5 = 2.23606798;
    for (var i: u32 = 0u; i < N; i = i + 1u) {
        let tOff = i * KD;
        var r2M: f32 = 0.0;
        var r2A: f32 = 0.0;
        for (var d: u32 = 0u; d < KD; d = d + 1u) {
            let df = phi[d] - trainPack[tOff + d];
            let df2 = df * df;
            r2M = r2M + df2 * trainPack[invL2MuOff + d];
            r2A = r2A + df2 * trainPack[invL2AvOff + d];
        }
        let uM = sqrt5 * sqrt(r2M);
        let km = gp.signalVarMu * (1.0 + uM + 1.66666667 * r2M) * exp(-uM);
        muMean = muMean + km * trainPack[alphaMuOff + i];

        let uA = sqrt5 * sqrt(r2A);
        let ka = gp.signalVarAv * (1.0 + uA + 1.66666667 * r2A) * exp(-uA);
        avMean = avMean + ka * trainPack[alphaAvOff + i];

        for (var r: u32 = 0u; r < gp.rankMu; r = r + 1u) {
            accMu[r] = accMu[r] + km * rPack[r * N + i];
        }
        for (var r: u32 = 0u; r < gp.rankAv; r = r + 1u) {
            accAv[r] = accAv[r] + ka * rPack[rAvOff + r * N + i];
        }
    }

    var redMu: f32 = 0.0;
    for (var r: u32 = 0u; r < gp.rankMu; r = r + 1u) {
        redMu = redMu + accMu[r] * accMu[r];
    }
    var redAv: f32 = 0.0;
    for (var r: u32 = 0u; r < gp.rankAv; r = r + 1u) {
        redAv = redAv + accAv[r] * accAv[r];
    }

    let muStd = sqrt(max(1e-6, gp.signalVarMu - redMu));
    let avStd = sqrt(max(1e-6, gp.signalVarAv - redAv));
    let pBadUcb = sigmoid(avMean + 1.00 * avStd);
    let J = muMean - 0.35 * muStd;

    var rCol: u32 = 9u;
    var gCol: u32 = 15u;
    var bCol: u32 = 29u;
    var aCol: u32 = 0u;

    if (pBadUcb > gp.maxAversion) {
        let ex = clamp((pBadUcb - gp.maxAversion) / 0.35, 0.0, 1.0);
        rCol = 239u;
        gCol = 68u;
        bCol = 68u;
        aCol = u32(round(20.0 + 95.0 * ex));
    } else if (J >= gp.tau - 0.12) {
        let strength = clamp((J - (gp.tau - 0.12)) / 0.85, 0.0, 1.0);
        let isoLine = exp(-pow((J - gp.tau) / 0.045, 2.0));
        rCol = u32(round(16.0 + 40.0 * isoLine));
        gCol = u32(round(185.0 + 55.0 * isoLine));
        bCol = u32(round(129.0 + 70.0 * isoLine));
        aCol = u32(round(24.0 + 82.0 * strength + 65.0 * isoLine));
    }

    let packed = (aCol << 24u) | (bCol << 16u) | (gCol << 8u) | rCol;
    outRgba[gy * gp.width + gx] = packed;
}
`;

export class FocStimWebGPUCompute {
    constructor() {
        this._initPromise = null;
        this.device = null;
        this.scorePipeline = null;
        this.contourPipeline = null;
        this.info = { available: false, backend: 'cpu', name: 'CPU Fallback' };
    }

    async init() {
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
            try {
                if (typeof navigator === 'undefined' || !navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function') {
                    return this.info;
                }
                const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
                if (!adapter) return this.info;

                const device = await adapter.requestDevice();
                if (!device) return this.info;

                device.lost.then(() => {
                    this.device = null;
                    this.scorePipeline = null;
                    this.contourPipeline = null;
                    this.info = { available: false, backend: 'cpu', name: 'CPU Fallback (Device Lost)' };
                }).catch(() => {});

                const scoreModule = device.createShaderModule({ code: SCORE_CANDIDATES_WGSL });
                const contourModule = device.createShaderModule({ code: CONTOUR_GRID_WGSL });

                this.scorePipeline = await device.createComputePipelineAsync({
                    layout: 'auto',
                    compute: { module: scoreModule, entryPoint: 'main' }
                });
                this.contourPipeline = await device.createComputePipelineAsync({
                    layout: 'auto',
                    compute: { module: contourModule, entryPoint: 'main' }
                });
                this.device = device;
                const adapterDesc = adapter.info?.description || adapter.info?.device || adapter.name || 'WebGPU High-Performance GPU';
                this.info = { available: true, backend: 'webgpu', name: String(adapterDesc) };
                return this.info;
            } catch (_) {
                this.device = null;
                this.info = { available: false, backend: 'cpu', name: 'CPU Fallback' };
                return this.info;
            }
        })();
        return this._initPromise;
    }

    _makeStorageBuffer(data, usage) {
        const byteLength = Math.max(16, Math.ceil(data.byteLength / 4) * 4);
        const buf = this.device.createBuffer({
            size: byteLength,
            usage,
            mappedAtCreation: true
        });
        new data.constructor(buf.getMappedRange()).set(data);
        buf.unmap();
        return buf;
    }

    _packTrainAndR(packed, visitCounts = null) {
        const { N, KD, trainPhi, trainX, alphaMu, alphaAv, invL2Mu, invL2Av, rMu, rAv, nnWeights } = packed;
        const featDim = KD || packed.D || WARPED_FEATURE_DIM;
        const feats = trainPhi || trainX;
        const vcLen = visitCounts ? 36 : 0;
        const trainPack = new Float32Array(N * featDim + 2 * N + 2 * featDim + vcLen);
        let off = 0;
        trainPack.set(feats, off); off += N * featDim;
        trainPack.set(alphaMu, off); off += N;
        trainPack.set(alphaAv, off); off += N;
        trainPack.set(invL2Mu, off); off += featDim;
        trainPack.set(invL2Av, off); off += featDim;
        if (visitCounts) {
            for (let c = 0; c < 36; c++) trainPack[off + c] = Number(visitCounts[c]) || 0;
        }
        const nnLen = nnWeights ? nnWeights.length : 0;
        const rPack = new Float32Array(rMu.length + rAv.length + nnLen);
        rPack.set(rMu, 0);
        rPack.set(rAv, rMu.length);
        if (nnWeights && nnLen > 0) {
            rPack.set(nnWeights, rMu.length + rAv.length);
        }
        return { trainPack, rPack, featDim, nnOff: rMu.length + rAv.length };
    }

    /**
     * Scores a packed Float32Array(count * 25) candidate pool on RX 7900 XTX (or CPU fallback)
     * and returns the top K seed coordinates for exact Float64 gradient refinement.
     */
    async scoreCandidatesBatch(gp, candidatesFlat, ctx = {}, topK = 16) {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        await this.init();
        const D = SENSATION_SPACE_DIM;
        const count = Math.floor((candidatesFlat?.length || 0) / D);
        if (count === 0) return { topSeeds: [], count: 0, backend: this.info.backend, durationMs: 0 };

        const packed = gp.fitted ? gp.packForWebGPU(64) : null;
        if (this.device && this.scorePipeline && packed) {
            try {
                const isStraddle = ctx.strategy === 'straddle' || (ctx.strategy === 'qd_logei' && ctx.probeMode === 'straddle');
                const stratCode = ctx.strategy === 'frontier'
                    ? 4
                    : (isStraddle ? 1 : (ctx.strategy === 'ucb' ? 2 : (ctx.strategy === 'thompson' ? 3 : 0)));
                const sf = gp.labPrior?.stingFloorHzByPad || {};
                const { trainPack, rPack, featDim, nnOff } = this._packTrainAndR(packed, ctx.visitCounts || null);
                const paramsBuf = new ArrayBuffer(112);
                const u32View = new Uint32Array(paramsBuf);
                const f32View = new Float32Array(paramsBuf);
                u32View[0] = packed.N;
                u32View[1] = D;
                u32View[2] = featDim;
                u32View[3] = packed.rankMu;
                u32View[4] = packed.rankAv;
                u32View[5] = count;
                u32View[6] = stratCode;
                u32View[7] = (Date.now() & 0xFFFFFFFF) >>> 0;
                u32View[8] = ctx.visitCounts ? 1 : 0;
                u32View[9] = packed.nnM || 0;
                u32View[10] = packed.nnH || 0;
                u32View[11] = nnOff;
                f32View[12] = packed.signalVarMu;
                f32View[13] = packed.signalVarAv;
                f32View[14] = Number(ctx.fBest ?? 0.5);
                f32View[15] = Number(ctx.beta ?? 1.25);
                f32View[16] = Math.max(0.05, Number(ctx.maxAversion ?? 0.28));
                f32View[17] = Number(ctx.tau ?? 0.70);
                f32View[18] = Number(sf.A) || 0;
                f32View[19] = Number(sf.C) || 0;
                f32View[20] = packed.nnBlend || 0;
                f32View[21] = Number(ctx.duelAnchorPred?.muMean ?? 0);
                const rawAStd = Number(ctx.duelAnchorPred?.muStd);
                f32View[22] = Math.max(0.05, Number.isFinite(rawAStd) ? rawAStd : 0.25);
                f32View[23] = (ctx.duelAnchorPred && Number.isFinite(ctx.duelAnchorPred.muMean)) ? Number(ctx.duelInfoWeight ?? 0.45) : 0;
                f32View[24] = Number(sf.B) || 0;
                f32View[25] = 0;
                f32View[26] = 0;
                f32View[27] = 0;
                const gpuUniform = this._makeStorageBuffer(new Uint8Array(paramsBuf), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
                const bTrainPack = this._makeStorageBuffer(trainPack, GPUBufferUsage.STORAGE);
                const bRPack = this._makeStorageBuffer(rPack, GPUBufferUsage.STORAGE);
                const bCands = this._makeStorageBuffer(candidatesFlat, GPUBufferUsage.STORAGE);
                const outBytes = count * 4;
                const bScores = this.device.createBuffer({
                    size: outBytes,
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
                });
                const bReadback = this.device.createBuffer({
                    size: outBytes,
                    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
                });

                const bindGroup = this.device.createBindGroup({
                    layout: this.scorePipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: gpuUniform } },
                        { binding: 1, resource: { buffer: bTrainPack } },
                        { binding: 2, resource: { buffer: bRPack } },
                        { binding: 3, resource: { buffer: bCands } },
                        { binding: 4, resource: { buffer: bScores } }
                    ]
                });

                const encoder = this.device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(this.scorePipeline);
                pass.setBindGroup(0, bindGroup);
                pass.dispatchWorkgroups(Math.ceil(count / 64), 1, 1);
                pass.end();
                encoder.copyBufferToBuffer(bScores, 0, bReadback, 0, outBytes);
                this.device.queue.submit([encoder.finish()]);

                await bReadback.mapAsync(GPUMapMode.READ);
                const scores = new Float32Array(bReadback.getMappedRange().slice(0));
                bReadback.unmap();

                for (const b of [gpuUniform, bTrainPack, bRPack, bCands, bScores, bReadback]) {
                    b.destroy();
                }

                const topSeeds = this._extractTopSeeds(candidatesFlat, scores, count, D, topK);
                const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
                return { topSeeds, count, backend: 'webgpu', durationMs: Math.round((t1 - t0) * 100) / 100 };
            } catch (_) {
                // Fall through cleanly to CPU
            }
        }

        // CPU fallback
        const scores = new Float32Array(count);
        const u = new Array(D);
        const visitCounts = ctx.visitCounts || null;
        for (let i = 0; i < count; i++) {
            const off = i * D;
            for (let d = 0; d < D; d++) u[d] = candidatesFlat[off + d];
            const pred = gp.predict(u);
            let nicheNovelty = 0;
            let cellVisits;
            if (visitCounts) {
                cellVisits = visitCounts[computePerceptualDescriptor(u).cellIdx] || 0;
                nicheNovelty = 1.0 / Math.sqrt(1.0 + Math.max(0, cellVisits));
            }
            scores[i] = scoreCandidateAcquisition(pred, { ...ctx, nicheNovelty, cellVisits });
        }
        const topSeeds = this._extractTopSeeds(candidatesFlat, scores, count, D, topK);
        const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        return { topSeeds, count, backend: 'cpu', durationMs: Math.round((t1 - t0) * 100) / 100 };
    }

    _extractTopSeeds(candidatesFlat, scores, count, D, topK) {
        const best = [];
        for (let i = 0; i < count; i++) {
            const sc = scores[i];
            if (!Number.isFinite(sc)) continue;
            if (best.length < topK) {
                best.push({ i, sc });
                if (best.length === topK) best.sort((a, b) => a.sc - b.sc);
            } else if (sc > best[0].sc) {
                best[0] = { i, sc };
                best.sort((a, b) => a.sc - b.sc);
            }
        }
        best.sort((a, b) => b.sc - a.sc);
        return best.map(({ i }) => Array.from(candidatesFlat.subarray(i * D, (i + 1) * D)));
    }

    /**
     * Renders a non-linear manifold-lifted 2D iS contour heatmap (128x128 on WebGPU, 48x48 on CPU).
     */
    async renderContourGrid(gp, basis, bounds, projectedTrials = [], ctx = {}) {
        await this.init();
        const D = SENSATION_SPACE_DIM;
        if (!gp?.fitted || !basis || basis.fallback || !bounds) {
            return null;
        }
        const minX = Number(bounds.minX);
        const maxX = Number(bounds.maxX);
        const minY = Number(bounds.minY);
        const maxY = Number(bounds.maxY);
        const tau = Number(ctx.tau ?? 0.65);
        const maxAversion = Math.max(0.05, Number(ctx.maxAversion ?? 0.28));

        // Select up to 24 highest-reward/bookmarked safe anchor points for manifold lifting
        const anchorsList = (projectedTrials || [])
            .filter(p => p && Array.isArray(p.u) && (p.aversion ?? 0) < 0.75)
            .sort((a, b) => ((b.bookmarked ? 2.0 : 0.0) + (Number(b.reward) || 0)) - ((a.bookmarked ? 2.0 : 0.0) + (Number(a.reward) || 0)))
            .slice(0, 24);
        const anchorCount = anchorsList.length;

        const packed = gp.packForWebGPU(64);
        if (this.device && this.contourPipeline && packed) {
            try {
                const width = 128;
                const height = 128;
                const sf = gp.labPrior?.stingFloorHzByPad || {};
                const { trainPack, rPack, featDim, nnOff } = this._packTrainAndR(packed, null);
                const paramsBuf = new ArrayBuffer(96);
                const u32View = new Uint32Array(paramsBuf);
                const f32View = new Float32Array(paramsBuf);
                u32View[0] = packed.N;
                u32View[1] = D;
                u32View[2] = featDim;
                u32View[3] = packed.rankMu;
                u32View[4] = packed.rankAv;
                u32View[5] = width;
                u32View[6] = height;
                u32View[7] = anchorCount;
                u32View[8] = packed.nnM || 0;
                u32View[9] = packed.nnH || 0;
                u32View[10] = nnOff;
                u32View[11] = 0;
                f32View[12] = packed.signalVarMu;
                f32View[13] = packed.signalVarAv;
                f32View[14] = minX;
                f32View[15] = maxX;
                f32View[16] = minY;
                f32View[17] = maxY;
                f32View[18] = tau;
                f32View[19] = maxAversion;
                f32View[20] = Number(sf.A) || 0;
                f32View[21] = Number(sf.C) || 0;
                f32View[22] = packed.nnBlend || 0;
                f32View[23] = Number(sf.B) || 0;

                const basisAndAnchors = new Float32Array(D * 3 + Math.max(1, anchorCount) * (2 + D));
                basisAndAnchors.set(basis.mean, 0);
                basisAndAnchors.set(basis.pc1, D);
                basisAndAnchors.set(basis.pc2, D * 2);
                const aBase = D * 3;
                for (let a = 0; a < anchorCount; a++) {
                    const off = aBase + a * (2 + D);
                    basisAndAnchors[off] = anchorsList[a].x;
                    basisAndAnchors[off + 1] = anchorsList[a].y;
                    basisAndAnchors.set(anchorsList[a].u, off + 2);
                }
                const gpuUniform = this._makeStorageBuffer(new Uint8Array(paramsBuf), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
                const bTrainPack = this._makeStorageBuffer(trainPack, GPUBufferUsage.STORAGE);
                const bRPack = this._makeStorageBuffer(rPack, GPUBufferUsage.STORAGE);
                const bBasisAnchors = this._makeStorageBuffer(basisAndAnchors, GPUBufferUsage.STORAGE);
                const outBytes = width * height * 4;
                const bOut = this.device.createBuffer({
                    size: outBytes,
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
                });
                const bReadback = this.device.createBuffer({
                    size: outBytes,
                    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
                });

                const bindGroup = this.device.createBindGroup({
                    layout: this.contourPipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: gpuUniform } },
                        { binding: 1, resource: { buffer: bTrainPack } },
                        { binding: 2, resource: { buffer: bRPack } },
                        { binding: 3, resource: { buffer: bBasisAnchors } },
                        { binding: 4, resource: { buffer: bOut } }
                    ]
                });

                const encoder = this.device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(this.contourPipeline);
                pass.setBindGroup(0, bindGroup);
                pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
                pass.end();
                encoder.copyBufferToBuffer(bOut, 0, bReadback, 0, outBytes);
                this.device.queue.submit([encoder.finish()]);

                await bReadback.mapAsync(GPUMapMode.READ);
                const rgba = new Uint8ClampedArray(bReadback.getMappedRange().slice(0));
                bReadback.unmap();

                for (const b of [gpuUniform, bTrainPack, bRPack, bBasisAnchors, bOut, bReadback]) {
                    b.destroy();
                }

                return { width, height, rgba, minX, maxX, minY, maxY, backend: 'webgpu' };
            } catch (_) {
                // Fall through cleanly to CPU
            }
        }

        // CPU fallback (48x48)
        const width = 48;
        const height = 48;
        const rgba = new Uint8ClampedArray(width * height * 4);
        const u = new Array(D);
        const lifted = new Array(D);
        const span = Math.max(0.2, Math.max(maxX - minX, maxY - minY));
        const bw = Math.max(1e-4, (span * 0.24) * (span * 0.24));

        for (let gy = 0; gy < height; gy++) {
            const py = maxY - (gy / (height - 1)) * (maxY - minY);
            for (let gx = 0; gx < width; gx++) {
                const px = minX + (gx / (width - 1)) * (maxX - minX);
                for (let d = 0; d < D; d++) {
                    u[d] = clamp01(basis.mean[d] + px * basis.pc1[d] + py * basis.pc2[d]);
                }
                if (anchorCount > 0) {
                    let wSum = 0.05;
                    for (let d = 0; d < D; d++) lifted[d] = 0.05 * u[d];
                    for (let a = 0; a < anchorCount; a++) {
                        const dx = px - anchorsList[a].x;
                        const dy = py - anchorsList[a].y;
                        const w = Math.exp(-(dx * dx + dy * dy) / bw);
                        wSum += w;
                        for (let d = 0; d < D; d++) lifted[d] += w * anchorsList[a].u[d];
                    }
                    for (let d = 0; d < D; d++) u[d] = clamp01(lifted[d] / wSum);
                }

                const pred = gp.predict(u);
                const J = pred.muMean - 0.35 * pred.muStd;
                const pBad = pred.pBadUcb ?? pred.pBadMean;
                const pIdx = (gy * width + gx) * 4;

                if (pBad > maxAversion) {
                    const ex = Math.max(0, Math.min(1, (pBad - maxAversion) / 0.35));
                    rgba[pIdx] = 239;
                    rgba[pIdx + 1] = 68;
                    rgba[pIdx + 2] = 68;
                    rgba[pIdx + 3] = Math.round(20 + 95 * ex);
                } else if (J >= tau - 0.12) {
                    const strength = Math.max(0, Math.min(1, (J - (tau - 0.12)) / 0.85));
                    const isoLine = Math.exp(-Math.pow((J - tau) / 0.045, 2));
                    rgba[pIdx] = Math.round(16 + 40 * isoLine);
                    rgba[pIdx + 1] = Math.round(185 + 55 * isoLine);
                    rgba[pIdx + 2] = Math.round(129 + 70 * isoLine);
                    rgba[pIdx + 3] = Math.round(24 + 82 * strength + 65 * isoLine);
                }
            }
        }

        return { width, height, rgba, minX, maxX, minY, maxY, backend: 'cpu' };
    }
}
