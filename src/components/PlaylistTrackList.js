import { AppIcon } from './AppIcon.js';

export const PlaylistTrackList = {
    name: 'PlaylistTrackList',
    components: {
        AppIcon
    },
    props: {
        items: { type: Array, default: () => [] },
        playlist: { type: Object, default: null },
        isViewingFavorites: { type: Boolean, default: false },
        searchQuery: { type: String, default: '' },
        selectedItem: { type: String, default: null },
        selectedItems: { type: Array, default: () => [] },
        playingItem: { type: String, default: null },
        keyboardFocusedIndex: { type: Number, default: -1 },
        canReorder: { type: Boolean, default: false },
        showThumbnails: { type: Boolean, default: false },
        showPlayButton: { type: Boolean, default: true },
        showHeaderBanner: { type: Boolean, default: true },
        bannerTitle: { type: String, default: 'Playlist' },
        mediaUnitLabel: { type: String, default: 'items' },
        emptyIcon: { type: String, default: 'video' },
        countIcon: { type: String, default: 'eye' },
        fallbackThumb: { type: String, default: 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E' },
        getNameFn: { type: Function, required: true },
        getThumbFn: { type: Function, default: null },
        onThumbErrorFn: { type: Function, default: null },
        isFavoritedFn: { type: Function, required: true },
        getViewCountFn: { type: Function, required: true },
        renamingItem: { type: String, default: null },
        renameValue: { type: String, default: '' }
    },
    emits: [
        'select-item',
        'toggle-select-item',
        'play-item',
        'toggle-favorite',
        'open-pl-menu',
        'remove-from-playlist',
        'reorder',
        'play-playlist',
        'shuffle-playlist',
        'close-playlist',
        'submit-rename',
        'cancel-rename'
    ],
    data() {
        return {
            draggedIndex: null,
            dragOverIndex: null,
            dragOverPosition: null,
            localRenameText: ''
        };
    },
    watch: {
        renamingItem: {
            immediate: true,
            handler(val) {
                if (val) {
                    const base = this.getNameFn ? this.getNameFn(val) : String(val || '');
                    const dot = String(base).lastIndexOf('.');
                    this.localRenameText = this.renameValue || (dot > 0 ? String(base).slice(0, dot) : String(base));
                    this.$nextTick(() => {
                        const rawRef = this.$refs.rowRenameInputEl;
                        const input = Array.isArray(rawRef) ? rawRef[0] : rawRef;
                        if (input && typeof input.focus === 'function') {
                            input.focus();
                            if (typeof input.select === 'function') input.select();
                        }
                    });
                }
            }
        }
    },
    methods: {
        isItemMultiSelected(item) {
            return Array.isArray(this.selectedItems) && this.selectedItems.includes(item);
        },
        getStemFromItem(item) {
            const base = this.getNameFn ? this.getNameFn(item) : String(item || '');
            const dot = String(base).lastIndexOf('.');
            return dot > 0 ? String(base).slice(0, dot) : String(base);
        },
        commitRowRename(item) {
            if (this.renamingItem !== item) return;
            const trimmed = String(this.localRenameText || '').trim();
            if (!trimmed || trimmed === this.getStemFromItem(item)) {
                this.$emit('cancel-rename', item);
                return;
            }
            this.$emit('submit-rename', {
                file: item,
                newName: trimmed
            });
        },
        cancelRowRename(item) {
            if (this.renamingItem !== item) return;
            this.$emit('cancel-rename', item);
        },
        getThumb(item) {
            if (typeof this.getThumbFn === 'function') {
                return this.getThumbFn(item);
            }
            return this.fallbackThumb;
        },
        handleThumbError(event, item) {
            if (typeof this.onThumbErrorFn === 'function') {
                this.onThumbErrorFn(event, item);
            } else if (event && event.target) {
                event.target.src = this.fallbackThumb;
            }
        },
        onDragStart(e, idx) {
            if (!this.canReorder || this.renamingItem) return;
            this.draggedIndex = idx;
            if (e && e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(idx));
            }
        },
        onDragOver(e, idx) {
            if (!this.canReorder || this.draggedIndex === null || this.draggedIndex === idx) return;
            this.dragOverIndex = idx;
            const rect = e.currentTarget.getBoundingClientRect();
            const midY = rect.top + rect.height / 2;
            this.dragOverPosition = e.clientY < midY ? 'above' : 'below';
        },
        onDragLeave(e, idx) {
            if (e && e.currentTarget && e.relatedTarget && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(e.relatedTarget)) {
                return;
            }
            if (this.dragOverIndex === idx) {
                this.dragOverIndex = null;
                this.dragOverPosition = null;
            }
        },
        onDrop(e, targetIdx) {
            if (!this.canReorder || this.draggedIndex === null) return;
            const fromIndex = this.draggedIndex;
            const position = this.dragOverPosition || 'above';
            const movedItem = this.items[fromIndex];
            const targetItem = this.items[targetIdx];
            this.draggedIndex = null;
            this.dragOverIndex = null;
            this.dragOverPosition = null;
            if (fromIndex === targetIdx) return;
            this.$emit('reorder', {
                fromIndex,
                toIndex: targetIdx,
                position,
                movedItem,
                targetItem
            });
        },
        onDragEnd() {
            this.draggedIndex = null;
            this.dragOverIndex = null;
            this.dragOverPosition = null;
        }
    },
    template: `
        <div class="playlist-builder-main-panel">
            <!-- Header Banner & Playlist Actions -->
            <div v-if="showHeaderBanner" class="audio-header-banner">
                <div class="banner-title-group">
                    <h2 style="display: flex; align-items: center; gap: 8px;">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="color: var(--accent-primary, #60a5fa); flex-shrink: 0;">
                            <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                        </svg>
                        <span>{{ bannerTitle }}</span>
                    </h2>
                    <span class="banner-count">
                        {{ items.length }} {{ mediaUnitLabel }}
                        <span v-if="playlist && playlist.is_smart" style="margin-left: 8px; color: var(--accent-primary, #60a5fa); font-size: 0.74rem;">• {{ playlist.is_tag_playlist ? 'Auto Tag Playlist' : 'Auto Smart Playlist' }}</span>
                        <span v-else-if="canReorder" style="margin-left: 8px; color: var(--accent-primary, #60a5fa); font-size: 0.74rem;">• Drag rows by ⋮⋮ to reorder</span>
                    </span>
                </div>

                <div class="playlist-playback-controls" v-if="items.length > 0">
                    <button
                        class="btn-pl-control btn-pl-play"
                        @click="$emit('play-playlist')"
                        :title="showPlayButton ? 'Play Entire Playlist' : 'Start Playlist Slideshow'"
                    >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                            <polygon points="5 3 19 12 5 21 5 3"></polygon>
                        </svg>
                        <span>{{ showPlayButton ? 'Play Playlist' : 'Play Slideshow' }}</span>
                    </button>
                    <button
                        class="btn-pl-control"
                        @click="$emit('shuffle-playlist')"
                        title="Shuffle Playlist"
                    >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="16 3 21 3 21 8"></polyline>
                            <line x1="4" y1="20" x2="21" y2="3"></line>
                            <polyline points="21 16 21 21 16 21"></polyline>
                            <line x1="15" y1="15" x2="21" y2="21"></line>
                            <line x1="4" y1="4" x2="9" y2="9"></line>
                        </svg>
                        <span>Shuffle</span>
                    </button>
                    <button
                        class="btn-pl-control"
                        @click="$emit('close-playlist')"
                        title="Exit Playlist View"
                    >
                        <span>✕ Close Playlist</span>
                    </button>
                </div>
            </div>

            <!-- Track / Item List -->
            <div class="audio-track-list">
                <div v-if="items.length === 0" class="empty-state-centered">
                    <svg width="36" height="36" viewBox="0 0 24 24" fill="currentColor" style="opacity: 0.35; margin-bottom: 8px;">
                        <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                    </svg>
                    <p v-if="isViewingFavorites">No favorited {{ mediaUnitLabel }} found.</p>
                    <p v-else-if="searchQuery">No {{ mediaUnitLabel }} matching "{{ searchQuery }}"</p>
                    <p v-else-if="playlist && playlist.is_smart">No matching {{ mediaUnitLabel }} for this playlist yet.</p>
                    <p v-else>No {{ mediaUnitLabel }} in this playlist yet. Click <strong>+</strong> on any card to add items.</p>
                </div>

                <div
                    v-for="(item, idx) in items"
                    :key="item + '_' + idx"
                    class="audio-track-row playlist-track-row"
                    :class="{
                        'active-selected': selectedItem === item || isItemMultiSelected(item),
                        'multi-selected': isItemMultiSelected(item),
                        'now-playing': playingItem === item,
                        'keyboard-focused': keyboardFocusedIndex === idx,
                        'playlist-drag-item': canReorder,
                        'is-dragging': draggedIndex === idx,
                        'is-drag-over-above': dragOverIndex === idx && dragOverPosition === 'above',
                        'is-drag-over-below': dragOverIndex === idx && dragOverPosition === 'below'
                    }"
                    :draggable="Boolean(canReorder && renamingItem !== item)"
                    @dragstart="onDragStart($event, idx)"
                    @dragover.prevent="onDragOver($event, idx)"
                    @dragleave="onDragLeave($event, idx)"
                    @drop.prevent="onDrop($event, idx)"
                    @dragend="onDragEnd"
                    @click="renamingItem !== item && $emit('select-item', { item, index: idx, event: $event })"
                    @dblclick="renamingItem !== item && $emit('play-item', { item, index: idx, event: $event })"
                    @contextmenu.prevent="$emit('open-pl-menu', { event: $event, item })"
                >
                    <!-- Row Multi-Select Checkbox -->
                    <button
                        type="button"
                        class="row-multiselect-btn"
                        :class="{ 'checked': isItemMultiSelected(item) }"
                        @click.stop="$emit('toggle-select-item', { item, index: idx, event: $event })"
                        :title="isItemMultiSelected(item) ? 'Deselect item' : 'Select multiple items (Ctrl+Click or Shift+Click)'"
                    >
                        <svg v-if="isItemMultiSelected(item)" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="20 6 9 17 4 12"></polyline>
                        </svg>
                        <span v-else class="multiselect-box-ring"></span>
                    </button>

                    <!-- Drag Handle when in a custom playlist -->
                    <span v-if="canReorder" class="drag-handle" title="Click and drag to reorder">⋮⋮</span>

                    <!-- Play Button (Hidden for Image Playlists where play buttons don't make sense) -->
                    <button
                        v-if="showPlayButton"
                        class="track-play-btn"
                        @click.stop="$emit('play-item', { item, index: idx })"
                        :title="playingItem === item ? 'Pause' : 'Play'"
                    >
                        {{ playingItem === item ? '⏸' : '▶' }}
                    </button>

                    <span class="track-number">{{ idx + 1 }}</span>

                    <!-- File Thumbnail (For Video & Image Playlists) -->
                    <div v-if="showThumbnails" class="playlist-row-thumb-wrap">
                        <img
                            :src="getThumb(item)"
                            :alt="getNameFn(item)"
                            class="playlist-row-thumb"
                            loading="lazy"
                            decoding="async"
                            @error="handleThumbError($event, item)"
                        >
                    </div>

                    <!-- Minimalist Favorite Star Button (Sound Browser style) -->
                    <button
                        class="audio-row-star-btn"
                        :class="{ 'favorited': isFavoritedFn(item) }"
                        @click.stop="$emit('toggle-favorite', item)"
                        :title="isFavoritedFn(item) ? 'Favorited (Click to remove)' : 'Add to Favorites'"
                    >
                        ★
                    </button>

                    <div class="track-info">
                        <div v-if="renamingItem === item" class="card-inline-rename-row row-inline-rename" @click.stop @dblclick.stop>
                            <input
                                ref="rowRenameInputEl"
                                type="text"
                                class="card-inline-rename-input"
                                v-model="localRenameText"
                                placeholder="File name..."
                                @keydown.enter.prevent.stop="commitRowRename(item)"
                                @keydown.escape.prevent.stop="cancelRowRename(item)"
                                @blur="commitRowRename(item)"
                            >
                            <button
                                type="button"
                                class="card-inline-rename-btn save"
                                @mousedown.prevent
                                @click.stop="commitRowRename(item)"
                                title="Save Name (Enter)"
                            >
                                ✓
                            </button>
                            <button
                                type="button"
                                class="card-inline-rename-btn cancel"
                                @mousedown.prevent
                                @click.stop="cancelRowRename(item)"
                                title="Cancel Rename (Escape)"
                            >
                                ✕
                            </button>
                        </div>
                        <template v-else>
                            <span class="track-title" :title="item">{{ getNameFn(item) }}</span>
                            <span class="track-path">{{ item }}</span>
                        </template>
                    </div>

                    <!-- View / Listen Count Tracking -->
                    <span class="track-listen-badge" title="Total views" style="display: inline-flex; align-items: center; gap: 4px;">
                        <app-icon :name="countIcon" :size="12"></app-icon>
                        <span>{{ getViewCountFn(item) }}</span>
                    </span>

                    <!-- Minimalist '+' Add to Playlist Button -->
                    <div class="track-actions-menu" @click.stop>
                        <button
                            class="track-action-btn pl-add-btn minimal-plus-btn"
                            @click.stop="$emit('open-pl-menu', { event: $event, item })"
                            title="Add to playlist"
                        >
                            +
                        </button>
                    </div>

                    <!-- Quick Remove from Playlist -->
                    <button
                        v-if="playlist && !playlist.is_meta && !playlist.is_smart"
                        class="remove-from-pl-btn"
                        @click.stop="$emit('remove-from-playlist', { item, playlistId: playlist.id })"
                        title="Remove from this playlist"
                    >
                        ✕
                    </button>
                </div>
            </div>
        </div>
    `
};

export default PlaylistTrackList;
