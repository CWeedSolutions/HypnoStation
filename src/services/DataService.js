/**
 * DataService.js
 * Centralized data access abstraction for HypnoStation frontend.
 * Provides unified, asynchronous media, tag, downloader, extraction, and filesystem management.
 * Supports:
 *   1. Electron IPC (`window.electronAPI`)
 *   2. Direct in-memory / local MediaRepository bridge
 *   3. WebSocket bridge fallback (`window.socket`)
 */

export class DataService {
    _cache = {
        clip: [],
        soundbite: [],
        picture: [],
        tags: [],
        viewCounts: {}
    };
    _pendingViewIncrements = new Map();
    _viewFlushTimer = null;
    _initialized = false;
    _bridge = null;

    constructor(bridgeClient = null) {
        this._bridge = bridgeClient;
    }

    /**
     * Preloads all media categories into synchronous cache before Vue app mounts.
     */
    async preload() {
        try {
            const [clips, sounds, pics] = await Promise.all([
                this.getMedia('clip'),
                this.getMedia('soundbite'),
                this.getMedia('picture')
            ]);
            this._cache.clip = clips;
            this._cache.soundbite = sounds;
            this._cache.picture = pics;
            this._initialized = true;
        } catch (e) {
            console.warn('DataService: Preload warning (using fallback cache):', e);
        }
        return this._cache;
    }

    /**
     * Synchronous cache getter for instantaneous component data() initialization.
     */
    getCachedMedia(type) {
        const key = this._normalizeType(type);
        return this._cache[key] ? [...this._cache[key]] : [];
    }

    /**
     * Asynchronously fetches media items by category.
     * @param {'clip'|'soundbite'|'picture'|'files'} type
     */
    async getMedia(type) {
        const normType = this._normalizeType(type);

        // 1. Electron IPC
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getItemsByType) {
            const items = await window.electronAPI.getItemsByType(normType);
            this._cache[normType] = items || [];
            return this._cache[normType];
        }

        // 2. Local MediaRepository in Node / WebWorker
        if (typeof window !== 'undefined' && window.mediaRepository) {
            const items = window.mediaRepository.getItemsByType(normType);
            this._cache[normType] = items || [];
            return this._cache[normType];
        }

