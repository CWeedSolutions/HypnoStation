/**
 * CoyoteSensationSpace.js
 * 14-Dimensional Normalized Perceptual Sensation Space (u ∈ [0,1]^14) for the
 * DG-Lab Coyote 3.0 ("47L121000") 100ms 4×25ms Pulse-Period Engine.
 *
 * Dimension Layout:
 *   Ch. A (Primary, 6D):
 *     0: baseFreqA       (8..95 Hz, log-spaced)
 *     1: freqSpanA       (0..35 Hz intra-cycle sweep)
 *     2: dutyFloorA      (20..88%)
 *     3: dutyPeakA       (45..100%)
 *     4: envRateA        (0.12..2.4 Hz)
 *     5: waveShapeA      (0=sine, 1=triangle, 2=velvet, 3=pulse)
 *   Ch. B / Dual-Zone (5D):
 *     6: baseFreqB       (8..95 Hz, log-spaced)
 *     7: chBRatio        (0..100% power ratio relative to A)
 *     8: chBPhaseOffset  (0..360°)
 *     9: crossfadeRateHz (0.08..1.2 Hz A↔B spatial oscillation)
 *    10: crossfadeDepth  (0..100%)
 *   Global Dynamics (3D):
 *    11: breathCoupling  (0..100%)
 *    12: driftDepth      (0..100% 1/f anti-habituation drift)
 *    13: burstCrispness  (0..100% onset/attack sharpness)
 */

export const COYOTE_SENSATION_DIM = 14;
export const COYOTE_QD_FOCUS_BINS = 3;   // Ch.A / Balanced / Ch.B
export const COYOTE_QD_RHYTHM_BINS = 4;  // Hypogastric / Pudendal / Krause / High-Velvet
export const COYOTE_QD_MOTION_BINS = 3;  // Steady / Wave / Dual-Sweep
export const COYOTE_QD_TOTAL_CELLS = COYOTE_QD_FOCUS_BINS * COYOTE_QD_RHYTHM_BINS * COYOTE_QD_MOTION_BINS; // 36

const FOCUS_LABELS = ['Ch.A', 'Balanced', 'Ch.B'];
const RHYTHM_LABELS = ['Hypogastric', 'Pudendal', 'Krause', 'High-Velvet'];
const MOTION_LABELS = ['Steady', 'Wave', 'Dual-Sweep'];
const WAVE_SHAPES = ['sine', 'triangle', 'velvet', 'pulse'];

export const COYOTE_PARAM_SPECS = Object.freeze([
    { idx: 0, key: 'baseFreqA',       group: 'Ch. A',  label: 'Ch.A Base Freq',      unit: 'Hz',  min: 8,    max: 95,   log: true,  decimals: 0 },
    { idx: 1, key: 'freqSpanA',       group: 'Ch. A',  label: 'Ch.A Freq Span',      unit: 'Hz',  min: 0,    max: 35,   log: false, decimals: 0 },
    { idx: 2, key: 'dutyFloorA',      group: 'Ch. A',  label: 'Ch.A Duty Floor',     unit: '%',   min: 20,   max: 88,   log: false, decimals: 0 },
    { idx: 3, key: 'dutyPeakA',       group: 'Ch. A',  label: 'Ch.A Duty Peak',      unit: '%',   min: 45,   max: 100,  log: false, decimals: 0 },
    { idx: 4, key: 'envRateA',        group: 'Ch. A',  label: 'Ch.A Env Rate',       unit: 'Hz',  min: 0.12, max: 2.4,  log: true,  decimals: 2 },
    { idx: 5, key: 'waveShapeA',      group: 'Ch. A',  label: 'Ch.A Wave Shape',     unit: '',    min: 0,    max: 3,    discrete: true, labels: WAVE_SHAPES },
    { idx: 6, key: 'baseFreqB',       group: 'Ch. B',  label: 'Ch.B Base Freq',      unit: 'Hz',  min: 8,    max: 95,   log: true,  decimals: 0 },
    { idx: 7, key: 'chBRatio',        group: 'Ch. B',  label: 'Ch.B Ratio',          unit: '%',   min: 0,    max: 100,  log: false, decimals: 0 },
    { idx: 8, key: 'chBPhaseOffset',  group: 'Ch. B',  label: 'Ch.B Phase Offset',   unit: '°',   min: 0,    max: 360,  log: false, decimals: 0 },
    { idx: 9, key: 'crossfadeRateHz', group: 'Ch. B',  label: 'A↔B Sweep Rate',      unit: 'Hz',  min: 0.08, max: 1.2,  log: true,  decimals: 2 },
    { idx: 10, key: 'crossfadeDepth', group: 'Ch. B',  label: 'A↔B Sweep Depth',     unit: '%',   min: 0,    max: 100,  log: false, decimals: 0 },
    { idx: 11, key: 'breathCoupling', group: 'Global', label: 'Breath Coupling',     unit: '%',   min: 0,    max: 100,  log: false, decimals: 0 },
    { idx: 12, key: 'driftDepth',     group: 'Global', label: '1/f Drift Depth',     unit: '%',   min: 0,    max: 100,  log: false, decimals: 0 },
    { idx: 13, key: 'burstCrispness', group: 'Global', label: 'Burst Crispness',     unit: '%',   min: 0,    max: 100,  log: false, decimals: 0 }
]);

