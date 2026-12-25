/**
 * FocStimSensationSpace.js
 * Pure-JS 20-Dimensional Physics-Structured Parameter Space (S = [0, 1]^20) for FOC-Stim V4
 * Direct 3-Oscillator Engine 2 Synthesis, Safety Projection, Mode Prototypes, and Telemetry Reconstruction.
 *
 * Strictly excludes master power level and ceiling (always controlled by the user & physical knob).
 */

import {
    FOCSTIM_V3_MODES,
    FOCSTIM_DEFAULT_SCROTUM_B_CAP,
    FOCSTIM_DEFAULT_SHANNON_K,
    finiteFloat,
    finiteInt,
    modeIdToIndex,
    spatialModeToIndex,
    synthesizeFocStimVoiceTriadForMode
} from './FocStimProtocol.js';
import { computeSlopePerMin } from './FocStimSessionTelemetry.js';
import { FEEL_LAB_MATCHUPS } from './FocStimLabPresets.js';

export const SENSATION_SPACE_DIM = 25;
export const WARPED_FEATURE_DIM = 29;
const _MODULE_EPOCH_MS = Date.now();

export const QD_ANATOMY_BINS = 3;
export const QD_RHYTHM_BINS = 4;
export const QD_FIELD_BINS = 3;
export const QD_TOTAL_CELLS = QD_ANATOMY_BINS * QD_RHYTHM_BINS * QD_FIELD_BINS;

const QD_ANATOMY_LABELS = ['Root/Perineum', 'Bridge', 'Glans Tip'];
const QD_RHYTHM_LABELS = ['Deep Reflex', 'Flutter', 'Krause', 'Velvet'];
const QD_FIELD_LABELS = ['Focused', 'Swell', 'Clarke Orbit'];

/**
 * Maps any 20D coordinate u in [0,1]^20 into a 3D perceptual Quality-Diversity descriptor (36 cells).
 */
export function computePerceptualDescriptor(u) {
    const c = sanitizeCoordinate(u);
    const v1w = c[6] >= 0.015 ? 0.30 * c[6] : 0;
    const v2w = c[12] >= 0.015 ? 0.20 * c[12] : 0;
    const wSum = 1.0 + v1w + v2w;
    const anatomy01 = clamp01((c[4] + v1w * c[10] + v2w * c[15]) / wSum);
    const rhythm01 = clamp01(c[1]);
    const field01 = clamp01(0.40 * c[17] + 0.15 * c[19] + 0.45 * c[24]);

    const anatomyBin = anatomy01 < 0.35 ? 0 : (anatomy01 < 0.65 ? 1 : 2);
    const rhythmBin = rhythm01 < 0.28 ? 0 : (rhythm01 < 0.54 ? 1 : (rhythm01 < 0.78 ? 2 : 3));
    const fieldBin = field01 < 0.33 ? 0 : (field01 < 0.66 ? 1 : 2);
    const cellIdx = (anatomyBin * QD_RHYTHM_BINS + rhythmBin) * QD_FIELD_BINS + fieldBin;

    return {
        anatomy01,
        rhythm01,
        field01,
        anatomyBin,
        rhythmBin,
        fieldBin,
        cellIdx,
        cellLabel: `${QD_ANATOMY_LABELS[anatomyBin]} • ${QD_RHYTHM_LABELS[rhythmBin]} • ${QD_FIELD_LABELS[fieldBin]}`
    };
}

export const V0_SHAPE_PRESETS = Object.freeze([
    { id: 'flat_1x',    label: 'Flat 1x',         mult: 1, contour: 0, cit: 0, gapMs: 4.0 },
    { id: 'velvet_2x',  label: 'Velvet 2x',       mult: 2, contour: 1, cit: 0, gapMs: 3.5 },
    { id: 'velvet_3x',  label: 'Velvet 3x',       mult: 3, contour: 1, cit: 0, gapMs: 3.5 },
    { id: 'teardrop_2x',label: 'Teardrop 2x',     mult: 2, contour: 2, cit: 0, gapMs: 3.5 },
    { id: 'teardrop_3x',label: 'Teardrop 3x',     mult: 3, contour: 2, cit: 0, gapMs: 3.5 },
    { id: 'pearl_3x',   label: 'Pearl 3x',        mult: 3, contour: 3, cit: 0, gapMs: 3.5 },
    { id: 'cit_1x',     label: 'CIT Doublet 1x',  mult: 1, contour: 0, cit: 1, gapMs: 4.5 }
]);
export const VOICE_SHAPE_PRESETS = V0_SHAPE_PRESETS;

// Perceptual shape embedding [mult, contourSoftness, citOnset, hasGap] for each of V0_SHAPE_PRESETS
export const V0_SHAPE_FEATURES = Object.freeze([
    [0.00, 0.00, 0.00, 0.00], // Flat 1x
    [0.50, 0.90, 0.00, 1.00], // Velvet 2x
    [1.00, 0.90, 0.00, 1.00], // Velvet 3x
    [0.50, 0.45, 0.00, 1.00], // Teardrop 2x
    [1.00, 0.45, 0.00, 1.00], // Teardrop 3x
    [1.00, 0.65, 0.00, 1.00], // Pearl 3x
    [0.15, 0.05, 1.00, 1.00]  // CIT Doublet 1x
]);

function smoothstepValAndDeriv(x, a, b) {
    if (x <= a) return { val: 0, deriv: 0 };
    if (x >= b) return { val: 1, deriv: 0 };
    const span = b - a;
    const t = (x - a) / span;
    return {
        val: t * t * (3 - 2 * t),
        deriv: (6 * t * (1 - t)) / span
    };
}

function evalShapeAttrValAndDeriv(uVal, attrIdx) {
    const n = V0_SHAPE_FEATURES.length;
    const step = 1 / n;
    const c0 = 0.5 * step;
    const cLast = (n - 0.5) * step;
    if (uVal <= c0) return { val: V0_SHAPE_FEATURES[0][attrIdx], deriv: 0 };
    if (uVal >= cLast) return { val: V0_SHAPE_FEATURES[n - 1][attrIdx], deriv: 0 };
    const k = Math.min(n - 2, Math.max(0, Math.floor((uVal - c0) / step)));
    const ck = (k + 0.5) * step;
    const t = (uVal - ck) / step;
    const s = t * t * (3 - 2 * t);
    const ds = (6 * t * (1 - t)) / step;
    const v0 = V0_SHAPE_FEATURES[k][attrIdx];
    const v1 = V0_SHAPE_FEATURES[k + 1][attrIdx];
    return {
        val: v0 + (v1 - v0) * s,
        deriv: (v1 - v0) * ds
    };
}

function evalSmoothFillsValAndDeriv(u8) {
    const s1 = smoothstepValAndDeriv(u8, 0.38, 0.52);
    const s2 = smoothstepValAndDeriv(u8, 0.73, 0.87);
    return {
        val: 0.15 * u8 + 0.85 * (0.5 * s1.val + 0.5 * s2.val),
        deriv: 0.15 + 0.85 * (0.5 * s1.deriv + 0.5 * s2.deriv)
    };
}

/**
 * C1 hierarchical feature warp Phi(u) in [0, 1]^29:
 * - Gates inactive V1 (u[6]), V2 (u[12]), Motion LFO (u[24]), and V0 gap_ms (when Flat 1x)
 * - Separates V1 gap-fill discrete regimes from free V1 pulse rate via smoothstep u[11]
 * - Embeds unordered v0_shape (u[5]) & v1_shape (u[21]) into perceptual [mult, soft, cit]
 */
export function warpCoordinateForKernel(u, outPhi = null) {
    const phi = outPhi || new Float64Array(WARPED_FEATURE_DIM);
    const u5 = clamp01(u?.[5]);
    const u6 = clamp01(u?.[6]);
    const u8 = clamp01(u?.[8]);
    const u11 = clamp01(u?.[11]);
    const u12 = clamp01(u?.[12]);
    const u21 = clamp01(u?.[21]);
    const u22 = clamp01(u?.[22]);
    const u23 = clamp01(u?.[23]);
    const u24 = clamp01(u?.[24]);

    // Identity dimensions
    phi[0] = clamp01(u?.[0]);
    phi[1] = clamp01(u?.[1]);
    phi[2] = clamp01(u?.[2]);
    phi[3] = clamp01(u?.[3]);
    phi[4] = clamp01(u?.[4]);
    phi[6] = u6;
    phi[12] = u12;
    phi[16] = clamp01(u?.[16]);
    phi[17] = clamp01(u?.[17]);
    phi[18] = clamp01(u?.[18]);
    phi[19] = clamp01(u?.[19]);
    phi[20] = clamp01(u?.[20]);
    phi[24] = u24;

    // V0 shape perceptual embedding & gap gate
    const s0m = evalShapeAttrValAndDeriv(u5, 0).val;
    const s0s = evalShapeAttrValAndDeriv(u5, 1).val;
    const s0c = evalShapeAttrValAndDeriv(u5, 2).val;
    const gGap = evalShapeAttrValAndDeriv(u5, 3).val;
    phi[5] = s0m;
    phi[25] = s0s;
    phi[26] = s0c;
    phi[22] = 0.5 + gGap * (u22 - 0.5);

    // V1 hierarchical gating
    const g1 = smoothstepValAndDeriv(u6, 0.015, 0.08).val;
    phi[7] = 0.5 + g1 * (clamp01(u?.[7]) - 0.5);
    phi[9] = 0.5 + g1 * (clamp01(u?.[9]) - 0.5);
    phi[10] = 0.5 + g1 * (clamp01(u?.[10]) - 0.5);
    const sLock = smoothstepValAndDeriv(u11, 0.38, 0.62).val;
    phi[11] = 0.5 + g1 * (sLock - 0.5);
    const fill8 = evalSmoothFillsValAndDeriv(u8).val;
    const psi8 = (1 - sLock) * u8 + sLock * fill8;
    phi[8] = 0.5 + g1 * (psi8 - 0.5);

    const s1m = evalShapeAttrValAndDeriv(u21, 0).val;
    const s1s = evalShapeAttrValAndDeriv(u21, 1).val;
    const s1c = evalShapeAttrValAndDeriv(u21, 2).val;
    phi[21] = 0.5 + g1 * (s1m - 0.5);
    phi[27] = 0.5 + g1 * (s1s - 0.5);
    phi[28] = 0.5 + g1 * (s1c - 0.5);

    // V2 hierarchical gating
    const g2 = smoothstepValAndDeriv(u12, 0.015, 0.08).val;
    phi[13] = 0.5 + g2 * (clamp01(u?.[13]) - 0.5);
    phi[14] = 0.5 + g2 * (clamp01(u?.[14]) - 0.5);
    phi[15] = 0.5 + g2 * (clamp01(u?.[15]) - 0.5);

    // Motion LFO gating
    const gM = smoothstepValAndDeriv(u24, 0.01, 0.08).val;
    phi[23] = 0.5 + gM * (u23 - 0.5);

    return phi;
}

/**
 * Exact analytical Jacobian transpose J_Phi(u)^T * gPhi -> outGU (length 25).
 */