        // 3. Fallback to cached or empty
        return this._cache[normType] || [];
    }

    /**
     * Seal-Inspired Downloader & Video Processing Methods
     */
    async checkDownloaderTools() {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.checkDownloaderTools === 'function') {
            return await window.electronAPI.checkDownloaderTools();
        }
        return {
            ytDlp: { available: false, version: '' },
            ffmpeg: { available: false, version: '' }
        };
    }

    async fetchVideoMetadata(url) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.fetchVideoMetadata === 'function') {
            return await window.electronAPI.fetchVideoMetadata(url);
        }
        return { success: false, error: 'yt-dlp metadata lookup requires the desktop runtime.' };
    }

    async startVideoDownload(payload) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.startVideoDownload === 'function') {
            const res = await window.electronAPI.startVideoDownload(payload);
            if (res && res.success) {
                await this.getMedia('clip');
                await this.getMedia('soundbite');
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'clip', files: res.files || [] } }));
                }
            }
            return res;
        }
        return { success: false, error: 'yt-dlp downloading requires the desktop runtime.' };
    }

    async cancelVideoDownload(jobId) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.cancelVideoDownload === 'function') {
            return await window.electronAPI.cancelVideoDownload(jobId);
        }
        return false;
    }

    async cutAndCombineVideoClips(payload) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.cutAndCombineVideoClips === 'function') {
            const res = await window.electronAPI.cutAndCombineVideoClips(payload);
            if (res && res.success) {
                const files = Array.isArray(res.files) ? res.files : [];
                for (const fp of files) {
                    if (fp && !this._cache.clip.includes(fp)) {
                        this._cache.clip.push(fp);
                    }
                }
                await this.getMedia('clip');
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'clip', files } }));
                }
            }
            return res;
        }
        // Fallback for non-Electron test environments
        if (payload && payload.videoPath && Array.isArray(payload.clips) && payload.clips.length > 0) {
            const files = [];
            const combinedFiles = [];
            const groups = new Map();
            const baseStem = String(payload.customTitle || payload.videoPath).split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || 'clip';
            payload.clips.forEach((c, idx) => {
                if (!c || (!c.startTime && !c.endTime)) return;
                const safeName = String(c.name || `${baseStem}_clip_${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
                const fp = `files/clips/${safeName}.mp4`;
                const grp = String(c.group || '').trim();
                if (grp) {
                    if (!groups.has(grp)) groups.set(grp, []);
                    groups.get(grp).push({ fp, name: safeName });
                }
                if (!grp || payload.keepIndividualGroupedClips) {
                    files.push(fp);
                }
            });
            if (payload.recombineGroups !== false) {
                for (const [grp, grpList] of groups.entries()) {
                    if (grpList.length >= 2) {
                        const firstClipName = grpList[0].name || `${baseStem}_${grp.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                        const combFp = `files/clips/${firstClipName}.mp4`;
                        combinedFiles.push(combFp);
                        files.push(combFp);
                    } else if (grpList.length === 1 && !files.includes(grpList[0].fp)) {
                        files.push(grpList[0].fp);
                    }
                }
            }
            for (const f of files) {
                if (!this._cache.clip.includes(f)) this._cache.clip.push(f);
            }
            this._recordLocalUsageEntry('extractions', 'clip', Math.max(1, files.length));
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'clip', files } }));
            }
            return { success: true, files, combinedFiles };
        }
        return { success: false, error: 'Cutting video clips requires a valid video path and at least one clip range.' };
    }

    async extractSoundbite(payload) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.extractSoundbite === 'function') {
            const res = await window.electronAPI.extractSoundbite(payload);
            if (res && res.success && res.filePath) {
                if (!this._cache.soundbite.includes(res.filePath)) {
                    this._cache.soundbite.push(res.filePath);
                }
                await this.getMedia('soundbite');
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'soundbite', filePath: res.filePath } }));
                }
            }
            return res;
        }
        if (payload && payload.videoPath && payload.startTime !== undefined && payload.endTime !== undefined) {
            const safeName = String(payload.outputName || 'extracted_audio').trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'extracted_audio';
            const filePath = `files/soundbites/${safeName}.mp3`;
            if (!this._cache.soundbite.includes(filePath)) {
                this._cache.soundbite.push(filePath);
            }
            this._recordLocalUsageEntry('extractions', 'soundbite', 1);
            return { success: true, filePath, fileName: `${safeName}.mp3` };
        }
        return { success: false, error: 'Audio extraction requires valid video path and timestamps.' };
    }

    async ensurePlayableVideo(payload) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.ensurePlayableVideo === 'function') {
            return await window.electronAPI.ensurePlayableVideo(payload);
        }
        return { success: false, error: 'Video transcoding requires the Electron desktop runtime.' };
    }

    async readVideoBuffer(videoPath) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.readVideoBuffer === 'function') {
            return await window.electronAPI.readVideoBuffer(videoPath);
        }
        return { success: false, error: 'IPC video buffer requires the Electron desktop runtime.' };
    }

    async extractFrameImage(payload) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.extractFrameImage === 'function') {
            const res = await window.electronAPI.extractFrameImage(payload);
            if (res && res.success && res.filePath) {
                if (!this._cache.picture.includes(res.filePath)) {
                    this._cache.picture.push(res.filePath);
                }
                await this.getMedia('picture');
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'picture', filePath: res.filePath } }));
                }
            }
            return res;
        }
        if (payload && payload.videoPath && payload.timestamp !== undefined) {
            const safeName = String(payload.outputName || 'extracted_frame').trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'extracted_frame';
            const filePath = `files/pictures/${safeName}.png`;
            if (!this._cache.picture.includes(filePath)) {
                this._cache.picture.push(filePath);
            }
            this._recordLocalUsageEntry('extractions', 'picture', 1);
            return { success: true, filePath, fileName: `${safeName}.png` };
        }
        return { success: false, error: 'Frame extraction requires a valid video path and timestamp.' };
    }

    _inferMediaRoot(filePath) {
        const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (norm.startsWith('files/pictures')) return 'files/pictures';
        if (norm.startsWith('files/soundbites')) return 'files/soundbites';
        if (norm.startsWith('files/clips')) return 'files/clips';
        if (/\.(jpg|jpeg|png|gif|webp)$/i.test(norm)) return 'files/pictures';
        if (/\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(norm)) return 'files/soundbites';
        return 'files/clips';
    }

    _normalizeMediaPath(rawPath) {
        const norm = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (!norm) return '';
        if (norm.startsWith('files/')) return norm;
        const root = this._inferMediaRoot(norm);
        return `${root}/${norm}`;
    }

    async _updateAllPlaylistsForPathChange(oldRelPath, newRelPath = null, isFolder = false) {
        const normOld = String(oldRelPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const normNew = newRelPath ? String(newRelPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : null;
        if (!normOld) return;
        const oldPrefix = normOld + '/';

        const replaceList = (arr) => {
            if (!Array.isArray(arr)) return { changed: false, next: [] };
            let changed = false;
            const next = [];
            for (const item of arr) {
                const normItem = String(item || '').replace(/\\/g, '/').replace(/^\/+/, '');
                if (normItem === normOld || item === oldRelPath) {
                    changed = true;
                    if (normNew && !next.includes(normNew)) next.push(normNew);
                } else if (isFolder && normItem.startsWith(oldPrefix)) {
                    changed = true;
                    if (normNew) {
                        const updated = normNew + '/' + normItem.slice(oldPrefix.length);
                        if (!next.includes(updated)) next.push(updated);
                    }
                } else {
                    next.push(item);
                }
            }
            return { changed, next };
        };

        try {
            const vpls = await this.getVideoPlaylists();
            let vChanged = false;
            for (const pl of vpls) {
                if (Array.isArray(pl.videos)) {
                    const r = replaceList(pl.videos);
                    if (r.changed) { pl.videos = r.next; vChanged = true; }
                }
            }
            if (vChanged) await this.saveVideoPlaylists(vpls);
        } catch (e) {}

        try {
            const ipls = await this.getImagePlaylists();
            let iChanged = false;
            for (const pl of ipls) {
                if (Array.isArray(pl.images)) {
                    const r = replaceList(pl.images);
                    if (r.changed) { pl.images = r.next; iChanged = true; }
                }
            }
            if (iChanged) await this.saveImagePlaylists(ipls);
        } catch (e) {}

        try {
            const apls = await this.getAudioPlaylists();
            let aChanged = false;
            for (const pl of apls) {
                if (Array.isArray(pl.sounds)) {
                    const r = replaceList(pl.sounds);
                    if (r.changed) { pl.sounds = r.next; aChanged = true; }
                }
            }
            if (aChanged) await this.saveAudioPlaylists(apls);
        } catch (e) {}
    }

    /**
     * Filesystem Context Menu Operations: Rename, Move, Delete, List Folders
     * Always constructs a complete relative destination path (preserving folder & extension)
     * so both modern and legacy Electron IPC `media:renameItem(oldPath, newPath)` handlers
     * keep the file inside its proper media folder!
     */
    async createFolder(parentDir = 'files/clips', folderName = '') {
        const cleanParent = String(parentDir || 'files/clips').trim().replace(/\\/g, '/').replace(/^[\/]+|[\/]+$/g, '') || 'files/clips';
        const cleanName = String(folderName || '')
            .trim()
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .replace(/^_+|_+$/g, '');
        if (!cleanName) {
            return { success: false, error: 'Please enter a valid folder name.' };
        }
        const computedFolderRel = cleanParent + '/' + cleanName;
        let res = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.createFolder === 'function') {
            try {
                res = await window.electronAPI.createFolder(cleanParent, cleanName);
            } catch (e) {
                res = null;
            }
        }
        const isSuccess = res ? Boolean(res.success !== false) : true;
        const finalFolderPath = (res && res.folderPath) ? res.folderPath : computedFolderRel;
        if (isSuccess) {
            this._rememberKnownFolder(finalFolderPath);
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', {
                    detail: { action: 'create-folder', folderPath: finalFolderPath }
                }));
            }
        }
        return {
            success: isSuccess,
            folderPath: finalFolderPath,
            newPath: finalFolderPath,
            folderName: cleanName,
            error: (res && res.error) ? res.error : undefined
        };
    }

    async renameItem(oldPath, newNameOrPath, isFolder = false) {
        if (!oldPath || !newNameOrPath) {
            return { success: false, error: 'Missing path or new name.' };
        }

        const oldNorm = this._normalizeMediaPath(oldPath).replace(/\/+$/, '');
        const lastSlash = oldNorm.lastIndexOf('/');
        const oldDir = lastSlash !== -1 ? oldNorm.slice(0, lastSlash) : this._inferMediaRoot(oldNorm);
        const oldBase = lastSlash !== -1 ? oldNorm.slice(lastSlash + 1) : oldNorm;
        const dotIdx = isFolder ? -1 : oldBase.lastIndexOf('.');
        const oldExt = (!isFolder && dotIdx > 0) ? oldBase.slice(dotIdx) : '';
        const treatAsFolder = Boolean(isFolder || !oldExt);

        let rawNew = String(newNameOrPath).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        let computedNewRel = '';

        if (!rawNew.includes('/')) {
            let stem = rawNew;
            if (!treatAsFolder) {
                const knownMediaExtRe = /\.(mp4|webm|mkv|mov|avi|m4v|ogv|jpg|jpeg|png|gif|webp|bmp|svg|mp3|m4a|wav|ogg|flac|aac)$/i;
                if (oldExt && stem.toLowerCase().endsWith(oldExt.toLowerCase())) {
                    stem = stem.slice(0, -oldExt.length);
                } else if (knownMediaExtRe.test(stem)) {
                    stem = stem.slice(0, stem.lastIndexOf('.'));
                }
            }
            const cleanStem = stem
                .trim()
                .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
                .replace(/\s+/g, '_')
                .replace(/_+/g, '_')
                .replace(/^_+|_+$/g, '') || (treatAsFolder ? 'renamed_folder' : 'renamed_media');
            computedNewRel = oldDir + '/' + cleanStem + (treatAsFolder ? '' : oldExt);
        } else {
            computedNewRel = this._normalizeMediaPath(rawNew).replace(/\/+$/, '');
            if (!treatAsFolder && oldExt && !/\.[a-z0-9]{2,5}$/i.test(computedNewRel)) {
                computedNewRel += oldExt;
            }
        }

        if (computedNewRel === oldNorm) {
            return {
                success: true,
                isDirectory: treatAsFolder,
                oldPath: oldNorm,
                newPath: oldNorm,
                fileName: oldBase
            };
        }

        let res = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.renameItem === 'function') {
            res = await window.electronAPI.renameItem(oldNorm, computedNewRel);
        } else if (typeof window !== 'undefined' && window.mediaRepository) {
            if (treatAsFolder && typeof window.mediaRepository.renameFolderPrefix === 'function') {
                window.mediaRepository.renameFolderPrefix(oldNorm, computedNewRel);
                res = { success: true, isDirectory: true, oldPath: oldNorm, newPath: computedNewRel };
            } else if (typeof window.mediaRepository.renameItem === 'function') {
                const ok = window.mediaRepository.renameItem(oldNorm, computedNewRel);
                res = { success: Boolean(ok), oldPath: oldNorm, newPath: computedNewRel };
            }
        }
        if (!res) {
            res = { success: true, isDirectory: treatAsFolder, oldPath: oldNorm, newPath: computedNewRel };
        }

        const isSuccess = (typeof res === 'object' && res !== null) ? Boolean(res.success !== false) : Boolean(res);
        const finalNewPath = ((res && typeof res === 'object' && res.newPath) ? res.newPath : computedNewRel).replace(/\/+$/, '');
        const finalFileName = finalNewPath.split('/').pop();

        if (isSuccess) {
            if (treatAsFolder) {
                this._renameKnownFolderPrefix(oldNorm, finalNewPath);
                const oldPrefix = oldNorm + '/';
                for (const key of ['clip', 'picture', 'soundbite']) {
                    if (Array.isArray(this._cache[key])) {
                        this._cache[key] = this._cache[key].map(f => {
                            const normF = this._normalizeMediaPath(f);
                            if (normF.startsWith(oldPrefix)) {
                                return finalNewPath + '/' + normF.slice(oldPrefix.length);
                            }
                            return f;
                        });
                    }
                }
            } else {
                for (const key of ['clip', 'picture', 'soundbite']) {
                    if (Array.isArray(this._cache[key])) {
                        this._cache[key] = this._cache[key].map(f => {
                            const normF = this._normalizeMediaPath(f);
                            return (f === oldPath || normF === oldNorm) ? finalNewPath : f;
                        });
                    }
                }
                if (this._cache.viewCounts && this._cache.viewCounts[oldNorm] !== undefined) {
                    this._cache.viewCounts[finalNewPath] = this._cache.viewCounts[oldNorm];
                    this._cache.viewCounts[finalFileName] = this._cache.viewCounts[oldNorm];
                }
            }

            await this._updateAllPlaylistsForPathChange(oldNorm, finalNewPath, treatAsFolder);
            await Promise.all([this.getMedia('clip'), this.getMedia('picture'), this.getMedia('soundbite')]).catch(() => {});

            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', {
                    detail: { action: 'rename', isDirectory: treatAsFolder, oldPath: oldNorm, newPath: finalNewPath }
                }));
            }
        }

        return {
            success: isSuccess,
            isDirectory: treatAsFolder,
            oldPath: oldNorm,
            newPath: finalNewPath,
            fileName: finalFileName,
            error: (res && typeof res === 'object' && res.error) ? res.error : undefined
        };
    }

    async moveItem(filePath, targetDir, isFolder = false) {
        if (!filePath || !targetDir) {
            return { success: false, error: 'Missing source item or destination folder.' };
        }

        const oldNorm = this._normalizeMediaPath(filePath).replace(/\/+$/, '');
        const fileName = oldNorm.split('/').pop();
        const dotIdx = isFolder ? -1 : fileName.lastIndexOf('.');
        const treatAsFolder = Boolean(isFolder || dotIdx <= 0);
        const rootPrefix = this._inferMediaRoot(oldNorm);

        let cleanTargetDir = String(targetDir)
            .trim()
            .replace(/\\/g, '/')
            .replace(/^[\/]+|[\/]+$/g, '');

        if (!cleanTargetDir || cleanTargetDir === 'files') {
            cleanTargetDir = rootPrefix;
        } else if (!cleanTargetDir.startsWith('files/')) {
            cleanTargetDir = rootPrefix + '/' + cleanTargetDir;
        }

        if (treatAsFolder) {
            const lowerOld = oldNorm.toLowerCase();
            const lowerTarget = cleanTargetDir.toLowerCase();
            if (lowerTarget === lowerOld || lowerTarget.startsWith(lowerOld + '/')) {
                return { success: false, error: 'Cannot move a folder into itself.' };
            }
        }

        const computedNewRel = cleanTargetDir + '/' + fileName;
        if (computedNewRel.toLowerCase() === oldNorm.toLowerCase()) {
            return {
                success: true,
                isDirectory: treatAsFolder,
                oldPath: oldNorm,
                newPath: oldNorm,
                targetDir: cleanTargetDir,
                fileName
            };
        }

        let res = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.moveItem === 'function') {
            try {
                res = await window.electronAPI.moveItem(oldNorm, cleanTargetDir);
            } catch (err) {
                res = null;
            }
        }

        if ((!res || res.success === false) && typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.renameItem === 'function') {
            try {
                const renameRes = await window.electronAPI.renameItem(oldNorm, computedNewRel);
                const ok = (typeof renameRes === 'object' && renameRes !== null) ? Boolean(renameRes.success !== false) : Boolean(renameRes);
                if (ok) {
                    res = {
                        success: true,
                        isDirectory: treatAsFolder,
                        oldPath: oldNorm,
                        newPath: (renameRes && renameRes.newPath) ? renameRes.newPath : computedNewRel,
                        targetDir: cleanTargetDir,
                        fileName
                    };
                }
            } catch (e) {}
        }

        if (!res) {
            if (typeof window !== 'undefined' && window.mediaRepository) {
                if (treatAsFolder && typeof window.mediaRepository.renameFolderPrefix === 'function') {
                    window.mediaRepository.renameFolderPrefix(oldNorm, computedNewRel);
                } else if (typeof window.mediaRepository.renameItem === 'function') {
                    window.mediaRepository.renameItem(oldNorm, computedNewRel);
                }
            }
            res = {
                success: true,
                isDirectory: treatAsFolder,
                oldPath: oldNorm,
                newPath: computedNewRel,
                targetDir: cleanTargetDir,
                fileName
            };
        }

        const isSuccess = (typeof res === 'object' && res !== null) ? Boolean(res.success !== false) : Boolean(res);
        const finalNewPath = ((res && typeof res === 'object' && res.newPath) ? res.newPath : computedNewRel).replace(/\/+$/, '');

        if (isSuccess) {
            this._rememberKnownFolder(cleanTargetDir);
            if (treatAsFolder) {
                this._renameKnownFolderPrefix(oldNorm, finalNewPath);
                this._rememberKnownFolder(finalNewPath);
                const oldPrefix = oldNorm + '/';
                for (const key of ['clip', 'picture', 'soundbite']) {
                    if (Array.isArray(this._cache[key])) {
                        this._cache[key] = this._cache[key].map(f => {
                            const normF = this._normalizeMediaPath(f);
                            if (normF.startsWith(oldPrefix)) {
                                return finalNewPath + '/' + normF.slice(oldPrefix.length);
                            }
                            return f;
                        });
                    }
                }
            } else {
                for (const key of ['clip', 'picture', 'soundbite']) {
                    if (Array.isArray(this._cache[key])) {
                        this._cache[key] = this._cache[key].map(f => {
                            const normF = this._normalizeMediaPath(f);
                            return (f === filePath || normF === oldNorm) ? finalNewPath : f;
                        });
                    }
                }
            }
            await this._updateAllPlaylistsForPathChange(oldNorm, finalNewPath, treatAsFolder);
            await Promise.all([this.getMedia('clip'), this.getMedia('picture'), this.getMedia('soundbite')]).catch(() => {});
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', {
                    detail: { action: 'move', isDirectory: treatAsFolder, oldPath: oldNorm, newPath: finalNewPath, targetDir: cleanTargetDir }
                }));
            }
        }

        return {
            success: isSuccess,
            isDirectory: treatAsFolder,
            oldPath: oldNorm,
            newPath: finalNewPath,
            targetDir: cleanTargetDir,
            fileName: finalNewPath.split('/').pop(),
            error: (res && typeof res === 'object' && res.error) ? res.error : undefined
        };
    }

    async deleteItem(filePath, isFolder = false) {
        if (!filePath) return { success: false, error: 'Missing path.' };
        const normPath = this._normalizeMediaPath(filePath).replace(/\/+$/, '');
        const dotIdx = isFolder ? -1 : normPath.split('/').pop().lastIndexOf('.');
        const treatAsFolder = Boolean(isFolder || dotIdx <= 0);
        let res = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.deleteItem === 'function') {
            res = await window.electronAPI.deleteItem(normPath);
        } else if (typeof window !== 'undefined' && window.mediaRepository) {
            if (treatAsFolder && typeof window.mediaRepository.deleteFolderPrefix === 'function') {
                const count = window.mediaRepository.deleteFolderPrefix(normPath);
                res = { success: true, isDirectory: true, deleted: count, deletedPath: normPath };
            } else if (typeof window.mediaRepository.deleteItem === 'function') {
                const ok = window.mediaRepository.deleteItem(normPath);
                res = { success: Boolean(ok), deletedPath: normPath };
            }
        }
        if (!res) {
            res = { success: true, isDirectory: treatAsFolder, deletedPath: normPath };
        }

        const isSuccess = (typeof res === 'object' && res !== null) ? Boolean(res.success !== false) : Boolean(res);
        if (isSuccess) {
            const prefix = normPath + '/';
            if (treatAsFolder) {
                this._removeKnownFolderPrefix(normPath);
            }
            for (const key of ['clip', 'picture', 'soundbite']) {
                if (Array.isArray(this._cache[key])) {
                    this._cache[key] = this._cache[key].filter(f => {
                        const normF = this._normalizeMediaPath(f);
                        if (f === filePath || normF === normPath) return false;
                        if (treatAsFolder && normF.startsWith(prefix)) return false;
                        return true;
                    });
                }
            }
            await this._updateAllPlaylistsForPathChange(normPath, null, treatAsFolder);
            await Promise.all([this.getMedia('clip'), this.getMedia('picture'), this.getMedia('soundbite')]).catch(() => {});
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { action: 'delete', isDirectory: treatAsFolder, deletedPath: normPath } }));
            }
        }
        return (typeof res === 'object' && res !== null) ? res : { success: isSuccess, isDirectory: treatAsFolder, deletedPath: normPath };
    }

    _rememberKnownFolder(folderPath) {
        if (!folderPath || typeof localStorage === 'undefined') return;
        try {
            const clean = String(folderPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            if (!clean) return;
            const raw = localStorage.getItem('hypnostation_known_folders');
            const list = raw ? JSON.parse(raw) : [];
            if (Array.isArray(list) && !list.includes(clean)) {
                list.push(clean);
                localStorage.setItem('hypnostation_known_folders', JSON.stringify(list));
            }
        } catch (e) {}
    }

    _renameKnownFolderPrefix(oldPath, newPath) {
        if (!oldPath || !newPath || typeof localStorage === 'undefined') return;
        try {
            const normOld = String(oldPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const normNew = String(newPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const prefix = normOld + '/';
            const raw = localStorage.getItem('hypnostation_known_folders');
            const list = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(list)) return;
            const updated = list.map(d => {
                const normD = String(d || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (normD === normOld) return normNew;
                if (normD.startsWith(prefix)) return normNew + '/' + normD.slice(prefix.length);
                return normD;
            });
            if (!updated.includes(normNew)) updated.push(normNew);
            localStorage.setItem('hypnostation_known_folders', JSON.stringify(Array.from(new Set(updated))));
        } catch (e) {}
    }

    _removeKnownFolderPrefix(folderPath) {
        if (!folderPath || typeof localStorage === 'undefined') return;
        try {
            const norm = String(folderPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const prefix = norm + '/';
            const raw = localStorage.getItem('hypnostation_known_folders');
            const list = raw ? JSON.parse(raw) : [];
            if (!Array.isArray(list)) return;
            const filtered = list.filter(d => {
                const normD = String(d || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                return normD !== norm && !normD.startsWith(prefix);
            });
            localStorage.setItem('hypnostation_known_folders', JSON.stringify(filtered));
        } catch (e) {}
    }

    async listFolders(baseDir = 'files/clips', directOnly = true) {
        const cleanBase = String(baseDir || 'files/clips').replace(/\\/g, '/').replace(/^[\/]+|[\/]+$/g, '');
        const cleanBaseLower = cleanBase.toLowerCase();
        const folderSet = new Set();

        const addFolderCandidate = (rawPath) => {
            const norm = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            if (!norm) return;
            const normLower = norm.toLowerCase();
            if (normLower.startsWith(cleanBaseLower + '/')) {
                const rel = norm.slice(cleanBase.length + 1);
                if (!rel) return;
                if (directOnly) {
                    const firstSeg = rel.split('/')[0];
                    if (firstSeg && !firstSeg.startsWith('.')) {
                        folderSet.add(cleanBase + '/' + firstSeg);
                    }
                } else {
                    folderSet.add(norm);
                }
            }
        };

        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.buildPage === 'function') {
            try {
                const page = await window.electronAPI.buildPage(cleanBase);
                if (page && Array.isArray(page.dirs)) {
                    page.dirs.forEach(addFolderCandidate);
                }
            } catch (e) {}
        }

        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.listFolders === 'function') {
            try {
                const folders = await window.electronAPI.listFolders(cleanBase, directOnly);
                if (Array.isArray(folders)) {
                    folders.forEach(addFolderCandidate);
                }
            } catch (e) {}
        }

        const allItems = [
            ...(this._cache.clip || []),
            ...(this._cache.picture || []),
            ...(this._cache.soundbite || [])
        ];
        for (const item of allItems) {
            const norm = String(item || '').replace(/\\/g, '/').replace(/^\/+/, '');
            if (norm.toLowerCase().startsWith(cleanBaseLower + '/')) {
                const lastSlash = norm.lastIndexOf('/');
                if (lastSlash > cleanBase.length) {
                    addFolderCandidate(norm.slice(0, lastSlash));
                }
            }
        }

        if (typeof localStorage !== 'undefined') {
            try {
                const raw = localStorage.getItem('hypnostation_known_folders');
                const saved = raw ? JSON.parse(raw) : [];
                if (Array.isArray(saved)) {
                    saved.forEach(addFolderCandidate);
                }
            } catch (e) {}
        }

        return Array.from(folderSet);
    }

    /**
     * Gets tags for a specific file.
     */
    async getTags(filePath) {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getTags) {
            return await window.electronAPI.getTags(filePath);
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            return window.mediaRepository.getTags(filePath);
        }
        if (this._bridge) {
            return await this._bridge.request('F_TAGS', { path: filePath }, 'F_TAGS_R', 'tags');
        }
        return [];
    }

    /**
     * Assigns a tag to a file.
     */
    async setTag(filePath, tag) {
        let result = false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.setTag) {
            result = await window.electronAPI.setTag(filePath, tag);
        } else if (typeof window !== 'undefined' && window.mediaRepository) {
            result = window.mediaRepository.setTag(filePath, tag);
        } else if (this._bridge) {
            this._bridge.send(JSON.stringify({ arg: 'S_TAG', path: filePath, tag }));
            result = true;
        }
        if (result && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            try {
                window.dispatchEvent(new CustomEvent('hypnostation-tags-updated', { detail: { action: 'set', filePath, tag } }));
            } catch (_) {}
        }
        return result;
    }

    /**
     * Removes a tag from a file.
     */
    async removeTag(filePath, tag) {
        let result = false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.removeTag) {
            result = await window.electronAPI.removeTag(filePath, tag);
        } else if (typeof window !== 'undefined' && window.mediaRepository) {
            result = window.mediaRepository.removeTag(filePath, tag);
        } else if (this._bridge) {
            this._bridge.send(JSON.stringify({ arg: 'R_TAG', path: filePath, tag }));
            result = true;
        }
        if (result && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            try {
                window.dispatchEvent(new CustomEvent('hypnostation-tags-updated', { detail: { action: 'remove', filePath, tag } }));
            } catch (_) {}
        }
        return result;
    }

    /**
     * Gets all distinct tags in the library.
     */
    async getAllTags() {
        let raw = [];
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.getAllTags === 'function') {
            raw = (await window.electronAPI.getAllTags()) || [];
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAllTags === 'function') {
            raw = window.mediaRepository.getAllTags() || [];
        }
        if (!Array.isArray(raw)) return [];
        return raw
            .map(t => (typeof t === 'object' && t !== null ? String(t.name || '').trim() : String(t || '').trim()))
            .filter(Boolean);
    }

    async fetchByTags(tags = [], matchAll = false) {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.fetchByTags) {
            return await window.electronAPI.fetchByTags(tags, matchAll);
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            return window.mediaRepository.fetchByTags(tags, matchAll);
        }
        if (this._bridge) {
            const raw = await this._bridge.request('FB_TAGS', { tags }, 'FB_TAGS_R', 'files');
            const list = Array.isArray(raw) ? raw : [];
            const picExts = /\.(jpg|jpeg|png|gif|webp|bmp|svg)$/i;
            const clipExts = /\.(mp4|webm|mkv|mov|avi)$/i;
            return {
                files: list,
                clips: list.filter(f => clipExts.test(String(f || ''))),
                pictures: list.filter(f => picExts.test(String(f || ''))),
                dirs: []
            };
        }
        return { files: [], clips: [], pictures: [], dirs: [] };
    }

    /**
     * Lists directory files and subdirectories across files/clips, files/pictures, and files/soundbites.
     */
    async buildPage(dirPath = '') {
        const norm = (dirPath || 'files/clips').replace(/^[/\\]+/, '').replace(/\\/g, '/').replace(/\/+$/, '');
        const lower = norm.toLowerCase();
        const mediaType = lower.startsWith('files/pictures') ? 'picture' : (lower.startsWith('files/soundbites') ? 'soundbite' : 'clip');

        const mergeKnownDirectDirs = (pageObj) => {
            const outFiles = Array.isArray(pageObj?.files) ? [...pageObj.files] : [];
            const dirSet = new Set(Array.isArray(pageObj?.dirs) ? pageObj.dirs.map(d => String(d || '').replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean) : []);
            if (typeof localStorage !== 'undefined') {
                try {
                    const raw = localStorage.getItem('hypnostation_known_folders');
                    const saved = raw ? JSON.parse(raw) : [];
                    if (Array.isArray(saved)) {
                        for (const d of saved) {
                            const normD = String(d || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                            if (normD.toLowerCase().startsWith(lower + '/')) {
                                const rel = normD.slice(norm.length + 1);
                                if (rel) {
                                    const firstSeg = rel.split('/')[0];
                                    if (firstSeg && !firstSeg.startsWith('.')) {
                                        dirSet.add(norm + '/' + firstSeg);
                                    }
                                }
                            }
                        }
                    }
                } catch (e) {}
            }
            return { files: outFiles, dirs: Array.from(dirSet) };
        };

        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.buildPage) {
            const res = await window.electronAPI.buildPage(norm);
            if (res && (Array.isArray(res.files) || Array.isArray(res.dirs))) {
                // If legacy main.js buildPage only scanned video extensions for pictures/soundbites, supplement from cached media
                if ((mediaType === 'picture' || mediaType === 'soundbite') && (!res.files || res.files.length === 0)) {
                    const pool = this.getCachedMedia(mediaType) || [];
                    const prefix = norm + '/';
                    const directFiles = [];
                    const subDirs = new Set(res.dirs || []);
                    for (const item of pool) {
                        const normItem = this._normalizeMediaPath(item);
                        if (normItem.toLowerCase().startsWith(prefix.toLowerCase())) {
                            const rest = normItem.slice(prefix.length);
                            const slashIdx = rest.indexOf('/');
                            if (slashIdx === -1) {
                                directFiles.push(normItem);
                            } else {
                                subDirs.add(norm + '/' + rest.slice(0, slashIdx));
                            }
                        }
                    }
                    return mergeKnownDirectDirs({ files: directFiles, dirs: Array.from(subDirs) });
                }
                return mergeKnownDirectDirs(res);
            }
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            const res = window.mediaRepository.buildPage(norm);
            if (res && ((res.files && res.files.length > 0) || (res.dirs && res.dirs.length > 0))) {
                return mergeKnownDirectDirs(res);
            }
        }
        if (this._bridge && mediaType === 'clip') {
            const res = await this._bridge.request('FCHANGE', { path: norm }, 'FCHANGE_R', 'page');
            if (res && ((res.files && res.files.length > 0) || (res.dirs && res.dirs.length > 0))) {
                return mergeKnownDirectDirs(res);
            }
        }

        const cached = this.getCachedMedia(mediaType) || [];
        const prefix = norm + '/';
        const files = [];
        const subdirs = new Set();
        for (const item of cached) {
            const normItem = this._normalizeMediaPath(item);
            if (normItem.toLowerCase().startsWith(prefix.toLowerCase())) {
                const rest = normItem.slice(prefix.length);
                const slashIdx = rest.indexOf('/');
                if (slashIdx === -1) {
                    files.push(normItem);
                } else {
                    subdirs.add(norm + '/' + rest.slice(0, slashIdx));
                }
            }
        }
        return mergeKnownDirectDirs({ files, dirs: Array.from(subdirs) });
    }

    async incrementViewCount(filePath) {
        if (!filePath) return 0;
        const current = Number(this._cache.viewCounts[filePath] || 0) + 1;
        this._cache.viewCounts[filePath] = current;

        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.incrementViewCount) {
            const queued = (this._pendingViewIncrements.get(filePath) || 0) + 1;
            this._pendingViewIncrements.set(filePath, queued);
            if (!this._viewFlushTimer) {
                this._viewFlushTimer = setTimeout(() => this._flushPendingViewIncrements(), 250);
            }
            return current;
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            const val = window.mediaRepository.incrementViewCount(filePath);
            this._cache.viewCounts[filePath] = val;
            return val;
        }
        const inferredRoot = this._inferMediaRoot(filePath);
        const mType = inferredRoot === 'files/pictures' ? 'picture' : (inferredRoot === 'files/soundbites' ? 'soundbite' : 'clip');
        this._recordLocalUsageEntry('views', mType, 1);
        if (this._bridge) {
            const res = await this._bridge.request('INC_VIEW_COUNT', { path: filePath }, 'VIEW_COUNT_R', 'view_count');
            const val = Number(res) || current;
            this._cache.viewCounts[filePath] = val;
            return val;
        }
        return current;
    }

    async _flushPendingViewIncrements() {
        this._viewFlushTimer = null;
        if (!this._pendingViewIncrements || this._pendingViewIncrements.size === 0) return;
        const entries = Array.from(this._pendingViewIncrements.entries());
        this._pendingViewIncrements.clear();
        for (const [filePath, count] of entries) {
            try {
                const updated = await window.electronAPI.incrementViewCount(filePath, count);
                if (updated !== undefined && updated !== null) {
                    this._cache.viewCounts[filePath] = Number(updated);
                }
            } catch (e) {}
        }
    }

    async getViewCount(filePath) {
        if (!filePath) return 0;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getViewCount) {
            return await window.electronAPI.getViewCount(filePath);
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            return window.mediaRepository.getViewCount(filePath);
        }
        if (this._bridge) {
            const res = await this._bridge.request('VIEW_COUNT', { path: filePath }, 'VIEW_COUNT_R', 'view_count');
            return Number(res) || 0;
        }
        return 0;
    }

    async getAllViewCounts() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getAllViewCounts) {
            const map = (await window.electronAPI.getAllViewCounts()) || {};
            this._cache.viewCounts = { ...this._cache.viewCounts, ...map };
            return this._cache.viewCounts;
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAllViewCounts === 'function') {
            const map = window.mediaRepository.getAllViewCounts() || {};
            this._cache.viewCounts = { ...this._cache.viewCounts, ...map };
            return this._cache.viewCounts;
        }
        return this._cache.viewCounts || {};
    }

    async getAllDurations() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getAllDurations) {
            const map = (await window.electronAPI.getAllDurations()) || {};
            this._cache.durations = { ...(this._cache.durations || {}), ...map };
            return this._cache.durations;
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAllDurations === 'function') {
            const map = window.mediaRepository.getAllDurations() || {};
            this._cache.durations = { ...(this._cache.durations || {}), ...map };
            return this._cache.durations;
        }
        return this._cache.durations || {};
    }

    async setDuration(filePath, durationSec) {
        const dur = Number(durationSec);
        if (!filePath || !Number.isFinite(dur) || dur <= 0) return false;
        this._cache.durations = this._cache.durations || {};
        this._cache.durations[filePath] = Number(dur.toFixed(2));
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.setDuration) {
            return await window.electronAPI.setDuration(filePath, dur);
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.setDuration === 'function') {
            return window.mediaRepository.setDuration(filePath, dur);
        }
        return true;
    }

    async getLastPosition(filePath) {
        if (!filePath) return 0;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getLastPosition) {
            return Number(await window.electronAPI.getLastPosition(filePath)) || 0;
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getLastPosition === 'function') {
            return Number(window.mediaRepository.getLastPosition(filePath)) || 0;
        }
        if (typeof localStorage !== 'undefined') {
            try {
                const raw = localStorage.getItem('video_last_positions');
                const parsed = raw ? JSON.parse(raw) : {};
                return Number(parsed[filePath]) || 0;
            } catch (_) {}
        }
        return 0;
    }

    async setLastPosition(filePath, positionSec) {
        if (!filePath) return false;
        const pos = Math.max(0, Number(positionSec) || 0);
        if (typeof localStorage !== 'undefined') {
            try {
                const raw = localStorage.getItem('video_last_positions');
                const parsed = raw ? JSON.parse(raw) : {};
                if (pos < 1) delete parsed[filePath];
                else parsed[filePath] = Number(pos.toFixed(1));
                localStorage.setItem('video_last_positions', JSON.stringify(parsed));
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.setLastPosition) {
            return await window.electronAPI.setLastPosition(filePath, pos);
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.setLastPosition === 'function') {
            return window.mediaRepository.setLastPosition(filePath, pos);
        }
        return true;
    }

    async saveLastSession(sessionObj) {
        if (!sessionObj || typeof sessionObj !== 'object') return false;
        const clean = JSON.parse(JSON.stringify({ ...sessionObj, savedAt: sessionObj.savedAt || Date.now() }));
        const str = JSON.stringify(clean);
        if (typeof localStorage !== 'undefined') {
            try { localStorage.setItem('hypnostation_last_session', str); } catch (_) {}
        }
        await this.setSetting('hypnostation_last_session', str).catch(() => {});
        return true;
    }

    async getLastSession() {
        try {
            const saved = await this.getSetting('hypnostation_last_session');
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed && typeof parsed === 'object') return parsed;
            }
        } catch (_) {}
        if (typeof localStorage !== 'undefined') {
            try {
                const ls = localStorage.getItem('hypnostation_last_session');
                if (ls) {
                    const parsed = JSON.parse(ls);
                    if (parsed && typeof parsed === 'object') return parsed;
                }
            } catch (_) {}
        }
        return null;
    }

    async getAllMediaTagsMap(mediaType = null) {
        let rawMap = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.getAllMediaTagsMap === 'function') {
            try {
                rawMap = (await window.electronAPI.getAllMediaTagsMap(mediaType)) || {};
            } catch (e) {
                rawMap = {};
            }
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAllMediaTagsMap === 'function') {
            try {
                rawMap = window.mediaRepository.getAllMediaTagsMap(mediaType) || {};
            } catch (e) {
                rawMap = {};
            }
        }

        if (rawMap && typeof rawMap === 'object') {
            return rawMap;
        }
        return {};
    }

    async searchMedia(query, mode = 'all') {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.searchMedia) {
            return await window.electronAPI.searchMedia(query, mode);
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.searchMedia === 'function') {
            return window.mediaRepository.searchMedia(query, mode);
        }
        const q = (query || '').trim().toLowerCase();
        if (!q) {
            return { files: this.getCachedMedia('clip'), dirs: [] };
        }
        const terms = q.split(/\s+/).filter(Boolean);
        if (mode === 'tags') {
            return await this.fetchByTags(terms, false);
        }
        const allClips = this.getCachedMedia('clip');
        const matched = allClips.filter(file => {
            const name = file.toLowerCase();
            return terms.every(t => name.includes(t));
        });
        if (mode === 'filename') {
            return { files: matched, dirs: [] };
        }
        const tagRes = await this.fetchByTags(terms, false);
        const tagFiles = Array.isArray(tagRes) ? tagRes : (tagRes.files || []);
        const unionSet = new Set([...matched, ...tagFiles]);
        return { files: Array.from(unionSet), dirs: [] };
    }

    async getSetting(key) {
        if (!key) return null;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getSetting) {
            return await window.electronAPI.getSetting(key);
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            return window.mediaRepository.getSetting(key);
        }
        if (typeof localStorage !== 'undefined') {
            return localStorage.getItem(key);
        }
        return null;
    }

    async setSetting(key, value) {
        if (!key) return false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.setSetting) {
            return await window.electronAPI.setSetting(key, value);
        }
        if (typeof window !== 'undefined' && window.mediaRepository) {
            return window.mediaRepository.setSetting(key, value);
        }
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(key, String(value));
            return true;
        }
        return false;
    }

    _normalizeType(type) {
        const lower = (type || '').toLowerCase();
        if (lower === 'files' || lower === 'clip' || lower === 'clips') return 'clip';
        if (lower === 'soundbites' || lower === 'soundbite') return 'soundbite';
        if (lower === 'pictures' || lower === 'picture') return 'picture';
        return 'clip';
    }

    async incrementListenCount(filePath) {
        if (!filePath) return 0;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.incrementListenCount) {
            return await window.electronAPI.incrementListenCount(filePath);
        }
        return await this.incrementViewCount(filePath);
    }

    async getListenCount(filePath) {
        if (!filePath) return 0;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getListenCount) {
            return await window.electronAPI.getListenCount(filePath);
        }
        return await this.getViewCount(filePath);
    }

    async getAllListenCounts() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getAllListenCounts) {
            return await window.electronAPI.getAllListenCounts();
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAllListenCounts === 'function') {
            return window.mediaRepository.getAllListenCounts();
        }
        return await this.getAllViewCounts();
    }

    async getAudioPlaylists() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getAudioPlaylists) {
            return await window.electronAPI.getAudioPlaylists();
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getAudioPlaylists === 'function') {
            return window.mediaRepository.getAudioPlaylists();
        }
        const saved = await this.getSetting('audio_playlists');
        if (saved) {
            try { return JSON.parse(saved); } catch (e) {}
        }
        if (typeof localStorage !== 'undefined') {
            const ls = localStorage.getItem('audio_playlists');
            if (ls) {
                try { return JSON.parse(ls); } catch (e) {}
            }
        }
        return [];
    }

    async saveAudioPlaylists(playlists) {
        const clean = Array.isArray(playlists) ? JSON.parse(JSON.stringify(playlists)) : [];
        let persistedViaBackend = false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.saveAudioPlaylists) {
            await window.electronAPI.saveAudioPlaylists(clean);
            persistedViaBackend = true;
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.saveAudioPlaylists === 'function') {
            window.mediaRepository.saveAudioPlaylists(clean);
            persistedViaBackend = true;
        }
        const str = JSON.stringify(clean);
        if (!persistedViaBackend) {
            await this.setSetting('audio_playlists', str);
        }
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('audio_playlists', str);
        }
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('hypnostation-playlists-updated', { detail: clean }));
        }
        return true;
    }

    async getVideoPlaylists() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getVideoPlaylists) {
            return await window.electronAPI.getVideoPlaylists();
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getVideoPlaylists === 'function') {
            return window.mediaRepository.getVideoPlaylists();
        }
        const saved = await this.getSetting('video_playlists');
        if (saved) {
            try { return JSON.parse(saved); } catch (e) {}
        }
        if (typeof localStorage !== 'undefined') {
            const ls = localStorage.getItem('video_playlists');
            if (ls) {
                try { return JSON.parse(ls); } catch (e) {}
            }
        }
        return [];
    }

    async saveVideoPlaylists(playlists) {
        const clean = Array.isArray(playlists) ? JSON.parse(JSON.stringify(playlists)) : [];
        let persistedViaBackend = false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.saveVideoPlaylists) {
            await window.electronAPI.saveVideoPlaylists(clean);
            persistedViaBackend = true;
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.saveVideoPlaylists === 'function') {
            window.mediaRepository.saveVideoPlaylists(clean);
            persistedViaBackend = true;
        }
        const str = JSON.stringify(clean);
        if (!persistedViaBackend) {
            await this.setSetting('video_playlists', str);
        }
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('video_playlists', str);
        }
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('hypnostation-video-playlists-updated', { detail: clean }));
        }
        return true;
    }

    async getImagePlaylists() {
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.getImagePlaylists) {
            return await window.electronAPI.getImagePlaylists();
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getImagePlaylists === 'function') {
            return window.mediaRepository.getImagePlaylists();
        }
        const saved = await this.getSetting('image_playlists');
        if (saved) {
            try { return JSON.parse(saved); } catch (e) {}
        }
        if (typeof localStorage !== 'undefined') {
            const ls = localStorage.getItem('image_playlists');
            if (ls) {
                try { return JSON.parse(ls); } catch (e) {}
            }
        }
        return [];
    }

    async saveImagePlaylists(playlists) {
        const clean = Array.isArray(playlists) ? JSON.parse(JSON.stringify(playlists)) : [];
        let persistedViaBackend = false;
        if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.saveImagePlaylists) {
            await window.electronAPI.saveImagePlaylists(clean);
            persistedViaBackend = true;
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.saveImagePlaylists === 'function') {
            window.mediaRepository.saveImagePlaylists(clean);
            persistedViaBackend = true;
        }
        const str = JSON.stringify(clean);
        if (!persistedViaBackend) {
            await this.setSetting('image_playlists', str);
        }
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('image_playlists', str);
        }
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('hypnostation-image-playlists-updated', { detail: clean }));
        }
        return true;
    }

    _getLocalDateString(dateInput = new Date()) {
        const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
        const target = isNaN(d.getTime()) ? new Date() : d;
        const y = target.getFullYear();
        const m = String(target.getMonth() + 1).padStart(2, '0');
        const day = String(target.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    _loadLocalUsageStats() {
        if (typeof localStorage === 'undefined') return [];
        try {
            const raw = localStorage.getItem('hypnostation_usage_stats_daily');
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }

    _saveLocalUsageStats(rows) {
        if (typeof localStorage === 'undefined') return;
        try {
            localStorage.setItem('hypnostation_usage_stats_daily', JSON.stringify(rows || []));
        } catch (e) {}
    }

    _recordLocalUsageEntry(category, subKey = 'all', delta = 1, mode = 'increment', statDate = null) {
        if (!category) return;
        const dStr = (statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(statDate)))
            ? String(statDate)
            : this._getLocalDateString();
        const cat = String(category).trim();
        const sub = String(subKey || 'all').trim() || 'all';
        const rows = this._loadLocalUsageStats();
        const idx = rows.findIndex(r => r && r.stat_date === dStr && r.category === cat && r.sub_key === sub);
        if (idx !== -1) {
            if (mode === 'snapshot') {
                rows[idx].value = Number(delta) || 0;
            } else {
                rows[idx].value = (Number(rows[idx].value) || 0) + (Number(delta) || 0);
            }
        } else {
            rows.push({
                stat_date: dStr,
                category: cat,
                sub_key: sub,
                value: Number(delta) || 0
            });
        }
        this._saveLocalUsageStats(rows);
    }

    async recordUsageStat(category, subKey = 'all', delta = 1, statDate = null) {
        if (!category) return false;
        const dStr = (statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(statDate)))
            ? String(statDate)
            : this._getLocalDateString();
        this._recordLocalUsageEntry(category, subKey, delta, 'increment', dStr);
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.recordUsageStat === 'function') {
            try {
                await window.electronAPI.recordUsageStat({ category, subKey, delta, statDate: dStr });
            } catch (e) {}
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.recordUsageStat === 'function') {
            try {
                window.mediaRepository.recordUsageStat(category, subKey, delta, dStr);
            } catch (e) {}
        }
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('hypnostation-usage-stats-updated', {
                detail: { category, subKey, delta, statDate: dStr }
            }));
        }
        return true;
    }

    async recordUsageBatch(entries = []) {
        if (!Array.isArray(entries) || entries.length === 0) return false;
        const today = this._getLocalDateString();
        let persistedViaBackend = false;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.recordUsageBatch === 'function') {
            try {
                const res = await window.electronAPI.recordUsageBatch(entries);
                persistedViaBackend = res !== false;
            } catch (e) {}
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.recordUsageBatch === 'function') {
            try {
                const res = window.mediaRepository.recordUsageBatch(entries);
                persistedViaBackend = res !== false;
            } catch (e) {}
        }
        if (!persistedViaBackend) {
            const rows = this._loadLocalUsageStats();
            const indexMap = new Map();
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i];
                if (r && r.stat_date && r.category) {
                    indexMap.set(`${r.stat_date}|${r.category}|${r.sub_key || 'all'}`, i);
                }
            }
            for (const item of entries) {
                if (!item || !item.category) continue;
                const dStr = (item.statDate && /^\d{4}-\d{2}-\d{2}$/.test(String(item.statDate)))
                    ? String(item.statDate)
                    : today;
                const cat = String(item.category).trim();
                const sub = String(item.subKey || 'all').trim() || 'all';
                const val = item.mode === 'snapshot' ? (Number(item.value ?? item.delta ?? 0) || 0) : (Number(item.delta ?? item.value ?? 0) || 0);
                const key = `${dStr}|${cat}|${sub}`;
                const idx = indexMap.get(key);
                if (idx !== undefined) {
                    rows[idx].value = item.mode === 'snapshot' ? val : ((Number(rows[idx].value) || 0) + val);
                } else {
                    indexMap.set(key, rows.length);
                    rows.push({ stat_date: dStr, category: cat, sub_key: sub, value: val });
                }
            }
            this._saveLocalUsageStats(rows);
        }
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('hypnostation-usage-stats-updated', {
                detail: { batchSize: entries.length }
            }));
        }
        return true;
    }

    async getUsageStatistics() {
        const today = this._getLocalDateString();
        let backendStats = null;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.getUsageStatistics === 'function') {
            try {
                backendStats = await window.electronAPI.getUsageStatistics();
            } catch (e) {
                backendStats = null;
            }
        } else if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getUsageStatistics === 'function') {
            try {
                backendStats = window.mediaRepository.getUsageStatistics();
            } catch (e) {
                backendStats = null;
            }
        }

        const localRows = this._loadLocalUsageStats();
        const mergedMap = new Map();

        const putRow = (r, preferMax = false) => {
            if (!r || !r.stat_date || !r.category) return;
            const sub = r.sub_key || 'all';
            const key = `${r.stat_date}|${r.category}|${sub}`;
            const val = Number(r.value) || 0;
            if (!mergedMap.has(key)) {
                mergedMap.set(key, {
                    stat_date: r.stat_date,
                    category: r.category,
                    sub_key: sub,
                    value: val
                });
            } else if (preferMax) {
                const prev = mergedMap.get(key);
                prev.value = Math.max(prev.value, val);
            }
        };

        if (backendStats && Array.isArray(backendStats.dailyRows)) {
            for (const r of backendStats.dailyRows) {
                putRow(r, false);
            }
        }
        for (const r of localRows) {
            putRow(r, true);
        }

        // Ensure today's file counts are always present even in fallback mode
        const clipCount = Array.isArray(this._cache.clip) ? this._cache.clip.length : 0;
        const picCount = Array.isArray(this._cache.picture) ? this._cache.picture.length : 0;
        const soundCount = Array.isArray(this._cache.soundbite) ? this._cache.soundbite.length : 0;

        putRow({ stat_date: today, category: 'file_count', sub_key: 'clip', value: clipCount }, true);
        putRow({ stat_date: today, category: 'file_count', sub_key: 'picture', value: picCount }, true);
        putRow({ stat_date: today, category: 'file_count', sub_key: 'soundbite', value: soundCount }, true);

        const dailyRows = Array.from(mergedMap.values()).sort((a, b) => a.stat_date.localeCompare(b.stat_date));

        let lifetimeViewsByType = (backendStats && Array.isArray(backendStats.lifetimeViewsByType))
            ? backendStats.lifetimeViewsByType
            : [];

        if (!lifetimeViewsByType || lifetimeViewsByType.length === 0) {
            const vcMap = this._cache.viewCounts || {};
            const computeTypeSummary = (typeKey, list) => {
                let totalViews = 0;
                let viewedFiles = 0;
                let maxViews = 0;
                for (const fp of (list || [])) {
                    const base = String(fp).split('/').pop();
                    const v = Number(vcMap[fp] ?? vcMap[base] ?? 0) || 0;
                    totalViews += v;
                    if (v > 0) viewedFiles++;
                    if (v > maxViews) maxViews = v;
                }
                return {
                    media_type: typeKey,
                    file_count: Array.isArray(list) ? list.length : 0,
                    total_views: totalViews,
                    viewed_files: viewedFiles,
                    max_views: maxViews
                };
            };
            lifetimeViewsByType = [
                computeTypeSummary('clip', this._cache.clip),
                computeTypeSummary('picture', this._cache.picture),
                computeTypeSummary('soundbite', this._cache.soundbite)
            ];
        }

        const topViewedItems = (backendStats && Array.isArray(backendStats.topViewedItems))
            ? backendStats.topViewedItems
            : [];

        return {
            today,
            dailyRows,
            lifetimeViewsByType,
            topViewedItems,
            generatedAt: (backendStats && backendStats.generatedAt) || new Date().toISOString()
        };
    }

    // ==================== SMART LOOP & FULLSCREEN INTERACTION EVENTS ====================

    async recordLayoutInteractions(events = []) {
        if (!Array.isArray(events) || events.length === 0) return 0;
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.recordLayoutInteractions === 'function') {
            try {
                return await window.electronAPI.recordLayoutInteractions(events);
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.recordLayoutInteractionBatch === 'function') {
            try {
                return window.mediaRepository.recordLayoutInteractionBatch(events);
            } catch (_) {}
        }
        if (typeof localStorage !== 'undefined') {
            try {
                const key = 'hypnostation_layout_interactions_v1';
                const existing = JSON.parse(localStorage.getItem(key) || '[]');
                const merged = Array.isArray(existing) ? existing.concat(events) : [...events];
                const trimmed = merged.length > 2000 ? merged.slice(merged.length - 2000) : merged;
                localStorage.setItem(key, JSON.stringify(trimmed));
                return events.length;
            } catch (_) {}
        }
        return 0;
    }

    async getLayoutInteractions(opts = {}) {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.getLayoutInteractions === 'function') {
            try {
                const rows = await window.electronAPI.getLayoutInteractions(opts);
                return Array.isArray(rows) ? rows : [];
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.getLayoutInteractions === 'function') {
            try {
                const rows = window.mediaRepository.getLayoutInteractions(opts);
                return Array.isArray(rows) ? rows : [];
            } catch (_) {}
        }
        if (typeof localStorage !== 'undefined') {
            try {
                const key = 'hypnostation_layout_interactions_v1';
                const raw = JSON.parse(localStorage.getItem(key) || '[]');
                if (!Array.isArray(raw)) return [];
                const sinceMs = Number(opts?.sinceMs) || 0;
                const limit = Math.max(1, Math.min(16000, Math.round(Number(opts?.limit) || 5000)));
                const filtered = sinceMs > 0 ? raw.filter(e => (Number(e?.tsMs ?? e?.ts_ms) || 0) >= sinceMs) : raw;
                return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
            } catch (_) {}
        }
        return [];
    }

    async clearLayoutInteractions() {
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.clearLayoutInteractions === 'function') {
            try {
                return await window.electronAPI.clearLayoutInteractions();
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && window.mediaRepository && typeof window.mediaRepository.clearLayoutInteractions === 'function') {
            try {
                return window.mediaRepository.clearLayoutInteractions();
            } catch (_) {}
        }
        if (typeof localStorage !== 'undefined') {
            try {
                localStorage.removeItem('hypnostation_layout_interactions_v1');
                return true;
            } catch (_) {}
        }
        return false;
    }
}
