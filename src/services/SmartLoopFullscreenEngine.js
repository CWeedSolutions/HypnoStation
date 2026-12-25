/**
 * SmartLoopFullscreenEngine.js
 * Zero-dependency hierarchical empirical-Bayes contextual learner and decision engine
 * for Smart Loop & Fullscreen.
 *
 * Learns:
 *  - WHERE: cell slot (layoutId::cellIndex) and normalized cell geometry (zone_size)
 *  - WHEN: session elapsed phase, clip duration bucket, time-of-day, stim band, climax/orchestrator stage
 *  - WHICH: exact video path and attached tags, ranked relative to the layout's active video subset
 *  - HOW LONG: learned manual fullscreen dwell duration (log-normal geometric mean / median) & loop counts
 */

export const DEFAULT_SMART_DIRECTOR_CONFIG = Object.freeze({
    mode: 'observe',              // 'observe' | 'active'
    smartLoopEnabled: true,
    smartFullscreenEnabled: true,
    sensitivity: 0.55,            // 0.20 (conservative) .. 0.85 (eager)
    maxSmartLoops: 4,             // 1..10
    fsCooldownSec: 45,            // 15..300
    fsMinDwellSec: 10,            // 5..60
    fsMaxDwellSec: 120,           // 20..300
    loopCooldownSec: 20           // per-cell cooldown after smart loop completes
});

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function clamp01(v) {
    return clamp(v, 0, 1);
}

function sigmoid(z) {
    if (z >= 0) return 1 / (1 + Math.exp(-z));
    const ez = Math.exp(z);
    return ez / (1 + ez);
}

function logit(p) {
    const c = clamp(p, 0.02, 0.98);
    return Math.log(c / (1 - c));
}

function normalizePath(p) {
    return String(p || '').replace(/[\\/]+/g, '/').replace(/^\/+/, '');
}

function getBaseName(p) {
    const norm = normalizePath(p);
    return norm.split('/').pop() || norm;
}

export function computeCellRegion(cell = null, cellIndex = 0, totalCells = 1) {
    const w = cell && Number.isFinite(Number(cell.w)) ? clamp(Number(cell.w), 1, 100) : (totalCells > 1 ? 50 : 100);
    const h = cell && Number.isFinite(Number(cell.h)) ? clamp(Number(cell.h), 1, 100) : (totalCells > 1 ? 50 : 100);
    const x = cell && Number.isFinite(Number(cell.x)) ? clamp(Number(cell.x), 0, 100) : ((cellIndex % 2) * 50);
    const y = cell && Number.isFinite(Number(cell.y)) ? clamp(Number(cell.y), 0, 100) : (Math.floor(cellIndex / 2) * 50);

    const areaFrac = clamp((w * h) / 10000, 0, 1);
    const cx = x + w / 2;
    const cy = y + h / 2;
    const centerDist = Math.hypot(cx - 50, cy - 50) / 70.710678;

    let size = 'small';
    if (areaFrac >= 0.45) size = 'hero';
    else if (areaFrac >= 0.22) size = 'large';
    else if (areaFrac >= 0.10) size = 'medium';

    let zone = 'edge';
    if (centerDist <= 0.28) zone = 'center';
    else if (centerDist <= 0.55) zone = 'mid';

    return {
        regionKey: `${zone}_${size}`,
        zone,
        size,
        areaFrac: Number(areaFrac.toFixed(3)),
        centerDist: Number(centerDist.toFixed(3))
    };
}

export function getSessionPhase(elapsedSec = 0) {
    const s = Math.max(0, Number(elapsedSec) || 0);
    if (s < 300) return 'early';
    if (s < 900) return 'mid';
    if (s < 1800) return 'deep';
    return 'late';
}

export function getDurationBucket(durationSec = 0) {
    const d = Number(durationSec) || 0;
    if (d <= 0) return 'unknown';
    if (d <= 15) return 'short';
    if (d <= 60) return 'medium';
    if (d <= 300) return 'long';
    return 'extended';
}

export function getTimeOfDayBucket(tsMs = Date.now()) {
    const hr = new Date(Number(tsMs) || Date.now()).getHours();
    if (hr >= 5 && hr <= 11) return 'morning';
    if (hr >= 12 && hr <= 16) return 'afternoon';
    if (hr >= 17 && hr <= 21) return 'evening';
    return 'night';
}

export function getStimBand(stimIntensity = -1) {
    const v = Number(stimIntensity);
    if (!Number.isFinite(v) || v < 0) return 'off';
    if (v < 0.35) return 'low';
    if (v < 0.70) return 'mid';
    return 'high';
}

