/**
 * FocStimDeviceManager.js
 * Multi-Transport Hardware Connection, Challenge-Response Authentication, USB Provisioning,
 * and Virtual v2.7 Telemetry Sandbox Manager for the FOC-Stim V4 Multi-Oscillator Firmware (v2.7).
 *
 * Supported Transports:
 *   1. 'usb'     — Local USB CDC Serial (115200 8N1) via WebSerial (navigator.serial) or mock port
 *   2. 'tcp'     — Wi-Fi TCP (Port 55533) via Electron Main-Process net.Socket with automatic
 *                  getchallenge -> 64-bit FNV-1a auth_hmac handshake (< 5s auth window, 2.5s heartbeat)
 *   3. 'virtual' — Full v2.7 3-Voice + 4-Electrode + STM32 Hardware Telemetry Simulator
 */

import {
    FOCSTIM_FIRMWARE_VERSION,
    FOCSTIM_TCP_DEFAULT_PORT,
    FOCSTIM_USB_BAUD_RATE,
    FOCSTIM_HARD_CEILING_MAX,
    FOCSTIM_DEFAULT_CEILING,
    FOCSTIM_DEFAULT_ZERO_BODY_AMPS,
    FOCSTIM_DEFAULT_MAX_BODY_AMPS,
    FOCSTIM_HARD_MAX_BODY_AMPS,
    FOCSTIM_DEFAULT_PAD_AREAS_CM2,
    FOCSTIM_DEFAULT_SHANNON_K,
    FOCSTIM_DEFAULT_SCROTUM_B_CAP,
    FOCSTIM_DEFAULT_CENTER_BALANCE,
    FOCSTIM_EVENT_FLAGS,
    computeFocStimChallengeDigest,
    deriveFocStimSessionKey,
    resetFocStimSessionSeq,
    validateFocStimToken,
    generateRandomFocStimToken,
    encodeMacroJsonLine,
    encodeVoicesJsonLine,
    encodeCalJsonLine,
    encodeStandaloneJsonLine,
    encodeHelloLine,
    encodeFocStimWifiLine,
    encodeDisarmLine,
    encodeAsciiControlCommand,
    synthesizeFocStimVoiceTriadForMode,
    crossfadeFocStimVoiceTriads,
    createDefaultFocStimTelemetry,
    parseFocStimLine,
    modeIdToIndex,
    spatialModeToIndex,
    climaxStageToIndex,
    climaxProfileToIndex,
    finiteFloat,
    finiteInt
} from './FocStimProtocol.js';

export class FocStimDeviceManager {
    transportMode = 'usb'; // 'usb' | 'tcp' | 'virtual'
    connectionState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'
    deviceName = 'FOC-Stim V4 (Not Connected)';

    // Network & Security Provisioning State
    tcpHost = '';           // No SoftAP default: learned from hello_ack "ip" (Wi-Fi Setup over USB) or entered by the user
    tcpPort = FOCSTIM_TCP_DEFAULT_PORT;
    pairingToken = '';
    tcpSessionKey = '';
    deviceIp = '';          // Last station IP reported by hello_ack (0.0.0.0 = not on Wi-Fi)
    helloAck = null;        // Last parsed hello_ack payload ({ fw, ip, tcp_port, tcp_arm_en, tok_prov, stm32_caps, ... })
    wifiSetupState = 'idle'; // 'idle' | 'connecting' | 'connected' | 'failed'
    wifiSetupMessage = '';

    // Hardware & Synthesis Configuration
    topology = 1;           // 1 = 2P Bipolar, 2 = 3P Star, 3 = 4P Quad, 4 = 2x2 Dual Bipolar
    stm32OutputMode = 6;    // 6 = Coalesced Summed (only mode supported by firmware; interleaved 5 removed)
    // Last ESP macro extension params (bp_s, pan_x/pan_y, relief_n, afterglow_m, anti_hab, landing_pct, v3 3P physics),
    // re-used when a macro frame is dispatched without them (e.g. immediate drop-cut frames).
    _lastMacroExt = { bp_s: 0, pan_x: 0, pan_y: 0, relief_n: 3, afterglow_m: 6, anti_hab: 1, landing_pct: 88, texture: 0,
                      breath_en: 1, crest_en: 1, jitter_en: 1, character: 0, pulse_floor: 0,
                      engine: 2, tau_us: 355, q_det: 0, q_comf: 0, q_max: 0, elec_cm2: 10, elec_cm: 10, move_cms: 3,
                      shannon_k: FOCSTIM_DEFAULT_SHANNON_K, adapt_comp: 0, m8v: 0, cx_seq: 0, test_hz: 0, test_ma: 0, xf_s: 1.8,
                      q_comf_p: 75, q_max_p: 150, test_pps: 50, test_pad: 0, rest_s: 30, rest_every_s: 150, beat_seq: 0, flash_seq: 0, ev: 0,
                      cx_prof: 0, ellip: -1, hand: -1, c_bal: FOCSTIM_DEFAULT_CENTER_BALANCE, b_cap: FOCSTIM_DEFAULT_SCROTUM_B_CAP, tip_lock: 0, peel_en: 0,
                      pad_cm2: [...FOCSTIM_DEFAULT_PAD_AREAS_CM2], q_det_p: [0, 0, 0], q_max_p3: [0, 0, 0], tau_p: [0, 0, 0] };
    _virtualPadDeltaZ = [0, 0, 0, 0];
    _virtualSessionStartMs = 0;
    _lastTelemRxMs = 0;
    _rxGapWindowMs = [];
    synthSourceMode = 0;    // 0 = Paired Macro, 1 = Direct 3-Voice, 2 = Standalone Internal
    harmonicSteerSign = 1;  // +1 or -1
    calZeroAmps = FOCSTIM_DEFAULT_ZERO_BODY_AMPS;
    calMaxAmps = FOCSTIM_DEFAULT_MAX_BODY_AMPS;
    hardCeiling = FOCSTIM_DEFAULT_CEILING;
    targetPower = 0.0;
    slewPower = 0.0;
    armed = false;

    // Monotonic Sequence Counters (v2.7 Issues #14 & #18)
    stutterSeq = 0;
    dropSeq = 0;
    _lastInDrop = false;
    _lastStutterActive = false;

    // Standalone 10s Physical Button Confirmation Tracking (v2.7 Issue #4)
    standalonePendingUntilMs = 0;
    standaloneCountdownSec = 0;
    _standaloneCountdownTimer = null;

    // Live Normalized v2.7 Telemetry Snapshot
    telemetry = createDefaultFocStimTelemetry();
    lastError = null;
    lastSentLine = '';
    lastSentAtMs = 0;

    // Internal Transport Handles
    _serialPort = null;
    _serialReader = null;
    _serialWriter = null;
    _usbTextEncoder = (typeof TextEncoder !== 'undefined') ? new TextEncoder() : null;
    _serialReadLoopActive = false;
    _serialBuffer = '';
    _tcpUnsubLine = null;
    _tcpUnsubStatus = null;
    _tcpKeepaliveTimer = null;
    _tcpSessionSeq = 0;
    _useMainTcpSigner = false;
    _tcpWriteChain = Promise.resolve();
    _pendingChallengeResolver = null;
    _pendingAuthAckResolver = null;
    _pendingTokenInfoResolver = null;
    _pendingHelloAckResolvers = [];
    _pendingSetTokenResolver = null;
    _pendingTcpArmResolver = null;
    _pendingDisarmAckResolver = null;
    _autoProvisionInFlight = false;
    _lastPolicyDeniedNoticeMs = 0;
    _lastEncodeErrorMs = 0;
    _latchClearGuardUntilMs = 0;
    _lastSentMacroConfig = null;
    _configSyncTickCount = 0;
    _configRefreshCursor = 0;
    _virtualMacroState = null;
    _keepAwakeActive = false;
    _serialDisconnectHandler = null;
    _mockTransport = null;
    _usbStreamWriteInFlight = false;
    _usbPendingStreamLine = null;
    _lastVoicesTxMs = 0;
    _lastVoicesTxArmed = null;
    _lastVoicesTxXfSeq = null;
    _lastVoicesTxPower = null;

    // Callbacks
    onStatusChange = null;
    onTelemetryUpdate = null;
    onTokenInfo = null;
    onError = null;

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        if (options.transportMode) this.transportMode = options.transportMode;
        if (options.tcpHost) this.tcpHost = String(options.tcpHost).trim();
        if (options.tcpPort) this.tcpPort = finiteInt(options.tcpPort, FOCSTIM_TCP_DEFAULT_PORT, 1, 65535);
        if (options.pairingToken !== undefined) {
            this.pairingToken = String(options.pairingToken || '').trim();
        } else if (typeof localStorage !== 'undefined') {
            try {
                this.pairingToken = localStorage.getItem('focstim_v4_pairing_token') || '';
                const savedHost = localStorage.getItem('focstim_v4_tcp_host');
                if (savedHost) this.tcpHost = savedHost;
            } catch (_) {}
        }
        if (options.topology !== undefined) this.topology = finiteInt(options.topology, 1, 1, 4);
        if (options.stm32OutputMode !== undefined) {
            this.stm32OutputMode = 6; // Summed only; interleaved (5) no longer supported by firmware
        }
        if (options.synthSourceMode !== undefined) {
            this.synthSourceMode = finiteInt(options.synthSourceMode, 0, 0, 2);
        }
        if (options.hardCeiling !== undefined) {
            this.hardCeiling = finiteFloat(options.hardCeiling, FOCSTIM_DEFAULT_CEILING, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
        }
        this.setCallbacks(options);
    }

    setCallbacks(callbacks = {}) {
        if (callbacks.onFocStimStatusChange !== undefined) this.onStatusChange = callbacks.onFocStimStatusChange;
        else if (callbacks.onStatusChange !== undefined && !this.onStatusChange) this.onStatusChange = callbacks.onStatusChange;
        if (callbacks.onFocStimTelemetry !== undefined) this.onTelemetryUpdate = callbacks.onFocStimTelemetry;
        if (callbacks.onFocStimTokenInfo !== undefined) this.onTokenInfo = callbacks.onFocStimTokenInfo;
        if (callbacks.onFocStimError !== undefined) this.onError = callbacks.onFocStimError;
    }

    isConnected() {
        return this.connectionState === 'connected';
    }

    getStatus() {
        return {
            transportMode: this.transportMode,
            connectionState: this.connectionState,
            connected: this.connectionState === 'connected',
            deviceName: this.deviceName,
            tcpHost: this.tcpHost,
            tcpPort: this.tcpPort,
            pairingToken: this.pairingToken,
            hasPairingToken: Boolean(this.pairingToken && this.pairingToken.length >= 12),
            topology: this.topology,
            stm32OutputMode: this.stm32OutputMode,
            synthSourceMode: this.synthSourceMode,
            synthSource: this.synthSourceMode,
            harmonicSteerSign: this.harmonicSteerSign,
            steerSign: this.harmonicSteerSign,
            deviceIp: this.deviceIp,
            tcpArmEnabled: Boolean(this.telemetry.tcp_arm_en),
            tokenProvisioned: Boolean(this.telemetry.tok_prov),
            wifiSetupState: this.wifiSetupState,
            wifiSetupMessage: this.wifiSetupMessage,
            calZeroAmps: this.calZeroAmps,
            calMaxAmps: this.calMaxAmps,
            bodyCurrentZeroMa: Number((this.calZeroAmps * 1000).toFixed(2)),
            bodyCurrentMaxMa: Number((this.calMaxAmps * 1000).toFixed(1)),
            hardCeiling: this.hardCeiling,
            targetPower: this.targetPower,
            slewPower: this.slewPower,
            armed: this.armed,
            standaloneCountdownSec: this.standaloneCountdownSec,
            lastError: this.lastError,
            telemetry: { ...this.telemetry }
        };
    }

    saveConnectionPrefs() {
        if (typeof localStorage !== 'undefined') {
            try {
                if (this.pairingToken) {
                    localStorage.setItem('focstim_v4_pairing_token', this.pairingToken);
                }
                if (this.tcpHost) {
                    localStorage.setItem('focstim_v4_tcp_host', this.tcpHost);
                }
            } catch (_) {}
        }
    }

    /**
     * Connects to the built-in Virtual v2.7 Telemetry Sandbox for offline authoring, preview, and testing.
     */
    connectVirtualSandbox() {
        this._clearTimers();
        this.transportMode = 'virtual';
        this.connectionState = 'connected';
        this.deviceName = 'FOC-Stim V4 Virtual Sandbox (v3.2)';
        this.lastError = null;
        this.armed = false;
        this.targetPower = 0.0;
        this.slewPower = 0.0;
        this._virtualPadDeltaZ = [0, 0, 0, 0];
        this._virtualSessionStartMs = Date.now();
        this._lastTelemRxMs = 0;
        this._rxGapWindowMs = [];
        this._lastSentMacroConfig = null;
        this._lastVoiceStatic = null;
        this._voiceStaticRefreshTick = 0;
        this._configSyncTickCount = 0;
        this._configRefreshCursor = 0;
        this._virtualMacroState = null;
        this._lastTelemRxMs = 0;
        this._rxGapWindowMs = [];
        this._latchClearGuardUntilMs = 0;
        if (!this.pairingToken || this.pairingToken.length < 12) {
            this.pairingToken = generateRandomFocStimToken(20);
        }
        this.telemetry = {
            ...createDefaultFocStimTelemetry(),
            fw: FOCSTIM_FIRMWARE_VERSION,
            op_mode: 'STREAMER',
            synth_src: this.synthSourceMode,
            armed: false,
            stm32_play: false,
            latch: false,
            tcp_auth: true,
            tok_prov: true,
            tcp_arm_en: true,
            tcp_bridge_en: false,
            sa_pend: false,
            sa_conf: false,
            topo: this.topology,
            stm_mode: this.stm32OutputMode,
            ceil_mA: this.hardCeiling,
            cal_zero_mA: Number((this.calZeroAmps * 1000).toFixed(2)),
            cal_max_mA: Number((this.calMaxAmps * 1000).toFixed(1)),
            steer_sgn: this.harmonicSteerSign,
            knob_pct: 68.0,
            knob_lock: false,
            skin_ohm: [512.0, 518.0, this.topology >= 2 ? 534.0 : 0.0, this.topology >= 3 ? 540.0 : 0.0],
            temp_C: 29.2,
            bat_soc: 100,
            bat_V: 12.1,
            wall: true,
            lastUpdatedMs: Date.now()
        };
        this._emitStatus();
        this._emitTelemetry();
        return { ok: true, transportMode: 'virtual', deviceName: this.deviceName };
    }

