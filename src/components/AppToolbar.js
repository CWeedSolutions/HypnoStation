import { WindowControlsGroup } from './WindowControlsGroup.js';

/**
 * AppToolbar.js
 * Unified Top Navigation Bar Component for HypnoStation.
 * Provides consistent 7-mode navigation (Videos, Images, Audio, Shuffle Mode, Video Downloader, Usage Statistics, Coyote Studio),
 * Home navigation button, center breadcrumb/title slot, optional settings button, application logo, and window controls.
 */
export const AppToolbar = {
    name: 'AppToolbar',
    components: {
        WindowControlsGroup
    },
    props: {
        activeMode: {
            type: String,
            default: 'videos' // 'videos' | 'images' | 'audio' | 'shuffle' | 'downloader' | 'stats'
        },
        isWindowMaximized: {
            type: Boolean,
            default: false
        },
        showHomeButton: {
            type: Boolean,
            default: true
        },
        showSettingsButton: {
            type: Boolean,
            default: false
        }
    },
    emits: [
        'go-home',
        'go-images',
        'go-audio',
        'go-shuffle',
        'go-downloader',
        'go-stats',
        'go-coyote',
        'open-settings',
        'minimize',
        'maximize',
        'close'
    ],
    template: `
        <div class="control_bar_container">
            <div class="control_bar" role="toolbar" aria-label="Application Navigation">
                <div class="nav-buttons" v-if="showHomeButton">
                    <button
                        type="button"
                        class="toolbar-icon-btn"
                        @click="$emit('go-home')"
                        aria-label="Back to Video Browser"
                        title="Back to Video Browser"
                    >
                        <img
                            src="src/svg/material-symbols_home.svg"
                            alt=""
                            aria-hidden="true"
                        >
                    </button>
                </div>

                <!-- Breadcrumbs or Custom Center Content -->
                <div class="address-bar-container">
                    <slot name="center">
                        <div class="breadcrumbs">
                            <span class="breadcrumb-item">
                                <button type="button" class="breadcrumb-link breadcrumb-link-btn" @click="$emit('go-home')">Videos</button>
                                <span class="breadcrumb-separator">›</span>
                            </span>
                            <span class="breadcrumb-item">
                                <span class="breadcrumb-link" style="color: var(--text-primary, #fff); font-weight: 600;">
                                    {{ activeMode === 'shuffle' ? 'Shuffle Mode' : (activeMode === 'images' ? 'Images' : (activeMode === 'audio' ? 'Audio' : (activeMode === 'downloader' ? 'Downloader' : (activeMode === 'stats' || activeMode === 'usage_statistics' ? 'Usage Statistics' : (activeMode === 'coyote' || activeMode === 'coyote_controller' ? 'Tactile Studio' : 'Browser'))))) }}
                                </span>
                            </span>
                        </div>
                    </slot>
                </div>

                <!-- Unified 7-Mode Navigation Toolbar -->
                <div class="quick-actions" role="navigation" aria-label="Primary Views">
                    <!-- 1. Video Browser -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'videos' || activeMode === 'home' }"
                        :aria-current="(activeMode === 'videos' || activeMode === 'home') ? 'page' : undefined"
                        aria-label="Video Browser"
                        @click="$emit('go-home')"
                        title="Video Browser"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
                        </svg>
                    </button>

                    <!-- 2. Image Browser -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'images' }"
                        :aria-current="activeMode === 'images' ? 'page' : undefined"
                        aria-label="Image Browser"
                        @click="$emit('go-images')"
                        title="Image Browser"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
                        </svg>
                    </button>

                    <!-- 3. Audio Browser -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'audio' }"
                        :aria-current="activeMode === 'audio' ? 'page' : undefined"
                        aria-label="Audio Browser and Playlists"
                        @click="$emit('go-audio')"
                        title="Audio Browser & Playlists"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/>
                        </svg>
                    </button>

                    <!-- 4. Shuffle Mode -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'shuffle' }"
                        :aria-current="activeMode === 'shuffle' ? 'page' : undefined"
                        aria-label="Shuffle Mode Layouts"
                        @click="$emit('go-shuffle')"
                        title="Shuffle Mode Layouts"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
                        </svg>
                    </button>

                    <!-- 5. Video Downloader -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'downloader' }"
                        :aria-current="activeMode === 'downloader' ? 'page' : undefined"
                        aria-label="Video Downloader"
                        @click="$emit('go-downloader')"
                        title="Video Downloader (yt-dlp & ffmpeg)"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>
                        </svg>
                    </button>

                    <!-- 6. Usage Statistics -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'stats' || activeMode === 'usage_statistics' }"
                        :aria-current="(activeMode === 'stats' || activeMode === 'usage_statistics') ? 'page' : undefined"
                        aria-label="Usage Statistics and Analytics"
                        @click="$emit('go-stats')"
                        title="Usage Statistics & Analytics"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M5 9.2h3V19H5V9.2zM10.6 5h2.8v14h-2.8V5zm5.6 8H19v6h-2.8v-6z"/>
                        </svg>
                    </button>

                    <!-- 7. Dedicated Coyote 3.0 Studio -->
                    <button
                        type="button"
                        class="toolbar-fav-btn"
                        :class="{ active: activeMode === 'coyote' || activeMode === 'coyote_controller' }"
                        :aria-current="(activeMode === 'coyote' || activeMode === 'coyote_controller') ? 'page' : undefined"
                        aria-label="Coyote 3.0 Tactile Entrainment Studio"
                        @click="$emit('go-coyote')"
                        title="Coyote 3.0 Tactile Entrainment & Preset Studio"
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>
                        </svg>
                    </button>
                </div>

                <slot name="right">
                    <button
                        v-if="showSettingsButton"
                        type="button"
                        class="toolbar-icon-btn"
                        @click="$emit('open-settings')"
                        aria-label="Open Theme Settings"
                        title="Theme Settings"
                    >
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>
                        </svg>
                    </button>
                </slot>

                <p class="logo"><span class="logo-hypno">Hypno</span><span class="logo-station">Station</span></p>

                <window-controls-group
                    :is-window-maximized="isWindowMaximized"
                    @minimize="$emit('minimize')"
                    @maximize="$emit('maximize')"
                    @close="$emit('close')"
                ></window-controls-group>
            </div>
        </div>
    `
};

export default AppToolbar;