export function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0.5;
    if (n <= 0) return 0;
    if (n >= 1) return 1;
    return n;
}

function clampRange(v, lo, hi) {
    const n = Number(v);
    if (!Number.isFinite(n)) return lo;
    return Math.max(lo, Math.min(hi, n));
}

function linMap(u, lo, hi) {
    return lo + clamp01(u) * (hi - lo);
}

function invLinMap(val, lo, hi) {
    return clamp01((Number(val) - lo) / Math.max(1e-9, hi - lo));
}

function logMap(u, lo, hi) {
    return lo * Math.pow(hi / lo, clamp01(u));
}

function invLogMap(val, lo, hi) {
    const safe = Math.max(lo, Math.min(hi, Number(val) || lo));
    return clamp01(Math.log(safe / lo) / Math.log(hi / lo));
}

export function sanitizeCoyoteCoordinate(u) {
    const out = new Array(COYOTE_SENSATION_DIM);
    for (let d = 0; d < COYOTE_SENSATION_DIM; d++) {
        const val = (Array.isArray(u) || ArrayBuffer.isView(u)) ? Number(u[d]) : 0.5;
        out[d] = Number.isFinite(val) ? clamp01(val) : 0.5;
    }
    return out;
}

export function getDefaultCoyoteCoordinate() {
    return encodeCoyoteReadableParamsToCoordinate({
        baseFreqA: 55,
        freqSpanA: 12,
        dutyFloorA: 64,
        dutyPeakA: 94,
        envRateA: 0.45,
        waveShapeA: 'velvet',
        baseFreqB: 28,
        chBRatio: 45,
        chBPhaseOffset: 180,
        crossfadeRateHz: 0.25,
        crossfadeDepth: 35,
        breathCoupling: 72,
        driftDepth: 28,
        burstCrispness: 38
    });
}

export function coyoteCoordinateDistance(a, b) {
    if (!a || !b) return 1.0;
    let sumSq = 0;
    for (let d = 0; d < COYOTE_SENSATION_DIM; d++) {
        const df = clamp01(a[d]) - clamp01(b[d]);
        sumSq += df * df;
    }
    return Math.sqrt(sumSq / COYOTE_SENSATION_DIM);
}

export function applyCoyoteLockedDimsToCoord(u, lockedDims) {
    const out = sanitizeCoyoteCoordinate(u);
    if (!lockedDims || typeof lockedDims !== 'object') return out;
    for (const [k, v] of Object.entries(lockedDims)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx < COYOTE_SENSATION_DIM && Number.isFinite(Number(v))) {
            out[idx] = clamp01(Number(v));
        }
    }
    return out;
}

/**
 * Decodes u ∈ [0,1]^14 into human-readable Coyote 3.0 parameters.
 */
