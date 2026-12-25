/**
 * FocStimProtocol.js
 * Pure, zero-dependency wire protocol encoder, RFC 2104 HMAC-SHA256 challenge-response & per-message
 * full-payload session MAC authenticator, finite-float safety sanitizer, 3-voice crossfade synthesizer,
 * and telemetry parser for the FOC-Stim V4 Multi-Oscillator Custom Firmware (v3.2 ESP32-S3 + STM32G473RE Pure Binary 100 Hz).
 */

export const FOCSTIM_FIRMWARE_VERSION = '3.2.0-s3';
export const FOCSTIM_MAX_JSON_LINE_BYTES = 1000; // ESP32 v4 accepts 1023-char lines (USB/TCP line buffers, MAC check)
export const FOCSTIM_TCP_DEFAULT_PORT = 55533;
export const FOCSTIM_USB_BAUD_RATE = 115200;

export const FOCSTIM_HARD_CEILING_MAX = 200.0; // full 0..200 scale = Max Cal (<= 200 mA, stock FOC-Stim V4 limit)
export const FOCSTIM_DEFAULT_CEILING = 75.0;
export const FOCSTIM_HARD_MAX_BODY_AMPS = 0.200; // = STM32 BODY_CURRENT_MAX / ESP32 kFirmwareMaxBodyCurrentAmps
export const FOCSTIM_DEFAULT_MAX_BODY_AMPS = 0.100;
export const FOCSTIM_DEFAULT_ZERO_BODY_AMPS = 0.002;

export const FOCSTIM_EVENT_FLAGS = Object.freeze({
    FLAG_NONE: 0,
    FLAG_ARMED: 1 << 0,                  // 1
    FLAG_DROP_CUT: 1 << 1,               // 2
    FLAG_FRACTIONATION_DROP: 1 << 1,     // 2
    FLAG_STUTTER_TICK: 1 << 2,           // 4
    FLAG_CLIMAX_SURGE: 1 << 3,           // 8
    FLAG_FAST_SLEW_RECOVER: 1 << 4,      // 16
    FLAG_DISARM_CLEAN: 1 << 5,           // 32
    FLAG_AUDIO_TRANSIENT_ACCENT: 1 << 6, // 64
    FLAG_DIRECT_VOICE_OVERRIDE: 1 << 7   // 128
});

// v3: 15 distinct modes matching ESP32 ReceptorModeId (0..14) organized under 5 functional categories
export const FOCSTIM_RECEPTOR_MODE_IDS = Object.freeze([
    'krause_harmonic_tide',             // 0: Cat 1 - Krause Harmonic Tide
    'trkB_ret_biomimetic_psth',         // 1: Cat 1 - Biomimetic Velocity Surge
    'meissner_ra1_flutter',             // 2: Cat 1 - Meissner Velvet Flutter
    'phantom_caress_saltation',         // 3: Cat 1 - Phantom Caress (Tactile Saltation)
    'three_phase_deep_vortex',          // 4: Cat 1 - 3-Phase Deep Vortex
    'dual_afferent_weave',              // 5: Cat 2 - Isochronic Packet Lock
    'exhale_parasympathetic_velvet',    // 6: Cat 2 - Exhale Parasympathetic Velvet
    'stochastic_anti_habituation',      // 7: Cat 2 - Fractal 1/f Ocean Drift
    'arousal_gatekeeper_tease',         // 8: Cat 3 - Arousal Gatekeeper & Tease
    'root_hold_tip_shimmer',            // 9: Cat 3 - Root-Hold & Tip-Shimmer
    'sacral_reflex_driver',             // 10: Cat 4 - Sacral Reflex Driver (Consolidated M3 + M8)
    'hypogastric_sympathetic_throb',    // 11: Cat 4 - Catch-Like Bulbocavernosus Throb
    'theta_burst_spinal_windup',        // 12: Cat 4 - Theta-Burst Spinal Wind-Up
    'l3_lst_tri_band_climax_drive',     // 13: Cat 5 - Pulsed Tri-Zone Wind-Up
    'pudendal_krause_climax_burst'      // 14: Cat 5 - Systolic Expulsion Wave
]);

export const FOCSTIM_MODE_CATEGORIES = Object.freeze([
    { id: 'sensual_biomimetic', name: '1. Sensual & Biomimetic Touch', subtitle: 'Mucocutaneous Pleasure & Lifelike Caress' },
    { id: 'hypnotic_trance',    name: '2. Hypnotic & Parasympathetic Trance', subtitle: 'Audio-Visual Binding & Deep Induction' },
    { id: 'edging_tease',       name: '3. Edging, Denial & Dopaminergic Tease', subtitle: 'Plateau Control & Anticipation' },
    { id: 'spinal_reflex',      name: '4. Spinal & Pelvic Floor Reflex', subtitle: 'Heavy Muscular & Sacral Drive' },
    { id: 'climax_summit',      name: '5. Climax Escalation & Summit', subtitle: 'Stage-Coupled Finishers' }
]);

export const FOCSTIM_V3_MODES = Object.freeze([
    // Category 1: Sensual & Biomimetic Touch
    { id: 'krause_harmonic_tide', index: 0, category: 'sensual_biomimetic', name: 'Krause Harmonic Tide', badge: 'Krause Tide', defaultMinHz: 45, defaultMaxHz: 75, description: '45–75 /s Smooth Tip-forward breath tide (860 Hz Perineum C anchor + 1550 Hz Velvet Swell Glans A shimmer) with +20° velocity lead and 1/f drift.' },
    { id: 'trkB_ret_biomimetic_psth', index: 1, category: 'sensual_biomimetic', name: 'Biomimetic Velocity Surge', badge: 'Velocity Surge', defaultMinHz: 48, defaultMaxHz: 86, description: 'Smooth continuous |dA/dt| velocity-led Tip wave (48→86 /s) with silky Glans A shimmer crests and zero abrupt snaps.' },
    { id: 'meissner_ra1_flutter', index: 2, category: 'sensual_biomimetic', name: 'Meissner Velvet Flutter', badge: 'Velvet Flutter', defaultMinHz: 30, defaultMaxHz: 56, description: '30–56 /s Crisp Symmetric Pearl flutter anchored Tip-forward on Glans A + Perineum C counterbalance with B-Guard comfort cap.' },
    { id: 'phantom_caress_saltation', index: 3, category: 'sensual_biomimetic', name: 'Phantom Caress (Gliding Wave)', badge: 'Phantom Caress', defaultMinHz: 44, defaultMaxHz: 64, description: 'Continuous 1450–1700 Hz Velvet Swell caress gliding smoothly Perineum C → Glans A with a warm continuous Tip layer (zero dead silence).' },
    { id: 'three_phase_deep_vortex', index: 4, category: 'sensual_biomimetic', name: '3-Phase Deep Vortex', badge: '3P Deep Vortex', defaultMinHz: 50, defaultMaxHz: 68, description: '50–68 /s Rotating 3-phase Clarke carrier swirl anchored around Glans A + Perineum C (honoring B-Guard cap) with alternating breath handedness.' },
    // Category 2: Hypnotic & Parasympathetic Trance
    { id: 'dual_afferent_weave', index: 5, category: 'hypnotic_trance', name: 'Isochronic Packet Lock', badge: 'Isochronic Lock', defaultMinHz: 6, defaultMaxHz: 27, description: 'High-floor (74–100%) crisp Tip-forward Teardrop packets phase-locked 1:1 to each 6–27 Hz audio isochronic pulse (24 Hz free-run).' },
    { id: 'exhale_parasympathetic_velvet', index: 6, category: 'hypnotic_trance', name: 'Exhale Parasympathetic Velvet', badge: 'Exhale Velvet', defaultMinHz: 42, defaultMaxHz: 64, description: 'High-floor (78–98%) ultra-soft 1350–1700 Hz Velvet Swell exhale bloom across Glans A + Perineum C with gentle vagal cushion.' },
    { id: 'stochastic_anti_habituation', index: 7, category: 'hypnotic_trance', name: 'Fractal 1/f Ocean Drift', badge: '1/f Ocean Drift', defaultMinHz: 42, defaultMaxHz: 78, description: 'Three independent 1/f pink-noise waves (3 s, 15 s, 60 s) smoothly drifting rate, multiplet contour, and focus along the Tip-forward A↔C corridor.' },
    // Category 3: Edging, Denial & Dopaminergic Tease
    { id: 'arousal_gatekeeper_tease', index: 8, category: 'edging_tease', name: 'Plateau Edge Surf', badge: 'Plateau Surf', defaultMinHz: 48, defaultMaxHz: 66, description: 'Smooth high-floor (80–98%) Tip-forward edging wave: steady 24–33 /s Perineum C grounding interleaved with lush 48–66 /s Glans A swells (zero low holds or sudden snaps).' },
    { id: 'root_hold_tip_shimmer', index: 9, category: 'edging_tease', name: 'Root-Hold & Tip-Shimmer', badge: 'Root & Tip Split', defaultMinHz: 20, defaultMaxHz: 80, description: '3P Dual-Pathway: steady 20 /s grounding beats on Perineum C (B-Guarded) interleaved in silent gaps with full-Q0 60–80 /s 1600 Hz Velvet Swell bursts on Glans A.' },
    // Category 4: Spinal & Pelvic Floor Reflex
    { id: 'sacral_reflex_driver', index: 10, category: 'spinal_reflex', name: 'Sacral Reflex Driver', badge: 'Sacral Driver', defaultMinHz: 33, defaultMaxHz: 80, description: 'Strictly regular 33–40 /s S2–S4 Perineum C sacral drive paired with interleaved 66–80 /s 1520 Hz Glans A shimmer fill.' },
    { id: 'hypogastric_sympathetic_throb', index: 11, category: 'spinal_reflex', name: 'Catch-Like Bulbocavernosus Throb', badge: 'CIT Throb', defaultMinHz: 10, defaultMaxHz: 54, description: 'Low-adaptation 10–18 /s Catch-Like onset doublet motor throb on Perineum C paired with interleaved 1550 Hz Glans A shimmer.' },
    { id: 'theta_burst_spinal_windup', index: 12, category: 'spinal_reflex', name: 'Theta-Burst Spinal Wind-Up', badge: 'Theta-Burst', defaultMinHz: 33, defaultMaxHz: 99, description: 'Continuous 4.5–6.2 Hz theta-rippled Tip+Root waves (80–100% floor, zero silent dropouts) driving Glans A shimmer over a 33 /s Perineum C anchor.' },
    // Category 5: Climax Escalation & Summit
    { id: 'l3_lst_tri_band_climax_drive', index: 13, category: 'climax_summit', name: 'Tip-Lock Escalation Wind-Up', badge: 'Tip-Lock Wind-Up', defaultMinHz: 33, defaultMaxHz: 99, description: 'Unyielding 33 /s Perineum C anchor interleaved with relentless 66→99 /s 1520–1700 Hz Glans A drive converging to razor-sharp Tip focus.' },
    { id: 'pudendal_krause_climax_burst', index: 14, category: 'climax_summit', name: 'Tip-Lock Relentless Summit', badge: 'Tip-Lock Summit', defaultMinHz: 33, defaultMaxHz: 105, description: 'Auto Tip-locked Summit: relentless 90–100% 99–105 /s Glans A drive backed by 1.0→1.7 Hz Catch-Like Perineum C contractions (B suppressed).' }
]);

// v3: Six purpose-built 3P spatial routing modes for {A Glans, B Scrotum, C Perineum}
export const FOCSTIM_SPATIAL_MODE_IDS = Object.freeze([
    'root_to_tip_wave',          // 0: 1. Root-to-Tip Ascending Wave (C <-> A with B-Guard)
    'pelvic_vortex',             // 1: 2. 3-Phase Pelvic Vortex (Tip-weighted A+C swirl)
    'ocular_pendulum_tip',       // 2: 3. Ocular Pendulum + Tip Pull (C <-> A + B-Guard)
    'split_zone_ping_pong',      // 3: 4. Split-Zone Root & Tip Ping-Pong (Default: C anchor, A full-Q0 fills)
    'cradle_to_crown_bloom',     // 4: 5. Cradle-to-Crown Radial Bloom (A+C bloom -> focal A crest)
    'balanced_triangle_embrace'  // 5: 6. Balanced Full-Triangle Embrace (A/C + B-Guard cap)
]);

export const FOCSTIM_SPATIAL_MODES = Object.freeze([
    { id: 'root_to_tip_wave', index: 0, name: '1. Root-to-Tip Ascending Wave (C ↔ A)', shortLabel: 'Root-to-Tip', badge: 'C↔A Wave', description: 'Tip-forward glide between Perineum (C) and Glans (A) keeping Glans A continuously warm while Scrotum (B) stays softly capped by B-Guard.' },
    { id: 'pelvic_vortex', index: 1, name: '2. 3-Phase Pelvic Vortex (Tip-Weighted)', shortLabel: 'Pelvic Vortex', badge: '3P Vortex', description: 'Continuous rotating 3-phase carrier swirl anchored around Glans (A) and Perineum (C) while honoring the Scrotum (B) B-Guard cap.' },
    { id: 'ocular_pendulum_tip', index: 2, name: '3. Ocular Pendulum + Tip Pull (C↔A)', shortLabel: 'Ocular + Tip', badge: 'Ocular + Tip', description: 'Maps Bilateral Pacer smoothly across Perineum (C) ↔ Glans (A) with breath pulling intensity upward onto Glans (A) and B softly capped.' },
    { id: 'split_zone_ping_pong', index: 3, name: '4. Split-Zone Root & Tip Ping-Pong (C / A • Default)', shortLabel: 'Root/Tip Split', badge: 'Split Ping-Pong', description: 'Anchor bursts fire on Perineum (C) for deep sacral/motor tone; interleaved gap-fill bursts jump at full Q0 onto Glans (A) with Scrotum (B) softly capped.' },
    { id: 'cradle_to_crown_bloom', index: 4, name: '5. Cradle-to-Crown Radial Bloom (A+C → A)', shortLabel: 'Cradle→Crown', badge: 'Radial Bloom', description: 'Blooms from a warm A+C field out into a razor-sharp cathodic focal crest on Glans (A) on every surge, with Scrotum (B) softly capped.' },
    { id: 'balanced_triangle_embrace', index: 5, name: '6. Balanced Full-Triangle Embrace (120°)', shortLabel: 'Full Embrace', badge: '120° Embrace', description: 'Holds a continuous rotating 3-phase field across Glans (A), Perineum (C), and Scrotum (B) up to your Scrotum B Cap.' }
]);

export const FOCSTIM_CLIMAX_PROFILES = Object.freeze([
    {
        id: 'phasic_expulsion',
        index: 0,
        shortLabel: 'Phasic Expulsion',
        name: '1. Phasic Expulsion (Tip-Lock Classic)',
        badge: 'Tip-Lock CIT',
        description: 'Wind-Up: Continuous Theta-Burst → Tip-Lock Escalation. Summit: Relentless 99/s Glans A drive + 1.0→1.7 Hz CIT Perineum C surges (B suppressed). Landing: Perineum C Glans Shield.'
    },
    {
        id: 'rolling_multi_summit',
        index: 1,
        shortLabel: 'Rolling Multi-Summit',
        name: '2. Rolling Multi-Summit (Smooth Waves)',
        badge: 'Tip-Warm Waves',
        description: 'Wind-Up: Krause Tide → Continuous Theta-Burst. Summit: repeatable 20 s Tip-locked crests alternating with 10 s smooth A+C surf valleys (80% floor) until Landing.'
    },
    {
        id: 'reflex_overdrive',
        index: 2,
        shortLabel: 'Reflex Overdrive',
        name: '3. Reflex Overdrive (Relentless Tip-Lock)',
        badge: '96–105/s Tip-Lock',
        description: 'Wind-Up: Sacral Driver + Tip Fill → Tip-Lock Wind-Up. Summit: sustained 96–105 /s Glans A overdrive with subtle 3 s rate ripples (staying Tip-locked, zero B drops).'
    },
    {
        id: 'autonomous_edge_surf',
        index: 3,
        shortLabel: 'Auto Edge-Surf',
        name: '4. Autonomous Edge-Surf (Infinite Loop)',
        badge: 'Smooth Loop +2%',
        description: 'Cycles Stage 1 Tip-Lock Wind-Up ↔ smooth high-floor Plateau Edge Surf, ratcheting +2% per cycle to your power cap until you click Summit.'
    }
]);

