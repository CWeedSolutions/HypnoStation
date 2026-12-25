import fs from 'fs';
import path from 'path';
import { Database } from './Database.js';

/**
 * MediaRepository
 * Comprehensive SQLite-backed repository for HypnoStation.
 * Handles media discovery, categorization, relational tagging, and metadata persistence.
 */
export class MediaRepository {
    db = null;
    dbPath = '';

    constructor(dbPath = 'hypnostation.db', schemaPath = './schema.sql') {
        this.dbPath = dbPath;
        this.db = new Database(dbPath);
        if (schemaPath) {
            this.init(schemaPath);
        }
    }

    /**
     * Initializes the SQLite schema if not already present.
     */
    cleanNewTags() {
        try {
            const tag = this.db.prepare("SELECT id FROM tags WHERE name = 'new';").get();
            if (tag) {
                this.db.prepare("DELETE FROM media_tags WHERE tag_id = ?;").run(tag.id);
                this.db.prepare("DELETE FROM tags WHERE id = ?;").run(tag.id);
            }
        } catch (e) {}
    }

    init(schemaPath = './schema.sql') {
        this.db.loadSchema(schemaPath);
        this.migrateViewCount();
        this.reconcileLegacyMediaItems();
        this.initUsageStatisticsTable();
        this.initLayoutInteractionTable();
    }

    /**
     * Reconciles legacy media_items rows created under prior versions of the app:
     * - Normalizes backslashes and double slashes in file_path
     * - Fixes media_type on image/audio extensions that were defaulted to 'clip'
     * - Merges media_tags and view_count from duplicate/legacy path rows onto canonical rows sharing the same basename
     */
    reconcileLegacyMediaItems() {
        try {
            if (this.getSetting('legacy_reconciled_v1') === '1') return;

            const allItems = this.db.prepare('SELECT id, file_path, media_type, view_count FROM media_items ORDER BY id ASC;').all();
            if (!allItems || allItems.length === 0) {
                this.setSetting('legacy_reconciled_v1', '1');
                return;
            }

            const picExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
            const audExts = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac']);

            const updateTypeStmt = this.db.prepare('UPDATE media_items SET media_type = ? WHERE id = ?;');
            const updatePathStmt = this.db.prepare('UPDATE OR IGNORE media_items SET file_path = ? WHERE id = ?;');
            const copyTagsStmt = this.db.prepare('INSERT OR IGNORE INTO media_tags (media_id, tag_id) SELECT ?, tag_id FROM media_tags WHERE media_id = ?;');
            const updateViewsStmt = this.db.prepare('UPDATE media_items SET view_count = MAX(COALESCE(view_count, 0), ?) WHERE id = ?;');
            const deleteItemStmt = this.db.prepare('DELETE FROM media_items WHERE id = ?;');

            this.db.transaction(() => {
                // Step A: Fix media_type based on file extension and normalize slashes
                for (const item of allItems) {
                    const normPath = this.normalizePath(item.file_path);
                    const ext = path.extname(normPath).toLowerCase();
                    let expectedType = item.media_type;
                    if (picExts.has(ext)) expectedType = 'picture';
                    else if (audExts.has(ext)) expectedType = 'soundbite';

                    if (expectedType !== item.media_type) {
                        updateTypeStmt.run(expectedType, item.id);
                        item.media_type = expectedType;
                    }
                    // Fix corrupted legacy migration paths like "files/clips/files//pictures//..."
                    let cleanedPath = normPath;
                    const lower = cleanedPath.toLowerCase();
                    const secondFilesIdx = lower.lastIndexOf('files/pictures/');
                    if (secondFilesIdx > 0) {
                        cleanedPath = cleanedPath.slice(secondFilesIdx);
                    }
                    if (cleanedPath !== item.file_path) {
                        updatePathStmt.run(cleanedPath, item.id);
                        item.file_path = cleanedPath;
                    }
                }

                // Step B: Group items by lowercase basename and merge tags ONLY from confirmed legacy duplicate rows
                const refreshed = this.db.prepare('SELECT id, file_path, media_type, view_count FROM media_items ORDER BY id ASC;').all();
                const byBasename = new Map();
                for (const row of refreshed) {
                    const norm = this.normalizePath(row.file_path);
                    const base = norm.split('/').pop().toLowerCase();
                    if (!base) continue;
                    if (!byBasename.has(base)) byBasename.set(base, []);
                    byBasename.get(base).push(row);
                }

                for (const [base, group] of byBasename.entries()) {
                    if (group.length <= 1) continue;
                    // Prefer canonical row starting with files/pictures/, files/clips/, or files/soundbites/ without legacy prefixes
                    const canonical = group.find(r => {
                        const p = this.normalizePath(r.file_path);
                        return (r.media_type === 'picture' && p.startsWith('files/pictures/')) ||
                               (r.media_type === 'clip' && p.startsWith('files/clips/') && !p.includes('files/pictures/')) ||
                               (r.media_type === 'soundbite' && p.startsWith('files/soundbites/'));
                    }) || group[group.length - 1];
                    const canonicalNorm = this.normalizePath(canonical.file_path);

                    for (const other of group) {
                        if (other.id === canonical.id) continue;
                        const otherNorm = this.normalizePath(other.file_path);
                        const isBogusPicInClips = canonical.media_type === 'picture' && otherNorm.startsWith('files/clips/');
                        const isSameNormPath = otherNorm === canonicalNorm;
                        const isBareDuplicate = !otherNorm.startsWith('files/');
                        const isLegacyDuplicate = isBogusPicInClips || isSameNormPath || isBareDuplicate;
                        if (!isLegacyDuplicate) continue;

                        // Copy tags and max view count to canonical row only for true legacy duplicates
                        copyTagsStmt.run(canonical.id, other.id);
                        if ((other.view_count || 0) > (canonical.view_count || 0)) {
                            updateViewsStmt.run(other.view_count || 0, canonical.id);
                        }
                        deleteItemStmt.run(other.id);
                    }
                }
            })();

            this.setSetting('legacy_reconciled_v1', '1');
        } catch (e) {
            console.warn('MediaRepository: reconcileLegacyMediaItems warning:', e);
        }
    }

    migrateViewCount() {
        try {
            const cols = this.db.prepare("PRAGMA table_info(media_items);").all();
            if (cols && cols.length > 0 && !cols.some(c => c.name === 'view_count')) {
                this.db.exec("ALTER TABLE media_items ADD COLUMN view_count INTEGER DEFAULT 0;");
            }
            this.db.exec(`
                DROP VIEW IF EXISTS v_media_with_tags;
                CREATE VIEW IF NOT EXISTS v_media_with_tags AS
                SELECT
                    m.id,
                    m.file_path,
                    m.media_type,
                    m.title,
                    m.duration,
                    m.thumbnail_path,
                    m.file_size,
                    m.view_count,
                    m.created_at,
                    m.updated_at,
                    COALESCE(GROUP_CONCAT(t.name, ','), '') AS tags
                FROM media_items m
                LEFT JOIN media_tags mt ON m.id = mt.media_id
                LEFT JOIN tags t ON mt.tag_id = t.id
                GROUP BY m.id;
            `);
        } catch (e) {
            console.warn('MediaRepository: migrateViewCount warning:', e);
        }
    }