export function decodeCoyoteCoordinateToReadableParams(u) {
    const c = sanitizeCoyoteCoordinate(u);
    const shapeIdx = Math.max(0, Math.min(3, Math.round(c[5] * 3)));
    const dutyFloorA = Math.round(linMap(c[2], 20, 88));
    const dutyPeakA = Math.max(dutyFloorA, Math.round(linMap(c[3], 45, 100)));
    return {
        baseFreqA: Math.round(logMap(c[0], 8, 95)),
        freqSpanA: Math.round(linMap(c[1], 0, 35)),
        dutyFloorA,
        dutyPeakA,
        envRateA: Number(logMap(c[4], 0.12, 2.4).toFixed(2)),
        waveShapeA: WAVE_SHAPES[shapeIdx] || 'velvet',
        waveShapeIdx: shapeIdx,
        baseFreqB: Math.round(logMap(c[6], 8, 95)),
        chBRatio: Math.round(linMap(c[7], 0, 100)),
        chBPhaseOffset: Math.round(linMap(c[8], 0, 360)),
        crossfadeRateHz: Number(logMap(c[9], 0.08, 1.2).toFixed(2)),
        crossfadeDepth: Math.round(linMap(c[10], 0, 100)),
        breathCoupling: Math.round(linMap(c[11], 0, 100)),
        driftDepth: Math.round(linMap(c[12], 0, 100)),
        burstCrispness: Math.round(linMap(c[13], 0, 100))
    };
}

/**
 * Encodes human-readable Coyote 3.0 parameters back into u ∈ [0,1]^14.
 */
export function encodeCoyoteReadableParamsToCoordinate(p = {}) {
    let shapeIdx = 2;
    if (typeof p.waveShapeA === 'number' && Number.isFinite(p.waveShapeA)) {
        shapeIdx = Math.max(0, Math.min(3, Math.round(p.waveShapeA)));
    } else if (typeof p.waveShapeA === 'string') {
        const found = WAVE_SHAPES.indexOf(p.waveShapeA.toLowerCase());
        if (found >= 0) shapeIdx = found;
    }
    return [
        invLogMap(p.baseFreqA ?? 55, 8, 95),
        invLinMap(p.freqSpanA ?? 12, 0, 35),
        invLinMap(p.dutyFloorA ?? 64, 20, 88),
        invLinMap(p.dutyPeakA ?? 94, 45, 100),
        invLogMap(p.envRateA ?? 0.45, 0.12, 2.4),
        clamp01(shapeIdx / 3),
        invLogMap(p.baseFreqB ?? 28, 8, 95),
        invLinMap(p.chBRatio ?? 45, 0, 100),
        invLinMap(p.chBPhaseOffset ?? 180, 0, 360),
        invLogMap(p.crossfadeRateHz ?? 0.25, 0.08, 1.2),
        invLinMap(p.crossfadeDepth ?? 35, 0, 100),
        invLinMap(p.breathCoupling ?? 72, 0, 100),
        invLinMap(p.driftDepth ?? 28, 0, 100),
        invLinMap(p.burstCrispness ?? 38, 0, 100)
    ];
}

/**
 * Computes the 36-cell QD descriptor:
 *   Channel Focus [Ch.A / Balanced / Ch.B] (3)
 *   × Rhythm Band [Hypogastric / Pudendal / Krause / High-Velvet] (4)
 *   × Motion [Steady / Wave / Dual-Sweep] (3)
 */
export function computeCoyotePerceptualDescriptor(u) {
    const p = decodeCoyoteCoordinateToReadableParams(u);

    // Focus: 0 = Ch.A dominant, 1 = Balanced, 2 = Ch.B dominant
    let focusBin = 1;
    if (p.chBRatio < 28) focusBin = 0;
    else if (p.chBRatio > 72) focusBin = 2;

    // Rhythm Band from Ch.A base frequency
    let rhythmBin = 2;
    if (p.baseFreqA < 20) rhythmBin = 0;       // Hypogastric (8..19 Hz)
    else if (p.baseFreqA < 42) rhythmBin = 1;  // Pudendal (20..41 Hz)
    else if (p.baseFreqA < 70) rhythmBin = 2;  // Krause (42..69 Hz)
    else rhythmBin = 3;                        // High-Velvet (70..95 Hz)

    // Motion from envelope modulation & A<->B spatial sweep
    let motionBin = 0;
    if (p.crossfadeDepth >= 40 && p.chBRatio >= 18) motionBin = 2; // Dual-Sweep
    else if (p.freqSpanA >= 10 || p.envRateA >= 0.48 || (p.dutyPeakA - p.dutyFloorA) >= 22) motionBin = 1; // Wave
    else motionBin = 0; // Steady

    const cellIdx = (focusBin * COYOTE_QD_RHYTHM_BINS + rhythmBin) * COYOTE_QD_MOTION_BINS + motionBin;
    return {
        cellIdx,
        anatomyBin: focusBin,
        rhythmBin,
        fieldBin: motionBin,
        focusBin,
        motionBin,
        cellLabel: `${FOCUS_LABELS[focusBin]} · ${RHYTHM_LABELS[rhythmBin]} · ${MOTION_LABELS[motionBin]}`
    };
}

