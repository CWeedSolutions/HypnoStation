const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * preload.cjs
 * Electron Context Isolation Bridge for HypnoStation (CommonJS format).
 * Safely exposes typed database, downloader, extraction, filesystem, hardware tactile, and window operations to window.electronAPI.
 */

contextBridge.exposeInMainWorld('electronAPI', {
    // Media & Tag Query APIs
    getItemsByType: (mediaType) => ipcRenderer.invoke('media:getItemsByType', mediaType),
    getTags: (filePath) => ipcRenderer.invoke('media:getTags', filePath),
    setTag: (filePath, tag) => ipcRenderer.invoke('media:setTag', filePath, tag),
    removeTag: (filePath, tag) => ipcRenderer.invoke('media:removeTag', filePath, tag),
    fetchByTags: (tags, matchAll = false) => ipcRenderer.invoke('media:fetchByTags', tags, matchAll),
    getAllTags: () => ipcRenderer.invoke('media:getAllTags'),
    getAllMediaTagsMap: (mediaType) => ipcRenderer.invoke('media:getAllMediaTagsMap', mediaType),
    incrementViewCount: (filePath, delta = 1) => ipcRenderer.invoke('media:incrementViewCount', filePath, delta),
    getViewCount: (filePath) => ipcRenderer.invoke('media:getViewCount', filePath),
    getAllViewCounts: () => ipcRenderer.invoke('media:getAllViewCounts'),
    getAllDurations: () => ipcRenderer.invoke('media:getAllDurations'),
    setDuration: (filePath, durationSec) => ipcRenderer.invoke('media:setDuration', filePath, durationSec),
    getLastPosition: (filePath) => ipcRenderer.invoke('media:getLastPosition', filePath),
    setLastPosition: (filePath, positionSec) => ipcRenderer.invoke('media:setLastPosition', filePath, positionSec),
    searchMedia: (query, mode = 'all') => ipcRenderer.invoke('media:searchMedia', query, mode),
    incrementListenCount: (filePath) => ipcRenderer.invoke('media:incrementListenCount', filePath),
    getListenCount: (filePath) => ipcRenderer.invoke('media:getListenCount', filePath),
    getAllListenCounts: () => ipcRenderer.invoke('media:getAllListenCounts'),
    getAudioPlaylists: () => ipcRenderer.invoke('media:getAudioPlaylists'),
    saveAudioPlaylists: (playlists) => ipcRenderer.invoke('media:saveAudioPlaylists', playlists),
    getVideoPlaylists: () => ipcRenderer.invoke('media:getVideoPlaylists'),
    saveVideoPlaylists: (playlists) => ipcRenderer.invoke('media:saveVideoPlaylists', playlists),
    getImagePlaylists: () => ipcRenderer.invoke('media:getImagePlaylists'),
    saveImagePlaylists: (playlists) => ipcRenderer.invoke('media:saveImagePlaylists', playlists),

    // Filesystem & Browser Navigation APIs
    buildPage: (dirPath) => ipcRenderer.invoke('media:buildPage', dirPath),
    createFolder: (parentDir, folderName) => ipcRenderer.invoke('media:createFolder', parentDir, folderName),
    renameItem: (oldPath, newPath) => ipcRenderer.invoke('media:renameItem', oldPath, newPath),
    moveItem: (filePath, targetDir) => ipcRenderer.invoke('media:moveItem', filePath, targetDir),
    listFolders: (baseDir, directOnly = true) => ipcRenderer.invoke('media:listFolders', baseDir, directOnly),
    deleteItem: (filePath) => ipcRenderer.invoke('media:deleteItem', filePath),
    scanMedia: () => ipcRenderer.invoke('media:scan'),

    // Drag & drop import from Explorer / Finder (File.path was removed in Electron 32+)
    getPathForFile: (file) => {
        try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; }
    },
    importFiles: (paths) => ipcRenderer.invoke('media:importFiles', paths),
    onImportProgress: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('media:importProgress', handler);
        return () => ipcRenderer.removeListener('media:importProgress', handler);
    },

    // Media library folder
    getMediaRoot: () => ipcRenderer.invoke('app:getMediaRoot'),
    chooseMediaRoot: () => ipcRenderer.invoke('app:chooseMediaRoot'),
    resetMediaRoot: () => ipcRenderer.invoke('app:resetMediaRoot'),
    openMediaRoot: () => ipcRenderer.invoke('app:openMediaRoot'),

    // Video Player Processing (Soundbite, Frame Image & Video Clip Cutting/Recombination)
    extractSoundbite: (payload) => ipcRenderer.invoke('media:extractSoundbite', payload),
    extractFrameImage: (payload) => ipcRenderer.invoke('media:extractFrameImage', payload),
    cutAndCombineVideoClips: (payload) => ipcRenderer.invoke('media:cutAndCombineVideoClips', payload),
    ensurePlayableVideo: (payload) => ipcRenderer.invoke('media:ensurePlayableVideo', payload),
    readVideoBuffer: (videoPath) => ipcRenderer.invoke('media:readVideoBuffer', videoPath),

    // Seal-Inspired yt-dlp & ffmpeg Downloader APIs
    checkDownloaderTools: () => ipcRenderer.invoke('downloader:checkTools'),
    fetchVideoMetadata: (url) => ipcRenderer.invoke('downloader:fetchMetadata', url),
    startVideoDownload: (payload) => ipcRenderer.invoke('downloader:startDownload', payload),
    cancelVideoDownload: (jobId) => ipcRenderer.invoke('downloader:cancelDownload', jobId),
    onDownloadProgress: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('downloader:progress', handler);
        return () => ipcRenderer.removeListener('downloader:progress', handler);
    },

    // Persistent State, Settings & Usage Statistics APIs
    getSetting: (key) => ipcRenderer.invoke('app:getSetting', key),
    setSetting: (key, value) => ipcRenderer.invoke('app:setSetting', key, value),
    getUsageStatistics: () => ipcRenderer.invoke('stats:getUsageStatistics'),
    recordUsageStat: (payload) => ipcRenderer.invoke('stats:recordUsageStat', payload),
    recordUsageBatch: (entries) => ipcRenderer.invoke('stats:recordUsageBatch', entries),
    recordLayoutInteractions: (events) => ipcRenderer.invoke('smartDirector:recordBatch', events),
    getLayoutInteractions: (opts) => ipcRenderer.invoke('smartDirector:getEvents', opts),
    clearLayoutInteractions: () => ipcRenderer.invoke('smartDirector:clearEvents'),
    sendCoyoteFrame: (frameInfo) => ipcRenderer.invoke('coyote:sendFrame', frameInfo),
    triggerCoyoteEmergencyStop: () => ipcRenderer.invoke('coyote:emergencyStop'),
    coyoteEmergencyStop: (reason) => ipcRenderer.invoke('coyote:emergencyStop', reason),
    coyoteSaveNeuralState: (payload) => ipcRenderer.invoke('coyote:saveNeuralState', payload),
    coyoteLoadNeuralState: () => ipcRenderer.invoke('coyote:loadNeuralState'),
    coyoteResetNeuralState: () => ipcRenderer.invoke('coyote:resetNeuralState'),
    tactileSetKeepAwake: (opts) => ipcRenderer.invoke('tactile:setKeepAwake', opts),

    // FOC-Stim V4 (v2.7) Wi-Fi TCP (Port 55533) & Safety IPC APIs
    focstimTcpConnect: (opts) => ipcRenderer.invoke('focstim:tcpConnect', opts),
    focstimTcpSetSession: (opts) => ipcRenderer.invoke('focstim:tcpSetSession', opts),
    focstimTcpSendSigned: (payload) => ipcRenderer.invoke('focstim:tcpSendSigned', payload),
    focstimTcpSend: (line) => ipcRenderer.invoke('focstim:tcpSend', line),
    focstimTcpDisconnect: (opts) => ipcRenderer.invoke('focstim:tcpDisconnect', opts),
    triggerFocStimEmergencyStop: (reason) => ipcRenderer.invoke('focstim:emergencyStop', reason),
    focstimSetKeepAwake: (enabled) => ipcRenderer.invoke('focstim:setKeepAwake', Boolean(enabled)),
    focstimSaveTelemetrySession: (session) => ipcRenderer.invoke('focstim:saveTelemetrySession', session),
    focstimListTelemetrySessions: () => ipcRenderer.invoke('focstim:listTelemetrySessions'),
    focstimLoadTelemetrySession: (sessionId) => ipcRenderer.invoke('focstim:loadTelemetrySession', sessionId),
    focstimDeleteTelemetrySession: (sessionId) => ipcRenderer.invoke('focstim:deleteTelemetrySession', sessionId),
    focstimOpenTelemetryFolder: () => ipcRenderer.invoke('focstim:openTelemetryFolder'),
    focstimSaveNeuralState: (payload) => ipcRenderer.invoke('focstim:saveNeuralState', payload),
    focstimLoadNeuralState: () => ipcRenderer.invoke('focstim:loadNeuralState'),
    focstimResetNeuralState: () => ipcRenderer.invoke('focstim:resetNeuralState'),
    onFocStimTcpLine: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('focstim:tcpLine', handler);
        return () => ipcRenderer.removeListener('focstim:tcpLine', handler);
    },
    onFocStimTcpStatus: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('focstim:tcpStatus', handler);
        return () => ipcRenderer.removeListener('focstim:tcpStatus', handler);
    },

    // Window & Display Controls (including F11 exclusive fullscreen)
    toggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
    isWindowFullScreen: () => ipcRenderer.invoke('window:isFullScreen'),
    minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
    maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
    collapseWindow: () => ipcRenderer.invoke('window:collapse'),
    closeWindow: () => ipcRenderer.invoke('window:close'),
    isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    isWindowCollapsed: () => ipcRenderer.invoke('window:isCollapsed'),

    // Multi-Window & Child Application Window Controls
    spawnChildWindow: (config) => ipcRenderer.invoke('window:spawnChildWindow', config),
    closeChildWindows: () => ipcRenderer.invoke('window:closeChildWindows'),
    closeChildWindow: (id) => ipcRenderer.invoke('window:closeChildWindow', id),
    getAllChildWindowsBounds: () => ipcRenderer.invoke('window:getAllChildWindowsBounds'),
    onChildClosed: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('window:childClosed', handler);
        return () => ipcRenderer.removeListener('window:childClosed', handler);
    },

    // Legacy BridgeClient Compatibility Dispatcher (FCHANGE, F_TAGS, S_TAG, etc.)
    dispatch: (payload) => ipcRenderer.invoke('hypnostation-ipc', payload),

    // Event Streaming & Notifications from Main Process
    onMessage: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('hypnostation-message', handler);
        return () => ipcRenderer.removeListener('hypnostation-message', handler);
    },
    onWindowState: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('hypnostation-window-state', handler);
        return () => ipcRenderer.removeListener('hypnostation-window-state', handler);
    },
    onGpuStatus: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('hypnostation-gpu-status', handler);
        return () => ipcRenderer.removeListener('hypnostation-gpu-status', handler);
    },
    onMenubarToggled: (callback) => {
        const handler = (event, data) => callback(data);
        ipcRenderer.on('hypnostation-menubar-toggled', handler);
        return () => ipcRenderer.removeListener('hypnostation-menubar-toggled', handler);
    },

    // Environment info
    platform: process.platform,
    isElectron: true
});
