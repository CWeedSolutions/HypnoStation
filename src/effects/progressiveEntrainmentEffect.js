/**
 * progressiveEntrainmentEffect.js
 * Global Progressive Entrainment Ramp ("Descent Curve" & Preset Transition Ramp).
 *
 * Supports two cohesive operating modes:
 * 1. Standalone Descent Curve: Smoothly interpolates Harmonic Breath Period,
 *    Isochronic Pulse Frequency, Vignette Max Intensity, and Master Video Speed Factor
 *    from start sliders to target sliders over `duration_min` (1 - 30 minutes).
 * 2. Preset & Playlist Stage Ramp (`rampBetweenStates`): When a Global Effect Preset
 *    or Effects Orchestrator Playlist Stage is loaded while Progressive Entrainment is
 *    active, captures the current live settings as the start baseline and smoothly
 *    interpolates all continuous parameters toward the target preset's values (easing
 *    any newly activated visual or auditory effects in from 0% to their target values).
 *
 * Also tracks `_isoStepDownOffset` so Fractionation frequency step-downs (-0.5Hz toward 4.0Hz)
 * shift the ramp downward permanently rather than being overwritten on the next tick.
 *
 * Completion: when a ramp reaches 100% the timer stops (the engine stays "running" and holds the
 * final values) so it no longer overwrites the user's edits every tick. A preset ramp emits a single
 * update with `morphComplete: true` so the host can finalise the transition.
 *
 * A preset ramp never alters the descent settings (start_ / target_ fields); it uses its own
 * `_ramp*` endpoints so a later descent restart still uses the user's sliders.
 */

export class progressiveEntrainmentEffect {
    duration_min = 10;          // Total ramp duration in minutes (1 - 30)
    start_harmonic_s = 8;       // Initial breath cycle period (s)
    target_harmonic_s = 13;     // Deep breath cycle period (s)
    start_isochronic_hz = 10.5; // Initial Alpha pulse frequency (Hz)
    target_isochronic_hz = 5.0; // Target Theta pulse frequency (Hz)
    start_vignette = 0.30;      // Initial vignette max intensity (0.0 - 0.95)
    target_vignette = 0.85;     // Target vignette max intensity (0.0 - 0.95)
    start_speed = 1.00;         // Initial master speed factor
    target_speed = 0.82;        // Target slow-mo master speed factor

    // Extended state-to-state preset ramping fields
    _customDurationMs = null;   // Optional override duration in ms when ramping into a stage/preset
    _fromPresetState = null;
    _toPresetState = null;
    _isoStepDownOffset = 0;     // Cumulative negative Hz offset from Fractionation drops
    _isoMinFloorHz = 4.0;
    _rampIsoFromHz = null;      // Preset ramp isochronic endpoints (do not touch descent sliders)
    _rampIsoToHz = null;
    _rampStartSpeed = 1.0;      // Preset ramp speed-factor endpoints
    _rampTargetSpeed = 1.0;
    _lastSpeedFactor = 1.0;     // Last speed factor emitted (ramps start here so video speed never jumps)
    _morphCompleteNotified = false;

