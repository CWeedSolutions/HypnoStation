import { SHARED_UI_COMPONENTS, HYPNOSTATION_THEMES } from '../components/index.js';
import {
    evaluateSmartPlaylist,
    BUILT_IN_SMART_PLAYLISTS,
    buildAllPlaylistsForMode,
    resolvePlaylistItems,
    getPlaylistResolvedCount,
    findPlaylistById
} from '../services/SmartPlaylistEngine.js';

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function hashMediaRelativePath(relPath) {
    let rel = String(relPath || '').replace(/[\\/]+/g, '/').replace(/^\.?\//, '');
    const lower = rel.toLowerCase();
    const filesIdx = lower.indexOf('/files/');
    if (filesIdx !== -1) {
        rel = rel.slice(filesIdx + 1);
    }
    const input = rel.toLowerCase();
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeThumbnailRelPath(filePath) {
    if (!filePath) return '';
    const norm = String(filePath).replace(/[\\/]+/g, '/').replace(/^\.?\//, '');
    const slashIdx = norm.lastIndexOf('/');
    const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
    const dotIdx = base.lastIndexOf('.');
    const name = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    const pathHash = hashMediaRelativePath(norm);
    return `files/thumbs/${name}_${pathHash}.png`;
}

const video_browser = {
        components: {
            ...SHARED_UI_COMPONENTS
        },
        props: ['nowPlaying', 'collageSize'],
        emits: ['go-home', 'go-shuffle', 'shuffle', 'open-video', 'go-images', 'go-audio', 'go-downloader', 'go-stats', 'go-coyote'],
        data() {
            return {
                dirs: [],
                files: (typeof window !== 'undefined' && window.dataService) ? window.dataService.getCachedMedia('clip') : [],
                dir: 'files/clips',
                backStack: [],
                forwardStack: [],
                isEditingPath: false,
                editablePath: '',
                ROOT_PATH: 'files/clips',
                // Selected file and tags
                selectedFile: null,
                selectedItems: [],
                lastSelectedIndex: -1,
                batchPopoverMode: null,
                batchTagInput: '',
                selectedFileTags: [],
                selectedFileViewCount: 0,
                newTag: '',
                isLoadingTags: false,
                availableTags: [],
                tagSuggestionsOpen: false,
                tagAutocompleteIndex: -1,
                // Universal Keyboard Navigation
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
                // Enhanced Search & Tag Index
                isSearching: false,
                searchQuery: '',
                searchMode: 'all', // 'all' | 'filename' | 'tags'
                fileTagsMap: {}, // path / basename -> [tags]
                searchMatchedFiles: [],
                favoriteFilesList: [],
                // Sorting
                sortBy: 'name', // 'name' | 'views'
                sortOrder: 'asc', // 'asc' | 'desc'
                sortSelection: 'name_asc', // 'name_asc' | 'name_desc' | 'views_desc' | 'views_asc'
                viewCounts: {}, // filePath or basename -> count
                fileDurationsMap: {}, // filePath or basename -> duration seconds
                savedGridScrollTop: 0,
                _bridgeMessageHandler: null,
                _windowStateHandler: null,
                _playlistsUpdatedHandler: null,
                _viewCountUpdatedHandler: null,
                _favoritesUpdatedHandler: null,
                _viewChangedHandler: null,
                // Card Scaling Option
                renderLimit: 80,
                cardScale: 130, // 90 to 240px, default 130px
                // Window state
                isWindowMaximized: false,
                isWindowCollapsed: false,
                // Dedicated Favorites
                favoriteFilesMap: {}, // filePath or basename -> true
                isViewingFavorites: false,
                // Video Playlists & Meta Playlists
                video_playlists: [],
                isPlaylistSidebarCollapsed: true,
                selectedPlaylistId: null,
                showCreatePlaylistForm: false,
                newPlaylistName: '',
                showCreateMetaForm: false,
                newMetaPlaylistName: '',
                selectedChildPlIdToAdd: '',
                selectedChildModeToAdd: 'once',
                selectedChildCountToAdd: 2,
                showPlaylistDropdownFor: null,
                // Interface Theme & Settings Menu
                isSettingsOpen: false,
                currentTheme: 'hypnostation',
                themes: HYPNOSTATION_THEMES,
                userChangedSortInPlaylist: false,
            }
        },
        computed: {
            tagSuggestions() {
                if (!this.newTag || !this.newTag.trim()) return [];
                const q = this.newTag.trim().toLowerCase();
                const current = this.selectedFileTags || [];
                return (this.availableTags || [])
                    .filter(t => t && t.toLowerCase().includes(q) && !current.includes(t.toLowerCase()))
                    .slice(0, 8);
            },
            allVideoPool() {
                const cached = (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getCachedMedia === 'function')
                    ? (window.dataService.getCachedMedia('clip') || [])
                    : [];
                return Array.from(new Set([...(this.files || []), ...cached]));
            },
            smartPlaylistContext() {
                return {
                    files: this.allVideoPool,
                    tagsMap: this.fileTagsMap || {},
                    viewCountsMap: this.viewCounts || {},
                    durationsMap: this.fileDurationsMap || {},
                    mediaMode: 'video'
                };
            },
            playlistBundle() {
                return buildAllPlaylistsForMode({
                    mediaMode: 'video',
                    userPlaylists: this.video_playlists || [],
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
                const clean = (this.dir || '').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
                const parts = clean.split('/');
                let currentPath = '';
                return parts.map((part, index) => {
                    currentPath += (index > 0 ? '/' : '') + part;
                    return {
                        name: part,
                        path: currentPath,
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
                const cleanRoot = (this.ROOT_PATH || '').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
                return clean !== cleanRoot && clean.includes('/');
            },
            currentPlaylist() {
                if (!this.selectedPlaylistId || this.selectedPlaylistId === 'favorites') return null;
                return (this.allPlaylistsForSidebar || []).find(p => p.id === this.selectedPlaylistId) || null;
            },
            selectedFileName() {
                if (!this.selectedFile) return '';
                const parts = this.selectedFile.split(/[\/\\]/);
                return parts[parts.length - 1];
            },
            isPanelOpen() {
                return this.selectedFile !== null;
            },
            selectedItemsSet() {
                return new Set(Array.isArray(this.selectedItems) ? this.selectedItems : []);
            },
            isSelectedFileFavorited() {
                return this.selectedFile ? this.isFileFavorited(this.selectedFile) : false;
            },
            selectedFilePlaylists() {
                if (!this.selectedFile) return [];
                return (this.video_playlists || []).filter(p => !p.is_meta && Array.isArray(p.videos) && p.videos.includes(this.selectedFile));
            },
            favoritedFiles() {
                const cached = (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getCachedMedia === 'function')
                    ? (window.dataService.getCachedMedia('clip') || [])
                    : [];
                const pool = Array.from(new Set([...(this.files || []), ...cached, ...(this.favoriteFilesList || [])]));
                return pool.filter(f => this.isFileFavorited(f));
            },
            searchPlaceholder() {
                if (this.searchMode === 'filename') return 'Search by video name...';
                if (this.searchMode === 'tags') return 'Search by tags...';
                return 'Search videos or tags...';
            },
            displayedFiles() {
                const query = (this.searchQuery || '').trim().toLowerCase();
                let list = [];

                // 1. Playlist / Favorites / Folder source
                if (this.selectedPlaylistId === 'favorites' || this.isViewingFavorites) {
                    list = [...(this.favoritedFiles || [])];
                } else if (this.selectedPlaylistId && this.currentPlaylist) {
                    if (this.currentPlaylist.is_meta) {
                        return []; // Meta playlists display child playlist sequence inspector, not individual media!
                    } else if (this.currentPlaylist.is_smart) {
                        const cached = (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getCachedMedia === 'function')
                            ? (window.dataService.getCachedMedia('clip') || [])
                            : [];
                        const pool = Array.from(new Set([...(this.files || []), ...cached]));
                        list = evaluateSmartPlaylist(pool, this.currentPlaylist.rule || {}, {
                            tagsMap: this.fileTagsMap,
                            viewCountsMap: this.viewCounts,
                            durationsMap: this.fileDurationsMap
                        });
                    } else {
                        const plVideos = this.currentPlaylist.videos || [];
                        list = [...plVideos];
                    }
                } else if (query) {
                    const cached = (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getCachedMedia === 'function')
                        ? (window.dataService.getCachedMedia('clip') || [])
                        : [];
                    list = Array.from(new Set([
                        ...(this.files || []),
                        ...cached,
                        ...(this.searchMatchedFiles || [])
                    ]));
                } else {
                    list = [...(this.files || [])];
                }

                // 2. Search filter (Filename & Tags) - consistent with Image & Audio Browsers
                if (query) {
                    const terms = query.split(/\s+/).filter(Boolean).map(t => t.replace(/^#/, ''));
                    const backendSet = new Set(this.searchMatchedFiles || []);
                    list = list.filter(f => {
                        const name = this.get_name(f).toLowerCase();
                        const tags = this.getTagsForFile(f);

                        if (this.searchMode === 'filename') {
                            return terms.every(t => name.includes(t));
                        } else if (this.searchMode === 'tags') {
                            return terms.every(t => tags.some(tag => tag.includes(t))) || backendSet.has(f);
                        } else {
                            // 'all'
                            return terms.every(t => name.includes(t) || tags.some(tag => tag.includes(t))) || backendSet.has(f);
                        }
                    });
                }

                // 3. Sorting (preserve custom playlist order when a standard playlist is open unless explicitly sorted)
                const isCustomPlaylist = Boolean(this.selectedPlaylistId && this.selectedPlaylistId !== 'favorites' && this.currentPlaylist && !this.currentPlaylist.is_meta);
                if (this.sortSelection === 'playlist_order' || (isCustomPlaylist && !this.userChangedSortInPlaylist)) {
                    return list;
                }

                const order = this.sortOrder === 'desc' ? -1 : 1;

                if (this.sortBy === 'views') {
                    list.sort((a, b) => {
                        const viewsA = this.getFileViewCount(a);
                        const viewsB = this.getFileViewCount(b);
                        if (viewsA !== viewsB) {
                            return (viewsA - viewsB) * order;
                        }
                        const nameA = this.get_name(a);
                        const nameB = this.get_name(b);
                        return NATURAL_COLLATOR.compare(nameA, nameB) * order;
                    });
                } else {
                    list.sort((a, b) => {
                        const nameA = this.get_name(a);
                        const nameB = this.get_name(b);
                        return NATURAL_COLLATOR.compare(nameA, nameB) * order;
                    });
                }

                return list;
            },
            visibleFiles() {
                return this.displayedFiles.slice(0, this.renderLimit);
            },
            hasMoreFiles() {
                return this.renderLimit < this.displayedFiles.length;
            },
            displayedDirs() {
                if (this.selectedPlaylistId || this.isViewingFavorites || (this.searchQuery && this.searchQuery.trim())) {
                    return [];
                }
                const list = [...(this.dirs || [])];
                const order = this.sortOrder === 'desc' ? -1 : 1;
                list.sort((a, b) => {
                    const nameA = this.get_name(a);
                    const nameB = this.get_name(b);
                    return NATURAL_COLLATOR.compare(nameA, nameB) * order;
                });
                return list;
            }
        },
        watch: {
            selectedPlaylistId(newVal, oldVal) {
                if (newVal !== oldVal) {
                    this.clearSelection();
                }
            },
            isViewingFavorites(newVal, oldVal) {
                if (newVal !== oldVal) {
                    this.clearSelection();
                }
            },
            searchQuery() {
                this.clearSelection();
            },
            searchMode() {
                this.clearSelection();
            }
        },
        mounted() {
            if (typeof window !== 'undefined' && window.dataService && (!this.files || this.files.length === 0)) {
                const cached = window.dataService.getCachedMedia('clip');
                if (cached && cached.length > 0) {
                    this.files = cached;
                }
            }

            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.addEventListener === 'function') {
                this._bridgeMessageHandler = (msg) => {
                    let data = msg.data;
                    try {
                        data = typeof data === 'string' ? JSON.parse(data) : data;
                    } catch (e) { return; }
                    switch (data.arg) {
                        case 'FCHANGE_R':
                            if (data.page) {
                                const newFiles = data.page.files || [];
                                const newDirs = data.page.dirs || [];
                                if (newFiles.length > 0 || newDirs.length > 0 || !this.files || this.files.length === 0) {
                                    this.files = newFiles;
                                    this.dirs = newDirs;
                                }
                            }
                            this.clearSelection();
                            break;
                        case 'FB_TAGS_R':
                            this.files = (data.files && data.files.files) ? data.files.files : (Array.isArray(data.files) ? data.files : []);
                            this.dirs = [];
                            this.clearSelection();
                            break;
                        case 'F_TAGS_R':
                            this.selectedFileTags = data.tags || [];
                            this.isLoadingTags = false;
                            if (data.path || this.selectedFile) {
                                this.mergeIntoFileTagsMap(data.path || this.selectedFile, data.tags || []);
                            }
                            if (this.selectedFile && this.selectedFileTags.includes('favorited')) {
                                this.favoriteFilesMap = {
                                    ...this.favoriteFilesMap,
                                    [this.selectedFile]: true,
                                    [this.get_name(this.selectedFile)]: true
                                };
                            }
                            break;
                        case 'VIEW_COUNT_R':
                            if (data.path) {
                                const count = data.view_count || 0;
                                this.viewCounts = {
                                    ...this.viewCounts,
                                    [data.path]: count,
                                    [this.get_name(data.path)]: count
                                };
                                if (data.path === this.selectedFile) {
                                    this.selectedFileViewCount = count;
                                }
                            }
                            break;
                    }
                };
                bridge.addEventListener("message", this._bridgeMessageHandler);
            }
            this.initialLoad();
            // Restore card scaling preference
            if (typeof localStorage !== 'undefined') {
                const savedCardScale = localStorage.getItem('file_card_scale');
                if (savedCardScale && !isNaN(parseInt(savedCardScale, 10))) {
                    this.cardScale = parseInt(savedCardScale, 10);
                }
            }

            this.loadFavorites();
            this.loadAllViewCounts();
            this.loadTheme();
            this.loadVideoPlaylists();
            // Always start collapsed by default on application launch
            this.isPlaylistSidebarCollapsed = true;
            this._playlistsUpdatedHandler = (e) => {
                this.video_playlists = e.detail || [];
            };
            window.addEventListener('hypnostation-video-playlists-updated', this._playlistsUpdatedHandler);

            this._viewCountUpdatedHandler = (e) => {
                if (e.detail && e.detail.path && typeof e.detail.count === 'number') {
                    const p = e.detail.path;
                    const count = e.detail.count;
                    this.viewCounts = {
                        ...this.viewCounts,
                        [p]: count,
                        [this.get_name(p)]: count
                    };
                    if (this.selectedFile === p) {
                        this.selectedFileViewCount = count;
                    }
                }
            };
            window.addEventListener('hypnostation-view-count-updated', this._viewCountUpdatedHandler);

            this._favoritesUpdatedHandler = (e) => {
                if (e.detail && e.detail.path) {
                    const p = e.detail.path;
                    const base = this.get_name(p);
                    const newMap = { ...this.favoriteFilesMap };
                    if (e.detail.favorited) {
                        newMap[p] = true;
                        newMap[base] = true;
                        if (this.selectedFile === p && !this.selectedFileTags.includes('favorited')) {
                            this.selectedFileTags.push('favorited');
                        }
                    } else {
                        delete newMap[p];
                        delete newMap[base];
                        if (this.selectedFile === p) {
                            this.selectedFileTags = this.selectedFileTags.filter(t => t !== 'favorited');
                        }
                    }
                    this.favoriteFilesMap = newMap;
                }
            };
            window.addEventListener('hypnostation-favorites-updated', this._favoritesUpdatedHandler);

            this._viewChangedHandler = async (e) => {
                if (e.detail && (e.detail.view === 'video_browser' || e.detail.view === 'file_browser')) {
                    const savedScroll = this._savedGridScrollTop || 0;
                    await this.update_files(this.dir || 'files/clips', true);
                    this._savedGridScrollTop = savedScroll;
                    this.restoreGridScroll();
                } else {
                    this.clearSelection();
                    this.isPlaylistSidebarCollapsed = true;
                }
            };
            window.addEventListener('hypnostation-view-changed', this._viewChangedHandler);

            this._mediaUpdatedHandler = async (e) => {
                if (!e.detail || !e.detail.type || e.detail.type === 'clip') {
                    const savedScroll = this._savedGridScrollTop || 0;
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadAllViewCounts();
                    await this.loadAllFileTags();
                    this._savedGridScrollTop = savedScroll;
                    this.restoreGridScroll();
                }
            };
            window.addEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);

            this._clickOutsidePlHandler = (e) => {
                if (this.showPlaylistDropdownFor && !e.target.closest('.video-card-pl-btn') && !e.target.closest('.pl-dropdown-menu')) {
                    this.showPlaylistDropdownFor = null;
                }
            };
            document.addEventListener('click', this._clickOutsidePlHandler);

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

            window.addEventListener('keydown', this.handleKeydown);
            this.loadAllAvailableTags();
            this.loadAllFileTags();

            this._documentClickPlMenu = (e) => {
                if (this.plContextMenu.visible && !e.target.closest('.pl-context-menu')) {
                    this.closePlaylistContextMenu();
                }
                if (this.tagSuggestionsOpen && !e.target.closest('.add-tag-section')) {
                    this.tagSuggestionsOpen = false;
                }
            };
            document.addEventListener('click', this._documentClickPlMenu);
        },
        beforeUnmount() {
            window.removeEventListener('keydown', this.handleKeydown);
            if (this._playlistsUpdatedHandler) {
                window.removeEventListener('hypnostation-video-playlists-updated', this._playlistsUpdatedHandler);
            }
            if (this._viewCountUpdatedHandler) {
                window.removeEventListener('hypnostation-view-count-updated', this._viewCountUpdatedHandler);
            }
            if (this._favoritesUpdatedHandler) {
                window.removeEventListener('hypnostation-favorites-updated', this._favoritesUpdatedHandler);
            }
            if (this._viewChangedHandler) {
                window.removeEventListener('hypnostation-view-changed', this._viewChangedHandler);
            }
            if (this._mediaUpdatedHandler) {
                window.removeEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);
            }
            if (this._windowStateHandler) {
                window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
            }
            const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
            if (bridge && typeof bridge.removeEventListener === 'function' && this._bridgeMessageHandler) {
                bridge.removeEventListener("message", this._bridgeMessageHandler);
            }
            if (this._documentClickPlMenu) {
                document.removeEventListener('click', this._documentClickPlMenu);
            }
            if (this._clickOutsidePlHandler) {
                document.removeEventListener('click', this._clickOutsidePlHandler);
            }
            if (this._searchDebounceTimer) {
                clearTimeout(this._searchDebounceTimer);
                this._searchDebounceTimer = null;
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
                    id: 'meta_vpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                    name: name,
                    is_meta: true,
                    items: [],
                    createdAt: new Date().toISOString()
                };
                const updated = [...this.video_playlists, newMeta];
                this.video_playlists = updated;
                this.selectedPlaylistId = newMeta.id;
                this.isViewingFavorites = false;
                this.newMetaPlaylistName = '';
                this.showCreateMetaForm = false;
                await this.saveVideoPlaylists(updated);
            },
            async addPlaylistItemToMeta(payload) {
                if (!this.currentPlaylist) return;
                const plId = (payload && payload.playlistId) ? payload.playlistId : this.selectedChildPlIdToAdd;
                const playMode = (payload && payload.playMode) ? payload.playMode : (this.selectedChildModeToAdd || 'once');
                const loopCount = (payload && payload.loopCount !== undefined) ? payload.loopCount : this.selectedChildCountToAdd;
                if (!plId || plId === this.currentPlaylist.id) return;
                const child = findPlaylistById(plId, this.allPlaylistsForSidebar, 'video');
                if (!child) return;
                if (!Array.isArray(this.currentPlaylist.items)) this.currentPlaylist.items = [];
                if (!this.currentPlaylist.is_meta && Array.isArray(this.currentPlaylist.videos) && this.currentPlaylist.videos.length > 0 && this.currentPlaylist.items.length === 0) {
                    this.currentPlaylist.items = this.currentPlaylist.videos.map(v => ({
                        type: 'video',
                        path: v
                    }));
                }
                this.currentPlaylist.items.push({
                    type: 'playlist',
                    playlistId: child.id,
                    name: child.name,
                    playMode: playMode,
                    loopCount: Math.max(1, parseInt(loopCount, 10) || 1)
                });
                this.currentPlaylist.is_meta = true;
                await this.saveVideoPlaylists(this.video_playlists);
                this.selectedChildPlIdToAdd = '';
                this.selectedChildModeToAdd = 'once';
                this.selectedChildCountToAdd = 2;
            },
            async removeMetaItem(idx) {
                if (!this.currentPlaylist || !Array.isArray(this.currentPlaylist.items)) return;
                this.currentPlaylist.items.splice(idx, 1);
                if (!this.currentPlaylist.items.some(it => it.type === 'playlist')) {
                    this.currentPlaylist.is_meta = false;
                }
                await this.saveVideoPlaylists(this.video_playlists);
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
                this.video_playlists = [...this.video_playlists];
                await this.saveVideoPlaylists(this.video_playlists);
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
                this.video_playlists = [...this.video_playlists];
                await this.saveVideoPlaylists(this.video_playlists);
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
                this.video_playlists = [...this.video_playlists];
                await this.saveVideoPlaylists(this.video_playlists);
            },
            getChildPlaylistName(item) {
                if (!item) return '';
                if (item.type === 'playlist') {
                    const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'video');
                    return pl ? pl.name : (item.name || '(Deleted Playlist)');
                }
                return this.get_name(item.path || '');
            },
            getChildPlaylistVideoCount(item) {
                if (!item || item.type !== 'playlist') return 0;
                const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'video');
                return getPlaylistResolvedCount(pl, this.allPlaylistsForSidebar, this.smartPlaylistContext);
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
            saveCardScale() {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('file_card_scale', this.cardScale);
                }
            },
            initialLoad() {
                this.$nextTick(async () => {
                    const savedDir = (typeof localStorage !== 'undefined') ? localStorage.getItem('dir') : null;
                    if (savedDir) {
                        this.dir = savedDir;
                    }
                    await this.update_files(this.dir);
                });
            },
            isAudioFile(path) {
                if (!path) return false;
                return /\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(path);
            },
            get_name(path) {
                const parts = (path || '').split(/[\/\\]/);
                return parts[parts.length - 1];
            },
            get_stem(path) {
                const base = this.get_name(path);
                return base ? base.replace(/\.[^.]+$/, '').toLowerCase() : '';
            },
            reconcileDisplayedVideoPaths(rawList) {
                if (!Array.isArray(rawList) || rawList.length === 0) return [];
                const cached = (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getCachedMedia === 'function')
                    ? (window.dataService.getCachedMedia('clip') || [])
                    : [];
                const mp4ByDirAndStem = new Map();
                const mp4ByStem = new Map();
                for (const p of [...(this.files || []), ...cached, ...rawList]) {
                    if (!p) continue;
                    const norm = String(p).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                    if (norm.toLowerCase().endsWith('.mp4')) {
                        const stem = this.get_stem(norm);
                        const dir = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')).toLowerCase() : '';
                        if (stem) {
                            mp4ByDirAndStem.set(`${dir}/${stem}`, norm);
                            if (!mp4ByStem.has(stem)) mp4ByStem.set(stem, norm);
                        }
                    }
                }
                const out = [];
                const seen = new Set();
                for (const item of rawList) {
                    if (!item) continue;
                    const norm = String(item).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                    let resolved = item;
                    if (norm.toLowerCase().endsWith('.webm')) {
                        const stem = this.get_stem(norm);
                        const dir = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')).toLowerCase() : '';
                        const replacement = mp4ByDirAndStem.get(`${dir}/${stem}`) || mp4ByStem.get(stem);
                        if (replacement) {
                            resolved = replacement;
                        }
                    }
                    const key = String(resolved).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                    if (!seen.has(key)) {
                        seen.add(key);
                        out.push(resolved);
                    }
                }
                return out;
            },
            get_png(path) {
                if (!path) return '';
                const rel = computeThumbnailRelPath(path);
                if (typeof window !== 'undefined' && window.electronAPI) {
                    const encoded = rel.split('/').map(seg => {
                        try { return encodeURIComponent(decodeURIComponent(seg)); } catch (_) { return encodeURIComponent(seg); }
                    }).join('/');
                    return 'media://local/' + encoded;
                }
                return rel;
            },
            async update_files(target, preserveViewModes = false) {
                if (!preserveViewModes) {
                    this.isSearching = false;
                    this.isViewingFavorites = false;
                }
                this.dir = target || 'files/clips';
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('dir', this.dir);
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.buildPage === 'function') {
                    try {
                        const page = await window.dataService.buildPage(this.dir);
                        const hasElectronBuildPage = Boolean(typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.buildPage === 'function');
                        if (page && (Array.isArray(page.files) || Array.isArray(page.dirs))) {
                            if (hasElectronBuildPage || page.files.length > 0 || page.dirs.length > 0) {
                                this.files = [...(page.files || [])];
                                this.dirs = [...(page.dirs || [])];
                                if (!preserveViewModes) this.clearSelection();
                                return;
                            }
                        }
                    } catch (e) {
                        console.warn('file_browser: DataService.buildPage fallback:', e);
                    }
                    const isRoot = !this.dir || this.dir === this.ROOT_PATH || this.dir === 'files/clips' || this.dir === 'files';
                    if (isRoot) {
                        const fresh = typeof window.dataService.getMedia === 'function'
                            ? await window.dataService.getMedia('clip')
                            : window.dataService.getCachedMedia('clip');
                        if (fresh && fresh.length >= 0) {
                            this.files = [...fresh];
                            this.dirs = [];
                            if (!preserveViewModes) this.clearSelection();
                            return;
                        }
                    }
                }
                const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
                if (bridge && typeof bridge.send === 'function') {
                    const msg = JSON.stringify({ arg: 'FCHANGE', path: target });
                    bridge.send(msg);
                }
            },
            navigateTo(target, addToHistory = true) {
                this.clearSelection();
                this.renderLimit = 80;
                if (target === this.dir && !this.isSearching && !this.isViewingFavorites) return;

                this.isSearching = false;
                this.isViewingFavorites = false;

                if (addToHistory) {
                    this.backStack.push(this.dir);
                    this.forwardStack = [];
                }

                this.dir = target;
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem('dir', target);
                }
                this.update_files(target);
            },
            open(target) {
                this.navigateTo(target);
            },
            home() {
                if (this.isSearching || this.isViewingFavorites) {
                    this.clearSearch();
                } else {
                    this.navigateTo(this.ROOT_PATH);
                }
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
                if (this.editablePath && this.editablePath !== this.dir) {
                    if (this.editablePath.startsWith('files')) {
                        this.navigateTo(this.editablePath);
                    }
                }
            },
            cancelEditingPath() {
                this.isEditingPath = false;
            },
            handleKeydown(e) {
                if (e.defaultPrevented) return;
                if (this.$el && ((this.$el.classList && this.$el.classList.contains('is-hidden')) || this.$el.offsetParent === null)) {
                    return;
                }
                if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
                    if (e.key === 'Escape') {
                        e.target.blur();
                        this.tagSuggestionsOpen = false;
                    }
                    return;
                }

                if (e.key === 'Escape') {
                    if (this.plContextMenu.visible) {
                        this.closePlaylistContextMenu();
                        return;
                    } else if (this.batchPopoverMode) {
                        this.batchPopoverMode = null;
                        return;
                    } else if (this.selectedItems && this.selectedItems.length > 0) {
                        this.clearMultiSelection();
                        return;
                    } else if (this.isSettingsOpen) {
                        this.closeSettings();
                        return;
                    } else if (this.selectedFile) {
                        this.clearSelection();
                        return;
                    } else if (this.searchQuery || this.isSearching) {
                        this.clearSearch();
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

                const dirsList = this.displayedDirs || [];
                const filesList = this.displayedFiles || [];
                const totalItems = dirsList.length + filesList.length;

                if (e.altKey && e.key === 'ArrowLeft') {
                    e.preventDefault();
                    this.back();
                    return;
                } else if (e.altKey && e.key === 'ArrowRight') {
                    e.preventDefault();
                    this.forward();
                    return;
                } else if (e.altKey && e.key === 'ArrowUp') {
                    e.preventDefault();
                    this.up();
                    return;
                } else if (e.key === 'Backspace') {
                    e.preventDefault();
                    this.back();
                    return;
                }

                // Universal Grid Keyboard Navigation
                if (totalItems > 0) {
                    const cols = this.getGridColumnsCount();
                    if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.min(totalItems - 1, this.keyboardFocusedIndex + 1);
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.max(0, this.keyboardFocusedIndex - 1);
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.min(totalItems - 1, this.keyboardFocusedIndex + cols);
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.max(0, this.keyboardFocusedIndex - cols);
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'Home') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = 0;
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'End') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = totalItems - 1;
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'PageDown') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = Math.min(totalItems - 1, (this.keyboardFocusedIndex < 0 ? 0 : this.keyboardFocusedIndex) + (cols * 3));
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'PageUp') {
                        e.preventDefault();
                        this.keyboardFocusedIndex = Math.max(0, (this.keyboardFocusedIndex < 0 ? 0 : this.keyboardFocusedIndex) - (cols * 3));
                        this.scrollFocusedItemIntoView();
                    } else if (e.key === 'Enter') {
                        if (this.keyboardFocusedIndex >= 0 && this.keyboardFocusedIndex < totalItems) {
                            e.preventDefault();
                            if (this.keyboardFocusedIndex < dirsList.length) {
                                this.open(dirsList[this.keyboardFocusedIndex]);
                            } else {
                                const fIdx = this.keyboardFocusedIndex - dirsList.length;
                                this.openVideo(filesList[fIdx]);
                            }
                        }
                    } else if (e.key === ' ') {
                        if (this.keyboardFocusedIndex >= dirsList.length && this.keyboardFocusedIndex < totalItems) {
                            e.preventDefault();
                            const fIdx = this.keyboardFocusedIndex - dirsList.length;
                            this.selectFile(filesList[fIdx]);
                        }
                    } else if (e.key === 'Escape') {
                        if (this.plContextMenu.visible) {
                            this.closePlaylistContextMenu();
                        } else if (this.selectedFile) {
                            this.clearSelection();
                        } else if (this.searchQuery) {
                            this.clearSearch();
                        }
                    }
                }
            },

            // --- Enhanced Search (Filename & Tags) - Live Reactive Filtering ---
            getTagsForFile(file) {
                if (!file || !this.fileTagsMap) return [];
                const norm = String(file).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                const base = this.get_name(file);
                const baseLower = base ? base.toLowerCase() : '';
                const stem = this.get_stem(file);
                const combined = new Set();
                const addFrom = (key) => {
                    const arr = key ? this.fileTagsMap[key] : null;
                    if (Array.isArray(arr)) {
                        for (const t of arr) {
                            if (t) combined.add(String(t).toLowerCase());
                        }
                    }
                };
                addFrom(file);
                addFrom(norm);
                addFrom(base);
                addFrom(baseLower);
                addFrom(stem);
                if (stem) {
                    addFrom(stem + '.mp4');
                    addFrom(stem + '.webm');
                }
                if (this.selectedFile === file && Array.isArray(this.selectedFileTags)) {
                    for (const t of this.selectedFileTags) {
                        if (t) combined.add(String(t).toLowerCase());
                    }
                }
                return Array.from(combined);
            },
            getKnownTagsForFile(file) {
                return this.getTagsForFile(file);
            },
            mergeIntoFileTagsMap(filePath, tagsArr) {
                if (!filePath || !Array.isArray(tagsArr) || tagsArr.length === 0) return;
                const cleanTags = tagsArr.map(t => (typeof t === 'object' && t !== null ? String(t.name || '') : String(t || '')).trim().toLowerCase()).filter(Boolean);
                if (cleanTags.length === 0) return;
                const norm = String(filePath).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                const base = this.get_name(norm);
                const baseLower = base ? base.toLowerCase() : '';
                const stem = this.get_stem(norm);
                const nextMap = { ...(this.fileTagsMap || {}) };
                const mergeKey = (k) => {
                    if (!k) return;
                    const existing = Array.isArray(nextMap[k]) ? nextMap[k] : [];
                    nextMap[k] = Array.from(new Set([...existing, ...cleanTags]));
                };
                mergeKey(filePath);
                mergeKey(norm);
                mergeKey(base);
                mergeKey(baseLower);
                mergeKey(stem);
                if (stem) {
                    mergeKey(stem + '.mp4');
                    mergeKey(stem + '.webm');
                }
                this.fileTagsMap = nextMap;
            },
            async loadAllFileTags() {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllMediaTagsMap === 'function') {
                    try {
                        const map = await window.dataService.getAllMediaTagsMap('clip');
                        if (map && typeof map === 'object') {
                            const nextMap = { ...(this.fileTagsMap || {}) };
                            for (const [k, v] of Object.entries(map)) {
                                const arr = Array.isArray(v) ? v : String(v || '').split(',');
                                const clean = arr.map(t => String(t || '').trim().toLowerCase()).filter(Boolean);
                                if (clean.length > 0) {
                                    nextMap[k] = nextMap[k] ? Array.from(new Set([...nextMap[k], ...clean])) : clean;
                                }
                            }
                            this.fileTagsMap = nextMap;
                        }
                    } catch (e) {}
                }
            },
            onSearchChange() {
                this.clearSelection();
                this.renderLimit = 80;
                const q = (this.searchQuery || '').trim().toLowerCase();
                this.isSearching = Boolean(q);
                this.keyboardFocusedIndex = -1;
                if ((this.$refs && this.$refs.videoGridContainer)) {
                    (this.$refs && this.$refs.videoGridContainer).scrollTop = 0;
                }
                if (this._searchDebounceTimer) {
                    clearTimeout(this._searchDebounceTimer);
                    this._searchDebounceTimer = null;
                }
                if (!q) {
                    this._searchRequestToken = (this._searchRequestToken || 0) + 1;
                    this.searchMatchedFiles = [];
                    return;
                }
                this._searchDebounceTimer = setTimeout(() => {
                    this._searchDebounceTimer = null;
                    this._executeSearch(q);
                }, 180);
            },
            async _executeSearch(queryLower = null) {
                const q = queryLower !== null ? queryLower : (this.searchQuery || '').trim().toLowerCase();
                const reqToken = (this._searchRequestToken || 0) + 1;
                this._searchRequestToken = reqToken;
                if (!q) {
                    this.searchMatchedFiles = [];
                    return;
                }
                if (typeof window !== 'undefined' && window.dataService) {
                    const terms = q.split(/\s+/).filter(Boolean).map(t => t.replace(/^#/, ''));
                    const matched = new Set();
                    try {
                        if (this.searchMode !== 'filename' && typeof window.dataService.fetchByTags === 'function') {
                            const matchingTags = new Set(terms);
                            for (const avail of (this.availableTags || [])) {
                                const lowAvail = String(avail).toLowerCase();
                                if (terms.some(t => lowAvail.includes(t))) {
                                    matchingTags.add(lowAvail);
                                }
                            }
                            if (matchingTags.size > 0) {
                                const res = await window.dataService.fetchByTags(Array.from(matchingTags), false);
                                if (this._searchRequestToken !== reqToken) return;
                                const files = Array.isArray(res) ? res : [
                                    ...(res?.files || []),
                                    ...(res?.clips || [])
                                ];
                                for (const f of files) {
                                    if (!/\.(jpg|jpeg|png|gif|webp|bmp|svg|mp3|wav|ogg|m4a|aac|flac)$/i.test(f)) {
                                        matched.add(f);
                                    }
                                }
                            }
                        }
                        if (typeof window.dataService.searchMedia === 'function') {
                            const res = await window.dataService.searchMedia(q, this.searchMode);
                            if (this._searchRequestToken !== reqToken) return;
                            const files = Array.isArray(res) ? res : (res?.files || []);
                            for (const f of files) {
                                if (!/\.(jpg|jpeg|png|gif|webp|bmp|svg|mp3|wav|ogg|m4a|aac|flac)$/i.test(f)) {
                                    matched.add(f);
                                }
                            }
                        }
                    } catch (e) {}
                    if (this._searchRequestToken === reqToken && (this.searchQuery || '').trim().toLowerCase() === q) {
                        this.searchMatchedFiles = Array.from(matched);
                    }
                }
            },
            performSearch() {
                if (this._searchDebounceTimer) {
                    clearTimeout(this._searchDebounceTimer);
                    this._searchDebounceTimer = null;
                }
                const q = (this.searchQuery || '').trim().toLowerCase();
                this.isSearching = Boolean(q);
                return this._executeSearch(q);
            },
            fetch_tags() {
                return this.performSearch();
            },
            clearSearch() {
                if (this._searchDebounceTimer) {
                    clearTimeout(this._searchDebounceTimer);
                    this._searchDebounceTimer = null;
                }
                this._searchRequestToken = (this._searchRequestToken || 0) + 1;
                this.isSearching = false;
                this.searchQuery = '';
                this.searchMatchedFiles = [];
                this.clearSelection();
            },

            // --- Sorting Controls ---
            onSortChange() {
                this.renderLimit = 80;
                const val = this.sortSelection;
                this.userChangedSortInPlaylist = (val !== 'playlist_order');
                if (val === 'playlist_order') {
                    return;
                } else if (val === 'name_asc') {
                    this.sortBy = 'name';
                    this.sortOrder = 'asc';
                } else if (val === 'name_desc') {
                    this.sortBy = 'name';
                    this.sortOrder = 'desc';
                } else if (val === 'views_desc') {
                    this.sortBy = 'views';
                    this.sortOrder = 'desc';
                } else if (val === 'views_asc') {
                    this.sortBy = 'views';
                    this.sortOrder = 'asc';
                }
            },
            toggleSortOrder() {
                this.sortOrder = this.sortOrder === 'asc' ? 'desc' : 'asc';
                this.sortSelection = `${this.sortBy}_${this.sortOrder}`;
            },
            async loadAllViewCounts() {
                if (typeof window !== 'undefined' && window.dataService) {
                    if (typeof window.dataService.getAllViewCounts === 'function') {
                        try {
                            const map = await window.dataService.getAllViewCounts();
                            if (map && typeof map === 'object') {
                                this.viewCounts = map;
                            }
                        } catch (e) {}
                    }
                    if (typeof window.dataService.getAllDurations === 'function') {
                        try {
                            const dMap = await window.dataService.getAllDurations();
                            if (dMap && typeof dMap === 'object') {
                                this.fileDurationsMap = dMap;
                            }
                        } catch (e) {}
                    }
                }
            },
            getFileViewCount(file) {
                if (!file) return 0;
                const base = this.get_name(file);
                if (this.viewCounts[file] !== undefined) return this.viewCounts[file];
                if (this.viewCounts[base] !== undefined) return this.viewCounts[base];
                if (this.selectedFile === file) return this.selectedFileViewCount || 0;
                return 0;
            },

            // --- Dedicated Settings & Themes ---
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

            normalizeFavKey(file) {
                if (!file) return '';
                return String(file).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
            },
            // --- Dedicated Favorites ---
            async loadFavorites() {
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.fetchByTags === 'function') {
                    try {
                        const res = await window.dataService.fetchByTags(['favorited']);
                        const files = (Array.isArray(res) ? res : (res.files || [])).filter(
                            f => !/\.(jpg|jpeg|png|gif|webp|bmp|svg|mp3|wav|ogg|m4a|aac|flac)$/i.test(f)
                        );
                        const map = {};
                        const nextTagsMap = { ...(this.fileTagsMap || {}) };
                        const addFavTag = (k) => {
                            if (!k) return;
                            const existing = Array.isArray(nextTagsMap[k]) ? nextTagsMap[k] : [];
                            if (!existing.includes('favorited')) nextTagsMap[k] = [...existing, 'favorited'];
                        };
                        files.forEach(f => {
                            const norm = this.normalizeFavKey(f);
                            map[norm] = true;
                            map[f] = true;
                            addFavTag(f);
                            addFavTag(norm);
                        });
                        this.fileTagsMap = nextTagsMap;
                        this.favoriteFilesList = files;
                        this.favoriteFilesMap = map;
                    } catch (e) {}
                }
            },
            isFileFavorited(file) {
                if (!file) return false;
                const norm = this.normalizeFavKey(file);
                if (this.favoriteFilesMap[norm] || this.favoriteFilesMap[file]) return true;
                if (this.selectedFile === file && this.selectedFileTags.includes('favorited')) return true;
                return false;
            },
            async toggleFavorite(file) {
                if (!file) return;
                const isFav = this.isFileFavorited(file);
                const norm = this.normalizeFavKey(file);
                const newMap = { ...this.favoriteFilesMap };

                if (isFav) {
                    delete newMap[file];
                    delete newMap[norm];
                    this.favoriteFilesMap = newMap;
                    this.favoriteFilesList = (this.favoriteFilesList || []).filter(f => this.normalizeFavKey(f) !== norm);
                    if (this.selectedFile === file) {
                        this.selectedFileTags = this.selectedFileTags.filter(t => t !== 'favorited');
                    }
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                        await window.dataService.removeTag(file, 'favorited');
                    }
                } else {
                    newMap[file] = true;
                    newMap[norm] = true;
                    this.favoriteFilesMap = newMap;
                    if (!(this.favoriteFilesList || []).includes(file)) {
                        this.favoriteFilesList = [...(this.favoriteFilesList || []), file];
                    }
                    this.mergeIntoFileTagsMap(file, ['favorited']);
                    if (this.selectedFile === file) {
                        if (!this.selectedFileTags.includes('favorited')) {
                            this.selectedFileTags.push('favorited');
                        }
                    }
                    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                        await window.dataService.setTag(file, 'favorited');
                    }
                }
            },
            async toggleFavoritesFilter() {
                this.isViewingFavorites = !this.isViewingFavorites;
                if (this.isViewingFavorites) {
                    this.selectedPlaylistId = 'favorites';
                    await this.loadFavorites();
                } else if (this.selectedPlaylistId === 'favorites') {
                    this.selectedPlaylistId = null;
                }
                this.clearSelection();
            },

            // --- File Selection & Tags ---
            async selectFile(file) {
                if (this.selectedFile === file) {
                    this.clearSelection();
                    return;
                }
                this.selectedFile = file;
                this.selectedFileTags = [];
                this.selectedFileViewCount = this.getFileViewCount(file);
                this.newTag = '';
                this.isLoadingTags = true;

                if (typeof window !== 'undefined' && window.dataService) {
                    try {
                        if (typeof window.dataService.getTags === 'function') {
                            const tags = (await window.dataService.getTags(file)) || [];
                            this.selectedFileTags = tags;
                            this.mergeIntoFileTagsMap(file, tags);
                            this.isLoadingTags = false;
                            if (tags.includes('favorited')) {
                                this.favoriteFilesMap = {
                                    ...this.favoriteFilesMap,
                                    [file]: true,
                                    [this.get_name(file)]: true
                                };
                            }
                        }
                        if (typeof window.dataService.getViewCount === 'function') {
                            const count = (await window.dataService.getViewCount(file)) || 0;
                            this.selectedFileViewCount = count;
                            this.viewCounts = {
                                ...this.viewCounts,
                                [file]: count,
                                [this.get_name(file)]: count
                            };
                        }
                        return;
                    } catch (e) {}
                }
                const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
                if (bridge && typeof bridge.send === 'function') {
                    bridge.send(JSON.stringify({ arg: 'F_TAGS', path: file }));
                    bridge.send(JSON.stringify({ arg: 'VIEW_COUNT', path: file }));
                }
            },
            clearSelection() {
                this.selectedFile = null;
                this.selectedFileTags = [];
                this.selectedFileViewCount = 0;
                this.newTag = '';
                this.isLoadingTags = false;
            },
            togglePlaylistSidebar() {
                this.isPlaylistSidebarCollapsed = !this.isPlaylistSidebarCollapsed;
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
            },
            async createVideoPlaylist(nameArg) {
                const name = (typeof nameArg === 'string' && nameArg.trim()) ? nameArg.trim() : (this.newPlaylistName || '').trim();
                if (!name) return;
                const newPl = {
                    id: 'vpl_' + Date.now(),
                    name: name,
                    videos: []
                };
                this.video_playlists.push(newPl);
                this.selectedPlaylistId = newPl.id;
                this.isViewingFavorites = false;
                this.newPlaylistName = '';
                this.showCreatePlaylistForm = false;
                await this.saveVideoPlaylists();
            },
            async createSmartPlaylist(name, query = '', ruleOverrides = {}) {
                const cleanName = String(name || '').trim();
                if (!cleanName) return null;
                const newPl = {
                    id: 'vspl_' + Date.now(),
                    name: cleanName,
                    is_smart: true,
                    rule: {
                        query: String(query || '').trim(),
                        ...(ruleOverrides && typeof ruleOverrides === 'object' ? ruleOverrides : {})
                    },
                    videos: []
                };
                this.video_playlists.push(newPl);
                this.selectedPlaylistId = newPl.id;
                this.isViewingFavorites = false;
                await this.saveVideoPlaylists();
                return newPl;
            },
            async deleteVideoPlaylist(id) {
                this.video_playlists = this.video_playlists.filter(p => p.id !== id);
                if (this.selectedPlaylistId === id) {
                    this.selectedPlaylistId = null;
                }
                await this.saveVideoPlaylists();
            },
            async addVideoToPlaylist(playlistId, filePath) {
                const pl = this.video_playlists.find(p => p.id === playlistId);
                if (!pl) return;
                if (!Array.isArray(pl.videos)) pl.videos = [];
                if (!pl.videos.includes(filePath)) {
                    pl.videos.push(filePath);
                    await this.saveVideoPlaylists();
                }
                this.showPlaylistDropdownFor = null;
            },
            async removeVideoFromPlaylist(playlistId, filePath) {
                const pl = this.video_playlists.find(p => p.id === playlistId);
                if (!pl || !Array.isArray(pl.videos)) return;
                pl.videos = pl.videos.filter(v => v !== filePath);
                await this.saveVideoPlaylists();
            },
            togglePlaylistDropdown(filePath) {
                this.showPlaylistDropdownFor = this.showPlaylistDropdownFor === filePath ? null : filePath;
            },
            playPlaylist(playlistId, shuffle = false) {
                let items = [];
                let name = 'Playlist';
                let metaPlaylist = null;
                if (playlistId === 'favorites' || (this.isViewingFavorites && !playlistId)) {
                    items = [...(this.favoritedFiles || [])];
                    name = 'Favorites';
                } else {
                    const pl = (this.allPlaylistsForSidebar || []).find(p => p.id === playlistId);
                    if (!pl) return;
                    if (pl.is_meta) {
                        items = this.flattenMetaPlaylist(pl, this.allPlaylistsForSidebar);
                        name = pl.name || 'Meta Playlist';
                        metaPlaylist = JSON.parse(JSON.stringify(pl));
                    } else if (pl.is_smart) {
                        items = evaluateSmartPlaylist(this.allVideoPool, pl.rule || {}, this.smartPlaylistContext);
                        name = pl.name || 'Smart Playlist';
                    } else if (Array.isArray(pl.videos)) {
                        items = [...pl.videos];
                        name = pl.name || 'Playlist';
                    }
                }
                if (items.length === 0) return;
                if (shuffle) {
                    for (let i = items.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [items[i], items[j]] = [items[j], items[i]];
                    }
                }
                const playerPlaylistsSnapshot = this.allPlaylistsForSidebar.map(p => {
                    if (p && p.is_smart) {
                        return {
                            ...p,
                            videos: resolvePlaylistItems(p, this.allPlaylistsForSidebar, this.smartPlaylistContext)
                        };
                    }
                    return p;
                });
                this.captureGridScroll();
                this.$emit('open-video', ['video_player', {
                    playlist: items,
                    index: 0,
                    name,
                    shuffle,
                    metaPlaylist,
                    allPlaylists: JSON.parse(JSON.stringify(playerPlaylistsSnapshot))
                }]);
            },
            handleGridScroll(e) {
                if (e && e.target && typeof e.target.scrollTop === 'number') {
                    const el = e.target;
                    this._savedGridScrollTop = el.scrollTop;
                    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 500) {
                        this.loadMoreFiles();
                    }
                }
            },
            loadMoreFiles() {
                if (this.hasMoreFiles) {
                    this.renderLimit = Math.min(this.renderLimit + 60, this.displayedFiles.length);
                }
            },
            captureGridScroll() {
                const gridEl = (this.$refs && this.$refs.videoGridContainer) || (typeof document !== 'undefined' ? document.getElementById('grid') : null);
                if (gridEl && typeof gridEl.scrollTop === 'number') {
                    this._savedGridScrollTop = gridEl.scrollTop;
                }
            },
            restoreGridScroll() {
                const saved = this._savedGridScrollTop || 0;
                const apply = () => {
                    const gridEl = (this.$refs && this.$refs.videoGridContainer) || (typeof document !== 'undefined' ? document.getElementById('grid') : null);
                    if (gridEl) {
                        gridEl.scrollTop = saved;
                    }
                };
                this.$nextTick(() => {
                    apply();
                    if (typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(() => apply());
                    }
                    setTimeout(() => apply(), 30);
                });
            },
            leaveVideoBrowser() {
                this.clearSelection();
                this.isPlaylistSidebarCollapsed = true;
            },
            async openVideo(file) {
                if (!file) return;
                this.leaveVideoBrowser();
                this.captureGridScroll();
                // View count is incremented once by video_player when playback starts,
                // which broadcasts hypnostation-view-count-updated back to file_browser.
                this.$emit('open-video', ['video_player', file]);
            },
            // ==================== TAG AUTOCOMPLETE & TOKEN CHIPS ====================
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
                const tagSet = new Set(['favorited', 'ambient', 'focus', 'fast', 'slow', 'nature', 'abstract', 'loop']);
                if (this.allMediaTagsMap) {
                    Object.values(this.allMediaTagsMap).forEach(arr => {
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
                if (!this.selectedFileTags.includes(tag)) {
                    this.selectedFileTags.push(tag);
                    if (!this.availableTags.includes(tag)) {
                        this.availableTags.push(tag);
                    }
                    const file = this.selectedFile;
                    if (file) {
                        this.mergeIntoFileTagsMap(file, [tag]);
                        if (tag === 'favorited') {
                            this.favoriteFilesMap = { ...this.favoriteFilesMap, [file]: true, [this.get_name(file)]: true };
                        }
                        if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                            try { await window.dataService.setTag(file, tag); } catch(e) {}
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

            // ==================== UNIVERSAL KEYBOARD NAVIGATION ====================
            scrollFocusedItemIntoView() {
                this.$nextTick(() => {
                    const el = document.querySelector('.filesystem_selectable.keyboard-focused, .playlist-track-row.keyboard-focused');
                    if (el && typeof el.scrollIntoView === 'function') {
                        el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
                    }
                });
            },
            getGridColumnsCount() {
                const gridEl = document.getElementById('grid');
                if (!gridEl) return 4;
                const gridWidth = gridEl.clientWidth || window.innerWidth;
                const cardWidth = Math.max(120, this.cardScale || 160);
                return Math.max(1, Math.floor(gridWidth / cardWidth));
            },

            selectPlaylist(plId, isFav = false) {
                this.renderLimit = 80;
                const currentKey = this.isViewingFavorites ? 'favorites' : this.selectedPlaylistId;
                const nextKey = isFav ? 'favorites' : plId;
                if (currentKey !== nextKey) {
                    this.clearSelection();
                }
                this.isViewingFavorites = Boolean(isFav);
                this.selectedPlaylistId = isFav ? 'favorites' : plId;
                if (plId && plId !== 'favorites') {
                    this.userChangedSortInPlaylist = false;
                    this.sortSelection = 'playlist_order';
                } else if (this.sortSelection === 'playlist_order') {
                    this.sortSelection = 'name_asc';
                    this.sortBy = 'name';
                    this.sortOrder = 'asc';
                }
            },
            // ==================== PLAYLIST DRAG & DROP SEQUENCE REORDERING ====================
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
                const dropPos = this.dragOverPlPosition;
                const displayed = this.displayedFiles || [];
                const movedItem = displayed[srcIdx];
                const targetItem = displayed[targetIdx];
                this.draggedPlMediaIndex = null;
                this.dragOverPlMediaIndex = null;
                this.dragOverPlPosition = null;
                await this.onPlaylistReorder({
                    fromIndex: srcIdx,
                    toIndex: targetIdx,
                    position: dropPos,
                    movedItem,
                    targetItem
                });
            },
            async onPlaylistReorder({ fromIndex, toIndex, position, movedItem, targetItem }) {
                if (!this.currentPlaylist || this.currentPlaylist.is_meta) return;
                if (fromIndex === toIndex) return;
                this.userChangedSortInPlaylist = false;
                if (this.sortSelection !== 'playlist_order') {
                    this.sortSelection = 'playlist_order';
                }
                const vids = Array.isArray(this.currentPlaylist.videos) ? [...this.currentPlaylist.videos] : [];
                let actualSrcIdx = movedItem ? vids.indexOf(movedItem) : fromIndex;
                if (actualSrcIdx === -1) actualSrcIdx = fromIndex;
                if (actualSrcIdx < 0 || actualSrcIdx >= vids.length) return;
                const [moved] = vids.splice(actualSrcIdx, 1);

                let insertAt = toIndex;
                if (targetItem) {
                    const targetNowIdx = vids.indexOf(targetItem);
                    if (targetNowIdx !== -1) {
                        insertAt = position === 'below' ? targetNowIdx + 1 : targetNowIdx;
                    }
                } else if (position === 'below' && fromIndex > toIndex) {
                    insertAt = toIndex + 1;
                } else if (position === 'above' && fromIndex < toIndex) {
                    insertAt = toIndex - 1;
                }
                insertAt = Math.max(0, Math.min(vids.length, insertAt));
                vids.splice(insertAt, 0, moved);
                this.currentPlaylist.videos = [...vids];
                this.video_playlists = [...this.video_playlists];
                await this.saveVideoPlaylists(this.video_playlists);
            },
            onPlMediaDragEnd() {
                this.draggedPlMediaIndex = null;
                this.dragOverPlMediaIndex = null;
                this.dragOverPlPosition = null;
            },

            // Meta sequence drag & drop
            onMetaDragStart(e, idx) {
                this.draggedMetaIndex = idx;
                if (e.dataTransfer) {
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
                await this.saveVideoPlaylists(this.video_playlists);
            },
            onMetaDragEnd() {
                this.draggedMetaIndex = null;
                this.dragOverMetaIndex = null;
                this.dragOverMetaPosition = null;
            },

            // ==================== META PLAYLIST RUNTIME & ITEM SUMMARIES ====================
            getMetaPlaylistSummary(metaPl) {
                if (!metaPl || !Array.isArray(metaPl.items)) return { childCount: 0, totalItems: 0, runtime: '0m', text: '0 playlists • 0 clips' };
                let totalItems = 0;
                let childPlaylistsCount = 0;
                metaPl.items.forEach(it => {
                    if (it.type === 'playlist') {
                        childPlaylistsCount++;
                        const child = findPlaylistById(it.playlistId, this.allPlaylistsForSidebar, 'video');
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
                const estimatedSecs = totalItems * 30; // average 30s per video clip
                const mins = Math.floor(estimatedSecs / 60);
                const hours = Math.floor(mins / 60);
                const remMins = mins % 60;
                const runtime = hours > 0 ? `${hours}h ${remMins}m` : `~${mins}m`;
                return {
                    childCount: childPlaylistsCount,
                    totalItems,
                    runtime,
                    text: `${childPlaylistsCount} playlist${childPlaylistsCount === 1 ? '' : 's'} • ${totalItems} clip${totalItems === 1 ? '' : 's'} • ${runtime}`
                };
            },

            // ==================== UNIFIED APPLICATION & FILESYSTEM CONTEXT MENU ====================
            isItemMultiSelected(file) {
                return this.selectedItemsSet.has(file);
            },
            handleCardClick(file, index, event) {
                const list = this.displayedFiles || [];
                if (event && event.shiftKey) {
                    const anchor = this.lastSelectedIndex >= 0 ? this.lastSelectedIndex : 0;
                    const start = Math.min(anchor, index);
                    const end = Math.max(anchor, index);
                    const rangeFiles = list.slice(start, end + 1).filter(Boolean);
                    const merged = (event.ctrlKey || event.metaKey)
                        ? Array.from(new Set([...(this.selectedItems || []), ...rangeFiles]))
                        : rangeFiles;
                    this.selectedItems = merged;
                    this.lastSelectedIndex = index;
                    return;
                }
                if (event && (event.ctrlKey || event.metaKey)) {
                    const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
                    if (this.selectedFile && cur.length === 0 && this.selectedFile !== file) {
                        cur.push(this.selectedFile);
                    }
                    const existingIdx = cur.indexOf(file);
                    if (existingIdx !== -1) {
                        cur.splice(existingIdx, 1);
                    } else {
                        cur.push(file);
                    }
                    this.selectedItems = cur;
                    this.lastSelectedIndex = index;
                    return;
                }
                this.selectedItems = [];
                this.batchPopoverMode = null;
                this.lastSelectedIndex = index;
                this.selectFile(file);
            },
            toggleItemMultiSelect(payload) {
                const file = payload && (payload.file || payload.item);
                if (!file) return;
                const list = this.displayedFiles || [];
                const idx = payload.index !== undefined ? payload.index : list.indexOf(file);
                if (payload.event && payload.event.shiftKey && idx !== -1) {
                    this.handleCardClick(file, idx, payload.event);
                    return;
                }
                const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
                const existingIdx = cur.indexOf(file);
                if (existingIdx !== -1) {
                    cur.splice(existingIdx, 1);
                } else {
                    cur.push(file);
                }
                this.selectedItems = cur;
                if (idx !== -1) this.lastSelectedIndex = idx;
            },
            selectAllVisibleItems() {
                this.selectedItems = [...(this.displayedFiles || [])];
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
                const allFav = targets.every(f => this.isFileFavorited(f));
                for (const f of targets) {
                    const isFav = this.isFileFavorited(f);
                    if (allFav && isFav) {
                        await this.toggleFavorite(f);
                    } else if (!allFav && !isFav) {
                        await this.toggleFavorite(f);
                    }
                }
            },
            async applyBatchTag(explicitTag = null) {
                const raw = String(explicitTag !== null ? explicitTag : this.batchTagInput || '').trim().replace(/^#+/, '');
                if (!raw || !this.selectedItems || this.selectedItems.length === 0) return;
                const tagsToAdd = raw.split(/[,\s]+/).map(t => t.trim().replace(/^#+/, '')).filter(Boolean);
                for (const file of this.selectedItems) {
                    for (const tag of tagsToAdd) {
                        this.mergeIntoFileTagsMap(file, [...(this.getKnownTagsForFile(file) || []), tag]);
                        if (typeof window !== 'undefined' && window.dataService) {
                            await window.dataService.setTag(file, tag);
                        }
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
                    await window.dataService.moveItem(file, targetDir);
                    if (this.selectedFile === file) {
                        this.clearSelection();
                    }
                }
                this.clearMultiSelection();
                await this.update_files(this.dir || 'files/clips', true);
                await this.loadVideoPlaylists();
            },
            async onBatchDeleteItems(files = null) {
                const list = Array.isArray(files) ? files : [...(this.selectedItems || [])];
                if (list.length === 0 || typeof window === 'undefined' || !window.dataService) return;
                for (const file of list) {
                    await window.dataService.deleteItem(file);
                    if (this.selectedFile === file) {
                        this.clearSelection();
                    }
                }
                this.clearMultiSelection();
                await this.update_files(this.dir || 'files/clips', true);
                await this.loadVideoPlaylists();
            },
            openPlaylistContextMenu(event, file) {
                if (!file) return;
                const x = event ? Math.min(window.innerWidth - 260, event.clientX || 100) : 100;
                const y = event ? Math.min(window.innerHeight - 380, event.clientY || 100) : 100;
                const isBatch = Array.isArray(this.selectedItems) && this.selectedItems.length > 1 && this.selectedItems.includes(file);
                this.plContextMenu = {
                    visible: true,
                    x,
                    y,
                    targetFile: file,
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
                const targetParent = parentDir || this.dir || 'files/clips';
                const res = await window.dataService.createFolder(targetParent, folderName);
                const createdPath = res && (res.newPath || res.folderPath);
                if (res && res.success && createdPath) {
                    if (!(this.dirs || []).includes(createdPath)) {
                        this.dirs = [...(this.dirs || []), createdPath];
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                }
            },
            onContextStartRenameFolder(folderPath) {
                if (!folderPath) return;
                this.renamingFolder = folderPath;
                this.renamingFolderValue = this.get_name(folderPath);
                this.$nextTick(() => {
                    const rawRef = this.$refs.folderRenameInputEl;
                    const input = Array.isArray(rawRef) ? rawRef[0] : rawRef;
                    if (input && typeof input.focus === 'function') {
                        input.focus();
                        if (typeof input.select === 'function') input.select();
                    }
                });
            },
            async commitFolderCardRename(folderPath) {
                if (this.renamingFolder !== folderPath) return;
                const trimmed = String(this.renamingFolderValue || '').trim();
                const oldName = this.get_name(folderPath);
                this.renamingFolder = null;
                this.renamingFolderValue = '';
                if (!trimmed || trimmed === oldName) return;
                await this.onContextRenameFolder({ folder: folderPath, newName: trimmed });
            },
            cancelFolderCardRename() {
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
                    this.files = (this.files || []).map(f => f.startsWith(prefix) ? newPrefix + f.slice(prefix.length) : f);
                    if (this.selectedFile && this.selectedFile.startsWith(prefix)) {
                        this.selectedFile = newPrefix + this.selectedFile.slice(prefix.length);
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadVideoPlaylists();
                }
            },
            async onContextMoveFolder({ folder, targetDir }) {
                if (!folder || !targetDir || typeof window === 'undefined' || !window.dataService) return;
                const res = await window.dataService.moveItem(folder, targetDir, true);
                if (res && res.success) {
                    this.dirs = (this.dirs || []).filter(d => d !== folder);
                    const prefix = folder.replace(/\/+$/, '') + '/';
                    if (this.selectedFile && this.selectedFile.startsWith(prefix)) {
                        this.clearSelection();
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadVideoPlaylists();
                }
            },
            async onContextDeleteFolder(folder) {
                if (!folder || typeof window === 'undefined' || !window.dataService) return;
                const res = await window.dataService.deleteItem(folder, true);
                if (res && res.success) {
                    this.dirs = (this.dirs || []).filter(d => d !== folder);
                    const prefix = folder.replace(/\/+$/, '') + '/';
                    if (this.selectedFile && this.selectedFile.startsWith(prefix)) {
                        this.clearSelection();
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadVideoPlaylists();
                }
            },
            
            onContextPlayOpen(file) {
                if (!file) return;
                this.openVideo(file);
            },
            async onContextShowDetails(file) {
                if (!file) return;
                if (this.selectedFile === file) return;
                await this.selectFile(file);
            },
            onContextStartRename(file) {
                if (!file) return;
                const base = this.get_name(file);
                const dot = base.lastIndexOf('.');
                this.renamingFile = file;
                this.renamingValue = dot > 0 ? base.slice(0, dot) : base;
            },
            async onCardSubmitRename({ file, newName }) {
                this.renamingFile = null;
                this.renamingValue = '';
                if (!file || !newName) return;
                await this.onContextRenameItem({ file, newName });
            },
            onCardCancelRename() {
                this.renamingFile = null;
                this.renamingValue = '';
            },
            async onContextRenameItem({ file, newName }) {
                if (!file || !newName || typeof window === 'undefined' || !window.dataService) return;
                const res = await window.dataService.renameItem(file, newName);
                if (res && res.success && res.newPath) {
                    const newPath = res.newPath;
                    const oldBase = this.get_name(file);
                    const newBase = this.get_name(newPath);

                    // 1. Update this.files in-place immediately so the card never disappears
                    this.files = (this.files || []).map(f => f === file ? newPath : f);
                    if (Array.isArray(this.searchMatchedFiles) && this.searchMatchedFiles.includes(file)) {
                        this.searchMatchedFiles = this.searchMatchedFiles.map(f => f === file ? newPath : f);
                    }
                    if (Array.isArray(this.favoriteFilesList) && this.favoriteFilesList.includes(file)) {
                        this.favoriteFilesList = this.favoriteFilesList.map(f => f === file ? newPath : f);
                    }

                    // 2. Preserve view counts, tags, and favorite state under the new path
                    const existingViews = this.getFileViewCount(file);
                    if (existingViews > 0) {
                        this.viewCounts = {
                            ...this.viewCounts,
                            [newPath]: existingViews,
                            [newBase]: existingViews
                        };
                    }
                    const existingTags = this.getTagsForFile(file);
                    if (existingTags && existingTags.length > 0) {
                        this.mergeIntoFileTagsMap(newPath, existingTags);
                    }
                    if (this.isFileFavorited(file)) {
                        const favMap = { ...this.favoriteFilesMap };
                        delete favMap[file];
                        delete favMap[oldBase];
                        favMap[newPath] = true;
                        favMap[newBase] = true;
                        this.favoriteFilesMap = favMap;
                    }
                    if (this.selectedFile === file) {
                        this.selectedFile = newPath;
                    }

                    // 3. Refresh directory and playlists from backend
                    await this.update_files(this.dir || 'files/clips', true);
                    if (!this.files.includes(newPath) && newPath.startsWith((this.dir || 'files/clips').replace(/\/+$/, '') + '/')) {
                        const relRest = newPath.slice(((this.dir || 'files/clips').replace(/\/+$/, '') + '/').length);
                        if (!relRest.includes('/')) {
                            this.files = [...this.files, newPath];
                        }
                    }
                    await this.loadVideoPlaylists();
                }
            },
            async onContextMoveItem({ file, targetDir }) {
                if (!file || !targetDir || typeof window === 'undefined' || !window.dataService) return;
                const res = await window.dataService.moveItem(file, targetDir);
                if (res && res.success) {
                    const curDir = String(this.dir || 'files/clips').replace(/\\/g, '/').replace(/\/+$/, '');
                    const destDir = String(res.targetDir || targetDir).replace(/\\/g, '/').replace(/\/+$/, '');
                    if (this.selectedFile === file) {
                        this.clearSelection();
                    }
                    if (destDir.toLowerCase() !== curDir.toLowerCase()) {
                        this.files = (this.files || []).filter(f => f !== file);
                        if (destDir.toLowerCase().startsWith(curDir.toLowerCase() + '/')) {
                            const subRel = destDir.slice(curDir.length + 1).split('/')[0];
                            const immediateChildDir = `${curDir}/${subRel}`;
                            if (subRel && !(this.dirs || []).includes(immediateChildDir)) {
                                this.dirs = [...(this.dirs || []), immediateChildDir];
                            }
                        }
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadVideoPlaylists();
                }
            },
            async onContextDeleteItem(file) {
                if (!file || typeof window === 'undefined' || !window.dataService) return;
                const res = await window.dataService.deleteItem(file);
                if (res && res.success) {
                    if (this.selectedFile === file) {
                        this.clearSelection();
                    }
                    await this.update_files(this.dir || 'files/clips', true);
                    await this.loadVideoPlaylists();
                }
            },
            openPlaylistToPlaylistMenu(event, sourcePlaylist) {
                if (!sourcePlaylist) return;
                const x = event ? Math.min(window.innerWidth - 240, event.clientX || 100) : 100;
                const y = event ? Math.min(window.innerHeight - 300, event.clientY || 100) : 100;
                this.plContextMenu = {
                    visible: true,
                    x,
                    y,
                    targetFile: null,
                    targetPlaylist: sourcePlaylist,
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
            async toggleFileInPlaylist(playlistId, target) {
                target = target || (this.plContextMenu && (this.plContextMenu.targetPlaylist || this.plContextMenu.targetFile));
                if (!playlistId || !target) return;
                const pl = (this.video_playlists || []).find(p => p.id === playlistId);
                if (!pl) return;

                // Case 1: Adding/removing a playlist A (target) into playlist B (pl)
                if (typeof target === 'object' && target.id) {
                    if (pl.id === target.id || pl.is_smart) return;
                    if (!Array.isArray(pl.items)) pl.items = [];
                    const existingIdx = pl.items.findIndex(it => it.type === 'playlist' && it.playlistId === target.id);
                    if (existingIdx !== -1) {
                        pl.items.splice(existingIdx, 1);
                    } else {
                        pl.items.push({
                            type: 'playlist',
                            playlistId: target.id,
                            name: target.name,
                            playMode: 'once',
                            loopCount: 1
                        });
                    }
                    pl.is_meta = pl.items.some(it => it.type === 'playlist');
                    await this.saveVideoPlaylists(this.video_playlists);
                    return;
                }

                // Case 2: Adding/removing one or more media files into playlist
                if (pl.is_meta || pl.is_smart) return;
                if (!Array.isArray(pl.videos)) pl.videos = [];
                if (Array.isArray(target)) {
                    for (const f of target) {
                        if (f && !pl.videos.includes(f)) {
                            pl.videos.push(f);
                        }
                    }
                } else {
                    const idx = pl.videos.indexOf(target);
                    if (idx !== -1) {
                        pl.videos.splice(idx, 1);
                    } else {
                        pl.videos.push(target);
                    }
                }
                await this.saveVideoPlaylists(this.video_playlists);
            },
            async createPlaylistAndAdd(target, explicitName = '') {
                const name = (String(explicitName || '') || this.plContextMenu.newPlaylistName || '').trim();
                if (!name) return;
                const isPlTarget = Boolean(target && typeof target === 'object' && target.id);
                const newPl = {
                    id: 'vpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                    name: name,
                    is_meta: isPlTarget,
                    videos: (!isPlTarget && target) ? (Array.isArray(target) ? [...target] : [target]) : [],
                    items: isPlTarget ? [{
                        type: 'playlist',
                        playlistId: target.id,
                        name: target.name,
                        playMode: 'once',
                        loopCount: 1
                    }] : [],
                    createdAt: new Date().toISOString()
                };
                this.video_playlists.push(newPl);
                await this.saveVideoPlaylists(this.video_playlists);
                this.plContextMenu.newPlaylistName = '';
                this.plContextMenu.showCreateInput = false;
            },
            isPlaylistContainingFile(playlistId, target) {
                if (!playlistId || !target) return false;
                const pl = (this.video_playlists || []).find(p => p.id === playlistId);
                if (!pl) return false;
                if (typeof target === 'object' && target.id) {
                    return Boolean(Array.isArray(pl.items) && pl.items.some(it => it.type === 'playlist' && it.playlistId === target.id));
                }
                return Boolean(Array.isArray(pl.videos) && pl.videos.includes(target));
            },

            async addTag() {
                if (!this.newTag || this.newTag.trim() === '') return;
                if (this.tagSuggestionsOpen && this.tagAutocompleteIndex >= 0 && this.tagSuggestions[this.tagAutocompleteIndex]) {
                    this.chooseTagSuggestion(this.tagSuggestions[this.tagAutocompleteIndex]);
                    return;
                }
                const tag = this.newTag.trim().toLowerCase().replace(/^#/, '');
                this.commitTagDirect(tag);
                this.newTag = '';
                this.tagSuggestionsOpen = false;
            },
            async removeTag(tag) {
                this.selectedFileTags = this.selectedFileTags.filter(t => t !== tag);
                const file = this.selectedFile;
                if (file && this.fileTagsMap) {
                    const norm = String(file).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
                    const base = this.get_name(norm);
                    const baseLower = base ? base.toLowerCase() : '';
                    const lowerTag = String(tag || '').toLowerCase();
                    const nextMap = { ...this.fileTagsMap };
                    for (const k of [file, norm, base, baseLower]) {
                        if (k && Array.isArray(nextMap[k])) {
                            nextMap[k] = nextMap[k].filter(t => String(t).toLowerCase() !== lowerTag);
                        }
                    }
                    this.fileTagsMap = nextMap;
                }
                if (tag === 'favorited') {
                    const newMap = { ...this.favoriteFilesMap };
                    delete newMap[file];
                    delete newMap[this.get_name(file)];
                    this.favoriteFilesMap = newMap;
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                    try {
                        await window.dataService.removeTag(file, tag);
                        return;
                    } catch (e) {}
                }
                const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
                if (bridge && typeof bridge.send === 'function') {
                    bridge.send(JSON.stringify({ arg: 'R_TAG', path: file, tag: tag }));
                }
            }
        },
        template: `
            <div class="file-browser-wrapper">
                <div class="control_bar_container">
                    <div class="control_bar">
                        <!-- Navigation Buttons -->
                        <div class="nav-buttons">
                            <img
                                src='src/svg/material-symbols_arrow-backward.svg'
                                alt="back"
                                @click='back'
                                :class="{ 'disabled': !canGoBack }"
                                title="Back (Alt+Left)"
                            >
                            <img
                                src='src/svg/material-symbols_arrow-forward.svg'
                                alt="forward"
                                @click='forward'
                                :class="{ 'disabled': !canGoForward }"
                                title="Forward (Alt+Right)"
                            >
                            <img
                                src='src/svg/mdi_arrow-up.svg'
                                alt='up'
                                @click='up'
                                :class="{ 'disabled': !canGoUp }"
                                title="Up (Alt+Up)"
                            >
                        </div>

                        <!-- Breadcrumb / Address Bar -->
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
                                <!-- Inline Playlist Breadcrumb Tag -->
                                <span v-if="selectedPlaylistId || isViewingFavorites" class="breadcrumb-item breadcrumb-playlist-tag" style="display: inline-flex; align-items: center; gap: 4px; margin-left: 6px;">
                                    <span class="breadcrumb-separator">›</span>
                                    <span class="breadcrumb-link current" style="color: #60a5fa; font-weight: 600;">
                                        {{ (selectedPlaylistId === 'favorites' || isViewingFavorites) ? '★ Favorites' : (currentPlaylist ? currentPlaylist.name : 'Playlist') }}
                                    </span>
                                    <button class="breadcrumb-close-btn" @click.stop="selectPlaylist(null, false)" title="Exit Playlist View">✕</button>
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
                            <!-- 1. Video Browser (Active Mode) -->
                            <button
                                type="button"
                                class="toolbar-fav-btn active"
                                @click="home"
                                :aria-label="(isSearching || isViewingFavorites) ? 'Video Browser (Return to Root)' : 'Video Browser'"
                                :title="(isSearching || isViewingFavorites) ? 'Video Browser (Return to Root)' : 'Video Browser'"
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                                </svg>
                            </button>

                            <!-- 2. Image Browser -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                @click="leaveVideoBrowser(); $emit('go-images')"
                                aria-label="Image Browser"
                                title="Image Browser"
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                                </svg>
                            </button>

                            <!-- 3. Audio Browser -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                @click="leaveVideoBrowser(); $emit('go-audio')"
                                aria-label="Audio Browser and Playlists"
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
                                @click="leaveVideoBrowser(); $emit('go-shuffle')"
                                aria-label="Shuffle Mode"
                                title="Shuffle Mode"
                            >
                                <img src='src/svg/material-symbols_shuffle.svg' alt='' aria-hidden="true">
                            </button>

                            <!-- 5. Video Downloader -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                @click="leaveVideoBrowser(); $emit('go-downloader')"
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
                                @click="leaveVideoBrowser(); $emit('go-stats')"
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
                                @click="leaveVideoBrowser(); $emit('go-coyote')"
                                aria-label="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)"
                                title="Tactile Entrainment Studio (Coyote 3.0 / FOC-Stim V4)"
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                                </svg>
                            </button>
                            
                            <!-- 5. Dedicated Favorites Toolbar Button -->
                            <button
                                type="button"
                                class="toolbar-fav-btn"
                                :class="{ 'active': isViewingFavorites }"
                                @click="toggleFavoritesFilter"
                                :aria-label="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Videos)'"
                                :title="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Videos)'"
                            >
                                <svg width="20" height="20" viewBox="0 0 24 24" :fill="isViewingFavorites ? '#fbbf24' : 'currentColor'">
                                    <path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z"/>
                                </svg>
                            </button>

                            <!-- 6. Dedicated Settings Button -->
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

                        <!-- Card Scaling Options Slider -->
                        <div class="card-scale-control" title="Adjust Video Card Size">
                            <span class="scale-label">Size</span>
                            <input 
                                type="range" 
                                min="90" 
                                max="240" 
                                step="10" 
                                v-model.number="cardScale" 
                                @input="saveCardScale"
                                class="scale-slider"
                            >
                            <span class="scale-val">{{ cardScale }}px</span>
                        </div>

                        <!-- Sorting Controls -->
                        <div class="sort-controls-container">
                            <select class="sort-select" v-model="sortSelection" @change="onSortChange" title="Sort Files">
                                <option v-if="selectedPlaylistId && selectedPlaylistId !== 'favorites' && currentPlaylist && !currentPlaylist.is_meta" value="playlist_order">Playlist Order</option>
                                <option value="name_asc">Name (A → Z)</option>
                                <option value="name_desc">Name (Z → A)</option>
                                <option value="views_desc">Views (High → Low)</option>
                                <option value="views_asc">Views (Low → High)</option>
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
                                    :placeholder="searchPlaceholder"
                                    v-model="searchQuery"
                                    @input="onSearchChange"
                                >
                                <button v-if="searchQuery" class="search-clear-btn" @click="clearSearch" title="Clear Search">✕</button>
                            </div>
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

                <!-- Main Layout with Shared Minimalist Playlists Sidebar -->
                <div class="file-browser-main-layout">
                    <playlist-sidebar
                        :collapsed="isPlaylistSidebarCollapsed"
                        media-mode="video"
                        all-items-label="All Videos"
                        :all-items-count="files.length"
                        :favorites-count="favoritedFiles.length"
                        :playlists="allPlaylistsForSidebar"
                        :selected-playlist-id="selectedPlaylistId"
                        :is-viewing-favorites="isViewingFavorites"
                        :active-count="displayedFiles.length"
                        :show-active-bar="true"
                        :all-playlist-id-value="null"
                        media-unit-label="clips"
                        :get-meta-summary-fn="getMetaPlaylistSummary"
                        @toggle-collapse="togglePlaylistSidebar"
                        @select-playlist="({ id, isFavorites }) => selectPlaylist(id, isFavorites)"
                        @create-playlist="createVideoPlaylist"
                        @delete-playlist="deleteVideoPlaylist"
                        @add-playlist-to-playlist="({ event, playlist }) => openPlaylistToPlaylistMenu(event, playlist)"
                        @play-active="playPlaylist(selectedPlaylistId || 'favorites', false)"
                        @shuffle-active="playPlaylist(selectedPlaylistId || 'favorites', true)"
                        @close-active="selectPlaylist(null, false)"
                    ></playlist-sidebar>

                    <!-- Main Content Area -->
                    <div class="file-browser-content" style="flex: 1; height: 100%;">

                    <!-- 1. Shared Meta Playlist Sequence Inspector & Builder -->
                    <meta-playlist-editor
                        v-if="selectedPlaylistId && currentPlaylist && currentPlaylist.is_meta"
                        :playlist="currentPlaylist"
                        :non-meta-playlists="selectableChildPlaylists"
                        :summary-text="getMetaPlaylistSummary(currentPlaylist).text"
                        media-unit-label="videos"
                        :get-child-name-fn="getChildPlaylistName"
                        :get-child-count-fn="getChildPlaylistVideoCount"
                        @play-sequence="playPlaylist(currentPlaylist.id, false)"
                        @shuffle-sequence="playPlaylist(currentPlaylist.id, true)"
                        @delete-meta="deleteVideoPlaylist(currentPlaylist.id)"
                        @add-child="addPlaylistItemToMeta"
                        @remove-child="removeMetaItem"
                        @move-child="moveMetaItem"
                        @reorder-child="onMetaReorder"
                        @update-child="updateMetaItem"
                        @save="saveVideoPlaylists(video_playlists)"
                    ></meta-playlist-editor>

                    <!-- 2. Standard Playlist Builder List View with Visible File Thumbnails -->
                    <playlist-track-list
                        v-else-if="selectedPlaylistId && selectedPlaylistId !== 'favorites' && currentPlaylist && !currentPlaylist.is_meta"
                        :items="displayedFiles"
                        :playlist="currentPlaylist"
                        :is-viewing-favorites="false"
                        :search-query="searchQuery"
                        :selected-item="selectedFile"
                        :selected-items="selectedItems"
                        :keyboard-focused-index="keyboardFocusedIndex"
                        :can-reorder="!currentPlaylist.is_smart"
                        :show-thumbnails="true"
                        :show-play-button="true"
                        :show-header-banner="true"
                        :banner-title="currentPlaylist.name"
                        media-unit-label="videos"
                        count-icon="eye"
                        fallback-thumb="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E"
                        :get-name-fn="get_name"
                        :get-thumb-fn="get_png"
                        :is-favorited-fn="isFileFavorited"
                        :get-view-count-fn="getFileViewCount"
                        :renaming-item="renamingFile"
                        :rename-value="renamingValue"
                        @submit-rename="onCardSubmitRename"
                        @cancel-rename="onCardCancelRename"
                        @select-item="({ item, index, event }) => { handleCardClick(item, index, event); keyboardFocusedIndex = index; }"
                        @toggle-select-item="toggleItemMultiSelect"
                        @play-item="({ item }) => openVideo(item)"
                        @toggle-favorite="toggleFavorite"
                        @open-pl-menu="({ event, item }) => openPlaylistContextMenu(event, item)"
                        @remove-from-playlist="({ item, playlistId }) => removeVideoFromPlaylist(playlistId, item)"
                        @reorder="onPlaylistReorder"
                        @play-playlist="playPlaylist(currentPlaylist.id, false)"
                        @shuffle-playlist="playPlaylist(currentPlaylist.id, true)"
                        @close-playlist="selectPlaylist(null, false)"
                    ></playlist-track-list>

                    <!-- 3. Modern File & Directory Grid Container -->
                    <div
                        v-else
                        id="grid"
                        ref="videoGridContainer"
                        class="file_container"
                        @scroll="handleGridScroll"
                        @contextmenu.prevent="openBackgroundContextMenu($event)"
                        :style="{ '--card-min-size': cardScale + 'px', 'gridTemplateColumns': 'repeat(auto-fill, minmax(' + cardScale + 'px, 1fr))' }"
                    >
                        <!-- Empty State -->
                        <div v-if="displayedFiles.length === 0 && displayedDirs.length === 0" class="empty-state-centered">
                            <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor" style="opacity: 0.35; margin-bottom: 8px;">
                                <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                            </svg>
                            <p v-if="isViewingFavorites || selectedPlaylistId === 'favorites'">No favorited videos found.</p>
                            <p v-else-if="searchQuery">No videos matching "{{ searchQuery }}"</p>
                            <p v-else>No videos found in this folder.</p>
                        </div>

                        <!-- Folder Cards with Minimalist Theme-Reactive SVG Icon -->
                        <div
                            v-for='(dir, dIdx) in displayedDirs'
                            :key='dir'
                            :id='dir'
                            class='filesystem_selectable folder modern-media-card modern-folder-card'
                            :class="{ 'keyboard-focused': keyboardFocusedIndex === dIdx, 'is-renaming-card': renamingFolder === dir }"
                            @click="keyboardFocusedIndex = dIdx"
                            @dblclick="renamingFolder === dir ? null : open(dir)"
                            @contextmenu.prevent.stop="openFolderContextMenu($event, dir)"
                        >
                            <div class="card-thumb-stage folder-thumb-stage">
                                <svg class="minimal-folder-svg" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                                    <path
                                        class="folder-svg-body"
                                        d="M3 7.5C3 6.39543 3.89543 5.5 5 5.5H9.17157C9.70201 5.5 10.2107 5.71071 10.5858 6.08579L12.4142 7.91421C12.7893 8.28929 13.298 8.5 13.8284 8.5H19C20.1046 8.5 21 9.39543 21 10.5V17.5C21 18.6046 20.1046 19.5 19 19.5H5C3.89543 19.5 3 18.6046 3 17.5V7.5Z"
                                    />
                                    <path
                                        class="folder-svg-lip"
                                        d="M3.5 11H20.5"
                                    />
                                </svg>
                                <div class="card-thumb-scrim"></div>
                            </div>
                            <div class="card-info-bottom" :class="{ 'renaming-active': renamingFolder === dir }">
                                <div v-if="renamingFolder === dir" class="card-inline-rename-row" @click.stop @dblclick.stop>
                                    <input
                                        ref="folderRenameInputEl"
                                        type="text"
                                        class="card-inline-rename-input"
                                        v-model="renamingFolderValue"
                                        placeholder="Folder name..."
                                        @keydown.enter.prevent.stop="commitFolderCardRename(dir)"
                                        @keydown.escape.prevent.stop="cancelFolderCardRename"
                                        @blur="commitFolderCardRename(dir)"
                                    >
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn save"
                                        @mousedown.prevent
                                        @click.stop="commitFolderCardRename(dir)"
                                        title="Save Folder Name (Enter)"
                                    >
                                        ✓
                                    </button>
                                    <button
                                        type="button"
                                        class="card-inline-rename-btn cancel"
                                        @mousedown.prevent
                                        @click.stop="cancelFolderCardRename"
                                        title="Cancel Rename (Escape)"
                                    >
                                        ✕
                                    </button>
                                </div>
                                <p v-else :title="get_name(dir)">{{ get_name(dir) }}</p>
                            </div>
                        </div>

                        <!-- Shared Modern Video File Cards -->
                        <media-file-card
                            v-for="(file, fIdx) in visibleFiles"
                            :key="file"
                            v-memo="[file, selectedFile === file, isItemMultiSelected(file), selectedItems.length > 0, keyboardFocusedIndex === (displayedDirs.length + fIdx), isFileFavorited(file), getFileViewCount(file), cardScale >= 120, renamingFile === file]"
                            :file="file"
                            :title="get_name(file)"
                            :thumb-src="get_png(file) || 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E'"
                            fallback-thumb="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E"
                            :is-selected="selectedFile === file"
                            :is-multi-selected="isItemMultiSelected(file)"
                            :multi-select-mode="selectedItems.length > 0"
                            :is-focused="keyboardFocusedIndex === (displayedDirs.length + fIdx)"
                            :is-favorited="isFileFavorited(file)"
                            :view-count="getFileViewCount(file)"
                            :show-view-count="cardScale >= 120"
                            :view-icon="isAudioFile(file) ? 'headphones' : 'eye'"
                            card-type="video"
                            :is-renaming="renamingFile === file"
                            :rename-value="renamingValue"
                            @click-card="handleCardClick(file, fIdx, $event); keyboardFocusedIndex = (displayedDirs.length + fIdx)"
                            @toggle-select="toggleItemMultiSelect({ file: $event.file, index: fIdx, event: $event.event })"
                            @play-card="openVideo(file)"
                            @dblclick-card="openVideo(file)"
                            @toggle-favorite="toggleFavorite(file)"
                            @open-pl-menu="openPlaylistContextMenu($event, file)"
                            @submit-rename="onCardSubmitRename"
                            @cancel-rename="onCardCancelRename"
                        ></media-file-card>

                        <!-- Load More Sentinel -->
                        <div v-if="hasMoreFiles" class="load-more-sentinel" @click="loadMoreFiles">
                            <span>Loading more videos ({{ visibleFiles.length }} / {{ displayedFiles.length }})...</span>
                        </div>
                    </div>

                    <!-- Shared Unified Media Details Panel -->
                    <transition name="slide-panel">
                        <media-details-panel
                            v-if="isPanelOpen"
                            :visible="isPanelOpen"
                            title="Video Details"
                            panel-variant="docked"
                            :preview-src="get_png(selectedFile)"
                            fallback-preview="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E"
                            :file-name="selectedFileName"
                            :file-path="selectedFile"
                            :counter-label="isAudioFile(selectedFile) ? 'Listens' : 'Views'"
                            :counter-value="selectedFileViewCount"
                            :counter-icon="isAudioFile(selectedFile) ? 'headphones' : 'eye'"
                            :is-favorited="isSelectedFileFavorited"
                            :tags="selectedFileTags"
                            :available-tags="availableTags"
                            :is-loading-tags="isLoadingTags"
                            :clickable-tags="true"
                            :member-playlists="selectedFilePlaylists"
                            primary-action-label="Play Video"
                            primary-action-icon="▶"
                            :show-add-to-playlist="true"
                            @close="clearSelection"
                            @toggle-favorite="toggleFavorite(selectedFile)"
                            @add-tag="commitTagDirect"
                            @remove-tag="removeTag"
                            @click-tag="filterByTag"
                            @primary-action="openVideo(selectedFile)"
                            @open-pl-menu="openPlaylistContextMenu($event, selectedFile)"
                        ></media-details-panel>
                    </transition>
                    </div>
                </div>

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
                            <strong style="font-size: 0.78rem; color: var(--accent-primary, #60a5fa);">Add Tags to {{ selectedItems.length }} Selected Videos</strong>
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
                            Delete <strong>{{ selectedItems.length }} selected video{{ selectedItems.length === 1 ? '' : 's' }}</strong> permanently from disk?
                        </div>
                        <div style="display: flex; justify-content: flex-end; gap: 6px;">
                            <button type="button" class="btn-cancel" @click="batchPopoverMode = null">Cancel</button>
                            <button type="button" class="btn-create btn-danger-confirm" @click="onBatchDeleteItems()">Delete {{ selectedItems.length }} Items</button>
                        </div>
                    </div>

                    <div class="ms-bar-left">
                        <span class="ms-count-badge">{{ selectedItems.length }} Selected</span>
                        <button type="button" class="ms-action-btn" @click="selectAllVisibleItems()" title="Select all visible videos">Select All</button>
                    </div>
                    <div class="ms-bar-actions">
                        <button type="button" class="ms-action-btn" @click="applyBatchFavorite()" title="Favorite / Unfavorite selected videos">
                            <span>★ Favorite</span>
                        </button>
                        <button type="button" class="ms-action-btn" @click="batchPopoverMode = (batchPopoverMode === 'tag' ? null : 'tag')" title="Batch add tags to selected videos">
                            <app-icon name="tag" :size="12"></app-icon>
                            <span>+ Tag</span>
                        </button>
                        <button type="button" class="ms-action-btn" @click="openBatchPlaylistMenu($event)" title="Add selected videos to playlist">
                            <app-icon name="playlist" :size="12"></app-icon>
                            <span>+ Playlist</span>
                        </button>
                        <button type="button" class="ms-action-btn primary" @click="openBatchMoveModal()" title="Move selected videos to another folder">
                            <app-icon name="folder" :size="12"></app-icon>
                            <span>Move...</span>
                        </button>
                        <button type="button" class="ms-action-btn danger" @click="batchPopoverMode = (batchPopoverMode === 'delete' ? null : 'delete')" title="Delete selected videos from disk">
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
                    :playlists="plContextMenu.targetPlaylist ? video_playlists.filter(p => !p.is_smart && p.id !== plContextMenu.targetPlaylist.id) : nonMetaPlaylists"
                    :is-member-fn="isPlaylistContainingFile"
                    item-icon="folder"
                    play-label="Play / Open Video"
                    :current-dir="dir || 'files/clips'"
                    root-dir="files/clips"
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

const file_browser = video_browser;
export { video_browser, file_browser };
export default video_browser;
if (typeof window !== 'undefined') {
    window.video_browser = video_browser;
    window.file_browser = video_browser;
}
