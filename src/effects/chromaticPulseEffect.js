/**
 * chromaticPulseEffect.js
 * Chromatic Pulse & Color-Temperature Entrainment Engine.
 * Modulates CSS filter variables (--chromatic-hue, --chromatic-saturate, --chromatic-contrast)
 * in lockstep with Harmonic Grid Sync (or an independent cycle when Harmonic Sync is off):
 *   - Inhale Peak: warm, high-saturation luminous bloom
 *   - Exhale Trough: cool, deep desaturated indigo/obsidian release
 *
 * Maintains a continuous C1-smooth phase state (_cycleProgress, _inhaleRatio, _lastBreathWave)
 * using the exact same respiratory cosine wave (-Math.cos on inhale, +Math.cos on exhale)
 * whether driven externally by harmonicGridSync or self-ticking, preventing any color reset
 * or phase jump when other effects start, stop, pause, or shift focus.
 */

export class chromaticPulseEffect {
    intensity = 0.55;         // 0.0 to 1.0
    mode = 'warm_cool';       // 'warm_cool' | 'violet_trance' | 'amber_bloom' | 'psychedelic_drift'
    cycle_period_s = 10;      // Used when running standalone without Harmonic Sync
    sync_to_harmony = true;   // When true, driven directly by harmonicGridSync onPhaseTick
    running = false;
    _harmonyActive = false;   // True when harmonicGridSync is currently active
    _standaloneTimer = null;
    _startTime = 0;
    _lastTickTime = 0;
    _lastExternalSync = 0;
    _cycleProgress = 0;       // Continuous [0.0, 1.0) phase across standalone <-> harmonic handoffs
    _inhaleRatio = 0.40;      // Continuous inhale ratio matching harmonicGridSync
    _lastBreathWave = -1.0;
    _fadeInFactor = 1.0;
    _fadeInDurationMs = 2200;
    _skipInternalEase = false;
    audio_reactive = false;
    audio_reactive_depth = 0.28;
    _audioEnvelopeLevel = 0.0;
    _cachedVarTarget = null;
    _lastHueStr = '';
    _lastSatStr = '';
    _lastContrastStr = '';

    constructor() {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
    }

    _getCssVarTarget() {
        if (typeof document === 'undefined') return null;
        if (this._cachedVarTarget && this._cachedVarTarget.isConnected !== false) {
            return this._cachedVarTarget;
        }
        // Scope CSS variables to the shuffler stage container to avoid global <html> style recalcs
        const stage = (typeof document.querySelector === 'function')
            ? document.querySelector('.shuffler-component-container')
            : null;
        this._cachedVarTarget = stage || document.documentElement;
        return this._cachedVarTarget;
    }

    start(options = {}) {
        if (typeof document !== 'undefined' && document.documentElement) {
            document.documentElement.classList.add('chromatic-pulse-active');
        }
        if (this.running) {
            if (options.skipInternalEase !== undefined) {
                this._skipInternalEase = Boolean(options.skipInternalEase);
                if (this._skipInternalEase) this._fadeInFactor = 1.0;
            }
            // Already running: keep current continuous phase without resetting!
            this.applyBreathWave(this._lastBreathWave);
            return;
        }
        this.running = true;
        const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        this._startTime = now;
        this._lastTickTime = now;
        this._skipInternalEase = Boolean(options.skipInternalEase);
        this._fadeInDurationMs = Math.max(200, Number(options.easeInDurationMs) || 2200);
        this._fadeInFactor = this._skipInternalEase ? 1.0 : 0.0;
        this.applyBreathWave(this.computeWaveFromProgress(this._cycleProgress, this._inhaleRatio));
        this._startStandaloneLoop();
    }

    setHarmonyActive(active) {
        this._harmonyActive = Boolean(active);
        if (!this._harmonyActive) {
            // Clear external sync timestamp so standalone resumes on the next 50ms tick without a 2.5s freeze
            this._lastExternalSync = 0;
        }
        this._lastTickTime = (typeof performance !== 'undefined') ? performance.now() : Date.now();
    }

