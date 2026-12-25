/**
 * SmartPlaylistEngine.js
 * Rule-based Smart Playlist parser, Auto-Tag Playlist builder, and unified resolver
 * supporting boolean tag queries (e.g. "tag:ambient AND NOT tag:fast"), quoted tags,
 * untagged/tagged predicates, unwatched filters, view counts, duration bounds, and
 * nested Meta Playlists.
 */

export const BUILT_IN_SMART_PLAYLISTS = [
    {
        id: 'smart_unwatched',
        name: 'Unwatched Clips',
        is_smart: true,
        builtIn: true,
        rule: { query: 'unwatched', unwatchedOnly: true }
    },
    {
        id: 'smart_untagged',
        name: 'Untagged Clips',
        is_smart: true,
        builtIn: true,
        rule: { query: 'untagged', untaggedOnly: true }
    },
    {
        id: 'smart_short_loops',
        name: 'Short Loops (< 30s)',
        is_smart: true,
        builtIn: true,
        rule: { query: 'duration:<=30', minDurationSec: 0.1, maxDurationSec: 30 }
    },
    {
        id: 'smart_long_sessions',
        name: 'Long Sessions (> 5m)',
        is_smart: true,
        builtIn: true,
        rule: { query: 'duration:>=300', minDurationSec: 300 }
    }
];

export const BUILT_IN_SMART_PLAYLISTS_BY_TYPE = {
    video: BUILT_IN_SMART_PLAYLISTS,
    image: [
        {
            id: 'smart_img_unviewed',
            name: 'Unviewed Images',
            is_smart: true,
            builtIn: true,
            rule: { query: 'unwatched', unwatchedOnly: true }
        },
        {
            id: 'smart_img_untagged',
            name: 'Untagged Images',
            is_smart: true,
            builtIn: true,
            rule: { query: 'untagged', untaggedOnly: true }
        }
    ],
    audio: [
        {
            id: 'smart_aud_unlistened',
            name: 'Unlistened Sounds',
            is_smart: true,
            builtIn: true,
            rule: { query: 'unwatched', unwatchedOnly: true }
        },
        {
            id: 'smart_aud_untagged',
            name: 'Untagged Sounds',
            is_smart: true,
            builtIn: true,
            rule: { query: 'untagged', untaggedOnly: true }
        }
    ]
};

export function getBuiltInSmartPlaylists(mediaMode = 'video') {
    if (mediaMode === 'image') return BUILT_IN_SMART_PLAYLISTS_BY_TYPE.image;
    if (mediaMode === 'audio') return BUILT_IN_SMART_PLAYLISTS_BY_TYPE.audio;
    return BUILT_IN_SMART_PLAYLISTS_BY_TYPE.video;
}

function normalizePathKey(p) {
    return String(p || '').replace(/[\\/]+/g, '/').replace(/^\/+/, '');
}

function getMetadataValue(map, norm, rawPath) {
    if (!map || typeof map !== 'object') return undefined;
    if (map[norm] !== undefined) return map[norm];
    if (map[rawPath] !== undefined) return map[rawPath];
    const base = norm.split('/').pop() || '';
    if (base) {
        if (map[base] !== undefined) return map[base];
        const baseLower = base.toLowerCase();
        if (map[baseLower] !== undefined) return map[baseLower];
    }
    return undefined;
}

function stripQuotes(s) {
    const str = String(s || '').trim();
    if (str.length >= 2 && str.startsWith('"') && str.endsWith('"')) {
        return str.slice(1, -1);
    }
    return str;
}

/**
 * Tokenizes a smart query string into parentheses, boolean operators (AND, OR, NOT), and predicate terms.
 * Preserves quoted multi-word tag terms such as tag:"slow burn" or #"slow burn".
 */
