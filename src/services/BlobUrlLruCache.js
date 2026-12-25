/**
 * BlobUrlLruCache.js
 * Shared Bounded LRU Blob URL Cache with byte budget, active-URL protection providers,
 * and automatic URL.revokeObjectURL eviction.
 *
 * Shared cleanly between video_player.js and layout_editor.js so:
 *  - Only one cache type ever lives on window._hypnostationBlobUrlCache (no leaked plain Map).
 *  - URLs currently playing in any collage cell or in the single-video player are protected
 *    from eviction via registered providers and/or explicit protected URL sets.
 */
export class BlobUrlLruCache {
    constructor({ maxBytes = 128 * 1024 * 1024, maxEntries = 6, revokeFn = null } = {}) {
        this.maxBytes = Math.max(1024, Number(maxBytes) || (128 * 1024 * 1024));
        this.maxEntries = Math.max(1, Number(maxEntries) || 6);
        this._revokeFn = revokeFn || ((u) => {
            if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                try { URL.revokeObjectURL(u); } catch (_) {}
            }
        });
        this._map = new Map(); // key -> { url, size }
        this._protectedProviders = new Set(); // Set<() => Iterable<string> | string>
        this.totalBytes = 0;
    }

    get size() {
        return this._map.size;
    }

    has(key) {
        return this._map.has(key);
    }

    get(key) {
        const entry = this._map.get(key);
        if (!entry) return undefined;
        // Refresh LRU recency
        this._map.delete(key);
        this._map.set(key, entry);
        return entry.url;
    }

    hasUrl(url) {
        if (!url) return false;
        for (const entry of this._map.values()) {
            if (entry.url === url) return true;
        }
        return false;
    }

    /**
     * Registers a callback returning one or more blob URLs currently in active playback.
     * Returns an unregister cleanup function to call in beforeUnmount().
     */
    registerProtectedUrlsProvider(providerFn) {
        if (typeof providerFn !== 'function') return () => {};
        this._protectedProviders.add(providerFn);
        return () => {
            this._protectedProviders.delete(providerFn);
        };
    }

    _collectProtectedSet(protectedUrls = '') {
        const set = new Set();
        const add = (val) => {
            if (!val) return;
            if (typeof val === 'string') {
                set.add(val);
            } else if (typeof val[Symbol.iterator] === 'function') {
                for (const u of val) {
                    if (typeof u === 'string' && u) set.add(u);
                }
            }
        };
        add(protectedUrls);
        for (const fn of this._protectedProviders) {
            try { add(fn()); } catch (_) {}
        }
        return set;
    }

    set(key, url, sizeBytes = 0, protectedUrls = '') {
        const size = Math.max(0, Number(sizeBytes) || 0);
        const protectedSet = this._collectProtectedSet(protectedUrls);
        if (this._map.has(key)) {
            const old = this._map.get(key);
            this.totalBytes = Math.max(0, this.totalBytes - old.size);
            this._map.delete(key);
            if (old.url && old.url !== url && !protectedSet.has(old.url)) {
                this._revokeFn(old.url);
            }
        }
        this._map.set(key, { url, size });
        this.totalBytes += size;
        // Always protect the newly inserted URL during this eviction pass so set() never returns a revoked URL
        const setProtected = this._collectProtectedSet(protectedUrls);
        if (url) setProtected.add(url);
        this.evict(setProtected);
        return url;
    }

    evict(protectedUrls = '') {
        const protectedSet = this._collectProtectedSet(protectedUrls);
        for (const [k, entry] of Array.from(this._map.entries())) {
            if (this._map.size <= this.maxEntries && this.totalBytes <= this.maxBytes) {
                break;
            }
            if (this._map.size <= 1) break;
            if (entry.url && protectedSet.has(entry.url)) continue;
            this._map.delete(k);
            this.totalBytes = Math.max(0, this.totalBytes - entry.size);
            if (entry.url) {
                this._revokeFn(entry.url);
            }
        }
    }

    clear(protectedUrls = '') {
        const protectedSet = this._collectProtectedSet(protectedUrls);
        for (const [k, entry] of Array.from(this._map.entries())) {
            if (entry.url && protectedSet.has(entry.url)) continue;
            this._map.delete(k);
            this.totalBytes = Math.max(0, this.totalBytes - entry.size);
            if (entry.url) {
                this._revokeFn(entry.url);
            }
        }
    }
}

/**
 * Returns the single shared BlobUrlLruCache on window._hypnostationBlobUrlCache.
 * If an incompatible legacy plain Map is found on window._hypnostationBlobUrlCache,
 * every blob URL inside it is revoked before replacement so nothing leaks.
 */
export function getGlobalBlobUrlCache() {
    if (typeof window === 'undefined') return null;
    const existing = window._hypnostationBlobUrlCache;
    if (!existing || !(existing instanceof BlobUrlLruCache)) {
        if (existing && typeof existing.values === 'function') {
            for (const oldVal of existing.values()) {
                const url = typeof oldVal === 'string' ? oldVal : (oldVal && oldVal.url);
                if (typeof url === 'string' && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                    try { URL.revokeObjectURL(url); } catch (_) {}
                }
            }
            if (typeof existing.clear === 'function') {
                try { existing.clear(); } catch (_) {}
            }
        }
        window._hypnostationBlobUrlCache = new BlobUrlLruCache({
            maxBytes: 256 * 1024 * 1024,
            maxEntries: 24
        });
    }
    return window._hypnostationBlobUrlCache;
}
