/**
 * breathingVignetteEffect.js
 * Peripheral Visual Pacing, Elliptical VR Foveal Masking & Borderless OLED Feathering
 *
 * Supports:
 * - Circular or Ultra-Wide Elliptical VR foveal aperture (`shape_mode`: 'circle' | 'ellipse_vr')
 *   with configurable clear foveal aperture (`aperture_pct`: 15% - 65%) and horizontal aspect
 *   stretch (`ellipse_aspect`: 1.0 - 2.8) so 21:9 / 32:9 VR screens retain peripheral cell
 *   visibility while gently masking upper/lower fields.
 * - Borderless OLED Edge Feathering (`oled_feather` & `oled_feather_pct`: 1% - 18%), rendering
 *   a pure-#000000 inward gradient around the outer viewport perimeter so rectangular monitor
 *   borders dissolve seamlessly into a dimmed mixed-reality / VR environment.
 * - Full phase-locked synchronization with `harmonicGridSync`.
 */
export class breathingVignetteEffect {
    overlay_id = 'breathing_vignette_overlay';
    cycle_duration = 10;     // Total breath cycle in seconds (default 10s = 6 breaths/min, 0.1Hz)
    inhale_ratio = 0.4;      // 40% inhale, 60% exhale (parasympathetic bias)
    max_intensity = 0.55;    // Peak vignette darkness on exhale (0.1 to 0.95)
    min_intensity = 0.08;    // Minimum vignette darkness on inhale peak
    color_rgb = '0, 0, 0';   // RGB string for vignette tint (e.g., '0, 0, 0' or '40, 18, 2')
    ratio_preset = '4-6';

    // Ultra-Wide VR Elliptical Masking & Borderless OLED Feathering
    shape_mode = 'circle';   // 'circle' | 'ellipse_vr'
    aperture_pct = 35;       // Clear central foveal radius (% of viewport, 15 - 65)
    ellipse_aspect = 1.85;   // Horizontal-to-vertical aspect multiplier in 'ellipse_vr' mode (1.0 - 2.8)
    oled_feather = false;    // Dissolve outer window edges into pure #000000 for VR passthrough
    oled_feather_pct = 6;    // Outer frame feathering width (% of viewport edges, 1 - 18)

    // Audio Envelope Follower Coupling
    audio_reactive = false;
    audio_reactive_depth = 0.25;
    _audioEnvelopeLevel = 0.0;

    running = false;
    phase = 'inhale';        // 'inhale' or 'exhale'
    _timeoutId = null;
    _cycleStartTime = 0;
    _fadeInFactor = 1.0;
    _fadeInTimer = null;
    _externallyDriven = false;
    _lastRenderedOpacity = 0;
    _lastCycleProgress = 0;
    _lastBreathWave = -1.0;
    _cachedEl = null;
    _cachedFeatherEl = null;
    _lastGradientBg = '';
    _lastTransition = '';
    _lastWrittenOpacity = null;

    _writeStyleTransition(el, transition) {
        if (!el) return;
        if (this._lastTransition !== transition) {
            this._lastTransition = transition;
            el.style.transition = transition;
        }
    }

    _writeStyleOpacity(el, opacity) {
        if (!el) return;
        if (this._lastWrittenOpacity !== opacity) {
            this._lastWrittenOpacity = opacity;
            el.style.opacity = `${opacity}`;
        }
    }

    _computeBreathWave(cycleProgress, inhaleRatio = this.inhale_ratio) {
        const p = ((Number(cycleProgress) % 1.0) + 1.0) % 1.0;
        const r = Math.max(0.15, Math.min(0.85, Number(inhaleRatio) || 0.40));
        if (p < r) {
            return -Math.cos((p / r) * Math.PI);
        }
        return Math.cos(((p - r) / (1.0 - r)) * Math.PI);
    }

    _getOverlayEl() {
        if (typeof document === 'undefined') return null;
        if (this._cachedEl && this._cachedEl.isConnected !== false) return this._cachedEl;
        this._cachedEl = document.getElementById(this.overlay_id) || document.getElementById('breathing_vignette_overlay');
        return this._cachedEl;
    }

    _getFeatherEl() {
        if (typeof document === 'undefined') return null;
        if (this._cachedFeatherEl && this._cachedFeatherEl.isConnected !== false) return this._cachedFeatherEl;
        this._cachedFeatherEl = document.getElementById('vr_oled_feather_overlay');
        return this._cachedFeatherEl;
    }

