/**
 * FocStimLabPresets.js
 * Curated Section 8.1 Psychophysical Finder presets, Blind Feel Lab (1 vs 2) shootout pairs,
 * constant-Q0 carrier-sweep current calculation, and WebAudio 2 Hz Tap-to-Sync click generator.
 */

export const BODY_CURVE_PADS = Object.freeze([
    { key: 'A', testPad: 1, label: 'Pad A • Glans / Frenulum', defaultMa600: 14, defaultMa1600: 22 },
    { key: 'B', testPad: 2, label: 'Pad B • Scrotum', defaultMa600: 12, defaultMa1600: 19 },
    { key: 'C', testPad: 3, label: 'Pad C • Perineum', defaultMa600: 20, defaultMa1600: 30 }
]);

export const BODY_CURVE_MIDPOINT_TARGETS = Object.freeze([
    { id: 'bc', label: 'BC Midpoint (Perineum ↔ Scrotum)', refPad: 3, refLabel: 'Pad C (Perineum)', midPad: 5, midLabel: 'BC Midpoint' },
    { id: 'ab', label: 'AB Midpoint (Glans ↔ Scrotum)', refPad: 1, refLabel: 'Pad A (Glans)', midPad: 4, midLabel: 'AB Midpoint' },
    { id: 'abc', label: '3P Center (ABC Rotating Swirl)', refPad: 3, refLabel: 'Pad C (Perineum)', midPad: 7, midLabel: '3P Center ABC' }
]);

export const ADAPTATION_TEST_PATTERNS = Object.freeze([
    { id: 'continuous_99', label: 'Continuous 99 /s (Tip-Lock Wind-Up)', modeId: 'l3_lst_tri_band_climax_drive' },
    { id: 'theta_burst', label: 'Theta-Burst (5 Hz Packets)', modeId: 'theta_burst_spinal_windup' },
    { id: 'sacral_33', label: 'Sacral Reflex Driver (33 /s)', modeId: 'sacral_reflex_driver' },
    { id: 'krause_tide', label: 'Krause Harmonic Tide (45–75 /s)', modeId: 'krause_harmonic_tide' },
    { id: 'current_mode', label: 'Current Active Mode', modeId: null }
]);

/**
 * Curated Blind 1 vs 2 Feel Lab Matchups (Section 8.1.2).
 * Each candidate defines pure engine/ESP settings applied at matched user level (Q0).
 */
