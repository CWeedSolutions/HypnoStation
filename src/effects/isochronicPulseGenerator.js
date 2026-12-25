/**
 * isochronicPulseGenerator.js
 * Neural Auditory Entrainment, 360° Cranial Orbit & Acoustic Bed Synthesizer
 *
 * Supports three cortical entrainment synthesis modes:
 * - 'isochronic': Monaural amplitude-modulated pulses (effective over speakers or headphones).
 * - 'binaural': True stereo-split dual-oscillator binaural beats (Left = f0 - df/2, Right = f0 + df/2)
 *   producing subcortical superior olivary phase-locking (best for Delta/Theta with stereo headphones).
 * - 'hybrid': Combines stereo-split binaural frequency offsets with gentle amplitude modulation.
 *
 * Supports 360° Cranial Orbit Trajectories (`orbitEnabled`):
 * - Revolves the auditory field 360° around the listener's head (Forehead -> Right Temple ->
 *   Occipital Back of Skull -> Left Temple) using a hybrid 3D HRTF `PannerNode` + Pinna Front/Back
 *   acoustic shadow shelf (`pinnaFilter`) + stereo azimuthal balance so true binaural beats retain
 *   their dichotic Left/Right frequency lock while orbiting around the cranium.
 * - Can phase-lock 1:1 to `harmonicGridSync` (`orbitSyncHarmony`) so 1 full respiratory cycle
 *   completes 1 full 360° cranial revolution (inhaling across the front, exhaling around the back).
 *
 * Also synthesizes a continuous WebAudio acoustic noise bed:
 * - 'off': No noise bed.
 * - 'pink': 1/f Pink Noise (Paul Kellet 7-pole filter) — warm rainfall spectrum.
 * - 'brown': 1/f^2 Brown/Red Noise (leaky integrator) — deep ocean surf rumble.
 * - 'white': Soft low-pass filtered White Noise.
 */
export class isochronicPulseGenerator {
    audioCtx = null;

    // Entrainment Tone Graph Nodes
    carrierOsc = null;       // Left or Center Carrier Oscillator
    carrierOscRight = null;  // Right Ear Carrier Oscillator (for Binaural & Hybrid modes)
    leftPanNode = null;
    rightPanNode = null;
    perChGainL = null;
    perChGainR = null;
    channelMerger = null;
    modulatorOsc = null;
    depthGain = null;
    pulseGain = null;
    pinnaFilter = null;      // High-shelf pinna acoustic filter for front vs. occipital back-of-skull perception
    stereoPanner = null;
    spatialPanner = null;    // 3D HRTF PannerNode for spatial halo / isochronic cranial orbit
    spatialSendGain = null;
    masterGain = null;

    // Synthesized Noise Bed Graph Nodes
    noiseSource = null;
    noiseFilter = null;
    noisePanner = null;
    noiseGain = null;
    _noiseBuffers = {};

    // Entrainment Parameters
    mode = 'isochronic';     // 'isochronic' | 'binaural' | 'hybrid'
    pulseFreq = 10;          // Target brainwave beat/pulse frequency in Hz (0.5 - 40)
    carrierFreq = 200;       // Center audible pitch in Hz (80 - 500)
    depth = 1.0;             // Modulation depth (0.05 = gentle tremolo, 1.0 = sharp pulse)
    volume = 0.5;            // Tone master volume (0.0 - 1.0)
    waveform = 'sine';       // 'sine' (pure) or 'triangle' (warm overtone)
    stereoPan = 0;           // -1.0 (Left) to +1.0 (Right) for Bilateral Ocular coupling

    // 360° Cranial Orbit Parameters
    orbitEnabled = false;       // Enable 360° cranial orbit trajectory
    orbitRateHz = 0.10;         // Free-run orbit rate in Hz (0.02 - 0.50 Hz, default 0.10 Hz = 10s revolution)
    orbitSyncHarmony = true;    // Phase-lock 1 full 360° revolution to each Harmonic Sync breath cycle
    orbitDirection = 'cw';      // 'cw' (Clockwise) | 'ccw' (Counter-Clockwise) | 'figure8' (Cranial Infinity)
    orbitDepth = 0.85;          // Spatial radius / front-back pinna shadow intensity (0.15 - 1.00)

    // Noise Bed Parameters
    noiseType = 'off';       // 'off' | 'pink' | 'brown' | 'white'
    noiseVolume = 0.25;      // Noise bed volume (0.0 - 1.0)

