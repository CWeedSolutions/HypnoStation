import { AppIcon } from './AppIcon.js';

export const MediaFileCard = {
    name: 'MediaFileCard',
    components: {
        AppIcon
    },
    props: {
        file: { type: String, required: true },
        title: { type: String, required: true },
        thumbSrc: { type: String, required: true },
        fallbackThumb: { type: String, default: 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E' },
        isSelected: { type: Boolean, default: false },
        isMultiSelected: { type: Boolean, default: false },
        multiSelectMode: { type: Boolean, default: false },
        isFocused: { type: Boolean, default: false },
        isFavorited: { type: Boolean, default: false },
        viewCount: { type: Number, default: 0 },
        showViewCount: { type: Boolean, default: true },
        viewIcon: { type: String, default: 'eye' },
        cardType: { type: String, default: 'video' }, // 'video' | 'image'
        onThumbErrorFn: { type: Function, default: null },
        isRenaming: { type: Boolean, default: false },
        renameValue: { type: String, default: '' }
    },
    emits: [
        'click-card',
        'dblclick-card',
        'play-card',
        'toggle-favorite',
        'toggle-select',
        'open-pl-menu',
        'submit-rename',
        'cancel-rename'
    ],
    data() {
        return {
            localRenameText: ''
        };
    },
    watch: {
        isRenaming: {
            immediate: true,
            handler(val) {
                if (val) {
                    this.localRenameText = this.renameValue || this.getStem(this.title);
                    this.$nextTick(() => {
                        if (this.$refs.renameInputEl) {
                            this.$refs.renameInputEl.focus();
                            this.$refs.renameInputEl.select();
                        }
                    });
                }
            }
        }
    },
    methods: {
        getStem(name) {
            const raw = String(name || '');
            const dot = raw.lastIndexOf('.');
            return dot > 0 ? raw.slice(0, dot) : raw;
        },
        handleImgError(event) {
            if (typeof this.onThumbErrorFn === 'function') {
                this.onThumbErrorFn(event, this.file);
            } else if (event && event.target) {
                const fb = (!this.fallbackThumb || this.fallbackThumb === 'src/Thumbnail.png')
                    ? 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E'
                    : this.fallbackThumb;
                if (event.target.src !== fb) {
                    event.target.src = fb;
                }
            }
        },
        commitCardRename() {
            if (!this.isRenaming) return;
            const trimmed = String(this.localRenameText || '').trim();
            if (!trimmed || trimmed === this.getStem(this.title)) {
                this.$emit('cancel-rename', this.file);
                return;
            }
            this.$emit('submit-rename', {
                file: this.file,
                newName: trimmed
            });
        },
        cancelCardRename() {
            if (!this.isRenaming) return;
            this.$emit('cancel-rename', this.file);
        }
    },
    template: `
        <div
            :id="file"
            class="filesystem_selectable file modern-media-card"
            :class="{
                'image-card': cardType === 'image',
                'video-card': cardType === 'video',
                'selected': isSelected || isMultiSelected,
                'multi-selected': isMultiSelected,
                'keyboard-focused': isFocused,
                'is-renaming-card': isRenaming
            }"
            @click="!isRenaming && $emit('click-card', $event)"
            @dblclick="!isRenaming && $emit('dblclick-card', $event)"
            @keydown.enter.prevent="!isRenaming && $emit('dblclick-card', $event)"
            @keydown.space.prevent="!isRenaming && $emit('click-card', $event)"
            @contextmenu.prevent.stop="$emit('open-pl-menu', $event)"
            role="button"
            :tabindex="isRenaming ? -1 : 0"
            :aria-label="title"
            :aria-selected="isSelected || isMultiSelected ? 'true' : 'false'"
        >
            <!-- Thumbnail Stage with Hover Zoom & Scrim -->
            <div class="card-thumb-stage">
                <img
                    :src="thumbSrc"
                    :alt="title"
                    loading="lazy"
                    decoding="async"
                    @error="handleImgError"
                >
                <div class="card-thumb-scrim"></div>

                <!-- Minimalist '+' Add to Playlist Button (Top-Left) -->
                <button
                    type="button"
                    class="video-card-pl-btn image-card-pl-btn minimal-plus-btn"
                    @click.stop="$emit('open-pl-menu', $event)"
                    :aria-label="'Add ' + title + ' to Playlist'"
                    title="Add to Playlist"
                >
                    +
                </button>

                <!-- Multi-Select Checkmark Toggle Button (Bottom-Left of Thumbnail) -->
                <button
                    type="button"
                    class="card-multiselect-btn"
                    :class="{ 'checked': isMultiSelected, 'force-visible': multiSelectMode || isMultiSelected }"
                    @click.stop="$emit('toggle-select', { file, event: $event })"
                    :aria-label="(isMultiSelected ? 'Deselect ' : 'Select ') + title"
                    :aria-pressed="isMultiSelected ? 'true' : 'false'"
                    :title="isMultiSelected ? 'Deselect item (Ctrl+Click)' : 'Select multiple items (Ctrl+Click or Shift+Click)'"
                >
                    <svg v-if="isMultiSelected" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polyline points="20 6 9 17 4 12"></polyline>
                    </svg>
                    <span v-else class="multiselect-box-ring"></span>
                </button>

                <!-- Minimalist Favorite Star Button (Top-Right) -->
                <button
                    type="button"
                    class="card-star-btn audio-row-star-btn minimal-card-star"
                    :class="{ 'favorited': isFavorited }"
                    @click.stop="$emit('toggle-favorite', file)"
                    :aria-label="(isFavorited ? 'Remove from Favorites: ' : 'Add to Favorites: ') + title"
                    :aria-pressed="isFavorited ? 'true' : 'false'"
                    :title="isFavorited ? 'Favorited (Click to remove)' : 'Add to Favorites'"
                >
                    ★
                </button>

                <!-- Interactive Play Button on Video Cards (Opens Video Player Directly) -->
                <button
                    v-if="cardType === 'video'"
                    type="button"
                    class="card-hover-play-badge is-interactive"
                    @click.stop="$emit('play-card', file)"
                    :aria-label="'Play ' + title"
                    title="Play Video in Player"
                >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <polygon points="8 5 19 12 8 19 8 5"></polygon>
                    </svg>
                </button>
                <div v-else class="card-hover-play-badge">
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="11" cy="11" r="8"></circle>
                        <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                    </svg>
                </div>
            </div>

            <!-- Card Footer Info Bar (Supports Direct Inline File Rename) -->
            <div class="card-info-bottom" :class="{ 'renaming-active': isRenaming }">
                <div v-if="isRenaming" class="card-inline-rename-row" @click.stop @dblclick.stop>
                    <input
                        ref="renameInputEl"
                        type="text"
                        class="card-inline-rename-input"
                        v-model="localRenameText"
                        placeholder="File name..."
                        @keydown.enter.prevent.stop="commitCardRename"
                        @keydown.escape.prevent.stop="cancelCardRename"
                        @blur="commitCardRename"
                    >
                    <button
                        type="button"
                        class="card-inline-rename-btn save"
                        @mousedown.prevent
                        @click.stop="commitCardRename"
                        title="Save Name (Enter)"
                    >
                        ✓
                    </button>
                    <button
                        type="button"
                        class="card-inline-rename-btn cancel"
                        @mousedown.prevent
                        @click.stop="cancelCardRename"
                        title="Cancel Rename (Escape)"
                    >
                        ✕
                    </button>
                </div>
                <template v-else>
                    <p :title="title">{{ title }}</p>
                    <span v-if="showViewCount && viewCount > 0" class="card-view-count">
                        <span style="display: inline-flex; align-items: center; gap: 4px;">
                            <app-icon :name="viewIcon" :size="11"></app-icon>
                            <span>{{ viewCount }}</span>
                        </span>
                    </span>
                </template>
            </div>
        </div>
    `
};

export default MediaFileCard;
