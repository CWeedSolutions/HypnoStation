/**
 * effectsOrchestrator.js
 * High-Level Effects Orchestrator & Stage Playlist Sequencer
 *
 * Covers two core responsibilities:
 * 1. Cross-Effect Conflict & Mutex Arbitration:
 *    - Bidirectional Per-Cell Seek & Visibility Mutex (`Pendulum <-> Interruption <-> Stutter`).
 *    - Fractionation Blackout Gatekeeping.
 *    - Ocular Focus Alignment (respecting clamped ultra-wide VR bilateral sweep corridors).
 * 2. Multi-Stage Effect Preset Playlists (Stage Arcs) & Simultaneous Preset Transitions:
 *    - Sequences ordered stages with durations configured in minutes (`durationMin`, synced with `durationSec`).
 *    - Automatically eases in any visual effect (vignette, bilateral visual pacer, chromatic pulse, spotlight, subliminal)
 *      or auditory element (isochronic pulse generator, jukebox) from 0% to its target value when transitioning
 *      from an inactive state to an active state.
 */

export const BUILT_IN_EFFECT_PLAYLISTS = [
    {
        id: 'arc_standard_trance',
        name: 'Standard Trance Arc (4 Stages)',
        builtIn: true,
        transitionMode: 'timed',
        loopPlaylist: false,
        morphDurationSec: 8,
        stages: [
            { id: 'st_1', presetId: 'calm_flow', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_parasympathetic_velvet', coyotePowerScalePct: 75, label: 'Stage 1: Alpha Induction', durationMin: 2, durationSec: 120, morph: true },
            { id: 'st_2', presetId: 'starter_ambient_focus', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_pudendal_hypogastric_arc', coyotePowerScalePct: 85, label: 'Stage 2: Ocular Fixation', durationMin: 3, durationSec: 180, morph: true },
            { id: 'st_3', presetId: 'deep_trance', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_hypogastric_pudendal_throb', coyotePowerScalePct: 95, label: 'Stage 3: Theta Fractionation', durationMin: 4, durationSec: 240, morph: true },
            { id: 'st_4', presetId: 'void_immersion', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_delta_deep_release', coyotePowerScalePct: 100, label: 'Stage 4: Deep Void Immersion', durationMin: 3, durationSec: 180, morph: true }
        ]
    },
    {
        id: 'arc_fractionation_waves',
        name: 'Fractionation Wave Cycle (4 Stages)',
        builtIn: true,
        transitionMode: 'timed',
        loopPlaylist: true,
        morphDurationSec: 6,
        stages: [
            { id: 'fw_1', presetId: 'calm_flow', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_parasympathetic_velvet', coyotePowerScalePct: 80, label: 'Wave 1: Surface Calm', durationMin: 1.5, durationSec: 90, morph: true },
            { id: 'fw_2', presetId: 'deep_trance', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_pudendal_hypogastric_arc', coyotePowerScalePct: 92, label: 'Wave 2: First Drop Descent', durationMin: 2, durationSec: 120, morph: true },
            { id: 'fw_3', presetId: 'starter_ambient_focus', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_parasympathetic_velvet', coyotePowerScalePct: 82, label: 'Wave 3: Brief Re-Awakening', durationMin: 1, durationSec: 60, morph: true },
            { id: 'fw_4', presetId: 'void_immersion', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_delta_deep_release', coyotePowerScalePct: 100, label: 'Wave 4: Deep Abyss Drop', durationMin: 2.5, durationSec: 150, morph: true }
        ]
    },
    {
        id: 'arc_rapid_escalation',
        name: 'Rapid Escalation Arc (3 Stages)',
        builtIn: true,
        transitionMode: 'timed',
        loopPlaylist: false,
        morphDurationSec: 5,
        stages: [
            { id: 're_1', presetId: 'starter_ambient_focus', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_pudendal_hypogastric_arc', coyotePowerScalePct: 85, label: 'Phase 1: Rapid Lock', durationMin: 1, durationSec: 60, morph: true },
            { id: 're_2', presetId: 'starter_deep_sync', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_hypogastric_pudendal_throb', coyotePowerScalePct: 95, label: 'Phase 2: Pulse Overload', durationMin: 1.5, durationSec: 90, morph: true },
            { id: 're_3', presetId: 'void_immersion', jukeboxPresetId: '', cellPresetId: '', coyotePresetId: 'coyote_delta_deep_release', coyotePowerScalePct: 100, label: 'Phase 3: Total Void', durationMin: 2, durationSec: 120, morph: true }
        ]
    }
];

export function hasInactiveToActiveTransition(fromState, toState) {
    if (!toState) return false;
    const checks = ['vignette', 'bilateral', 'chromatic', 'spotlight', 'subliminal', 'isochronic'];
    for (const key of checks) {
        const wasActive = Boolean(fromState && fromState[key] && fromState[key].active);
        const nowActive = Boolean(toState[key] && toState[key].active);
        if (!wasActive && nowActive) return true;
    }
    return false;
}

export class effectsOrchestrator {
    // 1. Conflict & Guardrail Settings
    arbitrateSeekLocks = true;      // Bidirectional Pendulum <-> Interruption <-> Stutter cell mutex
    gatekeepBlackout = true;        // Hold Spotlight shifts & Interruption flashes during Fractionation drops
    alignOcularFocus = true;        // Bias Foveal Spotlight horizontally with Bilateral Ocular Pacer

    // Internal Conflict State
    _seekLocks = new Map();         // targetId -> Set of owners ('pendulum', etc.)
    _interruptedCells = new Set();  // Set of targetIds currently interrupted by interruptionEffect
    _deferredCellActions = new Map(); // `${targetId}:${type}` -> callback fn
    _inFractionationDrop = false;
    _deferredBlackoutQueue = new Map(); // key -> callback fn
    _bilateralActive = false;
    _bilateralPan = 0;              // -1.0 (left) to +1.0 (right), scaled by sweep_span

    // 2. Stage Sequencer & Playlist State
    running = false;
    paused = false;
    activePlaylist = null;
    currentStageIndex = 0;
    transitionMode = 'timed';       // 'timed' | 'manual'
    loopPlaylist = false;
    morphDurationSec = 8;           // Smooth numeric crossfade window when entering a morph-enabled stage

    _stageStartTime = 0;
    _pausedElapsedMs = 0;
    _stageDurationMs = 60000;
    _tickTimer = null;
    _morphTimer = null;
    _isMorphing = false;
    _morphProgress = 0;
    _cumulativeIsoStepDown = 0;

    // External Callbacks
    onApplyPreset = null;           // (presetId, stageObj, options) => stateObject
    onApplyJukeboxPreset = null;    // Optional (jukeboxPresetId, stageObj, options) => void
    onApplyCellPreset = null;       // Optional (cellPresetId, stageObj) => void
    onApplyCoyotePreset = null;     // Optional (coyotePresetId, stageObj, options) => void
    onInterpolateState = null;      // (interpolatedState, factor) => void
    onGetCurrentState = null;       // () => stateObject
    onResolvePresetState = null;    // (presetId) => stateObject
    onStateChange = null;           // (statusSnapshot) => void
    progressiveEngineGetter = null; // Optional () => progressive_engine for unified preset ramping

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        if (options.arbitrateSeekLocks !== undefined) this.arbitrateSeekLocks = Boolean(options.arbitrateSeekLocks);
        if (options.gatekeepBlackout !== undefined) this.gatekeepBlackout = Boolean(options.gatekeepBlackout);
        if (options.alignOcularFocus !== undefined) this.alignOcularFocus = Boolean(options.alignOcularFocus);

        this.onApplyPreset = options.onApplyPreset || null;
        this.onApplyJukeboxPreset = options.onApplyJukeboxPreset || null;
        this.onApplyCellPreset = options.onApplyCellPreset || null;
        this.onApplyCoyotePreset = options.onApplyCoyotePreset || null;
        this.onInterpolateState = options.onInterpolateState || null;
        this.onGetCurrentState = options.onGetCurrentState || null;
        this.onResolvePresetState = options.onResolvePresetState || null;
        this.onStateChange = options.onStateChange || null;
        this.progressiveEngineGetter = options.progressiveEngineGetter || null;
    }

    // =========================================================================
    // PART 1: CROSS-EFFECT CONFLICT & MUTEX ARBITRATION
    // =========================================================================

    acquireSeekLock(targetId, owner = 'pendulum') {
        if (!targetId) return;
        const key = String(targetId);
        if (!this._seekLocks.has(key)) {
            this._seekLocks.set(key, new Set());
        }
        this._seekLocks.get(key).add(owner);
    }

    releaseSeekLock(targetId, owner = 'pendulum') {
        if (!targetId) return;
        const key = String(targetId);
        const set = this._seekLocks.get(key);
        if (set) {
            set.delete(owner);
            if (set.size === 0) {
                this._seekLocks.delete(key);
                this._flushDeferredCellAction(key, 'interruption');
            }
        }
    }

    acquireInterruptionLock(targetId) {
        if (!targetId) return;
        this._interruptedCells.add(String(targetId));
    }

    releaseInterruptionLock(targetId) {
        if (!targetId) return;
        const key = String(targetId);
        if (this._interruptedCells.has(key)) {
            this._interruptedCells.delete(key);
            this._flushDeferredCellAction(key, 'pendulum');
        }
    }

    isCellInterrupted(targetId) {
        if (!targetId) return false;
        return this._interruptedCells.has(String(targetId));
    }

    isCellInPendulumLoop(targetId) {
        if (!targetId) return false;
        const set = this._seekLocks.get(String(targetId));
        return Boolean(set && set.has('pendulum'));
    }

    deferIfCellBusy(targetId, requester, actionFn) {
        if (!this.arbitrateSeekLocks || !targetId || typeof actionFn !== 'function') return false;
        const key = String(targetId);
        if (requester === 'interruption' && this.isCellInPendulumLoop(key)) {
            this._deferredCellActions.set(`${key}:interruption`, actionFn);
            return true;
        }
        if (requester === 'pendulum' && this.isCellInterrupted(key)) {
            this._deferredCellActions.set(`${key}:pendulum`, actionFn);
            return true;
        }
        return false;
    }

    _flushDeferredCellAction(targetId, requesterType) {
        const mapKey = `${targetId}:${requesterType}`;
        const fn = this._deferredCellActions.get(mapKey);
        if (fn) {
            this._deferredCellActions.delete(mapKey);
            try { fn(); } catch (e) {}
        }
    }

    clearSeekLocks(targetId = null) {
        if (targetId !== null && targetId !== undefined) {
            const key = String(targetId);
            this._seekLocks.delete(key);
            this._interruptedCells.delete(key);
            this._deferredCellActions.delete(`${key}:interruption`);
            this._deferredCellActions.delete(`${key}:pendulum`);
        } else {
            this._seekLocks.clear();
            this._interruptedCells.clear();
            this._deferredCellActions.clear();
        }
    }

    canSeek(targetId, requester = 'stutter') {
        if (!this.arbitrateSeekLocks || !targetId) return true;
        const key = String(targetId);
        if (this._interruptedCells.has(key)) {
            return false;
        }
        if (requester === 'pendulum') return true;
        const set = this._seekLocks.get(key);
        if (set && set.has('pendulum')) {
            return false;
        }
        return true;
    }

    recordIsochronicStepDown(stepHz = 0.5) {
        this._cumulativeIsoStepDown -= Math.abs(Number(stepHz) || 0.5);
    }

    setFractionationDropState(inDrop) {
        const wasInDrop = this._inFractionationDrop;
        this._inFractionationDrop = Boolean(inDrop);
        if (wasInDrop && !this._inFractionationDrop) {
            this.flushDeferredBlackoutActions();
        }
    }

    deferIfBlackout(key, actionFn) {
        if (this.gatekeepBlackout && this._inFractionationDrop) {
            if (key && typeof actionFn === 'function') {
                this._deferredBlackoutQueue.set(String(key), actionFn);
            }
            return true;
        }
        return false;
    }

    flushDeferredBlackoutActions() {
        if (this._deferredBlackoutQueue.size === 0) return;
        const actions = Array.from(this._deferredBlackoutQueue.values());
        this._deferredBlackoutQueue.clear();
        actions.forEach(fn => {
            try { fn(); } catch (e) {}
        });
    }

    updateBilateralState(active, panValue = 0) {
        this._bilateralActive = Boolean(active);
        this._bilateralPan = Math.max(-1, Math.min(1, Number(panValue) || 0));
    }

    selectCoordinatedSpotlightTarget(selections, currentTarget, layoutCells = []) {
        if (!Array.isArray(selections) || selections.length === 0) return null;
        // entries may be null for cells excluded from Foveal Focus (indices stay aligned with the layout cells)
        const eligible = selections.filter(Boolean);
        if (eligible.length === 0) return null;
        if (eligible.length === 1) return eligible[0];

        const candidates = selections
            .map((sel, idx) => ({ sel, idx, cell: layoutCells && layoutCells[idx] ? layoutCells[idx] : null }))
            .filter(item => item.sel && item.sel !== currentTarget);

        if (candidates.length === 0) return eligible[0];

        // Recently spotlighted cells (excluding the current one) are down-weighted so the focus explores the grid
        // instead of ping-ponging between two cells.
        if (!Array.isArray(this._spotlightHistory)) this._spotlightHistory = [];
        const recent = this._spotlightHistory;

        const alignToPacer = this.alignOcularFocus && this._bilateralActive;
        const targetX = 50 + (this._bilateralPan * 44);   // pan -1..+1 -> viewport x 6%..94%
        const cols = Math.max(1, Math.ceil(Math.sqrt(selections.length)));

        const weights = candidates.map(item => {
            let w = 1.0;
            if (alignToPacer) {
                let centerX = 50;
                if (item.cell && item.cell.x !== undefined && item.cell.w !== undefined) {
                    centerX = Number(item.cell.x) + (Number(item.cell.w) / 2);
                } else {
                    centerX = (((item.idx % cols) + 0.5) / cols) * 100;
                }
                const dist = Math.abs(centerX - targetX);
                // Soft horizontal bias toward the pacer (not a hard "nearest column wins", which pinned the focus
                // to one column whenever shifts landed at the same pacer phase or the pan was stale).
                w = 0.15 + Math.exp(-Math.pow(dist / 22, 2));
            }
            if (candidates.length > 1 && recent.includes(item.sel)) w *= 0.25;
            return w;
        });

        const total = weights.reduce((a, b) => a + b, 0);
        let r = Math.random() * total;
        let chosen = candidates[candidates.length - 1];
        for (let i = 0; i < candidates.length; i++) {
            r -= weights[i];
            if (r <= 0) { chosen = candidates[i]; break; }
        }

        if (currentTarget) {
            recent.push(currentTarget);
            while (recent.length > 2) recent.shift();
        }
        return chosen.sel;
    }

    getCoordinatedFovealBlur(baseBlur) {
        const b = Number(baseBlur) || 0;
        if (this.alignOcularFocus && this._bilateralActive && b > 2.5) {
            return Math.round((b * 0.75) * 10) / 10;
        }
        return b;
    }

    // =========================================================================
    // PART 2: EFFECT PRESET PLAYLISTS & STAGE SEQUENCER
    // =========================================================================

    startPlaylist(playlist, startStageIndex = 0) {
        if (typeof playlist === "string") {
            playlist = BUILT_IN_EFFECT_PLAYLISTS.find(p => p.id === playlist) || null;
        }
        if (!playlist || !Array.isArray(playlist.stages) || playlist.stages.length === 0) {
            return false;
        }
        this._clearTimers();
        this.activePlaylist = JSON.parse(JSON.stringify(playlist));
        this.transitionMode = this.activePlaylist.transitionMode === 'manual' ? 'manual' : 'timed';
        this.loopPlaylist = Boolean(this.activePlaylist.loopPlaylist);
        this.morphDurationSec = Math.max(0, Math.min(60, Number(this.activePlaylist.morphDurationSec ?? 8)));
        this.running = true;
        this.paused = false;
        this._cumulativeIsoStepDown = 0;

        const validIdx = Math.max(0, Math.min(this.activePlaylist.stages.length - 1, Number(startStageIndex) || 0));
        this._enterStage(validIdx, true);

        this._tickTimer = setInterval(() => {
            this._onTick();
        }, 250);

        this._emitState();
        return true;
    }

    stopPlaylist() {
        this._clearTimers();
        this.running = false;
        this.paused = false;
        this._isMorphing = false;
        this._morphProgress = 0;
        this._emitState();
    }

    pauseStageTimer() {
        if (!this.running || this.paused) return;
        this.paused = true;
        this._pausedElapsedMs = Math.max(0, performance.now() - this._stageStartTime);
        this._emitState();
    }

    resumeStageTimer() {
        if (!this.running || !this.paused) return;
        this.paused = false;
        this._stageStartTime = performance.now() - this._pausedElapsedMs;
        this._emitState();
    }

    togglePause() {
        if (!this.running) return;
        if (this.paused) {
            this.resumeStageTimer();
        } else {
            this.pauseStageTimer();
        }
    }

    setTransitionMode(mode) {
        this.transitionMode = mode === 'manual' ? 'manual' : 'timed';
        if (this.activePlaylist) {
            this.activePlaylist.transitionMode = this.transitionMode;
        }
        if (this.running && !this.paused) {
            this._stageStartTime = performance.now();
            this._pausedElapsedMs = 0;
        }
        this._emitState();
    }

    setLoopPlaylist(loop) {
        this.loopPlaylist = Boolean(loop);
        if (this.activePlaylist) {
            this.activePlaylist.loopPlaylist = this.loopPlaylist;
        }
        this._emitState();
    }

    setMorphDuration(sec) {
        this.morphDurationSec = Math.max(0, Math.min(60, Number(sec) || 0));
        if (this.activePlaylist) {
            this.activePlaylist.morphDurationSec = this.morphDurationSec;
        }
        this._emitState();
    }

    nextStage(fromTimer = false) {
        if (!this.running || !this.activePlaylist || !this.activePlaylist.stages.length) return false;
        const total = this.activePlaylist.stages.length;
        let nextIdx = this.currentStageIndex + 1;

        if (nextIdx >= total) {
            if (this.loopPlaylist || !fromTimer) {
                nextIdx = 0;
            } else {
                this.stopPlaylist();
                return false;
            }
        }
        this._enterStage(nextIdx, true);
        return true;
    }

    prevStage() {
        if (!this.running || !this.activePlaylist || !this.activePlaylist.stages.length) return false;
        const total = this.activePlaylist.stages.length;
        const prevIdx = (this.currentStageIndex - 1 + total) % total;
        this._enterStage(prevIdx, true);
        return true;
    }

    jumpToStage(stageIndex) {
        if (!this.activePlaylist || !this.activePlaylist.stages.length) return false;
        const idx = Math.max(0, Math.min(this.activePlaylist.stages.length - 1, Number(stageIndex) || 0));
        if (!this.running) {
            return this.startPlaylist(this.activePlaylist, idx);
        }
        this._enterStage(idx, true);
        return true;
    }

    _resolveStageDurationSec(stage) {
        if (!stage) return 60;
        if (stage.durationMin !== undefined && stage.durationMin !== null && !isNaN(Number(stage.durationMin)) && Number(stage.durationMin) > 0) {
            return Math.max(15, Math.round(Number(stage.durationMin) * 60));
        }
        return Math.max(5, Number(stage.durationSec) || 60);
    }

    _enterStage(stageIndex, allowMorph = true) {
        if (!this.activePlaylist || !this.activePlaylist.stages[stageIndex]) return;
        if (this._morphTimer) {
            clearInterval(this._morphTimer);
            this._morphTimer = null;
        }
        this._isMorphing = false;
        this._morphProgress = 0;
        this._cumulativeIsoStepDown = 0;

        this.currentStageIndex = stageIndex;
        const stage = this.activePlaylist.stages[stageIndex];
        const durationSec = this._resolveStageDurationSec(stage);
        this._stageDurationMs = durationSec * 1000;
        this._stageStartTime = performance.now();
        this._pausedElapsedMs = 0;

        const progEngine = typeof this.progressiveEngineGetter === 'function' ? this.progressiveEngineGetter() : null;
        const progRunning = Boolean(progEngine && progEngine.isRunning && progEngine.isRunning());

        const hasGlobalPreset = Boolean(stage.presetId && stage.presetId !== '__keep__');
        const fromState = (hasGlobalPreset && typeof this.onGetCurrentState === 'function') ? this.onGetCurrentState() : null;
        const targetState = (hasGlobalPreset && typeof this.onResolvePresetState === 'function') ? this.onResolvePresetState(stage.presetId) : null;

        const hasNewActivation = hasInactiveToActiveTransition(fromState, targetState);
        const shouldMorph = Boolean(
            hasGlobalPreset &&
            fromState &&
            targetState &&
            typeof this.onInterpolateState === 'function' &&
            (
                hasNewActivation ||
                progRunning ||
                (allowMorph && stage.morph !== false && this.morphDurationSec > 0)
            )
        );

        const effectiveMorphSec = this.morphDurationSec > 0
            ? this.morphDurationSec
            : (hasNewActivation ? 4 : 0);

        // 1. Apply Global Effect Preset (passing morphing + fromState so newly activated effects start at 0%)
        if (typeof this.onApplyPreset === 'function') {
            this.onApplyPreset(stage.presetId, stage, {
                morphing: shouldMorph,
                fromState,
                targetState,
                morphDurationSec: effectiveMorphSec
            });
        }

        // 2. Apply Jukebox Preset transition (passing morphDurationSec so inactive -> active Jukebox eases in from 0%)
        if (stage.jukeboxPresetId && stage.jukeboxPresetId !== '__keep__' && typeof this.onApplyJukeboxPreset === 'function') {
            try {
                this.onApplyJukeboxPreset(stage.jukeboxPresetId, stage, {
                    morphDurationSec: effectiveMorphSec || 4
                });
            } catch (e) {}
        }

        // 3. Apply Layout Per-Cell Effect Preset transition
        if (stage.cellPresetId && stage.cellPresetId !== '__keep__' && typeof this.onApplyCellPreset === 'function') {
            try {
                this.onApplyCellPreset(stage.cellPresetId, stage);
            } catch (e) {}
        }

        // 4. Apply Coyote 3.0 Preset & Stage Power Scaling transition
        if (typeof this.onApplyCoyotePreset === 'function' && ((stage.coyotePresetId && stage.coyotePresetId !== '__keep__') || stage.coyotePowerScalePct !== undefined)) {
            try {
                this.onApplyCoyotePreset(stage.coyotePresetId || '', stage, {
                    coyotePowerScalePct: stage.coyotePowerScalePct !== undefined ? Number(stage.coyotePowerScalePct) : 100,
                    morphDurationSec: effectiveMorphSec || 4
                });
            } catch (e) {}
        }

        // 4. Smoothly interpolate numeric parameters (including 0% -> target ease-in for newly activated effects)
        if (shouldMorph && fromState && targetState) {
            if (progRunning && typeof progEngine.rampBetweenStates === 'function') {
                const rampSec = this.transitionMode === 'timed' ? durationSec : Math.max(10, effectiveMorphSec || 15);
                progEngine.rampBetweenStates(fromState, targetState, rampSec);
            } else {
                const morphMs = Math.min(this._stageDurationMs * 0.85, Math.max(1500, effectiveMorphSec * 1000));
                if (morphMs >= 300) {
                    this._startMorphInterpolation(fromState, targetState, morphMs);
                }
            }
        }

        this._emitState();
    }

    _startMorphInterpolation(fromState, targetState, morphMs) {
        this._isMorphing = true;
        this._morphProgress = 0;
        let lastMorphTickTs = performance.now();
        let morphElapsedMs = 0;

        const initialBlend = EffectsOrchestratorLerpState(fromState, targetState, 0, this._cumulativeIsoStepDown);
        if (typeof this.onInterpolateState === 'function') {
            this.onInterpolateState(initialBlend, 0, targetState);
        }

        this._morphTimer = setInterval(() => {
            if (!this.running) {
                clearInterval(this._morphTimer);
                this._morphTimer = null;
                this._isMorphing = false;
                return;
            }
            const nowTs = performance.now();
            const dtMs = Math.max(0, nowTs - lastMorphTickTs);
            lastMorphTickTs = nowTs;
            if (this.paused) return;
            morphElapsedMs += dtMs;
            const rawT = Math.max(0, Math.min(1, morphElapsedMs / morphMs));
            const smoothT = 0.5 - 0.5 * Math.cos(rawT * Math.PI);
            this._morphProgress = rawT;

            const blended = EffectsOrchestratorLerpState(fromState, targetState, smoothT, this._cumulativeIsoStepDown);
            if (typeof this.onInterpolateState === 'function') {
                this.onInterpolateState(blended, smoothT, targetState);
            }

            if (rawT >= 1) {
                clearInterval(this._morphTimer);
                this._morphTimer = null;
                this._isMorphing = false;
                this._morphProgress = 1;
                this._emitState();
            }
        }, 120);
    }

    _onTick() {
        if (!this.running || !this.activePlaylist) return;

        if (this.transitionMode === 'timed' && !this.paused) {
            const elapsedMs = Math.max(0, performance.now() - this._stageStartTime);
            if (elapsedMs >= this._stageDurationMs) {
                this.nextStage(true);
                return;
            }
        }
        this._emitState();
    }

    getStatus() {
        if (!this.running || !this.activePlaylist || !this.activePlaylist.stages.length) {
            return {
                running: false,
                paused: false,
                playlistId: this.activePlaylist ? this.activePlaylist.id : null,
                playlistName: this.activePlaylist ? this.activePlaylist.name : '',
                transitionMode: this.transitionMode,
                loopPlaylist: this.loopPlaylist,
                morphDurationSec: this.morphDurationSec,
                currentStageIndex: 0,
                totalStages: this.activePlaylist ? this.activePlaylist.stages.length : 0,
                currentStage: null,
                nextStage: null,
                elapsedSec: 0,
                remainingSec: 0,
                progress: 0,
                isMorphing: false,
                morphProgress: 0
            };
        }

        const stages = this.activePlaylist.stages;
        const currentStage = stages[this.currentStageIndex] || stages[0];
        const nextIdx = (this.currentStageIndex + 1) < stages.length
            ? (this.currentStageIndex + 1)
            : (this.loopPlaylist ? 0 : null);
        const nextStage = nextIdx !== null ? stages[nextIdx] : null;

        const elapsedMs = this.paused
            ? this._pausedElapsedMs
            : Math.max(0, performance.now() - this._stageStartTime);
        const durationMs = Math.max(1000, this._stageDurationMs);
        const progress = this.transitionMode === 'timed'
            ? Math.max(0, Math.min(1, elapsedMs / durationMs))
            : 0;
        const remainingSec = this.transitionMode === 'timed'
            ? Math.max(0, Math.ceil((durationMs - elapsedMs) / 1000))
            : 0;

        const progEngine = typeof this.progressiveEngineGetter === 'function' ? this.progressiveEngineGetter() : null;
        const progRunning = Boolean(progEngine && progEngine.isRunning && progEngine.isRunning());
        const isMorphing = this._isMorphing || (progRunning && progEngine.progress < 1);
        const morphProgress = this._isMorphing ? this._morphProgress : (progRunning ? (progEngine.progress || 0) : 0);

        return {
            running: this.running,
            paused: this.paused,
            playlistId: this.activePlaylist.id,
            playlistName: this.activePlaylist.name,
            transitionMode: this.transitionMode,
            loopPlaylist: this.loopPlaylist,
            morphDurationSec: this.morphDurationSec,
            currentStageIndex: this.currentStageIndex,
            totalStages: stages.length,
            currentStage,
            nextStage,
            elapsedSec: Math.floor(elapsedMs / 1000),
            remainingSec,
            progress,
            isMorphing,
            morphProgress
        };
    }

    _emitState() {
        if (typeof this.onStateChange === 'function') {
            try {
                this.onStateChange(this.getStatus());
            } catch (e) {}
        }
    }

    _clearTimers() {
        if (this._tickTimer) {
            clearInterval(this._tickTimer);
            this._tickTimer = null;
        }
        if (this._morphTimer) {
            clearInterval(this._morphTimer);
            this._morphTimer = null;
        }
    }

    stop() {
        this.stopPlaylist();
        this.clearSeekLocks();
        this._deferredBlackoutQueue.clear();
        this._inFractionationDrop = false;
    }
}

/**
 * Helper that interpolates continuous numeric fields between two global effect state snapshots.
 * Whenever a visual effect (vignette, bilateral visual pacer, chromatic pulse, spotlight, subliminal)
 * or auditory element (isochronic pulse generator) transitions from inactive (active: false)
 * to active (active: true), its opacity/intensity/volume eases in from 0% (0.0) to the target value.
 */
export function EffectsOrchestratorLerpState(fromState, toState, t, isoStepDownOffset = 0) {
    const lerp = (a, b, factor) => {
        const numA = Number(a);
        const numB = Number(b);
        if (isNaN(numA) || isNaN(numB)) return b !== undefined ? b : a;
        return numA + (numB - numA) * factor;
    };

    const f = Math.max(0, Math.min(1, Number(t) || 0));
    const out = JSON.parse(JSON.stringify(toState || {}));

    if (toState?.harmonic) {
        const fromPeriod = fromState?.harmonic?.active ? (fromState.harmonic.period ?? 10) : (toState.harmonic.period ?? 10);
        const fromDepth = fromState?.harmonic?.active ? (fromState.harmonic.speed_depth ?? 0.2) : 0;
        out.harmonic.period = Math.round(lerp(fromPeriod, toState.harmonic.period ?? 10, f) * 10) / 10;
        out.harmonic.speed_depth = Math.round(lerp(fromDepth, toState.harmonic.speed_depth ?? 0.2, f) * 100) / 100;
    }
    if (toState?.vignette) {
        const wasVigActive = Boolean(fromState?.vignette?.active);
        const fromVigInt = (!wasVigActive && toState.vignette.active) ? 0 : (fromState?.vignette?.intensity ?? 0.5);
        const fromVigDur = wasVigActive ? (fromState?.vignette?.duration ?? 10) : (toState.vignette.duration ?? 10);
        const fromAperture = wasVigActive ? (fromState?.vignette?.aperture_pct ?? 35) : (toState.vignette.aperture_pct ?? 35);
        const fromAspect = wasVigActive ? (fromState?.vignette?.ellipse_aspect ?? 1.85) : (toState.vignette.ellipse_aspect ?? 1.85);
        const fromFeatherPct = fromState?.vignette?.oled_feather ? (fromState.vignette.oled_feather_pct ?? 6) : (toState.vignette.oled_feather_pct ?? 6);
        out.vignette.intensity = Math.round(lerp(fromVigInt, toState.vignette.intensity ?? 0.5, f) * 1000) / 1000;
        out.vignette.duration = Math.round(lerp(fromVigDur, toState.vignette.duration ?? 10, f) * 10) / 10;
        if (toState.vignette.aperture_pct !== undefined) {
            out.vignette.aperture_pct = Math.round(lerp(fromAperture, toState.vignette.aperture_pct, f));
        }
        if (toState.vignette.ellipse_aspect !== undefined) {
            out.vignette.ellipse_aspect = Math.round(lerp(fromAspect, toState.vignette.ellipse_aspect, f) * 100) / 100;
        }
        if (toState.vignette.oled_feather_pct !== undefined) {
            out.vignette.oled_feather_pct = Math.round(lerp(fromFeatherPct, toState.vignette.oled_feather_pct, f));
        }
    }
    if (toState?.spotlight) {
        const wasSpotActive = Boolean(fromState?.spotlight?.active);
        const fromBlur = (!wasSpotActive && toState.spotlight.active) ? 0 : (fromState?.spotlight?.blur ?? 4);
        const fromGray = (!wasSpotActive && toState.spotlight.active) ? 0 : (fromState?.spotlight?.gray ?? 75);
        const fromBright = (!wasSpotActive && toState.spotlight.active) ? 100 : (fromState?.spotlight?.brightness ?? 45);
        const fromInt = (!wasSpotActive && toState.spotlight.active) ? 0 : (fromState?.spotlight?.intensity ?? 0.7);
        out.spotlight.blur = Math.round(lerp(fromBlur, toState.spotlight.blur ?? 4, f) * 10) / 10;
        out.spotlight.gray = Math.round(lerp(fromGray, toState.spotlight.gray ?? 75, f));
        out.spotlight.brightness = Math.round(lerp(fromBright, toState.spotlight.brightness ?? 45, f));
        out.spotlight.intensity = Math.round(lerp(fromInt, toState.spotlight.intensity ?? 0.7, f) * 1000) / 1000;
    }
    if (toState?.isochronic) {
        const wasIsoActive = Boolean(fromState?.isochronic?.active);
        const fromHz = wasIsoActive ? (fromState?.isochronic?.pulse_hz ?? 8) : (toState.isochronic.pulse_hz ?? 8);
        const fromCarrier = wasIsoActive ? (fromState?.isochronic?.carrier_hz ?? 180) : (toState.isochronic.carrier_hz ?? 180);
        const fromVol = (!wasIsoActive && toState.isochronic.active) ? 0 : (fromState?.isochronic?.vol ?? 0.3);
        const fromNoiseVol = (!wasIsoActive && toState.isochronic.active) ? 0 : (fromState?.isochronic?.noise_vol ?? 0.25);
        const fromDepth = wasIsoActive ? (fromState?.isochronic?.depth ?? 0.8) : (toState.isochronic.depth ?? 0.8);
        const fromOrbitDepth = wasIsoActive ? (fromState?.isochronic?.orbit_depth ?? 0.85) : (toState.isochronic.orbit_depth ?? 0.85);
        const fromOrbitRate = wasIsoActive ? (fromState?.isochronic?.orbit_rate_hz ?? 0.10) : (toState.isochronic.orbit_rate_hz ?? 0.10);

        const rawHz = lerp(fromHz, toState.isochronic.pulse_hz ?? 8, f);
        const offsetHz = Number(isoStepDownOffset) || 0;
        const steppedHz = Math.max(Math.min(rawHz, 4.0), rawHz + offsetHz);
        out.isochronic.pulse_hz = Math.round(steppedHz * 10) / 10;
        out.isochronic.carrier_hz = Math.round(lerp(fromCarrier, toState.isochronic.carrier_hz ?? 180, f) * 10) / 10;
        out.isochronic.vol = Math.round(lerp(fromVol, toState.isochronic.vol ?? 0.3, f) * 1000) / 1000;
        out.isochronic.noise_vol = Math.round(lerp(fromNoiseVol, toState.isochronic.noise_vol ?? 0.25, f) * 1000) / 1000;
        out.isochronic.depth = Math.round(lerp(fromDepth, toState.isochronic.depth ?? 0.8, f) * 100) / 100;
        if (toState.isochronic.orbit_depth !== undefined) {
            out.isochronic.orbit_depth = Math.round(lerp(fromOrbitDepth, toState.isochronic.orbit_depth, f) * 100) / 100;
        }
        if (toState.isochronic.orbit_rate_hz !== undefined) {
            out.isochronic.orbit_rate_hz = Math.round(lerp(fromOrbitRate, toState.isochronic.orbit_rate_hz, f) * 100) / 100;
        }
    }
    if (toState?.bilateral) {
        const wasBilActive = Boolean(fromState?.bilateral?.active);
        const fromBilInt = (!wasBilActive && toState.bilateral.active) ? 0 : (fromState?.bilateral?.intensity ?? 0.65);
        const fromBilRate = wasBilActive ? (fromState?.bilateral?.rate_hz ?? 0.6) : (toState.bilateral.rate_hz ?? 0.6);
        const fromBilSpan = wasBilActive ? (fromState?.bilateral?.sweep_span ?? 0.88) : (toState.bilateral.sweep_span ?? 0.88);
        out.bilateral.intensity = Math.round(lerp(fromBilInt, toState.bilateral.intensity ?? 0.65, f) * 1000) / 1000;
        out.bilateral.rate_hz = Math.round(lerp(fromBilRate, toState.bilateral.rate_hz ?? 0.6, f) * 100) / 100;
        if (toState.bilateral.sweep_span !== undefined) {
            out.bilateral.sweep_span = Math.round(lerp(fromBilSpan, toState.bilateral.sweep_span, f) * 100) / 100;
        }
    }
    if (toState?.chromatic) {
        const wasChrActive = Boolean(fromState?.chromatic?.active);
        const fromChrInt = (!wasChrActive && toState.chromatic.active) ? 0 : (fromState?.chromatic?.intensity ?? 0.55);
        out.chromatic.intensity = Math.round(lerp(fromChrInt, toState.chromatic.intensity ?? 0.55, f) * 1000) / 1000;
    }
    if (toState?.subliminal) {
        const wasSubActive = Boolean(fromState?.subliminal?.active);
        const fromSubOp = (!wasSubActive && toState.subliminal.active) ? 0 : (fromState?.subliminal?.opacity ?? 0.28);
        out.subliminal.opacity = Math.round(lerp(fromSubOp, toState.subliminal.opacity ?? 0.28, f) * 1000) / 1000;
    }
    if (fromState?.volumes && toState?.volumes) {
        out.volumes.video_volume = Math.round(lerp(fromState.volumes.video_volume ?? 0.8, toState.volumes.video_volume ?? 0.8, f) * 100) / 100;
        out.volumes.soundbite_volume = Math.round(lerp(fromState.volumes.soundbite_volume ?? 0.3, toState.volumes.soundbite_volume ?? 0.3, f) * 100) / 100;
    }

    return out;
}