function createHeadStats() {
    return {
        byVideo: new Map(),   // videoPath -> { pos, neg }
        byTag: new Map(),     // tagLower -> { pos, neg }
        bySlot: new Map(),    // `${layoutId}::${cellIndex}` -> { pos, neg }
        byRegion: new Map(),  // regionKey -> { pos, neg }
        byContext: new Map(), // ctxKey -> { pos, neg }
        pos: 0,
        neg: 0,
        manualCount: 0,
        smartKept: 0,
        smartCancelled: 0
    };
}

function addCounter(map, key, dPos, dNeg) {
    if (!key) return;
    let entry = map.get(key);
    if (!entry) {
        entry = { pos: 0, neg: 0 };
        map.set(key, entry);
    }
    entry.pos += dPos;
    entry.neg += dNeg;
}

function addDwellStat(map, key, logVal, weight = 1) {
    if (!key || !Number.isFinite(logVal)) return;
    let entry = map.get(key);
    if (!entry) {
        entry = { sum: 0, weight: 0 };
        map.set(key, entry);
    }
    entry.sum += logVal * weight;
    entry.weight += weight;
}

function addLoopCountStat(map, key, countVal, weight = 1) {
    if (!key || !Number.isFinite(countVal) || countVal < 1) return;
    let entry = map.get(key);
    if (!entry) {
        entry = { sum: 0, weight: 0 };
        map.set(key, entry);
    }
    entry.sum += countVal * weight;
    entry.weight += weight;
}

function formatRegionLabel(regionKey) {
    if (!regionKey) return 'Unknown';
    return String(regionKey)
        .split('_')
        .map(w => w ? w[0].toUpperCase() + w.slice(1) : '')
        .join(' ');
}

function computeSubsetViewPercentile(videoPath, viewCount, subsetStats) {
    if (!subsetStats || !Array.isArray(subsetStats.sortedViews) || subsetStats.sortedViews.length === 0) {
        return viewCount > 0 ? Math.min(1, Math.log1p(viewCount) / Math.log1p(10)) : 0;
    }
    const v = Number(viewCount) || 0;
    if (v <= 0) return 0;
    const arr = subsetStats.sortedViews;
    let belowOrEqual = 0;
    for (let i = 0; i < arr.length; i++) {
        if (arr[i] <= v) belowOrEqual++;
        else break;
    }
    return clamp01(belowOrEqual / arr.length);
}

export function buildSubsetStats(videoPaths = [], viewCountsMap = {}) {
    const unique = Array.from(new Set((Array.isArray(videoPaths) ? videoPaths : []).map(normalizePath).filter(Boolean)));
    const views = unique.map(p => {
        const base = getBaseName(p);
        return Math.max(0, Number(viewCountsMap[p] ?? viewCountsMap[base] ?? 0) || 0);
    });
    const sortedViews = [...views].sort((a, b) => a - b);
    const meanViews = views.length > 0 ? views.reduce((a, b) => a + b, 0) / views.length : 0;
    return {
        poolSize: unique.length,
        sortedViews,
        meanViews,
        baselineMean: 0.42
    };
}

export class SmartLoopFullscreenEngine {
    constructor(config = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.config = { ...DEFAULT_SMART_DIRECTOR_CONFIG, ...(config || {}) };
        this.resetModel();
    }

    configure(patch = {}) {
        if (!patch || typeof patch !== 'object') return this.config;
        const next = { ...this.config };
        if (patch.mode === 'active' || patch.mode === 'observe') next.mode = patch.mode;
        if (patch.smartLoopEnabled !== undefined) next.smartLoopEnabled = Boolean(patch.smartLoopEnabled);
        if (patch.smartFullscreenEnabled !== undefined) next.smartFullscreenEnabled = Boolean(patch.smartFullscreenEnabled);
        if (patch.sensitivity !== undefined && Number.isFinite(Number(patch.sensitivity))) {
            next.sensitivity = clamp(Number(patch.sensitivity), 0.20, 0.85);
        }
        if (patch.maxSmartLoops !== undefined && Number.isFinite(Number(patch.maxSmartLoops))) {
            next.maxSmartLoops = Math.round(clamp(Number(patch.maxSmartLoops), 1, 10));
        }
        if (patch.fsCooldownSec !== undefined && Number.isFinite(Number(patch.fsCooldownSec))) {
            next.fsCooldownSec = Math.round(clamp(Number(patch.fsCooldownSec), 15, 300));
        }
        if (patch.fsMinDwellSec !== undefined && Number.isFinite(Number(patch.fsMinDwellSec))) {
            next.fsMinDwellSec = Math.round(clamp(Number(patch.fsMinDwellSec), 5, 60));
        }
        if (patch.fsMaxDwellSec !== undefined && Number.isFinite(Number(patch.fsMaxDwellSec))) {
            next.fsMaxDwellSec = Math.round(clamp(Number(patch.fsMaxDwellSec), 20, 300));
        }
        if (next.fsMaxDwellSec < next.fsMinDwellSec + 5) {
            next.fsMaxDwellSec = Math.min(300, next.fsMinDwellSec + 5);
        }
        if (patch.loopCooldownSec !== undefined && Number.isFinite(Number(patch.loopCooldownSec))) {
            next.loopCooldownSec = Math.round(clamp(Number(patch.loopCooldownSec), 5, 180));
        }
        this.config = next;
        return this.config;
    }