export const FOCSTIM_DEFAULT_PAD_AREAS_CM2 = Object.freeze([10.0, 18.0, 22.0, 18.0]); // A Glans, B Scrotum, C Perineum, D
export const FOCSTIM_DEFAULT_SHANNON_K = 1.55;
export const FOCSTIM_DEFAULT_SCROTUM_B_CAP = 0.45;
export const FOCSTIM_DEFAULT_CENTER_BALANCE = 0.08;

export const FOCSTIM_TOPOLOGIES = Object.freeze([
    {
        id: 1,
        key: '2p_bipolar',
        name: '2-Electrode Bipolar (Ch. A ↔ Ch. B)',
        shortLabel: '2P Bipolar (A↔B)',
        badge: '2P Bipolar',
        channels: 2,
        description: 'Single bipolar electrode pair on Ch. A & Ch. B (Ch. C = D = 0).'
    },
    {
        id: 2,
        key: '3p_star',
        name: '3P Midline Chain (A Glans • B Scrotum • C Perineum)',
        shortLabel: '3P Sagittal (A/B/C)',
        badge: '3P Sagittal Chain',
        channels: 3,
        description: '3-Zone Midline Sagittal Chain: Pad A Glans/Frenulum (10 cm²), Pad B Scrotum (18 cm²), Pad C Perineum (22 cm²).'
    },
    {
        id: 3,
        key: '4p_tetra',
        name: '4-Electrode Quad-Phase (Ch. A, B, C, D)',
        shortLabel: '4P Quad (A/B/C/D)',
        badge: '4P Quad-Phase',
        channels: 4,
        description: 'Full 4-electrode spatial vector matrix across A, B, C, and D.'
    },
    {
        id: 4,
        key: '2x2_dual_bipolar',
        name: '2×2 Dual Bipolar (Pair 1 A↔B • Pair 2 C↔D)',
        shortLabel: '2×2 Dual Bipolar',
        badge: '2×2 Dual Pair',
        channels: 4,
        description: 'Independent Anterior (Ch. A↔B) and Posterior/Perineal (Ch. C↔D) bipolar pairs.'
    }
]);

export const FOCSTIM_STM32_OUTPUT_MODES = Object.freeze([
    {
        id: 6,
        key: 'summed',
        name: 'Mode 6 — Coalesced Summed Multi-Carrier (+2nd Harmonic Steer)',
        shortLabel: 'Summed [6] (Coalesced)',
        description: 'Bundles coincident voice bursts with remainder-preserving phase & union duty cycle plus 4th harmonic steering voice.'
    }
    // Mode 5 (Time-Sliced Interleaved) removed: current firmware only supports Summed (6).
]);

export const FOCSTIM_SYNTH_SOURCES = Object.freeze([
    {
        id: 0,
        key: 'paired_macro',
        name: '0 — Paired Macro (ESP32 12-Mode Neuro-Mechanoreceptor Engine)',
        shortLabel: 'Paired Macro [0]'
    },
    {
        id: 1,
        key: 'direct_voices',
        name: '1 — Paired Direct 3-Voice Override (Crossfade / Custom Voices)',
        shortLabel: 'Direct 3-Voice [1]'
    },
    {
        id: 2,
        key: 'standalone',
        name: '2 — Standalone Untethered (Requires 10s Physical Rotary Button Confirm)',
        shortLabel: 'Standalone [2]'
    }
]);

/**
 * Sanitizes a floating-point number so NaN or +/-Infinity can NEVER leak into a wire frame (v2.7 Issue #24).
 */
export function finiteFloat(val, fallback = 0.0, min = -Infinity, max = Infinity, decimals = null) {
    const n = Number(val);
    const safe = Number.isFinite(n) ? n : fallback;
    const clamped = Math.max(min, Math.min(max, safe));
    if (typeof decimals === 'number' && decimals >= 0) {
        return Number(clamped.toFixed(decimals));
    }
    return clamped;
}

/**
 * Sanitizes an integer within [min, max].
 */
export function finiteInt(val, fallback = 0, min = -2147483648, max = 2147483647) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

const LEGACY_MODE_ALIASES = Object.freeze({
    l6_dgc_excitatory_weave: 10,
    pudendal_dgn_reflex_wave: 10,
    pudendal_hypogastric_coupled_arc: 10,
    isochronic_packet_lock: 5,
    fractal_ocean_drift: 7,
    catch_like_bulbocavernosus_throb: 11,
    pulsed_tri_zone_windup: 13,
    systolic_expulsion_wave: 14
});

const LEGACY_SPATIAL_ALIASES = Object.freeze({
    antiphase_breath: 0,
    bilateral_pan: 2,
    complementary_split: 3,
    climax_triad_split: 3,
    mirror_a: 5
});

export function modeIdToIndex(modeIdOrIndex) {
    if (typeof modeIdOrIndex === 'number' && Number.isFinite(modeIdOrIndex)) {
        return finiteInt(modeIdOrIndex, 0, 0, FOCSTIM_RECEPTOR_MODE_IDS.length - 1);
    }
    const key = String(modeIdOrIndex || '').trim();
    const idx = FOCSTIM_RECEPTOR_MODE_IDS.indexOf(key);
    if (idx >= 0) return idx;
    if (LEGACY_MODE_ALIASES[key] !== undefined) return LEGACY_MODE_ALIASES[key];
    return 0;
}

export function indexToModeId(index) {
    const idx = finiteInt(index, 0, 0, FOCSTIM_RECEPTOR_MODE_IDS.length - 1);
    return FOCSTIM_RECEPTOR_MODE_IDS[idx] || FOCSTIM_RECEPTOR_MODE_IDS[0];
}

export function spatialModeToIndex(spatialIdOrIndex) {
    if (typeof spatialIdOrIndex === 'number' && Number.isFinite(spatialIdOrIndex)) {
        return finiteInt(spatialIdOrIndex, 0, 0, FOCSTIM_SPATIAL_MODE_IDS.length - 1);
    }
    const key = String(spatialIdOrIndex || '').trim();
    const idx = FOCSTIM_SPATIAL_MODE_IDS.indexOf(key);
    if (idx >= 0) return idx;
    if (LEGACY_SPATIAL_ALIASES[key] !== undefined) return LEGACY_SPATIAL_ALIASES[key];
    return 0;
}

export function indexToSpatialMode(index) {
    const idx = finiteInt(index, 0, 0, FOCSTIM_SPATIAL_MODE_IDS.length - 1);
    return FOCSTIM_SPATIAL_MODE_IDS[idx] || FOCSTIM_SPATIAL_MODE_IDS[0];
}

export function climaxProfileToIndex(profileOrIndex) {
    if (typeof profileOrIndex === 'number' && Number.isFinite(profileOrIndex)) {
        return finiteInt(profileOrIndex, 0, 0, FOCSTIM_CLIMAX_PROFILES.length - 1);
    }
    const key = String(profileOrIndex || '').toLowerCase().trim();
    const found = FOCSTIM_CLIMAX_PROFILES.find(p => p.id === key);
    return found ? found.index : 0;
}

export function climaxStageToIndex(stageOrIndex) {
    if (typeof stageOrIndex === 'number' && Number.isFinite(stageOrIndex)) {
        return finiteInt(stageOrIndex, 0, 0, 3);
    }
    const s = String(stageOrIndex || '').toLowerCase().trim();
    if (s === 'wind_up' || s === 'windup') return 1;
    if (s === 'summit') return 2;
    if (s === 'afterglow') return 3;
    return 0;
}

/**
 * FIPS 180-4 SHA-256 round constants used by RFC 2104 HMAC-SHA256 challenge-response and
 * per-message full-payload session MAC authentication (v2.10).
 */
const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

function sha256Bytes(msgBytes) {
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

    const bitLen = msgBytes.length * 8;
    const padLen = ((msgBytes.length + 9 + 63) & ~63);
    const padded = new Uint8Array(padLen);
    padded.set(msgBytes, 0);
    padded[msgBytes.length] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(padLen - 4, bitLen >>> 0, false);

    const w = new Uint32Array(64);
    for (let off = 0; off < padLen; off += 64) {
        for (let i = 0; i < 16; i++) {
            w[i] = dv.getUint32(off + i * 4, false);
        }
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ ((~e) & g);
            const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + temp1) >>> 0;
            d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    odv.setUint32(0, h0, false);  odv.setUint32(4, h1, false);
    odv.setUint32(8, h2, false);  odv.setUint32(12, h3, false);
    odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
    odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
    return out;
}

function asciiToBytes(str) {
    const s = String(str ?? '');
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
        out[i] = s.charCodeAt(i) & 0xFF;
    }
    return out;
}

/**
 * Standard RFC 2104 HMAC-SHA256 challenge-response digest (64 hex chars) matching
 * NetworkSecurityPolicy::computeChallengeDigest in esp32_s3_focstim_hybrid_firmware.cpp (v2.8 Issue #8).
 * Never transmits the pairing token in plaintext over Wi-Fi TCP.
 */
/**
 * Derives the per-session HMAC key after a successful `auth_hmac` login (v2.9 Issue #12),
 * matching `NetworkSecurityPolicy::verifyChallengeResponse` (`HMAC-SHA256(token, "sess:" + challenge)`).
 */
let _autoSessionSeq = 0;

/**
 * Resets or seeds the monotonic per-session sequence counter used when `options.seq` is omitted.
 */
export function resetFocStimSessionSeq(startSeq = 0) {
    const n = Number(startSeq);
    _autoSessionSeq = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    return _autoSessionSeq;
}

export function deriveFocStimSessionKey(token, challenge) {
    _autoSessionSeq = 0;
    return computeFocStimChallengeDigest(token, `sess:${String(challenge ?? "")}`);
}

const CANONICAL_CMD_ID_TO_NAME = Object.freeze({
    1: 'status',
    2: 'disarm',
    3: 'arm',
    4: 'auth',
    5: 'getchallenge',
    6: 'auth_hmac',
    7: 'showtoken',
    8: 'settoken',
    9: 'tcparm',
    10: 'tcpbridge',
    11: 'plainauth',
    12: 'setcal',
    13: 'steersign',
    14: 'hello',
    15: 'macro',
    16: 'voices',
    17: 'cal',
    18: 'standalone',
    19: 'telemrate',
    20: 'lockknob',
    21: 'power',
    22: 'limit',
    23: 'mode',
    24: 'spatial',
    25: 'climax',
    26: 'floor',
    27: 'isocal',
    28: 'wifi',
    29: 'topo',
    30: 'bridge',
    31: 'streamer',
    32: 'loopback',
    33: 'iso',
    34: 'watchdogtest',
    35: 'tcpmac',
    36: 'stm32dfu',
    37: 'stm32reset',
    38: 'setknob'
});

/**
 * Strips `"mac":"..."` (and its adjacent comma) from a serialized JSON command line, matching
 * `stripJsonMacField` in `esp32_s3_focstim_hybrid_firmware.cpp` (v2.10 Issue #1).
 */
export function stripFocStimJsonMacField(rawJsonLine) {
    const trimmed = String(rawJsonLine ?? '').trim();
    if (!trimmed) return '';
    return trimmed
        .replace(/,\s*"mac"\s*:\s*"[^"]*"/, '')
        .replace(/"mac"\s*:\s*"[^"]*"\s*,\s*/, '')
        .replace(/"mac"\s*:\s*"[^"]*"/, '');
}

/**
 * Computes the 16-hex-char per-message session MAC (`"mac"`) over direction (`"c2s"`) + monotonic `seq` +
 * canonical string command name + exact clean JSON/ASCII payload (without `"mac"`), matching
 * `NetworkSecurityPolicy::computeSessionMessageMac` in `esp32_s3_focstim_hybrid_firmware.cpp` (v2.10 Issues #1, #15).
 * Preserves `seq = 0` without coercing to `1`.
 */
export function computeFocStimSessionMessageMac(sessionKey, seq, cmdTypeOrPayload = 'macro', cleanPayload = '') {
    const rawSeq = Number(seq);
    const s = Number.isFinite(rawSeq) ? Math.max(0, Math.trunc(rawSeq)) : 0;

    let cmdName = 'macro';
    let payloadStr = typeof cleanPayload === 'string' ? cleanPayload.trim() : '';

    if (cmdTypeOrPayload && typeof cmdTypeOrPayload === 'object') {
        const clone = { ...cmdTypeOrPayload };
        delete clone.mac;
        if (clone.seq === undefined && s > 0) {
            clone.seq = s;
        }
        cmdName = String(clone.type || 'macro').toLowerCase();
        payloadStr = JSON.stringify(clone);
    } else if (typeof cmdTypeOrPayload === 'number') {
        cmdName = CANONICAL_CMD_ID_TO_NAME[Math.trunc(cmdTypeOrPayload)] || 'macro';
    } else if (typeof cmdTypeOrPayload === 'string') {
        const trimmed = cmdTypeOrPayload.trim();
        if (trimmed.startsWith('{')) {
            payloadStr = stripFocStimJsonMacField(trimmed);
            try {
                const parsed = JSON.parse(payloadStr);
                cmdName = String(parsed.type || 'macro').toLowerCase();
            } catch (_) {
                cmdName = 'macro';
            }
        } else if (trimmed.length > 0) {
            cmdName = trimmed.toLowerCase();
        }
    }

    const msg = `c2s:${s}:${cmdName}:${payloadStr}`;
    return computeFocStimChallengeDigest(sessionKey, msg).slice(0, 16);
}

/**
 * Attaches monotonic `seq` and full-payload 16-hex-char `mac` to a JSON command object when `sessionKey` is provided.
 */
export function attachFocStimSessionMac(payloadObj, sessionKey = null, seq = null) {
    if (!payloadObj || typeof payloadObj !== 'object') return payloadObj;
    const out = { ...payloadObj };
    delete out.mac;
    if (!sessionKey) {
        return out;
    }
    const explicitSeq = seq ?? out.seq;
    let s;
    if (explicitSeq !== null && explicitSeq !== undefined && Number.isFinite(Number(explicitSeq))) {
        s = Math.max(0, Math.trunc(Number(explicitSeq)));
    } else {
        _autoSessionSeq = (_autoSessionSeq + 1) >>> 0;
        s = _autoSessionSeq;
    }
    out.seq = s;
    const cleanJson = JSON.stringify(out);
    const mac = computeFocStimSessionMessageMac(sessionKey, s, String(out.type || 'macro'), cleanJson);
    return { ...out, mac };
}

export function computeFocStimChallengeDigest(token, challenge) {
    let keyBytes = asciiToBytes(token);
    if (keyBytes.length > 64) {
        keyBytes = sha256Bytes(keyBytes);
    }
    const keyBlock = new Uint8Array(64);
    keyBlock.set(keyBytes, 0);

    const msgBytes = asciiToBytes(challenge);
    const innerInput = new Uint8Array(64 + msgBytes.length);
    const outerInput = new Uint8Array(64 + 32);
    for (let i = 0; i < 64; i++) {
        innerInput[i] = keyBlock[i] ^ 0x36;
        outerInput[i] = keyBlock[i] ^ 0x5c;
    }
    innerInput.set(msgBytes, 64);
    const innerDigest = sha256Bytes(innerInput);
    outerInput.set(innerDigest, 64);
    const outerDigest = sha256Bytes(outerInput);

    let hex = '';
    for (let i = 0; i < 32; i++) {
        hex += outerDigest[i].toString(16).padStart(2, '0');
    }
    return hex;
}

/**
 * Generates a cryptographically strong (or high-entropy fallback) 16-24 character ASCII pairing token
 * suitable for USB `settoken <secret>` provisioning (12..39 printable non-whitespace chars).
 */
