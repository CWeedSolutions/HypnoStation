/**
 * AppIcon.js
 * Unified Vector SVG Icon Component for HypnoStation.
 * Replaces OS-dependent emoji glyphs across browsers, cards, details panels, and modals
 * with crisp, theme-adaptive vector stroke and fill icons.
 */
export const AppIcon = {
    name: 'AppIcon',
    props: {
        name: { type: String, required: true },
        size: { type: [Number, String], default: 14 },
        strokeWidth: { type: [Number, String], default: 2 }
    },
    computed: {
        normalizedName() {
            const raw = String(this.name || '').trim();
            if (raw === '👁' || raw === '👁️' || raw === 'eye' || raw === 'views') return 'eye';
            if (raw === '🎧' || raw === 'headphones' || raw === 'listens') return 'headphones';
            if (raw === '🎵' || raw === '🎶' || raw === 'music' || raw === 'audio') return 'music';
            if (raw === '🎬' || raw === '📹' || raw === 'video' || raw === 'videos') return 'video';
            if (raw === '📷' || raw === '🖼️' || raw === '🖼' || raw === 'image' || raw === 'photos' || raw === 'picture') return 'image';
            if (raw === '📁' || raw === '📂' || raw === 'folder') return 'folder';
            if (raw === '✨' || raw === 'sparkles' || raw === 'both') return 'sparkles';
            if (raw === '🎼' || raw === 'arc' || raw === 'playlist') return 'playlist';
            if (raw === '🎛️' || raw === '🎛' || raw === 'sliders' || raw === 'edit-sliders') return 'sliders';
            if (raw === '💡' || raw === 'bulb' || raw === 'tip') return 'bulb';
            if (raw === '⛶' || raw === 'fullscreen' || raw === 'expand') return 'fullscreen';
            if (raw === '🏷️' || raw === '🏷' || raw === 'tag') return 'tag';
            if (raw === '🗑️' || raw === '🗑' || raw === 'trash' || raw === 'delete') return 'trash';
            if (raw === '📊' || raw === '📈' || raw === 'stats' || raw === 'chart' || raw === 'analytics') return 'stats';
            if (raw === '⬇️' || raw === '⬇' || raw === 'download' || raw === 'downloads') return 'download';
            if (raw === '✂️' || raw === '✂' || raw === 'scissors' || raw === 'cut' || raw === 'extract') return 'scissors';
            if (raw === '⏱️' || raw === '⏱' || raw === 'clock' || raw === 'time' || raw === 'timer') return 'clock';
            return raw.toLowerCase();
        }
    },
    template: `
        <span class="app-vector-icon" style="display: inline-flex; align-items: center; justify-content: center; vertical-align: middle; line-height: 1; flex-shrink: 0;">
            <!-- Eye / Views -->
            <svg v-if="normalizedName === 'eye'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                <circle cx="12" cy="12" r="3"></circle>
            </svg>
            <!-- Headphones / Listens -->
            <svg v-else-if="normalizedName === 'headphones'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 18v-6a9 9 0 0 1 18 0v6"></path>
                <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"></path>
            </svg>
            <!-- Music Note / Audio -->
            <svg v-else-if="normalizedName === 'music'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M9 18V5l12-2v13"></path>
                <circle cx="6" cy="18" r="3"></circle>
                <circle cx="18" cy="16" r="3"></circle>
            </svg>
            <!-- Video / Film -->
            <svg v-else-if="normalizedName === 'video'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"></rect>
                <line x1="7" y1="2" x2="7" y2="22"></line>
                <line x1="17" y1="2" x2="17" y2="22"></line>
                <line x1="2" y1="12" x2="22" y2="12"></line>
                <line x1="2" y1="7" x2="7" y2="7"></line>
                <line x1="2" y1="17" x2="7" y2="17"></line>
                <line x1="17" y1="17" x2="22" y2="17"></line>
                <line x1="17" y1="7" x2="22" y2="7"></line>
            </svg>
            <!-- Image / Photo -->
            <svg v-else-if="normalizedName === 'image'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                <circle cx="8.5" cy="8.5" r="1.5"></circle>
                <polyline points="21 15 16 10 5 21"></polyline>
            </svg>
            <!-- Folder -->
            <svg v-else-if="normalizedName === 'folder'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
            </svg>
            <!-- Sparkles / Hybrid Both -->
            <svg v-else-if="normalizedName === 'sparkles'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
                <polyline points="2 17 12 22 22 17"></polyline>
                <polyline points="2 12 12 17 22 12"></polyline>
            </svg>
            <!-- Playlist / Stage Arc -->
            <svg v-else-if="normalizedName === 'playlist'" :width="size" :height="size" viewBox="0 0 24 24" fill="currentColor">
                <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"></path>
            </svg>
            <!-- Sliders / Edit Layout -->
            <svg v-else-if="normalizedName === 'sliders'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <line x1="4" y1="21" x2="4" y2="14"></line>
                <line x1="4" y1="10" x2="4" y2="3"></line>
                <line x1="12" y1="21" x2="12" y2="12"></line>
                <line x1="12" y1="8" x2="12" y2="3"></line>
                <line x1="20" y1="21" x2="20" y2="16"></line>
                <line x1="20" y1="12" x2="20" y2="3"></line>
                <line x1="1" y1="14" x2="7" y2="14"></line>
                <line x1="9" y1="8" x2="15" y2="8"></line>
                <line x1="17" y1="16" x2="23" y2="16"></line>
            </svg>
            <!-- Bulb / Tip -->
            <svg v-else-if="normalizedName === 'bulb'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M9 18h6"></path>
                <path d="M10 22h4"></path>
                <path d="M12 2a7 7 0 0 0-4 12.7V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.3A7 7 0 0 0 12 2z"></path>
            </svg>
            <!-- Fullscreen -->
            <svg v-else-if="normalizedName === 'fullscreen'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="15 3 21 3 21 9"></polyline>
                <polyline points="9 21 3 21 3 15"></polyline>
                <line x1="21" y1="3" x2="14" y2="10"></line>
                <line x1="3" y1="21" x2="10" y2="14"></line>
            </svg>
            <!-- Tag -->
            <svg v-else-if="normalizedName === 'tag'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
                <line x1="7" y1="7" x2="7.01" y2="7"></line>
            </svg>
            <!-- Trash -->
            <svg v-else-if="normalizedName === 'trash'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            </svg>
            <!-- Stats / Analytics -->
            <svg v-else-if="normalizedName === 'stats'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <line x1="18" y1="20" x2="18" y2="10"></line>
                <line x1="12" y1="20" x2="12" y2="4"></line>
                <line x1="6" y1="20" x2="6" y2="14"></line>
            </svg>
            <!-- Download -->
            <svg v-else-if="normalizedName === 'download'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="7 10 12 15 17 10"></polyline>
                <line x1="12" y1="15" x2="12" y2="3"></line>
            </svg>
            <!-- Scissors / Extract -->
            <svg v-else-if="normalizedName === 'scissors'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="6" cy="6" r="3"></circle>
                <circle cx="6" cy="18" r="3"></circle>
                <line x1="20" y1="4" x2="8.12" y2="15.88"></line>
                <line x1="14.47" y1="14.48" x2="20" y2="20"></line>
                <line x1="8.12" y1="8.12" x2="12" y2="12"></line>
            </svg>
            <!-- Clock / Time -->
            <svg v-else-if="normalizedName === 'clock'" :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <polyline points="12 6 12 12 16 14"></polyline>
            </svg>
            <!-- Fallback Circle -->
            <svg v-else :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor" :stroke-width="strokeWidth">
                <circle cx="12" cy="12" r="9"></circle>
            </svg>
        </span>
    `
};

export default AppIcon;