function tokenizeQuery(query) {
    const raw = String(query || '').trim();
    if (!raw) return [];
    const tokens = [];
    const re = /tag:"[^"]+"|#"[^"]+"|"[^"]+"|\(|\)|\bAND\b|\bOR\b|\bNOT\b|[^\s()]+/gi;
    let m;
    while ((m = re.exec(raw)) !== null) {
        const tok = m[0];
        const upper = tok.toUpperCase();
        if (tok === '(' || tok === ')') {
            tokens.push({ type: 'paren', value: tok });
        } else if (upper === 'AND' || upper === 'OR' || upper === 'NOT') {
            tokens.push({ type: 'op', value: upper });
        } else {
            tokens.push({ type: 'term', value: tok });
        }
    }
    // Insert implicit AND between adjacent terms / closing paren + term / term + NOT
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
        const cur = tokens[i];
        if (out.length > 0) {
            const prev = out[out.length - 1];
            const prevEndsExpr = prev.type === 'term' || (prev.type === 'paren' && prev.value === ')');
            const curStartsExpr = cur.type === 'term' || (cur.type === 'paren' && cur.value === '(') || (cur.type === 'op' && cur.value === 'NOT');
            if (prevEndsExpr && curStartsExpr) {
                out.push({ type: 'op', value: 'AND' });
            }
        }
        out.push(cur);
    }
    return out;
}

function compareNumeric(actual, op, expected) {
    const a = Number(actual) || 0;
    const b = Number(expected);
    if (!Number.isFinite(b)) return false;
    switch (op) {
        case '<':  return a < b;
        case '<=': return a <= b;
        case '>':  return a > b;
        case '>=': return a >= b;
        case '=':
        case '==': return Math.abs(a - b) < 1e-6;
        default:   return a >= b;
    }
}

function evaluateTerm(term, ctx) {
    const raw = String(term || '').trim();
    if (!raw) return true;
    const low = raw.toLowerCase();

    if (low === 'unwatched') {
        return ctx.views === 0;
    }
    if (low === 'watched') {
        return ctx.views > 0;
    }
    if (low === 'untagged') {
        return ctx.tags.size === 0;
    }
    if (low === 'tagged') {
        return ctx.tags.size > 0;
    }
    if (low === 'favorited' || low === 'favorite') {
        return ctx.tags.has('favorited');
    }

    // tag:<name> or #<name> (with optional quotes)
    if (low.startsWith('tag:') || low.startsWith('#')) {
        const rawTag = low.startsWith('tag:') ? low.slice(4) : low.slice(1);
        const tag = stripQuotes(rawTag).trim().toLowerCase();
        return tag ? ctx.tags.has(tag) : true;
    }

    // duration:<op><sec> (supports s/m/h suffix, e.g. duration:>5m or duration:<=30)
    if (low.startsWith('duration:') || low.startsWith('dur:')) {
        const expr = low.slice(low.indexOf(':') + 1);
        const m = expr.match(/^(<=|>=|<|>|==|=)?(\d+(?:\.\d+)?)(s|m|h)?$/);
        if (!m) return false;
        const op = m[1] || '>=';
        let val = parseFloat(m[2]);
        if (m[3] === 'm') val *= 60;
        else if (m[3] === 'h') val *= 3600;
        if (ctx.duration <= 0 && (op === '<' || op === '<=')) return false; // unknown 0s duration does not match "short"
        return compareNumeric(ctx.duration, op, val);
    }

    // views:<op><num>
    if (low.startsWith('views:')) {
        const expr = low.slice(6);
        const m = expr.match(/^(<=|>=|<|>|==|=)?(\d+)$/);
        if (!m) return false;
        return compareNumeric(ctx.views, m[1] || '=', parseInt(m[2], 10));
    }

    // Bare term (with optional quotes) matches either tag or filename substring
    const unquoted = stripQuotes(low).trim().toLowerCase();
    if (!unquoted) return true;
    return ctx.tags.has(unquoted) || ctx.filePathLower.includes(unquoted);
}

/**
 * Recursive-descent parser: expr := orExpr; orExpr := andExpr (OR andExpr)*;
 * andExpr := notExpr (AND notExpr)*; notExpr := NOT notExpr | primary
 */