    constructor(overlayIdOrDuration = 'breathing_vignette_overlay', max_intensity = 0.55, inhale_ratio = 0.4, color_rgb = '0, 0, 0') {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        if (typeof overlayIdOrDuration === 'string') {
            this.overlay_id = overlayIdOrDuration;
        } else if (!isNaN(Number(overlayIdOrDuration))) {
            this.cycle_duration = Number(overlayIdOrDuration) || 10;
        }
        this.max_intensity = max_intensity;
        this.inhale_ratio = inhale_ratio;
        this.color_rgb = color_rgb;
    }

    _resolveRatioValue(ratioInput) {
        if (typeof ratioInput === 'string') {
            this.ratio_preset = ratioInput;
            if (ratioInput === '5-5') return 0.50;
            if (ratioInput === '3-7') return 0.30;
            if (ratioInput === '4-8') return 0.33;
            return 0.40;
        }
        const n = Number(ratioInput);
        if (!isNaN(n) && n >= 0.2 && n <= 0.65) {
            return n;
        }
        return this.inhale_ratio || 0.40;
    }

    _buildGradientBackground() {
        const baseAperture = Math.max(15, Math.min(65, Number(this.aperture_pct) || 35));
        const audioPulse = (this.audio_reactive && this._audioEnvelopeLevel > 0)
            ? (this._audioEnvelopeLevel * 18 * Math.max(0.05, Math.min(0.60, Number(this.audio_reactive_depth) || 0.25)))
            : 0;
        const innerStop = Math.max(12, Math.min(68, Number((baseAperture - audioPulse).toFixed(1))));
        if (this.shape_mode === 'ellipse_vr') {
            const aspect = Math.max(1.0, Math.min(2.8, Number(this.ellipse_aspect) || 1.85));
            const rx = Math.min(185, Math.round(70 * aspect));
            const ry = 74;
            return `radial-gradient(ellipse ${rx}% ${ry}% at 50% 50%, rgba(${this.color_rgb}, 0) 0%, rgba(${this.color_rgb}, 0) ${innerStop}%, rgba(${this.color_rgb}, 0.58) ${Math.min(92, innerStop + 32)}%, rgba(${this.color_rgb}, 1) 100%)`;
        }
        return `radial-gradient(circle at center, transparent ${innerStop}%, rgba(${this.color_rgb}, 1) 100%)`;
    }

    _applyOledFeatherOverlay() {
        if (typeof document === 'undefined') return;
        const featherEl = document.getElementById('vr_oled_feather_overlay');
        if (!featherEl) return;

        if (!this.oled_feather) {
            featherEl.style.opacity = '0';
            return;
        }

        const pct = Math.max(1, Math.min(18, Number(this.oled_feather_pct) || 6));
        const softPct = Math.min(35, Number((pct * 1.85).toFixed(2)));
        featherEl.style.setProperty('--oled-feather-pct', `${pct}%`);
        featherEl.style.setProperty('--oled-feather-soft-pct', `${softPct}%`);
        featherEl.style.background = [
            `linear-gradient(to right, #000000 0%, rgba(0,0,0,0.86) ${(pct * 0.55).toFixed(2)}%, transparent ${softPct}%, transparent ${(100 - softPct).toFixed(2)}%, rgba(0,0,0,0.86) ${(100 - (pct * 0.55)).toFixed(2)}%, #000000 100%)`,
            `linear-gradient(to bottom, #000000 0%, rgba(0,0,0,0.86) ${(pct * 0.55).toFixed(2)}%, transparent ${softPct}%, transparent ${(100 - softPct).toFixed(2)}%, rgba(0,0,0,0.86) ${(100 - (pct * 0.55)).toFixed(2)}%, #000000 100%)`
        ].join(', ');
        featherEl.style.opacity = '1';
    }

    _beginEaseIn(options = {}) {
        if (this._fadeInTimer) {
            clearInterval(this._fadeInTimer);
            this._fadeInTimer = null;
        }
        if (!options || !options.skipInternalEase) {
            this._fadeInFactor = 0.0;
            const easeDurationMs = Math.max(400, Number(options?.easeInDurationMs) || 2400);
            const easeStart = performance.now();
            this._fadeInTimer = setInterval(() => {
                if (!this.running) {
                    clearInterval(this._fadeInTimer);
                    this._fadeInTimer = null;
                    return;
                }
                const t = Math.min(1, (performance.now() - easeStart) / easeDurationMs);
                this._fadeInFactor = 0.5 - 0.5 * Math.cos(t * Math.PI);
                if (this._externallyDriven) {
                    this.syncToPhase(this._lastCycleProgress, this.inhale_ratio, this._lastBreathWave);
                } else {
                    const el = this._getOverlayEl();
                    if (el) {
                        const targetOp = this.phase === 'exhale' ? this.max_intensity : this.min_intensity;
                        this._writeStyleOpacity(el, Number((targetOp * this._fadeInFactor).toFixed(3)));
                    }
                }
                if (t >= 1) {
                    this._fadeInFactor = 1.0;
                    clearInterval(this._fadeInTimer);
                    this._fadeInTimer = null;
                }
            }, 60);
        } else {
            this._fadeInFactor = 1.0;
        }
    }