    running = false;
    _fadeInTimer = null;
    _orbitTimer = null;
    _stopCleanupTimer = null;
    _pendingTeardownNodes = null;
    _orbitStartTime = 0;
    _lastOrbitTickMs = 0;
    _lastOrbitProgress = 0;
    _lastBreathSyncTime = 0;
    _harmonyOrbitPaused = false;
    _breathModActive = false;
    _orbitAngleRad = 0;
    _orbitX = 0;
    _orbitY = 0;
    _orbitZ = -1;
    onOrbitUpdate = null;

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        if (options && typeof options.onOrbitUpdate === 'function') {
            this.onOrbitUpdate = options.onOrbitUpdate;
        }
    }

    _getFrequenciesForMode(centerHz, beatHz) {
        const c = Math.max(80, Math.min(500, Number(centerHz) || 200));
        const b = Math.max(0.5, Math.min(40, Number(beatHz) || 10));
        if (this.mode === 'binaural' || this.mode === 'hybrid') {
            return {
                leftHz: Number(Math.max(40, c - (b * 0.5)).toFixed(2)),
                rightHz: Number(Math.min(600, c + (b * 0.5)).toFixed(2))
            };
        }
        return {
            leftHz: c,
            rightHz: c
        };
    }

    _getEffectiveModDepth() {
        const rawDepth = Math.max(0.05, Math.min(1.0, Number(this.depth) || 1.0));
        if (this.mode === 'binaural') {
            return 0.0;
        }
        if (this.mode === 'hybrid') {
            return rawDepth * 0.55;
        }
        return rawDepth;
    }

    _getOrBuildNoiseBuffer(type) {
        if (!this.audioCtx || !type || type === 'off') return null;
        if (this._noiseBuffers[type]) return this._noiseBuffers[type];

        const sampleRate = this.audioCtx.sampleRate || 44100;
        const durationSec = 5;
        const length = sampleRate * durationSec;
        const buffer = this.audioCtx.createBuffer(2, length, sampleRate);

        for (let ch = 0; ch < 2; ch++) {
            const output = buffer.getChannelData(ch);
            if (type === 'brown') {
                let lastOut = 0.0;
                for (let i = 0; i < length; i++) {
                    const white = Math.random() * 2 - 1;
                    output[i] = (lastOut + (0.02 * white)) / 1.02;
                    lastOut = output[i];
                    output[i] *= 3.2;
                }
            } else if (type === 'pink') {
                let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
                for (let i = 0; i < length; i++) {
                    const white = Math.random() * 2 - 1;
                    b0 = 0.99886 * b0 + white * 0.0555179;
                    b1 = 0.99332 * b1 + white * 0.0750759;
                    b2 = 0.96900 * b2 + white * 0.1538520;
                    b3 = 0.86650 * b3 + white * 0.3104856;
                    b4 = 0.55000 * b4 + white * 0.5329522;
                    b5 = -0.7616 * b5 - white * 0.0168980;
                    output[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
                    b6 = white * 0.115926;
                }
            } else {
                for (let i = 0; i < length; i++) {
                    output[i] = (Math.random() * 2 - 1) * 0.35;
                }
            }

            // Crossfade loop boundary for seamless click-free looping
            const fadeSamples = Math.min(2048, Math.floor(length / 8));
            for (let i = 0; i < fadeSamples; i++) {
                const alpha = i / fadeSamples;
                const endIdx = length - fadeSamples + i;
                output[endIdx] = (output[endIdx] * (1 - alpha)) + (output[i] * alpha);
            }
        }

        this._noiseBuffers[type] = buffer;
        return buffer;
    }

    _rebuildNoiseSource(options = {}) {
        if (!this.audioCtx) return;
        const now = this.audioCtx.currentTime;

        if (this.noiseSource) {
            try {
                this.noiseSource.stop();
                this.noiseSource.disconnect();
            } catch (e) {}
            this.noiseSource = null;
        }

        if (!this.noiseType || this.noiseType === 'off') {
            if (this.noiseGain) {
                try {
                    this.noiseGain.gain.cancelScheduledValues(now);
                    this.noiseGain.gain.setTargetAtTime(0, now, 0.06);
                } catch (e) {}
            }
            return;
        }

        if (!this.noiseGain) {
            this.noiseGain = this.audioCtx.createGain();
            this.noiseGain.gain.setValueAtTime(0, now);
            this.noiseGain.connect(this.audioCtx.destination);
        }

        if (!this.noisePanner && typeof this.audioCtx.createStereoPanner === 'function') {
            this.noisePanner = this.audioCtx.createStereoPanner();
            this.noisePanner.pan.setValueAtTime(0, now);
            this.noisePanner.connect(this.noiseGain);
        }

        if (!this.noiseFilter) {
            this.noiseFilter = this.audioCtx.createBiquadFilter();
            this.noiseFilter.type = 'lowpass';
            this.noiseFilter.frequency.setValueAtTime(this.noiseType === 'brown' ? 950 : 1650, now);
            this.noiseFilter.Q.setValueAtTime(0.7, now);
            this.noiseFilter.connect(this.noisePanner || this.noiseGain);
        } else {
            this.noiseFilter.frequency.setTargetAtTime(this.noiseType === 'brown' ? 950 : 1650, now, 0.08);
        }

        const buffer = this._getOrBuildNoiseBuffer(this.noiseType);
        if (!buffer) return;

        this.noiseSource = this.audioCtx.createBufferSource();
        this.noiseSource.buffer = buffer;
        this.noiseSource.loop = true;
        this.noiseSource.connect(this.noiseFilter);
        this.noiseSource.start(0);

        const targetVol = Math.max(0, Math.min(1, this.noiseVolume));
        if (options.easeIn && targetVol > 0.001) {
            this.noiseGain.gain.setValueAtTime(0, now);
            const easeSec = Math.max(0.5, (Number(options.easeInDurationMs) || 2000) / 1000);
            try {
                this.noiseGain.gain.linearRampToValueAtTime(targetVol, now + easeSec);
            } catch (e) {
                this.noiseGain.gain.setTargetAtTime(targetVol, now, 0.25);
            }
        } else {
            this.noiseGain.gain.setTargetAtTime(targetVol, now, 0.12);
        }
    }

    _initAudioGraph() {
        if (!this.audioCtx) {
            const AudioContextClass = (typeof window !== 'undefined') ? (window.AudioContext || window.webkitAudioContext) : null;
            if (!AudioContextClass) return;
            this.audioCtx = new AudioContextClass();
        }

        const now = this.audioCtx.currentTime;

        // 1. Master Output Gain (starts at 0 so activation always eases in from 0%)
        this.masterGain = this.audioCtx.createGain();
        this.masterGain.gain.setValueAtTime(0, now);
        this.masterGain.connect(this.audioCtx.destination);

        // 2. Stereo Panner Stage (for Bilateral Ocular Pacer + Azimuthal Orbit coupling)
        if (typeof this.audioCtx.createStereoPanner === 'function') {
            this.stereoPanner = this.audioCtx.createStereoPanner();
            this.stereoPanner.pan.setValueAtTime(this.stereoPan || 0, now);
            this.stereoPanner.connect(this.masterGain);
        } else {
            this.stereoPanner = null;
        }

        // 2b. 3D HRTF Spatial Panner Stage (provides 360° elevation & cranial pinna cues)
        if (typeof this.audioCtx.createPanner === 'function') {
            try {
                this.spatialPanner = this.audioCtx.createPanner();
                this.spatialPanner.panningModel = 'HRTF';
                this.spatialPanner.distanceModel = 'inverse';
                this.spatialPanner.refDistance = 1;
                this.spatialPanner.maxDistance = 10;
                this.spatialPanner.rolloffFactor = 0.85;
                this._setSpatialPosition(0, 0, -1, now);

                this.spatialSendGain = this.audioCtx.createGain();
                this.spatialSendGain.gain.setValueAtTime(this.orbitEnabled ? 0.45 : 0.0, now);
                this.spatialSendGain.connect(this.spatialPanner);
                this.spatialPanner.connect(this.masterGain);
            } catch (e) {
                this.spatialPanner = null;
                this.spatialSendGain = null;
            }
        }

        // 2c. Pinna Front/Back Acoustic Shadow Filter (high-shelf at 950Hz for occipital skull shadow)
        if (typeof this.audioCtx.createBiquadFilter === 'function') {
            this.pinnaFilter = this.audioCtx.createBiquadFilter();
            this.pinnaFilter.type = 'highshelf';
            this.pinnaFilter.frequency.setValueAtTime(950, now);
            this.pinnaFilter.gain.setValueAtTime(0, now);
            this.pinnaFilter.connect(this.stereoPanner || this.masterGain);
            if (this.spatialSendGain) {
                this.pinnaFilter.connect(this.spatialSendGain);
            }
        } else {
            this.pinnaFilter = null;
        }

        // 3. Pulse Gain (Amplitude Modulation stage)
        this.pulseGain = this.audioCtx.createGain();
        const effDepth = this._getEffectiveModDepth();
        const halfDepth = effDepth * 0.5;
        this.pulseGain.gain.setValueAtTime(1.0 - halfDepth, now);
        this.pulseGain.connect(this.pinnaFilter || this.stereoPanner || this.masterGain);

        // 4. Depth Attenuator for Modulator LFO
        this.depthGain = this.audioCtx.createGain();
        this.depthGain.gain.setValueAtTime(halfDepth, now);
        this.depthGain.connect(this.pulseGain.gain);

        // 5. Modulator Oscillator (LFO pulse rate)
        this.modulatorOsc = this.audioCtx.createOscillator();
        this.modulatorOsc.type = 'sine';
        this.modulatorOsc.frequency.setValueAtTime(this.pulseFreq, now);
        this.modulatorOsc.connect(this.depthGain);
        // Tap on the pulse LFO so its true phase can be read (getPulsePhase) and the tactile modulation locked to it.
        try {
            this._lfoAnalyser = this.audioCtx.createAnalyser();
            this._lfoAnalyser.fftSize = 256;
            this.modulatorOsc.connect(this._lfoAnalyser);
        } catch (e) {
            this._lfoAnalyser = null;
        }

        // 6. Stereo-Split Left & Right Carrier Oscillators (supports Isochronic, Binaural & Hybrid)
        const { leftHz, rightHz } = this._getFrequenciesForMode(this.carrierFreq, this.pulseFreq);

        this.carrierOsc = this.audioCtx.createOscillator();
        this.carrierOsc.type = this.waveform;
        this.carrierOsc.frequency.setValueAtTime(leftHz, now);

        this.carrierOscRight = this.audioCtx.createOscillator();
        this.carrierOscRight.type = this.waveform;
        this.carrierOscRight.frequency.setValueAtTime(rightHz, now);

        if (typeof this.audioCtx.createStereoPanner === 'function') {
            this.leftPanNode = this.audioCtx.createStereoPanner();
            this.leftPanNode.pan.setValueAtTime(-1.0, now);
            this.rightPanNode = this.audioCtx.createStereoPanner();
            this.rightPanNode.pan.setValueAtTime(1.0, now);

            this.perChGainL = this.audioCtx.createGain();
            this.perChGainR = this.audioCtx.createGain();
            this.perChGainL.gain.setValueAtTime(0.7, now);
            this.perChGainR.gain.setValueAtTime(0.7, now);

            this.carrierOsc.connect(this.perChGainL);
            this.perChGainL.connect(this.leftPanNode);
            this.leftPanNode.connect(this.pulseGain);

            this.carrierOscRight.connect(this.perChGainR);
            this.perChGainR.connect(this.rightPanNode);
            this.rightPanNode.connect(this.pulseGain);
        } else if (typeof this.audioCtx.createChannelMerger === 'function') {
            this.channelMerger = this.audioCtx.createChannelMerger(2);
            this.carrierOsc.connect(this.channelMerger, 0, 0);
            this.carrierOscRight.connect(this.channelMerger, 0, 1);
            this.channelMerger.connect(this.pulseGain);
        } else {
            this.carrierOsc.connect(this.pulseGain);
        }
    }

    _setSpatialPosition(x, y, z, now) {
        if (!this.spatialPanner) return;
        try {
            if (this.spatialPanner.positionX && typeof this.spatialPanner.positionX.setTargetAtTime === 'function') {
                this.spatialPanner.positionX.setTargetAtTime(x, now, 0.04);
                this.spatialPanner.positionY.setTargetAtTime(y, now, 0.04);
                this.spatialPanner.positionZ.setTargetAtTime(z, now, 0.04);
            } else if (typeof this.spatialPanner.setPosition === 'function') {
                this.spatialPanner.setPosition(x, y, z);
            }
        } catch (e) {}
    }

    _startOrbitLoop() {
        if (this._orbitTimer) {
            clearInterval(this._orbitTimer);
            this._orbitTimer = null;
        }
        this._orbitAngleRad = 0;
        if (typeof this.onOrbitUpdate === 'function') {
            try {
                this.onOrbitUpdate(0, { enabled: false, angleDeg: 0, x: 0, y: 0, z: -1 });
            } catch (e) {}
        }
        if (!this._orbitStartTime) {
            this._orbitStartTime = performance.now();
        }
        this._lastOrbitTickMs = performance.now();
        this._orbitTimer = setInterval(() => {
            const nowMs = performance.now();
            const dtSec = this._lastOrbitTickMs > 0 ? Math.min(0.25, Math.max(0, (nowMs - this._lastOrbitTickMs) / 1000)) : 0;
            this._lastOrbitTickMs = nowMs;
            if (!this.running || !this.orbitEnabled) return;
            // Hold synced phase while Harmonic Sync is actively driving or paused for a Fractionation drop
            if (this.orbitSyncHarmony && (this._harmonyOrbitPaused || (nowMs - this._lastBreathSyncTime) < 350)) {
                return;
            }
            const cycleProgress = (this._lastOrbitProgress + (dtSec * this.orbitRateHz)) % 1.0;
            this._applyOrbitPhase(cycleProgress);
        }, 40);
    }

    setHarmonyPaused(paused) {
        this._harmonyOrbitPaused = Boolean(paused);
        this._lastOrbitTickMs = performance.now();
    }

    resetBreathModulation() {
        this._harmonyOrbitPaused = false;
        this._lastBreathSyncTime = 0;
        this._lastOrbitTickMs = performance.now();
        this._breathModActive = false;
        if (!this.running || !this.audioCtx) return;
        const now = this.audioCtx.currentTime;
        const { leftHz, rightHz } = this._getFrequenciesForMode(this.carrierFreq, this.pulseFreq);
        if (this.carrierOsc) {
            this.carrierOsc.frequency.setTargetAtTime(leftHz, now, 0.06);
        }
        if (this.carrierOscRight) {
            this.carrierOscRight.frequency.setTargetAtTime(rightHz, now, 0.06);
        }
        if (this.depthGain && this.pulseGain) {
            const halfDepth = this._getEffectiveModDepth() * 0.5;
            this.pulseGain.gain.setTargetAtTime(1.0 - halfDepth, now, 0.06);
            this.depthGain.gain.setTargetAtTime(halfDepth, now, 0.06);
        }
        if (this.noiseFilter && this.noiseType && this.noiseType !== 'off') {
            const baseCutoff = this.noiseType === 'brown' ? 950 : 1650;
            this.noiseFilter.frequency.setTargetAtTime(baseCutoff, now, 0.08);
        }
    }

    _applyOrbitPhase(cycleProgress = 0) {
        if (!this.running || !this.audioCtx) return;
        const now = this.audioCtx.currentTime;

        if (!this.orbitEnabled) {
            this._orbitAngleRad = 0;
            this._orbitX = 0;
            this._orbitY = 0;
            this._orbitZ = -1;
            if (this.pinnaFilter) {
                this.pinnaFilter.gain.setTargetAtTime(0, now, 0.08);
            }
            if (this.spatialSendGain) {
                this.spatialSendGain.gain.setTargetAtTime(0, now, 0.08);
            }
            if (this.perChGainL && this.perChGainR) {
                this.perChGainL.gain.setTargetAtTime(0.7, now, 0.08);
                this.perChGainR.gain.setTargetAtTime(0.7, now, 0.08);
            }
            if (this.stereoPanner) {
                this.stereoPanner.pan.setTargetAtTime(this.stereoPan || 0, now, 0.06);
            }
            if (this.noisePanner) {
                this.noisePanner.pan.setTargetAtTime(0, now, 0.08);
            }
            if (typeof this.onOrbitUpdate === 'function') {
                try {
                    this.onOrbitUpdate(0, { enabled: false, angleDeg: 0, x: 0, y: 0, z: -1 });
                } catch (e) {}
            }
            return;
        }

        const normP = ((Number(cycleProgress) % 1.0) + 1.0) % 1.0;
        this._lastOrbitProgress = normP;
        const dirSign = this.orbitDirection === 'ccw' ? -1 : 1;
        const theta = normP * 2 * Math.PI * dirSign;
        const depth = Math.max(0.15, Math.min(1.0, Number(this.orbitDepth) || 0.85));

        let x = Math.sin(theta) * depth;
        let z = -Math.cos(theta) * depth; // -1 = Forehead (Front), +1 = Occipital (Back of skull)
        let y = 0.15 * Math.sin(theta) * depth;

        if (this.orbitDirection === 'figure8') {
            x = Math.sin(theta) * depth;
            z = -Math.sin(theta * 2) * depth;
            y = Math.cos(theta) * 0.35 * depth;
        }

        this._orbitAngleRad = ((theta % (2 * Math.PI)) + (2 * Math.PI)) % (2 * Math.PI);
        this._orbitX = Number(x.toFixed(3));
        this._orbitY = Number(y.toFixed(3));
        this._orbitZ = Number(z.toFixed(3));
        if (typeof this.onOrbitUpdate === 'function') {
            const deg = Math.round(((this._orbitAngleRad * 180) / Math.PI) % 360);
            try {
                this.onOrbitUpdate(deg, {
                    enabled: this.orbitEnabled,
                    angleDeg: deg,
                    x: this._orbitX,
                    y: this._orbitY,
                    z: this._orbitZ
                });
            } catch (e) {}
        }

        // 1. Update 3D HRTF Spatial Panner coordinates
        if (this.spatialPanner && this.spatialSendGain) {
            const hrtfMix = this.mode === 'isochronic' ? (0.55 * depth) : (0.28 * depth);
            this.spatialSendGain.gain.setTargetAtTime(hrtfMix, now, 0.06);
            this._setSpatialPosition(x * 1.6, y, z * 1.6, now);
        }

        // 2. Pinna Front/Back Acoustic Shelf: bright +2.4dB in front (z < 0), warm -5.8dB behind skull (z > 0)
        if (this.pinnaFilter) {
            const shelfDb = z < 0 ? (-z * 2.4 * depth) : (-z * 5.8 * depth);
            this.pinnaFilter.gain.setTargetAtTime(shelfDb, now, 0.05);
        }

        // 3. Dichotic Left/Right Ear Balance (preserves true binaural beat while sweeping around temples)
        if (this.perChGainL && this.perChGainR) {
            const leftWeight = Math.max(0.28, Math.min(0.95, 0.70 - (x * 0.28)));
            const rightWeight = Math.max(0.28, Math.min(0.95, 0.70 + (x * 0.28)));
            this.perChGainL.gain.setTargetAtTime(leftWeight, now, 0.05);
            this.perChGainR.gain.setTargetAtTime(rightWeight, now, 0.05);
        }

        // 4. Combine azimuthal orbit with any active Bilateral Ocular stereo pan
        if (this.stereoPanner) {
            const combinedPan = Math.max(-0.92, Math.min(0.92, (x * 0.65) + ((this.stereoPan || 0) * 0.35)));
            this.stereoPanner.pan.setTargetAtTime(combinedPan, now, 0.05);
        }

        // 5. Gently counter-orbit the Pink/Brown noise bed for enveloping 360° spaciousness
        if (this.noisePanner && this.noiseType && this.noiseType !== 'off') {
            this.noisePanner.pan.setTargetAtTime(Math.max(-0.65, Math.min(0.65, -x * 0.45)), now, 0.08);
        }
    }

    getOrbitState() {
        const deg = Math.round(((this._orbitAngleRad * 180) / Math.PI) % 360);
        return {
            enabled: this.orbitEnabled,
            angleDeg: deg,
            x: this._orbitX,
            y: this._orbitY,
            z: this._orbitZ
        };
    }

    _snapshotGraphNodes() {
        return {
            modulatorOsc: this.modulatorOsc,
            _lfoAnalyser: this._lfoAnalyser,
            carrierOsc: this.carrierOsc,
            carrierOscRight: this.carrierOscRight,
            noiseSource: this.noiseSource,
            noiseFilter: this.noiseFilter,
            noisePanner: this.noisePanner,
            noiseGain: this.noiseGain,
            perChGainL: this.perChGainL,
            perChGainR: this.perChGainR,
            leftPanNode: this.leftPanNode,
            rightPanNode: this.rightPanNode,
            channelMerger: this.channelMerger,
            depthGain: this.depthGain,
            pulseGain: this.pulseGain,
            pinnaFilter: this.pinnaFilter,
            spatialSendGain: this.spatialSendGain,
            spatialPanner: this.spatialPanner,
            stereoPanner: this.stereoPanner,
            masterGain: this.masterGain
        };
    }

    _disposeGraphNodes(nodes) {
        if (!nodes) return;
        const stoppable = ['modulatorOsc', 'carrierOsc', 'carrierOscRight', 'noiseSource'];
        for (const key of stoppable) {
            const node = nodes[key];
            if (node) {
                try { if (typeof node.stop === 'function') node.stop(); } catch (e) {}
                try { if (typeof node.disconnect === 'function') node.disconnect(); } catch (e) {}
            }
        }
        const disconnectOnly = [
            'noiseFilter', 'noisePanner', 'noiseGain', 'perChGainL', 'perChGainR',
            'leftPanNode', 'rightPanNode', 'channelMerger', 'depthGain', 'pulseGain',
            'pinnaFilter', 'spatialSendGain', 'spatialPanner', 'stereoPanner', 'masterGain'
        ];
        for (const key of disconnectOnly) {
            const node = nodes[key];
            if (node) {
                try { if (typeof node.disconnect === 'function') node.disconnect(); } catch (e) {}
            }
        }
        // Only clear instance fields that still point to the disposed snapshot so a restarted graph is never clobbered
        for (const key of Object.keys(nodes)) {
            if (this[key] === nodes[key]) {
                this[key] = null;
            }
        }
    }

    _cancelPendingStopCleanup(flushImmediately = true) {
        if (this._stopCleanupTimer) {
            clearTimeout(this._stopCleanupTimer);
            this._stopCleanupTimer = null;
        }
        if (flushImmediately && this._pendingTeardownNodes) {
            const oldNodes = this._pendingTeardownNodes;
            this._pendingTeardownNodes = null;
            this._disposeGraphNodes(oldNodes);
        } else {
            this._pendingTeardownNodes = null;
        }
    }

    async start(options = {}) {
        if (this.running) return;

        // Cancel any pending 220ms stop teardown and cleanly dispose old nodes before building the new graph
        this._cancelPendingStopCleanup(true);

        this._initAudioGraph();
        this.running = true;
        this._orbitStartTime = performance.now();

        if (!this.audioCtx) {
            return;
        }

        if (this.audioCtx.state === 'suspended') {
            try {
                await this.audioCtx.resume();
            } catch (e) {}
        }
        if (!this.running || !this.audioCtx || !this.masterGain) return;

        const now = this.audioCtx.currentTime;
        this.masterGain.gain.setValueAtTime(0, now);

        if (this.modulatorOsc) this.modulatorOsc.start();
        if (this.carrierOsc) this.carrierOsc.start();
        if (this.carrierOscRight) this.carrierOscRight.start();

        if (!options.skipInternalEase && this.volume > 0.001) {
            const easeSec = Math.max(0.5, (Number(options.easeInDurationMs) || 2000) / 1000);
            try {
                this.masterGain.gain.linearRampToValueAtTime(this.volume, now + easeSec);
            } catch (e) {
                this.masterGain.gain.setTargetAtTime(this.volume, now, 0.25);
            }
        } else {
            this.masterGain.gain.setTargetAtTime(this.volume, now, 0.08);
        }

        if (this.noiseType && this.noiseType !== 'off') {
            this._rebuildNoiseSource({
                easeIn: !options.skipInternalEase,
                easeInDurationMs: options.easeInDurationMs
            });
        }

        this._startOrbitLoop();
    }

    stop() {
        if (!this.running) return;
        this.running = false;
        this._harmonyOrbitPaused = false;
        this._breathModActive = false;
        this._lastBreathSyncTime = 0;
        this._lastOrbitTickMs = 0;
        if (this._fadeInTimer) {
            clearInterval(this._fadeInTimer);
            this._fadeInTimer = null;
        }
        if (this._orbitTimer) {
            clearInterval(this._orbitTimer);
            this._orbitTimer = null;
        }

        if (this.masterGain && this.audioCtx) {
            const now = this.audioCtx.currentTime;
            try {
                this.masterGain.gain.cancelScheduledValues(now);
            } catch (e) {}
            this.masterGain.gain.setTargetAtTime(0, now, 0.08);

            if (this.noiseGain) {
                try {
                    this.noiseGain.gain.cancelScheduledValues(now);
                    this.noiseGain.gain.setTargetAtTime(0, now, 0.08);
                } catch (e) {}
            }

            this._cancelPendingStopCleanup(true);
            const nodesToDispose = this._snapshotGraphNodes();
            this._pendingTeardownNodes = nodesToDispose;

            this._stopCleanupTimer = setTimeout(() => {
                this._stopCleanupTimer = null;
                this._pendingTeardownNodes = null;
                this._disposeGraphNodes(nodesToDispose);
            }, 220);
        }
    }

    setOutputFactor(factor = 1.0) {
        if (!this.running || !this.audioCtx) return;
        const f = Math.max(0, Math.min(1, Number(factor) || 0));
        const now = this.audioCtx.currentTime;
        if (this.masterGain) {
            this.masterGain.gain.setValueAtTime(this.volume * f, now);
        }
        if (this.noiseGain && this.noiseType && this.noiseType !== 'off') {
            this.noiseGain.gain.setValueAtTime(this.noiseVolume * f, now);
        }
    }

    isRunning() {
        return this.running;
    }

    /**
     * Current rate and phase of the audible pulse, read from the running LFO itself (so it stays correct across
     * rate glides and step-downs). phase01 is in cycles; sin(2*pi*phase01) = +1 is the loudest point of the pulse.
     * latencySec is how much later this phase is heard (audio output latency). Returns null when not running.
     */
    getPulsePhase() {
        if (!this.running || !this.audioCtx || !this._lfoAnalyser || !this.modulatorOsc) return null;
        const n = this._lfoAnalyser.fftSize;
        if (!this._lfoBuf || this._lfoBuf.length !== n) this._lfoBuf = new Float32Array(n);
        this._lfoAnalyser.getFloatTimeDomainData(this._lfoBuf);
        const live = Number(this.modulatorOsc.frequency && this.modulatorOsc.frequency.value);
        const hz = (Number.isFinite(live) && live > 0) ? live : Number(this.pulseFreq);
        if (!Number.isFinite(hz) || hz < 0.4 || hz > 45) return null;
        // v1 = sin(pm - d), v2 = sin(pm + d): recover the phase at the newest sample from the window's two ends
        const d = Math.PI * hz * (n - 1) / this.audioCtx.sampleRate;
        const v1 = this._lfoBuf[0];
        const v2 = this._lfoBuf[n - 1];
        const sinM = (v2 + v1) / (2 * Math.cos(d));
        const cosM = (v2 - v1) / (2 * Math.sin(d));
        const mag = sinM * sinM + cosM * cosM;
        if (!Number.isFinite(mag) || mag < 0.25 || mag > 4) return null;   // LFO not producing a clean sine yet
        const cycles = (Math.atan2(sinM, cosM) + d) / (2 * Math.PI);
        const latencySec = (Number(this.audioCtx.outputLatency) || 0) + (Number(this.audioCtx.baseLatency) || 0);
        return { hz, phase01: cycles - Math.floor(cycles), latencySec };
    }

    modulateWithBreath(breathWave = 0, enabled = true, cycleProgress = undefined) {
        if (!this.running || !this.audioCtx || !this.carrierOsc) return;
        const now = this.audioCtx.currentTime;
        const w = Number(breathWave) || 0;

        // If 360° Cranial Orbit is phase-locked to Harmonic Sync, drive orbit directly from cycleProgress
        if (this.orbitEnabled && this.orbitSyncHarmony && cycleProgress !== undefined && !isNaN(Number(cycleProgress))) {
            this._harmonyOrbitPaused = false;
            this._lastBreathSyncTime = performance.now();
            this._applyOrbitPhase(Number(cycleProgress));
        }

        if (!enabled) {
            if (this._breathModActive) {
                this._breathModActive = false;
                const { leftHz, rightHz } = this._getFrequenciesForMode(this.carrierFreq, this.pulseFreq);
                this.carrierOsc.frequency.setTargetAtTime(leftHz, now, 0.06);
                if (this.carrierOscRight) {
                    this.carrierOscRight.frequency.setTargetAtTime(rightHz, now, 0.06);
                }
                if (this.depthGain && this.pulseGain) {
                    const halfDepth = this._getEffectiveModDepth() * 0.5;
                    this.pulseGain.gain.setTargetAtTime(1.0 - halfDepth, now, 0.06);
                    this.depthGain.gain.setTargetAtTime(halfDepth, now, 0.06);
                }
                if (this.noiseFilter && this.noiseType && this.noiseType !== 'off') {
                    const baseCutoff = this.noiseType === 'brown' ? 950 : 1650;
                    this.noiseFilter.frequency.setTargetAtTime(baseCutoff, now, 0.08);
                }
            }
            return;
        }

        this._breathModActive = true;

        const pitchOffset = w * 4.0;
        const shiftedCenter = Math.max(80, Math.min(500, this.carrierFreq + pitchOffset));
        const { leftHz, rightHz } = this._getFrequenciesForMode(shiftedCenter, this.pulseFreq);
        this.carrierOsc.frequency.setTargetAtTime(leftHz, now, 0.06);
        if (this.carrierOscRight) {
            this.carrierOscRight.frequency.setTargetAtTime(rightHz, now, 0.06);
        }

        if (this.depthGain && this.pulseGain) {
            const baseEffDepth = this._getEffectiveModDepth();
            const effectiveDepth = baseEffDepth > 0
                ? Math.max(0.05, Math.min(1.0, baseEffDepth + (w * 0.06)))
                : 0.0;
            const halfDepth = effectiveDepth * 0.5;
            this.pulseGain.gain.setTargetAtTime(1.0 - halfDepth, now, 0.06);
            this.depthGain.gain.setTargetAtTime(halfDepth, now, 0.06);
        }

        // Modulate Pink/Brown noise filter cutoff with breath wave (gentle ocean surf swell)
        if (this.noiseFilter && this.noiseType && this.noiseType !== 'off') {
            const baseCutoff = this.noiseType === 'brown' ? 950 : 1650;
            const swing = this.noiseType === 'brown' ? 320 : 550;
            const targetCutoff = Math.max(300, Math.min(4000, baseCutoff + (w * swing)));
            this.noiseFilter.frequency.setTargetAtTime(targetCutoff, now, 0.08);
        }
    }

    stepDownFrequency(stepHz = 0.5, minHz = 4.0) {
        const nextHz = Math.max(Number(minHz) || 4.0, Number((this.pulseFreq - (Number(stepHz) || 0.5)).toFixed(2)));
        this.pulseFreq = nextHz;
        if (this.running && this.audioCtx) {
            const now = this.audioCtx.currentTime;
            if (this.modulatorOsc) {
                this.modulatorOsc.frequency.setTargetAtTime(this.pulseFreq, now, 0.12);
            }
            const { leftHz, rightHz } = this._getFrequenciesForMode(this.carrierFreq, this.pulseFreq);
            if (this.carrierOsc) this.carrierOsc.frequency.setTargetAtTime(leftHz, now, 0.12);
            if (this.carrierOscRight) this.carrierOscRight.frequency.setTargetAtTime(rightHz, now, 0.12);
        }
        return this.pulseFreq;
    }

    setStereoPan(panValue = 0) {
        this.stereoPan = Math.max(-1.0, Math.min(1.0, Number(panValue) || 0));
        if (this.running && this.audioCtx && this.stereoPanner && !this.orbitEnabled) {
            this.stereoPanner.pan.setTargetAtTime(this.stereoPan, this.audioCtx.currentTime, 0.05);
        }
    }

    updateSettings(
        pulseFreq,
        carrierFreq,
        depth,
        volume,
        waveform = 'sine',
        mode = undefined,
        noiseType = undefined,
        noiseVolume = undefined,
        orbitEnabled = undefined,
        orbitRateHz = undefined,
        orbitSyncHarmony = undefined,
        orbitDirection = undefined,
        orbitDepth = undefined
    ) {
        if (pulseFreq && typeof pulseFreq === 'object') {
            const opts = pulseFreq;
            return this.updateSettings(
                opts.pulseFreq ?? opts.pulse_hz,
                opts.carrierFreq ?? opts.carrier_hz,
                opts.depth,
                opts.volume ?? opts.vol,
                opts.waveform ?? this.waveform,
                opts.mode ?? this.mode,
                opts.noiseType ?? opts.noise_type ?? this.noiseType,
                opts.noiseVolume ?? opts.noise_vol ?? this.noiseVolume,
                opts.orbitEnabled ?? opts.orbit_enabled ?? this.orbitEnabled,
                opts.orbitRateHz ?? opts.orbit_rate_hz ?? this.orbitRateHz,
                opts.orbitSyncHarmony ?? opts.orbit_sync_harmony ?? this.orbitSyncHarmony,
                opts.orbitDirection ?? opts.orbit_direction ?? this.orbitDirection,
                opts.orbitDepth ?? opts.orbit_depth ?? this.orbitDepth
            );
        }

        if (pulseFreq !== undefined && pulseFreq !== null && !isNaN(Number(pulseFreq))) {
            this.pulseFreq = Math.max(0.5, Math.min(40, Number(pulseFreq)));
        }
        if (carrierFreq !== undefined && carrierFreq !== null && !isNaN(Number(carrierFreq))) {
            this.carrierFreq = Math.max(80, Math.min(500, Number(carrierFreq)));
        }
        if (depth !== undefined && depth !== null && !isNaN(Number(depth))) {
            this.depth = Math.max(0.05, Math.min(1.0, Number(depth)));
        }
        if (volume !== undefined && volume !== null && !isNaN(Number(volume))) {
            this.volume = Math.max(0.0, Math.min(1.0, Number(volume)));
        }
        if (waveform !== undefined) {
            this.waveform = waveform === 'triangle' ? 'triangle' : 'sine';
        }
        if (mode !== undefined && ['isochronic', 'binaural', 'hybrid'].includes(mode)) {
            this.mode = mode;
        }
        const prevNoiseType = this.noiseType;
        if (noiseType !== undefined && ['off', 'pink', 'brown', 'white'].includes(noiseType)) {
            this.noiseType = noiseType;
        }
        if (noiseVolume !== undefined && noiseVolume !== null && !isNaN(Number(noiseVolume))) {
            this.noiseVolume = Math.max(0.0, Math.min(1.0, Number(noiseVolume)));
        }
        if (orbitEnabled !== undefined) {
            this.orbitEnabled = Boolean(orbitEnabled);
        }
        if (orbitRateHz !== undefined && orbitRateHz !== null && !isNaN(Number(orbitRateHz))) {
            this.orbitRateHz = Math.max(0.02, Math.min(0.50, Number(orbitRateHz)));
        }
        if (orbitSyncHarmony !== undefined) {
            this.orbitSyncHarmony = Boolean(orbitSyncHarmony);
        }
        if (orbitDirection !== undefined && ['cw', 'ccw', 'figure8'].includes(orbitDirection)) {
            this.orbitDirection = orbitDirection;
        }
        if (orbitDepth !== undefined && orbitDepth !== null && !isNaN(Number(orbitDepth))) {
            this.orbitDepth = Math.max(0.15, Math.min(1.0, Number(orbitDepth)));
        }

        if (this.running && this.audioCtx) {
            const now = this.audioCtx.currentTime;
            const effDepth = this._getEffectiveModDepth();
            const halfDepth = effDepth * 0.5;
            const { leftHz, rightHz } = this._getFrequenciesForMode(this.carrierFreq, this.pulseFreq);

            if (this.modulatorOsc) {
                this.modulatorOsc.frequency.setTargetAtTime(this.pulseFreq, now, 0.05);
            }
            if (this.carrierOsc) {
                this.carrierOsc.frequency.setTargetAtTime(leftHz, now, 0.05);
                this.carrierOsc.type = this.waveform;
            }
            if (this.carrierOscRight) {
                this.carrierOscRight.frequency.setTargetAtTime(rightHz, now, 0.05);
                this.carrierOscRight.type = this.waveform;
            }
            if (this.pulseGain) {
                this.pulseGain.gain.setTargetAtTime(1.0 - halfDepth, now, 0.05);
            }
            if (this.depthGain) {
                this.depthGain.gain.setTargetAtTime(halfDepth, now, 0.05);
            }
            if (this.masterGain) {
                try {
                    this.masterGain.gain.cancelScheduledValues(now);
                } catch (e) {}
                this.masterGain.gain.setTargetAtTime(this.volume, now, 0.05);
            }
            if (prevNoiseType !== this.noiseType) {
                this._rebuildNoiseSource({ easeIn: false });
            } else if (this.noiseGain) {
                try {
                    this.noiseGain.gain.cancelScheduledValues(now);
                } catch (e) {}
                const targetNoiseVol = (this.noiseType && this.noiseType !== 'off') ? this.noiseVolume : 0;
                this.noiseGain.gain.setTargetAtTime(targetNoiseVol, now, 0.06);
            }
            if (!this.orbitEnabled) {
                this._applyOrbitPhase(0);
            }
        }
    }
}
