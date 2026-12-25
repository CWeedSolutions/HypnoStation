/**
 * CoyoteProtocol.js
 * Pure protocol encoder/decoder for the DG-Lab Coyote 3.0 ("脉冲主机 3.0" / 47L121000).
 * Grounded in dungeonlab-open/dglab-bluetooth-protocol (coyote/v3) and Amethyst-Sysadmin/Howl.
 *
 * SAFETY INVARIANT:
 * Relative increment mode (0b01) is strictly banned in this encoder.
 * Only NO_CHANGE (0b00) and ABSOLUTE_SET (0b11) (plus RELATIVE_DEC 0b10 for emergency step-down)
 * are ever encoded into 0xB0 frames, making runaway packet accumulation impossible.
 */

export const COYOTE_BLE_UUIDS = Object.freeze({
    DEVICE_NAME_PREFIX: '47L121000',
    SENSOR_NAME_PREFIX: '47L120100',
    SERVICE_MAIN_SHORT: 0x180C,
    CHAR_WRITE_SHORT: 0x150A,
    CHAR_NOTIFY_SHORT: 0x150B,
    SERVICE_BATTERY_SHORT: 0x180A,
    CHAR_BATTERY_SHORT: 0x1500,
    SERVICE_MAIN: '0000180c-0000-1000-8000-00805f9b34fb',
    CHAR_WRITE: '0000150a-0000-1000-8000-00805f9b34fb',
    CHAR_NOTIFY: '0000150b-0000-1000-8000-00805f9b34fb',
    SERVICE_BATTERY: '0000180a-0000-1000-8000-00805f9b34fb',
    CHAR_BATTERY: '00001500-0000-1000-8000-00805f9b34fb'
});

export const COYOTE_STRENGTH_MODE = Object.freeze({
    NO_CHANGE: 0b00,    // 0: Do not modify channel strength
    BANNED_INC: 0b01,   // 1: BANNED relative addition (never emitted)
    RELATIVE_DEC: 0b10, // 2: Relative decrease
    ABSOLUTE_SET: 0b11  // 3: Set exact absolute strength (0..200)
});

export const COYOTE_INVALID_WAVE_INTENSITY = 101;
export const COYOTE_WAVE_CUTOFF_BYTE = 101; // Per V3 spec: intensity > 100 tells hardware to discard/mute that channel's 4 sub-frames

/**
 * Clamps an integer into [min, max]. Returns fallback if NaN/infinite.
 */
export function clampInt(val, min, max, fallback = 0) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    const floored = Math.floor(num);
    if (floored < min) return min;
    if (floored > max) return max;
    return floored;
}

/**
 * Strips any 0b01 (relative increment) mode bits, allowing only NO_CHANGE (0b00),
 * RELATIVE_DEC (0b10), or ABSOLUTE_SET (0b11).
 */
export function sanitizeStrengthMode(mode) {
    const m = Number(mode);
    if (m === COYOTE_STRENGTH_MODE.ABSOLUTE_SET) return COYOTE_STRENGTH_MODE.ABSOLUTE_SET;
    if (m === COYOTE_STRENGTH_MODE.RELATIVE_DEC) return COYOTE_STRENGTH_MODE.RELATIVE_DEC;
    return COYOTE_STRENGTH_MODE.NO_CHANGE;
}

/**
 * Converts a physical pulse frequency in Hz (1..100 Hz) to the Coyote 3.0 V3
 * 1-byte waveform pulse period representation (10..240, encoding 10..1000 ms period).
 *
 * Note on Coyote V3 protocol pulse-period mapping:
 * - Bytes 10..100 encode 10..100 ms periods directly (1 ms resolution -> 100..10 Hz, ideal for 40-80 Hz Krause band)
 * - Bytes 101..200 encode 105..600 ms periods in 5 ms steps (~9.5..1.67 Hz)
 * - Bytes 201..240 encode 610..1000 ms periods in 10 ms steps (~1.64..1 Hz)
 */
export function hzToCoyoteFreqByte(hz) {
    const f = Number(hz);
    if (!Number.isFinite(f) || f <= 0) return 100; // Default safe 10Hz (100ms period)
    const clampedHz = Math.max(1, Math.min(100, f));
    const periodMs = clampInt(Math.round(1000 / clampedHz), 10, 1000, 20);
    if (periodMs <= 100) {
        return periodMs; // 10..100ms (100Hz..10Hz), covering the entire 40-80Hz Krause band at 1ms resolution
    }
    if (periodMs <= 600) {
        return clampInt(100 + Math.round((periodMs - 100) / 5), 101, 200, 120);
    }
    return clampInt(200 + Math.round((periodMs - 600) / 10), 201, 240, 240);
}