    computeWaveFromProgress(cycleProgress = 0, inhaleRatio = 0.40) {
        const prog = ((Number(cycleProgress) || 0) % 1.0 + 1.0) % 1.0;
        const ratio = Math.max(0.20, Math.min(0.80, Number(inhaleRatio) || 0.40));
        if (prog < ratio) {
            const phase = prog / ratio;
            return -Math.cos(phase * Math.PI);
        }
        const phase = (prog - ratio) / (1.0 - ratio);
        return Math.cos(phase * Math.PI);
    }

    _updateFadeInFactor() {
        if (this._skipInternalEase) {
            this._fadeInFactor = 1.0;
            return;
        }
        if (this._fadeInFactor < 1.0) {
            const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
            const elapsedMs = Math.max(0, now - this._startTime);
            const rawT = Math.max(0, Math.min(1, elapsedMs / this._fadeInDurationMs));
            this._fadeInFactor = 0.5 - 0.5 * Math.cos(rawT * Math.PI);
        }
    }

    _startStandaloneLoop() {
        if (this._standaloneTimer) clearInterval(this._standaloneTimer);
        this._lastTickTime = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        this._standaloneTimer = setInterval(() => {
            if (!this.running) return;
            const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
            const dtSec = Math.max(0, Math.min(0.5, (now - (this._lastTickTime || now)) / 1000));
            this._lastTickTime = now;
            this._updateFadeInFactor();

            const drivenByHarmony = this.sync_to_harmony && (this._harmonyActive || (this._lastExternalSync > 0 && (now - this._lastExternalSync <= 2500)));
            if (!drivenByHarmony) {
                const period = Math.max(4, Number(this.cycle_period_s) || 10);
                this._cycleProgress = (this._cycleProgress + (dtSec / period)) % 1.0;
                const breathWave = this.computeWaveFromProgress(this._cycleProgress, this._inhaleRatio);
                this.applyBreathWave(breathWave);
            }
        }, 50);
    }

    syncToPhase(cycleProgress, inhaleRatio = 0.40, breathWave = null) {
        if (!this.running || !this.sync_to_harmony) return;
        const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        this._harmonyActive = true;
        this._lastExternalSync = now;
        this._lastTickTime = now;
        this._updateFadeInFactor();
        if (cycleProgress !== undefined && cycleProgress !== null && !isNaN(cycleProgress)) {
            this._cycleProgress = ((Number(cycleProgress) % 1.0) + 1.0) % 1.0;
        }
        if (inhaleRatio !== undefined && inhaleRatio !== null && !isNaN(inhaleRatio)) {
            this._inhaleRatio = Math.max(0.20, Math.min(0.80, Number(inhaleRatio)));
        }
        const wave = (breathWave !== undefined && breathWave !== null && !isNaN(breathWave))
            ? Number(breathWave)
            : this.computeWaveFromProgress(this._cycleProgress, this._inhaleRatio);
        this.applyBreathWave(wave);
    }

    applyBreathWave(breathWave = 0) {
        if (!this.running || typeof document === 'undefined' || !document.documentElement) return;
        const w = Math.max(-1.0, Math.min(1.0, Number(breathWave) || 0));
        this._lastBreathWave = w;
        const depth = Math.max(0.0, Math.min(1.0, this.intensity * this._fadeInFactor));

        let hueDeg = 0;
        let sat = 1.0;
        let contrast = 1.0;

        switch (this.mode) {
            case 'violet_trance':
                hueDeg = w * -28 * depth;
                sat = 1.0 + (w * 0.40 * depth);
                contrast = 1.0 + (w * 0.10 * depth);
                break;
            case 'amber_bloom':
                hueDeg = w * 16 * depth;
                sat = 1.0 + (0.05 * depth) + (w * 0.45 * depth);
                contrast = 1.0 + (0.02 * depth) + (w * 0.12 * depth);
                break;
            case 'psychedelic_drift':
                hueDeg = w * 55 * depth;
                sat = 1.0 + (0.15 * depth) + (w * 0.55 * depth);
                contrast = 1.0 + (0.05 * depth) + (w * 0.14 * depth);
                break;
            case 'warm_cool':
            default:
                // Inhale (+1): warm golden bloom (+14deg, high sat); Exhale (-1): cool indigo trough (-18deg, lower sat)
                hueDeg = (w >= 0 ? w * 14 : w * 18) * depth;
                sat = 1.0 + (w * 0.38 * depth);
                contrast = 1.0 + (w * 0.09 * depth);
                break;
        }

        if (this.audio_reactive && this._audioEnvelopeLevel > 0.01) {
            const aDepth = Math.max(0.05, Math.min(0.65, Number(this.audio_reactive_depth) || 0.28)) * this._fadeInFactor;
            const env = this._audioEnvelopeLevel;
            hueDeg += env * 12 * aDepth;
            sat += env * 0.36 * aDepth;
            contrast += env * 0.09 * aDepth;
        }

        const root = document.documentElement;
        if (!root.classList.contains('chromatic-pulse-active')) {
            root.classList.add('chromatic-pulse-active');
        }
        const varTarget = this._getCssVarTarget() || root;
        const hueStr = `${hueDeg.toFixed(1)}deg`;
        const satStr = sat.toFixed(3);
        const contrastStr = contrast.toFixed(3);
        if (hueStr !== this._lastHueStr) {
            this._lastHueStr = hueStr;
            varTarget.style.setProperty('--chromatic-hue', hueStr);
        }
        if (satStr !== this._lastSatStr) {
            this._lastSatStr = satStr;
            varTarget.style.setProperty('--chromatic-saturate', satStr);
        }
        if (contrastStr !== this._lastContrastStr) {
            this._lastContrastStr = contrastStr;
            varTarget.style.setProperty('--chromatic-contrast', contrastStr);
        }
    }

