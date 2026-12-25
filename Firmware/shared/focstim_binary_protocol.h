#ifndef FOCSTIM_BINARY_PROTOCOL_H
#define FOCSTIM_BINARY_PROTOCOL_H

#include <cstddef>
#include <cstdint>

/**
 * focstim_binary_protocol.h
 * Single shared source of truth for the FOC-Stim v4.3 Pure Binary UART Protocol
 * (0xA5 68-byte State, 0xA6 8-byte Control, 0xA7 <=48-byte Telemetry) shared
 * between the STM32G473RE scheduler and the ESP32-S3 hybrid bridge firmware.
 */

#ifndef FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED
#define FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED 1

static constexpr uint8_t MULTI_OSC_BINARY_MAGIC  = 0xA5u;
static constexpr uint8_t MULTI_OSC_CONTROL_MAGIC = 0xA6u;
static constexpr uint8_t MULTI_OSC_TELEM_MAGIC   = 0xA7u;

static constexpr uint8_t MULTI_OSC_FLAG_ARMED           = (1u << 0);
static constexpr uint8_t MULTI_OSC_FLAG_FAST_CUT        = (1u << 1);
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_RISE  = (1u << 2);
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_SHAPE = (1u << 3);
static constexpr uint8_t MULTI_OSC_JITTER_PCT_SHIFT     = 4u;
static constexpr uint8_t MULTI_OSC_JITTER_PCT_MASK      = 0xF0u;

enum MultiOscControlCmd : uint8_t {
    MOSC_CMD_NOP                   = 0,
    MOSC_CMD_GET_CAPABILITIES      = 1,
    MOSC_CMD_SIGNAL_START          = 2,  // param_u8 = Stm32OutputMode (6=Summed)
    MOSC_CMD_SIGNAL_STOP           = 3,
    MOSC_CMD_LOCK_VOLUME           = 4,  // param_u8 = lock (0/1)
    MOSC_CMD_ENTER_BOOTLOADER      = 5,
    MOSC_CMD_FW_VERSION            = 6,
    MOSC_CMD_SET_ELECTRODE_CALIB   = 7,  // req_id = 4x int8 pad trims in 0.1 dB; param_u8 = center_red * 1000
    MOSC_CMD_SET_VOLUME            = 8,  // req_id = float bits of target fraction 0..1 (capped by physical knob)
    MOSC_CMD_SET_WIFI_IP           = 9,  // req_id = IPv4 address (a<<24 | b<<16 | c<<8 | d)
    MOSC_CMD_SET_VOICE_SHAPE       = 10, // param_u8 = doublet mask | k code << 3; req_id = floor|gap|tau|area
    MOSC_CMD_SET_LEVEL_CAP         = 11, // req_id = float bits of user power cap (body amps)
    MOSC_CMD_SET_STANDALONE_PROMPT = 12, // param_u8 = remaining seconds (0 = clear "PRESS BTN" prompt)
    MOSC_CMD_SET_FIELD_CONFIG      = 13  // v3: param_u8 b0..6 = ellip 0..100, b7 = hand (0=C->B->A, 1=A->B->C); req_id = 4x pad area (0.25 cm2)
};

enum MultiOscTelemType : uint8_t {
    MOSC_TELEM_ACK_CAPS        = 1, // 16 B
    MOSC_TELEM_CURRENTS        = 2, // 48 B
    MOSC_TELEM_IMPEDANCE       = 3, // 36 B
    MOSC_TELEM_SIGNAL_STATS    = 4, // 20 B
    MOSC_TELEM_SYSTEM_STATS    = 5, // 32 B
    MOSC_TELEM_BATTERY         = 6, // 20 B
    MOSC_TELEM_INPUT_EVENT     = 7, // 12 B
    MOSC_TELEM_DEBUG_TELEPLOT  = 8, // 36 B
    MOSC_TELEM_SENSOR_STREAM   = 9  // 16 B
};

static constexpr uint8_t MOSC_CAP_THREEPHASE    = (1u << 0);
static constexpr uint8_t MOSC_CAP_FOURPHASE     = (1u << 1);
static constexpr uint8_t MOSC_CAP_BATTERY       = (1u << 2);
static constexpr uint8_t MOSC_CAP_DEVICE_VOLUME = (1u << 3);
static constexpr uint8_t MOSC_CAP_LSM6DSOX      = (1u << 4);
static constexpr uint8_t MOSC_CAP_MULTI_OSC     = (1u << 5);
static constexpr uint8_t MOSC_CAP_IS_BOOT_NOTIF = (1u << 6);

#pragma pack(push, 1)
struct MultiOscBinaryVoiceWire {
    float amplitude_amps;
    float carrier_freq_hz;
    float pulse_freq_hz;
    float pulse_width_cycles;
};

struct MultiOscBinaryStatePacket {
    uint8_t                 magic;            // 0xA5
    uint8_t                 flags;            // bit0 = armed, bit1 = fast_cut
    uint8_t                 seq_lo;           // rolling sequence number (0..255)
    uint8_t                 ramp_interval_ms; // 10 ms normal (100 Hz), 5 ms fast_cut
    MultiOscBinaryVoiceWire voices[3];        // 3 * 16 B = 48 B
    float                   steer_2nd_harm;   // 4 B (-0.50 .. +0.50)
    uint8_t                 electrodes[3][4]; // 12 B (0..255 -> 0.0f..1.0f)
};

struct MultiOscBinaryControlPacket {
    uint8_t  magic;      // 0xA6
    uint8_t  cmd;        // MultiOscControlCmd
    uint8_t  param_u8;   // mode / lock / prompt countdown
    uint8_t  flags;      // reserved (0)
    uint32_t req_id;     // request ID or packed payload
};

