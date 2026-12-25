import {
    COYOTE_STRENGTH_MODE,
    COYOTE_INVALID_WAVE_INTENSITY,
    clampInt,
    hzToCoyoteFreqByte,
    coyoteFreqByteToHz,
    encodeBF,
    encodeB0,
    encodeEmergencyStopB0,
    encodeSocketPulseHex,
    decodeB1
} from './CoyoteProtocol.js';

/**
 * CoyoteSafetyGatekeeper.js
 * Six-Layer Hardware & Software Interlock Supervisor for the DG-Lab Coyote 3.0.
 *
 * Guarantees that HypnoStation can NEVER experience runaway power increases or exceed
 * a user-set power limit:
 *   1. Absolute-Only Strength Mode (0b11 / 0b00) — Relative addition (0b01) is banned.
 *   2. Hardware 0xBF Soft-Limit Ceiling Lock — Written on connect & 5s heartbeat; Ceiling Lock toggle
 *      blocks any upward change to userLimitA/B while allowing immediate downward reductions.
 *   3. 0xB1 Closed-Loop Readback Tripwire — Triggers an immediate Emergency Stop if hardware
 *      reports ActualStrength > userLimit.
 *   4. Context-Aware Upward Slew-Rate Clamping — Configurable upward strength rate (default 4/sec,
 *      with fast 8/sec recovery after Fractionation drops, during Calibration, and during Climax Wind-Up)
 *      while executing downward reductions and 0-cuts in 0ms with guaranteed ABSOLUTE_SET (0b11) transmission.
 *   5. Soft-Start Envelope & Normalized [0, 100] Waveform Clamp — Prevents startle jolts on arming
 *      and prevents multiple active effects from stacking above 100% waveform amplitude.
 *   6. Dead-Man Watchdog (350ms) — Automatically zeroes output if the phase/synthesis loop stalls.
 */
export class CoyoteSafetyGatekeeper {
    // User-configured hard ceilings (0..200) — default 80 to give comfortable headroom for 35-45 baseline & 65 finish
    userLimitA = 80;
    userLimitB = 0;
    limitLocked = true;      // When true, userLimitA/B CANNOT be raised until unlocked; lowering is always allowed
    channelAOnly = true;     // Optimized for single-channel A usage by default

    // Coyote 3.0 Hardware Balance Parameters (Howl defaults: FreqBal = 200, IntBal = 0)
    freqBalanceA = 200;
    freqBalanceB = 200;
    intBalanceA = 0;
    intBalanceB = 0;

    // Session State & Arming Interlocks
    armed = false;
    muted = false;
    inFractionationDrop = false;
    fractionationFloorPct = 65; // Percentage of targetStrengthA retained on Fractionation drop (0..95%, default 65%)

    // Desired vs Actual Slew-Limited Strength (0..userLimit)
    targetStrengthA = 0;
    targetStrengthB = 0;
    currentStrengthA = 0;
    currentStrengthB = 0;
    hardwareReadbackA = 0;
    hardwareReadbackB = 0;
    _lastTransmittedStrengthA = -1;
    _lastTransmittedStrengthB = -1;
    _forceAbsoluteSetTicksA = 3;
    _forceAbsoluteSetTicksB = 3;

    // Slew-Rate & Closed-Loop Telemetry Tracking
    maxDeltaPerSecond = 4;            // Default +4 strength units per second (+1 per 250ms; configurable 1..20/s)
    fastRecoveryDeltaPerSecond = 8;   // Fast +8/sec upward recovery after Fractionation drops & during Calibration / Climax
    _customMaxDeltaExplicit = false;
    _fractionationRecoveryUntilMs = 0;
    _fractionationSwellStartMs = 0;
    _fractionationSwellDurationMs = 1200; // Sprint 4: 1.2s cosine waveform intensity swell on recovery
    _fractionationSwellStartFactor = 0.0;
    _lastUpwardStepAtA = 0;
    _lastUpwardStepAtB = 0;
    _seqCounter = 1;
    _pendingAckSeqNo = 0;
    _pendingAckSentAt = 0;
    _ackTimeoutMs = 450;

    // Soft-Start Ramp & Dead-Man Watchdog
    _armedAt = 0;
    _softStartDurationMs = 1500;
    _lastSynthesisFeedAt = 0;
    _watchdogTimeoutMs = 350;
    _lastBFRefreshAt = 0;
    _bfRefreshIntervalMs = 5000;

    // Diagnostics & Trip Log
    lastTripReason = '';
    tripCount = 0;
    onEmergencyStop = null;
    onStateChange = null;