    /**
     * Closes the database connection.
     */
    close() {
        if (this.db) {
            this.db.close();
        }
    }

    /**
     * Normalizes a file path to forward slashes relative to the application root.
     */
    normalizePath(p) {
        if (!p) return '';
        return String(p).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
    }

    /**
     * Infers media_type ('clip', 'picture', 'soundbite') from a file path extension.
     */
    inferMediaType(filePath) {
        const ext = path.extname(this.normalizePath(filePath)).toLowerCase();
        if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'].includes(ext)) return 'picture';
        if (['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac'].includes(ext)) return 'soundbite';
        return 'clip';
    }

    /**
     * Incrementally inserts or updates a single media item in SQLite without rescanning disk.
     */
    upsertItem(filePath, mediaType = null) {
        const norm = this.normalizePath(filePath);
        if (!norm) return false;
        const type = mediaType || this.inferMediaType(norm);
        const title = path.basename(norm, path.extname(norm));
        this.db.prepare(`
            INSERT INTO media_items (file_path, media_type, title, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(file_path) DO UPDATE SET
                media_type = excluded.media_type,
                title = excluded.title,
                updated_at = CURRENT_TIMESTAMP;
        `).run(norm, type, title);
        try {
            const countRow = this.db.prepare('SELECT COUNT(*) as count FROM media_items WHERE media_type = ?;').get(type);
            this.setDailyStatSnapshot('file_count', type, countRow ? countRow.count : 0);
        } catch (_) {}
        return true;
    }

    /**
     * Synchronizes disk files with SQLite database (replaces update_db).
     * Uses O(N) Set lookups instead of O(N^2) array scans.
     * @param {string} mediaType - 'clip', 'soundbite', or 'picture'
     * @param {Array<string>} diskFiles - List of relative file paths found on disk
     * @returns {{added: number, removed: number, total: number}}
     */
    syncFiles(mediaType, diskFiles = []) {
        const diskSet = new Set(diskFiles.map(f => this.normalizePath(f)).filter(Boolean));

        const existingRows = this.db.prepare(
            'SELECT file_path FROM media_items WHERE media_type = ?;'
        ).all(mediaType);
        const existingSet = new Set(existingRows.map(r => r.file_path));

        const toAddSet = new Set();
        for (const f of diskSet) {
            if (!existingSet.has(f)) toAddSet.add(f);
        }
        const toRemove = [];
        for (const r of existingRows) {
            if (!diskSet.has(r.file_path)) toRemove.push(r.file_path);
        }

        // Index candidate additions by basename and count removed basenames for O(1) reconciliation
        const toAddByBase = new Map();
        for (const f of toAddSet) {
            const base = path.basename(f);
            if (!toAddByBase.has(base)) toAddByBase.set(base, []);
            toAddByBase.get(base).push(f);
        }
        const toRemoveBaseCounts = new Map();
        for (const f of toRemove) {
            const base = path.basename(this.normalizePath(f));
            toRemoveBaseCounts.set(base, (toRemoveBaseCounts.get(base) || 0) + 1);
        }

        const insertStmt = this.db.prepare(
            `INSERT OR IGNORE INTO media_items (file_path, media_type, title, updated_at)
             VALUES (?, ?, ?, CURRENT_TIMESTAMP);`
        );
        const deleteStmt = this.db.prepare(
            'DELETE FROM media_items WHERE file_path = ?;'
        );
        const updatePathStmt = this.db.prepare(
            'UPDATE media_items SET file_path = ?, updated_at = CURRENT_TIMESTAMP WHERE file_path = ?;'
        );

        const actualToRemove = [];

        // Run sync inside transaction
        this.db.transaction(() => {
            // 1. Reconcile legacy unprefixed path variations before deleting, to preserve tags
            for (const oldFile of toRemove) {
                const oldNorm = this.normalizePath(oldFile);
                const oldBase = path.basename(oldNorm);
                const candidates = toAddByBase.get(oldBase) || [];

                // Only reconcile when a legacy bare/unprefixed entry matches a single canonical path suffix
                let matchingNew = null;
                if (!oldNorm.startsWith('files/')) {
                    matchingNew = candidates.find(newFile => toAddSet.has(newFile) && (newFile.endsWith('/' + oldNorm) || newFile === oldNorm)) || null;
                } else if (candidates.length === 1 && toAddSet.has(candidates[0])) {
                    // Single unambiguous move of a unique basename within the same mediaType
                    if ((toRemoveBaseCounts.get(oldBase) || 0) === 1) {
                        matchingNew = candidates[0];
                    }
                }

                if (matchingNew) {
                    updatePathStmt.run(matchingNew, oldFile);
                    toAddSet.delete(matchingNew);
                } else {
                    actualToRemove.push(oldFile);
                }
            }

            // 2. Remove genuinely deleted files
            for (const file of actualToRemove) {
                deleteStmt.run(file);
            }

            // 3. Add genuine new files (WITHOUT auto-tagging all as 'new')
            for (const file of toAddSet) {
                const title = path.basename(file, path.extname(file));
                insertStmt.run(file, mediaType, title);
            }
        })();

        const countRow = this.db.prepare(
            'SELECT COUNT(*) as count FROM media_items WHERE media_type = ?;'
        ).get(mediaType);
        const totalCount = countRow ? countRow.count : 0;
        try {
            this.setDailyStatSnapshot('file_count', mediaType, totalCount);
        } catch (_) {}

        return {
            added: toAddSet.size,
            removed: actualToRemove.length,
            total: totalCount
        };
    }

    getItemsByType(mediaType) {
        const rows = this.db.prepare(
            'SELECT file_path FROM media_items WHERE media_type = ? ORDER BY id ASC;'
        ).all(mediaType);
        return rows.map(r => r.file_path);
    }

    /**
     * Gets all tags attached to a specific file using its canonical relative path.
     */
    getTags(filePath) {
        const normalized = this.normalizePath(filePath);
        if (!normalized) return [];
        const rows = this.db.prepare(`
            SELECT DISTINCT t.name
            FROM tags t
            JOIN media_tags mt ON t.id = mt.tag_id
            JOIN media_items m ON mt.media_id = m.id
            WHERE m.file_path = ?
            ORDER BY t.name ASC;
        `).all(normalized);
        return rows.map(r => r.name);
    }

