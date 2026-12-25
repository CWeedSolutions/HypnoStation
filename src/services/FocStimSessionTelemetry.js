/**
 * FocStimSessionTelemetry.js
 * Opt-in local Session Telemetry Recorder, Behavioral Kinematics Analyzer, and
 * Section 8.1 Psychophysical / Blind Feel Lab results store for FOC-Stim V4.
 *
 * Opt-in by default (`enabled = false`). Records compact 2 Hz time-series + event snapshots
 * locally when armed, computes actionable synthesis summaries (adaptation knob slope %/min,
 * fast downward knob recoil markers with 500 ms lookback, per-pad impedance wetting curves,
 * edge/climax kinematics, mode dwell/skip stats, keyboard Sweet-Spot Bookmarks, and
 * post-session Rating Cards), and persists sessions via Electron IPC or localStorage fallback.
 */

export const FOCSTIM_RATING_ISSUE_TAGS = Object.freeze([
    { id: 'glans_sting', label: 'Glans Sting' },
    { id: 'scrotum_sting', label: 'Scrotum Sting' },
    { id: 'perineum_weak', label: 'Perineum Weak' },
    { id: 'numbness', label: 'Went Numb' },
    { id: 'rest_weak', label: 'Rest Felt Weak' },
    { id: 'harsh_transition', label: 'Harsh Transition' },
    { id: 'pad_peel', label: 'Pad Lifted' },
    { id: 'great_flow', label: 'Great Flow' }
]);

export const FOCSTIM_FEEL_LAB_TAGS = Object.freeze([
    { id: 'smoother', label: 'Smoother' },
    { id: 'deeper', label: 'Deeper' },
    { id: 'more_arousing', label: 'More Arousing' },
    { id: 'less_sting', label: 'Less Sting' }
]);

/**
 * Solves chronaxie tau (in microseconds, bounded 50..900 us) from an equal-sensation match
 * between two carrier frequencies (fLowHz, maLow) and (fHighHz, maHigh).
 * Fast myelinated A-beta genital mechanoreceptors commonly measure 60..150 us.
 * From Q0 = I / (2*pi*f * (1 + 1/(2*f*tau))) => I_hi / I_lo = (2*f_hi*tau + 1) / (2*f_lo*tau + 1)
 * => tau = (I_hi - I_lo) / (2 * (f_hi * I_lo - f_lo * I_hi)).
 */
export function solveChronaxieUs(fLowHz, maLow, fHighHz, maHigh) {
    const fl = Number(fLowHz), fh = Number(fHighHz);
    const il = Number(maLow), ih = Number(maHigh);
    if (!(fl > 100 && fh > fl && il > 0 && ih > il)) return null;
    const den = 2 * (fh * il - fl * ih);
    if (den <= 1e-9) return null;
    const tauUs = ((ih - il) / den) * 1e6;
    if (!Number.isFinite(tauUs) || tauUs < 50 || tauUs > 900) return null;
    return Math.round(tauUs);
}

/**
 * Combines saved per-pad chronaxie estimates ({ A, B, C }, each in 50..600 us) into a single
 * robust engine-wide tau_us value using the median (for 3 pads) or mean (for 2 pads), preventing
 * a single outlier pad from overwriting prior pad calibrations.
 */
export function combinePerPadChronaxieUs(tauByPad = {}) {
    if (!tauByPad || typeof tauByPad !== 'object') return null;
    const vals = ['A', 'B', 'C']
        .map(k => Number(tauByPad[k]))
        .filter(v => Number.isFinite(v) && v >= 50 && v <= 600)
        .sort((a, b) => a - b);
    if (vals.length === 0) return null;
    if (vals.length === 1) return Math.round(vals[0]);
    if (vals.length === 2) return Math.round((vals[0] + vals[1]) / 2);
    return Math.round(vals[1]); // 3-pad median
}

/**
 * Solves empirical Stevens' power-law exponent `b` from an equal-sensation midpoint or 3P center match:
 * Single-pad reference amplitude `I_single` feels equal to a 50/50 split between two pads at
 * amplitude `I_mid` (`boost = I_mid / I_single`):
 *   M_mid = 2 * (0.5 * boost)^b = 1 => b = ln(2) / ln(2 / boost).
 * When `isCenterTarget` is true (3P Center rotating swirl, e=0.85), multi-pad spatial summation can make
 * center feel equal or slightly stronger per mA than a single pad (`boost` in 0.70..1.01), in which case
 * we return a low-exponent center trim (`centerBalance` ~0.04..0.10) instead of rejecting as null.
 * Returns `{ b, boost, centerBalance }` bounded to physically sensible ranges.
 */
export function solveStevensExponentFromMidpoint(singleMa, midpointMa, isCenterTarget = false) {
    const s = Number(singleMa), m = Number(midpointMa);
    if (!(s > 0 && m > 0)) return null;
    const boost = m / s;
    if (isCenterTarget && boost >= 0.70 && boost <= 1.01) {
        // Rotating 3P center felt >= single pad per mA: strong spatial summation (low b, modest center trim)
        const bEst = Number(Math.max(1.05, Math.min(1.25, 1.05 + 0.12 * ((boost - 0.70) / 0.31))).toFixed(2));
        const centerBalance = Math.max(0.04, Math.min(0.11, Number((0.08 * boost).toFixed(3))));
        return {
            b: bEst,
            boost: Number(boost.toFixed(3)),
            centerBalance
        };
    }
    // Standard 2-pad midpoint boost expected in (1.01 .. 1.98), e.g., ~1.414 at b=2, ~1.20 at b=1.35
    if (!(boost > 1.01 && boost < 1.98)) return null;
    const b = Math.log(2) / Math.log(2 / boost);
    if (!Number.isFinite(b) || b < 1.05 || b > 3.5) return null;
    // Map empirical b + center gain onto firmware centerBalance (0.01..0.25; b=1.8 -> ~0.14, b=1.34 -> ~0.104)
    const centerBalance = Math.max(0.01, Math.min(0.25, Number((0.14 * (b / 1.8)).toFixed(3))));
    return {
        b: Number(b.toFixed(2)),
        boost: Number(boost.toFixed(3)),
        centerBalance
    };
}