    start(offsetOrOptions = 0, maybeOptions = {}) {
        let options = maybeOptions || {};
        let initialOffsetSec = 0;
        if (offsetOrOptions && typeof offsetOrOptions === 'object') {
            options = offsetOrOptions;
        } else if (!isNaN(Number(offsetOrOptions))) {
            initialOffsetSec = Number(offsetOrOptions) || 0;
        }

        const wasRunning = this.running;
        this.running = true;
        if (!wasRunning) {
            this._beginEaseIn(options);
        }

        this._applyVisuals();
        this._applyOledFeatherOverlay();

        if (initialOffsetSec > 0) {
            this.syncTo(this.cycle_duration, initialOffsetSec, { skipInternalEase: true });
        } else {
            this._cycleStartTime = performance.now();
            if (this._timeoutId) {
                clearTimeout(this._timeoutId);
                this._timeoutId = null;
            }
            this._runInhale();
        }
    }

    _applyVisuals() {
        if (typeof document === 'undefined') return;
        const el = this._getOverlayEl();
        if (!el) return;
        const bg = this._buildGradientBackground();
        if (bg !== this._lastGradientBg) {
            this._lastGradientBg = bg;
            el.style.setProperty('--vignette-color', this.color_rgb);
            el.style.background = bg;
        }
    }

    _runInhale() {
        if (!this.running) return;
        this.phase = 'inhale';
        this._cycleStartTime = performance.now();
        const el = this._getOverlayEl();
        const inhaleMs = Math.max(500, Math.round(this.cycle_duration * this.inhale_ratio * 1000));

        if (el) {
            const effMin = Number((this.min_intensity * this._fadeInFactor).toFixed(3));
            this._writeStyleTransition(el, `opacity ${inhaleMs}ms cubic-bezier(0.4, 0.0, 0.2, 1)`);
            this._writeStyleOpacity(el, effMin);
        }

        this._timeoutId = setTimeout(() => {
            this._runExhale();
        }, inhaleMs);
    }

    _runExhale() {
        if (!this.running) return;
        this.phase = 'exhale';
        const el = this._getOverlayEl();
        const exhaleMs = Math.max(500, Math.round(this.cycle_duration * (1 - this.inhale_ratio) * 1000));

        if (el) {
            const effMax = Number((this.max_intensity * this._fadeInFactor).toFixed(3));
            this._writeStyleTransition(el, `opacity ${exhaleMs}ms cubic-bezier(0.4, 0.0, 0.2, 1)`);
            this._writeStyleOpacity(el, effMax);
        }

        this._timeoutId = setTimeout(() => {
            this._runInhale();
        }, exhaleMs);
    }

    stop() {
        this.running = false;
        this._externallyDriven = false;
        if (this._fadeInTimer) {
            clearInterval(this._fadeInTimer);
            this._fadeInTimer = null;
        }
        this._fadeInFactor = 1.0;
        this._lastRenderedOpacity = 0;
        this._lastCycleProgress = 0;
        this._lastBreathWave = -1.0;
        this._lastGradientBg = '';
        this._lastTransition = '';
        this._lastWrittenOpacity = null;
        if (this._timeoutId) {
            clearTimeout(this._timeoutId);
            this._timeoutId = null;
        }
        if (typeof document !== 'undefined') {
            const el = this._getOverlayEl();
            if (el) {
                el.style.transition = 'opacity 500ms ease-out';
                el.style.opacity = '0';
            }
            const featherEl = this._getFeatherEl();
            if (featherEl) {
                featherEl.style.opacity = '0';
            }
        }
        this._cachedEl = null;
        this._cachedFeatherEl = null;
    }

    isRunning() {
        return this.running;
    }

    getElapsedInCycle() {
        if (!this.running || !this._cycleStartTime) return 0;
        const elapsedSec = (performance.now() - this._cycleStartTime) / 1000;
        return elapsedSec % this.cycle_duration;
    }

