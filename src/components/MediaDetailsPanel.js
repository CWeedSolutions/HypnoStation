import { AppIcon } from './AppIcon.js';

export const MediaDetailsPanel = {
    name: 'MediaDetailsPanel',
    components: {
        AppIcon
    },
    props: {
        visible: { type: Boolean, default: true },
        title: { type: String, default: 'Media Details' },
        panelVariant: { type: String, default: 'docked' }, // 'docked' | 'carousel' | 'drawer'
        showCloseButton: { type: Boolean, default: true },
        closeTitle: { type: String, default: 'Close (Escape)' },
        previewSrc: { type: String, default: '' },
        fallbackPreview: { type: String, default: 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E' },
        fileName: { type: String, default: '' },
        filePath: { type: String, default: '' },
        indexLabel: { type: String, default: '' },
        counterLabel: { type: String, default: 'Views' },
        counterValue: { type: [Number, String], default: 0 },
        counterIcon: { type: String, default: 'eye' },
        isFavorited: { type: Boolean, default: false },
        tags: { type: Array, default: () => [] },
        availableTags: { type: Array, default: () => [] },
        isLoadingTags: { type: Boolean, default: false },
        clickableTags: { type: Boolean, default: true },
        memberPlaylists: { type: Array, default: () => [] },
        queueItems: { type: Array, default: () => [] },
        currentQueueIndex: { type: Number, default: 0 },
        queueTitle: { type: String, default: '' },
        getNameFn: { type: Function, default: null },
        primaryActionLabel: { type: String, default: '' },
        primaryActionIcon: { type: String, default: '▶' },
        showAddToPlaylist: { type: Boolean, default: true }
    },
    emits: [
        'close',
        'toggle-favorite',
        'add-tag',
        'remove-tag',
        'click-tag',
        'select-queue-item',
        'primary-action',
        'open-pl-menu'
    ],
    methods: {
        onPreviewError(e) {
            const fb = (!this.fallbackPreview || this.fallbackPreview === 'src/Thumbnail.png')
                ? 'data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%20320%20180%27%3E%3Crect%20width%3D%27320%27%20height%3D%27180%27%20fill%3D%27%2312131f%27/%3E%3Ccircle%20cx%3D%27160%27%20cy%3D%2790%27%20r%3D%2728%27%20fill%3D%27%231e2238%27/%3E%3Cpolygon%20points%3D%27152%2C76%20152%2C104%20176%2C90%27%20fill%3D%27%2360a5fa%27%20opacity%3D%270.75%27/%3E%3C/svg%3E'
                : this.fallbackPreview;
            if (e && e.target && e.target.src !== fb) {
                e.target.src = fb;
            }
        },
        formatItemName(item) {
            if (typeof this.getNameFn === 'function') return this.getNameFn(item);
            if (!item) return '';
            const parts = String(item).split(/[\\/]/);
            return parts[parts.length - 1];
        }
    },
    template: `
        <div
            v-if="visible"
            class="unified-details-panel details-panel audio-details-panel"
            :class="{
                'carousel-sidebar': panelVariant === 'carousel',
                'carousel-drawer-overlay player-drawer-overlay': panelVariant === 'drawer'
            }"
        >
            <!-- Unified Header -->
            <div class="details-header panel-header">
                <h3>{{ title }}</h3>
                <div style="display: flex; align-items: center; gap: 6px;">
                    <button
                        v-if="showCloseButton"
                        type="button"
                        class="details-close panel-close"
                        @click="$emit('close')"
                        aria-label="Close Details Panel"
                        :title="closeTitle"
                    >
                        ✕
                    </button>
                </div>
            </div>

            <!-- Unified Body -->
            <div class="details-body">
                <!-- Optional Thumbnail Preview (Video Browser) -->
                <div v-if="previewSrc" class="unified-details-preview">
                    <img :src="previewSrc" :alt="fileName" @error="onPreviewError">
                </div>

                <!-- Minimalist Favorite Toggle Pill Button -->
                <button
                    type="button"
                    class="details-fav-btn"
                    :class="{ 'favorited': isFavorited }"
                    @click="$emit('toggle-favorite')"
                    :aria-pressed="isFavorited ? 'true' : 'false'"
                    :aria-label="isFavorited ? 'Remove from Favorites' : 'Add to Favorites'"
                    :title="isFavorited ? 'Favorited (Click to remove)' : 'Add to Favorites'"
                >
                    ★ {{ isFavorited ? 'Favorited' : 'Add to Favorites' }}
                </button>

                <!-- Optional Playback Queue Section (Video Player Drawer) -->
                <div v-if="queueItems && queueItems.length > 1" class="details-queue-section">
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px;">
                        <h4>{{ queueTitle ? ('Queue: ' + queueTitle) : 'Playback Queue' }}</h4>
                        <span class="pl-count">{{ currentQueueIndex + 1 }} / {{ queueItems.length }}</span>
                    </div>
                    <div class="drawer-queue-list">
                        <div
                            v-for="(item, idx) in queueItems"
                            :key="item + '_' + idx"
                            class="drawer-queue-item"
                            :class="{ 'current-track': idx === currentQueueIndex }"
                            @click="$emit('select-queue-item', idx)"
                        >
                            <span class="track-idx">{{ idx === currentQueueIndex ? '▶' : (idx + 1) }}</span>
                            <span class="track-name" :title="formatItemName(item)">{{ formatItemName(item) }}</span>
                        </div>
                    </div>
                </div>

                <!-- Unified Metadata Rows -->
                <div class="unified-info-list">
                    <div class="info-row">
                        <span class="lbl info-label">Name</span>
                        <span class="val info-value" :title="fileName">{{ fileName }}</span>
                    </div>
                    <div v-if="indexLabel" class="info-row">
                        <span class="lbl info-label">Index</span>
                        <span class="val info-value">{{ indexLabel }}</span>
                    </div>
                    <div v-if="filePath" class="info-row">
                        <span class="lbl info-label">Path</span>
                        <span class="val info-value path" :title="filePath">{{ filePath }}</span>
                    </div>
                    <div class="info-row">
                        <span class="lbl info-label">{{ counterLabel }}</span>
                        <span class="val info-value highlight" style="display: inline-flex; align-items: center; gap: 5px;">
                            <app-icon :name="counterIcon" :size="13"></app-icon>
                            <span>{{ counterValue }}</span>
                        </span>
                    </div>
                </div>

                <!-- Unified Tags Section -->
                <div class="details-tags-section">
                    <h4>Tags</h4>
                    <tag-autocomplete-box
                        :tags="tags"
                        :available-tags="availableTags"
                        :is-loading="isLoadingTags"
                        placeholder="Add tag (type or select)..."
                        button-label="+ Tag"
                        :clickable-tags="clickableTags"
                        @add-tag="$emit('add-tag', $event)"
                        @remove-tag="$emit('remove-tag', $event)"
                        @click-tag="$emit('click-tag', $event)"
                    ></tag-autocomplete-box>
                </div>

                <!-- Unified Playlist Membership Section -->
                <div class="details-playlists-section">
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
                        <h4>Playlists</h4>
                    </div>
                    <div class="pl-tag-list">
                        <span
                            v-for="pl in memberPlaylists"
                            :key="pl.id"
                            class="pl-badge"
                        >
                            {{ pl.name }}
                        </span>
                        <span
                            v-if="!memberPlaylists || memberPlaylists.length === 0"
                            class="no-tags"
                        >
                            Not in any playlist
                        </span>
                    </div>
                </div>

                <!-- Unified Bottom Actions -->
                <div v-if="primaryActionLabel || showAddToPlaylist" class="unified-details-actions">
                    <button
                        v-if="primaryActionLabel"
                        type="button"
                        class="action-button primary"
                        :aria-label="primaryActionLabel"
                        @click="$emit('primary-action')"
                    >
                        <span aria-hidden="true">{{ primaryActionIcon }}</span> {{ primaryActionLabel }}
                    </button>
                    <button
                        v-if="showAddToPlaylist"
                        type="button"
                        class="action-button secondary"
                        aria-label="Add to Playlist"
                        @click.stop="$emit('open-pl-menu', $event)"
                    >
                        <span aria-hidden="true">+</span> Add to Playlist
                    </button>
                </div>
            </div>
        </div>
    `
};

export default MediaDetailsPanel;
