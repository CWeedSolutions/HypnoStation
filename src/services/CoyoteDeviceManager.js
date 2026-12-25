import {
    COYOTE_BLE_UUIDS,
    formatPacketHex
} from './CoyoteProtocol.js';
import { CoyoteSafetyGatekeeper } from './CoyoteSafetyGatekeeper.js';

/**
 * CoyoteDeviceManager.js
 * Dual-Transport Device Controller for the DG-Lab Coyote 3.0 ("47L121000").
 * Supports:
 *   1. Direct WebBluetooth / BLE GATT (Service 0x180C, Write 0x150A, Notify 0x150B, Battery 0x180A/0x1500)
 *   2. DG-Lab App WebSocket Relay Bridge (V3 DGLAB-SOCKET JSON frames)
 *   3. Safe Virtual / Simulation Telemetry Mode (when testing patterns without hardware attached)
 *
 * All outgoing frames pass strictly through CoyoteSafetyGatekeeper.
 * Priority safety frames (0xBF hardware ceiling & 0xB0 emergency/disarm zero-cuts) are queued
 * and guaranteed never to be dropped even if a regular 100ms waveform write is in flight.
 */
export class CoyoteDeviceManager {
    gatekeeper = null;
    transportMode = 'ble'; // 'ble' | 'ws' | 'websocket' | 'virtual' | 'simulated'
    connectionState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'
    deviceName = '';
    batteryLevel = null;
    lastError = '';

    // WebBluetooth GATT handles
    _bleDevice = null;
    _bleServer = null;
    _writeChar = null;
    _notifyChar = null;
    _batteryChar = null;
    _writeInFlight = false;
    _activeWritePromise = null;
    _boundDisconnectHandler = null;
    _boundNotifyHandler = null;
    _batteryPollTimer = null;
    _watchdogTimer = null;
    _lastKeepAwakeEnabled = null;

    // DG-Lab WebSocket Bridge handles
    _ws = null;
    wsUrl = 'ws://127.0.0.1:8920';
    wsClientId = '';
    wsTargetId = '';
    wsQrCodePayload = '';
    _lastSentStrengthA = -1;
    _lastSentStrengthB = -1;

    // Telemetry & UI Callbacks
    lastFrameSummary = null;
    onStatusUpdate = null;
    onStatusChange = null;
    onStateChange = null;
    onBatteryChange = null;
    onTripwire = null;
    onQrReady = null;

    constructor(options = {}) {
        this.gatekeeper = options.gatekeeper instanceof CoyoteSafetyGatekeeper
            ? options.gatekeeper
            : new CoyoteSafetyGatekeeper({
                ...options,
                onEmergencyStop: (info) => {
                    this._flushEmergencyCutoffTransport(info.stopFrame, info.reason);
                    if (typeof options.onEmergencyStop === 'function') {
                        options.onEmergencyStop(info);
                    }
                    if (typeof this.onTripwire === 'function') {
                        this.onTripwire(info);
                    }
                    this._emitStatus();
                },
                onStateChange: () => {
                    this._emitStatus();
                }
            });
        if (options.transportMode) {
            this.transportMode = (options.transportMode === 'ws')
                ? 'websocket'
                : (options.transportMode === 'simulated' ? 'virtual' : options.transportMode);
        }
        if (options.wsUrl) {
            this.wsUrl = options.wsUrl;
        }
        this.onStatusUpdate = typeof options.onStatusUpdate === 'function' ? options.onStatusUpdate : null;
        this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : null;
        this.onBatteryChange = typeof options.onBatteryChange === 'function' ? options.onBatteryChange : null;
        this.onTripwire = typeof options.onTripwire === 'function' ? options.onTripwire : null;
        this.onQrReady = typeof options.onQrReady === 'function' ? options.onQrReady : null;
    }

    /**
     * Updates UI listener callbacks when a new Layout Editor/Player view attaches to the shared device manager.
     */
    isConnected() {
        return this.connectionState === "connected";
    }

