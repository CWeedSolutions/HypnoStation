export class spotlightEffect {
    all_selections;
    target_id;
    callback;
    intensity = 0.7;
    cycle_speed_s = 5;
    running = false;
    subordinate = false; // When true, internal timer is suppressed in favor of external conductor
    orchestrator = null; // Optional effectsOrchestrator reference for blackout deferral & bilateral ocular alignment
    getLayoutCells = null; // Optional getter () => layout_cells for horizontal geometry matching
    isCellExcluded = null; // Optional (cellIndex) => true for cells that must never receive the focus
    _timer = null;
    _watchdogTimer = null;
    _lastShiftTime = 0;

    constructor(arg1, arg2, arg3, orchestrator = null, getLayoutCells = null) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        // Flexible constructor supporting both:
        // A. (all_selections, target_id, callback)
        // B. (target_id, callback, all_selections)
        if (typeof arg2 === 'function') {
            this.target_id = arg1;
            this.callback = arg2;
            this.all_selections = arg3;
        } else {
            this.all_selections = arg1;
            this.target_id = arg2;
            this.callback = arg3;
        }
        this.orchestrator = orchestrator || null;
        this.getLayoutCells = getLayoutCells || null;
    }

    _getSelections() {
        if (typeof this.all_selections === 'function') {
            return this.all_selections() || [];
        }
        if (Array.isArray(this.all_selections)) {
            return this.all_selections;
        }
        return [];
    }

    /** Selections with excluded cells blanked (null), indices kept aligned with the layout cells. */
    _getEligibleSelections() {
        const selections = this._getSelections();
        if (typeof this.isCellExcluded !== 'function') return selections;
        return selections.map((sel, idx) => (sel && !this.isCellExcluded(idx)) ? sel : null);
    }

    /** True if some cell that may receive the focus currently shows `target`. */
    isEligibleTarget(target) {
        return Boolean(target) && this._getEligibleSelections().includes(target);
    }

    /** Moves the focus off a cell that has just been excluded (or emptied). */
    ensureEligibleTarget() {
        if (!this.running || this.isEligibleTarget(this.target_id)) return;
        this.shiftTarget();
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._lastShiftTime = performance.now();
        if (typeof this.isCellExcluded === 'function' && !this.isEligibleTarget(this.target_id)) {
            this.ensureEligibleTarget();
        } else if (typeof this.callback === 'function') {
            this.callback(this.target_id); // Initial spotlight
        }

        if (!this.subordinate) {
            this._startTimer();
        } else {
            this._startWatchdog();
        }
    }

    _startTimer() {
        clearInterval(this._timer);
        this._timer = setInterval(() => {
            this.shiftTarget();
        }, this.cycle_speed_s * 1000);
    }

    _startWatchdog() {
        this._stopWatchdog();
        this._lastShiftTime = performance.now();
        this._watchdogTimer = setInterval(() => {
            if (this.running && this.subordinate) {
                if (this.orchestrator && this.orchestrator._inFractionationDrop) return;
                const elapsed = performance.now() - (this._lastShiftTime || 0);
                // Scale watchdog above max harmonic cycle (2.5x cycle period, floor 22s) so slow breaths never desync
                const timeoutMs = Math.max(22000, (Number(this.cycle_speed_s) || 10) * 2500);
                if (elapsed > timeoutMs) {
                    this.shiftTarget();
                }
            }
        }, 5000);
    }

    _stopWatchdog() {
        if (this._watchdogTimer) {
            clearInterval(this._watchdogTimer);
            this._watchdogTimer = null;
        }
    }

    shiftTarget() {
        if (!this.running) return;
        // Defer focal shift if a Fractionation blackout drop is currently active
        if (this.orchestrator && typeof this.orchestrator.deferIfBlackout === 'function') {
            const deferred = this.orchestrator.deferIfBlackout('spotlight_shift', () => {
                if (this.running) {
                    this.shiftTarget();
                }
            });
            if (deferred) return;
        }

        this._lastShiftTime = performance.now();
        const selections = this._getEligibleSelections();
        if (!selections.some(Boolean)) {
            // every cell is excluded: no focus, so nothing is dimmed (the layout shows normally)
            this.target_id = null;
            if (typeof this.callback === 'function') this.callback(null);
            return;
        }

        if (this.orchestrator && typeof this.orchestrator.selectCoordinatedSpotlightTarget === 'function') {
            const cells = typeof this.getLayoutCells === 'function' ? (this.getLayoutCells() || []) : [];
            const nextTarget = this.orchestrator.selectCoordinatedSpotlightTarget(selections, this.target_id, cells);
            if (nextTarget) {
                this.target_id = nextTarget;
                if (typeof this.callback === 'function') {
                    this.callback(this.target_id);
                }
                return;
            }
        }

        const unspotlighted = selections.filter(sel => sel && sel !== this.target_id);

        if (unspotlighted.length > 0) {
            const randomIndex = Math.floor(Math.random() * unspotlighted.length);
            this.target_id = unspotlighted[randomIndex];
            if (typeof this.callback === 'function') {
                this.callback(this.target_id);
            }
        } else if (selections.some(Boolean)) {
            this.target_id = selections.find(Boolean);
            if (typeof this.callback === 'function') {
                this.callback(this.target_id);
            }
        }
    }

    setSubordinate(isSubordinate) {
        this.subordinate = Boolean(isSubordinate);
        if (this.subordinate) {
            clearInterval(this._timer);
            this._timer = null;
            if (this.running) {
                this._startWatchdog();
            }
        } else {
            this._stopWatchdog();
            if (this.running && !this._timer) {
                this._startTimer();
            }
        }
    }

    stop(clearSpotlight = true) {
        clearInterval(this._timer);
        this._timer = null;
        this._stopWatchdog();
        this.running = false;
        if (clearSpotlight && typeof this.callback === 'function') {
            this.callback(null); // Clear spotlight
        }
    }

    isRunning() {
        return this.running;
    }

    setTarget(target_id) {
        this.target_id = target_id;
        this._lastShiftTime = performance.now();
        if (this.running && typeof this.callback === 'function') {
            this.callback(this.target_id);
        }
    }

    updateSettings(intensity, cycle_speed_s) {
        if (intensity !== undefined) {
            this.intensity = Math.max(0.1, Math.min(0.9, Number(intensity)));
        }
        if (cycle_speed_s !== undefined) {
            this.cycle_speed_s = Math.max(1, Math.min(60, Number(cycle_speed_s)));
        }

        if (this.running && !this.subordinate) {
            this._startTimer();
        }
    }
}
