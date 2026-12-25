import { SHARED_UI_COMPONENTS, HYPNOSTATION_THEMES } from '../components/index.js';
import { applyThemePreference, loadThemePreference } from '../components/ThemeSettingsModal.js';

/**
 * downloader.js
 * Seal-inspired Video & Clip Downloader page for HypnoStation.
 * Uses yt-dlp to download video content and ffmpeg to cut and recombine user-specified timestamp segments,
 * saving results directly to files/clips/ (and files/soundbites/ for audio).
 */

const downloader = {
    components: {
        ...SHARED_UI_COMPONENTS
    },
    emits: ['go-home', 'go-images', 'go-audio', 'go-shuffle', 'go-stats', 'open-video', 'go-coyote'],
    data() {
        return {
            url: '',
            customTitle: '',
            showCustomTitleInput: false,
            formatPreset: 'best_mp4', // 'best_mp4' | '1080p' | '720p' | 'best_webm' | 'audio_mp3'
            enableClipCutting: false,
            keepFullVideo: false,
            recombineGroups: true,
            keepIndividualGroupedClips: false,
            groupOptions: ['', 'Group A', 'Group B', 'Group C', 'Group D'],
            clips: [],
            isFetchingMetadata: false,
            fetchedMetadata: null,
            metadataError: '',
            toolStatus: {
                ytDlp: { available: true, version: 'yt-dlp' },
                ffmpeg: { available: true, version: 'ffmpeg' }
            },
            downloadTasks: [], // { jobId, url, title, customTitle, formatPreset, clips, recombineGroups, keepIndividualGroupedClips, keepFullVideo, status, progress, speed, eta, logs, outputFiles, error, createdAt, showLogs }
            isWindowMaximized: false,
            isWindowCollapsed: false,
            isSettingsOpen: false,
            currentTheme: 'hypnostation',
            themes: HYPNOSTATION_THEMES,
            _removeProgressListener: null,
            _windowStateHandler: null
        };
    },
    computed: {
        isYtDlpAvailable() {
            return Boolean(this.toolStatus && this.toolStatus.ytDlp && this.toolStatus.ytDlp.available);
        },
        isFfmpegAvailable() {
            return Boolean(this.toolStatus && this.toolStatus.ffmpeg && this.toolStatus.ffmpeg.available);
        },
        missingToolsList() {
            const missing = [];
            if (!this.isYtDlpAvailable) missing.push('yt-dlp');
            if (!this.isFfmpegAvailable) missing.push('ffmpeg');
            return missing;
        },
        formatPresets() {
            return [
                { id: 'best_mp4', label: 'Best MP4', fullLabel: 'Best Quality (MP4)', desc: 'Highest resolution H.264/MP4 + AAC' },
                { id: '1080p', label: '1080p HD', fullLabel: '1080p Full HD (MP4)', desc: 'Cap resolution at 1080p MP4' },
                { id: '720p', label: '720p Fast', fullLabel: '720p HD Fast (MP4)', desc: 'Compact 720p MP4 for rapid loading' },
                { id: 'best_webm', label: 'WebM / VP9', fullLabel: 'WebM / VP9 Stream', desc: 'High-bitrate VP9 + Opus WebM' },
                { id: 'audio_mp3', label: 'Audio (MP3)', fullLabel: 'Audio Only (MP3)', desc: 'Extract audio directly to Soundbites' }
            ];
        },
        selectedFormatPresetObj() {
            return this.formatPresets.find(fp => fp.id === this.formatPreset) || this.formatPresets[0];
        },
        /**
         * Custom filename is only applicable when the user is keeping the original downloaded file
         * (either not cutting clips at all, or cutting clips with "Keep original file" checked).
         */
        isKeepingOriginalFile() {
            return !this.enableClipCutting || Boolean(this.keepFullVideo);
        },
        validClipSegmentsCount() {
            if (!this.enableClipCutting || !Array.isArray(this.clips)) return 0;
            return this.clips.filter(c => c && (String(c.startTime || '').trim() !== '' || String(c.endTime || '').trim() !== '')).length;
        },
        groupedClipSummary() {
            if (!this.enableClipCutting || !Array.isArray(this.clips)) return [];
            const groups = new Map();
            this.clips.forEach((c, idx) => {
                if (!c || (!String(c.startTime || '').trim() && !String(c.endTime || '').trim())) return;
                const grp = String(c.group || '').trim();
                if (!grp) return;
                if (!groups.has(grp)) {
                    const firstName = this.getGroupFirstClipName(grp) || `clip_${idx + 1}`;
                    groups.set(grp, { name: grp, count: 0, outputName: firstName });
                }
                groups.get(grp).count += 1;
            });
            return Array.from(groups.values());
        },
        activeDownloadsCount() {
            return (this.downloadTasks || []).filter(t => t.status === 'downloading' || t.status === 'cutting').length;
        }
    },
    async mounted() {
        this.ensureDownloaderStyles();
        this.loadSavedHistory();
        this.currentTheme = loadThemePreference() || 'hypnostation';
        await this.checkTools();

        if (typeof window !== 'undefined') {
            if (window.electronAPI && typeof window.electronAPI.onDownloadProgress === 'function') {
                this._removeProgressListener = window.electronAPI.onDownloadProgress((data) => {
                    this.handleDownloadProgress(data);
                });
            }
            this._windowStateHandler = (e) => {
                if (e.detail && e.detail.isMaximized !== undefined) this.isWindowMaximized = e.detail.isMaximized;
                if (e.detail && e.detail.isCollapsed !== undefined) this.isWindowCollapsed = e.detail.isCollapsed;
            };
            window.addEventListener('hypnostation-window-state', this._windowStateHandler);
            if (window.electronAPI && typeof window.electronAPI.isWindowMaximized === 'function') {
                window.electronAPI.isWindowMaximized().then(isMax => {
                    this.isWindowMaximized = !!isMax;
                }).catch(() => {});
            }
        }
    },
    beforeUnmount() {
        if (typeof this._removeProgressListener === 'function') {
            this._removeProgressListener();
            this._removeProgressListener = null;
        }
        if (typeof window !== 'undefined' && this._windowStateHandler) {
            window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
        }
    },
    methods: {
        setTheme(themeId) {
            this.currentTheme = applyThemePreference(themeId || 'hypnostation');
        },
        ensureDownloaderStyles() {
            if (typeof document === 'undefined') return;
            let styleEl = document.getElementById('hypnostation-downloader-embedded-styles');
            if (!styleEl) {
                styleEl = document.createElement('style');
                styleEl.id = 'hypnostation-downloader-embedded-styles';
                document.head.appendChild(styleEl);
            }
            styleEl.textContent = `
/* ========= DOWNLOADER THEME-CONSISTENT CONTROLS & COMPACT SINGLE-LINE CLIP UI ========= */
.downloader-ui-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 38px;
    padding: 0 14px;
    background: var(--input-bg, rgba(255, 255, 255, 0.06));
    border: 1px solid var(--card-border, rgba(255, 255, 255, 0.14));
    border-radius: 9px;
    color: var(--text-primary, #ffffff);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease, transform 0.12s ease;
    box-sizing: border-box;
}

.downloader-ui-btn:hover:not(:disabled) {
    background: var(--card-hover-bg, rgba(255, 255, 255, 0.12));
    border-color: var(--accent-primary, #4a6cf7);
    box-shadow: 0 0 10px var(--accent-glow, rgba(74, 108, 247, 0.28));
    transform: translateY(-1px);
}

.downloader-ui-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
    transform: none;
}

.downloader-ui-btn.primary-subtle {
    background: var(--tag-bg, rgba(74, 108, 247, 0.15));
    border-color: var(--tag-border, rgba(74, 108, 247, 0.35));
    color: var(--tag-text, #93c5fd);
}

.downloader-ui-btn.primary-subtle:hover:not(:disabled) {
    background: var(--accent-gradient, linear-gradient(135deg, #4a6cf7, #6366f1));
    border-color: transparent;
    color: var(--text-on-accent, #ffffff);
}

.downloader-preset-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.downloader-preset-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 36px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--input-bg, rgba(255, 255, 255, 0.06));
    border: 1px solid var(--card-border, rgba(255, 255, 255, 0.12));
    color: var(--text-secondary, #cbd5e1);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.16s ease;
}

.downloader-preset-btn:hover {
    background: var(--card-hover-bg, rgba(255, 255, 255, 0.11));
    border-color: var(--accent-primary, #4a6cf7);
    color: var(--text-primary, #ffffff);
}

.downloader-preset-btn.active {
    background: var(--accent-gradient, linear-gradient(135deg, #4a6cf7, #6366f1));
    border-color: transparent;
    color: var(--text-on-accent, #ffffff);
    box-shadow: 0 3px 12px var(--accent-glow, rgba(74, 108, 247, 0.35));
}

.downloader-compact-options-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 2px;
}

.downloader-mini-option-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 30px;
    padding: 0 11px;
    border-radius: 7px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px dashed var(--card-border, rgba(255, 255, 255, 0.18));
    color: var(--text-secondary, #cbd5e1);
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.15s ease;
}

.downloader-mini-option-btn:hover {
    background: rgba(74, 108, 247, 0.16);
    border-style: solid;
    border-color: var(--accent-primary, #4a6cf7);
    color: var(--text-primary, #ffffff);
}

.downloader-mini-option-btn.primary {
    background: rgba(74, 108, 247, 0.15);
    border-style: solid;
    border-color: rgba(74, 108, 247, 0.38);
    color: var(--accent-primary, #93c5fd);
}

.downloader-mini-option-btn.primary:hover {
    background: var(--accent-gradient, linear-gradient(135deg, #4a6cf7, #6366f1));
    border-color: transparent;
    color: var(--text-on-accent, #ffffff);
}

.seal-compact-custom-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 9px;
    background: rgba(0, 0, 0, 0.22);
    border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08));
}

.clip-inline-icon-btn {
    height: 30px;
    width: 30px;
    min-width: 30px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: var(--text-secondary, #94a3b8);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    transition: all 0.15s ease;
}

.clip-inline-icon-btn:hover {
    background: rgba(239, 68, 68, 0.18);
    border-color: rgba(239, 68, 68, 0.45);
    color: #fca5a5;
}

/* Single-Line Inline Clip Row Layout */
.seal-clip-row {
    display: flex !important;
    align-items: flex-end !important;
    gap: 8px !important;
    padding: 9px 11px !important;
    border-radius: 9px !important;
    background: rgba(255, 255, 255, 0.04) !important;
    border: 1px solid rgba(255, 255, 255, 0.08) !important;
    flex-wrap: nowrap !important;
    box-sizing: border-box !important;
}

.seal-clip-badge {
    font-size: 0.76rem !important;
    font-weight: 700 !important;
    color: var(--accent-primary, #4a6cf7) !important;
    height: 36px !important;
    display: inline-flex !important;
    align-items: center !important;
    padding-bottom: 0 !important;
    min-width: 22px !important;
    flex-shrink: 0 !important;
}

.seal-clip-field.name-field {
    flex: 1 1 110px !important;
    min-width: 90px !important;
}

.seal-clip-field.time-field {
    width: 88px !important;
    flex-shrink: 0 !important;
}

.seal-clip-field.group-field {
    flex-shrink: 0 !important;
}

.seal-clip-row .seal-text-input {
    height: 36px !important;
    padding: 6px 9px !important;
    font-size: 0.82rem !important;
}

.clip-group-compact-btn {
    height: 36px !important;
    padding: 0 10px !important;
    font-size: 0.75rem !important;
    border-style: dashed !important;
    color: var(--text-secondary, #94a3b8);
}

.clip-group-compact-btn:hover {
    border-style: solid !important;
    color: var(--text-primary, #ffffff);
}

.seal-clip-remove {
    height: 36px !important;
    width: 32px !important;
    min-width: 32px !important;
    margin: 0 !important;
    flex-shrink: 0 !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    border-radius: 8px !important;
    align-self: flex-end !important;
}

.grouped-name-pill {
    height: 36px;
    padding: 0 10px;
    border-radius: 8px;
    background: var(--tag-bg, rgba(74, 108, 247, 0.12));
    border: 1px dashed var(--tag-border, rgba(74, 108, 247, 0.32));
    color: var(--tag-text, #93c5fd);
    font-size: 0.75rem;
    display: flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    box-sizing: border-box;
}

.task-retry-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: 26px;
    padding: 0 9px;
    border-radius: 6px;
    background: rgba(74, 108, 247, 0.16);
    border: 1px solid rgba(74, 108, 247, 0.38);
    color: var(--accent-primary, #93c5fd);
    font-size: 0.72rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
}

.task-retry-btn:hover {
    background: var(--accent-gradient, linear-gradient(135deg, #4a6cf7, #6366f1));
    border-color: transparent;
    color: #ffffff;
}

/* Centered Top Toolbar Mode Buttons & Engine Status Indicators */
.downloader-page-wrapper .control_bar {
    position: relative !important;
}

.downloader-page-wrapper .control_bar .address-bar-container {
    flex: 0 1 auto !important;
    max-width: 280px !important;
    min-width: 0 !important;
}

.downloader-page-wrapper .control_bar .downloader-toolbar-center {
    position: absolute !important;
    left: 50% !important;
    top: 50% !important;
    transform: translate(-50%, -50%) !important;
    margin: 0 !important;
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 12px !important;
    z-index: 2;
}

.downloader-page-wrapper .control_bar .downloader-engine-pills {
    margin-right: 0 !important;
}

/* Styled Keep Original File Checkbox Pill */
.seal-checkbox-row.styled-checkbox-pill {
    display: inline-flex !important;
    align-items: center !important;
    gap: 8px !important;
    height: 30px !important;
    padding: 0 11px 0 8px !important;
    border-radius: 8px !important;
    background: rgba(255, 255, 255, 0.05) !important;
    border: 1px solid var(--card-border, rgba(255, 255, 255, 0.14)) !important;
    color: var(--text-secondary, #cbd5e1) !important;
    font-size: 0.75rem !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    user-select: none !important;
    margin-top: 0 !important;
    transition: all 0.16s ease !important;
}

.seal-checkbox-row.styled-checkbox-pill:hover {
    background: rgba(255, 255, 255, 0.09) !important;
    border-color: rgba(74, 108, 247, 0.45) !important;
    color: var(--text-primary, #ffffff) !important;
}

.seal-checkbox-row.styled-checkbox-pill.is-checked {
    background: rgba(74, 108, 247, 0.16) !important;
    border-color: var(--accent-primary, #4a6cf7) !important;
    color: var(--text-primary, #ffffff) !important;
    box-shadow: 0 0 10px var(--accent-glow, rgba(74, 108, 247, 0.22)) !important;
}

.seal-custom-checkbox-input {
    appearance: none !important;
    -webkit-appearance: none !important;
    width: 15px !important;
    height: 15px !important;
    min-width: 15px !important;
    margin: 0 !important;
    border-radius: 4px !important;
    border: 1.5px solid rgba(255, 255, 255, 0.28) !important;
    background: rgba(0, 0, 0, 0.35) !important;
    display: inline-grid !important;
    place-content: center !important;
    cursor: pointer !important;
    transition: all 0.15s ease !important;
}

.seal-custom-checkbox-input::before {
    content: "" !important;
    width: 8px !important;
    height: 5px !important;
    border-left: 2px solid #ffffff !important;
    border-bottom: 2px solid #ffffff !important;
    transform: rotate(-45deg) scale(0) !important;
    transition: transform 0.14s ease-in-out !important;
    margin-top: -1px !important;
}

.seal-custom-checkbox-input:checked {
    background: var(--accent-gradient, linear-gradient(135deg, #4a6cf7, #6366f1)) !important;
    border-color: transparent !important;
}

.seal-custom-checkbox-input:checked::before {
    transform: rotate(-45deg) scale(1) !important;
}
`;
        },
        async checkTools() {
            try {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.checkDownloaderTools === 'function') {
                    const res = await window.dataService.checkDownloaderTools();
                    if (res) { this.toolStatus = res; return; }
                }
                if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.checkDownloaderTools === 'function') {
                    const res = await window.electronAPI.checkDownloaderTools();
                    if (res) this.toolStatus = res;
                }
            } catch (e) {}
        },
        async pasteFromClipboard() {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
                try {
                    const text = await navigator.clipboard.readText();
                    if (text && text.trim()) {
                        this.url = text.trim();
                    }
                } catch (e) {}
            }
        },
        async inspectUrlMetadata() {
            const cleanUrl = (this.url || '').trim();
            if (!cleanUrl) return;
            this.isFetchingMetadata = true;
            this.metadataError = '';
            this.fetchedMetadata = null;
            try {
                let res = null;
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.fetchVideoMetadata === 'function') {
                    res = await window.dataService.fetchVideoMetadata(cleanUrl);
                } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.fetchVideoMetadata === 'function') {
                    res = await window.electronAPI.fetchVideoMetadata(cleanUrl);
                }
                if (res && res.success && res.metadata) {
                    this.fetchedMetadata = res.metadata;
                    if (this.showCustomTitleInput && !this.customTitle && res.metadata.title) {
                        this.customTitle = res.metadata.title;
                    }
                } else {
                    this.metadataError = (res && res.error) ? res.error : 'Could not fetch video metadata.';
                }
            } catch (err) {
                this.metadataError = err.message || 'Metadata inspection failed.';
            } finally {
                this.isFetchingMetadata = false;
            }
        },
        openCustomTitleInput() {
            this.showCustomTitleInput = true;
            if (!this.customTitle && this.fetchedMetadata && this.fetchedMetadata.title) {
                this.customTitle = this.fetchedMetadata.title;
            }
            this.$nextTick(() => {
                if (this.$refs.customTitleInputEl && typeof this.$refs.customTitleInputEl.focus === 'function') {
                    this.$refs.customTitleInputEl.focus();
                }
            });
        },
        closeCustomTitleInput() {
            this.customTitle = '';
            this.showCustomTitleInput = false;
        },
        addClipSegment() {
            if (!this.enableClipCutting) {
                this.enableClipCutting = true;
                if (!Array.isArray(this.clips) || this.clips.length === 0) {
                    this.clips = [{
                        id: 'c_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                        name: '',
                        startTime: '',
                        endTime: '',
                        group: '',
                        showGroupDropdown: false
                    }];
                }
                return;
            }
            this.clips.push({
                id: 'c_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: '',
                startTime: '',
                endTime: '',
                group: '',
                showGroupDropdown: false
            });
        },
        disableClipCutting() {
            this.clips = [];
            this.enableClipCutting = false;
            this.keepFullVideo = false;
        },
        removeClipSegment(idx) {
            if (this.clips.length <= 1) {
                this.disableClipCutting();
                return;
            }
            this.clips.splice(idx, 1);
        },
        activateClipGroupDropdown(clip) {
            if (!clip) return;
            clip.showGroupDropdown = true;
            if (!clip.group) {
                const existingGrp = (this.clips || []).find(c => c && c !== clip && c.group)?.group || 'Group A';
                clip.group = existingGrp;
            }
            const idx = (this.clips || []).indexOf(clip);
            if (idx !== -1 && !this.isFirstClipInGroup(idx)) {
                clip.name = '';
            }
        },
        onClipGroupSelectChange(clip) {
            if (!clip) return;
            if (!clip.group) {
                clip.showGroupDropdown = false;
            } else {
                const idx = (this.clips || []).indexOf(clip);
                if (idx !== -1 && !this.isFirstClipInGroup(idx)) {
                    clip.name = '';
                }
            }
        },
        clearClipGroup(clip) {
            if (!clip) return;
            clip.group = '';
            clip.showGroupDropdown = false;
        },
        isFirstClipInGroup(idx) {
            const clip = this.clips && this.clips[idx];
            if (!clip || !clip.group) return true;
            for (let i = 0; i < idx; i++) {
                if (this.clips[i] && this.clips[i].group === clip.group) {
                    return false;
                }
            }
            return true;
        },
        getGroupFirstClipName(groupName) {
            if (!groupName || !Array.isArray(this.clips)) return '';
            const firstIdx = this.clips.findIndex(c => c && c.group === groupName);
            if (firstIdx === -1) return '';
            const rawName = (this.clips[firstIdx].name || '').trim();
            if (rawName) return rawName;
            const baseTitle = ((this.isKeepingOriginalFile && this.showCustomTitleInput ? this.customTitle : '') || (this.fetchedMetadata && this.fetchedMetadata.title) || 'video').trim();
            return `${baseTitle}_clip_${firstIdx + 1}`;
        },
        formatDuration(seconds) {
            if (!seconds || isNaN(seconds)) return '0:00';
            const hrs = Math.floor(seconds / 3600);
            const mins = Math.floor((seconds % 3600) / 60);
            const secs = Math.floor(seconds % 60);
            if (hrs > 0) {
                return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
            }
            return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
        },
        async executeDownloadJob(task, payload) {
            try {
                let res = null;
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.startVideoDownload === 'function') {
                    res = await window.dataService.startVideoDownload(payload);
                } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.startVideoDownload === 'function') {
                    res = await window.electronAPI.startVideoDownload(payload);
                    if (res && res.success && window.dataService && typeof window.dataService.getMedia === 'function') {
                        await window.dataService.getMedia('clip');
                        await window.dataService.getMedia('soundbite');
                        window.dispatchEvent(new CustomEvent('hypnostation-media-updated', { detail: { type: 'clip', files: res.files || [] } }));
                    }
                } else {
                    res = { success: false, error: 'Downloader IPC bridge is unavailable in this environment.' };
                }
                const targetTask = this.downloadTasks.find(t => t.jobId === payload.jobId);
                if (targetTask) {
                    if (res && res.success) {
                        targetTask.status = 'completed';
                        targetTask.progress = 100;
                        targetTask.outputFiles = res.files || [];
                    } else if (targetTask.status !== 'cancelled') {
                        targetTask.status = 'error';
                        targetTask.error = (res && res.error) ? res.error : 'Download failed.';
                    }
                    this.downloadTasks = [...this.downloadTasks];
                    this.saveHistory();
                }
            } catch (err) {
                const targetTask = this.downloadTasks.find(t => t.jobId === payload.jobId);
                if (targetTask) {
                    targetTask.status = 'error';
                    targetTask.error = err.message || 'Unexpected error during download.';
                    this.downloadTasks = [...this.downloadTasks];
                    this.saveHistory();
                }
            }
        },
        async startDownload() {
            const cleanUrl = (this.url || '').trim();
            if (!cleanUrl) return;

            const jobId = 'dl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
            const activeClips = this.enableClipCutting
                ? this.clips.filter(c => c && (String(c.startTime || '').trim() !== '' || String(c.endTime || '').trim() !== ''))
                : [];

            // Resolve first-clip group naming so the first clip in each combine group dictates the combined output name
            const seenGroups = new Set();
            const normalizedClipsPayload = activeClips.map((c) => {
                const grp = String(c.group || '').trim();
                const isFirstInGrp = !grp || !seenGroups.has(grp);
                if (grp) seenGroups.add(grp);
                return {
                    name: isFirstInGrp ? (c.name || '').trim() : '',
                    startTime: (c.startTime || '').trim(),
                    endTime: (c.endTime || '').trim(),
                    group: grp
                };
            });

            const effectiveCustomTitle = (this.isKeepingOriginalFile && this.showCustomTitleInput)
                ? (this.customTitle || '').trim()
                : '';

            const task = {
                jobId,
                url: cleanUrl,
                title: (effectiveCustomTitle || (this.fetchedMetadata && this.fetchedMetadata.title) || cleanUrl).trim(),
                customTitle: effectiveCustomTitle,
                formatPreset: this.formatPreset,
                clips: normalizedClipsPayload,
                recombineGroups: Boolean(this.recombineGroups),
                keepIndividualGroupedClips: Boolean(this.keepIndividualGroupedClips),
                keepFullVideo: Boolean(this.keepFullVideo),
                clipCount: normalizedClipsPayload.length,
                status: 'downloading',
                progress: 0,
                speed: '',
                eta: '',
                logs: [`Queued download: ${cleanUrl}`],
                outputFiles: [],
                error: '',
                showLogs: false,
                createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            };

            this.downloadTasks.unshift(task);
            this.saveHistory();

            const payload = {
                jobId,
                url: cleanUrl,
                customTitle: effectiveCustomTitle,
                formatPreset: this.formatPreset,
                clips: normalizedClipsPayload,
                recombineGroups: Boolean(this.recombineGroups),
                keepIndividualGroupedClips: Boolean(this.keepIndividualGroupedClips),
                keepFullVideo: Boolean(this.keepFullVideo)
            };

            await this.executeDownloadJob(task, payload);
        },
        async retryTask(task) {
            if (!task || !task.url || task.status === 'downloading' || task.status === 'cutting') return;
            const newJobId = 'dl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
            const savedClips = Array.isArray(task.clips) ? JSON.parse(JSON.stringify(task.clips)) : [];

            task.jobId = newJobId;
            task.status = 'downloading';
            task.progress = 0;
            task.speed = '';
            task.eta = '';
            task.error = '';
            task.outputFiles = [];
            task.createdAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            task.logs = [...(task.logs || []), `Retrying download: ${task.url}`].slice(-40);

            this.downloadTasks = [...this.downloadTasks];
            this.saveHistory();

            const payload = {
                jobId: newJobId,
                url: String(task.url).trim(),
                customTitle: String(task.customTitle || '').trim(),
                formatPreset: task.formatPreset || 'best_mp4',
                clips: savedClips,
                recombineGroups: task.recombineGroups !== false,
                keepIndividualGroupedClips: Boolean(task.keepIndividualGroupedClips),
                keepFullVideo: Boolean(task.keepFullVideo)
            };

            await this.executeDownloadJob(task, payload);
        },
        handleDownloadProgress(data) {
            if (!data || !data.jobId) return;
            const task = this.downloadTasks.find(t => t.jobId === data.jobId);
            if (!task) return;
            if (data.status) task.status = data.status;
            if (typeof data.progress === 'number' && !isNaN(data.progress)) {
                task.progress = Math.max(0, Math.min(100, Math.round(data.progress * 10) / 10));
            }
            if (data.speed !== undefined) task.speed = data.speed;
            if (data.eta !== undefined) task.eta = data.eta;
            if (data.error) task.error = data.error;
            if (Array.isArray(data.outputFiles)) {
                task.outputFiles = data.outputFiles;
            }
            if (data.logLine) {
                task.logs.push(data.logLine);
                if (task.logs.length > 80) {
                    task.logs.shift();
                }
            }
            if (data.status === 'completed' || data.status === 'error' || data.status === 'cancelled') {
                this.saveHistory();
            }
        },
        async cancelTask(task) {
            if (!task || !task.jobId) return;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.cancelVideoDownload === 'function') {
                await window.dataService.cancelVideoDownload(task.jobId);
            } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.cancelVideoDownload === 'function') {
                await window.electronAPI.cancelVideoDownload(task.jobId);
            }
            task.status = 'cancelled';
            this.downloadTasks = [...this.downloadTasks];
            this.saveHistory();
        },
        removeTask(jobId) {
            this.downloadTasks = this.downloadTasks.filter(t => t.jobId !== jobId);
            this.saveHistory();
        },
        clearCompletedTasks() {
            this.downloadTasks = this.downloadTasks.filter(t => t.status === 'downloading' || t.status === 'cutting');
            this.saveHistory();
        },
        openDownloadedFile(filePath) {
            if (!filePath) return;
            if (filePath.endsWith('.mp3') || filePath.endsWith('.wav') || filePath.endsWith('.ogg')) {
                this.$emit('go-audio');
            } else {
                this.$emit('open-video', ['video_player', filePath]);
            }
        },
        getBaseName(filePath) {
            if (!filePath) return '';
            const parts = String(filePath).split(/[/\\]/);
            return parts[parts.length - 1];
        },
        saveHistory() {
            if (typeof localStorage !== 'undefined') {
                try {
                    const serializable = this.downloadTasks.slice(0, 30).map(t => ({
                        ...t,
                        logs: (t.logs || []).slice(-15)
                    }));
                    localStorage.setItem('hypnostation_download_tasks', JSON.stringify(serializable));
                } catch (e) {}
            }
        },
        loadSavedHistory() {
            if (typeof localStorage !== 'undefined') {
                try {
                    const raw = localStorage.getItem('hypnostation_download_tasks');
                    if (raw) {
                        const parsed = JSON.parse(raw);
                        if (Array.isArray(parsed)) {
                            this.downloadTasks = parsed.map(t => {
                                if (t && (t.status === 'downloading' || t.status === 'cutting')) {
                                    return {
                                        ...t,
                                        status: 'interrupted',
                                        error: t.error || 'Interrupted when app closed. You can retry or clear this task.'
                                    };
                                }
                                return t;
                            });
                        }
                    }
                } catch (e) {}
            }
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
        <div class="downloader-page-wrapper">
            <!-- Consistent Top Control Bar -->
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
                                <span class="breadcrumb-link" style="color: var(--text-primary); font-weight: 600;">Video Downloader</span>
                            </span>
                        </div>
                    </div>

                    <!-- Centered Mode Navigation & Engine Status Indicators -->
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

                            <button type="button" class="toolbar-fav-btn active" aria-label="Video Downloader (Active)" title="Video Downloader (yt-dlp & ffmpeg)">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-stats')" aria-label="Usage Statistics and Analytics" title="Usage Statistics & Analytics">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="$emit('go-coyote')" aria-label="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)" title="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                                </svg>
                            </button>

                            <button type="button" class="toolbar-fav-btn" @click="isSettingsOpen = true" aria-label="Interface Theme and Appearance Settings" title="Interface Theme & Appearance Settings">
                                <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>
                                </svg>
                            </button>
                        </div>

                        <!-- Engine Status Readout -->
                        <div class="downloader-engine-pills">
                            <span class="engine-badge" :class="{ on: toolStatus.ytDlp && toolStatus.ytDlp.available }" :title="toolStatus.ytDlp?.version || 'yt-dlp CLI'">
                                yt-dlp
                            </span>
                            <span class="engine-badge" :class="{ on: toolStatus.ffmpeg && toolStatus.ffmpeg.available }" :title="toolStatus.ffmpeg?.version || 'ffmpeg CLI'">
                                ffmpeg
                            </span>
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

            <!-- Centered Downloader Hub Container -->
            <div class="downloader-hub-container">
                <div class="downloader-hub-header">
                    <div class="downloader-hub-title-row">
                        <span class="downloader-hub-icon-badge">
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                            </svg>
                        </span>
                        <h2>Video & Clip Downloader</h2>
                    </div>
                    <p>Download videos or cut & recombine timestamp clips directly into your library using <code>yt-dlp</code> and <code>ffmpeg</code></p>
                </div>

                <!-- Missing Tool Alert Banner -->
                <div
                    v-if="missingToolsList.length > 0"
                    class="seal-error-note"
                    role="alert"
                    style="margin-bottom: 14px; padding: 10px 14px; border-radius: 10px; background: var(--danger-bg, rgba(239, 68, 68, 0.14)); border: 1px solid var(--danger-border, rgba(239, 68, 68, 0.4)); color: var(--danger-text, #fca5a5); display: flex; align-items: center; justify-content: space-between; gap: 12px;"
                >
                    <span>
                        <strong>Missing required tool{{ missingToolsList.length > 1 ? 's' : '' }}:</strong>
                        {{ missingToolsList.join(' & ') }}.
                        Install {{ missingToolsList.length > 1 ? 'them' : 'it' }} on your PATH (or configure <code>YT_DLP_PATH</code> / <code>FFMPEG_PATH</code>) to enable downloading and clip cutting.
                    </span>
                    <button type="button" class="downloader-ui-btn" style="height: 28px; font-size: 0.72rem;" @click="checkTools">Re-check</button>
                </div>

                <!-- Main Workspace -->
                <div class="downloader-main-workspace">
                <!-- Left Column: Download Composer & Clip Cutter -->
                <div class="seal-composer-column">
                    <div class="seal-card">
                        <div class="seal-card-header">
                            <div class="seal-header-icon">
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                                </svg>
                            </div>
                            <div>
                                <h2>Download Video & Cut Clips</h2>
                                <p>Fetch video content with <code>yt-dlp</code> and slice or recombine clip segments with <code>ffmpeg</code></p>
                            </div>
                        </div>

                        <!-- 1. Video URL Input -->
                        <div class="seal-section">
                            <label class="seal-field-label">1. Video URL</label>
                            <div class="seal-url-input-row">
                                <input
                                    type="text"
                                    class="seal-url-input"
                                    v-model="url"
                                    placeholder="https://www.youtube.com/watch?v=... or any yt-dlp supported URL"
                                    @keydown.enter="startDownload"
                                >
                                <button type="button" class="downloader-ui-btn" @click="pasteFromClipboard" title="Paste URL from clipboard">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
                                        <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
                                    </svg>
                                    <span>Paste</span>
                                </button>
                                <button
                                    type="button"
                                    class="downloader-ui-btn primary-subtle"
                                    @click="inspectUrlMetadata"
                                    :disabled="!url.trim() || isFetchingMetadata || !isYtDlpAvailable"
                                    title="Inspect video title and duration via yt-dlp"
                                >
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                        <circle cx="11" cy="11" r="8"></circle>
                                        <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                                    </svg>
                                    <span>{{ isFetchingMetadata ? 'Inspecting...' : 'Inspect' }}</span>
                                </button>
                            </div>

                            <!-- Metadata Preview Banner -->
                            <div v-if="fetchedMetadata" class="seal-metadata-preview">
                                <img v-if="fetchedMetadata.thumbnail" :src="fetchedMetadata.thumbnail" alt="thumb" class="seal-meta-thumb">
                                <div class="seal-meta-info">
                                    <div class="seal-meta-title">{{ fetchedMetadata.title }}</div>
                                    <div class="seal-meta-sub">
                                        <span v-if="fetchedMetadata.uploader">{{ fetchedMetadata.uploader }}</span>
                                        <span v-if="fetchedMetadata.duration"> • {{ formatDuration(fetchedMetadata.duration) }}</span>
                                        <span v-if="fetchedMetadata.extractor"> • {{ fetchedMetadata.extractor }}</span>
                                    </div>
                                </div>
                            </div>
                            <div v-if="metadataError" class="seal-error-note">{{ metadataError }}</div>
                        </div>

                        <!-- Format & Quality Presets + Compact Optional Triggers -->
                        <div class="seal-section">
                            <div style="display: flex; flex-direction: column; gap: 10px;">
                                <div>
                                    <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
                                        <label class="seal-field-label" style="margin-bottom: 0;">Format & Quality Preset</label>
                                        <span class="seal-hint-text" style="font-size: 0.74rem;">{{ selectedFormatPresetObj.desc }}</span>
                                    </div>
                                    <div class="downloader-preset-pills">
                                        <button
                                            v-for="fp in formatPresets"
                                            :key="fp.id"
                                            type="button"
                                            class="downloader-preset-btn"
                                            :class="{ active: formatPreset === fp.id }"
                                            @click="formatPreset = fp.id"
                                            :title="fp.fullLabel + ' — ' + fp.desc"
                                        >
                                            <span>{{ fp.label }}</span>
                                        </button>
                                    </div>
                                </div>

                                <!-- Compact Inline Triggers for Custom Filename & Cut Clip Points -->
                                <div
                                    v-if="(isKeepingOriginalFile && !showCustomTitleInput) || !enableClipCutting"
                                    class="downloader-compact-options-bar"
                                >
                                    <button
                                        v-if="isKeepingOriginalFile && !showCustomTitleInput"
                                        type="button"
                                        class="downloader-mini-option-btn"
                                        @click="openCustomTitleInput"
                                        title="Set a custom filename for the saved video file"
                                    >
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <path d="M12 20h9"></path>
                                            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
                                        </svg>
                                        <span>+ Custom Filename</span>
                                    </button>
                                    <button
                                        v-if="!enableClipCutting"
                                        type="button"
                                        class="downloader-mini-option-btn"
                                        :disabled="!isFfmpegAvailable"
                                        @click="addClipSegment"
                                        title="Cut one or more timestamp ranges from this video"
                                    >
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <circle cx="6" cy="6" r="3"></circle>
                                            <circle cx="6" cy="18" r="3"></circle>
                                            <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                                            <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                                            <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
                                        </svg>
                                        <span>+ Clip Point</span>
                                    </button>
                                </div>

                                <!-- On-Demand Custom Filename Input (Shown ONLY when user clicked trigger AND is keeping the original file) -->
                                <div v-if="isKeepingOriginalFile && showCustomTitleInput" class="seal-compact-custom-title-row">
                                    <label class="seal-field-label" style="margin-bottom: 0; white-space: nowrap; font-size: 0.72rem;">Custom Filename</label>
                                    <input
                                        ref="customTitleInputEl"
                                        type="text"
                                        class="seal-text-input"
                                        style="height: 34px; padding: 5px 10px; font-size: 0.82rem;"
                                        v-model="customTitle"
                                        placeholder="Leave blank to use video title..."
                                        @keydown.escape.prevent="closeCustomTitleInput"
                                    >
                                    <button
                                        type="button"
                                        class="clip-inline-icon-btn"
                                        @click="closeCustomTitleInput"
                                        title="Hide Custom Filename"
                                    >
                                        ✕
                                    </button>
                                </div>
                            </div>
                        </div>

                        <!-- 2. On-Demand Clip Points Box (Hidden unless the user indicates they want clip points) -->
                        <div v-if="enableClipCutting" class="seal-section seal-clips-section">
                            <div class="seal-clips-header">
                                <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                                    <label class="seal-field-label" style="margin-bottom: 0;">Clip Points</label>
                                    <label
                                        class="seal-checkbox-row styled-checkbox-pill"
                                        :class="{ 'is-checked': keepFullVideo }"
                                        title="Keep the full uncut video in files/clips/ alongside the cut clips"
                                    >
                                        <input type="checkbox" class="seal-custom-checkbox-input" v-model="keepFullVideo">
                                        <span>Keep Original File</span>
                                    </label>
                                </div>
                                <div style="display: flex; align-items: center; gap: 6px;">
                                    <button
                                        type="button"
                                        class="downloader-mini-option-btn primary"
                                        @click="addClipSegment"
                                        title="Add another timestamp clip range"
                                    >
                                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                            <circle cx="6" cy="6" r="3"></circle>
                                            <circle cx="6" cy="18" r="3"></circle>
                                            <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                                            <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                                            <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
                                        </svg>
                                        <span>+ Clip Point</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="clip-inline-icon-btn"
                                        @click="disableClipCutting"
                                        title="Close & clear clip points"
                                    >
                                        ✕
                                    </button>
                                </div>
                            </div>

                            <div class="seal-clip-rows">
                                <div
                                    v-for="(clip, idx) in clips"
                                    :key="clip.id || idx"
                                    class="seal-clip-row"
                                >
                                    <span class="seal-clip-badge">#{{ idx + 1 }}</span>

                                    <!-- Clip Name Field: Shown ONLY if ungrouped OR if this is the FIRST clip in its Combine Group -->
                                    <div v-if="isFirstClipInGroup(idx)" class="seal-clip-field name-field">
                                        <label>{{ clip.group ? ('Group Name (' + clip.group + ')') : 'Clip Name' }}</label>
                                        <input
                                            type="text"
                                            class="seal-text-input"
                                            v-model="clip.name"
                                            :placeholder="'clip_' + (idx + 1)"
                                        >
                                    </div>
                                    <div v-else class="seal-clip-field name-field">
                                        <label>{{ clip.group }} Member</label>
                                        <div class="grouped-name-pill" :title="'Recombined output file uses the name of the first clip in ' + clip.group">
                                            <span>Uses <strong>{{ getGroupFirstClipName(clip.group) }}</strong></span>
                                        </div>
                                    </div>

                                    <div class="seal-clip-field time-field">
                                        <label>Start</label>
                                        <input
                                            type="text"
                                            class="seal-text-input"
                                            v-model="clip.startTime"
                                            placeholder="00:00"
                                        >
                                    </div>
                                    <div class="seal-clip-field time-field">
                                        <label>Stop</label>
                                        <input
                                            type="text"
                                            class="seal-text-input"
                                            v-model="clip.endTime"
                                            placeholder="00:30"
                                        >
                                    </div>

                                    <!-- Compact Combine Group Trigger (Turns Itself Directly Into Dropdown When Clicked) -->
                                    <div class="seal-clip-field group-field">
                                        <label title="Assign 2+ clips to the same group to concatenate them together">Combine</label>
                                        <button
                                            v-if="!clip.group && !clip.showGroupDropdown"
                                            type="button"
                                            class="downloader-ui-btn clip-group-compact-btn"
                                            @click="activateClipGroupDropdown(clip)"
                                            title="Add this clip to a Combine Group"
                                        >
                                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
                                                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
                                            </svg>
                                            <span>+ Group</span>
                                        </button>
                                        <select
                                            v-else
                                            class="sort-select seal-select"
                                            v-model="clip.group"
                                            @change="onClipGroupSelectChange(clip)"
                                            style="width: 112px !important; height: 36px !important; padding: 0 24px 0 9px !important; font-size: 0.78rem !important;"
                                        >
                                            <option value="">— None —</option>
                                            <option value="Group A">Group A</option>
                                            <option value="Group B">Group B</option>
                                            <option value="Group C">Group C</option>
                                            <option value="Group D">Group D</option>
                                        </select>
                                    </div>

                                    <!-- Inline Remove Clip Point Button -->
                                    <button
                                        type="button"
                                        class="remove-from-pl-btn seal-clip-remove"
                                        @click="removeClipSegment(idx)"
                                        title="Remove clip range"
                                    >
                                        ✕
                                    </button>
                                </div>
                            </div>
                        </div>

                        <!-- 3. Initiate Download CTA -->
                        <div class="seal-actions-footer">
                            <button
                                type="button"
                                class="btn-pl-control btn-pl-play seal-download-cta"
                                :disabled="!url.trim() || !isYtDlpAvailable || (validClipSegmentsCount > 0 && !isFfmpegAvailable)"
                                @click="startDownload"
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                                </svg>
                                <span v-if="validClipSegmentsCount > 0">
                                    Download & Cut {{ validClipSegmentsCount }} Clip{{ validClipSegmentsCount === 1 ? '' : 's' }}
                                </span>
                                <span v-else>
                                    Start Download to Library
                                </span>
                            </button>
                        </div>
                    </div>
                </div>

                <!-- Right Column: Active Download Queue & Completed History -->
                <div class="seal-queue-column">
                    <div class="seal-card seal-queue-card">
                        <div class="seal-queue-header">
                            <div>
                                <h3>Download Queue & History</h3>
                                <span class="seal-hint-text">
                                    {{ activeDownloadsCount }} active • {{ downloadTasks.length }} total tasks
                                </span>
                            </div>
                            <button
                                v-if="downloadTasks.length > 0"
                                type="button"
                                class="downloader-ui-btn"
                                style="height: 30px; font-size: 0.74rem; padding: 0 10px;"
                                @click="clearCompletedTasks"
                            >
                                Clear Finished
                            </button>
                        </div>

                        <div v-if="downloadTasks.length === 0" class="seal-empty-queue">
                            <svg width="42" height="42" viewBox="0 0 24 24" fill="currentColor" style="opacity: 0.28; margin-bottom: 10px;">
                                <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                            </svg>
                            <p>No downloads yet</p>
                            <span>Paste a video URL on the left to download full videos or cut custom timestamp clips directly into your library.</span>
                        </div>

                        <div v-else class="seal-task-list">
                            <div
                                v-for="task in downloadTasks"
                                :key="task.jobId"
                                class="seal-task-item"
                                :class="'status-' + task.status"
                            >
                                <div class="seal-task-top">
                                    <div class="seal-task-title-group">
                                        <span class="seal-task-title" :title="task.url">{{ task.title }}</span>
                                        <span class="seal-task-url">{{ task.url }}</span>
                                    </div>
                                    <div class="seal-task-badges">
                                        <span class="seal-status-pill" :class="task.status">
                                            {{ task.status === 'downloading' ? ('Downloading ' + task.progress + '%') :
                                               (task.status === 'cutting' ? 'Cutting Clips (ffmpeg)' :
                                               (task.status === 'completed' ? 'Saved to Library' :
                                               (task.status === 'cancelled' ? 'Cancelled' :
                                               (task.status === 'interrupted' ? 'Interrupted' : 'Error')))) }}
                                        </span>
                                        <button
                                            v-if="task.status === 'downloading' || task.status === 'cutting'"
                                            type="button"
                                            class="remove-from-pl-btn"
                                            @click="cancelTask(task)"
                                            title="Cancel Download"
                                        >
                                            Stop
                                        </button>
                                        <template v-else>
                                            <button
                                                type="button"
                                                class="task-retry-btn"
                                                @click="retryTask(task)"
                                                title="Retry this download operation"
                                            >
                                                ↻ Retry
                                            </button>
                                            <button
                                                type="button"
                                                class="remove-from-pl-btn"
                                                @click="removeTask(task.jobId)"
                                                title="Remove from list"
                                            >
                                                ✕
                                            </button>
                                        </template>
                                    </div>
                                </div>

                                <!-- Progress Bar -->
                                <div class="seal-progress-track">
                                    <div
                                        class="seal-progress-fill"
                                        :class="task.status"
                                        :style="{ width: (task.status === 'completed' ? 100 : (task.progress || 0)) + '%' }"
                                    ></div>
                                </div>

                                <div class="seal-task-meta">
                                    <span>{{ task.createdAt }} • {{ task.formatPreset }}<template v-if="task.clipCount"> • {{ task.clipCount }} clip(s)</template></span>
                                    <span v-if="task.speed || task.eta">
                                        {{ task.speed }} <template v-if="task.eta">• ETA {{ task.eta }}</template>
                                    </span>
                                    <button type="button" class="seal-log-toggle" @click="task.showLogs = !task.showLogs">
                                        {{ task.showLogs ? 'Hide Log ▲' : 'Console Log ▼' }}
                                    </button>
                                </div>

                                <div v-if="task.error" class="seal-error-note" style="margin-top: 6px;">
                                    {{ task.error }}
                                </div>

                                <!-- Output Files Chips -->
                                <div v-if="task.outputFiles && task.outputFiles.length > 0" class="seal-output-files">
                                    <button
                                        v-for="f in task.outputFiles"
                                        :key="f"
                                        type="button"
                                        class="seal-output-chip"
                                        @click="openDownloadedFile(f)"
                                        :title="'Play ' + f"
                                    >
                                        ▶ {{ getBaseName(f) }}
                                    </button>
                                </div>

                                <!-- Collapsible CLI Log Output -->
                                <div v-if="task.showLogs && task.logs && task.logs.length > 0" class="seal-cli-log">
                                    <div v-for="(line, lIdx) in task.logs" :key="lIdx" class="seal-cli-line">{{ line }}</div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                </div>
            </div>

            <theme-settings-modal
                :visible="isSettingsOpen"
                :themes="themes"
                :current-theme="currentTheme"
                @close="isSettingsOpen = false"
                @select-theme="setTheme"
            ></theme-settings-modal>
        </div>
    `
};

export { downloader };
export default downloader;
if (typeof window !== 'undefined') {
    window.downloader = downloader;
}
