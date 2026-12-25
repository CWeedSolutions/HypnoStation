/**
 * bilateralOcularEffect.js
 * Bilateral Ocular Pacer & Saccadic Sweep Engine (EMDR / Pendulum Tracking)
 *
 * Renders a soft peripheral luminous focus guide that sweeps smoothly across
 * the stage horizontally (or in a Lissajous Figure-8 path) at a configurable
 * frequency (0.15Hz - 2.0Hz) and configurable sweep span (20% - 92%, with a
 * VR Ultra-Wide Comfort Corridor clamp to prevent ocular strain on 21:9 / 32:9
 * or VR mixed-reality displays), while optionally coupling its phase to the
 * Isochronic / Binaural Stereo Panner and Foveal Spotlight.
 */
export class bilateralOcularEffect {
    overlay_id = 'bilateral_ocular_overlay';
    rate_hz = 0.6;           // Full L->R->L cycle rate in Hz (0.15 - 2.0)
    intensity = 0.65;        // Visual opacity of the bilateral guide (0.1 - 1.0)
    size_px = 140;           // Radius of the soft glowing aura in px (50 - 360)
    color_rgb = '96, 165, 250'; // Default electric cobalt glow
    audio_couple = true;     // Couple L/R pan to Isochronic Pulse Generator
    sweep_span = 0.88;       // Horizontal sweep fraction of viewport width (0.20 = tight ±10% center, 0.44 = VR comfort ±22%, 0.88 = full ±44%)
    path_mode = 'horizontal'; // 'horizontal' | 'figure8' (Lissajous infinity loop)
    onPanUpdate = null;      // Callback(panValue: -1.0 to +1.0, x2d, y2d) — fired only when audio_couple is on
    onPan2dUpdate = null;    // Callback(x: -1..1 (+right), y: -1..1 (+up/anterior)) — fired every tick regardless of audio_couple

    running = false;
    _startTime = 0;
    _lastTickMs = 0;
    _phaseRad = 0;
    _rafId = null;
    _intervalId = null;
    _fadeInFactor = 1.0;
    _fadeInTimer = null;
    _currentXPercent = 50;
    _currentYPercent = 50;
    _currentPan = 0;
    _cachedEl = null;
    _lastStaticStyleKey = '';
    _lastOpacityStr = '';

    _getOverlayEl() {
        if (typeof document === 'undefined') return null;
        if (this._cachedEl && this._cachedEl.isConnected !== false) {
            return this._cachedEl;
        }
        this._cachedEl = document.getElementById(this.overlay_id) || document.getElementById('bilateral_ocular_overlay');
        return this._cachedEl;
    }

    constructor(overlayIdOrOptions = 'bilateral_ocular_overlay', maybeOptions = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        let options = maybeOptions || {};
        if (typeof overlayIdOrOptions === 'string') {
            this.overlay_id = overlayIdOrOptions;
        } else if (overlayIdOrOptions && typeof overlayIdOrOptions === 'object') {
            options = overlayIdOrOptions;
        }
        this.onPanUpdate = options.onPanUpdate || (() => {});
        this.onPan2dUpdate = options.onPan2dUpdate || null;
        if (options.rate_hz !== undefined) this.rate_hz = Number(options.rate_hz) || 0.6;
        if (options.intensity !== undefined) this.intensity = Number(options.intensity) || 0.65;
        if (options.size_px !== undefined) this.size_px = Number(options.size_px) || 140;
        if (options.color_rgb !== undefined) this.color_rgb = options.color_rgb;
        if (options.audio_couple !== undefined) this.audio_couple = Boolean(options.audio_couple);
        if (options.sweep_span !== undefined) {
            this.sweep_span = Math.max(0.20, Math.min(0.92, Number(options.sweep_span) || 0.88));
        }
        if (options.path_mode === 'figure8' || options.path_mode === 'horizontal') {
            this.path_mode = options.path_mode;
        }
    }