export const FEEL_LAB_MATCHUPS = Object.freeze([
    {
        id: 'theta_vs_continuous99',
        name: 'Theta-Burst Wind-Up vs. Continuous 99 /s',
        purpose: 'Tests pre-climax arousal & anti-numbing vs. relentless 99 /s drive.',
        candA: { label: 'Theta-Burst (5 Hz Packets)', modeId: 'theta_burst_spinal_windup' },
        candB: { label: 'Continuous 99 /s (Tip-Lock)', modeId: 'l3_lst_tri_band_climax_drive' }
    },
    {
        id: 'krause_vs_biomimetic',
        name: 'Krause Harmonic Tide vs. Biomimetic Velocity Surge',
        purpose: 'Tests smooth breath tide vs. |dA/dt| indentation-velocity co-modulation.',
        candA: { label: 'Krause Harmonic Tide', modeId: 'krause_harmonic_tide' },
        candB: { label: 'Biomimetic Velocity Surge', modeId: 'trkB_ret_biomimetic_psth' }
    },
    {
        id: 'vortex_vs_caress',
        name: '3-Phase Deep Vortex vs. Phantom Caress',
        purpose: 'Tests rotating 120° Clarke carrier swirl vs. C→A gliding wave.',
        candA: { label: '3-Phase Deep Vortex', modeId: 'three_phase_deep_vortex' },
        candB: { label: 'Phantom Caress (Gliding Wave)', modeId: 'phantom_caress_saltation' }
    },
    {
        id: 'split_vs_roottotip',
        name: 'Split-Zone Ping-Pong vs. Root-to-Tip Wave',
        purpose: 'Tests interleaved C/A split-zone routing vs. ascending sagittal sweep.',
        candA: { label: 'Split-Zone Root/Tip Ping-Pong', spatialMode: 'split_zone_ping_pong' },
        candB: { label: 'Root-to-Tip Ascending Wave', spatialMode: 'root_to_tip_wave' }
    },
    {
        id: 'sacral_smooth_vs_doublet',
        name: 'Sacral Smooth Fill vs. 5 ms Doublet Flutter',
        purpose: 'Tests mid-gap Smooth fill vs. 5 ms doublet feel on 33 /s sacral drive.',
        candA: { label: 'Sacral Smooth Fill (m8v=0)', modeId: 'sacral_reflex_driver', espPatch: { m8v: 0 } },
        candB: { label: 'Sacral 5 ms Doublet (m8v=1)', modeId: 'sacral_reflex_driver', espPatch: { m8v: 1 } }
    },
    {
        id: 'ellip_rotating_vs_dipole',
        name: 'Rotating Carrier (e = 0.85) vs. Focal Dipole (e = 0.00)',
        purpose: 'Tests omni-orientation 3P field swirl vs. pinpoint linear dipole.',
        candA: { label: 'Rotating Carrier (e=0.85)', espPatch: { carrierEllipticity: 0.85 } },
        candB: { label: 'Focal Linear Dipole (e=0.00)', espPatch: { carrierEllipticity: 0.0 } }
    },
    {
        id: 'pink_drift_vs_regular',
        name: '1/f Pink Drift ON vs. Strictly Regular OFF',
        purpose: 'Tests bounded 1/f texture variation vs. strictly regular timing.',
        candA: { label: '1/f Drift / Jitter ON', espPatch: { jitter_en: 1 } },
        candB: { label: 'Strictly Regular (OFF)', espPatch: { jitter_en: 0 } }
    },
    {
        id: 'bguard_soft_vs_full',
        name: 'Scrotum B-Guard Soft (0.35) vs. High (0.80)',
        purpose: 'Tests tight scrotal comfort cap vs. fuller scrotal participation (uses Balanced Triangle Embrace so B-Guard is not masked by Split-Zone\'s 0.32 cap).',
        candA: { label: 'B-Guard Soft (0.35)', spatialMode: 'balanced_triangle_embrace', espPatch: { scrotumBCap: 0.35 } },
        candB: { label: 'B-Guard High (0.80)', spatialMode: 'balanced_triangle_embrace', espPatch: { scrotumBCap: 0.80 } }
    }
]);

/**
 * Curated Blind 1 vs 2 Feel Lab Matchups for DG-Lab Coyote 3.0 (1..100 Hz, 4×25ms slices).
 */
export const COYOTE_FEEL_LAB_MATCHUPS = Object.freeze([
    {
        id: 'coyote_krause_vs_velvet',
        name: 'Krause Harmonic Tide vs. Exhale Velvet',
        purpose: 'Tests bright 45–75 Hz rhythmic shimmer vs. warm high-floor parasympathetic exhale bloom.',
        candA: { label: 'Krause Harmonic Tide (45–75 Hz)', modeId: 'krause_harmonic_tide' },
        candB: { label: 'Exhale Velvet (42–64 Hz)', modeId: 'exhale_parasympathetic_velvet' }
    },
    {
        id: 'coyote_theta_vs_sacral',
        name: 'Theta-Burst Wind-Up vs. Sacral Reflex Driver',
        purpose: 'Tests 5 Hz theta-burst packet wind-up vs. steady 33 Hz sacral floor drive.',
        candA: { label: 'Theta-Burst Wind-Up', modeId: 'theta_burst_spinal_windup' },
        candB: { label: 'Sacral Reflex Driver', modeId: 'sacral_reflex_driver' }
    },
    {
        id: 'coyote_tease_vs_roottip',
        name: 'Gatekeeper Edge Tease vs. Root-Hold & Tip-Shimmer',
        purpose: 'Tests slow anticipated rise-and-hold teasing vs. dual-zone alternating split.',
        candA: { label: 'Gatekeeper Edge Tease', modeId: 'arousal_gatekeeper_tease' },
        candB: { label: 'Root-Hold & Tip-Shimmer', modeId: 'root_hold_tip_shimmer' }
    },
    {
        id: 'coyote_phantom_vs_fractal',
        name: 'Phantom Caress vs. Fractal 1/f Ocean Drift',
        purpose: 'Tests directional gliding wave vs. non-repeating 1/f anti-habituation drift.',
        candA: { label: 'Phantom Caress', modeId: 'phantom_caress_saltation' },
        candB: { label: 'Fractal 1/f Drift', modeId: 'stochastic_anti_habituation' }
    },
    {
        id: 'coyote_iso_vs_free',
        name: 'Isochronic Packet Lock vs. Harmonic Breath Flow',
        purpose: 'Tests 1:1 audio-locked tactile packets vs. smooth breath-driven cycling.',
        candA: { label: 'Isochronic Packet Lock', modeId: 'dual_afferent_weave' },
        candB: { label: 'Harmonic Breath Flow', modeId: 'krause_harmonic_tide' }
    },
    {
        id: 'coyote_dual_sweep_vs_steady',
        name: 'Dual-Zone A↔B Sweep vs. Balanced Steady',
        purpose: 'Tests active 1D A↔B spatial oscillation vs. simultaneous balanced dual-channel drive.',
        candA: { label: 'A↔B Spatial Sweep', coyotePatch: { spatialModEnabled: true, spatialModDepthPct: 75, spatialModRateHz: 0.32 } },
        candB: { label: 'Balanced Steady', coyotePatch: { spatialModEnabled: false, spatialModDepthPct: 0 } }
    }
]);