    resetModel() {
        this.loop = createHeadStats();
        this.fullscreen = createHeadStats();
        this.totalEvents = 0;

        // Learned fullscreen dwell duration estimators (log-seconds)
        this.dwellSamples = [];           // recent manual dwell seconds (bounded 200)
        this.globalDwellLog = { sum: 0, weight: 0 };
        this.dwellByVideo = new Map();
        this.dwellByTag = new Map();
        this.dwellByPhase = new Map();

        // Learned manual loop count estimators
        this.globalLoopCount = { sum: 0, weight: 0 };
        this.loopCountByVideo = new Map();
        this.loopCountByDuration = new Map();

        // Cooldowns
        this.lastAutoFsMs = 0;
        this.lastAutoLoopByCell = new Map();
    }

    hydrateFromEvents(events = []) {
        this.resetModel();
        if (!Array.isArray(events)) return;
        for (const ev of events) {
            this.ingestEvent(ev, { skipCooldown: true });
        }
    }

    _extractContextKeys(ev = {}) {
        const phase = getSessionPhase(ev.sessionElapsedSec);
        const durBucket = getDurationBucket(ev.durationSec);
        const tod = ev.timeBucket || getTimeOfDayBucket(ev.tsMs);
        const stimBand = getStimBand(ev.stimIntensity);
        const climax = String(ev.climaxStage || 'off').trim().toLowerCase() || 'off';
        const orch = String(ev.orchestratorStage || '').trim().toLowerCase();

        const keys = [
            `phase:${phase}`,
            `dur:${durBucket}`,
            `tod:${tod}`,
            `stim:${stimBand}`,
            `climax:${climax}`
        ];
        if (orch) keys.push(`orch:${orch}`);
        return { phase, durBucket, tod, stimBand, climax, orch, keys };
    }

    _updateHead(head, ev, dPos, dNeg) {
        const videoPath = normalizePath(ev.videoPath || '');
        const tags = Array.isArray(ev.tags)
            ? ev.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const layoutId = String(ev.layoutId || 'default');
        const cellIndex = Math.max(0, Math.round(Number(ev.cellIndex) || 0));
        const slotKey = `${layoutId}::${cellIndex}`;
        const regionKey = String(ev.cellRegion || '').trim();
        const { keys: ctxKeys } = this._extractContextKeys(ev);

        head.pos += dPos;
        head.neg += dNeg;
        if (videoPath) addCounter(head.byVideo, videoPath, dPos, dNeg);
        for (const tag of tags) addCounter(head.byTag, tag, dPos, dNeg);
        addCounter(head.bySlot, slotKey, dPos, dNeg);
        if (regionKey) addCounter(head.byRegion, regionKey, dPos, dNeg);
        for (const ck of ctxKeys) addCounter(head.byContext, ck, dPos, dNeg);
    }

