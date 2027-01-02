import { app, BrowserWindow, ipcMain, protocol, session, powerSaveBlocker, shell, dialog } from 'electron';
import { spawn, execFile } from 'child_process';

// Register privileged schemes for media streaming (206 partial content support) and scoped module Worker loading
if (typeof protocol !== 'undefined' && protocol.registerSchemesAsPrivileged) {
    try {
        protocol.registerSchemesAsPrivileged([
            { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true, corsEnabled: true } },
            { scheme: 'hypno-src', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true, corsEnabled: true } }
        ]);
    } catch (e) {}
}

import path from 'path';
import netMod from 'net';
import fs from 'fs';
import { fileURLToPath } from 'url';

import { MediaRepository } from './src/database/MediaRepository.js';
import { ThumbnailService } from './src/services/ThumbnailService.js';
import { createCancelSafeFileStream, destroyAllActiveMediaStreams } from './src/services/MediaStreamHelper.js';
import { FocStimTcpKeepaliveBridge } from './src/services/FocStimTcpKeepaliveBridge.js';
import { ensureCrossPlatformPath, resolveBinary, getBinaryDir } from './src/services/BinaryResolver.js';

ensureCrossPlatformPath();

export { createCancelSafeFileStream };

/**
 * main.js
 * Electron Main Process for HypnoStation.
 * Manages native window lifecycle, local SQLite database, media processing (yt-dlp & ffmpeg), and IPC communication.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow = null;
const childWindows = new Map(); // id -> BrowserWindow
const activeDownloadProcesses = new Map(); // jobId -> ChildProcess
const cancelledDownloadJobs = new Set(); // jobIds cancelled by user
let focStimTcpSocket = null;
let focStimTcpConnectTimer = null;
let focStimTcpLineBuf = '';
let activeKeepAwakeId = null;
const activeKeepAwakeSources = new Set(); // Set<'focstim' | 'coyote' | string>
let isCollapsed = false;
let preCollapseBounds = null;
const focStimTcpBridge = new FocStimTcpKeepaliveBridge({
    repeatIntervalMs: 50,
    stallThresholdMs: 75,
    maxRendererStallMs: 2500,
    writeFn: (line) => {
        if (focStimTcpSocket && !focStimTcpSocket.destroyed && focStimTcpSocket.writable) {
            focStimTcpSocket.write(line, 'utf8');
        }
    },
    isWritableFn: () => Boolean(focStimTcpSocket && !focStimTcpSocket.destroyed && focStimTcpSocket.writable)
});

function setKeepAwakeForSource(source = 'focstim', enabled = false) {
    try {
        const key = String(source || 'focstim').trim().toLowerCase() || 'focstim';
        if (enabled) {
            activeKeepAwakeSources.add(key);
            if (activeKeepAwakeId === null || !powerSaveBlocker.isStarted(activeKeepAwakeId)) {
                activeKeepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
            }
        } else {
            activeKeepAwakeSources.delete(key);
            if (activeKeepAwakeSources.size === 0 && activeKeepAwakeId !== null) {
                if (powerSaveBlocker.isStarted(activeKeepAwakeId)) {
                    powerSaveBlocker.stop(activeKeepAwakeId);
                }
                activeKeepAwakeId = null;
            }
        }
        return { ok: true, active: activeKeepAwakeId !== null, sources: Array.from(activeKeepAwakeSources) };
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
    }
}

function stopAllKeepAwakeBlockers() {
    activeKeepAwakeSources.clear();
    if (activeKeepAwakeId !== null) {
        try {
            if (powerSaveBlocker.isStarted(activeKeepAwakeId)) {
                powerSaveBlocker.stop(activeKeepAwakeId);
            }
        } catch (_) {}
        activeKeepAwakeId = null;
    }
}

function closeFocStimTcpSocket(sendDisarmFirst = true, reason = 'disconnect') {
    if (focStimTcpConnectTimer) {
        clearTimeout(focStimTcpConnectTimer);
        focStimTcpConnectTimer = null;
    }
    if (!focStimTcpSocket) {
        focStimTcpBridge.reset();
        return;
    }
    const sock = focStimTcpSocket;
    try {
        if (sendDisarmFirst && !sock.destroyed && sock.writable) {
            focStimTcpBridge.sendEmergencyDisarm();
        }
    } catch (_) {}
    focStimTcpBridge.reset();
    focStimTcpSocket = null;
    focStimTcpLineBuf = '';
    try {
        sock.end();
        sock.destroy();
    } catch (_) {}
    try {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
            mainWindow.webContents.send('focstim:tcpStatus', { connected: false, reason });
        }
    } catch (_) {}
}
let mediaRepo = null;
let thumbService = null;

function isDirectoryWritable(dirPath) {
    if (!dirPath) return false;
    try {
        if (String(dirPath).toLowerCase().includes('.asar')) return false;
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        const probeFile = path.join(dirPath, `.hypnostation_write_test_${process.pid}`);
        fs.writeFileSync(probeFile, 'ok');
        fs.unlinkSync(probeFile);
        return true;
    } catch (_) {
        return false;
    }
}

// Media folder picked in Settings. Kept in userData (not the SQLite settings table),
// because the database itself lives inside the media folder.
function getMediaRootChoiceFile() {
    try {
        if (typeof app !== 'undefined' && app && typeof app.getPath === 'function') {
            return path.join(app.getPath('userData'), 'media-root.json');
        }
    } catch (_) {}
    return null;
}

function readChosenMediaRoot() {
    const choiceFile = getMediaRootChoiceFile();
    if (!choiceFile) return null;
    try {
        if (!fs.existsSync(choiceFile)) return null;
        const data = JSON.parse(fs.readFileSync(choiceFile, 'utf8'));
        return (data && typeof data.mediaRoot === 'string' && data.mediaRoot.trim()) ? data.mediaRoot : null;
    } catch (_) {
        return null;
    }
}

function writeChosenMediaRoot(dirPath) {
    const choiceFile = getMediaRootChoiceFile();
    if (!choiceFile) throw new Error('userData directory is not available.');
    if (dirPath) {
        fs.mkdirSync(path.dirname(choiceFile), { recursive: true });
        fs.writeFileSync(choiceFile, JSON.stringify({ mediaRoot: dirPath }, null, 2));
    } else if (fs.existsSync(choiceFile)) {
        fs.unlinkSync(choiceFile);
    }
}

// Determine project root directory (never returns a read-only .asar archive path)
function getAppRoot() {
    if (process.env.HYPNOSTATION_MEDIA_ROOT && isDirectoryWritable(process.env.HYPNOSTATION_MEDIA_ROOT)) {
        return process.env.HYPNOSTATION_MEDIA_ROOT;
    }
    const chosenRoot = readChosenMediaRoot();
    if (chosenRoot && fs.existsSync(chosenRoot) && isDirectoryWritable(chosenRoot)) {
        return chosenRoot;
    }
    const isPackaged = Boolean(typeof app !== 'undefined' && app.isPackaged);
    const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR || process.env.HYPNOSTATION_PORTABLE);
    if (isPackaged && !isPortable && typeof app !== 'undefined' && typeof app.getPath === 'function') {
        try {
            const userDataDir = app.getPath('userData');
            if (isDirectoryWritable(userDataDir)) {
                return userDataDir;
            }
        } catch (_) {}
    }

    const appPath = (typeof app !== 'undefined' && typeof app.getAppPath === 'function') ? app.getAppPath() : process.cwd();
    const isAsarPath = String(appPath).toLowerCase().includes('.asar');

    const candidates = [];
    if (!isPackaged && !isAsarPath) {
        candidates.push(appPath);
    }
    if (process.env.PORTABLE_EXECUTABLE_DIR) {
        candidates.push(process.env.PORTABLE_EXECUTABLE_DIR);
    }
    if (process.execPath) {
        candidates.push(path.dirname(process.execPath));
    }
    if (process.resourcesPath) {
        candidates.push(process.resourcesPath);
    }
    candidates.push(process.cwd());
    if (typeof app !== 'undefined' && typeof app.getPath === 'function') {
        try {
            candidates.push(app.getPath('userData'));
        } catch (_) {}
    }

    // 1. Prefer any candidate directory that already contains a real `files` folder on disk
    for (const dir of candidates) {
        if (!dir || String(dir).toLowerCase().includes('.asar')) continue;
        try {
            const filesDir = path.join(dir, 'files');
            if (fs.existsSync(filesDir) && fs.statSync(filesDir).isDirectory()) {
                return dir;
            }
        } catch (_) {}
    }

    // 2. Otherwise pick the first writable directory outside app.asar
    for (const dir of candidates) {
        if (!dir || String(dir).toLowerCase().includes('.asar')) continue;
        if (isDirectoryWritable(dir)) {
            return dir;
        }
    }

    return process.cwd();
}
const APP_ROOT = getAppRoot();

// Determine database path (prefers existing hypnostation.db in APP_ROOT, or userData for installed builds)
function getDbPath() {
    if (process.env.HYPNOSTATION_DB_PATH) {
        return process.env.HYPNOSTATION_DB_PATH;
    }
    const localDb = path.join(APP_ROOT, 'hypnostation.db');
    if (process.env.HYPNOSTATION_PORTABLE || process.env.PORTABLE_EXECUTABLE_DIR || !app.isPackaged || fs.existsSync(localDb)) {
        return localDb;
    }
    if (isDirectoryWritable(APP_ROOT)) {
        return localDb;
    }
    return path.join(app.getPath('userData'), 'hypnostation.db');
}

// Timestamp & Filename Helpers for yt-dlp and ffmpeg
export function parseTimestampToSeconds(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number') return isNaN(raw) || raw < 0 ? null : raw;
    const str = String(raw).trim();
    if (!str) return null;
    if (/^\d+(\.\d+)?$/.test(str)) {
        return parseFloat(str);
    }
    const parts = str.split(':').map(p => p.trim());
    if (parts.some(p => p === '' || isNaN(Number(p)))) return null;
    if (parts.length === 2) {
        return ( parseInt(parts[0], 10) * 60 ) + parseFloat(parts[1]);
    }
    if (parts.length === 3) {
        return ( parseInt(parts[0], 10) * 3600 ) + ( parseInt(parts[1], 10) * 60 ) + parseFloat(parts[2]);
    }
    return null;
}

export function formatSecondsToTimestamp(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = (s % 60).toFixed(2).replace(/\.00$/, '');
    const pad = (n) => String(n).padStart(2, '0');
    const remParts = rem.split('.');
    const secStr = pad(remParts[0]) + (remParts[1] ? '.' + remParts[1] : '');
    return `${pad(hrs)}:${pad(mins)}:${secStr}`;
}

const KNOWN_MEDIA_EXT_RE = /\.(mp4|webm|mkv|mov|avi|m4v|ogv|jpg|jpeg|png|gif|webp|bmp|svg|mp3|m4a|wav|ogg|flac|aac)$/i;

export function sanitizeFileBaseName(rawName, fallback = 'media_item') {
    const cleaned = String(rawName || '')
        .trim()
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '');
    return cleaned.substring(0, 120) || fallback;
}

function stripKnownMediaExt(name) {
    const str = String(name || '');
    return KNOWN_MEDIA_EXT_RE.test(str) ? str.slice(0, str.lastIndexOf('.')) : str;
}

function moveSyncCrossDevice(src, dest) {
    try {
        fs.renameSync(src, dest);
    } catch (err) {
        if (err && err.code === 'EXDEV') {
            const stat = fs.statSync(src);
            if (stat.isDirectory()) {
                fs.cpSync(src, dest, { recursive: true, force: true });
                fs.rmSync(src, { recursive: true, force: true });
            } else {
                fs.copyFileSync(src, dest);
                fs.unlinkSync(src);
            }
        } else {
            throw err;
        }
    }
}

function getWindowChromeOptions() {
    if (process.platform === 'darwin') {
        return {
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 14, y: 14 }
        };
    }
    const opts = {
        frame: false,
        titleBarStyle: 'hidden',
        titleBarOverlay: false
    };
    const iconPath = path.join(__dirname, 'build', 'icon.png');
    if (fs.existsSync(iconPath)) {
        opts.icon = iconPath;
    }
    return opts;
}

function resolveUniqueFilePath(dirFullPath, baseName, extWithDot) {
    if (!fs.existsSync(dirFullPath)) {
        fs.mkdirSync(dirFullPath, { recursive: true });
    }
    let candidate = path.join(dirFullPath, `${baseName}${extWithDot}`);
    let counter = 1;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dirFullPath, `${baseName}_${counter}${extWithDot}`);
        counter++;
    }
    return candidate;
}

function getFilesRoot() {
    return path.resolve(APP_ROOT, 'files');
}

/**
 * Strict path containment check using path.relative so `../` traversal and sibling-prefix
 * escapes (e.g. `files_other/`) are reliably rejected on Windows and POSIX.
 */
function isPathInsideDir(rootDir, candidatePath, { allowEqual = true } = {}) {
    if (!rootDir || !candidatePath) return false;
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(candidatePath);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (!rel) return Boolean(allowEqual);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveLocalMediaFullPath(rawPath, { allowExtensionFallback = true } = {}) {
    if (!rawPath) return '';
    const filesRoot = getFilesRoot();
    let clean = String(rawPath).trim();
    const isUri = /^(media|file):\/\//i.test(clean);
    if (isUri) {
        clean = clean.split('?')[0].split('#')[0];
    }
    clean = clean
        .replace(/^media:\/\/+local\/+/i, '')
        .replace(/^media:\/\/+local$/i, '')
        .replace(/^media:\/\/+/, '')
        .replace(/^local\/+/i, '')
        .replace(/^file:\/\/+/, '');
    if (isUri) {
        try { clean = decodeURIComponent(clean); } catch (e) {}
    }
    if (!clean || clean.includes('\0')) return '';
    clean = clean.replace(/\\/g, '/');
    const asarIdx = clean.toLowerCase().indexOf('/app.asar/');
    if (asarIdx !== -1) {
        clean = clean.slice(asarIdx + '/app.asar/'.length);
    }
    clean = clean.replace(/^\/+([a-zA-Z]:\/)/, '$1');
    clean = clean.replace(/^\/+local\/+/i, '');

    let resolved = '';
    const isWinDriveAbs = /^[a-zA-Z]:\//.test(clean);
    const isPosixAbs = process.platform !== 'win32' && clean.startsWith('/') && !clean.toLowerCase().startsWith('/files/');
    if (isWinDriveAbs || isPosixAbs) {
        resolved = path.resolve(clean);
    } else {
        const rel = clean.replace(/^\/+/, '').replace(/^local\/+/i, '');
        resolved = path.resolve(APP_ROOT, rel);
    }

    if (!isPathInsideDir(filesRoot, resolved, { allowEqual: true })) {
        return '';
    }
    if (fs.existsSync(resolved)) return resolved;

    if (!allowExtensionFallback) {
        return resolved;
    }

    const ext = path.extname(resolved).toLowerCase();
    const stem = path.basename(resolved, path.extname(resolved));
    const dir = path.dirname(resolved);
    const findCaseInsensitive = (targetDir, targetStem, allowedExts) => {
        if (process.platform === 'win32') {
            for (const altExt of allowedExts) {
                const candidate = path.join(targetDir, targetStem + altExt);
                if (isPathInsideDir(filesRoot, candidate, { allowEqual: false }) && fs.existsSync(candidate)) {
                    return candidate;
                }
            }
            return '';
        }
        try {
            const entries = fs.readdirSync(targetDir);
            const targetLower = targetStem.toLowerCase();
            for (const altExt of allowedExts) {
                const desired = (targetLower + altExt).toLowerCase();
                const hit = entries.find(name => name.toLowerCase() === desired);
                if (hit) {
                    const candidate = path.join(targetDir, hit);
                    if (isPathInsideDir(filesRoot, candidate, { allowEqual: false })) {
                        return candidate;
                    }
                }
            }
        } catch (_) {}
        return '';
    };

    if (ext === '.webm' || ext === '.mp4') {
        const found = findCaseInsensitive(dir, stem, ['.mp4', '.webm', '.mkv', '.mov', '.avi']);
        if (found) return found;
    } else if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
        const found = findCaseInsensitive(dir, stem, ['.png', '.jpg', '.jpeg', '.webp']);
        if (found) return found;
    }

    return resolved;
}