export function applyWarpJacobianT(u, gPhi, outGU, accumulate = false) {
    if (!accumulate) outGU.fill(0);
    const u5 = clamp01(u?.[5]);
    const u6 = clamp01(u?.[6]);
    const u7 = clamp01(u?.[7]);
    const u8 = clamp01(u?.[8]);
    const u9 = clamp01(u?.[9]);
    const u10 = clamp01(u?.[10]);
    const u11 = clamp01(u?.[11]);
    const u12 = clamp01(u?.[12]);
    const u13 = clamp01(u?.[13]);
    const u14 = clamp01(u?.[14]);
    const u15 = clamp01(u?.[15]);
    const u21 = clamp01(u?.[21]);
    const u22 = clamp01(u?.[22]);
    const u23 = clamp01(u?.[23]);
    const u24 = clamp01(u?.[24]);

    for (const d of [0, 1, 2, 3, 4, 16, 17, 18, 19, 20]) {
        outGU[d] += gPhi[d];
    }

    // V0 shape + gap gate
    const s0m = evalShapeAttrValAndDeriv(u5, 0);
    const s0s = evalShapeAttrValAndDeriv(u5, 1);
    const s0c = evalShapeAttrValAndDeriv(u5, 2);
    const gGap = evalShapeAttrValAndDeriv(u5, 3);
    outGU[5] += gPhi[5] * s0m.deriv + gPhi[25] * s0s.deriv + gPhi[26] * s0c.deriv + gPhi[22] * gGap.deriv * (u22 - 0.5);
    outGU[22] += gPhi[22] * gGap.val;

    // V1 active gate
    const gate1 = smoothstepValAndDeriv(u6, 0.015, 0.08);
    const g1 = gate1.val;
    const dg1 = gate1.deriv;
    const lockObj = smoothstepValAndDeriv(u11, 0.38, 0.62);
    const sLock = lockObj.val;
    const dsLock = lockObj.deriv;
    const fill8 = evalSmoothFillsValAndDeriv(u8);
    const psi8 = (1 - sLock) * u8 + sLock * fill8.val;
    const s1m = evalShapeAttrValAndDeriv(u21, 0);
    const s1s = evalShapeAttrValAndDeriv(u21, 1);
    const s1c = evalShapeAttrValAndDeriv(u21, 2);

    outGU[6] += gPhi[6] + dg1 * (
        gPhi[7] * (u7 - 0.5) +
        gPhi[8] * (psi8 - 0.5) +
        gPhi[9] * (u9 - 0.5) +
        gPhi[10] * (u10 - 0.5) +
        gPhi[11] * (sLock - 0.5) +
        gPhi[21] * (s1m.val - 0.5) +
        gPhi[27] * (s1s.val - 0.5) +
        gPhi[28] * (s1c.val - 0.5)
    );
    outGU[7] += gPhi[7] * g1;
    outGU[9] += gPhi[9] * g1;
    outGU[10] += gPhi[10] * g1;
    outGU[11] += g1 * dsLock * (gPhi[11] + gPhi[8] * (fill8.val - u8));
    outGU[8] += gPhi[8] * g1 * ((1 - sLock) + sLock * fill8.deriv);
    outGU[21] += g1 * (gPhi[21] * s1m.deriv + gPhi[27] * s1s.deriv + gPhi[28] * s1c.deriv);

    // V2 active gate
    const gate2 = smoothstepValAndDeriv(u12, 0.015, 0.08);
    const g2 = gate2.val;
    outGU[12] += gPhi[12] + gate2.deriv * (gPhi[13] * (u13 - 0.5) + gPhi[14] * (u14 - 0.5) + gPhi[15] * (u15 - 0.5));
    outGU[13] += gPhi[13] * g2;
    outGU[14] += gPhi[14] * g2;
    outGU[15] += gPhi[15] * g2;

    // Motion LFO gate
    const gateM = smoothstepValAndDeriv(u24, 0.01, 0.08);
    outGU[24] += gPhi[24] + gateM.deriv * gPhi[23] * (u23 - 0.5);
    outGU[23] += gPhi[23] * gateM.val;

    return outGU;
}

export const SENSATION_SPACE_DIMS = Object.freeze([
    // Voice 0 (Anchor / Root)
    { idx: 0,  key: 'v0_fc',         group: 'V0 Anchor',   label: 'V0 Carrier',       min: 500,   max: 1400, unit: 'Hz',    scale: 'log', defaultU: 0.48 },
    { idx: 1,  key: 'v0_fp',         group: 'V0 Anchor',   label: 'V0 Pulse Rate',    min: 8,     max: 75,   unit: 'Hz',    scale: 'log', defaultU: 0.65 },
    { idx: 2,  key: 'v0_width',      group: 'V0 Anchor',   label: 'V0 Width',         min: 3.5,   max: 14.0, unit: 'cyc',   scale: 'lin', defaultU: 0.25 },
    { idx: 3,  key: 'v0_rise_ratio', group: 'V0 Anchor',   label: 'V0 Rise Ratio',    min: 0.20,  max: 0.50, unit: 'ratio', scale: 'lin', defaultU: 0.45 },
    { idx: 4,  key: 'v0_focus',      group: 'V0 Anchor',   label: 'V0 Focus (C↔A)',   min: 0.0,   max: 1.0,  unit: 'C→A',   scale: 'lin', defaultU: 0.35 },
    { idx: 5,  key: 'v0_shape',      group: 'V0 Anchor',   label: 'V0 Shape Preset',   min: 0,     max: 6,    unit: 'idx',   scale: 'disc',defaultU: 0.18 },
    // Voice 1 (Mid / Shimmer-Fill)
    { idx: 6,  key: 'v1_amp',        group: 'V1 Shimmer',  label: 'V1 Level',         min: 0.0,   max: 1.0,  unit: 'norm',  scale: 'lin', defaultU: 0.78 },
    { idx: 7,  key: 'v1_fc',         group: 'V1 Shimmer',  label: 'V1 Carrier',       min: 750,   max: 2100, unit: 'Hz',    scale: 'log', defaultU: 0.68 },
    { idx: 8,  key: 'v1_fp',         group: 'V1 Shimmer',  label: 'V1 Rate / Fills',  min: 15,    max: 115,  unit: 'Hz',    scale: 'log', defaultU: 0.58 },
    { idx: 9,  key: 'v1_width',      group: 'V1 Shimmer',  label: 'V1 Width',         min: 3.0,   max: 10.0, unit: 'cyc',   scale: 'lin', defaultU: 0.20 },
    { idx: 10, key: 'v1_focus',      group: 'V1 Shimmer',  label: 'V1 Focus (C↔A)',   min: 0.0,   max: 1.0,  unit: 'C→A',   scale: 'lin', defaultU: 0.90 },
    { idx: 11, key: 'v1_fill_lock',  group: 'V1 Shimmer',  label: 'V1 Gap-Fill Lock', min: 0.0,   max: 1.0,  unit: 'lock',  scale: 'lin', defaultU: 0.72 },
    // Voice 2 (Accent / Overtone)
    { idx: 12, key: 'v2_amp',        group: 'V2 Accent',   label: 'V2 Level',         min: 0.0,   max: 0.85, unit: 'norm',  scale: 'lin', defaultU: 0.10 },
    { idx: 13, key: 'v2_fc',         group: 'V2 Accent',   label: 'V2 Carrier',       min: 950,   max: 2200, unit: 'Hz',    scale: 'log', defaultU: 0.62 },
    { idx: 14, key: 'v2_fp',         group: 'V2 Accent',   label: 'V2 Pulse Rate',    min: 20,    max: 120,  unit: 'Hz',    scale: 'log', defaultU: 0.65 },
    { idx: 15, key: 'v2_focus',      group: 'V2 Accent',   label: 'V2 Focus (C↔A)',   min: 0.0,   max: 1.0,  unit: 'C→A',   scale: 'lin', defaultU: 0.85 },
    // Global Field & Dynamics
    { idx: 16, key: 'steer',         group: 'Global Field',label: '2nd-Harm Steer',   min: -0.35, max: 0.35, unit: 'ratio', scale: 'lin', defaultU: 0.55 },
    { idx: 17, key: 'ellip',         group: 'Global Field',label: 'Clarke Ellip',     min: 0.0,   max: 1.0,  unit: 'e',     scale: 'lin', defaultU: 0.25 },
    { idx: 18, key: 'jitter',        group: 'Global Field',label: '1/f Drift Depth',  min: 0.0,   max: 0.30, unit: 'depth', scale: 'lin', defaultU: 0.28 },
    { idx: 19, key: 'breath_depth',  group: 'Global Field',label: 'Breath Coupling',  min: 0.0,   max: 1.0,  unit: 'depth', scale: 'lin', defaultU: 0.55 },
    // Extended 25D Dimensions (Spatial Bridge, V1 Texture, Burst Gap, Autonomous Motion LFO)
    { idx: 20, key: 'bridge_b',      group: 'Global Field',label: 'Scrotum-B Bridge', min: 0.0,   max: 1.0,  unit: 'cap%',  scale: 'lin', defaultU: 0.42 },
    { idx: 21, key: 'v1_shape',      group: 'V1 Shimmer',  label: 'V1 Shape Preset',  min: 0,     max: 6,    unit: 'idx',   scale: 'disc',defaultU: 0.07 },
    { idx: 22, key: 'v0_gap_ms',     group: 'V0 Anchor',   label: 'V0 Burst Gap',     min: 2.5,   max: 6.0,  unit: 'ms',    scale: 'lin', defaultU: 0.30 },
    { idx: 23, key: 'motion_hz',     group: 'Global Field',label: 'Motion Sweep Rate',min: 0.05,  max: 0.80, unit: 'Hz',    scale: 'log', defaultU: 0.42 },
    { idx: 24, key: 'motion_depth',  group: 'Global Field',label: 'Motion Sweep Depth',min: 0.0,  max: 1.0,  unit: 'depth', scale: 'lin', defaultU: 0.0 }
]);

export function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0.5;
    return n < 0 ? 0 : (n > 1 ? 1 : n);
}

export function sanitizeCoordinate(u) {
    const out = new Array(SENSATION_SPACE_DIM);
    for (let i = 0; i < SENSATION_SPACE_DIM; i++) {
        const fb = SENSATION_SPACE_DIMS[i].defaultU;
        const v = Array.isArray(u) ? Number(u[i]) : fb;
        out[i] = Number.isFinite(v) ? clamp01(v) : fb;
    }
    return out;
}

export function getDefaultCoordinate() {
    return SENSATION_SPACE_DIMS.map(d => d.defaultU);
}

const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;
const round3 = (x) => Math.round(x * 1000) / 1000;

const _logBoundsCache = new Map();
function getLogBounds(min, max) {
    const key = `${min}:${max}`;
    let cached = _logBoundsCache.get(key);
    if (!cached) {
        const lo = Math.log(Math.max(1e-6, min));
        const hi = Math.log(Math.max(min + 1e-6, max));
        cached = { lo, span: hi - lo };
        _logBoundsCache.set(key, cached);
    }
    return cached;
}

function mapLin(u, min, max) {
    return min + clamp01(u) * (max - min);
}
function invLin(val, min, max) {
    if (max <= min) return 0.5;
    return clamp01((Number(val) - min) / (max - min));
}
function mapLog(u, min, max) {
    const { lo, span } = getLogBounds(min, max);
    return Math.exp(lo + clamp01(u) * span);
}
function invLog(val, min, max) {
    const v = Math.max(min, Math.min(max, Number(val) || min));
    const { lo, span } = getLogBounds(min, max);
    if (span <= 0) return 0.5;
    return clamp01((Math.log(v) - lo) / span);
}

function focusToElectrodeWeights(focus01, topo, bCap, panX = 0, panY = 0, bridgeB01 = null) {
    const f = clamp01(focus01);
    const t = finiteInt(topo, 2, 1, 4);
    const capB = finiteFloat(bCap, FOCSTIM_DEFAULT_SCROTUM_B_CAP, 0.15, 1.0, 2);
    if (t === 1) {
        return [1.0, 1.0, 0.0, 0.0];
    }
    if (t === 2) {
        // 3P Sagittal Chain: A = Glans (f=1), C = Perineum (f=0), B = Scrotum bridge (capped by B-Guard)
        const wA = round2(Math.max(0.08, Math.min(1.0, 0.10 + 0.90 * f + 0.15 * panY)));
        const wC = round2(Math.max(0.08, Math.min(1.0, 0.10 + 0.90 * (1.0 - f) - 0.15 * panY)));
        const mid = 1.0 - Math.abs(2.0 * f - 1.0); // peaks at f=0.5
        const wB = (bridgeB01 !== null && Number.isFinite(Number(bridgeB01)))
            ? round2(Math.max(0.08, Math.min(capB, 0.08 + clamp01(bridgeB01) * Math.max(0, capB - 0.08))))
            : round2(Math.max(0.08, Math.min(capB, 0.12 + 0.35 * mid)));
        return [wA, wB, wC, 0.0];
    }
    if (t === 4) {
        // 2x2 Dual Bipolar: Pair 1 (A<->B anterior) vs Pair 2 (C<->D posterior)
        return f >= 0.5 ? [1.0, 1.0, 0.0, 0.0] : [0.0, 0.0, 1.0, 1.0];
    }
    // 4P Quad: A/B anterior, C/D posterior + lateral panX
    const pR = Math.max(0.25, Math.min(1.0, 1.0 + panX * 0.45));
    const pL = Math.max(0.25, Math.min(1.0, 1.0 - panX * 0.45));
    const ant = Math.max(0.15, f);
    const post = Math.max(0.15, 1.0 - f);
    return [
        round2(ant * pL),
        round2(ant * pR),
        round2(post * pL),
        round2(post * pR)
    ];
}