    /**
     * Connects over Local USB Serial (115200 8N1) using WebSerial (`navigator.serial`)
     * or an injected `options.mockSerialPort` for unit tests.
     */
    async connectUsbSerial(options = {}) {
        if (this.connectionState === 'connecting') {
            return { ok: false, error: 'Connection already in progress' };
        }
        await this.disconnect('switching_to_usb');
        this.transportMode = 'usb';
        this.connectionState = 'connecting';
        this.lastError = null;
        this._emitStatus();

        try {
            let port = options.mockSerialPort || null;
            if (!port) {
                if (typeof navigator === 'undefined' || !navigator.serial || typeof navigator.serial.requestPort !== 'function') {
                    throw new Error('WebSerial (navigator.serial) is not available in this environment');
                }
                try {
                    port = await navigator.serial.requestPort();
                } catch (reqErr) {
                    // main.js select-serial-port returns '' when no VID 0x303A port is present
                    if (reqErr && (reqErr.name === 'NotFoundError' || /no port selected/i.test(String(reqErr.message || '')))) {
                        throw new Error('FOC-Stim (ESP32-S3, VID 303A) not found');
                    }
                    throw reqErr;
                }
            }

            if (typeof port.open === 'function') {
                // Web Serial's default 255-byte RX buffer overruns on the ~900 B 10 Hz telemetry lines and
                // [STM32] log bursts (BufferOverrunError), which used to end the read loop.
                await port.open({ baudRate: options.baudRate || FOCSTIM_USB_BAUD_RATE, bufferSize: 65536 });
            }
            // ESP32-S3 native USB CDC drops host-bound data while DTR is low
            if (typeof port.setSignals === 'function') {
                try {
                    await port.setSignals({ dataTerminalReady: true, requestToSend: false });
                } catch (_) {}
            }

            this._serialPort = port;
            this.telemetry.lastUpdatedMs = Date.now();

            // Detect cable unplug for this port
            if (!options.mockSerialPort && typeof navigator !== 'undefined' && navigator.serial
                && typeof navigator.serial.addEventListener === 'function') {
                this._serialDisconnectHandler = (ev) => {
                    const evPort = ev && (ev.port || ev.target);
                    if (evPort && evPort === this._serialPort) {
                        this._handleUsbLost('usb_unplugged');
                    }
                };
                navigator.serial.addEventListener('disconnect', this._serialDisconnectHandler);
            }

            // Start asynchronous line reader on port.readable
            this._startSerialReadLoop(port);

            // Switch to streamer mode and send hello; only declare connected once hello_ack arrives
            const helloAckPromise = this._waitForHelloAck(options.helloTimeoutMs || 3000);
            await this.sendRawLine('$HYPNO,streamer\n');
            await this.sendRawLine(encodeHelloLine(true));
            const ack = await helloAckPromise;
            if (!ack) {
                throw new Error('No hello_ack from FOC-Stim ESP32-S3 within 3 s (wrong port, or device busy/booting)');
            }

            this.connectionState = 'connected';
            this.deviceName = 'FOC-Stim V4 USB Serial (115200)';
            this.telemetry.op_mode = 'STREAMER';
            this.telemetry.latch = false;
            this._latchClearGuardUntilMs = 0;
            this._lastSentMacroConfig = null;
            this._lastVoiceStatic = null;
            this._voiceStaticRefreshTick = 0;
            this._configSyncTickCount = 0;
            this._configRefreshCursor = 0;

            // Query the device's USB pairing token (auto-provisions a strong token if still the boot token)
            await this.sendRawLine(encodeAsciiControlCommand('showtoken'));

            this._emitStatus();
            return { ok: true, transportMode: 'usb', deviceName: this.deviceName };
        } catch (err) {
            await this._closeSerialPortQuietly();
            this.connectionState = 'disconnected';
            this.deviceName = 'FOC-Stim V4 (Not Connected)';
            this.lastError = err && err.message ? err.message : String(err);
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }
    }

