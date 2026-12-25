export class harmonicGridSync {
    videoElementsGetter; // Function returning array of active video DOM elements
    onSpotlightShift;    // Callback to trigger next spotlight target
    onMacroPulse;        // Callback for synchronized grid pulse
    onTurnover;          // Callback for synchronized respiratory turnover (exhale trough)
    onPeak;              // Callback for synchronized inhalation apex (inhale peak)
    onPhaseTick;         // Callback for continuous phase coupling (progress, inhaleRatio, breathWave)

    cycle_period_s = 10; // Base period: 10s (0.1 Hz resonant frequency)
    inhale_ratio = 0.40; // 40% inhale, 60% exhale
    speed_depth = 0.22;  // Speed swing (e.g. ±0.22 -> 0.82x to 1.14x)
    macro_interval_cycles = 2; // Trigger pulse every N cycles (e.g. every 20s)
    playback_rate_deadband = 0.015; // Prevents 20Hz audio resampler / decoder thrashing
    tactile_latency_offset_ms = 0;  // Positive ms advances tactile phase to compensate BLE/Wi-Fi transport latency

    sync_speed = true;
    sync_spotlight = true;
    sync_pulse = true;

    running = false;
    _intervalTimer = null;
    _startTime = 0;
    _lastCycleCount = 0;
    _peakFiredForCycle = -1;
    _isPaused = false;
    _pausedAt = 0;
    _savedProgress = null;
    _lastElapsed = 0;
    _cachedGridEl = null;
    _lastBreathScaleStr = '';

    _getBreathVarTarget() {
        if (typeof document === 'undefined') return null;
        if (this._cachedGridEl && this._cachedGridEl.isConnected !== false) {
            return this._cachedGridEl;
        }
        // Scope --harmonic-breath-scale to .shuffler-custom-grid to avoid 20Hz global <html> style recalcs
        const grid = (typeof document.querySelector === 'function')
            ? document.querySelector('.shuffler-custom-grid')
            : null;
        this._cachedGridEl = grid || document.documentElement;
        return this._cachedGridEl;
    }

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.videoElementsGetter = options.getVideos || (() => []);
        this.onSpotlightShift = options.onSpotlightShift || (() => {});
        this.onMacroPulse = options.onMacroPulse || (() => {});
        this.onTurnover = options.onTurnover || (() => {});
        this.onPeak = options.onPeak || (() => {});
        this.onPhaseTick = options.onPhaseTick || (() => {});
        if (options.tactileLatencyOffsetMs !== undefined) {
            this.setTactileLatencyOffsetMs(options.tactileLatencyOffsetMs);
        }
    }

    setTactileLatencyOffsetMs(offsetMs = 0) {
        const val = Number(offsetMs);
        this.tactile_latency_offset_ms = Number.isFinite(val) ? Math.max(-500, Math.min(500, val)) : 0;
        return this.tactile_latency_offset_ms;
    }

    static computeBreathWaveAtProgress(cycleProgress, inhaleRatio = 0.40) {
        const p = ((Number(cycleProgress) % 1.0) + 1.0) % 1.0;
        const r = Math.max(0.15, Math.min(0.85, Number(inhaleRatio) || 0.40));
        if (p < r) {
            return -Math.cos((p / r) * Math.PI);
        }
        return Math.cos(((p - r) / (1.0 - r)) * Math.PI);
    }

    /**
     * Evaluates the master Harmonic clock phase shifted by `offsetMs` (positive = phase lead
     * to compensate wireless/serial hardware transport latency so tactile peaks align with visuals/audio).
     */
    getPhaseAtOffset(offsetMs = 0, nowMs = performance.now()) {
        const periodSec = Math.max(2, Number(this.cycle_period_s) || 10);
        const refNow = (this._isPaused && this._pausedAt > 0) ? this._pausedAt : nowMs;
        const elapsedSec = this._startTime ? ((refNow - this._startTime) / 1000) : 0;
        const shiftedSec = elapsedSec + ((Number(offsetMs) || 0) / 1000);
        const totalCycles = shiftedSec / periodSec;
        const cycleProgress = ((totalCycles % 1.0) + 1.0) % 1.0;
        const breathWave = harmonicGridSync.computeBreathWaveAtProgress(cycleProgress, this.inhale_ratio);
        return {
            cycleProgress,
            inhaleRatio: this.inhale_ratio,
            breathWave,
            phase: cycleProgress < this.inhale_ratio ? 'inhale' : 'exhale',
            periodSec
        };
    }

    getTactilePhase(nowMs = performance.now()) {
        return this.getPhaseAtOffset(this.tactile_latency_offset_ms, nowMs);
    }

    start(explicitReset = false) {
        if (this.running) return;
        this.running = true;
        this._isPaused = false;
        this._pausedAt = 0;

        // Ensure phase is never reset when started unless explicitly requested by the user
        if (explicitReset || !this._startTime) {
            this._startTime = performance.now();
            this._lastCycleCount = 0;
            this._peakFiredForCycle = -1;
            this._savedProgress = 0;
        } else if (this._savedProgress !== undefined && this._savedProgress !== null) {
            this._startTime = performance.now() - (this._savedProgress * this.cycle_period_s * 1000);
            this._lastCycleCount = 0;
            this._peakFiredForCycle = this._savedProgress >= this.inhale_ratio ? 0 : -1;
        } else {
            const now = performance.now();
            this._startTime = now - ((this._lastElapsed || 0) % (this.cycle_period_s * 1000));
        }

        // Run kinematic updates at 20fps (50ms ticks) with playbackRate deadband protection
        if (this._intervalTimer) clearInterval(this._intervalTimer);
        this._intervalTimer = setInterval(() => this._tick(), 50);
    }

    _tick() {
        if (!this.running || this._isPaused) return;

        const now = performance.now();
        const elapsedSec = (now - this._startTime) / 1000;
        const totalCycles = elapsedSec / this.cycle_period_s;
        const cycleProgress = totalCycles % 1.0; // 0.0 to 1.0 within current breath
        const currentCycleInt = Math.floor(totalCycles);

        // Guard against clock jumps or timeline reset: sync lastCycleCount if behind
        if (currentCycleInt < this._lastCycleCount) {
            this._lastCycleCount = currentCycleInt;
            this._peakFiredForCycle = -1;
        }

        // Compute C1-continuous normalized breath wave (-1.0 at exhale trough to +1.0 at inhale peak)
        // Using -Math.cos(phase * Math.PI) on inhale and +Math.cos(phase * Math.PI) on exhale guarantees
        // zero discontinuity at cycleProgress = 0.0 (where onTurnover / Subliminal Flash fires) and at inhale_ratio.
        let breathWave = 0;
        if (cycleProgress < this.inhale_ratio) {
            const phase = cycleProgress / this.inhale_ratio;
            breathWave = -Math.cos(phase * Math.PI);
        } else {
            const phase = (cycleProgress - this.inhale_ratio) / (1.0 - this.inhale_ratio);
            breathWave = Math.cos(phase * Math.PI);
        }

        // Update phase-coupled engines (Chromatic Pulse, Isochronic) BEFORE firing turnover callbacks
        // so that any turnover overlay (e.g. Subliminal Flash) renders with the exact continuous trough tint.
        try {
            this.onPhaseTick(cycleProgress, this.inhale_ratio, breathWave);
        } catch (e) {}

        // 1a. Check for macro-cycle triggers (breath turnover / pulse at bottom of exhale)
        if (currentCycleInt > this._lastCycleCount) {
            this._lastCycleCount = currentCycleInt;

            // Trigger breath turnover at bottom of exhalation
            try {
                this.onTurnover();
            } catch (e) {
                console.warn('harmonicGridSync onTurnover error:', e);
            }

            // Trigger synchronized macro-pulse every N cycles
            if (this.sync_pulse && (currentCycleInt % this.macro_interval_cycles === 0)) {
                try {
                    this.onMacroPulse();
                } catch (e) {}
            }

            // Trigger breath-locked spotlight hand-off at bottom of exhalation
            if (this.sync_spotlight) {
                try {
                    this.onSpotlightShift();
                } catch (e) {}
            }
        }

        // 1b. Check for Inhalation Peak trigger (occurs once per cycle when crossing inhale_ratio)
        if (cycleProgress >= this.inhale_ratio && this._peakFiredForCycle !== currentCycleInt) {
            this._peakFiredForCycle = currentCycleInt;
            try {
                this.onPeak();
            } catch (e) {
                console.warn('harmonicGridSync onPeak error:', e);
            }
        }

        // 2. Synchronized Continuous Respiratory Grid Expansion & Contraction
        if (this.sync_pulse && typeof document !== 'undefined') {
            let expansionFactor = 1.0;
            const maxExpansion = 0.035; // 3.5% gentle, visible chest expansion

            if (cycleProgress < this.inhale_ratio) {
                const phase = cycleProgress / this.inhale_ratio;
                expansionFactor = 1.0 + (maxExpansion * 0.5 * (1 - Math.cos(phase * Math.PI)));
            } else {
                const phase = (cycleProgress - this.inhale_ratio) / (1.0 - this.inhale_ratio);
                expansionFactor = 1.0 + (maxExpansion * 0.5 * (1 + Math.cos(phase * Math.PI)));
            }

            const scaleStr = expansionFactor.toFixed(4);
            if (scaleStr !== this._lastBreathScaleStr) {
                this._lastBreathScaleStr = scaleStr;
                const target = this._getBreathVarTarget();
                if (target) {
                    target.style.setProperty('--harmonic-breath-scale', scaleStr);
                }
            }
        }

        // 3. Compute respiratory motion curve for video playback rates
        // Modulates speed multiplicatively with _baseSpeed, _fractionationSpeedFactor, and _progressiveSpeedFactor
        if (this.sync_speed) {
            const speedFactor = 1.0 + (this.speed_depth * breathWave);

            const videos = this.videoElementsGetter();
            for (let i = 0; i < videos.length; i++) {
                const vid = videos[i];
                if (vid && !vid.paused) {
                    vid._harmonicSpeedFactor = speedFactor;
                    const baseRate = vid._baseSpeed !== undefined ? vid._baseSpeed : 1.0;
                    const fracFactor = vid._fractionationSpeedFactor !== undefined ? vid._fractionationSpeedFactor : 1.0;
                    const progFactor = vid._progressiveSpeedFactor !== undefined ? vid._progressiveSpeedFactor : 1.0;
                    const combinedRate = Math.max(0.1, Math.min(4.0, baseRate * speedFactor * fracFactor * progFactor));
                    if (Math.abs((vid.playbackRate || 1.0) - combinedRate) >= this.playback_rate_deadband) {
                        vid.playbackRate = Number(combinedRate.toFixed(3));
                    }
                }
            }
        }
    }

    pause() {
        if (!this._isPaused) {
            this._isPaused = true;
            this._pausedAt = performance.now();
        }
    }

    resume() {
        if (!this.running) return;
        if (this._isPaused && this._pausedAt > 0) {
            const pausedDuration = Math.max(0, performance.now() - this._pausedAt);
            this._startTime += pausedDuration;
        }
        this._isPaused = false;
        this._pausedAt = 0;
    }

    _resetBreathScale(clearCache = false) {
        if (typeof document !== 'undefined') {
            const target = this._getBreathVarTarget();
            if (target) {
                target.style.setProperty('--harmonic-breath-scale', '1.0');
            }
            if (document.documentElement && target !== document.documentElement) {
                document.documentElement.style.setProperty('--harmonic-breath-scale', '1.0');
            }
        }
        this._lastBreathScaleStr = clearCache ? '' : '1.0';
        if (clearCache) {
            this._cachedGridEl = null;
        }
    }

    _restoreVideoPlaybackRates() {
        const videos = this.videoElementsGetter();
        for (let i = 0; i < videos.length; i++) {
            const vid = videos[i];
            if (vid) {
                vid._harmonicSpeedFactor = 1.0;
                const base = vid._baseSpeed !== undefined ? vid._baseSpeed : 1.0;
                const frac = vid._fractionationSpeedFactor !== undefined ? vid._fractionationSpeedFactor : 1.0;
                const prog = vid._progressiveSpeedFactor !== undefined ? vid._progressiveSpeedFactor : 1.0;
                vid.playbackRate = Math.max(0.1, Math.min(4.0, Number((base * frac * prog).toFixed(3))));
            }
        }
    }

    stop(resetPhase = false) {
        if (this._startTime) {
            const now = (this._isPaused && this._pausedAt > 0) ? this._pausedAt : performance.now();
            const elapsed = (now - this._startTime) / 1000;
            this._savedProgress = ((elapsed / this.cycle_period_s) % 1.0 + 1.0) % 1.0;
            this._lastElapsed = now - this._startTime;
        }
        if (resetPhase) {
            this._startTime = 0;
            this._savedProgress = 0;
            this._lastElapsed = 0;
            this._lastCycleCount = 0;
            this._peakFiredForCycle = -1;
        }
        this.running = false;
        this._isPaused = false;
        this._pausedAt = 0;
        clearInterval(this._intervalTimer);
        this._intervalTimer = null;

        this._resetBreathScale(true);

        // Restore all videos to their base * fractionation * progressive rate without harmonic modulation
        this._restoreVideoPlaybackRates();
    }

    isRunning() {
        return this.running;
    }

    getElapsedInCycle() {
        if (!this.running || !this._startTime) return 0;
        const now = this._isPaused && this._pausedAt > 0 ? this._pausedAt : performance.now();
        const elapsedSec = (now - this._startTime) / 1000;
        return elapsedSec % this.cycle_period_s;
    }

    getCurrentPhaseInfo() {
        if (!this.running || this._isPaused) {
            return { running: false, phase: 'idle', progress: 0, scale: 1.0, cycleCount: 0 };
        }
        const now = performance.now();
        const elapsedSec = (now - this._startTime) / 1000;
        const totalCycles = elapsedSec / this.cycle_period_s;
        const cycleProgress = totalCycles % 1.0;
        const isExpanding = cycleProgress < this.inhale_ratio;

        let expansionFactor = 1.0;
        const maxExpansion = 0.035;
        if (isExpanding) {
            const phase = cycleProgress / this.inhale_ratio;
            expansionFactor = 1.0 + (maxExpansion * 0.5 * (1 - Math.cos(phase * Math.PI)));
        } else {
            const phase = (cycleProgress - this.inhale_ratio) / (1.0 - this.inhale_ratio);
            expansionFactor = 1.0 + (maxExpansion * 0.5 * (1 + Math.cos(phase * Math.PI)));
        }

        return {
            running: true,
            phase: isExpanding ? 'inhale' : 'exhale',
            progress: cycleProgress,
            scale: Number(expansionFactor.toFixed(4)),
            cycleCount: Math.floor(totalCycles),
            period: this.cycle_period_s,
            inhaleRatio: this.inhale_ratio
        };
    }

    resetPhase() {
        this.alignPhase('reset');
    }

    alignPhase(phase = 'inhale') {
        if (!this.running) {
            if (phase === 'inhale' || phase === 'reset') {
                this._savedProgress = 0;
            } else {
                this._savedProgress = this.inhale_ratio;
            }
            return;
        }
        if (phase === 'inhale' || phase === 'reset') {
            this._startTime = performance.now();
            this._savedProgress = 0;
        } else {
            this._startTime = performance.now() - (this.inhale_ratio * this.cycle_period_s * 1000);
            this._savedProgress = this.inhale_ratio;
        }
        const elapsedSec = (performance.now() - this._startTime) / 1000;
        this._lastCycleCount = Math.floor(elapsedSec / this.cycle_period_s);
        this._peakFiredForCycle = -1;
    }

    forceTurnover() {
        if (!this.running) return;
        this.alignPhase('inhale');
        try {
            this.onPhaseTick(0, this.inhale_ratio, -1.0);
        } catch (e) {}
        try {
            this.onTurnover();
        } catch (e) {}
        if (this.sync_spotlight) {
            try {
                this.onSpotlightShift();
            } catch (e) {}
        }
    }

    updateSettings(periodSec, speedDepth, syncSpeed, syncSpotlight, syncPulse, inhaleRatio = 0.40) {
        const newPeriod = Math.max(5, Math.min(20, Number(periodSec)));
        if (this.running && Math.abs(this.cycle_period_s - newPeriod) > 0.001) {
            const now = this._isPaused && this._pausedAt > 0 ? this._pausedAt : performance.now();
            const elapsed = (now - this._startTime) / 1000;
            const totalCycles = elapsed / this.cycle_period_s;
            this.cycle_period_s = newPeriod;
            this._startTime = now - (totalCycles * this.cycle_period_s * 1000);
        } else {
            this.cycle_period_s = newPeriod;
        }

        const prevSyncSpeed = this.sync_speed;
        const prevSyncPulse = this.sync_pulse;
        this.speed_depth = Math.max(0.05, Math.min(0.45, Number(speedDepth)));
        this.sync_speed = Boolean(syncSpeed);
        this.sync_spotlight = Boolean(syncSpotlight);
        this.sync_pulse = Boolean(syncPulse);
        this.inhale_ratio = Math.max(0.25, Math.min(0.65, Number(inhaleRatio) || 0.40));

        if (prevSyncSpeed && !this.sync_speed) {
            this._restoreVideoPlaybackRates();
        }
        if (prevSyncPulse && !this.sync_pulse) {
            this._resetBreathScale(false);
        }
    }
}