    constructor(options = {}) {
        if (options.userLimitA !== undefined) {
            this.userLimitA = clampInt(options.userLimitA, 0, 200, 80);
        }
        if (options.userLimitB !== undefined) {
            this.userLimitB = clampInt(options.userLimitB, 0, 200, 0);
        }
        if (options.channelAOnly !== undefined) {
            this.channelAOnly = Boolean(options.channelAOnly);
        }
        if (options.limitLocked !== undefined) {
            this.limitLocked = Boolean(options.limitLocked);
        }
        if (options.freqBalanceA !== undefined) {
            this.freqBalanceA = clampInt(options.freqBalanceA, 0, 255, 200);
        }
        if (options.intBalanceA !== undefined) {
            this.intBalanceA = clampInt(options.intBalanceA, 0, 255, 0);
        }
        if (options.freqBalanceB !== undefined) {
            this.freqBalanceB = clampInt(options.freqBalanceB, 0, 255, 200);
        }
        if (options.intBalanceB !== undefined) {
            this.intBalanceB = clampInt(options.intBalanceB, 0, 255, 0);
        }
        if (options.maxDeltaPerSecond !== undefined) {
            this.maxDeltaPerSecond = Math.max(0.5, Number(options.maxDeltaPerSecond) || 2);
            this._customMaxDeltaExplicit = true;
        }
        if (options.fastRecoveryDeltaPerSecond !== undefined) {
            this.fastRecoveryDeltaPerSecond = Math.max(2, Number(options.fastRecoveryDeltaPerSecond) || 8);
        }
        if (options.softStartDurationMs !== undefined) {
            this._softStartDurationMs = Math.max(0, Number(options.softStartDurationMs));
        }
        if (options.watchdogTimeoutMs !== undefined) {
            this._watchdogTimeoutMs = Math.max(100, Number(options.watchdogTimeoutMs) || 350);
        }
        if (options.fractionationFloorPct !== undefined) {
            this.fractionationFloorPct = clampInt(options.fractionationFloorPct, 0, 95, 65);
        }
        const stopCb = options.onEmergencyStop || options.onTripwire;
        this.onEmergencyStop = typeof stopCb === 'function' ? stopCb : null;
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
    }

    getEffectiveLimitA() {
        return clampInt(this.userLimitA, 0, 200, 0);
    }

    getEffectiveLimitB() {
        if (this.channelAOnly) return 0;
        return clampInt(this.userLimitB, 0, 200, 0);
    }

    /**
     * Configures the upward power slew rate (strength units per second, 1..20/s)
     * and optional fast recovery slew rate (used after Fractionation drops & during Climax / Calibration).
     */
    setMaxDeltaPerSecond(rate, fastRate = null) {
        this.maxDeltaPerSecond = Math.max(1, Math.min(20, Number(rate) || 4));
        if (fastRate !== null && fastRate !== undefined) {
            this.fastRecoveryDeltaPerSecond = Math.max(this.maxDeltaPerSecond, Math.min(25, Number(fastRate) || 8));
        } else {
            this.fastRecoveryDeltaPerSecond = Math.max(this.maxDeltaPerSecond, 8);
        }
        this._notifyState();
        return this.maxDeltaPerSecond;
    }

    /**
     * Forces the next 0xB0 packet to include an explicit ABSOLUTE_SET (0b11) strength update.
     */
    resetTransmittedStrengthTracking() {
        this._lastTransmittedStrengthA = -1;
        this._lastTransmittedStrengthB = -1;
        this._forceAbsoluteSetTicksA = 3;
        this._forceAbsoluteSetTicksB = 3;
    }

    /**
     * Toggles the Ceiling Lock.
     */
    setLimitLocked(locked) {
        this.limitLocked = Boolean(locked);
        this._notifyState();
        return this.limitLocked;
    }

    /**
     * Updates the user power limit for Channel A or B.
     * - If limitLocked is true, attempts to RAISE the limit are blocked;
     *   attempts to LOWER the limit are applied immediately and clamp active strength.
     */
    setUserLimit(channel = 'A', requestedLimit = 0) {
        const cleanVal = clampInt(requestedLimit, 0, 200, 0);
        const ch = String(channel || 'A').toUpperCase();

        if (ch === 'A') {
            if (this.limitLocked && cleanVal > this.userLimitA) {
                return {
                    updated: false,
                    reason: 'Ceiling Lock is active. Unlock the ceiling before raising Channel A limit.',
                    limitA: this.userLimitA
                };
            }
            this.userLimitA = cleanVal;
            if (this.targetStrengthA > this.userLimitA) {
                this.targetStrengthA = this.userLimitA;
            }
            if (this.currentStrengthA > this.userLimitA) {
                this.currentStrengthA = this.userLimitA;
            }
        } else {
            if (this.channelAOnly) {
                this.userLimitB = 0;
                this.targetStrengthB = 0;
                this.currentStrengthB = 0;
                return { updated: false, reason: 'Single-Channel A Mode is active (Channel B is disabled).', limitB: 0 };
            }
            if (this.limitLocked && cleanVal > this.userLimitB) {
                return {
                    updated: false,
                    reason: 'Ceiling Lock is active. Unlock the ceiling before raising Channel B limit.',
                    limitB: this.userLimitB
                };
            }
            this.userLimitB = cleanVal;
            if (this.targetStrengthB > this.userLimitB) {
                this.targetStrengthB = this.userLimitB;
            }
            if (this.currentStrengthB > this.userLimitB) {
                this.currentStrengthB = this.userLimitB;
            }
        }

        this._notifyState();
        return {
            updated: true,
            limitA: this.getEffectiveLimitA(),
            limitB: this.getEffectiveLimitB(),
            bfFrame: this.buildBFFrame()
        };
    }

    /**
     * Sets Single-Channel A optimization mode. When enabled, Channel B is immediately zeroed and locked at 0.
     */
    setChannelAOnly(enabled) {
        this.channelAOnly = Boolean(enabled);
        if (this.channelAOnly) {
            this.targetStrengthB = 0;
            this.currentStrengthB = 0;
        } else if (this.userLimitB <= 0 && !this.limitLocked) {
            this.userLimitB = Math.max(1, this.userLimitA || 80);
        }
        this._notifyState();
        return this.channelAOnly;
    }

