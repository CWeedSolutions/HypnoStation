// Auto-restore saved theme on initial boot
if (typeof document !== 'undefined') {
    const savedTheme = (typeof localStorage !== 'undefined') ? localStorage.getItem('app_theme') : null;
    if (savedTheme) {
        document.documentElement.setAttribute('data-theme', savedTheme);
    }
    if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.platform === 'darwin') {
        document.documentElement.classList.add('platform-darwin');
    }
}

/**
 * app.js
 * Decoupled, pure JavaScript root application entrypoint for HypnoStation.
 * Mounts Vue 3 with BridgeClient and DataService.
 */

const { createApp } = (typeof Vue !== 'undefined') ? Vue : (typeof window !== 'undefined' ? window.Vue : {});

import { BridgeClient } from './src/services/BridgeClient.js';
import { DataService } from './src/services/DataService.js';

import { video_browser } from './src/modules/video_browser.js';
import { layout_editor } from './src/modules/layout_editor.js';
import { layout_player } from './src/modules/layout_player.js';
import { layout_selector } from './src/modules/layout_selector.js';
import { video_player } from './src/modules/video_player.js';
import { image_browser } from './src/modules/image_browser.js';
import { audio_browser } from './src/modules/audio_browser.js';
import { downloader } from './src/modules/downloader.js';
import { usage_statistics } from './src/modules/usage_statistics.js';
import { coyote_controller } from './src/modules/coyote_controller.js';
import { registerSharedComponents } from './src/components/index.js';
import { installExternalDropImport } from './src/services/ExternalDropImport.js';

