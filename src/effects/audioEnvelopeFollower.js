/**
 * audioEnvelopeFollower.js
 * Shared Real-Time WebAudio RMS Envelope & Vocal/Heartbeat Transient Follower.
 *
 * Samples active Jukebox / Media WebAudio buses at 40 Hz (25ms sub-frame resolution)
 * and broadcasts normalized amplitude envelopes ([0.0, 1.0]), 4x25ms sub-frame arrays,
 * and onset transient triggers across:
 *   1. Coyote 3.0 Tactile Synthesizer (25ms sub-frame amplitude & frequency ripple + transient crests)
 *   2. Breathing Vignette (audio-reactive peripheral aperture pulsing)
 *   3. Chromatic Pulse (vocal/bass saturation & contrast bloom)
 *   4. Subliminal Flash Layer ('audio_peak' vocal/heartbeat transient flash trigger)
 *
 * Includes a realistic biomimetic vocal/heartbeat cadence generator fallback when testing
 * in the standalone Coyote 3.0 Studio or Virtual Sandbox without active WebAudio tracks.
 */

export class audioEnvelopeFollower {
    running = false;
    _timer = null;
    _audioCtx = null;
    _analyser = null;
    _timeDomainBuf = null;
    _connectedNodes = new WeakSet();

    // Live Envelope State
    rmsRaw = 0.0;
    rmsNormalized = 0.0;        // Smoothed [0.0, 1.0] envelope
    slowBaseline = 0.0;         // Slow moving average for onset/transient detection
    peakHold = 0.18;            // Adaptive AGC peak reference
    subFrameEnvelope = [0, 0, 0, 0]; // Rolling 4 x 25ms sub-frame values in [0.0, 1.0]
    inTransientPeak = false;

    // Configuration
    gainSensitivity = 1.85;
    transientThreshold = 0.16;
    transientCooldownMs = 950;
    syntheticFallbackEnabled = true;
    inBlackoutOrMuted = false;