/**
 * Computes constant-Q0 current (mA) at carrier frequency `freqHz` matched to reference
 * `(refFreqHz, refMa)` for chronaxie `tauUs` (us):
 *   I(f) = I_ref * (f + 1/(2*tau)) / (f_ref + 1/(2*tau)).
 */
export function constantQ0CurrentMa(freqHz, refFreqHz, refMa, tauUs = 355) {
    const f = Math.max(300, Math.min(2200, Number(freqHz) || 700));
    const fr = Math.max(300, Math.min(2200, Number(refFreqHz) || 650));
    const ir = Math.max(0, Number(refMa) || 0);
    const inv2Tau = 0.5 / ((Math.max(50, Math.min(900, Number(tauUs) || 355))) * 1e-6);
    return Number((ir * ((f + inv2Tau) / (fr + inv2Tau))).toFixed(2));
}

/**
 * Generates an anonymous randomized blind pair assignment `{ slot1, slot2, swapped }`.
 */
export function createBlindPairAssignment(matchup, rng = Math.random) {
    if (!matchup) return null;
    const swapped = rng() >= 0.5;
    return {
        matchupId: matchup.id,
        matchupName: matchup.name,
        swapped,
        slot1: swapped ? { ...matchup.candB, orig: 'B' } : { ...matchup.candA, orig: 'A' },
        slot2: swapped ? { ...matchup.candA, orig: 'A' } : { ...matchup.candB, orig: 'B' }
    };
}

/**
 * Aggregates unblinded Feel Lab shootout tallies per matchup.
 */
export function summarizeFeelLabRounds(rounds = []) {
    const map = {};
    for (const r of (rounds || [])) {
        if (!r || !r.pairId) continue;
        if (!map[r.pairId]) {
            map[r.pairId] = {
                pairId: r.pairId,
                name: r.pairName || r.pairId,
                labelA: r.labelA || 'A',
                labelB: r.labelB || 'B',
                winsA: 0,
                winsB: 0,
                ties: 0,
                tagsA: {},
                tagsB: {}
            };
        }
        const entry = map[r.pairId];
        if (r.winnerOrig === 'A') {
            entry.winsA++;
            for (const tg of (r.tags || [])) entry.tagsA[tg] = (entry.tagsA[tg] || 0) + 1;
        } else if (r.winnerOrig === 'B') {
            entry.winsB++;
            for (const tg of (r.tags || [])) entry.tagsB[tg] = (entry.tagsB[tg] || 0) + 1;
        } else {
            entry.ties++;
        }
    }
    return Object.values(map);
}

/**
 * Plays a short crisp 1 kHz WebAudio click (12 ms) for the 2 Hz Tap-to-Sync Isochronic Aligner.
 */
export function playSyncClickTone(audioCtxRef) {
    if (typeof window === 'undefined') return null;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        let ctx = audioCtxRef;
        if (!ctx || ctx.state === 'closed') {
            ctx = new AudioCtx();
        }
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1040, now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.22, now + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.016);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.02);
        return ctx;
    } catch (_) {
        return audioCtxRef || null;
    }
}