    setCallbacks(callbacks = {}) {
        if (callbacks.onStatusUpdate !== undefined) this.onStatusUpdate = callbacks.onStatusUpdate;
        if (callbacks.onStatusChange !== undefined) this.onStatusChange = callbacks.onStatusChange;
        if (callbacks.onStateChange !== undefined) this.onStateChange = callbacks.onStateChange;
        if (callbacks.onBatteryChange !== undefined) this.onBatteryChange = callbacks.onBatteryChange;
        if (callbacks.onTripwire !== undefined) this.onTripwire = callbacks.onTripwire;
        if (callbacks.onQrReady !== undefined) this.onQrReady = callbacks.onQrReady;
        this._emitStatus();
    }

    /**
     * Connects to the Coyote 3.0 via the selected transport ('ble', 'ws'/'websocket', or 'virtual'/'simulated').
     */
    async connect(mode = this.transportMode) {
        const normalizedMode = (mode === 'ws' ? 'websocket' : (mode === 'simulated' ? 'virtual' : (mode || 'ble')));
        this.transportMode = normalizedMode;
        this.lastError = '';
        this.connectionState = 'connecting';
        this._emitStatus();

        if (normalizedMode === 'virtual') {
            return this.connectVirtualSandbox();
        }

        if (normalizedMode === 'websocket') {
            return await this._connectWebSocketBridge();
        }

        return await this._connectWebBluetooth();
    }

    async connectWebBluetooth() {
        const res = await this.connect('ble');
        return { ok: Boolean(res && res.success), ...res };
    }

    async connectWebSocketBridge(wsUrl) {
        if (wsUrl) this.wsUrl = wsUrl;
        const res = await this.connect('websocket');
        return { ok: Boolean(res && res.success), ...res };
    }

    connectVirtualSandbox() {
        this._clearBleListenersAndTimers();
        this.transportMode = 'virtual';
        this.connectionState = 'connected';
        this.deviceName = 'Coyote 3.0 (Virtual Telemetry Sandbox)';
        this.batteryLevel = 100;
        this.lastError = '';
        const bf = this.gatekeeper.buildBFFrame();
        this._transmitRawFrame(bf, true);
        if (this.onBatteryChange) this.onBatteryChange(this.batteryLevel);
        this._emitStatus();
        return { ok: true, success: true, mode: 'virtual', deviceName: this.deviceName };
    }

    async syncHardwareLimits(nowMs = Date.now()) {
        const bf = this.gatekeeper.buildBFFrame(nowMs);
        await this._transmitRawFrame(bf, true);
        this._emitStatus();
        return bf;
    }

    _syncKeepAwake() {
        const shouldHold = (
            this.connectionState === 'connected' &&
            Boolean(this.gatekeeper && this.gatekeeper.armed) &&
            (this.transportMode === 'ble' || this.transportMode === 'websocket' || this.transportMode === 'ws')
        );
        if (this._lastKeepAwakeEnabled === shouldHold) return;
        this._lastKeepAwakeEnabled = shouldHold;
        if (typeof window === 'undefined' || !window.electronAPI) return;
        try {
            if (typeof window.electronAPI.tactileSetKeepAwake === 'function') {
                Promise.resolve(window.electronAPI.tactileSetKeepAwake({ source: 'coyote', enabled: shouldHold })).catch(() => {});
            } else if (typeof window.electronAPI.focstimSetKeepAwake === 'function') {
                Promise.resolve(window.electronAPI.focstimSetKeepAwake(shouldHold)).catch(() => {});
            }
        } catch (err) {
            void err;
        }
    }

    _startWatchdogTimer() {
        if (this._watchdogTimer) return;
        this._watchdogTimer = setInterval(() => {
            if (!this.gatekeeper || !this.gatekeeper.armed) {
                this._stopWatchdogTimer();
                this._syncKeepAwake();
                return;
            }
            const res = this.gatekeeper.checkWatchdog(Date.now());
            if (res && res.tripped && res.frame) {
                this._flushEmergencyCutoffTransport(res.frame, 'deadman_watchdog_timeout');
                this._stopWatchdogTimer();
                this._syncKeepAwake();
                this._emitStatus();
            }
        }, 120);
        if (this._watchdogTimer && typeof this._watchdogTimer.unref === 'function') {
            this._watchdogTimer.unref();
        }
    }

