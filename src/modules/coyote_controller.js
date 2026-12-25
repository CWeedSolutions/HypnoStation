import { SHARED_UI_COMPONENTS, HYPNOSTATION_THEMES } from '../components/index.js';
import {
    getSharedCoyotePulseEngine, releaseSharedCoyoteEngineCallbacks,
    COYOTE_RECEPTOR_MODES,
    COYOTE_MODE_CATEGORIES,
    COYOTE_DUAL_CHANNEL_MODES,
    COYOTE_CALIBRATION_STAGES,
    COYOTE_CLIMAX_STAGES,
    DEFAULT_PATTERN_ROTATION_POOL,
    BUILT_IN_COYOTE_PRESETS,
    DEFAULT_COYOTE_PRESET_ID,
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
} from '../effects/coyotePulseEffect.js';
import {
    createDefaultFocStimTelemetry,
    generateRandomFocStimToken,
    validateFocStimToken
} from '../services/FocStimProtocol.js';
import { harmonicGridSync } from '../effects/harmonicGridSync.js';
import {
    FOCSTIM_RATING_ISSUE_TAGS,
    FOCSTIM_FEEL_LAB_TAGS,
    solveChronaxieUs,
    combinePerPadChronaxieUs,
    solveStevensExponentFromMidpoint,
    computeSlopePerMin,
    getSharedFocStimTelemetryRecorder
} from '../services/FocStimSessionTelemetry.js';
import {
    BODY_CURVE_PADS,
    BODY_CURVE_MIDPOINT_TARGETS,
    ADAPTATION_TEST_PATTERNS,
    FEEL_LAB_MATCHUPS,
    COYOTE_FEEL_LAB_MATCHUPS,
    constantQ0CurrentMa,
    createBlindPairAssignment,
    summarizeFeelLabRounds,
    playSyncClickTone
} from '../services/FocStimLabPresets.js';
import {
    V0_SHAPE_PRESETS,
    SENSATION_SPACE_DIMS,
    decodeCoordinateToReadableParams,
    getDefaultCoordinate
} from '../services/FocStimSensationSpace.js';
import {
    COYOTE_SENSATION_DIM,
    COYOTE_PARAM_SPECS,
    decodeCoyoteCoordinateToReadableParams,
    encodeCoyoteReadableParamsToCoordinate,
    getDefaultCoyoteCoordinate
} from '../services/CoyoteSensationSpace.js';

const COYOTE_ACTIVE_STATE_KEY = 'hypnostation_coyote_active_state_v1';
const STUDIO_TAB_STORAGE_KEY = 'hypnostation_estim_studio_tab';
const APP_THEME_STORAGE_KEY = 'app_theme';

// Minimal pure-JS QR Code encoder (Byte mode, ECC Level L, versions 1-10) for DG-Lab WS bind URI
function encodeSimpleQrMatrix(text) {
    const str = String(text || '');
    if (!str) return null;
    const bytes = new TextEncoder().encode(str);
    // Version table for ECC L byte mode: [version, dataCodewords, ecCodewordsPerBlock, numBlocks, alignPositions]
    const VERSIONS = [
        [1, 19, 7, 1, []],
        [2, 34, 10, 1, [6, 18]],
        [3, 55, 15, 1, [6, 22]],
        [4, 80, 20, 1, [6, 26]],
        [5, 108, 26, 1, [6, 30]],
        [6, 136, 18, 2, [6, 34]],
        [7, 156, 20, 2, [6, 22, 38]],
        [8, 194, 24, 2, [6, 24, 42]],
        [9, 232, 30, 2, [6, 26, 46]],
        [10, 274, 18, 4, [6, 28, 50]]
    ];
    const spec = VERSIONS.find(v => bytes.length + (v[0] <= 9 ? 2 : 3) <= v[1]);
    if (!spec) return null;
    const [ver, totalData, ecPerBlock, numBlocks, alignPos] = spec;
    const size = ver * 4 + 17;

    // Bit buffer
    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // byte mode
    pushBits(bytes.length, ver <= 9 ? 8 : 16);
    for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
    const totalDataBits = totalData * 8;
    for (let i = 0; i < 4 && bits.length < totalDataBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
        data.push(b);
    }
    let padIdx = 0;
    while (data.length < totalData) data.push(padIdx++ % 2 === 0 ? 0xEC : 0x11);

    // GF(256) arithmetic
    const exp = new Uint8Array(512);
    const log = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
        exp[i] = x;
        log[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11D;
    }
    for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
    const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : exp[log[a] + log[b]];
    const genPoly = (deg) => {
        let poly = [1];
        for (let i = 0; i < deg; i++) {
            const next = new Array(poly.length + 1).fill(0);
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j];
                next[j + 1] ^= gfMul(poly[j], exp[i]);
            }
            poly = next;
        }
        return poly;
    };
    const rsEncode = (msg, ecLen) => {
        const gen = genPoly(ecLen);
        const rem = new Array(msg.length + ecLen).fill(0);
        for (let i = 0; i < msg.length; i++) rem[i] = msg[i];
        for (let i = 0; i < msg.length; i++) {
            const coef = rem[i];
            if (coef !== 0) {
                for (let j = 0; j < gen.length; j++) rem[i + j] ^= gfMul(gen[j], coef);
            }
        }
        return rem.slice(msg.length);
    };

    const baseLen = Math.floor(totalData / numBlocks);
    const extraBlocks = totalData % numBlocks;
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < numBlocks; b++) {
        const len = baseLen + (b >= numBlocks - extraBlocks ? 1 : 0);
        const blk = data.slice(offset, offset + len);
        offset += len;
        dataBlocks.push(blk);
        ecBlocks.push(rsEncode(blk, ecPerBlock));
    }
    const finalBytes = [];
    const maxDataLen = Math.max(...dataBlocks.map(b => b.length));
    for (let i = 0; i < maxDataLen; i++) {
        for (let b = 0; b < numBlocks; b++) {
            if (i < dataBlocks[b].length) finalBytes.push(dataBlocks[b][i]);
        }
    }
    for (let i = 0; i < ecPerBlock; i++) {
        for (let b = 0; b < numBlocks; b++) finalBytes.push(ecBlocks[b][i]);
    }

    const mat = Array.from({ length: size }, () => new Array(size).fill(0));
    const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));
    const setMod = (r, c, val, fn = true) => {
        if (r < 0 || c < 0 || r >= size || c >= size) return;
        mat[r][c] = val ? 1 : 0;
        if (fn) isFunc[r][c] = true;
    };
    const drawFinder = (r0, c0) => {
        for (let r = -1; r <= 7; r++) {
            for (let c = -1; c <= 7; c++) {
                const rr = r0 + r, cc = c0 + c;
                if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
                const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
                const onBorder = inOuter && (r === 0 || r === 6 || c === 0 || c === 6);
                const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
                setMod(rr, cc, onBorder || inCenter, true);
            }
        }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);
    for (let i = 8; i < size - 8; i++) {
        setMod(6, i, i % 2 === 0, true);
        setMod(i, 6, i % 2 === 0, true);
    }
    setMod(size - 8, 8, 1, true);
    for (const r of alignPos) {
        for (const c of alignPos) {
            if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    setMod(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1, true);
                }
            }
        }
    }
    // Reserve format info cells
    for (let i = 0; i < 9; i++) {
        isFunc[8][i] = true;
        isFunc[i][8] = true;
    }
    for (let i = 0; i < 8; i++) {
        isFunc[8][size - 1 - i] = true;
        isFunc[size - 1 - i][8] = true;
    }
    // Place data bits (zig-zag)
    const allBits = [];
    for (const byte of finalBytes) {
        for (let i = 7; i >= 0; i--) allBits.push((byte >> i) & 1);
    }
    let bitIdx = 0;
    let up = true;
    for (let col = size - 1; col >= 1; col -= 2) {
        if (col === 6) col--;
        for (let step = 0; step < size; step++) {
            const r = up ? size - 1 - step : step;
            for (let dx = 0; dx < 2; dx++) {
                const c = col - dx;
                if (!isFunc[r][c]) {
                    const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
                    const mask = (r + c) % 2 === 0 ? 1 : 0; // mask pattern 0
                    mat[r][c] = bit ^ mask;
                }
            }
        }
        up = !up;
    }
    // Format info for ECC L (01) + Mask 0 (000) => 0x77C4
    const fmt = 0x77C4;
    for (let i = 0; i < 15; i++) {
        const bit = (fmt >> i) & 1;
        if (i < 6) mat[i][8] = bit;
        else if (i < 8) mat[i + 1][8] = bit;
        else mat[size - 15 + i][8] = bit;
        if (i < 8) mat[8][size - i - 1] = bit;
        else if (i < 9) mat[8][15 - i] = bit;
        else mat[8][14 - i] = bit;
    }
    return mat;
}

const NEURAL_PARAM_TIPS = Object.freeze({
    v0_fc: 'V0 Carrier (500–1400 Hz): Lower carriers feel deeper and thuddier; higher carriers feel silkier and reduce pad sting.',
    v0_fp: 'V0 Pulse Rate (8–75 /s): 8–22 Hz = deep rhythmic throb; 28–50 Hz = flutter; 55–75 Hz = smooth Krause buzz.',
    v0_width: 'V0 Pulse Width (3.5–14 cyc): Narrow pulses feel crisp and pinpoint; wider pulses deliver fuller, heavier body recruitment.',
    v0_rise_ratio: 'V0 Rise Ratio (20–50%): Low ratio gives punchy snap onsets; high ratio (50%) creates soft, rounded velvet swells.',
    v0_focus: 'V0 Focus (0% C ↔ 100% A): Shifts the primary anchor wave from Perineum/Root (0%) across to Glans Tip (100%).',
    v0_gap_ms: 'V0 Burst Gap (2.5–6.0 ms): Gap between multipulse sub-beats. Tighter (2.5 ms) fuses into a thick throb; wider (6 ms) feels pearly.',
    v0_shape: 'V0 Shape Preset: Selects single pulse, 2x/3x Velvet/Teardrop/Pearl burst textures, or CIT neural doublet onset.',
    v1_amp: 'V1 Shimmer Level (0–100%): Blends in the secondary mid-band oscillator for layered polyrhythms or gap-fill texture.',
    v1_fc: 'V1 Carrier (750–2100 Hz): Sets the high-frequency carrier of the shimmer voice; higher frequencies feel lighter and more airy.',
    v1_fill_lock: 'Gap-Fill Lock: Locks V1 pulses neatly inside the silent gaps between V0 beats (1x–3x) instead of drifting asynchronously.',
    v1_fp: 'V1 Pulse Rate / Fills: When unlocked, sets V1 independent beat rate (15–115 Hz); when locked, picks 1x–3x harmonic fills per V0 beat.',
    v1_width: 'V1 Pulse Width (3–10 cyc): Controls how thick or delicate the V1 shimmer pulses feel.',
    v1_focus: 'V1 Focus (0% C ↔ 100% A): Places the V1 shimmer layer independently on Perineum C or Glans A.',
    v1_shape: 'V1 Shape Preset: Adds Velvet, Teardrop, Pearl, or CIT multipulse texture to the V1 shimmer voice.',
    v2_amp: 'V2 Accent Level (0–85%): Adds a third high-frequency overtone / sparkle layer on top of V0 and V1.',
    v2_fc: 'V2 Carrier (950–2200 Hz): Carrier frequency of the V2 accent voice (higher = brighter surface tingle).',
    v2_fp: 'V2 Pulse Rate (20–120 /s): Beat rate of the V2 overtone accent layer.',
    v2_focus: 'V2 Focus (0% C ↔ 100% A): Target electrode bias for the V2 accent layer.',
    bridge_b: 'Scrotum-B Bridge (0–100% cap): Independently dials how much Pad B participates in 3P routing, strictly capped by your B-Guard limit.',
    motion_depth: 'Motion Sweep Depth (0–100%): Autonomous stroking LFO that sweeps V0 and V1 in smooth counter-phase between Perineum C and Glans A.',
    motion_hz: 'Motion Sweep Rate (0.05–0.80 Hz): Speed of the autonomous C↔A stroking wave (0.10 Hz = slow 10s stroke; 0.50 Hz = brisk 2s glide).',
    steer: '2nd-Harmonic Steer (-0.35..+0.35): Asymmetric waveform polarity bias that subtly shifts nerve depolarization preference toward C or A.',
    ellip: 'Clarke Ellipticity (0–100%): 0% = linear back-and-forth field; 100% = full circular rotating Clarke vector across 3P pads.',
    jitter: '1/f Drift Depth (0–30%): Organic pink-noise micro-jitter on pulse timing to prevent sensory adaptation.',
    breath_depth: 'Breath Coupling (0–100%): How strongly your respiratory wave modulates pulse rate, focus, and gentle swell depth.',
    strategy: 'Acquisition Strategy: QD + LogEI balances peak-seeking with unexplored sensation cells; Frontier Novelty maximizes safe uncertainty in under-visited niches; Straddle probes iS boundaries; Thompson/UCB tune exploration.',
    beta: 'Exploration Balance (β): Lower values (0.3–0.8) exploit known sweet spots; higher values (1.5–2.5) seek novel, uncertain regions.',
    morph_speed: 'Smart Mode Morph Speed: Controls how quickly Smart Mode glides along 25D geodesic curves between Ideal Sensation Space peaks.',
    repulsion: 'Anti-Habituation Repulsion: Pushes Smart Mode away from recently visited coordinates so it keeps discovering fresh peaks.',
    xf_sec: 'Click Crossfade (0.5–3.0 s): Duration of the smooth cosine transition when clicking Next Point in Knob Explorer.',
    max_aversion: 'Max Sting Risk Ceiling (10–60%): Maximum upper-bound aversion probability (pBad UCB) permitted for Explore, Frontier, Sweep, Duel, Browse iS, and Smart Mode.',
    temperature: 'Smart Drift Temp (0.00–0.15): Stochastic exploration noise in Smart Mode Langevin glide (0 = pure deterministic gradient).',
    use_neural_climax: 'iS Climax & Edge Synthesis: Uses your learned 25D Ideal Sensation Space peaks for Climax Wind-Up/Summit/Contractions and a 20/s Root hold on Edge (E). Uncheck to temporarily hand off to classic firmware macro climax modes.',
    use_smart_pacing: 'Contrast Choreography & Sustainability Pacing: Learns which Anatomy/Rhythm/Field transitions amplify pleasure and lingers longer on high-sustainability niches while moving faster through rapid-habituation niches.'
});

const coyote_controller = {
    components: { ...SHARED_UI_COMPONENTS },
    props: {
        // true when rendered inside the Layout Editor's floating controller panel: no page chrome, no standalone
        // breath conductor (the layout drives the breath), no global hotkeys (the Layout Editor owns F12 / Escape)
        embedded: { type: Boolean, default: false }
    },
    emits: ['go-home', 'go-images', 'go-audio', 'go-shuffle', 'go-downloader', 'go-stats', 'go-coyote'],
    data() {
        return {
            isWindowMaximized: false,
            isWindowCollapsed: false,
            isSettingsOpen: false,
            currentTheme: 'hypnostation',
            themes: HYPNOSTATION_THEMES,
            active_studio_tab: 'perform', // 'perform' | 'synth' | 'mod' | 'hardware'

            // Coyote 3.0 Engine & Hardware Gatekeeper State
            coyote_engine: null,
            coyote_active: false,
            coyote_connected: false,
            coyote_connecting: false,
            coyote_armed: false,
            coyote_transport_mode: 'ble',
            coyote_ws_url: 'ws://127.0.0.1:8920',
            coyote_ws_qr_payload: '',
            coyote_device_name: 'Not Connected',
            coyote_battery_level: null,
            coyote_status_message: 'Disconnected (Safe 0)',
            coyote_last_trip_reason: null,
            coyote_limit_a: 80,
            coyote_limit_locked: true,
            coyote_channel_a_only: true,
            coyote_target_strength_a: 0,
            coyote_modulated_target_a: 0,
            coyote_current_strength_a: 0,
            coyote_device_reported_a: 0,
            coyote_limit_b: 80,
            coyote_target_strength_b: 0,
            coyote_modulated_target_b: 0,
            coyote_current_strength_b: 0,
            coyote_device_reported_b: 0,
            coyote_channel_b_mode: "complementary_split",
            coyote_dual_channel_modes: COYOTE_DUAL_CHANNEL_MODES,
            coyote_receptor_mode_b: "hypogastric_sympathetic_throb",
            coyote_freq_min_hz_b: 10,
            coyote_freq_max_hz_b: 24,
            coyote_steady_floor_pct_b: 78,
            coyote_steady_ceiling_pct_b: 96,
            coyote_freq_balance_b: 200,
            coyote_int_balance_b: 0,
            coyote_iso_scale_factor_b: 1.0,
            coyote_live_freq_hz_b: 18,
            coyote_live_wave_pct_b: 0,
            coyote_live_slices_hz_b: [16, 18, 20, 17],
            coyote_live_slices_pct_b: [0, 0, 0, 0],

            // Synthesis & Modulation Parameters (Default: ⚡ Delta Deep Release & Drop Sync)
            coyote_receptor_mode: 'exhale_parasympathetic_velvet',
            coyote_receptor_modes: COYOTE_RECEPTOR_MODES,
            coyote_mode_categories: COYOTE_MODE_CATEGORIES,
            coyote_built_in_presets: BUILT_IN_COYOTE_PRESETS,
            // 1D A<->B Spatial Modulator (Coyote Dual-Channel)
            coyote_spatial_enabled: false,
            coyote_spatial_source: 'internal',
            coyote_spatial_shape: 'sine',
            coyote_spatial_hold_pct: 0,
            coyote_spatial_dwell_ratio_ab: 0.5,
            coyote_spatial_rate_hz: 0.28,
            coyote_spatial_depth_pct: 65,
            coyote_spatial_slew_rate: 8,
            coyote_dose: {
                doseAMin: 0,
                doseBMin: 0,
                totalDoseMin: 0,
                climaxReservePct: 15
            },
            coyote_diag_msg: '',
            coyote_diag_last: '',
            coyote_cal_channel: 'A',
            coyote_neural_snap: null,
            coyote_neural_save_name: '',
            coyote_neural_map_msg: '',
            coyote_neural_sliders_open: false,
            coyote_neural_params: decodeCoyoteCoordinateToReadableParams(getDefaultCoyoteCoordinate()),
            coyote_neural_param_specs: COYOTE_PARAM_SPECS,
            coyote_neural_dim: COYOTE_SENSATION_DIM,
            user_coyote_presets: [],
            coyote_selected_preset_id: DEFAULT_COYOTE_PRESET_ID,
            coyote_active_preset_id: DEFAULT_COYOTE_PRESET_ID,
            new_coyote_preset_name: '',
            coyote_preset_save_feedback_id: null,
            coyote_freq_min_hz: 36,
            coyote_freq_max_hz: 74,
            coyote_steady_floor_pct: 78,
            coyote_steady_ceiling_pct: 96,
            coyote_micro_variation: 0.22,
            coyote_anti_habituation_relief: true,
            coyote_relief_cycles: 3,
            coyote_peak_accent: true,
            coyote_acr_velocity_lead: true,
            coyote_stochastic_resonance: true,
            coyote_afterglow_cycle: true,
            coyote_afterglow_cycles: 5,
            coyote_pattern_switch_mode: 'breath_sequential',
            coyote_pattern_switch_cycles: 3,
            coyote_pattern_switch_sec: 30,
            coyote_pattern_rotation_pool: [...DEFAULT_PATTERN_ROTATION_POOL],
            coyote_power_mod_mode: 'ramp_and_surf',
            coyote_power_mod_depth: 3,
            coyote_power_mod_ramp_start_pct: 70,
            coyote_power_mod_ramp_min: 6,
            coyote_max_slew_rate: 4,
            coyote_sync_harmony: true,
            coyote_breath_phase_deg: 0,
            coyote_iso_sensation_balance: true,
            coyote_iso_scale_factor: 1.0,
            coyote_freq_balance_a: 200,
            coyote_int_balance_a: 0,
            coyote_audio_couple_mode: 'off',
            coyote_audio_couple_depth: 0.16,
            coyote_audio_transient_accent: true,
            coyote_audio_rms_level: 0,
            coyote_couple_bilateral: true,
            coyote_cut_on_drop: true,
            coyote_fractionation_floor_pct: 75,

            // Live 4x25ms Sub-Frame Telemetry
            coyote_live_freq_hz: 55,
            coyote_live_wave_pct: 0,
            coyote_live_slices_hz: [55, 55, 55, 55],
            coyote_live_slices_pct: [0, 0, 0, 0],
            coyote_is_crossfading_pattern: false,
            coyote_in_relief_dip: false,
            coyote_in_peak_accent: false,
            coyote_in_off_transient: false,
            coyote_in_afterglow: false,

            // Standalone Respiratory Breath Conductor (for Breath Surfing & Breath-Quantized Rotation outside Layout Mode)
            standalone_breath_engine: null,
            standalone_breath_active: true,
            standalone_breath_period: 10,
            standalone_breath_cadence: '3-7',
            standalone_breath_inhale_ratio: 0.30,
            standalone_breath_phase_pct: 0,
            standalone_breath_wave: -1,
            standalone_breath_is_inhale: true,
            standalone_simulating_drop: false,

            // Multi-Mode Target Power Calibration Assistant State
            coyote_calibration_stages: COYOTE_CALIBRATION_STAGES,
            coyote_calibrating: false,
            coyote_cal_completed: false,
            coyote_cal_stage_index: 0,
            coyote_cal_stage_strength: 0,
            coyote_cal_autoramp: false,
            coyote_cal_scan_max: 120,
            coyote_cal_records: [],
            coyote_cal_result: null,

            // 4-Stage Climax Escalation & 4-Profile Climax Architecture State
            coyote_climax_stages: COYOTE_CLIMAX_STAGES,
            focstim_climax_profiles: FOCSTIM_CLIMAX_PROFILES,
            coyote_climax_profile: 'phasic_expulsion',
            coyote_climax_active: false,
            coyote_climax_stage: "off",
            coyote_climax_label: "Plateau / Trance",
            coyote_edge_surf_cycles: 0,
            coyote_edge_surf_ratchet_pct: 0,
            coyote_edge_surf_in_hold: false,
            coyote_edge_surf_hold_rem: 0,
            coyote_glans_shield_active: false,
            coyote_climax_progress_pct: 0,
            coyote_climax_remaining_sec: 0,
            coyote_climax_wave_hz: 0.10,
            coyote_climax_windup_sec: 45,
            coyote_climax_summit_sec: 35,
            coyote_climax_afterglow_sec: 30,
            coyote_climax_power_boost_pct: 45,
            coyote_climax_autoswitch: true,
            coyote_climax_latency_count: 0,
            coyote_edge_active: false,
            coyote_ev_stutter: false,
            coyote_ev_beat: false,
            coyote_ev_flash: false,
            coyote_ev_stutter_pct: 8,
            coyote_ev_beat_pct: 8,
            coyote_ev_flash_pct: 5,
            coyote_lock_stim_settings: false,
            coyote_active_modulators: [],
            coyote_edge_phase: 'off',
            coyote_edge_remaining_sec: 0,
            coyote_edge_count: 0,
            coyote_edge_hold_sec: 20,
            coyote_edge_level_pct: 60,
            coyote_edge_rebuild_sec: 20,
            coyote_climax_latency_median_sec: 0,

            // FOC-Stim V4 (v3) Multi-Oscillator Hardware, 3P Field Physics, 15-Mode Palette & Peel Guard State
            hardware_backend: 'coyote_v3', // 'coyote_v3' | 'focstim_v4'
            focstim_topologies: FOCSTIM_TOPOLOGIES,
            focstim_stm32_modes: FOCSTIM_STM32_OUTPUT_MODES,
            focstim_synth_sources: FOCSTIM_SYNTH_SOURCES,
            focstim_mode_categories: FOCSTIM_MODE_CATEGORIES,
            focstim_v3_modes: FOCSTIM_V3_MODES,
            focstim_spatial_modes: FOCSTIM_SPATIAL_MODES,
            focstim_spatial_mode: 'split_zone_ping_pong',
            focstim_transport_mode: 'usb', // 'usb' | 'tcp' | 'virtual'
            focstim_connected: false,
            focstim_connecting: false,
            focstim_device_name: 'FOC-Stim V4 (Not Connected)',
            focstim_tcp_host: '',
            focstim_tcp_port: 55533,
            focstim_pairing_token: '',
            focstim_wifi_ssid: '',
            focstim_wifi_pass: '',
            focstim_wifi_busy: false,
            focstim_wifi_status: '',
            focstim_tcp_arm_busy: false,
            focstim_custom_token_input: '',
            focstim_show_token_secret: false,
            focstim_topology: 1,
            focstim_stm32_mode: 6,
            focstim_pan2d_mode: 'off',
            focstim_pan_manual_x: 0,
            focstim_pan_manual_y: 0,
            focstim_pan_radius: 0.85,
            focstim_pan_orbit_hz: 0.20,
            focstim_pan_shape: 'sine',
            focstim_pan_hold: 0.35,
            focstim_pan_phase_deg: 0,
            focstim_pan_slew: 6.0,
            focstim_pan_dwell_a: 1.0,
            focstim_pan_dwell_b: 1.0,
            focstim_pan_dwell_c: 1.0,
            focstim_pan_dwell_d: 1.0,
            focstim_pan_live_x: 0.0,
            focstim_pan_live_y: 0.0,
            focstim_pan_live_focus: [100, 100, 100, 0],
            focstim_pan_active_elec: 0,
            focstim_relief_n: 3,
            focstim_afterglow_m: 6,
            focstim_anti_hab: true,
            focstim_landing_pct: 88,
            focstim_texture: 0,
            focstim_character: 0,
            focstim_pulse_floor: 0,
            focstim_engine: 2,
            focstim_cal_ma_500: 20,
            focstim_cal_ma_1000: 25,
            focstim_cal_ma_700: 10,
            focstim_cal_det_uc: 0,
            focstim_cal_comf_uc: 0,
            focstim_cal_max_uc: 0,
            focstim_cal_playing: '',
            focstim_cal_msg: '',
            focstim_tau_us: 355,
            focstim_tau_pad: [0, 0, 0],
            focstim_q_det: 0,
            focstim_q_comf: 0,
            focstim_q_max: 0,
            focstim_elec_cm2: 10,
            focstim_pad_area_a: FOCSTIM_DEFAULT_PAD_AREAS_CM2[0],
            focstim_pad_area_b: FOCSTIM_DEFAULT_PAD_AREAS_CM2[1],
            focstim_pad_area_c: FOCSTIM_DEFAULT_PAD_AREAS_CM2[2],
            focstim_pad_area_d: FOCSTIM_DEFAULT_PAD_AREAS_CM2[3],
            focstim_q_det_pad: [0, 0, 0],
            focstim_q_max_pad: [0, 0, 0],
            focstim_center_balance: FOCSTIM_DEFAULT_CENTER_BALANCE,
            focstim_scrotum_b_cap: FOCSTIM_DEFAULT_SCROTUM_B_CAP,
            focstim_tip_lock_en: false,
            focstim_carrier_ellip: -1,
            focstim_carrier_hand: -1,
            focstim_peel_guard_en: false,
            focstim_elec_cm: 10,
            focstim_move_cms: 3,
            focstim_shannon_k: FOCSTIM_DEFAULT_SHANNON_K,
            focstim_adapt_comp: true,
            focstim_climax_reserve_pct: 15,
            focstim_dose_guard_en: true,
            focstim_dose: {
                glansDoseMaMin: 0,
                rolling10mGlansRmsMa: 0,
                highLoadMin: 0,
                fatigueLevel: 'fresh',
                climaxReservePct: 15,
                reserveActive: false,
                plateauCeil: 64,
                ceil: 75,
                doseGuardEn: true,
                adaptPausedByGuard: false
            },
            focstim_rest_s: 30,
            focstim_rest_every_s: 150,
            focstim_iso_lead_ms: 35,
            focstim_m8v: 0,
            focstim_q_comf_p: 75,
            focstim_q_max_p: 150,
            focstim_diag_msg: '',
            focstim_diag_last: '',
            focstim_synth_source: 0,
            focstim_steer_sign: 1,
            focstim_cal_zero_ma: 2.0,
            focstim_cal_max_ma: 100.0,
            focstim_standalone_countdown: 0,
            focstim_last_error: null,
            focstim_telemetry: createDefaultFocStimTelemetry(),
            focstim_voice_triad: {
                v0: [0.30, 380, 16.0, 6.5, 1.0, 1.0, 0.0, 0.0],
                v1: [0.40, 650, 33.0, 6.0, 1.0, 1.0, 0.0, 0.0],
                v2: [0.30, 1180, 68.0, 5.5, 1.0, 1.0, 0.0, 0.0],
                steer: 0.0
            },

            // Section 8.1 Built-In Lab Utilities (Body Curve Wizard, Blind Feel Lab, Tap-to-Sync & Headroom)
            lab_sub_panel: 'body_curve', // 'body_curve' | 'feel_lab' | 'sync_headroom'
            lab_bc_pads: BODY_CURVE_PADS,
            lab_bc_mid_targets: BODY_CURVE_MIDPOINT_TARGETS,
            lab_bc_adapt_patterns: ADAPTATION_TEST_PATTERNS,
            lab_bc_pad_key: 'A',
            lab_bc_ma_600: 14,
            lab_bc_ma_1600: 22,
            lab_bc_actual_ma_600: null,
            lab_bc_actual_ma_1600: null,
            lab_bc_playing: '', // '' | 'tau_alt' | 'sting_sweep' | 'mid_alt'
            lab_bc_playing_label: '',
            lab_bc_sweep_hz: 650,
            lab_bc_sweep_ref_ma: 16,
            lab_bc_sweep_clamped_ma: null,
            lab_bc_mid_target: 'bc',
            lab_bc_mid_ref_ma: 18,
            lab_bc_mid_match_ma: 24,
            lab_bc_actual_mid_ref_ma: null,
            lab_bc_actual_mid_match_ma: null,
            lab_bc_adapt_pattern: 'continuous_99',
            lab_bc_adapt_running: false,
            lab_bc_adapt_elapsed_s: 0,
            lab_bc_adapt_points: [],
            lab_bc_adapt_slope: null,
            lab_bc_msg: '',

            lab_fl_matchups: FEEL_LAB_MATCHUPS,
            lab_fl_tags: FOCSTIM_FEEL_LAB_TAGS,
            lab_fl_matchup_id: FEEL_LAB_MATCHUPS[0].id,
            lab_fl_active_round: null,
            lab_fl_active_slot: 1,
            lab_fl_auto_alt: false,
            lab_fl_selected_tags: [],
            lab_fl_last_reveal: '',

            lab_sync_running: false,
            lab_sync_ma: 14,
            lab_sync_flash: false,

            // Section 8.2 Opt-In Local Session Telemetry & Post-Session Rating Card
            telem_opt_in: false,
            telem_recording: false,
            telem_live_sec: 0,
            telem_live_samples: 0,
            telem_live_recoils: 0,
            telem_live_bookmarks: 0,
            telem_persist_error: '',
            telem_bookmark_toast: '',
            telem_sessions: [],
            telem_selected_session: null,
            telem_rating_tags_list: FOCSTIM_RATING_ISSUE_TAGS,
            telem_rating_open: false,
            telem_rating_session_id: null,
            telem_rating_summary: null,
            telem_rating_pleasure: 0,
            telem_rating_climax: 0,
            telem_rating_tags: [],
            telem_rating_notes: '',
            lab_results: {
                bodyCurve: {
                    tauByPad: { A: null, B: null, C: null },
                    stingFloorHzByPad: { A: null, B: null, C: null },
                    midpointExponentB: null,
                    centerBalance: null,
                    adaptationRuns: []
                },
                feelLabRounds: [],
                syncAudit: { lastTrimMs: null, lastHeadroomAtIso: null }
            },
            // Neural Ideal Sensation Space (iS) Explorer & Smart Mode
            neural_mode: 'off',
            neural_shape_presets: V0_SHAPE_PRESETS,
            neural_readiness: {
                totalTrials: 0,
                interactiveTrials: 0,
                highScoreCount: 0,
                bookmarkCount: 0,
                recoilCount: 0,
                pairCount: 0,
                ready: false,
                canUseSmart: false,
                progressPct: 0
            },
            neural_config: {
                strategy: 'qd_logei',
                beta: 1.25,
                maxAversion: 0.28,
                morphSpeed: 0.55,
                repulsion: 0.75,
                temperature: 0.045,
                xfSec: 1.5,
                allowEarlySmartPreview: false,
                lockedDims: {},
                useNeuralClimax: true,
                useSmartPacing: true
            },
            neural_params: decodeCoordinateToReadableParams(getDefaultCoordinate()),
            neural_perceptual_niche: null,
            neural_prediction: { muMean: 0, muStd: 0, pBadMean: 0 },
            neural_active_point: null,
            neural_train_stats: { epochs: 0, trialCount: 0, pairCount: 0, loss: 0, durationMs: 0 },
            neural_qd_atlas: null,
            neural_ard_top: [],
            neural_gpu_info: { available: false, backend: 'cpu', name: 'CPU Worker' },
            neural_geodesic_mode: 'geodesic',
            neural_saved_modes: [],
            neural_active_saved_mode_id: null,
            neural_has_unsaved_mode_edits: false,
            neural_can_browse_prev: false,
            neural_browse_step: 0,
            neural_save_mode_name: '',
            neural_editing_mode_id: null,
            neural_editing_mode_name: '',
            neural_event_msg: '',
            neural_busy: false,
            neural_explore_trial_count: 0,
            neural_duel_state: null,
            neural_duel_count: 0,
            neural_duel_blind: false,
            neural_duel_less_sting: false,
            neural_sweep_state: null,
            neural_smart_pacing: {
                enabled: true,
                contrastBonus: 0,
                sustainabilityPct: 50,
                pacingMult: 1.0,
                observations: 0,
                totalTransitions: 0
            },
            neural_can_undo: false,
            neural_undo_label: '',
            neural_map_hover_tip: '',
            neural_atlas_anatomy_labels: ['Root / Perineum', 'Bridge', 'Glans Tip'],
            neural_atlas_rhythm_labels: ['Deep', 'Flutter', 'Krause', 'Velvet'],
            neural_atlas_field_labels: ['Focus', 'Swell', 'Orbit'],
            neural_confirm_reset: false,
            neural_sculptor_tip: '',
            neural_tuning_tip: '',
            neural_param_tips: NEURAL_PARAM_TIPS
        };
    },
    computed: {
        allCoyotePresets() {
            const backend = this.hardware_backend || 'coyote_v3';
            const builtIn = (this.coyote_built_in_presets || []).filter(p => {
                if (!p) return false;
                const target = p.targetBackend || 'both';
                return target === 'both' || target === backend;
            });
            return [
                ...builtIn,
                ...(this.user_coyote_presets || [])
            ];
        },
        coyoteModesByCategory() {
            const cats = this.coyote_mode_categories || COYOTE_MODE_CATEGORIES;
            const modes = this.coyote_receptor_modes || COYOTE_RECEPTOR_MODES;
            return cats.map(c => ({
                id: c.id,
                name: c.name,
                modes: (c.modes || []).map(id => modes.find(m => m && m.id === id)).filter(Boolean)
            })).filter(g => g.modes.length > 0);
        },
        activeFeelLabMatchups() {
            return this.hardware_backend === 'focstim_v4'
                ? (this.lab_fl_matchups || FEEL_LAB_MATCHUPS)
                : COYOTE_FEEL_LAB_MATCHUPS;
        },
        selectedCoyotePreset() {
            const id = this.coyote_selected_preset_id || DEFAULT_COYOTE_PRESET_ID;
            return this.allCoyotePresets.find(p => p && p.id === id) || (this.coyote_built_in_presets && this.coyote_built_in_presets[0]) || null;
        },
        activeUserCoyotePreset() {
            const id = this.coyote_selected_preset_id;
            if (!id || !Array.isArray(this.user_coyote_presets)) return null;
            return this.user_coyote_presets.find(p => p && p.id === id) || null;
        },
        recommendedTargetRangeText() {
            if (this.hardware_backend === 'focstim_v4' && Number(this.focstim_q_max) > 0) {
                return `75 comfortable • 150 calibrated max • 200 absolute max (+50 headroom)`;
            }
            const lim = Math.max(1, Number(this.coyote_limit_a) || 35);
            const low = Math.max(1, Math.round(lim * 0.86));
            const high = Math.max(low, Math.round(lim * 0.92));
            return `${low}–${high} (86–92% of Ceiling ${lim})`;
        },
        activeDualChannelModeObj() {
            const modes = this.coyote_dual_channel_modes || COYOTE_DUAL_CHANNEL_MODES;
            return modes.find(m => m.id === this.coyote_channel_b_mode) || modes[0];
        },
        activeCalibrationStage() {
            const stages = this.coyote_calibration_stages || COYOTE_CALIBRATION_STAGES;
            return stages[this.coyote_cal_stage_index] || stages[0];
        },
        activeCalibrationRecord() {
            if (!Array.isArray(this.coyote_cal_records)) return null;
            return this.coyote_cal_records[this.coyote_cal_stage_index] || null;
        },
        lockedCalibrationStagesCount() {
            if (!Array.isArray(this.coyote_cal_records)) return 0;
            return this.coyote_cal_records.filter(r => r && Number(r.comfortPeakA) > 0).length;
        },
        activeFocStimTopologyObj() {
            const list = this.focstim_topologies || FOCSTIM_TOPOLOGIES;
            return list.find(t => t.id === Number(this.focstim_topology)) || list[0];
        },
        focstimModesByCategory() {
            const cats = this.focstim_mode_categories || FOCSTIM_MODE_CATEGORIES;
            const modes = this.focstim_v3_modes || FOCSTIM_V3_MODES;
            const grouped = cats.map(c => ({
                ...c,
                modes: modes.filter(m => m.category === c.id)
            }));
            if (Array.isArray(this.neural_saved_modes) && this.neural_saved_modes.length > 0) {
                grouped.push({
                    id: 'saved_is',
                    name: '★ Saved iS Modes',
                    modes: this.neural_saved_modes.map(sm => ({
                        id: sm.id,
                        name: sm.name,
                        badge: sm.badge || `★ ${sm.name}`,
                        category: 'saved_is',
                        description: sm.summary || 'Custom 25D Ideal Sensation Space mode',
                        isCustomNeuralMode: true
                    }))
                });
            }
            return grouped;
        },
        activeFocStimSpatialModeObj() {
            const list = this.focstim_spatial_modes || FOCSTIM_SPATIAL_MODES;
            return list.find(m => m.id === this.focstim_spatial_mode) || list[0];
        },
        activeClimaxProfileObj() {
            const list = this.focstim_climax_profiles || FOCSTIM_CLIMAX_PROFILES;
            return list.find(p => p.id === this.coyote_climax_profile) || list[0];
        },
        neuralLockedCount() {
            return Object.keys(this.neural_config?.lockedDims || {}).length;
        },
        focstimElectrodeLabels() {
            if (Number(this.focstim_topology) === 2) {
                return ['A • Glans', 'B • Scrotum', 'C • Perineum', 'D • Aux'];
            }
            return ['Ch. A', 'Ch. B', 'Ch. C', 'Ch. D'];
        },
        focstimPeelWarningText() {
            const peel = this.focstim_telemetry?.peel;
            if (!Array.isArray(peel)) return '';
            const names = Number(this.focstim_topology) === 2
                ? ['Glans (A)', 'Scrotum (B)', 'Perineum (C)', 'Aux (D)']
                : ['Ch. A', 'Ch. B', 'Ch. C', 'Ch. D'];
            const bad = [];
            let anyMuted = false;
            for (let i = 0; i < 4; i++) {
                if (peel[i] >= 1) {
                    bad.push(names[i]);
                    if (peel[i] >= 2) anyMuted = true;
                }
            }
            if (!bad.length) return '';
            return anyMuted
                ? `🔇 Soft-Muted High-Impedance Pad: Check ${bad.join(' / ')} Pad Contact`
                : `⚠ Check ${bad.join(' / ')} Pad Contact (Proportional Peel Sting Guard Active)`;
        },
        dawMasterLevelPct() {
            const cap = Math.max(1, Number(this.coyote_limit_a) || 80);
            const cur = Number(this.coyote_current_strength_a) || 0;
            if (this.coyote_armed && cur > 0) {
                return Math.min(100, Math.max(2, Math.round((cur / cap) * 100)));
            }
            if (this.hardware_backend === 'focstim_v4') {
                return Math.min(100, Math.max(0, Math.max(this.focstimVoicePct(0), this.focstimVoicePct(1), this.focstimVoicePct(2))));
            }
            return Math.min(100, Math.max(0, Number(this.coyote_live_wave_pct) || 0));
        },
        activeReceptorModeShortName() {
            if (this.hardware_backend === 'focstim_v4' && Array.isArray(this.neural_saved_modes)) {
                const customFound = this.neural_saved_modes.find(m => m && m.id === this.coyote_receptor_mode);
                if (customFound) return customFound.badge || customFound.name;
            }
            const list = this.hardware_backend === 'focstim_v4'
                ? (this.focstim_v3_modes || FOCSTIM_V3_MODES)
                : (this.coyote_receptor_modes || COYOTE_RECEPTOR_MODES);
            const found = list.find(m => m && m.id === this.coyote_receptor_mode);
            return found ? (found.badge || found.name) : this.coyote_receptor_mode;
        },
        activeSavedModeObj() {
            if (!Array.isArray(this.neural_saved_modes)) return null;
            const targetId = this.neural_active_saved_mode_id || this.coyote_receptor_mode;
            return this.neural_saved_modes.find(m => m && m.id === targetId) || null;
        },
        labBcEffectiveMa600() {
            const cmd = Number(this.lab_bc_ma_600) || 0;
            const act = Number(this.lab_bc_actual_ma_600);
            return (Number.isFinite(act) && act > 1 && act < cmd - 0.5) ? Number(act.toFixed(1)) : cmd;
        },
        labBcEffectiveMa1600() {
            const cmd = Number(this.lab_bc_ma_1600) || 0;
            const act = Number(this.lab_bc_actual_ma_1600);
            return (Number.isFinite(act) && act > 1 && act < cmd - 0.5) ? Number(act.toFixed(1)) : cmd;
        },
        labBcTauClampWarning() {
            const parts = [];
            const cmd6 = Number(this.lab_bc_ma_600) || 0;
            const act6 = Number(this.lab_bc_actual_ma_600);
            if (Number.isFinite(act6) && act6 > 1 && act6 < cmd6 - 0.5) {
                parts.push(`600 Hz clamped ${cmd6.toFixed(1)} → ${act6.toFixed(1)} mA`);
            }
            const cmd16 = Number(this.lab_bc_ma_1600) || 0;
            const act16 = Number(this.lab_bc_actual_ma_1600);
            if (Number.isFinite(act16) && act16 > 1 && act16 < cmd16 - 0.5) {
                parts.push(`1600 Hz clamped ${cmd16.toFixed(1)} → ${act16.toFixed(1)} mA`);
            }
            if (!parts.length) return '';
            return `⚠ Hardware ceiling limited test tone (${parts.join('; ')}). Solving τ using actual delivered mA — raise Hard Ceiling or lower 600 Hz Ref for full range.`;
        },
        labBcTauEstimateUs() {
            return solveChronaxieUs(600, this.labBcEffectiveMa600, 1600, this.labBcEffectiveMa1600);
        },
        labBcCombinedTauUs() {
            return combinePerPadChronaxieUs(this.lab_results?.bodyCurve?.tauByPad);
        },
        labBcEffectiveMidRefMa() {
            const cmd = Number(this.lab_bc_mid_ref_ma) || 0;
            const act = Number(this.lab_bc_actual_mid_ref_ma);
            return (Number.isFinite(act) && act > 1 && act < cmd - 0.5) ? Number(act.toFixed(1)) : cmd;
        },
        labBcEffectiveMidMatchMa() {
            const cmd = Number(this.lab_bc_mid_match_ma) || 0;
            const act = Number(this.lab_bc_actual_mid_match_ma);
            return (Number.isFinite(act) && act > 1 && act < cmd - 0.5) ? Number(act.toFixed(1)) : cmd;
        },
        labBcMidClampWarning() {
            const parts = [];
            const cmdR = Number(this.lab_bc_mid_ref_ma) || 0;
            const actR = Number(this.lab_bc_actual_mid_ref_ma);
            if (Number.isFinite(actR) && actR > 1 && actR < cmdR - 0.5) {
                parts.push(`Single-Pad Ref clamped ${cmdR.toFixed(1)} → ${actR.toFixed(1)} mA`);
            }
            const cmdM = Number(this.lab_bc_mid_match_ma) || 0;
            const actM = Number(this.lab_bc_actual_mid_match_ma);
            if (Number.isFinite(actM) && actM > 1 && actM < cmdM - 0.5) {
                parts.push(`Match clamped ${cmdM.toFixed(1)} → ${actM.toFixed(1)} mA`);
            }
            if (!parts.length) return '';
            return `⚠ Hardware ceiling limited test tone (${parts.join('; ')}). Solving using actual delivered mA.`;
        },
        labBcMidpointFit() {
            return solveStevensExponentFromMidpoint(
                this.labBcEffectiveMidRefMa,
                this.labBcEffectiveMidMatchMa,
                this.lab_bc_mid_target === 'abc'
            );
        },
        labFlScoreboard() {
            return summarizeFeelLabRounds(this.lab_results?.feelLabRounds || []);
        },
        labSelectedMatchupObj() {
            const list = this.activeFeelLabMatchups;
            return list.find(m => m.id === this.lab_fl_matchup_id) || list[0];
        },
        labHeadroomSummary() {
            const t = this.focstim_telemetry || {};
            const vUtil = Math.round((Number(t.volt_util) || 0) * 100);
            const xfUtil = Math.round((Number(t.xfmr_util) || 0) * 100);
            const planScale = Number(t.plan_scale_min ?? 1.0);
            const rmsScale = Number(t.rms_scale_min ?? 1.0);
            const skinR = Array.isArray(t.skin_ohm) ? t.skin_ohm : [0, 0, 0, 0];
            const skinX = Array.isArray(t.skin_react_ohm) ? t.skin_react_ohm : [0, 0, 0, 0];
            const pads = [0, 1, 2].map((i) => {
                const r = Number(skinR[i]) || 0;
                const x = Number(skinX[i]) || 0;
                return {
                    label: i === 0 ? 'A • Glans' : (i === 1 ? 'B • Scrotum' : 'C • Perineum'),
                    zMag: Number(Math.hypot(r, x).toFixed(0)),
                    phaseDeg: (r > 0 || x !== 0) ? Number(((Math.atan2(x, r) * 180) / Math.PI).toFixed(1)) : 0,
                    rmsMa: Number((t.rms_mA?.[i] || 0).toFixed(1)),
                    peel: Number(t.peel?.[i] || 0)
                };
            });
            return {
                vUtil,
                xfUtil,
                vDrive: Number((t.v_drive || 0).toFixed(1)),
                planScalePct: Math.round(planScale * 100),
                rmsScalePct: Math.round(rmsScale * 100),
                planClamped: planScale < 0.99,
                rmsClamped: rmsScale < 0.99 || (Number(t.rms_lim) || 0) > 0,
                chargeLim: Number(t.charge_lim) || 0,
                carrierAdaptLim: Number(t.carrier_adapt_lim) || 0,
                rmsLim: Number(t.rms_lim) || 0,
                rxGapMs: Number(t.rx_gap_ms) || 0,
                rxGapP99Ms: Number(t.rx_gap_p99_ms) || 0,
                pads
            };
        }
    },
    async mounted() {
        this._injectCoyoteLayoutStyles();
        if (typeof localStorage !== 'undefined') {
            try {
                const savedTab = localStorage.getItem(STUDIO_TAB_STORAGE_KEY);
                const validTabs = ['perform', 'synth', 'mod', 'hardware', 'lab', 'neural'];
                this.active_studio_tab = (savedTab && validTabs.includes(savedTab)) ? savedTab : 'perform';
            } catch (_) {
                this.active_studio_tab = 'perform';
            }
        }
        if (!this.embedded) await this.loadTheme();
        await this.loadCoyotePresets();
        await this.loadSavedCalibrationResult();
        this._restoreCoyoteActiveState();
        this._initCoyoteEngine();
        this._initLabAndTelemetryState();
        // Start the 4x25ms synthesis preview clock on mount without overwriting transport_mode or auto-connecting Virtual Sandbox
        if (this.coyote_engine && !this.coyote_engine.isRunning()) {
            this.coyote_active = true;
            this.coyote_engine.start();
            this._refreshCoyoteStatusLabel();
        }
        if (this.embedded) return;
        this._initStandaloneBreathConductor();

        if (typeof window !== 'undefined') {
            this._windowStateHandler = (e) => {
                if (e.detail && e.detail.isMaximized !== undefined) this.isWindowMaximized = e.detail.isMaximized;
                if (e.detail && e.detail.isCollapsed !== undefined) this.isWindowCollapsed = e.detail.isCollapsed;
            };
            window.addEventListener('hypnostation-window-state', this._windowStateHandler);
            if (window.electronAPI && typeof window.electronAPI.isWindowMaximized === 'function') {
                window.electronAPI.isWindowMaximized().then(isMax => {
                    this.isWindowMaximized = !!isMax;
                }).catch(() => {});
            }
            this._keydownHandler = (e) => {
                if (e.key === 'F12') {
                    e.preventDefault();
                    this.coyote_emergency_stop('f12_hotkey');
                    return;
                }
                if (e.key === 'Escape' && this.telem_rating_open) {
                    e.preventDefault();
                    this.telem_skip_rating();
                    return;
                }
                const tag = e.target && e.target.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
                if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return;
                const k = String(e.key || '').toLowerCase();
                if (this.lab_fl_active_round && (k === '1' || k === '2')) {
                    this.lab_fl_select_slot(Number(k));
                    e.preventDefault();
                    return;
                }
                if (!this.lab_fl_active_round && this.neural_mode === 'duel') {
                    if (k === '1') { this.neural_duel_select('A'); e.preventDefault(); return; }
                    if (k === '2') { this.neural_duel_select('B'); e.preventDefault(); return; }
                    if (k === 't') { this.neural_duel_vote('tie'); e.preventDefault(); return; }
                    if (k === 'x') { this.neural_duel_reroll(); e.preventDefault(); return; }
                    if (e.key === 'Enter' && tag !== 'BUTTON' && tag !== 'A') {
                        this.neural_duel_vote(this.neural_duel_state?.activeSlot === 'B' ? 'B' : 'A');
                        e.preventDefault();
                        return;
                    }
                }
                if (!this.lab_fl_active_round && this.neural_mode === 'sweep') {
                    if ((e.code === 'Space' || e.key === ' ') && tag !== 'BUTTON' && tag !== 'A') {
                        this.neural_sweep_stamp(false);
                        e.preventDefault();
                        return;
                    }
                    if (e.key === '[') { this.neural_sweep_nudge(-0.08); e.preventDefault(); return; }
                    if (e.key === ']') { this.neural_sweep_nudge(0.08); e.preventDefault(); return; }
                    if (k === 'x') { this.neural_sweep_reroll('auto'); e.preventDefault(); return; }
                }
                if (!this.lab_fl_active_round && this.neural_mode !== 'off') {
                    if (k === 'd') { this.neural_dislike_current(); e.preventDefault(); return; }
                    if (k === 'z') { this.neural_undo_last(); e.preventDefault(); return; }
                }
                if (!(this.coyote_active || this.coyote_armed)) return;
                if (k === 'e') this.coyote_edge_hold();
                else if (k === 'r') this.coyote_edge_resume();
                else if (k === 'w') this.coyote_start_climax_escalation();
                else if (k === 'u') this.coyote_trigger_climax_summit();
                else if (k === 'n') this.focstim_trigger_contraction();
                else if (k === 'l') this.coyote_set_climax_stage('afterglow');
                else if (k === 'p') this.coyote_stop_climax_escalation();
                else if (k === 'b') this.focstim_bookmark_sweet_spot();
                else return;
                e.preventDefault();
            };
            window.addEventListener('keydown', this._keydownHandler);
        }
    },
    beforeUnmount() {
        try { this._neuralStateUnsub?.(); this._neuralStateUnsub = null; } catch (_) {}
        try { this._neuralEventUnsub?.(); this._neuralEventUnsub = null; } catch (_) {}
        try { this.focstim_cal_stop(); } catch (_) {}
        try { this.lab_stop_all_tests(); } catch (_) {}
        try { releaseSharedCoyoteEngineCallbacks(this._coyoteCallbackOwner()); } catch (_) {}
        if (this._telemToastTimer) {
            clearTimeout(this._telemToastTimer);
            this._telemToastTimer = null;
        }
        if (this._neuralResetConfirmTimer) {
            clearTimeout(this._neuralResetConfirmTimer);
            this._neuralResetConfirmTimer = null;
        }
        if (this._neuralDrawRafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(this._neuralDrawRafId);
            this._neuralDrawRafId = null;
        }
        if (this._labSyncAudioCtx && typeof this._labSyncAudioCtx.close === 'function') {
            try { this._labSyncAudioCtx.close().catch(() => {}); } catch (_) {}
            this._labSyncAudioCtx = null;
        }
        if (this._coyotePresetSaveTimer) {
            clearTimeout(this._coyotePresetSaveTimer);
            this._coyotePresetSaveTimer = null;
        }
        if (this._dropSimTimer) {
            clearTimeout(this._dropSimTimer);
            this._dropSimTimer = null;
        }
        if (this.standalone_breath_engine) {
            this.standalone_breath_engine.stop();
            this.standalone_breath_engine = null;
        }
        if (typeof window !== 'undefined') {
            if (this._windowStateHandler) {
                window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
            }
            if (this._keydownHandler) {
                window.removeEventListener('keydown', this._keydownHandler);
            }
        }
    },
    methods: {
        _injectCoyoteLayoutStyles() {
            if (typeof document === 'undefined') return;
            // All DAW tabbed rack & single-scrollbar styles live in src/styles/coyote.css;
            // remove any legacy injected 3-col style element to prevent conflicting scrollbars.
            const legacy = document.getElementById('hypnostation-coyote-3col-layout-style');
            if (legacy && legacy.parentNode) {
                legacy.parentNode.removeChild(legacy);
            }
        },
        setStudioTab(tabId) {
            const validTabs = ['perform', 'synth', 'mod', 'hardware', 'lab', 'neural'];
            const nextTab = validTabs.includes(tabId) ? tabId : 'perform';
            this.active_studio_tab = nextTab;
            if (nextTab === 'lab') {
                this.telem_refresh_sessions();
                if (!this.embedded && !this.telem_rating_open) {
                    const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
                    const pending = rec.getPendingRatingSession();
                    if (pending) this._openRatingCardForSession(pending);
                }
            } else if (nextTab === 'neural') {
                if (this.hardware_backend === 'coyote_v3') {
                    this.coyote_neural_sync_snapshot();
                    this.$nextTick(() => this.coyote_neural_draw_map());
                } else {
                    this._syncNeuralFromExplorer();
                    this.$nextTick(() => this._scheduleNeuralMapDraw());
                }
            } else if (nextTab === 'hardware' && this.coyote_ws_qr_payload) {
                this.$nextTick(() => this._renderCoyoteWsQrCanvas());
            }
            if (typeof localStorage !== 'undefined') {
                try { localStorage.setItem(STUDIO_TAB_STORAGE_KEY, nextTab); } catch (_) {}
            }
        },
        launchCalibrationWizard() {
            this.setStudioTab('hardware');
            this.coyote_start_calibration();
        },
        coyote_quick_connect_toggle() {
            if (this.hardware_backend === 'focstim_v4') {
                if (this.focstim_connected) this.focstim_disconnect();
                else this.focstim_connect();
            } else {
                if (this.coyote_connected) this.coyote_disconnect();
                else this.coyote_connect();
            }
        },
        focstimVoiceLabel(vIdx) {
            const isE2 = Number(this.focstim_engine) === 2 && Number(this.focstim_synth_source) !== 1;
            if (isE2) {
                if (vIdx === 0) return 'V0 Dominant / Anchor';
                if (vIdx === 1) return 'V1 Support / Gap-Fill';
                return 'V2 Flare / Continuity';
            }
            if (vIdx === 0) return 'V0 Sub (T10–L2)';
            if (vIdx === 1) return 'V1 Mid (S2–S4)';
            return 'V2 High (Krause)';
        },
        focstimElectrodeCycleSharePct(elecIdx) {
            const is4p = Number(this.focstim_topology) >= 3;
            const dA = Math.max(0.1, Number(this.focstim_pan_dwell_a) || 1.0);
            const dB = Math.max(0.1, Number(this.focstim_pan_dwell_b) || 1.0);
            const dC = Math.max(0.1, Number(this.focstim_pan_dwell_c) || 1.0);
            const dD = is4p ? Math.max(0.1, Number(this.focstim_pan_dwell_d) || 1.0) : 0.0;
            const total = dA + dB + dC + dD;
            const val = elecIdx === 0 ? dA : (elecIdx === 1 ? dB : (elecIdx === 2 ? dC : dD));
            return Math.round((val / Math.max(0.1, total)) * 100);
        },
        focstim_apply_spatial_preset(presetId) {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.applyFocStimSpatialPreset === 'function') {
                const updated = this.coyote_engine.applyFocStimSpatialPreset(presetId);
                this._syncFocStimEspSettingsToState(updated);
                if (this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            }
        },
        focstimVoicePct(vIdx) {
            const key = vIdx === 0 ? 'v0' : (vIdx === 1 ? 'v1' : 'v2');
            const useLiveTelem = this.focstim_transport_mode !== 'virtual' && this.focstim_connected;
            const amp = useLiveTelem
                ? Number(this.focstim_telemetry?.[key]?.amp || 0)
                : Number(this.focstim_voice_triad?.[key]?.[0] || 0);
            return Math.min(100, Math.max(0, Math.round(amp * 100)));
        },
        focstimVoiceMetaText(vIdx) {
            const key = vIdx === 0 ? 'v0' : (vIdx === 1 ? 'v1' : 'v2');
            const useLiveTelem = this.focstim_transport_mode !== 'virtual' && this.focstim_connected;
            const amp = useLiveTelem
                ? Number(this.focstim_telemetry?.[key]?.amp || 0)
                : Number(this.focstim_voice_triad?.[key]?.[0] || 0);
            const isE2 = Number(this.focstim_engine) === 2 && Number(this.focstim_synth_source) !== 1;
            if (amp <= 0.001) {
                if (isE2) {
                    if (vIdx === 2) {
                        return this.coyote_receptor_mode === 'trkB_ret_biomimetic_psth'
                            ? 'Standby (Exhale OFF-Flare)'
                            : 'Standby (Rule 2 Time-Shared)';
                    }
                    if (vIdx === 1) return 'Standby (Single-Voice Mode)';
                }
                return '0.0Hz (Idle)';
            }
            const triadTuple = this.focstim_voice_triad?.[key] || [0, vIdx === 0 ? 750 : (vIdx === 1 ? 1100 : 1200), vIdx === 0 ? 33 : 50];
            const hz = useLiveTelem
                ? Number(this.focstim_telemetry?.[key]?.Hz || triadTuple[2] || 33)
                : Number(triadTuple[2] || 33);
            const telemFc = Number(this.focstim_telemetry?.[key]?.fc || 0);
            // If firmware JSON telemetry omitted v0_fc/v1_fc/v2_fc (leaving default 380/650/1180), prefer the active Engine 2 carrier
            const defaultOldFc = vIdx === 0 ? 380 : (vIdx === 1 ? 650 : 1180);
            const fc = (useLiveTelem && telemFc > 0 && !(isE2 && telemFc === defaultOldFc))
                ? Math.round(telemFc)
                : Math.round(Number(triadTuple[1]) || (isE2 ? 800 : defaultOldFc));
            const deliv = Math.round((this.focstim_telemetry?.v_deliv?.[vIdx] ?? 1) * 100);
            return `${hz.toFixed(1)}Hz @ ${fc}Hz (${deliv}%)`;
        },
        async loadTheme() {
            let saved = localStorage.getItem(APP_THEME_STORAGE_KEY);
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                const dbTheme = await window.dataService.getSetting(APP_THEME_STORAGE_KEY);
                if (dbTheme) saved = dbTheme;
            }
            if (saved && this.themes.some(t => t.id === saved)) {
                this.currentTheme = saved;
            }
            this.applyTheme(this.currentTheme);
        },
        setTheme(themeId) {
            this.currentTheme = themeId;
            localStorage.setItem(APP_THEME_STORAGE_KEY, themeId);
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting(APP_THEME_STORAGE_KEY, themeId).catch(() => {});
            }
            this.applyTheme(themeId);
        },
        applyTheme(themeId) {
            const root = document.documentElement;
            if (!themeId || themeId === 'hypnostation') {
                root.removeAttribute('data-theme');
            } else {
                root.setAttribute('data-theme', themeId);
            }
        },
        async loadCoyotePresets() {
            let loaded = null;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                try {
                    const raw = await window.dataService.getSetting('user_coyote_presets');
                    if (raw) {
                        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                        if (Array.isArray(parsed)) loaded = parsed;
                    }
                } catch (e) {}
            }
            if (!loaded && typeof localStorage !== 'undefined') {
                try {
                    const localRaw = localStorage.getItem('user_coyote_presets');
                    if (localRaw) {
                        const parsed = JSON.parse(localRaw);
                        if (Array.isArray(parsed)) loaded = parsed;
                    }
                } catch (e) {}
            }
            if (Array.isArray(loaded)) {
                this.user_coyote_presets = loaded;
            }
        },
        persistCoyotePresets() {
            const serialized = JSON.stringify(this.user_coyote_presets || []);
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('user_coyote_presets', serialized);
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('user_coyote_presets', serialized).catch(() => {});
            }
        },
        _initStandaloneBreathConductor() {
            this.standalone_breath_engine = new harmonicGridSync(
                this.standalone_breath_period,
                0.25,
                false,
                false,
                false,
                false,
                this.standalone_breath_inhale_ratio
            );
            this.standalone_breath_engine.onPhaseTick = (cycleProgress, inhaleRatio, breathWave) => {
                this.standalone_breath_phase_pct = Math.round(cycleProgress * 100);
                this.standalone_breath_wave = Number(breathWave.toFixed(2));
                this.standalone_breath_is_inhale = cycleProgress < inhaleRatio;
                if (this.coyote_engine && this.coyote_sync_harmony) {
                    this.coyote_engine.modulateWithBreath(
                        breathWave,
                        cycleProgress,
                        inhaleRatio,
                        this.standalone_breath_period
                    );
                }
            };
            this.standalone_breath_engine.onPeak = () => {
                if (this.coyote_engine && this.coyote_sync_harmony) {
                    this.coyote_engine.onHarmonicPeak();
                }
            };
            this.standalone_breath_engine.onTurnover = () => {
                if (this.coyote_engine && this.coyote_sync_harmony) {
                    this.coyote_engine.onHarmonicTurnover();
                }
            };
            if (this.standalone_breath_active) {
                this.standalone_breath_engine.start();
            }
        },
        toggleStandaloneBreathConductor() {
            this.standalone_breath_active = !this.standalone_breath_active;
            if (!this.standalone_breath_engine) {
                this._initStandaloneBreathConductor();
                return;
            }
            if (this.standalone_breath_active) {
                this.standalone_breath_engine.start();
            } else {
                this.standalone_breath_engine.stop();
            }
        },
        setStandaloneBreathCadence(preset) {
            this.standalone_breath_cadence = preset;
            if (preset === '4-6') this.standalone_breath_inhale_ratio = 0.40;
            else if (preset === '5-5') this.standalone_breath_inhale_ratio = 0.50;
            else if (preset === '3-7') this.standalone_breath_inhale_ratio = 0.30;
            this.updateStandaloneBreathSettings();
        },
        updateStandaloneBreathSettings() {
            if (this.standalone_breath_engine) {
                this.standalone_breath_engine.updateSettings(
                    this.standalone_breath_period,
                    0.25,
                    false,
                    false,
                    false,
                    false,
                    this.standalone_breath_inhale_ratio
                );
            }
        },
        triggerSimulatedFractionationDrop() {
            if (!this.coyote_engine) this._initCoyoteEngine();
            if (this.standalone_simulating_drop) {
                if (this._dropSimTimer) clearTimeout(this._dropSimTimer);
                this.standalone_simulating_drop = false;
                this.coyote_engine.onFractionationDrop(false);
                this._refreshCoyoteStatusLabel();
                return;
            }
            this.standalone_simulating_drop = true;
            this.coyote_engine.onFractionationDrop(true);
            this._refreshCoyoteStatusLabel();
            this._dropSimTimer = setTimeout(() => {
                this.standalone_simulating_drop = false;
                if (this.coyote_engine) {
                    this.coyote_engine.onFractionationDrop(false);
                }
                this._refreshCoyoteStatusLabel();
            }, 1500);
        },
        _coyoteCallbackOwner() {
            return this.embedded ? 'coyote_controller_embedded' : 'coyote_controller_page';
        },
        _initCoyoteEngine() {
            if (this.coyote_engine) return this.coyote_engine;
            const handleStatus = (status) => {
                if (!status) return;
                this.coyote_connected = Boolean(status.connected);
                this.coyote_connecting = (status.connectionState === 'connecting');
                if (status.deviceName) this.coyote_device_name = status.deviceName;
                if (status.batteryLevel !== undefined && status.batteryLevel !== null) {
                    this.coyote_battery_level = status.batteryLevel;
                }
                if (status.gatekeeper) {
                    this.coyote_armed = Boolean(status.gatekeeper.armed);
                    this.coyote_limit_a = Number(status.gatekeeper.userLimitA) || this.coyote_limit_a;
                    this.coyote_limit_locked = Boolean(status.gatekeeper.limitLocked);
                    this.coyote_channel_a_only = Boolean(status.gatekeeper.channelAOnly);
                    if (this.coyote_engine && typeof this.coyote_engine.baseTargetStrengthA === 'number') {
                        this.coyote_target_strength_a = this.coyote_engine.baseTargetStrengthA;
                    }
                    this.coyote_modulated_target_a = Number(status.gatekeeper.targetStrengthA) || 0;
                    this.coyote_current_strength_a = Number(status.gatekeeper.currentStrengthA) || 0;
                    this.coyote_device_reported_a = Number(status.gatekeeper.deviceReportedStrengthA ?? status.gatekeeper.hardwareReadbackA) || 0;
                    if (!status.gatekeeper.channelAOnly) {
                        this.coyote_limit_b = Number(status.gatekeeper.userLimitB ?? 0);
                    }
                    if (this.coyote_engine && typeof this.coyote_engine.baseTargetStrengthB === "number") {
                        this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB;
                    }
                    this.coyote_modulated_target_b = Number(status.gatekeeper.targetStrengthB) || 0;
                    this.coyote_current_strength_b = Number(status.gatekeeper.currentStrengthB) || 0;
                    this.coyote_device_reported_b = Number(status.gatekeeper.deviceReportedStrengthB ?? status.gatekeeper.hardwareReadbackB) || 0;
                    if (status.gatekeeper.lastTripReason) {
                        this.coyote_last_trip_reason = status.gatekeeper.lastTripReason;
                    }
                }
                this._refreshCoyoteStatusLabel();
            };

            const handleTelemetry = (tick) => {
                if (!tick) return;
                if (tick.armed !== undefined) {
                    this.coyote_armed = Boolean(tick.armed);
                }
                this.coyote_current_strength_a = Number(tick.safeStrengthA ?? tick.strengthA) || 0;
                if (typeof tick.baseTargetStrengthA === 'number') {
                    this.coyote_target_strength_a = tick.baseTargetStrengthA;
                }
                if (typeof tick.modulatedTargetStrengthA === 'number') {
                    this.coyote_modulated_target_a = tick.modulatedTargetStrengthA;
                }
                this.coyote_current_strength_b = Number(tick.safeStrengthB ?? tick.strengthB) || 0;
                if (typeof tick.baseTargetStrengthB === "number") {
                    this.coyote_target_strength_b = tick.baseTargetStrengthB;
                }
                if (typeof tick.modulatedTargetStrengthB === "number") {
                    this.coyote_modulated_target_b = tick.modulatedTargetStrengthB;
                }
                if (tick.receptorMode && tick.receptorMode !== this.coyote_receptor_mode) {
                    this.coyote_receptor_mode = tick.receptorMode;
                }
                if (tick.channelBMode && tick.channelBMode !== this.coyote_channel_b_mode) {
                    this.coyote_channel_b_mode = tick.channelBMode;
                }
                if (tick.receptorModeB && tick.receptorModeB !== this.coyote_receptor_mode_b) {
                    this.coyote_receptor_mode_b = tick.receptorModeB;
                }
                const sliceFreqs = Array.isArray(tick.displayFreqHzA) ? tick.displayFreqHzA : tick.freqHzA;
                const sliceInts = Array.isArray(tick.displayIntA) ? tick.displayIntA : tick.intA;
                if (Array.isArray(sliceFreqs) && sliceFreqs.length === 4) {
                    this.coyote_live_slices_hz = [...sliceFreqs];
                    const avgHz = Math.round((sliceFreqs[0] + sliceFreqs[1] + sliceFreqs[2] + sliceFreqs[3]) / 4);
                    this.coyote_live_freq_hz = avgHz;
                }
                if (Array.isArray(sliceInts) && sliceInts.length === 4) {
                    this.coyote_live_slices_pct = sliceInts.map(v => (v > 100 ? 0 : v));
                    const avgPct = Math.round((this.coyote_live_slices_pct[0] + this.coyote_live_slices_pct[1] + this.coyote_live_slices_pct[2] + this.coyote_live_slices_pct[3]) / 4);
                    this.coyote_live_wave_pct = avgPct;
                }
                const sliceFreqsB = Array.isArray(tick.displayFreqHzB) ? tick.displayFreqHzB : tick.freqHzB;
                const sliceIntsB = Array.isArray(tick.displayIntB) ? tick.displayIntB : tick.intB;
                if (Array.isArray(sliceFreqsB) && sliceFreqsB.length === 4) {
                    this.coyote_live_slices_hz_b = [...sliceFreqsB];
                    this.coyote_live_freq_hz_b = Math.round((sliceFreqsB[0] + sliceFreqsB[1] + sliceFreqsB[2] + sliceFreqsB[3]) / 4);
                }
                if (Array.isArray(sliceIntsB) && sliceIntsB.length === 4) {
                    this.coyote_live_slices_pct_b = sliceIntsB.map(v => (v > 100 ? 0 : v));
                    this.coyote_live_wave_pct_b = Math.round((this.coyote_live_slices_pct_b[0] + this.coyote_live_slices_pct_b[1] + this.coyote_live_slices_pct_b[2] + this.coyote_live_slices_pct_b[3]) / 4);
                }
                if (tick.isoSensationScaleFactorB !== undefined) {
                    this.coyote_iso_scale_factor_b = Number(tick.isoSensationScaleFactorB) || 1.0;
                }
                this.coyote_is_crossfading_pattern = Boolean(tick.isCrossfadingPattern);
                this.coyote_in_relief_dip = Boolean(tick.inReliefDip);
                this.coyote_in_peak_accent = Boolean(tick.inPeakAccent);
                this.coyote_in_off_transient = Boolean(tick.inOffTransient);
                this.coyote_in_afterglow = Boolean(tick.inAfterglowCycle);
                const nowMod = Date.now();
                if (!this._modListAtMs || nowMod - this._modListAtMs > 500) {
                    this._modListAtMs = nowMod;
                    if (this.coyote_engine && typeof this.coyote_engine.getActiveLevelModulators === 'function') {
                        this.coyote_active_modulators = this.coyote_engine.getActiveLevelModulators(nowMod);
                    }
                }
                if (tick.isoSensationScaleFactor !== undefined) {
                    this.coyote_iso_scale_factor = Number(tick.isoSensationScaleFactor) || 1.0;
                }
                if (tick.audioRmsLevel !== undefined) {
                    this.coyote_audio_rms_level = Number(tick.audioRmsLevel) || 0;
                }
                if (tick.focstimVoiceTriad) {
                    this.focstim_voice_triad = tick.focstimVoiceTriad;
                }
                if (tick.focstimPan2d) {
                    this.focstim_pan_live_x = Number(tick.focstimPan2d.x) || 0;
                    this.focstim_pan_live_y = Number(tick.focstimPan2d.y) || 0;
                    if (Array.isArray(tick.focstimPan2d.electrodeFocusPct)) {
                        this.focstim_pan_live_focus = [...tick.focstimPan2d.electrodeFocusPct];
                    }
                    if (typeof tick.focstimPan2d.activeElectrodeIndex === 'number') {
                        this.focstim_pan_active_elec = tick.focstimPan2d.activeElectrodeIndex;
                    }
                }
                if (tick.focstimTelemetry) {
                    this.focstim_telemetry = tick.focstimTelemetry;
                }
                if (this.hardware_backend === 'focstim_v4' && this.coyote_engine?.neuralExplorer?.isActive() && this.active_studio_tab === 'neural') {
                    const nowUiMs = Date.now();
                    if (!this._lastNeuralUiMs || (nowUiMs - this._lastNeuralUiMs) >= 200) {
                        this._lastNeuralUiMs = nowUiMs;
                        const snap = this.coyote_engine.neuralExplorer.getLightUiSnapshot(nowUiMs);
                        if (this.neural_mode === 'smart') {
                            this._neuralGeodesicProj = snap.geodesicProj || [];
                            if (snap.currentProj || (Array.isArray(snap.trailProj) && snap.trailProj.length > 0)) {
                                if (!this._neuralProjection) this._neuralProjection = { points: [], current: null, trail: [] };
                                this._neuralProjection.current = snap.currentProj || this._neuralProjection.current || null;
                                this._neuralProjection.trail = snap.trailProj || this._neuralProjection.trail || [];
                                this._scheduleNeuralMapDraw();
                            }
                            if (!this._lastNeuralParamsUiMs || (nowUiMs - this._lastNeuralParamsUiMs) >= 350) {
                                this._lastNeuralParamsUiMs = nowUiMs;
                                this.neural_active_point = snap.activePoint;
                                this.neural_params = snap.readableParams;
                                this.neural_perceptual_niche = snap.perceptualNiche || null;
                                this.neural_prediction = snap.prediction;
                                this.neural_geodesic_mode = snap.geodesicBridgeMode || 'geodesic';
                                if (snap.smartPacing) this.neural_smart_pacing = snap.smartPacing;
                            }
                        } else if (this.neural_mode === 'sweep') {
                            this.neural_sweep_state = snap.sweepState || null;
                            this._neuralSweepProj = snap.sweepState
                                ? { projCurve: snap.sweepState.projCurve || [], projCur: snap.sweepState.projCur || null }
                                : null;
                            this.neural_active_point = snap.activePoint;
                            this.neural_params = snap.readableParams;
                            this.neural_perceptual_niche = snap.perceptualNiche || null;
                            this.neural_prediction = snap.prediction;
                            if (snap.currentProj) {
                                if (!this._neuralProjection) this._neuralProjection = { points: [], current: null, trail: [] };
                                this._neuralProjection.current = snap.currentProj;
                            }
                            this._scheduleNeuralMapDraw();
                        } else {
                            this.neural_active_point = snap.activePoint;
                            if (snap.perceptualNiche) this.neural_perceptual_niche = snap.perceptualNiche;
                        }
                        if (snap.canUndo !== undefined) this.neural_can_undo = Boolean(snap.canUndo);
                        if (snap.undoLabel !== undefined) this.neural_undo_label = snap.undoLabel || '';
                        if (snap.hasUnsavedSavedModeEdits !== undefined) this.neural_has_unsaved_mode_edits = Boolean(snap.hasUnsavedSavedModeEdits);
                    }
                }
                if (tick.focstimDose) {
                    this.focstim_dose = tick.focstimDose;
                }
                if (tick.sessionDose) {
                    this.coyote_dose = tick.sessionDose;
                } else if (this.hardware_backend === 'coyote_v3' && this.coyote_engine && typeof this.coyote_engine.getSessionDoseSnapshot === 'function') {
                    this.coyote_dose = this.coyote_engine.getSessionDoseSnapshot();
                }
                if (this.hardware_backend === 'coyote_v3' && this.active_studio_tab === 'neural' && this.coyote_engine?.coyoteNeuralExplorer?.active) {
                    const nowCN = Date.now();
                    if (!this._lastCoyoteNeuralUiMs || (nowCN - this._lastCoyoteNeuralUiMs) >= 250) {
                        this._lastCoyoteNeuralUiMs = nowCN;
                        this.coyote_neural_sync_snapshot();
                    }
                }
                this._syncLiveTelemetryCounters();
                if (tick.climaxSnapshot) {
                    this._syncClimaxSnapshot(tick.climaxSnapshot);
                }
                this._refreshCoyoteStatusLabel();
            };

            const handleFocStimStatus = (fsStatus) => {
                if (!fsStatus) return;
                this.focstim_connected = Boolean(fsStatus.connected);
                this.focstim_connecting = (fsStatus.connectionState === 'connecting');
                if (fsStatus.deviceName) this.focstim_device_name = fsStatus.deviceName;
                if (fsStatus.transportMode) this.focstim_transport_mode = fsStatus.transportMode;
                if (fsStatus.topology) this.focstim_topology = Number(fsStatus.topology);
                if (fsStatus.stm32OutputMode) this.focstim_stm32_mode = Number(fsStatus.stm32OutputMode);
                if (fsStatus.synthSourceMode !== undefined) this.focstim_synth_source = Number(fsStatus.synthSourceMode);
                if (fsStatus.harmonicSteerSign !== undefined) this.focstim_steer_sign = Number(fsStatus.harmonicSteerSign);
                if (fsStatus.standaloneCountdownSec !== undefined) this.focstim_standalone_countdown = Number(fsStatus.standaloneCountdownSec) || 0;
                if (fsStatus.lastError !== undefined) this.focstim_last_error = fsStatus.lastError;
                if (fsStatus.telemetry) {
                    this.focstim_telemetry = { ...fsStatus.telemetry };
                }
                if (fsStatus.tcpHost && !this.focstim_tcp_host) this.focstim_tcp_host = fsStatus.tcpHost;
                if (fsStatus.wifiSetupMessage !== undefined && fsStatus.wifiSetupState !== 'idle') this.focstim_wifi_status = fsStatus.wifiSetupMessage;
                if (this.coyote_engine && this.coyote_engine.focstimManager && this.coyote_engine.focstimManager.pairingToken) {
                    this.focstim_pairing_token = this.coyote_engine.focstimManager.pairingToken;
                }
                this._refreshCoyoteStatusLabel();
            };

            const callbacks = {
                onStateChange: handleStatus,
                onTelemetryTick: handleTelemetry,
                onQrReady: (qrText) => {
                    this.coyote_ws_qr_payload = qrText || '';
                    this.$nextTick(() => this._renderCoyoteWsQrCanvas());
                },
                onCalibrationUpdate: (calSnap) => {
                    this._syncCalibrationSnapshot(calSnap);
                },
                onClimaxUpdate: (climaxSnap) => {
                    this._syncClimaxSnapshot(climaxSnap);
                },
                onFocStimStatusChange: handleFocStimStatus,
                onFocStimTelemetry: (telem) => {
                    const nowMs = Date.now();
                    if (this._lastFocStimTelemUiMs && (nowMs - this._lastFocStimTelemUiMs) < 100) return;
                    this._lastFocStimTelemUiMs = nowMs;
                    if (telem) this.focstim_telemetry = { ...telem };
                    this._refreshCoyoteStatusLabel();
                },
                onFocStimTokenInfo: (info) => {
                    // Boot (unprovisioned) tokens can never authenticate over TCP; the manager auto-provisions instead
                    if (info && info.token && info.provisioned && info.token !== 'REDACTED') {
                        this.focstim_pairing_token = info.token;
                    }
                },
                onFocStimError: (errMsg) => {
                    this.focstim_last_error = errMsg;
                    this._refreshCoyoteStatusLabel();
                },
                onSessionTelemetryFinished: (completedSession) => {
                    this._onTelemetrySessionFinished(completedSession);
                }
            };

            const sharedEngine = getSharedCoyotePulseEngine({
                userLimitA: this.coyote_limit_a,
                userLimitB: 0,
                limitLocked: this.coyote_limit_locked,
                channelAOnly: this.coyote_channel_a_only,
                receptorMode: this.coyote_receptor_mode,
                freqMinHz: this.coyote_freq_min_hz,
                freqMaxHz: this.coyote_freq_max_hz,
                steadyFloorPct: this.coyote_steady_floor_pct,
                steadyCeilingPct: this.coyote_steady_ceiling_pct,
                microVariationDepth: this.coyote_micro_variation,
                antiHabituationRelief: this.coyote_anti_habituation_relief,
                peakAccentEnabled: this.coyote_peak_accent,
                acrVelocityLeadEnabled: this.coyote_acr_velocity_lead,
                stochasticResonanceEnabled: this.coyote_stochastic_resonance,
                afterglowCycleEnabled: this.coyote_afterglow_cycle,
                afterglowEveryNCycles: this.coyote_afterglow_cycles,
                patternSwitchMode: this.coyote_pattern_switch_mode,
                patternSwitchEveryNCycles: this.coyote_pattern_switch_cycles,
                patternSwitchIntervalSec: this.coyote_pattern_switch_sec,
                patternRotationPool: this.coyote_pattern_rotation_pool,
                powerModMode: this.coyote_power_mod_mode,
                powerModDepthSteps: this.coyote_power_mod_depth,
                powerModRampStartPct: this.coyote_power_mod_ramp_start_pct,
                powerModRampDurationMin: this.coyote_power_mod_ramp_min,
                syncHarmony: this.coyote_sync_harmony,
                fractionationFloorPct: this.coyote_fractionation_floor_pct,
                ...callbacks,
                callbackOwner: this._coyoteCallbackOwner()
            });
            this.coyote_engine = (typeof Vue !== 'undefined' && typeof Vue.markRaw === 'function')
                ? Vue.markRaw(sharedEngine)
                : sharedEngine;

            if (this.coyote_engine && this.coyote_engine.deviceManager) {
                const st = this.coyote_engine.deviceManager.getStatus();
                this.coyote_connected = Boolean(st.connected);
                this.coyote_connecting = (st.connectionState === 'connecting');
                if (st.deviceName) this.coyote_device_name = st.deviceName;
                if (st.connected && st.transportMode) {
                    this.coyote_transport_mode = st.transportMode === 'websocket' ? 'ws' : st.transportMode;
                }
                if (st.batteryLevel !== undefined && st.batteryLevel !== null) {
                    this.coyote_battery_level = st.batteryLevel;
                }
                if (st.gatekeeper) {
                    this.coyote_armed = Boolean(st.gatekeeper.armed);
                    this.coyote_limit_a = Number(st.gatekeeper.userLimitA) || this.coyote_limit_a;
                    this.coyote_limit_locked = Boolean(st.gatekeeper.limitLocked);
                    this.coyote_channel_a_only = Boolean(st.gatekeeper.channelAOnly);
                    this.coyote_target_strength_a = Number(this.coyote_engine.baseTargetStrengthA ?? st.gatekeeper.targetStrengthA) || 0;
                    this.coyote_modulated_target_a = Number(st.gatekeeper.targetStrengthA) || 0;
                    this.coyote_current_strength_a = Number(st.gatekeeper.currentStrengthA) || 0;
                    this.coyote_device_reported_a = Number(st.gatekeeper.deviceReportedStrengthA) || 0;
                    this.coyote_limit_b = Number(st.gatekeeper.userLimitB) || this.coyote_limit_a;
                    this.coyote_target_strength_b = Number(this.coyote_engine.baseTargetStrengthB ?? st.gatekeeper.targetStrengthB) || 0;
                    this.coyote_modulated_target_b = Number(st.gatekeeper.targetStrengthB) || 0;
                    this.coyote_current_strength_b = Number(st.gatekeeper.currentStrengthB) || 0;
                }
                this.coyote_active = Boolean(this.coyote_engine.isRunning() || this.coyote_connected);
                this.coyote_receptor_mode = this.coyote_engine.receptorMode || this.coyote_receptor_mode;
                this.coyote_freq_min_hz = this.coyote_engine.freqMinHz || this.coyote_freq_min_hz;
                this.coyote_freq_max_hz = this.coyote_engine.freqMaxHz || this.coyote_freq_max_hz;
                this.coyote_steady_floor_pct = this.coyote_engine.steadyFloorPct || this.coyote_steady_floor_pct;
                this.coyote_steady_ceiling_pct = this.coyote_engine.steadyCeilingPct || this.coyote_steady_ceiling_pct;
                this.coyote_micro_variation = this.coyote_engine.microVariationDepth ?? this.coyote_micro_variation;
                this.coyote_anti_habituation_relief = Boolean(this.coyote_engine.antiHabituationRelief);
                this.coyote_peak_accent = Boolean(this.coyote_engine.peakAccentEnabled);
                this.coyote_acr_velocity_lead = Boolean(this.coyote_engine.acrVelocityLeadEnabled);
                this.coyote_stochastic_resonance = Boolean(this.coyote_engine.stochasticResonanceEnabled);
                this.coyote_afterglow_cycle = Boolean(this.coyote_engine.afterglowCycleEnabled);
                this.coyote_afterglow_cycles = Number(this.coyote_engine.afterglowEveryNCycles) || 5;
                this.coyote_pattern_switch_mode = this.coyote_engine.patternSwitchMode || 'breath_sequential';
                this.coyote_pattern_switch_cycles = Number(this.coyote_engine.patternSwitchEveryNCycles) || 3;
                this.coyote_pattern_switch_sec = Number(this.coyote_engine.patternSwitchIntervalSec) || 30;
                if (Array.isArray(this.coyote_engine.patternRotationPool)) {
                    this.coyote_pattern_rotation_pool = [...this.coyote_engine.patternRotationPool];
                }
                this.coyote_power_mod_mode = this.coyote_engine.powerModMode || 'ramp_and_surf';
                this.coyote_power_mod_depth = Number(this.coyote_engine.powerModDepthSteps) || 3;
                this.coyote_power_mod_ramp_start_pct = Number(this.coyote_engine.powerModRampStartPct) || 70;
                this.coyote_power_mod_ramp_min = Number(this.coyote_engine.powerModRampDurationMin) || 6;
                this.coyote_breath_phase_deg = Number(this.coyote_engine.breathPhaseOffsetDeg ?? 0);
                this.coyote_iso_sensation_balance = Boolean(this.coyote_engine.isoSensationBalanceEnabled ?? true);
                this.coyote_freq_balance_a = Number(this.coyote_engine.freqBalanceA ?? 200);
                this.coyote_int_balance_a = Number(this.coyote_engine.intBalanceA ?? 0);
                this.coyote_freq_balance_b = Number(this.coyote_engine.freqBalanceB ?? 200);
                this.coyote_int_balance_b = Number(this.coyote_engine.intBalanceB ?? 0);
                this.coyote_channel_b_mode = this.coyote_engine.channelBMode || "complementary_split";
                this.coyote_receptor_mode_b = this.coyote_engine.receptorModeB || "hypogastric_sympathetic_throb";
                this.coyote_freq_min_hz_b = Number(this.coyote_engine.freqMinHzB) || 10;
                this.coyote_freq_max_hz_b = Number(this.coyote_engine.freqMaxHzB) || 24;
                this.coyote_steady_floor_pct_b = Number(this.coyote_engine.steadyFloorPctB) || 78;
                this.coyote_steady_ceiling_pct_b = Number(this.coyote_engine.steadyCeilingPctB) || 96;
                this.coyote_audio_couple_mode = this.coyote_engine.audioCoupleMode || 'off';
                // These were never read back, so every open of the panel showed (and the next change pushed) the
                // panel defaults -- breath sync and bilateral pan back on -- instead of what the engine was doing.
                this.coyote_sync_harmony = Boolean(this.coyote_engine.syncHarmony);
                this.coyote_couple_bilateral = Boolean(this.coyote_engine.coupleBilateralPan);
                this.coyote_cut_on_drop = Boolean(this.coyote_engine.cutOnFractionationDrop);
                if (this.coyote_engine.reliefEveryNCycles) this.coyote_relief_cycles = Number(this.coyote_engine.reliefEveryNCycles);
                this._syncEventAccentsFromEngine();
                this.coyote_audio_couple_depth = Number(this.coyote_engine.audioCoupleDepth ?? 0.16);
                this.coyote_audio_transient_accent = Boolean(this.coyote_engine.audioTransientAccent ?? true);
                this.coyote_fractionation_floor_pct = Number(this.coyote_engine.fractionationFloorPct ?? 75);
                if (this.coyote_cal_result && !this.coyote_engine.calibrationResult) {
                    this.coyote_engine.calibrationResult = this.coyote_cal_result;
                    this.coyote_engine.calibrationCompleted = true;
                }
                if (typeof this.coyote_engine.getCalibrationStatusSnapshot === 'function') {
                    this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
                }
                this._refreshClimaxLatency();
                if (typeof this.coyote_engine.getClimaxStatusSnapshot === 'function') {
                    this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
                }
                this.hardware_backend = this.coyote_engine.hardwareBackend || 'coyote_v3';
                if (this.coyote_engine.focstimManager) {
                    const fst = this.coyote_engine.focstimManager.getStatus();
                    this.focstim_connected = Boolean(fst.connected);
                    this.focstim_connecting = (fst.connectionState === 'connecting');
                    this.focstim_device_name = fst.deviceName || 'FOC-Stim V4 (Not Connected)';
                    this.focstim_transport_mode = fst.transportMode || 'usb';
                    this.focstim_tcp_host = fst.tcpHost || fst.deviceIp || '';
                    this.focstim_tcp_port = fst.tcpPort || 55533;
                    this.focstim_pairing_token = this.coyote_engine.focstimManager.pairingToken || '';
                    this.focstim_topology = fst.topology || 1;
                    this.focstim_stm32_mode = 6;
                    if (typeof this.coyote_engine.getFocStimEspSettings === 'function') {
                        this._syncFocStimEspSettingsToState(this.coyote_engine.getFocStimEspSettings());
                    }
                    this.focstim_synth_source = fst.synthSourceMode || 0;
                    this.focstim_steer_sign = fst.harmonicSteerSign || 1;
                    this.focstim_cal_zero_ma = Number(((fst.calZeroAmps || 0.002) * 1000).toFixed(1));
                    this.focstim_cal_max_ma = Number(((fst.calMaxAmps || 0.100) * 1000).toFixed(1));
                    if (fst.telemetry) this.focstim_telemetry = { ...fst.telemetry };
                }
                this._refreshCoyoteStatusLabel();
            }
            return this.coyote_engine;
        },
        _refreshCoyoteStatusLabel() {
            if (this.hardware_backend === 'focstim_v4') {
                if (this.focstim_telemetry && this.focstim_telemetry.latch) {
                    this.coyote_status_message = '⚠️ WATCHDOG LATCHED DISARM — Click Clear Latch to Re-Arm';
                    return;
                }
                if (this.focstim_telemetry && this.focstim_telemetry.sa_pend) {
                    this.coyote_status_message = `🔘 STANDALONE PENDING — Press Rotary Button on FOC-Stim (${this.focstim_standalone_countdown || 10}s)`;
                    return;
                }
                if (this.focstim_connecting) {
                    this.coyote_status_message = `Connecting FOC-Stim V4 (${String(this.focstim_transport_mode || 'USB').toUpperCase()})...`;
                    return;
                }
                if (!this.focstim_connected) {
                    this.coyote_status_message = 'FOC-Stim V4 Disconnected (Safe 0 mA)';
                    return;
                }
                if (!this.coyote_armed && !(this.focstim_telemetry && this.focstim_telemetry.armed)) {
                    this.coyote_status_message = `FOC-Stim V4 Connected • DISARMED (0.0 mA / Ceil ${Math.min(FOCSTIM_HARD_CEILING_MAX, this.coyote_limit_a)})`;
                    return;
                }
                const mA = Number(this.focstim_telemetry?.master_mA || 0).toFixed(1);
                const ceilMa = Number(this.focstim_telemetry?.ceil_mA || 75).toFixed(1);
                const hz = Number(this.focstim_telemetry?.tick_hz || 100).toFixed(1);
                const topoBadge = this.activeFocStimTopologyObj ? this.activeFocStimTopologyObj.badge : '2P';
                const qTxt = (this.focstim_telemetry && this.focstim_telemetry.engine === 2 && this.focstim_telemetry.q_uc !== undefined)
                    ? ` • ${Number(this.focstim_telemetry.q_uc).toFixed(2)} µC` : '';
                this.coyote_status_message = `ARMED FOC-Stim V4 [${topoBadge}] • peak ${mA} mA (cap ${ceilMa})${qTxt} (${hz} Hz)`;
                return;
            }
            if (this.coyote_last_trip_reason && !this.coyote_armed && (String(this.coyote_last_trip_reason).toLowerCase().includes('tripwire') || String(this.coyote_last_trip_reason).includes('0xB1'))) {
                this.coyote_status_message = `TRIPWIRE CUT (${this.coyote_last_trip_reason})`;
                return;
            }
            if (this.coyote_connecting) {
                this.coyote_status_message = `Connecting (${String(this.coyote_transport_mode || 'BLE').toUpperCase()})...`;
                return;
            }
            if (!this.coyote_connected) {
                this.coyote_status_message = 'Disconnected (Safe 0)';
                return;
            }
            if (!this.coyote_armed) {
                this.coyote_status_message = `Connected • DISARMED (0 / ${this.coyote_limit_a})`;
                return;
            }
            if (this.standalone_simulating_drop && this.coyote_cut_on_drop) {
                const floorPct = Number(this.coyote_fractionation_floor_pct ?? 75);
                this.coyote_status_message = floorPct > 0
                    ? `Fractionation Drop (Floor ${floorPct}% • ${this.coyote_current_strength_a}/${this.coyote_limit_a})`
                    : 'Fractionation Drop (Muted 0)';
                return;
            }
            if (!this.coyote_channel_a_only) {
                this.coyote_status_message = `ARMED Ch.A: ${this.coyote_current_strength_a}/${this.coyote_limit_a} (${this.coyote_live_freq_hz}Hz) • Ch.B: ${this.coyote_current_strength_b}/${this.coyote_limit_b} (${this.coyote_live_freq_hz_b}Hz)`;
            } else {
                this.coyote_status_message = `ARMED Ch.A: ${this.coyote_current_strength_a} / ${this.coyote_limit_a} (${this.coyote_live_freq_hz} Hz)`;
            }
        },
        async coyote_on_transport_mode_change() {
            this._initCoyoteEngine();
            const nextMode = this.coyote_transport_mode || 'ble';
            const dm = this.coyote_engine && this.coyote_engine.deviceManager;
            if (dm) {
                const currentDmMode = dm.transportMode === 'websocket' ? 'ws' : dm.transportMode;
                if (this.coyote_connected && currentDmMode !== nextMode) {
                    await this.coyote_disconnect();
                    this.coyote_transport_mode = nextMode;
                }
                dm.transportMode = nextMode === 'ws' ? 'websocket' : nextMode;
            }
            this._refreshCoyoteStatusLabel();
        },
        async coyote_connect(preferredMode) {
            if (this.coyote_connecting) return { ok: false, error: 'Connection already in progress' };
            this._initCoyoteEngine();
            const targetMode = (preferredMode && typeof preferredMode === 'string')
                ? preferredMode
                : (this.coyote_transport_mode || 'ble');
            this.coyote_transport_mode = targetMode;
            const dm = this.coyote_engine.deviceManager;
            if (dm) {
                const currentDmMode = dm.transportMode === 'websocket' ? 'ws' : dm.transportMode;
                if (this.coyote_connected && currentDmMode !== targetMode) {
                    await dm.disconnect('transport_switch');
                    this.coyote_connected = false;
                }
                dm.transportMode = targetMode === 'ws' ? 'websocket' : targetMode;
            }
            this.coyote_update_settings();
            this.coyote_transport_mode = targetMode;
            this.coyote_connecting = true;
            this._refreshCoyoteStatusLabel();
            let res = { ok: false };
            try {
                if (targetMode === 'ble') {
                    res = await dm.connectWebBluetooth();
                    if (!res.ok) {
                        this.coyote_connected = false;
                        this.coyote_status_message = `BLE Notice: ${res.error || 'Device not found or cancelled'}`;
                    }
                } else if (targetMode === 'ws') {
                    res = await dm.connectWebSocketBridge(this.coyote_ws_url);
                    if (!res.ok) {
                        this.coyote_connected = false;
                        this.coyote_status_message = `WS Error: ${res.error || 'Failed to connect'}`;
                    }
                } else {
                    res = dm.connectVirtualSandbox();
                }
                if (res.ok) {
                    this.coyote_connected = true;
                    this.coyote_active = true;
                    this.coyote_engine.start();
                    this._refreshCoyoteStatusLabel();
                }
            } finally {
                this.coyote_connecting = false;
                if (res.ok) {
                    this._refreshCoyoteStatusLabel();
                }
            }
            return res;
        },
        async coyote_disconnect() {
            const keepMode = this.coyote_transport_mode || 'ble';
            this.coyote_connecting = false;
            if (this.coyote_engine) {
                this.coyote_engine.stop();
                if (this.coyote_engine.deviceManager) {
                    await this.coyote_engine.deviceManager.disconnect('user_disconnect');
                    this.coyote_engine.deviceManager.transportMode = keepMode === 'ws' ? 'websocket' : keepMode;
                }
            }
            this.coyote_transport_mode = keepMode;
            this.coyote_connected = false;
            this.coyote_armed = false;
            this.coyote_active = false;
            this.coyote_target_strength_a = 0;
            this.coyote_modulated_target_a = 0;
            this.coyote_current_strength_a = 0;
            this.coyote_target_strength_b = 0;
            this.coyote_modulated_target_b = 0;
            this.coyote_current_strength_b = 0;
            this.coyote_live_wave_pct = 0;
            this.coyote_live_slices_pct = [0, 0, 0, 0];
            this.coyote_live_wave_pct_b = 0;
            this.coyote_live_slices_pct_b = [0, 0, 0, 0];
            this.coyote_battery_level = null;
            this.coyote_device_name = 'Not Connected';
            this._refreshCoyoteStatusLabel();
        },
        async coyote_start() {
            this._initCoyoteEngine();
            this.coyote_update_settings();
            if (this.hardware_backend === 'focstim_v4') {
                if (!this.focstim_connected) {
                    await this.focstim_connect(this.focstim_transport_mode || 'usb');
                }
                if (!this.coyote_connected && this.coyote_engine.deviceManager) {
                    this.coyote_engine.deviceManager.connectVirtualSandbox();
                    this.coyote_connected = true;
                }
                this.coyote_active = true;
                this.coyote_engine.start();
                if (this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
                this._refreshCoyoteStatusLabel();
                return;
            }
            const targetMode = this.coyote_transport_mode || 'ble';
            this.coyote_transport_mode = targetMode;
            if (!this.coyote_connected) {
                if (targetMode === 'ble' || targetMode === 'ws') {
                    await this.coyote_connect(targetMode);
                } else {
                    this.coyote_engine.deviceManager.connectVirtualSandbox();
                    this.coyote_connected = true;
                }
            }
            this.coyote_active = true;
            this.coyote_engine.start();
            this._refreshCoyoteStatusLabel();
        },
        coyote_stop() {
            this.coyote_emergency_stop('user_stopped_engine');
            this.coyote_active = false;
            if (this.coyote_engine) {
                this.coyote_engine.stop();
            }
            this._refreshCoyoteStatusLabel();
        },
        async coyote_toggle_arm() {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk) return;
            if (this.coyote_armed) {
                if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
                if (typeof this.lab_stop_all_tests === 'function') this.lab_stop_all_tests();
                const preservedTargetA = this.coyote_engine.baseTargetStrengthA || this.coyote_target_strength_a || 0;
                const preservedTargetB = this.coyote_engine.baseTargetStrengthB || this.coyote_target_strength_b || 0;
                if (this.coyote_engine.deviceManager && typeof this.coyote_engine.deviceManager.disarmClean === 'function') {
                    await this.coyote_engine.deviceManager.disarmClean('user_disarmed');
                } else {
                    gk.setArmed(false, Date.now());
                }
                if (this.coyote_engine.focstimManager && this.coyote_engine.focstimManager.isConnected()) {
                    await this.coyote_engine.focstimManager.disarmClean('user_disarmed');
                }
                if (this.coyote_engine && typeof this.coyote_engine.finishTelemetrySessionNow === 'function') {
                    await this.coyote_engine.finishTelemetrySessionNow('user_disarmed');
                }
                this.coyote_armed = false;
                this.coyote_current_strength_a = 0;
                this.coyote_current_strength_b = 0;
                this.coyote_engine.baseTargetStrengthA = preservedTargetA;
                this.coyote_engine.baseTargetStrengthB = preservedTargetB;
                this.coyote_target_strength_a = preservedTargetA;
                this.coyote_target_strength_b = preservedTargetB;
            } else {
                if (this.hardware_backend === 'focstim_v4') {
                    if (!this.focstim_connected) {
                        const connRes = await this.focstim_connect(this.focstim_transport_mode);
                        if (!connRes || !connRes.ok) {
                            this._refreshCoyoteStatusLabel();
                            return;
                        }
                    }
                    if (this.focstim_telemetry && this.focstim_telemetry.latch && this.coyote_engine.focstimManager) {
                        await this.coyote_engine.focstimManager.clearWatchdogLatch();
                    }
                    if (!this.coyote_connected && this.coyote_engine.deviceManager) {
                        this.coyote_engine.deviceManager.connectVirtualSandbox();
                        this.coyote_connected = true;
                    }
                } else if (!this.coyote_connected) {
                    if (this.coyote_transport_mode === 'ble' || this.coyote_transport_mode === 'ws') {
                        const connRes = await this.coyote_connect(this.coyote_transport_mode);
                        if (!connRes || !connRes.ok) {
                            this._refreshCoyoteStatusLabel();
                            return;
                        }
                    } else {
                        this.coyote_engine.deviceManager.connectVirtualSandbox();
                        this.coyote_connected = true;
                    }
                }
                if (!this.coyote_active || !this.coyote_engine.isRunning()) {
                    this.coyote_active = true;
                    this.coyote_engine.start();
                }
                this.coyote_last_trip_reason = null;
                const nowMs = Date.now();
                if (this.coyote_target_strength_a > 0 && this.coyote_engine.baseTargetStrengthA !== this.coyote_target_strength_a) {
                    this.coyote_engine.setBaseTargetStrengthA(this.coyote_target_strength_a, nowMs);
                }
                if (!this.coyote_channel_a_only && this.coyote_target_strength_b > 0 && this.coyote_engine.baseTargetStrengthB !== this.coyote_target_strength_b) {
                    this.coyote_engine.setBaseTargetStrengthB(this.coyote_target_strength_b, nowMs);
                }
                gk.setArmed(true, nowMs);
                this.coyote_armed = true;
                this.coyote_engine.resetSessionPowerRamp(nowMs);
                this.coyote_engine.updateTargetPowerModulation(nowMs);
                this.coyote_target_strength_a = this.coyote_engine.baseTargetStrengthA;
                this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB;
                await this.coyote_engine.deviceManager.syncHardwareLimits();
                if (this.hardware_backend === 'focstim_v4' && this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            }
            this._refreshCoyoteStatusLabel();
        },
        async coyote_emergency_stop(reason = 'manual_estop_button') {
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            if (typeof this.lab_stop_all_tests === 'function') this.lab_stop_all_tests();
            if (this.coyote_engine && this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.emergencyStop(reason);
            }
            if (this.coyote_engine && this.coyote_engine.deviceManager) {
                await this.coyote_engine.deviceManager.emergencyStop(reason);
            } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.coyoteEmergencyStop === 'function') {
                window.electronAPI.coyoteEmergencyStop(reason).catch(() => {});
            }
            if (this.coyote_engine && typeof this.coyote_engine.finishTelemetrySessionNow === 'function') {
                await this.coyote_engine.finishTelemetrySessionNow(reason).catch(() => {});
            }
            if (this.coyote_engine) {
                this.coyote_engine.baseTargetStrengthA = 0;
                this.coyote_engine.modulatedTargetStrengthA = 0;
                this.coyote_engine.baseTargetStrengthB = 0;
                this.coyote_engine.modulatedTargetStrengthB = 0;
            }
            this.coyote_armed = false;
            this.coyote_target_strength_a = 0;
            this.coyote_modulated_target_a = 0;
            this.coyote_current_strength_a = 0;
            this.coyote_target_strength_b = 0;
            this.coyote_modulated_target_b = 0;
            this.coyote_current_strength_b = 0;
            this.coyote_live_wave_pct = 0;
            this.coyote_live_slices_pct = [0, 0, 0, 0];
            this.coyote_last_trip_reason = reason;
            this._refreshCoyoteStatusLabel();
        },
        async select_hardware_backend(backendId) {
            this._initCoyoteEngine();
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            const clean = backendId === 'focstim_v4' ? 'focstim_v4' : 'coyote_v3';
            this.hardware_backend = await this.coyote_engine.setHardwareBackend(clean, Date.now());
            this.coyote_armed = false;
            const validTabs = ['perform', 'synth', 'mod', 'hardware', 'lab', 'neural'];
            if (!validTabs.includes(this.active_studio_tab)) {
                this.active_studio_tab = 'perform';
            }
            if (clean === 'coyote_v3') {
                // Clamp frequencies accurately to 1..100 Hz for Coyote 3.0
                this.coyote_freq_min_hz = Math.max(1, Math.min(100, Number(this.coyote_freq_min_hz) || 20));
                this.coyote_freq_max_hz = Math.max(this.coyote_freq_min_hz, Math.min(100, Number(this.coyote_freq_max_hz) || 60));
                this.coyote_freq_min_hz_b = Math.max(1, Math.min(100, Number(this.coyote_freq_min_hz_b) || 10));
                this.coyote_freq_max_hz_b = Math.max(this.coyote_freq_min_hz_b, Math.min(100, Number(this.coyote_freq_max_hz_b) || 24));
                if (!this.activeFeelLabMatchups.some(m => m.id === this.lab_fl_matchup_id)) {
                    this.lab_fl_matchup_id = this.activeFeelLabMatchups[0].id;
                }
                if (this.active_studio_tab === 'neural') {
                    this.coyote_neural_sync_snapshot();
                    this.$nextTick(() => this.coyote_neural_draw_map());
                }
            } else {
                if (this.coyote_power_mod_depth <= 4) {
                    this.coyote_power_mod_depth = 15;
                    if (this.coyote_engine) this.coyote_engine.powerModDepthSteps = 15;
                }
                if (this.coyote_limit_a > FOCSTIM_HARD_CEILING_MAX) {
                    const gk = this.coyote_engine.gatekeeper;
                    if (gk) {
                        const wasLocked = gk.limitLocked;
                        gk.setLimitLocked(false);
                        gk.setUserLimit('A', FOCSTIM_HARD_CEILING_MAX);
                        gk.setLimitLocked(wasLocked);
                        this.coyote_limit_a = gk.userLimitA;
                    }
                }
                if (!this.activeFeelLabMatchups.some(m => m.id === this.lab_fl_matchup_id)) {
                    this.lab_fl_matchup_id = this.activeFeelLabMatchups[0].id;
                }
            }
            this._persistCoyoteActiveState();
            this._refreshCoyoteStatusLabel();
        },
        async focstim_connect(preferredTransport = null) {
            if (this.focstim_connecting) return { ok: false, error: 'Connection in progress' };
            this._initCoyoteEngine();
            const fm = this.coyote_engine.focstimManager;
            if (!fm) return { ok: false, error: 'FOC-Stim manager not initialized' };
            const mode = preferredTransport || this.focstim_transport_mode || 'usb';
            this.focstim_transport_mode = mode;
            this.focstim_connecting = true;
            this.focstim_last_error = null;
            this._refreshCoyoteStatusLabel();
            let res = { ok: false };
            try {
                if (mode === 'usb') {
                    res = await fm.connectUsbSerial();
                } else if (mode === 'tcp') {
                    res = await fm.connectWifiTcp({
                        host: this.focstim_tcp_host,
                        port: this.focstim_tcp_port,
                        token: this.focstim_pairing_token
                    });
                } else {
                    res = fm.connectVirtualSandbox();
                }
                if (res && res.ok) {
                    this.focstim_connected = true;
                    this.focstim_device_name = fm.deviceName;
                    this.focstim_pairing_token = fm.pairingToken || this.focstim_pairing_token;
                    if (!this.coyote_connected && this.coyote_engine.deviceManager) {
                        this.coyote_engine.deviceManager.connectVirtualSandbox();
                        this.coyote_connected = true;
                    }
                    if (!this.coyote_engine.isRunning()) {
                        this.coyote_active = true;
                        this.coyote_engine.start();
                    }
                } else if (res && res.error) {
                    this.focstim_last_error = res.error;
                }
            } finally {
                this.focstim_connecting = false;
                this._refreshCoyoteStatusLabel();
            }
            return res;
        },
        async focstim_disconnect() {
            this._initCoyoteEngine();
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            if (typeof this.lab_stop_all_tests === 'function') this.lab_stop_all_tests();
            if (this.coyote_engine && this.coyote_engine.gatekeeper && this.coyote_engine.gatekeeper.armed) {
                this.coyote_engine.gatekeeper.setArmed(false, Date.now());
            }
            const fm = this.coyote_engine.focstimManager;
            if (fm) {
                await fm.disconnect('user_disconnect');
            }
            if (this.coyote_engine && typeof this.coyote_engine.finishTelemetrySessionNow === 'function') {
                await this.coyote_engine.finishTelemetrySessionNow('user_disconnect').catch(() => {});
            }
            this.focstim_connected = false;
            this.focstim_connecting = false;
            if (this.hardware_backend === 'focstim_v4') {
                this.coyote_armed = false;
            }
            this._refreshCoyoteStatusLabel();
        },
        focstim_select_topology(topoId) {
            this._initCoyoteEngine();
            const clean = Math.max(1, Math.min(4, Number(topoId) || 1));
            this.focstim_topology = clean;
            if (this.coyote_engine.focstimManager) {
                this.coyote_engine.focstimManager.topology = clean;
                this.coyote_engine.focstimManager.hardCeiling = Math.min(FOCSTIM_HARD_CEILING_MAX, this.coyote_limit_a);
            }
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this._refreshCoyoteStatusLabel();
        },
        focstim_select_stm32_mode(stmMode) {
            void stmMode;
            this._initCoyoteEngine();
            const clean = 6; // Summed only (interleaved mode 5 removed from firmware)
            this.focstim_stm32_mode = clean;
            if (this.coyote_engine.focstimManager) {
                this.coyote_engine.focstimManager.stm32OutputMode = clean;
            }
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
        },
        _focstimEspSettingsFromState() {
            return {
                pan2d_mode: this.focstim_pan2d_mode || 'off',
                pan_manual_x: Number(this.focstim_pan_manual_x) || 0,
                pan_manual_y: Number(this.focstim_pan_manual_y) || 0,
                pan_radius: Number(this.focstim_pan_radius ?? 0.85),
                pan_orbit_hz: Number(this.focstim_pan_orbit_hz) || 0.20,
                pan_shape: this.focstim_pan_shape || 'sine',
                pan_hold: Number(this.focstim_pan_hold ?? 0.35),
                pan_phase_deg: Number(this.focstim_pan_phase_deg) || 0,
                pan_slew: Number(this.focstim_pan_slew) || 6.0,
                pan_dwell_a: Number(this.focstim_pan_dwell_a) || 1.0,
                pan_dwell_b: Number(this.focstim_pan_dwell_b) || 1.0,
                pan_dwell_c: Number(this.focstim_pan_dwell_c) || 1.0,
                pan_dwell_d: Number(this.focstim_pan_dwell_d) || 1.0,
                relief_n: Number(this.focstim_relief_n ?? 3),
                afterglow_m: Number(this.focstim_afterglow_m ?? 6),
                anti_hab: Boolean(this.focstim_anti_hab),
                landing_pct: Number(this.focstim_landing_pct ?? 88),
                texture: Number(this.focstim_texture) || 0,
                character: Number(this.focstim_character) || 0,
                pulse_floor: Number(this.focstim_pulse_floor) || 0,
                engine: Number(this.focstim_engine) === 1 ? 1 : 2,
                tau_us: Number(this.focstim_tau_us) || 355,
                tau_pad: Array.isArray(this.focstim_tau_pad) ? this.focstim_tau_pad.slice(0, 3).map(v => Number(v) || 0) : [0, 0, 0],
                q_det: Number(this.focstim_q_det) || 0,
                q_comf: Number(this.focstim_q_comf) || 0,
                q_max: Number(this.focstim_q_max) || 0,
                elec_cm2: Number(this.focstim_elec_cm2) || 10,
                pad_area_a: Number(this.focstim_pad_area_a) || 10,
                pad_area_b: Number(this.focstim_pad_area_b) || 18,
                pad_area_c: Number(this.focstim_pad_area_c) || 22,
                pad_area_d: Number(this.focstim_pad_area_d) || 18,
                q_det_pad: Array.isArray(this.focstim_q_det_pad) ? this.focstim_q_det_pad.map(v => Number(v) || 0) : [0, 0, 0],
                q_max_pad: Array.isArray(this.focstim_q_max_pad) ? this.focstim_q_max_pad.map(v => Number(v) || 0) : [0, 0, 0],
                center_balance: Number(this.focstim_center_balance ?? 0.14),
                scrotum_b_cap: Number(this.focstim_scrotum_b_cap ?? FOCSTIM_DEFAULT_SCROTUM_B_CAP),
                tip_lock_en: Boolean(this.focstim_tip_lock_en),
                carrier_ellip: Number(this.focstim_carrier_ellip ?? -1),
                carrier_hand: Number(this.focstim_carrier_hand ?? -1),
                peel_guard_en: Boolean(this.focstim_peel_guard_en),
                spatial_mode: this.focstim_spatial_mode || 'split_zone_ping_pong',
                climax_profile: this.coyote_climax_profile || 'phasic_expulsion',
                elec_cm: Number(this.focstim_elec_cm) || 10,
                move_cms: Number(this.focstim_move_cms) || 3,
                shannon_k: Number(this.focstim_shannon_k) || FOCSTIM_DEFAULT_SHANNON_K,
                adapt_comp: Boolean(this.focstim_adapt_comp),
                climax_reserve_pct: Math.max(0, Math.min(30, Number(this.focstim_climax_reserve_pct ?? 15))),
                dose_guard_en: Boolean(this.focstim_dose_guard_en),
                rest_s: Number(this.focstim_rest_s) || 0,
                rest_every_s: Number(this.focstim_rest_every_s) || 150,
                iso_lead_ms: Number(this.focstim_iso_lead_ms) || 0,
                m8v: Number(this.focstim_m8v) || 0,
                q_comf_p: Number(this.focstim_q_comf_p) || 75,
                q_max_p: Number(this.focstim_q_max_p) || 150
            };
        },
        _syncFocStimEspSettingsToState(es) {
            if (!es || typeof es !== 'object') return;
            this.focstim_pan2d_mode = es.pan2d_mode || 'off';
            this.focstim_pan_manual_x = Number(es.pan_manual_x) || 0;
            this.focstim_pan_manual_y = Number(es.pan_manual_y) || 0;
            this.focstim_pan_radius = Number(es.pan_radius ?? 0.85);
            this.focstim_pan_orbit_hz = Number(es.pan_orbit_hz) || 0.20;
            this.focstim_pan_shape = es.pan_shape || 'sine';
            this.focstim_pan_hold = Number(es.pan_hold ?? 0.35);
            this.focstim_pan_phase_deg = Number(es.pan_phase_deg) || 0;
            this.focstim_pan_slew = Number(es.pan_slew) || 6.0;
            this.focstim_pan_dwell_a = Number(es.pan_dwell_a) || 1.0;
            this.focstim_pan_dwell_b = Number(es.pan_dwell_b) || 1.0;
            this.focstim_pan_dwell_c = Number(es.pan_dwell_c) || 1.0;
            this.focstim_pan_dwell_d = Number(es.pan_dwell_d) || 1.0;
            this.focstim_relief_n = Number(es.relief_n ?? 3);
            this.focstim_afterglow_m = Number(es.afterglow_m ?? 6);
            this.focstim_anti_hab = es.anti_hab !== undefined ? Boolean(es.anti_hab) : true;
            this.focstim_landing_pct = Number(es.landing_pct ?? 88);
            this.focstim_texture = Number(es.texture) || 0;
            this.focstim_character = Number(es.character) || 0;
            this.focstim_pulse_floor = Number(es.pulse_floor) || 0;
            this.focstim_engine = Number(es.engine) === 1 ? 1 : 2;
            this.focstim_tau_us = Number(es.tau_us) || 355;
            if (Array.isArray(es.tau_pad) && es.tau_pad.length >= 3) {
                this.focstim_tau_pad = es.tau_pad.slice(0, 3).map(v => Number(v) || 0);
            }
            this.focstim_q_det = Number(es.q_det) || 0;
            this.focstim_q_comf = Number(es.q_comf) || 0;
            this.focstim_q_max = Number(es.q_max) || 0;
            this.focstim_elec_cm2 = Number(es.elec_cm2) || 10;
            this.focstim_pad_area_a = Number(es.pad_area_a) || 10;
            this.focstim_pad_area_b = Number(es.pad_area_b) || 18;
            this.focstim_pad_area_c = Number(es.pad_area_c) || 22;
            this.focstim_pad_area_d = Number(es.pad_area_d) || 18;
            if (Array.isArray(es.q_det_pad) && es.q_det_pad.length >= 3) {
                this.focstim_q_det_pad = es.q_det_pad.slice(0, 3).map(v => Number(v) || 0);
            }
            if (Array.isArray(es.q_max_pad) && es.q_max_pad.length >= 3) {
                this.focstim_q_max_pad = es.q_max_pad.slice(0, 3).map(v => Number(v) || 0);
            }
            this.focstim_center_balance = Number(es.center_balance ?? FOCSTIM_DEFAULT_CENTER_BALANCE);
            this.focstim_scrotum_b_cap = Number(es.scrotum_b_cap ?? FOCSTIM_DEFAULT_SCROTUM_B_CAP);
            this.focstim_tip_lock_en = Boolean(es.tip_lock_en);
            this.focstim_carrier_ellip = Number(es.carrier_ellip ?? -1);
            this.focstim_carrier_hand = Number(es.carrier_hand ?? -1);
            this.focstim_peel_guard_en = es.peel_guard_en !== undefined ? Boolean(es.peel_guard_en) : false;
            if (es.spatial_mode) this.focstim_spatial_mode = es.spatial_mode;
            if (es.climax_profile) this.coyote_climax_profile = es.climax_profile;
            this.focstim_elec_cm = Number(es.elec_cm) || 10;
            this.focstim_move_cms = Number(es.move_cms) || 3;
            this.focstim_shannon_k = Number(es.shannon_k) || FOCSTIM_DEFAULT_SHANNON_K;
            this.focstim_adapt_comp = es.adapt_comp !== undefined ? Boolean(es.adapt_comp) : true;
            this.focstim_climax_reserve_pct = Number(es.climax_reserve_pct ?? 15);
            this.focstim_dose_guard_en = es.dose_guard_en !== undefined ? Boolean(es.dose_guard_en) : true;
            this.focstim_rest_s = Number(es.rest_s ?? 30);
            this.focstim_rest_every_s = Number(es.rest_every_s) || 150;
            this.focstim_iso_lead_ms = Number(es.iso_lead_ms ?? 35);
            this.focstim_m8v = Number(es.m8v) || 0;
            this.focstim_q_comf_p = Number(es.q_comf_p) || 75;
            this.focstim_q_max_p = Number(es.q_max_p) || 150;
        },
        focstim_reset_glans_dose() {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.resetGlansDoseTracker === 'function') {
                this.coyote_engine.resetGlansDoseTracker(Date.now());
                this.focstim_dose = this.coyote_engine.getGlansDoseSnapshot(Date.now());
            }
        },
        focstim_cal_tau_estimate_us() {
            // equal-sensation match of a 500 Hz and a 1000 Hz train: I500 (1 + 2*500 tau... ) -> spec 2.1 / 6.1
            const i5 = Number(this.focstim_cal_ma_500) || 0, i10 = Number(this.focstim_cal_ma_1000) || 0;
            const den = 2000 * i5 - 1000 * i10;
            if (!(i5 > 0 && i10 > 0) || den <= 0) return null;
            const tau = (i10 - i5) / den * 1e6;
            return (tau >= 50 && tau <= 600) ? Math.round(tau) : null;
        },
        focstim_cal_q_uc(ma, hz = 700) {
            const tau = (Number(this.focstim_tau_us) || 355) * 1e-6;
            return (Number(ma) || 0) * 1e-3 / (2 * Math.PI * (hz + 0.5 / tau)) * 1e6;
        },
        _focstimCalStopTimer() {
            if (this._focstimCalTimer) { clearInterval(this._focstimCalTimer); this._focstimCalTimer = null; }
        },
        focstim_cal_play(hz) {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.setFocStimTestTone !== 'function') return;
            this._focstimCalStopTimer();
            const maFor = (h) => (h === 500 ? this.focstim_cal_ma_500 : (h === 1000 ? this.focstim_cal_ma_1000 : this.focstim_cal_ma_700));
            const dispatchNow = () => {
                if (this.coyote_engine && this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            };
            if (hz === 'alt') {
                let hi = false;
                const tick = () => {
                    hi = !hi;
                    const h = hi ? 1000 : 500;
                    this.coyote_engine.setFocStimTestTone(h, maFor(h));
                    this.focstim_cal_playing = `${h} Hz (alternating)`;
                    dispatchNow();
                };
                tick();
                this._focstimCalTimer = setInterval(tick, 1500);
            } else {
                const tick = () => {
                    this.coyote_engine.setFocStimTestTone(hz, maFor(hz));
                    dispatchNow();
                };
                tick();
                this.focstim_cal_playing = `${hz} Hz`;
                this._focstimCalTimer = setInterval(tick, 500);   // also follows slider changes
            }
            this.focstim_cal_msg = (this.coyote_armed || (this.focstim_telemetry && this.focstim_telemetry.armed)) ? '' : 'Arm the output first — the test tone only plays while armed.';
        },
        focstim_cal_stop() {
            this._focstimCalStopTimer();
            if (this.coyote_engine && typeof this.coyote_engine.setFocStimTestTone === 'function') {
                this.coyote_engine.setFocStimTestTone(0, 0);
                if (this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            }
            this.focstim_cal_playing = '';
        },
        focstim_cal_save_tau() {
            const t = this.focstim_cal_tau_estimate_us();
            if (t === null) { this.focstim_cal_msg = 'Cannot solve tau from these two currents (needs 1000 Hz > 500 Hz and a result in 200-600 us).'; return; }
            this.focstim_tau_us = t;
            this.focstim_cal_msg = `Chronaxie saved: ${t} us.`;
            this.focstim_update_esp_settings();
        },
        focstim_cal_set_anchor(which) {
            const q = Number(this.focstim_cal_q_uc(this.focstim_cal_ma_700).toFixed(3));
            if (which === 'det') this.focstim_cal_det_uc = q;
            else if (which === 'comf') this.focstim_cal_comf_uc = q;
            else this.focstim_cal_max_uc = q;
        },
        focstim_cal_save_anchors() {
            const d = this.focstim_cal_det_uc, c = this.focstim_cal_comf_uc, m = this.focstim_cal_max_uc;
            if (!(d > 0 && c > d && m > c)) { this.focstim_cal_msg = 'Anchors must satisfy detectable < comfortable < maximum.'; return; }
            const maxMa = m * 1e-6 * 2 * Math.PI * (1000 + 0.5 / ((Number(this.focstim_tau_us) || 355) * 1e-6)) * 1000;
            this.focstim_q_det = d; this.focstim_q_comf = c; this.focstim_q_max = m;
            this.focstim_q_comf_p = 75; this.focstim_q_max_p = 150;
            this.focstim_cal_msg = `Anchors saved (0 = just perceptible ${d} uC, 75 = comfortable ${c} uC, 150 = calibrated max ${m} uC, 200 = absolute max with +50 headroom).` +
                (maxMa > (Number(this.focstim_cal_max_ma) || 100) ? ` Note: Max Cal (${this.focstim_cal_max_ma} mA) is below the ${maxMa.toFixed(0)} mA your maximum needs at 1 kHz, so the top of the range is limited by Max Cal.` : '');
            this.focstim_update_esp_settings();
        },
        focstim_cal_clear_anchors() {
            this.focstim_q_det = 0; this.focstim_q_comf = 0; this.focstim_q_max = 0;
            this.focstim_q_comf_p = 75; this.focstim_q_max_p = 150;
            this.focstim_cal_msg = 'Anchors cleared: level maps linearly onto the Zero/Max Cal currents (at 700 Hz).';
            this.focstim_update_esp_settings();
        },
        focstim_trigger_contraction() {
            this._initCoyoteEngine();
            if (!this.coyote_engine) return;
            if (typeof this.coyote_engine.triggerClimaxNow === 'function') {
                this.coyote_engine.triggerClimaxNow();
            } else if (typeof this.coyote_engine.triggerFocStimContractionSeries === 'function') {
                this.coyote_engine.triggerFocStimContractionSeries();
            }
            this._refreshClimaxLatency();
            if (typeof this.coyote_engine.getClimaxStatusSnapshot === 'function') {
                this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
            }
        },
        _syncEventAccentsFromEngine() {
            const eng = this.coyote_engine;
            if (!eng || typeof eng.getEventAccentSettings !== 'function') return;
            const s = eng.getEventAccentSettings();
            this.coyote_ev_stutter = s.stutter;
            this.coyote_ev_beat = s.beat;
            this.coyote_ev_flash = s.flash;
            this.coyote_ev_stutter_pct = s.stutterPct;
            this.coyote_ev_beat_pct = s.beatPct;
            this.coyote_ev_flash_pct = s.flashPct;
            this.coyote_lock_stim_settings = s.lockStimSettings;
            if (typeof eng.getActiveLevelModulators === 'function') this.coyote_active_modulators = eng.getActiveLevelModulators();
        },
        coyote_update_event_accents() {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.configureEventAccents !== 'function') return;
            this.coyote_engine.configureEventAccents({
                stutter: this.coyote_ev_stutter,
                beat: this.coyote_ev_beat,
                flash: this.coyote_ev_flash,
                stutterPct: this.coyote_ev_stutter_pct,
                beatPct: this.coyote_ev_beat_pct,
                flashPct: this.coyote_ev_flash_pct,
                lockStimSettings: this.coyote_lock_stim_settings
            });
            this._syncEventAccentsFromEngine();
        },
        coyote_edge_hold() {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.triggerEdgeHold !== 'function') return;
            this.coyote_engine.triggerEdgeHold();
            this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
        },
        coyote_edge_resume() {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.resumeFromEdgeHold !== 'function') return;
            this.coyote_engine.resumeFromEdgeHold();
            this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
        },
        coyote_update_edge_config() {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.configureEdgeHold !== 'function') return;
            this.coyote_engine.configureEdgeHold({
                holdSec: this.coyote_edge_hold_sec,
                levelPct: this.coyote_edge_level_pct,
                rebuildSec: this.coyote_edge_rebuild_sec
            });
        },
        _refreshClimaxLatency() {
            if (this.coyote_engine && typeof this.coyote_engine.getClimaxLatencyStats === 'function') {
                const st = this.coyote_engine.getClimaxLatencyStats();
                this.coyote_climax_latency_count = st.count;
                this.coyote_climax_latency_median_sec = st.medianSec;
            }
        },
        coyote_apply_learned_climax_timing() {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.applyLearnedClimaxTiming === 'function') {
                this.coyote_engine.applyLearnedClimaxTiming();
                this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
            }
        },
        coyote_clear_climax_latency() {
            if (this.coyote_engine && typeof this.coyote_engine.clearClimaxLatencyLog === 'function') {
                this.coyote_engine.clearClimaxLatencyLog();
                this._refreshClimaxLatency();
            }
        },
        focstim_update_esp_settings() {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.setFocStimEspSettings === 'function') {
                const nextSettings = this._focstimEspSettingsFromState();
                this._syncFocStimEspSettingsToState(
                    this.coyote_engine.setFocStimEspSettings(nextSettings)
                );
                // Keep engine afterglow / relief flags aligned with the unified FOC-Stim cycle counts
                this.coyote_afterglow_cycle = (Number(this.focstim_afterglow_m) || 0) > 0;
                this.coyote_anti_habituation_relief = (Number(this.focstim_relief_n) || 0) > 0;
                this.coyote_engine.afterglowCycleEnabled = this.coyote_afterglow_cycle;
                this.coyote_engine.antiHabituationRelief = this.coyote_anti_habituation_relief;
                if (this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            }
        },
        async focstim_select_synth_source(srcId) {
            this._initCoyoteEngine();
            const clean = Math.max(0, Math.min(2, Number(srcId) || 0));
            this.focstim_synth_source = clean;
            if (this.coyote_engine.focstimManager) {
                this.coyote_engine.focstimManager.synthSourceMode = clean;
                if (clean === 2 && this.focstim_connected) {
                    await this.focstim_request_standalone();
                } else if (clean !== 2 && this.focstim_telemetry.synth_src === 2) {
                    await this.coyote_engine.focstimManager.requestStandaloneMode({ enable: false });
                }
            }
        },
        // Copies the latest full `status` JSON (and the latest 10 Hz telemetry line) to the clipboard. Works over
        // USB or Wi-Fi, so no serial monitor is needed (opening one can reset the ESP32-S3 and trip link loss).
        async focstim_copy_diagnostics() {
            const fm = this.coyote_engine && this.coyote_engine.focstimManager;
            if (!fm) { this.focstim_diag_msg = 'No FOC-Stim connection'; return; }
            try {
                if (fm.isConnected && fm.isConnected() && typeof fm.sendRawLine === 'function' && fm.transportMode === 'usb') {
                    await fm.sendRawLine('status' + String.fromCharCode(10));                 // USB: request a fresh one (Wi-Fi keepalive already polls)
                    await new Promise(r => setTimeout(r, 400));
                }
            } catch (_) {}
            const age = fm.lastStatusLineMs ? Math.round((Date.now() - fm.lastStatusLineMs) / 1000) : null;
            const text = [
                `# FOC-Stim diagnostics ${new Date().toISOString()} (transport ${fm.transportMode || '?'}; status age ${age === null ? 'n/a' : age + ' s'})`,
                fm.lastStatusLine || '(no status reply received yet)',
                fm.lastTelemLine || '(no $HYPNO,telem line received yet)'
            ].join(String.fromCharCode(10));
            try {
                await navigator.clipboard.writeText(text);
                this.focstim_diag_msg = 'Diagnostics copied to clipboard';
            } catch (e) {
                this.focstim_diag_last = text;
                this.focstim_diag_msg = 'Clipboard unavailable — shown below';
            }
            setTimeout(() => { this.focstim_diag_msg = ''; }, 4000);
        },
        async focstim_toggle_steer_sign() {
            this._initCoyoteEngine();
            const nextSign = this.focstim_steer_sign < 0 ? 1 : -1;
            this.focstim_steer_sign = nextSign;
            if (this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.setHarmonicSteerSign(nextSign);
            }
        },
        async focstim_toggle_knob_lock() {
            this._initCoyoteEngine();
            const nextLock = !this.focstim_telemetry.knob_lock;
            if (this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.setKnobLock(nextLock);
            }
        },
        async focstim_clear_watchdog_latch() {
            this._initCoyoteEngine();
            if (this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.clearWatchdogLatch();
            }
            this.focstim_last_error = null;
            this._refreshCoyoteStatusLabel();
        },
        async focstim_read_usb_token() {
            this._initCoyoteEngine();
            if (!this.focstim_connected) {
                await this.focstim_connect(this.focstim_transport_mode === 'tcp' ? 'usb' : this.focstim_transport_mode);
            }
            if (this.coyote_engine.focstimManager) {
                const res = await this.coyote_engine.focstimManager.queryUsbToken();
                if (res && res.token) {
                    this.focstim_pairing_token = res.token;
                }
            }
        },
        async focstim_generate_and_provision_token() {
            this._initCoyoteEngine();
            const newTok = generateRandomFocStimToken(20);
            this.focstim_custom_token_input = newTok;
            await this.focstim_provision_custom_token(newTok);
        },
        async focstim_provision_custom_token(overrideToken = null) {
            this._initCoyoteEngine();
            const candidate = String(overrideToken || this.focstim_custom_token_input || this.focstim_pairing_token || '').trim();
            const check = validateFocStimToken(candidate);
            if (!check.valid) {
                this.focstim_last_error = check.reason;
                return { ok: false, error: check.reason };
            }
            if (this.coyote_engine.focstimManager) {
                if (this.focstim_connected) {
                    // Only adopt the token after the device acks {"token_updated":true}
                    const pres = await this.coyote_engine.focstimManager.provisionUsbToken(check.token);
                    if (!pres || !pres.ok) {
                        this.focstim_last_error = (pres && pres.error) || 'Token provisioning failed';
                        return { ok: false, error: this.focstim_last_error };
                    }
                } else {
                    this.coyote_engine.focstimManager.pairingToken = check.token;
                    this.coyote_engine.focstimManager.saveConnectionPrefs();
                }
                this.focstim_pairing_token = check.token;
                this.focstim_custom_token_input = '';
                this.focstim_last_error = null;
            }
            return { ok: true, token: check.token };
        },
        async focstim_toggle_tcp_arm() {
            this._initCoyoteEngine();
            if (this.focstim_tcp_arm_busy) return;
            // State is only updated from the device ack (tcp_arming_allowed / tcp_arm_en)
            const nextVal = !this.focstim_telemetry.tcp_arm_en;
            if (this.coyote_engine.focstimManager) {
                this.focstim_tcp_arm_busy = true;
                try {
                    const res = await this.coyote_engine.focstimManager.setTcpArmPolicy(nextVal);
                    if (res && !res.ok && res.error) this.focstim_last_error = res.error;
                    this.focstim_telemetry = { ...this.focstim_telemetry, ...this.coyote_engine.focstimManager.telemetry };
                } finally {
                    this.focstim_tcp_arm_busy = false;
                }
            }
        },
        async focstim_wifi_setup() {
            this._initCoyoteEngine();
            const fm = this.coyote_engine && this.coyote_engine.focstimManager;
            if (!fm || this.focstim_wifi_busy) return;
            this.focstim_wifi_busy = true;
            this.focstim_wifi_status = 'Sending Wi-Fi credentials over USB...';
            try {
                const res = await fm.configureWifiOverUsb(this.focstim_wifi_ssid, this.focstim_wifi_pass);
                if (res && res.ok) {
                    this.focstim_tcp_host = res.ip;
                    this.focstim_wifi_status = `Connected — device IP ${res.ip}`;
                    this.focstim_wifi_pass = '';
                } else {
                    this.focstim_wifi_status = (res && res.error) || 'Wi-Fi setup failed';
                }
            } finally {
                this.focstim_wifi_busy = false;
            }
        },
        async focstim_toggle_tcp_bridge() {
            this._initCoyoteEngine();
            const nextVal = !this.focstim_telemetry.tcp_bridge_en;
            if (this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.setTcpBridgePolicy(nextVal);
            }
        },
        async focstim_enter_stm32_dfu() {
            this._initCoyoteEngine();
            if (this.coyote_engine.focstimManager) {
                return await this.coyote_engine.focstimManager.enterStm32DfuMode();
            }
        },
        async focstim_reset_stm32_app() {
            this._initCoyoteEngine();
            if (this.coyote_engine.focstimManager) {
                return await this.coyote_engine.focstimManager.resetStm32ToApp();
            }
        },
        async focstim_apply_body_current_cal() {
            this._initCoyoteEngine();
            const zeroAmps = Math.max(0.0, Math.min(0.025, (Number(this.focstim_cal_zero_ma) || 2.0) / 1000.0));
            const maxAmps = Math.max(0.010, Math.min(0.200, (Number(this.focstim_cal_max_ma) || 100.0) / 1000.0));
            if (this.coyote_engine.focstimManager) {
                await this.coyote_engine.focstimManager.syncCalibration({
                    zero_amps: zeroAmps,
                    max_amps: maxAmps,
                    iso_en: this.coyote_iso_sensation_balance
                });
            }
        },
        async focstim_request_standalone() {
            this._initCoyoteEngine();
            if (!this.focstim_connected) {
                const conn = await this.focstim_connect(this.focstim_transport_mode === 'tcp' ? 'virtual' : this.focstim_transport_mode);
                if (!conn || !conn.ok) return conn;
            }
            if (this.coyote_engine.focstimManager) {
                return await this.coyote_engine.focstimManager.requestStandaloneMode({
                    ...(this._focstimEspSettingsFromState() || {}),
                    enable: true,
                    armed: true,
                    mode: this.coyote_receptor_mode,
                    topo: this.focstim_topology,
                    spatial: this.coyote_channel_b_mode,
                    power: Math.max(25, this.coyote_target_strength_a || 35),
                    ceil: Math.min(FOCSTIM_HARD_CEILING_MAX, this.coyote_limit_a || 75),
                    period_s: this.standalone_breath_period || 10.0,
                    inhale_ratio: this.standalone_breath_inhale_ratio || 0.40
                });
            }
        },
        focstim_simulate_button_confirm() {
            this._initCoyoteEngine();
            if (this.coyote_engine.focstimManager) {
                this.coyote_engine.focstimManager.simulatePhysicalButtonPress();
                this._refreshCoyoteStatusLabel();
            }
        },
        coyote_toggle_limit_lock() {
            this._initCoyoteEngine();
            this.coyote_limit_locked = !this.coyote_limit_locked;
            if (this.coyote_engine.gatekeeper) {
                this.coyote_engine.gatekeeper.setLimitLocked(this.coyote_limit_locked);
            }
        },
        async coyote_set_limit_a(rawValOrEvent) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk) return;
            const isEvent = rawValOrEvent && typeof rawValOrEvent === 'object' && rawValOrEvent.target;
            const rawVal = isEvent ? rawValOrEvent.target.value : rawValOrEvent;
            const res = gk.setUserLimit('A', rawVal);
            this.coyote_limit_a = res.limitA;
            if (isEvent && Number(rawValOrEvent.target.value) !== this.coyote_limit_a) {
                rawValOrEvent.target.value = this.coyote_limit_a;
            }
            if (this.coyote_engine.baseTargetStrengthA > this.coyote_limit_a) {
                this.coyote_engine.setBaseTargetStrengthA(this.coyote_limit_a);
            }
            this.coyote_target_strength_a = this.coyote_engine.baseTargetStrengthA;
            this.coyote_modulated_target_a = gk.targetStrengthA;
            this.coyote_current_strength_a = gk.currentStrengthA;
            if (this.coyote_engine.focstimManager) {
                this.coyote_engine.focstimManager.hardCeiling = Math.min(FOCSTIM_HARD_CEILING_MAX, this.coyote_limit_a);
            }
            if (typeof this.coyote_engine._syncFocStimKnob === 'function') {
                this.coyote_engine._syncFocStimKnob(Date.now(), true);
            }
            if (this.coyote_connected && this.coyote_engine.deviceManager) {
                await this.coyote_engine.deviceManager.syncHardwareLimits();
            }
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this._refreshCoyoteStatusLabel();
        },
        coyote_set_target_strength_a(rawValOrEvent) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk) return;
            const rawVal = (rawValOrEvent && typeof rawValOrEvent === 'object' && rawValOrEvent.target)
                ? rawValOrEvent.target.value
                : rawValOrEvent;
            this.coyote_modulated_target_a = this.coyote_engine.setBaseTargetStrengthA(rawVal);
            this.coyote_target_strength_a = this.coyote_engine.baseTargetStrengthA;
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this.coyote_current_strength_a = gk.currentStrengthA;
            this._refreshCoyoteStatusLabel();
        },
        coyote_step_strength_a(delta) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk) return;
            this.coyote_modulated_target_a = this.coyote_engine.stepBaseTargetStrengthA(delta);
            this.coyote_target_strength_a = this.coyote_engine.baseTargetStrengthA;
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this.coyote_current_strength_a = gk.currentStrengthA;
            this._refreshCoyoteStatusLabel();
        },
        coyote_apply_recommended_target() {
            if (this.hardware_backend === 'focstim_v4' && Number(this.focstim_q_max) > 0) {
                const comfP = Math.max(1, Math.round(Number(this.focstim_q_comf_p) || 75));
                this.coyote_set_target_strength_a(comfP);
                return;
            }
            const lim = Math.max(1, Number(this.coyote_limit_a) || 35);
            const rec = Math.max(1, Math.round(lim * 0.90));
            this.coyote_set_target_strength_a(rec);
        },
        async coyote_toggle_dual_channel() {
            this._initCoyoteEngine();
            this.coyote_channel_a_only = !this.coyote_channel_a_only;
            await this.coyote_engine.setChannelAOnly(this.coyote_channel_a_only, Date.now());
            if (this.coyote_engine.gatekeeper) {
                // Show real effective Ch.B ceiling (0 when ceiling is locked instead of a fake Ch.A value)
                this.coyote_limit_b = Number(this.coyote_engine.gatekeeper.getEffectiveLimitB() ?? 0);
                this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB || 0;
                this.coyote_modulated_target_b = this.coyote_engine.modulatedTargetStrengthB || 0;
                this.coyote_current_strength_b = this.coyote_engine.gatekeeper.currentStrengthB || 0;
            }
            this._persistCoyoteActiveState();
            this._refreshCoyoteStatusLabel();
        },
        async coyote_set_limit_b(rawValOrEvent) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk || this.coyote_channel_a_only) return;
            const isEvent = rawValOrEvent && typeof rawValOrEvent === "object" && rawValOrEvent.target;
            const rawVal = isEvent ? rawValOrEvent.target.value : rawValOrEvent;
            const res = gk.setUserLimit("B", rawVal);
            this.coyote_limit_b = res.limitB !== undefined ? res.limitB : gk.getEffectiveLimitB();
            if (isEvent && Number(rawValOrEvent.target.value) !== this.coyote_limit_b) {
                rawValOrEvent.target.value = this.coyote_limit_b;
            }
            if (this.coyote_engine.baseTargetStrengthB > this.coyote_limit_b) {
                this.coyote_engine.setBaseTargetStrengthB(this.coyote_limit_b);
            }
            this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB;
            this.coyote_modulated_target_b = gk.targetStrengthB;
            this.coyote_current_strength_b = gk.currentStrengthB;
            if (this.coyote_connected && this.coyote_engine.deviceManager) {
                await this.coyote_engine.deviceManager.syncHardwareLimits();
                if (this.hardware_backend === 'focstim_v4' && this.coyote_engine.running) {
                    this.coyote_engine._runSynthesisTick().catch(() => {});
                }
            }
            this._refreshCoyoteStatusLabel();
        },
        coyote_set_target_strength_b(rawValOrEvent) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk || this.coyote_channel_a_only) return;
            const rawVal = (rawValOrEvent && typeof rawValOrEvent === "object" && rawValOrEvent.target)
                ? rawValOrEvent.target.value
                : rawValOrEvent;
            this.coyote_modulated_target_b = this.coyote_engine.setBaseTargetStrengthB(rawVal);
            this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB;
            this.coyote_current_strength_b = gk.currentStrengthB;
            this._refreshCoyoteStatusLabel();
        },
        coyote_step_strength_b(delta) {
            this._initCoyoteEngine();
            const gk = this.coyote_engine.gatekeeper;
            if (!gk || this.coyote_channel_a_only) return;
            this.coyote_modulated_target_b = this.coyote_engine.stepBaseTargetStrengthB(delta);
            this.coyote_target_strength_b = this.coyote_engine.baseTargetStrengthB;
            this.coyote_current_strength_b = gk.currentStrengthB;
            this._refreshCoyoteStatusLabel();
        },
        coyote_apply_recommended_target_b() {
            const limB = Math.max(1, Number(this.coyote_limit_b) || 35);
            const recB = Math.max(1, Math.round(limB * 0.90));
            this.coyote_set_target_strength_b(recB);
        },
        async coyote_sync_b_from_a(ratio = 1.0) {
            this._initCoyoteEngine();
            const res = await this.coyote_engine.syncChannelBFromA(ratio, Date.now());
            this.coyote_channel_a_only = false;
            this.coyote_limit_b = res.limitB;
            this.coyote_target_strength_b = res.baseTargetStrengthB;
            this.coyote_modulated_target_b = res.modulatedTargetStrengthB;
            if (this.coyote_engine.gatekeeper) {
                this.coyote_current_strength_b = this.coyote_engine.gatekeeper.currentStrengthB;
            }
            this._refreshCoyoteStatusLabel();
        },
        coyote_select_channel_b_mode(modeId) {
            this._initCoyoteEngine();
            if (this.coyote_engine.setChannelBMode(modeId, Date.now())) {
                this.coyote_channel_b_mode = this.coyote_engine.channelBMode;
            }
            this.coyote_update_settings("channel_b_mode");
        },
        coyote_select_receptor_mode_b(modeId) {
            this._initCoyoteEngine();
            if (this.coyote_engine.setReceptorModeB(modeId, true, Date.now())) {
                this.coyote_receptor_mode_b = this.coyote_engine.receptorModeB;
                this.coyote_freq_min_hz_b = this.coyote_engine.freqMinHzB;
                this.coyote_freq_max_hz_b = this.coyote_engine.freqMaxHzB;
            }
            this.coyote_update_settings("receptor_mode_b");
        },
        coyote_reset_power_ramp() {
            this._initCoyoteEngine();
            this.coyote_engine.resetSessionPowerRamp(Date.now());
            this.coyote_modulated_target_a = this.coyote_engine.updateTargetPowerModulation(Date.now());
            this._refreshCoyoteStatusLabel();
        },
        async loadSavedCalibrationResult() {
            let parsed = null;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                try {
                    const dbRaw = await window.dataService.getSetting('coyote_calibration_result');
                    if (dbRaw) {
                        const obj = typeof dbRaw === 'string' ? JSON.parse(dbRaw) : dbRaw;
                        if (obj && typeof obj === 'object' && obj.optimalTargetStrengthA) parsed = obj;
                    }
                } catch (e) {}
            }
            if (!parsed && typeof localStorage !== 'undefined') {
                try {
                    const raw = localStorage.getItem('coyote_calibration_result');
                    if (raw) {
                        const obj = JSON.parse(raw);
                        if (obj && typeof obj === 'object' && obj.optimalTargetStrengthA) parsed = obj;
                    }
                } catch (e) {}
            }
            if (parsed) {
                this.coyote_cal_result = parsed;
                this.coyote_cal_completed = true;
                if (this.coyote_engine) {
                    this.coyote_engine.calibrationResult = parsed;
                    this.coyote_engine.calibrationCompleted = true;
                }
            }
        },
        persistCalibrationResult(result) {
            if (!result) return;
            const serialized = JSON.stringify(result);
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('coyote_calibration_result', serialized);
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('coyote_calibration_result', serialized).catch(() => {});
            }
        },
        _syncCalibrationSnapshot(snap) {
            if (!snap) return;
            this.coyote_calibrating = Boolean(snap.calibrationActive);
            this.coyote_cal_completed = Boolean(snap.calibrationCompleted || this.coyote_cal_result);
            this.coyote_cal_stage_index = Number(snap.calibrationStageIndex) || 0;
            this.coyote_cal_stage_strength = Number(snap.calibrationStageStrengthA) || 0;
            this.coyote_cal_autoramp = Boolean(snap.calibrationAutoRampActive);
            this.coyote_cal_scan_max = Number(snap.calibrationScanMaxLimitA) || 120;
            if (Array.isArray(snap.calibrationRecords)) {
                this.coyote_cal_records = snap.calibrationRecords;
            }
            if (snap.calibrationResult) {
                this.coyote_cal_result = snap.calibrationResult;
                this.persistCalibrationResult(snap.calibrationResult);
                // the assistant may have written new FOC-Stim level anchors into the engine's ESP settings
                if (this.coyote_engine && typeof this.coyote_engine.getFocStimEspSettings === 'function') {
                    this._syncFocStimEspSettingsToState(this.coyote_engine.getFocStimEspSettings());
                }
            }
            if (this.coyote_engine) {
                this.coyote_receptor_mode = this.coyote_engine.receptorMode || this.coyote_receptor_mode;
                this.coyote_freq_min_hz = this.coyote_engine.freqMinHz || this.coyote_freq_min_hz;
                this.coyote_freq_max_hz = this.coyote_engine.freqMaxHz || this.coyote_freq_max_hz;
                this.coyote_power_mod_depth = Number(this.coyote_engine.powerModDepthSteps) || this.coyote_power_mod_depth;
                this.coyote_power_mod_ramp_start_pct = Number(this.coyote_engine.powerModRampStartPct) || this.coyote_power_mod_ramp_start_pct;
                this.coyote_freq_balance_a = Number(this.coyote_engine.freqBalanceA ?? this.coyote_freq_balance_a);
                this.coyote_int_balance_a = Number(this.coyote_engine.intBalanceA ?? this.coyote_int_balance_a);
                if (this.coyote_engine.gatekeeper) {
                    this.coyote_limit_a = Number(this.coyote_engine.gatekeeper.userLimitA) || this.coyote_limit_a;
                    this.coyote_limit_locked = Boolean(this.coyote_engine.gatekeeper.limitLocked);
                    this.coyote_armed = Boolean(this.coyote_engine.gatekeeper.armed);
                    this.coyote_target_strength_a = Number(this.coyote_engine.baseTargetStrengthA) || 0;
                    this.coyote_modulated_target_a = Number(this.coyote_engine.gatekeeper.targetStrengthA) || 0;
                    this.coyote_current_strength_a = Number(this.coyote_engine.gatekeeper.currentStrengthA) || 0;
                }
            }
            this._refreshCoyoteStatusLabel();
        },
        async coyote_start_calibration() {
            this._initCoyoteEngine();
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            if (this.hardware_backend === 'focstim_v4') {
                if (!this.focstim_connected) {
                    const connRes = await this.focstim_connect(this.focstim_transport_mode || 'usb');
                    if (!connRes || !connRes.ok) {
                        this._refreshCoyoteStatusLabel();
                        return;
                    }
                }
                if (this.focstim_telemetry && this.focstim_telemetry.latch && this.coyote_engine.focstimManager) {
                    await this.coyote_engine.focstimManager.clearWatchdogLatch();
                }
                if (!this.coyote_connected && this.coyote_engine.deviceManager) {
                    this.coyote_engine.deviceManager.connectVirtualSandbox();
                    this.coyote_connected = true;
                }
            } else if (!this.coyote_connected) {
                if (this.coyote_transport_mode === 'ble' || this.coyote_transport_mode === 'ws') {
                    const connRes = await this.coyote_connect(this.coyote_transport_mode);
                    if (!connRes || !connRes.ok) {
                        this._refreshCoyoteStatusLabel();
                        return;
                    }
                } else {
                    this.coyote_engine.deviceManager.connectVirtualSandbox();
                    this.coyote_connected = true;
                }
            }
            const defaultScanMax = this.hardware_backend === 'focstim_v4'
                ? 200
                : (this.coyote_cal_scan_max || 120);
            const snap = this.coyote_engine.startCalibrationWizard({
                scanMaxLimitA: defaultScanMax,
                calibrationChannel: this.hardware_backend === 'coyote_v3' ? (this.coyote_cal_channel || 'A') : 'A'
            });
            this.coyote_active = true;
            this.coyote_connected = Boolean(this.coyote_engine.deviceManager && this.coyote_engine.deviceManager.isConnected());
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this._syncCalibrationSnapshot(snap);
        },
        coyote_cancel_calibration() {
            this._initCoyoteEngine();
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            const snap = this.coyote_engine.cancelCalibrationWizard();
            this._syncCalibrationSnapshot(snap);
        },
        coyote_select_cal_stage(stageIdx) {
            this._initCoyoteEngine();
            const snap = this.coyote_engine.selectCalibrationStage(stageIdx);
            this._syncCalibrationSnapshot(snap);
        },
        coyote_set_cal_strength(rawValOrEvent) {
            this._initCoyoteEngine();
            const rawVal = (rawValOrEvent && typeof rawValOrEvent === 'object' && rawValOrEvent.target)
                ? rawValOrEvent.target.value
                : rawValOrEvent;
            this.coyote_engine.setCalibrationStageStrength(rawVal, true);
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        coyote_step_cal_strength(delta) {
            this._initCoyoteEngine();
            this.coyote_engine.stepCalibrationStageStrength(delta, true);
            if (this.coyote_engine.running) {
                this.coyote_engine._runSynthesisTick().catch(() => {});
            }
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        coyote_toggle_cal_autoramp() {
            this._initCoyoteEngine();
            this.coyote_engine.toggleCalibrationAutoRamp();
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        coyote_mark_cal_tingle() {
            this._initCoyoteEngine();
            this.coyote_engine.markCalibrationSensoryThreshold();
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        coyote_mark_cal_max() {
            this._initCoyoteEngine();
            if (typeof this.coyote_engine.markCalibrationMaximum === 'function') this.coyote_engine.markCalibrationMaximum();
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        focstim_cal_stage_ma() {
            return (this.coyote_engine && typeof this.coyote_engine._focstimCalStrengthToMa === 'function')
                ? this.coyote_engine._focstimCalStrengthToMa(this.coyote_cal_stage_strength) : 0;
        },
        coyote_lock_cal_stage() {
            this._initCoyoteEngine();
            const res = this.coyote_engine.lockCalibrationStageSensation();
            if (res && res.completedAllStages && typeof this.focstim_cal_stop === 'function') {
                this.focstim_cal_stop();
            }
            if (res && res.snapshot) {
                this._syncCalibrationSnapshot(res.snapshot);
            }
        },
        coyote_finish_cal_early() {
            this._initCoyoteEngine();
            if (typeof this.focstim_cal_stop === 'function') this.focstim_cal_stop();
            const derived = this.coyote_engine.computeCalibrationDerivation();
            if (derived) {
                this.coyote_engine.applyCalibrationResult(derived);
                this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
            }
        },
        coyote_reapply_calibration() {
            if (!this.coyote_cal_result) return;
            this._initCoyoteEngine();
            this.coyote_engine.applyCalibrationResult(this.coyote_cal_result);
            this._syncCalibrationSnapshot(this.coyote_engine.getCalibrationStatusSnapshot());
        },
        _syncClimaxSnapshot(snap) {
            if (!snap) return;
            this.coyote_climax_active = Boolean(snap.climaxActive);
            this.coyote_climax_stage = snap.climaxStage || "off";
            if (snap.climaxProfile) this.coyote_climax_profile = snap.climaxProfile;
            this.coyote_climax_label = snap.stageLabel || "Plateau / Trance";
            this.coyote_edge_surf_cycles = Number(snap.edgeSurfCycleCount) || 0;
            this.coyote_edge_surf_ratchet_pct = Number(snap.edgeSurfRatchetPct) || 0;
            this.coyote_edge_surf_in_hold = Boolean(snap.edgeSurfInHold);
            this.coyote_edge_surf_hold_rem = Number(snap.edgeSurfHoldRemainingSec) || 0;
            this.coyote_glans_shield_active = Boolean(snap.glansShieldActive);
            this.coyote_climax_progress_pct = Number(snap.climaxProgressPct) || 0;
            this.coyote_climax_remaining_sec = Number(snap.climaxRemainingSec) || 0;
            this.coyote_climax_wave_hz = Number(snap.climaxWaveHz) || 0.10;
            if (snap.windUpDurationSec !== undefined) this.coyote_climax_windup_sec = Number(snap.windUpDurationSec) || 45;
            if (snap.summitDurationSec !== undefined) this.coyote_climax_summit_sec = Number(snap.summitDurationSec) || 35;
            if (snap.afterglowDurationSec !== undefined) this.coyote_climax_afterglow_sec = Number(snap.afterglowDurationSec) || 30;
            if (snap.powerBoostPct !== undefined) this.coyote_climax_power_boost_pct = Number(snap.powerBoostPct) ?? 45;
            if (snap.autoSwitchMode !== undefined) this.coyote_climax_autoswitch = Boolean(snap.autoSwitchMode);
            this.coyote_edge_active = Boolean(snap.edgeActive);
            this.coyote_edge_phase = snap.edgePhase || 'off';
            this.coyote_edge_remaining_sec = Number(snap.edgeRemainingSec) || 0;
            this.coyote_edge_count = Number(snap.edgeCount) || 0;
            if (snap.edgeHoldSec !== undefined) this.coyote_edge_hold_sec = Number(snap.edgeHoldSec) || 20;
            if (snap.edgeLevelPct !== undefined) this.coyote_edge_level_pct = Number(snap.edgeLevelPct) || 60;
            if (snap.edgeRebuildSec !== undefined) this.coyote_edge_rebuild_sec = Number(snap.edgeRebuildSec) || 20;
            if (this.coyote_engine) {
                this.coyote_receptor_mode = this.coyote_engine.receptorMode || this.coyote_receptor_mode;
                this.coyote_freq_min_hz = this.coyote_engine.freqMinHz || this.coyote_freq_min_hz;
                this.coyote_freq_max_hz = this.coyote_engine.freqMaxHz || this.coyote_freq_max_hz;
            }
        },
        coyote_start_climax_escalation() {
            this._initCoyoteEngine();
            const snap = this.coyote_engine.startClimaxEscalation({
                windUpSec: this.coyote_climax_windup_sec,
                summitSec: this.coyote_climax_summit_sec,
                afterglowSec: this.coyote_climax_afterglow_sec,
                powerBoostPct: this.coyote_climax_power_boost_pct,
                autoSwitchMode: this.coyote_climax_autoswitch
            });
            this._syncClimaxSnapshot(snap);
        },
        coyote_trigger_climax_summit() {
            this._initCoyoteEngine();
            this.coyote_engine.configureClimaxEscalation({
                windUpSec: this.coyote_climax_windup_sec,
                summitSec: this.coyote_climax_summit_sec,
                afterglowSec: this.coyote_climax_afterglow_sec,
                powerBoostPct: this.coyote_climax_power_boost_pct,
                autoSwitchMode: this.coyote_climax_autoswitch
            });
            const snap = this.coyote_engine.triggerClimaxSummitNow();
            this._syncClimaxSnapshot(snap);
        },
        coyote_select_climax_profile(profileId) {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.setClimaxProfile === 'function') {
                if (this.coyote_engine.setClimaxProfile(profileId)) {
                    this.coyote_climax_profile = this.coyote_engine.climaxProfile;
                    this._syncClimaxSnapshot(this.coyote_engine.getClimaxStatusSnapshot());
                }
            }
        },
        focstim_select_spatial_mode(modeId) {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.setFocStimSpatialMode === 'function') {
                if (this.coyote_engine.setFocStimSpatialMode(modeId)) {
                    this.focstim_spatial_mode = this.coyote_engine.focstimSpatialMode;
                }
            }
            this.focstim_update_esp_settings();
        },
        coyote_set_climax_stage(stageId) {
            this._initCoyoteEngine();
            const snap = this.coyote_engine.setClimaxStage(stageId);
            this._syncClimaxSnapshot(snap);
        },
        coyote_stop_climax_escalation() {
            this._initCoyoteEngine();
            const snap = this.coyote_engine.stopClimaxEscalation();
            this._syncClimaxSnapshot(snap);
        },
        coyote_update_climax_config() {
            this._initCoyoteEngine();
            const snap = this.coyote_engine.configureClimaxEscalation({
                windUpSec: this.coyote_climax_windup_sec,
                summitSec: this.coyote_climax_summit_sec,
                afterglowSec: this.coyote_climax_afterglow_sec,
                powerBoostPct: this.coyote_climax_power_boost_pct,
                autoSwitchMode: this.coyote_climax_autoswitch
            });
            this._syncClimaxSnapshot(snap);
        },
        async coyote_select_receptor_mode(modeId) {
            this._initCoyoteEngine();
            if (this.coyote_engine?.neuralExplorer && this.coyote_engine.neuralExplorer.isActive()) {
                await this.coyote_engine.neuralExplorer.setMode('off', Date.now());
            }
            if (this.coyote_engine.setReceptorMode(modeId, true, Date.now(), true)) {
                this.coyote_receptor_mode = this.coyote_engine.receptorMode;
                this.coyote_freq_min_hz = this.coyote_engine.freqMinHz;
                this.coyote_freq_max_hz = this.coyote_engine.freqMaxHz;
            }
            if (this.hardware_backend === 'focstim_v4') {
                this._syncNeuralFromExplorer();
            }
            this.coyote_update_settings();
        },
        async coyote_advance_pattern_now() {
            this._initCoyoteEngine();
            if (this.coyote_engine?.neuralExplorer && this.coyote_engine.neuralExplorer.isActive()) {
                await this.coyote_engine.neuralExplorer.setMode('off', Date.now());
                this._syncNeuralFromExplorer();
            }
            this.coyote_engine.advancePatternNow(Date.now());
            this.coyote_receptor_mode = this.coyote_engine.receptorMode;
            this.coyote_freq_min_hz = this.coyote_engine.freqMinHz;
            this.coyote_freq_max_hz = this.coyote_engine.freqMaxHz;
            this._refreshCoyoteStatusLabel();
        },
        coyote_toggle_rotation_pool_mode(modeId) {
            this._initCoyoteEngine();
            this.coyote_pattern_rotation_pool = this.coyote_engine.toggleModeInRotationPool(modeId);
        },
        coyote_update_settings(changedField = null) {
            this._initCoyoteEngine();
            const eng = this.coyote_engine;
            if (changedField === 'max_freq') {
                if (this.coyote_freq_max_hz < this.coyote_freq_min_hz + 4) {
                    this.coyote_freq_min_hz = Math.max(10, this.coyote_freq_max_hz - 4);
                }
            } else {
                if (this.coyote_freq_min_hz > this.coyote_freq_max_hz - 4) {
                    this.coyote_freq_max_hz = Math.min(180, this.coyote_freq_min_hz + 4);
                }
            }
            if (changedField === 'ceiling') {
                if (this.coyote_steady_ceiling_pct < this.coyote_steady_floor_pct + 2) {
                    this.coyote_steady_floor_pct = Math.max(35, this.coyote_steady_ceiling_pct - 2);
                }
            } else {
                if (this.coyote_steady_floor_pct > this.coyote_steady_ceiling_pct - 2) {
                    this.coyote_steady_ceiling_pct = Math.min(100, this.coyote_steady_floor_pct + 2);
                }
            }
            if (changedField === "max_freq_b") {
                if (this.coyote_freq_max_hz_b < this.coyote_freq_min_hz_b + 4) {
                    this.coyote_freq_min_hz_b = Math.max(10, this.coyote_freq_max_hz_b - 4);
                }
            } else if (changedField === "min_freq_b") {
                if (this.coyote_freq_min_hz_b > this.coyote_freq_max_hz_b - 4) {
                    this.coyote_freq_max_hz_b = Math.min(180, this.coyote_freq_min_hz_b + 4);
                }
            }
            eng.receptorMode = this.coyote_receptor_mode;
            eng.freqMinHz = Number(this.coyote_freq_min_hz) || 36;
            eng.freqMaxHz = Number(this.coyote_freq_max_hz) || 74;
            eng.channelBMode = this.coyote_channel_b_mode || "complementary_split";
            eng.receptorModeB = this.coyote_receptor_mode_b || "hypogastric_sympathetic_throb";
            eng.freqMinHzB = Number(this.coyote_freq_min_hz_b) || 10;
            eng.freqMaxHzB = Number(this.coyote_freq_max_hz_b) || 24;
            eng.steadyFloorPctB = Number(this.coyote_steady_floor_pct_b) || 78;
            eng.steadyCeilingPctB = Number(this.coyote_steady_ceiling_pct_b) || 96;
            eng.steadyFloorPct = Number(this.coyote_steady_floor_pct) || 78;
            eng.steadyCeilingPct = Number(this.coyote_steady_ceiling_pct) || 96;
            eng.microVariationDepth = Number(this.coyote_micro_variation) || 0.22;
            eng.antiHabituationRelief = Boolean(this.coyote_anti_habituation_relief);
            eng.reliefEveryNCycles = Math.max(1, Number(this.coyote_relief_cycles) || 3);
            eng.peakAccentEnabled = Boolean(this.coyote_peak_accent);
            eng.acrVelocityLeadEnabled = Boolean(this.coyote_acr_velocity_lead);
            eng.stochasticResonanceEnabled = Boolean(this.coyote_stochastic_resonance);
            eng.afterglowCycleEnabled = Boolean(this.coyote_afterglow_cycle);
            eng.afterglowEveryNCycles = Math.max(2, Number(this.coyote_afterglow_cycles) || 5);
            eng.patternSwitchMode = this.coyote_pattern_switch_mode || 'breath_sequential';
            eng.patternSwitchEveryNCycles = Math.max(1, Number(this.coyote_pattern_switch_cycles) || 3);
            eng.patternSwitchIntervalSec = Math.max(10, Number(this.coyote_pattern_switch_sec) || 30);
            eng.setPatternRotationPool(this.coyote_pattern_rotation_pool);
            eng.powerModMode = this.coyote_power_mod_mode || 'ramp_and_surf';
            eng.powerModDepthSteps = Math.max(1, Math.min(60, Number(this.coyote_power_mod_depth) || 3));
            eng.powerModRampStartPct = Math.max(35, Math.min(95, Number(this.coyote_power_mod_ramp_start_pct) || 70));
            eng.powerModRampDurationMin = Math.max(0.5, Math.min(30, Number(this.coyote_power_mod_ramp_min) || 6));
            eng.syncHarmony = Boolean(this.coyote_sync_harmony);
            eng.breathPhaseOffsetDeg = Math.max(-60, Math.min(60, Number(this.coyote_breath_phase_deg) || 0));
            eng.isoSensationBalanceEnabled = Boolean(this.coyote_iso_sensation_balance);
            eng.audioCoupleMode = this.coyote_audio_couple_mode || 'off';
            eng.audioCoupleDepth = Math.max(0.04, Math.min(0.35, Number(this.coyote_audio_couple_depth) || 0.16));
            eng.audioTransientAccent = Boolean(this.coyote_audio_transient_accent);
            if (eng.audioCoupleMode !== 'off' && typeof window !== 'undefined' && window.__hypnostationAudioEnvelopeFollower && !window.__hypnostationAudioEnvelopeFollower.running) {
                window.__hypnostationAudioEnvelopeFollower.start(Date.now());
            }
            if (changedField === 'hw_balance' || eng.freqBalanceA !== this.coyote_freq_balance_a || eng.intBalanceA !== this.coyote_int_balance_a || eng.freqBalanceB !== this.coyote_freq_balance_b || eng.intBalanceB !== this.coyote_int_balance_b) {
                eng.setHardwareBalance(this.coyote_freq_balance_a, this.coyote_int_balance_a, this.coyote_freq_balance_b, this.coyote_int_balance_b, Date.now());
            }
            this.coyote_modulated_target_a = eng.updateTargetPowerModulation(Date.now());
            this.coyote_modulated_target_b = eng.modulatedTargetStrengthB || 0;
            this.coyote_iso_scale_factor = Number(eng.isoSensationScaleFactor) || 1.0;
            this.coyote_iso_scale_factor_b = Number(eng.isoSensationScaleFactorB) || 1.0;
            eng.coupleBilateralPan = Boolean(this.coyote_couple_bilateral);
            eng.cutOnFractionationDrop = Boolean(this.coyote_cut_on_drop);
            eng.setFractionationFloorPct(Number(this.coyote_fractionation_floor_pct ?? 75));
            if (changedField === 'iso_balance' && eng.focstimManager && eng.focstimManager.isConnected()) {
                const calStages = eng.calibrationResult && Array.isArray(eng.calibrationResult.stages) ? eng.calibrationResult.stages : [];
                const st15 = calStages.find(s => s.referenceFreqHz === 15);
                const st33 = calStages.find(s => s.referenceFreqHz === 33);
                const st60 = calStages.find(s => s.referenceFreqHz === 60);
                eng.focstimManager.syncCalibration({
                    cal15: st15?.comfortPeakA || 32,
                    cal33: st33?.comfortPeakA || 38,
                    cal60: st60?.comfortPeakA || 44,
                    iso_en: eng.isoSensationBalanceEnabled
                }).catch(() => {});
            }
            if (eng.gatekeeper) {
                eng.gatekeeper.setChannelAOnly(Boolean(this.coyote_channel_a_only));
                if (typeof eng.gatekeeper.setMaxDeltaPerSecond === 'function') {
                    eng.gatekeeper.setMaxDeltaPerSecond(this.coyote_max_slew_rate || 4);
                }
            }
            if (eng.running) {
                eng._runSynthesisTick().catch(() => {});
            }
        },
        coyote_set_breath_phase_preset(deg) {
            this.coyote_breath_phase_deg = Number(deg) || 0;
            this.coyote_update_settings('breath_phase');
        },
        captureCurrentCoyotePresetSettings() {
            return {
                channel_a_only: Boolean(this.coyote_channel_a_only),
                channel_b_mode: this.coyote_channel_b_mode || "complementary_split",
                receptor_mode_b: this.coyote_receptor_mode_b || "hypogastric_sympathetic_throb",
                freq_min_hz_b: Number(this.coyote_freq_min_hz_b) || 10,
                freq_max_hz_b: Number(this.coyote_freq_max_hz_b) || 24,
                steady_floor_pct_b: Number(this.coyote_steady_floor_pct_b) || 78,
                steady_ceiling_pct_b: Number(this.coyote_steady_ceiling_pct_b) || 96,
                freq_balance_b: Number(this.coyote_freq_balance_b ?? 200),
                int_balance_b: Number(this.coyote_int_balance_b ?? 0),
                receptor_mode: this.coyote_receptor_mode || 'exhale_parasympathetic_velvet',
                freq_min_hz: Number(this.coyote_freq_min_hz) || 36,
                freq_max_hz: Number(this.coyote_freq_max_hz) || 74,
                steady_floor_pct: Number(this.coyote_steady_floor_pct) || 78,
                steady_ceiling_pct: Number(this.coyote_steady_ceiling_pct) || 96,
                micro_variation: Number(this.coyote_micro_variation) || 0.22,
                anti_habituation_relief: Boolean(this.coyote_anti_habituation_relief),
                relief_cycles: Number(this.coyote_relief_cycles) || 3,
                peak_accent: Boolean(this.coyote_peak_accent),
                acr_velocity_lead: Boolean(this.coyote_acr_velocity_lead),
                stochastic_resonance: Boolean(this.coyote_stochastic_resonance),
                afterglow_cycle: Boolean(this.coyote_afterglow_cycle),
                afterglow_cycles: Number(this.coyote_afterglow_cycles) || 5,
                pattern_switch_mode: this.coyote_pattern_switch_mode || 'breath_sequential',
                pattern_switch_cycles: Number(this.coyote_pattern_switch_cycles) || 3,
                pattern_switch_sec: Number(this.coyote_pattern_switch_sec) || 30,
                pattern_rotation_pool: Array.isArray(this.coyote_pattern_rotation_pool) ? [...this.coyote_pattern_rotation_pool] : [...DEFAULT_PATTERN_ROTATION_POOL],
                power_mod_mode: this.coyote_power_mod_mode || 'ramp_and_surf',
                power_mod_depth: Number(this.coyote_power_mod_depth) || 3,
                power_mod_ramp_start_pct: Number(this.coyote_power_mod_ramp_start_pct) || 70,
                power_mod_ramp_min: Number(this.coyote_power_mod_ramp_min) || 6,
                sync_harmony: Boolean(this.coyote_sync_harmony),
                breath_phase_offset_deg: Number(this.coyote_breath_phase_deg) || 0,
                iso_sensation_balance: Boolean(this.coyote_iso_sensation_balance),
                freq_balance_a: Number(this.coyote_freq_balance_a ?? 200),
                int_balance_a: Number(this.coyote_int_balance_a ?? 0),
                audio_couple_mode: this.coyote_audio_couple_mode || 'off',
                audio_couple_depth: Number(this.coyote_audio_couple_depth) || 0.16,
                audio_transient_accent: Boolean(this.coyote_audio_transient_accent),
                couple_bilateral: Boolean(this.coyote_couple_bilateral),
                cut_on_drop: Boolean(this.coyote_cut_on_drop),
                fractionation_floor_pct: Number(this.coyote_fractionation_floor_pct ?? 75),
                focstim_topology: Number(this.focstim_topology) || 1,
                focstim_engine: Number(this.focstim_engine) === 1 ? 1 : 2,
                focstim_texture: Number(this.focstim_texture) || 0,
                focstim_character: Number(this.focstim_character) || 0,
                focstim_pulse_floor: Number(this.focstim_pulse_floor) || 0,
                focstim_pan2d_mode: this.focstim_pan2d_mode || 'off',
                focstim_pan_manual_x: Number(this.focstim_pan_manual_x) || 0,
                focstim_pan_manual_y: Number(this.focstim_pan_manual_y) || 0,
                focstim_pan_radius: Number(this.focstim_pan_radius ?? 0.85),
                focstim_pan_orbit_hz: Number(this.focstim_pan_orbit_hz) || 0.20,
                focstim_pan_shape: this.focstim_pan_shape || 'sine',
                focstim_pan_hold: Number(this.focstim_pan_hold ?? 0.35),
                focstim_pan_phase_deg: Number(this.focstim_pan_phase_deg) || 0,
                focstim_pan_slew: Number(this.focstim_pan_slew) || 6.0,
                focstim_pan_dwell_a: Number(this.focstim_pan_dwell_a) || 1.0,
                focstim_pan_dwell_b: Number(this.focstim_pan_dwell_b) || 1.0,
                focstim_pan_dwell_c: Number(this.focstim_pan_dwell_c) || 1.0,
                focstim_pan_dwell_d: Number(this.focstim_pan_dwell_d) || 1.0,
                focstim_m8v: Number(this.focstim_m8v) || 0,
                focstim_adapt_comp: Boolean(this.focstim_adapt_comp),
                focstim_afterglow_m: Number(this.focstim_afterglow_m ?? 6),
                focstim_relief_n: Number(this.focstim_relief_n ?? 3),
                focstim_landing_pct: Number(this.focstim_landing_pct ?? 88),
                focstim_anti_hab: Boolean(this.focstim_anti_hab),
                focstim_rest_s: Number(this.focstim_rest_s ?? 30),
                focstim_rest_every_s: Number(this.focstim_rest_every_s) || 150,
                focstim_spatial_mode: this.focstim_spatial_mode || 'split_zone_ping_pong',
                focstim_climax_profile: this.coyote_climax_profile || 'rolling_multi_summit',
                focstim_center_balance: Number(this.focstim_center_balance ?? 0.08),
                focstim_scrotum_b_cap: Number(this.focstim_scrotum_b_cap ?? 0.45),
                focstim_tip_lock_en: Boolean(this.focstim_tip_lock_en),
                focstim_climax_reserve_pct: Math.max(0, Math.min(30, Number(this.focstim_climax_reserve_pct ?? 15))),
                focstim_dose_guard_en: Boolean(this.focstim_dose_guard_en)
            };
        },
        coyote_apply_preset_object(preset) {
            if (!preset) return false;
            const s = preset.settings && typeof preset.settings === 'object' ? preset.settings : preset;
            this._initCoyoteEngine();
            if (s.channel_a_only !== undefined) {
                this.coyote_channel_a_only = Boolean(s.channel_a_only);
                if (this.coyote_engine && this.coyote_engine.gatekeeper) {
                    this.coyote_engine.gatekeeper.setChannelAOnly(this.coyote_channel_a_only);
                    this.coyote_limit_b = Number(this.coyote_engine.gatekeeper.getEffectiveLimitB() ?? 0);
                }
            }
            if (s.channel_b_mode) this.coyote_channel_b_mode = s.channel_b_mode;
            if (s.receptor_mode_b) this.coyote_receptor_mode_b = s.receptor_mode_b;
            if (s.freq_min_hz_b !== undefined) this.coyote_freq_min_hz_b = Number(s.freq_min_hz_b) || 10;
            if (s.freq_max_hz_b !== undefined) this.coyote_freq_max_hz_b = Number(s.freq_max_hz_b) || 24;
            if (s.steady_floor_pct_b !== undefined) this.coyote_steady_floor_pct_b = Number(s.steady_floor_pct_b) || 78;
            if (s.steady_ceiling_pct_b !== undefined) this.coyote_steady_ceiling_pct_b = Number(s.steady_ceiling_pct_b) || 96;
            if (s.freq_balance_b !== undefined) this.coyote_freq_balance_b = Number(s.freq_balance_b);
            if (s.int_balance_b !== undefined) this.coyote_int_balance_b = Number(s.int_balance_b);
            if (s.receptor_mode) this.coyote_receptor_mode = s.receptor_mode;
            if (s.freq_min_hz !== undefined) this.coyote_freq_min_hz = Number(s.freq_min_hz) || 36;
            if (s.freq_max_hz !== undefined) this.coyote_freq_max_hz = Number(s.freq_max_hz) || 74;
            if (s.steady_floor_pct !== undefined) this.coyote_steady_floor_pct = Number(s.steady_floor_pct) || 78;
            if (s.steady_ceiling_pct !== undefined) this.coyote_steady_ceiling_pct = Number(s.steady_ceiling_pct) || 96;
            if (s.micro_variation !== undefined) this.coyote_micro_variation = Number(s.micro_variation) || 0.22;
            if (s.anti_habituation_relief !== undefined) this.coyote_anti_habituation_relief = Boolean(s.anti_habituation_relief);
            if (s.relief_cycles !== undefined) this.coyote_relief_cycles = Number(s.relief_cycles) || 3;
            if (s.peak_accent !== undefined) this.coyote_peak_accent = Boolean(s.peak_accent);
            if (s.acr_velocity_lead !== undefined) this.coyote_acr_velocity_lead = Boolean(s.acr_velocity_lead);
            if (s.stochastic_resonance !== undefined) this.coyote_stochastic_resonance = Boolean(s.stochastic_resonance);
            if (s.afterglow_cycle !== undefined) this.coyote_afterglow_cycle = Boolean(s.afterglow_cycle);
            if (s.afterglow_cycles !== undefined) this.coyote_afterglow_cycles = Number(s.afterglow_cycles) || 5;
            if (s.pattern_switch_mode) this.coyote_pattern_switch_mode = s.pattern_switch_mode;
            if (s.pattern_switch_cycles !== undefined) this.coyote_pattern_switch_cycles = Number(s.pattern_switch_cycles) || 3;
            if (s.pattern_switch_sec !== undefined) this.coyote_pattern_switch_sec = Number(s.pattern_switch_sec) || 30;
            if (Array.isArray(s.pattern_rotation_pool) && s.pattern_rotation_pool.length > 0) {
                this.coyote_pattern_rotation_pool = [...s.pattern_rotation_pool];
            }
            if (s.power_mod_mode) this.coyote_power_mod_mode = s.power_mod_mode;
            if (s.power_mod_depth !== undefined) this.coyote_power_mod_depth = Number(s.power_mod_depth) || 3;
            if (s.power_mod_ramp_start_pct !== undefined) this.coyote_power_mod_ramp_start_pct = Number(s.power_mod_ramp_start_pct) || 70;
            if (s.power_mod_ramp_min !== undefined) this.coyote_power_mod_ramp_min = Number(s.power_mod_ramp_min) || 6;
            if (s.sync_harmony !== undefined) this.coyote_sync_harmony = Boolean(s.sync_harmony);
            if (s.breath_phase_offset_deg !== undefined) this.coyote_breath_phase_deg = Number(s.breath_phase_offset_deg) || 0;
            if (s.iso_sensation_balance !== undefined) this.coyote_iso_sensation_balance = Boolean(s.iso_sensation_balance);
            if (s.freq_balance_a !== undefined) this.coyote_freq_balance_a = Number(s.freq_balance_a);
            if (s.int_balance_a !== undefined) this.coyote_int_balance_a = Number(s.int_balance_a);
            if (s.audio_couple_mode !== undefined) this.coyote_audio_couple_mode = s.audio_couple_mode || 'off';
            if (s.audio_couple_depth !== undefined) this.coyote_audio_couple_depth = Number(s.audio_couple_depth) || 0.16;
            if (s.audio_transient_accent !== undefined) this.coyote_audio_transient_accent = Boolean(s.audio_transient_accent);
            if (s.couple_bilateral !== undefined) this.coyote_couple_bilateral = Boolean(s.couple_bilateral);
            if (s.cut_on_drop !== undefined) this.coyote_cut_on_drop = Boolean(s.cut_on_drop);
            if (s.fractionation_floor_pct !== undefined) this.coyote_fractionation_floor_pct = Number(s.fractionation_floor_pct);

            if (preset.id) {
                this.coyote_selected_preset_id = preset.id;
                this.coyote_active_preset_id = preset.id;
            }
            if (s.focstim_topology !== undefined) this.focstim_topology = Number(s.focstim_topology) || 1;
            if (s.focstim_engine !== undefined) this.focstim_engine = Number(s.focstim_engine) === 1 ? 1 : 2;
            if (s.focstim_texture !== undefined) this.focstim_texture = Number(s.focstim_texture) || 0;
            if (s.focstim_character !== undefined) this.focstim_character = Number(s.focstim_character) || 0;
            if (s.focstim_pulse_floor !== undefined) this.focstim_pulse_floor = Number(s.focstim_pulse_floor) || 0;
            if (s.focstim_pan2d_mode !== undefined) this.focstim_pan2d_mode = s.focstim_pan2d_mode || 'off';
            if (s.focstim_pan_manual_x !== undefined) this.focstim_pan_manual_x = Number(s.focstim_pan_manual_x) || 0;
            if (s.focstim_pan_manual_y !== undefined) this.focstim_pan_manual_y = Number(s.focstim_pan_manual_y) || 0;
            if (s.focstim_pan_radius !== undefined) this.focstim_pan_radius = Number(s.focstim_pan_radius ?? 0.85);
            if (s.focstim_pan_orbit_hz !== undefined) this.focstim_pan_orbit_hz = Number(s.focstim_pan_orbit_hz) || 0.20;
            if (s.focstim_pan_shape !== undefined) this.focstim_pan_shape = s.focstim_pan_shape || 'sine';
            if (s.focstim_pan_hold !== undefined) this.focstim_pan_hold = Number(s.focstim_pan_hold ?? 0.35);
            if (s.focstim_pan_phase_deg !== undefined) this.focstim_pan_phase_deg = Number(s.focstim_pan_phase_deg) || 0;
            if (s.focstim_pan_slew !== undefined) this.focstim_pan_slew = Number(s.focstim_pan_slew) || 6.0;
            if (s.focstim_pan_dwell_a !== undefined) this.focstim_pan_dwell_a = Number(s.focstim_pan_dwell_a) || 1.0;
            if (s.focstim_pan_dwell_b !== undefined) this.focstim_pan_dwell_b = Number(s.focstim_pan_dwell_b) || 1.0;
            if (s.focstim_pan_dwell_c !== undefined) this.focstim_pan_dwell_c = Number(s.focstim_pan_dwell_c) || 1.0;
            if (s.focstim_pan_dwell_d !== undefined) this.focstim_pan_dwell_d = Number(s.focstim_pan_dwell_d) || 1.0;
            if (s.focstim_m8v !== undefined) this.focstim_m8v = Number(s.focstim_m8v) || 0;
            if (s.focstim_adapt_comp !== undefined) this.focstim_adapt_comp = Boolean(s.focstim_adapt_comp);
            if (s.focstim_afterglow_m !== undefined) this.focstim_afterglow_m = Number(s.focstim_afterglow_m ?? 6);
            if (s.focstim_relief_n !== undefined) this.focstim_relief_n = Number(s.focstim_relief_n ?? 3);
            if (s.focstim_landing_pct !== undefined) this.focstim_landing_pct = Number(s.focstim_landing_pct ?? 88);
            if (s.focstim_anti_hab !== undefined) this.focstim_anti_hab = Boolean(s.focstim_anti_hab);
            if (s.focstim_rest_s !== undefined) this.focstim_rest_s = Number(s.focstim_rest_s);
            if (s.focstim_rest_every_s !== undefined) this.focstim_rest_every_s = Number(s.focstim_rest_every_s) || 150;
            if (s.focstim_spatial_mode !== undefined) this.focstim_spatial_mode = s.focstim_spatial_mode;
            if (s.focstim_climax_profile !== undefined) this.coyote_climax_profile = s.focstim_climax_profile;
            if (s.focstim_center_balance !== undefined) this.focstim_center_balance = Number(s.focstim_center_balance);
            if (s.focstim_scrotum_b_cap !== undefined) this.focstim_scrotum_b_cap = Number(s.focstim_scrotum_b_cap);
            if (s.focstim_tip_lock_en !== undefined) this.focstim_tip_lock_en = Boolean(s.focstim_tip_lock_en);
            if (s.focstim_climax_reserve_pct !== undefined) this.focstim_climax_reserve_pct = Number(s.focstim_climax_reserve_pct);
            if (s.focstim_dose_guard_en !== undefined) this.focstim_dose_guard_en = Boolean(s.focstim_dose_guard_en);

            if (this.coyote_engine && typeof this.coyote_engine.applyPresetSettings === 'function') {
                this.coyote_engine.applyPresetSettings(s, Date.now());
                if (this.hardware_backend === 'focstim_v4' && typeof this.coyote_engine.getFocStimEspSettings === 'function') {
                    this._syncFocStimEspSettingsToState(this.coyote_engine.getFocStimEspSettings());
                }
            }
            if (this.hardware_backend === 'focstim_v4') {
                this.focstim_update_esp_settings();
            }
            this.coyote_update_settings();
            this._persistCoyoteActiveState();
            return true;
        },
        coyote_apply_selected_preset() {
            const p = this.selectedCoyotePreset;
            if (!p) return false;
            return this.coyote_apply_preset_object(p);
        },
        _persistCoyoteActiveState() {
            if (typeof localStorage === 'undefined') return;
            try {
                const payload = {
                    hardware_backend: this.hardware_backend,
                    coyote_receptor_mode: this.coyote_receptor_mode,
                    coyote_receptor_mode_b: this.coyote_receptor_mode_b,
                    coyote_channel_b_mode: this.coyote_channel_b_mode,
                    coyote_channel_a_only: this.coyote_channel_a_only,
                    coyote_freq_min_hz: this.coyote_freq_min_hz,
                    coyote_freq_max_hz: this.coyote_freq_max_hz,
                    coyote_freq_min_hz_b: this.coyote_freq_min_hz_b,
                    coyote_freq_max_hz_b: this.coyote_freq_max_hz_b,
                    coyote_steady_floor_pct: this.coyote_steady_floor_pct,
                    coyote_steady_ceiling_pct: this.coyote_steady_ceiling_pct,
                    coyote_anti_habituation_relief: this.coyote_anti_habituation_relief,
                    coyote_relief_cycles: this.coyote_relief_cycles,
                    coyote_afterglow_cycle: this.coyote_afterglow_cycle,
                    coyote_afterglow_cycles: this.coyote_afterglow_cycles,
                    coyote_climax_profile: this.coyote_climax_profile,
                    coyote_spatial_enabled: this.coyote_spatial_enabled,
                    coyote_spatial_source: this.coyote_spatial_source,
                    coyote_spatial_shape: this.coyote_spatial_shape,
                    coyote_spatial_hold_pct: this.coyote_spatial_hold_pct,
                    coyote_spatial_dwell_ratio_ab: this.coyote_spatial_dwell_ratio_ab,
                    coyote_spatial_rate_hz: this.coyote_spatial_rate_hz,
                    coyote_spatial_depth_pct: this.coyote_spatial_depth_pct,
                    coyote_spatial_slew_rate: this.coyote_spatial_slew_rate,
                    focstim_iso_lead_ms: this.focstim_iso_lead_ms,
                    focstim_climax_reserve_pct: this.focstim_climax_reserve_pct,
                    focstim_landing_pct: this.focstim_landing_pct,
                    focstim_rest_s: this.focstim_rest_s,
                    focstim_rest_every_s: this.focstim_rest_every_s,
                    // SAFETY: never persist armed state
                    armed: false
                };
                localStorage.setItem(COYOTE_ACTIVE_STATE_KEY, JSON.stringify(payload));
            } catch (_) {}
        },
        _restoreCoyoteActiveState() {
            if (typeof localStorage === 'undefined') return;
            try {
                const raw = localStorage.getItem(COYOTE_ACTIVE_STATE_KEY);
                if (!raw) return;
                const s = JSON.parse(raw);
                if (!s || typeof s !== 'object') return;
                if (s.hardware_backend === 'coyote_v3' || s.hardware_backend === 'focstim_v4') {
                    this.hardware_backend = s.hardware_backend;
                }
                if (s.coyote_receptor_mode) this.coyote_receptor_mode = s.coyote_receptor_mode;
                if (s.coyote_receptor_mode_b) this.coyote_receptor_mode_b = s.coyote_receptor_mode_b;
                if (s.coyote_channel_b_mode) this.coyote_channel_b_mode = s.coyote_channel_b_mode;
                if (typeof s.coyote_channel_a_only === 'boolean') this.coyote_channel_a_only = s.coyote_channel_a_only;
                if (Number.isFinite(Number(s.coyote_freq_min_hz))) this.coyote_freq_min_hz = Number(s.coyote_freq_min_hz);
                if (Number.isFinite(Number(s.coyote_freq_max_hz))) this.coyote_freq_max_hz = Number(s.coyote_freq_max_hz);
                if (Number.isFinite(Number(s.coyote_freq_min_hz_b))) this.coyote_freq_min_hz_b = Number(s.coyote_freq_min_hz_b);
                if (Number.isFinite(Number(s.coyote_freq_max_hz_b))) this.coyote_freq_max_hz_b = Number(s.coyote_freq_max_hz_b);
                if (Number.isFinite(Number(s.coyote_steady_floor_pct))) this.coyote_steady_floor_pct = Number(s.coyote_steady_floor_pct);
                if (Number.isFinite(Number(s.coyote_steady_ceiling_pct))) this.coyote_steady_ceiling_pct = Number(s.coyote_steady_ceiling_pct);
                if (typeof s.coyote_anti_habituation_relief === 'boolean') this.coyote_anti_habituation_relief = s.coyote_anti_habituation_relief;
                if (Number.isFinite(Number(s.coyote_relief_cycles))) this.coyote_relief_cycles = Number(s.coyote_relief_cycles);
                if (typeof s.coyote_afterglow_cycle === 'boolean') this.coyote_afterglow_cycle = s.coyote_afterglow_cycle;
                if (Number.isFinite(Number(s.coyote_afterglow_cycles))) this.coyote_afterglow_cycles = Number(s.coyote_afterglow_cycles);
                if (s.coyote_climax_profile) this.coyote_climax_profile = s.coyote_climax_profile;
                if (typeof s.coyote_spatial_enabled === 'boolean') this.coyote_spatial_enabled = s.coyote_spatial_enabled;
                if (s.coyote_spatial_source) this.coyote_spatial_source = s.coyote_spatial_source;
                if (s.coyote_spatial_shape) this.coyote_spatial_shape = s.coyote_spatial_shape;
                if (Number.isFinite(Number(s.coyote_spatial_hold_pct))) this.coyote_spatial_hold_pct = Number(s.coyote_spatial_hold_pct);
                if (Number.isFinite(Number(s.coyote_spatial_dwell_ratio_ab))) this.coyote_spatial_dwell_ratio_ab = Number(s.coyote_spatial_dwell_ratio_ab);
                if (Number.isFinite(Number(s.coyote_spatial_rate_hz))) this.coyote_spatial_rate_hz = Number(s.coyote_spatial_rate_hz);
                if (Number.isFinite(Number(s.coyote_spatial_depth_pct))) this.coyote_spatial_depth_pct = Number(s.coyote_spatial_depth_pct);
                if (Number.isFinite(Number(s.coyote_spatial_slew_rate))) this.coyote_spatial_slew_rate = Number(s.coyote_spatial_slew_rate);
                if (Number.isFinite(Number(s.focstim_iso_lead_ms))) this.focstim_iso_lead_ms = Number(s.focstim_iso_lead_ms);
                if (Number.isFinite(Number(s.focstim_climax_reserve_pct))) this.focstim_climax_reserve_pct = Number(s.focstim_climax_reserve_pct);
                if (Number.isFinite(Number(s.focstim_landing_pct))) this.focstim_landing_pct = Number(s.focstim_landing_pct);
                if (Number.isFinite(Number(s.focstim_rest_s))) this.focstim_rest_s = Number(s.focstim_rest_s);
                if (Number.isFinite(Number(s.focstim_rest_every_s))) this.focstim_rest_every_s = Number(s.focstim_rest_every_s);
                // Strictly never auto-arm
                this.coyote_armed = false;
            } catch (_) {}
        },
        coyote_update_spatial_mod() {
            this._initCoyoteEngine();
            if (this.coyote_engine && typeof this.coyote_engine.configureSpatialModulator === 'function') {
                this.coyote_engine.configureSpatialModulator({
                    enabled: Boolean(this.coyote_spatial_enabled),
                    source: this.coyote_spatial_source,
                    shape: this.coyote_spatial_shape,
                    holdPct: Number(this.coyote_spatial_hold_pct) || 0,
                    dwellRatioAB: Number(this.coyote_spatial_dwell_ratio_ab) || 0.5,
                    rateHz: Number(this.coyote_spatial_rate_hz) || 0.28,
                    depthPct: Number(this.coyote_spatial_depth_pct) || 65,
                    slewRate: Number(this.coyote_spatial_slew_rate) || 8
                });
            }
            this._persistCoyoteActiveState();
        },
        async coyote_copy_diagnostics() {
            this._initCoyoteEngine();
            const snap = (this.coyote_engine && typeof this.coyote_engine.getCoyoteDiagnosticsSnapshot === 'function')
                ? this.coyote_engine.getCoyoteDiagnosticsSnapshot(Date.now())
                : { backend: this.hardware_backend, connected: this.coyote_connected, armed: this.coyote_armed };
            const json = JSON.stringify(snap, null, 2);
            this.coyote_diag_last = json;
            try {
                if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(json);
                    this.coyote_diag_msg = 'Copied JSON to clipboard';
                } else {
                    this.coyote_diag_msg = 'Diagnostics generated below';
                }
            } catch (_) {
                this.coyote_diag_msg = 'Diagnostics generated below';
            }
        },
        coyote_select_cal_channel(ch) {
            this.coyote_cal_channel = ch === 'B' ? 'B' : 'A';
        },
        _renderCoyoteWsQrCanvas() {
            const canvas = this.$refs && this.$refs.coyoteWsQrCanvas;
            if (!canvas || !this.coyote_ws_qr_payload) return;
            const mat = encodeSimpleQrMatrix(this.coyote_ws_qr_payload);
            if (!mat) return;
            const n = mat.length;
            const quiet = 2;
            const cell = Math.max(2, Math.floor(148 / (n + quiet * 2)));
            const size = (n + quiet * 2) * cell;
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, size, size);
            ctx.fillStyle = '#0f172a';
            for (let r = 0; r < n; r++) {
                for (let c = 0; c < n; c++) {
                    if (mat[r][c]) {
                        ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
                    }
                }
            }
        },
        _getCoyoteNeuralExplorer() {
            this._initCoyoteEngine();
            if (!this.coyote_engine) return null;
            return (typeof this.coyote_engine.getCoyoteNeuralExplorer === 'function'
                ? this.coyote_engine.getCoyoteNeuralExplorer()
                : this.coyote_engine.coyoteNeuralExplorer) || null;
        },
        coyote_neural_sync_snapshot() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex || typeof ex.getSnapshot !== 'function') return;
            const snap = ex.getSnapshot();
            this.coyote_neural_snap = snap;
            if (snap && snap.currentCoord) {
                this.coyote_neural_params = decodeCoyoteCoordinateToReadableParams(snap.currentCoord);
            }
        },
        coyote_neural_set_mode(mode) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            if (mode === 'off') {
                if (this.coyote_engine && typeof this.coyote_engine.setCoyoteNeuralActive === 'function') {
                    this.coyote_engine.setCoyoteNeuralActive(false);
                } else {
                    ex.setActive(false);
                }
                ex.setMode('off');
            } else {
                ex.setMode(mode);
                if (this.coyote_engine && typeof this.coyote_engine.setCoyoteNeuralActive === 'function') {
                    this.coyote_engine.setCoyoteNeuralActive(true);
                } else {
                    ex.setActive(true);
                }
            }
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_next_candidate() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.nextCandidate();
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_duel_select(slot) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.setActiveDuelSlot(slot);
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_duel_vote(choice) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.recordDuelChoice(choice);
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_sweep_scrub(val) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.setSweepPosition(Number(val));
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_sweep_lock() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.lockSweepPeak();
            this.coyote_neural_map_msg = 'Sweep peak locked into GP!';
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_sweep_reroll() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.prepareSweep('auto');
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_step_browse(delta) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.stepBrowse(delta);
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_dislike() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.dislikeCurrent();
            this.coyote_neural_map_msg = 'Disliked & stepped away';
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_bookmark() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.bookmarkCurrent('');
            this.coyote_neural_map_msg = 'Bookmarked current 14D point';
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_undo() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.undo();
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_save_mode() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            const name = String(this.coyote_neural_save_name || '').trim() || `Coyote iS ${Date.now() % 1000}`;
            ex.saveCurrentMode(name);
            this.coyote_neural_save_name = '';
            this.coyote_neural_map_msg = `Saved mode "${name}"`;
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_select_mode(id) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.selectSavedMode(id);
            if (this.coyote_engine && typeof this.coyote_engine.setCoyoteNeuralActive === 'function') {
                this.coyote_engine.setCoyoteNeuralActive(true);
            }
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_delete_mode(id) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.deleteSavedMode(id);
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_toggle_lock(dimIdx) {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            ex.toggleLockDim(dimIdx);
            this.coyote_neural_sync_snapshot();
        },
        coyote_neural_apply_manual_sliders() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            const u = encodeCoyoteReadableParamsToCoordinate(this.coyote_neural_params || {});
            ex.recordTrial(u, 0.72, { source: 'manual_tweak' });
            this.coyote_neural_sync_snapshot();
            this.$nextTick(() => this.coyote_neural_draw_map());
        },
        coyote_neural_export() {
            const ex = this._getCoyoteNeuralExplorer();
            if (!ex) return;
            const data = ex.exportState();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `coyote_neural_is_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            this.coyote_neural_map_msg = 'Exported 14D Coyote iS profile';
        },
        async coyote_neural_import_file(ev) {
            const file = ev?.target?.files?.[0];
            const ex = this._getCoyoteNeuralExplorer();
            if (!file || !ex) return;
            try {
                const txt = await file.text();
                ex.importState(JSON.parse(txt));
                this.coyote_neural_map_msg = 'Imported 14D Coyote iS profile';
                this.coyote_neural_sync_snapshot();
                this.$nextTick(() => this.coyote_neural_draw_map());
            } catch (_) {
                this.coyote_neural_map_msg = 'Import failed: invalid JSON';
            } finally {
                if (ev.target) ev.target.value = '';
            }
        },
        coyote_neural_draw_map() {
            const canvas = this.$refs && this.$refs.coyoteNeuralMapCanvas;
            const ex = this._getCoyoteNeuralExplorer();
            if (!canvas || !ex || typeof ex.getProjection2D !== 'function') return;
            const proj = ex.getProjection2D(18);
            const ctx = canvas.getContext('2d');
            if (!ctx || !proj) return;
            const W = canvas.width;
            const H = canvas.height;
            ctx.fillStyle = '#090d18';
            ctx.fillRect(0, 0, W, H);
            const grid = proj.grid;
            const gSize = proj.gridSize || 18;
            if (Array.isArray(grid) && grid.length > 0) {
                const cw = W / gSize;
                const ch = H / gSize;
                for (let gy = 0; gy < gSize; gy++) {
                    for (let gx = 0; gx < gSize; gx++) {
                        const idx = gy * gSize + gx;
                        const val = Math.max(0, Math.min(1, Number(grid[idx]?.mean ?? grid[idx] ?? 0.35)));
                        const r = Math.round(14 + val * 52);
                        const g = Math.round(24 + val * 145);
                        const b = Math.round(52 + val * 165);
                        ctx.fillStyle = `rgb(${r},${g},${b})`;
                        ctx.fillRect(gx * cw, gy * ch, cw + 0.6, ch + 0.6);
                    }
                }
            }
            const toX = (x) => ((Math.max(-1, Math.min(1, Number(x) || 0)) + 1) / 2) * (W - 20) + 10;
            const toY = (y) => ((Math.max(-1, Math.min(1, Number(y) || 0)) + 1) / 2) * (H - 20) + 10;
            if (Array.isArray(proj.points)) {
                for (const pt of proj.points) {
                    ctx.beginPath();
                    ctx.arc(toX(pt.x), toY(pt.y), pt.bookmarked ? 4.5 : 3, 0, Math.PI * 2);
                    ctx.fillStyle = pt.bookmarked ? '#fbbf24' : (Number(pt.reward) >= 0.6 ? '#34d399' : '#94a3b8');
                    ctx.fill();
                }
            }
            if (proj.current) {
                const cx = toX(proj.current.x);
                const cy = toY(proj.current.y);
                ctx.beginPath();
                ctx.arc(cx, cy, 6.5, 0, Math.PI * 2);
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 2;
                ctx.stroke();
            }
        },
        coyote_update_selected_preset(presetId = null) {
            const targetId = presetId || this.coyote_selected_preset_id || this.coyote_active_preset_id;
            if (!targetId || !Array.isArray(this.user_coyote_presets)) return null;
            const idx = this.user_coyote_presets.findIndex(p => p && p.id === targetId);
            if (idx === -1) return null;
            const existing = this.user_coyote_presets[idx];
            const customTypedName = (this.new_coyote_preset_name || '').trim();
            const updated = {
                ...existing,
                name: customTypedName || existing.name,
                updatedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                settings: this.captureCurrentCoyotePresetSettings()
            };
            this.user_coyote_presets.splice(idx, 1, updated);
            this.coyote_selected_preset_id = updated.id;
            this.coyote_active_preset_id = updated.id;
            if (customTypedName) this.new_coyote_preset_name = '';
            this.coyote_preset_save_feedback_id = updated.id;
            if (this._coyotePresetSaveTimer) clearTimeout(this._coyotePresetSaveTimer);
            this._coyotePresetSaveTimer = setTimeout(() => {
                if (this.coyote_preset_save_feedback_id === updated.id) {
                    this.coyote_preset_save_feedback_id = null;
                }
            }, 1800);
            this.persistCoyotePresets();
            return updated;
        },
        coyote_save_preset(forceCreateNew = false) {
            const trimmedName = (this.new_coyote_preset_name || '').trim();
            if (!Array.isArray(this.user_coyote_presets)) {
                this.user_coyote_presets = [];
            }
            const currentCustom = this.activeUserCoyotePreset;
            if (!forceCreateNew && currentCustom && (!trimmedName || trimmedName === currentCustom.name)) {
                return this.coyote_update_selected_preset(currentCustom.id);
            }
            const name = trimmedName || `Coyote Preset ${this.user_coyote_presets.length + 1}`;
            const preset = {
                id: 'coyote_fx_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
                name,
                builtIn: false,
                createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                settings: this.captureCurrentCoyotePresetSettings()
            };
            this.user_coyote_presets.push(preset);
            this.coyote_selected_preset_id = preset.id;
            this.coyote_active_preset_id = preset.id;
            this.new_coyote_preset_name = '';
            this.coyote_preset_save_feedback_id = preset.id;
            if (this._coyotePresetSaveTimer) clearTimeout(this._coyotePresetSaveTimer);
            this._coyotePresetSaveTimer = setTimeout(() => {
                if (this.coyote_preset_save_feedback_id === preset.id) {
                    this.coyote_preset_save_feedback_id = null;
                }
            }, 1800);
            this.persistCoyotePresets();
            return preset;
        },
        coyote_delete_selected_preset(presetId = null) {
            const targetId = presetId || (this.activeUserCoyotePreset && this.activeUserCoyotePreset.id);
            if (!targetId || !Array.isArray(this.user_coyote_presets)) return;
            this.user_coyote_presets = this.user_coyote_presets.filter(p => p && p.id !== targetId);
            if (this.coyote_selected_preset_id === targetId || this.coyote_active_preset_id === targetId) {
                this.coyote_selected_preset_id = DEFAULT_COYOTE_PRESET_ID;
                this.coyote_active_preset_id = DEFAULT_COYOTE_PRESET_ID;
                this.coyote_apply_selected_preset();
            }
            this.persistCoyotePresets();
        },
        minimizeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                window.hypnostationWindow.minimize();
            }
        },
        async maximizeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                this.isWindowMaximized = await window.hypnostationWindow.maximize();
            }
        },
        closeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                window.hypnostationWindow.close();
            }
        },

        // =========================================================================
        // SECTION 8.1 & 8.2: LAB TEST UTILITIES & OPT-IN SESSION TELEMETRY
        // =========================================================================
        _initLabAndTelemetryState() {
            const rec = this.coyote_engine && typeof this.coyote_engine.getSessionTelemetryRecorder === 'function'
                ? this.coyote_engine.getSessionTelemetryRecorder()
                : getSharedFocStimTelemetryRecorder();
            this.telem_opt_in = Boolean(rec.enabled);
            this.lab_results = rec.loadLabResults();
            this._syncLiveTelemetryCounters();
            this.telem_refresh_sessions();
            const pending = rec.getPendingRatingSession();
            if (pending && !this.embedded) {
                this._openRatingCardForSession(pending);
            }
            const ne = this.coyote_engine?.neuralExplorer;
            if (ne) {
                try { this._neuralStateUnsub?.(); } catch (_) {}
                try { this._neuralEventUnsub?.(); } catch (_) {}
                this._neuralStateUnsub = ne.addStateListener((snap) => this._applyNeuralSnapshot(snap));
                this._neuralEventUnsub = ne.addEventListener((ev) => {
                    if (ev?.message) this.neural_event_msg = ev.message;
                });
                ne.setLabPrior(this.lab_results);
                ne.loadState().then(() => {
                    this._syncNeuralFromExplorer();
                    this.$nextTick(() => this._scheduleNeuralMapDraw());
                }).catch(() => {});
            }
        },
        _applyNeuralSnapshot(snap) {
            if (!snap) return;
            this.neural_mode = snap.mode || 'off';
            this.neural_readiness = snap.readiness || this.neural_readiness;
            this.neural_config = snap.config || this.neural_config;
            this.neural_params = snap.readableParams || this.neural_params;
            if (snap.perceptualNiche !== undefined) this.neural_perceptual_niche = snap.perceptualNiche;
            this.neural_prediction = snap.prediction || this.neural_prediction;
            this.neural_active_point = snap.activePoint || null;
            this.neural_train_stats = snap.lastTrainStats || this.neural_train_stats;
            this._neuralProjection = snap.projection2D || this._neuralProjection || { points: [], current: null, trail: [] };
            if (snap.currentProj) {
                this._neuralProjection = { ...this._neuralProjection, current: snap.currentProj };
            }
            if (snap.qdAtlas !== undefined) this.neural_qd_atlas = snap.qdAtlas;
            if (Array.isArray(snap.ardRelevance)) {
                this.neural_ard_top = snap.ardRelevance.slice(0, 5).map(item => ({
                    ...item,
                    label: SENSATION_SPACE_DIMS[item.idx]?.label || `Dim ${item.idx}`
                }));
            }
            if (snap.gpuInfo) this.neural_gpu_info = snap.gpuInfo;
            if (snap.svgdParticlesProj) this._neuralSvgdProj = snap.svgdParticlesProj;
            if (snap.geodesicProj) this._neuralGeodesicProj = snap.geodesicProj;
            if (snap.geodesicBridgeMode) this.neural_geodesic_mode = snap.geodesicBridgeMode;
            if (snap.smartPacing !== undefined) this.neural_smart_pacing = snap.smartPacing;
            if (Array.isArray(snap.savedModes)) this.neural_saved_modes = snap.savedModes;
            if (snap.activeSavedModeId !== undefined) this.neural_active_saved_mode_id = snap.activeSavedModeId;
            if (snap.hasUnsavedSavedModeEdits !== undefined) this.neural_has_unsaved_mode_edits = Boolean(snap.hasUnsavedSavedModeEdits);
            if (snap.canBrowsePrev !== undefined) this.neural_can_browse_prev = Boolean(snap.canBrowsePrev);
            if (snap.browseStep !== undefined) this.neural_browse_step = Number(snap.browseStep) || 0;
            if (snap.exploreTrialCount !== undefined) this.neural_explore_trial_count = Number(snap.exploreTrialCount) || 0;
            if (snap.duelCount !== undefined) this.neural_duel_count = Number(snap.duelCount) || 0;
            if (snap.canUndo !== undefined) this.neural_can_undo = Boolean(snap.canUndo);
            if (snap.undoLabel !== undefined) this.neural_undo_label = snap.undoLabel || '';
            if (snap.duelState !== undefined) {
                this.neural_duel_state = snap.duelState;
                this._neuralDuelProj = snap.duelState
                    ? { projA: snap.duelState.projA, projB: snap.duelState.projB, activeSlot: snap.duelState.activeSlot }
                    : null;
            }
            if (snap.sweepState !== undefined) {
                this.neural_sweep_state = snap.sweepState;
                this._neuralSweepProj = snap.sweepState
                    ? { projCurve: snap.sweepState.projCurve || [], projCur: snap.sweepState.projCur || null }
                    : null;
            }
            if (snap.contourMap !== undefined && snap.contourMap !== this._neuralContourMap) {
                this._neuralContourMap = snap.contourMap;
                this._neuralContourCanvas = null;
                if (snap.contourMap && snap.contourMap.rgba && typeof document !== 'undefined') {
                    const cc = document.createElement('canvas');
                    cc.width = snap.contourMap.width;
                    cc.height = snap.contourMap.height;
                    const cctx = cc.getContext('2d');
                    if (cctx) {
                        const img = cctx.createImageData(cc.width, cc.height);
                        img.data.set(snap.contourMap.rgba);
                        cctx.putImageData(img, 0, 0);
                        this._neuralContourCanvas = cc;
                    }
                }
            }
            this._neuralStaticMapDirty = true;
            this.neural_busy = Boolean(snap.busyTraining);
            if (snap.lastEventMessage) this.neural_event_msg = snap.lastEventMessage;
            if (this.active_studio_tab === 'neural') {
                this._scheduleNeuralMapDraw();
            }
        },
        _syncNeuralFromExplorer() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            this._applyNeuralSnapshot(ne.getStatusSnapshot(Date.now()));
        },
        async neural_set_mode(mode) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            await ne.setMode(mode, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_duel_select(slot) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.selectDuelSlot !== 'function') return;
            ne.selectDuelSlot(slot, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_duel_toggle() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.toggleDuelSlot !== 'function') return;
            ne.toggleDuelSlot(Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_duel_vote(verdict) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.submitDuelVerdict !== 'function') return;
            const lessSting = Boolean(this.neural_duel_less_sting);
            this.neural_duel_less_sting = false;
            await ne.submitDuelVerdict(verdict, { lessSting }, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_duel_reroll() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.rerollDuelPair !== 'function') return;
            await ne.rerollDuelPair(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_sweep_scrub(s) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.setRidgeSweepPosition !== 'function') return;
            const nowMs = Date.now();
            ne.setRidgeSweepPosition(Number(s), nowMs, { pauseAutoPlay: true, silent: true });
            const snap = ne.getLightUiSnapshot(nowMs);
            if (snap) {
                this.neural_sweep_state = snap.sweepState || null;
                this._neuralSweepProj = snap.sweepState
                    ? { projCurve: snap.sweepState.projCurve || [], projCur: snap.sweepState.projCur || null }
                    : null;
                this.neural_params = snap.readableParams || this.neural_params;
                this.neural_perceptual_niche = snap.perceptualNiche || null;
                this.neural_prediction = snap.prediction || this.neural_prediction;
                if (snap.currentProj) {
                    if (!this._neuralProjection) this._neuralProjection = { points: [], current: null, trail: [] };
                    this._neuralProjection.current = snap.currentProj;
                }
                this._scheduleNeuralMapDraw();
            }
        },
        neural_sweep_nudge(delta) {
            const cur = Number(this.neural_sweep_state?.s ?? 0.5);
            const next = Math.max(0, Math.min(1, cur + Number(delta || 0)));
            this.neural_sweep_scrub(next);
        },
        neural_sweep_toggle_play() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.setRidgeSweepAutoPlay !== 'function') return;
            const playing = Boolean(this.neural_sweep_state?.autoPlay && !this.neural_sweep_state?.paused);
            ne.setRidgeSweepAutoPlay(!playing, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_sweep_set_duration(sec) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.setRidgeSweepDuration !== 'function') return;
            ne.setRidgeSweepDuration(Number(sec), Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_sweep_set_breath_mode(mode) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.setRidgeSweepBreathMode !== 'function') return;
            ne.setRidgeSweepBreathMode(mode, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_sweep_stamp(saveMode = false) {
            if (this.neural_busy) return;
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.stampRidgeSweepPeak !== 'function') return;
            await ne.stampRidgeSweepPeak({ saveMode: Boolean(saveMode), sweetSpot: Boolean(saveMode) }, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_sweep_reroll(lineType = 'auto') {
            if (this.neural_busy) return;
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.rerollRidgeSweep !== 'function') return;
            await ne.rerollRidgeSweep({ lineType }, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_dislike_current(sharp = true) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.recordDislike !== 'function') return;
            await ne.recordDislike({ sharp }, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_undo_last() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.undoLastAction !== 'function') return;
            await ne.undoLastAction(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_is_dim_locked(dimIdx) {
            return Boolean(this.neural_config?.lockedDims && this.neural_config.lockedDims[dimIdx] !== undefined);
        },
        neural_is_group_locked(groupKey) {
            const groups = {
                v0: [0, 1, 2, 3, 4, 5, 22],
                v1: [6, 7, 8, 9, 10, 11, 21],
                v2: [12, 13, 14, 15],
                field: [16, 17, 18, 19, 20, 23, 24],
                anatomy: [4, 10, 15, 20]
            };
            const dims = groups[groupKey];
            if (!dims || !this.neural_config?.lockedDims) return false;
            return dims.every(d => this.neural_config.lockedDims[d] !== undefined);
        },
        neural_toggle_lock_dim(dimIdx) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.toggleLockDimension !== 'function') return;
            ne.toggleLockDimension(dimIdx, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_toggle_lock_group(groupKey) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.toggleLockGroup !== 'function') return;
            ne.toggleLockGroup(groupKey, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_clear_locks() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.clearAllLocks !== 'function') return;
            ne.clearAllLocks(Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_refine_saved_mode(modeId) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.startRefineDuel !== 'function') return;
            const entry = ne.getSavedModeById(modeId);
            if (!entry) return;
            await ne.startRefineDuel(entry.u, entry.name, 0.14, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_refine_current_sculpted() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.startRefineDuel !== 'function') return;
            this._normalizeNeuralManualParams();
            const u = ne.setManualParams(this.neural_params, Date.now());
            await ne.startRefineDuel(u, 'Sculpted Sensation', 0.14, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_exit_refine_duel() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.exitRefineDuel !== 'function') return;
            ne.exitRefineDuel(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_update_saved_mode(modeId = null) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.updateSavedMode !== 'function') return;
            this._normalizeNeuralManualParams();
            ne.setManualParams(this.neural_params, Date.now());
            ne.updateSavedMode(modeId || this.neural_active_saved_mode_id, null, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_pull_current_mode() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.loadBuiltInModeToSculptor !== 'function') return;
            const modeId = String(this.coyote_receptor_mode || '').startsWith('neural_custom_')
                ? 'krause_harmonic_tide'
                : (this.coyote_receptor_mode || 'krause_harmonic_tide');
            ne.loadBuiltInModeToSculptor(modeId, this.focstim_spatial_mode || 'split_zone_ping_pong', {
                ellip: this.focstim_carrier_ellip,
                scrotumBCap: this.focstim_scrotum_b_cap,
                jitterEn: this.coyote_stochastic_resonance
            }, Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_audition_niche(cellIdx) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.auditionNicheCell !== 'function') return;
            await ne.auditionNicheCell(cellIdx, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_export_profile() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || typeof ne.exportProfileObject !== 'function') return;
            const payload = ne.exportProfileObject();
            const jsonText = JSON.stringify(payload, null, 2);
            if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
                const blob = new Blob([jsonText], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                const day = new Date().toISOString().slice(0, 10);
                a.href = url;
                a.download = `focstim_neural_is_profile_${day}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 1500);
                this.neural_event_msg = `📤 Exported Neural iS profile (${payload.trials.length} trials, ${payload.duelPairs.length} duels, ${payload.savedModes.length} modes).`;
            }
            return payload;
        },
        neural_trigger_import_profile() {
            const inp = this.$refs.neuralImportInput;
            if (inp && typeof inp.click === 'function') {
                inp.value = '';
                inp.click();
            }
        },
        async neural_on_import_profile_file(ev) {
            const file = ev?.target?.files?.[0];
            if (!file) return;
            try {
                const text = await file.text();
                const parsed = JSON.parse(text);
                this._initCoyoteEngine();
                const ne = this.coyote_engine?.neuralExplorer;
                if (!ne || typeof ne.importProfileObject !== 'function') return;
                const res = await ne.importProfileObject(parsed, { mergeSavedModes: false });
                if (!res?.ok) {
                    this.neural_event_msg = `Import failed: ${res?.error || 'invalid JSON'}`;
                }
                this._syncNeuralFromExplorer();
                this.$nextTick(() => this._scheduleNeuralMapDraw());
            } catch (err) {
                this.neural_event_msg = `Import failed: ${err?.message || 'could not read file'}`;
            }
        },
        async neural_simulate_short_click() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            if (!ne.isActive()) await ne.setMode('explore', Date.now());
            await ne.handleShortClickNext(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_simulate_double_click() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || !ne.isActive()) return;
            ne.handleDoubleClickSweetSpot(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_browse_prev() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            ne.handleBrowsePrev(Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_save_current_mode() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            this._normalizeNeuralManualParams();
            const customName = String(this.neural_save_mode_name || '').trim();
            ne.saveCurrentAsMode({
                name: customName,
                source: ne.mode !== 'off' ? ne.mode : 'sculpted',
                autoFromSweetSpot: false,
                nowMs: Date.now()
            });
            this.neural_save_mode_name = '';
            this._syncNeuralFromExplorer();
        },
        async neural_play_saved_mode(modeId) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne || !ne.getSavedModeById(modeId)) return;
            if (ne.isActive()) {
                await ne.setMode('off', Date.now());
            }
            await this.coyote_select_receptor_mode(modeId);
            const saved = ne.getSavedModeById(modeId);
            if (saved) {
                this.neural_event_msg = `▶ Playing saved mode "${saved.name}".`;
            }
            this._syncNeuralFromExplorer();
        },
        neural_start_rename_mode(mode) {
            if (!mode) return;
            this.neural_editing_mode_id = mode.id;
            this.neural_editing_mode_name = mode.name || '';
        },
        neural_commit_rename_mode() {
            const id = this.neural_editing_mode_id;
            const nextName = String(this.neural_editing_mode_name || '').trim();
            this.neural_editing_mode_id = null;
            this.neural_editing_mode_name = '';
            if (!id || !nextName) return;
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            ne.renameSavedMode(id, nextName, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_cancel_rename_mode() {
            this.neural_editing_mode_id = null;
            this.neural_editing_mode_name = '';
        },
        neural_delete_saved_mode(modeId) {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            if (this.neural_editing_mode_id === modeId) this.neural_cancel_rename_mode();
            const wasActiveReceptor = (this.coyote_receptor_mode === modeId);
            ne.deleteSavedMode(modeId, Date.now());
            if (Array.isArray(this.coyote_pattern_rotation_pool) && this.coyote_pattern_rotation_pool.includes(modeId)) {
                const nextPool = this.coyote_pattern_rotation_pool.filter(id => id !== modeId);
                this.coyote_pattern_rotation_pool = this.coyote_engine.setPatternRotationPool(nextPool.length > 0 ? nextPool : ['krause_harmonic_tide']);
            }
            if (wasActiveReceptor) {
                this.coyote_select_receptor_mode('krause_harmonic_tide');
            } else {
                this._syncNeuralFromExplorer();
            }
        },
        async neural_pretrain_telemetry() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            const rec = this.coyote_engine?.getSessionTelemetryRecorder();
            if (!ne || !rec) return;
            await ne.pretrainFromTelemetry(rec);
            this._syncNeuralFromExplorer();
        },
        async neural_retrain_explore_only() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            const rec = this.coyote_engine?.getSessionTelemetryRecorder();
            if (!ne || typeof ne.retrainExploreOnly !== 'function') return;
            await ne.retrainExploreOnly(rec, { includeFeelLab: false });
            this._syncNeuralFromExplorer();
        },
        async neural_save_model() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            const res = await ne.saveState();
            this.neural_event_msg = res?.ok ? 'Neural iS model & trials saved.' : 'Save failed.';
        },
        async neural_reset_model() {
            if (this._neuralResetConfirmTimer) {
                clearTimeout(this._neuralResetConfirmTimer);
                this._neuralResetConfirmTimer = null;
            }
            this.neural_confirm_reset = false;
            this._neuralContourCanvas = null;
            this._neuralContourMap = null;
            this._neuralStaticMapDirty = true;
            this._neuralProjection = { points: [], current: null, trail: [] };
            this._neuralSvgdProj = [];
            this._neuralGeodesicProj = [];
            this._neuralSweepProj = null;
            this.neural_sweep_state = null;
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            await ne.resetModel();
            this._syncNeuralFromExplorer();
            this.$nextTick(() => this._scheduleNeuralMapDraw());
        },
        neural_request_reset() {
            this.neural_confirm_reset = true;
            if (this._neuralResetConfirmTimer) clearTimeout(this._neuralResetConfirmTimer);
            this._neuralResetConfirmTimer = setTimeout(() => {
                this.neural_confirm_reset = false;
                this._neuralResetConfirmTimer = null;
            }, 5000);
        },
        neural_cancel_reset() {
            this.neural_confirm_reset = false;
            if (this._neuralResetConfirmTimer) {
                clearTimeout(this._neuralResetConfirmTimer);
                this._neuralResetConfirmTimer = null;
            }
        },
        _normalizeNeuralManualParams() {
            if (this.neural_params?.v0) {
                const w = Number(this.neural_params.v0.width) || 5.0;
                const rr = Number(this.neural_params.v0.riseRatio) || 0.35;
                this.neural_params.v0.rise = Math.round(Math.max(1.25, Math.min(w * 0.5, w * rr)) * 100) / 100;
            }
            if (this.neural_params?.v1?.fillLock && !(Number(this.neural_params.v1.fills) >= 1)) {
                this.neural_params.v1.fills = 1;
            }
        },
        neural_apply_manual_sliders() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            this._normalizeNeuralManualParams();
            ne.setManualParams(this.neural_params, Date.now());
            this._syncNeuralFromExplorer();
        },
        neural_save_sculpted() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            this._normalizeNeuralManualParams();
            ne.setManualParams(this.neural_params, Date.now());
            ne.saveManualSweetSpot(Date.now());
            this._syncNeuralFromExplorer();
        },
        async neural_update_config() {
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            if (typeof ne.updateConfig === 'function') {
                await ne.updateConfig(this.neural_config, Date.now());
            } else {
                ne.config = { ...ne.config, ...this.neural_config };
                ne.saveState().catch(() => {});
            }
            this._syncNeuralFromExplorer();
        },
        _findNeuralMapHit(ev) {
            const canvas = this.$refs.neuralMapCanvas;
            const tr = this._neuralMapTransform;
            if (!canvas || !tr || !ev) return null;
            const rect = canvas.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) return null;
            const cx = (ev.clientX - rect.left) * (canvas.width / rect.width);
            const cy = (ev.clientY - rect.top) * (canvas.height / rect.height);
            let best = null;
            let bestD2 = 12 * 12;
            for (const ht of (this._neuralMapHitTargets || [])) {
                const dx = cx - ht.px;
                const dy = cy - ht.py;
                const d2 = dx * dx + dy * dy;
                if (d2 < bestD2) {
                    bestD2 = d2;
                    best = ht;
                }
            }
            const mapX = tr.minX + ((cx - tr.pad) / Math.max(1, tr.w - 2 * tr.pad)) * tr.spanX;
            const mapY = tr.minY + ((tr.h - tr.pad - cy) / Math.max(1, tr.h - 2 * tr.pad)) * tr.spanY;
            return { hit: best, mapX, mapY };
        },
        neural_on_map_hover(ev) {
            const res = this._findNeuralMapHit(ev);
            if (!res) {
                this.neural_map_hover_tip = '';
                return;
            }
            if (res.hit) {
                this.neural_map_hover_tip = res.hit.label;
            } else if (this._neuralProjection?.basis && !this._neuralProjection.basis.fallback) {
                this.neural_map_hover_tip = 'Click anywhere on the iS contour to audition that 25D region.';
            } else {
                this.neural_map_hover_tip = '';
            }
        },
        async neural_on_map_click(ev) {
            const res = this._findNeuralMapHit(ev);
            if (!res) return;
            this._initCoyoteEngine();
            const ne = this.coyote_engine?.neuralExplorer;
            if (!ne) return;
            if (res.hit?.duelSlot && this.neural_mode === 'duel') {
                this.neural_duel_select(res.hit.duelSlot);
                return;
            }
            if (Array.isArray(res.hit?.u)) {
                await ne.auditionCoordinate(res.hit.u, { label: res.hit.shortLabel || res.hit.label }, Date.now());
                this._syncNeuralFromExplorer();
                return;
            }
            if (typeof ne.lift2DMapPointToCoordinate === 'function') {
                const liftedU = ne.lift2DMapPointToCoordinate(res.mapX, res.mapY);
                if (liftedU) {
                    await ne.auditionCoordinate(liftedU, { label: 'Map Contour Point' }, Date.now());
                    this._syncNeuralFromExplorer();
                }
            }
        },
        _scheduleNeuralMapDraw() {
            if (typeof requestAnimationFrame !== 'function') {
                this.neural_draw_map();
                return;
            }
            if (this._neuralDrawRafId) return;
            this._neuralDrawRafId = requestAnimationFrame(() => {
                this._neuralDrawRafId = null;
                this.neural_draw_map();
            });
        },
        neural_draw_map() {
            const canvas = this.$refs.neuralMapCanvas;
            if (!canvas || typeof canvas.getContext !== 'function') return;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            const w = canvas.width;
            const h = canvas.height;

            const proj = this._neuralProjection || { points: [], current: null, trail: [] };
            const duelPts = (this.neural_mode === 'duel' && !this.neural_duel_blind && this._neuralDuelProj)
                ? [this._neuralDuelProj.projA, this._neuralDuelProj.projB].filter(Boolean)
                : [];
            const sweepPts = (this.neural_mode === 'sweep' && Array.isArray(this._neuralSweepProj?.projCurve))
                ? this._neuralSweepProj.projCurve
                : [];
            const allPts = [
                ...(proj.points || []),
                ...(proj.trail || []),
                ...(proj.current ? [proj.current] : []),
                ...(this._neuralSvgdProj || []),
                ...(this._neuralGeodesicProj || []),
                ...duelPts,
                ...sweepPts
            ].filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
            if (allPts.length === 0) {
                this._neuralMapTransform = null;
                this._neuralMapHitTargets = [];
                ctx.clearRect(0, 0, w, h);
                ctx.fillStyle = '#090f1d';
                ctx.fillRect(0, 0, w, h);
                ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
                ctx.lineWidth = 1;
                for (let gx = 40; gx < w; gx += 40) {
                    ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
                }
                for (let gy = 40; gy < h; gy += 40) {
                    ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
                }
                ctx.fillStyle = '#64748b';
                ctx.font = '12px sans-serif';
                ctx.textAlign = 'center';
                ctx.fillText('Pre-train from Telemetry or start Knob Explorer to map Ideal Sensation Space (iS)', w / 2, h / 2);
                return;
            }

            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of allPts) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }
            const spanX = Math.max(0.2, maxX - minX);
            const spanY = Math.max(0.2, maxY - minY);
            const pad = 22;
            const toPx = (pt) => ({
                px: pad + ((pt.x - minX) / spanX) * (w - 2 * pad),
                py: h - pad - ((pt.y - minY) / spanY) * (h - 2 * pad)
            });
            this._neuralMapTransform = { minX, spanX, minY, spanY, pad, w, h };
            const hitTargets = [];
            for (const sp of (this._neuralSvgdProj || [])) {
                if (!sp || !Array.isArray(sp.u)) continue;
                const { px, py } = toPx(sp);
                hitTargets.push({
                    px,
                    py,
                    u: sp.u,
                    shortLabel: `SVGD Peak #${(sp.idx ?? 0) + 1}`,
                    label: `✨ SVGD Peak #${(sp.idx ?? 0) + 1} — Click to audition`
                });
            }
            for (const p of (proj.points || [])) {
                if (!p || !Array.isArray(p.u)) continue;
                const { px, py } = toPx(p);
                const kind = p.bookmarked ? '★ Sweet Spot' : (p.isRecoil ? '⚠ Recoil' : (p.source === 'duel_pseudo' ? '⚔️ Duel Point' : 'Trial'));
                hitTargets.push({
                    px,
                    py,
                    u: p.u,
                    shortLabel: kind,
                    label: `${kind} (r=${Number(p.reward || 0).toFixed(2)}) — Click to audition`
                });
            }
            if (this.neural_mode === 'duel' && !this.neural_duel_blind && this._neuralDuelProj?.projA && this._neuralDuelProj?.projB) {
                const pa = toPx(this._neuralDuelProj.projA);
                const pb = toPx(this._neuralDuelProj.projB);
                hitTargets.unshift(
                    { px: pb.px, py: pb.py, duelSlot: 'B', label: '⚔️ Duel Pattern B — Click to switch to B' },
                    { px: pa.px, py: pa.py, duelSlot: 'A', label: '⚔️ Duel Pattern A — Click to switch to A' }
                );
            }
            this._neuralMapHitTargets = hitTargets;

            const meta = this._neuralStaticMapMeta;
            const boundsChanged = !meta || meta.w !== w || meta.h !== h
                || Math.abs(meta.minX - minX) > 1e-4 || Math.abs(meta.maxX - maxX) > 1e-4
                || Math.abs(meta.minY - minY) > 1e-4 || Math.abs(meta.maxY - maxY) > 1e-4;

            if (typeof document !== 'undefined' && (!this._neuralStaticMapCanvas || this._neuralStaticMapDirty || boundsChanged)) {
                if (!this._neuralStaticMapCanvas) this._neuralStaticMapCanvas = document.createElement('canvas');
                const sc = this._neuralStaticMapCanvas;
                sc.width = w;
                sc.height = h;
                const sctx = sc.getContext('2d');
                if (sctx) {
                    sctx.clearRect(0, 0, w, h);
                    sctx.fillStyle = '#090f1d';
                    sctx.fillRect(0, 0, w, h);

                    sctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
                    sctx.lineWidth = 1;
                    for (let gx = 40; gx < w; gx += 40) {
                        sctx.beginPath(); sctx.moveTo(gx, 0); sctx.lineTo(gx, h); sctx.stroke();
                    }
                    for (let gy = 40; gy < h; gy += 40) {
                        sctx.beginPath(); sctx.moveTo(0, gy); sctx.lineTo(w, gy); sctx.stroke();
                    }

                    if (this._neuralContourCanvas && this._neuralContourMap) {
                        const cm = this._neuralContourMap;
                        const tl = toPx({ x: cm.minX, y: cm.maxY });
                        const br = toPx({ x: cm.maxX, y: cm.minY });
                        sctx.save();
                        sctx.imageSmoothingEnabled = true;
                        sctx.drawImage(this._neuralContourCanvas, tl.px, tl.py, Math.max(1, br.px - tl.px), Math.max(1, br.py - tl.py));
                        sctx.restore();
                    } else {
                        if (!this._neuralGlowSprite) {
                            const sp = document.createElement('canvas');
                            sp.width = 52;
                            sp.height = 52;
                            const gctx = sp.getContext('2d');
                            const grad = gctx.createRadialGradient(26, 26, 1, 26, 26, 26);
                            grad.addColorStop(0, 'rgba(16, 185, 129, 0.16)');
                            grad.addColorStop(1, 'rgba(16, 185, 129, 0)');
                            gctx.fillStyle = grad;
                            gctx.fillRect(0, 0, 52, 52);
                            this._neuralGlowSprite = sp;
                        }
                        for (const p of (proj.points || [])) {
                            if ((p.reward || 0) >= 0.7 && (p.aversion || 0) < 0.25) {
                                const { px, py } = toPx(p);
                                sctx.drawImage(this._neuralGlowSprite, px - 26, py - 26);
                            }
                        }
                    }

                    for (const sp of (this._neuralSvgdProj || [])) {
                        const { px, py } = toPx(sp);
                        sctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
                        sctx.lineWidth = 1.2;
                        sctx.beginPath();
                        sctx.arc(px, py, 3.6, 0, Math.PI * 2);
                        sctx.stroke();
                    }

                    for (const p of (proj.points || [])) {
                        const { px, py } = toPx(p);
                        const isGenuineRecoil = Boolean(p.isRecoil || (p.recoilCount || 0) > 0 || ((p.aversion || 0) >= 0.98 && !p.quickSkip));
                        if (isGenuineRecoil) {
                            sctx.strokeStyle = '#f87171';
                            sctx.lineWidth = 1.6;
                            sctx.beginPath();
                            sctx.moveTo(px - 3.5, py - 3.5); sctx.lineTo(px + 3.5, py + 3.5);
                            sctx.moveTo(px + 3.5, py - 3.5); sctx.lineTo(px - 3.5, py + 3.5);
                            sctx.stroke();
                        } else if (p.bookmarked) {
                            sctx.fillStyle = '#facc15';
                            sctx.beginPath();
                            sctx.arc(px, py, 4.2, 0, Math.PI * 2);
                            sctx.fill();
                            sctx.strokeStyle = '#fef08a';
                            sctx.lineWidth = 1;
                            sctx.stroke();
                        } else {
                            const t = Math.max(0, Math.min(1, ((p.reward || 0) + 0.5) / 2.0));
                            const r = Math.round(90 + 160 * (1 - t));
                            const g = Math.round(110 + 135 * t);
                            const b = Math.round(180 - 70 * t);
                            sctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.78)`;
                            sctx.beginPath();
                            sctx.arc(px, py, 3.0, 0, Math.PI * 2);
                            sctx.fill();
                        }
                    }
                    this._neuralStaticMapDirty = false;
                    this._neuralStaticMapMeta = { w, h, minX, maxX, minY, maxY };
                }
            }

            if (this._neuralStaticMapCanvas) {
                ctx.drawImage(this._neuralStaticMapCanvas, 0, 0);
            }

            if (Array.isArray(proj.trail) && proj.trail.length > 1) {
                ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
                ctx.lineWidth = 1.8;
                ctx.beginPath();
                proj.trail.forEach((tp, idx) => {
                    const { px, py } = toPx(tp);
                    if (idx === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                });
                ctx.stroke();
            }

            if (Array.isArray(this._neuralGeodesicProj) && this._neuralGeodesicProj.length > 1) {
                ctx.save();
                ctx.strokeStyle = 'rgba(250, 204, 21, 0.72)';
                ctx.lineWidth = 1.6;
                ctx.setLineDash([4, 3]);
                ctx.beginPath();
                this._neuralGeodesicProj.forEach((gpPt, idx) => {
                    const { px, py } = toPx(gpPt);
                    if (idx === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                });
                ctx.stroke();
                ctx.restore();
            }

            if (this.neural_mode === 'sweep' && Array.isArray(this._neuralSweepProj?.projCurve) && this._neuralSweepProj.projCurve.length > 1) {
                const curve = this._neuralSweepProj.projCurve;
                ctx.save();
                ctx.strokeStyle = 'rgba(45, 212, 191, 0.85)';
                ctx.lineWidth = 2.4;
                ctx.beginPath();
                curve.forEach((pt, idx) => {
                    const { px, py } = toPx(pt);
                    if (idx === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                });
                ctx.stroke();
                for (const [epPt, lbl] of [[curve[0], 'A'], [curve[curve.length - 1], 'B']]) {
                    const { px, py } = toPx(epPt);
                    ctx.fillStyle = '#0f766e';
                    ctx.beginPath();
                    ctx.arc(px, py, 5.5, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.strokeStyle = '#99f6e4';
                    ctx.lineWidth = 1.2;
                    ctx.stroke();
                    ctx.fillStyle = '#f0fdfa';
                    ctx.font = 'bold 8px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(lbl, px, py + 0.5);
                }
                const curSweep = this._neuralSweepProj.projCur || proj.current;
                if (curSweep) {
                    const { px, py } = toPx(curSweep);
                    ctx.fillStyle = '#2dd4bf';
                    ctx.beginPath();
                    ctx.arc(px, py, 6.5, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.strokeStyle = '#ffffff';
                    ctx.lineWidth = 2;
                    ctx.stroke();
                }
                ctx.restore();
            } else if (this.neural_mode === 'duel' && !this.neural_duel_blind && this._neuralDuelProj?.projA && this._neuralDuelProj?.projB) {
                const pa = toPx(this._neuralDuelProj.projA);
                const pb = toPx(this._neuralDuelProj.projB);
                ctx.save();
                ctx.strokeStyle = 'rgba(167, 139, 250, 0.72)';
                ctx.lineWidth = 1.6;
                ctx.setLineDash([4, 3]);
                ctx.beginPath();
                ctx.moveTo(pa.px, pa.py);
                ctx.lineTo(pb.px, pb.py);
                ctx.stroke();
                ctx.setLineDash([]);
                for (const [pt, label, isAct] of [[pa, 'A', this._neuralDuelProj.activeSlot !== 'B'], [pb, 'B', this._neuralDuelProj.activeSlot === 'B']]) {
                    ctx.fillStyle = isAct ? '#a855f7' : 'rgba(124, 58, 237, 0.72)';
                    ctx.beginPath();
                    ctx.arc(pt.px, pt.py, isAct ? 8 : 6.5, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.strokeStyle = isAct ? '#ffffff' : '#ddd6fe';
                    ctx.lineWidth = isAct ? 2 : 1.2;
                    ctx.stroke();
                    ctx.fillStyle = '#ffffff';
                    ctx.font = 'bold 9px sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(label, pt.px, pt.py + 0.5);
                }
                ctx.restore();
            } else if (proj.current) {
                const { px, py } = toPx(proj.current);
                ctx.fillStyle = this.neural_mode === 'smart'
                    ? '#38bdf8'
                    : (this.neural_mode === 'browse_is' ? '#fbbf24' : (this.neural_mode === 'duel' ? '#a855f7' : (this.neural_mode === 'frontier' ? '#f472b6' : (this.neural_mode === 'sweep' ? '#2dd4bf' : '#34d399'))));
                ctx.beginPath();
                ctx.arc(px, py, 6, 0, Math.PI * 2);
                ctx.fill();
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 1.8;
                ctx.stroke();
            }
        },
        _syncLiveTelemetryCounters() {
            const rec = this.coyote_engine && typeof this.coyote_engine.getSessionTelemetryRecorder === 'function'
                ? this.coyote_engine.getSessionTelemetryRecorder()
                : getSharedFocStimTelemetryRecorder();
            const isRec = rec.isRecording();
            this.telem_recording = isRec;
            this.telem_persist_error = rec.lastPersistError || '';
            if (isRec && rec._session) {
                this.telem_live_sec = Math.max(0, Math.round((Date.now() - rec._session.startedAtMs) / 1000));
                this.telem_live_samples = rec._session.samples.length;
                this.telem_live_recoils = rec._session.recoils.length;
                this.telem_live_bookmarks = rec._session.bookmarks.length;
            } else {
                this.telem_live_sec = 0;
                this.telem_live_samples = 0;
                this.telem_live_recoils = 0;
                this.telem_live_bookmarks = 0;
            }
        },
        telem_toggle_opt_in(ev = null) {
            this._initCoyoteEngine();
            const desired = (ev && ev.target && typeof ev.target.checked === 'boolean')
                ? ev.target.checked
                : Boolean(this.telem_opt_in);
            const rec = this.coyote_engine.getSessionTelemetryRecorder();
            this.telem_opt_in = this.coyote_engine.setTelemetryRecordingEnabled(desired);
            this._syncLiveTelemetryCounters();
            if (!this.telem_opt_in && !rec.isRecording()) {
                this.telem_refresh_sessions();
            }
        },
        focstim_bookmark_sweet_spot() {
            this._initCoyoteEngine();
            if (!this.coyote_engine || typeof this.coyote_engine.addSweetSpotBookmark !== 'function') return null;
            const bm = this.coyote_engine.addSweetSpotBookmark();
            this._syncLiveTelemetryCounters();
            if (bm) {
                this.telem_bookmark_toast = `★ Sweet-Spot Bookmarked (${bm.mode} @ ${bm.t}s)`;
            } else {
                const devLabel = this.hardware_backend === 'focstim_v4' ? 'FOC-Stim' : 'Coyote 3.0';
                this.telem_bookmark_toast = this.telem_opt_in
                    ? `Arm ${devLabel} first to record a Sweet-Spot Bookmark.`
                    : 'Enable Opt-In Telemetry (Lab & Telemetry tab) to save bookmarks.';
            }
            if (this._telemToastTimer) clearTimeout(this._telemToastTimer);
            this._telemToastTimer = setTimeout(() => { this.telem_bookmark_toast = ''; }, 3500);
            return bm;
        },
        _onTelemetrySessionFinished(completedSession) {
            this._syncLiveTelemetryCounters();
            this.telem_refresh_sessions();
            // Avoid popping a clipped/duplicate Rating Card inside the embedded Layout Editor sidebar;
            // the session remains pending so opening the Studio or clicking Lab & Telemetry surfaces it cleanly.
            if (this.embedded) return;
            if (completedSession && (completedSession.durationSec >= 5 || (completedSession.bookmarks && completedSession.bookmarks.length > 0))) {
                this._openRatingCardForSession(completedSession);
            }
        },
        _openRatingCardForSession(session) {
            if (!session || !session.id) return;
            this.telem_rating_session_id = session.id;
            this.telem_rating_summary = session.summary || null;
            this.telem_rating_pleasure = 0;
            this.telem_rating_climax = 0;
            this.telem_rating_tags = [];
            this.telem_rating_notes = '';
            this.telem_rating_open = true;
        },
        telem_toggle_rating_tag(tagId) {
            const idx = this.telem_rating_tags.indexOf(tagId);
            if (idx >= 0) this.telem_rating_tags.splice(idx, 1);
            else this.telem_rating_tags.push(tagId);
        },
        async telem_submit_rating() {
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            await rec.attachPostSessionRating(this.telem_rating_session_id, {
                pleasure: this.telem_rating_pleasure,
                climaxDepth: this.telem_rating_climax,
                tags: [...this.telem_rating_tags],
                notes: this.telem_rating_notes
            });
            this.telem_rating_open = false;
            this.telem_rating_session_id = null;
            await this.telem_refresh_sessions();
        },
        telem_skip_rating() {
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.clearPendingRatingSession();
            this.telem_rating_open = false;
            this.telem_rating_session_id = null;
        },
        async telem_refresh_sessions() {
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            try {
                this.telem_sessions = await rec.listSessions();
            } catch (_) {
                this.telem_sessions = [];
            }
        },
        async telem_inspect_session(sessionId) {
            if (this.telem_selected_session && this.telem_selected_session.id === sessionId) {
                this.telem_selected_session = null;
                return;
            }
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            this.telem_selected_session = await rec.loadSession(sessionId);
        },
        async telem_delete_session(sessionId) {
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            await rec.deleteSession(sessionId);
            if (this.telem_selected_session && this.telem_selected_session.id === sessionId) {
                this.telem_selected_session = null;
            }
            await this.telem_refresh_sessions();
        },
        async telem_open_folder() {
            if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.focstimOpenTelemetryFolder === 'function') {
                try {
                    const res = await window.electronAPI.focstimOpenTelemetryFolder();
                    if (res && !res.ok && res.error) {
                        this.telem_persist_error = `Open folder failed: ${res.error}`;
                    }
                } catch (err) {
                    this.telem_persist_error = `Open folder IPC unavailable (${err?.message || err}) — fully restart HypnoStation so Electron loads updated main.js/preload.cjs.`;
                }
            } else {
                this.telem_persist_error = 'Electron telemetry folder IPC unavailable — restart HypnoStation to load preload.cjs.';
            }
        },
        async telem_copy_selected_session() {
            if (!this.telem_selected_session) return;
            try {
                await navigator.clipboard.writeText(JSON.stringify(this.telem_selected_session, null, 2));
                this.lab_bc_msg = `Copied session ${this.telem_selected_session.id} JSON to clipboard.`;
            } catch (_) {
                this.lab_bc_msg = 'Clipboard unavailable.';
            }
        },
        telem_recall_bookmark(bm) {
            if (!bm) return;
            if (bm.mode) this.coyote_select_receptor_mode(bm.mode);
            if (bm.spatial) this.focstim_select_spatial_mode(bm.spatial);
            if (bm.character !== undefined) this.focstim_character = bm.character;
            if (bm.scrotumBCap !== undefined) this.focstim_scrotum_b_cap = bm.scrotumBCap;
            if (bm.centerBalance !== undefined) this.focstim_center_balance = bm.centerBalance;
            this.focstim_update_esp_settings();
            this.lab_bc_msg = `Recalled bookmark: ${bm.mode} (${bm.spatial || 'default'})`;
        },

        // --- Section 8.1.1: Guided 3-Pad Body Curve Wizard ---
        _labCurrentPadObj() {
            return (this.lab_bc_pads || BODY_CURVE_PADS).find(p => p.key === this.lab_bc_pad_key) || BODY_CURVE_PADS[0];
        },
        lab_bc_select_pad(padKey) {
            this.lab_bc_stop();
            this.lab_bc_pad_key = padKey;
            const p = this._labCurrentPadObj();
            this.lab_bc_ma_600 = p.defaultMa600;
            this.lab_bc_ma_1600 = p.defaultMa1600;
            this.lab_bc_actual_ma_600 = null;
            this.lab_bc_actual_ma_1600 = null;
            this.lab_bc_sweep_ref_ma = p.defaultMa600;
            this.lab_bc_sweep_hz = 650;
            this.lab_bc_sweep_clamped_ma = null;
            this.lab_bc_msg = '';
        },
        lab_bc_stop() {
            if (this._labBcTimer) { clearInterval(this._labBcTimer); this._labBcTimer = null; }
            if (this._labBcProbeTimer) { clearTimeout(this._labBcProbeTimer); this._labBcProbeTimer = null; }
            this._labBcLiveUpdater = null;
            this.lab_bc_playing = '';
            this.lab_bc_playing_label = '';
            this.lab_bc_sweep_clamped_ma = null;
            if (this.coyote_engine && typeof this.coyote_engine.setFocStimTestTone === 'function') {
                this.coyote_engine.setFocStimTestTone(0, 0, 50, 0);
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
            }
        },
        _labBcSampleDeliveredMa(slot) {
            if (!this.coyote_armed || !this.focstim_telemetry) return;
            const delivered = Number(this.focstim_telemetry.master_mA);
            if (!Number.isFinite(delivered) || delivered <= 0.5) return;
            const rounded = Number(delivered.toFixed(1));
            if (slot === 'tau600') this.lab_bc_actual_ma_600 = rounded;
            else if (slot === 'tau1600') this.lab_bc_actual_ma_1600 = rounded;
            else if (slot === 'midRef') this.lab_bc_actual_mid_ref_ma = rounded;
            else if (slot === 'midMatch') this.lab_bc_actual_mid_match_ma = rounded;
        },
        lab_bc_play_tau_alt() {
            this._initCoyoteEngine();
            this.lab_stop_all_tests();
            const padObj = this._labCurrentPadObj();
            this.lab_bc_actual_ma_600 = null;
            this.lab_bc_actual_ma_1600 = null;
            this._labBcAltHi = false;
            const scheduleProbe = () => {
                if (this._labBcProbeTimer) clearTimeout(this._labBcProbeTimer);
                const slot = this._labBcAltHi ? 'tau1600' : 'tau600';
                this._labBcProbeTimer = setTimeout(() => {
                    this._labBcSampleDeliveredMa(slot);
                }, 900);
            };
            const applyCurrent = () => {
                const hz = this._labBcAltHi ? 1600 : 600;
                const ma = this._labBcAltHi ? this.lab_bc_ma_1600 : this.lab_bc_ma_600;
                this.coyote_engine.setFocStimTestTone(hz, ma, 50, padObj.testPad);
                this.lab_bc_playing = 'tau_alt';
                this.lab_bc_playing_label = `${padObj.label} • ${hz} Hz (${Number(ma).toFixed(1)} mA)`;
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
                scheduleProbe();
            };
            const tick = () => {
                if (this.lab_bc_playing === 'tau_alt') {
                    this._labBcSampleDeliveredMa(this._labBcAltHi ? 'tau1600' : 'tau600');
                }
                this._labBcAltHi = !this._labBcAltHi;
                applyCurrent();
            };
            this._labBcLiveUpdater = () => {
                this.lab_bc_actual_ma_600 = null;
                this.lab_bc_actual_ma_1600 = null;
                applyCurrent();
            };
            tick();
            this._labBcTimer = setInterval(tick, 1500);
            if (!this.coyote_armed) this.lab_bc_msg = 'Arm FOC-Stim first to feel the alternating test tone.';
        },
        lab_bc_refresh_live_tone() {
            if (this.lab_bc_playing && typeof this._labBcLiveUpdater === 'function') {
                this._labBcLiveUpdater();
            } else {
                this.lab_bc_actual_ma_600 = null;
                this.lab_bc_actual_ma_1600 = null;
                this.lab_bc_actual_mid_ref_ma = null;
                this.lab_bc_actual_mid_match_ma = null;
            }
        },
        lab_bc_save_pad_tau(applyToEngine = true) {
            // Synchronously sample live hardware mA/ceil if Save is clicked within the 900 ms settle window
            if (this.lab_bc_playing === 'tau_alt' && this.coyote_armed && this.focstim_telemetry) {
                const liveCeil = Number(this.focstim_telemetry.ceil_mA);
                if (this._labBcAltHi) {
                    if (this.lab_bc_actual_ma_1600 === null && Number.isFinite(liveCeil) && liveCeil > 1 && liveCeil < Number(this.lab_bc_ma_1600) - 0.5) {
                        this.lab_bc_actual_ma_1600 = Number(liveCeil.toFixed(1));
                    } else if (this.lab_bc_actual_ma_1600 === null) {
                        this._labBcSampleDeliveredMa('tau1600');
                    }
                } else if (this.lab_bc_actual_ma_600 === null) {
                    if (Number.isFinite(liveCeil) && liveCeil > 1 && liveCeil < Number(this.lab_bc_ma_600) - 0.5) {
                        this.lab_bc_actual_ma_600 = Number(liveCeil.toFixed(1));
                    } else {
                        this._labBcSampleDeliveredMa('tau600');
                    }
                }
            }
            const tau = this.labBcTauEstimateUs;
            if (!tau) {
                this.lab_bc_msg = 'Adjust 1600 Hz Match > 600 Hz Ref until equal strength (needs valid 50–900 µs solution).';
                return;
            }
            const clampedNote = this.labBcTauClampWarning
                ? ` [solved from actual delivered ${this.labBcEffectiveMa600}/${this.labBcEffectiveMa1600} mA]`
                : '';
            this.lab_results.bodyCurve.tauByPad[this.lab_bc_pad_key] = tau;
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
            const combinedTau = combinePerPadChronaxieUs(this.lab_results.bodyCurve.tauByPad) || tau;
            const savedPads = ['A', 'B', 'C']
                .filter(k => Number.isFinite(Number(this.lab_results.bodyCurve.tauByPad[k])) && Number(this.lab_results.bodyCurve.tauByPad[k]) >= 50)
                .map(k => `${k}:${this.lab_results.bodyCurve.tauByPad[k]}`);
            if (applyToEngine) {
                this.focstim_tau_us = Math.max(50, Math.min(600, combinedTau));
                this.focstim_tau_pad = ['A', 'B', 'C'].map((k) => {
                    const v = Number(this.lab_results.bodyCurve.tauByPad[k]);
                    return (Number.isFinite(v) && v >= 50 && v <= 600) ? Math.round(v) : 0;
                });
                this.focstim_update_esp_settings();
            }
            this.lab_bc_msg = `Saved τ_${this.lab_bc_pad_key} = ${tau} µs${clampedNote}` +
                (applyToEngine ? ` → applied ${savedPads.length > 1 ? `combined τ = ${combinedTau} µs (${savedPads.join(', ')})` : `τ = ${combinedTau} µs`}; 700 Hz Q0 anchors preserved.` : '.');
            this.lab_bc_stop();
        },
        lab_bc_start_sting_sweep() {
            this._initCoyoteEngine();
            this.lab_stop_all_tests();
            const padObj = this._labCurrentPadObj();
            const tau = this.lab_results.bodyCurve.tauByPad[padObj.key] || this.focstim_tau_us || 355;
            this.lab_bc_sweep_hz = 650;
            this.lab_bc_sweep_clamped_ma = null;
            const tick = () => {
                const hz = Math.min(2000, this.lab_bc_sweep_hz);
                const ma = constantQ0CurrentMa(hz, 650, this.lab_bc_sweep_ref_ma, tau);
                const liveMa = Number(this.focstim_telemetry?.master_mA || 0);
                const isClamped = Boolean(this.coyote_armed && hz > 700 && liveMa > 1 && liveMa < ma - 0.8);
                this.lab_bc_sweep_clamped_ma = isClamped ? Number(liveMa.toFixed(1)) : null;
                this.coyote_engine.setFocStimTestTone(hz, ma, 50, padObj.testPad);
                this.lab_bc_playing = 'sting_sweep';
                this.lab_bc_playing_label = `${padObj.label} • ${hz} Hz @ ${ma} mA${isClamped ? ` (clamped ${liveMa.toFixed(1)} mA)` : ' (const Q0)'}`;
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
                this.lab_bc_sweep_hz = (this.lab_bc_sweep_hz >= 2000) ? 650 : (this.lab_bc_sweep_hz + 45);
            };
            tick();
            this._labBcTimer = setInterval(tick, 400);
            if (!this.coyote_armed) this.lab_bc_msg = 'Arm FOC-Stim first to run the constant-Q0 sting-floor sweep.';
        },
        lab_bc_mark_sting_free() {
            const hz = Math.round(Number(this.lab_bc_sweep_hz) || 1050);
            this.lab_results.bodyCurve.stingFloorHzByPad[this.lab_bc_pad_key] = hz;
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
            this.lab_bc_msg = `Marked Pad ${this.lab_bc_pad_key} sting-free carrier floor: ${hz} Hz.`;
            this.lab_bc_stop();
        },
        lab_bc_play_midpoint_alt() {
            this._initCoyoteEngine();
            this.lab_stop_all_tests();
            const tgt = (this.lab_bc_mid_targets || BODY_CURVE_MIDPOINT_TARGETS).find(t => t.id === this.lab_bc_mid_target) || BODY_CURVE_MIDPOINT_TARGETS[0];
            this.lab_bc_actual_mid_ref_ma = null;
            this.lab_bc_actual_mid_match_ma = null;
            this._labBcMidIsMid = false;
            const scheduleProbe = () => {
                if (this._labBcProbeTimer) clearTimeout(this._labBcProbeTimer);
                const slot = this._labBcMidIsMid ? 'midMatch' : 'midRef';
                this._labBcProbeTimer = setTimeout(() => {
                    this._labBcSampleDeliveredMa(slot);
                }, 900);
            };
            const applyCurrent = () => {
                const padCode = this._labBcMidIsMid ? tgt.midPad : tgt.refPad;
                const ma = this._labBcMidIsMid ? this.lab_bc_mid_match_ma : this.lab_bc_mid_ref_ma;
                const lbl = this._labBcMidIsMid ? tgt.midLabel : tgt.refLabel;
                this.coyote_engine.setFocStimTestTone(1000, ma, 50, padCode);
                this.lab_bc_playing = 'mid_alt';
                this.lab_bc_playing_label = `${lbl} • ${Number(ma).toFixed(1)} mA`;
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
                scheduleProbe();
            };
            const tick = () => {
                if (this.lab_bc_playing === 'mid_alt') {
                    this._labBcSampleDeliveredMa(this._labBcMidIsMid ? 'midMatch' : 'midRef');
                }
                this._labBcMidIsMid = !this._labBcMidIsMid;
                applyCurrent();
            };
            this._labBcLiveUpdater = () => {
                this.lab_bc_actual_mid_ref_ma = null;
                this.lab_bc_actual_mid_match_ma = null;
                applyCurrent();
            };
            tick();
            this._labBcTimer = setInterval(tick, 1500);
            if (!this.coyote_armed) this.lab_bc_msg = 'Arm FOC-Stim first to compare single-pad vs midpoint/center.';
        },
        lab_bc_apply_midpoint_fit() {
            const fit = this.labBcMidpointFit;
            if (!fit) {
                this.lab_bc_msg = this.lab_bc_mid_target === 'abc'
                    ? '3P Center match mA must be within 0.70x–1.95x of single-pad ref to solve center balance.'
                    : 'Midpoint match mA must be higher than single-pad ref (1.01x–1.95x) to solve Stevens exponent b.';
                return;
            }
            this.lab_results.bodyCurve.midpointExponentB = fit.b;
            this.lab_results.bodyCurve.centerBalance = fit.centerBalance;
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
            this.focstim_center_balance = fit.centerBalance;
            this.focstim_update_esp_settings();
            this.lab_bc_msg = `Applied Stevens b = ${fit.b} → 3P Center Balance = ${fit.centerBalance}.`;
            this.lab_bc_stop();
        },
        lab_bc_start_adaptation_test() {
            this._initCoyoteEngine();
            this.lab_stop_all_tests();
            const pat = (this.lab_bc_adapt_patterns || ADAPTATION_TEST_PATTERNS).find(p => p.id === this.lab_bc_adapt_pattern) || ADAPTATION_TEST_PATTERNS[0];
            // Temporarily pause automatic adaptation compensation so the physical knob slope measures pure adaptation
            this._labAdaptPrevComp = Boolean(this.focstim_adapt_comp);
            if (this.focstim_adapt_comp) {
                this.focstim_adapt_comp = false;
                this.focstim_update_esp_settings();
            }
            if (pat.modeId) {
                this.coyote_select_receptor_mode(pat.modeId);
            }
            this.lab_bc_adapt_running = true;
            this.lab_bc_adapt_elapsed_s = 0;
            this.lab_bc_adapt_points = [];
            this.lab_bc_adapt_slope = null;
            this.lab_bc_msg = this.coyote_armed
                ? `Running 3-min Constant-Feel test (${pat.label}): use the physical knob to keep strength constant (auto-creep paused).`
                : 'Arm FOC-Stim first, then use the physical knob to keep perceived strength constant.';
            const startedMs = Date.now();
            this._labAdaptTimer = setInterval(() => {
                const elapsed = Math.round((Date.now() - startedMs) / 1000);
                this.lab_bc_adapt_elapsed_s = elapsed;
                const pot = Number(this.focstim_telemetry?.knob_pct ?? 50);
                this.lab_bc_adapt_points.push({ tSec: elapsed, val: pot });
                if (this.lab_bc_adapt_points.length >= 6) {
                    this.lab_bc_adapt_slope = computeSlopePerMin(this.lab_bc_adapt_points);
                }
                if (elapsed >= 180) {
                    this.lab_bc_stop_adaptation_test(true);
                }
            }, 1000);
        },
        lab_bc_stop_adaptation_test(saveResult = true) {
            if (this._labAdaptTimer) { clearInterval(this._labAdaptTimer); this._labAdaptTimer = null; }
            const wasRunning = this.lab_bc_adapt_running;
            this.lab_bc_adapt_running = false;
            if (wasRunning && this._labAdaptPrevComp) {
                this.focstim_adapt_comp = true;
                this.focstim_update_esp_settings();
            }
            this._labAdaptPrevComp = false;
            if (wasRunning && saveResult && this.lab_bc_adapt_elapsed_s >= 15 && this.lab_bc_adapt_points.length >= 5) {
                const pat = (this.lab_bc_adapt_patterns || ADAPTATION_TEST_PATTERNS).find(p => p.id === this.lab_bc_adapt_pattern);
                const slope = computeSlopePerMin(this.lab_bc_adapt_points);
                const run = {
                    ts: new Date().toISOString(),
                    label: pat ? pat.label : this.coyote_receptor_mode,
                    durationSec: this.lab_bc_adapt_elapsed_s,
                    knobSlopePctPerMin: slope,
                    startKnobPct: this.lab_bc_adapt_points[0].val,
                    endKnobPct: this.lab_bc_adapt_points[this.lab_bc_adapt_points.length - 1].val
                };
                this.lab_results.bodyCurve.adaptationRuns.unshift(run);
                if (this.lab_results.bodyCurve.adaptationRuns.length > 20) this.lab_results.bodyCurve.adaptationRuns.pop();
                const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
                rec.saveLabResults(this.lab_results);
                this.lab_bc_adapt_slope = slope;
                this.lab_bc_msg = `Logged Constant-Feel run (${run.label}): ${slope >= 0 ? '+' : ''}${slope}%/min over ${run.durationSec}s.`;
            }
        },

        // --- Section 8.1.2: Randomized Blind 1 vs. 2 Shootout ("Feel Lab") ---
        _labApplyCandidate(cand) {
            if (!cand) return;
            if (cand.modeId) this.coyote_select_receptor_mode(cand.modeId);
            if (cand.spatialMode) this.focstim_select_spatial_mode(cand.spatialMode);
            if (cand.espPatch && typeof cand.espPatch === 'object') {
                if (cand.espPatch.m8v !== undefined) this.focstim_m8v = cand.espPatch.m8v;
                if (cand.espPatch.carrierEllipticity !== undefined) this.focstim_carrier_ellip = cand.espPatch.carrierEllipticity;
                if (cand.espPatch.jitter_en !== undefined) this.coyote_stochastic_resonance = Boolean(cand.espPatch.jitter_en);
                if (cand.espPatch.scrotumBCap !== undefined) this.focstim_scrotum_b_cap = cand.espPatch.scrotumBCap;
                if (this.hardware_backend === 'focstim_v4') this.focstim_update_esp_settings();
            }
        },
        lab_fl_start_round() {
            this._initCoyoteEngine();
            this.lab_bc_stop();
            this.lab_sync_stop();
            const matchup = this.labSelectedMatchupObj;
            if (!matchup) return;
            this._labFlBaseline = {
                modeId: this.coyote_receptor_mode,
                spatialMode: this.focstim_spatial_mode,
                m8v: this.focstim_m8v,
                ellip: this.focstim_carrier_ellip,
                jitter: this.coyote_stochastic_resonance,
                bCap: this.focstim_scrotum_b_cap
            };
            this.lab_fl_active_round = createBlindPairAssignment(matchup);
            this.lab_fl_selected_tags = [];
            this.lab_fl_last_reveal = '';
            this.lab_fl_select_slot(1);
            this._labFlSyncAutoAltTimer();
        },
        lab_fl_select_slot(slotNum) {
            if (!this.lab_fl_active_round) return;
            const s = (Number(slotNum) === 2) ? 2 : 1;
            this.lab_fl_active_slot = s;
            const cand = s === 1 ? this.lab_fl_active_round.slot1 : this.lab_fl_active_round.slot2;
            this._labApplyCandidate(cand);
        },
        _labFlSyncAutoAltTimer() {
            if (this._labFlAltTimer) { clearInterval(this._labFlAltTimer); this._labFlAltTimer = null; }
            if (this.lab_fl_active_round && this.lab_fl_auto_alt) {
                this._labFlAltTimer = setInterval(() => {
                    if (!this.lab_fl_active_round) return;
                    this.lab_fl_select_slot(this.lab_fl_active_slot === 1 ? 2 : 1);
                }, 12000);
            }
        },
        lab_fl_toggle_tag(tagId) {
            const idx = this.lab_fl_selected_tags.indexOf(tagId);
            if (idx >= 0) this.lab_fl_selected_tags.splice(idx, 1);
            else this.lab_fl_selected_tags.push(tagId);
        },
        lab_fl_submit_verdict(verdict) {
            // verdict: '1' | '2' | 'tie'
            const rnd = this.lab_fl_active_round;
            if (!rnd) return;
            const matchup = this.activeFeelLabMatchups.find(m => m.id === rnd.matchupId);
            let winnerOrig = 'tie';
            let winnerLabel = 'Tie / No Difference';
            if (verdict === '1') { winnerOrig = rnd.slot1.orig; winnerLabel = rnd.slot1.label; }
            else if (verdict === '2') { winnerOrig = rnd.slot2.orig; winnerLabel = rnd.slot2.label; }
            this.lab_results.feelLabRounds.unshift({
                ts: new Date().toISOString(),
                pairId: rnd.matchupId,
                pairName: rnd.matchupName,
                labelA: matchup?.candA?.label || 'A',
                labelB: matchup?.candB?.label || 'B',
                winnerOrig,
                winnerLabel,
                tags: [...this.lab_fl_selected_tags]
            });
            if (this.lab_results.feelLabRounds.length > 200) this.lab_results.feelLabRounds.pop();
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
            if (rec && typeof rec.isRecording === 'function' && rec.isRecording()) {
                rec.recordEvent('feel_lab_verdict', {
                    pairId: rnd.matchupId,
                    pairName: rnd.matchupName,
                    winnerOrig,
                    winnerLabel,
                    tags: [...this.lab_fl_selected_tags]
                });
            }
            this.lab_fl_last_reveal = `Revealed: Pattern 1 = "${rnd.slot1.label}", Pattern 2 = "${rnd.slot2.label}" → Verdict: ${winnerLabel}`;
            const winningCand = verdict === '1' ? rnd.slot1 : (verdict === '2' ? rnd.slot2 : null);
            const restoreSpatialOnly = (rnd.matchupId === 'bguard_soft_vs_full' && this._labFlBaseline?.spatialMode);
            const savedSpatial = restoreSpatialOnly ? this._labFlBaseline.spatialMode : null;
            if (!winningCand) {
                // Tie: restore baseline cleanly
                this.lab_fl_cancel_round(true);
            } else {
                // Apply the chosen winner (not whichever slot happened to be playing last), and restore spatialMode
                // when the matchup only changed spatial routing temporarily to unmask B-Guard.
                this._labApplyCandidate(winningCand);
                this.lab_fl_cancel_round(false);
                if (savedSpatial) {
                    this.focstim_select_spatial_mode(savedSpatial);
                }
            }
        },
        lab_fl_cancel_round(restoreBaseline = true) {
            if (this._labFlAltTimer) { clearInterval(this._labFlAltTimer); this._labFlAltTimer = null; }
            this.lab_fl_active_round = null;
            if (restoreBaseline && this._labFlBaseline) {
                const b = this._labFlBaseline;
                this.coyote_select_receptor_mode(b.modeId);
                this.focstim_select_spatial_mode(b.spatialMode);
                this.focstim_m8v = b.m8v;
                this.focstim_carrier_ellip = b.ellip;
                this.coyote_stochastic_resonance = b.jitter;
                this.focstim_scrotum_b_cap = b.bCap;
                this.focstim_update_esp_settings();
            }
            this._labFlBaseline = null;
        },
        lab_fl_clear_history() {
            this.lab_results.feelLabRounds = [];
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
            this.lab_fl_last_reveal = 'Cleared Feel Lab history.';
        },

        // --- Section 8.1.3: Tap-to-Sync Isochronic Aligner & Headroom Audit ---
        lab_sync_start() {
            this._initCoyoteEngine();
            this.lab_stop_all_tests();
            this.lab_sync_running = true;
            const periodMs = 500; // exact 2.0 Hz
            const originMs = Date.now();
            this._labSyncLastBeatIdx = -1;
            // Register a true 2.0 Hz iso_ph provider so the ESP32 phase-locks the Glans A tactile tap
            // directly onto the exact same Isochronic Lock Trim pipeline used in live sessions (phase 0.25 = click peak).
            if (typeof this.coyote_engine.setFocStimSyncTestProvider === 'function') {
                this.coyote_engine.setFocStimSyncTestProvider(() => {
                    const phase01 = ((Date.now() - originMs) / periodMs) % 1;
                    const latencySec = (this._labSyncAudioCtx && Number.isFinite(this._labSyncAudioCtx.baseLatency))
                        ? this._labSyncAudioCtx.baseLatency
                        : 0;
                    return { hz: 2.0, phase01, latencySec };
                });
            }
            const refreshTone = () => {
                if (!this.lab_sync_running) return;
                this.coyote_engine.setFocStimTestTone(1100, this.lab_sync_ma, 2.0, 1);
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
            };
            refreshTone();
            // Poll at 10 ms to fire audio click + LED flash cleanly right at phase == 0.25 (zero drift vs originMs)
            this._labSyncTimer = setInterval(() => {
                if (!this.lab_sync_running) return;
                const elapsed = Date.now() - originMs;
                const beatIdx = Math.floor((elapsed - 125) / periodMs);
                if (elapsed >= 125 && beatIdx > this._labSyncLastBeatIdx) {
                    this._labSyncLastBeatIdx = beatIdx;
                    this._labSyncAudioCtx = playSyncClickTone(this._labSyncAudioCtx);
                    this.lab_sync_flash = true;
                    setTimeout(() => { this.lab_sync_flash = false; }, 90);
                    refreshTone();
                }
            }, 10);
            if (!this.coyote_armed) this.lab_bc_msg = 'Arm FOC-Stim to feel the phase-locked 2 Hz Glans A tap alongside the click & flash.';
        },
        lab_sync_stop() {
            if (this._labSyncTimer) { clearInterval(this._labSyncTimer); this._labSyncTimer = null; }
            const wasRunning = this.lab_sync_running;
            this.lab_sync_running = false;
            this.lab_sync_flash = false;
            if (this.coyote_engine && typeof this.coyote_engine.setFocStimSyncTestProvider === 'function') {
                this.coyote_engine.setFocStimSyncTestProvider(null);
            }
            if (wasRunning && this.coyote_engine && typeof this.coyote_engine.setFocStimTestTone === 'function') {
                this.coyote_engine.setFocStimTestTone(0, 0, 50, 0);
                if (this.coyote_engine.running) this.coyote_engine._runSynthesisTick().catch(() => {});
            }
        },
        lab_sync_nudge_trim(deltaMs) {
            const next = Math.max(-20, Math.min(150, (Number(this.focstim_iso_lead_ms) || 0) + Number(deltaMs || 0)));
            this.focstim_iso_lead_ms = next;
            this.focstim_update_esp_settings();
            this.lab_results.syncAudit.lastTrimMs = next;
            const rec = this.coyote_engine ? this.coyote_engine.getSessionTelemetryRecorder() : getSharedFocStimTelemetryRecorder();
            rec.saveLabResults(this.lab_results);
        },
        lab_stop_all_tests() {
            this.lab_bc_stop();
            this.lab_bc_stop_adaptation_test(false);
            this.lab_sync_stop();
            if (this.lab_fl_active_round) this.lab_fl_cancel_round(false);
        }
    },
    template: `
        <div :class="embedded ? 'coyote-embedded-wrapper' : 'coyote-page-wrapper'">
            <!-- Consistent Top Navigation & Control Bar -->
            <div v-if="!embedded" class="control_bar_container">
                <div class="control_bar">
                    <div class="nav-buttons">
                        <img
                            src="src/svg/material-symbols_home.svg"
                            alt="home"
                            @click="$emit('go-home')"
                            title="Back to Video Browser"
                        >
                    </div>

                    <!-- Breadcrumbs -->
                    <div class="address-bar-container">
                        <div class="breadcrumbs">
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" @click="$emit('go-home')">Videos</span>
                                <span class="breadcrumb-separator">›</span>
                            </span>
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" style="color: var(--text-primary); font-weight: 600;">{{ hardware_backend === 'focstim_v4' ? 'FOC-Stim V4 Studio' : 'Coyote 3.0 Studio' }}</span>
                                <span class="breadcrumb-separator">›</span>
                            </span>
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" style="color: var(--accent-primary, #60a5fa); font-weight: 600;">
                                    {{ selectedCoyotePreset ? selectedCoyotePreset.name : 'Custom Synthesis' }}
                                </span>
                            </span>
                        </div>
                    </div>

                    <!-- Unified 7-Mode Navigation Toolbar -->
                    <div class="downloader-toolbar-center">
                        <div class="quick-actions">
                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-home')" title="Video Browser" aria-label="Video Browser">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-images')" title="Image Browser" aria-label="Image Browser">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-audio')" title="Audio Browser & Jukebox Studio" aria-label="Audio Browser and Jukebox Studio">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-shuffle')" title="Shuffle Mode Layouts" aria-label="Shuffle Mode Layouts">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-downloader')" title="Video Downloader (yt-dlp & ffmpeg)" aria-label="Video Downloader">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-stats')" title="Usage Statistics & Analytics" aria-label="Usage Statistics and Analytics">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn active" title="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)" aria-label="Tactile Entrainment Studio (Active)" aria-current="page">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="isSettingsOpen = true" title="Interface Theme & Appearance Settings" aria-label="Interface Theme and Appearance Settings">
                                <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                    <path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>
                                </svg>
                            </button>
                        </div>
                    </div>

                    <p class="logo"><span class="logo-hypno">Hypno</span><span class="logo-station">Station</span></p>

                    <window-controls-group
                        :is-window-maximized="isWindowMaximized"
                        @minimize="minimizeWindow"
                        @maximize="maximizeWindow"
                        @close="closeWindow"
                    ></window-controls-group>
                </div>
            </div>

            <!-- Main DAW / Synthesizer Studio Container (Single Scrollbar Architecture) -->
            <div :class="embedded ? 'coyote-embedded-scroll' : 'coyote-page-main-scroll'">
                <div class="coyote-page-container">
                    <!-- Pinned DAW Top Master Rack: Header, Preset/Meter Strip, Alerts & Module Tabs -->
                    <div class="daw-rack-top-fixed">
                        <!-- 1. Synth Master Header Strip -->
                        <div class="daw-master-bar">
                            <div class="daw-brand-cluster">
                                <span class="daw-brand-badge" aria-hidden="true">
                                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                                </span>
                                <div class="daw-brand-title-row">
                                    <h2 class="daw-brand-title">
                                        {{ hardware_backend === 'focstim_v4' ? 'FOC-Stim V4 (v3.2)' : 'Coyote 3.0 Studio' }}
                                    </h2>
                                    <div class="focstim-backend-switcher" role="group" aria-label="Hardware Backend Selector">
                                        <button
                                            type="button"
                                            class="focstim-backend-pill"
                                            :class="{ active: hardware_backend === 'coyote_v3' }"
                                            @click="select_hardware_backend('coyote_v3')"
                                            title="Use DG-Lab Coyote 3.0 (BLE 47L121000 / V3 WebSocket Bridge)"
                                        >
                                            ⚡ Coyote 3.0
                                        </button>
                                        <button
                                            type="button"
                                            class="focstim-backend-pill focstim"
                                            :class="{ active: hardware_backend === 'focstim_v4' }"
                                            @click="select_hardware_backend('focstim_v4')"
                                            title="Use FOC-Stim V4 Custom Firmware v3.2 (ESP32-S3 100Hz Co-Processor + STM32G473RE 3-Voice Pure Binary)"
                                        >
                                            🔬 FOC-Stim V4 (v3.2)
                                        </button>
                                    </div>
                                </div>
                            </div>

                            <div class="daw-master-actions">
                                <div
                                    class="coyote-connection-status-banner"
                                    :class="{
                                        'is-connected-safe': (hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) && !coyote_armed,
                                        'is-armed': (hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) && coyote_armed,
                                        'is-connecting': (hardware_backend === 'focstim_v4' ? focstim_connecting : coyote_connecting)
                                    }"
                                    style="margin: 0; padding: 4px 9px; cursor: pointer;"
                                    @click="setStudioTab('hardware')"
                                    title="Click to open Hardware &amp; Calibration tab"
                                >
                                    <span
                                        class="effect-status coyote-status-lg"
                                        style="font-size: 0.76rem; padding: 2px 4px;"
                                        :class="{
                                            inactive: !(hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) && !(hardware_backend === 'focstim_v4' ? focstim_connecting : coyote_connecting),
                                            'status-connected-disarmed': (hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) && !coyote_armed,
                                            'status-connecting': (hardware_backend === 'focstim_v4' ? focstim_connecting : coyote_connecting)
                                        }"
                                    >
                                        <span class="dot"></span>
                                        {{ coyote_status_message }}
                                    </span>
                                    <div class="coyote-conn-meta-pills" style="margin-left: 6px;">
                                        <template v-if="hardware_backend === 'focstim_v4'">
                                            <span class="coyote-conn-pill" :class="{ connected: focstim_connected }">
                                                {{ focstim_connected ? (focstim_transport_mode === 'usb' ? 'USB Serial' : (focstim_transport_mode === 'tcp' ? 'Wi-Fi TCP' : 'Virtual V4')) : 'Offline' }}
                                            </span>
                                            <span v-if="focstim_connected" class="coyote-conn-pill battery">
                                                🎛️ {{ (focstim_telemetry.knob_pct ?? 68).toFixed(0) }}%
                                            </span>
                                        </template>
                                        <template v-else>
                                            <span class="coyote-conn-pill" :class="{ connected: coyote_connected }">
                                                {{ coyote_connected ? (coyote_transport_mode === 'ble' ? 'BLE' : (coyote_transport_mode === 'ws' ? 'WS Bridge' : 'Virtual')) : 'Offline' }}
                                            </span>
                                            <span v-if="coyote_battery_level !== null" class="coyote-conn-pill battery">
                                                🔋 {{ coyote_battery_level }}%
                                            </span>
                                        </template>
                                    </div>
                                </div>

                                <button
                                    type="button"
                                    class="daw-quick-conn-btn"
                                    :class="{ connected: hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected }"
                                    :disabled="hardware_backend === 'focstim_v4' ? focstim_connecting : coyote_connecting"
                                    @click="coyote_quick_connect_toggle()"
                                    title="Quick Connect / Disconnect using current transport mode"
                                >
                                    {{ (hardware_backend === 'focstim_v4' ? focstim_connecting : coyote_connecting)
                                        ? 'Connecting...'
                                        : ((hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) ? 'Disconnect' : '🔌 Connect') }}
                                </button>

                                <div class="coyote-safety-banner" :class="{ 'is-armed': coyote_armed }" style="margin: 0; padding: 4px 8px;">
                                    <button
                                        type="button"
                                        class="coyote-arm-btn"
                                        style="padding: 6px 10px;"
                                        :class="{ armed: coyote_armed }"
                                        @click="coyote_toggle_arm()"
                                        title="Explicitly Arm or Disarm output (1.5s Soft-Start Ramp on Arm)"
                                    >
                                        {{ coyote_armed ? '🟢 ARMED' : (coyote_channel_a_only ? '🛡️ ARM Ch. A' : '🛡️ ARM A+B') }}
                                    </button>
                                    <button
                                        type="button"
                                        class="coyote-estop-btn"
                                        style="padding: 6px 11px;"
                                        @click="coyote_emergency_stop('studio_page_estop')"
                                        title="Instant 0ms Emergency Cutoff (Zeroes Channel A &amp; B Immediately • Hotkey: F12)"
                                    >
                                        ⚡ E-STOP (0) [F12]
                                    </button>
                                </div>
                            </div>
                        </div>

                        <!-- 2. Compact DAW Preset Browser & Always-Visible Live Master Level Strip -->
                        <div class="daw-utility-strip">
                            <div class="coyote-preset-bar daw-preset-strip" :class="{ 'coyote-locked-by-calibration': coyote_calibrating }">
                                <div class="coyote-preset-row coyote-preset-select-group">
                                    <label class="submenu-label" style="margin: 0; white-space: nowrap; font-weight: 700; color: var(--accent-primary, #60a5fa); flex-shrink: 0;">
                                        Preset
                                    </label>
                                    <select
                                        class="submenu-select coyote-preset-select"
                                        v-model="coyote_selected_preset_id"
                                        @change="coyote_apply_selected_preset()"
                                        :title="selectedCoyotePreset ? selectedCoyotePreset.description : 'Select a synthesis &amp; modulation preset'"
                                    >
                                        <optgroup label="Built-in Coyote Presets">
                                            <option v-for="bp in coyote_built_in_presets" :key="bp.id" :value="bp.id">
                                                {{ bp.name }}
                                            </option>
                                        </optgroup>
                                        <optgroup v-if="user_coyote_presets && user_coyote_presets.length > 0" :label="'Saved Coyote Presets (' + user_coyote_presets.length + ')'">
                                            <option v-for="up in user_coyote_presets" :key="up.id" :value="up.id">
                                                {{ up.name }}
                                            </option>
                                        </optgroup>
                                    </select>
                                    <div class="coyote-preset-actions-wrap">
                                        <button
                                            type="button"
                                            class="coyote-step-btn"
                                            style="height: 28px; padding: 0 9px; font-size: 0.71rem; flex-shrink: 0; white-space: nowrap;"
                                            @click="coyote_apply_selected_preset()"
                                            title="Apply selected preset parameters"
                                        >
                                            Apply
                                        </button>
                                        <button
                                            v-if="activeUserCoyotePreset"
                                            type="button"
                                            class="coyote-step-btn"
                                            style="height: 28px; padding: 0 9px; font-size: 0.71rem; flex-shrink: 0; white-space: nowrap; background: linear-gradient(135deg, #10b981, #059669); border-color: rgba(16, 185, 129, 0.55); color: #fff;"
                                            @click="coyote_update_selected_preset()"
                                            title="Overwrite this selected custom preset with current settings"
                                        >
                                            {{ coyote_preset_save_feedback_id === activeUserCoyotePreset.id ? '✓' : '💾' }}
                                        </button>
                                        <button
                                            v-if="activeUserCoyotePreset"
                                            type="button"
                                            class="coyote-step-btn"
                                            style="height: 28px; padding: 0 7px; font-size: 0.71rem; flex-shrink: 0; color: #f87171; border-color: rgba(248, 113, 113, 0.4);"
                                            @click="coyote_delete_selected_preset()"
                                            title="Delete selected custom preset"
                                        >
                                            ✕
                                        </button>
                                    </div>
                                </div>

                                <div class="coyote-preset-row coyote-preset-save-group">
                                    <input
                                        class="submenu-input coyote-preset-name-input"
                                        type="text"
                                        v-model="new_coyote_preset_name"
                                        :placeholder="activeUserCoyotePreset ? ('Rename / save (' + activeUserCoyotePreset.name + ')...') : 'Save new preset name...'"
                                        @keydown.enter.prevent="coyote_save_preset(false)"
                                    />
                                    <button
                                        type="button"
                                        class="submenu-btn primary coyote-save-new-btn"
                                        @click="coyote_save_preset(true)"
                                        title="Save current synthesis &amp; modulation settings as a new preset"
                                    >
                                        {{ (coyote_preset_save_feedback_id && !activeUserCoyotePreset) ? '✓ Saved' : '+ Save' }}
                                    </button>
                                </div>
                            </div>

                            <!-- Always-Visible Master Level Meter & Quick Output Controls -->
                            <div class="daw-live-meter-strip" aria-label="Master Output Meter">
                                <div class="daw-meter-left">
                                    <div class="daw-meter-meta-row">
                                        <span style="overflow: hidden; text-overflow: ellipsis;">
                                            <strong>{{ activeReceptorModeShortName }}</strong>
                                        </span>
                                        <span>
                                            OUT <strong>{{ coyote_current_strength_a }}</strong> / {{ coyote_limit_a }}
                                            <template v-if="hardware_backend !== 'focstim_v4'"> • {{ coyote_live_freq_hz }}Hz</template>
                                        </span>
                                    </div>
                                    <div class="daw-meter-bar-track">
                                        <div class="daw-meter-bar-fill" :style="{ width: dawMasterLevelPct + '%' }"></div>
                                    </div>
                                </div>
                                <div class="daw-meter-controls">
                                    <button type="button" class="daw-mini-btn" @click="coyote_step_strength_a(-5)" title="Decrease Master Target Power (-5)">-5</button>
                                    <button type="button" class="daw-mini-btn" @click="coyote_step_strength_a(5)" title="Increase Master Target Power (+5)">+5</button>
                                    <button
                                        type="button"
                                        class="daw-mini-btn"
                                        :class="{ locked: coyote_limit_locked }"
                                        :disabled="coyote_calibrating"
                                        @click="coyote_toggle_limit_lock()"
                                        :title="coyote_limit_locked ? 'Ceiling Locked (click to unlock)' : 'Ceiling Unlocked (click to lock)'"
                                    >{{ coyote_limit_locked ? '🔒' : '🔓' }}</button>
                                    <button
                                        type="button"
                                        class="daw-mini-btn"
                                        :class="{ active: coyote_active }"
                                        @click="coyote_active ? coyote_stop() : coyote_start()"
                                        :title="coyote_active ? 'Stop Synthesis Engine' : 'Start Synthesis Engine'"
                                    >{{ coyote_active ? '■' : '▶' }}</button>
                                </div>
                            </div>
                        </div>

                        <!-- Conditional FOC-Stim V4 Watchdog Latch & Standalone Physical Button Confirmation Banners -->
                        <div v-if="hardware_backend === 'focstim_v4' && focstim_telemetry.latch" class="focstim-alert-banner danger">
                            <div>
                                <strong>⚠️ Watchdog Latched Disarm Active (v2.7 Safety Invariant #8):</strong>
                                Hardware output was disarmed after a link-loss or timeout event and cannot re-arm until explicitly reset.
                            </div>
                            <button type="button" class="coyote-step-btn" style="background: #ef4444; color: #fff; border-color: #f87171; font-weight: 700; padding: 4px 12px;" @click="focstim_clear_watchdog_latch()">
                                🔓 Clear Watchdog Latch &amp; Reset
                            </button>
                        </div>

                        <div v-if="hardware_backend === 'focstim_v4' && (focstim_telemetry.sa_pend || focstim_telemetry.sa_conf)" class="focstim-alert-banner" :class="focstim_telemetry.sa_conf ? 'success' : 'warning'">
                            <div>
                                <template v-if="focstim_telemetry.sa_pend">
                                    <strong>🔘 Awaiting Physical Rotary Button Confirmation ({{ focstim_standalone_countdown || 10 }}s window • v2.7 Issue #4):</strong>
                                    Press the physical rotary encoder knob button on your FOC-Stim V4 hardware now to confirm untethered standalone output (15-min session cap).
                                </template>
                                <template v-else>
                                    <strong>✅ Standalone Untethered Mode Confirmed &amp; Active:</strong>
                                    Physically confirmed via STM32 rotary button press. Running untethered with 15-minute hardware session cap.
                                </template>
                            </div>
                            <div style="display: flex; gap: 6px; align-items: center;">
                                <button
                                    v-if="focstim_telemetry.sa_pend && focstim_transport_mode === 'virtual'"
                                    type="button"
                                    class="coyote-step-btn"
                                    style="background: rgba(16, 185, 129, 0.28); border-color: #34d399; color: #ecfdf5; font-weight: 700; padding: 4px 10px;"
                                    @click="focstim_simulate_button_confirm()"
                                >
                                    🔘 Simulate Rotary Button Press (Sandbox)
                                </button>
                                <button
                                    type="button"
                                    class="coyote-step-btn"
                                    style="color: #fca5a5; border-color: rgba(248, 113, 113, 0.45);"
                                    @click="focstim_select_synth_source(0)"
                                >
                                    Exit Standalone
                                </button>
                            </div>
                        </div>

                        <!-- 3. DAW Synth Module Tab Bar -->
                        <div class="daw-tab-bar" role="tablist" aria-label="Estim Synthesizer Modules">
                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-perform"
                                :class="{ active: active_studio_tab === 'perform' }"
                                :aria-selected="active_studio_tab === 'perform' ? 'true' : 'false'"
                                @click="setStudioTab('perform')"
                            >
                                <span class="daw-tab-led" :class="{ 'is-climax': coyote_climax_active || coyote_edge_active, 'is-live': coyote_armed && !coyote_climax_active }"></span>
                                <span>🎛️ Perform</span>
                                <span class="daw-tab-pill">{{ coyote_climax_active ? coyote_climax_stage : (coyote_edge_active ? 'Edge' : 'Live') }}</span>
                            </button>

                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-synth"
                                :class="{ active: active_studio_tab === 'synth' }"
                                :aria-selected="active_studio_tab === 'synth' ? 'true' : 'false'"
                                @click="setStudioTab('synth')"
                            >
                                <span class="daw-tab-led"></span>
                                <span>〰️ Synth &amp; Spatial</span>
                                <span class="daw-tab-pill">{{ hardware_backend === 'focstim_v4' ? ('E' + focstim_engine + ' • ' + activeFocStimTopologyObj.shortLabel) : (coyote_freq_min_hz + '–' + coyote_freq_max_hz + 'Hz') }}</span>
                            </button>

                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-mod"
                                :class="{ active: active_studio_tab === 'mod' }"
                                :aria-selected="active_studio_tab === 'mod' ? 'true' : 'false'"
                                @click="setStudioTab('mod')"
                            >
                                <span class="daw-tab-led" :class="{ 'is-live': coyote_active_modulators.length > 0 }"></span>
                                <span>🌊 Mod &amp; FX</span>
                                <span class="daw-tab-pill">{{ coyote_active_modulators.length > 0 ? (coyote_active_modulators.length + ' Active') : 'Flat' }}</span>
                            </button>

                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-hardware"
                                :class="{ active: active_studio_tab === 'hardware' }"
                                :aria-selected="active_studio_tab === 'hardware' ? 'true' : 'false'"
                                @click="setStudioTab('hardware')"
                            >
                                <span class="daw-tab-led" :class="{ 'is-cal': coyote_calibrating, 'is-live': !coyote_calibrating && (hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) }"></span>
                                <span>🔌 Hardware &amp; Cal</span>
                                <span class="daw-tab-pill">{{ coyote_calibrating ? 'Calibrating' : ((hardware_backend === 'focstim_v4' ? focstim_connected : coyote_connected) ? 'Online' : 'Setup') }}</span>
                            </button>

                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-lab"
                                :class="{ active: active_studio_tab === 'lab' }"
                                :aria-selected="active_studio_tab === 'lab' ? 'true' : 'false'"
                                @click="setStudioTab('lab')"
                            >
                                <span class="daw-tab-led" :class="{ 'is-climax': telem_recording, 'is-live': !telem_recording && telem_opt_in }"></span>
                                <span>🧪 Lab &amp; Telemetry</span>
                                <span class="daw-tab-pill">{{ telem_recording ? ('REC ' + telem_live_sec + 's') : (telem_opt_in ? 'Opt-In ON' : 'Lab') }}</span>
                            </button>

                            <button
                                type="button"
                                role="tab"
                                class="daw-tab-btn tab-neural"
                                :class="{ active: active_studio_tab === 'neural' }"
                                :aria-selected="active_studio_tab === 'neural' ? 'true' : 'false'"
                                @click="setStudioTab('neural')"
                            >
                                <span class="daw-tab-led" :class="{ 'is-climax': hardware_backend === 'coyote_v3' ? (coyote_neural_snap?.mode === 'smart') : (neural_mode === 'smart'), 'is-live': hardware_backend === 'coyote_v3' ? Boolean(coyote_neural_snap?.active) : (neural_mode === 'explore' || neural_mode === 'frontier' || neural_mode === 'sweep' || neural_mode === 'duel' || neural_mode === 'browse_is' || (neural_mode === 'off' && Boolean(neural_active_saved_mode_id))) }"></span>
                                <span>🧠 Neural iS</span>
                                <span class="daw-tab-pill">{{ hardware_backend === 'coyote_v3' ? (coyote_neural_snap?.active ? (coyote_neural_snap.mode + ' • 14D') : '14D Off') : (neural_mode === 'smart' ? 'Smart iS' : (neural_mode === 'duel' ? ('Duel #' + neural_duel_count) : (neural_mode === 'sweep' ? ('Sweep #' + (neural_sweep_state?.round || 1)) : (neural_mode === 'frontier' ? ('Novelty #' + neural_readiness.totalTrials) : (neural_mode === 'browse_is' ? 'Browse iS' : (neural_mode === 'explore' ? ('Explore #' + neural_readiness.totalTrials) : (neural_active_saved_mode_id ? '★ Saved Mode' : 'Off'))))))) }}</span>
                            </button>
                        </div>
                        <div v-if="telem_bookmark_toast" class="focstim-bookmark-toast">{{ telem_bookmark_toast }}</div>
                    </div>

                    <!-- =========================================================================
                         SINGLE SCROLLABLE MODULE VIEWPORT (Balanced 2-Column DAW Rack per Tab)
                         ========================================================================= -->
                    <div class="daw-tab-viewport" role="tabpanel">
                        <!-- =================================================================
                             TAB 1: PERFORM (Master Power, Live Scope, Quick Pattern & Climax)
                             ================================================================= -->
                        <div v-if="active_studio_tab === 'perform'" class="daw-rack-grid">
                            <!-- Left Column: Power Console + Live Output Scope -->
                            <div class="daw-rack-col">
                                <!-- Module 1A: Master Output & Ceiling -->
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Master Output &amp; Ceiling
                                        </span>
                                        <div style="display: flex; align-items: center; gap: 6px;">
                                            <button
                                                type="button"
                                                class="coyote-cal-launch-btn"
                                                style="padding: 3px 9px; font-size: 0.68rem;"
                                                @click="launchCalibrationWizard()"
                                                title="Open 3-stage guided Target Power Calibration Wizard"
                                            >
                                                🎯 {{ coyote_cal_result ? 'Recalibrate' : 'Calibrate' }}
                                            </button>
                                            <button
                                                type="button"
                                                class="coyote-lock-pill"
                                                :class="{ locked: coyote_limit_locked }"
                                                :disabled="coyote_calibrating"
                                                @click="coyote_toggle_limit_lock()"
                                                title="When locked, the hard ceiling cannot be raised accidentally"
                                            >
                                                {{ coyote_limit_locked ? '🔒 Locked' : '🔓 Unlocked' }}
                                            </button>
                                        </div>
                                    </div>

                                    <!-- Compact Saved Calibration Summary Pill -->
                                    <div v-if="coyote_cal_result" class="coyote-cal-summary-box" style="margin-bottom: 2px; padding: 5px 8px;">
                                        <div class="coyote-row-spread">
                                            <span>
                                                ✅ Cal Target: <strong>{{ coyote_cal_result.optimalTargetStrengthA }}</strong>
                                                <template v-if="coyote_cal_result.calibratedMaxA"> • Cal Max: <strong>{{ coyote_cal_result.calibratedMaxA }}</strong></template>
                                                • Cap: <strong>{{ coyote_cal_result.derivedLimitA }}</strong>
                                            </span>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="font-size: 0.65rem; padding: 2px 7px; color: #a7f3d0; border-color: rgba(52, 211, 153, 0.5);"
                                                @click="coyote_reapply_calibration()"
                                                title="Re-apply calibrated Ceiling, Target Strength A, and Surf Depth"
                                            >
                                                🔄 Apply ({{ coyote_cal_result.optimalTargetStrengthA }}/{{ coyote_cal_result.derivedLimitA }})
                                            </button>
                                        </div>
                                    </div>

                                    <div class="coyote-row-spread">
                                        <label class="submenu-label" style="margin: 0; font-weight: 700;">
                                            {{ hardware_backend === 'focstim_v4' ? 'Power Cap / Ceiling:' : 'Ch. A Hard Ceiling (0xBF):' }}
                                            <span class="coyote-val-accent">{{ coyote_limit_a }}</span> / 200
                                        </label>
                                        <span class="coyote-subnote" style="margin: 0;">
                                            <strong>{{ recommendedTargetRangeText }}</strong>
                                        </span>
                                    </div>
                                    <input
                                        class="submenu-input"
                                        type="range"
                                        min="0"
                                        max="200"
                                        step="1"
                                        :value="coyote_limit_a"
                                        @input="coyote_set_limit_a($event)"
                                    />

                                    <div class="coyote-row-spread" style="margin-top: 4px;">
                                        <label class="submenu-label" style="margin: 0;">
                                            Target Strength A: <strong>{{ coyote_target_strength_a }}</strong>
                                            <span class="coyote-live-readout">
                                                (<template v-if="coyote_power_mod_mode !== 'off'">Mod: {{ coyote_modulated_target_a }} • </template>Live: {{ coyote_current_strength_a }}/{{ coyote_limit_a }})
                                            </span>
                                        </label>
                                        <div class="coyote-step-group">
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="color: #93c5fd; border-color: rgba(96, 165, 250, 0.45);"
                                                @click="coyote_apply_recommended_target()"
                                                :title="(hardware_backend === 'focstim_v4' && focstim_q_max > 0) ? 'Set Target Strength A to your calibrated comfortable level (75/200)' : 'Set Target Strength A to 90% of current Hard Ceiling'"
                                            >
                                                {{ (hardware_backend === 'focstim_v4' && focstim_q_max > 0) ? ('Comf (' + (focstim_q_comf_p || 75) + ')') : ('90% (' + Math.max(1, Math.round(coyote_limit_a * 0.90)) + ')') }}
                                            </button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(-10)">-10</button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(-5)">-5</button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(-1)">-1</button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(1)">+1</button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(5)">+5</button>
                                            <button type="button" class="coyote-step-btn" @click="coyote_step_strength_a(10)">+10</button>
                                        </div>
                                    </div>
                                    <input
                                        class="submenu-input"
                                        type="range"
                                        min="0"
                                        :max="Math.max(1, coyote_limit_a)"
                                        step="1"
                                        v-model.number="coyote_target_strength_a"
                                        @input="coyote_set_target_strength_a(coyote_target_strength_a)"
                                    />

                                    <!-- Channel B Hardware Ceiling & Target Strength (Coyote V3 Dual-Channel) -->
                                    <div v-if="hardware_backend !== 'focstim_v4' && !coyote_channel_a_only" class="coyote-channel-b-power-box">
                                        <div class="coyote-row-spread">
                                            <label class="submenu-label" style="margin: 0; font-weight: 700; color: #e9d5ff;">
                                                Ch. B Hard Ceiling (0xBF): <span class="coyote-val-accent" style="color: #c084fc;">{{ coyote_limit_b }}</span> / 200
                                                <span v-if="coyote_limit_locked && coyote_limit_b === 0" style="font-size: 0.64rem; color: #fbbf24; margin-left: 6px;">(Unlock ceiling to raise Ch. B)</span>
                                            </label>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="font-size: 0.66rem; padding: 2px 7px; color: #e9d5ff; border-color: rgba(192, 132, 252, 0.5);"
                                                @click="coyote_sync_b_from_a(1.0)"
                                                title="Copy Channel A Hard Ceiling &amp; Target Strength to Channel B"
                                            >
                                                🔗 Sync B = A ({{ coyote_target_strength_a }}/{{ coyote_limit_a }})
                                            </button>
                                        </div>
                                        <input
                                            class="submenu-input"
                                            type="range"
                                            min="0"
                                            max="200"
                                            step="1"
                                            :value="coyote_limit_b"
                                            @input="coyote_set_limit_b($event)"
                                        />
                                        <div class="coyote-row-spread" style="margin-top: 4px;">
                                            <label class="submenu-label" style="margin: 0; color: #f3e8ff;">
                                                Target B: <strong>{{ coyote_target_strength_b }}</strong>
                                                <span class="coyote-live-readout">
                                                    (<template v-if="coyote_power_mod_mode !== 'off'">Mod: {{ coyote_modulated_target_b }} • </template>Live: {{ coyote_current_strength_b }}/{{ coyote_limit_b }})
                                                </span>
                                            </label>
                                            <div class="coyote-step-group">
                                                <button type="button" class="coyote-step-btn" style="color: #d8b4fe; border-color: rgba(192, 132, 252, 0.45);" @click="coyote_apply_recommended_target_b()">90% ({{ Math.max(1, Math.round(coyote_limit_b * 0.90)) }})</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_strength_b(-5)">-5</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_strength_b(-1)">-1</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_strength_b(1)">+1</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_strength_b(5)">+5</button>
                                            </div>
                                        </div>
                                        <input
                                            class="submenu-input"
                                            type="range"
                                            min="0"
                                            :max="Math.max(1, coyote_limit_b)"
                                            step="1"
                                            v-model.number="coyote_target_strength_b"
                                            @input="coyote_set_target_strength_b(coyote_target_strength_b)"
                                        />
                                    </div>
                                </div>

                                <!-- Module 1B: Live Output Scope & Telemetry -->
                                <div class="daw-module-card accent-cyan">
                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                3-Voice Scope &amp; 4-Ch RMS / Skin Ω
                                            </span>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="font-size: 0.65rem; padding: 2px 7px;"
                                                @click="focstim_toggle_steer_sign()"
                                                title="Invert 2nd-harmonic (2*f0) half-wave steering polarity (+1 Anterior vs -1 Posterior)"
                                            >
                                                2f₀ Steer: {{ focstim_steer_sign > 0 ? '+1' : '-1' }} ({{ ((focstim_telemetry.steer || focstim_voice_triad.steer || 0) * 100).toFixed(0) }}%)
                                            </button>
                                        </div>

                                        <div class="focstim-voice-bars" style="margin-bottom: 4px;">
                                            <div class="focstim-voice-row">
                                                <span class="focstim-voice-label">{{ focstimVoiceLabel(0) }}</span>
                                                <div class="focstim-voice-track">
                                                    <div class="focstim-voice-fill v0" :style="{ width: focstimVoicePct(0) + '%' }"></div>
                                                </div>
                                                <span class="focstim-voice-meta">{{ focstimVoiceMetaText(0) }}</span>
                                            </div>
                                            <div class="focstim-voice-row">
                                                <span class="focstim-voice-label">{{ focstimVoiceLabel(1) }}</span>
                                                <div class="focstim-voice-track">
                                                    <div class="focstim-voice-fill v1" :style="{ width: focstimVoicePct(1) + '%' }"></div>
                                                </div>
                                                <span class="focstim-voice-meta">{{ focstimVoiceMetaText(1) }}</span>
                                            </div>
                                            <div class="focstim-voice-row">
                                                <span class="focstim-voice-label">{{ focstimVoiceLabel(2) }}</span>
                                                <div class="focstim-voice-track">
                                                    <div class="focstim-voice-fill v2" :style="{ width: focstimVoicePct(2) + '%' }"></div>
                                                </div>
                                                <span class="focstim-voice-meta">{{ focstimVoiceMetaText(2) }}</span>
                                            </div>
                                        </div>

                                        <div class="focstim-electrode-grid">
                                            <div
                                                v-for="(chLabel, cIdx) in focstimElectrodeLabels"
                                                :key="chLabel"
                                                class="focstim-electrode-cell"
                                                :class="{
                                                    muted: (focstim_topology === 1 && cIdx >= 2) || (focstim_topology === 2 && cIdx === 3),
                                                    'peel-warn': (focstim_telemetry.peel?.[cIdx] || 0) === 1,
                                                    'peel-muted': (focstim_telemetry.peel?.[cIdx] || 0) >= 2
                                                }"
                                            >
                                                <div class="focstim-el-title">{{ chLabel }}</div>
                                                <div class="focstim-el-ma" title="RMS = time-averaged current through this electrode.">{{ (focstim_telemetry.rms_mA?.[cIdx] || 0).toFixed(1) }} mA rms</div>
                                                <div class="focstim-el-ohm">{{ Math.round(focstim_telemetry.skin_ohm?.[cIdx] || 0) }} Ω</div>
                                                <div v-if="!((focstim_topology === 1 && cIdx >= 2) || (focstim_topology === 2 && cIdx === 3))">
                                                    <span v-if="(focstim_telemetry.peel?.[cIdx] || 0) >= 2" class="focstim-peel-badge muted">🔇 Muted</span>
                                                    <span v-else-if="(focstim_telemetry.peel?.[cIdx] || 0) === 1" class="focstim-peel-badge warn">⚠ {{ Math.round((focstim_telemetry.peel_g?.[cIdx] ?? 1) * 100) }}%</span>
                                                    <span v-else class="focstim-peel-badge ok">✓ Contact</span>
                                                </div>
                                            </div>
                                        </div>

                                        <div v-if="focstimPeelWarningText" class="focstim-peel-alert-banner">
                                            {{ focstimPeelWarningText }}
                                        </div>

                                        <div style="display: flex; justify-content: space-between; font-size: 0.66rem; color: #94a3b8; flex-wrap: wrap; gap: 4px;">
                                            <span>Peak: <strong>{{ (focstim_telemetry.master_mA || 0).toFixed(1) }} mA</strong> / cap <strong>{{ (focstim_telemetry.ceil_mA || 75).toFixed(1) }} mA</strong></span>
                                            <span v-if="focstim_telemetry.engine === 2 && focstim_telemetry.q_uc !== undefined">Level: <strong>{{ Number(focstim_telemetry.q_uc).toFixed(2) }} / {{ Number(focstim_telemetry.qcap_uc).toFixed(2) }} µC</strong>{{ focstim_telemetry.breather ? ' • breather' : '' }}</span>
                                            <span v-if="focstim_topology === 2">Field e: <strong>{{ Number(focstim_telemetry.ellip || 0).toFixed(2) }}</strong> ({{ focstim_telemetry.hand_abc ? 'A→B→C' : 'C→B→A' }})</span>
                                            <span v-if="(focstim_telemetry.wet_hz || 0) > 5" style="color: #7dd3fc;">💧 Wetting +{{ Math.round(focstim_telemetry.wet_hz) }} Hz</span>
                                            <span>Duty: <strong>{{ Math.round((focstim_telemetry.duty || 0) * 100) }}%</strong></span>
                                            <span>Drive: <strong>{{ (focstim_telemetry.v_drive || 0).toFixed(1) }}V • {{ (focstim_telemetry.temp_C || 28.5).toFixed(1) }}°C</strong></span>
                                        </div>
                                    </template>

                                    <template v-else>
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                Live 4×25ms Sub-Frame Scope
                                            </span>
                                            <span class="coyote-phase-tag xfade" v-if="coyote_is_crossfading_pattern">Pattern Crossfade</span>
                                            <span class="coyote-phase-tag" v-else-if="coyote_in_relief_dip">Refractory Dip</span>
                                            <span class="coyote-phase-tag off-release" v-else-if="coyote_in_off_transient">OFF Transient</span>
                                            <span class="coyote-phase-tag afterglow" v-else-if="coyote_in_afterglow">Afterglow Valley</span>
                                            <span class="coyote-phase-tag accent" v-else-if="coyote_in_peak_accent">Inhale Peak Crest</span>
                                            <span class="coyote-phase-tag" v-else>Steady Active</span>
                                        </div>
                                        <div class="coyote-row-spread">
                                            <span class="coyote-meter-title">
                                                Ch. A • <strong>{{ coyote_live_freq_hz }} Hz</strong> • <strong>{{ coyote_live_wave_pct }}%</strong> Env • Live <strong>{{ coyote_current_strength_a }}/{{ coyote_limit_a }}</strong>
                                            </span>
                                        </div>
                                        <div class="coyote-slice-bars">
                                            <div v-for="(pct, sIdx) in coyote_live_slices_pct" :key="'studio-slice-' + sIdx" class="coyote-slice-col">
                                                <div class="coyote-slice-bar-track" style="height: 36px;">
                                                    <div class="coyote-slice-bar-fill" :style="{ height: Math.min(100, Math.max(4, pct)) + '%' }"></div>
                                                </div>
                                                <span class="coyote-slice-caption">{{ coyote_live_slices_hz[sIdx] || 55 }}Hz ({{ pct }}%)</span>
                                            </div>
                                        </div>

                                        <template v-if="!coyote_channel_a_only">
                                            <div class="coyote-row-spread" style="padding-top: 6px; border-top: 1px dashed rgba(192, 132, 252, 0.25);">
                                                <span class="coyote-meter-title" style="color: #e9d5ff;">
                                                    Ch. B ({{ activeDualChannelModeObj.shortLabel }}) • <strong>{{ coyote_live_freq_hz_b }} Hz</strong> • <strong>{{ coyote_live_wave_pct_b }}%</strong> • Live <strong>{{ coyote_current_strength_b }}/{{ coyote_limit_b }}</strong>
                                                </span>
                                            </div>
                                            <div class="coyote-slice-bars">
                                                <div v-for="(pctB, sIdxB) in coyote_live_slices_pct_b" :key="'studio-slice-b-' + sIdxB" class="coyote-slice-col">
                                                    <div class="coyote-slice-bar-track" style="height: 32px;">
                                                        <div class="coyote-slice-bar-fill channel-b" :style="{ height: Math.min(100, Math.max(4, pctB)) + '%' }"></div>
                                                    </div>
                                                    <span class="coyote-slice-caption" style="color: #d8b4fe;">{{ coyote_live_slices_hz_b[sIdxB] || 18 }}Hz ({{ pctB }}%)</span>
                                                </div>
                                            </div>
                                        </template>
                                    </template>
                                </div>
                            </div>

                            <!-- Right Column: Quick Feel Transport + Climax Escalation & Edge-Hold Console -->
                            <div class="daw-rack-col" :class="{ 'coyote-locked-by-calibration': coyote_calibrating }">
                                <!-- Module 1C: Active Pattern & Engine Transport -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Active Feel &amp; Engine Transport
                                        </span>
                                        <div style="display: flex; align-items: center; gap: 5px;">
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="font-size: 0.68rem; padding: 2px 8px;"
                                                @click="coyote_advance_pattern_now()"
                                                title="Crossfade (1.8s) to the next receptor pattern in the rotation pool right now"
                                            >
                                                Next Pattern ⏭
                                            </button>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="font-size: 0.68rem; padding: 2px 8px;"
                                                @click="setStudioTab('synth')"
                                                title="Open Synth &amp; Spatial tab for full carrier, rotation pool &amp; 2D field controls"
                                            >
                                                Edit Synth →
                                            </button>
                                        </div>
                                    </div>

                                    <select
                                        v-if="hardware_backend === 'focstim_v4'"
                                        class="submenu-select"
                                        :value="coyote_receptor_mode"
                                        @change="coyote_select_receptor_mode($event.target.value)"
                                    >
                                        <optgroup v-for="cat in focstimModesByCategory" :key="'perf-' + cat.id" :label="cat.name">
                                            <option v-for="rm in cat.modes" :key="rm.id" :value="rm.id">
                                                {{ rm.name }}
                                            </option>
                                        </optgroup>
                                    </select>
                                    <select
                                        v-else
                                        class="submenu-select"
                                        :value="coyote_receptor_mode"
                                        @change="coyote_select_receptor_mode($event.target.value)"
                                    >
                                        <optgroup v-for="cat in coyoteModesByCategory" :key="'perf-coy-' + cat.id" :label="cat.name">
                                            <option v-for="rm in cat.modes" :key="'perf-coy-' + rm.id" :value="rm.id">
                                                {{ rm.name }}
                                            </option>
                                        </optgroup>
                                    </select>

                                    <div style="display: flex; align-items: center; gap: 6px; margin-top: 2px;">
                                        <button type="button" class="submenu-btn secondary" style="height: 30px; font-size: 0.74rem;" @click="coyote_stop()">⏹ Stop Engine</button>
                                        <button type="button" class="submenu-btn primary" style="height: 30px; font-size: 0.74rem;" @click="coyote_start()">
                                            {{ coyote_active ? '↻ Update Pattern Engine' : '▶ Start Pattern Engine' }}
                                        </button>
                                    </div>
                                </div>

                                <!-- Module 1D: 4-Profile Climax Escalation & Edge-Hold Console -->
                                <div class="daw-module-card accent-rose">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Climax Escalation &amp; Edge Console
                                        </span>
                                        <span class="daw-digital-readout">
                                            {{ coyote_climax_active ? (coyote_climax_label + ' • ' + coyote_climax_wave_hz + 'Hz (' + coyote_climax_remaining_sec + 's)') : 'Plateau (Idle)' }}
                                        </span>
                                    </div>

                                    <!-- 4-Profile Climax Selector (Both Backends) -->
                                    <div class="focstim-climax-profile-bar" role="group" aria-label="Climax Profile Selector" style="margin-bottom: 2px;">
                                        <button
                                            v-for="prof in focstim_climax_profiles"
                                            :key="prof.id"
                                            type="button"
                                            class="focstim-climax-profile-pill"
                                            :class="{ active: coyote_climax_profile === prof.id }"
                                            @click="coyote_select_climax_profile(prof.id)"
                                            :title="prof.description"
                                        >
                                            <div>{{ prof.shortLabel }}</div>
                                            <div style="font-size: 0.59rem; font-weight: 500; opacity: 0.78;">{{ prof.badge }}</div>
                                        </button>
                                    </div>

                                    <!-- Live Autonomous Edge-Surf & Glans Shield Banners -->
                                    <div v-if="coyote_climax_active && coyote_climax_profile === 'autonomous_edge_surf' && coyote_climax_stage === 'wind_up'" class="focstim-edge-surf-banner" style="margin-bottom: 2px;">
                                        🔄 Autonomous Edge-Surf • Cycle #{{ coyote_edge_surf_cycles + 1 }}
                                        <template v-if="coyote_edge_surf_ratchet_pct > 0"> (+{{ coyote_edge_surf_ratchet_pct }}% ratchet)</template>
                                        • {{ coyote_edge_surf_in_hold ? ('Auto Edge-Hold ' + coyote_edge_surf_hold_rem + 's') : 'Building to 85% Edge' }} — Loops indefinitely until you click <strong>Summit</strong>
                                    </div>

                                    <div v-if="coyote_glans_shield_active" class="focstim-glans-shield-banner" style="margin-bottom: 2px;">
                                        🛡️ Glans Refractory Shield Active — Weight shifted 85% to Perineum C + Scrotum B (1500 Hz Velvet Swell, Glans A ≤ 15%)
                                    </div>

                                    <!-- Stage Pills + Progress -->
                                    <div class="coyote-cal-stage-pills">
                                        <button
                                            v-for="cs in coyote_climax_stages"
                                            :key="cs.id"
                                            type="button"
                                            class="coyote-cal-stage-pill"
                                            :class="{ active: coyote_climax_stage === cs.id }"
                                            @click="coyote_set_climax_stage(cs.id)"
                                            :title="cs.description"
                                        >
                                            {{ cs.shortLabel }}
                                        </button>
                                    </div>
                                    <div v-if="coyote_climax_active" class="breath-gauge-track" style="height: 5px;">
                                        <div
                                            class="breath-gauge-bar inhale"
                                            :style="{ width: coyote_climax_progress_pct + '%', background: 'linear-gradient(90deg, #f43f5e, #f59e0b)' }"
                                        ></div>
                                    </div>

                                    <!-- Primary Climax Action Buttons -->
                                    <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                                        <button
                                            type="button"
                                            class="submenu-btn primary"
                                            style="flex: 1; height: 32px; padding: 0 8px; font-size: 0.72rem; background: linear-gradient(135deg, #e11d48, #be123c) !important;"
                                            @click="coyote_start_climax_escalation()"
                                        >
                                            🔥 Wind-Up ({{ coyote_climax_windup_sec }}s) [W]
                                        </button>
                                        <button
                                            type="button"
                                            class="submenu-btn primary"
                                            style="flex: 1; height: 32px; padding: 0 8px; font-size: 0.72rem; background: linear-gradient(135deg, #d97706, #b45309) !important;"
                                            @click="coyote_trigger_climax_summit()"
                                        >
                                            ⚡ Summit ({{ coyote_climax_summit_sec }}s) [U]
                                        </button>
                                        <button
                                            type="button"
                                            class="submenu-btn secondary"
                                            style="height: 32px; padding: 0 9px; font-size: 0.72rem; border: 1px solid rgba(251, 191, 36, 0.5); color: #fde68a;"
                                            @click="focstim_trigger_contraction()"
                                            title="Press at the moment climax begins. Jumps to summit if needed, holds full drive for 2s, then starts the decelerating contraction series. Hotkey: N"
                                        >
                                            ⚡ Now [N]
                                        </button>
                                        <button
                                            v-if="coyote_climax_active"
                                            type="button"
                                            class="submenu-btn secondary"
                                            style="height: 32px; padding: 0 10px; font-size: 0.72rem;"
                                            @click="coyote_stop_climax_escalation()"
                                        >
                                            ⏹ Stop [P]
                                        </button>
                                    </div>

                                    <!-- Edge & Hold Bar -->
                                    <div style="display: flex; gap: 6px; flex-wrap: wrap; align-items: center;">
                                        <button
                                            type="button"
                                            class="submenu-btn secondary"
                                            style="height: 30px; padding: 0 10px; font-size: 0.72rem; border: 1px solid rgba(56, 189, 248, 0.5); color: #bae6fd;"
                                            @click="coyote_edge_hold()"
                                            title="I'm close: drops to slow 20/s hold rhythm at reduced level, holds, then restores and rebuilds. Hotkey: E"
                                        >
                                            {{ coyote_edge_active ? (coyote_edge_phase === 'hold' ? '◔ Holding ' : '◔ Rebuilding ') + coyote_edge_remaining_sec + 's' : "◔ I'm Close — Edge &amp; Hold [E]" }}
                                        </button>
                                        <button
                                            v-if="coyote_edge_active && coyote_edge_phase === 'hold'"
                                            type="button"
                                            class="submenu-btn secondary"
                                            style="height: 30px; padding: 0 10px; font-size: 0.72rem;"
                                            @click="coyote_edge_resume()"
                                            title="End the hold now and start rebuilding. Hotkey: R"
                                        >
                                            Resume [R]
                                        </button>
                                        <span v-if="coyote_edge_count > 0" style="font-size: 0.68rem; color: #94a3b8;">
                                            {{ coyote_edge_count }} edge{{ coyote_edge_count === 1 ? '' : 's' }} this session
                                        </span>
                                    </div>

                                    <!-- Live Session Load / Dose & Climax Headroom Reserve Strip (Both Backends) -->
                                    <div
                                        v-if="hardware_backend === 'focstim_v4'"
                                        style="display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-top: 6px; padding: 6px 8px; border-radius: 6px; background: rgba(2, 6, 23, 0.55); border: 1px solid rgba(148, 163, 184, 0.16); font-size: 0.68rem; color: #cbd5e1;"
                                        title="Tracks cumulative Glans A RMS dose (nominal ~240 mA·min benchmark) and Climax Headroom Reserve to prevent late-session desensitization."
                                    >
                                        <span>
                                            Glans Dose: <strong>{{ focstim_dose.glansDoseMaMin }} mA·m</strong>
                                            • 10m Avg: <strong>{{ focstim_dose.rolling10mGlansRmsMa }} mA</strong>
                                            <span
                                                style="margin-left: 5px; padding: 1px 6px; border-radius: 999px; font-weight: 700; font-size: 0.63rem;"
                                                :style="focstim_dose.fatigueLevel === 'saturated'
                                                    ? 'background: rgba(239, 68, 68, 0.25); color: #fca5a5;'
                                                    : (focstim_dose.fatigueLevel === 'elevated'
                                                        ? 'background: rgba(245, 158, 11, 0.25); color: #fcd34d;'
                                                        : (focstim_dose.fatigueLevel === 'warm'
                                                            ? 'background: rgba(56, 189, 248, 0.2); color: #7dd3fc;'
                                                            : 'background: rgba(16, 185, 129, 0.2); color: #6ee7b7;'))"
                                            >
                                                {{ focstim_dose.fatigueLevel === 'saturated' ? 'Saturated — Take Breather' : (focstim_dose.fatigueLevel === 'elevated' ? 'Elevated Load' : (focstim_dose.fatigueLevel === 'warm' ? 'Sweet Spot' : 'Fresh')) }}
                                            </span>
                                        </span>
                                        <span style="display: flex; align-items: center; gap: 6px;">
                                            <span v-if="focstim_dose.reserveActive" style="color: #c4b5fd;">Reserve {{ focstim_dose.climaxReservePct }}% (Plateau ≤ {{ focstim_dose.plateauCeil }})</span>
                                            <span v-if="focstim_dose.adaptPausedByGuard" style="color: #fcd34d;">Creep Paused</span>
                                            <button type="button" class="coyote-step-btn" style="padding: 1px 5px; font-size: 0.62rem;" @click="focstim_reset_glans_dose()" title="Reset session Glans dose counter">↺</button>
                                        </span>
                                    </div>
                                    <div
                                        v-else
                                        style="display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-top: 6px; padding: 6px 8px; border-radius: 6px; background: rgba(2, 6, 23, 0.55); border: 1px solid rgba(148, 163, 184, 0.16); font-size: 0.68rem; color: #cbd5e1;"
                                        title="Tracks cumulative Coyote 3.0 session load (strength × duty × min) and Climax Headroom Reserve."
                                    >
                                        <span>
                                            Session Load: <strong>{{ (coyote_dose?.totalDoseMin ?? 0).toFixed(1) }}</strong>
                                            (A: <strong>{{ (coyote_dose?.doseAMin ?? 0).toFixed(1) }}</strong><template v-if="!coyote_channel_a_only"> • B: <strong>{{ (coyote_dose?.doseBMin ?? 0).toFixed(1) }}</strong></template>)
                                        </span>
                                        <span style="color: #c4b5fd;">
                                            Reserve {{ focstim_climax_reserve_pct }}%
                                        </span>
                                    </div>

                                    <!-- Collapsible Edge & Climax Fine-Tuning Parameters -->
                                    <details class="focstim-details" style="margin: 2px 0 0 0;">
                                        <summary>⚙️ Climax &amp; Edge Timing / Boost ({{ coyote_climax_windup_sec }}s / {{ coyote_climax_summit_sec }}s / +{{ coyote_climax_power_boost_pct }}% • Reserve {{ focstim_climax_reserve_pct }}% • Edge {{ coyote_edge_hold_sec }}s @ {{ coyote_edge_level_pct }}%)</summary>
                                        <div class="coyote-dual-grid" style="margin-top: 6px; padding-bottom: 6px; border-bottom: 1px dashed rgba(148, 163, 184, 0.2);">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="How long the reduced hold lasts before climbing back.">Edge Hold: {{ coyote_edge_hold_sec }}s</label>
                                                <input class="submenu-input" type="range" min="5" max="120" step="5" v-model.number="coyote_edge_hold_sec" @input="coyote_update_edge_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Level during the hold, as a share of normal level.">Edge Level: {{ coyote_edge_level_pct }}%</label>
                                                <input class="submenu-input" type="range" min="30" max="90" step="5" v-model.number="coyote_edge_level_pct" @input="coyote_update_edge_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="How long the level takes to climb back after hold.">Edge Rebuild: {{ coyote_edge_rebuild_sec }}s</label>
                                                <input class="submenu-input" type="range" min="5" max="90" step="5" v-model.number="coyote_edge_rebuild_sec" @input="coyote_update_edge_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Ramps Target Power above baseline during Wind-Up &amp; Summit (strictly <= Hard Ceiling)">Climax Boost: +{{ coyote_climax_power_boost_pct }}%</label>
                                                <input class="submenu-input" type="range" min="0" max="80" step="5" v-model.number="coyote_climax_power_boost_pct" @input="coyote_update_climax_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Reserves the top N% of Hard Ceiling during plateau so Wind-Up &amp; Summit always deliver a strong upward surge (0% = off).">Climax Headroom Reserve: {{ focstim_climax_reserve_pct }}%</label>
                                                <input class="submenu-input" type="range" min="0" max="30" step="5" v-model.number="focstim_climax_reserve_pct" @input="hardware_backend === 'focstim_v4' ? focstim_update_esp_settings() : _persistCoyoteActiveState()"/>
                                            </div>
                                        </div>
                                        <div class="coyote-dual-grid" style="margin-top: 6px;">
                                            <div class="submenu-row">
                                                <label class="submenu-label">Wind-Up: {{ coyote_climax_windup_sec }}s</label>
                                                <input class="submenu-input" type="range" min="15" max="120" step="5" v-model.number="coyote_climax_windup_sec" @input="coyote_update_climax_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Summit Burst: {{ coyote_climax_summit_sec }}s</label>
                                                <input class="submenu-input" type="range" min="15" max="90" step="5" v-model.number="coyote_climax_summit_sec" @input="coyote_update_climax_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Afterglow: {{ coyote_climax_afterglow_sec }}s</label>
                                                <input class="submenu-input" type="range" min="10" max="90" step="5" v-model.number="coyote_climax_afterglow_sec" @input="coyote_update_climax_config()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Stage-3 afterglow landing target as % of pre-climax baseline power">Stage 3 Landing: {{ Number(focstim_landing_pct).toFixed(0) }}%</label>
                                                <input class="submenu-input" type="range" min="50" max="100" step="1" v-model.number="focstim_landing_pct" @input="hardware_backend === 'focstim_v4' ? focstim_update_esp_settings() : _persistCoyoteActiveState()"/>
                                            </div>
                                        </div>
                                        <div class="coyote-row-spread" style="margin-top: 6px; flex-wrap: wrap;">
                                            <label class="coyote-check-item" style="margin: 0;">
                                                <input type="checkbox" v-model="coyote_climax_autoswitch" @change="coyote_update_climax_config()"/>
                                                <span>Auto-Switch Climax Modes</span>
                                            </label>
                                            <div v-if="coyote_climax_latency_count > 0" style="display: flex; align-items: center; gap: 6px;">
                                                <span style="font-size: 0.66rem; color: #94a3b8;">Median: {{ coyote_climax_latency_median_sec }}s ({{ coyote_climax_latency_count }})</span>
                                                <button type="button" class="coyote-step-btn" style="padding: 2px 7px; font-size: 0.66rem;" :disabled="coyote_climax_latency_count < 3" @click="coyote_apply_learned_climax_timing()">Fit timing</button>
                                                <button type="button" class="coyote-step-btn" style="padding: 2px 7px; font-size: 0.66rem;" @click="coyote_clear_climax_latency()">Clear</button>
                                            </div>
                                        </div>
                                    </details>
                                </div>
                            </div>
                        </div>

                        <!-- =================================================================
                             TAB 2: SYNTH & SPATIAL (Oscillators, Carrier, Rotation & 2D Field)
                             ================================================================= -->
                        <div v-else-if="active_studio_tab === 'synth'" class="daw-rack-grid" :class="{ 'coyote-locked-by-calibration': coyote_calibrating }">
                            <!-- Left Column: Mechanoreceptor Profile/Rotation + Waveform/Carrier -->
                            <div class="daw-rack-col">
                                <!-- Module 2A: Mechanoreceptor Profile & Nerve Rotation -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Mechanoreceptor Profile &amp; Nerve Rotation
                                        </span>
                                        <button
                                            type="button"
                                            class="coyote-step-btn"
                                            style="font-size: 0.69rem; padding: 2px 8px;"
                                            @click="coyote_advance_pattern_now()"
                                            title="Crossfade (1.8s) to the next receptor pattern in the rotation pool right now"
                                        >
                                            Next Pattern ⏭
                                        </button>
                                    </div>

                                    <select
                                        v-if="hardware_backend === 'focstim_v4'"
                                        class="submenu-select"
                                        :value="coyote_receptor_mode"
                                        @change="coyote_select_receptor_mode($event.target.value)"
                                    >
                                        <optgroup v-for="cat in focstimModesByCategory" :key="cat.id" :label="cat.name">
                                            <option v-for="rm in cat.modes" :key="rm.id" :value="rm.id">
                                                {{ rm.name }}
                                            </option>
                                        </optgroup>
                                    </select>
                                    <select
                                        v-else
                                        class="submenu-select"
                                        :value="coyote_receptor_mode"
                                        @change="coyote_select_receptor_mode($event.target.value)"
                                    >
                                        <optgroup v-for="cat in coyoteModesByCategory" :key="'synth-coy-' + cat.id" :label="cat.name">
                                            <option v-for="rm in cat.modes" :key="'synth-coy-' + rm.id" :value="rm.id">
                                                {{ rm.name }}
                                            </option>
                                        </optgroup>
                                    </select>

                                    <div class="coyote-row-spread" style="margin-top: 4px;">
                                        <label class="submenu-label" style="margin: 0;">Auto Pattern Switching</label>
                                        <span class="coyote-subnote" style="margin: 0;">1.8s Cosine X-Fade</span>
                                    </div>
                                    <select
                                        class="submenu-select"
                                        v-model="coyote_pattern_switch_mode"
                                        @change="coyote_update_settings('pattern_mode')"
                                    >
                                        <option value="manual">Manual (Hold Active Profile)</option>
                                        <option value="breath_sequential">Breath-Quantized Rotation (Sequential)</option>
                                        <option value="breath_shuffle">Breath-Quantized Rotation (Shuffle Pool)</option>
                                        <option value="timed_sequential">Timed Interval Rotation (Sequential)</option>
                                        <option value="timed_shuffle">Timed Interval Rotation (Shuffle Pool)</option>
                                    </select>

                                    <div v-if="coyote_pattern_switch_mode !== 'manual'" style="margin-top: 4px;">
                                        <div v-if="coyote_pattern_switch_mode === 'breath_sequential' || coyote_pattern_switch_mode === 'breath_shuffle'" class="submenu-row">
                                            <label class="submenu-label">Rotate Every: {{ coyote_pattern_switch_cycles }} Breath Cycles</label>
                                            <input class="submenu-input" type="range" min="1" max="16" step="1" v-model.number="coyote_pattern_switch_cycles" @input="coyote_update_settings('switch_cycles')"/>
                                        </div>
                                        <div v-else class="submenu-row">
                                            <label class="submenu-label">Rotate Every: {{ coyote_pattern_switch_sec }}s</label>
                                            <input class="submenu-input" type="range" min="10" max="180" step="5" v-model.number="coyote_pattern_switch_sec" @input="coyote_update_settings('switch_sec')"/>
                                        </div>
                                        <div class="coyote-pool-pills-wrap">
                                            <span class="coyote-subnote" style="width: 100%;">Active Nerve-Group Pool (click to toggle):</span>
                                            <template v-if="hardware_backend === 'focstim_v4'">
                                                <template v-for="cat in focstimModesByCategory" :key="'cat-pool-' + cat.id">
                                                    <span class="focstim-cat-group-label">{{ cat.name }}</span>
                                                    <button
                                                        v-for="rm in cat.modes"
                                                        :key="'studio-pool-v3-' + rm.id"
                                                        type="button"
                                                        class="coyote-pool-pill"
                                                        :class="{
                                                            active: (coyote_pattern_rotation_pool || []).includes(rm.id),
                                                            current: coyote_receptor_mode === rm.id
                                                        }"
                                                        @click="coyote_toggle_rotation_pool_mode(rm.id)"
                                                        :title="rm.description"
                                                    >
                                                        {{ rm.badge }}
                                                    </button>
                                                </template>
                                            </template>
                                            <template v-else>
                                                <button
                                                    v-for="rm in coyote_receptor_modes"
                                                    :key="'studio-pool-' + rm.id"
                                                    type="button"
                                                    class="coyote-pool-pill"
                                                    :class="{
                                                        active: (coyote_pattern_rotation_pool || []).includes(rm.id),
                                                        current: coyote_receptor_mode === rm.id
                                                    }"
                                                    @click="coyote_toggle_rotation_pool_mode(rm.id)"
                                                    :title="rm.description"
                                                >
                                                    {{ rm.badge }}
                                                </button>
                                            </template>
                                        </div>
                                    </div>
                                </div>

                                <!-- Module 2B: Waveform & Carrier Synthesis -->
                                <div class="daw-module-card accent-emerald">
                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                FOC-Stim Carrier &amp; Voice Synthesis
                                            </span>
                                            <span class="daw-digital-readout">
                                                {{ focstim_engine === 2 ? 'Spec v2 (Q₀)' : 'Spec v1 (3-Voice)' }}
                                            </span>
                                        </div>

                                        <div class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Engine 2 follows Research Spec v2 (Q0 charge units, time-shared dominant + gap-fill voices). Engine 1 is simultaneous 3-voice triad.">Synthesis Engine</label>
                                                <select class="submenu-select" v-model.number="focstim_engine" @change="focstim_update_esp_settings()">
                                                    <option :value="2">Engine 2 — Research Spec v2</option>
                                                    <option :value="1">Engine 1 — Original 3-Voice</option>
                                                </select>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Paired Macro (0), Direct 3-Voice Override (1), or Standalone Untethered (2)">Synthesis Source</label>
                                                <select class="submenu-select" :value="focstim_synth_source" @change="focstim_select_synth_source($event.target.value)">
                                                    <option v-for="ss in focstim_synth_sources" :key="ss.id" :value="ss.id">
                                                        {{ ss.shortLabel }}
                                                    </option>
                                                </select>
                                            </div>
                                        </div>

                                        <div v-if="focstim_engine === 2" class="submenu-row">
                                            <label class="submenu-label" title="Mode 8 (Pudendal Reflex Wave) feel variant">Mode 8 (Pudendal Reflex) Variant</label>
                                            <select class="submenu-select" v-model.number="focstim_m8v" @change="focstim_update_esp_settings()">
                                                <option :value="0">Smooth (33/s + mid-gap fill)</option>
                                                <option :value="1">Doublet Flutter (5 ms gap)</option>
                                                <option :value="2">20/s Triplets (Human Arousal)</option>
                                            </select>
                                        </div>

                                        <div class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Crisp = default carrier &amp; burst length. Toward Full: lower carriers and longer bursts.">
                                                    Texture: <strong>{{ focstim_texture <= 0.02 ? 'Crisp' : (focstim_texture >= 0.98 ? 'Full' : Math.round(focstim_texture * 100) + '%') }}</strong>
                                                </label>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.05" v-model.number="focstim_texture" @input="focstim_update_esp_settings()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Engine 2 Continuity (Rule 4 silent gap bound) / Engine 1 Voice Focus">
                                                    Continuity: <strong>{{ focstim_character <= 0.02 ? 'Layered' : (focstim_character >= 0.98 ? 'Smooth' : Math.round(focstim_character * 100) + '%') }}</strong>
                                                </label>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.05" v-model.number="focstim_character" @input="focstim_update_esp_settings()"/>
                                            </div>
                                        </div>

                                        <div v-if="focstim_engine === 1" class="submenu-row">
                                            <label class="submenu-label" title="Engine 1 only: lifts every firing burst to >= floor x output level.">
                                                Per-Pulse Floor (Engine 1): <strong>{{ focstim_pulse_floor <= 0.005 ? 'Off' : Math.round(focstim_pulse_floor * 100) + '% of level' }}</strong>
                                            </label>
                                            <input class="submenu-input" type="range" min="0" max="0.9" step="0.05" v-model.number="focstim_pulse_floor" @input="focstim_update_esp_settings()"/>
                                        </div>

                                        <div class="coyote-row-spread" style="padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.08);">
                                            <label class="coyote-check-item" style="margin: 0; font-weight: 600;">
                                                <input type="checkbox" v-model="coyote_iso_sensation_balance" @change="coyote_update_settings('iso_balance')"/>
                                                <span>Iso-Sensation Burst-Rate Contour (15/33/60 Hz)</span>
                                            </label>
                                            <span class="daw-digital-readout">×{{ (coyote_iso_scale_factor || 1.0).toFixed(2) }}</span>
                                        </div>
                                    </template>

                                    <template v-else>
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                Coyote 4×25ms Carrier &amp; 0xBF Balance
                                            </span>
                                            <span class="daw-digital-readout">{{ coyote_freq_min_hz }}–{{ coyote_freq_max_hz }} Hz</span>
                                        </div>
                                        <div class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label">Min Freq: {{ coyote_freq_min_hz }} Hz</label>
                                                <input class="submenu-input" type="range" min="1" max="100" step="1" v-model.number="coyote_freq_min_hz" @input="coyote_update_settings('min_freq')"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Max Freq: {{ coyote_freq_max_hz }} Hz</label>
                                                <input class="submenu-input" type="range" min="1" max="100" step="1" v-model.number="coyote_freq_max_hz" @input="coyote_update_settings('max_freq')"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Steady Floor: {{ coyote_steady_floor_pct }}%</label>
                                                <input class="submenu-input" type="range" min="35" max="92" step="1" v-model.number="coyote_steady_floor_pct" @input="coyote_update_settings('floor')"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Steady Ceiling: {{ coyote_steady_ceiling_pct }}%</label>
                                                <input class="submenu-input" type="range" min="50" max="100" step="1" v-model.number="coyote_steady_ceiling_pct" @input="coyote_update_settings('ceiling')"/>
                                            </div>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">25ms Anti-Desensitization Variation: {{ Math.round(coyote_micro_variation * 100) }}%</label>
                                            <input class="submenu-input" type="range" min="0.04" max="0.40" step="0.02" v-model.number="coyote_micro_variation" @input="coyote_update_settings('variation')"/>
                                        </div>
                                        <div style="padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.08);">
                                            <div class="coyote-row-spread" style="margin-bottom: 4px;">
                                                <label class="coyote-check-item" style="margin: 0; font-weight: 600;">
                                                    <input type="checkbox" v-model="coyote_iso_sensation_balance" @change="coyote_update_settings('iso_balance')"/>
                                                    <span>Dynamic Iso-Sensation Contour (15/33/60 Hz)</span>
                                                </label>
                                                <span class="daw-digital-readout">
                                                    A ×{{ (coyote_iso_scale_factor || 1.0).toFixed(2) }}<template v-if="!coyote_channel_a_only"> • B ×{{ (coyote_iso_scale_factor_b || 1.0).toFixed(2) }}</template>
                                                </span>
                                            </div>
                                            <div class="coyote-dual-grid">
                                                <div class="submenu-row">
                                                    <label class="submenu-label">0xBF Ch.A Freq Bal: {{ coyote_freq_balance_a }}</label>
                                                    <input class="submenu-input" type="range" min="0" max="255" step="5" v-model.number="coyote_freq_balance_a" @input="coyote_update_settings('hw_balance')"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">0xBF Ch.A Width Bal: {{ coyote_int_balance_a }}</label>
                                                    <input class="submenu-input" type="range" min="0" max="255" step="5" v-model.number="coyote_int_balance_a" @input="coyote_update_settings('hw_balance')"/>
                                                </div>
                                                <template v-if="!coyote_channel_a_only">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label" style="color: #d8b4fe;">0xBF Ch.B Freq Bal: {{ coyote_freq_balance_b }}</label>
                                                        <input class="submenu-input" type="range" min="0" max="255" step="5" v-model.number="coyote_freq_balance_b" @input="coyote_update_settings('hw_balance')"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label" style="color: #d8b4fe;">0xBF Ch.B Width Bal: {{ coyote_int_balance_b }}</label>
                                                        <input class="submenu-input" type="range" min="0" max="255" step="5" v-model.number="coyote_int_balance_b" @input="coyote_update_settings('hw_balance')"/>
                                                    </div>
                                                </template>
                                            </div>
                                        </div>
                                    </template>

                                    <div class="submenu-actions" style="margin-top: 4px; padding-top: 8px;">
                                        <button type="button" class="submenu-btn secondary" style="height: 32px; font-size: 0.76rem;" @click="coyote_stop()">Stop Engine</button>
                                        <button type="button" class="submenu-btn primary" style="height: 32px; font-size: 0.76rem;" @click="coyote_start()">
                                            {{ coyote_active ? 'Update Pattern Engine' : 'Start Pattern Engine' }}
                                        </button>
                                    </div>
                                </div>
                            </div>

                            <!-- Right Column: Spatial Routing & 2D Field / Dual-Channel B -->
                            <div class="daw-rack-col">
                                <div class="daw-module-card accent-violet">
                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                Electrode Topology &amp; 2D Spatial Field
                                            </span>
                                            <span class="daw-digital-readout">{{ activeFocStimTopologyObj.shortLabel }}</span>
                                        </div>

                                        <div class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label">Electrode Topology</label>
                                                <select class="submenu-select" :value="focstim_topology" @change="focstim_select_topology($event.target.value)">
                                                    <option v-for="tp in focstim_topologies" :key="tp.id" :value="tp.id">{{ tp.name }}</option>
                                                </select>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="6 purpose-built 3P midline choreographies (C Perineum → B Scrotum → A Glans)">3P Spatial Routing Mode</label>
                                                <select class="submenu-select" :value="focstim_spatial_mode" @change="focstim_select_spatial_mode($event.target.value)">
                                                    <option v-for="sm in focstim_spatial_modes" :key="sm.id" :value="sm.id">{{ sm.name }}</option>
                                                </select>
                                            </div>
                                        </div>
                                        <div v-if="activeFocStimSpatialModeObj" style="font-size: 0.66rem; color: #94a3b8;">
                                            {{ activeFocStimSpatialModeObj.description }}
                                        </div>

                                        <div v-if="focstim_topology === 2" class="coyote-dual-grid" style="padding-top: 6px; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="B-Guard Scrotum Attenuation Cap: limits max relative drive on Channel B (Scrotum) so Channel A (Glans/Tip) stays dominant and comfortable.">
                                                    Scrotum B Cap (B-Guard): <strong>{{ Math.round(Number(focstim_scrotum_b_cap) * 100) }}%</strong>
                                                </label>
                                                <input class="submenu-input" type="range" min="0.15" max="1.0" step="0.05" v-model.number="focstim_scrotum_b_cap" @input="focstim_update_esp_settings()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Pins focus directly onto Channel A (Glans/Tip) with Perineum C return and Channel B minimized — no manual 2D pan required.">
                                                    Tip-Lock (Ch. A Focus)
                                                </label>
                                                <button type="button" class="coyote-step-btn" style="font-size: 0.70rem; padding: 4px 10px; width: 100%;" :style="focstim_tip_lock_en ? 'border-color:#34d399;background:rgba(16,185,129,0.22);color:#ecfdf5;font-weight:700;' : ''" @click="focstim_tip_lock_en = !focstim_tip_lock_en; focstim_update_esp_settings()">
                                                    {{ focstim_tip_lock_en ? '🎯 Tip-Lock ON (Ch. A Primary)' : '🎯 Lock Tip (Ch. A)' }}
                                                </button>
                                            </div>
                                        </div>

                                        <div v-if="focstim_topology === 2" class="coyote-dual-grid" style="padding-top: 6px; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="2D Intra-Burst Clarke Field Ellipticity: -1 = Auto per mode, 0% = linear dipole, 100% = full 120° rotating vortex field.">
                                                    2D Carrier Field: <strong>{{ Number(focstim_carrier_ellip) < 0 ? 'Auto' : (Math.round(Number(focstim_carrier_ellip) * 100) + '% Ellip') }}</strong>
                                                </label>
                                                <div style="display: flex; gap: 4px; align-items: center;">
                                                    <button type="button" class="coyote-step-btn" style="font-size: 0.62rem; padding: 2px 6px;" :style="Number(focstim_carrier_ellip) < 0 ? 'border-color:#60a5fa;color:#fff;' : ''" @click="focstim_carrier_ellip = -1; focstim_update_esp_settings()">Auto</button>
                                                    <input class="submenu-input" type="range" min="0" max="1" step="0.05" :value="Number(focstim_carrier_ellip) < 0 ? 0.5 : focstim_carrier_ellip" @input="focstim_carrier_ellip = Number($event.target.value); focstim_update_esp_settings()"/>
                                                </div>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Rotation Handedness</label>
                                                <select class="submenu-select" v-model.number="focstim_carrier_hand" @change="focstim_update_esp_settings()">
                                                    <option :value="-1">Auto (Mode Default)</option>
                                                    <option :value="0">Ascending (C→B→A Root-to-Tip)</option>
                                                    <option :value="1">Descending (A→B→C Tip-to-Root)</option>
                                                </select>
                                            </div>
                                        </div>

                                        <!-- 3P / 4P 2-D Spatial Modulator -->
                                        <div v-if="focstim_topology >= 2" style="padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.08);">
                                            <div class="coyote-row-spread" style="margin-bottom: 5px;">
                                                <label class="submenu-label" style="margin: 0; font-weight: 700; color: #c4b5fd;">
                                                    🧭 {{ focstim_topology >= 3 ? '4-Phase' : '3-Phase' }} 2-D Spatial Modulator
                                                </label>
                                                <span v-if="focstim_pan2d_mode !== 'off'" class="daw-digital-readout">
                                                    Ch. {{ ['A', 'B', 'C', 'D'][focstim_pan_active_elec] || 'A' }} ({{ Number(focstim_pan_live_x).toFixed(2) }}, {{ Number(focstim_pan_live_y).toFixed(2) }})
                                                </span>
                                            </div>
                                            <select class="submenu-select" v-model="focstim_pan2d_mode" @change="focstim_update_esp_settings()">
                                                <option value="off">Off (Neutral Center / Equal Electrodes)</option>
                                                <option value="orbit">Spatial Modulator Cycle (Multi-Electrode LFO)</option>
                                                <option value="breath">Breath-Synchronized Spatial Modulator</option>
                                                <option value="ocular">Follow Bilateral Ocular Pacer (Layout Editor)</option>
                                                <option value="manual">Manual X / Y Focus Point</option>
                                            </select>

                                            <template v-if="focstim_pan2d_mode !== 'off'">
                                                <!-- Live Per-Electrode Focus Readout Bars -->
                                                <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(60px, 1fr)); gap: 5px; margin: 6px 0; padding: 6px 8px; border-radius: 7px; background: rgba(2, 6, 23, 0.72); border: 1px solid rgba(96, 165, 250, 0.22);">
                                                    <div v-for="(lbl, eIdx) in (focstim_topology >= 3 ? ['Ch. A', 'Ch. B', 'Ch. C', 'Ch. D'] : ['Ch. A', 'Ch. B', 'Ch. C'])" :key="'pan-elec-' + eIdx" style="display: flex; flex-direction: column; gap: 2px;">
                                                        <div style="display: flex; justify-content: space-between; font-size: 0.65rem; font-weight: 700;" :style="{ color: focstim_pan_active_elec === eIdx ? '#34d399' : '#cbd5e1' }">
                                                            <span>{{ lbl }}</span>
                                                            <span>{{ focstim_pan_live_focus[eIdx] ?? 100 }}%</span>
                                                        </div>
                                                        <div style="height: 5px; border-radius: 999px; background: rgba(30, 41, 59, 0.9); overflow: hidden;">
                                                            <div :style="{ width: Math.min(100, Math.max(8, focstim_pan_live_focus[eIdx] ?? 100)) + '%', height: '100%', background: focstim_pan_active_elec === eIdx ? 'linear-gradient(90deg, #10b981, #34d399)' : '#3b82f6' }"></div>
                                                        </div>
                                                    </div>
                                                </div>

                                                <!-- Quick Focus Presets -->
                                                <div v-if="focstim_pan2d_mode === 'orbit' || focstim_pan2d_mode === 'breath'" style="margin-bottom: 5px;">
                                                    <div style="display: flex; flex-wrap: wrap; gap: 4px;">
                                                        <button type="button" class="coyote-step-btn" style="font-size: 0.65rem; padding: 2px 7px;" @click="focstim_apply_spatial_preset('equal_orbit')">Equal Cycle</button>
                                                        <button type="button" class="coyote-step-btn" style="font-size: 0.65rem; padding: 2px 7px; border-color: rgba(52, 211, 153, 0.45); color: #a7f3d0;" @click="focstim_apply_spatial_preset('ac_focus_fast_b')">A+C Peak (Fast B)</button>
                                                        <button type="button" class="coyote-step-btn" style="font-size: 0.65rem; padding: 2px 7px; border-color: rgba(96, 165, 250, 0.45); color: #bfdbfe;" @click="focstim_apply_spatial_preset('a_anchor_fast_bc')">Ch. A Anchor (Fast B→C)</button>
                                                        <button type="button" class="coyote-step-btn" style="font-size: 0.65rem; padding: 2px 7px;" @click="focstim_apply_spatial_preset('posterior_bc_focus')">B+C Focus</button>
                                                    </div>
                                                </div>

                                                <!-- Manual X/Y -->
                                                <div v-if="focstim_pan2d_mode === 'manual'" class="coyote-dual-grid" style="margin-top: 4px;">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Pan X (Left ↔ Right): {{ Number(focstim_pan_manual_x).toFixed(2) }}</label>
                                                        <input class="submenu-input" type="range" min="-1" max="1" step="0.05" v-model.number="focstim_pan_manual_x" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Pan Y (Post. ↔ Ant.): {{ Number(focstim_pan_manual_y).toFixed(2) }}</label>
                                                        <input class="submenu-input" type="range" min="-1" max="1" step="0.05" v-model.number="focstim_pan_manual_y" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                </div>

                                                <!-- Modulator Shape & Peak Hold -->
                                                <div v-if="focstim_pan2d_mode === 'orbit' || focstim_pan2d_mode === 'breath'" class="coyote-dual-grid" style="margin-top: 4px;">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Modulator Shape</label>
                                                        <select class="submenu-select" v-model="focstim_pan_shape" @change="focstim_update_esp_settings()">
                                                            <option value="sine">Smooth Cosine Glide</option>
                                                            <option value="plateau">Peak Plateau Hold &amp; Step</option>
                                                            <option value="surge">Asymmetric Surge &amp; Snap</option>
                                                            <option value="triangle">Linear Constant Sweep</option>
                                                            <option value="pendulum">Bidirectional Bounce (A↔B↔C)</option>
                                                        </select>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Peak Hold: <strong>{{ Math.round(Number(focstim_pan_hold) * 100) }}%</strong></label>
                                                        <input class="submenu-input" type="range" min="0" max="0.85" step="0.05" v-model.number="focstim_pan_hold" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                </div>

                                                <!-- Focus Depth, Cycle Rate, Phase Offset & Slew Rate -->
                                                <div class="coyote-dual-grid" style="margin-top: 4px;">
                                                    <div v-if="focstim_pan2d_mode !== 'manual'" class="submenu-row">
                                                        <label class="submenu-label">Focus Depth: <strong>{{ Math.round(Number(focstim_pan_radius) * 100) }}%</strong></label>
                                                        <input class="submenu-input" type="range" min="0" max="1" step="0.05" v-model.number="focstim_pan_radius" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                    <div v-if="focstim_pan2d_mode === 'orbit'" class="submenu-row">
                                                        <label class="submenu-label">Cycle Rate: <strong>{{ Number(focstim_pan_orbit_hz).toFixed(2) }} Hz</strong> ({{ (1 / Math.max(0.05, Number(focstim_pan_orbit_hz))).toFixed(1) }}s)</label>
                                                        <input class="submenu-input" type="range" min="0.05" max="2" step="0.05" v-model.number="focstim_pan_orbit_hz" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Phase Offset: <strong>{{ focstim_pan_phase_deg > 0 ? ('+' + focstim_pan_phase_deg) : focstim_pan_phase_deg }}°</strong></label>
                                                        <input class="submenu-input" type="range" min="-180" max="180" step="15" v-model.number="focstim_pan_phase_deg" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Spatial Slew: <strong>{{ Number(focstim_pan_slew).toFixed(1) }}/s</strong></label>
                                                        <input class="submenu-input" type="range" min="0.5" max="20" step="0.5" v-model.number="focstim_pan_slew" @input="focstim_update_esp_settings()"/>
                                                    </div>
                                                </div>

                                                <!-- Per-Electrode Dwell Sliders -->
                                                <div v-if="focstim_pan2d_mode === 'orbit' || focstim_pan2d_mode === 'breath'" style="margin-top: 6px; padding-top: 6px; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                                                    <div class="coyote-subnote" style="margin-bottom: 4px;">Per-Electrode Focus Duration (Cycle Share):</div>
                                                    <div class="coyote-dual-grid">
                                                        <div class="submenu-row">
                                                            <label class="submenu-label">Ch. A Dwell: <strong>{{ Number(focstim_pan_dwell_a).toFixed(2) }}× ({{ focstimElectrodeCycleSharePct(0) }}%)</strong></label>
                                                            <input class="submenu-input" type="range" min="0.1" max="4.0" step="0.05" v-model.number="focstim_pan_dwell_a" @input="focstim_update_esp_settings()"/>
                                                        </div>
                                                        <div class="submenu-row">
                                                            <label class="submenu-label">Ch. B Dwell: <strong>{{ Number(focstim_pan_dwell_b).toFixed(2) }}× ({{ focstimElectrodeCycleSharePct(1) }}%)</strong></label>
                                                            <input class="submenu-input" type="range" min="0.1" max="4.0" step="0.05" v-model.number="focstim_pan_dwell_b" @input="focstim_update_esp_settings()"/>
                                                        </div>
                                                        <div class="submenu-row">
                                                            <label class="submenu-label">Ch. C Dwell: <strong>{{ Number(focstim_pan_dwell_c).toFixed(2) }}× ({{ focstimElectrodeCycleSharePct(2) }}%)</strong></label>
                                                            <input class="submenu-input" type="range" min="0.1" max="4.0" step="0.05" v-model.number="focstim_pan_dwell_c" @input="focstim_update_esp_settings()"/>
                                                        </div>
                                                        <div v-if="focstim_topology >= 3" class="submenu-row">
                                                            <label class="submenu-label">Ch. D Dwell: <strong>{{ Number(focstim_pan_dwell_d).toFixed(2) }}× ({{ focstimElectrodeCycleSharePct(3) }}%)</strong></label>
                                                            <input class="submenu-input" type="range" min="0.1" max="4.0" step="0.05" v-model.number="focstim_pan_dwell_d" @input="focstim_update_esp_settings()"/>
                                                        </div>
                                                    </div>
                                                </div>
                                            </template>
                                        </div>

                                        <!-- Rule 8 Physical Sweep Velocity -->
                                        <div v-if="focstim_engine === 2" class="coyote-dual-grid" style="padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.08);">
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Distance between electrodes (Rule 8)">Electrode Spacing: {{ focstim_elec_cm }} cm</label>
                                                <input class="submenu-input" type="range" min="3" max="30" step="0.5" v-model.number="focstim_elec_cm" @change="focstim_update_esp_settings()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label" title="Speed of sensation sweeps (optimal ~3 cm/s per Loken et al.)">Sweep Speed: {{ focstim_move_cms }} cm/s</label>
                                                <input class="submenu-input" type="range" min="1" max="10" step="0.5" v-model.number="focstim_move_cms" @change="focstim_update_esp_settings()"/>
                                            </div>
                                        </div>
                                    </template>

                                    <template v-else>
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                Dual-Channel Ch. B Routing &amp; Profile
                                            </span>
                                            <button
                                                type="button"
                                                class="coyote-channel-mode-pill"
                                                :class="{ 'dual-active': !coyote_channel_a_only }"
                                                :disabled="coyote_calibrating"
                                                @click="coyote_toggle_dual_channel()"
                                                title="Toggle between Single-Channel A Mode and Dual-Channel (Ch. A + Ch. B) Mode"
                                            >
                                                {{ coyote_channel_a_only ? '⚡ Single Ch. A' : '🔗 Dual Ch. A + B' }}
                                            </button>
                                        </div>
                                        <div v-if="!coyote_channel_a_only">
                                            <div class="coyote-row-spread" style="margin-bottom: 4px;">
                                                <label class="submenu-label" style="margin: 0;">Channel B Routing Mode</label>
                                                <span class="daw-digital-readout">{{ activeDualChannelModeObj.badge }}</span>
                                            </div>
                                            <select class="submenu-select" :value="coyote_channel_b_mode" @change="coyote_select_channel_b_mode($event.target.value)">
                                                <option v-for="dm in coyote_dual_channel_modes" :key="dm.id" :value="dm.id">{{ dm.name }}</option>
                                            </select>
                                            <div style="font-size: 0.68rem; color: #cbd5e1; margin-top: 5px; line-height: 1.35;">
                                                {{ activeDualChannelModeObj.description }}
                                            </div>
                                            <div v-if="coyote_channel_b_mode === 'complementary_split' || coyote_channel_b_mode === 'bilateral_pan'" style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed rgba(192, 132, 252, 0.25);">
                                                <label class="submenu-label" style="margin: 0 0 4px 0; color: #e9d5ff;">
                                                    Ch. B Mechanoreceptor Profile ({{ coyote_freq_min_hz_b }}–{{ coyote_freq_max_hz_b }} Hz)
                                                </label>
                                                <select class="submenu-select" :value="coyote_receptor_mode_b" @change="coyote_select_receptor_mode_b($event.target.value)">
                                                    <option v-for="rmb in coyote_receptor_modes" :key="'chb-' + rmb.id" :value="rmb.id">{{ rmb.name }}</option>
                                                </select>
                                                <div class="coyote-dual-grid" style="margin-top: 6px;">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label" style="color: #d8b4fe;">Ch. B Min: {{ coyote_freq_min_hz_b }} Hz</label>
                                                        <input class="submenu-input" type="range" min="1" max="100" step="1" v-model.number="coyote_freq_min_hz_b" @input="coyote_update_settings('min_freq_b')"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label" style="color: #d8b4fe;">Ch. B Max: {{ coyote_freq_max_hz_b }} Hz</label>
                                                        <input class="submenu-input" type="range" min="1" max="100" step="1" v-model.number="coyote_freq_max_hz_b" @input="coyote_update_settings('max_freq_b')"/>
                                                    </div>
                                                </div>
                                            </div>
                                            <!-- 1D A↔B Spatial Modulator (Coyote Dual-Channel) -->
                                            <div style="margin-top: 8px; padding-top: 8px; border-top: 1px dashed rgba(96, 165, 250, 0.25);">
                                                <div class="coyote-row-spread" style="margin-bottom: 5px;">
                                                    <label class="coyote-check-item" style="margin: 0; font-weight: 700; color: #c4b5fd;">
                                                        <input type="checkbox" v-model="coyote_spatial_enabled" @change="coyote_update_spatial_mod()"/>
                                                        <span>1D A↔B Spatial Modulator</span>
                                                    </label>
                                                    <span class="daw-digital-readout">{{ coyote_spatial_enabled ? (coyote_spatial_shape + ' • ' + coyote_spatial_rate_hz + 'Hz') : 'Off' }}</span>
                                                </div>
                                                <div v-if="coyote_spatial_enabled" class="coyote-dual-grid">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Source</label>
                                                        <select class="submenu-select" v-model="coyote_spatial_source" @change="coyote_update_spatial_mod()">
                                                            <option value="internal">Internal LFO</option>
                                                            <option value="breath">Breath Wave</option>
                                                            <option value="ocular">Bilateral Ocular</option>
                                                        </select>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Shape</label>
                                                        <select class="submenu-select" v-model="coyote_spatial_shape" @change="coyote_update_spatial_mod()">
                                                            <option value="sine">Sine Glide</option>
                                                            <option value="triangle">Triangle Linear</option>
                                                            <option value="pulse">Hold Pulse</option>
                                                        </select>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Rate: {{ Number(coyote_spatial_rate_hz).toFixed(2) }} Hz</label>
                                                        <input class="submenu-input" type="range" min="0.05" max="2.0" step="0.05" v-model.number="coyote_spatial_rate_hz" @input="coyote_update_spatial_mod()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Depth: {{ coyote_spatial_depth_pct }}%</label>
                                                        <input class="submenu-input" type="range" min="0" max="100" step="5" v-model.number="coyote_spatial_depth_pct" @input="coyote_update_spatial_mod()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">End Hold: {{ coyote_spatial_hold_pct }}%</label>
                                                        <input class="submenu-input" type="range" min="0" max="80" step="5" v-model.number="coyote_spatial_hold_pct" @input="coyote_update_spatial_mod()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Dwell A↔B: {{ Math.round(Number(coyote_spatial_dwell_ratio_ab) * 100) }}% A</label>
                                                        <input class="submenu-input" type="range" min="0.15" max="0.85" step="0.05" v-model.number="coyote_spatial_dwell_ratio_ab" @input="coyote_update_spatial_mod()"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Slew Rate: {{ coyote_spatial_slew_rate }}/s</label>
                                                        <input class="submenu-input" type="range" min="1" max="30" step="1" v-model.number="coyote_spatial_slew_rate" @input="coyote_update_spatial_mod()"/>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                        <div v-else style="font-size: 0.74rem; color: #94a3b8; line-height: 1.5; padding: 10px 4px;">
                                            Single-Channel A synthesis is active. Click <strong>⚡ Single Ch. A</strong> above to unlock independent Dual-Channel (Ch. A + Ch. B) split routing, bilateral panning, and harmonic channel counter-phase.
                                        </div>
                                    </template>
                                </div>
                            </div>
                        </div>

                        <!-- =================================================================
                             TAB 3: MOD & FX (Power Mod, Breath, Audio/Drop & Event Accents)
                             ================================================================= -->
                        <div v-else-if="active_studio_tab === 'mod'" class="daw-rack-grid" :class="{ 'coyote-locked-by-calibration': coyote_calibrating }">
                            <!-- Left Column: Power Modulation + Respiratory & Anti-Habituation -->
                            <div class="daw-rack-col">
                                <!-- Module 3A: Target Power Modulation & Slew Rate -->
                                <div class="daw-module-card accent-violet">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Target Power Modulation &amp; Slew Rate
                                        </span>
                                        <button
                                            v-if="coyote_power_mod_mode === 'session_ramp' || coyote_power_mod_mode === 'ramp_and_surf'"
                                            type="button"
                                            class="coyote-step-btn"
                                            style="font-size: 0.66rem; padding: 2px 8px;"
                                            @click="coyote_reset_power_ramp()"
                                        >
                                            ↺ Reset Warm-Up
                                        </button>
                                    </div>
                                    <select
                                        class="submenu-select"
                                        v-model="coyote_power_mod_mode"
                                        @change="coyote_update_settings('power_mod')"
                                    >
                                        <option value="off">Fixed Target Strength (Manual)</option>
                                        <option value="breath_surf">Harmonic Breath Power Surfing (Trough ↔ Target)</option>
                                        <option value="session_ramp">Progressive Session Warm-Up Ramp</option>
                                        <option value="ramp_and_surf">Warm-Up Ramp + Harmonic Breath Surfing</option>
                                    </select>
                                    <div class="submenu-row">
                                        <label class="submenu-label" title="Maximum upward power increase rate per second">
                                            Upward Slew Limit: <strong>+{{ coyote_max_slew_rate }}/sec</strong> (Fast Recovery: +{{ Math.max(8, coyote_max_slew_rate) }}/sec)
                                        </label>
                                        <input class="submenu-input" type="range" min="2" max="12" step="1" v-model.number="coyote_max_slew_rate" @input="coyote_update_settings('slew_rate')"/>
                                    </div>
                                    <div v-if="coyote_power_mod_mode !== 'off'" class="coyote-dual-grid">
                                        <div v-if="coyote_power_mod_mode === 'breath_surf' || coyote_power_mod_mode === 'ramp_and_surf'" class="submenu-row">
                                            <label class="submenu-label">
                                                Breath Surf Depth: <strong>-{{ coyote_power_mod_depth }}</strong>
                                                <span v-if="coyote_target_strength_a > 0" style="color: #93c5fd;">
                                                    ({{ Math.max(1, coyote_target_strength_a - coyote_power_mod_depth) }}↔{{ coyote_target_strength_a }})
                                                </span>
                                            </label>
                                            <input class="submenu-input" type="range" min="1" :max="hardware_backend === 'focstim_v4' ? 60 : 25" step="1" v-model.number="coyote_power_mod_depth" @input="coyote_update_settings('power_depth')"/>
                                        </div>
                                        <div v-if="coyote_power_mod_mode === 'session_ramp' || coyote_power_mod_mode === 'ramp_and_surf'" class="submenu-row">
                                            <label class="submenu-label">Warm-Up Start: {{ coyote_power_mod_ramp_start_pct }}%</label>
                                            <input class="submenu-input" type="range" min="40" max="95" step="5" v-model.number="coyote_power_mod_ramp_start_pct" @input="coyote_update_settings('ramp_start')"/>
                                        </div>
                                        <div v-if="coyote_power_mod_mode === 'session_ramp' || coyote_power_mod_mode === 'ramp_and_surf'" class="submenu-row">
                                            <label class="submenu-label">Ramp Horizon: {{ coyote_power_mod_ramp_min }}m</label>
                                            <input class="submenu-input" type="range" min="1" max="30" step="1" v-model.number="coyote_power_mod_ramp_min" @input="coyote_update_settings('ramp_min')"/>
                                        </div>
                                    </div>
                                </div>

                                <!-- Module 3B: Respiratory Coupling & Anti-Habituation -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Respiratory Coupling &amp; Anti-Habituation
                                        </span>
                                        <span class="coyote-phase-tag" :class="{ accent: standalone_breath_is_inhale }" v-if="!embedded">
                                            {{ standalone_breath_is_inhale ? 'INHALE' : 'EXHALE' }} ({{ standalone_breath_phase_pct }}%)
                                        </span>
                                    </div>

                                    <div class="coyote-row-spread">
                                        <label class="coyote-check-item" style="margin: 0; font-weight: 600;">
                                            <input type="checkbox" v-model="coyote_sync_harmony" @change="coyote_update_settings('sync_harmony')"/>
                                            <span>Couple Respiratory Breath Wave</span>
                                        </label>
                                        <div v-if="coyote_sync_harmony" class="coyote-step-group">
                                            <button type="button" class="coyote-step-btn" :style="coyote_breath_phase_deg === -35 ? 'border-color:#60a5fa;color:#fff;' : ''" @click="coyote_set_breath_phase_preset(-35)" title="Tactile wave leads visual inhalation by ~1s">-35° Lead</button>
                                            <button type="button" class="coyote-step-btn" :style="coyote_breath_phase_deg === 0 ? 'border-color:#60a5fa;color:#fff;' : ''" @click="coyote_set_breath_phase_preset(0)" title="In-phase somatic lock">0° Lock</button>
                                            <button type="button" class="coyote-step-btn" :style="coyote_breath_phase_deg === 30 ? 'border-color:#60a5fa;color:#fff;' : ''" @click="coyote_set_breath_phase_preset(30)" title="Late-inhale / early-exhale vagal gate">+30° Vagal</button>
                                        </div>
                                    </div>

                                    <div v-if="coyote_sync_harmony" class="submenu-row">
                                        <label class="submenu-label">Baroreflex Breath Phase Angle: <strong>{{ coyote_breath_phase_deg > 0 ? ('+' + coyote_breath_phase_deg) : coyote_breath_phase_deg }}°</strong></label>
                                        <input class="submenu-input" type="range" min="-60" max="60" step="5" v-model.number="coyote_breath_phase_deg" @input="coyote_update_settings('breath_phase')"/>
                                    </div>

                                    <!-- Standalone Breath Conductor (Full Page Only) -->
                                    <div v-if="!embedded" style="padding: 7px 9px; border-radius: 8px; background: rgba(2, 6, 23, 0.72); border: 1px solid rgba(96, 165, 250, 0.25);">
                                        <div class="coyote-row-spread" style="margin-bottom: 5px;">
                                            <span style="font-size: 0.71rem; font-weight: 700; color: #93c5fd;">
                                                Breath Conductor ({{ standalone_breath_period }}s • {{ standalone_breath_cadence }})
                                            </span>
                                            <div style="display: flex; gap: 5px;">
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    :style="standalone_simulating_drop ? 'background: rgba(239, 68, 68, 0.3); border-color: #f87171; color: #fecaca;' : ''"
                                                    @click="triggerSimulatedFractionationDrop()"
                                                >
                                                    {{ standalone_simulating_drop ? '⚡ In Drop...' : 'Test 1.5s Drop' }}
                                                </button>
                                                <button type="button" class="coyote-step-btn" @click="toggleStandaloneBreathConductor()">
                                                    {{ standalone_breath_active ? '⏸ Pause' : '▶ Start' }}
                                                </button>
                                            </div>
                                        </div>
                                        <div class="breath-gauge-track" style="height: 5px; margin-bottom: 6px;">
                                            <div class="breath-gauge-bar" :class="standalone_breath_is_inhale ? 'inhale' : 'exhale'" :style="{ width: standalone_breath_phase_pct + '%' }"></div>
                                        </div>
                                        <div class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label">Breath Period: {{ standalone_breath_period }}s</label>
                                                <input class="submenu-input" type="range" min="5" max="20" step="0.5" v-model.number="standalone_breath_period" @input="updateStandaloneBreathSettings()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Cadence</label>
                                                <div style="display: flex; gap: 4px;">
                                                    <button type="button" class="coyote-step-btn" :style="standalone_breath_cadence === '4-6' ? 'border-color:#60a5fa;color:#fff;' : ''" @click="setStandaloneBreathCadence('4-6')">4:6</button>
                                                    <button type="button" class="coyote-step-btn" :style="standalone_breath_cadence === '5-5' ? 'border-color:#60a5fa;color:#fff;' : ''" @click="setStandaloneBreathCadence('5-5')">5:5</button>
                                                    <button type="button" class="coyote-step-btn" :style="standalone_breath_cadence === '3-7' ? 'border-color:#60a5fa;color:#fff;' : ''" @click="setStandaloneBreathCadence('3-7')">3:7</button>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <!-- Anti-Habituation & Neuro-Enhancers -->
                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <div class="coyote-checks-grid">
                                            <label class="coyote-check-item" title="Master enable for ESP32 anti-habituation events">
                                                <input type="checkbox" v-model="focstim_anti_hab" @change="focstim_update_esp_settings()"/>
                                                <span>Anti-Habituation Master</span>
                                            </label>
                                            <label class="coyote-check-item" title="Enables +8% Inhale Peak Crest and Mode 2 1200 Hz Exhale OFF-Flare">
                                                <input type="checkbox" v-model="coyote_peak_accent" @change="coyote_update_settings('peak_accent')"/>
                                                <span>Inhale Crest &amp; OFF-Flare</span>
                                            </label>
                                            <label class="coyote-check-item" title="Enables slow OU drift and pulse-interval jitter">
                                                <input type="checkbox" v-model="coyote_stochastic_resonance" @change="coyote_update_settings('stochastic')"/>
                                                <span>Stochastic Drift &amp; Jitter</span>
                                            </label>
                                            <label class="coyote-check-item" title="Couple sensation to Bilateral Ocular Pacer sweep">
                                                <input type="checkbox" v-model="coyote_couple_bilateral" @change="coyote_update_settings('bilateral')"/>
                                                <span>Couple Bilateral Ocular Pan</span>
                                            </label>
                                            <label v-if="focstim_engine === 2" class="coyote-check-item" title="Level creeps up +0.5%/min (max +20%) below 70% power to counter slow adaptation; auto-pauses above 70% or when Dose Guard triggers.">
                                                <input type="checkbox" v-model="focstim_adapt_comp" @change="focstim_update_esp_settings()"/>
                                                <span>Adaptation Comp (+0.5%/min)</span>
                                            </label>
                                            <label v-if="focstim_engine === 2" class="coyote-check-item" title="Tracks Glans A RMS dose &amp; pauses adaptation creep once elevated fatigue or >= 70% knob is reached.">
                                                <input type="checkbox" v-model="focstim_dose_guard_en" @change="focstim_update_esp_settings()"/>
                                                <span>Plateau Dose Guard</span>
                                            </label>
                                        </div>
                                        <div class="coyote-dual-grid">
                                            <template v-if="focstim_engine === 2">
                                                <div class="submenu-row">
                                                    <label class="submenu-label" title="40–48% recovery dip + 3P Glans A offload onto Perineum C so mechanoreceptors resensitize.">Rest / Glans-Offload: {{ Number(focstim_rest_s) > 0 ? Number(focstim_rest_s).toFixed(0) + 's' : 'Off' }}</label>
                                                    <input class="submenu-input" type="range" min="0" max="90" step="5" v-model.number="focstim_rest_s" @change="focstim_update_esp_settings()"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Rest Every: {{ Number(focstim_rest_every_s).toFixed(0) }}s</label>
                                                    <input class="submenu-input" type="range" min="60" max="600" step="10" v-model.number="focstim_rest_every_s" @change="focstim_update_esp_settings()"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Isochronic Lock Trim: {{ Number(focstim_iso_lead_ms).toFixed(0) }} ms</label>
                                                    <input class="submenu-input" type="range" min="-100" max="200" step="5" v-model.number="focstim_iso_lead_ms" @change="focstim_update_esp_settings()"/>
                                                </div>
                                            </template>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Afterglow Valley: {{ focstim_afterglow_m ? ('Every ' + focstim_afterglow_m + 'x') : 'Off' }}</label>
                                                <input class="submenu-input" type="range" min="0" max="20" step="1" v-model.number="focstim_afterglow_m" @input="focstim_update_esp_settings()"/>
                                            </div>
                                            <div v-if="focstim_engine === 1" class="submenu-row">
                                                <label class="submenu-label">Relief Dip (E1): {{ focstim_relief_n ? ('Every ' + focstim_relief_n + 'x') : 'Off' }}</label>
                                                <input class="submenu-input" type="range" min="0" max="12" step="1" v-model.number="focstim_relief_n" @input="focstim_update_esp_settings()"/>
                                            </div>
                                        </div>
                                    </template>

                                    <template v-else>
                                        <div class="coyote-checks-grid">
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_acr_velocity_lead" @change="coyote_update_settings('acr_lead')"/>
                                                <span>ACR Velocity Lead (+20°)</span>
                                            </label>
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_stochastic_resonance" @change="coyote_update_settings('stochastic')"/>
                                                <span>1/f Stochastic (±3Hz)</span>
                                            </label>
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_peak_accent" @change="coyote_update_settings('peak_accent')"/>
                                                <span>Inhale Peak &amp; OFF Flare</span>
                                            </label>
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_afterglow_cycle" @change="coyote_update_settings('afterglow')"/>
                                                <span>Afterglow Valley ({{ coyote_afterglow_cycles }}x)</span>
                                            </label>
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_anti_habituation_relief" @change="coyote_update_settings('relief')"/>
                                                <span>Refractory Relief Dip ({{ coyote_relief_cycles }}x)</span>
                                            </label>
                                            <label class="coyote-check-item">
                                                <input type="checkbox" v-model="coyote_couple_bilateral" @change="coyote_update_settings('bilateral')"/>
                                                <span>Couple Bilateral Ocular Pan</span>
                                            </label>
                                        </div>
                                        <div class="coyote-dual-grid" style="margin-top: 6px;">
                                            <div class="submenu-row">
                                                <label class="submenu-label">Relief Dip Every: {{ coyote_relief_cycles }} cycles</label>
                                                <input class="submenu-input" type="range" min="1" max="12" step="1" v-model.number="coyote_relief_cycles" @input="coyote_update_settings('relief_cycles')"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Afterglow Valley Every: {{ coyote_afterglow_cycles }} cycles</label>
                                                <input class="submenu-input" type="range" min="1" max="20" step="1" v-model.number="coyote_afterglow_cycles" @input="coyote_update_settings('afterglow_cycles')"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Isochronic Lock Trim: {{ Number(focstim_iso_lead_ms).toFixed(0) }} ms</label>
                                                <input class="submenu-input" type="range" min="-100" max="200" step="5" v-model.number="focstim_iso_lead_ms" @input="_persistCoyoteActiveState()"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">Periodic Breather: {{ Number(focstim_rest_s) > 0 ? Number(focstim_rest_s).toFixed(0) + 's' : 'Off' }} (every {{ Number(focstim_rest_every_s).toFixed(0) }}s)</label>
                                                <input class="submenu-input" type="range" min="0" max="90" step="5" v-model.number="focstim_rest_s" @input="_persistCoyoteActiveState()"/>
                                            </div>
                                        </div>
                                    </template>
                                </div>
                            </div>

                            <!-- Right Column: Audio/Fractionation Coupling + Event Accents -->
                            <div class="daw-rack-col">
                                <!-- Module 3C: Audio, Isochronic & Fractionation Coupling -->
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Audio, Isochronic &amp; Fractionation Coupling
                                        </span>
                                        <span v-if="coyote_audio_couple_mode !== 'off'" class="daw-digital-readout">
                                            Env {{ Math.round((coyote_audio_rms_level || 0) * 100) }}%
                                        </span>
                                    </div>

                                    <select class="submenu-select" v-model="coyote_audio_couple_mode" @change="coyote_update_settings('audio_couple')">
                                        <option value="off">Off (Respiratory &amp; LFO Synthesis Only)</option>
                                        <option value="jukebox_rms">Jukebox / Voice Audio RMS Envelope Follower</option>
                                        <option value="isochronic_phase">Isochronic / Binaural Beat Sub-Frame Phase Lock</option>
                                        <option value="hybrid_audio_iso">Hybrid (Jukebox RMS Envelope + Isochronic Phase Lock)</option>
                                    </select>

                                    <div v-if="coyote_audio_couple_mode !== 'off'" class="coyote-dual-grid" style="align-items: center;">
                                        <div class="submenu-row">
                                            <label class="submenu-label">Audio Depth: {{ Math.round(coyote_audio_couple_depth * 100) }}%</label>
                                            <input class="submenu-input" type="range" min="0.04" max="0.35" step="0.02" v-model.number="coyote_audio_couple_depth" @input="coyote_update_settings('audio_depth')"/>
                                        </div>
                                        <label class="coyote-check-item" style="margin-top: 8px;">
                                            <input type="checkbox" v-model="coyote_audio_transient_accent" @change="coyote_update_settings('audio_transient')"/>
                                            <span>Vocal / Beat Transient Crest</span>
                                        </label>
                                    </div>

                                    <div style="padding-top: 8px; border-top: 1px solid rgba(255, 255, 255, 0.08);">
                                        <label class="coyote-check-item" style="margin-bottom: 5px;">
                                            <input type="checkbox" v-model="coyote_cut_on_drop" @change="coyote_update_settings('cut_drop')"/>
                                            <span>Fractionation Drop Step-Down (Floor: {{ coyote_fractionation_floor_pct }}% of Target)</span>
                                        </label>
                                        <div v-if="coyote_cut_on_drop" class="submenu-row">
                                            <div class="coyote-row-spread">
                                                <label class="submenu-label" style="margin: 0;">Fractionation Floor: <strong>{{ coyote_fractionation_floor_pct }}%</strong></label>
                                                <span class="coyote-subnote" style="margin: 0; color: #93c5fd;">
                                                    Drops to {{ Math.round((coyote_modulated_target_a || coyote_target_strength_a || 0) * (coyote_fractionation_floor_pct / 100)) }}
                                                </span>
                                            </div>
                                            <input
                                                class="submenu-input"
                                                type="range"
                                                min="0"
                                                max="90"
                                                step="5"
                                                v-model.number="coyote_fractionation_floor_pct"
                                                @input="coyote_update_settings('frac_floor')"
                                            />
                                        </div>
                                    </div>
                                </div>

                                <!-- Module 3D: Level Modulators & Effect Event Accents -->
                                <div class="daw-module-card accent-rose">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Level Modulators &amp; Event Accents
                                        </span>
                                        <span class="daw-digital-readout">
                                            {{ coyote_active_modulators.length }} Active
                                        </span>
                                    </div>

                                    <div class="daw-modulator-chips" title="Everything that can change the output level over time right now.">
                                        <span v-if="coyote_active_modulators.length === 0" class="daw-modulator-chip idle">
                                            ● None — Level is Fixed
                                        </span>
                                        <span v-else v-for="modName in coyote_active_modulators" :key="modName" class="daw-modulator-chip">
                                            〰 {{ modName }}
                                        </span>
                                    </div>

                                    <div class="coyote-checks-grid">
                                        <label class="coyote-check-item" title="Brief smooth bump on each cell Stutter jump">
                                            <input type="checkbox" v-model="coyote_ev_stutter" @change="coyote_update_event_accents()"/>
                                            <span>Stutter accent</span>
                                        </label>
                                        <label class="coyote-check-item" title="Brief smooth bump on each Heartbeat / Pendulum beat">
                                            <input type="checkbox" v-model="coyote_ev_beat" @change="coyote_update_event_accents()"/>
                                            <span>Heartbeat / pendulum accent</span>
                                        </label>
                                        <label class="coyote-check-item" title="Brief smooth bump on each subliminal flash">
                                            <input type="checkbox" v-model="coyote_ev_flash" @change="coyote_update_event_accents()"/>
                                            <span>Subliminal flash accent</span>
                                        </label>
                                        <label class="coyote-check-item" title="Ignore layout effect presets &amp; Trance Arc stim overrides">
                                            <input type="checkbox" v-model="coyote_lock_stim_settings" @change="coyote_update_event_accents()"/>
                                            <span>Keep my stim settings (Lock)</span>
                                        </label>
                                    </div>

                                    <div class="coyote-dual-grid">
                                        <div class="submenu-row">
                                            <label class="submenu-label">Stutter accent: +{{ coyote_ev_stutter_pct }}%</label>
                                            <input class="submenu-input" type="range" min="0" max="25" step="1" v-model.number="coyote_ev_stutter_pct" @change="coyote_update_event_accents()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Beat &amp; audio-transient: +{{ coyote_ev_beat_pct }}%</label>
                                            <input class="submenu-input" type="range" min="0" max="25" step="1" v-model.number="coyote_ev_beat_pct" @change="coyote_update_event_accents()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Subliminal flash: +{{ coyote_ev_flash_pct }}%</label>
                                            <input class="submenu-input" type="range" min="0" max="25" step="1" v-model.number="coyote_ev_flash_pct" @change="coyote_update_event_accents()"/>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- =================================================================
                             TAB 4: HARDWARE & CAL (Transport, Provisioning, Calibration, Bounds)
                             ================================================================= -->
                        <div v-else-if="active_studio_tab === 'hardware'" class="daw-rack-grid">
                            <!-- Left Column: Device Transport/Provisioning + Diagnostics -->
                            <div class="daw-rack-col">
                                <!-- Module 4A: Device Connection & Transport -->
                                <div class="daw-module-card accent-amber">
                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                FOC-Stim V4 Transport &amp; Provisioning
                                            </span>
                                            <span class="daw-digital-readout">
                                                FW v{{ focstim_telemetry.fw || '3.2.0-s3' }} • {{ focstim_telemetry.tick_hz || 100.0 }} Hz
                                            </span>
                                        </div>
                                        <div v-if="focstim_last_error" style="font-size: 0.7rem; color: #fecaca; background: rgba(127, 29, 29, 0.45); border: 1px solid rgba(248, 113, 113, 0.45); border-radius: 6px; padding: 4px 8px;">
                                            ⚠️ {{ focstim_last_error }}
                                        </div>
                                        <div class="focstim-transport-row" style="margin-bottom: 2px;">
                                            <select class="submenu-select" v-model="focstim_transport_mode" :disabled="focstim_connecting">
                                                <option value="usb">USB Serial (115200 8N1 WebSerial)</option>
                                                <option value="tcp">Wi-Fi TCP (:55533 HMAC)</option>
                                                <option value="virtual">Virtual V4 Sandbox</option>
                                            </select>
                                            <button v-if="!focstim_connected" type="button" class="submenu-btn primary" style="height: 32px;" :disabled="focstim_connecting" @click="focstim_connect()">
                                                {{ focstim_connecting ? 'Connecting...' : 'Connect V4' }}
                                            </button>
                                            <button v-else type="button" class="submenu-btn secondary" style="height: 32px;" @click="focstim_disconnect()">
                                                Disconnect
                                            </button>
                                        </div>

                                        <div v-if="focstim_transport_mode === 'tcp'" class="coyote-dual-grid">
                                            <div class="submenu-row">
                                                <label class="submenu-label">ESP32-S3 Host / IP</label>
                                                <input class="submenu-input" type="text" v-model="focstim_tcp_host" placeholder="Device IP (via USB Wi-Fi Setup)"/>
                                            </div>
                                            <div class="submenu-row">
                                                <label class="submenu-label">TCP Port</label>
                                                <input class="submenu-input" type="number" v-model.number="focstim_tcp_port" placeholder="55533"/>
                                            </div>
                                        </div>
                                        <div v-if="focstim_transport_mode === 'tcp' && focstim_connected && !focstim_telemetry.tcp_arm_en" style="font-size: 0.67rem; color: #fcd34d;">
                                            🔒 Arming over Wi-Fi is disabled — enable it over USB ("Wi-Fi Arm: On").
                                        </div>

                                        <details class="focstim-details" open>
                                            <summary>🔐 USB Provisioning, Wi-Fi Setup &amp; STM32 DFU — {{ focstim_telemetry.tcp_auth ? 'HMAC Active' : (focstim_telemetry.ip && focstim_telemetry.ip !== '0.0.0.0' ? 'IP ' + focstim_telemetry.ip : 'USB / Local') }}</summary>
                                            <div v-if="focstim_transport_mode === 'usb' && focstim_connected" style="margin-top: 4px; padding-bottom: 6px; border-bottom: 1px solid rgba(255,255,255,0.08);">
                                                <div class="coyote-dual-grid">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Wi-Fi SSID</label>
                                                        <input class="submenu-input" type="text" maxlength="32" v-model="focstim_wifi_ssid" :disabled="focstim_wifi_busy" placeholder="Network name"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">Wi-Fi Password</label>
                                                        <input class="submenu-input" type="password" maxlength="64" v-model="focstim_wifi_pass" :disabled="focstim_wifi_busy" placeholder="Wi-Fi password"/>
                                                    </div>
                                                </div>
                                                <div class="coyote-row-spread" style="margin-top: 5px;">
                                                    <span style="font-size: 0.65rem; color: #94a3b8;">{{ focstim_wifi_status || (focstim_telemetry.ip && focstim_telemetry.ip !== '0.0.0.0' ? 'Device IP ' + focstim_telemetry.ip : 'Device not on Wi-Fi') }}</span>
                                                    <button type="button" class="submenu-btn primary" style="height: 28px; flex: 0 0 auto; padding: 0 10px; font-size: 0.72rem;" :disabled="focstim_wifi_busy || !focstim_wifi_ssid" @click="focstim_wifi_setup()">
                                                        {{ focstim_wifi_busy ? 'Connecting...' : 'Connect Wi-Fi' }}
                                                    </button>
                                                </div>
                                            </div>

                                            <div class="coyote-row-spread" style="margin: 6px 0 3px 0;">
                                                <label class="submenu-label" style="margin: 0; font-weight: 600;">USB Pairing Token</label>
                                                <button type="button" class="coyote-step-btn" style="font-size: 0.65rem; padding: 1px 7px;" @click="focstim_show_token_secret = !focstim_show_token_secret">
                                                    {{ focstim_show_token_secret ? '🙈 Hide' : '👁️ Show' }}
                                                </button>
                                            </div>
                                            <div class="coyote-row-spread" style="gap: 5px; margin-bottom: 6px;">
                                                <input
                                                    class="submenu-input"
                                                    style="flex: 1; height: 30px; font-family: monospace; font-size: 0.72rem;"
                                                    :type="focstim_show_token_secret ? 'text' : 'password'"
                                                    v-model="focstim_pairing_token"
                                                    placeholder="12-39 char USB pairing token..."
                                                    @change="focstim_provision_custom_token(focstim_pairing_token)"
                                                />
                                                <button type="button" class="coyote-step-btn" style="padding: 4px 8px;" @click="focstim_read_usb_token()">📥 Read</button>
                                                <button type="button" class="coyote-step-btn" style="padding: 4px 8px; color: #fcd34d; border-color: rgba(245, 158, 11, 0.45);" @click="focstim_generate_and_provision_token()">🎲 New</button>
                                            </div>
                                            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    :style="focstim_telemetry.tcp_arm_en ? 'border-color:#34d399;color:#a7f3d0;' : ''"
                                                    :disabled="focstim_tcp_arm_busy || !focstim_connected || focstim_transport_mode !== 'usb'"
                                                    @click="focstim_toggle_tcp_arm()"
                                                >
                                                    {{ focstim_tcp_arm_busy ? '⏳ Waiting...' : (focstim_telemetry.tcp_arm_en ? '✅ Wi-Fi Arm: On' : '🔒 Wi-Fi Arm: Off') }}
                                                </button>
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    :style="focstim_telemetry.stm32_dfu ? 'border-color:#f59e0b;color:#fde68a;' : ''"
                                                    @click="focstim_telemetry.stm32_dfu ? focstim_reset_stm32_app() : focstim_enter_stm32_dfu()"
                                                >
                                                    {{ focstim_telemetry.stm32_dfu ? '🔄 Exit DFU (Reset STM32)' : '⚡ STM32 DFU Flash Mode' }}
                                                </button>
                                            </div>
                                        </details>
                                    </template>

                                    <template v-else>
                                        <div class="daw-module-header">
                                            <span class="daw-module-title">
                                                <span class="daw-module-led"></span>
                                                Coyote 3.0 Transport &amp; Channel Mode
                                            </span>
                                            <button
                                                type="button"
                                                class="coyote-channel-mode-pill"
                                                :class="{ 'dual-active': !coyote_channel_a_only }"
                                                :disabled="coyote_calibrating"
                                                @click="coyote_toggle_dual_channel()"
                                            >
                                                {{ coyote_channel_a_only ? '⚡ Single Ch. A' : '🔗 Dual Ch. A + B' }}
                                            </button>
                                        </div>
                                        <div class="coyote-row-spread">
                                            <select class="submenu-select" style="flex: 1;" v-model="coyote_transport_mode" :disabled="coyote_connecting" @change="coyote_on_transport_mode_change()">
                                                <option value="ble">Direct Bluetooth LE (47L121000)</option>
                                                <option value="ws">DG-Lab V3 WebSocket Bridge</option>
                                                <option value="virtual">Virtual Telemetry Sandbox</option>
                                            </select>
                                            <button v-if="!coyote_connected" type="button" class="submenu-btn primary" style="flex: 0 0 auto; height: 32px; padding: 0 12px; font-size: 0.76rem;" :disabled="coyote_connecting" @click="coyote_connect()">
                                                {{ coyote_connecting ? 'Connecting...' : 'Connect Device' }}
                                            </button>
                                            <button v-else type="button" class="submenu-btn secondary" style="flex: 0 0 auto; height: 32px; padding: 0 12px; font-size: 0.76rem;" @click="coyote_disconnect()">
                                                Disconnect
                                            </button>
                                        </div>
                                        <div v-if="coyote_transport_mode === 'ws'" style="display: flex; flex-direction: column; gap: 6px;">
                                            <input class="submenu-input" type="text" v-model="coyote_ws_url" placeholder="ws://127.0.0.1:8920"/>
                                            <div v-if="coyote_ws_qr_payload" style="display: flex; align-items: center; gap: 10px; padding: 8px; border-radius: 8px; background: rgba(2, 6, 23, 0.78); border: 1px solid rgba(96, 165, 250, 0.3);">
                                                <canvas ref="coyoteWsQrCanvas" style="border-radius: 6px; background: #fff; flex: 0 0 auto; max-width: 148px; max-height: 148px;" aria-label="DG-Lab WebSocket Binding QR Code"></canvas>
                                                <div style="font-size: 0.65rem; color: #93c5fd; word-break: break-all; line-height: 1.4;">
                                                    <strong>DG-Lab Bind URI:</strong><br/>{{ coyote_ws_qr_payload }}
                                                </div>
                                            </div>
                                        </div>
                                    </template>
                                </div>

                                <!-- Module 4B: Pad Protection & Telemetry Diagnostics -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            {{ hardware_backend === 'focstim_v4' ? 'Pad Protection &amp; Diagnostics' : 'Hardware Gatekeeper Safety' }}
                                        </span>
                                        <span class="daw-digital-readout">
                                            {{ hardware_backend === 'focstim_v4' ? (focstim_peel_guard_en ? 'Peel Guard ON' : 'Peel Guard OFF') : '0xB0 Absolute Safe' }}
                                        </span>
                                    </div>

                                    <template v-if="hardware_backend === 'focstim_v4'">
                                        <label class="coyote-check-item" style="margin: 0;" title="Monitors real-time pad impedance ΔZ_i: proportionally derates +25..60% peel spikes to prevent sting, soft-mutes >+80% lift, and adds +150 Hz hydrogel wetting-in compensation.">
                                            <input type="checkbox" v-model="focstim_peel_guard_en" @change="focstim_update_esp_settings()"/>
                                            <span>Curved-Pad Peel Sting Guard &amp; Wetting Compensation</span>
                                        </label>
                                        <div class="coyote-row-spread" style="margin-top: 4px;">
                                            <button type="button" class="coyote-step-btn" style="padding: 4px 10px;" @click="focstim_copy_diagnostics()">
                                                📋 Copy Diagnostics JSON
                                            </button>
                                            <span style="font-size: 0.67rem; color: #94a3b8;">{{ focstim_diag_msg }}</span>
                                        </div>
                                        <textarea v-if="focstim_diag_last" class="submenu-input" readonly style="width: 100%; height: 84px; font-family: monospace; font-size: 0.62rem;" :value="focstim_diag_last"></textarea>
                                    </template>

                                    <template v-else>
                                        <div style="font-size: 0.72rem; color: #cbd5e1; line-height: 1.55;">
                                            <div>• <strong>Device:</strong> {{ coyote_device_name }}</div>
                                            <div>• <strong>Protocol:</strong> 0xB0 Absolute-Only Strength • 350ms Dead-Man Watchdog • 1.5s Soft-Start</div>
                                            <div>• <strong>Ceiling Lock:</strong> {{ coyote_limit_locked ? 'Engaged (Locked at ' + coyote_limit_a + ')' : 'Unlocked (Max 200)' }}</div>
                                            <div v-if="coyote_last_trip_reason" style="color: #fca5a5;">• <strong>Last Safety Event:</strong> {{ coyote_last_trip_reason }}</div>
                                        </div>
                                        <div class="coyote-row-spread" style="margin-top: 6px;">
                                            <button type="button" class="coyote-step-btn" style="padding: 4px 10px;" @click="coyote_copy_diagnostics()">
                                                📋 Copy Diagnostics JSON
                                            </button>
                                            <span style="font-size: 0.67rem; color: #94a3b8;">{{ coyote_diag_msg }}</span>
                                        </div>
                                        <textarea v-if="coyote_diag_last" class="submenu-input" readonly style="width: 100%; height: 84px; font-family: monospace; font-size: 0.62rem; margin-top: 4px;" :value="coyote_diag_last"></textarea>
                                    </template>
                                </div>
                            </div>

                            <!-- Right Column: Multi-Mode Calibration Wizard + Electrical Hardware Bounds -->
                            <div class="daw-rack-col">
                                <!-- Module 4C: Multi-Mode Target Power Calibration Assistant -->
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Target Power Calibration Assistant
                                        </span>
                                        <span v-if="coyote_calibrating" class="coyote-cal-lock-badge">🔒 Calibrating</span>
                                    </div>

                                    <!-- Launch Bar -->
                                    <div v-if="!coyote_calibrating" class="coyote-cal-launch-bar" style="margin-bottom: 0; flex-wrap: wrap; gap: 8px;">
                                        <div style="min-width: 0; flex: 1;">
                                            <div style="font-size: 0.75rem; font-weight: 700; color: #e2e8f0;">
                                                🎯 Multi-Mode Target Power Calibration Assistant
                                            </div>
                                            <div style="font-size: 0.67rem; color: #94a3b8;">
                                                {{ hardware_backend === 'focstim_v4' ? 'Calibrates 15 / 33 / 60 Hz bursts on a 0–200 scale (0 perceptible • 75 comfortable • 150 cal max • 200 abs max)' : 'Calibrates 15 Hz Sympathetic, 33 Hz Pudendal &amp; 60 Hz Krause modes from 0 to derive optimal Target &amp; Ceiling' }}
                                            </div>
                                        </div>
                                        <div v-if="hardware_backend === 'coyote_v3'" class="coyote-step-group" role="group" aria-label="Calibration Channel Selector">
                                            <button type="button" class="coyote-step-btn" :class="{ 'lab-pill-active': coyote_cal_channel === 'A' }" @click="coyote_select_cal_channel('A')">Ch. A</button>
                                            <button type="button" class="coyote-step-btn" :class="{ 'lab-pill-active': coyote_cal_channel === 'B' }" @click="coyote_select_cal_channel('B')">Ch. B</button>
                                        </div>
                                        <button type="button" class="coyote-cal-launch-btn" @click="coyote_start_calibration()">
                                            🎯 {{ coyote_cal_result ? ('Recalibrate ' + (hardware_backend === 'coyote_v3' ? ('Ch.' + coyote_cal_channel) : 'Power')) : ('Start ' + (hardware_backend === 'coyote_v3' ? ('Ch.' + coyote_cal_channel + ' ') : '') + 'Calibration') }}
                                        </button>
                                    </div>

                                    <!-- Active 3-Stage Power Calibration Wizard -->
                                    <div v-if="coyote_calibrating" class="coyote-cal-wizard-box" style="margin-bottom: 0;">
                                        <div class="coyote-row-spread">
                                            <span style="font-size: 0.76rem; font-weight: 800; color: #6ee7b7;">
                                                🎯 {{ activeCalibrationStage.title }}
                                            </span>
                                            <button type="button" class="coyote-step-btn" style="font-size: 0.67rem; padding: 2px 8px; color: #fca5a5; border-color: rgba(248, 113, 113, 0.45);" @click="coyote_cancel_calibration()">
                                                ✕ Cancel (Zero)
                                            </button>
                                        </div>

                                        <div class="coyote-cal-stage-pills">
                                            <button
                                                v-for="(st, sIdx) in coyote_calibration_stages"
                                                :key="st.id"
                                                type="button"
                                                class="coyote-cal-stage-pill"
                                                :class="{
                                                    active: coyote_cal_stage_index === sIdx,
                                                    done: coyote_cal_records[sIdx] && coyote_cal_records[sIdx].comfortPeakA > 0
                                                }"
                                                @click="coyote_select_cal_stage(sIdx)"
                                                :title="st.whyCalibrate"
                                            >
                                                {{ st.shortLabel }}
                                                <template v-if="coyote_cal_records[sIdx] && coyote_cal_records[sIdx].comfortPeakA > 0">
                                                    (✓ {{ coyote_cal_records[sIdx].comfortPeakA }})
                                                </template>
                                            </button>
                                        </div>

                                        <div class="coyote-cal-prompt-banner">
                                            <div><strong>Target Sensation ({{ activeCalibrationStage.referenceFreqHz }} Hz • 92% Steady Reference):</strong> {{ activeCalibrationStage.targetSensation }}</div>
                                            <div style="font-size: 0.65rem; color: #94a3b8; margin-top: 2px;">{{ activeCalibrationStage.whyCalibrate }}</div>
                                        </div>

                                        <div v-if="hardware_backend === 'focstim_v4'" class="coyote-cal-prompt-banner" style="border-color: rgba(52, 211, 153, 0.35);">
                                            <div><strong>FOC-Stim reference:</strong> pure 700 Hz, 5-cycle bursts at {{ activeCalibrationStage.referenceFreqHz }} /s • {{ focstim_cal_stage_ma().toFixed(1) }} mA ({{ focstim_cal_q_uc(focstim_cal_stage_ma()).toFixed(2) }} µC) • ramps ≤ 25 mA/s, limited by Max Cal ({{ focstim_cal_max_ma }} mA)</div>
                                            <details v-if="focstim_engine === 2" class="focstim-details" style="margin-top: 4px;">
                                                <summary>⏱ Optional first step — chronaxie (τ {{ focstim_tau_us }} µs){{ focstim_cal_playing ? ' — playing ' + focstim_cal_playing : '' }}</summary>
                                                <div class="submenu-label" style="opacity: 0.8; margin: 4px 0;">Match 1000 Hz to 500 Hz (alternating every 1.5s), then save.</div>
                                                <div class="coyote-dual-grid" style="align-items: end;">
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">500 Hz ref: {{ focstim_cal_ma_500 }} mA</label>
                                                        <input class="submenu-input" type="range" min="2" max="60" step="0.5" v-model.number="focstim_cal_ma_500"/>
                                                    </div>
                                                    <div class="submenu-row">
                                                        <label class="submenu-label">1000 Hz match: {{ focstim_cal_ma_1000 }} mA</label>
                                                        <input class="submenu-input" type="range" min="2" max="90" step="0.5" v-model.number="focstim_cal_ma_1000"/>
                                                    </div>
                                                </div>
                                                <div class="submenu-actions" style="margin-top: 4px;">
                                                    <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="focstim_cal_play('alt')">⇄ Alternate 500/1000</button>
                                                    <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="focstim_cal_stop()">■ Stop</button>
                                                    <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="focstim_cal_save_tau(); focstim_cal_stop()">Save τ ({{ focstim_cal_tau_estimate_us() === null ? '—' : focstim_cal_tau_estimate_us() + ' µs' }})</button>
                                                </div>
                                                <div v-if="focstim_cal_msg" class="submenu-label" style="margin-top: 4px; color: #fcd34d;">{{ focstim_cal_msg }}</div>
                                            </details>
                                        </div>

                                        <div class="coyote-row-spread">
                                            <label class="submenu-label" style="margin: 0; font-weight: 700; color: #f8fafc;">
                                                Calibration Power: <span class="coyote-val-accent">{{ coyote_cal_stage_strength }}</span>
                                                <span class="coyote-live-readout">(Live: {{ coyote_current_strength_a }} / Cap {{ coyote_cal_scan_max }})</span>
                                            </label>
                                            <div class="coyote-step-group">
                                                <button type="button" class="coyote-cal-autoramp-btn" :class="{ active: coyote_cal_autoramp }" @click="coyote_toggle_cal_autoramp()">
                                                    {{ coyote_cal_autoramp ? '⏸ Pause (+1/s)' : '▶ Auto (+1/s)' }}
                                                </button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(-10)">-10</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(-5)">-5</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(-1)">-1</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(1)">+1</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(5)">+5</button>
                                                <button type="button" class="coyote-step-btn" @click="coyote_step_cal_strength(10)">+10</button>
                                            </div>
                                        </div>
                                        <input class="submenu-input" type="range" min="0" :max="coyote_cal_scan_max" step="1" :value="coyote_cal_stage_strength" @input="coyote_set_cal_strength($event)"/>

                                        <div class="coyote-cal-actions-row">
                                            <button type="button" class="coyote-cal-tingle-btn" @click="coyote_mark_cal_tingle()">
                                                📍 {{ (activeCalibrationRecord && activeCalibrationRecord.sensoryThresholdA) ? ('First Tingle: ' + activeCalibrationRecord.sensoryThresholdA) : 'Mark First Tingle' }}
                                            </button>
                                            <button type="button" class="coyote-cal-tingle-btn" @click="coyote_mark_cal_max()">
                                                🔝 {{ (activeCalibrationRecord && activeCalibrationRecord.maxAcceptableA) ? ('Maximum: ' + activeCalibrationRecord.maxAcceptableA) : 'Mark Maximum' }}
                                            </button>
                                            <button v-if="lockedCalibrationStagesCount > 0 && coyote_cal_stage_index < 2" type="button" class="coyote-step-btn" style="font-size: 0.68rem; padding: 4px 8px;" @click="coyote_finish_cal_early()">
                                                Apply Early ({{ lockedCalibrationStagesCount }}/3)
                                            </button>
                                            <button type="button" class="coyote-cal-lock-btn" @click="coyote_lock_cal_stage()">
                                                <template v-if="coyote_cal_stage_index < 2">
                                                    ✓ Comfort Reached ({{ Math.max(1, coyote_cal_stage_strength || coyote_current_strength_a) }}) — Next ⏭
                                                </template>
                                                <template v-else>
                                                    ⚡ Comfort Reached ({{ Math.max(1, coyote_cal_stage_strength || coyote_current_strength_a) }}) — Derive &amp; Apply
                                                </template>
                                            </button>
                                        </div>
                                    </div>

                                    <!-- Derived Calibration Summary -->
                                    <div v-if="!coyote_calibrating && coyote_cal_result" class="coyote-cal-summary-box" style="margin-bottom: 0;">
                                        <div class="coyote-row-spread">
                                            <span>
                                                ✅ <strong>Target: {{ coyote_cal_result.optimalTargetStrengthA }}</strong>
                                                <template v-if="coyote_cal_result.calibratedMaxA"> • Cal Max: <strong>{{ coyote_cal_result.calibratedMaxA }}</strong></template>
                                                • Abs Ceiling: <strong>{{ coyote_cal_result.derivedLimitA }}</strong>
                                                • Surf: <strong>-{{ coyote_cal_result.recommendedSurfDepth }}</strong>
                                            </span>
                                            <button type="button" class="coyote-step-btn" style="font-size: 0.67rem; padding: 2px 8px; color: #a7f3d0; border-color: rgba(52, 211, 153, 0.5);" @click="coyote_reapply_calibration()">
                                                🔄 Apply ({{ coyote_cal_result.optimalTargetStrengthA }}/{{ coyote_cal_result.derivedLimitA }})
                                            </button>
                                        </div>
                                        <div v-if="coyote_cal_result.focstimAnchors" style="font-size: 0.68rem; color: #a7f3d0; margin: 2px 0 4px 0;">
                                            🔬 FOC-Stim level anchors: {{ coyote_cal_result.focstimAnchors.q_det }} / {{ coyote_cal_result.focstimAnchors.q_comf }} / {{ coyote_cal_result.focstimAnchors.q_max }} µC (τ {{ coyote_cal_result.focstimAnchors.tau_us }} µs)
                                        </div>
                                        <div class="coyote-cal-summary-grid">
                                            <div v-for="st in coyote_cal_result.stages" :key="st.stageId" class="coyote-cal-summary-item">
                                                <strong>{{ st.referenceFreqHz }} Hz</strong>: Peak <strong>{{ st.comfortPeakA }}</strong>
                                                <span v-if="st.sensoryThresholdA" style="color: #94a3b8;"> (Tingle {{ st.sensoryThresholdA }})</span>
                                                <span v-if="st.maxAcceptableA" style="color: #94a3b8;"> (Max {{ st.maxAcceptableA }})</span>
                                                <span v-if="st.focstimMaComf" style="color: #6ee7b7;"> • {{ Number(st.focstimMaComf).toFixed(1) }} mA</span>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                <!-- Module 4D: FOC-Stim Electrical Bounds & 3P Pad Calibration -->
                                <div v-if="hardware_backend === 'focstim_v4'" class="daw-module-card accent-violet">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Hardware Range, 3P Pad Areas &amp; Safety
                                        </span>
                                        <span class="daw-digital-readout">
                                            {{ focstim_cal_zero_ma }}–{{ focstim_cal_max_ma }} mA • k {{ Number(focstim_shannon_k).toFixed(2) }}
                                            <span v-if="focstim_telemetry && focstim_telemetry.charge_lim > 0" style="color: #fbbf24; margin-left: 4px;" title="Shannon charge limit was active on at least one pad; raise Shannon k slightly if Glans A feels capped.">⚡ Cap</span>
                                        </span>
                                    </div>

                                    <div class="coyote-dual-grid" style="align-items: end;">
                                        <div class="submenu-row">
                                            <label class="submenu-label">Zero Cal: {{ focstim_cal_zero_ma }} mA</label>
                                            <input class="submenu-input" type="range" min="0.5" max="15.0" step="0.5" v-model.number="focstim_cal_zero_ma" @change="focstim_apply_body_current_cal()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Max Cal: {{ focstim_cal_max_ma }} mA</label>
                                            <input class="submenu-input" type="range" min="20" max="200" step="5" v-model.number="focstim_cal_max_ma" @change="focstim_apply_body_current_cal()"/>
                                        </div>
                                        <div v-if="focstim_engine === 2" class="submenu-row">
                                            <label class="submenu-label">Shannon Charge k: {{ Number(focstim_shannon_k).toFixed(2) }}</label>
                                            <input class="submenu-input" type="range" min="0.94" max="2.0" step="0.02" v-model.number="focstim_shannon_k" @change="focstim_update_esp_settings()"/>
                                        </div>
                                        <div v-if="focstim_engine === 2 && focstim_topology === 2" class="submenu-row">
                                            <label class="submenu-label">3P Center Balance: {{ Number(focstim_center_balance).toFixed(3) }}</label>
                                            <input class="submenu-input" type="range" min="0.01" max="0.25" step="0.005" v-model.number="focstim_center_balance" @change="focstim_update_esp_settings()"/>
                                        </div>
                                        <div v-if="focstim_engine === 2" class="submenu-row">
                                            <label class="submenu-label" title="Nerve membrane chronaxie τ (50–600 µs; lower τ reduces excess high-carrier current on 1500–1600 Hz Glans voices). Auto-preserves 700 Hz Q0 anchors.">Chronaxie τ: {{ Math.round(Number(focstim_tau_us) || 355) }} µs</label>
                                            <input class="submenu-input" type="range" min="50" max="600" step="5" v-model.number="focstim_tau_us" @change="focstim_update_esp_settings()"/>
                                        </div>
                                    </div>

                                    <div v-if="focstim_engine === 2" class="coyote-dual-grid" style="padding-top: 6px; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                                        <div class="submenu-row">
                                            <label class="submenu-label">Glans A Area: {{ focstim_pad_area_a }} cm²</label>
                                            <input class="submenu-input" type="range" min="2" max="36" step="1" v-model.number="focstim_pad_area_a" @change="focstim_update_esp_settings()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Scrotum B Area: {{ focstim_pad_area_b }} cm²</label>
                                            <input class="submenu-input" type="range" min="4" max="40" step="1" v-model.number="focstim_pad_area_b" @change="focstim_update_esp_settings()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Perineum C Area: {{ focstim_pad_area_c }} cm²</label>
                                            <input class="submenu-input" type="range" min="4" max="48" step="1" v-model.number="focstim_pad_area_c" @change="focstim_update_esp_settings()"/>
                                        </div>
                                        <div class="submenu-row">
                                            <label class="submenu-label">Min Active Pad: {{ focstim_elec_cm2 }} cm²</label>
                                            <input class="submenu-input" type="range" min="1" max="40" step="0.5" v-model.number="focstim_elec_cm2" @change="focstim_update_esp_settings()"/>
                                        </div>
                                    </div>

                                    <div v-if="focstim_engine === 2 && focstim_topology === 2" style="padding-top: 6px; border-top: 1px dashed rgba(148, 163, 184, 0.2);">
                                        <div class="coyote-subnote" style="margin-bottom: 4px;">Per-Pad Two-Anchor Calibration (µC — 0 uses global anchors):</div>
                                        <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 5px;">
                                            <div v-for="(pLbl, pIdx) in ['A • Glans', 'B • Scrotum', 'C • Perineum']" :key="'pad-cal-' + pIdx" style="padding: 5px; border-radius: 6px; background: rgba(2, 6, 23, 0.65); border: 1px solid rgba(148, 163, 184, 0.2);">
                                                <div style="font-size: 0.64rem; font-weight: 700; color: #cbd5e1; margin-bottom: 3px;">{{ pLbl }}</div>
                                                <label class="submenu-label" style="font-size: 0.61rem;">Det: {{ Number(focstim_q_det_pad[pIdx] || 0).toFixed(2) }} µC</label>
                                                <input class="submenu-input" type="number" min="0" max="50" step="0.1" v-model.number="focstim_q_det_pad[pIdx]" @change="focstim_update_esp_settings()" style="height: 24px; padding: 2px 5px; font-size: 0.66rem; margin-bottom: 3px;"/>
                                                <label class="submenu-label" style="font-size: 0.61rem;">Max: {{ Number(focstim_q_max_pad[pIdx] || 0).toFixed(2) }} µC</label>
                                                <input class="submenu-input" type="number" min="0" max="50" step="0.2" v-model.number="focstim_q_max_pad[pIdx]" @change="focstim_update_esp_settings()" style="height: 24px; padding: 2px 5px; font-size: 0.66rem;"/>
                                            </div>
                                        </div>
                                    </div>

                                    <div v-if="focstim_engine === 2" class="coyote-row-spread" style="margin-top: 4px;">
                                        <span class="submenu-label" style="margin: 0; font-size: 0.65rem;">
                                            🎯 Anchors: {{ focstim_q_max > 0 ? (focstim_q_det + ' / ' + focstim_q_comf + ' / ' + focstim_q_max + ' µC') : 'Linear Zero/Max Cal @ 700 Hz' }} • τ {{ focstim_tau_us }} µs
                                        </span>
                                        <button type="button" class="coyote-step-btn" style="padding: 2px 8px; font-size: 0.65rem;" @click="focstim_cal_clear_anchors()" :disabled="!(focstim_q_max > 0)">Clear Anchors</button>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- =================================================================
                             TAB 5: LAB & TELEMETRY (Section 8.1 Test Utilities & 8.2 Opt-In Telemetry)
                             ================================================================= -->
                        <div v-else-if="active_studio_tab === 'lab'" class="daw-rack-grid">
                            <!-- Left Column: Section 8.1 Built-In App + Power-Box Test Utilities -->
                            <div class="daw-rack-col">
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Built-In Psychophysical &amp; Synthesis Lab
                                        </span>
                                        <div class="lab-sub-pills">
                                            <button type="button" class="coyote-step-btn" :class="{ 'lab-pill-active': lab_sub_panel === 'body_curve' }" @click="lab_sub_panel = 'body_curve'">📏 Body Curve</button>
                                            <button type="button" class="coyote-step-btn" :class="{ 'lab-pill-active': lab_sub_panel === 'feel_lab' }" @click="lab_sub_panel = 'feel_lab'">🎲 Feel Lab</button>
                                            <button type="button" class="coyote-step-btn" :class="{ 'lab-pill-active': lab_sub_panel === 'sync_headroom' }" @click="lab_sub_panel = 'sync_headroom'">⏱ Sync &amp; Headroom</button>
                                        </div>
                                    </div>

                                    <div v-if="lab_bc_msg" class="lab-status-banner">{{ lab_bc_msg }}</div>

                                    <!-- 8.1.1: Guided 3-Pad Body Curve Wizard -->
                                    <div v-if="lab_sub_panel === 'body_curve'" class="lab-section-stack">
                                        <!-- Part A: Per-Pad Chronaxie & Sting-Floor Matcher (FOC-Stim Hardware Only) -->
                                        <div v-if="hardware_backend === 'focstim_v4'" class="lab-subcard">
                                            <div class="coyote-row-spread" style="margin-bottom: 5px;">
                                                <strong style="font-size: 0.74rem; color: #e2e8f0;">1. Per-Pad Chronaxie (τ) &amp; Sting-Floor Matcher</strong>
                                                <span v-if="lab_bc_playing" class="coyote-phase-tag accent">{{ lab_bc_playing_label }}</span>
                                            </div>
                                            <div class="lab-pad-pills">
                                                <button
                                                    v-for="p in lab_bc_pads"
                                                    :key="p.key"
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    :class="{ 'lab-pill-active': lab_bc_pad_key === p.key }"
                                                    @click="lab_bc_select_pad(p.key)"
                                                >
                                                    {{ p.label }}
                                                    <span v-if="lab_results.bodyCurve.tauByPad[p.key]" style="color: #6ee7b7;"> ({{ lab_results.bodyCurve.tauByPad[p.key] }}µs)</span>
                                                </button>
                                            </div>
                                            <div class="coyote-dual-grid" style="margin-top: 6px;">
                                                <div class="submenu-row">
                                                    <label class="submenu-label">600 Hz Ref: {{ lab_bc_ma_600 }} mA</label>
                                                    <input class="submenu-input" type="range" min="2" max="60" step="0.5" v-model.number="lab_bc_ma_600" @input="lab_bc_refresh_live_tone()"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">1600 Hz Match: {{ lab_bc_ma_1600 }} mA</label>
                                                    <input class="submenu-input" type="range" min="2" max="95" step="0.5" v-model.number="lab_bc_ma_1600" @input="lab_bc_refresh_live_tone()"/>
                                                </div>
                                            </div>
                                            <div v-if="labBcTauClampWarning" class="lab-status-banner" style="margin-top: 5px; border-color: rgba(251,191,36,0.55); color: #fde68a; background: rgba(120,53,15,0.28);">{{ labBcTauClampWarning }}</div>
                                            <div class="lab-actions-row">
                                                <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_play_tau_alt()">⇄ Alt 600/1600 Hz</button>
                                                <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_save_pad_tau(true)">Save τ_{{ lab_bc_pad_key }} ({{ labBcTauEstimateUs ? (labBcTauEstimateUs + ' µs') : '—' }})</button>
                                                <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_stop()">■ Stop</button>
                                            </div>
                                            <div v-if="labBcCombinedTauUs" class="coyote-subnote" style="margin-top: 4px;">
                                                Combined 3-pad τ applied to engine: <strong>{{ labBcCombinedTauUs }} µs</strong> (active: {{ focstim_tau_us }} µs)
                                            </div>
                                            <div class="coyote-row-spread" style="margin-top: 7px; padding-top: 6px; border-top: 1px dashed rgba(148,163,184,0.2);">
                                                <span class="submenu-label" style="margin: 0;">Const-Q0 Sting Sweep (650→2000 Hz): <strong>{{ lab_bc_sweep_hz }} Hz</strong></span>
                                                <div class="coyote-step-group">
                                                    <button type="button" class="coyote-step-btn" @click="lab_bc_start_sting_sweep()">▶ Sweep</button>
                                                    <button type="button" class="coyote-step-btn" style="border-color: #34d399; color: #a7f3d0;" @click="lab_bc_mark_sting_free()">✓ Mark Sting-Free</button>
                                                </div>
                                            </div>
                                            <div class="coyote-subnote">
                                                Saved Floors — A: <strong>{{ lab_results.bodyCurve.stingFloorHzByPad.A || '—' }} Hz</strong> • B: <strong>{{ lab_results.bodyCurve.stingFloorHzByPad.B || '—' }} Hz</strong> • C: <strong>{{ lab_results.bodyCurve.stingFloorHzByPad.C || '—' }} Hz</strong>
                                            </div>
                                        </div>

                                        <!-- Part B: 3P Midpoint & Center Flatness Matcher (FOC-Stim Hardware Only) -->
                                        <div v-if="hardware_backend === 'focstim_v4'" class="lab-subcard">
                                            <strong style="font-size: 0.74rem; color: #e2e8f0;">2. 3P Midpoint &amp; Center Flatness Matcher (Stevens b)</strong>
                                            <div class="submenu-row" style="margin-top: 5px;">
                                                <select class="submenu-select" v-model="lab_bc_mid_target">
                                                    <option v-for="mt in lab_bc_mid_targets" :key="mt.id" :value="mt.id">{{ mt.label }}</option>
                                                </select>
                                            </div>
                                            <div class="coyote-dual-grid" style="margin-top: 5px;">
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Single-Pad Ref: {{ lab_bc_mid_ref_ma }} mA</label>
                                                    <input class="submenu-input" type="range" min="4" max="60" step="0.5" v-model.number="lab_bc_mid_ref_ma" @input="lab_bc_refresh_live_tone()"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Midpoint/Center Match: {{ lab_bc_mid_match_ma }} mA</label>
                                                    <input class="submenu-input" type="range" min="4" max="90" step="0.5" v-model.number="lab_bc_mid_match_ma" @input="lab_bc_refresh_live_tone()"/>
                                                </div>
                                            </div>
                                            <div v-if="labBcMidClampWarning" class="lab-status-banner" style="margin-top: 5px; border-color: rgba(251,191,36,0.55); color: #fde68a; background: rgba(120,53,15,0.28);">{{ labBcMidClampWarning }}</div>
                                            <div class="lab-actions-row">
                                                <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_play_midpoint_alt()">⇄ Alternate Single / Mid</button>
                                                <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_apply_midpoint_fit()">Apply ({{ labBcMidpointFit ? ('b=' + labBcMidpointFit.b + ' • c=' + labBcMidpointFit.centerBalance) : '—' }})</button>
                                                <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.7rem;" @click="lab_bc_stop()">■ Stop</button>
                                            </div>
                                        </div>

                                        <!-- Part C: 3-Minute Constant-Feel Adaptation Dial Test -->
                                        <div class="lab-subcard">
                                            <div class="coyote-row-spread">
                                                <strong style="font-size: 0.74rem; color: #e2e8f0;">3. Constant-Feel Adaptation Dial Test (3 min)</strong>
                                                <span v-if="lab_bc_adapt_running" class="coyote-phase-tag accent">{{ lab_bc_adapt_elapsed_s }}s / 180s</span>
                                            </div>
                                            <div class="coyote-subnote" style="margin-bottom: 5px;">Use the physical power-box knob to keep perceived strength feeling completely constant.</div>
                                            <div class="coyote-row-spread">
                                                <select class="submenu-select" style="flex: 1;" v-model="lab_bc_adapt_pattern" :disabled="lab_bc_adapt_running">
                                                    <option v-for="ap in lab_bc_adapt_patterns" :key="ap.id" :value="ap.id">{{ ap.label }}</option>
                                                </select>
                                                <button v-if="!lab_bc_adapt_running" type="button" class="submenu-btn primary" style="height: 30px; flex: 0 0 auto; padding: 0 10px; font-size: 0.71rem;" @click="lab_bc_start_adaptation_test()">▶ Start 3m</button>
                                                <button v-else type="button" class="submenu-btn secondary" style="height: 30px; flex: 0 0 auto; padding: 0 10px; font-size: 0.71rem;" @click="lab_bc_stop_adaptation_test(true)">■ Finish &amp; Log</button>
                                            </div>
                                            <div class="coyote-row-spread" style="margin-top: 5px; font-size: 0.7rem; color: #cbd5e1;">
                                                <span>Live Knob: <strong>{{ Number(focstim_telemetry.knob_pct || 0).toFixed(1) }}%</strong></span>
                                                <span>Measured Slope: <strong style="color: #6ee7b7;">{{ lab_bc_adapt_slope !== null ? ((lab_bc_adapt_slope >= 0 ? '+' : '') + lab_bc_adapt_slope + '%/min') : '—' }}</strong></span>
                                            </div>
                                            <div v-if="lab_results.bodyCurve.adaptationRuns.length > 0" class="lab-mini-list">
                                                <div v-for="(ar, idx) in lab_results.bodyCurve.adaptationRuns.slice(0, 4)" :key="'ar-' + idx" class="lab-mini-row">
                                                    <span>{{ ar.label }} ({{ ar.durationSec }}s)</span>
                                                    <strong>{{ ar.knobSlopePctPerMin >= 0 ? '+' : '' }}{{ ar.knobSlopePctPerMin }}%/min</strong>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <!-- 8.1.2: Randomized Blind 1 vs. 2 Shootout ("Feel Lab") -->
                                    <div v-else-if="lab_sub_panel === 'feel_lab'" class="lab-section-stack">
                                        <div class="lab-subcard">
                                            <strong style="font-size: 0.74rem; color: #e2e8f0;">Blind 1 vs. 2 Pairwise Shootout</strong>
                                            <div class="coyote-subnote" style="margin-bottom: 6px;">{{ labSelectedMatchupObj.purpose }}</div>
                                            <div class="coyote-row-spread">
                                                <select class="submenu-select" style="flex: 1;" v-model="lab_fl_matchup_id" :disabled="Boolean(lab_fl_active_round)">
                                                    <option v-for="mu in activeFeelLabMatchups" :key="mu.id" :value="mu.id">{{ mu.name }}</option>
                                                </select>
                                                <button v-if="!lab_fl_active_round" type="button" class="submenu-btn primary" style="height: 30px; flex: 0 0 auto; padding: 0 12px; font-size: 0.72rem;" @click="lab_fl_start_round()">🎲 Start Blind Round</button>
                                                <button v-else type="button" class="submenu-btn secondary" style="height: 30px; flex: 0 0 auto; padding: 0 10px; font-size: 0.72rem;" @click="lab_fl_cancel_round(true)">✕ Cancel</button>
                                            </div>

                                            <div v-if="lab_fl_active_round" class="lab-blind-stage">
                                                <div class="coyote-row-spread" style="margin-bottom: 6px;">
                                                    <span class="coyote-subnote" style="margin: 0; color: #fde68a;">Labels hidden! Press <kbd>1</kbd> or <kbd>2</kbd> to toggle at matched Q0:</span>
                                                    <label class="coyote-check-item" style="font-size: 0.68rem;">
                                                        <input type="checkbox" v-model="lab_fl_auto_alt" @change="_labFlSyncAutoAltTimer()"/>
                                                        <span>Auto-Alt 12s</span>
                                                    </label>
                                                </div>
                                                <div class="coyote-dual-grid">
                                                    <button type="button" class="lab-blind-slot-btn" :class="{ active: lab_fl_active_slot === 1 }" @click="lab_fl_select_slot(1)">
                                                        <strong>Pattern 1 [Key 1]</strong>
                                                        <span>{{ lab_fl_active_slot === 1 ? '● PLAYING' : 'Click to audition' }}</span>
                                                    </button>
                                                    <button type="button" class="lab-blind-slot-btn" :class="{ active: lab_fl_active_slot === 2 }" @click="lab_fl_select_slot(2)">
                                                        <strong>Pattern 2 [Key 2]</strong>
                                                        <span>{{ lab_fl_active_slot === 2 ? '● PLAYING' : 'Click to audition' }}</span>
                                                    </button>
                                                </div>
                                                <div class="lab-tag-row">
                                                    <button
                                                        v-for="tg in lab_fl_tags"
                                                        :key="tg.id"
                                                        type="button"
                                                        class="lab-tag-pill"
                                                        :class="{ active: lab_fl_selected_tags.includes(tg.id) }"
                                                        @click="lab_fl_toggle_tag(tg.id)"
                                                    >{{ tg.label }}</button>
                                                </div>
                                                <div class="lab-verdict-row">
                                                    <button type="button" class="submenu-btn primary" style="height: 30px; font-size: 0.72rem;" @click="lab_fl_submit_verdict('1')">🏆 Pattern 1 Wins</button>
                                                    <button type="button" class="submenu-btn secondary" style="height: 30px; font-size: 0.72rem;" @click="lab_fl_submit_verdict('tie')">⚖ Tie</button>
                                                    <button type="button" class="submenu-btn primary" style="height: 30px; font-size: 0.72rem;" @click="lab_fl_submit_verdict('2')">🏆 Pattern 2 Wins</button>
                                                </div>
                                            </div>

                                            <div v-if="lab_fl_last_reveal" class="lab-status-banner" style="margin-top: 6px; border-color: rgba(52,211,153,0.45); color: #a7f3d0;">{{ lab_fl_last_reveal }}</div>
                                        </div>

                                        <!-- Unblinded Scoreboard -->
                                        <div class="lab-subcard">
                                            <div class="coyote-row-spread" style="margin-bottom: 4px;">
                                                <strong style="font-size: 0.74rem; color: #e2e8f0;">Unblinded Scoreboard ({{ lab_results.feelLabRounds.length }} rounds)</strong>
                                                <button v-if="lab_results.feelLabRounds.length > 0" type="button" class="coyote-step-btn" style="font-size: 0.64rem;" @click="lab_fl_clear_history()">Clear</button>
                                            </div>
                                            <div v-if="labFlScoreboard.length === 0" class="coyote-subnote">No blind rounds logged yet. Run 4–6 rounds per pair to remove expectation bias.</div>
                                            <div v-else class="lab-mini-list">
                                                <div v-for="sc in labFlScoreboard" :key="sc.pairId" class="lab-score-item">
                                                    <div style="font-size: 0.7rem; font-weight: 700; color: #e2e8f0;">{{ sc.name }}</div>
                                                    <div style="font-size: 0.66rem; color: #94a3b8;">
                                                        <span style="color: #6ee7b7;">{{ sc.labelA }}: <strong>{{ sc.winsA }}</strong></span> •
                                                        <span style="color: #93c5fd;">{{ sc.labelB }}: <strong>{{ sc.winsB }}</strong></span> •
                                                        <span>Ties: {{ sc.ties }}</span>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <!-- 8.1.3: Perceptual Tap-to-Sync Aligner & Live Headroom / Clamping Audit -->
                                    <div v-else-if="lab_sub_panel === 'sync_headroom'" class="lab-section-stack">
                                        <div class="lab-subcard">
                                            <div class="coyote-row-spread">
                                                <strong style="font-size: 0.74rem; color: #e2e8f0;">Tap-to-Sync Isochronic Aligner (2 Hz)</strong>
                                                <span class="lab-sync-led" :class="{ flash: lab_sync_flash }"></span>
                                            </div>
                                            <div class="coyote-subnote" style="margin-bottom: 6px;">Fires a 2 Hz audio click + flash + crisp Glans A Teardrop tap. Nudge Trim until all three fuse into one impact.</div>
                                            <div class="coyote-dual-grid" style="align-items: end;">
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Glans A Tap Level: {{ lab_sync_ma }} mA</label>
                                                    <input class="submenu-input" type="range" min="3" max="45" step="0.5" v-model.number="lab_sync_ma"/>
                                                </div>
                                                <div class="submenu-row">
                                                    <label class="submenu-label">Isochronic Lock Trim: <strong>{{ focstim_iso_lead_ms }} ms</strong></label>
                                                    <div class="coyote-step-group">
                                                        <button type="button" class="coyote-step-btn" @click="lab_sync_nudge_trim(-15)">-15</button>
                                                        <button type="button" class="coyote-step-btn" @click="lab_sync_nudge_trim(-5)">-5</button>
                                                        <button type="button" class="coyote-step-btn" @click="lab_sync_nudge_trim(5)">+5</button>
                                                        <button type="button" class="coyote-step-btn" @click="lab_sync_nudge_trim(15)">+15</button>
                                                    </div>
                                                </div>
                                            </div>
                                            <div class="lab-actions-row" style="margin-top: 6px;">
                                                <button v-if="!lab_sync_running" type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" @click="lab_sync_start()">▶ Start 2 Hz Sync Tap</button>
                                                <button v-else type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.71rem;" @click="lab_sync_stop()">■ Stop Sync Tap</button>
                                            </div>
                                        </div>

                                        <div v-if="hardware_backend === 'focstim_v4'" class="lab-subcard">
                                            <strong style="font-size: 0.74rem; color: #e2e8f0;">Live Hardware Headroom &amp; Clamping Audit</strong>
                                            <div class="lab-headroom-grid" style="margin-top: 6px;">
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.vUtil >= 90 }">
                                                    <span>Drive Voltage Util</span>
                                                    <strong>{{ labHeadroomSummary.vUtil }}% ({{ labHeadroomSummary.vDrive }}V)</strong>
                                                </div>
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.xfUtil >= 90 }">
                                                    <span>Transformer Flux</span>
                                                    <strong>{{ labHeadroomSummary.xfUtil }}%</strong>
                                                </div>
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.planClamped }">
                                                    <span>STM32 Plan Scale</span>
                                                    <strong>{{ labHeadroomSummary.planScalePct }}% {{ labHeadroomSummary.planClamped ? '⚠ CLAMPED' : 'OK' }}</strong>
                                                </div>
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.chargeLim > 0 }">
                                                    <span>Shannon Charge Caps</span>
                                                    <strong>{{ labHeadroomSummary.chargeLim }} (Adapt {{ labHeadroomSummary.carrierAdaptLim }})</strong>
                                                </div>
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.rmsClamped }">
                                                    <span>RMS Limit / Scale</span>
                                                    <strong>{{ labHeadroomSummary.rmsLim }} hits ({{ labHeadroomSummary.rmsScalePct }}%)</strong>
                                                </div>
                                                <div class="lab-metric-box" :class="{ warn: labHeadroomSummary.rxGapP99Ms > 160 }">
                                                    <span>Transport RX Gap / p99</span>
                                                    <strong>{{ labHeadroomSummary.rxGapMs }} / {{ labHeadroomSummary.rxGapP99Ms }} ms</strong>
                                                </div>
                                            </div>
                                            <div class="lab-pad-z-grid" style="margin-top: 6px;">
                                                <div v-for="pz in labHeadroomSummary.pads" :key="pz.label" class="lab-metric-box" :class="{ warn: pz.peel >= 1 }">
                                                    <span>{{ pz.label }}</span>
                                                    <strong>{{ pz.zMag }} Ω ({{ pz.phaseDeg }}°) • {{ pz.rmsMa }} mA</strong>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <!-- Right Column: Section 8.2 Opt-In Local Session Telemetry & Saved Session Inspector -->
                            <div class="daw-rack-col">
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led" :style="telem_recording ? 'background:#ef4444;box-shadow:0 0 8px #ef4444;' : ''"></span>
                                            Opt-In Session Telemetry Recorder
                                        </span>
                                        <span class="daw-digital-readout">
                                            {{ telem_recording ? ('● REC ' + telem_live_sec + 's') : (telem_opt_in ? 'Armed Auto-Rec' : 'OFF (Opt-In)') }}
                                        </span>
                                    </div>

                                    <label class="coyote-check-item" style="margin: 0;">
                                        <input type="checkbox" v-model="telem_opt_in" @change="telem_toggle_opt_in($event)"/>
                                        <span><strong>Record Session Telemetry (Opt-In, Local Only)</strong> — logs 2 Hz state, knob slope, recoils, Z curves &amp; bookmarks</span>
                                    </label>

                                    <div v-if="telem_persist_error" class="coyote-subnote" style="color: #fbbf24; margin-top: 4px;">
                                        ⚠️ {{ telem_persist_error }}
                                    </div>

                                    <div class="coyote-row-spread" style="margin-top: 6px; padding: 6px 8px; border-radius: 6px; background: rgba(2,6,23,0.55); font-size: 0.68rem; color: #cbd5e1;">
                                        <span>Samples: <strong>{{ telem_live_samples }}</strong></span>
                                        <span>Recoils: <strong :style="telem_live_recoils > 0 ? 'color:#fbbf24;' : ''">{{ telem_live_recoils }}</strong></span>
                                        <span>Bookmarks: <strong style="color: #fde047;">{{ telem_live_bookmarks }}</strong></span>
                                    </div>

                                    <div class="lab-actions-row" style="margin-top: 6px;">
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" @click="focstim_bookmark_sweet_spot()">★ Bookmark Sweet Spot [B]</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.71rem;" @click="telem_open_folder()">📂 Open Folder</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.71rem;" @click="telem_refresh_sessions()">🔄 Refresh</button>
                                    </div>
                                </div>

                                <!-- Saved Local Sessions & Insight Inspector -->
                                <div class="daw-module-card accent-violet">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Recorded Sessions &amp; Insights ({{ telem_sessions.length }})
                                        </span>
                                        <span class="daw-digital-readout">Local Disk / Private</span>
                                    </div>

                                    <div v-if="telem_sessions.length === 0" class="coyote-subnote">
                                        No recorded sessions yet. Toggle Opt-In Telemetry ON, then arm and disarm FOC-Stim to capture your first session and post-session rating card.
                                    </div>

                                    <div v-else class="lab-sessions-list">
                                        <div
                                            v-for="s in telem_sessions.slice(0, 15)"
                                            :key="s.id"
                                            class="lab-session-row"
                                            :class="{ active: telem_selected_session && telem_selected_session.id === s.id }"
                                            @click="telem_inspect_session(s.id)"
                                        >
                                            <div class="coyote-row-spread">
                                                <strong style="font-size: 0.71rem; color: #f8fafc;">
                                                    {{ (s.startedAtIso || '').slice(0, 16).replace('T', ' ') }} • {{ Math.round(s.durationSec || 0) }}s
                                                    <span v-if="s.partIndex > 1" style="color: #93c5fd; font-weight: 600;"> (Pt {{ s.partIndex }})</span>
                                                </strong>
                                                <span style="font-size: 0.67rem; color: #fde047;">
                                                    <span v-if="s.endReason && s.endReason !== 'disarm' && s.endReason !== 'user_disarmed'" style="color: #fca5a5; margin-right: 4px;">{{ s.endReason }}</span>
                                                    <template v-if="s.rating && s.rating.pleasure">★{{ s.rating.pleasure }}/5</template>
                                                    <template v-if="s.rating && s.rating.climaxDepth"> • 💥{{ s.rating.climaxDepth }}/5</template>
                                                </span>
                                            </div>
                                            <div style="font-size: 0.65rem; color: #94a3b8; margin-top: 2px;">
                                                Knob Slope: <strong>{{ s.summary?.potSlopePctPerMin !== null && s.summary?.potSlopePctPerMin !== undefined ? ((s.summary.potSlopePctPerMin >= 0 ? '+' : '') + s.summary.potSlopePctPerMin + '%/m') : '—' }}</strong> •
                                                Recoils: <strong>{{ s.recoilCount || 0 }}</strong> •
                                                Edges: <strong>{{ s.summary?.edgeCount || 0 }}</strong> •
                                                ★ {{ s.bookmarkCount || 0 }}
                                            </div>
                                        </div>
                                    </div>

                                    <!-- Expanded Session Insight Drawer -->
                                    <div v-if="telem_selected_session" class="lab-session-detail">
                                        <div class="coyote-row-spread" style="margin-bottom: 5px;">
                                            <strong style="font-size: 0.73rem; color: #c4b5fd;">Session Insights: {{ telem_selected_session.id }}</strong>
                                            <div class="coyote-step-group">
                                                <button type="button" class="coyote-step-btn" @click="telem_copy_selected_session()">📋 Copy JSON</button>
                                                <button type="button" class="coyote-step-btn" style="color: #fca5a5;" @click="telem_delete_session(telem_selected_session.id)">🗑</button>
                                            </div>
                                        </div>
                                        <div v-if="telem_selected_session.summary" style="font-size: 0.66rem; color: #cbd5e1; line-height: 1.45;">
                                            <div>• <strong>Adaptation Slope:</strong> Knob {{ telem_selected_session.summary.potSlopePctPerMin ?? '—' }}%/min • Level {{ telem_selected_session.summary.lvlSlopePerMin ?? '—' }}/min</div>
                                            <div>• <strong>Edging Kinematics:</strong> {{ telem_selected_session.summary.edgeCount }} edges • First Edge: {{ telem_selected_session.summary.timeToFirstEdgeSec ?? '—' }}s • Rebuild Overshoots: {{ telem_selected_session.summary.edgeRebuildOvershoots }}</div>
                                            <div>• <strong>Impedance Wetting (A/B/C):</strong> Early {{ (telem_selected_session.summary.impedanceWettingOhm?.earlyAvg || []).join('/') }} Ω → Late {{ (telem_selected_session.summary.impedanceWettingOhm?.lateAvg || []).join('/') }} Ω</div>
                                            <div>• <strong>Headroom:</strong> Max V-Util {{ Math.round((telem_selected_session.summary.headroom?.maxVoltUtil || 0) * 100) }}% • Min Plan Scale {{ Math.round((telem_selected_session.summary.headroom?.minPlanScale || 1) * 100) }}% • Charge Caps +{{ telem_selected_session.summary.headroom?.chargeLimitDelta || 0 }}</div>
                                            <div>• <strong>Link &amp; Timing:</strong> Max RX Gap {{ telem_selected_session.summary.headroom?.maxRxGapMs || 0 }} ms • Max Tick Δ {{ telem_selected_session.summary.headroom?.maxTickDtMs || 0 }} ms ({{ telem_selected_session.summary.headroom?.rendererStallCount || 0 }} stalls) • WD {{ telem_selected_session.summary.headroom?.wdTripSamples || 0 }}/{{ telem_selected_session.summary.headroom?.wdLatchSamples || 0 }} • End: {{ telem_selected_session.endReason || 'disarm' }}</div>
                                        </div>
                                        <div v-if="telem_selected_session.rating && telem_selected_session.rating.tags && telem_selected_session.rating.tags.length > 0" style="font-size: 0.65rem; color: #fcd34d; margin-top: 4px;">
                                            Tags: {{ telem_selected_session.rating.tags.join(', ') }} <span v-if="telem_selected_session.rating.notes">— "{{ telem_selected_session.rating.notes }}"</span>
                                        </div>
                                        <!-- Sweet-Spot Bookmarks with Recall -->
                                        <div v-if="telem_selected_session.bookmarks && telem_selected_session.bookmarks.length > 0" style="margin-top: 6px;">
                                            <div style="font-size: 0.66rem; font-weight: 700; color: #fde047;">★ Sweet-Spot Bookmarks ({{ telem_selected_session.bookmarks.length }})</div>
                                            <div v-for="(bm, bIdx) in telem_selected_session.bookmarks" :key="'bm-' + bIdx" class="lab-mini-row">
                                                <span>@{{ bm.t }}s • {{ bm.mode }} • {{ bm.v0Fc }}/{{ bm.v1Fc }}Hz • {{ bm.mA }}mA</span>
                                                <button type="button" class="coyote-step-btn" style="font-size: 0.62rem;" @click="telem_recall_bookmark(bm)">Recall</button>
                                            </div>
                                        </div>
                                        <!-- Recoil Anomaly Markers -->
                                        <div v-if="telem_selected_session.recoils && telem_selected_session.recoils.length > 0" style="margin-top: 6px;">
                                            <div style="font-size: 0.66rem; font-weight: 700; color: #fca5a5;">⚠ Knob / Slider Recoils (500 ms prior state)</div>
                                            <div v-for="(rc, rIdx) in telem_selected_session.recoils.slice(0, 6)" :key="'rc-' + rIdx" class="lab-mini-row">
                                                <span>@{{ rc.t }}s (-{{ rc.source === 'knob' ? (rc.potDropPct + '% knob') : (rc.lvlDrop + ' lvl') }})</span>
                                                <span>{{ rc.prior500ms?.mode }} • {{ rc.prior500ms?.v0Fc }}Hz • Z={{ (rc.prior500ms?.zMag || []).join('/') }}Ω</span>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <!-- =================================================================
                             TAB 6: NEURAL IDEAL SENSATION SPACE (iS) & SMART MODE
                             ================================================================= -->
                        <div v-else-if="active_studio_tab === 'neural' && hardware_backend === 'coyote_v3'" class="daw-rack-grid neural-rack-grid">
                            <!-- Left Column: 14D Coyote Neural iS Mode Selector & 2D PCA Map -->
                            <div class="daw-rack-col">
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led" :style="coyote_neural_snap?.mode === 'smart' ? 'background:#38bdf8;box-shadow:0 0 9px #38bdf8;' : (coyote_neural_snap?.active ? 'background:#34d399;box-shadow:0 0 9px #34d399;' : '')"></span>
                                            Coyote 3.0 Neural iS Explorer (14D)
                                        </span>
                                        <span class="daw-digital-readout">{{ coyote_neural_snap?.active ? (String(coyote_neural_snap.mode || 'explore').toUpperCase() + ' • ' + (coyote_neural_snap.trialCount || 0) + ' trials') : 'Idle • 14D' }}</span>
                                    </div>

                                    <div class="neural-mode-grid" role="radiogroup" aria-label="Coyote 14D Neural iS Operating Mode">
                                        <button type="button" class="neural-mode-card mode-off" :class="{ active: !coyote_neural_snap?.active || coyote_neural_snap?.mode === 'off' }" @click="coyote_neural_set_mode('off')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>Off (Modes)</strong></span>
                                            <span class="neural-mode-sub">Standard Coyote Synth</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-explore" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'explore' }" @click="coyote_neural_set_mode('explore')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>🎲 Explore</strong></span>
                                            <span class="neural-mode-sub">GP + LogEI Search</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-frontier" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'frontier' }" @click="coyote_neural_set_mode('frontier')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>🔭 Frontier</strong></span>
                                            <span class="neural-mode-sub">Novelty Tour</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-duel" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'duel' }" @click="coyote_neural_set_mode('duel')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>⚖️ A/B Duel</strong></span>
                                            <span class="neural-mode-sub">Pairwise Preference</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-sweep" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'sweep' }" @click="coyote_neural_set_mode('sweep')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>〰️ Ridge Sweep</strong></span>
                                            <span class="neural-mode-sub">1D Glide &amp; Lock</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-browse" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'browse_is' }" @click="coyote_neural_set_mode('browse_is')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>★ Browse iS</strong></span>
                                            <span class="neural-mode-sub">Step Saved Peaks</span>
                                        </button>
                                        <button type="button" class="neural-mode-card mode-smart" :class="{ active: coyote_neural_snap?.active && coyote_neural_snap?.mode === 'smart' }" @click="coyote_neural_set_mode('smart')">
                                            <span class="neural-mode-head"><span class="neural-mode-dot"></span><strong>✨ Smart Mode</strong></span>
                                            <span class="neural-mode-sub">Autonomous Geodesic</span>
                                        </button>
                                    </div>

                                    <!-- Mode-specific controls -->
                                    <div v-if="coyote_neural_snap?.active && coyote_neural_snap?.mode === 'duel'" style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: 6px;">
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_duel_select('A')">Listen A [1]</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_duel_select('B')">Listen B [2]</button>
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_duel_vote('A')">Prefer A</button>
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_duel_vote('B')">Prefer B</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_duel_vote('tie')">Tie [T]</button>
                                    </div>
                                    <div v-else-if="coyote_neural_snap?.active && coyote_neural_snap?.mode === 'sweep'" style="margin-top: 6px;">
                                        <input class="submenu-input" type="range" min="0" max="1" step="0.02" :value="coyote_neural_snap?.sweepPos ?? 0.5" @input="coyote_neural_sweep_scrub($event.target.value)"/>
                                        <div style="display: flex; gap: 6px; margin-top: 4px;">
                                            <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_sweep_lock()">✓ Lock Peak [Space]</button>
                                            <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_sweep_reroll()">↻ New Line [X]</button>
                                        </div>
                                    </div>
                                    <div v-else-if="coyote_neural_snap?.active && coyote_neural_snap?.mode === 'browse_is'" style="display: flex; gap: 6px; margin-top: 6px;">
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_step_browse(-1)">← Prev Peak</button>
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_step_browse(1)">Next Peak →</button>
                                    </div>
                                    <div v-else-if="coyote_neural_snap?.active && (coyote_neural_snap?.mode === 'explore' || coyote_neural_snap?.mode === 'frontier')" style="display: flex; gap: 6px; margin-top: 6px;">
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.72rem;" @click="coyote_neural_next_candidate()">🎲 Next Point</button>
                                    </div>

                                    <!-- Quick feedback & history actions -->
                                    <div style="display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px;">
                                        <button type="button" class="coyote-step-btn" @click="coyote_neural_bookmark()">★ Bookmark</button>
                                        <button type="button" class="coyote-step-btn" @click="coyote_neural_dislike()">👎 Dislike [D]</button>
                                        <button type="button" class="coyote-step-btn" @click="coyote_neural_undo()">↩ Undo [Z]</button>
                                        <button type="button" class="coyote-step-btn" @click="coyote_neural_export()">⬇ Export JSON</button>
                                        <label class="coyote-step-btn" style="cursor: pointer;">
                                            ⬆ Import JSON
                                            <input type="file" accept="application/json" style="display:none;" @change="coyote_neural_import_file($event)"/>
                                        </label>
                                    </div>
                                    <div v-if="coyote_neural_map_msg" style="font-size: 0.68rem; color: #7dd3fc; margin-top: 5px;">{{ coyote_neural_map_msg }}</div>
                                    <div style="font-size: 0.65rem; color: #94a3b8; margin-top: 5px;">
                                        Hotkeys: <strong>[1]/[2]</strong> Duel A/B • <strong>[T]</strong> Tie • <strong>[Space]</strong> Stamp Sweep • <strong>[D]</strong> Dislike • <strong>[Z]</strong> Undo • <strong>[B]</strong> Bookmark • <strong>[N]</strong> Climax Now
                                    </div>
                                </div>

                                <div class="daw-module-card accent-violet">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            2D PCA Preference Contour Map
                                        </span>
                                        <button type="button" class="coyote-step-btn" @click="coyote_neural_draw_map()">↻ Refresh Map</button>
                                    </div>
                                    <canvas ref="coyoteNeuralMapCanvas" width="380" height="220" style="width: 100%; height: 220px; border-radius: 8px; border: 1px solid rgba(148,163,184,0.22); background: #090d18;"></canvas>
                                </div>
                            </div>

                            <!-- Right Column: Saved Custom Coyote iS Modes + 14D Manual Sculpting -->
                            <div class="daw-rack-col">
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Saved Custom Coyote iS Modes
                                        </span>
                                        <span class="daw-digital-readout">{{ (coyote_neural_snap?.savedModes || []).length }} Saved</span>
                                    </div>
                                    <div style="display: flex; gap: 6px; margin-bottom: 6px;">
                                        <input class="submenu-input" type="text" v-model="coyote_neural_save_name" placeholder="Name current 14D sensation..."/>
                                        <button type="button" class="submenu-btn primary" style="flex: 0 0 auto; height: 32px; padding: 0 12px; font-size: 0.74rem;" @click="coyote_neural_save_mode()">★ Save</button>
                                    </div>
                                    <div v-if="(coyote_neural_snap?.savedModes || []).length === 0" style="font-size: 0.7rem; color: #94a3b8;">
                                        No custom Coyote iS modes saved yet. Explore or tweak the 14D sliders below, then save your favorite point.
                                    </div>
                                    <div v-else style="display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow-y: auto;">
                                        <div v-for="sm in coyote_neural_snap.savedModes" :key="sm.id" class="coyote-row-spread" style="padding: 5px 8px; border-radius: 6px; background: rgba(2,6,23,0.55); border: 1px solid rgba(148,163,184,0.18);">
                                            <button type="button" class="coyote-step-btn" style="flex: 1; text-align: left; border: none; background: transparent; color: #f8fafc; padding: 0;" @click="coyote_neural_select_mode(sm.id)">
                                                ★ {{ sm.name }}
                                            </button>
                                            <button type="button" class="coyote-step-btn" style="color: #fca5a5;" @click="coyote_neural_delete_mode(sm.id)">✕</button>
                                        </div>
                                    </div>
                                </div>

                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            14D Coyote Sensation Parameters
                                        </span>
                                        <button type="button" class="submenu-btn primary" style="flex: 0 0 auto; height: 26px; padding: 0 10px; font-size: 0.7rem;" @click="coyote_neural_apply_manual_sliders()">Apply &amp; Record</button>
                                    </div>
                                    <div class="coyote-dual-grid" style="max-height: 360px; overflow-y: auto; padding-right: 4px;">
                                        <div v-for="(spec, dIdx) in coyote_neural_param_specs" :key="spec.key" class="submenu-row">
                                            <div class="coyote-row-spread">
                                                <label class="submenu-label" style="margin: 0; font-size: 0.68rem;">
                                                    {{ spec.label || spec.key }}: <strong>{{ coyote_neural_params[spec.key] !== undefined ? Number(coyote_neural_params[spec.key]).toFixed(spec.step && spec.step < 1 ? 2 : 0) : '—' }}</strong>
                                                </label>
                                                <button type="button" class="coyote-step-btn" style="padding: 1px 5px; font-size: 0.6rem;" :style="coyote_neural_snap?.lockedDims?.[dIdx] ? 'border-color:#fbbf24;color:#fde68a;' : ''" @click="coyote_neural_toggle_lock(dIdx)">
                                                    {{ coyote_neural_snap?.lockedDims?.[dIdx] ? '🔒' : '🔓' }}
                                                </button>
                                            </div>
                                            <input class="submenu-input" type="range" :min="spec.min ?? 0" :max="spec.max ?? 1" :step="spec.step ?? 0.05" v-model.number="coyote_neural_params[spec.key]"/>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div v-else-if="active_studio_tab === 'neural'" class="daw-rack-grid neural-rack-grid">
                            <!-- Left Column: Mode Selector, 2D iS Map, Training & Reset -->
                            <div class="daw-rack-col">
                                <!-- Card A: Ideal Sensation Space (iS) Controller -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led" :style="neural_mode === 'smart' ? 'background:#38bdf8;box-shadow:0 0 9px #38bdf8;' : (neural_mode === 'duel' ? 'background:#c084fc;box-shadow:0 0 9px #c084fc;' : (neural_mode === 'frontier' ? 'background:#f472b6;box-shadow:0 0 9px #f472b6;' : (neural_mode === 'sweep' ? 'background:#2dd4bf;box-shadow:0 0 9px #2dd4bf;' : (neural_mode === 'browse_is' ? 'background:#fbbf24;box-shadow:0 0 9px #fbbf24;' : (neural_mode === 'explore' ? 'background:#34d399;box-shadow:0 0 9px #34d399;' : '')))))"></span>
                                            Ideal Sensation Space (iS) Controller
                                        </span>
                                        <span class="daw-digital-readout">{{ neural_gpu_info.backend === 'webgpu' ? '⚡ WebGPU' : 'CPU Worker' }} • 25D</span>
                                    </div>

                                    <!-- 7-Card Segmented Mode Selector (Off + 3x2 Active Modes) -->
                                    <div class="neural-mode-grid" role="radiogroup" aria-label="Neural iS Operating Mode">
                                        <button
                                            type="button"
                                            class="neural-mode-card mode-off"
                                            :class="{ active: neural_mode === 'off' }"
                                            :aria-pressed="neural_mode === 'off' ? 'true' : 'false'"
                                            title="Standard HypnoStation Macro synthesis & playable Saved iS Modes."
                                            @click="neural_set_mode('off')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>Off (Modes)</strong>
                                                <span v-if="neural_mode === 'off'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Macro &amp; Saved Modes</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-explore"
                                            :class="{ active: neural_mode === 'explore' }"
                                            :aria-pressed="neural_mode === 'explore' ? 'true' : 'false'"
                                            title="Sample candidate 25D coordinates across sensation space and train the GP model via knob clicks."
                                            @click="neural_set_mode('explore')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>🎲 Train Explorer</strong>
                                                <span v-if="neural_mode === 'explore'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Sample &amp; Train</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-frontier"
                                            :class="{ active: neural_mode === 'frontier' }"
                                            :aria-pressed="neural_mode === 'frontier' ? 'true' : 'false'"
                                            title="Frontier Novelty Tour: actively explores the safest unvisited perceptual niches & high-uncertainty regions."
                                            @click="neural_set_mode('frontier')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>🔭 Novelty Tour</strong>
                                                <span v-if="neural_mode === 'frontier'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Safe Empty Niches</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-sweep"
                                            :class="{ active: neural_mode === 'sweep' }"
                                            :aria-pressed="neural_mode === 'sweep' ? 'true' : 'false'"
                                            title="1D Ridge Sweep (Preferential LineBO): smoothly glides along a 1D curve — press Space or click knob at your favorite peak!"
                                            @click="neural_set_mode('sweep')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>〰️ 1D Ridge Sweep</strong>
                                                <span v-if="neural_mode === 'sweep'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Glide &amp; Stamp Peak</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-duel"
                                            :class="{ active: neural_mode === 'duel' }"
                                            :aria-pressed="neural_mode === 'duel' ? 'true' : 'false'"
                                            title="Active BALD A/B Duel training — toggle between Pattern A & B (1 / 2 or knob click) and vote to train cleanly without dwell noise."
                                            @click="neural_set_mode('duel')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>⚔️ A/B Duel</strong>
                                                <span v-if="neural_mode === 'duel'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Compare A vs B</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-browse_is"
                                            :class="{ active: neural_mode === 'browse_is' }"
                                            :aria-pressed="neural_mode === 'browse_is' ? 'true' : 'false'"
                                            title="Explore inside your learned Ideal Sensation Space (iS) WITHOUT training or altering the model. Double-click or click Save to keep any point as a playable mode."
                                            @click="neural_set_mode('browse_is')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>🧭 Browse iS</strong>
                                                <span v-if="neural_mode === 'browse_is'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">Explore iS (No Train)</span>
                                        </button>

                                        <button
                                            type="button"
                                            class="neural-mode-card mode-smart"
                                            :class="{ active: neural_mode === 'smart', locked: !neural_readiness.canUseSmart }"
                                            :aria-pressed="neural_mode === 'smart' ? 'true' : 'false'"
                                            :disabled="!neural_readiness.canUseSmart"
                                            :title="neural_readiness.canUseSmart ? 'Continuously morph along smooth 25D geodesics inside Ideal Sensation Space (iS).' : 'Collect 25 trials & 5 high-score peaks (or enable Preview Early) to unlock Smart Mode.'"
                                            @click="neural_set_mode('smart')"
                                        >
                                            <span class="neural-mode-head">
                                                <span class="neural-mode-dot"></span>
                                                <strong>✨ Smart iS</strong>
                                                <span v-if="neural_mode === 'smart'" class="neural-mode-pill">ACTIVE</span>
                                            </span>
                                            <span class="neural-mode-sub">{{ neural_readiness.canUseSmart ? 'Geodesic Morph' : ('Locked • ' + (neural_readiness.effectiveTrials ?? neural_readiness.totalTrials) + '/25') }}</span>
                                        </button>
                                    </div>

                                    <!-- Active Mode Status Banner -->
                                    <div class="neural-status-banner" :class="'mode-' + neural_mode">
                                        <span v-if="neural_mode === 'smart'"><strong>ACTIVE: Smart Mode (iS)</strong> — Gliding continuously across learned 25D peaks. Double-click auto-saves Sweet Spot as a Mode.</span>
                                        <span v-else-if="neural_mode === 'browse_is'"><strong>ACTIVE: Browse iS (No Training)</strong> — Stepping through learned iS peaks without altering your model. Short Click = Next iS • Double Click = Save Mode.</span>
                                        <span v-else-if="neural_mode === 'frontier'"><strong>ACTIVE: Frontier Novelty Tour</strong> — Sampling high-uncertainty, under-visited niches safely. Short Click = Next Novelty • Double Click = ★ Sweet Spot.</span>
                                        <span v-else-if="neural_mode === 'sweep'"><strong>ACTIVE: 1D Ridge Sweep (LineBO)</strong> — Smoothly gliding between A ↔ B. Press <kbd class="floating-kbd">Space</kbd> (or knob click) at the peak, or scrub with <kbd class="floating-kbd">[</kbd>/<kbd class="floating-kbd">]</kbd>.</span>
                                        <span v-else-if="neural_mode === 'duel'"><strong>ACTIVE: A/B Duel Training</strong> — Press <kbd class="floating-kbd">1</kbd>/<kbd class="floating-kbd">2</kbd> (or knob click) to toggle A vs B, then vote <strong>A Better</strong>, <strong>Tie (T)</strong>, or <strong>B Better</strong>.</span>
                                        <span v-else-if="neural_mode === 'explore'"><strong>ACTIVE: Train Explorer</strong> — Short Click = Next X (trains GP) • Double Click = ★ Sweet Spot (auto-saves Mode).</span>
                                        <span v-else-if="activeSavedModeObj && coyote_receptor_mode === activeSavedModeObj.id"><strong>PLAYING SAVED MODE: {{ activeSavedModeObj.name }}</strong> — Direct 25D playback active. Tweak sliders on the right or pick another mode below.</span>
                                        <span v-else><strong>STANDBY (Standard Modes)</strong> — Pick 🧭 Browse iS to explore iS without training, 🎲 Train Explorer to gather data, or play a Saved Mode below.</span>
                                    </div>

                                    <!-- Readiness Progress -->
                                    <div class="neural-readiness-wrap">
                                        <div class="neural-readiness-row">
                                            <span>iS Readiness: <strong>{{ neural_readiness.progressPct }}%</strong> ({{ neural_readiness.effectiveTrials ?? neural_readiness.totalTrials }}/25 pts, {{ neural_readiness.effectivePeaks ?? neural_readiness.highScoreCount }}/5 peaks<template v-if="neural_duel_count > 0"> • {{ neural_duel_count }} duels</template>)</span>
                                            <label class="coyote-check-item" style="margin: 0; font-size: 0.68rem;" title="Allow launching Smart Mode before 25 trials are collected">
                                                <input type="checkbox" v-model="neural_config.allowEarlySmartPreview" @change="neural_update_config()"/>
                                                <span>Preview Early</span>
                                            </label>
                                        </div>
                                        <div class="neural-progress-track">
                                            <div class="neural-progress-fill" :style="{ width: neural_readiness.progressPct + '%' }"></div>
                                        </div>
                                    </div>

                                    <!-- Live Active Point Telemetry -->
                                    <div v-if="neural_mode === 'duel' && neural_duel_state" class="neural-live-box is-duel">
                                        <div v-if="neural_duel_state.refineActive" class="neural-refine-pill">
                                            <span>🎯 Refining: <strong>{{ neural_duel_state.refineLabel }}</strong> (local radius ±{{ Math.round((neural_duel_state.refineRadius || 0.14) * 100) }}%)</span>
                                            <button type="button" class="coyote-step-btn" style="padding: 1px 6px; font-size: 0.66rem;" title="Return to global A/B Duel exploration" @click="neural_exit_refine_duel()">✕ Global</button>
                                        </div>
                                        <div class="neural-live-metrics" style="justify-content: space-between;">
                                            <span>Duel <strong>#{{ neural_duel_state.round }}</strong> • {{ neural_duel_count }} logged</span>
                                            <span>BALD Gain: <strong>{{ neural_duel_state.baldGain }}</strong></span>
                                            <span v-if="neural_perceptual_niche" class="neural-niche-badge" :title="'Current Perceptual Niche #' + ((neural_perceptual_niche.cellIdx ?? 0) + 1)">🧭 {{ neural_perceptual_niche.cellLabel }}</span>
                                            <label class="coyote-check-item" style="margin: 0; font-size: 0.68rem;" title="Hide parameter summaries & A/B map markers for blind comparison">
                                                <input type="checkbox" v-model="neural_duel_blind" @change="neural_draw_map()"/>
                                                <span>Blind</span>
                                            </label>
                                        </div>

                                        <div class="neural-duel-slots">
                                            <button
                                                type="button"
                                                class="neural-duel-slot-btn"
                                                :class="{ active: neural_duel_state.activeSlot === 'A', heard: neural_duel_state.heardA }"
                                                @click="neural_duel_select('A')"
                                            >
                                                <div class="neural-duel-slot-head">
                                                    <strong>Pattern A <kbd class="floating-kbd">1</kbd></strong>
                                                    <span>{{ neural_duel_state.activeSlot === 'A' ? 'PLAYING' : (neural_duel_state.heardA ? 'Heard ✓' : 'Audition') }}</span>
                                                </div>
                                                <div v-if="!neural_duel_blind" class="neural-duel-slot-meta">
                                                    <span>μ {{ neural_duel_state.predA?.muMean }} ± {{ neural_duel_state.predA?.muStd }} • Risk {{ Math.round((neural_duel_state.predA?.pBadMean || 0) * 100) }}%</span>
                                                    <span class="neural-duel-slot-params">{{ neural_duel_state.summaryA }}</span>
                                                </div>
                                                <div v-else class="neural-duel-slot-meta">
                                                    <span>Blind Candidate A</span>
                                                </div>
                                            </button>

                                            <button
                                                type="button"
                                                class="neural-duel-slot-btn"
                                                :class="{ active: neural_duel_state.activeSlot === 'B', heard: neural_duel_state.heardB }"
                                                @click="neural_duel_select('B')"
                                            >
                                                <div class="neural-duel-slot-head">
                                                    <strong>Pattern B <kbd class="floating-kbd">2</kbd></strong>
                                                    <span>{{ neural_duel_state.activeSlot === 'B' ? 'PLAYING' : (neural_duel_state.heardB ? 'Heard ✓' : 'Audition') }}</span>
                                                </div>
                                                <div v-if="!neural_duel_blind" class="neural-duel-slot-meta">
                                                    <span>μ {{ neural_duel_state.predB?.muMean }} ± {{ neural_duel_state.predB?.muStd }} • Risk {{ Math.round((neural_duel_state.predB?.pBadMean || 0) * 100) }}%</span>
                                                    <span class="neural-duel-slot-params">{{ neural_duel_state.summaryB }}</span>
                                                </div>
                                                <div v-else class="neural-duel-slot-meta">
                                                    <span>Blind Candidate B</span>
                                                </div>
                                            </button>
                                        </div>

                                        <div v-if="!neural_duel_blind && neural_duel_state.diffSummary" class="neural-duel-diff">
                                            <strong>Diff:</strong> {{ neural_duel_state.diffSummary }}
                                        </div>

                                        <div class="neural-duel-verdicts">
                                            <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" :disabled="neural_busy" @click="neural_duel_vote('A')">👍 A Better</button>
                                            <button type="button" class="coyote-step-btn" :disabled="neural_busy" @click="neural_duel_vote('tie')">🤝 Tie (T)</button>
                                            <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" :disabled="neural_busy" @click="neural_duel_vote('B')">👍 B Better</button>
                                            <button type="button" class="coyote-step-btn" :disabled="neural_busy" title="Skip pair without recording a verdict" @click="neural_duel_reroll()">🔄 Skip (X)</button>
                                        </div>

                                        <div class="neural-action-row" style="margin-top: 6px; justify-content: space-between; align-items: center;">
                                            <label class="coyote-check-item" style="margin: 0; font-size: 0.68rem;" title="Mark losing pattern as sharper/stingier (also teaches the Aversion GP)">
                                                <input type="checkbox" v-model="neural_duel_less_sting"/>
                                                <span>⚡ Winner had Less Sting</span>
                                            </label>
                                            <div style="display: flex; gap: 5px; flex-wrap: wrap;">
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn neural-btn-danger"
                                                    :disabled="neural_busy"
                                                    title="Mark the active slot as Too Sharp / Dislike (teaches Aversion GP & advances) [Hotkey: D]"
                                                    @click="neural_dislike_current(true)"
                                                >👎 Too Sharp (D)</button>
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    :disabled="!neural_can_undo || neural_busy"
                                                    :title="neural_can_undo ? ('Undo: ' + neural_undo_label + ' [Hotkey: Z]') : 'Nothing to undo yet'"
                                                    @click="neural_undo_last()"
                                                >↩ Undo (Z)</button>
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    style="border-color: rgba(56, 189, 248, 0.55); color: #7dd3fc;"
                                                    title="Save the currently playing pattern as a playable Saved Mode"
                                                    @click="neural_save_current_mode()"
                                                >💾 Save Active</button>
                                            </div>
                                        </div>
                                    </div>
                                    <div v-else-if="neural_mode === 'sweep' && neural_sweep_state" class="neural-live-box is-sweep">
                                        <div class="neural-live-metrics" style="justify-content: space-between;">
                                            <span>Ridge <strong>#{{ neural_sweep_state.round }}</strong> • {{ neural_sweep_state.lineType === 'island_bridge' ? 'Island Bridge' : (neural_sweep_state.lineType === 'frontier_ray' ? 'Frontier Ray' : 'GP Ray') }}</span>
                                            <span>Stamped: <strong>{{ neural_sweep_state.stampedCount || 0 }}</strong></span>
                                            <span>Pred μ: <strong>{{ neural_prediction.muMean }} ± {{ neural_prediction.muStd }}</strong></span>
                                            <span>Risk: <strong :style="{ color: neural_prediction.pBadMean > 0.25 ? '#f87171' : '#34d399' }">{{ Math.round(neural_prediction.pBadMean * 100) }}%</strong></span>
                                            <span v-if="neural_sweep_state.autoPlay && !neural_sweep_state.paused && neural_sweep_state.breathMode === 'crest_hold' && neural_sweep_state.breathPhaseState !== 'gliding'" class="neural-niche-badge" style="color: #7dd3fc;">{{ neural_sweep_state.breathPhaseState === 'crest_hold' ? '🌊 Crest Hold' : '↪ Trough Glide' }}</span>
                                            <span v-if="neural_perceptual_niche" class="neural-niche-badge">🧭 {{ neural_perceptual_niche.cellLabel }}</span>
                                        </div>

                                        <div class="neural-sweep-scrubber">
                                            <div class="neural-sweep-ribbon" title="Predicted pleasure & sting risk along the 1D Ridge">
                                                <span
                                                    v-for="seg in (neural_sweep_state.preview || [])"
                                                    :key="seg.s"
                                                    class="neural-sweep-ribbon-seg"
                                                    :style="{
                                                        background: seg.pBadUcb > (neural_config.maxAversion ?? 0.28) ? '#f87171' : (seg.muMean >= 0.4 ? '#2dd4bf' : '#38bdf8'),
                                                        opacity: Math.max(0.22, Math.min(1.0, 0.45 + seg.muMean * 0.4))
                                                    }"
                                                ></span>
                                            </div>
                                            <input
                                                class="submenu-input"
                                                type="range"
                                                min="0"
                                                max="1"
                                                step="0.01"
                                                :value="neural_sweep_state.s"
                                                @input="neural_sweep_scrub($event.target.value)"
                                            />
                                            <div class="neural-sweep-endpoints">
                                                <span><strong>A:</strong> {{ neural_sweep_state.summaryA }}</span>
                                                <span><strong>{{ Math.round((neural_sweep_state.s ?? 0.5) * 100) }}%</strong></span>
                                                <span><strong>B:</strong> {{ neural_sweep_state.summaryB }}</span>
                                            </div>
                                            <div v-if="neural_sweep_state.diffSummary" class="neural-duel-diff">
                                                <strong>Sweep Axis:</strong> {{ neural_sweep_state.diffSummary }}
                                            </div>
                                        </div>

                                        <div class="neural-action-row" style="margin-top: 6px; align-items: center;">
                                            <button type="button" class="coyote-step-btn" @click="neural_sweep_toggle_play()">
                                                {{ (neural_sweep_state.autoPlay && !neural_sweep_state.paused) ? '⏸ Pause Glide' : '▶ Auto-Glide' }}
                                            </button>
                                            <select
                                                class="submenu-select neural-select"
                                                style="width: auto; min-width: 78px;"
                                                :value="neural_sweep_state.durationSec || 60"
                                                @change="neural_sweep_set_duration($event.target.value)"
                                            >
                                                <option value="15">15s pass</option>
                                                <option value="30">30s pass</option>
                                                <option value="45">45s pass</option>
                                                <option value="60">1m pass</option>
                                                <option value="90">1.5m pass</option>
                                                <option value="120">2m pass</option>
                                                <option value="180">3m pass</option>
                                                <option value="300">5m pass</option>
                                            </select>
                                            <select
                                                class="submenu-select neural-select"
                                                style="width: auto; min-width: 112px;"
                                                title="How Ridge Auto-Glide interacts with the respiratory wave"
                                                :value="neural_sweep_state.breathMode || 'crest_hold'"
                                                @change="neural_sweep_set_breath_mode($event.target.value)"
                                            >
                                                <option value="crest_hold">🌊 Hold on Crest</option>
                                                <option value="phase_slip">∞ Phase-Slip Glide</option>
                                            </select>
                                            <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" :disabled="neural_busy" @click="neural_sweep_stamp(false)">🎯 Stamp Peak (Space)</button>
                                            <button type="button" class="coyote-step-btn" style="border-color: rgba(250, 204, 21, 0.55); color: #fde047;" :disabled="neural_busy" @click="neural_sweep_stamp(true)">★ Stamp &amp; Save Mode</button>
                                            <button type="button" class="coyote-step-btn" :disabled="neural_busy" @click="neural_sweep_reroll('auto')">🔄 Reroll Ridge (X)</button>
                                            <button type="button" class="coyote-step-btn neural-btn-danger" :disabled="neural_busy" @click="neural_dislike_current(true)">👎 Too Sharp (D)</button>
                                            <button type="button" class="coyote-step-btn" :disabled="!neural_can_undo || neural_busy" @click="neural_undo_last()">↩ Undo (Z)</button>
                                        </div>
                                    </div>
                                    <div v-else-if="neural_mode !== 'off'" class="neural-live-box" :class="{ 'is-browse': neural_mode === 'browse_is', 'is-frontier': neural_mode === 'frontier' }">
                                        <div class="neural-live-metrics">
                                            <span v-if="neural_mode === 'browse_is'">iS Step: <strong>#{{ neural_browse_step || 1 }}</strong> (Read-Only)</span>
                                            <span v-else>Dwell: <strong>{{ neural_active_point ? neural_active_point.dwellSec : 0 }}s</strong></span>
                                            <span>Pred μ: <strong>{{ neural_prediction.muMean }} ± {{ neural_prediction.muStd }}</strong></span>
                                            <span>Risk: <strong :style="{ color: neural_prediction.pBadMean > 0.25 ? '#f87171' : '#34d399' }">{{ Math.round(neural_prediction.pBadMean * 100) }}%</strong></span>
                                            <span v-if="neural_perceptual_niche" class="neural-niche-badge" :title="'Current Perceptual Niche #' + ((neural_perceptual_niche.cellIdx ?? 0) + 1)">🧭 {{ neural_perceptual_niche.cellLabel }}</span>
                                        </div>
                                        <div v-if="neural_mode === 'smart' && neural_smart_pacing?.enabled" class="neural-pacing-pill">
                                            <span>🎼 Sustainability: <strong>{{ neural_smart_pacing.sustainabilityPct }}%</strong></span>
                                            <span>• Pacing: <strong>{{ neural_smart_pacing.pacingMult }}x</strong></span>
                                            <span>• Contrast: <strong>{{ neural_smart_pacing.contrastBonus >= 0 ? '+' : '' }}{{ neural_smart_pacing.contrastBonus }}</strong></span>
                                            <span v-if="neural_smart_pacing.totalTransitions > 0">• {{ neural_smart_pacing.totalTransitions }} transitions</span>
                                        </div>
                                        <div class="neural-action-row" style="margin-top: 6px;">
                                            <button v-if="neural_mode === 'browse_is' && neural_can_browse_prev" type="button" class="coyote-step-btn" @click="neural_browse_prev()" title="Step back to the previous iS sensation you just heard">⏮ Prev</button>
                                            <button type="button" class="coyote-step-btn" @click="neural_simulate_short_click()">{{ neural_mode === 'browse_is' ? '⏭ Next iS Point' : '⏭ Next Point (Short Click)' }}</button>
                                            <button
                                                v-if="neural_mode !== 'browse_is'"
                                                type="button"
                                                class="coyote-step-btn"
                                                style="border-color: rgba(250, 204, 21, 0.55); color: #fde047;"
                                                title="Record Sweet Spot to model AND automatically save it as a playable FOC-Stim mode"
                                                @click="neural_simulate_double_click()"
                                            >★ Sweet Spot (Auto-Saves Mode)</button>
                                            <button
                                                type="button"
                                                class="coyote-step-btn neural-btn-danger"
                                                :disabled="neural_busy"
                                                title="Flag current sensation as Too Sharp / Dislike (teaches Aversion GP & skips immediately) [Hotkey: D]"
                                                @click="neural_dislike_current(true)"
                                            >👎 Too Sharp (D)</button>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                :disabled="!neural_can_undo || neural_busy"
                                                :title="neural_can_undo ? ('Undo: ' + neural_undo_label + ' [Hotkey: Z]') : 'Nothing to undo yet'"
                                                @click="neural_undo_last()"
                                            >↩ Undo (Z)</button>
                                            <button
                                                type="button"
                                                class="coyote-step-btn"
                                                style="border-color: rgba(56, 189, 248, 0.55); color: #7dd3fc;"
                                                title="Save the current 25D parameters as a playable mode without training the model"
                                                @click="neural_save_current_mode()"
                                            >💾 Save as Mode</button>
                                        </div>
                                    </div>

                                    <div v-if="neural_event_msg" class="neural-event-toast">{{ neural_event_msg }}</div>
                                </div>

                                <!-- Card F: Saved iS Modes Library (Playable Custom Modes & Auto-Saved Sweet Spots) -->
                                <div class="daw-module-card accent-amber">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Saved iS Modes &amp; Sweet Spots
                                        </span>
                                        <span class="daw-digital-readout">{{ neural_saved_modes.length }} saved</span>
                                    </div>

                                    <div class="neural-saved-save-bar">
                                        <input
                                            type="text"
                                            class="submenu-input neural-saved-name-input"
                                            v-model="neural_save_mode_name"
                                            maxlength="64"
                                            placeholder="Optional mode name (auto-named if blank)..."
                                            @keyup.enter="neural_save_current_mode()"
                                        />
                                        <button
                                            type="button"
                                            class="submenu-btn primary"
                                            style="height: 28px; font-size: 0.71rem; flex-shrink: 0;"
                                            title="Save current 25D sensation as a reusable FOC-Stim mode (does not train the GP)"
                                            @click="neural_save_current_mode()"
                                        >💾 Save as Mode</button>
                                    </div>

                                    <div v-if="neural_saved_modes.length > 0" class="neural-saved-modes-list">
                                        <div
                                            v-for="sm in neural_saved_modes"
                                            :key="sm.id"
                                            class="neural-saved-mode-item"
                                            :class="{ 'is-playing': neural_mode === 'off' && coyote_receptor_mode === sm.id }"
                                        >
                                            <div class="neural-saved-mode-info">
                                                <template v-if="neural_editing_mode_id === sm.id">
                                                    <div class="neural-saved-rename-row">
                                                        <input
                                                            type="text"
                                                            class="submenu-input neural-saved-name-input"
                                                            v-model="neural_editing_mode_name"
                                                            maxlength="64"
                                                            @keyup.enter="neural_commit_rename_mode()"
                                                            @keyup.esc="neural_cancel_rename_mode()"
                                                        />
                                                        <button type="button" class="coyote-step-btn" @click="neural_commit_rename_mode()">✓</button>
                                                        <button type="button" class="coyote-step-btn" @click="neural_cancel_rename_mode()">✕</button>
                                                    </div>
                                                </template>
                                                <template v-else>
                                                    <div class="neural-saved-mode-title">
                                                        <span class="neural-saved-tag" :class="sm.autoFromSweetSpot ? 'tag-sweet' : 'tag-browse'">{{ sm.autoFromSweetSpot ? '★ Sweet' : '🧭 iS' }}</span>
                                                        <strong :title="sm.name">{{ sm.name }}</strong>
                                                    </div>
                                                    <div class="neural-saved-mode-summary" :title="sm.summary">{{ sm.summary }}</div>
                                                </template>
                                            </div>
                                            <div class="neural-saved-mode-actions">
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn neural-play-mode-btn"
                                                    :class="{ active: neural_mode === 'off' && coyote_receptor_mode === sm.id }"
                                                    @click="neural_play_saved_mode(sm.id)"
                                                    title="Activate this saved 25D sensation as the live FOC-Stim mode"
                                                >{{ (neural_mode === 'off' && coyote_receptor_mode === sm.id) ? '● Playing' : '▶ Play' }}</button>
                                                <button
                                                    v-if="neural_has_unsaved_mode_edits && neural_active_saved_mode_id === sm.id"
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    style="border-color: rgba(16, 185, 129, 0.65); color: #6ee7b7;"
                                                    @click="neural_update_saved_mode(sm.id)"
                                                    title="Overwrite this saved mode with your current sculpted slider edits"
                                                >💾 Update</button>
                                                <button
                                                    type="button"
                                                    class="coyote-step-btn"
                                                    style="border-color: rgba(192, 132, 252, 0.55); color: #e9d5ff;"
                                                    @click="neural_refine_saved_mode(sm.id)"
                                                    title="Refine this saved mode via local trust-region A/B Duel"
                                                >🎯</button>
                                                <button type="button" class="coyote-step-btn" @click="neural_start_rename_mode(sm)" title="Rename saved mode">✏️</button>
                                                <button type="button" class="coyote-step-btn neural-btn-danger" @click="neural_delete_saved_mode(sm.id)" title="Delete saved mode">✕</button>
                                            </div>
                                        </div>
                                    </div>
                                    <div v-else class="coyote-subnote" style="margin: 0;">
                                        No saved iS modes yet. Bookmark any <strong>★ Sweet Spot</strong> (auto-saved here!) or click <strong>💾 Save as Mode</strong> while using <strong>🧭 Browse iS</strong>. Saved modes also appear in the main FOC-Stim Mode Selector &amp; Rotation Pool.
                                    </div>
                                </div>

                                <!-- Card B: 2D PCA Sensation Space Map -->
                                <div class="daw-module-card accent-emerald">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Explored Sensation Map (2D iS Contour)
                                        </span>
                                        <span class="daw-digital-readout">{{ neural_qd_atlas ? (neural_qd_atlas.coverageCount + '/36 niches • ' + (neural_qd_atlas.islandCount || 0) + ' islands • τ=' + neural_qd_atlas.isThresholdTau) : (neural_readiness.bookmarkCount + ' ★ • ' + neural_readiness.recoilCount + ' ⚠') }}</span>
                                    </div>
                                    <div class="neural-canvas-wrap">
                                        <canvas
                                            ref="neuralMapCanvas"
                                            class="neural-canvas"
                                            width="420"
                                            height="220"
                                            style="cursor: pointer;"
                                            @mousemove="neural_on_map_hover($event)"
                                            @mouseleave="neural_map_hover_tip = ''"
                                            @click="neural_on_map_click($event)"
                                        ></canvas>
                                    </div>
                                    <div class="neural-map-tip">{{ neural_map_hover_tip || '💡 Click any Sweet Spot, SVGD peak, or contour region to audition it.' }}</div>
                                    <div class="neural-map-legend">
                                        <span class="neural-legend-pill"><i style="background:#10b981;"></i>iS Contour</span>
                                        <span class="neural-legend-pill"><i style="background:#34d399;"></i>SVGD Fleet</span>
                                        <span class="neural-legend-pill"><i style="background:#facc15;"></i>★ Sweet Spots</span>
                                        <span class="neural-legend-pill"><i style="background:#f87171;"></i>✕ Recoils</span>
                                    </div>
                                    <details class="neural-atlas-drawer">
                                        <summary>🗺️ 36-Niche Perceptual QD Atlas ({{ neural_qd_atlas ? neural_qd_atlas.coverageCount : 0 }}/36 iS niches • Click any cell to audition)</summary>
                                        <div v-for="(anatLabel, aIdx) in neural_atlas_anatomy_labels" :key="'atlas-a-' + aIdx" class="neural-atlas-group">
                                            <div class="neural-atlas-group-title">{{ anatLabel }}</div>
                                            <div class="neural-atlas-grid">
                                                <template v-for="(rLabel, rIdx) in neural_atlas_rhythm_labels" :key="'atlas-r-' + aIdx + '-' + rIdx">
                                                    <button
                                                        v-for="(fLabel, fIdx) in neural_atlas_field_labels"
                                                        :key="'atlas-c-' + aIdx + '-' + rIdx + '-' + fIdx"
                                                        type="button"
                                                        class="neural-atlas-cell"
                                                        :class="{
                                                            'is-elite': Boolean(neural_qd_atlas?.cells?.[(aIdx * 4 + rIdx) * 3 + fIdx]?.inIS),
                                                            'is-visited': (neural_qd_atlas?.visitCounts?.[(aIdx * 4 + rIdx) * 3 + fIdx] || 0) > 0,
                                                            'is-active': neural_perceptual_niche && neural_perceptual_niche.cellIdx === ((aIdx * 4 + rIdx) * 3 + fIdx)
                                                        }"
                                                        :title="anatLabel + ' • ' + rLabel + ' • ' + fLabel + (neural_qd_atlas?.cells?.[(aIdx * 4 + rIdx) * 3 + fIdx] ? (' — μ=' + Number(neural_qd_atlas.cells[(aIdx * 4 + rIdx) * 3 + fIdx].mu || 0).toFixed(2)) : ' — Unexplored (click to synthesize seed)')"
                                                        @click="neural_audition_niche((aIdx * 4 + rIdx) * 3 + fIdx)"
                                                    >
                                                        <span>{{ rLabel }}</span>
                                                        <small>{{ fLabel }}</small>
                                                    </button>
                                                </template>
                                            </div>
                                        </div>
                                    </details>
                                </div>

                                <!-- Card C: Model Training, ARD Relevance & Reset -->
                                <div class="daw-module-card accent-violet">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Model Training, ARD &amp; Persistence
                                        </span>
                                        <span class="daw-digital-readout">{{ neural_busy ? 'Training...' : ((neural_train_stats.pointCount || neural_train_stats.trialCount || 0) + ' pts • ' + neural_train_stats.durationMs + 'ms') }}</span>
                                    </div>

                                    <div class="neural-metrics-grid">
                                        <div class="lab-metric-box">
                                            <span>Trials (Interactive)</span>
                                            <strong>{{ neural_readiness.totalTrials }} ({{ neural_readiness.interactiveTrials }})</strong>
                                        </div>
                                        <div class="lab-metric-box">
                                            <span>Preference Duels</span>
                                            <strong>{{ neural_readiness.pairCount }}</strong>
                                        </div>
                                        <div class="lab-metric-box">
                                            <span>★ Peaks / ⚠ Recoils</span>
                                            <strong>{{ neural_readiness.bookmarkCount }} / {{ neural_readiness.recoilCount }}</strong>
                                        </div>
                                    </div>

                                    <div v-if="neural_ard_top && neural_ard_top.length > 0" class="neural-ard-list">
                                        <div class="neural-ard-head">
                                            <span>Top Sensation Drivers (ARD Meter)</span>
                                            <span>{{ neural_train_stats.ardOptimized ? ('Learned • ' + (neural_train_stats.pointCount || 0) + ' pts') : 'Warm-up (need 4+ unique pts)' }}</span>
                                        </div>
                                        <div
                                            v-for="dim in neural_ard_top"
                                            :key="'ard-' + dim.idx"
                                            class="neural-ard-row"
                                            :title="dim.label + ' — ARD relevance ' + Math.round(dim.norm * 100) + '% (lengthscale l=' + dim.lengthscale + ', data spread=' + Math.round((dim.spread || 0) * 100) + '%). Read-only gauge of how strongly this parameter affected your scores.'"
                                        >
                                            <span class="neural-ard-label">{{ dim.label }}</span>
                                            <div class="neural-ard-track">
                                                <div class="neural-ard-fill" :style="{ width: Math.round(dim.norm * 100) + '%' }"></div>
                                            </div>
                                            <span class="neural-ard-val">{{ Math.round(dim.norm * 100) }}%</span>
                                        </div>
                                    </div>
                                    <div v-else class="coyote-subnote" style="margin: 0;">
                                        Pre-train from Telemetry or explore 4+ points to see which parameters drive pleasure most.
                                    </div>

                                    <div class="neural-action-row">
                                        <button type="button" class="submenu-btn primary" style="height: 28px; font-size: 0.71rem;" :disabled="neural_busy" @click="neural_pretrain_telemetry()">⚡ Pre-Train from Telemetry</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.71rem;" :disabled="neural_busy" title="Drop built-in macro telemetry and retrain purely on Explore trials (including recorded Explore sessions from telemetry) + A/B Duels (preserves Saved Modes and Lab sting floor)" @click="neural_retrain_explore_only()">🧪 Retrain (Explore Only)</button>
                                        <button type="button" class="submenu-btn secondary" style="height: 28px; font-size: 0.71rem;" @click="neural_save_model()">💾 Save</button>
                                        <button type="button" class="coyote-step-btn" title="Export your Neural iS trials, A/B duels, saved modes, and config as a portable JSON backup" @click="neural_export_profile()">📤 Export</button>
                                        <button type="button" class="coyote-step-btn" :disabled="neural_busy" title="Import a previously exported Neural iS JSON profile backup" @click="neural_trigger_import_profile()">📥 Import</button>
                                        <input ref="neuralImportInput" type="file" accept=".json,application/json" style="display: none;" @change="neural_on_import_profile_file($event)"/>
                                        <template v-if="!neural_confirm_reset">
                                            <button type="button" class="coyote-step-btn neural-btn-danger" title="Wipe all learned trials, GP posterior, and iS map to retrain from scratch" @click="neural_request_reset()">🗑️ Reset Model</button>
                                        </template>
                                        <template v-else>
                                            <button type="button" class="coyote-step-btn neural-btn-danger-confirm" @click="neural_reset_model()">⚠️ Confirm Wipe</button>
                                            <button type="button" class="coyote-step-btn" @click="neural_cancel_reset()">Cancel</button>
                                        </template>
                                    </div>
                                </div>
                            </div>

                            <!-- Right Column: 25D Live 3-Oscillator Sculptor & Exploration Tuning -->
                            <div class="daw-rack-col">
                                <!-- Card D: 25D Live 3-Oscillator Inspector & Sculptor -->
                                <div class="daw-module-card accent-amber">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Live 25D Oscillator &amp; Field Sculptor
                                        </span>
                                        <div style="display: flex; align-items: center; gap: 5px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end;">
                                            <button type="button" class="coyote-step-btn" @click="neural_pull_current_mode()" title="Load the currently selected built-in V3 mode into the 25D Sculptor so you can remix or refine it">📥 Pull Mode</button>
                                            <button type="button" class="coyote-step-btn" style="color: #e9d5ff; border-color: rgba(192, 132, 252, 0.5);" :disabled="neural_busy" @click="neural_refine_current_sculpted()" title="Start a local trust-region A/B Duel centered around your current sculpted sliders">🎯 Refine</button>
                                            <button v-if="neural_has_unsaved_mode_edits" type="button" class="coyote-step-btn" style="color: #6ee7b7; border-color: rgba(16, 185, 129, 0.6);" @click="neural_update_saved_mode()" title="Overwrite the active Saved Mode in place with your current slider edits">💾 Update Mode</button>
                                            <button v-if="neuralLockedCount > 0" type="button" class="coyote-step-btn" style="color: #fde68a; border-color: rgba(245, 158, 11, 0.55);" @click="neural_clear_locks()" title="Unlock all pinned 25D axes">🔓 Unlock All ({{ neuralLockedCount }})</button>
                                            <button type="button" class="coyote-step-btn" style="color: #7dd3fc; border-color: rgba(56, 189, 248, 0.45);" @click="neural_save_current_mode()" title="Save the current sculpted 25D parameters as a playable mode without training">💾 Save Mode</button>
                                            <button type="button" class="coyote-step-btn" style="color: #fde047; border-color: rgba(250, 204, 21, 0.45);" @click="neural_save_sculpted()" :title="neural_mode === 'browse_is' ? 'Save as a playable mode (Browse iS does not train the model)' : 'Bookmark as a Sweet Spot (trains model & auto-saves as a playable mode)'">★ Save Sweet Spot</button>
                                        </div>
                                    </div>

                                    <div v-if="neural_mode === 'off' && !(activeSavedModeObj && coyote_receptor_mode === activeSavedModeObj.id)" class="coyote-subnote" style="margin-top: 0;">
                                        Preview Mode — switch to <strong>🧭 Browse iS</strong>, <strong>🎲 Train Explorer</strong>, <strong>✨ Smart iS</strong>, or play a <strong>Saved Mode</strong> to audition slider edits live on hardware.
                                    </div>

                                    <div class="neural-sculptor-grid">
                                        <!-- Voice 0 -->
                                        <div class="neural-osc-box">
                                            <div class="neural-osc-head-row">
                                                <div class="neural-osc-title">V0 Anchor (Always On)</div>
                                                <button type="button" class="neural-lock-btn" :class="{ locked: neural_is_group_locked('v0') }" title="Pin/unpin all V0 Anchor axes during exploration & morphing" @click="neural_toggle_lock_group('v0')">{{ neural_is_group_locked('v0') ? '🔒 V0' : '🔓 V0' }}</button>
                                            </div>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_fc" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_fc" @focusin="neural_sculptor_tip = neural_param_tips.v0_fc">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(0) }" title="Pin V0 Carrier" @click.prevent="neural_toggle_lock_dim(0)">🔒</button>Carrier <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v0.fc }} Hz</span></span>
                                                <input class="submenu-input" type="range" min="500" max="1400" step="10" v-model.number="neural_params.v0.fc" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_fp" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_fp" @focusin="neural_sculptor_tip = neural_param_tips.v0_fp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(1) }" title="Pin V0 Pulse Rate" @click.prevent="neural_toggle_lock_dim(1)">🔒</button>Pulse Rate <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v0.fp }} /s</span></span>
                                                <input class="submenu-input" type="range" min="8" max="75" step="0.5" v-model.number="neural_params.v0.fp" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_width" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_width" @focusin="neural_sculptor_tip = neural_param_tips.v0_width">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(2) }" title="Pin V0 Width" @click.prevent="neural_toggle_lock_dim(2)">🔒</button>Width <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v0.width }} cyc</span></span>
                                                <input class="submenu-input" type="range" min="3.5" max="14" step="0.25" v-model.number="neural_params.v0.width" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_rise_ratio" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_rise_ratio" @focusin="neural_sculptor_tip = neural_param_tips.v0_rise_ratio">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(3) }" title="Pin V0 Rise Ratio" @click.prevent="neural_toggle_lock_dim(3)">🔒</button>Rise Ratio <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round((neural_params.v0.riseRatio || 0.35) * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0.20" max="0.50" step="0.02" v-model.number="neural_params.v0.riseRatio" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_focus" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_focus" @focusin="neural_sculptor_tip = neural_param_tips.v0_focus">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(4) }" title="Pin V0 Focus" @click.prevent="neural_toggle_lock_dim(4)">🔒</button>Focus (C↔A) <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.v0.focus * 100) }}% Tip</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.v0.focus" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_gap_ms" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_gap_ms" @focusin="neural_sculptor_tip = neural_param_tips.v0_gap_ms">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(22) }" title="Pin V0 Burst Gap" @click.prevent="neural_toggle_lock_dim(22)">🔒</button>Burst Gap <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v0.gapMs ?? 3.5 }} ms</span></span>
                                                <input class="submenu-input" type="range" min="2.5" max="6.0" step="0.1" v-model.number="neural_params.v0.gapMs" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v0_shape" @mouseenter="neural_sculptor_tip = neural_param_tips.v0_shape" @focusin="neural_sculptor_tip = neural_param_tips.v0_shape">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(5) }" title="Pin V0 Shape" @click.prevent="neural_toggle_lock_dim(5)">🔒</button>V0 Shape <i class="neural-tip-cue">?</i></span></span>
                                                <select class="submenu-select neural-select" v-model.number="neural_params.v0.shapeIdx" @change="neural_apply_manual_sliders()">
                                                    <option v-for="(sp, sIdx) in neural_shape_presets" :key="'v0sp-' + sp.id" :value="sIdx">{{ sp.label }}</option>
                                                </select>
                                            </label>
                                        </div>

                                        <!-- Voice 1 -->
                                        <div class="neural-osc-box">
                                            <div class="neural-osc-head-row">
                                                <div class="neural-osc-title">V1 Shimmer / Fill</div>
                                                <button type="button" class="neural-lock-btn" :class="{ locked: neural_is_group_locked('v1') }" title="Pin/unpin all V1 Shimmer axes during exploration & morphing" @click="neural_toggle_lock_group('v1')">{{ neural_is_group_locked('v1') ? '🔒 V1' : '🔓 V1' }}</button>
                                            </div>
                                            <label class="neural-fader-row" :title="neural_param_tips.v1_amp" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_amp" @focusin="neural_sculptor_tip = neural_param_tips.v1_amp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(6) }" title="Pin V1 Level" @click.prevent="neural_toggle_lock_dim(6)">🔒</button>Level <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.v1.amp * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.v1.amp" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v1_fc" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_fc" @focusin="neural_sculptor_tip = neural_param_tips.v1_fc">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(7) }" title="Pin V1 Carrier" @click.prevent="neural_toggle_lock_dim(7)">🔒</button>Carrier <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v1.fc }} Hz</span></span>
                                                <input class="submenu-input" type="range" min="750" max="2100" step="10" v-model.number="neural_params.v1.fc" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label v-if="!neural_params.v1.fillLock" class="neural-fader-row" :title="neural_param_tips.v1_fp" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_fp" @focusin="neural_sculptor_tip = neural_param_tips.v1_fp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(8) }" title="Pin V1 Pulse Rate" @click.prevent="neural_toggle_lock_dim(8)">🔒</button>Pulse Rate <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v1.fp }} /s</span></span>
                                                <input class="submenu-input" type="range" min="15" max="115" step="1" v-model.number="neural_params.v1.fp" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label v-else class="neural-fader-row" :title="neural_param_tips.v1_fp" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_fp" @focusin="neural_sculptor_tip = neural_param_tips.v1_fp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(8) }" title="Pin V1 Harmonic Fills" @click.prevent="neural_toggle_lock_dim(8)">🔒</button>Harmonic Fills <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v1.fills || 1 }}x</span></span>
                                                <input class="submenu-input" type="range" min="1" max="3" step="1" v-model.number="neural_params.v1.fills" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v1_width" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_width" @focusin="neural_sculptor_tip = neural_param_tips.v1_width">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(9) }" title="Pin V1 Width" @click.prevent="neural_toggle_lock_dim(9)">🔒</button>Width <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v1.width }} cyc</span></span>
                                                <input class="submenu-input" type="range" min="3.0" max="10.0" step="0.25" v-model.number="neural_params.v1.width" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v1_focus" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_focus" @focusin="neural_sculptor_tip = neural_param_tips.v1_focus">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(10) }" title="Pin V1 Focus" @click.prevent="neural_toggle_lock_dim(10)">🔒</button>Focus (C↔A) <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.v1.focus * 100) }}% Tip</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.v1.focus" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v1_shape" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_shape" @focusin="neural_sculptor_tip = neural_param_tips.v1_shape">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(21) }" title="Pin V1 Shape" @click.prevent="neural_toggle_lock_dim(21)">🔒</button>V1 Shape <i class="neural-tip-cue">?</i></span></span>
                                                <select class="submenu-select neural-select" v-model.number="neural_params.v1.shapeIdx" @change="neural_apply_manual_sliders()">
                                                    <option v-for="(sp, sIdx) in neural_shape_presets" :key="'v1sp-' + sp.id" :value="sIdx">{{ sp.label }}</option>
                                                </select>
                                            </label>
                                            <div style="display: flex; align-items: center; justify-content: space-between; margin-top: 2px;">
                                                <label class="coyote-check-item" style="margin: 0; font-size: 0.69rem;" :title="neural_param_tips.v1_fill_lock" @mouseenter="neural_sculptor_tip = neural_param_tips.v1_fill_lock">
                                                    <input type="checkbox" v-model="neural_params.v1.fillLock" @change="neural_apply_manual_sliders()"/>
                                                    <span>Gap-Fill Lock</span>
                                                </label>
                                                <button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(11) }" title="Pin Gap-Fill Lock state" @click.prevent="neural_toggle_lock_dim(11)">🔒</button>
                                            </div>
                                        </div>

                                        <!-- Voice 2 -->
                                        <div class="neural-osc-box">
                                            <div class="neural-osc-head-row">
                                                <div class="neural-osc-title">V2 Accent / Overtone</div>
                                                <button type="button" class="neural-lock-btn" :class="{ locked: neural_is_group_locked('v2') }" title="Pin/unpin all V2 Accent axes during exploration & morphing" @click="neural_toggle_lock_group('v2')">{{ neural_is_group_locked('v2') ? '🔒 V2' : '🔓 V2' }}</button>
                                            </div>
                                            <label class="neural-fader-row" :title="neural_param_tips.v2_amp" @mouseenter="neural_sculptor_tip = neural_param_tips.v2_amp" @focusin="neural_sculptor_tip = neural_param_tips.v2_amp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(12) }" title="Pin V2 Level" @click.prevent="neural_toggle_lock_dim(12)">🔒</button>Level <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.v2.amp * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="0.85" step="0.02" v-model.number="neural_params.v2.amp" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v2_fc" @mouseenter="neural_sculptor_tip = neural_param_tips.v2_fc" @focusin="neural_sculptor_tip = neural_param_tips.v2_fc">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(13) }" title="Pin V2 Carrier" @click.prevent="neural_toggle_lock_dim(13)">🔒</button>Carrier <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v2.fc }} Hz</span></span>
                                                <input class="submenu-input" type="range" min="950" max="2200" step="10" v-model.number="neural_params.v2.fc" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v2_fp" @mouseenter="neural_sculptor_tip = neural_param_tips.v2_fp" @focusin="neural_sculptor_tip = neural_param_tips.v2_fp">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(14) }" title="Pin V2 Pulse Rate" @click.prevent="neural_toggle_lock_dim(14)">🔒</button>Pulse Rate <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.v2.fp }} /s</span></span>
                                                <input class="submenu-input" type="range" min="20" max="120" step="1" v-model.number="neural_params.v2.fp" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.v2_focus" @mouseenter="neural_sculptor_tip = neural_param_tips.v2_focus" @focusin="neural_sculptor_tip = neural_param_tips.v2_focus">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(15) }" title="Pin V2 Focus" @click.prevent="neural_toggle_lock_dim(15)">🔒</button>Focus (C↔A) <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.v2.focus * 100) }}% Tip</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.v2.focus" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                        </div>

                                        <!-- Global 3P Field & Autonomous Motion -->
                                        <div class="neural-osc-box">
                                            <div class="neural-osc-head-row">
                                                <div class="neural-osc-title">3P Field &amp; Motion LFO</div>
                                                <button type="button" class="neural-lock-btn" :class="{ locked: neural_is_group_locked('field') }" title="Pin/unpin all 3P Field & Motion axes during exploration & morphing" @click="neural_toggle_lock_group('field')">{{ neural_is_group_locked('field') ? '🔒 Field' : '🔓 Field' }}</button>
                                            </div>
                                            <label class="neural-fader-row" :title="neural_param_tips.bridge_b" @mouseenter="neural_sculptor_tip = neural_param_tips.bridge_b" @focusin="neural_sculptor_tip = neural_param_tips.bridge_b">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(20) }" title="Pin Scrotum-B Bridge" @click.prevent="neural_toggle_lock_dim(20)">🔒</button>Scrotum-B Bridge <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round((neural_params.bridgeB ?? 0.42) * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.bridgeB" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.motion_depth" @mouseenter="neural_sculptor_tip = neural_param_tips.motion_depth" @focusin="neural_sculptor_tip = neural_param_tips.motion_depth">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(24) }" title="Pin Motion Depth" @click.prevent="neural_toggle_lock_dim(24)">🔒</button>Motion Depth <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round((neural_params.motionDepth ?? 0) * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.motionDepth" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.motion_hz" @mouseenter="neural_sculptor_tip = neural_param_tips.motion_hz" @focusin="neural_sculptor_tip = neural_param_tips.motion_hz">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(23) }" title="Pin Motion Rate" @click.prevent="neural_toggle_lock_dim(23)">🔒</button>Motion Rate <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Number(neural_params.motionHz ?? 0.16).toFixed(2) }} Hz</span></span>
                                                <input class="submenu-input" type="range" min="0.05" max="0.80" step="0.01" v-model.number="neural_params.motionHz" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.steer" @mouseenter="neural_sculptor_tip = neural_param_tips.steer" @focusin="neural_sculptor_tip = neural_param_tips.steer">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(16) }" title="Pin 2nd-Harm Steer" @click.prevent="neural_toggle_lock_dim(16)">🔒</button>2nd-Harm Steer <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_params.steer }}</span></span>
                                                <input class="submenu-input" type="range" min="-0.35" max="0.35" step="0.02" v-model.number="neural_params.steer" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.ellip" @mouseenter="neural_sculptor_tip = neural_param_tips.ellip" @focusin="neural_sculptor_tip = neural_param_tips.ellip">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(17) }" title="Pin Clarke Ellip" @click.prevent="neural_toggle_lock_dim(17)">🔒</button>Clarke Ellip <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.ellip * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.ellip" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.jitter" @mouseenter="neural_sculptor_tip = neural_param_tips.jitter" @focusin="neural_sculptor_tip = neural_param_tips.jitter">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(18) }" title="Pin 1/f Drift Depth" @click.prevent="neural_toggle_lock_dim(18)">🔒</button>1/f Drift Depth <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round((neural_params.jitter ?? 0.08) * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="0.30" step="0.01" v-model.number="neural_params.jitter" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                            <label class="neural-fader-row" :title="neural_param_tips.breath_depth" @mouseenter="neural_sculptor_tip = neural_param_tips.breath_depth" @focusin="neural_sculptor_tip = neural_param_tips.breath_depth">
                                                <span class="neural-fader-head"><span class="neural-fader-label"><button type="button" class="neural-lock-btn" :class="{ locked: neural_is_dim_locked(19) }" title="Pin Breath Coupling" @click.prevent="neural_toggle_lock_dim(19)">🔒</button>Breath Coupling <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round(neural_params.breathDepth * 100) }}%</span></span>
                                                <input class="submenu-input" type="range" min="0" max="1" step="0.02" v-model.number="neural_params.breathDepth" @input="neural_apply_manual_sliders()"/>
                                            </label>
                                        </div>
                                    </div>

                                    <div class="neural-tip-bar">
                                        {{ neural_sculptor_tip || '💡 Hover or focus any slider above for a physical description of its sensation effect.' }}
                                    </div>
                                </div>

                                <!-- Card E: Exploration & Smart Mode Tuning -->
                                <div class="daw-module-card accent-cyan">
                                    <div class="daw-module-header">
                                        <span class="daw-module-title">
                                            <span class="daw-module-led"></span>
                                            Exploration &amp; Smart Mode Tuning
                                        </span>
                                        <span class="daw-digital-readout">{{ neural_config.strategy === 'qd_logei' ? 'QD + LogEI' : (neural_config.strategy === 'frontier' ? 'Frontier' : (neural_config.strategy === 'straddle' ? 'Straddle' : (neural_config.strategy === 'ucb' ? 'Safe UCB' : 'Thompson'))) }}</span>
                                    </div>

                                    <label class="neural-fader-row" :title="neural_param_tips.strategy" @mouseenter="neural_tuning_tip = neural_param_tips.strategy" @focusin="neural_tuning_tip = neural_param_tips.strategy">
                                        <span class="neural-fader-head"><span class="neural-fader-label">Acquisition Strategy <i class="neural-tip-cue">?</i></span></span>
                                        <select class="submenu-select neural-select" v-model="neural_config.strategy" @change="neural_update_config()">
                                            <option value="qd_logei">QD + Constrained LogEI / Straddle (Next-Gen)</option>
                                            <option value="frontier">Frontier Novelty (Max Safe Uncertainty)</option>
                                            <option value="straddle">Safe Straddle (iS Boundary)</option>
                                            <option value="thompson">Thompson Sampling (Balanced)</option>
                                            <option value="ucb">Safe UCB (Curiosity-Weighted)</option>
                                        </select>
                                    </label>

                                    <div class="neural-tuning-grid">
                                        <label class="neural-fader-row" :title="neural_param_tips.beta" @mouseenter="neural_tuning_tip = neural_param_tips.beta" @focusin="neural_tuning_tip = neural_param_tips.beta">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Exploration Balance <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">β={{ neural_config.beta }}</span></span>
                                            <input class="submenu-input" type="range" min="0.3" max="2.5" step="0.05" v-model.number="neural_config.beta" @change="neural_update_config()"/>
                                        </label>
                                        <label class="neural-fader-row" :title="neural_param_tips.morph_speed" @mouseenter="neural_tuning_tip = neural_param_tips.morph_speed" @focusin="neural_tuning_tip = neural_param_tips.morph_speed">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Morph Speed <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_config.morphSpeed }}x</span></span>
                                            <input class="submenu-input" type="range" min="0.1" max="1.5" step="0.05" v-model.number="neural_config.morphSpeed" @change="neural_update_config()"/>
                                        </label>
                                        <label class="neural-fader-row" :title="neural_param_tips.repulsion" @mouseenter="neural_tuning_tip = neural_param_tips.repulsion" @focusin="neural_tuning_tip = neural_param_tips.repulsion">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Anti-Hab Repulsion <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_config.repulsion }}</span></span>
                                            <input class="submenu-input" type="range" min="0.1" max="2.0" step="0.05" v-model.number="neural_config.repulsion" @change="neural_update_config()"/>
                                        </label>
                                        <label class="neural-fader-row" :title="neural_param_tips.xf_sec" @mouseenter="neural_tuning_tip = neural_param_tips.xf_sec" @focusin="neural_tuning_tip = neural_param_tips.xf_sec">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Click Crossfade <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ neural_config.xfSec }}s</span></span>
                                            <input class="submenu-input" type="range" min="0.5" max="3.0" step="0.1" v-model.number="neural_config.xfSec" @change="neural_update_config()"/>
                                        </label>
                                        <label class="neural-fader-row" :title="neural_param_tips.max_aversion" @mouseenter="neural_tuning_tip = neural_param_tips.max_aversion" @focusin="neural_tuning_tip = neural_param_tips.max_aversion">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Max Sting Risk <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Math.round((neural_config.maxAversion ?? 0.28) * 100) }}%</span></span>
                                            <input class="submenu-input" type="range" min="0.10" max="0.60" step="0.02" v-model.number="neural_config.maxAversion" @change="neural_update_config()"/>
                                        </label>
                                        <label class="neural-fader-row" :title="neural_param_tips.temperature" @mouseenter="neural_tuning_tip = neural_param_tips.temperature" @focusin="neural_tuning_tip = neural_param_tips.temperature">
                                            <span class="neural-fader-head"><span class="neural-fader-label">Smart Drift Temp <i class="neural-tip-cue">?</i></span><span class="neural-fader-val">{{ Number(neural_config.temperature ?? 0.045).toFixed(3) }}</span></span>
                                            <input class="submenu-input" type="range" min="0" max="0.15" step="0.005" v-model.number="neural_config.temperature" @change="neural_update_config()"/>
                                        </label>
                                    </div>

                                    <label class="coyote-check-item" style="margin: 4px 0 0 0; font-size: 0.70rem;" :title="neural_param_tips.use_neural_climax" @mouseenter="neural_tuning_tip = neural_param_tips.use_neural_climax">
                                        <input type="checkbox" v-model="neural_config.useNeuralClimax" @change="neural_update_config()"/>
                                        <span>✨ iS Climax &amp; Edge Synthesis (use learned 25D peaks for W/U/N/L &amp; E; uncheck for classic macro climax)</span>
                                    </label>

                                    <label class="coyote-check-item" style="margin: 4px 0 0 0; font-size: 0.70rem;" :title="neural_param_tips.use_smart_pacing" @mouseenter="neural_tuning_tip = neural_param_tips.use_smart_pacing">
                                        <input type="checkbox" v-model="neural_config.useSmartPacing" @change="neural_update_config()"/>
                                        <span>🎼 Smart Contrast Choreography &amp; Sustainability Pacing (prefer synergistic niche transitions &amp; linger on durable sweet spots)</span>
                                    </label>

                                    <div class="neural-tip-bar">
                                        {{ neural_tuning_tip || '💡 Hover any tuning control to see how it shapes exploration & Smart Mode morphing.' }}
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Section 8.2: Skippable 5-Second Post-Session Rating Card Modal -->
            <div v-if="telem_rating_open" class="telem-rating-backdrop" role="dialog" aria-modal="true" aria-label="Post-Session Rating Card" @click.self="telem_skip_rating()">
                <div class="telem-rating-card" @click.stop>
                    <div class="coyote-row-spread" style="margin-bottom: 6px;">
                        <strong style="font-size: 0.9rem; color: #f8fafc;">📝 Quick Post-Session Rating</strong>
                        <button type="button" class="coyote-step-btn" @click="telem_skip_rating()">Skip [Esc]</button>
                    </div>
                    <div v-if="telem_rating_summary" class="coyote-subnote" style="margin-bottom: 8px;">
                        Session {{ Math.round(telem_rating_summary.durationSec || 0) }}s •
                        Knob Slope: {{ telem_rating_summary.potSlopePctPerMin ?? '—' }}%/min •
                        Recoils: {{ telem_rating_summary.recoilCount || 0 }} •
                        Bookmarks: {{ telem_rating_summary.bookmarkCount || 0 }}
                    </div>
                    <div class="telem-star-row">
                        <label>Overall Pleasure:</label>
                        <div class="telem-stars">
                            <button v-for="n in 5" :key="'pl-' + n" type="button" class="telem-star-btn" :class="{ active: telem_rating_pleasure >= n }" @click="telem_rating_pleasure = n">★</button>
                        </div>
                    </div>
                    <div class="telem-star-row">
                        <label>Climax Depth:</label>
                        <div class="telem-stars">
                            <button v-for="n in 5" :key="'cx-' + n" type="button" class="telem-star-btn" :class="{ active: telem_rating_climax >= n }" @click="telem_rating_climax = n">★</button>
                        </div>
                    </div>
                    <div class="lab-tag-row" style="margin: 8px 0;">
                        <button
                            v-for="tg in telem_rating_tags_list"
                            :key="tg.id"
                            type="button"
                            class="lab-tag-pill"
                            :class="{ active: telem_rating_tags.includes(tg.id) }"
                            @click="telem_toggle_rating_tag(tg.id)"
                        >{{ tg.label }}</button>
                    </div>
                    <input class="submenu-input" type="text" v-model="telem_rating_notes" placeholder="Optional 1-line note (e.g., pad shift, standout mode)..." style="width: 100%; margin-bottom: 10px;"/>
                    <div class="coyote-row-spread">
                        <button type="button" class="submenu-btn secondary" style="height: 32px;" @click="telem_skip_rating()">Skip</button>
                        <button type="button" class="submenu-btn primary" style="height: 32px;" @click="telem_submit_rating()">Save Rating</button>
                    </div>
                </div>
            </div>

            <!-- Shared Theme & Settings Modal -->
            <theme-settings-modal
                v-if="!embedded"
                :visible="isSettingsOpen"
                :current-theme="currentTheme"
                :themes="themes"
                @select-theme="setTheme"
                @close="isSettingsOpen = false"
            ></theme-settings-modal>
        </div>
    `
};

export { coyote_controller };
export default coyote_controller;
if (typeof window !== 'undefined') {
    window.coyote_controller = coyote_controller;
}