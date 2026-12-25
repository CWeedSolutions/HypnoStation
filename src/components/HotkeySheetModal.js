/**
 * HotkeySheetModal.js
 * Discoverable '?' keyboard shortcut cheat-sheet overlay for live sessions.
 */
export const STAGE_HOTKEY_GROUPS = [
    {
        title: 'Hardware Safety & Tactile Live Controls',
        items: [
            { keys: ['F12'], desc: 'Instant 0 ms Hardware Emergency Stop (zeroes Ch A & B)' },
            { keys: ['E'], desc: 'Edge & Hold — drop to gentle hold rhythm and rebuild' },
            { keys: ['R'], desc: 'Resume rebuild immediately from Edge Hold' },
            { keys: ['W'], desc: 'Start Climax Wind-Up stage' },
            { keys: ['U'], desc: 'Jump to Summit stage' },
            { keys: ['N'], desc: 'Climax Now — 2 s full drive into contraction series (FOC-Stim & Coyote 3.0)' },
            { keys: ['L'], desc: 'Transition to Landing / Afterglow stage' },
            { keys: ['P'], desc: 'Return to steady Plateau' },
            { keys: ['B'], desc: 'Sweet-Spot Bookmark — snapshot live tactile state (FOC-Stim & Coyote 3.0, when Telemetry is ON)' },
            { keys: ['Knob Click'], desc: 'FOC-Stim Hardware Rotary: Short Click = Next Neural iS Point • Double Click = Sweet Spot ★' },
            { keys: ['1', '2'], desc: 'Toggle Candidate 1 / 2 (Blind Feel Lab) or Pattern A / B (Neural iS A/B Duel, both backends)' },
            { keys: ['T', 'X', 'Enter'], desc: 'Neural iS A/B Duel (FOC-Stim & Coyote 3.0): Tie (T), Skip pair (X), or Vote active pattern (Enter)' },
            { keys: ['Space', '[', ']'], desc: 'Neural iS Ridge Sweep (both backends): Stamp Peak (Space) • Scrub Left / Right ±8% ([ / ]) • Reroll (X)' },
            { keys: ['D', 'Z'], desc: 'Neural iS Live (both backends): Too Sharp / Dislike & Skip (D) • Undo Last Trial / Vote (Z)' }
        ]
    },
    {
        title: 'Stage Playback & Navigation',
        items: [
            { keys: ['Space'], desc: 'Play / Pause active media or stage transport' },
            { keys: ['←', '→'], desc: 'Previous / Next item or clip' },
            { keys: ['F'], desc: 'Toggle Favorite on current item' },
            { keys: ['Esc'], desc: 'Close modal, drawer, or exit full-stage view' },
            { keys: ['?'], desc: 'Toggle this Keyboard Shortcuts overlay' }
        ]
    }
];

export const HotkeySheetModal = {
    name: 'HotkeySheetModal',
    props: {
        visible: { type: Boolean, default: false },
        groups: { type: Array, default: () => STAGE_HOTKEY_GROUPS }
    },
    emits: ['close'],
    mounted() {
        this._onKeyDown = (e) => {
            if (!this.visible || !e) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                e.stopPropagation();
                this.$emit('close');
            }
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', this._onKeyDown);
        }
    },
    beforeUnmount() {
        if (typeof window !== 'undefined' && this._onKeyDown) {
            window.removeEventListener('keydown', this._onKeyDown);
        }
    },
    template: `
        <transition name="fade-modal">
            <div
                v-if="visible"
                class="hotkey-sheet-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label="Keyboard Shortcuts"
                @click.self="$emit('close')"
            >
                <div class="hotkey-sheet-card" @click.stop>
                    <div class="hotkey-sheet-header">
                        <div class="hotkey-sheet-title-wrap">
                            <span class="hotkey-sheet-badge">?</span>
                            <h3>Live Session Keyboard Shortcuts</h3>
                        </div>
                        <button
                            type="button"
                            class="settings-close-btn"
                            @click="$emit('close')"
                            aria-label="Close Keyboard Shortcuts"
                            title="Close (Escape)"
                        >✕</button>
                    </div>
                    <div class="hotkey-sheet-body">
                        <div v-for="group in groups" :key="group.title" class="hotkey-group">
                            <h4>{{ group.title }}</h4>
                            <div class="hotkey-rows">
                                <div v-for="item in group.items" :key="item.desc" class="hotkey-row">
                                    <span class="hotkey-keys">
                                        <kbd v-for="k in item.keys" :key="k" class="floating-kbd hotkey-kbd-lg">{{ k }}</kbd>
                                    </span>
                                    <span class="hotkey-desc">{{ item.desc }}</span>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div class="hotkey-sheet-footer">
                        <span>Press <kbd class="floating-kbd">?</kbd> or <kbd class="floating-kbd">Esc</kbd> anytime to close</span>
                        <button type="button" class="settings-done-btn" @click="$emit('close')">Done</button>
                    </div>
                </div>
            </div>
        </transition>
    `
};

export default HotkeySheetModal;