const gpuCrashTimestamps = [];

function broadcastGpuStatus(payload) {
    const targets = [];
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
        targets.push(mainWindow);
    }
    childWindows.forEach((win) => {
        if (win && !win.isDestroyed() && win.webContents) {
            targets.push(win);
        }
    });
    for (const win of targets) {
        try {
            win.webContents.send('hypnostation-gpu-status', payload);
        } catch (_) {}
    }
}

function attachWebContentsCrashHandlers(win, label = 'main') {
    if (!win || !win.webContents || typeof win.webContents.on !== 'function') return;
    win.webContents.on('render-process-gone', (event, details) => {
        console.error(`HypnoStation: Renderer process gone (${label}):`, details);
        destroyAllActiveMediaStreams();
        if (!win.isDestroyed() && details && details.reason !== 'clean-exit') {
            setTimeout(() => {
                if (!win.isDestroyed()) {
                    try { win.reload(); } catch (_) {}
                }
            }, 500);
        }
    });
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        execFile(resolveBinary('ffmpeg'), args, { maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(stderr || err.message));
            }
            resolve({ stdout, stderr });
        });
    });
}

const MEDIA_CLIP_EXTS = new Set(['.webm', '.mp4', '.mkv', '.mov', '.avi']);
const MEDIA_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg']);
const MEDIA_PICTURE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

function classifyMediaExt(filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (MEDIA_CLIP_EXTS.has(ext)) return 'clip';
    if (MEDIA_AUDIO_EXTS.has(ext)) return 'soundbite';
    if (MEDIA_PICTURE_EXTS.has(ext)) return 'picture';
    return null;
}

const MEDIA_TYPE_DIRS = { clip: 'files/clips', soundbite: 'files/soundbites', picture: 'files/pictures' };

function nextFreeFilePath(dirPath, fileName) {
    const ext = path.extname(fileName);
    const stem = path.basename(fileName, ext);
    let candidate = path.join(dirPath, fileName);
    let n = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dirPath, `${stem} (${n})${ext}`);
        n++;
    }
    return candidate;
}

// Copies files/folders dropped from the OS file manager into files/clips, files/soundbites or
// files/pictures by extension. A dropped folder keeps its name and inner structure as a subfolder.
// Never overwrites: name clashes get " (2)", " (3)"... Returns what was copied and what was skipped.
export async function importExternalMediaFiles(sourcePaths, appRoot, { onProgress } = {}) {
    const filesRoot = path.join(appRoot, 'files');
    const jobs = [];
    const skipped = [];

    const walkDir = async (dirFull, relParts) => {
        let entries = [];
        try {
            entries = await fs.promises.readdir(dirFull, { withFileTypes: true });
        } catch (err) {
            skipped.push({ path: dirFull, reason: 'Could not read folder' });
            return;
        }
        for (const entry of entries) {
            const full = path.join(dirFull, entry.name);
            if (entry.isDirectory()) {
                await walkDir(full, [...relParts, entry.name]);
            } else if (entry.isFile()) {
                const type = classifyMediaExt(entry.name);
                if (type) jobs.push({ src: full, type, relParts });
                else skipped.push({ path: full, reason: 'Unsupported file type' });
            }
        }
    };

    for (const raw of (Array.isArray(sourcePaths) ? sourcePaths : [])) {
        if (!raw || typeof raw !== 'string') continue;
        const src = path.resolve(raw);
        if (isPathInsideDir(filesRoot, src)) {
            skipped.push({ path: src, reason: 'Already in the library' });
            continue;
        }
        let stat;
        try {
            stat = await fs.promises.stat(src);
        } catch (_) {
            skipped.push({ path: src, reason: 'Not found' });
            continue;
        }
        if (stat.isDirectory()) {
            await walkDir(src, [path.basename(src) || 'Imported']);
        } else if (stat.isFile()) {
            const type = classifyMediaExt(src);
            if (type) jobs.push({ src, type, relParts: [] });
            else skipped.push({ path: src, reason: 'Unsupported file type' });
        }
    }

    const imported = [];
    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        const destDir = path.join(appRoot, MEDIA_TYPE_DIRS[job.type], ...job.relParts);
        try {
            if (typeof onProgress === 'function') {
                onProgress({ index: i, total: jobs.length, name: path.basename(job.src) });
            }
            await fs.promises.mkdir(destDir, { recursive: true });
            const dest = nextFreeFilePath(destDir, path.basename(job.src));
            await fs.promises.copyFile(job.src, dest, fs.constants.COPYFILE_EXCL);
            imported.push({ type: job.type, relPath: path.relative(appRoot, dest).replace(/\\/g, '/') });
        } catch (err) {
            skipped.push({ path: job.src, reason: (err && err.message) || 'Copy failed' });
        }
    }
    return { imported, skipped };
}

// Asynchronously scans all media folders on disk and synchronizes SQLite database
async function syncAllMediaAsync() {
    if (!mediaRepo) return null;
    console.log('HypnoStation: Synchronizing media directories with SQLite (async)...');

    const clipExts = MEDIA_CLIP_EXTS;
    const audioExts = MEDIA_AUDIO_EXTS;
    const picExts = MEDIA_PICTURE_EXTS;

    const scanFilesAsync = async (relDir, extSet) => {
        const fullDir = path.join(APP_ROOT, relDir);
        try {
            await fs.promises.mkdir(fullDir, { recursive: true });
        } catch (err) {
            console.warn(`HypnoStation: Could not create media directory ${fullDir}:`, err.message);
            return [];
        }
        const results = [];
        const walk = async (d) => {
            let list = [];
            try {
                list = await fs.promises.readdir(d, { withFileTypes: true });
            } catch (_) {
                return;
            }
            for (const item of list) {
                if (item.name.startsWith('.tmp_') || item.name.startsWith('.hypnostation_transcode_')) continue;
                const itemPath = path.join(d, item.name);
                if (item.isDirectory()) {
                    await walk(itemPath);
                } else if (item.isFile()) {
                    const ext = path.extname(item.name).toLowerCase();
                    if (extSet.has(ext)) {
                        results.push(path.relative(APP_ROOT, itemPath).replace(/\\/g, '/'));
                    }
                }
            }
        };
        await walk(fullDir);
        return results;
    };

    try {
        await fs.promises.mkdir(path.join(APP_ROOT, 'files/thumbs'), { recursive: true });
    } catch (_) {}

    const [clips, sounds, pictures] = await Promise.all([
        scanFilesAsync('files/clips', clipExts),
        scanFilesAsync('files/soundbites', audioExts),
        scanFilesAsync('files/pictures', picExts)
    ]);

    const resClips = mediaRepo.syncFiles('clip', clips);
    const resSounds = mediaRepo.syncFiles('soundbite', sounds);
    const resPics = mediaRepo.syncFiles('picture', pictures);
    try {
        if (typeof mediaRepo.syncFileCountHistory === 'function') {
            await mediaRepo.syncFileCountHistory(APP_ROOT);
        }
    } catch (_) {}

    console.log(`HypnoStation: Sync complete - Clips: ${resClips.total} (+${resClips.added}), Soundbites: ${resSounds.total}, Pictures: ${resPics.total}`);
    return { clips, sounds, pictures };
}

function toggleWindowFullscreen(win) {
    const targetWin = win || mainWindow;
    if (!targetWin || targetWin.isDestroyed()) return false;
    const now = Date.now();
    if (targetWin._lastFsToggleAt && (now - targetWin._lastFsToggleAt) < 200) {
        return Boolean(targetWin._isEffectiveFullScreen !== undefined ? targetWin._isEffectiveFullScreen : targetWin.isFullScreen());
    }
    targetWin._lastFsToggleAt = now;

    const currentFs = Boolean(targetWin._isEffectiveFullScreen !== undefined ? targetWin._isEffectiveFullScreen : targetWin.isFullScreen());
    const nextFs = !currentFs;
    targetWin._isEffectiveFullScreen = nextFs;

    try {
        if (typeof targetWin.setFullScreenable === 'function') {
            targetWin.setFullScreenable(true);
        }
    } catch (_) {}

    if (nextFs) {
        targetWin._wasMaximizedBeforeFs = targetWin.isMaximized();
        if (process.platform === 'win32' && targetWin._wasMaximizedBeforeFs) {
            try { targetWin.unmaximize(); } catch (_) {}
        }
        targetWin.setFullScreen(true);
    } else {
        targetWin.setFullScreen(false);
        if (process.platform === 'win32' && targetWin._wasMaximizedBeforeFs) {
            targetWin._wasMaximizedBeforeFs = false;
            setTimeout(() => {
                if (!targetWin.isDestroyed()) {
                    try { targetWin.maximize(); } catch (_) {}
                }
            }, 30);
        }
    }

    if (!targetWin.isDestroyed() && targetWin.webContents) {
        targetWin.webContents.send('hypnostation-window-state', {
            isFullScreen: nextFs,
            isMaximized: targetWin.isMaximized()
        });
    }
    return nextFs;
}

function attachWindowShortcuts(win) {
    if (!win || !win.webContents) return;
    let menuBarVisible = false;

    win.webContents.on('before-input-event', (event, input) => {
        // Hardware E-Stop: immediately disarm FOC-Stim in main process and let renderer handlers run too
        if (input.key === 'F12' && input.type === 'keyDown' && !input.isAutoRepeat) {
            try { focStimTcpBridge.sendEmergencyDisarm(); } catch (_) {}
            return;
        }
        // DevTools shortcut (platform-aware, never steals F12)
        const isDevToolsChord = (process.platform === 'darwin'
            ? (input.meta && input.alt)
            : (input.control && input.shift)) && input.key.toLowerCase() === 'i';
        if (input.type === 'keyDown' && !input.isAutoRepeat && isDevToolsChord) {
            win.webContents.toggleDevTools();
            event.preventDefault();
            return;
        }
        // Fullscreen toggle (F11 everywhere, Cmd+Ctrl+F on macOS)
        const isMacFsChord = process.platform === 'darwin' && input.meta && input.control && input.key.toLowerCase() === 'f';
        if ((input.key === 'F11' || isMacFsChord) && input.type === 'keyDown' && !input.isAutoRepeat) {
            toggleWindowFullscreen(win);
            event.preventDefault();
            return;
        }
        if (process.platform !== 'darwin' && win === mainWindow && input.key === 'Alt' && input.type === 'keyUp') {
            menuBarVisible = !menuBarVisible;
            win.setMenuBarVisibility(menuBarVisible);
            if (!win.isDestroyed()) {
                win.webContents.send('hypnostation-menubar-toggled', { visible: menuBarVisible });
            }
            event.preventDefault();
        }
        if (process.platform !== 'darwin' && win === mainWindow && input.key === 'Escape' && menuBarVisible) {
            menuBarVisible = false;
            win.setMenuBarVisibility(false);
            if (!win.isDestroyed()) {
                win.webContents.send('hypnostation-menubar-toggled', { visible: false });
            }
        }
    });

    win.on('enter-full-screen', () => {
        win._isEffectiveFullScreen = true;
        if (!win.isDestroyed()) {
            win.webContents.send('hypnostation-window-state', { isFullScreen: true, isMaximized: win.isMaximized() });
        }
    });

    win.on('leave-full-screen', () => {
        win._isEffectiveFullScreen = false;
        if (!win.isDestroyed()) {
            win.webContents.send('hypnostation-window-state', { isFullScreen: false, isMaximized: win.isMaximized() });
        }
    });

    let boundsChangeTimer = null;
    const notifyBoundsChanged = () => {
        if (boundsChangeTimer) clearTimeout(boundsChangeTimer);
        boundsChangeTimer = setTimeout(() => {
            boundsChangeTimer = null;
            if (!win.isDestroyed() && win.webContents) {
                win.webContents.send('hypnostation-window-state', {
                    isFullScreen: Boolean(win._isEffectiveFullScreen !== undefined ? win._isEffectiveFullScreen : win.isFullScreen()),
                    isMaximized: win.isMaximized()
                });
            }
        }, 80);
    };
    win.on('resize', notifyBoundsChanged);
    win.on('move', notifyBoundsChanged);
}

try {
    if (app && app.commandLine) {
        app.commandLine.appendSwitch('enable-web-bluetooth');
        app.commandLine.appendSwitch('enable-features', 'WebBluetooth');
        // Prevent Windows / Chromium EcoQoS or occlusion throttling from starving the FOC-Stim watchdog stream
        app.commandLine.appendSwitch('disable-background-timer-throttling');
        app.commandLine.appendSwitch('disable-renderer-backgrounding');
        app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
        // Do NOT pass --enable-experimental-web-platform-features: it enables unfinished
        // Chromium Blink/GPU/HDR features (including automatic HDR gain-map promotion) that
        // destabilize multi-cell hardware decoding and trigger Dolby Vision resets on Windows TVs.
        if (process.platform === 'win32' && process.env.HYPNOSTATION_DISABLE_GPU_TWEAKS !== '1') {
            // Lock fullscreen DXGI swap chains to sRGB so rotating wide-gamut / HDR-gain-map
            // photos never toggle 8-bit SDR <-> FP16 HDR (which forces TV Dolby Vision re-handshakes).
            app.commandLine.appendSwitch('force-color-profile', 'srgb');
            // Disable DirectComposition hardware video/letterbox MPO overlays which thrash limited
            // GPU overlay planes in multi-cell fullscreen layouts and trigger Dolby Vision resets / TDRs.
            app.commandLine.appendSwitch('disable-direct-composition-video-overlays');
            app.commandLine.appendSwitch(
                'disable-features',
                'DirectCompositionVideoOverlays,DirectCompositionLetterboxVideoOptimization,HardwareMediaKeyHandling'
            );
        }
    }
} catch (cmdErr) {
    void cmdErr;
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        minWidth: 400,
        minHeight: 56,
        ...getWindowChromeOptions(),
        fullscreenable: true,
        backgroundColor: '#080808',
        autoHideMenuBar: true,
        title: 'HypnoStation',
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            enableBlinkFeatures: 'WebBluetooth',
            // FOC-Stim ESP watchdog latches disarmed after 220 ms without a frame: never throttle timers
            backgroundThrottling: false
        }
    });

    let bleSelectTimeout = null;
    if (mainWindow.webContents && typeof mainWindow.webContents.on === 'function') {
        let latestBleCallback = null;
        let latestBleDeviceList = [];

        mainWindow.webContents.on('select-bluetooth-device', (event, deviceList, callback) => {
            event.preventDefault();
            latestBleCallback = callback;
            latestBleDeviceList = Array.isArray(deviceList) ? deviceList : [];

            const coyoteDevice = latestBleDeviceList.find(d => {
                const name = String((d && d.deviceName) || '').toUpperCase();
                return name.includes('47L') || name.includes('DG-LAB') || name.includes('DGLAB') || name.includes('COYOTE');
            });

            if (coyoteDevice && coyoteDevice.deviceId) {
                if (bleSelectTimeout) {
                    clearTimeout(bleSelectTimeout);
                    bleSelectTimeout = null;
                }
                latestBleCallback = null;
                callback(coyoteDevice.deviceId);
                return;
            }

            if (!bleSelectTimeout) {
                bleSelectTimeout = setTimeout(() => {
                    bleSelectTimeout = null;
                    if (typeof latestBleCallback === 'function') {
                        const cb = latestBleCallback;
                        latestBleCallback = null;
                        const fallback = latestBleDeviceList.find(d => {
                            const name = String((d && d.deviceName) || '').toUpperCase();
                            return name.includes('47L121000') || name.includes('47L120100') || name.includes('DG-LAB') || name.includes('DGLAB') || name.includes('COYOTE') || name.includes('47L');
                        });
                        cb(fallback && fallback.deviceId ? fallback.deviceId : '');
                    }
                }, 7500);
            }
        });
    }

    mainWindow.loadFile(path.join(__dirname, 'index.html'));

    mainWindow.setAutoHideMenuBar(true);
    mainWindow.setMenuBarVisibility(false);

    attachWindowShortcuts(mainWindow);
    attachWebContentsCrashHandlers(mainWindow, 'main');

    mainWindow.on('maximize', () => {
        if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send('hypnostation-window-state', { isMaximized: true, isFullScreen: mainWindow.isFullScreen() });
        }
    });

    mainWindow.on('unmaximize', () => {
        if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send('hypnostation-window-state', { isMaximized: false, isFullScreen: mainWindow.isFullScreen() });
        }
    });

    if (mainWindow.webContents && typeof mainWindow.webContents.on === 'function') {
        mainWindow.webContents.on('render-process-gone', () => {
            try { focStimTcpBridge.sendEmergencyDisarm(); } catch (_) {}
        });
    }

    mainWindow.on('closed', () => {
        if (bleSelectTimeout) {
            clearTimeout(bleSelectTimeout);
            bleSelectTimeout = null;
        }
        isCollapsed = false;
        preCollapseBounds = null;
        closeFocStimTcpSocket(true, 'window_closed');
        stopAllKeepAwakeBlockers();
        childWindows.forEach(win => {
            try { win.close(); } catch(e) {}
        });
        childWindows.clear();
        mainWindow = null;
    });
}

