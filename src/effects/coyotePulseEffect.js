import { clampInt } from '../services/CoyoteProtocol.js';
import { CoyoteDeviceManager } from '../services/CoyoteDeviceManager.js';
import { FocStimDeviceManager } from '../services/FocStimDeviceManager.js';
import {
    FOCSTIM_TOPOLOGIES,
    FOCSTIM_STM32_OUTPUT_MODES,
    FOCSTIM_SYNTH_SOURCES,
    FOCSTIM_HARD_CEILING_MAX,
    FOCSTIM_MODE_CATEGORIES,
    FOCSTIM_V3_MODES,
    FOCSTIM_SPATIAL_MODES,
    FOCSTIM_CLIMAX_PROFILES,
    FOCSTIM_DEFAULT_PAD_AREAS_CM2,
    FOCSTIM_DEFAULT_SHANNON_K,
    FOCSTIM_DEFAULT_SCROTUM_B_CAP,
    FOCSTIM_DEFAULT_CENTER_BALANCE,
    synthesizeFocStimVoiceTriadForMode,
    crossfadeFocStimVoiceTriads,
    computeFocStimPan2dElectrodeWeights
} from '../services/FocStimProtocol.js';
import { getSharedAudioEnvelopeFollower } from './audioEnvelopeFollower.js';
import {
    getSharedFocStimTelemetryRecorder,
    combinePerPadChronaxieUs
} from '../services/FocStimSessionTelemetry.js';
import {
    FocStimNeuralExplorer,
    getSharedFocStimNeuralExplorer
} from '../services/FocStimNeuralExplorer.js';
import { CoyoteNeuralExplorer } from '../services/CoyoteNeuralExplorer.js';

export {
    FOCSTIM_TOPOLOGIES,
    FOCSTIM_STM32_OUTPUT_MODES,
    FOCSTIM_SYNTH_SOURCES,
    FOCSTIM_HARD_CEILING_MAX,
    FOCSTIM_MODE_CATEGORIES,
    FOCSTIM_V3_MODES,
    FOCSTIM_SPATIAL_MODES,
    FOCSTIM_CLIMAX_PROFILES,
    FOCSTIM_DEFAULT_PAD_AREAS_CM2,
    FOCSTIM_DEFAULT_SHANNON_K,
    FOCSTIM_DEFAULT_SCROTUM_B_CAP,
    FOCSTIM_DEFAULT_CENTER_BALANCE
};

/**
 * coyotePulseEffect.js
 * Neuro-Mechanoreceptive Pattern Synthesizer & Harmonic Grid Sync Coupler for the DG-Lab Coyote 3.0.
 *
 * Specialized for Single-Channel A operation targeting Krause-Finger Corpuscles (40–80 Hz RA-LTMRs),
 * Meissner Corpuscles (RA1 18–52 Hz), Pacinian Corpuscles (RA2 85–115 Hz), and TH+ C-LTMRs.
 * Incorporates:
 *   1. Biomimetic 3-Phase ON–OFF PSTH Surge (Qi et al., Nature 2024; Valle et al., Nat. Commun. 2024)
 *   2. Lumbosacral L6–S2 Excitatory Ramp & Weave (McGee & Grill, Neurourol. Urodyn. 2016)
 *   3. Cooperative Activation Charge Rate (ACR) Velocity Phase Lead (+20° dA/dt) (Graczyk & Bensmaia, Sci. Transl. Med. 2016)
 *   4. Macro-Scale C-LTMR Afterglow Valley (resets cumulative threshold adaptation Q_thresh every N breath cycles)
 *   5. Bounded 1/f Ornstein-Uhlenbeck Aperiodic Stochastic Resonance (CV <= 0.12, ±3 Hz / ±3% micro-desynchronization)
 *   6. Automated Synthesizer Pattern Switching (Breath-Quantized & Timed Multi-Receptor Rotation with 1.8s Cosine Crossfade)
 *   7. Bounded Target Power Modulation (Breath-Wave Strength Surfing & Progressive Session Escalation strictly <= baseTargetStrengthA <= userLimitA)
 */

export const COYOTE_RECEPTOR_MODES = Object.freeze([
    {
        id: 'krause_harmonic_tide',
        name: 'Krause Corpuscle Harmonic Tide (40–80 Hz)',
        badge: 'Krause RA-LTMR',
        defaultMinHz: 42,
        defaultMaxHz: 78,
        description: 'Steady 76–96% carrier locked to the 40–80 Hz Krause corpuscle resonance band, breathing with Harmonic Grid Sync and Golden-Ratio micro-drift.'
    },
    {
        id: 'trkB_ret_biomimetic_psth',
        name: 'Biomimetic ON–OFF PSTH Surge (38–78 Hz)',
        badge: 'TrkB+ / Ret+ PSTH',
        defaultMinHz: 38,
        defaultMaxHz: 78,
        description: '3-phase biomimetic indentation contour: cooperative ACR upward ON surge recruiting TrkB+ & higher-threshold Ret+ fibers, desynchronized hold, and a 350ms exhale-onset OFF unloading transient.'
    },
    {
        id: 'l6_dgc_excitatory_weave',
        name: 'L6–S2 Excitatory Ramp & Weave (33–74 Hz)',
        badge: 'L6–S2 DGC Sum',
        defaultMinHz: 33,
        defaultMaxHz: 74,
        description: 'Stays strictly inside the 33–74 Hz lumbosacral excitatory interneuron window (avoiding >90 Hz INM- inhibition and 100ms pauses) while weaving adjacent 25ms slices across a 1.45:1 harmonic interval.'
    },
    {
        id: 'meissner_ra1_flutter',
        name: 'Meissner / RA1 Velvet Flutter (20–52 Hz)',
        badge: 'Meissner RA1',
        defaultMinHz: 22,
        defaultMaxHz: 50,
        description: 'Warm, low-mid frequency mechanoreceptive purr with a 4-slice traveling micro-wave inside each 100ms frame.'
    },
    {
        id: 'dual_afferent_weave',
        name: 'Isochronic Entrainment Carrier (FOC-Stim) / Dual-Afferent Weave (Coyote)',
        badge: 'Dual Afferent',
        defaultMinHz: 44,
        defaultMaxHz: 108,
        description: 'FOC-Stim engine 2: a smooth, strictly regular 99/s train whose strength pulses in time with the isochronic tone (phase-locked; 24 Hz when no tone is playing). Coyote: weaves 25ms slices between 45–72 Hz and 85–110 Hz bands.'
    },
    {
        id: 'exhale_parasympathetic_velvet',
        name: 'Exhale Parasympathetic Velvet (34–70 Hz)',
        badge: 'Parasympathetic',
        defaultMinHz: 34,
        defaultMaxHz: 70,
        description: 'Holds a gentle steady baseline during inhalation and swells into a rich Krause-band wave across the 60–70% exhalation release.'
    },
    {
        id: 'stochastic_anti_habituation',
        name: 'Non-Repeating Anti-Habituation Drift (38–84 Hz)',
        badge: 'Anti-Numbness',
        defaultMinHz: 38,
        defaultMaxHz: 84,
        description: 'Tri-oscillator irrational phase matrix (1 : √2 : φ) that continuously evolves frequency and micro-texture without ever repeating.'
    },
    {
        id: 'pudendal_dgn_reflex_wave',
        name: 'Pudendal Dorsal Nerve Reflex Wave (20–42 Hz)',
        badge: 'Pudendal S2–S4',
        defaultMinHz: 20,
        defaultMaxHz: 42,
        description: 'Targets S2–S4 dorsal genital nerve (DGN) afferents using a 20→33 Hz excitatory ramp and Pattern #7 alternating IPI weave (25/40 Hz) with zero 100ms pauses to maximize sacral interneuron summation.'
    },
    {
        id: 'hypogastric_sympathetic_throb',
        name: 'Hypogastric Sympathetic Throb (10–24 Hz)',
        badge: 'Hypogastric T10–L2',
        defaultMinHz: 10,
        defaultMaxHz: 24,
        description: 'Locks strictly inside the 10–24 Hz pudendal-to-hypogastric reflex window (avoiding >30 Hz sympathetic suppression) with a heavy 4-slice smooth-muscle vascular throb contour.'
    },
    {
        id: 'pudendal_hypogastric_coupled_arc',
        name: 'Pudendal–Hypogastric Reflex Switch (12–44 Hz)',
        badge: 'Pudendal ↔ Hypogastric',
        defaultMinHz: 12,
        defaultMaxHz: 44,
        description: 'Exploits the spinal frequency switch: recruits T10–L2 hypogastric sympathetic tension (12–18 Hz) during inhalation, then crosses into S2–S4 pudendal-sacral excitation (28–42 Hz) across exhalation release.'
    },
    {
        id: 'l3_lst_tri_band_climax_drive',
        name: 'L3–L4 LSt Tri-Band Climax Drive (16 / 33 / 68 Hz Triad)',
        badge: 'LSt Tri-Band Climax',
        defaultMinHz: 16,
        defaultMaxHz: 74,
        description: 'Multiplexes T10–L2 Hypogastric (16–20 Hz), S2–S4 Pudendal DGN (33 Hz), and Krause TrkB+/Ret+ (62–76 Hz) across the four 25ms slices within every 100ms frame so all three nerve groups stack inside the 100–250ms spinal LSt synaptic integration window.'
    },
    {
        id: 'pudendal_krause_climax_burst',
        name: 'Pudendal–Krause Climax Burst Wave (33–78 Hz Surge)',
        badge: 'Climax Burst 1Hz',
        defaultMinHz: 33,
        defaultMaxHz: 78,
        description: 'Drives an accelerating 0.15 → 1.15 Hz pelvic climax contraction wave that surges from a 33 Hz Pudendal sacral anchor (86% floor) into a 64–78 Hz Krause ON–OFF burst crest (98–100% ceiling) to entrain the bulbocavernosus motor reflex.'
    },
    {
        id: 'theta_burst_spinal_windup',
        name: 'Theta-Burst Spinal Wind-Up (33–95 Hz)',
        badge: 'Theta-Burst',
        defaultMinHz: 33,
        defaultMaxHz: 95,
        description: 'Continuous 5 Hz theta-rippled pulse packets riding over a steady 33 Hz sacral floor to build spinal wind-up without dead silence.'
    },
    {
        id: 'arousal_gatekeeper_tease',
        name: 'Arousal Gatekeeper & Tease (42–66 Hz)',
        badge: 'Gatekeeper Tease',
        defaultMinHz: 42,
        defaultMaxHz: 66,
        description: 'Smooth high-floor plateau edging wave alternating warm 24–33 Hz holds with lush 48–66 Hz swells to build anticipation.'
    },
    {
        id: 'root_hold_tip_shimmer',
        name: 'Root-Hold & Tip-Shimmer (20–80 Hz)',
        badge: 'Root & Tip Split',
        defaultMinHz: 20,
        defaultMaxHz: 80,
        description: 'Interleaves steady 20–30 Hz grounding beats with bright 60–80 Hz shimmer crests across the 4×25 ms sub-frame window.'
    },
    {
        id: 'phantom_caress_saltation',
        name: 'Phantom Caress (Gliding Wave 40–66 Hz)',
        badge: 'Phantom Caress',
        defaultMinHz: 40,
        defaultMaxHz: 66,
        description: 'Continuous traveling-wave caress sweeping smoothly across sub-frames with zero abrupt silent drops.'
    }
]);

export const COYOTE_MODE_CATEGORIES = Object.freeze([
    { id: 'sensual_biomimetic', name: '1. Sensual & Biomimetic', modes: ['krause_harmonic_tide', 'trkB_ret_biomimetic_psth', 'meissner_ra1_flutter', 'phantom_caress_saltation'] },
    { id: 'hypnotic_trance',    name: '2. Hypnotic & Trance', modes: ['dual_afferent_weave', 'exhale_parasympathetic_velvet', 'stochastic_anti_habituation'] },
    { id: 'edging_tease',       name: '3. Edging & Tease', modes: ['arousal_gatekeeper_tease', 'root_hold_tip_shimmer'] },
    { id: 'spinal_reflex',      name: '4. Spinal & Reflex', modes: ['l6_dgc_excitatory_weave', 'pudendal_dgn_reflex_wave', 'hypogastric_sympathetic_throb', 'pudendal_hypogastric_coupled_arc', 'theta_burst_spinal_windup'] },
    { id: 'climax_summit',      name: '5. Climax & Summit', modes: ['l3_lst_tri_band_climax_drive', 'pudendal_krause_climax_burst'] }
]);


export const COYOTE_DUAL_CHANNEL_MODES = Object.freeze([
    {
        id: "complementary_split",
        name: "Complementary Nerve Split (Independent Ch. B Profile)",
        shortLabel: "Complementary Split",
        badge: "Independent Nerve Split",
        description: "Channel B runs its own dedicated mechanoreceptor/autonomic synthesis profile and frequency band (e.g., 10–24 Hz Hypogastric Throb on Ch. B while Ch. A drives 40–80 Hz Krause or 20–42 Hz Pudendal waves)."
    },
    {
        id: "antiphase_breath",
        name: "180° Antiphase Respiratory Wave (Inhale Ch. A ↔ Exhale Ch. B)",
        shortLabel: "180° Antiphase Breath",
        badge: "180° Antiphase Wave",
        description: "Creates a physical traveling wave between electrode zones: Channel A swells to peak on inhalation while Channel B swells to peak across exhalation release."
    },
    {
        id: "bilateral_pan",
        name: "Bilateral Ocular & Spatial Pendulum Panning (Ch. A ↔ Ch. B)",
        shortLabel: "Bilateral Spatial Pan",
        badge: "Bilateral Pan A↔B",
        description: "Sweeps tactile envelope and target power smoothly between Channel A and Channel B in lockstep with the Bilateral Ocular Pacer (or an internal 0.35 Hz spatial pendulum)."
    },
    {
        id: "climax_triad_split",
        name: "Dual-Zone LSt Climax Triad Split (Ch. A Krause/DGN + Ch. B Hypogastric/DGN)",
        shortLabel: "LSt Climax Triad Split",
        badge: "Dual-Zone LSt Triad",
        description: "Dedicated dual-channel spinal L3–L4 LSt co-recruitment: Channel A drives 33–76 Hz Pudendal DGN & Krause bursts while Channel B locks onto deep 15–22 Hz T10–L2 Hypogastric & 33 Hz sacral throbs."
    },
    {
        id: "mirror_a",
        name: "Synchronized Mirror of Channel A (Scaled to Ch. B Power)",
        shortLabel: "Mirror Ch. A",
        badge: "Mirror Ch. A",
        description: "Mirrors Channel A’s exact 4×25ms frequency and envelope slices onto Channel B while scaling output strength to Channel B’s independent Target Strength & 0xBF Ceiling."
    }
]);

export const DEFAULT_PATTERN_ROTATION_POOL = Object.freeze([
    'exhale_parasympathetic_velvet',
    'krause_harmonic_tide',
    'trkB_ret_biomimetic_psth',
    'l6_dgc_excitatory_weave'
]);

// Telemetry-backed 3P Split-Zone low-adaptation sweet-spot rotation pool for FOC-Stim V4
export const FOCSTIM_DEFAULT_ROTATION_POOL = Object.freeze([
    'sacral_reflex_driver',
    'root_hold_tip_shimmer',
    'arousal_gatekeeper_tease',
    'three_phase_deep_vortex'
]);

export const DEFAULT_COYOTE_PRESET_ID = 'coyote_delta_deep_release';

export const BUILT_IN_COYOTE_PRESETS = Object.freeze([
    {
        id: 'coyote_delta_deep_release',
        name: '⚡ Delta Deep Release & Drop Sync (Default)',
        builtIn: true,
        targetBackend: 'both',
        description: 'Optimized for 10s Harmonic Sync (3:7 Deep Hypnotic Release, 25% motion wave), Deep Drop Fractionation (60s + jitter), Delta 2.5Hz Isochronic (136.1Hz Om, 10% Pink Noise, 360° Cranial Orbit), and 60ms / 32% Subliminal Flash.',
        settings: {
            receptor_mode: 'exhale_parasympathetic_velvet',
            freq_min_hz: 36,
            freq_max_hz: 74,
            steady_floor_pct: 78,
            steady_ceiling_pct: 96,
            micro_variation: 0.22,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 5,
            pattern_switch_mode: 'breath_sequential',
            pattern_switch_cycles: 3,
            pattern_switch_sec: 30,
            pattern_rotation_pool: [
                'exhale_parasympathetic_velvet',
                'krause_harmonic_tide',
                'trkB_ret_biomimetic_psth',
                'l6_dgc_excitatory_weave'
            ],
            power_mod_mode: 'ramp_and_surf',
            power_mod_depth: 3,
            power_mod_ramp_start_pct: 70,
            power_mod_ramp_min: 6,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 75
        },
        companionGlobalEffects: {
            harmonic: {
                active: true,
                period: 10,
                speed_depth: 0.25,
                cadence_preset: '3-7',
                inhale_ratio: 0.30,
                sync_speed: true,
                sync_spotlight: true,
                sync_vignette: true,
                sync_pulse: true,
                sync_fractionation: true,
                sync_images: false,
                sync_isochronic: true
            },
            fractionation: {
                active: true,
                interval: 60,
                drop_duration: 1.5,
                reentry_duration: 5.0,
                reentry_speed: 0.55,
                randomize: true
            },
            isochronic: {
                active: true,
                mode: 'isochronic',
                pulse_hz: 2.5,
                carrier_hz: 136.1,
                depth: 0.90,
                vol: 0.35,
                wave: 'sine',
                noise_type: 'pink',
                noise_vol: 0.10,
                orbit_enabled: true,
                orbit_rate_hz: 0.10,
                orbit_sync_harmony: true,
                orbit_direction: 'cw',
                orbit_depth: 0.85,
                fractionation_stepdown: true
            },
            subliminal: {
                active: true,
                mode: 'both',
                trigger_mode: 'harmonic_turnover',
                duration_ms: 60,
                opacity: 0.32
            }
        }
    },
    {
        id: 'coyote_krause_coherence',
        name: '🌊 Krause Harmonic Coherence (40–80 Hz)',
        builtIn: true,
        targetBackend: 'both',
        description: 'Pure 42–78 Hz Krause Corpuscle Harmonic Tide with gentle -2 step breath surfing and 65% Fractionation Floor.',
        settings: {
            receptor_mode: 'krause_harmonic_tide',
            freq_min_hz: 42,
            freq_max_hz: 78,
            steady_floor_pct: 76,
            steady_ceiling_pct: 95,
            micro_variation: 0.18,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 6,
            pattern_switch_mode: 'manual',
            pattern_switch_cycles: 4,
            pattern_switch_sec: 45,
            pattern_rotation_pool: [
                'krause_harmonic_tide',
                'trkB_ret_biomimetic_psth',
                'l6_dgc_excitatory_weave',
                'exhale_parasympathetic_velvet'
            ],
            power_mod_mode: 'breath_surf',
            power_mod_depth: 2,
            power_mod_ramp_start_pct: 70,
            power_mod_ramp_min: 5,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 65
        }
    },
    {
        id: 'coyote_biomimetic_escalation',
        name: '🔥 Biomimetic ON–OFF Surge & Escalation',
        builtIn: true,
        targetBackend: 'both',
        description: '3-phase TrkB+/Ret+ ON–OFF PSTH indentation contour with Breath-Shuffle rotation every 4 cycles and an 8-minute progressive power escalation.',
        settings: {
            receptor_mode: 'trkB_ret_biomimetic_psth',
            freq_min_hz: 38,
            freq_max_hz: 78,
            steady_floor_pct: 80,
            steady_ceiling_pct: 98,
            micro_variation: 0.24,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 6,
            pattern_switch_mode: 'breath_shuffle',
            pattern_switch_cycles: 4,
            pattern_switch_sec: 40,
            pattern_rotation_pool: [
                'trkB_ret_biomimetic_psth',
                'krause_harmonic_tide',
                'dual_afferent_weave',
                'l6_dgc_excitatory_weave',
                'stochastic_anti_habituation'
            ],
            power_mod_mode: 'ramp_and_surf',
            power_mod_depth: 4,
            power_mod_ramp_start_pct: 60,
            power_mod_ramp_min: 8,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 70
        }
    },
    {
        id: 'coyote_spinal_velvet',
        name: '🟣 L6–S2 Spinal Velvet & Anti-Habituation',
        builtIn: true,
        targetBackend: 'both',
        description: 'Stays strictly inside the 33–74 Hz lumbosacral excitatory interneuron window with timed 45s multi-receptor rotation and session warm-up ramp.',
        settings: {
            receptor_mode: 'l6_dgc_excitatory_weave',
            freq_min_hz: 33,
            freq_max_hz: 74,
            steady_floor_pct: 78,
            steady_ceiling_pct: 94,
            micro_variation: 0.20,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 5,
            pattern_switch_mode: 'timed_shuffle',
            pattern_switch_cycles: 4,
            pattern_switch_sec: 45,
            pattern_rotation_pool: [
                'l6_dgc_excitatory_weave',
                'exhale_parasympathetic_velvet',
                'meissner_ra1_flutter',
                'stochastic_anti_habituation'
            ],
            power_mod_mode: 'session_ramp',
            power_mod_depth: 3,
            power_mod_ramp_start_pct: 65,
            power_mod_ramp_min: 5,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 70
        }
    },
    {
        id: 'coyote_pudendal_hypogastric_arc',
        name: '🔥 Pudendal & Hypogastric Dual-Reflex Arc (12–44 Hz)',
        builtIn: true,
        targetBackend: 'both',
        description: 'Alternates T10–L2 hypogastric sympathetic tension (12–18 Hz inhale) with S2–S4 pudendal dorsal nerve excitation (28–42 Hz exhale), rotating across Pudendal, Hypogastric, and L6–S2 spinal modes every 3 breaths.',
        settings: {
            receptor_mode: 'pudendal_hypogastric_coupled_arc',
            freq_min_hz: 12,
            freq_max_hz: 44,
            steady_floor_pct: 80,
            steady_ceiling_pct: 97,
            micro_variation: 0.22,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 5,
            pattern_switch_mode: 'breath_sequential',
            pattern_switch_cycles: 3,
            pattern_switch_sec: 30,
            pattern_rotation_pool: [
                'pudendal_hypogastric_coupled_arc',
                'pudendal_dgn_reflex_wave',
                'hypogastric_sympathetic_throb',
                'l6_dgc_excitatory_weave'
            ],
            power_mod_mode: 'ramp_and_surf',
            power_mod_depth: 3,
            power_mod_ramp_start_pct: 70,
            power_mod_ramp_min: 6,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 75
        }
    },
    {
        id: 'coyote_hypogastric_pudendal_throb',
        name: '💓 Deep Hypogastric & Pudendal Throb (10–42 Hz)',
        builtIn: true,
        targetBackend: 'both',
        description: 'Focused low-frequency 10–24 Hz hypogastric sympathetic throb paired with 20–42 Hz pudendal dorsal nerve reflex waves for deep pelvic smooth-muscle and Aβ/Aδ recruitment.',
        settings: {
            receptor_mode: 'hypogastric_sympathetic_throb',
            freq_min_hz: 10,
            freq_max_hz: 24,
            steady_floor_pct: 82,
            steady_ceiling_pct: 97,
            micro_variation: 0.20,
            anti_habituation_relief: true,
            relief_cycles: 4,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: false,
            afterglow_cycles: 6,
            pattern_switch_mode: 'breath_sequential',
            pattern_switch_cycles: 2,
            pattern_switch_sec: 25,
            pattern_rotation_pool: [
                'hypogastric_sympathetic_throb',
                'pudendal_dgn_reflex_wave',
                'pudendal_hypogastric_coupled_arc'
            ],
            power_mod_mode: 'breath_surf',
            power_mod_depth: 3,
            power_mod_ramp_start_pct: 75,
            power_mod_ramp_min: 5,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 75
        }
    },
    {
        id: 'coyote_lst_climax_summit',
        name: '💥 L3–L4 LSt Tri-Band Climax & Summit Drive',
        builtIn: true,
        targetBackend: 'both',
        description: 'Co-recruits 18 Hz Hypogastric, 33 Hz Pudendal DGN, and 68 Hz Krause afferents within every 100ms frame while suspending refractory valleys and accelerating climax burst tempo (0.15 → 1.15 Hz).',
        settings: {
            receptor_mode: 'l3_lst_tri_band_climax_drive',
            freq_min_hz: 16,
            freq_max_hz: 74,
            steady_floor_pct: 86,
            steady_ceiling_pct: 99,
            micro_variation: 0.24,
            anti_habituation_relief: false,
            relief_cycles: 4,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: false,
            afterglow_cycles: 6,
            pattern_switch_mode: 'manual',
            pattern_switch_cycles: 4,
            pattern_switch_sec: 45,
            pattern_rotation_pool: [
                'l3_lst_tri_band_climax_drive',
                'pudendal_krause_climax_burst',
                'pudendal_hypogastric_coupled_arc'
            ],
            power_mod_mode: 'breath_surf',
            power_mod_depth: 1,
            power_mod_ramp_start_pct: 80,
            power_mod_ramp_min: 4,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 80
        }
    },
    {
        id: "coyote_dual_zone_synergy",
        name: "🔗 Dual-Channel Complementary Nerve Split (Ch.A Krause/DGN + Ch.B Hypogastric)",
        builtIn: true,
        targetBackend: 'coyote_v3',
        description: "Enables Dual-Channel (Ch. A + B) Complementary Nerve Split: Channel A sweeps S2–S4 Pudendal & Krause erogenous bands (20–74 Hz) while Channel B delivers a deep 10–24 Hz T10–L2 Hypogastric pelvic throb.",
        settings: {
            channel_a_only: false,
            channel_b_mode: "complementary_split",
            receptor_mode: "pudendal_dgn_reflex_wave",
            freq_min_hz: 20,
            freq_max_hz: 42,
            steady_floor_pct: 80,
            steady_ceiling_pct: 97,
            receptor_mode_b: "hypogastric_sympathetic_throb",
            freq_min_hz_b: 10,
            freq_max_hz_b: 24,
            steady_floor_pct_b: 80,
            steady_ceiling_pct_b: 96,
            micro_variation: 0.22,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 5,
            pattern_switch_mode: "breath_sequential",
            pattern_switch_cycles: 3,
            pattern_switch_sec: 30,
            pattern_rotation_pool: [
                "pudendal_dgn_reflex_wave",
                "krause_harmonic_tide",
                "trkB_ret_biomimetic_psth",
                "l6_dgc_excitatory_weave"
            ],
            power_mod_mode: "ramp_and_surf",
            power_mod_depth: 3,
            power_mod_ramp_start_pct: 70,
            power_mod_ramp_min: 6,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 75
        }
    },
    {
        id: 'focstim_telemetry_sweet_spot',
        name: '✨ FOC-Stim 3P Split-Zone Sweet Spot (Telemetry-Tuned)',
        builtIn: true,
        targetBackend: 'focstim_v4',
        description: 'Tuned from benchmark telemetry & Blind Feel Lab winners: 3P Split-Zone Root-and-Tip counter-drive anchored on Sacral 5 ms Doublet (m8v=1) rotating every 3 min through Root Hold Tip Shimmer, Krause Harmonic Tide, Plateau Edge Surf & 3-Phase Deep Vortex with 0.064 center balance, Soft 0.35 B-Guard, Rolling Multi-Summit, 25s Glans-Offload Breathers, 15% Climax Reserve & Dose Guard.',
        settings: {
            channel_a_only: true,
            receptor_mode: 'sacral_reflex_driver',
            freq_min_hz: 20,
            freq_max_hz: 40,
            steady_floor_pct: 80,
            steady_ceiling_pct: 96,
            micro_variation: 0.18,
            anti_habituation_relief: true,
            relief_cycles: 3,
            peak_accent: true,
            acr_velocity_lead: true,
            stochastic_resonance: true,
            afterglow_cycle: true,
            afterglow_cycles: 6,
            pattern_switch_mode: 'timed_sequential',
            pattern_switch_cycles: 6,
            pattern_switch_sec: 180,
            pattern_rotation_pool: [
                'sacral_reflex_driver',
                'root_hold_tip_shimmer',
                'krause_harmonic_tide',
                'arousal_gatekeeper_tease',
                'three_phase_deep_vortex'
            ],
            power_mod_mode: 'breath_surf',
            power_mod_depth: 2,
            power_mod_ramp_start_pct: 75,
            power_mod_ramp_min: 6,
            sync_harmony: true,
            couple_bilateral: false,
            cut_on_drop: true,
            fractionation_floor_pct: 75,
            focstim_topology: 2,
            focstim_engine: 2,
            focstim_spatial_mode: 'split_zone_ping_pong',
            focstim_climax_profile: 'rolling_multi_summit',
            focstim_m8v: 1,
            focstim_character: 0,
            focstim_texture: 0,
            focstim_pulse_floor: 0,
            focstim_center_balance: 0.064,
            focstim_scrotum_b_cap: 0.35,
            focstim_tip_lock_en: false,
            focstim_anti_hab: true,
            focstim_rest_s: 25,
            focstim_rest_every_s: 150,
            focstim_afterglow_m: 6,
            focstim_relief_n: 3,
            focstim_landing_pct: 88,
            focstim_adapt_comp: true,
            focstim_climax_reserve_pct: 15,
            focstim_dose_guard_en: true
        },
        companionGlobalEffects: {
            harmonic: {
                active: true,
                period: 10,
                speed_depth: 0.25,
                cadence_preset: '3-7',
                inhale_ratio: 0.30,
                sync_speed: true,
                sync_spotlight: true,
                sync_vignette: true,
                sync_pulse: true,
                sync_fractionation: true,
                sync_images: false,
                sync_isochronic: true
            },
            fractionation: {
                active: true,
                interval: 60,
                drop_duration: 1.5,
                reentry_duration: 5.0,
                reentry_speed: 0.55,
                randomize: true
            },
            isochronic: {
                active: true,
                mode: 'isochronic',
                pulse_hz: 2.5,
                carrier_hz: 136.1,
                depth: 0.85,
                vol: 0.32,
                wave: 'sine',
                noise_type: 'pink',
                noise_vol: 0.10,
                orbit_enabled: true,
                orbit_rate_hz: 0.10,
                orbit_sync_harmony: true,
                orbit_direction: 'cw',
                orbit_depth: 0.80,
                fractionation_stepdown: true
            }
        }
    }
]);

export const COYOTE_CLIMAX_STAGES = Object.freeze([
    {
        id: 'off',
        label: 'Plateau / Trance',
        shortLabel: 'Plateau',
        description: 'Standard respiratory entrainment & anti-habituation plateau.'
    },
    {
        id: 'wind_up',
        label: 'Stage 1: Spinal Wind-Up (16/33/68 Hz Triad)',
        shortLabel: '1. Wind-Up',
        description: 'Suspends refractory dips & afterglow valleys, engages 100ms Tri-Band co-summation, and accelerates pulse cadence from 0.12 Hz → 0.58 Hz.'
    },
    {
        id: 'summit',
        label: 'Stage 2: LSt Summit & Climax Burst (0.85–1.15 Hz)',
        shortLabel: '2. Summit Drive',
        description: 'Locks power to 100% of your calibrated Iso-Sensation Contour and drives 0.85–1.15 Hz pelvic floor climax bursts across Pudendal, Krause & Hypogastric nerves.'
    },
    {
        id: 'afterglow',
        label: 'Stage 3: Refractory Afterglow & Landing',
        shortLabel: '3. Afterglow',
        description: 'Glides into a warm 34–52 Hz parasympathetic C-LTMR afterglow wave at 85% target power before returning to baseline.'
    }
]);

export const COYOTE_CALIBRATION_STAGES = Object.freeze([
    {
        index: 0,
        id: 'cal_stage_hypogastric_15hz',
        shortLabel: 'Stage 1: 15 Hz Sympathetic',
        title: 'Stage 1 of 3 — 15 Hz Hypogastric Sympathetic Throb',
        receptorMode: 'hypogastric_sympathetic_throb',
        referenceFreqHz: 15,
        freqMinHz: 14,
        freqMaxHz: 16,
        referenceEnvelopePct: 92,
        weight: 0.30,
        targetSensation: 'Deep, rhythmic 15 Hz pelvic pulse. Raise power from 0 until the throb feels full, strong, and pleasurable with zero sharp sting or muscle cramping.',
        whyCalibrate: 'Calibrates high-impedance low-frequency (10–25 Hz) sympathetic & smooth-muscle recruitment where individual pulse charge is most distinct.'
    },
    {
        index: 1,
        id: 'cal_stage_pudendal_33hz',
        shortLabel: 'Stage 2: 33 Hz Pudendal Reflex',
        title: 'Stage 2 of 3 — 33 Hz Pudendal Dorsal Nerve Wave',
        receptorMode: 'pudendal_dgn_reflex_wave',
        referenceFreqHz: 33,
        freqMinHz: 32,
        freqMaxHz: 34,
        referenceEnvelopePct: 92,
        weight: 0.40,
        targetSensation: 'Continuous, driving 33 Hz sacral wave. Raise power from 0 until you feel a strong, warm, resonant peak sensation just below any pinch or discomfort.',
        whyCalibrate: 'Calibrates the 33 Hz sacral S2–S4 pudendal / L6–S2 spinal temporal summation peak, weighted 40% in your composite target.'
    },
    {
        index: 2,
        id: 'cal_stage_krause_60hz',
        shortLabel: 'Stage 3: 60 Hz Krause Velvet',
        title: 'Stage 3 of 3 — 60 Hz Krause Corpuscle Carrier',
        receptorMode: 'krause_harmonic_tide',
        referenceFreqHz: 60,
        freqMinHz: 58,
        freqMaxHz: 62,
        referenceEnvelopePct: 92,
        weight: 0.30,
        targetSensation: 'Silky, high-density 60 Hz vibration. Raise power from 0 until the velvet buzz feels richly immersive without surface numbness or electrical bite.',
        whyCalibrate: 'Calibrates high-frequency (40–80 Hz) Krause corpuscle & RA-LTMR mechanoreceptors where capacitive skin impedance is lowest.'
    }
]);

const PHI = 1.618033988749895;
const SQRT2 = 1.4142135623730951;

let _sharedCoyoteEngineInstance = null;

export class coyotePulseEffect {
    hardwareBackend = 'coyote_v3'; // 'coyote_v3' | 'focstim_v4'
    deviceManager = null;
    focstimManager = null;
    running = false;
    _stutterRisingEdgePending = false;
    _timer = null;
    _startTimeMs = 0;
    _tickCount = 0;

    // Receptor & Pattern Synthesis Parameters (Default: ⚡ Delta Deep Release & Drop Sync)
    receptorMode = 'exhale_parasympathetic_velvet';
    freqMinHz = 36;
    freqMaxHz = 74;
    steadyFloorPct = 78;         // Steady carrier floor (20..95%) so sensation stays continuous
    steadyCeilingPct = 96;       // Steady carrier ceiling (30..100%)
    microVariationDepth = 0.22;  // 0.0..0.45: 25ms sub-frame anti-desensitization ripple
    antiHabituationRelief = true;// Periodic brief 250ms hyperpolarizing dip on exhale turnover
    reliefEveryNCycles = 3;      // Trigger refractory reset dip every N breath cycles
    peakAccentEnabled = true;    // Smooth 220ms crest at inhalation apex + exhale-onset OFF transient

    // Research-Backed High-Impact Enhancers
    acrVelocityLeadEnabled = true;     // +20° (0.35 rad) derivative phase lead on frequency relative to amplitude
    stochasticResonanceEnabled = true; // Bounded 1/f Ornstein-Uhlenbeck micro-jitter (±3 Hz / ±3%, CV <= 0.12)
    afterglowCycleEnabled = true;      // Every M breath cycles, glide into a 1-breath C-LTMR afterglow valley (32–42 Hz)
    afterglowEveryNCycles = 5;         // Default: 1 breath valley every 5 breath cycles (50s, aligned with 60s±20% Deep Drop)

    // Automated Synthesizer Pattern Switching (Multi-Receptor Rotation)
    patternSwitchMode = 'breath_sequential'; // 'manual' | 'breath_sequential' | 'breath_shuffle' | 'timed_sequential' | 'timed_shuffle'
    patternSwitchEveryNCycles = 3;     // Switch receptor profile every 3 breath turnovers (30s)
    patternSwitchIntervalSec = 30;     // Switch receptor profile every N seconds in timed modes (10..300s)
    patternCrossfadeDurationMs = 1800; // Smooth 1.8s cosine crossfade when transitioning between receptor modes
    patternRotationPool = [...DEFAULT_PATTERN_ROTATION_POOL];
    _prevReceptorMode = null;
    _prevFreqMinHz = 36;
    _prevFreqMaxHz = 74;
    _crossfadeStartMs = 0;
    _lastPatternSwitchMs = 0;
    _lastPatternSwitchCycle = 0;

    // Bounded Target Power Modulation (Macro Strength Wave & Progressive Session Escalation)
    baseTargetStrengthA = 0;           // User's selected maximum target strength (<= userLimitA)
    modulatedTargetStrengthA = 0;      // Live modulated target strength fed to CoyoteSafetyGatekeeper
    baseTargetStrengthB = 0;           // Channel B user target strength (<= userLimitB when !channelAOnly)
    modulatedTargetStrengthB = 0;      // Channel B live modulated target strength fed to CoyoteSafetyGatekeeper
    channelBMode = "complementary_split"; // "complementary_split" | "antiphase_breath" | "bilateral_pan" | "climax_triad_split" | "mirror_a"
    receptorModeB = "hypogastric_sympathetic_throb";
    freqMinHzB = 10;
    freqMaxHzB = 24;
    steadyFloorPctB = 78;
    steadyCeilingPctB = 96;
    freqBalanceB = 200;                // Hardware 0xBF Byte 4 Channel B Frequency Balance (0..255, default 200)
    intBalanceB = 0;                   // Hardware 0xBF Byte 6 Channel B Pulse-Width Balance (0..255, default 0)
    isoSensationScaleFactorB = 1.0;    // Current computed Channel B iso-sensation multiplier (0.75..1.25)
    powerModMode = 'ramp_and_surf';    // 'off' | 'breath_surf' | 'session_ramp' | 'ramp_and_surf'
    powerModDepthSteps = 3;            // Breath-wave surf excursion below baseTargetStrengthA (1..15 units)
    powerModRampStartPct = 70;         // Starting percentage of baseTargetStrengthA when armed (35..95%)
    powerModRampDurationMin = 6;       // Minutes to ramp from powerModRampStartPct to 100% of baseTargetStrengthA (1..30m)
    _sessionRampStartMs = 0;
    _externalProgressiveProgress = null; // Optional [0..1] progress coupled from progressiveEntrainmentEffect

    // Cross-Engine Coupling Flags & Advanced Neuro-Enhancers (Iso-Sensation, Baroreflex Phase, Audio-Tactile, Orchestrator)
    syncHarmony = true;
    breathPhaseOffsetDeg = 0;          // -60..+60 deg (-35° Anticipatory Pacer, 0° Somatic Lock, +30° Vagal Baroreflex Gate)
    isoSensationBalanceEnabled = true; // Dynamic per-frequency target strength scaling from 3-stage calibration contour
    isoSensationScaleFactor = 1.0;     // Current computed iso-sensation multiplier (0.75..1.25)
    freqBalanceA = 200;                // Hardware 0xBF Byte 3 Frequency Balance (0..255, default 200)
    intBalanceA = 0;                   // Hardware 0xBF Byte 5 Pulse-Width / Intensity Balance (0..255, default 0)
    orchestratorStageScale = 1.0;      // Stage power scale (0.50..1.00) driven by Effects Orchestrator Trance Arcs
    audioCoupleMode = 'off';           // 'off' | 'jukebox_rms' | 'isochronic_phase' | 'hybrid_audio_iso'
    audioCoupleDepth = 0.16;           // 0.04..0.35: Audio-tactile 25ms sub-frame modulation depth
    audioTransientAccent = true;       // Trigger 120ms tactile micro-crest on vocal/heartbeat audio transient peaks
    _audioSubFrameEnv = [0, 0, 0, 0];
    _audioRmsLevel = 0;
    _isochronicActive = false;
    _isochronicPulseHz = 6.0;
    coupleBilateralPan = false;
    cutOnFractionationDrop = true;
    fractionationFloorPct = 75;        // 75% Fractionation Floor (recovers to 100% in ~5.0s at +2/sec, matching Deep Drop re-entry)

    // Live Coupled State from Harmonic Grid Sync & Other Engines
    _breathProgress = 0;
    _inhaleRatio = 0.40;
    _breathWave = 0;             // -1.0 (exhale trough) to +1.0 (inhale peak)
    _prevBreathWave = 0;
    _breathDerivative = 0;       // Normalized d(breathWave)/dt in [-1.0, +1.0]
    _breathCycleCount = 0;
    _inAfterglowCycle = false;
    _bilateralPan = 0;           // -0.85 to +0.85
    _breathPeriodSec = 0;        // Harmonic engine cycle_period_s (0 = unknown -> ESP estimates)
    _breathPeriodUpdatedMs = 0;
    _lastHarmonicTickMs = 0;
    _ocularPanX = 0;             // Bilateral Ocular 2-D position, normalized -1..1 (+x = right)
    _ocularPanY = 0;             // Bilateral Ocular 2-D position, normalized -1..1 (+y = anterior / screen-up)
    _panOrbitPhaseRad = 0;
    _panOrbitLastMs = 0;
    _focstimBaseTargetA = 0;     // Un-boosted (pre-climax) target for FOC-Stim (ESP applies climax boost/landing itself)

    // FOC-Stim V4 ESP32 macro extensions (bp_s, pan_x/pan_y, relief_n, afterglow_m, anti_hab, landing_pct).
    // Separate from Coyote reliefEveryNCycles / afterglowEveryNCycles.
    focstimPan2dMode = 'off';    // 'off' | 'manual' | 'ocular' | 'orbit' | 'breath'
    focstimPanManualX = 0;       // -1..1
    focstimPanManualY = 0;       // -1..1
    focstimPanRadius = 0.85;     // 0..1 (orbit / breath focus depth)
    focstimPanOrbitHz = 0.20;    // 0.05..2.0 Hz
    focstimPanShape = 'sine'; // 'sine' | 'plateau' | 'surge' | 'triangle' | 'pendulum'
    focstimPanHold = 0.35;       // 0.0..0.85 fraction of each electrode dwell spent holding peak
    focstimPanPhaseDeg = 0;      // -180..+180 deg modulator phase offset
    focstimPanSlew = 6.0;        // 0.5..20.0 units/s 2-D spatial transition slew limit
    focstimPanDwellA = 1.0;      // 0.1..4.0 relative cycle dwell weight for Electrode A
    focstimPanDwellB = 1.0;      // 0.1..4.0 relative cycle dwell weight for Electrode B
    focstimPanDwellC = 1.0;      // 0.1..4.0 relative cycle dwell weight for Electrode C
    focstimPanDwellD = 1.0;      // 0.1..4.0 relative cycle dwell weight for Electrode D (4-Pole)
    _panOrbitPhase01 = 0;        // normalized [0..1) modulator phase accumulator
    _livePan2dX = 0;             // slew-limited live 2-D pan X (-1..1)
    _livePan2dY = 0;             // slew-limited live 2-D pan Y (-1..1)
    _liveElectrodeFocusPct = [100, 100, 100, 0]; // live [A%, B%, C%, D%] focus share
    _liveFocusedElectrodeIndex = 0;
    focstimReliefN = 3;          // 0..12 (0 disables refractory relief dips)
    focstimAfterglowM = 6;       // 0..20 (0 disables afterglow valleys)
    focstimAntiHab = true;       // Master enable for crest/dip/afterglow micro-events
    focstimLandingPct = 88;      // 50..100 Stage-3 afterglow landing % of pre-climax baseline
    focstimTexture = 0;          // 0 (Crisp, original voice design) .. 1 (Full: deeper carriers, longer/sharper bursts)
    focstimCharacter = 0;        // 0 (Layered multi-voice, original) .. 1 (Buzz: one dominant steady pulse train)
    focstimPulseFloor = 0;       // 0 (off) .. 0.9: STM32 lifts every firing burst to >= floor x output level
    // FOC-Stim engine 2 / v3 (3P Glans-Scrotum-Perineum Synthesis Engine)
    focstimEngine = 2;           // 1 = original multi-voice design, 2 = research-based v3 engine
    focstimTauUs = 355;          // chronaxie (us), from the calibration flow
    focstimTauPad = [0, 0, 0];   // Per-pad differential chronaxie [A, B, C] (us, 0 = use global tau_us)
    focstimQDet = 0;             // calibrated level anchors in Q0 (uC); 0 = not calibrated (linear mA mapping)
    focstimQComf = 0;
    focstimQMax = 0;
    focstimElecCm2 = 10;         // smallest electrode area (cm2, Glans A = 10 cm2 default)
    focstimPadAreaA = 10;        // Glans A effective area (cm2)
    focstimPadAreaB = 18;        // Scrotum B effective area (cm2)
    focstimPadAreaC = 22;        // Perineum C effective area (cm2)
    focstimPadAreaD = 18;        // Auxiliary D effective area (cm2)
    focstimQDetPad = [0, 0, 0];  // Per-pad 2-anchor calibration: Just Detectable Q0 (uC) for [A, B, C]
    focstimQMaxPad = [0, 0, 0];  // Per-pad 2-anchor calibration: Max Pleasurable Q0 (uC) for [A, B, C]
    focstimCenterBalance = FOCSTIM_DEFAULT_CENTER_BALANCE; // 3P Center Balance neutral-center trim (0.001..0.25, default 0.08)
    focstimScrotumBCap = FOCSTIM_DEFAULT_SCROTUM_B_CAP; // Scrotum B max relative weight ("B-Guard", 0.15..1.00, default 0.45)
    focstimTipLockEn = false;    // Quick Tip-Lock: pin focus onto Glans A + Perineum C return (B suppressed)
    focstimCarrierEllip = -1;    // 3P 2D Clarke carrier ellipticity (-1 = Auto per mode, 0..1 override)
    focstimCarrierHand = -1;     // 3P rotation handedness (-1 = Auto, 0 = C->B->A, 1 = A->B->C)
    focstimPeelGuardEn = false;  // opt-in;   // Curved-Pad Peel Sting Guard + Hydrogel Wetting-In compensation
    focstimSpatialMode = 'split_zone_ping_pong'; // 6-mode 3P midline routing (default: Split-Zone Root & Tip)
    focstimElecCm = 10;          // electrode spacing (cm) -> sweep speed
    focstimMoveCms = 3;          // sweep speed (cm/s), 1..10
    focstimShannonK = FOCSTIM_DEFAULT_SHANNON_K; // comfort-safe charge criterion k (0.94..2.0, default 1.55)
    focstimAdaptComp = true;     // slow adaptation compensation, +0.5 %/min (on by default)
    focstimClimaxReservePct = 15; // reserves top 0..30% of ceiling strictly for Climax Wind-Up/Summit (default 15%)
    focstimDoseGuardEn = true;    // Plateau Dose Guard: tracks Glans A RMS dose & auto-pauses adapt_comp at elevated fatigue / >=70% knob
    _glansDoseMaMin = 0;          // cumulative session Glans A RMS dose (mA*min; optimal benchmark ~240)
    // Coyote 3.0 Session Dose & Dual-Channel Spatial Modulator
    _coyoteDoseAMin = 0;          // cumulative Ch.A dose (strength * duty * min)
    _coyoteDoseBMin = 0;          // cumulative Ch.B dose (strength * duty * min)
    calibrationChannel = 'A';     // 'A' | 'B'
    isoContourB = null;
    spatialModEnabled = false;
    spatialModSource = 'internal'; // 'internal' | 'breath' | 'ocular'
    spatialModShape = 'sine';      // 'sine' | 'triangle' | 'pulse'
    spatialModHoldPct = 0;
    spatialModDwellRatioAB = 0.5;
    spatialModRateHz = 0.28;
    spatialModDepthPct = 65;
    spatialModSlewRate = 8;
    _flashPulseUntilMs = 0;
    _glansHighLoadSec = 0;        // seconds spent at Glans A RMS >= 10 mA
    _glansDoseLastMs = 0;
    _glansRmsRolling = [];        // 10-min rolling window of { tMs, rmsA } sampled every 2 s
    _glansRollingLastMs = 0;
    _glansDoseLastActiveMs = 0;
    // Edge & hold ("I'm close"): drop to the 20 /s delaying rhythm at reduced level, hold, then rebuild
    edgeHoldSec = 20;            // how long the reduced hold lasts (5..120 s)
    edgeLevelPct = 60;           // level during the hold, % of the normal level (30..90)
    edgeRebuildSec = 20;         // how long the level takes to climb back (5..90 s)
    _edgeActive = false;
    _edgePhase = 'off';          // 'off' | 'hold' | 'rebuild'
    _edgePhaseStartMs = 0;
    _edgeFromScale = 1.0;
    _edgeSnapshot = null;
    _edgeCount = 0;
    _beatEventCount = 0;         // heartbeat / pendulum beats and audio transients
    // Effect-event accents: opt-in (all off by default), strength in % of the level (0..25). Stored globally and
    // never carried by presets, layouts or Trance Arcs, so nothing re-enables them behind the user's back.
    eventAccentStutter = false;
    eventAccentBeat = false;
    eventAccentFlash = false;
    eventAccentStutterPct = 8;
    eventAccentBeatPct = 8;      // also the strength of audio-transient accents
    eventAccentFlashPct = 5;
    // When true, effect presets, layouts and Trance Arc stages leave the stim settings alone (stim presets picked
    // in the controller panel still apply).
    lockStimSettings = false;
    _stutterPulseUntilMs = 0;
    _flashEventCount = 0;        // subliminal flashes
    focstimRestSec = 30;         // Rule 7 rest: breather hold length in s (0 = off, 4..90)
    focstimRestEverySec = 150;   // mean time between rests / site-rotation period in s (60..600)
    focstimIsoLeadMs = 35;       // isochronic lock: how far the stim path lags the phase the host sends (ms)
    focstimM8Variant = 0;        // Mode 8: 0 smooth, 1 doublet flutter, 2 20/s triplets
    focstimQComfP = 75;          // level positions (0..200) of the comfortable / calibrated-maximum anchors:
    focstimQMaxP = 150;          //   0 = just perceptible, 75 = comfortable, 150 = calibrated max, 200 = absolute max (+50 headroom)
    _focstimTestPps = 50;
    _focstimCxSeq = 0;           // increments to start a Mode 12 contraction series on the device
    _focstimCxFired = false;
    _focstimCxAtMs = 0;          // when the current contraction series was started (0 = none); holds the summit open
    _climaxArcStartMs = 0;       // when the current wind-up began (for the personal latency log)
    _stutterEventCount = 0;      // monotonic count of stutter / micro-pulse events (no event is lost between ticks)
    _focstimTestHz = 0;          // calibration test tone (transient, expires 10 s after the last refresh)
    _focstimTestMa = 0;
    _focstimTestUpdatedMs = 0;
    _peakAccentUntilMs = 0;
    _offTransientUntilMs = 0;    // 350ms TrkB+ OFF unloading transient window right after inhale peak
    _reliefDipUntilMs = 0;
    _cellPulseUntilMs = 0;

    // Stateful Ornstein-Uhlenbeck (1/f Pink-Noise Approximation) State for 4 Slices
    _ouFreqState = [0, 0, 0, 0];
    _ouIntState = [0, 0, 0, 0];
    _ouFreqStateB = [0, 0, 0, 0];
    _ouIntStateB = [0, 0, 0, 0];
    _prngSeed = 0x6D2B79F5;

    // Multi-Mode Target Power Calibration Assistant State
    calibrationActive = false;
    calibrationCompleted = false;
    calibrationStageIndex = 0;
    calibrationStageStrengthA = 0;
    calibrationAutoRampActive = false;
    calibrationScanMaxLimitA = 120;
    calibrationRecords = [];
    calibrationResult = null;
    _calibrationAutoRampTimer = null;
    _preCalibrationSnapshot = null;

    // 4-Stage Climax Escalation & 4-Profile Climax Architecture (Plateau -> Wind-Up -> Summit -> Afterglow)
    climaxActive = false;
    climaxStage = 'off';             // 'off' | 'wind_up' | 'summit' | 'afterglow'
    climaxProfile = 'phasic_expulsion'; // 'phasic_expulsion' | 'rolling_multi_summit' | 'reflex_overdrive' | 'autonomous_edge_surf'
    climaxWindUpSec = 45;            // 15..180s Stage 1 Spinal Wind-Up duration
    climaxSummitSec = 35;            // 15..120s Stage 2 LSt Summit & Climax Burst duration
    climaxAfterglowSec = 30;         // 10..120s Stage 3 Post-Climax Refractory Afterglow duration
    climaxAutoSwitchMode = true;     // Auto-switch to Tri-Band Climax Drive on Wind-Up & Climax Burst on Summit
    climaxPowerBoostPct = 45;        // Target power escalation boost (+0..100%, default +45%: e.g. 40 -> 58, 45 -> 65, strictly <= userLimitA)
    climaxWaveHz = 0.10;             // Live accelerated macro-pulse cadence (0.10 Hz -> 1.15 Hz)
    climaxPhaseRad = 0;              // Continuous phase accumulator in [0..2*PI]
    _climaxStageStartMs = 0;
    _climaxLastStepMs = 0;
    _preClimaxSnapshot = null;
    _climaxWindUpPhase2Switched = false;
    _edgeSurfCycleCount = 0;         // Autonomous Edge-Surf completed edge-and-hold cycles
    _edgeSurfRatchetPct = 0;         // +2% per completed edge-surf cycle (capped at +20%)
    _edgeSurfInHold = false;         // True during automatic 20/s edge-and-hold cooldown valley
    _edgeSurfHoldStartMs = 0;

    // UI Telemetry Callbacks
    onTelemetryTick = null;
    onTelemetry = null;
    onPatternSwitch = null;
    onCalibrationUpdate = null;
    onClimaxUpdate = null;
    _tickInFlight = false;
    _tickPending = false;
    _lastUiTickEmitMs = 0;
    _lastUiTickStateKey = '';

    constructor(options = {}) {
        // Prevent Vue 3 reactive() Proxy wrapping of the real-time engine & its neural/USB sub-services
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.deviceManager = options.deviceManager instanceof CoyoteDeviceManager
            ? options.deviceManager
            : new CoyoteDeviceManager(options);
        this.focstimManager = options.focstimManager instanceof FocStimDeviceManager
            ? options.focstimManager
            : new FocStimDeviceManager(options);
        this.neuralExplorer = options.neuralExplorer instanceof FocStimNeuralExplorer
            ? options.neuralExplorer
            : getSharedFocStimNeuralExplorer();
        this.coyoteNeuralExplorer = options.coyoteNeuralExplorer instanceof CoyoteNeuralExplorer
            ? options.coyoteNeuralExplorer
            : new CoyoteNeuralExplorer();
        if (this.gatekeeper && typeof this.gatekeeper.onEmergencyStop === 'function') {
            const origEstop = this.gatekeeper.onEmergencyStop;
            this.gatekeeper.onEmergencyStop = (info) => {
                this.baseTargetStrengthA = 0;
                this.baseTargetStrengthB = 0;
                this.modulatedTargetStrengthA = 0;
                this.modulatedTargetStrengthB = 0;
                return origEstop(info);
            };
        } else if (this.gatekeeper) {
            this.gatekeeper.onEmergencyStop = () => {
                this.baseTargetStrengthA = 0;
                this.baseTargetStrengthB = 0;
                this.modulatedTargetStrengthA = 0;
                this.modulatedTargetStrengthB = 0;
            };
        }
        this._wasNeuralActive = false;
        this._wasArmedForNeural = false;
        this._customModeXfSeq = 0;
        if (!this.neuralExplorer.onSweetSpotBookmark) {
            this.neuralExplorer.onSweetSpotBookmark = (_u, nowMs) => {
                this.addSweetSpotBookmark(nowMs, { skipNeuralNotify: true });
            };
        }
        if (!this.neuralExplorer.onDuelVerdict) {
            this.neuralExplorer.onDuelVerdict = (pair, nowMs) => {
                const rec = this.getSessionTelemetryRecorder();
                if (!rec || !rec.enabled || !pair) return;
                if (!rec.isRecording()) {
                    if (this.hardwareBackend === 'focstim_v4' && this.gatekeeper && this.gatekeeper.armed) {
                        this._ensureTelemetrySessionStarted(nowMs);
                    } else {
                        return;
                    }
                }
                rec.recordEvent('neural_duel_verdict', {
                    duelId: pair.id,
                    uWin: Array.isArray(pair.uWin) ? pair.uWin.map(v => Number(Number(v).toFixed(4))) : null,
                    uLose: Array.isArray(pair.uLose) ? pair.uLose.map(v => Number(Number(v).toFixed(4))) : null,
                    weight: pair.weight,
                    isTie: Boolean(pair.isTie),
                    aversionDuel: Boolean(pair.aversionDuel),
                    tags: Array.isArray(pair.tags) ? [...pair.tags] : []
                }, nowMs);
                rec.checkpointNow(nowMs);
            };
        }
        // Knob <-> Target Strength A coupling: re-evaluated on every FOC-Stim telemetry update (10 Hz)
        if (typeof this.focstimManager.addTelemetryHook === 'function') {
            this.focstimManager.addTelemetryHook((telem) => {
                const nowMs = Date.now();
                if (this.hardwareBackend === 'focstim_v4' && telem && telem.latch && this.gatekeeper && this.gatekeeper.armed) {
                    this.gatekeeper.setArmed(false, nowMs);
                    this.gatekeeper.currentStrengthA = 0;
                    this.gatekeeper.lastTripReason = 'focstim_watchdog_latch';
                    this.finishTelemetrySessionNow('focstim_watchdog_latch', nowMs).catch(() => {});
                }
                this._syncFocStimKnob(nowMs);
                if (this.hardwareBackend === 'focstim_v4' && this.neuralExplorer) {
                    const armedNow = Boolean(
                        (this.gatekeeper && this.gatekeeper.armed) ||
                        (telem && (telem.sa_conf || telem.armed))
                    );
                    this.neuralExplorer.onTelemetryUpdate(telem, nowMs, {
                        armed: armedNow,
                        inDrop: Boolean(this.gatekeeper && this.gatekeeper.inFractionationDrop)
                    });
                }
            });
        }
        if (options.hardwareBackend === 'focstim_v4' || options.hardwareBackend === 'coyote_v3') {
            this.hardwareBackend = options.hardwareBackend;
        } else if (typeof localStorage !== 'undefined') {
            try {
                const savedBackend = localStorage.getItem('hypnostation_tactile_backend');
                if (savedBackend === 'focstim_v4' || savedBackend === 'coyote_v3') {
                    this.hardwareBackend = savedBackend;
                }
            } catch (_) {}
        }
        this._loadFocStimEspSettings();
        this._loadEdgeHoldSettings();
        this._loadEventAccentSettings();

        if (options.receptorMode) this.receptorMode = options.receptorMode;
        if (options.freqMinHz !== undefined) this.freqMinHz = clampInt(options.freqMinHz, 10, 190, 42);
        if (options.freqMaxHz !== undefined) this.freqMaxHz = clampInt(options.freqMaxHz, 15, 200, 78);
        if (options.steadyFloorPct !== undefined) this.steadyFloorPct = clampInt(options.steadyFloorPct, 20, 95, 76);
        if (options.steadyCeilingPct !== undefined) this.steadyCeilingPct = clampInt(options.steadyCeilingPct, 30, 100, 95);
        if (options.microVariationDepth !== undefined) {
            this.microVariationDepth = Math.max(0, Math.min(0.45, Number(options.microVariationDepth) || 0.18));
        }
        if (options.antiHabituationRelief !== undefined) {
            this.antiHabituationRelief = Boolean(options.antiHabituationRelief);
        }
        if (options.peakAccentEnabled !== undefined) {
            this.peakAccentEnabled = Boolean(options.peakAccentEnabled);
        }
        if (options.acrVelocityLeadEnabled !== undefined) {
            this.acrVelocityLeadEnabled = Boolean(options.acrVelocityLeadEnabled);
        }
        if (options.stochasticResonanceEnabled !== undefined) {
            this.stochasticResonanceEnabled = Boolean(options.stochasticResonanceEnabled);
        }
        if (options.afterglowCycleEnabled !== undefined) {
            this.afterglowCycleEnabled = Boolean(options.afterglowCycleEnabled);
        }
        if (options.afterglowEveryNCycles !== undefined) {
            this.afterglowEveryNCycles = clampInt(options.afterglowEveryNCycles, 3, 20, 6);
        }
        if (options.patternSwitchMode) {
            this.patternSwitchMode = String(options.patternSwitchMode);
        }
        if (options.patternSwitchEveryNCycles !== undefined) {
            this.patternSwitchEveryNCycles = clampInt(options.patternSwitchEveryNCycles, 1, 20, 4);
        }
        if (options.patternSwitchIntervalSec !== undefined) {
            this.patternSwitchIntervalSec = clampInt(options.patternSwitchIntervalSec, 10, 300, 45);
        }
        if (Array.isArray(options.patternRotationPool) && options.patternRotationPool.length > 0) {
            this.setPatternRotationPool(options.patternRotationPool);
        }
        if (options.powerModMode) {
            this.powerModMode = String(options.powerModMode);
        }
        if (options.powerModDepthSteps !== undefined) {
            this.powerModDepthSteps = clampInt(options.powerModDepthSteps, 1, 60, 3);
        }
        if (options.powerModRampStartPct !== undefined) {
            this.powerModRampStartPct = clampInt(options.powerModRampStartPct, 35, 95, 65);
        }
        if (options.powerModRampDurationMin !== undefined) {
            this.powerModRampDurationMin = Math.max(0.5, Math.min(30, Number(options.powerModRampDurationMin) || 5));
        }
        if (options.syncHarmony !== undefined) {
            this.syncHarmony = Boolean(options.syncHarmony);
        }
        if (options.fractionationFloorPct !== undefined) {
            this.fractionationFloorPct = clampInt(options.fractionationFloorPct, 0, 95, 65);
        }
        if (this.gatekeeper && typeof this.gatekeeper.setFractionationFloorPct === "function") {
            this.gatekeeper.setFractionationFloorPct(this.fractionationFloorPct);
        }
        if (options.breathPhaseOffsetDeg !== undefined) {
            this.breathPhaseOffsetDeg = clampInt(options.breathPhaseOffsetDeg, -60, 60, 0);
        }
        if (options.isoSensationBalanceEnabled !== undefined) {
            this.isoSensationBalanceEnabled = Boolean(options.isoSensationBalanceEnabled);
        }
        if (options.freqBalanceA !== undefined) {
            this.freqBalanceA = clampInt(options.freqBalanceA, 0, 255, 200);
        }
        if (options.intBalanceA !== undefined) {
            this.intBalanceA = clampInt(options.intBalanceA, 0, 255, 0);
        }
        if (options.channelBMode && COYOTE_DUAL_CHANNEL_MODES.some(m => m.id === options.channelBMode)) {
            this.channelBMode = options.channelBMode;
        }
        if (options.receptorModeB && COYOTE_RECEPTOR_MODES.some(m => m.id === options.receptorModeB)) {
            this.receptorModeB = options.receptorModeB;
        }
        if (options.freqMinHzB !== undefined) {
            this.freqMinHzB = clampInt(options.freqMinHzB, 10, 190, 10);
        }
        if (options.freqMaxHzB !== undefined) {
            this.freqMaxHzB = clampInt(options.freqMaxHzB, 15, 200, 24);
        }
        if (options.steadyFloorPctB !== undefined) {
            this.steadyFloorPctB = clampInt(options.steadyFloorPctB, 20, 95, 78);
        }
        if (options.steadyCeilingPctB !== undefined) {
            this.steadyCeilingPctB = clampInt(options.steadyCeilingPctB, 30, 100, 96);
        }
        if (options.freqBalanceB !== undefined) {
            this.freqBalanceB = clampInt(options.freqBalanceB, 0, 255, 200);
        }
        if (options.intBalanceB !== undefined) {
            this.intBalanceB = clampInt(options.intBalanceB, 0, 255, 0);
        }
        if (options.audioCoupleMode !== undefined) {
            this.audioCoupleMode = String(options.audioCoupleMode || 'off');
        }
        if (options.audioCoupleDepth !== undefined) {
            this.audioCoupleDepth = Math.max(0.04, Math.min(0.35, Number(options.audioCoupleDepth) || 0.16));
        }
        if (options.audioTransientAccent !== undefined) {
            this.audioTransientAccent = Boolean(options.audioTransientAccent);
        }
        if (this.gatekeeper && typeof this.gatekeeper.setHardwareBalance === 'function') {
            this.gatekeeper.setHardwareBalance(this.freqBalanceA, this.intBalanceA, this.freqBalanceB, this.intBalanceB);
        }
        this.onTelemetryTick = typeof options.onTelemetryTick === 'function' ? options.onTelemetryTick : null;
        this.onTelemetry = typeof options.onTelemetry === 'function' ? options.onTelemetry : null;
        this.onPatternSwitch = typeof options.onPatternSwitch === 'function' ? options.onPatternSwitch : null;
        this.onCalibrationUpdate = typeof options.onCalibrationUpdate === 'function' ? options.onCalibrationUpdate : null;
        this.onClimaxUpdate = typeof options.onClimaxUpdate === 'function' ? options.onClimaxUpdate : null;
        this._initDefaultCalibrationRecords();
        this._bindAudioEnvelopeFollower();
    }

    get gatekeeper() {
        return this.deviceManager ? this.deviceManager.gatekeeper : null;
    }

    /**
     * Updates callbacks when a new view mounts and attaches to the shared singleton.
     */
    setCallbacks(callbacks = {}) {
        if (callbacks.onTelemetryTick !== undefined) this.onTelemetryTick = callbacks.onTelemetryTick;
        if (callbacks.onTelemetry !== undefined) this.onTelemetry = callbacks.onTelemetry;
        if (callbacks.onPatternSwitch !== undefined) this.onPatternSwitch = callbacks.onPatternSwitch;
        if (callbacks.onCalibrationUpdate !== undefined) this.onCalibrationUpdate = callbacks.onCalibrationUpdate;
        if (callbacks.onClimaxUpdate !== undefined) this.onClimaxUpdate = callbacks.onClimaxUpdate;
        if (callbacks.onBatteryChange !== undefined) this.onBatteryChange = callbacks.onBatteryChange;
        if (callbacks.onSessionTelemetryFinished !== undefined) this.onSessionTelemetryFinished = callbacks.onSessionTelemetryFinished;
        if (this.deviceManager && typeof this.deviceManager.setCallbacks === 'function') {
            this.deviceManager.setCallbacks(callbacks);
        }
        if (this.focstimManager && typeof this.focstimManager.setCallbacks === 'function') {
            this.focstimManager.setCallbacks(callbacks);
        }
        this._emitCalibrationUpdate();
    }

    /**
     * Deterministic fast Mulberry32-style PRNG in [-1.0, +1.0] for bounded Ornstein-Uhlenbeck stochastic resonance.
     */
    _nextSignedNoise() {
        this._prngSeed = (this._prngSeed + 0x6D2B79F5) | 0;
        let t = Math.imul(this._prngSeed ^ (this._prngSeed >>> 15), 1 | this._prngSeed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        const u01 = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        return (u01 * 2.0) - 1.0;
    }

    /**
     * Steps a mean-reverting Ornstein-Uhlenbeck (1/f pink-like) stochastic process for sliceIdx (0..3).
     * Strictly clamped to ±3.0 Hz and ±3.0% intensity (CV <= 0.12) per McGee & Grill (2016) & Collins et al. (1996).
     */
    _stepOrnsteinUhlenbeckJitter(sliceIdx = 0, isChannelB = false) {
        if (!this.stochasticResonanceEnabled) {
            return { dfHz: 0, dIntPct: 0 };
        }
        const idx = sliceIdx & 3;
        const theta = 0.28; // Mean-reversion stiffness
        const sigmaF = 1.65 * (0.5 + this.microVariationDepth);
        const sigmaI = 1.85 * (0.5 + this.microVariationDepth);
        const fArr = isChannelB ? this._ouFreqStateB : this._ouFreqState;
        const iArr = isChannelB ? this._ouIntStateB : this._ouIntState;

        const nextF = (1.0 - theta) * fArr[idx] + sigmaF * this._nextSignedNoise();
        const nextI = (1.0 - theta) * iArr[idx] + sigmaI * this._nextSignedNoise();

        fArr[idx] = Math.max(-3.0, Math.min(3.0, nextF));
        iArr[idx] = Math.max(-3.0, Math.min(3.0, nextI));

        return {
            dfHz: fArr[idx],
            dIntPct: iArr[idx]
        };
    }

    /**
     * Switches the active tactile hardware backend ('coyote_v3' vs 'focstim_v4').
     * Safely disarms output before switching and adjusts the real-time synthesis timer
     * (25ms / 40Hz host macro/crossfade dispatch for FOC-Stim V4 v3.2 100Hz Co-Processor vs 100ms for Coyote 3.0 4x25ms packets).
     */
    _startTickClock(intervalMs = 25) {
        this._stopTickClock();
        const ms = Math.max(10, Number(intervalMs) || 25);
        const onTick = () => {
            if (!this.running) return;
            this._runSynthesisTick(Date.now(), true).catch(() => {});
        };
        // Dedicated Web Worker timer resists Chromium background/occlusion timer clamping on Windows/Electron
        if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            try {
                const src = `let t = setInterval(() => postMessage(1), ${ms}); onmessage = () => { clearInterval(t); close(); };`;
                const blob = new Blob([src], { type: 'application/javascript' });
                const url = URL.createObjectURL(blob);
                const worker = new Worker(url);
                worker.onmessage = onTick;
                worker.onerror = () => {
                    this._stopTickClock();
                    if (this.running) {
                        this._timer = setInterval(onTick, ms);
                    }
                };
                this._tickWorker = worker;
                this._tickWorkerUrl = url;
                return;
            } catch (_) {
                // Fall back to setInterval below (e.g. strict CSP or Node test environment)
            }
        }
        this._timer = setInterval(onTick, ms);
    }

    _stopTickClock() {
        if (this._tickWorker) {
            try { this._tickWorker.terminate(); } catch (_) {}
            this._tickWorker = null;
        }
        if (this._tickWorkerUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try { URL.revokeObjectURL(this._tickWorkerUrl); } catch (_) {}
            this._tickWorkerUrl = null;
        }
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    async setHardwareBackend(backendId, nowMs = Date.now()) {
        const clean = backendId === 'focstim_v4' ? 'focstim_v4' : 'coyote_v3';
        if (this.hardwareBackend !== clean) {
            if (this.gatekeeper && this.gatekeeper.armed) {
                this.gatekeeper.setArmed(false, nowMs);
            }
            if (this.deviceManager && this.deviceManager.isConnected()) {
                await this.deviceManager.disarmKeepConnected('backend_switch', nowMs);
            }
            if (this.focstimManager && this.focstimManager.isConnected()) {
                await this.focstimManager.disarmKeepConnected('backend_switch');
            }
        }
        this.hardwareBackend = clean;
        // When entering FOC-Stim V4 with the untouched legacy Coyote rotation pool, upgrade to the Split-Zone sweet-spot pool
        if (clean === 'focstim_v4' &&
            Array.isArray(this.patternRotationPool) &&
            this.patternRotationPool.length === DEFAULT_PATTERN_ROTATION_POOL.length &&
            DEFAULT_PATTERN_ROTATION_POOL.every((m, idx) => this.patternRotationPool[idx] === m)) {
            this.patternRotationPool = [...FOCSTIM_DEFAULT_ROTATION_POOL];
        }
        if (typeof localStorage !== 'undefined') {
            try { localStorage.setItem('hypnostation_tactile_backend', clean); } catch (_) {}
        }
        if (this.running) {
            const intervalMs = this.hardwareBackend === 'focstim_v4' ? 25 : 100;
            this._startTickClock(intervalMs);
        }
        return this.hardwareBackend;
    }

    start(nowMs = Date.now()) {
        if (this.running) return;
        this.running = true;
        this._startTimeMs = nowMs;
        this._lastPatternSwitchMs = nowMs;
        if (!this._sessionRampStartMs) {
            this._sessionRampStartMs = nowMs;
        }
        this._tickCount = 0;
        this._tickInFlight = false;
        this._tickPending = false;
        this._lastSynthTickMs = 0;
        this._lastUiTickEmitMs = 0;
        this._lastUiTickStateKey = '';

        const intervalMs = this.hardwareBackend === 'focstim_v4' ? 25 : 100;
        this._startTickClock(intervalMs);
        this._runSynthesisTick(nowMs, false).catch(() => {});
    }

    stop() {
        this._stopCalibrationAutoRamp();
        if (this.climaxActive) this.stopClimaxEscalation();
        this.cancelEdgeHold();
        if (this.calibrationActive) {
            this.cancelCalibrationWizard();
        }
        this.running = false;
        this._tickPending = false;
        this._lastSynthTickMs = 0;
        this._stopTickClock();
        this.baseTargetStrengthA = 0;
        this.modulatedTargetStrengthA = 0;
        this.baseTargetStrengthB = 0;
        this.modulatedTargetStrengthB = 0;
        if (this.gatekeeper) {
            this.gatekeeper.emergencyStop('effect_stopped');
        }
        if (this.focstimManager) {
            this.focstimManager.emergencyStop('effect_stopped').catch(() => {});
        }
        this.finishTelemetrySessionNow('effect_stopped').catch(() => {});
    }

    /**
     * Disarms Channel A and sends a zero-output frame while preserving the active Bluetooth GATT,
     * WebSocket, USB Serial, or Wi-Fi TCP connection when switching between layouts.
     */
    async disarmKeepConnected(reason = 'layout_switch', nowMs = Date.now()) {
        if (this.climaxActive) this.stopClimaxEscalation(nowMs);
        this.cancelEdgeHold(nowMs);
        this.running = false;
        this._stopTickClock();
        this.baseTargetStrengthA = 0;
        this.modulatedTargetStrengthA = 0;
        this.baseTargetStrengthB = 0;
        this.modulatedTargetStrengthB = 0;
        if (this.deviceManager) {
            await this.deviceManager.disarmKeepConnected(reason, nowMs);
        } else if (this.gatekeeper) {
            this.gatekeeper.setArmed(false, nowMs);
            this.gatekeeper.setTargetStrength('A', 0);
            this.gatekeeper.setTargetStrength('B', 0);
        }
        if (this.focstimManager && this.focstimManager.isConnected()) {
            await this.focstimManager.disarmKeepConnected(reason);
        }
        await this.finishTelemetrySessionNow(reason, nowMs);
    }

    isRunning() {
        return this.running;
    }

    /**
     * Resets the progressive session power ramp clock (e.g., when newly arming Channel A).
     */
    resetSessionPowerRamp(nowMs = Date.now()) {
        this._sessionRampStartMs = nowMs;
    }

    /**
     * Sets the user's base target strength A (always clamped to <= userLimitA).
     * When Target Power Modulation is active, modulatedTargetStrengthA oscillates or ramps
     * strictly below or equal to baseTargetStrengthA.
     */
    setBaseTargetStrengthA(rawTarget, nowMs = Date.now(), fromKnob = false) {
        const limitA = this.gatekeeper ? this.gatekeeper.userLimitA : 200;
        this.baseTargetStrengthA = clampInt(rawTarget, 0, limitA, 0);
        const res = this.updateTargetPowerModulation(nowMs);
        if (!fromKnob) this._syncFocStimKnob(nowMs, true);
        return res;
    }

    /**
     * FOC-Stim knob <-> Target Strength A coupling. The knob spans 0..100% of the power cap (userLimitA):
     *  - app target (or cap) changes -> `setknob target/cap` moves the knob;
     *  - a knob turn (device-volume telemetry that is not the echo of our own setknob) -> becomes the target.
     * On (re)connect the app's target is pushed to the knob first, so the knob's boot-time 0% never wipes it.
     */
    _syncFocStimKnob(nowMs = Date.now(), appChanged = false) {
        const fm = this.focstimManager;
        if (this.hardwareBackend !== 'focstim_v4' || !fm || typeof fm.isConnected !== 'function' || !fm.isConnected()) {
            this._knobSync = null;
            return;
        }
        const limitA = this.calibrationActive
            ? Math.max(1, this.calibrationScanMaxLimitA || (this.gatekeeper ? this.gatekeeper.userLimitA : 200))
            : Math.max(1, this.gatekeeper ? this.gatekeeper.userLimitA : 200);
        const activeTargetA = this.calibrationActive
            ? (this.calibrationStageStrengthA || 0)
            : (this.baseTargetStrengthA || 0);
        const focstimTestLive = (this._focstimTestUpdatedMs > 0)
            && (nowMs - this._focstimTestUpdatedMs) < 10000
            && this._focstimTestHz > 0
            && this._focstimTestMa > 0;
        let desired = Math.min(1, Math.max(0, activeTargetA / limitA));
        // STM32 main_focstim_v4.cpp gates all output on `encoder.volume() > 0.004f`.
        // Ensure any active calibration stage power (>= 1) or active chronaxie/manual test tone keeps the gate open.
        if ((this.calibrationActive && activeTargetA > 0) || focstimTestLive) {
            desired = Math.max(0.01, desired);
        }
        if (fm.transportMode === 'virtual') {
            if (desired <= 0 && !this.calibrationActive) {
                fm.telemetry.knob_pct = 68.0;
            } else {
                fm.telemetry.knob_pct = Number(Math.max(1, Math.min(100, desired * 100)).toFixed(1));
            }
            this._knobSync = null;
            return;
        }
        const knobNow = Number(fm.telemetry && fm.telemetry.knob_pct);
        const knobFrac = Number.isFinite(knobNow) ? Math.min(1, Math.max(0, knobNow / 100)) : null;
        const st = this._knobSync || (this._knobSync = { lastSent: null, lastSentMs: 0, lastSeen: knobFrac, pending: true });

        const sendKnob = () => {
            if (st.lastSentMs > 0 && (nowMs - st.lastSentMs) < 60) { st.pending = true; return; }   // rate-limit, keep trailing send
            st.pending = false;
            st.lastSent = desired;
            st.lastSentMs = nowMs;
            if (knobFrac !== null) st.lastSeen = knobFrac;
            fm.setDeviceKnob(desired).catch(() => {});
        };

        if (st.lastSent === null) { sendKnob(); return; }                 // first sync after connect: app -> knob
        if (appChanged || Math.abs(desired - st.lastSent) > 0.004 || st.pending) {
            if (Math.abs(desired - st.lastSent) > 0.004 || st.pending) sendKnob();
            return;
        }
        // Knob -> app: adopt a physical knob turn (ignore the echo of our own setknob for 800 ms)
        if (knobFrac !== null && st.lastSeen !== null && Math.abs(knobFrac - st.lastSeen) > 0.006) {
            const isEcho = (nowMs - st.lastSentMs) < 800 && Math.abs(knobFrac - st.lastSent) < 0.015;
            st.lastSeen = knobFrac;
            if (!isEcho) {
                if (this.calibrationActive) {
                    this.setCalibrationStageStrength(Math.round(knobFrac * limitA), true, nowMs, true);
                } else {
                    this.setBaseTargetStrengthA(Math.round(knobFrac * limitA), nowMs, true);
                }
                // Record the ADOPTED (integer-rounded) target as sent, so the next tick does not see a rounding
                // mismatch (up to 0.5 / limitA) and push a lower `setknob` that yanks the knob back mid-turn.
                const adoptedA = this.calibrationActive ? (this.calibrationStageStrengthA || 0) : (this.baseTargetStrengthA || 0);
                // (lastSentMs is deliberately NOT refreshed here: it opens the 800 ms echo window, and restarting it on
                // every adopted turn made slow/final knob movements look like echoes, so they were never adopted.)
                st.lastSent = Math.min(1, Math.max(0, adoptedA / limitA));
                st.pending = false;
                // Acknowledge the adopted knob position: the STM32 then releases its immediate turn-down attenuation
                // (the lower target now carries it). It never moves the knob for an acknowledgement.
                fm.setDeviceKnob(knobFrac).catch(() => {});
            }
        }
    }

    /**
     * Steps the user's base target strength A by delta (e.g. -5, -1, +1, +5).
     */
    stepBaseTargetStrengthA(delta, nowMs = Date.now()) {
        return this.setBaseTargetStrengthA(this.baseTargetStrengthA + (Number(delta) || 0), nowMs);
    }

    /**
     * Enables or disables Single-Channel A optimization mode (channelAOnly = true/false).
     * When channelAOnly is set to false (Dual-Channel Mode), initializes Channel B's ceiling if it was 0
     * and syncs 0xBF limits with hardware.
     */
    async setChannelAOnly(channelAOnly, nowMs = Date.now()) {
        const nextOnly = Boolean(channelAOnly);
        if (this.gatekeeper) {
            this.gatekeeper.setChannelAOnly(nextOnly);
        }
        if (nextOnly) {
            this.baseTargetStrengthB = 0;
            this.modulatedTargetStrengthB = 0;
        }
        this.updateTargetPowerModulation(nowMs);
        if (this.deviceManager && this.deviceManager.isConnected()) {
            await this.deviceManager.syncHardwareLimits(nowMs);
        }
        return nextOnly;
    }

    /**
     * Sets the user's base target strength B (always clamped to <= userLimitB when Dual-Channel mode is active).
     */
    setBaseTargetStrengthB(rawTarget, nowMs = Date.now()) {
        if (!this.gatekeeper || this.gatekeeper.channelAOnly) {
            this.baseTargetStrengthB = 0;
            this.modulatedTargetStrengthB = 0;
            return 0;
        }
        const limitB = this.gatekeeper.getEffectiveLimitB();
        this.baseTargetStrengthB = clampInt(rawTarget, 0, limitB, 0);
        this.updateTargetPowerModulation(nowMs);
        return this.modulatedTargetStrengthB;
    }

    /**
     * Steps the user's base target strength B by delta (e.g. -5, -1, +1, +5).
     */
    stepBaseTargetStrengthB(delta, nowMs = Date.now()) {
        return this.setBaseTargetStrengthB(this.baseTargetStrengthB + (Number(delta) || 0), nowMs);
    }

    /**
     * One-click helper to sync Channel B's Hard Ceiling (0xBF) and Target Strength from Channel A
     * (optionally scaled by ratio, default 1.0).
     */
    async syncChannelBFromA(ratio = 1.0, nowMs = Date.now()) {
        if (!this.gatekeeper) return { updated: false, limitB: 0, targetStrengthB: 0 };
        if (this.gatekeeper.channelAOnly) {
            this.gatekeeper.setChannelAOnly(false);
        }
        const limitA = this.gatekeeper.getEffectiveLimitA();
        const limitRes = this.gatekeeper.setUserLimit("B", limitA);
        const cleanRatio = Math.max(0.25, Math.min(1.0, Number(ratio) || 1.0));
        const nextTargetB = clampInt(Math.round(this.baseTargetStrengthA * cleanRatio), 0, this.gatekeeper.getEffectiveLimitB(), 0);
        this.setBaseTargetStrengthB(nextTargetB, nowMs);
        if (this.deviceManager && this.deviceManager.isConnected()) {
            await this.deviceManager.syncHardwareLimits(nowMs);
        }
        return {
            updated: Boolean(limitRes && limitRes.updated),
            reason: limitRes && limitRes.reason ? limitRes.reason : undefined,
            limitB: this.gatekeeper.getEffectiveLimitB(),
            baseTargetStrengthB: this.baseTargetStrengthB,
            modulatedTargetStrengthB: this.modulatedTargetStrengthB
        };
    }

    /**
     * Sets the Dual-Channel routing & synchronization mode ("complementary_split", "antiphase_breath",
     * "bilateral_pan", "climax_triad_split", or "mirror_a") or FOC-Stim v3 3P spatial routing mode.
     */
    setChannelBMode(modeId, nowMs = Date.now()) {
        const foundCoyote = COYOTE_DUAL_CHANNEL_MODES.find(m => m.id === modeId);
        if (foundCoyote) {
            this.channelBMode = foundCoyote.id;
            this.updateTargetPowerModulation(nowMs);
            return true;
        }
        const foundFoc = FOCSTIM_SPATIAL_MODES.find(m => m.id === modeId);
        if (foundFoc) {
            this.focstimSpatialMode = foundFoc.id;
            this.setFocStimEspSettings({ spatial_mode: foundFoc.id }, true);
            return true;
        }
        return false;
    }

    setFocStimSpatialMode(modeId) {
        const found = FOCSTIM_SPATIAL_MODES.find(m => m.id === modeId);
        if (!found) return false;
        this.focstimSpatialMode = found.id;
        this.setFocStimEspSettings({ spatial_mode: found.id }, true);
        return true;
    }

    /**
     * Switches Channel B's independent mechanoreceptor synthesis profile and optionally applies its default frequency band.
     */
    setReceptorModeB(modeId, applyRecommendedBand = true, nowMs = Date.now()) {
        const found = COYOTE_RECEPTOR_MODES.find(m => m.id === modeId);
        if (!found) return false;
        this.receptorModeB = found.id;
        if (applyRecommendedBand) {
            this.freqMinHzB = found.defaultMinHz;
            this.freqMaxHzB = found.defaultMaxHz;
        }
        this.updateTargetPowerModulation(nowMs);
        return true;
    }

    /**
     * Optional hook allowing HypnoStation's Progressive Entrainment engine to drive the Coyote session ramp.
     */
    setExternalProgressiveProgress(progress01) {
        if (progress01 === null || progress01 === undefined || Number.isNaN(Number(progress01))) {
            this._externalProgressiveProgress = null;
        } else {
            this._externalProgressiveProgress = Math.max(0.0, Math.min(1.0, Number(progress01)));
        }
    }

    /**
     * Updates the Coyote 3.0 V3 0xBF Hardware Frequency Balance (0..255) & Intensity Balance (0..255) registers
     * and immediately transmits an updated 0xBF frame if connected.
     */
    async setHardwareBalance(freqBalA = this.freqBalanceA, intBalA = this.intBalanceA, freqBalB = this.freqBalanceB, intBalB = this.intBalanceB, nowMs = Date.now()) {
        this.freqBalanceA = clampInt(freqBalA, 0, 255, 200);
        this.intBalanceA = clampInt(intBalA, 0, 255, 0);
        if (freqBalB !== undefined && freqBalB !== null && freqBalB < 300) {
            this.freqBalanceB = clampInt(freqBalB, 0, 255, 200);
        }
        if (intBalB !== undefined && intBalB !== null && intBalB < 300) {
            this.intBalanceB = clampInt(intBalB, 0, 255, 0);
        }
        if (this.gatekeeper && typeof this.gatekeeper.setHardwareBalance === 'function') {
            this.gatekeeper.setHardwareBalance(this.freqBalanceA, this.intBalanceA, this.freqBalanceB, this.intBalanceB, nowMs);
        }
        if (this.deviceManager && this.deviceManager.isConnected()) {
            await this.deviceManager.syncHardwareLimits(nowMs);
        }
        return {
            freqBalanceA: this.freqBalanceA,
            intBalanceA: this.intBalanceA,
            freqBalanceB: this.freqBalanceB,
            intBalanceB: this.intBalanceB
        };
    }

    /**
     * Sets the Effects Orchestrator stage power multiplier (50%..100% of baseTargetStrengthA, strictly <= userLimitA).
     */
    setOrchestratorStageScale(scalePctOrRatio = 100, nowMs = Date.now()) {
        const num = Number(scalePctOrRatio);
        if (!Number.isFinite(num) || num <= 0) {
            this.orchestratorStageScale = 1.0;
        } else if (num > 1.0) {
            this.orchestratorStageScale = Math.max(0.50, Math.min(1.00, num / 100));
        } else {
            this.orchestratorStageScale = Math.max(0.50, Math.min(1.00, num));
        }
        this.updateTargetPowerModulation(nowMs);
        return this.orchestratorStageScale;
    }

    /**
     * Evaluates the piecewise-linear Iso-Sensation Contour across the 3 calibrated neuro-bands
     * (15 Hz Hypogastric, 33 Hz Pudendal, 60 Hz Krause) for a given center frequency in Hz.
     * Returns { scaleFactor, comfortCapA }.
     */
    evaluateIsoSensationContour(centerHz = 45) {
        const f = Math.max(10, Math.min(150, Number(centerHz) || 45));
        const cal = this.calibrationResult;
        if (!cal || !Array.isArray(cal.stages) || cal.stages.length === 0) {
            this.isoSensationScaleFactor = 1.0;
            return { scaleFactor: 1.0, comfortCapA: this.gatekeeper ? this.gatekeeper.userLimitA : 200 };
        }

        const st15 = cal.stages.find(s => s.referenceFreqHz === 15) || cal.stages[0];
        const st33 = cal.stages.find(s => s.referenceFreqHz === 33) || cal.stages[Math.min(1, cal.stages.length - 1)];
        const st60 = cal.stages.find(s => s.referenceFreqHz === 60) || cal.stages[cal.stages.length - 1];

        const p15 = Number(st15?.comfortPeakA) || cal.weightedPeakA || 35;
        const p33 = Number(st33?.comfortPeakA) || cal.weightedPeakA || 35;
        const p60 = Number(st60?.comfortPeakA) || cal.weightedPeakA || 35;

        let interpPeak = p33;
        if (f <= 15) {
            interpPeak = p15;
        } else if (f <= 33) {
            const u = (f - 15) / (33 - 15);
            interpPeak = p15 + (p33 - p15) * u;
        } else if (f <= 60) {
            const u = (f - 33) / (60 - 33);
            interpPeak = p33 + (p60 - p33) * u;
        } else {
            interpPeak = p60;
        }

        const refPeak = Math.max(1, Number(cal.weightedPeakA) || p33);
        const rawScale = interpPeak / refPeak;
        const scaleFactor = Number(Math.max(0.75, Math.min(1.25, rawScale)).toFixed(3));
        const comfortCapA = Math.max(1, Math.round(interpPeak * 0.94));
        this.isoSensationScaleFactor = scaleFactor;
        return { scaleFactor, comfortCapA };
    }

    /**
     * Rotates the respiratory breathWave and derivative by breathPhaseOffsetDeg (-60°..+60°)
     * for Cardiorespiratory Baroreflex & Vagal Gate alignment.
     */
    _getPhaseShiftedBreath(rawWave = 0, rawDeriv = 0) {
        const deg = Number(this.breathPhaseOffsetDeg) || 0;
        if (Math.abs(deg) < 0.5) {
            return { wave: rawWave, deriv: rawDeriv };
        }
        const rad = (deg * Math.PI) / 180;
        const cosP = Math.cos(rad);
        const sinP = Math.sin(rad);
        // Positive breathPhaseOffsetDeg (+30° Vagal Gate) delays the tactile crest toward early exhalation;
        // Negative breathPhaseOffsetDeg (-35° Anticipatory Pacer) advances the tactile crest ahead of visual inhalation.
        const shiftedWave = Math.max(-1.0, Math.min(1.0, rawWave * cosP - rawDeriv * sinP));
        const shiftedDeriv = Math.max(-1.0, Math.min(1.0, rawDeriv * cosP + rawWave * sinP));
        return { wave: shiftedWave, deriv: shiftedDeriv };
    }

    _bindAudioEnvelopeFollower() {
        try {
            const follower = getSharedAudioEnvelopeFollower();
            if (follower) {
                follower.subscribe('coyote_pulse_engine', {
                    onTick: (snap) => {
                        if (!snap) return;
                        this._audioRmsLevel = Number(snap.rmsNormalized) || 0;
                        if (Array.isArray(snap.subFrameEnvelope) && snap.subFrameEnvelope.length === 4) {
                            this._audioSubFrameEnv = [...snap.subFrameEnvelope];
                        }
                    },
                    onTransient: () => {
                        if (this.running && !this.calibrationActive && this.audioCoupleMode !== 'off' && this.audioTransientAccent) {
                            this.triggerBeatPulse(Date.now(), 'transient');
                        }
                    }
                });
            }
        } catch (err) {
            void err;
        }
    }

    /**
     * Feeds an instantaneous audio RMS sample (0..1) or 4-slice sub-frame array directly into the Coyote audio-tactile bus.
     */
    feedAudioEnvelopeSample(rms01 = 0, subFrames = null, isTransient = false, nowMs = Date.now()) {
        const clean = Math.max(0, Math.min(1, Number(rms01) || 0));
        this._audioRmsLevel = clean;
        if (Array.isArray(subFrames) && subFrames.length === 4) {
            this._audioSubFrameEnv = subFrames.map(v => Math.max(0, Math.min(1, Number(v) || 0)));
        } else {
            this._audioSubFrameEnv = [clean, clean, clean, clean];
        }
        if (isTransient && this.audioCoupleMode !== 'off' && this.audioTransientAccent && !this.calibrationActive) {
            this.triggerBeatPulse(nowMs, 'transient');
        }
    }

    /**
     * Updates the Isochronic / Binaural pulse frequency (0.5..40 Hz) for sub-frame phase-locked tactile coupling.
     */
    setIsochronicCouplingState(active, pulseHz = 6.0) {
        this._isochronicActive = Boolean(active);
        const hz = Number(pulseHz);
        if (Number.isFinite(hz) && hz >= 0.5 && hz <= 40) {
            this._isochronicPulseHz = hz;
        }
    }

    /**
     * Computes the instantaneous modulatedTargetStrengthA (strictly <= baseTargetStrengthA <= userLimitA)
     * and updates CoyoteSafetyGatekeeper.
     */
    updateTargetPowerModulation(nowMs = Date.now(), overrideCenterHz = null, overrideCenterHzB = null) {
        if (!this.gatekeeper) return 0;
        const limitA = this.gatekeeper.userLimitA;
        const baseTarget = clampInt(this.baseTargetStrengthA, 0, limitA, 0);
        this.baseTargetStrengthA = baseTarget;

        const isDual = !this.gatekeeper.channelAOnly;
        const limitB = isDual ? this.gatekeeper.getEffectiveLimitB() : 0;
        const baseTargetB = isDual ? clampInt(this.baseTargetStrengthB, 0, limitB, 0) : 0;
        this.baseTargetStrengthB = baseTargetB;

        if (this.calibrationActive || !this.gatekeeper.armed) {
            this.isoSensationScaleFactor = 1.0;
            this.isoSensationScaleFactorB = 1.0;
            this.modulatedTargetStrengthA = baseTarget;
            this._focstimBaseTargetA = baseTarget;
            this.modulatedTargetStrengthB = isDual ? baseTargetB : 0;
            if (this.gatekeeper.targetStrengthA !== baseTarget) {
                this.gatekeeper.setTargetStrength('A', baseTarget);
            }
            if (this.gatekeeper.targetStrengthB !== this.modulatedTargetStrengthB) {
                this.gatekeeper.setTargetStrength('B', this.modulatedTargetStrengthB);
            }
            return this.modulatedTargetStrengthA;
        }

        const stageScale = Math.max(0.50, Math.min(1.00, Number(this.orchestratorStageScale) || 1.0)) * this._getEdgeScale(nowMs);
        const elapsedSec = Math.max(0, (nowMs - (this._startTimeMs || nowMs)) / 1000);
        const internalPhase = elapsedSec * 2 * Math.PI * 0.10;
        const hasLiveExternalBreath = Boolean(
            this.syncHarmony && (nowMs - (this._lastHarmonicTickMs || 0)) < 2500
        );
        const rawWave = hasLiveExternalBreath ? this._breathWave : Math.sin(internalPhase);
        const rawDeriv = hasLiveExternalBreath ? this._breathDerivative : Math.cos(internalPhase);
        const shifted = this._getPhaseShiftedBreath(rawWave, rawDeriv);
        const uBreath = (shifted.wave + 1.0) * 0.5; // 0.0 (exhale trough) .. 1.0 (inhale peak)
        const uExhale = 1.0 - uBreath;

        let rampScale = 1.0;
        if (this.powerModMode === 'session_ramp' || this.powerModMode === 'ramp_and_surf') {
            if (!this._sessionRampStartMs) this._sessionRampStartMs = nowMs;
            const rampDurMs = Math.max(10000, (Number(this.powerModRampDurationMin) || 5) * 60000);
            const rawProgress = (this._externalProgressiveProgress !== null)
                ? this._externalProgressiveProgress
                : Math.max(0.0, Math.min(1.0, (nowMs - this._sessionRampStartMs) / rampDurMs));
            const cosineEase = 0.5 - 0.5 * Math.cos(rawProgress * Math.PI);
            const startRatio = Math.max(0.35, Math.min(0.95, (Number(this.powerModRampStartPct) || 65) / 100));
            rampScale = startRatio + (1.0 - startRatio) * cosineEase;
        }

        // ---- Channel A Target Power Modulation ----
        if (baseTarget <= 0) {
            this.isoSensationScaleFactor = 1.0;
            this.modulatedTargetStrengthA = 0;
            this._focstimBaseTargetA = 0;
        } else {
            let activeCenterHz = (overrideCenterHz !== null && Number.isFinite(Number(overrideCenterHz)) && Number(overrideCenterHz) > 0)
                ? Number(overrideCenterHz)
                : (Math.min(this.freqMinHz, this.freqMaxHz) + Math.max(this.freqMinHz, this.freqMaxHz)) * 0.5;
            if (overrideCenterHz === null && this._prevReceptorMode && this._crossfadeStartMs > 0) {
                const xfadeDur = Math.max(200, this.patternCrossfadeDurationMs || 1800);
                const xfadeElapsed = nowMs - this._crossfadeStartMs;
                if (xfadeElapsed >= 0 && xfadeElapsed < xfadeDur) {
                    const alpha = 0.5 - 0.5 * Math.cos((xfadeElapsed / xfadeDur) * Math.PI);
                    const prevCenterHz = (this._prevFreqMinHz + this._prevFreqMaxHz) * 0.5;
                    activeCenterHz = prevCenterHz * (1.0 - alpha) + activeCenterHz * alpha;
                }
            }

            // Calibration informs optimal baseline & relative Iso-Sensation scaling (0.75..1.25x)
            // but NEVER hard-caps output below the user's Target Strength A or Hard Ceiling (limitA)!
            let isoAdjustedBase = clampInt(Math.max(1, Math.round(baseTarget * stageScale)), 1, limitA, baseTarget);
            if (this.isoSensationBalanceEnabled && this.calibrationResult) {
                const contour = this.evaluateIsoSensationContour(activeCenterHz);
                isoAdjustedBase = clampInt(
                    Math.round(baseTarget * stageScale * contour.scaleFactor),
                    1,
                    limitA,
                    baseTarget
                );
            } else {
                this.isoSensationScaleFactor = 1.0;
            }

            let finalTarget = isoAdjustedBase;
            let finalTargetFloat = isoAdjustedBase;
            if (this.powerModMode !== 'off') {
                const envelopeTargetFloat = Math.max(1, isoAdjustedBase * rampScale);
                const envelopeTarget = Math.max(1, Math.round(envelopeTargetFloat));
                finalTarget = envelopeTarget;
                finalTargetFloat = envelopeTargetFloat;
                if (this.powerModMode === 'breath_surf' || this.powerModMode === 'ramp_and_surf') {
                    const rawDepth = clampInt(this.powerModDepthSteps, 1, 60, 3);
                    const effDepth = (this.climaxActive && this.climaxStage === 'wind_up')
                        ? Math.max(1, Math.floor(rawDepth * 0.5))
                        : rawDepth;
                    const maxDepth = Math.min(effDepth, Math.max(0, envelopeTargetFloat - 1));
                    const surfFloor = Math.max(1, envelopeTargetFloat - maxDepth);
                    finalTargetFloat = surfFloor + (envelopeTargetFloat - surfFloor) * uBreath;
                    finalTarget = Math.round(finalTargetFloat);
                }
            }

            // FOC-Stim: ESP firmware applies climax boost & Stage-3 landing itself, so keep the un-boosted level with 0.1-unit precision.
            this._focstimBaseTargetA = Math.max(0, Math.min(isoAdjustedBase, limitA, Number(finalTargetFloat.toFixed(1))));

            // 4-Stage Climax Escalation & Wind-Up Power Ramp:
            // Ramps target power above baseline by climaxPowerBoostPct + edgeSurfRatchetPct,
            // strictly bounded by the hardware Hard Ceiling (limitA).
            if (this.climaxActive && this.climaxStage !== 'off') {
                const boostPct = clampInt((Number(this.climaxPowerBoostPct) || 45) + (Number(this._edgeSurfRatchetPct) || 0), 0, 100, 45);
                const climaxPeakTarget = clampInt(
                    Math.round(isoAdjustedBase * (1.0 + boostPct / 100)),
                    isoAdjustedBase,
                    limitA,
                    isoAdjustedBase
                );
                if (this.climaxStage === 'wind_up' && this._edgeSurfInHold) {
                    const lowScale = Math.max(0.30, Math.min(0.90, (Number(this.edgeLevelPct) || 60) / 100));
                    finalTarget = Math.max(1, Math.round(isoAdjustedBase * lowScale));
                } else if (this.climaxStage === 'wind_up') {
                    const wDur = Math.max(5000, (Number(this.climaxWindUpSec) || 45) * 1000);
                    const wProg = Math.max(0, Math.min(1, (nowMs - (this._climaxStageStartMs || nowMs)) / wDur));
                    const wEase = Math.pow(wProg, 0.85);
                    const windUpCeil = Math.round(isoAdjustedBase + (climaxPeakTarget - isoAdjustedBase) * 0.88 * wEase);
                    const surfExcursion = Math.max(1, Math.round(Math.min(3, this.powerModDepthSteps) * (1.0 - 0.5 * wEase)));
                    const windUpFloor = Math.max(1, windUpCeil - surfExcursion);
                    const climaxOsc = (Math.sin(this.climaxPhaseRad) + 1.0) * 0.5;
                    finalTarget = Math.round(windUpFloor + (windUpCeil - windUpFloor) * (0.45 * uBreath + 0.55 * climaxOsc));
                } else if (this.climaxStage === 'summit') {
                    const climaxOsc = (Math.sin(this.climaxPhaseRad) + 1.0) * 0.5;
                    const pulseSwing = Math.min(2, Math.max(0, climaxPeakTarget - isoAdjustedBase));
                    finalTarget = Math.round((climaxPeakTarget - pulseSwing) + pulseSwing * Math.pow(climaxOsc, 0.70));
                } else if (this.climaxStage === 'afterglow') {
                    const aDur = Math.max(5000, (Number(this.climaxAfterglowSec) || 30) * 1000);
                    const aProg = Math.max(0, Math.min(1, (nowMs - (this._climaxStageStartMs || nowMs)) / aDur));
                    const afterglowStart = Math.round(isoAdjustedBase * 0.94);
                    const afterglowEnd = Math.max(1, Math.round(isoAdjustedBase * 0.82));
                    finalTarget = Math.round(afterglowStart + (afterglowEnd - afterglowStart) * aProg);
                }
                this.modulatedTargetStrengthA = clampInt(finalTarget, 0, limitA, 0);
            } else {
                this.modulatedTargetStrengthA = clampInt(finalTarget, 0, Math.min(isoAdjustedBase, limitA), 0);
            }
        }

        // ---- Channel B Target Power Modulation (when Dual-Channel Mode is active) ----
        if (!isDual || baseTargetB <= 0) {
            this.isoSensationScaleFactorB = 1.0;
            this.modulatedTargetStrengthB = 0;
        } else {
            let activeCenterHzB = (overrideCenterHzB !== null && Number.isFinite(Number(overrideCenterHzB)) && Number(overrideCenterHzB) > 0)
                ? Number(overrideCenterHzB)
                : (this.channelBMode === "mirror_a" || this.channelBMode === "antiphase_breath" || this.channelBMode === "bilateral_pan"
                    ? (Math.min(this.freqMinHz, this.freqMaxHz) + Math.max(this.freqMinHz, this.freqMaxHz)) * 0.5
                    : (this.channelBMode === "climax_triad_split"
                        ? 23.0
                        : (Math.min(this.freqMinHzB, this.freqMaxHzB) + Math.max(this.freqMinHzB, this.freqMaxHzB)) * 0.5));

            let isoAdjustedBaseB = clampInt(Math.max(1, Math.round(baseTargetB * stageScale)), 1, limitB, baseTargetB);
            if (this.isoSensationBalanceEnabled && this.calibrationResult) {
                const prevScaleA = this.isoSensationScaleFactor;
                const contourB = this.evaluateIsoSensationContour(activeCenterHzB);
                this.isoSensationScaleFactor = prevScaleA;
                this.isoSensationScaleFactorB = contourB.scaleFactor;
                isoAdjustedBaseB = clampInt(
                    Math.round(baseTargetB * stageScale * contourB.scaleFactor),
                    1,
                    limitB,
                    baseTargetB
                );
            } else {
                this.isoSensationScaleFactorB = 1.0;
            }

            let finalTargetB = isoAdjustedBaseB;
            if (this.powerModMode !== 'off') {
                const envelopeTargetB = Math.max(1, Math.round(isoAdjustedBaseB * rampScale));
                finalTargetB = envelopeTargetB;
                if (this.powerModMode === 'breath_surf' || this.powerModMode === 'ramp_and_surf') {
                    const rawDepth = clampInt(this.powerModDepthSteps, 1, 15, 3);
                    const effDepth = (this.climaxActive && this.climaxStage === 'wind_up')
                        ? Math.max(1, Math.floor(rawDepth * 0.5))
                        : rawDepth;
                    const maxDepthB = Math.min(effDepth, Math.max(0, envelopeTargetB - 1));
                    const surfFloorB = Math.max(1, envelopeTargetB - maxDepthB);
                    const surfPhaseB = (this.channelBMode === "antiphase_breath") ? uExhale : uBreath;
                    finalTargetB = Math.round(surfFloorB + (envelopeTargetB - surfFloorB) * surfPhaseB);
                }
            }

            if (this.climaxActive && this.climaxStage !== 'off') {
                const boostPct = clampInt(this.climaxPowerBoostPct, 0, 100, 45);
                const climaxPeakTargetB = clampInt(
                    Math.round(isoAdjustedBaseB * (1.0 + boostPct / 100)),
                    isoAdjustedBaseB,
                    limitB,
                    isoAdjustedBaseB
                );
                if (this.climaxStage === 'wind_up') {
                    const wDur = Math.max(5000, (Number(this.climaxWindUpSec) || 45) * 1000);
                    const wProg = Math.max(0, Math.min(1, (nowMs - (this._climaxStageStartMs || nowMs)) / wDur));
                    const wEase = Math.pow(wProg, 0.85);
                    finalTargetB = Math.round(isoAdjustedBaseB + (climaxPeakTargetB - isoAdjustedBaseB) * 0.88 * wEase);
                } else if (this.climaxStage === 'summit') {
                    finalTargetB = climaxPeakTargetB;
                } else if (this.climaxStage === 'afterglow') {
                    finalTargetB = Math.max(1, Math.round(isoAdjustedBaseB * 0.85));
                }
                this.modulatedTargetStrengthB = clampInt(finalTargetB, 0, limitB, 0);
            } else {
                this.modulatedTargetStrengthB = clampInt(finalTargetB, 0, Math.min(isoAdjustedBaseB, limitB), 0);
            }
        }

        if (this.gatekeeper.targetStrengthA !== this.modulatedTargetStrengthA) {
            this.gatekeeper.setTargetStrength('A', this.modulatedTargetStrengthA);
        }
        if (this.gatekeeper.targetStrengthB !== this.modulatedTargetStrengthB) {
            this.gatekeeper.setTargetStrength('B', this.modulatedTargetStrengthB);
        }
        return this.modulatedTargetStrengthA;
    }

    _findReceptorModeMeta(modeId) {
        const clean = String(modeId || '');
        const coyoteMatch = COYOTE_RECEPTOR_MODES.find(m => m.id === clean);
        const focMatch = FOCSTIM_V3_MODES.find(m => m.id === clean);
        if (this.hardwareBackend === 'focstim_v4' && focMatch) {
            return {
                id: focMatch.id,
                defaultMinHz: coyoteMatch ? coyoteMatch.defaultMinHz : (focMatch.id === 'sacral_reflex_driver' ? 20 : (focMatch.id === 'arousal_gatekeeper_tease' ? 20 : 35)),
                defaultMaxHz: coyoteMatch ? coyoteMatch.defaultMaxHz : (focMatch.id === 'sacral_reflex_driver' ? 42 : (focMatch.id === 'arousal_gatekeeper_tease' ? 44 : 78))
            };
        }
        if (coyoteMatch) return coyoteMatch;
        if (focMatch) {
            return {
                id: focMatch.id,
                defaultMinHz: focMatch.id === 'sacral_reflex_driver' ? 20 : (focMatch.id === 'arousal_gatekeeper_tease' ? 20 : 35),
                defaultMaxHz: focMatch.id === 'sacral_reflex_driver' ? 42 : (focMatch.id === 'arousal_gatekeeper_tease' ? 44 : 78)
            };
        }
        if (this.neuralExplorer && typeof this.neuralExplorer.getSavedModeById === 'function') {
            const customMode = this.neuralExplorer.getSavedModeById(clean);
            if (customMode) {
                return {
                    id: customMode.id,
                    name: customMode.name,
                    badge: customMode.badge,
                    defaultMinHz: 20,
                    defaultMaxHz: 60,
                    isCustomNeuralMode: true
                };
            }
        }
        return null;
    }

    /**
     * Configures the list of receptor mode IDs included in automatic pattern switching.
     */
    setPatternRotationPool(modeIds) {
        const customIds = (this.neuralExplorer && typeof this.neuralExplorer.getSavedModes === 'function')
            ? this.neuralExplorer.getSavedModes().map(m => m.id)
            : [];
        const validIds = new Set([
            ...COYOTE_RECEPTOR_MODES.map(m => m.id),
            ...FOCSTIM_V3_MODES.map(m => m.id),
            ...customIds
        ]);
        const filtered = Array.isArray(modeIds)
            ? modeIds.filter(id => validIds.has(id))
            : [];
        if (filtered.length > 0) {
            this.patternRotationPool = [...new Set(filtered)];
        } else if (!this.patternRotationPool || this.patternRotationPool.length === 0) {
            this.patternRotationPool = [...DEFAULT_PATTERN_ROTATION_POOL];
        }
        return this.patternRotationPool;
    }

    /**
     * Toggles a single receptor mode ID in/out of patternRotationPool (ensuring at least 1 mode remains).
     */
    toggleModeInRotationPool(modeId) {
        const isSavedCustom = Boolean(this.neuralExplorer && typeof this.neuralExplorer.getSavedModeById === 'function' && this.neuralExplorer.getSavedModeById(modeId));
        const valid = COYOTE_RECEPTOR_MODES.some(m => m.id === modeId)
            || FOCSTIM_V3_MODES.some(m => m.id === modeId)
            || isSavedCustom;
        if (!valid) return this.patternRotationPool;
        const idx = this.patternRotationPool.indexOf(modeId);
        if (idx >= 0) {
            if (this.patternRotationPool.length > 1) {
                this.patternRotationPool.splice(idx, 1);
            }
        } else {
            this.patternRotationPool.push(modeId);
        }
        return [...this.patternRotationPool];
    }

    /**
     * Switches receptor pattern mode and optionally initiates a smooth 1.8s cosine crossfade
     * from the previous mode so nerve-group transitions never feel abrupt.
     */
    setReceptorMode(modeId, applyRecommendedBand = true, nowMs = Date.now(), withCrossfade = false) {
        const found = this._findReceptorModeMeta(modeId);
        if (!found) return false;

        if (withCrossfade && this.receptorMode && this.receptorMode !== found.id) {
            this._prevReceptorMode = this.receptorMode;
            this._prevFreqMinHz = this.freqMinHz;
            this._prevFreqMaxHz = this.freqMaxHz;
            this._crossfadeStartMs = nowMs;
        } else {
            this._prevReceptorMode = null;
            this._crossfadeStartMs = 0;
        }

        this.receptorMode = found.id;
        if (found.isCustomNeuralMode) {
            this._customModeXfSeq = (this._customModeXfSeq + 1) & 0xFFFF;
            if (this.neuralExplorer && typeof this.neuralExplorer.setActiveSavedModePreview === 'function') {
                this.neuralExplorer.setActiveSavedModePreview(found.id, nowMs);
            }
        } else if (!this.climaxActive && !this._edgeActive && this.neuralExplorer && this.neuralExplorer.activeSavedModeId && typeof this.neuralExplorer.setActiveSavedModePreview === 'function') {
            this.neuralExplorer.setActiveSavedModePreview(null, nowMs);
        }
        if (applyRecommendedBand) {
            this.freqMinHz = found.defaultMinHz;
            this.freqMaxHz = found.defaultMaxHz;
        }
        this._lastPatternSwitchMs = nowMs;

        if (typeof this.onPatternSwitch === 'function') {
            try {
                this.onPatternSwitch({
                    receptorMode: this.receptorMode,
                    previousMode: this._prevReceptorMode,
                    freqMinHz: this.freqMinHz,
                    freqMaxHz: this.freqMaxHz,
                    crossfading: Boolean(this._prevReceptorMode)
                });
            } catch (err) {
                void err;
            }
        }
        return true;
    }

    /**
     * Advances to the next receptor mode in patternRotationPool (sequentially or shuffled)
     * with a smooth crossfade.
     */
    advancePatternNow(nowMs = Date.now(), forceShuffle = null) {
        const pool = (Array.isArray(this.patternRotationPool) && this.patternRotationPool.length > 0)
            ? this.patternRotationPool
            : COYOTE_RECEPTOR_MODES.map(m => m.id);
        if (pool.length === 0) return this.receptorMode;
        if (pool.length === 1) {
            this.setReceptorMode(pool[0], true, nowMs, false);
            return this.receptorMode;
        }

        const isShuffle = forceShuffle !== null
            ? Boolean(forceShuffle)
            : (this.patternSwitchMode === 'breath_shuffle' || this.patternSwitchMode === 'timed_shuffle');

        let nextModeId = pool[0];
        if (isShuffle) {
            const candidates = pool.filter(id => id !== this.receptorMode);
            const pickIdx = Math.floor(Math.abs(this._nextSignedNoise()) * candidates.length) % candidates.length;
            nextModeId = candidates[pickIdx] || pool[0];
        } else {
            const curIdx = pool.indexOf(this.receptorMode);
            nextModeId = pool[(curIdx + 1) % pool.length];
        }

        this.setReceptorMode(nextModeId, true, nowMs, true);
        return this.receptorMode;
    }

    /**
     * Hook called by harmonicGridSync.onPhaseTick(cycleProgress, inhaleRatio, breathWave) at 20fps (50ms).
     * Optional periodSec = harmonic engine cycle_period_s (forwarded to FOC-Stim as bp_s).
     */
    onHarmonicPhaseTick(cycleProgress, inhaleRatio, breathWave, periodSec = undefined) {
        this._lastHarmonicTickMs = Date.now();   // live-breath detector for the FOC-Stim `breath_en` gate
        const per = Number(periodSec);
        if (Number.isFinite(per) && per > 0) {
            this._breathPeriodSec = per;
            this._breathPeriodUpdatedMs = Date.now();
        }
        const prog = Math.max(0.0, Math.min(1.0, Number(cycleProgress) || 0));
        const ratio = Math.max(0.20, Math.min(0.80, Number(inhaleRatio) || 0.40));
        this._breathProgress = prog;
        this._inhaleRatio = ratio;
        const bw = Number(breathWave);
        const clampedBw = Number.isFinite(bw) ? Math.max(-1.0, Math.min(1.0, bw)) : 0;
        // Compute exact C1 analytical quadrature derivative (+sin on inhale, -sin on exhale) in [-1.0, +1.0]
        let analyticalDeriv = 0;
        if (prog < ratio) {
            const uIn = prog / Math.max(0.05, ratio);
            analyticalDeriv = Math.sin(uIn * Math.PI);
        } else {
            const uEx = (prog - ratio) / Math.max(0.05, 1.0 - ratio);
            analyticalDeriv = -Math.sin(uEx * Math.PI);
        }
        this._breathDerivative = Math.max(-1.0, Math.min(1.0, analyticalDeriv));
        this._prevBreathWave = clampedBw;
        this._breathWave = clampedBw;
    }

    /**
     * Hook called by harmonicGridSync.onPeak() at the apex of inhalation / start of exhalation release.
     * Triggers both the 220ms inhale crest and the subsequent 350ms TrkB+ OFF unloading transient.
     */
    onHarmonicPeak(nowMs = Date.now()) {
        if (this.peakAccentEnabled) {
            this._peakAccentUntilMs = nowMs + 220;
            this._offTransientUntilMs = nowMs + 570; // 220ms peak crest followed by 350ms OFF unloading transient
        }
    }

    /**
     * Hook called by harmonicGridSync.onTurnover() at the bottom of exhalation.
     * Triggers:
     *   - Automated breath-quantized pattern switching (every K breath cycles, or when timed interval is due)
     *   - 1-breath C-LTMR Afterglow Valley (every M breath cycles)
     *   - 250ms anti-desensitization refractory micro-dip (every N breath cycles)
     */
    onHarmonicTurnover(nowMs = Date.now()) {
        this._breathCycleCount += 1;

        // When Climax Escalation is in Stage 1 (wind_up) or Stage 2 (summit), suspend pattern rotation,
        // afterglow valleys, and refractory dips so spinal L6-S2 & L3-L4 LSt NMDA summation is never drained!
        if (this._edgeActive || (this.climaxActive && (this.climaxStage === 'wind_up' || this.climaxStage === 'summit'))) {
            this._inAfterglowCycle = false;
            this._reliefDipUntilMs = 0;
            return;
        }

        // 1. Check Breath-Quantized or Timed Pattern Switching at Exhalation Turnover
        if (this.patternSwitchMode === 'breath_sequential' || this.patternSwitchMode === 'breath_shuffle') {
            const everyK = Math.max(1, this.patternSwitchEveryNCycles || 4);
            if ((this._breathCycleCount - this._lastPatternSwitchCycle) >= everyK) {
                this._lastPatternSwitchCycle = this._breathCycleCount;
                this.advancePatternNow(nowMs);
            }
        } else if (this.patternSwitchMode === 'timed_sequential' || this.patternSwitchMode === 'timed_shuffle') {
            if (!this._lastPatternSwitchMs) this._lastPatternSwitchMs = nowMs;
            const intervalMs = Math.max(10, this.patternSwitchIntervalSec || 45) * 1000;
            if ((nowMs - this._lastPatternSwitchMs) >= intervalMs) {
                this._lastPatternSwitchCycle = this._breathCycleCount;
                this.advancePatternNow(nowMs);
            }
        }

        // 2. Check Macro Afterglow Valley (every M breath cycles)
        if (this.afterglowCycleEnabled && this.afterglowEveryNCycles > 0) {
            this._inAfterglowCycle = (this._breathCycleCount % Math.max(3, this.afterglowEveryNCycles)) === 0;
        } else {
            this._inAfterglowCycle = false;
        }

        // 3. Check 250ms Refractory Relief Dip (every N breath cycles)
        if (this.antiHabituationRelief && (this._breathCycleCount % Math.max(1, this.reliefEveryNCycles) === 0)) {
            this._reliefDipUntilMs = nowMs + 250;
        }
    }

    /**
     * Optional hook for per-cell Heartbeat / Stutter tactile micro-pulse accent.
     */
    triggerCellMicroPulse(nowMs = Date.now()) {
        if (!this.eventAccentStutter) return;   // opt-in (Effect Event Accents in the controller panel)
        this._cellPulseUntilMs = nowMs + 150;
        this._stutterPulseUntilMs = nowMs + 150;
        this._stutterRisingEdgePending = true;
        this._stutterEventCount = ((Number(this._stutterEventCount) || 0) + 1) >>> 0;
    }

    /**
     * Heartbeat / pendulum loop beat or audio transient: a short tactile thump (FOC-Stim `beat_seq`).
     */
    triggerBeatPulse(nowMs = Date.now(), source = 'beat') {
        // heartbeat / pendulum beats are opt-in; audio transients are gated by the caller (audio coupling settings)
        if (source !== 'transient' && !this.eventAccentBeat) return;
        if (!(Number(this.eventAccentBeatPct) > 0)) return;
        this._beatEventCount = ((Number(this._beatEventCount) || 0) + 1) & 0xFFFF;
        this._cellPulseUntilMs = nowMs + 150;   // Coyote path: micro-pulse accent
    }

    /**
     * Subliminal flash became visible: a brief, light tactile accent in the same instant (FOC-Stim `flash_seq`).
     */
    triggerFlashPulse() {
        if (!this.eventAccentFlash || !(Number(this.eventAccentFlashPct) > 0)) return;
        this._flashEventCount = ((Number(this._flashEventCount) || 0) + 1) & 0xFFFF;
        this._flashPulseUntilMs = Date.now() + 140; // Coyote path: brief tactile accent
    }

    configureSpatialModulator(opts = {}) {
        if (opts.enabled !== undefined) this.spatialModEnabled = Boolean(opts.enabled);
        if (opts.source !== undefined) this.spatialModSource = ['internal', 'breath', 'ocular'].includes(opts.source) ? opts.source : 'internal';
        if (opts.shape !== undefined) this.spatialModShape = ['sine', 'triangle', 'pulse'].includes(opts.shape) ? opts.shape : 'sine';
        if (opts.holdPct !== undefined) this.spatialModHoldPct = clampInt(opts.holdPct, 0, 80, 0);
        if (opts.dwellRatioAB !== undefined) this.spatialModDwellRatioAB = Math.max(0.15, Math.min(0.85, Number(opts.dwellRatioAB) || 0.5));
        if (opts.rateHz !== undefined) this.spatialModRateHz = Math.max(0.05, Math.min(2.0, Number(opts.rateHz) || 0.28));
        if (opts.depthPct !== undefined) this.spatialModDepthPct = clampInt(opts.depthPct, 0, 100, 65);
        if (opts.slewRate !== undefined) this.spatialModSlewRate = Math.max(1, Math.min(30, Number(opts.slewRate) || 8));
        return {
            enabled: this.spatialModEnabled,
            source: this.spatialModSource,
            shape: this.spatialModShape,
            holdPct: this.spatialModHoldPct,
            dwellRatioAB: this.spatialModDwellRatioAB,
            rateHz: this.spatialModRateHz,
            depthPct: this.spatialModDepthPct,
            slewRate: this.spatialModSlewRate
        };
    }

    getCoyoteNeuralExplorer() {
        return this.coyoteNeuralExplorer;
    }

    setCoyoteNeuralActive(active) {
        if (!this.coyoteNeuralExplorer) return false;
        return this.coyoteNeuralExplorer.setActive(Boolean(active));
    }

    getSessionDoseSnapshot(nowMs = Date.now()) {
        if (this.hardwareBackend === 'focstim_v4' && typeof this.getGlansDoseSnapshot === 'function') {
            return { backend: 'focstim_v4', ...this.getGlansDoseSnapshot(nowMs) };
        }
        return {
            backend: 'coyote_v3',
            doseAMin: Number((this._coyoteDoseAMin || 0).toFixed(2)),
            doseBMin: Number((this._coyoteDoseBMin || 0).toFixed(2)),
            totalDoseMin: Number(((this._coyoteDoseAMin || 0) + (this._coyoteDoseBMin || 0)).toFixed(2)),
            climaxReservePct: Number(this.focstimClimaxReservePct ?? 15)
        };
    }

    getCoyoteDiagnosticsSnapshot(nowMs = Date.now()) {
        const gk = this.gatekeeper ? this.gatekeeper.getStatusSnapshot() : null;
        return {
            backend: this.hardwareBackend,
            transport: this.deviceManager ? this.deviceManager.transportMode : 'disconnected',
            connected: Boolean(this.deviceManager && this.deviceManager.isConnected()),
            armed: Boolean(gk && gk.armed),
            receptorMode: this.receptorMode,
            receptorModeB: this.receptorModeB,
            channelBMode: this.channelBMode,
            spatialModEnabled: this.spatialModEnabled,
            dose: this.getSessionDoseSnapshot(nowMs),
            climax: typeof this.getClimaxStatusSnapshot === 'function' ? this.getClimaxStatusSnapshot(nowMs) : null,
            gatekeeper: gk,
            lastFrame: this.deviceManager ? this.deviceManager.lastFrameSummary : null,
            neuralActive: Boolean(this.coyoteNeuralExplorer && this.coyoteNeuralExplorer.active),
            telemetryRecording: Boolean(this.getSessionTelemetryRecorder().isRecording())
        };
    }

    /**
     * Hook called by bilateralOcularEffect.onPanUpdate(pan).
     */
    setBilateralPan(pan) {
        const p = Number(pan);
        this._bilateralPan = Number.isFinite(p) ? Math.max(-1.0, Math.min(1.0, p)) : 0;
    }

    /**
     * Hook called by bilateralOcularEffect.onPan2dUpdate(x, y) (normalized -1..1) for FOC-Stim 2-D pan 'ocular' mode.
     */
    setOcularPan2d(x, y) {
        const nx = Number(x);
        const ny = Number(y);
        this._ocularPanX = Number.isFinite(nx) ? Math.max(-1.0, Math.min(1.0, nx)) : 0;
        this._ocularPanY = Number.isFinite(ny) ? Math.max(-1.0, Math.min(1.0, ny)) : 0;
    }

    /**
     * Returns the FOC-Stim V4 ESP32 macro extension settings (2-D pan source & anti-habituation tuning).
     */
    /** Engine 2/3 calibration test tone (hz, mA, pps, pad 0=all/1=A/2=B/3=C/4=AB/5=BC/6=AC/7=Center); refresh every < 10 s, (0, 0) stops it. */
    setFocStimTestTone(hz = 0, ma = 0, pps = 50, pad = 0) {
        const h = Number(hz), m = Number(ma), r = Number(pps), p = Math.round(Number(pad) || 0);
        this._focstimTestPps = (Number.isFinite(r) && r > 0) ? Math.max(1, Math.min(150, r)) : 50;
        this._focstimTestHz = (Number.isFinite(h) && h > 0) ? Math.max(300, Math.min(2200, h)) : 0;
        this._focstimTestMa = (Number.isFinite(m) && m > 0) ? Math.max(0, Math.min(200, m)) : 0;
        this._focstimTestPad = (this._focstimTestHz > 0 && this._focstimTestMa > 0) ? Math.max(0, Math.min(7, p)) : 0;
        const nowMs = Date.now();
        this._focstimTestUpdatedMs = (this._focstimTestHz > 0 && this._focstimTestMa > 0) ? nowMs : 0;
        this._syncFocStimKnob(nowMs, true);
    }

    /** Registers a temporary phase provider for Section 8.1.3 Tap-to-Sync 2 Hz Aligner (null clears it). */
    setFocStimSyncTestProvider(fn) {
        this._focstimSyncTestProvider = (typeof fn === 'function') ? fn : null;
    }

    /** Returns the shared opt-in FOC-Stim Session Telemetry Recorder (Section 8.2). */
    getSessionTelemetryRecorder() {
        if (!this.sessionTelemetry) {
            this.sessionTelemetry = getSharedFocStimTelemetryRecorder();
        }
        return this.sessionTelemetry;
    }

    setTelemetryRecordingEnabled(enabled) {
        const rec = this.getSessionTelemetryRecorder();
        const isEn = rec.setEnabled(Boolean(enabled));
        if (!isEn && rec.isRecording()) {
            this.finishTelemetrySessionNow('telemetry_disabled');
        } else if (isEn && !rec.isRecording()) {
            const armedNow = Boolean(
                (this.gatekeeper && this.gatekeeper.armed) ||
                (this.hardwareBackend === 'focstim_v4' && this.focstimManager && this.focstimManager.isConnected() && this.focstimManager.telemetry && (this.focstimManager.telemetry.sa_conf || this.focstimManager.telemetry.armed))
            );
            if (armedNow) {
                this._ensureTelemetrySessionStarted(Date.now());
            }
        }
        return isEn;
    }

    /** Keyboard Sweet-Spot Bookmark (`B` hotkey): captures live synthesis & 3P snapshot when telemetry is recording. */
    addSweetSpotBookmark(nowMs = Date.now(), options = {}) {
        if (!options.skipNeuralNotify && this.neuralExplorer && this.neuralExplorer.isActive()) {
            this.neuralExplorer.markCurrentSweetSpot(nowMs);
        }
        const rec = this.getSessionTelemetryRecorder();
        if (!rec.enabled) return null;
        if (!rec.isRecording()) {
            // Allow bookmarking if armed even if started right before first tick
            if (this.gatekeeper && this.gatekeeper.armed) {
                this._ensureTelemetrySessionStarted(nowMs);
            } else {
                return null;
            }
        }
        const ft = this.focstimManager ? this.focstimManager.telemetry : {};
        return rec.addSweetSpotBookmark({
            receptorMode: this.receptorMode,
            spatialMode: this.focstimSpatialMode,
            climaxStage: this.climaxActive ? this.climaxStage : 'off',
            climaxProfile: this.climaxProfile,
            character: this.focstimCharacter,
            scrotumBCap: this.focstimScrotumBCap,
            centerBalance: this.focstimCenterBalance,
            knobPct: ft?.knob_pct,
            targetPower: this.modulatedTargetStrengthA || this.baseTargetStrengthA,
            masterMa: ft?.master_mA,
            v0Hz: ft?.v0?.Hz,
            v0Fc: ft?.v0?.fc,
            v1Fc: ft?.v1?.fc,
            ellip: ft?.ellip,
            breathWave: this._breathWave,
            panX: this._livePanX,
            panY: this._livePanY,
            neuralU: (this.neuralExplorer && this.neuralExplorer.isActive()) ? this.neuralExplorer.getCurrentCoordinate() : null,
            neuralMode: (this.neuralExplorer && this.neuralExplorer.isActive()) ? this.neuralExplorer.mode : ''
        }, nowMs);
    }

    _ensureTelemetrySessionStarted(nowMs = Date.now()) {
        const rec = this.getSessionTelemetryRecorder();
        if (!rec.enabled || rec.isRecording()) return null;
        return rec.startSession({
            backend: this.hardwareBackend,
            transport: this.hardwareBackend === 'focstim_v4'
                ? (this.focstimManager ? this.focstimManager.transportMode : 'unknown')
                : (this.deviceManager ? this.deviceManager.transportMode : 'unknown'),
            topology: this.focstimManager ? this.focstimManager.topology : 2,
            engine: this.focstimEngine,
            modeId: this.receptorMode,
            climaxProfile: this.climaxProfile,
            spatialMode: this.focstimSpatialMode,
            tauUs: this.focstimTauUs,
            tauPad: [...this.focstimTauPad],
            shannonK: this.focstimShannonK,
            padAreasCm2: [this.focstimPadAreaA, this.focstimPadAreaB, this.focstimPadAreaC, this.focstimPadAreaD],
            peelGuardEn: this.focstimPeelGuardEn,
            antiHab: Boolean(this.focstimAntiHab),
            restS: Number(this.focstimRestSec ?? 30),
            restEveryS: Number(this.focstimRestEverySec ?? 150),
            afterglowM: this.afterglowCycleEnabled ? Number(this.focstimAfterglowM ?? 6) : 0,
            adaptComp: Boolean(this.focstimAdaptComp),
            climaxReservePct: Number(this.focstimClimaxReservePct ?? 15),
            doseGuardEn: Boolean(this.focstimDoseGuardEn),
            centerBalance: Number(this.focstimCenterBalance ?? 0.14),
            scrotumBCap: Number(this.focstimScrotumBCap ?? 0.45)
        }, nowMs);
    }

    async finishTelemetrySessionNow(reason = 'disarm', nowMs = Date.now()) {
        const rec = this.getSessionTelemetryRecorder();
        if (!rec.isRecording()) return null;
        const completed = await rec.finishSession(reason, nowMs);
        if (completed && typeof this.onSessionTelemetryFinished === 'function') {
            try { this.onSessionTelemetryFinished(completed); } catch (_) {}
        }
        return completed;
    }

    /** Engine 2: start a Mode 12 contraction series (0.6 s surges lengthening by 0.1 s, peak at the 7th-8th). */
    /** Calibration Assistant on the FOC-Stim: stage power (0..200) -> mA of the 700 Hz reference tone (linear Zero/Max Cal). */
    _focstimCalStrengthToMa(strength) {
        const fm = this.focstimManager;
        const zero = Number(fm && fm.calZeroAmps) || 0.002;
        const max = Number(fm && fm.calMaxAmps) || 0.100;
        const s = Math.max(0, Math.min(200, Number(strength) || 0));
        return s > 0 ? (zero + s * (max - zero) / 200) * 1000 : 0;
    }

    /** mA of a 700 Hz, 5-cycle reference burst -> strength-duration-corrected charge Q0 (uC) for the current chronaxie. */
    _focstimMaToQ0(ma) {
        const tau = (Number(this.focstimTauUs) || 355) * 1e-6;
        return (Number(ma) || 0) * 1e-3 / (2 * Math.PI * (700 + 0.5 / tau)) * 1e6;
    }

    /**
     * Starts the Mode 12 contraction series on the device (FOC-Stim engine 2).
     * manual = true is the user's "it is happening now" signal: it works from any stage (it jumps to the summit
     * first, because the device only plays the series in Mode 12), and the time since the wind-up began is logged
     * so the stage durations can be fitted to the user's own latency (see getClimaxLatencyStats).
     * The summit stage is then held open until the 15.6 s series has finished.
     */
    triggerFocStimContractionSeries(nowMs = Date.now(), manual = true) {
        if (this.calibrationActive) return false;
        if (manual && this.climaxActive && this._climaxArcStartMs > 0 &&
            (this.climaxStage === 'wind_up' || this.climaxStage === 'summit')) {
            this._logClimaxLatency((nowMs - this._climaxArcStartMs) / 1000);
            this._climaxArcStartMs = 0;   // one entry per arc
        }
        if (!this.climaxActive || this.climaxStage !== 'summit') {
            this.triggerClimaxSummitNow(nowMs);
            if (!this.climaxActive || this.climaxStage !== 'summit') return false;
        }
        this._focstimCxFired = true;
        this._focstimCxAtMs = nowMs;
        this._focstimCxSeq = ((Number(this._focstimCxSeq) || 0) + 1) & 0xFFFF;
        this.getSessionTelemetryRecorder().recordEvent('contraction', {
            mode: this.receptorMode,
            climaxProfile: this.climaxProfile,
            climaxStage: 'summit',
            manual: Boolean(manual)
        }, nowMs);
        return true;
    }

    _readClimaxLatencyLog() {
        if (typeof localStorage === 'undefined') return [];
        try {
            const arr = JSON.parse(localStorage.getItem('focstim_climax_latency_log') || '[]');
            return Array.isArray(arr) ? arr.map(Number).filter(v => Number.isFinite(v) && v >= 5 && v <= 900) : [];
        } catch (_) {
            return [];
        }
    }

    _logClimaxLatency(sec) {
        const v = Number(sec);
        if (!Number.isFinite(v) || v < 5 || v > 900 || typeof localStorage === 'undefined') return;
        const log = this._readClimaxLatencyLog();
        log.push(Math.round(v * 10) / 10);
        try { localStorage.setItem('focstim_climax_latency_log', JSON.stringify(log.slice(-12))); } catch (_) {}
    }

    /**
     * Personal latency from wind-up start to the user-signalled climax (last 12 arcs). Latency to climax is stable
     * within a person, so the median of a few logged arcs is a better schedule than a fixed default.
     */
    getClimaxLatencyStats() {
        const log = this._readClimaxLatencyLog();
        if (!log.length) return { count: 0, medianSec: 0, lastSec: 0 };
        const s = log.slice().sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        const median = (s.length % 2) ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
        return { count: log.length, medianSec: Math.round(median), lastSec: Math.round(log[log.length - 1]) };
    }

    clearClimaxLatencyLog() {
        if (typeof localStorage !== 'undefined') {
            try { localStorage.removeItem('focstim_climax_latency_log'); } catch (_) {}
        }
    }

    /**
     * Fits the stage durations to the logged latency T (needs >= 3 arcs): wind-up = 0.6 T, and the summit is sized
     * so its automatic contraction series (80 % of summit) lands at T. Returns the applied durations or null.
     */
    applyLearnedClimaxTiming(nowMs = Date.now()) {
        const st = this.getClimaxLatencyStats();
        if (st.count < 3 || !(st.medianSec > 0)) return null;
        const windUp = Math.max(15, Math.min(180, Math.round(0.6 * st.medianSec)));
        const summit = Math.max(15, Math.min(120, Math.round((st.medianSec - windUp) / 0.8)));
        this.configureClimaxEscalation({ windUpSec: windUp, summitSec: summit }, nowMs);
        return { windUpSec: this.climaxWindUpSec, summitSec: this.climaxSummitSec, medianSec: st.medianSec };
    }

    getFocStimEspSettings() {
        return {
            pan2d_mode: this.focstimPan2dMode,
            pan_manual_x: this.focstimPanManualX,
            pan_manual_y: this.focstimPanManualY,
            pan_radius: this.focstimPanRadius,
            pan_orbit_hz: this.focstimPanOrbitHz,
            pan_shape: this.focstimPanShape,
            pan_hold: this.focstimPanHold,
            pan_phase_deg: this.focstimPanPhaseDeg,
            pan_slew: this.focstimPanSlew,
            pan_dwell_a: this.focstimPanDwellA,
            pan_dwell_b: this.focstimPanDwellB,
            pan_dwell_c: this.focstimPanDwellC,
            pan_dwell_d: this.focstimPanDwellD,
            relief_n: this.focstimReliefN,
            afterglow_m: this.focstimAfterglowM,
            anti_hab: Boolean(this.focstimAntiHab),
            landing_pct: this.focstimLandingPct,
            texture: this.focstimTexture,
            character: this.focstimCharacter,
            pulse_floor: this.focstimPulseFloor,
            engine: this.focstimEngine,
            tau_us: this.focstimTauUs,
            tau_pad: [...this.focstimTauPad],
            q_det: this.focstimQDet,
            q_comf: this.focstimQComf,
            q_max: this.focstimQMax,
            elec_cm2: this.focstimElecCm2,
            pad_area_a: this.focstimPadAreaA,
            pad_area_b: this.focstimPadAreaB,
            pad_area_c: this.focstimPadAreaC,
            pad_area_d: this.focstimPadAreaD,
            q_det_pad: [...this.focstimQDetPad],
            q_max_pad: [...this.focstimQMaxPad],
            center_balance: this.focstimCenterBalance,
            scrotum_b_cap: this.focstimScrotumBCap,
            tip_lock_en: Boolean(this.focstimTipLockEn),
            carrier_ellip: this.focstimCarrierEllip,
            carrier_hand: this.focstimCarrierHand,
            peel_guard_en: Boolean(this.focstimPeelGuardEn),
            spatial_mode: this.focstimSpatialMode,
            climax_profile: this.climaxProfile,
            elec_cm: this.focstimElecCm,
            move_cms: this.focstimMoveCms,
            shannon_k: this.focstimShannonK,
            adapt_comp: Boolean(this.focstimAdaptComp),
            climax_reserve_pct: Number(this.focstimClimaxReservePct) || 0,
            dose_guard_en: Boolean(this.focstimDoseGuardEn),
            rest_s: this.focstimRestSec,
            rest_every_s: this.focstimRestEverySec,
            iso_lead_ms: this.focstimIsoLeadMs,
            m8v: (this._edgeActive && this._edgeSnapshot) ? this._edgeSnapshot.m8v : this.focstimM8Variant,
            q_comf_p: this.focstimQComfP,
            q_max_p: this.focstimQMaxP
        };
    }

    /**
     * Updates FOC-Stim V4 ESP32 macro extension settings (partial object accepted) and persists to localStorage.
     */
    setFocStimEspSettings(s = {}, persist = true) {
        if (!s || typeof s !== 'object') return this.getFocStimEspSettings();
        const clampF = (v, lo, hi, fb) => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
        };
        if (s.pan2d_mode !== undefined) {
            const m = String(s.pan2d_mode);
            this.focstimPan2dMode = ['off', 'manual', 'ocular', 'orbit', 'breath'].includes(m) ? m : 'off';
        }
        if (s.pan_manual_x !== undefined) this.focstimPanManualX = clampF(s.pan_manual_x, -1, 1, 0);
        if (s.pan_manual_y !== undefined) this.focstimPanManualY = clampF(s.pan_manual_y, -1, 1, 0);
        if (s.pan_radius !== undefined) this.focstimPanRadius = clampF(s.pan_radius, 0, 1, 0.85);
        if (s.pan_orbit_hz !== undefined) this.focstimPanOrbitHz = clampF(s.pan_orbit_hz, 0.05, 2.0, 0.20);
        if (s.pan_shape !== undefined) {
            const sh = String(s.pan_shape);
            this.focstimPanShape = ['sine', 'plateau', 'surge', 'triangle', 'pendulum'].includes(sh) ? sh : 'sine';
        }
        if (s.pan_hold !== undefined) this.focstimPanHold = clampF(s.pan_hold, 0.0, 0.85, 0.35);
        if (s.pan_phase_deg !== undefined) this.focstimPanPhaseDeg = clampF(s.pan_phase_deg, -180, 180, 0);
        if (s.pan_slew !== undefined) this.focstimPanSlew = clampF(s.pan_slew, 0.5, 20.0, 6.0);
        if (s.pan_dwell_a !== undefined) this.focstimPanDwellA = clampF(s.pan_dwell_a, 0.1, 4.0, 1.0);
        if (s.pan_dwell_b !== undefined) this.focstimPanDwellB = clampF(s.pan_dwell_b, 0.1, 4.0, 1.0);
        if (s.pan_dwell_c !== undefined) this.focstimPanDwellC = clampF(s.pan_dwell_c, 0.1, 4.0, 1.0);
        if (s.pan_dwell_d !== undefined) this.focstimPanDwellD = clampF(s.pan_dwell_d, 0.1, 4.0, 1.0);
        if (s.relief_n !== undefined) this.focstimReliefN = clampInt(s.relief_n, 0, 12, 3);
        if (s.afterglow_m !== undefined) this.focstimAfterglowM = clampInt(s.afterglow_m, 0, 20, 6);
        if (s.anti_hab !== undefined) this.focstimAntiHab = Boolean(s.anti_hab);
        if (s.landing_pct !== undefined) this.focstimLandingPct = clampF(s.landing_pct, 50, 100, 88);
        if (s.texture !== undefined) this.focstimTexture = clampF(s.texture, 0, 1, 0);
        if (s.character !== undefined) this.focstimCharacter = clampF(s.character, 0, 1, 0);
        if (s.pulse_floor !== undefined) this.focstimPulseFloor = clampF(s.pulse_floor, 0, 0.9, 0);
        if (s.engine !== undefined) this.focstimEngine = (Number(s.engine) === 1) ? 1 : 2;
        let tauQScale = 1.0;
        const prevQDet = this.focstimQDet;
        const prevQComf = this.focstimQComf;
        const prevQMax = this.focstimQMax;
        const prevQDetPad = Array.isArray(this.focstimQDetPad) ? [...this.focstimQDetPad] : [0, 0, 0];
        const prevQMaxPad = Array.isArray(this.focstimQMaxPad) ? [...this.focstimQMaxPad] : [0, 0, 0];
        if (s.tau_us !== undefined) {
            const oldTauUs = Number(this.focstimTauUs) || 355;
            const newTauUs = clampF(s.tau_us, 50, 600, 355);
            this.focstimTauUs = newTauUs;
            // Preserve calibrated 700 Hz reference current whenever chronaxie tau_us changes without new Q0 anchors:
            // I_700 = Q0 * 2*pi*(700 + 1/(2*tau)) => Q0_new = Q0_old * (700 + 1/(2*tau_old)) / (700 + 1/(2*tau_new)).
            if (Math.abs(newTauUs - oldTauUs) >= 1) {
                const kfOld = 700 + 0.5 / (oldTauUs * 1e-6);
                const kfNew = 700 + 0.5 / (newTauUs * 1e-6);
                tauQScale = kfOld / kfNew;
            }
        }
        const incomingGlobalUnchanged = (
            (s.q_det === undefined || Math.abs(Number(s.q_det) - prevQDet) < 1e-4) &&
            (s.q_comf === undefined || Math.abs(Number(s.q_comf) - prevQComf) < 1e-4) &&
            (s.q_max === undefined || Math.abs(Number(s.q_max) - prevQMax) < 1e-4)
        );
        if (s.q_det !== undefined) this.focstimQDet = clampF(s.q_det, 0, 50, 0);
        if (s.q_comf !== undefined) this.focstimQComf = clampF(s.q_comf, 0, 50, 0);
        if (s.q_max !== undefined) this.focstimQMax = clampF(s.q_max, 0, 50, 0);
        if (tauQScale !== 1.0 && incomingGlobalUnchanged && this.focstimQMax > 0) {
            this.focstimQDet = clampF(Number((this.focstimQDet * tauQScale).toFixed(3)), 0, 50, 0);
            this.focstimQComf = clampF(Number((this.focstimQComf * tauQScale).toFixed(3)), 0, 50, 0);
            this.focstimQMax = clampF(Number((this.focstimQMax * tauQScale).toFixed(3)), 0, 50, 0);
        }
        if (s.elec_cm2 !== undefined) this.focstimElecCm2 = clampF(s.elec_cm2, 0.25, 64, 10);
        if (s.pad_area_a !== undefined) {
            this.focstimPadAreaA = clampF(s.pad_area_a, 1.0, 64.0, 10);
            this.focstimElecCm2 = Math.min(this.focstimPadAreaA, this.focstimPadAreaB, this.focstimPadAreaC);
        }
        if (s.pad_area_b !== undefined) {
            this.focstimPadAreaB = clampF(s.pad_area_b, 1.0, 64.0, 18);
            this.focstimElecCm2 = Math.min(this.focstimPadAreaA, this.focstimPadAreaB, this.focstimPadAreaC);
        }
        if (s.pad_area_c !== undefined) {
            this.focstimPadAreaC = clampF(s.pad_area_c, 1.0, 64.0, 22);
            this.focstimElecCm2 = Math.min(this.focstimPadAreaA, this.focstimPadAreaB, this.focstimPadAreaC);
        }
        if (s.pad_area_d !== undefined) this.focstimPadAreaD = clampF(s.pad_area_d, 1.0, 64.0, 18);
        const incomingPadDetUnchanged = !Array.isArray(s.q_det_pad) || (
            s.q_det_pad.length >= 3 &&
            [0, 1, 2].every(i => Math.abs(Number(s.q_det_pad[i] || 0) - Number(prevQDetPad[i] || 0)) < 1e-4)
        );
        const incomingPadMaxUnchanged = !Array.isArray(s.q_max_pad) || (
            s.q_max_pad.length >= 3 &&
            [0, 1, 2].every(i => Math.abs(Number(s.q_max_pad[i] || 0) - Number(prevQMaxPad[i] || 0)) < 1e-4)
        );
        if (Array.isArray(s.q_det_pad) && s.q_det_pad.length >= 3) {
            this.focstimQDetPad = [
                clampF(s.q_det_pad[0], 0, 50, 0),
                clampF(s.q_det_pad[1], 0, 50, 0),
                clampF(s.q_det_pad[2], 0, 50, 0)
            ];
        }
        if (Array.isArray(s.q_max_pad) && s.q_max_pad.length >= 3) {
            this.focstimQMaxPad = [
                clampF(s.q_max_pad[0], 0, 50, 0),
                clampF(s.q_max_pad[1], 0, 50, 0),
                clampF(s.q_max_pad[2], 0, 50, 0)
            ];
        }
        if (tauQScale !== 1.0 && incomingPadDetUnchanged && this.focstimQDetPad.some(v => v > 0)) {
            this.focstimQDetPad = this.focstimQDetPad.map(v => v > 0 ? clampF(Number((v * tauQScale).toFixed(3)), 0, 50, 0) : 0);
        }
        if (tauQScale !== 1.0 && incomingPadMaxUnchanged && this.focstimQMaxPad.some(v => v > 0)) {
            this.focstimQMaxPad = this.focstimQMaxPad.map(v => v > 0 ? clampF(Number((v * tauQScale).toFixed(3)), 0, 50, 0) : 0);
        }
        if (Array.isArray(s.tau_pad) && s.tau_pad.length >= 3) {
            this.focstimTauPad = [0, 1, 2].map((i) => {
                const v = Number(s.tau_pad[i]);
                return (Number.isFinite(v) && v >= 50) ? Math.round(Math.max(50, Math.min(600, v))) : 0;
            });
        }
        if (s.center_balance !== undefined) this.focstimCenterBalance = clampF(s.center_balance, 0.001, 0.25, FOCSTIM_DEFAULT_CENTER_BALANCE);
        if (s.scrotum_b_cap !== undefined) this.focstimScrotumBCap = clampF(s.scrotum_b_cap, 0.15, 1.0, FOCSTIM_DEFAULT_SCROTUM_B_CAP);
        if (s.tip_lock_en !== undefined) this.focstimTipLockEn = Boolean(s.tip_lock_en);
        if (s.carrier_ellip !== undefined) {
            const ce = Number(s.carrier_ellip);
            this.focstimCarrierEllip = (Number.isFinite(ce) && ce >= 0) ? Math.max(0, Math.min(1, ce)) : -1;
        }
        if (s.carrier_hand !== undefined) {
            const ch = Number(s.carrier_hand);
            this.focstimCarrierHand = (Number.isFinite(ch) && ch >= 0) ? (ch >= 1 ? 1 : 0) : -1;
        }
        if (s.peel_guard_en !== undefined) this.focstimPeelGuardEn = Boolean(s.peel_guard_en);
        if (s.spatial_mode !== undefined && FOCSTIM_SPATIAL_MODES.some(m => m.id === s.spatial_mode)) {
            this.focstimSpatialMode = String(s.spatial_mode);
        }
        if (s.climax_profile !== undefined && FOCSTIM_CLIMAX_PROFILES.some(p => p.id === s.climax_profile)) {
            this.climaxProfile = String(s.climax_profile);
        }
        if (s.elec_cm !== undefined) this.focstimElecCm = clampF(s.elec_cm, 2, 40, 10);
        if (s.move_cms !== undefined) this.focstimMoveCms = clampF(s.move_cms, 1, 10, 3);
        if (s.shannon_k !== undefined) this.focstimShannonK = clampF(s.shannon_k, 0.94, 2.0, FOCSTIM_DEFAULT_SHANNON_K);
        if (s.adapt_comp !== undefined) this.focstimAdaptComp = Boolean(s.adapt_comp);
        if (s.climax_reserve_pct !== undefined) this.focstimClimaxReservePct = clampF(s.climax_reserve_pct, 0, 30, 15);
        if (s.dose_guard_en !== undefined) this.focstimDoseGuardEn = Boolean(s.dose_guard_en);
        if (s.rest_s !== undefined) {
            const r = Number(s.rest_s);
            this.focstimRestSec = Number.isFinite(r) ? (r < 1 ? 0 : clampF(r, 4, 90, 30)) : 30;
        }
        if (s.rest_every_s !== undefined) this.focstimRestEverySec = clampF(s.rest_every_s, 60, 600, 150);
        if (s.iso_lead_ms !== undefined) this.focstimIsoLeadMs = clampF(s.iso_lead_ms, -100, 200, 35);
        if (s.m8v !== undefined) this.focstimM8Variant = clampInt(s.m8v, 0, 2, 0);
        if (s.q_comf_p !== undefined) this.focstimQComfP = clampF(s.q_comf_p, 2, 199, 75);
        if (s.q_max_p !== undefined) this.focstimQMaxP = clampF(s.q_max_p, 4, 200, 150);
        const out = this.getFocStimEspSettings();
        if (persist && typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem('focstim_v4_esp_settings', JSON.stringify(out));
            } catch (_) {}
        }
        return out;
    }

    _loadFocStimEspSettings() {
        if (typeof localStorage === 'undefined') return;
        try {
            const raw = localStorage.getItem('focstim_v4_esp_settings');
            if (raw) this.setFocStimEspSettings(JSON.parse(raw), false);
            // Adaptation compensation became on-by-default (at the gentler +0.5 %/min). Saved settings from before
            // that change carry the old "off" default, so it is switched on once; turning it off afterwards sticks.
            if (!localStorage.getItem('focstim_adapt_default_on_v1')) {
                localStorage.setItem('focstim_adapt_default_on_v1', '1');
                this.focstimAdaptComp = true;
                if (raw) this.setFocStimEspSettings({ adapt_comp: true }, true);
            }
            // One-time body-curve boot repair:
            // 1. Restore anti_hab=true & rest_s=30 if previously wiped to false/0 by legacy Layout Editor serializer.
            // 2. Auto-populate per-pad differential chronaxie tau_pad from saved Body Curve lab results, and repair
            //    any Pad C outlier (>220 us when Pad A & B are <180 us) caused by the pre-fix 1000 Hz test-tone clamp.
            // 3. Upgrade untouched legacy 0.14 center_balance default to telemetry-backed 0.08 (or saved lab value).
            if (!localStorage.getItem('focstim_s5_boot_repair_v1')) {
                localStorage.setItem('focstim_s5_boot_repair_v1', '1');
                const repairPatch = {};
                if (!this.focstimAntiHab) repairPatch.anti_hab = true;
                if (Number(this.focstimRestSec) < 4) repairPatch.rest_s = 30;

                let labParsed = null;
                try {
                    const rawLab = localStorage.getItem('focstim_lab_results_v1');
                    if (rawLab) labParsed = JSON.parse(rawLab);
                } catch (_) {}

                const tbp = labParsed?.bodyCurve?.tauByPad;
                if (tbp && typeof tbp === 'object') {
                    let tA = Number(tbp.A) || 0;
                    let tB = Number(tbp.B) || 0;
                    let tC = Number(tbp.C) || 0;
                    const aFast = (tA >= 50 && tA <= 180);
                    const bFast = (tB >= 50 && tB <= 180);
                    if (aFast && bFast && tC > 220 && tC > 2 * Math.max(tA, tB)) {
                        // Clamped Pad C outlier detected: repair to anatomically consistent ~1.15x max(A,B)
                        tC = Math.min(160, Math.round(Math.max(tA, tB) * 1.15));
                        try {
                            labParsed.bodyCurve.tauByPad.C = tC;
                            localStorage.setItem('focstim_lab_results_v1', JSON.stringify(labParsed));
                        } catch (_) {}
                    }
                    const cleanPad = [
                        (tA >= 50 && tA <= 600) ? Math.round(tA) : 0,
                        (tB >= 50 && tB <= 600) ? Math.round(tB) : 0,
                        (tC >= 50 && tC <= 600) ? Math.round(tC) : 0
                    ];
                    if (cleanPad.some(v => v >= 50)) {
                        repairPatch.tau_pad = cleanPad;
                        const combined = combinePerPadChronaxieUs({ A: cleanPad[0], B: cleanPad[1], C: cleanPad[2] });
                        if (combined && (this.focstimTauUs > 220 || this.focstimTauUs === 355)) {
                            repairPatch.tau_us = combined;
                        }
                    }
                }
                const savedLabCenter = Number(labParsed?.bodyCurve?.centerBalance);
                if (Number.isFinite(savedLabCenter) && savedLabCenter >= 0.01 && savedLabCenter <= 0.25 &&
                    Math.abs(this.focstimCenterBalance - 0.14) < 0.002) {
                    repairPatch.center_balance = savedLabCenter;
                } else if (Math.abs(this.focstimCenterBalance - 0.14) < 0.002) {
                    repairPatch.center_balance = FOCSTIM_DEFAULT_CENTER_BALANCE;
                }
                if (Object.keys(repairPatch).length > 0 && (raw || labParsed)) {
                    this.setFocStimEspSettings(repairPatch, true);
                }
            }
        } catch (_) {}
    }

    _loadEdgeHoldSettings() {
        if (typeof localStorage === 'undefined') return;
        try {
            const raw = localStorage.getItem('hypnostation_edge_hold');
            if (raw) this.configureEdgeHold(JSON.parse(raw), false);
        } catch (_) {}
    }

    _loadEventAccentSettings() {
        if (typeof localStorage === 'undefined') return;
        try {
            const raw = localStorage.getItem('hypnostation_event_accents');
            if (raw) this.configureEventAccents(JSON.parse(raw), false);
        } catch (_) {}
    }

    configureEventAccents(opts = {}, persist = true) {
        if (opts && typeof opts === 'object') {
            if (opts.stutter !== undefined) this.eventAccentStutter = Boolean(opts.stutter);
            if (opts.beat !== undefined) this.eventAccentBeat = Boolean(opts.beat);
            if (opts.flash !== undefined) this.eventAccentFlash = Boolean(opts.flash);
            if (opts.stutterPct !== undefined) this.eventAccentStutterPct = clampInt(opts.stutterPct, 0, 25, 8);
            if (opts.beatPct !== undefined) this.eventAccentBeatPct = clampInt(opts.beatPct, 0, 25, 8);
            if (opts.flashPct !== undefined) this.eventAccentFlashPct = clampInt(opts.flashPct, 0, 25, 5);
            if (opts.lockStimSettings !== undefined) this.lockStimSettings = Boolean(opts.lockStimSettings);
        }
        if (persist && typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem('hypnostation_event_accents', JSON.stringify(this.getEventAccentSettings()));
            } catch (_) {}
        }
        return this.getEventAccentSettings();
    }

    getEventAccentSettings() {
        return {
            stutter: this.eventAccentStutter,
            beat: this.eventAccentBeat,
            flash: this.eventAccentFlash,
            stutterPct: this.eventAccentStutterPct,
            beatPct: this.eventAccentBeatPct,
            flashPct: this.eventAccentFlashPct,
            lockStimSettings: this.lockStimSettings
        };
    }

    /** Packed event-accent strengths for the device (`ev`): stutter + 26 x beat + 676 x flash, each 0..25 %. */
    _eventAccentPack() {
        const st = this.eventAccentStutter ? clampInt(this.eventAccentStutterPct, 0, 25, 8) : 0;
        const transientsOn = Boolean(this.audioTransientAccent && this.audioCoupleMode !== 'off');
        const bt = (this.eventAccentBeat || transientsOn) ? clampInt(this.eventAccentBeatPct, 0, 25, 8) : 0;
        const fl = this.eventAccentFlash ? clampInt(this.eventAccentFlashPct, 0, 25, 5) : 0;
        return st + 26 * bt + 676 * fl;
    }

    /**
     * Everything that can currently change the output level over time, in plain words, so the user can see what is
     * active and switch it off. An empty list means the level is fixed.
     */
    getActiveLevelModulators(nowMs = Date.now()) {
        const out = [];
        const foc = this.hardwareBackend === 'focstim_v4';
        const liveBreath = Boolean(this.syncHarmony && (nowMs - (this._lastHarmonicTickMs || 0)) < 2500);
        const pm = this.powerModMode;
        if (pm === 'breath_surf' || pm === 'ramp_and_surf') {
            out.push(`Breath surf ±${this.powerModDepthSteps} (${liveBreath ? 'follows Harmonic Sync' : 'internal 10 s LFO'})`);
        }
        if (pm === 'session_ramp' || pm === 'ramp_and_surf') out.push('Session ramp');
        if (this.audioCoupleMode && this.audioCoupleMode !== 'off') {
            out.push(`Audio coupling: ${this.audioCoupleMode} ${Math.round((Number(this.audioCoupleDepth) || 0) * 100)}%`);
        }
        if (this.coupleBilateralPan) out.push('Bilateral ocular pan');
        if (this.cutOnFractionationDrop) out.push(`Fractionation drops (to ${this.fractionationFloorPct}%)`);
        if (foc) {
            if (this.focstimAntiHab) {
                if (Number(this.focstimRestSec) > 0) out.push(`Rests ${this.focstimRestSec}s every ~${this.focstimRestEverySec}s`);
                if (this.afterglowCycleEnabled && Number(this.focstimAfterglowM) > 0) out.push(`Afterglow valley every ${this.focstimAfterglowM} breaths`);
                if (this.peakAccentEnabled) out.push('Inhale crest');
            }
            if (this.focstimAdaptComp) out.push('Adaptation creep +0.5%/min');
            if (this.focstimEngine === 2 && this.receptorMode === 'dual_afferent_weave') out.push('Mode 5 isochronic pulse (part of the mode)');
        } else {
            if (this.antiHabituationRelief) out.push('Relief dips');
            if (this.afterglowCycleEnabled) out.push('Afterglow valleys');
            if (this.peakAccentEnabled) out.push('Peak accent');
        }
        if (this.eventAccentStutter) out.push(`Stutter accent +${this.eventAccentStutterPct}%`);
        if (this.eventAccentBeat) out.push(`Heartbeat/pendulum accent +${this.eventAccentBeatPct}%`);
        if (this.audioTransientAccent && this.audioCoupleMode !== 'off') out.push(`Audio transient accent +${this.eventAccentBeatPct}%`);
        if (this.eventAccentFlash) out.push(`Subliminal flash accent +${this.eventAccentFlashPct}%`);
        if (Number(this.orchestratorStageScale) < 0.999) out.push(`Trance Arc stage scale ${Math.round(this.orchestratorStageScale * 100)}%`);
        if (this.climaxActive && this.climaxStage !== 'off') out.push(`Climax: ${this.climaxStage}`);
        if (this._edgeActive) out.push(`Edge hold (${this._edgePhase})`);
        return out;
    }

    configureEdgeHold(opts = {}, persist = true) {
        if (opts && typeof opts === 'object') {
            if (opts.holdSec !== undefined) this.edgeHoldSec = clampInt(opts.holdSec, 5, 120, 20);
            if (opts.levelPct !== undefined) this.edgeLevelPct = clampInt(opts.levelPct, 30, 90, 60);
            if (opts.rebuildSec !== undefined) this.edgeRebuildSec = clampInt(opts.rebuildSec, 5, 90, 20);
        }
        if (persist && typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem('hypnostation_edge_hold', JSON.stringify({
                    holdSec: this.edgeHoldSec, levelPct: this.edgeLevelPct, rebuildSec: this.edgeRebuildSec
                }));
            } catch (_) {}
        }
        return this.getEdgeStatusSnapshot();
    }

    getEdgeStatusSnapshot(nowMs = Date.now()) {
        let remaining = 0;
        if (this._edgeActive) {
            const dur = (this._edgePhase === 'hold') ? this.edgeHoldSec : this.edgeRebuildSec;
            remaining = Math.max(0, Math.ceil(dur - (nowMs - this._edgePhaseStartMs) / 1000));
        }
        return {
            edgeActive: Boolean(this._edgeActive),
            edgePhase: this._edgeActive ? this._edgePhase : 'off',
            edgeRemainingSec: remaining,
            edgeCount: this._edgeCount,
            edgeHoldSec: this.edgeHoldSec,
            edgeLevelPct: this.edgeLevelPct,
            edgeRebuildSec: this.edgeRebuildSec
        };
    }

    /** Level multiplier applied while an edge hold is running (1 when idle). */
    _getEdgeScale(nowMs = Date.now()) {
        if (!this._edgeActive) return 1.0;
        const low = Math.max(0.30, Math.min(0.90, (Number(this.edgeLevelPct) || 60) / 100));
        const t = Math.max(0, (nowMs - this._edgePhaseStartMs) / 1000);
        if (this._edgePhase === 'hold') {
            const u = Math.min(1, t / 0.6);                      // ease down over 0.6 s (no abrupt cut)
            return this._edgeFromScale + (low - this._edgeFromScale) * (0.5 - 0.5 * Math.cos(Math.PI * u));
        }
        const u = Math.min(1, t / Math.max(1, Number(this.edgeRebuildSec) || 20));
        return low + (1.0 - low) * (0.5 - 0.5 * Math.cos(Math.PI * u));
    }

    /**
     * "I'm close": abandons any climax arc, switches to the strictly regular 20 /s rhythm (Mode 8, 20 /s variant --
     * the rate used clinically to delay ejaculation) at edgeLevelPct of the level, holds for edgeHoldSec, then
     * restores the previous mode and climbs back over edgeRebuildSec. Pressing again during a hold or rebuild
     * restarts the hold.
     */
    triggerEdgeHold(nowMs = Date.now()) {
        if (this.calibrationActive) return this.getEdgeStatusSnapshot(nowMs);
        if (this.climaxActive) this.stopClimaxEscalation(nowMs);      // restores the pre-climax mode first
        this._edgeFromScale = this._edgeActive ? this._getEdgeScale(nowMs) : 1.0;
        if (!this._edgeSnapshot) {
            // first press, or a press during the rebuild (when the previous mode has already been restored)
            this._edgeSnapshot = {
                receptorMode: this.receptorMode,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                m8v: this.focstimM8Variant
            };
        }
        this._edgeActive = true;
        this._edgeCount += 1;
        this._edgePhase = 'hold';
        this._edgePhaseStartMs = nowMs;
        this.focstimM8Variant = 2;
        if (this.receptorMode !== 'pudendal_dgn_reflex_wave') {
            this.setReceptorMode('pudendal_dgn_reflex_wave', true, nowMs, true);
        }
        this.updateTargetPowerModulation(nowMs);
        this.getSessionTelemetryRecorder().recordEvent('edge', {
            mode: this._edgeSnapshot?.receptorMode || this.receptorMode,
            climaxProfile: this.climaxProfile,
            climaxStage: 'edge_hold',
            edgeCount: this._edgeCount
        }, nowMs);
        if (this.neuralExplorer && this.neuralExplorer.isActive()) {
            this.neuralExplorer.recordExcitationEvent('edge', nowMs);
        }
        this._emitClimaxUpdate(nowMs);
        return this.getEdgeStatusSnapshot(nowMs);
    }

    _restoreEdgeMode(nowMs = Date.now()) {
        const snap = this._edgeSnapshot;
        this._edgeSnapshot = null;
        if (!snap) return;
        this.focstimM8Variant = snap.m8v;
        if (snap.receptorMode && snap.receptorMode !== this.receptorMode) {
            this.setReceptorMode(snap.receptorMode, false, nowMs, true);
        }
        if (snap.freqMinHz !== undefined) this.freqMinHz = snap.freqMinHz;
        if (snap.freqMaxHz !== undefined) this.freqMaxHz = snap.freqMaxHz;
    }

    /** Ends the hold early and starts the climb back now. */
    resumeFromEdgeHold(nowMs = Date.now()) {
        if (this._edgeActive && this._edgePhase === 'hold') {
            this._edgePhase = 'rebuild';
            this._edgePhaseStartMs = nowMs;
            this._restoreEdgeMode(nowMs);
            this.getSessionTelemetryRecorder().recordEvent('resume', {
                mode: this.receptorMode,
                climaxProfile: this.climaxProfile,
                climaxStage: 'edge_rebuild'
            }, nowMs);
            this._emitClimaxUpdate(nowMs);
        }
        return this.getEdgeStatusSnapshot(nowMs);
    }

    /** Ends an edge hold at once (stop, disarm, calibration, or a climax stage being started). */
    cancelEdgeHold(nowMs = Date.now()) {
        if (!this._edgeActive) return;
        this._restoreEdgeMode(nowMs);
        this._edgeActive = false;
        this._edgePhase = 'off';
        this._emitClimaxUpdate(nowMs);
    }

    _stepEdgeHold(nowMs = Date.now()) {
        if (!this._edgeActive) return;
        const t = (nowMs - this._edgePhaseStartMs) / 1000;
        if (this._edgePhase === 'hold' && t >= this.edgeHoldSec) {
            this.resumeFromEdgeHold(nowMs);
        } else if (this._edgePhase === 'rebuild' && t >= this.edgeRebuildSec) {
            this._edgeActive = false;
            this._edgePhase = 'off';
            this._emitClimaxUpdate(nowMs);
        }
    }

    /**
     * Applies a 1-click 3-Phase / 4-Phase Spatial Modulator focus preset.
     */
    applyFocStimSpatialPreset(presetId = 'equal_orbit') {
        const presets = {
            equal_orbit: {
                pan_shape: 'sine',
                pan_hold: 0.25,
                pan_slew: 6.0,
                pan_phase_deg: 0,
                pan_dwell_a: 1.0,
                pan_dwell_b: 1.0,
                pan_dwell_c: 1.0,
                pan_dwell_d: 1.0
            },
            ac_focus_fast_b: {
                // User Example 1: Sensation peaks on Ch. A and Ch. C for a longer duration than Ch. B while progressing through all 3
                pan_shape: 'plateau',
                pan_hold: 0.55,
                pan_slew: 9.0,
                pan_phase_deg: 0,
                pan_dwell_a: 2.5,
                pan_dwell_b: 0.45,
                pan_dwell_c: 2.5,
                pan_dwell_d: 1.0
            },
            a_anchor_fast_bc: {
                // User Example 2: Sensation peaks & holds on Ch. A while periodically cycling through B and C at a faster rate before returning to A
                pan_shape: 'plateau',
                pan_hold: 0.65,
                pan_slew: 12.0,
                pan_phase_deg: 0,
                pan_dwell_a: 3.5,
                pan_dwell_b: 0.55,
                pan_dwell_c: 0.55,
                pan_dwell_d: 0.55
            },
            posterior_bc_focus: {
                pan_shape: 'sine',
                pan_hold: 0.45,
                pan_slew: 7.0,
                pan_phase_deg: 120,
                pan_dwell_a: 0.6,
                pan_dwell_b: 2.2,
                pan_dwell_c: 2.2,
                pan_dwell_d: 2.2
            }
        };
        const chosen = presets[presetId] || presets.equal_orbit;
        if (this.focstimPan2dMode === 'off') {
            chosen.pan2d_mode = 'orbit';
        }
        return this.setFocStimEspSettings(chosen, true);
    }

    /**
     * Computes the FOC-Stim 2-D spatial pan (+x = right, +y = anterior), each in -1..1,
     * with full support for 3-Phase / 4-Phase Modulator Shape, Phase Offset, Slew Rate, and Per-Electrode Dwell Weights (A, B, C, D).
     */
    _computeFocStimPan2d(nowMs, breathWave) {
        const r = Math.max(0, Math.min(1, Number(this.focstimPanRadius) ?? 0.85));
        const lastMs = this._panOrbitLastMs || nowMs;
        const dtSec = Math.max(0.005, Math.min(1.0, (nowMs - lastMs) / 1000));
        this._panOrbitLastMs = nowMs;

        const topo = this.focstimManager ? (Number(this.focstimManager.topology) || 1) : 1;
        const is4p = topo >= 3;
        const nElec = is4p ? 4 : 3;
        // Canonical electrode unit vectors matching kPos3 / kPos4 in esp32_s3_focstim_hybrid_firmware.cpp
        const kPos3 = [[0.0, 1.0], [-0.8660254, -0.5], [0.8660254, -0.5]];
        const kPos4 = [[-0.7071068, 0.7071068], [0.7071068, 0.7071068], [-0.7071068, -0.7071068], [0.7071068, -0.7071068]];
        const posTable = is4p ? kPos4 : kPos3;

        const phaseDeg = Number(this.focstimPanPhaseDeg) || 0;
        const phaseRad = (phaseDeg * Math.PI) / 180.0;
        const phaseShift01 = ((phaseDeg / 360.0) % 1.0 + 1.0) % 1.0;

        let targetX = 0;
        let targetY = 0;

        const evalModulatorCycle = (rawCycle01) => {
            let u = ((rawCycle01 + phaseShift01) % 1.0 + 1.0) % 1.0;
            const shape = this.focstimPanShape || 'sine';
            if (shape === 'pendulum') {
                u = (u < 0.5) ? (u * 2.0) : (2.0 - u * 2.0);
                u = Math.max(0.0, Math.min(0.999999, u));
            }

            // Per-electrode relative dwell weights [A, B, C, (D)]
            const rawDwells = is4p
                ? [
                    Math.max(0.1, Number(this.focstimPanDwellA) || 1.0),
                    Math.max(0.1, Number(this.focstimPanDwellB) || 1.0),
                    Math.max(0.1, Number(this.focstimPanDwellC) || 1.0),
                    Math.max(0.1, Number(this.focstimPanDwellD) || 1.0)
                ]
                : [
                    Math.max(0.1, Number(this.focstimPanDwellA) || 1.0),
                    Math.max(0.1, Number(this.focstimPanDwellB) || 1.0),
                    Math.max(0.1, Number(this.focstimPanDwellC) || 1.0)
                ];
            const sumDwell = rawDwells.reduce((acc, v) => acc + v, 0) || nElec;
            const shares = rawDwells.map(v => v / sumDwell);

            let cum = 0.0;
            let segIdx = 0;
            let s = 0.0;
            for (let c = 0; c < nElec; c++) {
                const nextCum = cum + shares[c];
                if (u < nextCum || c === nElec - 1) {
                    segIdx = c;
                    s = Math.max(0.0, Math.min(1.0, (u - cum) / Math.max(1e-5, shares[c])));
                    break;
                }
                cum = nextCum;
            }
            const prevIdx = (segIdx + nElec - 1) % nElec;
            const nextIdx = (segIdx + 1) % nElec;
            const hold = Math.max(0.0, Math.min(0.85, Number(this.focstimPanHold) ?? 0.35));
            const rampFrac = Math.max(0.05, 0.5 * (1.0 - hold));

            // Center each electrode's segment on its Voronoi region [-0.5 .. +0.5] around posTable[segIdx]
            // so 100% of segment segIdx stays focused on Electrode segIdx while maintaining C0/C1 continuity at boundaries.
            let signedOffset = 0.0; // -0.5 (midpoint from prevIdx) -> 0.0 (peak of segIdx) -> +0.5 (midpoint to nextIdx)
            if (s < rampFrac) {
                const uIn = s / rampFrac; // 0..1
                if (shape === 'plateau') {
                    signedOffset = -0.5 * (0.5 + 0.5 * Math.cos(Math.PI * uIn));
                } else if (shape === 'surge') {
                    signedOffset = -0.5 * Math.pow(1.0 - uIn, 2.4);
                } else if (shape === 'triangle' || shape === 'pendulum') {
                    signedOffset = -0.5 * (1.0 - uIn);
                } else {
                    signedOffset = -0.5 * Math.cos(0.5 * Math.PI * uIn);
                }
            } else if (s > 1.0 - rampFrac) {
                const uOut = (s - (1.0 - rampFrac)) / rampFrac; // 0..1
                if (shape === 'plateau') {
                    signedOffset = 0.5 * (0.5 - 0.5 * Math.cos(Math.PI * uOut));
                } else if (shape === 'surge') {
                    signedOffset = 0.5 * Math.pow(uOut, 2.0);
                } else if (shape === 'triangle' || shape === 'pendulum') {
                    signedOffset = 0.5 * uOut;
                } else {
                    signedOffset = 0.5 * Math.sin(0.5 * Math.PI * uOut);
                }
            } else {
                signedOffset = 0.0;
            }

            const pCur = posTable[segIdx];
            const pNeighbor = signedOffset < 0 ? posTable[prevIdx] : posTable[nextIdx];
            const angCur = Math.atan2(pCur[1], pCur[0]);
            const angNeighbor = Math.atan2(pNeighbor[1], pNeighbor[0]);
            let dAng = angNeighbor - angCur;
            while (dAng > Math.PI) dAng -= 2 * Math.PI;
            while (dAng < -Math.PI) dAng += 2 * Math.PI;
            const ang = angCur + dAng * Math.abs(signedOffset);
            return {
                x: r * Math.cos(ang),
                y: r * Math.sin(ang)
            };
        };

        switch (this.focstimPan2dMode) {
            case 'manual': {
                const mx = Number(this.focstimPanManualX) || 0;
                const my = Number(this.focstimPanManualY) || 0;
                const c = Math.cos(phaseRad);
                const s = Math.sin(phaseRad);
                targetX = mx * c - my * s;
                targetY = mx * s + my * c;
                break;
            }
            case 'ocular': {
                const ox = (Number(this._ocularPanX) || 0) * r;
                const oy = (Number(this._ocularPanY) || 0) * r;
                const c = Math.cos(phaseRad);
                const s = Math.sin(phaseRad);
                targetX = ox * c - oy * s;
                targetY = ox * s + oy * c;
                break;
            }
            case 'orbit': {
                const hz = Math.max(0.05, Math.min(2.0, Number(this.focstimPanOrbitHz) || 0.20));
                this._panOrbitPhase01 = (this._panOrbitPhase01 + dtSec * hz) % 1.0;
                this._panOrbitPhaseRad = this._panOrbitPhase01 * 2 * Math.PI;
                const pt = evalModulatorCycle(this._panOrbitPhase01);
                targetX = pt.x;
                targetY = pt.y;
                break;
            }
            case 'breath': {
                const hasLiveExt = Boolean(this.syncHarmony && (nowMs - (this._lastHarmonicTickMs || 0)) < 2500);
                const elapsedSec = Math.max(0, (nowMs - (this._startTimeMs || nowMs)) / 1000);
                const breathCycle01 = hasLiveExt
                    ? Math.max(0, Math.min(1, Number(this._breathProgress) || 0))
                    : ((elapsedSec * 0.10) % 1.0);
                void breathWave;
                const pt = evalModulatorCycle(breathCycle01);
                targetX = pt.x;
                targetY = pt.y;
                break;
            }
            default:
                targetX = 0;
                targetY = 0;
                break;
        }

        targetX = Math.max(-1, Math.min(1, targetX));
        targetY = Math.max(-1, Math.min(1, targetY));

        // Apply 2-D Spatial Slew Limiter (pan_slew in units/sec)
        if (this.focstimPan2dMode === 'off') {
            this._livePan2dX = 0;
            this._livePan2dY = 0;
        } else {
            const slewRate = Math.max(0.5, Math.min(20.0, Number(this.focstimPanSlew) || 6.0));
            const maxStep = slewRate * dtSec;
            const dx = targetX - (Number(this._livePan2dX) || 0);
            const dy = targetY - (Number(this._livePan2dY) || 0);
            const dist = Math.hypot(dx, dy);
            if (dist > maxStep && dist > 1e-5) {
                this._livePan2dX = Math.max(-1, Math.min(1, this._livePan2dX + (dx / dist) * maxStep));
                this._livePan2dY = Math.max(-1, Math.min(1, this._livePan2dY + (dy / dist) * maxStep));
            } else {
                this._livePan2dX = targetX;
                this._livePan2dY = targetY;
            }
        }

        // Update live per-electrode focus percentages [A%, B%, C%, D%] for UI visualization
        const weights = computeFocStimPan2dElectrodeWeights(topo >= 2 ? topo : 2, this._livePan2dX, this._livePan2dY);
        this._liveElectrodeFocusPct = weights.map((w, idx) => (idx < nElec ? Math.round(w * 100) : 0));
        let bestIdx = 0;
        let bestVal = -1;
        for (let c = 0; c < nElec; c++) {
            if (weights[c] > bestVal) {
                bestVal = weights[c];
                bestIdx = c;
            }
        }
        this._liveFocusedElectrodeIndex = bestIdx;

        return {
            x: Number(this._livePan2dX.toFixed(3)),
            y: Number(this._livePan2dY.toFixed(3))
        };
    }

    /**
     * Exports a serializable snapshot of all Coyote synthesis, pattern switching, power modulation,
     * and cross-engine coupling settings (intentionally excluding armed state for hardware safety).
     */
    exportPresetSettings() {
        return {
            channel_a_only: this.gatekeeper ? Boolean(this.gatekeeper.channelAOnly) : true,
            channel_b_mode: this.channelBMode || "complementary_split",
            receptor_mode_b: this.receptorModeB || "hypogastric_sympathetic_throb",
            freq_min_hz_b: this.freqMinHzB,
            freq_max_hz_b: this.freqMaxHzB,
            steady_floor_pct_b: this.steadyFloorPctB,
            steady_ceiling_pct_b: this.steadyCeilingPctB,
            freq_balance_b: this.freqBalanceB,
            int_balance_b: this.intBalanceB,
            receptor_mode: this.receptorMode,
            freq_min_hz: this.freqMinHz,
            freq_max_hz: this.freqMaxHz,
            steady_floor_pct: this.steadyFloorPct,
            steady_ceiling_pct: this.steadyCeilingPct,
            micro_variation: this.microVariationDepth,
            anti_habituation_relief: Boolean(this.antiHabituationRelief),
            relief_cycles: this.reliefEveryNCycles,
            peak_accent: Boolean(this.peakAccentEnabled),
            acr_velocity_lead: Boolean(this.acrVelocityLeadEnabled),
            stochastic_resonance: Boolean(this.stochasticResonanceEnabled),
            afterglow_cycle: Boolean(this.afterglowCycleEnabled),
            afterglow_cycles: this.afterglowEveryNCycles,
            pattern_switch_mode: this.patternSwitchMode,
            pattern_switch_cycles: this.patternSwitchEveryNCycles,
            pattern_switch_sec: this.patternSwitchIntervalSec,
            pattern_rotation_pool: [...this.patternRotationPool],
            power_mod_mode: this.powerModMode,
            power_mod_depth: this.powerModDepthSteps,
            power_mod_ramp_start_pct: this.powerModRampStartPct,
            power_mod_ramp_min: this.powerModRampDurationMin,
            sync_harmony: Boolean(this.syncHarmony),
            breath_phase_offset_deg: this.breathPhaseOffsetDeg,
            iso_sensation_balance: Boolean(this.isoSensationBalanceEnabled),
            freq_balance_a: this.freqBalanceA,
            int_balance_a: this.intBalanceA,
            audio_couple_mode: this.audioCoupleMode,
            audio_couple_depth: this.audioCoupleDepth,
            audio_transient_accent: Boolean(this.audioTransientAccent),
            couple_bilateral: Boolean(this.coupleBilateralPan),
            cut_on_drop: Boolean(this.cutOnFractionationDrop),
            fractionation_floor_pct: this.fractionationFloorPct,
            focstim_topology: this.focstimManager ? this.focstimManager.topology : 1,
            focstim_engine: this.focstimEngine,
            focstim_texture: this.focstimTexture,
            focstim_character: this.focstimCharacter,
            focstim_pulse_floor: this.focstimPulseFloor,
            focstim_pan2d_mode: this.focstimPan2dMode,
            focstim_pan_manual_x: this.focstimPanManualX,
            focstim_pan_manual_y: this.focstimPanManualY,
            focstim_pan_radius: this.focstimPanRadius,
            focstim_pan_orbit_hz: this.focstimPanOrbitHz,
            focstim_pan_shape: this.focstimPanShape,
            focstim_pan_hold: this.focstimPanHold,
            focstim_pan_phase_deg: this.focstimPanPhaseDeg,
            focstim_pan_slew: this.focstimPanSlew,
            focstim_pan_dwell_a: this.focstimPanDwellA,
            focstim_pan_dwell_b: this.focstimPanDwellB,
            focstim_pan_dwell_c: this.focstimPanDwellC,
            focstim_pan_dwell_d: this.focstimPanDwellD,
            focstim_m8v: this.focstimM8Variant,
            focstim_adapt_comp: Boolean(this.focstimAdaptComp),
            focstim_climax_reserve_pct: Number(this.focstimClimaxReservePct) || 0,
            focstim_dose_guard_en: Boolean(this.focstimDoseGuardEn),
            focstim_afterglow_m: this.focstimAfterglowM,
            focstim_relief_n: this.focstimReliefN,
            focstim_landing_pct: this.focstimLandingPct,
            focstim_anti_hab: Boolean(this.focstimAntiHab),
            focstim_rest_s: this.focstimRestSec,
            focstim_rest_every_s: this.focstimRestEverySec,
            focstim_spatial_mode: this.focstimSpatialMode,
            focstim_climax_profile: this.climaxProfile,
            focstim_carrier_ellip: this.focstimCarrierEllip,
            focstim_carrier_hand: this.focstimCarrierHand,
            focstim_center_balance: this.focstimCenterBalance,
            focstim_scrotum_b_cap: this.focstimScrotumBCap,
            focstim_tip_lock_en: Boolean(this.focstimTipLockEn),
            focstim_peel_guard_en: Boolean(this.focstimPeelGuardEn)
        };
    }

    /**
     * Applies a Coyote preset object (or raw settings object) with a smooth 1.8s cosine crossfade
     * if the receptor mode changes. Never auto-arms hardware voltage.
     */
    configure(opts, nowMs = Date.now()) {
        return this.applyPresetSettings(opts, nowMs);
    }

    applyPresetSettings(presetOrSettings, nowMs = Date.now()) {
        if (!presetOrSettings || typeof presetOrSettings !== 'object') return false;
        const s = presetOrSettings.settings && typeof presetOrSettings.settings === 'object'
            ? presetOrSettings.settings
            : presetOrSettings;

        if (s.channel_a_only !== undefined && this.gatekeeper) {
            this.gatekeeper.setChannelAOnly(Boolean(s.channel_a_only));
        }
        if (s.channel_b_mode && COYOTE_DUAL_CHANNEL_MODES.some(m => m.id === s.channel_b_mode)) {
            this.channelBMode = s.channel_b_mode;
        }
        if (s.receptor_mode_b) {
            this.setReceptorModeB(s.receptor_mode_b, false, nowMs);
        }
        if (s.freq_min_hz_b !== undefined) this.freqMinHzB = clampInt(s.freq_min_hz_b, 10, 190, 10);
        if (s.freq_max_hz_b !== undefined) this.freqMaxHzB = clampInt(s.freq_max_hz_b, 15, 200, 24);
        if (this.freqMaxHzB < this.freqMinHzB + 4) {
            this.freqMaxHzB = Math.min(200, this.freqMinHzB + 4);
        }
        if (s.steady_floor_pct_b !== undefined) this.steadyFloorPctB = clampInt(s.steady_floor_pct_b, 20, 95, 78);
        if (s.steady_ceiling_pct_b !== undefined) this.steadyCeilingPctB = clampInt(s.steady_ceiling_pct_b, 30, 100, 96);
        if (this.steadyCeilingPctB < this.steadyFloorPctB + 2) {
            this.steadyCeilingPctB = Math.min(100, this.steadyFloorPctB + 2);
        }
        if (s.receptor_mode) {
            this.setReceptorMode(s.receptor_mode, false, nowMs, true);
        }
        if (s.freq_min_hz !== undefined) this.freqMinHz = clampInt(s.freq_min_hz, 10, 190, 36);
        if (s.freq_max_hz !== undefined) this.freqMaxHz = clampInt(s.freq_max_hz, 15, 200, 74);
        if (this.freqMaxHz < this.freqMinHz + 4) {
            this.freqMaxHz = Math.min(200, this.freqMinHz + 4);
        }
        if (s.steady_floor_pct !== undefined) this.steadyFloorPct = clampInt(s.steady_floor_pct, 20, 95, 78);
        if (s.steady_ceiling_pct !== undefined) this.steadyCeilingPct = clampInt(s.steady_ceiling_pct, 30, 100, 96);
        if (this.steadyCeilingPct < this.steadyFloorPct + 2) {
            this.steadyCeilingPct = Math.min(100, this.steadyFloorPct + 2);
        }
        if (s.micro_variation !== undefined) {
            this.microVariationDepth = Math.max(0, Math.min(0.45, Number(s.micro_variation) || 0.22));
        }
        if (s.anti_habituation_relief !== undefined) this.antiHabituationRelief = Boolean(s.anti_habituation_relief);
        if (s.relief_cycles !== undefined) this.reliefEveryNCycles = clampInt(s.relief_cycles, 1, 20, 3);
        if (s.peak_accent !== undefined) this.peakAccentEnabled = Boolean(s.peak_accent);
        if (s.acr_velocity_lead !== undefined) this.acrVelocityLeadEnabled = Boolean(s.acr_velocity_lead);
        if (s.stochastic_resonance !== undefined) this.stochasticResonanceEnabled = Boolean(s.stochastic_resonance);
        if (s.afterglow_cycle !== undefined) this.afterglowCycleEnabled = Boolean(s.afterglow_cycle);
        if (s.afterglow_cycles !== undefined) this.afterglowEveryNCycles = clampInt(s.afterglow_cycles, 2, 20, 5);
        if (s.pattern_switch_mode) this.patternSwitchMode = String(s.pattern_switch_mode);
        if (s.pattern_switch_cycles !== undefined) this.patternSwitchEveryNCycles = clampInt(s.pattern_switch_cycles, 1, 20, 3);
        if (s.pattern_switch_sec !== undefined) this.patternSwitchIntervalSec = clampInt(s.pattern_switch_sec, 10, 300, 30);
        if (Array.isArray(s.pattern_rotation_pool) && s.pattern_rotation_pool.length > 0) {
            this.setPatternRotationPool(s.pattern_rotation_pool);
        }
        if (s.power_mod_mode) this.powerModMode = String(s.power_mod_mode);
        if (s.power_mod_depth !== undefined) this.powerModDepthSteps = clampInt(s.power_mod_depth, 1, 60, 3);
        if (s.power_mod_ramp_start_pct !== undefined) this.powerModRampStartPct = clampInt(s.power_mod_ramp_start_pct, 35, 95, 70);
        if (s.power_mod_ramp_min !== undefined) {
            this.powerModRampDurationMin = Math.max(0.5, Math.min(30, Number(s.power_mod_ramp_min) || 6));
        }
        if (s.sync_harmony !== undefined) this.syncHarmony = Boolean(s.sync_harmony);
        const phaseDeg = s.breath_phase_offset_deg !== undefined ? s.breath_phase_offset_deg : s.breathPhaseOffsetDeg;
        if (phaseDeg !== undefined) {
            this.breathPhaseOffsetDeg = clampInt(phaseDeg, -60, 60, 0);
        }
        const isoBal = s.iso_sensation_balance !== undefined ? s.iso_sensation_balance : s.isoSensationBalanceEnabled;
        if (isoBal !== undefined) {
            this.isoSensationBalanceEnabled = Boolean(isoBal);
        }
        const fBal = s.freq_balance_a !== undefined ? s.freq_balance_a : s.freqBalanceA;
        const iBal = s.int_balance_a !== undefined ? s.int_balance_a : s.intBalanceA;
        const fBalB = s.freq_balance_b !== undefined ? s.freq_balance_b : s.freqBalanceB;
        const iBalB = s.int_balance_b !== undefined ? s.int_balance_b : s.intBalanceB;
        if (fBal !== undefined || iBal !== undefined || fBalB !== undefined || iBalB !== undefined) {
            this.setHardwareBalance(
                fBal !== undefined ? fBal : this.freqBalanceA,
                iBal !== undefined ? iBal : this.intBalanceA,
                fBalB !== undefined ? fBalB : this.freqBalanceB,
                iBalB !== undefined ? iBalB : this.intBalanceB,
                nowMs
            );
        }
        const audMode = s.audio_couple_mode !== undefined ? s.audio_couple_mode : s.audioCoupleMode;
        if (audMode !== undefined) {
            this.audioCoupleMode = String(audMode || 'off');
            if (this.audioCoupleMode !== 'off') {
                const f = getSharedAudioEnvelopeFollower();
                if (f && !f.running) f.start(nowMs);
            }
        }
        const audDepth = s.audio_couple_depth !== undefined ? s.audio_couple_depth : s.audioCoupleDepth;
        if (audDepth !== undefined) {
            this.audioCoupleDepth = Math.max(0.04, Math.min(0.35, Number(audDepth) || 0.16));
        }
        const audTrans = s.audio_transient_accent !== undefined ? s.audio_transient_accent : s.audioTransientAccent;
        if (audTrans !== undefined) {
            this.audioTransientAccent = Boolean(audTrans);
        }
        if (s.couple_bilateral !== undefined) this.coupleBilateralPan = Boolean(s.couple_bilateral);
        if (s.cut_on_drop !== undefined) this.cutOnFractionationDrop = Boolean(s.cut_on_drop);
        if (s.fractionation_floor_pct !== undefined) {
            this.setFractionationFloorPct(s.fractionation_floor_pct);
        }
        if (s.focstim_topology !== undefined && this.focstimManager) {
            this.focstimManager.setTopology(s.focstim_topology);
        }
        const espPatch = {};
        if (s.focstim_engine !== undefined) espPatch.engine = s.focstim_engine;
        if (s.focstim_texture !== undefined) espPatch.texture = s.focstim_texture;
        if (s.focstim_character !== undefined) espPatch.character = s.focstim_character;
        if (s.focstim_pulse_floor !== undefined) espPatch.pulse_floor = s.focstim_pulse_floor;
        if (s.focstim_pan2d_mode !== undefined) espPatch.pan2d_mode = s.focstim_pan2d_mode;
        if (s.focstim_pan_manual_x !== undefined) espPatch.pan_manual_x = s.focstim_pan_manual_x;
        if (s.focstim_pan_manual_y !== undefined) espPatch.pan_manual_y = s.focstim_pan_manual_y;
        if (s.focstim_pan_radius !== undefined) espPatch.pan_radius = s.focstim_pan_radius;
        if (s.focstim_pan_orbit_hz !== undefined) espPatch.pan_orbit_hz = s.focstim_pan_orbit_hz;
        if (s.focstim_pan_shape !== undefined) espPatch.pan_shape = s.focstim_pan_shape;
        if (s.focstim_pan_hold !== undefined) espPatch.pan_hold = s.focstim_pan_hold;
        if (s.focstim_pan_phase_deg !== undefined) espPatch.pan_phase_deg = s.focstim_pan_phase_deg;
        if (s.focstim_pan_slew !== undefined) espPatch.pan_slew = s.focstim_pan_slew;
        if (s.focstim_pan_dwell_a !== undefined) espPatch.pan_dwell_a = s.focstim_pan_dwell_a;
        if (s.focstim_pan_dwell_b !== undefined) espPatch.pan_dwell_b = s.focstim_pan_dwell_b;
        if (s.focstim_pan_dwell_c !== undefined) espPatch.pan_dwell_c = s.focstim_pan_dwell_c;
        if (s.focstim_pan_dwell_d !== undefined) espPatch.pan_dwell_d = s.focstim_pan_dwell_d;
        if (s.focstim_m8v !== undefined) espPatch.m8v = s.focstim_m8v;
        if (s.focstim_adapt_comp !== undefined) espPatch.adapt_comp = s.focstim_adapt_comp;
        if (s.focstim_climax_reserve_pct !== undefined) espPatch.climax_reserve_pct = s.focstim_climax_reserve_pct;
        if (s.focstim_dose_guard_en !== undefined) espPatch.dose_guard_en = s.focstim_dose_guard_en;
        if (s.focstim_afterglow_m !== undefined) espPatch.afterglow_m = s.focstim_afterglow_m;
        if (s.focstim_relief_n !== undefined) espPatch.relief_n = s.focstim_relief_n;
        if (s.focstim_landing_pct !== undefined) espPatch.landing_pct = s.focstim_landing_pct;
        if (s.focstim_anti_hab !== undefined) espPatch.anti_hab = s.focstim_anti_hab;
        if (s.focstim_rest_s !== undefined) espPatch.rest_s = s.focstim_rest_s;
        if (s.focstim_rest_every_s !== undefined) espPatch.rest_every_s = s.focstim_rest_every_s;
        if (s.focstim_spatial_mode !== undefined) espPatch.spatial_mode = s.focstim_spatial_mode;
        if (s.focstim_climax_profile !== undefined) espPatch.climax_profile = s.focstim_climax_profile;
        if (s.focstim_carrier_ellip !== undefined) espPatch.carrier_ellip = s.focstim_carrier_ellip;
        if (s.focstim_carrier_hand !== undefined) espPatch.carrier_hand = s.focstim_carrier_hand;
        if (s.focstim_center_balance !== undefined) espPatch.center_balance = s.focstim_center_balance;
        if (s.focstim_scrotum_b_cap !== undefined) espPatch.scrotum_b_cap = s.focstim_scrotum_b_cap;
        if (s.focstim_tip_lock_en !== undefined) espPatch.tip_lock_en = s.focstim_tip_lock_en;
        if (s.focstim_peel_guard_en !== undefined) espPatch.peel_guard_en = s.focstim_peel_guard_en;
        if (Object.keys(espPatch).length > 0) {
            this.setFocStimEspSettings(espPatch);
        }
        this.updateTargetPowerModulation(nowMs);
        return true;
    }

    /**
     * Configures the Fractionation Floor percentage (0..95% of target power level) and syncs with the safety gatekeeper.
     */
    setFractionationFloorPct(pct) {
        this.fractionationFloorPct = clampInt(pct, 0, 95, 65);
        if (this.gatekeeper && typeof this.gatekeeper.setFractionationFloorPct === "function") {
            this.gatekeeper.setFractionationFloorPct(this.fractionationFloorPct);
        }
        return this.fractionationFloorPct;
    }

    /**
     * Hook called by fractionationEffect on blackout drop entry/recovery.
     */
    setFractionationDropState(inDrop, nowMs = Date.now()) {
        try {
            const f = getSharedAudioEnvelopeFollower();
            if (f && typeof f.setMutedOrInDrop === "function") f.setMutedOrInDrop(Boolean(inDrop));
        } catch (e) { void e; }
        if (!this.gatekeeper) return;
        if (this.cutOnFractionationDrop) {
            if (typeof this.gatekeeper.setFractionationFloorPct === "function") {
                this.gatekeeper.setFractionationFloorPct(this.fractionationFloorPct);
            }
            this.gatekeeper.setFractionationDrop(Boolean(inDrop), nowMs);
            if (this.focstimManager && this.focstimManager.isConnected()) {
                this.focstimManager.triggerImmediateDropCut(Boolean(inDrop), this._buildFocStimStateSnapshot(nowMs, Boolean(inDrop))).catch(() => {});
            }
        } else if (!inDrop && this.gatekeeper.inFractionationDrop) {
            this.gatekeeper.setFractionationDrop(false, nowMs);
            if (this.focstimManager && this.focstimManager.isConnected()) {
                this.focstimManager.triggerImmediateDropCut(false, this._buildFocStimStateSnapshot(nowMs, false)).catch(() => {});
            }
        }
    }

    /**
     * Alias for setFractionationDropState used by standalone studio controllers.
     */
    onFractionationDrop(inDrop, nowMs = Date.now()) {
        this.setFractionationDropState(inDrop, nowMs);
    }

    /**
     * Alias for onHarmonicPhaseTick(cycleProgress, inhaleRatio, breathWave) with flexible argument order.
     */
    modulateWithBreath(breathWave, cycleProgress = 0, inhaleRatio = 0.40, periodSec = undefined) {
        this.onHarmonicPhaseTick(cycleProgress, inhaleRatio, breathWave, periodSec);
    }

    // ==================== MULTI-MODE TARGET POWER CALIBRATION ASSISTANT ====================

    _initDefaultCalibrationRecords() {
        this.calibrationRecords = COYOTE_CALIBRATION_STAGES.map(st => ({
            stageId: st.id,
            stageIndex: st.index,
            shortLabel: st.shortLabel,
            title: st.title,
            receptorMode: st.receptorMode,
            referenceFreqHz: st.referenceFreqHz,
            weight: st.weight,
            sensoryThresholdA: null,
            comfortPeakA: null,
            maxAcceptableA: null,
            focstimMaDet: null,      // FOC-Stim: reference-tone mA at each mark (700 Hz, stage burst rate)
            focstimMaComf: null,
            focstimMaMax: null,
            lockedAt: null
        }));
    }

    _stopCalibrationAutoRamp() {
        this.calibrationAutoRampActive = false;
        if (this._calibrationAutoRampTimer) {
            clearInterval(this._calibrationAutoRampTimer);
            this._calibrationAutoRampTimer = null;
        }
    }

    _emitCalibrationUpdate() {
        if (typeof this.onCalibrationUpdate === 'function') {
            try {
                this.onCalibrationUpdate(this.getCalibrationStatusSnapshot());
            } catch (err) {
                void err;
            }
        }
    }

    getCalibrationStatusSnapshot() {
        const currentStage = COYOTE_CALIBRATION_STAGES[this.calibrationStageIndex] || COYOTE_CALIBRATION_STAGES[0];
        const lockedCount = (this.calibrationRecords || []).filter(r => r && Number(r.comfortPeakA) > 0).length;
        return {
            calibrationActive: Boolean(this.calibrationActive),
            calibrationCompleted: Boolean(this.calibrationCompleted),
            calibrationStageIndex: this.calibrationStageIndex,
            totalStages: COYOTE_CALIBRATION_STAGES.length,
            lockedStagesCount: lockedCount,
            currentStage,
            calibrationStageStrengthA: this.calibrationStageStrengthA,
            calibrationAutoRampActive: Boolean(this.calibrationAutoRampActive),
            calibrationScanMaxLimitA: this.calibrationScanMaxLimitA,
            calibrationRecords: (this.calibrationRecords || []).map(r => ({ ...r })),
            calibrationResult: this.calibrationResult ? { ...this.calibrationResult } : null
        };
    }

    /**
     * Starts the 3-Stage Multi-Mode Target Power Calibration Assistant.
     * - Saves a full snapshot of the user's synthesis & gatekeeper settings.
     * - Connects to Virtual Sandbox if disconnected so telemetry & slewing work out of the box.
     * - Unlocks the ceiling up to calibrationScanMaxLimitA (default 120) during calibration.
     * - Resets Channel A power to 0, arms Channel A, locks normal synthesis controls,
     *   and switches to Stage 1 (15 Hz Hypogastric Sympathetic Throb reference mode).
     */
    startCalibrationWizard(options = {}, nowMs = Date.now()) {
        this._stopCalibrationAutoRamp();
        if (this.climaxActive) this.stopClimaxEscalation(nowMs);
        this.cancelEdgeHold(nowMs);

        if (!this.calibrationActive) {
            this._preCalibrationSnapshot = {
                receptorMode: this.receptorMode,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                steadyFloorPct: this.steadyFloorPct,
                steadyCeilingPct: this.steadyCeilingPct,
                microVariationDepth: this.microVariationDepth,
                antiHabituationRelief: this.antiHabituationRelief,
                peakAccentEnabled: this.peakAccentEnabled,
                acrVelocityLeadEnabled: this.acrVelocityLeadEnabled,
                stochasticResonanceEnabled: this.stochasticResonanceEnabled,
                afterglowCycleEnabled: this.afterglowCycleEnabled,
                patternSwitchMode: this.patternSwitchMode,
                powerModMode: this.powerModMode,
                powerModDepthSteps: this.powerModDepthSteps,
                powerModRampStartPct: this.powerModRampStartPct,
                breathPhaseOffsetDeg: this.breathPhaseOffsetDeg,
                isoSensationBalanceEnabled: this.isoSensationBalanceEnabled,
                freqBalanceA: this.freqBalanceA,
                intBalanceA: this.intBalanceA,
                audioCoupleMode: this.audioCoupleMode,
                audioCoupleDepth: this.audioCoupleDepth,
                audioTransientAccent: this.audioTransientAccent,
                coupleBilateralPan: this.coupleBilateralPan,
                cutOnFractionationDrop: this.cutOnFractionationDrop,
                fractionationFloorPct: this.fractionationFloorPct,
                userLimitA: this.gatekeeper ? this.gatekeeper.userLimitA : 35,
                limitLocked: this.gatekeeper ? this.gatekeeper.limitLocked : true,
                baseTargetStrengthA: this.baseTargetStrengthA
            };
        }

        const defaultScanMax = this.hardwareBackend === 'focstim_v4' ? 200 : 120;
        if (options.scanMaxLimitA !== undefined) {
            this.calibrationScanMaxLimitA = clampInt(options.scanMaxLimitA, 20, 200, defaultScanMax);
        } else {
            const currentLim = this.gatekeeper ? this.gatekeeper.userLimitA : 35;
            this.calibrationScanMaxLimitA = Math.max(defaultScanMax, currentLim);
        }

        this._initDefaultCalibrationRecords();
        this.calibrationActive = true;
        this.calibrationCompleted = false;
        this.calibrationStageIndex = 0;
        this.calibrationStageStrengthA = 0;

        if (this.deviceManager && !this.deviceManager.isConnected()) {
            this.deviceManager.connectVirtualSandbox();
        }

        if (this.gatekeeper) {
            this.gatekeeper.setLimitLocked(false);
            this.gatekeeper.setUserLimit('A', this.calibrationScanMaxLimitA);
            this.gatekeeper.setTargetStrength('A', 0);
            this.gatekeeper.currentStrengthA = 0;
            this.gatekeeper.setArmed(true, nowMs);
        }

        this._applyCalibrationStageParams(0, nowMs);

        if (!this.running) {
            this.start(nowMs);
        }

        this._emitCalibrationUpdate();
        if (this.deviceManager) {
            this.deviceManager._emitStatus();
        }
        return this.getCalibrationStatusSnapshot();
    }

    _applyCalibrationStageParams(stageIdx, nowMs = Date.now()) {
        this._stopCalibrationAutoRamp();
        const st = COYOTE_CALIBRATION_STAGES[stageIdx] || COYOTE_CALIBRATION_STAGES[0];
        this.calibrationStageIndex = st.index;
        this.calibrationStageStrengthA = 0;
        this.baseTargetStrengthA = 0;
        this.modulatedTargetStrengthA = 0;
        this._prevReceptorMode = null;
        this._crossfadeStartMs = 0;
        this.receptorMode = st.receptorMode;
        this.freqMinHz = st.freqMinHz;
        this.freqMaxHz = st.freqMaxHz;

        if (this.gatekeeper) {
            this.gatekeeper.setTargetStrength('A', 0);
            this.gatekeeper.currentStrengthA = 0;
            if (typeof this.gatekeeper.resetTransmittedStrengthTracking === 'function') {
                this.gatekeeper.resetTransmittedStrengthTracking();
            }
        }
        this._syncFocStimKnob(nowMs, true);
        if (this.deviceManager && this.deviceManager.isConnected() && this.running) {
            this.deviceManager.dispatchSynthesizedFrame({
                freqHzA: [st.referenceFreqHz || 33, st.referenceFreqHz || 33, st.referenceFreqHz || 33, st.referenceFreqHz || 33],
                intA: [90, 92, 92, 90],
                calibrationActive: true,
                calibrationStageIndex: this.calibrationStageIndex
            }, nowMs).catch(() => {});
        }
        if (this.hardwareBackend === 'focstim_v4' && this.focstimManager && this.focstimManager.isConnected() && this.running) {
            this._runSynthesisTick(nowMs).catch(() => {});
        }
    }

    /**
     * Jumps to a specific calibration stage (0, 1, or 2), resetting stage power to 0 for safety.
     */
    selectCalibrationStage(stageIdx, nowMs = Date.now()) {
        if (!this.calibrationActive) return this.getCalibrationStatusSnapshot();
        const clampedIdx = clampInt(stageIdx, 0, COYOTE_CALIBRATION_STAGES.length - 1, 0);
        this._applyCalibrationStageParams(clampedIdx, nowMs);
        this._emitCalibrationUpdate();
        return this.getCalibrationStatusSnapshot();
    }

    /**
     * Adjusts the live target power level during the active calibration stage (clamped to 0..calibrationScanMaxLimitA).
     */
    setCalibrationStageStrength(rawStrength, pauseAutoRamp = true, nowMs = Date.now(), fromKnob = false) {
        if (!this.calibrationActive) {
            return this.setBaseTargetStrengthA(rawStrength, nowMs, fromKnob);
        }
        if (pauseAutoRamp && this.calibrationAutoRampActive) {
            this._stopCalibrationAutoRamp();
        }
        const defaultMax = this.hardwareBackend === 'focstim_v4' ? 200 : 120;
        const maxScan = clampInt(this.calibrationScanMaxLimitA, 20, 200, defaultMax);
        if (this.gatekeeper && this.gatekeeper.userLimitA < maxScan) {
            this.gatekeeper.setLimitLocked(false);
            this.gatekeeper.setUserLimit('A', maxScan);
        }
        const nextVal = clampInt(rawStrength, 0, maxScan, 0);
        this.calibrationStageStrengthA = nextVal;
        this.baseTargetStrengthA = nextVal;
        this.modulatedTargetStrengthA = nextVal;
        if (this.gatekeeper) {
            if (!this.gatekeeper.armed && nextVal > 0) {
                this.gatekeeper.setArmed(true, nowMs);
            }
            this.gatekeeper.setTargetStrength('A', nextVal);
            if (this.hardwareBackend === 'focstim_v4') {
                this.gatekeeper.currentStrengthA = nextVal;
            }
        }
        if (!fromKnob) {
            this._syncFocStimKnob(nowMs, true);
        }
        this._emitCalibrationUpdate();
        return nextVal;
    }

    stepCalibrationStageStrength(delta, pauseAutoRamp = true, nowMs = Date.now()) {
        const nextVal = this.calibrationStageStrengthA + (Number(delta) || 0);
        return this.setCalibrationStageStrength(nextVal, pauseAutoRamp, nowMs);
    }

    /**
     * Toggles hands-free +1 / second auto-stepping during a calibration stage.
     * Automatically pauses as soon as the user clicks Pause, adjusts power manually, or locks a threshold.
     */
    toggleCalibrationAutoRamp() {
        if (!this.calibrationActive) return false;
        if (this.calibrationAutoRampActive) {
            this._stopCalibrationAutoRamp();
            this._emitCalibrationUpdate();
            return false;
        }
        this.calibrationAutoRampActive = true;
        this._calibrationAutoRampTimer = setInterval(() => {
            if (!this.calibrationActive || !this.calibrationAutoRampActive) {
                this._stopCalibrationAutoRamp();
                return;
            }
            if (this.calibrationStageStrengthA >= this.calibrationScanMaxLimitA) {
                this._stopCalibrationAutoRamp();
                this._emitCalibrationUpdate();
                return;
            }
            this.setCalibrationStageStrength(this.calibrationStageStrengthA + 1, false, Date.now());
        }, 1000);
        this._emitCalibrationUpdate();
        return true;
    }

    /**
     * Optional step: records the user's First Perceptual Threshold ("First Tingle") for the current stage
     * without advancing to the next stage.
     */
    markCalibrationSensoryThreshold(overrideVal = null) {
        if (!this.calibrationActive) return null;
        const rec = this.calibrationRecords[this.calibrationStageIndex];
        if (!rec) return null;
        const val = overrideVal !== null && overrideVal !== undefined
            ? Number(overrideVal)
            : (this.calibrationStageStrengthA > 0 ? this.calibrationStageStrengthA : (this.gatekeeper ? this.gatekeeper.currentStrengthA : 1));
        rec.sensoryThresholdA = clampInt(Math.max(1, val), 1, this.calibrationScanMaxLimitA, 1);
        if (this.hardwareBackend === 'focstim_v4') rec.focstimMaDet = this._focstimCalStrengthToMa(rec.sensoryThresholdA);
        this._emitCalibrationUpdate();
        return rec.sensoryThresholdA;
    }

    /**
     * Optional step: records the Maximum Acceptable level for the current stage (sets the Hard Ceiling and, on the
     * FOC-Stim, the engine-2 maximum anchor). Does not advance the stage.
     */
    markCalibrationMaximum(overrideVal = null) {
        if (!this.calibrationActive) return null;
        const rec = this.calibrationRecords[this.calibrationStageIndex];
        if (!rec) return null;
        const val = overrideVal !== null && overrideVal !== undefined
            ? Number(overrideVal)
            : (this.calibrationStageStrengthA > 0 ? this.calibrationStageStrengthA : (this.gatekeeper ? this.gatekeeper.currentStrengthA : 1));
        rec.maxAcceptableA = clampInt(Math.max(1, val), 1, this.calibrationScanMaxLimitA, 1);
        if (this.hardwareBackend === 'focstim_v4') rec.focstimMaMax = this._focstimCalStrengthToMa(rec.maxAcceptableA);
        this._emitCalibrationUpdate();
        return rec.maxAcceptableA;
    }

    /**
     * Locks the user's Target Sensation Comfort Peak for the current stage.
     * - Resets power immediately to 0 and advances to the next synthesis mode stage, OR
     * - If on the final stage (Stage 3), derives the optimal multi-mode Target Strength A & Hard Ceiling
     *   and applies them automatically!
     */
    lockCalibrationStageSensation(overrideVal = null, nowMs = Date.now()) {
        if (!this.calibrationActive) return null;
        this._stopCalibrationAutoRamp();

        const rec = this.calibrationRecords[this.calibrationStageIndex];
        if (!rec) return null;

        const rawPeak = overrideVal !== null && overrideVal !== undefined
            ? Number(overrideVal)
            : (this.calibrationStageStrengthA > 0
                ? this.calibrationStageStrengthA
                : (this.gatekeeper && this.gatekeeper.currentStrengthA > 0 ? this.gatekeeper.currentStrengthA : 1));

        const peakVal = clampInt(Math.max(1, rawPeak), 1, this.calibrationScanMaxLimitA, 1);
        rec.comfortPeakA = peakVal;
        if (rec.sensoryThresholdA !== null && rec.sensoryThresholdA >= peakVal) {
            rec.sensoryThresholdA = Math.max(1, Math.round(peakVal * 0.68));
        }
        rec.lockedAt = nowMs;
        if (this.hardwareBackend === 'focstim_v4') rec.focstimMaComf = this._focstimCalStrengthToMa(peakVal);

        // If there are remaining stages, advance to the next stage (which resets power to 0)
        if (this.calibrationStageIndex < COYOTE_CALIBRATION_STAGES.length - 1) {
            const nextIdx = this.calibrationStageIndex + 1;
            this._applyCalibrationStageParams(nextIdx, nowMs);
            this._emitCalibrationUpdate();
            return {
                completedAllStages: false,
                nextStageIndex: nextIdx,
                snapshot: this.getCalibrationStatusSnapshot()
            };
        }

        // All 3 stages locked -> derive optimal level and apply!
        const derived = this.computeCalibrationDerivation();
        this.applyCalibrationResult(derived, nowMs);
        return {
            completedAllStages: true,
            result: derived,
            snapshot: this.getCalibrationStatusSnapshot()
        };
    }

    /**
     * Computes the optimal Target Strength A, Hard Ceiling (0xBF), Breath Surf Depth, and Warm-Up Start %
     * from the user-set comfort peaks across the calibrated synthesis modes:
     *   - Stage 1 (15 Hz Hypogastric Sympathetic Throb): weight 30%
     *   - Stage 2 (33 Hz Pudendal DGN Reflex Wave):      weight 40%
     *   - Stage 3 (60 Hz Krause Corpuscle Velvet):       weight 30%
     * Guarantees that optimalTargetStrengthA never exceeds the lowest-tolerance band (strictMinPeakA)
     * while leaving 10% dynamic headroom below the weighted composite peak for inhale crests & OFF flares.
     */
    computeCalibrationDerivation() {
        const validRecords = (this.calibrationRecords || []).filter(r => r && Number(r.comfortPeakA) > 0);
        if (validRecords.length === 0) {
            return null;
        }

        let weightedSum = 0;
        let weightTotal = 0;
        const peaks = [];
        const thresholds = [];

        for (const r of validRecords) {
            const p = Number(r.comfortPeakA);
            const w = Number(r.weight) || (1 / validRecords.length);
            weightedSum += p * w;
            weightTotal += w;
            peaks.push(p);
            if (Number(r.sensoryThresholdA) > 0) {
                thresholds.push(Number(r.sensoryThresholdA));
            }
        }

        const rawWeightedPeak = weightTotal > 0 ? (weightedSum / weightTotal) : peaks[0];
        const weightedPeakA = Math.max(1, Math.round(rawWeightedPeak));
        const strictMinPeakA = Math.max(1, Math.min(...peaks));
        const maxPeakA = Math.max(1, Math.max(...peaks));

        // Optimal Baseline Target Strength A: 100% of weighted composite comfort peak across 15/33/60 Hz
        // (no artificial 0.90 or strictMinPeakA penalty that undershoots the user's 35-45 comfort zone).
        const optimalTargetStrengthA = clampInt(
            Math.max(1, weightedPeakA),
            1,
            200,
            35
        );

        // Derived Hard Ceiling (0xBF): true upper pain-prevention ceiling (~1.55x baseline or maxPeakA + 18)
        // providing headroom for Climax Escalation (e.g., 40 baseline -> ~62-65 finish) and manual adjustments.
        const scanCeilingCap = clampInt(this.calibrationScanMaxLimitA || 200, 20, 200, 120);
        const painLimitHeadroom = Math.max(
            maxPeakA + 18,
            Math.round(weightedPeakA * 1.55)
        );
        const derivedLimitA = clampInt(
            Math.min(scanCeilingCap, Math.max(optimalTargetStrengthA + 6, maxPeakA + 8, painLimitHeadroom)),
            1,
            200,
            Math.max(optimalTargetStrengthA + 15, weightedPeakA)
        );

        // Maximum Acceptable marks (optional) set the Hard Ceiling directly
        const maxMarked = validRecords.filter(r => Number(r.maxAcceptableA) > 0);
        let derivedLimitFinal = derivedLimitA;
        if (maxMarked.length > 0) {
            const wsum = maxMarked.reduce((a, r) => a + (Number(r.weight) || 1), 0);
            const wmax = maxMarked.reduce((a, r) => a + Number(r.maxAcceptableA) * (Number(r.weight) || 1), 0) / Math.max(1e-6, wsum);
            derivedLimitFinal = clampInt(Math.round(wmax), optimalTargetStrengthA + 4, scanCeilingCap, derivedLimitA);
        }

        const avgSensoryThresholdA = thresholds.length > 0
            ? Math.max(1, Math.min(optimalTargetStrengthA - 1, Math.round(thresholds.reduce((a, b) => a + b, 0) / thresholds.length)))
            : Math.max(1, Math.round(optimalTargetStrengthA * 0.68));

        const dynamicSpan = Math.max(2, optimalTargetStrengthA - avgSensoryThresholdA);
        const recommendedSurfDepth = clampInt(Math.round(dynamicSpan * 0.40), 1, 8, 3);
        const recommendedRampStartPct = clampInt(
            Math.round((avgSensoryThresholdA / Math.max(1, optimalTargetStrengthA)) * 100),
            50,
            88,
            70
        );

        const modeBalanceProfile = {};
        for (const r of validRecords) {
            modeBalanceProfile[r.receptorMode] = Number((r.comfortPeakA / Math.max(1, weightedPeakA)).toFixed(2));
        }

        const st15Rec = validRecords.find(r => r.referenceFreqHz === 15) || validRecords[0];
        const st33Rec = validRecords.find(r => r.referenceFreqHz === 33) || validRecords[Math.min(1, validRecords.length - 1)];
        const st60Rec = validRecords.find(r => r.referenceFreqHz === 60) || validRecords[validRecords.length - 1];
        const p15Val = Number(st15Rec?.comfortPeakA) || weightedPeakA;
        const p33Val = Number(st33Rec?.comfortPeakA) || weightedPeakA;
        const p60Val = Number(st60Rec?.comfortPeakA) || weightedPeakA;
        const recommendedFreqBalanceA = clampInt(Math.round(190 + (p15Val - p60Val) * 3.0), 100, 245, 200);
        const recommendedIntBalanceA = clampInt(Math.round(Math.max(0, (p15Val - p33Val) * 2.5)), 0, 120, 0);

        // FOC-Stim engine-2 anchors (Q0, uC) from the reference-tone currents at each mark, mapped onto the 0..200 scale as:
        //   0   = just perceptible (q_det)
        //   75  = comfortable (q_comf, q_comf_p = 75)
        //   150 = calibrated maximum (q_max, q_max_p = 150)
        //   200 = absolute maximum (+50 units of headroom extrapolated smoothly along V2Curve)
        let focstimAnchors = null;
        const fsRecs = validRecords.filter(r => Number(r.focstimMaComf) > 0);
        if (fsRecs.length > 0) {
            const wOf = (r) => Number(r.weight) || 1;
            const wsum = fsRecs.reduce((a, r) => a + wOf(r), 0);
            const wavg = (fn) => fsRecs.reduce((a, r) => a + fn(r) * wOf(r), 0) / Math.max(1e-6, wsum);
            const qComf = wavg(r => this._focstimMaToQ0(r.focstimMaComf));
            let qDet = wavg(r => this._focstimMaToQ0(Number(r.focstimMaDet) > 0 ? r.focstimMaDet : 0.68 * r.focstimMaComf));
            const maxRecs = fsRecs.filter(r => Number(r.focstimMaMax) > 0);
            let qMax = maxRecs.length > 0
                ? maxRecs.reduce((a, r) => a + this._focstimMaToQ0(r.focstimMaMax) * wOf(r), 0) / Math.max(1e-6, maxRecs.reduce((a, r) => a + wOf(r), 0))
                : this._focstimMaToQ0(this._focstimCalStrengthToMa(derivedLimitFinal));
            qDet = Math.min(qDet, 0.9 * qComf);
            qMax = Math.max(qMax, 1.15 * qComf);
            focstimAnchors = {
                q_det: Number(qDet.toFixed(3)),
                q_comf: Number(qComf.toFixed(3)),
                q_max: Number(qMax.toFixed(3)),
                q_comf_p: 75,
                q_max_p: 150,
                q_abs_max_p: 200,
                headroom_units: 50,
                tau_us: Number(this.focstimTauUs) || 355
            };
        }

        const isFocStimCal = Boolean(focstimAnchors && this.hardwareBackend === 'focstim_v4');
        const finalOptimalTargetA = isFocStimCal ? 75 : optimalTargetStrengthA;
        const finalCalibratedMaxA = isFocStimCal ? 150 : derivedLimitFinal;
        const finalDerivedLimitA = isFocStimCal ? 200 : derivedLimitFinal;

        this.calibrationResult = {
            derivedLimitA: finalDerivedLimitA,
            calibratedMaxA: finalCalibratedMaxA,
            focstimAnchors,
            optimalTargetStrengthA: finalOptimalTargetA,
            weightedPeakA,
            strictMinPeakA,
            maxPeakA,
            avgSensoryThresholdA,
            recommendedSurfDepth,
            recommendedRampStartPct,
            recommendedFreqBalanceA,
            recommendedIntBalanceA,
            modeBalanceProfile,
            stages: validRecords.map(r => ({
                stageId: r.stageId,
                shortLabel: r.shortLabel,
                receptorMode: r.receptorMode,
                referenceFreqHz: r.referenceFreqHz,
                weightPct: Math.round((r.weight || 0.33) * 100),
                sensoryThresholdA: r.sensoryThresholdA,
                comfortPeakA: r.comfortPeakA,
                maxAcceptableA: r.maxAcceptableA,
                focstimMaDet: r.focstimMaDet,
                focstimMaComf: r.focstimMaComf,
                focstimMaMax: r.focstimMaMax
            })),
            completedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        };

        return this.calibrationResult;
    }

    /**
     * Restores the user's synthesis settings, unlocks controls, locks the newly derived Hard Ceiling (0xBF),
     * and sets Target Strength A to the derived optimal level.
     */
    applyCalibrationResult(result = null, nowMs = Date.now()) {
        this._stopCalibrationAutoRamp();
        const cal = result || this.calibrationResult || this.computeCalibrationDerivation();
        if (!cal) return null;

        // Restore pre-calibration synthesis profile before applying calibrated power levels
        if (this._preCalibrationSnapshot) {
            const snap = this._preCalibrationSnapshot;
            this.receptorMode = snap.receptorMode || this.receptorMode;
            this.freqMinHz = snap.freqMinHz || this.freqMinHz;
            this.freqMaxHz = snap.freqMaxHz || this.freqMaxHz;
            this.steadyFloorPct = snap.steadyFloorPct || this.steadyFloorPct;
            this.steadyCeilingPct = snap.steadyCeilingPct || this.steadyCeilingPct;
            this.microVariationDepth = snap.microVariationDepth ?? this.microVariationDepth;
            this.antiHabituationRelief = Boolean(snap.antiHabituationRelief);
            this.peakAccentEnabled = Boolean(snap.peakAccentEnabled);
            this.acrVelocityLeadEnabled = Boolean(snap.acrVelocityLeadEnabled);
            this.stochasticResonanceEnabled = Boolean(snap.stochasticResonanceEnabled);
            this.afterglowCycleEnabled = Boolean(snap.afterglowCycleEnabled);
            this.patternSwitchMode = snap.patternSwitchMode || this.patternSwitchMode;
            this.powerModMode = snap.powerModMode || this.powerModMode;
            if (snap.breathPhaseOffsetDeg !== undefined) this.breathPhaseOffsetDeg = snap.breathPhaseOffsetDeg;
            if (snap.isoSensationBalanceEnabled !== undefined) this.isoSensationBalanceEnabled = Boolean(snap.isoSensationBalanceEnabled);
            if (snap.audioCoupleMode !== undefined) this.audioCoupleMode = snap.audioCoupleMode;
            if (snap.audioCoupleDepth !== undefined) this.audioCoupleDepth = snap.audioCoupleDepth;
            if (snap.audioTransientAccent !== undefined) this.audioTransientAccent = Boolean(snap.audioTransientAccent);
            if (snap.coupleBilateralPan !== undefined) this.coupleBilateralPan = Boolean(snap.coupleBilateralPan);
            if (snap.cutOnFractionationDrop !== undefined) this.cutOnFractionationDrop = Boolean(snap.cutOnFractionationDrop);
            if (snap.fractionationFloorPct !== undefined) this.fractionationFloorPct = snap.fractionationFloorPct;
        }

        this.calibrationActive = false;
        this.calibrationCompleted = true;
        this.calibrationStageStrengthA = 0;
        this.setFocStimTestTone(0, 0);

        this.powerModDepthSteps = cal.recommendedSurfDepth || this.powerModDepthSteps;
        this.powerModRampStartPct = cal.recommendedRampStartPct || this.powerModRampStartPct;
        if (cal.recommendedFreqBalanceA !== undefined) {
            this.freqBalanceA = clampInt(cal.recommendedFreqBalanceA, 0, 255, 200);
        }
        if (cal.recommendedIntBalanceA !== undefined) {
            this.intBalanceA = clampInt(cal.recommendedIntBalanceA, 0, 255, 0);
        }
        if (this.gatekeeper && typeof this.gatekeeper.setHardwareBalance === 'function') {
            this.gatekeeper.setHardwareBalance(this.freqBalanceA, this.intBalanceA, this.freqBalanceB, this.intBalanceB, nowMs);
        }

        if (this.gatekeeper) {
            this.gatekeeper.setLimitLocked(false);
            this.gatekeeper.setUserLimit('A', cal.derivedLimitA);
            this.gatekeeper.setLimitLocked(true);
            // Reset currentStrengthA to 0 so the newly calibrated target ramps up smoothly at +2/sec
            this.gatekeeper.currentStrengthA = 0;
        }

        this.resetSessionPowerRamp(nowMs);
        this.setBaseTargetStrengthA(cal.optimalTargetStrengthA, nowMs);

        if (this.deviceManager && this.deviceManager.isConnected()) {
            this.deviceManager.syncHardwareLimits(nowMs).catch(() => {});
        }
        if (this.focstimManager && this.focstimManager.isConnected() && Array.isArray(cal.stages)) {
            const st15 = cal.stages.find(s => s.referenceFreqHz === 15);
            const st33 = cal.stages.find(s => s.referenceFreqHz === 33);
            const st60 = cal.stages.find(s => s.referenceFreqHz === 60);
            this.focstimManager.syncCalibration({
                cal15: st15?.comfortPeakA || cal.optimalTargetStrengthA || 32,
                cal33: st33?.comfortPeakA || cal.optimalTargetStrengthA || 38,
                cal60: st60?.comfortPeakA || cal.optimalTargetStrengthA || 44,
                iso_en: this.isoSensationBalanceEnabled
            }).catch(() => {});
        }

        if (cal.focstimAnchors && typeof this.setFocStimEspSettings === 'function') {
            this.setFocStimEspSettings({
                q_det: cal.focstimAnchors.q_det,
                q_comf: cal.focstimAnchors.q_comf,
                q_max: cal.focstimAnchors.q_max,
                q_comf_p: cal.focstimAnchors.q_comf_p,
                q_max_p: cal.focstimAnchors.q_max_p
            });
        }

        this._preCalibrationSnapshot = null;
        this._emitCalibrationUpdate();
        if (this.deviceManager) {
            this.deviceManager._emitStatus();
        }
        return cal;
    }

    /**
     * Cancels Power Calibration Mode, immediately zeroes output, and restores pre-calibration settings & ceiling.
     */
    cancelCalibrationWizard(nowMs = Date.now()) {
        this._stopCalibrationAutoRamp();
        this.calibrationActive = false;
        this.calibrationStageStrengthA = 0;

        if (this._preCalibrationSnapshot) {
            const snap = this._preCalibrationSnapshot;
            this.receptorMode = snap.receptorMode;
            this.freqMinHz = snap.freqMinHz;
            this.freqMaxHz = snap.freqMaxHz;
            this.steadyFloorPct = snap.steadyFloorPct;
            this.steadyCeilingPct = snap.steadyCeilingPct;
            this.microVariationDepth = snap.microVariationDepth;
            this.antiHabituationRelief = snap.antiHabituationRelief;
            this.peakAccentEnabled = snap.peakAccentEnabled;
            this.acrVelocityLeadEnabled = snap.acrVelocityLeadEnabled;
            this.stochasticResonanceEnabled = snap.stochasticResonanceEnabled;
            this.afterglowCycleEnabled = snap.afterglowCycleEnabled;
            this.patternSwitchMode = snap.patternSwitchMode;
            this.powerModMode = snap.powerModMode;
            this.powerModDepthSteps = snap.powerModDepthSteps;
            this.powerModRampStartPct = snap.powerModRampStartPct;
            if (snap.breathPhaseOffsetDeg !== undefined) this.breathPhaseOffsetDeg = snap.breathPhaseOffsetDeg;
            if (snap.isoSensationBalanceEnabled !== undefined) this.isoSensationBalanceEnabled = Boolean(snap.isoSensationBalanceEnabled);
            if (snap.freqBalanceA !== undefined) this.freqBalanceA = snap.freqBalanceA;
            if (snap.intBalanceA !== undefined) this.intBalanceA = snap.intBalanceA;
            if (snap.audioCoupleMode !== undefined) this.audioCoupleMode = snap.audioCoupleMode;
            if (snap.audioCoupleDepth !== undefined) this.audioCoupleDepth = snap.audioCoupleDepth;
            if (snap.audioTransientAccent !== undefined) this.audioTransientAccent = Boolean(snap.audioTransientAccent);
            if (snap.coupleBilateralPan !== undefined) this.coupleBilateralPan = Boolean(snap.coupleBilateralPan);
            if (snap.cutOnFractionationDrop !== undefined) this.cutOnFractionationDrop = Boolean(snap.cutOnFractionationDrop);
            if (snap.fractionationFloorPct !== undefined) this.fractionationFloorPct = snap.fractionationFloorPct;
            if (this.gatekeeper) {
                this.gatekeeper.setLimitLocked(false);
                this.gatekeeper.setUserLimit('A', snap.userLimitA || 35);
                this.gatekeeper.setLimitLocked(Boolean(snap.limitLocked));
            }
            this._preCalibrationSnapshot = null;
        }

        this.baseTargetStrengthA = 0;
        this.modulatedTargetStrengthA = 0;
        this.setFocStimTestTone(0, 0);
        if (this.gatekeeper) {
            this.gatekeeper.setArmed(false, nowMs);
            this.gatekeeper.setTargetStrength('A', 0);
            this.gatekeeper.currentStrengthA = 0;
        }
        this._syncFocStimKnob(nowMs, true);
        if (this.hardwareBackend === 'focstim_v4' && this.focstimManager && this.focstimManager.isConnected() && this.running) {
            this._runSynthesisTick(nowMs).catch(() => {});
        }
        this._emitCalibrationUpdate();
        if (this.deviceManager) {
            this.deviceManager._emitStatus();
        }
        void nowMs;
        return this.getCalibrationStatusSnapshot();
    }

    // ==================== 4-STAGE CLIMAX ESCALATION & WIND-UP ENGINE ====================

    _emitClimaxUpdate(nowMs = Date.now()) {
        if (typeof this.onClimaxUpdate === "function") {
            try {
                this.onClimaxUpdate(this.getClimaxStatusSnapshot(nowMs));
            } catch (err) {
                void err;
            }
        }
    }

    getClimaxStatusSnapshot(nowMs = Date.now()) {
        const active = Boolean(this.climaxActive && this.climaxStage !== "off");
        const stObj = COYOTE_CLIMAX_STAGES.find(s => s.id === this.climaxStage) || COYOTE_CLIMAX_STAGES[0];
        let stageDurSec = 0;
        if (this.climaxStage === "wind_up") stageDurSec = Math.max(5, Number(this.climaxWindUpSec) || 45);
        else if (this.climaxStage === "summit") stageDurSec = Math.max(5, Number(this.climaxSummitSec) || 35);
        else if (this.climaxStage === "afterglow") stageDurSec = Math.max(5, Number(this.climaxAfterglowSec) || 30);

        const elapsedSec = (active && this._climaxStageStartMs > 0)
            ? Math.max(0, (nowMs - this._climaxStageStartMs) / 1000)
            : 0;
        const progressPct = (active && stageDurSec > 0)
            ? Math.min(100, Math.round((elapsedSec / stageDurSec) * 100))
            : 0;
        const remainingSec = (active && stageDurSec > 0)
            ? Math.max(0, Math.ceil(stageDurSec - elapsedSec))
            : 0;

        const profObj = FOCSTIM_CLIMAX_PROFILES.find(p => p.id === this.climaxProfile) || FOCSTIM_CLIMAX_PROFILES[0];
        const edgeSurfHoldDur = Math.max(5, Number(this.edgeHoldSec) || 20);
        const edgeSurfHoldRem = (active && this._edgeSurfInHold && this._edgeSurfHoldStartMs > 0)
            ? Math.max(0, Math.ceil(edgeSurfHoldDur - (nowMs - this._edgeSurfHoldStartMs) / 1000))
            : 0;

        return {
            climaxActive: active,
            climaxStage: active ? this.climaxStage : "off",
            climaxProfile: profObj.id,
            climaxProfileLabel: profObj.shortLabel || profObj.name,
            stageLabel: stObj.label,
            stageShortLabel: stObj.shortLabel,
            stageDescription: stObj.description,
            climaxProgressPct: progressPct,
            climaxRemainingSec: remainingSec,
            climaxWaveHz: Number((this.climaxWaveHz || 0.10).toFixed(2)),
            windUpDurationSec: this.climaxWindUpSec,
            summitDurationSec: this.climaxSummitSec,
            afterglowDurationSec: this.climaxAfterglowSec,
            powerBoostPct: clampInt(this.climaxPowerBoostPct, 0, 100, 45),
            autoSwitchMode: Boolean(this.climaxAutoSwitchMode),
            seriesActive: Boolean(this._focstimCxAtMs > 0 && (nowMs - this._focstimCxAtMs) < 18700),
            edgeSurfCycleCount: this._edgeSurfCycleCount,
            edgeSurfRatchetPct: this._edgeSurfRatchetPct,
            edgeSurfInHold: Boolean(active && this._edgeSurfInHold),
            edgeSurfHoldRemainingSec: edgeSurfHoldRem,
            glansShieldActive: Boolean(active && this.climaxStage === "afterglow" && this.hardwareBackend === "focstim_v4"),
            ...this.getEdgeStatusSnapshot(nowMs)
        };
    }

    setClimaxProfile(profileId, nowMs = Date.now()) {
        const found = FOCSTIM_CLIMAX_PROFILES.find(p => p.id === String(profileId || ''));
        if (!found) return false;
        this.climaxProfile = found.id;
        this.setFocStimEspSettings({ climax_profile: found.id }, true);
        if (this.climaxProfile !== 'autonomous_edge_surf') {
            this._edgeSurfInHold = false;
            this._edgeSurfHoldStartMs = 0;
        }
        this._emitClimaxUpdate(nowMs);
        return true;
    }

    configureClimaxEscalation(opts = {}, nowMs = Date.now()) {
        if (!opts || typeof opts !== "object") return this.getClimaxStatusSnapshot(nowMs);
        if (opts.climaxProfile !== undefined) {
            this.setClimaxProfile(opts.climaxProfile, nowMs);
        }
        if (opts.windUpSec !== undefined) {
            this.climaxWindUpSec = clampInt(opts.windUpSec, 10, 180, 45);
        }
        if (opts.summitSec !== undefined) {
            this.climaxSummitSec = clampInt(opts.summitSec, 10, 120, 35);
        }
        if (opts.afterglowSec !== undefined) {
            this.climaxAfterglowSec = clampInt(opts.afterglowSec, 10, 120, 30);
        }
        if (opts.powerBoostPct !== undefined) {
            this.climaxPowerBoostPct = clampInt(opts.powerBoostPct, 0, 100, 45);
        }
        if (opts.autoSwitchMode !== undefined) {
            this.climaxAutoSwitchMode = Boolean(opts.autoSwitchMode);
        }
        this._emitClimaxUpdate(nowMs);
        return this.getClimaxStatusSnapshot(nowMs);
    }

    /**
     * Starts the 4-Stage Climax Escalation & Wind-Up Engine at Stage 1 (Spinal Wind-Up).
     * - Suspends refractory dips, afterglow valleys, and pattern switching so spinal LSt wind-up accumulates continuously.
     * - Follows the selected 4-Profile Climax Architecture (Phasic Expulsion, Rolling Multi-Summit, Reflex Overdrive, Autonomous Edge-Surf).
     */
    startClimaxEscalation(options = {}, nowMs = Date.now()) {
        if (this.calibrationActive) return this.getClimaxStatusSnapshot(nowMs);
        this.cancelEdgeHold(nowMs);
        this.configureClimaxEscalation(options, nowMs);
        if (!this.climaxActive || !this._preClimaxSnapshot) {
            this._preClimaxSnapshot = {
                receptorMode: this.receptorMode,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                steadyFloorPct: this.steadyFloorPct,
                steadyCeilingPct: this.steadyCeilingPct,
                m8v: this.focstimM8Variant
            };
        }
        this.climaxPhaseRad = 0;
        this._climaxArcStartMs = nowMs;
        this._edgeSurfCycleCount = 0;
        this._edgeSurfRatchetPct = 0;
        this._edgeSurfInHold = false;
        this._edgeSurfHoldStartMs = 0;
        this._climaxWindUpPhase2Switched = false;
        return this.setClimaxStage("wind_up", nowMs);
    }

    /**
     * Immediately jumps to Stage 2 (LSt Summit & Climax Burst Drive at 0.85–1.15 Hz) at 100% of the calibrated Iso-Sensation Contour.
     */
    triggerClimaxSummitNow(nowMs = Date.now()) {
        if (this.calibrationActive) return this.getClimaxStatusSnapshot(nowMs);
        if (!this.climaxActive || !this._preClimaxSnapshot) {
            this._preClimaxSnapshot = {
                receptorMode: this.receptorMode,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                steadyFloorPct: this.steadyFloorPct,
                steadyCeilingPct: this.steadyCeilingPct,
                m8v: this.focstimM8Variant
            };
        }
        return this.setClimaxStage("summit", nowMs);
    }

    /**
     * Transitions the Climax Escalation Engine to "wind_up", "summit", "afterglow", or "off".
     */
    setClimaxStage(stageId, nowMs = Date.now()) {
        const cleanStage = String(stageId || "off").toLowerCase();
        if (cleanStage === "off" || !COYOTE_CLIMAX_STAGES.some(s => s.id === cleanStage)) {
            return this.stopClimaxEscalation(nowMs);
        }
        if (this.calibrationActive) return this.getClimaxStatusSnapshot(nowMs);
        this.cancelEdgeHold(nowMs);

        if (!this._preClimaxSnapshot) {
            this._preClimaxSnapshot = {
                receptorMode: this.receptorMode,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                steadyFloorPct: this.steadyFloorPct,
                steadyCeilingPct: this.steadyCeilingPct,
                m8v: this.focstimM8Variant
            };
        }

        // The landing ramps down from the boosted level, so it is only meaningful after a wind-up or summit.
        // Selecting it from the plateau used to make the device jump UP to the boosted level first.
        if (cleanStage === "afterglow" && !(this.climaxActive && (this.climaxStage === "wind_up" || this.climaxStage === "summit" || this.climaxStage === "afterglow"))) {
            return this.getClimaxStatusSnapshot(nowMs);
        }

        this.climaxActive = true;
        this.climaxStage = cleanStage;
        this._climaxStageStartMs = nowMs;
        this._climaxLastStepMs = nowMs;
        this._focstimCxFired = false;
        this._focstimCxAtMs = 0;
        this._edgeSurfInHold = false;
        this._edgeSurfHoldStartMs = 0;
        this._climaxWindUpPhase2Switched = false;
        this.getSessionTelemetryRecorder().recordEvent(cleanStage === 'afterglow' ? 'landing' : cleanStage, {
            mode: this.receptorMode,
            climaxProfile: this.climaxProfile,
            climaxStage: cleanStage
        }, nowMs);
        if (cleanStage === 'summit' && this.neuralExplorer && this.neuralExplorer.isActive()) {
            this.neuralExplorer.recordExcitationEvent('summit', nowMs);
        }

        const isFoc = this.hardwareBackend === "focstim_v4";
        if (cleanStage === "wind_up") {
            this._inAfterglowCycle = false;
            this._reliefDipUntilMs = 0;
            this.climaxWaveHz = 0.14;
            if (this.climaxAutoSwitchMode) {
                if (isFoc) {
                    if (this.climaxProfile === "rolling_multi_summit") {
                        this.setReceptorMode("krause_harmonic_tide", true, nowMs, true);
                    } else if (this.climaxProfile === "reflex_overdrive") {
                        this.setReceptorMode("sacral_reflex_driver", true, nowMs, true);
                    } else {
                        // Phasic Expulsion & Autonomous Edge-Surf start Wind-Up with Theta-Burst Spinal Wind-Up
                        this.setReceptorMode("theta_burst_spinal_windup", true, nowMs, true);
                    }
                } else {
                    this.setReceptorMode("l3_lst_tri_band_climax_drive", true, nowMs, true);
                }
            }
        } else if (cleanStage === "summit") {
            this._inAfterglowCycle = false;
            this._reliefDipUntilMs = 0;
            this.focstimM8Variant = 0;
            this.climaxWaveHz = 0.88;
            if (this.climaxAutoSwitchMode) {
                this.setReceptorMode("pudendal_krause_climax_burst", true, nowMs, true);
            }
        } else if (cleanStage === "afterglow") {
            this.focstimM8Variant = 0;
            this.climaxWaveHz = 0.20;
            if (this.climaxAutoSwitchMode) {
                this.setReceptorMode("exhale_parasympathetic_velvet", true, nowMs, true);
            }
        }

        this.updateTargetPowerModulation(nowMs);
        this._emitClimaxUpdate(nowMs);
        return this.getClimaxStatusSnapshot(nowMs);
    }

    /**
     * Stops Climax Escalation and smoothly crossfades back to the pre-escalation receptor profile.
     */
    stopClimaxEscalation(nowMs = Date.now()) {
        this.climaxActive = false;
        this.climaxStage = "off";
        this._focstimCxFired = false;
        this._focstimCxAtMs = 0;
        this._climaxArcStartMs = 0;
        this.climaxWaveHz = 0.10;
        this._climaxStageStartMs = 0;
        this._climaxLastStepMs = 0;
        this._edgeSurfInHold = false;
        this._edgeSurfHoldStartMs = 0;
        this._edgeSurfCycleCount = 0;
        this._edgeSurfRatchetPct = 0;
        this._climaxWindUpPhase2Switched = false;

        if (this._preClimaxSnapshot) {
            const snap = this._preClimaxSnapshot;
            this._preClimaxSnapshot = null;
            if (snap.m8v !== undefined) this.focstimM8Variant = snap.m8v;
            if (snap.receptorMode) {
                this.setReceptorMode(snap.receptorMode, false, nowMs, true);
            }
            if (snap.freqMinHz !== undefined) this.freqMinHz = snap.freqMinHz;
            if (snap.freqMaxHz !== undefined) this.freqMaxHz = snap.freqMaxHz;
            if (snap.steadyFloorPct !== undefined) this.steadyFloorPct = snap.steadyFloorPct;
            if (snap.steadyCeilingPct !== undefined) this.steadyCeilingPct = snap.steadyCeilingPct;
        }

        this.updateTargetPowerModulation(nowMs);
        this.getSessionTelemetryRecorder().recordEvent('plateau', {
            mode: this.receptorMode,
            climaxProfile: this.climaxProfile,
            climaxStage: 'off'
        }, nowMs);
        this._emitClimaxUpdate(nowMs);
        return this.getClimaxStatusSnapshot(nowMs);
    }

    /**
     * Advances the continuous climax phase accumulator and checks timed stage transitions on every synthesis tick.
     * Supports all 4 Climax Profiles including Indefinite Autonomous Edge-Surf (Wind-Up to 85% -> Auto Edge -> +2% Ratchet -> Loop until Summit).
     */
    _stepClimaxEscalation(nowMs = Date.now()) {
        if (!this.climaxActive || this.climaxStage === "off") {
            this.climaxWaveHz = 0.10;
            return;
        }
        if (!this._climaxStageStartMs) this._climaxStageStartMs = nowMs;
        if (!this._climaxLastStepMs) this._climaxLastStepMs = nowMs;

        const dtSec = Math.max(0.01, Math.min(0.50, (nowMs - this._climaxLastStepMs) / 1000));
        this._climaxLastStepMs = nowMs;
        const stageElapsedSec = Math.max(0, (nowMs - this._climaxStageStartMs) / 1000);
        const isFoc = this.hardwareBackend === "focstim_v4";

        if (this.climaxStage === "wind_up") {
            const dur = Math.max(5, Number(this.climaxWindUpSec) || 45);
            if (this.climaxProfile === "autonomous_edge_surf") {
                if (this._edgeSurfInHold) {
                    const holdDur = Math.max(5, Number(this.edgeHoldSec) || 20);
                    const holdElapsed = Math.max(0, (nowMs - (this._edgeSurfHoldStartMs || nowMs)) / 1000);
                    this.climaxWaveHz = 0.12;
                    if (holdElapsed >= holdDur) {
                        // Complete Edge-Surf hold cycle: increment cycle count, ratchet peak +2%, loop indefinitely!
                        this._edgeSurfCycleCount += 1;
                        this._edgeSurfRatchetPct = Math.min(20, this._edgeSurfRatchetPct + 2);
                        this._edgeSurfInHold = false;
                        this._edgeSurfHoldStartMs = 0;
                        this._climaxStageStartMs = nowMs;
                        this._climaxWindUpPhase2Switched = false;
                        this.focstimM8Variant = 0;
                        if (this.climaxAutoSwitchMode) {
                            this.setReceptorMode(isFoc ? "theta_burst_spinal_windup" : "l3_lst_tri_band_climax_drive", true, nowMs, true);
                        }
                        this._emitClimaxUpdate(nowMs);
                    }
                    this._inAfterglowCycle = false;
                    this._reliefDipUntilMs = 0;
                    this.climaxPhaseRad = (this.climaxPhaseRad + 2 * Math.PI * this.climaxWaveHz * dtSec) % (2 * Math.PI);
                    return;
                }
                const u = Math.min(1.0, stageElapsedSec / dur);
                if (isFoc && this.climaxAutoSwitchMode && !this._climaxWindUpPhase2Switched && u >= 0.42) {
                    this._climaxWindUpPhase2Switched = true;
                    this.setReceptorMode("l3_lst_tri_band_climax_drive", true, nowMs, true);
                }
                if (u >= 0.85) {
                    // Reached 85% edge threshold: drop into automatic 20/s Edge & Hold cooldown without advancing to Summit!
                    this._edgeSurfInHold = true;
                    this._edgeSurfHoldStartMs = nowMs;
                    this.focstimM8Variant = 2;
                    if (this.climaxAutoSwitchMode) {
                        this.setReceptorMode(isFoc ? "arousal_gatekeeper_tease" : "pudendal_dgn_reflex_wave", true, nowMs, true);
                    }
                    this._emitClimaxUpdate(nowMs);
                    return;
                }
                const ease = 0.5 - 0.5 * Math.cos((u / 0.85) * Math.PI);
                this.climaxWaveHz = Number((0.12 + (0.58 - 0.12) * ease).toFixed(3));
                this._inAfterglowCycle = false;
                this._reliefDipUntilMs = 0;
            } else {
                if (stageElapsedSec >= dur) {
                    this.setClimaxStage("summit", nowMs);
                    return;
                }
                const u = Math.min(1.0, stageElapsedSec / dur);
                if (isFoc && this.climaxAutoSwitchMode && !this._climaxWindUpPhase2Switched && u >= 0.48) {
                    this._climaxWindUpPhase2Switched = true;
                    if (this.climaxProfile === "rolling_multi_summit") {
                        this.setReceptorMode("theta_burst_spinal_windup", true, nowMs, true);
                    } else {
                        this.setReceptorMode("l3_lst_tri_band_climax_drive", true, nowMs, true);
                    }
                }
                const ease = 0.5 - 0.5 * Math.cos(u * Math.PI);
                this.climaxWaveHz = Number((0.12 + (0.58 - 0.12) * ease).toFixed(3));
                this._inAfterglowCycle = false;
                this._reliefDipUntilMs = 0;
            }
        } else if (this.climaxStage === "summit") {
            const dur = Math.max(5, Number(this.climaxSummitSec) || 35);
            // A contraction series lasts 15.6 s; never cut it off by switching to the landing mid-series.
            const seriesRunning = this._focstimCxAtMs > 0 && (nowMs - this._focstimCxAtMs) < 18700;   // 2 s lead-in + 15.6 s
            if (stageElapsedSec >= dur && !seriesRunning) {
                this.setClimaxStage("afterglow", nowMs);
                return;
            }
            const u = Math.min(1.0, stageElapsedSec / dur);
            const summitArc = u <= 0.65
                ? (u / 0.65)
                : (1.0 - ((u - 0.65) / 0.35) * 0.50);
            this.climaxWaveHz = Number((0.85 + 0.30 * Math.max(0, Math.min(1, summitArc))).toFixed(3));
            this._inAfterglowCycle = false;
            this._reliefDipUntilMs = 0;
        } else if (this.climaxStage === "afterglow") {
            const dur = Math.max(5, Number(this.climaxAfterglowSec) || 30);
            if (stageElapsedSec >= dur) {
                this.stopClimaxEscalation(nowMs);
                return;
            }
            const u = Math.min(1.0, stageElapsedSec / dur);
            this.climaxWaveHz = Number((0.22 - 0.12 * u).toFixed(3));
        }

        this.climaxPhaseRad = (this.climaxPhaseRad + 2 * Math.PI * this.climaxWaveHz * dtSec) % (2 * Math.PI);
    }

    /**
     * Internal helper that evaluates a single receptor mode's raw frequency and intensity for sliceIdx (0..3).
     */
    _evaluateModeSlice(modeId, sliceIdx, minF, maxF, floorInt, ceilInt, uBreath, uExhale, uFreqLead, activeBreathDeriv, driftSlow, driftMed, thetaRipple, tSlice, inOffTransient) {
        let sliceFreq = 55;
        let sliceInt = 85;

        if (modeId === 'krause_harmonic_tide') {
            const baseF = minF + (maxF - minF) * (0.68 * uFreqLead + 0.32 * ((driftSlow + 1) * 0.5));
            const microF = driftMed * (6 + 10 * this.microVariationDepth);
            sliceFreq = baseF + microF;

            const baseI = floorInt + (ceilInt - floorInt) * (0.75 * uBreath + 0.25 * ((driftSlow + 1) * 0.5));
            const rippleI = thetaRipple * (18 * this.microVariationDepth);
            sliceInt = baseI + rippleI;
        } else if (modeId === 'trkB_ret_biomimetic_psth') {
            const onOffSlopeFreq = [-3, +2, +6, -2];
            const onOffSlopeInt = [-4, +1, +6, -1];
            const posSlopeBoost = Math.max(0, activeBreathDeriv) * 0.25;
            const psthDrive = Math.min(1.0, (0.72 * uFreqLead) + posSlopeBoost + (0.15 * ((driftSlow + 1) * 0.5)));

            sliceFreq = minF + (maxF - minF) * psthDrive + onOffSlopeFreq[sliceIdx] + (driftMed * 4 * this.microVariationDepth);
            const nonLinearRecruit = Math.pow(uBreath, 0.85);
            sliceInt = floorInt + (ceilInt - floorInt) * nonLinearRecruit + onOffSlopeInt[sliceIdx] * (0.7 + this.microVariationDepth);

            if (inOffTransient) {
                sliceFreq = Math.min(maxF, sliceFreq + 12);
                sliceInt = Math.min(100, sliceInt + 4);
            }
        } else if (modeId === 'l6_dgc_excitatory_weave') {
            const cappedMaxF = Math.min(82, maxF);
            const cappedMinF = Math.min(cappedMaxF - 6, Math.max(28, minF));
            const weaveMultipliers = [0.86, 1.14, 0.92, 1.18];
            const rampCenterF = cappedMinF + (cappedMaxF - cappedMinF) * (0.78 * uFreqLead + 0.22 * ((driftSlow + 1) * 0.5));
            sliceFreq = Math.max(cappedMinF, Math.min(cappedMaxF, rampCenterF * weaveMultipliers[sliceIdx]));

            const weaveIntOffsets = [-2, +4, -1, +5];
            const baseI = Math.max(72, floorInt) + (ceilInt - Math.max(72, floorInt)) * uBreath;
            sliceInt = baseI + weaveIntOffsets[sliceIdx] + (thetaRipple * 8 * this.microVariationDepth);
        } else if (modeId === 'meissner_ra1_flutter') {
            const travelOffsets = [-4, +1, +5, -2];
            const baseF = minF + (maxF - minF) * (0.55 * uFreqLead + 0.45 * ((driftSlow + 1) * 0.5));
            sliceFreq = baseF + travelOffsets[sliceIdx] + (driftMed * 4 * this.microVariationDepth);

            const travelInt = [-5, +2, +6, -1];
            const baseI = floorInt + (ceilInt - floorInt) * (0.75 * uBreath + 0.25 * ((driftSlow + 1) * 0.5));
            sliceInt = baseI + travelInt[sliceIdx] * (0.6 + this.microVariationDepth) + (thetaRipple * 10 * this.microVariationDepth);
        } else if (modeId === 'dual_afferent_weave') {
            const isPacinianSlice = (sliceIdx === 2);
            const krauseF = minF + (Math.min(76, maxF) - minF) * uFreqLead + (driftSlow * 5);
            const pacinianF = Math.max(82, maxF - 18) + (18 * ((driftMed + 1) * 0.5));
            sliceFreq = isPacinianSlice ? pacinianF : krauseF;

            const baseI = floorInt + (ceilInt - floorInt) * (0.7 * uBreath + 0.3 * ((driftSlow + 1) * 0.5));
            sliceInt = baseI + (thetaRipple * 14 * this.microVariationDepth);
        } else if (modeId === 'exhale_parasympathetic_velvet') {
            const baseF = minF + (maxF - minF) * (0.70 * uExhale + 0.30 * ((driftSlow + 1) * 0.5));
            sliceFreq = baseF + (driftMed * 5 * this.microVariationDepth);

            const baseI = floorInt + (ceilInt - floorInt) * uExhale;
            sliceInt = baseI + (thetaRipple * 12 * this.microVariationDepth);
        } else if (modeId === 'pudendal_dgn_reflex_wave' || modeId === 'sacral_reflex_driver') {
            // S2–S4 Dorsal Genital Nerve (DGN) Reflex Wave / Sacral Reflex Driver (20–42 Hz, optimal 33 Hz center; McGee & Grill 2016 Pattern #3 + #7)
            const dgnMinF = Math.max(18, Math.min(28, minF));
            const dgnMaxF = Math.max(dgnMinF + 8, Math.min(48, maxF));
            // Alternating IPI ratio around 33 Hz (Pattern #7: 20ms & 40ms IPI weave without >90 Hz INM- block or 100ms pauses)
            const altIpiMultipliers = [0.84, 1.16, 0.88, 1.12];
            const rampCenterF = dgnMinF + (dgnMaxF - dgnMinF) * (0.76 * uFreqLead + 0.24 * ((driftSlow + 1) * 0.5));
            sliceFreq = Math.max(dgnMinF, Math.min(dgnMaxF, rampCenterF * altIpiMultipliers[sliceIdx] + (driftMed * 2.5 * this.microVariationDepth)));

            // Continuous gap-free sacral integration envelope (never drops to 0) with 4-slice micro-crest
            const dgnSliceOffsets = [-2, +4, -1, +5];
            const baseI = Math.max(75, floorInt) + (ceilInt - Math.max(75, floorInt)) * (0.72 * uBreath + 0.28 * uExhale);
            sliceInt = baseI + dgnSliceOffsets[sliceIdx] + (thetaRipple * 9 * this.microVariationDepth);
        } else if (modeId === 'hypogastric_sympathetic_throb') {
            // T10–L2 Hypogastric Sympathetic Reflex Band (10–24 Hz; Boggs et al. 2006 & Woock et al. 2010)
            // Strictly below 26 Hz so pudendal afferents drive hypogastric excitation rather than >30 Hz suppression
            const hypoMinF = Math.max(10, Math.min(16, minF));
            const hypoMaxF = Math.max(hypoMinF + 4, Math.min(25, maxF));
            const throbOffsetsHz = [-1.5, +1.5, +2.5, -1.0];
            const baseF = hypoMinF + (hypoMaxF - hypoMinF) * (0.74 * uBreath + 0.26 * ((driftSlow + 1) * 0.5));
            sliceFreq = Math.max(10, Math.min(25, baseF + throbOffsetsHz[sliceIdx] + (driftMed * 2.0 * this.microVariationDepth)));

            // Deep slow smooth-muscle vascular throb contour across the 4x25ms sub-frames
            const vascularPulse = [+5, +8, -3, -6];
            const baseI = Math.max(74, floorInt) + (ceilInt - Math.max(74, floorInt)) * Math.pow(uBreath, 0.88);
            sliceInt = baseI + vascularPulse[sliceIdx] * (0.65 + this.microVariationDepth) + (thetaRipple * 10 * this.microVariationDepth);
        } else if (modeId === 'pudendal_hypogastric_coupled_arc') {
            // Biphasic Spinal Switch: Inhale recruits 12–20 Hz Hypogastric Sympathetic tone;
            // Exhale release crosses the 25 Hz switch into 28–44 Hz Pudendal–Sacral excitation
            const arcMinF = Math.max(10, Math.min(18, minF));
            const arcMaxF = Math.max(30, Math.min(50, maxF));
            const isExhaleRelease = uExhale >= 0.48;
            if (!isExhaleRelease) {
                // Sympathetic Hypogastric Build Phase (12–20 Hz)
                const sympSpan = Math.min(21, arcMinF + 8) - arcMinF;
                const sympBase = arcMinF + sympSpan * uBreath;
                const sympSlice = [-1, +1, +2, -1];
                sliceFreq = Math.max(10, Math.min(22, sympBase + sympSlice[sliceIdx]));
                const sympInt = [+4, +7, -2, -4];
                sliceInt = floorInt + (ceilInt - floorInt) * (0.45 + 0.50 * uBreath) + sympInt[sliceIdx];
            } else {
                // Sacral Pudendal Excitatory Release Phase (28–44 Hz around 33 Hz DGN optimum)
                const pudLow = Math.max(26, arcMaxF - 16);
                const pudCenter = pudLow + (arcMaxF - pudLow) * uExhale;
                const pudWeave = [0.88, 1.12, 0.92, 1.10];
                sliceFreq = Math.max(25, Math.min(arcMaxF, pudCenter * pudWeave[sliceIdx] + (driftMed * 3 * this.microVariationDepth)));
                const pudInt = [-1, +4, 0, +5];
                sliceInt = floorInt + (ceilInt - floorInt) * (0.65 + 0.35 * uExhale) + pudInt[sliceIdx] + (thetaRipple * 8 * this.microVariationDepth);
            }
        } else if (modeId === "l3_lst_tri_band_climax_drive") {
            // L3–L4 Lumbar Spinothalamic (LSt) Tri-Band Intra-Frame Multiplexer (16 / 33 / 68 Hz Triad):
            // Co-recruits T10–L2 Hypogastric (Slice 0: 16–20 Hz), S2–S4 Pudendal DGN (Slice 1: 31–35 Hz),
            // Krause TrkB+/Ret+ (Slice 2: 62–76 Hz), and Pudendal DGN Sustain (Slice 3: 33–40 Hz)
            // within the same 100ms frame so all three EPSP trains overlap inside the 100–250ms spinal integration window.
            const climaxOsc = (this.climaxActive && this.climaxStage !== "off")
                ? ((Math.sin(this.climaxPhaseRad) + 1.0) * 0.5)
                : ((Math.sin(tSlice * 2 * Math.PI * 0.35) + 1.0) * 0.5);
            const uTriDrive = Math.min(1.0, 0.58 * uFreqLead + 0.42 * climaxOsc);

            if (sliceIdx === 0) {
                // Slice 0 (0–25ms): T10–L2 Hypogastric Sympathetic Smooth-Muscle Emission Pulse (16–21 Hz)
                sliceFreq = Math.max(15, Math.min(22, 16 + 5 * uTriDrive + (driftSlow * 1.2)));
            } else if (sliceIdx === 1) {
                // Slice 1 (25–50ms): S2–S4 Pudendal Dorsal Nerve (DGN) Optimal Sacral Summation Peak (31–35 Hz)
                sliceFreq = Math.max(30, Math.min(36, 31 + 4 * uTriDrive + (driftMed * 1.5)));
            } else if (sliceIdx === 2) {
                // Slice 2 (50–75ms): Krause Corpuscle TrkB+/Ret+ High-Velocity Erogenous Surge (62–76 Hz)
                const kMax = Math.max(64, Math.min(78, maxF));
                sliceFreq = Math.max(58, Math.min(kMax, 60 + (kMax - 60) * uTriDrive + (driftMed * 3.0)));
            } else {
                // Slice 3 (75–100ms): S2–S4 Pudendal DGN Sacral Bridge & Sustain (33–41 Hz)
                sliceFreq = Math.max(31, Math.min(42, 33 + 8 * uTriDrive - (driftSlow * 1.5)));
            }

            const effFloor = Math.max(74, floorInt - 4);
            const effCeil = Math.max(98, ceilInt);
            const triCrestOffsets = [+2, +5, +7, +4];
            let rawTriInt = effFloor + (effCeil - effFloor) * Math.pow(uTriDrive, 0.72) + triCrestOffsets[sliceIdx] + (thetaRipple * 6 * this.microVariationDepth);

            // Apply per-slice Iso-Sensation balancing on Slice 2 (Krause 68 Hz) if user calibrated 60 Hz lower than 33 Hz
            if (sliceIdx === 2 && this.isoSensationBalanceEnabled && this.calibrationResult && Array.isArray(this.calibrationResult.stages)) {
                const st33 = this.calibrationResult.stages.find(s => s.referenceFreqHz === 33);
                const st60 = this.calibrationResult.stages.find(s => s.referenceFreqHz === 60);
                const p33 = Number(st33?.comfortPeakA) || 35;
                const p60 = Number(st60?.comfortPeakA) || 35;
                const krauseRatio = Math.max(0.84, Math.min(1.06, p60 / Math.max(1, p33)));
                rawTriInt *= krauseRatio;
            }
            sliceInt = rawTriInt;
        } else if (modeId === "pudendal_krause_climax_burst") {
            // Pudendal–Krause Climax Burst Wave (33–78 Hz Surge at 0.85–1.15 Hz Pelvic Contraction Cadence):
            // Optimized for 2x2" frenulum/glans + perineum bipolar montage:
            // - Slices 0 & 1 anchor the 31–42 Hz perineal bulbocavernosus & S2–S4 Pudendal DGN motor contraction reflex
            // - Slices 2 & 3 surge into 58–78 Hz frenulum/glans Krause TrkB+/Ret+ ON–OFF burst velocity at each contraction crest
            // - Distinct inter-burst unloading trough (68–74%) prevents axonal depolarization block and maximizes phasic contraction punch
            const burstPhase = (this.climaxActive && this.climaxStage !== "off")
                ? (this.climaxPhaseRad + sliceIdx * 0.14)
                : (tSlice * 2 * Math.PI * 0.95);
            const rawBurst = Math.sin(burstPhase);
            const uBurst = Math.pow((rawBurst + 1.0) * 0.5, 0.65); // Steep systolic contraction rise with crisp diastolic release

            const burstMinF = Math.max(28, Math.min(35, minF));
            const burstMaxF = Math.max(62, Math.min(80, maxF));
            if (sliceIdx === 0 || sliceIdx === 1) {
                // Perineal & Dorsal Nerve Motor Contraction Anchor (29–42 Hz around 33 Hz sacral optimum)
                const dgnOffset = sliceIdx === 1 ? 2.5 : -1.5;
                sliceFreq = Math.max(28, Math.min(44, burstMinF + 10 * uBurst + dgnOffset + (driftMed * 2.0 * this.microVariationDepth)));
            } else {
                // Frenulum & Glans Krause ON–OFF Burst Surge (sweeps from 36 Hz trough to 64–78 Hz crest)
                const krauseOffset = sliceIdx === 2 ? 5.0 : 2.0;
                sliceFreq = Math.max(burstMinF, Math.min(burstMaxF, burstMinF + (burstMaxF - burstMinF) * uBurst + krauseOffset + (driftMed * 2.5 * this.microVariationDepth)));
            }

            const burstFloor = Math.max(68, Math.min(76, floorInt - 8));
            const burstCeil = Math.max(98, ceilInt);
            const sliceSlopeInt = [+1, +4, +7, +4];
            sliceInt = burstFloor + (burstCeil - burstFloor) * uBurst + sliceSlopeInt[sliceIdx] * uBurst + (thetaRipple * 6 * this.microVariationDepth);
        } else if (modeId === 'theta_burst_spinal_windup') {
            // Continuous 5 Hz theta-rippled pulse packets riding over a steady 33 Hz sacral floor
            const thetaGate = 0.5 + 0.5 * Math.sin(tSlice * 2 * Math.PI * 5.0 + sliceIdx * 0.45);
            const fLo = Math.max(30, Math.min(40, minF));
            const fHi = Math.max(66, Math.min(96, maxF));
            sliceFreq = (sliceIdx === 0) ? 33 : (fLo + (fHi - fLo) * (0.45 * uFreqLead + 0.55 * thetaGate));
            sliceInt = Math.max(76, floorInt) + (ceilInt - Math.max(76, floorInt)) * (0.35 * uBreath + 0.65 * thetaGate);
        } else if (modeId === 'arousal_gatekeeper_tease') {
            // High-floor plateau edging wave alternating warm holds with lush swells
            const teaseWave = Math.pow(0.5 + 0.5 * Math.sin(tSlice * 2 * Math.PI * 0.14), 1.4);
            const fLo = Math.max(24, minF * 0.65);
            const fHi = Math.max(48, Math.min(72, maxF));
            sliceFreq = fLo + (fHi - fLo) * (0.55 * teaseWave + 0.45 * uFreqLead) + driftMed * 3 * this.microVariationDepth;
            sliceInt = Math.max(74, floorInt) + (ceilInt - Math.max(74, floorInt)) * (0.4 + 0.6 * teaseWave);
        } else if (modeId === 'root_hold_tip_shimmer') {
            // Interleaves steady 20-33 Hz grounding beats (slices 0, 2) with bright 60-80 Hz shimmer crests (slices 1, 3)
            const isTip = (sliceIdx % 2 === 1);
            sliceFreq = isTip
                ? Math.max(58, Math.min(84, maxF)) + driftMed * 4 * this.microVariationDepth
                : Math.max(18, Math.min(34, minF)) + driftSlow * 2;
            const shimmerMod = (isTip ? driftMed * 5 : driftSlow * 3) * (0.4 + this.microVariationDepth);
            sliceInt = (isTip ? ceilInt : Math.max(70, floorInt + 6)) - (1 - uBreath) * 10 + shimmerMod + thetaRipple * 4;
        } else if (modeId === 'phantom_caress_saltation') {
            // Traveling-wave caress sweeping smoothly across the 4 sub-frames with zero dead silence
            const ph = (tSlice * 1.15 + sliceIdx * 0.25) % 1.0;
            const glide = 0.5 - 0.5 * Math.cos(ph * 2 * Math.PI);
            sliceFreq = Math.max(38, minF) + (Math.min(70, maxF) - Math.max(38, minF)) * glide + driftSlow * 3;
            sliceInt = Math.max(70, floorInt) + (ceilInt - Math.max(70, floorInt)) * (0.35 + 0.65 * glide);
        } else {
            // stochastic_anti_habituation
            const triWave = (
                Math.sin(tSlice * 2 * Math.PI * 0.17) +
                Math.sin(tSlice * 2 * Math.PI * 0.17 * SQRT2) +
                Math.sin(tSlice * 2 * Math.PI * 0.17 * PHI)
            ) / 3.0;
            const normTri = (triWave + 1.0) * 0.5;
            sliceFreq = minF + (maxF - minF) * (0.45 * uFreqLead + 0.55 * normTri) + (thetaRipple * 6 * this.microVariationDepth);
            sliceInt = floorInt + (ceilInt - floorInt) * (0.50 * uBreath + 0.50 * normTri) + (driftMed * 15 * this.microVariationDepth);
        }

        return { sliceFreq, sliceInt };
    }

    /**
     * Synthesizes a 100ms frame (4 x 25ms slices) tailored for Krause Corpuscles & Mechanoreceptors
     * on Channel A, with continuous anti-desensitization variation, smooth pattern crossfading,
     * and bounded target power modulation.
     */
    synthesize100msSlices(nowMs = Date.now()) {
        if (!this._startTimeMs) this._startTimeMs = nowMs;
        if (!this._lastPatternSwitchMs) this._lastPatternSwitchMs = nowMs;

        // If Target Power Calibration Assistant is active, lock synthesis to a pure, steady reference carrier
        // for the current calibration stage so the user calibrates true hardware sensation without envelope surfing.
        if (this.calibrationActive) {
            const calStage = COYOTE_CALIBRATION_STAGES[this.calibrationStageIndex] || COYOTE_CALIBRATION_STAGES[0];
            this.receptorMode = calStage.receptorMode;
            this.freqMinHz = calStage.freqMinHz;
            this.freqMaxHz = calStage.freqMaxHz;
            this.updateTargetPowerModulation(nowMs);
            const refHz = calStage.referenceFreqHz || 33;
            const refEnv = calStage.referenceEnvelopePct || 92;
            const freqHzA = [
                clampInt(refHz - 1, 10, 200, refHz),
                clampInt(refHz, 10, 200, refHz),
                clampInt(refHz + 1, 10, 200, refHz),
                clampInt(refHz, 10, 200, refHz)
            ];
            const intA = [
                clampInt(refEnv - 2, 0, 100, 90),
                clampInt(refEnv, 0, 100, 92),
                clampInt(refEnv + 1, 0, 100, 93),
                clampInt(refEnv - 1, 0, 100, 91)
            ];
            return {
                freqHzA,
                intA,
                freqHzB: [...freqHzA],
                intB: [0, 0, 0, 0],
                receptorMode: this.receptorMode,
                isCrossfadingPattern: false,
                baseTargetStrengthA: this.baseTargetStrengthA,
                modulatedTargetStrengthA: this.modulatedTargetStrengthA,
                inReliefDip: false,
                inPeakAccent: false,
                inOffTransient: false,
                inAfterglowCycle: false,
                calibrationActive: true,
                calibrationStageIndex: this.calibrationStageIndex
            };
        }

        // Step 4-Stage Climax Escalation & Wind-Up Engine phase and stage timers
        this._stepClimaxEscalation(nowMs);
        this._stepEdgeHold(nowMs);

        const inClimaxWindUpOrSummit = Boolean(
            this.climaxActive && (this.climaxStage === 'wind_up' || this.climaxStage === 'summit')
        );

        const hasLiveExternalBreath = Boolean(
            this.syncHarmony && (nowMs - (this._lastHarmonicTickMs || 0)) < 2500
        );

        // Check timed pattern switching whenever external Harmonic Sync is not actively driving turnovers
        if (!inClimaxWindUpOrSummit && !this._edgeActive && !hasLiveExternalBreath && (this.patternSwitchMode === 'timed_sequential' || this.patternSwitchMode === 'timed_shuffle')) {
            const intervalMs = Math.max(10, this.patternSwitchIntervalSec || 45) * 1000;
            if ((nowMs - this._lastPatternSwitchMs) >= intervalMs) {
                this.advancePatternNow(nowMs);
            }
        }

        // Update bounded target power modulation on each tick
        this.updateTargetPowerModulation(nowMs);

        const elapsedSec = Math.max(0, (nowMs - this._startTimeMs) / 1000);
        const minF = Math.min(this.freqMinHz, this.freqMaxHz);
        const maxF = Math.max(minF + 4, Math.max(this.freqMinHz, this.freqMaxHz));
        const floorInt = Math.min(this.steadyFloorPct, this.steadyCeilingPct);
        const ceilInt = Math.max(floorInt + 2, Math.max(this.steadyFloorPct, this.steadyCeilingPct));

        // Evaluate pattern crossfade progress if transitioning between two receptor modes
        let isCrossfadingPattern = false;
        let xfadeAlpha = 1.0;
        if (this._prevReceptorMode && this._crossfadeStartMs > 0) {
            const xfadeElapsed = nowMs - this._crossfadeStartMs;
            const xfadeDur = Math.max(200, this.patternCrossfadeDurationMs || 1800);
            if (xfadeElapsed >= 0 && xfadeElapsed < xfadeDur) {
                isCrossfadingPattern = true;
                xfadeAlpha = 0.5 - 0.5 * Math.cos((xfadeElapsed / xfadeDur) * Math.PI);
            } else {
                this._prevReceptorMode = null;
                this._crossfadeStartMs = 0;
            }
        }

        // Use external Harmonic Sync breathWave when live ticks are arriving; otherwise run the internal 10s respiratory wave
        // and fire peak / turnover hooks so pattern rotation, inhale crests, and Mode 2 exhale OFF-flares always work.
        const internalPhase = elapsedSec * 2 * Math.PI * 0.10;
        const internalWave = Math.sin(internalPhase);
        const internalDeriv = Math.cos(internalPhase);
        if (!hasLiveExternalBreath) {
            if (this._prevInternalDeriv !== undefined) {
                if (this._prevInternalDeriv > 0 && internalDeriv <= 0) {
                    this.onHarmonicPeak(nowMs);
                } else if (this._prevInternalDeriv < 0 && internalDeriv >= 0) {
                    this.onHarmonicTurnover(nowMs);
                }
            }
            this._prevInternalDeriv = internalDeriv;
        }
        const rawBreathWave = hasLiveExternalBreath ? this._breathWave : internalWave;
        const rawBreathDeriv = hasLiveExternalBreath ? this._breathDerivative : internalDeriv;
        const shiftedBreath = this._getPhaseShiftedBreath(rawBreathWave, rawBreathDeriv);
        const activeBreathWave = shiftedBreath.wave;
        const activeBreathDeriv = shiftedBreath.deriv;

        // Normalized respiratory position u in [0.0, 1.0]
        const uBreath = (activeBreathWave + 1.0) * 0.5;
        const uExhale = (1.0 - activeBreathWave) * 0.5;

        // Cooperative ACR Velocity Phase Lead (+20° / 0.35 rad): advances frequency along +dI/dt
        const uFreqLead = this.acrVelocityLeadEnabled
            ? Math.max(0.0, Math.min(1.0, uBreath + (activeBreathDeriv * 0.18)))
            : uBreath;

        const inOffTransient = Boolean(
            this.peakAccentEnabled &&
            nowMs >= this._peakAccentUntilMs &&
            nowMs < this._offTransientUntilMs
        );

        const freqHzA = [55, 55, 55, 55];
        const intA = [80, 80, 80, 80];

        for (let sliceIdx = 0; sliceIdx < 4; sliceIdx++) {
            const tSlice = elapsedSec + (sliceIdx * 0.025);

            // Incommensurate Golden-Ratio (phi) & sqrt(2) LFOs for non-repeating anti-habituation drift
            const driftSlow = Math.sin(tSlice * 2 * Math.PI * 0.23) * 0.55 +
                              Math.sin(tSlice * 2 * Math.PI * (0.23 * PHI)) * 0.45;
            const driftMed = Math.sin(tSlice * 2 * Math.PI * (0.65 * SQRT2));
            // 5.5 Hz Theta micro-ripple across the 4x25ms slices to continuously re-excite RA-LTMRs
            const thetaRipple = Math.sin((tSlice * 2 * Math.PI * 5.5) + (sliceIdx * Math.PI * 0.5));

            const activeEval = this._evaluateModeSlice(
                this.receptorMode, sliceIdx, minF, maxF, floorInt, ceilInt,
                uBreath, uExhale, uFreqLead, activeBreathDeriv, driftSlow, driftMed, thetaRipple, tSlice, inOffTransient
            );

            let sliceFreq = activeEval.sliceFreq;
            let sliceInt = activeEval.sliceInt;

            // Smooth cosine crossfade from previous receptor profile if a pattern switch is in progress
            if (isCrossfadingPattern && this._prevReceptorMode) {
                const pMinF = Math.min(this._prevFreqMinHz, this._prevFreqMaxHz);
                const pMaxF = Math.max(pMinF + 4, Math.max(this._prevFreqMinHz, this._prevFreqMaxHz));
                const prevEval = this._evaluateModeSlice(
                    this._prevReceptorMode, sliceIdx, pMinF, pMaxF, floorInt, ceilInt,
                    uBreath, uExhale, uFreqLead, activeBreathDeriv, driftSlow, driftMed, thetaRipple, tSlice, inOffTransient
                );
                sliceFreq = prevEval.sliceFreq * (1.0 - xfadeAlpha) + activeEval.sliceFreq * xfadeAlpha;
                sliceInt = prevEval.sliceInt * (1.0 - xfadeAlpha) + activeEval.sliceInt * xfadeAlpha;
            }

            // Apply Macro-Scale C-LTMR Afterglow Valley (every M breath cycles) to reset cumulative Q_thresh adaptation
            if (this._inAfterglowCycle && this.afterglowCycleEnabled) {
                sliceFreq = 32 + (10 * ((driftSlow + 1) * 0.5)); // 32–42 Hz gentle C-LTMR / low-Krause recovery band
                sliceInt = Math.max(58, Math.min(74, Math.round(sliceInt * 0.80)));
            }

            // Apply Bounded 1/f Ornstein-Uhlenbeck Aperiodic Stochastic Resonance Jitter (±3 Hz, ±3%)
            const ouJitter = this._stepOrnsteinUhlenbeckJitter(sliceIdx);
            sliceFreq += ouJitter.dfHz;
            sliceInt += ouJitter.dIntPct;

            // Enforce spinal & autonomic frequency ceilings when not crossfading
            if (!isCrossfadingPattern) {
                if (this.receptorMode === 'l6_dgc_excitatory_weave') {
                    sliceFreq = Math.max(28, Math.min(77, sliceFreq));
                } else if (this.receptorMode === 'hypogastric_sympathetic_throb') {
                    // Keep strictly inside the <= 25 Hz hypogastric reflex excitation band (avoiding >= 30 Hz suppression)
                    sliceFreq = Math.max(10, Math.min(25, sliceFreq));
                } else if (this.receptorMode === 'pudendal_dgn_reflex_wave') {
                    // Keep inside the 18–48 Hz pudendal dorsal genital nerve excitatory band
                    sliceFreq = Math.max(18, Math.min(48, sliceFreq));
                }
            }

            // Apply Periodic Anti-Desensitization Refractory Relief Dip (brief 250ms hyperpolarizing dip)
            if (nowMs < this._reliefDipUntilMs) {
                sliceInt *= 0.72;
                sliceFreq = Math.max(minF, sliceFreq - 10);
            } else if (nowMs < this._peakAccentUntilMs || nowMs < this._cellPulseUntilMs) {
                sliceInt = Math.min(100, sliceInt + 8);
                sliceFreq = Math.min(maxF, sliceFreq + 6);
            } else if (inOffTransient && this.receptorMode !== 'trkB_ret_biomimetic_psth') {
                // Trigger subtle OFF-transient frequency flare across all modes when Peak & Pulse Crest is enabled
                sliceFreq = Math.min(maxF, sliceFreq + 7);
            }

            // Apply Real-Time Audio-Tactile Envelope Follower & Isochronic Sub-Frame Phase Lock
            if (this.audioCoupleMode !== 'off') {
                const aDepth = Math.max(0.04, Math.min(0.35, Number(this.audioCoupleDepth) || 0.16));
                if (this.audioCoupleMode === 'jukebox_rms' || this.audioCoupleMode === 'hybrid_audio_iso') {
                    const envSlice = Number(this._audioSubFrameEnv[sliceIdx] ?? this._audioRmsLevel) || 0;
                    const centeredEnv = envSlice - 0.30;
                    sliceInt += centeredEnv * 36 * aDepth;
                    sliceFreq += centeredEnv * 12 * aDepth;
                }
                if (this.audioCoupleMode === 'isochronic_phase' || this.audioCoupleMode === 'hybrid_audio_iso') {
                    const isoHz = Math.max(0.5, Math.min(40, Number(this._isochronicPulseHz) || 6.0));
                    const isoWave = Math.sin(tSlice * 2 * Math.PI * isoHz);
                    sliceInt += isoWave * (24 * aDepth);
                    sliceFreq += isoWave * (5 * aDepth);
                }
            }

            freqHzA[sliceIdx] = clampInt(Math.round(sliceFreq), 10, 200, 55);
            intA[sliceIdx] = clampInt(Math.round(sliceInt), 0, 100, 80);
        }

        // Synthesize Channel B 4x25ms slices when Dual-Channel Mode (!channelAOnly) is active
        const isDual = Boolean(this.gatekeeper && !this.gatekeeper.channelAOnly);
        const freqHzB = [...freqHzA];
        const intB = [0, 0, 0, 0];

        if (isDual) {
            const bMode = this.channelBMode || "complementary_split";
            const minFB = Math.min(this.freqMinHzB, this.freqMaxHzB);
            const maxFB = Math.max(minFB + 4, Math.max(this.freqMinHzB, this.freqMaxHzB));
            const floorIntB = Math.min(this.steadyFloorPctB, this.steadyCeilingPctB);
            const ceilIntB = Math.max(floorIntB + 2, Math.max(this.steadyFloorPctB, this.steadyCeilingPctB));

            if (bMode === "mirror_a") {
                for (let k = 0; k < 4; k++) {
                    freqHzB[k] = freqHzA[k];
                    intB[k] = intA[k];
                }
            } else if (bMode === "climax_triad_split") {
                // Dedicated Dual-Zone L3–L4 LSt Climax Triad Split:
                // Channel B locks onto deep T10–L2 Hypogastric (15–21 Hz in Slices 0 & 2) + S2–S4 Pudendal DGN (31–35 Hz in Slices 1 & 3)
                const climaxOsc = (this.climaxActive && this.climaxStage !== "off")
                    ? ((Math.sin(this.climaxPhaseRad) + 1.0) * 0.5)
                    : ((Math.sin(elapsedSec * 2 * Math.PI * 0.35) + 1.0) * 0.5);
                const uTriDriveB = Math.min(1.0, 0.55 * uFreqLead + 0.45 * climaxOsc);
                const hypoBaseF = clampInt(Math.round(15 + 6 * uTriDriveB), 14, 22, 18);
                const dgnBaseF = clampInt(Math.round(31 + 4 * uTriDriveB), 30, 36, 33);
                freqHzB[0] = hypoBaseF;
                freqHzB[1] = dgnBaseF;
                freqHzB[2] = clampInt(hypoBaseF + 1, 15, 23, 19);
                freqHzB[3] = clampInt(dgnBaseF + 1, 31, 37, 34);
                const baseIntB = Math.round(Math.max(82, floorIntB) + (Math.max(97, ceilIntB) - Math.max(82, floorIntB)) * Math.pow(uTriDriveB, 0.80));
                const triadOffsetsB = [+4, +6, +3, +5];
                for (let k = 0; k < 4; k++) {
                    const ouB = this._stepOrnsteinUhlenbeckJitter(k, true);
                    intB[k] = clampInt(Math.round(baseIntB + triadOffsetsB[k] + ouB.dIntPct), 0, 100, 88);
                }
            } else {
                // "complementary_split", "antiphase_breath", or "bilateral_pan"
                const useAntiphase = (bMode === "antiphase_breath");
                const uBreathB = useAntiphase ? uExhale : uBreath;
                const uExhaleB = useAntiphase ? uBreath : uExhale;
                const derivB = useAntiphase ? (-activeBreathDeriv) : activeBreathDeriv;
                const uFreqLeadB = this.acrVelocityLeadEnabled
                    ? Math.max(0.0, Math.min(1.0, uBreathB + (derivB * 0.18)))
                    : uBreathB;
                const effProfileB = useAntiphase ? this.receptorMode : (this.receptorModeB || "hypogastric_sympathetic_throb");
                const effMinFB = useAntiphase ? minF : minFB;
                const effMaxFB = useAntiphase ? maxF : maxFB;

                for (let sliceIdx = 0; sliceIdx < 4; sliceIdx++) {
                    const tSlice = elapsedSec + (sliceIdx * 0.025);
                    const driftSlowB = Math.cos(tSlice * 2 * Math.PI * 0.21) * 0.55 +
                                       Math.sin(tSlice * 2 * Math.PI * (0.21 * PHI)) * 0.45;
                    const driftMedB = Math.cos(tSlice * 2 * Math.PI * (0.61 * SQRT2));
                    const thetaRippleB = Math.cos((tSlice * 2 * Math.PI * 5.5) + (sliceIdx * Math.PI * 0.5));

                    const evalB = this._evaluateModeSlice(
                        effProfileB, sliceIdx, effMinFB, effMaxFB, floorIntB, ceilIntB,
                        uBreathB, uExhaleB, uFreqLeadB, derivB, driftSlowB, driftMedB, thetaRippleB, tSlice, inOffTransient
                    );
                    let sFreqB = evalB.sliceFreq;
                    let sIntB = evalB.sliceInt;

                    const ouB = this._stepOrnsteinUhlenbeckJitter(sliceIdx, true);
                    sFreqB += ouB.dfHz;
                    sIntB += ouB.dIntPct;

                    if (effProfileB === "l6_dgc_excitatory_weave") {
                        sFreqB = Math.max(28, Math.min(77, sFreqB));
                    } else if (effProfileB === "hypogastric_sympathetic_throb") {
                        sFreqB = Math.max(10, Math.min(25, sFreqB));
                    } else if (effProfileB === "pudendal_dgn_reflex_wave") {
                        sFreqB = Math.max(18, Math.min(48, sFreqB));
                    }

                    if (nowMs < this._reliefDipUntilMs) {
                        sIntB *= 0.72;
                        sFreqB = Math.max(effMinFB, sFreqB - 8);
                    } else if (nowMs < this._peakAccentUntilMs || nowMs < this._cellPulseUntilMs) {
                        sIntB = Math.min(100, sIntB + 7);
                    }

                    if (this.audioCoupleMode !== "off") {
                        const aDepth = Math.max(0.04, Math.min(0.35, Number(this.audioCoupleDepth) || 0.16));
                        if (this.audioCoupleMode === "jukebox_rms" || this.audioCoupleMode === "hybrid_audio_iso") {
                            const envSlice = Number(this._audioSubFrameEnv[sliceIdx] ?? this._audioRmsLevel) || 0;
                            const centeredEnv = envSlice - 0.30;
                            sIntB += centeredEnv * 34 * aDepth;
                            sFreqB += centeredEnv * 10 * aDepth;
                        }
                        if (this.audioCoupleMode === "isochronic_phase" || this.audioCoupleMode === "hybrid_audio_iso") {
                            const isoHz = Math.max(0.5, Math.min(40, Number(this._isochronicPulseHz) || 6.0));
                            const isoWave = Math.sin(tSlice * 2 * Math.PI * isoHz);
                            sIntB += isoWave * (22 * aDepth);
                        }
                    }

                    freqHzB[sliceIdx] = clampInt(Math.round(sFreqB), 10, 200, 20);
                    intB[sliceIdx] = clampInt(Math.round(sIntB), 0, 100, 80);
                }
            }

            // Bilateral Spatial Panning ("bilateral_pan" mode or coupleBilateralPan checkbox)
            if (bMode === "bilateral_pan" || this.coupleBilateralPan) {
                const activePan = (Math.abs(this._bilateralPan) > 0.01)
                    ? this._bilateralPan
                    : (Math.sin(elapsedSec * 2 * Math.PI * 0.35) * 0.85);
                const gainA = Math.max(0.25, Math.min(1.0, 1.0 - Math.max(0, activePan) * 0.72));
                const gainB = Math.max(0.25, Math.min(1.0, 1.0 + Math.min(0, activePan) * 0.72));
                for (let k = 0; k < 4; k++) {
                    intA[k] = clampInt(Math.round(intA[k] * gainA), 0, 100, 0);
                    intB[k] = clampInt(Math.round(intB[k] * gainB), 0, 100, 0);
                }
            }
        } else if (this.coupleBilateralPan) {
            const modA = 1.0 - (Math.abs(this._bilateralPan) * 0.08);
            for (let k = 0; k < 4; k++) {
                intA[k] = clampInt(Math.round(intA[k] * modA), 0, 100, 0);
            }
        }

        // Re-evaluate target power modulation using the exact synthesized 4-slice mean frequencies for Channel A & Channel B
        const liveMeanHz = (this.receptorMode === 'l3_lst_tri_band_climax_drive')
            ? ((freqHzA[0] + freqHzA[1] + freqHzA[3]) / 3.0)
            : ((freqHzA[0] + freqHzA[1] + freqHzA[2] + freqHzA[3]) * 0.25);
        const liveMeanHzB = isDual
            ? ((freqHzB[0] + freqHzB[1] + freqHzB[2] + freqHzB[3]) * 0.25)
            : null;
        this.updateTargetPowerModulation(nowMs, liveMeanHz, liveMeanHzB);

        return {
            freqHzA,
            intA,
            freqHzB,
            intB,
            receptorMode: this.receptorMode,
            channelBMode: this.channelBMode,
            receptorModeB: this.receptorModeB,
            isCrossfadingPattern,
            baseTargetStrengthA: this.baseTargetStrengthA,
            modulatedTargetStrengthA: this.modulatedTargetStrengthA,
            baseTargetStrengthB: this.baseTargetStrengthB,
            modulatedTargetStrengthB: this.modulatedTargetStrengthB,
            inReliefDip: nowMs < this._reliefDipUntilMs,
            inPeakAccent: nowMs < this._peakAccentUntilMs,
            inOffTransient,
            inAfterglowCycle: Boolean(this._inAfterglowCycle && this.afterglowCycleEnabled),
            inCellMicroPulse: nowMs < this._cellPulseUntilMs,
            audioCoupleMode: this.audioCoupleMode,
            audioRmsLevel: this._audioRmsLevel,
            isoSensationScaleFactor: this.isoSensationScaleFactor,
            isoSensationScaleFactorB: this.isoSensationScaleFactorB,
            climaxActive: Boolean(this.climaxActive && this.climaxStage !== 'off'),
            climaxStage: this.climaxStage,
            climaxWaveHz: this.climaxWaveHz
        };
    }

    /** Resets the cumulative Glans A RMS fatigue/dose tracker (called on fresh session or manual reset). */
    resetGlansDoseTracker(nowMs = Date.now()) {
        this._glansDoseMaMin = 0;
        this._glansHighLoadSec = 0;
        this._glansDoseLastMs = nowMs;
        this._glansRmsRolling = [];
        this._glansRollingLastMs = 0;
        this._glansDoseLastActiveMs = nowMs;
    }

    /** Integrates live Glans A RMS dose (mA·min) and 10-minute rolling mean RMS for Plateau Dose Guard. */
    _updateGlansDoseTracker(nowMs = Date.now(), armedNow = false) {
        if (!armedNow || this.hardwareBackend !== 'focstim_v4') {
            this._glansDoseLastMs = 0;
            return;
        }
        // Auto-reset if > 10 min elapsed since previous armed activity (fresh sitting)
        if (this._glansDoseLastActiveMs > 0 && (nowMs - this._glansDoseLastActiveMs) > 600000) {
            this.resetGlansDoseTracker(nowMs);
        }
        this._glansDoseLastActiveMs = nowMs;
        const rmsA = Number(this.focstimManager?.telemetry?.rms_mA?.[0]) || 0;
        if (this._glansDoseLastMs > 0 && nowMs > this._glansDoseLastMs) {
            const dtSec = Math.min(2.0, (nowMs - this._glansDoseLastMs) / 1000);
            if (rmsA > 0.2) {
                this._glansDoseMaMin += rmsA * (dtSec / 60.0);
                if (rmsA >= 10.0) {
                    this._glansHighLoadSec += dtSec;
                }
            }
        }
        this._glansDoseLastMs = nowMs;
        // Sample 10-minute rolling window every 2 s (max 300 entries)
        if (this._glansRollingLastMs === 0 || (nowMs - this._glansRollingLastMs) >= 2000) {
            this._glansRollingLastMs = nowMs;
            this._glansRmsRolling.push({ tMs: nowMs, rmsA });
            const cutoff = nowMs - 600000;
            while (this._glansRmsRolling.length > 0 && this._glansRmsRolling[0].tMs < cutoff) {
                this._glansRmsRolling.shift();
            }
        }
    }

    /** Returns live Glans A fatigue/dose & Climax Headroom Reserve status calibrated to 3P session telemetry. */
    getGlansDoseSnapshot(nowMs = Date.now()) {
        const cutoff = nowMs - 600000;
        let sumRms = 0;
        let cntRms = 0;
        for (const p of this._glansRmsRolling) {
            if (p.tMs >= cutoff) { sumRms += p.rmsA; cntRms++; }
        }
        const rolling10mGlansRmsMa = cntRms > 0 ? Number((sumRms / cntRms).toFixed(1)) : 0;
        const glansDoseMaMin = Number((this._glansDoseMaMin || 0).toFixed(1));
        const highLoadMin = Number(((this._glansHighLoadSec || 0) / 60).toFixed(1));
        let fatigueLevel = 'fresh';
        if (glansDoseMaMin >= 550 || rolling10mGlansRmsMa >= 11.5) fatigueLevel = 'saturated';
        else if (glansDoseMaMin >= 320 || rolling10mGlansRmsMa >= 10.0) fatigueLevel = 'elevated';
        else if (glansDoseMaMin >= 180 || rolling10mGlansRmsMa >= 8.5) fatigueLevel = 'warm';

        const ceil = Math.min(FOCSTIM_HARD_CEILING_MAX, Number(this.gatekeeper ? this.gatekeeper.userLimitA : 75) || 75);
        const reservePct = Math.max(0, Math.min(30, Number(this.focstimClimaxReservePct) || 0));
        const climaxOn = Boolean(this.climaxActive && this.climaxStage !== 'off');
        const plateauCeil = reservePct > 0 ? Math.max(1, Number((ceil * (1 - reservePct / 100)).toFixed(1))) : ceil;
        const knobPct = Number(this.focstimManager?.telemetry?.knob_pct || 0);
        const adaptPausedByGuard = Boolean(
            this.focstimDoseGuardEn &&
            this.focstimAdaptComp &&
            !climaxOn &&
            (fatigueLevel === 'elevated' || fatigueLevel === 'saturated' || knobPct >= 70.0)
        );
        return {
            glansDoseMaMin,
            rolling10mGlansRmsMa,
            highLoadMin,
            fatigueLevel,
            climaxReservePct: reservePct,
            reserveActive: Boolean(this.hardwareBackend === 'focstim_v4' && !climaxOn && reservePct > 0),
            plateauCeil,
            ceil,
            doseGuardEn: Boolean(this.focstimDoseGuardEn),
            adaptPausedByGuard
        };
    }

    _buildFocStimStateSnapshot(nowMs = Date.now(), overrideInDrop = null) {
        const elapsedSec = Math.max(0, (nowMs - (this._startTimeMs || nowMs)) / 1000);
        const internalPhase = elapsedSec * 2 * Math.PI * 0.10;
        const hasLiveExternalBreath = Boolean(
            this.syncHarmony && (nowMs - (this._lastHarmonicTickMs || 0)) < 2500
        );
        const rawBreathWave = hasLiveExternalBreath ? this._breathWave : Math.sin(internalPhase);
        const rawBreathDeriv = hasLiveExternalBreath ? this._breathDerivative : Math.cos(internalPhase);
        const shiftedBreath = this._getPhaseShiftedBreath(rawBreathWave, rawBreathDeriv);
        const inDrop = overrideInDrop !== null
            ? Boolean(overrideInDrop)
            : Boolean(this.gatekeeper && this.gatekeeper.inFractionationDrop);
        const isArmed = Boolean(this.gatekeeper && this.gatekeeper.armed);
        const ceil = Math.min(FOCSTIM_HARD_CEILING_MAX, Number(this.gatekeeper ? this.gatekeeper.userLimitA : 75) || 75);
        // FOC-Stim backend: during an active climax the ESP applies `boost` / `landing_pct` to `power` itself,
        // so send the un-boosted level to avoid double application. Coyote behaviour unchanged.
        const climaxOn = Boolean(this.climaxActive && this.climaxStage !== 'off');
        const rawPowerA = (this.hardwareBackend === 'focstim_v4' && climaxOn)
            ? Number(this._focstimBaseTargetA || this.baseTargetStrengthA || 0)
            : Number(this.modulatedTargetStrengthA || this.baseTargetStrengthA || 0);
        const focstimTestLiveEarly = (this._focstimTestUpdatedMs > 0) && (nowMs - this._focstimTestUpdatedMs) < 10000;
        const reservePct = Math.max(0, Math.min(30, Number(this.focstimClimaxReservePct) || 0));
        // Climax Headroom Reserve: keep top N% of ceiling reserved during plateau so Wind-Up/Summit always surges cleanly
        const effectivePlateauCeil = (this.hardwareBackend === 'focstim_v4' && !climaxOn && !this.calibrationActive && !focstimTestLiveEarly && reservePct > 0)
            ? Math.max(1, Number((ceil * (1 - reservePct / 100)).toFixed(1)))
            : ceil;
        const power = isArmed ? Math.min(effectivePlateauCeil, rawPowerA) : 0;
        const baseSlew = Number(this.gatekeeper && this.gatekeeper.maxDeltaPerSecond) || 4.0;
        let slew = baseSlew;
        if (this.powerModMode === 'breath_surf' || this.powerModMode === 'ramp_and_surf') {
            const effPeriodS = (this._breathPeriodSec > 0 && (nowMs - this._breathPeriodUpdatedMs) < 5000)
                ? this._breathPeriodSec
                : 10.0;
            const inhaleSec = Math.max(1.2, effPeriodS * (Number(this._inhaleRatio) || 0.40));
            const surfDepth = Math.max(1, Number(this.powerModDepthSteps) || 3);
            const requiredSurfSlew = (Math.PI * 0.65 * surfDepth) / inhaleSec;
            slew = Math.min(35.0, Math.max(baseSlew, Number(requiredSurfSlew.toFixed(1))));
        }

        let isCrossfadingPattern = false;
        let crossfadeAlpha = 1.0;
        if (this._prevReceptorMode && this._crossfadeStartMs > 0) {
            const xfadeElapsed = nowMs - this._crossfadeStartMs;
            const xfadeDur = Math.max(200, this.patternCrossfadeDurationMs || 1800);
            if (xfadeElapsed >= 0 && xfadeElapsed < xfadeDur) {
                isCrossfadingPattern = true;
                crossfadeAlpha = 0.5 - 0.5 * Math.cos((xfadeElapsed / xfadeDur) * Math.PI);
            }
        }

        let climaxProgress01 = 0.0;
        if (this.climaxActive && this.climaxStage !== 'off') {
            // continuous progress (the UI snapshot rounds to whole percent, which stepped the device's level ramp)
            let stageDur = 0;
            if (this.climaxStage === 'wind_up') stageDur = Math.max(5, Number(this.climaxWindUpSec) || 45);
            else if (this.climaxStage === 'summit') stageDur = Math.max(5, Number(this.climaxSummitSec) || 35);
            else if (this.climaxStage === 'afterglow') stageDur = Math.max(5, Number(this.climaxAfterglowSec) || 30);
            const stageElapsed = this._climaxStageStartMs > 0 ? Math.max(0, (nowMs - this._climaxStageStartMs) / 1000) : 0;
            climaxProgress01 = stageDur > 0 ? Math.max(0, Math.min(1, stageElapsed / stageDur)) : 0;
        }

        const isoHz = Math.max(0.5, Math.min(40, Number(this._isochronicPulseHz) || 6.0));
        const isoMod = (this.audioCoupleMode === 'isochronic_phase' || this.audioCoupleMode === 'hybrid_audio_iso')
            ? Math.sin(elapsedSec * 2 * Math.PI * isoHz)
            : 0.0;
        // Isochronic phase lock: read the true phase of the audio pulse and send it with its rate. The device
        // regenerates the modulation at its own 100 Hz tick, so the host frame rate no longer limits or aliases it.
        // The phase is advanced by the stim-path lag and pulled back by the audio output latency, so touch and
        // sound land together (touch slightly early is tolerated better than touch late).
        let isoLockHz = 0;
        let isoLockPhase = 0;
        const activeIsoProvider = (typeof this._focstimSyncTestProvider === 'function')
            ? this._focstimSyncTestProvider
            : sharedIsochronicPhaseProvider;
        if (typeof activeIsoProvider === 'function') {
            try {
                const p = activeIsoProvider();
                if (p && Number.isFinite(p.hz) && p.hz >= 0.4 && p.hz <= 40 && Number.isFinite(p.phase01)) {
                    const leadSec = (Number(this.focstimIsoLeadMs) || 0) / 1000 - (Number(p.latencySec) || 0);
                    const ph = p.phase01 + p.hz * leadSec;
                    isoLockHz = p.hz;
                    isoLockPhase = ph - Math.floor(ph);
                }
            } catch (_) {
                isoLockHz = 0;
            }
        }
        const isoDepth = (this.audioCoupleMode === 'isochronic_phase' || this.audioCoupleMode === 'hybrid_audio_iso')
            ? this.audioCoupleDepth
            : 0.0;
        const audioDepth = (this.audioCoupleMode === 'jukebox_rms' || this.audioCoupleMode === 'hybrid_audio_iso')
            ? this.audioCoupleDepth
            : 0.0;

        const stutterTick = Boolean(this._stutterRisingEdgePending || nowMs < this._stutterPulseUntilMs);
        this._stutterRisingEdgePending = false;

        // Breath period: harmonic cycle_period_s when synced (0 if stale/unknown -> ESP estimates), else internal 10s.
        const breathPeriodSec = this.syncHarmony
            ? ((this._breathPeriodSec > 0 && (nowMs - this._breathPeriodUpdatedMs) < 2000) ? this._breathPeriodSec : 0)
            : 10.0;
        const pan2d = this._computeFocStimPan2d(nowMs, shiftedBreath.wave);

        // Engine 2 Mode 14 contraction series: fired once per climax when the summit reaches 80 % (Phasic Expulsion / Autonomous Edge-Surf Summit)
        const allowAutoSeries = (this.climaxProfile === 'phasic_expulsion' || this.climaxProfile === 'autonomous_edge_surf');
        if (this.climaxActive && this.climaxStage === 'summit' && allowAutoSeries) {
            if (!this._focstimCxFired && climaxProgress01 >= 0.8) {
                this.triggerFocStimContractionSeries(nowMs, false);
            }
        } else {
            this._focstimCxFired = false;
        }
        const focstimTestLive = (this._focstimTestUpdatedMs > 0) && (nowMs - this._focstimTestUpdatedMs) < 10000;
        let calToneHz = 0, calToneMa = 0, calTonePps = 50;
        if (this.calibrationActive && this.hardwareBackend === 'focstim_v4') {
            if (this.gatekeeper) {
                this.gatekeeper.currentStrengthA = this.calibrationStageStrengthA;
            }
            if (!focstimTestLive) {
                // Calibration Assistant: a pure 700 Hz reference at the stage's burst rate, stage power mapped linearly to mA,
                // so the marks are absolute currents (-> Q0 anchors) independent of any previous level curve
                const calSt = COYOTE_CALIBRATION_STAGES[this.calibrationStageIndex] || COYOTE_CALIBRATION_STAGES[0];
                calToneMa = this._focstimCalStrengthToMa(this.calibrationStageStrengthA);
                calToneHz = calToneMa > 0 ? 700 : 0;
                calTonePps = Number(calSt.referenceFreqHz) || 33;
            }
        }

        const effectiveFocPower = (this.climaxActive && this._edgeSurfInHold)
            ? Number((power * Math.max(0.30, Math.min(0.90, (Number(this.edgeLevelPct) || 60) / 100))).toFixed(1))
            : power;
        const effectiveBoostPct = Math.min(80, (Number(this.climaxPowerBoostPct) || 45) + (Number(this._edgeSurfRatchetPct) || 0));

        return {
            armed: isArmed,
            receptorMode: this.receptorMode,
            prevReceptorMode: this._prevReceptorMode,
            isCrossfadingPattern,
            crossfadeAlpha,
            spatialMode: this.hardwareBackend === 'focstim_v4' ? (this.focstimSpatialMode || this.channelBMode || 'split_zone_ping_pong') : (this.channelBMode || 'complementary_split'),
            climaxStage: (this.climaxActive && !this._edgeSurfInHold) ? this.climaxStage : 'off',
            climaxProfile: this.climaxProfile,
            climaxProgress01: this._edgeSurfInHold ? 0.0 : climaxProgress01,
            climaxBoostPct: effectiveBoostPct,
            power: effectiveFocPower,
            ceil,
            slew,
            breath: shiftedBreath.wave,
            dadt: shiftedBreath.deriv,
            pan: this.coupleBilateralPan ? this._bilateralPan : 0.0,
            baroreflexPhaseDeg: this.breathPhaseOffsetDeg,
            fractionationFloorPct: this.fractionationFloorPct,
            audioRms: this._audioRmsLevel,
            audioCoupleDepth: audioDepth,
            isochronicMod: isoMod,
            isochronicDepth: isoDepth,
            breathPeriodSec,
            panX: pan2d.x,
            panY: pan2d.y,
            inOffTransient: Boolean(this.peakAccentEnabled && nowMs >= this._peakAccentUntilMs && nowMs < this._offTransientUntilMs),
            // Breath coupling is active whenever Couple Harmonic Breath is enabled (uses external harmonic ticks when
            // running, or the internal 10s respiratory wave when standalone/layout harmonic visual sync is idle).
            breathEn: this.syncHarmony ? 1 : 0,
            reliefN: this.antiHabituationRelief ? this.focstimReliefN : 0,
            afterglowM: this.afterglowCycleEnabled ? this.focstimAfterglowM : 0,
            antiHab: this.focstimAntiHab ? 1 : 0,
            crestEn: this.peakAccentEnabled ? 1 : 0,
            jitterEn: this.stochasticResonanceEnabled ? 1 : 0,
            landingPct: this.focstimLandingPct,
            texture: this.focstimTexture,
            character: this.focstimCharacter,
            pulseFloor: this.focstimPulseFloor,
            engine: this.focstimEngine,
            tauUs: this.focstimTauUs,
            tauPad: [...this.focstimTauPad],
            qDet: this.focstimQDet,
            qComf: this.focstimQComf,
            qMax: this.focstimQMax,
            elecCm2: this.focstimElecCm2,
            padAreasCm2: [this.focstimPadAreaA, this.focstimPadAreaB, this.focstimPadAreaC, this.focstimPadAreaD],
            qDetPad: [...this.focstimQDetPad],
            qMaxPad: [...this.focstimQMaxPad],
            centerBalance: this.focstimCenterBalance,
            scrotumBCap: this.focstimScrotumBCap,
            tipLockEn: Boolean(this.focstimTipLockEn),
            carrierEllipticity: this.focstimCarrierEllip,
            carrierHandedness: this.focstimCarrierHand,
            peelGuardEn: this.focstimPeelGuardEn,
            elecCm: this.focstimElecCm,
            moveCms: this.focstimMoveCms,
            shannonK: this.focstimShannonK,
            adaptComp: (this.focstimAdaptComp && !this.getGlansDoseSnapshot(nowMs).adaptPausedByGuard) ? 1 : 0,
            m8v: this.focstimM8Variant,
            cxSeq: this._focstimCxSeq,
            stutterEventCount: this._stutterEventCount,
            beatSeq: this._beatEventCount,
            flashSeq: this._flashEventCount,
            evPack: this._eventAccentPack(),
            isoHz: isoLockHz,
            isoPh: isoLockPhase,
            restS: this.focstimRestSec,
            restEveryS: this.focstimRestEverySec,
            testHz: focstimTestLive ? this._focstimTestHz : calToneHz,
            testMa: focstimTestLive ? this._focstimTestMa : calToneMa,
            testPps: focstimTestLive ? this._focstimTestPps : calTonePps,
            testPad: focstimTestLive ? (this._focstimTestPad || 0) : 0,
            qComfP: this.focstimQComfP,
            qMaxP: this.focstimQMaxP,
            xfadeS: Math.max(0.2, (Number(this.patternCrossfadeDurationMs) || 1800) / 1000),
            inDrop,
            stutterTick,
            fastSlewRecover: Boolean(this.calibrationActive || (this.climaxActive && this.climaxStage !== 'off')),
            // Transients travel as beat events (beat_seq) with the user's strength. This held bit used to be set by
            // every stutter tick and pendulum beat, even with audio coupling off, and gave a +15 % pulse on each.
            audioTransientAccent: false
        };
    }

    async _runSynthesisTick(nowMs = Date.now(), fromTimer = false) {
        if (this._tickInFlight) {
            if (!fromTimer) this._tickPending = true;
            return;
        }
        this._tickInFlight = true;
        try {
            this._syncFocStimKnob(nowMs);
            if (!this.running || !this.deviceManager) return;
            this._tickCount += 1;
            let slices;
            if (this.hardwareBackend === 'coyote_v3' && this.coyoteNeuralExplorer && this.coyoteNeuralExplorer.active && !this.calibrationActive) {
                const nFrame = this.coyoteNeuralExplorer.synthesizeFrame({
                    tSec: nowMs / 1000,
                    dtSec: 0.1,
                    breathWave: this._breathWave || 0,
                    channelAOnly: Boolean(this.gatekeeper && this.gatekeeper.channelAOnly),
                    edgeHoldActive: Boolean(this._edgeActive && this._edgePhase === 'hold'),
                    climaxActive: Boolean(this.climaxActive && this.climaxStage !== 'off'),
                    climaxProgress01: this.climaxWaveHz ? Math.min(1, this.climaxWaveHz / 1.15) : 0.5
                });
                slices = {
                    freqHzA: nFrame.freqHzA,
                    intA: nFrame.intA,
                    freqHzB: nFrame.freqHzB,
                    intB: nFrame.intB,
                    isCrossfadingPattern: false,
                    inReliefDip: false,
                    inPeakAccent: false,
                    inOffTransient: false,
                    inAfterglowCycle: false
                };
            } else {
                slices = this.synthesize100msSlices(nowMs);
            }
            // Apply brief subliminal flash accent on Coyote path when armed & enabled
            if (this.hardwareBackend === 'coyote_v3' && this._flashPulseUntilMs > nowMs && this.eventAccentFlash) {
                const boost = clampInt(this.eventAccentFlashPct, 0, 25, 5);
                slices.intA = slices.intA.map(v => Math.min(100, v + boost));
            }
            const coyoteConnected = Boolean(this.deviceManager && this.deviceManager.isConnected());
            const shouldDispatchCoyote = this.hardwareBackend !== 'focstim_v4' || coyoteConnected;
            const safeOut = shouldDispatchCoyote
                ? await this.deviceManager.dispatchSynthesizedFrame(
                    slices,
                    nowMs,
                    { skipIpc: this.hardwareBackend === 'focstim_v4' }
                )
                : {
                    active: Boolean(this.gatekeeper && this.gatekeeper.armed),
                    strengthA: this.gatekeeper ? this.gatekeeper.currentStrengthA : 0,
                    strengthB: 0,
                    safeStrengthA: this.gatekeeper ? this.gatekeeper.currentStrengthA : 0,
                    safeStrengthB: 0,
                    limitA: this.gatekeeper ? this.gatekeeper.userLimitA : 80,
                    limitB: 0,
                    freqHzA: slices.freqHzA,
                    freqHzB: slices.freqHzB,
                    waveIntA: slices.intA,
                    waveIntB: slices.intB
                };
            const inDrop = Boolean(this.gatekeeper && this.gatekeeper.inFractionationDrop);

            // Synthesize 3-Voice preview triad & dispatch to FOC-Stim V4 when active or connected
            const focState = this._buildFocStimStateSnapshot(nowMs, inDrop);
            const topo = this.focstimManager ? this.focstimManager.topology : 1;
            const stmMode = this.focstimManager ? this.focstimManager.stm32OutputMode : 6;
            const inEdgeHold = Boolean(this._edgeActive && this._edgePhase === 'hold');
            const inClimax = Boolean(this.climaxActive && this.climaxStage !== 'off');
            const useNeuralClimax = Boolean(this.neuralExplorer?.config?.useNeuralClimax !== false);
            const neuralBaseActive = Boolean(
                this.hardwareBackend === 'focstim_v4' &&
                this.neuralExplorer &&
                this.neuralExplorer.isActive() &&
                !this.calibrationActive &&
                !(Number(focState.testHz) > 0 && Number(focState.testMa) > 0)
            );
            if (neuralBaseActive && typeof this.neuralExplorer.setDwellPaused === 'function') {
                this.neuralExplorer.setDwellPaused(inEdgeHold || inClimax, nowMs);
            }
            const neuralActive = Boolean(neuralBaseActive && (!(inClimax || inEdgeHold) || useNeuralClimax));
            const savedCustomByReceptor = (!neuralBaseActive &&
                this.hardwareBackend === 'focstim_v4' &&
                this.neuralExplorer &&
                typeof this.neuralExplorer.getSavedModeById === 'function' &&
                !this.calibrationActive &&
                !(Number(focState.testHz) > 0 && Number(focState.testMa) > 0))
                ? this.neuralExplorer.getSavedModeById(this.receptorMode)
                : null;
            const savedCustomDuringArc = (!neuralBaseActive &&
                (inClimax || inEdgeHold) &&
                useNeuralClimax &&
                this.hardwareBackend === 'focstim_v4' &&
                this.neuralExplorer?.activeSavedModeId &&
                typeof this.neuralExplorer.getSavedModeById === 'function' &&
                !this.calibrationActive &&
                !(Number(focState.testHz) > 0 && Number(focState.testMa) > 0))
                ? this.neuralExplorer.getSavedModeById(this.neuralExplorer.activeSavedModeId)
                : null;
            const customSavedMode = savedCustomByReceptor || savedCustomDuringArc;
            const directNeuralVoicesActive = Boolean(neuralActive || customSavedMode);
            if (directNeuralVoicesActive && this.focstimManager) {
                if (!this._wasNeuralActive) {
                    if (!this.focstimManager._lastSentMacroConfig && this.focstimManager.isConnected()) {
                        this.focstimManager.synthSourceMode = 0;
                        await this.focstimManager.dispatchEngineTick(focState);
                    }
                    this.focstimManager.synthSourceMode = 1;
                }
                if (!this._cachedStingFloorsAtMs || (nowMs - this._cachedStingFloorsAtMs) >= 10000) {
                    this._cachedStingFloors = this.getSessionTelemetryRecorder().loadLabResults()?.bodyCurve?.stingFloorHzByPad || null;
                    this._cachedStingFloorsAtMs = nowMs;
                }
                const voiceCtx = {
                    topology: topo,
                    breathWave: focState.breath,
                    breathPeriodSec: focState.breathPeriodSec,
                    breathActive: Boolean(focState.breathEn || this.powerModMode === 'breath_surf' || this.powerModMode === 'ramp_and_surf'),
                    dadt: focState.dadt,
                    panX: focState.panX,
                    panY: focState.panY,
                    bCap: focState.scrotumBCap,
                    stingFloorHzByPad: this._cachedStingFloors,
                    tauUs: focState.tauUs,
                    shannonK: focState.shannonK,
                    peelEn: focState.peelGuardEn,
                    antiHab: (neuralActive && (this.neuralExplorer.mode === 'explore' || this.neuralExplorer.mode === 'frontier' || this.neuralExplorer.mode === 'sweep' || this.neuralExplorer.mode === 'duel')) ? false : Boolean(focState.antiHab),
                    restS: focState.restS,
                    restEveryS: focState.restEveryS
                };
                let neuralVoices;
                if ((neuralActive || savedCustomDuringArc) && (inEdgeHold || (inClimax && this._edgeSurfInHold)) && typeof this.neuralExplorer.computeEdgeHoldVoicesFrame === 'function') {
                    neuralVoices = this.neuralExplorer.computeEdgeHoldVoicesFrame(nowMs, voiceCtx);
                } else if ((neuralActive || savedCustomDuringArc) && inClimax && typeof this.neuralExplorer.computeClimaxVoicesFrame === 'function') {
                    const cxElapsedSec = (this._focstimCxFired && this._focstimCxAtMs > 0) ? (nowMs - this._focstimCxAtMs) / 1000 : -1;
                    neuralVoices = this.neuralExplorer.computeClimaxVoicesFrame({
                        stage: this.climaxStage,
                        progress01: focState.climaxProgress01,
                        phaseRad: this.climaxPhaseRad,
                        cxActive: Boolean(this._focstimCxFired && cxElapsedSec >= 0 && cxElapsedSec <= 16.0),
                        cxElapsedSec
                    }, nowMs, voiceCtx);
                } else if (neuralActive) {
                    neuralVoices = this.neuralExplorer.computeLiveVoicesFrame(nowMs, voiceCtx);
                } else {
                    neuralVoices = this.neuralExplorer.computeSavedModeVoicesFrame(customSavedMode.id, nowMs, {
                        ...voiceCtx,
                        xfSeq: this._customModeXfSeq
                    });
                }
                this.focstimManager.setCustomDirectVoices(neuralVoices);
            } else if (this._wasNeuralActive && this.focstimManager) {
                this.focstimManager.setCustomDirectVoices(null);
                if (this.focstimManager.synthSourceMode === 1) {
                    this.focstimManager.synthSourceMode = 0;
                }
            }
            this._wasNeuralActive = directNeuralVoicesActive;
            const isDirectVoices = Boolean(this.focstimManager && this.focstimManager.synthSourceMode === 1);
            const previewEngine = isDirectVoices ? 1 : focState.engine;
            const latchNowPre = Boolean(this.focstimManager && this.focstimManager.telemetry && this.focstimManager.telemetry.latch);
            const armedPre = Boolean((this.gatekeeper && this.gatekeeper.armed) || (this.hardwareBackend === 'focstim_v4' && this.focstimManager?.telemetry?.sa_conf));
            const uiStateKeyPre = `${armedPre ? 1 : 0}|${latchNowPre ? 1 : 0}|${inDrop ? 1 : 0}|${this.receptorMode}|${this.climaxStage}|${this.calibrationActive ? 1 : 0}`;
            const needPreviewTriad = !fromTimer || isDirectVoices || this.hardwareBackend !== 'focstim_v4' || uiStateKeyPre !== this._lastUiTickStateKey || (nowMs - (this._lastUiTickEmitMs || 0)) >= 80;
            const focstimVoiceTriad = !needPreviewTriad
                ? this.lastFocStimVoiceTriad
                : ((isDirectVoices && this.focstimManager && this.focstimManager.customDirectVoices)
                    ? {
                        ...this.focstimManager.customDirectVoices,
                        armed: focState.armed ? 1 : 0,
                        topo,
                        stm_mode: stmMode,
                        power: focState.power,
                        ceil: focState.ceil,
                        slew: focState.slew
                    }
                    : ((focState.isCrossfadingPattern && focState.prevReceptorMode)
                        ? crossfadeFocStimVoiceTriads(focState.prevReceptorMode, focState.receptorMode, focState.crossfadeAlpha, {
                            ...focState,
                            engine: previewEngine,
                            topo,
                            stm_mode: stmMode
                        })
                        : synthesizeFocStimVoiceTriadForMode(focState.receptorMode, {
                            ...focState,
                            engine: previewEngine,
                            topo,
                            stm_mode: stmMode
                        })));
            this.lastFocStimVoiceTriad = focstimVoiceTriad;

            if (this.focstimManager && this.focstimManager.isConnected() && this.hardwareBackend === 'focstim_v4') {
                await this.focstimManager.dispatchEngineTick({ ...focState, nowMs });
            }
            if (this.hardwareBackend === 'focstim_v4' && this.gatekeeper) {
                const liveFocStrength = this.gatekeeper.armed ? Math.round(Number(focState.power) || 0) : 0;
                this.gatekeeper.currentStrengthA = liveFocStrength;
                if (safeOut && typeof safeOut === 'object') {
                    safeOut.safeStrengthA = liveFocStrength;
                    safeOut.strengthA = liveFocStrength;
                }
            }

            const focConnectedNow = Boolean(this.focstimManager && this.focstimManager.isConnected());
            if (this.hardwareBackend === 'focstim_v4') {
                if (this._wasFocStimConnected && !focConnectedNow) {
                    if (this.gatekeeper && this.gatekeeper.armed) {
                        this.gatekeeper.setArmed(false, nowMs);
                        this.gatekeeper.currentStrengthA = 0;
                    }
                    this.finishTelemetrySessionNow('focstim_disconnected', nowMs).catch(() => {});
                }
                this._wasFocStimConnected = focConnectedNow;
            }

            const focHwArmed = Boolean(
                this.hardwareBackend === 'focstim_v4' &&
                focConnectedNow &&
                this.focstimManager &&
                this.focstimManager.telemetry &&
                (this.focstimManager.telemetry.sa_conf || this.focstimManager.telemetry.armed)
            );
            const armedNow = Boolean((this.gatekeeper && this.gatekeeper.armed) || focHwArmed);
            if (this._wasArmedForNeural && !armedNow && this.neuralExplorer && this.neuralExplorer.isActive()) {
                this.neuralExplorer.onDisarm(nowMs).catch(() => {});
            }
            this._wasArmedForNeural = armedNow;
            const tickEndMs = Date.now();
            const startDeltaMs = this._lastSynthTickMs ? Math.max(0, nowMs - this._lastSynthTickMs) : 0;
            const selfStallMs = Math.max(0, tickEndMs - nowMs);
            const rawTickDtMs = Math.max(startDeltaMs, selfStallMs);
            this._maxTickDtSinceSample = Math.max(this._maxTickDtSinceSample || 0, rawTickDtMs);
            this._lastSynthTickMs = tickEndMs;
            this._updateGlansDoseTracker(nowMs, armedNow);
            if (this.hardwareBackend === 'coyote_v3' && armedNow && !inDrop) {
                const dtMin = Math.min(0.05, Math.max(0.001, (rawTickDtMs || 100) / 60000));
                const avgDutyA = (safeOut?.waveIntA?.reduce((a, b) => a + b, 0) || 0) / 400;
                const avgDutyB = (safeOut?.waveIntB?.reduce((a, b) => a + b, 0) || 0) / 400;
                this._coyoteDoseAMin = (this._coyoteDoseAMin || 0) + (safeOut?.strengthA || 0) * avgDutyA * dtMin;
                this._coyoteDoseBMin = (this._coyoteDoseBMin || 0) + (safeOut?.strengthB || 0) * avgDutyB * dtMin;
                if (this.coyoteNeuralExplorer) {
                    this.coyoteNeuralExplorer.observeTargetStrength(this.baseTargetStrengthA, nowMs);
                }
            }
            // Section 8.2: Opt-in local Session Telemetry auto-start on arm, tick capture, and auto-finish on disarm (both backends)
            {
                const telemRec = this.getSessionTelemetryRecorder();
                if (armedNow && telemRec.enabled) {
                    if (!telemRec.isRecording()) {
                        this._ensureTelemetrySessionStarted(nowMs);
                    }
                    const recordedTickDtMs = this._maxTickDtSinceSample;
                    const prevSampleMs = telemRec._lastSampleMs;
                    telemRec.recordTick({
                        hardwareBackend: this.hardwareBackend,
                        armed: armedNow,
                        inDrop,
                        tickDtMs: recordedTickDtMs,
                        receptorMode: this.receptorMode,
                        spatialMode: this.focstimSpatialMode,
                        climaxStage: this.climaxActive ? this.climaxStage : 'off',
                        climaxProfile: this.climaxProfile,
                        edgePhase: this._edgePhase || 'off',
                        edgeSurfInHold: Boolean(this._edgeSurfInHold),
                        breather: Boolean(this.focstimManager?.telemetry?.breather),
                        valley: Boolean(this.focstimManager?.telemetry?.valley),
                        targetPower: this.hardwareBackend === 'focstim_v4' ? focState.power : (safeOut?.strengthA ?? this.baseTargetStrengthA),
                        baseTargetStrengthA: this.baseTargetStrengthA,
                        strengthB: safeOut?.strengthB || 0,
                        freqHzA: safeOut?.freqHzA || slices.freqHzA,
                        waveIntA: safeOut?.waveIntA || slices.intA,
                        breathWave: focState.breath,
                        panX: focState.panX,
                        panY: focState.panY,
                        neuralU: neuralActive ? this.neuralExplorer.getCurrentCoordinate() : (customSavedMode ? customSavedMode.u : (this.coyoteNeuralExplorer?.active ? this.coyoteNeuralExplorer.currentU : null)),
                        neuralMode: neuralActive ? this.neuralExplorer.mode : (customSavedMode ? 'saved_mode' : (this.coyoteNeuralExplorer?.active ? this.coyoteNeuralExplorer.mode : null)),
                        focstimTelemetry: this.focstimManager ? this.focstimManager.telemetry : null
                    }, nowMs);
                    if (telemRec._lastSampleMs !== prevSampleMs) {
                        this._maxTickDtSinceSample = 0;
                    }
                } else if (!armedNow && telemRec.isRecording()) {
                    const ft = this.focstimManager ? this.focstimManager.telemetry : null;
                    const endReason = ft?.latch
                        ? 'focstim_watchdog_latch'
                        : (ft?.wd_trip
                            ? 'focstim_watchdog_trip'
                            : (this.gatekeeper?.lastTripReason || 'disarm'));
                    this.finishTelemetrySessionNow(endReason, nowMs).catch(() => {});
                }
            }
            const latchNow = Boolean(this.focstimManager && this.focstimManager.telemetry && this.focstimManager.telemetry.latch);
            const uiStateKey = `${armedNow ? 1 : 0}|${latchNow ? 1 : 0}|${inDrop ? 1 : 0}|${this.receptorMode}|${this.climaxStage}|${this.calibrationActive ? 1 : 0}`;
            const uiDue = !fromTimer ||
                this.hardwareBackend !== 'focstim_v4' ||
                uiStateKey !== this._lastUiTickStateKey ||
                (nowMs - (this._lastUiTickEmitMs || 0)) >= 80;
            if (!uiDue || (!this.onTelemetryTick && !this.onTelemetry)) {
                return;
            }
            this._lastUiTickEmitMs = nowMs;
            this._lastUiTickStateKey = uiStateKey;

            const payload = {
                ...safeOut,
                armed: armedNow,
                targetStrengthA: this.modulatedTargetStrengthA,
                userLimitA: this.gatekeeper ? this.gatekeeper.userLimitA : 80,
                targetStrengthB: this.modulatedTargetStrengthB,
                userLimitB: this.gatekeeper ? this.gatekeeper.userLimitB : 80,
                hardwareBackend: this.hardwareBackend,
                focstimPan2d: {
                    x: focState.panX,
                    y: focState.panY,
                    electrodeFocusPct: [...this._liveElectrodeFocusPct],
                    activeElectrodeIndex: this._liveFocusedElectrodeIndex
                },
                focstimVoiceTriad,
                focstimTelemetry: this.focstimManager ? { ...this.focstimManager.telemetry } : null,
                focstimDose: this.hardwareBackend === 'focstim_v4' ? this.getGlansDoseSnapshot(nowMs) : null,
                sessionDose: this.getSessionDoseSnapshot(nowMs),
                synthesizedFreqHzA: safeOut?.freqHzA || slices.freqHzA,
                synthesizedIntA: safeOut?.waveIntA || slices.intA,
                synthesizedFreqHzB: safeOut?.freqHzB || slices.freqHzB,
                synthesizedIntB: safeOut?.waveIntB || slices.intB,
                displayFreqHzA: (inDrop && !safeOut?.warmHold) ? [0, 0, 0, 0] : (this.deviceManager?.gatekeeper?.armed ? (safeOut?.freqHzA || slices.freqHzA) : slices.freqHzA),
                displayIntA: (inDrop && !safeOut?.warmHold) ? [0, 0, 0, 0] : (this.deviceManager?.gatekeeper?.armed ? (safeOut?.waveIntA || slices.intA) : slices.intA),
                displayFreqHzB: ((inDrop && !safeOut?.warmHold) || (this.gatekeeper && this.gatekeeper.channelAOnly)) ? [0, 0, 0, 0] : (this.deviceManager?.gatekeeper?.armed ? (safeOut?.freqHzB || slices.freqHzB) : slices.freqHzB),
                displayIntB: ((inDrop && !safeOut?.warmHold) || (this.gatekeeper && this.gatekeeper.channelAOnly)) ? [0, 0, 0, 0] : (this.deviceManager?.gatekeeper?.armed ? (safeOut?.waveIntB || slices.intB) : slices.intB),
                receptorMode: this.receptorMode,
                channelBMode: this.channelBMode,
                receptorModeB: this.receptorModeB,
                freqMinHz: this.freqMinHz,
                freqMaxHz: this.freqMaxHz,
                freqMinHzB: this.freqMinHzB,
                freqMaxHzB: this.freqMaxHzB,
                isCrossfadingPattern: slices.isCrossfadingPattern,
                baseTargetStrengthA: this.baseTargetStrengthA,
                modulatedTargetStrengthA: this.modulatedTargetStrengthA,
                baseTargetStrengthB: this.baseTargetStrengthB,
                modulatedTargetStrengthB: this.modulatedTargetStrengthB,
                inReliefDip: slices.inReliefDip,
                inPeakAccent: slices.inPeakAccent,
                inOffTransient: slices.inOffTransient,
                inAfterglowCycle: slices.inAfterglowCycle,
                calibrationActive: Boolean(this.calibrationActive),
                calibrationStageIndex: this.calibrationStageIndex,
                calibrationStageStrengthA: this.calibrationStageStrengthA,
                isoSensationScaleFactor: this.isoSensationScaleFactor,
                isoSensationScaleFactorB: this.isoSensationScaleFactorB,
                audioRmsLevel: this._audioRmsLevel,
                freqBalanceA: this.freqBalanceA,
                intBalanceA: this.intBalanceA,
                freqBalanceB: this.freqBalanceB,
                intBalanceB: this.intBalanceB,
                orchestratorStageScale: this.orchestratorStageScale,
                climaxActive: Boolean(this.climaxActive && this.climaxStage !== 'off'),
                climaxStage: this.climaxStage,
                climaxWaveHz: this.climaxWaveHz,
                climaxSnapshot: this.getClimaxStatusSnapshot(nowMs)
            };

            if (this.onTelemetryTick) {
                try {
                    this.onTelemetryTick(payload);
                } catch (err) {
                    void err;
                }
            }
            if (this.onTelemetry && this.onTelemetry !== this.onTelemetryTick) {
                try {
                    this.onTelemetry(payload);
                } catch (err) {
                    void err;
                }
            }
        } finally {
            this._tickInFlight = false;
            if (this._tickPending && this.running) {
                this._tickPending = false;
                setTimeout(() => {
                    if (this.running) {
                        this._runSynthesisTick(Date.now(), false).catch(() => {});
                    }
                }, 0);
            }
        }
    }
}

/**
 * Returns a persistent shared coyotePulseEffect singleton so that switching between layouts
 * in HypnoStation preserves the active Bluetooth LE GATT or WebSocket connection while disarming output.
 */
// Several views (the Coyote Controller page and the controller panel embedded in the Layout Editor) can listen to the
// shared engine at the same time: each registers its callbacks under its own owner key and the engine receives fan-out
// callbacks that call every registered owner. Calls without an owner key use the 'default' owner (replace semantics).
const COYOTE_ENGINE_CALLBACK_NAMES = Object.freeze(['onTelemetryTick', 'onTelemetry', 'onPatternSwitch', 'onCalibrationUpdate', 'onClimaxUpdate', 'onStatusUpdate', 'onStatusChange', 'onStateChange', 'onBatteryChange', 'onTripwire', 'onQrReady', 'onFocStimStatusChange', 'onFocStimTelemetry', 'onFocStimTokenInfo', 'onFocStimError', 'onSessionTelemetryFinished']);
const _coyoteCallbackOwners = new Map();

function _applyCoyoteCallbackFanout(engine) {
    if (!engine || typeof engine.setCallbacks !== 'function') return;
    const fanout = {};
    for (const name of COYOTE_ENGINE_CALLBACK_NAMES) {
        const seen = new Set();
        const fns = [];
        for (const cbs of _coyoteCallbackOwners.values()) {
            if (cbs && typeof cbs[name] === 'function' && !seen.has(cbs[name])) {
                seen.add(cbs[name]);
                fns.push(cbs[name]);
            }
        }
        fanout[name] = fns.length === 0 ? null : (...args) => {
            for (const fn of fns) {
                try { fn(...args); } catch (err) { void err; }
            }
        };
    }
    engine.setCallbacks(fanout);
}

/**
 * Returns a persistent shared coyotePulseEffect singleton so that switching between layouts
 * in HypnoStation preserves the active Bluetooth LE GATT or WebSocket connection while disarming output.
 * `options.callbackOwner` registers this caller's callbacks alongside the other views' (see above).
 */
// Supplies { hz, phase01, latencySec } for the running isochronic tone (or null). Module-level so the audio side
// can register it before the pulse engine exists.
let sharedIsochronicPhaseProvider = null;
export function setSharedIsochronicPhaseProvider(fn) {
    sharedIsochronicPhaseProvider = (typeof fn === 'function') ? fn : null;
}

export function getSharedCoyotePulseEngine(options = {}) {
    if (typeof window !== 'undefined' && window.__hypnostationCoyoteEngine instanceof coyotePulseEffect) {
        _sharedCoyoteEngineInstance = window.__hypnostationCoyoteEngine;
    }
    if (!_sharedCoyoteEngineInstance) {
        _sharedCoyoteEngineInstance = new coyotePulseEffect(options);
        if (typeof window !== 'undefined') {
            window.__hypnostationCoyoteEngine = _sharedCoyoteEngineInstance;
        }
    }
    const owner = (options && options.callbackOwner) ? String(options.callbackOwner) : 'default';
    const cbs = {};
    for (const name of COYOTE_ENGINE_CALLBACK_NAMES) {
        if (options && typeof options[name] === 'function') cbs[name] = options[name];
    }
    _coyoteCallbackOwners.set(owner, cbs);
    _applyCoyoteCallbackFanout(_sharedCoyoteEngineInstance);
    return _sharedCoyoteEngineInstance;
}

/** Unregisters a view's callbacks (call from beforeUnmount). */
export function releaseSharedCoyoteEngineCallbacks(owner) {
    if (!owner || !_coyoteCallbackOwners.delete(String(owner))) return;
    if (_sharedCoyoteEngineInstance) _applyCoyoteCallbackFanout(_sharedCoyoteEngineInstance);
}

export default coyotePulseEffect;