function applyStingFloor(carrierHz, weights, topo, stingFloorHzByPad) {
    if (!stingFloorHzByPad || typeof stingFloorHzByPad !== 'object') return carrierHz;
    const t = finiteInt(topo, 2, 1, 4);
    const pads = ['A', 'B', 'C'];
    let floorHz = 450;
    const n = t === 1 ? 2 : 3;
    let wSum = 0;
    for (let i = 0; i < n; i++) wSum += Math.max(0, Number(weights[i]) || 0);
    if (wSum > 1e-4) {
        for (let i = 0; i < n; i++) {
            const frac = (Number(weights[i]) || 0) / wSum;
            const padFloor = Number(stingFloorHzByPad[pads[i]]);
            if (Number.isFinite(padFloor) && padFloor >= 300 && frac > 0.18) {
                // Smooth ramp across frac in [0.18, 0.34] prevents abrupt 300+ Hz step-snaps mid-breath
                const blend = frac >= 0.34 ? 1.0 : (frac - 0.18) / 0.16;
                const effFloor = carrierHz + blend * Math.max(0, padFloor - carrierHz);
                floorHz = Math.max(floorHz, effFloor);
            }
        }
    }
    return Math.round(Math.max(floorHz, carrierHz));
}

/**
 * Projects a 25D coordinate so V0/V1/V2 carriers sit at or above each pad's calibrated sting floor,
 * eliminating coordinate aliasing between stored `u` and hardware-clamped playback Hz.
 */
export function projectCoordinateAboveStingFloor(u, stingFloorHzByPad, topo = 2, bCap = FOCSTIM_DEFAULT_SCROTUM_B_CAP) {
    const clean = sanitizeCoordinate(u);
    if (!stingFloorHzByPad || typeof stingFloorHzByPad !== 'object') return clean;

    const rawV0Fc = Math.round(mapLog(clean[0], 500, 1400));
    const w0 = focusToElectrodeWeights(clean[4], topo, bCap, 0, 0, clean[20]);
    const fc0 = applyStingFloor(rawV0Fc, w0, topo, stingFloorHzByPad);
    if (fc0 > rawV0Fc + 1) {
        clean[0] = invLog(Math.min(1400, fc0), 500, 1400);
    }

    if (clean[6] >= 0.015) {
        const rawV1Fc = Math.round(mapLog(clean[7], 750, 2100));
        const w1 = focusToElectrodeWeights(clean[10], topo, bCap, 0, 0, clean[20]);
        const fc1 = applyStingFloor(rawV1Fc, w1, topo, stingFloorHzByPad);
        if (fc1 > rawV1Fc + 1) {
            clean[7] = invLog(Math.min(2100, fc1), 750, 2100);
        }
    }

    if (clean[12] >= 0.015) {
        const rawV2Fc = Math.round(mapLog(clean[13], 950, 2200));
        const w2 = focusToElectrodeWeights(clean[15], topo, bCap, 0, 0, clean[20]);
        const fc2 = applyStingFloor(rawV2Fc, w2, topo, stingFloorHzByPad);
        if (fc2 > rawV2Fc + 1) {
            clean[13] = invLog(Math.min(2200, fc2), 950, 2200);
        }
    }

    return sanitizeCoordinate(clean);
}

/**
 * Overwrites any user-locked dimensions in `u` with their pinned values from `lockedDims` (`{ [dimIdx]: val01 }`).
 */
export function applyLockedDimsToCoord(u, lockedDims = null) {
    const clean = sanitizeCoordinate(u);
    if (!lockedDims || typeof lockedDims !== 'object') return clean;
    for (const key of Object.keys(lockedDims)) {
        const idx = Number(key);
        const val = Number(lockedDims[key]);
        if (Number.isInteger(idx) && idx >= 0 && idx < SENSATION_SPACE_DIM && Number.isFinite(val)) {
            clean[idx] = clamp01(val);
        }
    }
    return clean;
}

/**
 * Aggregates pairwise duel endpoints into deduplicated pseudo-trials so pure A/B Duel training
 * populates PCA projections, 2D contour lifting, QD niche coverage, SVGD seeds, and candidate anchors.
 */
export function extractDuelPseudoTrials(pairs = []) {
    if (!Array.isArray(pairs) || pairs.length === 0) return [];
    const D = SENSATION_SPACE_DIM;
    const nodes = [];
    const findOrAdd = (u) => {
        if (!Array.isArray(u) || u.length !== D) return null;
        const clean = sanitizeCoordinate(u);
        for (const node of nodes) {
            if (coordinateDistance(node.u, clean) < 0.03) return node;
        }
        const entry = { u: clean, wins: 0, losses: 0, ties: 0, avLosses: 0, weightSum: 0 };
        nodes.push(entry);
        return entry;
    };

    for (const p of pairs) {
        if (!p || !Array.isArray(p.uWin) || !Array.isArray(p.uLose)) continue;
        const nw = findOrAdd(p.uWin);
        const nl = findOrAdd(p.uLose);
        if (!nw || !nl || nw === nl) continue;
        const w = Math.max(0.2, Number(p.weight ?? 1.0));
        nw.weightSum += w;
        nl.weightSum += w;
        if (p.isTie) {
            nw.ties += 1;
            nl.ties += 1;
        } else {
            nw.wins += 1;
            nl.losses += 1;
            if (p.aversionDuel) nl.avLosses += 1;
        }
    }

    return nodes.map((n) => {
        let reward = 0.45;
        let aversion = 0.10;
        let isRecoil = false;
        if (n.avLosses > 0) {
            reward = -0.95;
            aversion = 0.92;
            isRecoil = true;
        } else if (n.wins > n.losses) {
            reward = Math.min(1.35, 0.78 + 0.16 * Math.min(3, n.wins));
            aversion = 0.05;
        } else if (n.losses > n.wins) {
            reward = 0.05;
            aversion = 0.22;
        } else if (n.ties > 0) {
            reward = 0.48;
            aversion = 0.10;
        }
        return {
            u: n.u,
            reward,
            aversion,
            isRecoil,
            bookmarked: false,
            weight: 0.85,
            source: 'duel_pseudo',
            fromDuel: true
        };
    });
}

/**
 * Synthesizes a safe, high-predicted-J seed coordinate inside a specific QD perceptual niche cell (0..35).
 */
export function synthesizeNicheSeedCoordinate(cellIdx, options = {}) {
    const cleanIdx = Math.max(0, Math.min(QD_TOTAL_CELLS - 1, Math.floor(Number(cellIdx) || 0)));
    const aBin = Math.floor(cleanIdx / (QD_RHYTHM_BINS * QD_FIELD_BINS));
    const rBin = Math.floor((cleanIdx % (QD_RHYTHM_BINS * QD_FIELD_BINS)) / QD_FIELD_BINS);
    const fBin = cleanIdx % QD_FIELD_BINS;
    const rng = options.rng || Math.random;
    const lockedDims = options.lockedDims || null;
    const stingFloor = options.stingFloorHzByPad || null;
    const surrogate = options.surrogate || null;
    const maxAversion = Number(options.maxAversion ?? 0.28);

    const aRanges = [[0.06, 0.30], [0.40, 0.60], [0.70, 0.94]];
    const rRanges = [[0.04, 0.24], [0.32, 0.50], [0.58, 0.74], [0.82, 0.96]];
    const fRanges = [[0.04, 0.26], [0.38, 0.60], [0.72, 0.96]];
    const [aLo, aHi] = aRanges[aBin] || [0.35, 0.65];
    const [rLo, rHi] = rRanges[rBin] || [0.35, 0.65];
    const [fLo, fHi] = fRanges[fBin] || [0.35, 0.65];

    let bestU = null;
    let bestScore = -Infinity;
    for (let k = 0; k < 24; k++) {
        const u = getDefaultCoordinate();
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            u[d] = clamp01(0.15 + 0.70 * rng());
        }
        const aVal = aLo + rng() * (aHi - aLo);
        const rVal = rLo + rng() * (rHi - rLo);
        const fVal = fLo + rng() * (fHi - fLo);
        u[0] = clamp01(0.55 + 0.35 * rng()); // start on comfortable silkier carrier band
        u[1] = rVal;
        u[4] = aVal;
        u[10] = aVal;
        u[15] = aVal;
        u[17] = fVal;
        u[19] = fVal;
        u[24] = fBin === 2 ? clamp01(0.68 + rng() * 0.28) : (fBin === 0 ? clamp01(rng() * 0.22) : fVal);
        if (fBin === 2) u[20] = clamp01(0.35 + rng() * 0.45);

        let cand = applyLockedDimsToCoord(u, lockedDims);
        if (stingFloor) cand = projectCoordinateAboveStingFloor(cand, stingFloor);
        cand = applyLockedDimsToCoord(cand, lockedDims);

        const matchesCell = computePerceptualDescriptor(cand).cellIdx === cleanIdx;
        let score = matchesCell ? 1.0 : 0.0;
        if (surrogate && typeof surrogate.predict === 'function') {
            const pred = surrogate.predict(cand);
            const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
            const jScore = (pred.muMean || 0) - 0.35 * (pred.muStd || 0);
            score += jScore - (pBad > maxAversion ? 6.0 * (pBad - maxAversion) : 0.5 * pBad);
        }
        if (score > bestScore) {
            bestScore = score;
            bestU = cand;
        }
    }
    return bestU || getDefaultCoordinate();
}

/**
 * Decodes a 20D normalized coordinate `u` into human-readable synthesis parameters (without breath modulation).
 */
export function decodeCoordinateToReadableParams(u) {
    const c = sanitizeCoordinate(u);
    const shapeIdx = Math.min(V0_SHAPE_PRESETS.length - 1, Math.max(0, Math.floor(c[5] * V0_SHAPE_PRESETS.length - 1e-6)));
    const shapePreset = V0_SHAPE_PRESETS[shapeIdx];

    const v0Fc = Math.round(mapLog(c[0], 500, 1400));
    const v0Fp = round1(mapLog(c[1], 8, 75));
    const v0Width = round2(mapLin(c[2], 3.5, 14.0));
    const v0RiseRatio = round2(mapLin(c[3], 0.20, 0.50));
    const v0Rise = round2(Math.max(1.25, Math.min(v0Width * 0.5, v0Width * v0RiseRatio)));
    const v0Focus = round3(c[4]);
    const v0GapMs = round1(mapLin(c[22], 2.5, 6.0));

    const v1Amp = c[6] < 0.015 ? 0 : round3(c[6]);
    const v1Fc = Math.round(mapLog(c[7], 750, 2100));
    const v1FillLock = c[11] >= 0.5;
    const v1Fills = v1FillLock ? (c[8] < 0.45 ? 1 : (c[8] < 0.80 ? 2 : 3)) : 0;
    const v1Fp = v1FillLock ? v0Fp : round1(mapLog(c[8], 15, 115));
    const v1Width = round2(mapLin(c[9], 3.0, 10.0));
    const v1Focus = round3(c[10]);
    const v1ShapeIdx = Math.min(V0_SHAPE_PRESETS.length - 1, Math.max(0, Math.floor(c[21] * V0_SHAPE_PRESETS.length - 1e-6)));
    const v1ShapePreset = V0_SHAPE_PRESETS[v1ShapeIdx];

    const v2Amp = c[12] < 0.015 ? 0 : round3(mapLin(c[12], 0.0, 0.85));
    const v2Fc = Math.round(mapLog(c[13], 950, 2200));
    const v2Fp = round1(mapLog(c[14], 20, 120));
    const v2Focus = round3(c[15]);

    const steer = round3(mapLin(c[16], -0.35, 0.35));
    const ellip = round2(c[17]);
    const jitter = round2(mapLin(c[18], 0.0, 0.30));
    const breathDepth = round2(c[19]);
    const bridgeB = round2(c[20]);
    const motionHz = round2(mapLog(c[23], 0.05, 0.80));
    const motionDepth = round2(c[24]);

    return {
        v0: { amp: 0.92, fc: v0Fc, fp: v0Fp, width: v0Width, rise: v0Rise, riseRatio: v0RiseRatio, gapMs: v0GapMs, focus: v0Focus, shapeIdx, shapePreset },
        v1: { amp: v1Amp, fc: v1Fc, fp: v1Fp, width: v1Width, focus: v1Focus, fillLock: v1FillLock, fills: v1Fills, shapeIdx: v1ShapeIdx, shapePreset: v1ShapePreset },
        v2: { amp: v2Amp, fc: v2Fc, fp: v2Fp, width: 3.5, focus: v2Focus },
        steer,
        ellip,
        jitter,
        breathDepth,
        bridgeB,
        motionHz,
        motionDepth
    };
}