export function parseSmartQuery(query) {
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return () => true;
    let pos = 0;

    function parseOr() {
        let left = parseAnd();
        while (pos < tokens.length && tokens[pos].type === 'op' && tokens[pos].value === 'OR') {
            pos++;
            const right = parseAnd();
            const l = left;
            left = (ctx) => l(ctx) || right(ctx);
        }
        return left;
    }

    function parseAnd() {
        let left = parseNot();
        while (pos < tokens.length && tokens[pos].type === 'op' && tokens[pos].value === 'AND') {
            pos++;
            const right = parseNot();
            const l = left;
            left = (ctx) => l(ctx) && right(ctx);
        }
        return left;
    }

    function parseNot() {
        if (pos < tokens.length && tokens[pos].type === 'op' && tokens[pos].value === 'NOT') {
            pos++;
            const inner = parseNot();
            return (ctx) => !inner(ctx);
        }
        return parsePrimary();
    }

    function parsePrimary() {
        if (pos < tokens.length && tokens[pos].type === 'paren' && tokens[pos].value === '(') {
            pos++;
            const inner = parseOr();
            if (pos < tokens.length && tokens[pos].type === 'paren' && tokens[pos].value === ')') {
                pos++;
            }
            return inner;
        }
        if (pos < tokens.length && tokens[pos].type === 'term') {
            const val = tokens[pos++].value;
            return (ctx) => evaluateTerm(val, ctx);
        }
        return () => true;
    }

    return parseOr();
}

/**
 * Evaluates a Smart Playlist rule object against a list of media file paths.
 */
export function evaluateSmartPlaylist(files, rule = {}, metadata = {}) {
    if (!Array.isArray(files) || files.length === 0) return [];
    const tagsMap = metadata.tagsMap || {};
    const viewCountsMap = metadata.viewCountsMap || {};
    const durationsMap = metadata.durationsMap || {};
    const exactTag = (rule && rule.tag) ? String(rule.tag).trim().toLowerCase() : '';
    const queryFn = rule && rule.query ? parseSmartQuery(rule.query) : () => true;

    return files.filter((filePath) => {
        const norm = normalizePathKey(filePath);
        const rawTags = getMetadataValue(tagsMap, norm, filePath) || [];
        const tagSet = new Set((Array.isArray(rawTags) ? rawTags : []).map(t => String(t).trim().toLowerCase()).filter(Boolean));
        const views = Number(getMetadataValue(viewCountsMap, norm, filePath) ?? 0) || 0;
        const duration = Number(getMetadataValue(durationsMap, norm, filePath) ?? 0) || 0;

        if (rule.unwatchedOnly && views > 0) return false;
        if (rule.untaggedOnly && tagSet.size > 0) return false;
        if (exactTag && !tagSet.has(exactTag)) return false;
        if (rule.minViews !== undefined && rule.minViews !== null && views < Number(rule.minViews)) return false;
        if (rule.maxViews !== undefined && rule.maxViews !== null && views > Number(rule.maxViews)) return false;
        if (rule.minDurationSec !== undefined && rule.minDurationSec !== null && duration < Number(rule.minDurationSec)) return false;
        if (rule.maxDurationSec !== undefined && rule.maxDurationSec !== null) {
            if (duration <= 0 || duration > Number(rule.maxDurationSec)) return false;
        }

        return queryFn({
            filePath: norm,
            filePathLower: norm.toLowerCase(),
            tags: tagSet,
            views,
            duration
        });
    });
}

// ==================== AUTO-TAG PLAYLISTS & UNIFIED RESOLVERS ====================

export function getTagPlaylistId(tagName, mediaMode = 'video') {
    const prefix = mediaMode === 'image' ? 'tag_ipl_' : (mediaMode === 'audio' ? 'tag_apl_' : 'tag_vpl_');
    return `${prefix}${String(tagName || '').trim().toLowerCase()}`;
}

export function parseTagPlaylistId(id) {
    const m = String(id || '').match(/^tag_(vpl|ipl|apl)_(.+)$/i);
    if (!m) return null;
    const modeCode = m[1].toLowerCase();
    const mediaMode = modeCode === 'ipl' ? 'image' : (modeCode === 'apl' ? 'audio' : 'video');
    return {
        mediaMode,
        tagName: m[2].toLowerCase()
    };
}

export function isTagPlaylistId(id) {
    return Boolean(parseTagPlaylistId(id));
}