let _drbgCounter = 1;
function fillCsprngBytes(buf) {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
        globalThis.crypto.getRandomValues(buf);
        return;
    }
    // SHA-256 counter-mode DRBG fallback for Node 18 ESM (no Math.random, no external imports)
    let offset = 0;
    while (offset < buf.length) {
        _drbgCounter = (_drbgCounter + 1) >>> 0;
        const hr = (typeof process !== 'undefined' && process.hrtime && typeof process.hrtime.bigint === 'function')
            ? process.hrtime.bigint().toString(16)
            : String(Date.now());
        const pid = (typeof process !== 'undefined' && process.pid) ? process.pid : 0;
        const seedStr = `drbg:${hr}:${Date.now()}:${pid}:${_drbgCounter}`;
        const block = sha256Bytes(asciiToBytes(seedStr));
        const copyLen = Math.min(block.length, buf.length - offset);
        buf.set(block.subarray(0, copyLen), offset);
        offset += copyLen;
    }
}

export function generateRandomFocStimToken(length = 24) {
    // 59-character unambiguous alphabet with rejection sampling (rejects >= 236 = 4 * 59) to eliminate modulo bias
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_';
    const cleanLen = finiteInt(length, 24, 16, 39);
    for (let attempt = 0; attempt < 8; attempt++) {
        const buf = new Uint8Array(cleanLen * 2);
        fillCsprngBytes(buf);
        let out = 'hs4-';
        let idx = 0;
        while (out.length < cleanLen) {
            if (idx >= buf.length) {
                fillCsprngBytes(buf);
                idx = 0;
            }
            const b = buf[idx++];
            if (b < 236) {
                out += alphabet[b % 59];
            }
        }
        if (validateFocStimToken(out).valid) {
            return out;
        }
    }
    throw new Error('Failed to generate a valid FOC-Stim pairing token from CSPRNG after 8 attempts');
}

/**
 * Validates whether a user-supplied pairing token meets the v2.10 firmware requirements:
 * 12..39 printable ASCII characters with no whitespace, >= 6 distinct chars, >= 2 character classes,
 * and no common weak substrings ("password", "qwerty", "123456", "hypnostation").
 */
export function validateFocStimToken(token) {
    const fail = (reason) => ({ valid: false, ok: false, reason, error: reason });
    if (typeof token !== 'string') {
        return fail('Token must be a string');
    }
    const trimmed = token.trim();
    if (trimmed.length < 12 || trimmed.length > 39) {
        return fail('Token must be between 12 and 39 characters');
    }
    if (/\s/.test(trimmed)) {
        return fail('Token cannot contain spaces or whitespace');
    }
    for (let i = 0; i < trimmed.length; i++) {
        const code = trimmed.charCodeAt(i);
        if (code < 0x21 || code > 0x7E) {
            return fail('Token must contain only printable ASCII characters');
        }
    }
    const lower = trimmed.toLowerCase();
    if (lower === 'hypnostation-v4') {
        return fail('Legacy default token hypnostation-v4 is rejected by firmware');
    }
    const weakPatterns = ['password', 'qwerty', '123456', 'abcdef', 'admin', 'letmein', 'welcome', 'hypnostation'];
    for (const pat of weakPatterns) {
        if (lower.includes(pat)) {
            return fail(`Token contains weak dictionary/sequence pattern '${pat}'`);
        }
    }
    const uniqueChars = new Set(trimmed.split('')).size;
    const hasUpper = /[A-Z]/.test(trimmed);
    const hasLower = /[a-z]/.test(trimmed);
    const hasDigit = /[0-9]/.test(trimmed);
    const hasSymbol = /[^A-Za-z0-9]/.test(trimmed);
    const classes = (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
    if (uniqueChars < 6 || classes < 2) {
        return fail('Token must have at least 6 distinct characters and 2 character classes');
    }
    return { valid: true, ok: true, token: trimmed };
}

/**
 * Sanitizes and clamps a macro state object before encoding.
 */
export function sanitizeFocStimMacroState(params = {}) {
    const ceil = finiteFloat(params.ceil ?? params.hardCeiling ?? 75.0, 75.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const rawPower = finiteFloat(params.power ?? params.targetPower ?? 0.0, 0.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const power = Number(Math.min(ceil, rawPower).toFixed(1));
    const armed = params.armed ? 1 : 0;
    const mode = modeIdToIndex(params.mode ?? params.receptorMode ?? 0);
    const topo = finiteInt(params.topo ?? params.topology ?? 1, 1, 1, 4);
    const stm_mode = 6; // Firmware supports Summed (6) only; interleaved (5) removed. Sent for compatibility.
    const spatial = spatialModeToIndex(params.spatial ?? params.spatialMode ?? 0);
    const climax = climaxStageToIndex(params.climax ?? params.climaxStage ?? 0);
    const climax_prog = finiteFloat(params.climax_prog ?? params.climaxProgress01 ?? 0.0, 0.0, 0.0, 1.0, 3);
    const slew = finiteFloat(params.slew ?? params.maxSlewPerSec ?? 4.0, 4.0, 0.5, 35.0, 1);
    const breath = finiteFloat(params.breath ?? params.breathWave ?? 0.0, 0.0, -1.0, 1.0, 3);
    const dadt = finiteFloat(params.dadt ?? params.breathDeriv ?? 0.0, 0.0, -1.0, 1.0, 3);
    const pan = finiteFloat(params.pan ?? params.spatialPan ?? 0.0, 0.0, -1.0, 1.0, 3);
    const boost = finiteFloat(params.boost ?? params.climaxBoostPct ?? 45.0, 45.0, 0.0, 80.0, 1);
    const baro_deg = finiteFloat(params.baro_deg ?? params.baroreflexPhaseDeg ?? 0.0, 0.0, -60.0, 60.0, 1);
    const floor_pct = finiteFloat(params.floor_pct ?? params.fractionationFloorPct ?? 75.0, 75.0, 0.0, 95.0, 1);
    const audio_rms = finiteFloat(params.audio_rms ?? params.audioRms ?? 0.0, 0.0, 0.0, 1.0, 3);
    const audio_depth = finiteFloat(params.audio_depth ?? params.audioCoupleDepth ?? 0.0, 0.0, 0.0, 0.35, 3);
    const iso_mod = finiteFloat(params.iso_mod ?? params.isochronicMod ?? 0.0, 0.0, -1.0, 1.0, 3);
    const iso_depth = finiteFloat(params.iso_depth ?? params.isochronicDepth ?? 0.0, 0.0, 0.0, 0.25, 3);
    // Breath cycle period (s). 0 = unknown (ESP estimates it); otherwise clamped 2..30.
    const bpRaw = Number(params.bp_s ?? params.breathPeriodSec ?? 0);
    const bp_s = (Number.isFinite(bpRaw) && bpRaw > 0) ? finiteFloat(bpRaw, 10.0, 2.0, 30.0, 2) : 0;
    // 2-D spatial pan (+x = right, +y = anterior); used by firmware on 3P / 4P topologies.
    const pan_x = finiteFloat(params.pan_x ?? params.panX ?? 0.0, 0.0, -1.0, 1.0, 3);
    const pan_y = finiteFloat(params.pan_y ?? params.panY ?? 0.0, 0.0, -1.0, 1.0, 3);
    // Anti-habituation / afterglow tuning (ESP-side climax & micro-event engine).
    const relief_n = finiteInt(params.relief_n ?? params.reliefN ?? 3, 3, 0, 12);
    const afterglow_m = finiteInt(params.afterglow_m ?? params.afterglowM ?? 6, 6, 0, 20);
    const antiHabRaw = params.anti_hab ?? params.antiHab ?? 1;
    const anti_hab = (antiHabRaw === false || Number(antiHabRaw) === 0) ? 0 : 1;
    const landing_pct = finiteFloat(params.landing_pct ?? params.landingPct ?? 88.0, 88.0, 50.0, 100.0, 1);
    // Texture 0 (Crisp, original) .. 1 (Full): ESP lowers carriers, lengthens bursts and sharpens the onset
    const texture = finiteFloat(params.texture ?? 0.0, 0.0, 0.0, 1.0, 2);
    // Character 0 (Layered, original) .. 1 (Buzz: dominant voice ~92% of the level, steady single train)
    const character = finiteFloat(params.character ?? 0.0, 0.0, 0.0, 1.0, 2);
    // Per-pulse floor 0 (off) .. 0.9: every firing burst >= floor x output level (overlaps still bounded to the level)
    const pulse_floor = finiteFloat(params.pulse_floor ?? params.pulseFloor ?? 0.0, 0.0, 0.0, 0.9, 2);
    // Engine 2 (Ideal Output Specification v2)
    const on01 = (v) => ((v === true || Number(v) === 1) ? 1 : 0);
    const engine = (Number(params.engine) === 1) ? 1 : 2;
    const tau_us = finiteFloat(params.tau_us ?? params.tauUs ?? 355, 355, 50, 600, 0);
    const q_det = finiteFloat(params.q_det ?? params.qDet ?? 0, 0, 0, 50, 3);
    const q_comf = finiteFloat(params.q_comf ?? params.qComf ?? 0, 0, 0, 50, 3);
    const q_max = finiteFloat(params.q_max ?? params.qMax ?? 0, 0, 0, 50, 3);
    const elec_cm2 = finiteFloat(params.elec_cm2 ?? params.elecCm2 ?? 10, 10, 0.25, 64, 2);
    const elec_cm = finiteFloat(params.elec_cm ?? params.elecCm ?? 10, 10, 2, 40, 1);
    const move_cms = finiteFloat(params.move_cms ?? params.moveCms ?? 3, 3, 1, 10, 1);
    const shannon_k = finiteFloat(params.shannon_k ?? params.shannonK ?? FOCSTIM_DEFAULT_SHANNON_K, FOCSTIM_DEFAULT_SHANNON_K, 0.94, 2.0, 2);
    const adapt_comp = on01(params.adapt_comp ?? params.adaptComp ?? 0);
    const m8v = finiteInt(params.m8v ?? 0, 0, 0, 2);
    const cx_seq = finiteInt(params.cx_seq ?? params.cxSeq ?? 0, 0, 0, 65535);
    const test_hz = finiteFloat(params.test_hz ?? params.testHz ?? 0, 0, 0, 2200, 0);
    const test_ma = finiteFloat(params.test_ma ?? params.testMa ?? 0, 0, 0, 200, 1);
    const xf_s = finiteFloat(params.xf_s ?? params.xfadeS ?? 1.8, 1.8, 0, 10, 2);   // device-side pattern crossfade
    const q_comf_p = finiteFloat(params.q_comf_p ?? params.qComfP ?? 75, 75, 2, 199, 1);
    const q_max_p = finiteFloat(params.q_max_p ?? params.qMaxP ?? 150, 150, 4, 200, 1);
    const test_pps = finiteFloat(params.test_pps ?? params.testPps ?? 50, 50, 1, 150, 1);
    const test_pad = finiteInt(params.test_pad ?? params.testPad ?? 0, 0, 0, 7);
    // v3: Climax profile, Clarke carrier ellipticity/handedness, 3P center balance, per-pad areas/anchors, peel guard
    const cx_prof = climaxProfileToIndex(params.cx_prof ?? params.climaxProfile ?? 0);
    const rawEllip = params.ellip ?? params.carrierEllipticity;
    const ellip = (rawEllip === undefined || rawEllip === null || Number(rawEllip) < 0)
        ? -1
        : finiteFloat(rawEllip, -1, 0, 1, 2);
    const rawHand = params.hand ?? params.carrierHandedness;
    const hand = (rawHand === undefined || rawHand === null || Number(rawHand) < 0)
        ? -1
        : finiteInt(rawHand, -1, 0, 1);
    const c_bal = finiteFloat(params.c_bal ?? params.centerBalance ?? FOCSTIM_DEFAULT_CENTER_BALANCE, FOCSTIM_DEFAULT_CENTER_BALANCE, 0.001, 0.25, 3);
    const b_cap = finiteFloat(params.b_cap ?? params.scrotumBCap ?? FOCSTIM_DEFAULT_SCROTUM_B_CAP, FOCSTIM_DEFAULT_SCROTUM_B_CAP, 0.15, 1.0, 2);
    const tip_lock = (params.tip_lock === true || params.tipLockEn === true || Number(params.tip_lock ?? params.tipLockEn ?? 0) !== 0) ? 1 : 0;
    const peel_en = (params.peel_en === false || params.peelGuardEn === false || Number(params.peel_en ?? params.peelGuardEn ?? 0) === 0) ? 0 : 1;   // opt-in, default off
    const rawPadCm2 = params.pad_cm2 ?? params.padAreasCm2;
    const pad_cm2 = (Array.isArray(rawPadCm2) && rawPadCm2.length >= 3)
        ? [
            finiteFloat(rawPadCm2[0], 10.0, 0.25, 64, 1),
            finiteFloat(rawPadCm2[1], 18.0, 0.25, 64, 1),
            finiteFloat(rawPadCm2[2], 22.0, 0.25, 64, 1),
            finiteFloat(rawPadCm2[3] ?? 18.0, 18.0, 0.25, 64, 1)
        ]
        : null;
    const rawQDetP = params.q_det_p ?? params.qDetPad;
    const rawQMaxP3 = params.q_max_p3 ?? params.qMaxPad;
    const q_det_p = (Array.isArray(rawQDetP) && rawQDetP.length >= 3 && rawQDetP.some(v => Number(v) > 0))
        ? [finiteFloat(rawQDetP[0], 0, 0, 50, 2), finiteFloat(rawQDetP[1], 0, 0, 50, 2), finiteFloat(rawQDetP[2], 0, 0, 50, 2)]
        : null;
    const q_max_p3 = (Array.isArray(rawQMaxP3) && rawQMaxP3.length >= 3 && rawQMaxP3.some(v => Number(v) > 0))
        ? [finiteFloat(rawQMaxP3[0], 0, 0, 50, 2), finiteFloat(rawQMaxP3[1], 0, 0, 50, 2), finiteFloat(rawQMaxP3[2], 0, 0, 50, 2)]
        : null;
    const rawTauP = params.tau_p ?? params.tauPad;
    const cleanTauPadVal = (v) => {
        const n = Number(v);
        return (Number.isFinite(n) && n >= 50) ? Math.round(Math.max(50, Math.min(600, n))) : 0;
    };
    const tau_p = (Array.isArray(rawTauP) && rawTauP.length >= 3 && rawTauP.some(v => Number(v) >= 50))
        ? [cleanTauPadVal(rawTauP[0]), cleanTauPadVal(rawTauP[1]), cleanTauPadVal(rawTauP[2])]
        : null;
    // Isochronic phase reference (0 Hz = none) and Rule 7 rest timing
    const iso_hz = finiteFloat(params.iso_hz ?? params.isoHz ?? 0, 0, 0, 40, 2);
    const iso_ph = finiteFloat(params.iso_ph ?? params.isoPh ?? 0, 0, 0, 1, 3);
    const rest_s = finiteFloat(params.rest_s ?? params.restS ?? 30, 30, 0, 90, 0);
    const rest_every_s = finiteFloat(params.rest_every_s ?? params.restEveryS ?? 150, 150, 60, 600, 0);
    // Effects-engine event counters (edge-triggered on the device): heartbeat / pendulum beat, subliminal flash
    const beat_seq = finiteInt(params.beat_seq ?? params.beatSeq ?? 0, 0, 0, 65535);
    const flash_seq = finiteInt(params.flash_seq ?? params.flashSeq ?? 0, 0, 0, 65535);
    const ev = finiteInt(params.ev ?? params.evPack ?? 0, 0, 0, 17575);   // event accent strengths (0 = all off)
    // Integration gates (1 = on): respiratory coupling, peak crest / Mode-2 flare, stochastic drift & interval jitter
    const flag01 = (v) => ((v === false || Number(v) === 0) ? 0 : 1);
    const breath_en = flag01(params.breath_en ?? params.breathEn ?? 1);
    const crest_en = flag01(params.crest_en ?? params.crestEn ?? 1);
    const jitter_en = flag01(params.jitter_en ?? params.jitterEn ?? 1);

    let flags = finiteInt(params.flags ?? 0, 0, 0, 0xFFFF) >>> 0;
    if (armed) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_ARMED;
    } else {
        flags &= ~FOCSTIM_EVENT_FLAGS.FLAG_ARMED;
    }
    if (params.inDrop || params.fractionationDrop) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_FRACTIONATION_DROP;
    }
    if (params.stutterTick) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_STUTTER_TICK;
    }
    if (climax === 2 || params.climaxSurge) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_CLIMAX_SURGE;
    }
    if (params.fastSlewRecover) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_FAST_SLEW_RECOVER;
    }
    if (params.disarmClean) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_DISARM_CLEAN;
    }
    if (params.audioTransientAccent) {
        flags |= FOCSTIM_EVENT_FLAGS.FLAG_AUDIO_TRANSIENT_ACCENT;
    }

    const stut_seq = (finiteInt(params.stut_seq ?? params.stutterSeq ?? 0, 0, 0, 0x7FFFFFFF) >>> 0) & 0xFFFF;
    const drop_seq = (finiteInt(params.drop_seq ?? params.dropSeq ?? 0, 0, 0, 0x7FFFFFFF) >>> 0) & 0xFFFF;

    return {
        type: 'macro',
        armed,
        mode,
        topo,
        stm_mode,
        spatial,
        climax,
        climax_prog,
        power: armed ? power : 0.0,
        ceil,
        slew,
        breath,
        dadt,
        pan,
        boost,
        baro_deg,
        floor_pct,
        audio_rms,
        audio_depth,
        iso_mod,
        iso_depth,
        bp_s,
        pan_x,
        pan_y,
        relief_n,
        afterglow_m,
        anti_hab,
        landing_pct,
        texture,
        character,
        pulse_floor,
        engine,
        tau_us,
        q_det,
        q_comf,
        q_max,
        elec_cm2,
        elec_cm,
        move_cms,
        shannon_k,
        adapt_comp,
        m8v,
        cx_seq,
        test_hz,
        test_ma,
        xf_s,
        q_comf_p,
        q_max_p,
        test_pps,
        ...(test_pad > 0 ? { test_pad } : {}),
        iso_hz,
        iso_ph,
        rest_s,
        rest_every_s,
        beat_seq,
        flash_seq,
        ev,
        breath_en,
        crest_en,
        jitter_en,
        cx_prof,
        ...(ellip >= 0 ? { ellip } : {}),
        ...(hand >= 0 ? { hand } : {}),
        c_bal,
        b_cap,
        ...(tip_lock ? { tip_lock } : {}),
        peel_en,
        ...(pad_cm2 ? { pad_cm2 } : {}),
        ...(q_det_p ? { q_det_p } : {}),
        ...(q_max_p3 ? { q_max_p3 } : {}),
        ...(tau_p ? { tau_p } : {}),
        flags,
        stut_seq,
        drop_seq
    };
}

