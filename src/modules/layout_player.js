/**
 * layout_player.js
 * Dedicated Layout Player module for HypnoStation.
 * Plays back user-generated layouts like a traditional video player with the majority
 * of UI elements hidden — showing only auto-hiding window controls and a streamlined
 * context menu for Global Cell Volume, Cell Solo & Mute, Toggle Cell Fullscreen,
 * and Toggle Cell Loop.
 */

import { layout_editor } from './layout_editor.js';

const layout_player = {
    ...layout_editor,
    data() {
        const baseData = layout_editor.data.call(this);
        return {
            ...baseData,
            player_mode_override: true,
            show_toolbar: false
        };
    }
};

export { layout_player };
export default layout_player;
if (typeof window !== 'undefined') {
    window.layout_player = layout_player;
}