/**
 * Ordinary least-squares linear slope (units per minute) for [{ tSec, val }].
 */
export function computeSlopePerMin(points = []) {
    if (!Array.isArray(points) || points.length < 3) return null;
    let n = 0, sumX = 0, sumY = 0, sumXX = 0, sumXY = 0;
    for (const pt of points) {
        const x = Number(pt.tSec);
        const y = Number(pt.val);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        n++;
        sumX += x;
        sumY += y;
        sumXX += x * x;
        sumXY += x * y;
    }
    if (n < 3) return null;
    const denom = n * sumXX - sumX * sumX;
    if (Math.abs(denom) < 1e-6) return null;
    const slopePerSec = (n * sumXY - sumX * sumY) / denom;
    return Number((slopePerSec * 60.0).toFixed(2));
}

function safeNum(v, fb = 0, decimals = 2) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return decimals === null ? n : Number(n.toFixed(decimals));
}

function calcZMag(r, x) {
    const rn = Number(r) || 0, xn = Number(x) || 0;
    return Number(Math.hypot(rn, xn).toFixed(1));
}

function calcZPhaseDeg(r, x) {
    const rn = Number(r) || 0, xn = Number(x) || 0;
    if (rn <= 0 && xn === 0) return 0;
    return Number(((Math.atan2(xn, rn) * 180) / Math.PI).toFixed(1));
}

const STORAGE_OPT_IN_KEY = 'focstim_telemetry_opt_in_v1';
const STORAGE_SESSIONS_KEY = 'focstim_telemetry_sessions_v1';
const STORAGE_LAB_RESULTS_KEY = 'focstim_lab_results_v1';
const STORAGE_LAST_GROUP_KEY = 'focstim_telemetry_last_group_v1';
const SESSION_GROUP_GAP_MS = 10 * 60 * 1000; // Auto-link fragments separated by <= 10 min into one logical sitting
const MAX_LOCAL_SESSIONS = 40;
const MAX_SAMPLES_PER_SESSION = 14400; // 2 hours @ 2 Hz

