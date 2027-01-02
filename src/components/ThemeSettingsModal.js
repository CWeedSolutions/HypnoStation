export const HYPNOSTATION_THEMES = [
    { key: 'hypnostation', name: 'HypnoStation Dark', description: 'Deep obsidian midnight navy with electric cobalt and luminous sky cyan accents', swatches: ['#1a1a2e', '#1e1e32', '#4a6cf7', '#38bdf8', '#ffffff'] },
    { key: 'dracula', name: 'Dracula', description: 'Dark gothic slate with vibrant purple, hot pink, and electric cyan', swatches: ['#282a36', '#21222c', '#bd93f9', '#ff79c6', '#8be9fd'] },
    { key: 'nord', name: 'Nord', description: 'Arctic polar night palette with cool frost blue, aurora green, and snow white', swatches: ['#2e3440', '#3b4252', '#88c0d0', '#a3be8c', '#eceff4'] },
    { key: 'catppuccin', name: 'Catppuccin Mocha', description: 'Soothing warm dark pastel palette with mauve, flamingo pink, and teal', swatches: ['#1e1e2e', '#313244', '#cba6f7', '#f5c2e7', '#94e2d5'] },
    { key: 'monokai', name: 'Monokai Pro', description: 'Warm charcoal contrast with luminous yellow, mint green, and coral rose', swatches: ['#222222', '#2d2a2e', '#ffd866', '#a9dc76', '#ff6188'] },
    { key: 'cyberpunk', name: 'Cyberpunk Neon', description: 'High-contrast synthwave night with high-voltage cyan, magenta, and cyber yellow', swatches: ['#0f0e17', '#1c192b', '#00f0ff', '#ff007f', '#fcee0a'] },
    { key: 'tokyo_night', name: 'Tokyo Night', description: 'Atmospheric Tokyo midnight navy with electric blue, storm purple, and sky cyan', swatches: ['#1a1b26', '#24283b', '#7aa2f7', '#bb9af7', '#7dcfff'] },
    { key: 'solarized_dark', name: 'Solarized Dark', description: 'Precision dark teal contrast with cyan, ocean blue, and warm solar amber', swatches: ['#002b36', '#073642', '#2aa198', '#268bd2', '#b58900'] },
    { key: 'synthwave', name: 'Synthwave 84', description: 'Retro neon outrun with neon pink, cyan grid lines, and sunset orange glow', swatches: ['#1a102f', '#241744', '#ff71ce', '#01cdfe', '#ff9e64'] },
    { key: 'gruvbox', name: 'Gruvbox Dark', description: 'Warm retro groove with vintage orange, golden amber, and aqua sage', swatches: ['#282828', '#1d2021', '#fe8019', '#fabd2f', '#8ec07c'] },
    { key: 'emerald', name: 'Emerald Forest', description: 'Deep mystical dark evergreen with rich emerald, luminous mint, and warm gold', swatches: ['#0c1f17', '#132a20', '#10b981', '#34d399', '#f59e0b'] },
    { key: 'rose_pine', name: 'Rosé Pine', description: 'Soho dark vintage aesthetic with dusty rose, iris lavender, and foam teal', swatches: ['#191724', '#1f1d2e', '#ebbcba', '#c4a7e7', '#9ccfd8'] },
    { key: 'oled_midnight', name: 'OLED Midnight', description: 'Pure #000000 zero-glow black built for dark rooms and OLED displays with calm cobalt telemetry accents', swatches: ['#000000', '#050508', '#3b82f6', '#38bdf8', '#e2e8f0'] }
];

export function applyThemePreference(themeKey) {
    const valid = HYPNOSTATION_THEMES.some(t => t.key === themeKey);
    const active = valid ? themeKey : 'hypnostation';
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-theme', active);
    }
    if (typeof localStorage !== 'undefined') {
        localStorage.setItem('app_theme', active);
    }
    if (typeof window !== 'undefined' && window.dataService && typeof window.dataService.setSetting === 'function') {
        window.dataService.setSetting('app_theme', active).catch(() => {});
    }
    return active;
}

export async function loadThemePreference() {
    let saved = (typeof localStorage !== 'undefined') ? localStorage.getItem('app_theme') : null;
    if (!saved && typeof window !== 'undefined' && window.dataService && typeof window.dataService.getSetting === 'function') {
        try {
            saved = await window.dataService.getSetting('app_theme');
        } catch (e) {}
    }
    const resolved = HYPNOSTATION_THEMES.some(t => t.key === saved) ? saved : 'hypnostation';
    return applyThemePreference(resolved);
}