struct MultiOscBinaryAckCapsPacket {
    uint8_t  magic;       // 0xA7
    uint8_t  type;        // MOSC_TELEM_ACK_CAPS (1)
    uint8_t  orig_cmd;    // MultiOscControlCmd (0 = unsolicited NotificationBoot)
    uint8_t  error_code;  // 0 = OK, 1..5 = focstim_rpc_Errors
    uint32_t req_id;      // Request ID (0 for NotificationBoot)
    uint8_t  cap_flags;   // MOSC_CAP_* bitmask
    uint8_t  fw_major;
    uint8_t  fw_minor;
    uint8_t  fw_revision;
    float    max_amps;    // BODY_CURRENT_MAX
};

struct MultiOscBinaryCurrentsPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_CURRENTS (2)
    uint8_t  sub_type;          // 0
    uint8_t  reserved;          // 0
    float    rms_amps[4];       // 16 B
    float    peak_amps[4];      // 16 B
    float    output_power;      // 4 B
    float    output_power_skin; // 4 B
    float    peak_cmd;          // 4 B
};

struct MultiOscBinaryImpedancePacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_IMPEDANCE (3)
    uint8_t  is_skin;           // 0 = coil output resistance, 1 = high-side skin resistance
    uint8_t  reserved;          // 0
    float    resistance_ohm[4]; // 16 B
    float    reactance_ohm[4];  // 16 B
};

struct MultiOscBinarySignalStatsPacket {
    uint8_t  magic;                   // 0xA7
    uint8_t  type;                    // MOSC_TELEM_SIGNAL_STATS (4)
    uint8_t  sub_type;                // 0
    uint8_t  reserved;                // 0
    float    actual_pulse_frequency;  // 4 B
    float    v_drive;                 // 4 B
    float    transformer_utilization; // 4 B
    float    voltage_utilization;     // 4 B
};

struct MultiOscBinarySystemStatsPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_SYSTEM_STATS (5)
    uint8_t  sub_type;          // 0
    uint8_t  reserved;          // 0
    float    temp_stm32;        // 4 B
    float    v_sys_min;         // 4 B
    float    v_ref;             // 4 B
    float    v_boost_min;       // 4 B
    float    boost_duty_cycle;  // 4 B
    float    v_sys_max;         // 4 B
    float    v_boost_max;       // 4 B
};

struct MultiOscBinaryBatteryPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_BATTERY (6)
    uint8_t  usb5v_present;     // 0 or 1
    uint8_t  reserved;          // 0
    float    voltage;           // 4 B
    float    soc;               // 4 B
    float    charge_rate_watt;  // 4 B
    float    temperature;       // 4 B
};

struct MultiOscBinaryInputEventPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_INPUT_EVENT (7)
    uint8_t  sub_type;          // 0 = DeviceVolume, 1 = ButtonPress
    uint8_t  state_flag;        // locked (0/1) for DeviceVolume; button_state (1=DOWN, 2=UP) for ButtonPress
    float    volume;            // 4 B (used when sub_type == 0)
    uint32_t timestamp_ms;      // 4 B (used when sub_type == 1)
};

struct MultiOscBinaryDebugPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_DEBUG_TELEPLOT (8)
    uint8_t  sub_type;          // 0 = Teleplot (key + value), 1 = DebugString (text in key), 2 = AS5311
    uint8_t  reserved;          // flags for AS5311
    char     key[28];           // 28 B null-terminated teleplot ID or debug string prefix
    float    value;             // 4 B teleplot value
};

struct MultiOscBinarySensorPacket {
    uint8_t  magic;             // 0xA7
    uint8_t  type;              // MOSC_TELEM_SENSOR_STREAM (9)
    uint8_t  sub_type;          // 0 = LSM6DSOX, 1 = Pressure
    uint8_t  reserved;          // 0
    int16_t  imu_axes[6];       // 12 B (acc_x..z, gyr_x..z; or float pressure in first 4 bytes)
};
#pragma pack(pop)

static_assert(sizeof(MultiOscBinaryStatePacket) == 68,       "MultiOscBinaryStatePacket must be 68 bytes");
static_assert(sizeof(MultiOscBinaryControlPacket) == 8,      "MultiOscBinaryControlPacket must be 8 bytes");
static_assert(sizeof(MultiOscBinaryAckCapsPacket) == 16,     "MultiOscBinaryAckCapsPacket must be 16 bytes");
static_assert(sizeof(MultiOscBinaryCurrentsPacket) == 48,    "MultiOscBinaryCurrentsPacket must be 48 bytes");
static_assert(sizeof(MultiOscBinaryImpedancePacket) == 36,   "MultiOscBinaryImpedancePacket must be 36 bytes");
static_assert(sizeof(MultiOscBinarySignalStatsPacket) == 20, "MultiOscBinarySignalStatsPacket must be 20 bytes");
static_assert(sizeof(MultiOscBinarySystemStatsPacket) == 32, "MultiOscBinarySystemStatsPacket must be 32 bytes");
static_assert(sizeof(MultiOscBinaryBatteryPacket) == 20,     "MultiOscBinaryBatteryPacket must be 20 bytes");
static_assert(sizeof(MultiOscBinaryInputEventPacket) == 12,  "MultiOscBinaryInputEventPacket must be 12 bytes");
static_assert(sizeof(MultiOscBinaryDebugPacket) == 36,       "MultiOscBinaryDebugPacket must be 36 bytes");
static_assert(sizeof(MultiOscBinarySensorPacket) == 16,      "MultiOscBinarySensorPacket must be 16 bytes");

#endif // FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED
#endif // FOCSTIM_BINARY_PROTOCOL_H