/**
 * Encodes human-readable parameters back into a normalized 20D coordinate `u in [0,1]^20`.
 */
export function encodeReadableParamsToCoordinate(p = {}) {
    const def = getDefaultCoordinate();
    const u = [...def];
    const v0 = p.v0 || {};
    const v1 = p.v1 || {};
    const v2 = p.v2 || {};

    if (v0.fc !== undefined) u[0] = invLog(v0.fc, 500, 1400);
    if (v0.fp !== undefined) u[1] = invLog(v0.fp, 8, 75);
    if (v0.width !== undefined) u[2] = invLin(v0.width, 3.5, 14.0);
    if (v0.riseRatio !== undefined) u[3] = invLin(v0.riseRatio, 0.20, 0.50);
    else if (v0.rise !== undefined && v0.width) u[3] = invLin(v0.rise / Math.max(3.0, v0.width), 0.20, 0.50);
    if (v0.focus !== undefined) u[4] = clamp01(v0.focus);
    if (v0.shapeIdx !== undefined) u[5] = clamp01((Number(v0.shapeIdx) + 0.5) / V0_SHAPE_PRESETS.length);
    if (v0.gapMs !== undefined) u[22] = invLin(v0.gapMs, 2.5, 6.0);

    if (v1.amp !== undefined) u[6] = clamp01(v1.amp);
    if (v1.fc !== undefined) u[7] = invLog(v1.fc, 750, 2100);
    if (v1.fillLock !== undefined) u[11] = v1.fillLock ? 0.80 : 0.20;
    if (v1.fillLock) {
        const fCount = Number(v1.fills) >= 1 ? Math.round(Number(v1.fills)) : 1;
        u[8] = fCount <= 1 ? 0.25 : (fCount === 2 ? 0.62 : 0.90);
    } else if (v1.fp !== undefined) {
        u[8] = invLog(v1.fp, 15, 115);
    }
    if (v1.width !== undefined) u[9] = invLin(v1.width, 3.0, 10.0);
    if (v1.focus !== undefined) u[10] = clamp01(v1.focus);
    if (v1.shapeIdx !== undefined) u[21] = clamp01((Number(v1.shapeIdx) + 0.5) / V0_SHAPE_PRESETS.length);

    if (v2.amp !== undefined) u[12] = invLin(v2.amp, 0.0, 0.85);
    if (v2.fc !== undefined) u[13] = invLog(v2.fc, 950, 2200);
    if (v2.fp !== undefined) u[14] = invLog(v2.fp, 20, 120);
    if (v2.focus !== undefined) u[15] = clamp01(v2.focus);

    if (p.steer !== undefined) u[16] = invLin(p.steer, -0.35, 0.35);
    if (p.ellip !== undefined) u[17] = clamp01(p.ellip);
    if (p.jitter !== undefined) u[18] = invLin(p.jitter, 0.0, 0.30);
    if (p.breathDepth !== undefined) u[19] = clamp01(p.breathDepth);
    if (p.bridgeB !== undefined) u[20] = clamp01(p.bridgeB);
    if (p.motionHz !== undefined) u[23] = invLog(p.motionHz, 0.05, 0.80);
    if (p.motionDepth !== undefined) u[24] = clamp01(p.motionDepth);

    return sanitizeCoordinate(u);
}

/**
 * Decodes coordinate `u` + live session context into a ready-to-send Engine 2 `voices` frame.
 */
export function decodeCoordinateToVoices(u, context = {}) {
    const c = sanitizeCoordinate(u);
    const p = decodeCoordinateToReadableParams(c);
    const ov = context.discreteOverrides || null;
    const v0ShapeIdx = ov && Number.isInteger(ov.v0ShapeIdx) ? ov.v0ShapeIdx : p.v0.shapeIdx;
    const v1ShapeIdx = ov && Number.isInteger(ov.v1ShapeIdx) ? ov.v1ShapeIdx : p.v1.shapeIdx;
    const v1FillLock = ov && ov.v1FillLock !== undefined ? Boolean(ov.v1FillLock) : p.v1.fillLock;
    const v1Fills = ov && Number.isInteger(ov.v1Fills) ? ov.v1Fills : p.v1.fills;
    const sp = V0_SHAPE_PRESETS[v0ShapeIdx] || p.v0.shapePreset;
    const sp1 = V0_SHAPE_PRESETS[v1ShapeIdx] || p.v1.shapePreset || V0_SHAPE_PRESETS[0];

    const topo = finiteInt(context.topology ?? context.topo ?? 2, 2, 1, 4);
    const bCap = finiteFloat(context.bCap ?? context.scrotumBCap ?? FOCSTIM_DEFAULT_SCROTUM_B_CAP, FOCSTIM_DEFAULT_SCROTUM_B_CAP, 0.15, 1.0, 2);
    const breathWave = finiteFloat(context.breathWave ?? 0.0, 0.0, -1.0, 1.0, 3);
    const panX = finiteFloat(context.panX ?? 0.0, 0.0, -1.0, 1.0, 3);
    const panY = finiteFloat(context.panY ?? 0.0, 0.0, -1.0, 1.0, 3);
    const stingFloors = context.stingFloorHzByPad || null;

    const bd = p.breathDepth;
    const rateScale = 1.0 + bd * 0.16 * breathWave;
    const focusShift = bd * 0.14 * breathWave;
    const ampBreath = 1.0 - bd * 0.14 * (0.5 * (1.0 - breathWave));

    // Autonomous 3P Spatial Oscillator LFO (continuous integrated phase or relative time; zero epoch scrambling)
    const md = p.motionDepth || 0;
    let motionAngle = 0;
    if (md > 0.01) {
        if (typeof context.motionPhase01 === 'number' && Number.isFinite(context.motionPhase01)) {
            motionAngle = 2 * Math.PI * context.motionPhase01;
        } else {
            const rawMs = Number.isFinite(Number(context.nowMs)) ? Number(context.nowMs) : 0;
            const tSec = rawMs > 1e9 ? ((rawMs - _MODULE_EPOCH_MS) / 1000) : (rawMs / 1000);
            const motionHzRaw = mapLog(c[23], 0.05, 0.80);
            motionAngle = 2 * Math.PI * motionHzRaw * tSec;
        }
    }
    const motionWave = md > 0.01 ? Math.sin(motionAngle) : 0;
    const motionCos = md > 0.01 ? Math.cos(motionAngle) : 0;

    const bOscMod = md > 0.01 ? (0.60 + 0.60 * Math.abs(motionCos)) : 1.0;
    const bV0 = clamp01(p.bridgeB * bOscMod);
    const bV1 = clamp01(p.bridgeB * 0.85 * bOscMod);
    const bV2 = clamp01(p.bridgeB * 0.75 * (md > 0.01 ? (0.60 + 0.60 * Math.abs(motionWave)) : 1.0));

    const w0 = focusToElectrodeWeights(p.v0.focus + focusShift + md * 0.46 * motionWave, topo, bCap, panX, panY, bV0);
    const w1 = focusToElectrodeWeights(p.v1.focus + focusShift * 0.6 - md * 0.42 * motionWave, topo, bCap, panX, panY, bV1);
    const w2 = focusToElectrodeWeights(p.v2.focus + focusShift * 0.4 + md * 0.38 * motionCos, topo, bCap, panX, panY, bV2);

    const fc0 = applyStingFloor(p.v0.fc, w0, topo, stingFloors);
    const fc1 = applyStingFloor(p.v1.fc, w1, topo, stingFloors);
    const fc2 = applyStingFloor(p.v2.fc, w2, topo, stingFloors);

    const fp0 = finiteFloat(p.v0.fp * rateScale, p.v0.fp, 1.0, 150.0, 1);
    const v1BaseFp = v1FillLock ? fp0 : round1(mapLog(c[8], 15, 115));
    const fp1 = v1FillLock ? fp0 : finiteFloat(v1BaseFp * rateScale, v1BaseFp, 1.0, 150.0, 1);
    const fp2 = finiteFloat(p.v2.fp * rateScale, p.v2.fp, 1.0, 150.0, 1);

    // Sub-threshold iso-loudness compensation across multiplet densities (1x vs 2x vs 3x & V1 fills)
    const v0IsoScale = Math.max(0.86, Math.min(1.04, Math.pow(2.0 / Math.max(1, sp.mult), 0.22)));
    const v1EffMult = Math.max(1, sp1.mult) * (v1FillLock ? Math.max(1, v1Fills) : 1.0);
    const v1IsoScale = Math.max(0.76, Math.min(1.04, Math.pow(2.0 / v1EffMult, 0.18)));

    const raw0 = Math.max(0.78, Math.min(0.96, p.v0.amp * ampBreath * v0IsoScale));
    const raw1 = p.v1.amp > 0 ? p.v1.amp * (0.90 + 0.10 * ((breathWave + 1) * 0.5)) * v1IsoScale : 0.0;
    const raw2 = p.v2.amp > 0 ? p.v2.amp * ampBreath : 0.0;
    const sumAmp = raw0 + raw1 + raw2;
    const normScale = sumAmp > 2.20 ? Math.sqrt(2.20 / sumAmp) : 1.0;

    const v0Amp = finiteFloat(raw0 * normScale, 0.88, 0.72, 1.0, 3);
    const v1Amp = raw1 > 0 ? finiteFloat(raw1 * normScale, raw1, 0.015, 0.96, 3) : 0.0;
    const v2Amp = raw2 > 0 ? finiteFloat(raw2 * normScale, raw2, 0.015, 0.85, 3) : 0.0;

    const s0 = [sp.mult, sp.contour, p.jitter, 0, p.v0.gapMs ?? sp.gapMs, sp.cit];
    const s1 = p.v1.amp > 0
        ? [sp1.mult, sp1.contour, round2(p.jitter * 0.8), v1FillLock ? v1Fills : 0, sp1.gapMs, sp1.cit]
        : [1, 0, 0, 0, 4.0, 0];
    const s2 = p.v2.amp > 0
        ? [1, 2, round2(p.jitter * 0.5), 0, 4.0, 0]
        : [1, 0, 0, 0, 4.0, 0];

    const steerOut = finiteFloat(p.steer + bd * 0.12 * breathWave + md * 0.14 * motionCos, p.steer, -0.45, 0.45, 3);
    const spatialFlip = (md > 0.20 && p.ellip > 0.20) ? (motionWave < 0) : false;
    const breathFlip = (breathWave < -0.25 && p.ellip > 0.35);
    const handOut = (spatialFlip !== breathFlip) ? 1 : 0;

    return {
        engine: 2,
        ellip: p.ellip,
        hand: handOut,
        b_cap: bCap,
        xf_seq: finiteInt(context.xfSeq ?? 0, 0, 0, 65535),
        xf_s: finiteFloat(context.xfSec ?? 1.5, 1.5, 0.0, 10.0, 2),
        ...(context.tauUs !== undefined ? { tau_us: finiteFloat(context.tauUs, 355, 50, 600, 0) } : {}),
        ...(context.shannonK !== undefined ? { shannon_k: finiteFloat(context.shannonK, FOCSTIM_DEFAULT_SHANNON_K, 0.94, 2.0, 2) } : {}),
        ...(context.peelEn !== undefined ? { peel_en: context.peelEn ? 1 : 0 } : {}),
        ...(context.antiHab !== undefined && context.antiHab !== null ? { anti_hab: context.antiHab ? 1 : 0 } : {}),
        ...(context.restS !== undefined && context.restS !== null ? { rest_s: finiteFloat(context.restS, 30, 0, 90, 0) } : {}),
        ...(context.restEveryS !== undefined && context.restEveryS !== null ? { rest_every_s: finiteFloat(context.restEveryS, 150, 60, 600, 0) } : {}),
        steer: steerOut,
        v0: [v0Amp, fc0, fp0, p.v0.width, w0[0], w0[1], w0[2], w0[3], p.v0.rise],
        v1: [v1Amp, fc1, fp1, p.v1.width, w1[0], w1[1], w1[2], w1[3], round2(Math.max(1.25, p.v1.width * 0.35))],
        v2: [v2Amp, fc2, fp2, 3.5, w2[0], w2[1], w2[2], w2[3], 1.5],
        s0,
        s1,
        s2
    };
}