    /**
     * Arms or disarms output. Arming always begins with soft-start ramp and clamps targetStrength <= userLimit.
     */
    setArmed(shouldArm, nowMs = Date.now()) {
        const nextArmed = Boolean(shouldArm);
        if (nextArmed && this.getEffectiveLimitA() <= 0 && this.getEffectiveLimitB() <= 0) {
            this.armed = false;
            this._notifyState();
            return false;
        }
        this.armed = nextArmed;
        this.inFractionationDrop = false;
        this._fractionationSwellStartMs = 0;
        if (this.armed) {
            this._armedAt = nowMs;
            this._lastSynthesisFeedAt = nowMs;
            this._lastTransmittedStrengthA = -1;
            this._lastTransmittedStrengthB = -1;
            this.targetStrengthA = clampInt(this.targetStrengthA, 0, this.getEffectiveLimitA(), 0);
            this.targetStrengthB = this.channelAOnly ? 0 : clampInt(this.targetStrengthB, 0, this.getEffectiveLimitB(), 0);
        } else {
            this.currentStrengthA = 0;
            this.currentStrengthB = 0;
            this._pendingAckSeqNo = 0;
        }
        this._notifyState();
        return this.armed;
    }

    /**
     * Cleanly disarms output and returns an immediate 0xB0 zero-cut packet
     * WITHOUT wiping targetStrengthA/B or triggering emergency tripwire callbacks.
     * Used when the user toggles ARMED -> DISARMED so the UI Target Strength slider preserves its set level.
     */
    disarmClean(reason = 'user_disarmed', nowMs = Date.now()) {
        this.armed = false;
        this.inFractionationDrop = false;
        this._fractionationSwellStartMs = 0;
        this.currentStrengthA = 0;
        this.currentStrengthB = 0;
        this._lastTransmittedStrengthA = 0;
        this._lastTransmittedStrengthB = 0;
        this._pendingAckSeqNo = 0;
        this._pendingAckSentAt = 0;
        void reason;
        void nowMs;
        const stopFrame = encodeEmergencyStopB0(this._nextSeqNo());
        this._notifyState();
        return stopFrame;
    }

    setMuted(muted, nowMs = Date.now()) {
        const wasMuted = this.muted;
        this.muted = Boolean(muted);
        this.inFractionationDrop = false;
        this._fractionationSwellStartMs = 0;
        if (this.muted) {
            this.currentStrengthA = 0;
            this.currentStrengthB = 0;
        } else if (wasMuted && this.armed) {
            this._armedAt = nowMs;
        }
        this._notifyState();
        return this.muted;
    }

    /**
     * Configures the Fractionation Floor percentage (0..95% of targetStrengthA/B).
     */
    setFractionationFloorPct(pct) {
        this.fractionationFloorPct = clampInt(pct, 0, 95, 65);
        if (this.inFractionationDrop && this.armed && !this.muted) {
            this.currentStrengthA = Math.min(this.currentStrengthA, this.getFractionationFloorStrengthA());
            this.currentStrengthB = Math.min(this.currentStrengthB, this.getFractionationFloorStrengthB());
        }
        this._notifyState();
        return this.fractionationFloorPct;
    }

    getFractionationFloorStrengthA() {
        if (!this.armed || this.muted || this.fractionationFloorPct <= 0) return 0;
        const limitA = this.getEffectiveLimitA();
        const refTargetA = clampInt(Math.max(this.targetStrengthA, this.currentStrengthA), 0, limitA, 0);
        return clampInt(Math.round(refTargetA * (this.fractionationFloorPct / 100)), 0, limitA, 0);
    }

    getFractionationFloorStrengthB() {
        if (!this.armed || this.muted || this.channelAOnly || this.fractionationFloorPct <= 0) return 0;
        const limitB = this.getEffectiveLimitB();
        const refTargetB = clampInt(Math.max(this.targetStrengthB, this.currentStrengthB), 0, limitB, 0);
        return clampInt(Math.round(refTargetB * (this.fractionationFloorPct / 100)), 0, limitB, 0);
    }

    setFractionationDrop(inDrop, nowMs = Date.now()) {
        const wasInDrop = this.inFractionationDrop;
        this.inFractionationDrop = Boolean(inDrop);
        if (this.inFractionationDrop) {
            this._fractionationRecoveryUntilMs = 0;
            const floorA = this.getFractionationFloorStrengthA();
            const floorB = this.getFractionationFloorStrengthB();
            // Fractionation drop is strictly a downward clamp: never jump upward from 0 (or low strength) to floor.
            this.currentStrengthA = Math.min(this.currentStrengthA, floorA);
            this.currentStrengthB = Math.min(this.currentStrengthB, floorB);
            this._pendingAckSeqNo = 0;
        } else if (wasInDrop && this.armed) {
            // Engage fast post-drop recovery window (8s) + 1.2s smooth raised-cosine intensity swell
            this._fractionationRecoveryUntilMs = nowMs + 8000;
            this._fractionationSwellStartMs = nowMs;
            this._fractionationSwellStartFactor = (this.fractionationFloorPct > 0 && this.currentStrengthA > 0) ? 0.35 : 0.0;
            if (this.fractionationFloorPct <= 0 || this.currentStrengthA <= 0) {
                this._armedAt = nowMs;
            }
            this._pendingAckSeqNo = 0;
        }
        this._notifyState();
    }

