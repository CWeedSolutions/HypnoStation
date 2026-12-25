/**
 * FocStimTcpKeepaliveBridge.js
 * Out-of-renderer monotonic TCP session signer and bounded watchdog keepalive repeater
 * for Electron Main Process (`main.js`).
 *
 * Why this exists:
 *   The FOC-Stim V4 ESP32-S3 hardware watchdog disarms and latches if it sees silence while armed
 *   (220 ms in legacy v3.2 firmware, 450 ms soft / 1500 ms hard in hardened firmware).
 *   On Windows, Electron renderer timers (`setInterval`) freeze completely during native window
 *   drag/resize loops (`WM_ENTERSIZEMOVE`), file dialogs, `<select>` popups, heavy video seeks,
 *   or GC/Vue spikes. Running the monotonic `seq` + HMAC signer and a bounded 50 ms repeater in
 *   the Electron Main Process keeps the hardware fed through brief renderer stalls while still
 *   enforcing a strict fail-safe disarm if the renderer hangs for > maxRendererStallMs (2500 ms)
 *   or crashes.
 */

import {
    attachFocStimSessionMac,
    FOCSTIM_CORE_MACRO_KEYS,
    FOCSTIM_EVENT_FLAGS
} from './FocStimProtocol.js';

export class FocStimTcpKeepaliveBridge {
    constructor(options = {}) {
        this.repeatIntervalMs = Math.max(20, Number(options.repeatIntervalMs) || 50);
        this.stallThresholdMs = Math.max(40, Number(options.stallThresholdMs) || 75);
        this.maxRendererStallMs = Math.max(300, Number(options.maxRendererStallMs) || 2500);
        this._writeFn = typeof options.writeFn === 'function' ? options.writeFn : null;
        this._isWritableFn = typeof options.isWritableFn === 'function' ? options.isWritableFn : null;
        this._nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
        this._onAutoDisarm = typeof options.onAutoDisarm === 'function' ? options.onAutoDisarm : null;

        this.sessionKey = '';
        this.sessionSeq = 0;
        this.lastRendererFrameMs = 0;
        this.armedKeepalivePayload = null;
        this.keepaliveFramesSent = 0;
        this._timer = null;
    }

    setTransport(writeFn, isWritableFn) {
        this._writeFn = typeof writeFn === 'function' ? writeFn : null;
        this._isWritableFn = typeof isWritableFn === 'function' ? isWritableFn : null;
    }

    isWritable() {
        if (!this._writeFn) return false;
        if (this._isWritableFn) return Boolean(this._isWritableFn());
        return true;
    }

    setSession(sessionKey = '', initialSeq = 0) {
        this.stopRepeater();
        this.sessionKey = String(sessionKey || '');
        this.sessionSeq = (Number(initialSeq) >>> 0) || 0;
        this.lastRendererFrameMs = 0;
        this.armedKeepalivePayload = null;
        this.keepaliveFramesSent = 0;
    }

    reset() {
        this.stopRepeater();
        this.sessionKey = '';
        this.sessionSeq = 0;
        this.lastRendererFrameMs = 0;
        this.armedKeepalivePayload = null;
    }

