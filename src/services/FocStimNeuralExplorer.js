/**
 * FocStimNeuralExplorer.js
 * Stateful controller for Ideal Sensation Space (iS) exploration & Smart Mode morphing:
 *   - Manages modes: 'off' | 'explore' | 'smart'
 *   - Disambiguates physical rotary knob short-click (next X) vs double-click (Sweet-Spot Bookmark)
 *   - Tracks built-in fast downward knob recoils (even when session telemetry is off)
 *   - Computes composite trial rewards and runs off-thread Deep Ensemble updates
 *   - Drives 10 Hz Repulsive Langevin Smart Mode surfing on the learned iS manifold
 */

import { FocStimGaussianProcess } from './FocStimGaussianProcess.js';
import { FocStimNeuralEnsemble } from './FocStimNeuralEnsemble.js';
import {
    computeQDAtlas,
    computeBaldDuelInfoGain,
    createEmptyTransitionModel,
    generateRidgeSweepLine,
    getNicheSustainability,
    rebuildTransitionModelFromTrials,
    recordNicheSustainability,
    recordTransitionOutcome,
    refineTopCandidatesWithGrad,
    runSVGDParticles,
    clusterIslands,
    planGeodesicMorph,
    evalCatmullRomWaypoint,
    sanitizeTransitionModel,
    scoreCandidateAcquisition,
    scoreTransitionSynergy
} from './FocStimQualityDiversity.js';
import {
    SENSATION_SPACE_DIM,
    applyLockedDimsToCoord,
    clamp01,
    coordinateDistance,
    computePerceptualDescriptor,
    decodeCoordinateToReadableParams,
    decodeCoordinateToVoices,
    encodeReadableParamsToCoordinate,
    extractDuelPseudoTrials,
    getBuiltInModePrototypes,
    getDefaultCoordinate,
    projectCoordinateAboveStingFloor,
    reconstructCoordinateFromTelemetrySnapshot,
    reconstructPairsFromFeelLabRounds,
    reconstructSessionTrainingData,
    sampleCandidatePoolFlat,
    sanitizeCoordinate,
    summarizeCoordinateComparison,
    synthesizeNicheSeedCoordinate
} from './FocStimSensationSpace.js';
import { computeSlopePerMin } from './FocStimSessionTelemetry.js';
import { FEEL_LAB_MATCHUPS } from './FocStimLabPresets.js';

const LOCAL_STORAGE_KEY = 'focstim_neural_is_state_v1';
const DOUBLE_CLICK_WINDOW_MS = 380;
const LONG_PRESS_IGNORE_MS = 900;
const MAX_TRIALS_STORED = 2500;
const MAX_HISTORY_RING = 45;
const MAX_BROWSE_HISTORY = 24;
const MAX_SAVED_MODES = 64;
const MAX_UNDO_HISTORY = 16;
const LOCK_DIM_GROUPS = Object.freeze({
    v0: [0, 1, 2, 3, 4, 5, 22],
    v1: [6, 7, 8, 9, 10, 11, 21],
    v2: [12, 13, 14, 15],
    field: [16, 17, 18, 19, 20, 23, 24],
    anatomy: [4, 10, 15, 20]
});
const yieldToMain = () => new Promise(resolve => setTimeout(resolve, 0));

function describeSavedModeCoordinate(u, options = {}) {
    const cleanU = sanitizeCoordinate(u);
    const p = decodeCoordinateToReadableParams(cleanU);
    const region = (p.motionDepth || 0) >= 0.35
        ? '3P Wave'
        : (p.v0.focus >= 0.68 ? 'Glans' : (p.v0.focus <= 0.32 ? 'Root' : 'Mid'));
    const source = String(options.source || 'browse_is');
    const idx = Math.max(1, Number(options.index) || 1);
    const prefix = options.autoFromSweetSpot
        ? `Sweet Spot #${idx}`
        : (source === 'browse_is' ? `iS Mode #${idx}` : `Custom iS #${idx}`);
    const customName = typeof options.name === 'string' ? options.name.trim() : '';
    const name = customName || `${prefix} (${region} ${p.v0.fc}Hz)`;
    const shortRaw = customName || `${prefix} ${region}`;
    const badge = `★ ${shortRaw.length > 20 ? (shortRaw.slice(0, 19) + '…') : shortRaw}`;
    const parts = [`V0 ${p.v0.fc}Hz @ ${p.v0.fp}/s`];
    if (p.v1.amp > 0) parts.push(`V1 ${p.v1.fc}Hz (${Math.round(p.v1.amp * 100)}%)`);
    if (p.v2.amp > 0) parts.push(`V2 ${p.v2.fc}Hz (${Math.round(p.v2.amp * 100)}%)`);
    if ((p.motionDepth || 0) >= 0.10) parts.push(`3P LFO ${Math.round(p.motionDepth * 100)}%`);
    else parts.push(`${Math.round(p.v0.focus * 100)}% Tip`);
    return {
        name,
        badge,
        summary: parts.join(' • '),
        v0Fp: p.v0.fp
    };
}

/**
 * Recursively unwraps Vue 3 Proxy wrappers (or any non-cloneable reactive objects) into plain
 * structured-clone-safe objects/arrays while preserving TypedArrays for zero-copy transfer.
 */
function stripProxiesForWorker(val) {
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t !== 'object') return val;
    if (ArrayBuffer.isView(val)) return val;
    if (Array.isArray(val)) {
        const len = val.length;
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
            const item = val[i];
            out[i] = (item && typeof item === 'object') ? stripProxiesForWorker(item) : item;
        }
        return out;
    }
    const out = {};
    for (const k of Object.keys(val)) {
        const v = val[k];
        out[k] = (v && typeof v === 'object') ? stripProxiesForWorker(v) : v;
    }
    return out;
}

export function computeTrialReward(point, endReason = 'click') {
    const dwellSec = Math.max(0, Number(point?.dwellSec) || 0);
    const bookmarked = Boolean(point?.bookmarked);
    const recoilCount = Math.max(0, Number(point?.recoilCount) || 0);
    const edgeCount = Math.max(0, Number(point?.edgeCount) || 0);
    const clampedFrac = Math.max(0, Math.min(1, Number(point?.clampedFrac) || 0));

    const rDwell = Math.min(1.22, Math.log1p(Math.min(480, dwellSec) / 30) / Math.log1p(240 / 30));
    let reward = rDwell;
    let aversion = 0.0;

    const isRightCensoredPositive = (endReason === 'edge' || endReason === 'summit' || endReason === 'disarm_good');
    const isQuickSkip = (dwellSec < 15 && endReason === 'click' && !bookmarked && edgeCount === 0 && !isRightCensoredPositive);
    if (isQuickSkip) {
        reward -= 0.65 * (1.0 - dwellSec / 15.0);
        // Normal quick-clicks indicate low interest, NOT a pain recoil — reserve high aversion (>=0.85) for real recoils
        aversion = dwellSec < 5.0 ? 0.30 : 0.15;
    }

    if (edgeCount > 0) {
        reward += Math.min(0.9, 0.55 + (edgeCount - 1) * 0.20);
    }
    if (bookmarked) {
        reward += 0.85;
        aversion = 0.0;
    }
    if (recoilCount > 0) {
        reward -= Math.min(2.0, 1.20 * recoilCount);
        aversion = 1.0;
    }

    const potPts = Array.isArray(point?.knobSamples) ? point.knobSamples : [];
    let potSlope = null;
    if (dwellSec >= 25 && potPts.length >= 4) {
        const slope = computeSlopePerMin(potPts);
        if (slope !== null) {
            potSlope = Number(slope.toFixed(2));
            if (slope > 3.0) {
                reward -= Math.min(0.35, (slope - 3.0) * 0.04);
            } else if (!isQuickSkip && dwellSec >= 120 && slope >= -1.5 && slope <= 0.8 && recoilCount === 0) {
                reward += Math.min(0.28, ((dwellSec - 90) / 300) * 0.28);
            }
        }
    }

    reward -= 0.35 * clampedFrac;

    return {
        reward: Number(Math.max(-1.5, Math.min(2.0, reward)).toFixed(4)),
        aversion: Number(Math.max(0.0, Math.min(1.0, aversion)).toFixed(3)),
        potSlope,
        isRecoil: recoilCount > 0,
        quickSkip: isQuickSkip && recoilCount === 0
    };
}

const PHI_HALF = 0.309016994375; // half of 1/phi (~0.618034) so round-trip 2*N shifts by golden-ratio phase

function computeIncommensurateSweepDuration(durSec, breathPeriodSec) {
    if (!Number.isFinite(breathPeriodSec) || breathPeriodSec <= 0.5) return durSec;
    const N = durSec / breathPeriodSec;
    const k = Math.floor(N);
    const minN = Math.max(0.55, 0.70 * N);
    const cands = [k - PHI_HALF, k + PHI_HALF, k + (1 - PHI_HALF), k + 1 + PHI_HALF]
        .filter(v => v >= minN);
    if (cands.length === 0) return durSec;
    let bestN = cands[0];
    let bestErr = Math.abs(bestN - N);
    for (let i = 1; i < cands.length; i++) {
        const err = Math.abs(cands[i] - N);
        if (err < bestErr) {
            bestErr = err;
            bestN = cands[i];
        }
    }
    return bestN * breathPeriodSec;
}