    syncTo(periodSec, elapsedSec = 0, options = {}) {
        this.cycle_duration = Math.max(4, Math.min(30, Number(periodSec) || 10));
        if (!this.running) {
            this.running = true;
            this._beginEaseIn(options);
        }
        this._applyVisuals();
        this._applyOledFeatherOverlay();

        if (this._timeoutId) {
            clearTimeout(this._timeoutId);
            this._timeoutId = null;
        }

        const cycleElapsed = ((elapsedSec % this.cycle_duration) + this.cycle_duration) % this.cycle_duration;
        this._cycleStartTime = performance.now() - (cycleElapsed * 1000);

        // When coupled to the unified Harmonic master clock (20 Hz syncToPhase), never install a
        // multi-second CSS transition or independent timer; immediately render the exact phase opacity.
        if (this._externallyDriven || (options && options.externalPhaseDriven)) {
            const cycleProgress = cycleElapsed / this.cycle_duration;
            const breathWave = this._computeBreathWave(cycleProgress, this.inhale_ratio);
            this.syncToPhase(cycleProgress, this.inhale_ratio, breathWave);
            return;
        }

        const inhaleDurSec = this.cycle_duration * this.inhale_ratio;
        const el = this._getOverlayEl();

        if (cycleElapsed < inhaleDurSec) {
            this.phase = 'inhale';
            const remainingMs = Math.max(100, Math.round((inhaleDurSec - cycleElapsed) * 1000));
            if (el) {
                const effMin = Number((this.min_intensity * this._fadeInFactor).toFixed(3));
                this._writeStyleTransition(el, `opacity ${remainingMs}ms cubic-bezier(0.4, 0.0, 0.2, 1)`);
                this._writeStyleOpacity(el, effMin);
            }
            this._timeoutId = setTimeout(() => this._runExhale(), remainingMs);
        } else {
            this.phase = 'exhale';
            const remainingMs = Math.max(100, Math.round((this.cycle_duration - cycleElapsed) * 1000));
            if (el) {
                const effMax = Number((this.max_intensity * this._fadeInFactor).toFixed(3));
                this._writeStyleTransition(el, `opacity ${remainingMs}ms cubic-bezier(0.4, 0.0, 0.2, 1)`);
                this._writeStyleOpacity(el, effMax);
            }
            this._timeoutId = setTimeout(() => this._runInhale(), remainingMs);
        }
    }

    /**
     * Sprint 4: Unified Master Clock Lock — directly drives vignette opacity from harmonicGridSync's
     * continuous 20 Hz phase tick so the visual vignette never drifts from audio or tactile clocks.
     * breathWave: -1.0 at exhale trough (max_intensity) .. +1.0 at inhale peak (min_intensity).
     */
    syncToPhase(cycleProgress, inhaleRatio = this.inhale_ratio, breathWave = 0) {
        if (!this.running) return;
        this._externallyDriven = true;
        if (this._timeoutId) {
            clearTimeout(this._timeoutId);
            this._timeoutId = null;
        }
        const normProgress = ((Number(cycleProgress) % 1.0) + 1.0) % 1.0;
        this.inhale_ratio = Math.max(0.2, Math.min(0.65, Number(inhaleRatio) || this.inhale_ratio || 0.4));
        this.phase = (normProgress < this.inhale_ratio) ? 'inhale' : 'exhale';
        const wave = Math.max(-1.0, Math.min(1.0, Number(breathWave) || 0));
        this._lastCycleProgress = normProgress;
        this._lastBreathWave = wave;
        // Map breathWave +1 (inhale apex) -> min_intensity, -1 (exhale trough) -> max_intensity
        const exhale01 = 0.5 * (1.0 - wave);
        const rawOpacity = this.min_intensity + (this.max_intensity - this.min_intensity) * exhale01;
        const effOpacity = Number(Math.max(0, Math.min(1, rawOpacity * this._fadeInFactor)).toFixed(3));
        this._lastRenderedOpacity = effOpacity;

        if (typeof document !== 'undefined') {
            const el = this._getOverlayEl();
            if (el) {
                this._writeStyleTransition(el, 'opacity 50ms linear');
                this._writeStyleOpacity(el, effOpacity);
            }
        }
    }

    unsync(independentDuration = 10) {
        this._externallyDriven = false;
        this._lastTransition = '';
        this._lastWrittenOpacity = null;
        this.cycle_duration = Math.max(4, Math.min(30, Number(independentDuration) || 10));
        if (this.running) {
            this.syncTo(this.cycle_duration, this.getElapsedInCycle(), { skipInternalEase: true });
        }
    }

