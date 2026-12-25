export class zoomEffect {
    target_id;
    target;
    cellIndex = null;
    duration_s = 30; // Default duration
    running = false;
    _scale_value = 1;
    _interval = null;

    constructor(target_id, cellIndex = null) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.target_id = target_id;
        this.cellIndex = cellIndex !== null && cellIndex !== undefined ? Number(cellIndex) : null;
        this.target = typeof document !== 'undefined' ? document.getElementById(target_id) : null;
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
                if (this.target && this.target !== activeBufEl) {
                    this.target.style.transform = 'scale(1)';
                    this._scale_value = 1;
                }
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
            const el = document.getElementById(this.target_id);
            if (el && el.tagName === 'VIDEO') {
                if (this.target && this.target !== el) {
                    this.target.style.transform = 'scale(1)';
                    this._scale_value = 1;
                }
                this.target = el;
                return el;
            }
        }
        return this.target || null;
    }

    _resetAllCellBuffersTransform() {
        if (this.target) {
            this.target.style.transition = '';
            this.target.style.transform = 'scale(1)';
        }
        if (typeof document !== 'undefined' && this.cellIndex !== null && !isNaN(this.cellIndex)) {
            const byCellA = document.getElementById(`cell_video_${this.cellIndex}_a`);
            const byCellB = document.getElementById(`cell_video_${this.cellIndex}_b`);
            if (byCellA) {
                byCellA.style.transition = '';
                byCellA.style.transform = 'scale(1)';
            }
            if (byCellB) {
                byCellB.style.transition = '';
                byCellB.style.transform = 'scale(1)';
            }
        }
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._scale_value = 1;
        const MAX_ZOOM_SCALE = 3.0;
        const initialTarget = this._resolveVideoElement();
        if (initialTarget) {
            initialTarget.style.transition = 'transform 500ms linear';
            initialTarget.style.transform = 'scale3d(1, 1, 1)';
        }
        const scale_factor = (1 / this.duration_s) / 2;
        this._interval = setInterval(() => {
            const video = this._resolveVideoElement();
            if (video) {
                this._scale_value = Math.min(MAX_ZOOM_SCALE, this._scale_value + scale_factor);
                const s = Number(this._scale_value.toFixed(4));
                if (video.style.transition !== 'transform 500ms linear') {
                    video.style.transition = 'transform 500ms linear';
                }
                video.style.transform = `scale3d(${s}, ${s}, 1)`;
            }
        }, 500);
    }

    stop() {
        clearInterval(this._interval);
        this._interval = null;
        this.running = false;
        this._resetAllCellBuffersTransform();
        this._scale_value = 1;
    }

    isRunning() {
        return this.running;
    }

    setTarget(target_id, cellIndex = this.cellIndex) {
        this._resetAllCellBuffersTransform();
        this._scale_value = 1;
        this.target_id = target_id;
        if (cellIndex !== null && cellIndex !== undefined && !isNaN(Number(cellIndex))) {
            this.cellIndex = Number(cellIndex);
        }
        this.target = typeof document !== 'undefined' ? document.getElementById(target_id) : null;
        const resolved = this._resolveVideoElement();
        if (resolved) {
            resolved.style.transform = 'scale(1)';
        }
    }

    updateSettings(duration) {
        const wasRunning = this.running;
        if (wasRunning) {
            this.stop();
        }
        this.duration_s = Math.max(5, Math.min(120, Number(duration))); // 5s to 120s
        if (wasRunning) {
            this.start();
        }
    }
}