function evalWaveShape(phase01, shape, crispness01) {
    const ph = ((phase01 % 1) + 1) % 1;
    let raw = 0.5 - 0.5 * Math.cos(ph * 2 * Math.PI);
    if (shape === 'triangle') {
        raw = ph < 0.5 ? ph * 2 : (1 - ph) * 2;
    } else if (shape === 'velvet') {
        const s = 0.5 - 0.5 * Math.cos(ph * 2 * Math.PI);
        raw = Math.pow(s, 0.72);
    } else if (shape === 'pulse') {
        const attack = Math.max(0.06, 0.25 - 0.16 * crispness01);
        raw = ph < attack ? (ph / attack) : Math.max(0, 1 - (ph - attack) / Math.max(0.1, 1 - attack));
    }
    if (crispness01 > 0.05 && shape !== 'pulse') {
        const exp = 1.0 + crispness01 * 0.85;
        raw = Math.pow(Math.max(0, Math.min(1, raw)), exp);
    }
    return clamp01(raw);
}

/**
 * Decodes u ∈ [0,1]^14 into a safe 100ms (4×25ms) Coyote 3.0 frame.
 * Strictly clamps physical frequencies to 1..100 Hz and duty intensities to 0..100%.
 */
export function decodeCoyoteCoordinateToSlices(u, ctx = {}) {
    const p = decodeCoyoteCoordinateToReadableParams(u);
    const tSec = Number(ctx.tSec ?? (Date.now() / 1000));
    const breathWave = clampRange(ctx.breathWave ?? 0, -1, 1); // -1 exhale .. +1 inhale
    const channelAOnly = Boolean(ctx.channelAOnly);
    const bCouple = p.breathCoupling / 100;
    const driftAmt = p.driftDepth / 100;
    const crisp01 = p.burstCrispness / 100;
    const xfDepth = p.crossfadeDepth / 100;
    const chBRat = channelAOnly ? 0 : (p.chBRatio / 100);
    const phaseOff = p.chBPhaseOffset / 360;

    const freqHzA = new Array(4);
    const intA = new Array(4);
    const freqHzB = new Array(4);
    const intB = new Array(4);

    for (let k = 0; k < 4; k++) {
        const subT = tSec + k * 0.025;
        const envPhA = subT * p.envRateA;
        const envPhB = envPhA + phaseOff;
        const wA = evalWaveShape(envPhA, p.waveShapeA, crisp01);
        const wB = evalWaveShape(envPhB, p.waveShapeA, crisp01 * 0.85);

        // Gentle deterministic 1/f-like multi-sine drift
        const drift = driftAmt * (
            0.55 * Math.sin(subT * 0.31) +
            0.30 * Math.sin(subT * 0.77 + 1.3) +
            0.15 * Math.sin(subT * 1.49 + 2.7)
        );

        const breathMod = 1.0 + bCouple * (0.14 * breathWave);
        const xfOsc = Math.sin(subT * 2 * Math.PI * p.crossfadeRateHz);
        const xfGainA = channelAOnly ? 1.0 : (1.0 - xfDepth * Math.max(0, -xfOsc) * 0.55);
        const xfGainB = channelAOnly ? 0.0 : (1.0 - xfDepth * Math.max(0, xfOsc) * 0.55);

        const fA = p.baseFreqA + p.freqSpanA * wA + drift * 5.0 + bCouple * breathWave * 4.0;
        const fB = p.baseFreqB + (p.freqSpanA * 0.65) * wB - drift * 3.5;

        const dA = (p.dutyFloorA + (p.dutyPeakA - p.dutyFloorA) * wA) * breathMod * xfGainA * (1.0 + drift * 0.08);
        const dB = (p.dutyFloorA * 0.85 + (p.dutyPeakA - p.dutyFloorA * 0.85) * wB) * chBRat * breathMod * xfGainB * (1.0 - drift * 0.06);

        freqHzA[k] = Math.round(clampRange(fA, 1, 100));
        intA[k] = Math.round(clampRange(dA, 0, 100));
        freqHzB[k] = Math.round(clampRange(fB, 1, 100));
        intB[k] = channelAOnly ? 0 : Math.round(clampRange(dB, 0, 100));
    }

    return { freqHzA, intA, freqHzB, intB, params: p };
}