/**
 * Core real-time & safety-critical keys always included on every 40 Hz macro tick.
 * Secondary configuration / calibration keys are sent on change (and periodically refreshed in small slices)
 * so every live wire frame stays well under both the 1000 B v4 limit and legacy 512 B buffers.
 */
export const FOCSTIM_CORE_MACRO_KEYS = Object.freeze([
    'type', 'armed', 'mode', 'topo', 'stm_mode', 'spatial', 'climax',
    'power', 'ceil', 'slew', 'breath', 'dadt', 'pan', 'pan_x', 'pan_y',
    'flags', 'stut_seq', 'drop_seq'
]);

const FOCSTIM_CORE_MACRO_KEY_SET = new Set(FOCSTIM_CORE_MACRO_KEYS);

const FOCSTIM_DELTA_DEFAULT_VALUES = Object.freeze({
    ellip: -1,
    hand: -1,
    tip_lock: 0,
    test_pad: 0,
    q_det_p: [0, 0, 0],
    q_max_p3: [0, 0, 0],
    tau_p: [0, 0, 0]
});

function macroFieldEquals(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }
    return false;
}

function cloneMacroFieldValue(v) {
    return Array.isArray(v) ? [...v] : v;
}

/**
 * Encodes a single-line `{"type":"macro",...}\n` command guaranteed to be <= FOCSTIM_MAX_JSON_LINE_BYTES and NaN-free.
 *
 * When `options.deltaState` (`{ synced, maxBytes?, refreshKeys? }`) is provided, always includes the core
 * real-time/safety keys plus only changed (or explicitly refreshed) secondary config keys, chunked to stay
 * within `maxBytes` (default 480 B) so live 40 Hz streaming never overflows firmware line buffers.
 */
export function encodeMacroJsonLine(params = {}, options = {}) {
    const clean = sanitizeFocStimMacroState(params);
    const sessionKey = options.sessionKey ?? params.sessionKey ?? null;
    const seq = options.seq ?? params.seq ?? null;
    const macOverhead = (sessionKey || options.reserveMacBytes) ? 44 : 2; // ,"seq":123456,"mac":"0123456789abcdef" + \n

    let payloadObj = clean;

    if (options && options.deltaState && typeof options.deltaState === 'object') {
        const deltaState = options.deltaState;
        const synced = (deltaState.synced && typeof deltaState.synced === 'object') ? deltaState.synced : {};
        const maxLineBytes = Math.max(320, Math.min(FOCSTIM_MAX_JSON_LINE_BYTES, Number(deltaState.maxBytes) || 480));
        const budget = maxLineBytes - macOverhead;

        // Build full logical state including explicit reset sentinels for conditionally-omitted keys
        const fullState = { ...clean };
        for (const [k, defVal] of Object.entries(FOCSTIM_DELTA_DEFAULT_VALUES)) {
            if (fullState[k] === undefined) {
                fullState[k] = cloneMacroFieldValue(defVal);
            }
        }

        const out = {};
        const emittedSecondary = [];
        for (const k of FOCSTIM_CORE_MACRO_KEYS) {
            if (fullState[k] !== undefined) out[k] = fullState[k];
        }

        // Always include live fast-changing aux keys when their feature is active (and on transition back to 0)
        const alwaysWhenActive = [];
        if (fullState.climax > 0 || !macroFieldEquals(fullState.climax_prog, synced.climax_prog)) {
            alwaysWhenActive.push('climax_prog');
        }
        if (fullState.audio_depth > 0 || !macroFieldEquals(fullState.audio_rms, synced.audio_rms)) {
            alwaysWhenActive.push('audio_rms');
        }
        if (fullState.iso_depth > 0 || !macroFieldEquals(fullState.iso_mod, synced.iso_mod)) {
            alwaysWhenActive.push('iso_mod');
        }
        if (fullState.iso_hz > 0 || !macroFieldEquals(fullState.iso_hz, synced.iso_hz) || !macroFieldEquals(fullState.iso_ph, synced.iso_ph)) {
            alwaysWhenActive.push('iso_hz', 'iso_ph');
        }
        if (fullState.test_hz > 0 || fullState.test_ma > 0 ||
            !macroFieldEquals(fullState.test_hz, synced.test_hz) ||
            !macroFieldEquals(fullState.test_ma, synced.test_ma) ||
            !macroFieldEquals(fullState.test_pad, synced.test_pad)) {
            alwaysWhenActive.push('test_hz', 'test_ma', 'test_pps', 'test_pad');
        }

        const dirtyKeys = [];
        const seen = new Set(FOCSTIM_CORE_MACRO_KEYS);
        for (const k of alwaysWhenActive) {
            if (!seen.has(k) && fullState[k] !== undefined) {
                seen.add(k);
                dirtyKeys.push(k);
            }
        }
        for (const k of Object.keys(fullState)) {
            if (seen.has(k)) continue;
            // Skip sending reset sentinel if it has never been synced and equals the firmware default
            if (synced[k] === undefined && FOCSTIM_DELTA_DEFAULT_VALUES[k] !== undefined &&
                macroFieldEquals(fullState[k], FOCSTIM_DELTA_DEFAULT_VALUES[k])) {
                emittedSecondary.push(k);
                continue;
            }
            if (!macroFieldEquals(fullState[k], synced[k])) {
                seen.add(k);
                dirtyKeys.push(k);
            }
        }
        if (Array.isArray(deltaState.refreshKeys)) {
            for (const k of deltaState.refreshKeys) {
                if (seen.has(k) || fullState[k] === undefined) continue;
                if (FOCSTIM_DELTA_DEFAULT_VALUES[k] !== undefined &&
                    macroFieldEquals(fullState[k], FOCSTIM_DELTA_DEFAULT_VALUES[k]) &&
                    macroFieldEquals(synced[k], FOCSTIM_DELTA_DEFAULT_VALUES[k])) {
                    continue;
                }
                seen.add(k);
                dirtyKeys.push(k);
            }
        }

        let currentLen = JSON.stringify(out).length;
        for (const k of dirtyKeys) {
            const val = fullState[k];
            const fieldStr = `,"${k}":${JSON.stringify(val)}`;
            if (currentLen + fieldStr.length <= budget) {
                out[k] = val;
                currentLen += fieldStr.length;
                emittedSecondary.push(k);
            }
        }

        deltaState.lastEmittedValues = {};
        for (const k of emittedSecondary) {
            deltaState.lastEmittedValues[k] = cloneMacroFieldValue(fullState[k]);
        }
        payloadObj = out;
    } else {
        // Standalone full-frame encoding: ensure even worst-case v3.3 + calibration + negative decimals + TCP MAC
        // never exceeds FOCSTIM_MAX_JSON_LINE_BYTES (1000 B).
        const maxCleanBytes = FOCSTIM_MAX_JSON_LINE_BYTES - macOverhead;
        let testLen = JSON.stringify(payloadObj).length;
        if (testLen > maxCleanBytes) {
            const trimmed = { ...payloadObj };
            // 1) Round 3-decimal continuous waveforms to 2 decimals first (saves up to ~20 B with negligible impact)
            const round2Keys = ['breath', 'dadt', 'pan', 'pan_x', 'pan_y', 'climax_prog', 'audio_rms', 'audio_depth', 'iso_mod', 'iso_depth', 'iso_ph', 'q_det', 'q_comf', 'q_max'];
            for (const rk of round2Keys) {
                if (typeof trimmed[rk] === 'number') {
                    trimmed[rk] = Number(trimmed[rk].toFixed(2));
                }
            }
            testLen = JSON.stringify(trimmed).length;
            // 2) If still over budget, drop inactive zero/default optional keys (firmware keeps 0 defaults)
            if (testLen > maxCleanBytes) {
                const removableZeroKeys = [
                    'test_hz', 'test_ma', 'iso_hz', 'iso_ph', 'audio_rms', 'audio_depth',
                    'iso_mod', 'iso_depth', 'baro_deg', 'bp_s', 'beat_seq', 'flash_seq',
                    'ev', 'cx_seq', 'm8v', 'adapt_comp', 'texture', 'character', 'pulse_floor',
                    'q_det', 'q_comf', 'q_max', 'climax_prog', 'stut_seq', 'drop_seq', 'peel_en'
                ];
                for (const zk of removableZeroKeys) {
                    if (testLen <= maxCleanBytes) break;
                    if (trimmed[zk] === 0) {
                        delete trimmed[zk];
                        testLen = JSON.stringify(trimmed).length;
                    }
                }
                if (testLen > maxCleanBytes && trimmed.test_hz === undefined && trimmed.test_ma === undefined && trimmed.test_pps === 50) {
                    delete trimmed.test_pps;
                    testLen = JSON.stringify(trimmed).length;
                }
                if (testLen > maxCleanBytes && trimmed.q_comf_p === 75 && trimmed.q_max_p === 150) {
                    delete trimmed.q_comf_p;
                    delete trimmed.q_max_p;
                    testLen = JSON.stringify(trimmed).length;
                }
            }
            payloadObj = trimmed;
        }
    }

    const finalObj = sessionKey ? attachFocStimSessionMac(payloadObj, sessionKey, seq) : payloadObj;
    const json = JSON.stringify(finalObj);
    if (json.length > FOCSTIM_MAX_JSON_LINE_BYTES) {
        throw new Error(`FOC-Stim macro frame exceeds ${FOCSTIM_MAX_JSON_LINE_BYTES}B limit (${json.length}B)`);
    }
    return `${json}\n`;
}

/**
 * Sanitizes a single voice array `[amp, fc, fp, width, wA, wB, wC, wD(, rise_cycles)]`.
 */
export function sanitizeSingleVoiceTuple(v, defaults = [0.33, 550, 33.0, 6.0, 1.0, 1.0, 0.0, 0.0], allowLowRise = false) {
    const src = Array.isArray(v) ? v : (v && typeof v === 'object'
        ? [v.amp, v.fc, v.fp, v.width, v.wA, v.wB, v.wC, v.wD, v.rise]
        : defaults);
    const width = finiteFloat(src[3], defaults[3], 3.0, 20.0, 2);
    const out = [
        finiteFloat(src[0], defaults[0], 0.0, 1.0, 3),      // amp (0..1)
        finiteFloat(src[1], defaults[1], 300.0, 2200.0, 1), // carrier_hz (300..2200 Hz, v3 extended ceiling)
        finiteFloat(src[2], defaults[2], 1.0, 150.0, 1),    // pulse_hz (1..150 Hz, matches STM32/ESP32-S3)
        width,                                              // width_cycles (3..20, matches STM32/ESP32-S3)
        finiteFloat(src[4], defaults[4], 0.0, 1.0, 2),      // wA (0..1)
        finiteFloat(src[5], defaults[5], 0.0, 1.0, 2),      // wB (0..1)
        finiteFloat(src[6], defaults[6], 0.0, 1.0, 2),      // wC (0..1)
        finiteFloat(src[7], defaults[7], 0.0, 1.0, 2)       // wD (0..1)
    ];
    if (src.length >= 9 && Number.isFinite(Number(src[8])) && Number(src[8]) > 0) {
        const minR = allowLowRise ? 1.25 : 2.0;
        const maxR = Math.max(minR, Math.min(10.0, width * 0.5));
        out.push(finiteFloat(src[8], width * 0.45, minR, maxR, 2));
    }
    return out;
}

function sanitizeVoiceShapeTuple(s) {
    if (!Array.isArray(s) && (!s || typeof s !== 'object')) return null;
    const src = Array.isArray(s) ? s : [s.mult, s.contour, s.jitter, s.fill, s.gapMs ?? s.gap_ms, s.cit];
    const mult = finiteInt(src[0] ?? 1, 1, 1, 4);
    const contour = finiteInt(src[1] ?? 0, 0, 0, 3);
    const jitter = finiteFloat(src[2] ?? 0, 0, 0, 0.35, 2);
    const fill = finiteInt(src[3] ?? 0, 0, 0, 4);
    const gapMs = finiteFloat(src[4] ?? 4.0, 4.0, 2.5, 6.0, 1);
    const cit = (src[5] === true || Number(src[5]) > 0.5) ? 1 : 0;
    if (mult === 1 && contour === 0 && jitter === 0 && fill === 0 && gapMs === 4.0 && cit === 0) {
        return null;
    }
    return [mult, contour, jitter, fill, gapMs, cit];
}

/**
 * Sanitizes and normalizes a Direct 3-Voice override frame (`SYNTH_SOURCE_PAIRED_DIRECT_VOICES = 1`).
 * Engine 1 enforces v0.amp + v1.amp + v2.amp <= 1.0; Engine 2 allows independent 0..1 per-voice shares
 * with ESP32 constant-Q0 conversion, Scrotum B-Guard, and RMS-equivalence Glans normalization.
 */