    _stopWatchdogTimer() {
        if (this._watchdogTimer) {
            clearInterval(this._watchdogTimer);
            this._watchdogTimer = null;
        }
    }

    _flushEmergencyCutoffTransport(stopFrame, reason = 'emergency_stop') {
        this._lastSentStrengthA = 0;
        this._lastSentStrengthB = 0;
        this._stopWatchdogTimer();
        this._syncKeepAwake();
        const p = this._transmitRawFrame(stopFrame, true);
        if ((this.transportMode === 'websocket' || this.transportMode === 'ws') && this._ws && this._ws.readyState === 1 && this.wsClientId && this.wsTargetId) {
            try {
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: 'clear-1'
                }));
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: 'clear-2'
                }));
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: 'strength-1+2+0'
                }));
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: 'strength-2+2+0'
                }));
            } catch (err) {
                void err;
            }
        }
        if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.coyoteEmergencyStop === 'function') {
            window.electronAPI.coyoteEmergencyStop(reason).catch(() => {});
        }
        return p;
    }

    async emergencyStop(reason = 'manual_estop', nowMs = Date.now()) {
        const stopFrame = this.gatekeeper.emergencyStop(reason, nowMs);
        await this._flushEmergencyCutoffTransport(stopFrame, reason);
        this._emitStatus();
        return stopFrame;
    }

    /**
     * Cleanly disarms output and flushes an immediate 0xB0 zero-cut packet over BLE/WS
     * while preserving the user's configured Target Strength A/B on the slider.
     */
    async disarmClean(reason = 'user_disarmed', nowMs = Date.now()) {
        const stopFrame = this.gatekeeper.disarmClean(reason, nowMs);
        await this._flushEmergencyCutoffTransport(stopFrame, reason);
        this._emitStatus();
        return stopFrame;
    }

    /**
     * Disarms output and sends an immediate hardware zero-cut packet while keeping the BLE GATT
     * or WebSocket connection alive (used when switching between layouts).
     */
    async disarmKeepConnected(reason = 'layout_switch', nowMs = Date.now()) {
        this.gatekeeper.setArmed(false, nowMs);
        this.gatekeeper.setTargetStrength('A', 0);
        this.gatekeeper.setTargetStrength('B', 0);
        const zeroFrame = this.gatekeeper.buildSafeB0Frame({
            freqHzA: [45, 45, 45, 45],
            intA: [0, 0, 0, 0]
        }, nowMs);
        if (this.connectionState === 'connected') {
            if (this.transportMode === 'websocket' || this.transportMode === 'ws') {
                this._lastSentStrengthA = -1;
                this._lastSentStrengthB = -1;
                this._sendWebSocketFrame(zeroFrame);
                if (this._ws && this._ws.readyState === 1 && this.wsClientId && this.wsTargetId && this.gatekeeper.channelAOnly) {
                    try {
                        this._ws.send(JSON.stringify({
                            type: 'msg',
                            clientId: this.wsClientId,
                            targetId: this.wsTargetId,
                            message: 'clear-2'
                        }));
                    } catch (err) {
                        void err;
                    }
                }
            } else {
                await this._transmitRawFrame(zeroFrame.packet, true);
            }
        }
        this._emitStatus();
        return zeroFrame;
    }

    _clearBleListenersAndTimers() {
        if (this._batteryPollTimer) {
            clearInterval(this._batteryPollTimer);
            this._batteryPollTimer = null;
        }
        if (this._notifyChar && this._boundNotifyHandler) {
            try {
                this._notifyChar.removeEventListener('characteristicvaluechanged', this._boundNotifyHandler);
            } catch (err) {
                void err;
            }
        }
        if (this._bleDevice && this._boundDisconnectHandler) {
            try {
                this._bleDevice.removeEventListener('gattserverdisconnected', this._boundDisconnectHandler);
            } catch (err) {
                void err;
            }
        }
        this._boundNotifyHandler = null;
        this._boundDisconnectHandler = null;
        this._writeChar = null;
        this._notifyChar = null;
        this._batteryChar = null;
        this._bleServer = null;
        this._writeInFlight = false;
        this._activeWritePromise = null;
    }

    async _connectWebBluetooth() {
        if (typeof navigator === 'undefined' || !navigator.bluetooth || typeof navigator.bluetooth.requestDevice !== 'function') {
            this.connectionState = 'disconnected';
            this.lastError = 'WebBluetooth API is unavailable in this environment.';
            this._emitStatus();
            return { ok: false, success: false, error: this.lastError };
        }

        try {
            this._clearBleListenersAndTimers();

            // Reuse existing paired BLE device handle if available and permitted, otherwise requestDevice
            const optionalServices = [
                COYOTE_BLE_UUIDS.SERVICE_MAIN,
                COYOTE_BLE_UUIDS.SERVICE_MAIN_SHORT,
                COYOTE_BLE_UUIDS.SERVICE_BATTERY,
                COYOTE_BLE_UUIDS.SERVICE_BATTERY_SHORT
            ];
            const requestCoyoteBleDevice = async () => {
                return await navigator.bluetooth.requestDevice({
                    filters: [
                        { namePrefix: COYOTE_BLE_UUIDS.DEVICE_NAME_PREFIX },
                        { namePrefix: '47L' },
                        { namePrefix: 'DG-LAB' },
                        { namePrefix: 'DGLAB' },
                        { namePrefix: 'Coyote' },
                        { namePrefix: 'coyote' },
                        { services: [COYOTE_BLE_UUIDS.SERVICE_MAIN_SHORT] },
                        { services: [COYOTE_BLE_UUIDS.SERVICE_MAIN] }
                    ],
                    optionalServices
                });
            };

            let device = this._bleDevice;
            if (!device || !device.gatt) {
                device = await requestCoyoteBleDevice();
            }

            this._bleDevice = device;
            this.deviceName = device.name || 'DG-Lab Coyote 3.0 (47L121000)';

            this._boundDisconnectHandler = () => {
                this._clearBleListenersAndTimers();
                this.gatekeeper.emergencyStop('ble_disconnected');
                this.connectionState = 'disconnected';
                this._emitStatus();
            };
            device.addEventListener('gattserverdisconnected', this._boundDisconnectHandler);

            let server;
            try {
                server = await device.gatt.connect();
            } catch (reconnectErr) {
                // If cached device handle failed to connect, request fresh device from WebBluetooth chooser
                this._bleDevice = null;
                device = await requestCoyoteBleDevice();
                this._bleDevice = device;
                this.deviceName = device.name || 'DG-Lab Coyote 3.0 (47L121000)';
                device.addEventListener('gattserverdisconnected', this._boundDisconnectHandler);
                server = await device.gatt.connect();
                void reconnectErr;
            }

            this._bleServer = server;

            const mainService = await server.getPrimaryService(COYOTE_BLE_UUIDS.SERVICE_MAIN_SHORT)
                .catch(() => server.getPrimaryService(COYOTE_BLE_UUIDS.SERVICE_MAIN));

            this._writeChar = await mainService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_WRITE_SHORT)
                .catch(() => mainService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_WRITE));

            this._notifyChar = await mainService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_NOTIFY_SHORT)
                .catch(() => mainService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_NOTIFY));

            if (this._notifyChar) {
                await this._notifyChar.startNotifications();
                this._boundNotifyHandler = (event) => {
                    const val = event && event.target ? event.target.value : null;
                    if (val) {
                        const res = this.gatekeeper.handleB1Notification(val);
                        if (res && res.emergencyTriggered && res.stopFrame) {
                            this._transmitRawFrame(res.stopFrame, true);
                        }
                        this._emitStatus();
                    }
                };
                this._notifyChar.addEventListener('characteristicvaluechanged', this._boundNotifyHandler);
            }

            // Optional battery service (0x180A -> 0x1500) + periodic 60s battery poll
            const readBatteryOnce = async () => {
                if (!this._batteryChar) return;
                try {
                    const batVal = await this._batteryChar.readValue();
                    if (batVal && batVal.byteLength > 0) {
                        this.batteryLevel = batVal.getUint8(0);
                        if (this.onBatteryChange) this.onBatteryChange(this.batteryLevel);
                        this._emitStatus();
                    }
                } catch (e) {
                    void e;
                }
            };

            try {
                const batService = await server.getPrimaryService(COYOTE_BLE_UUIDS.SERVICE_BATTERY_SHORT)
                    .catch(() => server.getPrimaryService(COYOTE_BLE_UUIDS.SERVICE_BATTERY));
                this._batteryChar = await batService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_BATTERY_SHORT)
                    .catch(() => batService.getCharacteristic(COYOTE_BLE_UUIDS.CHAR_BATTERY));
                await readBatteryOnce();
                this._batteryPollTimer = setInterval(readBatteryOnce, 60000);
            } catch (batErr) {
                void batErr;
            }

            this.transportMode = 'ble';
            this.connectionState = 'connected';
            this.lastError = '';

            // Mandatory V3 safety rule: write 0xBF hardware soft-limit immediately upon connection
            const bfFrame = this.gatekeeper.buildBFFrame();
            await this._transmitRawFrame(bfFrame, true);

            // Ensure both channels start disarmed at 0 without incrementing tripwire count
            await this.disarmKeepConnected('initial_connect_zero');

            this._emitStatus();
            return { ok: true, success: true, mode: 'ble', deviceName: this.deviceName };
        } catch (err) {
            this._clearBleListenersAndTimers();
            this.connectionState = 'disconnected';
            this.lastError = err && err.message ? err.message : 'Bluetooth connection failed or was cancelled.';
            this._emitStatus();
            return { ok: false, success: false, error: this.lastError };
        }
    }

    async _connectWebSocketBridge() {
        if (typeof WebSocket === 'undefined') {
            this.connectionState = 'error';
            this.lastError = 'WebSocket is not available in this runtime.';
            this._emitStatus();
            return { ok: false, success: false, error: this.lastError };
        }

        if (this._ws) {
            const oldWs = this._ws;
            this._ws = null;
            oldWs.onopen = null;
            oldWs.onmessage = null;
            oldWs.onerror = null;
            oldWs.onclose = null;
            try { oldWs.close(); } catch (e) { void e; }
        }

        return new Promise((resolve) => {
            try {
                const ws = new WebSocket(this.wsUrl);
                this._ws = ws;
                let settled = false;

                ws.onopen = () => {
                    if (this._ws !== ws) return;
                    this.transportMode = 'websocket';
                    this.connectionState = 'connected';
                    this.deviceName = `DG-Lab Socket Bridge (${this.wsUrl})`;
                    this.lastError = '';
                    this._emitStatus();
                    if (!settled) {
                        settled = true;
                        resolve({ ok: true, success: true, mode: 'websocket', deviceName: this.deviceName });
                    }
                };

                ws.onmessage = (evt) => {
                    if (this._ws !== ws) return;
                    try {
                        const msg = JSON.parse(String(evt.data || '{}'));
                        if (msg.type === 'bind' && msg.clientId && !msg.targetId) {
                            this.wsClientId = msg.clientId;
                            this.wsQrCodePayload = `https://www.dungeon-lab.com/app-download.php#DGLAB-SOCKET#${this.wsUrl}/${this.wsClientId}`;
                            this._emitStatus();
                        } else if (msg.type === 'bind' && msg.targetId) {
                            this.wsTargetId = msg.targetId;
                            this._emitStatus();
                        } else if (msg.type === 'msg' && typeof msg.message === 'string' && msg.message.startsWith('strength-')) {
                            const parts = msg.message.replace('strength-', '').split('+').map(Number);
                            if (parts.length >= 2) {
                                const fakeB1 = new Uint8Array([0xB1, 0, parts[0] || 0, parts[1] || 0]);
                                const res = this.gatekeeper.handleB1Notification(fakeB1);
                                if (res && res.emergencyTriggered && res.stopFrame) {
                                    this._transmitRawFrame(res.stopFrame, true);
                                }
                            }
                        }
                    } catch (parseErr) {
                        void parseErr;
                    }
                };

                ws.onerror = () => {
                    if (this._ws !== ws) return;
                    this.lastError = `Could not connect to WebSocket bridge at ${this.wsUrl}.`;
                    if (!settled) {
                        settled = true;
                        this.connectionState = 'disconnected';
                        this._emitStatus();
                        resolve({ ok: false, success: false, error: this.lastError });
                    }
                };

                ws.onclose = () => {
                    if (this._ws !== ws) return;
                    this._ws = null;
                    this._stopWatchdogTimer();
                    this._syncKeepAwake();
                    this.gatekeeper.emergencyStop('ws_disconnected');
                    this.connectionState = 'disconnected';
                    this._emitStatus();
                };
            } catch (err) {
                this.connectionState = 'disconnected';
                this.lastError = err.message || 'WebSocket connection failed.';
                this._emitStatus();
                resolve({ ok: false, success: false, error: this.lastError });
            }
        });
    }

    /**
     * Immediately zeroes output, flushes the final zero-cut packet over the air, and disconnects active transport.
     */
    async disconnect(reason = 'user_disconnect') {
        const stopFrame = this.gatekeeper.emergencyStop(reason);
        await this._transmitRawFrame(stopFrame, true);

        // Give the BLE controller 45ms to flush the emergency 0xB0 cutoff frame before closing the GATT link
        if (this.transportMode === 'ble' && this._bleDevice && this._bleDevice.gatt && this._bleDevice.gatt.connected) {
            await new Promise(r => setTimeout(r, 45));
        }

        const bleDev = this._bleDevice;
        this._clearBleListenersAndTimers();
        this._bleDevice = null;

        if (bleDev && bleDev.gatt && bleDev.gatt.connected) {
            try {
                bleDev.gatt.disconnect();
            } catch (err) {
                void err;
            }
        }
        if (this._ws) {
            const oldWs = this._ws;
            this._ws = null;
            oldWs.onopen = null;
            oldWs.onmessage = null;
            oldWs.onerror = null;
            oldWs.onclose = null;
            try {
                oldWs.close();
            } catch (err) {
                void err;
            }
        }
        this._stopWatchdogTimer();
        this.connectionState = 'disconnected';
        this.deviceName = 'Not Connected';
        this.batteryLevel = null;
        this._syncKeepAwake();
        this._emitStatus();
        return true;
    }

    /**
     * Feeds a 100ms synthesized waveform frame through the Safety Gatekeeper and dispatches it.
     */
    async dispatchSynthesizedFrame(synthFrame = {}, nowMs = Date.now(), options = {}) {
        if (this.connectionState === 'connected' && this.gatekeeper.shouldRefreshBF(nowMs)) {
            const bf = this.gatekeeper.buildBFFrame(nowMs);
            await this._transmitRawFrame(bf, true);
        }

        const safeOut = this.gatekeeper.buildSafeB0Frame(synthFrame, nowMs);
        this.lastFrameSummary = {
            strengthA: safeOut.strengthA,
            strengthB: safeOut.strengthB,
            limitA: safeOut.limitA,
            limitB: safeOut.limitB,
            freqHzA: safeOut.freqHzA,
            freqHzB: safeOut.freqHzB,
            waveIntA: safeOut.waveIntA,
            waveIntB: safeOut.waveIntB,
            packetHex: formatPacketHex(safeOut.packet),
            active: safeOut.active
        };

        if (this.connectionState === 'connected') {
            if (this.transportMode === 'websocket' || this.transportMode === 'ws') {
                this._sendWebSocketFrame(safeOut);
            } else if (this.transportMode === 'virtual' || this.transportMode === 'simulated') {
                await this._transmitRawFrame(safeOut.packet, false);
                const simB1 = new Uint8Array([0xB1, safeOut.seq || 0, safeOut.strengthA || 0, safeOut.strengthB || 0]);
                this.gatekeeper.handleB1Notification(simB1, nowMs);
            } else {
                await this._transmitRawFrame(safeOut.packet, Boolean(safeOut.seq > 0));
            }
        }

        return safeOut;
    }

    /**
     * Transmits a raw Uint8Array frame over BLE GATT 0x150A.
     * If priority === true (e.g., 0xBF ceiling or 0xB0 emergency zero cut), waits for any in-flight
     * GATT write to finish so safety frames are never dropped.
     */
    async _transmitRawFrame(uint8Packet, priority = false) {
        if (!uint8Packet || !(uint8Packet instanceof Uint8Array)) return false;
        if (this.transportMode === 'ble' && this._writeChar) {
            while (this._writeInFlight && this._activeWritePromise) {
                if (!priority) return false;
                try {
                    await this._activeWritePromise;
                } catch (e) {
                    void e;
                }
            }
            if (this._writeInFlight && !priority) return false;
            if (!this._writeChar) return false;
            this._writeInFlight = true;
            const writeOp = (async () => {
                try {
                    if (typeof this._writeChar.writeValueWithoutResponse === 'function') {
                        await this._writeChar.writeValueWithoutResponse(uint8Packet);
                    } else {
                        await this._writeChar.writeValue(uint8Packet);
                    }
                    return true;
                } catch (err) {
                    void err;
                    return false;
                } finally {
                    this._writeInFlight = false;
                    this._activeWritePromise = null;
                }
            })();
            this._activeWritePromise = writeOp;
            return await writeOp;
        }
        return true;
    }

    _sendWebSocketFrame(safeOut) {
        if (!this._ws || this._ws.readyState !== 1 || !this.wsClientId || !this.wsTargetId) return;
        try {
            if (safeOut.strengthA !== this._lastSentStrengthA) {
                this._lastSentStrengthA = safeOut.strengthA;
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: `strength-1+2+${safeOut.strengthA}`
                }));
            }
            const effStrengthB = this.gatekeeper.channelAOnly ? 0 : (safeOut.strengthB || 0);
            if (effStrengthB !== this._lastSentStrengthB) {
                this._lastSentStrengthB = effStrengthB;
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: `strength-2+2+${effStrengthB}`
                }));
            }
            if (safeOut.active && safeOut.strengthA > 0) {
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: `pulse-A:["${safeOut.socketPulseHexA}"]`
                }));
            } else {
                this._ws.send(JSON.stringify({
                    type: 'msg',
                    clientId: this.wsClientId,
                    targetId: this.wsTargetId,
                    message: 'clear-1'
                }));
            }
            if (!this.gatekeeper.channelAOnly) {
                if (safeOut.active && effStrengthB > 0) {
                    this._ws.send(JSON.stringify({
                        type: 'msg',
                        clientId: this.wsClientId,
                        targetId: this.wsTargetId,
                        message: `pulse-B:["${safeOut.socketPulseHexB}"]`
                    }));
                } else {
                    this._ws.send(JSON.stringify({
                        type: 'msg',
                        clientId: this.wsClientId,
                        targetId: this.wsTargetId,
                        message: 'clear-2'
                    }));
                }
            }
        } catch (err) {
            void err;
        }
    }

    _emitStatus() {
        if (this.connectionState === 'connected' && this.gatekeeper && this.gatekeeper.armed) {
            this._startWatchdogTimer();
        } else {
            this._stopWatchdogTimer();
        }
        this._syncKeepAwake();
        const st = this.getStatus();
        if (this.onStatusUpdate) {
            try {
                this.onStatusUpdate(st);
            } catch (err) {
                void err;
            }
        }
        if (this.onStatusChange && this.onStatusChange !== this.onStatusUpdate && this.onStatusChange !== this.onStateChange) {
            try {
                this.onStatusChange(st);
            } catch (err) {
                void err;
            }
        }
        if (this.onStateChange) {
            try {
                this.onStateChange(st);
            } catch (err) {
                void err;
            }
        }
        if (this.onQrReady && this.wsQrCodePayload) {
            try {
                this.onQrReady(this.wsQrCodePayload);
            } catch (err) {
                void err;
            }
        }
    }

    getStatus() {
        return {
            connected: this.connectionState === 'connected',
            transportMode: this.transportMode,
            connectionState: this.connectionState,
            deviceName: this.deviceName,
            batteryLevel: this.batteryLevel,
            lastError: this.lastError,
            wsQrCodePayload: this.wsQrCodePayload,
            gatekeeper: this.gatekeeper.getStatusSnapshot(),
            lastFrame: this.lastFrameSummary
        };
    }
}

export default CoyoteDeviceManager;