/**
 * Generates representative 20D coordinates for all 15 built-in V3 receptor modes.
 */
export function getBuiltInModePrototypes() {
    return FOCSTIM_V3_MODES.map((m, idx) => {
        const triad = synthesizeFocStimVoiceTriadForMode(m.id, { topo: 2, engine: 2, breath: 0.2, dadt: 0.2 });
        const v0 = triad.v0 || [0.85, 850, 45, 5, 1, 0.3, 1, 0];
        const v1 = triad.v1 || [0.6, 1500, 60, 3.5, 1, 0.2, 0.3, 0];
        const v2 = triad.v2 || [0.0, 1500, 80, 3.0, 1, 0.2, 0.3, 0];
        const focusOf = (vt) => {
            const wA = Number(vt[4]) || 0;
            const wC = Number(vt[6]) || 0;
            if (wA + wC < 1e-4) return 0.5;
            return clamp01(wA / (wA + wC));
        };
        const isFill = idx === 0 || idx === 1 || idx === 4 || idx === 6 || idx >= 9;
        const fills = idx >= 12 ? 2 : 1;
        const shapeIdx = (idx === 2 || idx === 5) ? 5 : (idx === 11 ? 6 : (idx === 6 || idx === 7 ? 2 : 1));
        const protoEllip  = [0.35, 0.20, 0.42, 0.55, 0.78, 0.25, 0.48, 0.60, 0.18, 0.32, 0.52, 0.15, 0.65, 0.12, 0.45];
        const protoBridge = [0.62, 0.38, 0.55, 0.75, 0.68, 0.40, 0.70, 0.52, 0.32, 0.48, 0.65, 0.28, 0.58, 0.42, 0.72];
        const protoMHz    = [0.16, 0.12, 0.28, 0.22, 0.36, 0.14, 0.45, 0.55, 0.18, 0.20, 0.32, 0.15, 0.40, 0.10, 0.25];
        const protoMDepth = [0.72, 0.22, 0.58, 0.82, 0.65, 0.18, 0.76, 0.48, 0.00, 0.35, 0.55, 0.00, 0.62, 0.45, 0.78];
        const u = encodeReadableParamsToCoordinate({
            v0: {
                fc: Math.max(500, Math.min(1400, v0[1] || 850)),
                fp: Math.max(8, Math.min(75, v0[2] || 45)),
                width: Math.max(3.5, Math.min(14, v0[3] || 5)),
                rise: Math.max(1.25, (v0[3] || 5) * 0.32),
                focus: idx === 13 || idx === 14 ? 0.30 : focusOf(v0),
                shapeIdx,
                gapMs: V0_SHAPE_PRESETS[shapeIdx]?.gapMs || 3.5
            },
            v1: {
                amp: v1[0] || 0,
                fc: Math.max(750, Math.min(2100, v1[1] || 1500)),
                fp: Math.max(15, Math.min(115, v1[2] || 60)),
                width: Math.max(3.0, Math.min(10, v1[3] || 3.5)),
                focus: idx >= 8 ? 0.92 : Math.max(0.65, focusOf(v1)),
                fillLock: isFill,
                fills,
                shapeIdx: (idx === 2 || idx === 5) ? 2 : 0
            },
            v2: {
                amp: v2[0] || 0,
                fc: Math.max(950, Math.min(2200, v2[1] || 1500)),
                fp: Math.max(20, Math.min(120, v2[2] || 80)),
                focus: focusOf(v2)
            },
            steer: triad.steer || 0,
            ellip: protoEllip[idx % protoEllip.length],
            jitter: idx === 7 ? 0.14 : 0.06,
            breathDepth: idx === 10 || idx === 13 ? 0.25 : 0.65,
            bridgeB: protoBridge[idx % protoBridge.length],
            motionHz: protoMHz[idx % protoMHz.length],
            motionDepth: protoMDepth[idx % protoMDepth.length]
        });
        return { modeId: m.id, name: m.name, u };
    });
}

let _cachedPrototypes = null;
function getCachedPrototypesMap() {
    if (!_cachedPrototypes) {
        _cachedPrototypes = new Map();
        for (const p of getBuiltInModePrototypes()) {
            _cachedPrototypes.set(p.modeId, p.u);
        }
    }
    return _cachedPrototypes;
}

/**
 * Upgrades a legacy 20D coordinate to 25D using the exact physical defaults 20D sessions transmitted.
 */
export function upgradeLegacy20DCoordinate(u20) {
    if (!Array.isArray(u20) || u20.length !== 20) {
        return sanitizeCoordinate(u20);
    }
    const def = getDefaultCoordinate();
    const u = [...def];
    for (let i = 0; i < 20; i++) {
        u[i] = clamp01(u20[i]);
    }
    const shapeIdx = Math.min(V0_SHAPE_PRESETS.length - 1, Math.max(0, Math.floor(u[5] * V0_SHAPE_PRESETS.length - 1e-6)));
    const v0GapMs = V0_SHAPE_PRESETS[shapeIdx]?.gapMs ?? 3.5;
    u[20] = def[20];
    u[21] = 0.5 / V0_SHAPE_PRESETS.length;
    u[22] = invLin(v0GapMs, 2.5, 6.0);
    u[23] = def[23];
    u[24] = 0.0;
    return sanitizeCoordinate(u);
}

/**
 * Reconstructs a 25D coordinate from a historical telemetry snapshot or segment.
 */
export function reconstructCoordinateFromTelemetrySnapshot(snap = {}) {
    if (Array.isArray(snap.nU) && snap.nU.length === SENSATION_SPACE_DIM) {
        return sanitizeCoordinate(snap.nU);
    }
    if (Array.isArray(snap.nU) && snap.nU.length === 20) {
        return upgradeLegacy20DCoordinate(snap.nU);
    }
    const protoMap = getCachedPrototypesMap();
    const modeId = String(snap.mode || snap.receptorMode || 'krause_harmonic_tide');
    const base = protoMap.get(modeId) || getDefaultCoordinate();
    const u = [...base];

    const isFiniteNum = (v) => v !== undefined && v !== null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v));
    const hasEllip = isFiniteNum(snap.ellip);
    const hasBCap = isFiniteNum(snap.scrotumBCap);

    if (isFiniteNum(snap.v0Fc) && Number(snap.v0Fc) >= 300) u[0] = invLog(Math.max(500, Math.min(1400, Number(snap.v0Fc))), 500, 1400);
    if (isFiniteNum(snap.v0Hz) && Number(snap.v0Hz) >= 1)   u[1] = invLog(Math.max(8, Math.min(75, Number(snap.v0Hz))), 8, 75);
    if (isFiniteNum(snap.v1Fc) && Number(snap.v1Fc) >= 300) u[7] = invLog(Math.max(750, Math.min(2100, Number(snap.v1Fc))), 750, 2100);
    if (hasEllip) u[17] = clamp01(Number(snap.ellip));

    // Firmware forces split_root_tip = true for modes 8..14 regardless of spatialMode
    const modeIdx = modeIdToIndex(modeId);
    const isModeSplit = modeIdx >= 8;
    const hasExplicitSpatial = snap.spatial !== undefined && snap.spatial !== null && String(snap.spatial).length > 0;
    const spatialIdx = hasExplicitSpatial ? spatialModeToIndex(snap.spatial) : -1;
    const splitActive = isModeSplit || spatialIdx === 3;

    if (splitActive) {
        u[4] = Math.min(u[4], 0.24);
        u[10] = Math.max(u[10], 0.90);
        if (!hasEllip) u[17] = Math.min(u[17], 0.15);
        u[24] = Math.min(u[24], 0.25);
    } else if (hasExplicitSpatial) {
        if (spatialIdx === 0) {
            u[24] = Math.max(u[24], 0.55);
            if (!hasEllip) u[17] = Math.min(u[17], 0.28);
        } else if (spatialIdx === 1) {
            u[17] = Math.max(u[17], 0.65);
            u[24] = Math.max(u[24], 0.45);
        } else if (spatialIdx === 2) {
            u[16] = Math.max(u[16], 0.65);
            u[10] = Math.max(u[10], 0.80);
        } else if (spatialIdx === 4) {
            u[4] = Math.max(u[4], 0.65);
            u[10] = Math.max(u[10], 0.88);
            if (!hasEllip) u[17] = Math.max(u[17], 0.35);
        } else if (spatialIdx === 5) {
            if (!hasEllip) u[17] = Math.max(u[17], 0.55);
            if (!hasBCap) u[20] = Math.max(u[20], 0.65);
        }
    }

    if (isFiniteNum(snap.panY) && Math.abs(Number(snap.panY)) > 0.05) {
        u[4] = clamp01(u[4] + Number(snap.panY) * 0.25);
        u[10] = clamp01(u[10] + Number(snap.panY) * 0.20);
    }
    if (snap.jitterEn !== undefined && snap.jitterEn !== null) {
        u[18] = snap.jitterEn ? Math.max(u[18], 0.50) : 0.0;
    }
    if (snap.m8v !== undefined && snap.m8v !== null) {
        if (isFiniteNum(snap.m8v)) {
            const m8 = Number(snap.m8v);
            if (m8 === 1) {
                u[5] = (1 + 0.5) / V0_SHAPE_PRESETS.length; // velvet_2x doublet
                u[22] = invLin(5.0, 2.5, 6.0);
                u[11] = 0.80;
                u[8] = 0.25; // 1 fill
            } else if (m8 === 2) {
                u[1] = invLog(20, 8, 75);
                u[5] = (1 + 0.5) / V0_SHAPE_PRESETS.length;
                u[22] = invLin(4.0, 2.5, 6.0);
                u[11] = 0.80;
                u[8] = 0.90; // 3 fills
            } else {
                u[5] = (0 + 0.5) / V0_SHAPE_PRESETS.length; // flat_1x smooth fill
                u[11] = 0.80;
                u[8] = 0.62; // 2 fills
            }
        } else if (typeof snap.m8v === 'boolean') {
            u[5] = ((snap.m8v ? 1 : 0) + 0.5) / V0_SHAPE_PRESETS.length;
        }
    }
    if (hasBCap) {
        const bCap = clamp01(Number(snap.scrotumBCap));
        const bShift = (bCap - 0.5) * 0.20;
        u[4] = clamp01(u[4] + bShift);
        u[10] = clamp01(u[10] + bShift);
        u[20] = clamp01(bCap);
    }
    return sanitizeCoordinate(u);
}

/**
 * Extracts both training trials AND implicit within-session preference duels `{ trials, pairs }`
 * from a saved FocStimSessionTelemetry JSON.
 */
