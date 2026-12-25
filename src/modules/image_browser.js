import { SHARED_UI_COMPONENTS, HYPNOSTATION_THEMES } from '../components/index.js';

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
import {
    evaluateSmartPlaylist,
    buildAllPlaylistsForMode,
    resolvePlaylistItems,
    getPlaylistResolvedCount,
    findPlaylistById
} from '../services/SmartPlaylistEngine.js';

const image_browser = {
    components: {
        ...SHARED_UI_COMPONENTS
    },
    emits: ['go-home', 'go-shuffle', 'go-audio', 'go-downloader', 'go-stats', 'go-coyote'],
    data() {
        return {
            availableTags: [],
            tagSuggestionsOpen: false,
            tagAutocompleteIndex: -1,
            // Universal Keyboard Navigation
            dirs: [],
            dirFiles: null,
            dir: 'files/pictures',
            ROOT_PATH: 'files/pictures',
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
            pictures: (typeof window !== 'undefined' && window.dataService) ? (window.dataService.getCachedMedia('picture') || []) : [],
            mode: 'grid', // 'grid' | 'carousel' | 'slideshow'
            currentIndex: 0,
            activeImage: null,
            // Carousel Zoom & Pan/Reposition State
            carouselZoom: 1,
            carouselPanX: 0,
            carouselPanY: 0,
            isCarouselPanning: false,
            panStartX: 0,
            panStartY: 0,
            
            // Performance & Progressive Rendering
            renderLimit: 80,
            
            // Scaling Option
            cardScale: 160, // 110 to 320px, default 160px
            
            // Window state
            isWindowMaximized: false,
            isWindowCollapsed: false,

            // Favorites
            favoriteImagesMap: {}, // path or basename -> true
            viewCounts: {}, // filePath or basename -> count
            savedGridScrollTop: 0,
            pendingViewTimer: null,
            pendingViewImage: null,
            // Interface Theme & Settings Menu
            isSettingsOpen: false,
            currentTheme: 'hypnostation',
            themes: HYPNOSTATION_THEMES,
            userChangedSortInPlaylist: false,
            slideshowQueue: [],
            activeSlideshowMetaPlaylist: null,
            activeSlideshowShuffle: false,
            isViewingFavorites: false,
            // Image Playlists & Meta Playlists
            image_playlists: [],
            isPlaylistSidebarCollapsed: true,
            controlsVisible: true,
            hideControlsTimer: null,
            showCarouselDrawer: false,
            selectedPlaylistId: null,
            selectedItems: [],
            lastSelectedIndex: -1,
            batchPopoverMode: null,
            batchTagInput: '',
            showCreatePlaylistForm: false,
            newPlaylistName: '',
            showCreateMetaForm: false,
            newMetaPlaylistName: '',
            selectedChildPlIdToAdd: '',
            selectedChildModeToAdd: 'once',
            selectedChildCountToAdd: 2,
            showPlaylistDropdownFor: null,
            isSlideshowActive: false,
            slideshowTimer: null,
            slideshowInterval: 4,
            
            // Search & Sorting
            searchQuery: '',
            searchMode: 'all', // 'all' | 'filename' | 'tags'
            sortSelection: 'name_asc', // 'name_asc' | 'name_desc' | 'views_desc' | 'views_asc' | 'random'
            randomSeed: 0,
            
            // Tagging
            imageTagsMap: {}, // path -> [tags]
            currentTags: [],
            newTag: '',
            isLoadingTags: false,
        };
    },
    computed: {
        tagSuggestions() {
            if (!this.newTag || !this.newTag.trim()) return [];
            const q = this.newTag.trim().toLowerCase();
            const current = this.currentTags || [];
            return (this.availableTags || [])
                .filter(t => t && t.toLowerCase().includes(q) && !current.includes(t.toLowerCase()))
                .slice(0, 8);
        },
        smartPlaylistContext() {
            return {
                files: this.pictures || [],
                tagsMap: this.imageTagsMap || {},
                viewCountsMap: this.viewCounts || {},
                durationsMap: {},
                mediaMode: 'image'
            };
        },
        playlistBundle() {
            return buildAllPlaylistsForMode({
                mediaMode: 'image',
                userPlaylists: this.image_playlists || [],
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
            const clean = (this.dir || 'files/pictures').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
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
            const cleanRoot = (this.ROOT_PATH || 'files/pictures').replace(/^[\/\\]+/, '').replace(/\\/g, '/');
            return clean !== cleanRoot && clean.includes('/');
        },
        displayedDirs() {
            if (this.selectedPlaylistId || this.isViewingFavorites || (this.searchQuery && this.searchQuery.trim())) {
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
            if (!this.selectedPlaylistId || this.selectedPlaylistId === 'favorites') return null;
            return (this.allPlaylistsForSidebar || []).find(p => p.id === this.selectedPlaylistId) || null;
        },
        selectedItemsSet() {
            return new Set(Array.isArray(this.selectedItems) ? this.selectedItems : []);
        },
        favoritedPictures() {
            return (this.pictures || []).filter(pic => this.isFileFavorited(pic));
        },
        currentImagePlaylists() {
            if (!this.currentImage) return [];
            return (this.image_playlists || []).filter(p => !p.is_meta && Array.isArray(p.images) && p.images.includes(this.currentImage));
        },
        filteredPictures() {
            let list = [...(this.pictures || [])];
            const query = (this.searchQuery || '').trim().toLowerCase();
            const isCustomPlaylist = Boolean(this.selectedPlaylistId && this.selectedPlaylistId !== 'favorites' && this.currentPlaylist && !this.currentPlaylist.is_meta);
            
            // 1. Playlist / Favorites / Folder filter (preserve custom playlist sequence order)
            if (this.selectedPlaylistId === 'favorites' || this.isViewingFavorites) {
                list = list.filter(pic => this.isFileFavorited(pic));
            } else if (this.selectedPlaylistId && this.currentPlaylist) {
                if (this.currentPlaylist.is_meta) {
                    return []; // Meta playlists display child playlist sequence inspector, not individual media!
                } else if (this.currentPlaylist.is_smart) {
                    list = evaluateSmartPlaylist(this.pictures || [], this.currentPlaylist.rule || {}, this.smartPlaylistContext);
                } else {
                    list = [...(this.currentPlaylist.images || [])];
                }
            } else if (!query) {
                const curDir = (this.dir || 'files/pictures').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (Array.isArray(this.dirFiles) && (curDir !== 'files/pictures' || this.dirFiles.length > 0 || (this.dirs && this.dirs.length > 0))) {
                    list = [...this.dirFiles];
                } else {
                    list = list.filter(pic => {
                        const norm = String(pic || '').replace(/\\/g, '/').replace(/^\/+/, '');
                        const lastSlash = norm.lastIndexOf('/');
                        if (lastSlash === -1) return curDir === 'files/pictures';
                        return norm.slice(0, lastSlash).toLowerCase() === curDir.toLowerCase();
                    });
                }
            }
            
            // 2. Search filter
            if (query) {
                const terms = query.split(/\s+/).filter(Boolean).map(t => t.replace(/^#/, ''));
                list = list.filter(pic => {
                    const name = this.get_name(pic).toLowerCase();
                    const tags = this.getTagsForPicture(pic);
                    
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
            
            // 3. Sorting (preserve custom playlist sequence order unless explicitly sorted)
            if (this.sortSelection === 'playlist_order' || (isCustomPlaylist && !this.userChangedSortInPlaylist)) {
                return list;
            }
            if (this.sortSelection === 'name_asc') {
                list.sort((a, b) => NATURAL_COLLATOR.compare(this.get_name(a), this.get_name(b)));
            } else if (this.sortSelection === 'name_desc') {
                list.sort((a, b) => NATURAL_COLLATOR.compare(this.get_name(b), this.get_name(a)));
            } else if (this.sortSelection === 'views_desc') {
                list.sort((a, b) => {
                    const diff = this.getImageViewCount(b) - this.getImageViewCount(a);
                    return diff !== 0 ? diff : NATURAL_COLLATOR.compare(this.get_name(a), this.get_name(b));
                });
            } else if (this.sortSelection === 'views_asc') {
                list.sort((a, b) => {
                    const diff = this.getImageViewCount(a) - this.getImageViewCount(b);
                    return diff !== 0 ? diff : NATURAL_COLLATOR.compare(this.get_name(a), this.get_name(b));
                });
            } else if (this.sortSelection === 'random') {
                // Stable pseudo-random sort based on seed
                const seed = this.randomSeed;
                list.sort((a, b) => {
                    const h1 = this.hashString(a + seed);
                    const h2 = this.hashString(b + seed);
                    return h1 - h2;
                });
            }
            
            return list;
        },
        visiblePictures() {
            return this.filteredPictures.slice(0, this.renderLimit);
        },
        hasMorePictures() {
            return this.renderLimit < this.filteredPictures.length;
        },
        activeBrowseList() {
            if (this.mode !== 'grid' && Array.isArray(this.slideshowQueue) && this.slideshowQueue.length > 0) {
                return this.slideshowQueue;
            }
            if (this.selectedPlaylistId && this.currentPlaylist && this.currentPlaylist.is_meta) {
                return this.flattenMetaPlaylist(this.currentPlaylist, this.allPlaylistsForSidebar);
            }
            return this.filteredPictures || [];
        },
        currentImage() {
            if (this.mode !== 'grid' && this.activeImage) {
                return this.activeImage;
            }
            const list = this.activeBrowseList;
            return list[this.currentIndex] || this.pictures[this.currentIndex] || null;
        },
        currentFileName() {
            if (!this.currentImage) return '';
            return this.get_name(this.currentImage);
        },
        hasPrevious() {
            return this.currentIndex > 0;
        },
        hasNext() {
            return this.currentIndex < (this.activeBrowseList.length - 1);
        },
        imageCounter() {
            const len = this.activeBrowseList.length;
            if (len === 0) return '0 / 0';
            return `${this.currentIndex + 1} / ${len}`;
        }
    },
    async mounted() {
        // Restore saved scale
        if (typeof localStorage !== 'undefined') {
            const savedScale = localStorage.getItem('image_card_scale');
            if (savedScale && !isNaN(parseInt(savedScale, 10))) {
                this.cardScale = parseInt(savedScale, 10);
            }
        }

        // Load pictures if empty
        if (typeof window !== 'undefined' && window.dataService) {
            if (!this.pictures || this.pictures.length === 0) {
                const cached = window.dataService.getCachedMedia('picture');
                if (cached && cached.length > 0) {
                    this.pictures = cached;
                } else {
                    try {
                        const pics = await window.dataService.getMedia('picture');
                        if (pics && pics.length > 0) {
                            this.pictures = pics;
                        }
                    } catch (e) {}
                }
            }
        }

        await this.update_files(this.dir || 'files/pictures', true);

        // Load favorites
        await this.loadFavorites();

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

        // Listen for tag messages from WebSocket bridge
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.addEventListener === 'function') {
            this._bridgeMessageHandler = (msg) => {
                try {
                    const data = typeof msg.data === 'string' ? JSON.parse(msg.data) : msg.data;
                    if (data.arg === 'F_TAGS_R') {
                        if (this.mode === 'carousel') {
                            this.currentTags = data.tags || [];
                            this.isLoadingTags = false;
                        }
                        if (data.path) {
                            this.mergeIntoImageTagsMap(data.path, data.tags || []);
                        }
                    }
                    if (data.arg === 'VIEW_COUNT_R' && data.path) {
                        const count = data.view_count || 0;
                        this.viewCounts = {
                            ...this.viewCounts,
                            [data.path]: count,
                            [this.get_name(data.path)]: count
                        };
                        if (this.mode !== 'grid' && this.activeImage) {
                            const updatedIdx = this.filteredPictures.indexOf(this.activeImage);
                            if (updatedIdx !== -1) {
                                this.currentIndex = updatedIdx;
                            }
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
            if (this.tagSuggestionsOpen && !e.target.closest('.add-tag')) {
                this.tagSuggestionsOpen = false;
            }
        };
        document.addEventListener('click', this._documentClickPlMenu);
        this.loadImagePlaylists();
        this.loadAllImageTags();
        await this.loadAllViewCounts();
        // Always start collapsed by default on application launch
        this.isPlaylistSidebarCollapsed = true;
        this._imagePlaylistsUpdatedHandler = (e) => {
            this.image_playlists = e.detail || [];
        };
        window.addEventListener('hypnostation-image-playlists-updated', this._imagePlaylistsUpdatedHandler);
        this._mediaUpdatedHandler = async (e) => {
            if (!e.detail || !e.detail.type || e.detail.type === 'picture') {
                if (typeof window !== 'undefined' && window.dataService) {
                    const pics = await window.dataService.getMedia('picture');
                    if (Array.isArray(pics)) this.pictures = [...pics];
                }
            }
        };
        window.addEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);
        this._clickOutsidePlHandler = (e) => {
            if (this.showPlaylistDropdownFor && !e.target.closest('.image-card-pl-btn') && !e.target.closest('.pl-dropdown-menu')) {
                this.showPlaylistDropdownFor = null;
            }
        };
        document.addEventListener('click', this._clickOutsidePlHandler);
    },
    beforeUnmount() {
        window.removeEventListener('keydown', this.handleKeydown);
        if (this._windowStateHandler) {
            window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
        }
        if (this._imagePlaylistsUpdatedHandler) {
            window.removeEventListener('hypnostation-image-playlists-updated', this._imagePlaylistsUpdatedHandler);
        }
        if (this._mediaUpdatedHandler) {
            window.removeEventListener('hypnostation-media-updated', this._mediaUpdatedHandler);
        }
        const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
        if (bridge && typeof bridge.removeEventListener === 'function' && this._bridgeMessageHandler) {
            bridge.removeEventListener("message", this._bridgeMessageHandler);
        }
        if (this._documentClickPlMenu) {
            document.removeEventListener('click', this._documentClickPlMenu);
        }
        this.stopSlideshowTimer();
        this.clearPendingViewTimer();
        if (this._clickOutsidePlHandler) {
            document.removeEventListener('click', this._clickOutsidePlHandler);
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
                id: 'meta_ipl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: name,
                is_meta: true,
                items: [],
                createdAt: new Date().toISOString()
            };
            const updated = [...this.image_playlists, newMeta];
            this.image_playlists = updated;
            this.selectedPlaylistId = newMeta.id;
            this.isViewingFavorites = false;
            this.newMetaPlaylistName = '';
            this.showCreateMetaForm = false;
            await this.saveImagePlaylists(this.image_playlists);
        },
        async addPlaylistItemToMeta(payload) {
            if (!this.currentPlaylist) return;
            const plId = (payload && payload.playlistId) ? payload.playlistId : this.selectedChildPlIdToAdd;
            const playMode = (payload && payload.playMode) ? payload.playMode : (this.selectedChildModeToAdd || 'once');
            const loopCount = (payload && payload.loopCount !== undefined) ? payload.loopCount : this.selectedChildCountToAdd;
            if (!plId || plId === this.currentPlaylist.id) return;
            const child = findPlaylistById(plId, this.allPlaylistsForSidebar, 'image');
            if (!child) return;
            if (!Array.isArray(this.currentPlaylist.items)) this.currentPlaylist.items = [];
            if (!this.currentPlaylist.is_meta && Array.isArray(this.currentPlaylist.images) && this.currentPlaylist.images.length > 0 && this.currentPlaylist.items.length === 0) {
                this.currentPlaylist.items = this.currentPlaylist.images.map(img => ({
                    type: 'image',
                    path: img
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
            await this.saveImagePlaylists(this.image_playlists);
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
            await this.saveImagePlaylists(this.image_playlists);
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
            this.image_playlists = [...this.image_playlists];
            await this.saveImagePlaylists(this.image_playlists);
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
            this.image_playlists = [...this.image_playlists];
            await this.saveImagePlaylists(this.image_playlists);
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
            this.image_playlists = [...this.image_playlists];
            await this.saveImagePlaylists(this.image_playlists);
        },
        getChildPlaylistName(item) {
            if (!item) return '';
            if (item.type === 'playlist') {
                const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'image');
                return pl ? pl.name : (item.name || '(Deleted Playlist)');
            }
            return this.get_name(item.path || '');
        },
        getChildPlaylistImageCount(item) {
            if (!item || item.type !== 'playlist') return 0;
            const pl = findPlaylistById(item.playlistId, this.allPlaylistsForSidebar, 'image');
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
            const parts = path.split(/[/\\]/);
            return parts[parts.length - 1];
        },
        getThumbUrl(path) {
            if (!path) return '';
            const s = String(path).trim();
            if (!s || s.startsWith('media://') || s.startsWith('http://') || s.startsWith('https://') || s.startsWith('blob:') || s.startsWith('data:')) {
                return s;
            }
            let clean = s.replace(/\\/g, '/').replace(/^file:\/\/+/, '').replace(/^\/+/, '');
            if (!clean.toLowerCase().startsWith('files/')) {
                clean = 'files/pictures/' + clean;
            }
            if (typeof window !== 'undefined' && window.electronAPI) {
                const encoded = clean.split('/').map(seg => {
                    try { return encodeURIComponent(decodeURIComponent(seg)); } catch (_) { return encodeURIComponent(seg); }
                }).join('/');
                return 'media://local/' + encoded;
            }
            return clean;
        },
        onThumbError(event, originalPic) {
            const fb = 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E';
            if (event && event.target && event.target.src !== fb) {
                event.target.src = fb;
            }
        },
        hashString(str) {
            let hash = 0;
            for (let i = 0; i < str.length; i++) {
                hash = ((hash << 5) - hash) + str.charCodeAt(i);
                hash |= 0;
            }
            return hash;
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

        // Scaling Slider
        saveCardScale() {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('image_card_scale', this.cardScale);
            }
        },

        // Progressive Batch Scrolling & Scroll Retention
        handleScroll(e) {
            const el = e.target;
            if (!el) return;
            if (this.mode === 'grid') {
                this._savedGridScrollTop = el.scrollTop;
            }
            // When scrolled within 500px of bottom, append next batch
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 500) {
                this.loadMorePictures();
            }
        },
        loadMorePictures() {
            if (this.hasMorePictures) {
                this.renderLimit = Math.min(this.renderLimit + 60, this.filteredPictures.length);
            }
        },
        async onSearchChange() {
            this.renderLimit = 80;
            this.resetScroll();
        },
        onSortChange() {
            this.userChangedSortInPlaylist = (this.sortSelection !== 'playlist_order');
            if (this.sortSelection === 'random') {
                this.randomSeed = Math.floor(Math.random() * 100000);
            }
            this.renderLimit = 80;
            this.resetScroll();
        },
        selectPlaylist(plId, isFav = false) {
            this.isViewingFavorites = Boolean(isFav);
            this.selectedPlaylistId = isFav ? 'favorites' : plId;
            if (plId && plId !== 'favorites') {
                this.userChangedSortInPlaylist = false;
                this.sortSelection = 'playlist_order';
            } else if (this.sortSelection === 'playlist_order') {
                this.sortSelection = 'name_asc';
            }
            this.renderLimit = 80;
            this.resetScroll();
        },
        resetScroll() {
            this._savedGridScrollTop = 0;
            this.$nextTick(() => {
                if (this.$refs.imageGridContainer) {
                    this.$refs.imageGridContainer.scrollTop = 0;
                }
            });
        },
        restoreGridScroll() {
            const targetScroll = this._savedGridScrollTop || 0;
            const applyScroll = () => {
                if (this.$refs.imageGridContainer) {
                    this.$refs.imageGridContainer.scrollTop = targetScroll;
                }
            };
            this.$nextTick(() => {
                applyScroll();
                if (typeof requestAnimationFrame !== 'undefined') {
                    requestAnimationFrame(applyScroll);
                }
                setTimeout(applyScroll, 30);
            });
        },
        async loadAllViewCounts() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllViewCounts === 'function') {
                try {
                    const map = await window.dataService.getAllViewCounts();
                    if (map && typeof map === 'object') {
                        this.viewCounts = map;
                    }
                } catch (e) {}
            }
        },
        getImageViewCount(file) {
            if (!file) return 0;
            const base = this.get_name(file);
            if (this.viewCounts[file] !== undefined) return this.viewCounts[file];
            if (this.viewCounts[base] !== undefined) return this.viewCounts[base];
            return 0;
        },
        async recordImageView(file) {
            if (!file) return;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.incrementViewCount === 'function') {
                try {
                    const newCount = await window.dataService.incrementViewCount(file);
                    this.viewCounts = {
                        ...this.viewCounts,
                        [file]: newCount,
                        [this.get_name(file)]: newCount
                    };
                    if (this.mode !== 'grid' && this.activeImage) {
                        const updatedIdx = this.filteredPictures.indexOf(this.activeImage);
                        if (updatedIdx !== -1) {
                            this.currentIndex = updatedIdx;
                        }
                    }
                } catch (e) {}
            } else {
                const bridge = (typeof window !== 'undefined' && window.socket) ? window.socket : (typeof socket !== 'undefined' ? socket : null);
                if (bridge && typeof bridge.send === 'function') {
                    bridge.send(JSON.stringify({ arg: 'INC_VIEW_COUNT', path: file }));
                }
            }
        },
        schedulePendingView(imagePath) {
            this.clearPendingViewTimer();
            if (!imagePath) return;
            this.pendingViewImage = imagePath;
            this.pendingViewTimer = setTimeout(() => {
                if (this.pendingViewImage === imagePath && (this.mode === 'carousel' || (this.mode === 'slideshow' && !this.isSlideshowActive))) {
                    this.recordImageView(imagePath);
                }
                this.pendingViewTimer = null;
                this.pendingViewImage = null;
            }, 4000);
        },
        clearPendingViewTimer() {
            if (this.pendingViewTimer) {
                clearTimeout(this.pendingViewTimer);
                this.pendingViewTimer = null;
            }
            this.pendingViewImage = null;
        },

        normalizeFavKey(file) {
            if (!file) return '';
            return String(file).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        },
        // Favorites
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
                    this.favoriteImagesMap = map;
                } catch (e) {}
            }
        },
        isFileFavorited(file) {
            if (!file) return false;
            const norm = this.normalizeFavKey(file);
            return Boolean(this.favoriteImagesMap[file] || this.favoriteImagesMap[norm]);
        },
        async toggleFavorite(file) {
            if (!file) return;
            const isFav = this.isFileFavorited(file);
            const norm = this.normalizeFavKey(file);
            const newMap = { ...this.favoriteImagesMap };

            if (isFav) {
                delete newMap[file];
                delete newMap[norm];
                this.favoriteImagesMap = newMap;
                if (this.currentImage === file) {
                    this.currentTags = this.currentTags.filter(t => t !== 'favorited');
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                    await window.dataService.removeTag(file, 'favorited');
                } else if (typeof socket !== 'undefined' && socket.send) {
                    socket.send(JSON.stringify({ arg: 'R_TAG', path: file, tag: 'favorited' }));
                }
            } else {
                newMap[file] = true;
                newMap[norm] = true;
                this.favoriteImagesMap = newMap;
                if (this.currentImage === file) {
                    if (!this.currentTags.includes('favorited')) {
                        this.currentTags.push('favorited');
                    }
                }
                if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setTag === 'function') {
                    await window.dataService.setTag(file, 'favorited');
                } else if (typeof socket !== 'undefined' && socket.send) {
                    socket.send(JSON.stringify({ arg: 'S_TAG', path: file, tag: 'favorited' }));
                }
            }
        },
        toggleFavoritesFilter() {
            const nextFav = !this.isViewingFavorites;
            this.selectPlaylist(nextFav ? 'favorites' : null, nextFav);
        },

        // Playlist Management & Slideshow
        togglePlaylistSidebar() {
            this.isPlaylistSidebarCollapsed = !this.isPlaylistSidebarCollapsed;
        },
        onCarouselActivity() {
            this.controlsVisible = true;
            if (this.hideControlsTimer) {
                clearTimeout(this.hideControlsTimer);
            }
            this.hideControlsTimer = setTimeout(() => {
                if (!this.showCarouselDrawer && (this.mode === 'carousel' || this.isSlideshowActive)) {
                    this.controlsVisible = false;
                }
            }, 2500);
        },
        onCarouselMouseLeave() {
            if (!this.showCarouselDrawer) {
                this.controlsVisible = false;
            }
        },
        toggleCarouselDrawer() {
            this.showCarouselDrawer = !this.showCarouselDrawer;
            this.controlsVisible = true;
            if (this.showCarouselDrawer && this.hideControlsTimer) {
                clearTimeout(this.hideControlsTimer);
            }
        },
        async loadImagePlaylists() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getImagePlaylists === 'function') {
                try {
                    this.image_playlists = (await window.dataService.getImagePlaylists()) || [];
                    return;
                } catch (e) {}
            }
            if (typeof localStorage !== 'undefined') {
                const saved = localStorage.getItem('image_playlists');
                if (saved) {
                    try { this.image_playlists = JSON.parse(saved); } catch (e) {}
                }
            }
        },
        async saveImagePlaylists() {
            const clean = JSON.parse(JSON.stringify(this.image_playlists || []));
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveImagePlaylists === 'function') {
                await window.dataService.saveImagePlaylists(clean);
            }
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('image_playlists', JSON.stringify(clean));
            }
        },
        async createImagePlaylist(nameArg) {
            const name = (typeof nameArg === 'string' && nameArg.trim()) ? nameArg.trim() : (this.newPlaylistName || '').trim();
            if (!name) return;
            const newPl = {
                id: 'ipl_' + Date.now(),
                name: name,
                images: []
            };
            this.image_playlists.push(newPl);
            this.selectedPlaylistId = newPl.id;
            this.isViewingFavorites = false;
            this.newPlaylistName = '';
            this.showCreatePlaylistForm = false;
            await this.saveImagePlaylists();
        },
        async deleteImagePlaylist(id) {
            this.image_playlists = this.image_playlists.filter(p => p.id !== id);
            if (this.selectedPlaylistId === id) {
                this.selectedPlaylistId = null;
            }
            await this.saveImagePlaylists();
        },
        async addImageToPlaylist(playlistId, imagePath) {
            const pl = this.image_playlists.find(p => p.id === playlistId);
            if (!pl) return;
            if (!Array.isArray(pl.images)) pl.images = [];
            if (!pl.images.includes(imagePath)) {
                pl.images.push(imagePath);
                await this.saveImagePlaylists();
            }
            this.showPlaylistDropdownFor = null;
        },
        async removeImageFromPlaylist(playlistId, imagePath) {
            const pl = this.image_playlists.find(p => p.id === playlistId);
            if (!pl || !Array.isArray(pl.images)) return;
            pl.images = pl.images.filter(img => img !== imagePath);
            await this.saveImagePlaylists();
        },
        togglePlaylistDropdown(imagePath) {
            this.showPlaylistDropdownFor = this.showPlaylistDropdownFor === imagePath ? null : imagePath;
        },
        rebuildSlideshowQueueForNextLoop() {
            if (this.activeSlideshowMetaPlaylist && this.activeSlideshowMetaPlaylist.is_meta) {
                const fresh = this.flattenMetaPlaylist(this.activeSlideshowMetaPlaylist, this.allPlaylistsForSidebar);
                if (this.activeSlideshowShuffle) {
                    for (let i = fresh.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
                    }
                }
                if (fresh.length > 0) {
                    this.slideshowQueue = fresh;
                }
            } else if (this.activeSlideshowShuffle && Array.isArray(this.slideshowQueue) && this.slideshowQueue.length > 1) {
                const fresh = [...this.slideshowQueue];
                for (let i = fresh.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
                }
                this.slideshowQueue = fresh;
            }
        },
        startSlideshow(playlistId, shuffle = false) {
            if (this.mode === 'grid' && this.$refs.imageGridContainer) {
                this._savedGridScrollTop = this.$refs.imageGridContainer.scrollTop;
            }
            this.clearPendingViewTimer();
            if (playlistId === 'favorites') {
                this.isViewingFavorites = true;
                this.selectedPlaylistId = 'favorites';
            } else if (playlistId) {
                this.isViewingFavorites = false;
                this.selectedPlaylistId = playlistId;
            }
            let list = [];
            if (this.currentPlaylist && this.currentPlaylist.is_meta) {
                list = this.flattenMetaPlaylist(this.currentPlaylist, this.allPlaylistsForSidebar);
                this.activeSlideshowMetaPlaylist = JSON.parse(JSON.stringify(this.currentPlaylist));
            } else {
                list = [...(this.filteredPictures || [])];
                this.activeSlideshowMetaPlaylist = null;
            }
            if (list.length === 0) return;
            this.activeSlideshowShuffle = Boolean(shuffle);
            if (shuffle) {
                for (let i = list.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [list[i], list[j]] = [list[j], list[i]];
                }
            }
            this.slideshowQueue = list;
            this.currentIndex = 0;
            this.activeImage = list[0] || null;
            this.mode = 'slideshow';
            this.isSlideshowActive = true;
            this.controlsVisible = true;
            this.showCarouselDrawer = false;
            this.startSlideshowTimer();
            this.onCarouselActivity();

            if (this.currentImage) {
                this.recordImageView(this.currentImage);
            }
        },
        startSlideshowTimer() {
            this.stopSlideshowTimer();
            if (!this.isSlideshowActive) return;
            this.slideshowTimer = setInterval(() => {
                if (this.mode !== 'slideshow' || !this.isSlideshowActive) {
                    this.stopSlideshowTimer();
                    return;
                }
                if (this.hasNext) {
                    this.goToNext(true);
                } else {
                    this.goToFirst(true);
                }
            }, (this.slideshowInterval || 4) * 1000);
        },
        stopSlideshowTimer() {
            if (this.slideshowTimer) {
                clearInterval(this.slideshowTimer);
                this.slideshowTimer = null;
            }
        },
        stopSlideshow() {
            this.stopSlideshowTimer();
            this.switchToGrid();
        },
        toggleSlideshowPlayback() {
            this.isSlideshowActive = !this.isSlideshowActive;
            if (this.isSlideshowActive) {
                this.clearPendingViewTimer();
                if (this.currentImage) {
                    this.recordImageView(this.currentImage);
                }
                this.startSlideshowTimer();
            } else {
                this.stopSlideshowTimer();
                this.clearPendingViewTimer();
            }
        },
        setSlideshowInterval(seconds) {
            this.slideshowInterval = seconds;
            if (this.isSlideshowActive) {
                this.startSlideshowTimer();
            }
        },

        // Carousel Zoom & Pan/Reposition Controls
        resetCarouselZoom() {
            this.carouselZoom = 1;
            this.carouselPanX = 0;
            this.carouselPanY = 0;
            this.isCarouselPanning = false;
        },
        setCarouselZoom(val) {
            const next = Math.max(1, Math.min(5, Math.round((Number(val) || 1) * 100) / 100));
            this.carouselZoom = next;
            if (next <= 1) {
                this.carouselPanX = 0;
                this.carouselPanY = 0;
                this.isCarouselPanning = false;
            }
        },
        zoomCarouselIn() {
            this.setCarouselZoom(this.carouselZoom + 0.25);
        },
        zoomCarouselOut() {
            this.setCarouselZoom(this.carouselZoom - 0.25);
        },
        onCarouselWheel(e) {
            if (this.mode !== 'carousel') return;
            const delta = (e && e.deltaY < 0) ? 0.25 : -0.25;
            this.setCarouselZoom(this.carouselZoom + delta);
        },
        onCarouselImageDblClick() {
            if (this.carouselZoom > 1) {
                this.resetCarouselZoom();
            } else {
                this.setCarouselZoom(2);
            }
        },
        startCarouselPan(e) {
            if (this.carouselZoom <= 1) return;
            if (e && e.button !== undefined && e.button !== 0) return;
            this.isCarouselPanning = true;
            const clientX = e ? (e.clientX || 0) : 0;
            const clientY = e ? (e.clientY || 0) : 0;
            this.panStartX = clientX - this.carouselPanX;
            this.panStartY = clientY - this.carouselPanY;
        },
        onCarouselPanMove(e) {
            if (!this.isCarouselPanning || this.carouselZoom <= 1) return;
            const clientX = e ? (e.clientX || 0) : 0;
            const clientY = e ? (e.clientY || 0) : 0;
            this.carouselPanX = clientX - this.panStartX;
            this.carouselPanY = clientY - this.panStartY;
        },
        stopCarouselPan() {
            this.isCarouselPanning = false;
        },

        // Mode Switching
        switchToCarousel(indexOrPic) {
            const fromGrid = (this.mode === 'grid');
            if (fromGrid && this.$refs.imageGridContainer) {
                this._savedGridScrollTop = this.$refs.imageGridContainer.scrollTop;
            }
            const targetPic = (typeof indexOrPic === 'string')
                ? indexOrPic
                : (this.filteredPictures[indexOrPic] || this.pictures[indexOrPic] || null);
            this.clearPendingViewTimer();
            this.resetCarouselZoom();
            this.activeImage = targetPic;
            const resolvedIdx = targetPic ? this.filteredPictures.indexOf(targetPic) : -1;
            this.currentIndex = resolvedIdx !== -1 ? resolvedIdx : (typeof indexOrPic === 'number' ? indexOrPic : 0);
            this.mode = 'carousel';
            this.controlsVisible = true;
            this.showCarouselDrawer = false;
            this.onCarouselActivity();
            this.fetchTags();

            if (fromGrid && targetPic) {
                this.recordImageView(targetPic);
            }
        },
        switchToGrid() {
            this.stopSlideshowTimer();
            this.isSlideshowActive = false;
            this.slideshowQueue = [];
            this.activeSlideshowMetaPlaylist = null;
            this.activeSlideshowShuffle = false;
            this.clearPendingViewTimer();
            this.resetCarouselZoom();
            this.activeImage = null;
            this.mode = 'grid';
            this.currentTags = [];
            this.newTag = '';
            this.restoreGridScroll();
        },

        // Navigation
        goToPrevious() {
            const list = this.activeBrowseList;
            if (list.length === 0) return;
            if (this.hasPrevious) {
                this.currentIndex--;
            } else if (this.mode === 'slideshow') {
                this.currentIndex = Math.max(0, list.length - 1);
            } else {
                return;
            }
            this.resetCarouselZoom();
            this.activeImage = list[this.currentIndex] || null;
            this.fetchTags();
            this.onCarouselActivity();

            this.clearPendingViewTimer();
            if (this.mode === 'slideshow' && this.isSlideshowActive) {
                if (this.currentImage) {
                    this.recordImageView(this.currentImage);
                }
            } else {
                this.schedulePendingView(this.currentImage);
            }
        },
        goToNext(isAutomatedSlideshow = false) {
            let list = this.activeBrowseList;
            if (list.length === 0) return;
            if (this.hasNext) {
                this.currentIndex++;
            } else if (this.mode === 'slideshow') {
                this.rebuildSlideshowQueueForNextLoop();
                list = this.activeBrowseList;
                this.currentIndex = 0;
            } else {
                return;
            }
            this.resetCarouselZoom();
            this.activeImage = list[this.currentIndex] || null;
            this.fetchTags();
            if (!isAutomatedSlideshow) {
                this.onCarouselActivity();
            }

            this.clearPendingViewTimer();
            if (this.mode === 'slideshow' && this.isSlideshowActive) {
                if (this.currentImage) {
                    this.recordImageView(this.currentImage);
                }
            } else {
                this.schedulePendingView(this.currentImage);
            }
        },
        goToFirst(isAutomatedSlideshow = false) {
            if (this.mode === 'slideshow') {
                this.rebuildSlideshowQueueForNextLoop();
            }
            const list = this.activeBrowseList;
            this.currentIndex = 0;
            this.activeImage = list[0] || null;
            this.fetchTags();
            if (!isAutomatedSlideshow) {
                this.onCarouselActivity();
            }

            this.clearPendingViewTimer();
            if (this.mode === 'slideshow' && this.isSlideshowActive) {
                if (this.currentImage) {
                    this.recordImageView(this.currentImage);
                }
            } else {
                this.schedulePendingView(this.currentImage);
            }
        },
        goToLast() {
            const list = this.activeBrowseList;
            this.currentIndex = Math.max(0, list.length - 1);
            this.activeImage = list[this.currentIndex] || null;
            this.fetchTags();
            this.onCarouselActivity();

            this.clearPendingViewTimer();
            if (this.mode === 'slideshow' && this.isSlideshowActive) {
                if (this.currentImage) {
                    this.recordImageView(this.currentImage);
                }
            } else {
                this.schedulePendingView(this.currentImage);
            }
        },

        handleKeydown(e) {
            if (e.defaultPrevented) return;
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') {
                if (e.key === 'Escape') {
                    e.target.blur();
                    this.tagSuggestionsOpen = false;
                }
                return;
            }

            if (this.mode === 'carousel') {
                switch (e.key) {
                    case 'ArrowLeft':
                        e.preventDefault();
                        this.goToPrevious();
                        break;
                    case 'ArrowRight':
                        e.preventDefault();
                        this.goToNext(false);
                        break;
                    case 'Home':
                        e.preventDefault();
                        this.goToFirst();
                        break;
                    case 'End':
                        e.preventDefault();
                        this.goToLast();
                        break;
                    case 'Escape':
                        e.preventDefault();
                        if (this.plContextMenu && this.plContextMenu.visible) {
                            this.closePlaylistContextMenu();
                        } else if (this.showCarouselDrawer) {
                            this.showCarouselDrawer = false;
                        } else {
                            this.switchToGrid();
                        }
                        break;
                    case 'g':
                    case 'G':
                        e.preventDefault();
                        this.switchToGrid();
                        break;
                    case 'f':
                    case 'F':
                    case ' ':
                        e.preventDefault();
                        if (this.currentImage) this.toggleFavorite(this.currentImage);
                        break;
                }
                return;
            }

            if (this.mode === 'slideshow') {
                if (e.key === 'Escape') {
                    e.preventDefault();
                    if (this.plContextMenu && this.plContextMenu.visible) {
                        this.closePlaylistContextMenu();
                    } else if (this.showCarouselDrawer) {
                        this.showCarouselDrawer = false;
                    } else {
                        this.stopSlideshow();
                    }
                } else if (e.key === 'f' || e.key === 'F') {
                    e.preventDefault();
                    if (this.currentImage) this.toggleFavorite(this.currentImage);
                } else if (e.key === ' ') {
                    e.preventDefault();
                    this.toggleSlideshowPlayback();
                } else if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    if (this.hasNext) this.goToNext(false); else this.goToFirst();
                } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    if (this.hasPrevious) this.goToPrevious(); else this.goToLast();
                }
                return;
            }

            // Grid Mode Batch Selection Shortcuts
            if (e.key === 'Escape') {
                if (this.plContextMenu && this.plContextMenu.visible) {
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

            // Grid Mode Universal Keyboard Navigation
            const pics = this.visiblePictures || [];
            if (pics.length > 0) {
                const cols = this.getGridColumnsCount();
                if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.min(pics.length - 1, this.keyboardFocusedIndex + 1);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.max(0, this.keyboardFocusedIndex - 1);
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = this.keyboardFocusedIndex < 0 ? 0 : Math.min(pics.length - 1, this.keyboardFocusedIndex + cols);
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
                    this.keyboardFocusedIndex = pics.length - 1;
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'PageDown') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = Math.min(pics.length - 1, (this.keyboardFocusedIndex < 0 ? 0 : this.keyboardFocusedIndex) + (cols * 3));
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'PageUp') {
                    e.preventDefault();
                    this.keyboardFocusedIndex = Math.max(0, (this.keyboardFocusedIndex < 0 ? 0 : this.keyboardFocusedIndex) - (cols * 3));
                    this.scrollFocusedItemIntoView();
                } else if (e.key === 'Enter') {
                    if (this.keyboardFocusedIndex >= 0 && this.keyboardFocusedIndex < pics.length) {
                        e.preventDefault();
                        this.switchToCarousel(this.keyboardFocusedIndex);
                    }
                } else if (e.key === ' ') {
                    if (this.keyboardFocusedIndex >= 0 && this.keyboardFocusedIndex < pics.length) {
                        e.preventDefault();
                        this.toggleFavorite(pics[this.keyboardFocusedIndex]);
                    }
                } else if (e.key === 'Escape') {
                    if (this.plContextMenu.visible) {
                        this.closePlaylistContextMenu();
                    } else if (this.selectedPlaylistId || this.isViewingFavorites) {
                        this.selectedPlaylistId = null;
                        this.isViewingFavorites = false;
                        this.onSearchChange();
                    } else if (this.searchQuery) {
                        this.searchQuery = '';
                        this.onSearchChange();
                    }
                }
            }
        },

        // Tagging
        getTagsForPicture(pic) {
            if (!pic || !this.imageTagsMap) return [];
            const norm = String(pic).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
            const base = this.get_name(pic);
            const baseLower = base ? base.toLowerCase() : '';
            const combined = new Set();
            const addFrom = (key) => {
                const arr = key ? this.imageTagsMap[key] : null;
                if (Array.isArray(arr)) {
                    for (const t of arr) {
                        if (t) combined.add(String(t).toLowerCase());
                    }
                }
            };
            addFrom(pic);
            addFrom(norm);
            addFrom(base);
            addFrom(baseLower);
            return Array.from(combined);
        },
        getKnownTagsForImage(pic) {
            return this.getTagsForPicture(pic);
        },
        mergeIntoImageTagsMap(filePath, tagsArr) {
            if (!filePath || !Array.isArray(tagsArr) || tagsArr.length === 0) return;
            const cleanTags = tagsArr.map(t => (typeof t === 'object' && t !== null ? String(t.name || '') : String(t || '')).trim().toLowerCase()).filter(Boolean);
            if (cleanTags.length === 0) return;
            const norm = String(filePath).replace(/[\\/]+/g, '/').replace(/^\/+/, '');
            const base = this.get_name(norm);
            const baseLower = base ? base.toLowerCase() : '';
            const nextMap = { ...(this.imageTagsMap || {}) };
            const mergeKey = (k) => {
                if (!k) return;
                const existing = Array.isArray(nextMap[k]) ? nextMap[k] : [];
                nextMap[k] = Array.from(new Set([...existing, ...cleanTags]));
            };
            mergeKey(filePath);
            mergeKey(norm);
            mergeKey(base);
            mergeKey(baseLower);
            this.imageTagsMap = nextMap;
        },
        async loadAllImageTags() {
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getAllMediaTagsMap === 'function') {
                try {
                    const map = await window.dataService.getAllMediaTagsMap('picture');
                    if (map && typeof map === 'object') {
                        const nextMap = { ...(this.imageTagsMap || {}) };
                        for (const [k, v] of Object.entries(map)) {
                            const arr = Array.isArray(v) ? v : String(v || '').split(',');
                            const clean = arr.map(t => String(t || '').trim().toLowerCase()).filter(Boolean);
                            if (clean.length > 0) {
                                nextMap[k] = nextMap[k] ? Array.from(new Set([...nextMap[k], ...clean])) : clean;
                            }
                        }
                        this.imageTagsMap = nextMap;
                    }
                } catch (e) {}
            }
        },
        async fetchTags() {
            if (!this.currentImage) return;
            this.isLoadingTags = true;
            this.currentTags = [];
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getTags === 'function') {
                try {
                    const tags = await window.dataService.getTags(this.currentImage);
                    this.currentTags = tags || [];
                    this.mergeIntoImageTagsMap(this.currentImage, this.currentTags);
                    this.isLoadingTags = false;
                    return;
                } catch (e) {}
            }
            if (!this.currentImage) return;
            this.isLoadingTags = true;
            this.currentTags = [];
            if (typeof socket !== 'undefined' && socket.send) {
                const msg = JSON.stringify({
                    arg: 'F_TAGS',
                    path: this.currentImage
                });
                socket.send(msg);
            }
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
            const tagSet = new Set(['favorited', 'art', 'photo', 'wallpaper', 'scenery', 'portrait', 'nature']);
            if (this.imageTagsMap) {
                Object.values(this.imageTagsMap).forEach(arr => {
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
            if (!this.currentTags.includes(tag)) {
                this.currentTags.push(tag);
                if (!this.availableTags.includes(tag)) {
                    this.availableTags.push(tag);
                }
                const file = this.currentImage;
                if (file) {
                    this.mergeIntoImageTagsMap(file, [tag]);
                    if (tag === 'favorited') {
                        this.favoriteImagesMap = { ...this.favoriteImagesMap, [file]: true, [this.get_name(file)]: true };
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
            this.mode = 'grid';
            this.onSearchChange();
        },

        // ==================== UNIVERSAL KEYBOARD NAVIGATION ====================
        scrollFocusedItemIntoView() {
            this.$nextTick(() => {
                const el = document.querySelector('.filesystem_selectable.keyboard-focused');
                if (el && typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
                }
            });
        },
        getGridColumnsCount() {
            const gridEl = document.querySelector('.image_file_container') || document.querySelector('.file_container');
            if (!gridEl) return 4;
            const gridWidth = gridEl.clientWidth || window.innerWidth;
            const cardWidth = Math.max(120, this.cardScale || 180);
            return Math.max(1, Math.floor(gridWidth / cardWidth));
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
            const displayed = this.filteredPictures || [];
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
            const imgs = Array.isArray(this.currentPlaylist.images) ? [...this.currentPlaylist.images] : [];
            let actualSrcIdx = movedItem ? imgs.indexOf(movedItem) : fromIndex;
            if (actualSrcIdx === -1) actualSrcIdx = fromIndex;
            if (actualSrcIdx < 0 || actualSrcIdx >= imgs.length) return;
            const [moved] = imgs.splice(actualSrcIdx, 1);

            let insertAt = toIndex;
            if (targetItem) {
                const targetNowIdx = imgs.indexOf(targetItem);
                if (targetNowIdx !== -1) {
                    insertAt = position === 'below' ? targetNowIdx + 1 : targetNowIdx;
                }
            } else if (position === 'below' && fromIndex > toIndex) {
                insertAt = toIndex + 1;
            } else if (position === 'above' && fromIndex < toIndex) {
                insertAt = toIndex - 1;
            }
            insertAt = Math.max(0, Math.min(imgs.length, insertAt));
            imgs.splice(insertAt, 0, moved);
            this.currentPlaylist.images = [...imgs];
            this.image_playlists = [...this.image_playlists];
            await this.saveImagePlaylists(this.image_playlists);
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
            await this.saveImagePlaylists(this.image_playlists);
        },
        onMetaDragEnd() {
            this.draggedMetaIndex = null;
            this.dragOverMetaIndex = null;
            this.dragOverMetaPosition = null;
        },

        // ==================== META PLAYLIST RUNTIME & ITEM SUMMARIES ====================
        getMetaPlaylistSummary(metaPl) {
            if (!metaPl || !Array.isArray(metaPl.items)) return { childCount: 0, totalItems: 0, runtime: '0s', text: '0 playlists • 0 images' };
            let totalItems = 0;
            let childPlaylistsCount = 0;
            metaPl.items.forEach(it => {
                if (it.type === 'playlist') {
                    childPlaylistsCount++;
                    const child = findPlaylistById(it.playlistId, this.allPlaylistsForSidebar, 'image');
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
            const intervalSec = this.slideshowInterval || 3;
            const totalSeconds = totalItems * intervalSec;
            const mins = Math.floor(totalSeconds / 60);
            const secs = totalSeconds % 60;
            const runtime = mins > 0 ? (mins >= 60 ? `${Math.floor(mins/60)}h ${mins%60}m` : `${mins}m ${secs}s`) : `${secs}s`;
            return {
                childCount: childPlaylistsCount,
                totalItems,
                runtime,
                text: `${childPlaylistsCount} playlist${childPlaylistsCount === 1 ? '' : 's'} • ${totalItems} image${totalItems === 1 ? '' : 's'} • ~${runtime}`
            };
        },

        // ==================== FOLDER NAVIGATION & BREADCRUMBS ====================
        async update_files(target, preserveViewModes = false) {
            if (!preserveViewModes) {
                this.isViewingFavorites = false;
            }
            this.dir = target || 'files/pictures';
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.buildPage === 'function') {
                try {
                    const page = await window.dataService.buildPage(this.dir);
                    if (page && (Array.isArray(page.files) || Array.isArray(page.dirs))) {
                        this.dirFiles = [...(page.files || [])];
                        this.dirs = [...(page.dirs || [])];
                        if (page.files && page.files.length > 0) {
                            const merged = new Set([...(this.pictures || []), ...page.files]);
                            this.pictures = Array.from(merged);
                        }
                        return;
                    }
                } catch (e) {}
            }
        },
        navigateTo(target, addToHistory = true) {
            if (!target) return;
            this.renderLimit = 80;
            if (target === this.dir && !this.selectedPlaylistId && !this.isViewingFavorites) return;
            this.selectedPlaylistId = null;
            this.isViewingFavorites = false;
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

        // ==================== UNIFIED APPLICATION, FILESYSTEM & PLAYLIST CONTEXT MENU ====================
        isItemMultiSelected(file) {
            return this.selectedItemsSet.has(file);
        },
        handleImageCardClick(pic, index, event) {
            const list = this.filteredPictures || [];
            if (event && event.shiftKey) {
                const anchor = this.lastSelectedIndex >= 0 ? this.lastSelectedIndex : 0;
                const start = Math.min(anchor, index);
                const end = Math.max(anchor, index);
                const rangePics = list.slice(start, end + 1).filter(Boolean);
                const merged = (event.ctrlKey || event.metaKey)
                    ? Array.from(new Set([...(this.selectedItems || []), ...rangePics]))
                    : rangePics;
                this.selectedItems = merged;
                this.lastSelectedIndex = index;
                return;
            }
            if (event && (event.ctrlKey || event.metaKey)) {
                const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
                const existingIdx = cur.indexOf(pic);
                if (existingIdx !== -1) {
                    cur.splice(existingIdx, 1);
                } else {
                    cur.push(pic);
                }
                this.selectedItems = cur;
                this.lastSelectedIndex = index;
                return;
            }
            if (this.selectedItems && this.selectedItems.length > 0) {
                this.toggleItemMultiSelect({ file: pic, index, event });
                return;
            }
            this.lastSelectedIndex = index;
            this.keyboardFocusedIndex = index;
            this.switchToCarousel(pic);
        },
        toggleItemMultiSelect(payload) {
            const pic = payload && (payload.file || payload.item);
            if (!pic) return;
            const list = this.filteredPictures || [];
            const idx = payload.index !== undefined ? payload.index : list.indexOf(pic);
            if (payload.event && payload.event.shiftKey && idx !== -1) {
                this.handleImageCardClick(pic, idx, payload.event);
                return;
            }
            const cur = Array.isArray(this.selectedItems) ? [...this.selectedItems] : [];
            const existingIdx = cur.indexOf(pic);
            if (existingIdx !== -1) {
                cur.splice(existingIdx, 1);
            } else {
                cur.push(pic);
            }
            this.selectedItems = cur;
            if (idx !== -1) this.lastSelectedIndex = idx;
        },
        selectAllVisibleItems() {
            this.selectedItems = [...(this.filteredPictures || [])];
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
            for (const pic of this.selectedItems) {
                for (const tag of tagsToAdd) {
                    this.mergeIntoImageTagsMap(pic, [...(this.getKnownTagsForImage(pic) || []), tag]);
                    if (typeof window !== 'undefined' && window.dataService) {
                        await window.dataService.setTag(pic, tag);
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
                const res = await window.dataService.moveItem(file, targetDir);
                if (res && res.success && res.newPath) {
                    const newPath = res.newPath;
                    this.pictures = (this.pictures || []).map(p => p === file ? newPath : p);
                    if (Array.isArray(this.dirFiles)) {
                        this.dirFiles = this.dirFiles.filter(p => p !== file);
                    }
                }
            }
            this.clearMultiSelection();
            const pics = await window.dataService.getMedia('picture');
            if (Array.isArray(pics) && pics.length > 0) {
                this.pictures = [...pics];
            }
            await this.update_files(this.dir || 'files/pictures', true);
            await this.loadImagePlaylists();
        },
        async onBatchDeleteItems(files = null) {
            const list = Array.isArray(files) ? files : [...(this.selectedItems || [])];
            if (list.length === 0 || typeof window === 'undefined' || !window.dataService) return;
            for (const file of list) {
                const res = await window.dataService.deleteItem(file);
                if (res && res.success) {
                    this.pictures = (this.pictures || []).filter(p => p !== file);
                    if (Array.isArray(this.dirFiles)) {
                        this.dirFiles = this.dirFiles.filter(p => p !== file);
                    }
                }
            }
            this.clearMultiSelection();
            await this.update_files(this.dir || 'files/pictures', true);
            await this.loadImagePlaylists();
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
            const targetParent = parentDir || this.dir || 'files/pictures';
            const res = await window.dataService.createFolder(targetParent, folderName);
            const createdPath = res && (res.newPath || res.folderPath);
            if (res && res.success && createdPath) {
                if (!(this.dirs || []).includes(createdPath)) {
                    this.dirs = [...(this.dirs || []), createdPath];
                }
                await this.update_files(this.dir || 'files/pictures', true);
            }
        },
        onContextStartRenameFolder(folderPath) {
            if (!folderPath) return;
            if (this.mode !== 'grid') {
                this.switchToGrid();
            }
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
                this.pictures = (this.pictures || []).map(p => p.startsWith(prefix) ? newPrefix + p.slice(prefix.length) : p);
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.map(p => p.startsWith(prefix) ? newPrefix + p.slice(prefix.length) : p);
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
            }
        },
        async onContextMoveFolder({ folder, targetDir }) {
            if (!folder || !targetDir || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.moveItem(folder, targetDir, true);
            if (res && res.success) {
                this.dirs = (this.dirs || []).filter(d => d !== folder);
                const pics = await window.dataService.getMedia('picture');
                if (Array.isArray(pics) && pics.length > 0) {
                    this.pictures = [...pics];
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
            }
        },
        async onContextDeleteFolder(folder) {
            if (!folder || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.deleteItem(folder, true);
            if (res && res.success) {
                const prefix = folder.replace(/\/+$/, '') + '/';
                this.dirs = (this.dirs || []).filter(d => d !== folder);
                this.pictures = (this.pictures || []).filter(p => !p.startsWith(prefix));
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.filter(p => !p.startsWith(prefix));
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
            }
        },
        
        onContextPlayOpen(pic) {
            if (!pic) return;
            this.switchToCarousel(pic);
        },
        onContextShowDetails(pic) {
            if (!pic) return;
            this.switchToCarousel(pic);
            this.showCarouselDrawer = true;
        },
        onContextStartRename(pic) {
            if (!pic) return;
            if (this.mode !== 'grid') {
                this.switchToGrid();
            }
            const base = this.get_name(pic);
            const dot = base.lastIndexOf('.');
            this.renamingFile = pic;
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

                // Immediately update in-place so the card stays visible at its position
                this.pictures = (this.pictures || []).map(p => p === file ? newPath : p);
                const existingViews = this.getImageViewCount(file);
                if (existingViews > 0) {
                    this.viewCounts = {
                        ...this.viewCounts,
                        [newPath]: existingViews,
                        [newBase]: existingViews
                    };
                }
                const existingTags = this.getTagsForPicture(file);
                if (existingTags && existingTags.length > 0) {
                    this.mergeIntoImageTagsMap(newPath, existingTags);
                }
                if (this.isFileFavorited(file)) {
                    const favMap = { ...this.favoriteImagesMap };
                    delete favMap[file];
                    delete favMap[oldBase];
                    favMap[newPath] = true;
                    favMap[newBase] = true;
                    this.favoriteImagesMap = favMap;
                }
                if (this.activeImage === file) {
                    this.activeImage = newPath;
                }
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.map(p => p === file ? newPath : p);
                }
                const pics = await window.dataService.getMedia('picture');
                if (Array.isArray(pics) && pics.length > 0) {
                    this.pictures = pics.includes(newPath) ? [...pics] : [...pics, newPath];
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
            }
        },
        async onContextMoveItem({ file, targetDir }) {
            if (!file || !targetDir || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.moveItem(file, targetDir);
            if (res && res.success && res.newPath) {
                const newPath = res.newPath;
                this.pictures = (this.pictures || []).map(p => p === file ? newPath : p);
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.filter(p => p !== file);
                }
                if (this.activeImage === file) {
                    this.activeImage = newPath;
                }
                const pics = await window.dataService.getMedia('picture');
                if (Array.isArray(pics) && pics.length > 0) {
                    this.pictures = [...pics];
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
            }
        },
        async onContextDeleteItem(file) {
            if (!file || typeof window === 'undefined' || !window.dataService) return;
            const res = await window.dataService.deleteItem(file);
            if (res && res.success) {
                this.pictures = (this.pictures || []).filter(p => p !== file);
                if (Array.isArray(this.dirFiles)) {
                    this.dirFiles = this.dirFiles.filter(p => p !== file);
                }
                if (this.activeImage === file) {
                    this.switchToGrid();
                }
                await this.update_files(this.dir || 'files/pictures', true);
                await this.loadImagePlaylists();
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
            const pl = (this.image_playlists || []).find(p => p.id === playlistId);
            if (!pl) return;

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
                await this.saveImagePlaylists(this.image_playlists);
                return;
            }

            if (pl.is_meta || pl.is_smart) return;
            if (!Array.isArray(pl.images)) pl.images = [];
            if (Array.isArray(target)) {
                for (const f of target) {
                    if (f && !pl.images.includes(f)) {
                        pl.images.push(f);
                    }
                }
            } else {
                const idx = pl.images.indexOf(target);
                if (idx !== -1) {
                    pl.images.splice(idx, 1);
                } else {
                    pl.images.push(target);
                }
            }
            await this.saveImagePlaylists(this.image_playlists);
        },
        async createPlaylistAndAdd(target, explicitName = '') {
            const name = (String(explicitName || '') || this.plContextMenu.newPlaylistName || '').trim();
            if (!name) return;
            const isPlTarget = Boolean(target && typeof target === 'object' && target.id);
            const newPl = {
                id: 'ipl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
                name: name,
                is_meta: isPlTarget,
                images: (!isPlTarget && target) ? (Array.isArray(target) ? [...target] : [target]) : [],
                items: isPlTarget ? [{
                    type: 'playlist',
                    playlistId: target.id,
                    name: target.name,
                    playMode: 'once',
                    loopCount: 1
                }] : [],
                createdAt: new Date().toISOString()
            };
            this.image_playlists.push(newPl);
            await this.saveImagePlaylists(this.image_playlists);
            this.plContextMenu.newPlaylistName = '';
            this.plContextMenu.showCreateInput = false;
        },
        isPlaylistContainingFile(playlistId, target) {
            if (!playlistId || !target) return false;
            const pl = (this.image_playlists || []).find(p => p.id === playlistId);
            if (!pl) return false;
            if (typeof target === 'object' && target.id) {
                return Boolean(Array.isArray(pl.items) && pl.items.some(it => it.type === 'playlist' && it.playlistId === target.id));
            }
            return Boolean(Array.isArray(pl.images) && pl.images.includes(target));
        },

        addTag() {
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
            this.currentTags = this.currentTags.filter(t => t !== tag);
            if (String(tag || '').toLowerCase() === 'favorited' && this.currentImage) {
                const newFavMap = { ...this.favoriteImagesMap };
                delete newFavMap[this.currentImage];
                delete newFavMap[this.normalizeFavKey(this.currentImage)];
                this.favoriteImagesMap = newFavMap;
            }
            const nextMap = { ...(this.imageTagsMap || {}) };
            const curKey = this.currentImage;
            const normKey = curKey ? String(curKey).replace(/\\/g, '/').replace(/^\/+/, '') : '';
            const base = this.get_name(this.currentImage);
            const keys = new Set([curKey, normKey, base, base ? base.toLowerCase() : ''].filter(Boolean));
            for (const k of keys) {
                if (Array.isArray(nextMap[k])) {
                    nextMap[k] = nextMap[k].filter(t => t !== tag);
                }
            }
            this.imageTagsMap = nextMap;

            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.removeTag === 'function') {
                window.dataService.removeTag(this.currentImage, tag);
            } else if (typeof socket !== 'undefined' && socket.send) {
                const msg = JSON.stringify({
                    arg: 'R_TAG',
                    path: this.currentImage,
                    tag: tag
                });
                socket.send(msg);
            }
        }
    },
    template: `
        <div class="image-browser">
            <!-- Top Control Bar (Hidden when in full application window slideshow) -->
            <div v-if="mode !== 'slideshow'" class="control_bar_container">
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
                            <!-- Inline Playlist Breadcrumb Tag -->
                            <span v-if="selectedPlaylistId || isViewingFavorites" class="breadcrumb-item breadcrumb-playlist-tag" style="display: inline-flex; align-items: center; gap: 4px; margin-left: 6px;">
                                <span class="breadcrumb-separator">›</span>
                                <span class="breadcrumb-link current" style="color: #60a5fa; font-weight: 600;">
                                    {{ (selectedPlaylistId === 'favorites' || isViewingFavorites) ? '★ Favorites' : (currentPlaylist ? currentPlaylist.name : 'Image Playlist') }}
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

                        <!-- 2. Image Browser (Active Mode) -->
                        <button
                            type="button"
                            class="toolbar-fav-btn active"
                            aria-label="Image Browser (Active)"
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
                            @click="$emit('go-audio')"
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
                            @click="$emit('go-shuffle')"
                            aria-label="Shuffle Mode"
                            title="Shuffle Mode"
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
                            :aria-label="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Images)'"
                            :title="isViewingFavorites ? 'Viewing Favorites (Click to show all)' : 'Favorites (View Favorited Images)'"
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

                        <!-- Mode Toggle (Grid / Carousel / Slideshow) -->
                        <div class="mode-toggle">
                            <button 
                                :class="{ active: mode === 'grid' }" 
                                @click="switchToGrid"
                                title="Grid View"
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M3 3h8v8H3V3zm0 10h8v8H3v-8zm10-10h8v8h-8V3zm0 10h8v8h-8v-8z"/>
                                </svg>
                                Grid
                            </button>
                            <button 
                                :class="{ active: mode === 'carousel' }" 
                                @click="switchToCarousel(currentIndex)"
                                title="Traditional Carousel View (with tags & details)"
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                                </svg>
                                Carousel
                            </button>
                            <button 
                                :class="{ active: mode === 'slideshow' }" 
                                @click="startSlideshow(selectedPlaylistId || (isViewingFavorites ? 'favorites' : null), false)"
                                title="Full-Window Slideshow Mode"
                            >
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M8 5v14l11-7z"/>
                                </svg>
                                Slideshow
                            </button>
                        </div>
                    </div>

                    <!-- Card Scaling Options Slider (Grid Mode) -->
                    <div v-if="mode === 'grid'" class="card-scale-control" title="Adjust Image Card Size">
                        <span class="scale-label">Size</span>
                        <input 
                            type="range" 
                            min="110" 
                            max="320" 
                            step="10" 
                            v-model.number="cardScale" 
                            @input="saveCardScale"
                            class="scale-slider"
                        >
                        <span class="scale-val">{{ cardScale }}px</span>
                    </div>

                    <!-- Sorting Controls -->
                    <div v-if="mode === 'grid'" class="sort-controls-container">
                        <select class="sort-select" v-model="sortSelection" @change="onSortChange" title="Sort Images">
                            <option v-if="selectedPlaylistId && selectedPlaylistId !== 'favorites' && currentPlaylist && !currentPlaylist.is_meta" value="playlist_order">Playlist Order</option>
                            <option value="name_asc">Name (A → Z)</option>
                            <option value="name_desc">Name (Z → A)</option>
                            <option value="views_desc">Views (High → Low)</option>
                            <option value="views_asc">Views (Low → High)</option>
                            <option value="random">Random</option>
                        </select>
                    </div>

                    <!-- Enhanced Search (Filename & Tags) -->
                    <div class="search-bar-container">
                        <select class="search-mode-select" v-model="searchMode" title="Search Scope">
                            <option value="all">All</option>
                            <option value="filename">Filename</option>
                            <option value="tags">Tags</option>
                        </select>
                        <div class="search-input-wrapper">
                            <input
                                type="text"
                                class="search-input"
                                placeholder="Search pictures..."
                                v-model="searchQuery"
                                @input="onSearchChange"
                            >
                            <button v-if="searchQuery" class="search-clear-btn" @click="searchQuery = ''; onSearchChange()" title="Clear">✕</button>
                        </div>
                    </div>

                    <!-- Image Count Badge -->
                    <div class="image-count-badge">
                        {{ filteredPictures.length }} images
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

            <!-- Grid Mode with Shared Minimalist Image Playlists Sidebar -->
            <div v-show="mode === 'grid'" :class="{ 'is-hidden': mode !== 'grid' }" class="image-browser-main-layout">
                <playlist-sidebar
                    :collapsed="isPlaylistSidebarCollapsed"
                    media-mode="image"
                    all-items-label="All Images"
                    :all-items-count="pictures.length"
                    :favorites-count="favoritedPictures.length"
                    :playlists="allPlaylistsForSidebar"
                    :selected-playlist-id="selectedPlaylistId"
                    :is-viewing-favorites="isViewingFavorites"
                    :active-count="(currentPlaylist && currentPlaylist.is_meta) ? getMetaPlaylistSummary(currentPlaylist).totalItems : filteredPictures.length"
                    :show-active-bar="true"
                    :all-playlist-id-value="null"
                    media-unit-label="images"
                    :get-meta-summary-fn="getMetaPlaylistSummary"
                    @toggle-collapse="togglePlaylistSidebar"
                    @select-playlist="({ id, isFavorites }) => selectPlaylist(id, isFavorites)"
                    @create-playlist="createImagePlaylist"
                    @delete-playlist="deleteImagePlaylist"
                    @add-playlist-to-playlist="({ event, playlist }) => openPlaylistToPlaylistMenu(event, playlist)"
                    @play-active="startSlideshow(selectedPlaylistId || 'favorites', false)"
                    @shuffle-active="startSlideshow(selectedPlaylistId || 'favorites', true)"
                    @close-active="selectPlaylist(null, false)"
                ></playlist-sidebar>

                <!-- Main Grid Content Area -->
                <div class="file-browser-content image-grid-content" style="flex: 1; height: 100%;">

                <!-- 1. Shared Meta Playlist Sequence Inspector & Builder -->
                <meta-playlist-editor
                    v-if="selectedPlaylistId && currentPlaylist && currentPlaylist.is_meta"
                    :playlist="currentPlaylist"
                    :non-meta-playlists="selectableChildPlaylists"
                    :summary-text="getMetaPlaylistSummary(currentPlaylist).text"
                    media-unit-label="images"
                    :get-child-name-fn="getChildPlaylistName"
                    :get-child-count-fn="getChildPlaylistImageCount"
                    @play-sequence="startSlideshow(currentPlaylist.id, false)"
                    @shuffle-sequence="startSlideshow(currentPlaylist.id, true)"
                    @delete-meta="deleteImagePlaylist(currentPlaylist.id)"
                    @add-child="addPlaylistItemToMeta"
                    @remove-child="removeMetaItem"
                    @move-child="moveMetaItem"
                    @reorder-child="onMetaReorder"
                    @update-child="updateMetaItem"
                    @save="saveImagePlaylists"
                ></meta-playlist-editor>

                <!-- 2. Standard Playlist Builder List View with Visible File Thumbnails (No Play Button Next to Images) -->
                <playlist-track-list
                    v-else-if="selectedPlaylistId && selectedPlaylistId !== 'favorites' && currentPlaylist && !currentPlaylist.is_meta"
                    :items="filteredPictures"
                    :playlist="currentPlaylist"
                    :is-viewing-favorites="false"
                    :search-query="searchQuery"
                    :keyboard-focused-index="keyboardFocusedIndex"
                    :can-reorder="!currentPlaylist.is_smart"
                    :show-thumbnails="true"
                    :show-play-button="false"
                    :show-header-banner="true"
                    :banner-title="currentPlaylist.name"
                    media-unit-label="images"
                    :selected-items="selectedItems"
                    count-icon="eye"
                    fallback-thumb="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E"
                    :get-name-fn="get_name"
                    :get-thumb-fn="getThumbUrl"
                    :on-thumb-error-fn="onThumbError"
                    :is-favorited-fn="isFileFavorited"
                    :get-view-count-fn="getImageViewCount"
                    :renaming-item="renamingFile"
                    :rename-value="renamingValue"
                    @submit-rename="onCardSubmitRename"
                    @cancel-rename="onCardCancelRename"
                    @select-item="({ item, index, event }) => { handleImageCardClick(item, index, event); }"
                    @toggle-select-item="toggleItemMultiSelect"
                    @play-item="({ item, index }) => { keyboardFocusedIndex = index; switchToCarousel(item); }"
                    @toggle-favorite="toggleFavorite"
                    @open-pl-menu="({ event, item }) => openPlaylistContextMenu(event, item)"
                    @remove-from-playlist="({ item, playlistId }) => removeImageFromPlaylist(playlistId, item)"
                    @reorder="onPlaylistReorder"
                    @play-playlist="startSlideshow(currentPlaylist.id, false)"
                    @shuffle-playlist="startSlideshow(currentPlaylist.id, true)"
                    @close-playlist="selectPlaylist(null, false)"
                ></playlist-track-list>

                <!-- 3. Modern Image File Card Grid (When Browsing All Images / Favorites) -->
                <div
                    v-else
                    ref="imageGridContainer"
                    class="file_container image_file_container"
                    :style="{
                        '--image-card-size': cardScale + 'px',
                        '--card-min-size': cardScale + 'px',
                        'gridTemplateColumns': 'repeat(auto-fill, minmax(' + cardScale + 'px, 1fr))'
                    }"
                    @scroll="handleScroll"
                    @contextmenu.prevent="openBackgroundContextMenu($event)"
                >
                    <!-- Empty State -->
                    <div v-if="filteredPictures.length === 0 && displayedDirs.length === 0" class="empty-state-centered">
                        <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor" style="opacity: 0.35; margin-bottom: 8px;">
                            <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                        </svg>
                        <p v-if="isViewingFavorites">No favorited pictures found.</p>
                        <p v-else-if="searchQuery">No pictures matching "{{ searchQuery }}"</p>
                        <p v-else>No pictures found in this folder.</p>
                    </div>

                    <!-- Folder Cards in Image Browser -->
                    <div
                        v-for="(folderPath, dIdx) in displayedDirs"
                        :key="folderPath"
                        :id="folderPath"
                        class="filesystem_selectable folder modern-media-card modern-folder-card"
                        :class="{ 'is-renaming-card': renamingFolder === folderPath }"
                        @dblclick="renamingFolder === folderPath ? null : open(folderPath)"
                        @contextmenu.prevent.stop="openFolderContextMenu($event, folderPath)"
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
                        <div class="card-info-bottom" :class="{ 'renaming-active': renamingFolder === folderPath }">
                            <div v-if="renamingFolder === folderPath" class="card-inline-rename-row" @click.stop @dblclick.stop>
                                <input
                                    ref="folderRenameInputEl"
                                    type="text"
                                    class="card-inline-rename-input"
                                    v-model="renamingFolderValue"
                                    placeholder="Folder name..."
                                    @keydown.enter.prevent.stop="commitFolderCardRename(folderPath)"
                                    @keydown.escape.prevent.stop="cancelFolderCardRename"
                                    @blur="commitFolderCardRename(folderPath)"
                                >
                                <button
                                    type="button"
                                    class="card-inline-rename-btn save"
                                    @mousedown.prevent
                                    @click.stop="commitFolderCardRename(folderPath)"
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
                            <p v-else :title="get_name(folderPath)">{{ get_name(folderPath) }}</p>
                        </div>
                    </div>

                    <!-- Shared Modern Image File Cards (v-memo eliminates VNode diffing when toggling sidebar) -->
                    <media-file-card
                        v-for="(pic, index) in visiblePictures"
                        :key="pic"
                        v-memo="[pic, isItemMultiSelected(pic), selectedItems.length > 0, keyboardFocusedIndex === index, isFileFavorited(pic), getImageViewCount(pic), cardScale >= 120, renamingFile === pic]"
                        :file="pic"
                        :title="get_name(pic)"
                        :thumb-src="getThumbUrl(pic)"
                        fallback-thumb="data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E"
                        :is-selected="isItemMultiSelected(pic)"
                        :is-multi-selected="isItemMultiSelected(pic)"
                        :multi-select-mode="selectedItems.length > 0"
                        :is-focused="keyboardFocusedIndex === index"
                        :is-favorited="isFileFavorited(pic)"
                        :view-count="getImageViewCount(pic)"
                        :show-view-count="cardScale >= 120"
                        view-icon="eye"
                        card-type="image"
                        :on-thumb-error-fn="onThumbError"
                        :is-renaming="renamingFile === pic"
                        :rename-value="renamingValue"
                        @click-card="handleImageCardClick(pic, index, $event)"
                        @toggle-select="toggleItemMultiSelect({ file: $event.file, index, event: $event.event })"
                        @dblclick-card="keyboardFocusedIndex = index; switchToCarousel(pic)"
                        @toggle-favorite="toggleFavorite(pic)"
                        @open-pl-menu="openPlaylistContextMenu($event, pic)"
                        @submit-rename="onCardSubmitRename"
                        @cancel-rename="onCardCancelRename"
                    ></media-file-card>

                    <!-- Load More Sentinel -->
                    <div v-if="hasMorePictures" class="load-more-sentinel" @click="loadMorePictures">
                        <span>Loading more pictures ({{ visiblePictures.length }} / {{ filteredPictures.length }})...</span>
                    </div>
                </div>
                </div>
            </div>

            <!-- Traditional Carousel Mode (Main Viewport + Shared Unified Details Panel) -->
            <div v-if="mode === 'carousel'" class="carousel-container" style="flex: 1; display: flex; overflow: hidden; width: 100vw; height: calc(100vh - 56px); margin-top: 56px;">
                <div class="carousel-main" style="flex: 1; display: flex; align-items: center; justify-content: center; position: relative; background: #0d0d1a;">
                    <button
                        class="carousel-nav prev"
                        @click="goToPrevious"
                        :disabled="!hasPrevious"
                        title="Previous (←)"
                    >
                        <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/>
                        </svg>
                    </button>

                    <div
                        class="carousel-image-wrapper zoomable-carousel-stage"
                        :class="{ 'is-zoomed': carouselZoom > 1, 'is-panning': isCarouselPanning }"
                        style="display: flex; align-items: center; justify-content: center; width: calc(100% - 140px); height: calc(100vh - 110px); overflow: hidden; user-select: none;"
                        @wheel.prevent="onCarouselWheel"
                        @mousedown="startCarouselPan"
                        @mousemove="onCarouselPanMove"
                        @mouseup="stopCarouselPan"
                        @mouseleave="stopCarouselPan"
                    >
                        <img
                            v-if="currentImage"
                            :src="getThumbUrl(currentImage)"
                            :alt="currentFileName"
                            class="carousel-image"
                            draggable="false"
                            @dblclick="onCarouselImageDblClick"
                            :style="{
                                transform: 'translate(' + carouselPanX + 'px, ' + carouselPanY + 'px) scale(' + carouselZoom + ')',
                                cursor: carouselZoom > 1 ? (isCarouselPanning ? 'grabbing' : 'grab') : 'zoom-in',
                                transition: isCarouselPanning ? 'none' : 'transform 0.15s ease-out'
                            }"
                        >
                    </div>

                    <button
                        class="carousel-nav next"
                        @click="goToNext(false)"
                        :disabled="!hasNext"
                        title="Next (→)"
                    >
                        <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/>
                        </svg>
                    </button>

                    <!-- Carousel Zoom & Pan Controls Pill -->
                    <div class="carousel-zoom-controls">
                        <button class="zoom-ctrl-btn" @click="zoomCarouselOut" :disabled="carouselZoom <= 1" title="Zoom Out (Scroll Down)">−</button>
                        <span class="zoom-level-readout" @click="resetCarouselZoom" title="Click to reset zoom (100%)">{{ Math.round(carouselZoom * 100) }}%</span>
                        <button class="zoom-ctrl-btn" @click="zoomCarouselIn" :disabled="carouselZoom >= 5" title="Zoom In (Scroll Up)">+</button>
                        <button v-if="carouselZoom > 1 || carouselPanX !== 0 || carouselPanY !== 0" class="zoom-reset-btn" @click="resetCarouselZoom" title="Reset Zoom & Position">Reset</button>
                    </div>

                    <button
                        class="carousel-fullscreen-toggle-btn"
                        @click="startSlideshow(selectedPlaylistId || (isViewingFavorites ? 'favorites' : null), false)"
                        title="Switch to Full-Window Slideshow"
                    >
                        Enter Full-Window Slideshow
                    </button>
                </div>

                <!-- Shared Unified Media Details Panel (Carousel Sidebar) -->
                <media-details-panel
                    :visible="true"
                    title="Image Details"
                    panel-variant="carousel"
                    :show-close-button="true"
                    close-title="Return to Grid (Escape)"
                    :file-name="currentFileName"
                    :file-path="currentImage"
                    :index-label="imageCounter"
                    counter-label="Views"
                    :counter-value="getImageViewCount(currentImage)"
                    counter-icon="eye"
                    :is-favorited="isFileFavorited(currentImage)"
                    :tags="currentTags"
                    :available-tags="availableTags"
                    :is-loading-tags="isLoadingTags"
                    :clickable-tags="true"
                    :member-playlists="currentImagePlaylists"
                    primary-action-label="Start Slideshow"
                    primary-action-icon="▶"
                    :show-add-to-playlist="true"
                    @close="switchToGrid"
                    @toggle-favorite="toggleFavorite(currentImage)"
                    @add-tag="commitTagDirect"
                    @remove-tag="removeTag"
                    @click-tag="filterByTag"
                    @primary-action="startSlideshow(selectedPlaylistId || (isViewingFavorites ? 'favorites' : null), false)"
                    @open-pl-menu="openPlaylistContextMenu($event, currentImage)"
                ></media-details-panel>
            </div>

            <!-- Full-Window Slideshow Mode -->
            <div v-else-if="mode === 'slideshow'"
                class="carousel-container traditional-carousel-stage"
                :class="{ 'controls-hidden': !controlsVisible && !showCarouselDrawer }"
                @mousemove="onCarouselActivity"
                @mousedown="onCarouselActivity"
                @keydown="onCarouselActivity"
                @mouseleave="onCarouselMouseLeave"
            >
                <floating-stage-controls
                    :auto-hidden="!controlsVisible && !showCarouselDrawer"
                    :is-window-maximized="isWindowMaximized"
                    exit-title="Exit Slideshow (Escape)"
                    :title-text="currentFileName"
                    :counter-text="(currentIndex + 1) + ' / ' + filteredPictures.length"
                    :show-play-pause="true"
                    :is-playing="isSlideshowActive"
                    :play-pause-title="isSlideshowActive ? 'Pause Slideshow (Space)' : 'Resume Auto Slideshow (Space)'"
                    :show-prev-next="true"
                    :has-prev="hasPrevious"
                    :has-next="hasNext"
                    :show-speed-selector="true"
                    :speed-options="[2, 4, 6, 8]"
                    :current-speed="slideshowInterval"
                    :show-favorite="true"
                    :is-favorited="isFileFavorited(currentImage)"
                    :show-drawer-toggle="true"
                    :is-drawer-open="showCarouselDrawer"
                    drawer-title="Toggle Image Details"
                    @exit="switchToGrid"
                    @toggle-play="toggleSlideshowPlayback"
                    @prev="goToPrevious"
                    @next="goToNext(false)"
                    @select-speed="setSlideshowInterval"
                    @toggle-favorite="toggleFavorite(currentImage)"
                    @toggle-drawer="toggleCarouselDrawer"
                    @minimize="minimizeWindow"
                    @maximize="maximizeWindow"
                    @close="closeWindow"
                ></floating-stage-controls>

                <div class="carousel-main-viewport">
                    <button
                        class="carousel-nav prev"
                        :class="{ 'fade-out': !controlsVisible && !showCarouselDrawer }"
                        @click="goToPrevious"
                        :disabled="!hasPrevious"
                        title="Previous (←)"
                    >
                        <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/>
                        </svg>
                    </button>

                    <div class="carousel-image-wrapper">
                        <img
                            v-if="currentImage"
                            :src="getThumbUrl(currentImage)"
                            :alt="currentFileName"
                            class="carousel-image"
                        >
                    </div>

                    <button
                        class="carousel-nav next"
                        :class="{ 'fade-out': !controlsVisible && !showCarouselDrawer }"
                        @click="goToNext"
                        :disabled="!hasNext"
                        title="Next (→)"
                    >
                        <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/>
                        </svg>
                    </button>
                </div>

                <!-- Shared Unified Media Details Panel (Slideshow Drawer) -->
                <transition name="drawer-fade">
                    <media-details-panel
                        v-if="showCarouselDrawer"
                        :visible="showCarouselDrawer"
                        title="Image Details"
                        panel-variant="drawer"
                        :show-close-button="true"
                        close-title="Close Details"
                        :file-name="currentFileName"
                        :file-path="currentImage"
                        :index-label="imageCounter"
                        counter-label="Views"
                        :counter-value="getImageViewCount(currentImage)"
                        counter-icon="eye"
                        :is-favorited="isFileFavorited(currentImage)"
                        :tags="currentTags"
                        :available-tags="availableTags"
                        :is-loading-tags="isLoadingTags"
                        :clickable-tags="true"
                        :member-playlists="currentImagePlaylists"
                        :show-add-to-playlist="true"
                        @close="showCarouselDrawer = false"
                        @toggle-favorite="toggleFavorite(currentImage)"
                        @add-tag="commitTagDirect"
                        @remove-tag="removeTag"
                        @click-tag="filterByTag"
                        @open-pl-menu="openPlaylistContextMenu($event, currentImage)"
                    ></media-details-panel>
                </transition>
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
            <div v-if="mode === 'grid' && selectedItems.length > 0" class="multi-select-action-bar" @click.stop>
                <!-- Batch Tag Popover -->
                <div v-if="batchPopoverMode === 'tag'" class="ms-popover-panel" @click.stop>
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                        <strong style="font-size: 0.78rem; color: var(--accent-primary, #60a5fa);">Add Tags to {{ selectedItems.length }} Selected Images</strong>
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
                        Delete <strong>{{ selectedItems.length }} selected image{{ selectedItems.length === 1 ? '' : 's' }}</strong> permanently from disk?
                    </div>
                    <div style="display: flex; justify-content: flex-end; gap: 6px;">
                        <button type="button" class="btn-cancel" @click="batchPopoverMode = null">Cancel</button>
                        <button type="button" class="btn-create btn-danger-confirm" @click="onBatchDeleteItems()">Delete {{ selectedItems.length }} Items</button>
                    </div>
                </div>

                <div class="ms-bar-left">
                    <span class="ms-count-badge">{{ selectedItems.length }} Selected</span>
                    <button type="button" class="ms-action-btn" @click="selectAllVisibleItems()" title="Select all visible images">Select All</button>
                </div>
                <div class="ms-bar-actions">
                    <button type="button" class="ms-action-btn" @click="applyBatchFavorite()" title="Favorite / Unfavorite selected images">
                        <span>★ Favorite</span>
                    </button>
                    <button type="button" class="ms-action-btn" @click="batchPopoverMode = (batchPopoverMode === 'tag' ? null : 'tag')" title="Batch add tags to selected images">
                        <app-icon name="tag" :size="12"></app-icon>
                        <span>+ Tag</span>
                    </button>
                    <button type="button" class="ms-action-btn" @click="openBatchPlaylistMenu($event)" title="Add selected images to playlist">
                        <app-icon name="playlist" :size="12"></app-icon>
                        <span>+ Playlist</span>
                    </button>
                    <button type="button" class="ms-action-btn primary" @click="openBatchMoveModal()" title="Move selected images to another folder">
                        <app-icon name="folder" :size="12"></app-icon>
                        <span>Move...</span>
                    </button>
                    <button type="button" class="ms-action-btn danger" @click="batchPopoverMode = (batchPopoverMode === 'delete' ? null : 'delete')" title="Delete selected images from disk">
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
                :playlists="plContextMenu.targetPlaylist ? image_playlists.filter(p => !p.is_smart && p.id !== plContextMenu.targetPlaylist.id) : nonMetaPlaylists"
                :is-member-fn="isPlaylistContainingFile"
                item-icon="image"
                play-label="Open Image"
                :current-dir="dir || 'files/pictures'"
                root-dir="files/pictures"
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

export { image_browser };
export default image_browser;
if (typeof window !== 'undefined') {
    window.image_browser = image_browser;
}
