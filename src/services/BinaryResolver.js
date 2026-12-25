import fs from 'fs';
import os from 'os';
import path from 'path';

let pathAugmented = false;

const ENV_OVERRIDES = {
    ffmpeg: 'FFMPEG_PATH',
    ffprobe: 'FFPROBE_PATH',
    'yt-dlp': 'YT_DLP_PATH'
};

/**
 * Augments process.env.PATH once on macOS and Linux with common user/package-manager
 * binary directories so GUI-launched Electron builds locate ffmpeg, ffprobe, and yt-dlp.
 */
export function ensureCrossPlatformPath() {
    if (pathAugmented) return process.env.PATH || '';
    pathAugmented = true;
    if (process.platform === 'win32') return process.env.PATH || '';

    const extraDirs = [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/opt/local/bin',
        path.join(os.homedir(), '.local', 'bin')
    ];

    const currentParts = (process.env.PATH || '')
        .split(path.delimiter)
        .filter(Boolean);
    const seen = new Set(currentParts);

    for (const dir of extraDirs) {
        if (dir && !seen.has(dir)) {
            currentParts.push(dir);
            seen.add(dir);
        }
    }

    process.env.PATH = currentParts.join(path.delimiter);
    return process.env.PATH;
}

function isExecutableFile(candidate) {
    if (!candidate) return false;
    try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) return false;
        if (process.platform !== 'win32') {
            fs.accessSync(candidate, fs.constants.X_OK);
        }
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Resolves an external CLI binary ('ffmpeg', 'ffprobe', 'yt-dlp', etc.) across platforms.
 * Priority:
 *   1. Explicit env override (FFMPEG_PATH, FFPROBE_PATH, YT_DLP_PATH)
 *   2. Bundled binary in process.resourcesPath/bin
 *   3. Lookup on augmented PATH (appending .exe on win32 when needed)
 *   4. Bare binary name fallback
 */
export function resolveBinary(name) {
    if (!name) return '';
    ensureCrossPlatformPath();

    const rawName = String(name).trim();
    const key = rawName.toLowerCase().replace(/\.exe$/i, '');
    const exeSuffix = (process.platform === 'win32' && !rawName.toLowerCase().endsWith('.exe')) ? '.exe' : '';
    const fileName = rawName + exeSuffix;

    // 1. Environment variable override
    const envVar = ENV_OVERRIDES[key];
    if (envVar && process.env[envVar]) {
        const overridePath = String(process.env[envVar]).trim();
        if (isExecutableFile(overridePath)) {
            return overridePath;
        }
    }

    // 2. Bundled binary under process.resourcesPath/bin
    if (process.resourcesPath) {
        const bundled = path.join(process.resourcesPath, 'bin', fileName);
        if (isExecutableFile(bundled)) {
            return bundled;
        }
        if (exeSuffix) {
            const bundledBare = path.join(process.resourcesPath, 'bin', rawName);
            if (isExecutableFile(bundledBare)) {
                return bundledBare;
            }
        }
    }

    // 3. Lookup along augmented PATH
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
        const candidate = path.join(dir, fileName);
        if (isExecutableFile(candidate)) {
            return candidate;
        }
        if (exeSuffix) {
            const candidateBare = path.join(dir, rawName);
            if (isExecutableFile(candidateBare)) {
                return candidateBare;
            }
        }
    }

    // 4. Fallback to bare name
    return rawName;
}

/**
 * Returns the parent directory of a resolved binary (useful for yt-dlp --ffmpeg-location),
 * or '' when the binary was not resolved to an existing file path.
 */
export function getBinaryDir(name) {
    const resolved = resolveBinary(name);
    if (!resolved || (!path.isAbsolute(resolved) && !resolved.includes(path.sep) && !resolved.includes('/'))) {
        return '';
    }
    return isExecutableFile(resolved) ? path.dirname(resolved) : '';
}
