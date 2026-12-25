export const PlaylistContextMenu = {
    name: 'PlaylistContextMenu',
    props: {
        menu: {
            type: Object,
            required: true
        },
        playlists: {
            type: Array,
            default: () => []
        },
        isMemberFn: {
            type: Function,
            default: () => false
        },
        headerTitle: {
            type: String,
            default: 'Add to Playlist'
        },
        itemIcon: {
            type: String,
            default: ''
        },
        showFileActions: {
            type: Boolean,
            default: true
        },
        playLabel: {
            type: String,
            default: 'Play / Open'
        },
        currentDir: {
            type: String,
            default: ''
        },
        rootDir: {
            type: String,
            default: 'files/clips'
        },
        availableFolders: {
            type: Array,
            default: () => []
        }
    },
    emits: [
        'toggle-member',
        'create-and-add',
        'play-open',
        'show-details',
        'start-rename',
        'rename-item',
        'delete-item',
        'move-item',
        'batch-move-items',
        'batch-delete-items',
        'open-folder',
        'create-folder',
        'start-rename-folder',
        'rename-folder',
        'move-folder',
        'delete-folder',
        'close'
    ],
    data() {
        return {
            activeSubPanel: null, // null | 'delete' | 'create-folder'
            showCreateInput: false,
            newPlaylistName: '',
            newFolderName: '',
            discoveredFolders: [],
            moveModal: {
                visible: false,
                isFolder: false,
                isBatch: false,
                batchFiles: [],
                targetFile: '',
                selectedFolder: '',
                newSubfolderName: '',
                showNewFolderInput: false,
                isLoadingFolders: false,
                errorMsg: ''
            }
        };
    },
    computed: {
        effectivePlaylists() {
            const targetPl = this.menu?.targetPlaylist;
            if (targetPl && targetPl.id) {
                return (this.playlists || []).filter(p => p && p.id !== targetPl.id);
            }
            return this.playlists || [];
        },
        batchFilesList() {
            if (this.menu && Array.isArray(this.menu.batchFiles) && this.menu.batchFiles.length > 1) {
                return this.menu.batchFiles;
            }
            return [];
        },
        isBatchSelection() {
            return this.batchFilesList.length > 1;
        },
        hasTargetFile() {
            return Boolean(this.menu && (this.menu.targetFile || this.isBatchSelection) && !this.menu.targetFolder && !this.menu.targetPlaylist);
        },
        hasTargetFolder() {
            return Boolean(this.menu && this.menu.targetFolder && !this.menu.targetPlaylist);
        },
        isBackgroundContext() {
            return Boolean(this.menu && !this.menu.targetFile && !this.isBatchSelection && !this.menu.targetFolder && !this.menu.targetPlaylist);
        },
        computedHeaderTitle() {
            if (this.menu?.targetPlaylist && this.menu.targetPlaylist.name) {
                return `Add "${this.menu.targetPlaylist.name}" to...`;
            }
            if (this.isBatchSelection) {
                return `${this.batchFilesList.length} Items Selected`;
            }
            if (this.hasTargetFolder) {
                return this.getBaseName(this.menu.targetFolder);
            }
            if (this.hasTargetFile) {
                return this.getBaseName(this.menu.targetFile);
            }
            if (this.isBackgroundContext) {
                const cur = this.getBaseName(this.currentDir || this.rootDir);
                return cur ? `Folder: ${cur}` : 'Folder Actions';
            }
            return this.headerTitle || 'Context Menu';
        },
        fileCurrentDir() {
            const target = this.moveModal.visible
                ? (this.moveModal.targetFile || (this.moveModal.batchFiles && this.moveModal.batchFiles[0]))
                : (this.menu && (this.menu.targetFolder || this.menu.targetFile || (this.batchFilesList && this.batchFilesList[0])));
            if (target) {
                const norm = String(target).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                const idx = norm.lastIndexOf('/');
                if (idx !== -1) return norm.slice(0, idx);
            }
            if (this.currentDir) return String(this.currentDir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            return (this.rootDir || 'files/clips').replace(/\\/g, '/').replace(/\/+$/, '');
        },
        folderOptions() {
            const root = (this.rootDir || 'files/clips').replace(/\\/g, '/').replace(/\/+$/, '');
            const curDir = (this.fileCurrentDir || root).replace(/\\/g, '/').replace(/\/+$/, '');
            const curDirLower = curDir.toLowerCase();
            const movingTargetNorm = String(this.moveModal.targetFile || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
            const directFolders = new Set();

            if (curDirLower !== root.toLowerCase() && curDirLower.startsWith(root.toLowerCase() + '/')) {
                const parentIdx = curDir.lastIndexOf('/');
                if (parentIdx > 0) {
                    directFolders.add(curDir.slice(0, parentIdx));
                }
            }

            const rawCandidates = [
                ...(this.availableFolders || []),
                ...(this.discoveredFolders || [])
            ];

            for (const raw of rawCandidates) {
                const norm = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!norm) continue;
                const normLower = norm.toLowerCase();
                if (normLower.startsWith(curDirLower + '/')) {
                    const relAfterCur = norm.slice(curDir.length + 1);
                    if (!relAfterCur) continue;
                    const immediateChildName = relAfterCur.split('/')[0];
                    if (immediateChildName && !immediateChildName.startsWith('.')) {
                        const candidatePath = `${curDir}/${immediateChildName}`;
                        if (this.moveModal.isFolder && candidatePath.toLowerCase() === movingTargetNorm) {
                            continue;
                        }
                        directFolders.add(candidatePath);
                    }
                }
            }

            return Array.from(directFolders).sort((a, b) => {
                if (a.length < curDir.length && b.length >= curDir.length) return -1;
                if (b.length < curDir.length && a.length >= curDir.length) return 1;
                return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
            });
        },
        resolvedMoveDestination() {
            const curDir = (this.fileCurrentDir || this.rootDir || 'files/clips').replace(/\\/g, '/').replace(/\/+$/, '');
            if (this.moveModal.showNewFolderInput && this.moveModal.newSubfolderName && this.moveModal.newSubfolderName.trim()) {
                const cleanSub = this.moveModal.newSubfolderName.trim()
                    .replace(/\\/g, '/')
                    .replace(/^[\/]+|[\/]+$/g, '')
                    .replace(/[<>:"|?*\x00-\x1F]/g, '_');
                if (cleanSub.startsWith('files/')) return cleanSub;
                return `${curDir}/${cleanSub}`;
            }
            const base = (this.moveModal.selectedFolder || '').replace(/\\/g, '/').replace(/\/+$/, '');
            return base;
        },
        canSubmitMove() {
            if (!this.moveModal.targetFile && (!this.moveModal.batchFiles || this.moveModal.batchFiles.length === 0)) return false;
            const dest = this.resolvedMoveDestination;
            if (!dest) return false;
            const destLower = dest.toLowerCase();
            if (destLower === this.fileCurrentDir.toLowerCase()) return false;
            if (this.moveModal.isFolder) {
                const targetLower = String(this.moveModal.targetFile).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
                if (destLower === targetLower || destLower.startsWith(targetLower + '/')) {
                    return false;
                }
            }
            return true;
        },
        clampedStyle() {
            const rawX = (this.menu && typeof this.menu.x === 'number') ? this.menu.x : 100;
            const rawY = (this.menu && typeof this.menu.y === 'number') ? this.menu.y : 100;
            const winW = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1024;
            const winH = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 768;
            const estW = 264;
            const estH = Math.min(410, Math.max(180, winH - 24));
            const maxX = Math.max(12, winW - estW - 12);
            const maxY = Math.max(12, winH - estH - 12);
            return {
                top: Math.max(12, Math.min(rawY, maxY)) + 'px',
                left: Math.max(12, Math.min(rawX, maxX)) + 'px',
                maxHeight: Math.max(140, winH - 24) + 'px'
            };
        }
    },
    mounted() {
        this._handleEscapeKey = (e) => {
            if (!e || e.key !== 'Escape') return;
            if (this.moveModal && this.moveModal.visible) {
                e.preventDefault();
                e.stopImmediatePropagation();
                this.closeMoveModal();
            } else if (this.menu && this.menu.visible) {
                e.preventDefault();
                e.stopImmediatePropagation();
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
    watch: {
        'menu.visible'(val) {
            if (val) {
                this.newFolderName = '';
                this.newPlaylistName = (this.menu && typeof this.menu.newPlaylistName === 'string') ? this.menu.newPlaylistName : '';
                this.showCreateInput = Boolean(this.menu && this.menu.showCreateInput);
                if (this.isBackgroundContext && this.menu?.openCreateFolderDirectly) {
                    this.activeSubPanel = 'create-folder';
                    this.focusCreateFolderInput();
                } else {
                    this.activeSubPanel = null;
                }
            } else {
                this.showCreateInput = false;
                this.newPlaylistName = '';
            }
        },
        'menu.targetFile'() {
            this.activeSubPanel = null;
            this.showCreateInput = false;
            this.newPlaylistName = '';
        },
        'menu.targetFolder'() {
            this.activeSubPanel = null;
            this.showCreateInput = false;
            this.newPlaylistName = '';
        }
    },
    methods: {
        getBaseName(p) {
            if (!p) return '';
            const parts = String(p).replace(/\\/g, '/').replace(/\/+$/, '').split('/');
            return parts[parts.length - 1] || p;
        },
        getFileStem(p) {
            const base = this.getBaseName(p);
            const dotIdx = base.lastIndexOf('.');
            return dotIdx > 0 ? base.slice(0, dotIdx) : base;
        },
        formatFolderDisplayName(folderPath) {
            const curDir = (this.fileCurrentDir || this.rootDir || 'files/clips').replace(/\\/g, '/').replace(/\/+$/, '');
            if (folderPath.length < curDir.length && curDir.toLowerCase().startsWith(folderPath.toLowerCase() + '/')) {
                return `.. (${this.getBaseName(folderPath)})`;
            }
            if (folderPath.toLowerCase().startsWith(curDir.toLowerCase() + '/')) {
                return folderPath.slice(curDir.length + 1);
            }
            return folderPath;
        },
        isMember(playlistId) {
            if (typeof this.isMemberFn === 'function') {
                const target = this.menu?.targetPlaylist || this.menu?.targetFile;
                return Boolean(this.isMemberFn(playlistId, target));
            }
            return false;
        },
        onToggle(playlistId) {
            const target = this.menu?.targetPlaylist || (this.isBatchSelection ? this.batchFilesList : this.menu?.targetFile);
            this.$emit('toggle-member', playlistId, target);
        },
        onCreateAndAdd() {
            const trimmed = String(this.newPlaylistName || '').trim();
            if (!trimmed) return;
            const target = this.menu?.targetPlaylist || (this.isBatchSelection ? this.batchFilesList : this.menu?.targetFile);
            this.newPlaylistName = '';
            this.showCreateInput = false;
            this.$emit('create-and-add', target, trimmed);
        },
        onPlayOpen() {
            if (!this.hasTargetFile) return;
            const file = this.menu.targetFile || (this.batchFilesList && this.batchFilesList[0]);
            this.$emit('play-open', file);
            this.$emit('close');
        },
        onOpenFolder() {
            if (!this.hasTargetFolder) return;
            const folder = this.menu.targetFolder;
            this.$emit('open-folder', folder);
            this.$emit('close');
        },
        onShowDetails() {
            if (!this.hasTargetFile) return;
            const file = this.menu.targetFile || (this.batchFilesList && this.batchFilesList[0]);
            this.$emit('show-details', file);
            this.$emit('close');
        },
        triggerInlineRename() {
            if (this.hasTargetFolder) {
                const folder = this.menu.targetFolder;
                this.$emit('start-rename-folder', folder);
                this.$emit('close');
                return;
            }
            if (!this.hasTargetFile || this.isBatchSelection) return;
            const file = this.menu.targetFile;
            this.$emit('start-rename', file);
            this.$emit('close');
        },
        openCreateFolderPanel() {
            if (this.activeSubPanel === 'create-folder') {
                this.activeSubPanel = null;
                return;
            }
            this.newFolderName = '';
            this.activeSubPanel = 'create-folder';
            this.focusCreateFolderInput();
        },
        focusCreateFolderInput() {
            this.$nextTick(() => {
                const input = this.$refs.createFolderInputEl;
                if (input && typeof input.focus === 'function') {
                    input.focus();
                    if (typeof input.select === 'function') input.select();
                }
            });
        },
        submitCreateFolder() {
            const trimmed = String(this.newFolderName || '').trim();
            if (!trimmed) return;
            const parentDir = String(this.currentDir || this.fileCurrentDir || this.rootDir || 'files/clips')
                .replace(/\\/g, '/')
                .replace(/^\/+|\/+$/g, '');
            this.newFolderName = '';
            this.activeSubPanel = null;
            this.$emit('create-folder', {
                parentDir,
                folderName: trimmed
            });
            this.$emit('close');
        },
        async openMovePopout(forFolder = false, explicitBatchFiles = null) {
            const isFolder = Boolean(forFolder || this.hasTargetFolder);
            const batchList = Array.isArray(explicitBatchFiles) && explicitBatchFiles.length > 0
                ? explicitBatchFiles
                : (this.isBatchSelection ? [...this.batchFilesList] : []);
            const isBatch = !isFolder && batchList.length > 1;
            const targetItem = isFolder
                ? (this.menu && this.menu.targetFolder)
                : (isBatch ? batchList[0] : (this.menu && this.menu.targetFile));
            if (!targetItem) return;
            const norm = String(targetItem).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            const curDir = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')) : (this.rootDir || 'files/clips');

            this.moveModal = {
                visible: true,
                isFolder,
                isBatch,
                batchFiles: isBatch ? batchList : [],
                targetFile: targetItem,
                selectedFolder: '',
                newSubfolderName: '',
                showNewFolderInput: false,
                isLoadingFolders: true,
                errorMsg: ''
            };

            this.$emit('close');

            if (typeof window !== 'undefined' && window.dataService) {
                try {
                    if (typeof window.dataService.buildPage === 'function') {
                        const page = await window.dataService.buildPage(curDir);
                        if (page && Array.isArray(page.dirs)) {
                            this.discoveredFolders = page.dirs;
                        }
                    } else if (typeof window.dataService.listFolders === 'function') {
                        const folders = await window.dataService.listFolders(curDir, true);
                        if (Array.isArray(folders)) {
                            this.discoveredFolders = folders;
                        }
                    }
                } catch (e) {}
            }
            this.moveModal.isLoadingFolders = false;

            const directOptions = this.folderOptions;
            if (directOptions.length > 0) {
                this.moveModal.selectedFolder = directOptions[0];
                this.moveModal.showNewFolderInput = false;
            } else {
                this.moveModal.selectedFolder = '';
                this.moveModal.showNewFolderInput = true;
            }
        },
        closeMoveModal() {
            this.moveModal.visible = false;
            this.moveModal.isFolder = false;
            this.moveModal.isBatch = false;
            this.moveModal.batchFiles = [];
            this.moveModal.targetFile = '';
            this.moveModal.newSubfolderName = '';
            this.moveModal.showNewFolderInput = false;
            this.moveModal.errorMsg = '';
        },
        selectFolderInPopout(folder) {
            this.moveModal.selectedFolder = folder;
            this.moveModal.showNewFolderInput = false;
            this.moveModal.errorMsg = '';
        },
        confirmMoveFromPopout(explicitFolder = null) {
            if (!this.moveModal.targetFile && (!this.moveModal.batchFiles || this.moveModal.batchFiles.length === 0)) return;
            const dest = explicitFolder ? String(explicitFolder).trim() : this.resolvedMoveDestination;
            if (!dest) {
                this.moveModal.errorMsg = 'Please select a folder or enter a new subfolder name.';
                return;
            }
            if (dest.toLowerCase() === this.fileCurrentDir.toLowerCase()) {
                this.moveModal.errorMsg = 'Please select a different destination folder or enter a new subfolder name.';
                return;
            }
            if (this.moveModal.isFolder) {
                const targetLower = String(this.moveModal.targetFile).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
                if (dest.toLowerCase() === targetLower || dest.toLowerCase().startsWith(targetLower + '/')) {
                    this.moveModal.errorMsg = 'Cannot move a folder into itself.';
                    return;
                }
            }
            const itemPath = this.moveModal.targetFile;
            const isFolder = this.moveModal.isFolder;
            const isBatch = this.moveModal.isBatch;
            const batchFiles = [...(this.moveModal.batchFiles || [])];
            this.closeMoveModal();
            if (isFolder) {
                this.$emit('move-folder', {
                    folder: itemPath,
                    targetDir: dest
                });
            } else if (isBatch && batchFiles.length > 1) {
                this.$emit('batch-move-items', {
                    files: batchFiles,
                    targetDir: dest
                });
            } else {
                this.$emit('move-item', {
                    file: itemPath,
                    targetDir: dest
                });
            }
        },
        openDeleteConfirm() {
            if (!this.hasTargetFile && !this.hasTargetFolder) return;
            this.activeSubPanel = this.activeSubPanel === 'delete' ? null : 'delete';
        },
        confirmDelete() {
            if (this.hasTargetFolder) {
                const folder = this.menu.targetFolder;
                this.activeSubPanel = null;
                this.$emit('delete-folder', folder);
                this.$emit('close');
                return;
            }
            if (this.isBatchSelection) {
                const files = [...this.batchFilesList];
                this.activeSubPanel = null;
                this.$emit('batch-delete-items', files);
                this.$emit('close');
                return;
            }
            if (!this.hasTargetFile) return;
            const file = this.menu.targetFile;
            this.activeSubPanel = null;
            this.$emit('delete-item', file);
            this.$emit('close');
        }
    },
    template: `
        <!-- 1. Theme-Unified Browser Context Menu -->
        <div
            v-if="menu && menu.visible"
            class="pl-context-menu"
            role="menu"
            :style="clampedStyle"
            @click.stop
        >
            <div class="pl-context-header">
                <span class="pl-context-title-text" style="display: inline-flex; align-items: center; gap: 6px;" :title="computedHeaderTitle">
                    <svg v-if="hasTargetFolder" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary, #60a5fa); flex-shrink: 0;">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                    </svg>
                    <svg v-else-if="isBatchSelection" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--accent-primary, #60a5fa); flex-shrink: 0;">
                        <polyline points="9 11 12 14 22 4"></polyline>
                        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path>
                    </svg>
                    <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">{{ computedHeaderTitle }}</span>
                </span>
                <button type="button" class="pl-context-close-btn" @click="$emit('close')" title="Close Menu">✕</button>
            </div>

            <!-- A. Folder Context Operations (Open, Create/New Folder, Rename on Card/Row, Move Popout, Delete) -->
            <template v-if="hasTargetFolder">
                <!-- 1. Open Folder -->
                <div class="pl-context-item" @click="onOpenFolder">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon accent" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                        </svg>
                        <span>Open Folder</span>
                    </span>
                </div>

                <!-- 2. Create / New Folder -->
                <div class="pl-context-item" @click="openCreateFolderPanel">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <line x1="12" y1="11" x2="12" y2="17"></line>
                            <line x1="9" y1="14" x2="15" y2="14"></line>
                        </svg>
                        <span>New Folder...</span>
                    </span>
                </div>
                <div v-if="activeSubPanel === 'create-folder'" class="pl-context-subpanel">
                    <label class="pl-context-sublabel">Create Folder in {{ getBaseName(currentDir || rootDir) }}</label>
                    <input
                        ref="createFolderInputEl"
                        type="text"
                        v-model="newFolderName"
                        placeholder="Folder name..."
                        class="pl-input"
                        @keydown.enter.prevent="submitCreateFolder"
                        @keydown.escape.prevent="activeSubPanel = null"
                    >
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create" @click="submitCreateFolder" :disabled="!newFolderName || !newFolderName.trim()">Create</button>
                        <button type="button" class="btn-cancel" @click="activeSubPanel = null">Cancel</button>
                    </div>
                </div>

                <!-- 3. Rename Folder (Triggers Inline Rename Directly on the Folder Card/Row) -->
                <div class="pl-context-item" @click="triggerInlineRename">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M12 20h9"></path>
                            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
                        </svg>
                        <span>Rename</span>
                    </span>
                </div>

                <!-- 4. Move Folder... (Opens Standalone Folder Picker Popout) -->
                <div class="pl-context-item" @click="openMovePopout(true)">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <polyline points="12 11 16 15 12 19"></polyline>
                            <line x1="8" y1="15" x2="16" y2="15"></line>
                        </svg>
                        <span>Move...</span>
                    </span>
                </div>

                <!-- 5. Delete Folder -->
                <div class="pl-context-item pl-context-item-danger" @click="openDeleteConfirm">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon danger" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                        <span>Delete</span>
                    </span>
                </div>
                <div v-if="activeSubPanel === 'delete'" class="pl-context-subpanel danger">
                    <div class="pl-context-danger-text">
                        Delete folder <strong>{{ getBaseName(menu.targetFolder) }}</strong> and its contents?
                    </div>
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create btn-danger-confirm" @click="confirmDelete">Delete</button>
                        <button type="button" class="btn-cancel" @click="activeSubPanel = null">Cancel</button>
                    </div>
                </div>
            </template>

            <!-- B. Background / Empty Area Context Menu (Create New Folder) -->
            <template v-else-if="isBackgroundContext">
                <div class="pl-context-item" @click="openCreateFolderPanel">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon accent" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <line x1="12" y1="11" x2="12" y2="17"></line>
                            <line x1="9" y1="14" x2="15" y2="14"></line>
                        </svg>
                        <span>New Folder...</span>
                    </span>
                </div>
                <div v-if="activeSubPanel === 'create-folder'" class="pl-context-subpanel">
                    <label class="pl-context-sublabel">Create Folder in {{ getBaseName(currentDir || rootDir) }}</label>
                    <input
                        ref="createFolderInputEl"
                        type="text"
                        v-model="newFolderName"
                        placeholder="Folder name..."
                        class="pl-input"
                        @keydown.enter.prevent="submitCreateFolder"
                        @keydown.escape.prevent="activeSubPanel = null"
                    >
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create" @click="submitCreateFolder" :disabled="!newFolderName || !newFolderName.trim()">Create</button>
                        <button type="button" class="btn-cancel" @click="activeSubPanel = null">Cancel</button>
                    </div>
                </div>
            </template>

            <!-- C. File Operations (Single or Multi-Select Batch: Play/Open, Show Details, Rename, Move Popout, New Folder, Delete) -->
            <template v-else-if="showFileActions && hasTargetFile">
                <!-- 1. Play / Open (Single item) -->
                <div v-if="!isBatchSelection" class="pl-context-item" @click="onPlayOpen">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon accent" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                            <polygon points="6 4 20 12 6 20 6 4"></polygon>
                        </svg>
                        <span>{{ playLabel }}</span>
                    </span>
                </div>

                <!-- 2. Show Details (Single item) -->
                <div v-if="!isBatchSelection" class="pl-context-item" @click="onShowDetails">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="12" cy="12" r="10"></circle>
                            <line x1="12" y1="16" x2="12" y2="12"></line>
                            <line x1="12" y1="8" x2="12.01" y2="8"></line>
                        </svg>
                        <span>Show Details</span>
                    </span>
                </div>

                <!-- 3. Rename (Single item only) -->
                <div v-if="!isBatchSelection" class="pl-context-item" @click="triggerInlineRename">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M12 20h9"></path>
                            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
                        </svg>
                        <span>Rename</span>
                    </span>
                </div>

                <!-- 4. Move To... (Single or Batch) -->
                <div class="pl-context-item" @click="openMovePopout(false)">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <polyline points="12 11 16 15 12 19"></polyline>
                            <line x1="8" y1="15" x2="16" y2="15"></line>
                        </svg>
                        <span>{{ isBatchSelection ? ('Move ' + batchFilesList.length + ' Items...') : 'Move...' }}</span>
                    </span>
                </div>

                <!-- 5. New Folder... -->
                <div class="pl-context-item" @click="openCreateFolderPanel">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            <line x1="12" y1="11" x2="12" y2="17"></line>
                            <line x1="9" y1="14" x2="15" y2="14"></line>
                        </svg>
                        <span>New Folder...</span>
                    </span>
                </div>
                <div v-if="activeSubPanel === 'create-folder'" class="pl-context-subpanel">
                    <label class="pl-context-sublabel">Create Folder in {{ getBaseName(currentDir || rootDir) }}</label>
                    <input
                        ref="createFolderInputEl"
                        type="text"
                        v-model="newFolderName"
                        placeholder="Folder name..."
                        class="pl-input"
                        @keydown.enter.prevent="submitCreateFolder"
                        @keydown.escape.prevent="activeSubPanel = null"
                    >
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create" @click="submitCreateFolder" :disabled="!newFolderName || !newFolderName.trim()">Create</button>
                        <button type="button" class="btn-cancel" @click="activeSubPanel = null">Cancel</button>
                    </div>
                </div>

                <!-- 6. Delete (Single or Batch) -->
                <div class="pl-context-item pl-context-item-danger" @click="openDeleteConfirm">
                    <span class="pl-context-item-label">
                        <svg class="pl-context-icon danger" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="3 6 5 6 21 6"></polyline>
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                        <span>{{ isBatchSelection ? ('Delete ' + batchFilesList.length + ' Items') : 'Delete' }}</span>
                    </span>
                </div>
                <div v-if="activeSubPanel === 'delete'" class="pl-context-subpanel danger">
                    <div class="pl-context-danger-text">
                        <template v-if="isBatchSelection">
                            Delete <strong>{{ batchFilesList.length }} selected items</strong> from disk?
                        </template>
                        <template v-else>
                            Delete <strong>{{ getBaseName(menu.targetFile) }}</strong> from disk?
                        </template>
                    </div>
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create btn-danger-confirm" @click="confirmDelete">Delete</button>
                        <button type="button" class="btn-cancel" @click="activeSubPanel = null">Cancel</button>
                    </div>
                </div>

                <!-- Section Divider before Playlists -->
                <div class="pl-context-divider"></div>
                <div class="pl-context-section-label">{{ isBatchSelection ? ('Add ' + batchFilesList.length + ' Items to Playlist') : 'Add to Playlist' }}</div>
            </template>

            <!-- Playlist Membership Section (Only for Files or Playlists, not Folders or Background) -->
            <template v-if="hasTargetFile || (menu && menu.targetPlaylist)">
                <div v-if="!effectivePlaylists || effectivePlaylists.length === 0" class="pl-context-empty">
                    No playlists available yet.
                </div>

                <div class="pl-context-playlist-scroll">
                    <div
                        v-for="p in effectivePlaylists"
                        :key="p.id"
                        class="pl-context-item"
                        :class="{ 'is-member': !isBatchSelection && isMember(p.id) }"
                        @click="onToggle(p.id)"
                    >
                        <span class="pl-context-item-label">
                            <svg class="pl-context-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                                <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4zm12 0v6l5-3z"/>
                            </svg>
                            <span class="pl-context-item-text">{{ p.name }}</span>
                        </span>
                        <span class="pl-context-check">{{ (!isBatchSelection && isMember(p.id)) ? '✓' : '+' }}</span>
                    </div>
                </div>

                <!-- Quick Create New Playlist -->
                <div v-if="!showCreateInput" class="pl-context-item pl-context-create" @click="showCreateInput = true">
                    <span>+ New Playlist...</span>
                </div>
                <div v-else class="pl-context-subpanel" style="margin-top: 4px;">
                    <input
                        type="text"
                        v-model="newPlaylistName"
                        placeholder="Playlist name..."
                        class="pl-input"
                        @keydown.enter="onCreateAndAdd"
                        @keydown.escape="showCreateInput = false"
                        autofocus
                    >
                    <div class="pl-context-subactions">
                        <button type="button" class="btn-create" @click="onCreateAndAdd" :disabled="!newPlaylistName || !newPlaylistName.trim()">Create & Add</button>
                        <button type="button" class="btn-cancel" @click="showCreateInput = false">✕</button>
                    </div>
                </div>
            </template>
        </div>

        <!-- 2. Standalone Folder Picker Popout Modal for Move Operation (Single or Batch) -->
        <div
            v-if="moveModal.visible"
            class="folder-picker-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Move to Folder"
            @click.self="closeMoveModal"
        >
            <div class="folder-picker-popout" @click.stop>
                <div class="folder-picker-header">
                    <div class="folder-picker-title-group">
                        <span class="folder-picker-icon-badge">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                            </svg>
                        </span>
                        <div>
                            <h4>{{ moveModal.isFolder ? 'Move Folder To' : (moveModal.isBatch ? ('Move ' + moveModal.batchFiles.length + ' Items To') : 'Move to Folder') }}</h4>
                            <span class="folder-picker-subtitle" :title="moveModal.isBatch ? (moveModal.batchFiles.length + ' items') : moveModal.targetFile">
                                {{ moveModal.isBatch ? (moveModal.batchFiles.length + ' selected items') : getBaseName(moveModal.targetFile) }}
                            </span>
                        </div>
                    </div>
                    <button type="button" class="pl-context-close-btn" @click="closeMoveModal" title="Close (Escape)">✕</button>
                </div>

                <div class="folder-picker-current-bar">
                    <span>Current Directory:</span>
                    <code>{{ fileCurrentDir }}</code>
                </div>

                <div class="folder-picker-list-header">
                    <span>Folders in {{ getBaseName(fileCurrentDir) || fileCurrentDir }}</span>
                    <button
                        type="button"
                        class="folder-picker-new-toggle"
                        :class="{ active: moveModal.showNewFolderInput }"
                        @click="moveModal.showNewFolderInput = !moveModal.showNewFolderInput"
                    >
                        {{ moveModal.showNewFolderInput ? '− Cancel New Folder' : '+ New Folder' }}
                    </button>
                </div>

                <div v-if="folderOptions.length > 0" class="folder-picker-list">
                    <button
                        v-for="folder in folderOptions"
                        :key="folder"
                        type="button"
                        class="folder-picker-option"
                        :class="{
                            selected: moveModal.selectedFolder === folder && (!moveModal.showNewFolderInput || !moveModal.newSubfolderName.trim())
                        }"
                        @click="selectFolderInPopout(folder)"
                        @dblclick="confirmMoveFromPopout(folder)"
                    >
                        <span class="folder-picker-option-left">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" class="folder-picker-svg">
                                <path d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/>
                            </svg>
                            <span class="folder-picker-path-text">{{ formatFolderDisplayName(folder) }}</span>
                        </span>
                        <span v-if="moveModal.selectedFolder === folder && (!moveModal.showNewFolderInput || !moveModal.newSubfolderName.trim())" class="folder-picker-check">✓</span>
                    </button>
                </div>
                <div v-else class="pl-context-empty" style="padding: 8px 16px;">
                    No other subfolders in <code>{{ fileCurrentDir }}</code> yet. Create one below:
                </div>

                <div v-if="moveModal.showNewFolderInput" class="folder-picker-new-box">
                    <label class="pl-context-sublabel">New Folder inside <code>{{ fileCurrentDir }}</code></label>
                    <input
                        type="text"
                        v-model="moveModal.newSubfolderName"
                        class="pl-input"
                        placeholder="e.g. favorites"
                        @keydown.enter.prevent="confirmMoveFromPopout()"
                        @keydown.escape.prevent="closeMoveModal"
                    >
                </div>

                <div v-if="resolvedMoveDestination" class="folder-picker-dest-preview">
                    <span>Destination:</span>
                    <code>{{ resolvedMoveDestination }}/{{ moveModal.isBatch ? ('(' + moveModal.batchFiles.length + ' items)') : getBaseName(moveModal.targetFile) }}</code>
                </div>

                <div v-if="moveModal.errorMsg" class="folder-picker-error">
                    {{ moveModal.errorMsg }}
                </div>

                <div class="folder-picker-footer">
                    <button type="button" class="btn-cancel" @click="closeMoveModal">Cancel</button>
                    <button
                        type="button"
                        class="btn-create"
                        :disabled="!canSubmitMove"
                        @click="confirmMoveFromPopout()"
                    >
                        {{ moveModal.isBatch ? ('Move ' + moveModal.batchFiles.length + ' Items Here') : 'Move Here' }}
                    </button>
                </div>
            </div>
        </div>
    `
};

export default PlaylistContextMenu;
