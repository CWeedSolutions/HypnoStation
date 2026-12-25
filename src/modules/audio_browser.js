import { SHARED_UI_COMPONENTS, HYPNOSTATION_THEMES } from '../components/index.js';

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
import {
    evaluateSmartPlaylist,
    buildAllPlaylistsForMode,
    resolvePlaylistItems,
    getPlaylistResolvedCount,
    findPlaylistById
} from '../services/SmartPlaylistEngine.js';

const audio_browser = {
    components: { ...SHARED_UI_COMPONENTS },
    emits: ['go-home', 'go-shuffle', 'go-images', 'go-downloader', 'go-stats', 'go-coyote'],
    data() {
        return {
            availableTags: [],
            tagSuggestionsOpen: false,
            tagAutocompleteIndex: -1,
            // Universal Keyboard Navigation
            dirs: [],
            dirFiles: null,
            dir: 'files/soundbites',
            ROOT_PATH: 'files/soundbites',
            backStack: [],
            forwardStack: [],
            isEditingPath: false,
            editablePath: '',
            keyboardFocusedIndex: -1,
            renamingFile: null,
            renamingValue: '',
            renamingFolder: null,
            renamingFolderValue: '',
            // Unified Playlist Context Menu
            plContextMenu: {
                visible: false,
                x: 0,
                y: 0,
                targetFile: null,
                targetFolder: null,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            },
            // Playlist Drag and Drop Reordering
            draggedPlMediaIndex: null,
            dragOverPlMediaIndex: null,
            dragOverPlPosition: null,
            draggedMetaIndex: null,
            dragOverMetaIndex: null,
            dragOverMetaPosition: null,
            sounds: [],
            playlists: [],
            selectedPlaylistId: 'all', // 'all' | 'favorites' | playlist id
            selectedSound: null,
            selectedItems: [],
            lastSelectedIndex: -1,
            batchPopoverMode: null,
            batchTagInput: '',
            isPlaylistSidebarCollapsed: true,
            
            // Window state
            isWindowMaximized: false,
            isWindowCollapsed: false,

            // Search & Sorting
            searchQuery: '',
            searchMode: 'all', // 'all' | 'filename' | 'tags'
            sortSelection: 'name_asc', // 'name_asc' | 'name_desc' | 'listens_desc' | 'listens_asc'
            
            // Favorites
            favoriteAudioMap: {}, // path or basename -> true
            isViewingFavorites: false,
            // Interface Theme & Settings Menu
            isSettingsOpen: false,
            currentTheme: 'hypnostation',
            themes: HYPNOSTATION_THEMES,
            renderLimit: 100,
            userChangedSortInPlaylist: false,
            activePlaybackQueue: [],
            activePlayingPlaylistId: null,
            activeMetaPlaylist: null,

            // Playlist Playback Controls
            isPlaylistPlaying: false,
            playlistPlaybackIndex: 0,
            playlistShuffle: false,
            playlistLoop: 'none', // 'none' | 'all' | 'one'
            shuffledOrder: [],

            // Playlists & Meta Playlists management
            newPlaylistName: '',
            isCreatingPlaylist: false,
            isCreatingMeta: false,
            newMetaPlaylistName: '',
            selectedChildPlIdToAdd: '',
            selectedChildModeToAdd: 'once',
            selectedChildCountToAdd: 2,

            // Audio preview player
            activePlayerSound: null,
            isPlayerBarCollapsed: false,
            previewAudio: null,
            isPlayingPreview: false,
            previewCurrentTime: 0,
            previewDuration: 0,
            previewVolume: 0.8,
            previewProgress: 0,

            // Metadata & listen counts
            listenCounts: {}, // soundPath -> count
            soundTags: {}, // soundPath -> [tags]
            selectedSoundTags: [],
            newTag: '',
            isLoadingTags: false,

            // Playlist delay between sounds
            playlistDelayMode: 'none', // 'none' | 'fixed' | 'random'
            playlistDelayFixed: 3,
            playlistDelayMin: 2,
            playlistDelayMax: 6,
            playlistDelayCountdown: null,
            playlistDelayTimer: null,
            showDelayPopover: false,

            // Multi-Track Jukebox Soundscape Player & Preset Builder (Accessible directly in Sound Browser)
            isJukeboxStudioOpen: false,
            jukebox_slots: [],
            jukebox_slot_id_counter: 0,
            jukebox_master_volume: 0.75,
            jukebox_orbit_all_enabled: false,
            jukebox_orbit_sync_harmony: true,
            jukebox_orbit_rate_hz: 0.10,
            jukebox_orbit_direction: 'cw',
            jukebox_orbit_depth: 0.85,
            user_jukebox_presets: [],
            active_jukebox_preset_id: null,
            new_jukebox_preset_name: '',
            jukebox_preset_save_feedback_id: null,
        };
    },
    computed: {
        tagSuggestions() {
            if (!this.newTag || !this.newTag.trim()) return [];
            const q = this.newTag.trim().toLowerCase();
            const current = this.selectedSoundTags || [];
            return (this.availableTags || [])
                .filter(t => t && t.toLowerCase().includes(q) && !current.includes(t.toLowerCase()))
                .slice(0, 8);
        },
        smartPlaylistContext() {
            return {
                files: this.sounds || [],
                tagsMap: this.soundTags || {},
                viewCountsMap: this.listenCounts || {},
                durationsMap: {},
                mediaMode: 'audio',
                preserveDirectSounds: true
            };
        },
        playlistBundle() {
            return buildAllPlaylistsForMode({
                mediaMode: 'audio',
                userPlaylists: this.playlists || [],
                ...this.smartPlaylistContext
            });
        },
        nonMetaPlaylists() {
            return this.playlistBundle.editableManualPlaylists;
        },
        selectableChildPlaylists() {
            return this.playlistBundle.selectableChildPlaylists;
        },
        allPlaylistsForSidebar() {
            return this.playlistBundle.allPlaylists;
        },
        breadcrumbs() {
            const clean = (this.dir || 'files/soundbites').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
            const parts = clean.split('/');
            let currentPath = '';
            return parts.map((part, index) => {
                currentPath += (index > 0 ? '/' : '') + part;
                return {
                    name: part,
                    path: currentPath
                };
            });
        },
        canGoBack() {
            return this.backStack.length > 0;
        },
        canGoForward() {
            return this.forwardStack.length > 0;
        },
        canGoUp() {
            const clean = (this.dir || '').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
            const cleanRoot = (this.ROOT_PATH || 'files/soundbites').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
            return clean !== cleanRoot && clean.includes('/');
        },
        displayedDirs() {
            if ((this.selectedPlaylistId && this.selectedPlaylistId !== 'all') || this.isViewingFavorites || (this.searchQuery && this.searchQuery.trim())) {
                return [];
            }
            const list = [...(this.dirs || [])];
            const isDesc = this.sortSelection === 'name_desc';
            list.sort((a, b) => {
                const cmp = NATURAL_COLLATOR.compare(this.get_name(a), this.get_name(b));
                return isDesc ? -cmp : cmp;
            });
            return list;
        },
        currentPlaylist() {
            if (this.selectedPlaylistId === 'all' || this.selectedPlaylistId === 'favorites') return null;
            return (this.allPlaylistsForSidebar || []).find(p => p.id === this.selectedPlaylistId) || null;
        },
        selectedItemsSet() {
            return new Set(Array.isArray(this.selectedItems) ? this.selectedItems : []);
        },
        visibleSounds() {
            return (this.filteredSounds || []).slice(0, this.renderLimit || 100);
        },
        hasMoreSounds() {
            return (this.filteredSounds || []).length > (this.renderLimit || 100);
        },
        favoritedSoundsCount() {
            return (this.sounds || []).filter(s => this.isSoundFavorited(s)).length;
        },
        selectedSoundPlaylists() {
            if (!this.selectedSound) return [];
            return (this.playlists || []).filter(p => !p.is_meta && Array.isArray(p.sounds) && p.sounds.includes(this.selectedSound));
        },
        filteredSounds() {
            let list = [...this.sounds];
            const q = (this.searchQuery || '').trim().toLowerCase();
            const isCustomPlaylist = Boolean(
                !this.isViewingFavorites &&
                this.selectedPlaylistId &&
                this.selectedPlaylistId !== 'all' &&
                this.selectedPlaylistId !== 'favorites' &&
                this.currentPlaylist &&
                !this.currentPlaylist.is_meta
            );

            // 1. Filter by playlist, favorites, or current folder (preserving exact playlist order for custom playlists!)
            if (this.isViewingFavorites || this.selectedPlaylistId === 'favorites') {
                list = list.filter(s => this.isSoundFavorited(s));
            } else if (this.selectedPlaylistId && this.selectedPlaylistId !== 'all') {
                const pl = this.currentPlaylist;
                if (pl) {
                    if (pl.is_meta) {
                        return []; // Meta playlists display child playlist sequence inspector, not individual media!
                    } else if (pl.is_smart) {
                        list = evaluateSmartPlaylist(this.sounds || [], pl.rule || {}, this.smartPlaylistContext);
                    } else if (Array.isArray(pl.sounds)) {
                        list = [...pl.sounds];
                    } else {
                        list = [];
                    }
                }
            } else if (!q) {
                const curDir = (this.dir || 'files/soundbites').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (Array.isArray(this.dirFiles) && (curDir !== 'files/soundbites' || this.dirFiles.length > 0 || (this.dirs && this.dirs.length > 0))) {
                    list = [...this.dirFiles];
                } else {
                    list = list.filter(s => {
                        const norm = String(s || '').replace(/\\/g, '/').replace(/^\/+/, '');
                        const lastSlash = norm.lastIndexOf('/');
                        if (lastSlash === -1) return curDir === 'files/soundbites';
                        return norm.slice(0, lastSlash).toLowerCase() === curDir.toLowerCase();
                    });
                }
            }

            // 2. Search filter (Filename & Tags)
            if (q) {
                const terms = q.split(/\s+/).filter(Boolean).map(t => t.replace(/^#/, ''));
                list = list.filter(s => {
                    const name = this.get_name(s).toLowerCase();
                    const tags = (this.soundTags[s] || this.soundTags[this.get_name(s)] || []).map(t => (t || '').toLowerCase());

                    if (this.searchMode === 'filename') {
                        return terms.every(t => name.includes(t));
                    } else if (this.searchMode === 'tags') {
                        return terms.every(t => tags.some(tag => tag.includes(t)));
                    } else {
                        // 'all'
                        return terms.every(t => name.includes(t) || tags.some(tag => tag.includes(t)));
                    }
                });
            }

            // 3. Sorting (when viewing a custom playlist, preserve custom sequence order unless explicitly sorted)
            if (this.sortSelection === 'playlist_order' || isCustomPlaylist && this.sortSelection === 'name_asc' && !this.userChangedSortInPlaylist) {
                return list;
            }
            if (this.sortSelection === 'name_asc') {
                list.sort((a, b) => NATURAL_COLLATOR.compare(this.get_name(a), this.get_name(b)));
            } else if (this.sortSelection === 'name_desc') {
                list.sort((a, b) => NATURAL_COLLATOR.compare(this.get_name(b), this.get_name(a)));
            } else if (this.sortSelection === 'listens_desc') {
                list.sort((a, b) => this.getListenCount(b) - this.getListenCount(a));
            } else if (this.sortSelection === 'listens_asc') {
                list.sort((a, b) => this.getListenCount(a) - this.getListenCount(b));
            }

            return list;
        }
    },
    watch: {
        selectedPlaylistId(newVal, oldVal) {
            if (newVal !== oldVal) {
                this.selectedSound = null;
                this.selectedSoundTags = [];
            }
        },
        isViewingFavorites(newVal, oldVal) {
            if (newVal !== oldVal) {
                this.selectedSound = null;
                this.selectedSoundTags = [];
            }
        },
        searchQuery() {
            this.selectedSound = null;
            this.selectedSoundTags = [];
        },
        searchMode() {
            this.selectedSound = null;
            this.selectedSoundTags = [];
        }
    },
    async mounted() {
        this.previewAudio = new Audio();
        this.previewAudio.volume = this.previewVolume;
        this.previewAudio.ontimeupdate = () => {
            if (this.previewAudio) {
                this.previewCurrentTime = this.previewAudio.currentTime;
                if (this.previewDuration > 0) {
                    this.previewProgress = (this.previewCurrentTime / this.previewDuration) * 100;
                }
            }
        };
        this.previewAudio.onloadedmetadata = () => {
            if (this.previewAudio) {
                this.previewDuration = this.previewAudio.duration || 0;
            }
        };
        this.previewAudio.onended = () => {
            this.isPlayingPreview = false;
            this.previewCurrentTime = 0;
            this.previewProgress = 0;

            if (this.playlistLoop === 'one' && (this.activePlayerSound || this.selectedSound)) {
                this.togglePlaySound(this.activePlayerSound || this.selectedSound);
                return;
            }

            if (this.isPlaylistPlaying) {
                this.scheduleNextTrack();
            }
        };

        // Load data
        await this.loadSounds();
        await this.loadPlaylists();
        await this.loadAllListenCounts();
        await this.loadFavorites();
        await this.loadTheme();
        await this.loadJukeboxPresets();

        if (typeof window !== 'undefined') {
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

        // Listen for playlists updates from Jukebox or elsewhere
        if (typeof window !== 'undefined') {
            window.addEventListener('hypnostation-playlists-updated', this.onPlaylistsUpdated);
            this._mediaUpdatedHandler = async (e) => {
                if (!e.detail || !e.detail.type || e.detail.type === 'soundbite') {
                    await this.loadSounds();
                }
            };
            window.addEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);
        }

        this.loadAllAudioTags();
        // Always start collapsed by default on application launch
        this.isPlaylistSidebarCollapsed = true;

        // Listen for tag messages from WebSocket bridge
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.addEventListener === 'function') {
            this._bridgeMessageHandler = (msg) => {
                try {
                    const data = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data;
                    if (data.arg === 'F_TAGS_R') {
                        if (this.selectedSound && (data.path === this.selectedSound || this.get_name(data.path) === this.get_name(this.selectedSound))) {
                            this.selectedSoundTags = data.tags || [];
                            this.isLoadingTags = false;
                        }
                        if (data.path) {
                            this.soundTags = {
                                ...this.soundTags,
                                [data.path]: data.tags || []
                            };
                        }
                    }
                } catch (e) {}
            };
            bridge.addEventListener("message", this._bridgeMessageHandler);
        }

        window.addEventListener('keydown', this.handleKeydown);
        this.loadAllAvailableTags();
        this._documentClickPlMenu = (e) => {
            if (this.plContextMenu.visible && !e.target.closest('.pl-context-menu')) {
                this.closePlaylistContextMenu();
            }
            if (this.tagSuggestionsOpen && !e.target.closest('.add-tag-box')) {
                this.tagSuggestionsOpen = false;
            }
        };
        document.addEventListener('click', this._documentClickPlMenu);
    },
    beforeUnmount() {
        this.clearPlaylistDelay();
        this.cleanupJukeboxAudio();
        if (this.previewAudio) {
            this.previewAudio.pause();
            this.previewAudio = null;
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('hypnostation-playlists-updated', this.onPlaylistsUpdated);
            if (this._mediaUpdatedHandler) {
                window.removeEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);
            }
            if (this._windowStateHandler) {
                window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
            }
        }
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.removeEventListener === 'function' && this._bridgeMessageHandler) {
            bridge.removeEventListener("message", this._bridgeMessageHandler);
        }
        window.removeEventListener('keydown', this.handleKeydown);
        if (this._documentClickPlMenu) {
            document.removeEventListener('click', this._documentClickPlMenu);
        }
    },
    methods: {
        flattenMetaPlaylist(metaPl, allPlaylists, visited = new Set()) {
            return resolvePlaylistItems(
                metaPl,
                allPlaylists || this.allPlaylistsForSidebar,
                this.smartPlaylistContext,
                visited
            );
        },
        async createMetaPlaylist(nameArg) {
            const name = (typeof nameArg === 'string' && nameArg.trim()) ? nameArg.trim() : (this.newMetaPlaylistName || '').trim();
            if (!name) return;
            const newMeta = {
                id: 'meta_apl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: name,
                is_meta: true,
                items: [],
                createdAt: new Date().toISOString()
            };
            const updated = [...this.playlists, newMeta];
            this.playlists = updated;
            this.selectedPlaylistId = newMeta.id;
            this.isViewingFavorites = false;
            this.newMetaPlaylistName = '';
            this.isCreatingMeta = false;
            await this.saveAudioPlaylists(this.playlists);
        },
        async addPlaylistItemToMeta(payload) {
            if (!this.currentPlaylist) return;
            const plId = (payload && payload.playlistId) ? payload.playlistId : this.selectedChildPlIdToAdd;
            const playMode = (payload && payload.playMode) ? payload.playMode : (this.selectedChildModeToAdd || 'once');
            const loopCount = (payload && payload.loopCount !== undefined) ? payload.loopCount : this.selectedChildCountToAdd;
            if (!plId || plId === this.currentPlaylist.id) return;
            const child = findPlaylistById(plId, this.allPlaylistsForSidebar, 'audio');
            if (!child) return;
            if (!Array.isArray(this.currentPlaylist.items)) this.currentPlaylist.items = [];
            this.currentPlaylist.items.push({
                type: 'playlist',
                playlistId: child.id,
                name: child.name,
                playMode: playMode,
                loopCount: Math.max(1, parseInt(loopCount, 10) || 1)
            });
            this.currentPlaylist.is_meta = true;
            await this.saveAudioPlaylists(this.playlists);
            this.selectedChildPlIdToAdd = '';
            this.selectedChildModeToAdd = 'once';
            this.selectedChildCountToAdd = 2;
        },
        async removeMetaItem(idx) {
            if (!this.currentPlaylist || !Array.isArray(this.currentPlaylist.items)) return;
            this.currentPlaylist.items.splice(idx, 1);
            const hasRemainingPlaylists = this.currentPlaylist.items.some(it => it && it.type === 'playlist');
            if (!hasRemainingPlaylists) {
                this.currentPlaylist.is_meta = false;
            }
            await this.saveAudioPlaylists(this.playlists);
        },
        async moveMetaItem(idxOrPayload, direction) {
            if (!this.currentPlaylist || !this.currentPlaylist.is_meta || !Array.isArray(this.currentPlaylist.items)) return;
            const idx = Number((typeof idxOrPayload === 'object' && idxOrPayload !== null) ? idxOrPayload.index : idxOrPayload);
            const dir = Number((typeof idxOrPayload === 'object' && idxOrPayload !== null) ? idxOrPayload.direction : direction);
            if (isNaN(idx) || isNaN(dir)) return;
            const items = [...this.currentPlaylist.items];
            const target = idx + dir;
            if (target < 0 || target >= items.length) return;
            const [item] = items.splice(idx, 1);
            items.splice(target, 0, item);
            this.currentPlaylist.items = items;
            this.playlists = [...this.playlists];
            await this.saveAudioPlaylists(this.playlists);
        },
        async updateMetaItem(payload) {
            if (!payload || !this.currentPlaylist || !this.currentPlaylist.is_meta || !Array.isArray(this.currentPlaylist.items)) return;
            const idx = Number(payload.index);
            if (isNaN(idx) || idx < 0 || idx >= this.currentPlaylist.items.length) return;
            const nextItems = [...this.currentPlaylist.items];
            nextItems[idx] = {
                ...nextItems[idx],
                ...(payload.playMode !== undefined ? { playMode: payload.playMode } : {}),
                ...(payload.loopCount !== undefined ? { loopCount: payload.loopCount } : {})
            };
            this.currentPlaylist.items = nextItems;
            this.playlists = [...this.playlists];
            await this.saveAudioPlaylists(this.playlists);
        },
        async onMetaReorder(payload) {
            if (!payload || !this.currentPlaylist || !this.currentPlaylist.is_meta || !Array.isArray(this.currentPlaylist.items)) return;
            const fromIndex = Number(payload.fromIndex);
            const toIndex = Number(payload.toIndex);
            const position = payload.position || (fromIndex < toIndex ? 'below' : 'above');
            const items = [...this.currentPlaylist.items];
            if (isNaN(fromIndex) || isNaN(toIndex) || fromIndex === toIndex) return;
            if (fromIndex < 0 || fromIndex >= items.length || toIndex < 0 || toIndex >= items.length) return;
            const [moved] = items.splice(fromIndex, 1);
            let insertAt = toIndex;
            if (position === 'below' && fromIndex > toIndex) {
                insertAt = toIndex + 1;
            } else if (position === 'above' && fromIndex < toIndex) {
                insertAt = toIndex - 1;
            }
            if (insertAt === fromIndex) {
                insertAt = toIndex;
            }
            insertAt = Math.max(0, Math.min(items.length, insertAt));
            items.splice(insertAt, 0, moved);
            this.currentPlaylist.items = items;
            this.playlists = [...this.playlists];
            await this.saveAudioPlaylists(this.playlists);
        },
        getChildPlaylistName(item) {
            if (!item) return '';
            if (item.type === 'playlist') {
                const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'audio');
                return pl ? pl.name : (item.name || '(Deleted Playlist)');
            }
            return this.get_name(item.path || '');
        },
        getChildPlaylistSoundCount(item) {
            if (!item || item.type !== 'playlist') return 0;
            const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'audio');
            return getPlaylistResolvedCount(pl, this.allPlaylistsForSidebar, this.smartPlaylistContext);
        },
        openSettings() {
            this.isSettingsOpen = true;
        },
        closeSettings() {
            this.isSettingsOpen = false;
        },
        setTheme(themeKey) {
            this.currentTheme = themeKey;
            if (typeof document !== 'undefined') {
                document.documentElement.setAttribute('data-theme', themeKey);
            }
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('app_theme', themeKey);
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('app_theme', themeKey).catch(() => {});
            }
        },
        async loadTheme() {
            let saved = (typeof localStorage !== 'undefined') ? localStorage.getItem('app_theme') : null;
            if (!saved && typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                try {
                    saved = await window.dataService.getSetting('app_theme');
                } catch(e) {}
            }
            const active = saved || 'hypnostation';
            this.setTheme(active);
        },
        get_name(path) {
            if (!path) return '';
            const parts = path.split(/[\\/]/);
            return parts[parts.length - 1];
        },
        getSoundUrl(path) {
            if (!path) return '';
            const s = String(path).trim();
            if (!s || s.startsWith('media://') || s.startsWith('http://') || s.startsWith('https://') || s.startsWith('blob:') || s.startsWith('data:')) {
                return s;
            }
            let clean = s.replace(/^[\\/]+/, '').replace(/\\/g, '/');
            if (!clean.toLowerCase().startsWith('files/')) {
                clean = 'files/soundbites/' + clean;
            }
            if (typeof window !== 'undefined' && window.electronAPI) {
                const encoded = clean.split('/').map(seg => {
                    try { return encodeURIComponent(decodeURIComponent(seg)); } catch (_) { return encodeURIComponent(seg); }
                }).join('/');
                return 'media://local/' + encoded;
            }
            return clean;
        },
        // Dedicated Window Controls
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
        async collapseWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                this.isWindowCollapsed = await window.hypnostationWindow.collapse();
            }
        },
        closeWindow() {
            if (typeof window !== 'undefined' && window.hypnostationWindow) {
                window.hypnostationWindow.close();
            }
        },
        // Playlist Playback Management
        scheduleNextTrack() {
            this.clearPlaylistDelay();
            if (this.playlistDelayMode === 'none' || !this.playlistDelayMode) {
                this.playNextTrack(true);
                return;
            }

            let delaySec = 3;
            if (this.playlistDelayMode === 'fixed') {
                delaySec = Math.max(1, Number(this.playlistDelayFixed) || 3);
            } else if (this.playlistDelayMode === 'random') {
                const min = Math.max(1, Number(this.playlistDelayMin) || 2);
                const max = Math.max(min, Number(this.playlistDelayMax) || 6);
                delaySec = Math.floor(Math.random() * (max - min + 1)) + min;
            }

            this.playlistDelayCountdown = delaySec;
            this.playlistDelayTimer = setInterval(() => {
                if (this.playlistDelayCountdown !== null && this.playlistDelayCountdown > 1) {
                    this.playlistDelayCountdown--;
                } else {
                    this.clearPlaylistDelay();
                    this.playNextTrack(true);
                }
            }, 1000);
        },
        clearPlaylistDelay() {
            if (this.playlistDelayTimer) {
                clearInterval(this.playlistDelayTimer);
                this.playlistDelayTimer = null;
            }
            this.playlistDelayCountdown = null;
        },
        getPlayablePlaylistSounds() {
            if (this.selectedPlaylistId && this.currentPlaylist && this.currentPlaylist.is_meta) {
                return this.flattenMetaPlaylist(this.currentPlaylist, this.allPlaylistsForSidebar);
            }
            return this.filteredSounds || [];
        },
        getActiveQueue() {
            if (this.isPlaylistPlaying && Array.isArray(this.activePlaybackQueue) && this.activePlaybackQueue.length > 0) {
                return this.activePlaybackQueue;
            }
            return this.getPlayablePlaylistSounds();
        },
        playSoundDirect(sound) {
            if (!sound) return;
            this.selectedSound = sound;
            this.loadSoundTags(sound);
            this.activePlayerSound = sound;
            this.isPlayerBarCollapsed = false;

            if (this.previewAudio) {
                this.previewAudio.pause();
                this.previewAudio.currentTime = 0;
                this.previewAudio.src = this.getSoundUrl(sound);
                this.previewAudio.load();
                this.previewAudio.play().then(() => {
                    this.isPlayingPreview = true;
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.incrementListenCount === 'function') {
                        window.dataService.incrementListenCount(sound).then(newCount => {
                            if (typeof newCount === 'number') {
                                this.listenCounts = {
                                    ...this.listenCounts,
                                    [sound]: newCount,
                                    [this.get_name(sound)]: newCount
                                };
                            }
                        }).catch(() => {});
                    }
                }).catch(e => {
                    console.warn('Audio preview play failed:', e);
                    this.isPlayingPreview = false;
                });
            }
        },
        startPlaylistPlayback(shuffle = null) {
            this.clearPlaylistDelay();
            if (typeof shuffle === 'boolean') {
                this.playlistShuffle = shuffle;
            }
            const currentKey = this.isViewingFavorites ? 'favorites' : (this.selectedPlaylistId || 'all');
            const playable = this.getPlayablePlaylistSounds();
            if (playable.length === 0) return;

            this.activePlaybackQueue = [...playable];
            this.activePlayingPlaylistId = currentKey;
            this.activeMetaPlaylist = (this.currentPlaylist && this.currentPlaylist.is_meta)
                ? JSON.parse(JSON.stringify(this.currentPlaylist))
                : null;
            this.isPlaylistPlaying = true;

            if (this.playlistShuffle) {
                this.buildShuffledOrder(this.activePlaybackQueue);
                this.playlistPlaybackIndex = this.shuffledOrder[0] !== undefined ? this.shuffledOrder[0] : 0;
            } else {
                const refSound = (this.selectedSound && this.activePlaybackQueue.includes(this.selectedSound)) ? this.selectedSound : null;
                const curIdx = refSound ? this.activePlaybackQueue.indexOf(refSound) : 0;
                this.playlistPlaybackIndex = curIdx !== -1 ? curIdx : 0;
            }

            const targetSound = this.activePlaybackQueue[this.playlistPlaybackIndex];
            if (targetSound) {
                this.playSoundDirect(targetSound);
            }
        },
        togglePlayPlaylist() {
            this.clearPlaylistDelay();
            const currentKey = this.isViewingFavorites ? 'favorites' : (this.selectedPlaylistId || 'all');
            const playable = this.getPlayablePlaylistSounds();
            if (playable.length === 0) return;

            // Only pause if already playing this exact selected playlist!
            if (this.isPlaylistPlaying && this.isPlayingPreview && this.activePlayingPlaylistId === currentKey) {
                this.pausePreview();
                this.isPlaylistPlaying = false;
                return;
            }

            this.startPlaylistPlayback(this.playlistShuffle);
        },
        buildShuffledOrder(customQueue = null) {
            const queue = Array.isArray(customQueue) ? customQueue : this.getActiveQueue();
            const indices = queue.map((_, i) => i);
            for (let i = indices.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [indices[i], indices[j]] = [indices[j], indices[i]];
            }
            this.shuffledOrder = indices;
        },
        playNextTrack(isAutoAdvance = false) {
            this.clearPlaylistDelay();
            let queue = this.getActiveQueue();
            if (queue.length === 0) return;

            if (this.playlistShuffle) {
                if (!this.shuffledOrder || this.shuffledOrder.length !== queue.length) {
                    this.buildShuffledOrder(queue);
                }

                const curSoundIdx = (this.playlistPlaybackIndex >= 0 && this.playlistPlaybackIndex < queue.length)
                    ? this.playlistPlaybackIndex
                    : (this.activePlayerSound ? Math.max(0, queue.indexOf(this.activePlayerSound)) : 0);

                const curShuffPos = this.shuffledOrder.indexOf(curSoundIdx);
                if (curShuffPos === -1) {
                    this.playlistPlaybackIndex = this.shuffledOrder[0] !== undefined ? this.shuffledOrder[0] : 0;
                } else if (curShuffPos < this.shuffledOrder.length - 1) {
                    this.playlistPlaybackIndex = this.shuffledOrder[curShuffPos + 1];
                } else {
                    if (this.playlistLoop === 'none' && isAutoAdvance) {
                        this.isPlaylistPlaying = false;
                        return;
                    }
                    if (this.activeMetaPlaylist && this.activeMetaPlaylist.is_meta) {
                        this.activePlaybackQueue = this.flattenMetaPlaylist(this.activeMetaPlaylist, this.allPlaylistsForSidebar);
                        queue = this.activePlaybackQueue;
                    }
                    this.buildShuffledOrder(queue);
                    this.playlistPlaybackIndex = this.shuffledOrder[0] !== undefined ? this.shuffledOrder[0] : 0;
                }
            } else {
                const nextIdx = this.playlistPlaybackIndex + 1;
                if (nextIdx < queue.length) {
                    this.playlistPlaybackIndex = nextIdx;
                } else if (this.playlistLoop === 'all' || !isAutoAdvance) {
                    if (this.activeMetaPlaylist && this.activeMetaPlaylist.is_meta) {
                        this.activePlaybackQueue = this.flattenMetaPlaylist(this.activeMetaPlaylist, this.allPlaylistsForSidebar);
                        queue = this.activePlaybackQueue;
                    }
                    this.playlistPlaybackIndex = 0;
                } else {
                    this.isPlaylistPlaying = false;
                    return;
                }
            }

            const targetSound = queue[this.playlistPlaybackIndex];
            if (targetSound) {
                this.isPlaylistPlaying = true;
                this.playSoundDirect(targetSound);
            }
        },
        playPreviousTrack() {
            this.clearPlaylistDelay();
            const queue = this.getActiveQueue();
            if (queue.length === 0) return;

            if (this.playlistShuffle) {
                if (!this.shuffledOrder || this.shuffledOrder.length !== queue.length) {
                    this.buildShuffledOrder(queue);
                }
                const curSoundIdx = (this.playlistPlaybackIndex >= 0 && this.playlistPlaybackIndex < queue.length)
                    ? this.playlistPlaybackIndex
                    : (this.activePlayerSound ? Math.max(0, queue.indexOf(this.activePlayerSound)) : 0);

                const curShuffPos = this.shuffledOrder.indexOf(curSoundIdx);
                if (curShuffPos > 0) {
                    this.playlistPlaybackIndex = this.shuffledOrder[curShuffPos - 1];
                } else {
                    this.playlistPlaybackIndex = this.shuffledOrder[this.shuffledOrder.length - 1] || 0;
                }
            } else {
                const prevIdx = this.playlistPlaybackIndex - 1;
                if (prevIdx >= 0) {
                    this.playlistPlaybackIndex = prevIdx;
                } else {
                    this.playlistPlaybackIndex = Math.max(0, queue.length - 1);
                }
            }

            const targetSound = queue[this.playlistPlaybackIndex];
            if (targetSound) {
                this.isPlaylistPlaying = true;
                this.playSoundDirect(targetSound);
            }
        },
        togglePlaylistShuffle() {
            this.playlistShuffle = !this.playlistShuffle;
            if (this.playlistShuffle) {
                this.buildShuffledOrder();
            }
        },
        togglePlaylistLoop() {
            if (this.playlistLoop === 'none') {
                this.playlistLoop = 'all';
            } else if (this.playlistLoop === 'all') {
                this.playlistLoop = 'one';
            } else {
                this.playlistLoop = 'none';
            }
        },
        formatTime(seconds) {
            if (!seconds || isNaN(seconds)) return '0:00';
            const mins = Math.floor(seconds / 60);
            const secs = Math.floor(seconds % 60);
            return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
        },
        handleKeydown(e) {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
                if (e.key === 'Escape') {
                    e.target.blur();
                    this.tagSuggestionsOpen = false;
                }
                return;
            }

            if (e.key === 'Escape') {
                if (this.isJukeboxStudioOpen) {
                    this.isJukeboxStudioOpen = false;
                    return;
                } else if (this.plContextMenu && this.plContextMenu.visible) {
                    this.closePlaylistContextMenu();
                    return;
                } else if (this.batchPopoverMode) {
                    this.batchPopoverMode = null;
                    return;
                } else if (this.selectedItems && this.selectedItems.length > 0) {
                    this.clearMultiSelection();
                    return;
                }
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A') && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                this.selectAllVisibleItems();
                return;
            }
            if (e.key === 'Delete' && this.selectedItems && this.selectedItems.length > 0) {
                e.preventDefault();
                this.batchPopoverMode = 'delete';
                return;
            }

            const sounds = this.filteredSounds || [];
            if (sounds.length > 0) {
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.min(sounds.length - 1, this.keyboardFocusedIndex + 1);
                    this.selectedSound = sounds[this.keyboardFocusedIndex];
                    this.loadSoundTags(this.selectedSound);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.max(0, this.keyboardFocusedIndex - 1);
                    this.selectedSound = sounds[this.keyboardFocusedIndex];
                    this.loadSoundTags(this.selectedSound);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'Home') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = 0;
                    this.selectedSound = sounds[0];
                    this.loadSoundTags(this.selectedSound);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'End') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = sounds.length - 1;
                    this.selectedSound = sounds[sounds.length - 1];
                    this.loadSoundTags(this.selectedSound);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (this.keyboardFocusedIndex >= 0 && this.keyboardFocusedIndex < sounds.length) {
                        this.togglePlaySound(sounds[this.keyboardFocusedIndex]);
                    } else if (this.selectedSound) {
                        this.togglePlaySound(this.selectedSound);
                    }
                } else if (e.key === 'Escape') {
                    if (this.plContextMenu.visible) {
                        this.closePlaylistContextMenu();
                    } else if (this.isCreatingPlaylist) {
                        this.isCreatingPlaylist = false;
                    } else if (this.searchQuery) {
                        this.searchQuery = '';
                    } else if (this.isViewingFavorites || this.selectedPlaylistId) {
                        this.isViewingFavorites = false;
                        this.selectedPlaylistId = null;
                    } else if (this.selectedSound) {
                        this.selectedSound = null;
                    }
                } else if (e.key === 'f' || e.key === 'F') {
                    if (this.selectedSound) {
                        this.toggleFavorite(this.selectedSound);
                    }
                }
            }
        },

        filterByTag(tag) {
            if (!tag) return;
            this.searchQuery = tag;
            this.searchMode = 'tags';
            this.onSearchChange();
        },
        async createPlaylist(nameArg) {
            const name = (typeof nameArg === 'string' && nameArg.trim()) ? nameArg.trim() : (this.newPlaylistName || '').trim();
            if (!name) return;
            const newPl = {
                id: 'pl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
                name: name,
                sounds: this.selectedSound ? [this.selectedSound] : [],
                createdAt: new Date().toISOString()
            };
            const updated = [...this.playlists, newPl];
            this.playlists = updated;
            this.selectedPlaylistId = newPl.id;
            this.isViewingFavorites = false;
            this.newPlaylistName = '';
            this.isCreatingPlaylist = false;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveAudioPlaylists === 'function') {
                await window.dataService.saveAudioPlaylists(updated);
            }
        },
        async deletePlaylist(id) {
            const updated = this.playlists.filter(p => p.id !== id);
            this.playlists = updated;
            if (this.selectedPlaylistId === id) {
                this.selectedPlaylistId = 'all';
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveAudioPlaylists === 'function') {
                await window.dataService.saveAudioPlaylists(updated);
            }
        },
        async addSoundToPlaylist(sound, playlistId) {
            if (!sound || !playlistId) return;
            const updated = this.playlists.map(pl => {
                if (pl.id === playlistId) {
                    const sounds = Array.isArray(pl.sounds) ? [...pl.sounds] : [];
                    if (!sounds.includes(sound)) {
                        sounds.push(sound);
                    }
                    return { ...pl, sounds };
                }
                return pl;
            });
            this.playlists = updated;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveAudioPlaylists === 'function') {
                await window.dataService.saveAudioPlaylists(updated);
            }
        },
        async removeSoundFromPlaylist(sound, playlistId) {
            if (!sound || !playlistId) return;
            const updated = this.playlists.map(pl => {
                if (pl.id === playlistId) {
                    const sounds = (pl.sounds || []).filter(s => s !== sound);
                    return { ...pl, sounds };
                }
                return pl;
            });
            this.playlists = updated;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveAudioPlaylists === 'function') {
                await window.dataService.saveAudioPlaylists(updated);
            }
        },
        async loadSounds() {
            if (typeof window !== 'undefined' && window.dataService) {
                let cached = window.dataService.getCachedMedia('soundbite');
                if (!cached || cached.length === 0) {
                    cached = await window.dataService.getMedia('soundbite');
                }
                this.sounds = cached || [];
                await this.update_files(this.dir || 'files/soundbites', true);
            }
        },
        async update_files(target, preserveViewModes = false) {
            if (!preserveViewModes) {
                this.isViewingFavorites = false;
                this.selectedPlaylistId = 'all';
            }
            this.dir = target || 'files/soundbites';
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.buildPage === 'function') {
                try {
                    const page = await window.dataService.buildPage(this.dir);
                    if (page && (Array.isArray(page.files) || Array.isArray(page.dirs))) {
                        this.dirFiles = [...(page.files || [])];
                        this.dirs = [...(page.dirs || [])];
                        if (page.files && page.files.length > 0) {
                            const merged = new Set([...(this.sounds || []), ...page.files]);
                            this.sounds = Array.from(merged);
                        }
                        return;
                    }
                } catch (e) {}
            }
        },
        navigateTo(target, addToHistory = true) {
            if (!target) return;
            if (target === this.dir && this.selectedPlaylistId === 'all' && !this.isViewingFavorites) return;
            this.selectedPlaylistId = 'all';
            this.isViewingFavorites = false;
            this.selectedSound = null;
            if (addToHistory) {
                this.backStack.push(this.dir);
                this.forwardStack = [];
            }
            this.dir = target;
            this.update_files(target);
        },
        open(target) {
            this.navigateTo(target);
        },
        up() {
            if (!this.canGoUp) return;
            const clean = (this.dir || '').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
            const parts = clean.split('/');
            parts.pop();
            const parentPath = parts.join('/');
            if (parentPath.startsWith('files')) {
                this.navigateTo(parentPath);
            }
        },
        back() {
            if (!this.canGoBack) return;
            this.forwardStack.push(this.dir);
            const target = this.backStack.pop();
            this.navigateTo(target, false);
        },
        forward() {
            if (!this.canGoForward) return;
            this.backStack.push(this.dir);
            const target = this.forwardStack.pop();
            this.navigateTo(target, false);
        },
        goToBreadcrumb(path) {
            this.navigateTo(path);
        },
        startEditingPath() {
            this.editablePath = this.dir;
            this.isEditingPath = true;
            this.$nextTick(() => {
                if (this.$refs.addressBarInput) {
                    this.$refs.addressBarInput.focus();
                    this.$refs.addressBarInput.select();
                }
            });
        },
        submitPath() {
            this.isEditingPath = false;
            if (this.editablePath && this.editablePath !== this.dir && this.editablePath.startsWith('files')) {
                this.navigateTo(this.editablePath);
            }
        },
        cancelEditingPath() {
            this.isEditingPath = false;
        },
        async loadPlaylists() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAudioPlaylists === 'function') {
                const res = await window.dataService.getAudioPlaylists();
                this.playlists = Array.isArray(res) ? [...res] : [];
            }
        },
        async loadAllListenCounts() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllListenCounts === 'function') {
                const map = await window.dataService.getAllListenCounts();
                this.listenCounts = map || {};
            }
        },
        getListenCount(path) {
            if (!path) return 0;
            const base = this.get_name(path);
            return this.listenCounts[path] || this.listenCounts[base] || 0;
        },
        normalizeFavKey(sound) {
            if (!sound) return '';
            return String(sound).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        },
        loadMoreSounds() {
            this.renderLimit = (this.renderLimit || 100) + 100;
        },
        onAudioListScroll(event) {
            const el = event && event.target;
            if (!el || !this.hasMoreSounds) return;
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 280) {
                this.loadMoreSounds();
            }
        },
        async loadFavorites() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.fetchByTags === 'function') {
                try {
                    const res = await window.dataService.fetchByTags(['favorited']);
                    const files = Array.isArray(res) ? res : (res.files || []);
                    const map = {};
                    files.forEach(f => {
                        map[f] = true;
                        map[this.normalizeFavKey(f)] = true;
                    });
                    this.favoriteAudioMap = map;
                } catch (e) {}
            }
        },
        isSoundFavorited(sound) {
            if (!sound) return false;
            const norm = this.normalizeFavKey(sound);
            return Boolean(this.favoriteAudioMap[sound] || this.favoriteAudioMap[norm]);
        },
        async toggleFavorite(sound) {
            if (!sound) return;
            const isFav = this.isSoundFavorited(sound);
            const norm = this.normalizeFavKey(sound);
            const newMap = { ...this.favoriteAudioMap };

            if (isFav) {
                delete newMap[sound];
                delete newMap[norm];
                this.favoriteAudioMap = newMap;
                if (this.selectedSound === sound) {
                    this.selectedSoundTags = this.selectedSoundTags.filter(t => t !== 'favorited');
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                    await window.dataService.removeTag(sound, 'favorited');
                } else if (typeof socket !== 'undefined' && socket.send) {
                    socket.send(JSON.stringify({ arg: 'R_TAG', path: sound, tag: 'favorited' }));
                }
            } else {
                newMap[sound] = true;
                newMap[norm] = true;
                this.favoriteAudioMap = newMap;
                if (this.selectedSound === sound) {
                    if (!this.selectedSoundTags.includes('favorited')) {
                        this.selectedSoundTags.push('favorited');
                    }
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                    await window.dataService.setTag(sound, 'favorited');
                } else if (typeof socket !== 'undefined' && socket.send) {
                    socket.send(JSON.stringify({ arg: 'S_TAG', path: sound, tag: 'favorited' }));
                }
            }
        },
        selectPlaylist(plId, isFav = false) {
            const currentKey = this.isViewingFavorites ? 'favorites' : this.selectedPlaylistId;
            const nextKey = isFav ? 'favorites' : plId;
            if (currentKey !== nextKey) {
                this.selectedSound = null;
                this.selectedSoundTags = [];
            }
            this.selectedPlaylistId = plId;
            this.isViewingFavorites = Boolean(isFav);
            this.userChangedSortInPlaylist = false;
            if (plId && plId !== 'all' && plId !== 'favorites') {
                this.sortSelection = 'playlist_order';
            } else if (this.sortSelection === 'playlist_order') {
                this.sortSelection = 'name_asc';
            }
            this.keyboardFocusedIndex = -1;
        },
        onSearchChange() {
            this.selectedSound = null;
            this.selectedSoundTags = [];
            this.keyboardFocusedIndex = -1;
        },
        toggleFavoritesFilter() {
            const nextFav = !this.isViewingFavorites;
            this.selectPlaylist(nextFav ? 'favorites' : 'all', nextFav);
        },
        async togglePlaySound(sound) {
            if (!sound) return;
            if (this.activePlayerSound === sound && this.isPlayingPreview) {
                this.pausePreview();
                return;
            }
            // Resume paused active sound in-place without resetting to 0:00 or re-incrementing listen count
            if (this.activePlayerSound === sound && this.previewAudio && this.previewAudio.src && this.previewAudio.paused && this.previewAudio.currentTime > 0 && !this.previewAudio.ended) {
                this.isPlayerBarCollapsed = false;
                this.previewAudio.play().then(() => {
                    this.isPlayingPreview = true;
                }).catch(err => {
                    console.warn('Audio preview resume error:', err);
                    this.isPlayingPreview = false;
                });
                return;
            }
            this.activePlayerSound = sound;
            this.isPlayerBarCollapsed = false;

            if (this.previewAudio) {
                this.previewAudio.src = this.getSoundUrl(sound);
                this.previewAudio.load();
                this.previewAudio.play().then(() => {
                    this.isPlayingPreview = true;
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.incrementListenCount === 'function') {
                        window.dataService.incrementListenCount(sound).then(newCount => {
                            const norm = this.normalizeFavKey(sound);
                            this.listenCounts = {
                                ...this.listenCounts,
                                [sound]: newCount,
                                [norm]: newCount
                            };
                        }).catch(() => {});
                    }
                }).catch(err => {
                    console.warn('Audio preview play error:', err);
                    this.isPlayingPreview = false;
                });
            }
        },
        pausePreview() {
            if (this.previewAudio) {
                this.previewAudio.pause();
                this.isPlayingPreview = false;
            }
        },
        togglePlayerBarCollapse() {
            this.isPlayerBarCollapsed = !this.isPlayerBarCollapsed;
        },
        closePlayerBar() {
            this.pausePreview();
            this.isPlaylistPlaying = false;
            this.activePlayerSound = null;
            this.isPlayerBarCollapsed = false;
        },
        onSeekScrubber(event) {
            if (!this.previewAudio || !this.previewDuration) return;
            const progress = parseFloat(event.target.value);
            const targetTime = (progress / 100) * this.previewDuration;
            this.previewAudio.currentTime = targetTime;
            this.previewCurrentTime = targetTime;
        },
        onVolumeChange(event) {
            const vol = parseFloat(event.target.value);
            this.previewVolume = vol;
            if (this.previewAudio) {
                this.previewAudio.volume = vol;
            }
        },
        toggleMuteVolume() {
            if (this.previewVolume > 0) {
                this.preMuteVolume = this.previewVolume;
                this.onVolumeChange({ target: { value: 0 } });
            } else {
                this.onVolumeChange({ target: { value: this.preMuteVolume || 0.8 } });
            }
        },
        togglePlaylistSidebar() {
            this.isPlaylistSidebarCollapsed = !this.isPlaylistSidebarCollapsed;
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('audio_playlist_sidebar_collapsed', String(this.isPlaylistSidebarCollapsed));
            }
        },
        async loadAllAudioTags() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllMediaTagsMap === 'function') {
                try {
                    const map = await window.dataService.getAllMediaTagsMap('soundbite');
                    this.soundTags = map || {};
                } catch (e) {}
            }
        },
        async loadSoundTags(sound) {
            if (!sound) return;
            this.isLoadingTags = true;
            this.selectedSoundTags = [];
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getTags === 'function') {
                try {
                    const tags = await window.dataService.getTags(sound);
                    this.selectedSoundTags = tags || [];
                    this.soundTags[sound] = this.selectedSoundTags;
                    this.soundTags[this.get_name(sound)] = this.selectedSoundTags;
                    this.isLoadingTags = false;
                    return;
                } catch (e) {}
            }
            if (typeof socket !== 'undefined' && socket.send) {
                socket.send(JSON.stringify({
                    arg: 'F_TAGS',
                    path: sound
                }));
            }
        },
        async loadAllAvailableTags() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllTags === 'function') {
                try {
                    const tags = await window.dataService.getAllTags();
                    if (Array.isArray(tags)) {
                        this.availableTags = [...new Set(tags.map(t => (typeof t === 'object' && t !== null ? String(t.name || '') : String(t || '')).toLowerCase()).filter(Boolean))];
                        return;
                    }
                } catch(e) {}
            }
            const tagSet = new Set(['favorited', 'ambient', 'focus', 'fast', 'slow', 'nature', 'abstract', 'loop', 'bass', 'beat']);
            if (this.soundTags) {
                Object.values(this.soundTags).forEach(arr => {
                    if (Array.isArray(arr)) arr.forEach(t => tagSet.add(String(t).toLowerCase()));
                });
            }
            this.availableTags = Array.from(tagSet);
        },
        onTagInput() {
            if (this.newTag && this.newTag.includes(',')) {
                const parts = this.newTag.split(',');
                const toAdd = parts[0].trim();
                this.newTag = parts.slice(1).join(',');
                if (toAdd) {
                    this.commitTagDirect(toAdd);
                }
                return;
            }
            this.tagSuggestionsOpen = Boolean(this.newTag && this.newTag.trim().length > 0 && this.tagSuggestions.length > 0);
            this.tagAutocompleteIndex = -1;
        },
        onTagInputFocus() {
            if (this.newTag && this.newTag.trim().length > 0 && this.tagSuggestions.length > 0) {
                this.tagSuggestionsOpen = true;
            }
        },
        onTagInputBlur() {
            setTimeout(() => {
                this.tagSuggestionsOpen = false;
            }, 200);
        },
        selectNextTagSuggestion() {
            if (!this.tagSuggestionsOpen || this.tagSuggestions.length === 0) return;
            this.tagAutocompleteIndex = (this.tagAutocompleteIndex + 1) % this.tagSuggestions.length;
        },
        selectPrevTagSuggestion() {
            if (!this.tagSuggestionsOpen || this.tagSuggestions.length === 0) return;
            this.tagAutocompleteIndex = (this.tagAutocompleteIndex - 1 + this.tagSuggestions.length) % this.tagSuggestions.length;
        },
        chooseTagSuggestion(tag) {
            if (!tag) return;
            this.commitTagDirect(tag);
            this.tagSuggestionsOpen = false;
            this.newTag = '';
        },
        async commitTagDirect(rawTag) {
            const tag = String(rawTag || '').trim().toLowerCase().replace(/^#/, '');
            if (!tag) return;
            if (!this.selectedSoundTags.includes(tag)) {
                this.selectedSoundTags.push(tag);
                if (!this.availableTags.includes(tag)) {
                    this.availableTags.push(tag);
                }
                const file = this.selectedSound;
                if (file) {
                    const base = this.get_name(file);
                    this.soundTags = {
                        ...this.soundTags,
                        [file]: [...this.selectedSoundTags],
                        [base]: [...this.selectedSoundTags]
                    };
                    if (tag === 'favorited') {
                        this.favoriteAudioMap = { ...this.favoriteAudioMap, [file]: true, [base]: true };
                    }
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                        try { await window.dataService.setTag(file, tag); } catch(e) {}
                    }
                }
            }
        },
        async addTag() {
            if (!this.newTag || !this.newTag.trim() || !this.selectedSound) return;
            if (this.tagSuggestionsOpen && this.tagAutocompleteIndex >= 0 && this.tagSuggestions[this.tagAutocompleteIndex]) {
                this.chooseTagSuggestion(this.tagSuggestions[this.tagAutocompleteIndex]);
                return;
            }
            const tag = this.newTag.trim().toLowerCase().replace(/^#/, '');
            await this.commitTagDirect(tag);
            this.newTag = '';
            this.tagSuggestionsOpen = false;
        },
        async removeTag(tag) {
            if (!this.selectedSound) return;
            this.selectedSoundTags = this.selectedSoundTags.filter(t => t !== tag);
            const nextMap = { ...(this.soundTags || {}) };
            const curKey = this.selectedSound;
            const normKey = String(curKey).replace(/\\/g, '/').replace(/^\/+/, '');
            const base = this.get_name(this.selectedSound);
            const keys = new Set([curKey, normKey, base, base ? base.toLowerCase() : ''].filter(Boolean));
            for (const k of keys) {
                if (Array.isArray(nextMap[k])) {
                    nextMap[k] = nextMap[k].filter(t => t !== tag);
                }
            }
            this.soundTags = nextMap;
            if (tag === 'favorited') {
                delete this.favoriteAudioMap[this.selectedSound];
                delete this.favoriteAudioMap[base];
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                await window.dataService.removeTag(this.selectedSound, tag);
            }
        },
        scrollFocusedItemIntoView() {
            this.$nextTick(() => {
                const el = document.querySelector('.sound-card.keyboard-focused, .playlist-track-row.keyboard-focused');
                if (el && typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
                }
            });
        },
        isItemMultiSelected(sound) {
            return this.selectedItemsSet.has(sound);
        },
        handleSoundRowClick(sound, index, event) {
            const list = this.filteredSounds || [];
            if (event && event.shiftKey) {
                const anchor = this.lastSelectedIndex >= 0 ? this.lastSelectedIndex : 0;
                const start = Math.min(anchor, index);
                const end = Math.max(anchor, index);
                const rangeSounds = list.slice(start, end + 1).filter(Boolean);
                const merged = (event.ctrlKey || event.metaKey)
                    ? Array.from(new Set([...(this.selectedItems || []), ...rangeSounds]))
                    : rangeSounds;
                this.selectedItems = merged;
                this.lastSelectedIndex = index;
                return;
            }
            if (event && (event.ctrlKey || event.metaKey)) {
                const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
                if (this.selectedSound && cur.length === 0 && this.selectedSound !== sound) {
                    cur.push(this.selectedSound);
                }
                const existingIdx = cur.indexOf(sound);
                if (existingIdx !== -1) {
                    cur.splice(existingIdx, 1);
                } else {
                    cur.push(sound);
                }
                this.selectedItems = cur;
                this.lastSelectedIndex = index;
                return;
            }
            this.selectedItems = [];
            this.batchPopoverMode = null;
            this.lastSelectedIndex = index;
            this.keyboardFocusedIndex = index;
            this.selectedSound = sound;
            this.loadSoundTags(sound);
        },
        toggleItemMultiSelect(payload) {
            const sound = payload && (payload.file || payload.item || payload.sound);
            if (!sound) return;
            const list = this.filteredSounds || [];
            const idx = payload.index !== undefined ? payload.index : list.indexOf(sound);
            if (payload.event && payload.event.shiftKey && idx !== -1) {
                this.handleSoundRowClick(sound, idx, payload.event);
                return;
            }
            const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
            const existingIdx = cur.indexOf(sound);
            if (existingIdx !== -1) {
                cur.splice(existingIdx, 1);
            } else {
                cur.push(sound);
            }
            this.selectedItems = cur;
            if (idx !== -1) this.lastSelectedIndex = idx;
        },
        selectAllVisibleItems() {
            this.selectedItems = [...(this.filteredSounds || [])];
        },
        clearMultiSelection() {
            this.selectedItems = [];
            this.lastSelectedIndex = -1;
            this.batchPopoverMode = null;
            this.batchTagInput = '';
        },
        async applyBatchFavorite() {
            const targets = [...(this.selectedItems || [])];
            if (targets.length === 0) return;
            const allFav = targets.every(s => this.isSoundFavorited(s));
            for (const s of targets) {
                const isFav = this.isSoundFavorited(s);
                if (allFav && isFav) {
                    await this.toggleFavorite(s);
                } else if (!allFav && !isFav) {
                    await this.toggleFavorite(s);
                }
            }
        },
        async applyBatchTag(explicitTag = null) {
            const raw = String(explicitTag !== null ? explicitTag : this.batchTagInput || '').trim().replace(/^#+/, '');
            if (!raw || !this.selectedItems || this.selectedItems.length === 0) return;
            const tagsToAdd = raw.split(/[,\s]+/).map(t => t.trim().replace(/^#+/, '')).filter(Boolean);
            for (const sound of this.selectedItems) {
                const base = this.get_name(sound);
                const curTags = Array.isArray(this.soundTags[sound]) ? [...this.soundTags[sound]] : [];
                for (const tag of tagsToAdd) {
                    if (!curTags.includes(tag)) curTags.push(tag);
                    if (typeof window !== 'undefined' && window.dataService) {
                        await window.dataService.setTag(sound, tag);
                    }
                }
                this.soundTags = {
                    ...this.soundTags,
                    [sound]: curTags,
                    [base]: curTags
                };
                if (this.selectedSound === sound) {
                    this.selectedSoundTags = [...curTags];
                }
            }
            for (const tag of tagsToAdd) {
                if (!this.availableTags.includes(tag)) {
                    this.availableTags.push(tag);
                }
            }
            this.batchTagInput = '';
            this.batchPopoverMode = null;
        },
        openBatchPlaylistMenu(event) {
            if (!this.selectedItems || this.selectedItems.length === 0) return;
            const x = event ? Math.min(window.innerWidth - 260, event.clientX || 200) : 200;
            const y = event ? Math.max(60, (event.clientY || 300) - 320) : 200;
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: this.selectedItems[0],
                batchFiles: [...this.selectedItems],
                targetFolder: null,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        openBatchMoveModal() {
            if (!this.selectedItems || this.selectedItems.length === 0) return;
            if (this.$refs.contextMenuRef && typeof this.$refs.contextMenuRef.openMovePopout === 'function') {
                this.$refs.contextMenuRef.openMovePopout(false, [...this.selectedItems]);
            }
        },
        async onBatchMoveItems({ files, targetDir }) {
            const list = Array.isArray(files) ? files : [...(this.selectedItems || [])];
            if (list.length === 0 || !targetDir || typeof window === 'undefined' || !window.dataService) return;
            for (const file of list) {
                const res = await window.dataService.moveItem(file, targetDir);
                if (res && res.success && res.newPath) {
                    const newPath = res.newPath;
                    this.sounds = (this.sounds || []).map(s => s === file ? newPath : s);
                    if (this.selectedSound === file) {
                        this.selectedSound = newPath;
                    }
                    if (this.activePlayerSound === file) {
                        this.activePlayerSound = newPath;
                    }
                }
            }
            this.clearMultiSelection();
            await this.loadSounds();
            await this.loadPlaylists();
        },
        async onBatchDeleteItems(files = null) {
            const list = Array.isArray(files) ? files : [...(this.selectedItems || [])];
            if (list.length === 0 || typeof window === 'undefined' || !window.dataService) return;
            for (const file of list) {
                if (this.activePlayerSound === file) {
                    this.closePlayerBar();
                }
                const res = await window.dataService.deleteItem(file);
                if (res && res.success && this.selectedSound === file) {
                    this.selectedSound = null;
                }
            }
            this.clearMultiSelection();
            await this.loadSounds();
            await this.loadPlaylists();
        },
        openPlaylistContextMenu(event, sound) {
            if (!sound) return;
            const x = event ? Math.min(window.innerWidth - 260, event.clientX || 100) : 100;
            const y = event ? Math.min(window.innerHeight - 380, event.clientY || 100) : 100;
            const isBatch = Array.isArray(this.selectedItems) && this.selectedItems.length > 1 && this.selectedItems.includes(sound);
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: sound,
                batchFiles: isBatch ? [...this.selectedItems] : [],
                targetFolder: null,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        openFolderContextMenu(event, folderPath) {
            if (!folderPath) return;
            const x = event ? Math.min(window.innerWidth - 260, event.clientX || 100) : 100;
            const y = event ? Math.min(window.innerHeight - 380, event.clientY || 100) : 100;
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: null,
                targetFolder: folderPath,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        openBackgroundContextMenu(event) {
            const x = event ? Math.min(window.innerWidth - 260, event.clientX || 100) : 100;
            const y = event ? Math.min(window.innerHeight - 380, event.clientY || 100) : 100;
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: null,
                targetFolder: null,
                targetPlaylist: null,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        onContextOpenFolder(folderPath) {
            if (!folderPath) return;
            this.open(folderPath);
        },
        async onContextCreateFolder({ parentDir, folderName }) {
            if (!folderName || typeof window === 'undefined' || !window.dataService) return;
            const targetParent = parentDir || this.dir || 'files/soundbites';
            const res = await window.dataService.createFolder(targetParent, folderName);
            const createdPath = res && (res.newPath || res.folderPath);
            if (res && res.success && createdPath) {
                if (!(this.dirs || []).includes(createdPath)) {
                    this.dirs = [...(this.dirs || []), createdPath];
                }
                await this.update_files(this.dir || 'files/soundbites', true);
            }
        },
        onContextStartRenameFolder(folderPath) {
            if (!folderPath) return;
            this.renamingFolder = folderPath;
            this.renamingFolderValue = this.get_name(folderPath);
            this.$nextTick(() => {
                const rawRef = this.$refs.audioFolderRenameInputEl;
                const input = Array.isArray(rawRef) ? rawRef[0] : rawRef;
                if (input && typeof input.focus === 'function') {
                    input.focus();
                    if (typeof input.select === 'function') input.select();
                }
            });
        },
        async commitAudioFolderRowRename(folderPath) {
            if (this.renamingFolder !== folderPath) return;
            const trimmed = String(this.renamingFolderValue || '').trim();
            const oldName = this.get_name(folderPath);
            this.renamingFolder = null;
            this.renamingFolderValue = '';
            if (!trimmed || trimmed === oldName) return;
            await this.onContextRenameFolder({ folder: folderPath, newName: trimmed });
        },
        cancelAudioFolderRowRename() {
            this.renamingFolder = null;
            this.renamingFolderValue = '';
        },
        async onContextRenameFolder({ folder, newName }) {
            if (!folder || !newName || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.renameItem(folder, newName, true);
            if (res && res.success && res.newPath) {
                const newFolderPath = res.newPath;
                const prefix = folder.replace(/\/+$/, '') + '/';
                const newPrefix = newFolderPath.replace(/\/+$/, '') + '/';
                this.dirs = (this.dirs || []).map(d => d === folder ? newFolderPath : (d.startsWith(prefix) ? newPrefix + d.slice(prefix.length) : d));
                this.sounds = (this.sounds || []).map(s => s.startsWith(prefix) ? newPrefix + s.slice(prefix.length) : s);
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.map(s => s.startsWith(prefix) ? newPrefix + s.slice(prefix.length) : s);
                }
                if (this.selectedSound && this.selectedSound.startsWith(prefix)) {
                    this.selectedSound = newPrefix + this.selectedSound.slice(prefix.length);
                }
                await this.update_files(this.dir || 'files/soundbites', true);
                await this.loadPlaylists();
            }
        },
        async onContextMoveFolder({ folder, targetDir }) {
            if (!folder || !targetDir || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.moveItem(folder, targetDir, true);
            if (res && res.success) {
                this.dirs = (this.dirs || []).filter(d => d !== folder);
                await this.loadSounds();
                await this.update_files(this.dir || 'files/soundbites', true);
                await this.loadPlaylists();
            }
        },
        async onContextDeleteFolder(folder) {
            if (!folder || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.deleteItem(folder, true);
            if (res && res.success) {
                const prefix = folder.replace(/\/+$/, '') + '/';
                this.dirs = (this.dirs || []).filter(d => d !== folder);
                this.sounds = (this.sounds || []).filter(s => !s.startsWith(prefix));
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.filter(s => !s.startsWith(prefix));
                }
                if (this.selectedSound && this.selectedSound.startsWith(prefix)) {
                    this.selectedSound = null;
                }
                await this.update_files(this.dir || 'files/soundbites', true);
                await this.loadPlaylists();
            }
        },
        
        onContextPlayOpen(sound) {
            if (!sound) return;
            this.playSoundDirect(sound);
        },
        onContextShowDetails(sound) {
            if (!sound) return;
            this.selectedSound = sound;
            this.loadSoundTags(sound);
        },
        onContextStartRename(sound) {
            if (!sound) return;
            const base = this.get_name(sound);
            const dot = base.lastIndexOf('.');
            this.renamingFile = sound;
            this.renamingValue = dot > 0 ? base.slice(0, dot) : base;
            this.$nextTick(() => {
                const rawRef = this.$refs.audioRowRenameInputEl;
                const input = Array.isArray(rawRef) ? rawRef[0] : rawRef;
                if (input && typeof input.focus === 'function') {
                    input.focus();
                    if (typeof input.select === 'function') input.select();
                }
            });
        },
        async commitAudioRowRename(sound) {
            if (this.renamingFile !== sound) return;
            const trimmed = String(this.renamingValue || '').trim();
            const base = this.get_name(sound);
            const dot = base.lastIndexOf('.');
            const stem = dot > 0 ? base.slice(0, dot) : base;
            this.renamingFile = null;
            this.renamingValue = '';
            if (!trimmed || trimmed === stem) return;
            await this.onContextRenameItem({ file: sound, newName: trimmed });
        },
        cancelAudioRowRename() {
            this.renamingFile = null;
            this.renamingValue = '';
        },
        async onContextRenameItem({ file, newName }) {
            if (!file || !newName || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.renameItem(file, newName);
            if (res && res.success && res.newPath) {
                const newPath = res.newPath;
                this.sounds = (this.sounds || []).map(s => s === file ? newPath : s);
                if (this.selectedSound === file) {
                    this.selectedSound = newPath;
                }
                if (this.activePlayerSound === file) {
                    this.activePlayerSound = newPath;
                }
                await this.loadSounds();
                if (Array.isArray(this.sounds) && !this.sounds.includes(newPath)) {
                    this.sounds = [...this.sounds, newPath];
                }
                await this.loadPlaylists();
            }
        },
        async onContextMoveItem({ file, targetDir }) {
            if (!file || !targetDir || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.moveItem(file, targetDir);
            if (res && res.success && res.newPath) {
                const newPath = res.newPath;
                this.sounds = (this.sounds || []).map(s => s === file ? newPath : s);
                if (this.selectedSound === file) {
                    this.selectedSound = newPath;
                }
                if (this.activePlayerSound === file) {
                    this.activePlayerSound = newPath;
                }
                await this.loadSounds();
                await this.loadPlaylists();
            }
        },
        async onContextDeleteItem(file) {
            if (!file || typeof window === 'undefined' || !window.dataService) return;
            if (this.activePlayerSound === file) {
                this.closePlayerBar();
            }
            const res = await window.dataService.deleteItem(file);
            if (res && res.success) {
                if (this.selectedSound === file) {
                    this.selectedSound = null;
                }
                await this.loadSounds();
                await this.loadPlaylists();
            }
        },
        openPlaylistToPlaylistMenu(event, playlist) {
            if (!playlist) return;
            const x = event ? Math.min(window.innerWidth - 240, event.clientX || 100) : 100;
            const y = event ? Math.min(window.innerHeight - 300, event.clientY || 100) : 100;
            this.plContextMenu = {
                visible: true,
                x,
                y,
                targetFile: null,
                targetPlaylist: playlist,
                newPlaylistName: '',
                showCreateInput: false
            };
        },
        closePlaylistContextMenu() {
            this.plContextMenu.visible = false;
            this.plContextMenu.targetFile = null;
            this.plContextMenu.targetFolder = null;
            this.plContextMenu.targetPlaylist = null;
            this.plContextMenu.newPlaylistName = '';
            this.plContextMenu.showCreateInput = false;
        },
        async toggleFileInPlaylist(playlistId, sound) {
            if (!playlistId) return;
            if (this.plContextMenu && this.plContextMenu.targetPlaylist) {
                const sourcePl = this.plContextMenu.targetPlaylist;
                if (playlistId === sourcePl.id) return;
                const targetPl = (this.playlists || []).find(p => p.id === playlistId);
                if (!targetPl) return;
                if (!Array.isArray(targetPl.items)) targetPl.items = [];
                const existingIdx = targetPl.items.findIndex(it => it && it.type === 'playlist' && it.playlistId === sourcePl.id);
                if (existingIdx !== -1) {
                    targetPl.items.splice(existingIdx, 1);
                    const hasPlaylists = targetPl.items.some(it => it && it.type === 'playlist');
                    if (!hasPlaylists) {
                        targetPl.is_meta = false;
                    }
                } else {
                    targetPl.items.push({
                        type: 'playlist',
                        playlistId: sourcePl.id,
                        name: sourcePl.name,
                        playMode: 'once',
                        loopCount: 1
                    });
                    targetPl.is_meta = true;
                }
                await this.saveAudioPlaylists(this.playlists);
                return;
            }
            const targetSound = sound || (this.plContextMenu && this.plContextMenu.targetFile);
            if (!targetSound) return;
            const pl = (this.playlists || []).find(p => p.id === playlistId && !p.is_meta);
            if (!pl) return;
            if (!Array.isArray(pl.sounds)) pl.sounds = [];
            if (Array.isArray(targetSound)) {
                for (const s of targetSound) {
                    if (s && !pl.sounds.includes(s)) {
                        pl.sounds.push(s);
                    }
                }
            } else {
                const idx = pl.sounds.indexOf(targetSound);
                if (idx !== -1) {
                    pl.sounds.splice(idx, 1);
                } else {
                    pl.sounds.push(targetSound);
                }
            }
            await this.saveAudioPlaylists(this.playlists);
        },
        async createPlaylistAndAdd(sound, explicitName = '') {
            const name = (String(explicitName || '') || this.plContextMenu.newPlaylistName || '').trim();
            if (!name) return;
            if (this.plContextMenu && this.plContextMenu.targetPlaylist) {
                const sourcePl = this.plContextMenu.targetPlaylist;
                const newMeta = {
                    id: 'pl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                    name: name,
                    is_meta: true,
                    sounds: [],
                    items: [{
                        type: 'playlist',
                        playlistId: sourcePl.id,
                        name: sourcePl.name,
                        playMode: 'once',
                        loopCount: 1
                    }],
                    createdAt: new Date().toISOString()
                };
                this.playlists.push(newMeta);
                await this.saveAudioPlaylists(this.playlists);
                this.plContextMenu.newPlaylistName = '';
                this.plContextMenu.showCreateInput = false;
                return;
            }
            const targetSound = sound || (this.plContextMenu && this.plContextMenu.targetFile);
            const newPl = {
                id: 'pl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: name,
                is_meta: false,
                sounds: targetSound ? (Array.isArray(targetSound) ? [...targetSound] : [targetSound]) : [],
                createdAt: new Date().toISOString()
            };
            this.playlists.push(newPl);
            await this.saveAudioPlaylists(this.playlists);
            this.plContextMenu.newPlaylistName = '';
            this.plContextMenu.showCreateInput = false;
        },
        isPlaylistContainingFile(playlistId, sound) {
            if (!playlistId) return false;
            const pl = (this.playlists || []).find(p => p.id === playlistId);
            if (!pl) return false;
            if (this.plContextMenu && this.plContextMenu.targetPlaylist) {
                const sourcePl = this.plContextMenu.targetPlaylist;
                return Boolean(Array.isArray(pl.items) && pl.items.some(it => it && it.type === 'playlist' && it.playlistId === sourcePl.id));
            }
            const targetSound = sound || (this.plContextMenu && this.plContextMenu.targetFile);
            if (!targetSound) return false;
            return Boolean(Array.isArray(pl.sounds) && pl.sounds.includes(targetSound));
        },
        async saveAudioPlaylists(playlistsToSave) {
            const clean = JSON.parse(JSON.stringify(playlistsToSave || this.playlists || []));
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveAudioPlaylists === 'function') {
                try {
                    await window.dataService.saveAudioPlaylists(clean);
                } catch (e) {}
            }
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('audio_playlists', JSON.stringify(clean));
            }
        },
        getMetaPlaylistSummary(metaPl) {
            if (!metaPl || !Array.isArray(metaPl.items)) return { childCount: 0, totalItems: 0, runtime: '0m', text: '0 playlists • 0 tracks' };
            let totalItems = 0;
            let childPlaylistsCount = 0;
            metaPl.items.forEach(it => {
                if (it.type === 'playlist') {
                    childPlaylistsCount++;
                    const child = findPlaylistById(it.playlistId, this.allPlaylistsForSidebar, 'audio');
                    const baseCount = getPlaylistResolvedCount(child, this.allPlaylistsForSidebar, this.smartPlaylistContext);
                    if (it.playMode === 'loop') {
                        totalItems += baseCount * Math.max(1, it.loopCount || 1);
                    } else if (it.playMode === 'shuffle') {
                        totalItems += baseCount > 0 ? Math.max(1, it.loopCount || 1) : 0;
                    } else {
                        totalItems += baseCount;
                    }
                } else if (it.type === 'media') {
                    totalItems += 1;
                }
            });
            const estimatedSecs = totalItems * 15;
            const mins = Math.floor(estimatedSecs / 60);
            const runtime = mins > 0 ? `~${mins}m` : `~${estimatedSecs}s`;
            return {
                childCount: childPlaylistsCount,
                totalItems,
                runtime,
                text: `${childPlaylistsCount} playlist${childPlaylistsCount === 1 ? '' : 's'} • ${totalItems} track${totalItems === 1 ? '' : 's'} • ${runtime}`
            };
        },
        onPlMediaDragStart(e, idx) {
            this.draggedPlMediaIndex = idx;
            if (e && e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(idx));
            }
        },
        onPlMediaDragOver(e, idx) {
            if (this.draggedPlMediaIndex === null || this.draggedPlMediaIndex === idx) return;
            this.dragOverPlMediaIndex = idx;
            const rect = e.currentTarget.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            this.dragOverPlPosition = e.clientY < midY ? 'above' : 'below';
        },
        onPlMediaDragLeave(e, idx) {
            if (this.dragOverPlMediaIndex === idx) {
                this.dragOverPlMediaIndex = null;
                this.dragOverPlPosition = null;
            }
        },
        async onPlMediaDrop(e, targetIdx) {
            if (this.draggedPlMediaIndex === null || !this.currentPlaylist || this.currentPlaylist.is_meta) return;
            const srcIdx = this.draggedPlMediaIndex;
            const dropPos = this.dragOverPlPosition || 'above';
            const displayed = this.filteredSounds || [];
            const movedItem = displayed[srcIdx];
            const targetItem = displayed[targetIdx];
            this.draggedPlMediaIndex = null;
            this.dragOverPlMediaIndex = null;
            this.dragOverPlPosition = null;

            if (srcIdx === targetIdx) return;
            this.userChangedSortInPlaylist = false;
            this.sortSelection = 'playlist_order';

            const sounds = [...(this.currentPlaylist.sounds || [])];
            const actualFrom = (movedItem !== undefined && sounds.indexOf(movedItem) !== -1) ? sounds.indexOf(movedItem) : srcIdx;
            if (actualFrom < 0 || actualFrom >= sounds.length) return;
            const [moved] = sounds.splice(actualFrom, 1);

            let insertAt = (targetItem !== undefined && sounds.indexOf(targetItem) !== -1) ? sounds.indexOf(targetItem) : Math.min(targetIdx, sounds.length);
            if (dropPos === 'below') {
                insertAt = Math.min(sounds.length, insertAt + 1);
            }
            sounds.splice(insertAt, 0, moved);
            this.currentPlaylist.sounds = sounds;
            this.playlists = [...this.playlists];
            await this.saveAudioPlaylists(this.playlists);
        },
        onPlMediaDragEnd() {
            this.draggedPlMediaIndex = null;
            this.dragOverPlMediaIndex = null;
            this.dragOverPlPosition = null;
        },
        onMetaDragStart(e, idx) {
            this.draggedMetaIndex = idx;
            if (e && e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(idx));
            }
        },
        onMetaDragOver(e, idx) {
            if (this.draggedMetaIndex === null || this.draggedMetaIndex === idx) return;
            this.dragOverMetaIndex = idx;
            const rect = e.currentTarget.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            this.dragOverMetaPosition = e.clientY < midY ? 'above' : 'below';
        },
        onMetaDragLeave(e, idx) {
            if (this.dragOverMetaIndex === idx) {
                this.dragOverMetaIndex = null;
                this.dragOverMetaPosition = null;
            }
        },
        async onMetaDrop(e, targetIdx) {
            if (this.draggedMetaIndex === null || !this.currentPlaylist || !this.currentPlaylist.is_meta) return;
            const srcIdx = this.draggedMetaIndex;
            this.draggedMetaIndex = null;
            this.dragOverMetaIndex = null;
            this.dragOverMetaPosition = null;

            if (srcIdx === targetIdx) return;
            const items = this.currentPlaylist.items || [];
            const [moved] = items.splice(srcIdx, 1);
            items.splice(targetIdx, 0, moved);
            this.currentPlaylist.items = [...items];
            await this.saveAudioPlaylists(this.playlists);
        },
        onMetaDragEnd() {
            this.draggedMetaIndex = null;
            this.dragOverMetaIndex = null;
            this.dragOverMetaPosition = null;
        },

        // ==================== MULTI-TRACK JUKEBOX STUDIO & PRESET BUILDER ====================
        openJukeboxStudio() {
            this.loadJukeboxPresets();
            this.isJukeboxStudioOpen = true;
        },
        closeJukeboxStudio() {
            this.isJukeboxStudioOpen = false;
        },
        toggleJukeboxStudio() {
            if (this.isJukeboxStudioOpen) {
                this.closeJukeboxStudio();
            } else {
                this.openJukeboxStudio();
            }
        },
        hasActiveJukeboxPlayback() {
            return Array.isArray(this.jukebox_slots) && this.jukebox_slots.some(s => s && s.playing);
        },
        async loadJukeboxPresets() {
            let loaded = null;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                try {
                    const raw = await window.dataService.getSetting('user_jukebox_presets');
                    if (raw) {
                        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                        if (Array.isArray(parsed)) loaded = parsed;
                    }
                } catch (e) {}
            }
            if (!loaded && typeof localStorage !== 'undefined') {
                try {
                    const localRaw = localStorage.getItem('user_jukebox_presets');
                    if (localRaw) {
                        const parsed = JSON.parse(localRaw);
                        if (Array.isArray(parsed)) loaded = parsed;
                    }
                } catch (e) {}
            }
            if (Array.isArray(loaded)) {
                this.user_jukebox_presets = loaded;
            }
        },
        persistJukeboxPresets() {
            const serialized = JSON.stringify(this.user_jukebox_presets || []);
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('user_jukebox_presets', serialized);
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('user_jukebox_presets', serialized).catch(() => {});
            }
        },
        captureJukeboxPresetSlots() {
            return (this.jukebox_slots || []).map(s => ({
                type: s.type || (s.mode === 'loop' ? 'single' : 'playlist'),
                src: s.src,
                playlist: Array.isArray(s.playlist) ? [...s.playlist] : (s.src ? [s.src] : []),
                selectedPlaylistId: s.selectedPlaylistId || 'custom',
                mode: s.mode || (s.type === 'single' ? 'loop' : 'order'),
                playing: Boolean(s.playing),
                volume: s.volume !== undefined ? s.volume : 1.0,
                pan: s.pan !== undefined ? s.pan : 0.0,
                orbit_enabled: Boolean(s.orbit_enabled),
                orbit_direction: s.orbit_direction || this.jukebox_orbit_direction || 'cw',
                orbit_rate_hz: s.orbit_rate_hz || this.jukebox_orbit_rate_hz || 0.10
            }));
        },
        updateJukeboxPreset(presetId = null) {
            const targetId = presetId || this.active_jukebox_preset_id;
            if (!targetId || !Array.isArray(this.user_jukebox_presets)) return null;
            const idx = this.user_jukebox_presets.findIndex(p => p && p.id === targetId);
            if (idx === -1) return null;
            const existing = this.user_jukebox_presets[idx];
            const customName = (this.new_jukebox_preset_name || '').trim();
            const updated = {
                ...existing,
                name: customName || existing.name,
                updatedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                orbit_all_enabled: Boolean(this.jukebox_orbit_all_enabled),
                orbit_sync_harmony: Boolean(this.jukebox_orbit_sync_harmony),
                orbit_rate_hz: this.jukebox_orbit_rate_hz || 0.10,
                orbit_direction: this.jukebox_orbit_direction || 'cw',
                orbit_depth: this.jukebox_orbit_depth || 0.85,
                slots: this.captureJukeboxPresetSlots()
            };
            this.user_jukebox_presets.splice(idx, 1, updated);
            this.active_jukebox_preset_id = updated.id;
            if (customName) this.new_jukebox_preset_name = '';
            this.jukebox_preset_save_feedback_id = updated.id;
            if (this._jkSaveFeedbackTimer) clearTimeout(this._jkSaveFeedbackTimer);
            this._jkSaveFeedbackTimer = setTimeout(() => {
                if (this.jukebox_preset_save_feedback_id === updated.id) {
                    this.jukebox_preset_save_feedback_id = null;
                }
            }, 1800);
            this.persistJukeboxPresets();
            return updated;
        },
        saveJukeboxPreset(forceCreateNew = false) {
            if (!this.jukebox_slots || this.jukebox_slots.length === 0) return null;
            const trimmed = (this.new_jukebox_preset_name || '').trim();
            if (!forceCreateNew && this.active_jukebox_preset_id) {
                const existing = (this.user_jukebox_presets || []).find(p => p && p.id === this.active_jukebox_preset_id);
                if (existing && (!trimmed || trimmed === existing.name)) {
                    return this.updateJukeboxPreset(existing.id);
                }
            }
            const name = trimmed || `Soundscape ${(this.user_jukebox_presets || []).length + 1}`;
            const preset = {
                id: 'jk_' + Date.now(),
                name,
                createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                orbit_all_enabled: Boolean(this.jukebox_orbit_all_enabled),
                orbit_sync_harmony: Boolean(this.jukebox_orbit_sync_harmony),
                orbit_rate_hz: this.jukebox_orbit_rate_hz || 0.10,
                orbit_direction: this.jukebox_orbit_direction || 'cw',
                orbit_depth: this.jukebox_orbit_depth || 0.85,
                slots: this.captureJukeboxPresetSlots()
            };
            this.user_jukebox_presets.push(preset);
            this.active_jukebox_preset_id = preset.id;
            this.new_jukebox_preset_name = '';
            this.jukebox_preset_save_feedback_id = preset.id;
            if (this._jkSaveFeedbackTimer) clearTimeout(this._jkSaveFeedbackTimer);
            this._jkSaveFeedbackTimer = setTimeout(() => {
                if (this.jukebox_preset_save_feedback_id === preset.id) {
                    this.jukebox_preset_save_feedback_id = null;
                }
            }, 1800);
            this.persistJukeboxPresets();
            return preset;
        },
        deleteJukeboxPreset(presetId) {
            this.user_jukebox_presets = (this.user_jukebox_presets || []).filter(p => p && p.id !== presetId);
            if (this.active_jukebox_preset_id === presetId) {
                this.active_jukebox_preset_id = null;
            }
            this.persistJukeboxPresets();
        },
        loadJukeboxPreset(preset) {
            if (!preset || !Array.isArray(preset.slots)) return;
            this.active_jukebox_preset_id = preset.id;
            this.stopAllJukebox();
            while (this.jukebox_slots.length > 0) {
                this.removeJukeboxSlot(this.jukebox_slots[0].id);
            }
            if (preset.orbit_all_enabled !== undefined) this.jukebox_orbit_all_enabled = Boolean(preset.orbit_all_enabled);
            if (preset.orbit_sync_harmony !== undefined) this.jukebox_orbit_sync_harmony = Boolean(preset.orbit_sync_harmony);
            if (preset.orbit_rate_hz !== undefined) this.jukebox_orbit_rate_hz = Number(preset.orbit_rate_hz) || 0.10;
            if (preset.orbit_direction) this.jukebox_orbit_direction = preset.orbit_direction;
            if (preset.orbit_depth !== undefined) this.jukebox_orbit_depth = Number(preset.orbit_depth) || 0.85;

            preset.slots.forEach(savedSlot => {
                const newId = ++this.jukebox_slot_id_counter;
                const slotPlaylist = Array.isArray(savedSlot.playlist)
                    ? [...savedSlot.playlist]
                    : (savedSlot.src ? [savedSlot.src] : []);
                const inferredType = savedSlot.type || (savedSlot.mode === 'loop' ? 'single' : 'playlist');
                const slot = {
                    id: newId,
                    type: inferredType,
                    src: savedSlot.src || (slotPlaylist.length > 0 ? slotPlaylist[0] : ''),
                    playlist: slotPlaylist,
                    selectedPlaylistId: (savedSlot.selectedPlaylistId && savedSlot.selectedPlaylistId !== 'custom') ? savedSlot.selectedPlaylistId : 'favorites',
                    mode: savedSlot.mode || (inferredType === 'single' ? 'loop' : 'order'),
                    playing: false,
                    volume: savedSlot.volume !== undefined ? savedSlot.volume : 1.0,
                    pan: savedSlot.pan !== undefined ? savedSlot.pan : 0.0,
                    orbit_enabled: savedSlot.orbit_enabled !== undefined ? Boolean(savedSlot.orbit_enabled) : Boolean(this.jukebox_orbit_all_enabled),
                    orbit_direction: savedSlot.orbit_direction || this.jukebox_orbit_direction || 'cw',
                    orbit_rate_hz: savedSlot.orbit_rate_hz || this.jukebox_orbit_rate_hz || 0.10,
                    orbit_angle_deg: 0,
                    currentTime: 0,
                    duration: 0
                };
                this.jukebox_slots.push(slot);
                this._getOrCreateJukeboxNode(slot);
                this.setJukeboxSlotVolume(slot, slot.volume);
                this.setJukeboxSlotPan(slot, slot.pan);
                if (savedSlot.playing && slot.src) {
                    this.$nextTick(() => {
                        this.playJukeboxSlot(slot);
                    });
                }
            });
        },
        formatPan(val) {
            const v = Math.round((val || 0) * 100);
            if (v === 0) return 'Center';
            if (v < 0) return `L ${Math.abs(v)}%`;
            return `R ${v}%`;
        },
        _setJukeboxNode3dPos(panner3d, x, y, z, now) {
            if (!panner3d) return;
            try {
                if (panner3d.positionX && typeof panner3d.positionX.setTargetAtTime === 'function') {
                    panner3d.positionX.setTargetAtTime(x, now, 0.04);
                    panner3d.positionY.setTargetAtTime(y, now, 0.04);
                    panner3d.positionZ.setTargetAtTime(z, now, 0.04);
                } else if (typeof panner3d.setPosition === 'function') {
                    panner3d.setPosition(x, y, z);
                }
            } catch (e) {}
        },
        _getOrCreateJukeboxNode(slot) {
            if (!this._jukebox_nodes) this._jukebox_nodes = {};
            if (this._jukebox_nodes[slot.id]) {
                return this._jukebox_nodes[slot.id];
            }
            const audio = new Audio();
            audio.crossOrigin = 'anonymous';
            let source = null;
            let pinnaFilter = null;
            let panner = null;
            let panner3d = null;
            let gain = null;
            try {
                if (!this._jukebox_audio_ctx) {
                    const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
                    if (AudioCtxClass) {
                        this._jukebox_audio_ctx = new AudioCtxClass();
                    }
                }
                const ctx = this._jukebox_audio_ctx;
                if (ctx) {
                    if (ctx.state === 'suspended') {
                        ctx.resume().catch(() => {});
                    }
                    source = ctx.createMediaElementSource(audio);
                    panner = ctx.createStereoPanner();
                    gain = ctx.createGain();
                    if (typeof ctx.createBiquadFilter === 'function') {
                        pinnaFilter = ctx.createBiquadFilter();
                        pinnaFilter.type = 'highshelf';
                        pinnaFilter.frequency.setValueAtTime(950, ctx.currentTime);
                        pinnaFilter.gain.setValueAtTime(0, ctx.currentTime);
                    }
                    if (typeof ctx.createPanner === 'function') {
                        try {
                            panner3d = ctx.createPanner();
                            panner3d.panningModel = 'HRTF';
                            panner3d.distanceModel = 'inverse';
                            panner3d.refDistance = 1;
                            panner3d.maxDistance = 10;
                            panner3d.rolloffFactor = 0.85;
                            this._setJukeboxNode3dPos(panner3d, 0, 0, -1, ctx.currentTime);
                        } catch (e) {
                            panner3d = null;
                        }
                    }
                    const initialPan = slot.pan !== undefined ? slot.pan : 0.0;
                    const initialVol = (slot.volume !== undefined ? slot.volume : 1.0) * this.jukebox_master_volume;
                    panner.pan.setValueAtTime(initialPan, ctx.currentTime);
                    gain.gain.setValueAtTime(initialVol, ctx.currentTime);
                    if (pinnaFilter) {
                        source.connect(pinnaFilter);
                        pinnaFilter.connect(panner);
                    } else {
                        source.connect(panner);
                    }
                    if (panner3d) {
                        panner.connect(panner3d);
                        panner3d.connect(gain);
                    } else {
                        panner.connect(gain);
                    }
                    gain.connect(ctx.destination);
                }
            } catch (e) {}

            audio.ontimeupdate = () => {
                slot.currentTime = audio.currentTime || 0;
            };
            audio.onloadedmetadata = () => {
                slot.duration = audio.duration || 0;
                slot.currentTime = audio.currentTime || 0;
            };
            audio.ondurationchange = () => {
                slot.duration = audio.duration || 0;
            };

            const nodeObj = { audio, source, pinnaFilter, panner, panner3d, gain };
            this._jukebox_nodes[slot.id] = nodeObj;
            this._ensureJukeboxOrbitTimer();
            return nodeObj;
        },
        hasOrbitingJukeboxSlots() {
            if (!Array.isArray(this.jukebox_slots) || this.jukebox_slots.length === 0) return false;
            return this.jukebox_slots.some(s => s && (s.orbit_enabled || this.jukebox_orbit_all_enabled));
        },
        _ensureJukeboxOrbitTimer() {
            if (this._jukeboxOrbitTimer) return;
            if (!this._jukeboxOrbitStartTime) {
                this._jukeboxOrbitStartTime = (typeof performance !== 'undefined') ? performance.now() : Date.now();
            }
            this._lastOrbitAngleFlushAt = 0;
            this._jukeboxOrbitTimer = setInterval(() => {
                if (!this.hasOrbitingJukeboxSlots()) {
                    clearInterval(this._jukeboxOrbitTimer);
                    this._jukeboxOrbitTimer = null;
                    return;
                }
                const nowMs = (typeof performance !== 'undefined') ? performance.now() : Date.now();
                const elapsedSec = (nowMs - this._jukeboxOrbitStartTime) / 1000;
                const baseProgress = (elapsedSec * (Number(this.jukebox_orbit_rate_hz) || 0.10)) % 1.0;
                this._applyJukeboxOrbitPhase(baseProgress, nowMs);
            }, 40);
        },
        _applyJukeboxOrbitPhase(baseProgress = 0, nowMs = Date.now()) {
            if (!this._jukebox_nodes || !this._jukebox_audio_ctx || !Array.isArray(this.jukebox_slots)) return;
            const ctx = this._jukebox_audio_ctx;
            const now = ctx.currentTime;
            const orbitingSlots = this.jukebox_slots.filter(s => s && (s.orbit_enabled || this.jukebox_orbit_all_enabled));
            const totalOrbiting = Math.max(1, orbitingSlots.length);
            const depth = Math.max(0.20, Math.min(1.0, Number(this.jukebox_orbit_depth) || 0.85));
            const shouldFlushReactive = !this._lastOrbitAngleFlushAt || (nowMs - this._lastOrbitAngleFlushAt) >= 200;
            if (shouldFlushReactive) this._lastOrbitAngleFlushAt = nowMs;

            this.jukebox_slots.forEach(slot => {
                if (!slot) return;
                const nodeObj = this._jukebox_nodes[slot.id];
                if (!nodeObj) return;
                const isOrbiting = Boolean(slot.orbit_enabled || this.jukebox_orbit_all_enabled);
                if (!isOrbiting) {
                    if (slot.orbit_angle_deg !== 0) slot.orbit_angle_deg = 0;
                    if (nodeObj.pinnaFilter) {
                        try { nodeObj.pinnaFilter.gain.setTargetAtTime(0, now, 0.06); } catch (e) {}
                    }
                    if (nodeObj.panner3d) {
                        this._setJukeboxNode3dPos(nodeObj.panner3d, 0, 0, -1, now);
                    }
                    if (nodeObj.panner) {
                        try { nodeObj.panner.pan.setTargetAtTime(slot.pan || 0, now, 0.05); } catch (e) {}
                    }
                    return;
                }
                const orbitIdx = Math.max(0, orbitingSlots.indexOf(slot));
                const staggerOffset = orbitIdx / totalOrbiting;
                const slotDir = slot.orbit_direction || this.jukebox_orbit_direction || 'cw';
                const dirSign = slotDir === 'ccw' ? -1 : 1;
                const phase = (((Number(baseProgress) + staggerOffset) % 1.0) + 1.0) % 1.0;
                const theta = phase * 2 * Math.PI * dirSign;

                let x = Math.sin(theta) * depth;
                let z = -Math.cos(theta) * depth;
                let y = 0.16 * Math.sin(theta) * depth;
                if (slotDir === 'figure8') {
                    x = Math.sin(theta) * depth;
                    z = -Math.sin(theta * 2) * depth;
                    y = Math.cos(theta) * 0.35 * depth;
                }
                if (shouldFlushReactive) {
                    const deg = Math.round((((theta % (2 * Math.PI)) + (2 * Math.PI)) % (2 * Math.PI)) * (180 / Math.PI)) % 360;
                    slot.orbit_angle_deg = deg;
                }
                if (nodeObj.panner3d) {
                    this._setJukeboxNode3dPos(nodeObj.panner3d, x * 1.65, y, z * 1.65, now);
                }
                if (nodeObj.pinnaFilter) {
                    const shelfDb = z < 0 ? (-z * 2.4 * depth) : (-z * 5.8 * depth);
                    try { nodeObj.pinnaFilter.gain.setTargetAtTime(shelfDb, now, 0.05); } catch (e) {}
                }
                if (nodeObj.panner) {
                    const combinedPan = Math.max(-0.92, Math.min(0.92, (x * 0.78) + ((slot.pan || 0) * 0.22)));
                    try { nodeObj.panner.pan.setTargetAtTime(combinedPan, now, 0.05); } catch (e) {}
                }
            });
        },
        toggleJukeboxOrbitAll() {
            this.jukebox_orbit_all_enabled = !this.jukebox_orbit_all_enabled;
            (this.jukebox_slots || []).forEach(slot => {
                if (slot) {
                    slot.orbit_enabled = this.jukebox_orbit_all_enabled;
                    if (!slot.orbit_direction) slot.orbit_direction = this.jukebox_orbit_direction || 'cw';
                }
            });
            this._ensureJukeboxOrbitTimer();
            this._applyJukeboxOrbitPhase(0);
        },
        toggleSlotOrbit(slot) {
            if (!slot) return;
            slot.orbit_enabled = !slot.orbit_enabled;
            if (!slot.orbit_direction) {
                slot.orbit_direction = this.jukebox_orbit_direction || 'cw';
            }
            if (!slot.orbit_enabled && this.jukebox_orbit_all_enabled) {
                this.jukebox_orbit_all_enabled = false;
            }
            this._ensureJukeboxOrbitTimer();
            this._applyJukeboxOrbitPhase(0);
        },
        onJukeboxOrbitSettingsChange() {
            (this.jukebox_slots || []).forEach(slot => {
                if (slot && this.jukebox_orbit_all_enabled) {
                    slot.orbit_direction = this.jukebox_orbit_direction || 'cw';
                    slot.orbit_rate_hz = this.jukebox_orbit_rate_hz || 0.10;
                }
            });
            this._ensureJukeboxOrbitTimer();
        },
        onJukeboxMasterVolumeInput() {
            (this.jukebox_slots || []).forEach(slot => {
                if (slot) {
                    this.setJukeboxSlotVolume(slot, slot.volume !== undefined ? slot.volume : 1.0);
                }
            });
        },
        setJukeboxSlotVolume(slot, vol) {
            slot.volume = Math.max(0, Math.min(1, Number(vol)));
            if (this._jukebox_nodes && this._jukebox_nodes[slot.id]) {
                const nodeObj = this._jukebox_nodes[slot.id];
                const targetVol = Math.max(0, Math.min(1, slot.volume * this.jukebox_master_volume));
                if (nodeObj.audio) {
                    // Keep HTMLMediaElement at 1.0 when WebAudio GainNode controls volume to avoid squaring
                    nodeObj.audio.volume = nodeObj.gain ? 1.0 : targetVol;
                }
                const gain = nodeObj.gain;
                const ctx = this._jukebox_audio_ctx;
                if (gain && ctx) {
                    try {
                        gain.gain.setTargetAtTime(targetVol, ctx.currentTime, 0.04);
                    } catch (e) {}
                }
            }
        },
        setJukeboxSlotPan(slot, panVal) {
            slot.pan = Math.max(-1, Math.min(1, Number(panVal)));
            if (this._jukebox_nodes && this._jukebox_nodes[slot.id]) {
                const panner = this._jukebox_nodes[slot.id].panner;
                const ctx = this._jukebox_audio_ctx;
                if (panner && ctx && !slot.orbit_enabled && !this.jukebox_orbit_all_enabled) {
                    try {
                        panner.pan.setTargetAtTime(slot.pan, ctx.currentTime, 0.04);
                    } catch (e) {}
                }
            }
        },
        getFavoritedSoundsList() {
            return (this.sounds || []).filter(s => this.isSoundFavorited(s));
        },
        addJukeboxSlot(typeOrSrc = 'single', initialSrc = null, autoPlay = true, explicitPlaylistId = null) {
            if (this.jukebox_slots.length >= 10) return null;
            let slotType = 'single';
            let chosenSrc = initialSrc;
            if (typeOrSrc === 'playlist' || typeOrSrc === 'single') {
                slotType = typeOrSrc;
            } else if (typeof typeOrSrc === 'string' && typeOrSrc !== '') {
                chosenSrc = typeOrSrc;
            }
            const soundPool = this.sounds || [];
            if (!chosenSrc && soundPool.length > 0) {
                chosenSrc = soundPool[Math.floor(Math.random() * soundPool.length)];
            }
            const newId = ++this.jukebox_slot_id_counter;
            let initialPlaylist = [];
            let selectedPlId = explicitPlaylistId || 'favorites';
            if (slotType === 'playlist') {
                if (explicitPlaylistId && explicitPlaylistId !== 'favorites') {
                    const pl = findPlaylistById(explicitPlaylistId, this.allPlaylistsForSidebar, 'audio');
                    if (pl) {
                        initialPlaylist = resolvePlaylistItems(pl, this.allPlaylistsForSidebar, this.smartPlaylistContext);
                    }
                }
                if (initialPlaylist.length === 0) {
                    const favs = this.getFavoritedSoundsList();
                    if (favs.length > 0) {
                        initialPlaylist = [...favs];
                        selectedPlId = 'favorites';
                    } else if (this.nonMetaPlaylists && this.nonMetaPlaylists.length > 0 && Array.isArray(this.nonMetaPlaylists[0].sounds) && this.nonMetaPlaylists[0].sounds.length > 0) {
                        initialPlaylist = [...this.nonMetaPlaylists[0].sounds];
                        selectedPlId = this.nonMetaPlaylists[0].id;
                    } else if (chosenSrc) {
                        initialPlaylist = [chosenSrc];
                    }
                }
                if (initialPlaylist.length > 0) {
                    chosenSrc = initialPlaylist[0];
                }
            } else {
                initialPlaylist = chosenSrc ? [chosenSrc] : [];
            }

            const newSlot = {
                id: newId,
                type: slotType,
                src: chosenSrc || '',
                playlist: initialPlaylist,
                selectedPlaylistId: selectedPlId,
                mode: slotType === 'single' ? 'loop' : 'order',
                playing: false,
                volume: 1.0,
                pan: 0.0,
                orbit_enabled: Boolean(this.jukebox_orbit_all_enabled),
                orbit_direction: this.jukebox_orbit_direction || 'cw',
                orbit_rate_hz: this.jukebox_orbit_rate_hz || 0.10,
                orbit_angle_deg: 0,
                currentTime: 0,
                duration: 0
            };
            this.jukebox_slots.push(newSlot);
            if (autoPlay && newSlot.src) {
                this.$nextTick(() => {
                    this.playJukeboxSlot(newSlot);
                });
            }
            return newSlot;
        },
        sendSoundToJukebox(sound, openStudio = true) {
            if (!sound) return;
            this.addJukeboxSlot('single', sound, true);
            if (openStudio) {
                this.openJukeboxStudio();
            }
        },
        sendCurrentPlaylistToJukebox() {
            if (this.isViewingFavorites) {
                this.addJukeboxSlot('playlist', null, true, 'favorites');
                this.openJukeboxStudio();
                return;
            }
            if (this.selectedPlaylistId && this.selectedPlaylistId !== 'all') {
                this.addJukeboxSlot('playlist', null, true, this.selectedPlaylistId);
                this.openJukeboxStudio();
            }
        },
        toggleJukeboxSlot(slot) {
            if (this._jukebox_audio_ctx && this._jukebox_audio_ctx.state === 'suspended') {
                this._jukebox_audio_ctx.resume().catch(() => {});
            }
            if (slot.playing) {
                this.stopJukeboxSlot(slot);
            } else {
                this.playJukeboxSlot(slot);
            }
        },
        playJukeboxSlot(slot) {
            if (!slot) return;
            if (!Array.isArray(slot.playlist)) {
                slot.playlist = slot.src ? [slot.src] : [];
            }
            if (!slot.src) {
                if (slot.playlist.length > 0) {
                    slot.src = slot.playlist[0];
                } else if (this.sounds && this.sounds.length > 0) {
                    slot.src = this.sounds[Math.floor(Math.random() * this.sounds.length)];
                    slot.playlist.push(slot.src);
                } else {
                    return;
                }
            }
            const nodeObj = this._getOrCreateJukeboxNode(slot);
            const ctx = this._jukebox_audio_ctx;
            if (ctx && ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
            }
            const audio = nodeObj.audio;
            const panner = nodeObj.panner;
            const gain = nodeObj.gain;
            const targetVol = Math.max(0, Math.min(1, (slot.volume !== undefined ? slot.volume : 1.0) * this.jukebox_master_volume));
            audio.volume = gain ? 1.0 : targetVol;
            audio.crossOrigin = 'anonymous';
            audio.src = this.getSoundUrl(slot.src);
            slot.currentTime = 0;

            if (panner && ctx) {
                try { panner.pan.setTargetAtTime(slot.pan !== undefined ? slot.pan : 0.0, ctx.currentTime, 0.04); } catch (e) {}
            }
            if (gain && ctx) {
                try { gain.gain.setTargetAtTime(targetVol, ctx.currentTime, 0.04); } catch (e) {}
            }

            audio.onended = () => {
                if (!slot.playing) return;
                if (slot.mode === 'loop') {
                    audio.currentTime = 0;
                    audio.play().catch(() => {});
                } else if (slot.mode === 'once') {
                    slot.playing = false;
                } else if (slot.mode === 'order') {
                    const pool = (slot.playlist && slot.playlist.length > 0) ? slot.playlist : (this.sounds || []);
                    if (pool.length > 0) {
                        const currIdx = pool.indexOf(slot.src);
                        const nextIdx = (currIdx >= 0 ? currIdx + 1 : 0) % pool.length;
                        slot.src = pool[nextIdx];
                        audio.src = this.getSoundUrl(slot.src);
                        audio.load();
                        audio.play().catch(() => {});
                    }
                } else {
                    const pool = (slot.playlist && slot.playlist.length > 0) ? slot.playlist : (this.sounds || []);
                    if (pool.length > 0) {
                        let nextSound = pool[Math.floor(Math.random() * pool.length)];
                        if (pool.length > 1 && nextSound === slot.src) {
                            const candidates = pool.filter(s => s !== slot.src);
                            if (candidates.length > 0) {
                                nextSound = candidates[Math.floor(Math.random() * candidates.length)];
                            }
                        }
                        slot.src = nextSound;
                        audio.src = this.getSoundUrl(nextSound);
                        audio.load();
                        audio.play().catch(() => {});
                    }
                }
            };

            audio.load();
            audio.play().then(() => {
                slot.playing = true;
                if (slot.src && typeof window !== 'undefined' && window.dataService && typeof window.dataService.incrementListenCount === 'function') {
                    window.dataService.incrementListenCount(slot.src).then(count => {
                        if (typeof count === 'number') {
                            this.listenCounts = {
                                ...this.listenCounts,
                                [slot.src]: count,
                                [this.get_name(slot.src)]: count
                            };
                        }
                    }).catch(() => {});
                }
            }).catch(() => {
                slot.playing = false;
            });
        },
        stopJukeboxSlot(slot) {
            if (!slot) return;
            slot.playing = false;
            slot.currentTime = 0;
            if (this._jukebox_nodes && this._jukebox_nodes[slot.id]) {
                const audio = this._jukebox_nodes[slot.id].audio;
                if (audio) {
                    audio.pause();
                    audio.currentTime = 0;
                }
            }
        },
        removeJukeboxSlot(slotId) {
            const slot = (this.jukebox_slots || []).find(s => s.id === slotId);
            if (slot) {
                this.stopJukeboxSlot(slot);
            }
            if (this._jukebox_nodes && this._jukebox_nodes[slotId]) {
                const nodeObj = this._jukebox_nodes[slotId];
                try {
                    nodeObj.audio.pause();
                    nodeObj.audio.src = '';
                    if (nodeObj.source) nodeObj.source.disconnect();
                    if (nodeObj.pinnaFilter) nodeObj.pinnaFilter.disconnect();
                    if (nodeObj.panner3d) nodeObj.panner3d.disconnect();
                    if (nodeObj.panner) nodeObj.panner.disconnect();
                    if (nodeObj.gain) nodeObj.gain.disconnect();
                } catch (e) {}
                delete this._jukebox_nodes[slotId];
            }
            const idx = (this.jukebox_slots || []).findIndex(s => s.id === slotId);
            if (idx !== -1) {
                this.jukebox_slots.splice(idx, 1);
            }
        },
        changeJukeboxSound(slot, newSrc) {
            if (!slot) return;
            slot.src = newSrc;
            if (slot.type === 'single') {
                slot.playlist = [newSrc];
            } else {
                if (!Array.isArray(slot.playlist)) slot.playlist = [newSrc];
                else if (!slot.playlist.includes(newSrc)) slot.playlist.push(newSrc);
            }
            if (slot.playing) {
                this.playJukeboxSlot(slot);
            }
        },
        onSelectPlaylistForTrack(slot, playlistId) {
            if (!slot) return;
            slot.selectedPlaylistId = playlistId;
            if (playlistId === 'favorites') {
                const favs = this.getFavoritedSoundsList();
                if (favs.length > 0) {
                    slot.playlist = [...favs];
                    slot.src = slot.playlist[0];
                    if (slot.playing) this.playJukeboxSlot(slot);
                }
                return;
            }
            const pl = findPlaylistById(playlistId, this.allPlaylistsForSidebar, 'audio');
            if (pl) {
                const resolved = resolvePlaylistItems(pl, this.allPlaylistsForSidebar, this.smartPlaylistContext);
                if (resolved.length > 0) {
                    slot.playlist = resolved;
                    slot.src = resolved[0];
                    if (slot.playing) this.playJukeboxSlot(slot);
                }
            }
        },
        getTrackPlaylistName(slot) {
            if (!slot) return 'Playlist';
            if (slot.selectedPlaylistId === 'favorites') {
                return `Favorites (${(slot.playlist || []).length} tracks)`;
            }
            if (slot.selectedPlaylistId && slot.selectedPlaylistId !== 'custom') {
                const pl = findPlaylistById(slot.selectedPlaylistId, this.allPlaylistsForSidebar, 'audio');
                if (pl) return pl.name;
            }
            return `Track Playlist (${(slot.playlist || []).length} tracks)`;
        },
        nextJukeboxTrackSound(slot) {
            if (!slot) return;
            const pool = (slot.playlist && slot.playlist.length > 0) ? slot.playlist : (this.sounds || []);
            if (pool.length === 0) return;
            if (slot.mode === 'random' && pool.length > 1) {
                const candidates = pool.filter(s => s !== slot.src);
                slot.src = candidates.length > 0 ? candidates[Math.floor(Math.random() * candidates.length)] : pool[0];
            } else {
                const currIdx = pool.indexOf(slot.src);
                const nextIdx = (currIdx >= 0 ? currIdx + 1 : 0) % pool.length;
                slot.src = pool[nextIdx];
            }
            if (slot.playing) this.playJukeboxSlot(slot);
        },
        prevJukeboxTrackSound(slot) {
            if (!slot) return;
            const pool = (slot.playlist && slot.playlist.length > 0) ? slot.playlist : (this.sounds || []);
            if (pool.length === 0) return;
            if (slot.mode === 'random' && pool.length > 1) {
                const candidates = pool.filter(s => s !== slot.src);
                slot.src = candidates.length > 0 ? candidates[Math.floor(Math.random() * candidates.length)] : pool[0];
            } else {
                const currIdx = pool.indexOf(slot.src);
                const prevIdx = (currIdx > 0 ? currIdx - 1 : pool.length - 1);
                slot.src = pool[prevIdx];
            }
            if (slot.playing) this.playJukeboxSlot(slot);
        },
        playAllJukebox() {
            if (this._jukebox_audio_ctx && this._jukebox_audio_ctx.state === 'suspended') {
                this._jukebox_audio_ctx.resume().catch(() => {});
            }
            (this.jukebox_slots || []).forEach(slot => {
                this.playJukeboxSlot(slot);
            });
        },
        stopAllJukebox() {
            (this.jukebox_slots || []).forEach(slot => {
                this.stopJukeboxSlot(slot);
            });
        },
        clearAllJukeboxSlots() {
            this.stopAllJukebox();
            while (this.jukebox_slots.length > 0) {
                this.removeJukeboxSlot(this.jukebox_slots[0].id);
            }
        },
        cleanupJukeboxAudio() {
            if (this._jukeboxOrbitTimer) {
                clearInterval(this._jukeboxOrbitTimer);
                this._jukeboxOrbitTimer = null;
            }
            if (this._jkSaveFeedbackTimer) {
                clearTimeout(this._jkSaveFeedbackTimer);
                this._jkSaveFeedbackTimer = null;
            }
            this.clearAllJukeboxSlots();
            if (this._jukebox_audio_ctx) {
                try { this._jukebox_audio_ctx.close(); } catch (e) {}
                this._jukebox_audio_ctx = null;
            }
        }
    },
    template: `
        <div class="audio-browser-wrapper">
            <!-- Consistent Top Control Bar matching File Browser Mode -->
            <div class="control_bar_container">
                <div class="control_bar">
                    <!-- Navigation Buttons -->
                    <div class="nav-buttons">
                        <img
                            src="src/svg/material-symbols_arrow-backward.svg"
                            alt="back"
                            @click="back"
                            :class="{ 'disabled': !canGoBack }"
                            title="Back (Alt+Left)"
                        >
                        <img
                            src="src/svg/material-symbols_arrow-forward.svg"
                            alt="forward"
                            @click="forward"
                            :class="{ 'disabled': !canGoForward }"
                            title="Forward (Alt+Right)"
                        >
                        <img
                            src="src/svg/mdi_arrow-up.svg"
                            alt="up"
                            @click="up"
                            :class="{ 'disabled': !canGoUp }"
                            title="Up (Alt+Up)"
                        >
                    </div>

                    <!-- Breadcrumbs / Address Bar -->
                    <div class="address-bar-container">
                        <div v-if="!isEditingPath" class="breadcrumbs" @click="startEditingPath">
                            <span
                                v-for="(crumb, index) in breadcrumbs"
                                :key="crumb.path"
                                class="breadcrumb-item"
                            >
                                <span
                                    class="breadcrumb-link"
                                    @click.stop="goToBreadcrumb(crumb.path)"
                                >{{ crumb.name }}</span>
                                <span v-if="index < breadcrumbs.length - 1" class="breadcrumb-separator">›</span>
                            </span>
                        </div>
                        <input
                            v-else
                            ref="addressBarInput"
                            type="text"
                            class="address-bar-input"
                            v-model="editablePath"
                            @keydown.enter="submitPath"
                            @keydown.escape="cancelEditingPath"
                            @blur="cancelEditingPath"
                        >
                    </div>

                    <!-- Quick Actions Toolbar (Three Browser Modes First, followed by Actions) -->
                    <div class="quick-actions">
                        <!-- 1. Video Browser -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-home')"
                            aria-label="Video Browser"
                            title="Video Browser"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                            </svg>
                        </button>

                        <!-- 2. Image Browser -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-images')"
                            aria-label="Image Browser"
                            title="Image Browser"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                            </svg>
                        </button>

                        <!-- 3. Audio Browser (Active Mode) -->
                        <button
                            type="button"
                            class="toolbar-fav-btn active"
                            aria-label="Audio Browser and Playlists (Active)"
                            title="Audio Browser & Playlists"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                            </svg>
                        </button>

                        <!-- 4. Shuffle Mode -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-shuffle')"
                            aria-label="Shuffle Mode and Jukebox"
                            title="Shuffle Mode / Jukebox"
                        >
                            <img src="src/svg/material-symbols_shuffle.svg" alt="" aria-hidden="true">
                        </button>

                        <!-- 5. Video Downloader -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-downloader')"
                            aria-label="Video Downloader"
                            title="Video Downloader (yt-dlp & ffmpeg)"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                            </svg>
                        </button>

                        <!-- 6. Usage Statistics -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-stats')"
                            aria-label="Usage Statistics and Analytics"
                            title="Usage Statistics & Analytics"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z"/>
                            </svg>
                        </button>

                        <!-- 7. Tactile Entrainment Studio -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            @click="$emit('go-coyote')"
                            aria-label="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)"
                            title="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                            </svg>
                        </button>

                        <!-- 8. Dedicated Favorites Toolbar Button -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            :class="{ 'active': isViewingFavorites }"
                            @click="toggleFavoritesFilter"
                            :aria-label="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Audio)'"
                            :title="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Audio)'"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" :fill="isViewingFavorites ? '#fbbf24' : 'currentColor'">
                                <path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>
                            </svg>
                        </button>

                        <!-- 9. Dedicated Settings Button -->
                        <button
                            type="button"
                            class="toolbar-fav-btn"
                            :class="{ 'active': isSettingsOpen }"
                            @click="openSettings"
                            aria-label="Settings and Interface Themes"
                            title="Settings & Interface Themes"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>
                            </svg>
                        </button>
                    </div>

                    <!-- Multi-Track Jukebox Studio & Preset Builder Button -->
                    <button
                        type="button"
                        class="audio-jukebox-toolbar-btn"
                        :class="{ 'is-open': isJukeboxStudioOpen, 'is-playing': hasActiveJukeboxPlayback() }"
                        @click="toggleJukeboxStudio()"
                        title="Open Multi-Track Jukebox Player & Soundscape Preset Studio"
                    >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 18v-6a9 9 0 0 1 18 0v6"/>
                            <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>
                        </svg>
                        <span>Jukebox Studio</span>
                        <span class="audio-jukebox-count-pill">
                            {{ jukebox_slots.length > 0 ? (jukebox_slots.length + ' tracks') : (user_jukebox_presets.length + ' presets') }}
                        </span>
                    </button>

                    <!-- Sorting Controls -->
                    <div class="sort-controls-container">
                        <select class="sort-select" v-model="sortSelection" @change="userChangedSortInPlaylist = (sortSelection !== 'playlist_order')" title="Sort Audio">
                            <option v-if="selectedPlaylistId !== 'all' && selectedPlaylistId !== 'favorites' && currentPlaylist && !currentPlaylist.is_meta" value="playlist_order">Playlist Order</option>
                            <option value="name_asc">Name (A → Z)</option>
                            <option value="name_desc">Name (Z → A)</option>
                            <option value="listens_desc">Listens (High → Low)</option>
                            <option value="listens_asc">Listens (Low → High)</option>
                        </select>
                    </div>

                    <!-- Enhanced Search (Filename & Tags) -->
                    <div class="search-bar-container">
                        <select class="search-mode-select" v-model="searchMode" @change="onSearchChange" title="Search Scope">
                            <option value="all">All</option>
                            <option value="filename">Filename</option>
                            <option value="tags">Tags</option>
                        </select>
                        <div class="search-input-wrapper">
                            <input 
                                type="text" 
                                class="search-input" 
                                placeholder="Search audio or tags..." 
                                v-model="searchQuery"
                                @input="onSearchChange"
                            >
                            <button v-if="searchQuery" class="search-clear-btn" @click="searchQuery = ''; onSearchChange()" title="Clear Search">✕</button>
                        </div>
                    </div>

                    <!-- Audio Count Badge -->
                    <div class="image-count-badge">
                        {{ filteredSounds.length }} sounds
                    </div>

                    <p class="logo"><span class="logo-hypno">Hypno</span><span class="logo-station">Station</span></p>

                    <!-- Shared Window Controls Component -->
                    <window-controls-group
                        :is-window-maximized="isWindowMaximized"
                        @minimize="minimizeWindow"
                        @maximize="maximizeWindow"
                        @close="closeWindow"
                    ></window-controls-group>
                </div>
            </div>

            <!-- Main Layout: Sidebar & Content Area -->
            <div class="audio-browser-content">
                <!-- Shared Minimalist Playlists Sidebar -->
                <playlist-sidebar
                    :collapsed="isPlaylistSidebarCollapsed"
                    media-mode="audio"
                    all-items-label="All Sounds"
                    :all-items-count="sounds.length"
                    :favorites-count="favoritedSoundsCount"
                    :playlists="allPlaylistsForSidebar"
                    :selected-playlist-id="selectedPlaylistId"
                    :is-viewing-favorites="isViewingFavorites"
                    :active-count="getPlayablePlaylistSounds().length"
                    :show-active-bar="true"
                    all-playlist-id-value="all"
                    media-unit-label="tracks"
                    :get-meta-summary-fn="getMetaPlaylistSummary"
                    @toggle-collapse="togglePlaylistSidebar"
                    @select-playlist="({ id, isFavorites }) => selectPlaylist(isFavorites ? 'favorites' : id, isFavorites)"
                    @create-playlist="createPlaylist"
                    @delete-playlist="deletePlaylist"
                    @add-playlist-to-playlist="({ event, playlist }) => openPlaylistToPlaylistMenu(event, playlist)"
                    @play-active="startPlaylistPlayback(false)"
                    @shuffle-active="startPlaylistPlayback(true)"
                    @close-active="selectPlaylist('all', false)"
                ></playlist-sidebar>

                <!-- Audio Track Grid & Details Panel -->
                <div class="audio-main-area">
                    <!-- Shared Meta Playlist Sequence Inspector & Builder -->
                    <meta-playlist-editor
                        v-if="selectedPlaylistId && currentPlaylist && currentPlaylist.is_meta"
                        :playlist="currentPlaylist"
                        :non-meta-playlists="selectableChildPlaylists"
                        :summary-text="getMetaPlaylistSummary(currentPlaylist).text"
                        media-unit-label="tracks"
                        item-icon="music"
                        :get-child-name-fn="getChildPlaylistName"
                        :get-child-count-fn="getChildPlaylistSoundCount"
                        @play-sequence="startPlaylistPlayback(false)"
                        @shuffle-sequence="startPlaylistPlayback(true)"
                        @delete-meta="deletePlaylist(currentPlaylist.id)"
                        @add-child="addPlaylistItemToMeta"
                        @remove-child="removeMetaItem"
                        @move-child="moveMetaItem"
                        @reorder-child="onMetaReorder"
                        @update-child="updateMetaItem"
                        @save="saveAudioPlaylists(playlists)"
                    ></meta-playlist-editor>

                    <!-- Banner Info & Playlist Play Controls (When NOT in Meta Playlist inspection mode) -->
                    <div v-if="!(selectedPlaylistId && currentPlaylist && currentPlaylist.is_meta)" class="audio-header-banner">
                        <div class="banner-title-group">
                            <h2>
                                {{ isViewingFavorites ? '★ Favorited Audio Clips' : (selectedPlaylistId === 'all' ? 'All Audio Soundbites' : (currentPlaylist ? currentPlaylist.name : 'Playlist')) }}
                            </h2>
                            <span class="banner-count">{{ filteredSounds.length }} audio tracks found</span>
                        </div>

                        <!-- Playlist Play Controls (Play/Pause, Prev, Next, Shuffle, Loop) -->
                        <div class="playlist-playback-controls" v-if="filteredSounds.length > 0">
                            <button 
                                class="btn-pl-control btn-pl-play" 
                                @click="togglePlayPlaylist" 
                                :title="(isPlaylistPlaying && isPlayingPreview) ? 'Pause Playlist' : 'Play Entire Playlist'"
                            >
                                <svg v-if="isPlaylistPlaying && isPlayingPreview" width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                    <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                                    <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                                </svg>
                                <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="5 3 19 12 5 21 5 3"></polygon>
                                </svg>
                                <span>{{ (isPlaylistPlaying && isPlayingPreview) ? 'Pause Playlist' : 'Play Playlist' }}</span>
                            </button>
                            <button 
                                class="btn-pl-control" 
                                @click="playPreviousTrack" 
                                :disabled="getPlayablePlaylistSounds().length <= 1"
                                title="Previous Track (Backward)"
                            >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="19 20 9 12 19 4 19 20"></polygon>
                                    <line x1="5" y1="19" x2="5" y2="5" stroke="currentColor" stroke-width="2.5"></line>
                                </svg>
                            </button>
                            <button 
                                class="btn-pl-control" 
                                @click="playNextTrack" 
                                :disabled="getPlayablePlaylistSounds().length <= 1"
                                title="Next Track (Forward)"
                            >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="5 4 15 12 5 20 5 4"></polygon>
                                    <line x1="19" y1="5" x2="19" y2="19" stroke="currentColor" stroke-width="2.5"></line>
                                </svg>
                            </button>
                            <button 
                                class="btn-pl-control" 
                                :class="{ 'active': playlistShuffle }" 
                                @click="togglePlaylistShuffle" 
                                :title="playlistShuffle ? 'Shuffle Active (Click to turn off)' : 'Shuffle Playlist'"
                            >
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <polyline points="16 3 21 3 21 8"></polyline>
                                    <line x1="4" y1="20" x2="21" y2="3"></line>
                                    <polyline points="21 16 21 21 16 21"></polyline>
                                    <line x1="15" y1="15" x2="21" y2="21"></line>
                                    <line x1="4" y1="4" x2="9" y2="9"></line>
                                </svg>
                            </button>
                            <button 
                                class="btn-pl-control" 
                                :class="{ 'active': playlistLoop !== 'none' }" 
                                @click="togglePlaylistLoop" 
                                :title="playlistLoop === 'all' ? 'Loop Playlist Active' : (playlistLoop === 'one' ? 'Loop Single Track Active' : 'Loop Off')"
                            >
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <polyline points="17 1 21 5 17 9"></polyline>
                                    <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
                                    <polyline points="7 23 3 19 7 15"></polyline>
                                    <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
                                </svg>
                                <span v-if="playlistLoop === 'one'" class="pl-badge-one">1</span>
                            </button>

                            <!-- Playlist Delay Controls -->
                            <div class="pl-delay-container" style="position: relative; display: inline-flex; align-items: center;">
                                <button 
                                    class="btn-pl-control" 
                                    :class="{ 'active': playlistDelayMode !== 'none' }" 
                                    @click="showDelayPopover = !showDelayPopover"
                                    :title="'Delay between sounds: ' + (playlistDelayMode === 'none' ? 'None' : (playlistDelayMode === 'fixed' ? playlistDelayFixed + 's fixed' : playlistDelayMin + '-' + playlistDelayMax + 's random'))"
                                >
                                    <span>⏱️ Delay: {{ playlistDelayMode === 'none' ? 'Off' : (playlistDelayMode === 'fixed' ? playlistDelayFixed + 's' : playlistDelayMin + '-' + playlistDelayMax + 's') }}</span>
                                </button>
                                <div v-if="showDelayPopover" class="pl-delay-popover" @click.stop style="position: absolute; top: calc(100% + 6px); left: 0; background: rgba(15, 23, 42, 0.95); backdrop-filter: blur(14px); border: 1px solid rgba(255, 255, 255, 0.15); border-radius: 8px; padding: 8px 12px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.6); z-index: 100; min-width: 175px;">
                                    <div style="font-weight: 600; margin-bottom: 6px; font-size: 0.75rem; color: #60a5fa;">Delay Between Sounds</div>
                                    <div style="display: flex; gap: 4px; margin-bottom: 8px;">
                                        <button class="btn-pl-control" :class="{ 'active': playlistDelayMode === 'none' }" @click="playlistDelayMode = 'none'" style="padding: 3px 6px; font-size: 0.72rem;">Off</button>
                                        <button class="btn-pl-control" :class="{ 'active': playlistDelayMode === 'fixed' }" @click="playlistDelayMode = 'fixed'" style="padding: 3px 6px; font-size: 0.72rem;">Fixed</button>
                                        <button class="btn-pl-control" :class="{ 'active': playlistDelayMode === 'random' }" @click="playlistDelayMode = 'random'" style="padding: 3px 6px; font-size: 0.72rem;">Random</button>
                                    </div>
                                    <div v-if="playlistDelayMode === 'fixed'" style="display: flex; align-items: center; gap: 6px;">
                                        <label style="font-size: 0.72rem; color: #cbd5e1;">Seconds:</label>
                                        <input class="submenu-input pl-input" type="number" min="1" max="60" v-model.number="playlistDelayFixed" style="width: 50px; padding: 2px 4px; font-size: 0.72rem;" />
                                    </div>
                                    <div v-if="playlistDelayMode === 'random'" style="display: flex; align-items: center; gap: 4px; font-size: 0.72rem; color: #cbd5e1;">
                                        <span>Min:</span>
                                        <input class="submenu-input pl-input" type="number" min="1" max="60" v-model.number="playlistDelayMin" style="width: 44px; padding: 2px 4px; font-size: 0.72rem;" />
                                        <span>Max:</span>
                                        <input class="submenu-input pl-input" type="number" min="1" max="120" v-model.number="playlistDelayMax" style="width: 44px; padding: 2px 4px; font-size: 0.72rem;" />
                                    </div>
                                </div>
                            </div>

                            <span v-if="playlistDelayCountdown !== null" class="pl-delay-badge" style="font-size: 0.72rem; color: #38bdf8; background: rgba(56, 189, 248, 0.15); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 12px; padding: 2px 8px;">
                                Next track in {{ playlistDelayCountdown }}s
                            </span>

                            <button
                                v-if="isViewingFavorites || (selectedPlaylistId && selectedPlaylistId !== 'all')"
                                type="button"
                                class="btn-pl-control"
                                style="border-color: rgba(96, 165, 250, 0.45); color: #93c5fd;"
                                @click="sendCurrentPlaylistToJukebox()"
                                title="Send this playlist into a Multi-Track Jukebox slot"
                            >
                                <span>+ Send Playlist to Jukebox</span>
                            </button>

                            <button
                                type="button"
                                class="btn-pl-control"
                                :class="{ 'btn-pl-play': isJukeboxStudioOpen || hasActiveJukeboxPlayback() }"
                                @click="openJukeboxStudio()"
                                title="Open Jukebox Soundscape Player & Preset Builder"
                            >
                                <span>🎧 Jukebox ({{ jukebox_slots.length }}/10 • {{ user_jukebox_presets.length }} Presets)</span>
                            </button>

                            <span v-if="isPlaylistPlaying" class="pl-status-pill">
                                <app-icon name="music" :size="12"></app-icon> Track {{ playlistPlaybackIndex + 1 }} of {{ filteredSounds.length }}
                            </span>
                        </div>
                    </div>

                    <!-- Sounds Table / List View (When NOT in Meta Playlist inspection mode) -->
                    <div
                        v-if="!(selectedPlaylistId && currentPlaylist && currentPlaylist.is_meta)"
                        class="audio-track-list"
                        @scroll.passive="onAudioListScroll"
                        @contextmenu.prevent="openBackgroundContextMenu($event)"
                    >
                        <div v-if="filteredSounds.length === 0 && displayedDirs.length === 0" class="empty-state-centered">
                            <div style="margin-bottom: 8px; opacity: 0.4;"><app-icon name="music" :size="36"></app-icon></div>
                            <p v-if="isViewingFavorites">No favorited audio files found.</p>
                            <p v-else-if="searchQuery">No audio files matching "{{ searchQuery }}"</p>
                            <p v-else>No sounds found in this folder.</p>
                        </div>

                        <!-- Folder Rows in Audio Browser -->
                        <div
                            v-for="(folderPath, dIdx) in displayedDirs"
                            :key="'dir_' + folderPath"
                            class="audio-track-row playlist-track-row audio-folder-row"
                            :class="{ 'is-renaming-card': renamingFolder === folderPath }"
                            @click="selectedSound = null"
                            @dblclick="renamingFolder === folderPath ? null : open(folderPath)"
                            @contextmenu.prevent.stop="openFolderContextMenu($event, folderPath)"
                        >
                            <button
                                type="button"
                                class="track-play-btn folder-open-btn"
                                @click.stop="open(folderPath)"
                                title="Open Folder"
                            >
                                <app-icon name="folder" :size="14"></app-icon>
                            </button>

                            <span class="track-number">DIR</span>

                            <div class="track-info">
                                <div v-if="renamingFolder === folderPath" class="card-inline-rename-row row-inline-rename" @click.stop @dblclick.stop>
                                    <input
                                        ref="audioFolderRenameInputEl"
                                        type="text"
                                        class="card-inline-rename-input"
                                        v-model="renamingFolderValue"
                                        placeholder="Folder name..."
                                        @keydown.enter.prevent.stop="commitAudioFolderRowRename(folderPath)"
                                        @keydown.escape.prevent.stop="cancelAudioFolderRowRename"
                                        @blur="commitAudioFolderRowRename(folderPath)"
                                    >
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn save"
                                        @mousedown.prevent
                                        @click.stop="commitAudioFolderRowRename(folderPath)"
                                        title="Save Folder Name (Enter)"
                                    >
                                        ✓
                                    </button>
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn cancel"
                                        @mousedown.prevent
                                        @click.stop="cancelAudioFolderRowRename"
                                        title="Cancel Rename (Escape)"
                                    >
                                        ✕
                                    </button>
                                </div>
                                <template v-else>
                                    <span class="track-title" :title="folderPath">{{ get_name(folderPath) }}</span>
                                    <span class="track-path">{{ folderPath }}</span>
                                </template>
                            </div>

                            <div class="track-actions-menu" @click.stop>
                                <button
                                    type="button"
                                    class="track-action-btn pl-add-btn minimal-plus-btn"
                                    @click.stop="openFolderContextMenu($event, folderPath)"
                                    title="Folder Actions"
                                >
                                    ⋯
                                </button>
                            </div>
                        </div>

                        <div 
                            v-for="(sound, idx) in visibleSounds" 
                            :key="sound + '_' + idx"
                            class="audio-track-row playlist-track-row"
                            :class="{
                                'active-selected': selectedSound === sound || isItemMultiSelected(sound),
                                'multi-selected': isItemMultiSelected(sound),
                                'now-playing': activePlayerSound === sound && isPlayingPreview,
                                'keyboard-focused': keyboardFocusedIndex === idx,
                                'playlist-drag-item': selectedPlaylistId && currentPlaylist && !currentPlaylist.is_meta && !currentPlaylist.is_smart,
                                'is-dragging': draggedPlMediaIndex === idx,
                                'is-drag-over-above': dragOverPlMediaIndex === idx && dragOverPlPosition === 'above',
                                'is-drag-over-below': dragOverPlMediaIndex === idx && dragOverPlPosition === 'below'
                            }"
                            :draggable="Boolean(selectedPlaylistId && currentPlaylist && !currentPlaylist.is_meta && !currentPlaylist.is_smart)"
                            @dragstart="onPlMediaDragStart($event, idx)"
                            @dragover.prevent="onPlMediaDragOver($event, idx)"
                            @dragleave="onPlMediaDragLeave($event, idx)"
                            @drop.prevent="onPlMediaDrop($event, idx)"
                            @dragend="onPlMediaDragEnd"
                            @click="handleSoundRowClick(sound, idx, $event)"
                            @contextmenu.prevent.stop="openPlaylistContextMenu($event, sound)"
                        >
                            <!-- Row Multi-Select Checkbox -->
                            <button
                                type="button"
                                class="row-multiselect-btn"
                                :class="{ 'checked': isItemMultiSelected(sound) }"
                                @click.stop="toggleItemMultiSelect({ file: sound, index: idx, event: $event })"
                                :title="isItemMultiSelected(sound) ? 'Deselect sound' : 'Select multiple sounds (Ctrl+Click or Shift+Click)'"
                            >
                                <svg v-if="isItemMultiSelected(sound)" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                                    <polyline points="20 6 9 17 4 12"></polyline>
                                </svg>
                                <span v-else class="multiselect-box-ring"></span>
                            </button>

                            <!-- Drag handle when inside a custom playlist -->
                            <span v-if="selectedPlaylistId && currentPlaylist && !currentPlaylist.is_meta && !currentPlaylist.is_smart" class="drag-handle" title="Click and drag to reorder">⋮⋮</span>

                            <!-- Play button -->
                            <button 
                                class="track-play-btn" 
                                @click.stop="togglePlaySound(sound)"
                                :title="(activePlayerSound === sound && isPlayingPreview) ? 'Pause' : 'Play preview'"
                            >
                                {{ (activePlayerSound === sound && isPlayingPreview) ? '⏸' : '▶' }}
                            </button>

                            <span class="track-number">{{ idx + 1 }}</span>

                            <!-- Favorite Star Button on Track Row -->
                            <button 
                                class="audio-row-star-btn" 
                                :class="{ 'favorited': isSoundFavorited(sound) }" 
                                @click.stop="toggleFavorite(sound)"
                                :title="isSoundFavorited(sound) ? 'Favorited (Click to remove)' : 'Add to Favorites'"
                            >
                                ★
                            </button>

                            <div class="track-info">
                                <div v-if="renamingFile === sound" class="card-inline-rename-row row-inline-rename" @click.stop @dblclick.stop>
                                    <input
                                        ref="audioRowRenameInputEl"
                                        type="text"
                                        class="card-inline-rename-input"
                                        v-model="renamingValue"
                                        placeholder="Sound name..."
                                        @keydown.enter.prevent.stop="commitAudioRowRename(sound)"
                                        @keydown.escape.prevent.stop="cancelAudioRowRename"
                                        @blur="commitAudioRowRename(sound)"
                                    >
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn save"
                                        @mousedown.prevent
                                        @click.stop="commitAudioRowRename(sound)"
                                        title="Save Name (Enter)"
                                    >
                                        ✓
                                    </button>
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn cancel"
                                        @mousedown.prevent
                                        @click.stop="cancelAudioRowRename"
                                        title="Cancel Rename (Escape)"
                                    >
                                        ✕
                                    </button>
                                </div>
                                <template v-else>
                                    <span class="track-title" :title="sound">{{ get_name(sound) }}</span>
                                    <span class="track-path">{{ sound }}</span>
                                </template>
                            </div>

                            <!-- Listen Count Tracking -->
                            <span class="track-listen-badge" title="Total listen count" style="display: inline-flex; align-items: center; gap: 4px;">
                                <app-icon name="headphones" :size="12"></app-icon>
                                <span>{{ getListenCount(sound) }}</span>
                            </span>

                            <!-- Add to Jukebox & Add to playlist actions -->
                            <div class="track-actions-menu" style="display: inline-flex; align-items: center; gap: 6px;" @click.stop>
                                <button
                                    type="button"
                                    class="audio-row-jukebox-btn"
                                    @click.stop="sendSoundToJukebox(sound, true)"
                                    title="Add this sound to the Multi-Track Jukebox Studio"
                                >
                                    + Jukebox
                                </button>
                                <button 
                                    class="track-action-btn pl-add-btn minimal-plus-btn" 
                                    @click.stop="openPlaylistContextMenu($event, sound)"
                                    title="Add to playlist"
                                >
                                    +
                                </button>
                            </div>

                            <!-- If in a custom playlist, allow quick remove -->
                            <button 
                                v-if="currentPlaylist && !currentPlaylist.is_smart && currentPlaylist.sounds && currentPlaylist.sounds.includes(sound)"
                                class="remove-from-pl-btn"
                                @click.stop="removeSoundFromPlaylist(sound, currentPlaylist.id)"
                                title="Remove from this playlist"
                            >
                                ✕
                            </button>
                        </div>
                    </div>
                </div>

                <!-- Shared Unified Media Details Panel -->
                <transition name="slide-panel">
                    <media-details-panel
                        v-if="selectedSound"
                        :visible="Boolean(selectedSound)"
                        title="Sound Details"
                        panel-variant="docked"
                        :file-name="get_name(selectedSound)"
                        :file-path="selectedSound"
                        counter-label="Listens"
                        :counter-value="getListenCount(selectedSound)"
                        counter-icon="headphones"
                        :is-favorited="isSoundFavorited(selectedSound)"
                        :tags="selectedSoundTags"
                        :available-tags="availableTags"
                        :is-loading-tags="isLoadingTags"
                        :clickable-tags="true"
                        :member-playlists="selectedSoundPlaylists"
                        :primary-action-label="(activePlayerSound === selectedSound && isPlayingPreview) ? 'Pause Preview' : 'Play Preview'"
                        :primary-action-icon="(activePlayerSound === selectedSound && isPlayingPreview) ? '⏸' : '▶'"
                        :show-add-to-playlist="true"
                        @close="selectedSound = null"
                        @toggle-favorite="toggleFavorite(selectedSound)"
                        @add-tag="commitTagDirect"
                        @remove-tag="removeTag"
                        @click-tag="filterByTag"
                        @primary-action="togglePlaySound(selectedSound)"
                        @open-pl-menu="openPlaylistContextMenu($event, selectedSound)"
                    ></media-details-panel>
                </transition>
            </div>

            <!-- Collapsed Audio Player Pill (When Active Sound is Collapsed) -->
            <div
                v-if="activePlayerSound && isPlayerBarCollapsed"
                class="audio-player-collapsed-pill"
                @click="togglePlayerBarCollapse"
                title="Expand Audio Controls"
            >
                <button
                    class="player-play-btn collapsed-play-btn"
                    @click.stop="togglePlaySound(activePlayerSound)"
                    :title="isPlayingPreview ? 'Pause' : 'Play'"
                >
                    <svg v-if="isPlayingPreview" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                        <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                        <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                    </svg>
                    <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                        <polygon points="5 3 19 12 5 21 5 3"></polygon>
                    </svg>
                </button>
                <span class="collapsed-pill-title">{{ get_name(activePlayerSound) }}</span>
                <button class="player-collapse-btn" @click.stop="togglePlayerBarCollapse" title="Expand Audio Player">▲</button>
                <button class="player-close-btn" @click.stop="closePlayerBar" title="Stop & Close Audio Player">✕</button>
            </div>

            <!-- Bottom Audio Preview Player Bar (Opens ONLY when a sound is played, respects themes, collapsible) -->
            <div class="audio-player-bar" :class="{ 'is-collapsed': isPlayerBarCollapsed }" v-if="activePlayerSound && !isPlayerBarCollapsed">
                <!-- Left: Track Title & Status -->
                <div class="player-track-info">
                    <div class="track-title-wrapper">
                        <span class="now-playing-icon"><app-icon name="music" :size="14"></app-icon></span>
                        <span class="now-playing-title" :title="get_name(activePlayerSound)">{{ get_name(activePlayerSound) }}</span>
                    </div>
                    <span class="now-playing-badge" v-if="isPlaylistPlaying">
                        Track {{ playlistPlaybackIndex + 1 }} of {{ getPlayablePlaylistSounds().length }}
                    </span>
                </div>

                <!-- Center: Transport Controls & Integrated Controllable Progress Bar -->
                <div class="player-center-block">
                    <!-- Playback Controls -->
                    <div class="player-controls">
                        <button 
                            class="player-sub-btn" 
                            @click="playPreviousTrack" 
                            title="Previous Track"
                            :disabled="getPlayablePlaylistSounds().length <= 1"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="19 20 9 12 19 4 19 20"></polygon>
                                <line x1="5" y1="19" x2="5" y2="5" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                        <button 
                            class="player-play-btn" 
                            @click="togglePlaySound(activePlayerSound)" 
                            :title="isPlayingPreview ? 'Pause' : 'Play'"
                        >
                            <svg v-if="isPlayingPreview" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                                <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                            </svg>
                            <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="5 3 19 12 5 21 5 3"></polygon>
                            </svg>
                        </button>
                        <button 
                            class="player-sub-btn" 
                            @click="playNextTrack" 
                            title="Next Track"
                            :disabled="getPlayablePlaylistSounds().length <= 1"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                <polygon points="5 4 15 12 5 20 5 4"></polygon>
                                <line x1="19" y1="5" x2="19" y2="19" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                        <button 
                            class="player-sub-btn" 
                            :class="{ 'active': playlistShuffle }" 
                            @click="togglePlaylistShuffle" 
                            title="Shuffle Playlist"
                        >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="16 3 21 3 21 8"></polyline>
                                <line x1="4" y1="20" x2="21" y2="3"></line>
                                <polyline points="21 16 21 21 16 21"></polyline>
                                <line x1="15" y1="15" x2="21" y2="21"></line>
                                <line x1="4" y1="4" x2="9" y2="9"></line>
                            </svg>
                        </button>
                        <button 
                            class="player-sub-btn" 
                            :class="{ 'active': playlistLoop !== 'none' }" 
                            @click="togglePlaylistLoop" 
                            :title="playlistLoop === 'all' ? 'Loop All' : (playlistLoop === 'one' ? 'Loop One' : 'Loop Off')"
                        >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <polyline points="17 1 21 5 17 9"></polyline>
                                <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
                                <polyline points="7 23 3 19 7 15"></polyline>
                                <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
                            </svg>
                            <span v-if="playlistLoop === 'one'" class="pl-badge-one">1</span>
                        </button>
                    </div>

                    <!-- Controllable Progress Bar Scrubber with Time Labels -->
                    <div class="player-scrubber-container">
                        <span class="time-label current">{{ formatTime(previewCurrentTime) }}</span>
                        <div class="scrubber-track-wrapper">
                            <input 
                                type="range" 
                                class="player-scrubber" 
                                min="0" 
                                max="100" 
                                step="0.1" 
                                :value="previewProgress" 
                                @input="onSeekScrubber"
                                title="Click or drag to seek"
                            >
                        </div>
                        <span class="time-label duration">{{ formatTime(previewDuration) }}</span>
                    </div>
                </div>

                <!-- Right: Volume Controls -->
                <div class="player-volume-container">
                    <button class="vol-btn" @click="toggleMuteVolume" title="Volume / Mute">
                        <svg v-if="previewVolume === 0" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
                        </svg>
                        <svg v-else-if="previewVolume < 0.5" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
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
                        :value="previewVolume" 
                        @input="onVolumeChange"
                        title="Volume"
                    >
                    <span class="vol-label">{{ Math.round(previewVolume * 100) }}%</span>
                    <button
                        class="player-collapse-btn"
                        @click="togglePlayerBarCollapse"
                        title="Collapse Audio Player"
                    >
                        ▼
                    </button>
                    <button
                        class="player-close-btn"
                        @click="closePlayerBar"
                        title="Close Audio Player"
                    >
                        ✕
                    </button>
                </div>
            </div>
        
            <!-- Multi-Track Jukebox Soundscape Player & Preset Builder Studio Modal -->
            <transition name="fade-modal">
                <div v-if="isJukeboxStudioOpen" class="audio-jukebox-studio-backdrop" @click.self="closeJukeboxStudio()">
                    <div class="audio-jukebox-studio-modal" role="dialog" aria-modal="true" aria-label="Jukebox Soundscape Player and Preset Studio" @click.stop>
                        <datalist id="jukebox-sound-options">
                            <option v-for="snd in (sounds || [])" :key="snd" :value="snd">{{ get_name(snd) }}</option>
                        </datalist>
                        <div class="audio-jukebox-studio-header">
                            <div style="display: flex; align-items: center; gap: 10px;">
                                <span style="display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 8px; background: var(--accent-glow); color: var(--accent-primary);">
                                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
                                </span>
                                <div>
                                    <h3 style="margin: 0; font-size: 0.98rem; font-weight: 700; color: var(--text-primary);">
                                        Jukebox Soundscape Player &amp; Preset Studio ({{ jukebox_slots.length }}/10 Tracks)
                                    </h3>
                                    <div style="font-size: 0.72rem; color: var(--text-secondary); margin-top: 1px;">
                                        Layer single sounds &amp; audio playlists with independent stereo pan, 360° cranial orbit, and save presets shared with Layout Mode
                                    </div>
                                </div>
                            </div>
                            <div style="display: flex; align-items: center; gap: 8px;">
                                <span class="effect-status" :class="{ inactive: !hasActiveJukeboxPlayback() }" style="margin: 0;">
                                    <span class="dot"></span>
                                    {{ hasActiveJukeboxPlayback() ? 'Jukebox Playing' : 'Jukebox Idle' }}
                                </span>
                                <button type="button" class="submenu-close-btn" @click="closeJukeboxStudio()" title="Close Jukebox Studio (Escape)">✕</button>
                            </div>
                        </div>

                        <div class="audio-jukebox-studio-body">
                            <!-- LEFT COLUMN: Soundscape Presets & 360° Cranial Orbit Engine -->
                            <div class="audio-jukebox-left-col">
                                <!-- 1. Soundscape Presets Builder Card -->
                                <div class="audio-jukebox-card">
                                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                                        <span style="font-size: 0.78rem; font-weight: 700; color: #60a5fa;">
                                            Soundscape Presets ({{ user_jukebox_presets.length }})
                                        </span>
                                        <span style="font-size: 0.68rem; color: #94a3b8;">Synced with Layout Editor</span>
                                    </div>

                                    <div style="display: flex; gap: 6px; margin-bottom: 8px;">
                                        <input
                                            class="submenu-input pl-input"
                                            type="text"
                                            v-model="new_jukebox_preset_name"
                                            placeholder="Mix name (e.g. Rain & Theta Drone)..."
                                            @keydown.enter.prevent="saveJukeboxPreset(false)"
                                            style="flex: 1; width: auto; min-width: 120px; height: 30px; font-size: 0.75rem; padding: 0 8px;"
                                        />
                                        <button
                                            type="button"
                                            class="btn-pl-control btn-pl-play"
                                            style="height: 30px; padding: 0 11px; font-size: 0.74rem; white-space: nowrap; flex-shrink: 0;"
                                            :disabled="jukebox_slots.length === 0"
                                            @click="saveJukeboxPreset(true)"
                                            title="Save current Jukebox tracks & 360° orbit settings as a new Soundscape Preset"
                                        >
                                            + Save Mix
                                        </button>
                                    </div>

                                    <div v-if="user_jukebox_presets.length === 0" style="padding: 14px 10px; text-align: center; font-size: 0.73rem; color: #94a3b8; border: 1px dashed rgba(148, 163, 184, 0.25); border-radius: 8px;">
                                        No saved Jukebox presets yet. Add one or more sound/playlist tracks on the right and click <strong>+ Save Mix</strong>.
                                    </div>

                                    <div v-else style="max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 5px; padding-right: 2px;">
                                        <div
                                            v-for="p in user_jukebox_presets"
                                            :key="p.id"
                                            class="preset-item-card"
                                            :class="{ selected: active_jukebox_preset_id === p.id }"
                                            style="margin-bottom: 0;"
                                        >
                                            <div style="flex: 1; min-width: 0;">
                                                <div style="font-size: 0.76rem; font-weight: 600; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
                                                    {{ p.name }}
                                                </div>
                                                <div style="font-size: 0.66rem; color: #94a3b8;">
                                                    {{ (p.slots || []).length }} tracks ({{ (p.slots || []).filter(s => s.playing).length }} active)
                                                    <span v-if="p.orbit_all_enabled"> • 360° Orbit</span>
                                                </div>
                                            </div>
                                            <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
                                                <button
                                                    type="button"
                                                    class="btn-pl-control"
                                                    style="padding: 3px 8px; font-size: 0.7rem;"
                                                    @click="loadJukeboxPreset(p)"
                                                >
                                                    {{ active_jukebox_preset_id === p.id ? 'Loaded' : 'Load' }}
                                                </button>
                                                <button
                                                    v-if="active_jukebox_preset_id === p.id"
                                                    type="button"
                                                    class="btn-pl-control btn-pl-play"
                                                    style="padding: 3px 8px; font-size: 0.7rem; background: linear-gradient(135deg, #10b981, #059669); border-color: rgba(16, 185, 129, 0.55); color: #fff;"
                                                    :disabled="jukebox_slots.length === 0"
                                                    @click.stop="updateJukeboxPreset(p.id)"
                                                    title="Overwrite this preset with current Jukebox tracks & settings"
                                                >
                                                    {{ jukebox_preset_save_feedback_id === p.id ? '✓ Saved' : '💾 Save' }}
                                                </button>
                                                <button
                                                    type="button"
                                                    class="btn-pl-control"
                                                    style="padding: 3px 6px; font-size: 0.7rem; color: #f87171; border-color: rgba(248, 113, 113, 0.35);"
                                                    @click.stop="deleteJukeboxPreset(p.id)"
                                                    title="Delete preset"
                                                >
                                                    ✕
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                <!-- 2. Master Volume & 360° Cranial Orbit Trajectory Card -->
                                <div class="audio-jukebox-card">
                                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                                        <label style="font-size: 0.74rem; font-weight: 700; color: #e2e8f0;">Master Jukebox Volume</label>
                                        <span style="font-size: 0.74rem; font-weight: 700; color: #60a5fa; font-variant-numeric: tabular-nums;">
                                            {{ Math.round(jukebox_master_volume * 100) }}%
                                        </span>
                                    </div>
                                    <input
                                        class="jukebox-range-slider"
                                        type="range"
                                        min="0"
                                        max="1"
                                        step="0.05"
                                        v-model.number="jukebox_master_volume"
                                        @input="onJukeboxMasterVolumeInput()"
                                        style="width: 100% !important;"
                                    />

                                    <div style="height: 1px; background: rgba(148, 163, 184, 0.18); margin: 10px 0;"></div>

                                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
                                        <div style="display: flex; align-items: center; gap: 6px;">
                                            <span style="color: #60a5fa; display: inline-flex;">
                                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><ellipse cx="12" cy="12" rx="10" ry="4.5" transform="rotate(-18 12 12)"/></svg>
                                            </span>
                                            <span style="font-size: 0.75rem; font-weight: 700; color: #f8fafc;">360° Cranial Orbit</span>
                                        </div>
                                        <button
                                            type="button"
                                            class="btn-pl-control"
                                            :class="{ 'btn-pl-play': jukebox_orbit_all_enabled }"
                                            style="padding: 3px 9px; font-size: 0.7rem;"
                                            @click="toggleJukeboxOrbitAll()"
                                        >
                                            {{ jukebox_orbit_all_enabled ? 'Orbit All: ON' : 'Orbit All: OFF' }}
                                        </button>
                                    </div>

                                    <div style="display: flex; flex-direction: column; gap: 6px;">
                                        <div>
                                            <label class="jukebox-field-label" style="margin-bottom: 2px;">Orbit Trajectory</label>
                                            <select
                                                class="submenu-input jukebox-select"
                                                v-model="jukebox_orbit_direction"
                                                @change="onJukeboxOrbitSettingsChange()"
                                                style="font-size: 0.73rem; padding: 4px 8px;"
                                            >
                                                <option value="cw">Clockwise Halo (CW)</option>
                                                <option value="ccw">Counter-Clockwise (CCW)</option>
                                                <option value="figure8">Cranial Figure-8 (∞)</option>
                                            </select>
                                        </div>
                                        <div>
                                            <label class="jukebox-field-label" style="margin-bottom: 2px;">
                                                Revolution Rate: {{ Math.round(1 / (jukebox_orbit_rate_hz || 0.1)) }}s / rev ({{ jukebox_orbit_rate_hz.toFixed(2) }} Hz)
                                            </label>
                                            <input
                                                class="jukebox-range-slider"
                                                type="range"
                                                min="0.03"
                                                max="0.35"
                                                step="0.01"
                                                v-model.number="jukebox_orbit_rate_hz"
                                                @input="onJukeboxOrbitSettingsChange()"
                                                style="width: 100% !important;"
                                            />
                                        </div>
                                        <div>
                                            <label class="jukebox-field-label" style="margin-bottom: 2px;">
                                                3D Spatial Depth: {{ Math.round(jukebox_orbit_depth * 100) }}%
                                            </label>
                                            <input
                                                class="jukebox-range-slider"
                                                type="range"
                                                min="0.20"
                                                max="1.0"
                                                step="0.05"
                                                v-model.number="jukebox_orbit_depth"
                                                @input="onJukeboxOrbitSettingsChange()"
                                                style="width: 100% !important;"
                                            />
                                        </div>
                                        <label class="submenu-checkbox" style="font-size: 0.71rem; margin-top: 2px;">
                                            <input type="checkbox" v-model="jukebox_orbit_sync_harmony"/>
                                            <span>Phase-lock 360° orbit to Harmonic Breath in Layout Mode</span>
                                        </label>
                                    </div>
                                </div>
                            </div>

                            <!-- RIGHT COLUMN: Multi-Track Jukebox Slot Mixer -->
                            <div class="audio-jukebox-right-col">
                                <div class="jukebox-action-toolbar" style="margin-bottom: 2px;">
                                    <button
                                        type="button"
                                        class="btn-pl-control btn-pl-play jukebox-tool-btn"
                                        @click="addJukeboxSlot('single', selectedSound || null, true)"
                                        :disabled="jukebox_slots.length >= 10"
                                        title="Add Single Sound Track"
                                    >
                                        <span>+ Sound Track</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="btn-pl-control jukebox-tool-btn"
                                        @click="addJukeboxSlot('playlist', null, true)"
                                        :disabled="jukebox_slots.length >= 10"
                                        title="Add Multi-Sound Playlist Track"
                                    >
                                        <span>+ Playlist Track</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="btn-pl-control jukebox-tool-btn"
                                        @click="playAllJukebox()"
                                        :disabled="jukebox_slots.length === 0"
                                        title="Play All Tracks"
                                    >
                                        <span>▶ Play All</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="btn-pl-control jukebox-tool-btn"
                                        @click="stopAllJukebox()"
                                        :disabled="jukebox_slots.length === 0"
                                        title="Stop All Tracks"
                                    >
                                        <span>■ Stop All</span>
                                    </button>
                                    <button
                                        type="button"
                                        class="btn-pl-control jukebox-tool-btn"
                                        style="color: #f87171; border-color: rgba(248, 113, 113, 0.35);"
                                        @click="clearAllJukeboxSlots()"
                                        :disabled="jukebox_slots.length === 0"
                                        title="Remove All Tracks"
                                    >
                                        <span>Clear</span>
                                    </button>
                                </div>

                                <div v-if="jukebox_slots.length === 0" class="jukebox-empty-state" style="padding: 36px 20px;">
                                    <div style="margin-bottom: 8px; opacity: 0.65; color: #60a5fa;">
                                        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
                                    </div>
                                    <p style="margin: 0; font-size: 0.86rem; font-weight: 600; color: #cbd5e1;">No active Jukebox tracks yet</p>
                                    <span style="font-size: 0.74rem; color: #94a3b8; margin-top: 4px; display: block;">
                                        Click <strong>+ Sound Track</strong> or <strong>+ Playlist Track</strong> above, load a saved preset on the left, or click <strong>+ Jukebox</strong> on any sound row.
                                    </span>
                                </div>

                                <div v-else style="display: flex; flex-direction: column; gap: 8px; max-height: 510px; overflow-y: auto; padding-right: 2px;">
                                    <div
                                        v-for="(slot, idx) in jukebox_slots"
                                        :key="slot.id"
                                        class="jukebox-track-card"
                                        style="margin-bottom: 0;"
                                    >
                                        <div class="jukebox-track-header">
                                            <div style="display: flex; align-items: center; gap: 6px; min-width: 0;">
                                                <span class="jukebox-track-num">Track #{{ idx + 1 }}</span>
                                                <span class="track-type-badge" :class="slot.type === 'playlist' ? 'playlist' : 'single'">
                                                    {{ slot.type === 'playlist' ? 'Playlist' : 'Sound' }}
                                                </span>
                                                <span class="effect-status" :class="{ inactive: !slot.playing }" style="font-size: 0.68rem; padding: 1px 6px;">
                                                    <span class="dot"></span>
                                                    {{ slot.playing ? 'Playing' : 'Paused' }}
                                                </span>
                                            </div>
                                            <div style="display: flex; gap: 4px; align-items: center; flex-shrink: 0;">
                                                <button
                                                    v-if="slot.type === 'playlist'"
                                                    type="button"
                                                    class="btn-pl-control jukebox-mini-btn"
                                                    @click="prevJukeboxTrackSound(slot)"
                                                    :disabled="!slot.playlist || slot.playlist.length <= 1"
                                                    title="Previous sound"
                                                >
                                                    ◀◀
                                                </button>
                                                <button
                                                    type="button"
                                                    class="btn-pl-control jukebox-mini-btn"
                                                    :class="{ 'btn-pl-play': !slot.playing }"
                                                    @click="toggleJukeboxSlot(slot)"
                                                    :title="slot.playing ? 'Stop Track' : 'Play Track'"
                                                >
                                                    {{ slot.playing ? '■' : '▶' }}
                                                </button>
                                                <button
                                                    v-if="slot.type === 'playlist'"
                                                    type="button"
                                                    class="btn-pl-control jukebox-mini-btn"
                                                    @click="nextJukeboxTrackSound(slot)"
                                                    :disabled="!slot.playlist || slot.playlist.length <= 1"
                                                    title="Next sound"
                                                >
                                                    ▶▶
                                                </button>
                                                <button
                                                    type="button"
                                                    class="btn-pl-control jukebox-mini-btn remove-btn"
                                                    @click="removeJukeboxSlot(slot.id)"
                                                    title="Remove track"
                                                >
                                                    ✕
                                                </button>
                                            </div>
                                        </div>

                                        <div class="jukebox-track-now-playing" style="margin-bottom: 6px;">
                                            <div style="display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;">
                                                <span style="display: inline-flex; align-items: center; color: #60a5fa;">
                                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
                                                </span>
                                                <span style="font-size: 0.75rem; font-weight: 600; color: #fff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 260px;" :title="get_name(slot.src)">
                                                    {{ slot.src ? get_name(slot.src) : 'Select a sound...' }}
                                                </span>
                                                <span style="font-size: 0.68rem; color: #94a3b8; font-variant-numeric: tabular-nums; white-space: nowrap;">
                                                    {{ formatTime(slot.currentTime) }} / {{ formatTime(slot.duration) }}
                                                </span>
                                            </div>
                                            <span v-if="slot.type === 'playlist' && slot.playlist && slot.playlist.length > 0" style="font-size: 0.68rem; color: #60a5fa; font-weight: 600; white-space: nowrap;">
                                                {{ (slot.playlist.indexOf(slot.src) + 1) || 1 }}/{{ slot.playlist.length }}
                                            </span>
                                        </div>

                                        <!-- Single Sound Controls -->
                                        <div v-if="slot.type !== 'playlist'" class="jukebox-single-sound-row">
                                            <div style="flex: 1; min-width: 0;">
                                                <label class="jukebox-field-label">Select Sound</label>
                                                <input
                                                    type="text"
                                                    list="jukebox-sound-options"
                                                    class="submenu-input jukebox-select"
                                                    :value="slot.src"
                                                    @change="changeJukeboxSound(slot, $event.target.value)"
                                                    placeholder="Search or select sound..."
                                                >
                                            </div>
                                            <div style="display: flex; flex-direction: column; align-items: center; justify-content: flex-end; flex-shrink: 0;">
                                                <label class="jukebox-field-label">Repeat</label>
                                                <button
                                                    type="button"
                                                    class="btn-pl-control jukebox-icon-btn"
                                                    :class="{ active: slot.mode === 'loop' }"
                                                    @click="slot.mode = (slot.mode === 'loop' ? 'once' : 'loop')"
                                                    :title="slot.mode === 'loop' ? 'Repeat Single Sound: ON' : 'Repeat Single Sound: OFF'"
                                                >
                                                    🔁
                                                </button>
                                            </div>
                                        </div>

                                        <!-- Playlist Track Controls -->
                                        <div v-else class="jukebox-playlist-track-controls">
                                            <div style="display: flex; gap: 6px; align-items: flex-end; justify-content: space-between;">
                                                <div style="flex: 1; min-width: 0;">
                                                    <label class="jukebox-field-label">Playlist Source</label>
                                                    <select
                                                        class="submenu-input playlist-select jukebox-select"
                                                        v-model="slot.selectedPlaylistId"
                                                        @change="onSelectPlaylistForTrack(slot, slot.selectedPlaylistId)"
                                                    >
                                                        <option value="favorites">Favorites ({{ favoritedSoundsCount }} sounds)</option>
                                                        <optgroup v-if="playlistBundle.manualPlaylists.length > 0" label="Custom Playlists">
                                                            <option v-for="pl in playlistBundle.manualPlaylists" :key="pl.id" :value="pl.id">
                                                                {{ pl.name }} ({{ pl.is_meta ? 'Meta Sequence' : ((pl.sounds || []).length + ' sounds') }})
                                                            </option>
                                                        </optgroup>
                                                        <optgroup v-if="playlistBundle.smartPlaylists.length > 0" label="Smart Playlists">
                                                            <option v-for="pl in playlistBundle.smartPlaylists" :key="pl.id" :value="pl.id">
                                                                ⚡ {{ pl.name }} ({{ pl.itemCount }} sounds)
                                                            </option>
                                                        </optgroup>
                                                        <optgroup v-if="playlistBundle.tagPlaylists.length > 0" label="Tag Playlists">
                                                            <option v-for="pl in playlistBundle.tagPlaylists" :key="pl.id" :value="pl.id">
                                                                {{ pl.name }} ({{ pl.itemCount }} sounds)
                                                            </option>
                                                        </optgroup>
                                                    </select>
                                                </div>
                                                <div class="jukebox-icons-group">
                                                    <button
                                                        type="button"
                                                        class="btn-pl-control jukebox-icon-btn"
                                                        :class="{ active: slot.mode === 'order' }"
                                                        @click="slot.mode = 'order'"
                                                        title="Loop Playlist in Order"
                                                    >
                                                        🔁
                                                    </button>
                                                    <button
                                                        type="button"
                                                        class="btn-pl-control jukebox-icon-btn"
                                                        :class="{ active: slot.mode === 'random' }"
                                                        @click="slot.mode = 'random'"
                                                        title="Shuffle Playlist Randomly"
                                                    >
                                                        🔀
                                                    </button>
                                                </div>
                                            </div>
                                            <div style="font-size: 0.68rem; color: #94a3b8; margin-top: 4px;">
                                                Active Source: <strong style="color: #cbd5e1;">{{ getTrackPlaylistName(slot) }}</strong>
                                            </div>
                                        </div>

                                        <!-- Volume, Stereo Pan & 360° Orbit Sliders Row -->
                                        <div class="jukebox-sliders-row" style="margin-top: 6px;">
                                            <div style="flex: 1; display: flex; align-items: center; gap: 6px; min-width: 0;">
                                                <span style="font-size: 0.68rem; color: #aaa; font-weight: 500; min-width: 48px;">
                                                    Vol: {{ Math.round((slot.volume !== undefined ? slot.volume : 1) * 100) }}%
                                                </span>
                                                <input
                                                    class="jukebox-range-slider"
                                                    type="range"
                                                    min="0"
                                                    max="1"
                                                    step="0.05"
                                                    v-model.number="slot.volume"
                                                    @input="setJukeboxSlotVolume(slot, slot.volume)"
                                                    style="flex: 1; min-width: 50px;"
                                                />
                                            </div>
                                            <div style="flex: 1; display: flex; align-items: center; gap: 5px; min-width: 0;">
                                                <span style="font-size: 0.68rem; color: #aaa; font-weight: 500; min-width: 56px; font-variant-numeric: tabular-nums;">
                                                    {{ (slot.orbit_enabled || jukebox_orbit_all_enabled) ? ('360° ' + (slot.orbit_angle_deg || 0) + '°') : ('Pan: ' + formatPan(slot.pan)) }}
                                                </span>
                                                <input
                                                    class="jukebox-range-slider"
                                                    type="range"
                                                    min="-1"
                                                    max="1"
                                                    step="0.05"
                                                    v-model.number="slot.pan"
                                                    @input="setJukeboxSlotPan(slot, slot.pan)"
                                                    style="flex: 1; min-width: 45px;"
                                                />
                                                <button
                                                    type="button"
                                                    class="btn-pl-control jukebox-pan-center-btn"
                                                    @click="setJukeboxSlotPan(slot, 0)"
                                                    title="Reset Pan to Center"
                                                >
                                                    C
                                                </button>
                                                <button
                                                    type="button"
                                                    class="btn-pl-control jukebox-pan-center-btn jukebox-slot-orbit-btn"
                                                    :class="{ active: slot.orbit_enabled || jukebox_orbit_all_enabled }"
                                                    @click.stop="toggleSlotOrbit(slot)"
                                                    title="Toggle 360° Cranial Orbit for this track"
                                                >
                                                    360°
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </transition>

            <!-- Shared Theme & Settings Modal -->
            <theme-settings-modal
                :visible="isSettingsOpen"
                :current-theme="currentTheme"
                :themes="themes"
                @select-theme="setTheme"
                @close="closeSettings"
            ></theme-settings-modal>

            <!-- Floating Multi-Select Batch Action Dock -->
            <div v-if="selectedItems.length > 0" class="multi-select-action-bar" @click.stop>
                <!-- Batch Tag Popover -->
                <div v-if="batchPopoverMode === 'tag'" class="ms-popover-panel" @click.stop>
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <strong style="font-size: 0.78rem; color: var(--accent-primary, #60a5fa);">Add Tags to {{ selectedItems.length }} Selected Sounds</strong>
                        <button type="button" class="pl-context-close-btn" @click="batchPopoverMode = null">✕</button>
                    </div>
                    <div style="display: flex; gap: 6px;">
                        <input
                            type="text"
                            class="pl-input"
                            v-model="batchTagInput"
                            placeholder="Tag name(s), comma-separated..."
                            @keydown.enter.prevent="applyBatchTag()"
                            @keydown.escape.prevent="batchPopoverMode = null"
                            style="flex: 1;"
                        />
                        <button type="button" class="btn-create" @click="applyBatchTag()" :disabled="!batchTagInput || !batchTagInput.trim()">Apply</button>
                    </div>
                    <div v-if="availableTags && availableTags.length > 0" style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; max-height: 70px; overflow-y: auto;">
                        <button
                            v-for="t in availableTags.slice(0, 14)"
                            :key="t"
                            type="button"
                            class="ms-action-btn"
                            style="padding: 2px 7px; font-size: 0.68rem;"
                            @click="applyBatchTag(t)"
                        >#{{ t }}</button>
                    </div>
                </div>

                <!-- Batch Delete Confirm Popover -->
                <div v-if="batchPopoverMode === 'delete'" class="ms-popover-panel" @click.stop>
                    <div style="font-size: 0.8rem; color: #fca5a5; margin-bottom: 8px;">
                        Delete <strong>{{ selectedItems.length }} selected sound{{ selectedItems.length === 1 ? '' : 's' }}</strong> permanently from disk?
                    </div>
                    <div style="display: flex; justify-content: flex-end; gap: 6px;">
                        <button type="button" class="btn-cancel" @click="batchPopoverMode = null">Cancel</button>
                        <button type="button" class="btn-create btn-danger-confirm" @click="onBatchDeleteItems()">Delete {{ selectedItems.length }} Items</button>
                    </div>
                </div>

                <div class="ms-bar-left">
                    <span class="ms-count-badge">{{ selectedItems.length }} Selected</span>
                    <button type="button" class="ms-action-btn" @click="selectAllVisibleItems()" title="Select all visible sounds">Select All</button>
                </div>
                <div class="ms-bar-actions">
                    <button type="button" class="ms-action-btn" @click="applyBatchFavorite()" title="Favorite / Unfavorite selected sounds">
                        <span>★ Favorite</span>
                    </button>
                    <button type="button" class="ms-action-btn" @click="batchPopoverMode = (batchPopoverMode === 'tag' ? null : 'tag')" title="Batch add tags to selected sounds">
                        <app-icon name="tag" :size="12"></app-icon>
                        <span>+ Tag</span>
                    </button>
                    <button type="button" class="ms-action-btn" @click="openBatchPlaylistMenu($event)" title="Add selected sounds to playlist">
                        <app-icon name="playlist" :size="12"></app-icon>
                        <span>+ Playlist</span>
                    </button>
                    <button type="button" class="ms-action-btn primary" @click="openBatchMoveModal()" title="Move selected sounds to another folder">
                        <app-icon name="folder" :size="12"></app-icon>
                        <span>Move...</span>
                    </button>
                    <button type="button" class="ms-action-btn danger" @click="batchPopoverMode = (batchPopoverMode === 'delete' ? null : 'delete')" title="Delete selected sounds from disk">
                        <app-icon name="trash" :size="12"></app-icon>
                        <span>Delete</span>
                    </button>
                    <button type="button" class="ms-action-btn" @click="clearMultiSelection()" title="Clear selection (Escape)">
                        <span>✕ Clear</span>
                    </button>
                </div>
            </div>

            <!-- Shared Application, Filesystem & Playlist Context Menu -->
            <playlist-context-menu
                ref="contextMenuRef"
                :menu="plContextMenu"
                :playlists="plContextMenu.targetPlaylist ? playlists.filter(p => !p.is_smart && p.id !== plContextMenu.targetPlaylist.id) : nonMetaPlaylists"
                :is-member-fn="isPlaylistContainingFile"
                item-icon="music"
                play-label="Play / Open Sound"
                :current-dir="dir || 'files/soundbites'"
                root-dir="files/soundbites"
                :available-folders="dirs || []"
                @play-open="onContextPlayOpen"
                @show-details="onContextShowDetails"
                @start-rename="onContextStartRename"
                @rename-item="onContextRenameItem"
                @move-item="onContextMoveItem"
                @delete-item="onContextDeleteItem"
                @batch-move-items="onBatchMoveItems"
                @batch-delete-items="onBatchDeleteItems"
                @open-folder="onContextOpenFolder"
                @create-folder="onContextCreateFolder"
                @start-rename-folder="onContextStartRenameFolder"
                @rename-folder="onContextRenameFolder"
                @move-folder="onContextMoveFolder"
                @delete-folder="onContextDeleteFolder"
                @toggle-member="toggleFileInPlaylist"
                @create-and-add="createPlaylistAndAdd"
                @close="closePlaylistContextMenu"
            ></playlist-context-menu>
            </div>
    `
};

export { audio_browser };
export default audio_browser;
if (typeof window !== 'undefined') {
    window.audio_browser = audio_browser;
}