function updatePlaylistsOnFileChange(oldRelPath, newRelPath = null, isFolder = false) {
    if (!mediaRepo || !oldRelPath) return;
    const normOld = mediaRepo.normalizePath(oldRelPath).replace(/\/+$/, '');
    const normNew = newRelPath ? mediaRepo.normalizePath(newRelPath).replace(/\/+$/, '') : null;
    const oldPrefix = normOld + '/';
    const replaceInArray = (arr) => {
        if (!Array.isArray(arr)) return { changed: false, list: [] };
        let changed = false;
        const out = [];
        for (const item of arr) {
            const normItem = mediaRepo.normalizePath(item);
            if (normItem === normOld) {
                changed = true;
                if (normNew && !out.includes(normNew)) out.push(normNew);
            } else if (isFolder && normItem.startsWith(oldPrefix)) {
                changed = true;
                if (normNew) {
                    const updated = normNew + '/' + normItem.slice(oldPrefix.length);
                    if (!out.includes(updated)) out.push(updated);
                }
            } else {
                out.push(item);
            }
        }
        return { changed, list: out };
    };
    try {
        const vpls = mediaRepo.getVideoPlaylists() || [];
        let vChanged = false;
        for (const pl of vpls) {
            if (Array.isArray(pl.videos)) {
                const r = replaceInArray(pl.videos);
                if (r.changed) { pl.videos = r.list; vChanged = true; }
            }
        }
        if (vChanged) mediaRepo.saveVideoPlaylists(vpls);
    } catch (_) {}
    try {
        const ipls = mediaRepo.getImagePlaylists() || [];
        let iChanged = false;
        for (const pl of ipls) {
            if (Array.isArray(pl.images)) {
                const r = replaceInArray(pl.images);
                if (r.changed) { pl.images = r.list; iChanged = true; }
            }
        }
        if (iChanged) mediaRepo.saveImagePlaylists(ipls);
    } catch (_) {}
    try {
        const apls = mediaRepo.getAudioPlaylists() || [];
        let aChanged = false;
        for (const pl of apls) {
            if (Array.isArray(pl.sounds)) {
                const r = replaceInArray(pl.sounds);
                if (r.changed) { pl.sounds = r.list; aChanged = true; }
            }
        }
        if (aChanged) mediaRepo.saveAudioPlaylists(apls);
    } catch (_) {}
}

/**
 * High-quality video/audio encoding parameter builder for ffmpeg clip cuts and group recombination.
 * Uses visually transparent CRF 17 (H.264 High Profile) / CRF 18 (VP9) and 256kbps AAC / 192kbps Opus
 * while preserving the source sample rate and ensuring uniform stream parameters for lossless concat.
 */
function buildHighQualityVideoEncodeArgs(ext = '.mp4', isAudioOnly = false) {
    const cleanExt = String(ext || '.mp4').toLowerCase();
    if (isAudioOnly) {
        if (cleanExt === '.mp3') {
            return ['-vn', '-c:a', 'libmp3lame', '-q:a', '0'];
        }
        if (cleanExt === '.wav') {
            return ['-vn', '-c:a', 'pcm_s16le'];
        }
        return ['-vn', '-c:a', 'aac', '-b:a', '256k'];
    }
    if (cleanExt === '.webm') {
        return [
            '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
            '-c:v', 'libvpx-vp9',
            '-crf', '18',
            '-b:v', '0',
            '-row-mt', '1',
            '-deadline', 'good',
            '-cpu-used', '2',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'libopus',
            '-b:a', '192k',
            '-avoid_negative_ts', 'make_zero'
        ];
    }
    return [
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '17',
        '-profile:v', 'high',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '256k',
        '-movflags', '+faststart',
        '-avoid_negative_ts', 'make_zero'
    ];
}

export async function cutAndRecombineClipsFromVideo({
    sourceVideoPath,
    baseTargetDir,
    sourceBaseName,
    ext = ".mp4",
    isAudioOnly = false,
    validClips = [],
    recombineGroups = true,
    keepIndividualGroupedClips = false,
    onProgress = null
}) {
    const cutResults = []; // { clipSpec, fullPath, relPath, group }
    const savedFiles = [];
    const combinedFiles = [];

    // Pre-scan groups to identify multi-clip combine groups and the first clip's output name for each group
    const groupCounts = new Map();
    const groupFirstClipName = new Map();
    const groupPartIndex = new Map();

    for (let i = 0; i < validClips.length; i++) {
        const c = validClips[i];
        const grp = String(c.group || "").trim();
        if (grp) {
            groupCounts.set(grp, (groupCounts.get(grp) || 0) + 1);
            if (!groupFirstClipName.has(grp)) {
                const firstBase = sanitizeFileBaseName(
                    c.name || `${sourceBaseName}_clip_${c.index || (i + 1)}`,
                    `${sourceBaseName}_clip_${c.index || (i + 1)}`
                );
                groupFirstClipName.set(grp, firstBase);
            }
        }
    }

    for (let i = 0; i < validClips.length; i++) {
        const clipSpec = validClips[i];
        const grp = String(clipSpec.group || "").trim();
        const isMultiGroupRecombine = Boolean(recombineGroups !== false && grp && (groupCounts.get(grp) || 0) >= 2);

        let targetClipPath = "";
        if (isMultiGroupRecombine && !keepIndividualGroupedClips) {
            // Save temporary sub-clip with a hidden .tmp_subclip_ prefix so the recombined file
            // can claim the exact first-clip filename without a _1 collision suffix.
            const tmpBase = `.tmp_subclip_${Date.now()}_${i + 1}_${Math.random().toString(36).slice(2, 6)}`;
            targetClipPath = path.join(baseTargetDir, `${tmpBase}${ext}`);
        } else if (isMultiGroupRecombine && keepIndividualGroupedClips) {
            const partNum = (groupPartIndex.get(grp) || 0) + 1;
            groupPartIndex.set(grp, partNum);
            const firstBase = groupFirstClipName.get(grp) || `${sourceBaseName}_clip_${clipSpec.index}`;
            targetClipPath = resolveUniqueFilePath(baseTargetDir, `${firstBase}_part_${partNum}`, ext);
        } else {
            const fallbackBase = grp && groupFirstClipName.has(grp)
                ? groupFirstClipName.get(grp)
                : `${sourceBaseName}_clip_${clipSpec.index}`;
            const clipBase = sanitizeFileBaseName(clipSpec.name || fallbackBase, fallbackBase);
            targetClipPath = resolveUniqueFilePath(baseTargetDir, clipBase, ext);
        }

        const ffArgs = ["-y", "-ss", formatSecondsToTimestamp(clipSpec.startSec), "-i", sourceVideoPath];
        if (clipSpec.endSec !== null) {
            ffArgs.push("-t", String(Math.max(0.1, clipSpec.endSec - clipSpec.startSec)));
        }
        ffArgs.push(...buildHighQualityVideoEncodeArgs(ext, isAudioOnly));
        ffArgs.push("-hide_banner", "-loglevel", "error", targetClipPath);

        try {
            await runFfmpeg(ffArgs);
        } catch (reencodeErr) {
            const copyArgs = ["-y", "-ss", formatSecondsToTimestamp(clipSpec.startSec)];
            if (clipSpec.endSec !== null) {
                copyArgs.push("-to", formatSecondsToTimestamp(clipSpec.endSec));
            }
            copyArgs.push("-i", sourceVideoPath, "-c", "copy", "-avoid_negative_ts", "make_zero", "-hide_banner", "-loglevel", "error", targetClipPath);
            await runFfmpeg(copyArgs);
        }

        if (fs.existsSync(targetClipPath)) {
            const relClip = path.relative(APP_ROOT, targetClipPath).replace(/\\/g, "/");
            cutResults.push({
                clipSpec,
                fullPath: targetClipPath,
                relPath: relClip,
                group: grp
            });
            if (typeof onProgress === "function") {
                onProgress({
                    step: "cut",
                    index: i + 1,
                    total: validClips.length,
                    fileName: path.basename(targetClipPath)
                });
            }
        }
    }

    // Group clips by non-empty group name for recombination
    const groupsMap = new Map();
    if (recombineGroups !== false) {
        for (const item of cutResults) {
            if (item.group) {
                if (!groupsMap.has(item.group)) {
                    groupsMap.set(item.group, []);
                }
                groupsMap.get(item.group).push(item);
            }
        }
    }

    const removedIndividualPaths = new Set();

    for (const [groupName, groupItems] of groupsMap.entries()) {
        if (groupItems.length < 2) continue;

        // Output file of recombined clips uses the name of the first clip in the combine group
        const firstItem = groupItems[0];
        const firstSpec = firstItem.clipSpec || {};
        const combinedBase = groupFirstClipName.get(groupName) || sanitizeFileBaseName(
            firstSpec.name || `${sourceBaseName}_clip_${firstSpec.index || 1}`,
            `${sourceBaseName}_clip_1`
        );
        const targetCombinedPath = resolveUniqueFilePath(baseTargetDir, combinedBase, ext);
        const concatListPath = path.join(baseTargetDir, `.tmp_concat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.txt`);

        try {
            const concatLines = groupItems.map(g => {
                const escaped = g.fullPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
                return `file '${escaped}'`;
            }).join("\n");
            fs.writeFileSync(concatListPath, concatLines, "utf8");

            try {
                const copyConcatArgs = [
                    "-y",
                    "-f", "concat",
                    "-safe", "0",
                    "-i", concatListPath,
                    "-c", "copy"
                ];
                if (String(ext).toLowerCase() === '.mp4') {
                    copyConcatArgs.push("-movflags", "+faststart");
                }
                copyConcatArgs.push("-hide_banner", "-loglevel", "error", targetCombinedPath);
                await runFfmpeg(copyConcatArgs);
            } catch (concatCopyErr) {
                const fallbackConcatArgs = [
                    "-y",
                    "-f", "concat",
                    "-safe", "0",
                    "-i", concatListPath,
                    ...buildHighQualityVideoEncodeArgs(ext, isAudioOnly),
                    "-hide_banner",
                    "-loglevel", "error",
                    targetCombinedPath
                ];
                await runFfmpeg(fallbackConcatArgs);
            }
        } finally {
            try { if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath); } catch (_) {}
        }

        if (fs.existsSync(targetCombinedPath) && fs.statSync(targetCombinedPath).size > 0) {
            const relCombined = path.relative(APP_ROOT, targetCombinedPath).replace(/\\/g, "/");
            combinedFiles.push(relCombined);
            if (!isAudioOnly && thumbService) {
                const thumbOut = thumbService.getThumbPath(targetCombinedPath, path.join(APP_ROOT, "files/thumbs"), APP_ROOT);
                await thumbService.generateThumbnail(targetCombinedPath, thumbOut).catch(() => {});
            }
            if (typeof onProgress === "function") {
                onProgress({
                    step: "combine",
                    groupName,
                    count: groupItems.length,
                    fileName: path.basename(targetCombinedPath)
                });
            }
            if (!keepIndividualGroupedClips) {
                for (const g of groupItems) {
                    removedIndividualPaths.add(g.fullPath);
                    try { if (fs.existsSync(g.fullPath)) fs.unlinkSync(g.fullPath); } catch (_) {}
                }
            }
        }
    }

    // Generate thumbnails and collect remaining individual cut clips
    for (const item of cutResults) {
        if (removedIndividualPaths.has(item.fullPath)) continue;
        if (fs.existsSync(item.fullPath)) {
            savedFiles.push(item.relPath);
            if (!isAudioOnly && thumbService) {
                const thumbOut = thumbService.getThumbPath(item.fullPath, path.join(APP_ROOT, "files/thumbs"), APP_ROOT);
                await thumbService.generateThumbnail(item.fullPath, thumbOut).catch(() => {});
            }
        }
    }

    // Append combined group files so both ungrouped (or kept individual) and combined files are returned
    for (const cf of combinedFiles) {
        if (!savedFiles.includes(cf)) {
            savedFiles.push(cf);
        }
    }

    return { savedFiles, combinedFiles };
}

function sendDownloadProgress(payload, targetSender = null) {
    if (targetSender && !targetSender.isDestroyed()) {
        try { targetSender.send('downloader:progress', payload); } catch (_) {}
    }
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents !== targetSender) {
        try { mainWindow.webContents.send('downloader:progress', payload); } catch (_) {}
    }
}

