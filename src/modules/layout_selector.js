import { WindowControlsGroup } from '../components/WindowControlsGroup.js';
import { AppIcon } from '../components/AppIcon.js';
import { BUILT_IN_EFFECT_PLAYLISTS } from '../effects/effectsOrchestrator.js';

const layout_selector = {
    components: {
        WindowControlsGroup,
        AppIcon
    },
    props: ['nowPlaying', 'collageSize'],
    emits: ['shuffle', 'go-home', 'go-slideshow', 'go-images', 'go-audio', 'go-downloader', 'go-stats', 'go-coyote'],
    data() {
        return {
            isWindowMaximized: false,
            isWindowCollapsed: false,
            user_cell_layouts: [],
            user_effect_presets: [],
            user_effect_playlists: [],
            user_jukebox_presets: [],
            lastSession: null,
            editingLayoutId: null,
            editingLayoutName: '',
            pendingDeleteLayoutId: null,
            _deleteConfirmTimer: null,
            _windowStateHandler: null
        };
    },
    computed: {
        user_layouts: {
            get() {
                return this.user_cell_layouts;
            },
            set(val) {
                this.user_cell_layouts = Array.isArray(val) ? val : [];
            }
        },
        renamingLayoutId: {
            get() {
                return this.editingLayoutId;
            },
            set(val) {
                this.editingLayoutId = val;
            }
        },
        renameLayoutName: {
            get() {
                return this.editingLayoutName;
            },
            set(val) {
                this.editingLayoutName = val;
            }
        }
    },
    mounted() {
        this.loadSavedLayoutsAndPresets();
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
    },
    beforeUnmount() {
        if (this._deleteConfirmTimer) {
            clearTimeout(this._deleteConfirmTimer);
            this._deleteConfirmTimer = null;
        }
        if (typeof window !== 'undefined' && this._windowStateHandler) {
            window.removeEventListener('hypnostation-window-state', this._windowStateHandler);
        }
    },
    methods: {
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
        getCellMediaIconName(cell) {
            if (!cell) return 'sparkles';
            if (cell.media_type === 'photos' || cell.media_type === 'picture') return 'image';
            if (cell.media_type === 'videos' || cell.media_type === 'video') return 'video';
            return 'sparkles';
        },
        getCellSourceBadge(cell) {
            if (!cell || !cell.play_mode) return '';
            const pm = cell.play_mode;
            const mode = (pm.video && pm.video.mode) || pm.mode || 'all_shuffle';
            if (mode === 'tags_shuffle') return 'TAG';
            if (mode === 'playlist_loop' || mode === 'playlist_shuffle') return 'PL';
            return '';
        },
        loadSavedLayoutsAndPresets() {
            const parseOrEmpty = (str) => {
                if (!str) return [];
                try {
                    const p = JSON.parse(str);
                    return Array.isArray(p) ? p : [];
                } catch (e) { return []; }
            };

            if (typeof localStorage !== 'undefined') {
                this.user_cell_layouts = parseOrEmpty(localStorage.getItem('user_cell_layouts'));
                this.user_effect_presets = parseOrEmpty(localStorage.getItem('user_effect_presets'));
                this.user_effect_playlists = parseOrEmpty(localStorage.getItem('user_effect_playlists'));
                this.user_jukebox_presets = parseOrEmpty(localStorage.getItem('user_jukebox_presets'));
                try {
                    const lsSess = localStorage.getItem('hypnostation_last_session');
                    if (lsSess) this.lastSession = JSON.parse(lsSess);
                } catch (_) {}
            }

            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
                if (typeof window.dataService.getLastSession === 'function') {
                    window.dataService.getLastSession().then(sess => {
                        if (sess && sess.layout) this.lastSession = sess;
                    }).catch(() => {});
                }
                window.dataService.getSetting('user_cell_layouts').then(res => {
                    const parsed = parseOrEmpty(res);
                    if (parsed.length > 0) this.user_cell_layouts = parsed;
                }).catch(() => {});
                window.dataService.getSetting('user_effect_presets').then(res => {
                    const parsed = parseOrEmpty(res);
                    if (parsed.length > 0) this.user_effect_presets = parsed;
                }).catch(() => {});
                window.dataService.getSetting('user_effect_playlists').then(res => {
                    const parsed = parseOrEmpty(res);
                    if (parsed.length > 0) this.user_effect_playlists = parsed;
                }).catch(() => {});
                window.dataService.getSetting('user_jukebox_presets').then(res => {
                    const parsed = parseOrEmpty(res);
                    if (parsed.length > 0) this.user_jukebox_presets = parsed;
                }).catch(() => {});
            }
        },
        loadLayouts() {
            return this.loadSavedLayoutsAndPresets();
        },
        persistLayouts() {
            const serialized = JSON.stringify(this.user_cell_layouts);
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem('user_cell_layouts', serialized);
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('user_cell_layouts', serialized).catch(() => {});
            }
        },
        getEffectPlaylistName(layout) {
            if (!layout) return null;
            const plId = layout.effect_playlist_id || (String(layout.master_preset_id || '').startsWith('playlist:') ? String(layout.master_preset_id).slice('playlist:'.length) : null);
            if (!plId) return null;
            const allPlaylists = [...(BUILT_IN_EFFECT_PLAYLISTS || []), ...(this.user_effect_playlists || [])];
            const found = allPlaylists.find(p => p.id === plId);
            return found ? found.name.replace(/^[^\w]+/, '').trim() : 'Stage Arc';
        },
        getEffectPresetName(idOrLayout) {
            if (!idOrLayout) return null;
            const id = typeof idOrLayout === 'object'
                ? (idOrLayout.global_effect_preset_id || idOrLayout.master_preset_id)
                : idOrLayout;
            if (!id || id === 'none' || String(id).startsWith('playlist:')) return null;
            const builtIn = {
                'calm_flow': 'Calm Flow',
                'deep_trance': 'Deep Trance',
                'void_immersion': 'Void Immersion',
                'starter_ambient_focus': 'Ambient Focus',
                'starter_deep_sync': 'Deep Sync & Pulse',
                'preset_1': 'Subtle Flow',
                'preset_2': 'Balanced Pulse',
                'preset_3': 'Deep Immersion'
            };
            if (builtIn[id]) return builtIn[id];
            const found = (this.user_effect_presets || []).find(p => p.id === id || p.name === id);
            return found ? found.name : null;
        },
        getJukeboxPresetName(id) {
            if (!id) return null;
            const found = (this.user_jukebox_presets || []).find(p => p.id === id);
            return found ? found.name : 'Jukebox';
        },
        createNewLayout() {
            this.$emit('shuffle', ['layout_editor', { newLayout: true }]);
        },
        startSingleCellLayout() {
            this.createNewLayout();
        },
        selectLayout(layout) {
            if (this.editingLayoutId === layout.id) return;
            this.$emit('shuffle', ['layout_editor', layout]);
        },
        openSavedLayout(layout) {
            if (this.editingLayoutId === layout.id) return;
            this._rememberLastSession(layout, 'layout_editor');
            this.$emit('shuffle', ['layout_editor', layout]);
        },
        playSavedLayout(layout) {
            if (this.editingLayoutId === layout.id) return;
            this._rememberLastSession(layout, 'layout_player');
            this.$emit('shuffle', ['layout_player', layout]);
        },
        _rememberLastSession(layout, mode = 'layout_editor') {
            if (!layout) return;
            const sess = { layout, mode, savedAt: Date.now() };
            this.lastSession = sess;
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.saveLastSession === 'function') {
                window.dataService.saveLastSession(sess).catch(() => {});
            } else if (typeof localStorage !== 'undefined') {
                try { localStorage.setItem('hypnostation_last_session', JSON.stringify(sess)); } catch (_) {}
            }
        },
        resumeLastSession() {
            if (!this.lastSession || !this.lastSession.layout) return;
            const targetView = this.lastSession.mode === 'layout_player' ? 'layout_player' : 'layout_editor';
            this.$emit('shuffle', [targetView, this.lastSession.layout]);
        },
        dismissLastSession(event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            this.lastSession = null;
            if (typeof localStorage !== 'undefined') {
                try { localStorage.removeItem('hypnostation_last_session'); } catch (_) {}
            }
            if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
                window.dataService.setSetting('hypnostation_last_session', '').catch(() => {});
            }
        },
        startRenameLayout(layout, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (!layout) return;
            this.editingLayoutId = layout.id;
            this.editingLayoutName = layout.name || '';
        },
        saveRenameLayout(layout, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (!layout) return;
            const trimmed = (this.editingLayoutName || '').trim();
            if (trimmed) {
                layout.name = trimmed;
                this.persistLayouts();
            }
            this.editingLayoutId = null;
            this.editingLayoutName = '';
        },
        cancelRenameLayout(event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            this.editingLayoutId = null;
            this.editingLayoutName = '';
        },
        duplicateLayout(layout, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (!layout) return;
            const copy = JSON.parse(JSON.stringify(layout));
            copy.id = 'layout_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
            copy.name = (layout.name || 'Layout') + ' (Copy)';
            copy.createdAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const idx = this.user_cell_layouts.findIndex(l => l.id === layout.id);
            if (idx !== -1) {
                this.user_cell_layouts.splice(idx + 1, 0, copy);
            } else {
                this.user_cell_layouts.push(copy);
            }
            this.persistLayouts();
        },
        duplicateSavedLayout(layout, event) {
            return this.duplicateLayout(layout, event);
        },
        requestDeleteLayout(id, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteLayoutId = id;
            this._deleteConfirmTimer = setTimeout(() => {
                this._deleteConfirmTimer = null;
                if (this.pendingDeleteLayoutId === id) {
                    this.pendingDeleteLayoutId = null;
                }
            }, 4000);
        },
        confirmDeleteLayout(id, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteLayoutId = null;
            this.deleteLayout(id, event);
        },
        cancelDeleteLayout(event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteLayoutId = null;
        },
        deleteLayout(id, event) {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
            this.user_cell_layouts = this.user_cell_layouts.filter(l => l.id !== id);
            if (this.editingLayoutId === id) {
                this.editingLayoutId = null;
                this.editingLayoutName = '';
            }
            if (this.pendingDeleteLayoutId === id) {
                this.pendingDeleteLayoutId = null;
            }
            this.persistLayouts();
        },
        deleteSavedLayout(id, event) {
            return this.deleteLayout(id, event);
        }
    },
    template: `
        <div class="shufflemode-selector-wrapper">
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
                                <span class="breadcrumb-link" style="color: var(--text-primary); font-weight: 600;">Shuffle Mode</span>
                            </span>
                        </div>
                    </div>

                    <!-- Unified Navigation Toolbar -->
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

                        <!-- 4. Shuffle Mode (Active) -->
                        <button
                            type="button"
                            class="toolbar-fav-btn active"
                            aria-label="Shuffle Mode Layouts (Active)"
                            title="Shuffle Mode Layouts (Active)"
                        >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                            </svg>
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

            <!-- User Created Cell Layouts & Creation Hub -->
            <div class="shufflemode-hub-container">
                <div class="shufflemode-hub-header">
                    <h2>Custom Cell Layouts</h2>
                    <p>Select a saved layout arrangement or create a new custom layout</p>
                </div>

                <div class="shufflemode-hub-grid">
                    <!-- Sprint 4: Resume Last Session Card -->
                    <div
                        v-if="lastSession && lastSession.layout"
                        class="hub-action-card saved-layout-card resume-last-session-card"
                        @click="resumeLastSession()"
                        title="Resume your most recent stage session"
                        style="border-color: var(--accent-primary); box-shadow: 0 0 0 1px var(--accent-glow);"
                    >
                        <div class="saved-card-top-row">
                            <span class="saved-cell-count-badge" style="background: var(--accent-gradient); color: var(--text-on-accent);">
                                ↺ Resume Last Session
                            </span>
                            <button
                                type="button"
                                class="saved-card-del-btn"
                                @click.stop="dismissLastSession($event)"
                                aria-label="Dismiss Resume Card"
                                title="Dismiss Resume Card"
                            >✕</button>
                        </div>
                        <h3>{{ lastSession.layout.name || 'Previous Stage Session' }}</h3>
                        <p>
                            {{ (lastSession.layout.cells || []).length || 1 }}
                            {{ ((lastSession.layout.cells || []).length || 1) === 1 ? 'Cell' : 'Cells' }}
                            • {{ lastSession.mode === 'layout_player' ? 'Player Mode' : 'Editor Mode' }}
                        </p>
                        <button type="button" class="btn-pl-control btn-pl-play" style="margin-top: 14px; pointer-events: none;">
                            ▶ Resume Session
                        </button>
                    </div>

                    <!-- Create New Layout Card -->
                    <div class="hub-action-card create-new-card" @click="createNewLayout()" title="Start with a single cell and customize">
                        <div class="create-new-plus-icon">+</div>
                        <h3>Create New Layout</h3>
                        <p>Start with a single full-screen cell and subdivide horizontally or vertically</p>
                        <button class="btn-pl-control btn-pl-play" style="margin-top: 14px; pointer-events: none;">+ Start New Layout</button>
                    </div>

                    <!-- User Saved Layouts -->
                    <div 
                        v-for="layout in user_cell_layouts" 
                        :key="layout.id" 
                        class="hub-action-card saved-layout-card"
                        @click="openSavedLayout(layout)"
                    >
                        <div class="saved-card-top-row">
                            <span class="saved-cell-count-badge">{{ (layout.cells || []).length }} {{ (layout.cells || []).length === 1 ? 'Cell' : 'Cells' }}</span>
                            <div class="saved-card-actions-group" @click.stop>
                                <template v-if="pendingDeleteLayoutId === layout.id">
                                    <button
                                        type="button"
                                        class="pl-del-confirm-btn"
                                        @click.stop="confirmDeleteLayout(layout.id, $event)"
                                        title="Confirm permanent deletion of this layout"
                                        style="background: var(--danger-bg, rgba(239, 68, 68, 0.25)); color: var(--danger-text, #fca5a5); border: 1px solid var(--danger-border, rgba(239, 68, 68, 0.55)); border-radius: 4px; padding: 1px 6px; font-size: 0.68rem; font-weight: 700; cursor: pointer;"
                                    >Delete?</button>
                                    <button
                                        type="button"
                                        class="pl-del-cancel-btn"
                                        @click.stop="cancelDeleteLayout($event)"
                                        title="Cancel deletion"
                                        style="background: transparent; color: var(--text-muted); border: none; padding: 1px 4px; font-size: 0.72rem; cursor: pointer;"
                                    >✕</button>
                                </template>
                                <template v-else>
                                    <button type="button" class="saved-card-action-btn" @click.stop="startRenameLayout(layout, $event)" aria-label="Rename Layout" title="Rename Layout">✎</button>
                                    <button type="button" class="saved-card-action-btn" @click.stop="duplicateLayout(layout, $event)" aria-label="Duplicate Layout" title="Duplicate Layout">⧉</button>
                                    <button type="button" class="saved-card-del-btn" @click.stop="requestDeleteLayout(layout.id, $event)" aria-label="Delete Layout" title="Delete Layout (2-step confirmation)">✕</button>
                                </template>
                            </div>
                        </div>

                        <div v-if="editingLayoutId === layout.id" class="layout-rename-row" @click.stop>
                            <input
                                type="text"
                                class="layout-rename-input"
                                v-model="editingLayoutName"
                                placeholder="Layout name..."
                                @keydown.enter.stop="saveRenameLayout(layout, $event)"
                                @keydown.escape.stop="cancelRenameLayout($event)"
                                autofocus
                            >
                            <button class="btn-create" style="padding: 4px 8px; font-size: 0.72rem;" @click.stop="saveRenameLayout(layout, $event)">Save</button>
                            <button class="btn-cancel" style="padding: 4px 6px; font-size: 0.72rem;" @click.stop="cancelRenameLayout($event)">✕</button>
                        </div>
                        <h3 v-else>{{ layout.name }}</h3>

                        <!-- Enhanced Miniature Visualization of Cell Splits & Media Badges -->
                        <div class="hub-mini-layout-preview">
                            <div 
                                v-for="(c, cIdx) in layout.cells" 
                                :key="c.id || cIdx" 
                                class="hub-mini-rect"
                                :class="'media-' + getCellMediaIconName(c)"
                                :style="{ left: c.x + '%', top: c.y + '%', width: c.w + '%', height: c.h + '%' }"
                            >
                                <span class="hub-mini-cell-num">#{{ cIdx + 1 }}</span>
                                <app-icon :name="getCellMediaIconName(c)" :size="12"></app-icon>
                                <span v-if="getCellSourceBadge(c)" class="hub-mini-source-tag">{{ getCellSourceBadge(c) }}</span>
                            </div>
                        </div>

                        <div class="saved-card-meta-row" style="flex-wrap: wrap;">
                            <span v-if="getEffectPlaylistName(layout)" class="meta-chip playlist-chip" style="display: inline-flex; align-items: center; gap: 4px;" :title="'Effect Preset Playlist: ' + getEffectPlaylistName(layout)">
                                <app-icon name="playlist" :size="11"></app-icon>
                                <span>{{ getEffectPlaylistName(layout) }}</span>
                            </span>
                            <span v-else-if="getEffectPresetName(layout)" class="meta-chip preset-chip" :title="'Global Effect Preset: ' + getEffectPresetName(layout)">★ {{ getEffectPresetName(layout) }}</span>
                            <span v-if="layout.jukebox_preset_id" class="meta-chip jukebox-chip" style="display: inline-flex; align-items: center; gap: 4px;" :title="'Jukebox Preset: ' + getJukeboxPresetName(layout.jukebox_preset_id)">
                                <app-icon name="headphones" :size="11"></app-icon>
                                <span>{{ getJukeboxPresetName(layout.jukebox_preset_id) }}</span>
                            </span>
                            <span class="meta-date">{{ layout.createdAt || 'Saved' }}</span>
                        </div>

                        <div style="display: flex; align-items: center; gap: 8px; width: 100%; margin-top: 12px;">
                            <button
                                class="btn-pl-control btn-pl-play"
                                style="flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px;"
                                @click.stop="playSavedLayout(layout)"
                                title="Play layout in minimalist Layout Player"
                            >
                                <span>▶</span>
                                <span>Play</span>
                            </button>
                            <button
                                class="btn-pl-control"
                                style="flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 6px;"
                                @click.stop="openSavedLayout(layout)"
                                title="Open layout in full Layout Editor"
                            >
                                <app-icon name="sliders" :size="13"></app-icon>
                                <span>Edit Layout</span>
                            </button>
                        </div>
                    </div>
                </div>

                <div v-if="user_cell_layouts.length === 0" class="hub-empty-state-notice" style="display: flex; align-items: center; justify-content: center; gap: 8px;">
                    <app-icon name="bulb" :size="15"></app-icon>
                    <span>Tip: Click <strong>"Create New Layout"</strong> to start with a single cell, then right-click any cell to subdivide it horizontally or vertically and save your arrangement.</span>
                </div>
            </div>
        </div>
    `
};

const shufflemode_selector = layout_selector;
export { layout_selector, shufflemode_selector };
export default layout_selector;
if (typeof window !== 'undefined') {
    window.layout_selector = layout_selector;
    window.shufflemode_selector = layout_selector;
}