    /**
     * Sets desired session target strength for Channel A or B.
     * Strictly clamped to [0, effectiveLimit].
     * Downward adjustments take effect on currentStrength immediately (0ms),
     * and _lastTransmittedStrengthA/B ensures buildSafeB0Frame always emits ABSOLUTE_SET (0b11).
     */
    setTargetStrength(channel = 'A', value = 0) {
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) {
            if (String(channel).toUpperCase() === 'A') {
                this.targetStrengthA = 0;
                this.currentStrengthA = 0;
                this._forceAbsoluteSetTicksA = 3;
            } else {
                this.targetStrengthB = 0;
                this.currentStrengthB = 0;
                this._forceAbsoluteSetTicksB = 3;
            }
            this._notifyState();
            return 0;
        }

        if (String(channel).toUpperCase() === 'A') {
            const limitA = this.getEffectiveLimitA();
            const clampedA = clampInt(num, 0, limitA, 0);
            if (clampedA !== this.targetStrengthA || clampedA < this.currentStrengthA) {
                this._forceAbsoluteSetTicksA = 3;
            }
            this.targetStrengthA = clampedA;
            if (this.currentStrengthA > clampedA) {
                this.currentStrengthA = clampedA;
            }
            this._notifyState();
            return this.targetStrengthA;
        }

        if (this.channelAOnly) {
            this.targetStrengthB = 0;
            this.currentStrengthB = 0;
            this._notifyState();
            return 0;
        }

