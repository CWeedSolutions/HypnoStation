import { HotkeySheetModal } from './HotkeySheetModal.js';
import { FOCSTIM_CLIMAX_PROFILES } from '../services/FocStimProtocol.js';

/**
 * FloatingStageControls.js
 * Decoupled Live Performance HUD + Collapsible Engineering Drawer + Isolated Window Chrome
 * + Persistent Hardware E-Stop + Ambient Dark-Room Telemetry Dot + '?' Hotkey Sheet.
 */
export const FloatingStageControls = {
    name: 'FloatingStageControls',
    components: {
        HotkeySheetModal
    },
    props: {
        autoHidden: { type: Boolean, default: false },
        hideHud: { type: Boolean, default: false },
        withToolbar: { type: Boolean, default: false },
        isChildWindow: { type: Boolean, default: false },
        isWindowMaximized: { type: Boolean, default: false },
        exitTitle: { type: String, default: 'Return / Exit (Escape)' },
        titleText: { type: String, default: '' },
        counterText: { type: String, default: '' },
        showPlayPause: { type: Boolean, default: false },
        isPlaying: { type: Boolean, default: false },
        playPauseTitle: { type: String, default: 'Play / Pause (Space)' },
        showPrevNext: { type: Boolean, default: false },
        hasPrev: { type: Boolean, default: true },
        hasNext: { type: Boolean, default: true },
        showSpeedSelector: { type: Boolean, default: false },
        speedOptions: { type: Array, default: () => [2, 4, 6, 8] },
        currentSpeed: { type: Number, default: 4 },
        showFavorite: { type: Boolean, default: false },
        isFavorited: { type: Boolean, default: false },
        showDrawerToggle: { type: Boolean, default: false },
        isDrawerOpen: { type: Boolean, default: false },
        drawerTitle: { type: String, default: 'Toggle Details Drawer' },
        showSettingsButton: { type: Boolean, default: false },
        settingsTitle: { type: String, default: 'Global Settings & Immersion Engines' },
        showCoyoteButton: { type: Boolean, default: false },
        isCoyoteActive: { type: Boolean, default: false },
        isCoyoteArmed: { type: Boolean, default: false },
        coyoteTitle: { type: String, default: 'Coyote 3.0 / FOC-Stim Engineering Panel' },
        // Live Performance HUD telemetry & quick controls
        coyotePower: { type: Number, default: 0 },
        coyoteLimit: { type: Number, default: 80 },
        coyoteLimitLocked: { type: Boolean, default: true },
        coyoteChannelAOnly: { type: Boolean, default: true },
        coyoteTargetB: { type: Number, default: 0 },
        coyoteLimitB: { type: Number, default: 80 },
        coyoteCurrentB: { type: Number, default: 0 },
        feelLabel: { type: String, default: '' },
        stageArcRunning: { type: Boolean, default: false },
        stageArcPaused: { type: Boolean, default: false },
        stageArcLabel: { type: String, default: '' },
        // Climax stage + 4-profile climax selector + edge-hold controls
        showClimaxControls: { type: Boolean, default: false },
        showClimaxProfileSelector: { type: Boolean, default: false },
        climaxProfile: { type: String, default: 'phasic_expulsion' },
        climaxProfiles: { type: Array, default: () => FOCSTIM_CLIMAX_PROFILES },
        climaxStage: { type: String, default: 'off' },
        climaxRemainingSec: { type: Number, default: 0 },
        climaxSeriesActive: { type: Boolean, default: false },
        showClimaxNow: { type: Boolean, default: false },
        edgeSurfCycles: { type: Number, default: 0 },
        edgeSurfInHold: { type: Boolean, default: false },
        glansShieldActive: { type: Boolean, default: false },
        edgeActive: { type: Boolean, default: false },
        edgePhase: { type: String, default: 'off' },
        edgeRemainingSec: { type: Number, default: 0 }
    },
    emits: [
        'exit',
        'toggle-play',
        'prev',
        'next',
        'select-speed',
        'toggle-favorite',
        'toggle-drawer',
        'toggle-settings',
        'toggle-coyote',
        'toggle-arm',
        'step-power',
        'step-coyote-b',
        'toggle-limit-lock',
        'toggle-arc',
        'next-arc-stage',
        'coyote-estop',
        'edge-hold',
        'edge-resume',
        'select-climax-profile',
        'climax-windup',
        'climax-summit',
        'climax-now',
        'climax-landing',
        'climax-stop',
        'minimize',
        'maximize',
        'close'
    ],
    data() {
        return {
            engineeringDrawerOpen: false,
            hotkeySheetVisible: false
        };
    },
    computed: {
        isMac() {
            return typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
        },
        showPersistentEstop() {
            return Boolean(this.showCoyoteButton && !this.isChildWindow && (this.isCoyoteActive || this.isCoyoteArmed));
        },
        isLivePerformanceMode() {
            return Boolean(this.showCoyoteButton && !this.isChildWindow);
        },
        shortFeelLabel() {
            if (!this.feelLabel) return 'Velvet';
            const cleaned = String(this.feelLabel)
                .replace(/^coyote_|^exhale_|^focstim_/i, '')
                .replace(/_/g, ' ')
                .trim();
            if (!cleaned) return 'Velvet';
            return cleaned.split(' ').slice(0, 2).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        },
        ambientTelemetryState() {
            if (this.edgeActive) return 'edge';
            if (this.climaxStage && this.climaxStage !== 'off') return 'climax';
            if (this.isCoyoteArmed) return 'armed';
            if (this.isCoyoteActive || this.stageArcRunning) return 'active';
            return 'idle';
        },
        ambientTelemetryTooltip() {
            if (this.edgeActive) return `Edge ${this.edgePhase === 'hold' ? 'Hold' : 'Rebuild'} (${this.edgeRemainingSec}s)`;
            if (this.climaxStage && this.climaxStage !== 'off') return `Climax: ${this.climaxStage}`;
            if (this.isCoyoteArmed) return `Stim Armed • Power ${Math.round(this.coyotePower)}/${Math.round(this.coyoteLimit)}`;
            if (this.stageArcRunning) return `Stage Arc Active${this.stageArcLabel ? ' • ' + this.stageArcLabel : ''}`;
            return 'Stage Active';
        }
    },
    watch: {
        autoHidden(hidden) {
            if (hidden && this.engineeringDrawerOpen) {
                this.engineeringDrawerOpen = false;
            }
        }
    },
    mounted() {
        this._handleGlobalHotkey = (e) => {
            if (!e) return;
            const target = e.target;
            const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) {
                return;
            }
            if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
                e.preventDefault();
                this.hotkeySheetVisible = !this.hotkeySheetVisible;
            } else if (e.key === 'Escape' && this.engineeringDrawerOpen && !this.hotkeySheetVisible) {
                e.preventDefault();
                e.stopImmediatePropagation();
                this.engineeringDrawerOpen = false;
            }
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', this._handleGlobalHotkey);
        }
    },
    beforeUnmount() {
        if (typeof window !== 'undefined' && this._handleGlobalHotkey) {
            window.removeEventListener('keydown', this._handleGlobalHotkey);
        }
    },
    methods: {
        toggleEngineeringDrawer() {
            this.engineeringDrawerOpen = !this.engineeringDrawerOpen;
        },
        toggleHotkeySheet() {
            this.hotkeySheetVisible = !this.hotkeySheetVisible;
        }
    },
    template: `
        <div class="floating-stage-controls-host" :class="{ 'is-child-window': isChildWindow }">
            <!-- 1. Main Live Performance HUD (or Media Viewer Bar) -->
            <div
                v-if="!hideHud"
                class="shuffler-floating-window-controls unified-floating-stage-controls"
                :class="{
                    'auto-hidden': autoHidden && !engineeringDrawerOpen,
                    'with-toolbar': withToolbar,
                    'has-persistent-estop': showPersistentEstop,
                    'is-live-hud': isLivePerformanceMode,
                    'is-child-window': isChildWindow
                }"
                role="toolbar"
                aria-label="Live Stage Controls"
                @click.stop
            >
                <!-- A. 5-Control Live Performance Surface (Shuffler / Layout Stage) -->
                <template v-if="isLivePerformanceMode">
                    <!-- Control 1: Arm / Hardware Status -->
                    <button
                        type="button"
                        class="win-btn live-hud-btn live-hud-arm-btn"
                        :class="{ 'is-active': isCoyoteActive, 'is-armed': isCoyoteArmed }"
                        @click.stop="$emit('toggle-arm')"
                        :title="isCoyoteArmed ? 'Disarm Hardware Output' : 'Arm / Standby Hardware Output'"
                    >
                        <span class="live-hud-dot"></span>
                        <span>{{ isCoyoteArmed ? 'Armed' : (isCoyoteActive ? 'Standby' : 'Arm') }}</span>
                    </button>

                    <!-- Control 2: Master Power + Optional Ch.B + Ceiling Lock -->
                    <div class="live-hud-power-group" role="group" aria-label="Master Power and Ceiling Lock">
                        <button
                            type="button"
                            class="win-btn live-hud-step-btn"
                            @click.stop="$emit('step-power', -5)"
                            aria-label="Decrease power by 5"
                            title="Decrease Power (-5)"
                        >−</button>
                        <span class="live-hud-power-readout" :title="'Current Power / Ceiling (' + Math.round(coyoteLimit) + ')'">
                            {{ Math.round(coyotePower) }}<small>/{{ Math.round(coyoteLimit) }}</small>
                        </span>
                        <button
                            type="button"
                            class="win-btn live-hud-step-btn"
                            @click.stop="$emit('step-power', 5)"
                            aria-label="Increase power by 5"
                            title="Increase Power (+5)"
                        >+</button>
                        <template v-if="!coyoteChannelAOnly">
                            <span class="floating-stage-divider" aria-hidden="true"></span>
                            <button
                                type="button"
                                class="win-btn live-hud-step-btn"
                                @click.stop="$emit('step-coyote-b', -5)"
                                aria-label="Decrease Channel B by 5"
                                title="Decrease Ch.B Power (-5)"
                            >−</button>
                            <span class="live-hud-power-readout" :title="'Ch.B Target ' + Math.round(coyoteTargetB) + ' • Live ' + Math.round(coyoteCurrentB) + ' / Limit ' + Math.round(coyoteLimitB)">
                                B:{{ Math.round(coyoteCurrentB || coyoteTargetB) }}<small>/{{ Math.round(coyoteLimitB) }}</small>
                            </span>
                            <button
                                type="button"
                                class="win-btn live-hud-step-btn"
                                @click.stop="$emit('step-coyote-b', 5)"
                                aria-label="Increase Channel B by 5"
                                title="Increase Ch.B Power (+5)"
                            >+</button>
                        </template>
                        <button
                            type="button"
                            class="win-btn live-hud-lock-btn"
                            :class="{ 'is-locked': coyoteLimitLocked }"
                            @click.stop="$emit('toggle-limit-lock')"
                            :aria-pressed="coyoteLimitLocked ? 'true' : 'false'"
                            :title="coyoteLimitLocked ? 'Ceiling Locked (click to unlock)' : 'Ceiling Unlocked (click to lock)'"
                        >
                            {{ coyoteLimitLocked ? '🔒' : '🔓' }}
                        </button>
                    </div>

                    <!-- Control 3: Stage Arc Transport -->
                    <div class="live-hud-arc-group" role="group" aria-label="Stage Arc Transport">
                        <button
                            type="button"
                            class="win-btn live-hud-btn"
                            :class="{ 'active': stageArcRunning && !stageArcPaused }"
                            @click.stop="$emit('toggle-arc')"
                            :title="stageArcRunning ? (stageArcPaused ? 'Resume Stage Arc' : 'Pause Stage Arc') : 'Start Stage Arc'"
                        >
                            <svg v-if="stageArcRunning && !stageArcPaused" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                                <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                            </svg>
                            <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <polygon points="5 3 19 12 5 21 5 3"></polygon>
                            </svg>
                            <span class="live-hud-arc-label">{{ stageArcRunning ? (stageArcLabel || 'Arc') : 'Arc' }}</span>
                        </button>
                        <button
                            v-if="stageArcRunning"
                            type="button"
                            class="win-btn live-hud-step-btn"
                            @click.stop="$emit('next-arc-stage')"
                            aria-label="Next Stage"
                            title="Advance to Next Stage"
                        >⏭</button>
                    </div>

                    <!-- Control 4: Feel / Pattern Pill -->
                    <button
                        type="button"
                        class="win-btn live-hud-btn live-hud-feel-pill"
                        :class="{ 'is-active': isCoyoteActive }"
                        @click.stop="$emit('toggle-coyote')"
                        :title="coyoteTitle"
                    >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                        </svg>
                        <span>{{ shortFeelLabel }}</span>
                    </button>

                    <!-- Control 5: Edge / Drop Primary Trigger (with inline keycap hint) -->
                    <button
                        v-if="showClimaxControls"
                        type="button"
                        class="win-btn live-hud-btn live-hud-edge-btn"
                        :class="{ 'active': edgeActive }"
                        @click.stop="$emit('edge-hold')"
                        title="Edge & Hold — drops to slow 20/s hold rhythm, then rebuilds (Hotkey: E)"
                    >
                        <span>{{ edgeActive ? (edgePhase === 'hold' ? 'Hold ' : 'Build ') + edgeRemainingSec + 's' : 'Edge' }}</span>
                        <kbd class="floating-kbd">E</kbd>
                    </button>

                    <!-- Quick Resume when actively in Edge Hold -->
                    <button
                        v-if="showClimaxControls && edgeActive && edgePhase === 'hold'"
                        type="button"
                        class="win-btn live-hud-btn"
                        @click.stop="$emit('edge-resume')"
                        title="End Edge Hold and start rebuilding (Hotkey: R)"
                    >
                        <span>Resume</span>
                        <kbd class="floating-kbd">R</kbd>
                    </button>

                    <!-- Quick Climax Now button when FOC-Stim climax is active -->
                    <button
                        v-if="showClimaxControls && showClimaxNow && (isCoyoteActive || isCoyoteArmed)"
                        type="button"
                        class="win-btn live-hud-btn is-now"
                        :class="{ 'active': climaxSeriesActive }"
                        @click.stop="$emit('climax-now')"
                        title="Climax Now — 2 s full drive then contraction series (Hotkey: N)"
                    >
                        <span>Now</span>
                        <kbd class="floating-kbd">N</kbd>
                    </button>

                    <span class="floating-stage-divider"></span>

                    <!-- Direct Global Settings & Effects Menu Button (Layout Editor) -->
                    <button
                        v-if="showSettingsButton && !isChildWindow"
                        type="button"
                        class="win-btn win-btn-global-menu live-hud-btn"
                        @click.stop="engineeringDrawerOpen = false; $emit('toggle-settings')"
                        :aria-label="settingsTitle"
                        :title="settingsTitle"
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="3"></circle>
                            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                        </svg>
                        <span>Settings</span>
                    </button>

                    <!-- Collapsible Engineering & Climax Stages Drawer Toggle -->
                    <button
                        type="button"
                        class="win-btn live-hud-icon-btn"
                        :class="{ 'active': engineeringDrawerOpen }"
                        :aria-expanded="engineeringDrawerOpen ? 'true' : 'false'"
                        aria-label="Toggle Climax Stages & Engineering Drawer"
                        @click.stop="toggleEngineeringDrawer"
                        title="Climax Stages & Quick Engineering Drawer"
                    >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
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
                    </button>

                    <!-- Hotkeys '?' Button -->
                    <button
                        type="button"
                        class="win-btn live-hud-icon-btn"
                        :class="{ 'active': hotkeySheetVisible }"
                        aria-label="Keyboard Shortcuts"
                        @click.stop="toggleHotkeySheet"
                        title="Keyboard Shortcuts (?)"
                    >?</button>
                </template>

                <!-- B. Standard Media Stage Mode (Video Player / Image Slideshow / Child Display) -->
                <template v-else>
                    <div v-if="titleText || counterText" class="floating-stage-meta">
                        <span v-if="titleText" class="floating-stage-title" :title="titleText">{{ titleText }}</span>
                        <span v-if="counterText" class="floating-stage-counter">{{ counterText }}</span>
                    </div>

                    <span v-if="(titleText || counterText) && (showPlayPause || showPrevNext || showSpeedSelector || showFavorite || showDrawerToggle || showSettingsButton)" class="floating-stage-divider"></span>

                    <button
                        v-if="showPlayPause"
                        type="button"
                        class="win-btn floating-stage-btn live-hud-icon-btn"
                        :class="{ 'active': isPlaying }"
                        @click.stop="$emit('toggle-play')"
                        :aria-label="playPauseTitle"
                        :title="playPauseTitle"
                    >
                        <svg v-if="isPlaying" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <rect x="6" y="4" width="4" height="16" rx="1"></rect>
                            <rect x="14" y="4" width="4" height="16" rx="1"></rect>
                        </svg>
                        <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <polygon points="5 3 19 12 5 21 5 3"></polygon>
                        </svg>
                    </button>

                    <template v-if="showPrevNext">
                        <button
                            type="button"
                            class="win-btn floating-stage-btn live-hud-icon-btn"
                            :disabled="!hasPrev"
                            @click.stop="$emit('prev')"
                            aria-label="Previous"
                            title="Previous (←)"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <polygon points="19 20 9 12 19 4 19 20"></polygon>
                                <line x1="5" y1="19" x2="5" y2="5" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                        <button
                            type="button"
                            class="win-btn floating-stage-btn live-hud-icon-btn"
                            :disabled="!hasNext"
                            @click.stop="$emit('next')"
                            aria-label="Next"
                            title="Next (→)"
                        >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <polygon points="5 4 15 12 5 20 5 4"></polygon>
                                <line x1="19" y1="5" x2="19" y2="19" stroke="currentColor" stroke-width="2.5"></line>
                            </svg>
                        </button>
                    </template>

                    <div v-if="showSpeedSelector" class="floating-stage-speed-group">
                        <button
                            v-for="s in speedOptions"
                            :key="s"
                            type="button"
                            class="win-btn floating-stage-speed-btn"
                            :class="{ 'active': currentSpeed === s }"
                            @click.stop="$emit('select-speed', s)"
                            :title="'Slideshow interval: ' + s + ' seconds'"
                        >
                            {{ s }}s
                        </button>
                    </div>

                    <button
                        v-if="showFavorite"
                        type="button"
                        class="win-btn floating-stage-fav-btn live-hud-icon-btn"
                        :class="{ 'favorited': isFavorited }"
                        @click.stop="$emit('toggle-favorite')"
                        :aria-pressed="isFavorited ? 'true' : 'false'"
                        :title="isFavorited ? 'Favorited (Click to remove)' : 'Add to Favorites (F)'"
                    >
                        ★
                    </button>

                    <button
                        v-if="showDrawerToggle"
                        type="button"
                        class="win-btn floating-stage-btn live-hud-icon-btn"
                        :class="{ 'active': isDrawerOpen }"
                        @click.stop="$emit('toggle-drawer')"
                        :aria-label="drawerTitle"
                        :title="drawerTitle"
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                            <line x1="15" y1="3" x2="15" y2="21"></line>
                        </svg>
                    </button>

                    <button
                        v-if="showSettingsButton && !isChildWindow"
                        type="button"
                        class="win-btn win-btn-global-menu live-hud-icon-btn"
                        @click.stop="$emit('toggle-settings')"
                        :aria-label="settingsTitle"
                        :title="settingsTitle"
                    >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="3"></circle>
                            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                        </svg>
                    </button>

                    <button
                        v-if="!isChildWindow"
                        type="button"
                        class="win-btn live-hud-icon-btn"
                        :class="{ 'active': hotkeySheetVisible }"
                        aria-label="Keyboard Shortcuts"
                        @click.stop="toggleHotkeySheet"
                        title="Keyboard Shortcuts (?)"
                    >?</button>
                </template>
            </div>

            <!-- 2. Collapsible Engineering & Climax Stages Drawer (Secondary controls off the main pill) -->
            <div
                v-if="isLivePerformanceMode && engineeringDrawerOpen"
                class="floating-engineering-drawer"
                :class="{
                    'with-toolbar': withToolbar,
                    'has-persistent-estop': showPersistentEstop
                }"
                role="region"
                aria-label="Engineering and Secondary Stage Controls"
                @click.stop
            >
                <div class="eng-drawer-section">
                    <span class="eng-drawer-heading">Stage &amp; Engineering</span>
                    <div class="eng-drawer-row">
                        <button type="button" class="eng-drawer-btn" @click.stop="$emit('exit'); engineeringDrawerOpen = false" :title="exitTitle">
                            🏠 Exit Stage
                        </button>
                        <button v-if="showSettingsButton" type="button" class="eng-drawer-btn" @click.stop="$emit('toggle-settings'); engineeringDrawerOpen = false" :title="settingsTitle">
                            ⚙ Global Settings &amp; Effects
                        </button>
                        <button type="button" class="eng-drawer-btn" @click.stop="$emit('toggle-coyote'); engineeringDrawerOpen = false" :title="coyoteTitle">
                            ⚡ Hardware Studio
                        </button>
                        <button type="button" class="eng-drawer-btn" @click.stop="toggleHotkeySheet(); engineeringDrawerOpen = false">
                            ? Hotkeys
                        </button>
                    </div>
                </div>

                <div v-if="showClimaxControls" class="eng-drawer-section">
                    <span class="eng-drawer-heading">
                        Climax Escalation Stages
                        <span v-if="glansShieldActive" style="color: #6ee7b7; margin-left: 6px;">🛡️ Glans Shield</span>
                        <span v-else-if="climaxProfile === 'autonomous_edge_surf' && climaxStage === 'wind_up'" style="color: #38bdf8; margin-left: 6px;">
                            🔄 Edge-Surf #{{ edgeSurfCycles + 1 }}{{ edgeSurfInHold ? ' (Hold)' : '' }}
                        </span>
                    </span>
                    <div v-if="showClimaxProfileSelector && climaxProfiles && climaxProfiles.length" class="eng-drawer-row focstim-drawer-profiles" style="margin-bottom: 6px;">
                        <button
                            v-for="prof in climaxProfiles"
                            :key="prof.id"
                            type="button"
                            class="eng-drawer-btn"
                            :class="{ 'active': climaxProfile === prof.id }"
                            @click.stop="$emit('select-climax-profile', prof.id)"
                            :title="prof.description"
                        >
                            <span>{{ prof.shortLabel }}</span>
                        </button>
                    </div>
                    <div class="eng-drawer-row">
                        <button
                            type="button"
                            class="eng-drawer-btn"
                            :class="{ 'active': climaxStage === 'wind_up' }"
                            @click.stop="$emit('climax-windup')"
                            title="Start Wind-Up (Hotkey: W)"
                        >
                            <span>{{ climaxStage === 'wind_up' ? 'Wind-Up ' + climaxRemainingSec + 's' : 'Wind-Up' }}</span>
                            <kbd class="floating-kbd">W</kbd>
                        </button>
                        <button
                            type="button"
                            class="eng-drawer-btn"
                            :class="{ 'active': climaxStage === 'summit' }"
                            @click.stop="$emit('climax-summit')"
                            title="Jump to Summit (Hotkey: U)"
                        >
                            <span>{{ climaxStage === 'summit' ? (climaxSeriesActive ? 'Summit • series' : 'Summit ' + climaxRemainingSec + 's') : 'Summit' }}</span>
                            <kbd class="floating-kbd">U</kbd>
                        </button>
                        <button
                            type="button"
                            class="eng-drawer-btn"
                            :class="{ 'active': climaxStage === 'afterglow' }"
                            :disabled="climaxStage === 'off'"
                            @click.stop="$emit('climax-landing')"
                            title="Landing / Afterglow (Hotkey: L)"
                        >
                            <span>{{ climaxStage === 'afterglow' ? 'Landing ' + climaxRemainingSec + 's' : 'Landing' }}</span>
                            <kbd class="floating-kbd">L</kbd>
                        </button>
                        <button
                            v-if="climaxStage !== 'off'"
                            type="button"
                            class="eng-drawer-btn"
                            @click.stop="$emit('climax-stop')"
                            title="Return to Plateau (Hotkey: P)"
                        >
                            <span>Plateau</span>
                            <kbd class="floating-kbd">P</kbd>
                        </button>
                    </div>
                </div>
            </div>

            <!-- 3. Isolated Window Chrome in Top-Right Corner (Home/Exit + Min/Max/Close) -->
            <div
                v-if="!hideHud && (!isMac || !isChildWindow)"
                class="floating-window-chrome-corner"
                :class="{
                    'auto-hidden': autoHidden && !engineeringDrawerOpen,
                    'with-toolbar': withToolbar,
                    'is-child-window': isChildWindow
                }"
                role="group"
                aria-label="Window Controls"
                @click.stop
            >
                <template v-if="!isChildWindow">
                    <button
                        type="button"
                        class="win-btn win-btn-exit"
                        @click.stop="$emit('exit')"
                        aria-label="Return Home / Exit Stage"
                        :title="exitTitle"
                    >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>
                        </svg>
                    </button>
                    <span v-if="!isMac" class="floating-chrome-divider" aria-hidden="true"></span>
                </template>
                <template v-if="!isMac">
                    <button type="button" class="win-btn win-btn-minimize" @click.stop="$emit('minimize')" aria-label="Minimize Window" title="Minimize Window">
                        <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><rect y="5" width="12" height="2" fill="currentColor"/></svg>
                    </button>
                    <button type="button" class="win-btn win-btn-maximize" @click.stop="$emit('maximize')" :aria-label="isWindowMaximized ? 'Restore Window' : 'Maximize Window'" :title="isWindowMaximized ? 'Restore Window' : 'Maximize Window'">
                        <svg v-if="isWindowMaximized" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path d="M3.5 2.5h6v6" stroke="currentColor" stroke-width="1.2"/>
                            <rect x="1.5" y="3.5" width="6.5" height="6.5" stroke="currentColor" stroke-width="1.2"/>
                        </svg>
                        <svg v-else width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" stroke-width="1.5"/>
                        </svg>
                    </button>
                    <button type="button" class="win-btn win-btn-close" @click.stop="$emit('close')" :aria-label="isChildWindow ? 'Close Display Window' : 'Close Window'" :title="isChildWindow ? 'Close Display Window' : 'Close Window'">
                        <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2L10 10M10 2L2 10" stroke="currentColor" stroke-width="1.8"/></svg>
                    </button>
                </template>
            </div>

            <!-- Persistent Hardware E-Stop mounted OUTSIDE auto-hiding containers so pointer-events stay live -->
            <button
                v-if="showPersistentEstop"
                type="button"
                class="coyote-dock-estop-btn floating-persistent-estop-btn"
                :class="{
                    'is-dimmed': autoHidden,
                    'is-armed': isCoyoteArmed,
                    'with-toolbar': withToolbar
                }"
                @click.stop="$emit('coyote-estop')"
                aria-label="Instant Hardware Emergency Stop"
                title="Instant 0ms Hardware Emergency Stop (Zeroes Channel A & B • Hotkey: F12)"
            >
                ⚡ 0
            </button>

            <!-- 5. Ultra-Dim Corner Ambient Telemetry Pulse Dot (Peripheral dark-room awareness) -->
            <div
                v-if="isLivePerformanceMode && ambientTelemetryState !== 'idle'"
                class="floating-ambient-telemetry-dot"
                :class="'state-' + ambientTelemetryState"
                :title="ambientTelemetryTooltip"
                aria-hidden="true"
            ></div>

            <!-- 6. Discoverable '?' Keyboard Shortcut Sheet -->
            <hotkey-sheet-modal
                :visible="hotkeySheetVisible"
                @close="hotkeySheetVisible = false"
            ></hotkey-sheet-modal>
        </div>
    `
};

export default FloatingStageControls;
