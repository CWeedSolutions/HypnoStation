/**
 * CoyoteNeuralExplorer.js
 * 14-Dimensional Neural Sensation Explorer (iS) for DG-Lab Coyote 3.0.
 * Reuses FocStimGaussianProcess (14D), FocStimNeuralEnsemble (14D), and FocStimQualityDiversity (14D).
 *
 * Modes: 'explore' | 'frontier' | 'duel' | 'sweep' | 'browse_is' | 'smart'
 * Hotkeys: Space, 1/2, T, X, Enter, [/], D, Z
 * Persistence: localStorage 'coyote_neural_is_state_v1' + window.electronAPI.coyoteSaveNeuralState/Load/Reset
 */

import { FocStimGaussianProcess } from './FocStimGaussianProcess.js';
import { FocStimNeuralEnsemble } from './FocStimNeuralEnsemble.js';
import {
    computeQDAtlas,
    runSVGDParticles,
    clusterIslands,
    planGeodesicMorph,
    evalCatmullRomWaypoint,
    refineTopCandidatesWithGrad,
    generateRidgeSweepLine,
    scoreCandidateAcquisition
} from './FocStimQualityDiversity.js';
import {
    COYOTE_SENSATION_DIM,
    COYOTE_QD_TOTAL_CELLS,
    COYOTE_STARTER_PROTOTYPES,
    clamp01,
    sanitizeCoyoteCoordinate,
    getDefaultCoyoteCoordinate,
    coyoteCoordinateDistance,
    applyCoyoteLockedDimsToCoord,
    computeCoyotePerceptualDescriptor,
    decodeCoyoteCoordinateToReadableParams,
    decodeCoyoteCoordinateToSlices,
    summarizeCoyoteCoordinateComparison
} from './CoyoteSensationSpace.js';

export const COYOTE_NEURAL_STORAGE_KEY = 'coyote_neural_is_state_v1';

const RECOIL_DROP_STEPS = 15;
const RECOIL_WINDOW_MS = 1500;
const MAX_TRIALS = 220;
const MAX_PAIRS = 160;
const MAX_UNDO = 25;

export class CoyoteNeuralExplorer {
    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.D = COYOTE_SENSATION_DIM;
        this.active = false;
        this.mode = 'explore'; // 'explore' | 'frontier' | 'duel' | 'sweep' | 'browse_is' | 'smart'

        this.gp = new FocStimGaussianProcess({
            inputDim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor
        });
        this.ensemble = new FocStimNeuralEnsemble({
            inputDim: this.D,
            hiddenDim: 32,
            ensembleSize: 4,
            seed: 4242
        });

        this.trials = [];
        this.pairs = [];
        this.bookmarks = [];
        this.savedModes = [];
        this.undoStack = [];
        this.lockedDims = {};
        this.svgdParticles = [];
        this.qdAtlas = null;
        this.islands = [];

        this.currentU = getDefaultCoyoteCoordinate();
        this.candidateA = null;
        this.candidateB = null;
        this.activeDuelSlot = 'A';
        this.sweepLine = null;
        this.sweepPosition01 = 0.5;
        this.sweepRound = 1;
        this.browseIndex = 0;

        // Smart Mode geodesic state
        this._smartPath = null;
        this._smartProgress = 0;
        this._smartVelocity = new Array(this.D).fill(0);
        this._smartHistory = [];
        this.smartMorphSpeed = 0.55;

        // Recoil tracking
        this._powerHistory = []; // { ts, strength }
        this.recoilCount = 0;