export function buildTagPlaylists(files = [], tagsMap = {}, options = {}) {
    if (!Array.isArray(files) || files.length === 0 || !tagsMap || typeof tagsMap !== 'object') {
        return [];
    }
    const mediaMode = options.mediaMode || 'video';
    const excludeTags = new Set((options.excludeTags || ['favorited']).map(t => String(t).trim().toLowerCase()));
    const tagCounts = new Map(); // tagLower -> { displayName, filesSet }

    for (const filePath of files) {
        if (!filePath) continue;
        const norm = normalizePathKey(filePath);
        const rawTags = getMetadataValue(tagsMap, norm, filePath);
        if (!Array.isArray(rawTags) || rawTags.length === 0) continue;
        for (const rawTag of rawTags) {
            const trimmed = String(rawTag || '').trim();
            const lower = trimmed.toLowerCase();
            if (!lower || excludeTags.has(lower)) continue;
            let entry = tagCounts.get(lower);
            if (!entry) {
                entry = { displayName: trimmed, filesSet: new Set() };
                tagCounts.set(lower, entry);
            }
            entry.filesSet.add(norm);
        }
    }

    const result = [];
    for (const [tagLower, entry] of tagCounts.entries()) {
        const count = entry.filesSet.size;
        if (count < 1) continue;
        result.push({
            id: getTagPlaylistId(tagLower, mediaMode),
            name: `#${entry.displayName}`,
            tagName: entry.displayName,
            mediaMode,
            is_smart: true,
            is_tag_playlist: true,
            builtIn: true,
            itemCount: count,
            rule: { tag: tagLower }
        });
    }

    result.sort((a, b) => a.tagName.localeCompare(b.tagName, undefined, { numeric: true, sensitivity: 'base' }));
    return result;
}

export function findPlaylistById(playlistId, allPlaylists = [], mediaMode = 'video') {
    if (!playlistId) return null;
    if (Array.isArray(allPlaylists)) {
        const found = allPlaylists.find(p => p && p.id === playlistId);
        if (found) return found;
    }
    const parsed = parseTagPlaylistId(playlistId);
    if (parsed) {
        return {
            id: playlistId,
            name: `#${parsed.tagName}`,
            tagName: parsed.tagName,
            mediaMode: parsed.mediaMode || mediaMode,
            is_smart: true,
            is_tag_playlist: true,
            builtIn: true,
            rule: { tag: parsed.tagName }
        };
    }
    return null;
}

function pickShuffledBagItems(pool, count) {
    if (!Array.isArray(pool) || pool.length === 0) return [];
    if (pool.length === 1) return Array(count).fill(pool[0]);
    const picked = [];
    let bag = [];
    while (picked.length < count) {
        if (bag.length === 0) {
            bag = [...pool];
            for (let i = bag.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [bag[i], bag[j]] = [bag[j], bag[i]];
            }
            if (picked.length > 0 && bag[0] === picked[picked.length - 1]) {
                const swapIdx = 1 + Math.floor(Math.random() * (bag.length - 1));
                [bag[0], bag[swapIdx]] = [bag[swapIdx], bag[0]];
            }
        }
        picked.push(bag.shift());
    }
    return picked;
}

export function resolvePlaylistItems(playlist, allPlaylists = [], context = {}, visited = new Set()) {
    if (!playlist) return [];
    if (playlist.is_smart) {
        if (Array.isArray(context.files) && context.files.length > 0) {
            return evaluateSmartPlaylist(context.files, playlist.rule || {}, context);
        }
        const snap = playlist.videos || playlist.images || playlist.sounds || [];
        return Array.isArray(snap) ? [...snap] : [];
    }
    if (playlist.is_meta && Array.isArray(playlist.items)) {
        if (visited.has(playlist.id)) return [];
        visited.add(playlist.id);
        const result = [];
        if (context.preserveDirectSounds && Array.isArray(playlist.sounds)) {
            result.push(...playlist.sounds);
        }
        if (context.preserveDirectMedia) {
            if (Array.isArray(playlist.videos)) result.push(...playlist.videos);
            if (Array.isArray(playlist.images)) result.push(...playlist.images);
        }
        for (const item of playlist.items) {
            if (!item) continue;
            if (item.type === 'media' && item.path) {
                result.push(item.path);
            } else if (item.type === 'playlist' && item.playlistId) {
                const childPl = findPlaylistById(item.playlistId, allPlaylists, context.mediaMode);
                if (!childPl) continue;
                const pool = resolvePlaylistItems(childPl, allPlaylists, context, new Set(visited));
                if (pool.length === 0) continue;
                const mode = item.playMode || 'once';
                const count = Math.max(1, parseInt(item.loopCount, 10) || 1);
                if (mode === 'once') {
                    result.push(...pool);
                } else if (mode === 'loop') {
                    for (let l = 0; l < count; l++) {
                        result.push(...pool);
                    }
                } else if (mode === 'shuffle') {
                    result.push(...pickShuffledBagItems(pool, count));
                }
            }
        }
        return result;
    }
    const raw = playlist.videos || playlist.images || playlist.sounds || [];
    return Array.isArray(raw) ? [...raw] : [];
}

