export const PlaylistSidebar = {
    name: 'PlaylistSidebar',
    props: {
        collapsed: { type: Boolean, default: true },
        mediaMode: { type: String, default: 'video' }, // 'video' | 'image' | 'audio'
        allItemsLabel: { type: String, default: 'All Items' },
        allItemsCount: { type: Number, default: 0 },
        favoritesCount: { type: Number, default: 0 },
        playlists: { type: Array, default: () => [] },
        selectedPlaylistId: { type: String, default: null },
        isViewingFavorites: { type: Boolean, default: false },
        activeCount: { type: Number, default: 0 },
        showActiveBar: { type: Boolean, default: true },
        allPlaylistIdValue: { type: String, default: null }, // null for video/image, 'all' for audio
        mediaUnitLabel: { type: String, default: 'items' },
        getMetaSummaryFn: { type: Function, default: null },
        getSmartCountFn: { type: Function, default: null }
    },
    emits: [
        'toggle-collapse',
        'select-playlist',
        'create-playlist',
        'delete-playlist',
        'add-playlist-to-playlist',
        'play-active',
        'shuffle-active',
        'close-active'
    ],
    data() {
        let smartCollapsed = false;
        let tagsCollapsed = true;
        if (typeof localStorage !== 'undefined') {
            try {
                const rawSmart = localStorage.getItem('hypnostation_sidebar_smart_collapsed');
                if (rawSmart !== null) smartCollapsed = rawSmart === '1' || rawSmart === 'true';
                const rawTags = localStorage.getItem('hypnostation_sidebar_tags_collapsed');
                if (rawTags !== null) tagsCollapsed = rawTags === '1' || rawTags === 'true';
            } catch (_) {}
        }
        return {
            showCreatePlaylistForm: false,
            newPlaylistName: '',
            pendingDeleteId: null,
            _deleteConfirmTimer: null,
            smartSectionCollapsed: smartCollapsed,
            tagsSectionCollapsed: tagsCollapsed,
            tagFilterQuery: ''
        };
    },
    watch: {
        selectedPlaylistId(newId) {
            if (!newId) return;
            if ((this.tagPlaylists || []).some(p => p && p.id === newId)) {
                this.tagsSectionCollapsed = false;
            } else if ((this.smartPlaylists || []).some(p => p && p.id === newId)) {
                this.smartSectionCollapsed = false;
            }
        }
    },
    beforeUnmount() {
        if (this._deleteConfirmTimer) {
            clearTimeout(this._deleteConfirmTimer);
            this._deleteConfirmTimer = null;
        }
    },
    computed: {
        isAllSelected() {
            if (this.isViewingFavorites || this.selectedPlaylistId === 'favorites') return false;
            return this.selectedPlaylistId === this.allPlaylistIdValue;
        },
        isFavoritesSelected() {
            return Boolean(this.isViewingFavorites || this.selectedPlaylistId === 'favorites');
        },
        hasActiveSelection() {
            return Boolean(this.isFavoritesSelected || (this.selectedPlaylistId && this.selectedPlaylistId !== this.allPlaylistIdValue));
        },
        currentPlaylistObj() {
            if (!this.selectedPlaylistId || this.selectedPlaylistId === 'favorites' || this.selectedPlaylistId === this.allPlaylistIdValue) {
                return null;
            }
            return (this.playlists || []).find(p => p.id === this.selectedPlaylistId) || null;
        },
        manualPlaylists() {
            return (this.playlists || []).filter(p => p && !p.is_smart && !p.is_tag_playlist);
        },
        smartPlaylists() {
            return (this.playlists || []).filter(p => p && p.is_smart && !p.is_tag_playlist);
        },
        tagPlaylists() {
            return (this.playlists || []).filter(p => p && p.is_tag_playlist);
        },
        filteredTagPlaylists() {
            const q = String(this.tagFilterQuery || '').trim().toLowerCase().replace(/^#/, '');
            if (!q) return this.tagPlaylists;
            return this.tagPlaylists.filter(p => {
                const label = String(p.tagName || p.name || '').toLowerCase();
                return label.includes(q);
            });
        },
        activeBarTitle() {
            if (this.isFavoritesSelected) return 'Favorites';
            if (this.currentPlaylistObj) return this.currentPlaylistObj.name;
            return 'Playlist';
        }
    },
    methods: {
        toggleNewForm() {
            this.showCreatePlaylistForm = !this.showCreatePlaylistForm;
            if (this.showCreatePlaylistForm) {
                this.$nextTick(() => {
                    if (this.$refs.newPlaylistNameInput) {
                        this.$refs.newPlaylistNameInput.focus();
                    }
                });
            }
        },
        toggleSmartSection() {
            this.smartSectionCollapsed = !this.smartSectionCollapsed;
            if (typeof localStorage !== 'undefined') {
                try {
                    localStorage.setItem('hypnostation_sidebar_smart_collapsed', this.smartSectionCollapsed ? '1' : '0');
                } catch (_) {}
            }
        },
        toggleTagsSection() {
            this.tagsSectionCollapsed = !this.tagsSectionCollapsed;
            if (typeof localStorage !== 'undefined') {
                try {
                    localStorage.setItem('hypnostation_sidebar_tags_collapsed', this.tagsSectionCollapsed ? '1' : '0');
                } catch (_) {}
            }
        },
        submitNewPlaylist() {
            const name = (this.newPlaylistName || '').trim();
            if (!name) return;
            this.$emit('create-playlist', name);
            this.newPlaylistName = '';
            this.showCreatePlaylistForm = false;
        },
        getPlaylistItemCount(pl) {
            if (!pl) return 0;
            if (pl.is_smart) {
                if (typeof pl.itemCount === 'number' && Number.isFinite(pl.itemCount)) {
                    return pl.itemCount;
                }
                if (this && typeof this.getSmartCountFn === 'function') {
                    return this.getSmartCountFn(pl);
                }
                return '⚡';
            }
            if (pl.is_meta) return Array.isArray(pl.items) ? pl.items.length : 0;
            const arr = pl.videos || pl.images || pl.sounds || [];
            return Array.isArray(arr) ? arr.length : 0;
        },
        getMetaSummary(pl) {
            if (typeof this.getMetaSummaryFn === 'function') {
                return this.getMetaSummaryFn(pl);
            }
            return { runtime: '0m', totalItems: 0 };
        },
        requestDeletePlaylist(plId) {
            if (!plId) return;
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteId = plId;
            this._deleteConfirmTimer = setTimeout(() => {
                this._deleteConfirmTimer = null;
                if (this.pendingDeleteId === plId) {
                    this.pendingDeleteId = null;
                }
            }, 5000);
        },
        confirmDeletePlaylist(plId) {
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteId = null;
            this.$emit('delete-playlist', plId);
        },
        cancelDeletePlaylist() {
            if (this._deleteConfirmTimer) {
                clearTimeout(this._deleteConfirmTimer);
                this._deleteConfirmTimer = null;
            }
            this.pendingDeleteId = null;
        }
    },
    template: `
        <div class="playlist-sidebar-host" style="display: contents;">
            <div
                class="video-playlists-sidebar image-playlists-sidebar audio-playlists-sidebar minimalist-playlist-sidebar"
                :class="{ 'collapsed': collapsed }"
            >
                <div class="sidebar-header">
                    <h4>Playlists</h4>
                    <div style="display: flex; align-items: center; gap: 4px;">
                        <button
                            class="add-pl-btn"
                            @click="toggleNewForm"
                            title="Create Playlist"
                        >
                            {{ showCreatePlaylistForm ? '✕' : '+ New' }}
                        </button>
                        <button
                            class="sidebar-collapse-btn"
                            @click="$emit('toggle-collapse')"
                            title="Collapse Playlists Sidebar"
                        >
                            «
                        </button>
                    </div>
                </div>

                <!-- Active Playlist Bar -->
                <div v-if="showActiveBar && hasActiveSelection" class="sidebar-active-playlist-bar">
                    <div class="sidebar-pl-bar-info">
                        <span class="sidebar-pl-bar-name">{{ activeBarTitle }}</span>
                        <span class="sidebar-pl-bar-count">({{ activeCount }})</span>
                    </div>
                    <div class="sidebar-pl-bar-actions">
                        <button class="sidebar-pl-btn play" @click.stop="$emit('play-active')" title="Play All">
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                            Play
                        </button>
                        <button class="sidebar-pl-btn shuffle" @click.stop="$emit('shuffle-active')" title="Shuffle">
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
                            Shuffle
                        </button>
                        <button class="sidebar-pl-btn close" @click.stop="$emit('close-active')" title="Close Playlist View">
                            ✕
                        </button>
                    </div>
                </div>

                <!-- Playlist Creation Form -->
                <div v-if="showCreatePlaylistForm" class="create-playlist-form">
                    <input
                        ref="newPlaylistNameInput"
                        type="text"
                        v-model="newPlaylistName"
                        placeholder="Playlist name..."
                        class="pl-input"
                        @keydown.enter="submitNewPlaylist"
                        @keydown.escape="showCreatePlaylistForm = false"
                    >
                    <div class="create-pl-actions">
                        <button class="btn-create" @click="submitNewPlaylist" :disabled="!newPlaylistName.trim()">Create</button>
                        <button class="btn-cancel" @click="showCreatePlaylistForm = false">Cancel</button>
                    </div>
                </div>

                <!-- Playlists List -->
                <div class="playlists-list">
                    <!-- All Media Item -->
                    <div
                        class="playlist-item"
                        role="button"
                        tabindex="0"
                        :class="{ active: isAllSelected }"
                        @click="$emit('select-playlist', { id: allPlaylistIdValue, isFavorites: false })"
                        @keydown.enter.prevent="$emit('select-playlist', { id: allPlaylistIdValue, isFavorites: false })"
                        @keydown.space.prevent="$emit('select-playlist', { id: allPlaylistIdValue, isFavorites: false })"
                    >
                        <span class="pl-minimal-icon">
                            <svg v-if="mediaMode === 'video'" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                            </svg>
                            <svg v-else-if="mediaMode === 'image'" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                            </svg>
                            <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                            </svg>
                        </span>
                        <span class="pl-name">{{ allItemsLabel }}</span>
                        <span class="pl-count">{{ allItemsCount }}</span>
                    </div>

                    <!-- Favorites Item -->
                    <div
                        class="playlist-item"
                        role="button"
                        tabindex="0"
                        :class="{ active: isFavoritesSelected }"
                        @click="$emit('select-playlist', { id: 'favorites', isFavorites: true })"
                        @keydown.enter.prevent="$emit('select-playlist', { id: 'favorites', isFavorites: true })"
                        @keydown.space.prevent="$emit('select-playlist', { id: 'favorites', isFavorites: true })"
                    >
                        <div class="pl-item-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%;">
                            <div style="display: flex; align-items: center; gap: 8px; overflow: hidden;">
                                <span class="pl-minimal-icon fav-star" :class="{ active: isFavoritesSelected }">★</span>
                                <span class="pl-name">Favorites</span>
                            </div>
                            <span class="pl-count">{{ favoritesCount }}</span>
                        </div>
                    </div>

                    <!-- User Manual & Meta Playlists -->
                    <div
                        v-for="pl in manualPlaylists"
                        :key="pl.id"
                        class="playlist-item"
                        role="button"
                        tabindex="0"
                        :class="{ active: selectedPlaylistId === pl.id && !isViewingFavorites }"
                        @click="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                        @keydown.enter.prevent="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                        @keydown.space.prevent="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                        style="flex-direction: column; align-items: stretch;"
                    >
                        <div class="pl-item-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%;">
                            <div style="display: flex; align-items: center; gap: 8px; overflow: hidden; flex: 1;">
                                <span class="pl-minimal-icon">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                                        <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                                    </svg>
                                </span>
                                <span class="pl-name" :title="pl.name">{{ pl.name }}</span>
                            </div>
                            <div style="display: flex; align-items: center; gap: 4px;">
                                <span class="pl-count">{{ getPlaylistItemCount(pl) }}</span>
                                <button
                                    class="minimal-plus-btn pl-row-add-btn"
                                    @click.stop="$emit('add-playlist-to-playlist', { event: $event, playlist: pl })"
                                    title="Add this playlist to another playlist"
                                >
                                    +
                                </button>
                                <template v-if="pendingDeleteId === pl.id">
                                    <button
                                        type="button"
                                        class="pl-del-confirm-btn"
                                        @click.stop="confirmDeletePlaylist(pl.id)"
                                        title="Confirm permanent deletion of this playlist"
                                        style="background: rgba(239, 68, 68, 0.25); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.55); border-radius: 4px; padding: 1px 6px; font-size: 0.68rem; font-weight: 700; cursor: pointer;"
                                    >Delete?</button>
                                    <button
                                        type="button"
                                        class="pl-del-cancel-btn"
                                        @click.stop="cancelDeletePlaylist()"
                                        title="Cancel deletion"
                                        style="background: transparent; color: var(--text-muted, #94a3b8); border: none; padding: 1px 4px; font-size: 0.72rem; cursor: pointer;"
                                    >✕</button>
                                </template>
                                <button
                                    v-else-if="!pl.builtIn"
                                    type="button"
                                    class="pl-del-btn"
                                    @click.stop="requestDeletePlaylist(pl.id)"
                                    title="Delete playlist (2-step confirmation)"
                                >✕</button>
                            </div>
                        </div>
                        <div v-if="pl.is_meta && getMetaSummaryFn" class="meta-summary-pill" style="margin-left: 22px; margin-top: 2px;">
                            {{ getMetaSummary(pl).runtime }} • {{ getMetaSummary(pl).totalItems }} {{ mediaUnitLabel }}
                        </div>
                    </div>

                    <!-- Collapsible Smart Playlists Section -->
                    <div v-if="smartPlaylists.length > 0" class="pl-section-group">
                        <button
                            type="button"
                            class="pl-section-header"
                            @click="toggleSmartSection"
                            :aria-expanded="!smartSectionCollapsed"
                        >
                            <span class="pl-section-title">
                                <span class="pl-section-chevron">{{ smartSectionCollapsed ? '▸' : '▾' }}</span>
                                <span class="smart-bolt-sm">⚡</span>
                                <span>Smart Playlists</span>
                            </span>
                            <span class="pl-section-badge">{{ smartPlaylists.length }}</span>
                        </button>
                        <div v-show="!smartSectionCollapsed" class="pl-section-body">
                            <div
                                v-for="pl in smartPlaylists"
                                :key="pl.id"
                                class="playlist-item is-smart-item"
                                role="button"
                                tabindex="0"
                                :class="{ active: selectedPlaylistId === pl.id && !isViewingFavorites }"
                                @click="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                                @keydown.enter.prevent="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                                @keydown.space.prevent="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                            >
                                <div class="pl-item-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%;">
                                    <div style="display: flex; align-items: center; gap: 8px; overflow: hidden; flex: 1;">
                                        <span class="pl-minimal-icon smart-bolt">⚡</span>
                                        <span class="pl-name" :title="pl.name">{{ pl.name }}</span>
                                    </div>
                                    <div style="display: flex; align-items: center; gap: 4px;">
                                        <span class="pl-count">{{ getPlaylistItemCount(pl) }}</span>
                                        <button
                                            class="minimal-plus-btn pl-row-add-btn"
                                            @click.stop="$emit('add-playlist-to-playlist', { event: $event, playlist: pl })"
                                            title="Add this smart playlist to a Meta Playlist"
                                        >
                                            +
                                        </button>
                                        <template v-if="pendingDeleteId === pl.id">
                                            <button
                                                type="button"
                                                class="pl-del-confirm-btn"
                                                @click.stop="confirmDeletePlaylist(pl.id)"
                                                title="Confirm permanent deletion of this playlist"
                                                style="background: rgba(239, 68, 68, 0.25); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.55); border-radius: 4px; padding: 1px 6px; font-size: 0.68rem; font-weight: 700; cursor: pointer;"
                                            >Delete?</button>
                                            <button
                                                type="button"
                                                class="pl-del-cancel-btn"
                                                @click.stop="cancelDeletePlaylist()"
                                                title="Cancel deletion"
                                                style="background: transparent; color: var(--text-muted, #94a3b8); border: none; padding: 1px 4px; font-size: 0.72rem; cursor: pointer;"
                                            >✕</button>
                                        </template>
                                        <button
                                            v-else-if="!pl.builtIn"
                                            type="button"
                                            class="pl-del-btn"
                                            @click.stop="requestDeletePlaylist(pl.id)"
                                            title="Delete smart playlist (2-step confirmation)"
                                        >✕</button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>

                    <!-- Collapsible Auto-Tag Playlists Section -->
                    <div v-if="tagPlaylists.length > 0" class="pl-section-group">
                        <button
                            type="button"
                            class="pl-section-header"
                            @click="toggleTagsSection"
                            :aria-expanded="!tagsSectionCollapsed"
                        >
                            <span class="pl-section-title">
                                <span class="pl-section-chevron">{{ tagsSectionCollapsed ? '▸' : '▾' }}</span>
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.85;">
                                    <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
                                    <line x1="7" y1="7" x2="7.01" y2="7"></line>
                                </svg>
                                <span>Tag Playlists</span>
                            </span>
                            <span class="pl-section-badge">{{ tagPlaylists.length }}</span>
                        </button>
                        <div v-show="!tagsSectionCollapsed" class="pl-section-body">
                            <div v-if="tagPlaylists.length > 6" class="pl-tag-filter-wrap">
                                <input
                                    type="text"
                                    v-model="tagFilterQuery"
                                    class="pl-tag-filter-input"
                                    placeholder="Filter tags..."
                                    @click.stop
                                >
                            </div>
                            <div
                                v-for="pl in filteredTagPlaylists"
                                :key="pl.id"
                                class="playlist-item is-tag-item"
                                :class="{ active: selectedPlaylistId === pl.id && !isViewingFavorites }"
                                @click="$emit('select-playlist', { id: pl.id, isFavorites: false })"
                            >
                                <div class="pl-item-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%;">
                                    <div style="display: flex; align-items: center; gap: 8px; overflow: hidden; flex: 1;">
                                        <span class="pl-minimal-icon tag-icon">
                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                                <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
                                                <line x1="7" y1="7" x2="7.01" y2="7"></line>
                                            </svg>
                                        </span>
                                        <span class="pl-name" :title="pl.name">{{ pl.name }}</span>
                                    </div>
                                    <div style="display: flex; align-items: center; gap: 4px;">
                                        <span class="pl-count">{{ getPlaylistItemCount(pl) }}</span>
                                        <button
                                            class="minimal-plus-btn pl-row-add-btn"
                                            @click.stop="$emit('add-playlist-to-playlist', { event: $event, playlist: pl })"
                                            title="Add this tag playlist to a Meta Playlist"
                                        >
                                            +
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <!-- Collapsed Sidebar Floating Expand Tab -->
            <button
                v-if="collapsed"
                class="sidebar-expand-tab"
                @click="$emit('toggle-collapse')"
                title="Expand Playlists Sidebar"
            >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                </svg>
                <span class="expand-arrow">»</span>
            </button>
        </div>
    `
};

export default PlaylistSidebar;