        // Personalized 14D climax & edge-hold arcs
        this.climaxArcU = null;
        this.edgeHoldU = null;
        this.edgeHoldFreqHz = 20;

        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
        this._loaded = false;
        this._saveTimer = null;
        this._recentCoords = [];
    }

    async loadState() {
        let raw = null;
        try {
            if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.coyoteLoadNeuralState === 'function') {
                const res = await window.electronAPI.coyoteLoadNeuralState();
                if (res && res.ok && res.state) raw = res.state;
                else if (res && !res.ok && res.data) raw = res.data;
            }
        } catch (err) {
            void err;
        }
        if (!raw && typeof localStorage !== 'undefined') {
            try {
                const txt = localStorage.getItem(COYOTE_NEURAL_STORAGE_KEY);
                if (txt) raw = JSON.parse(txt);
            } catch (err) {
                void err;
            }
        }
        if (raw && typeof raw === 'object') {
            this.importState(raw);
        } else {
            this._recomputeSurrogates(false);
        }
        this._loaded = true;
        this._emitChange();
        return this.getSnapshot();
    }

    _scheduleSave() {
        if (this._saveTimer) clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.saveState();
        }, 350);
    }

    saveState() {
        const payload = this.exportState();
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(COYOTE_NEURAL_STORAGE_KEY, JSON.stringify(payload));
            }
        } catch (err) {
            void err;
        }
        try {
            if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.coyoteSaveNeuralState === 'function') {
                Promise.resolve(window.electronAPI.coyoteSaveNeuralState(payload)).catch(() => {});
            }
        } catch (err) {
            void err;
        }
        return payload;
    }

    async resetState() {
        this.trials = [];
        this.pairs = [];
        this.bookmarks = [];
        this.savedModes = [];
        this.undoStack = [];
        this.lockedDims = {};
        this.svgdParticles = [];
        this.qdAtlas = null;
        this.islands = [];
        this.currentU = getDefaultCoyoteCoordinate();
        this.climaxArcU = null;
        this.edgeHoldU = null;
        this.recoilCount = 0;
        this._powerHistory = [];
        this._recentCoords = [];
        this._recomputeSurrogates(false);
        try {
            if (typeof localStorage !== 'undefined') localStorage.removeItem(COYOTE_NEURAL_STORAGE_KEY);
        } catch (err) {
            void err;
        }
        try {
            if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.coyoteResetNeuralState === 'function') {
                await window.electronAPI.coyoteResetNeuralState();
            }
        } catch (err) {
            void err;
        }
        this._emitChange();
        return this.getSnapshot();
    }

    exportState() {
        return {
            version: 1,
            dim: this.D,
            mode: this.mode,
            currentU: sanitizeCoyoteCoordinate(this.currentU),
            trials: this.trials.slice(-MAX_TRIALS),
            pairs: this.pairs.slice(-MAX_PAIRS),
            bookmarks: this.bookmarks.slice(-64),
            savedModes: this.savedModes.slice(-32),
            lockedDims: { ...this.lockedDims },
            climaxArcU: this.climaxArcU ? sanitizeCoyoteCoordinate(this.climaxArcU) : null,
            edgeHoldU: this.edgeHoldU ? sanitizeCoyoteCoordinate(this.edgeHoldU) : null,
            recoilCount: this.recoilCount
        };
    }

    importState(raw) {
        if (!raw || typeof raw !== 'object') return false;
        if (Array.isArray(raw.trials)) {
            this.trials = raw.trials
                .filter(t => t && Array.isArray(t.u) && t.u.length === this.D)
                .slice(-MAX_TRIALS)
                .map(t => ({ ...t, u: sanitizeCoyoteCoordinate(t.u) }));
        }
        if (Array.isArray(raw.pairs)) {
            this.pairs = raw.pairs
                .filter(p => p && Array.isArray(p.uWin) && p.uWin.length === this.D && Array.isArray(p.uLose) && p.uLose.length === this.D)
                .slice(-MAX_PAIRS)
                .map(p => ({ ...p, uWin: sanitizeCoyoteCoordinate(p.uWin), uLose: sanitizeCoyoteCoordinate(p.uLose) }));
        }
        if (Array.isArray(raw.bookmarks)) {
            this.bookmarks = raw.bookmarks.filter(b => b && Array.isArray(b.u) && b.u.length === this.D).slice(-64);
        }
        if (Array.isArray(raw.savedModes)) {
            this.savedModes = raw.savedModes.filter(m => m && Array.isArray(m.u) && m.u.length === this.D).slice(-32);
        }
        if (raw.lockedDims && typeof raw.lockedDims === 'object') {
            this.lockedDims = { ...raw.lockedDims };
        }
        if (Array.isArray(raw.currentU) && raw.currentU.length === this.D) {
            this.currentU = sanitizeCoyoteCoordinate(raw.currentU);
        }
        if (Array.isArray(raw.climaxArcU) && raw.climaxArcU.length === this.D) {
            this.climaxArcU = sanitizeCoyoteCoordinate(raw.climaxArcU);
        }
        if (Array.isArray(raw.edgeHoldU) && raw.edgeHoldU.length === this.D) {
            this.edgeHoldU = sanitizeCoyoteCoordinate(raw.edgeHoldU);
        }
        if (typeof raw.mode === 'string') {
            this.mode = raw.mode;
        }
        this.recoilCount = Math.max(0, Number(raw.recoilCount) || 0);
        this._recomputeSurrogates(true);
        this._emitChange();
        return true;
    }

    setActive(active) {
        this.active = Boolean(active);
        if (this.active && !this._loaded) {
            this.loadState();
        }
        this._emitChange();
        return this.active;
    }

    setMode(mode) {
        const valid = ['explore', 'frontier', 'duel', 'sweep', 'browse_is', 'smart'];
        this.mode = valid.includes(mode) ? mode : 'explore';
        if (this.mode === 'duel') {
            this.prepareDuel();
        } else if (this.mode === 'sweep') {
            this.prepareSweep();
        } else if (this.mode === 'smart') {
            this._planNextSmartPath();
        } else if (this.mode === 'browse_is') {
            this.stepBrowse(0);
        }
        this._emitChange();
        return this.mode;
    }

    _pushUndo() {
        this.undoStack.push({
            trialsLen: this.trials.length,
            pairsLen: this.pairs.length,
            currentU: sanitizeCoyoteCoordinate(this.currentU)
        });
        if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    }

    undo() {
        if (this.undoStack.length === 0) return false;
        const prev = this.undoStack.pop();
        this.trials.length = Math.min(this.trials.length, prev.trialsLen);
        this.pairs.length = Math.min(this.pairs.length, prev.pairsLen);
        this.currentU = sanitizeCoyoteCoordinate(prev.currentU);
        this._recomputeSurrogates(false);
        this._scheduleSave();
        this._emitChange();
        return true;
    }

    _recomputeSurrogates(trainEnsemble = false) {
        if (this.trials.length > 0 || this.pairs.length > 0) {
            this.gp.fit(this.trials, this.pairs, { optimizeHyperparams: this.trials.length >= 6 });
            if (trainEnsemble && (this.trials.length >= 4 || this.pairs.length >= 4)) {
                this.ensemble.train(this.trials, this.pairs, { epochs: 12, maxSteps: 24 });
                this.gp.setPriorEnsemble(this.ensemble, 0.20);
            }
        }
        this.svgdParticles = runSVGDParticles(this.gp, this.svgdParticles, {
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            numParticles: 24,
            iters: 10,
            prototypes: COYOTE_STARTER_PROTOTYPES,
            trials: this.trials,
            pairs: this.pairs,
            lockedDims: this.lockedDims
        });
        this.qdAtlas = computeQDAtlas(this.gp, this.trials, this.svgdParticles, {
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            pairs: this.pairs
        });
        const cl = clusterIslands(
            this.svgdParticles,
            this.gp,
            this.qdAtlas.isThresholdTau,
            0.28,
            0.22,
            computeCoyotePerceptualDescriptor
        );
        this.islands = cl.islands || [];
    }

    recordTrial(u, reward = 0.6, opts = {}) {
        this._pushUndo();
        const cleanU = applyCoyoteLockedDimsToCoord(u, this.lockedDims);
        this.trials.push({
            id: `ct_${Date.now()}_${this.trials.length}`,
            u: cleanU,
            reward: Number(reward) || 0,
            aversion: clamp01(opts.aversion ?? 0),
            isRecoil: Boolean(opts.isRecoil),
            bookmarked: Boolean(opts.bookmarked),
            quickSkip: Boolean(opts.quickSkip),
            source: opts.source || this.mode,
            dwellSec: Number(opts.dwellSec) || 0,
            ts: Date.now()
        });
        if (this.trials.length > MAX_TRIALS) this.trials.shift();
        this._recentCoords.push(cleanU);
        if (this._recentCoords.length > 12) this._recentCoords.shift();
        this._recomputeSurrogates(this.trials.length % 5 === 0);
        this._scheduleSave();
        this._emitChange();
    }

    recordDuelChoice(choice) {
        if (!this.candidateA || !this.candidateB) return false;
        this._pushUndo();
        if (choice === 'A' || choice === 1 || choice === '1') {
            this.pairs.push({ uWin: this.candidateA, uLose: this.candidateB, weight: 1.0, isExplicitDuel: true, ts: Date.now() });
            this.currentU = sanitizeCoyoteCoordinate(this.candidateA);
        } else if (choice === 'B' || choice === 2 || choice === '2') {
            this.pairs.push({ uWin: this.candidateB, uLose: this.candidateA, weight: 1.0, isExplicitDuel: true, ts: Date.now() });
            this.currentU = sanitizeCoyoteCoordinate(this.candidateB);
        } else if (choice === 'tie' || choice === 'T') {
            this.pairs.push({ uWin: this.candidateA, uLose: this.candidateB, weight: 0.8, isTie: true, isExplicitDuel: true, ts: Date.now() });
        } else if (choice === 'dislike_both' || choice === 'X') {
            this.trials.push({ id: `ct_${Date.now()}_xa`, u: this.candidateA, reward: -0.5, aversion: 0.55, source: 'duel', ts: Date.now() });
            this.trials.push({ id: `ct_${Date.now()}_xb`, u: this.candidateB, reward: -0.5, aversion: 0.55, source: 'duel', ts: Date.now() });
        }
        if (this.pairs.length > MAX_PAIRS) this.pairs.shift();
        this._recomputeSurrogates(this.pairs.length % 4 === 0);
        this.prepareDuel();
        this._scheduleSave();
        this._emitChange();
        return true;
    }

    dislikeCurrent() {
        this.recordTrial(this.currentU, -0.65, { aversion: 0.70, source: this.mode });
        return this.nextCandidate();
    }

    bookmarkCurrent(label = '') {
        const cleanU = sanitizeCoyoteCoordinate(this.currentU);
        const desc = computeCoyotePerceptualDescriptor(cleanU);
        const entry = {
            id: `cbm_${Date.now()}`,
            label: label || desc.cellLabel,
            u: cleanU,
            cellLabel: desc.cellLabel,
            ts: Date.now()
        };
        this.bookmarks.push(entry);
        if (this.bookmarks.length > 64) this.bookmarks.shift();
        this.recordTrial(cleanU, 1.05, { bookmarked: true, aversion: 0, source: this.mode });
        return entry;
    }

    saveCurrentMode(name = '') {
        const cleanU = sanitizeCoyoteCoordinate(this.currentU);
        const desc = computeCoyotePerceptualDescriptor(cleanU);
        const modeObj = {
            id: `cmode_${Date.now()}`,
            name: String(name || '').trim() || `${desc.cellLabel} #${this.savedModes.length + 1}`,
            u: cleanU,
            params: decodeCoyoteCoordinateToReadableParams(cleanU),
            cellLabel: desc.cellLabel,
            ts: Date.now()
        };
        this.savedModes.push(modeObj);
        if (this.savedModes.length > 32) this.savedModes.shift();
        this._scheduleSave();
        this._emitChange();
        return modeObj;
    }

    deleteSavedMode(id) {
        this.savedModes = this.savedModes.filter(m => m.id !== id);
        this._scheduleSave();
        this._emitChange();
    }

    selectSavedMode(id) {
        const found = this.savedModes.find(m => m.id === id);
        if (!found) return false;
        this.currentU = sanitizeCoyoteCoordinate(found.u);
        this._emitChange();
        return true;
    }

    toggleLockDim(dimIdx) {
        const d = Number(dimIdx);
        if (!Number.isInteger(d) || d < 0 || d >= this.D) return;
        if (this.lockedDims[d] !== undefined) {
            delete this.lockedDims[d];
        } else {
            this.lockedDims[d] = clamp01(this.currentU[d]);
        }
        this._scheduleSave();
        this._emitChange();
    }

    /**
     * Target-slider recoil detection: downward drop >= 15 steps within <= 1.5 s.
     */
    observeTargetStrength(strengthA, nowMs = Date.now()) {
        const s = Number(strengthA) || 0;
        this._powerHistory.push({ ts: nowMs, strength: s });
        const cutoff = nowMs - RECOIL_WINDOW_MS;
        while (this._powerHistory.length > 0 && this._powerHistory[0].ts < cutoff) {
            this._powerHistory.shift();
        }
        if (this._powerHistory.length < 2) return false;
        let maxRecent = s;
        for (let i = 0; i < this._powerHistory.length; i++) {
            if (this._powerHistory[i].strength > maxRecent) maxRecent = this._powerHistory[i].strength;
        }
        if (maxRecent - s >= RECOIL_DROP_STEPS) {
            this._powerHistory = [{ ts: nowMs, strength: s }];
            this.recoilCount += 1;
            if (this.active) {
                this.recordTrial(this.currentU, -0.85, { aversion: 0.92, isRecoil: true, source: 'recoil' });
            }
            return true;
        }
        return false;
    }

    nextCandidate() {
        const strat = this.mode === 'frontier' ? 'frontier' : 'qd_logei';
        const seeds = [
            ...COYOTE_STARTER_PROTOTYPES.map(p => p.u),
            ...this.svgdParticles.slice(0, 8),
            this.currentU.map(v => clamp01(v + (Math.random() - 0.5) * 0.25))
        ];
        const ctx = {
            strategy: strat,
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            visitCounts: this.qdAtlas?.visitCounts,
            recentCoords: this._recentCoords,
            lockedDims: this.lockedDims,
            fBest: this.qdAtlas?.isThresholdTau ?? 0.55
        };
        const refined = refineTopCandidatesWithGrad(this.gp, seeds, ctx, {
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            steps: 8,
            lockedDims: this.lockedDims
        });
        this.currentU = refined ? sanitizeCoyoteCoordinate(refined.u) : getDefaultCoyoteCoordinate();
        this._emitChange();
        return this.currentU;
    }

    prepareDuel() {
        const a = sanitizeCoyoteCoordinate(this.currentU);
        const seeds = [
            ...COYOTE_STARTER_PROTOTYPES.map(p => p.u),
            ...this.svgdParticles.slice(0, 6)
        ].filter(u => coyoteCoordinateDistance(a, u) >= 0.14);
        const picked = seeds.length > 0
            ? seeds[Math.floor(Math.random() * seeds.length)]
            : a.map((v, d) => clamp01(d % 2 === 0 ? v + 0.2 : v - 0.2));
        this.candidateA = a;
        this.candidateB = applyCoyoteLockedDimsToCoord(picked, this.lockedDims);
        this.activeDuelSlot = 'A';
        return {
            candidateA: this.candidateA,
            candidateB: this.candidateB,
            comparison: summarizeCoyoteCoordinateComparison(this.candidateA, this.candidateB)
        };
    }

    setActiveDuelSlot(slot) {
        this.activeDuelSlot = slot === 'B' ? 'B' : 'A';
        if (this.activeDuelSlot === 'A' && this.candidateA) this.currentU = sanitizeCoyoteCoordinate(this.candidateA);
        if (this.activeDuelSlot === 'B' && this.candidateB) this.currentU = sanitizeCoyoteCoordinate(this.candidateB);
        this._emitChange();
    }

    prepareSweep(lineType = 'auto') {
        this.sweepLine = generateRidgeSweepLine(this.gp, {
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            trials: this.trials,
            pairs: this.pairs,
            svgdParticles: this.svgdParticles,
            qdAtlas: this.qdAtlas,
            prototypes: COYOTE_STARTER_PROTOTYPES,
            lockedDims: this.lockedDims,
            round: this.sweepRound,
            lineType,
            anchorU: this.currentU
        });
        this.sweepRound += 1;
        this.setSweepPosition(0.5);
        return this.sweepLine;
    }

    setSweepPosition(pos01) {
        this.sweepPosition01 = clamp01(pos01);
        if (this.sweepLine && Array.isArray(this.sweepLine.waypoints)) {
            const u = evalCatmullRomWaypoint(this.sweepLine.waypoints, this.sweepPosition01, this.D);
            if (u) this.currentU = applyCoyoteLockedDimsToCoord(u, this.lockedDims);
        }
        this._emitChange();
        return this.currentU;
    }

    lockSweepPeak() {
        this.bookmarkCurrent('Sweep Peak');
        this.prepareSweep();
    }

    stepBrowse(delta = 1) {
        const pool = (this.qdAtlas?.elites && this.qdAtlas.elites.length > 0)
            ? this.qdAtlas.elites.map(e => e.u)
            : COYOTE_STARTER_PROTOTYPES.map(p => p.u);
        if (pool.length === 0) return this.currentU;
        this.browseIndex = (this.browseIndex + delta + pool.length) % pool.length;
        this.currentU = sanitizeCoyoteCoordinate(pool[this.browseIndex]);
        this._emitChange();
        return this.currentU;
    }

    _planNextSmartPath() {
        const targets = this.svgdParticles.length > 0
            ? this.svgdParticles
            : COYOTE_STARTER_PROTOTYPES.map(p => p.u);
        this._smartPath = planGeodesicMorph(this.gp, this.currentU, targets, {
            dim: this.D,
            descriptorFn: computeCoyotePerceptualDescriptor,
            lockedDims: this.lockedDims,
            recentCoords: this._recentCoords,
            steps: 8
        });
        this._smartProgress = 0;
    }

    /**
     * Synthesizes a 100ms Coyote frame from the active 14D coordinate (advancing Smart Mode if active).
     */
    synthesizeFrame(ctx = {}) {
        if (this.mode === 'smart') {
            if (!this._smartPath || this._smartProgress >= 1.0) {
                this._planNextSmartPath();
            }
            const dt = Math.max(0.02, Math.min(0.25, Number(ctx.dtSec ?? 0.1)));
            this._smartProgress = Math.min(1.0, this._smartProgress + dt * this.smartMorphSpeed * 0.18);
            const u = evalCatmullRomWaypoint(this._smartPath?.waypoints, this._smartProgress, this.D);
            if (u) this.currentU = applyCoyoteLockedDimsToCoord(u, this.lockedDims);
        }

        let uEval = this.currentU;
        // Personalized 14D Climax Arc & 20 Hz Edge Hold integration
        if (ctx.edgeHoldActive) {
            const base = this.edgeHoldU || this.currentU;
            uEval = [...base];
            uEval[0] = Math.log(this.edgeHoldFreqHz / 8) / Math.log(95 / 8); // pin to 20 Hz
            uEval[1] = 0.08;
        } else if (ctx.climaxActive && this.climaxArcU) {
            const blend = clamp01(ctx.climaxProgress01 ?? 0.5);
            uEval = this.currentU.map((v, d) => v * (1 - blend) + this.climaxArcU[d] * blend);
        }

        return decodeCoyoteCoordinateToSlices(uEval, ctx);
    }

    saveClimaxArcFromCurrent() {
        this.climaxArcU = sanitizeCoyoteCoordinate(this.currentU);
        this._scheduleSave();
        this._emitChange();
        return this.climaxArcU;
    }

    saveEdgeHoldFromCurrent() {
        this.edgeHoldU = sanitizeCoyoteCoordinate(this.currentU);
        this._scheduleSave();
        this._emitChange();
        return this.edgeHoldU;
    }

    /**
     * Hotkey handler: Space, 1/2, T, X, Enter, [/], D, Z
     */
    handleHotkey(key) {
        const k = String(key || '');
        if (k === ' ' || k === 'Space') {
            if (this.mode === 'duel') this.setActiveDuelSlot(this.activeDuelSlot === 'A' ? 'B' : 'A');
            else this.nextCandidate();
            return true;
        }
        if (k === '1') { return this.recordDuelChoice('A'); }
        if (k === '2') { return this.recordDuelChoice('B'); }
        if (k === 't' || k === 'T') { return this.recordDuelChoice('tie'); }
        if (k === 'x' || k === 'X') { return this.recordDuelChoice('dislike_both'); }
        if (k === 'Enter') {
            if (this.mode === 'sweep') this.lockSweepPeak();
            else this.bookmarkCurrent();
            return true;
        }
        if (k === '[') {
            if (this.mode === 'sweep') this.setSweepPosition(this.sweepPosition01 - 0.06);
            else this.stepBrowse(-1);
            return true;
        }
        if (k === ']') {
            if (this.mode === 'sweep') this.setSweepPosition(this.sweepPosition01 + 0.06);
            else this.stepBrowse(1);
            return true;
        }
        if (k === 'd' || k === 'D') { this.dislikeCurrent(); return true; }
        if (k === 'z' || k === 'Z') { return this.undo(); }
        return false;
    }

    /**
     * Lightweight 2D PCA contour map projection (power iteration over top 2 PCs).
     */
    getProjection2D(gridSize = 18) {
        const pts = this.trials.length >= 3
            ? this.trials.map(t => t.u)
            : COYOTE_STARTER_PROTOTYPES.map(p => p.u);
        const n = pts.length;
        const D = this.D;
        const mean = new Float64Array(D);
        for (let i = 0; i < n; i++) {
            for (let d = 0; d < D; d++) mean[d] += pts[i][d];
        }
        for (let d = 0; d < D; d++) mean[d] /= n;

        const powerIter = (ortho = null) => {
            const v = new Float64Array(D);
            for (let d = 0; d < D; d++) v[d] = ortho ? (d % 2 === 0 ? -0.3 : 0.7) : (d % 2 === 0 ? 0.7 : 0.3);
            for (let it = 0; it < 12; it++) {
                const w = new Float64Array(D);
                for (let i = 0; i < n; i++) {
                    let dot = 0;
                    for (let d = 0; d < D; d++) dot += (pts[i][d] - mean[d]) * v[d];
                    for (let d = 0; d < D; d++) w[d] += (pts[i][d] - mean[d]) * dot;
                }
                if (ortho) {
                    let p = 0;
                    for (let d = 0; d < D; d++) p += w[d] * ortho[d];
                    for (let d = 0; d < D; d++) w[d] -= p * ortho[d];
                }
                let norm = 0;
                for (let d = 0; d < D; d++) norm += w[d] * w[d];
                norm = Math.sqrt(norm) || 1;
                for (let d = 0; d < D; d++) v[d] = w[d] / norm;
            }
            return v;
        };
        const pc1 = powerIter(null);
        const pc2 = powerIter(pc1);

        const project = (u) => {
            let x = 0;
            let y = 0;
            for (let d = 0; d < D; d++) {
                const df = clamp01(u[d]) - mean[d];
                x += df * pc1[d];
                y += df * pc2[d];
            }
            return { x, y };
        };

        const g = Math.max(8, Math.min(28, Number(gridSize) || 18));
        const grid = [];
        for (let iy = 0; iy < g; iy++) {
            const py = ((iy / (g - 1)) * 2 - 1) * 1.1;
            const row = [];
            for (let ix = 0; ix < g; ix++) {
                const px = ((ix / (g - 1)) * 2 - 1) * 1.1;
                const u = new Array(D);
                for (let d = 0; d < D; d++) u[d] = clamp01(mean[d] + px * pc1[d] + py * pc2[d]);
                const pr = this.gp.predict(u);
                row.push({ mu: Number(pr.muMean.toFixed(3)), std: Number(pr.muStd.toFixed(3)), pBad: Number((pr.pBadUcb ?? pr.pBadMean).toFixed(3)) });
            }
            grid.push(row);
        }

        return {
            gridSize: g,
            grid,
            current: project(this.currentU),
            trials: this.trials.map(t => ({ ...project(t.u), reward: t.reward, bookmarked: Boolean(t.bookmarked), isRecoil: Boolean(t.isRecoil) })),
            bookmarks: this.bookmarks.map(b => ({ ...project(b.u), label: b.label }))
        };
    }

    getSnapshot() {
        const desc = computeCoyotePerceptualDescriptor(this.currentU);
        const params = decodeCoyoteCoordinateToReadableParams(this.currentU);
        const pred = this.gp.predict(this.currentU);
        return {
            active: this.active,
            mode: this.mode,
            dim: this.D,
            currentU: sanitizeCoyoteCoordinate(this.currentU),
            params,
            cellLabel: desc.cellLabel,
            cellIdx: desc.cellIdx,
            prediction: {
                muMean: Number(pred.muMean.toFixed(3)),
                muStd: Number(pred.muStd.toFixed(3)),
                pBadMean: Number(pred.pBadMean.toFixed(3)),
                pBadUcb: Number((pred.pBadUcb ?? pred.pBadMean).toFixed(3))
            },
            trialCount: this.trials.length,
            pairCount: this.pairs.length,
            bookmarkCount: this.bookmarks.length,
            savedModes: this.savedModes,
            qdCoverage: this.qdAtlas?.coverageCount || 0,
            qdTotalCells: COYOTE_QD_TOTAL_CELLS,
            islandCount: this.islands.length,
            recoilCount: this.recoilCount,
            lockedDims: { ...this.lockedDims },
            activeDuelSlot: this.activeDuelSlot,
            duelComparison: (this.candidateA && this.candidateB)
                ? summarizeCoyoteCoordinateComparison(this.candidateA, this.candidateB)
                : null,
            sweepPosition01: this.sweepPosition01,
            hasClimaxArc: Boolean(this.climaxArcU),
            hasEdgeHold: Boolean(this.edgeHoldU)
        };
    }

    _emitChange() {
        if (this.onStateChange) {
            try {
                this.onStateChange(this.getSnapshot());
            } catch (err) {
                void err;
            }
        }
    }
}

export default CoyoteNeuralExplorer;