    ingestEvent(ev = {}, options = {}) {
        if (!ev || typeof ev !== 'object') return;
        const type = String(ev.eventType || ev.event_type || '').trim();
        if (!type) return;
        this.totalEvents++;

        const videoPath = normalizePath(ev.videoPath || '');
        const tags = Array.isArray(ev.tags)
            ? ev.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const { phase, durBucket } = this._extractContextKeys(ev);
        const dwellSec = Number(ev.dwellSec) || 0;
        const durSec = Number(ev.durationSec) || 0;
        const loopCount = Number(ev.loopCount) || 0;
        const tsMs = Number(ev.tsMs) || Date.now();

        switch (type) {
            case 'video_play':
            case 'video_complete':
                this._updateHead(this.loop, ev, 0, 0.12);
                this._updateHead(this.fullscreen, ev, 0, 0.12);
                break;

            case 'manual_loop_on':
                this.loop.manualCount++;
                this._updateHead(this.loop, ev, 1.0, 0);
                break;

            case 'manual_loop_off': {
                let effectiveLoops = loopCount;
                if (effectiveLoops < 1 && dwellSec > 0 && durSec > 0) {
                    effectiveLoops = Math.max(1, Math.round(dwellSec / durSec));
                }
                if (effectiveLoops >= 1 && effectiveLoops <= 20) {
                    this.globalLoopCount.sum += effectiveLoops;
                    this.globalLoopCount.weight += 1;
                    if (videoPath) addLoopCountStat(this.loopCountByVideo, videoPath, effectiveLoops, 1);
                    addLoopCountStat(this.loopCountByDuration, durBucket, effectiveLoops, 1);
                }
                break;
            }

            case 'manual_fs_enter':
                this.fullscreen.manualCount++;
                this._updateHead(this.fullscreen, ev, 1.0, 0);
                break;

            case 'manual_fs_exit':
                if (dwellSec >= 2 && dwellSec <= 1800) {
                    const logDwell = Math.log(dwellSec);
                    this.dwellSamples.push(dwellSec);
                    if (this.dwellSamples.length > 200) this.dwellSamples.shift();
                    this.globalDwellLog.sum += logDwell;
                    this.globalDwellLog.weight += 1;
                    if (videoPath) addDwellStat(this.dwellByVideo, videoPath, logDwell, 1);
                    for (const tag of tags) addDwellStat(this.dwellByTag, tag, logDwell, 1);
                    addDwellStat(this.dwellByPhase, phase, logDwell, 1);
                }
                break;

            case 'manual_skip':
                if (videoPath) {
                    addCounter(this.loop.byVideo, videoPath, 0, 0.7);
                    addCounter(this.fullscreen.byVideo, videoPath, 0, 0.7);
                }
                for (const tag of tags) {
                    addCounter(this.loop.byTag, tag, 0, 0.7);
                    addCounter(this.fullscreen.byTag, tag, 0, 0.7);
                }
                this.loop.neg += 0.35;
                this.fullscreen.neg += 0.35;
                break;

            case 'smart_loop_trigger':
                if (!options.skipCooldown) {
                    this.lastAutoLoopByCell.set(Number(ev.cellIndex) || 0, tsMs);
                }
                break;

            case 'smart_loop_kept':
                this.loop.smartKept++;
                this._updateHead(this.loop, ev, 0.45, 0);
                if (!options.skipCooldown) {
                    this.lastAutoLoopByCell.set(Number(ev.cellIndex) || 0, tsMs);
                }
                break;

            case 'smart_loop_cancel':
                this.loop.smartCancelled++;
                this._updateHead(this.loop, ev, 0, 1.6);
                if (!options.skipCooldown) {
                    this.lastAutoLoopByCell.set(Number(ev.cellIndex) || 0, tsMs);
                }
                break;

            case 'smart_fs_trigger':
                if (!options.skipCooldown) {
                    this.lastAutoFsMs = tsMs;
                }
                break;

            case 'smart_fs_kept':
                this.fullscreen.smartKept++;
                this._updateHead(this.fullscreen, ev, 0.45, 0);
                if (dwellSec >= 4 && dwellSec <= 1800) {
                    const logDwell = Math.log(dwellSec);
                    this.globalDwellLog.sum += logDwell * 0.25;
                    this.globalDwellLog.weight += 0.25;
                }
                if (!options.skipCooldown) {
                    this.lastAutoFsMs = tsMs;
                }
                break;

            case 'smart_fs_cancel':
                this.fullscreen.smartCancelled++;
                this._updateHead(this.fullscreen, ev, 0, 1.6);
                if (dwellSec >= 4 && dwellSec <= 1800) {
                    const logDwell = Math.log(dwellSec);
                    this.globalDwellLog.sum += logDwell * 0.35;
                    this.globalDwellLog.weight += 0.35;
                }
                if (!options.skipCooldown) {
                    this.lastAutoFsMs = tsMs;
                }
                break;

            case 'smart_fs_reenter': {
                this._updateHead(this.fullscreen, ev, 0.5, 0);
                const curBase = this.predictFullscreenDwellSec(ev).baseDwellSec;
                const nudged = clamp(curBase * 1.20, this.config.fsMinDwellSec, this.config.fsMaxDwellSec);
                const logNudge = Math.log(nudged);
                this.globalDwellLog.sum += logNudge * 0.5;
                this.globalDwellLog.weight += 0.5;
                if (videoPath) addDwellStat(this.dwellByVideo, videoPath, logNudge, 0.5);
                break;
            }

            default:
                break;
        }
    }