export function getPlaylistResolvedCount(playlist, allPlaylists = [], context = {}, visited = new Set()) {
    if (!playlist) return 0;
    if (playlist.is_smart) {
        if (typeof playlist.itemCount === 'number' && Number.isFinite(playlist.itemCount) && !context.recompute) {
            return playlist.itemCount;
        }
        return resolvePlaylistItems(playlist, allPlaylists, context, new Set(visited)).length;
    }
    if (playlist.is_meta && Array.isArray(playlist.items)) {
        if (visited.has(playlist.id)) return 0;
        visited.add(playlist.id);
        let total = 0;
        for (const it of playlist.items) {
            if (!it) continue;
            if (it.type === 'media') {
                total += 1;
            } else if (it.type === 'playlist' && it.playlistId) {
                const child = findPlaylistById(it.playlistId, allPlaylists, context.mediaMode);
                const baseCount = getPlaylistResolvedCount(child, allPlaylists, context, new Set(visited));
                const count = Math.max(1, parseInt(it.loopCount, 10) || 1);
                if (it.playMode === 'loop') {
                    total += baseCount * count;
                } else if (it.playMode === 'shuffle') {
                    total += baseCount > 0 ? count : 0;
                } else {
                    total += baseCount;
                }
            }
        }
        return total;
    }
    const raw = playlist.videos || playlist.images || playlist.sounds || [];
    return Array.isArray(raw) ? raw.length : 0;
}

export function buildAllPlaylistsForMode({
    mediaMode = 'video',
    userPlaylists = [],
    files = [],
    tagsMap = {},
    viewCountsMap = {},
    durationsMap = {}
} = {}) {
    const safeUser = Array.isArray(userPlaylists) ? userPlaylists.filter(Boolean) : [];
    const manualPlaylists = safeUser.filter(p => !p.is_smart && !p.is_tag_playlist);
    const userSmartPlaylists = safeUser.filter(p => p.is_smart && !p.is_tag_playlist);
    const userSmartIds = new Set(userSmartPlaylists.map(p => p.id));

    const ctx = {
        files: Array.isArray(files) ? files : [],
        tagsMap: tagsMap || {},
        viewCountsMap: viewCountsMap || {},
        durationsMap: durationsMap || {},
        mediaMode
    };

    const builtInBase = getBuiltInSmartPlaylists(mediaMode).filter(sp => !userSmartIds.has(sp.id));
    const smartPlaylists = [...builtInBase, ...userSmartPlaylists].map(sp => ({
        ...sp,
        itemCount: evaluateSmartPlaylist(ctx.files, sp.rule || {}, ctx).length
    }));

    const tagPlaylists = buildTagPlaylists(ctx.files, ctx.tagsMap, { mediaMode });
    const editableManualPlaylists = manualPlaylists.filter(p => !p.is_meta);

    return {
        manualPlaylists,
        smartPlaylists,
        tagPlaylists,
        allPlaylists: [...manualPlaylists, ...smartPlaylists, ...tagPlaylists],
        editableManualPlaylists,
        selectableChildPlaylists: [...editableManualPlaylists, ...smartPlaylists, ...tagPlaylists]
    };
}