    setTag(filePath, tagName) {
        const normalized = this.normalizePath(filePath);
        const tag = (tagName || '').trim();
        if (!normalized || !tag) return false;

        this.newTag(tag);

        let item = this.db.prepare('SELECT id FROM media_items WHERE file_path = ? LIMIT 1;').get(normalized);

        if (!item) {
            const mediaType = this.inferMediaType(normalized);
            const title = path.basename(normalized, path.extname(normalized));
            this.db.prepare(`
                INSERT OR IGNORE INTO media_items (file_path, media_type, title, updated_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP);
            `).run(normalized, mediaType, title);
            item = this.db.prepare('SELECT id FROM media_items WHERE file_path = ?;').get(normalized);
        }

        const tagRow = this.db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?);').get(tag);

        if (!item || !tagRow) return false;

        const res = this.db.prepare(`
            INSERT OR IGNORE INTO media_tags (media_id, tag_id) VALUES (?, ?);
        `).run(item.id, tagRow.id);

        return res && res.changes > 0;
    }

    removeTag(filePath, tagName) {
        const normalized = this.normalizePath(filePath);
        const tag = (tagName || '').trim();
        if (!normalized || !tag) return false;

        const res = this.db.prepare(`
            DELETE FROM media_tags
            WHERE media_id IN (
                SELECT id FROM media_items WHERE file_path = ?
            )
            AND tag_id IN (
                SELECT id FROM tags WHERE LOWER(name) = LOWER(?)
            );
        `).run(normalized, tag);

        return res && res.changes > 0;
    }

    /**
     * Creates a new tag in the dictionary without assigning it.
     */
    newTag(tagName) {
        const tag = (tagName || '').trim();
        if (!tag) return;
        this.db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?);').run(tag);
    }

    /**
     * Completely deletes a tag and all its associations.
     */
    deleteTag(tagName) {
        const tag = (tagName || '').trim();
        if (!tag) return;
        this.db.prepare('DELETE FROM tags WHERE name = ?;').run(tag);
    }

    /**
     * Clears all tags and tag associations.
     */
    clearTags() {
        this.db.transaction(() => {
            this.db.exec('DELETE FROM media_tags;');
            this.db.exec('DELETE FROM tags;');
        })();
    }

    /**
     * Queries files matching given tags (replaces fetch_by_tags).
     * @param {Array<string>} tagNames - List of tag names to filter by
     * @param {boolean} matchAll - If true, performs AND intersection; if false, performs OR union
     * @returns {{files: Array<string>, dirs: Array<string>}}
     */
    fetchByTags(tagNames = [], matchAll = false) {
        const validTags = tagNames.map(t => (t || '').trim()).filter(Boolean);

        if (validTags.length === 0) {
            const allClips = this.getItemsByType('clip');
            const allPics = this.getItemsByType('picture');
            return {
                files: allClips,
                clips: allClips,
                pictures: allPics,
                dirs: []
            };
        }

        const lowerTags = validTags.map(t => t.toLowerCase());
        const placeholders = lowerTags.map(() => '?').join(', ');

        let rows = [];
        if (!matchAll) {
            // OR / Union Query (Case-insensitive)
            const sql = `
                SELECT DISTINCT m.file_path, m.media_type
                FROM media_items m
                JOIN media_tags mt ON m.id = mt.media_id
                JOIN tags t ON mt.tag_id = t.id
                WHERE LOWER(t.name) IN (${placeholders})
                ORDER BY m.id ASC;
            `;
            rows = this.db.prepare(sql).all(...lowerTags);
        } else {
            // AND / Intersection Query (Case-insensitive)
            const sql = `
                SELECT m.file_path, m.media_type
                FROM media_items m
                JOIN media_tags mt ON m.id = mt.media_id
                JOIN tags t ON mt.tag_id = t.id
                WHERE LOWER(t.name) IN (${placeholders})
                GROUP BY m.id
                HAVING COUNT(DISTINCT LOWER(t.name)) = ?
                ORDER BY m.id ASC;
            `;
            rows = this.db.prepare(sql).all(...lowerTags, lowerTags.length);
        }

        const picExts = /\.(jpg|jpeg|png|gif|webp)$/i;
        const clipExts = /\.(mp4|webm|mkv|mov|avi)$/i;
        const allFilesSet = new Set();
        const clipsSet = new Set();
        const picturesSet = new Set();

        for (const r of rows) {
            const fp = r.file_path;
            allFilesSet.add(fp);
            if (r.media_type === 'picture' || picExts.test(fp)) {
                picturesSet.add(fp);
            }
            if (r.media_type === 'clip' && !picExts.test(fp)) {
                clipsSet.add(fp);
            } else if (clipExts.test(fp)) {
                clipsSet.add(fp);
            }
        }

        return {
            files: Array.from(allFilesSet),
            clips: Array.from(clipsSet),
            pictures: Array.from(picturesSet),
            dirs: []
        };
    }

    getAllTags() {
        const rows = this.db.prepare(`
            SELECT t.name
            FROM tags t
            ORDER BY t.name ASC;
        `).all();
        return rows.map(r => r.name);
    }

    /**
     * Renames a media file entry in the database using its canonical relative path.
     */
    renameItem(oldPath, newPath) {
        const normOld = this.normalizePath(oldPath);
        const normNew = this.normalizePath(newPath);
        if (!normOld || !normNew) return false;
        const title = path.basename(normNew, path.extname(normNew));

        // Remove any stale conflicting entry at normNew before updating
        if (normOld !== normNew) {
            try {
                this.db.prepare("DELETE FROM media_items WHERE file_path = ? AND file_path != ?;").run(normNew, normOld);
            } catch (e) {}
        }

        const res = this.db.prepare(`
            UPDATE media_items
            SET file_path = ?, title = ?, updated_at = CURRENT_TIMESTAMP
            WHERE file_path = ?;
        `).run(normNew, title, normOld);

        return Boolean(res && res.changes > 0);
    }

    /**
     * Renames all media items inside a folder prefix when a folder is renamed or moved.
     */
    renameFolderPrefix(oldDirPath, newDirPath) {
        const normOld = this.normalizePath(oldDirPath).replace(/\/+$/, '');
        const normNew = this.normalizePath(newDirPath).replace(/\/+$/, '');
        if (!normOld || !normNew || normOld === normNew) return 0;
        const prefix = normOld + '/';
        const escapedPrefix = prefix.replace(/[\\%_]/g, '\\$&');
        const rows = this.db.prepare("SELECT id, file_path FROM media_items WHERE file_path LIKE ? || '%' ESCAPE '\\';").all(escapedPrefix);
        if (!rows || rows.length === 0) return 0;
        const updateStmt = this.db.prepare("UPDATE OR IGNORE media_items SET file_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?;");
        let count = 0;
        this.db.transaction(() => {
            for (const row of rows) {
                const normItem = this.normalizePath(row.file_path);
                if (normItem.startsWith(prefix)) {
                    const updatedPath = normNew + '/' + normItem.slice(prefix.length);
                    const info = updateStmt.run(updatedPath, row.id);
                    if (info && info.changes > 0) {
                        count++;
                    }
                }
            }
        })();
        return count;
    }

    /**
     * Deletes all media items inside a folder prefix when a folder is deleted.
     */
    deleteFolderPrefix(dirPath) {
        const normDir = this.normalizePath(dirPath).replace(/\/+$/, '');
        if (!normDir) return 0;
        const prefix = normDir + '/';
        const escapedPrefix = prefix.replace(/[\\%_]/g, '\\$&');
        const res = this.db.prepare("DELETE FROM media_items WHERE file_path = ? OR file_path LIKE ? || '%' ESCAPE '\\';").run(normDir, escapedPrefix);
        return res ? (res.changes || 0) : 0;
    }

    /**
     * Deletes a media item from the database using its canonical relative path.
     */
    deleteItem(filePath) {
        const norm = this.normalizePath(filePath);
        if (!norm) return false;
        const res = this.db.prepare('DELETE FROM media_items WHERE file_path = ?;').run(norm);
        return Boolean(res && res.changes > 0);
    }

    /**
     * Scans a specific folder on disk and returns files and subdirectories (replaces build_page).
     * Supports files/clips, files/pictures, and files/soundbites.
     */
    buildPage(dirPath = '', baseRoot = process.cwd()) {
        const cleanRel = (dirPath || "").replace(/^[\/\\]+/, "").replace(/\\/g, "/").replace(/\/+$/, "");
        const lowerRel = cleanRel.toLowerCase();

        // Check baseRoot and process.cwd()
        const candidates = [
            path.resolve(baseRoot, cleanRel),
            path.resolve(process.cwd(), cleanRel),
        ];

        let targetDir = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isDirectory());

        const files = [];
        const dirs = [];
        let mediaType = 'clip';
        let mediaExts = new Set(['.webm', '.mp4', '.mkv', '.mov', '.avi']);
        if (lowerRel.startsWith('files/pictures')) {
            mediaType = 'picture';
            mediaExts = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg']);
        } else if (lowerRel.startsWith('files/soundbites')) {
            mediaType = 'soundbite';
            mediaExts = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac']);
        }

        if (targetDir) {
            const entries = fs.readdirSync(targetDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.name.startsWith('.')) continue;
                const relPath = this.normalizePath(path.relative(baseRoot, path.join(targetDir, entry.name)));
                if (entry.isDirectory()) {
                    dirs.push(relPath);
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (mediaExts.has(ext)) {
                        files.push(relPath);
                    }
                }
            }
        }

        // If filesystem directory returned no files or dirs, fall back to SQLite media_items
        if (files.length === 0 && dirs.length === 0) {
            try {
                const dbItems = this.getItemsByType(mediaType);
                if (dbItems && dbItems.length > 0) {
                    const targetPrefix = cleanRel ? (cleanRel.endsWith('/') ? cleanRel : cleanRel + '/') : '';
                    const subdirs = new Set();

                    for (const itemPath of dbItems) {
                        const norm = this.normalizePath(itemPath);
                        if (!targetPrefix || norm.startsWith(targetPrefix)) {
                            const rest = targetPrefix ? norm.slice(targetPrefix.length) : norm;
                            const slashIdx = rest.indexOf('/');
                            if (slashIdx === -1) {
                                files.push(norm);
                            } else {
                                subdirs.add((targetPrefix || '') + rest.slice(0, slashIdx));
                            }
                        }
                    }
                    dirs.push(...Array.from(subdirs));
                }
            } catch (e) {
                // SQLite query fallback failed silently
            }
        }

        return { files, dirs };
    }

        getSetting(key) {
        const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?;').get(key);
        return row ? row.value : null;
    }

    /**
     * Saves or updates a setting in app_settings.
     */
    setSetting(key, value) {
        this.db.prepare(`
            INSERT INTO app_settings (key, value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                updated_at = CURRENT_TIMESTAMP;
        `).run(key, String(value));
    }

    /**
     * Increments the view count for a media item.
     * @param {string} filePath
     * @param {number} [delta=1]
     * @returns {number}
     */
    incrementViewCount(filePath, delta = 1) {
        if (!filePath) return 0;
        const normalized = this.normalizePath(filePath);
        if (!normalized) return 0;
        const inc = Math.max(1, Math.floor(Number(delta) || 1));

        let item = this.db.prepare(
            'SELECT id, view_count, media_type FROM media_items WHERE file_path = ? LIMIT 1;'
        ).get(normalized);

        const inferredType = this.inferMediaType(normalized);

        if (!item) {
            const title = path.basename(normalized, path.extname(normalized));
            this.db.prepare(`
                INSERT OR IGNORE INTO media_items (file_path, media_type, title, view_count, updated_at)
                VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP);
            `).run(normalized, inferredType, title, inc);
            try {
                this.recordUsageStat('views', inferredType, inc);
            } catch (_) {}
            item = this.db.prepare('SELECT id, view_count FROM media_items WHERE file_path = ?;').get(normalized);
            return item ? (item.view_count || inc) : inc;
        }

        const resolvedType = item.media_type || inferredType;
        this.db.prepare(`
            UPDATE media_items 
            SET view_count = COALESCE(view_count, 0) + ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?;
        `).run(inc, item.id);
        try {
            this.recordUsageStat('views', resolvedType, inc);
        } catch (_) {}

        const updated = this.db.prepare('SELECT view_count FROM media_items WHERE id = ?;').get(item.id);
        return updated ? (updated.view_count || 0) : ((item.view_count || 0) + inc);
    }

    /**
     * Gets the view count for a media item using its canonical relative path.
     * @param {string} filePath
     * @returns {number}
     */
    getViewCount(filePath) {
        if (!filePath) return 0;
        const normalized = this.normalizePath(filePath);
        if (!normalized) return 0;
        const row = this.db.prepare(
            'SELECT view_count FROM media_items WHERE file_path = ? LIMIT 1;'
        ).get(normalized);
        return row ? (row.view_count || 0) : 0;
    }

    /**
     * Searches media items by filename, by tags, or both ('all').
     * @param {string} query
     * @param {'all'|'filename'|'tags'} mode
     * @returns {{files: Array<string>, dirs: Array<string>}}
     */
    searchMedia(query, mode = 'all') {
        const q = (query || '').trim();
        if (!q) {
            const allClips = this.getItemsByType('clip');
            return { files: allClips, dirs: [] };
        }

        const terms = q.split(/\s+/).filter(Boolean);

        if (mode === 'filename') {
            const clauses = terms.map(() => "(LOWER(m.file_path) LIKE '%' || ? || '%' OR LOWER(m.title) LIKE '%' || ? || '%')");
            const sql = `
                SELECT DISTINCT m.file_path
                FROM media_items m
                WHERE ${clauses.join(' AND ')}
                ORDER BY m.file_path ASC;
            `;
            const params = [];
            terms.forEach(t => {
                const lower = t.toLowerCase();
                params.push(lower, lower);
            });
            const rows = this.db.prepare(sql).all(...params);
            return { files: rows.map(r => r.file_path), dirs: [] };
        } else if (mode === 'tags') {
            return this.fetchByTags(terms, false);
        } else {
            // 'all': Match in filename OR in tags
            const lowerTags = terms.map(t => t.toLowerCase());
            const placeholders = lowerTags.map(() => '?').join(', ');
            const nameClauses = terms.map(() => "(LOWER(m.file_path) LIKE '%' || ? || '%' OR LOWER(m.title) LIKE '%' || ? || '%')");

            const sql = `
                SELECT DISTINCT m.file_path
                FROM media_items m
                LEFT JOIN media_tags mt ON m.id = mt.media_id
                LEFT JOIN tags t ON mt.tag_id = t.id
                WHERE (${nameClauses.join(' AND ')})
                   OR LOWER(t.name) IN (${placeholders})
                ORDER BY m.file_path ASC;
            `;
            const params = [];
            terms.forEach(t => {
                const lower = t.toLowerCase();
                params.push(lower, lower);
            });
            params.push(...lowerTags);
            const rows = this.db.prepare(sql).all(...params);
            return { files: rows.map(r => r.file_path), dirs: [] };
        }
    }

    /**
     * Gets all view counts as a map of filePath -> view_count.
     * @returns {Object.<string, number>}
     */
    getAllViewCounts() {
        const rows = this.db.prepare('SELECT file_path, view_count FROM media_items WHERE view_count > 0;').all();
        const map = {};
        for (const r of rows) {
            map[r.file_path] = r.view_count;
            const basename = path.basename(r.file_path);
            map[basename] = r.view_count;
        }
        return map;
    }

    /**
     * Populates/updates the duration (in seconds) column on media_items by canonical relative path.
     */
    setDuration(filePath, durationSec) {
        const norm = this.normalizePath(filePath);
        const dur = Number(durationSec);
        if (!norm || !Number.isFinite(dur) || dur < 0) return false;
        const cleanDur = Number(dur.toFixed(2));
        const res = this.db.prepare(
            'UPDATE media_items SET duration = ?, updated_at = CURRENT_TIMESTAMP WHERE file_path = ?;'
        ).run(cleanDur, norm);
        return Boolean(res && res.changes > 0);
    }

    getDuration(filePath) {
        const norm = this.normalizePath(filePath);
        if (!norm) return 0;
        const row = this.db.prepare('SELECT duration FROM media_items WHERE file_path = ?;').get(norm);
        return row && Number.isFinite(Number(row.duration)) ? Number(row.duration) : 0;
    }

    getAllDurations() {
        const rows = this.db.prepare('SELECT file_path, duration FROM media_items WHERE duration > 0;').all();
        const map = {};
        for (const r of rows) {
            map[r.file_path] = Number(r.duration) || 0;
        }
        return map;
    }

    /**
     * Persists playback resume position (seconds) for long videos in app_settings (bounded LRU of 500 items).
     */
    setLastPosition(filePath, positionSec) {
        const norm = this.normalizePath(filePath);
        if (!norm) return false;
        const pos = Math.max(0, Number(positionSec) || 0);
        let map = {};
        try {
            const raw = this.getSetting('video_last_positions');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') map = parsed;
            }
        } catch (_) {}

        if (pos < 1) {
            delete map[norm];
        } else {
            // Re-insert for recency order
            delete map[norm];
            map[norm] = Number(pos.toFixed(1));
            const keys = Object.keys(map);
            while (keys.length > 500) {
                const oldest = keys.shift();
                delete map[oldest];
            }
        }
        this.setSetting('video_last_positions', JSON.stringify(map));
        return true;
    }

    getLastPosition(filePath) {
        const norm = this.normalizePath(filePath);
        if (!norm) return 0;
        try {
            const raw = this.getSetting('video_last_positions');
            if (!raw) return 0;
            const parsed = JSON.parse(raw);
            return (parsed && Number.isFinite(Number(parsed[norm]))) ? Number(parsed[norm]) : 0;
        } catch (_) {
            return 0;
        }
    }

    /**
     * Increments the listen count for an audio file (alias of incrementViewCount).
     */
    incrementListenCount(filePath) {
        return this.incrementViewCount(filePath);
    }

    /**
     * Gets the listen count for an audio file (alias of getViewCount).
     */
    getListenCount(filePath) {
        return this.getViewCount(filePath);
    }

    /**
     * Gets all listen counts for audio files.
     */
    getAllListenCounts() {
        const rows = this.db.prepare("SELECT file_path, view_count FROM media_items WHERE media_type = 'soundbite' AND view_count > 0;").all();
        const map = {};
        for (const r of rows) {
            map[r.file_path] = r.view_count;
            const basename = path.basename(r.file_path);
            map[basename] = r.view_count;
        }
        return map;
    }

    /**
     * Retrieves saved audio playlists from database.
     */
    getAudioPlaylists() {
        const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'audio_playlists';").get();
        if (!row || !row.value) return [];
        try {
            return JSON.parse(row.value);
        } catch (e) {
            return [];
        }
    }

    /**
     * Saves audio playlists to database.
     */
    saveAudioPlaylists(playlists) {
        const str = JSON.stringify(playlists || []);
        this.setSetting('audio_playlists', str);
        return true;
    }

    getVideoPlaylists() {
        const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'video_playlists';").get();
        if (!row || !row.value) return [];
        try { return JSON.parse(row.value); } catch (e) { return []; }
    }

    saveVideoPlaylists(playlists) {
        const str = JSON.stringify(playlists || []);
        this.setSetting('video_playlists', str);
        return true;
    }

    getImagePlaylists() {
        const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'image_playlists';").get();
        if (!row || !row.value) return [];
        try { return JSON.parse(row.value); } catch (e) { return []; }
    }

    saveImagePlaylists(playlists) {
        const str = JSON.stringify(playlists || []);
        this.setSetting('image_playlists', str);
        return true;
    }

    /**
     * Gets a complete map of filePath -> [tagNames] for all files of a given mediaType (or all).
     * @param {string} [mediaType] - Optional: 'clip', 'picture', or 'soundbite'
     * @returns {Object.<string, Array<string>>}
     */
    getAllMediaTagsMap(mediaType = null) {
        const cleanType = mediaType ? String(mediaType).trim().toLowerCase() : '';
        const rows = cleanType
            ? this.db.prepare(
                "SELECT m.file_path, m.media_type, GROUP_CONCAT(t.name, ',') as tags FROM media_items m JOIN media_tags mt ON m.id = mt.media_id JOIN tags t ON mt.tag_id = t.id WHERE m.media_type = ? GROUP BY m.id ORDER BY m.id ASC;"
            ).all(cleanType)
            : this.db.prepare(
                "SELECT m.file_path, m.media_type, GROUP_CONCAT(t.name, ',') as tags FROM media_items m JOIN media_tags mt ON m.id = mt.media_id JOIN tags t ON mt.tag_id = t.id GROUP BY m.id ORDER BY m.id ASC;"
            ).all();

        const map = {};
        const basenameCounts = new Map();
        for (const r of rows) {
            const normPath = this.normalizePath(r.file_path || '');
            const base = (normPath.split('/').pop() || path.basename(normPath)).toLowerCase();
            if (base) {
                basenameCounts.set(base, (basenameCounts.get(base) || 0) + 1);
            }
        }

        const addTagsToKey = (key, tagsArr) => {
            if (!key) return;
            if (!map[key]) {
                map[key] = [...tagsArr];
            } else {
                const merged = new Set([...map[key], ...tagsArr]);
                map[key] = Array.from(merged);
            }
        };

        for (const r of rows) {
            const tagList = (r.tags || '').split(',').map(s => s.trim()).filter(Boolean);
            if (tagList.length === 0) continue;
            const rawPath = r.file_path || '';
            const normPath = this.normalizePath(rawPath);
            const basename = normPath.split('/').pop() || path.basename(normPath);

            addTagsToKey(rawPath, tagList);
            addTagsToKey(normPath, tagList);
            // Only add basename alias when unique across the returned set to avoid cross-folder collisions
            if (basename && basenameCounts.get(basename.toLowerCase()) === 1) {
                addTagsToKey(basename, tagList);
                addTagsToKey(basename.toLowerCase(), tagList);
                if (cleanType === 'picture' || /\.(jpg|jpeg|png|gif|webp)$/i.test(basename)) {
                    addTagsToKey('files/pictures/' + basename, tagList);
                }
            }
        }
        return map;
    }

    /**
     * Returns local YYYY-MM-DD date string.
     * @param {Date|number|string} [dateInput]
     * @returns {string}
     */
    getLocalDateString(dateInput = new Date()) {
        const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
        if (isNaN(d.getTime())) {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const day = String(now.getDate()).padStart(2, '0');
            return `${y}-${m}-${day}`;
        }
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    /**
     * Initializes usage_stats_daily table and backfills baseline views and file counts from media_items.
     */
    initUsageStatisticsTable() {
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS usage_stats_daily (
                    stat_date TEXT NOT NULL,
                    category TEXT NOT NULL,
                    sub_key TEXT NOT NULL DEFAULT 'all',
                    value REAL DEFAULT 0,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (stat_date, category, sub_key)
                );
                CREATE INDEX IF NOT EXISTS idx_usage_stats_category_date ON usage_stats_daily(category, stat_date);
            `);

            const today = this.getLocalDateString();

            // Seed historical views from media_items if no views rows exist yet
            const existingViewsRow = this.db.prepare(
                "SELECT COUNT(*) as count FROM usage_stats_daily WHERE category = 'views';"
            ).get();
            if (!existingViewsRow || Number(existingViewsRow.count) === 0) {
                const viewGroups = this.db.prepare(`
                    SELECT
                        COALESCE(SUBSTR(COALESCE(updated_at, created_at), 1, 10), ?) AS stat_date,
                        media_type,
                        SUM(COALESCE(view_count, 0)) AS total_views
                    FROM media_items
                    WHERE COALESCE(view_count, 0) > 0
                    GROUP BY stat_date, media_type;
                `).all(today);
                if (Array.isArray(viewGroups) && viewGroups.length > 0) {
                    const insertSeedStmt = this.db.prepare(`
                        INSERT INTO usage_stats_daily (stat_date, category, sub_key, value, updated_at)
                        VALUES (?, 'views', ?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(stat_date, category, sub_key) DO UPDATE SET
                            value = MAX(COALESCE(usage_stats_daily.value, 0), excluded.value),
                            updated_at = CURRENT_TIMESTAMP;
                    `);
                    this.db.transaction(() => {
                        for (const row of viewGroups) {
                            const dStr = (row.stat_date && /^\d{4}-\d{2}-\d{2}$/.test(row.stat_date)) ? row.stat_date : today;
                            const mType = row.media_type || 'clip';
                            const vCount = Number(row.total_views) || 0;
                            if (vCount > 0) {
                                insertSeedStmt.run(dStr, mType, vCount);
                            }
                        }
                    })();
                }
            }

            // Ensure current file_count snapshots exist for today
            const countsByType = this.db.prepare(`
                SELECT media_type, COUNT(*) as count
                FROM media_items
                GROUP BY media_type;
            `).all();
            const typeMap = { clip: 0, picture: 0, soundbite: 0 };
            if (Array.isArray(countsByType)) {
                for (const r of countsByType) {
                    if (r.media_type && typeMap[r.media_type] !== undefined) {
                        typeMap[r.media_type] = Number(r.count) || 0;
                    }
                }
            }
            for (const [mType, cnt] of Object.entries(typeMap)) {
                this.setDailyStatSnapshot('file_count', mType, cnt, today);
            }
        } catch (e) {
            console.warn('MediaRepository: initUsageStatisticsTable warning:', e);
        }
    }

    /**
     * Increments a daily usage statistic by deltaValue.
     * @param {string} category - 'views' | 'layout_time' | 'effect_time' | 'downloads' | 'extractions'
     * @param {string} [subKey='all']
     * @param {number} [deltaValue=1]
     * @param {string|null} [statDate=null]
     */
    recordUsageStat(category, subKey = 'all', deltaValue = 1, statDate = null) {
        if (!category) return false;
        const delta = Number(deltaValue);
        if (!Number.isFinite(delta) || delta === 0) return false;
        const dateStr = (statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(statDate)))
            ? String(statDate)
            : this.getLocalDateString();
        const cleanCategory = String(category).trim();
        const cleanSubKey = String(subKey || 'all').trim() || 'all';

        this.db.prepare(`
            INSERT INTO usage_stats_daily (stat_date, category, sub_key, value, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(stat_date, category, sub_key) DO UPDATE SET
                value = COALESCE(usage_stats_daily.value, 0) + excluded.value,
                updated_at = CURRENT_TIMESTAMP;
        `).run(dateStr, cleanCategory, cleanSubKey, delta);
        return true;
    }

    /**
     * Sets a daily snapshot value (used for file_count per media type over time).
     * @param {string} category
     * @param {string} [subKey='all']
     * @param {number} [snapshotValue=0]
     * @param {string|null} [statDate=null]
     */
    setDailyStatSnapshot(category, subKey = 'all', snapshotValue = 0, statDate = null) {
        if (!category) return false;
        const val = Number(snapshotValue);
        if (!Number.isFinite(val) || val < 0) return false;
        const dateStr = (statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(statDate)))
            ? String(statDate)
            : this.getLocalDateString();
        const cleanCategory = String(category).trim();
        const cleanSubKey = String(subKey || 'all').trim() || 'all';

        this.db.prepare(`
            INSERT INTO usage_stats_daily (stat_date, category, sub_key, value, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(stat_date, category, sub_key) DO UPDATE SET
                value = excluded.value,
                updated_at = CURRENT_TIMESTAMP;
        `).run(dateStr, cleanCategory, cleanSubKey, val);
        return true;
    }

    /**
     * Records a batch of usage statistic increments or snapshots inside a single transaction.
     * @param {Array<{category: string, subKey?: string, delta?: number, value?: number, mode?: string, statDate?: string}>} entries
     */
    recordUsageBatch(entries = []) {
        if (!Array.isArray(entries) || entries.length === 0) return false;
        const today = this.getLocalDateString();
        const incOps = [];
        const snapOps = [];

        for (const item of entries) {
            if (!item || !item.category) continue;
            const dStr = (item.statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(item.statDate)))
                ? String(item.statDate)
                : today;
            const cat = String(item.category).trim();
            if (!cat) continue;
            const sub = String(item.subKey || 'all').trim() || 'all';
            if (item.mode === 'snapshot') {
                const v = Number(item.value ?? item.delta ?? 0);
                if (Number.isFinite(v) && v >= 0) {
                    snapOps.push([dStr, cat, sub, v]);
                }
            } else {
                const d = Number(item.delta ?? item.value ?? 0);
                if (Number.isFinite(d) && d !== 0) {
                    incOps.push([dStr, cat, sub, d]);
                }
            }
        }

        if (incOps.length === 0 && snapOps.length === 0) return false;

        const incStmt = this.db.prepare(`
            INSERT INTO usage_stats_daily (stat_date, category, sub_key, value, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(stat_date, category, sub_key) DO UPDATE SET
                value = COALESCE(usage_stats_daily.value, 0) + excluded.value,
                updated_at = CURRENT_TIMESTAMP;
        `);
        const snapStmt = this.db.prepare(`
            INSERT INTO usage_stats_daily (stat_date, category, sub_key, value, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(stat_date, category, sub_key) DO UPDATE SET
                value = excluded.value,
                updated_at = CURRENT_TIMESTAMP;
        `);

        this.db.transaction(() => {
            for (const params of incOps) {
                incStmt.run(...params);
            }
            for (const params of snapOps) {
                snapStmt.run(...params);
            }
        })();

        return true;
    }

    /**
     * Backfills historical cumulative file_count snapshots from disk file creation/modification dates
     * and updates today's exact counts per media type in a single batched query.
     * @param {string} [baseRoot=process.cwd()]
     */
    async syncFileCountHistory(baseRoot = process.cwd()) {
        try {
            const rows = this.db.prepare(
                "SELECT file_path, media_type, created_at FROM media_items WHERE media_type IN ('clip', 'picture', 'soundbite');"
            ).all();
            if (!Array.isArray(rows)) return false;

            const today = this.getLocalDateString();
            const currentCounts = { clip: 0, picture: 0, soundbite: 0 };
            const fileDatesByType = { clip: [], picture: [], soundbite: [] };

            await Promise.all(rows.map(async (row) => {
                const mType = row.media_type;
                if (!fileDatesByType[mType]) return;
                currentCounts[mType]++;

                let fileDateStr = null;
                try {
                    const fullPath = path.resolve(baseRoot, this.normalizePath(row.file_path));
                    const st = await fs.promises.stat(fullPath);
                    const ts = (st.birthtimeMs && st.birthtimeMs > 0 && st.birthtimeMs < st.mtimeMs)
                        ? st.birthtimeMs
                        : st.mtimeMs;
                    if (ts && ts > 0) {
                        fileDateStr = this.getLocalDateString(new Date(ts));
                    }
                } catch (_) {}

                if (!fileDateStr && row.created_at) {
                    const sub = String(row.created_at).slice(0, 10);
                    if (/^\d{4}-\d{2}-\d{2}$/.test(sub)) {
                        fileDateStr = sub;
                    }
                }
                fileDatesByType[mType].push(fileDateStr || today);
            }));

            const existingHistoryDays = this.db.prepare(
                "SELECT COUNT(DISTINCT stat_date) as days FROM usage_stats_daily WHERE category = 'file_count';"
            ).get();

            const batchEntries = [];
            if (!existingHistoryDays || Number(existingHistoryDays.days) <= 1) {
                const now = new Date();
                for (let i = 60; i >= 1; i--) {
                    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
                    const dStr = this.getLocalDateString(d);
                    for (const mType of ['clip', 'picture', 'soundbite']) {
                        const cumulative = fileDatesByType[mType].filter(fd => fd <= dStr).length;
                        batchEntries.push({ category: 'file_count', subKey: mType, value: cumulative, mode: 'snapshot', statDate: dStr });
                    }
                }
            }
            for (const mType of ['clip', 'picture', 'soundbite']) {
                batchEntries.push({ category: 'file_count', subKey: mType, value: currentCounts[mType], mode: 'snapshot', statDate: today });
            }
            this.recordUsageBatch(batchEntries);
            return true;
        } catch (e) {
            console.warn('MediaRepository: syncFileCountHistory warning:', e);
            return false;
        }
    }

    /**
     * Retrieves comprehensive usage statistics payload for the Usage Statistics page.
     */
    getUsageStatistics() {
        const today = this.getLocalDateString();
        try {
            // Ensure today's file_count snapshots reflect live media_items
            const countsByType = this.db.prepare(`
                SELECT media_type, COUNT(*) as count
                FROM media_items
                GROUP BY media_type;
            `).all();
            const liveCounts = { clip: 0, picture: 0, soundbite: 0 };
            if (Array.isArray(countsByType)) {
                for (const r of countsByType) {
                    if (r.media_type && liveCounts[r.media_type] !== undefined) {
                        liveCounts[r.media_type] = Number(r.count) || 0;
                    }
                }
            }
            for (const [mType, cnt] of Object.entries(liveCounts)) {
                this.setDailyStatSnapshot('file_count', mType, cnt, today);
            }
        } catch (_) {}

        let dailyRows = [];
        let lifetimeViewsByType = [];
        let topViewedItems = [];

        try {
            dailyRows = this.db.prepare(`
                SELECT stat_date, category, sub_key, value
                FROM usage_stats_daily
                ORDER BY stat_date ASC, category ASC, sub_key ASC;
            `).all() || [];
        } catch (_) {}

        try {
            lifetimeViewsByType = this.db.prepare(`
                SELECT
                    media_type,
                    COUNT(*) AS file_count,
                    COALESCE(SUM(view_count), 0) AS total_views,
                    SUM(CASE WHEN COALESCE(view_count, 0) > 0 THEN 1 ELSE 0 END) AS viewed_files,
                    COALESCE(MAX(view_count), 0) AS max_views
                FROM media_items
                WHERE media_type IN ('clip', 'picture', 'soundbite')
                GROUP BY media_type;
            `).all() || [];
        } catch (_) {}

        try {
            topViewedItems = this.db.prepare(`
                SELECT file_path, media_type, title, COALESCE(view_count, 0) AS view_count
                FROM media_items
                WHERE COALESCE(view_count, 0) > 0
                ORDER BY view_count DESC, file_path ASC
                LIMIT 15;
            `).all() || [];
        } catch (_) {}

        return {
            today,
            dailyRows,
            lifetimeViewsByType,
            topViewedItems,
            generatedAt: new Date().toISOString()
        };
    }

    // ==================== LAYOUT INTERACTION EVENTS (SMART LOOP & FULLSCREEN) ====================

    initLayoutInteractionTable() {
        try {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS layout_interaction_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts_ms INTEGER NOT NULL,
                    event_type TEXT NOT NULL,
                    layout_id TEXT NOT NULL DEFAULT '',
                    cell_index INTEGER NOT NULL DEFAULT 0,
                    cell_region TEXT NOT NULL DEFAULT '',
                    video_path TEXT NOT NULL DEFAULT '',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    duration_sec REAL DEFAULT 0,
                    session_elapsed_sec REAL DEFAULT 0,
                    time_bucket TEXT NOT NULL DEFAULT '',
                    stim_intensity REAL DEFAULT -1,
                    climax_stage TEXT NOT NULL DEFAULT 'off',
                    orchestrator_stage TEXT NOT NULL DEFAULT '',
                    dwell_sec REAL DEFAULT 0,
                    loop_count INTEGER DEFAULT 0,
                    source TEXT NOT NULL DEFAULT 'manual'
                );
                CREATE INDEX IF NOT EXISTS idx_layout_events_ts ON layout_interaction_events(ts_ms DESC);
                CREATE INDEX IF NOT EXISTS idx_layout_events_video ON layout_interaction_events(video_path);
                CREATE INDEX IF NOT EXISTS idx_layout_events_type ON layout_interaction_events(event_type);
            `);
        } catch (e) {
            console.warn('MediaRepository: initLayoutInteractionTable warning:', e);
        }
    }

    recordLayoutInteractionBatch(events = []) {
        if (!Array.isArray(events) || events.length === 0) return 0;
        const insertStmt = this.db.prepare(`
            INSERT INTO layout_interaction_events (
                ts_ms, event_type, layout_id, cell_index, cell_region,
                video_path, tags_json, duration_sec, session_elapsed_sec,
                time_bucket, stim_intensity, climax_stage, orchestrator_stage,
                dwell_sec, loop_count, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        `);

        let inserted = 0;
        this.db.transaction(() => {
            for (const ev of events) {
                if (!ev || !ev.eventType && !ev.event_type) continue;
                const tsMs = Number.isFinite(Number(ev.tsMs ?? ev.ts_ms)) ? Math.round(Number(ev.tsMs ?? ev.ts_ms)) : Date.now();
                const eventType = String(ev.eventType || ev.event_type || '').trim();
                if (!eventType) continue;
                const layoutId = String(ev.layoutId ?? ev.layout_id ?? '').trim();
                const cellIndex = Math.max(0, Math.round(Number(ev.cellIndex ?? ev.cell_index) || 0));
                const cellRegion = String(ev.cellRegion ?? ev.cell_region ?? '').trim();
                const videoPath = this.normalizePath(ev.videoPath ?? ev.video_path ?? '');
                let tagsJson = '[]';
                if (Array.isArray(ev.tags)) {
                    tagsJson = JSON.stringify(ev.tags.map(t => String(t || '').trim().toLowerCase()).filter(Boolean).slice(0, 32));
                } else if (typeof ev.tags_json === 'string' && ev.tags_json.trim()) {
                    tagsJson = ev.tags_json;
                }
                const durationSec = Math.max(0, Number(ev.durationSec ?? ev.duration_sec) || 0);
                const sessionElapsedSec = Math.max(0, Number(ev.sessionElapsedSec ?? ev.session_elapsed_sec) || 0);
                const timeBucket = String(ev.timeBucket ?? ev.time_bucket ?? '').trim();
                const rawStim = ev.stimIntensity ?? ev.stim_intensity;
                const stimIntensity = (rawStim !== undefined && rawStim !== null && Number.isFinite(Number(rawStim))) ? Number(rawStim) : -1;
                const climaxStage = String(ev.climaxStage ?? ev.climax_stage ?? 'off').trim() || 'off';
                const orchestratorStage = String(ev.orchestratorStage ?? ev.orchestrator_stage ?? '').trim();
                const dwellSec = Math.max(0, Number(ev.dwellSec ?? ev.dwell_sec) || 0);
                const loopCount = Math.max(0, Math.round(Number(ev.loopCount ?? ev.loop_count) || 0));
                const source = String(ev.source || 'manual').trim() || 'manual';

                insertStmt.run(
                    tsMs, eventType, layoutId, cellIndex, cellRegion,
                    videoPath, tagsJson, durationSec, sessionElapsedSec,
                    timeBucket, stimIntensity, climaxStage, orchestratorStage,
                    dwellSec, loopCount, source
                );
                inserted++;
            }

            // Trim oldest rows beyond 15,000 when count exceeds 16,000
            const cntRow = this.db.prepare('SELECT COUNT(*) as cnt FROM layout_interaction_events;').get();
            const total = cntRow ? (Number(cntRow.cnt) || 0) : 0;
            if (total > 16000) {
                const toDelete = total - 15000;
                this.db.prepare(`
                    DELETE FROM layout_interaction_events
                    WHERE id IN (
                        SELECT id FROM layout_interaction_events
                        ORDER BY ts_ms ASC, id ASC
                        LIMIT ?
                    );
                `).run(toDelete);
            }
        })();

        return inserted;
    }

    getLayoutInteractions({ limit = 5000, sinceMs = 0 } = {}) {
        const cleanLimit = Math.max(1, Math.min(16000, Math.round(Number(limit) || 5000)));
        const cleanSince = Number.isFinite(Number(sinceMs)) ? Math.max(0, Math.round(Number(sinceMs))) : 0;
        const rows = this.db.prepare(`
            SELECT * FROM (
                SELECT * FROM layout_interaction_events
                WHERE ts_ms >= ?
                ORDER BY ts_ms DESC, id DESC
                LIMIT ?
            ) sub
            ORDER BY ts_ms ASC, id ASC;
        `).all(cleanSince, cleanLimit);

        return rows.map((r) => {
            let tags = [];
            try {
                const parsed = JSON.parse(r.tags_json || '[]');
                if (Array.isArray(parsed)) tags = parsed;
            } catch (_) {}
            return {
                id: r.id,
                tsMs: r.ts_ms,
                eventType: r.event_type,
                layoutId: r.layout_id,
                cellIndex: r.cell_index,
                cellRegion: r.cell_region,
                videoPath: r.video_path,
                tags,
                durationSec: r.duration_sec,
                sessionElapsedSec: r.session_elapsed_sec,
                timeBucket: r.time_bucket,
                stimIntensity: r.stim_intensity,
                climaxStage: r.climax_stage,
                orchestratorStage: r.orchestrator_stage,
                dwellSec: r.dwell_sec,
                loopCount: r.loop_count,
                source: r.source
            };
        });
    }

    clearLayoutInteractions() {
        this.db.prepare('DELETE FROM layout_interaction_events;').run();
        return true;
    }
}