    running = false;
    progress = 0;               // 0.0 to 1.0
    _startTime = 0;
    _timer = null;
    onUpdate = null;            // Callback(stateSnapshot)

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.onUpdate = options.onUpdate || (() => {});
        if (options.duration_min !== undefined) this.duration_min = Number(options.duration_min) || 10;
    }

    start(resetProgress = true) {
        if (this.running && !resetProgress) return;
        this.running = true;
        this._customDurationMs = null;
        this._fromPresetState = null;
        this._toPresetState = null;
        this._morphCompleteNotified = false;
        const durationMs = this._getEffectiveDurationMs();
        if (resetProgress || !this._startTime) {
            this.progress = 0;
            this._isoStepDownOffset = 0;
            this._startTime = performance.now();
        } else {
            this._startTime = performance.now() - (this.progress * durationMs);
        }

        this._clearTimer();
        this._tick();
        this._ensureTimer();
    }

    /**
     * Ramps from one effect state to another. `options.startSpeed` / `options.targetSpeed` set the
     * master speed-factor endpoints (default: from the current factor to the descent target speed).
     */
    rampBetweenStates(fromState, toState, durationSec = null, options = {}) {
        if (!toState) return;
        this._fromPresetState = fromState ? JSON.parse(JSON.stringify(fromState)) : null;
        this._toPresetState = JSON.parse(JSON.stringify(toState));
        this._morphCompleteNotified = false;

        const toIso = Number(toState?.isochronic?.pulse_hz);
        const fromIso = Number(fromState?.isochronic?.pulse_hz);
        const fromIsoActive = Boolean(fromState?.isochronic?.active);
        this._rampIsoToHz = Number.isFinite(toIso) ? toIso : this.target_isochronic_hz;
        this._rampIsoFromHz = (fromIsoActive && Number.isFinite(fromIso)) ? fromIso : this._rampIsoToHz;
        // The live "from" value already contains earlier step-downs; only count new ones during this ramp.
        this._isoStepDownOffset = 0;

        const startSpeed = Number(options?.startSpeed);
        const targetSpeed = Number(options?.targetSpeed);
        this._rampStartSpeed = Number.isFinite(startSpeed) ? startSpeed : this._lastSpeedFactor;
        this._rampTargetSpeed = Number.isFinite(targetSpeed) ? targetSpeed : this.target_speed;

        this._customDurationMs = (durationSec !== null && durationSec !== undefined && Number(durationSec) > 0)
            ? Math.max(500, Number(durationSec) * 1000)
            : Math.max(1, this.duration_min) * 60 * 1000;

        this.running = true;
        this.progress = 0;
        this._startTime = performance.now();

        this._clearTimer();
        this._tick();
        this._ensureTimer();
    }

    isPresetRamp() {
        return Boolean(this._fromPresetState && this._toPresetState);
    }

    _clearTimer() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    _ensureTimer() {
        if (!this.running || this._timer || this.progress >= 1) return;
        this._timer = setInterval(() => this._tick(), this.isPresetRamp() ? 250 : 500);
    }

    applyIsochronicStepDown(stepHz = 0.5, minFloorHz = 4.0) {
        const step = Math.abs(Number(stepHz) || 0.5);
        this._isoStepDownOffset -= step;
        this._isoMinFloorHz = Number(minFloorHz) || 4.0;
        return this._isoStepDownOffset;
    }

    _getEffectiveDurationMs() {
        if (this._customDurationMs && this._customDurationMs > 0) {
            return this._customDurationMs;
        }
        return Math.max(1, this.duration_min) * 60 * 1000;
    }

    _tick() {
        if (!this.running) return;
        const durationMs = this._getEffectiveDurationMs();
        const elapsed = Math.max(0, performance.now() - this._startTime);
        this.progress = Math.max(0, Math.min(1.0, elapsed / durationMs));

        const ease = 0.5 - (0.5 * Math.cos(this.progress * Math.PI));
        const lerp = (a, b, t) => a + ((b - a) * t);
        const isPresetRamp = this.isPresetRamp();

        const rawIsoHz = isPresetRamp
            ? lerp(this._rampIsoFromHz, this._rampIsoToHz, ease)
            : lerp(this.start_isochronic_hz, this.target_isochronic_hz, ease);
        const steppedIsoHz = Math.max(
            Math.min(rawIsoHz, this._isoMinFloorHz),
            rawIsoHz + this._isoStepDownOffset
        );

        let blendedPresetState = null;
        if (isPresetRamp) {
            blendedPresetState = this._interpolateFullState(this._fromPresetState, this._toPresetState, ease, steppedIsoHz);
        }

        const speedFactor = isPresetRamp
            ? lerp(this._rampStartSpeed, this._rampTargetSpeed, ease)
            : lerp(this.start_speed, this.target_speed, ease);
        this._lastSpeedFactor = Number(speedFactor.toFixed(3));

        const state = {
            progress: Number(this.progress.toFixed(4)),
            harmonicPeriod: Number(lerp(this.start_harmonic_s, this.target_harmonic_s, ease).toFixed(2)),
            isochronicHz: Number(steppedIsoHz.toFixed(2)),
            vignetteIntensity: Number(lerp(this.start_vignette, this.target_vignette, ease).toFixed(3)),
            speedFactor: this._lastSpeedFactor,
            blendedPresetState
        };

        // Reached 100%: stop ticking and hold so the user's later edits are not overwritten.
        if (this.progress >= 1) {
            this._clearTimer();
            if (isPresetRamp && !this._morphCompleteNotified) {
                this._morphCompleteNotified = true;
                state.morphComplete = true;
            }
        } else {
            this._ensureTimer();
        }

        try {
            this.onUpdate(state);
        } catch (e) {
            console.warn('progressiveEntrainmentEffect onUpdate error:', e);
        }
    }

    _interpolateFullState(fromS, toS, ease, steppedIsoHz) {
        const lerp = (a, b) => {
            const na = Number(a);
            const nb = Number(b);
            if (isNaN(na) || isNaN(nb)) return b !== undefined ? b : a;
            return na + (nb - na) * ease;
        };
        const out = JSON.parse(JSON.stringify(toS || {}));
        if (toS?.harmonic) {
            const fromPeriod = fromS?.harmonic?.active ? (fromS.harmonic.period ?? 10) : (toS.harmonic.period ?? 10);
            const fromDepth = fromS?.harmonic?.active ? (fromS.harmonic.speed_depth ?? 0.2) : 0;
            out.harmonic.period = Number(lerp(fromPeriod, toS.harmonic.period ?? 10).toFixed(2));
            out.harmonic.speed_depth = Number(lerp(fromDepth, toS.harmonic.speed_depth ?? 0.2).toFixed(2));
        }
        if (toS?.vignette) {
            const wasVigActive = Boolean(fromS?.vignette?.active);
            const fromVigInt = (!wasVigActive && toS.vignette.active) ? 0 : (fromS?.vignette?.intensity ?? 0.5);
            const fromVigDur = wasVigActive ? (fromS?.vignette?.duration ?? 10) : (toS.vignette.duration ?? 10);
            const fromAperture = wasVigActive ? (fromS?.vignette?.aperture_pct ?? 35) : (toS.vignette.aperture_pct ?? 35);
            const fromAspect = wasVigActive ? (fromS?.vignette?.ellipse_aspect ?? 1.85) : (toS.vignette.ellipse_aspect ?? 1.85);
            const fromFeatherPct = fromS?.vignette?.oled_feather ? (fromS.vignette.oled_feather_pct ?? 6) : (toS.vignette.oled_feather_pct ?? 6);
            out.vignette.intensity = Number(lerp(fromVigInt, toS.vignette.intensity ?? 0.5).toFixed(3));
            out.vignette.duration = Number(lerp(fromVigDur, toS.vignette.duration ?? 10).toFixed(2));
            if (toS.vignette.aperture_pct !== undefined) {
                out.vignette.aperture_pct = Math.round(lerp(fromAperture, toS.vignette.aperture_pct));
            }
            if (toS.vignette.ellipse_aspect !== undefined) {
                out.vignette.ellipse_aspect = Number(lerp(fromAspect, toS.vignette.ellipse_aspect).toFixed(2));
            }
            if (toS.vignette.oled_feather_pct !== undefined) {
                out.vignette.oled_feather_pct = Math.round(lerp(fromFeatherPct, toS.vignette.oled_feather_pct));
            }
        }
        if (toS?.spotlight) {
            const wasSpotActive = Boolean(fromS?.spotlight?.active);
            const fromBlur = (!wasSpotActive && toS.spotlight.active) ? 0 : (fromS?.spotlight?.blur ?? 4);
            const fromGray = (!wasSpotActive && toS.spotlight.active) ? 0 : (fromS?.spotlight?.gray ?? 75);
            const fromBright = (!wasSpotActive && toS.spotlight.active) ? 100 : (fromS?.spotlight?.brightness ?? 45);
            const fromInt = (!wasSpotActive && toS.spotlight.active) ? 0 : (fromS?.spotlight?.intensity ?? 0.7);
            out.spotlight.blur = Number(lerp(fromBlur, toS.spotlight.blur ?? 4).toFixed(1));
            out.spotlight.gray = Math.round(lerp(fromGray, toS.spotlight.gray ?? 75));
            out.spotlight.brightness = Math.round(lerp(fromBright, toS.spotlight.brightness ?? 45));
            out.spotlight.intensity = Number(lerp(fromInt, toS.spotlight.intensity ?? 0.7).toFixed(3));
        }
        if (toS?.isochronic) {
            const wasIsoActive = Boolean(fromS?.isochronic?.active);
            const fromCarrier = wasIsoActive ? (fromS?.isochronic?.carrier_hz ?? 180) : (toS.isochronic.carrier_hz ?? 180);
            const fromVol = (!wasIsoActive && toS.isochronic.active) ? 0 : (fromS?.isochronic?.vol ?? 0.3);
            const fromNoiseVol = (!wasIsoActive && toS.isochronic.active) ? 0 : (fromS?.isochronic?.noise_vol ?? 0.25);
            const fromDepth = wasIsoActive ? (fromS?.isochronic?.depth ?? 0.8) : (toS.isochronic.depth ?? 0.8);
            const fromOrbitDepth = wasIsoActive ? (fromS?.isochronic?.orbit_depth ?? 0.85) : (toS.isochronic.orbit_depth ?? 0.85);
            const fromOrbitRate = wasIsoActive ? (fromS?.isochronic?.orbit_rate_hz ?? 0.10) : (toS.isochronic.orbit_rate_hz ?? 0.10);
            out.isochronic.pulse_hz = Number(steppedIsoHz.toFixed(2));
            out.isochronic.carrier_hz = Number(lerp(fromCarrier, toS.isochronic.carrier_hz ?? 180).toFixed(1));
            out.isochronic.vol = Number(lerp(fromVol, toS.isochronic.vol ?? 0.3).toFixed(3));
            out.isochronic.noise_vol = Number(lerp(fromNoiseVol, toS.isochronic.noise_vol ?? 0.25).toFixed(3));
            out.isochronic.depth = Number(lerp(fromDepth, toS.isochronic.depth ?? 0.8).toFixed(2));
            if (toS.isochronic.orbit_depth !== undefined) {
                out.isochronic.orbit_depth = Number(lerp(fromOrbitDepth, toS.isochronic.orbit_depth).toFixed(2));
            }
            if (toS.isochronic.orbit_rate_hz !== undefined) {
                out.isochronic.orbit_rate_hz = Number(lerp(fromOrbitRate, toS.isochronic.orbit_rate_hz).toFixed(2));
            }
        }
        if (toS?.bilateral) {
            const wasBilActive = Boolean(fromS?.bilateral?.active);
            const fromBilInt = (!wasBilActive && toS.bilateral.active) ? 0 : (fromS?.bilateral?.intensity ?? 0.65);
            const fromBilRate = wasBilActive ? (fromS?.bilateral?.rate_hz ?? 0.6) : (toS.bilateral.rate_hz ?? 0.6);
            const fromBilSpan = wasBilActive ? (fromS?.bilateral?.sweep_span ?? 0.88) : (toS.bilateral.sweep_span ?? 0.88);
            out.bilateral.intensity = Number(lerp(fromBilInt, toS.bilateral.intensity ?? 0.65).toFixed(3));
            out.bilateral.rate_hz = Number(lerp(fromBilRate, toS.bilateral.rate_hz ?? 0.6).toFixed(2));
            if (toS.bilateral.sweep_span !== undefined) {
                out.bilateral.sweep_span = Number(lerp(fromBilSpan, toS.bilateral.sweep_span).toFixed(2));
            }
        }
        if (toS?.chromatic) {
            const wasChrActive = Boolean(fromS?.chromatic?.active);
            const fromChrInt = (!wasChrActive && toS.chromatic.active) ? 0 : (fromS?.chromatic?.intensity ?? 0.55);
            out.chromatic.intensity = Number(lerp(fromChrInt, toS.chromatic.intensity ?? 0.55).toFixed(3));
        }
        if (toS?.subliminal) {
            const wasSubActive = Boolean(fromS?.subliminal?.active);
            const fromSubOp = (!wasSubActive && toS.subliminal.active) ? 0 : (fromS?.subliminal?.opacity ?? 0.28);
            out.subliminal.opacity = Number(lerp(fromSubOp, toS.subliminal.opacity ?? 0.28).toFixed(3));
        }
        if (fromS?.volumes && toS?.volumes) {
            out.volumes.video_volume = Number(lerp(fromS.volumes.video_volume ?? 0.8, toS.volumes.video_volume ?? 0.8).toFixed(2));
            out.volumes.soundbite_volume = Number(lerp(fromS.volumes.soundbite_volume ?? 0.3, toS.volumes.soundbite_volume ?? 0.3).toFixed(2));
        }
        return out;
    }

    stop(resetSpeed = true) {
        this.running = false;
        this._customDurationMs = null;
        this._fromPresetState = null;
        this._toPresetState = null;
        this._morphCompleteNotified = false;
        this._clearTimer();
        if (resetSpeed) {
            this._lastSpeedFactor = 1.0;
            try {
                this.onUpdate({
                    progress: this.progress,
                    harmonicPeriod: null,
                    isochronicHz: null,
                    vignetteIntensity: null,
                    speedFactor: 1.0,
                    blendedPresetState: null,
                    stopped: true
                });
            } catch (e) {}
        }
    }

    reset() {
        this.progress = 0;
        this._isoStepDownOffset = 0;
        this._morphCompleteNotified = false;
        this._startTime = performance.now();
        if (this.running) {
            this._tick();
        }
    }

    isRunning() {
        return this.running;
    }

    updateSettings(settings = {}) {
        if (settings.duration_min !== undefined) this.duration_min = Math.max(1, Math.min(60, Number(settings.duration_min) || 10));
        if (settings.start_harmonic_s !== undefined) this.start_harmonic_s = Math.max(5, Math.min(20, Number(settings.start_harmonic_s) || 8));
        if (settings.target_harmonic_s !== undefined) this.target_harmonic_s = Math.max(5, Math.min(20, Number(settings.target_harmonic_s) || 13));
        if (settings.start_isochronic_hz !== undefined) this.start_isochronic_hz = Math.max(0.5, Math.min(40, Number(settings.start_isochronic_hz) || 10.5));
        if (settings.target_isochronic_hz !== undefined) this.target_isochronic_hz = Math.max(0.5, Math.min(40, Number(settings.target_isochronic_hz) || 5.0));
        if (settings.start_vignette !== undefined && settings.start_vignette !== null && !isNaN(Number(settings.start_vignette))) {
            this.start_vignette = Math.max(0.0, Math.min(0.95, Number(settings.start_vignette)));
        }
        if (settings.target_vignette !== undefined && settings.target_vignette !== null && !isNaN(Number(settings.target_vignette))) {
            this.target_vignette = Math.max(0.0, Math.min(0.95, Number(settings.target_vignette)));
        }
        if (settings.start_speed !== undefined) this.start_speed = Math.max(0.4, Math.min(1.5, Number(settings.start_speed) || 1.0));
        if (settings.target_speed !== undefined) this.target_speed = Math.max(0.4, Math.min(1.5, Number(settings.target_speed) || 0.82));
        if (this.running) {
            this._tick();
        }
    }
}