export class FocStimNeuralExplorer {
    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this._storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        this._electronAPI = options.electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null);
        this._useWorker = options.useWorker !== undefined ? Boolean(options.useWorker) : (typeof Worker !== 'undefined');

        this.mode = 'off'; // 'off' | 'explore' | 'frontier' | 'duel' | 'sweep' | 'browse_is' | 'smart'
        this.trials = [];
        this.duelPairs = [];
        this.feelLabPairs = [];
        this.implicitPairs = [];
        this.transitionModel = createEmptyTransitionModel();
        this.savedModes = [];
        this.activeSavedModeId = null;
        this._savedModeEditU = null;
        this._browseHistoryRing = [];
        this._browseCursor = -1;
        this.gp = new FocStimGaussianProcess();
        this.ensemble = new FocStimNeuralEnsemble();
        this.prototypes = getBuiltInModePrototypes();

        // Tuning parameters
        this.config = {
            strategy: 'qd_logei',       // 'qd_logei' | 'straddle' | 'thompson' | 'ucb'
            beta: 1.25,                 // exploration balance
            maxAversion: 0.28,
            morphSpeed: 0.55,           // Smart Mode geodesic / Langevin speed
            repulsion: 0.75,            // Smart Mode anti-habituation repulsion
            temperature: 0.045,         // Smart Mode stochastic exploration
            xfSec: 1.5,                 // discrete click crossfade duration (s)
            allowEarlySmartPreview: false,
            lockedDims: {},             // { [dimIdx]: pinnedValue01 }
            useNeuralClimax: true,      // Native 25D iS Edge Hold & Climax Arc when Neural iS is active
            useSmartPacing: true,       // Contrast choreography & per-niche sustainability pacing in Smart Mode
            sweepDurationSec: 60,       // 1D Ridge Sweep nominal pass duration (6..600s)
            sweepBreathMode: 'crest_hold' // 'crest_hold' | 'phase_slip'
        };

        this.xfSeq = 0;
        this.activePoint = null;
        this._prevSessionTrial = null;
        this.smartState = {
            x: getDefaultCoordinate(),
            v: new Array(SENSATION_SPACE_DIM).fill(0),
            historyRing: [],
            lastHistoryPushMs: 0,
            lastStepMs: 0,
            muMean: 0,
            muStd: 0,
            pBadMean: 0,
            geodesic: null,
            geodesicBridgeMode: 'geodesic',
            geodesicPending: false,
            nextGeodesicAtMs: 0,
            lastGeodesicContrast: 0,
            lastIslandAnchorU: null,
            lastIslandArrivedMs: 0,
            lastIslandFeedbackLogged: false,
            pacingMult: 1.0,
            curSustainability: 0.50,
            curSustObservations: 0,
            islandDwellUntilMs: 0,
            pendingTransitionFromU: null,
            lastIslandDestU: null,
            recentTargetCells: [],
            recentTargetCoords: []
        };
        this.sweepState = {
            waypoints: null,
            lineType: 'gp_ray',
            preview: [],
            summaryA: '',
            summaryB: '',
            diffSummary: '',
            s: 0.5,
            dir: 1,
            autoPlay: true,
            paused: false,
            durationSec: 60,
            effectiveDurationSec: 60,
            breathMode: 'crest_hold',
            breathPhaseState: 'gliding',
            _lastBreathWave: null,
            _breathOscUntilMs: 0,
            lastTickMs: 0,
            round: 0,
            stampedCount: 0,
            manualOverrideU: null,
            _discreteState: null
        };

        this.qdAtlas = null;
        this.svgdParticles = [];
        this.ardRelevance = [];
        this.contourMap = null;
        this.gpuInfo = { available: false, backend: 'cpu', name: 'CPU Worker' };
        this.labPrior = null;
        this.projection2D = { points: [], current: null, trail: [] };
        this.lastTrainStats = { epochs: 0, trialCount: 0, pairCount: 0, loss: 0, durationMs: 0 };
        this.lastEventMessage = '';
        this._loaded = false;
        this._busyTraining = false;
        this._clickInFlight = false;
        this._duelInFlight = false;
        this._sweepInFlight = false;
        this._modeEpoch = 0;
        this.duelState = {
            uA: null,
            uB: null,
            activeSlot: 'A',
            round: 0,
            championStreak: 0,
            heardA: true,
            heardB: false,
            lessSting: false,
            predA: null,
            predB: null,
            baldGain: 0,
            summaryA: '',
            summaryB: '',
            diffSummary: '',
            slotStartedAtMs: 0,
            refineAnchorU: null,
            refineLabel: '',
            refineRadius: 0.14
        };
        this._undoStack = [];
        this._lastKnownArmed = false;
        this._dwellPaused = false;
        this._inEdgeHoldFrame = false;
        this._climaxAnchorPeakU = null;
        this._readinessDirty = true;
        this._cachedReadiness = null;
        this._workerTrialsDirty = true;
        this._workerPairsDirty = true;
        this._workerLabPriorDirty = false;
        this._saveTimer = null;

        // Knob click gesture state
        this._lastBtnSeq = null;
        this._pendingClickTimer = null;
        this._doubleClickWindowMs = Number(options.doubleClickWindowMs) || DOUBLE_CLICK_WINDOW_MS;

        // Built-in recoil detector ring buffer
        this._knobRing = [];
        this._lastRecoilAtMs = 0;

        // Stateful 3P spatial LFO phase integrator
        this._motionPhase01 = 0.0;
        this._motionLastMs = null;

        // Worker RPC
        this._worker = null;
        this._workerBlobUrl = null;
        this._workerDirectFallbackTried = false;
        this._workerReqId = 1;
        this._workerPending = new Map();

        // Callbacks & multi-listener sets
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
        this.onSweetSpotBookmark = typeof options.onSweetSpotBookmark === 'function' ? options.onSweetSpotBookmark : null;
        this.onDuelVerdict = typeof options.onDuelVerdict === 'function' ? options.onDuelVerdict : null;
        this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
        this._stateListeners = new Set();
        this._eventListeners = new Set();
    }

    addStateListener(fn) {
        if (typeof fn !== 'function') return () => {};
        this._stateListeners.add(fn);
        return () => this._stateListeners.delete(fn);
    }

    addEventListener(fn) {
        if (typeof fn !== 'function') return () => {};
        this._eventListeners.add(fn);
        return () => this._eventListeners.delete(fn);
    }

    isActive() {
        return this.mode === 'explore' || this.mode === 'frontier' || this.mode === 'duel' || this.mode === 'sweep' || this.mode === 'browse_is' || this.mode === 'smart';
    }

    isTrainingMode() {
        return this.mode === 'explore' || this.mode === 'frontier' || this.mode === 'duel' || this.mode === 'sweep' || this.mode === 'smart';
    }

    _revokeWorkerBlobUrl() {
        if (this._workerBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try { URL.revokeObjectURL(this._workerBlobUrl); } catch (_) {}
            this._workerBlobUrl = null;
        }
    }

    dispose() {
        if (this._worker) {
            try { this._worker.terminate(); } catch (_) {}
            this._worker = null;
        }
        this._revokeWorkerBlobUrl();
        for (const [, p] of this._workerPending) {
            if (p.timeoutId) clearTimeout(p.timeoutId);
            p.reject(new Error('Neural explorer disposed'));
        }
        this._workerPending.clear();
    }

    _ensureWorker() {
        if (!this._useWorker || this._worker) return this._worker;
        const attachHandlers = (worker, onFailure) => {
            worker.onmessage = (ev) => {
                const msg = ev?.data;
                if (!msg || !msg.id) return;
                const pending = this._workerPending.get(msg.id);
                if (!pending) return;
                this._workerPending.delete(msg.id);
                if (pending.timeoutId) clearTimeout(pending.timeoutId);
                if (msg.ok) pending.resolve(msg.data);
                else pending.reject(new Error(msg.error || 'Neural worker error'));
            };
            worker.onerror = () => {
                onFailure();
            };
        };

        const isFileOrigin = typeof location !== 'undefined' && location.protocol === 'file:';
        if (isFileOrigin && !this._workerDirectFallbackTried && typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            try {
                const bootSrc = 'import "hypno-src://services/FocStimNeuralWorker.js";\n';
                const blob = new Blob([bootSrc], { type: 'application/javascript' });
                this._workerBlobUrl = URL.createObjectURL(blob);
                const w = new Worker(this._workerBlobUrl, { type: 'module' });
                attachHandlers(w, () => {
                    try { w.terminate(); } catch (_) {}
                    this._revokeWorkerBlobUrl();
                    this._worker = null;
                    this._workerDirectFallbackTried = true;
                    this._workerTrialsDirty = true;
                    this._workerPairsDirty = true;
                    this._workerLabPriorDirty = Boolean(this.labPrior);
                    for (const [, p] of this._workerPending) {
                        if (p.timeoutId) clearTimeout(p.timeoutId);
                        p.reject(new Error('Worker bootstrap fallback'));
                    }
                    this._workerPending.clear();
                });
                this._worker = w;
                return this._worker;
            } catch (_) {
                this._revokeWorkerBlobUrl();
                this._workerDirectFallbackTried = true;
            }
        }

        try {
            const workerUrl = new URL('./FocStimNeuralWorker.js', import.meta.url);
            const w = new Worker(workerUrl, { type: 'module' });
            attachHandlers(w, () => {
                // Fall back to async time-sliced in-process fallback if worker fails to load
                try { w.terminate(); } catch (_) {}
                this._useWorker = false;
                this._worker = null;
                this._workerTrialsDirty = true;
                this._workerPairsDirty = true;
                this._workerLabPriorDirty = Boolean(this.labPrior);
                for (const [, p] of this._workerPending) {
                    if (p.timeoutId) clearTimeout(p.timeoutId);
                    p.reject(new Error('Worker fallback'));
                }
                this._workerPending.clear();
            });
            this._worker = w;
        } catch (_) {
            this._useWorker = false;
            this._worker = null;
        }
        return this._worker;
    }

    async _callWorker(type, payload) {
        const w = this._ensureWorker();
        if (!w) {
            return await this._runSyncFallback(type, payload);
        }
        const id = this._workerReqId++;
        const timeoutMs = type === 'planGeodesic' ? 8000 : 20000;
        const cleanPayload = stripProxiesForWorker(payload);
        const transfer = (cleanPayload?.flatWeights instanceof Float32Array) ? [cleanPayload.flatWeights.buffer] : undefined;
        return await new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                if (this._workerPending.delete(id)) {
                    // Only terminate the worker if no other long-running job (e.g. pretrain/trainAndSuggest) is queued ahead.
                    if (this._workerPending.size === 0) {
                        this._workerTrialsDirty = true;
                        this._workerPairsDirty = true;
                        this._workerLabPriorDirty = Boolean(this.labPrior);
                        try { w.terminate(); } catch (_) {}
                        if (this._worker === w) {
                            this._revokeWorkerBlobUrl();
                            this._worker = null;
                        }
                    }
                    reject(new Error(`Neural worker timeout (${type})`));
                }
            }, timeoutMs);
            this._workerPending.set(id, { resolve, reject, timeoutId });
            try {
                w.postMessage({ id, type, payload: cleanPayload }, transfer);
            } catch (postErr) {
                this._workerPending.delete(id);
                clearTimeout(timeoutId);
                reject(postErr);
            }
        }).catch(() => {
            if (type === 'planGeodesic' && this.mode === 'smart' && (!this.gp.fitted || this._busyTraining)) {
                return { geodesic: null, deferred: true };
            }
            return this._runSyncFallback(type, cleanPayload);
        });
    }

    _predictSurrogate(u) {
        return this.gp.fitted ? this.gp.predict(u) : this.ensemble.predict(u);
    }

    _allPairs() {
        return [...this.duelPairs, ...this.feelLabPairs, ...this.implicitPairs];
    }

    setLabPrior(labResults = null) {
        this.gp.setLabPrior(labResults);
        this.labPrior = this.gp.labPrior;
        this._workerLabPriorDirty = true;
        if (this._worker) {
            this._callWorker('setLabPrior', { labPrior: this.labPrior }).catch(() => {});
        }
    }

    _buildWorkerDataFields() {
        const out = {};
        if (this._workerTrialsDirty) {
            out.trials = this.trials;
            this._workerTrialsDirty = false;
        }
        if (this._workerPairsDirty) {
            out.pairs = this._allPairs();
            this._workerPairsDirty = false;
        }
        if (this._workerLabPriorDirty) {
            out.labPrior = this.labPrior;
            this._workerLabPriorDirty = false;
        }
        return out;
    }

    _applyWorkerResult(res) {
        if (!res || typeof res !== 'object') return;
        if (res.flatWeights instanceof Float32Array) {
            this.ensemble.loadWeightsFlat(res.flatWeights, res.ensembleTrained);
        } else if (res.weights) {
            const loaded = FocStimNeuralEnsemble.fromJSON(res.weights);
            if (loaded) this.ensemble = loaded;
        } else if (res.ensembleTrained === false) {
            this.ensemble.trained = false;
        }
        if (res.gpTransfer) {
            this.gp.loadTransferState(res.gpTransfer);
        } else if (res.gpState) {
            const loadedGp = FocStimGaussianProcess.fromJSON(res.gpState);
            if (loadedGp) this.gp = loadedGp;
        }
        const blend = Number.isFinite(Number(res.nnPriorBlend)) ? Number(res.nnPriorBlend) : this.gp.nnPriorBlend;
        this.gp.setPriorEnsemble(this.ensemble, blend);
        if (res.qdAtlas) this.qdAtlas = res.qdAtlas;
        if (Array.isArray(res.svgdParticles)) this.svgdParticles = res.svgdParticles;
        if (Array.isArray(res.ardRelevance)) this.ardRelevance = res.ardRelevance;
        if (res.gpuInfo) this.gpuInfo = res.gpuInfo;
        if (res.contourMap !== undefined) this.contourMap = res.contourMap;
        if (res.stats) this.lastTrainStats = res.stats;
        if (res.projection2D) this.projection2D = res.projection2D;
    }

    _computeNnPriorBlend(trialCount, pairCount) {
        const effN = trialCount + 0.5 * pairCount;
        return effN < 8 ? 0.0 : Math.min(0.75, 0.25 + 0.50 * Math.min(1, (effN - 8) / 172));
    }

    async _runSyncFallback(type, payload) {
        if (type === 'setLabPrior') {
            this.gp.setLabPrior(payload?.labPrior || null);
            return { ok: true };
        }
        if (type === 'syncTrials') {
            return { trialCount: this.trials.length, pairCount: this._allPairs().length };
        }
        if (type === 'addTrial') {
            return { trialCount: this.trials.length };
        }
        if (type === 'loadWeights') {
            if (payload?.flatWeights instanceof Float32Array && payload.flatWeights.byteLength > 0) {
                this.ensemble.loadWeightsFlat(payload.flatWeights, payload?.ensembleTrained);
            } else if (payload?.weights) {
                const loaded = FocStimNeuralEnsemble.fromJSON(payload.weights);
                if (loaded) this.ensemble = loaded;
            } else if (payload?.ensembleTrained === false) {
                this.ensemble.trained = false;
            }
            if (payload?.gpState) {
                const loadedGp = FocStimGaussianProcess.fromJSON(payload.gpState);
                if (loadedGp) this.gp = loadedGp;
            }
            const trials = Array.isArray(payload?.trials) ? payload.trials : this.trials;
            const pairs = Array.isArray(payload?.pairs) ? payload.pairs : this._allPairs();
            const blend = Number.isFinite(Number(payload?.nnPriorBlend))
                ? Number(payload.nnPriorBlend)
                : this._computeNnPriorBlend(trials.length, pairs.length);
            this.gp.setPriorEnsemble(this.ensemble, blend);
            if (!this.gp.fitted && (trials.length > 0 || pairs.length > 0)) {
                this.gp.fit(trials, pairs, { optimizeHyperparams: false });
            }
            const maxAv = Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28);
            const lockedDims = payload?.lockedDims || this.config.lockedDims || null;
            const duelPseudo = extractDuelPseudoTrials(pairs);
            if (this.gp.fitted) {
                this.svgdParticles = runSVGDParticles(this.gp, this.svgdParticles, {
                    trials,
                    pairs,
                    lockedDims,
                    prototypes: this.prototypes,
                    iters: 6,
                    safeThreshold: maxAv * 0.72
                });
            }
            const qdAtlas = (trials.length > 0 || duelPseudo.length > 0 || this.svgdParticles.length > 0)
                ? computeQDAtlas(this.gp, trials, this.svgdParticles, { maxAversion: maxAv, pairs })
                : null;
            if (qdAtlas) {
                const islandRes = clusterIslands(this.svgdParticles, this.gp, qdAtlas.isThresholdTau, maxAv);
                qdAtlas.islands = islandRes.islands;
                qdAtlas.islandCount = islandRes.islandCount;
            }
            const projection2D = this.ensemble.compute2DProjection(trials, payload?.currentX || null, payload?.smartTrail || [], duelPseudo);
            return {
                stats: { ...this.gp.lastFitStats, ensembleLoss: this.ensemble.lastTrainStats?.loss ?? 0, nnPriorBlend: this.gp.nnPriorBlend },
                ensembleTrained: this.ensemble.trained,
                nnPriorBlend: this.gp.nnPriorBlend,
                qdAtlas,
                svgdParticles: this.svgdParticles,
                ardRelevance: this.gp.getArdRelevance(),
                projection2D
            };
        }
        if (type === 'reset') {
            this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
            this.ensemble = new FocStimNeuralEnsemble();
            this.gp.setPriorEnsemble(null, 0);
            this.svgdParticles = [];
            this.qdAtlas = null;
            this.ardRelevance = [];
            this.contourMap = null;
            return { stats: this.gp.lastFitStats };
        }
        await yieldToMain();
        if (type === 'pretrain' || type === 'trainAndSuggest') {
            const trials = Array.isArray(payload?.trials) ? payload.trials : this.trials;
            const pairs = Array.isArray(payload?.pairs) ? payload.pairs : this._allPairs();
            const isPretrain = type === 'pretrain';
            const isDuel = Boolean(payload?.duelMode);
            const lockedDims = payload?.lockedDims || this.config.lockedDims || null;
            const duelPseudo = extractDuelPseudoTrials(pairs);
            const doTrain = payload?.doTrain !== false && (trials.length > 0 || pairs.length > 0);
            let stats = this.gp.lastFitStats;
            if (doTrain) {
                if (isPretrain) {
                    this.ensemble = new FocStimNeuralEnsemble();
                    this.svgdParticles = [];
                }
                if ((trials.length + 0.5 * pairs.length) >= 8) {
                    this.ensemble.train(trials, pairs, {
                        epochs: isPretrain ? 24 : 10,
                        maxSteps: isPretrain ? 64 : 18,
                        lr: isPretrain ? 0.0045 : 0.0025
                    });
                    await yieldToMain();
                }
                const nnBlend = this.ensemble.trained ? this._computeNnPriorBlend(trials.length, pairs.length) : 0.0;
                this.gp.setPriorEnsemble(this.ensemble, nnBlend);
                stats = this.gp.fit(trials, pairs, {
                    optimizeHyperparams: isPretrain || !this.gp.fitted || ((trials.length + pairs.length) % 5 === 0),
                    ardSteps: isPretrain ? 14 : 6,
                    resetLengthscales: isPretrain
                });
            }

            await yieldToMain();
            if (this.gp.fitted) {
                this.svgdParticles = runSVGDParticles(this.gp, isPretrain ? [] : this.svgdParticles, {
                    trials,
                    pairs,
                    lockedDims,
                    prototypes: this.prototypes,
                    iters: isPretrain ? 10 : 6,
                    safeThreshold: Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28) * 0.72
                });
            }
            await yieldToMain();
            const qdAtlas = computeQDAtlas(this.gp, trials, this.svgdParticles, {
                maxAversion: Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28),
                pairs
            });
            const islandRes = clusterIslands(this.svgdParticles, this.gp, qdAtlas.isThresholdTau, Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28));
            qdAtlas.islands = islandRes.islands;
            qdAtlas.islandCount = islandRes.islandCount;

            let suggestion = null;
            if (payload?.suggest !== false) {
                await yieldToMain();
                const isDuelCrossNiche = Boolean(isDuel && payload?.duelCrossNiche && !payload?.refineCenterU);
                const isFrontier = Boolean(payload?.frontierMode || payload?.strategy === 'frontier' || isDuelCrossNiche);
                const poolCount = Math.min(1200, Number(payload?.poolSize ?? 900));
                const poolFlat = sampleCandidatePoolFlat(poolCount, {
                    trials,
                    pairs,
                    lockedDims,
                    frontierMode: isFrontier,
                    refineCenterU: payload?.refineCenterU || null,
                    refineRadius: payload?.refineRadius,
                    prototypes: this.prototypes,
                    explorationRatio: Number(payload?.explorationRatio ?? 0.45)
                });
                const safeRew = [...trials, ...duelPseudo].filter(t => (t.aversion ?? 0) < 0.30).map(t => t.reward || 0);
                const fBestGlobal = safeRew.length > 0 ? Math.max(...safeRew) : 0.5;
                const anchorCoord = (Array.isArray(payload?.anchorU) && payload.anchorU.length === SENSATION_SPACE_DIM)
                    ? payload.anchorU
                    : payload?.currentX;
                const duelAnchorPred = (Array.isArray(anchorCoord) && anchorCoord.length === SENSATION_SPACE_DIM && this.gp.fitted)
                    ? this.gp.predict(anchorCoord)
                    : null;
                let fBest = fBestGlobal;
                if (isDuel && duelAnchorPred && Number.isFinite(duelAnchorPred.muMean)) {
                    const anchorRef = duelAnchorPred.muMean + 0.15;
                    fBest = payload?.refineCenterU
                        ? anchorRef
                        : Math.min(fBestGlobal, Math.max(anchorRef, 0.35 * fBestGlobal + 0.65 * duelAnchorPred.muMean));
                }
                const duelInfoWeight = Number.isFinite(Number(payload?.duelInfoWeight))
                    ? Number(payload.duelInfoWeight)
                    : (isDuel ? 1.35 : 0.45);
                const minDist = isDuel
                    ? Math.max(payload?.refineCenterU ? 0.045 : 0.14, Number(payload?.minDist ?? 0.14))
                    : (isFrontier ? Math.max(0.14, Number(payload?.minDist ?? 0.14)) : Number(payload?.minDist ?? 0.08));
                const recentCoords = Array.isArray(payload?.recentCoords) ? [...payload.recentCoords] : [];
                if (isDuel && Array.isArray(anchorCoord) && anchorCoord.length === SENSATION_SPACE_DIM) {
                    recentCoords.push(anchorCoord);
                }
                const ctx = {
                    strategy: isDuel ? (isDuelCrossNiche ? 'frontier' : 'qd_logei') : (payload?.strategy || this.config.strategy || 'qd_logei'),
                    probeMode: isDuel ? (isDuelCrossNiche ? 'frontier' : 'logei') : (isFrontier ? 'frontier' : undefined),
                    fBest,
                    beta: Number(payload?.beta ?? 1.25),
                    maxAversion: Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28),
                    tau: qdAtlas.isThresholdTau,
                    recentCoords,
                    minDist,
                    visitCounts: qdAtlas.visitCounts,
                    duelAnchorPred,
                    duelInfoWeight,
                    lockedDims,
                    refineCenterU: payload?.refineCenterU || null,
                    refineRadius: payload?.refineRadius
                };
                const D = SENSATION_SPACE_DIM;
                const scored = [];
                for (let i = 0; i < poolCount; i++) {
                    if (i > 0 && (i % 300) === 0) await yieldToMain();
                    const u = Array.from(poolFlat.subarray(i * D, (i + 1) * D));
                    const pred = this.gp.predict(u);
                    const vc = qdAtlas.visitCounts[computePerceptualDescriptor(u).cellIdx] || 0;
                    const nicheNovelty = 1.0 / Math.sqrt(1.0 + Math.max(0, vc));
                    scored.push({ u, sc: scoreCandidateAcquisition(pred, { ...ctx, nicheNovelty, cellVisits: vc }) });
                }
                scored.sort((a, b) => b.sc - a.sc);
                await yieldToMain();
                const topSeeds = scored.slice(0, 8).map(s => s.u);
                suggestion = refineTopCandidatesWithGrad(this.gp, topSeeds, ctx, { steps: 8 });
            }
            const currentX = suggestion ? suggestion.u : (payload?.currentX || null);
            const projection2D = this.ensemble.compute2DProjection(trials, currentX, payload?.smartTrail || [], duelPseudo);
            return {
                stats: { ...stats, ensembleLoss: this.ensemble.lastTrainStats?.loss ?? 0, nnPriorBlend: this.gp.nnPriorBlend },
                ensembleTrained: this.ensemble.trained,
                nnPriorBlend: this.gp.nnPriorBlend,
                suggestion,
                qdAtlas,
                svgdParticles: this.svgdParticles,
                ardRelevance: this.gp.getArdRelevance(),
                gpuInfo: { available: false, backend: 'cpu', name: 'CPU Async Fallback' },
                projection2D
            };
        }
        if (type === 'planRidgeSweep') {
            if (!this.gp.fitted && (this.trials.length > 0 || this._allPairs().length > 0)) {
                this.gp.fit(this.trials, this._allPairs(), { optimizeHyperparams: false });
                await yieldToMain();
            }
            const ridge = generateRidgeSweepLine(this.gp, {
                trials: this.trials,
                pairs: this._allPairs(),
                svgdParticles: this.svgdParticles,
                qdAtlas: this.qdAtlas,
                prototypes: this.prototypes,
                lockedDims: payload?.lockedDims || this.config.lockedDims || null,
                stingFloorHzByPad: this.labPrior?.stingFloorHzByPad || null,
                maxAversion: Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28),
                round: Number(payload?.round ?? 1),
                lineType: payload?.lineType || 'auto',
                anchorU: payload?.anchorU || null,
                refineRadius: payload?.refineRadius || null
            });
            return { ridge };
        }
        if (type === 'planGeodesic') {
            if (!this.gp.fitted) {
                if (this.mode === 'smart') return { geodesic: null };
                if (this.trials.length > 0 || this._allPairs().length > 0) {
                    this.gp.fit(this.trials, this._allPairs(), { optimizeHyperparams: false });
                    await yieldToMain();
                }
            }
            const geodesic = planGeodesicMorph(this.gp, payload?.startU, this.svgdParticles, {
                recentCoords: payload?.recentCoords || [],
                recentTargetCells: payload?.recentTargetCells || [],
                recentTargetCoords: payload?.recentTargetCoords || [],
                fallbackCandidates: payload?.fallbackCandidates || this._collectSafeGeodesicFallbacks(),
                lockedDims: payload?.lockedDims || this.config.lockedDims || null,
                transitionModel: payload?.transitionModel || null,
                useContrastChoreography: payload?.useContrastChoreography !== false,
                steps: 6,
                tau: this.qdAtlas?.isThresholdTau ?? 0.65,
                maxAversion: Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28)
            });
            return { geodesic };
        }
        if (type === 'projection') {
            const trials = Array.isArray(payload?.trials) ? payload.trials : this.trials;
            const pairs = Array.isArray(payload?.pairs) ? payload.pairs : this._allPairs();
            const maxAv = Number(payload?.maxAversion ?? this.config.maxAversion ?? 0.28);
            const duelPseudo = extractDuelPseudoTrials(pairs);
            let qdAtlas = this.qdAtlas;
            if (this.gp.fitted && (trials.length > 0 || duelPseudo.length > 0 || this.svgdParticles.length > 0)) {
                qdAtlas = computeQDAtlas(this.gp, trials, this.svgdParticles, { maxAversion: maxAv, pairs });
                const islandRes = clusterIslands(this.svgdParticles, this.gp, qdAtlas.isThresholdTau, maxAv);
                qdAtlas.islands = islandRes.islands;
                qdAtlas.islandCount = islandRes.islandCount;
            }
            return {
                qdAtlas,
                projection2D: this.ensemble.compute2DProjection(trials, payload?.currentX || null, payload?.smartTrail || [], duelPseudo)
            };
        }
        return {};
    }

    getReadiness() {
        if (this._readinessDirty || !this._cachedReadiness) {
            const totalTrials = this.trials.length;
            let interactiveTrials = 0;
            let highScoreCount = 0;
            let bookmarkCount = 0;
            let recoilCount = 0;
            for (const t of this.trials) {
                if (t.source === 'explore' || t.source === 'frontier' || t.source === 'sweep' || t.source === 'smart' || t.source === 'manual' || t.fromNeuralU === true) interactiveTrials++;
                if ((t.reward ?? 0) >= 0.65 && (t.aversion ?? 0) < 0.25) highScoreCount++;
                if (t.bookmarked) bookmarkCount++;
                if (Boolean(t.isRecoil || (t.recoilCount || 0) > 0 || ((t.aversion ?? 0) >= 0.98 && !t.quickSkip))) recoilCount++;
            }
            const distinctDuelWinners = [];
            for (const p of this.duelPairs) {
                if (!p || p.isTie || !Array.isArray(p.uWin) || p.uWin.length !== SENSATION_SPACE_DIM) continue;
                if (distinctDuelWinners.every(w => coordinateDistance(w, p.uWin) >= 0.06)) {
                    distinctDuelWinners.push(p.uWin);
                }
            }
            const duelPeakCount = distinctDuelWinners.length;
            const effectiveTrials = totalTrials + this.duelPairs.length;
            const effectivePeaks = highScoreCount + duelPeakCount;
            const ready = (effectiveTrials >= 25 && effectivePeaks >= 5);
            const pctTrials = Math.min(1, effectiveTrials / 25);
            const pctPeaks = Math.min(1, effectivePeaks / 5);
            const progressPct = Math.round((0.6 * pctTrials + 0.4 * pctPeaks) * 100);
            this._cachedReadiness = {
                totalTrials,
                effectiveTrials,
                interactiveTrials,
                highScoreCount,
                effectivePeaks,
                bookmarkCount,
                recoilCount,
                pairCount: this.duelPairs.length + this.feelLabPairs.length + this.implicitPairs.length,
                duelCount: this.duelPairs.length,
                ready,
                canUseSmart: ready,
                progressPct
            };
            this._readinessDirty = false;
        }
        return {
            ...this._cachedReadiness,
            canUseSmart: this._cachedReadiness.ready || Boolean(this.config.allowEarlySmartPreview),
            canBrowseIS: this._cachedReadiness.effectiveTrials >= 1 || this._cachedReadiness.ready || Boolean(this.config.allowEarlySmartPreview),
            savedModeCount: this.savedModes.length
        };
    }

    getCurrentCoordinate() {
        if (this.mode === 'smart') return sanitizeCoordinate(this.smartState.x);
        if (this.mode === 'sweep') {
            if (Array.isArray(this.sweepState.manualOverrideU) && this.sweepState.manualOverrideU.length === SENSATION_SPACE_DIM) {
                return sanitizeCoordinate(this.sweepState.manualOverrideU);
            }
            if (Array.isArray(this.sweepState.waypoints) && this.sweepState.waypoints.length >= 2) {
                return this.evalRidgeSweepCoordinate(this.sweepState.s);
            }
        }
        if (this.mode === 'duel') {
            const slotU = this.duelState.activeSlot === 'B' ? this.duelState.uB : this.duelState.uA;
            if (Array.isArray(slotU) && slotU.length === SENSATION_SPACE_DIM) return sanitizeCoordinate(slotU);
        }
        if (this.activePoint && Array.isArray(this.activePoint.u)) return sanitizeCoordinate(this.activePoint.u);
        if (this.mode === 'off' && Array.isArray(this._savedModeEditU) && this._savedModeEditU.length === SENSATION_SPACE_DIM) {
            return sanitizeCoordinate(this._savedModeEditU);
        }
        return getDefaultCoordinate();
    }

    getSavedModes() {
        return this.savedModes.map(m => ({ ...m, u: [...m.u] }));
    }

    getSavedModeById(id) {
        if (!id) return null;
        const clean = String(id);
        return this.savedModes.find(m => m && m.id === clean) || null;
    }

    saveCoordinateAsMode(u, options = {}) {
        const cleanU = sanitizeCoordinate(u);
        const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
        const customName = typeof options.name === 'string' ? options.name.trim() : '';
        const source = String(options.source || (this.mode !== 'off' ? this.mode : 'sculpted'));
        const autoFromSweetSpot = Boolean(options.autoFromSweetSpot);
        const pred = this._predictSurrogate(cleanU);

        // Deduplicate near-identical coordinates unless user explicitly provided a distinct custom name
        if (options.dedupe !== false && !customName) {
            const existing = this.savedModes.find(m => m && Array.isArray(m.u) && coordinateDistance(m.u, cleanU) < 0.03);
            if (existing) {
                existing.u = cleanU;
                existing.muMean = Number(pred.muMean.toFixed(3));
                existing.updatedAtMs = nowMs;
                if (autoFromSweetSpot) existing.autoFromSweetSpot = true;
                this.scheduleSaveState(250);
                if (!options.silent) {
                    this._emitEvent('saved_mode', `★ Updated saved mode "${existing.name}" (available in FOC-Stim mode list).`);
                    this._emitChange(nowMs);
                }
                return { mode: { ...existing, u: [...existing.u] }, deduplicated: true };
            }
        }

        const desc = describeSavedModeCoordinate(cleanU, {
            name: customName,
            source,
            autoFromSweetSpot,
            index: this.savedModes.length + 1
        });
        const entry = {
            id: `neural_custom_${nowMs}_${Math.floor(Math.random() * 10000)}`,
            name: desc.name,
            badge: desc.badge,
            summary: desc.summary,
            u: cleanU,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
            source,
            autoFromSweetSpot,
            muMean: Number(pred.muMean.toFixed(3))
        };
        this.savedModes.unshift(entry);
        if (this.savedModes.length > MAX_SAVED_MODES) {
            this.savedModes.length = MAX_SAVED_MODES;
        }
        this.scheduleSaveState(250);
        if (!options.silent) {
            this._emitEvent('saved_mode', `💾 Saved "${entry.name}" as a playable FOC-Stim mode.`);
            this._emitChange(nowMs);
        }
        return { mode: { ...entry, u: [...entry.u] }, deduplicated: false };
    }

    saveCurrentAsMode(options = {}) {
        const u = this.getCurrentCoordinate();
        return this.saveCoordinateAsMode(u, {
            ...options,
            source: options.source || (this.mode !== 'off' ? this.mode : 'sculpted')
        });
    }

    renameSavedMode(id, newName, nowMs = Date.now()) {
        const entry = this.getSavedModeById(id);
        const cleanName = typeof newName === 'string' ? newName.trim() : '';
        if (!entry || !cleanName) return null;
        entry.name = cleanName.slice(0, 64);
        entry.badge = `★ ${entry.name.length > 20 ? (entry.name.slice(0, 19) + '…') : entry.name}`;
        entry.updatedAtMs = nowMs;
        this.scheduleSaveState(250);
        this._emitEvent('saved_mode', `Renamed saved mode to "${entry.name}".`);
        this._emitChange(nowMs);
        return { ...entry, u: [...entry.u] };
    }

    deleteSavedMode(id, nowMs = Date.now()) {
        const idx = this.savedModes.findIndex(m => m && m.id === String(id));
        if (idx < 0) return false;
        const [removed] = this.savedModes.splice(idx, 1);
        if (this.activeSavedModeId === removed.id) {
            this.activeSavedModeId = null;
            this._savedModeEditU = null;
        }
        this.scheduleSaveState(250);
        this._emitEvent('saved_mode', `Deleted saved mode "${removed.name}".`);
        this._emitChange(nowMs);
        return true;
    }

    setActiveSavedModePreview(id, nowMs = Date.now()) {
        const entry = this.getSavedModeById(id);
        if (!entry) {
            this.activeSavedModeId = null;
            this._savedModeEditU = null;
            return null;
        }
        this.activeSavedModeId = entry.id;
        this._savedModeEditU = sanitizeCoordinate(entry.u);
        this._emitChange(nowMs);
        return { ...entry, u: [...entry.u] };
    }

    activateSavedMode(id, nowMs = Date.now()) {
        return this.setActiveSavedModePreview(id, nowMs);
    }

    hasUnsavedSavedModeEdits() {
        if (!this.activeSavedModeId || !Array.isArray(this._savedModeEditU)) return false;
        const entry = this.getSavedModeById(this.activeSavedModeId);
        if (!entry || !Array.isArray(entry.u)) return false;
        return coordinateDistance(entry.u, this._savedModeEditU) > 0.005;
    }

    updateSavedMode(id = this.activeSavedModeId, nextU = null, nowMs = Date.now()) {
        const entry = this.getSavedModeById(id);
        if (!entry) return null;
        const uSrc = Array.isArray(nextU) && nextU.length === SENSATION_SPACE_DIM
            ? nextU
            : (Array.isArray(this._savedModeEditU) ? this._savedModeEditU : this.getCurrentCoordinate());
        const cleanU = sanitizeCoordinate(uSrc);
        const pred = this._predictSurrogate(cleanU);
        const desc = describeSavedModeCoordinate(cleanU, {
            name: entry.name,
            source: entry.source || 'sculpted',
            autoFromSweetSpot: Boolean(entry.autoFromSweetSpot),
            index: 1
        });
        entry.u = cleanU;
        entry.summary = desc.summary;
        entry.muMean = Number(pred.muMean.toFixed(3));
        entry.updatedAtMs = nowMs;
        if (this.activeSavedModeId === entry.id) {
            this._savedModeEditU = [...cleanU];
        }
        this.scheduleSaveState(250);
        this._emitEvent('saved_mode', `💾 Updated saved mode "${entry.name}" in place.`);
        this._emitChange(nowMs);
        return { ok: true, ...entry, u: [...entry.u] };
    }

    loadBuiltInModeToSculptor(modeId, spatialMode = 'split_zone_ping_pong', extraSnap = {}, nowMs = Date.now()) {
        const u = reconstructCoordinateFromTelemetrySnapshot({
            mode: modeId || 'krause_harmonic_tide',
            spatial: spatialMode || 'split_zone_ping_pong',
            ...(extraSnap && typeof extraSnap === 'object' ? extraSnap : {})
        });
        const constrained = this._sanitizeAndConstrainCoordinate(u);
        this.setManualParams(decodeCoordinateToReadableParams(constrained), nowMs);
        this._emitEvent('mode', `📥 Loaded "${modeId}" into the 25D Sculptor (tweak sliders, Save Mode, or Refine in A/B Duel).`);
        this._emitChange(nowMs);
        return { ok: true, modeId: modeId || 'krause_harmonic_tide', u: constrained };
    }

    _sanitizeAndConstrainCoordinate(u, options = {}) {
        let out = sanitizeCoordinate(u);
        if (options.applyLocks !== false && this.config.lockedDims && Object.keys(this.config.lockedDims).length > 0) {
            out = applyLockedDimsToCoord(out, this.config.lockedDims);
        }
        if (options.applyStingFloor !== false && this.labPrior?.stingFloorHzByPad) {
            out = projectCoordinateAboveStingFloor(out, this.labPrior.stingFloorHzByPad);
            if (options.applyLocks !== false && this.config.lockedDims && Object.keys(this.config.lockedDims).length > 0) {
                out = applyLockedDimsToCoord(out, this.config.lockedDims);
            }
        }
        return out;
    }

    _getEffectiveDwellSec(pt, nowMs = Date.now()) {
        if (!pt) return 0;
        if (!pt.sawTelemetry) {
            return Math.max(0, (nowMs - pt.startedAtMs) / 1000);
        }
        const liveMs = (pt.lastArmedTickMs !== null && !this._dwellPaused)
            ? Math.max(0, nowMs - pt.lastArmedTickMs)
            : 0;
        return Math.max(0, ((pt.accumArmedMs || 0) + liveMs) / 1000);
    }

    setDwellPaused(paused, nowMs = Date.now()) {
        const next = Boolean(paused);
        if (next === this._dwellPaused) return;
        if (next && this.activePoint && this.activePoint.lastArmedTickMs !== null) {
            this.activePoint.accumArmedMs = (this.activePoint.accumArmedMs || 0) + Math.max(0, nowMs - this.activePoint.lastArmedTickMs);
            this.activePoint.lastArmedTickMs = null;
        } else if (!next && this.activePoint && this._lastKnownArmed && this.activePoint.sawTelemetry) {
            this.activePoint.lastArmedTickMs = nowMs;
        }
        this._dwellPaused = next;
    }

    _pushUndoEntry(entry) {
        if (!entry) return;
        this._undoStack.push(entry);
        if (this._undoStack.length > MAX_UNDO_HISTORY) {
            this._undoStack.shift();
        }
    }

    canUndo() {
        return this._undoStack.length > 0;
    }

    toggleLockDimension(dimIdx, nowMs = Date.now()) {
        const d = Number(dimIdx);
        if (!Number.isInteger(d) || d < 0 || d >= SENSATION_SPACE_DIM) return null;
        const locks = { ...(this.config.lockedDims || {}) };
        const curU = this.getCurrentCoordinate();
        let locked = false;
        if (locks[d] !== undefined) {
            delete locks[d];
        } else {
            locks[d] = clamp01(curU[d]);
            locked = true;
        }
        this.config = { ...this.config, lockedDims: locks };
        this.scheduleSaveState(300);
        this._emitEvent('lock', locked ? `🔒 Pinned axis #${d} at ${(locks[d] * 100).toFixed(0)}%.` : `🔓 Unlocked axis #${d}.`);
        this._emitChange(nowMs);
        return { locked, lockedDims: { ...locks } };
    }

    toggleLockGroup(groupKey, nowMs = Date.now()) {
        const dims = LOCK_DIM_GROUPS[groupKey];
        if (!Array.isArray(dims) || dims.length === 0) return null;
        const locks = { ...(this.config.lockedDims || {}) };
        const allLocked = dims.every(d => locks[d] !== undefined);
        const curU = this.getCurrentCoordinate();
        if (allLocked) {
            for (const d of dims) delete locks[d];
        } else {
            for (const d of dims) locks[d] = clamp01(curU[d]);
        }
        this.config = { ...this.config, lockedDims: locks };
        this.scheduleSaveState(300);
        this._emitEvent('lock', allLocked ? `🔓 Unlocked ${groupKey.toUpperCase()} axes.` : `🔒 Pinned ${groupKey.toUpperCase()} axes (${dims.length} dims).`);
        this._emitChange(nowMs);
        return { locked: !allLocked, lockedDims: { ...locks } };
    }

    clearAllLocks(nowMs = Date.now()) {
        if (!this.config.lockedDims || Object.keys(this.config.lockedDims).length === 0) return { lockedDims: {} };
        this.config = { ...this.config, lockedDims: {} };
        this.scheduleSaveState(300);
        this._emitEvent('lock', '🔓 Cleared all pinned dimension locks.');
        this._emitChange(nowMs);
        return { lockedDims: {} };
    }

    _advanceMotionPhase(u, nowMs = Date.now()) {
        if (!Array.isArray(u) || clamp01(u[24]) <= 0.01) {
            this._motionLastMs = nowMs;
            return this._motionPhase01;
        }
        if (this._motionLastMs === null) {
            this._motionLastMs = nowMs;
            this._motionPhase01 = 0.0;
            return this._motionPhase01;
        }
        const dtSec = Math.max(0, Math.min(0.25, (nowMs - this._motionLastMs) / 1000));
        this._motionLastMs = nowMs;
        if (dtSec > 0) {
            const hz = 0.05 * Math.pow(16, clamp01(u[23]));
            this._motionPhase01 = (this._motionPhase01 + hz * dtSec) % 1.0;
        }
        return this._motionPhase01;
    }

    _resolveSmartDiscreteHysteresis(u) {
        const p = decodeCoordinateToReadableParams(u);
        const st = this.smartState._discreteState;
        if (!st) {
            this.smartState._discreteState = {
                v0ShapeIdx: p.v0.shapeIdx,
                v1ShapeIdx: p.v1.shapeIdx,
                v1FillLock: p.v1.fillLock,
                v1Fills: p.v1.fills
            };
            return this.smartState._discreteState;
        }
        const nShapes = 7;
        const hystShape = (uVal, prevIdx) => {
            const lo = prevIdx / nShapes - 0.030;
            const hi = (prevIdx + 1) / nShapes + 0.030;
            if (uVal >= lo && uVal <= hi) return prevIdx;
            return Math.min(nShapes - 1, Math.max(0, Math.floor(uVal * nShapes - 1e-6)));
        };
        st.v0ShapeIdx = hystShape(clamp01(u[5]), st.v0ShapeIdx);
        st.v1ShapeIdx = hystShape(clamp01(u[21]), st.v1ShapeIdx);
        const u11 = clamp01(u[11]);
        if (st.v1FillLock && u11 <= 0.42) st.v1FillLock = false;
        else if (!st.v1FillLock && u11 >= 0.58) st.v1FillLock = true;
        if (st.v1FillLock) {
            const u8 = clamp01(u[8]);
            if (st.v1Fills < 1) {
                st.v1Fills = u8 < 0.45 ? 1 : (u8 < 0.80 ? 2 : 3);
            } else if (st.v1Fills === 1) {
                if (u8 >= 0.50) st.v1Fills = u8 >= 0.85 ? 3 : 2;
            } else if (st.v1Fills === 2) {
                if (u8 <= 0.40) st.v1Fills = 1;
                else if (u8 >= 0.85) st.v1Fills = 3;
            } else {
                if (u8 <= 0.75) st.v1Fills = u8 <= 0.40 ? 1 : 2;
            }
        } else {
            st.v1Fills = 0;
        }
        return st;
    }

    computeSavedModeVoicesFrame(modeId, nowMs = Date.now(), context = {}) {
        const entry = this.getSavedModeById(modeId);
        if (!entry) return null;
        const rawU = (this.activeSavedModeId === entry.id && Array.isArray(this._savedModeEditU))
            ? sanitizeCoordinate(this._savedModeEditU)
            : sanitizeCoordinate(entry.u);
        const u = this.labPrior?.stingFloorHzByPad
            ? projectCoordinateAboveStingFloor(rawU, this.labPrior.stingFloorHzByPad)
            : rawU;
        const motionPhase01 = this._advanceMotionPhase(u, nowMs);
        return decodeCoordinateToVoices(u, {
            ...context,
            nowMs,
            motionPhase01,
            xfSeq: context.xfSeq ?? this.xfSeq,
            xfSec: this.config.xfSec
        });
    }

    /**
     * Samples a fresh, safe, high-pleasure coordinate strictly inside the learned Ideal Sensation Space (iS)
     * without training or modifying GP weights/trials. Used by read-only 'browse_is' mode.
     */
    _sampleNextISPoint(nowMs = Date.now()) {
        const D = SENSATION_SPACE_DIM;
        const maxAv = Number(this.config.maxAversion ?? 0.28);
        const anchors = [];

        // 1. SVGD fleet particles concentrated on learned iS peaks
        for (const p of (this.svgdParticles || [])) {
            if (Array.isArray(p) && p.length === D) anchors.push(sanitizeCoordinate(p));
        }
        // 2. QD Atlas elites inside iS (or safe top elites)
        for (const e of (this.qdAtlas?.elites || [])) {
            if (e && Array.isArray(e.u) && e.u.length === D && (e.inIS || (e.pBadUcb ?? 0) <= maxAv)) {
                anchors.push(sanitizeCoordinate(e.u));
            }
        }
        // 3. Top high-reward safe trials & saved modes
        const safeTrials = this.trials
            .filter(t => t && Array.isArray(t.u) && t.u.length === D && !t.isRecoil && (t.aversion ?? 0) < 0.28 && (t.reward ?? 0) >= 0.45)
            .sort((a, b) => (b.reward || 0) - (a.reward || 0))
            .slice(0, 20);
        for (const t of safeTrials) anchors.push(sanitizeCoordinate(t.u));
        for (const dp of extractDuelPseudoTrials(this.duelPairs)) {
            if (!dp.isRecoil && (dp.aversion ?? 0) < 0.25 && (dp.reward ?? 0) >= 0.60) {
                anchors.push(sanitizeCoordinate(dp.u));
            }
        }
        for (const sm of this.savedModes.slice(0, 8)) {
            if (Array.isArray(sm.u) && sm.u.length === D) anchors.push(sanitizeCoordinate(sm.u));
        }
        if (anchors.length === 0) {
            for (const pr of this.prototypes) anchors.push(sanitizeCoordinate(pr.u));
        }

        // 4. Add fresh local Gaussian perturbations around iS anchors so Browse iS can discover subtle sweet-spot nuances
        const candidates = anchors.map(a => this._sanitizeAndConstrainCoordinate(a));
        const perturbCount = Math.min(48, Math.max(16, anchors.length * 2));
        for (let i = 0; i < perturbCount; i++) {
            const base = anchors[Math.floor(Math.random() * anchors.length)];
            const sigma = 0.055 + Math.random() * 0.065;
            const cand = new Array(D);
            for (let d = 0; d < D; d++) {
                const u1 = Math.max(1e-7, Math.random());
                const u2 = Math.random();
                const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
                cand[d] = clamp01(base[d] + sigma * z);
            }
            candidates.push(this._sanitizeAndConstrainCoordinate(cand));
        }

        const recent = this._browseHistoryRing.slice(-12);
        const curU = this.activePoint?.u || null;
        let bestSafe = null;
        let bestSafeScore = -Infinity;
        let bestFallback = null;
        let bestFallbackScore = -Infinity;

        for (const u of candidates) {
            const pred = this._predictSurrogate(u);
            const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
            const J = pred.muMean - 0.30 * pred.muStd;
            let minRecent = 1.0;
            for (const r of recent) {
                const d = coordinateDistance(u, r);
                if (d < minRecent) minRecent = d;
            }
            if (curU) {
                const dCur = coordinateDistance(u, curU);
                if (dCur < minRecent) minRecent = dCur;
            }
            const noveltyPenalty = minRecent < 0.055 ? -1.4 : 0;
            const noveltyBonus = 0.85 * Math.min(0.35, minRecent);
            const tieBreak = Math.random() * 0.09;
            const score = J + noveltyBonus + noveltyPenalty + tieBreak;

            if (pBad <= maxAv) {
                if (score > bestSafeScore) {
                    bestSafeScore = score;
                    bestSafe = { u, prediction: pred };
                }
            }
            const fbScore = -pBad * 8.0 + J + noveltyBonus + tieBreak;
            if (fbScore > bestFallbackScore) {
                bestFallbackScore = fbScore;
                bestFallback = { u, prediction: pred };
            }
        }
        return bestSafe || bestFallback || { u: getDefaultCoordinate(), prediction: this._predictSurrogate(getDefaultCoordinate()) };
    }

    _buildDuelUiSnapshot(basis) {
        if (this.mode !== 'duel' || !this.duelState.uA || !this.duelState.uB) return null;
        return {
            activeSlot: this.duelState.activeSlot,
            round: this.duelState.round,
            championStreak: this.duelState.championStreak,
            heardA: Boolean(this.duelState.heardA),
            heardB: Boolean(this.duelState.heardB),
            lessSting: Boolean(this.duelState.lessSting),
            baldGain: Number((this.duelState.baldGain || 0).toFixed(3)),
            summaryA: this.duelState.summaryA,
            summaryB: this.duelState.summaryB,
            diffSummary: this.duelState.diffSummary,
            predA: this.duelState.predA,
            predB: this.duelState.predB,
            nicheA: computePerceptualDescriptor(this.duelState.uA),
            nicheB: computePerceptualDescriptor(this.duelState.uB),
            refineActive: Array.isArray(this.duelState.refineAnchorU),
            refineLabel: this.duelState.refineLabel || '',
            refineRadius: Number(this.duelState.refineRadius || 0.14),
            projA: this.ensemble.projectWithBasis(this.duelState.uA, basis),
            projB: this.ensemble.projectWithBasis(this.duelState.uB, basis)
        };
    }

    _buildSweepUiSnapshot(basis) {
        if (this.mode !== 'sweep' || !Array.isArray(this.sweepState.waypoints)) return null;
        const projCurve = [];
        for (let k = 0; k <= 16; k++) {
            const uPt = this.evalRidgeSweepCoordinate(k / 16);
            const pr = this.ensemble.projectWithBasis(uPt, basis);
            if (pr) projCurve.push(pr);
        }
        const curU = this.getCurrentCoordinate();
        return {
            s: Number((this.sweepState.s ?? 0.5).toFixed(3)),
            lineType: this.sweepState.lineType || 'gp_ray',
            round: this.sweepState.round || 1,
            autoPlay: Boolean(this.sweepState.autoPlay),
            paused: Boolean(this.sweepState.paused),
            durationSec: Number(this.sweepState.durationSec || this.config.sweepDurationSec || 60),
            effectiveDurationSec: Number((this.sweepState.effectiveDurationSec || this.sweepState.durationSec || 60).toFixed(1)),
            breathMode: this.sweepState.breathMode || this.config.sweepBreathMode || 'crest_hold',
            breathPhaseState: this.sweepState.breathPhaseState || 'gliding',
            summaryA: this.sweepState.summaryA || '',
            summaryB: this.sweepState.summaryB || '',
            diffSummary: this.sweepState.diffSummary || '',
            preview: Array.isArray(this.sweepState.preview) ? this.sweepState.preview : [],
            stampedCount: this.sweepState.stampedCount || 0,
            projCurve,
            projCur: this.ensemble.projectWithBasis(curU, basis)
        };
    }

    _buildSmartPacingSnapshot() {
        const sustScore = Number(this.smartState.curSustainability ?? 0.5);
        return {
            enabled: this.config.useSmartPacing !== false,
            contrastBonus: Number((this.smartState.lastGeodesicContrast || 0).toFixed(2)),
            sustainabilityPct: Math.round(sustScore * 100),
            pacingMult: Number((this.smartState.pacingMult ?? 1.0).toFixed(2)),
            observations: this.smartState.curSustObservations || 0,
            totalTransitions: this.transitionModel?.totalTransitions || 0
        };
    }

    getStatusSnapshot(nowMs = Date.now()) {
        const u = this.getCurrentCoordinate();
        const pred = this._predictSurrogate(u);
        const dwellSec = this.activePoint ? Number(this._getEffectiveDwellSec(this.activePoint, nowMs).toFixed(1)) : 0;
        const basis = this.projection2D?.basis || null;
        return {
            mode: this.mode,
            active: this.isActive(),
            xfSeq: this.xfSeq,
            readiness: this.getReadiness(),
            config: { ...this.config, lockedDims: { ...(this.config.lockedDims || {}) } },
            currentU: u,
            readableParams: decodeCoordinateToReadableParams(u),
            perceptualNiche: computePerceptualDescriptor(u),
            prediction: {
                muMean: Number(pred.muMean.toFixed(3)),
                muStd: Number(pred.muStd.toFixed(3)),
                pBadMean: Number((pred.pBadUcb ?? pred.pBadMean).toFixed(3))
            },
            activePoint: this.activePoint ? {
                dwellSec,
                bookmarked: Boolean(this.activePoint.bookmarked),
                recoilCount: this.activePoint.recoilCount || 0,
                edgeCount: this.activePoint.edgeCount || 0
            } : null,
            lastTrainStats: { ...this.lastTrainStats },
            projection2D: this.projection2D,
            currentProj: this.ensemble.projectWithBasis(u, basis),
            qdAtlas: this.qdAtlas,
            ardRelevance: this.ardRelevance,
            svgdParticles: (this.svgdParticles || []).map(p => [...p]),
            svgdParticlesProj: (this.svgdParticles || []).map((p, idx) => {
                const pr = this.ensemble.projectWithBasis(p, basis);
                return pr ? { ...pr, u: p, idx } : null;
            }).filter(Boolean),
            geodesicProj: (this.smartState.geodesic?.waypoints || []).map(p => this.ensemble.projectWithBasis(p, basis)).filter(Boolean),
            geodesicBridgeMode: this.smartState.geodesicBridgeMode,
            smartPacing: this._buildSmartPacingSnapshot(),
            savedModes: this.getSavedModes(),
            activeSavedModeId: this.activeSavedModeId,
            hasUnsavedSavedModeEdits: this.hasUnsavedSavedModeEdits(),
            canBrowsePrev: this.mode === 'browse_is' && this._browseCursor > 0,
            browseStep: this.mode === 'browse_is' ? (this._browseCursor + 1) : 0,
            contourMap: this.contourMap,
            gpuInfo: this.gpuInfo,
            exploreTrialCount: this.trials.filter(t => t && (t.source !== 'telemetry' || t.fromNeuralU === true)).length,
            telemetryTrialCount: this.trials.filter(t => t && t.source === 'telemetry' && !t.fromNeuralU).length,
            duelCount: this.duelPairs.length,
            duelState: this._buildDuelUiSnapshot(basis),
            sweepState: this._buildSweepUiSnapshot(basis),
            canUndo: this._undoStack.length > 0,
            undoLabel: this._undoStack.length > 0 ? (this._undoStack[this._undoStack.length - 1].label || '') : '',
            lastEventMessage: this.lastEventMessage,
            busyTraining: this._busyTraining
        };
    }

    getLightUiSnapshot(nowMs = Date.now()) {
        const u = this.getCurrentCoordinate();
        const pred = this.mode === 'smart' && this.smartState.lastStepMs
            ? { muMean: this.smartState.muMean, muStd: this.smartState.muStd, pBadMean: this.smartState.pBadMean }
            : this._predictSurrogate(u);
        const dwellSec = this.activePoint ? Math.round(this._getEffectiveDwellSec(this.activePoint, nowMs) * 10) / 10 : 0;
        const basis = this.projection2D?.basis || null;
        return {
            mode: this.mode,
            active: this.isActive(),
            xfSeq: this.xfSeq,
            readiness: this.getReadiness(),
            config: { ...this.config, lockedDims: { ...(this.config.lockedDims || {}) } },
            currentU: u,
            readableParams: decodeCoordinateToReadableParams(u),
            perceptualNiche: computePerceptualDescriptor(u),
            prediction: {
                muMean: Math.round(pred.muMean * 1000) / 1000,
                muStd: Math.round(pred.muStd * 1000) / 1000,
                pBadMean: Math.round((pred.pBadUcb ?? pred.pBadMean) * 1000) / 1000
            },
            activePoint: this.activePoint ? {
                dwellSec,
                bookmarked: Boolean(this.activePoint.bookmarked),
                recoilCount: this.activePoint.recoilCount || 0,
                edgeCount: this.activePoint.edgeCount || 0
            } : null,
            lastTrainStats: { ...this.lastTrainStats },
            currentProj: this.ensemble.projectWithBasis(u, basis),
            trailProj: (this.smartState.historyRing || []).map(pt => this.ensemble.projectWithBasis(pt, basis)).filter(Boolean),
            geodesicProj: (this.smartState.geodesic?.waypoints || []).map(pt => this.ensemble.projectWithBasis(pt, basis)).filter(Boolean),
            geodesicBridgeMode: this.smartState.geodesicBridgeMode,
            smartPacing: this._buildSmartPacingSnapshot(),
            activeSavedModeId: this.activeSavedModeId,
            hasUnsavedSavedModeEdits: this.hasUnsavedSavedModeEdits(),
            canBrowsePrev: this.mode === 'browse_is' && this._browseCursor > 0,
            browseStep: this.mode === 'browse_is' ? (this._browseCursor + 1) : 0,
            duelCount: this.duelPairs.length,
            duelState: this._buildDuelUiSnapshot(basis),
            sweepState: this._buildSweepUiSnapshot(basis),
            canUndo: this._undoStack.length > 0,
            undoLabel: this._undoStack.length > 0 ? (this._undoStack[this._undoStack.length - 1].label || '') : '',
            lastEventMessage: this.lastEventMessage,
            busyTraining: this._busyTraining
        };
    }

    _emitChange(nowMs = Date.now()) {
        if (!this.onStateChange && this._stateListeners.size === 0) return;
        const snap = this.getStatusSnapshot(nowMs);
        if (this.onStateChange) {
            try { this.onStateChange(snap); } catch (_) {}
        }
        for (const fn of this._stateListeners) {
            try { fn(snap); } catch (_) {}
        }
    }

    _emitEvent(kind, message, extra = {}) {
        this.lastEventMessage = message;
        const ev = { kind, message, ...extra };
        if (this.onEvent) {
            try { this.onEvent(ev); } catch (_) {}
        }
        for (const fn of this._eventListeners) {
            try { fn(ev); } catch (_) {}
        }
    }

    async setMode(nextMode, nowMs = Date.now()) {
        const validModes = ['explore', 'frontier', 'duel', 'sweep', 'browse_is', 'smart'];
        const clean = validModes.includes(nextMode) ? nextMode : 'off';
        if (clean === 'smart' && !this.getReadiness().canUseSmart) {
            this._emitEvent('blocked', 'Collect at least 25 trials (or enable Early Preview) before Smart Mode.');
            return { ok: false, reason: 'not_ready', mode: this.mode };
        }
        if (clean === this.mode) return { ok: true, mode: this.mode };

        const epoch = ++this._modeEpoch;
        const prevCoord = this.isActive() ? this.getCurrentCoordinate() : null;

        // Finalize any active Explore/Frontier point when leaving (never when leaving duel, sweep, or browse_is)
        if ((this.mode === 'explore' || this.mode === 'frontier') && this.activePoint) {
            const effDwell = this._getEffectiveDwellSec(this.activePoint, nowMs);
            const skipDisarmedPhantom = Boolean(
                this.activePoint.sawTelemetry &&
                effDwell < 0.5 &&
                !this.activePoint.bookmarked &&
                (this.activePoint.recoilCount || 0) === 0
            );
            if (!skipDisarmedPhantom) {
                await this._finalizeActivePoint('mode_switch', nowMs, false);
                if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            }
        }
        if (this.mode === 'duel' && clean !== 'duel') {
            this.duelState.refineAnchorU = null;
            this.duelState.refineLabel = '';
        }

        if (clean === 'smart' || clean === 'sweep') {
            this._motionLastMs = null;
            this._motionPhase01 = 0.0;
            this.smartState._discreteState = null;
            this.sweepState._discreteState = null;
        } else {
            this._motionLastMs = null;
            this._motionPhase01 = 0.0;
        }

        if (clean === 'explore') {
            const initial = await this._suggestNextCoordinateSyncOrWorker();
            if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            this.mode = clean;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(initial.u, initial.prediction, nowMs);
            this._emitEvent('mode', 'Knob Explorer active — short-click knob for next X, double-click for Sweet Spot ★.');
        } else if (clean === 'frontier') {
            const initial = await this._suggestNextCoordinateSyncOrWorker({
                strategyOverride: 'frontier',
                explorationRatioOverride: 0.85,
                minDistOverride: 0.16
            });
            if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            this.mode = clean;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(initial.u, initial.prediction, nowMs);
            this._emitEvent('mode', '🔭 Novelty Tour active — touring the safest unexplored niches in 25D space.');
        } else if (clean === 'duel') {
            const anchorU = prevCoord ? sanitizeCoordinate(prevCoord) : (await this._pickBestSafeSeed()).u;
            const chal = await this._suggestDuelChallenger(anchorU, { doTrain: false, round: 1 });
            if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            this.mode = clean;
            this._installDuelPair(anchorU, chal.u, { round: 1, championStreak: 0, nowMs });
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(anchorU, this.duelState.predA, nowMs);
            this._emitEvent('mode', '⚔️ A/B Duel Mode active — press 1 / 2 (or knob click) to compare, then vote A / Tie / B.');
        } else if (clean === 'sweep') {
            const nextRound = (this.sweepState.round || 0) + 1;
            const ridge = await this._planRidgeSweep(nextRound, { anchorU: prevCoord });
            if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            this.mode = clean;
            this._installRidgeSweep(ridge, { round: nextRound, nowMs });
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            const u0 = this.evalRidgeSweepCoordinate(this.sweepState.s);
            this._startActivePoint(u0, null, nowMs);
            this._emitEvent('mode', '📈 1D Ridge Sweep active — feel the sweep glide, press Space (or click knob) at the peak!');
        } else if (clean === 'browse_is') {
            this.mode = clean;
            this._browseHistoryRing = [];
            this._browseCursor = -1;
            const pick = this._sampleNextISPoint(nowMs);
            this._browseHistoryRing.push([...pick.u]);
            this._browseCursor = 0;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(pick.u, pick.prediction, nowMs);
            this._emitEvent('mode', '🧭 Browse iS active (no training) — short-click = Next iS point • double-click = Save as Mode.');
        } else if (clean === 'smart') {
            const start = await this._pickBestSafeSeed();
            if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded', mode: this.mode };
            this.mode = clean;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this.smartState.x = sanitizeCoordinate(start.u);
            this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
            this.smartState.historyRing = [this.smartState.x];
            this.smartState.recentTargetCells = [computePerceptualDescriptor(this.smartState.x).cellIdx];
            this.smartState.recentTargetCoords = [[...this.smartState.x]];
            this.smartState.lastHistoryPushMs = nowMs;
            this.smartState.lastStepMs = nowMs;
            this.smartState.geodesic = null;
            this.smartState.geodesicPending = false;
            this.smartState.nextGeodesicAtMs = 0;
            this.smartState.lastIslandAnchorU = [...this.smartState.x];
            this.smartState.pendingTransitionFromU = null;
            this.smartState.lastIslandDestU = [...this.smartState.x];
            this.smartState.lastIslandArrivedMs = nowMs;
            this.smartState.lastIslandFeedbackLogged = false;
            this.smartState.islandDwellUntilMs = 0;
            const sust = getNicheSustainability(this.transitionModel, this.smartState.x);
            this.smartState.curSustainability = sust.score;
            this.smartState.curSustObservations = sust.observations;
            this.smartState.pacingMult = this.config.useSmartPacing !== false ? sust.pacingMult : 1.0;
            this._startActivePoint(this.smartState.x, start.prediction, nowMs);
            this._requestNextGeodesic(nowMs);
            this._emitEvent('mode', 'Smart Mode active — Geodesic & Contrast Choreography across Ideal Sensation Space (iS).');
        } else {
            this.mode = clean;
            this._clearPendingClickTimer();
            this.activePoint = null;
            this._emitEvent('mode', 'Neural iS Mode off (returned to standard / saved FOC-Stim modes).');
        }

        this._emitChange(nowMs);
        return { ok: true, mode: this.mode };
    }

    async _pickBestSafeSeed() {
        const duelPseudo = extractDuelPseudoTrials(this.duelPairs);
        const pool = [...this.trials, ...duelPseudo]
            .filter(t => t && Array.isArray(t.u) && (t.aversion ?? 0) < 0.25)
            .sort((a, b) => (b.reward || 0) - (a.reward || 0));
        if (pool[0] && Array.isArray(pool[0].u)) {
            const u = this._sanitizeAndConstrainCoordinate(pool[0].u);
            return { u, prediction: this._predictSurrogate(u) };
        }
        if (Array.isArray(this.qdAtlas?.elites) && this.qdAtlas.elites.length > 0 && Array.isArray(this.qdAtlas.elites[0].u)) {
            const u = this._sanitizeAndConstrainCoordinate(this.qdAtlas.elites[0].u);
            return { u, prediction: this._predictSurrogate(u) };
        }
        return await this._suggestNextCoordinateSyncOrWorker();
    }

    async _suggestNextCoordinateSyncOrWorker(options = {}) {
        const recentCoords = this.trials.slice(-24).map(t => t.u);
        const strategy = options.strategyOverride || (this.mode === 'frontier' ? 'frontier' : this.config.strategy);
        const explorationRatio = Number.isFinite(Number(options.explorationRatioOverride))
            ? Number(options.explorationRatioOverride)
            : (strategy === 'frontier' ? 0.85 : Math.max(0.15, Math.min(0.85, (this.config.beta - 0.3) / 2.2)));
        const minDist = Number.isFinite(Number(options.minDistOverride))
            ? Number(options.minDistOverride)
            : (strategy === 'frontier' ? 0.16 : 0.08);
        const res = await this._callWorker('trainAndSuggest', {
            ...this._buildWorkerDataFields(),
            doTrain: false,
            suggest: true,
            explorationRatio,
            strategy,
            beta: this.config.beta,
            maxAversion: this.config.maxAversion,
            lockedDims: this.config.lockedDims,
            recentCoords,
            minDist,
            smartTrail: this.smartState.historyRing
        });
        this._applyWorkerResult(res);
        if (res?.suggestion?.u) {
            const u = this._sanitizeAndConstrainCoordinate(res.suggestion.u);
            return { ...res.suggestion, u };
        }
        const fb = this._sanitizeAndConstrainCoordinate(this.prototypes[Math.floor(Math.random() * this.prototypes.length)]?.u || getDefaultCoordinate());
        return { u: fb, prediction: this._predictSurrogate(fb) };
    }

    _startActivePoint(u, prediction = null, nowMs = Date.now()) {
        const constrainedU = this._sanitizeAndConstrainCoordinate(u);
        this.activePoint = {
            u: constrainedU,
            startedAtMs: nowMs,
            accumArmedMs: 0,
            lastArmedTickMs: (this._lastKnownArmed && !this._dwellPaused) ? nowMs : null,
            sawTelemetry: false,
            recoilCount: 0,
            bookmarked: false,
            bookmarkLogged: false,
            edgeCount: 0,
            clampedTicks: 0,
            totalTicks: 0,
            knobSamples: [],
            prediction: prediction || this._predictSurrogate(constrainedU)
        };
    }

    _pushTrial(trial) {
        this.trials.push(trial);
        this._readinessDirty = true;
        this._workerTrialsDirty = true;
        if (this.trials.length > MAX_TRIALS_STORED) {
            const evictIdx = this.trials.findIndex(t => !t.bookmarked && (t.aversion ?? 0) < 0.85);
            this.trials.splice(evictIdx >= 0 ? evictIdx : 0, 1);
        }
    }

    async _finalizeActivePoint(endReason = 'click', nowMs = Date.now(), doSuggest = true) {
        if (!this.activePoint) return null;
        const pt = this.activePoint;
        const dwellSec = this._getEffectiveDwellSec(pt, nowMs);
        const clampedFrac = pt.totalTicks > 0 ? (pt.clampedTicks / pt.totalTicks) : 0;
        const { reward, aversion, potSlope, isRecoil, quickSkip } = computeTrialReward({
            ...pt,
            dwellSec,
            clampedFrac
        }, endReason);

        let trial = null;
        let addedImplicitPair = false;
        const skipDuplicateBookmark = Boolean(pt.bookmarkLogged && endReason !== 'recoil');
        const isCensored = (
            endReason === 'edge' ||
            endReason === 'summit' ||
            endReason === 'disarm_good' ||
            (endReason === 'mode_switch' && dwellSec >= 10)
        );
        if (!skipDuplicateBookmark) {
            const prevTrialSnapshot = this._prevSessionTrial;
            trial = {
                id: `tr_${nowMs}_${Math.floor(Math.random() * 1000)}`,
                ts: nowMs,
                u: sanitizeCoordinate(pt.u),
                dwellSec: Number(dwellSec.toFixed(1)),
                reward,
                aversion,
                potSlope,
                isRecoil: Boolean(isRecoil),
                quickSkip: Boolean(quickSkip),
                censored: isCensored,
                bookmarked: Boolean(pt.bookmarked),
                recoilCount: pt.recoilCount || 0,
                edgeCount: pt.edgeCount || 0,
                clampedFrac: Number(clampedFrac.toFixed(2)),
                weight: pt.bookmarked ? 1.4 : (pt.recoilCount > 0 ? 1.2 : 1.0),
                source: this.mode === 'smart' ? 'smart' : (this.mode === 'frontier' ? 'frontier' : 'explore')
            };
            this._pushTrial(trial);
            recordNicheSustainability(this.transitionModel, trial.u, {
                dwellSec,
                isRecoil,
                quickSkip,
                bookmarked: Boolean(pt.bookmarked),
                edgeCount: pt.edgeCount || 0
            });

            // Mine implicit within-session transition duel
            const prev = this._prevSessionTrial;
            if (prev && coordinateDistance(prev.u, trial.u) > 0.04) {
                const transScore = Math.max(-1.5, Math.min(1.8,
                    (Number(trial.reward) || 0) * 0.75 + (trial.bookmarked ? 0.45 : 0) - (trial.isRecoil ? 0.65 : 0)
                ));
                recordTransitionOutcome(this.transitionModel, prev.u, trial.u, transScore, trial.bookmarked ? 1.3 : 1.0);
                const prevBad = prev.dwellSec < 15 && !prev.bookmarked && (prev.edgeCount || 0) === 0;
                const curGood = trial.dwellSec >= 40 || trial.bookmarked || (trial.edgeCount || 0) > 0;
                const curBad = trial.dwellSec < 15 && !trial.bookmarked && (trial.edgeCount || 0) === 0;
                const prevGood = prev.dwellSec >= 40 || prev.bookmarked || (prev.edgeCount || 0) > 0;
                const avDuel = Boolean(prev.isRecoil || trial.isRecoil);
                if (prevBad && curGood) {
                    this.implicitPairs.push({ uWin: trial.u, uLose: prev.u, weight: 1.0, aversionDuel: avDuel });
                    this._workerPairsDirty = true;
                    addedImplicitPair = true;
                } else if (prevGood && curBad) {
                    this.implicitPairs.push({ uWin: prev.u, uLose: trial.u, weight: 1.0, aversionDuel: avDuel });
                    this._workerPairsDirty = true;
                    addedImplicitPair = true;
                }
                if (this.implicitPairs.length > 500) this.implicitPairs.shift();
            }
            this._prevSessionTrial = trial;
            this._pushUndoEntry({
                kind: 'trial',
                label: `Explore trial (${trial.dwellSec}s, r=${trial.reward})`,
                prevMode: this.mode,
                prevPointU: [...trial.u],
                prevSessionTrial: prevTrialSnapshot,
                trialId: trial.id,
                addedImplicitPair
            });
        }

        if (!doSuggest) {
            return { trial, suggestion: null };
        }

        this._busyTraining = true;
        this._emitChange(nowMs);
        try {
            const recentCoords = this.trials.slice(-24).map(t => t.u);
            const isFrontier = this.mode === 'frontier';
            const explorationRatio = isFrontier
                ? 0.85
                : Math.max(0.15, Math.min(0.85, (this.config.beta - 0.3) / 2.2));
            const res = await this._callWorker('trainAndSuggest', {
                ...this._buildWorkerDataFields(),
                doTrain: true,
                epochs: 22,
                maxSteps: 64,
                suggest: true,
                currentX: pt.u,
                explorationRatio,
                strategy: isFrontier ? 'frontier' : this.config.strategy,
                frontierMode: isFrontier,
                beta: this.config.beta,
                maxAversion: this.config.maxAversion,
                lockedDims: this.config.lockedDims,
                recentCoords,
                minDist: isFrontier ? 0.16 : 0.08,
                smartTrail: this.smartState.historyRing
            });
            this._applyWorkerResult(res);
            this.scheduleSaveState();
            return { trial, suggestion: res?.suggestion || null };
        } finally {
            this._busyTraining = false;
        }
    }

    _clearPendingClickTimer() {
        if (this._pendingClickTimer) {
            clearTimeout(this._pendingClickTimer);
            this._pendingClickTimer = null;
        }
    }

    /**
     * Ingests live 10 Hz ESP32 telemetry to detect rotary knob clicks, double-clicks,
     * fast downward knob recoils, and hardware headroom clamping.
     */
    onTelemetryUpdate(telem, nowMs = Date.now(), options = {}) {
        if (!telem || typeof telem !== 'object') return;
        const armed = Boolean(options.armed ?? telem.armed);
        this._lastKnownArmed = armed;
        const btnSeq = Number(telem.btn_seq);

        if (Number.isFinite(btnSeq)) {
            if (this._lastBtnSeq === null) {
                this._lastBtnSeq = btnSeq;
            } else if (btnSeq < this._lastBtnSeq) {
                this._lastBtnSeq = btnSeq;
            } else if (btnSeq > this._lastBtnSeq) {
                const delta = btnSeq - this._lastBtnSeq;
                this._lastBtnSeq = btnSeq;
                const holdMs = Number(telem.btn_ms) || 0;
                const gestureBlocked = !armed || telem.latch || telem.sa_pend || !this.isActive() || holdMs >= LONG_PRESS_IGNORE_MS;
                if (!gestureBlocked) {
                    if (delta >= 2 || this._pendingClickTimer) {
                        this._clearPendingClickTimer();
                        this.handleDoubleClickSweetSpot(nowMs);
                    } else {
                        this._pendingClickTimer = setTimeout(() => {
                            this._pendingClickTimer = null;
                            this.handleShortClickNext(Date.now());
                        }, this._doubleClickWindowMs);
                    }
                }
            }
        }

        // Auto-resume activePoint when user re-arms after a disarm without switching Neural iS modes
        if (this.isActive() && armed && !this.activePoint) {
            this._startActivePoint(this.getCurrentCoordinate(), null, nowMs);
            this.activePoint.sawTelemetry = true;
            this.activePoint.lastArmedTickMs = this._dwellPaused ? null : nowMs;
        }

        if (this.activePoint) {
            this.activePoint.sawTelemetry = true;
            if (armed && !this._dwellPaused) {
                if (this.activePoint.lastArmedTickMs === null) {
                    this.activePoint.lastArmedTickMs = nowMs;
                }
            } else if (this.activePoint.lastArmedTickMs !== null) {
                this.activePoint.accumArmedMs = (this.activePoint.accumArmedMs || 0) + Math.max(0, nowMs - this.activePoint.lastArmedTickMs);
                this.activePoint.lastArmedTickMs = null;
            }
        }

        if (!this.isActive() || !armed || !this.activePoint) {
            if (this._knobRing.length > 0) this._knobRing = [];
            return;
        }

        // Track hardware headroom / peel clamping & knob samples on active point
        this.activePoint.totalTicks += 1;
        const peel = Array.isArray(telem.peel) ? telem.peel : [0, 0, 0, 0];
        if ((Number(telem.volt_util) || 0) > 0.96 || peel.some(p => Number(p) >= 2)) {
            this.activePoint.clampedTicks += 1;
        }
        const pot = Number(telem.knob_pct);
        if (Number.isFinite(pot)) {
            const tSec = this._getEffectiveDwellSec(this.activePoint, nowMs);
            if (this.activePoint.knobSamples.length === 0 || (tSec - this.activePoint.knobSamples[this.activePoint.knobSamples.length - 1].tSec) >= 1.0) {
                this.activePoint.knobSamples.push({ tSec, val: pot });
            }

            // Built-in fast downward recoil detector (>= 10% drop within <= 1.5s)
            // Ignore watchdog/latch/zero-pot dropout glitches so hardware recovery never logs false recoils.
            const zeroGlitch = pot <= 0.5 && telem.stm32_play === false;
            if (!zeroGlitch) {
                this._knobRing.push({ ms: nowMs, pot });
                while (this._knobRing.length > 0 && (nowMs - this._knobRing[0].ms) > 2000) {
                    this._knobRing.shift();
                }
            }
            const suppressRecoil = Boolean(
                !this.isTrainingMode() ||
                options.inDrop ||
                telem.breather ||
                telem.wd_trip ||
                telem.latch ||
                zeroGlitch ||
                (nowMs - this._lastRecoilAtMs) < 3000
            );
            if (!suppressRecoil) {
                let maxPot15 = pot;
                for (const r of this._knobRing) {
                    if ((nowMs - r.ms) <= 1500 && r.pot > maxPot15) maxPot15 = r.pot;
                }
                if ((maxPot15 - pot) >= 10.0) {
                    this._lastRecoilAtMs = nowMs;
                    this.recordRecoil(nowMs);
                }
            }
        }
    }

    async handleShortClickNext(nowMs = Date.now()) {
        if (!this.isActive() || this._clickInFlight) return null;
        this._clickInFlight = true;
        const epoch = this._modeEpoch;
        try {
            if (this.mode === 'explore' || this.mode === 'frontier') {
                const activeMode = this.mode;
                const res = await this._finalizeActivePoint('click', nowMs, true);
                if (this._modeEpoch !== epoch || this.mode !== activeMode) return null;
                const nextU = res?.suggestion?.u || this.prototypes[Math.floor(Math.random() * this.prototypes.length)].u;
                this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
                this._startActivePoint(nextU, res?.suggestion?.prediction || null, nowMs);
                const prefix = activeMode === 'frontier' ? '🧭 Frontier Novelty' : 'Sampled X\'';
                const msg = res?.trial
                    ? `${prefix} (#${this.trials.length + 1}) • scored previous (${res.trial.dwellSec}s -> r=${res.trial.reward})`
                    : `${prefix} (#${this.trials.length + 1}) • bookmarked point preserved`;
                this._emitEvent('next', msg);
                this._emitChange(nowMs);
                return { mode: activeMode, nextU, prevTrial: res?.trial || null };
            }
            if (this.mode === 'sweep') {
                return await this.stampRidgeSweepPeak({ saveMode: false }, nowMs);
            }
            if (this.mode === 'duel') {
                return this.toggleDuelSlot(nowMs);
            }
            if (this.mode === 'browse_is') {
                // Read-only iS exploration: jump to a fresh safe peak inside iS without recording trials or retraining
                let nextU;
                let pred = null;
                if (this._browseCursor >= 0 && this._browseCursor < this._browseHistoryRing.length - 1) {
                    this._browseCursor += 1;
                    nextU = sanitizeCoordinate(this._browseHistoryRing[this._browseCursor]);
                    pred = this._predictSurrogate(nextU);
                } else {
                    const pick = this._sampleNextISPoint(nowMs);
                    nextU = sanitizeCoordinate(pick.u);
                    pred = pick.prediction;
                    this._browseHistoryRing.push([...nextU]);
                    if (this._browseHistoryRing.length > MAX_BROWSE_HISTORY) {
                        this._browseHistoryRing.shift();
                    }
                    this._browseCursor = this._browseHistoryRing.length - 1;
                }
                this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
                this._startActivePoint(nextU, pred, nowMs);
                this._emitEvent('next', `🧭 Browse iS #${this._browseCursor + 1} (no training • pred μ=${(pred?.muMean ?? 0).toFixed(2)})`);
                this._emitChange(nowMs);
                return { mode: 'browse_is', nextU, trained: false };
            }
            if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
                // Record negative transition feedback if nudged away quickly (< 12s) after arriving at an island
                if (this.smartState.lastIslandAnchorU && !this.smartState.lastIslandFeedbackLogged) {
                    const dwellAtIslandMs = Math.max(0, nowMs - (this.smartState.lastIslandArrivedMs || nowMs));
                    if (dwellAtIslandMs < 12000) {
                        const destU = this.smartState.lastIslandDestU || this.smartState.x;
                        if (coordinateDistance(this.smartState.lastIslandAnchorU, destU) > 0.04) {
                            recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, destU, -0.65, 1.0);
                        }
                        this.smartState.lastIslandFeedbackLogged = true;
                    }
                }
                // Nudge Smart Mode to a fresh iS peak without misattributing morphed dwell to one endpoint
                this.smartState.historyRing.push([...this.smartState.x]);
                if (this.smartState.historyRing.length > MAX_HISTORY_RING) this.smartState.historyRing.shift();
                const suggestion = await this._suggestNextCoordinateSyncOrWorker({
                    strategyOverride: this.config.strategy === 'frontier' ? 'qd_logei' : undefined
                });
                if (this._modeEpoch !== epoch || this.mode !== 'smart') return null;
                const nextU = sanitizeCoordinate(suggestion?.u || this.smartState.x);
                this.smartState.lastIslandAnchorU = [...this.smartState.x];
                this.smartState.pendingTransitionFromU = null;
                this.smartState.lastIslandDestU = [...nextU];
                this.smartState.lastIslandArrivedMs = nowMs;
                this.smartState.lastIslandFeedbackLogged = false;
                this.smartState.islandDwellUntilMs = 0;
                const sust = getNicheSustainability(this.transitionModel, nextU);
                this.smartState.curSustainability = sust.score;
                this.smartState.curSustObservations = sust.observations;
                this.smartState.pacingMult = this.config.useSmartPacing !== false ? sust.pacingMult : 1.0;
                this.smartState.x = nextU;
                this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
                this.smartState.geodesic = null;
                this.smartState._discreteState = null;
                this.smartState.nextGeodesicAtMs = nowMs + 4000;
                this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
                this._startActivePoint(this.smartState.x, suggestion?.prediction || null, nowMs);
                this._emitEvent('next', 'Smart Mode nudged to a fresh peak inside iS.');
                this._emitChange(nowMs);
                return { mode: 'smart', nextU: this.smartState.x };
            }
            return null;
        } finally {
            this._clickInFlight = false;
        }
    }

    handleBrowsePrev(nowMs = Date.now()) {
        if (this.mode !== 'browse_is' || this._browseCursor <= 0) return null;
        this._browseCursor -= 1;
        const prevU = sanitizeCoordinate(this._browseHistoryRing[this._browseCursor]);
        const pred = this._predictSurrogate(prevU);
        this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        this._startActivePoint(prevU, pred, nowMs);
        this._emitEvent('prev', `🧭 Stepped back to Browse iS #${this._browseCursor + 1} (no training).`);
        this._emitChange(nowMs);
        return { mode: 'browse_is', nextU: prevU, trained: false };
    }

    handleDoubleClickSweetSpot(nowMs = Date.now()) {
        if (!this.isActive()) return null;
        if (this.mode === 'sweep') {
            return this.stampRidgeSweepPeak({ sweetSpot: true, saveMode: true, stayPaused: true }, nowMs);
        }
        const u = this.getCurrentCoordinate();
        if (this.activePoint) {
            this.activePoint.bookmarked = true;
            this.activePoint.bookmarkLogged = true;
        }
        if (this.mode === 'smart' && this.smartState.lastIslandAnchorU) {
            recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, this.smartState.lastIslandDestU || u, 1.1, 1.35);
            this.smartState.lastIslandFeedbackLogged = true;
        }
        // In read-only Browse iS mode, double-click saves the sensation as a playable mode WITHOUT training the GP
        if (this.mode === 'browse_is') {
            const saved = this.saveCoordinateAsMode(u, {
                source: 'browse_is',
                autoFromSweetSpot: true,
                nowMs,
                silent: true
            });
            if (this.onSweetSpotBookmark) {
                try { this.onSweetSpotBookmark(u, nowMs); } catch (_) {}
            }
            this._emitEvent('bookmark', `★ Saved "${saved.mode.name}" as a playable mode (Browse iS — model untouched).`);
            this._emitChange(nowMs);
            return { bookmarked: true, u, savedMode: saved.mode, trained: false };
        }

        const dwellSec = this.mode === 'duel'
            ? 45
            : (this.activePoint ? Math.max(10, this._getEffectiveDwellSec(this.activePoint, nowMs)) : 30);
        const { reward } = computeTrialReward({ u, dwellSec, bookmarked: true }, 'bookmark');
        const bmTrialId = `bm_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        const trialSource = this.mode === 'smart' ? 'smart' : (this.mode === 'frontier' ? 'frontier' : (this.mode === 'sweep' ? 'sweep' : 'explore'));
        this._pushTrial({
            id: bmTrialId,
            ts: nowMs,
            u: sanitizeCoordinate(u),
            dwellSec: Number(dwellSec.toFixed(1)),
            reward,
            aversion: 0.0,
            bookmarked: true,
            recoilCount: 0,
            edgeCount: this.activePoint?.edgeCount || 0,
            clampedFrac: 0,
            weight: 1.5,
            source: trialSource
        });
        recordNicheSustainability(this.transitionModel, u, {
            dwellSec,
            isRecoil: false,
            quickSkip: false,
            bookmarked: true
        });

        // Automatically save every Sweet Spot as a playable custom mode
        const saved = this.saveCoordinateAsMode(u, {
            source: 'sweet_spot',
            autoFromSweetSpot: true,
            nowMs,
            silent: true
        });
        this._pushUndoEntry({
            kind: 'bookmark',
            label: `Sweet Spot "${saved.mode.name}"`,
            prevMode: this.mode,
            prevPointU: [...u],
            trialId: bmTrialId,
            savedModeIdCreated: saved.deduplicated ? null : saved.mode.id
        });

        if (this.onSweetSpotBookmark) {
            try { this.onSweetSpotBookmark(u, nowMs); } catch (_) {}
        }
        this._emitEvent('bookmark', `★ Sweet Spot bookmarked & saved as mode "${saved.mode.name}"!`);
        this._callWorker('trainAndSuggest', {
            ...this._buildWorkerDataFields(),
            doTrain: true,
            epochs: 16,
            maxSteps: 48,
            suggest: false,
            currentX: u,
            maxAversion: this.config.maxAversion,
            lockedDims: this.config.lockedDims,
            smartTrail: this.smartState.historyRing
        }).then((res) => {
            this._applyWorkerResult(res);
            this.scheduleSaveState();
            this._emitChange(Date.now());
        }).catch(() => {});
        this._emitChange(nowMs);
        return { bookmarked: true, u, savedMode: saved.mode };
    }

    markCurrentSweetSpot(nowMs = Date.now()) {
        if (!this.isActive()) return null;
        if (this.mode === 'sweep') {
            return this.stampRidgeSweepPeak({ sweetSpot: true, saveMode: true, stayPaused: true }, nowMs);
        }
        const u = this.getCurrentCoordinate();
        if (this.activePoint) {
            this.activePoint.bookmarked = true;
            this.activePoint.bookmarkLogged = true;
        }
        if (this.mode === 'smart' && this.smartState.lastIslandAnchorU) {
            recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, this.smartState.lastIslandDestU || u, 1.1, 1.35);
            this.smartState.lastIslandFeedbackLogged = true;
        }
        if (this.mode === 'browse_is') {
            const saved = this.saveCoordinateAsMode(u, {
                source: 'browse_is',
                autoFromSweetSpot: true,
                nowMs,
                silent: true
            });
            this._emitEvent('bookmark', `★ Saved "${saved.mode.name}" as a playable mode (Browse iS — model untouched).`);
            this._emitChange(nowMs);
            return { ok: true, bookmarked: true, u, savedMode: saved.mode, trained: false };
        }
        const dwellSec = this.mode === 'duel'
            ? 45
            : (this.activePoint ? Math.max(10, this._getEffectiveDwellSec(this.activePoint, nowMs)) : 30);
        const { reward } = computeTrialReward({
            u,
            dwellSec,
            bookmarked: true,
            edgeCount: this.activePoint?.edgeCount || 0
        }, 'bookmark');
        const bmTrialId = `bm_key_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        const trialSource = this.mode === 'smart' ? 'smart' : (this.mode === 'frontier' ? 'frontier' : 'explore');
        const trial = {
            id: bmTrialId,
            ts: nowMs,
            u: sanitizeCoordinate(u),
            dwellSec: Number(dwellSec.toFixed(1)),
            reward,
            aversion: 0.0,
            bookmarked: true,
            recoilCount: 0,
            edgeCount: this.activePoint?.edgeCount || 0,
            clampedFrac: 0,
            weight: 1.5,
            source: trialSource
        };
        this._pushTrial(trial);
        recordNicheSustainability(this.transitionModel, u, {
            dwellSec,
            isRecoil: false,
            quickSkip: false,
            bookmarked: true
        });
        const saved = this.saveCoordinateAsMode(u, {
            source: 'sweet_spot',
            autoFromSweetSpot: true,
            nowMs,
            silent: true
        });
        this._pushUndoEntry({
            kind: 'bookmark',
            label: `Sweet Spot "${saved.mode.name}"`,
            prevMode: this.mode,
            prevPointU: [...u],
            trialId: bmTrialId,
            savedModeIdCreated: saved.deduplicated ? null : saved.mode.id
        });
        this._emitEvent('bookmark', `★ Sweet Spot added & saved as mode "${saved.mode.name}".`);
        this._callWorker('trainAndSuggest', {
            ...this._buildWorkerDataFields(),
            doTrain: true,
            epochs: 16,
            maxSteps: 48,
            suggest: false,
            currentX: u,
            maxAversion: this.config.maxAversion,
            lockedDims: this.config.lockedDims,
            smartTrail: this.smartState.historyRing
        }).then((res) => {
            this._applyWorkerResult(res);
            this.scheduleSaveState();
            this._emitChange(Date.now());
        }).catch(() => {});
        this._emitChange(nowMs);
        return { ok: true, bookmarked: true, u, trial, savedMode: saved.mode };
    }

    recordRecoil(nowMs = Date.now()) {
        if (!this.isTrainingMode()) return;
        const u = this.getCurrentCoordinate();
        if (this.activePoint) this.activePoint.recoilCount += 1;
        const recTrialId = `rec_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        const trialSource = this.mode === 'smart' ? 'smart' : (this.mode === 'frontier' ? 'frontier' : (this.mode === 'sweep' ? 'sweep' : 'explore'));
        this._pushTrial({
            id: recTrialId,
            ts: nowMs,
            u: sanitizeCoordinate(u),
            dwellSec: 2.0,
            reward: -1.2,
            aversion: 1.0,
            isRecoil: true,
            quickSkip: false,
            bookmarked: false,
            recoilCount: 1,
            edgeCount: 0,
            clampedFrac: 0,
            weight: 1.25,
            source: trialSource
        });
        recordNicheSustainability(this.transitionModel, u, {
            dwellSec: 2.0,
            isRecoil: true,
            aversion: 1.0
        });
        if (this.mode === 'sweep') {
            const prevSweepSnapshot = {
                ...this.sweepState,
                startU: this.sweepState.startU ? [...this.sweepState.startU] : null,
                endU: this.sweepState.endU ? [...this.sweepState.endU] : null,
                manualOverrideU: Array.isArray(this.sweepState.manualOverrideU) ? [...this.sweepState.manualOverrideU] : null,
                waypoints: (this.sweepState.waypoints || []).map(w => [...w]),
                preview: (this.sweepState.preview || []).map(p => ({ ...p }))
            };
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = null;
            const wp = this.sweepState.waypoints || [];
            const sSafe = (this.sweepState.s ?? 0.5) >= 0.5 ? 0.0 : 1.0;
            const safeEnd = wp.length >= 2 ? (sSafe === 0.0 ? wp[0] : wp[wp.length - 1]) : null;
            this.sweepState.s = sSafe;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(this.evalRidgeSweepCoordinate(sSafe), null, nowMs);
            let pairId = null;
            if (safeEnd && coordinateDistance(safeEnd, u) >= 0.05) {
                pairId = `sw_rec_${nowMs}_${Math.floor(Math.random() * 1000)}`;
                this.duelPairs.push({
                    id: pairId,
                    ts: nowMs,
                    uWin: sanitizeCoordinate(safeEnd),
                    uLose: sanitizeCoordinate(u),
                    weight: 1.4,
                    aversionDuel: true,
                    source: 'sweep_recoil'
                });
                if (this.duelPairs.length > 500) this.duelPairs.shift();
                this._workerPairsDirty = true;
            }
            this._pushUndoEntry({
                kind: 'recoil',
                label: 'Sweep Recoil',
                prevMode: 'sweep',
                prevPointU: [...u],
                prevSweepState: prevSweepSnapshot,
                trialId: recTrialId,
                duelPairId: pairId
            });
            this._emitEvent('recoil', '⚠ Sweep Recoil — escaped to safer endpoint & rolling fresh 1D Ridge.');
            this._emitChange(nowMs);
            this.rerollRidgeSweep({ reason: 'recoil' }, nowMs).catch(() => {});
            return;
        }
        if (this.mode === 'duel' && this.duelState.uA && this.duelState.uB) {
            const recoiledSlot = this.duelState.activeSlot === 'B' ? 'B' : 'A';
            const recoiledU = sanitizeCoordinate(recoiledSlot === 'B' ? this.duelState.uB : this.duelState.uA);
            const otherU = sanitizeCoordinate(recoiledSlot === 'B' ? this.duelState.uA : this.duelState.uB);
            const prevDuelSnap = {
                uA: [...this.duelState.uA],
                uB: [...this.duelState.uB],
                activeSlot: this.duelState.activeSlot,
                round: this.duelState.round,
                championStreak: this.duelState.championStreak
            };
            const pair = {
                id: `duel_rec_${nowMs}`,
                ts: nowMs,
                uWin: otherU,
                uLose: recoiledU,
                weight: 1.45,
                isTie: false,
                aversionDuel: true,
                isExplicitDuel: true,
                tags: ['less_sting', 'recoil'],
                source: 'neural_duel'
            };
            this.duelPairs.push(pair);
            if (this.duelPairs.length > 500) this.duelPairs.shift();
            this._readinessDirty = true;
            this._workerPairsDirty = true;
            if (this.onDuelVerdict) {
                try { this.onDuelVerdict(pair, nowMs); } catch (_) {}
            }
            this._pushUndoEntry({
                kind: 'duel_recoil',
                label: `Duel Recoil (Pattern ${recoiledSlot})`,
                prevMode: 'duel',
                prevDuelState: prevDuelSnap,
                trialId: recTrialId,
                duelPairId: pair.id
            });
            const nextRound = (this.duelState.round || 0) + 1;
            const nextA = otherU;
            this.selectDuelSlot(recoiledSlot === 'B' ? 'A' : 'B', nowMs);
            this._suggestDuelChallenger(nextA, { doTrain: true, round: nextRound }).then((chal) => {
                if (this.mode === 'duel' && chal?.u) {
                    this._installDuelPair(nextA, chal.u, { round: nextRound, championStreak: 0, nowMs: Date.now() });
                    this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
                    this._startActivePoint(nextA, this.duelState.predA, Date.now());
                    this.scheduleSaveState();
                    this._emitChange(Date.now());
                }
            }).catch(() => {});
            this._emitEvent('recoil', `⚠ Recoil on Pattern ${recoiledSlot} — logged aversion duel & switched to safer pattern.`);
            this._emitChange(nowMs);
            return;
        }
        this._pushUndoEntry({
            kind: 'recoil',
            label: 'Hardware Recoil',
            prevMode: this.mode,
            prevPointU: [...u],
            trialId: recTrialId
        });
        if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
            this.smartState.historyRing.push([...u]);
            if (this.smartState.historyRing.length > MAX_HISTORY_RING) this.smartState.historyRing.shift();
            this.smartState.geodesic = null;
            this.smartState.nextGeodesicAtMs = nowMs + 2500;
            this.smartState.islandDwellUntilMs = 0;
            if (this.smartState.lastIslandAnchorU && !this.smartState.lastIslandFeedbackLogged) {
                recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, this.smartState.lastIslandDestU || u, -1.0, 1.3);
                this.smartState.lastIslandFeedbackLogged = true;
            }
        }
        this._emitEvent('recoil', '⚠ Recoil detected — marked region as aversive.');
        this._emitChange(nowMs);
    }

    /**
     * Explicit user "Too Sharp / Dislike" feedback: teaches the Aversion GP immediately
     * without requiring a physical knob yank, then smoothly crossfades away to a safer point.
     */
    async recordDislike(options = {}, nowMs = Date.now()) {
        if (!this.isActive()) return null;
        const sharp = options.sharp !== false;
        const u = this.getCurrentCoordinate();

        if (this.mode === 'browse_is') {
            return this.handleShortClickNext(nowMs);
        }

        if (this.mode === 'duel' && this.duelState.uA && this.duelState.uB) {
            const badSlot = this.duelState.activeSlot === 'B' ? 'B' : 'A';
            const winnerSlot = badSlot === 'B' ? 'A' : 'B';
            return await this.submitDuelVerdict(winnerSlot, { lessSting: sharp }, nowMs);
        }

        if (this.mode === 'sweep') {
            const dislikeId = `dis_${nowMs}_${Math.floor(Math.random() * 1000)}`;
            const prevSweepSnapshot = {
                ...this.sweepState,
                startU: this.sweepState.startU ? [...this.sweepState.startU] : null,
                endU: this.sweepState.endU ? [...this.sweepState.endU] : null,
                manualOverrideU: Array.isArray(this.sweepState.manualOverrideU) ? [...this.sweepState.manualOverrideU] : null,
                waypoints: (this.sweepState.waypoints || []).map(w => [...w]),
                preview: (this.sweepState.preview || []).map(p => ({ ...p }))
            };
            this._pushTrial({
                id: dislikeId,
                ts: nowMs,
                u: sanitizeCoordinate(u),
                dwellSec: 3.0,
                reward: sharp ? -1.05 : -0.65,
                aversion: sharp ? 0.92 : 0.35,
                isRecoil: sharp,
                quickSkip: !sharp,
                bookmarked: false,
                recoilCount: sharp ? 1 : 0,
                edgeCount: 0,
                clampedFrac: 0,
                weight: sharp ? 1.30 : 1.05,
                source: 'sweep'
            });
            recordNicheSustainability(this.transitionModel, u, {
                dwellSec: 3.0,
                isRecoil: sharp,
                quickSkip: !sharp,
                aversion: sharp ? 0.92 : 0.35
            });
            let pairId = null;
            const wp = this.sweepState.waypoints || [];
            if (wp.length >= 2) {
                const uStart = wp[0];
                const uEnd = wp[wp.length - 1];
                const safeEnd = coordinateDistance(u, uStart) >= coordinateDistance(u, uEnd) ? uStart : uEnd;
                if (coordinateDistance(safeEnd, u) >= 0.05) {
                    pairId = `sw_dis_${nowMs}_${Math.floor(Math.random() * 1000)}`;
                    this.duelPairs.push({
                        id: pairId,
                        ts: nowMs,
                        uWin: sanitizeCoordinate(safeEnd),
                        uLose: sanitizeCoordinate(u),
                        weight: sharp ? 1.35 : 0.95,
                        aversionDuel: Boolean(sharp),
                        source: 'sweep_dislike'
                    });
                    if (this.duelPairs.length > 500) this.duelPairs.shift();
                    this._workerPairsDirty = true;
                }
            }
            this._pushUndoEntry({
                kind: 'dislike',
                label: sharp ? 'Sweep Too Sharp' : 'Sweep Dislike',
                prevMode: this.mode,
                prevPointU: [...u],
                prevSweepState: prevSweepSnapshot,
                trialId: dislikeId,
                duelPairId: pairId
            });
            await this.rerollRidgeSweep({ reason: sharp ? 'dislike_sharp' : 'dislike' }, nowMs);
            return { ok: true, trialId: dislikeId, mode: 'sweep' };
        }

        const epoch = this._modeEpoch;
        const dislikeId = `dis_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        const trialSource = this.mode === 'smart' ? 'smart' : (this.mode === 'frontier' ? 'frontier' : 'explore');
        this._pushTrial({
            id: dislikeId,
            ts: nowMs,
            u: sanitizeCoordinate(u),
            dwellSec: 3.0,
            reward: sharp ? -1.05 : -0.65,
            aversion: sharp ? 0.92 : 0.35,
            isRecoil: sharp,
            quickSkip: !sharp,
            bookmarked: false,
            recoilCount: sharp ? 1 : 0,
            edgeCount: 0,
            clampedFrac: 0,
            weight: sharp ? 1.30 : 1.05,
            source: trialSource
        });
        recordNicheSustainability(this.transitionModel, u, {
            dwellSec: 3.0,
            isRecoil: sharp,
            quickSkip: !sharp,
            aversion: sharp ? 0.92 : 0.35
        });
        if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
            this.smartState.islandDwellUntilMs = 0;
            if (this.smartState.lastIslandAnchorU && !this.smartState.lastIslandFeedbackLogged) {
                recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, this.smartState.lastIslandDestU || u, sharp ? -1.0 : -0.65, 1.15);
                this.smartState.lastIslandFeedbackLogged = true;
            }
        }
        this._pushUndoEntry({
            kind: 'dislike',
            label: sharp ? 'Too Sharp / Sting' : 'Dislike Skip',
            prevMode: this.mode,
            prevPointU: [...u],
            trialId: dislikeId
        });

        this._busyTraining = true;
        this._emitChange(nowMs);
        try {
            const recentCoords = [...this.trials.slice(-24).map(t => t.u), u];
            const res = await this._callWorker('trainAndSuggest', {
                ...this._buildWorkerDataFields(),
                doTrain: true,
                epochs: 18,
                maxSteps: 48,
                suggest: true,
                currentX: u,
                explorationRatio: this.mode === 'frontier' ? 0.85 : Math.max(0.15, Math.min(0.85, (this.config.beta - 0.3) / 2.2)),
                strategy: this.mode === 'frontier' ? 'frontier' : this.config.strategy,
                frontierMode: this.mode === 'frontier',
                beta: this.config.beta,
                maxAversion: this.config.maxAversion,
                lockedDims: this.config.lockedDims,
                recentCoords,
                minDist: 0.12,
                smartTrail: this.smartState.historyRing
            });
            this._applyWorkerResult(res);
            if (this._modeEpoch !== epoch || !this.isActive()) return { ok: true, trialId: dislikeId };
            const nextU = this._sanitizeAndConstrainCoordinate(res?.suggestion?.u || (await this._pickBestSafeSeed()).u);
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
                this.smartState.lastIslandAnchorU = [...u];
                this.smartState.pendingTransitionFromU = null;
                this.smartState.lastIslandDestU = [...nextU];
                this.smartState.lastIslandArrivedMs = Date.now();
                this.smartState.lastIslandFeedbackLogged = false;
                this.smartState.islandDwellUntilMs = 0;
                const sust = getNicheSustainability(this.transitionModel, nextU);
                this.smartState.curSustainability = sust.score;
                this.smartState.curSustObservations = sust.observations;
                this.smartState.pacingMult = this.config.useSmartPacing !== false ? sust.pacingMult : 1.0;
                this.smartState.x = nextU;
                this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
                this.smartState.geodesic = null;
                this.smartState._discreteState = null;
                this.smartState.nextGeodesicAtMs = nowMs + 4000;
            }
            this._startActivePoint(nextU, res?.suggestion?.prediction || null, Date.now());
            this.scheduleSaveState();
            this._emitEvent('recoil', sharp ? '👎 Marked Too Sharp — Aversion GP updated & moved to safer sensation.' : '👎 Marked Dislike — moved to a fresh sensation.');
            this._emitChange(Date.now());
            return { ok: true, trialId: dislikeId, nextU };
        } finally {
            this._busyTraining = false;
            this._emitChange(Date.now());
        }
    }

    /**
     * Reverts the most recent trial, bookmark, recoil, dislike, or A/B duel vote
     * and restores the previous sensation coordinate / duel pair.
     */
    async undoLastAction(nowMs = Date.now()) {
        if (this._undoStack.length === 0 || this._busyTraining) return { ok: false, reason: 'empty_or_busy' };
        const entry = this._undoStack.pop();
        if (entry.trialId) {
            const idx = this.trials.findIndex(t => t && t.id === entry.trialId);
            if (idx >= 0) {
                this.trials.splice(idx, 1);
                this._readinessDirty = true;
                this._workerTrialsDirty = true;
            }
        }
        if (entry.addedImplicitPair && this.implicitPairs.length > 0) {
            this.implicitPairs.pop();
            this._workerPairsDirty = true;
        }
        if (entry.prevSessionTrial !== undefined) {
            this._prevSessionTrial = entry.prevSessionTrial;
        }
        const pairIds = Array.isArray(entry.duelPairIds)
            ? entry.duelPairIds
            : (entry.duelPairId ? [entry.duelPairId] : []);
        for (const pid of pairIds) {
            const dIdx = this.duelPairs.findIndex(p => p && p.id === pid);
            if (dIdx >= 0) {
                this.duelPairs.splice(dIdx, 1);
                this._readinessDirty = true;
                this._workerPairsDirty = true;
            }
        }
        if (entry.savedModeIdCreated) {
            const smIdx = this.savedModes.findIndex(m => m && m.id === entry.savedModeIdCreated);
            if (smIdx >= 0) this.savedModes.splice(smIdx, 1);
        }

        if (entry.prevSweepState && this.mode === 'sweep') {
            this.sweepState = {
                ...entry.prevSweepState,
                startU: entry.prevSweepState.startU ? [...entry.prevSweepState.startU] : null,
                endU: entry.prevSweepState.endU ? [...entry.prevSweepState.endU] : null,
                manualOverrideU: Array.isArray(entry.prevSweepState.manualOverrideU) ? [...entry.prevSweepState.manualOverrideU] : null,
                waypoints: (entry.prevSweepState.waypoints || []).map(w => [...w]),
                preview: (entry.prevSweepState.preview || []).map(p => ({ ...p }))
            };
            const restoreU = this.getCurrentCoordinate();
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(restoreU, null, nowMs);
        } else if (entry.prevDuelState && this.mode === 'duel') {
            this._installDuelPair(entry.prevDuelState.uA, entry.prevDuelState.uB, {
                round: entry.prevDuelState.round,
                championStreak: entry.prevDuelState.championStreak,
                nowMs
            });
            this.duelState.activeSlot = entry.prevDuelState.activeSlot || 'A';
            const restoreU = this.duelState.activeSlot === 'B' ? this.duelState.uB : this.duelState.uA;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(restoreU, null, nowMs);
        } else if (Array.isArray(entry.prevPointU) && this.isActive()) {
            const restoreU = sanitizeCoordinate(entry.prevPointU);
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
                this.smartState.x = restoreU;
                this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
                this.smartState.geodesic = null;
                this.smartState._discreteState = null;
            }
            this._startActivePoint(restoreU, null, nowMs);
        }

        if (this.trials.length > 0 || this._allPairs().length > 0) {
            await this.trainNow(16).catch(() => {});
        } else {
            this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
            this.ensemble = new FocStimNeuralEnsemble();
            this.qdAtlas = null;
            this.svgdParticles = [];
            this.ardRelevance = [];
            this.contourMap = null;
            this.projection2D = { points: [], current: null, trail: [] };
            await this._callWorker('reset', {}).catch(() => {});
            await this.saveState().catch(() => {});
        }
        this._emitEvent('undo', `↩ Undid: ${entry.label || 'last action'}.`);
        this._emitChange(Date.now());
        return { ok: true, undone: entry.label || entry.kind };
    }

    recordExcitationEvent(kind = 'edge', nowMs = Date.now()) {
        if (!this.isTrainingMode() || !this.activePoint) return;
        this.activePoint.edgeCount += 1;
        this._emitEvent('excitation', `Excitation event (${kind}) credited to current sensation.`);
    }

    async onDisarm(nowMs = Date.now()) {
        this._clearPendingClickTimer();
        this._lastKnownArmed = false;
        if (this.mode === 'browse_is' || this.mode === 'duel' || this.mode === 'sweep') {
            if (this.mode === 'duel' || this.mode === 'sweep') await this.saveState().catch(() => {});
            return;
        }
        if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
            // Never misattribute an entire morphed Smart Mode session to the single coordinate at disarm
            this.activePoint = null;
            await this.saveState().catch(() => {});
            this._emitChange(nowMs);
            return;
        }
        if ((this.mode === 'explore' || this.mode === 'frontier') && this.activePoint) {
            const dwellSec = this._getEffectiveDwellSec(this.activePoint, nowMs);
            if (!this.activePoint.sawTelemetry || dwellSec >= 0.5 || this.activePoint.bookmarked || (this.activePoint.recoilCount || 0) > 0) {
                const reason = dwellSec >= 15 ? 'disarm_good' : 'disarm';
                await this._finalizeActivePoint(reason, nowMs, false);
            }
            this.activePoint = null;
            await this.saveState().catch(() => {});
            this._emitChange(nowMs);
        }
    }

    /**
     * Allows user UI sliders to sculpt the current coordinate directly in real time.
     */
    setManualParams(readableParams, nowMs = Date.now()) {
        const nextU = encodeReadableParamsToCoordinate(readableParams);
        // Keep any locked dimensions synchronized to the user's explicit slider edits
        if (this.config.lockedDims && Object.keys(this.config.lockedDims).length > 0) {
            const nextLocks = { ...this.config.lockedDims };
            let lockChanged = false;
            for (const key of Object.keys(nextLocks)) {
                const d = Number(key);
                if (Number.isInteger(d) && d >= 0 && d < SENSATION_SPACE_DIM && Math.abs(nextU[d] - Number(nextLocks[key])) > 1e-4) {
                    nextLocks[d] = clamp01(nextU[d]);
                    lockChanged = true;
                }
            }
            if (lockChanged) this.config = { ...this.config, lockedDims: nextLocks };
        }
        if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
            this.smartState.x = nextU;
            this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
            this.smartState.geodesic = null;
            this.smartState._discreteState = null;
            this.smartState.nextGeodesicAtMs = nowMs + 3500;
        }
        if (this.mode === 'duel' && this.duelState.uA && this.duelState.uB) {
            if (this.duelState.activeSlot === 'B') this.duelState.uB = nextU;
            else this.duelState.uA = nextU;
            this._refreshDuelMetadata();
        }
        if (this.mode === 'off' && this.activeSavedModeId) {
            this._savedModeEditU = nextU;
        }
        if (this.activePoint) {
            this.activePoint.u = nextU;
            this.activePoint.prediction = this._predictSurrogate(nextU);
        } else if (this.isActive()) {
            this._startActivePoint(nextU, null, nowMs);
        } else if (!this.activeSavedModeId) {
            this._startActivePoint(nextU, null, nowMs);
        }
        this._emitChange(nowMs);
        return nextU;
    }

    saveManualSweetSpot(nowMs = Date.now()) {
        const u = this.getCurrentCoordinate();
        if (this.mode === 'browse_is') {
            const saved = this.saveCoordinateAsMode(u, {
                source: 'browse_is',
                autoFromSweetSpot: true,
                nowMs,
                silent: true
            });
            this._emitEvent('bookmark', `★ Saved "${saved.mode.name}" as a playable mode (Browse iS — model untouched).`);
            this._emitChange(nowMs);
            return u;
        }
        const manId = `man_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        this._pushTrial({
            id: manId,
            ts: nowMs,
            u: sanitizeCoordinate(u),
            dwellSec: this.mode === 'duel' ? 45 : 60,
            reward: 1.7,
            aversion: 0.0,
            bookmarked: true,
            recoilCount: 0,
            edgeCount: 0,
            clampedFrac: 0,
            weight: 1.4,
            source: 'manual'
        });
        const saved = this.saveCoordinateAsMode(u, {
            source: 'sculpted',
            autoFromSweetSpot: true,
            nowMs,
            silent: true
        });
        this._pushUndoEntry({
            kind: 'bookmark',
            label: `Sculpted Sweet Spot "${saved.mode.name}"`,
            prevMode: this.mode,
            prevPointU: [...u],
            trialId: manId,
            savedModeIdCreated: saved.deduplicated ? null : saved.mode.id
        });
        this._emitEvent('bookmark', `★ Sculpted Sweet Spot saved & added as mode "${saved.mode.name}".`);
        this.trainNow(24).catch(() => {});
        this._emitChange(nowMs);
        return u;
    }

    /**
     * Lifts a clicked 2D PCA map point (mapX, mapY) back to 25D using the exact same
     * manifold-lifted kernel interpolation as renderContourGrid.
     */
    lift2DMapPointToCoordinate(mapX, mapY) {
        const basis = this.projection2D?.basis;
        if (!basis || basis.fallback || !Array.isArray(basis.mean) || !Array.isArray(basis.pc1) || !Array.isArray(basis.pc2)) {
            return null;
        }
        const px = Number(mapX);
        const py = Number(mapY);
        if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
        const D = SENSATION_SPACE_DIM;
        const u = new Array(D);
        for (let d = 0; d < D; d++) {
            u[d] = clamp01(basis.mean[d] + px * basis.pc1[d] + py * basis.pc2[d]);
        }
        const anchors = (this.projection2D?.points || [])
            .filter(p => p && Array.isArray(p.u) && p.u.length === D && (p.aversion ?? 0) < 0.75)
            .sort((a, b) => ((b.bookmarked ? 2.0 : 0.0) + (Number(b.reward) || 0)) - ((a.bookmarked ? 2.0 : 0.0) + (Number(a.reward) || 0)))
            .slice(0, 24);
        if (anchors.length > 0) {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const p of (this.projection2D?.points || [])) {
                if (p.x < minX) minX = p.x;
                if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y;
                if (p.y > maxY) maxY = p.y;
            }
            const span = Math.max(0.2, Math.max(maxX - minX, maxY - minY));
            const bw = Math.max(1e-4, (span * 0.24) * (span * 0.24));
            let wSum = 0.05;
            const lifted = u.map(v => 0.05 * v);
            for (const a of anchors) {
                const dx = px - a.x;
                const dy = py - a.y;
                const w = Math.exp(-(dx * dx + dy * dy) / bw);
                wSum += w;
                for (let d = 0; d < D; d++) lifted[d] += w * a.u[d];
            }
            for (let d = 0; d < D; d++) u[d] = clamp01(lifted[d] / wSum);
        }
        return this._sanitizeAndConstrainCoordinate(u);
    }

    /**
     * Smoothly auditions any 25D coordinate (from 2D map click, SVGD island, or 36-Niche Atlas).
     */
    async auditionCoordinate(u, options = {}, nowMs = Date.now()) {
        if (!Array.isArray(u) || u.length !== SENSATION_SPACE_DIM) return null;
        const cleanU = this._sanitizeAndConstrainCoordinate(u);
        const pred = this._predictSurrogate(cleanU);
        const label = options.label || computePerceptualDescriptor(cleanU).cellLabel;
        if (this.mode === 'off') {
            this.mode = 'browse_is';
            this._browseHistoryRing = [[...cleanU]];
            this._browseCursor = 0;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(cleanU, pred, nowMs);
        } else if (this.mode === 'duel' && this.duelState.uA && this.duelState.uB) {
            if (this.duelState.activeSlot === 'B') this.duelState.uB = cleanU;
            else this.duelState.uA = cleanU;
            this._refreshDuelMetadata();
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(cleanU, pred, nowMs);
        } else if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = cleanU;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(cleanU, pred, nowMs);
        } else if (this.mode === 'browse_is') {
            this._browseHistoryRing = this._browseHistoryRing.slice(0, this._browseCursor + 1);
            this._browseHistoryRing.push([...cleanU]);
            if (this._browseHistoryRing.length > MAX_BROWSE_HISTORY) this._browseHistoryRing.shift();
            this._browseCursor = this._browseHistoryRing.length - 1;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(cleanU, pred, nowMs);
        } else {
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            if (this.mode === 'sweep') {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
            this.sweepState.manualOverrideU = sanitizeCoordinate(nextU);
        }
        if (this.mode === 'smart') {
                this.smartState.x = cleanU;
                this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
                this.smartState.geodesic = null;
                this.smartState._discreteState = null;
                this.smartState.nextGeodesicAtMs = nowMs + 4000;
            }
            this._startActivePoint(cleanU, pred, nowMs);
        }
        this._emitEvent('audition', `🎯 Auditioning ${label} (pred μ=${pred.muMean.toFixed(2)}, risk=${Math.round((pred.pBadUcb ?? pred.pBadMean) * 100)}%).`);
        this._emitChange(nowMs);
        return { ok: true, u: cleanU, prediction: pred };
    }

    async auditionNicheCell(cellIdx, nowMs = Date.now()) {
        const cleanIdx = Math.max(0, Math.min(35, Math.floor(Number(cellIdx) || 0)));
        const existing = this.qdAtlas?.cells?.[cleanIdx];
        if (existing && Array.isArray(existing.u)) {
            return await this.auditionCoordinate(existing.u, { label: `Elite: ${existing.cellLabel}` }, nowMs);
        }
        const seedU = synthesizeNicheSeedCoordinate(cleanIdx, {
            surrogate: this.gp.fitted ? this.gp : this.ensemble,
            lockedDims: this.config.lockedDims,
            stingFloorHzByPad: this.labPrior?.stingFloorHzByPad,
            maxAversion: this.config.maxAversion
        });
        const desc = computePerceptualDescriptor(seedU);
        return await this.auditionCoordinate(seedU, { label: `New Niche: ${desc.cellLabel}` }, nowMs);
    }

    evalRidgeSweepCoordinate(s = this.sweepState?.s ?? 0.5) {
        const wp = this.sweepState?.waypoints;
        if (!Array.isArray(wp) || wp.length < 2) {
            return this.getCurrentCoordinate();
        }
        const clampedS = Math.max(0, Math.min(1, Number(s) || 0));
        const raw = evalCatmullRomWaypoint(wp, clampedS) || wp[0];
        return this._sanitizeAndConstrainCoordinate(raw);
    }

    setRidgeSweepPosition(s, nowMs = Date.now(), options = {}) {
        const clampedS = Math.max(0, Math.min(1, Number(s) || 0));
        this.sweepState.s = clampedS;
        this.sweepState.manualOverrideU = null;
        if (options.pauseAutoPlay !== false) {
            this.sweepState.autoPlay = false;
            this.sweepState.paused = true;
        }
        this.sweepState.lastTickMs = nowMs;
        const u = this.evalRidgeSweepCoordinate(clampedS);
        const pred = this._predictSurrogate(u);
        this.sweepState.lastPred = pred;
        if (this.activePoint) {
            this.activePoint.u = u;
            this.activePoint.prediction = pred;
        } else if (this.mode === 'sweep') {
            this._startActivePoint(u, pred, nowMs);
        }
        if (!options.silent) this._emitChange(nowMs);
        return u;
    }

    setRidgeSweepAutoPlay(autoPlay, nowMs = Date.now()) {
        this.sweepState.autoPlay = Boolean(autoPlay);
        this.sweepState.paused = !this.sweepState.autoPlay;
        if (this.sweepState.autoPlay) {
            this.sweepState.manualOverrideU = null;
        }
        this.sweepState.lastTickMs = nowMs;
        this._emitChange(nowMs);
        return this.sweepState.autoPlay;
    }

    setRidgeSweepDuration(sec, nowMs = Date.now()) {
        const clamped = Math.max(6, Math.min(600, Number(sec) || 60));
        this.sweepState.durationSec = clamped;
        this.sweepState.effectiveDurationSec = clamped;
        this.config.sweepDurationSec = clamped;
        this.scheduleSaveState();
        this._emitChange(nowMs);
        return clamped;
    }

    setRidgeSweepBreathMode(mode, nowMs = Date.now()) {
        const nextMode = (mode === 'phase_slip') ? 'phase_slip' : 'crest_hold';
        this.sweepState.breathMode = nextMode;
        this.config.sweepBreathMode = nextMode;
        this.sweepState.breathPhaseState = 'gliding';
        this.scheduleSaveState();
        this._emitChange(nowMs);
        return nextMode;
    }

    _installRidgeSweep(ridge, options = {}) {
        if (!ridge || !Array.isArray(ridge.waypoints) || ridge.waypoints.length < 2) return null;
        const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
        const autoPlay = options.autoPlay !== undefined ? Boolean(options.autoPlay) : true;
        this.sweepState = {
            ...this.sweepState,
            waypoints: ridge.waypoints.map(w => [...w]),
            preview: Array.isArray(ridge.preview) ? ridge.preview.map(p => ({ ...p })) : [],
            startU: ridge.startU ? [...ridge.startU] : [...ridge.waypoints[0]],
            endU: ridge.endU ? [...ridge.endU] : [...ridge.waypoints[ridge.waypoints.length - 1]],
            lineType: ridge.lineType || 'gp_ray',
            summaryA: ridge.summaryA || '',
            summaryB: ridge.summaryB || '',
            diffSummary: ridge.diffSummary || '',
            round: options.round ?? ((this.sweepState.round || 0) + 1),
            s: 0.0,
            dir: 1,
            autoPlay,
            paused: !autoPlay,
            manualOverrideU: null,
            lastTickMs: nowMs,
            lastPredMs: nowMs,
            _discreteState: null
        };
        const u0 = this.evalRidgeSweepCoordinate(0);
        this.sweepState.lastPred = this._predictSurrogate(u0);
        return this.sweepState;
    }

    async _planRidgeSweep(roundOrOpts = null, options = {}) {
        let round;
        let opts;
        if (roundOrOpts && typeof roundOrOpts === 'object') {
            opts = roundOrOpts;
            round = opts.round ?? ((this.sweepState.round || 0) + 1);
        } else {
            opts = options && typeof options === 'object' ? options : {};
            round = Number.isFinite(Number(roundOrOpts)) ? Number(roundOrOpts) : ((this.sweepState.round || 0) + 1);
        }
        const res = await this._callWorker('planRidgeSweep', {
            ...this._buildWorkerDataFields(),
            round,
            lineType: opts.lineType || 'auto',
            anchorU: opts.anchorU || null,
            refineRadius: opts.refineRadius || null,
            lockedDims: this.config.lockedDims,
            maxAversion: this.config.maxAversion
        });
        return res?.ridge || null;
    }

    async stampRidgeSweepPeak(options = {}, nowMs = Date.now()) {
        if (this.mode !== 'sweep' || this._busyTraining || this._sweepInFlight) return null;
        this._sweepInFlight = true;
        const epoch = this._modeEpoch;
        const uPeak = this.getCurrentCoordinate();
        const isSweet = Boolean(options.sweetSpot);
        const saveMode = Boolean(options.saveMode || isSweet);
        const dwellSec = this.activePoint ? Math.max(12, this._getEffectiveDwellSec(this.activePoint, nowMs)) : 28;
        const { reward } = computeTrialReward({ u: uPeak, dwellSec, bookmarked: isSweet }, isSweet ? 'bookmark' : 'click');

        const prevSweepSnapshot = {
            ...this.sweepState,
            startU: this.sweepState.startU ? [...this.sweepState.startU] : null,
            endU: this.sweepState.endU ? [...this.sweepState.endU] : null,
            manualOverrideU: Array.isArray(this.sweepState.manualOverrideU) ? [...this.sweepState.manualOverrideU] : null,
            waypoints: (this.sweepState.waypoints || []).map(w => [...w]),
            preview: (this.sweepState.preview || []).map(p => ({ ...p }))
        };

        const trialId = `sw_${nowMs}_${Math.floor(Math.random() * 1000)}`;
        this._pushTrial({
            id: trialId,
            ts: nowMs,
            u: sanitizeCoordinate(uPeak),
            dwellSec: Number(dwellSec.toFixed(1)),
            reward: isSweet ? Math.max(1.5, reward) : Math.max(0.85, reward),
            aversion: 0.0,
            censored: true,
            bookmarked: isSweet,
            recoilCount: 0,
            edgeCount: this.activePoint?.edgeCount || 0,
            clampedFrac: 0,
            weight: isSweet ? 1.55 : 1.25,
            source: 'sweep'
        });
        recordNicheSustainability(this.transitionModel, uPeak, {
            dwellSec,
            isRecoil: false,
            quickSkip: false,
            bookmarked: isSweet,
            edgeCount: this.activePoint?.edgeCount || 0
        });

        const duelPairIds = [];
        const endpoints = [this.sweepState.startU, this.sweepState.endU].filter(e => Array.isArray(e) && e.length === SENSATION_SPACE_DIM);
        for (const ep of endpoints) {
            if (coordinateDistance(uPeak, ep) >= 0.06) {
                const pairId = `sw_pair_${nowMs}_${duelPairIds.length}_${Math.floor(Math.random() * 1000)}`;
                this.duelPairs.push({
                    id: pairId,
                    ts: nowMs,
                    uWin: sanitizeCoordinate(uPeak),
                    uLose: sanitizeCoordinate(ep),
                    weight: isSweet ? 1.25 : 0.95,
                    aversionDuel: false,
                    source: 'sweep_peak'
                });
                duelPairIds.push(pairId);
                if (this.duelPairs.length > 500) this.duelPairs.shift();
                this._workerPairsDirty = true;
            }
        }

        let saved = null;
        if (saveMode) {
            saved = this.saveCoordinateAsMode(uPeak, {
                source: isSweet ? 'sweet_spot' : 'ridge_sweep',
                autoFromSweetSpot: true,
                nowMs,
                silent: true
            });
        }

        this.sweepState.stampedCount = (this.sweepState.stampedCount || 0) + 1;
        this._pushUndoEntry({
            kind: isSweet ? 'bookmark' : 'sweep_peak',
            label: isSweet && saved ? `Sweep Sweet Spot "${saved.mode.name}"` : `Ridge Peak @ ${Math.round((this.sweepState.s ?? 0.5) * 100)}%`,
            prevMode: 'sweep',
            prevPointU: [...uPeak],
            prevSweepState: prevSweepSnapshot,
            trialId,
            duelPairIds,
            savedModeIdCreated: saved && !saved.deduplicated ? saved.mode.id : null
        });

        this._busyTraining = true;
        this._emitChange(nowMs);
        try {
            const res = await this._callWorker('trainAndSuggest', {
                ...this._buildWorkerDataFields(),
                doTrain: true,
                epochs: 18,
                maxSteps: 48,
                suggest: false,
                currentX: uPeak,
                maxAversion: this.config.maxAversion,
                lockedDims: this.config.lockedDims,
                smartTrail: this.smartState.historyRing,
                sweepWaypoints: this.sweepState.waypoints
            });
            this._applyWorkerResult(res);
            if (this._modeEpoch !== epoch || this.mode !== 'sweep') {
                return { ok: true, uPeak, savedMode: saved?.mode || null };
            }
            if (options.stayPaused) {
                this.sweepState.autoPlay = false;
                this.sweepState.paused = true;
                this._emitEvent('bookmark', saved ? `★ Ridge Sweet Spot saved as "${saved.mode.name}"!` : `★ Ridge Peak stamped @ ${Math.round((this.sweepState.s ?? 0.5) * 100)}%!`);
            } else if (options.advance !== false) {
                const nextRound = (this.sweepState.round || 0) + 1;
                const ridge = await this._planRidgeSweep(nextRound, {
                    lineType: options.refineAroundPeak ? 'gp_ray' : 'auto',
                    anchorU: options.refineAroundPeak ? uPeak : null,
                    refineRadius: options.refineAroundPeak ? 0.35 : undefined
                });
                if (this._modeEpoch === epoch && this.mode === 'sweep' && ridge) {
                    this._installRidgeSweep(ridge, { round: nextRound, nowMs: Date.now(), autoPlay: true });
                    this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
                    this._startActivePoint(this.evalRidgeSweepCoordinate(this.sweepState.s), this.sweepState.lastPred || null, Date.now());
                    this._emitEvent('next', `〰️ Stamped Ridge Peak (+${duelPairIds.length} LineBO pairs) • rolled Ridge #${nextRound}`);
                }
            }
            this.scheduleSaveState();
            this._emitChange(Date.now());
            return { ok: true, uPeak, duelPairCount: duelPairIds.length, savedMode: saved?.mode || null };
        } finally {
            this._busyTraining = false;
            this._sweepInFlight = false;
            this._emitChange(Date.now());
        }
    }

    async rerollRidgeSweep(options = {}, nowMs = Date.now()) {
        if (this.mode !== 'sweep' || this._busyTraining || this._sweepInFlight) return null;
        this._sweepInFlight = true;
        const epoch = this._modeEpoch;
        try {
            const nextRound = (this.sweepState.round || 0) + 1;
            const ridge = await this._planRidgeSweep(nextRound, {
                lineType: options.lineType || 'auto',
                anchorU: options.anchorU || null
            });
            if (this._modeEpoch !== epoch || this.mode !== 'sweep' || !ridge) return null;
            this._installRidgeSweep(ridge, { round: nextRound, nowMs: Date.now(), autoPlay: true });
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(this.evalRidgeSweepCoordinate(this.sweepState.s), this.sweepState.lastPred || null, Date.now());
            this._emitEvent('next', `〰️ Rolled new 1D Ridge #${nextRound} (${ridge.lineType})`);
            this.scheduleSaveState();
            this._emitChange(Date.now());
            return ridge;
        } finally {
            this._sweepInFlight = false;
        }
    }

    _collectSafeGeodesicFallbacks() {
        const out = [];
        const maxAv = Number(this.config.maxAversion ?? 0.28);
        const tau = Number(this.qdAtlas?.isThresholdTau ?? 0.65);
        for (const e of (this.qdAtlas?.elites || [])) {
            if (e && Array.isArray(e.u) && (e.pBadUcb ?? 0) <= maxAv) {
                out.push(this._sanitizeAndConstrainCoordinate(e.u));
            }
            if (out.length >= 14) break;
        }
        for (const sm of (this.savedModes || [])) {
            if (!sm || !Array.isArray(sm.u) || sm.u.length !== SENSATION_SPACE_DIM) continue;
            const c = this._sanitizeAndConstrainCoordinate(sm.u);
            if (this.gp.fitted) {
                const pred = this.gp.predict(c);
                const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
                const jScore = pred.muMean - 0.35 * pred.muStd;
                if (pBad > maxAv || jScore < tau - 0.15) continue;
            }
            out.push(c);
            if (out.length >= 20) break;
        }
        const safeTrials = [...this.trials, ...extractDuelPseudoTrials(this.duelPairs)]
            .filter(t => t && Array.isArray(t.u) && (t.aversion ?? 0) < 0.30)
            .sort((a, b) => (b.reward || 0) - (a.reward || 0));
        for (const t of safeTrials) {
            out.push(this._sanitizeAndConstrainCoordinate(t.u));
            if (out.length >= 24) break;
        }
        return out;
    }

    _liftWaypointsAboveStingFloor(waypoints) {
        if (!Array.isArray(waypoints) || waypoints.length < 2) return waypoints;
        return waypoints.map(w => this._sanitizeAndConstrainCoordinate(w));
    }

    _requestNextGeodesic(nowMs = Date.now()) {
        if (this.smartState.geodesicPending || this.mode !== 'smart' || this._busyTraining) return;
        this.smartState.geodesicPending = true;
        const epoch = this._modeEpoch;
        this._callWorker('planGeodesic', {
            startU: this.smartState.x,
            recentCoords: this.smartState.historyRing,
            recentTargetCells: this.smartState.recentTargetCells || [],
            recentTargetCoords: this.smartState.recentTargetCoords || [],
            fallbackCandidates: this._collectSafeGeodesicFallbacks(),
            lockedDims: this.config.lockedDims,
            maxAversion: this.config.maxAversion,
            transitionModel: this.transitionModel,
            useContrastChoreography: this.config.useSmartPacing !== false
        }).then((res) => {
            if (this._modeEpoch !== epoch || this.mode !== 'smart') return;
            const geo = res?.geodesic;
            if (geo && Array.isArray(geo.waypoints) && geo.waypoints.length >= 2) {
                const destU = geo.waypoints[geo.waypoints.length - 1];
                if (Array.isArray(destU) && destU.length === SENSATION_SPACE_DIM) {
                    if (!Array.isArray(this.smartState.recentTargetCells)) this.smartState.recentTargetCells = [];
                    if (!Array.isArray(this.smartState.recentTargetCoords)) this.smartState.recentTargetCoords = [];
                    this.smartState.recentTargetCells.push(computePerceptualDescriptor(destU).cellIdx);
                    this.smartState.recentTargetCoords.push([...destU]);
                    if (this.smartState.recentTargetCells.length > 8) this.smartState.recentTargetCells.shift();
                    if (this.smartState.recentTargetCoords.length > 8) this.smartState.recentTargetCoords.shift();
                }
                this.smartState.lastGeodesicContrast = Number(geo.contrastBonus || 0);
                this.smartState.pendingTransitionFromU = [...this.smartState.x];
                const maxAv = Number(this.config.maxAversion ?? 0.28);
                if (geo.bridgeMode !== 'crossfade_xf') {
                    this.smartState.geodesicBridgeMode = 'geodesic';
                    this.smartState.geodesic = {
                        waypoints: geo.waypoints,
                        t01: 0,
                        bridgeMode: 'geodesic'
                    };
                } else {
                    // Never teleport or increment xfSeq in Smart Mode: convert bridges into smooth continuous curves.
                    const liftedWaypoints = this._liftWaypointsAboveStingFloor(geo.waypoints);
                    let safePrefixCount = liftedWaypoints.length;
                    if (Number(geo.maxPBadUcb) > maxAv + 0.14) {
                        safePrefixCount = 1;
                        for (let s = 1; s < liftedWaypoints.length; s++) {
                            const pred = this._predictSurrogate(liftedWaypoints[s]);
                            const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
                            if (pBad <= maxAv + 0.10) {
                                safePrefixCount = s + 1;
                            } else {
                                break;
                            }
                        }
                    }
                    if (safePrefixCount >= 2) {
                        this.smartState.geodesicBridgeMode = 'smooth_bridge';
                        this.smartState.geodesic = {
                            waypoints: liftedWaypoints.slice(0, safePrefixCount),
                            t01: 0,
                            bridgeMode: 'smooth_bridge'
                        };
                    } else {
                        const cooldownMs = Math.round(6000 / Math.max(0.25, Number(this.config.morphSpeed) || 0.55));
                        this.smartState.geodesicBridgeMode = 'langevin_glide';
                        this.smartState.geodesic = null;
                        this.smartState.nextGeodesicAtMs = Math.max(nowMs, this.smartState.lastStepMs || nowMs) + cooldownMs;
                    }
                }
            } else {
                this.smartState.geodesicBridgeMode = 'langevin_glide';
                this.smartState.geodesic = null;
                this.smartState.nextGeodesicAtMs = Math.max(nowMs, this.smartState.lastStepMs || nowMs) + 8000;
            }
        }).catch(() => {
            if (this._modeEpoch === epoch && this.mode === 'smart') {
                this.smartState.geodesicBridgeMode = 'langevin_glide';
                this.smartState.geodesic = null;
                this.smartState.nextGeodesicAtMs = Math.max(nowMs, this.smartState.lastStepMs || nowMs) + 8000;
            }
        }).finally(() => {
            this.smartState.geodesicPending = false;
        });
    }

    /**
     * Computes the live Engine 2 Direct 3-Voice frame at 20-40 Hz.
     * In Smart Mode, tracks the 8-waypoint Geodesic curve (or falls back to GP-gradient Langevin).
     */
    computeLiveVoicesFrame(nowMs = Date.now(), context = {}) {
        if (this._inEdgeHoldFrame) {
            this._inEdgeHoldFrame = false;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        }
        this._climaxAnchorPeakU = null;
        if (this.mode === 'sweep') {
            if (!this.sweepState.lastTickMs) this.sweepState.lastTickMs = nowMs;
            const dtMs = nowMs - this.sweepState.lastTickMs;
            if (this.sweepState.autoPlay && !this.sweepState.paused && Array.isArray(this.sweepState.waypoints) && this.sweepState.waypoints.length >= 2 && dtMs >= 35) {
                const stepDt = Math.min(0.25, Math.max(0, dtMs) / 1000);
                this.sweepState.lastTickMs = nowMs;

                const bwRaw = Number(context.breathWave);
                const hasBw = Number.isFinite(bwRaw);
                if (context.breathActive && hasBw) {
                    if (
                        (this.sweepState._lastBreathWave !== null && Math.abs(bwRaw - this.sweepState._lastBreathWave) > 0.002) ||
                        Math.abs(Number(context.dadt) || 0) > 0.02 ||
                        Math.abs(bwRaw) > 0.05
                    ) {
                        this.sweepState._breathOscUntilMs = nowMs + 3500;
                    }
                    this.sweepState._lastBreathWave = bwRaw;
                }
                const breathOscillating = Boolean(context.breathActive && hasBw && nowMs <= (this.sweepState._breathOscUntilMs || 0));

                const nomDurSec = Math.max(6, Math.min(600, Number(this.sweepState.durationSec) || Number(this.config.sweepDurationSec) || 60));
                const breathPeriodSec = (Number(context.breathPeriodSec) > 0.5) ? Number(context.breathPeriodSec) : 10.0;
                const effDurSec = breathOscillating ? computeIncommensurateSweepDuration(nomDurSec, breathPeriodSec) : nomDurSec;
                this.sweepState.effectiveDurationSec = effDurSec;

                const breathMode = this.sweepState.breathMode || this.config.sweepBreathMode || 'crest_hold';
                let speedMult = 1.0;
                if (breathMode === 'crest_hold' && breathOscillating) {
                    const bw = Math.max(-1, Math.min(1, bwRaw));
                    if (bw >= 0.0) {
                        speedMult = 0.0;
                        this.sweepState.breathPhaseState = 'crest_hold';
                    } else if (bw <= -0.55) {
                        speedMult = 1.0 / 0.41;
                        this.sweepState.breathPhaseState = 'trough_advance';
                    } else {
                        const t = -bw / 0.55;
                        const gate = t * t * (3 - 2 * t);
                        speedMult = gate / 0.41;
                        this.sweepState.breathPhaseState = gate >= 0.15 ? 'trough_advance' : 'crest_hold';
                    }
                } else {
                    this.sweepState.breathPhaseState = 'gliding';
                }

                let nextS = (Number(this.sweepState.s) || 0) + (this.sweepState.dir || 1) * (stepDt / effDurSec) * speedMult;
                if (nextS >= 1.0) {
                    nextS = Math.max(0, 2.0 - nextS);
                    this.sweepState.dir = -1;
                } else if (nextS <= 0.0) {
                    nextS = Math.min(1, -nextS);
                    this.sweepState.dir = 1;
                }
                this.sweepState.s = nextS;
                const nextU = this.evalRidgeSweepCoordinate(nextS);
                if (this.activePoint) this.activePoint.u = nextU;
                if (!this.sweepState.lastPred || (nowMs - (this.sweepState.lastPredMs || 0)) >= 250) {
                    this.sweepState.lastPredMs = nowMs;
                    this.sweepState.lastPred = this._predictSurrogate(nextU);
                }
            }
        }
        if (this.mode === 'smart') {
            if (!this.smartState.lastStepMs) this.smartState.lastStepMs = nowMs;
            const dtMs = nowMs - this.smartState.lastStepMs;
            if (dtMs >= 50) {
                const stepDt = Math.min(0.25, dtMs / 1000);
                this.smartState.lastStepMs = nowMs;
                const geo = this.smartState.geodesic;
                if (geo && Array.isArray(geo.waypoints) && geo.t01 < 1.0) {
                    const pacing = this.config.useSmartPacing !== false ? (this.smartState.pacingMult || 1.0) : 1.0;
                    const baseRate = (Math.max(0.1, Number(this.config.morphSpeed ?? 0.55)) * pacing) / 12.0;
                    const rate = geo.bridgeMode === 'smooth_bridge' ? baseRate * 0.80 : baseRate;
                    geo.t01 = Math.min(1.0, geo.t01 + stepDt * rate);
                    const nextX = evalCatmullRomWaypoint(geo.waypoints, geo.t01);
                    if (nextX) {
                        const constrained = this._sanitizeAndConstrainCoordinate(nextX, { applyStingFloor: false });
                        this.smartState.x = constrained;
                        const pred = this._predictSurrogate(constrained);
                        this.smartState.muMean = pred.muMean;
                        this.smartState.muStd = pred.muStd;
                        this.smartState.pBadMean = pred.pBadUcb ?? pred.pBadMean;
                        if (this.activePoint) this.activePoint.u = constrained;
                    }
                    if (geo.t01 >= 1.0) {
                        this.smartState.geodesic = null;
                        this.smartState.lastIslandAnchorU = this.smartState.pendingTransitionFromU || this.smartState.lastIslandAnchorU;
                        this.smartState.pendingTransitionFromU = null;
                        this.smartState.lastIslandDestU = [...this.smartState.x];
                        this.smartState.lastIslandArrivedMs = nowMs;
                        this.smartState.lastIslandFeedbackLogged = false;
                        const sust = getNicheSustainability(this.transitionModel, this.smartState.x);
                        this.smartState.curSustainability = sust.score;
                        this.smartState.curSustObservations = sust.observations;
                        this.smartState.pacingMult = this.config.useSmartPacing !== false ? sust.pacingMult : 1.0;
                        if (this.config.useSmartPacing !== false) {
                            if (sust.pacingMult < 0.92) {
                                this.smartState.islandDwellUntilMs = nowMs + Math.round(8000 + (1.0 - sust.pacingMult) * 40000);
                            } else if (sust.pacingMult <= 1.05) {
                                this.smartState.islandDwellUntilMs = nowMs + 6000;
                            } else {
                                this.smartState.islandDwellUntilMs = 0;
                                this._requestNextGeodesic(nowMs);
                            }
                        } else {
                            this.smartState.islandDwellUntilMs = 0;
                            this._requestNextGeodesic(nowMs);
                        }
                    }
                } else {
                    const activeSurrogate = this.gp.fitted ? this.gp : this.ensemble;
                    const maxAv = Number(this.config.maxAversion ?? 0.28);
                    const sust = getNicheSustainability(this.transitionModel, this.smartState.x);
                    this.smartState.curSustainability = sust.score;
                    this.smartState.curSustObservations = sust.observations;
                    this.smartState.pacingMult = this.config.useSmartPacing !== false ? sust.pacingMult : 1.0;
                    const effectiveMorphSpeed = (Number(this.config.morphSpeed) || 0.55) * this.smartState.pacingMult;
                    if (!this.smartState._anchorCache || (nowMs - (this.smartState._anchorCacheMs || 0)) >= 2000) {
                        this.smartState._anchorCacheMs = nowMs;
                        const fallbacks = this._collectSafeGeodesicFallbacks();
                        let bestAnchor = fallbacks[0] || null;
                        let bestDist = Infinity;
                        for (const fb of fallbacks) {
                            const d = coordinateDistance(this.smartState.x, fb);
                            if (d < bestDist) {
                                bestDist = d;
                                bestAnchor = fb;
                            }
                        }
                        this.smartState._anchorCache = bestAnchor;
                    }
                    const res = this.ensemble.stepSmartModeLangevin.call(
                        activeSurrogate,
                        this.smartState.x,
                        this.smartState.v,
                        this.smartState.historyRing,
                        {
                            dt: stepDt,
                            morphSpeed: effectiveMorphSpeed,
                            repulsion: this.config.repulsion,
                            temperature: this.config.temperature,
                            maxAversion: maxAv,
                            safeThreshold: maxAv * 0.78,
                            anchorU: this.smartState._anchorCache,
                            lockedDims: this.config.lockedDims
                        }
                    );
                    this.smartState.x = res.x;
                    this.smartState.v = res.v;
                    this.smartState.muMean = res.muMean;
                    this.smartState.muStd = res.muStd;
                    this.smartState.pBadMean = res.pBadUcb ?? res.pBadMean;
                    if (this.activePoint) this.activePoint.u = res.x;
                    if (
                        !this.smartState.geodesicPending &&
                        nowMs >= (this.smartState.nextGeodesicAtMs || 0) &&
                        nowMs >= (this.smartState.islandDwellUntilMs || 0)
                    ) {
                        this._requestNextGeodesic(nowMs);
                    }
                }

                if (
                    this.smartState.lastIslandAnchorU &&
                    !this.smartState.lastIslandFeedbackLogged &&
                    (this.smartState.lastIslandArrivedMs || 0) > 0 &&
                    (nowMs - this.smartState.lastIslandArrivedMs) >= 15000
                ) {
                    const destU = this.smartState.lastIslandDestU || this.smartState.x;
                    if (coordinateDistance(this.smartState.lastIslandAnchorU, destU) > 0.04) {
                        recordTransitionOutcome(this.transitionModel, this.smartState.lastIslandAnchorU, destU, 0.85, 1.0);
                    }
                    this.smartState.lastIslandFeedbackLogged = true;
                }

                if ((nowMs - this.smartState.lastHistoryPushMs) >= 2000) {
                    this.smartState.lastHistoryPushMs = nowMs;
                    if (coordinateDistance(this.smartState.x, this.smartState.historyRing[this.smartState.historyRing.length - 1] || this.smartState.x) > 0.015) {
                        this.smartState.historyRing.push([...this.smartState.x]);
                        if (this.smartState.historyRing.length > MAX_HISTORY_RING) {
                            this.smartState.historyRing.shift();
                        }
                    }
                }
            }
        }

        const u = this.getCurrentCoordinate();
        const motionPhase01 = this._advanceMotionPhase(u, nowMs);
        const discreteOverrides = (this.mode === 'smart' || this.mode === 'sweep') ? this._resolveSmartDiscreteHysteresis(u) : null;
        return decodeCoordinateToVoices(u, {
            ...context,
            nowMs,
            motionPhase01,
            discreteOverrides,
            xfSeq: this.xfSeq,
            xfSec: this.config.xfSec
        });
    }

    /**
     * Synthesizes a clinical 20 /s strictly regular inhibitory Root/Perineum Edge-Hold frame
     * directly on Engine 2 Direct Voices so Edge Hold (E) works natively inside Neural iS.
     */
    computeEdgeHoldVoicesFrame(nowMs = Date.now(), context = {}) {
        if (!this._inEdgeHoldFrame) {
            this._inEdgeHoldFrame = true;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        }
        const rawEdgeU = encodeReadableParamsToCoordinate({
            v0: { fc: 1080, fp: 20.0, width: 6.0, riseRatio: 0.45, focus: 0.12, shapeIdx: 1, gapMs: 4.0 },
            v1: { amp: 0.0, fc: 1500, fp: 20.0, width: 4.0, focus: 0.15, fillLock: false, shapeIdx: 0 },
            v2: { amp: 0.0, fc: 1600, fp: 20.0, focus: 0.15 },
            steer: 0.0,
            ellip: 0.15,
            jitter: 0.0,
            breathDepth: 0.25,
            bridgeB: 0.22,
            motionHz: 0.05,
            motionDepth: 0.0
        });
        const edgeU = projectCoordinateAboveStingFloor(rawEdgeU, this.labPrior?.stingFloorHzByPad);
        return decodeCoordinateToVoices(edgeU, {
            ...context,
            nowMs,
            antiHab: false,
            motionPhase01: 0,
            xfSeq: this.xfSeq,
            xfSec: 0.65
        });
    }

    _pickClimaxPeakCoordinate() {
        if (Array.isArray(this._climaxAnchorPeakU) && this._climaxAnchorPeakU.length === SENSATION_SPACE_DIM) {
            return this._climaxAnchorPeakU;
        }
        const safeTrials = this.trials
            .filter(t => t && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM && !t.isRecoil && (t.aversion ?? 0) < 0.25)
            .sort((a, b) => {
                const aBoost = ((a.edgeCount || 0) > 0 ? 0.8 : 0) + (a.bookmarked ? 0.5 : 0) + (a.reward || 0);
                const bBoost = ((b.edgeCount || 0) > 0 ? 0.8 : 0) + (b.bookmarked ? 0.5 : 0) + (b.reward || 0);
                return bBoost - aBoost;
            });
        let peak = safeTrials[0]?.u || null;
        if (!peak && Array.isArray(this.qdAtlas?.elites) && this.qdAtlas.elites.length > 0) {
            peak = this.qdAtlas.elites[0].u;
        }
        if (!peak) peak = this.getCurrentCoordinate();
        this._climaxAnchorPeakU = this._sanitizeAndConstrainCoordinate(peak);
        return this._climaxAnchorPeakU;
    }

    /**
     * Synthesizes a personalized 25D Ideal Sensation Space Climax Arc (Wind-Up -> Summit + Contractions -> Afterglow)
     * anchored on the user's highest-excitation learned iS peak.
     */
    computeClimaxVoicesFrame(climaxCtx = {}, nowMs = Date.now(), context = {}) {
        if (this._inEdgeHoldFrame) {
            this._inEdgeHoldFrame = false;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        }
        const stage = String(climaxCtx.stage || 'wind_up');
        const prog = clamp01(climaxCtx.progress01 ?? 0);
        const phaseRad = Number(climaxCtx.phaseRad) || 0;
        const cxActive = Boolean(climaxCtx.cxActive);
        const cxElapsed = Number(climaxCtx.cxElapsedSec ?? -1);

        const uCur = this.getCurrentCoordinate();
        const uPeak = this._pickClimaxPeakCoordinate();
        const rawGlow = encodeReadableParamsToCoordinate({
            v0: { fc: 1120, fp: 14.0, width: 7.5, riseRatio: 0.48, focus: 0.18, shapeIdx: 1, gapMs: 4.5 },
            v1: { amp: 0.28, fc: 1650, fp: 28.0, width: 4.5, focus: 0.28, fillLock: true, fills: 1, shapeIdx: 1 },
            v2: { amp: 0.0, fc: 1700, fp: 40.0, focus: 0.25 },
            steer: 0.0,
            ellip: 0.35,
            jitter: 0.10,
            breathDepth: 0.70,
            bridgeB: 0.28,
            motionHz: 0.08,
            motionDepth: 0.15
        });
        const uGlow = this._sanitizeAndConstrainCoordinate(rawGlow, { applyLocks: false });
        const wave01 = 0.5 - 0.5 * Math.cos(phaseRad);
        const uOut = new Array(SENSATION_SPACE_DIM);

        if (stage === 'afterglow') {
            for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
                uOut[d] = clamp01((1 - prog) * uPeak[d] + prog * uGlow[d]);
            }
            uOut[12] = clamp01(Math.pow(1 - prog, 2.2) * uPeak[12]);
        } else if (stage === 'summit') {
            for (let d = 0; d < SENSATION_SPACE_DIM; d++) uOut[d] = uPeak[d];
            uOut[6] = clamp01(Math.max(uOut[6], 0.75));
            uOut[11] = 0.80; // Harmonic gap-fill lock for peak recruitment density
            uOut[8] = clamp01(Math.max(uOut[8], 0.70));
            uOut[12] = clamp01(Math.max(uOut[12], 0.35 + 0.25 * wave01));
            uOut[17] = clamp01(Math.max(uOut[17], 0.45 + 0.25 * wave01));
            if (cxActive && cxElapsed >= 0 && cxElapsed <= 16.0) {
                // Biomimetic expulsive contraction waves (0.85 -> 1.15 Hz) sweeping Root C -> Tip A
                const cxHz = 0.85 + 0.30 * Math.min(1, cxElapsed / 12.0);
                const cxEnv = Math.pow(0.5 - 0.5 * Math.cos(2 * Math.PI * cxHz * cxElapsed), 1.35);
                const taper = Math.max(0.25, 1.0 - 0.55 * Math.max(0, (cxElapsed - 8.0) / 8.0));
                uOut[1] = clamp01(uOut[1] + 0.18 * cxEnv * taper);
                uOut[4] = clamp01(0.20 + 0.70 * cxEnv * taper);
                uOut[10] = clamp01(0.35 + 0.62 * cxEnv * taper);
                uOut[24] = clamp01(Math.max(uOut[24], 0.65 * taper));
            }
        } else {
            // wind_up: glide smoothly from current iS coordinate into uPeak
            for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
                uOut[d] = clamp01((1 - prog) * uCur[d] + prog * uPeak[d]);
            }
            uOut[6] = clamp01(Math.max(uOut[6], 0.55 + 0.30 * prog));
            uOut[17] = clamp01(uOut[17] + 0.18 * prog * wave01);
        }

        const safeU = this._sanitizeAndConstrainCoordinate(uOut, { applyLocks: stage !== 'afterglow' });
        const motionPhase01 = this._advanceMotionPhase(safeU, nowMs);
        return decodeCoordinateToVoices(safeU, {
            ...context,
            nowMs,
            antiHab: stage === 'afterglow',
            motionPhase01,
            xfSeq: this.xfSeq,
            xfSec: 0.9
        });
    }

    _refreshDuelMetadata() {
        const { uA, uB } = this.duelState;
        if (!Array.isArray(uA) || !Array.isArray(uB)) return;
        const pA = this._predictSurrogate(uA);
        const pB = this._predictSurrogate(uB);
        const cmp = summarizeCoordinateComparison(uA, uB);
        this.duelState.predA = {
            muMean: Number((pA.muMean ?? 0).toFixed(3)),
            muStd: Number((pA.muStd ?? 0).toFixed(3)),
            pBadMean: Number(((pA.pBadUcb ?? pA.pBadMean) ?? 0).toFixed(3))
        };
        this.duelState.predB = {
            muMean: Number((pB.muMean ?? 0).toFixed(3)),
            muStd: Number((pB.muStd ?? 0).toFixed(3)),
            pBadMean: Number(((pB.pBadUcb ?? pB.pBadMean) ?? 0).toFixed(3))
        };
        this.duelState.baldGain = computeBaldDuelInfoGain(pB.muMean ?? 0, pB.muStd ?? 0.25, pA.muMean ?? 0, pA.muStd ?? 0.25);
        this.duelState.summaryA = cmp.summaryA;
        this.duelState.summaryB = cmp.summaryB;
        this.duelState.diffSummary = cmp.diffSummary;
    }

    _installDuelPair(uA, uB, options = {}) {
        const cleanA = this._sanitizeAndConstrainCoordinate(uA);
        const cleanB = this._sanitizeAndConstrainCoordinate(uB);
        const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
        this.duelState.uA = cleanA;
        this.duelState.uB = cleanB;
        this.duelState.activeSlot = 'A';
        this.duelState.round = Number(options.round ?? 1);
        this.duelState.championStreak = Number(options.championStreak ?? 0);
        this.duelState.heardA = true;
        this.duelState.heardB = false;
        this.duelState.lessSting = false;
        this.duelState.slotStartedAtMs = nowMs;
        this._refreshDuelMetadata();
    }

    _pickDiverseDuelAnchor(excludeU = null) {
        const maxAv = Number(this.config.maxAversion ?? 0.28);
        const locks = this.config.lockedDims || null;
        const countPinned = (u) => {
            let p = 0;
            for (let d = 0; d < SENSATION_SPACE_DIM; d++) {
                if (d === 5 || d === 11 || d === 21) continue;
                if (locks && locks[d] !== undefined && Number.isFinite(Number(locks[d]))) continue;
                if (u[d] <= 0.015 || u[d] >= 0.985) p++;
            }
            return p;
        };

        const byCell = new Map();
        const consider = (rawU, scoreHint = 0) => {
            if (!Array.isArray(rawU) || rawU.length !== SENSATION_SPACE_DIM) return;
            const c = this._sanitizeAndConstrainCoordinate(rawU);
            let rankScore = Number(scoreHint) || 0;
            if (this.gp.fitted) {
                const pred = this.gp.predict(c);
                const pBad = pred.pBadUcb ?? pred.pBadMean ?? 0;
                if (pBad > maxAv + 0.04) return;
                rankScore = pred.muMean - 0.25 * pred.muStd;
            }
            if (countPinned(c) >= 8) rankScore -= 0.60;
            const desc = computePerceptualDescriptor(c);
            const prev = byCell.get(desc.cellIdx);
            if (!prev || rankScore > prev.rankScore) {
                byCell.set(desc.cellIdx, { u: c, desc, rankScore });
            }
        };

        for (const e of (this.qdAtlas?.elites || [])) {
            if (e && Array.isArray(e.u) && (e.pBadUcb ?? 0) <= maxAv) {
                consider(e.u, e.jScore ?? e.muMean ?? 0.5);
            }
        }
        for (const sm of (this.savedModes || [])) {
            if (sm && Array.isArray(sm.u)) consider(sm.u, 0.85);
        }
        const safeTrials = this.trials
            .filter(t => t && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM && !t.isRecoil && (t.aversion ?? 0) < 0.25 && (t.reward ?? 0) >= 0.30);
        for (const t of safeTrials) consider(t.u, t.reward || 0);
        const duelPseudo = extractDuelPseudoTrials(this.duelPairs)
            .filter(t => t && Array.isArray(t.u) && (t.reward ?? 0) >= 0.45);
        for (const t of duelPseudo) consider(t.u, t.reward || 0);
        for (const p of (this.svgdParticles || [])) {
            consider(p, 0.40);
        }
        if (byCell.size < 4) {
            for (const pr of this.prototypes) consider(pr.u, 0.20);
        }

        const allCellCands = Array.from(byCell.values());
        if (allCellCands.length === 0) return this._sanitizeAndConstrainCoordinate(getDefaultCoordinate());

        const hasEx = Array.isArray(excludeU) && excludeU.length === SENSATION_SPACE_DIM;
        const exDesc = hasEx ? computePerceptualDescriptor(excludeU) : null;
        const recentDuelCells = new Set();
        if (exDesc) recentDuelCells.add(exDesc.cellIdx);
        for (const dp of (this.duelPairs || []).slice(-6)) {
            if (Array.isArray(dp?.uWin) && dp.uWin.length === SENSATION_SPACE_DIM) {
                recentDuelCells.add(computePerceptualDescriptor(dp.uWin).cellIdx);
            }
            if (Array.isArray(dp?.uLose) && dp.uLose.length === SENSATION_SPACE_DIM) {
                recentDuelCells.add(computePerceptualDescriptor(dp.uLose).cellIdx);
            }
        }

        const far = hasEx ? allCellCands.filter(c => coordinateDistance(c.u, excludeU) >= 0.16) : allCellCands;
        const base = far.length > 0 ? far : allCellCands;
        const tier1 = exDesc
            ? base.filter(c => c.desc.anatomyBin !== exDesc.anatomyBin && !recentDuelCells.has(c.desc.cellIdx))
            : base.filter(c => !recentDuelCells.has(c.desc.cellIdx));
        const tier2 = exDesc
            ? base.filter(c => c.desc.anatomyBin !== exDesc.anatomyBin || !recentDuelCells.has(c.desc.cellIdx))
            : base;
        const tier3 = exDesc
            ? base.filter(c => c.desc.cellIdx !== exDesc.cellIdx)
            : base;
        const chosen = tier1.length > 0 ? tier1 : (tier2.length > 0 ? tier2 : (tier3.length > 0 ? tier3 : base));
        chosen.sort((a, b) => b.rankScore - a.rankScore);
        return chosen[Math.floor(Math.random() * Math.min(10, chosen.length))].u;
    }

    async _suggestDuelChallenger(anchorU, options = {}) {
        const cleanAnchor = this._sanitizeAndConstrainCoordinate(anchorU);
        const round = Number(options.round ?? 1);
        const refineCenterU = Array.isArray(options.refineCenterU)
            ? options.refineCenterU
            : (Array.isArray(this.duelState.refineAnchorU) ? cleanAnchor : null);
        const refineRadius = refineCenterU ? Math.max(0.05, Number(options.refineRadius ?? this.duelState.refineRadius ?? 0.14)) : null;
        const recentDuelCoords = [];
        for (const dp of (this.duelPairs || []).slice(refineCenterU ? -6 : -14)) {
            if (Array.isArray(dp?.uWin) && dp.uWin.length === SENSATION_SPACE_DIM) recentDuelCoords.push(dp.uWin);
            if (Array.isArray(dp?.uLose) && dp.uLose.length === SENSATION_SPACE_DIM) recentDuelCoords.push(dp.uLose);
        }
        const recentCoords = [...this.trials.slice(-16).map(t => t.u), ...recentDuelCoords, cleanAnchor];
        const duelCrossNiche = !refineCenterU && round > 0 && (round % 3 === 0);
        const explorationRatio = refineCenterU
            ? 0.35
            : (duelCrossNiche ? 0.85 : Math.max(0.35, Math.min(0.85, (this.config.beta - 0.3) / 2.2)));
        const minDist = refineCenterU ? 0.045 : 0.14;
        const res = await this._callWorker('trainAndSuggest', {
            ...this._buildWorkerDataFields(),
            doTrain: Boolean(options.doTrain),
            epochs: 18,
            maxSteps: 48,
            suggest: true,
            duelMode: true,
            duelCrossNiche,
            frontierMode: duelCrossNiche,
            anchorU: cleanAnchor,
            currentX: cleanAnchor,
            duelCoords: this.duelState.uA && this.duelState.uB ? [this.duelState.uA, this.duelState.uB] : [cleanAnchor],
            duelInfoWeight: duelCrossNiche ? 1.85 : 1.35,
            minDist,
            explorationRatio,
            strategy: duelCrossNiche ? 'frontier' : 'qd_logei',
            beta: this.config.beta,
            maxAversion: this.config.maxAversion,
            lockedDims: this.config.lockedDims,
            refineCenterU,
            refineRadius,
            recentCoords,
            smartTrail: this.smartState.historyRing
        });
        this._applyWorkerResult(res);
        let candU = res?.suggestion?.u ? this._sanitizeAndConstrainCoordinate(res.suggestion.u) : null;
        const reqDist = refineCenterU ? 0.03 : 0.10;
        if (!candU || coordinateDistance(candU, cleanAnchor) < reqDist) {
            if (refineCenterU) {
                const locks = this.config.lockedDims || {};
                const r = refineRadius || 0.14;
                candU = cleanAnchor.map((v, d) => {
                    if (locks[d] !== undefined) return clamp01(Number(locks[d]));
                    const delta = ((d + round) % 2 === 0 ? 1 : -1) * (0.45 * r);
                    return clamp01(v + delta);
                });
                candU = this._sanitizeAndConstrainCoordinate(candU);
            } else {
                candU = this._pickDiverseDuelAnchor(cleanAnchor);
                if (coordinateDistance(candU, cleanAnchor) < 0.10) {
                    const locks = this.config.lockedDims || {};
                    candU = cleanAnchor.map((v, d) => {
                        if (locks[d] !== undefined) return clamp01(Number(locks[d]));
                        return clamp01(d % 2 === 0 ? (v < 0.5 ? v + 0.25 : v - 0.25) : v);
                    });
                    candU = this._sanitizeAndConstrainCoordinate(candU);
                }
            }
        }
        return { u: candU, prediction: res?.suggestion?.prediction || this._predictSurrogate(candU) };
    }

    async startRefineDuel(u, label = 'Selected Mode', radius = 0.14, nowMs = Date.now()) {
        const anchorU = this._sanitizeAndConstrainCoordinate(u);
        const epoch = ++this._modeEpoch;
        if (this.mode === 'explore' && this.activePoint) {
            const effDwell = this._getEffectiveDwellSec(this.activePoint, nowMs);
            if (!this.activePoint.sawTelemetry || effDwell >= 0.5 || this.activePoint.bookmarked) {
                await this._finalizeActivePoint('mode_switch', nowMs, false);
                if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded' };
            }
        }
        this.duelState.refineAnchorU = [...anchorU];
        this.duelState.refineLabel = String(label || 'Selected Mode');
        this.duelState.refineRadius = Math.max(0.06, Math.min(0.30, Number(radius) || 0.14));
        const chal = await this._suggestDuelChallenger(anchorU, {
            doTrain: false,
            round: 1,
            refineCenterU: anchorU,
            refineRadius: this.duelState.refineRadius
        });
        if (this._modeEpoch !== epoch) return { ok: false, reason: 'superseded' };
        this.mode = 'duel';
        this._installDuelPair(anchorU, chal.u, { round: 1, championStreak: 0, nowMs: Date.now() });
        this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        this._startActivePoint(anchorU, this.duelState.predA, Date.now());
        this._emitEvent('duel', `🎯 Local Refine Duel active around "${this.duelState.refineLabel}" (±${Math.round(this.duelState.refineRadius * 100)}%).`);
        this._emitChange(Date.now());
        return { ok: true, mode: 'duel', refineLabel: this.duelState.refineLabel };
    }

    exitRefineDuel(nowMs = Date.now()) {
        this.duelState.refineAnchorU = null;
        this.duelState.refineLabel = '';
        this._emitEvent('duel', 'Exited local Refine Duel — back to global BALD A/B Duel exploration.');
        this._emitChange(nowMs);
    }

    selectDuelSlot(slot = 'A', nowMs = Date.now()) {
        if (this.mode !== 'duel' || !this.duelState.uA || !this.duelState.uB) return null;
        const cleanSlot = slot === 'B' ? 'B' : 'A';
        if (cleanSlot !== this.duelState.activeSlot) {
            this.duelState.activeSlot = cleanSlot;
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
        }
        if (cleanSlot === 'A') this.duelState.heardA = true;
        else this.duelState.heardB = true;
        this.duelState.slotStartedAtMs = nowMs;
        const u = cleanSlot === 'B' ? this.duelState.uB : this.duelState.uA;
        if (this.activePoint) {
            this.activePoint.u = sanitizeCoordinate(u);
            this.activePoint.prediction = this._predictSurrogate(u);
        } else {
            this._startActivePoint(u, null, nowMs);
        }
        this._emitChange(nowMs);
        return { activeSlot: cleanSlot, u };
    }

    toggleDuelSlot(nowMs = Date.now()) {
        const next = this.duelState.activeSlot === 'A' ? 'B' : 'A';
        return this.selectDuelSlot(next, nowMs);
    }

    async submitDuelVerdict(verdict = 'tie', options = {}, nowMs = Date.now()) {
        if (this.mode !== 'duel' || this._duelInFlight || !this.duelState.uA || !this.duelState.uB) return null;
        const cleanV = (verdict === 'A' || verdict === 'B' || verdict === 'tie') ? verdict : 'tie';
        const epoch = this._modeEpoch;
        this._duelInFlight = true;
        this._busyTraining = true;
        this._emitChange(nowMs);
        try {
            const uA = sanitizeCoordinate(this.duelState.uA);
            const uB = sanitizeCoordinate(this.duelState.uB);
            const isTie = (cleanV === 'tie');
            const lessSting = Boolean(options.lessSting ?? this.duelState.lessSting) && !isTie;
            const uWin = cleanV === 'B' ? uB : uA;
            const uLose = cleanV === 'B' ? uA : uB;
            const weight = isTie ? 0.95 : (lessSting ? 1.60 : 1.35);
            const pair = {
                id: `duel_${nowMs}_${Math.floor(Math.random() * 1000)}`,
                ts: nowMs,
                uWin: [...uWin],
                uLose: [...uLose],
                weight,
                isTie,
                aversionDuel: lessSting,
                isExplicitDuel: true,
                tags: lessSting ? ['less_sting'] : [],
                source: 'neural_duel'
            };
            const prevDuelSnap = {
                uA: [...uA],
                uB: [...uB],
                activeSlot: this.duelState.activeSlot,
                round: this.duelState.round,
                championStreak: this.duelState.championStreak
            };
            this.duelPairs.push(pair);
            if (this.duelPairs.length > 500) this.duelPairs.shift();
            this._readinessDirty = true;
            this._workerPairsDirty = true;
            if (this.onDuelVerdict) {
                try { this.onDuelVerdict(pair, nowMs); } catch (_) {}
            }
            this._pushUndoEntry({
                kind: 'duel_vote',
                label: isTie ? 'Duel Tie' : `Duel Vote (${cleanV})`,
                prevMode: 'duel',
                prevDuelState: prevDuelSnap,
                duelPairId: pair.id
            });

            const inRefine = Array.isArray(this.duelState.refineAnchorU);
            let nextStreak = this.duelState.championStreak || 0;
            let nextA = uA;
            if (cleanV === 'A') {
                nextStreak += 1;
                if (!inRefine && nextStreak >= 3) {
                    nextA = this._pickDiverseDuelAnchor(uA);
                    nextStreak = 0;
                }
            } else if (cleanV === 'B') {
                nextA = uB;
                nextStreak = 1;
            } else {
                if (!inRefine && nextStreak >= 2) {
                    nextA = this._pickDiverseDuelAnchor(uA);
                    nextStreak = 0;
                } else {
                    nextA = uA;
                    nextStreak += 1;
                }
            }

            const nextRound = (this.duelState.round || 1) + 1;
            const chal = await this._suggestDuelChallenger(nextA, { doTrain: true, round: nextRound });
            if (this._modeEpoch !== epoch || this.mode !== 'duel') return null;

            this._installDuelPair(nextA, chal.u, { round: nextRound, championStreak: nextStreak, nowMs: Date.now() });
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(nextA, this.duelState.predA, Date.now());
            this.scheduleSaveState();
            const label = isTie ? 'Tie recorded' : `Pattern ${cleanV} won${lessSting ? ' (Less Sting)' : ''}`;
            this._emitEvent('duel', `⚔️ ${label} (#${this.duelPairs.length} duels) • Round #${nextRound} ready (BALD I=${this.duelState.baldGain.toFixed(3)}).`);
            this._emitChange(Date.now());
            return { ok: true, pair, round: nextRound, duelCount: this.duelPairs.length };
        } finally {
            this._duelInFlight = false;
            this._busyTraining = false;
            this._emitChange(Date.now());
        }
    }

    async rerollDuelPair(nowMs = Date.now()) {
        if (this.mode !== 'duel' || this._duelInFlight) return null;
        const epoch = this._modeEpoch;
        this._duelInFlight = true;
        this._emitChange(nowMs);
        try {
            const nextA = this._pickDiverseDuelAnchor(this.duelState.uA);
            const nextRound = (this.duelState.round || 1) + 1;
            const chal = await this._suggestDuelChallenger(nextA, { doTrain: false, round: nextRound });
            if (this._modeEpoch !== epoch || this.mode !== 'duel') return null;
            this._installDuelPair(nextA, chal.u, { round: nextRound, championStreak: 0, nowMs: Date.now() });
            this.xfSeq = (this.xfSeq + 1) & 0xFFFF;
            this._startActivePoint(nextA, this.duelState.predA, Date.now());
            this._emitEvent('duel', `🔄 Skipped pair • Fresh Round #${nextRound} ready.`);
            this._emitChange(Date.now());
            return { ok: true, round: nextRound };
        } finally {
            this._duelInFlight = false;
            this._emitChange(Date.now());
        }
    }

    async trainNow(epochs = 40) {
        if (this.trials.length === 0 && this.duelPairs.length === 0 && this.feelLabPairs.length === 0) return this.lastTrainStats;
        this._busyTraining = true;
        this._emitChange();
        try {
            const res = await this._callWorker('trainAndSuggest', {
                ...this._buildWorkerDataFields(),
                doTrain: true,
                epochs,
                suggest: false,
                currentX: this.getCurrentCoordinate(),
                smartTrail: this.smartState.historyRing
            });
            this._applyWorkerResult(res);
            await this.saveState().catch(() => {});
            return this.lastTrainStats;
        } finally {
            this._busyTraining = false;
            this._emitChange();
        }
    }

    async pretrainFromTelemetry(telemetryRecorder) {
        if (!telemetryRecorder) return { ok: false, error: 'Telemetry recorder unavailable' };
        this._busyTraining = true;
        this._emitChange();
        try {
            const list = await telemetryRecorder.listSessions();
            const reconstructed = [];
            const minedPairs = [];
            for (const item of (list || []).slice(0, 60)) {
                const sess = await telemetryRecorder.loadSession(item.id);
                if (!sess) continue;
                const { trials: extracted, pairs: sessPairs } = reconstructSessionTrainingData(sess, FEEL_LAB_MATCHUPS);
                for (const ex of extracted) {
                    if (ex) {
                        ex.sessionId = item.id;
                        reconstructed.push(ex);
                    }
                }
                for (const sp of sessPairs) minedPairs.push(sp);
            }
            const labResults = telemetryRecorder.loadLabResults ? telemetryRecorder.loadLabResults() : null;
            if (labResults) this.setLabPrior(labResults);
            const pairs = reconstructPairsFromFeelLabRounds(labResults?.feelLabRounds || [], FEEL_LAB_MATCHUPS);
            const flPairKey = (p) => `${p.pairId}:${p.winnerOrig || (p.isTie ? 'tie' : 'win')}`;
            const labEntries = pairs.filter(p => p.pairId).map(p => ({
                key: flPairKey(p),
                tsMs: Number.isFinite(p.tsMs) ? p.tsMs : null,
                used: false
            }));
            const keptMinedFl = [];
            const dedupMined = [];
            const recoveredExplicitDuels = [];
            for (const p of minedPairs) {
                if (p?.isExplicitDuel) {
                    recoveredExplicitDuels.push(p);
                    continue;
                }
                if (!p.pairId) {
                    dedupMined.push(p);
                    continue;
                }
                const key = flPairKey(p);
                const pTs = Number.isFinite(p.tsMs) ? p.tsMs : null;
                const matchLab = labEntries.find(e => !e.used && e.key === key && (
                    e.tsMs === null || pTs === null || Math.abs(e.tsMs - pTs) <= 5000
                ));
                if (matchLab) {
                    matchLab.used = true;
                    continue;
                }
                if (pTs !== null && keptMinedFl.some(e => e.key === key && e.tsMs !== null && Math.abs(e.tsMs - pTs) <= 2000)) {
                    continue;
                }
                keptMinedFl.push({ key, tsMs: pTs });
                dedupMined.push(p);
            }

            for (const rd of recoveredExplicitDuels) {
                const dup = this.duelPairs.some(ep => (rd.id && ep.id === rd.id) || (
                    coordinateDistance(ep.uWin, rd.uWin) < 0.01 &&
                    coordinateDistance(ep.uLose, rd.uLose) < 0.01 &&
                    Boolean(ep.isTie) === Boolean(rd.isTie)
                ));
                if (!dup) this.duelPairs.push(rd);
            }
            if (this.duelPairs.length > 500) this.duelPairs = this.duelPairs.slice(-500);

            const interactive = this.trials.filter(t => t.source !== 'telemetry');
            const dedupRecon = reconstructed.filter((ex) => {
                if (!ex?.fromNeuralU) return true;
                return !interactive.some(it => it && Array.isArray(it.u) && coordinateDistance(ex.u, it.u) < 0.035);
            });
            this.trials = [...dedupRecon, ...interactive].slice(-MAX_TRIALS_STORED);
            this.feelLabPairs = pairs;
            this.implicitPairs = dedupMined.slice(-500);
            this.transitionModel = rebuildTransitionModelFromTrials(this.trials);
            this.svgdParticles = [];
            this._undoStack = [];
            this._readinessDirty = true;
            this._workerTrialsDirty = true;
            this._workerPairsDirty = true;

            if (this.trials.length === 0 && this.duelPairs.length === 0 && this.feelLabPairs.length === 0 && this.implicitPairs.length === 0) {
                this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
                this.ensemble = new FocStimNeuralEnsemble();
                this.transitionModel = createEmptyTransitionModel();
                this.qdAtlas = null;
                this.ardRelevance = [];
                this.contourMap = null;
                this.projection2D = { points: [], current: null, trail: [] };
                await this._callWorker('reset', {}).catch(() => {});
                this._emitEvent('pretrain', 'No saved FOC-Stim telemetry or Feel Lab rounds found yet.');
                return { ok: true, importedTrials: 0, importedPairs: 0 };
            }

            const res = await this._callWorker('pretrain', {
                ...this._buildWorkerDataFields(),
                epochs: 65,
                maxAversion: this.config.maxAversion,
                lockedDims: this.config.lockedDims,
                currentX: this.getCurrentCoordinate(),
                smartTrail: this.smartState.historyRing
            });
            this._applyWorkerResult(res);
            await this.saveState().catch(() => {});
            const totalPairs = this._allPairs().length;
            this._emitEvent('pretrain', `Pre-trained GP on ${dedupRecon.length} telemetry samples + ${totalPairs} preference duels (${this.lastTrainStats.durationMs}ms, ${this.gpuInfo?.backend || 'cpu'}).`);
            return { ok: true, importedTrials: dedupRecon.length, importedPairs: totalPairs, stats: this.lastTrainStats };
        } finally {
            this._busyTraining = false;
            this._emitChange();
        }
    }

    /**
     * Clears built-in macro telemetry trials and retrains purely on Explore trials
     * (recovering recorded Explore-mode `nU` sessions & A/B duel verdicts from saved telemetry if available,
     * plus preserving Saved iS Modes, explicit A/B Duel pairs, and Lab sting-floor priors).
     */
    async retrainExploreOnly(telemetryRecorder = null, options = {}) {
        let recorder = telemetryRecorder;
        let opts = options;
        if (recorder && typeof recorder.listSessions !== 'function') {
            opts = recorder;
            recorder = null;
        }
        opts = opts && typeof opts === 'object' ? opts : {};

        this._busyTraining = true;
        this._emitChange();
        try {
            const interactive = this.trials.filter(t => t && t.source !== 'telemetry');
            const inMemNeural = this.trials.filter(t => t && t.source === 'telemetry' && t.fromNeuralU === true);
            const recoveredTrials = [];
            const recoveredPairs = [];
            const recoveredDuels = [];

            if (recorder && typeof recorder.listSessions === 'function') {
                const list = await recorder.listSessions();
                for (const item of (list || []).slice(0, 60)) {
                    const sess = await recorder.loadSession(item.id);
                    if (!sess) continue;
                    const { trials: extracted, pairs: sessPairs } = reconstructSessionTrainingData(sess, FEEL_LAB_MATCHUPS);
                    for (const ex of extracted) {
                        if (ex && ex.fromNeuralU === true) {
                            ex.sessionId = item.id;
                            recoveredTrials.push(ex);
                        }
                    }
                    for (const sp of sessPairs) {
                        if (!sp) continue;
                        if (sp.isExplicitDuel) recoveredDuels.push(sp);
                        else if (sp.fromNeuralU === true && !sp.pairId) recoveredPairs.push(sp);
                    }
                }
                const labResults = recorder.loadLabResults ? recorder.loadLabResults() : null;
                if (labResults) this.setLabPrior(labResults);
                if (opts.includeFeelLab === true) {
                    this.feelLabPairs = reconstructPairsFromFeelLabRounds(labResults?.feelLabRounds || [], FEEL_LAB_MATCHUPS);
                } else {
                    this.feelLabPairs = [];
                }
            } else if (opts.includeFeelLab !== true) {
                this.feelLabPairs = [];
            }

            for (const rd of recoveredDuels) {
                const dup = this.duelPairs.some(ep => (rd.id && ep.id === rd.id) || (
                    coordinateDistance(ep.uWin, rd.uWin) < 0.01 &&
                    coordinateDistance(ep.uLose, rd.uLose) < 0.01 &&
                    Boolean(ep.isTie) === Boolean(rd.isTie)
                ));
                if (!dup) this.duelPairs.push(rd);
            }
            if (this.duelPairs.length > 500) this.duelPairs = this.duelPairs.slice(-500);

            const neuralTelemetrySource = recoveredTrials.length > 0 ? recoveredTrials : inMemNeural;
            const dedupNeuralTel = neuralTelemetrySource.filter((ex) => {
                if (!ex || !Array.isArray(ex.u)) return false;
                return !interactive.some(it => it && Array.isArray(it.u) && coordinateDistance(ex.u, it.u) < 0.035);
            });
            const nextTrials = [...dedupNeuralTel, ...interactive].slice(-MAX_TRIALS_STORED);

            if (nextTrials.length === 0 && this.duelPairs.length === 0 && (opts.includeFeelLab !== true || this.feelLabPairs.length === 0)) {
                this._emitEvent('pretrain', 'No Explore trials or A/B duels found in memory or saved telemetry — start Train Explorer or A/B Duel first.');
                return { ok: false, trialCount: 0, pairCount: 0, error: 'No Explore trials or A/B duels found' };
            }

            this.trials = nextTrials;
            this.transitionModel = rebuildTransitionModelFromTrials(this.trials);
            this.svgdParticles = [];
            this._undoStack = [];
            const mineSource = recoveredTrials.length > 0 ? interactive : this.trials;
            const mined = [];
            for (let i = 1; i < mineSource.length; i++) {
                const prev = mineSource[i - 1];
                const cur = mineSource[i];
                if (!Array.isArray(prev?.u) || !Array.isArray(cur?.u)) continue;
                if (coordinateDistance(prev.u, cur.u) < 0.04) continue;
                const prevBad = (prev.dwellSec || 0) < 15 && !prev.bookmarked && (prev.edgeCount || 0) === 0;
                const curGood = (cur.dwellSec || 0) >= 40 || cur.bookmarked || (cur.edgeCount || 0) > 0;
                const curBad = (cur.dwellSec || 0) < 15 && !cur.bookmarked && (cur.edgeCount || 0) === 0;
                const prevGood = (prev.dwellSec || 0) >= 40 || prev.bookmarked || (prev.edgeCount || 0) > 0;
                const avDuel = Boolean(prev.isRecoil || cur.isRecoil);
                if (prevBad && curGood) {
                    mined.push({ uWin: cur.u, uLose: prev.u, weight: 1.0, aversionDuel: avDuel });
                } else if (prevGood && curBad) {
                    mined.push({ uWin: prev.u, uLose: cur.u, weight: 1.0, aversionDuel: avDuel });
                }
            }
            this.implicitPairs = [...recoveredPairs, ...mined].slice(-500);
            this._readinessDirty = true;
            this._workerTrialsDirty = true;
            this._workerPairsDirty = true;

            const res = await this._callWorker('pretrain', {
                ...this._buildWorkerDataFields(),
                epochs: 65,
                maxAversion: this.config.maxAversion,
                lockedDims: this.config.lockedDims,
                currentX: this.getCurrentCoordinate(),
                smartTrail: this.smartState.historyRing
            });
            this._applyWorkerResult(res);
            await this.saveState().catch(() => {});
            const totalPairs = this._allPairs().length;
            this._emitEvent('pretrain', `Re-trained purely on ${this.trials.length} Explore trials + ${totalPairs} duels (built-in macro telemetry excluded${recoveredTrials.length > 0 || recoveredDuels.length > 0 ? `, recovered ${recoveredTrials.length} trials & ${recoveredDuels.length} duels from telemetry` : ''}).`);
            return { ok: true, trialCount: this.trials.length, recoveredTelemetryTrials: recoveredTrials.length, recoveredDuels: recoveredDuels.length, pairCount: totalPairs, stats: this.lastTrainStats };
        } finally {
            this._busyTraining = false;
            this._emitChange();
        }
    }

    async updateConfig(patch = {}, nowMs = Date.now()) {
        if (!patch || typeof patch !== 'object') return { ...this.config };
        const prevMaxAv = Number(this.config.maxAversion ?? 0.28);
        const next = { ...this.config, ...patch };
        next.beta = Math.max(0.2, Math.min(3.0, Number(next.beta ?? 1.25)));
        next.maxAversion = Math.max(0.08, Math.min(0.65, Number(next.maxAversion ?? 0.28)));
        next.morphSpeed = Math.max(0.1, Math.min(1.5, Number(next.morphSpeed ?? 0.55)));
        next.repulsion = Math.max(0.0, Math.min(2.5, Number(next.repulsion ?? 0.75)));
        next.temperature = Math.max(0.0, Math.min(0.20, Number(next.temperature ?? 0.045)));
        next.xfSec = Math.max(0.5, Math.min(3.0, Number(next.xfSec ?? 1.5)));
        next.allowEarlySmartPreview = Boolean(next.allowEarlySmartPreview);
        next.useNeuralClimax = next.useNeuralClimax !== false;
        next.useSmartPacing = next.useSmartPacing !== false;
        if (!next.lockedDims || typeof next.lockedDims !== 'object') next.lockedDims = {};
        this.config = next;
        this.scheduleSaveState(300);

        if (Math.abs(next.maxAversion - prevMaxAv) > 1e-4 && this.gp.fitted) {
            const projRes = await this._callWorker('projection', {
                trials: this.trials,
                pairs: this._allPairs(),
                maxAversion: this.config.maxAversion,
                currentX: this.getCurrentCoordinate(),
                smartTrail: this.smartState.historyRing,
                sweepWaypoints: this.mode === 'sweep' ? this.sweepState.waypoints : null
            }).catch(() => null);
            if (projRes) this._applyWorkerResult(projRes);
        }
        this._emitChange(nowMs);
        return { ...this.config };
    }

    exportProfileObject() {
        return {
            format: 'hypnostation_neural_is_profile',
            version: 3,
            dim: SENSATION_SPACE_DIM,
            exportedAtIso: new Date().toISOString(),
            config: { ...this.config, lockedDims: { ...(this.config.lockedDims || {}) } },
            labPrior: this.labPrior,
            trials: this.trials.slice(-MAX_TRIALS_STORED),
            duelPairs: this.duelPairs.slice(-500),
            feelLabPairs: this.feelLabPairs.slice(-500),
            implicitPairs: this.implicitPairs.slice(-500),
            savedModes: this.savedModes.slice(0, MAX_SAVED_MODES),
            transitionModel: this.transitionModel,
            gp: this.gp.toCompactJSON(),
            weights: this.ensemble.trained ? this.ensemble.toJSON() : undefined
        };
    }

    async importProfileObject(parsed, options = {}) {
        if (!parsed || typeof parsed !== 'object') {
            return { ok: false, error: 'Invalid Neural iS profile JSON' };
        }
        const isValidCoord = (u) => Array.isArray(u) && u.length === SENSATION_SPACE_DIM;
        const isValidPair = (p) => p && isValidCoord(p.uWin) && isValidCoord(p.uLose);

        if (Number(parsed.dim) > 0 && Number(parsed.dim) !== SENSATION_SPACE_DIM) {
            return { ok: false, error: `Unsupported profile dimension (${parsed.dim}D; expected ${SENSATION_SPACE_DIM}D)` };
        }
        this._busyTraining = true;
        this._emitChange();
        try {
            if (parsed.config && typeof parsed.config === 'object') {
                this.config = { ...this.config, ...parsed.config, lockedDims: { ...(parsed.config.lockedDims || {}) } };
                this.sweepState.durationSec = Math.max(6, Math.min(600, Number(this.config.sweepDurationSec) || 60));
                this.sweepState.breathMode = (this.config.sweepBreathMode === 'phase_slip') ? 'phase_slip' : 'crest_hold';
            }
            if (parsed.labPrior) {
                this.setLabPrior(parsed.labPrior);
            }
            this.trials = Array.isArray(parsed.trials)
                ? parsed.trials.filter(t => t && isValidCoord(t.u) && Number.isFinite(Number(t.reward))).slice(-MAX_TRIALS_STORED)
                : [];
            this.duelPairs = Array.isArray(parsed.duelPairs) ? parsed.duelPairs.filter(isValidPair).slice(-500) : [];
            this.feelLabPairs = Array.isArray(parsed.feelLabPairs) ? parsed.feelLabPairs.filter(isValidPair).slice(-500) : [];
            this.implicitPairs = Array.isArray(parsed.implicitPairs) ? parsed.implicitPairs.filter(isValidPair).slice(-500) : [];
            this.transitionModel = parsed.transitionModel
                ? sanitizeTransitionModel(parsed.transitionModel)
                : rebuildTransitionModelFromTrials(this.trials);
            if (Array.isArray(parsed.savedModes)) {
                const importedModes = parsed.savedModes
                    .filter(m => m && typeof m.id === 'string' && isValidCoord(m.u))
                    .slice(0, MAX_SAVED_MODES)
                    .map((m, idx) => {
                        const cleanU = sanitizeCoordinate(m.u);
                        const desc = describeSavedModeCoordinate(cleanU, {
                            name: m.name,
                            source: m.source || 'imported',
                            autoFromSweetSpot: Boolean(m.autoFromSweetSpot),
                            index: idx + 1
                        });
                        return { ...m, u: cleanU, name: desc.name, badge: m.badge || desc.badge, summary: m.summary || desc.summary };
                    });
                if (options.mergeSavedModes) {
                    for (const im of importedModes) {
                        if (!this.savedModes.some(em => em.id === im.id || coordinateDistance(em.u, im.u) < 0.03)) {
                            this.savedModes.push(im);
                        }
                    }
                    this.savedModes = this.savedModes.slice(0, MAX_SAVED_MODES);
                } else {
                    this.savedModes = importedModes;
                }
            }
            this._undoStack = [];
            this.svgdParticles = [];
            this._readinessDirty = true;
            this._workerTrialsDirty = true;
            this._workerPairsDirty = true;
            this._workerLabPriorDirty = Boolean(this.labPrior);

            if (this.trials.length > 0 || this._allPairs().length > 0) {
                const res = await this._callWorker('pretrain', {
                    ...this._buildWorkerDataFields(),
                    epochs: 50,
                    maxAversion: this.config.maxAversion,
                    lockedDims: this.config.lockedDims,
                    currentX: this.getCurrentCoordinate(),
                    smartTrail: this.smartState.historyRing
                });
                this._applyWorkerResult(res);
            } else {
                this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
                this.ensemble = new FocStimNeuralEnsemble();
                this.qdAtlas = null;
                this.ardRelevance = [];
                this.contourMap = null;
                this.projection2D = { points: [], current: null, trail: [] };
                await this._callWorker('reset', {}).catch(() => {});
            }
            await this.saveState().catch(() => {});
            this._emitEvent('import', `📥 Imported Neural iS profile (${this.trials.length} trials, ${this.duelPairs.length} duels, ${this.savedModes.length} saved modes).`);
            return { ok: true, trialCount: this.trials.length, duelCount: this.duelPairs.length, savedModeCount: this.savedModes.length };
        } finally {
            this._busyTraining = false;
            this._emitChange();
        }
    }

    scheduleSaveState(delayMs = 500) {
        if (this._saveTimer) clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.saveState().catch(() => {});
        }, delayMs);
    }

    async saveState() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        const payload = {
            version: 3,
            dim: SENSATION_SPACE_DIM,
            savedAtIso: new Date().toISOString(),
            config: this.config,
            labPrior: this.labPrior,
            trials: this.trials.slice(-MAX_TRIALS_STORED),
            duelPairs: this.duelPairs.slice(-500),
            feelLabPairs: this.feelLabPairs.slice(-500),
            implicitPairs: this.implicitPairs.slice(-500),
            savedModes: this.savedModes.slice(0, MAX_SAVED_MODES),
            transitionModel: this.transitionModel,
            gp: this.gp.toCompactJSON(),
            weights: this.ensemble.trained ? this.ensemble.toJSON() : undefined
        };
        const jsonText = JSON.stringify(payload);
        const api = this._electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null);
        if (api && typeof api.focstimSaveNeuralState === 'function') {
            try {
                const res = await api.focstimSaveNeuralState({ jsonText });
                if (res && res.ok) return res;
            } catch (_) {}
        }
        if (this._storage) {
            try {
                this._storage.setItem(LOCAL_STORAGE_KEY, jsonText);
                return { ok: true, storage: 'localStorage' };
            } catch (_) {}
        }
        return { ok: false };
    }

    async loadState() {
        if (this._loaded) return { ok: true, cached: true };
        this._loaded = true;
        let parsed = null;
        const api = this._electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null);
        if (api && typeof api.focstimLoadNeuralState === 'function') {
            try {
                parsed = await api.focstimLoadNeuralState();
            } catch (_) {}
        }
        if (!parsed && this._storage) {
            try {
                parsed = JSON.parse(this._storage.getItem(LOCAL_STORAGE_KEY) || 'null');
            } catch (_) {}
        }
        if (parsed && typeof parsed === 'object') {
            if (parsed.config && typeof parsed.config === 'object') {
                this.config = { ...this.config, ...parsed.config };
                this.sweepState.durationSec = Math.max(6, Math.min(600, Number(this.config.sweepDurationSec) || 60));
                this.sweepState.breathMode = (this.config.sweepBreathMode === 'phase_slip') ? 'phase_slip' : 'crest_hold';
            }
            if (parsed.labPrior) {
                this.gp.setLabPrior(parsed.labPrior);
                this.labPrior = this.gp.labPrior;
            }
            const hasBadPairs = (arr) => Array.isArray(arr) && arr.some(p => p && (
                (Array.isArray(p.uWin) && p.uWin.length !== SENSATION_SPACE_DIM)
                || (Array.isArray(p.uLose) && p.uLose.length !== SENSATION_SPACE_DIM)
            ));
            const hasDimMismatch = (Number(parsed.dim) > 0 && Number(parsed.dim) !== SENSATION_SPACE_DIM)
                || (Number(parsed.gp?.D) > 0 && Number(parsed.gp.D) !== SENSATION_SPACE_DIM)
                || (Array.isArray(parsed.trials) && parsed.trials.length > 0 && parsed.trials.every(t => Array.isArray(t?.u) && t.u.length !== SENSATION_SPACE_DIM))
                || hasBadPairs(parsed.duelPairs)
                || hasBadPairs(parsed.feelLabPairs)
                || hasBadPairs(parsed.implicitPairs);
            if (hasDimMismatch) {
                this.trials = [];
                this.duelPairs = [];
                this.feelLabPairs = [];
                this.implicitPairs = [];
                this._prevSessionTrial = null;
                this._readinessDirty = true;
                this._workerTrialsDirty = true;
                this._workerPairsDirty = true;
                this._workerLabPriorDirty = Boolean(this.labPrior);
                this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
                this.ensemble = new FocStimNeuralEnsemble();
                this.transitionModel = createEmptyTransitionModel();
                this.qdAtlas = null;
                this.svgdParticles = [];
                this.ardRelevance = [];
                this.contourMap = null;
                this.smartState.geodesic = null;
                this.projection2D = { points: [], current: null, trail: [] };
                this.lastTrainStats = { epochs: 0, trialCount: 0, pairCount: 0, loss: 0, durationMs: 0 };
                await this._callWorker('reset', {}).catch(() => {});
                await this.saveState().catch(() => {});
                this._emitEvent('reset', 'Model upgraded & reset for 25D Sensation Space — ready to pre-train or explore.');
                this._emitChange();
                return { ok: true, trialCount: 0, resetForDimUpgrade: true };
            }
            const isValidPair = (p) => p && Array.isArray(p.uWin) && p.uWin.length === SENSATION_SPACE_DIM
                && Array.isArray(p.uLose) && p.uLose.length === SENSATION_SPACE_DIM;
            let migratedFalseRecoils = 0;
            if (Array.isArray(parsed.trials)) {
                this.trials = parsed.trials
                    .filter(t => t && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM)
                    .map((t) => {
                        const idStr = String(t.id || '');
                        const explicitRecoil = Boolean(
                            t.isRecoil ||
                            (Number(t.recoilCount) || 0) > 0 ||
                            idStr.startsWith('rec_') ||
                            idStr.includes('_rec_') ||
                            (t.aversion ?? 0) >= 0.99
                        );
                        if (!explicitRecoil && (t.aversion ?? 0) >= 0.55) {
                            migratedFalseRecoils++;
                            const dwell = Number(t.dwellSec) || 0;
                            return {
                                ...t,
                                aversion: dwell < 5 ? 0.30 : 0.15,
                                isRecoil: false,
                                recoilCount: 0,
                                quickSkip: true
                            };
                        }
                        return {
                            ...t,
                            isRecoil: explicitRecoil
                        };
                    });
            }
            if (Array.isArray(parsed.duelPairs)) {
                this.duelPairs = parsed.duelPairs.filter(isValidPair);
            }
            if (Array.isArray(parsed.feelLabPairs)) {
                this.feelLabPairs = parsed.feelLabPairs.filter(isValidPair);
            }
            if (Array.isArray(parsed.implicitPairs)) {
                this.implicitPairs = parsed.implicitPairs.filter(isValidPair);
            }
            this.transitionModel = parsed.transitionModel
                ? sanitizeTransitionModel(parsed.transitionModel)
                : rebuildTransitionModelFromTrials(this.trials);
            if (Array.isArray(parsed.savedModes)) {
                this.savedModes = parsed.savedModes
                    .filter(m => m && typeof m.id === 'string' && Array.isArray(m.u) && m.u.length === SENSATION_SPACE_DIM)
                    .slice(0, MAX_SAVED_MODES)
                    .map((m, idx) => {
                        const cleanU = sanitizeCoordinate(m.u);
                        const desc = describeSavedModeCoordinate(cleanU, {
                            name: m.name,
                            source: m.source || 'sweet_spot',
                            autoFromSweetSpot: Boolean(m.autoFromSweetSpot),
                            index: idx + 1
                        });
                        return {
                            ...m,
                            u: cleanU,
                            name: desc.name,
                            badge: m.badge || desc.badge,
                            summary: m.summary || desc.summary
                        };
                    });
            } else {
                // One-time upgrade: automatically promote existing bookmarked Sweet Spots into playable Saved Modes
                this.savedModes = [];
                const bookmarkedTrials = this.trials.filter(t => t && t.bookmarked && Array.isArray(t.u) && t.u.length === SENSATION_SPACE_DIM);
                for (const bt of bookmarkedTrials) {
                    const cleanU = sanitizeCoordinate(bt.u);
                    if (this.savedModes.some(m => coordinateDistance(m.u, cleanU) < 0.04)) continue;
                    const desc = describeSavedModeCoordinate(cleanU, {
                        source: 'sweet_spot',
                        autoFromSweetSpot: true,
                        index: this.savedModes.length + 1
                    });
                    this.savedModes.push({
                        id: `neural_custom_${bt.ts || Date.now()}_${this.savedModes.length + 1}`,
                        name: desc.name,
                        badge: desc.badge,
                        summary: desc.summary,
                        u: cleanU,
                        createdAtMs: Number(bt.ts) || Date.now(),
                        updatedAtMs: Number(bt.ts) || Date.now(),
                        source: 'sweet_spot',
                        autoFromSweetSpot: true,
                        muMean: Number((bt.reward ?? 1.5).toFixed(3))
                    });
                    if (this.savedModes.length >= MAX_SAVED_MODES) break;
                }
            }
            this._readinessDirty = true;
            this._workerTrialsDirty = true;
            this._workerPairsDirty = true;
            this._workerLabPriorDirty = Boolean(this.labPrior);

            if (parsed.gp) {
                const loadedGp = FocStimGaussianProcess.fromJSON(parsed.gp);
                if (loadedGp) {
                    if (migratedFalseRecoils > 0) loadedGp.fitted = false;
                    this.gp = loadedGp;
                    this.lastTrainStats = { ...loadedGp.lastFitStats };
                    this.ardRelevance = loadedGp.getArdRelevance();
                }
            }
            if (parsed.weights) {
                const loaded = FocStimNeuralEnsemble.fromJSON(parsed.weights);
                if (loaded) {
                    this.ensemble = loaded;
                } else if (this.gp) {
                    this.gp.fitted = false;
                }
            }
            this.gp.setPriorEnsemble(this.ensemble, Number(this.gp.nnPriorBlend ?? 0));
            if ((parsed.gp || (parsed.weights && this.ensemble.trained)) && migratedFalseRecoils === 0) {
                const lwRes = await this._callWorker('loadWeights', {
                    gpState: this.gp.toCompactJSON(),
                    flatWeights: this.ensemble.trained ? this.ensemble.packWeightsFlat() : null,
                    ensembleTrained: this.ensemble.trained,
                    nnPriorBlend: this.gp.nnPriorBlend,
                    maxAversion: this.config.maxAversion,
                    currentX: this.getCurrentCoordinate(),
                    smartTrail: this.smartState.historyRing,
                    ...this._buildWorkerDataFields()
                }).catch(() => null);
                this._applyWorkerResult(lwRes);
            } else if (this.trials.length > 0 || this.duelPairs.length > 0 || this.feelLabPairs.length > 0 || this.implicitPairs.length > 0) {
                await this._callWorker('syncTrials', this._buildWorkerDataFields()).catch(() => {});
            }
            if (!this.gp.fitted && (this.trials.length > 0 || this._allPairs().length > 0)) {
                const upRes = await this._callWorker('trainAndSuggest', {
                    ...this._buildWorkerDataFields(),
                    doTrain: true,
                    suggest: false,
                    currentX: this.getCurrentCoordinate(),
                    smartTrail: this.smartState.historyRing
                }).catch(() => null);
                this._applyWorkerResult(upRes);
                if (migratedFalseRecoils > 0) this.scheduleSaveState(250);
            } else if (this.trials.length > 0 && (!this.projection2D?.points || this.projection2D.points.length === 0)) {
                const projRes = await this._callWorker('projection', { trials: this.trials, currentX: this.getCurrentCoordinate() }).catch(() => null);
                if (projRes?.projection2D) this.projection2D = projRes.projection2D;
                if (projRes?.contourMap) this.contourMap = projRes.contourMap;
                if (projRes?.gpuInfo) this.gpuInfo = projRes.gpuInfo;
            }
            this._emitChange();
            return { ok: true, trialCount: this.trials.length };
        }
        return { ok: true, trialCount: 0 };
    }

    async resetModel() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        this.trials = [];
        this.duelPairs = [];
        this.feelLabPairs = [];
        this.implicitPairs = [];
        this._prevSessionTrial = null;
        this.duelState = {
            uA: null,
            uB: null,
            activeSlot: 'A',
            round: 0,
            championStreak: 0,
            heardA: true,
            heardB: false,
            lessSting: false,
            predA: null,
            predB: null,
            baldGain: 0,
            summaryA: '',
            summaryB: '',
            diffSummary: '',
            slotStartedAtMs: 0,
            refineAnchorU: null,
            refineLabel: '',
            refineRadius: 0.14
        };
        this._undoStack = [];
        this._lastKnownArmed = false;
        this._dwellPaused = false;
        this._inEdgeHoldFrame = false;
        this._climaxAnchorPeakU = null;
        this._readinessDirty = true;
        this._workerTrialsDirty = true;
        this._workerPairsDirty = true;
        this._workerLabPriorDirty = Boolean(this.labPrior);
        this.gp = new FocStimGaussianProcess({ labPrior: this.labPrior });
        this.ensemble = new FocStimNeuralEnsemble();
        this.gp.setPriorEnsemble(null, 0);
        this.transitionModel = createEmptyTransitionModel();
        this._motionPhase01 = 0.0;
        this._motionLastMs = null;
        this.smartState._discreteState = null;
        this.qdAtlas = null;
        this.svgdParticles = [];
        this.ardRelevance = [];
        this.contourMap = null;
        this.smartState.x = getDefaultCoordinate();
        this.smartState.v = new Array(SENSATION_SPACE_DIM).fill(0);
        this.smartState.historyRing = [];
        this.smartState.geodesic = null;
        this.smartState.geodesicPending = false;
        this.smartState.nextGeodesicAtMs = 0;
        this.smartState.lastIslandAnchorU = null;
        this.smartState.pendingTransitionFromU = null;
        this.smartState.lastIslandDestU = null;
        this.smartState.lastIslandArrivedMs = 0;
        this.smartState.lastIslandFeedbackLogged = false;
        this.smartState.islandDwellUntilMs = 0;
        this.smartState.curSustainability = 0.50;
        this.smartState.curSustObservations = 0;
        this.smartState.pacingMult = 1.0;
        this.smartState.lastGeodesicContrast = 0;
        this.sweepState = {
            waypoints: null,
            preview: [],
            startU: null,
            endU: null,
            lineType: 'gp_ray',
            summaryA: '',
            summaryB: '',
            diffSummary: '',
            s: 0.5,
            dir: 1,
            autoPlay: true,
            paused: false,
            durationSec: this.sweepState?.durationSec || 12,
            round: 0,
            stampedCount: 0,
            manualOverrideU: null,
            lastTickMs: 0,
            lastPredMs: 0,
            lastPred: null,
            _discreteState: null
        };
        if ((this.mode === 'smart' && !this.config.allowEarlySmartPreview) || this.mode === 'duel' || this.mode === 'sweep') {
            this.mode = 'off';
            this.activePoint = null;
        } else if (this.mode === 'explore' || this.mode === 'frontier' || this.mode === 'browse_is' || this.mode === 'smart') {
            this._startActivePoint(getDefaultCoordinate(), null);
        }
        this._browseHistoryRing = [];
        this._browseCursor = -1;
        this.projection2D = { points: [], current: null, trail: [] };
        this.lastTrainStats = { epochs: 0, trialCount: 0, pairCount: 0, loss: 0, durationMs: 0 };
        await this._callWorker('reset', {}).catch(() => {});
        const api = this._electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null);
        if (this.savedModes.length > 0) {
            await this.saveState().catch(() => {});
        } else {
            if (api && typeof api.focstimResetNeuralState === 'function') {
                try { await api.focstimResetNeuralState(); } catch (_) {}
            }
            if (this._storage) {
                try { this._storage.removeItem(LOCAL_STORAGE_KEY); } catch (_) {}
            }
        }
        this._emitEvent('reset', this.savedModes.length > 0
            ? `Neural iS model reset (${this.savedModes.length} saved custom modes preserved).`
            : 'Neural iS model and trial history reset.');
        this._emitChange();
        return { ok: true };
    }
}

let _sharedNeuralExplorer = null;
export function getSharedFocStimNeuralExplorer() {
    if (!_sharedNeuralExplorer) {
        _sharedNeuralExplorer = new FocStimNeuralExplorer();
    }
    return _sharedNeuralExplorer;
}
