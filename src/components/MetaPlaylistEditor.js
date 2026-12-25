export const MetaPlaylistEditor = {
    name: 'MetaPlaylistEditor',
    props: {
        playlist: { type: Object, required: true },
        nonMetaPlaylists: { type: Array, default: () => [] },
        summaryText: { type: String, default: '' },
        mediaUnitLabel: { type: String, default: 'items' },
        itemIcon: { type: String, default: '' },
        getChildNameFn: { type: Function, required: true },
        getChildCountFn: { type: Function, required: true }
    },
    emits: [
        'play-sequence',
        'shuffle-sequence',
        'delete-meta',
        'add-child',
        'remove-child',
        'move-child',
        'reorder-child',
        'update-child',
        'save'
    ],
    data() {
        return {
            selectedChildPlIdToAdd: '',
            selectedChildModeToAdd: 'once',
            selectedChildCountToAdd: 2,
            draggedMetaIndex: null,
            dragOverMetaIndex: null,
            dragOverMetaPosition: null,
            pendingDeleteMetaId: null,
            _deleteMetaConfirmTimer: null
        };
    },
    beforeUnmount() {
        if (this._deleteMetaConfirmTimer) {
            clearTimeout(this._deleteMetaConfirmTimer);
            this._deleteMetaConfirmTimer = null;
        }
    },
    computed: {
        availableChildPlaylists() {
            const selfId = this.playlist ? this.playlist.id : null;
            return (this.nonMetaPlaylists || []).filter(p => p && p.id !== selfId);
        },
        manualChildPlaylists() {
            return this.availableChildPlaylists.filter(p => !p.is_smart && !p.is_tag_playlist);
        },
        smartChildPlaylists() {
            return this.availableChildPlaylists.filter(p => p.is_smart && !p.is_tag_playlist);
        },
        tagChildPlaylists() {
            return this.availableChildPlaylists.filter(p => p.is_tag_playlist);
        }
    },
    methods: {
        getOptionCount(p) {
            if (!p) return 0;
            if (p.is_smart && typeof p.itemCount === 'number' && Number.isFinite(p.itemCount)) {
                return p.itemCount;
            }
            const arr = p.videos || p.images || p.sounds || [];
            return Array.isArray(arr) ? arr.length : 0;
        },
        onAddChild() {
            if (!this.selectedChildPlIdToAdd) return;
            this.$emit('add-child', {
                playlistId: this.selectedChildPlIdToAdd,
                playMode: this.selectedChildModeToAdd || 'once',
                loopCount: Math.max(1, parseInt(this.selectedChildCountToAdd, 10) || 1)
            });
            this.selectedChildPlIdToAdd = '';
            this.selectedChildModeToAdd = 'once';
            this.selectedChildCountToAdd = 2;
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
            if (e && e.currentTarget && e.relatedTarget && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(e.relatedTarget)) {
                return;
            }
            if (this.dragOverMetaIndex === idx) {
                this.dragOverMetaIndex = null;
                this.dragOverMetaPosition = null;
            }
        },
        onMetaDrop(e, targetIdx) {
            if (!this.playlist || !this.playlist.is_meta) return;
            let srcIdx = this.draggedMetaIndex;
            if ((srcIdx === null || srcIdx === undefined) && e && e.dataTransfer) {
                const parsed = parseInt(e.dataTransfer.getData('text/plain'), 10);
                if (!isNaN(parsed)) srcIdx = parsed;
            }
            if (srcIdx === null || srcIdx === undefined) return;
            const dropPos = this.dragOverMetaPosition || (srcIdx < targetIdx ? 'below' : 'above');
            this.draggedMetaIndex = null;
            this.dragOverMetaIndex = null;
            this.dragOverMetaPosition = null;
            if (srcIdx === targetIdx) return;
            this.$emit('reorder-child', { fromIndex: srcIdx, toIndex: targetIdx, position: dropPos });
        },
        onMetaDragEnd() {
            this.draggedMetaIndex = null;
            this.dragOverMetaIndex = null;
            this.dragOverMetaPosition = null;
        },
        onUpdateChildMode(idx, playMode) {
            const cleanMode = ['once', 'loop', 'shuffle'].includes(playMode) ? playMode : 'once';
            this.$emit('update-child', { index: idx, playMode: cleanMode });
        },
        onUpdateChildLoopCount(idx, rawValue) {
            const parsed = Math.max(1, Math.min(99, parseInt(rawValue, 10) || 1));
            this.$emit('update-child', { index: idx, loopCount: parsed });
        },
        requestDeleteMeta(plId) {
            if (!plId) return;
            if (this._deleteMetaConfirmTimer) {
                clearTimeout(this._deleteMetaConfirmTimer);
                this._deleteMetaConfirmTimer = null;
            }
            this.pendingDeleteMetaId = plId;
            this._deleteMetaConfirmTimer = setTimeout(() => {
                this._deleteMetaConfirmTimer = null;
                if (this.pendingDeleteMetaId === plId) {
                    this.pendingDeleteMetaId = null;
                }
            }, 5000);
        },
        confirmDeleteMeta(plId) {
            if (this._deleteMetaConfirmTimer) {
                clearTimeout(this._deleteMetaConfirmTimer);
                this._deleteMetaConfirmTimer = null;
            }
            this.pendingDeleteMetaId = null;
            this.$emit('delete-meta', plId);
        },
        cancelDeleteMeta() {
            if (this._deleteMetaConfirmTimer) {
                clearTimeout(this._deleteMetaConfirmTimer);
                this._deleteMetaConfirmTimer = null;
            }
            this.pendingDeleteMetaId = null;
        }
    },
    template: `
        <div v-if="playlist && playlist.is_meta" class="meta-playlist-manager">
            <div class="meta-manager-header">
                <div class="meta-manager-title-group">
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <h2 style="display: flex; align-items: center; gap: 8px;">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="color: var(--accent-primary, #60a5fa);">
                                <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                            </svg>
                            <span>{{ playlist.name }}</span>
                        </h2>
                    </div>
                    <span class="meta-manager-subtitle">
                        <span class="meta-summary-badge">{{ summaryText }}</span>
                    </span>
                </div>

                <div class="meta-manager-actions">
                    <button
                        class="btn-pl-control btn-pl-play"
                        @click="$emit('play-sequence', playlist.id)"
                        :disabled="!playlist.items || playlist.items.length === 0"
                        title="Play Playlist"
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                            <polygon points="5 3 19 12 5 21 5 3"></polygon>
                        </svg>
                        <span>Play Playlist</span>
                    </button>
                    <button
                        class="btn-pl-control"
                        @click="$emit('shuffle-sequence', playlist.id)"
                        :disabled="!playlist.items || playlist.items.length === 0"
                        title="Shuffle Playlist"
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                        </svg>
                        <span>Shuffle</span>
                    </button>
                    <template v-if="pendingDeleteMetaId === playlist.id">
                        <button
                            type="button"
                            class="btn-pl-control"
                            style="background: rgba(239, 68, 68, 0.25); color: #fca5a5; border-color: rgba(239, 68, 68, 0.55); font-weight: 700;"
                            @click="confirmDeleteMeta(playlist.id)"
                            title="Confirm permanent deletion of this meta playlist"
                        >
                            Delete?
                        </button>
                        <button
                            type="button"
                            class="btn-pl-control"
                            @click="cancelDeleteMeta"
                            title="Cancel deletion"
                        >
                            Cancel
                        </button>
                    </template>
                    <button
                        v-else
                        type="button"
                        class="btn-pl-control"
                        style="color: #ef4444; border-color: rgba(239, 68, 68, 0.3);"
                        @click="requestDeleteMeta(playlist.id)"
                        title="Delete Playlist (2-step confirmation)"
                    >
                        ✕ Delete
                    </button>
                </div>
            </div>

            <!-- Add Playlist to Sequence Builder Section -->
            <div class="meta-add-box">
                <h4 style="margin: 0 0 10px 0; color: #cbd5e1; font-size: 0.85rem; display: flex; align-items: center; gap: 6px;">
                    <span>+ Add Playlist</span>
                </h4>
                <div class="meta-add-form-row">
                    <div style="flex: 2; min-width: 180px;">
                        <label style="display: block; font-size: 0.7rem; color: #94a3b8; margin-bottom: 4px;">Select Playlist:</label>
                        <select v-model="selectedChildPlIdToAdd" class="meta-select-input">
                            <option value="" disabled selected>-- Select a Playlist --</option>
                            <optgroup v-if="manualChildPlaylists.length > 0" label="Custom Playlists">
                                <option v-for="p in manualChildPlaylists" :key="p.id" :value="p.id">
                                    {{ p.name }} ({{ getOptionCount(p) }} {{ mediaUnitLabel }})
                                </option>
                            </optgroup>
                            <optgroup v-if="smartChildPlaylists.length > 0" label="Smart Playlists">
                                <option v-for="p in smartChildPlaylists" :key="p.id" :value="p.id">
                                    ⚡ {{ p.name }} ({{ getOptionCount(p) }} {{ mediaUnitLabel }})
                                </option>
                            </optgroup>
                            <optgroup v-if="tagChildPlaylists.length > 0" label="Tag Playlists">
                                <option v-for="p in tagChildPlaylists" :key="p.id" :value="p.id">
                                    {{ p.name }} ({{ getOptionCount(p) }} {{ mediaUnitLabel }})
                                </option>
                            </optgroup>
                        </select>
                    </div>

                    <div style="flex: 1.5; min-width: 150px;">
                        <label style="display: block; font-size: 0.7rem; color: #94a3b8; margin-bottom: 4px;">Play Mode:</label>
                        <select v-model="selectedChildModeToAdd" class="meta-select-input">
                            <option value="once">Play Through Once</option>
                            <option value="loop">Loop Playlist</option>
                            <option value="shuffle">Shuffle Plays</option>
                        </select>
                    </div>

                    <div v-if="selectedChildModeToAdd !== 'once'" style="flex: 0.8; min-width: 90px;">
                        <label style="display: block; font-size: 0.7rem; color: #94a3b8; margin-bottom: 4px;">
                            {{ selectedChildModeToAdd === 'loop' ? 'Loop Count:' : 'Clips to Play:' }}
                        </label>
                        <input
                            type="number"
                            min="1"
                            max="99"
                            v-model.number="selectedChildCountToAdd"
                            class="meta-number-input"
                        >
                    </div>

                    <div style="align-self: flex-end;">
                        <button
                            class="btn-pl-control btn-pl-play"
                            @click="onAddChild"
                            :disabled="!selectedChildPlIdToAdd"
                            style="height: 34px; padding: 0 14px;"
                        >
                            + Add
                        </button>
                    </div>
                </div>
            </div>

            <!-- Included Playlists List -->
            <div class="meta-items-container">
                <h4 style="margin: 0 0 12px 0; color: #cbd5e1; font-size: 0.85rem;">
                    Playlists ({{ (playlist.items || []).length }})
                </h4>

                <div v-if="!playlist.items || playlist.items.length === 0" class="meta-empty-state">
                    <p style="margin: 0 0 4px 0; color: #cbd5e1; font-weight: 500;">No playlists added yet.</p>
                </div>

                <div v-else class="meta-items-list">
                    <div
                        v-for="(item, idx) in playlist.items"
                        :key="item.playlistId + '_' + idx"
                        class="meta-item-row playlist-drag-item"
                        :class="{
                            'is-dragging': draggedMetaIndex === idx,
                            'is-drag-over-above': dragOverMetaIndex === idx && dragOverMetaPosition === 'above',
                            'is-drag-over-below': dragOverMetaIndex === idx && dragOverMetaPosition === 'below'
                        }"
                        draggable="true"
                        @dragstart="onMetaDragStart($event, idx)"
                        @dragover.prevent="onMetaDragOver($event, idx)"
                        @dragleave="onMetaDragLeave($event, idx)"
                        @drop.prevent="onMetaDrop($event, idx)"
                        @dragend="onMetaDragEnd"
                    >
                        <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
                        <div class="meta-item-order">
                            #{{ idx + 1 }}
                        </div>

                        <div class="meta-item-info">
                            <span class="meta-item-icon" style="display: inline-flex; align-items: center; color: var(--accent-primary, #60a5fa);">
                                <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                                    <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                                </svg>
                            </span>
                            <div>
                                <div class="meta-item-name">{{ getChildNameFn(item) }}</div>
                                <div class="meta-item-detail">{{ getChildCountFn(item) }} {{ mediaUnitLabel }}</div>
                            </div>
                        </div>

                        <!-- Modifiable Play Mode Dropdown (no direct prop mutation) -->
                        <div class="meta-item-mode-wrapper">
                            <label style="font-size: 0.7rem; color: var(--text-secondary, #94a3b8); margin-right: 6px;">Mode:</label>
                            <select
                                :value="item.playMode"
                                @change="onUpdateChildMode(idx, $event.target.value)"
                                class="meta-select-input-sm"
                            >
                                <option value="once">Play Once</option>
                                <option value="loop">Loop</option>
                                <option value="shuffle">Shuffle</option>
                            </select>
                        </div>

                        <!-- Modifiable Count Input (no direct prop mutation) -->
                        <div class="meta-item-count-wrapper">
                            <template v-if="item.playMode !== 'once'">
                                <label style="font-size: 0.7rem; color: var(--text-secondary, #94a3b8); margin-right: 4px;">
                                    {{ item.playMode === 'loop' ? 'Loops:' : 'Plays:' }}
                                </label>
                                <input
                                    type="number"
                                    min="1"
                                    max="99"
                                    :value="item.loopCount"
                                    @change="onUpdateChildLoopCount(idx, $event.target.value)"
                                    class="meta-number-input-sm"
                                >
                            </template>
                            <span v-else style="font-size: 0.72rem; color: var(--text-muted, #64748b);">(plays 1x)</span>
                        </div>

                        <!-- Reorder & Actions -->
                        <div class="meta-item-actions">
                            <button
                                class="meta-order-btn"
                                @click="$emit('move-child', { index: idx, direction: -1 })"
                                :disabled="idx === 0"
                                title="Move Up"
                            >▲</button>
                            <button
                                class="meta-order-btn"
                                @click="$emit('move-child', { index: idx, direction: 1 })"
                                :disabled="idx === playlist.items.length - 1"
                                title="Move Down"
                            >▼</button>
                            <button
                                class="meta-remove-btn"
                                @click="$emit('remove-child', idx)"
                                title="Remove from Playlist"
                            >✕</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    `
};

export default MetaPlaylistEditor;
