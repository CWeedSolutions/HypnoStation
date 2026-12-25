export class fractionationEffect {
    onDrop;
    onResume;
    onReset;

    interval_s = 75;          // Interval between drops (10s - 180s)
    drop_duration_s = 1.2;    // Blackout & silence duration (0.5s - 3.0s)
    reentry_duration_s = 4.0; // Slow-mo ramp recovery duration (2.0s - 8.0s)
    reentry_speed = 0.65;     // Playback rate during drop recovery (0.4x - 0.85x)
    randomize = true;         // Jitter interval by ±20% to prevent anticipation

    quantizeToConductor = false; // When true, arm drop on timeout, execute at next turnover
    _pendingDrop = false;

    running = false;
    in_drop = false;
    _mainTimer = null;
    _dropTimer = null;
    _reentryTimer = null;
    _quantizeFallbackTimer = null;

    constructor(handlers = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.onDrop = handlers.onDrop || (() => {});
        this.onResume = handlers.onResume || (() => {});
        this.onReset = handlers.onReset || (() => {});
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._pendingDrop = false;
        this._scheduleNext();
    }

    _scheduleNext() {
        if (!this.running) return;
        clearTimeout(this._mainTimer);
        clearTimeout(this._quantizeFallbackTimer);

        let delay = this.interval_s;
        if (this.randomize) {
            const jitter = (Math.random() * 0.4) - 0.2;
            delay = Math.max(8, Math.round(this.interval_s * (1 + jitter)));
        }

        this._mainTimer = setTimeout(() => {
            if (this.quantizeToConductor) {
                // Arm the drop; will trigger at the very next breath turnover
                this._pendingDrop = true;
                // Safety fallback: longer than max 20s harmonic period so real turnovers always win
                this._quantizeFallbackTimer = setTimeout(() => {
                    if (this._pendingDrop && !this.in_drop && this.running) {
                        this._pendingDrop = false;
                        this._triggerDrop();
                    }
                }, 22000);
            } else {
                this._triggerDrop();
            }
        }, delay * 1000);
    }

    onTurnover() {
        if (!this.running || !this._pendingDrop || this.in_drop) return;
        clearTimeout(this._quantizeFallbackTimer);
        this._pendingDrop = false;
        this._triggerDrop();
    }

    triggerDropNow() {
        this.running = true;
        this._pendingDrop = false;
        clearTimeout(this._mainTimer);
        clearTimeout(this._dropTimer);
        clearTimeout(this._reentryTimer);
        clearTimeout(this._quantizeFallbackTimer);
        this._triggerDrop();
    }

    setQuantized(isQuantized) {
        this.quantizeToConductor = Boolean(isQuantized);
        // If un-quantizing while a drop was already armed, trigger immediately
        if (!this.quantizeToConductor && this._pendingDrop) {
            clearTimeout(this._quantizeFallbackTimer);
            this._pendingDrop = false;
            this._triggerDrop();
        }
    }

    _triggerDrop() {
        if (!this.running) return;
        this.in_drop = true;

        try {
            this.onDrop();
        } catch (e) {
            console.warn('fractionationEffect onDrop error:', e);
        }

        this._dropTimer = setTimeout(() => {
            if (!this.running) return;
            this.in_drop = false;

            try {
                this.onResume(this.reentry_speed, this.reentry_duration_s);
            } catch (e) {
                console.warn('fractionationEffect onResume error:', e);
            }

            this._reentryTimer = setTimeout(() => {
                if (!this.running) return;
                try {
                    this.onReset();
                } catch (e) {
                    console.warn('fractionationEffect onReset error:', e);
                }
                this._scheduleNext();
            }, this.reentry_duration_s * 1000);

        }, this.drop_duration_s * 1000);
    }

    stop() {
        this.running = false;
        this.in_drop = false;
        this._pendingDrop = false;
        clearTimeout(this._mainTimer);
        clearTimeout(this._dropTimer);
        clearTimeout(this._reentryTimer);
        clearTimeout(this._quantizeFallbackTimer);
        try {
            this.onReset();
        } catch (e) {}
    }

    isRunning() {
        return this.running;
    }

    updateSettings(interval, dropDuration, reentryDuration, reentrySpeed, randomize) {
        const wasRunning = this.running;
        if (wasRunning) this.stop();

        this.interval_s = Math.max(10, Math.min(240, Number(interval)));
        this.drop_duration_s = Math.max(0.5, Math.min(4.0, Number(dropDuration)));
        this.reentry_duration_s = Math.max(1.5, Math.min(10.0, Number(reentryDuration)));
        this.reentry_speed = Math.max(0.3, Math.min(0.9, Number(reentrySpeed)));
        this.randomize = Boolean(randomize);

        if (wasRunning) this.start();
    }
}