    computePriorScore(headName, candidate = {}, subsetStats = null) {
        const tags = Array.isArray(candidate.tags)
            ? candidate.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const isFav = tags.includes('favorited') || Boolean(candidate.isFavorited);
        const viewPct = computeSubsetViewPercentile(candidate.videoPath, candidate.viewCount || 0, subsetStats);
        const dur = Number(candidate.durationSec) || 0;
        const regionStr = String(candidate.cellRegion || '');
        const zone = candidate.zone || (regionStr.split('_')[0] || 'mid');
        const size = candidate.size || (regionStr.split('_')[1] || 'medium');

        const reasons = [];
        if (isFav) reasons.push('Favorite');
        if (viewPct >= 0.70) reasons.push('Top viewed in layout');

        if (headName === 'loop') {
            let s = 0.25;
            if (isFav) s += 0.24;
            s += 0.18 * viewPct;
            if (dur > 0 && dur <= 30) {
                s += 0.16;
                reasons.push('Short loop clip');
            } else if (dur > 180) {
                s -= 0.16;
            }
            return { score: clamp(s, 0.05, 0.85), reasons };
        }

        // fullscreen prior
        let s = 0.22;
        if (isFav) s += 0.24;
        s += 0.18 * viewPct;
        if (zone === 'center') {
            s += 0.10;
            reasons.push('Center cell');
        }
        if (size === 'hero' || size === 'large') {
            s += 0.08;
            reasons.push(`${size[0].toUpperCase() + size.slice(1)} cell`);
        }
        if (dur >= 15) s += 0.08;
        else if (dur > 0 && dur < 15) s -= 0.06;
        return { score: clamp(s, 0.05, 0.85), reasons };
    }

    _shrunkLogOddsOffset(entry, baseRate, k) {
        if (!entry) return 0;
        const total = entry.pos + entry.neg;
        if (total <= 0) return 0;
        const smoothRate = (entry.pos + k * baseRate) / (total + k);
        return logit(smoothRate) - logit(baseRate);
    }