export function reconstructSessionTrainingData(session, matchups = FEEL_LAB_MATCHUPS) {
    if (!session || typeof session !== 'object') return { trials: [], pairs: [] };
    const out = [];
    const pairs = [];
    const samples = Array.isArray(session.samples) ? session.samples : [];
    const segments = Array.isArray(session.modeSegments) ? session.modeSegments : [];
    const recoils = Array.isArray(session.recoils) ? session.recoils : [];
    const bookmarks = Array.isArray(session.bookmarks) ? session.bookmarks : [];
    const events = Array.isArray(session.events) ? session.events : [];
    const ratingTags = new Set(Array.isArray(session.rating?.tags) ? session.rating.tags.map(String) : []);
    const sessionPleasure = Number(session.rating?.pleasure);
    const sessionRatingOffset = Number.isFinite(sessionPleasure) && sessionPleasure > 0
        ? (sessionPleasure - 3.0) * 0.15
        : 0.0;
    const sortedAllSamples = samples
        .filter(s => s && Number.isFinite(Number(s.t)))
        .slice()
        .sort((a, b) => Number(a.t) - Number(b.t));
    const findNearestSample = (tSec, maxDeltaSec = 2.5) => {
        if (!Number.isFinite(tSec) || sortedAllSamples.length === 0) return null;
        let lo = 0;
        let hi = sortedAllSamples.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (Number(sortedAllSamples[mid].t) < tSec) lo = mid + 1;
            else hi = mid;
        }
        let best = sortedAllSamples[lo];
        let bestD = Math.abs(Number(best.t) - tSec);
        if (lo > 0) {
            const prev = sortedAllSamples[lo - 1];
            const prevD = Math.abs(Number(prev.t) - tSec);
            if (prevD < bestD) { best = prev; bestD = prevD; }
        }
        return bestD <= maxDeltaSec ? best : null;
    };

    const applyAntiHabAndSessionTags = (u, dwellSec, potSlope, reward, aversion, isQuickSkip) => {
        if (!isQuickSkip && dwellSec >= 120 && potSlope !== null && potSlope >= -1.5 && potSlope <= 0.8) {
            reward += Math.min(0.28, ((dwellSec - 90) / 300) * 0.28);
        }
        if (ratingTags.has('great_flow') && !isQuickSkip && dwellSec >= 35) {
            reward += 0.14;
        }
        if (ratingTags.has('glans_sting')) {
            const v0GlansLow = u[4] >= 0.55 && mapLog(u[0], 500, 1400) < 1000;
            const v1GlansLow = u[6] > 0.30 && u[10] >= 0.75 && mapLog(u[7], 750, 2100) < 1350;
            if (v0GlansLow || v1GlansLow) {
                reward -= 0.18;
                aversion = Math.min(0.80, aversion + 0.22);
            }
        }
        if (ratingTags.has('scrotum_sting') && u[20] >= 0.48) {
            reward -= 0.18;
            aversion = Math.min(0.80, aversion + 0.22);
        }
        if (ratingTags.has('numbness') && dwellSec >= 60 && potSlope !== null && potSlope > 1.5) {
            reward -= 0.20;
        }
        return { reward, aversion };
    };

    const neuralGroups = [];
    // 1. If session has direct neural samples (nU), group contiguous windows
    let curGroup = null;
    const flushGroup = (isLastGroup = false) => {
        if (!curGroup || curGroup.samples.length < 2) return;
        const first = curGroup.samples[0];
        const last = curGroup.samples[curGroup.samples.length - 1];
        const dwellSec = Math.max(1, last.t - first.t);
        const potSlope = computeSlopePerMin(curGroup.samples.map(s => ({ tSec: s.t, val: s.pot })));
        const clampedFrac = curGroup.samples.filter(s => s.vUtil > 0.96 || (Array.isArray(s.peel) && s.peel.some(p => p >= 2))).length / curGroup.samples.length;
        const rDwell = Math.min(1.22, Math.log1p(Math.min(480, dwellSec) / 30) / Math.log1p(240 / 30));
        let reward = rDwell + sessionRatingOffset - 0.35 * clampedFrac;
        let aversion = 0.0;
        const isQuickSkip = dwellSec < 15;
        if (isQuickSkip) {
            reward -= 0.55 * (1 - dwellSec / 15);
            // Quick-skips indicate low interest, NOT a painful hardware recoil — keep aversion mild
            aversion = dwellSec < 5 ? 0.30 : 0.15;
        }
        if (potSlope !== null && dwellSec >= 25 && potSlope > 3.0) {
            reward -= Math.min(0.35, (potSlope - 3.0) * 0.04);
        }
        const adj = applyAntiHabAndSessionTags(curGroup.u, dwellSec, potSlope, reward, aversion, isQuickSkip);
        reward = adj.reward;
        aversion = adj.aversion;
        const hasEdgeOrBookmark = events.some(e => e.t >= first.t && e.t <= last.t && (e.kind === 'edge' || e.kind === 'summit' || e.kind === 'contraction'))
            || bookmarks.some(b => b.t >= first.t && b.t <= last.t);
        const trial = {
            u: sanitizeCoordinate(curGroup.u),
            reward: Math.max(-1.5, Math.min(2.0, reward)),
            aversion,
            dwellSec,
            potSlope: potSlope !== null ? Number(potSlope.toFixed(2)) : null,
            clampedFrac: Number(clampedFrac.toFixed(2)),
            quickSkip: isQuickSkip && !hasEdgeOrBookmark,
            isRecoil: false,
            recoilCount: 0,
            censored: Boolean(hasEdgeOrBookmark || (isLastGroup && dwellSec >= 10)),
            weight: 0.9,
            source: 'telemetry',
            fromNeuralU: true
        };
        out.push(trial);
        neuralGroups.push(trial);
    };

    for (const s of samples) {
        const isDiscreteNeural = s && s.nMode !== 'smart' && s.nMode !== 'browse_is' && s.nMode !== 'saved_mode' && s.nMode !== 'duel' && s.nMode !== 'sweep' && Array.isArray(s.nU)
            && (s.nU.length === SENSATION_SPACE_DIM || s.nU.length === 20);
        if (isDiscreteNeural) {
            const u25 = s.nU.length === 20 ? upgradeLegacy20DCoordinate(s.nU) : sanitizeCoordinate(s.nU);
            const key = u25.map(v => Math.round(v * 20)).join(',');
            if (!curGroup || curGroup.key !== key) {
                flushGroup(false);
                curGroup = { key, u: u25, samples: [s] };
            } else {
                curGroup.samples.push(s);
            }
        } else if (curGroup) {
            flushGroup(false);
            curGroup = null;
        }
    }
    flushGroup(true);

    for (let i = 1; i < neuralGroups.length; i++) {
        const prev = neuralGroups[i - 1];
        const cur = neuralGroups[i];
        if (coordinateDistance(prev.u, cur.u) < 0.04) continue;
        if (cur.dwellSec >= 40 && prev.dwellSec < 15 && (prev.quickSkip || prev.aversion >= 0.15)) {
            pairs.push({ uWin: cur.u, uLose: prev.u, weight: Math.min(1.4, 0.7 + 0.3 * Math.log(cur.dwellSec / Math.max(1, prev.dwellSec))), fromNeuralU: true });
        } else if (prev.dwellSec >= 40 && cur.dwellSec < 15 && (cur.quickSkip || cur.aversion >= 0.15)) {
            pairs.push({ uWin: prev.u, uLose: cur.u, weight: Math.min(1.4, 0.7 + 0.3 * Math.log(prev.dwellSec / Math.max(1, cur.dwellSec))), fromNeuralU: true });
        }
    }

    // 2. Reconstruct from legacy modeSegments (O(S + M) monotonic cursor scan + sub-window sampling)
    const segTrials = [];
    if (out.length === 0 && segments.length > 0) {
        const sortedSegs = segments.slice().sort((a, b) => (Number(a.startSec) || 0) - (Number(b.startSec) || 0));
        const sortedSamples = samples.slice().sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
        const sortedEvents = events.slice().sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
        const sortedBookmarks = bookmarks.slice().sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
        let sCursor = 0;
        let eCursor = 0;
        let bCursor = 0;
        for (const seg of sortedSegs) {
            const startT = Number(seg.startSec) || 0;
            const dwellSec = Math.max(0, Number(seg.dwellSec) || 0);
            if (dwellSec < 2) continue;
            const endT = startT + dwellSec;

            while (sCursor < sortedSamples.length && (Number(sortedSamples[sCursor].t) || 0) < startT) sCursor++;
            const matching = [];
            for (let j = sCursor; j < sortedSamples.length && (Number(sortedSamples[j].t) || 0) <= endT; j++) {
                if (sortedSamples[j].mode === seg.mode) {
                    matching.push(sortedSamples[j]);
                }
            }
            const rep = matching.length > 0
                ? matching[Math.floor(matching.length / 2)]
                : { mode: seg.mode, spatial: session.meta?.spatialMode };
            const u = reconstructCoordinateFromTelemetrySnapshot(rep);

            while (eCursor < sortedEvents.length && (Number(sortedEvents[eCursor].t) || 0) < startT) eCursor++;
            let segEdges = 0;
            for (let j = eCursor; j < sortedEvents.length && (Number(sortedEvents[j].t) || 0) <= endT; j++) {
                const k = sortedEvents[j].kind;
                if (k === 'edge' || k === 'summit' || k === 'contraction') segEdges++;
            }

            while (bCursor < sortedBookmarks.length && (Number(sortedBookmarks[bCursor].t) || 0) < startT) bCursor++;
            let segBookmarks = 0;
            for (let j = bCursor; j < sortedBookmarks.length && (Number(sortedBookmarks[j].t) || 0) <= endT; j++) {
                segBookmarks++;
            }

            const rDwell = Math.min(1.22, Math.log1p(Math.min(480, dwellSec) / 30) / Math.log1p(240 / 30));
            let reward = rDwell + sessionRatingOffset + segEdges * 0.45 + segBookmarks * 0.65;
            let aversion = 0.0;
            const isQuickSkipSeg = Boolean(seg.quickSkip && segEdges === 0 && segBookmarks === 0);
            if (isQuickSkipSeg) {
                reward -= 0.6 * (1 - Math.min(15, dwellSec) / 15);
                aversion = dwellSec < 6 ? 0.30 : 0.15;
            }
            const segSlope = (seg.potSlopePctPerMin !== null && seg.potSlopePctPerMin !== undefined)
                ? Number(seg.potSlopePctPerMin)
                : null;
            if (segSlope !== null && segSlope > 3.0 && dwellSec >= 25) {
                reward -= Math.min(0.35, (segSlope - 3.0) * 0.04);
            }
            const adj = applyAntiHabAndSessionTags(u, dwellSec, segSlope, reward, aversion, isQuickSkipSeg);
            const clampedReward = Math.max(-1.5, Math.min(2.0, adj.reward));
            const isCensored = Boolean(segEdges > 0 || segBookmarks > 0);
            const segTrial = {
                u,
                reward: clampedReward,
                aversion: adj.aversion,
                dwellSec,
                potSlope: segSlope !== null && Number.isFinite(segSlope) ? Number(segSlope.toFixed(2)) : null,
                quickSkip: Boolean(seg.quickSkip),
                isRecoil: false,
                recoilCount: 0,
                censored: isCensored,
                weight: 0.75,
                source: 'telemetry'
            };
            out.push(segTrial);
            segTrials.push(segTrial);

            // Sub-window extra anchor on long sustained segments (> 45s) if samples drifted
            if (dwellSec > 45 && matching.length >= 4 && !seg.quickSkip) {
                const lateRep = matching[Math.floor(matching.length * 0.8)];
                const uLate = reconstructCoordinateFromTelemetrySnapshot(lateRep);
                if (coordinateDistance(u, uLate) > 0.04) {
                    out.push({
                        u: uLate,
                        reward: clampedReward,
                        aversion: adj.aversion,
                        dwellSec,
                        potSlope: segTrial.potSlope,
                        censored: isCensored,
                        weight: 0.55,
                        source: 'telemetry'
                    });
                }
            }
        }

        // Mine implicit within-session transition duels across consecutive segments
        for (let i = 1; i < segTrials.length; i++) {
            const prev = segTrials[i - 1];
            const cur = segTrials[i];
            if (coordinateDistance(prev.u, cur.u) < 0.04) continue;
            if (prev.quickSkip && !cur.quickSkip && (cur.dwellSec >= 40 || cur.censored)) {
                pairs.push({
                    uWin: cur.u,
                    uLose: prev.u,
                    weight: Math.min(1.35, 0.75 + 0.25 * Math.log(Math.max(2, cur.dwellSec) / Math.max(1, prev.dwellSec)))
                });
            } else if (!prev.quickSkip && cur.quickSkip && (prev.dwellSec >= 40 || prev.censored)) {
                pairs.push({
                    uWin: prev.u,
                    uLose: cur.u,
                    weight: Math.min(1.35, 0.75 + 0.25 * Math.log(Math.max(2, prev.dwellSec) / Math.max(1, cur.dwellSec)))
                });
            } else if (Math.abs(cur.reward - prev.reward) >= 0.55) {
                const win = cur.reward > prev.reward ? cur : prev;
                const lose = cur.reward > prev.reward ? prev : cur;
                pairs.push({ uWin: win.u, uLose: lose.u, weight: 0.8 });
            }
        }
    }

    // 3. Explicit Sweet-Spot Bookmarks (high-confidence positive)
    for (const bm of bookmarks) {
        if (!bm) continue;
        const nearest = Number.isFinite(Number(bm.t)) ? findNearestSample(Number(bm.t), 2.5) : null;
        if (nearest?.nMode === 'browse_is' || bm.nMode === 'browse_is') continue;
        const mergedBm = { ...bm };
        if (!Array.isArray(mergedBm.nU) && Array.isArray(nearest?.nU)) mergedBm.nU = nearest.nU;
        if ((mergedBm.ellip === undefined || mergedBm.ellip === null) && Number.isFinite(Number(nearest?.ellip))) {
            mergedBm.ellip = nearest.ellip;
        }
        out.push({
            u: reconstructCoordinateFromTelemetrySnapshot(mergedBm),
            reward: Math.min(2.0, 1.55 + sessionRatingOffset),
            aversion: 0.0,
            bookmarked: true,
            censored: false,
            weight: 1.25,
            source: 'telemetry',
            fromNeuralU: Boolean(Array.isArray(mergedBm.nU))
        });
    }

    // 4. Explicit Recoils (high-confidence negative / sting aversion) + aversion duels against sustained safe dwells
    let safeForRecoilDuel = null;
    for (const t of out) {
        if (!t.isRecoil && (t.dwellSec || 0) >= 40 && (t.aversion ?? 0) < 0.20) {
            if (!safeForRecoilDuel || (t.reward ?? -Infinity) > (safeForRecoilDuel.reward ?? -Infinity)) {
                safeForRecoilDuel = t;
            }
        }
    }
    for (const rec of recoils) {
        if (!rec) continue;
        const nearest = Number.isFinite(Number(rec.t)) ? findNearestSample(Math.max(0, Number(rec.t) - 0.5), 2.5) : null;
        const mergedPrior = { ...(rec.prior500ms || {}) };
        if (!Array.isArray(mergedPrior.nU) && Array.isArray(nearest?.nU)) mergedPrior.nU = nearest.nU;
        if ((mergedPrior.ellip === undefined || mergedPrior.ellip === null) && nearest && nearest.ellip !== undefined && nearest.ellip !== null && Number.isFinite(Number(nearest.ellip))) {
            mergedPrior.ellip = nearest.ellip;
        }
        const recU = reconstructCoordinateFromTelemetrySnapshot(mergedPrior);
        out.push({
            u: recU,
            reward: -1.15,
            aversion: 1.0,
            isRecoil: true,
            recoilCount: 1,
            censored: false,
            weight: 1.1,
            source: 'telemetry',
            fromNeuralU: Boolean(Array.isArray(mergedPrior.nU))
        });
        if (safeForRecoilDuel && coordinateDistance(safeForRecoilDuel.u, recU) > 0.04) {
            pairs.push({
                uWin: safeForRecoilDuel.u,
                uLose: recU,
                weight: 1.1,
                isTie: false,
                aversionDuel: true,
                fromNeuralU: Boolean(Array.isArray(mergedPrior.nU) && safeForRecoilDuel?.fromNeuralU)
            });
        }
    }

    // 5. In-session Blind Feel Lab verdicts & Neural iS A/B Duel verdicts logged as events
    const rawStart = Number(session.startedAtMs);
    const parsedIso = session.meta?.startedAtIso ? Date.parse(session.meta.startedAtIso) : NaN;
    const sessionStartMs = Number.isFinite(rawStart) && rawStart > 0
        ? rawStart
        : (Number.isFinite(parsedIso) ? parsedIso : null);

    const flEvents = events.filter(e => e && e.kind === 'feel_lab_verdict' && e.pairId);
    if (flEvents.length > 0 && Array.isArray(matchups) && matchups.length > 0) {
        const flWithTs = flEvents.map(e => ({
            ...e,
            tsMs: sessionStartMs !== null ? Math.round(sessionStartMs + (Number(e.t) || 0) * 1000) : null
        }));
        for (const p of reconstructPairsFromFeelLabRounds(flWithTs, matchups)) {
            pairs.push(p);
        }
    }

    const duelEvents = events.filter(e => e && e.kind === 'neural_duel_verdict' && Array.isArray(e.uWin) && Array.isArray(e.uLose));
    for (const e of duelEvents) {
        const uWin = e.uWin.length === 20 ? upgradeLegacy20DCoordinate(e.uWin) : (e.uWin.length === SENSATION_SPACE_DIM ? sanitizeCoordinate(e.uWin) : null);
        const uLose = e.uLose.length === 20 ? upgradeLegacy20DCoordinate(e.uLose) : (e.uLose.length === SENSATION_SPACE_DIM ? sanitizeCoordinate(e.uLose) : null);
        if (!uWin || !uLose || coordinateDistance(uWin, uLose) < 1e-4) continue;
        pairs.push({
            id: e.duelId || e.id || `tel_duel_${Math.round((Number(e.t) || 0) * 1000)}_${pairs.length}`,
            ts: sessionStartMs !== null ? Math.round(sessionStartMs + (Number(e.t) || 0) * 1000) : undefined,
            uWin,
            uLose,
            weight: Math.max(0.2, Math.min(2.0, Number(e.weight ?? 1.35))),
            isTie: Boolean(e.isTie),
            aversionDuel: Boolean(e.aversionDuel),
            isExplicitDuel: true,
            fromNeuralU: true,
            tags: Array.isArray(e.tags) ? e.tags.map(String) : [],
            source: 'neural_duel'
        });
    }

    return { trials: out, pairs };
}

