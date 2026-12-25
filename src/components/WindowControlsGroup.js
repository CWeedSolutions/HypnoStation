export const WindowControlsGroup = {
    name: 'WindowControlsGroup',
    props: {
        isWindowMaximized: { type: Boolean, default: false }
    },
    emits: ['minimize', 'maximize', 'close'],
    computed: {
        isMac() {
            return typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
        }
    },
    methods: {
        onMinimize() {
            this.$emit('minimize');
        },
        onMaximize() {
            this.$emit('maximize');
        },
        onClose() {
            this.$emit('close');
        }
    },
    template: `
        <div v-if="!isMac" class="window-controls-group" role="group" aria-label="Window Controls">
            <button type="button" class="win-btn win-btn-minimize" @click="onMinimize" aria-label="Minimize Window" title="Minimize Window">
                <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><rect y="5" width="12" height="2" fill="currentColor"/></svg>
            </button>
            <button type="button" class="win-btn win-btn-maximize" @click="onMaximize" :aria-label="isWindowMaximized ? 'Restore Window' : 'Maximize Window'" :title="isWindowMaximized ? 'Restore Window' : 'Maximize Window'">
                <svg v-if="isWindowMaximized" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="M3.5 2.5h6v6" stroke="currentColor" stroke-width="1.2"/>
                    <rect x="1.5" y="3.5" width="6.5" height="6.5" stroke="currentColor" stroke-width="1.2"/>
                </svg>
                <svg v-else width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="9" height="9" stroke="currentColor" stroke-width="1.5"/>
                </svg>
            </button>
            <button type="button" class="win-btn win-btn-close" @click="onClose" aria-label="Close Window" title="Close Window">
                <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2L10 10M10 2L2 10" stroke="currentColor" stroke-width="1.8"/></svg>
            </button>
        </div>
    `
};

export default WindowControlsGroup;