    setAudioEnvelopeLevel(level01 = 0) {
        this._audioEnvelopeLevel = Math.max(0, Math.min(1, Number(level01) || 0));
        if (this.running && this.audio_reactive) {
            this._applyVisuals();
        }
    }

    updateSettings(
        cycle_duration,
        max_intensity,
        min_intensity_or_ratio,
        color_rgb,
        ratio_preset = undefined,
        shape_mode = undefined,
        aperture_pct = undefined,
        ellipse_aspect = undefined,
        oled_feather = undefined,
        oled_feather_pct = undefined
    ) {
        if (cycle_duration && typeof cycle_duration === 'object') {
            const opts = cycle_duration;
            if (opts.audio_reactive !== undefined) this.audio_reactive = Boolean(opts.audio_reactive);
            if (opts.audio_reactive_depth !== undefined && !isNaN(Number(opts.audio_reactive_depth))) {
                this.audio_reactive_depth = Math.max(0.05, Math.min(0.60, Number(opts.audio_reactive_depth)));
            }
            return this.updateSettings(
                opts.cycle_duration ?? opts.duration,
                opts.max_intensity ?? opts.intensity,
                opts.min_intensity !== undefined ? opts.min_intensity : undefined,
                opts.color_rgb ?? opts.color,
                opts.ratio_preset ?? opts.ratio ?? opts.inhale_ratio,
                opts.shape_mode,
                opts.aperture_pct,
                opts.ellipse_aspect,
                opts.oled_feather,
                opts.oled_feather_pct
            );
        }

        if (cycle_duration !== undefined && cycle_duration !== null && !isNaN(Number(cycle_duration))) {
            this.cycle_duration = Math.max(4, Math.min(30, Number(cycle_duration)));
        }
        if (max_intensity !== undefined && max_intensity !== null && !isNaN(Number(max_intensity))) {
            this.max_intensity = Math.max(0.0, Math.min(0.95, Number(max_intensity)));
            this.min_intensity = Math.max(0.0, Number((this.max_intensity * 0.15).toFixed(3)));
        }
        if (min_intensity_or_ratio !== undefined && min_intensity_or_ratio !== null) {
            if (typeof min_intensity_or_ratio === 'string') {
                this.inhale_ratio = this._resolveRatioValue(min_intensity_or_ratio);
            } else if (!isNaN(Number(min_intensity_or_ratio))) {
                const v = Number(min_intensity_or_ratio);
                if (ratio_preset === undefined && v >= 0.25 && v <= 0.65) {
                    this.inhale_ratio = this._resolveRatioValue(v);
                } else {
                    this.min_intensity = Math.max(0.0, Math.min(0.95, v));
                }
            }
        }
        if (color_rgb !== undefined && color_rgb !== null) {
            this.color_rgb = color_rgb;
        }
        if (ratio_preset !== undefined && ratio_preset !== null) {
            this.inhale_ratio = this._resolveRatioValue(ratio_preset);
        }
        if (shape_mode === 'circle' || shape_mode === 'ellipse_vr') {
            this.shape_mode = shape_mode;
        }
        if (aperture_pct !== undefined && aperture_pct !== null && !isNaN(Number(aperture_pct))) {
            this.aperture_pct = Math.max(15, Math.min(65, Number(aperture_pct)));
        }
        if (ellipse_aspect !== undefined && ellipse_aspect !== null && !isNaN(Number(ellipse_aspect))) {
            this.ellipse_aspect = Math.max(1.0, Math.min(2.8, Number(ellipse_aspect)));
        }
        if (oled_feather !== undefined) {
            this.oled_feather = Boolean(oled_feather);
        }
        if (oled_feather_pct !== undefined && oled_feather_pct !== null && !isNaN(Number(oled_feather_pct))) {
            this.oled_feather_pct = Math.max(1, Math.min(18, Number(oled_feather_pct)));
        }

        this._applyVisuals();
        this._applyOledFeatherOverlay();

        if (this.running) {
            if (this._externallyDriven) {
                this.syncToPhase(this._lastCycleProgress, this.inhale_ratio, this._lastBreathWave);
            } else if (typeof document !== 'undefined') {
                const el = this._getOverlayEl();
                if (el) {
                    const targetOp = this.phase === 'exhale' ? this.max_intensity : this.min_intensity;
                    this._writeStyleOpacity(el, Number((targetOp * this._fadeInFactor).toFixed(3)));
                }
            }
        }
    }
}
