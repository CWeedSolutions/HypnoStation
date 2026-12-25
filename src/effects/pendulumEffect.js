/**
 * pendulumEffect.js
 * Per-Cell "Heartbeat / Pendulum" Micro-Loop Effect.
 * Locks a cell onto a short 0.6s - 3.0s peak moment at regular intervals and
 * rhythmically pulses the micro-segment in either:
 *   - 'heartbeat' ("lub-dub" double micro-pulse cadence)
 *   - 'pendulum' (smooth rhythmic micro-loop with subtle speed swell)
 * Supports optional quantization to Harmonic Grid Sync and bidirectional
 * seek & visibility lock arbitration via effectsOrchestrator.
 */

export class pendulumEffect {
    target_id;
    target;
    cellIndex = null;
    interval_s = 45;          // Seconds between micro-loop locks (10 - 180)
    loop_duration_s = 12;     // How long the cell stays locked in the micro-loop (4 - 60)
    segment_s = 1.4;          // Length of the locked micro-segment in seconds (0.5 - 4.0)
    cadence = 'heartbeat';    // 'heartbeat' | 'pendulum'
    quantizeToHarmony = true; // Lock micro-loop trigger to Harmonic Sync
    orchestrator = null;      // Optional effectsOrchestrator reference for seek-lock & interruption mutex
    running = false;
    in_loop = false;
    _anchorTime = 0;
    _mainTimer = null;
    _quantizeFallbackTimer = null;
    _pulseTimer = null;
    _endLoopTimer = null;
    _pendingStart = false;
    _beatStep = 0;
    _activeLockKey = null;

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

    start() {
        if (this.running) return;
        this.running = true;
        this._pendingStart = false;
        this._scheduleNext();
    }

    _scheduleNext() {
        if (!this.running) return;
        clearTimeout(this._mainTimer);
        if (this._quantizeFallbackTimer) {
            clearTimeout(this._quantizeFallbackTimer);
            this._quantizeFallbackTimer = null;
        }
        this._mainTimer = setTimeout(() => {
            if (!this.running) return;
            if (this.quantizeToHarmony) {
                this._pendingStart = true;
                // Safety fallback longer than max 20s harmonic period so real inhalation peaks always win
                this._quantizeFallbackTimer = setTimeout(() => {
                    this._quantizeFallbackTimer = null;
                    if (this._pendingStart && this.running && !this.in_loop) {
                        this._pendingStart = false;
                        this._engageMicroLoop();
                    }
                }, 22000);
            } else {
                this._engageMicroLoop();
            }
        }, this.interval_s * 1000);
    }

    onHarmonicPeak() {
        if (!this.running || !this._pendingStart || this.in_loop) return;
        if (this._quantizeFallbackTimer) {
            clearTimeout(this._quantizeFallbackTimer);
            this._quantizeFallbackTimer = null;
        }
        this._pendingStart = false;
        this._engageMicroLoop();
    }

    setQuantized(val) {
        this.quantizeToHarmony = Boolean(val);
        if (!this.quantizeToHarmony && this._pendingStart && this.running && !this.in_loop) {
            if (this._quantizeFallbackTimer) {
                clearTimeout(this._quantizeFallbackTimer);
                this._quantizeFallbackTimer = null;
            }
            this._pendingStart = false;
            this._engageMicroLoop();
        }
    }