    scoreCandidate(headName, candidate = {}, subsetStats = null) {
        const isLoop = headName === 'loop';
        const head = isLoop ? this.loop : this.fullscreen;
        const priorRes = this.computePriorScore(headName, candidate, subsetStats);
        const priorScore = priorRes.score;
        const reasons = [...priorRes.reasons];

        const baseRate = clamp((head.pos + 1.0) / (head.pos + head.neg + 4.0), 0.08, 0.72);
        const videoPath = normalizePath(candidate.videoPath || '');
        const tags = Array.isArray(candidate.tags)
            ? candidate.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const slotKey = `${String(candidate.layoutId || 'default')}::${Math.max(0, Math.round(Number(candidate.cellIndex) || 0))}`;
        const regionKey = String(candidate.cellRegion || '').trim();
        const { phase, keys: ctxKeys } = this._extractContextKeys(candidate);

        // Video offset (k = 3, weight = 0.42)
        const vEntry = videoPath ? head.byVideo.get(videoPath) : null;
        const vOff = this._shrunkLogOddsOffset(vEntry, baseRate, 3.0);
        if (vOff > 0.35) reasons.push(isLoop ? 'Frequently looped clip' : 'Frequently fullscreened clip');

        // Tag offset (mean across tags, k = 6, weight = 0.24)
        let tOff = 0;
        let bestTag = null;
        let bestTagOff = 0.25;
        if (tags.length > 0) {
            let sum = 0;
            for (const tag of tags) {
                const off = this._shrunkLogOddsOffset(head.byTag.get(tag), baseRate, 6.0);
                sum += off;
                if (off > bestTagOff) {
                    bestTagOff = off;
                    bestTag = tag;
                }
            }
            tOff = sum / tags.length;
        }
        if (bestTag) reasons.push(`#${bestTag}`);

        // Slot offset (k = 4, weight = 0.14)
        const sOff = this._shrunkLogOddsOffset(head.bySlot.get(slotKey), baseRate, 4.0);
        if (sOff > 0.30) reasons.push(`Preferred Cell #${(Number(candidate.cellIndex) || 0) + 1}`);

        // Region offset (k = 5, weight = 0.08)
        const rOff = this._shrunkLogOddsOffset(regionKey ? head.byRegion.get(regionKey) : null, baseRate, 5.0);
        if (rOff > 0.25 && regionKey) reasons.push(formatRegionLabel(regionKey));

        // Context offset (mean across phase/dur/tod/stim/climax/orch, k = 6, weight = 0.12)
        let cSum = 0;
        for (const ck of ctxKeys) {
            cSum += this._shrunkLogOddsOffset(head.byContext.get(ck), baseRate, 6.0);
        }
        const cOff = ctxKeys.length > 0 ? cSum / ctxKeys.length : 0;
        if (this._shrunkLogOddsOffset(head.byContext.get(`phase:${phase}`), baseRate, 6.0) > 0.25) {
            reasons.push(`${phase[0].toUpperCase() + phase.slice(1)} phase`);
        }

        const weightedDelta = 0.42 * vOff + 0.24 * tOff + 0.14 * sOff + 0.08 * rOff + 0.12 * cOff;
        // Scale delta so strong learned preferences cleanly move probability away from baseline
        const learnedProb = clamp01(sigmoid(logit(0.42) + weightedDelta * 2.2));

        const nEvidence = head.manualCount + head.smartCancelled + head.smartKept;
        const priorWeight = 1 / (1 + nEvidence / 10);
        const finalProb = clamp01(priorWeight * priorScore + (1 - priorWeight) * learnedProb);

        const subsetMean = (subsetStats && Number.isFinite(subsetStats.baselineMean)) ? subsetStats.baselineMean : 0.42;
        const adjustedScore = clamp01(0.70 * finalProb + 0.30 * sigmoid((finalProb - subsetMean) * 6));

        return {
            score: Number(adjustedScore.toFixed(4)),
            finalProb: Number(finalProb.toFixed(4)),
            priorScore: Number(priorScore.toFixed(4)),
            learnedProb: Number(learnedProb.toFixed(4)),
            priorWeight: Number(priorWeight.toFixed(3)),
            reasons: Array.from(new Set(reasons)).slice(0, 4)
        };
    }

    predictFullscreenDwellSec(candidate = {}) {
        const minD = Math.max(5, Number(this.config.fsMinDwellSec) || 10);
        const maxD = Math.max(minD + 5, Number(this.config.fsMaxDwellSec) || 120);
        const priorDwell = 25;
        const priorLog = Math.log(priorDwell);

        const n = this.dwellSamples.length;
        let globalLog = priorLog;
        if (this.globalDwellLog.weight > 0) {
            const geomMeanLog = this.globalDwellLog.sum / this.globalDwellLog.weight;
            // Blend geometric mean with median of recent samples for outlier robustness
            let robustLog = geomMeanLog;
            if (n >= 3) {
                const sorted = [...this.dwellSamples].sort((a, b) => a - b);
                const mid = Math.floor(sorted.length / 2);
                const median = (sorted.length % 2 === 0) ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
                robustLog = 0.55 * geomMeanLog + 0.45 * Math.log(Math.max(1, median));
            }
            const priorW = 1 / (1 + this.globalDwellLog.weight / 3);
            globalLog = priorW * priorLog + (1 - priorW) * robustLog;
        }

        const videoPath = normalizePath(candidate.videoPath || '');
        const tags = Array.isArray(candidate.tags)
            ? candidate.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean)
            : [];
        const phase = getSessionPhase(candidate.sessionElapsedSec);

        // Multiplicative log adjustments (shrunk toward 0)
        let adjLog = 0;
        const vEntry = videoPath ? this.dwellByVideo.get(videoPath) : null;
        if (vEntry && vEntry.weight > 0) {
            const vMean = vEntry.sum / vEntry.weight;
            const shrink = vEntry.weight / (vEntry.weight + 2.5);
            adjLog += 0.55 * shrink * (vMean - globalLog);
        }
        if (tags.length > 0) {
            let tSum = 0;
            let tCnt = 0;
            for (const tag of tags) {
                const tEntry = this.dwellByTag.get(tag);
                if (tEntry && tEntry.weight > 0) {
                    const shrink = tEntry.weight / (tEntry.weight + 4.0);
                    tSum += shrink * ((tEntry.sum / tEntry.weight) - globalLog);
                    tCnt++;
                }
            }
            if (tCnt > 0) adjLog += 0.30 * (tSum / tCnt);
        }
        const pEntry = this.dwellByPhase.get(phase);
        if (pEntry && pEntry.weight > 0) {
            const shrink = pEntry.weight / (pEntry.weight + 4.0);
            adjLog += 0.25 * shrink * ((pEntry.sum / pEntry.weight) - globalLog);
        }

