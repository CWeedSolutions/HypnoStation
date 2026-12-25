import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { resolveBinary } from './BinaryResolver.js';

/**
 * ThumbnailService.js
 * Asynchronous video thumbnail generation service for HypnoStation.
 * Uses ffmpeg with fast input seeking and Lanczos aspect-preserving scaling to extract crisp preview frames.
 */
/**
 * Deterministic 32-bit FNV-1a hex hash of a canonical normalized relative media path.
 * Pure JS so both the Electron main process (ThumbnailService) and sandboxed renderer
 * (video_browser) compute identical collision-free thumbnail filenames across subfolders.
 */
export function normalizeMediaRelativePath(filePath, baseRoot = null) {
    if (!filePath) return '';
    let rel = String(filePath);
    if (baseRoot && path.isAbsolute(rel)) {
        rel = path.relative(baseRoot, rel);
    }
    rel = rel.replace(/[\\/]+/g, '/').replace(/^\.?\//, '');
    const lower = rel.toLowerCase();
    const filesIdx = lower.indexOf('/files/');
    if (filesIdx !== -1) {
        rel = rel.slice(filesIdx + 1);
    }
    return rel;
}

export function hashMediaRelativePath(relPath) {
    const input = normalizeMediaRelativePath(relPath).toLowerCase();
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export class ThumbnailService {
    ffmpegPath = 'ffmpeg';
    ffprobePath = 'ffprobe';
    thumbWidth = 360;
    thumbHeight = -2;
    maxConcurrent = 2;
    _activeJobs = 0;
    _queue = [];
    _ffmpegAvailable = null;

    constructor(options = {}) {
        this.ffmpegPath = options.ffmpegPath || resolveBinary('ffmpeg');
        this.ffprobePath = options.ffprobePath || resolveBinary('ffprobe');
        if (options.width) this.thumbWidth = options.width;
        if (options.height !== undefined) this.thumbHeight = options.height;
        if (options.concurrency) this.maxConcurrent = options.concurrency;

        this._detectFfmpeg();
    }

    /**
     * Probes media duration in seconds using ffprobe (gracefully returns null if ffprobe is unavailable).
     * Used during thumbnailing/scanning to populate the SQLite media_items.duration column.
     * @param {string} mediaPath
     * @returns {Promise<number|null>}
     */
    probeDuration(mediaPath) {
        return new Promise((resolve) => {
            if (!mediaPath || !fs.existsSync(mediaPath)) return resolve(null);
            const args = [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                mediaPath
            ];
            execFile(this.ffprobePath, args, { timeout: 6000, windowsHide: true }, (err, stdout) => {
                if (err || !stdout) return resolve(null);
                const sec = parseFloat(String(stdout).trim());
                if (Number.isFinite(sec) && sec > 0) {
                    return resolve(Number(sec.toFixed(2)));
                }
                resolve(null);
            });
        });
    }

    _detectFfmpeg() {
        execFile(this.ffmpegPath, ['-version'], { windowsHide: true }, (err) => {
            this._ffmpegAvailable = !err;
            if (err) {
                console.warn('ThumbnailService: ffmpeg not detected on system path. Thumbnail generation will be disabled until ffmpeg is installed.');
            }
        });
    }

    /**
     * Derives a collision-free thumbnail path for a given clip file by hashing its
     * canonical normalized relative path (e.g. "files/clips/sub/intro.mp4" -> "files/thumbs/intro_<hash8>.png").
     */
    getThumbPath(videoFilePath, thumbsDir = 'files/thumbs', baseRoot = null) {
        const relPath = normalizeMediaRelativePath(videoFilePath, baseRoot);
        const basename = path.basename(relPath || String(videoFilePath || ''));
        const dotIdx = basename.lastIndexOf('.');
        const nameWithoutExt = dotIdx > 0 ? basename.slice(0, dotIdx) : basename;
        const pathHash = hashMediaRelativePath(relPath);
        return path.join(thumbsDir, `${nameWithoutExt}_${pathHash}.png`).replace(/\\/g, '/');
    }

    /**
     * Generates a single thumbnail if it does not already exist.
     * Places -ss before -i for fast demuxer keyframe seeking and uses Lanczos scaling.
     * @returns {Promise<boolean>}
     */
    generateThumbnail(videoPath, outputPath, width = this.thumbWidth, height = this.thumbHeight, timestamp = '00:00:01') {
        return new Promise((resolve) => {
            if (fs.existsSync(outputPath)) {
                return resolve(true); // Already exists
            }

            const targetDir = path.dirname(outputPath);
            if (!fs.existsSync(targetDir)) {
                fs.mkdirSync(targetDir, { recursive: true });
            }

            const scaleHeight = (typeof height === 'number' && height > 0) ? height : -2;
            const scaleFilter = `scale=w=${width}:h=${scaleHeight}:flags=lanczos`;

            const task = () => {
                const buildArgs = (ts) => [
                    '-ss', ts,
                    '-i', videoPath,
                    '-frames:v', '1',
                    '-vf', scaleFilter,
                    '-hide_banner',
                    '-loglevel', 'error',
                    '-y',
                    outputPath
                ];

                const finish = (ok) => {
                    this._activeJobs--;
                    this._processQueue();
                    resolve(ok);
                };

                execFile(this.ffmpegPath, buildArgs(timestamp), { windowsHide: true }, (err) => {
                    if (!err && fs.existsSync(outputPath)) {
                        return finish(true);
                    }
                    // Fallback to the very first frame for clips shorter than the requested timestamp
                    if (timestamp !== '00:00:00') {
                        execFile(this.ffmpegPath, buildArgs('00:00:00'), { windowsHide: true }, (fallbackErr) => {
                            if (fallbackErr || !fs.existsSync(outputPath)) {
                                console.warn(`ThumbnailService: Failed to generate thumbnail for ${videoPath}:`, (fallbackErr || err || new Error('Output file not created')).message);
                                return finish(false);
                            }
                            finish(true);
                        });
                        return;
                    }
                    console.warn(`ThumbnailService: Failed to generate thumbnail for ${videoPath}:`, (err || new Error('Output file not created')).message);
                    finish(false);
                });
            };

            this._enqueue(task);
        });
    }

    _enqueue(task) {
        if (this._activeJobs < this.maxConcurrent) {
            this._activeJobs++;
            task();
        } else {
            this._queue.push(task);
        }
    }

    _processQueue() {
        if (this._queue.length > 0 && this._activeJobs < this.maxConcurrent) {
            this._activeJobs++;
            const next = this._queue.shift();
            next();
        }
    }

    /**
     * Recursively scans clips asynchronously and generates thumbnails for any clip missing a thumbnail
     * without blocking the main event loop.
     * @param {string} clipsDir
     * @param {string} thumbsDir
     * @param {string|null} baseRoot
     * @returns {Promise<{total: number, generated: number, skipped: number}>}
     */
    async scanAndGenerateAll(clipsDir = 'files/clips', thumbsDir = 'files/thumbs', baseRoot = null, options = {}) {
        if (!fs.existsSync(clipsDir)) {
            return { total: 0, generated: 0, skipped: 0, probedDurations: 0 };
        }

        const videoExts = new Set(['.webm', '.mp4', '.mkv', '.mov', '.avi']);
        const clips = [];

        const scan = async (dir) => {
            let entries = [];
            try {
                entries = await fs.promises.readdir(dir, { withFileTypes: true });
            } catch (_) {
                return;
            }
            for (const entry of entries) {
                if (!entry.name || entry.name.startsWith('.') || entry.name.startsWith('.tmp_') || entry.name.startsWith('.hypnostation_transcode_')) {
                    continue;
                }
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await scan(fullPath);
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (videoExts.has(ext)) {
                        clips.push(fullPath);
                    }
                }
            }
        };

        await scan(clipsDir);

        let generated = 0;
        let skipped = 0;
        let probedDurations = 0;
        const onDurationProbed = typeof options.onDurationProbed === 'function' ? options.onDurationProbed : null;
        const existingDurations = options.existingDurations || null;

        for (const clip of clips) {
            const thumbPath = this.getThumbPath(clip, thumbsDir, baseRoot);
            if (fs.existsSync(thumbPath)) {
                skipped++;
            } else {
                const success = await this.generateThumbnail(clip, thumbPath);
                if (success) generated++;
            }
            if (onDurationProbed) {
                const relPath = normalizeMediaRelativePath(clip, baseRoot);
                const knownDur = existingDurations ? Number(existingDurations[relPath] || 0) : 0;
                if (knownDur <= 0) {
                    const dur = await this.probeDuration(clip);
                    if (dur && dur > 0) {
                        probedDurations++;
                        try { onDurationProbed(relPath, dur); } catch (_) {}
                    }
                }
            }
        }

        return { total: clips.length, generated, skipped, probedDurations };
    }
}
