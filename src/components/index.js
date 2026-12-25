import { ThemeSettingsModal, HYPNOSTATION_THEMES, applyThemePreference, loadThemePreference } from './ThemeSettingsModal.js';
import { WindowControlsGroup } from './WindowControlsGroup.js';
import { PlaylistContextMenu } from './PlaylistContextMenu.js';
import { MetaPlaylistEditor } from './MetaPlaylistEditor.js';
import { PlaylistTrackList } from './PlaylistTrackList.js';
import { MediaFileCard } from './MediaFileCard.js';
import { TagAutocompleteBox } from './TagAutocompleteBox.js';
import { PlaylistSidebar } from './PlaylistSidebar.js';
import { MediaDetailsPanel } from './MediaDetailsPanel.js';
import { FloatingStageControls } from './FloatingStageControls.js';
import { HotkeySheetModal, STAGE_HOTKEY_GROUPS } from './HotkeySheetModal.js';
import { AppToolbar } from './AppToolbar.js';
import { AppIcon } from './AppIcon.js';

export const SHARED_UI_COMPONENTS = {
    ThemeSettingsModal,
    WindowControlsGroup,
    PlaylistContextMenu,
    MetaPlaylistEditor,
    PlaylistTrackList,
    MediaFileCard,
    TagAutocompleteBox,
    PlaylistSidebar,
    MediaDetailsPanel,
    FloatingStageControls,
    HotkeySheetModal,
    AppToolbar,
    AppIcon
};

export function registerSharedComponents(app) {
    if (!app || typeof app.component !== 'function') return;
    app.component('theme-settings-modal', ThemeSettingsModal);
    app.component('window-controls-group', WindowControlsGroup);
    app.component('playlist-context-menu', PlaylistContextMenu);
    app.component('meta-playlist-editor', MetaPlaylistEditor);
    app.component('playlist-track-list', PlaylistTrackList);
    app.component('media-file-card', MediaFileCard);
    app.component('tag-autocomplete-box', TagAutocompleteBox);
    app.component('playlist-sidebar', PlaylistSidebar);
    app.component('media-details-panel', MediaDetailsPanel);
    app.component('floating-stage-controls', FloatingStageControls);
    app.component('hotkey-sheet-modal', HotkeySheetModal);
    app.component('app-toolbar', AppToolbar);
    app.component('app-icon', AppIcon);
}

export {
    ThemeSettingsModal,
    HYPNOSTATION_THEMES,
    applyThemePreference,
    loadThemePreference,
    WindowControlsGroup,
    PlaylistContextMenu,
    MetaPlaylistEditor,
    PlaylistTrackList,
    MediaFileCard,
    TagAutocompleteBox,
    PlaylistSidebar,
    MediaDetailsPanel,
    FloatingStageControls,
    HotkeySheetModal,
    STAGE_HOTKEY_GROUPS,
    AppToolbar,
    AppIcon
};