    start(options = {}) {
        if (this.running) {
            this._tick();
            return;
        }
        this.running = true;
        const startNow = performance.now();
        this._startTime = startNow;
        this._lastTickMs = startNow;
        this._phaseRad = 0;

        if (this._fadeInTimer) {
            clearInterval(this._fadeInTimer);
            this._fadeInTimer = null;
        }

        if (!options.skipInternalEase) {
            this._fadeInFactor = 0.0;
            const easeDurationMs = Math.max(400, Number(options.easeInDurationMs) || 2200);
            const easeStart = performance.now();
            this._fadeInTimer = setInterval(() => {
                if (!this.running) {
                    clearInterval(this._fadeInTimer);
                    this._fadeInTimer = null;
                    return;
                }
                const t = Math.min(1, (performance.now() - easeStart) / easeDurationMs);
                this._fadeInFactor = 0.5 - 0.5 * Math.cos(t * Math.PI);
                if (t >= 1) {
                    this._fadeInFactor = 1.0;
                    clearInterval(this._fadeInTimer);
                    this._fadeInTimer = null;
                }
            }, 40);
        } else {
            this._fadeInFactor = 1.0;
        }

        if (typeof document !== 'undefined') {
            const el = this._getOverlayEl();
            if (el) {
                el.style.opacity = '1';
            }
        }

        this._lastStaticStyleKey = '';
        this._lastOpacityStr = '';
        this._tick();
        if (typeof requestAnimationFrame === 'function') {
            const rafLoop = () => {
                if (!this.running) return;
                this._tick();
                this._rafId = requestAnimationFrame(rafLoop);
            };
            this._rafId = requestAnimationFrame(rafLoop);
        } else {
            this._intervalId = setInterval(() => this._tick(), 33); // ~30fps fallback when rAF unavailable
        }
    }

    _tick() {
        if (!this.running) return;
        const now = performance.now();
        const dt = this._lastTickMs > 0 ? Math.min(0.25, Math.max(0, (now - this._lastTickMs) / 1000)) : 0;
        this._lastTickMs = now;
        // Incremental phase integration prevents abrupt visual/pan jumps when rate_hz changes mid-run
        this._phaseRad = (this._phaseRad + dt * this.rate_hz * 2 * Math.PI) % (2 * Math.PI);
        // Sinusoidal oscillation: -1.0 (Full Left) to +1.0 (Full Right)
        const rawPan = Math.sin(this._phaseRad);
        const clampedSpan = Math.max(0.20, Math.min(0.92, Number(this.sweep_span) || 0.88));
        const halfSpanPct = clampedSpan * 50; // e.g., 0.88 -> ±44% (6%..94%), 0.44 -> ±22% (28%..72%)
        const xPercent = 50 + (rawPan * halfSpanPct);

        let yPercent = 50;
        let rawY = 0;
        if (this.path_mode === 'figure8') {
            // Lissajous 1:2 frequency figure-8 vertical component, scaled gently to avoid neck tilt in VR
            const yHalfSpanPct = Math.min(24, halfSpanPct * 0.42);
            rawY = Math.sin(this._phaseRad * 2);
            yPercent = 50 + (rawY * yHalfSpanPct);
        }

        // Normalized effective pan scaled to the sweep span so stereo panning and spotlight alignment match screen width
        const effectivePan = Math.max(-1.0, Math.min(1.0, rawPan * (clampedSpan / 0.88)));

        this._currentXPercent = Number(xPercent.toFixed(2));
        this._currentYPercent = Number(yPercent.toFixed(2));
        this._currentPan = Number(effectivePan.toFixed(3));

        if (typeof document !== 'undefined') {
            const el = this._getOverlayEl();
            if (el) {
                const xStr = xPercent.toFixed(2);
                const yStr = yPercent.toFixed(2);
                // Drive GPU-composited translate3d (--bilateral-x-vw / --bilateral-y-vh) plus legacy % vars
                el.style.setProperty('--bilateral-x-vw', `${xStr}vw`);
                el.style.setProperty('--bilateral-y-vh', `${yStr}vh`);
                el.style.setProperty('--bilateral-x', `${xStr}%`);
                el.style.setProperty('--bilateral-y', `${yStr}%`);
                const staticKey = `${this.size_px}|${this.color_rgb}`;
                if (staticKey !== this._lastStaticStyleKey) {
                    this._lastStaticStyleKey = staticKey;
                    el.style.setProperty('--bilateral-size', `${this.size_px}px`);
                    el.style.setProperty('--bilateral-color', this.color_rgb);
                }
                const effIntensityStr = `${Number((this.intensity * this._fadeInFactor).toFixed(3))}`;
                if (effIntensityStr !== this._lastOpacityStr) {
                    this._lastOpacityStr = effIntensityStr;
                    el.style.setProperty('--bilateral-opacity', effIntensityStr);
                    el.style.setProperty('--bilateral-intensity', effIntensityStr);
                }
            }
        }

        // Normalized 2-D position (-1..1): +x = right, +y = screen-up (yPercent grows downward)
        const pan2dX = Number(effectivePan.toFixed(3));
        const pan2dY = Number((-rawY).toFixed(3));

        if (this.audio_couple && typeof this.onPanUpdate === 'function') {
            try {
                this.onPanUpdate(effectivePan * 0.85, pan2dX, pan2dY);
            } catch (e) {}
        }
        if (typeof this.onPan2dUpdate === 'function') {
            try {
                this.onPan2dUpdate(pan2dX, pan2dY);
            } catch (e) {}
        }
    }