    setAudioEnvelopeLevel(level01 = 0) {
        this._audioEnvelopeLevel = Math.max(0, Math.min(1, Number(level01) || 0));
        if (this.running && this.audio_reactive) {
            this.applyBreathWave(this._lastBreathWave);
        }
    }

    stop() {
        this.running = false;
        this._fadeInFactor = 0.0;
        if (this._standaloneTimer) {
            clearInterval(this._standaloneTimer);
            this._standaloneTimer = null;
        }
        if (typeof document !== 'undefined' && document.documentElement) {
            const root = document.documentElement;
            root.classList.remove('chromatic-pulse-active');
            const varTarget = this._getCssVarTarget() || root;
            varTarget.style.setProperty('--chromatic-hue', '0deg');
            varTarget.style.setProperty('--chromatic-saturate', '1');
            varTarget.style.setProperty('--chromatic-contrast', '1');
        }
        this._cachedVarTarget = null;
        this._lastHueStr = '';
        this._lastSatStr = '';
        this._lastContrastStr = '';
    }

    isRunning() {
        return this.running;
    }

    updateSettings(intensity, mode = 'warm_cool', syncToHarmony = true, cyclePeriodS = 10, inhaleRatio = null) {
        if (intensity && typeof intensity === 'object') {
            const opts = intensity;
            if (opts.audio_reactive !== undefined) this.audio_reactive = Boolean(opts.audio_reactive);
            if (opts.audio_reactive_depth !== undefined && !isNaN(Number(opts.audio_reactive_depth))) {
                this.audio_reactive_depth = Math.max(0.05, Math.min(0.65, Number(opts.audio_reactive_depth)));
            }
            return this.updateSettings(
                opts.intensity,
                opts.mode ?? this.mode,
                opts.sync_to_harmony ?? opts.syncToHarmony ?? this.sync_to_harmony,
                opts.cycle_period_s ?? opts.cyclePeriodS ?? this.cycle_period_s,
                opts.inhale_ratio ?? opts.inhaleRatio ?? null
            );
        }
        if (intensity !== undefined && intensity !== null && !isNaN(Number(intensity))) {
            this.intensity = Math.max(0.0, Math.min(1.0, Number(intensity)));
        }
        this.mode = mode || 'warm_cool';
        this.sync_to_harmony = Boolean(syncToHarmony);
        if (cyclePeriodS !== undefined && cyclePeriodS !== null && !isNaN(Number(cyclePeriodS))) {
            this.cycle_period_s = Math.max(4, Math.min(20, Number(cyclePeriodS)));
        }
        if (inhaleRatio !== null && inhaleRatio !== undefined && !isNaN(inhaleRatio)) {
            this._inhaleRatio = Math.max(0.20, Math.min(0.80, Number(inhaleRatio)));
        }
        if (this.running) {
            this.applyBreathWave(this._lastBreathWave);
        }
    }
}
