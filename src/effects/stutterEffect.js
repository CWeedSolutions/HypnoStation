import { getRandomInt } from './mathUtils.js';

export class stutterEffect {
    target_id;
    target;
    cellIndex = null;
    interval = 120;
    duration = 20;
    length = 2;
    randomize = false;
    quantizeToHarmony = false; // When true, arms stutter and fires burst at Harmonic Inhalation Peak
    orchestrator = null;       // Optional effectsOrchestrator reference for seek-lock arbitration
    _pendingStutter = false;
    _pendingDuration = 6;
    _pendingLength = 2;
    _quantizeFallbackTimer = null;
    running = false;
    timer = null;
    rewindTimer = null;
    rewindTimeout = null;
    _burstAnchorTime = null;
    onStutterTick = null; // Optional hook for subliminal flash coupling

    constructor(target_id, orchestrator = null, cellIndex = null) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.target_id = target_id;
        this.orchestrator = orchestrator || null;
        this.cellIndex = cellIndex !== null && cellIndex !== undefined ? Number(cellIndex) : null;
        this.target = typeof document !== 'undefined' ? document.getElementById(target_id) : null;
    }

    _getCellLockKey() {
        if (this.cellIndex !== null && this.cellIndex !== undefined && !isNaN(Number(this.cellIndex))) {
            return `cell_${Number(this.cellIndex)}`;
        }
        return this.target_id || 'cell_0';
    }

    _randomizeParameters() {
        const length = getRandomInt(1, 10);
        const maxMultiplier = Math.floor(40 / length);
        const multiplier = getRandomInt(1, Math.max(1, maxMultiplier));
        const duration = length * multiplier;
        const minInterval = duration + 30;
        const interval = getRandomInt(minInterval, minInterval + 120);
        return { interval, duration, length };
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._pendingStutter = false;
        this._scheduleNextCycle();
    }

    _scheduleNextCycle() {
        if (!this.running) return;
        clearTimeout(this.timer);
        clearTimeout(this._quantizeFallbackTimer);

        let currentInterval = this.interval;
        let currentDuration = this.duration;
        let currentLength = this.length;

        if (this.randomize) {
            const params = this._randomizeParameters();
            currentInterval = params.interval;
            currentDuration = params.duration;
            currentLength = params.length;
        }

        this.timer = setTimeout(() => {
            if (!this.running) return;
            if (this.quantizeToHarmony) {
                this._pendingStutter = true;
                this._pendingDuration = currentDuration;
                this._pendingLength = currentLength;
                // Safety fallback longer than max 20s harmonic period so real inhalation peaks always win
                this._quantizeFallbackTimer = setTimeout(() => {
                    if (this._pendingStutter && this.running) {
                        this._pendingStutter = false;
                        this._executeStutterBurst(this._pendingDuration, this._pendingLength);
                    }
                }, 22000);
            } else {
                this._executeStutterBurst(currentDuration, currentLength);
            }
        }, currentInterval * 1000);
    }

    onHarmonicPeak() {
        if (!this.running || !this._pendingStutter) return;
        clearTimeout(this._quantizeFallbackTimer);
        this._pendingStutter = false;
        this._executeStutterBurst(this._pendingDuration, this._pendingLength);
    }

    setQuantized(val) {
        this.quantizeToHarmony = Boolean(val);
        if (!this.quantizeToHarmony && this._pendingStutter && this.running) {
            clearTimeout(this._quantizeFallbackTimer);
            this._pendingStutter = false;
            this._executeStutterBurst(this._pendingDuration, this._pendingLength);
        }
    }

    _executeStutterBurst(currentDuration, currentLength) {
        this._clearRewindCycle();

        const initialVideo = this._resolveVideoElement();
        if (initialVideo && initialVideo.readyState >= 2 && !initialVideo.paused) {
            this._burstAnchorTime = Math.max(0, (initialVideo.currentTime || 0) - currentLength);
        }

        this.rewindTimeout = setTimeout(() => {
            this._clearRewindCycle();
        }, currentDuration * 1000);

        this._performSeek(currentLength);
        this.rewindTimer = setInterval(() => {
            this._performSeek(currentLength);
        }, currentLength * 1000);

        if (this.running) {
            this._scheduleNextCycle();
        }
    }

    _resolveVideoElement() {
        if (typeof document === 'undefined') return this.target || null;
        if (this.cellIndex !== null && !isNaN(this.cellIndex)) {
            const byCellA = document.getElementById(`cell_video_${this.cellIndex}_a`);
            const byCellB = document.getElementById(`cell_video_${this.cellIndex}_b`);
            const activeBufEl = (byCellA && byCellA.classList.contains('buffer-active'))
                ? byCellA
                : ((byCellB && byCellB.classList.contains('buffer-active')) ? byCellB : (byCellA || byCellB));
            if (activeBufEl && activeBufEl.tagName === 'VIDEO') {
                this.target = activeBufEl;
                return activeBufEl;
            }
        }
        if (
            this.target &&
            this.target.isConnected &&
            this.target.tagName === 'VIDEO' &&
            (this.target.classList.contains('buffer-active') || !this.target.classList.contains('buffer-staging'))
        ) {
            return this.target;
        }
        if (this.target_id) {
            let el = document.getElementById(this.target_id);
            if (el && el.tagName === 'VIDEO') { this.target = el; return el; }
            try {
                const escaped = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(this.target_id) : this.target_id;
                el = document.querySelector(`video.buffer-active[data-selection="${escaped}"]`) ||
                     document.querySelector(`video.buffer-active[src*="${escaped}"]`) ||
                     document.querySelector(`video[data-selection="${escaped}"]`) ||
                     document.querySelector(`video[src*="${escaped}"]`);
                if (el) { this.target = el; return el; }
            } catch (e) {}
        }
        return this.target || null;
    }

    _performSeek(rewindAmount) {
        // Yield seek head if effectsOrchestrator reports an active Pendulum/Heartbeat or Interruption lock on this cell
        if (this.orchestrator && typeof this.orchestrator.canSeek === 'function') {
            if (!this.orchestrator.canSeek(this._getCellLockKey(), 'stutter')) {
                return;
            }
        }
        const video = this._resolveVideoElement();
        if (video && video.readyState >= 2 && !video.paused && !video.seeking) {
            if (this._burstAnchorTime === null) {
                this._burstAnchorTime = Math.max(0, (video.currentTime || 0) - rewindAmount);
            }
            let targetTime = Math.max(0, this._burstAnchorTime);
            if (Number.isFinite(video.duration) && video.duration > 0) {
                targetTime = Math.min(targetTime, Math.max(0, video.duration - 0.05));
            }
            if (typeof video.fastSeek === 'function') {
                video.fastSeek(targetTime);
            } else {
                video.currentTime = targetTime;
            }
            if (typeof this.onStutterTick === 'function') {
                try { this.onStutterTick(this.target_id); } catch (e) {}
            }
        }
    }

    _clearRewindCycle() {
        this._burstAnchorTime = null;
        if (this.rewindTimer) {
            clearInterval(this.rewindTimer);
            this.rewindTimer = null;
        }
        if (this.rewindTimeout) {
            clearTimeout(this.rewindTimeout);
            this.rewindTimeout = null;
        }
    }

    stop() {
        this.running = false;
        this._pendingStutter = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this._quantizeFallbackTimer) {
            clearTimeout(this._quantizeFallbackTimer);
            this._quantizeFallbackTimer = null;
        }
        this._clearRewindCycle();
    }

    isRunning() {
        return this.running;
    }

    setTarget(target_id, cellIndex = this.cellIndex) {
        this.target_id = target_id;
        if (cellIndex !== null && cellIndex !== undefined && !isNaN(Number(cellIndex))) {
            this.cellIndex = Number(cellIndex);
        }
        this.target = null;
        this._burstAnchorTime = null;
        this._resolveVideoElement();
    }

    updateSettings(interval, duration, length, randomize, quantizeToHarmony = this.quantizeToHarmony) {
        const wasRunning = this.running;
        if (wasRunning) {
            this.stop();
        }

        this.interval = Math.max(1, Number(interval));
        this.duration = Math.max(1, Number(duration));
        this.length = Math.max(0.25, Number(length));
        this.randomize = Boolean(randomize);
        this.quantizeToHarmony = Boolean(quantizeToHarmony);

        if (this.duration > this.interval) {
            this.duration = this.interval;
        }
        if (this.length > this.duration) {
            this.length = this.duration;
        }

        if (wasRunning) {
            this.start();
        }
    }
}