    getCurrentPosition() {
        return {
            xPercent: this._currentXPercent,
            yPercent: this._currentYPercent,
            pan: this._currentPan,
            sweepSpanPct: Math.round(this.sweep_span * 100),
            minEdgePct: Math.round(50 - (this.sweep_span * 50)),
            maxEdgePct: Math.round(50 + (this.sweep_span * 50))
        };
    }

    stop() {
        this.running = false;
        if (this._fadeInTimer) {
            clearInterval(this._fadeInTimer);
            this._fadeInTimer = null;
        }
        this._fadeInFactor = 1.0;
        if (this._intervalId) {
            clearInterval(this._intervalId);
            this._intervalId = null;
        }
        if (this._rafId) {
            cancelAnimationFrame(this._rafId);
            this._rafId = null;
        }
        if (typeof document !== 'undefined') {
            const el = this._getOverlayEl();
            if (el) {
                el.style.opacity = '0';
            }
        }
        this._cachedEl = null;
        this._lastStaticStyleKey = '';
        this._lastOpacityStr = '';
        this._currentXPercent = 50;
        this._currentYPercent = 50;
        this._currentPan = 0;
        this._phaseRad = 0;
        this._lastTickMs = 0;
        if (typeof this.onPanUpdate === 'function') {
            try {
                this.onPanUpdate(0);
            } catch (e) {}
        }
        if (typeof this.onPan2dUpdate === 'function') {
            try {
                this.onPan2dUpdate(0, 0);
            } catch (e) {}
        }
    }

    isRunning() {
        return this.running;
    }

    updateSettings(rateHz, intensity, sizePx, colorRgb, audioCouple, sweepSpan = undefined, pathMode = undefined) {
        if (rateHz && typeof rateHz === 'object') {
            const opts = rateHz;
            return this.updateSettings(
                opts.rateHz ?? opts.rate_hz,
                opts.intensity,
                opts.sizePx ?? opts.size_px,
                opts.colorRgb ?? opts.color_rgb,
                opts.audioCouple ?? opts.audio_couple,
                opts.sweepSpan ?? opts.sweep_span,
                opts.pathMode ?? opts.path_mode
            );
        }
        if (rateHz !== undefined && rateHz !== null && !isNaN(Number(rateHz))) {
            this.rate_hz = Math.max(0.15, Math.min(2.0, Number(rateHz)));
        }
        if (intensity !== undefined && intensity !== null && !isNaN(Number(intensity))) {
            this.intensity = Math.max(0.0, Math.min(1.0, Number(intensity)));
        }
        if (sizePx !== undefined && sizePx !== null && !isNaN(Number(sizePx))) {
            this.size_px = Math.max(50, Math.min(360, Number(sizePx)));
        }
        if (colorRgb !== undefined && colorRgb !== null) {
            this.color_rgb = colorRgb;
        }
        if (audioCouple !== undefined) {
            this.audio_couple = Boolean(audioCouple);
            if (!this.audio_couple && typeof this.onPanUpdate === 'function') {
                try {
                    this.onPanUpdate(0);
                } catch (e) {}
            }
        }
        if (sweepSpan !== undefined && sweepSpan !== null && !isNaN(Number(sweepSpan))) {
            this.sweep_span = Math.max(0.20, Math.min(0.92, Number(sweepSpan)));
        }
        if (pathMode === 'horizontal' || pathMode === 'figure8') {
            this.path_mode = pathMode;
        }
        if (this.running) {
            this._tick();
        }
    }
}