export function summarizeCoyoteCoordinateComparison(uA, uB) {
    const a = decodeCoyoteCoordinateToReadableParams(uA);
    const b = decodeCoyoteCoordinateToReadableParams(uB);
    const fmt = (p) => `${p.baseFreqA}Hz (${p.waveShapeA}) · ${p.dutyFloorA}-${p.dutyPeakA}% · ChB ${p.chBRatio}%`;
    const diffs = [];
    if (Math.abs(a.baseFreqA - b.baseFreqA) >= 4) diffs.push(`FreqA ${a.baseFreqA}→${b.baseFreqA}Hz`);
    if (Math.abs(a.dutyPeakA - b.dutyPeakA) >= 5) diffs.push(`Duty ${a.dutyPeakA}→${b.dutyPeakA}%`);
    if (Math.abs(a.chBRatio - b.chBRatio) >= 8) diffs.push(`ChB ${a.chBRatio}→${b.chBRatio}%`);
    if (a.waveShapeA !== b.waveShapeA) diffs.push(`Shape ${a.waveShapeA}→${b.waveShapeA}`);
    return {
        summaryA: fmt(a),
        summaryB: fmt(b),
        diffSummary: diffs.length > 0 ? diffs.join(' · ') : 'Subtle texture shift'
    };
}

/**
 * 12 starter prototypes spanning single-channel & dual-channel Coyote 3.0 sensations.
 */