export const ThemeSettingsModal = {
    name: 'ThemeSettingsModal',
    props: {
        visible: { type: Boolean, default: false },
        currentTheme: { type: String, default: 'hypnostation' },
        themes: { type: Array, default: () => HYPNOSTATION_THEMES }
    },
    emits: ['select-theme', 'close'],
    data() {
        return {
            mediaRoot: null,
            mediaRootBusy: false,
            mediaRootMessage: ''
        };
    },
    methods: {
        async loadMediaRoot() {
            const api = (typeof window !== 'undefined') ? window.electronAPI : null;
            if (!api || typeof api.getMediaRoot !== 'function') return;
            try { this.mediaRoot = await api.getMediaRoot(); } catch (_) { this.mediaRoot = null; }
        },
        async runMediaRootAction(method) {
            const api = (typeof window !== 'undefined') ? window.electronAPI : null;
            if (!api || typeof api[method] !== 'function' || this.mediaRootBusy) return;
            this.mediaRootBusy = true;
            this.mediaRootMessage = '';
            try {
                const res = await api[method]();
                if (res && res.relaunching) this.mediaRootMessage = 'Restarting…';
                else if (res && res.unchanged && method === 'chooseMediaRoot') this.mediaRootMessage = 'That is already the media folder.';
                else if (res && res.error) this.mediaRootMessage = res.error;
            } catch (err) {
                this.mediaRootMessage = (err && err.message) || String(err);
            } finally {
                this.mediaRootBusy = false;
            }
        }
    },
    computed: {
        activeThemeName() {
            const match = (this.themes || HYPNOSTATION_THEMES).find(t => t.key === this.currentTheme);
            return match ? match.name : this.currentTheme;
        }
    },
    watch: {
        visible(isOpen) {
            if (isOpen) {
                this._prevFocusEl = (typeof document !== 'undefined') ? document.activeElement : null;
                this.mediaRootMessage = '';
                this.loadMediaRoot();
            } else if (this._prevFocusEl && typeof this._prevFocusEl.focus === 'function') {
                const target = this._prevFocusEl;
                this._prevFocusEl = null;
                this.$nextTick(() => {
                    try { target.focus(); } catch (_) {}
                });
            }
        }
    },
    mounted() {
        this._handleEscapeKey = (e) => {
            if (this.visible && e && e.key === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                e.stopPropagation();
                this.$emit('close');
            }
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', this._handleEscapeKey);
        }
    },
    beforeUnmount() {
        if (typeof window !== 'undefined' && this._handleEscapeKey) {
            window.removeEventListener('keydown', this._handleEscapeKey);
        }
    },
    template: `
        <transition name="fade-modal">
            <div v-if="visible" class="settings-modal-backdrop" role="dialog" aria-modal="true" aria-label="Application Settings" @click.self="$emit('close')">
                <div class="settings-modal-card">
                    <div class="settings-modal-header">
                        <div class="settings-header-title">
                            <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" style="color: var(--accent-primary);">
                                <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>
                            </svg>
                            <h3>Application Settings</h3>
                        </div>
                        <button type="button" class="settings-close-btn" @click="$emit('close')" aria-label="Close Settings" title="Close Settings (Escape)">✕</button>
                    </div>

                    <div class="settings-modal-body">
                        <div class="settings-section media-root-section" v-if="mediaRoot" style="margin-bottom: 24px;">
                            <div class="settings-section-header">
                                <h4>Media Library Folder</h4>
                                <span class="settings-section-subtitle">Videos go in <code>files\\clips</code> inside this folder, audio in <code>files\\soundbites</code>, images in <code>files\\pictures</code>. You can also drag files from Explorer onto the window to copy them in.</span>
                            </div>
                            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                                <code style="flex:1 1 260px; min-width:0; overflow-wrap:anywhere; padding:7px 10px; border-radius:8px; background:var(--bg-tertiary, rgba(255,255,255,0.06)); color:var(--text-primary); font-size:0.8rem;">{{ mediaRoot.path }}</code>
                                <button type="button" class="settings-done-btn" :disabled="mediaRootBusy || mediaRoot.envOverride" @click="runMediaRootAction('chooseMediaRoot')" title="Pick a different media folder (restarts HypnoStation)">Change…</button>
                                <button type="button" class="settings-done-btn" :disabled="mediaRootBusy" @click="runMediaRootAction('openMediaRoot')" title="Open the clips folder in Explorer">Open</button>
                                <button v-if="mediaRoot.chosen && !mediaRoot.envOverride" type="button" class="settings-done-btn" :disabled="mediaRootBusy" @click="runMediaRootAction('resetMediaRoot')" title="Go back to the default media folder (restarts HypnoStation)">Use default</button>
                            </div>
                            <div v-if="mediaRoot.envOverride" class="settings-section-subtitle" style="margin-top:8px;">Set by the HYPNOSTATION_MEDIA_ROOT environment variable, so it can't be changed here.</div>
                            <div v-if="mediaRootMessage" class="settings-section-subtitle" style="margin-top:8px; color: var(--accent-primary);">{{ mediaRootMessage }}</div>
                        </div>

                        <div class="settings-section">
                            <div class="settings-section-header">
                                <h4>Interface Color Themes</h4>
                                <span class="settings-section-subtitle">Select a 5-color palette to customize primary, secondary, and surface accents across the application.</span>
                            </div>

                            <div class="theme-grid">
                                <button
                                    v-for="theme in (themes && themes.length ? themes : [])"
                                    :key="theme.key"
                                    type="button"
                                    class="theme-card"
                                    :class="{ 'active': currentTheme === theme.key }"
                                    :aria-pressed="currentTheme === theme.key ? 'true' : 'false'"
                                    @click="$emit('select-theme', theme.key)"
                                >
                                    <div class="theme-card-header">
                                        <span class="theme-card-name">{{ theme.name }}</span>
                                        <span v-if="currentTheme === theme.key" class="theme-active-badge">✓ Active</span>
                                    </div>
                                    <p class="theme-card-desc">{{ theme.description }}</p>
                                    <div class="theme-swatch-row">
                                        <div
                                            v-for="(color, cIdx) in theme.swatches"
                                            :key="cIdx"
                                            class="theme-swatch"
                                            :style="{ backgroundColor: color }"
                                            :title="color"
                                        ></div>
                                    </div>
                                </button>
                            </div>
                        </div>
                    </div>

                    <div class="settings-modal-footer">
                        <span class="settings-footer-info">Active Theme: <strong>{{ activeThemeName }}</strong></span>
                        <button type="button" class="settings-done-btn" @click="$emit('close')">Done</button>
                    </div>
                </div>
            </div>
        </transition>
    `
};

export default ThemeSettingsModal;
