export class speedEffect {
    target_id;
    target;
    cellIndex = null;
    interval = 10;
    timer = null;
    running = false;
    low_speed = 0.5;
    high_speed = 1.5;
    possible_speeds = [];

    constructor(target_id, cellIndex = null) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.target_id = target_id;
        this.cellIndex = cellIndex !== null && cellIndex !== undefined ? Number(cellIndex) : null;
        this.target = typeof document !== 'undefined' ? document.getElementById(target_id) : null;
        this._recalculateSpeeds();
    }

    _applyCombinedRate(video, baseSpeed) {
        if (!video) return;
        video._baseSpeed = baseSpeed;
        const harmonicFactor = video._harmonicSpeedFactor !== undefined ? video._harmonicSpeedFactor : 1.0;
        const fracFactor = video._fractionationSpeedFactor !== undefined ? video._fractionationSpeedFactor : 1.0;
        const progFactor = video._progressiveSpeedFactor !== undefined ? video._progressiveSpeedFactor : 1.0;
        const combined = Math.max(0.1, Math.min(4.0, baseSpeed * harmonicFactor * fracFactor * progFactor));
        video.playbackRate = Number(combined.toFixed(3));
    }

    start() {
        if (this.running) return;
        this.running = true;
        const video = this._resolveVideoElement();
        if (video && this.possible_speeds.length > 0) {
            const speed = this.possible_speeds[Math.floor(Math.random() * this.possible_speeds.length)];
            this._applyCombinedRate(video, speed);
        }
        this.timer = setInterval(() => {
            const video = this._resolveVideoElement();
            if (video && this.possible_speeds.length > 0) {
                const speed = this.possible_speeds[Math.floor(Math.random() * this.possible_speeds.length)];
                this._applyCombinedRate(video, speed);
            }
        }, this.interval * 1000);
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
        this.running = false;
        const video = this._resolveVideoElement();
        if (video) {
            this._applyCombinedRate(video, 1.0);
        }
        if (typeof document !== 'undefined' && this.cellIndex !== null && !isNaN(this.cellIndex)) {
            const byCellA = document.getElementById(`cell_video_${this.cellIndex}_a`);
            const byCellB = document.getElementById(`cell_video_${this.cellIndex}_b`);
            if (byCellA) this._applyCombinedRate(byCellA, 1.0);
            if (byCellB) this._applyCombinedRate(byCellB, 1.0);
        }
    }

    isRunning() {
        return this.running;
    }

    _resolveVideoElement() {
        if (typeof document === 'undefined') return null;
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

    setTarget(target_id, cellIndex = this.cellIndex) {
        this.target_id = target_id;
        if (cellIndex !== null && cellIndex !== undefined && !isNaN(Number(cellIndex))) {
            this.cellIndex = Number(cellIndex);
        }
        this.target = null;
        const video = this._resolveVideoElement();
        if (this.running && video && this.possible_speeds.length > 0) {
            const speed = this.possible_speeds[Math.floor(Math.random() * this.possible_speeds.length)];
            this._applyCombinedRate(video, speed);
        }
    }

    updateSettings(interval, high, low) {
        const wasRunning = this.running;
        if (wasRunning) {
            this.stop();
        }
        this.interval = Math.max(1, Number(interval));
        this.low_speed = Math.max(0.25, Math.min(4, Number(low)));
        this.high_speed = Math.max(0.25, Math.min(4, Number(high)));

        if (this.low_speed > this.high_speed) {
            [this.low_speed, this.high_speed] = [this.high_speed, this.low_speed];
        }

        this._recalculateSpeeds();

        if (wasRunning) {
            this.start();
        }
    }

    _recalculateSpeeds() {
        this.possible_speeds = [];
        for (let s = this.low_speed; s <= this.high_speed + 0.001; s += 0.25) {
            this.possible_speeds.push(Number(s.toFixed(2)));
        }
        if (this.possible_speeds.length === 0) {
            this.possible_speeds.push(1.0);
        }
    }
}