export const COYOTE_STARTER_PROTOTYPES = Object.freeze([
    {
        id: 'coyote_proto_velvet_tide',
        name: 'Velvet Tide (Ch.A)',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 52, freqSpanA: 12, dutyFloorA: 68, dutyPeakA: 94, envRateA: 0.25, waveShapeA: 'velvet', baseFreqB: 28, chBRatio: 0, chBPhaseOffset: 0, crossfadeRateHz: 0.12, crossfadeDepth: 0, breathCoupling: 88, driftDepth: 25, burstCrispness: 20 })
    },
    {
        id: 'coyote_proto_krause_crown',
        name: 'Krause Crown Shimmer',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 66, freqSpanA: 16, dutyFloorA: 60, dutyPeakA: 98, envRateA: 0.65, waveShapeA: 'sine', baseFreqB: 32, chBRatio: 15, chBPhaseOffset: 180, crossfadeRateHz: 0.22, crossfadeDepth: 20, breathCoupling: 70, driftDepth: 32, burstCrispness: 45 })
    },
    {
        id: 'coyote_proto_pudendal_arc',
        name: 'Pudendal Rolling Arc',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 34, freqSpanA: 14, dutyFloorA: 56, dutyPeakA: 92, envRateA: 0.42, waveShapeA: 'velvet', baseFreqB: 18, chBRatio: 60, chBPhaseOffset: 180, crossfadeRateHz: 0.28, crossfadeDepth: 55, breathCoupling: 80, driftDepth: 22, burstCrispness: 30 })
    },
    {
        id: 'coyote_proto_hypo_throb',
        name: 'Hypogastric Deep Throb',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 14, freqSpanA: 8, dutyFloorA: 48, dutyPeakA: 95, envRateA: 0.90, waveShapeA: 'pulse', baseFreqB: 12, chBRatio: 50, chBPhaseOffset: 0, crossfadeRateHz: 0.18, crossfadeDepth: 25, breathCoupling: 55, driftDepth: 15, burstCrispness: 75 })
    },
    {
        id: 'coyote_proto_dual_ping_pong',
        name: 'Dual-Zone Ping-Pong',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 58, freqSpanA: 18, dutyFloorA: 58, dutyPeakA: 96, envRateA: 0.55, waveShapeA: 'triangle', baseFreqB: 26, chBRatio: 75, chBPhaseOffset: 180, crossfadeRateHz: 0.45, crossfadeDepth: 88, breathCoupling: 60, driftDepth: 28, burstCrispness: 52 })
    },
    {
        id: 'coyote_proto_high_velvet_silk',
        name: 'High-Velvet Silk',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 82, freqSpanA: 10, dutyFloorA: 72, dutyPeakA: 96, envRateA: 0.30, waveShapeA: 'velvet', baseFreqB: 64, chBRatio: 40, chBPhaseOffset: 90, crossfadeRateHz: 0.20, crossfadeDepth: 42, breathCoupling: 85, driftDepth: 35, burstCrispness: 18 })
    },
    {
        id: 'coyote_proto_theta_windup',
        name: 'Theta-Burst Wind-Up',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 46, freqSpanA: 24, dutyFloorA: 54, dutyPeakA: 100, envRateA: 1.45, waveShapeA: 'pulse', baseFreqB: 24, chBRatio: 65, chBPhaseOffset: 120, crossfadeRateHz: 0.35, crossfadeDepth: 62, breathCoupling: 50, driftDepth: 20, burstCrispness: 70 })
    },
    {
        id: 'coyote_proto_root_tip_split',
        name: 'Root-Hold & Tip-Shimmer',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 72, freqSpanA: 14, dutyFloorA: 64, dutyPeakA: 96, envRateA: 0.72, waveShapeA: 'sine', baseFreqB: 20, chBRatio: 82, chBPhaseOffset: 180, crossfadeRateHz: 0.32, crossfadeDepth: 72, breathCoupling: 68, driftDepth: 30, burstCrispness: 42 })
    },
    {
        id: 'coyote_proto_fractal_drift',
        name: 'Fractal 1/f Drift',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 48, freqSpanA: 22, dutyFloorA: 58, dutyPeakA: 90, envRateA: 0.38, waveShapeA: 'velvet', baseFreqB: 38, chBRatio: 52, chBPhaseOffset: 140, crossfadeRateHz: 0.24, crossfadeDepth: 64, breathCoupling: 62, driftDepth: 90, burstCrispness: 32 })
    },
    {
        id: 'coyote_proto_edge_tease',
        name: 'Gatekeeper Edge Tease',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 56, freqSpanA: 16, dutyFloorA: 62, dutyPeakA: 96, envRateA: 0.28, waveShapeA: 'triangle', baseFreqB: 28, chBRatio: 35, chBPhaseOffset: 90, crossfadeRateHz: 0.16, crossfadeDepth: 38, breathCoupling: 78, driftDepth: 40, burstCrispness: 36 })
    },
    {
        id: 'coyote_proto_gentle_breath',
        name: 'Parasympathetic Breath',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 38, freqSpanA: 8, dutyFloorA: 70, dutyPeakA: 90, envRateA: 0.16, waveShapeA: 'sine', baseFreqB: 22, chBRatio: 25, chBPhaseOffset: 180, crossfadeRateHz: 0.12, crossfadeDepth: 25, breathCoupling: 96, driftDepth: 18, burstCrispness: 12 })
    },
    {
        id: 'coyote_proto_chb_anchor',
        name: 'Ch.B Deep Anchor',
        u: encodeCoyoteReadableParamsToCoordinate({ baseFreqA: 60, freqSpanA: 10, dutyFloorA: 52, dutyPeakA: 86, envRateA: 0.50, waveShapeA: 'velvet', baseFreqB: 16, chBRatio: 92, chBPhaseOffset: 180, crossfadeRateHz: 0.20, crossfadeDepth: 45, breathCoupling: 72, driftDepth: 24, burstCrispness: 48 })
    }
]);

export default {
    COYOTE_SENSATION_DIM,
    COYOTE_QD_FOCUS_BINS,
    COYOTE_QD_RHYTHM_BINS,
    COYOTE_QD_MOTION_BINS,
    COYOTE_QD_TOTAL_CELLS,
    COYOTE_PARAM_SPECS,
    COYOTE_STARTER_PROTOTYPES,
    clamp01,
    sanitizeCoyoteCoordinate,
    getDefaultCoyoteCoordinate,
    coyoteCoordinateDistance,
    applyCoyoteLockedDimsToCoord,
    decodeCoyoteCoordinateToReadableParams,
    encodeCoyoteReadableParamsToCoordinate,
    computeCoyotePerceptualDescriptor,
    decodeCoyoteCoordinateToSlices,
    summarizeCoyoteCoordinateComparison
};