    async _startSerialReadLoop(port) {
        if (!port || !port.readable) return;
        this._serialReadLoopActive = true;
        this._serialBuffer = '';
        const decoder = new TextDecoder('utf-8');
        // Non-fatal Web Serial errors (BufferOverrunError, BreakError, FramingError, ParityError) close only the
        // current reader: port.readable is replaced and reading can continue. Only a missing port.readable
        // (NetworkError / device lost) or a user disconnect ends the loop.
        while (this._serialReadLoopActive && this._serialPort === port && port.readable) {
            let reader = null;
            try {
                reader = port.readable.getReader();
                this._serialReader = reader;
                while (this._serialReadLoopActive) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) {
                        const chunkStr = typeof value === 'string' ? value : decoder.decode(value, { stream: true });
                        this._ingestIncomingChunk(chunkStr);
                    }
                }
            } catch (err) {
                const name = err && err.name ? err.name : '';
                const recoverable = ['BufferOverrunError', 'BreakError', 'FramingError', 'ParityError'].includes(name);
                if (this._serialReadLoopActive && !recoverable) {
                    this.lastError = `USB Serial read error: ${err.message || err}`;
                    this._emitError(this.lastError);
                }
                if (recoverable) {
                    // A partial line may have been lost: discard it rather than parse a fragment
                    this._serialBuffer = '';
                }
            } finally {
                if (reader) {
                    try { reader.releaseLock(); } catch (_) {}
                }
                if (this._serialReader === reader) this._serialReader = null;
            }
            if (!this._serialReadLoopActive) break;
            // Brief pause before re-acquiring a reader (avoids a hot loop if the stream keeps erroring)
            await new Promise(r => setTimeout(r, 20));
        }
        // Read loop ended without a user disconnect -> device unplugged / port lost
        if (this._serialReadLoopActive && this._serialPort === port) {
            this._handleUsbLost('usb_read_loop_ended');
        }
    }

    async _closeSerialPortQuietly() {
        this._serialReadLoopActive = false;
        if (this._serialDisconnectHandler && typeof navigator !== 'undefined' && navigator.serial
            && typeof navigator.serial.removeEventListener === 'function') {
            try { navigator.serial.removeEventListener('disconnect', this._serialDisconnectHandler); } catch (_) {}
        }
        this._serialDisconnectHandler = null;
        if (this._serialReader) {
            try { await this._serialReader.cancel(); } catch (_) {}
            try { this._serialReader.releaseLock(); } catch (_) {}
            this._serialReader = null;
        }
        if (this._serialWriter) {
            try { this._serialWriter.releaseLock(); } catch (_) {}
            this._serialWriter = null;
        }
        if (this._serialPort) {
            const p = this._serialPort;
            this._serialPort = null;
            try {
                if (typeof p.close === 'function') await p.close();
            } catch (_) {}
        }
    }

    /**
     * Handles USB unplug / port loss: marks disconnected, clears armed state, releases keep-awake, notifies UI.
     */
    _handleUsbLost(reason = 'usb_unplugged') {
        if (this.transportMode !== 'usb' || this.connectionState === 'disconnected') return;
        this._closeSerialPortQuietly().catch(() => {});
        this._clearTimers();
        this.connectionState = 'disconnected';
        this.deviceName = 'FOC-Stim V4 (Not Connected)';
        this.armed = false;
        this.targetPower = 0.0;
        this.slewPower = 0.0;
        this.telemetry.armed = false;
        this.telemetry.stm32_play = false;
        this.telemetry.master_mA = 0.0;
        this.telemetry.rms_mA = [0.0, 0.0, 0.0, 0.0];
        if (this.wifiSetupState === 'connecting') {
            this.wifiSetupState = 'failed';
            this.wifiSetupMessage = 'USB disconnected during Wi-Fi setup';
        }
        this.lastError = `FOC-Stim USB disconnected (${reason}) — output disarmed`;
        this._emitError(this.lastError);
        this._emitStatus();
    }

    /**
     * Resolves with the next hello_ack payload, or null after timeoutMs.
     */
    _waitForHelloAck(timeoutMs = 3000) {
        return new Promise((resolve) => {
            let done = false;
            const waiter = (data) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(data);
            };
            const timer = setTimeout(() => {
                if (done) return;
                done = true;
                this._pendingHelloAckResolvers = this._pendingHelloAckResolvers.filter(w => w !== waiter);
                resolve(null);
            }, timeoutMs);
            this._pendingHelloAckResolvers.push(waiter);
        });
    }

    _applyHelloAck(data = {}) {
        this.helloAck = { ...data };
        const ip = typeof data.ip === 'string' ? data.ip.trim() : '';
        if (data.fw) this.telemetry.fw = String(data.fw);
        if (data.op_mode) this.telemetry.op_mode = String(data.op_mode);
        if (data.stm32_caps && typeof data.stm32_caps === 'object') this.telemetry.stm32_caps = { ...data.stm32_caps };
        if (data.tcp_port !== undefined) this.telemetry.tcp_port = finiteInt(data.tcp_port, FOCSTIM_TCP_DEFAULT_PORT, 1, 65535);
        if (data.tcp_arm_en !== undefined) this.telemetry.tcp_arm_en = Boolean(data.tcp_arm_en);
        if (data.tok_prov !== undefined) this.telemetry.tok_prov = Boolean(data.tok_prov);
        if (ip) {
            this.telemetry.ip = ip;
            if (ip !== '0.0.0.0') {
                this.deviceIp = ip;
                if (!this.tcpHost) {
                    this.tcpHost = ip;
                    this.saveConnectionPrefs();
                }
            }
        }
        const waiters = this._pendingHelloAckResolvers;
        this._pendingHelloAckResolvers = [];
        for (const w of waiters) {
            try { w(this.helloAck); } catch (_) {}
        }
    }

    /**
     * USB-only: sends `wifi "<ssid>" "<pass>"` (ESP joins as a Wi-Fi station), then polls `$HYPNO,hello`
     * every 2 s for up to 30 s until hello_ack reports a non-zero IP, which becomes the TCP host.
     */
    async configureWifiOverUsb(ssid, password = '', options = {}) {
        if (this.transportMode !== 'usb' || !this.isConnected()) {
            return { ok: false, error: 'Wi-Fi setup requires a USB connection to the FOC-Stim' };
        }
        let line;
        try {
            line = encodeFocStimWifiLine(ssid, password);
        } catch (err) {
            this.lastError = err.message || String(err);
            this._emitError(this.lastError);
            return { ok: false, error: this.lastError };
        }
        const pollMs = Math.max(500, Number(options.pollMs) || 2000);
        const timeoutMs = Math.max(pollMs, Number(options.timeoutMs) || 30000);
        this.wifiSetupState = 'connecting';
        this.wifiSetupMessage = `Joining "${String(ssid)}"...`;
        this.lastError = null;
        this._emitStatus();
        await this.sendRawLine(line);

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (this.transportMode !== 'usb' || !this.isConnected()) break;
            const ackPromise = this._waitForHelloAck(pollMs);
            await this.sendRawLine(encodeHelloLine(true));
            const ack = await ackPromise;
            const ip = ack && typeof ack.ip === 'string' ? ack.ip.trim() : '';
            if (ip && ip !== '0.0.0.0') {
                this.deviceIp = ip;
                this.tcpHost = ip;
                this.saveConnectionPrefs();
                this.wifiSetupState = 'connected';
                this.wifiSetupMessage = `Connected — device IP ${ip}`;
                this._emitStatus();
                return { ok: true, ip };
            }
            if (ack) {
                // hello_ack answered immediately: wait out the rest of the poll interval
                await new Promise(r => setTimeout(r, pollMs));
            }
        }
        this.wifiSetupState = 'failed';
        this.wifiSetupMessage = 'Device did not get a Wi-Fi IP within 30 s — check SSID/password and 2.4 GHz coverage';
        this.lastError = this.wifiSetupMessage;
        this._emitError(this.lastError);
        this._emitStatus();
        return { ok: false, error: this.wifiSetupMessage };
    }

    /**
     * Sprint 4: 1-click USB-to-Wi-Fi handoff wizard.
     * Provisions Wi-Fi credentials over the active USB link (when `ssid` is supplied),
     * captures the device IP & pairing token, cleanly disconnects USB, and authenticates
     * directly over Wi-Fi TCP (:55533).
     */
    async handoffUsbToWifi(options = {}) {
        const ssid = typeof options.ssid === 'string' ? options.ssid.trim() : '';
        const password = typeof options.password === 'string' ? options.password : '';
        let targetIp = typeof options.host === 'string' ? options.host.trim() : (this.deviceIp || this.tcpHost || '');
        const token = typeof options.token === 'string' && options.token.trim()
            ? options.token.trim()
            : (this.pairingToken || '');

        if (ssid) {
            const wifiRes = await this.configureWifiOverUsb(ssid, password, {
                pollMs: options.pollMs,
                timeoutMs: options.timeoutMs
            });
            if (!wifiRes || !wifiRes.ok || !wifiRes.ip) {
                return { ok: false, step: 'wifi_provision', error: (wifiRes && wifiRes.error) || 'Wi-Fi provisioning failed' };
            }
            targetIp = wifiRes.ip;
        }

        if (!targetIp || targetIp === '0.0.0.0') {
            return { ok: false, step: 'resolve_ip', error: 'No valid device IP available for Wi-Fi handoff' };
        }

        this.wifiSetupState = 'connecting';
        this.wifiSetupMessage = `Handing off to Wi-Fi TCP (${targetIp})...`;
        this._emitStatus();

        const tcpRes = await this.connectWifiTcp({
            host: targetIp,
            port: options.port || this.tcpPort,
            token,
            mockTcpTransport: options.mockTcpTransport
        });

        if (tcpRes && tcpRes.ok) {
            this.wifiSetupState = 'connected';
            this.wifiSetupMessage = `Switched to Wi-Fi TCP (${targetIp})`;
            this._emitStatus();
            return { ok: true, ip: targetIp, transportMode: 'tcp' };
        }

        this.wifiSetupState = 'failed';
        this.wifiSetupMessage = (tcpRes && tcpRes.error) || 'Wi-Fi TCP handoff failed';
        this._emitStatus();
        return { ok: false, step: 'tcp_connect', ip: targetIp, error: this.wifiSetupMessage };
    }

    /**
     * Connects over Wi-Fi TCP (Port 55533) via Electron Main-Process net.Socket (or `options.mockTcpTransport`)
     * and performs the v2.7 `getchallenge` -> `auth_hmac <64-bit FNV-1a digest>` handshake within 5 seconds.
     */
    async connectWifiTcp(options = {}) {
        if (this.connectionState === 'connecting') {
            return { ok: false, error: 'Connection already in progress' };
        }
        await this.disconnect('switching_to_tcp');
        this.transportMode = 'tcp';
        if (options.host) this.tcpHost = String(options.host).trim();
        if (options.port) this.tcpPort = finiteInt(options.port, FOCSTIM_TCP_DEFAULT_PORT, 1, 65535);
        if (options.token !== undefined) this.pairingToken = String(options.token || '').trim();
        if (!this.tcpHost && this.deviceIp) this.tcpHost = this.deviceIp;
        if (!this.tcpHost) {
            this.lastError = 'Device IP unknown — set up Wi-Fi over USB first';
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }
        // Never trust stale USB-side permission state: tcp_arm_en is re-learned from the TCP hello_ack
        this.telemetry.tcp_arm_en = false;

        const tokenCheck = validateFocStimToken(this.pairingToken);
        if (!tokenCheck.valid) {
            this.lastError = `TCP Authentication requires a valid 12–39 char device token (${tokenCheck.reason}). Connect via USB first and click "Read USB Token".`;
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }

        this.saveConnectionPrefs();
        this.connectionState = 'connecting';
        this.lastError = null;
        this._emitStatus();

        try {
            const mockTcp = options.mockTcpTransport || null;
            if (mockTcp) {
                this._mockTransport = mockTcp;
                mockTcp.onLine = (line) => this._handleIncomingLine(line);
                if (typeof mockTcp.connect === 'function') {
                    await mockTcp.connect(this.tcpHost, this.tcpPort);
                }
            } else {
                const api = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
                if (!api || typeof api.focstimTcpConnect !== 'function') {
                    throw new Error('Electron Main-Process TCP Bridge (focstimTcpConnect) is not available');
                }
                this._tcpUnsubLine = api.onFocStimTcpLine((payload) => {
                    if (payload && typeof payload.line === 'string') {
                        this._handleIncomingLine(payload.line);
                    }
                });
                this._tcpUnsubStatus = api.onFocStimTcpStatus((st) => {
                    // Socket closed while the challenge/auth handshake is pending -> immediate auth failure
                    if (st && st.connected === false && this.transportMode === 'tcp' && this.connectionState === 'connecting') {
                        this._failPendingAuth('Wi-Fi connection closed by the device during login — re-pair over USB to refresh the token');
                        return;
                    }
                    if (st && st.connected === false && this.transportMode === 'tcp' && this.connectionState === 'connected') {
                        this.armed = false;
                        this.connectionState = 'disconnected';
                        this.lastError = st.error || 'TCP connection closed by remote device';
                        this._clearTimers();
                        this._emitStatus();
                    }
                });

                const connRes = await api.focstimTcpConnect({
                    host: this.tcpHost,
                    port: this.tcpPort,
                    timeoutMs: options.timeoutMs || 4000
                });
                if (!connRes || !connRes.ok) {
                    throw new Error((connRes && connRes.error) || `Could not connect to ${this.tcpHost}:${this.tcpPort}`);
                }
            }

            // Step 1: Request challenge nonce within 5s kTcpAuthTimeoutMs window (v2.7 Issue #3 & #13)
            const noncePromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this._pendingChallengeResolver = null;
                    reject(new Error('Timed out waiting for getchallenge nonce from ESP32-S3 (5s auth window)'));
                }, options.authTimeoutMs || 3500);
                this._pendingChallengeResolver = (nonce, failMsg = null) => {
                    clearTimeout(timer);
                    if (failMsg) reject(new Error(failMsg));
                    else resolve(nonce);
                };
            });

            await this.sendRawLine(encodeAsciiControlCommand('getchallenge'));
            const challengeNonce = await noncePromise;

            // Step 2: Compute RFC 2104 HMAC-SHA256 digest and send auth_hmac
            this._tcpSessionSeq = 0;
            this._tcpWriteChain = Promise.resolve();
            const digest = computeFocStimChallengeDigest(this.pairingToken, challengeNonce);
            const authPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this._pendingAuthAckResolver = null;
                    reject(new Error('Timed out waiting for auth_hmac acknowledgment'));
                }, options.authTimeoutMs || 3500);
                this._pendingAuthAckResolver = (res) => {
                    clearTimeout(timer);
                    if (res && res.ok) resolve(res);
                    else reject(new Error((res && res.error) || 'TCP challenge-response authentication rejected'));
                };
            });

            await this.sendRawLine(encodeAsciiControlCommand('auth_hmac', digest));
            await authPromise;

            // Step 3: Authenticated! Derive per-session HMAC key, register with Main-Process TCP keepalive bridge
            // (so renderer stalls/window drags never starve the ESP32 watchdog), send signed hello, and start keepalive.
            this.tcpSessionKey = deriveFocStimSessionKey(this.pairingToken, challengeNonce);
            this._tcpSessionSeq = 0;
            this._useMainTcpSigner = false;
            if (!mockTcp) {
                const api = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
                if (api && typeof api.focstimTcpSetSession === 'function' && typeof api.focstimTcpSendSigned === 'function') {
                    await api.focstimTcpSetSession({ sessionKey: this.tcpSessionKey, seq: 0 });
                    this._useMainTcpSigner = true;
                }
            }
            this.connectionState = 'connected';
            this.deviceName = `FOC-Stim V4 Wi-Fi (${this.tcpHost}:${this.tcpPort})`;
            this.telemetry.tcp_auth = true;
            this.telemetry.latch = false;
            this._latchClearGuardUntilMs = 0;
            this._lastSentMacroConfig = null;
            this._lastVoiceStatic = null;
            this._voiceStaticRefreshTick = 0;
            this._configSyncTickCount = 0;
            this._configRefreshCursor = 0;
            this.telemetry.lastUpdatedMs = Date.now();

            // Signed hello -> hello_ack carries the device's live tcp_arm_en / tok_prov / ip / fw / stm32_caps
            const helloAckPromise = this._waitForHelloAck(options.helloTimeoutMs || 2000);
            await this._sendSignedCommand((macOpts) => encodeHelloLine(false, macOpts));
            this._startTcpKeepaliveTimer();
            const helloAck = await helloAckPromise;
            let armNotice = null;
            if (!helloAck) {
                armNotice = 'Connected over Wi-Fi, but the device did not report its arming policy (no hello_ack) — arming may be refused';
            } else if (!helloAck.tcp_arm_en) {
                armNotice = 'Connected over Wi-Fi, but arming over Wi-Fi is disabled — enable "Allow arming over Wi-Fi" over USB';
            }
            if (armNotice) {
                this.lastError = armNotice;
                this._emitError(armNotice);
            }

            this._emitStatus();
            return {
                ok: true,
                transportMode: 'tcp',
                deviceName: this.deviceName,
                authenticated: true,
                tcpArmEnabled: Boolean(this.telemetry.tcp_arm_en),
                warning: armNotice
            };
        } catch (err) {
            await this.disconnect('tcp_auth_failed');
            this.lastError = err && err.message ? err.message : String(err);
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }
    }

    _startTcpKeepaliveTimer() {
        if (this._tcpKeepaliveTimer) clearInterval(this._tcpKeepaliveTimer);
        this._tcpKeepaliveTimer = setInterval(() => {
            if (this.transportMode !== 'tcp' || this.connectionState !== 'connected') return;
            const idleMs = Date.now() - (this.lastSentAtMs || 0);
            if (idleMs >= 2200) {
                this._sendSignedCommand((macOpts) => (
                    (macOpts.sessionKey || macOpts.reserveMacBytes) ? encodeHelloLine(false, macOpts) : 'status\n'
                )).catch(() => {});
            }
        }, 2500);
        if (this._tcpKeepaliveTimer && typeof this._tcpKeepaliveTimer.unref === 'function') {
            this._tcpKeepaliveTimer.unref();
        }
    }

    _ingestIncomingChunk(chunkStr) {
        this._serialBuffer += String(chunkStr || '');
        if (this._serialBuffer.length > 8192) {
            this._serialBuffer = this._serialBuffer.slice(-4096);
        }
        let nlIdx = this._serialBuffer.indexOf('\n');
        while (nlIdx !== -1) {
            const line = this._serialBuffer.slice(0, nlIdx).trim();
            this._serialBuffer = this._serialBuffer.slice(nlIdx + 1);
            if (line) {
                this._handleIncomingLine(line);
            }
            nlIdx = this._serialBuffer.indexOf('\n');
        }
    }

    _handleIncomingLine(rawLine) {
        const parsed = parseFocStimLine(rawLine, this.telemetry);
        if (!parsed) return;

        if (parsed.kind === 'telemetry' && parsed.telemetry) {
            // Keep the raw lines for in-app diagnostics (no serial monitor needed while on Wi-Fi)
            if (String(rawLine).trim().startsWith('{')) {
                this.lastStatusLine = String(rawLine).trim();          // full `status` reply (keepalive, ~2.5 s)
                this.lastStatusLineMs = Date.now();
            } else {
                this.lastTelemLine = String(rawLine).trim();           // $HYPNO,telem (10 Hz)
            }
            const nextTelemetry = parsed.telemetry;
            const nowMs = Date.now();
            if (!String(rawLine).trim().startsWith('{')) {
                if (this._lastTelemRxMs > 0) {
                    const gap = Math.max(0, nowMs - this._lastTelemRxMs);
                    if (gap < 2000) {
                        this._rxGapWindowMs.push(gap);
                        if (this._rxGapWindowMs.length > 60) this._rxGapWindowMs.shift();
                        const sorted = [...this._rxGapWindowMs].sort((a, b) => a - b);
                        const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
                        nextTelemetry.rx_gap_ms = Math.round(gap);
                        nextTelemetry.rx_gap_p99_ms = Math.round(sorted[p99Idx] || gap);
                    }
                }
                this._lastTelemRxMs = nowMs;
            }
            // Suppress stale in-flight 10 Hz `$HYPNO,telem` packets with `wd_latch:true` that were emitted
            // by the ESP32 before our explicit `clearWatchdogLatch()` disarm arrived.
            if (!nextTelemetry.latch) {
                this._latchClearGuardUntilMs = 0;
            } else if (nowMs < (this._latchClearGuardUntilMs || 0)) {
                nextTelemetry.latch = false;
            }
            const prevTelem = this.telemetry || {};
            const prevStatusSig = `${this.armed ? 1 : 0}|${prevTelem.latch ? 1 : 0}|${prevTelem.op_mode}|${prevTelem.synth_src}|${prevTelem.sa_pend ? 1 : 0}|${prevTelem.sa_conf ? 1 : 0}|${prevTelem.tcp_arm_en ? 1 : 0}|${prevTelem.tok_prov ? 1 : 0}|${prevTelem.stm32_dfu ? 1 : 0}|${prevTelem.topo}|${prevTelem.stm_mode}`;
            this.telemetry = nextTelemetry;
            const sinceArmCmd = nowMs - (this._lastArmCommandMs || 0);
            if (!this.telemetry.latch && sinceArmCmd >= 0 && sinceArmCmd < 250 && this._lastArmCommandState !== undefined) {
                this.armed = Boolean(this._lastArmCommandState);
                this.telemetry.armed = this.armed;
            } else {
                this.armed = Boolean(this.telemetry.armed);
            }
            if (this.telemetry.sa_conf && this._standaloneCountdownTimer) {
                this._clearStandaloneCountdown();
            }
            this._syncKeepAwake();
            this._emitTelemetry();
            const nextStatusSig = `${this.armed ? 1 : 0}|${this.telemetry.latch ? 1 : 0}|${this.telemetry.op_mode}|${this.telemetry.synth_src}|${this.telemetry.sa_pend ? 1 : 0}|${this.telemetry.sa_conf ? 1 : 0}|${this.telemetry.tcp_arm_en ? 1 : 0}|${this.telemetry.tok_prov ? 1 : 0}|${this.telemetry.stm32_dfu ? 1 : 0}|${this.telemetry.topo}|${this.telemetry.stm_mode}`;
            if (nextStatusSig !== prevStatusSig) {
                this._emitStatus();
            }
            return;
        }

        if (parsed.kind === 'challenge' && parsed.nonce) {
            if (typeof this._pendingChallengeResolver === 'function') {
                const cb = this._pendingChallengeResolver;
                this._pendingChallengeResolver = null;
                cb(parsed.nonce);
            }
            return;
        }

        if (parsed.kind === 'hello_ack') {
            this._applyHelloAck(parsed.data || {});
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (parsed.kind === 'token_info') {
            if (parsed.provisioned) {
                if (parsed.token && parsed.token !== 'REDACTED') {
                    this.pairingToken = parsed.token;
                    this.saveConnectionPrefs();
                }
            } else if (this.transportMode === 'usb' && !this._autoProvisionInFlight) {
                // Boot token can never authenticate over TCP: auto-provision a strong token over USB.
                // The local token is only replaced once the device acks {"token_updated":true}.
                this._autoProvisionInFlight = true;
                const freshToken = generateRandomFocStimToken(20);
                this.provisionUsbToken(freshToken)
                    .catch(() => {})
                    .finally(() => { this._autoProvisionInFlight = false; });
            }
            this.telemetry.tok_prov = Boolean(parsed.provisioned);
            // Firmware token_info does not carry policy flags: only update them when present
            if (parsed.data?.tcp_arm_en !== undefined) this.telemetry.tcp_arm_en = Boolean(parsed.data.tcp_arm_en);
            if (parsed.data?.tcp_bridge_en !== undefined) this.telemetry.tcp_bridge_en = Boolean(parsed.data.tcp_bridge_en);
            if (typeof this._pendingTokenInfoResolver === 'function') {
                const cb = this._pendingTokenInfoResolver;
                this._pendingTokenInfoResolver = null;
                cb(parsed);
            }
            if (typeof this.onTokenInfo === 'function') {
                try { this.onTokenInfo(parsed); } catch (_) {}
            }
            this._emitStatus();
            return;
        }

        if (parsed.kind === 'ack') {
            const d = parsed.data || {};
            const cmd = String(d.cmd || '').toLowerCase();
            let controlAckChanged = false;
            if (cmd === 'auth_hmac' || d.tcp_auth === true) {
                this.telemetry.tcp_auth = true;
                controlAckChanged = true;
                if (typeof this._pendingAuthAckResolver === 'function') {
                    const cb = this._pendingAuthAckResolver;
                    this._pendingAuthAckResolver = null;
                    cb({ ok: true, data: d });
                }
            }
            if (d.armed === false && d.latch !== true && typeof this._pendingDisarmAckResolver === 'function') {
                const cb = this._pendingDisarmAckResolver;
                this._pendingDisarmAckResolver = null;
                cb({ ok: true, data: d });
            }
            if (d.token && typeof d.token === 'string') {
                this.pairingToken = d.token;
                this.telemetry.tok_prov = true;
                this.saveConnectionPrefs();
                controlAckChanged = true;
            }
            if (d.token_updated !== undefined && typeof this._pendingSetTokenResolver === 'function') {
                const cb = this._pendingSetTokenResolver;
                this._pendingSetTokenResolver = null;
                cb({ ok: d.token_updated === true, data: d });
                controlAckChanged = true;
            }
            if (d.tcp_arm_en !== undefined || d.tcp_arming_allowed !== undefined) {
                this.telemetry.tcp_arm_en = Boolean(d.tcp_arm_en ?? d.tcp_arming_allowed);
                controlAckChanged = true;
                if (typeof this._pendingTcpArmResolver === 'function') {
                    const cb = this._pendingTcpArmResolver;
                    this._pendingTcpArmResolver = null;
                    cb({ ok: true, tcp_arm_en: this.telemetry.tcp_arm_en });
                }
            }
            if (d.tcp_bridge_en !== undefined || d.tcp_bridge_allowed !== undefined) {
                this.telemetry.tcp_bridge_en = Boolean(d.tcp_bridge_en ?? d.tcp_bridge_allowed);
                controlAckChanged = true;
            }
            if (d.mode && typeof d.mode === 'string') {
                this.telemetry.op_mode = d.mode;
                controlAckChanged = true;
            }
            if (d.stm32_dfu !== undefined) {
                this.telemetry.stm32_dfu = Boolean(d.stm32_dfu);
                controlAckChanged = true;
            }
            if (d.stm32_reset === true) {
                this.telemetry.stm32_dfu = false;
                controlAckChanged = true;
            }
            if (d.steer_sign !== undefined) {
                this.harmonicSteerSign = Number(d.steer_sign) < 0 ? -1 : 1;
                this.telemetry.steer_sgn = this.harmonicSteerSign;
                controlAckChanged = true;
            }
            if (parsed.type === 'standalone_ack') {
                this.telemetry.sa_pend = Boolean(d.awaiting_button_confirm);
                this.telemetry.armed = Boolean(d.armed);
                this.armed = this.telemetry.armed;
                controlAckChanged = true;
            }
            // Routine 40 Hz stream ACKs (`{"type":"ack","seq":...,"armed":...,"master_mA":...,"latch":...}`)
            // should NOT trigger 40 Hz full Vue status re-renders unless latch/armed state actually transitioned.
            if (!controlAckChanged && d.latch !== undefined) {
                const ackLatch = Boolean(d.latch);
                const nowMs = Date.now();
                if (!ackLatch) {
                    this._latchClearGuardUntilMs = 0;
                    if (this.telemetry.latch) {
                        this.telemetry.latch = false;
                        controlAckChanged = true;
                    }
                } else if (nowMs >= (this._latchClearGuardUntilMs || 0) && !this.telemetry.latch) {
                    this.telemetry.latch = true;
                    this.telemetry.armed = false;
                    this.armed = false;
                    controlAckChanged = true;
                }
            }
            if (controlAckChanged) {
                this._emitStatus();
            }
            return;
        }

        if (parsed.kind === 'error') {
            let reason = parsed.reason || 'unknown_error';
            // Firmware v4 names the rejected command keyword and line length (never its arguments)
            if (parsed.data && parsed.data.cmd !== undefined) {
                reason = `${reason} (cmd "${String(parsed.data.cmd)}", ${Number(parsed.data.len) || 0} chars)`;
            }
            const authPending = (typeof this._pendingAuthAckResolver === 'function')
                || (typeof this._pendingChallengeResolver === 'function');

            // Auth handshake errors -> immediate failure with an actionable message (no 3.5 s timeout)
            if (authPending) {
                let authMsg = null;
                if (reason.includes('auth_rate_limited')) {
                    authMsg = 'Too many Wi-Fi login attempts — wait a few seconds and try again';
                } else if (reason.includes('tcp_session_timeout')) {
                    authMsg = 'Wi-Fi login timed out on the device — check the network and retry';
                } else if (reason.includes('unauthorized_or_policy_denied') || reason.includes('auth_hmac') || reason.includes('unauthenticated')) {
                    authMsg = 'Wi-Fi login rejected — re-pair over USB to refresh the token';
                }
                if (authMsg) {
                    this._failPendingAuth(authMsg);
                    return;
                }
            }

            // Armed frames over TCP while tcparm is off are denied once per frame (40 Hz): collapse into one notice
            if (reason.includes('unauthorized_or_policy_denied') && this.transportMode === 'tcp' && this.isConnected()) {
                this.telemetry.tcp_arm_en = false;
                const notice = 'Arming over Wi-Fi is disabled — enable it over USB';
                const nowMs = Date.now();
                if (this.lastError !== notice || (nowMs - this._lastPolicyDeniedNoticeMs) > 10000) {
                    this._lastPolicyDeniedNoticeMs = nowMs;
                    this.lastError = notice;
                    this._emitError(notice);
                    this._emitStatus();
                }
                return;
            }

            // Pending settoken rejected by firmware
            if (typeof this._pendingSetTokenResolver === 'function' && /token|denied|usb/i.test(reason)) {
                const cb = this._pendingSetTokenResolver;
                this._pendingSetTokenResolver = null;
                cb({ ok: false, error: reason });
            }

            this.lastError = `FOC-Stim Firmware Error: ${reason}`;
            if (reason.includes('watchdog_latched')) {
                this.telemetry.latch = true;
                this.telemetry.armed = false;
                this.armed = false;
            }
            this._emitError(this.lastError);
            this._emitStatus();
        }
    }

    /**
     * Allocates the next per-instance monotonic TCP session sequence number and returns MAC options.
     * Must only be called inside the serialized `_tcpWriteChain` so wire order matches `seq` order.
     */
    _nextTcpMacOpts() {
        if (this.transportMode === 'tcp' && this.tcpSessionKey) {
            this._tcpSessionSeq = (this._tcpSessionSeq + 1) >>> 0;
            return { sessionKey: this.tcpSessionKey, seq: this._tcpSessionSeq };
        }
        return {};
    }

    /**
     * Low-level TCP socket write executed inside `_tcpWriteChain`.
     */
    async _writeTcpRawLine(line) {
        const cleanLine = String(line || '').endsWith('\n') ? String(line) : `${String(line || '')}\n`;
        this.lastSentLine = cleanLine.trim();
        this.lastSentAtMs = Date.now();
        if (this._mockTransport && typeof this._mockTransport.send === 'function') {
            await this._mockTransport.send(cleanLine);
            return { ok: true };
        }
        const api = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
        if (!api || typeof api.focstimTcpSend !== 'function') {
            return { ok: false, error: 'Electron TCP bridge unavailable' };
        }
        return await api.focstimTcpSend(cleanLine);
    }

    /**
     * Serializes per-instance sequence allocation, HMAC signing, and TCP socket transmission
     * so concurrent 40 Hz ticks, keepalives, cal updates, and E-stop/disconnect frames never
     * race on sequence numbers or arrive out-of-order.
     */
    async _sendSignedCommand(buildLineFn, options = {}) {
        if (this.transportMode === 'tcp') {
            if (this._useMainTcpSigner && !this._mockTransport) {
                const api = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
                if (api && typeof api.focstimTcpSendSigned === 'function') {
                    const op = async () => {
                        const unsignedLine = buildLineFn({ reserveMacBytes: true });
                        this.lastSentAtMs = Date.now();
                        const res = await api.focstimTcpSendSigned(unsignedLine);
                        if (res && typeof res.line === 'string') {
                            this.lastSentLine = res.line.trim();
                        } else {
                            this.lastSentLine = String(unsignedLine || '').trim();
                        }
                        return { ...(res || { ok: false }), line: (res && res.line) || unsignedLine };
                    };
                    const p = (this._tcpWriteChain || Promise.resolve()).then(op, op);
                    this._tcpWriteChain = p.catch(() => {});
                    return await p;
                }
            }
            const op = async () => {
                const prevSeq = this._tcpSessionSeq;
                const macOpts = this._nextTcpMacOpts();
                let line;
                try {
                    line = buildLineFn(macOpts);
                } catch (err) {
                    this._tcpSessionSeq = prevSeq;
                    throw err;
                }
                const res = await this._writeTcpRawLine(line);
                return { ...res, line };
            };
            const p = (this._tcpWriteChain || Promise.resolve()).then(op, op);
            this._tcpWriteChain = p.catch(() => {});
            return await p;
        }
        const line = buildLineFn({});
        const res = await this.sendRawLine(line, options);
        return { ...res, line };
    }

    /**
     * Transmits a single newline-terminated ASCII or JSON command over the active transport.
     */
    async sendRawLine(line, options = {}) {
        const cleanLine = String(line || '').endsWith('\n') ? String(line) : `${String(line || '')}\n`;
        if (this.transportMode === 'tcp') {
            const op = () => this._writeTcpRawLine(cleanLine);
            const p = (this._tcpWriteChain || Promise.resolve()).then(op, op);
            this._tcpWriteChain = p.catch(() => {});
            return await p;
        }
        this.lastSentLine = cleanLine.trim();
        this.lastSentAtMs = Date.now();

        if (this.transportMode === 'virtual') {
            this._simulateVirtualCommand(cleanLine);
            return { ok: true, virtual: true };
        }

        if (this.transportMode === 'usb') {
            if (!this._serialPort) return { ok: false, error: 'USB Serial port not open' };
            const coalesceStream = Boolean(options && options.coalesceStream);
            if (!coalesceStream) {
                // Control commands (disarm, setknob, hello, cal, etc.) cancel any queued periodic stream frame.
                this._usbPendingStreamLine = null;
            } else if (this._usbStreamWriteInFlight) {
                // Latest-frame coalescing: replace stale periodic frame instead of stacking _usbWriteChain.
                this._usbPendingStreamLine = cleanLine;
                return { ok: true, coalesced: true };
            }

            if (typeof this._serialPort.writeLine === 'function') {
                if (!coalesceStream) {
                    const op = () => this._serialPort.writeLine(cleanLine);
                    const p = (this._usbWriteChain || Promise.resolve()).then(op, op);
                    this._usbWriteChain = p.catch(() => {});
                    await p;
                    return { ok: true };
                }
                this._usbStreamWriteInFlight = true;
                const op = async () => {
                    let current = cleanLine;
                    try {
                        while (current) {
                            await this._serialPort.writeLine(current);
                            current = this._usbPendingStreamLine;
                            this._usbPendingStreamLine = null;
                        }
                        return { ok: true };
                    } finally {
                        this._usbStreamWriteInFlight = false;
                    }
                };
                const p = (this._usbWriteChain || Promise.resolve()).then(op, op);
                this._usbWriteChain = p.catch(() => {});
                return await p;
            }
            if (this._serialPort.writable) {
                const writeSingleUsbLine = async (payloadLine) => {
                    if (!this._serialPort || !this._serialPort.writable) {
                        return { ok: false, error: 'USB Serial port is not writable' };
                    }
                    let writer = this._serialWriter;
                    if (!writer) {
                        writer = this._serialPort.writable.getWriter();
                        this._serialWriter = writer;
                    }
                    const encoder = this._usbTextEncoder || (this._usbTextEncoder = new TextEncoder());
                    const bytes = encoder.encode(payloadLine);
                    let timeoutId = null;
                    try {
                        const writePromise = writer.write(bytes);
                        writePromise.catch(() => {});
                        await Promise.race([
                            writePromise,
                            new Promise((_, reject) => {
                                timeoutId = setTimeout(() => reject(new Error('USB Serial write timed out')), 180);
                            })
                        ]);
                        return { ok: true };
                    } catch (err) {
                        try { writer.releaseLock(); } catch (_) {}
                        if (this._serialWriter === writer) this._serialWriter = null;
                        return { ok: false, error: err && err.message ? err.message : String(err) };
                    } finally {
                        if (timeoutId) clearTimeout(timeoutId);
                    }
                };
                if (!coalesceStream) {
                    const writeOp = () => writeSingleUsbLine(cleanLine);
                    this._usbWriteChain = (this._usbWriteChain || Promise.resolve()).then(writeOp, writeOp);
                    return await this._usbWriteChain;
                }
                this._usbStreamWriteInFlight = true;
                const writeOp = async () => {
                    let current = cleanLine;
                    let lastRes = { ok: true };
                    try {
                        while (current) {
                            lastRes = await writeSingleUsbLine(current);
                            if (!lastRes.ok) {
                                this._usbPendingStreamLine = null;
                                break;
                            }
                            current = this._usbPendingStreamLine;
                            this._usbPendingStreamLine = null;
                        }
                        return lastRes;
                    } finally {
                        this._usbStreamWriteInFlight = false;
                    }
                };
                this._usbWriteChain = (this._usbWriteChain || Promise.resolve()).then(writeOp, writeOp);
                return await this._usbWriteChain;
            }
            return { ok: false, error: 'USB Serial port is not writable' };
        }

        return { ok: false, error: 'Unsupported transport mode' };
    }

    /**
     * Simulates hardware behavior and telemetry updates when running in the Virtual v2.7 Sandbox.
     */
    _simulateVirtualCommand(cleanLine) {
        const trimmed = cleanLine.trim();
        if (!trimmed) return;

        if (trimmed === 'disarm' || trimmed === '{"type":"disarm"}') {
            this.armed = false;
            this.targetPower = 0.0;
            this.slewPower = 0.0;
            this.telemetry.armed = false;
            this.telemetry.stm32_play = false;
            this.telemetry.latch = false;
            this.telemetry.sa_pend = false;
            this.telemetry.sa_conf = false;
            this.telemetry.master_mA = 0.0;
            this.telemetry.rms_mA = [0.0, 0.0, 0.0, 0.0];
            this.telemetry.v0.amp = 0.0;
            this.telemetry.v1.amp = 0.0;
            this.telemetry.v2.amp = 0.0;
            this._clearStandaloneCountdown();
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (trimmed === 'showtoken') {
            if (!this.pairingToken || this.pairingToken.length < 12) {
                this.pairingToken = generateRandomFocStimToken(20);
            }
            this._handleIncomingLine(JSON.stringify({
                type: 'token_info',
                token: this.pairingToken,
                provisioned: true,
                tcp_arm_en: this.telemetry.tcp_arm_en,
                tcp_bridge_en: this.telemetry.tcp_bridge_en
            }));
            return;
        }

        if (trimmed.startsWith('settoken ')) {
            const tok = trimmed.slice(9).trim();
            const check = validateFocStimToken(tok);
            if (check.valid) {
                this._handleIncomingLine(JSON.stringify({ type: 'ack', cmd: 'settoken', token_updated: true, provisioned: true }));
            } else {
                this._handleIncomingLine(JSON.stringify({ type: 'error', reason: `token_${check.reason}` }));
            }
            return;
        }

        if (trimmed.startsWith('tcparm ')) {
            const allow = trimmed.slice(7).trim() === '1';
            this._handleIncomingLine(JSON.stringify({ type: 'ack', tcp_arming_allowed: allow, tcp_arm_en: allow }));
            return;
        }

        if (trimmed === '$HYPNO,hello' || trimmed === '{"type":"hello"}') {
            this._handleIncomingLine(`$HYPNO,hello_ack,${JSON.stringify({
                fw: FOCSTIM_FIRMWARE_VERSION,
                op_mode: 'MULTI_OSC_STREAMER',
                ip: this.deviceIp || '0.0.0.0',
                tcp_port: FOCSTIM_TCP_DEFAULT_PORT,
                tcp_arm_en: Boolean(this.telemetry.tcp_arm_en),
                tok_prov: Boolean(this.telemetry.tok_prov)
            })}`);
            return;
        }

        if (trimmed.startsWith('tcpbridge ')) {
            this.telemetry.tcp_bridge_en = trimmed.slice(10).trim() === '1';
            this._emitStatus();
            return;
        }

        if (trimmed.startsWith('steersign ')) {
            const sgn = Number(trimmed.slice(10).trim()) < 0 ? -1 : 1;
            this.harmonicSteerSign = sgn;
            this.telemetry.steer_sgn = sgn;
            this._emitStatus();
            return;
        }

        if (trimmed.startsWith('setcal ')) {
            const parts = trimmed.slice(7).trim().split(/\s+/);
            if (parts.length >= 2) {
                this.calZeroAmps = finiteFloat(parts[0], 0.002, 0.0, 0.025, 4);
                this.calMaxAmps = finiteFloat(parts[1], 0.100, 0.010, FOCSTIM_HARD_MAX_BODY_AMPS, 4);
                this.telemetry.cal_zero_mA = Number((this.calZeroAmps * 1000).toFixed(2));
                this.telemetry.cal_max_mA = Number((this.calMaxAmps * 1000).toFixed(1));
                this._emitTelemetry();
                this._emitStatus();
            }
            return;
        }

        if (trimmed.startsWith('setknob ')) {
            const frac = Math.min(1, Math.max(0, Number(trimmed.slice(8).trim()) || 0));
            this.telemetry.knob_pct = Number((frac * 100).toFixed(1));
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (trimmed.startsWith('lockknob ')) {
            // v3.2: STM32 enforces unconditional physical knob authority in Multi-Oscillator modes
            this.telemetry.knob_lock = false;
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (trimmed === 'stm32dfu' || trimmed === 'bootloader') {
            this.armed = false;
            this.telemetry.armed = false;
            this.telemetry.stm32_play = false;
            this.telemetry.op_mode = 'BRIDGE';
            this.telemetry.stm32_dfu = true;
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (trimmed === 'stm32reset') {
            this.telemetry.op_mode = 'STREAMER';
            this.telemetry.stm32_dfu = false;
            this._emitTelemetry();
            this._emitStatus();
            return;
        }

        if (trimmed.startsWith('{')) {
            try {
                const obj = JSON.parse(trimmed);
                if (obj.type === 'macro') {
                    this._updateVirtualTelemetryFromMacro(obj);
                } else if (obj.type === 'voices') {
                    this._updateVirtualTelemetryFromVoices(obj);
                } else if (obj.type === 'cal') {
                    if (obj.zero_amps !== undefined) this.calZeroAmps = finiteFloat(obj.zero_amps, this.calZeroAmps, 0, 0.025, 4);
                    if (obj.max_amps !== undefined) this.calMaxAmps = finiteFloat(obj.max_amps, this.calMaxAmps, 0.010, FOCSTIM_HARD_MAX_BODY_AMPS, 4);
                    this.telemetry.cal_zero_mA = Number((this.calZeroAmps * 1000).toFixed(2));
                    this.telemetry.cal_max_mA = Number((this.calMaxAmps * 1000).toFixed(1));
                    this._emitTelemetry();
                } else if (obj.type === 'standalone') {
                    if (obj.enable && obj.armed) {
                        this.telemetry.synth_src = 2;
                        this.telemetry.sa_pend = true;
                        this.telemetry.sa_conf = false;
                        this.telemetry.armed = false;
                        this._emitTelemetry();
                        this._emitStatus();
                    } else {
                        this.telemetry.synth_src = 0;
                        this.telemetry.sa_pend = false;
                        this.telemetry.sa_conf = false;
                        this.telemetry.armed = false;
                        this._clearStandaloneCountdown();
                        this._emitTelemetry();
                        this._emitStatus();
                    }
                }
            } catch (_) {}
        }
    }

    _updateVirtualTelemetryFromMacro(macroDelta) {
        const macro = { ...(this._virtualMacroState || {}), ...(macroDelta || {}) };
        this._virtualMacroState = macro;
        if (this.telemetry.latch && macro.armed) {
            // Latched watchdog requires explicit disarm first (v2.7 Issue #8)
            return;
        }
        const isArmed = Boolean(macro.armed);
        this.armed = isArmed;
        this.topology = finiteInt(macro.topo, 1, 1, 4);
        this.stm32OutputMode = 6;
        this.hardCeiling = finiteFloat(macro.ceil, 75.0, 0, FOCSTIM_HARD_CEILING_MAX, 1);
        const inDrop = Boolean((macro.flags || 0) & FOCSTIM_EVENT_FLAGS.FLAG_FRACTIONATION_DROP);
        const rawTarget = isArmed ? Math.min(this.hardCeiling, Number(macro.power) || 0) : 0;
        const effTarget = inDrop ? (rawTarget * (finiteFloat(macro.floor_pct, 75, 0, 95) / 100.0)) : rawTarget;
        this.targetPower = effTarget;

        // Slew power smoothly on upward steps, instant on drop cuts / disarm
        if (!isArmed || effTarget < this.slewPower || inDrop) {
            this.slewPower = effTarget;
        } else {
            const maxStep = Math.max(0.2, (Number(macro.slew) || 4.0) * 0.05);
            this.slewPower = Math.min(effTarget, this.slewPower + maxStep);
        }

        const triad = synthesizeFocStimVoiceTriadForMode(macro.mode, {
            topo: this.topology,
            stm_mode: this.stm32OutputMode,
            engine: macro.engine ?? 2,
            character: macro.character ?? 0,
            m8v: macro.m8v ?? 0,
            armed: isArmed ? 1 : 0,
            power: this.slewPower,
            ceil: this.hardCeiling,
            breath: macro.breath,
            dadt: macro.dadt,
            pan: macro.pan,
            pan_x: macro.pan_x,
            pan_y: macro.pan_y
        });

        this._applyVirtualTriadToTelemetry(triad, macro.mode, macro.spatial, macro.climax, 0, macro);
    }

    /**
     * Simulates a curved-pad impedance jump (ΔZ_i ratio, e.g. 0.45 for +45% or 0.90 for +90% peel)
     * in the Virtual Sandbox to verify Peel Sting Guard derating, warnings, and soft-mute telemetry.
     */
    simulateVirtualPadPeel(padIdx = 0, deltaZRatio = 0.0) {
        const idx = finiteInt(padIdx, 0, 0, 3);
        const ratio = Math.max(-0.5, Math.min(3.0, Number(deltaZRatio) || 0.0));
        this._virtualPadDeltaZ[idx] = ratio;
        const baseOhms = [512.0, 518.0, 534.0, 540.0];
        const peelEn = Boolean(this._lastMacroExt ? Number(this._lastMacroExt.peel_en) > 0 : false);
        const peel = [0, 0, 0, 0];
        const peel_g = [1.0, 1.0, 1.0, 1.0];
        const skin_ohm = [0, 0, 0, 0];
        for (let i = 0; i < 4; i++) {
            const active = (i < 2) || (i === 2 && this.topology >= 2) || (i === 3 && this.topology >= 3);
            if (!active) {
                skin_ohm[i] = 0.0;
                continue;
            }
            const dz = this._virtualPadDeltaZ[i] || 0.0;
            skin_ohm[i] = Number((baseOhms[i] * (1.0 + dz)).toFixed(1));
            if (peelEn) {
                if (dz > 0.80) {
                    peel[i] = 2;
                    peel_g[i] = 0.0;
                } else if (dz >= 0.25) {
                    peel[i] = 1;
                    const frac = Math.min(1.0, (dz - 0.25) / 0.35);
                    peel_g[i] = Number((1.0 - 0.55 * frac).toFixed(2));
                }
            }
        }
        this.telemetry = {
            ...this.telemetry,
            skin_ohm,
            peel,
            peel_g,
            lastUpdatedMs: Date.now()
        };
        this._emitTelemetry();
        return { peel, peel_g, skin_ohm };
    }

    _updateVirtualTelemetryFromVoices(voices) {
        if (this.telemetry.latch && voices.armed) return;
        const isArmed = Boolean(voices.armed);
        this.armed = isArmed;
        this.topology = finiteInt(voices.topo, 1, 1, 4);
        this.stm32OutputMode = 6;
        this.hardCeiling = finiteFloat(voices.ceil, 75.0, 0, FOCSTIM_HARD_CEILING_MAX, 1);
        this.targetPower = isArmed ? Math.min(this.hardCeiling, Number(voices.power) || 0) : 0;
        this.slewPower = this.targetPower;
        this._applyVirtualTriadToTelemetry(voices, this.telemetry.mode, this.telemetry.spatial, this.telemetry.climax, 1, voices.engine === 2 ? voices : null);
    }

    _applyVirtualTriadToTelemetry(triad, modeIdx = 0, spatialIdx = 0, climaxIdx = 0, synthSrc = 0, macro = null) {
        const isArmed = Boolean(triad.armed && triad.power > 0);
        const normPower = isArmed ? (triad.power / FOCSTIM_HARD_CEILING_MAX) : 0;
        const knobScale = (this.telemetry.knob_pct || 68.0) / 100.0;
        const zeroMa = this.calZeroAmps * 1000.0;
        const maxMa = this.calMaxAmps * 1000.0;
        const masterMa = isArmed
            ? Number(((zeroMa + (maxMa - zeroMa) * normPower) * knobScale).toFixed(2))
            : 0.0;
        const ceilMa = Number(((zeroMa + (maxMa - zeroMa) * (this.hardCeiling / FOCSTIM_HARD_CEILING_MAX)) * knobScale).toFixed(1));

        const v0 = triad.v0 || [0.3, 380, 16, 6.5, 1, 1, 0, 0];
        const v1 = triad.v1 || [0.4, 650, 33, 6.0, 1, 1, 0, 0];
        const v2 = triad.v2 || [0.3, 1180, 68, 5.5, 1, 1, 0, 0];

        // Compute v3 Curved-Pad Peel Sting Guard & Hydrogel Wetting-In telemetry
        const baseOhms = [512.0, 518.0, 534.0, 540.0];
        const peelEn = macro ? (Number(macro.peel_en) > 0) : (this._lastMacroExt ? Number(this._lastMacroExt.peel_en) > 0 : false);
        const peel = [0, 0, 0, 0];
        const peel_g = [1.0, 1.0, 1.0, 1.0];
        const skin_ohm = [0.0, 0.0, 0.0, 0.0];
        for (let i = 0; i < 4; i++) {
            const active = (i < 2) || (i === 2 && this.topology >= 2) || (i === 3 && this.topology >= 3);
            if (!active) continue;
            const dz = this._virtualPadDeltaZ[i] || 0.0;
            skin_ohm[i] = Number((baseOhms[i] * (1.0 + dz)).toFixed(1));
            if (peelEn) {
                if (dz > 0.80) {
                    peel[i] = 2;
                    peel_g[i] = 0.0;
                } else if (dz >= 0.25) {
                    peel[i] = 1;
                    const frac = Math.min(1.0, (dz - 0.25) / 0.35);
                    peel_g[i] = Number((1.0 - 0.55 * frac).toFixed(2));
                }
            }
        }
        const elapsedSessionSec = this._virtualSessionStartMs > 0
            ? Math.max(0, (Date.now() - this._virtualSessionStartMs) / 1000.0)
            : 180.0;
        const wet_hz = (peelEn && elapsedSessionSec < 120.0)
            ? Number((150.0 * Math.max(0.0, 1.0 - elapsedSessionSec / 120.0)).toFixed(1))
            : 0.0;
        const ellip = (macro && typeof macro.ellip === 'number' && macro.ellip >= 0)
            ? Number(Math.max(0, Math.min(1, macro.ellip)).toFixed(2))
            : (modeIdx === 10 ? 0.90 : (spatialIdx === 1 ? 0.85 : 0.35));
        const hand_abc = (macro && typeof macro.hand === 'number' && macro.hand >= 0)
            ? (macro.hand ? 1 : 0)
            : 0;

        const testActive = Boolean(macro && Number(macro.test_hz) > 1 && Number(macro.test_ma) > 0 && isArmed);
        const testPad = testActive ? finiteInt(macro.test_pad ?? 0, 0, 0, 7) : 0;
        const padFocusForTest = (chIdx) => {
            if (!testActive || testPad === 0) return 1.0;
            if (testPad === 1) return chIdx === 0 ? 1.0 : 0.08;
            if (testPad === 2) return chIdx === 1 ? 1.0 : 0.08;
            if (testPad === 3) return chIdx === 2 ? 1.0 : 0.08;
            if (testPad === 4) return (chIdx === 0 || chIdx === 1) ? 1.0 : 0.08;
            if (testPad === 5) return (chIdx === 1 || chIdx === 2) ? 1.0 : 0.08;
            if (testPad === 6) return (chIdx === 0 || chIdx === 2) ? 1.0 : 0.08;
            return 1.0;
        };
        const effMasterMa = testActive ? Number(Math.min(Number(macro.test_ma), ceilMa || maxMa, maxMa).toFixed(2)) : masterMa;
        const chWeight = (chIdx) => {
            if (testActive) return padFocusForTest(chIdx) * peel_g[chIdx];
            const col = 4 + chIdx;
            return (v0[0] * (v0[col] || 0) + v1[0] * (v1[col] || 0) + v2[0] * (v2[col] || 0)) * peel_g[chIdx];
        };
        const rms_mA = isArmed
            ? [
                Number((effMasterMa * chWeight(0)).toFixed(2)),
                Number((effMasterMa * chWeight(1)).toFixed(2)),
                this.topology >= 2 ? Number((effMasterMa * chWeight(2)).toFixed(2)) : 0.0,
                this.topology >= 3 ? Number((effMasterMa * chWeight(3)).toFixed(2)) : 0.0
            ]
            : [0.0, 0.0, 0.0, 0.0];

        const duty = Number(Math.min(0.95, (v0[2] * v0[3] / v0[1]) + (v1[2] * v1[3] / v1[1]) + (v2[2] * v2[3] / v2[1])).toFixed(2));
        const v_deliv = [1.0, 1.0, 1.0];
        const vDriveSim = isArmed ? Number((effMasterMa * 0.52).toFixed(1)) : 0.0;
        const voltUtilSim = isArmed ? Number(Math.min(1.0, (effMasterMa / Math.max(10, maxMa)) * 0.72).toFixed(2)) : 0.0;
        const xfmrUtilSim = isArmed ? Number(Math.min(1.0, (effMasterMa / Math.max(10, maxMa)) * 0.68).toFixed(2)) : 0.0;
        const planScaleSim = voltUtilSim > 0.92 ? Number((0.92 / voltUtilSim).toFixed(3)) : 1.0;
        const chargeLimSim = (isArmed && Number(macro?.shannon_k ?? FOCSTIM_DEFAULT_SHANNON_K) < 1.35 && effMasterMa > 35)
            ? ((this.telemetry.charge_lim || 0) + 1)
            : (this.telemetry.charge_lim || 0);

        this.telemetry = {
            ...this.telemetry,
            synth_src: synthSrc,
            armed: Boolean(triad.armed),
            stm32_play: isArmed,
            mode: modeIdx,
            topo: this.topology,
            topology: this.topology,
            stm_mode: this.stm32OutputMode,
            stm32_mode: this.stm32OutputMode,
            spatial: spatialIdx,
            climax: climaxIdx,
            tick_hz: 100.0,
            duty,
            rate_deliv: v_deliv[2],
            v_deliv,
            master_mA: effMasterMa,
            ceil_mA: ceilMa,
            steer: Number((triad.steer || 0).toFixed(2)),
            steer_sgn: this.harmonicSteerSign,
            v0: { Hz: testActive ? Number(macro.test_pps || 50) : v0[2], amp: isArmed ? (testActive ? 1.0 : Number((v0[0] * normPower).toFixed(3))) : 0.0, fc: testActive ? Math.round(Number(macro.test_hz)) : Math.round(v0[1]), iso: 1.0 },
            v1: { Hz: v1[2], amp: (isArmed && !testActive) ? Number((v1[0] * normPower).toFixed(3)) : 0.0, fc: Math.round(v1[1]), iso: 1.0 },
            v2: { Hz: v2[2], amp: (isArmed && !testActive) ? Number((v2[0] * normPower).toFixed(3)) : 0.0, fc: Math.round(v2[1]), iso: 1.0 },
            rms_mA,
            skin_ohm,
            ellip: (testActive && testPad === 7) ? 0.85 : ellip,
            hand_abc,
            peel,
            peel_g,
            wet_hz,
            watts: isArmed ? Number(((effMasterMa / 1000) * (effMasterMa / 1000) * 520 * 1.4).toFixed(2)) : 0.0,
            skin_W: isArmed ? Number(((effMasterMa / 1000) * (effMasterMa / 1000) * 520).toFixed(2)) : 0.0,
            v_drive: vDriveSim,
            xfmr_util: xfmrUtilSim,
            volt_util: voltUtilSim,
            charge_lim: chargeLimSim,
            carrier_adapt_lim: chargeLimSim,
            rms_lim: 0,
            plan_scale_min: planScaleSim,
            rms_scale_min: 1.0,
            stm_dbg: [knobScale, 1.0, planScaleSim, 1.0, isArmed ? 50 : 0, 0, effMasterMa, effMasterMa],
            rx_gap_ms: 100,
            rx_gap_p99_ms: 104,
            lastUpdatedMs: Date.now()
        };

        this._emitTelemetry();
    }

    /**
     * Called by coyotePulseEffect on each synthesis tick when FOC-Stim V4 backend is active.
     * Automatically selects between `{"type":"macro",...}` and `{"type":"voices",...}` (during 1.8s crossfades
     * or when Direct 3-Voice mode is selected) and increments monotonic `drop_seq` / `stut_seq` counters on rising edges.
     */
    async dispatchEngineTick(state = {}) {
        if (!this.isConnected()) {
            return { ok: false, connected: false, telemetry: this.telemetry };
        }

        // Rising-edge detection for Fractionation Drop & Stutter Micro-Pulse (v2.7 Issues #14 & #18)
        const inDrop = Boolean(state.inDrop);
        if (inDrop && !this._lastInDrop) {
            this.dropSeq = (this.dropSeq + 1) >>> 0;
        }
        this._lastInDrop = inDrop;

        const stutterActive = Boolean(state.stutterTick);
        const stutterCount = Number(state.stutterEventCount);
        if (Number.isFinite(stutterCount)) {
            // The engine counts every stutter / micro-pulse event. Edge-detecting its 150 ms flag lost any event
            // that arrived while the previous one was still held high (events closer than ~175 ms).
            if (this._lastStutterCount !== undefined && stutterCount !== this._lastStutterCount) {
                this.stutterSeq = (this.stutterSeq + 1) >>> 0;
            }
            this._lastStutterCount = stutterCount;
        } else if (stutterActive && !this._lastStutterActive) {
            this.stutterSeq = (this.stutterSeq + 1) >>> 0;
        }
        this._lastStutterActive = stutterActive;

        // If operating in Standalone Internal mode (synthSourceMode === 2) and already confirmed/pending,
        // do not overwrite standalone mode with paired macro frames unless host transitions from armed -> disarmed or enters Drop.
        if (this.synthSourceMode === 2 && (this.telemetry.sa_pend || this.telemetry.sa_conf || this.telemetry.synth_src === 2)) {
            if (inDrop || (this._wasHostArmedForStandalone && !state.armed)) {
                this._wasHostArmedForStandalone = false;
                await this.disarmClean('standalone_disarm');
                return { ok: true, standalone: false, telemetry: this.telemetry };
            }
            if (state.armed) {
                this._wasHostArmedForStandalone = true;
            }
            return { ok: true, standalone: true, telemetry: this.telemetry };
        }
        this._wasHostArmedForStandalone = false;

        // If hardware watchdog latch is active, do not send background macro ticks that would auto-clear the latch on ESP32
        // before the user explicitly clicks Clear Watchdog Latch or Disarm/E-Stop.
        if (this.telemetry.latch) {
            this.armed = false;
            this.targetPower = 0.0;
            this._syncKeepAwake();
            return { ok: false, latched: true, telemetry: this.telemetry };
        }

        const ceil = finiteFloat(state.ceil ?? this.hardCeiling, 75.0, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
        const power = finiteFloat(state.power ?? 0.0, 0.0, 0.0, ceil, 1);
        const armed = Boolean(state.armed && !this.telemetry.latch);
        if (armed !== this.armed) {
            this._lastArmCommandMs = Date.now();
            this._lastArmCommandState = armed;
        }
        this.hardCeiling = ceil;
        this.targetPower = armed ? power : 0.0;
        this.armed = armed;
        this._syncKeepAwake();

        const commonParams = {
            armed: armed ? 1 : 0,
            topo: this.topology,
            stm_mode: this.stm32OutputMode,
            power: armed ? power : 0.0,
            ceil,
            slew: finiteFloat(state.slew ?? 4.0, 4.0, 0.5, 35.0, 1),
            breath: finiteFloat(state.breath ?? 0.0, 0.0, -1.0, 1.0, 3),
            dadt: finiteFloat(state.dadt ?? 0.0, 0.0, -1.0, 1.0, 3),
            pan: finiteFloat(state.pan ?? 0.0, 0.0, -1.0, 1.0, 3),
            pan_x: finiteFloat(state.panX ?? state.pan_x ?? 0.0, 0.0, -1.0, 1.0, 3),
            pan_y: finiteFloat(state.panY ?? state.pan_y ?? 0.0, 0.0, -1.0, 1.0, 3),
            in_off_transient: Boolean(state.inOffTransient ?? state.in_off_transient),
            crest_en: state.crestEn ?? state.crest_en ?? 1,
            jitter_en: state.jitterEn ?? state.jitter_en ?? 1,
            anti_hab: state.antiHab ?? state.anti_hab ?? 1,
            texture: state.texture ?? 0,
            character: state.character ?? 0,
            m8v: state.m8v ?? 0
        };

        // Direct 3-Voice streaming only when the user selected that synthesis source. Pattern crossfades stay on macro
        // frames: the ESP32 crossfades its own mode designs (`xf_s`). Switching to app-side blended triads during a
        // crossfade swapped the STM32 scheduler and amplitude semantics twice and produced level spikes.
        const hasTestTone = (Number(state.testHz) > 0 && Number(state.testMa) > 0);
        if (!inDrop && this.synthSourceMode === 1 && !hasTestTone) {
            const nowMs = Number.isFinite(Number(state.nowMs)) ? Number(state.nowMs) : Date.now();
            const custom = this.customDirectVoices;
            let triad;
            let hasStaticUpdate = false;
            if (custom) {
                const { b_cap, tau_us, shannon_k, peel_en, anti_hab, rest_s, rest_every_s, xf_s, ...restCustom } = custom;
                const isE2 = Number(custom.engine) === 2;
                let staticPatch = {};
                let nextStatic = null;
                let staticChanged = false;
                let refreshStatic = false;
                if (isE2) {
                    nextStatic = {
                        b_cap: b_cap ?? state.scrotumBCap ?? this._lastMacroExt.b_cap,
                        tau_us: tau_us ?? state.tauUs ?? this._lastMacroExt.tau_us,
                        shannon_k: shannon_k ?? state.shannonK ?? this._lastMacroExt.shannon_k,
                        peel_en: peel_en ?? (state.peelGuardEn !== undefined ? (state.peelGuardEn ? 1 : 0) : this._lastMacroExt.peel_en),
                        anti_hab,
                        rest_s,
                        rest_every_s,
                        xf_s
                    };
                    const prev = this._lastVoiceStatic;
                    staticChanged = !prev ||
                        prev.b_cap !== nextStatic.b_cap ||
                        prev.tau_us !== nextStatic.tau_us ||
                        prev.shannon_k !== nextStatic.shannon_k ||
                        prev.peel_en !== nextStatic.peel_en ||
                        prev.anti_hab !== nextStatic.anti_hab ||
                        prev.rest_s !== nextStatic.rest_s ||
                        prev.rest_every_s !== nextStatic.rest_every_s ||
                        prev.xf_s !== nextStatic.xf_s;
                    const nextRefreshCount = (this._voiceStaticRefreshTick || 0) + 1;
                    refreshStatic = (nextRefreshCount % 40) === 0;
                    hasStaticUpdate = staticChanged || refreshStatic;
                }

                if (this.transportMode === 'usb') {
                    const xfSeqNow = restCustom.xf_seq ?? 0;
                    const urgentVoices = (
                        commonParams.armed !== this._lastVoicesTxArmed ||
                        xfSeqNow !== this._lastVoicesTxXfSeq ||
                        Math.abs(commonParams.power - (this._lastVoicesTxPower ?? -999)) >= 0.5 ||
                        !commonParams.armed ||
                        staticChanged
                    );
                    if (!urgentVoices && this._lastVoicesTxMs && (nowMs - this._lastVoicesTxMs) < 50) {
                        return { ok: true, frameType: 'voices', throttled: true, line: this.lastSentLine, telemetry: this.telemetry };
                    }
                }

                if (isE2 && nextStatic) {
                    this._voiceStaticRefreshTick = (this._voiceStaticRefreshTick || 0) + 1;
                    if (hasStaticUpdate) {
                        this._lastVoiceStatic = nextStatic;
                        staticPatch = {
                            b_cap: nextStatic.b_cap,
                            tau_us: nextStatic.tau_us,
                            shannon_k: nextStatic.shannon_k,
                            peel_en: nextStatic.peel_en,
                            ...(nextStatic.anti_hab !== undefined ? { anti_hab: nextStatic.anti_hab } : {}),
                            ...(nextStatic.rest_s !== undefined ? { rest_s: nextStatic.rest_s } : {}),
                            ...(nextStatic.rest_every_s !== undefined ? { rest_every_s: nextStatic.rest_every_s } : {}),
                            ...(nextStatic.xf_s !== undefined ? { xf_s: nextStatic.xf_s } : {})
                        };
                    }
                }
                triad = {
                    ...restCustom,
                    armed: commonParams.armed,
                    topo: commonParams.topo,
                    stm_mode: commonParams.stm_mode,
                    power: commonParams.power,
                    ceil: commonParams.ceil,
                    slew: commonParams.slew,
                    ...staticPatch
                };
            } else {
                if (this.transportMode === 'usb') {
                    const urgentVoices = (
                        commonParams.armed !== this._lastVoicesTxArmed ||
                        Math.abs(commonParams.power - (this._lastVoicesTxPower ?? -999)) >= 0.5 ||
                        !commonParams.armed
                    );
                    if (!urgentVoices && this._lastVoicesTxMs && (nowMs - this._lastVoicesTxMs) < 50) {
                        return { ok: true, frameType: 'voices', throttled: true, line: this.lastSentLine, telemetry: this.telemetry };
                    }
                }
                triad = synthesizeFocStimVoiceTriadForMode(state.receptorMode, {
                    ...commonParams,
                    engine: 1
                });
            }

            this._lastVoicesTxMs = nowMs;
            this._lastVoicesTxArmed = commonParams.armed;
            this._lastVoicesTxXfSeq = triad.xf_seq ?? 0;
            this._lastVoicesTxPower = commonParams.power;

            const sent = await this._sendSignedCommand(
                (macOpts) => encodeVoicesJsonLine(triad, macOpts),
                { coalesceStream: Boolean(commonParams.armed && !inDrop) }
            );
            return { ok: Boolean(sent && sent.ok !== false), frameType: 'voices', line: sent.line, telemetry: this.telemetry };
        }

        // ESP macro extension params (fallback to last sent values when absent from state)
        const prevExt = this._lastMacroExt;
        const pick = (v, fb) => (v === undefined || v === null) ? fb : v;
        const ext = {
            bp_s: pick(state.breathPeriodSec, prevExt.bp_s),
            pan_x: pick(state.panX, prevExt.pan_x),
            pan_y: pick(state.panY, prevExt.pan_y),
            relief_n: pick(state.reliefN, prevExt.relief_n),
            afterglow_m: pick(state.afterglowM, prevExt.afterglow_m),
            anti_hab: pick(state.antiHab, prevExt.anti_hab),
            landing_pct: pick(state.landingPct, prevExt.landing_pct),
            texture: pick(state.texture, prevExt.texture),
            breath_en: pick(state.breathEn, prevExt.breath_en),
            crest_en: pick(state.crestEn, prevExt.crest_en),
            jitter_en: pick(state.jitterEn, prevExt.jitter_en),
            character: pick(state.character, prevExt.character),
            pulse_floor: pick(state.pulseFloor, prevExt.pulse_floor),
            engine: pick(state.engine, prevExt.engine),
            tau_us: pick(state.tauUs, prevExt.tau_us),
            q_det: pick(state.qDet, prevExt.q_det),
            q_comf: pick(state.qComf, prevExt.q_comf),
            q_max: pick(state.qMax, prevExt.q_max),
            elec_cm2: pick(state.elecCm2, prevExt.elec_cm2),
            elec_cm: pick(state.elecCm, prevExt.elec_cm),
            move_cms: pick(state.moveCms, prevExt.move_cms),
            shannon_k: pick(state.shannonK, prevExt.shannon_k),
            adapt_comp: pick(state.adaptComp, prevExt.adapt_comp),
            m8v: pick(state.m8v, prevExt.m8v),
            cx_seq: pick(state.cxSeq, prevExt.cx_seq),
            xf_s: pick(state.xfadeS, prevExt.xf_s),
            q_comf_p: pick(state.qComfP, prevExt.q_comf_p),
            q_max_p: pick(state.qMaxP, prevExt.q_max_p),
            test_pps: Number(state.testPps) || 50,
            rest_s: pick(state.restS, prevExt.rest_s),
            rest_every_s: pick(state.restEveryS, prevExt.rest_every_s),
            beat_seq: pick(state.beatSeq, prevExt.beat_seq),
            flash_seq: pick(state.flashSeq, prevExt.flash_seq),
            ev: pick(state.evPack, prevExt.ev),
            // v3 3P physics, 4-profile climax, per-pad calibration & peel guard extensions
            cx_prof: state.climaxProfile !== undefined ? climaxProfileToIndex(state.climaxProfile) : pick(state.cxProf, prevExt.cx_prof),
            ellip: pick(state.carrierEllipticity ?? state.ellip, prevExt.ellip),
            hand: pick(state.carrierHandedness ?? state.hand, prevExt.hand),
            c_bal: pick(state.centerBalance ?? state.cBal, prevExt.c_bal),
            b_cap: pick(state.scrotumBCap ?? state.bCap, prevExt.b_cap),
            tip_lock: pick(state.tipLockEn !== undefined ? (state.tipLockEn ? 1 : 0) : state.tipLock, prevExt.tip_lock),
            peel_en: pick(state.peelGuardEn !== undefined ? (state.peelGuardEn ? 1 : 0) : state.peelEn, prevExt.peel_en),
            pad_cm2: Array.isArray(state.padAreasCm2) ? state.padAreasCm2 : (Array.isArray(state.padCm2) ? state.padCm2 : prevExt.pad_cm2),
            q_det_p: Array.isArray(state.qDetPad) ? state.qDetPad : (Array.isArray(state.qDetP) ? state.qDetP : prevExt.q_det_p),
            q_max_p3: Array.isArray(state.qMaxPad) ? state.qMaxPad : (Array.isArray(state.qMaxP3) ? state.qMaxP3 : prevExt.q_max_p3),
            tau_p: Array.isArray(state.tauPad) ? state.tauPad : (Array.isArray(state.tauP) ? state.tauP : prevExt.tau_p),
            // the isochronic phase is only valid for the frame it was read for: never re-used
            iso_hz: Number(state.isoHz) || 0,
            iso_ph: Number(state.isoPh) || 0,
            // the test tone is transient: never re-used from a previous frame
            test_hz: Number(state.testHz) || 0,
            test_ma: Number(state.testMa) || 0,
            test_pad: finiteInt(state.testPad ?? 0, 0, 0, 7)
        };
        this._lastMacroExt = ext;

        // Standard Paired Macro frame
        const macroPayload = {
            ...commonParams,
            mode: modeIdToIndex(state.receptorMode),
            spatial: spatialModeToIndex(state.spatialMode),
            climax: climaxStageToIndex(state.climaxStage),
            climax_prog: finiteFloat(state.climaxProgress01 ?? 0.0, 0.0, 0.0, 1.0, 3),
            boost: finiteFloat(state.climaxBoostPct ?? 45.0, 45.0, 0.0, 80.0, 1),
            baro_deg: finiteFloat(state.baroreflexPhaseDeg ?? 0.0, 0.0, -60.0, 60.0, 1),
            floor_pct: finiteFloat(state.fractionationFloorPct ?? 75.0, 75.0, 0.0, 95.0, 1),
            audio_rms: finiteFloat(state.audioRms ?? 0.0, 0.0, 0.0, 1.0, 3),
            audio_depth: finiteFloat(state.audioCoupleDepth ?? 0.0, 0.0, 0.0, 0.35, 3),
            iso_mod: finiteFloat(state.isochronicMod ?? 0.0, 0.0, -1.0, 1.0, 3),
            iso_depth: finiteFloat(state.isochronicDepth ?? 0.0, 0.0, 0.0, 0.25, 3),
            ...ext,
            inDrop,
            stutterTick: stutterActive,
            climaxSurge: climaxStageToIndex(state.climaxStage) === 2,
            fastSlewRecover: Boolean(state.fastSlewRecover),
            audioTransientAccent: Boolean(state.audioTransientAccent),
            stut_seq: this.stutterSeq,
            drop_seq: this.dropSeq
        };

        // Delta-compressed macro framing: always sends core real-time/safety keys (~240-280 B) plus
        // changed secondary config keys (chunked <= 480 B) and a small rotating background refresh slice
        // so frames never exceed firmware line buffers (512 B legacy / 1000 B v4) and never trip the 220 ms watchdog.
        const prevSynced = this._lastSentMacroConfig || {};
        this._configSyncTickCount = (this._configSyncTickCount + 1) >>> 0;
        let refreshKeys = null;
        if (this._lastSentMacroConfig && (this._configSyncTickCount % 10) === 0) {
            const allSyncedKeys = Object.keys(prevSynced);
            if (allSyncedKeys.length > 0) {
                refreshKeys = [];
                for (let i = 0; i < Math.min(4, allSyncedKeys.length); i++) {
                    refreshKeys.push(allSyncedKeys[(this._configRefreshCursor + i) % allSyncedKeys.length]);
                }
                this._configRefreshCursor = (this._configRefreshCursor + 4) % allSyncedKeys.length;
            }
        }
        const deltaState = {
            synced: prevSynced,
            maxBytes: 480,
            refreshKeys
        };

        try {
            const sent = await this._sendSignedCommand(
                (macOpts) => encodeMacroJsonLine(macroPayload, { ...macOpts, deltaState }),
                { coalesceStream: Boolean(commonParams.armed && !inDrop && !hasTestTone) }
            );
            if (sent && sent.ok !== false && deltaState.lastEmittedValues) {
                if (!this._lastSentMacroConfig) this._lastSentMacroConfig = {};
                Object.assign(this._lastSentMacroConfig, deltaState.lastEmittedValues);
            }
            return { ok: Boolean(sent && sent.ok !== false), frameType: 'macro', line: sent?.line, telemetry: this.telemetry };
        } catch (err) {
            const msg = `FOC-Stim frame send error: ${err && err.message ? err.message : String(err)}`;
            const nowMs = Date.now();
            if ((nowMs - (this._lastEncodeErrorMs || 0)) > 2000) {
                this._lastEncodeErrorMs = nowMs;
                this.lastError = msg;
                this._emitError(msg);
                this._emitStatus();
            }
            return { ok: false, error: msg, telemetry: this.telemetry };
        }
    }

    /**
     * Immediately flushes a rising-edge Fractionation Drop cut frame (< 15ms hardware cut, v2.7 Issues #6 & #14)
     * without waiting for the next periodic synthesis tick.
     */
    async triggerImmediateDropCut(inDrop = true, state = {}) {
        if (!this.isConnected()) return { ok: false };
        if (inDrop && !this._lastInDrop) {
            this.dropSeq = (this.dropSeq + 1) >>> 0;
        }
        this._lastInDrop = Boolean(inDrop);
        return await this.dispatchEngineTick({
            ...state,
            armed: this.armed,
            power: this.targetPower,
            ceil: this.hardCeiling,
            inDrop: Boolean(inDrop),
            fastSlewRecover: !inDrop
        });
    }

    /**
     * Instant 0ms Emergency Cutoff — sends `disarm\n` (which sets `g_urgentDisarmRequested` atomically
     * on the ESP32-S3 before any mutex acquisition and wakes Core 1 to transmit the 49B cut frame).
     */
    async emergencyStop(reason = 'manual_estop') {
        this._clearStandaloneCountdown();
        this.armed = false;
        this.targetPower = 0.0;
        this.slewPower = 0.0;
        this.telemetry.armed = false;
        this.telemetry.stm32_play = false;
        this.telemetry.master_mA = 0.0;
        this.telemetry.rms_mA = [0.0, 0.0, 0.0, 0.0];
        this.telemetry.v0.amp = 0.0;
        this.telemetry.v1.amp = 0.0;
        this.telemetry.v2.amp = 0.0;

        this._lastArmCommandMs = Date.now();
        this._lastArmCommandState = false;
        if (this.isConnected()) {
            try {
                await this._sendSignedCommand((macOpts) => encodeDisarmLine(Boolean(macOpts.sessionKey || macOpts.reserveMacBytes), macOpts));
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.triggerFocStimEmergencyStop === 'function') {
            try {
                await window.electronAPI.triggerFocStimEmergencyStop(reason);
            } catch (_) {}
        }
        this._emitTelemetry();
        this._emitStatus();
        return { ok: true, reason, timestamp: Date.now() };
    }

    async disarmClean(reason = 'user_disarm') {
        return await this.emergencyStop(reason);
    }

    async disarmKeepConnected(reason = 'layout_switch') {
        return await this.emergencyStop(reason);
    }

    /**
     * Clears a latched watchdog disarm (`watchdog_latched_disarm`, v2.7 Issue #8) by sending an explicit `disarm\n`.
     * Awaits the ESP32 disarm ACK (up to 250 ms) and guards against stale in-flight 10 Hz `wd_latch:true` telemetry
     * so an immediate re-arm does not get overridden back into latched state.
     */
    async clearWatchdogLatch() {
        const nowMs = Date.now();
        this._lastArmCommandMs = nowMs;
        this._lastArmCommandState = false;
        this._latchClearGuardUntilMs = nowMs + 750;
        this._lastSentMacroConfig = null;
        this._lastVoiceStatic = null;
        this._voiceStaticRefreshTick = 0;
        this._configSyncTickCount = 0;
        this.telemetry.latch = false;
        this.telemetry.armed = false;
        this.armed = false;
        this.lastError = null;
        if (this.isConnected()) {
            const waitAck = (this.transportMode !== 'virtual' && !this._mockTransport)
                ? new Promise((resolve) => {
                    const timer = setTimeout(() => {
                        if (this._pendingDisarmAckResolver === onAck) {
                            this._pendingDisarmAckResolver = null;
                        }
                        resolve({ ok: true, timedOut: true });
                    }, 300);
                    const onAck = (res) => {
                        clearTimeout(timer);
                        resolve(res || { ok: true });
                    };
                    this._pendingDisarmAckResolver = onAck;
                })
                : null;
            await this._sendSignedCommand((macOpts) => encodeDisarmLine(Boolean(macOpts.sessionKey || macOpts.reserveMacBytes), macOpts));
            if (waitAck) {
                await waitAck;
            }
        }
        this._emitTelemetry();
        this._emitStatus();
        return { ok: true };
    }

    /**
     * Requests Standalone Untethered Mode (`SYNTH_SOURCE_STANDALONE_INTERNAL = 2`).
     * Starts the 10-second countdown instructing the user to press the physical rotary button on the FOC-Stim V4.
     */
    async requestStandaloneMode(params = {}) {
        if (this.transportMode === 'tcp') {
            this.lastError = 'v2.7 Security Policy: Standalone untethered mode cannot be armed over Wi-Fi TCP. Connect via USB Serial or Virtual Sandbox.';
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }

        const enable = params.enable !== false;
        const line = encodeStandaloneJsonLine({
            ...(this._lastMacroExt || {}),
            ...params,
            enable: enable ? 1 : 0,
            armed: enable ? 1 : 0,
            mode: params.mode ?? this.telemetry.mode,
            topo: params.topo ?? this.topology,
            spatial: params.spatial ?? this.telemetry.spatial,
            power: params.power ?? Math.max(25.0, this.targetPower || 35.0),
            ceil: params.ceil ?? this.hardCeiling,
            period_s: params.period_s ?? 10.0,
            inhale_ratio: params.inhale_ratio ?? 0.40
        });

        await this.sendRawLine(line);

        if (enable) {
            this.synthSourceMode = 2;
            this.telemetry.sa_pend = true;
            this.telemetry.sa_conf = false;
            this.standalonePendingUntilMs = Date.now() + 10000;
            this.standaloneCountdownSec = 10;
            this._clearStandaloneCountdown();
            this._standaloneCountdownTimer = setInterval(() => {
                const remMs = this.standalonePendingUntilMs - Date.now();
                if (remMs <= 0 || this.telemetry.sa_conf) {
                    if (!this.telemetry.sa_conf) {
                        this.telemetry.sa_pend = false;
                    }
                    this._clearStandaloneCountdown();
                    this._emitStatus();
                    return;
                }
                this.standaloneCountdownSec = Math.ceil(remMs / 1000);
                this._emitStatus();
            }, 250);
        } else {
            this.synthSourceMode = 0;
            this.telemetry.sa_pend = false;
            this.telemetry.sa_conf = false;
            this._clearStandaloneCountdown();
        }

        this._emitStatus();
        return { ok: true, awaitingPhysicalButtonConfirm: enable };
    }

    /**
     * Simulates pressing the physical STM32 rotary encoder button in Virtual Sandbox mode (or tests)
     * to complete the 10s `sa_pend` -> `sa_conf` standalone confirmation handshake (v2.7 Issue #4).
     */
    simulatePhysicalButtonPress() {
        if (this.telemetry.sa_pend && Date.now() <= (this.standalonePendingUntilMs + 1000)) {
            this.telemetry.sa_pend = false;
            this.telemetry.sa_conf = true;
            this.telemetry.armed = true;
            this.telemetry.stm32_play = true;
            this.telemetry.synth_src = 2;
            this.armed = true;
            this._clearStandaloneCountdown();
            this._updateVirtualTelemetryFromMacro({
                armed: 1,
                mode: this.telemetry.mode,
                topo: this.topology,
                stm_mode: this.stm32OutputMode,
                spatial: this.telemetry.spatial,
                climax: 0,
                power: Math.max(25.0, this.targetPower || 35.0),
                ceil: this.hardCeiling,
                slew: 4.0,
                breath: 0.5
            });
            this._emitStatus();
            return { ok: true, confirmed: true };
        }
        return { ok: false, confirmed: false, error: 'No pending standalone confirmation window active' };
    }

    // ==================== USB PROVISIONING & HARDWARE CONFIGURATION COMMANDS ====================

    async queryUsbToken() {
        await this.sendRawLine(encodeAsciiControlCommand('showtoken'));
        return { ok: true, token: this.pairingToken };
    }

    /**
     * USB-only `settoken <tok>`. The local token (focstim_v4_pairing_token) is only replaced after the
     * device acks {"token_updated":true}; never sent over TCP.
     */
    async provisionUsbToken(newSecret, timeoutMs = 3000) {
        if (this.transportMode !== 'usb' && this.transportMode !== 'virtual') {
            const err = 'Token provisioning is USB-only — connect the FOC-Stim over USB';
            this.lastError = err;
            this._emitError(err);
            return { ok: false, error: err };
        }
        let line;
        try {
            line = encodeAsciiControlCommand('settoken', newSecret);
        } catch (e) {
            this.lastError = e.message || String(e);
            this._emitError(this.lastError);
            return { ok: false, error: this.lastError };
        }
        const candidate = line.trim().slice('settoken '.length);
        const ackPromise = new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._pendingSetTokenResolver = null;
                resolve({ ok: false, error: 'No settoken acknowledgment from device (3 s)' });
            }, timeoutMs);
            this._pendingSetTokenResolver = (res) => {
                clearTimeout(timer);
                resolve(res);
            };
        });
        await this.sendRawLine(line);
        const res = await ackPromise;
        if (!res || !res.ok) {
            this.lastError = `Token provisioning failed: ${(res && res.error) || 'rejected'}`;
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError };
        }
        this.pairingToken = candidate;
        this.telemetry.tok_prov = true;
        this.saveConnectionPrefs();
        this._emitStatus();
        return { ok: true, token: this.pairingToken };
    }

    /**
     * USB-only `tcparm 1|0` ("Allow arming over Wi-Fi", persisted in ESP NVS). State is only updated from the ack.
     */
    async setTcpArmPolicy(enabled, timeoutMs = 3000) {
        if (this.transportMode !== 'usb' && this.transportMode !== 'virtual') {
            const err = 'Arming over Wi-Fi can only be changed over USB';
            this.lastError = err;
            this._emitError(err);
            return { ok: false, error: err, tcp_arm_en: Boolean(this.telemetry.tcp_arm_en) };
        }
        const ackPromise = new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._pendingTcpArmResolver = null;
                resolve({ ok: false, error: 'No tcparm acknowledgment from device (3 s)' });
            }, timeoutMs);
            this._pendingTcpArmResolver = (res) => {
                clearTimeout(timer);
                resolve(res);
            };
        });
        await this.sendRawLine(encodeAsciiControlCommand('tcparm', enabled ? 1 : 0));
        const res = await ackPromise;
        if (!res || !res.ok) {
            this.lastError = res && res.error ? res.error : 'tcparm failed';
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError, tcp_arm_en: Boolean(this.telemetry.tcp_arm_en) };
        }
        if (enabled && !res.tcp_arm_en) {
            this.lastError = 'Device refused Wi-Fi arming — provision a pairing token over USB first';
            this._emitError(this.lastError);
            this._emitStatus();
            return { ok: false, error: this.lastError, tcp_arm_en: false };
        }
        this._emitStatus();
        return { ok: true, tcp_arm_en: Boolean(res.tcp_arm_en) };
    }

    async setTcpBridgePolicy(enabled) {
        if (this.transportMode === 'usb' || this.transportMode === 'virtual') {
            await this.sendRawLine(encodeAsciiControlCommand('tcpbridge', enabled ? 1 : 0));
        }
        this.telemetry.tcp_bridge_en = false; // v3.0+: TCP Restim bridge permanently disabled in firmware
        this._emitStatus();
        return { ok: true, tcp_bridge_en: this.telemetry.tcp_bridge_en };
    }

    async setHarmonicSteerSign(sign) {
        const cleanSign = Number(sign) < 0 ? -1 : 1;
        this.harmonicSteerSign = cleanSign;
        if (this.transportMode === 'usb' || this.transportMode === 'virtual') {
            await this.sendRawLine(encodeAsciiControlCommand('steersign', cleanSign));
        }
        this.telemetry.steer_sgn = cleanSign;
        this._emitStatus();
        return { ok: true, steer_sgn: cleanSign };
    }

    /**
     * Moves the FOC-Stim front-panel knob to `fraction` (0..1 of the power cap) so the knob always matches the app's
     * target strength. The STM32 echoes the new position as a device-volume notification (telemetry knob_pct).
     */
    async setDeviceKnob(fraction) {
        if (!this.isConnected()) return { ok: false, error: 'not connected' };
        const f = Math.min(1, Math.max(0, Number(fraction) || 0));
        if (this.transportMode === 'tcp') {
            // Avoid sending unsigned ASCII setknob over TCP when session MAC enforcement is active
            return { ok: true, fraction: f, skippedOnTcp: true };
        }
        await this.sendRawLine(encodeAsciiControlCommand('setknob', f));
        return { ok: true, fraction: f };
    }

    async setKnobLock(locked) {
        if (this.transportMode === 'usb' || this.transportMode === 'virtual') {
            await this.sendRawLine(encodeAsciiControlCommand('lockknob', locked ? 1 : 0));
        }
        // Hardware safety invariant: physical knob authority is always preserved (knob_lock = false)
        this.telemetry.knob_lock = false;
        this._emitStatus();
        return { ok: true, knob_lock: this.telemetry.knob_lock };
    }

    async setOperatingMode(mode = 'streamer') {
        const clean = String(mode).toLowerCase() === 'bridge' ? 'bridge' : 'streamer';
        if (this.transportMode === 'usb' || this.transportMode === 'virtual') {
            await this.sendRawLine(encodeAsciiControlCommand(clean));
        }
        this.telemetry.op_mode = clean.toUpperCase();
        this._emitStatus();
        return { ok: true, op_mode: this.telemetry.op_mode };
    }

    /**
     * Optional custom 3-Voice tuple override for Direct 3-Voice mode (`synthSourceMode === 1`).
     * Pass `null` to return to mode-synthesized 3-voice triads.
     */
    setCustomDirectVoices(voicesState = null) {
        this.customDirectVoices = (voicesState && typeof voicesState === 'object') ? { ...voicesState } : null;
        if (!this.customDirectVoices) {
            this._lastVoiceStatic = null;
            this._voiceStaticRefreshTick = 0;
        }
        return this.customDirectVoices;
    }

    /**
     * Synchronizes 3-Band Iso-Sensation calibration (15/33/60 Hz) and body-current calibration (`zero_amps`, `max_amps`).
     * Per v2.7 Issue #27, raising `max_amps` above the current value uses `setcal <zero> <max>` over USB.
     */
    async syncCalibration(params = {}) {
        const zero_amps = finiteFloat(params.zero_amps ?? this.calZeroAmps, FOCSTIM_DEFAULT_ZERO_BODY_AMPS, 0.0, 0.025, 4);
        const max_amps = finiteFloat(params.max_amps ?? this.calMaxAmps, FOCSTIM_DEFAULT_MAX_BODY_AMPS, 0.010, FOCSTIM_HARD_MAX_BODY_AMPS, 4);
        this.calZeroAmps = zero_amps;
        this.calMaxAmps = max_amps;

        if (this.transportMode === 'usb' || this.transportMode === 'virtual') {
            await this.sendRawLine(encodeAsciiControlCommand('setcal', zero_amps, max_amps));
        }

        const calPayload = {
            cal15: params.cal15 ?? 32.0,
            cal33: params.cal33 ?? 38.0,
            cal60: params.cal60 ?? 44.0,
            iso_en: params.iso_en !== false ? 1 : 0,
            zero_amps,
            max_amps
        };
        await this._sendSignedCommand((macOpts) => encodeCalJsonLine(calPayload, macOpts));
        this._emitStatus();
        return { ok: true, zero_amps, max_amps };
    }

    // ==================== UI & LAYOUT EDITOR COMPATIBILITY ALIASES + V3.2 DFU HELPERS ====================

    setTopology(topologyId) {
        const strMap = { two_pole: 1, three_pole: 2, four_pole: 3, dual_bipolar_2x2: 4 };
        const mapped = typeof topologyId === "string" && strMap[topologyId] ? strMap[topologyId] : Number(topologyId);
        const clean = Math.max(1, Math.min(4, Math.round(mapped || 1)));
        this.topology = clean;
        this.telemetry.topo = clean;
        this.telemetry.topology = clean;
        this._emitStatus();
        return { ok: true, topology: clean };
    }

    setStm32OutputMode(modeId) {
        // Interleaved (5) removed from firmware: any request is coerced to Summed (6).
        const clean = 6;
        this.stm32OutputMode = clean;
        this.telemetry.stm_mode = clean;
        this.telemetry.stm32_mode = clean;
        this._emitStatus();
        return { ok: true, stm32OutputMode: clean };
    }

    setSynthSource(srcId) {
        const clean = Math.max(0, Math.min(2, Math.round(Number(srcId) || 0)));
        this.synthSourceMode = clean;
        this.telemetry.synth_src = clean;
        this._emitStatus();
        return { ok: true, synthSourceMode: clean };
    }

    async setSteerSign(sign) {
        return await this.setHarmonicSteerSign(sign);
    }

    async requestShowTokenOverUsb() {
        return await this.queryUsbToken();
    }

    async provisionTokenOverUsb(newSecret) {
        return await this.provisionUsbToken(newSecret);
    }

    async setTcpArmPolicyOverUsb(enabled) {
        return await this.setTcpArmPolicy(enabled);
    }

    async setTcpBridgePolicyOverUsb(enabled) {
        return await this.setTcpBridgePolicy(enabled);
    }

    async setBodyCurrentCalibration(zeroMaOrAmps, maxMaOrAmps) {
        const rawZero = Number(zeroMaOrAmps);
        const rawMax = Number(maxMaOrAmps);
        const zero_amps = Number.isFinite(rawZero) ? (rawZero > 0.25 ? rawZero / 1000.0 : rawZero) : this.calZeroAmps;
        const max_amps = Number.isFinite(rawMax) ? (rawMax > 0.50 ? rawMax / 1000.0 : rawMax) : this.calMaxAmps;
        return await this.syncCalibration({ zero_amps, max_amps });
    }

    async requestStandaloneConfirmationWindow(params = {}) {
        return await this.requestStandaloneMode({ ...params, enable: true, armed: true });
    }

    simulatePhysicalRotaryButtonConfirmation() {
        return this.simulatePhysicalButtonPress();
    }

    /**
     * Simulates a short click or double-click on the physical rotary knob in Virtual Sandbox / tests.
     * Increments `btn_seq` by 1 (short click) or 2 (double click) and emits telemetry.
     */
    simulateKnobClick(doubleClick = false, holdMs = 85) {
        const inc = doubleClick ? 2 : 1;
        this.telemetry = {
            ...this.telemetry,
            btn: 2,
            btn_seq: (Number(this.telemetry.btn_seq) || 0) + inc,
            btn_ms: Math.max(20, Math.round(Number(holdMs) || 85)),
            lastUpdatedMs: Date.now()
        };
        this._emitTelemetry();
        return { btn_seq: this.telemetry.btn_seq, btn_ms: this.telemetry.btn_ms, doubleClick: Boolean(doubleClick) };
    }

    async syncHardwareLimits(newCeiling = null) {
        if (newCeiling !== null && newCeiling !== undefined) {
            this.hardCeiling = finiteFloat(newCeiling, this.hardCeiling, 1.0, FOCSTIM_HARD_CEILING_MAX, 1);
            this.telemetry.ceil_mA = this.hardCeiling;
        }
        this._emitStatus();
        return { ok: true, hardCeiling: this.hardCeiling };
    }

    /**
     * Triggers the v3.2 STM32 AN3155 ROM DFU Bootloader entry over local USB (`stm32dfu
`).
     * Disarms output, sends binary BOOTLOADER (0xA6) + hardware BOOT0/NRST sequence, discharges C35,
     * and switches ESP32-S3 UART1 to 115200 8E1 passthrough for first-time or subsequent STM32 flashing.
     */
    async enterStm32DfuMode() {
        if (this.transportMode === 'tcp') {
            this.lastError = 'STM32 DFU bootloader entry is restricted to local USB Serial.';
            this._emitError(this.lastError);
            return { ok: false, error: this.lastError };
        }
        this.armed = false;
        this.telemetry.armed = false;
        this.telemetry.stm32_play = false;
        this.telemetry.op_mode = 'BRIDGE';
        this.telemetry.stm32_dfu = true;
        await this.sendRawLine(encodeAsciiControlCommand('stm32dfu'));
        this._emitStatus();
        return { ok: true, op_mode: 'BRIDGE', stm32_dfu: true, uart_baud: 115200 };
    }

    /**
     * Resets the STM32 back into its flash application (`stm32reset
`) with BOOT0=LOW
     * and restores the ESP32-S3 to 921600 8E1 Multi-Oscillator Streamer mode.
     */
    async resetStm32ToApp() {
        if (this.transportMode === 'tcp') {
            this.lastError = 'STM32 hardware reset is restricted to local USB Serial.';
            this._emitError(this.lastError);
            return { ok: false, error: this.lastError };
        }
        this.telemetry.op_mode = 'STREAMER';
        this.telemetry.stm32_dfu = false;
        await this.sendRawLine(encodeAsciiControlCommand('stm32reset'));
        this._emitStatus();
        return { ok: true, op_mode: 'STREAMER', stm32_reset: true, uart_baud: 921600 };
    }

    async disconnect(reason = 'user_disconnect') {
        this._clearTimers();
        let sentSignedTcpDisarm = false;
        if (this.isConnected()) {
            try {
                const useSignedTcp = (this.transportMode === 'tcp' && Boolean(this.tcpSessionKey));
                await this._sendSignedCommand((macOpts) => encodeDisarmLine(Boolean(macOpts.sessionKey || macOpts.reserveMacBytes), macOpts));
                sentSignedTcpDisarm = useSignedTcp;
            } catch (_) {}
        }

        await this._closeSerialPortQuietly();
        this._failPendingAuth('Connection closed');
        if (this.wifiSetupState === 'connecting') {
            this.wifiSetupState = 'idle';
            this.wifiSetupMessage = '';
        }

        if (this._tcpUnsubLine) {
            try { this._tcpUnsubLine(); } catch (_) {}
            this._tcpUnsubLine = null;
        }
        if (this._tcpUnsubStatus) {
            try { this._tcpUnsubStatus(); } catch (_) {}
            this._tcpUnsubStatus = null;
        }
        if (this._mockTransport) {
            try {
                if (typeof this._mockTransport.disconnect === 'function') {
                    await this._mockTransport.disconnect(reason);
                }
            } catch (_) {}
            this._mockTransport = null;
        } else if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.focstimTcpDisconnect === 'function') {
            try {
                await window.electronAPI.focstimTcpDisconnect({ sendDisarm: !sentSignedTcpDisarm, reason });
            } catch (_) {}
        }

        this.connectionState = 'disconnected';
        this.tcpSessionKey = '';
        this._tcpSessionSeq = 0;
        this._useMainTcpSigner = false;
        this._tcpWriteChain = Promise.resolve();
        this._usbStreamWriteInFlight = false;
        this._usbPendingStreamLine = null;
        this._lastVoicesTxMs = 0;
        this._lastVoicesTxArmed = null;
        this._lastVoicesTxXfSeq = null;
        this._lastVoicesTxPower = null;
        this._lastSentMacroConfig = null;
        this._lastVoiceStatic = null;
        this._voiceStaticRefreshTick = 0;
        this._configSyncTickCount = 0;
        this._configRefreshCursor = 0;
        this._virtualMacroState = null;
        this._lastTelemRxMs = 0;
        this._rxGapWindowMs = [];
        this._latchClearGuardUntilMs = 0;
        this.armed = false;
        this.targetPower = 0.0;
        this.slewPower = 0.0;
        this.deviceName = 'FOC-Stim V4 (Not Connected)';
        this.telemetry.armed = false;
        this.telemetry.latch = false;
        this.telemetry.stm32_play = false;
        this.telemetry.master_mA = 0.0;
        this.telemetry.rms_mA = [0.0, 0.0, 0.0, 0.0];
        this._emitStatus();
        return { ok: true, reason };
    }

    _clearStandaloneCountdown() {
        if (this._standaloneCountdownTimer) {
            clearInterval(this._standaloneCountdownTimer);
            this._standaloneCountdownTimer = null;
        }
        this.standaloneCountdownSec = 0;
    }

    _clearTimers() {
        this._clearStandaloneCountdown();
        if (this._tcpKeepaliveTimer) {
            clearInterval(this._tcpKeepaliveTimer);
            this._tcpKeepaliveTimer = null;
        }
        if (typeof this._pendingDisarmAckResolver === 'function') {
            const cb = this._pendingDisarmAckResolver;
            this._pendingDisarmAckResolver = null;
            try { cb({ ok: false, cancelled: true }); } catch (_) {}
        }
    }

    /**
     * Rejects any pending getchallenge / auth_hmac waiter immediately with a user-facing message.
     */
    _failPendingAuth(message) {
        if (typeof this._pendingChallengeResolver === 'function') {
            const cb = this._pendingChallengeResolver;
            this._pendingChallengeResolver = null;
            cb(null, message);
        }
        if (typeof this._pendingAuthAckResolver === 'function') {
            const cb = this._pendingAuthAckResolver;
            this._pendingAuthAckResolver = null;
            cb({ ok: false, error: message });
        }
    }

    /**
     * Holds an Electron powerSaveBlocker ('prevent-app-suspension') while a real FOC-Stim session is armed.
     */
    _syncKeepAwake() {
        const want = Boolean(this.armed && this.connectionState === 'connected' && this.transportMode !== 'virtual');
        if (want === this._keepAwakeActive) return;
        this._keepAwakeActive = want;
        const api = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
        if (api && typeof api.focstimSetKeepAwake === 'function') {
            try {
                Promise.resolve(api.focstimSetKeepAwake(want)).catch(() => {});
            } catch (_) {}
        }
    }

    _emitStatus() {
        this._syncKeepAwake();
        if (typeof this.onStatusChange === 'function') {
            try {
                this.onStatusChange(this.getStatus());
            } catch (_) {}
        }
    }

    /** Internal listeners (e.g. knob <-> target-strength coupling) that must not be replaced by UI callbacks. */
    addTelemetryHook(fn) {
        if (!this._telemetryHooks) this._telemetryHooks = [];
        if (typeof fn === 'function') this._telemetryHooks.push(fn);
    }

    _emitTelemetry() {
        if (this._telemetryHooks) {
            for (const fn of this._telemetryHooks) {
                try { fn(this.telemetry); } catch (_) {}
            }
        }
        if (typeof this.onTelemetryUpdate === 'function') {
            try {
                this.onTelemetryUpdate({ ...this.telemetry });
            } catch (_) {}
        }
    }

    _emitError(msg) {
        if (typeof this.onError === 'function') {
            try {
                this.onError(msg);
            } catch (_) {}
        }
    }
}

export default FocStimDeviceManager;