    _engageMicroLoop() {
        if (!this.running) return;
        const lockKey = this._getCellLockKey();
        // If this cell is currently hidden by a Photo Interruption, defer starting the micro-loop until video resumes
        if (this.orchestrator && typeof this.orchestrator.deferIfCellBusy === 'function') {
            const deferred = this.orchestrator.deferIfCellBusy(lockKey, 'pendulum', () => {
                if (this.running && !this.in_loop) {
                    this._engageMicroLoop();
                }
            });
            if (deferred) return;
        }

        const video = this._resolveVideoElement();
        if (!video || video.paused || video.readyState < 2) {
            if (this.running) this._scheduleNext();
            return;
        }

        this.in_loop = true;
        this._activeLockKey = lockKey;
        if (this.orchestrator && typeof this.orchestrator.acquireSeekLock === 'function') {
            this.orchestrator.acquireSeekLock(lockKey, 'pendulum');
        }
        this._beatStep = 0;
        const seg = Math.max(0.5, Math.min(4.0, Number(this.segment_s) || 1.4));
        const maxAnchor = (Number.isFinite(video.duration) && video.duration > 0)
            ? Math.max(0, video.duration - 0.15)
            : Infinity;
        this._anchorTime = Math.min(maxAnchor, Math.max(0, (video.currentTime || 0) - (seg * 0.5)));

        const stepMs = this.cadence === 'heartbeat'
            ? Math.max(280, Math.round(seg * 450))
            : Math.max(400, Math.round(seg * 1000));

        this._pulseTimer = setInterval(() => {
            const v = this._resolveVideoElement();
            if (!v || v.paused || v.seeking) return;
            this._beatStep++;
            // Each beat of the micro-loop is announced to the orchestrator so other engines (the stim output) can
            // mark it; the layout wires orchestrator.onPendulumBeat once for every cell.
            if (this.orchestrator && typeof this.orchestrator.onPendulumBeat === 'function') {
                try { this.orchestrator.onPendulumBeat(this.cadence, this._beatStep); } catch (_) {}
            }
            const maxT = (Number.isFinite(v.duration) && v.duration > 0)
                ? Math.max(0, v.duration - 0.15)
                : Infinity;
            if (this.cadence === 'heartbeat') {
                // Lub-dub: quick double-seek followed by brief hold
                const offset = (this._beatStep % 2 === 1) ? 0 : Math.min(0.25, seg * 0.2);
                const targetT = Math.min(maxT, Math.max(0, this._anchorTime + offset));
                if (typeof v.fastSeek === 'function') {
                    v.fastSeek(targetT);
                } else {
                    v.currentTime = targetT;
                }
            } else {
                // Pendulum: smooth return to anchor with subtle rate oscillation
                const clampedAnchor = Math.min(maxT, Math.max(0, this._anchorTime));
                if (typeof v.fastSeek === 'function') {
                    v.fastSeek(clampedAnchor);
                } else {
                    v.currentTime = clampedAnchor;
                }
            }
        }, stepMs);

        this._endLoopTimer = setTimeout(() => {
            this._clearActiveLoop();
            if (this.running) {
                this._scheduleNext();
            }
        }, this.loop_duration_s * 1000);
    }

    _clearActiveLoop() {
        const wasInLoop = this.in_loop;
        const keyToRelease = this._activeLockKey || this._getCellLockKey();
        this._activeLockKey = null;
        this.in_loop = false;
        if (this._pulseTimer) {
            clearInterval(this._pulseTimer);
            this._pulseTimer = null;
        }
        if (this._endLoopTimer) {
            clearTimeout(this._endLoopTimer);
            this._endLoopTimer = null;
        }
        if (wasInLoop && this.orchestrator && typeof this.orchestrator.releaseSeekLock === 'function') {
            this.orchestrator.releaseSeekLock(keyToRelease, 'pendulum');
        }
    }

    stop() {
        this.running = false;
        this._pendingStart = false;
        if (this._mainTimer) {
            clearTimeout(this._mainTimer);
            this._mainTimer = null;
        }
        if (this._quantizeFallbackTimer) {
            clearTimeout(this._quantizeFallbackTimer);
            this._quantizeFallbackTimer = null;
        }
        this._clearActiveLoop();
    }

    isRunning() {
        return this.running;
    }

    setTarget(target_id, cellIndex = this.cellIndex) {
        const oldLockKey = this._activeLockKey || this._getCellLockKey();
        this.target_id = target_id;
        if (cellIndex !== null && cellIndex !== undefined && !isNaN(Number(cellIndex))) {
            this.cellIndex = Number(cellIndex);
        }
        this.target = null;
        const v = this._resolveVideoElement();
        const newLockKey = this._getCellLockKey();
        if (this.in_loop) {
            if (oldLockKey !== newLockKey) {
                if (this.orchestrator && typeof this.orchestrator.releaseSeekLock === 'function') {
                    this.orchestrator.releaseSeekLock(oldLockKey, 'pendulum');
                }
                this._activeLockKey = newLockKey;
                if (this.orchestrator && typeof this.orchestrator.acquireSeekLock === 'function') {
                    this.orchestrator.acquireSeekLock(newLockKey, 'pendulum');
                }
            }
            if (v) {
                this._anchorTime = Math.max(0, v.currentTime || 0);
            }
        }
    }

    updateSettings(intervalSec, loopDurationSec, segmentSec = 1.4, cadence = 'heartbeat', quantizeToHarmony = true) {
        const wasRunning = this.running;
        if (wasRunning) this.stop();
        this.interval_s = Math.max(5, Math.min(300, Number(intervalSec) || 45));
        this.loop_duration_s = Math.max(2, Math.min(120, Number(loopDurationSec) || 12));
        this.segment_s = Math.max(0.4, Math.min(5.0, Number(segmentSec) || 1.4));
        this.cadence = cadence === 'pendulum' ? 'pendulum' : 'heartbeat';
        this.quantizeToHarmony = Boolean(quantizeToHarmony);
        if (wasRunning) this.start();
    }
}
