import { getRandomInt } from './mathUtils.js';

export class interruptionEffect {
    target_id;
    target;
    cellIndex = null;
    isPhotoCellFn = null;      // Optional callback returning true when the cell's base media mode is photos-only
    interval_s = 60;
    duration_s = 5;
    randomize = false;
    quantizeToHarmony = false; // When true, arms interruption and fires at Harmonic Exhalation Turnover
    orchestrator = null;       // Optional effectsOrchestrator reference for blackout & pendulum mutex
    _pendingInterruption = false;
    _quantizeFallbackTimer = null;
    running = false;
    interrupted = false;
    _activeInterruptionMode = 'photo'; // 'photo' (video cell interrupted by photo) | 'video' (photo cell interrupted by video)
    _mainTimer = null;
    _interruptionTimer = null;
    _wasPaused = false;
    _activeLockKey = null;
    onStartInterruption = null;
    onEndInterruption = null;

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

    start() {
        if (this.running) return;
        this.running = true;
        this._pendingInterruption = false;
        this.scheduleNextInterruption();
    }

    scheduleNextInterruption() {
        if (!this.running) return;
        clearTimeout(this._mainTimer);
        clearTimeout(this._quantizeFallbackTimer);

        let currentInterval = this.interval_s;
        if (this.randomize) {
            currentInterval = getRandomInt(5, 181);
        }

        this._mainTimer = setTimeout(() => {
            if (!this.running) return;
            if (this.quantizeToHarmony) {
                this._pendingInterruption = true;
                this._quantizeFallbackTimer = setTimeout(() => {
                    if (this._pendingInterruption && !this.interrupted && this.running) {
                        this._pendingInterruption = false;
                        this.triggerInterruption();
                    }
                }, 22000);
            } else {
                this.triggerInterruption();
            }
        }, currentInterval * 1000);
    }

    onHarmonicTurnover() {
        if (!this.running || !this._pendingInterruption || this.interrupted) return;
        clearTimeout(this._quantizeFallbackTimer);
        this._pendingInterruption = false;
        this.triggerInterruption();
    }

    setQuantized(val) {
        this.quantizeToHarmony = Boolean(val);
        if (!this.quantizeToHarmony && this._pendingInterruption && !this.interrupted && this.running) {
            clearTimeout(this._quantizeFallbackTimer);
            this._pendingInterruption = false;
            this.triggerInterruption();
        }
    }

