export const TagAutocompleteBox = {
    name: 'TagAutocompleteBox',
    props: {
        tags: { type: Array, default: () => [] },
        availableTags: { type: Array, default: () => [] },
        isLoading: { type: Boolean, default: false },
        placeholder: { type: String, default: 'Add tag (type or select)...' },
        buttonLabel: { type: String, default: 'Add' },
        clickableTags: { type: Boolean, default: false }
    },
    emits: ['add-tag', 'remove-tag', 'click-tag'],
    data() {
        return {
            inputValue: '',
            suggestionsOpen: false,
            autocompleteIndex: -1,
            _blurTimer: null
        };
    },
    beforeUnmount() {
        if (this._blurTimer) {
            clearTimeout(this._blurTimer);
            this._blurTimer = null;
        }
    },
    computed: {
        suggestions() {
            if (!this.inputValue || !this.inputValue.trim()) return [];
            const q = this.inputValue.trim().toLowerCase().replace(/^#/, '');
            if (!q) return [];
            const current = (this.tags || []).map(t => String(t).toLowerCase());
            return (this.availableTags || [])
                .map(t => (typeof t === 'object' && t !== null ? String(t.name || '') : String(t || '')).toLowerCase())
                .filter(t => t && t.includes(q) && !current.includes(t))
                .slice(0, 8);
        }
    },
    methods: {
        onInput() {
            if (this.inputValue && this.inputValue.includes(',')) {
                const parts = this.inputValue.split(',');
                const toAdd = parts[0].trim().toLowerCase().replace(/^#/, '');
                this.inputValue = parts.slice(1).join(',');
                if (toAdd) {
                    this.$emit('add-tag', toAdd);
                }
                return;
            }
            this.suggestionsOpen = Boolean(this.inputValue && this.inputValue.trim().length > 0 && this.suggestions.length > 0);
            this.autocompleteIndex = -1;
        },
        onFocus() {
            if (this._blurTimer) {
                clearTimeout(this._blurTimer);
                this._blurTimer = null;
            }
            if (this.inputValue && this.inputValue.trim().length > 0 && this.suggestions.length > 0) {
                this.suggestionsOpen = true;
            }
        },
        onBlur() {
            if (this._blurTimer) {
                clearTimeout(this._blurTimer);
            }
            this._blurTimer = setTimeout(() => {
                this._blurTimer = null;
                this.suggestionsOpen = false;
            }, 200);
        },
        selectNext() {
            if (!this.suggestionsOpen || this.suggestions.length === 0) return;
            this.autocompleteIndex = (this.autocompleteIndex + 1) % this.suggestions.length;
        },
        selectPrev() {
            if (!this.suggestionsOpen || this.suggestions.length === 0) return;
            this.autocompleteIndex = (this.autocompleteIndex - 1 + this.suggestions.length) % this.suggestions.length;
        },
        chooseSuggestion(tag) {
            if (!tag) return;
            const clean = String(tag).trim().toLowerCase().replace(/^#/, '');
            if (clean) {
                this.$emit('add-tag', clean);
            }
            this.inputValue = '';
            this.suggestionsOpen = false;
            this.autocompleteIndex = -1;
        },
        submitTag() {
            if (!this.inputValue || !this.inputValue.trim()) return;
            if (this.suggestionsOpen && this.autocompleteIndex >= 0 && this.suggestions[this.autocompleteIndex]) {
                this.chooseSuggestion(this.suggestions[this.autocompleteIndex]);
                return;
            }
            const clean = this.inputValue.trim().toLowerCase().replace(/^#/, '');
            if (clean) {
                this.$emit('add-tag', clean);
            }
            this.inputValue = '';
            this.suggestionsOpen = false;
            this.autocompleteIndex = -1;
        }
    },
    template: `
        <div class="unified-tag-box">
            <div v-if="isLoading" class="tags-loading">Loading tags...</div>
            <div v-else class="tags-container tags-list">
                <span
                    v-for="tag in tags"
                    :key="tag"
                    class="tag-chip token-chip"
                    :class="{ 'favorite-chip': tag === 'favorited' }"
                    :style="clickableTags ? 'cursor: pointer;' : ''"
                    :title="clickableTags ? 'Click to filter by this tag' : ''"
                    @click="clickableTags && $emit('click-tag', tag)"
                >
                    <span class="tag-text">{{ tag === 'favorited' ? '★ favorited' : tag }}</span>
                    <button class="tag-remove" @click.stop="$emit('remove-tag', tag)" title="Remove tag">✕</button>
                </span>
                <span v-if="!tags || tags.length === 0" class="no-tags">No tags yet</span>
            </div>

            <div class="drawer-add-tag-box add-tag-section add-tag-box add-tag tag-autocomplete-container" style="margin-top: 8px;">
                <input
                    type="text"
                    v-model="inputValue"
                    :placeholder="placeholder"
                    class="tag-input"
                    @input="onInput"
                    @focus="onFocus"
                    @blur="onBlur"
                    @keydown.enter.prevent="submitTag"
                    @keydown.down.prevent="selectNext"
                    @keydown.up.prevent="selectPrev"
                    @keydown.escape="suggestionsOpen = false"
                >
                <button class="add-tag-button tag-add-btn" @click="submitTag">{{ buttonLabel }}</button>

                <div v-if="suggestionsOpen && suggestions.length > 0" class="tag-autocomplete-dropdown">
                    <div
                        v-for="(sug, sIdx) in suggestions"
                        :key="sug"
                        class="tag-autocomplete-item"
                        :class="{ active: sIdx === autocompleteIndex }"
                        @mousedown.prevent="chooseSuggestion(sug)"
                    >
                        <span class="tag-hash">#</span>
                        <span class="tag-name">{{ sug }}</span>
                    </div>
                </div>
            </div>
        </div>
    `
};

export default TagAutocompleteBox;
