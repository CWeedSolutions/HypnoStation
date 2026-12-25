import { HYPNOSTATION_THEMES, applyThemePreference, loadThemePreference } from '../components/ThemeSettingsModal.js';

/**
 * usage_statistics.js
 * Comprehensive Usage Statistics & Telemetry Analytics Dashboard for HypnoStation.
 * Tracks 6 core metrics over time across Daily, Weekly, and Monthly granularities:
 *   1. Views / Listens over time (Videos, Images, Audio)
 *   2. Time spent playing layouts over time (Layout Player & Layout Editor)
 *   3. Time spent with a given effect active in the layout player (16 Global & Per-Cell Effects)
 *   4. File count per media type over time (Cumulative library inventory snapshots)
 *   5. Downloads over time (Video & Audio downloads)
 *   6. Clips, Images, or Soundbites extracted over time
 *
 * Features trend-coded interactive SVG graphs (top half) and context-aware
 * lifetime/average/breakdown statistic summaries (bottom half).
 */

export const EFFECT_CATALOG = [
    { key: 'harmonic', label: 'Harmonic Grid Sync', tier: 'Global Engine', description: 'Master 0.1 Hz respiratory phase clock & velocity wave' },
    { key: 'vignette', label: 'Breathing Vignette', tier: 'Global Engine', description: 'Peripheral radial darkening synchronized to respiration' },
    { key: 'spotlight', label: 'Foveal Focus / Spotlight', tier: 'Global Engine', description: 'Selective focal cell clarity with peripheral blur & audio ducking' },
    { key: 'isochronic', label: 'Isochronic / Binaural Pulse', tier: 'Global Engine', description: 'Synthesized cortical entrainment tones & noise beds' },
    { key: 'fractionation', label: 'Fractionation Engine', tier: 'Global Engine', description: 'Timed sensory blackout drops with slow-motion re-entry' },
    { key: 'progressive', label: 'Progressive Entrainment Ramp', tier: 'Global Engine', description: 'Long-horizon cosine descent curve across entrainment axes' },
    { key: 'bilateral', label: 'Bilateral Ocular Pacer', tier: 'Global Engine', description: 'Horizontal / Figure-8 ocular pursuit orb with stereo panning' },
    { key: 'chromatic', label: 'Chromatic Color Pulse', tier: 'Global Engine', description: 'Respiratory warm/cool hue and saturation modulation' },
    { key: 'subliminal', label: 'Subliminal Flash Layer', tier: 'Global Engine', description: 'Peri-threshold mantra and image pool flashes' },
    { key: 'orchestrator', label: 'Stage Arc Orchestrator', tier: 'Global Engine', description: 'Multi-stage preset playlist sequencer & conflict guardrails' },
    { key: 'coyote', label: 'Coyote 3.0 Neuro-Pulse', tier: 'Global Engine', description: 'Krause-corpuscle & mechanoreceptor tactile pulse entrainment' },
    { key: 'speed', label: 'Speed Shift Effect', tier: 'Per-Cell Effect', description: 'Periodic randomized playback velocity stepping per cell' },
    { key: 'stutter', label: 'Stutter Micro-Rewind', tier: 'Per-Cell Effect', description: 'Rhythmic playhead micro-rewind bursts' },
    { key: 'zoom', label: 'Slow Creep Zoom', tier: 'Per-Cell Effect', description: 'Continuous incremental inward scale looming' },
    { key: 'interruption', label: 'Photo Interruption', tier: 'Per-Cell Effect', description: 'Periodic static image flash interruptions inside video cells' },
    { key: 'pendulum', label: 'Heartbeat / Pendulum Loop', tier: 'Per-Cell Effect', description: 'Locked cardiac double-pulse or metronomic micro-loops' },
    { key: 'auto_loop', label: 'Auto-Loop Segment', tier: 'Per-Cell Effect', description: 'Automated clip repeat cycles before advancing' }
];

export const METRIC_DEFINITIONS = [
    {
        id: 'views',
        label: 'Views & Listens',
        shortLabel: 'Views / Listens',
        subtitle: 'Media consumption across Videos, Images, and Audio tracks over time',
        unit: 'count',
        aggregation: 'sum',
        icon: 'eye',
        defaultSubKey: 'all',
        subFilters: [
            { key: 'all', label: 'All Media' },
            { key: 'clip', label: 'Videos (Clips)' },
            { key: 'picture', label: 'Images (Pictures)' },
            { key: 'soundbite', label: 'Audio (Soundbites)' }
        ]
    },
    {
        id: 'layout_time',
        label: 'Layout Play Time',
        shortLabel: 'Layout Time',
        subtitle: 'Total active duration spent in the Layout Player and Custom Cell Shuffler',
        unit: 'duration',
        aggregation: 'sum',
        icon: 'clock',
        defaultSubKey: 'total',
        subFilters: [
            { key: 'total', label: 'All Layout Sessions' },
            { key: 'layout_player', label: 'Layout Player Mode' },
            { key: 'layout_editor', label: 'Layout Editor / Shuffler' }
        ]
    },
    {
        id: 'effect_time',
        label: 'Active Effects Time',
        shortLabel: 'Effects Time',
        subtitle: 'Cumulative time spent with each Global Immersion Engine or Per-Cell Effect active',
        unit: 'duration',
        aggregation: 'sum',
        icon: 'sparkles',
        defaultSubKey: 'all',
        subFilters: [
            { key: 'all', label: 'All Effects Combined' },
            ...EFFECT_CATALOG.map(fx => ({ key: fx.key, label: fx.label, tier: fx.tier }))
        ]
    },
    {
        id: 'file_count',
        label: 'File Count by Type',
        shortLabel: 'File Count',
        subtitle: 'Cumulative media library size tracked across Videos, Images, and Audio files',
        unit: 'count',
        aggregation: 'snapshot',
        icon: 'folder',
        defaultSubKey: 'all',
        subFilters: [
            { key: 'all', label: 'Total Library Files' },
            { key: 'clip', label: 'Videos (Clips)' },
            { key: 'picture', label: 'Images (Pictures)' },
            { key: 'soundbite', label: 'Audio (Soundbites)' }
        ]
    },
    {
        id: 'downloads',
        label: 'Downloads Over Time',
        shortLabel: 'Downloads',
        subtitle: 'Videos and Audio tracks downloaded into your library via yt-dlp & ffmpeg',
        unit: 'count',
        aggregation: 'sum',
        icon: 'download',
        defaultSubKey: 'all',
        subFilters: [
            { key: 'all', label: 'All Downloads' },
            { key: 'clip', label: 'Video Downloads' },
            { key: 'soundbite', label: 'Audio Downloads' }
        ]
    },
    {
        id: 'extractions',
        label: 'Extracted Media',
        shortLabel: 'Extractions',
        subtitle: 'Video clips cut/combined, frame images captured, and soundbites extracted',
        unit: 'count',
        aggregation: 'sum',
        icon: 'scissors',
        defaultSubKey: 'all',
        subFilters: [
            { key: 'all', label: 'All Extractions' },
            { key: 'clip', label: 'Video Clips Cut' },
            { key: 'picture', label: 'Images Captured' },
            { key: 'soundbite', label: 'Soundbites Extracted' }
        ]
    }
];