    _lastTransientAt = 0;
    _startTimeMs = 0;
    _subscribers = new Map();   // key -> { onTick, onTransient }

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        if (options.gainSensitivity !== undefined) {
            this.gainSensitivity = Math.max(0.2, Math.min(5.0, Number(options.gainSensitivity) || 1.85));
        }
        if (options.transientThreshold !== undefined) {
            this.transientThreshold = Math.max(0.05, Math.min(0.60, Number(options.transientThreshold) || 0.16));
        }
        if (options.transientCooldownMs !== undefined) {
            this.transientCooldownMs = Math.max(250, Math.min(10000, Number(options.transientCooldownMs) || 950));
        }
        if (options.syntheticFallbackEnabled !== undefined) {
            this.syntheticFallbackEnabled = Boolean(options.syntheticFallbackEnabled);
        }
    }

    /**
     * Attaches to a WebAudio AudioContext and creates the shared AnalyserNode tap.
     */
    attachAudioContext(audioCtx) {
        if (!audioCtx || typeof audioCtx.createAnalyser !== 'function') return null;
        if (this._audioCtx === audioCtx && this._analyser) {
            return this._analyser;
        }
        try {
            this._audioCtx = audioCtx;
            this._analyser = audioCtx.createAnalyser();
            this._analyser.fftSize = 256;
            this._analyser.smoothingTimeConstant = 0.55;
            this._timeDomainBuf = new Float32Array(this._analyser.fftSize);
            return this._analyser;
        } catch (err) {
            void err;
            return null;
        }
    }

    /**
     * Connects a WebAudio GainNode or SourceNode into the shared AnalyserNode without altering destination routing.
     */
    connectAudioNode(node, audioCtx = null) {
        if (!node || typeof node.connect !== 'function') return false;
        const ctx = audioCtx || node.context || this._audioCtx;
        const analyser = this.attachAudioContext(ctx);
        if (!analyser) return false;
        if (this._connectedNodes.has(node)) return true;
        try {
            node.connect(analyser);
            this._connectedNodes.add(node);
            if (!this.running) {
                this.start();
            }
            return true;
        } catch (err) {
            void err;
            return false;
        }
    }

    /**
     * Registers a named subscriber for 25ms envelope ticks and/or vocal/heartbeat transient peaks.
     */
    subscribe(id, handlers = {}) {
        if (!id) return;
        this._subscribers.set(String(id), {
            onTick: typeof handlers.onTick === 'function' ? handlers.onTick : null,
            onTransient: typeof handlers.onTransient === 'function' ? handlers.onTransient : null
        });
        if (handlers.autoStart && !this.running && this._subscribers.size > 0) {
            this.start();
        }
    }

    unsubscribe(id) {
        this._subscribers.delete(String(id));
    }

    start(nowMs = Date.now()) {
        if (this.running) return;
        this.running = true;
        this._startTimeMs = nowMs;
        if (this._timer) clearInterval(this._timer);
        this._timer = setInterval(() => {
            this.stepTick(Date.now());
        }, 25);
        if (this._timer && typeof this._timer.unref === "function") {
            this._timer.unref();
        }
        this.stepTick(nowMs);
    }

    stop() {
        this.running = false;
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        this.rmsRaw = 0;
        this.rmsNormalized = 0;
        this.subFrameEnvelope = [0, 0, 0, 0];
        this.inTransientPeak = false;
    }

    /**
     * Allows external injection of an instantaneous audio RMS sample (0..1) or testing in Node.
     */
    injectSample(rawLevel01, nowMs = Date.now()) {
        const clean = Math.max(0, Math.min(1, Number(rawLevel01) || 0));
        return this._processRawRms(clean, nowMs);
    }

    _sampleWebAudioRms() {
        if (!this._analyser || !this._timeDomainBuf) return null;
        if (this._audioCtx && this._audioCtx.state === 'suspended') return null;
        try {
            if (typeof this._analyser.getFloatTimeDomainData === 'function') {
                this._analyser.getFloatTimeDomainData(this._timeDomainBuf);
                let sumSq = 0;
                const len = this._timeDomainBuf.length;
                for (let i = 0; i < len; i++) {
                    const s = this._timeDomainBuf[i];
                    sumSq += s * s;
                }
                const rms = Math.sqrt(sumSq / Math.max(1, len));
                // Return explicit 0 (not null) for silence on an attached, active WebAudio graph
                // so real audio silence never triggers the synthetic heartbeat fallback.
                return rms > 0.0008 ? rms : 0;
            }
        } catch (err) {
            void err;
        }
        return null;
    }

    _computeSyntheticCadenceRms(nowMs = Date.now()) {
        if (!this._startTimeMs) this._startTimeMs = nowMs;
        const t = Math.max(0, (nowMs - this._startTimeMs) / 1000);
        // Combines a 0.85 Hz lub-dub cardiac double-pulse with a 0.22 Hz vocal-phrase envelope
        const beatPhase = (t * 0.85) % 1.0;
        const lub = Math.exp(-Math.pow((beatPhase - 0.14) / 0.055, 2)) * 0.65;
        const dub = Math.exp(-Math.pow((beatPhase - 0.30) / 0.045, 2)) * 0.42;
        const vocalPhrase = 0.22 + 0.20 * (0.5 + 0.5 * Math.sin(t * 2 * Math.PI * 0.22));
        return Math.min(1.0, vocalPhrase + lub + dub);
    }

    _processRawRms(rawRms, nowMs = Date.now()) {
        this.rmsRaw = rawRms;
        // Adaptive peak-hold AGC with gentle decay
        if (rawRms > this.peakHold) {
            this.peakHold = this.peakHold * 0.65 + rawRms * 0.35;
        } else {
            this.peakHold = Math.max(0.14, this.peakHold * 0.996);
        }

        const targetNorm = Math.max(0, Math.min(1, (rawRms / Math.max(0.12, this.peakHold)) * (this.gainSensitivity * 0.55)));
        // Fast attack (0.48), smooth release (0.18)
        const alpha = targetNorm > this.rmsNormalized ? 0.48 : 0.18;
        this.rmsNormalized = Number((this.rmsNormalized + alpha * (targetNorm - this.rmsNormalized)).toFixed(4));

        // Slow baseline for vocal emphasis / heartbeat transient detection
        this.slowBaseline = Number((this.slowBaseline * 0.92 + this.rmsNormalized * 0.08).toFixed(4));

        // Push into rolling 4x25ms sub-frame buffer
        this.subFrameEnvelope = [
            this.subFrameEnvelope[1],
            this.subFrameEnvelope[2],
            this.subFrameEnvelope[3],
            this.rmsNormalized
        ];

        const deltaAboveBaseline = this.rmsNormalized - this.slowBaseline;
        const canFireTransient = (nowMs - this._lastTransientAt) >= this.transientCooldownMs;
        this.inTransientPeak = false;

        if (deltaAboveBaseline >= this.transientThreshold && this.rmsNormalized >= 0.28 && canFireTransient) {
            this._lastTransientAt = nowMs;
            this.inTransientPeak = true;
        }

        const snapshot = this.getSnapshot();
        this._subscribers.forEach((sub) => {
            if (sub.onTick) {
                try { sub.onTick(snapshot); } catch (e) { void e; }
            }
            if (this.inTransientPeak && sub.onTransient) {
                try { sub.onTransient(snapshot); } catch (e) { void e; }
            }
        });
        return snapshot;
    }

    setMutedOrInDrop(muted) {
        this.inBlackoutOrMuted = Boolean(muted);
        if (this.inBlackoutOrMuted) {
            this.rmsRaw = 0;
            this.rmsNormalized = 0;
            this.subFrameEnvelope = [0, 0, 0, 0];
            this.inTransientPeak = false;
        }
    }

    stepTick(nowMs = Date.now()) {
        if (this.inBlackoutOrMuted) {
            return this._processRawRms(0, nowMs);
        }
        let sampled = this._sampleWebAudioRms();
        if (sampled === null) {
            sampled = this.syntheticFallbackEnabled ? this._computeSyntheticCadenceRms(nowMs) : 0;
        }
        return this._processRawRms(sampled, nowMs);
    }

    getSnapshot() {
        return {
            rmsNormalized: this.rmsNormalized,
            subFrameEnvelope: [...this.subFrameEnvelope],
            inTransientPeak: this.inTransientPeak,
            slowBaseline: this.slowBaseline
        };
    }
}

let _sharedAudioEnvelopeInstance = null;

export function getSharedAudioEnvelopeFollower(options = {}) {
    if (typeof window !== 'undefined' && window.__hypnostationAudioEnvelopeFollower instanceof audioEnvelopeFollower) {
        _sharedAudioEnvelopeInstance = window.__hypnostationAudioEnvelopeFollower;
    }
    if (!_sharedAudioEnvelopeInstance) {
        _sharedAudioEnvelopeInstance = new audioEnvelopeFollower(options);
        if (typeof window !== 'undefined') {
            window.__hypnostationAudioEnvelopeFollower = _sharedAudioEnvelopeInstance;
        }
    }
    return _sharedAudioEnvelopeInstance;
}

export default audioEnvelopeFollower;