        const limitB = this.getEffectiveLimitB();
        const clampedB = clampInt(num, 0, limitB, 0);
        this.targetStrengthB = clampedB;
        if (this.currentStrengthB > clampedB) {
            this.currentStrengthB = clampedB;
        }
        this._notifyState();
        return this.targetStrengthB;
    }

    /**
     * Steps Channel A or B target strength by delta (e.g. +1 or -1), respecting userLimit.
     */
    stepTargetStrength(channel = 'A', delta = 1) {
        const d = Number(delta);
        if (!Number.isFinite(d)) return 0;
        const ch = String(channel).toUpperCase();
        const currentTarget = ch === 'A' ? this.targetStrengthA : this.targetStrengthB;
        return this.setTargetStrength(ch, currentTarget + d);
    }

    /**
     * Updates the Coyote 3.0 V3 0xBF Hardware Frequency Balance (0..255) & Intensity Balance (0..255) registers.
     */
    setHardwareBalance(freqBalA = 200, intBalA = 0, freqBalB = 200, intBalB = 0, nowMs = Date.now()) {
        this.freqBalanceA = clampInt(freqBalA, 0, 255, 200);
        this.intBalanceA = clampInt(intBalA, 0, 255, 0);
        this.freqBalanceB = clampInt(freqBalB, 0, 255, 200);
        this.intBalanceB = clampInt(intBalB, 0, 255, 0);
        this._notifyState();
        return this.buildBFFrame(nowMs);
    }

    /**
     * Builds the 7-byte 0xBF Hardware Soft-Limit & Balance frame.
     */
    buildBFFrame(nowMs = Date.now()) {
        this._lastBFRefreshAt = nowMs;
        return encodeBF({
            channelAOnly: this.channelAOnly,
            limitA: this.getEffectiveLimitA(),
            limitB: this.getEffectiveLimitB(),
            freqBalanceA: this.freqBalanceA,
            freqBalanceB: this.freqBalanceB,
            intBalanceA: this.intBalanceA,
            intBalanceB: this.intBalanceB
        });
    }

    shouldRefreshBF(nowMs = Date.now()) {
        return (nowMs - this._lastBFRefreshAt) >= this._bfRefreshIntervalMs;
    }

    /**
     * Processes an incoming 0xB1 notification from characteristic 0x150B.
     * Verifies sequence ACK and checks if hardware strength exceeded userLimit.
     */
    handleB1Notification(rawBytes, nowMs = Date.now()) {
        const parsed = decodeB1(rawBytes);
        if (!parsed.isB1) return { valid: false, emergencyTriggered: false };

        this.hardwareReadbackA = parsed.strengthA;
        this.hardwareReadbackB = parsed.strengthB;

        if (parsed.seqNo > 0 && parsed.seqNo === this._pendingAckSeqNo) {
            this._pendingAckSeqNo = 0;
            this._pendingAckSentAt = 0;
        }

        const limitA = this.getEffectiveLimitA();
        const limitB = this.getEffectiveLimitB();

        // Hardware Readback Divergence Tripwire
        if (parsed.strengthA > limitA || parsed.strengthB > limitB) {
            const stopFrame = this.emergencyStop(
                `Hardware readback tripwire (${parsed.strengthA}/${parsed.strengthB}) exceeded limit (${limitA}/${limitB})`,
                nowMs
            );
            return {
                valid: true,
                tripped: true,
                emergencyTriggered: true,
                stopFrame,
                emergencyFrame: stopFrame,
                parsed
            };
        }

        this._notifyState();
        return {
            valid: true,
            tripped: false,
            emergencyTriggered: false,
            parsed
        };
    }

    /**
     * Immediate Emergency Stop (Panic Cut).
     * Disarms output, zeroes targets and current strength, and returns a 0xB0 zero-cut packet.
     */
    emergencyStop(reason = 'manual_estop', nowMs = Date.now()) {
        this.armed = false;
        this.inFractionationDrop = false;
        this._fractionationSwellStartMs = 0;
        this.targetStrengthA = 0;
        this.targetStrengthB = 0;
        this.currentStrengthA = 0;
        this.currentStrengthB = 0;
        this._lastTransmittedStrengthA = 0;
        this._lastTransmittedStrengthB = 0;
        this._pendingAckSeqNo = 0;
        this._pendingAckSentAt = 0;
        this.lastTripReason = String(reason || 'manual_estop');
        this.tripCount += 1;

        const stopFrame = encodeEmergencyStopB0(this._nextSeqNo());
        if (this.onEmergencyStop) {
            try {
                this.onEmergencyStop({ reason: this.lastTripReason, timestamp: nowMs, stopFrame, emergencyFrame: stopFrame });
            } catch (err) {
                void err;
            }
        }
        this._notifyState();
        return stopFrame;
    }

    /**
     * Checks the 350ms Dead-Man Watchdog. If the synthesis clock stopped feeding frames while armed,
     * automatically cuts output to zero.
     */
    checkWatchdog(nowMs = Date.now()) {
        if (!this.armed) return { tripped: false, frame: null };
        if (this._lastSynthesisFeedAt > 0 && (nowMs - this._lastSynthesisFeedAt) > this._watchdogTimeoutMs) {
            const frame = this.emergencyStop('deadman_watchdog_timeout', nowMs);
            return { tripped: true, frame };
        }
        return { tripped: false, frame: null };
    }

    _nextSeqNo() {
        this._seqCounter = (this._seqCounter % 15) + 1;
        return this._seqCounter;
    }

    /**
     * Core 100ms Gatekeeper Pipeline:
     * Takes raw synthesized frequencies (in Hz or byte) and intensities (0..100),
     * applies all 6 safety interlocks, slew-limits any upward strength change,
     * and returns both the safe 20-byte 0xB0 packet and WebSocket hex payload.
     */
    buildSafeB0Frame(synthFrame = {}, nowMs = Date.now()) {
        this._lastSynthesisFeedAt = nowMs;

        const limitA = this.getEffectiveLimitA();
        const limitB = this.getEffectiveLimitB();

        // If disarmed or muted, force zero output immediately
        if (!this.armed || this.muted || (limitA <= 0 && limitB <= 0)) {
            const needZeroWrite = this.currentStrengthA > 0 ||
                this.currentStrengthB > 0 ||
                this.hardwareReadbackA > 0 ||
                this.hardwareReadbackB > 0 ||
                this._lastTransmittedStrengthA !== 0 ||
                this._lastTransmittedStrengthB !== 0;
            this.currentStrengthA = 0;
            this.currentStrengthB = 0;
            this._lastTransmittedStrengthA = 0;
            this._lastTransmittedStrengthB = 0;
            const seqNo = needZeroWrite ? this._nextSeqNo() : 0;
            const packet = encodeB0({
                channelAOnly: this.channelAOnly,
                seqNo,
                modeA: needZeroWrite ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
                modeB: needZeroWrite ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
                forceZeroB: needZeroWrite,
                setA: 0,
                setB: 0,
                freqA: [45, 45, 45, 45],
                intA: [0, 0, 0, COYOTE_INVALID_WAVE_INTENSITY],
                freqB: [10, 10, 10, 10],
                intB: [0, 0, 0, COYOTE_INVALID_WAVE_INTENSITY]
            });
            const cutoffSlice = [COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY];
            return {
                packet,
                seq: seqNo,
                armed: this.armed,
                socketPulseHexA: encodeSocketPulseHex([45, 45, 45, 45], [0, 0, 0, 0]),
                socketPulseHexB: encodeSocketPulseHex([10, 10, 10, 10], [0, 0, 0, 0]),
                strengthA: 0,
                strengthB: 0,
                safeStrengthA: 0,
                safeStrengthB: 0,
                targetStrengthA: this.targetStrengthA,
                targetStrengthB: this.targetStrengthB,
                fractionationFloorA: 0,
                fractionationFloorPct: this.fractionationFloorPct,
                limitA,
                limitB,
                userLimitA: limitA,
                userLimitB: limitB,
                freqHzA: [0, 0, 0, 0],
                waveIntA: [0, 0, 0, 0],
                intA: cutoffSlice,
                intB: cutoffSlice,
                active: false
            };
        }

        // If in a Fractionation blackout drop while armed, clamp strength to the configured Fractionation Floor.
        // Sprint 4: When fractionationFloorPct > 0, emit a gentle warm velvet hold instead of cutting out with 101.
        if (this.inFractionationDrop) {
            const floorA = this.getFractionationFloorStrengthA();
            const floorB = this.getFractionationFloorStrengthB();
            // Downward clamp only: never jump upward from 0 (or below floor) to floorA/floorB in a single frame
            const nextA = Math.min(this.currentStrengthA, floorA);
            const nextB = Math.min(this.currentStrengthB, floorB);
            const needFloorWrite = (nextA !== this.currentStrengthA) ||
                (nextB !== this.currentStrengthB) ||
                (nextA !== this._lastTransmittedStrengthA) ||
                (nextB !== this._lastTransmittedStrengthB) ||
                (this.hardwareReadbackA !== nextA) ||
                (this.hardwareReadbackB !== nextB) ||
                (nextA === 0 && this.currentStrengthA === 0);
            this.currentStrengthA = nextA;
            this.currentStrengthB = nextB;
            this._lastTransmittedStrengthA = nextA;
            this._lastTransmittedStrengthB = nextB;
            const seqNo = needFloorWrite ? this._nextSeqNo() : 0;

            // Respect the 1.5s post-arm soft-start envelope on warm-hold wave intensities too
            const elapsedSinceArmDrop = Math.max(0, nowMs - (this._armedAt || nowMs));
            const dropSoftStartFactor = this._softStartDurationMs > 0
                ? Math.min(1.0, elapsedSinceArmDrop / this._softStartDurationMs)
                : 1.0;

            const warmHoldA = (this.fractionationFloorPct > 0 && nextA > 0);
            const warmHoldB = (!this.channelAOnly && this.fractionationFloorPct > 0 && nextB > 0);
            const rawFreqA = Array.isArray(synthFrame.freqHzA) && synthFrame.freqHzA.length > 0 ? synthFrame.freqHzA : null;
            const rawFreqB = Array.isArray(synthFrame.freqHzB) && synthFrame.freqHzB.length > 0 ? synthFrame.freqHzB : null;
            const baseHoldHzA = rawFreqA
                ? clampInt(Math.round(rawFreqA.reduce((acc, v) => acc + (Number(v) || 0), 0) / rawFreqA.length * 0.65), 18, 48, 32)
                : 32;
            const baseHoldHzB = rawFreqB
                ? clampInt(Math.round(rawFreqB.reduce((acc, v) => acc + (Number(v) || 0), 0) / rawFreqB.length * 0.65), 18, 48, 22)
                : 22;
            const velvetFreqHzA = warmHoldA
                ? [baseHoldHzA, Math.min(48, baseHoldHzA + 2), Math.min(48, baseHoldHzA + 2), baseHoldHzA]
                : [0, 0, 0, 0];
            const velvetFreqBytesA = warmHoldA ? velvetFreqHzA.map(hzToCoyoteFreqByte) : [45, 45, 45, 45];
            const velvetIntA = warmHoldA
                ? [34, 38, 38, 34].map(v => clampInt(Math.round(v * dropSoftStartFactor), 0, 100, 0))
                : [0, 0, 0, COYOTE_INVALID_WAVE_INTENSITY];
            const velvetFreqHzB = warmHoldB
                ? [baseHoldHzB, Math.min(48, baseHoldHzB + 2), Math.min(48, baseHoldHzB + 2), baseHoldHzB]
                : [0, 0, 0, 0];
            const velvetFreqBytesB = warmHoldB ? velvetFreqHzB.map(hzToCoyoteFreqByte) : [10, 10, 10, 10];
            const velvetIntB = warmHoldB
                ? [34, 36, 36, 34].map(v => clampInt(Math.round(v * dropSoftStartFactor), 0, 100, 0))
                : [0, 0, 0, COYOTE_INVALID_WAVE_INTENSITY];

            const packet = encodeB0({
                channelAOnly: this.channelAOnly,
                seqNo,
                modeA: needFloorWrite ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
                modeB: needFloorWrite ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
                forceZeroB: this.channelAOnly || nextB === 0,
                setA: nextA,
                setB: nextB,
                freqA: velvetFreqBytesA,
                intA: velvetIntA,
                freqB: velvetFreqBytesB,
                intB: velvetIntB
            });
            const cutoffSlice = [COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY];
            return {
                packet,
                seq: seqNo,
                armed: this.armed,
                socketPulseHexA: encodeSocketPulseHex(velvetFreqBytesA, warmHoldA ? velvetIntA : [0, 0, 0, 0]),
                socketPulseHexB: encodeSocketPulseHex(velvetFreqBytesB, warmHoldB ? velvetIntB : [0, 0, 0, 0]),
                strengthA: nextA,
                strengthB: nextB,
                safeStrengthA: nextA,
                safeStrengthB: nextB,
                targetStrengthA: this.targetStrengthA,
                targetStrengthB: this.targetStrengthB,
                fractionationFloorA: floorA,
                fractionationFloorPct: this.fractionationFloorPct,
                warmHold: warmHoldA || warmHoldB,
                limitA,
                limitB,
                userLimitA: limitA,
                userLimitB: limitB,
                freqHzA: velvetFreqHzA,
                freqHzB: velvetFreqHzB,
                waveIntA: warmHoldA ? velvetIntA : [0, 0, 0, 0],
                intA: warmHoldA ? velvetIntA : cutoffSlice,
                intB: warmHoldB ? velvetIntB : cutoffSlice,
                active: warmHoldA || warmHoldB
            };
        }

        // Clear expired ACK tracking if 450ms elapsed
        if (this._pendingAckSeqNo > 0 && (nowMs - this._pendingAckSentAt) > this._ackTimeoutMs) {
            this._pendingAckSeqNo = 0;
            this._pendingAckSentAt = 0;
        }

        // Compute desired bounded strength for this frame
        const requestedTargetA = synthFrame.overrideStrengthA !== undefined
            ? clampInt(synthFrame.overrideStrengthA, 0, Math.min(this.targetStrengthA, limitA), 0)
            : clampInt(this.targetStrengthA, 0, limitA, 0);

        const requestedTargetB = this.channelAOnly
            ? 0
            : (synthFrame.overrideStrengthB !== undefined
                ? clampInt(synthFrame.overrideStrengthB, 0, Math.min(this.targetStrengthB, limitB), 0)
                : clampInt(this.targetStrengthB, 0, limitB, 0));

        // Context-aware upward slew rate: faster recovery after Fractionation drops, during Calibration, or during Climax Escalation
        const inFastContext = Boolean(
            (this._fractionationRecoveryUntilMs > 0 && nowMs < this._fractionationRecoveryUntilMs) ||
            synthFrame.calibrationActive ||
            synthFrame.climaxActive
        );
        const effectiveDeltaPerSec = (!this._customMaxDeltaExplicit && inFastContext)
            ? Math.max(this.maxDeltaPerSecond, this.fastRecoveryDeltaPerSecond)
            : this.maxDeltaPerSecond;
        const minStepIntervalMs = Math.max(80, Math.round(1000 / Math.max(0.5, effectiveDeltaPerSec)));
        let prevA = this.currentStrengthA;
        let prevB = this.currentStrengthB;

        // Slew-limit Channel A (instant downward, context-paced +1 upward)
        if (requestedTargetA < this.currentStrengthA) {
            this.currentStrengthA = Math.max(0, Math.min(limitA, requestedTargetA));
        } else if (
            requestedTargetA > this.currentStrengthA &&
            (nowMs - this._lastUpwardStepAtA) >= minStepIntervalMs
        ) {
            this.currentStrengthA = Math.min(limitA, this.currentStrengthA + 1);
            this._lastUpwardStepAtA = nowMs;
        }
        this.currentStrengthA = clampInt(this.currentStrengthA, 0, limitA, 0);

        // Slew-limit Channel B (if dual mode enabled)
        if (this.channelAOnly) {
            this.currentStrengthB = 0;
        } else if (requestedTargetB < this.currentStrengthB) {
            this.currentStrengthB = Math.max(0, Math.min(limitB, requestedTargetB));
        } else if (
            requestedTargetB > this.currentStrengthB &&
            (nowMs - this._lastUpwardStepAtB) >= minStepIntervalMs
        ) {
            this.currentStrengthB = Math.min(limitB, this.currentStrengthB + 1);
            this._lastUpwardStepAtB = nowMs;
        }
        this.currentStrengthB = clampInt(this.currentStrengthB, 0, limitB, 0);

        // Compare against both prevA/B and _lastTransmittedStrengthA/B + hardwareReadbackA/B
        // so downward steps (-1, -5, -10, slider down) and calibration stage 0-resets ALWAYS emit ABSOLUTE_SET (0b11)!
        if (this.currentStrengthA !== prevA || this.currentStrengthA !== this._lastTransmittedStrengthA) {
            this._forceAbsoluteSetTicksA = Math.max(this._forceAbsoluteSetTicksA, 3);
        }
        if (this.currentStrengthB !== prevB || this.currentStrengthB !== this._lastTransmittedStrengthB) {
            this._forceAbsoluteSetTicksB = Math.max(this._forceAbsoluteSetTicksB, 3);
        }
        const strengthChangedA = (this._forceAbsoluteSetTicksA > 0) ||
            (this.currentStrengthA !== prevA) ||
            (this.currentStrengthA !== this._lastTransmittedStrengthA) ||
            (this.hardwareReadbackA !== this.currentStrengthA);
        const strengthChangedB = (this._forceAbsoluteSetTicksB > 0) ||
            (this.currentStrengthB !== prevB) ||
            (this.currentStrengthB !== this._lastTransmittedStrengthB) ||
            (!this.channelAOnly && this.hardwareReadbackB !== this.currentStrengthB);
        if (this._forceAbsoluteSetTicksA > 0) this._forceAbsoluteSetTicksA -= 1;
        if (this._forceAbsoluteSetTicksB > 0) this._forceAbsoluteSetTicksB -= 1;

        let seqNo = 0;
        if (strengthChangedA || strengthChangedB) {
            seqNo = this._nextSeqNo();
            if (this.currentStrengthA > prevA || this.currentStrengthB > prevB) {
                this._pendingAckSeqNo = seqNo;
                this._pendingAckSentAt = nowMs;
            }
        }
        this._lastTransmittedStrengthA = this.currentStrengthA;
        this._lastTransmittedStrengthB = this.currentStrengthB;

        // Soft-start envelope factor over first 1.5s after arming + 1.2s cosine swell after fractionation recovery
        const elapsedSinceArm = Math.max(0, nowMs - (this._armedAt || nowMs));
        const armSoftStartFactor = this._softStartDurationMs > 0
            ? Math.min(1.0, elapsedSinceArm / this._softStartDurationMs)
            : 1.0;

        let recoverySwellFactor = 1.0;
        if (this._fractionationSwellStartMs > 0 && this._fractionationSwellDurationMs > 0) {
            const elapsedRec = Math.max(0, nowMs - this._fractionationSwellStartMs);
            if (elapsedRec < this._fractionationSwellDurationMs) {
                const t = elapsedRec / this._fractionationSwellDurationMs;
                const cosine = 0.5 * (1.0 - Math.cos(Math.PI * t));
                recoverySwellFactor = this._fractionationSwellStartFactor + (1.0 - this._fractionationSwellStartFactor) * cosine;
            } else {
                this._fractionationSwellStartMs = 0;
            }
        }
        const softStartFactor = Math.min(armSoftStartFactor, recoverySwellFactor);

        // Sanitize 4x25ms frequency and waveform intensity slices for Channel A
        const rawFreqHzA = Array.isArray(synthFrame.freqHzA) ? synthFrame.freqHzA : [55, 58, 62, 60];
        const rawIntA = Array.isArray(synthFrame.intA) ? synthFrame.intA : [80, 82, 84, 82];

        const freqBytesA = [45, 45, 45, 45];
        const freqHzOutA = [45, 45, 45, 45];
        const intBytesA = [0, 0, 0, 0];

        for (let k = 0; k < 4; k++) {
            const hz = clampInt(rawFreqHzA[k] ?? 55, 10, 200, 55);
            freqBytesA[k] = hzToCoyoteFreqByte(hz);
            freqHzOutA[k] = coyoteFreqByteToHz(freqBytesA[k]);
            const scaledInt = Math.round((Number(rawIntA[k]) || 0) * softStartFactor);
            intBytesA[k] = clampInt(scaledInt, 0, 100, 0);
        }

        // Sanitize Channel B (or lock off if channelAOnly)
        const rawFreqHzB = Array.isArray(synthFrame.freqHzB) ? synthFrame.freqHzB : [45, 45, 45, 45];
        const rawIntB = Array.isArray(synthFrame.intB) ? synthFrame.intB : [0, 0, 0, 0];
        const freqBytesB = [10, 10, 10, 10];
        const freqHzOutB = [0, 0, 0, 0];
        const intBytesB = [0, 0, 0, COYOTE_INVALID_WAVE_INTENSITY];

        if (!this.channelAOnly) {
            for (let k = 0; k < 4; k++) {
                const hz = clampInt(rawFreqHzB[k] ?? 45, 10, 200, 45);
                freqBytesB[k] = hzToCoyoteFreqByte(hz);
                freqHzOutB[k] = coyoteFreqByteToHz(freqBytesB[k]);
                if (this.currentStrengthB > 0) {
                    const scaledInt = Math.round((Number(rawIntB[k]) || 0) * softStartFactor);
                    intBytesB[k] = clampInt(scaledInt, 0, 100, 0);
                } else {
                    intBytesB[k] = 0;
                }
            }
            if (this.currentStrengthB <= 0) {
                intBytesB[3] = COYOTE_INVALID_WAVE_INTENSITY;
            }
        }

        const packet = encodeB0({
            channelAOnly: this.channelAOnly,
            seqNo,
            modeA: strengthChangedA ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
            modeB: strengthChangedB ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE,
            setA: this.currentStrengthA,
            setB: this.currentStrengthB,
            freqA: freqBytesA,
            intA: intBytesA,
            freqB: freqBytesB,
            intB: intBytesB
        });

        const outIntB = this.channelAOnly
            ? [COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY, COYOTE_INVALID_WAVE_INTENSITY]
            : intBytesB;
        return {
            packet,
            seq: seqNo,
            armed: this.armed,
            socketPulseHexA: encodeSocketPulseHex(freqBytesA, intBytesA),
            socketPulseHexB: this.channelAOnly
                ? encodeSocketPulseHex([10, 10, 10, 10], [0, 0, 0, 0])
                : encodeSocketPulseHex(freqBytesB, intBytesB.map(v => (v > 100 ? 0 : v))),
            strengthA: this.currentStrengthA,
            strengthB: this.currentStrengthB,
            safeStrengthA: this.currentStrengthA,
            safeStrengthB: this.currentStrengthB,
            targetStrengthA: this.targetStrengthA,
            targetStrengthB: this.targetStrengthB,
            limitA,
            limitB,
            userLimitA: limitA,
            userLimitB: limitB,
            freqBytesA,
            freqBytesB,
            freqHzA: freqHzOutA,
            freqHzB: freqHzOutB,
            waveIntA: intBytesA,
            waveIntB: outIntB.map(v => (v > 100 ? 0 : v)),
            intA: intBytesA,
            intB: outIntB,
            softStartFactor: Number(softStartFactor.toFixed(2)),
            active: true
        };
    }

    getStatusSnapshot() {
        return {
            armed: this.armed,
            muted: this.muted,
            channelAOnly: this.channelAOnly,
            limitLocked: this.limitLocked,
            userLimitA: this.getEffectiveLimitA(),
            userLimitB: this.getEffectiveLimitB(),
            targetStrengthA: this.targetStrengthA,
            targetStrengthB: this.targetStrengthB,
            currentStrengthA: this.currentStrengthA,
            currentStrengthB: this.currentStrengthB,
            hardwareReadbackA: this.hardwareReadbackA,
            hardwareReadbackB: this.hardwareReadbackB,
            deviceReportedStrengthA: this.hardwareReadbackA,
            deviceReportedStrengthB: this.hardwareReadbackB,
            maxDeltaPerSecond: this.maxDeltaPerSecond,
            fastRecoveryDeltaPerSecond: this.fastRecoveryDeltaPerSecond,
            fractionationFloorPct: this.fractionationFloorPct,
            fractionationFloorA: this.getFractionationFloorStrengthA(),
            fractionationFloorB: this.getFractionationFloorStrengthB(),
            freqBalanceA: this.freqBalanceA,
            intBalanceA: this.intBalanceA,
            freqBalanceB: this.freqBalanceB,
            intBalanceB: this.intBalanceB,
            lastTripReason: this.lastTripReason,
            tripCount: this.tripCount
        };
    }

    _notifyState() {
        if (this.onStateChange) {
            try {
                this.onStateChange(this.getStatusSnapshot());
            } catch (err) {
                void err;
            }
        }
    }
}

export default CoyoteSafetyGatekeeper;