export const usage_statistics = {
    name: 'usage_statistics',
    emits: ['go-home', 'go-images', 'go-audio', 'go-shuffle', 'go-downloader', 'open-video', 'go-coyote'],
    data() {
        return {
            metrics: METRIC_DEFINITIONS,
            effectCatalog: EFFECT_CATALOG,
            selectedMetricId: 'views',
            selectedSubKey: 'all',
            granularity: 'daily', // 'daily' | 'weekly' | 'monthly'
            chartType: 'area',    // 'area' | 'bar'
            isLoading: false,
            lastUpdatedAt: '',
            dailyRows: [],
            lifetimeViewsByType: [],
            topViewedItems: [],
            hoveredBucketIndex: null,
            pinnedBucketIndex: null,
            showSettingsModal: false,
            currentTheme: (typeof localStorage !== 'undefined' && localStorage.getItem('app_theme')) || 'hypnostation',
            themes: HYPNOSTATION_THEMES,
            isWindowMaximized: false,
            _windowStateListener: null,
            _statsUpdatedListener: null,
            _mediaUpdatedListener: null
        };
    },
    computed: {
        activeMetric() {
            return this.metrics.find(m => m.id === this.selectedMetricId) || this.metrics[0];
        },
        activeSubFilterLabel() {
            const m = this.activeMetric;
            const found = (m.subFilters || []).find(sf => sf.key === this.selectedSubKey);
            return found ? found.label : 'All';
        },
        granularityLabel() {
            if (this.granularity === 'weekly') return 'Weekly';
            if (this.granularity === 'monthly') return 'Monthly';
            return 'Daily';
        },
        granularityPeriodNoun() {
            if (this.granularity === 'weekly') return 'Week';
            if (this.granularity === 'monthly') return 'Month';
            return 'Day';
        },
        /**
         * Builds the ordered time-series buckets for the active metric, sub-filter, and granularity.
         */
        timeSeriesBuckets() {
            const metric = this.activeMetric;
            const subKey = this.selectedSubKey;
            const gran = this.granularity;
            const now = new Date();

            // Build lookup of daily values for the selected metric & subKey
            const dailyMap = new Map();
            const rowsForCategory = (this.dailyRows || []).filter(r => r && r.category === metric.id);

            if (metric.id === 'file_count') {
                // For file_count snapshots, construct a date-sorted carry-forward series per media type
                const typesToSum = subKey === 'all' ? ['clip', 'picture', 'soundbite'] : [subKey];
                const byDateAndType = new Map();
                for (const r of rowsForCategory) {
                    if (!r.stat_date) continue;
                    if (!byDateAndType.has(r.stat_date)) {
                        byDateAndType.set(r.stat_date, {});
                    }
                    byDateAndType.get(r.stat_date)[r.sub_key] = Number(r.value) || 0;
                }

                // Determine earliest date (at least 365 days back so monthly/weekly buckets have full history)
                const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 365);
                const latestKnown = { clip: 0, picture: 0, soundbite: 0 };
                for (let d = new Date(startDay); d <= now; d.setDate(d.getDate() + 1)) {
                    const dStr = this.formatDateKey(d);
                    const dayEntry = byDateAndType.get(dStr);
                    if (dayEntry) {
                        for (const t of ['clip', 'picture', 'soundbite']) {
                            if (dayEntry[t] !== undefined) {
                                latestKnown[t] = dayEntry[t];
                            }
                        }
                    }
                    let dayTotal = 0;
                    for (const t of typesToSum) {
                        dayTotal += Number(latestKnown[t]) || 0;
                    }
                    dailyMap.set(dStr, dayTotal);
                }
            } else {
                for (const r of rowsForCategory) {
                    if (!r.stat_date) continue;
                    const matchesSub = (
                        (metric.id === 'layout_time' && subKey === 'total' && r.sub_key === 'total') ||
                        (metric.id !== 'layout_time' && subKey === 'all' && r.sub_key !== 'total') ||
                        (r.sub_key === subKey)
                    );
                    if (matchesSub) {
                        const prev = dailyMap.get(r.stat_date) || 0;
                        dailyMap.set(r.stat_date, prev + (Number(r.value) || 0));
                    }
                }
            }

            const isSnapshot = metric.aggregation === 'snapshot';
            const buckets = [];

            if (gran === 'daily') {
                const numDays = 14;
                for (let i = numDays - 1; i >= 0; i--) {
                    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
                    const key = this.formatDateKey(d);
                    const val = Number(dailyMap.get(key) || 0);
                    const shortLabel = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                    const fullLabel = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
                    buckets.push({
                        key,
                        shortLabel,
                        fullLabel,
                        value: Number(val.toFixed(2))
                    });
                }
            } else if (gran === 'weekly') {
                const numWeeks = 12;
                // Align to Monday of current week
                const dayOfWeek = now.getDay();
                const diffToMonday = (dayOfWeek === 0 ? -6 : 1 - dayOfWeek);
                const currentMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMonday);

                for (let w = numWeeks - 1; w >= 0; w--) {
                    const weekStart = new Date(currentMonday.getFullYear(), currentMonday.getMonth(), currentMonday.getDate() - (w * 7));
                    const weekEnd = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 6);
                    const effectiveEnd = weekEnd > now ? now : weekEnd;
                    let aggVal = 0;
                    for (let d = new Date(weekStart); d <= effectiveEnd; d.setDate(d.getDate() + 1)) {
                        const dKey = this.formatDateKey(d);
                        const dayVal = Number(dailyMap.get(dKey) || 0);
                        if (isSnapshot) {
                            aggVal = dayVal;
                        } else {
                            aggVal += dayVal;
                        }
                    }
                    const shortLabel = weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                    const endLabel = effectiveEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
                    buckets.push({
                        key: this.formatDateKey(weekStart),
                        shortLabel,
                        fullLabel: `Week of ${shortLabel} – ${endLabel}`,
                        value: Number(aggVal.toFixed(2))
                    });
                }
            } else {
                // Monthly: last 12 months
                const numMonths = 12;
                for (let m = numMonths - 1; m >= 0; m--) {
                    const monthStart = new Date(now.getFullYear(), now.getMonth() - m, 1);
                    const monthEnd = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0);
                    const effectiveEnd = monthEnd > now ? now : monthEnd;
                    let aggVal = 0;
                    for (let d = new Date(monthStart); d <= effectiveEnd; d.setDate(d.getDate() + 1)) {
                        const dKey = this.formatDateKey(d);
                        const dayVal = Number(dailyMap.get(dKey) || 0);
                        if (isSnapshot) {
                            aggVal = dayVal;
                        } else {
                            aggVal += dayVal;
                        }
                    }
                    const shortLabel = monthStart.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
                    const fullLabel = monthStart.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
                    buckets.push({
                        key: `${monthStart.getFullYear()}-${String(monthStart.getMonth() + 1).padStart(2, '0')}`,
                        shortLabel,
                        fullLabel,
                        value: Number(aggVal.toFixed(2))
                    });
                }
            }

            // Annotate each bucket with step-over-step delta and point trend state
            return buckets.map((b, idx) => {
                const prevVal = idx > 0 ? buckets[idx - 1].value : b.value;
                const delta = Number((b.value - prevVal).toFixed(2));
                const pctChange = prevVal > 0 ? Number((((b.value - prevVal) / prevVal) * 100).toFixed(1)) : (b.value > 0 ? 100 : 0);
                let pointTrend = 'steady';
                if (idx > 0) {
                    if (delta > 0.001) pointTrend = 'up';
                    else if (delta < -0.001) pointTrend = 'down';
                }
                return {
                    ...b,
                    index: idx,
                    prevValue: prevVal,
                    delta,
                    pctChange,
                    pointTrend
                };
            });
        },
        /**
         * Computes overall trend direction, percentage delta, and color coding for the active time series.
         */
        trendAnalysis() {
            const buckets = this.timeSeriesBuckets;
            if (!buckets || buckets.length < 2) {
                return {
                    direction: 'steady',
                    label: 'Steady Trend',
                    badgeText: '● 0.0% (Steady)',
                    pctChange: 0,
                    slope: 0,
                    strokeColor: '#38bdf8',
                    fillStart: 'rgba(56, 189, 248, 0.36)',
                    fillEnd: 'rgba(56, 189, 248, 0.02)',
                    glowColor: 'rgba(56, 189, 248, 0.25)'
                };
            }

            const n = buckets.length;
            const latest = buckets[n - 1].value;
            const previous = buckets[n - 2].value;

            // Compare recent window vs prior window as well as latest vs previous
            const half = Math.max(1, Math.floor(n / 2));
            const recentSlice = buckets.slice(n - half);
            const priorSlice = buckets.slice(n - half * 2, n - half);
            const recentAvg = recentSlice.reduce((acc, b) => acc + b.value, 0) / recentSlice.length;
            const priorAvg = priorSlice.length > 0
                ? (priorSlice.reduce((acc, b) => acc + b.value, 0) / priorSlice.length)
                : previous;

            // Linear regression slope across buckets
            let sumX = 0;
            let sumY = 0;
            let sumXY = 0;
            let sumXX = 0;
            for (let i = 0; i < n; i++) {
                sumX += i;
                sumY += buckets[i].value;
                sumXY += i * buckets[i].value;
                sumXX += i * i;
            }
            const denom = (n * sumXX) - (sumX * sumX);
            const slope = denom !== 0 ? ((n * sumXY) - (sumX * sumY)) / denom : 0;

            let pctChange = 0;
            if (priorAvg > 0) {
                pctChange = Number((((recentAvg - priorAvg) / priorAvg) * 100).toFixed(1));
            } else if (previous > 0) {
                pctChange = Number((((latest - previous) / previous) * 100).toFixed(1));
            } else if (recentAvg > 0 || latest > 0) {
                pctChange = 100.0;
            }

            let direction = 'steady';
            if (pctChange > 3 || (pctChange >= 0 && slope > 0.05 && latest > previous)) {
                direction = 'up';
            } else if (pctChange < -3 || (pctChange <= 0 && slope < -0.05 && latest < previous)) {
                direction = 'down';
            }

            if (direction === 'up') {
                const sign = pctChange >= 0 ? '+' : '';
                return {
                    direction: 'up',
                    label: 'Upward Trend',
                    badgeText: `▲ ${sign}${pctChange}% Rising`,
                    pctChange,
                    slope,
                    strokeColor: '#10b981',
                    fillStart: 'rgba(16, 185, 129, 0.38)',
                    fillEnd: 'rgba(16, 185, 129, 0.02)',
                    glowColor: 'rgba(16, 185, 129, 0.28)'
                };
            }
            if (direction === 'down') {
                return {
                    direction: 'down',
                    label: 'Cooling Trend',
                    badgeText: `▼ ${pctChange}% Cooling`,
                    pctChange,
                    slope,
                    strokeColor: '#f59e0b',
                    fillStart: 'rgba(245, 158, 11, 0.38)',
                    fillEnd: 'rgba(245, 158, 11, 0.02)',
                    glowColor: 'rgba(245, 158, 11, 0.28)'
                };
            }
            const sign = pctChange > 0 ? '+' : '';
            return {
                direction: 'steady',
                label: 'Steady Pace',
                badgeText: `● ${sign}${pctChange}% Steady`,
                pctChange,
                slope,
                strokeColor: '#38bdf8',
                fillStart: 'rgba(56, 189, 248, 0.36)',
                fillEnd: 'rgba(56, 189, 248, 0.02)',
                glowColor: 'rgba(56, 189, 248, 0.25)'
            };
        },
        /**
         * Computes SVG geometry (coordinates, area path, line path, bars, Y-axis ticks, average reference line).
         */
        chartGeometry() {
            const buckets = this.timeSeriesBuckets;
            const svgW = 860;
            const svgH = 250;
            const padLeft = 58;
            const padRight = 22;
            const padTop = 24;
            const padBottom = 38;
            const plotW = svgW - padLeft - padRight;
            const plotH = svgH - padTop - padBottom;

            const maxRaw = buckets.reduce((m, b) => Math.max(m, b.value), 0);
            const maxVal = maxRaw > 0 ? maxRaw * 1.12 : 10;

            const n = buckets.length;
            const stepX = n > 1 ? plotW / (n - 1) : plotW;
            const barSlotW = n > 0 ? plotW / n : plotW;
            const barW = Math.max(12, Math.min(44, barSlotW * 0.62));

            const points = buckets.map((b, idx) => {
                const x = n > 1
                    ? padLeft + (idx * stepX)
                    : padLeft + (plotW / 2);
                const barCenterX = padLeft + (idx * barSlotW) + (barSlotW / 2);
                const ratio = maxVal > 0 ? Math.max(0, Math.min(1, b.value / maxVal)) : 0;
                const y = padTop + plotH - (ratio * plotH);
                const barH = Math.max(b.value > 0 ? 4 : 1.5, ratio * plotH);
                const barY = padTop + plotH - barH;

                let pointColor = '#38bdf8';
                if (b.pointTrend === 'up') pointColor = '#10b981';
                else if (b.pointTrend === 'down') pointColor = '#f59e0b';

                return {
                    ...b,
                    x: Number(x.toFixed(1)),
                    y: Number(y.toFixed(1)),
                    barX: Number((barCenterX - barW / 2).toFixed(1)),
                    barCenterX: Number(barCenterX.toFixed(1)),
                    barY: Number(barY.toFixed(1)),
                    barW: Number(barW.toFixed(1)),
                    barH: Number(barH.toFixed(1)),
                    pointColor
                };
            });

            // Smooth cubic bezier line path & closed area path
            let linePath = '';
            let areaPath = '';
            if (points.length > 0) {
                const parts = [`M ${points[0].x} ${points[0].y}`];
                for (let i = 1; i < points.length; i++) {
                    const prev = points[i - 1];
                    const curr = points[i];
                    const cpx1 = Number((prev.x + (curr.x - prev.x) * 0.42).toFixed(1));
                    const cpx2 = Number((prev.x + (curr.x - prev.x) * 0.58).toFixed(1));
                    parts.push(`C ${cpx1} ${prev.y}, ${cpx2} ${curr.y}, ${curr.x} ${curr.y}`);
                }
                linePath = parts.join(' ');
                const baselineY = padTop + plotH;
                areaPath = `${linePath} L ${points[points.length - 1].x} ${baselineY} L ${points[0].x} ${baselineY} Z`;
            }

            // Y-axis grid ticks (4 steps)
            const yTicks = [];
            const tickSteps = 4;
            for (let t = 0; t <= tickSteps; t++) {
                const ratio = t / tickSteps;
                const val = maxVal * (1 - ratio);
                const y = Number((padTop + (ratio * plotH)).toFixed(1));
                yTicks.push({
                    y,
                    value: val,
                    label: this.formatAxisValue(val, this.activeMetric.unit)
                });
            }

            // Average line across displayed buckets
            const avgVal = points.length > 0
                ? points.reduce((acc, p) => acc + p.value, 0) / points.length
                : 0;
            const avgRatio = maxVal > 0 ? Math.max(0, Math.min(1, avgVal / maxVal)) : 0;
            const avgY = Number((padTop + plotH - (avgRatio * plotH)).toFixed(1));

            return {
                svgW,
                svgH,
                padLeft,
                padRight,
                padTop,
                padBottom,
                plotW,
                plotH,
                baselineY: padTop + plotH,
                points,
                linePath,
                areaPath,
                yTicks,
                avgVal,
                avgY,
                avgLabel: this.formatMetricValue(avgVal, this.activeMetric.unit)
            };
        },
        activeInspectedPoint() {
            const pts = this.chartGeometry.points || [];
            if (pts.length === 0) return null;
            if (this.hoveredBucketIndex !== null && pts[this.hoveredBucketIndex]) {
                return pts[this.hoveredBucketIndex];
            }
            if (this.pinnedBucketIndex !== null && pts[this.pinnedBucketIndex]) {
                return pts[this.pinnedBucketIndex];
            }
            return pts[pts.length - 1];
        },
        /**
         * Computes comprehensive lifetime and period averages for the bottom half summary cards.
         */
        metricSummaryStats() {
            const metric = this.activeMetric;
            const subKey = this.selectedSubKey;
            const rowsForCat = (this.dailyRows || []).filter(r => r && r.category === metric.id);

            // 1. Lifetime Total
            let lifetimeTotal = 0;
            if (metric.id === 'views') {
                const types = subKey === 'all' ? ['clip', 'picture', 'soundbite'] : [subKey];
                let fromMediaItems = 0;
                for (const row of (this.lifetimeViewsByType || [])) {
                    if (types.includes(row.media_type)) {
                        fromMediaItems += Number(row.total_views) || 0;
                    }
                }
                let fromDaily = 0;
                for (const r of rowsForCat) {
                    if (subKey === 'all' || r.sub_key === subKey) {
                        fromDaily += Number(r.value) || 0;
                    }
                }
                lifetimeTotal = Math.max(fromMediaItems, fromDaily);
            } else if (metric.id === 'file_count') {
                const types = subKey === 'all' ? ['clip', 'picture', 'soundbite'] : [subKey];
                for (const row of (this.lifetimeViewsByType || [])) {
                    if (types.includes(row.media_type)) {
                        lifetimeTotal += Number(row.file_count) || 0;
                    }
                }
            } else if (metric.id === 'layout_time') {
                for (const r of rowsForCat) {
                    if (r.sub_key === subKey) {
                        lifetimeTotal += Number(r.value) || 0;
                    }
                }
            } else {
                for (const r of rowsForCat) {
                    if (subKey === 'all' || r.sub_key === subKey) {
                        lifetimeTotal += Number(r.value) || 0;
                    }
                }
            }

            // 2. Compute Daily, Weekly, and Monthly averages
            const buckets = this.timeSeriesBuckets;
            const isSnapshot = metric.aggregation === 'snapshot';

            // Distinct active days span for true daily/weekly/monthly rate calculation
            const matchingDates = rowsForCat
                .filter(r => {
                    if (metric.id === 'layout_time') return r.sub_key === subKey;
                    return subKey === 'all' || r.sub_key === subKey;
                })
                .map(r => r.stat_date)
                .filter(Boolean)
                .sort();

            let spanDays = 1;
            if (matchingDates.length > 0) {
                const earliest = new Date(matchingDates[0] + 'T00:00:00');
                const now = new Date();
                const diffDays = Math.ceil((now.getTime() - earliest.getTime()) / (1000 * 60 * 60 * 24)) + 1;
                spanDays = Math.max(1, Number.isFinite(diffDays) ? diffDays : 1);
            }

            let dailyAvg = 0;
            let weeklyAvg = 0;
            let monthlyAvg = 0;

            if (isSnapshot) {
                const sumVals = buckets.reduce((acc, b) => acc + b.value, 0);
                const avgSnap = buckets.length > 0 ? sumVals / buckets.length : lifetimeTotal;
                dailyAvg = avgSnap;
                weeklyAvg = avgSnap;
                monthlyAvg = avgSnap;
            } else {
                dailyAvg = lifetimeTotal / Math.max(1, spanDays);
                weeklyAvg = lifetimeTotal / Math.max(1, spanDays / 7);
                monthlyAvg = lifetimeTotal / Math.max(1, spanDays / 30);
            }

            // 3. Peak Period in current granularity
            let peakBucket = null;
            for (const b of buckets) {
                if (!peakBucket || b.value >= peakBucket.value) {
                    peakBucket = b;
                }
            }

            // 4. Current Period vs Previous Period
            const currentBucket = buckets.length > 0 ? buckets[buckets.length - 1] : null;
            const prevBucket = buckets.length > 1 ? buckets[buckets.length - 2] : null;
            const currentVal = currentBucket ? currentBucket.value : 0;
            const prevVal = prevBucket ? prevBucket.value : 0;
            const periodDelta = Number((currentVal - prevVal).toFixed(2));

            return {
                lifetimeTotal: Number(lifetimeTotal.toFixed(2)),
                lifetimeFormatted: this.formatMetricValue(lifetimeTotal, metric.unit),
                dailyAvgFormatted: this.formatMetricValue(dailyAvg, metric.unit),
                weeklyAvgFormatted: this.formatMetricValue(weeklyAvg, metric.unit),
                monthlyAvgFormatted: this.formatMetricValue(monthlyAvg, metric.unit),
                peakValueFormatted: this.formatMetricValue(peakBucket ? peakBucket.value : 0, metric.unit),
                peakLabel: peakBucket ? peakBucket.fullLabel : 'No data yet',
                currentPeriodFormatted: this.formatMetricValue(currentVal, metric.unit),
                prevPeriodFormatted: this.formatMetricValue(prevVal, metric.unit),
                periodDelta,
                periodDeltaFormatted: (periodDelta >= 0 ? '+' : '-') + this.formatMetricValue(Math.abs(periodDelta), metric.unit),
                spanDays
            };
        },
        /**
         * Computes the sub-category or per-effect breakdown rows for both the top mini-bars and bottom breakdown table.
         */
        subCategoryBreakdownRows() {
            const metric = this.activeMetric;
            const rowsForCat = (this.dailyRows || []).filter(r => r && r.category === metric.id);

            if (metric.id === 'views') {
                const items = [
                    { key: 'clip', label: 'Videos (Clips)', icon: 'video', tier: 'Video Browser & Shuffler' },
                    { key: 'picture', label: 'Images (Pictures)', icon: 'image', tier: 'Image Browser & Shuffler' },
                    { key: 'soundbite', label: 'Audio (Soundbites)', icon: 'headphones', tier: 'Audio Browser & Jukebox' }
                ];
                let grandTotal = 0;
                const enriched = items.map(item => {
                    const dbRow = (this.lifetimeViewsByType || []).find(r => r.media_type === item.key) || {};
                    const fromDb = Number(dbRow.total_views) || 0;
                    const fromDaily = rowsForCat
                        .filter(r => r.sub_key === item.key)
                        .reduce((acc, r) => acc + (Number(r.value) || 0), 0);
                    const total = Math.max(fromDb, fromDaily);
                    grandTotal += total;
                    const fileCount = Number(dbRow.file_count) || 0;
                    const viewedFiles = Number(dbRow.viewed_files) || 0;
                    const coveragePct = fileCount > 0 ? Math.round((viewedFiles / fileCount) * 100) : 0;
                    return {
                        ...item,
                        total,
                        totalFormatted: this.formatMetricValue(total, 'count'),
                        dailyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays), 'count'),
                        weeklyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 7), 'count'),
                        monthlyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 30), 'count'),
                        extraMeta: `${viewedFiles}/${fileCount} files viewed (${coveragePct}%)`
                    };
                });
                return enriched.map(r => ({
                    ...r,
                    sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
                }));
            }

            if (metric.id === 'layout_time') {
                const items = [
                    { key: 'layout_player', label: 'Layout Player Mode', icon: 'sparkles', tier: 'Dedicated Immersion Stage' },
                    { key: 'layout_editor', label: 'Layout Editor / Shuffler', icon: 'sliders', tier: 'Interactive Grid & Builder' }
                ];
                let grandTotal = 0;
                const enriched = items.map(item => {
                    const total = rowsForCat
                        .filter(r => r.sub_key === item.key)
                        .reduce((acc, r) => acc + (Number(r.value) || 0), 0);
                    grandTotal += total;
                    return {
                        ...item,
                        total,
                        totalFormatted: this.formatMetricValue(total, 'duration'),
                        dailyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays), 'duration'),
                        weeklyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 7), 'duration'),
                        monthlyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 30), 'duration'),
                        extraMeta: item.tier
                    };
                });
                return enriched.map(r => ({
                    ...r,
                    sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
                }));
            }

            if (metric.id === 'effect_time') {
                let grandTotal = 0;
                const enriched = this.effectCatalog.map(fx => {
                    const total = rowsForCat
                        .filter(r => r.sub_key === fx.key)
                        .reduce((acc, r) => acc + (Number(r.value) || 0), 0);
                    grandTotal += total;
                    return {
                        key: fx.key,
                        label: fx.label,
                        icon: fx.tier === 'Global Engine' ? 'sparkles' : 'sliders',
                        tier: fx.tier,
                        description: fx.description,
                        total,
                        totalFormatted: this.formatMetricValue(total, 'duration'),
                        dailyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays), 'duration'),
                        weeklyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 7), 'duration'),
                        monthlyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 30), 'duration'),
                        extraMeta: fx.tier
                    };
                }).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

                return enriched.map(r => ({
                    ...r,
                    sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
                }));
            }

            if (metric.id === 'file_count') {
                const items = [
                    { key: 'clip', label: 'Videos (Clips)', icon: 'video', tier: 'files/clips' },
                    { key: 'picture', label: 'Images (Pictures)', icon: 'image', tier: 'files/pictures' },
                    { key: 'soundbite', label: 'Audio (Soundbites)', icon: 'music', tier: 'files/soundbites' }
                ];
                let grandTotal = 0;
                const enriched = items.map(item => {
                    const dbRow = (this.lifetimeViewsByType || []).find(r => r.media_type === item.key) || {};
                    const total = Number(dbRow.file_count) || 0;
                    grandTotal += total;

                    // Compute 30-day growth from usage_stats_daily
                    const typeRows = rowsForCat
                        .filter(r => r.sub_key === item.key)
                        .sort((a, b) => a.stat_date.localeCompare(b.stat_date));
                    const earliestVal = typeRows.length > 0 ? (Number(typeRows[0].value) || 0) : total;
                    const netDelta = total - earliestVal;
                    const sign = netDelta >= 0 ? '+' : '';

                    return {
                        ...item,
                        total,
                        totalFormatted: this.formatMetricValue(total, 'count'),
                        dailyAvgFormatted: `${sign}${netDelta} net`,
                        weeklyAvgFormatted: this.formatMetricValue(total, 'count'),
                        monthlyAvgFormatted: this.formatMetricValue(total, 'count'),
                        extraMeta: `Folder: ${item.tier} (${sign}${netDelta} vs baseline)`
                    };
                });
                return enriched.map(r => ({
                    ...r,
                    sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
                }));
            }

            if (metric.id === 'downloads') {
                const items = [
                    { key: 'clip', label: 'Video Downloads (MP4 / WebM)', icon: 'video', tier: 'Saved to files/clips' },
                    { key: 'soundbite', label: 'Audio Downloads (MP3)', icon: 'music', tier: 'Saved to files/soundbites' }
                ];
                let grandTotal = 0;
                const enriched = items.map(item => {
                    const total = rowsForCat
                        .filter(r => r.sub_key === item.key)
                        .reduce((acc, r) => acc + (Number(r.value) || 0), 0);
                    grandTotal += total;
                    return {
                        ...item,
                        total,
                        totalFormatted: this.formatMetricValue(total, 'count'),
                        dailyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays), 'count'),
                        weeklyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 7), 'count'),
                        monthlyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 30), 'count'),
                        extraMeta: item.tier
                    };
                });
                return enriched.map(r => ({
                    ...r,
                    sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
                }));
            }

            // extractions
            const items = [
                { key: 'clip', label: 'Video Clips Cut & Combined', icon: 'video', tier: 'Video Clipper & Downloader' },
                { key: 'picture', label: 'Frame Images Captured', icon: 'image', tier: 'Video Player Frame Capture' },
                { key: 'soundbite', label: 'Audio Soundbites Extracted', icon: 'music', tier: 'Video Player Audio Extractor' }
            ];
            let grandTotal = 0;
            const enriched = items.map(item => {
                const total = rowsForCat
                    .filter(r => r.sub_key === item.key)
                    .reduce((acc, r) => acc + (Number(r.value) || 0), 0);
                grandTotal += total;
                return {
                    ...item,
                    total,
                    totalFormatted: this.formatMetricValue(total, 'count'),
                    dailyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays), 'count'),
                    weeklyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 7), 'count'),
                    monthlyAvgFormatted: this.formatMetricValue(total / Math.max(1, this.metricSummaryStats.spanDays / 30), 'count'),
                    extraMeta: item.tier
                };
            });
            return enriched.map(r => ({
                ...r,
                sharePct: grandTotal > 0 ? Number(((r.total / grandTotal) * 100).toFixed(1)) : 0
            }));
        },
        filteredTopViewedItems() {
            const list = this.topViewedItems || [];
            if (this.selectedMetricId !== 'views' || this.selectedSubKey === 'all') {
                return list.slice(0, 10);
            }
            return list.filter(item => item.media_type === this.selectedSubKey).slice(0, 10);
        },
        reversedBucketsForLog() {
            return [...(this.timeSeriesBuckets || [])].reverse();
        }
    },
    async mounted() {
        await this.refreshStatistics();

        if (typeof window !== 'undefined') {
            if (window.electronAPI && typeof window.electronAPI.isWindowMaximized === 'function') {
                try {
                    this.isWindowMaximized = await window.electronAPI.isWindowMaximized();
                } catch (err) {
                    this.isWindowMaximized = false;
                }
            }
            this._windowStateListener = (e) => {
                if (e && e.detail && e.detail.isMaximized !== undefined) {
                    this.isWindowMaximized = Boolean(e.detail.isMaximized);
                }
            };
            window.addEventListener('hypnostation-window-state', this._windowStateListener);

            this._statsUpdatedListener = () => {
                this.refreshStatistics();
            };
            window.addEventListener('hypnostation-usage-stats-updated', this._statsUpdatedListener);

            this._mediaUpdatedListener = () => {
                this.refreshStatistics();
            };
            window.addEventListener('hypnostation-media-updated', this._mediaUpdatedListener);
        }
    },
    beforeUnmount() {
        if (typeof window !== 'undefined') {
            if (this._windowStateListener) {
                window.removeEventListener('hypnostation-window-state', this._windowStateListener);
            }
            if (this._statsUpdatedListener) {
                window.removeEventListener('hypnostation-usage-stats-updated', this._statsUpdatedListener);
            }
            if (this._mediaUpdatedListener) {
                window.removeEventListener('hypnostation-media-updated', this._mediaUpdatedListener);
            }
        }
    },
    methods: {
        formatDateKey(dateObj) {
            const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const day = String(d.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        },
        formatDuration(seconds) {
            const totalSec = Math.max(0, Number(seconds) || 0);
            if (totalSec === 0) return '0s';
            if (totalSec < 60) {
                return `${Math.round(totalSec)}s`;
            }
            const hrs = Math.floor(totalSec / 3600);
            const mins = Math.floor((totalSec % 3600) / 60);
            const secs = Math.round(totalSec % 60);
            if (hrs > 0) {
                return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
            }
            return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
        },
        formatMetricValue(val, unit = 'count') {
            const num = Number(val) || 0;
            if (unit === 'duration') {
                return this.formatDuration(num);
            }
            if (Number.isInteger(num)) {
                return num.toLocaleString('en-US');
            }
            if (num >= 100) {
                return Math.round(num).toLocaleString('en-US');
            }
            return Number(num.toFixed(1)).toLocaleString('en-US');
        },
        formatAxisValue(val, unit = 'count') {
            const num = Number(val) || 0;
            if (unit === 'duration') {
                if (num === 0) return '0s';
                if (num >= 3600) return `${(num / 3600).toFixed(1)}h`;
                if (num >= 60) return `${Math.round(num / 60)}m`;
                return `${Math.round(num)}s`;
            }
            if (num >= 1000) {
                return `${(num / 1000).toFixed(1)}k`;
            }
            if (num >= 10 || Number.isInteger(num)) {
                return String(Math.round(num));
            }
            return num.toFixed(1);
        },
        selectMetric(metricId) {
            const target = this.metrics.find(m => m.id === metricId);
            if (!target) return;
            this.selectedMetricId = target.id;
            this.selectedSubKey = target.defaultSubKey || 'all';
            this.hoveredBucketIndex = null;
            this.pinnedBucketIndex = null;
        },
        selectSubFilter(subKey) {
            this.selectedSubKey = subKey;
            this.hoveredBucketIndex = null;
            this.pinnedBucketIndex = null;
        },
        setGranularity(gran) {
            if (!['daily', 'weekly', 'monthly'].includes(gran)) return;
            this.granularity = gran;
            this.hoveredBucketIndex = null;
            this.pinnedBucketIndex = null;
        },
        setChartType(type) {
            if (!['area', 'bar'].includes(type)) return;
            this.chartType = type;
        },
        togglePinBucket(index) {
            if (this.pinnedBucketIndex === index) {
                this.pinnedBucketIndex = null;
            } else {
                this.pinnedBucketIndex = index;
            }
        },
        async refreshStatistics() {
            this.isLoading = true;
            try {
                let res = null;
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getUsageStatistics === 'function') {
                    res = await window.dataService.getUsageStatistics();
                } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.getUsageStatistics === 'function') {
                    res = await window.electronAPI.getUsageStatistics();
                }
                if (res && typeof res === 'object') {
                    this.dailyRows = Array.isArray(res.dailyRows) ? res.dailyRows : [];
                    this.lifetimeViewsByType = Array.isArray(res.lifetimeViewsByType) ? res.lifetimeViewsByType : [];
                    this.topViewedItems = Array.isArray(res.topViewedItems) ? res.topViewedItems : [];
                    const dt = res.generatedAt ? new Date(res.generatedAt) : new Date();
                    this.lastUpdatedAt = dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                }
            } catch (err) {
                console.warn('usage_statistics: Failed to load usage statistics:', err);
            } finally {
                this.isLoading = false;
            }
        },
        formatMediaItemName(filePath) {
            if (!filePath) return 'Untitled';
            const clean = String(filePath).replace(/\\/g, '/');
            return clean.split('/').pop() || clean;
        },
        openTopMediaItem(item) {
            if (!item || !item.file_path) return;
            if (item.media_type === 'clip') {
                this.$emit('open-video', ['video_player', item.file_path]);
            } else if (item.media_type === 'picture') {
                this.$emit('go-images');
            } else if (item.media_type === 'soundbite') {
                this.$emit('go-audio');
            }
        },
        setTheme(themeId) {
            this.currentTheme = applyThemePreference(themeId || 'hypnostation');
        },
        minimizeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                window.hypnostationWindow.minimize();
            }
        },
        async maximizeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                this.isWindowMaximized = await window.hypnostationWindow.maximize();
            }
        },
        closeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                window.hypnostationWindow.close();
            }
        }
    },
    template: `
        <div class="usage-stats-page-wrapper">
            <!-- Consistent Top Navigation & Control Bar -->
            <div class="control_bar_container">
                <div class="control_bar">
                    <div class="nav-buttons">
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-home')"
                            aria-label="Back to Video Browser"
                            title="Back to Video Browser"
                        >
                            <img src="src/svg/material-symbols_home.svg" alt="" aria-hidden="true">
                        </button>
                    </div>

                    <!-- Breadcrumbs -->
                    <div class="address-bar-container">
                        <div class="breadcrumbs">
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" @click="$emit('go-home')">Videos</span>
                                <span class="breadcrumb-separator">›</span>
                            </span>
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" style="color: var(--text-primary); font-weight: 600;">Usage Statistics</span>
                                <span class="breadcrumb-separator">›</span>
                            </span>
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" style="color: var(--accent-primary); font-weight: 600;">{{ activeMetric.shortLabel }}</span>
                            </span>
                        </div>
                    </div>

                    <!-- Unified 6-Mode Navigation Toolbar -->
                    <div class="downloader-toolbar-center">
                        <div class="quick-actions">
                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-home')" aria-label="Video Browser" title="Video Browser">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-images')" aria-label="Image Browser" title="Image Browser">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-audio')" aria-label="Audio Browser and Playlists" title="Audio Browser & Playlists">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-shuffle')" aria-label="Shuffle Mode" title="Shuffle Mode">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-downloader')" aria-label="Video Downloader" title="Video Downloader (yt-dlp & ffmpeg)">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn active" aria-label="Usage Statistics and Analytics (Active)" title="Usage Statistics & Analytics (Active)">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-coyote')" aria-label="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)" title="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                                </svg>
                            </button>

                            <!-- Refresh Telemetry Button -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                :disabled="isLoading"
                                @click="refreshStatistics"
                                aria-label="Refresh Usage Statistics"
                                :title="isLoading ? 'Refreshing...' : 'Refresh Usage Statistics'"
                            >
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>
                                </svg>
                            </button>

                            <!-- Theme Settings Button -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                @click="showSettingsModal = true"
                                aria-label="Interface Theme and Appearance Settings"
                                title="Interface Theme & Appearance Settings"
                            >
                                <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>
                                </svg>
                            </button>
                        </div>
                    </div>

                    <p class="logo"><span class="logo-hypno">Hypno</span><span class="logo-station">Station</span></p>

                    <window-controls-group
                        :is-window-maximized="isWindowMaximized"
                        @minimize="minimizeWindow"
                        @maximize="maximizeWindow"
                        @close="closeWindow"
                    ></window-controls-group>
                </div>
            </div>

            <!-- Main Scrollable Analytics Content -->
            <div class="usage-stats-main-content">
                <div v-if="isLoading && dailyRows.length === 0 && lifetimeViewsByType.length === 0" class="stats-loading-state" role="status" aria-live="polite" style="padding: 48px 24px; text-align: center; color: var(--text-secondary);">
                    <p style="font-size: 0.95rem; font-weight: 600;">Loading usage statistics...</p>
                </div>
                <div v-else-if="!isLoading && dailyRows.length === 0 && lifetimeViewsByType.length === 0 && topViewedItems.length === 0" class="stats-empty-state" style="padding: 48px 24px; text-align: center; color: var(--text-secondary);">
                    <p style="font-size: 0.98rem; font-weight: 600; color: var(--text-primary); margin-bottom: 6px;">No usage data recorded yet</p>
                    <p style="font-size: 0.84rem;">Play videos, browse images, listen to audio, or run layouts to start building your analytics dashboard.</p>
                </div>
                <template v-else>
                <!-- ==================== TOP HALF: METRIC TOGGLE & TREND-CODED GRAPHS ==================== -->
                <section class="stats-top-section">
                    <!-- 1. Top Metric Toggle Bar (6 Tracked Statistics) -->
                    <div class="stats-metric-toggle-bar" role="tablist" aria-label="Usage Statistic Metrics">
                        <button
                            v-for="m in metrics"
                            :key="m.id"
                            type="button"
                            role="tab"
                            :aria-selected="selectedMetricId === m.id ? 'true' : 'false'"
                            class="stats-metric-tab-btn"
                            :class="{ active: selectedMetricId === m.id }"
                            @click="selectMetric(m.id)"
                        >
                            <app-icon :name="m.icon" :size="16"></app-icon>
                            <span class="stats-metric-tab-label">{{ m.label }}</span>
                        </button>
                    </div>

                    <!-- 2. Sub-Filter Pills & Daily / Weekly / Monthly Timeframe Controls -->
                    <div class="stats-controls-strip">
                        <div class="stats-subfilter-scroll">
                            <button
                                v-for="sf in activeMetric.subFilters"
                                :key="sf.key"
                                type="button"
                                class="stats-subfilter-pill"
                                :class="{ active: selectedSubKey === sf.key }"
                                @click="selectSubFilter(sf.key)"
                            >
                                {{ sf.label }}
                            </button>
                        </div>

                        <div class="stats-granularity-controls">
                            <div class="stats-segmented-group" role="group" aria-label="Time Granularity">
                                <button
                                    type="button"
                                    class="stats-seg-btn"
                                    :class="{ active: granularity === 'daily' }"
                                    @click="setGranularity('daily')"
                                >
                                    Daily
                                </button>
                                <button
                                    type="button"
                                    class="stats-seg-btn"
                                    :class="{ active: granularity === 'weekly' }"
                                    @click="setGranularity('weekly')"
                                >
                                    Weekly
                                </button>
                                <button
                                    type="button"
                                    class="stats-seg-btn"
                                    :class="{ active: granularity === 'monthly' }"
                                    @click="setGranularity('monthly')"
                                >
                                    Monthly
                                </button>
                            </div>

                            <div class="stats-segmented-group" role="group" aria-label="Chart Type">
                                <button
                                    type="button"
                                    class="stats-seg-btn"
                                    :class="{ active: chartType === 'area' }"
                                    @click="setChartType('area')"
                                    title="Trend Area & Line Curve"
                                >
                                    Curve
                                </button>
                                <button
                                    type="button"
                                    class="stats-seg-btn"
                                    :class="{ active: chartType === 'bar' }"
                                    @click="setChartType('bar')"
                                    title="Trend-Coded Column Bars"
                                >
                                    Bars
                                </button>
                            </div>
                        </div>
                    </div>

                    <!-- 3. Primary Graph & Distribution Split Grid -->
                    <div class="stats-top-visual-grid">
                        <!-- Left: Trend-Color-Coded Interactive SVG Graph Card -->
                        <div class="stats-chart-card" :class="'trend-' + trendAnalysis.direction">
                            <div class="stats-chart-header">
                                <div class="stats-chart-title-block">
                                    <div class="stats-chart-title-row">
                                        <h2 class="stats-chart-title">{{ activeMetric.label }} — {{ activeSubFilterLabel }}</h2>
                                        <span class="stats-trend-badge" :class="'trend-' + trendAnalysis.direction">
                                            {{ trendAnalysis.badgeText }}
                                        </span>
                                    </div>
                                    <p class="stats-chart-subtitle">{{ activeMetric.subtitle }} ({{ granularityLabel }} view)</p>
                                </div>

                                <!-- Live Inspected Bucket Readout -->
                                <div class="stats-inspected-readout" v-if="activeInspectedPoint">
                                    <span class="stats-inspected-period">{{ activeInspectedPoint.fullLabel }}</span>
                                    <div class="stats-inspected-val-row">
                                        <strong class="stats-inspected-value" :style="{ color: trendAnalysis.strokeColor }">
                                            {{ formatMetricValue(activeInspectedPoint.value, activeMetric.unit) }}
                                        </strong>
                                        <span
                                            class="stats-inspected-delta"
                                            :class="'trend-' + activeInspectedPoint.pointTrend"
                                        >
                                            {{ activeInspectedPoint.delta >= 0 ? '+' : '-' }}{{ formatMetricValue(Math.abs(activeInspectedPoint.delta), activeMetric.unit) }}
                                            vs prior {{ granularityPeriodNoun.toLowerCase() }}
                                        </span>
                                    </div>
                                </div>
                            </div>

                            <!-- SVG Graph Canvas -->
                            <div class="stats-svg-container">
                                <svg
                                    class="stats-trend-svg"
                                    :viewBox="'0 0 ' + chartGeometry.svgW + ' ' + chartGeometry.svgH"
                                    preserveAspectRatio="none"
                                >
                                    <defs>
                                        <linearGradient id="statsTrendAreaGrad" x1="0" y1="0" x2="0" y2="1">
                                            <stop offset="0%" :stop-color="trendAnalysis.fillStart" />
                                            <stop offset="100%" :stop-color="trendAnalysis.fillEnd" />
                                        </linearGradient>
                                    </defs>

                                    <!-- Horizontal Grid Lines & Y-Axis Labels -->
                                    <g class="stats-grid-layer">
                                        <g v-for="(tick, tIdx) in chartGeometry.yTicks" :key="'ytick_' + tIdx">
                                            <line
                                                :x1="chartGeometry.padLeft"
                                                :y1="tick.y"
                                                :x2="chartGeometry.svgW - chartGeometry.padRight"
                                                :y2="tick.y"
                                                class="stats-grid-line"
                                            />
                                            <text
                                                :x="chartGeometry.padLeft - 10"
                                                :y="tick.y + 4"
                                                text-anchor="end"
                                                class="stats-axis-text"
                                            >
                                                {{ tick.label }}
                                            </text>
                                        </g>
                                    </g>

                                    <!-- Dashed Period Average Reference Line -->
                                    <g v-if="chartGeometry.avgVal > 0">
                                        <line
                                            :x1="chartGeometry.padLeft"
                                            :y1="chartGeometry.avgY"
                                            :x2="chartGeometry.svgW - chartGeometry.padRight"
                                            :y2="chartGeometry.avgY"
                                            class="stats-avg-ref-line"
                                            :stroke="trendAnalysis.strokeColor"
                                        />
                                        <text
                                            :x="chartGeometry.svgW - chartGeometry.padRight - 4"
                                            :y="Math.max(14, chartGeometry.avgY - 5)"
                                            text-anchor="end"
                                            class="stats-avg-ref-label"
                                            :fill="trendAnalysis.strokeColor"
                                        >
                                            Avg: {{ chartGeometry.avgLabel }}
                                        </text>
                                    </g>

                                    <!-- Area / Curve Mode -->
                                    <g v-if="chartType === 'area' && chartGeometry.points.length > 0">
                                        <path
                                            :d="chartGeometry.areaPath"
                                            fill="url(#statsTrendAreaGrad)"
                                        />
                                        <path
                                            :d="chartGeometry.linePath"
                                            fill="none"
                                            :stroke="trendAnalysis.strokeColor"
                                            stroke-width="3"
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                        />
                                        <g
                                            v-for="pt in chartGeometry.points"
                                            :key="'pt_' + pt.key"
                                            class="stats-point-group"
                                            @mouseenter="hoveredBucketIndex = pt.index"
                                            @mouseleave="hoveredBucketIndex = null"
                                            @click="togglePinBucket(pt.index)"
                                        >
                                            <line
                                                v-if="activeInspectedPoint && activeInspectedPoint.index === pt.index"
                                                :x1="pt.x"
                                                :y1="chartGeometry.padTop"
                                                :x2="pt.x"
                                                :y2="chartGeometry.baselineY"
                                                class="stats-cursor-guide"
                                                :stroke="trendAnalysis.strokeColor"
                                            />
                                            <circle
                                                :cx="pt.x"
                                                :cy="pt.y"
                                                :r="activeInspectedPoint && activeInspectedPoint.index === pt.index ? 6.5 : 4.2"
                                                :fill="pt.pointColor"
                                                class="stats-data-node"
                                            />
                                            <circle
                                                :cx="pt.x"
                                                :cy="pt.y"
                                                r="15"
                                                fill="transparent"
                                                style="cursor: pointer;"
                                            />
                                        </g>
                                    </g>

                                    <!-- Bar Chart Mode (Color-Coded Per Bucket Trend) -->
                                    <g v-if="chartType === 'bar' && chartGeometry.points.length > 0">
                                        <g
                                            v-for="pt in chartGeometry.points"
                                            :key="'bar_' + pt.key"
                                            class="stats-bar-group"
                                            @mouseenter="hoveredBucketIndex = pt.index"
                                            @mouseleave="hoveredBucketIndex = null"
                                            @click="togglePinBucket(pt.index)"
                                        >
                                            <rect
                                                :x="pt.barX"
                                                :y="pt.barY"
                                                :width="pt.barW"
                                                :height="pt.barH"
                                                rx="4"
                                                :fill="pt.pointColor"
                                                :opacity="activeInspectedPoint && activeInspectedPoint.index === pt.index ? 1 : 0.82"
                                                style="cursor: pointer; transition: opacity 0.15s ease;"
                                            />
                                        </g>
                                    </g>

                                    <!-- X-Axis Period Labels -->
                                    <g class="stats-x-axis-layer">
                                        <text
                                            v-for="pt in chartGeometry.points"
                                            :key="'xlab_' + pt.key"
                                            :x="chartType === 'bar' ? pt.barCenterX : pt.x"
                                            :y="chartGeometry.svgH - 10"
                                            text-anchor="middle"
                                            class="stats-axis-text"
                                            :class="{ 'is-active-label': activeInspectedPoint && activeInspectedPoint.index === pt.index }"
                                        >
                                            {{ pt.shortLabel }}
                                        </text>
                                    </g>
                                </svg>
                            </div>

                            <!-- Legend Strip -->
                            <div class="stats-chart-legend-bar">
                                <div class="stats-legend-items">
                                    <span class="stats-legend-chip">
                                        <span class="stats-legend-dot" style="background: #10b981;"></span>
                                        Rising vs Prior {{ granularityPeriodNoun }}
                                    </span>
                                    <span class="stats-legend-chip">
                                        <span class="stats-legend-dot" style="background: #38bdf8;"></span>
                                        Steady / Baseline
                                    </span>
                                    <span class="stats-legend-chip">
                                        <span class="stats-legend-dot" style="background: #f59e0b;"></span>
                                        Cooling vs Prior {{ granularityPeriodNoun }}
                                    </span>
                                </div>
                                <span class="stats-updated-stamp" v-if="lastUpdatedAt">
                                    Synced {{ lastUpdatedAt }}
                                </span>
                            </div>
                        </div>

                        <!-- Right: Quick Category / Effect Share Comparison Card -->
                        <div class="stats-distribution-card">
                            <div class="stats-dist-header">
                                <h3 class="stats-dist-title">
                                    {{ selectedMetricId === 'effect_time' ? 'Active Effect Share' : 'Category Distribution' }}
                                </h3>
                                <span class="stats-dist-subtitle">Click any row to filter graph</span>
                            </div>

                            <div class="stats-dist-list">
                                <div
                                    v-for="row in subCategoryBreakdownRows"
                                    :key="'dist_' + row.key"
                                    class="stats-dist-row"
                                    :class="{ active: selectedSubKey === row.key }"
                                    @click="selectSubFilter(selectedSubKey === row.key ? activeMetric.defaultSubKey : row.key)"
                                >
                                    <div class="stats-dist-row-top">
                                        <span class="stats-dist-label">
                                            <app-icon :name="row.icon" :size="13"></app-icon>
                                            <span>{{ row.label }}</span>
                                        </span>
                                        <span class="stats-dist-val">{{ row.totalFormatted }} ({{ row.sharePct }}%)</span>
                                    </div>
                                    <div class="stats-dist-bar-track">
                                        <div
                                            class="stats-dist-bar-fill"
                                            :style="{ width: Math.max(row.total > 0 ? 4 : 0, row.sharePct) + '%', background: trendAnalysis.strokeColor }"
                                        ></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>

                <!-- ==================== BOTTOM HALF: STATISTIC SUMMARIES & BREAKDOWNS ==================== -->
                <section class="stats-bottom-section">
                    <div class="stats-section-heading-row">
                        <div>
                            <h3 class="stats-bottom-title">
                                {{ activeMetric.label }} Summary ({{ activeSubFilterLabel }})
                            </h3>
                            <p class="stats-bottom-subtitle">
                                Lifetime totals, {{ granularityLabel.toLowerCase() }} / weekly / monthly averages, peak performance, and per-item breakdowns
                            </p>
                        </div>
                    </div>

                    <!-- 1. 6-Card KPI Summary Strip -->
                    <div class="stats-summary-kpi-grid">
                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">
                                {{ selectedMetricId === 'file_count' ? 'Current Library Total' : 'Lifetime Total' }}
                            </span>
                            <strong class="stats-kpi-value">{{ metricSummaryStats.lifetimeFormatted }}</strong>
                            <span class="stats-kpi-meta">{{ activeSubFilterLabel }}</span>
                        </div>

                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">
                                {{ selectedMetricId === 'file_count' ? 'Daily Avg Inventory' : 'Daily Average' }}
                            </span>
                            <strong class="stats-kpi-value">{{ metricSummaryStats.dailyAvgFormatted }}</strong>
                            <span class="stats-kpi-meta">Per active day</span>
                        </div>

                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">
                                {{ selectedMetricId === 'file_count' ? 'Weekly Avg Inventory' : 'Weekly Average' }}
                            </span>
                            <strong class="stats-kpi-value">{{ metricSummaryStats.weeklyAvgFormatted }}</strong>
                            <span class="stats-kpi-meta">7-day rolling pace</span>
                        </div>

                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">
                                {{ selectedMetricId === 'file_count' ? 'Monthly Avg Inventory' : 'Monthly Average' }}
                            </span>
                            <strong class="stats-kpi-value">{{ metricSummaryStats.monthlyAvgFormatted }}</strong>
                            <span class="stats-kpi-meta">30-day rolling pace</span>
                        </div>

                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">Peak {{ granularityPeriodNoun }}</span>
                            <strong class="stats-kpi-value" :style="{ color: trendAnalysis.strokeColor }">
                                {{ metricSummaryStats.peakValueFormatted }}
                            </strong>
                            <span class="stats-kpi-meta">{{ metricSummaryStats.peakLabel }}</span>
                        </div>

                        <div class="stats-kpi-card">
                            <span class="stats-kpi-label">Current vs. Prior {{ granularityPeriodNoun }}</span>
                            <strong
                                class="stats-kpi-value"
                                :class="'trend-text-' + (metricSummaryStats.periodDelta > 0 ? 'up' : (metricSummaryStats.periodDelta < 0 ? 'down' : 'steady'))"
                            >
                                {{ metricSummaryStats.periodDeltaFormatted }}
                            </strong>
                            <span class="stats-kpi-meta">
                                Now {{ metricSummaryStats.currentPeriodFormatted }} (Prior: {{ metricSummaryStats.prevPeriodFormatted }})
                            </span>
                        </div>
                    </div>

                    <!-- 2. Detailed Breakdown Tables (Left: Sub-Category/Effect Breakdown, Right: Period Log & Top Media) -->
                    <div class="stats-breakdown-grid">
                        <!-- Left Table: Detailed Breakdown by Media Type or Effect -->
                        <div class="stats-table-card">
                            <div class="stats-table-header">
                                <h4 class="stats-table-title">
                                    {{ selectedMetricId === 'effect_time' ? 'All Layout Player Effects Breakdown' : activeMetric.label + ' Breakdown' }}
                                </h4>
                                <span class="stats-table-badge">{{ subCategoryBreakdownRows.length }} Tracked Categories</span>
                            </div>

                            <div class="stats-table-scroll">
                                <table class="stats-data-table">
                                    <thead>
                                        <tr>
                                            <th>{{ selectedMetricId === 'effect_time' ? 'Effect / Engine' : 'Category' }}</th>
                                            <th>{{ selectedMetricId === 'file_count' ? 'Current Files' : 'Lifetime Total' }}</th>
                                            <th>Daily Avg</th>
                                            <th>Weekly Avg</th>
                                            <th>Monthly Avg</th>
                                            <th>Share</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <tr
                                            v-for="row in subCategoryBreakdownRows"
                                            :key="'tbl_' + row.key"
                                            :class="{ 'is-selected-row': selectedSubKey === row.key }"
                                            @click="selectSubFilter(row.key)"
                                            style="cursor: pointer;"
                                            :title="row.description || row.extraMeta"
                                        >
                                            <td>
                                                <div class="stats-table-entity-cell">
                                                    <app-icon :name="row.icon" :size="14"></app-icon>
                                                    <div>
                                                        <div class="stats-entity-name">{{ row.label }}</div>
                                                        <div class="stats-entity-sub">{{ row.extraMeta }}</div>
                                                    </div>
                                                </div>
                                            </td>
                                            <td class="stats-td-strong">{{ row.totalFormatted }}</td>
                                            <td>{{ row.dailyAvgFormatted }}</td>
                                            <td>{{ row.weeklyAvgFormatted }}</td>
                                            <td>{{ row.monthlyAvgFormatted }}</td>
                                            <td>
                                                <span class="stats-share-pill">{{ row.sharePct }}%</span>
                                            </td>
                                        </tr>
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        <!-- Right Table: Top Viewed Media (when on Views) + Period-by-Period History Log -->
                        <div class="stats-table-card">
                            <!-- Top Viewed / Listened Items Section when viewing 'views' -->
                            <template v-if="selectedMetricId === 'views' && filteredTopViewedItems.length > 0">
                                <div class="stats-table-header">
                                    <h4 class="stats-table-title">Most Viewed & Listened Media</h4>
                                    <span class="stats-table-badge">Top {{ filteredTopViewedItems.length }}</span>
                                </div>
                                <div class="stats-table-scroll stats-top-media-scroll">
                                    <table class="stats-data-table">
                                        <thead>
                                            <tr>
                                                <th>#</th>
                                                <th>Media Item</th>
                                                <th>Type</th>
                                                <th>Total Views / Listens</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            <tr
                                                v-for="(item, idx) in filteredTopViewedItems"
                                                :key="'top_' + item.file_path"
                                                @click="openTopMediaItem(item)"
                                                style="cursor: pointer;"
                                                title="Click to open media item"
                                            >
                                                <td class="stats-rank-cell">{{ idx + 1 }}</td>
                                                <td>
                                                    <div class="stats-entity-name">{{ formatMediaItemName(item.file_path) }}</div>
                                                </td>
                                                <td>
                                                    <span class="stats-type-tag" :class="'type-' + item.media_type">
                                                        {{ item.media_type === 'clip' ? 'Video' : (item.media_type === 'picture' ? 'Image' : 'Audio') }}
                                                    </span>
                                                </td>
                                                <td class="stats-td-strong">{{ item.view_count }}</td>
                                            </tr>
                                        </tbody>
                                    </table>
                                </div>
                            </template>

                            <!-- Period-by-Period Granularity History Table -->
                            <div class="stats-table-header" :style="selectedMetricId === 'views' && filteredTopViewedItems.length > 0 ? 'margin-top: 14px;' : ''">
                                <h4 class="stats-table-title">{{ granularityLabel }} Period Log ({{ activeSubFilterLabel }})</h4>
                                <span class="stats-table-badge">Last {{ reversedBucketsForLog.length }} {{ granularityPeriodNoun }}s</span>
                            </div>

                            <div class="stats-table-scroll">
                                <table class="stats-data-table">
                                    <thead>
                                        <tr>
                                            <th>{{ granularityPeriodNoun }}</th>
                                            <th>{{ activeMetric.shortLabel }}</th>
                                            <th>Change vs Prior</th>
                                            <th>Trend</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        <tr
                                            v-for="b in reversedBucketsForLog"
                                            :key="'log_' + b.key"
                                            :class="{ 'is-selected-row': activeInspectedPoint && activeInspectedPoint.index === b.index }"
                                            @click="togglePinBucket(b.index)"
                                            style="cursor: pointer;"
                                        >
                                            <td>
                                                <div class="stats-entity-name">{{ b.fullLabel }}</div>
                                            </td>
                                            <td class="stats-td-strong">{{ formatMetricValue(b.value, activeMetric.unit) }}</td>
                                            <td>
                                                <span :class="'trend-text-' + b.pointTrend">
                                                    {{ b.delta >= 0 ? '+' : '-' }}{{ formatMetricValue(Math.abs(b.delta), activeMetric.unit) }}
                                                </span>
                                            </td>
                                            <td>
                                                <span class="stats-mini-trend-pill" :class="'trend-' + b.pointTrend">
                                                    {{ b.pointTrend === 'up' ? '▲ Rising' : (b.pointTrend === 'down' ? '▼ Cooling' : '● Steady') }}
                                                </span>
                                            </td>
                                        </tr>
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </div>
                </section>
                </template>
            </div>

            <!-- Shared Interface Theme Settings Modal -->
            <theme-settings-modal
                :visible="showSettingsModal"
                :themes="themes"
                :current-theme="currentTheme"
                @close="showSettingsModal = false"
                @select-theme="setTheme"
            ></theme-settings-modal>
        </div>
    `
};

export default usage_statistics;