        const clampedAdj = clamp(adjLog, Math.log(0.65), Math.log(1.60));
        const baseDwellSec = clamp(Math.exp(globalLog + clampedAdj), minD, maxD);
        const jitterFactor = 1 + ((Math.random() * 2 - 1) * 0.12);
        const jitteredDwellSec = clamp(baseDwellSec * jitterFactor, minD, maxD);

        return {
            baseDwellSec: Number(baseDwellSec.toFixed(1)),
            jitteredDwellSec: Number(jitteredDwellSec.toFixed(1)),
            sampleCount: n
        };
    }

    predictLoopCount(candidate = {}) {
        const maxLoops = Math.max(1, Math.round(Number(this.config.maxSmartLoops) || 4));
        const dur = Number(candidate.durationSec) || 0;
        const durBucket = getDurationBucket(dur);
        const priorLoops = (dur > 0 && dur <= 20) ? 2.0 : 1.0;

        let est = priorLoops;
        if (this.globalLoopCount.weight > 0) {
            const gMean = this.globalLoopCount.sum / this.globalLoopCount.weight;
            const priorW = 1 / (1 + this.globalLoopCount.weight / 3);
            est = priorW * priorLoops + (1 - priorW) * gMean;
        }

        const dEntry = this.loopCountByDuration.get(durBucket);
        if (dEntry && dEntry.weight > 0) {
            const w = dEntry.weight / (dEntry.weight + 3);
            est = (1 - 0.35 * w) * est + (0.35 * w) * (dEntry.sum / dEntry.weight);
        }

        const videoPath = normalizePath(candidate.videoPath || '');
        const vEntry = videoPath ? this.loopCountByVideo.get(videoPath) : null;
        if (vEntry && vEntry.weight > 0) {
            const w = vEntry.weight / (vEntry.weight + 2);
            est = (1 - 0.50 * w) * est + (0.50 * w) * (vEntry.sum / vEntry.weight);
        }

        return Math.round(clamp(est, 1, maxLoops));
    }

    decideSmartLoop(candidate = {}, subsetStats = null, nowMs = Date.now()) {
        if (this.config.mode !== 'active' || !this.config.smartLoopEnabled) {
            return { shouldLoop: false, loopCount: 0, score: 0, reasons: [] };
        }
        const cellIdx = Math.max(0, Math.round(Number(candidate.cellIndex) || 0));
        const lastAt = this.lastAutoLoopByCell.get(cellIdx) || 0;
        const cooldownMs = Math.max(5, Number(this.config.loopCooldownSec) || 20) * 1000;
        if (lastAt > 0 && (nowMs - lastAt) < cooldownMs) {
            return { shouldLoop: false, loopCount: 0, score: 0, reasons: ['Cooldown'] };
        }

        const scored = this.scoreCandidate('loop', candidate, subsetStats);
        const threshold = 0.78 - 0.38 * clamp(this.config.sensitivity, 0.20, 0.85);
        const shouldLoop = scored.score >= threshold;
        const loopCount = shouldLoop ? this.predictLoopCount(candidate) : 0;

        return {
            shouldLoop,
            loopCount,
            score: scored.score,
            reasons: scored.reasons,
            threshold: Number(threshold.toFixed(3))
        };
    }

    decideSmartFullscreen(candidates = [], subsetStats = null, nowMs = Date.now()) {
        if (this.config.mode !== 'active' || !this.config.smartFullscreenEnabled) {
            return { shouldFullscreen: false, cellIndex: null, score: 0, reasons: [] };
        }
        if (!Array.isArray(candidates) || candidates.length < 2) {
            return { shouldFullscreen: false, cellIndex: null, score: 0, reasons: [] };
        }
        const cooldownMs = Math.max(15, Number(this.config.fsCooldownSec) || 45) * 1000;
        if (this.lastAutoFsMs > 0 && (nowMs - this.lastAutoFsMs) < cooldownMs) {
            return { shouldFullscreen: false, cellIndex: null, score: 0, reasons: ['Cooldown'] };
        }

        const threshold = 0.82 - 0.36 * clamp(this.config.sensitivity, 0.20, 0.85);
        let best = null;
        for (const cand of candidates) {
            if (!cand || !cand.videoPath) continue;
            const scored = this.scoreCandidate('fullscreen', cand, subsetStats);
            if (!best || scored.score > best.score) {
                best = { ...scored, candidate: cand };
            }
        }
        if (!best || best.score < threshold) {
            return {
                shouldFullscreen: false,
                cellIndex: null,
                score: best ? best.score : 0,
                reasons: best ? best.reasons : [],
                threshold: Number(threshold.toFixed(3))
            };
        }

        const dwell = this.predictFullscreenDwellSec(best.candidate);
        return {
            shouldFullscreen: true,
            cellIndex: best.candidate.cellIndex,
            videoPath: best.candidate.videoPath,
            dwellSec: dwell.jitteredDwellSec,
            baseDwellSec: dwell.baseDwellSec,
            score: best.score,
            reasons: best.reasons,
            threshold: Number(threshold.toFixed(3))
        };
    }

    _topEntries(map, baseRate, k = 5.0, limit = 4, fmt = (x) => x) {
        const out = [];
        for (const [key, entry] of map.entries()) {
            if (entry.pos < 0.5) continue;
            const score = (entry.pos + k * baseRate) / (entry.pos + entry.neg + k);
            out.push({ key, label: fmt(key), pos: Number(entry.pos.toFixed(1)), neg: Number(entry.neg.toFixed(1)), score: Number(score.toFixed(2)) });
        }
        out.sort((a, b) => (b.score - a.score) || (b.pos - a.pos));
        return out.slice(0, limit);
    }

    getInsightsSummary() {
        const loopBase = clamp((this.loop.pos + 1) / (this.loop.pos + this.loop.neg + 4), 0.1, 0.7);
        const fsBase = clamp((this.fullscreen.pos + 1) / (this.fullscreen.pos + this.fullscreen.neg + 4), 0.1, 0.7);
        const dwellInfo = this.predictFullscreenDwellSec({});
        const totalManual = this.loop.manualCount + this.fullscreen.manualCount;
        const avgPriorWeight = 0.5 * ((1 / (1 + this.loop.manualCount / 10)) + (1 / (1 + this.fullscreen.manualCount / 10)));

        // Find peak phase across combined loop + fs
        let peakPhase = '';
        let peakPhaseScore = 0;
        for (const ph of ['early', 'mid', 'deep', 'late']) {
            const lE = this.loop.byContext.get(`phase:${ph}`) || { pos: 0, neg: 0 };
            const fE = this.fullscreen.byContext.get(`phase:${ph}`) || { pos: 0, neg: 0 };
            const pos = lE.pos + fE.pos;
            const neg = lE.neg + fE.neg;
            if (pos >= 1) {
                const sc = (pos + 2 * 0.25) / (pos + neg + 4);
                if (sc > peakPhaseScore) {
                    peakPhaseScore = sc;
                    peakPhase = ph[0].toUpperCase() + ph.slice(1);
                }
            }
        }

        return {
            totalEvents: this.totalEvents,
            manualLoopCount: this.loop.manualCount,
            manualFsCount: this.fullscreen.manualCount,
            totalManual,
            smartLoopKept: this.loop.smartKept,
            smartLoopCancelled: this.loop.smartCancelled,
            smartFsKept: this.fullscreen.smartKept,
            smartFsCancelled: this.fullscreen.smartCancelled,
            learnedFsDwellSec: dwellInfo.baseDwellSec,
            dwellSampleCount: dwellInfo.sampleCount,
            learnedLoopAvg: this.globalLoopCount.weight > 0 ? Number((this.globalLoopCount.sum / this.globalLoopCount.weight).toFixed(1)) : 1.0,
            priorBlendPct: Math.round(avgPriorWeight * 100),
            learnedBlendPct: Math.round((1 - avgPriorWeight) * 100),
            topLoopTags: this._topEntries(this.loop.byTag, loopBase, 5, 4, t => `#${t}`),
            topFsTags: this._topEntries(this.fullscreen.byTag, fsBase, 5, 4, t => `#${t}`),
            topLoopVideos: this._topEntries(this.loop.byVideo, loopBase, 3, 3, p => getBaseName(p)),
            topFsVideos: this._topEntries(this.fullscreen.byVideo, fsBase, 3, 3, p => getBaseName(p)),
            topRegions: this._topEntries(this.fullscreen.byRegion, fsBase, 4, 3, formatRegionLabel),
            peakPhase
        };
    }
}