export function sanitizeFocStimVoicesState(params = {}) {
    const ceil = finiteFloat(params.ceil ?? params.hardCeiling ?? 75.0, 75.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const rawPower = finiteFloat(params.power ?? params.targetPower ?? 0.0, 0.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const power = Number(Math.min(ceil, rawPower).toFixed(1));
    const armed = params.armed ? 1 : 0;
    const topo = finiteInt(params.topo ?? params.topology ?? 1, 1, 1, 4);
    const stm_mode = 6; // Firmware supports Summed (6) only; interleaved (5) removed. Sent for compatibility.
    const slew = finiteFloat(params.slew ?? params.maxSlewPerSec ?? 4.0, 4.0, 0.5, 35.0, 1);
    const steer = finiteFloat(params.steer ?? params.harmonicSteerRatio ?? 0.0, 0.0, -0.50, 0.50, 3);
    const isEngine2 = Number(params.engine) === 2;
    const isDirectEngine2 = isEngine2 && (
        Boolean(params.directEngine2) ||
        params.s0 !== undefined ||
        params.s1 !== undefined ||
        params.s2 !== undefined ||
        params.xf_seq !== undefined ||
        params.xfSeq !== undefined ||
        params.b_cap !== undefined ||
        params.scrotumBCap !== undefined
    );

    const v0 = sanitizeSingleVoiceTuple(params.v0, [0.32, 360.0, 16.0, 6.5, 1.0, 1.0, 0.0, 0.0], isEngine2);
    const v1 = sanitizeSingleVoiceTuple(params.v1, [0.36, 620.0, 33.0, 6.0, 1.0, 1.0, 0.0, 0.0], isEngine2);
    const v2 = sanitizeSingleVoiceTuple(params.v2, [0.32, 1180.0, 68.0, 5.5, 1.0, 1.0, 0.0, 0.0], isEngine2);

    // Enforce sum of voice amplitudes <= 1.0 in Engine 1 / legacy preview mode
    if (!isDirectEngine2) {
        const ampSum = v0[0] + v1[0] + v2[0];
        if (ampSum > 1.0001) {
            const inv = 1.0 / ampSum;
            v0[0] = Number((v0[0] * inv).toFixed(3));
            v1[0] = Number((v1[0] * inv).toFixed(3));
            v2[0] = Number(Math.max(0, 1.0 - v0[0] - v1[0]).toFixed(3));
        }
    }

    // Zero unused electrodes according to topology (and isolate Pair 1 A-B vs Pair 2 C-D in 2x2 Dual Bipolar)
    if (topo === 1) {
        v0[6] = 0; v0[7] = 0;
        v1[6] = 0; v1[7] = 0;
        v2[6] = 0; v2[7] = 0;
    } else if (topo === 2) {
        v0[7] = 0;
        v1[7] = 0;
        v2[7] = 0;
    } else if (topo === 4) {
        for (const vt of [v0, v1, v2]) {
            const pair1 = vt[4] + vt[5];
            const pair2 = vt[6] + vt[7];
            if (pair1 > 0 && pair2 > 0) {
                if (pair1 >= pair2) {
                    vt[6] = 0; vt[7] = 0;
                } else {
                    vt[4] = 0; vt[5] = 0;
                }
            }
        }
    }

    const out = {
        type: 'voices',
        armed,
        topo,
        stm_mode,
        power: armed ? power : 0.0,
        ceil,
        slew,
        steer,
        v0,
        v1,
        v2
    };

    if (isEngine2) {
        out.engine = 2;
        if (params.ellip !== undefined && params.ellip !== null && Number(params.ellip) >= 0) {
            out.ellip = finiteFloat(params.ellip, 0.0, 0.0, 1.0, 2);
        }
        if (params.hand !== undefined && params.hand !== null && Number(params.hand) >= 0) {
            out.hand = finiteInt(params.hand, 0, 0, 1);
        }
        if (params.b_cap !== undefined || params.scrotumBCap !== undefined) {
            out.b_cap = finiteFloat(params.b_cap ?? params.scrotumBCap, FOCSTIM_DEFAULT_SCROTUM_B_CAP, 0.15, 1.0, 2);
        }
        if (params.xf_seq !== undefined || params.xfSeq !== undefined) {
            out.xf_seq = finiteInt(params.xf_seq ?? params.xfSeq, 0, 0, 65535);
        }
        if (params.xf_s !== undefined || params.xfadeS !== undefined) {
            out.xf_s = finiteFloat(params.xf_s ?? params.xfadeS, 1.5, 0.0, 10.0, 2);
        }
        if (params.tau_us !== undefined || params.tauUs !== undefined) {
            out.tau_us = finiteFloat(params.tau_us ?? params.tauUs, 355, 50, 600, 0);
        }
        if (params.shannon_k !== undefined || params.shannonK !== undefined) {
            out.shannon_k = finiteFloat(params.shannon_k ?? params.shannonK, FOCSTIM_DEFAULT_SHANNON_K, 0.94, 2.0, 2);
        }
        if (params.peel_en !== undefined || params.peelGuardEn !== undefined) {
            out.peel_en = (params.peel_en === true || params.peelGuardEn === true || Number(params.peel_en ?? params.peelGuardEn) > 0) ? 1 : 0;
        }
        if (params.anti_hab !== undefined || params.antiHab !== undefined) {
            out.anti_hab = (params.anti_hab === true || params.antiHab === true || Number(params.anti_hab ?? params.antiHab) > 0) ? 1 : 0;
        }
        if (params.rest_s !== undefined || params.restS !== undefined) {
            const rVal = Number(params.rest_s ?? params.restS);
            if (Number.isFinite(rVal)) out.rest_s = rVal < 1 ? 0 : finiteFloat(rVal, 30, 4, 90, 0);
        }
        if (params.rest_every_s !== undefined || params.restEveryS !== undefined) {
            out.rest_every_s = finiteFloat(params.rest_every_s ?? params.restEveryS, 150, 60, 600, 0);
        }
        const s0 = sanitizeVoiceShapeTuple(params.s0);
        const s1 = sanitizeVoiceShapeTuple(params.s1);
        const s2 = sanitizeVoiceShapeTuple(params.s2);
        if (s0) out.s0 = s0;
        if (s1) out.s1 = s1;
        if (s2) out.s2 = s2;
    }

    return out;
}

/**
 * Encodes a single-line `{"type":"voices",...}\n` command (< 380 B) for Direct 3-Voice synthesis or 1.8s crossfades.
 */
export function encodeVoicesJsonLine(params = {}, options = {}) {
    const clean = sanitizeFocStimVoicesState(params);
    const sessionKey = options.sessionKey ?? params.sessionKey ?? null;
    const seq = options.seq ?? params.seq ?? null;
    const finalObj = sessionKey ? attachFocStimSessionMac(clean, sessionKey, seq) : clean;
    const json = JSON.stringify(finalObj);
    if (json.length > FOCSTIM_MAX_JSON_LINE_BYTES) {
        throw new Error(`FOC-Stim voices frame exceeds ${FOCSTIM_MAX_JSON_LINE_BYTES}B limit (${json.length}B)`);
    }
    return `${json}\n`;
}

/**
 * Synthesizes the canonical 3-Voice triad (`v0` Sub/Hypogastric, `v1` Mid/Pudendal, `v2` High/Krause PSTH)
 * for any of the 12 receptor modes (0..11), matching the ESP32-S3 v2.7 MultiOscillatorSynthesizer profiles.
 * Used both for 1.8s pattern crossfades (`encodeVoicesJsonLine`) and for live 3-voice UI scope preview.
 */
/**
 * Computes the 3-Phase / 4-Phase 2-D spatial focus overlay weights [wA, wB, wC, wD] in [0.08..1.0]
 * matching applyPan2DOverlay() in esp32_s3_focstim_hybrid_firmware.cpp.
 */
export function computeFocStimPan2dElectrodeWeights(topo = 2, panX = 0.0, panY = 0.0, baseWeights = null) {
    const t = finiteInt(topo, 1, 1, 4);
    if (t === 1) return [1.0, 1.0, 0.0, 0.0];
    const is4p = t >= 3;
    const n = is4p ? 4 : 3;
    const kPos3 = [[0.0, 1.0], [-0.8660254, -0.5], [0.8660254, -0.5]];
    const kPos4 = [[-0.7071068, 0.7071068], [0.7071068, 0.7071068], [-0.7071068, -0.7071068], [0.7071068, -0.7071068]];
    const px = finiteFloat(panX, 0.0, -1.0, 1.0);
    const py = finiteFloat(panY, 0.0, -1.0, 1.0);
    let m = Math.hypot(px, py);
    let ux = 0.0, uy = 0.0;
    if (m > 1e-3) {
        ux = px / m;
        uy = py / m;
    }
    m = Math.min(1.0, m);
    const e = [
        baseWeights ? Number(baseWeights[0] ?? 1.0) : 1.0,
        baseWeights ? Number(baseWeights[1] ?? 1.0) : 1.0,
        n >= 3 ? (baseWeights ? Number(baseWeights[2] ?? 1.0) : 1.0) : 0.0,
        n >= 4 ? (baseWeights ? Number(baseWeights[3] ?? 1.0) : 1.0) : 0.0
    ];
    let maxE = 0.0;
    for (let c = 0; c < n; c++) {
        const pos = is4p ? kPos4[c] : kPos3[c];
        const rawFocus = Math.max(0.0, Math.min(1.0, 0.5 * (1.0 + ux * pos[0] + uy * pos[1])));
        const focus = rawFocus * rawFocus;
        e[c] *= (1.0 - m) + m * (0.08 + 0.92 * focus);
        if (e[c] > maxE) maxE = e[c];
    }
    for (let c = n; c < 4; c++) e[c] = 0.0;
    if (maxE > 1e-6) {
        for (let c = 0; c < n; c++) {
            e[c] = Number(Math.max(0.08, e[c] / maxE).toFixed(3));
        }
    }
    return e;
}

export function synthesizeFocStimVoiceTriadForMode(modeIdOrIndex, params = {}) {
    const modeIdx = modeIdToIndex(modeIdOrIndex);
    const topo = finiteInt(params.topo ?? params.topology ?? 1, 1, 1, 4);
    const breath = finiteFloat(params.breath ?? 0.0, 0.0, -1.0, 1.0);
    const dadt = finiteFloat(params.dadt ?? 0.0, 0.0, -1.0, 1.0);
    const pan = finiteFloat(params.pan ?? 0.0, 0.0, -1.0, 1.0);
    const engine = (Number(params.engine ?? 2) === 1 || Number(params.synthSource ?? 0) === 1) ? 1 : 2;
    const character = finiteFloat(params.character ?? 0.0, 0.0, 0.0, 1.0);
    const m8v = finiteInt(params.m8v ?? 0, 0, 0, 2);
    const uBreath = (breath + 1.0) * 0.5;
    const uExhale = 1.0 - uBreath;
    const uLead = Math.max(0.0, Math.min(1.0, uBreath + dadt * 0.18));

    if (engine === 2) {
        // Engine 2 (Research Spec v2): time-shared voices (V0 Dominant/Anchor, V1 Support/Gap-Fill, V2 Flare/Aux Fill).
        let v0E2 = [0.90, 800, 50.0, 5.0];
        let v1E2 = [0.0, 1200, 50.0, 3.0];
        let v2E2 = [0.0, 1200, 90.0, 3.0];
        let steerE2 = Number((0.12 * breath).toFixed(3));
        const inFlare = Boolean(params.inOffTransient || (dadt < -0.25 && uBreath > 0.65));

        switch (modeIdx) {
            case 0: { // 0: Krause Harmonic Tide (850 Hz anchor + 1500 Hz Velvet Swell shimmer)
                const rate = Number((45.0 + 30.0 * uLead).toFixed(1));
                const a1 = 0.40 + 0.18 * uBreath;
                v0E2 = [Number((0.85 + 0.15 * uBreath).toFixed(3)), 850, rate, 5.0];
                v1E2 = [Number(a1.toFixed(3)), 1500, rate, 3.5];
                v2E2 = [0.0, 1500, rate, 3.0];
                steerE2 = 0.15 * breath;
                break;
            }
            case 1: { // 1: Biomimetic Velocity Surge (continuous |dA/dt| 35->95/s + Glans A unloading flare)
                const velAbs = Math.min(1.0, Math.abs(dadt));
                const rate = Number((35.0 + 60.0 * velAbs).toFixed(1));
                if (inFlare) {
                    v0E2 = [0.0, 850, rate, 4.5];
                    v1E2 = [0.0, 850, rate, 4.5];
                    v2E2 = [1.0, 1500, Number((90.0 + 15.0 * velAbs).toFixed(1)), 3.0];
                } else {
                    v0E2 = [Number((0.78 + 0.22 * Math.max(velAbs, 0.7 * uBreath)).toFixed(3)), Math.round(850 + 250 * uBreath), rate, 4.5];
                    v1E2 = [0.55, 1100, rate, 4.0];
                    v2E2 = [0.0, 1500, 95.0, 3.0];
                }
                steerE2 = 0.18 * (inFlare ? 1.0 : 0.5 * breath);
                break;
            }
            case 2: { // 2: Meissner Velvet Flutter (1050 Hz Pearl multiplets + 1250 Hz support)
                const rate = Number((25.0 + 25.0 * uBreath).toFixed(1));
                v0E2 = [Number((0.80 + 0.20 * uBreath).toFixed(3)), 1050, rate, 4.0];
                v1E2 = [Number((0.50 + 0.20 * uBreath).toFixed(3)), 1250, Number((0.62 * rate).toFixed(1)), 4.0];
                v2E2 = character > 0.35 ? [0.60, 1050, rate, 4.0] : [0.0, 1250, rate, 4.0];
                break;
            }
            case 3: { // 3: Phantom Caress (Tactile Saltation C->CB->B->BA->A 1400-1700 Hz Velvet Swell)
                v0E2 = [Number((0.70 + 0.30 * uBreath).toFixed(3)), Math.round(1400 + 300 * uBreath), Number((42.0 + 18.0 * uBreath).toFixed(1)), 4.0];
                v1E2 = [0.0, 1500, 50.0, 3.5];
                v2E2 = [0.0, 1700, 50.0, 3.5];
                break;
            }
            case 4: { // 4: 3-Phase Deep Vortex (50-68/s Smooth, 120 deg rotating e=0.8-1.0)
                const rate = Number((50.0 + 18.0 * uBreath).toFixed(1));
                v0E2 = [Number((0.88 + 0.12 * uBreath).toFixed(3)), Math.round(1100 + 250 * uBreath), rate, 4.5];
                v1E2 = [Number((0.45 + 0.15 * uExhale).toFixed(3)), 1350, rate, 3.5];
                v2E2 = [0.0, 1350, rate, 3.5];
                break;
            }
            case 5: { // 5: Isochronic Packet Lock (crisp 2-3 burst Teardrop packets @ 6-27 Hz)
                const pktHz = Number(Math.max(6, Math.min(27, Number(params.iso_hz ?? params.isoHz) || 24)).toFixed(1));
                v0E2 = [0.95, Math.round(1150 + 200 * uBreath), pktHz, 3.5];
                v1E2 = [0.0, 1300, pktHz, 3.5];
                v2E2 = [0.0, 1300, pktHz, 3.5];
                break;
            }
            case 6: { // 6: Exhale Parasympathetic Velvet (1300-1700 Hz Velvet Swell bloom, B+C cradle)
                const rate = Number((40.0 + 22.0 * uExhale).toFixed(1));
                v0E2 = [Number((0.55 + 0.45 * uExhale).toFixed(3)), Math.round(1300 + 400 * uExhale), rate, 4.5];
                v1E2 = uExhale > 0.35 ? [0.55, 1450, rate, 4.0] : [0.0, 1450, rate, 4.0];
                v2E2 = [0.0, 1500, rate, 4.0];
                steerE2 = 0.20 * (-1.0 + 2.0 * uExhale);
                break;
            }
            case 7: { // 7: Fractal 1/f Ocean Drift (38-78/s 3-timescale 1/f waves)
                const carr = Math.round(1050 + 200 * Math.sin(uBreath * Math.PI));
                v0E2 = [0.88, carr, Number((38.0 + 40.0 * uBreath).toFixed(1)), 4.5];
                v1E2 = character > 0.3 ? [0.58, carr, 58.0, 4.5] : [0.0, carr, 58.0, 4.5];
                v2E2 = [0.0, 1200, 58.0, 4.0];
                break;
            }
            case 8: { // 8: Arousal Gatekeeper & Tease (20/s C+B gatekeeper + variable-ratio 70/s Glans A tease)
                v0E2 = [Number((0.84 + 0.08 * uBreath).toFixed(3)), 820, 20.0, 5.0];
                v1E2 = [0.0, 1500, 70.0, 4.0];
                v2E2 = [0.0, 1500, 70.0, 4.0];
                break;
            }
            case 9: { // 9: Root-Hold & Tip-Shimmer (20/s C+B anchor + 60-80/s 1600 Hz Glans A fills)
                v0E2 = [0.92, 780, 20.0, 5.0];
                v1E2 = [Number((0.82 + 0.16 * uBreath).toFixed(3)), 1600, uBreath > 0.55 ? 80.0 : 60.0, 3.5];
                v2E2 = [0.0, 1600, 60.0, 3.5];
                break;
            }
            case 10: { // 10: Sacral Reflex Driver (33-40/s S2-S4 optimum, Smooth or 5ms Doublet)
                const rate = Number((m8v === 2 ? 20.0 : (33.0 + 7.0 * uBreath)).toFixed(1));
                v0E2 = [1.0, Math.round(750 + 100 * uBreath), rate, 5.0];
                v1E2 = m8v === 0 ? [Number((0.55 + 0.20 * uBreath).toFixed(3)), 800, rate, 5.0] : [0.0, 800, rate, 5.0];
                v2E2 = [0.0, 1000, rate, 4.0];
                break;
            }
            case 11: { // 11: Catch-Like Bulbocavernosus Throb (10-18/s on C with 5ms CIT doublet)
                const rate = Number((10.0 + 8.0 * uBreath).toFixed(1));
                v0E2 = [1.0, Math.round(650 + 100 * uBreath), rate, rate < 14.0 ? 7.5 : 5.0];
                v1E2 = character > 0.25 ? [0.60, 700, rate, 5.0] : [0.0, 700, rate, 5.0];
                v2E2 = [0.0, 900, rate, 4.0];
                steerE2 = -0.21;
                break;
            }
            case 12: { // 12: Theta-Burst Spinal Wind-Up (4.5-6.2 Hz packets of 75-85/s blooming C->B->A)
                v0E2 = [0.95, Math.round(950 + 550 * uBreath), Number((75.0 + 10.0 * uBreath).toFixed(1)), 4.0];
                v1E2 = [0.0, 1400, 80.0, 3.5];
                v2E2 = [0.0, 1500, 80.0, 3.5];
                break;
            }
            case 13: { // 13: Pulsed Tri-Zone Wind-Up (33/s Perineum C + 1400-1700 Hz B->A Krause waves -> 99/s)
                const prog = finiteFloat(params.climaxProgress01 ?? 0.5, 0.5, 0.0, 1.0);
                v0E2 = [1.0, 750, 33.0, 5.0];
                v1E2 = [Number((0.60 + 0.40 * prog).toFixed(3)), Math.round(1400 + 300 * prog), 66.0, 3.0];
                v2E2 = [0.0, 1600, 33.0, 3.0];
                break;
            }
            case 14:
            default: { // 14: Systolic Expulsion Wave (1.0->1.7 Hz CIT C->B->A waves)
                const crest = uBreath;
                v0E2 = [Number((0.72 + 0.28 * crest).toFixed(3)), 750, 33.0, 5.0];
                v1E2 = [Number((0.65 + 0.35 * crest).toFixed(3)), 1600, 66.0, 3.0];
                v2E2 = [0.0, 1600, 33.0, 3.0];
                steerE2 = 0.25 * (-1.0 + 2.0 * crest);
                break;
            }
        }

        const panX = finiteFloat(params.pan_x ?? params.panX ?? 0.0, 0.0, -1.0, 1.0);
        const panY = finiteFloat(params.pan_y ?? params.panY ?? 0.0, 0.0, -1.0, 1.0);
        const baseW = [1.0, 1.0, topo >= 2 ? 1.0 : 0.0, topo >= 3 ? 1.0 : 0.0];
        const [wA, wB, wC, wD] = (topo === 2 || topo === 3)
            ? computeFocStimPan2dElectrodeWeights(topo, panX, panY, baseW)
            : baseW;
        return {
            type: 'voices',
            engine: 2,
            armed: params.armed ? 1 : 0,
            topo,
            stm_mode: 6,
            power: params.armed ? finiteFloat(params.power ?? 0.0, 0.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1) : 0.0,
            ceil: finiteFloat(params.ceil ?? 75.0, 75.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1),
            slew: finiteFloat(params.slew ?? 4.0, 4.0, 0.5, 35.0, 1),
            steer: Number(Math.max(-0.35, Math.min(0.35, steerE2)).toFixed(3)),
            v0: [...v0E2, wA, wB, wC, wD],
            v1: [...v1E2, wA, wB, wC, wD],
            v2: [...v2E2, wA, wB, wC, wD]
        };
    }

    // Base [amp, fc, fp, width] per mode (Engine 1 / Direct 3-Voice)
    let v0Base = [0.28, 380, 16.0 + 4.0 * uBreath, 6.5];
    let v1Base = [0.40, 650, 33.0 + 6.0 * uLead, 6.0];
    let v2Base = [0.32, 1150, 56.0 + 18.0 * uLead, 5.5];
    let steer = Number((0.18 * breath).toFixed(3));

    switch (modeIdx) {
        case 0: // krause_harmonic_tide
            v0Base = [0.24, 410, 18.0 + 5.0 * uBreath, 6.2];
            v1Base = [0.38, 680, 42.0 + 14.0 * uLead, 5.8];
            v2Base = [0.38, 1120, 54.0 + 22.0 * uLead, 5.2];
            steer = 0.16 * breath;
            break;
        case 1: // trkB_ret_biomimetic_psth
            v0Base = [0.20, 420, 22.0 + 8.0 * uBreath, 6.0];
            v1Base = [0.35, 720, 48.0 + 22.0 * uLead, 5.5];
            v2Base = [0.45, 1320, 82.0 + 68.0 * Math.pow(uLead, 0.75), 4.5];
            steer = 0.24 * (dadt >= 0 ? 1 : -1) * Math.abs(breath);
            break;
        case 2: // meissner_ra1_flutter
            v0Base = [0.22, 440, 24.0 + 8.0 * uBreath, 5.8];
            v1Base = [0.44, 710, 38.0 + 16.0 * uLead, 5.5];
            v2Base = [0.34, 1180, 52.0 + 18.0 * uLead, 5.0];
            steer = 0.22 * pan;
            break;
        case 3: // phantom_caress_saltation
            v0Base = [0.20, 750, 35.0, 5.5];
            v1Base = [0.45, 1150, 52.0, 5.0];
            v2Base = [0.35, 1550, 68.0, 4.5];
            steer = 0.18 * breath;
            break;
        case 4: // three_phase_deep_vortex
            v0Base = [0.30, 680, 50.0 + 12.0 * uBreath, 6.0];
            v1Base = [0.42, 1100, 56.0 + 12.0 * uBreath, 5.5];
            v2Base = [0.28, 1450, 62.0 + 6.0 * uBreath, 5.0];
            steer = 0.0;
            break;
        case 5: // dual_afferent_weave / isochronic_packet_lock
            v0Base = [0.24, 400, 20.0 + 6.0 * uBreath, 6.2];
            v1Base = [0.38, 670, 44.0 + 18.0 * uLead, 5.8];
            v2Base = [0.38, 1380, 88.0 + 24.0 * uLead, 4.8];
            steer = 0.20 * breath;
            break;
        case 6: { // exhale_parasympathetic_velvet (Item 20: gate V3 on active exhale & bound Stage 3 Afterglow)
            const isStage3Afterglow = climaxStageToIndex(params.climax ?? params.climaxStage ?? 0) === 3;
            const v1Freq = isStage3Afterglow ? (34.0 + 18.0 * uExhale) : (34.0 + 36.0 * uExhale);
            const v2Amp = (!isStage3Afterglow && uExhale > 0.55 && dadt <= 0.0)
                ? Number((0.15 * ((uExhale - 0.55) / 0.45)).toFixed(3))
                : 0.0;
            v0Base = [Number((0.25 + 0.10 * uExhale).toFixed(3)), 360, 12.0, 6.5];
            v1Base = [Number((0.22 + 0.28 * uExhale).toFixed(3)), 640, v1Freq, 6.5];
            v2Base = [v2Amp, 920, 52.0, 5.5];
            steer = (-0.55 + 1.10 * uExhale) * 0.35;
            break;
        }
        case 7: // stochastic_anti_habituation / fractal_ocean_drift
            v0Base = [0.30, 395, 19.0 + 7.0 * uBreath, 6.2];
            v1Base = [0.36, 665, 36.0 + 14.0 * uLead, 5.8];
            v2Base = [0.34, 1140, 58.0 + 22.0 * uLead, 5.2];
            steer = 0.18 * pan;
            break;
        case 8: // arousal_gatekeeper_tease
            v0Base = [0.70, 760, 20.0, 6.0];
            v1Base = [0.30, 1450, 70.0, 4.5];
            v2Base = [0.0, 1450, 70.0, 4.5];
            steer = 0.18 * breath;
            break;
        case 9: // root_hold_tip_shimmer
            v0Base = [0.55, 740, 20.0, 6.0];
            v1Base = [0.45, 1600, 70.0, 4.5];
            v2Base = [0.0, 1600, 70.0, 4.5];
            steer = 0.15 * breath;
            break;
        case 10: // sacral_reflex_driver
            v0Base = [0.28, 380, 25.0, 6.4];
            v1Base = [0.44, 620, 33.0, 6.0];
            v2Base = [0.28, 940, 40.0, 5.8];
            steer = 0.16 * breath;
            break;
        case 11: { // hypogastric_sympathetic_throb / bulbocavernosus_throb (Item 20: strictly <= 25 Hz, V3 disabled)
            const env = 0.82 + 0.18 * uBreath;
            v0Base = [Number((0.65 * env).toFixed(3)), 310, 10.0 + 6.0 * uBreath, 7.0];
            v1Base = [Number((0.35 * env).toFixed(3)), 460, 18.0 + 6.0 * uBreath, 6.5];
            v2Base = [0.0, 780, 20.0, 6.0];
            steer = -0.80 * 0.35;
            break;
        }
        case 12: // theta_burst_spinal_windup
            v0Base = [0.40, 750, 33.0, 5.5];
            v1Base = [0.35, 1200, 78.0, 4.5];
            v2Base = [0.25, 1550, 82.0, 4.0];
            steer = 0.22 * breath;
            break;
        case 13: // l3_lst_tri_band_climax_drive / pulsed_tri_zone_windup
            v0Base = [0.31, 360, 18.0, 6.6];
            v1Base = [0.36, 620, 33.0, 6.0];
            v2Base = [0.33, 1180, 68.0, 5.4];
            steer = 0.25 * breath;
            break;
        case 14: // pudendal_krause_climax_burst / systolic_expulsion_wave
        default:
            v0Base = [0.28, 375, 29.0 + 4.0 * uBreath, 6.4];
            v1Base = [0.37, 635, 33.0 + 6.0 * uBreath, 6.0];
            v2Base = [0.35, 1220, 60.0 + 16.0 * uLead, 5.2];
            steer = 0.28 * breath;
            break;
    }

    // Compute electrode weights [wA, wB, wC, wD] per topology & pan
    const pRight = Math.max(0.25, Math.min(1.0, 1.0 + pan * 0.45));
    const pLeft = Math.max(0.25, Math.min(1.0, 1.0 - pan * 0.45));
    let w0 = [1.0, 1.0, 0.0, 0.0];
    let w1 = [1.0, 1.0, 0.0, 0.0];
    let w2 = [1.0, 1.0, 0.0, 0.0];

    if (topo === 2) {
        w0 = [1.0, 0.85, 0.65, 0.0];
        w1 = [0.85, 1.0, 0.85, 0.0];
        w2 = [0.95, 0.90, 0.70, 0.0];
    } else if (topo === 3) {
        w0 = [0.65 * pLeft, 0.65 * pRight, 1.0, 0.95];
        w1 = [0.85 * pLeft, 0.85 * pRight, 0.85, 0.80];
        w2 = [1.0 * pLeft, 1.0 * pRight, 0.60, 0.55];
    } else if (topo === 4) {
        // Item 21: 2x2 Dual Bipolar strict per-voice pair isolation — Pair 2 (C<->D Posterior) on V0, Pair 1 (A<->B Anterior) on V2, breath-steered on V1
        const v1Anterior = (uBreath >= 0.50);
        w0 = [0.0, 0.0, 1.0, 1.0];
        w1 = v1Anterior ? [1.0, 1.0, 0.0, 0.0] : [0.0, 0.0, 1.0, 1.0];
        w2 = [1.0, 1.0, 0.0, 0.0];
    }

    const panX1 = finiteFloat(params.pan_x ?? params.panX ?? 0.0, 0.0, -1.0, 1.0);
    const panY1 = finiteFloat(params.pan_y ?? params.panY ?? 0.0, 0.0, -1.0, 1.0);
    if ((topo === 2 || topo === 3) && Math.hypot(panX1, panY1) > 1e-3) {
        w0 = computeFocStimPan2dElectrodeWeights(topo, panX1, panY1, w0);
        w1 = computeFocStimPan2dElectrodeWeights(topo, panX1, panY1, w1);
        w2 = computeFocStimPan2dElectrodeWeights(topo, panX1, panY1, w2);
    }
    return sanitizeFocStimVoicesState({
        ...params,
        topo,
        steer,
        v0: [...v0Base, ...w0],
        v1: [...v1Base, ...w1],
        v2: [...v2Base, ...w2]
    });
}

/**
 * Smoothly interpolates two 3-Voice triads during a 1.8-second receptor mode crossfade (`alpha01` in [0..1]).
 */
export function crossfadeFocStimVoiceTriads(prevModeId, nextModeId, alpha01, params = {}) {
    const a = finiteFloat(alpha01, 1.0, 0.0, 1.0);
    const b = 1.0 - a;
    const prevState = synthesizeFocStimVoiceTriadForMode(prevModeId, params);
    const nextState = synthesizeFocStimVoiceTriadForMode(nextModeId, params);

    const blendTuple = (t0, t1) => t0.map((val, idx) => Number((val * b + t1[idx] * a).toFixed(idx === 1 ? 1 : 3)));

    return sanitizeFocStimVoicesState({
        ...params,
        steer: prevState.steer * b + nextState.steer * a,
        v0: blendTuple(prevState.v0, nextState.v0),
        v1: blendTuple(prevState.v1, nextState.v1),
        v2: blendTuple(prevState.v2, nextState.v2)
    });
}

/**
 * Encodes a 3-Band Iso-Sensation & Body-Current Calibration JSON command (`{"type":"cal",...}\n`).
 */
export function encodeCalJsonLine(params = {}, options = {}) {
    const cal15 = finiteFloat(params.cal15 ?? 32.0, 32.0, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const cal33 = finiteFloat(params.cal33 ?? 38.0, 38.0, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const cal60 = finiteFloat(params.cal60 ?? 44.0, 44.0, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const iso_en = (params.iso_en === undefined || params.iso_en) ? 1 : 0;
    const zero_amps = finiteFloat(params.zero_amps ?? FOCSTIM_DEFAULT_ZERO_BODY_AMPS, FOCSTIM_DEFAULT_ZERO_BODY_AMPS, 0.0, 0.025, 4);
    const max_amps = finiteFloat(params.max_amps ?? FOCSTIM_DEFAULT_MAX_BODY_AMPS, FOCSTIM_DEFAULT_MAX_BODY_AMPS, 0.010, FOCSTIM_HARD_MAX_BODY_AMPS, 4);
    const baseObj = {
        type: 'cal',
        cal15,
        cal33,
        cal60,
        iso_en,
        zero_amps,
        max_amps
    };
    const rawPadDb = params.pad_db ?? params.padDb;
    if (Array.isArray(rawPadDb) && rawPadDb.length === 4) {
        baseObj.pad_db = [
            finiteFloat(rawPadDb[0], 0.0, -6.0, 6.0, 1),
            finiteFloat(rawPadDb[1], 0.0, -6.0, 6.0, 1),
            finiteFloat(rawPadDb[2], 0.0, -6.0, 6.0, 1),
            finiteFloat(rawPadDb[3], 0.0, -6.0, 6.0, 1)
        ];
    }
    if (params.center_red !== undefined || params.centerRed !== undefined) {
        baseObj.center_red = finiteFloat(params.center_red ?? params.centerRed, 0.14, 0.001, 0.20, 3);
    }
    const sessionKey = options.sessionKey ?? params.sessionKey ?? null;
    const seq = options.seq ?? params.seq ?? null;
    const finalObj = sessionKey ? attachFocStimSessionMac(baseObj, sessionKey, seq) : baseObj;
    return `${JSON.stringify(finalObj)}\n`;
}

/**
 * Encodes a Standalone Internal Mode request (`{"type":"standalone",...}\n`).
 * Note: Per v2.7 Issue #4, arming standalone requires a physical STM32 rotary button press within 10s
 * and is only permitted over local USB (denied over TCP).
 */
export function encodeStandaloneJsonLine(params = {}) {
    const enable = params.enable ? 1 : 0;
    const armed = (enable && params.armed) ? 1 : 0;
    const mode = modeIdToIndex(params.mode ?? params.receptorMode ?? 0);
    const topo = finiteInt(params.topo ?? params.topology ?? 1, 1, 1, 4);
    const spatial = spatialModeToIndex(params.spatial ?? params.spatialMode ?? 0);
    const ceil = finiteFloat(params.ceil ?? params.hardCeiling ?? 75.0, 75.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const rawPower = finiteFloat(params.power ?? params.targetPower ?? 0.0, 0.0, 0.0, FOCSTIM_HARD_CEILING_MAX, 1);
    const power = Number(Math.min(ceil, rawPower).toFixed(1));
    const period_s = finiteFloat(params.period_s ?? params.breathPeriodSec ?? 10.0, 10.0, 4.0, 30.0, 1);
    const inhale_ratio = finiteFloat(params.inhale_ratio ?? params.inhaleRatio ?? 0.40, 0.40, 0.20, 0.80, 2);

    const obj = {
        type: 'standalone',
        enable,
        armed,
        mode,
        topo,
        spatial,
        power: armed ? power : 0.0,
        ceil,
        period_s,
        inhale_ratio
    };
    if (params.engine !== undefined) obj.engine = (Number(params.engine) === 1) ? 1 : 2;
    if (params.relief_n !== undefined || params.reliefN !== undefined) obj.relief_n = finiteInt(params.relief_n ?? params.reliefN, 3, 0, 12);
    if (params.afterglow_m !== undefined || params.afterglowM !== undefined) obj.afterglow_m = finiteInt(params.afterglow_m ?? params.afterglowM, 6, 0, 20);
    if (params.anti_hab !== undefined || params.antiHab !== undefined) {
        const ah = params.anti_hab ?? params.antiHab;
        obj.anti_hab = (ah === false || Number(ah) === 0) ? 0 : 1;
    }
    if (params.landing_pct !== undefined || params.landingPct !== undefined) obj.landing_pct = finiteFloat(params.landing_pct ?? params.landingPct, 88.0, 50.0, 100.0, 1);
    if (params.texture !== undefined) obj.texture = finiteFloat(params.texture, 0.0, 0.0, 1.0, 2);
    if (params.character !== undefined) obj.character = finiteFloat(params.character, 0.0, 0.0, 1.0, 2);
    if (params.pulse_floor !== undefined || params.pulseFloor !== undefined) obj.pulse_floor = finiteFloat(params.pulse_floor ?? params.pulseFloor, 0.0, 0.0, 0.9, 2);
    if (params.tau_us !== undefined || params.tauUs !== undefined) obj.tau_us = finiteFloat(params.tau_us ?? params.tauUs, 355, 50, 600, 0);
    if (params.q_det !== undefined || params.qDet !== undefined) obj.q_det = finiteFloat(params.q_det ?? params.qDet, 0, 0, 50, 3);
    if (params.q_comf !== undefined || params.qComf !== undefined) obj.q_comf = finiteFloat(params.q_comf ?? params.qComf, 0, 0, 50, 3);
    if (params.q_max !== undefined || params.qMax !== undefined) obj.q_max = finiteFloat(params.q_max ?? params.qMax, 0, 0, 50, 3);
    if (params.q_comf_p !== undefined || params.qComfP !== undefined) obj.q_comf_p = finiteFloat(params.q_comf_p ?? params.qComfP, 75, 2, 199, 1);
    if (params.q_max_p !== undefined || params.qMaxP !== undefined) obj.q_max_p = finiteFloat(params.q_max_p ?? params.qMaxP, 150, 4, 200, 1);
    if (params.elec_cm2 !== undefined || params.elecCm2 !== undefined) obj.elec_cm2 = finiteFloat(params.elec_cm2 ?? params.elecCm2, 9, 0.25, 64, 2);
    if (params.elec_cm !== undefined || params.elecCm !== undefined) obj.elec_cm = finiteFloat(params.elec_cm ?? params.elecCm, 10, 2, 40, 1);
    if (params.move_cms !== undefined || params.moveCms !== undefined) obj.move_cms = finiteFloat(params.move_cms ?? params.moveCms, 3, 1, 10, 1);
    if (params.shannon_k !== undefined || params.shannonK !== undefined) obj.shannon_k = finiteFloat(params.shannon_k ?? params.shannonK, 1.7, 0.94, 2.0, 2);
    if (params.adapt_comp !== undefined || params.adaptComp !== undefined) obj.adapt_comp = (params.adapt_comp || params.adaptComp) ? 1 : 0;
    if (params.m8v !== undefined) obj.m8v = finiteInt(params.m8v, 0, 0, 2);
    if (params.breath_en !== undefined || params.breathEn !== undefined) {
        const bEn = params.breath_en ?? params.breathEn;
        obj.breath_en = (bEn === false || Number(bEn) === 0) ? 0 : 1;
    }
    if (params.crest_en !== undefined || params.crestEn !== undefined) {
        const cEn = params.crest_en ?? params.crestEn;
        obj.crest_en = (cEn === false || Number(cEn) === 0) ? 0 : 1;
    }
    if (params.jitter_en !== undefined || params.jitterEn !== undefined) {
        const jEn = params.jitter_en ?? params.jitterEn;
        obj.jitter_en = (jEn === false || Number(jEn) === 0) ? 0 : 1;
    }

    return `${JSON.stringify(obj)}\n`;
}

export function encodeHelloLine(useAscii = false, options = {}) {
    if (options && options.sessionKey) {
        return `${JSON.stringify(attachFocStimSessionMac({ type: 'hello' }, options.sessionKey, options.seq ?? null))}\n`;
    }
    return useAscii ? '$HYPNO,hello\n' : '{"type":"hello"}\n';
}

/**
 * Encodes the USB-only Wi-Fi station credentials command: `wifi "<ssid>" "<pass>"\n`.
 * Quotes and backslashes are escaped (\" and \\). SSID 1..32 bytes, password 0..64 bytes (UTF-8),
 * no control characters. Throws on invalid input.
 */
export function encodeFocStimWifiLine(ssid, password = '') {
    const s = String(ssid ?? '');
    const p = String(password ?? '');
    const byteLen = (str) => (typeof TextEncoder !== 'undefined')
        ? new TextEncoder().encode(str).length
        : unescape(encodeURIComponent(str)).length;
    if (!s.length) throw new Error('Wi-Fi SSID is required');
    if (byteLen(s) > 32) throw new Error('Wi-Fi SSID must be at most 32 bytes');
    if (byteLen(p) > 64) throw new Error('Wi-Fi password must be at most 64 bytes');
    if (/[\x00-\x1F\x7F]/.test(s) || /[\x00-\x1F\x7F]/.test(p)) {
        throw new Error('Wi-Fi SSID/password must not contain control characters or newlines');
    }
    const esc = (str) => str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `wifi "${esc(s)}" "${esc(p)}"\n`;
}

export function encodeDisarmLine(useJson = false, options = {}) {
    if (options && options.sessionKey) {
        return `${JSON.stringify(attachFocStimSessionMac({ type: 'disarm' }, options.sessionKey, options.seq ?? null))}\n`;
    }
    return useJson ? '{"type":"disarm"}\n' : 'disarm\n';
}

/**
 * Encodes ASCII management & USB security provisioning commands (`getchallenge`, `auth_hmac`, `showtoken`,
 * `settoken`, `tcparm`, `tcpbridge`, `steersign`, `setcal`, `lockknob`, `bridge`, `streamer`, `status`).
 */
export function encodeAsciiControlCommand(cmd, arg1 = null, arg2 = null, options = {}) {
    const cleanCmd = String(cmd || '').trim().toLowerCase();
    switch (cleanCmd) {
        case 'getchallenge':
            return 'getchallenge\n';
        case 'auth_hmac':
            return `auth_hmac ${String(arg1 || '').trim()}\n`;
        case 'showtoken':
            return 'showtoken\n';
        case 'settoken': {
            const check = validateFocStimToken(String(arg1 || ''));
            if (!check.valid) {
                throw new Error(check.reason);
            }
            return `settoken ${check.token}\n`;
        }
        case 'tcparm':
            return `tcparm ${arg1 ? 1 : 0}\n`;
        case 'tcpbridge':
            return `tcpbridge ${arg1 ? 1 : 0}\n`;
        case 'steersign':
            return `steersign ${(Number(arg1) < 0) ? -1 : 1}\n`;
        case 'setcal': {
            const z = finiteFloat(arg1, FOCSTIM_DEFAULT_ZERO_BODY_AMPS, 0.0, 0.025, 4);
            const m = finiteFloat(arg2, FOCSTIM_DEFAULT_MAX_BODY_AMPS, 0.010, FOCSTIM_HARD_MAX_BODY_AMPS, 4);
            return `setcal ${z} ${m}\n`;
        }
        case 'lockknob':
            return `lockknob ${arg1 ? 1 : 0}\n`;
        case 'setknob': {
            const f = Number(arg1);
            return `setknob ${Number.isFinite(f) ? Math.min(1, Math.max(0, f)).toFixed(4) : '0.0000'}\n`;
        }
        case 'bridge':
            return '$HYPNO,bridge\n';
        case 'streamer':
            return '$HYPNO,streamer\n';
        case 'stm32dfu':
        case 'bootloader':
            return options?.useJson ? '{"type":"stm32dfu"}\n' : 'stm32dfu\n';
        case 'stm32reset':
            return options?.useJson ? '{"type":"stm32reset"}\n' : 'stm32reset\n';
        case 'disarm':
            return 'disarm\n';
        case 'status':
        default:
            return 'status\n';
    }
}

/**
 * Returns a fresh default FOC-Stim v3.2 telemetry snapshot (100.0 Hz real-time tick).
 */
export function createDefaultFocStimTelemetry() {
    return {
        fw: FOCSTIM_FIRMWARE_VERSION,
        op_mode: 'STREAMER',
        synth_src: 0,
        armed: false,
        stm32_play: false,
        latch: false,
        tcp_auth: false,
        tok_prov: true,
        tcp_arm_en: false,
        tcp_bridge_en: false,
        sa_pend: false,
        sa_conf: false,
        stm32_dfu: false,
        mode: 0,
        topo: 1,
        topology: 1,
        stm_mode: 6,
        stm32_mode: 6,
        spatial: 0,
        climax: 0,
        tick_hz: 100.0,
        duty: 0.0,
        rate_deliv: 1.0,
        v_deliv: [1.0, 1.0, 1.0],
        master_mA: 0.0,
        ceil_mA: 75.0,
        cal_zero_mA: 2.0,
        cal_max_mA: 100.0,
        steer: 0.0,
        steer_sgn: 1,
        v0: { Hz: 16.0, amp: 0.0, fc: 380, iso: 1.0 },
        v1: { Hz: 33.0, amp: 0.0, fc: 650, iso: 1.0 },
        v2: { Hz: 68.0, amp: 0.0, fc: 1180, iso: 1.0 },
        rms_mA: [0.0, 0.0, 0.0, 0.0],
        skin_ohm: [0.0, 0.0, 0.0, 0.0],
        skin_react_ohm: [0.0, 0.0, 0.0, 0.0],
        coil_z: [[0.0, 0.0], [0.0, 0.0]],
        watts: 0.0,
        skin_W: 0.0,
        v_drive: 0.0,
        xfmr_util: 0.0,
        volt_util: 0.0,
        temp_C: 28.5,
        knob_pct: 50.0,
        knob_lock: false,
        btn: 0,
        btn_seq: 0,
        btn_ms: 0,
        bat_soc: 100.0,
        bat_V: 12.0,
        wall: true,
        nan_rej: 0,
        rpc_err: 0,
        crc_err: 0,
        // v3: 3P Clarke field ellipticity, handedness, curved-pad peel sting guard & hydrogel wetting compensation
        ellip: 0.0,
        hand_abc: false,
        peel: [0, 0, 0, 0],
        peel_g: [1.0, 1.0, 1.0, 1.0],
        wet_hz: 0,
        // Section 8.1 / 8.2: STM32 headroom & clamping audit counters + mo_dbg_0..7
        charge_lim: 0,
        carrier_adapt_lim: 0,
        rms_lim: 0,
        stm_dbg: [-1, -1, -1, -1, -1, -1, -1, -1],
        plan_scale_min: 1.0,
        rms_scale_min: 1.0,
        rx_gap_ms: 0,
        rx_gap_p99_ms: 0,
        breather: false,
        valley: false,
        lastUpdatedMs: 0
    };
}

/**
 * Normalizes a parsed telemetry JSON payload from either:
 *   - 10 Hz continuous `$HYPNO,telem,{...}` (`formatTelemetryJsonLine` in ESP32-S3 v3.2)
 *   - On-demand `status` reply `{"type":"telemetry",...}` (`formatTelemetryJsonReply` in ESP32-S3 v3.2)
 * into a unified telemetry snapshot.
 */
export function normalizeFocStimTelemetry(raw = {}, prev = null) {
    const base = prev ? { ...prev } : createDefaultFocStimTelemetry();
    if (!raw || typeof raw !== 'object') return base;

    const parseVoiceEntry = (v, flatHz, flatAmp, flatFc, fallback) => {
        if (Array.isArray(v) && v.length >= 3) {
            // $HYPNO,telem array format: [amplitude_norm, carrier_freq_hz, pulse_freq_hz, iso_scale_applied]
            return {
                amp: finiteFloat(v[0], fallback.amp, 0, 1, 3),
                fc: finiteInt(v[1], fallback.fc, 200, 2200),
                Hz: finiteFloat(v[2], fallback.Hz, 0, 250, 1),
                iso: finiteFloat(v[3] ?? fallback.iso, fallback.iso, 0.5, 1.5, 2)
            };
        }
        if (v && typeof v === 'object') {
            return {
                Hz: finiteFloat(v.Hz ?? v.fp ?? flatHz ?? fallback.Hz, fallback.Hz, 0, 250, 1),
                amp: finiteFloat(v.amp ?? flatAmp ?? fallback.amp, fallback.amp, 0, 1, 3),
                fc: finiteInt(v.fc ?? flatFc ?? fallback.fc, fallback.fc, 200, 2200),
                iso: finiteFloat(v.iso ?? fallback.iso, fallback.iso, 0.5, 1.5, 2)
            };
        }
        if (flatHz !== undefined || flatAmp !== undefined || flatFc !== undefined) {
            return {
                Hz: finiteFloat(flatHz ?? fallback.Hz, fallback.Hz, 0, 250, 1),
                amp: finiteFloat(flatAmp ?? fallback.amp, fallback.amp, 0, 1, 3),
                fc: finiteInt(flatFc ?? fallback.fc, fallback.fc, 200, 2200),
                iso: fallback.iso
            };
        }
        return fallback;
    };

    const parseArray4 = (arr, fallback) => {
        if (!Array.isArray(arr) || arr.length < 4) return fallback;
        return [
            finiteFloat(arr[0], fallback[0], -10000, 10000, 1),
            finiteFloat(arr[1], fallback[1], -10000, 10000, 1),
            finiteFloat(arr[2], fallback[2], -10000, 10000, 1),
            finiteFloat(arr[3], fallback[3], -10000, 10000, 1)
        ];
    };

    const parseArray3 = (arr, fallback) => {
        if (!Array.isArray(arr) || arr.length < 3) return fallback;
        return [
            finiteFloat(arr[0], fallback[0], 0, 2, 2),
            finiteFloat(arr[1], fallback[1], 0, 2, 2),
            finiteFloat(arr[2], fallback[2], 0, 2, 2)
        ];
    };

    // Parse skin_ohm and skin_react_ohm from either flat skin_ohm or 2D skin_z: [[r0,x0],[r1,x1],[r2,x2],[r3,x3]]
    let skinOhm = base.skin_ohm;
    let skinReactOhm = base.skin_react_ohm || [0.0, 0.0, 0.0, 0.0];
    if (Array.isArray(raw.skin_ohm) && raw.skin_ohm.length >= 4) {
        skinOhm = parseArray4(raw.skin_ohm, base.skin_ohm);
    } else if (Array.isArray(raw.skin_z) && raw.skin_z.length >= 4) {
        skinOhm = [
            finiteFloat(raw.skin_z[0]?.[0], base.skin_ohm[0], -10000, 10000, 1),
            finiteFloat(raw.skin_z[1]?.[0], base.skin_ohm[1], -10000, 10000, 1),
            finiteFloat(raw.skin_z[2]?.[0], base.skin_ohm[2], -10000, 10000, 1),
            finiteFloat(raw.skin_z[3]?.[0], base.skin_ohm[3], -10000, 10000, 1)
        ];
        skinReactOhm = [
            finiteFloat(raw.skin_z[0]?.[1], skinReactOhm[0], -10000, 10000, 1),
            finiteFloat(raw.skin_z[1]?.[1], skinReactOhm[1], -10000, 10000, 1),
            finiteFloat(raw.skin_z[2]?.[1], skinReactOhm[2], -10000, 10000, 1),
            finiteFloat(raw.skin_z[3]?.[1], skinReactOhm[3], -10000, 10000, 1)
        ];
    }

    const coilZ = (Array.isArray(raw.coil_z) && raw.coil_z.length >= 2)
        ? [
            [finiteFloat(raw.coil_z[0]?.[0], 0, -1000, 1000, 1), finiteFloat(raw.coil_z[0]?.[1], 0, -1000, 1000, 1)],
            [finiteFloat(raw.coil_z[1]?.[0], 0, -1000, 1000, 1), finiteFloat(raw.coil_z[1]?.[1], 0, -1000, 1000, 1)]
        ]
        : (base.coil_z || [[0.0, 0.0], [0.0, 0.0]]);

    const sysArr = Array.isArray(raw.sys) ? raw.sys : null;
    const knobArr = Array.isArray(raw.knob) ? raw.knob : null;
    const batArr = Array.isArray(raw.bat) ? raw.bat : null;

    const topoVal = finiteInt(raw.topo ?? raw.topology ?? base.topo, 1, 1, 4);
    const stmModeVal = finiteInt(raw.stm_mode ?? raw.stm32_mode ?? base.stm_mode, 6, 4, 6);

    return {
        ...base,
        fw: String(raw.fw || base.fw || FOCSTIM_FIRMWARE_VERSION),
        op_mode: String(raw.op_mode || base.op_mode || 'STREAMER'),
        synth_src: finiteInt(raw.synth_src ?? raw.src ?? base.synth_src, 0, 0, 2),
        armed: Boolean(raw.armed ?? base.armed),
        stm32_play: Boolean(raw.stm32_play ?? raw.playing ?? base.stm32_play),
        latch: Boolean(raw.latch ?? raw.wd_latch ?? base.latch),
        tcp_auth: Boolean(raw.tcp_auth ?? base.tcp_auth),
        tok_prov: Boolean(raw.tok_prov ?? base.tok_prov),
        tcp_arm_en: Boolean(raw.tcp_arm_en ?? base.tcp_arm_en),
        tcp_bridge_en: Boolean(raw.tcp_bridge_en ?? base.tcp_bridge_en),
        sa_pend: Boolean(raw.sa_pend ?? base.sa_pend),
        sa_conf: Boolean(raw.sa_conf ?? base.sa_conf),
        stm32_dfu: Boolean(raw.stm32_dfu ?? base.stm32_dfu),
        mode: finiteInt(raw.mode ?? base.mode, 0, 0, FOCSTIM_RECEPTOR_MODE_IDS.length - 1),
        topo: topoVal,
        topology: topoVal,
        stm_mode: stmModeVal,
        stm32_mode: stmModeVal,
        spatial: finiteInt(raw.spatial ?? base.spatial, 0, 0, FOCSTIM_SPATIAL_MODE_IDS.length - 1),
        climax: finiteInt(raw.climax ?? base.climax, 0, 0, 3),
        tick_hz: finiteFloat(raw.tick_hz ?? base.tick_hz, 100.0, 0, 250, 1),
        duty: finiteFloat(raw.duty ?? base.duty, 0.0, 0, 1.5, 2),
        rate_deliv: finiteFloat(raw.rate_deliv ?? raw.rate_ratio ?? base.rate_deliv, 1.0, 0, 1.5, 2),
        v_deliv: parseArray3(raw.v_deliv, base.v_deliv),
        master_mA: finiteFloat(raw.master_mA ?? raw.i_body_mA ?? base.master_mA, 0.0, 0, 200, 2),
        ceil_mA: finiteFloat(raw.ceil_mA ?? raw.i_ceil_mA ?? base.ceil_mA, 75.0, 0, 200, 1),
        cal_zero_mA: finiteFloat(raw.cal_zero_mA ?? base.cal_zero_mA, 2.0, 0, 25, 2),
        cal_max_mA: finiteFloat(raw.cal_max_mA ?? base.cal_max_mA, 100.0, 10, 200, 1),
        steer: finiteFloat(raw.steer ?? base.steer, 0.0, -0.5, 0.5, 2),
        steer_sgn: (Number(raw.steer_sgn ?? base.steer_sgn) < 0) ? -1 : 1,
        v0: parseVoiceEntry(raw.v0, raw.v0_Hz, raw.v0_a, raw.v0_fc, base.v0),
        v1: parseVoiceEntry(raw.v1, raw.v1_Hz, raw.v1_a, raw.v1_fc, base.v1),
        v2: parseVoiceEntry(raw.v2, raw.v2_Hz, raw.v2_a, raw.v2_fc, base.v2),
        rms_mA: parseArray4(raw.rms_mA, base.rms_mA),
        skin_ohm: skinOhm,
        skin_react_ohm: skinReactOhm,
        coil_z: coilZ,
        watts: finiteFloat(raw.watts ?? base.watts, 0.0, 0, 50, 2),
        skin_W: finiteFloat(raw.skin_W ?? base.skin_W, 0.0, 0, 50, 2),
        v_drive: finiteFloat(raw.v_drive ?? (sysArr ? sysArr[1] : undefined) ?? base.v_drive, 0.0, 0, 250, 1),
        xfmr_util: finiteFloat(raw.xfmr_util ?? (sysArr ? sysArr[2] : undefined) ?? base.xfmr_util, 0.0, 0, 2, 2),
        volt_util: finiteFloat(raw.volt_util ?? (sysArr ? sysArr[3] : undefined) ?? base.volt_util, 0.0, 0, 2, 2),
        temp_C: finiteFloat(raw.temp_C ?? (sysArr ? sysArr[0] : undefined) ?? base.temp_C, 28.5, -20, 150, 1),
        knob_pct: finiteFloat(
            raw.knob_pct ?? (knobArr && knobArr[0] !== undefined ? Number(knobArr[0]) * 100.0 : undefined) ?? base.knob_pct,
            50.0, 0, 100, 1
        ),
        knob_lock: Boolean(raw.knob_lock ?? (knobArr && knobArr[1] !== undefined ? knobArr[1] : undefined) ?? base.knob_lock),
        btn: finiteInt(raw.btn ?? base.btn ?? 0, 0, 0, 2),
        btn_seq: finiteInt(raw.btn_seq ?? base.btn_seq ?? 0, 0, 0, 0x7FFFFFFF),
        btn_ms: finiteInt(raw.btn_ms ?? base.btn_ms ?? 0, 0, 0, 600000),
        bat_soc: finiteFloat(raw.bat_soc ?? (batArr ? batArr[0] : undefined) ?? base.bat_soc, 100.0, 0, 100, 0),
        bat_V: finiteFloat(raw.bat_V ?? (batArr ? batArr[1] : undefined) ?? base.bat_V, 12.0, 0, 30, 2),
        wall: Boolean(raw.wall ?? (batArr && batArr[2] !== undefined ? batArr[2] : undefined) ?? base.wall),
        nan_rej: finiteInt(raw.nan_rej ?? base.nan_rej, 0, 0, 0x7FFFFFFF),
        rpc_err: finiteInt(raw.rpc_err ?? base.rpc_err, 0, 0, 0x7FFFFFFF),
        crc_err: finiteInt(raw.crc_err ?? base.crc_err, 0, 0, 0x7FFFFFFF),
        // engine-2 status array [engine, level uC, cap uC, breather, contraction step] (status reply only)
        engine: Array.isArray(raw.e2) ? finiteInt(raw.e2[0], 2, 1, 2) : base.engine,
        q_uc: Array.isArray(raw.e2) ? finiteFloat(raw.e2[1], 0, 0, 100, 2) : base.q_uc,
        qcap_uc: Array.isArray(raw.e2) ? finiteFloat(raw.e2[2], 0, 0, 100, 2) : base.qcap_uc,
        breather: Array.isArray(raw.e2) ? Boolean(Number(raw.e2[3])) : Boolean(base.breather),
        valley: (Array.isArray(raw.events) && raw.events.length >= 4) ? Boolean(Number(raw.events[3])) : Boolean(base.valley),
        contraction_k: Array.isArray(raw.e2) ? finiteInt(raw.e2[4], -1, -1, 20) : base.contraction_k,
        // v3: 3P field ellipticity, handedness, peel sting guard & hydrogel wetting compensation
        ellip: Array.isArray(raw.ellip) ? finiteFloat(raw.ellip[0], base.ellip ?? 0, 0, 1, 2) : finiteFloat(raw.ellip ?? base.ellip ?? 0, 0, 0, 1, 2),
        hand_abc: Array.isArray(raw.ellip) ? Boolean(Number(raw.ellip[1])) : Boolean(raw.hand_abc ?? base.hand_abc ?? false),
        peel: (Array.isArray(raw.peel) && raw.peel.length >= 4)
            ? [finiteInt(raw.peel[0], 0, 0, 2), finiteInt(raw.peel[1], 0, 0, 2), finiteInt(raw.peel[2], 0, 0, 2), finiteInt(raw.peel[3], 0, 0, 2)]
            : (base.peel || [0, 0, 0, 0]),
        peel_g: (Array.isArray(raw.peel_g) && raw.peel_g.length >= 4)
            ? [finiteFloat(raw.peel_g[0], 1, 0, 1, 2), finiteFloat(raw.peel_g[1], 1, 0, 1, 2), finiteFloat(raw.peel_g[2], 1, 0, 1, 2), finiteFloat(raw.peel_g[3], 1, 0, 1, 2)]
            : (base.peel_g || [1.0, 1.0, 1.0, 1.0]),
        wet_hz: finiteFloat(raw.wet_hz ?? base.wet_hz ?? 0, 0, 0, 200, 0),
        charge_lim: Array.isArray(raw.lim) ? finiteInt(raw.lim[0], base.charge_lim ?? 0, 0, 0x7FFFFFFF) : finiteInt(raw.charge_lim ?? base.charge_lim ?? 0, 0, 0, 0x7FFFFFFF),
        carrier_adapt_lim: Array.isArray(raw.lim) ? finiteInt(raw.lim[1], base.carrier_adapt_lim ?? 0, 0, 0x7FFFFFFF) : finiteInt(raw.carrier_adapt_lim ?? base.carrier_adapt_lim ?? 0, 0, 0, 0x7FFFFFFF),
        rms_lim: Array.isArray(raw.lim) ? finiteInt(raw.lim[2], base.rms_lim ?? 0, 0, 0x7FFFFFFF) : finiteInt(raw.rms_lim ?? base.rms_lim ?? 0, 0, 0, 0x7FFFFFFF),
        stm_dbg: (Array.isArray(raw.stm) && raw.stm.length >= 8)
            ? raw.stm.slice(0, 8).map((v, i) => finiteFloat(v, base.stm_dbg?.[i] ?? -1, -1, 100000, 3))
            : (Array.isArray(base.stm_dbg) ? [...base.stm_dbg] : [-1, -1, -1, -1, -1, -1, -1, -1]),
        plan_scale_min: (Array.isArray(raw.stm) && raw.stm.length >= 3 && Number(raw.stm[2]) >= 0)
            ? finiteFloat(raw.stm[2], 1.0, 0, 1.5, 3)
            : (base.plan_scale_min ?? 1.0),
        rms_scale_min: (Array.isArray(raw.stm) && raw.stm.length >= 4 && Number(raw.stm[3]) >= 0)
            ? finiteFloat(raw.stm[3], 1.0, 0, 1.5, 3)
            : (base.rms_scale_min ?? 1.0),
        lastUpdatedMs: Date.now()
    };
}

/**
 * Parses a single incoming line from the ESP32-S3 over USB Serial or Wi-Fi TCP.
 * Supports:
 *   - `$HYPNO,telem,{...}`
 *   - `$HYPNO,hello_ack,{...}`
 *   - `$HYPNO,boot,{...}`
 *   - `{"type":"telemetry"|"challenge"|"ack"|"token_info"|"error"|"hello_ack"|"cal_ack"|"standalone_ack",...}`
 */
export function parseFocStimLine(rawLine, prevTelemetry = null) {
    if (typeof rawLine !== 'string') return null;
    const line = rawLine.trim();
    if (!line) return null;

    let prefixKind = null;
    let jsonPart = line;

    if (line.startsWith('$HYPNO,')) {
        const secondComma = line.indexOf(',', 7);
        if (secondComma !== -1) {
            prefixKind = line.slice(7, secondComma).trim().toLowerCase();
            jsonPart = line.slice(secondComma + 1).trim();
        } else {
            prefixKind = line.slice(7).trim().toLowerCase();
            return { kind: prefixKind, raw: line };
        }
    }

    if (!jsonPart.startsWith('{')) {
        return { kind: prefixKind || 'text', text: line, raw: line };
    }

    try {
        const parsed = JSON.parse(jsonPart);
        const type = String(parsed.type || prefixKind || 'unknown').toLowerCase();
        if (type === 'telemetry' || prefixKind === 'telem') {
            const telemetry = normalizeFocStimTelemetry(parsed, prevTelemetry);
            return {
                kind: 'telemetry',
                type: 'telemetry',
                data: parsed,
                telemetry
            };
        }
        if (type === 'hello_ack' || prefixKind === 'hello_ack') {
            return {
                kind: 'hello_ack',
                type: 'hello_ack',
                data: parsed
            };
        }
        if (type === 'challenge') {
            return {
                kind: 'challenge',
                type: 'challenge',
                nonce: String(parsed.nonce || ''),
                data: parsed
            };
        }
        if (type === 'token_info') {
            return {
                kind: 'token_info',
                type: 'token_info',
                token: String(parsed.token || ''),
                provisioned: Boolean(parsed.provisioned),
                tcp_arm_en: Boolean(parsed.tcp_arm_en),
                tcp_bridge_en: Boolean(parsed.tcp_bridge_en),
                data: parsed
            };
        }
        if (type === 'ack' || type === 'cal_ack' || type === 'standalone_ack') {
            return {
                kind: 'ack',
                type,
                data: parsed
            };
        }
        if (type === 'error') {
            const errMsg = String(parsed.msg || parsed.reason || parsed.error || 'unknown_error');
            return {
                kind: 'error',
                type: 'error',
                msg: errMsg,
                reason: errMsg,
                data: parsed
            };
        }
        return {
            kind: type,
            type,
            data: parsed
        };
    } catch (err) {
        return {
            kind: 'parse_error',
            error: err.message,
            raw: line
        };
    }
}

export const resetFocStimSessionMacSeq = resetFocStimSessionSeq;