// 1. Initialize Event Bridge, Data Service, and Dedicated Window Manager on window
if (typeof window !== 'undefined') {
    window.socket = new BridgeClient('ws://localhost:8085');
    window.dataService = new DataService(window.socket);

    window.hypnostationWindow = {
        minimize() {
            if (window.electronAPI && typeof window.electronAPI.minimizeWindow === 'function') {
                return window.electronAPI.minimizeWindow();
            }
            return false;
        },
        async maximize() {
            if (window.electronAPI && typeof window.electronAPI.maximizeWindow === 'function') {
                const res = await window.electronAPI.maximizeWindow();
                window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isMaximized: res } }));
                return res;
            } else if (typeof document !== 'undefined') {
                if (!document.fullscreenElement) {
                    document.documentElement.requestFullscreen().catch((err) => { void err; });
                    window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isMaximized: true } }));
                    return true;
                } else {
                    document.exitFullscreen().catch((err) => { void err; });
                    window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isMaximized: false } }));
                    return false;
                }
            }
            return false;
        },
        async toggleFullscreen() {
            if (window.electronAPI && typeof window.electronAPI.toggleFullscreen === 'function') {
                const isFs = await window.electronAPI.toggleFullscreen();
                window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isFullScreen: isFs } }));
                return isFs;
            } else if (typeof document !== 'undefined') {
                if (!document.fullscreenElement) {
                    await document.documentElement.requestFullscreen().catch((err) => { void err; });
                    window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isFullScreen: true } }));
                    return true;
                } else {
                    await document.exitFullscreen().catch((err) => { void err; });
                    window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isFullScreen: false } }));
                    return false;
                }
            }
            return false;
        },
        async collapse() {
            let collapsed = false;
            if (window.electronAPI && typeof window.electronAPI.collapseWindow === 'function') {
                collapsed = await window.electronAPI.collapseWindow();
            } else if (typeof document !== 'undefined') {
                collapsed = !document.body.classList.contains('window-is-collapsed');
            }
            if (typeof document !== 'undefined') {
                document.body.classList.toggle('window-is-collapsed', collapsed);
            }
            window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: { isCollapsed: collapsed } }));
            return collapsed;
        },
        close() {
            if (window.electronAPI && typeof window.electronAPI.closeWindow === 'function') {
                return window.electronAPI.closeWindow();
            } else if (typeof window !== 'undefined') {
                window.close();
            }
            return true;
        }
    };

    if (window.electronAPI && typeof window.electronAPI.onWindowState === 'function') {
        window.electronAPI.onWindowState((data) => {
            if (data && data.isFullScreen !== undefined && typeof document !== 'undefined') {
                document.body.classList.toggle('window-is-fullscreen', Boolean(data.isFullScreen));
            }
            window.dispatchEvent(new CustomEvent('hypnostation-window-state', { detail: data }));
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onMenubarToggled === 'function') {
        window.electronAPI.onMenubarToggled((detail) => {
            window.dispatchEvent(new CustomEvent('hypnostation-menubar-toggled', { detail }));
        });
    }
}

export async function bootstrap() {
    // 2. Preload media from DataService (SQLite / IPC / Cache) before mount
    if (typeof window !== 'undefined' && window.dataService) {
        await window.dataService.preload();
    }

    let searchStr = (typeof window !== 'undefined' && window.location) ? (window.location.search || '') : '';
    if (!searchStr && typeof window !== 'undefined' && window.location && window.location.hash) {
        searchStr = window.location.hash.replace(/^#\??/, '');
    }
    const urlParams = searchStr ? new URLSearchParams(searchStr.startsWith('?') ? searchStr : '?' + searchStr) : null;
    const isChildWindow = Boolean(urlParams && urlParams.get('windowType') === 'child');
    const childWindowId = urlParams ? urlParams.get('windowId') : null;
    let initialChildLayout = null;
    if (urlParams && urlParams.get('initialLayout')) {
        try {
            initialChildLayout = JSON.parse(decodeURIComponent(urlParams.get('initialLayout')));
        } catch(e) {
            initialChildLayout = null;
        }
    }

    const createAppFn = (typeof Vue !== 'undefined' && typeof Vue.createApp === 'function')
        ? Vue.createApp
        : ((typeof window !== 'undefined' && window.Vue && typeof window.Vue.createApp === 'function')
            ? window.Vue.createApp
            : (typeof createApp === 'function' ? createApp : null));

    if (!createAppFn) {
        console.error('HypnoStation: Vue createApp is not available.');
        return null;
    }

    const defaultChildView = (initialChildLayout && initialChildLayout.playerMode) ? 'layout_player' : 'layout_editor';

    const app = createAppFn({
        data() {
            return {
                temp: initialChildLayout || '',
                views: [
                    'video_browser',
                    'layout_editor',
                    'layout_player',
                    'layout_selector',
                    'video_player',
                    'image_browser',
                    'audio_browser',
                    'downloader',
                    'usage_statistics',
                    'coyote_controller'
                ],
                current_view: isChildWindow ? defaultChildView : 'video_browser',
                is_child_window: isChildWindow,
                child_window_id: childWindowId
            };
        },
        mounted() {
            if (typeof window !== 'undefined') {
                this._rootKeydownHandler = (e) => {
                    // Browser-style F11 exclusive fullscreen toggle across all views
                    if (e.key === 'F11') {
                        e.preventDefault();
                        if (window.hypnostationWindow && typeof window.hypnostationWindow.toggleFullscreen === 'function') {
                            window.hypnostationWindow.toggleFullscreen();
                        }
                        return;
                    }
                    if (e.key === 'Escape' && !isChildWindow && !e.defaultPrevented) {
                        if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
                        if (
                            this.current_view === 'layout_selector' ||
                            this.current_view === 'downloader' ||
                            this.current_view === 'usage_statistics' ||
                            this.current_view === 'coyote_controller'
                        ) {
                            this.open('video_browser');
                        }
                    }
                };
                window.addEventListener('keydown', this._rootKeydownHandler);
                // Drag files/folders in from Explorer (child windows only block navigation, no import)
                this._removeExternalDrop = installExternalDropImport({ enabled: !isChildWindow });
            }
        },
        beforeUnmount() {
            if (typeof window !== 'undefined' && this._rootKeydownHandler) {
                window.removeEventListener('keydown', this._rootKeydownHandler);
            }
            if (this._removeExternalDrop) this._removeExternalDrop();
        },
        methods: {
            open(view) {
                if (view && view.constructor === Array) {
                    this.temp = view[1];
                    view = view[0];
                }
                // Normalize legacy view aliases seamlessly
                if (view === 'file_browser') view = 'video_browser';
                if (view === 'shufflemode_selector') view = 'layout_selector';
                if (view === 'shuffler') view = 'layout_editor';
                if (view === 'stats') view = 'usage_statistics';
                if (view === 'coyote') view = 'coyote_controller';

                if (this.current_view !== view) {
                    this.current_view = view;
                    if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('hypnostation-view-changed', { detail: { view } }));
                    }
                }
            },
        },
        components: {
            video_browser,
            layout_editor,
            layout_player,
            layout_selector,
            file_browser: video_browser,
            shuffler: layout_editor,
            shufflemode_selector: layout_selector,
            video_player,
            image_browser,
            audio_browser,
            downloader,
            usage_statistics,
            coyote_controller
        },
    });

    registerSharedComponents(app);
    app.component('coyote_controller', coyote_controller);
    app.component('coyote-controller', coyote_controller);

    if (typeof document !== 'undefined' && document.getElementById('app')) {
        app.mount('#app');
    }

    return app;
}

// Auto-bootstrap when executed in browser
if (typeof window !== 'undefined') {
    bootstrap().catch(err => console.error('HypnoStation bootstrap failed:', err));
}