    stopRepeater() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
    }

    _ensureRepeaterRunning() {
        if (this._timer || !this.armedKeepalivePayload) return;
        this._timer = setInterval(() => {
            this.stepKeepalive(this._nowFn());
        }, this.repeatIntervalMs);
        if (this._timer && typeof this._timer.unref === 'function') {
            this._timer.unref();
        }
    }

    _buildKeepaliveSnapshot(obj) {
        if (!obj || typeof obj !== 'object') return null;
        if (obj.type === 'macro') {
            const snap = {};
            for (const k of FOCSTIM_CORE_MACRO_KEYS) {
                if (obj[k] !== undefined) snap[k] = obj[k];
            }
            // Clear one-shot transient edge flags so keepalive repeats never re-fire accents
            if (typeof snap.flags === 'number') {
                snap.flags = (snap.flags & ~(
                    FOCSTIM_EVENT_FLAGS.FLAG_STUTTER_TICK |
                    FOCSTIM_EVENT_FLAGS.FLAG_AUDIO_TRANSIENT_ACCENT
                )) >>> 0;
            }
            return snap;
        }
        if (obj.type === 'voices') {
            const snap = { ...obj };
            delete snap.seq;
            delete snap.mac;
            return snap;
        }
        return null;
    }

    _signAndWrite(payloadObj) {
        if (!this.isWritable()) {
            return { ok: false, error: 'FOC-Stim TCP socket is not connected' };
        }
        const cleanObj = { ...payloadObj };
        delete cleanObj.seq;
        delete cleanObj.mac;

        let wireObj = cleanObj;
        if (this.sessionKey) {
            this.sessionSeq = (this.sessionSeq + 1) >>> 0;
            wireObj = attachFocStimSessionMac(cleanObj, this.sessionKey, this.sessionSeq);
        }
        const line = `${JSON.stringify(wireObj)}\n`;
        try {
            this._writeFn(line);
            return { ok: true, line, seq: this.sessionSeq };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    }

    /**
     * Accepts a renderer-generated unsigned JSON command string or plain object,
     * attaches the next monotonic session `seq` + `mac`, writes it to the TCP socket,
     * and updates the bounded armed keepalive cache.
     */
    sendFromRenderer(unsignedJsonOrObj) {
        let obj = unsignedJsonOrObj;
        if (typeof unsignedJsonOrObj === 'string') {
            try {
                obj = JSON.parse(unsignedJsonOrObj.trim());
            } catch (err) {
                return { ok: false, error: `Invalid FOC-Stim JSON payload: ${err.message}` };
            }
        }
        if (!obj || typeof obj !== 'object' || !obj.type) {
            return { ok: false, error: 'Missing FOC-Stim JSON command type' };
        }

        const nowMs = this._nowFn();
        this.lastRendererFrameMs = nowMs;

        const type = String(obj.type).toLowerCase();
        const isStreamFrame = (type === 'macro' || type === 'voices');
        const wantsDisarm = (type === 'disarm') || (isStreamFrame && !obj.armed);

        if (wantsDisarm) {
            this.armedKeepalivePayload = null;
            this.stopRepeater();
        } else if (isStreamFrame && obj.armed) {
            this.armedKeepalivePayload = this._buildKeepaliveSnapshot(obj);
            this._ensureRepeaterRunning();
        }

        return this._signAndWrite(obj);
    }

    /**
     * Immediately cancels any armed keepalive and sends a signed disarm (or raw disarm if no session key).
     */
    sendEmergencyDisarm() {
        this.armedKeepalivePayload = null;
        this.stopRepeater();
        if (!this.isWritable()) {
            return { ok: false, error: 'FOC-Stim TCP socket is not connected' };
        }
        if (this.sessionKey) {
            return this._signAndWrite({ type: 'disarm' });
        }
        try {
            this._writeFn('disarm\n');
            return { ok: true, line: 'disarm\n' };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    }

    /**
     * Periodic main-process keepalive step. Repeats the last armed frame with a fresh
     * monotonic seq + MAC if the renderer has stalled between `stallThresholdMs` and
     * `maxRendererStallMs`. If the renderer remains stalled beyond `maxRendererStallMs`,
     * fails safe by sending an explicit signed disarm.
     */
    stepKeepalive(nowMs = this._nowFn()) {
        if (!this.armedKeepalivePayload) {
            this.stopRepeater();
            return { action: 'idle' };
        }
        if (!this.isWritable()) {
            this.armedKeepalivePayload = null;
            this.stopRepeater();
            return { action: 'disconnected' };
        }
        const gapMs = Math.max(0, nowMs - (this.lastRendererFrameMs || 0));
        if (gapMs < this.stallThresholdMs) {
            return { action: 'fresh', gapMs };
        }
        if (gapMs > this.maxRendererStallMs) {
            const res = this.sendEmergencyDisarm();
            if (this._onAutoDisarm) {
                try { this._onAutoDisarm(gapMs); } catch (_) {}
            }
            return { action: 'fail_safe_disarm', gapMs, ...res };
        }
        const res = this._signAndWrite(this.armedKeepalivePayload);
        if (res.ok) {
            this.keepaliveFramesSent++;
        }
        return { action: 'keepalive_sent', gapMs, ...res };
    }
}

export default FocStimTcpKeepaliveBridge;