/**
 * Converts a Coyote 3.0 V3 frequency byte (10..240) back into physical Hz (1..100 Hz).
 */
export function coyoteFreqByteToHz(byteVal) {
    const b = clampInt(byteVal, 10, 240, 20);
    let periodMs = b;
    if (b > 100 && b <= 200) {
        periodMs = 100 + (b - 100) * 5;
    } else if (b > 200) {
        periodMs = 600 + (b - 200) * 10;
    }
    return clampInt(Math.round(1000 / Math.max(10, periodMs)), 1, 100, 50);
}

/**
 * Encodes the 7-byte 0xBF Hardware Soft-Limit & Balance command frame.
 * Must be written on every connection/reconnection to lock the hardware ceiling.
 *
 * Byte layout:
 *   [0]: 0xBF
 *   [1]: Channel A Strength Soft Limit (0..200)
 *   [2]: Channel B Strength Soft Limit (0..200)
 *   [3]: Channel A Frequency Balance 1 (0..255, Howl default: 200)
 *   [4]: Channel B Frequency Balance 1 (0..255, Howl default: 200)
 *   [5]: Channel A Intensity Balance 2 (0..255, Howl default: 0)
 *   [6]: Channel B Intensity Balance 2 (0..255, Howl default: 0)
 */
export function encodeBF(config = {}) {
    const channelAOnly = config.channelAOnly !== undefined ? Boolean(config.channelAOnly) : true;
    const limitA = clampInt(config.limitA, 0, 200, 0);
    const limitB = channelAOnly ? 0 : clampInt(config.limitB, 0, 200, 0);
    const freqBalA = clampInt(config.freqBalanceA ?? 200, 0, 255, 200);
    const freqBalB = clampInt(config.freqBalanceB ?? 200, 0, 255, 200);
    const intBalA = clampInt(config.intBalanceA ?? 0, 0, 255, 0);
    const intBalB = clampInt(config.intBalanceB ?? 0, 0, 255, 0);

    return new Uint8Array([
        0xBF,
        limitA,
        limitB,
        freqBalA,
        freqBalB,
        intBalA,
        intBalB
    ]);
}

/**
 * Encodes a 20-byte 0xB0 Unified Strength & 100ms Waveform Frame (4 x 25ms slices per channel).
 *
 * Byte layout:
 *   [0]: 0xB0
 *   [1]: (seqNo << 4) | (modeA << 2) | modeB
 *   [2]: Channel A Strength Target (0..200)
 *   [3]: Channel B Strength Target (0..200)
 *   [4..7]:   Channel A 4x Frequency bytes (10..240)
 *   [8..11]:  Channel A 4x Intensity bytes (0..100, or 101 to silence channel)
 *   [12..15]: Channel B 4x Frequency bytes (10..240)
 *   [16..19]: Channel B 4x Intensity bytes (0..100, or 101 to silence channel)
 */
export function encodeB0(params = {}) {
    const channelAOnly = params.channelAOnly !== undefined ? Boolean(params.channelAOnly) : true;
    const rawSeq = params.seqNo !== undefined ? params.seqNo : (params.seq ?? 0);
    const seqNo = clampInt(rawSeq, 0, 15, 0);

    const rawModeA = params.modeA !== undefined
        ? params.modeA
        : (params.updateStrengthA ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE);
    const rawModeB = params.modeB !== undefined
        ? params.modeB
        : (params.updateStrengthB ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE);

    const safeModeA = sanitizeStrengthMode(rawModeA);
    const safeModeB = channelAOnly
        ? ((params.forceZeroB || params.updateStrengthB) ? COYOTE_STRENGTH_MODE.ABSOLUTE_SET : COYOTE_STRENGTH_MODE.NO_CHANGE)
        : sanitizeStrengthMode(rawModeB);

    const rawSetA = params.setA !== undefined ? params.setA : params.strengthA;
    const rawSetB = params.setB !== undefined ? params.setB : params.strengthB;

    const setA = safeModeA === COYOTE_STRENGTH_MODE.NO_CHANGE
        ? 0
        : clampInt(rawSetA, 0, 200, 0);
    const setB = channelAOnly
        ? 0
        : (safeModeB === COYOTE_STRENGTH_MODE.NO_CHANGE ? 0 : clampInt(rawSetB, 0, 200, 0));

    const fA = Array.isArray(params.freqA) ? params.freqA : [45, 45, 45, 45];
    const iA = Array.isArray(params.intA) ? params.intA : [0, 0, 0, 0];
    const fB = Array.isArray(params.freqB) ? params.freqB : [10, 10, 10, 10];
    const iB = Array.isArray(params.intB) ? params.intB : [0, 0, 0, 101];

    const packet = new Uint8Array(20);
    packet[0] = 0xB0;
    packet[1] = ((seqNo & 0x0F) << 4) | ((safeModeA & 0x03) << 2) | (safeModeB & 0x03);
    packet[2] = setA;
    packet[3] = setB;

    for (let k = 0; k < 4; k++) {
        packet[4 + k] = clampInt(fA[k], 10, 240, 45);
        const rawIntA = Number(iA[k]);
        if (rawIntA === COYOTE_INVALID_WAVE_INTENSITY) {
            packet[8 + k] = COYOTE_INVALID_WAVE_INTENSITY;
        } else {
            packet[8 + k] = clampInt(rawIntA, 0, 100, 0);
        }
    }

    if (channelAOnly) {
        // Per official V3 spec: placing 101 in Channel B's intensity array instructs the box
        // to discard Channel B waveform output completely while keeping Channel A active.
        packet[12] = 0;
        packet[13] = 0;
        packet[14] = 0;
        packet[15] = 0;
        packet[16] = 0;
        packet[17] = 0;
        packet[18] = 0;
        packet[19] = COYOTE_INVALID_WAVE_INTENSITY;
    } else {
        for (let k = 0; k < 4; k++) {
            packet[12 + k] = clampInt(fB[k], 10, 240, 45);
            const rawIntB = Number(iB[k]);
            if (rawIntB === COYOTE_INVALID_WAVE_INTENSITY) {
                packet[16 + k] = COYOTE_INVALID_WAVE_INTENSITY;
            } else {
                packet[16 + k] = clampInt(rawIntB, 0, 100, 0);
            }
        }
    }

    return packet;
}

