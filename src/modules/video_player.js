import { SHARED_UI_COMPONENTS } from '../components/index.js';
import { BlobUrlLruCache, getGlobalBlobUrlCache } from '../services/BlobUrlLruCache.js';
import { resolvePlaylistItems } from '../services/SmartPlaylistEngine.js';

export { BlobUrlLruCache };

const video_player = {
    components: {
        ...SHARED_UI_COMPONENTS
    },
    props: ['nowPlaying'],
    emits: ['go-home'],
    data() {
        return {
            plContextMenu: {
                visible: false,
                x: 0,
                y: 0,
                targetFile: null,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            },
            vid: '',
            playlist: [],
            basePlaylist: [],
            metaPlaylist: null,
            allPlaylists: [],
            currentIndex: 0,
            playlistName: '',
            isShuffle: false,
            new_tag: '',
            tags: [],
            viewCount: 0,
            isFavorited: false,
            availableTags: [],
            tagSuggestionsOpen: false,
            tagAutocompleteIndex: -1,
            video_playlists: [],
            showCreatePlaylistInput: false,
            newPlaylistName: '',

            // Custom Video Controls State (Inspired by Sound Browser Bottom Player Bar)
            isPlaying: true,
            videoCurrentTime: 0,
            videoDuration: 0,
            videoProgress: 0,
            videoVolume: 0.9,
            preMuteVolume: 0.9,
            playbackRate: 1.0,
            videoLoop: 'all', // 'none' | 'all' | 'one'
            isPlayerBarCollapsed: false,
            currentWatchEndedCount: 0,
            _activeWatchVid: '',

            // Media Extraction Studio (Cut/Recombine Video Clips, Soundbites & Frame Images)
            isExtractionPanelOpen: false,
            extractionClips: [
                { id: 'vc_1', name: '', startTime: '0:00', endTime: '0:10', group: '', showGroupSelect: false }
            ],
            extractionRecombineGroups: true,
            extractionKeepIndividualClips: false,
            isCuttingVideoClips: false,
            soundbiteStartTime: '0:00',
            soundbiteEndTime: '0:10',
            soundbiteName: '',
            isExtractingAudio: false,
            frameTimestamp: '0:00',
            frameImageName: '',
            isExtractingFrame: false,
            extractionStatusMsg: '',
            extractionStatusType: 'success', // 'success' | 'error'

            // Traditional Player Overlay & Inactivity States
            controlsVisible: true,
            hideControlsTimer: null,
            _lastActivityTime: 0,
            isDrawerOpen: false,
            hasVideoError: false,
            retryCount: 0,
            useMediaProtocolFallback: false,
            isTranscodingFallback: false,
            streamCacheBuster: 0,
            blobVideoUrl: '',
            repairedVideoPath: '',

            // Window controls
            isWindowMaximized: false,
            isWindowCollapsed: false,
            _bridgeMessageHandler: null,
            _windowStateHandler: null,
            _playlistsUpdatedHandler: null
        };
    },
    computed: {
        isPlaylist() {
            return Array.isArray(this.playlist) && this.playlist.length > 0;
        },
        hasMultipleVideos() {
            return this.isPlaylist && this.playlist.length > 1;
        },
        fileName() {
            return this.get_name(this.vid || '');
        },
        filePath() {
            return (this.vid || '').replace(/[/\\]/g, ' › ');
        },
        playlistProgress() {
            if (!this.isPlaylist) return '';
            return `${this.currentIndex + 1} / ${this.playlist.length}`;
        },
        currentVideoSrc() {
            if (this.blobVideoUrl) return this.blobVideoUrl;
            const targetPath = this.repairedVideoPath || this.vid;
            const base = this.cleanVideoSrc(targetPath);
            if (!base) return "";
            if (typeof window !== 'undefined' && window._hypnostationBlobUrlCache && window._hypnostationBlobUrlCache.has(base)) {
                return window._hypnostationBlobUrlCache.get(base);
            }
            if ((this.useMediaProtocolFallback || (typeof window !== 'undefined' && window.electronAPI)) && !base.startsWith("media://") && !base.startsWith("http://") && !base.startsWith("https://") && !base.startsWith("blob:")) {
                const cleanRel = base.replace(/^file:\/\/+/, "").replace(/^\/+/, "");
                const encoded = cleanRel.split('/').map(seg => {
                    try { return encodeURIComponent(decodeURIComponent(seg)); } catch (_) { return encodeURIComponent(seg); }
                }).join('/');
                return "media://local/" + encoded + (this.streamCacheBuster ? ("?v=" + this.streamCacheBuster) : "");
            }
            if (this.streamCacheBuster && !base.includes("?")) {
                return base + "?v=" + this.streamCacheBuster;
            }
            return base;
        },
        tagSuggestions() {
            if (!this.new_tag || !this.new_tag.trim()) return [];
            const q = this.new_tag.trim().toLowerCase().replace(/^#/, '');
            if (!q) return [];
            const current = (this.tags || []).map(t => String(t).toLowerCase());
            return (this.availableTags || [])
                .filter(t => t && t.toLowerCase().includes(q) && !current.includes(t.toLowerCase()))
                .slice(0, 8);
        },
        nonMetaPlaylists() {
            return (this.video_playlists || []).filter(p => !p.is_meta && !p.is_smart);
        },
        currentVideoPlaylists() {
            if (!this.vid) return [];
            return (this.video_playlists || []).filter(p => !p.is_meta && !p.is_smart && Array.isArray(p.videos) && p.videos.includes(this.vid));
        },
        validExtractionClipsCount() {
            if (!Array.isArray(this.extractionClips)) return 0;
            return this.extractionClips.filter(c => c && (String(c.startTime || '').trim() !== '' || String(c.endTime || '').trim() !== '')).length;
        },
        extractionGroupedClipSummary() {
            if (!Array.isArray(this.extractionClips)) return [];
            const counts = new Map();
            const firstNames = new Map();
            for (let i = 0; i < this.extractionClips.length; i++) {
                const c = this.extractionClips[i];
                if (!c || (!String(c.startTime || '').trim() && !String(c.endTime || '').trim())) continue;
                const grp = String(c.group || '').trim();
                if (grp) {
                    counts.set(grp, (counts.get(grp) || 0) + 1);
                    if (!firstNames.has(grp)) {
                        firstNames.set(grp, String(c.name || '').trim() || `clip_${i + 1}`);
                    }
                }
            }
            const res = [];
            for (const [name, count] of counts.entries()) {
                res.push({ name, count, outputName: firstNames.get(name) || name });
            }
            return res;
        }
    },
    watch: {
        nowPlaying: {
            immediate: true,
            handler(newVal) {
                this.parseNowPlaying(newVal);
            }
        },
        vid(newVid) {
            this.onVidChanged(newVid);
        }
    },
    mounted() {
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.addEventListener === 'function') {
            this._bridgeMessageHandler = (msg) => {
                let data = msg.data;
                try {
                    data = typeof data === 'string' ? JSON.parse(data) : data;
                } catch (e) { return; }
                switch (data.arg) {
                    case 'F_TAGS_R':
                        this.tags = data.tags || [];
                        this.isFavorited = this.tags.some(t => String(t).toLowerCase() === 'favorited');
                        break;
                    case 'VIEW_COUNT_R':
                        if (data.path === this.vid && data.view_count !== undefined) {
                            this.viewCount = Number(data.view_count) || 0;
                        }
                        break;
                }
            };
            bridge.addEventListener("message", this._bridgeMessageHandler);
        }

        window.addEventListener('keydown', this.handleKeydown);

        if (typeof window !== 'undefined') {
            this._windowStateHandler = (e) => {
                if (e.detail && e.detail.isMaximized !== undefined) this.isWindowMaximized = e.detail.isMaximized;
                if (e.detail && e.detail.isCollapsed !== undefined) this.isWindowCollapsed = e.detail.isCollapsed;
            };
            window.addEventListener('hypnostation-window-state', this._windowStateHandler);

            this._playlistsUpdatedHandler = (e) => {
                this.video_playlists = e.detail || [];
            };
            window.addEventListener('hypnostation-video-playlists-updated', this._playlistsUpdatedHandler);

            if (window.electronAPI && typeof window.electronAPI.isWindowMaximized === 'function') {
                window.electronAPI.isWindowMaximized().then(isMax => {
                    this.isWindowMaximized = !!isMax;
                }).catch(() => {});
            }
        }

        this.ensureExtractionStudioStyles();
        const blobCache = getGlobalBlobUrlCache();
        if (blobCache && typeof blobCache.registerProtectedUrlsProvider === 'function') {
            this._blobCacheProtectedCleanup = blobCache.registerProtectedUrlsProvider(() => this.blobVideoUrl || '');
        }
        this.loadAvailableTags();
        this.loadVideoPlaylists();
        this.resetControlsTimer();
        if (this.vid) {
            if (this._activeWatchVid === this.vid) {
                this.startCurrentVideoPlayback();
            } else {
                this.onVidChanged(this.vid);
            }
        }
    },
    beforeUnmount() {
        if (this.vid && this.videoDuration >= 60 && typeof window !== 'undefined' && window.dataService && typeof window.dataService.setLastPosition === 'function') {
            const posToSave = (this.videoDuration - (this.videoCurrentTime || 0) <= 10) ? 0 : (this.videoCurrentTime || 0);
            window.dataService.setLastPosition(this.vid, posToSave).catch(() => {});
        }
        if (this.$refs.videoEl) {
            try {
                this.$refs.videoEl.muted = true;
                this.$refs.videoEl.pause();
                this.$refs.videoEl.removeAttribute('src');
                this.$refs.videoEl.load();
            } catch (e) {}
        }
        if (typeof this._blobCacheProtectedCleanup === 'function') {
            this._blobCacheProtectedCleanup();
            this._blobCacheProtectedCleanup = null;
        }
        this.revokeBlobVideoUrl();
        window.removeEventListener('keydown', this.handleKeydown);
        if (typeof window !== 'undefined') {
            if (this._windowStateHandler) {
                window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
            }
            if (this._playlistsUpdatedHandler) {
                window.removeEventListener('hypnostation-video-playlists-updated', this._playlistsUpdatedHandler);
            }
        }
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.removeEventListener === 'function' && this._bridgeMessageHandler) {
            bridge.removeEventListener("message", this._bridgeMessageHandler);
        }
        if (this.hideControlsTimer) {
            clearTimeout(this.hideControlsTimer);
        }
    },
    methods: {
        ensureExtractionStudioStyles() {
            if (typeof document === 'undefined') return;
            let styleEl = document.getElementById('hypnostation-extraction-studio-styles');
            if (!styleEl) {
                styleEl = document.createElement('style');
                styleEl.id = 'hypnostation-extraction-studio-styles';
                document.head.appendChild(styleEl);
            }
            styleEl.textContent = `
.video-extraction-studio-panel {
    width: 630px !important;
    max-width: calc(100vw - 48px) !important;
}
.extraction-studio-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
}
.extraction-studio-icon-badge {
    width: 34px;
    height: 34px;
    border-radius: 9px;
    background: rgba(74, 108, 247, 0.16);
    border: 1px solid rgba(74, 108, 247, 0.38);
    color: var(--accent-primary, #60a5fa);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
.extraction-section-title-left {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-primary, #ffffff);
}
.extraction-section-title-left svg {
    color: var(--accent-primary, #60a5fa);
    flex-shrink: 0;
}
.video-extraction-studio-panel .seal-clip-rows {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 4px;
}
.video-extraction-studio-panel .seal-clip-row {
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
.video-extraction-studio-panel .seal-clip-badge {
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
.video-extraction-studio-panel .seal-clip-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.video-extraction-studio-panel .seal-clip-field label {
    font-size: 0.7rem;
    color: var(--text-secondary, #94a3b8);
    font-weight: 600;
}
.video-extraction-studio-panel .seal-clip-field.name-field {
    flex: 1 1 110px !important;
    min-width: 90px !important;
}
.video-extraction-studio-panel .seal-clip-field.time-field.studio-time-field {
    width: 118px !important;
    flex-shrink: 0 !important;
}
.video-extraction-studio-panel .seal-clip-field.group-field {
    flex-shrink: 0 !important;
}
.video-extraction-studio-panel .seal-clip-row .seal-text-input,
.video-extraction-studio-panel .extraction-fields-row .seal-text-input {
    height: 36px !important;
    padding: 6px 9px !important;
    font-size: 0.8rem !important;
}
.video-extraction-studio-panel .ts-input-with-btn {
    display: flex;
    align-items: stretch;
    gap: 4px;
    height: 36px;
}
.video-extraction-studio-panel .ts-pick-btn {
    height: 36px !important;
    padding: 0 8px !important;
    font-size: 0.7rem !important;
    border-radius: 7px !important;
    flex-shrink: 0;
}
.video-extraction-studio-panel .grouped-name-pill {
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
.video-extraction-studio-panel .clip-group-compact-btn {
    height: 36px !important;
    padding: 0 10px !important;
    font-size: 0.75rem !important;
    border-radius: 8px !important;
    background: rgba(74, 108, 247, 0.12) !important;
    border: 1px dashed rgba(74, 108, 247, 0.42) !important;
    color: var(--accent-primary, #60a5fa) !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 5px !important;
    cursor: pointer !important;
    white-space: nowrap !important;
}
.video-extraction-studio-panel .clip-group-compact-btn:hover {
    background: rgba(74, 108, 247, 0.24) !important;
    border-style: solid !important;
    color: #ffffff !important;
}
.video-extraction-studio-panel .seal-clip-remove {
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
`;
        },
        cleanVideoSrc(rawPath) {
            if (!rawPath) return '';
            let str = String(rawPath).trim();
            if (!str) return '';
            str = str.replace(/\\+/g, '/');
            if (str.includes('://')) {
                const parts = str.split('://');
                str = parts[0] + '://' + parts[1].replace(/\/+/g, '/');
            } else {
                str = str.replace(/\/+/g, '/');
            }
            return str;
        },
        flattenMetaPlaylist(metaPl, allPlaylists, visited = new Set()) {
            return resolvePlaylistItems(
                metaPl,
                allPlaylists || this.video_playlists || [],
                { mediaMode: 'video' },
                visited
            );
        },
        rebuildPlaylistForNextLoop() {
            const prevLast = (this.playlist && this.playlist.length > 0) ? this.playlist[this.playlist.length - 1] : null;
            if (this.metaPlaylist && this.metaPlaylist.is_meta) {
                const pools = (this.allPlaylists && this.allPlaylists.length > 0) ? this.allPlaylists : (this.video_playlists || []);
                const fresh = this.flattenMetaPlaylist(this.metaPlaylist, pools);
                if (fresh.length > 0) {
                    if (this.isShuffle) {
                        for (let i = fresh.length - 1; i > 0; i--) {
                            const j = Math.floor(Math.random() * (i + 1));
                            [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
                        }
                    }
                    this.playlist = fresh;
                }
            } else if (this.isShuffle && this.playlist && this.playlist.length > 1) {
                const fresh = [...(this.basePlaylist && this.basePlaylist.length > 0 ? this.basePlaylist : this.playlist)];
                for (let i = fresh.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
                }
                if (prevLast && fresh.length > 1 && fresh[0] === prevLast) {
                    const swapIdx = 1 + Math.floor(Math.random() * (fresh.length - 1));
                    [fresh[0], fresh[swapIdx]] = [fresh[swapIdx], fresh[0]];
                }
                this.playlist = fresh;
            }
        },
        parseNowPlaying(input) {
            this.hasVideoError = false;
            this.retryCount = 0;
            if (!input) {
                this.vid = '';
                this.playlist = [];
                this.basePlaylist = [];
                this.metaPlaylist = null;
                this.allPlaylists = [];
                this.currentIndex = 0;
                this.playlistName = '';
                this.isShuffle = false;
                return;
            }

            if (Array.isArray(input)) {
                const list = input.filter(Boolean);
                this.playlist = [...list];
                this.basePlaylist = [...list];
                this.metaPlaylist = null;
                this.allPlaylists = [];
                this.currentIndex = 0;
                this.playlistName = list.length > 1 ? 'Playlist' : '';
                this.isShuffle = false;
                this.vid = list[0] || '';
            } else if (typeof input === 'object' && input.playlist) {
                this.playlist = Array.isArray(input.playlist) ? [...input.playlist] : [];
                this.basePlaylist = [...this.playlist];
                this.metaPlaylist = input.metaPlaylist || null;
                this.allPlaylists = Array.isArray(input.allPlaylists) ? [...input.allPlaylists] : [];
                this.currentIndex = typeof input.index === 'number' ? input.index : 0;
                this.playlistName = input.name || 'Playlist';
                this.isShuffle = Boolean(input.shuffle);
                if (this.currentIndex < 0 || this.currentIndex >= this.playlist.length) {
                    this.currentIndex = 0;
                }
                this.vid = this.playlist[this.currentIndex] || '';
            } else if (typeof input === 'string') {
                this.vid = input;
                this.playlist = [input];
                this.basePlaylist = [input];
                this.metaPlaylist = null;
                this.allPlaylists = [];
                this.currentIndex = 0;
                this.playlistName = '';
                this.isShuffle = false;
            }
        },
        handleKeydown(e) {
            this.onUserActivity();
            if (e.defaultPrevented) return;
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
                if (e.key === 'Escape') {
                    this.tagSuggestionsOpen = false;
                    e.target.blur();
                }
                return;
            }
            if (e.key === 'Escape') {
                if (this.plContextMenu && this.plContextMenu.visible) {
                    this.closePlaylistContextMenu();
                } else if (this.tagSuggestionsOpen) {
                    this.tagSuggestionsOpen = false;
                } else if (this.isExtractionPanelOpen) {
                    this.isExtractionPanelOpen = false;
                } else if (this.isDrawerOpen) {
                    this.isDrawerOpen = false;
                } else {
                    this.exitPlayer();
                }
            } else if (e.key === ' ' || e.code === 'Space') {
                e.preventDefault();
                this.togglePlayPause();
            } else if (e.key === 'ArrowRight' && (e.ctrlKey || e.metaKey)) {
                this.nextVideo();
            } else if (e.key === 'ArrowLeft' && (e.ctrlKey || e.metaKey)) {
                this.prevVideo();
            } else if (e.key === 'ArrowRight') {
                this.seekRelative(5);
            } else if (e.key === 'ArrowLeft') {
                this.seekRelative(-5);
            } else if (e.key === 'f' || e.key === 'F') {
                this.toggleFavorite();
            } else if (e.key === 'q' || e.key === 'Q') {
                this.toggleDrawer();
            } else if (e.key === 'e' || e.key === 'E') {
                this.toggleExtractionPanel();
            }
        },
        onUserActivity() {
            const now = Date.now();
            if (this.controlsVisible && now - this._lastActivityTime < 150) {
                return;
            }
            this._lastActivityTime = now;
            this.controlsVisible = true;
            this.resetControlsTimer();
        },
        resetControlsTimer() {
            if (this.hideControlsTimer) {
                clearTimeout(this.hideControlsTimer);
            }
            this.hideControlsTimer = setTimeout(() => {
                if (!this.isDrawerOpen && !this.isExtractionPanelOpen) {
                    this.controlsVisible = false;
                }
            }, 2500);
        },
        onMouseLeave() {
            if (!this.isDrawerOpen && !this.isExtractionPanelOpen) {
                this.controlsVisible = false;
            }
        },
        toggleDrawer() {
            this.isDrawerOpen = !this.isDrawerOpen;
            this.controlsVisible = true;
            if (this.isDrawerOpen) {
                if (this.hideControlsTimer) clearTimeout(this.hideControlsTimer);
            } else {
                this.resetControlsTimer();
            }
        },
        toggleExtractionPanel() {
            this.isExtractionPanelOpen = !this.isExtractionPanelOpen;
            this.controlsVisible = true;
            if (this.isExtractionPanelOpen) {
                const cur = this.formatTime(this.videoCurrentTime || 0);
                this.frameTimestamp = cur;
                this.soundbiteStartTime = cur;
                const stopSec = Math.min(this.videoDuration || (this.videoCurrentTime + 10), (this.videoCurrentTime || 0) + 10);
                this.soundbiteEndTime = this.formatTime(stopSec);
                if (this.hideControlsTimer) clearTimeout(this.hideControlsTimer);
            } else {
                this.resetControlsTimer();
            }
        },

        // ==================== CUSTOM VIDEO TRANSPORT & SCRUBBER CONTROLS ====================
        formatTime(seconds) {
            if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
            const hrs = Math.floor(seconds / 3600);
            const mins = Math.floor((seconds % 3600) / 60);
            const secs = Math.floor(seconds % 60);
            if (hrs > 0) {
                return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
            }
            return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
        },
        onVideoTimeUpdate() {
            const v = this.$refs.videoEl;
            if (!v) return;
            this.videoCurrentTime = v.currentTime || 0;
            if (this.videoDuration > 0) {
                this.videoProgress = (this.videoCurrentTime / this.videoDuration) * 100;
            }
            // Sprint 4: Throttle-persist last_position every 5s for long videos (>= 60s)
            if (this.vid && this.videoDuration >= 60) {
                const now = Date.now();
                if (!this._lastPositionSavedAt || (now - this._lastPositionSavedAt) >= 5000) {
                    this._lastPositionSavedAt = now;
                    const posToSave = (this.videoDuration - this.videoCurrentTime <= 10) ? 0 : this.videoCurrentTime;
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setLastPosition === 'function') {
                        window.dataService.setLastPosition(this.vid, posToSave).catch(() => {});
                    }
                }
            }
        },
        onVideoLoadedMetadata() {
            const v = this.$refs.videoEl;
            if (!v) return;
            this.videoDuration = v.duration || 0;
            v.volume = this.videoVolume;
            v.playbackRate = this.playbackRate;

            const targetVid = this.vid;
            if (targetVid && this.videoDuration > 0 && typeof window !== 'undefined' && window.dataService) {
                // Opportunistically populate duration metadata in SQLite
                if (typeof window.dataService.setDuration === 'function') {
                    window.dataService.setDuration(targetVid, this.videoDuration).catch(() => {});
                }
                // Sprint 4: Restore saved last_position for long videos (>= 60s)
                if (this.videoDuration >= 60 && typeof window.dataService.getLastPosition === 'function') {
                    window.dataService.getLastPosition(targetVid).then((savedPos) => {
                        if (this.vid !== targetVid) return;
                        const curV = this.$refs.videoEl;
                        if (curV && savedPos > 5 && savedPos < (this.videoDuration - 10) && (curV.currentTime || 0) < 3) {
                            try { curV.currentTime = savedPos; } catch (_) {}
                        }
                    }).catch(() => {});
                }
            }
        },
        onSeekVideoScrubber(event) {
            const v = this.$refs.videoEl;
            if (!v || !this.videoDuration) return;
            const progress = parseFloat(event.target.value);
            const targetTime = (progress / 100) * this.videoDuration;
            v.currentTime = targetTime;
            this.videoCurrentTime = targetTime;
            this.videoProgress = progress;
        },
        seekRelative(deltaSec) {
            const v = this.$refs.videoEl;
            if (!v) return;
            const next = Math.max(0, Math.min(this.videoDuration || Infinity, (v.currentTime || 0) + deltaSec));
            v.currentTime = next;
            this.videoCurrentTime = next;
        },
        onVideoVolumeChange(event) {
            const vol = parseFloat(event.target.value);
            this.videoVolume = isNaN(vol) ? 0.9 : Math.max(0, Math.min(1, vol));
            if (this.$refs.videoEl) {
                this.$refs.videoEl.volume = this.videoVolume;
                this.$refs.videoEl.muted = (this.videoVolume === 0);
            }
        },
        toggleMuteVideoVolume() {
            if (this.videoVolume > 0) {
                this.preMuteVolume = this.videoVolume;
                this.onVideoVolumeChange({ target: { value: 0 } });
            } else {
                this.onVideoVolumeChange({ target: { value: this.preMuteVolume || 0.9 } });
            }
        },
        cycleVideoLoop() {
            if (this.videoLoop === 'all') {
                this.videoLoop = 'one';
            } else if (this.videoLoop === 'one') {
                this.videoLoop = 'none';
            } else {
                this.videoLoop = 'all';
            }
        },
        setPlaybackRate(rate) {
            const r = Number(rate) || 1.0;
            this.playbackRate = r;
            if (this.$refs.videoEl) {
                this.$refs.videoEl.playbackRate = r;
            }
        },
        togglePlayerBarCollapse() {
            this.isPlayerBarCollapsed = !this.isPlayerBarCollapsed;
        },

        // ==================== VIDEO CLIP CUTTING, RECOMBINATION, SOUNDBITE & FRAME EXTRACTION ====================
        addExtractionClipSegment() {
            if (!Array.isArray(this.extractionClips)) this.extractionClips = [];
            const cur = this.formatTime(this.videoCurrentTime || 0);
            const end = this.formatTime(Math.min(this.videoDuration || (this.videoCurrentTime + 10), (this.videoCurrentTime || 0) + 10));
            this.extractionClips.push({
                id: 'vc_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: '',
                startTime: cur,
                endTime: end,
                group: '',
                showGroupSelect: false
            });
        },
        removeExtractionClipSegment(idx) {
            if (!Array.isArray(this.extractionClips)) return;
            if (this.extractionClips.length <= 1) {
                this.extractionClips = [{
                    id: 'vc_' + Date.now(),
                    name: '',
                    startTime: '0:00',
                    endTime: '0:10',
                    group: '',
                    showGroupSelect: false
                }];
                return;
            }
            this.extractionClips.splice(idx, 1);
        },
        isFirstClipInGroup(idx) {
            if (!Array.isArray(this.extractionClips) || !this.extractionClips[idx]) return true;
            const grp = String(this.extractionClips[idx].group || '').trim();
            if (!grp) return true;
            for (let i = 0; i < idx; i++) {
                const prev = this.extractionClips[i];
                if (prev && String(prev.group || '').trim() === grp) {
                    return false;
                }
            }
            return true;
        },
        getGroupFirstClipName(groupName, fallbackIdx = 0) {
            const grp = String(groupName || '').trim();
            if (!grp || !Array.isArray(this.extractionClips)) return `clip_${fallbackIdx + 1}`;
            for (let i = 0; i < this.extractionClips.length; i++) {
                const c = this.extractionClips[i];
                if (c && String(c.group || '').trim() === grp) {
                    return String(c.name || '').trim() || `clip_${i + 1}`;
                }
            }
            return `clip_${fallbackIdx + 1}`;
        },
        enableExtractionClipGroupSelect(idx) {
            if (!Array.isArray(this.extractionClips) || !this.extractionClips[idx]) return;
            const clip = this.extractionClips[idx];
            clip.showGroupSelect = true;
            if (!clip.group) {
                const existingGrp = (this.extractionClips || []).find(c => c && c !== clip && c.group)?.group || 'Group A';
                clip.group = existingGrp;
            }
            if (!this.isFirstClipInGroup(idx)) {
                clip.name = '';
            }
        },
        onExtractionClipGroupChange(idx) {
            if (!Array.isArray(this.extractionClips) || !this.extractionClips[idx]) return;
            const clip = this.extractionClips[idx];
            if (!clip.group) {
                clip.showGroupSelect = false;
            } else if (!this.isFirstClipInGroup(idx)) {
                clip.name = '';
            }
        },
        clearExtractionClipGroup(idx) {
            if (!Array.isArray(this.extractionClips) || !this.extractionClips[idx]) return;
            this.extractionClips[idx].group = '';
            this.extractionClips[idx].showGroupSelect = false;
        },
        setClipSegmentStartToCurrent(idx) {
            if (this.extractionClips && this.extractionClips[idx]) {
                this.extractionClips[idx].startTime = this.formatTime(this.videoCurrentTime || 0);
            }
        },
        setClipSegmentEndToCurrent(idx) {
            if (this.extractionClips && this.extractionClips[idx]) {
                this.extractionClips[idx].endTime = this.formatTime(this.videoCurrentTime || 0);
            }
        },
        async cutAndCombineClipsFromVideo() {
            if (!this.vid) return;
            const seenGroups = new Set();
            const activeClips = [];
            for (let i = 0; i < (this.extractionClips || []).length; i++) {
                const c = this.extractionClips[i];
                if (!c || (String(c.startTime || '').trim() === '' && String(c.endTime || '').trim() === '')) continue;
                const grp = String(c.group || '').trim();
                const isFirstInGrp = !grp || !seenGroups.has(grp);
                if (grp) seenGroups.add(grp);
                activeClips.push({
                    name: isFirstInGrp ? String(c.name || '').trim() : '',
                    startTime: String(c.startTime || '').trim(),
                    endTime: String(c.endTime || '').trim(),
                    group: grp
                });
            }
            if (activeClips.length === 0) {
                this.extractionStatusType = 'error';
                this.extractionStatusMsg = 'Please enter start and stop timestamps for at least one video clip.';
                return;
            }
            this.isCuttingVideoClips = true;
            this.extractionStatusMsg = '';
            try {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.cutAndCombineVideoClips === 'function') {
                    const res = await window.dataService.cutAndCombineVideoClips({
                        videoPath: this.vid,
                        clips: activeClips,
                        recombineGroups: Boolean(this.extractionRecombineGroups),
                        keepIndividualGroupedClips: Boolean(this.extractionKeepIndividualClips)
                    });
                    if (res && res.success) {
                        const files = res.files || [];
                        const names = files.map(f => this.get_name(f)).join(', ');
                        this.extractionStatusType = 'success';
                        this.extractionStatusMsg = `Saved ${files.length} clip(s) to library: ${names}`;
                    } else {
                        this.extractionStatusType = 'error';
                        this.extractionStatusMsg = (res && res.error) ? res.error : 'Failed to cut video clips.';
                    }
                }
            } catch (err) {
                this.extractionStatusType = 'error';
                this.extractionStatusMsg = err.message || 'Video clip cutting error.';
            } finally {
                this.isCuttingVideoClips = false;
            }
        },
        setSoundbiteStartToCurrent() {
            this.soundbiteStartTime = this.formatTime(this.videoCurrentTime || 0);
        },
        setSoundbiteEndToCurrent() {
            this.soundbiteEndTime = this.formatTime(this.videoCurrentTime || 0);
        },
        setFrameTimestampToCurrent() {
            this.frameTimestamp = this.formatTime(this.videoCurrentTime || 0);
        },
        async extractSoundbiteFromVideo() {
            if (!this.vid) return;
            const start = String(this.soundbiteStartTime || '').trim();
            const stop = String(this.soundbiteEndTime || '').trim();
            if (!start || !stop) {
                this.extractionStatusType = 'error';
                this.extractionStatusMsg = 'Please enter both start and stop timestamps for the soundbite.';
                return;
            }
            this.isExtractingAudio = true;
            this.extractionStatusMsg = '';
            try {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.extractSoundbite === 'function') {
                    const res = await window.dataService.extractSoundbite({
                        videoPath: this.vid,
                        startTime: start,
                        endTime: stop,
                        outputName: (this.soundbiteName || '').trim()
                    });
                    if (res && res.success) {
                        this.extractionStatusType = 'success';
                        this.extractionStatusMsg = `Saved soundbite to ${res.filePath}`;
                        this.soundbiteName = '';
                    } else {
                        this.extractionStatusType = 'error';
                        this.extractionStatusMsg = (res && res.error) ? res.error : 'Failed to extract soundbite.';
                    }
                }
            } catch (err) {
                this.extractionStatusType = 'error';
                this.extractionStatusMsg = err.message || 'Audio extraction error.';
            } finally {
                this.isExtractingAudio = false;
            }
        },
        captureCanvasFallback() {
            try {
                const v = this.$refs.videoEl;
                if (!v || !v.videoWidth || !v.videoHeight || typeof document === 'undefined') return '';
                const canvas = document.createElement('canvas');
                canvas.width = v.videoWidth;
                canvas.height = v.videoHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
                return canvas.toDataURL('image/png');
            } catch (e) {
                return '';
            }
        },
        async extractFrameImageFromVideo() {
            if (!this.vid) return;
            const ts = String(this.frameTimestamp || '').trim() || this.formatTime(this.videoCurrentTime || 0);
            this.isExtractingFrame = true;
            this.extractionStatusMsg = '';
            try {
                const dataUrlFallback = this.captureCanvasFallback();
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.extractFrameImage === 'function') {
                    const res = await window.dataService.extractFrameImage({
                        videoPath: this.vid,
                        timestamp: ts,
                        outputName: (this.frameImageName || '').trim(),
                        dataUrlFallback
                    });
                    if (res && res.success) {
                        this.extractionStatusType = 'success';
                        this.extractionStatusMsg = `Saved frame image to ${res.filePath}`;
                        this.frameImageName = '';
                    } else {
                        this.extractionStatusType = 'error';
                        this.extractionStatusMsg = (res && res.error) ? res.error : 'Failed to extract frame image.';
                    }
                }
            } catch (err) {
                this.extractionStatusType = 'error';
                this.extractionStatusMsg = err.message || 'Frame extraction error.';
            } finally {
                this.isExtractingFrame = false;
            }
        },

        togglePlayPause() {
            const v = this.$refs.videoEl;
            if (!v) return;
            if (v.paused) {
                v.play().catch(() => {});
                this.isPlaying = true;
            } else {
                v.pause();
                this.isPlaying = false;
            }
        },
        exitPlayer() {
            this.$emit('go-home');
        },
        playIndex(index) {
            if (!this.playlist || this.playlist.length === 0) return;
            if (index < 0) index = this.playlist.length - 1;
            if (index >= this.playlist.length) index = 0;
            const prevVid = this.vid;
            this.currentIndex = index;
            this.vid = this.playlist[index];
            this.hasVideoError = false;
            this.retryCount = 0;
            if (this.vid === prevVid) {
                this.onVidChanged(this.vid, true);
            }
        },
        nextVideo() {
            if (!this.playlist || this.playlist.length === 0) return;
            if (this.currentIndex + 1 >= this.playlist.length) {
                this.rebuildPlaylistForNextLoop();
                this.playIndex(0);
                return;
            }
            this.playIndex(this.currentIndex + 1);
        },
        prevVideo() {
            if (!this.playlist || this.playlist.length <= 1) return;
            const prevIdx = (this.currentIndex - 1 + this.playlist.length) % this.playlist.length;
            this.playIndex(prevIdx);
        },
        onVideoEnded() {
            // Increment playthrough completion counter for the current video session.
            // Do NOT increment viewCount on the first watch completion (currentWatchEndedCount === 1)
            // because viewCount was already incremented when the video was opened in the player.
            // Increment viewCount on every subsequent loop completion (currentWatchEndedCount > 1).
            this.currentWatchEndedCount = (this.currentWatchEndedCount || 0) + 1;
            if (this.vid && typeof window !== 'undefined' && window.dataService && typeof window.dataService.setLastPosition === 'function') {
                window.dataService.setLastPosition(this.vid, 0).catch(() => {});
            }
            if (this.currentWatchEndedCount > 1 && this.vid) {
                this.incrementViewCount(this.vid);
            }

            const videoEl = this.$refs.videoEl;
            if (this.videoLoop === 'one') {
                if (videoEl) {
                    videoEl.currentTime = 0;
                    videoEl.play().catch(() => {});
                }
                return;
            }
            if (this.playlist && this.playlist.length > 1) {
                if (this.currentIndex < this.playlist.length - 1 || this.videoLoop === 'all') {
                    this.nextVideo();
                } else {
                    this.isPlaying = false;
                }
            } else if (this.videoLoop === 'all') {
                if (videoEl) {
                    videoEl.currentTime = 0;
                    videoEl.play().catch(() => {});
                }
            } else {
                this.isPlaying = false;
            }
        },
        revokeBlobVideoUrl() {
            const cache = getGlobalBlobUrlCache();
            if (this.blobVideoUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
                const isCachedGlobally = Boolean(cache && cache.hasUrl(this.blobVideoUrl));
                if (!isCachedGlobally) {
                    try { URL.revokeObjectURL(this.blobVideoUrl); } catch (e) {}
                }
            }
            this.blobVideoUrl = '';
            if (cache) {
                cache.evict('');
            }
        },
        onVidChanged(newVid, forceReset = false) {
            if (!forceReset && newVid && this._activeWatchVid === newVid) {
                this.startCurrentVideoPlayback();
                return;
            }
            this._activeWatchVid = newVid || '';
            this.currentWatchEndedCount = 0;
            this.viewCount = 0;
            this.revokeBlobVideoUrl();
            this.repairedVideoPath = '';
            this.hasVideoError = false;
            this.retryCount = 0;
            this.useMediaProtocolFallback = false;
            this.isTranscodingFallback = false;
            this.streamCacheBuster = 0;
            this.videoCurrentTime = 0;
            this.videoDuration = 0;
            this.videoProgress = 0;
            if (newVid) {
                this.fetch_tags(newVid);
                this.incrementViewCount(newVid);
                this.startCurrentVideoPlayback();
            }
        },
        startCurrentVideoPlayback() {
            const applyPlay = () => {
                const v = this.$refs.videoEl;
                if (!v || !this.vid) return;
                const targetSrc = this.currentVideoSrc;
                if (!targetSrc) return;
                try {
                    v.volume = this.videoVolume;
                    v.muted = (this.videoVolume === 0);
                    if (v.getAttribute('src') !== targetSrc) {
                        v.setAttribute('src', targetSrc);
                    }
                    v.load();
                    const p = v.play();
                    if (p && typeof p.catch === 'function') {
                        p.catch(() => {
                            if (!this.$refs.videoEl) return;
                            this.$refs.videoEl.muted = true;
                            this.$refs.videoEl.play().then(() => {
                                if (this.$refs.videoEl) {
                                    this.$refs.videoEl.muted = (this.videoVolume === 0);
                                }
                            }).catch(() => {});
                        });
                    }
                } catch (e) {}
            };
            this.$nextTick(applyPlay);
        },
        async loadAsBlobUrl(rawPath) {
            const targetVid = this.vid;
            const clean = this.cleanVideoSrc(rawPath || this.repairedVideoPath || this.vid).split('?')[0];
            if (!clean || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
            const cache = getGlobalBlobUrlCache();
            if (cache && cache.has(clean)) {
                if (this.vid !== targetVid) return false;
                this.blobVideoUrl = cache.get(clean);
                this.hasVideoError = false;
                this.startCurrentVideoPlayback();
                return true;
            }
            const lower = clean.toLowerCase();
            const mime = lower.endsWith('.webm') ? 'video/webm' : (lower.endsWith('.ogg') || lower.endsWith('.ogv') ? 'video/ogg' : 'video/mp4');
            const commitBlob = (blobObj) => {
                if (this.vid !== targetVid) {
                    return false;
                }
                this.revokeBlobVideoUrl();
                const bUrl = URL.createObjectURL(blobObj);
                const blobSize = Number(blobObj && blobObj.size) || 0;
                const liveCache = getGlobalBlobUrlCache();
                if (liveCache) {
                    liveCache.set(clean, bUrl, blobSize, bUrl);
                }
                this.blobVideoUrl = bUrl;
                this.hasVideoError = false;
                this.startCurrentVideoPlayback();
                return true;
            };

            // Method A: Non-range fetch() (reads full file without Range header, bypassing FileURLLoader 416 range error)
            if (typeof fetch === 'function') {
                try {
                    const resp = await fetch(clean, { cache: 'no-store' });
                    if (this.vid !== targetVid) return false;
                    if (resp && (resp.ok || resp.status === 0)) {
                        const buf = await resp.arrayBuffer();
                        if (this.vid !== targetVid) return false;
                        if (buf && buf.byteLength > 0) {
                            return commitBlob(new Blob([buf], { type: mime }));
                        }
                    }
                } catch (e) {}
            }

            // Method B: Non-range XMLHttpRequest with responseType = 'blob' (supported natively on file:// URLs in Chromium/Electron)
            if (typeof XMLHttpRequest !== 'undefined') {
                try {
                    const blob = await new Promise((resolve, reject) => {
                        const xhr = new XMLHttpRequest();
                        xhr.open('GET', clean, true);
                        xhr.responseType = 'blob';
                        xhr.onload = () => {
                            if ((xhr.status === 200 || xhr.status === 0) && xhr.response && xhr.response.size > 0) {
                                resolve(xhr.response);
                            } else {
                                reject(new Error('XHR blob empty'));
                            }
                        };
                        xhr.onerror = () => reject(new Error('XHR error'));
                        xhr.send();
                    });
                    if (this.vid !== targetVid) return false;
                    if (blob && blob.size > 0) {
                        return commitBlob(new Blob([blob], { type: mime }));
                    }
                } catch (e) {}
            }

            // Method C: Electron IPC readVideoBuffer fallback
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.readVideoBuffer === 'function') {
                try {
                    const res = await window.dataService.readVideoBuffer(clean);
                    if (this.vid !== targetVid) return false;
                    if (res && res.success && res.buffer && res.buffer.byteLength > 0) {
                        return commitBlob(new Blob([res.buffer], { type: res.mimeType || mime }));
                    }
                } catch (e) {}
            }

            return false;
        },
        async onVideoError(event) {
            if (!this.vid || this.isTranscodingFallback) return;
            const targetVid = this.vid;
            const videoEl = this.$refs.videoEl || (event && event.target);
            if (!videoEl) return;

            // Ignore non-fatal trailing byte-range warnings if frames are already decoded and playing
            if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && !videoEl.ended) {
                videoEl.play().catch(() => {});
                return;
            }

            const mediaErr = videoEl.error;
            console.warn('HypnoStation Video Player: Media error occurred:', mediaErr ? { code: mediaErr.code, message: mediaErr.message } : event);

            const src = this.cleanVideoSrc(this.repairedVideoPath || this.vid);
            if (!src) return;

            // Step 1: Load file via non-range Blob URL (completely bypasses net::ERR_REQUEST_RANGE_NOT_SATISFIABLE on file://)
            if (this.retryCount === 0) {
                this.retryCount = 1;
                const loadedBlob = await this.loadAsBlobUrl(src);
                if (this.vid !== targetVid) return;
                if (loadedBlob) return;
            }

            // Step 2: Switch to media://local/ streaming protocol
            if (this.retryCount <= 1) {
                this.retryCount = 2;
                this.revokeBlobVideoUrl();
                this.useMediaProtocolFallback = true;
                this.streamCacheBuster = Date.now();
                this.startCurrentVideoPlayback();
                return;
            }

            // Step 3: Automatically normalize/transcode unsupported codec or container via ffmpeg
            if (this.retryCount === 2 && typeof window !== 'undefined' && window.dataService && typeof window.dataService.ensurePlayableVideo === 'function') {
                this.retryCount = 3;
                await this.repairAndPlayVideo();
                return;
            }

            if (this.vid === targetVid) {
                this.hasVideoError = true;
            }
        },
        async repairAndPlayVideo() {
            if (!this.vid || this.isTranscodingFallback) return;
            const targetVid = this.vid;
            this.isTranscodingFallback = true;
            this.hasVideoError = false;
            try {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.ensurePlayableVideo === 'function') {
                    const res = await window.dataService.ensurePlayableVideo({ videoPath: targetVid });
                    if (this.vid !== targetVid) return;
                    if (res && res.success) {
                        if (res.filePath) {
                            this.repairedVideoPath = res.filePath;
                            if (res.filePath !== targetVid) {
                                this.vid = res.filePath;
                                if (Array.isArray(this.playlist) && this.playlist[this.currentIndex] === targetVid) {
                                    const updated = [...this.playlist];
                                    updated[this.currentIndex] = res.filePath;
                                    this.playlist = updated;
                                }
                                if (Array.isArray(this.basePlaylist)) {
                                    const baseIdx = this.basePlaylist.indexOf(targetVid);
                                    if (baseIdx !== -1) {
                                        const updatedBase = [...this.basePlaylist];
                                        updatedBase[baseIdx] = res.filePath;
                                        this.basePlaylist = updatedBase;
                                    }
                                }
                            }
                        }
                        this.useMediaProtocolFallback = false;
                        this.streamCacheBuster = res.cacheBuster || Date.now();
                        this.hasVideoError = false;
                        const activeVid = this.repairedVideoPath || targetVid;
                        const loadedBlob = await this.loadAsBlobUrl(activeVid);
                        if (this.vid !== activeVid && this.vid !== targetVid) return;
                        if (!loadedBlob) {
                            this.startCurrentVideoPlayback();
                        }
                        return;
                    }
                }
                if (this.vid === targetVid) {
                    this.hasVideoError = true;
                }
            } catch (e) {
                if (this.vid === targetVid) {
                    this.hasVideoError = true;
                }
            } finally {
                if (this.vid === targetVid) {
                    this.isTranscodingFallback = false;
                }
            }
        },
        async retryPlayback() {
            const targetVid = this.vid;
            this.hasVideoError = false;
            this.retryCount = 1;
            this.useMediaProtocolFallback = false;
            this.streamCacheBuster = Date.now();
            const loadedBlob = await this.loadAsBlobUrl(this.repairedVideoPath || targetVid);
            if (this.vid !== targetVid) return;
            if (!loadedBlob) {
                this.startCurrentVideoPlayback();
            }
        },
        get_name(path) {
            if (!path) return '';
            const parts = path.split(/[/\\]/);
            return parts[parts.length - 1];
        },
        is_webm(path) {
            return Boolean(path && path.toLowerCase().endsWith('.webm'));
        },
        async loadAvailableTags() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllTags === 'function') {
                try {
                    const tags = await window.dataService.getAllTags();
                    if (Array.isArray(tags)) {
                        this.availableTags = [...new Set(tags.map(t => (typeof t === 'object' && t !== null ? String(t.name || '') : String(t || '')).toLowerCase()).filter(Boolean))];
                        return;
                    }
                } catch (e) {}
            }
            this.availableTags = ['favorited', 'ambient', 'focus', 'fast', 'slow', 'nature', 'abstract', 'loop'];
        },
        async loadVideoPlaylists() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getVideoPlaylists === 'function') {
                try {
                    this.video_playlists = (await window.dataService.getVideoPlaylists()) || [];
                    return;
                } catch (e) {}
            }
            if (typeof localStorage !== 'undefined') {
                const saved = localStorage.getItem('video_playlists');
                if (saved) {
                    try { this.video_playlists = JSON.parse(saved); } catch (e) {}
                }
            }
        },
        async saveVideoPlaylists() {
            const clean = JSON.parse(JSON.stringify(this.video_playlists || []));
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveVideoPlaylists === 'function') {
                await window.dataService.saveVideoPlaylists(clean);
            }
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('video_playlists', JSON.stringify(clean));
            }
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('hypnostation-video-playlists-updated', { detail: clean }));
            }
        },
        isPlaylistContainingVideo(playlistId, file) {
            if (!playlistId || !file) return false;
            const pl = (this.video_playlists || []).find(p => p.id === playlistId);
            return Boolean(pl && Array.isArray(pl.videos) && pl.videos.includes(file));
        },
        async toggleVideoInPlaylist(playlistId) {
            if (!playlistId || !this.vid) return;
            const pl = (this.video_playlists || []).find(p => p.id === playlistId && !p.is_meta);
            if (!pl) return;
            if (!Array.isArray(pl.videos)) pl.videos = [];
            const idx = pl.videos.indexOf(this.vid);
            if (idx !== -1) {
                pl.videos.splice(idx, 1);
            } else {
                pl.videos.push(this.vid);
            }
            await this.saveVideoPlaylists();
        },
        openPlaylistContextMenu(event, file) {
            const target = file || this.vid;
            if (!target) return;
            const x = event ? Math.min(window.innerWidth - 240, event.clientX || 100) : Math.max(100, window.innerWidth - 340);
            const y = event ? Math.min(window.innerHeight - 300, event.clientY || 100) : 140;
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: target,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        closePlaylistContextMenu() {
            this.plContextMenu.visible = false;
            this.plContextMenu.targetFile = null;
            this.plContextMenu.targetPlaylist = null;
            this.plContextMenu.newPlaylistName = '';
            this.plContextMenu.showCreateInput = false;
        },
        async createPlaylistAndAdd(file, explicitName = '') {
            const name = (String(explicitName || '') || this.plContextMenu.newPlaylistName || '').trim();
            if (!name) return;
            const target = file || this.vid;
            const newPl = {
                id: 'vpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name,
                is_meta: false,
                videos: target ? [target] : [],
                createdAt: new Date().toISOString()
            };
            this.video_playlists.push(newPl);
            this.plContextMenu.newPlaylistName = '';
            this.plContextMenu.showCreateInput = false;
            await this.saveVideoPlaylists();
        },
        async createPlaylistWithCurrentVideo() {
            const name = (this.newPlaylistName || '').trim();
            if (!name) return;
            const newPl = {
                id: 'vpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name,
                is_meta: false,
                videos: this.vid ? [this.vid] : [],
                createdAt: new Date().toISOString()
            };
            this.video_playlists.push(newPl);
            this.newPlaylistName = '';
            this.showCreatePlaylistInput = false;
            await this.saveVideoPlaylists();
        },
        async fetch_tags(target) {
            if (!target) return;
            if (typeof window !== 'undefined' && window.dataService) {
                try {
                    if (typeof window.dataService.getTags === 'function') {
                        const fetchedTags = (await window.dataService.getTags(target)) || [];
                        this.tags = fetchedTags;
                        this.isFavorited = fetchedTags.some(t => String(t).toLowerCase() === 'favorited');
                    }
                    if (typeof window.dataService.getViewCount === 'function') {
                        const c = await window.dataService.getViewCount(target);
                        if (typeof c === 'number' && c >= this.viewCount) {
                            this.viewCount = c;
                        }
                    }
                    return;
                } catch (e) {}
            }
            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.send === 'function') {
                bridge.send(JSON.stringify({ arg: 'F_TAGS', path: target }));
            }
        },
        async set_tag(target, tag) {
            if (!tag || String(tag).trim() === '' || !target) return;
            const trimmedTag = String(tag).trim().toLowerCase().replace(/^#/, '');
            if (!trimmedTag) return;
            if (!this.tags.some(t => String(t).toLowerCase() === trimmedTag)) {
                this.tags.push(trimmedTag);
            }
            if (!this.availableTags.includes(trimmedTag)) {
                this.availableTags.push(trimmedTag);
            }
            if (trimmedTag === 'favorited') {
                this.isFavorited = true;
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('hypnostation-favorites-updated', { detail: { path: target, favorited: true } }));
                }
            }
            this.new_tag = '';

            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                try {
                    await window.dataService.setTag(target, trimmedTag);
                    return;
                } catch (e) {}
            }
            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.send === 'function') {
                bridge.send(JSON.stringify({ arg: 'S_TAG', path: target, tag: trimmedTag }));
            }
        },
        async remove_tag(target, tag) {
            if (!target || !tag) return;
            const lower = String(tag).trim().toLowerCase();
            this.tags = this.tags.filter(item => String(item).toLowerCase() !== lower);
            if (lower === 'favorited') {
                this.isFavorited = false;
                if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('hypnostation-favorites-updated', { detail: { path: target, favorited: false } }));
                }
            }

            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                try {
                    await window.dataService.removeTag(target, tag);
                    return;
                } catch (e) {}
            }
            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.send === 'function') {
                bridge.send(JSON.stringify({ arg: 'R_TAG', path: target, tag: tag }));
            }
        },
        async toggleFavorite() {
            if (!this.vid) return;
            if (this.isFavorited) {
                await this.remove_tag(this.vid, 'favorited');
            } else {
                await this.set_tag(this.vid, 'favorited');
            }
        },
        async incrementViewCount(file) {
            if (!file) return;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.incrementViewCount === 'function') {
                try {
                    const newCount = await window.dataService.incrementViewCount(file);
                    if (typeof newCount === 'number') {
                        this.viewCount = newCount;
                        window.dispatchEvent(new CustomEvent('hypnostation-view-count-updated', {
                            detail: { path: file, count: newCount }
                        }));
                    }
                    return;
                } catch (e) {}
            }
            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.send === 'function') {
                bridge.send(JSON.stringify({ arg: 'INC_VIEW_COUNT', path: file }));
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
        <div
            class="video-player-traditional-wrapper"
            :class="{ 'controls-hidden': !controlsVisible && !isDrawerOpen && !isExtractionPanelOpen }"
            @mousemove="onUserActivity"
            @mousedown="onUserActivity"
            @keydown="onUserActivity"
            @mouseleave="onMouseLeave"
        >
            <!-- Full Viewport Stage Video (Uses Custom Bottom Player Controls) -->
            <div class="traditional-video-stage" @click="togglePlayPause">
                <video
                    v-show="Boolean(vid)"
                    ref="videoEl"
                    id="hypnostation_stage_video_player"
                    autoplay
                    playsinline
                    :src="currentVideoSrc || undefined"
                    class="video-element-stage"
                    @timeupdate="onVideoTimeUpdate"
                    @loadedmetadata="onVideoLoadedMetadata"
                    @ended="onVideoEnded"
                    @error="onVideoError"
                    @play="isPlaying = true"
                    @pause="isPlaying = false"
                >
                </video>

                <!-- Automatic FFmpeg Codec / Container Optimization Overlay -->
                <div v-if="isTranscodingFallback" class="video-error-overlay" @click.stop>
                    <div class="video-error-box" style="border-color: rgba(74, 108, 247, 0.45);">
                        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#93c5fd" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 8px;">
                            <circle cx="12" cy="12" r="3"></circle>
                            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                        </svg>
                        <h3 style="margin: 0 0 6px 0; color: #93c5fd; font-size: 1.08rem;">Optimizing Video Codec for Playback...</h3>
                        <p style="font-size: 0.8rem; color: #cbd5e1; margin: 0 0 6px 0; max-width: 440px;">
                            Normalizing <strong>{{ fileName }}</strong> to H.264 / AAC with <code>ffmpeg</code> so it plays smoothly.
                        </p>
                    </div>
                </div>

                <!-- Error Recovery Overlay -->
                <div v-else-if="hasVideoError" class="video-error-overlay" @click.stop>
                    <div class="video-error-box">
                        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#f87171" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 8px;">
                            <circle cx="12" cy="12" r="10"></circle>
                            <line x1="12" y1="8" x2="12" y2="12"></line>
                            <line x1="12" y1="16" x2="12.01" y2="16"></line>
                        </svg>
                        <h3 style="margin: 0 0 6px 0; color: #f87171; font-size: 1.1rem;">Media Playback Error</h3>
                        <p style="font-size: 0.78rem; color: #94a3b8; margin: 0 0 14px 0; max-width: 440px; word-break: break-all;">
                            {{ fileName }}
                        </p>
                        <div style="display: flex; gap: 8px; justify-content: center; flex-wrap: wrap;">
                            <button class="action-btn-compact primary" @click="repairAndPlayVideo">Optimize Codec (ffmpeg)</button>
                            <button class="action-btn-compact" @click="retryPlayback">↻ Reload Stream</button>
                            <button v-if="hasMultipleVideos" class="action-btn-compact" @click="nextVideo">Next Video</button>
                            <button class="action-btn-compact close-btn" @click="exitPlayer">✕ Back to Files</button>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Unified Floating Stage & Window Controls (Matches Shuffler Floating Controls) -->
            <floating-stage-controls
                :auto-hidden="!controlsVisible && !isDrawerOpen && !isExtractionPanelOpen"
                :is-window-maximized="isWindowMaximized"
                exit-title="Back to Files (Escape)"
                :title-text="fileName"
                :counter-text="hasMultipleVideos ? playlistProgress : ''"
                :show-prev-next="hasMultipleVideos"
                :has-prev="hasMultipleVideos"
                :has-next="hasMultipleVideos"
                :show-favorite="true"
                :is-favorited="isFavorited"
                :show-drawer-toggle="true"
                :is-drawer-open="isDrawerOpen"
                drawer-title="Toggle Details & Queue (Q)"
                @exit="exitPlayer"
                @prev="prevVideo"
                @next="nextVideo"
                @toggle-favorite="toggleFavorite"
                @toggle-drawer="toggleDrawer"
                @minimize="minimizeWindow"
                @maximize="maximizeWindow"
                @close="closeWindow"
            ></floating-stage-controls>

            <!-- Video Media Extraction Popover Panel (Matches Downloader Clip Creator Design, No Emojis) -->
            <div v-if="isExtractionPanelOpen" class="video-extraction-studio-panel" style="max-height: calc(100vh - 130px); overflow-y: auto;" @click.stop>
                <div class="extraction-studio-header">
                    <div class="extraction-studio-title-row">
                        <span class="extraction-studio-icon-badge">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <circle cx="6" cy="6" r="3"></circle>
                                <circle cx="6" cy="18" r="3"></circle>
                                <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                                <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                                <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
                            </svg>
                        </span>
                        <div>
                            <h4>Media Extraction Studio</h4>
                            <span>Cut & recombine video clips, extract soundbites, or capture frames from <strong>{{ fileName }}</strong></span>
                        </div>
                    </div>
                    <button class="panel-close" @click="isExtractionPanelOpen = false" title="Close Studio (Escape)">✕</button>
                </div>

                <!-- 1. Cut Video Clips & Recombine (Unified with Downloader Clip Creator Design) -->
                <div class="extraction-studio-section seal-clips-section">
                    <div class="seal-clips-header" style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                        <div class="extraction-section-title-left">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                            </svg>
                            <span>Clip Points (Saves to <code>files/clips/</code>)</span>
                        </div>
                        <button
                            type="button"
                            class="downloader-mini-option-btn primary"
                            @click="addExtractionClipSegment"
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
                    </div>

                    <div class="seal-clip-rows">
                        <div
                            v-for="(clip, idx) in extractionClips"
                            :key="clip.id || idx"
                            class="seal-clip-row"
                        >
                            <span class="seal-clip-badge">#{{ idx + 1 }}</span>

                            <!-- Clip Name Field: Shown ONLY if ungrouped OR if this is the FIRST clip in its Combine Group (Matches Downloader) -->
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
                                    <span>Uses <strong>{{ getGroupFirstClipName(clip.group, idx) }}</strong></span>
                                </div>
                            </div>

                            <div class="seal-clip-field time-field studio-time-field">
                                <label>Start</label>
                                <div class="ts-input-with-btn">
                                    <input type="text" class="seal-text-input" v-model="clip.startTime" placeholder="0:00">
                                    <button type="button" class="btn-pl-control ts-pick-btn" @click="setClipSegmentStartToCurrent(idx)" title="Set Start to current playback time">Now</button>
                                </div>
                            </div>

                            <div class="seal-clip-field time-field studio-time-field">
                                <label>Stop</label>
                                <div class="ts-input-with-btn">
                                    <input type="text" class="seal-text-input" v-model="clip.endTime" placeholder="0:10">
                                    <button type="button" class="btn-pl-control ts-pick-btn" @click="setClipSegmentEndToCurrent(idx)" title="Set Stop to current playback time">Now</button>
                                </div>
                            </div>

                            <!-- Compact Combine Group Trigger (Turns Itself Directly Into Dropdown When Clicked, Matching Downloader) -->
                            <div class="seal-clip-field group-field">
                                <label title="Assign 2+ clips to the same group to concatenate them together">Combine</label>
                                <button
                                    v-if="!clip.group && !clip.showGroupSelect"
                                    type="button"
                                    class="downloader-ui-btn clip-group-compact-btn"
                                    @click="enableExtractionClipGroupSelect(idx)"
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
                                    @change="onExtractionClipGroupChange(idx)"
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
                                @click="removeExtractionClipSegment(idx)"
                                title="Remove clip range"
                            >
                                ✕
                            </button>
                        </div>
                    </div>

                    <div style="display: flex; justify-content: flex-end; margin-top: 4px;">
                        <button
                            type="button"
                            class="btn-pl-control btn-pl-play extraction-submit-btn"
                            :disabled="isCuttingVideoClips || validExtractionClipsCount === 0"
                            @click="cutAndCombineClipsFromVideo"
                        >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <circle cx="6" cy="6" r="3"></circle>
                                <circle cx="6" cy="18" r="3"></circle>
                                <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                                <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                                <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
                            </svg>
                            <span>
                                {{ isCuttingVideoClips ? 'Cutting & Combining...' : (('Cut ' + validExtractionClipsCount + ' Clip' + (validExtractionClipsCount === 1 ? '' : 's')) + (extractionRecombineGroups && extractionGroupedClipSummary.some(g => g.count >= 2) ? ' & Recombine' : '')) }}
                            </span>
                        </button>
                    </div>
                </div>

                <!-- 2. Create Soundbite from Video -->
                <div class="extraction-studio-section">
                    <div class="extraction-section-title-left">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                        </svg>
                        <span>Create Sound Bite (Saves to <code>files/soundbites/</code>)</span>
                    </div>
                    <div class="extraction-fields-row">
                        <div class="extraction-field">
                            <label>Start Timestamp</label>
                            <div class="ts-input-with-btn">
                                <input type="text" class="seal-text-input" v-model="soundbiteStartTime" placeholder="0:00">
                                <button class="btn-pl-control ts-pick-btn" @click="setSoundbiteStartToCurrent" title="Set to current playback position">
                                    Now
                                </button>
                            </div>
                        </div>
                        <div class="extraction-field">
                            <label>Stop Timestamp</label>
                            <div class="ts-input-with-btn">
                                <input type="text" class="seal-text-input" v-model="soundbiteEndTime" placeholder="0:10">
                                <button class="btn-pl-control ts-pick-btn" @click="setSoundbiteEndToCurrent" title="Set to current playback position">
                                    Now
                                </button>
                            </div>
                        </div>
                        <div class="extraction-field name-col">
                            <label>Soundbite Name (Optional)</label>
                            <input type="text" class="seal-text-input" v-model="soundbiteName" placeholder="e.g. bass_drop">
                        </div>
                        <button
                            class="btn-pl-control btn-pl-play extraction-submit-btn"
                            :disabled="isExtractingAudio"
                            @click="extractSoundbiteFromVideo"
                        >
                            {{ isExtractingAudio ? 'Extracting...' : 'Extract Audio' }}
                        </button>
                    </div>
                </div>

                <!-- 3. Create Image (Frame Capture) from Video -->
                <div class="extraction-studio-section">
                    <div class="extraction-section-title-left">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                        </svg>
                        <span>Capture Frame Image (Saves to <code>files/pictures/</code>)</span>
                    </div>
                    <div class="extraction-fields-row">
                        <div class="extraction-field">
                            <label>Frame Timestamp</label>
                            <div class="ts-input-with-btn">
                                <input type="text" class="seal-text-input" v-model="frameTimestamp" placeholder="0:05">
                                <button class="btn-pl-control ts-pick-btn" @click="setFrameTimestampToCurrent" title="Use current video frame timestamp">
                                    Now
                                </button>
                            </div>
                        </div>
                        <div class="extraction-field name-col">
                            <label>Image Name (Optional)</label>
                            <input type="text" class="seal-text-input" v-model="frameImageName" placeholder="e.g. scene_still">
                        </div>
                        <button
                            class="btn-pl-control btn-pl-play extraction-submit-btn"
                            :disabled="isExtractingFrame"
                            @click="extractFrameImageFromVideo"
                        >
                            {{ isExtractingFrame ? 'Capturing...' : 'Capture Frame' }}
                        </button>
                    </div>
                </div>

                <!-- Status Banner -->
                <div v-if="extractionStatusMsg" class="extraction-status-banner" :class="extractionStatusType">
                    {{ extractionStatusMsg }}
                </div>
            </div>

            <!-- Collapsed Video Controls Pill -->
            <div
                v-if="isPlayerBarCollapsed"
                class="audio-player-collapsed-pill video-player-collapsed-pill"
                :class="{ 'fade-out': !controlsVisible && !isDrawerOpen && !isExtractionPanelOpen }"
                @click.stop="togglePlayerBarCollapse"
                title="Expand Video Controls"
            >
                <button
                    class="player-play-btn collapsed-play-btn"
                    @click.stop="togglePlayPause"
                    :title="isPlaying ? 'Pause (Space)' : 'Play (Space)'"
                >
                    <svg v-if="isPlaying" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                        <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                        <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                    </svg>
                    <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                        <polygon points="5 3 19 12 5 21 5 3"></polygon>
                    </svg>
                </button>
                <span class="collapsed-pill-title">{{ fileName }}</span>
                <span class="time-label">{{ formatTime(videoCurrentTime) }} / {{ formatTime(videoDuration) }}</span>
                <button class="player-collapse-btn" @click.stop="togglePlayerBarCollapse" title="Expand Video Controls">▲</button>
            </div>

            <!-- Custom Bottom Video Controls Bar (Inspired by Sound Browser Playback Controls) -->
            <div
                v-else
                class="audio-player-bar video-custom-player-bar"
                :class="{ 'fade-out': !controlsVisible && !isDrawerOpen && !isExtractionPanelOpen }"
                @click.stop
            >
                <!-- Left: Video Title & Playlist Status -->
                <div class="player-track-info">
                    <div class="track-title-wrapper">
                        <span class="now-playing-icon" style="display: inline-flex; align-items: center; color: var(--accent-primary, #60a5fa);">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                            </svg>
                        </span>
                        <span class="now-playing-title" :title="fileName">{{ fileName }}</span>
                    </div>
                    <span class="now-playing-badge" v-if="hasMultipleVideos">
                        Clip {{ currentIndex + 1 }} of {{ playlist.length }}
                    </span>
                </div>

                <!-- Center: Transport Controls & Controllable Progress Bar Scrubber -->
                <div class="player-center-block">
                    <div class="player-controls">
                        <button
                            class="player-sub-btn"
                            @click="prevVideo"
                            title="Previous Video (Ctrl+Left)"
                            :disabled="!hasMultipleVideos"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="19 20 9 12 19 4 19 20"></polygon>
                                <line x1="5" y1="19" x2="5" y2="5" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                        <button
                            class="player-sub-btn"
                            @click="seekRelative(-5)"
                            title="Rewind 5s (←)"
                        >
                            -5s
                        </button>
                        <button
                            class="player-play-btn"
                            @click="togglePlayPause"
                            :title="isPlaying ? 'Pause (Space)' : 'Play (Space)'"
                        >
                            <svg v-if="isPlaying" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                                <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                            </svg>
                            <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="5 3 19 12 5 21 5 3"></polygon>
                            </svg>
                        </button>
                        <button
                            class="player-sub-btn"
                            @click="seekRelative(5)"
                            title="Forward 5s (→)"
                        >
                            +5s
                        </button>
                        <button
                            class="player-sub-btn"
                            @click="nextVideo"
                            title="Next Video (Ctrl+Right)"
                            :disabled="!hasMultipleVideos"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="5 4 15 12 5 20 5 4"></polygon>
                                <line x1="19" y1="5" x2="19" y2="19" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                        <button
                            class="player-sub-btn"
                            :class="{ active: videoLoop !== 'none' }"
                            @click="cycleVideoLoop"
                            :title="videoLoop === 'all' ? 'Loop All' : (videoLoop === 'one' ? 'Loop Current Video' : 'Loop Off')"
                        >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="17 1 21 5 17 9"></polyline>
                                <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
                                <polyline points="7 23 3 19 7 15"></polyline>
                                <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
                            </svg>
                            <span v-if="videoLoop === 'one'" class="pl-badge-one">1</span>
                        </button>
                        <select
                            class="player-speed-select"
                            :value="playbackRate"
                            @change="setPlaybackRate($event.target.value)"
                            title="Playback Speed"
                        >
                            <option :value="0.5">0.5x</option>
                            <option :value="0.75">0.75x</option>
                            <option :value="1">1.0x</option>
                            <option :value="1.25">1.25x</option>
                            <option :value="1.5">1.5x</option>
                            <option :value="2">2.0x</option>
                        </select>
                    </div>

                    <!-- Controllable Progress Bar Scrubber with Time Labels -->
                    <div class="player-scrubber-container">
                        <span class="time-label current">{{ formatTime(videoCurrentTime) }}</span>
                        <div class="scrubber-track-wrapper">
                            <input
                                type="range"
                                class="player-scrubber"
                                min="0"
                                max="100"
                                step="0.1"
                                :value="videoProgress"
                                @input="onSeekVideoScrubber"
                                title="Click or drag to seek video"
                            >
                        </div>
                        <span class="time-label duration">{{ formatTime(videoDuration) }}</span>
                    </div>
                </div>

                <!-- Right: Media Extraction Studio Button, Volume & Collapse -->
                <div class="player-volume-container">
                    <button
                        class="btn-pl-control video-extract-toggle-btn"
                        :class="{ active: isExtractionPanelOpen }"
                        @click="toggleExtractionPanel"
                        title="Open Media Extraction Studio (E)"
                    >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="6" cy="6" r="3"></circle>
                            <circle cx="6" cy="18" r="3"></circle>
                            <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                            <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                            <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
                        </svg>
                        <span>Extract</span>
                    </button>

                    <button class="vol-btn" @click="toggleMuteVideoVolume" title="Volume / Mute">
                        <svg v-if="videoVolume === 0" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
                        </svg>
                        <svg v-else-if="videoVolume < 0.5" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z"/>
                        </svg>
                        <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
                        </svg>
                    </button>
                    <input
                        type="range"
                        class="player-vol-slider"
                        min="0"
                        max="1"
                        step="0.05"
                        :value="videoVolume"
                        @input="onVideoVolumeChange"
                        title="Video Volume"
                    >
                    <span class="vol-label">{{ Math.round(videoVolume * 100) }}%</span>
                    <button
                        class="player-collapse-btn"
                        @click="togglePlayerBarCollapse"
                        title="Collapse Video Controls"
                    >
                        ▼
                    </button>
                </div>
            </div>

            <!-- Unified Media Details & Queue Drawer -->
            <transition name="drawer-fade">
                <media-details-panel
                    v-if="isDrawerOpen"
                    :visible="isDrawerOpen"
                    :title="hasMultipleVideos ? 'Queue & Details' : 'Video Details'"
                    panel-variant="drawer"
                    :show-close-button="true"
                    close-title="Close Drawer (Escape)"
                    :file-name="fileName"
                    :file-path="vid"
                    :index-label="hasMultipleVideos ? playlistProgress : ''"
                    counter-label="Views"
                    :counter-value="viewCount"
                    counter-icon="eye"
                    :is-favorited="isFavorited"
                    :tags="tags"
                    :available-tags="availableTags"
                    :clickable-tags="false"
                    :member-playlists="currentVideoPlaylists"
                    :queue-items="hasMultipleVideos ? playlist : []"
                    :current-queue-index="currentIndex"
                    :queue-title="playlistName"
                    :get-name-fn="get_name"
                    :show-add-to-playlist="true"
                    @close="isDrawerOpen = false"
                    @toggle-favorite="toggleFavorite"
                    @add-tag="(t) => set_tag(vid, t)"
                    @remove-tag="(t) => remove_tag(vid, t)"
                    @select-queue-item="playIndex"
                    @open-pl-menu="openPlaylistContextMenu($event, vid)"
                ></media-details-panel>
            </transition>

            <!-- Shared Add to Playlist Context Menu -->
            <playlist-context-menu
                :menu="plContextMenu"
                :show-file-actions="false"
                :playlists="nonMetaPlaylists"
                :is-member-fn="isPlaylistContainingVideo"
                @toggle-member="toggleVideoInPlaylist"
                @create-and-add="createPlaylistAndAdd"
                @close="closePlaylistContextMenu"
            ></playlist-context-menu>
        </div>
    `
};

export { video_player };
export default video_player;
if (typeof window !== 'undefined') {
    window.video_player = video_player;
}