export class FocStimSessionTelemetryRecorder {
    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.enabled = false; // Strictly opt-in by default
        this.sampleIntervalMs = Math.max(250, Number(options.sampleIntervalMs) || 500); // 2 Hz default
        this.checkpointIntervalMs = Math.max(2000, Number(options.checkpointIntervalMs) || 60000); // 60 s lightweight async disk checkpoint
        this._storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
        this._electronAPI = options.electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null);

        // Active recording session state
        this.recording = false;
        this._session = null;
        this._lastSampleMs = 0;
        this._lastCheckpointMs = 0;
        this._persistChain = Promise.resolve();
        this._checkpointInFlight = false;
        this.lastPersistError = '';
        this.lastSavedPath = '';
        this.lastSaveAtMs = 0;
        this._lastSessionGroup = null;
        this._recentRing = []; // last ~2 s of high-res snapshots for 500 ms recoil lookback
        this._lastRecoilAtMs = 0;
        this._lastKnobPct = null;
        this._lastAppLevel = null;
        this._currentModeId = null;
        this._currentModeEnteredMs = 0;
        this._edgeActive = false;
        this._edgeRebuildEndMs = 0;
        this._lastEdgeMs = 0;
        this._lastClimaxStage = 'off';
        this._lastAutoDropEventMs = 0;
        this._windUpStartMs = 0;
        this._lastLimCounters = null;
        this._pendingRatingSession = null;

        this._loadOptInPref();
        this._loadLastSessionGroup();
    }

    _loadLastSessionGroup() {
        if (!this._storage) return;
        try {
            const parsed = JSON.parse(this._storage.getItem(STORAGE_LAST_GROUP_KEY) || 'null');
            if (parsed && parsed.groupId && Number.isFinite(parsed.endedAtMs)) {
                this._lastSessionGroup = parsed;
            }
        } catch (_) {}
    }

    _saveLastSessionGroup(groupId, partIndex, endedAtMs) {
        this._lastSessionGroup = { groupId, partIndex, endedAtMs };
        if (this._storage) {
            try {
                this._storage.setItem(STORAGE_LAST_GROUP_KEY, JSON.stringify(this._lastSessionGroup));
            } catch (_) {}
        }
    }

    _loadOptInPref() {
        if (!this._storage) return;
        try {
            const raw = this._storage.getItem(STORAGE_OPT_IN_KEY);
            this.enabled = (raw === '1' || raw === 'true');
        } catch (_) {
            this.enabled = false;
        }
    }

    setEnabled(enabled) {
        this.enabled = Boolean(enabled);
        if (this._storage) {
            try {
                this._storage.setItem(STORAGE_OPT_IN_KEY, this.enabled ? '1' : '0');
            } catch (_) {}
        }
        return this.enabled;
    }

    isRecording() {
        return Boolean(this.recording && this._session);
    }

    getPendingRatingSession() {
        return this._pendingRatingSession;
    }

    clearPendingRatingSession() {
        this._pendingRatingSession = null;
    }

    startSession(meta = {}, nowMs = Date.now()) {
        if (!this.enabled) return null;
        if (this.recording && this._session) return this._session;
        const id = `foc_${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}_${Math.floor(Math.random() * 900 + 100)}`;
        let groupId = id;
        let partIndex = 1;
        if (this._lastSessionGroup && Number.isFinite(this._lastSessionGroup.endedAtMs)) {
            const gapMs = nowMs - this._lastSessionGroup.endedAtMs;
            if (gapMs >= 0 && gapMs <= SESSION_GROUP_GAP_MS) {
                groupId = this._lastSessionGroup.groupId;
                partIndex = (Number(this._lastSessionGroup.partIndex) || 1) + 1;
            }
        }
        this._session = {
            version: 1,
            id,
            groupId,
            partIndex,
            startedAtMs: nowMs,
            startedAtIso: new Date(nowMs).toISOString(),
            endedAtMs: null,
            durationSec: 0,
            meta: {
                backend: meta.backend || meta.hardwareBackend || 'focstim_v4',
                transport: meta.transport || 'unknown',
                topology: Number(meta.topology) || 2,
                engine: Number(meta.engine) || 2,
                climaxProfile: meta.climaxProfile || 'phasic_expulsion',
                spatialMode: meta.spatialMode || 'split_zone_ping_pong',
                tauUs: Number(meta.tauUs) || 355,
                tauPad: Array.isArray(meta.tauPad) ? meta.tauPad.slice(0, 3).map(v => Number(v) || 0) : [0, 0, 0],
                shannonK: Number(meta.shannonK) || 1.55,
                padAreasCm2: Array.isArray(meta.padAreasCm2) ? [...meta.padAreasCm2] : [10, 18, 22, 18],
                peelGuardEn: Boolean(meta.peelGuardEn),
                antiHab: meta.antiHab !== undefined ? Boolean(meta.antiHab) : true,
                restS: Number(meta.restS ?? 30),
                restEveryS: Number(meta.restEveryS ?? 150),
                afterglowM: Number(meta.afterglowM ?? 6),
                adaptComp: meta.adaptComp !== undefined ? Boolean(meta.adaptComp) : true,
                climaxReservePct: Number(meta.climaxReservePct ?? 15),
                doseGuardEn: meta.doseGuardEn !== undefined ? Boolean(meta.doseGuardEn) : true,
                centerBalance: Number(meta.centerBalance ?? 0.14),
                scrotumBCap: Number(meta.scrotumBCap ?? 0.45)
            },
            samples: [],
            events: [],
            recoils: [],
            bookmarks: [],
            modeSegments: [],
            rating: null,
            summary: null
        };
        this.recording = true;
        this._lastSampleMs = 0;
        this._lastCheckpointMs = 0;
        this.lastPersistError = '';
        this._recentRing = [];
        this._lastRecoilAtMs = 0;
        this._lastKnobPct = null;
        this._lastAppLevel = null;
        this._currentModeId = meta.modeId || null;
        this._currentModeEnteredMs = nowMs;
        this._edgeActive = false;
        this._edgeRebuildEndMs = 0;
        this._lastEdgeMs = 0;
        this._lastClimaxStage = 'off';
        this._lastAutoDropEventMs = 0;
        this._windUpStartMs = 0;
        this._lastLimCounters = null;
        this._pendingRatingSession = null;
        return this._session;
    }

    /**
     * Ingests a live engine + hardware telemetry tick. Safe to call at 10–40 Hz;
     * maintains a 2 s lookback ring for recoil markers and downsamples time-series to 2 Hz.
     */
    recordTick(snap = {}, nowMs = Date.now()) {
        if (!this.recording || !this._session) return null;
        const tSec = Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(2));
        const ft = snap.focstimTelemetry || {};
        const skinR = Array.isArray(ft.skin_ohm) ? ft.skin_ohm : [0, 0, 0, 0];
        const skinX = Array.isArray(ft.skin_react_ohm) ? ft.skin_react_ohm : [0, 0, 0, 0];
        const rms = Array.isArray(ft.rms_mA) ? ft.rms_mA : [0, 0, 0, 0];
        const peel = Array.isArray(ft.peel) ? ft.peel : [0, 0, 0, 0];

        const pot = safeNum(ft.knob_pct, 0, 1);
        const lvl = safeNum(snap.targetPower ?? snap.baseTargetStrengthA ?? 0, 0, 1);
        // Track unmodulated user slider level separately so breath/burst power modulation never triggers false slider recoils
        const baseLvl = safeNum(snap.baseTargetStrengthA ?? snap.targetPower ?? 0, 0, 1);
        const modeId = String(snap.receptorMode || this._currentModeId || 'unknown');
        const freqA = Array.isArray(snap.freqHzA) ? safeNum(snap.freqHzA[0], 0, 1) : safeNum(ft.v0?.Hz, 0, 1);
        const intA0 = Array.isArray(snap.waveIntA) ? safeNum(snap.waveIntA[0], 0, 1) : 0;

        // Track mode switches & < 20s quick-skips
        if (this._currentModeId && modeId !== this._currentModeId) {
            this._closeModeSegment(nowMs, modeId);
        } else if (!this._currentModeId) {
            this._currentModeId = modeId;
            this._currentModeEnteredMs = nowMs;
        }

        // Track Edge rebuild completion & automatic stage drops (Landing / Edge-Surf Hold / Breather)
        const edgePhase = String(snap.edgePhase || 'off');
        if (this._edgeActive && edgePhase === 'off') {
            this._edgeRebuildEndMs = nowMs;
            this._lastAutoDropEventMs = nowMs;
        }
        this._edgeActive = (edgePhase !== 'off');
        const curClimaxStage = String(snap.climaxStage || 'off');
        if (curClimaxStage !== this._lastClimaxStage) {
            this._lastClimaxStage = curClimaxStage;
            this._lastAutoDropEventMs = nowMs;
        }
        const suppressRecoil = Boolean(
            snap.inDrop ||
            this._edgeActive ||
            snap.edgeSurfInHold ||
            snap.breather ||
            curClimaxStage === 'afterglow' ||
            (nowMs - this._lastAutoDropEventMs) < 2000
        );

        const masterMa = safeNum(ft.master_mA, 0, 2);
        const v0Fc = Math.round(Number(ft.v0?.fc) || 0);
        // Prefer authoritative ESP32 e2.q_uc; fall back to Weiss-Lapicque Q0 estimate if firmware predates e2 compact telemetry
        let qUc = safeNum(ft.q_uc, 0, 2);
        if (qUc <= 0 && masterMa > 0.05 && v0Fc >= 200) {
            const tauS = Math.max(50, Math.min(900, Number(this._session.meta?.tauUs) || 355)) * 1e-6;
            const kf = 2 * Math.PI * (v0Fc + 0.5 / tauS);
            if (kf > 0) qUc = safeNum(((masterMa * 1e-3) / kf) * 1e6, 0, 2);
        }
        const wdFlag = ft.latch ? 2 : (ft.wd_trip ? 1 : 0);
        const tickDt = Math.max(0, Math.round(Number(snap.tickDtMs) || 0));

        const compact = {
            t: tSec,
            ms: nowMs,
            baseLvl,
            mode: modeId,
            spatial: String(snap.spatialMode || ''),
            climax: String(snap.climaxStage || 'off'),
            cxProf: String(snap.climaxProfile || ''),
            lvl,
            pot,
            mA: masterMa,
            qUc,
            rms: [safeNum(rms[0], 0, 1), safeNum(rms[1], 0, 1), safeNum(rms[2], 0, 1)],
            zMag: [calcZMag(skinR[0], skinX[0]), calcZMag(skinR[1], skinX[1]), calcZMag(skinR[2], skinX[2])],
            zPh: [calcZPhaseDeg(skinR[0], skinX[0]), calcZPhaseDeg(skinR[1], skinX[1]), calcZPhaseDeg(skinR[2], skinX[2])],
            peel: [Number(peel[0]) || 0, Number(peel[1]) || 0, Number(peel[2]) || 0],
            vUtil: safeNum(ft.volt_util, 0, 2),
            xfUtil: safeNum(ft.xfmr_util, 0, 2),
            planMin: safeNum(ft.plan_scale_min ?? 1, 1, 3),
            rmsMin: safeNum(ft.rms_scale_min ?? 1, 1, 3),
            chgLim: Number(ft.charge_lim) || 0,
            cadLim: Number(ft.carrier_adapt_lim) || 0,
            rmsLim: Number(ft.rms_lim) || 0,
            rxGap: Number(ft.rx_gap_ms) || 0,
            tickDt,
            wd: wdFlag,
            breath: safeNum(snap.breathWave, 0, 2),
            panX: safeNum(snap.panX, 0, 2),
            panY: safeNum(snap.panY, 0, 2),
            v0Hz: freqA,
            v0Fc,
            v1Fc: Math.round(Number(ft.v1?.fc) || 0),
            ...(snap.hardwareBackend === 'coyote_v3' ? { dutyA: intA0, chB: safeNum(snap.strengthB, 0, 0) } : {}),
            ellip: safeNum(ft.ellip, 0, 2),
            br: Boolean(snap.breather || ft.breather) ? 1 : 0,
            val: Boolean(snap.valley || ft.valley) ? 1 : 0,
            ...(Array.isArray(snap.neuralU) ? { nU: snap.neuralU.map(v => safeNum(v, 0.5, 2)), nMode: String(snap.neuralMode || '') } : {})
        };

        // Keep 2.2 s ring for 500 ms lookback & fast downward recoil detection
        this._recentRing.push(compact);
        while (this._recentRing.length > 0 && (nowMs - this._recentRing[0].ms) > 2200) {
            this._recentRing.shift();
        }

        // Baseline STM32 limit counters on first tick
        if (!this._lastLimCounters) {
            this._lastLimCounters = { chg: compact.chgLim, cad: compact.cadLim, rms: compact.rmsLim };
        }

        // Automatic "Sting / Hot-Spot Recoil Marker": fast downward knob (>10% in <=1.5s) or user slider (>15 units in <=1.5s)
        // Uses unmodulated baseLvl so breath/burst modulation never creates false slider recoils.
        // Also ignores watchdog/latch or zero-pot reconnect dropouts.
        const zeroPotGlitch = pot <= 0.5 && ft.stm32_play === false;
        if (snap.armed && !suppressRecoil && wdFlag === 0 && !ft.latch && !zeroPotGlitch && (nowMs - this._lastRecoilAtMs) >= 3000) {
            let maxPot15 = pot;
            let maxBaseLvl15 = baseLvl;
            let lookback = null;
            for (const r of this._recentRing) {
                const age = nowMs - r.ms;
                if (age <= 1500) {
                    if (r.pot > maxPot15) maxPot15 = r.pot;
                    if (r.baseLvl > maxBaseLvl15) maxBaseLvl15 = r.baseLvl;
                }
                if (age >= 400 && age <= 700) {
                    lookback = r;
                }
            }
            const potDrop = maxPot15 - pot;
            const lvlDrop = maxBaseLvl15 - baseLvl;
            if (potDrop >= 10.0 || lvlDrop >= 15.0) {
                this._lastRecoilAtMs = nowMs;
                const prior = lookback || this._recentRing[0] || compact;
                this._session.recoils.push({
                    t: tSec,
                    source: potDrop >= 10.0 ? 'knob' : 'slider',
                    potDropPct: safeNum(potDrop, 0, 1),
                    lvlDrop: safeNum(lvlDrop, 0, 1),
                    prior500ms: {
                        mode: prior.mode,
                        spatial: prior.spatial,
                        climax: prior.climax,
                        v0Hz: prior.v0Hz,
                        v0Fc: prior.v0Fc,
                        v1Fc: prior.v1Fc,
                        ellip: prior.ellip,
                        breath: prior.breath,
                        panX: prior.panX,
                        panY: prior.panY,
                        mA: prior.mA,
                        zMag: [...prior.zMag],
                        peel: [...prior.peel],
                        ...(Array.isArray(prior.nU) ? { nU: [...prior.nU], nMode: String(prior.nMode || '') } : {})
                    }
                });
            }
        }

        this._lastKnobPct = pot;
        this._lastAppLevel = baseLvl;

        // Downsampled 2 Hz storage + lightweight periodic async checkpointing
        if (this._lastSampleMs === 0 || (nowMs - this._lastSampleMs) >= this.sampleIntervalMs) {
            this._lastSampleMs = nowMs;
            if (this._session.samples.length < MAX_SAMPLES_PER_SESSION) {
                const { ms: _dropMs, baseLvl: _dropBaseLvl, ...stored } = compact;
                this._session.samples.push(stored);
            }
            if (this._lastCheckpointMs === 0 || (nowMs - this._lastCheckpointMs) >= this.checkpointIntervalMs) {
                this._lastCheckpointMs = nowMs;
                if (!this._checkpointInFlight) {
                    this.checkpointNow(nowMs);
                }
            }
        }
        return compact;
    }

    _closeModeSegment(nowMs, nextModeId = null) {
        if (!this._session || !this._currentModeId) return;
        const dwellSec = Math.max(0, (nowMs - this._currentModeEnteredMs) / 1000);
        const startT = Math.max(0, (this._currentModeEnteredMs - this._session.startedAtMs) / 1000);
        const endT = Math.max(startT, (nowMs - this._session.startedAtMs) / 1000);
        // Compute knob/level adaptation slope over samples inside this segment
        const potPts = [];
        const lvlPts = [];
        for (const s of this._session.samples) {
            if (s.t >= startT && s.t <= endT && s.mode === this._currentModeId) {
                potPts.push({ tSec: s.t, val: s.pot });
                lvlPts.push({ tSec: s.t, val: s.lvl });
            }
        }
        this._session.modeSegments.push({
            mode: this._currentModeId,
            startSec: Number(startT.toFixed(1)),
            dwellSec: Number(dwellSec.toFixed(1)),
            quickSkip: Boolean(nextModeId && dwellSec < 20.0),
            potSlopePctPerMin: dwellSec >= 20 ? computeSlopePerMin(potPts) : null,
            lvlSlopePerMin: dwellSec >= 20 ? computeSlopePerMin(lvlPts) : null
        });
        this._currentModeId = nextModeId;
        this._currentModeEnteredMs = nowMs;
    }

    /**
     * Records an edge/stage/climax event: 'edge' | 'resume' | 'wind_up' | 'summit' | 'contraction' | 'landing' | 'plateau'
     */
    recordEvent(kind, details = {}, nowMs = Date.now()) {
        if (!this.recording || !this._session) return null;
        const tSec = Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(2));
        const ev = {
            t: tSec,
            kind: String(kind || 'event'),
            mode: String(details.mode || this._currentModeId || ''),
            climaxProfile: String(details.climaxProfile || this._session.meta.climaxProfile || ''),
            climaxStage: String(details.climaxStage || ''),
            ...details
        };
        if (ev.kind === 'edge') {
            if (this._edgeRebuildEndMs > 0 && (nowMs - this._edgeRebuildEndMs) <= 10000) {
                ev.rebuildOvershoot = true;
            }
            if (this._lastEdgeMs > 0) {
                ev.interEdgeSec = Number(((nowMs - this._lastEdgeMs) / 1000).toFixed(1));
            }
            this._lastEdgeMs = nowMs;
        } else if (ev.kind === 'wind_up') {
            this._windUpStartMs = nowMs;
        } else if (ev.kind === 'contraction' || ev.kind === 'summit') {
            if (this._windUpStartMs > 0) {
                ev.sinceWindUpSec = Number(((nowMs - this._windUpStartMs) / 1000).toFixed(1));
            }
        }
        this._session.events.push(ev);
        return ev;
    }

    /**
     * Section 8.2 Category 5: Zero-UI keyboard Sweet-Spot Bookmark (`B` hotkey).
     * Captures exact instantaneous synthesis, carrier, drift, breath, and 3P coordinates.
     */
    addSweetSpotBookmark(snapshot = {}, nowMs = Date.now()) {
        if (!this.recording || !this._session) return null;
        const latest = this._recentRing.length > 0 ? this._recentRing[this._recentRing.length - 1] : null;
        const tSec = Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(2));
        const rawNu = Array.isArray(snapshot.neuralU) ? snapshot.neuralU : (Array.isArray(latest?.nU) ? latest.nU : null);
        const nMode = String(snapshot.neuralMode || latest?.nMode || '');
        const bm = {
            t: tSec,
            mode: String(snapshot.receptorMode || latest?.mode || this._currentModeId || ''),
            spatial: String(snapshot.spatialMode || latest?.spatial || ''),
            climaxStage: String(snapshot.climaxStage || latest?.climax || 'off'),
            climaxProfile: String(snapshot.climaxProfile || this._session.meta.climaxProfile || ''),
            character: safeNum(snapshot.character, 0, 2),
            scrotumBCap: safeNum(snapshot.scrotumBCap, 0.45, 2),
            centerBalance: safeNum(snapshot.centerBalance, 0.14, 3),
            pot: latest ? latest.pot : safeNum(snapshot.knobPct, 0, 1),
            lvl: latest ? latest.lvl : safeNum(snapshot.targetPower, 0, 1),
            mA: latest ? latest.mA : safeNum(snapshot.masterMa, 0, 2),
            v0Hz: latest ? latest.v0Hz : safeNum(snapshot.v0Hz, 0, 1),
            v0Fc: latest ? latest.v0Fc : Math.round(Number(snapshot.v0Fc) || 0),
            v1Fc: latest ? latest.v1Fc : Math.round(Number(snapshot.v1Fc) || 0),
            ellip: latest ? latest.ellip : safeNum(snapshot.ellip, 0, 2),
            breath: latest ? latest.breath : safeNum(snapshot.breathWave, 0, 2),
            panX: latest ? latest.panX : safeNum(snapshot.panX, 0, 2),
            panY: latest ? latest.panY : safeNum(snapshot.panY, 0, 2),
            zMag: latest ? [...latest.zMag] : [0, 0, 0],
            ...(rawNu ? { nU: rawNu.map(v => safeNum(v, 0.5, 2)), nMode } : {})
        };
        this._session.bookmarks.push(bm);
        this.checkpointNow(nowMs);
        return bm;
    }

    /**
     * Writes an in-progress snapshot of the active session to disk/storage without ending it.
     * Skips O(N) summary computation on periodic checkpoints to prevent renderer main-thread stalls.
     */
    checkpointNow(nowMs = Date.now()) {
        if (!this.recording || !this._session) return Promise.resolve({ ok: false });
        this._checkpointInFlight = true;
        const draft = {
            ...this._session,
            inProgress: true,
            endedAtMs: nowMs,
            durationSec: Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(1))
        };
        const p = this.persistSession(draft);
        p.finally(() => { this._checkpointInFlight = false; });
        return p;
    }

    /**
     * Best-effort flush invoked on window beforeunload/pagehide
     * so closing HypnoStation while armed still saves the recorded session.
     */
    flushBeforeUnload(reason = 'window_unload', nowMs = Date.now()) {
        if (!this.recording || !this._session) return;
        try {
            this._closeModeSegment(nowMs, null);
            this._session.inProgress = false;
            this._session.endedAtMs = nowMs;
            this._session.endReason = String(reason || 'window_unload');
            this._session.durationSec = Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(1));
            this._session.summary = this._computeSummary(this._session);
            const completed = this._session;
            this.recording = false;
            this._session = null;
            this._saveLastSessionGroup(completed.groupId || completed.id, completed.partIndex || 1, nowMs);
            this.persistSession(completed).catch(() => {});
        } catch (_) {}
    }

    /**
     * Ends the active telemetry session on disarm/stop, computes summary insights,
     * saves locally, and marks it ready for the optional Post-Session Rating Card.
     */
    async finishSession(reason = 'disarm', nowMs = Date.now()) {
        if (!this.recording || !this._session) return null;
        this._closeModeSegment(nowMs, null);
        this._session.inProgress = false;
        this._session.endedAtMs = nowMs;
        this._session.endReason = String(reason || 'disarm');
        this._session.durationSec = Number(Math.max(0, (nowMs - this._session.startedAtMs) / 1000).toFixed(1));
        this._session.summary = this._computeSummary(this._session);
        const completed = this._session;
        this.recording = false;
        this._session = null;
        this._saveLastSessionGroup(completed.groupId || completed.id, completed.partIndex || 1, nowMs);
        // Offer post-session rating card if session ran for >= 5 s (or has bookmarks/events)
        if (completed.durationSec >= 5.0 || completed.bookmarks.length > 0 || completed.events.length > 0) {
            this._pendingRatingSession = completed;
        }
        await this.persistSession(completed);
        return completed;
    }

    async attachPostSessionRating(sessionId, rating = {}) {
        const target = (this._pendingRatingSession && (!sessionId || this._pendingRatingSession.id === sessionId))
            ? this._pendingRatingSession
            : null;
        const cleanRating = {
            pleasure: Math.max(0, Math.min(5, Math.round(Number(rating.pleasure) || 0))),
            climaxDepth: Math.max(0, Math.min(5, Math.round(Number(rating.climaxDepth) || 0))),
            tags: Array.isArray(rating.tags) ? rating.tags.map(String).slice(0, 12) : [],
            notes: String(rating.notes || '').trim().slice(0, 500),
            ratedAtIso: new Date().toISOString()
        };
        if (target) {
            target.rating = cleanRating;
            this._pendingRatingSession = null;
            await this.persistSession(target);
            return target;
        }
        // Fallback: load session by id if provided
        if (sessionId) {
            const loaded = await this.loadSession(sessionId);
            if (loaded) {
                loaded.rating = cleanRating;
                await this.persistSession(loaded);
                return loaded;
            }
        }
        return null;
    }

    _computeSummary(sess) {
        const samples = sess.samples || [];
        const events = sess.events || [];
        const segments = sess.modeSegments || [];

        // 1. Overall knob & level adaptation slopes
        const potSlopePctPerMin = computeSlopePerMin(samples.map(s => ({ tSec: s.t, val: s.pot })));
        const lvlSlopePerMin = computeSlopePerMin(samples.map(s => ({ tSec: s.t, val: s.lvl })));

        // 2. Per-mode dwell & quick-skip aggregation
        const modeStats = {};
        for (const seg of segments) {
            if (!modeStats[seg.mode]) {
                modeStats[seg.mode] = { dwellSec: 0, quickSkips: 0, visits: 0, potSlopes: [] };
            }
            modeStats[seg.mode].dwellSec = Number((modeStats[seg.mode].dwellSec + seg.dwellSec).toFixed(1));
            modeStats[seg.mode].visits++;
            if (seg.quickSkip) modeStats[seg.mode].quickSkips++;
            if (seg.potSlopePctPerMin !== null) modeStats[seg.mode].potSlopes.push(seg.potSlopePctPerMin);
        }

        // 3. Edge & climax kinematics
        const edgeEvents = events.filter(e => e.kind === 'edge');
        const summitEvents = events.filter(e => e.kind === 'summit' || e.kind === 'contraction');
        const timeToFirstEdgeSec = edgeEvents.length > 0 ? edgeEvents[0].t : null;
        const interEdgeIntervalsSec = edgeEvents.filter(e => e.interEdgeSec !== undefined).map(e => e.interEdgeSec);
        const edgeRebuildOvershoots = edgeEvents.filter(e => e.rebuildOvershoot).length;
        const preEdgeModes = edgeEvents.map(e => e.mode).filter(Boolean);
        const preSummitModes = summitEvents.map(e => e.mode).filter(Boolean);

        // 4. Impedance wetting curve (early 0-60s vs late last 60s) & headroom clamp hits
        const zEarly = [0, 0, 0], zEarlyN = [0, 0, 0];
        const zLate = [0, 0, 0], zLateN = [0, 0, 0];
        const lateCut = Math.max(0, sess.durationSec - 60);
        let maxVoltUtil = 0, maxXfmrUtil = 0, minPlanScale = 1.0, minRmsScale = 1.0;
        let peelWarnSamples = 0, maxRxGapMs = 0, maxTickDtMs = 0, rendererStallCount = 0;
        let wdTripSamples = 0, wdLatchSamples = 0;
        for (const s of samples) {
            if (s.vUtil > maxVoltUtil) maxVoltUtil = s.vUtil;
            if (s.xfUtil > maxXfmrUtil) maxXfmrUtil = s.xfUtil;
            if (s.planMin > 0 && s.planMin < minPlanScale) minPlanScale = s.planMin;
            if (s.rmsMin > 0 && s.rmsMin < minRmsScale) minRmsScale = s.rmsMin;
            if (s.rxGap > maxRxGapMs) maxRxGapMs = s.rxGap;
            if (s.tickDt > maxTickDtMs) maxTickDtMs = s.tickDt;
            if (s.tickDt >= 150) rendererStallCount++;
            if (s.wd === 1) wdTripSamples++;
            else if (s.wd >= 2) wdLatchSamples++;
            if (Array.isArray(s.peel) && s.peel.some(p => p >= 1)) peelWarnSamples++;
            for (let c = 0; c < 3; c++) {
                const zm = Number(s.zMag?.[c]) || 0;
                if (zm > 40) {
                    if (s.t <= 60) { zEarly[c] += zm; zEarlyN[c]++; }
                    if (s.t >= lateCut) { zLate[c] += zm; zLateN[c]++; }
                }
            }
        }
        const firstSample = samples[0] || null;
        const lastSample = samples[samples.length - 1] || null;
        const chargeLimitDelta = (firstSample && lastSample) ? Math.max(0, lastSample.chgLim - firstSample.chgLim) : 0;
        const carrierAdaptDelta = (firstSample && lastSample) ? Math.max(0, lastSample.cadLim - firstSample.cadLim) : 0;
        const rmsLimitDelta = (firstSample && lastSample) ? Math.max(0, lastSample.rmsLim - firstSample.rmsLim) : 0;

        return {
            sampleCount: samples.length,
            durationSec: sess.durationSec,
            potSlopePctPerMin,
            lvlSlopePerMin,
            recoilCount: (sess.recoils || []).length,
            bookmarkCount: (sess.bookmarks || []).length,
            edgeCount: edgeEvents.length,
            timeToFirstEdgeSec,
            interEdgeIntervalsSec,
            edgeRebuildOvershoots,
            preEdgeModes,
            preSummitModes,
            modeStats,
            impedanceWettingOhm: {
                earlyAvg: zEarly.map((v, i) => zEarlyN[i] > 0 ? Number((v / zEarlyN[i]).toFixed(1)) : 0),
                lateAvg: zLate.map((v, i) => zLateN[i] > 0 ? Number((v / zLateN[i]).toFixed(1)) : 0)
            },
            headroom: {
                maxVoltUtil: Number(maxVoltUtil.toFixed(2)),
                maxXfmrUtil: Number(maxXfmrUtil.toFixed(2)),
                minPlanScale: Number(minPlanScale.toFixed(3)),
                minRmsScale: Number(minRmsScale.toFixed(3)),
                chargeLimitDelta,
                carrierAdaptDelta,
                rmsLimitDelta,
                peelWarnSamples,
                maxRxGapMs,
                maxTickDtMs,
                rendererStallCount,
                wdTripSamples,
                wdLatchSamples
            }
        };
    }

    // ==================== PERSISTENCE (ELECTRON IPC + LOCALSTORAGE FALLBACK) ====================

    _getElectronAPI() {
        if (this._electronAPI) return this._electronAPI;
        if (typeof window !== 'undefined' && window.electronAPI) {
            this._electronAPI = window.electronAPI;
            return this._electronAPI;
        }
        return null;
    }

    persistSession(session) {
        if (!session || !session.id) return Promise.resolve({ ok: false, error: 'Missing session id' });

        const runSave = async () => {
            let jsonText = '';
            try {
                // Single-pass compact JSON stringification avoids JSON.parse() + Electron StructuredClone of 12k+ objects
                // that previously caused 150–197 ms USB rxGap stalls during long sessions.
                jsonText = JSON.stringify(session);
            } catch (err) {
                this.lastPersistError = `Serialization failed: ${err?.message || String(err)}`;
                console.warn('[FOC-Stim Telemetry]', this.lastPersistError);
                return { ok: false, error: this.lastPersistError };
            }
            const api = this._getElectronAPI();
            let ipcErr = '';
            if (api && typeof api.focstimSaveTelemetrySession === 'function') {
                try {
                    const res = await api.focstimSaveTelemetrySession({ id: session.id, jsonText });
                    if (res && res.ok) {
                        this.lastPersistError = '';
                        this.lastSavedPath = res.filePath || '';
                        this.lastSaveAtMs = Date.now();
                        return res;
                    }
                    ipcErr = (res && res.error) ? String(res.error) : 'IPC save returned ok=false';
                } catch (err) {
                    ipcErr = err?.message || String(err);
                }
                console.warn('[FOC-Stim Telemetry] Disk IPC save failed, falling back to localStorage:', ipcErr);
            }
            if (this._storage) {
                try {
                    const plain = JSON.parse(jsonText);
                    const list = this._readLocalSessions();
                    const idx = list.findIndex(s => s && s.id === plain.id);
                    if (idx >= 0) list[idx] = plain;
                    else list.unshift(plain);
                    while (list.length > MAX_LOCAL_SESSIONS) list.pop();
                    // If localStorage quota is tight, prune oldest fallback entries before giving up
                    let saved = false;
                    while (!saved && list.length > 0) {
                        try {
                            this._storage.setItem(STORAGE_SESSIONS_KEY, JSON.stringify(list));
                            saved = true;
                        } catch (quotaErr) {
                            if (list.length > 1) {
                                list.pop();
                            } else {
                                // Last resort for localStorage-only fallback: keep summary/events/bookmarks/recoils + downsampled samples
                                const slim = { ...plain, samples: (plain.samples || []).filter((_, i) => i % 4 === 0) };
                                this._storage.setItem(STORAGE_SESSIONS_KEY, JSON.stringify([slim]));
                                saved = true;
                            }
                        }
                    }
                    this.lastPersistError = ipcErr ? `Disk save unavailable (${ipcErr}); saved to browser storage` : '';
                    this.lastSaveAtMs = Date.now();
                    return { ok: true, storage: 'localStorage', id: plain.id, warning: this.lastPersistError || undefined };
                } catch (err) {
                    const msg = err?.message || String(err);
                    this.lastPersistError = ipcErr ? `Disk: ${ipcErr} | Storage: ${msg}` : msg;
                    console.warn('[FOC-Stim Telemetry] Failed to persist session:', this.lastPersistError);
                    return { ok: false, error: this.lastPersistError };
                }
            }
            this.lastPersistError = ipcErr || 'No persistence backend available';
            return { ok: false, error: this.lastPersistError };
        };

        this._persistChain = this._persistChain.then(runSave, runSave);
        return this._persistChain;
    }

    _readLocalSessions() {
        if (!this._storage) return [];
        try {
            const parsed = JSON.parse(this._storage.getItem(STORAGE_SESSIONS_KEY) || '[]');
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }

    async listSessions() {
        const byId = new Map();
        const api = this._getElectronAPI();
        if (api && typeof api.focstimListTelemetrySessions === 'function') {
            try {
                const res = await api.focstimListTelemetrySessions();
                if (Array.isArray(res)) {
                    for (const item of res) {
                        if (item && item.id) byId.set(item.id, item);
                    }
                }
            } catch (err) {
                console.warn('[FOC-Stim Telemetry] Disk list failed:', err?.message || err);
            }
        }
        // Merge any localStorage fallback sessions so fallback saves are never hidden behind an empty disk list
        for (const s of this._readLocalSessions()) {
            if (!s || !s.id || byId.has(s.id)) continue;
            byId.set(s.id, {
                id: s.id,
                groupId: s.groupId || s.id,
                partIndex: Number(s.partIndex) || 1,
                endReason: s.endReason || (s.inProgress ? 'in_progress' : 'disarm'),
                startedAtIso: s.startedAtIso,
                durationSec: s.durationSec,
                meta: s.meta,
                summary: s.summary,
                rating: s.rating,
                bookmarkCount: (s.bookmarks || []).length,
                recoilCount: (s.recoils || []).length,
                storage: 'localStorage'
            });
        }
        return Array.from(byId.values()).sort((a, b) =>
            String(b.startedAtIso || '').localeCompare(String(a.startedAtIso || ''))
        );
    }

    async loadSession(id) {
        if (!id) return null;
        const api = this._getElectronAPI();
        if (api && typeof api.focstimLoadTelemetrySession === 'function') {
            try {
                const res = await api.focstimLoadTelemetrySession(id);
                if (res) return res;
            } catch (_) {}
        }
        return this._readLocalSessions().find(s => s && s.id === id) || null;
    }

    async deleteSession(id) {
        if (!id) return { ok: false };
        let ok = false;
        const api = this._getElectronAPI();
        if (api && typeof api.focstimDeleteTelemetrySession === 'function') {
            try {
                const res = await api.focstimDeleteTelemetrySession(id);
                if (res && res.ok) ok = true;
            } catch (_) {}
        }
        if (this._storage) {
            const before = this._readLocalSessions();
            const after = before.filter(s => s && s.id !== id);
            if (after.length !== before.length) {
                try {
                    this._storage.setItem(STORAGE_SESSIONS_KEY, JSON.stringify(after));
                    ok = true;
                } catch (_) {}
            }
        }
        return { ok, id };
    }

    // ==================== SECTION 8.1 LAB RESULTS STORE ====================

    loadLabResults() {
        const def = {
            bodyCurve: {
                tauByPad: { A: null, B: null, C: null },
                stingFloorHzByPad: { A: null, B: null, C: null },
                midpointExponentB: null,
                centerBalance: null,
                adaptationRuns: [] // { ts, label, durationSec, knobSlopePctPerMin, startKnobPct, endKnobPct }
            },
            feelLabRounds: [], // { ts, pairId, candidateA, candidateB, winner ('A'|'B'|'tie'), tags: [] }
            syncAudit: {
                lastTrimMs: null,
                lastHeadroomAtIso: null
            }
        };
        if (!this._storage) return def;
        try {
            const parsed = JSON.parse(this._storage.getItem(STORAGE_LAB_RESULTS_KEY) || 'null');
            if (!parsed || typeof parsed !== 'object') return def;
            return {
                bodyCurve: { ...def.bodyCurve, ...(parsed.bodyCurve || {}) },
                feelLabRounds: Array.isArray(parsed.feelLabRounds) ? parsed.feelLabRounds : [],
                syncAudit: { ...def.syncAudit, ...(parsed.syncAudit || {}) }
            };
        } catch (_) {
            return def;
        }
    }

    saveLabResults(results) {
        if (!this._storage || !results) return false;
        try {
            this._storage.setItem(STORAGE_LAB_RESULTS_KEY, JSON.stringify(results));
            return true;
        } catch (_) {
            return false;
        }
    }
}

let _sharedTelemetryRecorder = null;
let _sharedUnloadHooked = false;
export function getSharedFocStimTelemetryRecorder() {
    if (!_sharedTelemetryRecorder) {
        _sharedTelemetryRecorder = new FocStimSessionTelemetryRecorder();
    }
    if (!_sharedUnloadHooked && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        _sharedUnloadHooked = true;
        const onUnload = () => {
            if (_sharedTelemetryRecorder && _sharedTelemetryRecorder.isRecording()) {
                _sharedTelemetryRecorder.flushBeforeUnload('window_unload');
            }
        };
        window.addEventListener('beforeunload', onUnload);
        window.addEventListener('pagehide', onUnload);
        window.addEventListener('storage', (ev) => {
            if (ev && ev.key === STORAGE_OPT_IN_KEY && _sharedTelemetryRecorder) {
                _sharedTelemetryRecorder._loadOptInPref();
            }
        });
    }
    return _sharedTelemetryRecorder;
}
