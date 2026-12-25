/**
 * BridgeClient.js
 * Universal event bridge that replaces WSClient.js.
 * Implements the standard EventTarget WebSocket interface (send, addEventListener)
 * while routing requests through Electron IPC, local MediaRepository, or fallback WebSocket.
 */

class MessageEventShim extends Event {
    data = '';
    constructor(type, eventInitDict) {
        super(type, eventInitDict);
        if (eventInitDict && eventInitDict.data !== undefined) {
            this.data = eventInitDict.data;
        }
    }
}

export class BridgeClient extends EventTarget {
    ws = null;
    electronMode = false;
    _pendingRequests = new Map();

    get readyState() {
        if (this.electronMode || (typeof window !== 'undefined' && window.mediaRepository)) {
            return 1; // 1 = WebSocket.OPEN
        }
        return this.ws ? this.ws.readyState : 1;
    }

    set onopen(fn) {
        if (typeof fn === 'function') {
            setTimeout(fn, 0);
        }
    }

    constructor(wsUrl = null) {
        super();
        this.electronMode = typeof window !== 'undefined' && Boolean(window.electronAPI);

        if (this.electronMode && window.electronAPI.onMessage) {
            window.electronAPI.onMessage((msg) => {
                this._dispatch(msg);
            });
        } else if (wsUrl && typeof WebSocket !== 'undefined') {
            this._initWebSocket(wsUrl);
        }
    }

    _initWebSocket(url) {
        try {
            this.ws = new WebSocket(url);
            this.ws.onmessage = (event) => {
                let e = new MessageEventShim('message', { data: event.data });
                this.dispatchEvent(e);
            };
            this.ws.onerror = (err) => console.warn('BridgeClient: WebSocket error:', err);
        } catch (e) {
            console.warn('BridgeClient: Could not initialize WebSocket, using local mode:', e);
        }
    }

    /**
     * Sends a JSON string payload (WebSocket API compatibility).
     */
    async send(dataStr) {
        let payload = null;
        try {
            payload = typeof dataStr === 'string' ? JSON.parse(dataStr) : dataStr;
        } catch (e) {
            console.error('BridgeClient: Invalid JSON payload:', dataStr);
            return;
        }

        const arg = payload.arg;

        // 1. Electron IPC mode
        if (this.electronMode && window.electronAPI.dispatch) {
            const response = await window.electronAPI.dispatch(payload);
            if (response) {
                this._dispatch(response);
            }
            return;
        }

        // 2. In-browser / In-memory MediaRepository mode
        if (typeof window !== 'undefined' && window.mediaRepository) {
            const response = this._handleLocalRepository(payload);
            if (response) {
                this._dispatch(response);
            }
            return;
        }

        // 3. Fallback to active WebSocket
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(typeof dataStr === 'string' ? dataStr : JSON.stringify(dataStr));
            return;
        }

        // 4. Offline / standalone fallback
        const mockResponse = this._handleMockFallback(payload);
        if (mockResponse) {
            this._dispatch(mockResponse);
        }
    }

    /**
     * Modern Promise-based request-response helper.
     */
    request(arg, params = {}, expectedReplyArg = null, dataKey = null) {
        return new Promise((resolve) => {
            const handler = (event) => {
                try {
                    const parsed = JSON.parse(event.data);
                    if (!expectedReplyArg || parsed.arg === expectedReplyArg) {
                        this.removeEventListener('message', handler);
                        resolve(dataKey ? parsed[dataKey] : parsed);
                    }
                } catch (e) {}
            };
            this.addEventListener('message', handler);
            this.send(JSON.stringify({ arg, ...params }));

            // 5 second safety timeout
            setTimeout(() => {
                this.removeEventListener('message', handler);
                resolve(null);
            }, 5000);
        });
    }

    _dispatch(dataObj) {
        const str = typeof dataObj === 'string' ? dataObj : JSON.stringify(dataObj);
        let event;
        if (typeof MessageEvent !== 'undefined') {
            event = new MessageEvent('message', { data: str });
        } else {
            event = new MessageEventShim('message', { data: str });
        }
        this.dispatchEvent(event);
    }

    _handleLocalRepository(payload) {
        const repo = window.mediaRepository;
        const arg = payload.arg;

        switch (arg) {
            case 'FCHANGE': {
                const res = repo.buildPage(payload.path || '');
                return { arg: 'FCHANGE_R', page: res };
            }
            case 'F_TAGS': {
                const tags = repo.getTags(payload.path || '');
                return { arg: 'F_TAGS_R', tags };
            }
            case 'S_TAG': {
                repo.setTag(payload.path || '', payload.tag || '');
                return { arg: 'NONE' };
            }
            case 'R_TAG': {
                repo.removeTag(payload.path || '', payload.tag || '');
                return { arg: 'NONE' };
            }
            case 'FB_TAGS': {
                const res = repo.fetchByTags(payload.tags || []);
                return { arg: 'FB_TAGS_R', files: res.files || [] };
            }
            case 'CELL_TAGS': {
                const res = repo.fetchByTags(payload.tags || []);
                return {
                    arg: 'CELL_TAGS_R',
                    cell_tags: {
                        files: res,
                        cell_index: payload.cell_index || 0
                    }
                };
            }
            default:
                return null;
        }
    }

    _handleMockFallback(payload) {
        const cachedClips = (typeof window !== 'undefined' && window.dataService) ? window.dataService.getCachedMedia('clip') : [];
        switch (payload.arg) {
            case 'FCHANGE':
                return { arg: 'FCHANGE_R', page: { files: cachedClips, dirs: [] } };
            case 'F_TAGS':
                return { arg: 'F_TAGS_R', tags: [] };
            case 'FB_TAGS':
                return { arg: 'FB_TAGS_R', files: cachedClips };
            case 'CELL_TAGS':
                return { arg: 'CELL_TAGS_R', cell_tags: { files: { files: cachedClips, dirs: [] }, cell_index: payload.cell_index || 0 } };
            default:
                return null;
        }
    }
}
