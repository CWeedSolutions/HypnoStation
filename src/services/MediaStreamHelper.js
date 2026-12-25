import fs from 'fs';

const activeMediaStreams = new Set();

export function getActiveMediaStreamCount() {
    return activeMediaStreams.size;
}

export function destroyAllActiveMediaStreams() {
    for (const s of Array.from(activeMediaStreams)) {
        try { s.destroy(); } catch (_) {}
    }
    activeMediaStreams.clear();
}

/**
 * Demand-driven, cancel-safe ReadableStream over a local file with strict pull() backpressure.
 * Prevents multi-cell <video> open-ended Range requests from reading entire multi-hundred-MB files
 * into Electron main-process RAM at full disk speed.
 */
export function createCancelSafeFileStream(filePath, options = {}) {
    let nodeStream = null;
    let closed = false;
    const cleanupStream = () => {
        if (nodeStream) {
            activeMediaStreams.delete(nodeStream);
            try { nodeStream.destroy(); } catch (_) {}
            nodeStream = null;
        }
    };
    const queuingStrategy = (typeof ByteLengthQueuingStrategy === 'function')
        ? new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 })
        : { highWaterMark: 2 };

    return new ReadableStream({
        start(controller) {
            try {
                nodeStream = fs.createReadStream(filePath, {
                    highWaterMark: 256 * 1024,
                    ...options
                });
                activeMediaStreams.add(nodeStream);
                // Pause immediately so disk reads are strictly demand-driven via pull() backpressure
                nodeStream.pause();
            } catch (err) {
                closed = true;
                cleanupStream();
                try { controller.error(err); } catch (_) {}
                return;
            }
            nodeStream.on('data', (chunk) => {
                if (closed) return;
                try {
                    const buf = Buffer.isBuffer(chunk)
                        ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                        : new Uint8Array(chunk);
                    controller.enqueue(buf);
                    if (nodeStream && controller.desiredSize !== null && controller.desiredSize <= 0) {
                        nodeStream.pause();
                    }
                } catch (_) {
                    closed = true;
                    cleanupStream();
                }
            });
            nodeStream.on('end', () => {
                if (closed) return;
                closed = true;
                if (nodeStream) {
                    activeMediaStreams.delete(nodeStream);
                    nodeStream = null;
                }
                try { controller.close(); } catch (_) {}
            });
            nodeStream.on('error', (err) => {
                if (closed) return;
                closed = true;
                cleanupStream();
                try { controller.error(err); } catch (_) {}
            });
            nodeStream.on('close', () => {
                if (nodeStream) {
                    activeMediaStreams.delete(nodeStream);
                    nodeStream = null;
                }
                if (!closed) {
                    closed = true;
                    try { controller.close(); } catch (_) {}
                }
            });
        },
        pull() {
            if (!closed && nodeStream && !nodeStream.destroyed) {
                try { nodeStream.resume(); } catch (_) {}
            }
        },
        cancel() {
            closed = true;
            cleanupStream();
        }
    }, queuingStrategy);
}