function registerIpcHandlers() {
    // Media & Tag Query Handlers
    ipcMain.handle('media:getItemsByType', (event, mediaType) => {
        return mediaRepo.getItemsByType(mediaType);
    });

    ipcMain.handle('media:getTags', (event, filePath) => {
        return mediaRepo.getTags(filePath);
    });

    ipcMain.handle('media:setTag', (event, filePath, tag) => {
        return mediaRepo.setTag(filePath, tag);
    });

    ipcMain.handle('media:removeTag', (event, filePath, tag) => {
        return mediaRepo.removeTag(filePath, tag);
    });

    ipcMain.handle('media:fetchByTags', (event, tags, matchAll) => {
        return mediaRepo.fetchByTags(tags, matchAll);
    });

    ipcMain.handle('media:getAllTags', () => {
        return mediaRepo.getAllTags();
    });

    ipcMain.handle('media:getAllMediaTagsMap', (event, mediaType) => {
        return mediaRepo.getAllMediaTagsMap(mediaType);
    });

    ipcMain.handle('media:incrementViewCount', (event, filePath, delta = 1) => {
        return mediaRepo.incrementViewCount(filePath, delta);
    });

    ipcMain.handle('media:getViewCount', (event, filePath) => {
        return mediaRepo.getViewCount(filePath);
    });

    ipcMain.handle('media:getAllViewCounts', () => {
        return mediaRepo.getAllViewCounts();
    });

    ipcMain.handle('media:getAllDurations', () => {
        return mediaRepo.getAllDurations();
    });

    ipcMain.handle('media:setDuration', (event, filePath, durationSec) => {
        return mediaRepo.setDuration(filePath, durationSec);
    });

    ipcMain.handle('media:getLastPosition', (event, filePath) => {
        return mediaRepo.getLastPosition(filePath);
    });

    ipcMain.handle('media:setLastPosition', (event, filePath, positionSec) => {
        return mediaRepo.setLastPosition(filePath, positionSec);
    });

    ipcMain.handle('media:searchMedia', (event, query, mode) => {
        return mediaRepo.searchMedia(query, mode);
    });

    ipcMain.handle('media:incrementListenCount', (event, filePath) => {
        return mediaRepo.incrementListenCount(filePath);
    });

    ipcMain.handle('media:getListenCount', (event, filePath) => {
        return mediaRepo.getListenCount(filePath);
    });

    ipcMain.handle('media:getAllListenCounts', () => {
        return mediaRepo.getAllListenCounts();
    });

    ipcMain.handle('media:getAudioPlaylists', () => {
        return mediaRepo.getAudioPlaylists();
    });

    ipcMain.handle('media:saveAudioPlaylists', (event, playlists) => {
        return mediaRepo.saveAudioPlaylists(playlists);
    });

    ipcMain.handle('media:getVideoPlaylists', () => {
        return mediaRepo.getVideoPlaylists();
    });

    ipcMain.handle('media:saveVideoPlaylists', (event, playlists) => {
        return mediaRepo.saveVideoPlaylists(playlists);
    });

    ipcMain.handle('media:getImagePlaylists', () => {
        return mediaRepo.getImagePlaylists();
    });

    ipcMain.handle('media:saveImagePlaylists', (event, playlists) => {
        return mediaRepo.saveImagePlaylists(playlists);
    });

    // File & Folder Operations
    ipcMain.handle('media:buildPage', (event, dirPath) => {
        return mediaRepo.buildPage(dirPath, APP_ROOT);
    });

    ipcMain.handle('media:createFolder', async (event, parentDir = 'files/clips', folderName = '') => {
        const cleanParent = String(parentDir || 'files/clips').trim().replace(/\\/g, '/').replace(/^[\/]+|[\/]+$/g, '');
        const cleanName = sanitizeFileBaseName(folderName, '');
        if (!cleanName) {
            return { success: false, error: 'Please enter a valid folder name.' };
        }
        const fullParent = path.resolve(APP_ROOT, cleanParent.startsWith('files/') ? cleanParent : ('files/clips/' + cleanParent));
        const filesRoot = getFilesRoot();
        if (!isPathInsideDir(filesRoot, fullParent, { allowEqual: true })) {
            return { success: false, error: 'Folders must be created inside the files/ directory.' };
        }
        const fullNewFolder = path.resolve(fullParent, cleanName);
        if (!isPathInsideDir(filesRoot, fullNewFolder, { allowEqual: false })) {
            return { success: false, error: 'Invalid folder destination outside files/ directory.' };
        }
        try {
            if (!fs.existsSync(fullNewFolder)) {
                fs.mkdirSync(fullNewFolder, { recursive: true });
            }
            const relFolder = path.relative(APP_ROOT, fullNewFolder).replace(/\\/g, '/');
            return {
                success: true,
                folderPath: relFolder,
                folderName: cleanName
            };
        } catch (err) {
            return { success: false, error: `Failed to create folder: ${err.message}` };
        }
    });

    ipcMain.handle('media:renameItem', async (event, oldPath, newNameOrPath) => {
        if (!oldPath || !newNameOrPath) {
            return { success: false, error: 'Please provide both current path and new name.' };
        }
        const filesRoot = getFilesRoot();
        const fullOld = resolveLocalMediaFullPath(oldPath, { allowExtensionFallback: false });
        if (!fullOld || !isPathInsideDir(filesRoot, fullOld, { allowEqual: false })) {
            return { success: false, error: 'Source path must be strictly inside the files/ directory.' };
        }
        if (!fs.existsSync(fullOld)) {
            return { success: false, error: 'Source file not found' };
        }
        const isDir = Boolean(fs.statSync(fullOld).isDirectory());
        const oldRel = path.relative(APP_ROOT, fullOld).replace(/\\/g, '/');
        const oldDir = path.dirname(fullOld);
        const oldExt = isDir ? '' : path.extname(fullOld);

        let fullNew = '';
        const rawNew = String(newNameOrPath).trim();
        if (!rawNew.includes('/') && !rawNew.includes('\\')) {
            if (isDir) {
                const cleanFolder = sanitizeFileBaseName(rawNew, 'renamed_folder');
                fullNew = path.join(oldDir, cleanFolder);
            } else {
                const hasKnownExt = KNOWN_MEDIA_EXT_RE.test(rawNew);
                const providedExt = hasKnownExt ? path.extname(rawNew) : '';
                const finalExt = providedExt || oldExt;
                const cleanBase = sanitizeFileBaseName(providedExt ? rawNew.slice(0, -providedExt.length) : rawNew, 'renamed_media');
                fullNew = path.join(oldDir, cleanBase + finalExt);
            }
        } else {
            const relClean = rawNew.replace(/^[\/\\]+/, '');
            const candidate = path.resolve(APP_ROOT, relClean);
            if (isDir) {
                fullNew = candidate;
            } else {
                const hasKnownExt = KNOWN_MEDIA_EXT_RE.test(path.basename(candidate));
                fullNew = hasKnownExt ? candidate : (candidate + oldExt);
            }
        }

        if (!isPathInsideDir(filesRoot, fullNew, { allowEqual: false })) {
            return { success: false, error: 'Destination path must be strictly inside the files/ directory.' };
        }

        const isCaseOnlyRename = fullOld.toLowerCase() === fullNew.toLowerCase();
        if (fullOld !== fullNew) {
            const parentDir = path.dirname(fullNew);
            if (!fs.existsSync(parentDir)) {
                fs.mkdirSync(parentDir, { recursive: true });
            }
            if (!isCaseOnlyRename && fs.existsSync(fullNew)) {
                return { success: false, error: `An item named "${path.basename(fullNew)}" already exists in this folder.` };
            }
            try {
                if (isCaseOnlyRename) {
                    const tmpPath = path.join(parentDir, `.hypnostation_case_tmp_${process.pid}_${Date.now()}${oldExt}`);
                    fs.renameSync(fullOld, tmpPath);
                    fs.renameSync(tmpPath, fullNew);
                } else {
                    moveSyncCrossDevice(fullOld, fullNew);
                }
            } catch (err) {
                return { success: false, error: `Rename failed: ${err.message}` };
            }
            if (!isDir && thumbService) {
                try {
                    const thumbsDir = path.join(APP_ROOT, 'files/thumbs');
                    const oldThumb = thumbService.getThumbPath(fullOld, thumbsDir, APP_ROOT);
                    const newThumb = thumbService.getThumbPath(fullNew, thumbsDir, APP_ROOT);
                    if (oldThumb !== newThumb && fs.existsSync(oldThumb) && !fs.existsSync(newThumb)) {
                        fs.copyFileSync(oldThumb, newThumb);
                    }
                } catch (_) {}
            }
        }

        const newRel = path.relative(APP_ROOT, fullNew).replace(/\\/g, '/');
        if (isDir) {
            mediaRepo.renameFolderPrefix(oldRel, newRel);
            updatePlaylistsOnFileChange(oldRel, newRel, true);
        } else {
            if (!mediaRepo.renameItem(oldRel, newRel)) {
                mediaRepo.upsertItem(newRel);
            }
            updatePlaylistsOnFileChange(oldRel, newRel, false);
        }
        return {
            success: true,
            isDirectory: isDir,
            oldPath: oldRel,
            newPath: newRel,
            fileName: path.basename(fullNew)
        };
    });

    ipcMain.handle('media:moveItem', async (event, filePath, targetDir) => {
        if (!filePath || !targetDir) {
            return { success: false, error: 'Please provide both source item and target folder.' };
        }
        const filesRoot = getFilesRoot();
        const fullOld = resolveLocalMediaFullPath(filePath, { allowExtensionFallback: false });
        if (!fullOld || !isPathInsideDir(filesRoot, fullOld, { allowEqual: false })) {
            return { success: false, error: 'Source path must be strictly inside the files/ directory.' };
        }
        if (!fs.existsSync(fullOld)) {
            return { success: false, error: 'Source file not found' };
        }
        const isDir = Boolean(fs.statSync(fullOld).isDirectory());
        const oldRel = path.relative(APP_ROOT, fullOld).replace(/\\/g, '/');

        let cleanTargetDir = String(targetDir).trim().replace(/\\/g, '/').replace(/^[\/]+|[\/]+$/g, '');
        let rootPrefix = 'files/clips';
        if (oldRel.startsWith('files/pictures')) rootPrefix = 'files/pictures';
        else if (oldRel.startsWith('files/soundbites')) rootPrefix = 'files/soundbites';

        if (!cleanTargetDir.startsWith('files/')) {
            cleanTargetDir = cleanTargetDir === 'files' ? rootPrefix : `${rootPrefix}/${cleanTargetDir}`;
        }

        const fullTargetDir = path.resolve(APP_ROOT, cleanTargetDir);
        if (!isPathInsideDir(filesRoot, fullTargetDir, { allowEqual: true })) {
            return { success: false, error: 'Destination folder must be inside the files/ directory.' };
        }
        if (isDir) {
            const resolvedOld = path.resolve(fullOld);
            if (isPathInsideDir(resolvedOld, fullTargetDir, { allowEqual: true })) {
                return { success: false, error: 'Cannot move a folder into itself.' };
            }
        }
        if (!fs.existsSync(fullTargetDir)) {
            fs.mkdirSync(fullTargetDir, { recursive: true });
        }

        const fileName = path.basename(fullOld);
        const ext = isDir ? '' : path.extname(fileName);
        const base = isDir ? fileName : path.basename(fileName, ext);
        let fullNew = path.join(fullTargetDir, fileName);

        if (path.resolve(fullOld) === path.resolve(fullNew)) {
            return { success: true, isDirectory: isDir, oldPath: oldRel, newPath: oldRel, fileName };
        }

        if (fs.existsSync(fullNew)) {
            fullNew = resolveUniqueFilePath(fullTargetDir, base, ext);
        }

        if (!isPathInsideDir(filesRoot, fullNew, { allowEqual: false })) {
            return { success: false, error: 'Destination path must be strictly inside the files/ directory.' };
        }

        try {
            moveSyncCrossDevice(fullOld, fullNew);
        } catch (err) {
            return { success: false, error: `Move failed: ${err.message}` };
        }
        if (!isDir && thumbService) {
            try {
                const thumbsDir = path.join(APP_ROOT, 'files/thumbs');
                const oldThumb = thumbService.getThumbPath(fullOld, thumbsDir, APP_ROOT);
                const newThumb = thumbService.getThumbPath(fullNew, thumbsDir, APP_ROOT);
                if (oldThumb !== newThumb && fs.existsSync(oldThumb) && !fs.existsSync(newThumb)) {
                    fs.copyFileSync(oldThumb, newThumb);
                }
            } catch (_) {}
        }

        const newRel = path.relative(APP_ROOT, fullNew).replace(/\\/g, '/');
        if (isDir) {
            mediaRepo.renameFolderPrefix(oldRel, newRel);
            updatePlaylistsOnFileChange(oldRel, newRel, true);
        } else {
            if (!mediaRepo.renameItem(oldRel, newRel)) {
                mediaRepo.upsertItem(newRel);
            }
            updatePlaylistsOnFileChange(oldRel, newRel, false);
        }
        return {
            success: true,
            isDirectory: isDir,
            oldPath: oldRel,
            newPath: newRel,
            targetDir: cleanTargetDir,
            fileName: path.basename(fullNew)
        };
    });

    ipcMain.handle('media:listFolders', (event, baseDir = 'files/clips', directOnly = true) => {
        const cleanBase = String(baseDir || 'files/clips').trim().replace(/\\/g, '/').replace(/^[\/]+|[\/]+$/g, '');
        const fullBase = path.resolve(APP_ROOT, cleanBase);
        const filesRoot = getFilesRoot();
        const results = [];
        if (!isPathInsideDir(filesRoot, fullBase, { allowEqual: true }) || !fs.existsSync(fullBase)) return results;
        const walk = (dir) => {
            try {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isDirectory() && !entry.name.startsWith('.')) {
                        const subFull = path.join(dir, entry.name);
                        const rel = path.relative(APP_ROOT, subFull).replace(/\\/g, '/');
                        results.push(rel);
                        if (!directOnly) walk(subFull);
                    }
                }
            } catch (_) {}
        };
        walk(fullBase);
        return results;
    });

    ipcMain.handle('media:deleteItem', (event, filePath) => {
        if (!filePath) return { success: false, error: 'No file or folder path specified.' };
        const filesRoot = getFilesRoot();
        const full = resolveLocalMediaFullPath(filePath, { allowExtensionFallback: false });
        if (!full || !isPathInsideDir(filesRoot, full, { allowEqual: false })) {
            return { success: false, error: 'Delete path must be strictly inside the files/ directory.' };
        }
        const isDir = Boolean(fs.existsSync(full) && fs.statSync(full).isDirectory());
        const rel = fs.existsSync(full)
            ? path.relative(APP_ROOT, full).replace(/\\/g, '/')
            : mediaRepo.normalizePath(filePath);
        if (fs.existsSync(full)) {
            try {
                if (isDir) {
                    fs.rmSync(full, { recursive: true, force: true });
                } else {
                    fs.unlinkSync(full);
                }
            } catch (err) {
                return { success: false, error: `Delete failed: ${err.message}` };
            }
        }
        const deleted = isDir ? mediaRepo.deleteFolderPrefix(rel) : mediaRepo.deleteItem(rel);
        updatePlaylistsOnFileChange(rel, null, isDir);
        return { success: true, isDirectory: isDir, deleted, deletedPath: rel };
    });

    const rescanLibraryAndThumbs = async () => {
        await syncAllMediaAsync();
        if (thumbService) {
            const existingDurations = mediaRepo ? mediaRepo.getAllDurations() : {};
            thumbService.scanAndGenerateAll(path.join(APP_ROOT, 'files/clips'), path.join(APP_ROOT, 'files/thumbs'), APP_ROOT, {
                existingDurations,
                onDurationProbed: (relPath, dur) => { if (mediaRepo) mediaRepo.setDuration(relPath, dur); }
            });
        }
    };

    ipcMain.handle('media:scan', async () => {
        await rescanLibraryAndThumbs();
        return true;
    });

    // Files/folders dropped onto the window from Explorer / Finder
    ipcMain.handle('media:importFiles', async (event, sourcePaths) => {
        try {
            const sender = event && event.sender;
            const result = await importExternalMediaFiles(sourcePaths, APP_ROOT, {
                onProgress: (info) => {
                    try {
                        if (sender && !sender.isDestroyed()) sender.send('media:importProgress', info);
                    } catch (_) {}
                }
            });
            if (result.imported.length > 0) {
                await rescanLibraryAndThumbs();
            }
            return { success: true, ...result };
        } catch (err) {
            return { success: false, error: (err && err.message) || String(err), imported: [], skipped: [] };
        }
    });

    // Media library folder (Settings → Media Library Folder)
    ipcMain.handle('app:getMediaRoot', () => ({
        path: APP_ROOT,
        chosen: readChosenMediaRoot(),
        envOverride: Boolean(process.env.HYPNOSTATION_MEDIA_ROOT),
        clipsDir: path.join(APP_ROOT, 'files', 'clips')
    }));

    ipcMain.handle('app:openMediaRoot', async () => {
        const clipsDir = path.join(APP_ROOT, 'files', 'clips');
        const target = fs.existsSync(clipsDir) ? clipsDir : APP_ROOT;
        const err = await shell.openPath(target);
        return { success: !err, error: err || null };
    });

    const confirmAndRelaunch = async (message, detail) => {
        const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
        const { response } = await dialog.showMessageBox(parent, {
            type: 'question',
            buttons: ['Restart now', 'Cancel'],
            defaultId: 0,
            cancelId: 1,
            title: 'Change media folder',
            message,
            detail
        });
        return response === 0;
    };

    ipcMain.handle('app:chooseMediaRoot', async () => {
        const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
        const picked = await dialog.showOpenDialog(parent, {
            title: 'Choose HypnoStation media folder',
            defaultPath: APP_ROOT,
            buttonLabel: 'Use this folder',
            properties: ['openDirectory', 'createDirectory']
        });
        if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
            return { success: false, canceled: true };
        }
        const chosen = path.resolve(picked.filePaths[0]);
        if (path.resolve(APP_ROOT).toLowerCase() === chosen.toLowerCase()) {
            return { success: true, unchanged: true, path: chosen };
        }
        if (String(chosen).toLowerCase().includes('.asar') || !isDirectoryWritable(chosen)) {
            return { success: false, error: `HypnoStation can't write to ${chosen}.` };
        }
        const ok = await confirmAndRelaunch(
            `Restart HypnoStation using ${chosen}?`,
            `Videos go in ${path.join(chosen, 'files', 'clips')}, audio in files\\soundbites and images in files\\pictures (created if missing).\n\n` +
            `This folder gets its own library database, so tags, playlists and view counts from the current folder stay with the current folder.`
        );
        if (!ok) return { success: false, canceled: true };
        writeChosenMediaRoot(chosen);
        app.relaunch();
        app.quit();
        return { success: true, path: chosen, relaunching: true };
    });

    ipcMain.handle('app:resetMediaRoot', async () => {
        if (!readChosenMediaRoot()) return { success: true, unchanged: true };
        const ok = await confirmAndRelaunch(
            'Restart HypnoStation using its default media folder?',
            'The folder you picked is left as it is on disk; HypnoStation just stops using it.'
        );
        if (!ok) return { success: false, canceled: true };
        writeChosenMediaRoot(null);
        app.relaunch();
        app.quit();
        return { success: true, relaunching: true };
    });

    // ==================== VIDEO PLAYER MEDIA EXTRACTION (SOUNDBITES & IMAGES) ====================
    ipcMain.handle('media:extractSoundbite', async (event, payload = {}) => {
        const { videoPath, startTime, endTime, outputName } = payload;
        const fullVideoPath = resolveLocalMediaFullPath(videoPath);
        if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
            return { success: false, error: `Source video not found: ${videoPath || ''}` };
        }
        const startSec = parseTimestampToSeconds(startTime);
        const endSec = parseTimestampToSeconds(endTime);
        if (startSec === null || endSec === null || endSec <= startSec) {
            return { success: false, error: 'Please supply valid start and stop timestamps where Stop > Start.' };
        }

        const videoBase = sanitizeFileBaseName(stripKnownMediaExt(path.basename(fullVideoPath)), 'clip');
        const defaultName = `${videoBase}_${Math.floor(startSec)}s_${Math.floor(endSec)}s`;
        const cleanBase = sanitizeFileBaseName(outputName ? stripKnownMediaExt(outputName) : defaultName, defaultName);
        const soundsDir = path.join(APP_ROOT, 'files/soundbites');
        const targetMp3 = resolveUniqueFilePath(soundsDir, cleanBase, '.mp3');

        try {
            await runFfmpeg([
                '-y',
                '-ss', formatSecondsToTimestamp(startSec),
                '-to', formatSecondsToTimestamp(endSec),
                '-i', fullVideoPath,
                '-vn',
                '-acodec', 'libmp3lame',
                '-q:a', '0',
                '-hide_banner',
                '-loglevel', 'error',
                targetMp3
            ]);
        } catch (mp3Err) {
            // Fallback to uncompressed 16-bit PCM WAV preserving native sample rate if libmp3lame is unavailable
            const targetWav = resolveUniqueFilePath(soundsDir, cleanBase, '.wav');
            try {
                await runFfmpeg([
                    '-y',
                    '-ss', formatSecondsToTimestamp(startSec),
                    '-to', formatSecondsToTimestamp(endSec),
                    '-i', fullVideoPath,
                    '-vn',
                    '-acodec', 'pcm_s16le',
                    '-ac', '2',
                    '-hide_banner',
                    '-loglevel', 'error',
                    targetWav
                ]);
                try { if (mediaRepo) mediaRepo.recordUsageStat('extractions', 'soundbite', 1); } catch (_) {}
                const relWav = path.relative(APP_ROOT, targetWav).replace(/\\/g, '/');
                try { if (mediaRepo) mediaRepo.upsertItem(relWav, 'soundbite'); } catch (_) {}
                return { success: true, filePath: relWav, fileName: path.basename(targetWav) };
            } catch (wavErr) {
                return { success: false, error: `ffmpeg audio extraction failed: ${wavErr.message}` };
            }
        }

        try { if (mediaRepo) mediaRepo.recordUsageStat('extractions', 'soundbite', 1); } catch (_) {}
        const relPath = path.relative(APP_ROOT, targetMp3).replace(/\\/g, '/');
        try { if (mediaRepo) mediaRepo.upsertItem(relPath, 'soundbite'); } catch (_) {}
        return { success: true, filePath: relPath, fileName: path.basename(targetMp3) };
    });

    ipcMain.handle('media:extractFrameImage', async (event, payload = {}) => {
        const { videoPath, timestamp, outputName, dataUrlFallback } = payload;
        const fullVideoPath = resolveLocalMediaFullPath(videoPath);
        const tsSec = parseTimestampToSeconds(timestamp);
        if (tsSec === null || tsSec < 0) {
            return { success: false, error: 'Please supply a valid non-negative timestamp.' };
        }

        const videoBase = sanitizeFileBaseName(stripKnownMediaExt(path.basename(fullVideoPath || videoPath || 'frame')), 'frame');
        const defaultName = `${videoBase}_frame_${Math.floor(tsSec)}s`;
        const cleanBase = sanitizeFileBaseName(outputName ? stripKnownMediaExt(outputName) : defaultName, defaultName);
        const picsDir = path.join(APP_ROOT, 'files/pictures');
        const targetPng = resolveUniqueFilePath(picsDir, cleanBase, '.png');

        if (fullVideoPath && fs.existsSync(fullVideoPath)) {
            try {
                await runFfmpeg([
                    '-y',
                    '-ss', formatSecondsToTimestamp(tsSec),
                    '-i', fullVideoPath,
                    '-frames:v', '1',
                    '-vf', 'scale=iw*sar:ih:flags=lanczos',
                    '-compression_level', '1',
                    '-hide_banner',
                    '-loglevel', 'error',
                    targetPng
                ]);
                if (fs.existsSync(targetPng) && fs.statSync(targetPng).size > 0) {
                    try { if (mediaRepo) mediaRepo.recordUsageStat('extractions', 'picture', 1); } catch (_) {}
                    const relPath = path.relative(APP_ROOT, targetPng).replace(/\\/g, '/');
                    try { if (mediaRepo) mediaRepo.upsertItem(relPath, 'picture'); } catch (_) {}
                    return { success: true, filePath: relPath, fileName: path.basename(targetPng) };
                }
            } catch (err) {
                if (!dataUrlFallback) {
                    return { success: false, error: `ffmpeg frame extraction failed: ${err.message}` };
                }
            }
        }

        // Fallback if canvas dataUrl was provided
        if (dataUrlFallback && typeof dataUrlFallback === 'string' && dataUrlFallback.startsWith('data:image/')) {
            try {
                const base64Data = dataUrlFallback.replace(/^data:image\/\w+;base64,/, '');
                fs.writeFileSync(targetPng, Buffer.from(base64Data, 'base64'));
                try { if (mediaRepo) mediaRepo.recordUsageStat('extractions', 'picture', 1); } catch (_) {}
                const relPath = path.relative(APP_ROOT, targetPng).replace(/\\/g, '/');
                try { if (mediaRepo) mediaRepo.upsertItem(relPath, 'picture'); } catch (_) {}
                return { success: true, filePath: relPath, fileName: path.basename(targetPng) };
            } catch (writeErr) {
                return { success: false, error: `Failed to save captured frame: ${writeErr.message}` };
            }
        }

        return { success: false, error: `Source video not found or ffmpeg unavailable.` };
    });

    ipcMain.handle('media:cutAndCombineVideoClips', async (event, payload = {}) => {
        const {
            videoPath,
            clips = [],
            recombineGroups = true,
            keepIndividualGroupedClips = false,
            customTitle = ''
        } = payload;

        const fullVideoPath = resolveLocalMediaFullPath(videoPath);
        if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
            return { success: false, error: `Source video not found: ${videoPath || ''}` };
        }

        const validClips = [];
        const seenGroups = new Set();
        if (Array.isArray(clips)) {
            for (let i = 0; i < clips.length; i++) {
                const c = clips[i];
                if (!c) continue;
                const hasStart = c.startTime !== undefined && String(c.startTime).trim() !== '';
                const hasEnd = c.endTime !== undefined && String(c.endTime).trim() !== '';
                if (!hasStart && !hasEnd) continue;
                const sSec = hasStart ? parseTimestampToSeconds(c.startTime) : 0;
                const eSec = hasEnd ? parseTimestampToSeconds(c.endTime) : null;
                if (sSec === null || (eSec !== null && eSec <= sSec)) {
                    return {
                        success: false,
                        error: `Invalid timestamps on Clip #${i + 1} (${c.name || 'Unnamed'}): Ensure Stop > Start.`
                    };
                }
                const grp = c.group ? String(c.group).trim() : '';
                const isFirstInGroup = !grp || !seenGroups.has(grp);
                if (grp) seenGroups.add(grp);
                validClips.push({
                    index: i + 1,
                    name: (isFirstInGroup && c.name) ? sanitizeFileBaseName(c.name, `clip_${i + 1}`) : '',
                    startSec: sSec,
                    endSec: eSec,
                    group: grp
                });
            }
        }

        if (validClips.length === 0) {
            return { success: false, error: 'Please add at least one valid clip start/stop range.' };
        }

        const baseTargetDir = path.dirname(fullVideoPath);
        const ext = path.extname(fullVideoPath) || '.mp4';
        const sourceBaseName = sanitizeFileBaseName(
            customTitle || path.basename(fullVideoPath, ext),
            'clip'
        );

        try {
            const { savedFiles, combinedFiles } = await cutAndRecombineClipsFromVideo({
                sourceVideoPath: fullVideoPath,
                baseTargetDir,
                sourceBaseName,
                ext,
                isAudioOnly: false,
                validClips,
                recombineGroups: Boolean(recombineGroups),
                keepIndividualGroupedClips: Boolean(keepIndividualGroupedClips)
            });

            try {
                if (mediaRepo) {
                    mediaRepo.recordUsageStat('extractions', 'clip', Math.max(1, Array.isArray(savedFiles) ? savedFiles.length : 1));
                    for (const relClip of [...(savedFiles || []), ...(combinedFiles || [])]) {
                        mediaRepo.upsertItem(relClip, 'clip');
                    }
                }
            } catch (_) {}
            return {
                success: true,
                files: savedFiles,
                combinedFiles
            };
        } catch (err) {
            return {
                success: false,
                error: `Video clip cutting failed: ${err.message}`
            };
        }
    });

    ipcMain.handle('media:readVideoBuffer', async (event, videoPath) => {
        const fullVideoPath = resolveLocalMediaFullPath(videoPath);
        if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
            return { success: false, error: `Video file not found: ${videoPath || ''}` };
        }
        try {
            const stat = await fs.promises.stat(fullVideoPath);
            if (!stat.isFile() || stat.size === 0) {
                return { success: false, error: 'Video file is empty.' };
            }
            const ext = path.extname(fullVideoPath).toLowerCase();
            let mimeType = 'video/mp4';
            if (ext === '.webm') mimeType = 'video/webm';
            else if (ext === '.ogg' || ext === '.ogv') mimeType = 'video/ogg';
            else if (ext === '.mp3') mimeType = 'audio/mpeg';
            else if (ext === '.wav') mimeType = 'audio/wav';
            else if (ext === '.m4a' || ext === '.aac') mimeType = 'audio/mp4';
            else if (ext === '.flac') mimeType = 'audio/flac';
            else if (ext === '.png') mimeType = 'image/png';
            else if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
            else if (ext === '.webp') mimeType = 'image/webp';
            else if (ext === '.gif') mimeType = 'image/gif';
            const data = await fs.promises.readFile(fullVideoPath);
            return {
                success: true,
                mimeType,
                buffer: new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('media:ensurePlayableVideo', async (event, payload = {}) => {
        const { videoPath } = payload;
        const fullVideoPath = resolveLocalMediaFullPath(videoPath);
        if (!fullVideoPath || !fs.existsSync(fullVideoPath)) {
            return { success: false, error: `Video file not found: ${videoPath || ""}` };
        }
        try {
            const stat = fs.statSync(fullVideoPath);
            if (stat.size === 0) {
                return { success: false, error: "Video file is empty (0 bytes)." };
            }
        } catch (e) {
            return { success: false, error: e.message };
        }

        const dir = path.dirname(fullVideoPath);
        const ext = path.extname(fullVideoPath) || ".mp4";
        const base = path.basename(fullVideoPath, ext);
        const tempOut = path.join(dir, `.hypnostation_transcode_${Date.now()}_${base}.mp4`);

        try {
            await runFfmpeg([
                "-y",
                "-i", fullVideoPath,
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:v", "libx264",
                "-pix_fmt", "yuv420p",
                "-profile:v", "high",
                "-level", "4.1",
                "-preset", "medium",
                "-crf", "17",
                "-c:a", "aac",
                "-b:a", "256k",
                "-movflags", "+faststart",
                "-hide_banner",
                "-loglevel", "error",
                tempOut
            ]);

            if (!fs.existsSync(tempOut) || fs.statSync(tempOut).size === 0) {
                try { if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut); } catch (_) {}
                return { success: false, error: "ffmpeg produced an empty output file." };
            }

            // Always use a .mp4 target path since output is an H.264/AAC MP4 container
            const isAlreadyMp4 = ext.toLowerCase() === '.mp4';
            let mp4TargetPath = isAlreadyMp4 ? fullVideoPath : path.join(dir, `${base}.mp4`);
            if (!isAlreadyMp4 && fs.existsSync(mp4TargetPath)) {
                mp4TargetPath = resolveUniqueFilePath(dir, base, '.mp4');
            }
            const oldRelPath = path.relative(APP_ROOT, fullVideoPath).replace(/\\/g, '/');
            let finalPath = mp4TargetPath;
            try {
                fs.renameSync(tempOut, mp4TargetPath);
                if (mp4TargetPath !== fullVideoPath && fs.existsSync(fullVideoPath)) {
                    try { fs.unlinkSync(fullVideoPath); } catch (_) {}
                }
            } catch (renameErr) {
                // Never copy MP4 bytes into a .mkv/.webm path; fall back to a unique .mp4 sibling
                const playableFallback = resolveUniqueFilePath(dir, `${base}_playable`, '.mp4');
                try {
                    moveSyncCrossDevice(tempOut, playableFallback);
                    finalPath = playableFallback;
                } catch (_) {
                    finalPath = tempOut;
                }
            }
            const newRelPath = path.relative(APP_ROOT, finalPath).replace(/\\/g, '/');
            if (oldRelPath !== newRelPath) {
                if (mediaRepo) {
                    mediaRepo.renameItem(oldRelPath, newRelPath);
                }
                updatePlaylistsOnFileChange(oldRelPath, newRelPath, false);
            }
            if (thumbService) {
                const thumbOut = thumbService.getThumbPath(finalPath, path.join(APP_ROOT, "files/thumbs"), APP_ROOT);
                await thumbService.generateThumbnail(finalPath, thumbOut).catch(() => {});
            }
            return { success: true, filePath: newRelPath, cacheBuster: Date.now() };
        } catch (err) {
            try { if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut); } catch (_) {}
            return { success: false, error: `ffmpeg normalization failed: ${err.message}` };
        }
    });

    // ==================== SEAL-INSPIRED YT-DLP & FFMPEG DOWNLOADER ====================
    ipcMain.handle('downloader:checkTools', async () => {
        const checkBin = (bin, arg = '--version') => new Promise((resolve) => {
            execFile(resolveBinary(bin), [arg], { timeout: 4000, windowsHide: true }, (err, stdout) => {
                if (err) return resolve({ available: false, version: '' });
                const firstLine = String(stdout || '').split(/\r?\n/)[0] || 'Available';
                resolve({ available: true, version: firstLine.trim() });
            });
        });
        const [ytDlp, ffmpeg] = await Promise.all([
            checkBin('yt-dlp', '--version'),
            checkBin('ffmpeg', '-version')
        ]);
        return { ytDlp, ffmpeg };
    });

    ipcMain.handle('downloader:fetchMetadata', async (event, url) => {
        if (!url || !String(url).trim()) {
            return { success: false, error: 'Please provide a valid URL.' };
        }
        return new Promise((resolve) => {
            execFile(resolveBinary('yt-dlp'), ['--dump-single-json', '--no-playlist', '--no-warnings', String(url).trim()], { maxBuffer: 25 * 1024 * 1024, timeout: 25000, windowsHide: true }, (err, stdout, stderr) => {
                if (err) {
                    return resolve({ success: false, error: (stderr || err.message || 'Failed to fetch video metadata').trim() });
                }
                try {
                    const info = JSON.parse(stdout);
                    resolve({
                        success: true,
                        metadata: {
                            title: info.title || '',
                            duration: info.duration || 0,
                            uploader: info.uploader || info.channel || '',
                            thumbnail: info.thumbnail || '',
                            webpage_url: info.webpage_url || url,
                            extractor: info.extractor_key || info.extractor || ''
                        }
                    });
                } catch (parseErr) {
                    resolve({ success: false, error: 'Could not parse metadata response from yt-dlp.' });
                }
            });
        });
    });

    ipcMain.handle('downloader:cancelDownload', (event, jobId) => {
        const proc = activeDownloadProcesses.get(jobId);
        if (proc) {
            cancelledDownloadJobs.add(jobId);
            try { proc.kill('SIGTERM'); } catch (e) {}
            activeDownloadProcesses.delete(jobId);
            sendDownloadProgress({ jobId, status: 'cancelled', progress: 0, logLine: 'Download cancelled by user.' });
            return true;
        }
        return false;
    });

    ipcMain.handle('downloader:startDownload', async (event, payload = {}) => {
        const {
            jobId = 'dl_' + Date.now(),
            url,
            customTitle = '',
            formatPreset = 'best_mp4', // 'best_mp4' | '1080p' | '720p' | 'best_webm' | 'audio_mp3'
            clips = [],
            keepFullVideo = false,
            subfolder = ''
        } = payload;

        const cleanUrl = String(url || '').trim();
        if (!cleanUrl) {
            return { success: false, jobId, error: 'Please enter a valid video URL.' };
        }

        const isAudioOnly = formatPreset === 'audio_mp3';
        const baseTargetDir = isAudioOnly
            ? path.join(APP_ROOT, 'files/soundbites')
            : path.join(APP_ROOT, 'files/clips', subfolder ? sanitizeFileBaseName(subfolder, '') : '');
        if (!fs.existsSync(baseTargetDir)) {
            fs.mkdirSync(baseTargetDir, { recursive: true });
        }

        // Validate optional clip points (only the first clip in a combine group retains its custom name)
        const validClips = [];
        const seenGroups = new Set();
        if (Array.isArray(clips)) {
            for (let i = 0; i < clips.length; i++) {
                const c = clips[i];
                if (!c) continue;
                const hasStart = c.startTime !== undefined && String(c.startTime).trim() !== '';
                const hasEnd = c.endTime !== undefined && String(c.endTime).trim() !== '';
                if (!hasStart && !hasEnd) continue;
                const sSec = hasStart ? parseTimestampToSeconds(c.startTime) : 0;
                const eSec = hasEnd ? parseTimestampToSeconds(c.endTime) : null;
                if (sSec === null || (eSec !== null && eSec <= sSec)) {
                    return {
                        success: false,
                        jobId,
                        error: `Invalid timestamps on Clip #${i + 1} (${c.name || 'Unnamed'}): Ensure start < stop (e.g. 00:15 to 00:45).`
                    };
                }
                const grp = c.group ? String(c.group).trim() : '';
                const isFirstInGroup = !grp || !seenGroups.has(grp);
                if (grp) seenGroups.add(grp);
                validClips.push({
                    index: i + 1,
                    name: (isFirstInGroup && c.name) ? sanitizeFileBaseName(c.name, `clip_${i + 1}`) : '',
                    startSec: sSec,
                    endSec: eSec,
                    group: grp
                });
            }
        }

        const hasClipCuts = validClips.length > 0;
        const tempToken = `.tmp_${jobId}_${Date.now()}`;
        const outputTemplate = hasClipCuts && !keepFullVideo
            ? path.join(baseTargetDir, `${tempToken}.%(ext)s`)
            : (customTitle && sanitizeFileBaseName(customTitle, '')
                ? path.join(baseTargetDir, `${sanitizeFileBaseName(customTitle)}.%(ext)s`)
                : path.join(baseTargetDir, `%(title).100B.%(ext)s`));

        const ytArgs = ['--no-simulate', '--progress', '--newline', '--no-playlist', '--restrict-filenames'];
        const ffmpegDir = getBinaryDir('ffmpeg');
        if (ffmpegDir) {
            ytArgs.push('--ffmpeg-location', ffmpegDir);
        }
        if (isAudioOnly) {
            ytArgs.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
        } else if (formatPreset === '1080p') {
            ytArgs.push('-f', 'bestvideo[height<=1080][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best[height<=1080]', '--merge-output-format', 'mp4');
        } else if (formatPreset === '720p') {
            ytArgs.push('-f', 'bestvideo[height<=720][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[height<=720]', '--merge-output-format', 'mp4');
        } else if (formatPreset === 'best_webm') {
            ytArgs.push('-f', 'bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]/best', '--merge-output-format', 'webm');
        } else {
            ytArgs.push('-f', 'bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best', '--merge-output-format', 'mp4');
        }

        ytArgs.push('--print', 'after_move:FILEPATH:%(filepath)s');
        ytArgs.push('-o', outputTemplate, cleanUrl);

        sendDownloadProgress({
            jobId,
            status: 'downloading',
            progress: 0,
            logLine: `Starting yt-dlp download for ${cleanUrl}...`
        });

        let downloadedFilePath = '';
        let stderrLog = '';

        try {
            await new Promise((resolve, reject) => {
                const proc = spawn(resolveBinary('yt-dlp'), ytArgs, { windowsHide: true });
                activeDownloadProcesses.set(jobId, proc);

                const parseLine = (line) => {
                    const trimmed = line.trim();
                    if (!trimmed) return;
                    if (trimmed.startsWith('FILEPATH:')) {
                        downloadedFilePath = trimmed.slice('FILEPATH:'.length).trim();
                        return;
                    }
                    const destMatch = trimmed.match(/\[(?:download|Merger|ExtractAudio)\]\s+Destination:\s+(.+)$/);
                    if (destMatch && destMatch[1]) {
                        downloadedFilePath = destMatch[1].trim().replace(/^"|"$/g, '');
                    }
                    const alreadyMatch = trimmed.match(/\[download\]\s+(.+)\s+has already been downloaded/);
                    if (alreadyMatch && alreadyMatch[1]) {
                        downloadedFilePath = alreadyMatch[1].trim().replace(/^"|"$/g, '');
                    }
                    const pctMatch = trimmed.match(/\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+\S+(?:\s+at\s+(\S+))?(?:\s+ETA\s+(\S+))?/);
                    if (pctMatch) {
                        sendDownloadProgress({
                            jobId,
                            status: 'downloading',
                            progress: parseFloat(pctMatch[1]),
                            speed: pctMatch[2] || '',
                            eta: pctMatch[3] || '',
                            logLine: trimmed
                        });
                    } else {
                        sendDownloadProgress({
                            jobId,
                            status: 'downloading',
                            logLine: trimmed
                        });
                    }
                };

                let outBuf = '';
                proc.stdout.on('data', (chunk) => {
                    outBuf += chunk.toString();
                    const lines = outBuf.split(/\r?\n/);
                    outBuf = lines.pop() || '';
                    lines.forEach(parseLine);
                });

                proc.stderr.on('data', (chunk) => {
                    const text = chunk.toString();
                    stderrLog += text;
                    text.split(/\r?\n/).forEach(l => {
                        if (l.trim()) {
                            sendDownloadProgress({ jobId, status: 'downloading', logLine: l.trim() });
                        }
                    });
                });

                proc.on('error', (err) => {
                    activeDownloadProcesses.delete(jobId);
                    reject(new Error(`Failed to launch yt-dlp (${err.message}). Make sure yt-dlp is installed on your system PATH.`));
                });

                proc.on('close', (code) => {
                    if (outBuf.trim()) parseLine(outBuf);
                    activeDownloadProcesses.delete(jobId);
                    if (cancelledDownloadJobs.has(jobId)) {
                        cancelledDownloadJobs.delete(jobId);
                        resolve();
                    } else if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(stderrLog.trim() || `yt-dlp exited with code ${code}`));
                    }
                });
            });
        } catch (dlErr) {
            if (cancelledDownloadJobs.has(jobId)) {
                cancelledDownloadJobs.delete(jobId);
                return { success: false, cancelled: true, jobId };
            }
            sendDownloadProgress({
                jobId,
                status: 'error',
                error: dlErr.message,
                logLine: `Error: ${dlErr.message}`
            });
            return { success: false, jobId, error: dlErr.message };
        }

        if (cancelledDownloadJobs.has(jobId) || (!activeDownloadProcesses.has(jobId) && !downloadedFilePath && hasClipCuts === false)) {
            if (cancelledDownloadJobs.has(jobId)) {
                cancelledDownloadJobs.delete(jobId);
                return { success: false, cancelled: true, jobId };
            }
        }

        // Locate downloaded file if FILEPATH wasn't captured
        if (!downloadedFilePath || !fs.existsSync(downloadedFilePath)) {
            const entries = fs.readdirSync(baseTargetDir)
                .map(name => ({ name, full: path.join(baseTargetDir, name), mtime: fs.statSync(path.join(baseTargetDir, name)).mtimeMs }))
                .sort((a, b) => b.mtime - a.mtime);
            if (hasClipCuts && !keepFullVideo) {
                const matchTmp = entries.find(e => e.name.startsWith(tempToken));
                if (matchTmp) downloadedFilePath = matchTmp.full;
            } else if (entries.length > 0) {
                downloadedFilePath = entries[0].full;
            }
        }

        if (!downloadedFilePath || !fs.existsSync(downloadedFilePath)) {
            const msg = 'Download finished, but output file could not be located on disk.';
            sendDownloadProgress({ jobId, status: 'error', error: msg });
            return { success: false, jobId, error: msg };
        }

        const savedFiles = [];
        const ext = path.extname(downloadedFilePath) || (isAudioOnly ? '.mp3' : '.mp4');
        const sourceBaseName = sanitizeFileBaseName(
            customTitle || path.basename(downloadedFilePath, ext).replace(/^\.tmp_dl_\d+_\d+/, 'video'),
            'video'
        );

        // Step 5: Cut video content and recombine grouped clips if applicable
        if (hasClipCuts) {
            sendDownloadProgress({
                jobId,
                status: 'cutting',
                progress: 95,
                logLine: `Cutting ${validClips.length} clip(s) with ffmpeg...`
            });

            try {
                const { savedFiles: cutAndCombinedFiles } = await cutAndRecombineClipsFromVideo({
                    sourceVideoPath: downloadedFilePath,
                    baseTargetDir,
                    sourceBaseName,
                    ext,
                    isAudioOnly,
                    validClips,
                    recombineGroups: payload.recombineGroups !== false,
                    keepIndividualGroupedClips: Boolean(payload.keepIndividualGroupedClips),
                    onProgress: (info) => {
                        if (info.step === 'cut') {
                            sendDownloadProgress({
                                jobId,
                                status: 'cutting',
                                progress: Math.round(95 + (info.index / Math.max(1, info.total)) * 3),
                                logLine: `Cut clip ${info.index}/${info.total}: ${info.fileName}`
                            });
                        } else if (info.step === 'combine') {
                            sendDownloadProgress({
                                jobId,
                                status: 'cutting',
                                progress: 99,
                                logLine: `Recombined ${info.count} clips in "${info.groupName}" → ${info.fileName}`
                            });
                        }
                    }
                });

                savedFiles.push(...cutAndCombinedFiles);

                if (keepFullVideo) {
                    const relFull = path.relative(APP_ROOT, downloadedFilePath).replace(/\\/g, '/');
                    savedFiles.unshift(relFull);
                    if (!isAudioOnly && thumbService) {
                        const thumbOut = thumbService.getThumbPath(downloadedFilePath, path.join(APP_ROOT, 'files/thumbs'), APP_ROOT);
                        await thumbService.generateThumbnail(downloadedFilePath, thumbOut);
                    }
                }
            } catch (cutErr) {
                const errMsg = cutErr && cutErr.message ? cutErr.message : String(cutErr);
                sendDownloadProgress({
                    jobId,
                    status: 'error',
                    error: `Clip cutting failed: ${errMsg}`,
                    logLine: `Error: Clip cutting failed: ${errMsg}`
                });
                return { success: false, jobId, error: `Clip cutting failed: ${errMsg}` };
            } finally {
                if (!keepFullVideo) {
                    try {
                        if (downloadedFilePath && fs.existsSync(downloadedFilePath)) {
                            fs.unlinkSync(downloadedFilePath);
                        }
                    } catch (_) {}
                }
            }
        } else {
            const relFull = path.relative(APP_ROOT, downloadedFilePath).replace(/\\/g, '/');
            savedFiles.push(relFull);
            if (!isAudioOnly && thumbService) {
                const thumbOut = thumbService.getThumbPath(downloadedFilePath, path.join(APP_ROOT, 'files/thumbs'), APP_ROOT);
                await thumbService.generateThumbnail(downloadedFilePath, thumbOut);
            }
        }

        // Step 6: Record download & clip extraction telemetry and incrementally update SQLite repository
        try {
            if (mediaRepo) {
                const dlType = isAudioOnly ? 'soundbite' : 'clip';
                mediaRepo.recordUsageStat('downloads', dlType, 1);
                if (hasClipCuts && savedFiles.length > 0) {
                    const extractedCount = keepFullVideo ? Math.max(1, savedFiles.length - 1) : savedFiles.length;
                    mediaRepo.recordUsageStat('extractions', dlType, extractedCount);
                }
                for (const relSaved of savedFiles) {
                    mediaRepo.upsertItem(relSaved, dlType);
                }
            }
        } catch (_) {}

        sendDownloadProgress({
            jobId,
            status: 'completed',
            progress: 100,
            outputFiles: savedFiles,
            logLine: `Completed! Saved ${savedFiles.length} file(s) to library.`
        });

        return {
            success: true,
            jobId,
            files: savedFiles
        };
    });

    // Settings
    ipcMain.handle('app:getSetting', (event, key) => {
        return mediaRepo.getSetting(key);
    });

    ipcMain.handle('app:setSetting', (event, key, value) => {
        mediaRepo.setSetting(key, value);
        return true;
    });

    // Usage Statistics & Telemetry IPC Handlers
    ipcMain.handle('stats:getUsageStatistics', () => {
        if (!mediaRepo || typeof mediaRepo.getUsageStatistics !== 'function') return null;
        return mediaRepo.getUsageStatistics();
    });

    ipcMain.handle('stats:recordUsageStat', (event, payload = {}) => {
        if (!mediaRepo || !payload || !payload.category || typeof mediaRepo.recordUsageStat !== 'function') return false;
        return mediaRepo.recordUsageStat(
            payload.category,
            payload.subKey || 'all',
            payload.delta !== undefined ? payload.delta : 1,
            payload.statDate || null
        );
    });

    ipcMain.handle('stats:recordUsageBatch', (event, entries = []) => {
        if (!mediaRepo || typeof mediaRepo.recordUsageBatch !== 'function') return false;
        return mediaRepo.recordUsageBatch(entries);
    });

    // Smart Loop & Fullscreen Interaction Telemetry IPC Handlers
    ipcMain.handle('smartDirector:recordBatch', (event, events = []) => {
        if (!mediaRepo || typeof mediaRepo.recordLayoutInteractionBatch !== 'function') return 0;
        return mediaRepo.recordLayoutInteractionBatch(events);
    });

    ipcMain.handle('smartDirector:getEvents', (event, opts = {}) => {
        if (!mediaRepo || typeof mediaRepo.getLayoutInteractions !== 'function') return [];
        return mediaRepo.getLayoutInteractions(opts || {});
    });

    ipcMain.handle('smartDirector:clearEvents', () => {
        if (!mediaRepo || typeof mediaRepo.clearLayoutInteractions !== 'function') return false;
        return mediaRepo.clearLayoutInteractions();
    });

    // Coyote 3.0 Safety & Telemetry IPC Handlers
    ipcMain.handle('coyote:sendFrame', (event, frameInfo = {}) => {
        if (!frameInfo || typeof frameInfo !== 'object') return false;
        const limitA = Math.max(0, Math.min(200, Number(frameInfo.limitA) || 0));
        const strengthA = Math.max(0, Math.min(limitA, Number(frameInfo.strengthA) || 0));
        return { ok: true, strengthA, limitA };
    });

    ipcMain.handle('coyote:emergencyStop', () => {
        try { focStimTcpBridge.sendEmergencyDisarm(); } catch (_) {}
        return { ok: true, strengthA: 0, strengthB: 0, timestamp: Date.now() };
    });

    // FOC-Stim V4 (v2.7) Wi-Fi TCP (Port 55533) & Emergency Disarm IPC Handlers
    ipcMain.handle('focstim:tcpConnect', async (event, opts = {}) => {
        const host = String(opts.host || '').trim();
        const port = Math.max(1, Math.min(65535, Number(opts.port) || 55533));
        if (!host) {
            return { ok: false, error: 'Device IP unknown — set up Wi-Fi over USB first' };
        }
        const timeoutMs = Math.max(500, Math.min(10000, Number(opts.timeoutMs) || 4000));

        closeFocStimTcpSocket(false, 'reconnect');

        return await new Promise((resolve) => {
            let settled = false;
            const sock = new netMod.Socket();
            focStimTcpSocket = sock;
            focStimTcpLineBuf = '';

            const timer = setTimeout(() => {
                if (focStimTcpSocket !== sock) return;
                if (settled) return;
                settled = true;
                closeFocStimTcpSocket(false, 'connect_timeout');
                resolve({ ok: false, error: `TCP connection to ${host}:${port} timed out (${timeoutMs}ms)` });
            }, timeoutMs);
            focStimTcpConnectTimer = timer;

            sock.on('connect', () => {
                if (focStimTcpSocket !== sock) return;
                if (focStimTcpConnectTimer === timer) {
                    clearTimeout(focStimTcpConnectTimer);
                    focStimTcpConnectTimer = null;
                }
                if (settled) return;
                settled = true;
                try {
                    sock.setNoDelay(true);
                    sock.setKeepAlive(true, 2000);
                } catch (_) {}
                if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                    mainWindow.webContents.send('focstim:tcpStatus', { connected: true, host, port });
                }
                resolve({ ok: true, host, port });
            });

            sock.on('data', (chunk) => {
                if (focStimTcpSocket !== sock) return;
                focStimTcpLineBuf += chunk.toString('utf8');
                if (focStimTcpLineBuf.length > 16384) {
                    focStimTcpLineBuf = focStimTcpLineBuf.slice(-8192);
                }
                let nl = focStimTcpLineBuf.indexOf('\n');
                while (nl !== -1) {
                    const line = focStimTcpLineBuf.slice(0, nl).trim();
                    focStimTcpLineBuf = focStimTcpLineBuf.slice(nl + 1);
                    if (line && mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                        mainWindow.webContents.send('focstim:tcpLine', { line });
                    }
                    nl = focStimTcpLineBuf.indexOf('\n');
                }
            });

            sock.on('error', (err) => {
                if (focStimTcpSocket !== sock) return;
                if (focStimTcpConnectTimer === timer) {
                    clearTimeout(focStimTcpConnectTimer);
                    focStimTcpConnectTimer = null;
                }
                const msg = err && err.message ? err.message : String(err);
                if (!settled) {
                    settled = true;
                    closeFocStimTcpSocket(false, msg);
                    resolve({ ok: false, error: msg });
                } else {
                    closeFocStimTcpSocket(false, msg);
                }
            });

            sock.on('close', () => {
                if (focStimTcpSocket !== sock) return;
                if (focStimTcpConnectTimer === timer) {
                    clearTimeout(focStimTcpConnectTimer);
                    focStimTcpConnectTimer = null;
                }
                focStimTcpBridge.reset();
                focStimTcpSocket = null;
                if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                    mainWindow.webContents.send('focstim:tcpStatus', { connected: false, reason: 'remote_closed' });
                }
            });

            try {
                sock.connect(port, host);
            } catch (err) {
                if (focStimTcpConnectTimer === timer) {
                    clearTimeout(focStimTcpConnectTimer);
                    focStimTcpConnectTimer = null;
                }
                if (focStimTcpSocket === sock) {
                    focStimTcpBridge.reset();
                    focStimTcpSocket = null;
                }
                if (!settled) {
                    settled = true;
                    resolve({ ok: false, error: err.message || String(err) });
                }
            }
        });
    });

    ipcMain.handle('focstim:tcpSetSession', (event, opts = {}) => {
        focStimTcpBridge.setSession(opts && opts.sessionKey ? String(opts.sessionKey) : '', Number(opts && opts.seq) || 0);
        return { ok: true };
    });

    ipcMain.handle('focstim:tcpSendSigned', (event, payload = null) => {
        return focStimTcpBridge.sendFromRenderer(payload);
    });

    ipcMain.handle('focstim:tcpSend', (event, rawLine = '') => {
        if (!focStimTcpSocket || focStimTcpSocket.destroyed || !focStimTcpSocket.writable) {
            return { ok: false, error: 'FOC-Stim TCP socket is not connected' };
        }
        const line = String(rawLine || '').endsWith('\n') ? String(rawLine) : `${String(rawLine || '')}\n`;
        try {
            focStimTcpSocket.write(line, 'utf8');
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err.message || String(err) };
        }
    });

    ipcMain.handle('focstim:tcpDisconnect', (event, opts = {}) => {
        const sendDisarm = opts.sendDisarm !== false;
        closeFocStimTcpSocket(sendDisarm, opts.reason || 'user_disconnect');
        return { ok: true };
    });

    // Ref-counted keep-awake IPC shared across tactile hardware controllers (FOC-Stim & Coyote)
    ipcMain.handle('tactile:setKeepAwake', (event, opts = {}) => {
        const source = (opts && opts.source) ? String(opts.source) : 'focstim';
        const enabled = Boolean(opts && opts.enabled);
        return setKeepAwakeForSource(source, enabled);
    });

    // Legacy alias routing FOC-Stim keep-awake through the same ref-counted helper
    ipcMain.handle('focstim:setKeepAwake', (event, enabled = false) => {
        return setKeepAwakeForSource('focstim', Boolean(enabled));
    });

    ipcMain.handle('focstim:emergencyStop', (event, reason = 'ipc_estop') => {
        try { focStimTcpBridge.sendEmergencyDisarm(); } catch (_) {}
        return { ok: true, reason, timestamp: Date.now() };
    });

    // Section 8.2: Opt-In Local Session Telemetry Storage (<userData>/focstim_telemetry/*.json)
    // Uses async fs.promises so periodic live checkpoints never stall the Main Process or TCP watchdog stream.
    const getFocStimTelemetryDir = async () => {
        const dir = path.join(app.getPath('userData'), 'focstim_telemetry');
        await fs.promises.mkdir(dir, { recursive: true });
        return dir;
    };
    const sanitizeTelemetryId = (rawId) => String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    const telemetrySaveQueues = new Map(); // safeId -> Promise

    ipcMain.handle('focstim:saveTelemetrySession', async (event, session = null) => {
        if (!session || typeof session !== 'object' || !session.id) {
            return { ok: false, error: 'Invalid session payload' };
        }
        const safeId = sanitizeTelemetryId(session.id);
        if (!safeId) return { ok: false, error: 'Invalid session id' };

        const prev = telemetrySaveQueues.get(safeId) || Promise.resolve();
        const task = prev.then(async () => {
            const dir = await getFocStimTelemetryDir();
            const filePath = path.join(dir, `${safeId}.json`);
            const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            // Fast path: renderer passes pre-serialized compact `{ id, jsonText }` to skip IPC StructuredClone
            // of 12k+ nested sample objects and main-thread JSON.stringify overhead.
            const text = (typeof session.jsonText === 'string' && session.jsonText.length > 0)
                ? session.jsonText
                : JSON.stringify(session);
            try {
                await fs.promises.writeFile(tmpPath, text, 'utf8');
                await fs.promises.rename(tmpPath, filePath);
            } catch (writeErr) {
                try { await fs.promises.unlink(tmpPath); } catch (_) {}
                throw writeErr;
            }
            // Prune oldest beyond 100 local files asynchronously
            const entries = (await fs.promises.readdir(dir)).filter(f => f.endsWith('.json'));
            if (entries.length > 100) {
                const stats = await Promise.all(entries.map(async (name) => {
                    const full = path.join(dir, name);
                    try {
                        const st = await fs.promises.stat(full);
                        return { name, full, mtime: st.mtimeMs };
                    } catch (_) {
                        return { name, full, mtime: 0 };
                    }
                }));
                stats.sort((a, b) => b.mtime - a.mtime);
                for (let i = 100; i < stats.length; i++) {
                    try { await fs.promises.unlink(stats[i].full); } catch (_) {}
                }
            }
            return { ok: true, id: safeId, filePath };
        });
        telemetrySaveQueues.set(safeId, task.catch(() => {}));
        try {
            return await task;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('focstim:listTelemetrySessions', async () => {
        try {
            const dir = await getFocStimTelemetryDir();
            const entries = (await fs.promises.readdir(dir)).filter(f => f.endsWith('.json'));
            const stats = await Promise.all(entries.map(async (name) => {
                const full = path.join(dir, name);
                try {
                    const st = await fs.promises.stat(full);
                    return { name, full, mtime: st.mtimeMs };
                } catch (_) {
                    return { name, full, mtime: 0 };
                }
            }));
            stats.sort((a, b) => b.mtime - a.mtime);
            const recent = stats.slice(0, 60);
            const out = [];
            for (const f of recent) {
                try {
                    const raw = await fs.promises.readFile(f.full, 'utf8');
                    const parsed = JSON.parse(raw);
                    out.push({
                        id: parsed.id || f.name.replace(/\.json$/, ''),
                        groupId: parsed.groupId || parsed.id || f.name.replace(/\.json$/, ''),
                        partIndex: Number(parsed.partIndex) || 1,
                        endReason: parsed.endReason || (parsed.inProgress ? 'in_progress' : 'disarm'),
                        startedAtIso: parsed.startedAtIso || new Date(f.mtime).toISOString(),
                        durationSec: Number(parsed.durationSec) || 0,
                        meta: parsed.meta || {},
                        summary: parsed.summary || null,
                        rating: parsed.rating || null,
                        bookmarkCount: Array.isArray(parsed.bookmarks) ? parsed.bookmarks.length : 0,
                        recoilCount: Array.isArray(parsed.recoils) ? parsed.recoils.length : 0
                    });
                } catch (_) {}
            }
            return out;
        } catch (_) {
            return [];
        }
    });

    ipcMain.handle('focstim:loadTelemetrySession', async (event, sessionId = '') => {
        try {
            const safeId = sanitizeTelemetryId(sessionId);
            if (!safeId) return null;
            const filePath = path.join(await getFocStimTelemetryDir(), `${safeId}.json`);
            try {
                const raw = await fs.promises.readFile(filePath, 'utf8');
                return JSON.parse(raw);
            } catch (_) {
                return null;
            }
        } catch (_) {
            return null;
        }
    });

    ipcMain.handle('focstim:deleteTelemetrySession', async (event, sessionId = '') => {
        try {
            const safeId = sanitizeTelemetryId(sessionId);
            if (!safeId) return { ok: false };
            const filePath = path.join(await getFocStimTelemetryDir(), `${safeId}.json`);
            try { await fs.promises.unlink(filePath); } catch (_) {}
            return { ok: true, id: safeId };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('focstim:openTelemetryFolder', async () => {
        try {
            const dir = await getFocStimTelemetryDir();
            const errMsg = await shell.openPath(dir);
            return { ok: !errMsg, dir, error: errMsg || undefined };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    // Neural Ideal Sensation Space (iS) Model & Trial Persistence (<userData>/focstim_ml/neural_is_state.json)
    const getFocStimNeuralStatePath = async () => {
        const dir = path.join(app.getPath('userData'), 'focstim_ml');
        await fs.promises.mkdir(dir, { recursive: true });
        return path.join(dir, 'neural_is_state.json');
    };

    let neuralSaveQueue = Promise.resolve();

    ipcMain.handle('focstim:saveNeuralState', async (event, payload = null) => {
        const task = neuralSaveQueue.then(async () => {
            const text = (payload && typeof payload.jsonText === 'string' && payload.jsonText.length > 0)
                ? payload.jsonText
                : JSON.stringify(payload || {});
            const filePath = await getFocStimNeuralStatePath();
            const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            try {
                await fs.promises.writeFile(tmpPath, text, 'utf8');
                await fs.promises.rename(tmpPath, filePath);
            } catch (writeErr) {
                try { await fs.promises.unlink(tmpPath); } catch (_) {}
                throw writeErr;
            }
            return { ok: true, filePath };
        });
        neuralSaveQueue = task.catch(() => {});
        try {
            return await task;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('focstim:loadNeuralState', async () => {
        try {
            const filePath = await getFocStimNeuralStatePath();
            const raw = await fs.promises.readFile(filePath, 'utf8');
            return JSON.parse(raw);
        } catch (_) {
            return null;
        }
    });

    ipcMain.handle('focstim:resetNeuralState', async () => {
        const task = neuralSaveQueue.then(async () => {
            const filePath = await getFocStimNeuralStatePath();
            try { await fs.promises.unlink(filePath); } catch (_) {}
            return { ok: true };
        });
        neuralSaveQueue = task.catch(() => {});
        try {
            return await task;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    // Coyote Neural Ideal Sensation Space (iS) Model Persistence (<userData>/coyote_ml/neural_is_state.json)
    const getCoyoteNeuralStatePath = async () => {
        const dir = path.join(app.getPath('userData'), 'coyote_ml');
        await fs.promises.mkdir(dir, { recursive: true });
        return path.join(dir, 'neural_is_state.json');
    };

    let coyoteNeuralSaveQueue = Promise.resolve();

    ipcMain.handle('coyote:saveNeuralState', async (event, payload = null) => {
        const task = coyoteNeuralSaveQueue.then(async () => {
            const text = (payload && typeof payload.jsonText === 'string' && payload.jsonText.length > 0)
                ? payload.jsonText
                : JSON.stringify(payload || {});
            const filePath = await getCoyoteNeuralStatePath();
            const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
            try {
                await fs.promises.writeFile(tmpPath, text, 'utf8');
                await fs.promises.rename(tmpPath, filePath);
            } catch (writeErr) {
                try { await fs.promises.unlink(tmpPath); } catch (_) {}
                throw writeErr;
            }
            return { ok: true, filePath };
        });
        coyoteNeuralSaveQueue = task.catch(() => {});
        try {
            return await task;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('coyote:loadNeuralState', async () => {
        try {
            const filePath = await getCoyoteNeuralStatePath();
            const raw = await fs.promises.readFile(filePath, 'utf8');
            return JSON.parse(raw);
        } catch (_) {
            return null;
        }
    });

    ipcMain.handle('coyote:resetNeuralState', async () => {
        const task = coyoteNeuralSaveQueue.then(async () => {
            const filePath = await getCoyoteNeuralStatePath();
            try { await fs.promises.unlink(filePath); } catch (_) {}
            return { ok: true };
        });
        coyoteNeuralSaveQueue = task.catch(() => {});
        try {
            return await task;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    // Multi-Window & Child Application Window APIs
    ipcMain.handle('window:spawnChildWindow', (event, config = {}) => {
        const id = config.id || ('display_' + Date.now());
        const existingWin = childWindows.get(id);
        if (existingWin && !existingWin.isDestroyed()) {
            try { existingWin.close(); } catch (_) {}
        }
        const childWin = new BrowserWindow({
            width: config.width || 800,
            height: config.height || 600,
            x: config.x !== undefined ? config.x : undefined,
            y: config.y !== undefined ? config.y : undefined,
            minWidth: 320,
            minHeight: 180,
            ...getWindowChromeOptions(),
            fullscreenable: true,
            backgroundColor: '#080808',
            autoHideMenuBar: true,
            title: config.title || `HypnoStation Display - ${id}`,
            webPreferences: {
                preload: path.join(__dirname, 'preload.cjs'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true
            }
        });

        childWindows.set(id, childWin);
        attachWindowShortcuts(childWin);
        attachWebContentsCrashHandlers(childWin, `child:${id}`);

        childWin.on('closed', () => {
            if (childWindows.get(id) === childWin) {
                childWindows.delete(id);
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('window:childClosed', { id });
            }
        });

        const indexPath = path.join(__dirname, 'index.html');
        const encodedLayout = config.layout ? encodeURIComponent(JSON.stringify(config.layout)) : '';
        const queryParams = new URLSearchParams({
            windowType: 'child',
            windowId: id,
            initialLayout: encodedLayout
        });

        childWin.loadFile(indexPath, {
            search: queryParams.toString(),
            hash: queryParams.toString()
        });

        childWin.show();
        childWin.focus();

        return { id, bounds: childWin.getBounds() };
    });

    ipcMain.handle('window:closeChildWindows', () => {
        childWindows.forEach(win => {
            try { win.close(); } catch(e) {}
        });
        childWindows.clear();
        return true;
    });

    ipcMain.handle('window:closeChildWindow', (event, id) => {
        const win = childWindows.get(id);
        if (win) {
            try { win.close(); } catch(e) {}
            childWindows.delete(id);
            return true;
        }
        return false;
    });

    ipcMain.handle('window:getAllChildWindowsBounds', () => {
        const list = [];
        childWindows.forEach((win, id) => {
            if (!win.isDestroyed()) {
                list.push({ id, bounds: win.getBounds() });
            }
        });
        return list;
    });

    ipcMain.handle('window:minimize', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        if (win) {
            win.minimize();
            return true;
        }
        return false;
    });

    ipcMain.handle('window:maximize', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        if (win) {
            if (win.isMaximized()) {
                win.unmaximize();
                return false;
            } else {
                win.maximize();
                return true;
            }
        }
        return false;
    });

    ipcMain.handle('window:collapse', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (!isCollapsed) {
                if (mainWindow.isFullScreen()) {
                    mainWindow._isEffectiveFullScreen = false;
                    try { mainWindow.setFullScreen(false); } catch (_) {}
                }
                if (mainWindow.isMaximized()) {
                    try { mainWindow.unmaximize(); } catch (_) {}
                }
                preCollapseBounds = mainWindow.getBounds();
                isCollapsed = true;
                mainWindow.setMinimumSize(400, 56);
                mainWindow.setSize(preCollapseBounds.width, 56);
            } else {
                isCollapsed = false;
                mainWindow.setMinimumSize(400, 56);
                if (preCollapseBounds) {
                    mainWindow.setBounds(preCollapseBounds);
                } else {
                    mainWindow.setSize(1280, 800);
                }
            }
            return isCollapsed;
        }
        return false;
    });

    ipcMain.handle('window:close', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && win !== mainWindow) {
            win.close();
            return true;
        } else if (mainWindow) {
            childWindows.forEach(w => { try { w.close(); } catch(e) {} });
            childWindows.clear();
            mainWindow.close();
            return true;
        }
        return false;
    });

    ipcMain.handle('window:isMaximized', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        return win ? win.isMaximized() : false;
    });

    ipcMain.handle('window:isFullScreen', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        return win ? Boolean(win._isEffectiveFullScreen !== undefined ? win._isEffectiveFullScreen : win.isFullScreen()) : false;
    });

    ipcMain.handle('window:isCollapsed', () => {
        return isCollapsed;
    });

    ipcMain.handle('window:toggleFullscreen', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        return toggleWindowFullscreen(win);
    });

    // Legacy BridgeClient Compatibility Dispatcher
    ipcMain.handle('hypnostation-ipc', (event, payload) => {
        const arg = payload.arg;
        switch (arg) {
            case 'FCHANGE': {
                const res = mediaRepo.buildPage(payload.path || '', APP_ROOT);
                return { arg: 'FCHANGE_R', page: res };
            }
            case 'F_TAGS': {
                const tags = mediaRepo.getTags(payload.path || '');
                return { arg: 'F_TAGS_R', tags };
            }
            case 'S_TAG': {
                mediaRepo.setTag(payload.path || '', payload.tag || '');
                return { arg: 'NONE' };
            }
            case 'R_TAG': {
                mediaRepo.removeTag(payload.path || '', payload.tag || '');
                return { arg: 'NONE' };
            }
            case 'FB_TAGS': {
                const res = mediaRepo.fetchByTags(payload.tags || []);
                return { arg: 'FB_TAGS_R', files: res.files || [] };
            }
            case 'CELL_TAGS': {
                const res = mediaRepo.fetchByTags(payload.tags || []);
                return {
                    arg: 'CELL_TAGS_R',
                    cell_tags: {
                        files: res,
                        cell_index: payload.cell_index || 0
                    }
                };
            }
            case 'VIEW_COUNT': {
                const count = mediaRepo.getViewCount(payload.path || '');
                return { arg: 'VIEW_COUNT_R', path: payload.path, view_count: count };
            }
            case 'INC_VIEW_COUNT': {
                const count = mediaRepo.incrementViewCount(payload.path || '');
                return { arg: 'VIEW_COUNT_R', path: payload.path, view_count: count };
            }
            default:
                return null;
        }
    });
}

// Application Lifecycle
if (typeof app !== 'undefined' && typeof app.whenReady === 'function') {
    const gotSingleInstanceLock = (typeof app.requestSingleInstanceLock === 'function')
        ? app.requestSingleInstanceLock()
        : true;

    if (!gotSingleInstanceLock) {
        app.quit();
    } else {
        app.on('second-instance', () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.focus();
            }
        });

        app.on('child-process-gone', (event, details) => {
            const procType = details && details.type ? details.type : 'unknown';
            const reason = details && details.reason ? details.reason : 'unknown';
            const exitCode = details ? details.exitCode : null;
            console.error(`HypnoStation: Child process gone (type=${procType}, reason=${reason}, exitCode=${exitCode})`);
            if (procType === 'GPU') {
                const now = Date.now();
                gpuCrashTimestamps.push(now);
                // Retain only crashes in the last 60 seconds
                while (gpuCrashTimestamps.length > 0 && (now - gpuCrashTimestamps[0]) > 60000) {
                    gpuCrashTimestamps.shift();
                }
                // Tear down stalled media file streams so recovery starts clean
                destroyAllActiveMediaStreams();
                broadcastGpuStatus({
                    event: 'gpu-process-gone',
                    reason,
                    exitCode,
                    recentCrashCount: gpuCrashTimestamps.length,
                    timestamp: now
                });
            }
        });

        app.on('before-quit', () => {
            destroyAllActiveMediaStreams();
            activeDownloadProcesses.forEach((proc) => {
                try { proc.kill('SIGTERM'); } catch (_) {}
            });
            activeDownloadProcesses.clear();
            closeFocStimTcpSocket(true, 'app_quit');
            stopAllKeepAwakeBlockers();
            if (mediaRepo) {
                try { mediaRepo.close(); } catch (_) {}
                mediaRepo = null;
            }
        });
    }

    if (gotSingleInstanceLock) app.whenReady().then(() => {
        // 0. Register media & scoped hypno-src protocol handlers
        if (typeof protocol !== 'undefined' && protocol.handle) {
            try {
                const servicesRoot = path.resolve(__dirname, 'src', 'services');
                protocol.handle('hypno-src', async (request) => {
                    const headers = {
                        'Content-Type': 'application/javascript; charset=utf-8',
                        'Access-Control-Allow-Origin': '*',
                        'Cross-Origin-Resource-Policy': 'cross-origin'
                    };
                    try {
                        const parsedUrl = new URL(request.url);
                        if (parsedUrl.hostname !== 'services') {
                            return new Response('Forbidden', { status: 403 });
                        }
                        const rel = parsedUrl.pathname.replace(/^\/+/, '');
                        if (!/^[A-Za-z0-9_.-]+\.js$/.test(rel)) {
                            return new Response('Forbidden', { status: 403 });
                        }
                        const resolved = path.resolve(servicesRoot, rel);
                        if (!resolved.startsWith(servicesRoot + path.sep)) {
                            return new Response('Forbidden', { status: 403 });
                        }
                        const data = await fs.promises.readFile(resolved);
                        return new Response(data, { status: 200, headers });
                    } catch (_) {
                        return new Response('Not found', { status: 404 });
                    }
                });
            } catch (e) {}
            try {
                protocol.handle('media', (request) => {
                    const corsBaseHeaders = {
                        'Access-Control-Allow-Origin': '*',
                        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                        'Access-Control-Allow-Headers': '*',
                        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
                        'Cross-Origin-Resource-Policy': 'cross-origin'
                    };
                    if (request.method === 'OPTIONS') {
                        return new Response(null, { status: 204, headers: corsBaseHeaders });
                    }
                    try {
                        const filesRoot = getFilesRoot();
                        const filePath = resolveLocalMediaFullPath(request.url);
                        if (!filePath || !isPathInsideDir(filesRoot, filePath, { allowEqual: false })) {
                            return new Response('Forbidden', { status: 403, headers: corsBaseHeaders });
                        }

                        if (!fs.existsSync(filePath)) {
                            return new Response('Media file not found', { status: 404, headers: corsBaseHeaders });
                        }

                        const stat = fs.statSync(filePath);
                        if (!stat.isFile()) {
                            return new Response('Media file not found', { status: 404, headers: corsBaseHeaders });
                        }
                        const fileSize = stat.size;
                        const isHead = String(request.method || 'GET').toUpperCase() === 'HEAD';

                        const ext = path.extname(filePath).toLowerCase();
                        let mimeType = 'video/mp4';
                        if (ext === '.webm') mimeType = 'video/webm';
                        else if (ext === '.ogg' || ext === '.ogv') mimeType = 'video/ogg';
                        else if (ext === '.mp3') mimeType = 'audio/mpeg';
                        else if (ext === '.wav') mimeType = 'audio/wav';
                        else if (ext === '.m4a' || ext === '.aac') mimeType = 'audio/mp4';
                        else if (ext === '.flac') mimeType = 'audio/flac';
                        else if (ext === '.png') mimeType = 'image/png';
                        else if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
                        else if (ext === '.webp') mimeType = 'image/webp';
                        else if (ext === '.gif') mimeType = 'image/gif';

                        const range = request.headers.get('range');
                        const headers = {
                            ...corsBaseHeaders,
                            'Content-Type': mimeType,
                            'Accept-Ranges': 'bytes'
                        };
                        if (mimeType.startsWith('image/')) {
                            headers['Cache-Control'] = 'private, max-age=1800';
                        }

                        if (fileSize === 0) {
                            if (range) {
                                return new Response(null, {
                                    status: 416,
                                    headers: { ...headers, 'Content-Range': 'bytes */0' }
                                });
                            }
                            headers['Content-Length'] = '0';
                            return new Response(isHead ? null : new Uint8Array(0), { status: 200, headers });
                        }

                        if (range) {
                            const match = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
                            if (!match) {
                                return new Response(null, {
                                    status: 416,
                                    headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
                                });
                            }
                            const startRaw = match[1];
                            const endRaw = match[2];
                            let start = startRaw !== '' ? parseInt(startRaw, 10) : NaN;
                            let end = endRaw !== '' ? parseInt(endRaw, 10) : NaN;

                            if (isNaN(start) && !isNaN(end)) {
                                // Suffix byte-range request (e.g. bytes=-65536)
                                if (end <= 0) {
                                    return new Response(null, {
                                        status: 416,
                                        headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
                                    });
                                }
                                start = Math.max(0, fileSize - end);
                                end = fileSize - 1;
                            } else if (!isNaN(start)) {
                                if (start < 0 || start >= fileSize) {
                                    return new Response(null, {
                                        status: 416,
                                        headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
                                    });
                                }
                                if (isNaN(end)) {
                                    end = fileSize - 1;
                                } else {
                                    if (end < start) {
                                        return new Response(null, {
                                            status: 416,
                                            headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
                                        });
                                    }
                                    end = Math.min(end, fileSize - 1);
                                }
                            } else {
                                return new Response(null, {
                                    status: 416,
                                    headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
                                });
                            }

                            const chunkSize = (end - start) + 1;
                            headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
                            headers['Content-Length'] = chunkSize.toString();
                            const body = isHead ? null : createCancelSafeFileStream(filePath, { start, end });
                            return new Response(body, { status: 206, headers });
                        } else {
                            headers['Content-Length'] = fileSize.toString();
                            const body = isHead ? null : createCancelSafeFileStream(filePath);
                            return new Response(body, { status: 200, headers });
                        }
                    } catch (err) {
                        return new Response('Streaming Error: ' + err.message, { status: 500, headers: corsBaseHeaders });
                    }
                });
            } catch (e) {
                console.error('Failed to register media protocol handle:', e);
            }
        }
        // 1. Initialize SQLite Database with safe fallback
        const dbPath = getDbPath();
        const schemaPath = path.join(__dirname, 'src/database/schema.sql');
        try {
            mediaRepo = new MediaRepository(dbPath, fs.existsSync(schemaPath) ? schemaPath : path.join(__dirname, 'schema.sql'));
        } catch (e) {
            console.error('HypnoStation: Failed to initialize MediaRepository SQLite, creating offline fallback:', e);
            mediaRepo = new MediaRepository(':memory:', null);
        }

        // 2. Initialize Thumbnail Service
        thumbService = new ThumbnailService();

        // 2a. Configure WebBluetooth, WebSerial, and media permissions on defaultSession once at startup
        if (session && session.defaultSession) {
            try {
                if (typeof session.defaultSession.setBluetoothPairingHandler === 'function') {
                    session.defaultSession.setBluetoothPairingHandler((details, callback) => {
                        callback({ confirmed: true });
                    });
                }
                if (typeof session.defaultSession.setPermissionCheckHandler === 'function') {
                    const allowedPerms = new Set(['serial', 'bluetooth', 'media', 'mediaKeySystem', 'audioCapture', 'fullscreen']);
                    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
                        return allowedPerms.has(String(permission || ''));
                    });
                }
                if (typeof session.defaultSession.setDevicePermissionHandler === 'function') {
                    session.defaultSession.setDevicePermissionHandler((details) => {
                        const dt = details && details.deviceType ? String(details.deviceType) : '';
                        return dt === 'serial' || dt === 'bluetooth';
                    });
                }
                session.defaultSession.on('select-serial-port', (event, portList, webContents, callback) => {
                    event.preventDefault();
                    const list = Array.isArray(portList) ? portList : [];
                    // Select only the Espressif ESP32-S3 native USB CDC port (VID 0x303A). Electron may report the
                    // VID as hex ('303a' / '0x303A') or decimal ('12346'), so accept all three forms.
                    const espPort = list.find(p => {
                        const vid = String((p && p.vendorId) || '').trim().toLowerCase().replace(/^0x/, '');
                        return vid === '303a' || vid === '12346';
                    });
                    // Fall back to the only available port when exactly one exists; otherwise refuse
                    // (renderer surfaces "FOC-Stim (ESP32-S3, VID 303A) not found").
                    const chosen = espPort || (list.length === 1 ? list[0] : null);
                    callback(chosen && chosen.portId ? chosen.portId : '');
                });
            } catch (_) {}
        }

        // 2b. Redirect relative file:///.../app.asar/files/... requests in packaged builds to media://local/files/...
        if (session && session.defaultSession && session.defaultSession.webRequest) {
            try {
                session.defaultSession.webRequest.onBeforeRequest({ urls: ['file://*/*'] }, (details, callback) => {
                    try {
                        const url = details.url || '';
                        const asarMarkerIdx = url.toLowerCase().indexOf('/app.asar/files/');
                        if (asarMarkerIdx !== -1) {
                            const relAfterAsar = url.slice(asarMarkerIdx + '/app.asar/'.length);
                            return callback({ redirectURL: `media://local/${relAfterAsar}` });
                        }
                    } catch (_) {}
                    return callback({});
                });
            } catch (e) {
                console.warn('HypnoStation: Could not attach webRequest redirect for packaged media:', e);
            }
        }

        // 3. Register IPC endpoints
        registerIpcHandlers();

        // 4. Create Native Window first so the UI always opens even if disk scan takes time or encounters errors
        createWindow();

        // 5. Initial Media Discovery & Indexing (fault-tolerant, non-blocking async)
        Promise.resolve().then(() => syncAllMediaAsync()).catch((err) => {
            console.error('HypnoStation: Initial syncAllMediaAsync error:', err);
        });

        // 6. Deferred background thumbnail generation (avoids competing with initial UI/thumbnail load)
        setTimeout(() => {
            if (thumbService) {
                const existingDurations = mediaRepo ? mediaRepo.getAllDurations() : {};
                thumbService.scanAndGenerateAll(path.join(APP_ROOT, 'files/clips'), path.join(APP_ROOT, 'files/thumbs'), APP_ROOT, {
                    existingDurations,
                    onDurationProbed: (relPath, dur) => { if (mediaRepo) mediaRepo.setDuration(relPath, dur); }
                }).then(stats => {
                    if (stats.generated > 0) {
                        console.log(`HypnoStation: Generated ${stats.generated} new thumbnails.`);
                    }
                }).catch(() => {});
            }
        }, 2500);

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                createWindow();
            }
        });
    });

    app.on('window-all-closed', () => {
        destroyAllActiveMediaStreams();
        if (process.platform !== 'darwin') {
            if (mediaRepo) {
                try { mediaRepo.close(); } catch (_) {}
                mediaRepo = null;
            }
            app.quit();
        }
    });
}