/**
 * Generates an immediate 20-byte Emergency Zero-Power & Waveform Cutoff 0xB0 frame.
 * Sets both Channel A and Channel B strength to 0 (mode 0b11 = ABSOLUTE_SET)
 * and sets waveform intensities to 101 so the internal 100ms buffer is discarded immediately.
 */
export function encodeEmergencyStopB0(seqNo = 1) {
    const safeSeq = clampInt(seqNo, 1, 15, 1);
    const packet = new Uint8Array(20);
    packet[0] = 0xB0;
    packet[1] = ((safeSeq & 0x0F) << 4) | (COYOTE_STRENGTH_MODE.ABSOLUTE_SET << 2) | COYOTE_STRENGTH_MODE.ABSOLUTE_SET;
    packet[2] = 0; // Channel A strength = 0
    packet[3] = 0; // Channel B strength = 0
    for (let k = 0; k < 4; k++) {
        packet[4 + k] = 10;
        packet[8 + k] = COYOTE_INVALID_WAVE_INTENSITY;
        packet[12 + k] = 10;
        packet[16 + k] = COYOTE_INVALID_WAVE_INTENSITY;
    }
    return packet;
}

/**
 * Encodes a 4-slice (100ms) channel waveform into the 16-char uppercase hex string
 * used by the DG-Lab App WebSocket V3/V4 "pulse" protocol.
 */
export function encodeSocketPulseHex(freqArr = [45, 45, 45, 45], intArr = [0, 0, 0, 0]) {
    const bytes = new Uint8Array(8);
    for (let k = 0; k < 4; k++) {
        bytes[k] = clampInt(freqArr[k], 10, 240, 45);
        bytes[4 + k] = clampInt(intArr[k], 0, 100, 0);
    }
    return Array.from(bytes)
        .map(b => b.toString(16).padStart(2, '0').toUpperCase())
        .join('');
}

/**
 * Decodes a 0xB1 strength notification packet received from characteristic 0x150B.
 */
export function decodeB1(rawBytes) {
    if (!rawBytes) return { isB1: false, seqNo: 0, strengthA: 0, strengthB: 0 };
    const u8 = rawBytes instanceof Uint8Array
        ? rawBytes
        : (ArrayBuffer.isView(rawBytes)
            ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
            : new Uint8Array(rawBytes));
    if (u8.length < 4 || u8[0] !== 0xB1) {
        return { isB1: false, seqNo: 0, strengthA: 0, strengthB: 0 };
    }
    return {
        isB1: true,
        seqNo: clampInt(u8[1], 0, 15, 0),
        strengthA: clampInt(u8[2], 0, 200, 0),
        strengthB: clampInt(u8[3], 0, 200, 0)
    };
}

/**
 * Formats a Uint8Array packet as a readable uppercase hex string (for diagnostics/logs).
 */
export function formatPacketHex(u8) {
    if (!u8 || !u8.length) return '';
    return Array.from(u8)
        .map(b => b.toString(16).padStart(2, '0').toUpperCase())
        .join('');
}