    _resolveVideoElement() {
        if (typeof document === 'undefined') return this.target || null;
        if (this.cellIndex !== null && !isNaN(this.cellIndex)) {
            const byCellA = document.getElementById(`cell_video_${this.cellIndex}_a`);
            const byCellB = document.getElementById(`cell_video_${this.cellIndex}_b`);
            const activeBufEl = (byCellA && byCellA.classList.contains('buffer-active')) ? byCellA : (byCellB && byCellB.classList.contains('buffer-active') ? byCellB : (byCellA || byCellB));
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
                el = document.querySelector(`video[data-selection="${escaped}"]`) || document.querySelector(`video[src*="${escaped}"]`);
                if (el) { this.target = el; return el; }
            } catch (e) {}
        }
        return this.target || null;
    }

    _isPhotoBaseCell() {
        if (typeof this.isPhotoCellFn === 'function') {
            try {
                return Boolean(this.isPhotoCellFn());
            } catch (e) {}
        }
        return false;
    }

    triggerInterruption() {
        if (!this.running) return;
        const lockKey = this._getCellLockKey();

        // 1. If a Fractionation blackout drop is active, defer the interruption to fire on recovery snap-back
        if (this.orchestrator && typeof this.orchestrator.deferIfBlackout === 'function') {
            const deferred = this.orchestrator.deferIfBlackout('interruption_' + lockKey, () => {
                if (this.running && !this.interrupted) {
                    this.triggerInterruption();
                }
            });
            if (deferred) return;
        }

        // 2. If this cell is actively locked in a Pendulum/Heartbeat micro-loop, defer until the micro-loop finishes
        if (this.orchestrator && typeof this.orchestrator.deferIfCellBusy === 'function') {
            const deferredByCell = this.orchestrator.deferIfCellBusy(lockKey, 'interruption', () => {
                if (this.running && !this.interrupted) {
                    this.triggerInterruption();
                }
            });
            if (deferredByCell) return;
        }

        let currentDuration = this.duration_s;
        if (this.randomize) {
            currentDuration = getRandomInt(5, 91);
        }

        const isPhotoCell = this._isPhotoBaseCell();
        const videoElement = this._resolveVideoElement();

        // Case A: Photo Cell -> Interrupt with Video Content
        if (isPhotoCell) {
            this.interrupted = true;
            this._activeInterruptionMode = 'video';
            this._activeLockKey = lockKey;
            if (this.orchestrator && typeof this.orchestrator.acquireInterruptionLock === 'function') {
                this.orchestrator.acquireInterruptionLock(lockKey);
            }

            if (typeof this.onStartInterruption === 'function') {
                this.onStartInterruption('video');
            }
            const activeVid = this._resolveVideoElement() || videoElement;
            if (activeVid) {
                activeVid.style.display = 'block';
                activeVid.style.visibility = 'visible';
                const p = activeVid.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            }

            this._interruptionTimer = setTimeout(() => {
                this.interrupted = false;
                const keyToRelease = this._activeLockKey || this._getCellLockKey();
                this._activeLockKey = null;
                if (this.orchestrator && typeof this.orchestrator.releaseInterruptionLock === 'function') {
                    this.orchestrator.releaseInterruptionLock(keyToRelease);
                }
                const currentVideo = this._resolveVideoElement() || activeVid;
                if (currentVideo) {
                    try { currentVideo.pause(); } catch (e) {}
                    currentVideo.style.visibility = 'hidden';
                    currentVideo.style.display = 'none';
                }
                if (typeof this.onEndInterruption === 'function') {
                    this.onEndInterruption('video');
                }
                if (this.running) {
                    this.scheduleNextInterruption();
                }
            }, currentDuration * 1000);
            return;
        }

        // Case B: Video Cell -> Interrupt with Photo Content
        if (videoElement || typeof this.onStartInterruption === 'function') {
            this.interrupted = true;
            this._activeInterruptionMode = 'photo';
            this._activeLockKey = lockKey;
            if (this.orchestrator && typeof this.orchestrator.acquireInterruptionLock === 'function') {
                this.orchestrator.acquireInterruptionLock(lockKey);
            }
            if (videoElement) {
                this._wasPaused = Boolean(videoElement.paused);
                try {
                    videoElement.pause();
                } catch (e) {}
                videoElement.style.visibility = 'hidden';

                const bgTarget = (typeof videoElement.closest === 'function' ? videoElement.closest('.cell-content-wrapper') : null) || videoElement.parentElement;
                if (bgTarget) {
                    bgTarget.style.backgroundRepeat = 'no-repeat';
                    bgTarget.style.backgroundPosition = 'center center';
                    bgTarget.style.backgroundSize = 'contain';
                }
            }
            if (typeof this.onStartInterruption === 'function') {
                this.onStartInterruption('photo');
            }

            this._interruptionTimer = setTimeout(() => {
                this.interrupted = false;
                const keyToRelease = this._activeLockKey || this._getCellLockKey();
                this._activeLockKey = null;
                if (this.orchestrator && typeof this.orchestrator.releaseInterruptionLock === 'function') {
                    this.orchestrator.releaseInterruptionLock(keyToRelease);
                }
                const currentVideo = this._resolveVideoElement() || videoElement;
                if (currentVideo) {
                    currentVideo.style.visibility = 'visible';
                    if (!this._wasPaused) {
                        const p = currentVideo.play();
                        if (p && typeof p.catch === 'function') p.catch(() => {});
                    }
                    const currentBg = (typeof currentVideo.closest === 'function' ? currentVideo.closest('.cell-content-wrapper') : null) || currentVideo.parentElement;
                    if (currentBg) {
                        currentBg.style.backgroundRepeat = 'repeat';
                        currentBg.style.backgroundPosition = 'center center';
                        currentBg.style.backgroundSize = 'contain';
                    }
                }
                if (typeof this.onEndInterruption === 'function') {
                    this.onEndInterruption('photo');
                }
                if (this.running) {
                    this.scheduleNextInterruption();
                }
            }, currentDuration * 1000);
        } else if (this.running) {
            this.scheduleNextInterruption();
        }
    }

    stop() {
        const wasInterrupted = this.interrupted;
        const prevMode = this._activeInterruptionMode;
        const lockKey = this._activeLockKey || this._getCellLockKey();
        this._activeLockKey = null;
        this.running = false;
        this.interrupted = false;
        this._pendingInterruption = false;
        clearTimeout(this._mainTimer);
        clearTimeout(this._interruptionTimer);
        clearTimeout(this._quantizeFallbackTimer);
        this._mainTimer = null;
        this._interruptionTimer = null;
        this._quantizeFallbackTimer = null;

        if (wasInterrupted && this.orchestrator && typeof this.orchestrator.releaseInterruptionLock === 'function') {
            this.orchestrator.releaseInterruptionLock(lockKey);
        }

        const videoElement = this._resolveVideoElement();
        if (prevMode === 'video' || this._isPhotoBaseCell()) {
            if (videoElement) {
                try { videoElement.pause(); } catch (e) {}
                videoElement.style.visibility = 'hidden';
                videoElement.style.display = 'none';
            }
            if (wasInterrupted && typeof this.onEndInterruption === 'function') {
                this.onEndInterruption('video');
            }
            return;
        }

        if (videoElement) {
            videoElement.style.visibility = 'visible';
            if (wasInterrupted && !this._wasPaused && videoElement.paused) {
                const p = videoElement.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            }
            const bgTarget = (typeof videoElement.closest === 'function' ? videoElement.closest('.cell-content-wrapper') : null) || videoElement.parentElement;
            if (bgTarget) {
                bgTarget.style.backgroundRepeat = 'repeat';
                bgTarget.style.backgroundPosition = 'center center';
                bgTarget.style.backgroundSize = 'contain';
            }
        }
        if (wasInterrupted && typeof this.onEndInterruption === 'function') {
            this.onEndInterruption('photo');
        }
    }

    isRunning() {
        return this.running;
    }

    isInterrupted() {
        return Boolean(this.running && this.interrupted);
    }

    getActiveInterruptionMode() {
        return this._activeInterruptionMode;
    }

    setTarget(target_id, cellIndex = this.cellIndex) {
        const wasInterrupted = this.interrupted;
        const oldVideo = this.target;
        const oldLockKey = this._activeLockKey || this._getCellLockKey();
        this.target_id = target_id;
        if (cellIndex !== null && cellIndex !== undefined && !isNaN(Number(cellIndex))) {
            this.cellIndex = Number(cellIndex);
        }
        this.target = null;
        const newVideo = this._resolveVideoElement();
        const newLockKey = this._getCellLockKey();

        if (wasInterrupted) {
            if (oldLockKey !== newLockKey) {
                if (this.orchestrator && typeof this.orchestrator.releaseInterruptionLock === 'function') {
                    this.orchestrator.releaseInterruptionLock(oldLockKey);
                }
                this._activeLockKey = newLockKey;
                if (this.orchestrator && typeof this.orchestrator.acquireInterruptionLock === 'function') {
                    this.orchestrator.acquireInterruptionLock(newLockKey);
                }
            }
            if (this._activeInterruptionMode === 'photo') {
                if (oldVideo && oldVideo !== newVideo) {
                    oldVideo.style.visibility = 'visible';
                }
                if (newVideo) {
                    newVideo.style.visibility = 'hidden';
                    try { newVideo.pause(); } catch (e) {}
                }
            } else if (this._activeInterruptionMode === 'video' && newVideo) {
                newVideo.style.display = 'block';
                newVideo.style.visibility = 'visible';
            }
        }
    }

    updateSettings(interval, duration, randomize, quantizeToHarmony = this.quantizeToHarmony) {
        const wasRunning = this.running;
        if (wasRunning) {
            this.stop();
        }
        this.interval_s = Math.max(1, Number(interval));
        this.duration_s = Math.max(1, Number(duration));
        this.randomize = Boolean(randomize);
        this.quantizeToHarmony = Boolean(quantizeToHarmony);
        if (wasRunning) {
            this.start();
        }
    }
}