/**
 * Extracts training trials `{ u, reward, aversion, weight, source }` from a saved FocStimSessionTelemetry JSON.
 */
export function reconstructSamplesFromTelemetrySession(session) {
    return reconstructSessionTrainingData(session).trials;
}

/**
 * Converts Blind Feel Lab 1-vs-2 rounds into Bradley-Terry pairwise comparisons `{ uWin, uLose, weight }`.
 */
export function reconstructPairsFromFeelLabRounds(feelLabRounds = [], matchups = FEEL_LAB_MATCHUPS) {
    if (!Array.isArray(feelLabRounds) || feelLabRounds.length === 0) return [];
    const byId = new Map((matchups || []).map(m => [m.id, m]));
    const pairs = [];
    for (const r of feelLabRounds) {
        if (!r || (r.winnerOrig !== 'A' && r.winnerOrig !== 'B' && r.winnerOrig !== 'tie')) continue;
        const m = byId.get(r.pairId);
        if (!m) continue;
        const snapFor = (cand) => ({
            mode: cand.modeId || 'krause_harmonic_tide',
            spatial: cand.spatialMode || 'split_zone_ping_pong',
            ellip: cand.espPatch?.carrierEllipticity,
            jitterEn: cand.espPatch?.jitter_en,
            m8v: cand.espPatch?.m8v,
            scrotumBCap: cand.espPatch?.scrotumBCap
        });
        const tags = Array.isArray(r.tags) ? r.tags.map(String) : [];
        const rawTs = Number(r.tsMs);
        const parsedTs = Number.isFinite(rawTs) ? rawTs : (r.ts ? Date.parse(r.ts) : NaN);
        const tsMs = Number.isFinite(parsedTs) ? parsedTs : null;
        if (r.winnerOrig === 'tie') {
            const uA = reconstructCoordinateFromTelemetrySnapshot(snapFor(m.candA));
            const uB = reconstructCoordinateFromTelemetrySnapshot(snapFor(m.candB));
            if (coordinateDistance(uA, uB) < 1e-4) continue;
            pairs.push({
                uWin: uA,
                uLose: uB,
                weight: 0.85,
                isTie: true,
                aversionDuel: false,
                tags,
                pairId: r.pairId,
                winnerOrig: r.winnerOrig,
                tsMs
            });
            continue;
        }
        const candWin = r.winnerOrig === 'A' ? m.candA : m.candB;
        const candLose = r.winnerOrig === 'A' ? m.candB : m.candA;
        const uWin = reconstructCoordinateFromTelemetrySnapshot(snapFor(candWin));
        const uLose = reconstructCoordinateFromTelemetrySnapshot(snapFor(candLose));
        if (coordinateDistance(uWin, uLose) < 1e-4) continue;
        const hasLessSting = tags.includes('less_sting');
        const qualCount = tags.filter(t => t === 'smoother' || t === 'deeper' || t === 'more_arousing').length;
        const weight = Math.min(1.65, 1.0 + qualCount * 0.18 + (hasLessSting ? 0.25 : 0));
        pairs.push({
            uWin,
            uLose,
            weight,
            isTie: false,
            aversionDuel: hasLessSting,
            tags,
            pairId: r.pairId,
            winnerOrig: r.winnerOrig,
            tsMs
        });
    }
    return pairs;
}

// First 25 primes for Halton quasi-random sequence
const PRIMES_25 = [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79, 83, 89, 97];
function halton(index, base) {
    let f = 1;
    let r = 0;
    let i = index;
    while (i > 0) {
        f /= base;
        r += f * (i % base);
        i = Math.floor(i / base);
    }
    return r;
}

function gaussianNoise(rng) {
    const u1 = Math.max(1e-7, rng());
    const u2 = rng();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Generates a diverse candidate pool in S = [0, 1]^20 mixing:
 * - Global Halton quasi-random points
 * - Local perturbations around top-scoring trials & bookmarks
 * - Perturbations near the 15 V3 mode prototypes
 */
export function sampleCandidatePool(count = 1500, options = {}) {
    const rng = options.rng || Math.random;
    const trials = Array.isArray(options.trials) ? options.trials : [];
    const prototypes = Array.isArray(options.prototypes) ? options.prototypes : getBuiltInModePrototypes();
    const explorationRatio = clamp01(options.explorationRatio ?? 0.45);
    const seedOffset = finiteInt(options.seedOffset ?? Math.floor(rng() * 5000), 1, 1, 1000000);

    const sortedGood = trials
        .filter(t => t && Array.isArray(t.u) && (t.aversion ?? 0) < 0.35 && (t.reward ?? 0) > 0.3)
        .sort((a, b) => (b.reward || 0) - (a.reward || 0));
    const topTrials = [];
    for (const cand of sortedGood) {
        if (topTrials.every(kept => coordinateDistance(kept.u, cand.u) >= 0.08)) {
            topTrials.push(cand);
            if (topTrials.length >= 24) break;
        }
    }

    const useProtos = trials.length < 25;
    let nGlobal = Math.round(count * (0.38 + 0.24 * explorationRatio));
    const nLocal = topTrials.length > 0 ? Math.round(count * (0.24 - 0.10 * explorationRatio)) : 0;
    const nSpatial = Math.round(count * 0.13);
    const nProto = useProtos ? Math.max(0, count - nGlobal - nLocal - nSpatial) : 0;
    if (!useProtos) nGlobal = Math.max(0, count - nLocal - nSpatial);

    const pool = [];
    for (let i = 0; i < nGlobal; i++) {
        const pt = new Array(SENSATION_SPACE_DIM);
        const idx = seedOffset + i;
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            pt[d] = clamp01(0.04 + 0.92 * ((halton(idx, PRIMES_25[d]) + rng() * 0.04) % 1.0));
        }
        pool.push(pt);
    }

    for (let i = 0; i < nLocal; i++) {
        const anchor = topTrials[i % topTrials.length].u;
        const sigma = i % 3 === 0 ? 0.06 : 0.14;
        const pt = new Array(SENSATION_SPACE_DIM);
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            pt[d] = clamp01(anchor[d] + gaussianNoise(rng) * sigma);
        }
        pool.push(pt);
    }

    for (let i = 0; i < nSpatial; i++) {
        const base = topTrials.length > 0 ? topTrials[i % topTrials.length].u : prototypes[i % prototypes.length].u;
        const pt = new Array(SENSATION_SPACE_DIM);
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            pt[d] = clamp01(base[d] + gaussianNoise(rng) * 0.04);
        }
        pt[4] = clamp01(0.22 + rng() * 0.56);
        pt[10] = clamp01(0.15 + rng() * 0.70);
        pt[15] = clamp01(0.15 + rng() * 0.70);
        pt[16] = clamp01(0.20 + rng() * 0.60);
        pt[17] = clamp01(0.15 + rng() * 0.77);
        pt[20] = clamp01(0.25 + rng() * 0.70);
        pt[23] = clamp01(0.05 + rng() * 0.90);
        pt[24] = clamp01(0.35 + rng() * 0.63);
        pool.push(pt);
    }

    for (let i = 0; i < nProto; i++) {
        const proto = prototypes[i % prototypes.length].u;
        const sigma = 0.10;
        const pt = new Array(SENSATION_SPACE_DIM);
        for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
            pt[d] = clamp01(proto[d] + gaussianNoise(rng) * sigma);
        }
        pool.push(pt);
    }

    return pool;
}

export function sampleCandidatePoolFlat(count = 4096, options = {}) {
    const rng = options.rng || Math.random;
    const trials = Array.isArray(options.trials) ? options.trials : [];
    const pairs = Array.isArray(options.pairs) ? options.pairs : [];
    const lockedDims = (options.lockedDims && typeof options.lockedDims === 'object') ? options.lockedDims : null;
    const refineCenterU = (Array.isArray(options.refineCenterU) && options.refineCenterU.length === SENSATION_SPACE_DIM)
        ? sanitizeCoordinate(options.refineCenterU)
        : null;
    const refineRadius = Math.max(0.05, Math.min(0.45, Number(options.refineRadius ?? 0.14)));
    const prototypes = Array.isArray(options.prototypes) ? options.prototypes : getBuiltInModePrototypes();
    const explorationRatio = clamp01(options.explorationRatio ?? 0.45);
    const seedOffset = finiteInt(options.seedOffset ?? Math.floor(rng() * 50000), 1, 1, 1000000);
    const D = SENSATION_SPACE_DIM;

    const duelPseudo = pairs.length > 0 ? extractDuelPseudoTrials(pairs) : [];
    const allObs = duelPseudo.length > 0 ? [...trials, ...duelPseudo] : trials;

    const flat = new Float32Array(count * D);
    const applyLocksToFlatRow = (off) => {
        if (!lockedDims) return;
        for (const key of Object.keys(lockedDims)) {
            const idx = Number(key);
            const val = Number(lockedDims[key]);
            if (Number.isInteger(idx) && idx >= 0 && idx < D && Number.isFinite(val)) {
                flat[off + idx] = clamp01(val);
            }
        }
    };

    if (refineCenterU) {
        const nTight = Math.round(count * 0.50);
        const nMed = Math.round(count * 0.35);
        let cursor = 0;
        for (let i = 0; i < count && cursor < count; i++, cursor++) {
            const off = cursor * D;
            const sigma = i < nTight ? (refineRadius * 0.45) : (i < nTight + nMed ? (refineRadius * 0.85) : refineRadius);
            for (let d = 0; d < D; d++) {
                const lo = Math.max(0, refineCenterU[d] - refineRadius);
                const hi = Math.min(1, refineCenterU[d] + refineRadius);
                const v = refineCenterU[d] + gaussianNoise(rng) * sigma;
                flat[off + d] = v < lo ? lo : (v > hi ? hi : v);
            }
            applyLocksToFlatRow(off);
        }
        return flat;
    }

    const sortedGood = allObs
        .filter(t => t && Array.isArray(t.u) && (t.aversion ?? 0) < 0.35 && (t.reward ?? 0) > 0.3)
        .sort((a, b) => (b.reward || 0) - (a.reward || 0));
    const topTrials = [];
    for (const cand of sortedGood) {
        if (topTrials.every(kept => coordinateDistance(kept.u, cand.u) >= 0.08)) {
            topTrials.push(cand);
            if (topTrials.length >= 28) break;
        }
    }

    const cellVisits = new Int32Array(QD_TOTAL_CELLS);
    for (const t of allObs) {
        if (t && Array.isArray(t.u)) cellVisits[computePerceptualDescriptor(t.u).cellIdx] += 1;
    }
    const sortedCells = Array.from({ length: QD_TOTAL_CELLS }, (_, c) => c)
        .sort((a, b) => cellVisits[a] - cellVisits[b]);
    const emptyCells = sortedCells.filter(c => cellVisits[c] === 0);
    const underVisitedCells = emptyCells.length > 0 ? emptyCells : sortedCells.slice(0, 12);

    const frontierMode = Boolean(options.frontierMode || options.strategy === 'frontier');
    const useProtos = !frontierMode && (trials.length + pairs.length) < 25;
    let nGlobal = frontierMode
        ? Math.round(count * 0.45)
        : Math.round(count * (0.38 + 0.24 * explorationRatio));
    const nLocal = frontierMode
        ? 0
        : (topTrials.length > 0 ? Math.round(count * (0.24 - 0.10 * explorationRatio)) : 0);
    const nNiche = underVisitedCells.length > 0
        ? Math.round(count * (frontierMode ? 0.35 : 0.15))
        : 0;
    const nSpatial = Math.round(count * (frontierMode ? 0.15 : 0.13));
    const nProto = useProtos ? Math.max(0, count - nGlobal - nLocal - nNiche - nSpatial) : 0;
    if (!useProtos) nGlobal = Math.max(0, count - nLocal - nNiche - nSpatial);

    let cursor = 0;

    for (let i = 0; i < nGlobal && cursor < count; i++, cursor++) {
        const off = cursor * D;
        const idx = seedOffset + i;
        for (let d = 0; d < D; d++) {
            flat[off + d] = clamp01(0.04 + 0.92 * ((halton(idx, PRIMES_25[d]) + rng() * 0.03) % 1.0));
        }
        applyLocksToFlatRow(off);
    }

    for (let i = 0; i < nLocal && cursor < count; i++, cursor++) {
        const off = cursor * D;
        const anchor = topTrials[i % topTrials.length].u;
        const sigma = i % 3 === 0 ? 0.05 : 0.13;
        for (let d = 0; d < D; d++) {
            const raw = clamp01(anchor[d] + gaussianNoise(rng) * sigma);
            const isDisc = (d === 5 || d === 11 || d === 21);
            flat[off + d] = isDisc ? raw : Math.max(0.02, Math.min(0.98, raw));
        }
        applyLocksToFlatRow(off);
    }

    for (let i = 0; i < nNiche && cursor < count; i++, cursor++) {
        const off = cursor * D;
        const targetCell = underVisitedCells[i % underVisitedCells.length];
        const aBin = Math.floor(targetCell / (QD_RHYTHM_BINS * QD_FIELD_BINS));
        const rBin = Math.floor((targetCell % (QD_RHYTHM_BINS * QD_FIELD_BINS)) / QD_FIELD_BINS);
        const fBin = targetCell % QD_FIELD_BINS;
        const idx = seedOffset + count + i;
        for (let d = 0; d < D; d++) {
            flat[off + d] = clamp01(0.04 + 0.92 * halton(idx, PRIMES_25[d]));
        }
        // Bias perceptual axes into the target under-visited QD cell
        const aVal = clamp01((aBin + 0.15 + rng() * 0.70) / QD_ANATOMY_BINS);
        const rVal = clamp01((rBin + 0.15 + rng() * 0.70) / QD_RHYTHM_BINS);
        const fVal = clamp01((fBin + 0.15 + rng() * 0.70) / QD_FIELD_BINS);
        flat[off + 4] = aVal;
        flat[off + 10] = aVal;
        flat[off + 1] = rVal;
        flat[off + 17] = fVal;
        flat[off + 19] = fVal;
        flat[off + 24] = fBin === 2 ? clamp01(0.65 + rng() * 0.33) : fVal;
        if (fBin === 2) flat[off + 20] = clamp01(0.40 + rng() * 0.50);
        applyLocksToFlatRow(off);
    }

    // Dedicated 3P Spatial Oscillator Exploration slice around safe learned peaks / prototypes
    for (let i = 0; i < nSpatial && cursor < count; i++, cursor++) {
        const off = cursor * D;
        const base = topTrials.length > 0 ? topTrials[i % topTrials.length].u : prototypes[i % prototypes.length].u;
        for (let d = 0; d < D; d++) {
            flat[off + d] = clamp01(base[d] + gaussianNoise(rng) * 0.04);
        }
        flat[off + 4] = clamp01(0.22 + rng() * 0.56);
        flat[off + 10] = clamp01(0.15 + rng() * 0.70);
        flat[off + 15] = clamp01(0.15 + rng() * 0.70);
        flat[off + 16] = clamp01(0.20 + rng() * 0.60);
        flat[off + 17] = clamp01(0.15 + rng() * 0.77);
        flat[off + 20] = clamp01(0.25 + rng() * 0.70);
        flat[off + 23] = clamp01(0.05 + rng() * 0.90);
        flat[off + 24] = clamp01(0.35 + rng() * 0.63);
        applyLocksToFlatRow(off);
    }

    for (let i = 0; i < nProto && cursor < count; i++, cursor++) {
        const off = cursor * D;
        const proto = prototypes[i % prototypes.length].u;
        for (let d = 0; d < D; d++) {
            flat[off + d] = clamp01(proto[d] + gaussianNoise(rng) * 0.10);
        }
        applyLocksToFlatRow(off);
    }

    return flat;
}

export function coordinateDistance(a, b) {
    let sum = 0;
    for (let i = 0; i < SENSATION_SPACE_DIM; i++) {
        const d = (Number(a?.[i]) || 0) - (Number(b?.[i]) || 0);
        sum += d * d;
    }
    return Math.sqrt(sum / SENSATION_SPACE_DIM);
}

export function summarizeCoordinateComparison(uA, uB) {
    const pA = decodeCoordinateToReadableParams(uA);
    const pB = decodeCoordinateToReadableParams(uB);
    const fmt = (p) => {
        const v1Str = p.v1.amp > 0.02
            ? ` • V1 ${p.v1.fc}Hz ${p.v1.fillLock ? `${p.v1.fills}x` : `${p.v1.fp}pps`}`
            : ' • V1 Off';
        const motStr = p.motionDepth > 0.05 ? ` • Sweep ${Math.round(p.motionDepth * 100)}%` : '';
        const shapeLbl = p.v0.shapePreset?.label || 'Flat 1x';
        return `${p.v0.fc}Hz • ${p.v0.fp}pps ${shapeLbl}${v1Str} • Ellip ${p.ellip}${motStr}`;
    };
    const fmtVal = (d, u) => {
        const val = clamp01(u?.[d]);
        const p = d === 0 ? `${Math.round(mapLog(val, 500, 1400))} Hz`
            : d === 1 ? `${Math.round(mapLog(val, 8, 75))} pps`
            : d === 4 ? (val < 0.35 ? `C (${Math.round(val * 100)}%)` : (val > 0.65 ? `A (${Math.round(val * 100)}%)` : `Mix (${Math.round(val * 100)}%)`))
            : d === 5 ? V0_SHAPE_PRESETS[Math.min(6, Math.max(0, Math.floor(val * 7 - 1e-6)))]?.label || 'Shape'
            : d === 6 ? `${Math.round(val * 100)}%`
            : d === 7 ? `${Math.round(mapLog(val, 750, 2100))} Hz`
            : d === 8 ? (clamp01(u?.[11]) >= 0.5 ? `${val < 0.45 ? 1 : (val < 0.80 ? 2 : 3)}x fill` : `${Math.round(mapLog(val, 15, 115))} pps`)
            : d === 10 ? (val < 0.35 ? `C (${Math.round(val * 100)}%)` : (val > 0.65 ? `A (${Math.round(val * 100)}%)` : `Mix (${Math.round(val * 100)}%)`))
            : d === 11 ? (val >= 0.5 ? 'Lock' : 'Free')
            : d === 12 ? `${Math.round(val * 85)}%`
            : d === 17 ? `${val.toFixed(2)}`
            : d === 18 ? `${(val * 0.30).toFixed(2)}`
            : d === 20 ? `${Math.round(val * 100)}%`
            : d === 21 ? V0_SHAPE_PRESETS[Math.min(6, Math.max(0, Math.floor(val * 7 - 1e-6)))]?.label || 'Shape'
            : d === 24 ? `${Math.round(val * 100)}%`
            : `${Math.round(val * 100)}%`;
        return p;
    };
    const diffs = [];
    for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
        const delta = Math.abs(clamp01(uA?.[d]) - clamp01(uB?.[d]));
        if (delta >= 0.12) {
            diffs.push({ d, delta, label: SENSATION_SPACE_DIMS[d]?.label || `Dim ${d}` });
        }
    }
    diffs.sort((a, b) => b.delta - a.delta);
    const diffSummary = diffs.slice(0, 3)
        .map(item => `${item.label}: ${fmtVal(item.d, uA)} → ${fmtVal(item.d, uB)}`)
        .join(' • ');
    return {
        summaryA: fmt(pA),
        summaryB: fmt(pB),
        diffSummary: diffSummary || 'Subtle local refinement'
    };
}
