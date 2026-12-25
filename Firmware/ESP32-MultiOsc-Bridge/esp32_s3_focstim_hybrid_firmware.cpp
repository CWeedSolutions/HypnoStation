/**
 * esp32_s3_focstim_hybrid_firmware.cpp (v3.2 — Pure Binary Control/State/Telemetry Protocol, V4.3 Schematic Pin Audit & Hardware DFU Control)
 *
 * Review- & Audit-Compliant FOC-Stim V4.3 ESP32-S3-MINI-1-N8 USB/Wi-Fi Co-Processor, 0x72 I2C Slave Responder &
 * 3-Voice Multi-Oscillator Synthesizer / 100 Hz Binary Streamer
 *
 * Key v3.1 Architecture & V4.3 Hardware Audit Highlights:
 *   1. Deterministic 100.0 Hz (10.0 ms / 10,000 us) Real-Time Task & 68-Byte Binary Fast-Path:
 *      - Streams a fixed 68-byte `MultiOscBinaryStatePacket` (`0xA5` magic, ~74 B HDLC frame = 0.80 ms wire time
 *        at 921600 8E1, ~8.0% link load at 100 Hz) decoded by the STM32 in < 3 us with zero Nanopb overhead
 *        and zero per-tick ACK traffic.
 *      - Rounds wait times UP (`(rem_us + 999) / 1000`), advances `next_deadline_us += 10000ULL` drift-free,
 *        and wakes immediately via FreeRTOS notification on Fractionation drops or disarm edges (< 1.5 ms cut latency).
 *   2. FOC-Stim V4.3 Main PCB Schematic Pin Alignment (`U7` ESP32-S3-MINI-1-N8):
 *      - `GPIO33` (`RX`) <- `STM32 PA2` (`TXD0`), `GPIO34` (`TX`) -> `STM32 PA3` (`RXD0`) @ 921600 8E1 runtime / 115200 8E1 DFU.
 *      - `GPIO37` (`SDA`) <-> `STM32 PB9`, `GPIO38` (`SCL`) <-> `STM32 PA15` @ 400 kHz I2C slave `0x72`.
 *      - `GPIO11` (`ESP32Debug`) -> `R26` (`1 kOhm`) -> `LED2` (`KT-0603R` red status LED). Never touches `GPIO38` (`RGB_BUILTIN`
 *        on DevKitC-1, which is `I2C SCL` on the FOC-Stim V4.3 PCB!).
 *      - `GPIO35` (`BOOT0`), `GPIO36` (`NRST`), `GPIO41` (`STM32SLEEP`), and `GPIO42` (`BatPGOOD`) initialized as high-Z `INPUT`.
 *   3. First-Time & Subsequent STM32 Flashing Support (`stm32dfu`, `stm32reset`, and Auto-DFU Bridge Detection):
 *      - `enterStm32HardwareBootloader()` drives `GPIO35` (`BOOT0`) HIGH (charging `C35 = 100 nF`), pulses `GPIO36` (`NRST`) LOW
 *        for 5 ms, holds `BOOT0` HIGH for 25 ms while `NRST` (`C26 = 100 nF`) rises so even a brand-new blank STM32G473RCT6
 *        reliably enters the AN3155 USART2 ROM bootloader, then actively discharges `C35` and switches `Stm32Serial` to 115200 8E1.
 *      - Automatically detects `RequestDebugEnterBootloader` (field 1001) or raw AN3155 `0x7F` auto-baud sync in `BRIDGE` mode.
 */

#include <cstdint>
#include <cstddef>
#include <cmath>
#include <cstring>
#include <cstdio>
#include <cstdlib>
#include <cctype>
#include <atomic>
#include <algorithm>

#if defined(__has_include)
  #if __has_include("../shared/focstim_binary_protocol.h")
    #include "../shared/focstim_binary_protocol.h"
  #endif
#endif

#ifndef BENCH_TEST_MODE
#define BENCH_TEST_MODE 0
#endif

namespace focstim_hybrid {

constexpr float kPi        = 3.14159265358979323846f;
constexpr float kTwoPi     = 6.28318530717958647692f;
constexpr float kDegToRad  = kPi / 180.0f;
constexpr float kSqrt2     = 1.41421356237f;
constexpr float kPhi       = 1.61803398875f;

// v3.1 Custom-Only Binary Fast-Path Architecture:
//   - 100.0 Hz (10.0 ms / 10,000 us) drift-free real-time synthesis & streaming loop (4x faster than v2.x 25 Hz)
//   - 921600 8E1 inter-processor UART (8x faster than 115200 8E1)
//   - 68 B MultiOscBinaryStatePacket (0xA5 magic, ~74 B HDLC frame = 0.80 ms wire time, < 3 us STM32 O(1) decode, zero per-tick ACKs)
constexpr float    kStreamHz             = 100.0f;
constexpr float    kStreamDtSec          = 1.0f / kStreamHz;
constexpr uint32_t kStreamDtMs           = 10;
constexpr uint64_t kStreamPeriodUs       = 10000ULL;
constexpr uint32_t kFastCutIntervalMs    = 5;
constexpr uint32_t kDefaultTelemPeriodMs = 100;

constexpr size_t   kMaxHdlcPayload = 320;
constexpr size_t   kMaxBatchAxes   = 32;

#ifdef FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED
using ::MULTI_OSC_BINARY_MAGIC;
using ::MULTI_OSC_CONTROL_MAGIC;
using ::MULTI_OSC_TELEM_MAGIC;
using ::MULTI_OSC_FLAG_ARMED;
using ::MULTI_OSC_FLAG_FAST_CUT;
using ::MULTI_OSC_FLAG_HAS_VOICE_RISE;
using ::MULTI_OSC_FLAG_HAS_VOICE_SHAPE;
using ::MULTI_OSC_JITTER_PCT_SHIFT;
using ::MULTI_OSC_JITTER_PCT_MASK;
using ::MultiOscControlCmd;
using ::MOSC_CMD_NOP;
using ::MOSC_CMD_GET_CAPABILITIES;
using ::MOSC_CMD_SIGNAL_START;
using ::MOSC_CMD_SIGNAL_STOP;
using ::MOSC_CMD_LOCK_VOLUME;
using ::MOSC_CMD_ENTER_BOOTLOADER;
using ::MOSC_CMD_FW_VERSION;
using ::MOSC_CMD_SET_ELECTRODE_CALIB;
using ::MOSC_CMD_SET_VOLUME;
using ::MOSC_CMD_SET_WIFI_IP;
using ::MOSC_CMD_SET_VOICE_SHAPE;
using ::MOSC_CMD_SET_LEVEL_CAP;
using ::MOSC_CMD_SET_STANDALONE_PROMPT;
using ::MOSC_CMD_SET_FIELD_CONFIG;
using ::MultiOscTelemType;
using ::MOSC_TELEM_ACK_CAPS;
using ::MOSC_TELEM_CURRENTS;
using ::MOSC_TELEM_IMPEDANCE;
using ::MOSC_TELEM_SIGNAL_STATS;
using ::MOSC_TELEM_SYSTEM_STATS;
using ::MOSC_TELEM_BATTERY;
using ::MOSC_TELEM_INPUT_EVENT;
using ::MOSC_TELEM_DEBUG_TELEPLOT;
using ::MOSC_TELEM_SENSOR_STREAM;
using ::MOSC_CAP_THREEPHASE;
using ::MOSC_CAP_FOURPHASE;
using ::MOSC_CAP_BATTERY;
using ::MOSC_CAP_DEVICE_VOLUME;
using ::MOSC_CAP_LSM6DSOX;
using ::MOSC_CAP_MULTI_OSC;
using ::MOSC_CAP_IS_BOOT_NOTIF;
using ::MultiOscBinaryVoiceWire;
using ::MultiOscBinaryStatePacket;
using ::MultiOscBinaryControlPacket;
using ::MultiOscBinaryAckCapsPacket;
using ::MultiOscBinaryCurrentsPacket;
using ::MultiOscBinaryImpedancePacket;
using ::MultiOscBinarySignalStatsPacket;
using ::MultiOscBinarySystemStatsPacket;
using ::MultiOscBinaryBatteryPacket;
using ::MultiOscBinaryInputEventPacket;
using ::MultiOscBinaryDebugPacket;
using ::MultiOscBinarySensorPacket;
#else
#define FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED 1
static constexpr uint8_t MULTI_OSC_BINARY_MAGIC  = 0xA5u;
static constexpr uint8_t MULTI_OSC_CONTROL_MAGIC = 0xA6u;
static constexpr uint8_t MULTI_OSC_TELEM_MAGIC   = 0xA7u;

static constexpr uint8_t MULTI_OSC_FLAG_ARMED          = (1u << 0);
static constexpr uint8_t MULTI_OSC_FLAG_FAST_CUT       = (1u << 1);
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_RISE = (1u << 2);
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_SHAPE = (1u << 3);   // v4 engine 2 per-voice shape codes
static constexpr uint8_t MULTI_OSC_JITTER_PCT_SHIFT    = 4u;
static constexpr uint8_t MULTI_OSC_JITTER_PCT_MASK     = 0xF0u;

enum MultiOscControlCmd : uint8_t {
    MOSC_CMD_NOP                 = 0,
    MOSC_CMD_GET_CAPABILITIES    = 1,
    MOSC_CMD_SIGNAL_START        = 2, // param_u8 = Stm32OutputMode (6=Summed; 5=Interleaved removed in v4)
    MOSC_CMD_SIGNAL_STOP         = 3,
    MOSC_CMD_LOCK_VOLUME         = 4, // param_u8 = lock (0/1)
    MOSC_CMD_ENTER_BOOTLOADER    = 5,
    MOSC_CMD_FW_VERSION          = 6,
    MOSC_CMD_SET_ELECTRODE_CALIB = 7,
    MOSC_CMD_SET_VOLUME          = 8,  // v4: req_id = float bits of knob/target fraction 0..1 (host -> knob sync)
    MOSC_CMD_SET_WIFI_IP         = 9,  // v4: req_id = IPv4 (a<<24|b<<16|c<<8|d) for the STM32 display
    MOSC_CMD_SET_VOICE_SHAPE     = 10, // v4: param_u8 = doublet mask | k code << 3, req_id = floor % | gap << 8 | tau/5us << 16 | area/0.25cm2 << 24
    MOSC_CMD_SET_LEVEL_CAP       = 11, // v4 engine 2: req_id = float bits of the user's power cap (body amps)
    MOSC_CMD_SET_STANDALONE_PROMPT = 12,
    MOSC_CMD_SET_FIELD_CONFIG    = 13  // v3: param_u8 = ellip 0..100 | hand<<7; req_id = 4x pad area (0.25 cm2)
};

enum MultiOscTelemType : uint8_t {
    MOSC_TELEM_ACK_CAPS        = 1, // 16 B: RPC Response or Boot Notification (orig_cmd=0)
    MOSC_TELEM_CURRENTS        = 2, // 48 B: NotificationCurrents
    MOSC_TELEM_IMPEDANCE       = 3, // 36 B: NotificationOutputResistance (is_skin=0) or NotificationSkinResistance (is_skin=1)
    MOSC_TELEM_SIGNAL_STATS    = 4, // 20 B: NotificationSignalStats
    MOSC_TELEM_SYSTEM_STATS    = 5, // 32 B: NotificationSystemStats
    MOSC_TELEM_BATTERY         = 6, // 20 B: NotificationBattery
    MOSC_TELEM_INPUT_EVENT     = 7, // 12 B: NotificationDeviceVolume (sub_type=0) or NotificationButtonPress (sub_type=1)
    MOSC_TELEM_DEBUG_TELEPLOT  = 8, // 36 B: NotificationDebugTeleplot (sub_type=0), DebugString (sub_type=1), AS5311 (sub_type=2)
    MOSC_TELEM_SENSOR_STREAM   = 9  // 16 B: NotificationLSM6DSOX (sub_type=0) or NotificationPressure (sub_type=1)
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
    float                   steer_2nd_harm;   // 4 B (-0.35 .. +0.35)
    uint8_t                 electrodes[3][4]; // 12 B (0..255 -> 0.0f..1.0f)
};

struct MultiOscBinaryControlPacket {
    uint8_t  magic;      // 0xA6
    uint8_t  cmd;        // MultiOscControlCmd
    uint8_t  param_u8;   // mode (5/6) or lock (0/1)
    uint8_t  flags;      // reserved (0)
    uint32_t req_id;     // request ID for ACK correlation
};

struct MultiOscBinaryAckCapsPacket {
    uint8_t  magic;       // 0xA7
    uint8_t  type;        // MOSC_TELEM_ACK_CAPS (1)
    uint8_t  orig_cmd;    // MultiOscControlCmd (0 = unsolicited NotificationBoot)
    uint8_t  error_code;  // 0 = OK, 1..5 = Stm32RpcError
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
#endif

constexpr float    kFirmwareHardCeiling0_200     = 200.0f;  // v4: full 0..200 scale (200 = Max Cal, <= 200 mA STM32/stock limit)
constexpr float    kMinPulseRiseCycles           = 1.25f;   // v4: sharp-attack floor (STM32 MULTI_OSC_MIN_PULSE_RISE_CYCLES)
constexpr float    kSlewReferenceUnits           = 80.0f;   // per-voice slew reference (keeps v3.x ramp speed)
constexpr float    kDefaultMax200BodyCurrentAmps = 0.100f;
constexpr float    kFirmwareMaxBodyCurrentAmps   = 0.200f;  // v4: = STM32 BODY_CURRENT_MAX (stock FOC-Stim V4 hardware limit; OCP sized for it)
constexpr uint32_t kDefaultStandaloneMaxMs       = 15UL * 60UL * 1000UL;
constexpr float    kMaxSteerSlewPerSec           = 1.75f;
constexpr const char* kFirmwareVersion           = "3.2.0-s3";
constexpr size_t   kUartTxRingBufferBytes        = 0;    // v2.8 Issue #5: Use 128 B hardware FIFO only (<18 ms wire cut latency)
constexpr uint32_t kStm32PlayStateTimeoutMs      = 3000; // v2.8 Issue #6: 3.0 s timeout paired with 250 ms STM32 heartbeat
constexpr uint32_t kStm32HardHangTimeoutMs       = 800;  // V4.3 Protection #4: Pulse GPIO36 (NRST) LOW if STM32 goes silent >=800 ms while playing
constexpr uint32_t kStm32StopAckTimeoutMs        = 500;  // V4.3 Protection #4: Pulse GPIO36 (NRST) LOW if RequestSignalStop is unacknowledged >=500 ms
constexpr float    kDefaultBodyCurrentZeroAmps   = 0.002f;
constexpr float    kDefaultBodyCurrentMaxAmps    = 0.100f;
constexpr uint8_t  kI2cProtocolVersion           = 0x2A;

enum FocstimEsp32I2cRegs : uint8_t {
    FOCSTIM_ESP32_I2C_ADDRESS            = 0x72,
    // Native STM32 V4 I2C subAddresses (FOC-Stim-master/src/esp32.h):
    FOCSTIM_ESP32_CMD_STM32_FWVERSION      = 0x01,
    FOCSTIM_ESP32_CMD_STM32_IP             = 0x02,
    FOCSTIM_ESP32_CMD_STM32_WIFI_SSID      = 0x03,
    FOCSTIM_ESP32_CMD_STM32_WIFI_PASSWORD  = 0x04,
    FOCSTIM_ESP32_CMD_STM32_WIFI_RECONNECT = 0x05,
    // Legacy register-offset map retained for backward compatibility:
    FOCSTIM_ESP32_REG_FIRMWARE_VERSION   = 0x00,
    FOCSTIM_ESP32_REG_WIFI_STATUS        = 0x01,
    FOCSTIM_ESP32_REG_LOCAL_IP           = 0x04,
    FOCSTIM_ESP32_REG_CONTROL_CMD        = 0x10,
    FOCSTIM_ESP32_REG_WIFI_SSID          = 0x20,
    FOCSTIM_ESP32_REG_WIFI_PASSWORD      = 0x40,
    FOCSTIM_ESP32_CMD_WIFI_RECONNECT     = 0x01,
    FOCSTIM_ESP32_CMD_WIFI_DISCONNECT    = 0x02
};

enum class CommandOrigin : uint8_t {
    USB_SERIAL  = 0,
    TCP_NETWORK = 1
};

enum OperatingMode : uint8_t {
    OPERATING_BRIDGE_PASSTHROUGH = 0,
    OPERATING_MULTI_OSC_STREAMER = 1
};

enum SynthesisSourceMode : uint8_t {
    SYNTH_SOURCE_PAIRED_MACRO         = 0,
    SYNTH_SOURCE_PAIRED_DIRECT_VOICES = 1,
    SYNTH_SOURCE_STANDALONE_INTERNAL  = 2
};

enum ElectrodeTopology : uint8_t {
    TOPOLOGY_UNSPECIFIED      = 0,
    TOPOLOGY_2P_BIPOLAR       = 1,
    TOPOLOGY_3P_STAR          = 2,
    TOPOLOGY_4P_TETRA         = 3,
    TOPOLOGY_2X2_DUAL_BIPOLAR = 4
};

// v3: Six purpose-built 3P spatial routing modes for {A Glans, B Scrotum, C Perineum}
// (legacy enum names kept as aliases for backward compatibility).
enum SpatialRoutingMode : uint8_t {
    SPATIAL_ROOT_TO_TIP_WAVE            = 0, // 1. C -> B -> A ascending breath/surge wave
    SPATIAL_PELVIC_VORTEX               = 1, // 2. C -> B -> A -> C triangle orbit + breathing 120 deg center swirl
    SPATIAL_OCULAR_PENDULUM_TIP         = 2, // 3. Bilateral pacer across C <-> B + breath/arousal tip pull toward A
    SPATIAL_SPLIT_ZONE_PING_PONG        = 3, // 4. Anchor on C+B, interleaved gap-fills at full Q0 onto Glans A
    SPATIAL_CRADLE_TO_CROWN_BLOOM       = 4, // 5. Rotating 120 deg B+C cradle (e=1) blooming into focal crest on A (e=0)
    SPATIAL_BALANCED_TRIANGLE_EMBRACE   = 5, // 6. Continuous 120 deg rotating field (e=0.85) evenly matched across A/B/C
    SPATIAL_MODE_COUNT                  = 6,
    // Legacy v2 aliases
    SPATIAL_COMPLEMENTARY_SPLIT         = 3,
    SPATIAL_ANTIPHASE_RESPIRATORY_WAVE  = 0,
    SPATIAL_BILATERAL_OCULAR_PENDULUM   = 2,
    SPATIAL_DUAL_ZONE_LST_CLIMAX_TRIAD  = 3,
    SPATIAL_SYNCHRONIZED_ZONE_MIRROR    = 5
};

enum ClimaxProfileId : uint8_t {
    CLIMAX_PROFILE_PHASIC_EXPULSION     = 0, // 1. Classic: Theta-Burst -> Pulsed Wind-Up -> CIT + 13-Surge Bohlen
    CLIMAX_PROFILE_ROLLING_MULTI_SUMMIT = 1, // 2. Wave: Krause Tide -> Theta-Burst -> 20s Crests <-> 12s B+C Valleys
    CLIMAX_PROFILE_REFLEX_OVERDRIVE     = 2, // 3. Hands-Free: Sacral -> Pulsed Wind-Up -> 95-105/s A + 2s dips / 18s
    CLIMAX_PROFILE_AUTONOMOUS_EDGE_SURF = 3, // 4. Infinite Loop: Wind-Up (to 85%) <-> 25s 20/s C+B Edge until Summit
    CLIMAX_PROFILE_COUNT                = 4
};

enum ClimaxStage : uint8_t {
    CLIMAX_STAGE_0_PLATEAU           = 0,
    CLIMAX_STAGE_0_NONE              = 0,
    CLIMAX_STAGE_1_SPINAL_WINDUP     = 1,
    CLIMAX_STAGE_2_LST_SUMMIT        = 2,
    CLIMAX_STAGE_3_AFTERGLOW_LANDING = 3
};

enum Stm32OutputMode : uint8_t {
    STM32_OUTPUT_UNKNOWN                         = 0,
    STM32_OUTPUT_THREEPHASE                      = 2,
    STM32_OUTPUT_FOURPHASE                       = 3,
    STM32_OUTPUT_FOURPHASE_INDIVIDUAL_ELECTRODES = 4,
    STM32_OUTPUT_MULTI_OSC_INTERLEAVED           = 5,
    STM32_OUTPUT_MULTI_OSC_SUMMED                = 6
};

enum Stm32AxisType : uint8_t {
    AXIS_UNKNOWN                           = 0,
    AXIS_POSITION_ALPHA                    = 1,
    AXIS_POSITION_BETA                     = 2,
    AXIS_POSITION_GAMMA                    = 3,
    AXIS_WAVEFORM_AMPLITUDE_AMPS           = 11,
    AXIS_CARRIER_FREQUENCY_HZ              = 20,
    AXIS_PULSE_WIDTH_IN_CYCLES             = 21,
    AXIS_PULSE_RISE_TIME_CYCLES            = 22,
    AXIS_PULSE_FREQUENCY_HZ                = 23,
    AXIS_PULSE_INTERVAL_RANDOM_PERCENT     = 24,
    AXIS_CALIBRATION_3_CENTER              = 30,
    AXIS_CALIBRATION_3_UP                  = 31,
    AXIS_CALIBRATION_3_LEFT                = 32,
    AXIS_CALIBRATION_4_CENTER              = 40,
    AXIS_CALIBRATION_4_A                   = 41,
    AXIS_CALIBRATION_4_B                   = 42,
    AXIS_CALIBRATION_4_C                   = 43,
    AXIS_CALIBRATION_4_D                   = 44,
    AXIS_CALIBRATION_4_REDUCTION_IN_CENTER = 45,
    AXIS_ELECTRODE_1_POWER                 = 50,
    AXIS_ELECTRODE_2_POWER                 = 51,
    AXIS_ELECTRODE_3_POWER                 = 52,
    AXIS_ELECTRODE_4_POWER                 = 53,

    AXIS_VOICE0_AMPLITUDE                  = 100,
    AXIS_VOICE0_CARRIER_FREQ               = 101,
    AXIS_VOICE0_PULSE_FREQ                 = 102,
    AXIS_VOICE0_PULSE_WIDTH                = 103,
    AXIS_VOICE0_PULSE_RISE                 = 104,
    AXIS_VOICE0_ELECTRODE_A                = 105,
    AXIS_VOICE0_ELECTRODE_B                = 106,
    AXIS_VOICE0_ELECTRODE_C                = 107,
    AXIS_VOICE0_ELECTRODE_D                = 108,

    AXIS_VOICE1_AMPLITUDE                  = 110,
    AXIS_VOICE1_CARRIER_FREQ               = 111,
    AXIS_VOICE1_PULSE_FREQ                 = 112,
    AXIS_VOICE1_PULSE_WIDTH                = 113,
    AXIS_VOICE1_PULSE_RISE                 = 114,
    AXIS_VOICE1_ELECTRODE_A                = 115,
    AXIS_VOICE1_ELECTRODE_B                = 116,
    AXIS_VOICE1_ELECTRODE_C                = 117,
    AXIS_VOICE1_ELECTRODE_D                = 118,

    AXIS_VOICE2_AMPLITUDE                  = 120,
    AXIS_VOICE2_CARRIER_FREQ               = 121,
    AXIS_VOICE2_PULSE_FREQ                 = 122,
    AXIS_VOICE2_PULSE_WIDTH                = 123,
    AXIS_VOICE2_PULSE_RISE                 = 124,
    AXIS_VOICE2_ELECTRODE_A                = 125,
    AXIS_VOICE2_ELECTRODE_B                = 126,
    AXIS_VOICE2_ELECTRODE_C                = 127,
    AXIS_VOICE2_ELECTRODE_D                = 128,

    AXIS_VOICE_STEER_2ND_HARMONIC_RATIO    = 130,
    AXIS_MULTI_OSC_STEER_2ND_HARM          = 130
};

enum Stm32RpcError : uint8_t {
    STM32_ERR_NONE                 = 0,
    STM32_ERR_OUTPUT_NOT_SUPPORTED = 1,
    STM32_ERR_UNKNOWN_REQUEST      = 2,
    STM32_ERR_POWER_NOT_PRESENT    = 3,
    STM32_ERR_ALREADY_PLAYING      = 4,
    STM32_ERR_INVALID_AXIS_VALUE   = 5
};

// v3: 15 distinct modes organized under 5 functional categories
enum ReceptorModeId : uint8_t {
    // Category 1: Sensual & Biomimetic Touch
    MODE_KRAUSE_HARMONIC_TIDE          = 0,
    MODE_TRKB_RET_BIOMIMETIC_PSTH      = 1,
    MODE_MEISSNER_RA1_FLUTTER          = 2,
    MODE_PHANTOM_CARESS_SALTATION      = 3,
    MODE_THREE_PHASE_DEEP_VORTEX       = 4,
    // Category 2: Hypnotic & Parasympathetic Trance
    MODE_ISOCHRONIC_PACKET_LOCK        = 5,
    MODE_EXHALE_PARASYMPATHETIC_VELVET = 6,
    MODE_FRACTAL_OCEAN_DRIFT           = 7,
    // Category 3: Edging, Denial & Dopaminergic Tease
    MODE_AROUSAL_GATEKEEPER_TEASE      = 8,
    MODE_ROOT_HOLD_TIP_SHIMMER         = 9,
    // Category 4: Spinal & Pelvic Floor Reflex
    MODE_SACRAL_REFLEX_DRIVER          = 10,
    MODE_BULBOCAVERNOSUS_THROB         = 11,
    MODE_THETA_BURST_SPINAL_WINDUP     = 12,
    // Category 5: Climax Escalation & Summit
    MODE_PULSED_TRI_ZONE_WINDUP        = 13,
    MODE_SYSTOLIC_EXPULSION_WAVE       = 14,
    MODE_COUNT                         = 15,
    // Legacy v2 enum aliases for backward compatibility
    MODE_DUAL_AFFERENT_WEAVE           = 5,
    MODE_STOCHASTIC_ANTI_HABITUATION   = 7,
    MODE_L6_DGC_EXCITATORY_WEAVE       = 10,
    MODE_PUDENDAL_DGN_REFLEX_WAVE      = 10,
    MODE_PUDENDAL_HYPOGASTRIC_ARC      = 10,
    MODE_HYPOGASTRIC_SYMPATHETIC_THROB = 11,
    MODE_L3_LST_TRI_BAND_CLIMAX_DRIVE  = 13,
    MODE_PUDENDAL_KRAUSE_CLIMAX_BURST  = 14
};

constexpr uint32_t FLAG_ARMED                   = (1u << 0);
constexpr uint32_t FLAG_DROP_CUT                = (1u << 1);
constexpr uint32_t FLAG_FRACTIONATION_DROP      = (1u << 1);
constexpr uint32_t FLAG_STUTTER_TICK            = (1u << 2);
constexpr uint32_t FLAG_CLIMAX_SURGE            = (1u << 3);
constexpr uint32_t FLAG_FAST_SLEW_RECOVER       = (1u << 4);
constexpr uint32_t FLAG_DISARM_CLEAN            = (1u << 5);
constexpr uint32_t FLAG_AUDIO_TRANSIENT_ACCENT  = (1u << 6);
constexpr uint32_t FLAG_DIRECT_VOICE_OVERRIDE   = (1u << 7);

inline float sanitizeFiniteFloat(float v, float fallback, bool* out_had_nonfinite = nullptr) {
    if (!std::isfinite(v)) {
        if (out_had_nonfinite != nullptr) *out_had_nonfinite = true;
        return fallback;
    }
    return v;
}

inline float safeClampFloat(float v, float lo, float hi, float fallback = 0.0f, bool* out_had_nonfinite = nullptr) {
    if (!std::isfinite(v)) {
        if (out_had_nonfinite != nullptr) *out_had_nonfinite = true;
        return std::clamp(fallback, lo, hi);
    }
    return std::clamp(v, lo, hi);
}

struct ResolvedVoiceTargets {
    float amplitude_norm;
    float carrier_freq_hz;
    float pulse_freq_hz;
    float pulse_width_cycles;
    float pulse_rise_cycles;
    float electrodes[4];
    float iso_scale_applied;
    // v4 engine 2
    float    amplitude_amps;      // absolute body amps after Q0 -> current conversion
    float    pulse_fall_cycles;   // 0 = symmetric
    uint16_t shape_pf;            // packed shape code for the pulse_freq mantissa (STM32 MultiOscVoiceShape)
    uint16_t shape_cf;            // packed shape code for the carrier mantissa
};

struct ResolvedMultiOscTargets {
    uint32_t             seq_no;
    SynthesisSourceMode  synth_source;
    ElectrodeTopology    topology;
    SpatialRoutingMode   spatial_mode;
    Stm32OutputMode      stm32_mode;
    ClimaxStage          climax_stage;
    bool                 armed;
    bool                 fast_cut_active;
    bool                 in_inhale_peak_crest;
    bool                 in_exhale_off_flare;
    bool                 in_refractory_dip;
    bool                 in_afterglow_valley;
    float                master_body_current_amps;
    float                hard_ceiling_amps;
    float                steer_2nd_harm_ratio;
    float                breath_period_s;
    uint32_t             ramp_interval_ms;
    uint8_t              interval_random_pct;
    uint8_t              doublet_mask;        // v4: voices (bit0..2) that fire a phase-locked doublet (STM32 cmd 10)
    bool                 engine2;             // v4: research-based engine (shape codes in the frame, Q0 levels)
    float                tau_s;               // chronaxie used for Q0 conversion (0 = plain mA, engine 1)
    float                area_cm2;            // smallest electrode area (STM32 charge / rms limits)
    float                pad_area_cm2[4];     // v3: site-specific effective areas (A Glans=10, B Scrotum=18, C Perineum=22, D=18)
    float                shannon_k;
    float                carrier_ellipticity; // v3: 3P Clarke carrier ellipticity e in [0, 1]
    bool                 carrier_hand_abc;    // v3: false = C->B->A ascending, true = A->B->C descending
    uint8_t              peel_state[4];       // v3: 0=OK, 1=Moderate Peel (+25..60% dZ), 2=Severe Detach (>+80% dZ)
    float                peel_gain[4];        // v3: per-pad current-density derating factor (0..1)
    float                wetting_boost_hz;    // v3: hydrogel wetting-in carrier comfort boost (0..150 Hz)
    float                q_level_uc;          // engine 2 telemetry: output level / cap in Q0 (uC)
    float                q_cap_uc;
    uint8_t              v2_class;            // 0 texture, 1 reflex, 2 climax
    bool                 breather_active;
    int8_t               contraction_k;       // -1 = no contraction series running, 0..12 = surge index, 13 = series finished (tail)
    float                e2_ref_power_0_200;  // engine 2: gatekeeper live level the per-voice currents were computed for
    uint8_t              pulse_floor_pct;     // v4: per-pulse floor, % of the commanded level (0 = off)
    float                combined_duty_cycle;
    float                rate_delivery_ratio;
    float                voice_rate_delivery_ratio[3];
    ResolvedVoiceTargets voices[3];
};

struct HypnoMacroStateFrame {
    uint32_t seq_no                        = 0;
    uint8_t  receptor_mode_id              = 0;
    uint8_t  topology                      = 1;
    uint8_t  stm32_output_mode             = 6;
    bool     armed                         = false;
    float    target_power_0_200            = 0.0f;
    float    user_ceiling_0_200            = 80.0f;
    float    upward_slew_per_sec           = 4.0f;
    float    breath_wave                   = 0.0f;
    float    breath_slope_dadt             = 0.0f;
    float    spatial_pan                   = 0.0f;
    float    climax_boost_pct              = 0.0f;
    uint32_t event_flags                   = 0;
    uint16_t stutter_event_seq             = 0;
    uint16_t drop_event_seq                = 0;

    uint8_t  spatial_mode_id               = SPATIAL_COMPLEMENTARY_SPLIT;
    uint8_t  climax_stage                  = CLIMAX_STAGE_0_PLATEAU;
    float    climax_stage_progress_0_1     = 1.0f;
    float    baroreflex_offset_deg         = 0.0f;
    float    fractionation_floor_pct       = 0.0f;
    float    audio_rms_0_1                 = 0.0f;
    float    audio_couple_depth            = 0.0f;
    float    isochronic_phase_mod          = 0.0f;
    float    isochronic_couple_depth       = 0.0f;
    uint8_t  relief_every_n_breaths        = 3;
    uint8_t  afterglow_every_m_breaths     = 6;
    bool     anti_habituation_events_en    = true;
    float    stage3_landing_pct            = 88.0f;  // Stage 3 landing target, % of pre-climax baseline (host-settable, 50..100)
    float    breath_period_s               = 0.0f;   // Host breath cycle period (s); 0 = unknown -> estimated from breath_wave
    float    spatial_pan_x                 = 0.0f;   // 2-D spatial pan (3P/4P): +x = right, +y = anterior; |p| = focus depth
    float    spatial_pan_y                 = 0.0f;
    float    texture_0_1                   = 0.0f;   // 0 = Crisp (original voice design) .. 1 = Full (deeper / longer / sharper)
    bool     breath_enabled                = true;   // host `breath_en`: false = no respiratory coupling (static mid-breath)
    bool     crest_enabled                 = true;   // host `crest_en`: inhale crest + Mode 2 OFF flare
    bool     jitter_enabled                = true;   // host `jitter_en`: stochastic drift (OU) + pulse-interval jitter
    float    character_0_1                 = 0.0f;   // host `character`: 0 = Layered (multi-voice) .. 1 = Buzz (one dominant train)
    float    pulse_floor_0_1               = 0.0f;   // host `pulse_floor`: 0 = off .. 0.9 (firing voice >= floor x level)
    // v4 engine 2 (Ideal Output Specification v2)
    uint8_t  engine                        = 2;      // host `engine`: 1 = v1 multi-voice design, 2 = research-based engine
    float    tau_us                        = 355.0f; // host `tau_us`: chronaxie (50..600 us; A-beta genital fibers often 60..150 us)
    float    tau_pad_us[3]                 = {0.0f, 0.0f, 0.0f}; // host `tau_p`: optional per-pad chronaxie [A, B, C] (us, 0 = use tau_us)
    float    q_det_uc                      = 0.0f;   // host `q_det` / `q_comf` / `q_max`: calibrated anchors (uC, 0 = not set)
    float    q_comf_uc                     = 0.0f;
    float    q_max_uc                      = 0.0f;
    float    elec_area_cm2                 = 10.0f;  // host `elec_cm2`: smallest electrode area (10 cm2 wrapped Glans default)
    float    elec_spacing_cm               = 10.0f;  // host `elec_cm`: electrode spacing (motion speed)
    float    motion_cm_s                   = 3.0f;   // host `move_cms`: sweep speed 1..10 cm/s
    float    shannon_k                     = 1.55f;  // host `shannon_k`: v3.3 comfort-safe charge criterion k (1.55 default, 0.94..2.0)
    // v3: 3P Sagittal-Chain {Glans A, Scrotum B, Perineum C} calibration, field physics, climax profile & peel guard
    uint8_t  climax_profile                = CLIMAX_PROFILE_PHASIC_EXPULSION; // host `cx_prof`: 0..3
    float    carrier_ellipticity           = -1.0f;  // host `ellip`: <0 = mode/spatial auto, else 0..1
    int8_t   carrier_hand_override         = -1;     // host `hand`: -1=auto, 0=C->B->A, 1=A->B->C
    float    center_balance                = 0.08f;  // host `c_bal`: 3P Neutral-Center Trim (0.001..0.25, empirical 3P default 0.08)
    float    scrotum_b_cap                 = 0.45f;  // host `b_cap`: Scrotum B max relative weight ("B-Guard", 0.15..1.00, default 0.45)
    bool     tip_lock_en                   = false;  // host `tip_lock`: 1 = lock focus onto Glans A + Perineum C return
    float    pad_area_cm2[4]               = {10.0f, 18.0f, 22.0f, 18.0f}; // host `pad_cm2`: [A Glans, B Scrotum, C Perineum, D]
    float    q_det_pad_uc[3]               = {0.0f, 0.0f, 0.0f}; // host `q_det_p`: per-pad Just Detectable anchors (uC)
    float    q_max_pad_uc[3]               = {0.0f, 0.0f, 0.0f}; // host `q_max_p3`: per-pad Max Pleasurable anchors (uC)
    bool     peel_guard_en                 = false;  // host `peel_en` (opt-in, default off): curved-pad peel sting guard + wetting compensation
    bool     adapt_comp                    = false;  // host `adapt_comp`: slow adaptation compensation
    uint8_t  m8_variant                    = 0;      // host `m8v`: Mode 8 0 = smooth, 1 = doublet flutter, 2 = 20/s triplets
    uint16_t contraction_seq               = 0;      // host `cx_seq`: increments to start a Mode 12 contraction series
    float    test_hz                       = 0.0f;   // host `test_hz` / `test_ma`: calibration test tone (0 = off)
    float    test_ma                       = 0.0f;
    float    crossfade_s                   = 1.8f;   // host `xf_s`: pattern crossfade duration on the device (0 = instant)
    float    q_comf_pos_0_200              = 75.0f;  // host `q_comf_p` / `q_max_p`: where Q_comf / Q_max sit on the 0..200 level
    float    q_max_pos_0_200               = 150.0f; //   scale (0+ = detectable, 75 = comfortable, 150 = calibrated max, 200 = absolute max)
    float    test_pps                      = 50.0f;  // host `test_pps`: calibration test tone burst rate
    uint8_t  test_pad                      = 0;      // host `test_pad`: 0=all, 1=A, 2=B, 3=C, 4=AB, 5=BC, 6=AC, 7=3P Center
    uint16_t test_refresh_seq              = 0;      // bumped whenever a frame carries test_hz / test_ma (10 s tone timeout)
    // Isochronic phase lock: the host reads the audio pulse LFO and sends its rate and phase; the device regenerates
    // the modulator at the 100 Hz tick (no host-frame-rate staircase / aliasing) and tracks the host phase.
    float    iso_hz                        = 0.0f;   // host `iso_hz`: audio pulse rate (0 = no phase reference -> legacy iso_mod)
    float    iso_phase_0_1                 = 0.0f;   // host `iso_ph`: pulse phase 0..1 (sin(2 pi ph) = +1 is the loudest point)
    uint16_t iso_phase_seq                 = 0;      // bumped whenever a frame carries iso_ph
    // Rule 7 rests on the measured adaptation time scale (30-200 s time constants)
    float    rest_hold_s                   = 30.0f;  // host `rest_s`: breather hold length (0 = off, 4..90 s)
    float    rest_every_s                  = 150.0f; // host `rest_every_s`: mean time between rests / site-rotation period (60..600 s)
    // Effects-engine events with their own tactile signature (engine 2)
    uint16_t beat_event_seq                = 0;      // host `beat_seq`: heartbeat / pendulum loop beat or audio transient (short thump)
    uint16_t flash_event_seq               = 0;      // host `flash_seq`: subliminal flash (brief, light accent)
    uint16_t ev_pack                       = 0;      // host `ev`: event accent strengths in % (0 = off): stutter + 26 x beat + 676 x flash

    uint8_t              synth_source_mode           = SYNTH_SOURCE_PAIRED_MACRO;
    float                standalone_breath_period_s  = 10.0f;
    float                standalone_inhale_ratio     = 0.40f;

    float                direct_steer_2nd_harm_ratio = 0.0f;
    ResolvedVoiceTargets direct_voices[3]            = {};
    // Engine 2 Direct 3-Voice (Neural iS / Custom Oscillator Sculptor)
    bool                 direct_engine2              = false;
    float                direct_ellip                = 0.0f;
    int8_t               direct_hand                 = 0;
    float                direct_b_cap                = -1.0f;
    uint16_t             direct_xf_seq               = 0u;
    uint8_t              direct_mult[3]              = {1u, 1u, 1u};
    uint8_t              direct_contour[3]           = {0u, 0u, 0u};
    float                direct_jitter[3]            = {0.0f, 0.0f, 0.0f};
    uint8_t              direct_fill[3]              = {0u, 0u, 0u};
    float                direct_gap_ms[3]            = {4.0f, 4.0f, 4.0f};
    uint8_t              direct_cit_mask             = 0u;
    bool                 direct_anti_hab             = false;
};

// ============================================================================
// SECTION 1: STOCK-COMPATIBLE HDLC + CRC16-X25 CODEC & NANOPB WIRE CODEC
// ============================================================================

class HdlcX25Codec {
public:
    static constexpr uint8_t  kFlagByte   = 0x7E;
    static constexpr uint8_t  kEscapeByte = 0x7D;
    static constexpr uint8_t  kInvertMask = 0x20;
    static constexpr uint16_t kInitCrc    = 0xFFFF;
    static constexpr uint16_t kFinalXor   = 0xFFFF;
    static constexpr uint16_t kPolyRefl   = 0x8408;
    static constexpr uint16_t kGoodCrc    = 0xF0B8;

    // Item 7: 256-entry reflected CRC16-CCITT/X25 lookup table (matches FOC-Stim-master/lib/hdlc/CRC16_CCITT.h)
    static constexpr uint16_t kCrc16X25Table[256] = {
        0x0000, 0x1189, 0x2312, 0x329b, 0x4624, 0x57ad, 0x6536, 0x74bf,
        0x8c48, 0x9dc1, 0xaf5a, 0xbed3, 0xca6c, 0xdbe5, 0xe97e, 0xf8f7,
        0x1081, 0x0108, 0x3393, 0x221a, 0x56a5, 0x472c, 0x75b7, 0x643e,
        0x9cc9, 0x8d40, 0xbfdb, 0xae52, 0xdaed, 0xcb64, 0xf9ff, 0xe876,
        0x2102, 0x308b, 0x0210, 0x1399, 0x6726, 0x76af, 0x4434, 0x55bd,
        0xad4a, 0xbcc3, 0x8e58, 0x9fd1, 0xeb6e, 0xfae7, 0xc87c, 0xd9f5,
        0x3183, 0x200a, 0x1291, 0x0318, 0x77a7, 0x662e, 0x54b5, 0x453c,
        0xbdcb, 0xac42, 0x9ed9, 0x8f50, 0xfbef, 0xea66, 0xd8fd, 0xc974,
        0x4204, 0x538d, 0x6116, 0x709f, 0x0420, 0x15a9, 0x2732, 0x36bb,
        0xce4c, 0xdfc5, 0xed5e, 0xfcd7, 0x8868, 0x99e1, 0xab7a, 0xbaf3,
        0x5285, 0x430c, 0x7197, 0x601e, 0x14a1, 0x0528, 0x37b3, 0x263a,
        0xdecd, 0xcf44, 0xfddf, 0xec56, 0x98e9, 0x8960, 0xbbfb, 0xaa72,
        0x6306, 0x728f, 0x4014, 0x519d, 0x2522, 0x34ab, 0x0630, 0x17b9,
        0xef4e, 0xfec7, 0xcc5c, 0xddd5, 0xa96a, 0xb8e3, 0x8a78, 0x9bf1,
        0x7387, 0x620e, 0x5095, 0x411c, 0x35a3, 0x242a, 0x16b1, 0x0738,
        0xffcf, 0xee46, 0xdcdd, 0xcd54, 0xb9eb, 0xa862, 0x9af9, 0x8b70,
        0x8408, 0x9581, 0xa71a, 0xb693, 0xc22c, 0xd3a5, 0xe13e, 0xf0b7,
        0x0840, 0x19c9, 0x2b52, 0x3adb, 0x4e64, 0x5fed, 0x6d76, 0x7cff,
        0x9489, 0x8500, 0xb79b, 0xa612, 0xd2ad, 0xc324, 0xf1bf, 0xe036,
        0x18c1, 0x0948, 0x3bd3, 0x2a5a, 0x5ee5, 0x4f6c, 0x7df7, 0x6c7e,
        0xa50a, 0xb483, 0x8618, 0x9791, 0xe32e, 0xf2a7, 0xc03c, 0xd1b5,
        0x2942, 0x38cb, 0x0a50, 0x1bd9, 0x6f66, 0x7eef, 0x4c74, 0x5dfd,
        0xb58b, 0xa402, 0x9699, 0x8710, 0xf3af, 0xe226, 0xd0bd, 0xc134,
        0x39c3, 0x284a, 0x1ad1, 0x0b58, 0x7fe7, 0x6e6e, 0x5cf5, 0x4d7c,
        0xc60c, 0xd785, 0xe51e, 0xf497, 0x8028, 0x91a1, 0xa33a, 0xb2b3,
        0x4a44, 0x5bcd, 0x6956, 0x78df, 0x0c60, 0x1de9, 0x2f72, 0x3efb,
        0xd68d, 0xc704, 0xf59f, 0xe416, 0x90a9, 0x8120, 0xb3bb, 0xa232,
        0x5ac5, 0x4b4c, 0x79d7, 0x685e, 0x1ce1, 0x0d68, 0x3ff3, 0x2e7a,
        0xe70e, 0xf687, 0xc41c, 0xd595, 0xa12a, 0xb0a3, 0x8238, 0x93b1,
        0x6b46, 0x7acf, 0x4854, 0x59dd, 0x2d62, 0x3ceb, 0x0e70, 0x1ff9,
        0xf78f, 0xe606, 0xd49d, 0xc514, 0xb1ab, 0xa022, 0x92b9, 0x8330,
        0x7bc7, 0x6a4e, 0x58d5, 0x495c, 0x3de3, 0x2c6a, 0x1ef1, 0x0f78
    };

    static inline uint16_t updateCrcX25(uint16_t crc, uint8_t data) {
        return static_cast<uint16_t>((crc >> 8) ^ kCrc16X25Table[(crc ^ data) & 0xFFu]);
    }

    static uint16_t computeCrcX25(const uint8_t* data, size_t len) {
        uint16_t crc = kInitCrc;
        for (size_t i = 0; i < len; ++i) {
            crc = updateCrcX25(crc, data[i]);
        }
        return crc ^ kFinalXor;
    }

    static size_t encodeFrame(
        const uint8_t* payload,
        size_t payload_len,
        uint8_t* out_buf,
        size_t max_out
    ) {
        if (payload_len == 0 || payload_len > kMaxHdlcPayload || max_out < 6) {
            return 0;
        }
        size_t pos = 0;
        out_buf[pos++] = kFlagByte;

        uint16_t fcs = computeCrcX25(payload, payload_len);

        auto appendEscaped = [&](uint8_t b) -> bool {
            if (b == kFlagByte || b == kEscapeByte) {
                if (pos + 2 >= max_out) return false;
                out_buf[pos++] = kEscapeByte;
                out_buf[pos++] = b ^ kInvertMask;
            } else {
                if (pos + 1 >= max_out) return false;
                out_buf[pos++] = b;
            }
            return true;
        };

        for (size_t i = 0; i < payload_len; ++i) {
            if (!appendEscaped(payload[i])) return 0;
        }
        if (!appendEscaped(static_cast<uint8_t>(fcs & 0xFFu))) return 0;
        if (!appendEscaped(static_cast<uint8_t>((fcs >> 8) & 0xFFu))) return 0;

        if (pos >= max_out) return 0;
        out_buf[pos++] = kFlagByte;
        return pos;
    }

    struct RxState {
        uint8_t  buf[kMaxHdlcPayload + 2];
        uint16_t crc       = kInitCrc;
        int16_t  pos       = -1;
        bool     in_escape = false;
    };

    static bool feedByte(
        RxState& rx,
        uint8_t b,
        uint8_t* decoded_out,
        size_t max_decoded_out,
        size_t& decoded_len,
        uint32_t* crc_error_counter = nullptr
    ) {
        decoded_len = 0;
        if (b == kFlagByte) {
            if (rx.in_escape || rx.pos < 2) {
                rx.pos = 0;
                rx.crc = kInitCrc;
                rx.in_escape = false;
                return false;
            }
            size_t pay_len = static_cast<size_t>(rx.pos - 2);
            const bool crc_ok = (rx.crc == kGoodCrc);
            rx.pos = 0;
            rx.crc = kInitCrc;
            rx.in_escape = false;

            if (crc_ok && pay_len <= max_decoded_out) {
                std::memcpy(decoded_out, rx.buf, pay_len);
                decoded_len = pay_len;
                return true;
            } else {
                if (crc_error_counter) (*crc_error_counter)++;
                return false;
            }
        }

        if (rx.pos < 0) return false;

        if (rx.in_escape) {
            rx.in_escape = false;
            b ^= kInvertMask;
        } else if (b == kEscapeByte) {
            rx.in_escape = true;
            return false;
        }

        if (static_cast<size_t>(rx.pos) >= sizeof(rx.buf)) {
            rx.pos = -1;
            rx.crc = kInitCrc;
            rx.in_escape = false;
            return false;
        }

        rx.buf[rx.pos++] = b;
        rx.crc = updateCrcX25(rx.crc, b);
        return false;
    }
};

class HdlcX25StreamDecoder {
public:
    int feedByte(uint8_t b) {
        size_t out_len = 0;
        uint32_t crc_err = 0;
        bool ok = HdlcX25Codec::feedByte(rx_, b, decoded_, sizeof(decoded_), out_len, &crc_err);
        if (ok) {
            decoded_len_ = out_len;
            return 1;
        }
        if (crc_err > 0) return -1;
        return 0;
    }
    const uint8_t* payload() const { return decoded_; }
    size_t payloadLength() const { return decoded_len_; }
private:
    HdlcX25Codec::RxState rx_{};
    uint8_t decoded_[kMaxHdlcPayload] = {0};
    size_t  decoded_len_              = 0;
};

class FocstimNanopbEncoder {
public:
    static constexpr uint32_t kFieldRpcMessageRequest         = 2;
    static constexpr uint32_t kFieldRpcMessageResponse        = 4;
    static constexpr uint32_t kFieldRpcMessageNotification    = 5;

    static constexpr uint32_t kFieldRequestId                 = 1;
    static constexpr uint32_t kFieldRequestAxisMoveTo         = 5;
    static constexpr uint32_t kFieldRequestAxisBatchMoveTo    = 6;
    static constexpr uint32_t kFieldRequestFirmwareVersion    = 500;
    static constexpr uint32_t kFieldRequestCapabilitiesGet    = 501;
    static constexpr uint32_t kFieldRequestSignalStart        = 502;
    static constexpr uint32_t kFieldRequestSignalStop         = 503;
    static constexpr uint32_t kFieldRequestLockDeviceVolume   = 509;
    static constexpr uint32_t kFieldRequestDebugEnterBootloader = 1001;

    struct AxisMoveItem {
        Stm32AxisType axis;
        float         value;
    };

    static size_t encodeControlPacket(
        MultiOscControlCmd cmd,
        uint8_t param_u8,
        uint32_t req_id,
        uint8_t* out_buf,
        size_t max_out
    ) {
        if (out_buf == nullptr || max_out < sizeof(MultiOscBinaryControlPacket)) return 0;
        MultiOscBinaryControlPacket pkt{};
        pkt.magic    = MULTI_OSC_CONTROL_MAGIC;
        pkt.cmd      = static_cast<uint8_t>(cmd);
        pkt.param_u8 = param_u8;
        pkt.flags    = 0;
        pkt.req_id   = req_id;
        std::memcpy(out_buf, &pkt, sizeof(MultiOscBinaryControlPacket));
        return sizeof(MultiOscBinaryControlPacket);
    }

    static size_t encodeRequestCapabilitiesGet(uint32_t req_id, uint8_t* out_buf, size_t max_out) {
        return encodeControlPacket(MOSC_CMD_GET_CAPABILITIES, 0, req_id, out_buf, max_out);
    }

    static size_t encodeRequestLockDeviceVolume(uint32_t req_id, bool lock_knob, uint8_t* out_buf, size_t max_out) {
        return encodeControlPacket(MOSC_CMD_LOCK_VOLUME, lock_knob ? 1u : 0u, req_id, out_buf, max_out);
    }

    static size_t encodeRequestSignalStart(uint32_t req_id, Stm32OutputMode mode, uint8_t* out_buf, size_t max_out) {
        return encodeControlPacket(MOSC_CMD_SIGNAL_START, static_cast<uint8_t>(mode), req_id, out_buf, max_out);
    }

    static size_t encodeRequestSignalStop(uint32_t req_id, uint8_t* out_buf, size_t max_out) {
        return encodeControlPacket(MOSC_CMD_SIGNAL_STOP, 0, req_id, out_buf, max_out);
    }

    static constexpr uint32_t kFieldRequestSetElectrodeCalib = 510;

    static size_t encodeRequestDebugEnterBootloader(uint32_t req_id, uint8_t* out_buf, size_t max_out) {
        return encodeControlPacket(MOSC_CMD_ENTER_BOOTLOADER, 0, req_id, out_buf, max_out);
    }

    static size_t encodeRequestSetElectrodeCalib(
        const float pad_db[4],
        float center_reduction,
        uint8_t* out_buf,
        size_t max_out
    ) {
        if (out_buf == nullptr || max_out < sizeof(MultiOscBinaryControlPacket)) return 0;
        float c_red = (std::isfinite(center_reduction) && center_reduction > 0.0f)
                          ? std::clamp(center_reduction, 0.001f, 0.200f)
                          : 0.14f;
        uint8_t param_u8 = static_cast<uint8_t>(std::clamp(std::round(c_red * 1000.0f), 1.0f, 200.0f));
        uint8_t packed_trims[4] = {0, 0, 0, 0};
        if (pad_db != nullptr) {
            for (int i = 0; i < 4; ++i) {
                float v = std::isfinite(pad_db[i]) ? std::clamp(pad_db[i], -6.0f, 6.0f) : 0.0f;
                int8_t tenth_db = static_cast<int8_t>(std::clamp(std::round(v * 10.0f), -60.0f, 60.0f));
                packed_trims[i] = static_cast<uint8_t>(tenth_db);
            }
        }
        uint32_t packed_req_id = static_cast<uint32_t>(packed_trims[0]) |
                                 (static_cast<uint32_t>(packed_trims[1]) << 8) |
                                 (static_cast<uint32_t>(packed_trims[2]) << 16) |
                                 (static_cast<uint32_t>(packed_trims[3]) << 24);
        return encodeControlPacket(MOSC_CMD_SET_ELECTRODE_CALIB, param_u8, packed_req_id, out_buf, max_out);
    }
};

class FocstimNanopbDecoder {
public:
    static constexpr uint32_t kNotifBoot             = 1;
    static constexpr uint32_t kNotifDeviceVolume     = 2;
    static constexpr uint32_t kNotifCurrents         = 3;
    static constexpr uint32_t kNotifOutputResistance = 4;
    static constexpr uint32_t kNotifSystemStats      = 5;
    static constexpr uint32_t kNotifSignalStats      = 6;
    static constexpr uint32_t kNotifBattery          = 7;
    static constexpr uint32_t kNotifLsm6dsox         = 8;
    static constexpr uint32_t kNotifPressure         = 9;
    static constexpr uint32_t kNotifButtonPress      = 10;
    static constexpr uint32_t kNotifSkinResistance   = 11;
    static constexpr uint32_t kNotifDebugTeleplot    = 1003;

    struct DecodedRpcFrame {
        uint32_t        which_message      = 0;
        uint32_t        id                 = 0;
        uint32_t        which_payload      = 0;
        Stm32RpcError   error_code         = STM32_ERR_NONE;
        Stm32OutputMode start_mode         = STM32_OUTPUT_UNKNOWN;
        uint32_t        batch_interval_ms  = 0;
        size_t          batch_entry_count  = 0;
        FocstimNanopbEncoder::AxisMoveItem batch_entries[kMaxBatchAxes];
        bool            has_unknown_fields = false;

        bool            cap_threephase     = false;
        bool            cap_fourphase      = false;
        bool            cap_battery        = false;
        bool            cap_device_volume  = false;
        float           cap_max_amps       = 0.0f;
        bool            cap_lsm6dsox       = false;
        bool            cap_multi_osc      = false;

        float           notif_volume       = 0.0f;
        bool            notif_locked       = false;

        float           notif_rms_amps[4]  = {0.0f, 0.0f, 0.0f, 0.0f};
        float           notif_peak_amps[4] = {0.0f, 0.0f, 0.0f, 0.0f};
        float           notif_output_watts = 0.0f;
        float           notif_skin_watts   = 0.0f;
        float           notif_peak_cmd     = 0.0f;

        float           notif_res_ohm[4]   = {0.0f, 0.0f, 0.0f, 0.0f};
        float           notif_react_ohm[4] = {0.0f, 0.0f, 0.0f, 0.0f};

        float           notif_temp_stm32   = 0.0f;
        float           notif_v_sys_min    = 0.0f;
        float           notif_v_ref        = 0.0f;
        float           notif_v_boost_min  = 0.0f;
        float           notif_boost_duty   = 0.0f;
        float           notif_v_sys_max    = 0.0f;
        float           notif_v_boost_max  = 0.0f;

        float           notif_actual_pulse_hz  = 0.0f;
        float           notif_v_drive          = 0.0f;
        float           notif_transformer_util = 0.0f;
        float           notif_voltage_util     = 0.0f;

        float           notif_battery_v        = 0.0f;
        float           notif_battery_watts    = 0.0f;
        float           notif_battery_soc      = 0.0f;
        bool            notif_wall_power       = false;
        float           notif_chip_temp        = 0.0f;

        uint32_t        notif_button_state     = 0;
        uint32_t        notif_button_ts_ms     = 0;

        char            notif_teleplot_id[32]  = {0};
        float           notif_teleplot_val     = 0.0f;
        uint8_t         notif_teleplot_sub     = 0;   // 0 = teleplot, 1 = DebugString, 2 = AS5311
        uint8_t         notif_teleplot_flags   = 0;   // DebugString: bit7 = more chunks follow, bits0..6 = chunk index
    };

    static bool decodeRpcPayload(const uint8_t* buf, size_t len, DecodedRpcFrame& out) {
        return decodeRpcMessage(buf, len, out);
    }

    static bool decodeRpcMessage(const uint8_t* buf, size_t len, DecodedRpcFrame& out) {
        out = {};
        if (buf == nullptr || len == 0) return false;

        // 1. 0xA5: 68 B MultiOscBinaryStatePacket (loopback bench verification)
        if (buf[0] == MULTI_OSC_BINARY_MAGIC && len == sizeof(MultiOscBinaryStatePacket)) {
            MultiOscBinaryStatePacket pkt{};
            std::memcpy(&pkt, buf, sizeof(MultiOscBinaryStatePacket));
            out.which_message     = FocstimNanopbEncoder::kFieldRpcMessageRequest;
            out.id                = pkt.seq_lo;
            out.which_payload     = FocstimNanopbEncoder::kFieldRequestAxisBatchMoveTo;
            out.batch_interval_ms = pkt.ramp_interval_ms;
            return true;
        }

        // 2. 0xA6: 8 B MultiOscBinaryControlPacket (ESP32 -> STM32 binary control request)
        if (buf[0] == MULTI_OSC_CONTROL_MAGIC && len == sizeof(MultiOscBinaryControlPacket)) {
            MultiOscBinaryControlPacket pkt{};
            std::memcpy(&pkt, buf, sizeof(MultiOscBinaryControlPacket));
            out.which_message = FocstimNanopbEncoder::kFieldRpcMessageRequest;
            out.id            = pkt.req_id;
            switch (static_cast<MultiOscControlCmd>(pkt.cmd)) {
                case MOSC_CMD_GET_CAPABILITIES:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestCapabilitiesGet;
                    return true;
                case MOSC_CMD_SIGNAL_START:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestSignalStart;
                    out.start_mode    = static_cast<Stm32OutputMode>(pkt.param_u8);
                    return true;
                case MOSC_CMD_SIGNAL_STOP:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestSignalStop;
                    return true;
                case MOSC_CMD_LOCK_VOLUME:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestLockDeviceVolume;
                    out.notif_locked  = (pkt.param_u8 != 0);
                    return true;
                case MOSC_CMD_ENTER_BOOTLOADER:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestDebugEnterBootloader;
                    return true;
                case MOSC_CMD_FW_VERSION:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestFirmwareVersion;
                    return true;
                case MOSC_CMD_SET_ELECTRODE_CALIB:
                    out.which_payload = FocstimNanopbEncoder::kFieldRequestSetElectrodeCalib;
                    return true;
                default:
                    return false;
            }
        }

        // 3. 0xA7: Fixed Binary Telemetry & Response Packets (STM32 -> ESP32, <= 48 B)
        if (buf[0] == MULTI_OSC_TELEM_MAGIC && len >= 4) {
            switch (static_cast<MultiOscTelemType>(buf[1])) {
                case MOSC_TELEM_ACK_CAPS: {
                    if (len != sizeof(MultiOscBinaryAckCapsPacket)) return false;
                    MultiOscBinaryAckCapsPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    if (pkt.orig_cmd == MOSC_CMD_NOP && (pkt.cap_flags & MOSC_CAP_IS_BOOT_NOTIF) != 0) {
                        out.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                        out.which_payload = kNotifBoot;
                        return true;
                    }
                    out.which_message     = FocstimNanopbEncoder::kFieldRpcMessageResponse;
                    out.id                = pkt.req_id;
                    out.error_code        = static_cast<Stm32RpcError>(pkt.error_code);
                    out.cap_threephase    = (pkt.cap_flags & MOSC_CAP_THREEPHASE) != 0;
                    out.cap_fourphase     = (pkt.cap_flags & MOSC_CAP_FOURPHASE) != 0;
                    out.cap_battery       = (pkt.cap_flags & MOSC_CAP_BATTERY) != 0;
                    out.cap_device_volume = (pkt.cap_flags & MOSC_CAP_DEVICE_VOLUME) != 0;
                    out.cap_lsm6dsox      = (pkt.cap_flags & MOSC_CAP_LSM6DSOX) != 0;
                    out.cap_multi_osc     = (pkt.cap_flags & MOSC_CAP_MULTI_OSC) != 0;
                    out.cap_max_amps      = pkt.max_amps;
                    switch (static_cast<MultiOscControlCmd>(pkt.orig_cmd)) {
                        case MOSC_CMD_GET_CAPABILITIES:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestCapabilitiesGet;
                            break;
                        case MOSC_CMD_SIGNAL_START:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestSignalStart;
                            break;
                        case MOSC_CMD_SIGNAL_STOP:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestSignalStop;
                            break;
                        case MOSC_CMD_LOCK_VOLUME:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestLockDeviceVolume;
                            break;
                        case MOSC_CMD_FW_VERSION:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestFirmwareVersion;
                            break;
                        case MOSC_CMD_SET_ELECTRODE_CALIB:
                            out.which_payload = FocstimNanopbEncoder::kFieldRequestSetElectrodeCalib;
                            break;
                        default:
                            out.which_payload = 0;
                            break;
                    }
                    return true;
                }
                case MOSC_TELEM_CURRENTS: {
                    if (len != sizeof(MultiOscBinaryCurrentsPacket)) return false;
                    MultiOscBinaryCurrentsPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message      = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload      = kNotifCurrents;
                    for (int i = 0; i < 4; ++i) {
                        out.notif_rms_amps[i]  = pkt.rms_amps[i];
                        out.notif_peak_amps[i] = pkt.peak_amps[i];
                    }
                    out.notif_output_watts = pkt.output_power;
                    out.notif_skin_watts   = pkt.output_power_skin;
                    out.notif_peak_cmd     = pkt.peak_cmd;
                    return true;
                }
                case MOSC_TELEM_IMPEDANCE: {
                    if (len != sizeof(MultiOscBinaryImpedancePacket)) return false;
                    MultiOscBinaryImpedancePacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload = (pkt.is_skin != 0) ? kNotifSkinResistance : kNotifOutputResistance;
                    for (int i = 0; i < 4; ++i) {
                        out.notif_res_ohm[i]   = pkt.resistance_ohm[i];
                        out.notif_react_ohm[i] = pkt.reactance_ohm[i];
                    }
                    return true;
                }
                case MOSC_TELEM_SIGNAL_STATS: {
                    if (len != sizeof(MultiOscBinarySignalStatsPacket)) return false;
                    MultiOscBinarySignalStatsPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message          = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload          = kNotifSignalStats;
                    out.notif_actual_pulse_hz  = pkt.actual_pulse_frequency;
                    out.notif_v_drive          = pkt.v_drive;
                    out.notif_transformer_util = pkt.transformer_utilization;
                    out.notif_voltage_util     = pkt.voltage_utilization;
                    return true;
                }
                case MOSC_TELEM_SYSTEM_STATS: {
                    if (len != sizeof(MultiOscBinarySystemStatsPacket)) return false;
                    MultiOscBinarySystemStatsPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message     = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload     = kNotifSystemStats;
                    out.notif_temp_stm32  = pkt.temp_stm32;
                    out.notif_v_sys_min   = pkt.v_sys_min;
                    out.notif_v_ref       = pkt.v_ref;
                    out.notif_v_boost_min = pkt.v_boost_min;
                    out.notif_boost_duty  = pkt.boost_duty_cycle;
                    out.notif_v_sys_max   = pkt.v_sys_max;
                    out.notif_v_boost_max = pkt.v_boost_max;
                    return true;
                }
                case MOSC_TELEM_BATTERY: {
                    if (len != sizeof(MultiOscBinaryBatteryPacket)) return false;
                    MultiOscBinaryBatteryPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message       = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload       = kNotifBattery;
                    out.notif_battery_v     = pkt.voltage;
                    out.notif_battery_soc   = pkt.soc;
                    out.notif_battery_watts = pkt.charge_rate_watt;
                    out.notif_wall_power    = (pkt.usb5v_present != 0);
                    out.notif_chip_temp     = pkt.temperature;
                    return true;
                }
                case MOSC_TELEM_INPUT_EVENT: {
                    if (len != sizeof(MultiOscBinaryInputEventPacket)) return false;
                    MultiOscBinaryInputEventPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    if (pkt.sub_type == 0) {
                        out.which_payload = kNotifDeviceVolume;
                        out.notif_volume  = pkt.volume;
                        out.notif_locked  = (pkt.state_flag != 0);
                    } else {
                        out.which_payload      = kNotifButtonPress;
                        out.notif_button_state = pkt.state_flag;
                        out.notif_button_ts_ms = pkt.timestamp_ms;
                    }
                    return true;
                }
                case MOSC_TELEM_DEBUG_TELEPLOT: {
                    if (len != sizeof(MultiOscBinaryDebugPacket)) return false;
                    MultiOscBinaryDebugPacket pkt{};
                    std::memcpy(&pkt, buf, sizeof(pkt));
                    out.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload = kNotifDebugTeleplot;
                    std::memcpy(out.notif_teleplot_id, pkt.key, sizeof(pkt.key));
                    out.notif_teleplot_id[sizeof(pkt.key)] = 0;
                    out.notif_teleplot_val = pkt.value;
                    out.notif_teleplot_sub   = pkt.sub_type;
                    out.notif_teleplot_flags = pkt.reserved;
                    return true;
                }
                case MOSC_TELEM_SENSOR_STREAM: {
                    if (len != sizeof(MultiOscBinarySensorPacket)) return false;
                    out.which_message = FocstimNanopbEncoder::kFieldRpcMessageNotification;
                    out.which_payload = (buf[2] == 0) ? kNotifLsm6dsox : kNotifPressure;
                    return true;
                }
                default:
                    return false;
            }
        }

        return false;
    }
};

// ============================================================================
// SECTION 2: SAFETY GATEKEEPER & 3-BAND ISO-SENSATION CALIBRATION (§5.3, §5.5, §5.6)
// ============================================================================

class EspSafetyGatekeeper {
public:
    // Two-stage watchdog (preserves v2.7 Safety Invariant #8 while surviving single Wi-Fi TCP RTO / host jitter):
    //   1) Soft-mute at 450 ms silence: smoothly decays output to 0.0 mA (recovers via normal upward slew if frames resume).
    //   2) Hard latched disarm at 1500 ms sustained silence (matches STM32 1.50 s keepalive): disarms & latches until explicit reset.
    static constexpr uint32_t kWatchdogTimeoutMs           = 450;
    static constexpr uint32_t kWatchdogLatchTimeoutMs      = 1500;
    static constexpr float    kWatchdogDecayPerSec         = 800.0f;
    static constexpr uint32_t kStandaloneConfirmWindowMs   = 10000;

    void setCalibration(float zero_threshold_amps, float max_200_amps, bool allow_increase = false) {
        if (!std::isfinite(zero_threshold_amps) || !std::isfinite(max_200_amps)) return;
        float clamped_zero = std::clamp(zero_threshold_amps, 0.0f, 0.015f);
        float clamped_max  = std::clamp(max_200_amps, 0.020f, kFirmwareMaxBodyCurrentAmps);
        if (!allow_increase) {
            clamped_zero = std::min(clamped_zero, zero_threshold_amps_);
            clamped_max  = std::min(clamped_max, max_200_amps_);
        }
        zero_threshold_amps_ = clamped_zero;
        max_200_amps_        = clamped_max;
    }

    // v2.9 Issue #3: Sticky user ceiling limit (applied as min() across all frames, lower-only over TCP,
    // and never clears watchdog_latched_disarm_).
    void setUserLimit0_200(float limit_0_200, bool allow_increase = false) {
        if (!std::isfinite(limit_0_200)) return;
        float clamped = std::clamp(limit_0_200, 0.0f, kFirmwareHardCeiling0_200);
        if (!allow_increase) {
            clamped = std::min(clamped, user_limit_0_200_);
        }
        user_limit_0_200_        = clamped;
        effective_ceiling_0_200_ = std::min(frame_ceiling_0_200_, user_limit_0_200_);
        target_power_0_200_      = std::min(target_power_0_200_, effective_ceiling_0_200_);
        if (live_power_0_200_ > effective_ceiling_0_200_) {
            if ((live_power_0_200_ - effective_ceiling_0_200_) > 1.5f) {
                fast_cut_pending_ = true;
            }
            live_power_0_200_ = effective_ceiling_0_200_;
        }
    }

    float getUserLimit0_200() const { return user_limit_0_200_; }
    // v2.9 Issue #20: Deleted dead notifyPhysicalButtonPress.

    // v2.8 Issue #7: notifyPhysicalInteraction deleted (never fake button timestamps).
    // v2.8 Issue #1: Unexpected STM32 self-stop or reboot while armed triggers a latched disarm
    // and zeroes live_power_0_200_ so output never restarts at full amplitude.
    void onUnexpectedStm32Stop() {
        watchdog_latched_disarm_ = true;
        disarmClean();
    }

    void resetLivePowerForStartRetry() {
        live_power_0_200_ = 0.0f;
    }

    void setStm32MultiOscCapability(bool supported) {
        stm32_caps_verified_ = true;
        multi_osc_supported_ = supported;
        if (!supported && armed_) {
            disarmClean();
        }
    }

    void setStm32CapabilitiesVerified(bool caps_received, bool multi_osc_supported) {
        stm32_caps_verified_ = caps_received;
        multi_osc_supported_ = caps_received && multi_osc_supported;
        if (!multi_osc_supported_ && armed_) {
            disarmClean();
        }
    }

    void setStandaloneMaxDurationMs(uint32_t max_dur_ms) {
        standalone_max_duration_ms_ = std::clamp<uint32_t>(max_dur_ms, 1000u, 30u * 60u * 1000u);
    }

    void onConnectionDropped() {
        if (active_synth_source_ != SYNTH_SOURCE_STANDALONE_INTERNAL || !standalone_physically_confirmed_) {
            if (armed_ || standalone_request_pending_) {
                watchdog_latched_disarm_ = true;
            }
            disarmClean();
        }
    }

    void setElectrodeCalibration(const float pad_db[4], float center_reduction = 0.14f) {
        if (pad_db != nullptr) {
            for (int i = 0; i < 4; ++i) {
                if (std::isfinite(pad_db[i])) {
                    electrode_calib_db_[i] = std::clamp(pad_db[i], -6.0f, 6.0f);
                }
            }
        }
        if (std::isfinite(center_reduction) && center_reduction > 0.0f) {
            center_reduction_ = std::clamp(center_reduction, 0.001f, 0.200f);
        }
        pending_electrode_calib_sync_ = true;
    }

    const float* getElectrodeCalibDb() const { return electrode_calib_db_; }
    float getElectrodeCalibDb(int idx) const {
        return (idx >= 0 && idx < 4) ? electrode_calib_db_[idx] : 0.0f;
    }
    float getCenterReduction() const { return center_reduction_; }
    bool hasPendingElectrodeCalibSync() const { return pending_electrode_calib_sync_; }
    void clearPendingElectrodeCalibSync() { pending_electrode_calib_sync_ = false; }

    void setIsoSensationCalibration(
        float cal_15hz_0_200,
        float cal_33hz_0_200,
        float cal_60hz_0_200,
        bool enabled = true
    ) {
        if (!std::isfinite(cal_15hz_0_200) || !std::isfinite(cal_33hz_0_200) || !std::isfinite(cal_60hz_0_200)) {
            return;
        }
        float ref_33 = std::max(1.0f, cal_33hz_0_200);
        iso_scale_15hz_ = std::clamp(cal_15hz_0_200 / ref_33, 0.75f, 1.25f);
        iso_scale_33hz_ = 1.00f;
        iso_scale_60hz_ = std::clamp(cal_60hz_0_200 / ref_33, 0.75f, 1.25f);
        iso_balance_en_ = enabled;
    }

    float computeIsoSensationScale(float pulse_freq_hz) const {
        if (!iso_balance_en_ || !std::isfinite(pulse_freq_hz)) {
            return 1.0f;
        }
        float f = std::clamp(pulse_freq_hz, 10.0f, 150.0f);
        if (f <= 15.0f) {
            return iso_scale_15hz_;
        } else if (f <= 33.0f) {
            float t = (f - 15.0f) / (33.0f - 15.0f);
            return iso_scale_15hz_ + t * (iso_scale_33hz_ - iso_scale_15hz_);
        } else if (f <= 60.0f) {
            float t = (f - 33.0f) / (60.0f - 33.0f);
            return iso_scale_33hz_ + t * (iso_scale_60hz_ - iso_scale_33hz_);
        } else {
            return iso_scale_60hz_;
        }
    }

    void disarmClean() {
        armed_                           = false;
        live_power_0_200_                = 0.0f;
        fast_cut_pending_                = true;
        standalone_session_active_       = false;
        standalone_physically_confirmed_ = false;
        standalone_request_pending_      = false;
        has_unconsumed_button_press_     = false;
    }

    void onMacroFrameReceived(const HypnoMacroStateFrame& frame, uint32_t now_ms, bool allow_clear_watchdog_latch = true) {
        if (!std::isfinite(frame.target_power_0_200) ||
            !std::isfinite(frame.user_ceiling_0_200) ||
            !std::isfinite(frame.upward_slew_per_sec) ||
            !std::isfinite(frame.climax_boost_pct)) {
            disarmClean();
            return;
        }

        if (!has_rx_timestamp_ || static_cast<int32_t>(now_ms - last_macro_rx_ms_) >= 0) {
            last_macro_rx_ms_ = now_ms;
            has_rx_timestamp_ = true;
        }
        active_synth_source_ = static_cast<SynthesisSourceMode>(frame.synth_source_mode);

        if (frame.user_ceiling_0_200 <= 0.0f) {
            frame_ceiling_0_200_ = 0.0f;
        } else {
            frame_ceiling_0_200_ = std::min(frame.user_ceiling_0_200, kFirmwareHardCeiling0_200);
        }
        effective_ceiling_0_200_ = std::min(frame_ceiling_0_200_, user_limit_0_200_);

        bool want_disarm = !frame.armed ||
                           ((frame.event_flags & FLAG_DISARM_CLEAN) != 0) ||
                           ((frame.event_flags & FLAG_ARMED) == 0);

        float base_requested = std::max(0.0f, frame.target_power_0_200);
        float requested      = base_requested;

        const uint8_t c_stage = frame.climax_stage;
        const float   c_prog  = std::isfinite(frame.climax_stage_progress_0_1)
                                    ? std::clamp(frame.climax_stage_progress_0_1, 0.0f, 1.0f)
                                    : 1.0f;
        const float   eff_boost_pct = ((c_stage == CLIMAX_STAGE_1_SPINAL_WINDUP || c_stage == CLIMAX_STAGE_2_LST_SUMMIT ||
                                        c_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) &&
                                       frame.climax_boost_pct <= 0.0f)
                                          ? 45.0f
                                          : frame.climax_boost_pct;
        const float   boost_max = std::clamp(eff_boost_pct, 0.0f, 80.0f) * 0.01f;

        if (c_stage == CLIMAX_STAGE_1_SPINAL_WINDUP) {
            // Front-loaded smooth Wind-Up lift (+10%..+75% of boost_max) so clicking Wind-Up is immediately felt
            requested = base_requested * (1.0f + boost_max * (0.10f + 0.65f * c_prog));
        } else if (c_stage == CLIMAX_STAGE_2_LST_SUMMIT || (frame.event_flags & FLAG_CLIMAX_SURGE)) {
            requested = base_requested * (1.0f + boost_max);
        } else if (c_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) {
            float start_power = std::min(base_requested * (1.0f + boost_max), effective_ceiling_0_200_);
            const float landing = std::isfinite(frame.stage3_landing_pct)
                                      ? std::clamp(frame.stage3_landing_pct, 50.0f, 100.0f) * 0.01f
                                      : 0.88f;
            float end_power   = std::min(base_requested * landing, effective_ceiling_0_200_);
            requested = start_power + (end_power - start_power) * c_prog;
        }

        if (want_disarm) {
            target_power_0_200_      = 0.0f;
            was_explicitly_disarmed_ = true;
            // v2.10 Issue #2: Only clear watchdog_latched_disarm_ on a disarm from USB or from the origin that armed
            if (allow_clear_watchdog_latch) {
                watchdog_latched_disarm_ = false;
            }
            disarmClean();
            return;
        }

        if (watchdog_latched_disarm_ || !multi_osc_supported_) {
            return;
        }

        float floor_pct = std::isfinite(frame.fractionation_floor_pct)
                              ? std::clamp(frame.fractionation_floor_pct, 0.0f, 100.0f)
                              : 0.0f;
        bool drop_flag_held = ((frame.event_flags & FLAG_DROP_CUT) != 0);
        bool drop_seq_edge  = (frame.drop_event_seq != last_drop_seq_);
        last_drop_seq_      = frame.drop_event_seq;

        float clamped_req = std::min(requested, effective_ceiling_0_200_);
        float drop_floor_power = clamped_req * (floor_pct * 0.01f);

        float base_slew = std::clamp(frame.upward_slew_per_sec, 0.5f, 35.0f);
        if (frame.event_flags & FLAG_FAST_SLEW_RECOVER) {
            base_slew = std::max(base_slew, 8.0f);
        }
        upward_slew_per_sec_ = base_slew;

        if (frame.synth_source_mode == SYNTH_SOURCE_STANDALONE_INTERNAL) {
            // v2.8 Issue #7: Once a standalone session is physically confirmed/active, keep it confirmed
            // across follow-up parameter updates until disarmClean() or session expiry.
            if (!standalone_physically_confirmed_ && !standalone_session_active_) {
                if (!standalone_request_pending_) {
                    standalone_request_pending_ = true;
                    standalone_request_ms_      = now_ms;
                    has_req_btn_baseline_       = has_last_stm32_btn_ts_;
                    req_btn_baseline_ts_ms_     = last_stm32_btn_ts_ms_;
                }
                bool post_req_btn = has_unconsumed_button_press_ &&
                                    (static_cast<int32_t>(last_button_press_rx_ms_ - standalone_request_ms_) >= 0) &&
                                    (static_cast<int32_t>(now_ms - last_button_press_rx_ms_) <= static_cast<int32_t>(kStandaloneConfirmWindowMs));
                if (!post_req_btn) {
                    target_power_0_200_ = clamped_req;
                    armed_              = false;
                    live_power_0_200_   = 0.0f;
                    return;
                }
                has_unconsumed_button_press_     = false;
                standalone_request_pending_      = false;
                standalone_physically_confirmed_ = true;
                standalone_session_active_       = true;
                standalone_start_ms_             = now_ms;
            } else if (!standalone_session_active_) {
                standalone_session_active_       = true;
                standalone_start_ms_             = now_ms;
            }
        } else {
            standalone_session_active_       = false;
            standalone_physically_confirmed_ = false;
            standalone_request_pending_      = false;
        }

        if (!armed_) {
            armed_                   = true;
            live_power_0_200_        = 0.0f;
            fast_cut_pending_        = false;
            was_explicitly_disarmed_ = false;
        }

        if (drop_flag_held || drop_seq_edge) {
            if (drop_floor_power < live_power_0_200_) {
                live_power_0_200_ = drop_floor_power;
                fast_cut_pending_ = true;
            }
            target_power_0_200_ = drop_flag_held ? drop_floor_power : clamped_req;
        } else {
            target_power_0_200_ = clamped_req;
        }
    }

    void stepGatekeeper(
        uint32_t now_ms,
        float dt_sec,
        float& out_body_amps,
        float& out_ceiling_amps,
        bool& out_armed,
        bool* out_fast_cut = nullptr
    ) {
        out_ceiling_amps = scalePowerToAmps(effective_ceiling_0_200_);
        bool fast_cut = fast_cut_pending_;
        fast_cut_pending_ = false;

        if (standalone_request_pending_ &&
            static_cast<int32_t>(now_ms - standalone_request_ms_) > static_cast<int32_t>(kStandaloneConfirmWindowMs)) {
            standalone_request_pending_ = false;
        }

        if (!armed_) {
            live_power_0_200_ = 0.0f;
            out_body_amps     = 0.0f;
            out_armed         = false;
            if (out_fast_cut) *out_fast_cut = true;
            return;
        }

        if (standalone_session_active_) {
            int32_t standalone_elapsed = static_cast<int32_t>(now_ms - standalone_start_ms_);
            if (standalone_elapsed > static_cast<int32_t>(standalone_max_duration_ms_)) {
                watchdog_latched_disarm_ = true;
                disarmClean();
                out_body_amps = 0.0f;
                out_armed     = false;
                if (out_fast_cut) *out_fast_cut = true;
                return;
            }
        }

        int32_t signed_elapsed_ms = has_rx_timestamp_ ? static_cast<int32_t>(now_ms - last_macro_rx_ms_) : 0;
        uint32_t elapsed_ms = (signed_elapsed_ms > 0) ? static_cast<uint32_t>(signed_elapsed_ms) : 0u;
        if (!standalone_session_active_ && elapsed_ms > kWatchdogTimeoutMs) {
            watchdog_tripped_ = true;
            live_power_0_200_ = std::max(0.0f, live_power_0_200_ - kWatchdogDecayPerSec * dt_sec);
            // Stage 2: Only permanently latch disarmed once sustained silence reaches kWatchdogLatchTimeoutMs (1500 ms),
            // instead of instant-latching at 221 ms when live_power happens to be 0 or low (e.g. just armed / drop / jitter).
            if (elapsed_ms >= kWatchdogLatchTimeoutMs) {
                live_power_0_200_                = 0.0f;
                armed_                           = false;
                watchdog_latched_disarm_         = true;
                standalone_session_active_       = false;
                standalone_physically_confirmed_ = false;
                standalone_request_pending_      = false;
            }
            out_body_amps = scalePowerToAmps(live_power_0_200_);
            out_armed     = armed_;
            if (out_fast_cut) *out_fast_cut = true;
            return;
        }
        watchdog_tripped_ = false;

        float clamped_target = std::min(target_power_0_200_, effective_ceiling_0_200_);

        if (clamped_target <= 0.01f) {
            if (live_power_0_200_ > 0.01f) fast_cut = true;
            live_power_0_200_ = 0.0f;
        } else if (clamped_target < live_power_0_200_) {
            if ((live_power_0_200_ - clamped_target) > 4.0f) {
                fast_cut = true;
            }
            live_power_0_200_ = clamped_target;
        } else if (!fast_cut && clamped_target > live_power_0_200_) {
            float max_step = upward_slew_per_sec_ * dt_sec;
            live_power_0_200_ = std::min(clamped_target, live_power_0_200_ + max_step);
        }

        live_power_0_200_ = std::clamp(live_power_0_200_, 0.0f, effective_ceiling_0_200_);
        out_body_amps     = std::min(scalePowerToAmps(live_power_0_200_), out_ceiling_amps);
        out_armed         = armed_;
        if (out_fast_cut) *out_fast_cut = fast_cut;
    }

    float scalePowerToAmps(float power_0_200) const {
        if (!std::isfinite(power_0_200) || power_0_200 <= 0.05f) return 0.0f;
        float clamped = std::clamp(power_0_200, 0.0f, 200.0f);
        float amps_per_unit = (max_200_amps_ - zero_threshold_amps_) / 200.0f;
        float amps = zero_threshold_amps_ + clamped * amps_per_unit;
        return std::min(amps, kFirmwareMaxBodyCurrentAmps);
    }

    float getLivePower0_200() const { return live_power_0_200_; }
    float getTargetPower0_200() const { return target_power_0_200_; }
    float getEffectiveCeiling0_200() const { return effective_ceiling_0_200_; }
    float getMax200Amps() const { return max_200_amps_; }
    float getCalibratedZeroAmps() const { return zero_threshold_amps_; }
    float getCalibratedMaxAmps() const { return max_200_amps_; }
    float getIsoComfort15Hz() const { return iso_scale_15hz_; }
    float getIsoComfort33Hz() const { return iso_scale_33hz_; }
    float getIsoComfort60Hz() const { return iso_scale_60hz_; }
    bool  isArmed() const { return armed_; }
    bool  isWatchdogTripped() const { return watchdog_tripped_; }
    bool  isWatchdogLatchedDisarm() const { return watchdog_latched_disarm_; }
    bool  isIsoSensationEnabled() const { return iso_balance_en_; }
    bool  isStandaloneAwaitingButton() const { return standalone_request_pending_; }
    bool  isStandaloneConfirmationPending() const { return standalone_request_pending_; }
    bool  isStandalonePhysicallyConfirmed() const { return standalone_physically_confirmed_; }
    bool  isStandaloneSessionActive() const { return standalone_session_active_; }
    bool  areStm32CapabilitiesVerified() const { return stm32_caps_verified_; }
    bool  isMultiOscSupported() const { return multi_osc_supported_; }

    void onModeChangedToStreamer() {
        has_rx_timestamp_ = false;
        watchdog_tripped_ = false;
    }

    void onPairedMacroFrameReceived(const HypnoMacroStateFrame& frame, uint32_t now_ms, bool allow_clear_watchdog_latch = true) {
        onMacroFrameReceived(frame, now_ms, allow_clear_watchdog_latch);
    }

    // v2.8 Issue #7 & v2.9 Issue #20: Do not wipe an already-confirmed standalone session if another
    // standalone=1 arrives, and refuse standalone requests while watchdog-latched or unsupported.
    void requestStandaloneConfirmation(uint32_t baseline_btn_ts_ms, uint32_t now_ms) {
        if (watchdog_latched_disarm_ || !multi_osc_supported_) {
            standalone_request_pending_      = false;
            standalone_physically_confirmed_ = false;
            standalone_session_active_       = false;
            return;
        }
        if (standalone_physically_confirmed_ || standalone_session_active_) {
            return;
        }
        standalone_request_pending_      = true;
        standalone_physically_confirmed_ = false;
        has_unconsumed_button_press_     = false;
        standalone_request_ms_           = now_ms;
        has_req_btn_baseline_            = true;
        req_btn_baseline_ts_ms_          = baseline_btn_ts_ms;
        has_last_stm32_btn_ts_           = true;
        last_stm32_btn_ts_ms_            = baseline_btn_ts_ms;
    }

    // v2.8 Issue #7 & v2.9 Issue #20: Confirming physical button press arms standalone only when not latched
    bool confirmStandalonePhysicalButtonPress(uint32_t stm32_btn_ts_ms, uint32_t now_ms) {
        if (!standalone_request_pending_) return false;
        if (watchdog_latched_disarm_ || !multi_osc_supported_) {
            standalone_request_pending_      = false;
            standalone_physically_confirmed_ = false;
            standalone_session_active_       = false;
            return false;
        }
        int32_t elapsed = static_cast<int32_t>(now_ms - standalone_request_ms_);
        if (elapsed < 0 || elapsed > static_cast<int32_t>(kStandaloneConfirmWindowMs)) {
            standalone_request_pending_ = false;
            return false;
        }
        if (has_req_btn_baseline_ && stm32_btn_ts_ms <= req_btn_baseline_ts_ms_) {
            return false;
        }
        has_last_stm32_btn_ts_           = true;
        last_stm32_btn_ts_ms_            = stm32_btn_ts_ms;
        last_button_press_rx_ms_         = now_ms;
        has_unconsumed_button_press_     = false;
        standalone_request_pending_      = false;
        standalone_physically_confirmed_ = true;
        standalone_session_active_       = true;
        standalone_start_ms_             = now_ms;
        armed_                           = true;
        live_power_0_200_                = 0.0f;
        fast_cut_pending_                = false;
        return true;
    }

private:
    bool                armed_                           = false;
    bool                watchdog_tripped_                = false;
    bool                watchdog_latched_disarm_         = false;
    bool                was_explicitly_disarmed_         = true;
    bool                fast_cut_pending_                = false;
    bool                has_rx_timestamp_                = false;
    bool                has_unconsumed_button_press_     = false;
    bool                has_last_stm32_btn_ts_           = false;
    bool                has_req_btn_baseline_            = false;
    bool                standalone_request_pending_      = false;
    bool                standalone_physically_confirmed_ = false;
    bool                standalone_session_active_       = false;
    bool                stm32_caps_verified_             = true;
    bool                multi_osc_supported_             = true;
    SynthesisSourceMode active_synth_source_             = SYNTH_SOURCE_PAIRED_MACRO;
    uint32_t            last_macro_rx_ms_                = 0;
    uint32_t            last_button_press_rx_ms_         = 0;
    uint32_t            last_stm32_btn_ts_ms_            = 0;
    uint32_t            req_btn_baseline_ts_ms_          = 0;
    uint32_t            standalone_request_ms_           = 0;
    uint32_t            standalone_start_ms_             = 0;
    uint32_t            standalone_max_duration_ms_      = kDefaultStandaloneMaxMs;
    uint16_t            last_drop_seq_                   = 0;
    float               target_power_0_200_              = 0.0f;
    float               live_power_0_200_                = 0.0f;
    float               frame_ceiling_0_200_             = kFirmwareHardCeiling0_200;
    float               user_limit_0_200_                = kFirmwareHardCeiling0_200;
    float               effective_ceiling_0_200_         = kFirmwareHardCeiling0_200;
    float               upward_slew_per_sec_             = 4.0f;
    float               zero_threshold_amps_             = 0.002f;
    float               max_200_amps_                    = 0.100f;

    bool                iso_balance_en_                  = true;
    float               iso_scale_15hz_                  = 0.92f;
    float               iso_scale_33hz_                  = 1.00f;
    float               iso_scale_60hz_                  = 1.08f;
    float               electrode_calib_db_[4]           = {0.0f, 0.0f, 0.0f, 0.0f};
    float               center_reduction_                = 0.14f;
    bool                pending_electrode_calib_sync_    = false;
};

// ============================================================================
// SECTION 3: 3-VOICE MULTI-OSCILLATOR TARGET SYNTHESIZER (§3.1-3.12, §4.1, §5.1-5.6)
// ============================================================================

class MultiOscTargetSynthesizer;
using MultiOscNeuralSynthesizer = MultiOscTargetSynthesizer;

class MultiOscTargetSynthesizer {
public:
    void resetSlewState() {
        prev_steer_ratio_ = 0.0f;
        v2_test_amps_     = 0.0f;
        for (int v = 0; v < 3; ++v) {
            prev_voice_amp_amps_[v] = 0.0f;
            for (int c = 0; c < 4; ++c) {
                prev_voice_elec_amps_[v][c] = 0.0f;
            }
        }
    }

    // Zeroes the Engine-2 calibration test-tone ramp so any urgent cut that blanks the tone
    // ramps smoothly back up from 0 mA (+25 mA/s) on the next 10 ms tick instead of snapping.
    void resetV2TestToneRamp() {
        v2_test_amps_ = 0.0f;
    }

    void reset() {
        tick_count_              = 0;
        ou_noise_                = 0.0f;
        climax_phase_            = 0.0f;
        windup_macro_phase_      = 0.0f;
        prev_breath_wave_        = 0.0f;
        exhale_off_armed_        = false;
        trough_dip_armed_        = false;
        inhale_crest_timer_s_    = 0.0f;
        exhale_off_timer_s_      = 0.0f;
        flare_pending_           = false;
        last_trough_t_s_         = -1.0f;
        measured_breath_period_s_ = 10.0f;
        refractory_dip_timer_s_  = 0.0f;
        audio_accent_timer_s_    = 0.0f;
        breath_cycle_count_      = 0;
        in_afterglow_valley_     = false;
        last_stutter_seq_        = 0;
        standalone_breath_phase_ = 0.0f;
        prev_steer_ratio_        = 0.0f;
        v2_test_amps_            = 0.0f;
        xf_target_ = 0xFF; xf_from_ = 0xFF; xf_t_ = 1e9f; xf_dur_ = 0.0f;
        for (int v = 0; v < 3; ++v) xf_prev_norm_[v] = 0.0f;
        for (int v = 0; v < 3; ++v) {
            prev_voice_amp_amps_[v] = 0.0f;
            for (int c = 0; c < 4; ++c) {
                prev_voice_elec_amps_[v][c] = 0.0f;
            }
        }
    }

    void setSteerPolaritySign(float sign) {
        steer_polarity_sign_ = (sign < 0.0f) ? -1.0f : +1.0f;
    }
    float getSteerPolaritySign() const { return steer_polarity_sign_; }
    float getEffectiveBreathPeriodS() const { return effective_breath_period_s_; }

    void synthesizeTargets(
        const HypnoMacroStateFrame& macro,
        EspSafetyGatekeeper& gatekeeper,
        uint32_t now_ms,
        ResolvedMultiOscTargets& out
    ) {
        out = {};
        out.seq_no       = ++tick_count_;
        if (macro.synth_source_mode == SYNTH_SOURCE_STANDALONE_INTERNAL) {
            out.synth_source = SYNTH_SOURCE_STANDALONE_INTERNAL;
        } else if (macro.synth_source_mode == SYNTH_SOURCE_PAIRED_DIRECT_VOICES ||
                   (macro.event_flags & FLAG_DIRECT_VOICE_OVERRIDE) != 0) {
            out.synth_source = SYNTH_SOURCE_PAIRED_DIRECT_VOICES;
        } else {
            out.synth_source = SYNTH_SOURCE_PAIRED_MACRO;
        }
        out.topology     = (macro.topology >= TOPOLOGY_2P_BIPOLAR && macro.topology <= TOPOLOGY_2X2_DUAL_BIPOLAR)
                               ? static_cast<ElectrodeTopology>(macro.topology)
                               : TOPOLOGY_2P_BIPOLAR;
        out.spatial_mode = static_cast<SpatialRoutingMode>(macro.spatial_mode_id % SPATIAL_MODE_COUNT);
        out.stm32_mode   = STM32_OUTPUT_MULTI_OSC_SUMMED;  // v4: interleaved scheduling removed (summed only)
        out.climax_stage = static_cast<ClimaxStage>(std::min<uint8_t>(macro.climax_stage, CLIMAX_STAGE_3_AFTERGLOW_LANDING));

        bool fast_cut = false;
        gatekeeper.stepGatekeeper(
            now_ms, kStreamDtSec, out.master_body_current_amps, out.hard_ceiling_amps, out.armed, &fast_cut
        );
        out.fast_cut_active  = fast_cut;
        out.ramp_interval_ms = fast_cut ? kFastCutIntervalMs : kStreamDtMs;

        const float t_sec = static_cast<float>(tick_count_) * kStreamDtSec;
        float raw_w    = safeClampFloat(macro.breath_wave, -1.0f, 1.0f, 0.0f);
        float raw_dadt = safeClampFloat(macro.breath_slope_dadt, -3.0f, 3.0f, 0.0f);

        if (out.synth_source == SYNTH_SOURCE_STANDALONE_INTERNAL) {
            float period_s = safeClampFloat(macro.standalone_breath_period_s, 4.0f, 30.0f, 10.0f);
            float in_ratio = safeClampFloat(macro.standalone_inhale_ratio, 0.25f, 0.65f, 0.40f);
            standalone_breath_phase_ = std::fmod(standalone_breath_phase_ + (kStreamDtSec / period_s), 1.0f);
            if (standalone_breath_phase_ < in_ratio) {
                float u = standalone_breath_phase_ / in_ratio;
                raw_w    = -std::cos(u * kPi);
                raw_dadt = (kPi / (period_s * in_ratio)) * std::sin(u * kPi);
            } else {
                float u = (standalone_breath_phase_ - in_ratio) / (1.0f - in_ratio);
                raw_w    = std::cos(u * kPi);
                raw_dadt = -(kPi / (period_s * (1.0f - in_ratio))) * std::sin(u * kPi);
            }
        }

        if (out.synth_source != SYNTH_SOURCE_STANDALONE_INTERNAL && !macro.breath_enabled) {
            // Host disabled breath coupling: hold a neutral mid-breath (b01 = 0.5, no slope). Breath-driven sweeps
            // stay at their mid values and no crest / flare / relief dip / afterglow trigger can arm.
            raw_w    = 0.0f;
            raw_dadt = 0.0f;
        }

        // Breath period for the baroreflex quadrature / Mode 1 lead: standalone uses its own pacer period; paired
        // mode uses the host-supplied period (`bp_s`), falling back to the trough-to-trough period measured below.
        float breath_period_s;
        if (out.synth_source == SYNTH_SOURCE_STANDALONE_INTERNAL) {
            breath_period_s = safeClampFloat(macro.standalone_breath_period_s, 4.0f, 30.0f, 10.0f);
        } else if (std::isfinite(macro.breath_period_s) && macro.breath_period_s >= 2.0f) {
            breath_period_s = std::clamp(macro.breath_period_s, 2.0f, 30.0f);
        } else {
            breath_period_s = measured_breath_period_s_;
        }
        effective_breath_period_s_ = breath_period_s;
        out.breath_period_s        = breath_period_s;
        const float breath_omega    = kTwoPi / breath_period_s;
        float baro_deg = safeClampFloat(macro.baroreflex_offset_deg, -60.0f, 60.0f, 0.0f);
        float baro_rad = baro_deg * kDegToRad;
        float quad_w   = std::clamp(raw_dadt / breath_omega, -1.0f, 1.0f);
        // Item 20: Positive baro_deg represents phase lag theta(t - baro_rad): sin(wt - phi) = sin(wt)cos(phi) - cos(wt)sin(phi)
        float w        = std::clamp(raw_w * std::cos(baro_rad) - quad_w * std::sin(baro_rad), -1.0f, 1.0f);
        float dadt     = std::clamp(raw_dadt * std::cos(baro_rad) + raw_w * breath_omega * std::sin(baro_rad), -3.0f, 3.0f);
        float b01      = 0.5f * (w + 1.0f);

        const bool climax_windup_or_summit = (out.climax_stage == CLIMAX_STAGE_1_SPINAL_WINDUP ||
                                              out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT);

        if (w > 0.55f && dadt >= 0.0f) {
            exhale_off_armed_ = true;
        }
        if (w < -0.55f && dadt <= 0.0f) {
            trough_dip_armed_ = true;
        }

        // Sprint 4: Predict breath apex via dadt zero-crossing so the 220 ms inhale recruitment crest ramps
        // INTO the respiratory peak and the Engine 2 Mode 2 OFF flare lands right ON the apex instead of ~220 ms late.
        const float ddadt = (dadt - prev_breath_dadt_) / kStreamDtSec;
        bool predicted_apex_within_crest = false;
        if (exhale_off_armed_ && w > 0.55f && dadt > 0.0f && ddadt < -0.05f) {
            const float t_to_apex_s = -dadt / ddadt;
            if (t_to_apex_s >= 0.0f && t_to_apex_s <= kInhaleCrestDurationS) {
                predicted_apex_within_crest = true;
            }
        }
        prev_breath_dadt_ = dadt;

        if (exhale_off_armed_ && ((w > 0.35f && dadt <= 0.0f) || predicted_apex_within_crest)) {
            exhale_off_armed_ = false;
            if (macro.crest_enabled) {   // host `crest_en`: crest + Mode 2 flare (rate / steer / amplitude) off
                inhale_crest_timer_s_ = kInhaleCrestDurationS;
                flare_pending_        = true;
            }
        }

        if (trough_dip_armed_ && w < -0.35f && dadt > 0.05f) {
            trough_dip_armed_ = false;
            breath_cycle_count_++;
            if (last_trough_t_s_ >= 0.0f) {
                const float interval_s = t_sec - last_trough_t_s_;
                if (interval_s >= 2.0f && interval_s <= 30.0f) {
                    measured_breath_period_s_ = 0.7f * measured_breath_period_s_ + 0.3f * interval_s;
                }
            }
            last_trough_t_s_ = t_sec;
            if (macro.anti_habituation_events_en && !climax_windup_or_summit) {
                if (macro.relief_every_n_breaths > 0 && (breath_cycle_count_ % macro.relief_every_n_breaths) == 0) {
                    refractory_dip_timer_s_ = 0.250f;
                }
                if (macro.afterglow_every_m_breaths > 0 && (breath_cycle_count_ % macro.afterglow_every_m_breaths) == 0) {
                    in_afterglow_valley_ = true;
                } else {
                    in_afterglow_valley_ = false;
                }
            } else {
                in_afterglow_valley_ = false;
            }
        }
        if (climax_windup_or_summit) {
            in_afterglow_valley_    = false;
            refractory_dip_timer_s_ = 0.0f;
        }

        if (inhale_crest_timer_s_ > 0.0f) {
            inhale_crest_timer_s_ = std::max(0.0f, inhale_crest_timer_s_ - kStreamDtSec);
            if (inhale_crest_timer_s_ < 1e-4f) inhale_crest_timer_s_ = 0.0f;
        }
        if (flare_pending_ && inhale_crest_timer_s_ <= 0.0f) {
            flare_pending_      = false;
            exhale_off_timer_s_ = kExhaleOffFlareDurationS;
        }
        if (exhale_off_timer_s_ > 0.0f) {
            exhale_off_timer_s_ = std::max(0.0f, exhale_off_timer_s_ - kStreamDtSec);
        }
        if (refractory_dip_timer_s_ > 0.0f) {
            refractory_dip_timer_s_ = std::max(0.0f, refractory_dip_timer_s_ - kStreamDtSec);
        }

        out.in_inhale_peak_crest = (inhale_crest_timer_s_ > 0.0f);
        out.in_exhale_off_flare  = (exhale_off_timer_s_ > 0.0f);
        out.in_refractory_dip    = (refractory_dip_timer_s_ > 0.0f);
        out.in_afterglow_valley  = in_afterglow_valley_;
        prev_breath_wave_        = w;

        updateOrnsteinUhlenbeck();
        // Character (0 Layered .. 1 Buzz): toward Buzz, stochastic drift fades with the support voices
        const float character = safeClampFloat(macro.character_0_1, 0.0f, 1.0f, 0.0f);
        const float ou = macro.jitter_enabled ? ou_noise_ * (1.0f - character) : 0.0f;   // host `jitter_en` gates drift
        out.doublet_mask    = 0u;
        out.pulse_floor_pct = static_cast<uint8_t>(std::lround(safeClampFloat(macro.pulse_floor_0_1, 0.0f, 0.90f, 0.0f) * 100.0f));

        ResolvedVoiceTargets& v0 = out.voices[0];
        ResolvedVoiceTargets& v1 = out.voices[1];
        ResolvedVoiceTargets& v2 = out.voices[2];
        float steer_bias = 0.0f;

        if (out.synth_source == SYNTH_SOURCE_PAIRED_DIRECT_VOICES) {
            if (macro.direct_engine2) {
                synthesizeDirectVoicesEngine2(macro, gatekeeper, out, t_sec);
                return;
            }
            for (int i = 0; i < 3; ++i) {
                out.voices[i] = makeVoice(
                    macro.direct_voices[i].amplitude_norm,
                    macro.direct_voices[i].carrier_freq_hz,
                    macro.direct_voices[i].pulse_freq_hz,
                    macro.direct_voices[i].pulse_width_cycles,
                    macro.direct_voices[i].pulse_rise_cycles
                );
                for (int c = 0; c < 4; ++c) {
                    out.voices[i].electrodes[c] = safeClampFloat(macro.direct_voices[i].electrodes[c], 0.0f, 1.0f, (c < 2) ? 1.0f : 0.0f);
                }
            }
            float desired_steer = safeClampFloat(macro.direct_steer_2nd_harm_ratio * steer_polarity_sign_, -0.50f, 0.50f, 0.0f);
            out.steer_2nd_harm_ratio = applySteerSlewLimit(desired_steer, out.armed, out.spatial_mode == SPATIAL_BILATERAL_OCULAR_PENDULUM);
            applyIsoSensationAndCeiling(gatekeeper, out, false);
            applyPerVoiceElectrodeSlewLimit(macro, out);
            enforcePowerCap(out);
            computeDutyAndRateTelemetry(out);
            return;
        }

        out.area_cm2  = safeClampFloat(macro.elec_area_cm2, 0.25f, 64.0f, 10.0f);
        for (int c = 0; c < 4; ++c) {
            static constexpr float kDefPadAreas[4] = {10.0f, 18.0f, 22.0f, 18.0f};
            out.pad_area_cm2[c] = safeClampFloat(macro.pad_area_cm2[c], 0.25f, 64.0f, kDefPadAreas[c]);
        }
        out.shannon_k = safeClampFloat(macro.shannon_k, 0.94f, 2.0f, 1.55f);
        out.contraction_k = -1;
        // v3 Climax Profile mode orchestration (Stage 1 Wind-Up / Stage 2 Summit / Stage 3 Landing)
        const uint8_t cx_prof = static_cast<uint8_t>(macro.climax_profile % CLIMAX_PROFILE_COUNT);
        const float cx_prog   = safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.5f);
        auto resolveClimaxMode = [&](uint8_t base_mode) -> uint8_t {
            if (out.climax_stage == CLIMAX_STAGE_1_SPINAL_WINDUP) {
                if (cx_prof == CLIMAX_PROFILE_ROLLING_MULTI_SUMMIT) {
                    return (cx_prog < 0.45f) ? MODE_KRAUSE_HARMONIC_TIDE : MODE_THETA_BURST_SPINAL_WINDUP;
                }
                if (cx_prof == CLIMAX_PROFILE_REFLEX_OVERDRIVE) {
                    return (cx_prog < 0.45f) ? MODE_SACRAL_REFLEX_DRIVER : MODE_PULSED_TRI_ZONE_WINDUP;
                }
                // Phasic Expulsion & Autonomous Edge-Surf: Theta-Burst -> Pulsed Tri-Zone Wind-Up
                return (cx_prog < 0.50f) ? MODE_THETA_BURST_SPINAL_WINDUP : MODE_PULSED_TRI_ZONE_WINDUP;
            }
            if (out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT) {
                return MODE_SYSTOLIC_EXPULSION_WAVE;
            }
            if (out.climax_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) {
                return MODE_EXHALE_PARASYMPATHETIC_VELVET;
            }
            return base_mode;
        };
        if (macro.engine == 2 || (macro.test_hz > 1.0f && macro.test_ma > 0.0f)) {
            uint8_t mode2 = resolveClimaxMode(macro.receptor_mode_id % MODE_COUNT);
            synthesizeEngine2(macro, gatekeeper, out, mode2, t_sec, w, b01, dadt, quad_w, breath_omega, character,
                              climax_windup_or_summit);
            return;
        }

        uint8_t mode_id = resolveClimaxMode(macro.receptor_mode_id % MODE_COUNT);
        // Engine 1 device-side crossfade: the old pattern plays into a smooth 60 % dip, the new one rises out of it
        // (the multi-voice designs are too different to blend parameter-wise without spurious bursts).
        float xf1_gain = 1.0f;
        bool  xf1_active = false;
        {
            uint8_t xf_from = mode_id;
            const float xa = stepModeCrossfade(mode_id, macro.crossfade_s, &xf_from);
            if (xa < 1.0f && xf_from != mode_id) {
                xf1_active = true;
                xf1_gain = 1.0f - 0.60f * std::sin(kPi * xa);
                if (xa < 0.5f) mode_id = xf_from;
            }
        }

        switch (mode_id) {
            case MODE_KRAUSE_HARMONIC_TIDE: {
                constexpr float kLead20Rad = 20.0f * kDegToRad;
                float w_lead20   = std::clamp(w * std::cos(kLead20Rad) + quad_w * std::sin(kLead20Rad), -1.0f, 1.0f);
                float b01_lead20 = 0.5f * (w_lead20 + 1.0f);
                float env_tide   = 0.80f + 0.20f * b01;
                // v4 recruitment retune: one dominant Krause train (86%) in the 500-720 Hz carrier sweet spot with a
                // sharp 1.5-cycle attack and a 7-cycle plateau; the 14 Hz deep tide and the shimmer stay as overtones.
                v0 = makeVoice(0.08f * env_tide, 540.0f, 14.0f, 7.0f, 1.5f);
                float f_krause = 42.0f + 36.0f * b01_lead20 + 2.5f * ou;
                v1 = makeVoice(0.86f * env_tide, 680.0f, f_krause, 7.0f, 1.5f);
                v2 = makeVoice(0.06f * env_tide, 1050.0f, f_krause * kPhi * 0.5f, 5.5f, 2.5f);
                steer_bias = (-0.40f + 1.10f * b01) * 0.35f;
                break;
            }
            case MODE_TRKB_RET_BIOMIMETIC_PSTH: {
                // Item 21: 80-98% inhale-apex dA/dt dynamic surge. The 350 ms exhale-onset OFF flare (+25% V3
                // amplitude, applied post-limiter so it is not normalised away) fires right after the apex crest.
                float acr_boost   = std::clamp(0.12f * dadt, -0.06f, 0.14f);
                float apex_surge  = (b01 >= 0.80f && b01 <= 0.98f && dadt > 0.0f) ? (0.15f * std::min(1.0f, dadt)) : 0.0f;
                float apex_jitter = (w > 0.70f) ? (3.5f * ou) : 0.0f;
                v0 = makeVoice(0.22f, 380.0f, 22.0f, 6.0f, 3.0f);
                v1 = makeVoice(0.38f, 680.0f, 38.0f + 26.0f * b01 + apex_jitter, 6.0f, 2.8f);
                float psth_amp  = std::clamp(0.22f + acr_boost + apex_surge, 0.12f, 0.45f);
                float psth_freq = out.in_exhale_off_flare
                                      ? (110.0f + 40.0f * b01)
                                      : (90.0f + 60.0f * b01 + apex_jitter);
                v2 = makeVoice(psth_amp, 1200.0f, psth_freq, 4.5f, 2.0f);
                steer_bias = (out.in_exhale_off_flare ? +0.85f : (0.35f + 0.50f * b01)) * 0.35f;
                break;
            }
            case MODE_MEISSNER_RA1_FLUTTER: {
                float env = 0.85f + 0.15f * b01;
                v0 = makeVoice(0.27f * env, 350.0f, 18.0f, 5.5f, 2.5f);
                v1 = makeVoice(0.55f * env, 580.0f, 24.0f + 26.0f * b01, 6.0f, 2.8f);
                v2 = makeVoice(0.18f * env, 880.0f, 12.0f, 5.0f, 2.2f);
                steer_bias = (0.75f * std::sin(kTwoPi * 1.5f * t_sec)) * 0.35f;
                break;
            }
            case MODE_PHANTOM_CARESS_SALTATION: {
                float env = 0.78f + 0.22f * b01;
                v0 = makeVoice(0.20f * env, 750.0f, 35.0f, 5.5f, 2.0f);
                v1 = makeVoice(0.45f * env, 1150.0f, 52.0f, 5.0f, 2.0f);
                v2 = makeVoice(0.35f * env, 1550.0f, 68.0f, 4.5f, 1.8f);
                steer_bias = (0.70f * std::sin(kTwoPi * 0.35f * t_sec)) * 0.35f;
                break;
            }
            case MODE_THREE_PHASE_DEEP_VORTEX: {
                float env = 0.84f + 0.16f * b01;
                v0 = makeVoice(0.30f * env, 680.0f, 50.0f + 12.0f * b01, 6.0f, 2.2f);
                v1 = makeVoice(0.42f * env, 1100.0f, 56.0f + 12.0f * b01, 5.5f, 2.0f);
                v2 = makeVoice(0.28f * env, 1450.0f, 62.0f + 6.0f * b01, 5.0f, 2.0f);
                steer_bias = 0.0f;
                break;
            }
            case MODE_ISOCHRONIC_PACKET_LOCK: {
                float krause_amp   = 0.26f + 0.26f * b01;
                float pacinian_amp = 0.26f + 0.26f * (1.0f - b01);
                v0 = makeVoice(0.18f,        400.0f,  28.0f, 6.0f, 3.0f);
                v1 = makeVoice(krause_amp,   680.0f,  45.0f + 27.0f * b01, 6.0f, 2.8f);
                v2 = makeVoice(pacinian_amp, 1350.0f, 85.0f + 25.0f * (1.0f - b01), 6.0f, 2.5f);
                steer_bias = (0.65f * w) * 0.35f;
                break;
            }
            case MODE_EXHALE_PARASYMPATHETIC_VELVET: {
                // Item 20: Gate V3 shimmer on active exhale (dadt <= 0) and bound Stage 3 Afterglow V2 to 34-52 Hz with V3 disabled
                float exhale_env = 1.0f - b01;
                const bool is_stage3_afterglow = (out.climax_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING);
                float v1_freq = is_stage3_afterglow
                                    ? (34.0f + 18.0f * exhale_env)
                                    : (34.0f + 36.0f * exhale_env);
                v0 = makeVoice(0.25f + 0.10f * exhale_env, 360.0f, 12.0f, 6.5f, 3.2f);
                v1 = makeVoice(0.22f + 0.28f * exhale_env, 640.0f, v1_freq, 6.5f, 3.0f);
                v2 = (!is_stage3_afterglow && exhale_env > 0.55f && dadt <= 0.0f)
                         ? makeVoice(0.15f * ((exhale_env - 0.55f) / 0.45f), 920.0f, 52.0f, 5.5f, 2.5f)
                         : makeDisabledVoice();
                steer_bias = (-0.55f + 1.10f * exhale_env) * 0.35f;
                break;
            }
            case MODE_FRACTAL_OCEAN_DRIFT: {
                float f0 = 38.0f + 14.0f * b01 + 3.0f * ou;
                v0 = makeVoice(0.34f, 440.0f, f0, 6.0f, 3.0f);
                v1 = makeVoice(0.34f, 660.0f, f0 * kSqrt2, 6.5f, 3.0f);
                v2 = makeVoice(0.32f, 990.0f, std::min(140.0f, f0 * kPhi), 6.0f, 2.5f);
                steer_bias = (0.60f * std::sin(t_sec * kSqrt2)) * 0.35f;
                break;
            }
            case MODE_AROUSAL_GATEKEEPER_TEASE: {
                v0 = makeVoice(0.75f, 760.0f, 20.0f, 6.0f, 1.8f);
                v1 = makeVoice(0.25f, 1450.0f, 70.0f, 4.5f, 1.8f);
                v2 = makeDisabledVoice();
                steer_bias = 0.20f * w;
                break;
            }
            case MODE_ROOT_HOLD_TIP_SHIMMER: {
                v0 = makeVoice(0.55f, 740.0f, 20.0f, 6.0f, 1.8f);
                v1 = makeVoice(0.45f, 1600.0f, 70.0f, 4.5f, 1.8f);
                v2 = makeDisabledVoice();
                steer_bias = 0.15f * w;
                break;
            }
            case MODE_SACRAL_REFLEX_DRIVER: {
                float weave    = 0.5f + 0.5f * std::sin(kTwoPi * 0.15f * t_sec);
                float f_sacral = std::clamp(33.0f + 5.0f * b01 + 2.0f * weave, 33.0f, 40.0f);
                float env      = 0.85f + 0.15f * b01;
                v0 = makeVoice(0.90f * env, 760.0f, f_sacral, 6.0f, 1.5f);
                v1 = makeVoice(0.10f * env, 1050.0f, f_sacral, 5.0f, 1.5f);
                v2 = makeDisabledVoice();
                out.doublet_mask = (macro.m8_variant == 1) ? 0x01u : 0x00u;
                steer_bias = ((b01 > 0.6f) ? +0.75f : -0.55f) * 0.175f;
                break;
            }
            case MODE_BULBOCAVERNOSUS_THROB: {
                float f_hypo = 10.0f + 8.0f * b01;
                float env    = 0.82f + 0.18f * b01;
                v0 = makeVoice(0.88f * env, 650.0f, f_hypo,             8.0f, 1.5f);
                v1 = makeVoice(0.12f * env, 720.0f, 16.0f + 6.0f * b01, 7.0f, 1.5f);
                v2 = makeDisabledVoice();
                steer_bias = -0.80f * 0.35f;
                break;
            }
            case MODE_THETA_BURST_SPINAL_WINDUP: {
                float env = 0.85f + 0.15f * b01;
                v0 = makeVoice(0.40f * env, 750.0f, 33.0f, 5.5f, 1.5f);
                v1 = makeVoice(0.35f * env, 1200.0f, 78.0f, 4.5f, 1.5f);
                v2 = makeVoice(0.25f * env, 1550.0f, 82.0f, 4.0f, 1.5f);
                steer_bias = 0.25f * w;
                break;
            }
            case MODE_PULSED_TRI_ZONE_WINDUP: {
                float macro_env = 1.0f;
                if (out.climax_stage == CLIMAX_STAGE_1_SPINAL_WINDUP) {
                    float prog = safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.5f);
                    float f_macro = 0.12f + (0.58f - 0.12f) * prog;
                    windup_macro_phase_ += f_macro * kStreamDtSec;
                    if (windup_macro_phase_ >= 1.0f) windup_macro_phase_ -= 1.0f;
                    macro_env = 0.75f + 0.25f * (0.5f * (1.0f - std::cos(kTwoPi * windup_macro_phase_)));
                }
                v0 = makeVoice(0.31f * macro_env, 750.0f,  33.0f,               6.0f, 1.5f);
                v1 = makeVoice(0.33f * macro_env, 1300.0f, 66.0f,               5.0f, 2.0f);
                v2 = makeVoice(0.36f * macro_env, 1600.0f, 78.0f + 14.0f * b01, 4.5f, 1.8f);
                steer_bias = (0.55f * w) * 0.35f;
                break;
            }
            case MODE_SYSTOLIC_EXPULSION_WAVE:
            default: {
                // Mode 12 contraction cadence, always inside the physiological 0.85-1.15 Hz band:
                //  - Stage 2 Summit: accelerates with stage progress 0.85 -> 1.15 Hz (peak at 65% of the stage), then
                //    settles to ~1.00 Hz (same arc as the HypnoStation Coyote engine), plus a +/-0.04 Hz breath lock.
                //  - Mode 12 outside the climax arc: breath-locked 0.85 Hz (exhale trough) -> 1.15 Hz (inhale apex).
                float rhythm_hz;
                if (out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT) {
                    const float prog = safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.5f);
                    const float arc  = (prog <= 0.65f) ? (prog / 0.65f) : (1.0f - ((prog - 0.65f) / 0.35f) * 0.5f);
                    rhythm_hz = 0.85f + 0.30f * arc + 0.04f * w;
                } else {
                    rhythm_hz = 0.85f + 0.30f * b01;
                }
                rhythm_hz = std::clamp(rhythm_hz, 0.80f, 1.20f);
                climax_phase_ += rhythm_hz * kStreamDtSec;
                if (climax_phase_ >= 1.0f) climax_phase_ -= 1.0f;
                float crest = 0.5f * (1.0f - std::cos(kTwoPi * climax_phase_));
                // v4: the 33 Hz contraction anchor moves to 560 Hz and fires a phase-locked doublet (5.5-cycle bursts
                // so the pair fits the 30 ms period).
                v0 = makeVoice(0.28f + 0.02f * crest, 560.0f,  33.0f,                5.5f, 1.5f);
                out.doublet_mask = 0x01u;
                v1 = makeVoice(0.28f + 0.10f * crest, 640.0f,  33.0f + 35.0f * crest, 6.5f, 3.0f);
                v2 = makeVoice(0.16f + 0.16f * crest, 1250.0f, 64.0f + 14.0f * crest, 5.5f, 2.5f);
                steer_bias = (-0.80f + 1.70f * crest) * 0.35f;
                break;
            }
        }

        if (macro.anti_habituation_events_en && !climax_windup_or_summit) {
            if (out.in_afterglow_valley) {
                float f_ag = 32.0f + 10.0f * b01;
                v0.amplitude_norm *= 0.80f;
                v1.amplitude_norm *= 0.80f;
                v2.amplitude_norm *= 0.80f;
                // Item 20: Preserve Mode 9 strict <= 25 Hz sympathetic frequency lock and disabled V3 during afterglow
                if (mode_id == MODE_HYPOGASTRIC_SYMPATHETIC_THROB) {
                    v0.pulse_freq_hz = std::min(25.0f, v0.pulse_freq_hz);
                    v1.pulse_freq_hz = std::min(25.0f, v1.pulse_freq_hz);
                    v2               = makeDisabledVoice();
                } else {
                    v0.pulse_freq_hz = 0.5f * (v0.pulse_freq_hz + 32.0f);
                    v1.pulse_freq_hz = f_ag;
                    if (v2.amplitude_norm > 0.001f) v2.pulse_freq_hz = std::min(v2.pulse_freq_hz, 42.0f);
                }
            }
            // Refractory dip and inhale crest are applied post-limiter (see below) so share normalisation and the
            // slow baseline slew limiter cannot cancel or smear them.
        }

        const bool e1_beat_on = ((macro.ev_pack / 26) % 26) > 0;
        if (((macro.event_flags & FLAG_AUDIO_TRANSIENT_ACCENT) || macro.beat_event_seq != e1_last_beat_seq_) && e1_beat_on) {
            audio_accent_timer_s_ = 0.135f;
        }
        e1_last_beat_seq_ = macro.beat_event_seq;
        if (audio_accent_timer_s_ > 0.0f) {
            audio_accent_timer_s_ = std::max(0.0f, audio_accent_timer_s_ - kStreamDtSec);
        }
        float audio_mod = 1.0f;
        if (std::isfinite(macro.audio_couple_depth) && macro.audio_couple_depth > 0.001f &&
            std::isfinite(macro.audio_rms_0_1)) {
            float depth = std::clamp(macro.audio_couple_depth, 0.0f, 0.35f);
            float rms   = std::clamp(macro.audio_rms_0_1, 0.0f, 1.0f);
            audio_mod  *= (1.0f - 0.5f * depth + depth * rms);
        }
        if (std::isfinite(macro.isochronic_couple_depth) && macro.isochronic_couple_depth > 0.001f &&
            std::isfinite(macro.isochronic_phase_mod)) {
            float idepth = std::clamp(macro.isochronic_couple_depth, 0.0f, 0.25f);
            float iphase = std::clamp(macro.isochronic_phase_mod, -1.0f, 1.0f);
            audio_mod   *= (1.0f + idepth * iphase);
        }
        if (audio_accent_timer_s_ > 0.0f) {
            audio_mod *= 1.12f;
            if (mode_id != MODE_HYPOGASTRIC_SYMPATHETIC_THROB && v2.amplitude_norm > 0.001f) {
                v2.pulse_freq_hz = std::min(150.0f, v2.pulse_freq_hz * 1.10f);
            }
        }
        audio_mod = std::clamp(audio_mod, 0.50f, 1.35f);

        bool stutter_fired = (((macro.event_flags & FLAG_STUTTER_TICK) != 0) ||
                              (macro.stutter_event_seq != last_stutter_seq_)) && (macro.ev_pack % 26) > 0;
        last_stutter_seq_ = macro.stutter_event_seq;
        if (stutter_fired) {
            // Item 20: Preserve Mode 9 <= 25 Hz lock and V3 disabled even when stutter fires
            if (mode_id == MODE_HYPOGASTRIC_SYMPATHETIC_THROB) {
                v1.amplitude_norm = std::min(1.0f, v1.amplitude_norm + 0.15f);
                v1.pulse_freq_hz  = std::min(25.0f, v1.pulse_freq_hz);
                v2                = makeDisabledVoice();
            } else {
                v2.amplitude_norm = std::min(1.0f, v2.amplitude_norm + 0.20f);
                v2.pulse_freq_hz  = std::max(v2.pulse_freq_hz, 95.0f);
            }
            steer_bias = +0.90f * 0.35f;
        }

        if (character > 0.001f) {
            applyCharacter(out.voices, character);
            steer_bias *= (1.0f - 0.6f * character);   // steadier, less polarity sway toward Buzz
        }
        applyTexture(out.voices, macro.texture_0_1);

        float pan   = safeClampFloat(macro.spatial_pan, -1.0f, 1.0f, 0.0f);
        float pan_x = safeClampFloat(macro.spatial_pan_x, -1.0f, 1.0f, 0.0f);
        float pan_y = safeClampFloat(macro.spatial_pan_y, -1.0f, 1.0f, 0.0f);
        if (out.spatial_mode == SPATIAL_BILATERAL_OCULAR_PENDULUM) {
            // Pendulum on 3P/4P: the ocular pan sweeps the current vector Anterior (A) <-> Posterior (B/C | C/D)
            pan_y = std::clamp(pan_y + pan, -1.0f, 1.0f);
        }

        float raw_steer = 0.0f;
        applySpatialRoutingAndElectrodes(out.topology, out.spatial_mode, mode_id, w, b01, pan, steer_bias, v0, v1, v2, raw_steer);
        // Item 21: In Mode 4 (Meissner RA1 Flutter) on 3P/4P topologies, apply 1.5 Hz circular A->B->C->D spatial orbit on V2
        if (mode_id == MODE_MEISSNER_RA1_FLUTTER &&
            (out.topology == TOPOLOGY_3P_STAR || out.topology == TOPOLOGY_4P_TETRA)) {
            const int n_elec = (out.topology == TOPOLOGY_4P_TETRA) ? 4 : 3;
            for (int c = 0; c < n_elec; ++c) {
                float angle = kTwoPi * 1.5f * t_sec - (kTwoPi * static_cast<float>(c)) / static_cast<float>(n_elec);
                v1.electrodes[c] = std::clamp(0.20f + 0.80f * (0.5f + 0.5f * std::cos(angle)), 0.20f, 1.0f);
            }
            if (n_elec == 3) v1.electrodes[3] = 0.0f;
        }
        applyPan2DOverlay(out.topology, pan_x, pan_y, v0, v1, v2);
        out.steer_2nd_harm_ratio = applySteerSlewLimit(
            raw_steer * steer_polarity_sign_,
            out.armed,
            out.spatial_mode == SPATIAL_BILATERAL_OCULAR_PENDULUM
        );

        const bool preserve_v0_anchor = (mode_id == MODE_PUDENDAL_KRAUSE_CLIMAX_BURST);
        applyIsoSensationAndCeiling(gatekeeper, out, preserve_v0_anchor);
        limitShareFallsDuringCrossfade(out, xf1_active);
        applyPerVoiceElectrodeSlewLimit(macro, out);
        // Fast modulation AFTER the slow baseline slew limiter (audio / isochronic coupling, 220 ms inhale crest,
        // 250 ms refractory dip, Mode 2 350 ms OFF flare). These may lift the voice sum above the output power
        // level, but enforcePowerCap() (and the STM32 peak bound) guarantee it never exceeds the user's power cap.
        float crest_gain = 1.0f;
        float dip_gain   = 1.0f;
        if (macro.anti_habituation_events_en && !climax_windup_or_summit) {
            if (out.in_refractory_dip) {
                dip_gain = 0.72f;
            } else if (out.in_inhale_peak_crest && macro.crest_enabled) {
                const float u = std::clamp((kInhaleCrestDurationS - inhale_crest_timer_s_) / kInhaleCrestDurationS, 0.0f, 1.0f);
                crest_gain = 1.0f + 0.08f * std::sin(kPi * u);   // smooth raised crest, +8% at its centre
            }
        }
        const bool  mode2_flare = (mode_id == MODE_TRKB_RET_BIOMIMETIC_PSTH) && out.in_exhale_off_flare && macro.crest_enabled;
        const float common_gain = audio_mod * crest_gain * dip_gain * xf1_gain;
        for (int i = 0; i < 3; ++i) {
            const float g = common_gain * ((i == 2 && mode2_flare) ? 1.25f : 1.0f);
            if (std::abs(g - 1.0f) > 1e-4f) {
                out.voices[i].amplitude_norm = std::max(0.0f, out.voices[i].amplitude_norm * g);
            }
        }
        enforcePowerCap(out);
        if (macro.anti_habituation_events_en && macro.jitter_enabled) {
            if (mode_id == MODE_STOCHASTIC_ANTI_HABITUATION) {
                out.interval_random_pct = 6u;
            } else if (mode_id == MODE_TRKB_RET_BIOMIMETIC_PSTH) {
                out.interval_random_pct = 4u;
            } else if (mode_id == MODE_MEISSNER_RA1_FLUTTER || mode_id == MODE_DUAL_AFFERENT_WEAVE) {
                out.interval_random_pct = 3u;
            } else {
                out.interval_random_pct = 0u;
            }
        } else {
            out.interval_random_pct = 0u;
        }
        if (character > 0.001f && out.interval_random_pct > 0u) {
            out.interval_random_pct = static_cast<uint8_t>(std::lround(out.interval_random_pct * (1.0f - character)));
        }
        computeDutyAndRateTelemetry(out);
    }

private:
    uint32_t tick_count_                  = 0;
    uint32_t prng_state_                  = 0xA53C9E4Du;
    float    ou_noise_                    = 0.0f;
    float    climax_phase_                = 0.0f;
    float    windup_macro_phase_          = 0.0f;
    float    prev_breath_wave_            = 0.0f;
    bool     exhale_off_armed_            = false;
    bool     trough_dip_armed_            = false;
    float    inhale_crest_timer_s_        = 0.0f;
    float    exhale_off_timer_s_          = 0.0f;
    bool     flare_pending_               = false;
    float    last_trough_t_s_             = -1.0f;
    float    measured_breath_period_s_    = 10.0f;
    float    effective_breath_period_s_   = 10.0f;
    static constexpr float kInhaleCrestDurationS    = 0.220f;
    static constexpr float kExhaleOffFlareDurationS = 0.350f;
    float    refractory_dip_timer_s_      = 0.0f;
    float    audio_accent_timer_s_        = 0.0f;
    uint32_t breath_cycle_count_          = 0;
    bool     in_afterglow_valley_         = false;
    uint16_t last_stutter_seq_            = 0;
    float    standalone_breath_phase_     = 0.0f;
    float    prev_steer_ratio_            = 0.0f;
    float    steer_polarity_sign_         = +1.0f;
    float    prev_voice_amp_amps_[3]      = {0.0f, 0.0f, 0.0f};
    float    prev_voice_elec_amps_[3][4]  = {};

public:
    // =============================================================================================================
    // Engine 2: HypnoStation Ideal Output Specification v2 (research-based). See the v2 spec text for the rationale.
    // =============================================================================================================
    enum V2Class : uint8_t { V2_TEXTURE = 0, V2_REFLEX = 1, V2_CLIMAX = 2 };

    // Level curve u (0..1 of the 0..200 scale) -> Q0 (uC). Calibrated: C1 power law g = A u^(1/b) + B through the three spec 6.2 anchors
    // (Q_det at u = 0+, Q_comf at u = 0.5, Q_max at u = 1) with a linear toe below u0 = 0.15; uncalibrated: linear
    // between the mA calibration expressed at 700 Hz (identical to the engine-1 mA mapping for a 700 Hz voice).
    struct V2Curve {
        float q_det = 0.0f, q_max = 0.0f, b = 1.0f, A = 1.0f, B = 0.0f, s = 1.0f, u0 = 0.15f;
        float u_max = 1.0f;   // level position (0..1 of the 0..200 scale) of Q_max; the curve continues smoothly above it
        bool  power_law = false;
        float g(float u) const {   // u here is the normalised position v = level / u_max
            u = std::clamp(u, 0.0f, 4.0f);
            if (!power_law) return u;
            if (u < u0) return s * u;
            return A * std::pow(u, 1.0f / b) + B;
        }
        float eval(float u) const {
            if (u <= 0.0f) return 0.0f;
            return q_det + (q_max - q_det) * g(u / std::max(0.02f, u_max));
        }
        void build(float b_in) {
            b = std::clamp(b_in, 0.5f, 3.0f);   // b > 1: concave (power law); b < 1: anchors put Q_comf low -> convex
            const float ib = 1.0f / b;
            const float p0 = std::pow(u0, ib);
            A = 1.0f / (1.0f - p0 * (1.0f - ib));   // g(1) = 1
            B = A * p0 * (ib - 1.0f);               // value match at u0 (g(0) = 0 through the toe)
            s = A * ib * std::pow(u0, ib - 1.0f);   // slope match at u0 (C1)
        }
    };
    static V2Curve makeV2Curve(float q_det, float q_comf, float q_max, float u_comf = 0.375f, float u_max = 0.75f) {
        V2Curve c;
        c.q_det = q_det;
        c.q_max = q_max;
        c.power_law = true;
        c.u_max = std::clamp(u_max, 0.02f, 1.0f);
        const float vc = std::clamp(u_comf / c.u_max, 0.05f, 0.95f);   // comfort position relative to Q_max's
        const float t = (q_comf - q_det) / std::max(1e-6f, q_max - q_det);
        float lo = 0.5f, hi = 3.0f;
        c.build(hi);
        if (t >= c.g(vc)) return c;
        c.build(lo);
        if (t <= c.g(vc)) return c;
        for (int i = 0; i < 28; ++i) {
            const float mid = 0.5f * (lo + hi);
            c.build(mid);
            if (c.g(vc) < t) lo = mid; else hi = mid;
        }
        c.build(0.5f * (lo + hi));
        return c;
    }
    const V2Curve& getV2Curve() const { return v2_curve_; }

    enum V3Contour : uint8_t {
        V3_CONTOUR_FLAT         = 0,
        V3_CONTOUR_VELVET_SWELL = 1, // [0.60, 0.85, 1.00]
        V3_CONTOUR_TEARDROP     = 2, // [1.00, 0.78, 0.58]
        V3_CONTOUR_PEARL        = 3  // [0.70, 1.00, 0.70]
    };

    struct V2Shape {
        bool    fill = false;
        uint8_t anchor = 0, fills = 1, mult = 1;
        float   gap_ms = 4.0f;
        float   fall = 1.0f;      // Rule 3: ~1-cycle fall
        float   jitter = 0.0f;    // v3: bounded 1/f pink-noise wander excursion (< 8% adjacent step)
        uint8_t contour = V3_CONTOUR_FLAT;
        bool    cit_onset = false; // v3: Catch-Like Inducing Train 5 ms onset doublet on Perineum C
        bool    pink_wander = true;
        bool    accent = false;
        uint16_t pf() const {
            const uint32_t fl  = static_cast<uint32_t>(std::clamp<int>(fills, 1, 4) - 1);
            const uint32_t mu  = static_cast<uint32_t>(std::clamp<int>(mult, 1, 4) - 1);
            const uint32_t gp  = static_cast<uint32_t>(std::clamp<long>(std::lround((gap_ms - 2.5f) / 0.5f), 0L, 7L));
            uint32_t fa = 0u;
            if (fall > 0.01f) fa = (fall < 0.875f) ? 2u : ((fall < 1.25f) ? 1u : 3u);
            return static_cast<uint16_t>((fill ? 1u : 0u) | (fl << 1) | (mu << 3) | (gp << 5) | (fa << 8));
        }
        uint16_t cf() const {
            const uint32_t j   = static_cast<uint32_t>(std::clamp<long>(std::lround(jitter / 0.05f), 0L, 7L));
            const uint32_t cnt = static_cast<uint32_t>(contour & 3u);
            const uint32_t cit = cit_onset ? (1u << 5) : 0u;
            const uint32_t acc = accent ? (1u << 6) : 0u;
            const uint32_t anc = static_cast<uint32_t>(anchor & 3u) << 7;
            const uint32_t pnk = pink_wander ? (1u << 9) : 0u;
            return static_cast<uint16_t>(j | (cnt << 3) | cit | acc | anc | pnk);
        }
    };

    // v3 Priority 5: Curved-Pad Peel Sting Guard & Hydrogel Wetting-In Compensation for 2"x2" TENS hydrogel pads.
    struct PadContactMonitor {
        float   z_base[4]        = {0.0f, 0.0f, 0.0f, 0.0f};
        float   phase_base[4]    = {0.0f, 0.0f, 0.0f, 0.0f};
        bool    baseline_set[4]  = {false, false, false, false};
        float   warmup_s[4]      = {0.0f, 0.0f, 0.0f, 0.0f};
        uint8_t peel_state[4]    = {0, 0, 0, 0};     // 0=OK, 1=WARN (+25..60% dZ), 2=MUTE (>+80% dZ)
        float   peel_gain[4]     = {1.0f, 1.0f, 1.0f, 1.0f};
        float   wetting_s        = 0.0f;
        float   wetting_boost_hz = 0.0f;
        float   prev_phase_avg   = 0.0f;
        float   phase_vel_ema    = 0.0f;
        // Skin impedance depends on current density (it falls as the current rises), so a baseline is only
        // comparable at the level it was taken at. i_base = the pad's current before this guard's own derating.
        float   i_base[4]        = {0.0f, 0.0f, 0.0f, 0.0f};
        bool    prev_enabled     = false;
        bool    prev_armed       = false;
        int     prev_topo        = -1;
        int     prev_mode_id     = -1;
        int     prev_spatial_id  = -1;
        int     prev_climax_stg  = -1;
        bool    prev_tip_lock    = false;
        float   prev_pan_x       = 0.0f;
        float   prev_pan_y       = 0.0f;
        float   rebaseline_s     = 0.0f;            // 2.5 s settle window on mode/spatial/pan/tip-lock changes
        float   warn_hold_s[4]   = {0.0f, 0.0f, 0.0f, 0.0f};

        void resetPads() {
            for (int i = 0; i < 4; ++i) {
                z_base[i] = 0.0f; phase_base[i] = 0.0f; baseline_set[i] = false; i_base[i] = 0.0f;
                warmup_s[i] = 0.0f; peel_state[i] = 0; peel_gain[i] = 1.0f; warn_hold_s[i] = 0.0f;
            }
        }
        void reset() {
            resetPads();
            wetting_s = 0.0f; wetting_boost_hz = 0.0f; prev_phase_avg = 0.0f; phase_vel_ema = 0.0f;
            prev_enabled = false; prev_armed = false; prev_topo = -1;
            prev_mode_id = -1; prev_spatial_id = -1; prev_climax_stg = -1;
            prev_tip_lock = false; prev_pan_x = 0.0f; prev_pan_y = 0.0f; rebaseline_s = 0.0f;
        }

        // hold = calibration test tone playing: its currents (up to the Max anchor) pull skin impedance down, so
        // nothing measured then may become the baseline for normal play.
        // Drive-vector context (mode/spatial/climax/tip_lock/pan) triggers a 2.5 s smooth re-baselining window so
        // STM32 3P impedance shifts caused by carrier-frequency or electrode-weight jumps never false-trip Peel Guard.
        void step(bool enabled, bool armed, ElectrodeTopology topo,
                  const float skin_r[4], const float skin_x[4], const float rms_amps[4], float dt, bool hold = false,
                  int mode_id = -1, int spatial_id = -1, int climax_stage = -1, bool tip_lock = false,
                  float pan_x = 0.0f, float pan_y = 0.0f) {
            const int n_pads = (topo == TOPOLOGY_2P_BIPOLAR) ? 2 : ((topo == TOPOLOGY_3P_STAR) ? 3 : 4);
            if (!enabled) {
                for (int c = 0; c < 4; ++c) { peel_state[c] = 0; peel_gain[c] = 1.0f; warn_hold_s[c] = 0.0f; }
                wetting_boost_hz = 0.0f;
                rebaseline_s = 0.0f;
                prev_enabled = false;
                prev_armed   = armed;
                return;
            }
            // Fresh baseline whenever the guard is switched on, output is (re)armed (pads may have been re-seated),
            // the electrode topology changes, or a calibration tone plays. Previously the baseline lived until reboot.
            if (!prev_enabled || (armed && !prev_armed) || static_cast<int>(topo) != prev_topo || hold) {
                resetPads();
                rebaseline_s = 0.0f;
                if (!prev_enabled || (armed && !prev_armed)) {
                    wetting_s = 0.0f; prev_phase_avg = 0.0f; phase_vel_ema = 0.0f;
                }
            } else if (armed && mode_id >= 0) {
                const float dpan = std::hypot(pan_x - prev_pan_x, pan_y - prev_pan_y);
                const bool ctx_changed =
                    (prev_mode_id >= 0 && mode_id != prev_mode_id) ||
                    (prev_spatial_id >= 0 && spatial_id != prev_spatial_id) ||
                    (prev_climax_stg >= 0 && climax_stage != prev_climax_stg) ||
                    (prev_mode_id >= 0 && tip_lock != prev_tip_lock) ||
                    (prev_mode_id >= 0 && dpan > 0.15f);
                if (ctx_changed) {
                    rebaseline_s = 2.5f;
                    for (int c = 0; c < 4; ++c) warn_hold_s[c] = 0.0f;
                }
            }
            prev_enabled    = true;
            prev_armed      = armed;
            prev_topo       = static_cast<int>(topo);
            if (mode_id >= 0) {
                prev_mode_id    = mode_id;
                prev_spatial_id = spatial_id;
                prev_climax_stg = climax_stage;
                prev_tip_lock   = tip_lock;
                prev_pan_x      = pan_x;
                prev_pan_y      = pan_y;
            }
            if (rebaseline_s > 0.0f) {
                rebaseline_s = std::max(0.0f, rebaseline_s - dt);
            }
            if (hold) return;
            const bool in_rebaseline = (rebaseline_s > 0.0f);
            float phase_sum = 0.0f;
            int   valid_cnt = 0;
            // Pre-compute per-pad relative dZ to detect 3P cross-coupling drive-vector shifts
            // (where one pad rises while the other two pads drop simultaneously by > 10%).
            float z_mags[4] = {0.0f, 0.0f, 0.0f, 0.0f};
            float dz_raw[4] = {0.0f, 0.0f, 0.0f, 0.0f};
            for (int c = 0; c < n_pads; ++c) {
                const float r = std::isfinite(skin_r[c]) ? skin_r[c] : 0.0f;
                const float x = std::isfinite(skin_x[c]) ? skin_x[c] : 0.0f;
                z_mags[c] = std::sqrt(r * r + x * x);
                if (baseline_set[c] && z_base[c] >= 60.0f && z_mags[c] >= 60.0f) {
                    dz_raw[c] = (z_mags[c] - z_base[c]) / z_base[c];
                }
            }
            for (int c = 0; c < 4; ++c) {
                if (c >= n_pads) { peel_state[c] = 0; peel_gain[c] = 1.0f; warn_hold_s[c] = 0.0f; continue; }
                const float r = std::isfinite(skin_r[c]) ? skin_r[c] : 0.0f;
                const float x = std::isfinite(skin_x[c]) ? skin_x[c] : 0.0f;
                const float i_rms = std::isfinite(rms_amps[c]) ? rms_amps[c] : 0.0f;
                const float z_mag = z_mags[c];
                const float phase = std::atan2(x, std::max(1.0f, r));
                const bool  has_valid_z = (r >= 60.0f && z_mag >= 60.0f && z_mag < 8000.0f && armed && i_rms >= 0.001f);
                if (!has_valid_z) {
                    // Gently relax gain when not actively measuring valid skin impedance
                    peel_gain[c] += std::clamp(1.0f - peel_gain[c], -0.5f * dt, 0.5f * dt);
                    warn_hold_s[c] = 0.0f;
                    if (peel_gain[c] > 0.95f) peel_state[c] = 0;
                    continue;
                }
                phase_sum += phase;
                valid_cnt++;
                // the pad's current without this guard's own derating (a mute must not look like a level change)
                const float i_cmd = i_rms / std::max(0.08f, peel_gain[c]);
                const float i_ratio = (i_base[c] > 1e-6f) ? (i_cmd / i_base[c]) : 1.0f;
                // Detect 3P drive-vector cross-coupling artifact: current pad rises mildly (< +50%) while BOTH other pads drop > 10%
                bool is_3p_vector_shift = false;
                if (n_pads == 3 && baseline_set[c] && dz_raw[c] > 0.0f && dz_raw[c] < 0.50f) {
                    int others_dropped = 0;
                    for (int o = 0; o < 3; ++o) {
                        if (o != c && baseline_set[o] && dz_raw[o] <= -0.10f) others_dropped++;
                    }
                    is_3p_vector_shift = (others_dropped >= 2);
                }
                if (!baseline_set[c] || i_ratio > 1.5f || i_ratio < (1.0f / 1.5f)) {
                    // first reading, or the commanded level moved by > 1.5x: re-anchor at this level
                    z_base[c]     = z_mag;
                    phase_base[c] = phase;
                    baseline_set[c] = true;
                    warmup_s[c]   = 0.0f;
                    i_base[c]     = i_cmd;
                    warn_hold_s[c] = 0.0f;
                } else if ((in_rebaseline || is_3p_vector_shift) && dz_raw[c] < 0.70f) {
                    // Mode/spatial/pan/tip-lock transition or 3P cross-coupling shift: fast re-baseline so apparent |Z|
                    // jumps (+40..50 Ohm) never trigger false peel warnings, while genuine >+70% open-circuit lifts still trip!
                    const float alpha = std::min(1.0f, dt / 0.40f);
                    z_base[c]     += (z_mag - z_base[c]) * alpha;
                    phase_base[c] += (phase - phase_base[c]) * alpha;
                    i_base[c]     += (i_cmd - i_base[c]) * alpha;
                    warn_hold_s[c] = 0.0f;
                } else {
                    warmup_s[c] = std::min(warmup_s[c] + dt, 1000.0f);
                    // Track downward hydrogel wetting-in drift quickly, and settle baseline during initial 10 s;
                    // NEVER chase upward peel spikes!
                    if (z_mag < z_base[c]) {
                        const float alpha = std::min(1.0f, dt / 8.0f);
                        z_base[c] += (z_mag - z_base[c]) * alpha;
                        phase_base[c] += (phase - phase_base[c]) * alpha;
                    } else if (warmup_s[c] < 10.0f && z_mag < z_base[c] * 1.15f) {
                        const float alpha = std::min(1.0f, dt / 4.0f);
                        z_base[c] += (z_mag - z_base[c]) * alpha;
                        phase_base[c] += (phase - phase_base[c]) * alpha;
                    } else if (z_mag < z_base[c] * 1.25f) {
                        // slow upward follow (60 s) inside the OK band, so gradual drift (pad drying, smaller
                        // level changes) cannot accumulate into a false peel; a real lift jumps > 25 % in seconds
                        const float alpha = std::min(1.0f, dt / 60.0f);
                        z_base[c] += (z_mag - z_base[c]) * alpha;
                        phase_base[c] += (phase - phase_base[c]) * alpha;
                        i_base[c] += (i_cmd - i_base[c]) * alpha;
                    }
                }
                const float dz = (z_mag - z_base[c]) / std::max(60.0f, z_base[c]);
                float target_gain = 1.0f;
                if (dz >= 0.80f) {
                    // Severe detachment (> +80% dZ): immediately soft-mute pad to prevent high-voltage corner sting
                    peel_state[c] = 2;
                    warn_hold_s[c] = 1.0f;
                    target_gain   = 0.08f;
                } else if (!in_rebaseline && dz >= 0.25f) {
                    // Moderate peel (+25%..+80% dZ): require brief 0.5 s persistence to reject single-frame transients
                    warn_hold_s[c] = std::min(warn_hold_s[c] + dt, 10.0f);
                    if (warn_hold_s[c] >= 0.50f) {
                        peel_state[c] = 1;
                        const float t_peel = std::clamp((dz - 0.25f) / 0.55f, 0.0f, 1.0f);
                        target_gain = std::clamp(1.0f / (1.0f + dz) * (1.0f - 0.55f * t_peel * t_peel), 0.15f, 0.85f);
                    } else {
                        peel_state[c] = 0;
                        target_gain   = 1.0f;
                    }
                } else {
                    peel_state[c] = 0;
                    warn_hold_s[c] = 0.0f;
                    target_gain   = 1.0f;
                }
                // Fast downward derate (protection), smooth upward recovery
                const float slew_dn = 2.5f * dt;
                const float slew_up = 0.6f * dt;
                peel_gain[c] = std::clamp(peel_gain[c] + std::clamp(target_gain - peel_gain[c], -slew_dn, slew_up), 0.08f, 1.0f);
            }

            // Hydrogel "Wetting-In" compensation: up to +150 Hz carrier boost during first 5-8 minutes while
            // stratum corneum hydrates and capacitive phase settles.
            if (armed && valid_cnt > 0) {
                const float ph_avg = phase_sum / static_cast<float>(valid_cnt);
                if (wetting_s <= 0.01f) prev_phase_avg = ph_avg;
                const float dph = std::abs(ph_avg - prev_phase_avg) / std::max(dt, 1e-3f);
                prev_phase_avg = ph_avg;
                phase_vel_ema  = 0.98f * phase_vel_ema + 0.02f * dph;
                wetting_s      = std::min(wetting_s + dt, 600.0f);
                const float time_decay  = std::clamp(1.0f - wetting_s / 420.0f, 0.0f, 1.0f); // 7 min decay
                const float phase_extra = std::clamp(phase_vel_ema * 8.0f, 0.0f, 1.0f) * std::clamp(1.0f - wetting_s / 600.0f, 0.0f, 1.0f);
                const float target_hz   = 150.0f * std::max(time_decay, phase_extra);
                wetting_boost_hz += std::clamp(target_hz - wetting_boost_hz, -25.0f * dt, 25.0f * dt);
            } else if (!armed) {
                wetting_boost_hz = std::max(0.0f, wetting_boost_hz - 40.0f * dt);
            }
        }
    };

    void stepImpedanceGuard(const HypnoMacroStateFrame& macro, bool armed,
                            const float skin_r[4], const float skin_x[4], const float rms_amps[4], float dt = kStreamDtSec) {
        const ElectrodeTopology topo = (macro.topology >= TOPOLOGY_2P_BIPOLAR && macro.topology <= TOPOLOGY_2X2_DUAL_BIPOLAR)
                                           ? static_cast<ElectrodeTopology>(macro.topology)
                                           : TOPOLOGY_2P_BIPOLAR;
        const bool cal_tone = std::isfinite(macro.test_hz) && std::isfinite(macro.test_ma) &&
                              macro.test_hz > 1.0f && macro.test_ma > 0.0f;
        pad_contact_.step(
            macro.peel_guard_en, armed, topo, skin_r, skin_x, rms_amps, dt, cal_tone,
            static_cast<int>(macro.receptor_mode_id), static_cast<int>(macro.spatial_mode_id),
            static_cast<int>(macro.climax_stage), macro.tip_lock_en,
            safeClampFloat(macro.spatial_pan_x, -1.0f, 1.0f, 0.0f),
            safeClampFloat(macro.spatial_pan_y, -1.0f, 1.0f, 0.0f)
        );
    }
    const PadContactMonitor& getPadContactMonitor() const { return pad_contact_; }
    void resetPadContactMonitor() { pad_contact_.reset(); }

private:
    V2Curve  v2_curve_{};
    float    v2_anchor_key_[3]       = {-1.0f, -1.0f, -1.0f};
    float    v2_anchor_pos_key_      = -1.0f;
    // v3: Per-pad 2-anchor calibration curves (A Glans, B Scrotum, C Perineum)
    V2Curve  v3_pad_curve_[3]        = {};
    bool     v3_pad_cal_active_[3]   = {false, false, false};
    float    v3_pad_cal_key_[6]      = {-1.0f, -1.0f, -1.0f, -1.0f, -1.0f, -1.0f};
    PadContactMonitor pad_contact_{};
    // v3: Three independent 1/f pink-noise fractal waves (3 s, 15 s, 60 s timescales)
    float    v3_pink_state_[3][3]    = {};
    float    v3_pink_wave_[3]        = {0.0f, 0.0f, 0.0f};
    // v3: Mode-specific clocks (Phantom Caress saltation, Arousal Gatekeeper variable-ratio tease, Theta-Burst, Climax Profiles)
    float    v3_saltation_t_         = 0.0f;
    float    v3_theta_phase_         = 0.0f;
    uint32_t v3_tease_next_breath_   = 4u;
    float    v3_tease_timer_s_       = 0.0f;
    bool     v3_tease_prev_inhale_   = false;
    float    v3_summit_clock_s_      = 0.0f;
    bool     v3_last_surge_rise_     = false;
    float    v2_pos_                 = 0.0f;    // -1 Perineum (C) .. 0 Scrotum (B) .. +1 Glans (A)
    float    v2_orbit_phase_         = 0.0f;
    float    v2_rot_phase_           = 0.0f;
    float    v2_drift_[3]            = {0.0f, 0.0f, 0.0f};
    float    v2_level_mod_s_         = 1.0f;
    float    v3_rms_norm_s_          = 1.0f;    // slewed RMS-equivalence mode normalization gain (0.72..1.00)
    float    v2_breather_next_s_     = -1.0f;
    float    v2_breather_t_          = 0.0f;
    float    v2_breather_depth_      = 0.5f;
    float    v2_breather_hold_s_     = 6.0f;
    uint8_t  v2_breather_phase_      = 0;       // 0 idle, 1 ease down, 2 hold, 3 return
    float    v2_prev_dadt_           = 0.0f;
    float    prev_breath_dadt_       = 0.0f;
    float    v2_adapt_t_s_           = 0.0f;
    uint8_t  v2_last_mode_           = 0xFF;
    uint16_t v2_last_drop_seq_       = 0;
    float    v2_surge_phase_         = 0.0f;
    int      v2_series_k_            = -1;
    bool     v2_cx_init_             = false;
    uint16_t v2_last_cx_seq_         = 0;
    float    v2_test_amps_           = 0.0f;
    uint16_t v2_test_last_seq_       = 0;
    float    v2_test_idle_s_         = 1e9f;    // seconds since the host last refreshed the test tone
    float    v2_series_gain_         = 1.0f;    // slewed contraction-series level envelope
    float    v2_valley_t_s_          = 0.0f;
    float    v2_stage3_t_s_          = 1e9f;    // seconds since the landing stage began
    float    v2_clench_t_s_          = 0.0f;    // Mode 12: sustained drive before the first contraction surge
    float    v2_breather_return_s_   = 15.0f;
    float    v2_iso_phase_           = 0.0f;    // device-side isochronic phase (cycles), tracks the host reference
    uint16_t v2_iso_last_seq_        = 0;
    bool     v2_iso_have_            = false;
    float    v2_iso_idle_s_          = 1e9f;
    float    v2_am_phase_            = 0.0f;    // Mode 5 free-running modulator phase (no audio reference)
    int      v2_fill_n_prev_         = -1;      // continuity fill count hysteresis
    float    v2_stut_t_s_            = 1e9f;    // time since the last stutter event (gap-and-rebound signature)
    float    v2_flash_t_s_           = 1e9f;    // time since the last subliminal-flash event
    float    v2_beat_t_s_            = 1e9f;    // time since the last beat / transient event
    bool     v2_tr_prev_             = false;
    uint16_t e1_last_beat_seq_       = 0;
    uint16_t v2_last_beat_seq_       = 0;
    uint16_t v2_last_flash_seq_      = 0;
    bool     v2_evt_init_            = false;
    uint8_t  v2_last_fill_mode_      = 0xFF;
    bool     v2_m10_fill_            = false;   // Mode 10 pattern hysteresis
    float    xf_prev_norm_[3]        = {0.0f, 0.0f, 0.0f};
    uint8_t  xf_target_              = 0xFF;    // device-side pattern crossfade (both engines)
    uint8_t  xf_from_                = 0xFF;
    float    xf_t_                   = 1e9f;
    float    xf_dur_                 = 0.0f;
    bool                 direct_xf_init_          = false;
    uint16_t             direct_xf_last_seq_      = 0u;
    float                direct_xf_prog_          = 1.0f;
    ResolvedVoiceTargets direct_xf_prev_voices_[3] = {};
    V2Shape              direct_xf_prev_sh_[3]    = {};
    float                direct_xf_prev_ellip_    = 0.0f;
    bool                 direct_xf_prev_hand_     = false;
    ResolvedVoiceTargets direct_xf_last_out_voices_[3] = {};
    V2Shape              direct_xf_last_out_sh_[3]     = {};
    float                direct_xf_last_out_ellip_     = 0.0f;
    bool                 direct_xf_last_out_hand_      = false;
    float                direct_shape_ramp_prog_       = 1.0f;
    V2Shape              direct_shape_prev_sh_[3]      = {};

    float rand01() {
        prng_state_ ^= prng_state_ << 13;
        prng_state_ ^= prng_state_ >> 17;
        prng_state_ ^= prng_state_ << 5;
        return static_cast<float>(prng_state_ & 0xFFFFFFu) / 16777215.0f;
    }
    static ResolvedVoiceTargets v2Voice(float share, float carrier, float rate, float width, float rise = 1.25f) {
        ResolvedVoiceTargets v = makeVoice(share, carrier, rate, width, rise);
        v.pulse_fall_cycles = 1.0f;
        return v;
    }
    static void v2AllConnected(ElectrodeTopology topo, ResolvedVoiceTargets& v) {
        v.electrodes[0] = 1.0f; v.electrodes[1] = 1.0f;
        v.electrodes[2] = (topo == TOPOLOGY_3P_STAR || topo == TOPOLOGY_4P_TETRA) ? 1.0f : 0.0f;
        v.electrodes[3] = (topo == TOPOLOGY_4P_TETRA) ? 1.0f : 0.0f;
    }

    struct V2Design {
        ResolvedVoiceTargets v[3];
        V2Shape  sh[3];
        V2Class  cls = V2_TEXTURE;
        float    gap_target_ms = 1e9f;   // continuity class: Smooth 10 ms, Flutter 20 ms, Tap = none
        bool     self_filled = false;    // free texture voices fill each other's gaps
        bool     fast_env[3] = {false, false, false};
        bool     fast_motion = false;
        bool     mode4_orbit = false;
        float    pos_target = 0.0f;      // -1 Perineum C .. 0 Scrotum B .. +1 Glans A
        float    level_mod = 1.0f;
        float    rot_period_s = 90.0f;
        int8_t   contraction_k = -1;
        bool     iso_am = false;
        // v3: 3P field physics & split-zone hints
        float    ellip_target = 0.0f;    // default carrier ellipticity e in [0, 1]
        bool     hand_abc = false;       // false = C->B->A ascending, true = A->B->C descending
        bool     split_root_tip = false; // V0 anchored on C+B, V1 gap-fill jumps at full Q0 to Glans A
        bool     vortex_mode = false;    // Mode 4: 3-Phase Deep Vortex continuous 120 deg rotating showcase
        bool     saltation_mode = false; // Mode 3: Phantom Caress discrete 6-packet C->CB->B->BA->A stepping
        bool     in_anti_block_dip = false; // Reflex Overdrive 2s anti-block dip onto B+C
    };

    // Tracks the applied synthesis mode and returns the crossfade progress (1 = settled). A mode change starts a
    // raised-cosine crossfade from the previously applied mode over `dur_s`; a change during a crossfade restarts it
    // from whichever mode was dominant at that moment.
    // During a pattern crossfade a voice's share may not fall faster than it may rise (150 %/s), so swapping designs
    // never produces a > 45 % frame-to-frame drop (which the STM32 treats as a fast cut). Disarm, fast cuts and level
    // drops act on the master level and are not affected.
    void limitShareFallsDuringCrossfade(ResolvedMultiOscTargets& out, bool crossfading) {
        const bool live = out.armed && !out.fast_cut_active && out.master_body_current_amps > 1e-6f;
        for (int i = 0; i < 3; ++i) {
            float& a = out.voices[i].amplitude_norm;
            if (crossfading && live && a < xf_prev_norm_[i] - 1.5f * kStreamDtSec) {
                a = xf_prev_norm_[i] - 1.5f * kStreamDtSec;
            }
            xf_prev_norm_[i] = live ? a : 0.0f;
        }
    }

    float stepModeCrossfade(uint8_t mode, float dur_s, uint8_t* out_from) {
        if (xf_target_ == 0xFF) { xf_target_ = mode; xf_from_ = mode; xf_t_ = 1e9f; }
        if (mode != xf_target_) {
            const float a_now = (xf_dur_ > 0.0f) ? std::clamp(xf_t_ / xf_dur_, 0.0f, 1.0f) : 1.0f;
            xf_from_   = (a_now < 0.5f) ? xf_from_ : xf_target_;
            xf_target_ = mode;
            xf_t_      = 0.0f;
            xf_dur_    = std::isfinite(dur_s) ? std::clamp(dur_s, 0.0f, 10.0f) : 1.8f;
        } else {
            xf_t_ = std::min(xf_t_ + kStreamDtSec, 1e9f);
        }
        if (out_from) *out_from = xf_from_;
        if (xf_dur_ <= 0.0f || xf_t_ >= xf_dur_ || xf_from_ == xf_target_) return 1.0f;
        return 0.5f - 0.5f * std::cos(kPi * (xf_t_ / xf_dur_));
    }

    // Time-share-friendly crossfade of two engine-2 designs: the anchor keeps firing and glides (level, carrier,
    // log-rate, burst length); the old support bursts fade out over the first half and the new ones fade in over the
    // second; discrete properties (multiplets, accents, continuity class, fills) switch at the midpoint.
    static V2Design blendV2Designs(const V2Design& A, const V2Design& B, float a, float* support_scale) {
        V2Design d = (a < 0.5f) ? A : B;
        const ResolvedVoiceTargets& a0 = A.v[0];
        const ResolvedVoiceTargets& b0 = B.v[0];
        const bool aon = a0.amplitude_norm > 0.0005f, bon = b0.amplitude_norm > 0.0005f;
        auto lerp = [a](float x, float y) { return x + (y - x) * a; };
        if (aon && bon) {
            d.v[0] = (a < 0.5f) ? a0 : b0;
            d.v[0].amplitude_norm     = lerp(a0.amplitude_norm, b0.amplitude_norm);
            d.v[0].carrier_freq_hz    = lerp(a0.carrier_freq_hz, b0.carrier_freq_hz);
            d.v[0].pulse_freq_hz      = std::exp(lerp(std::log(std::max(1.0f, a0.pulse_freq_hz)), std::log(std::max(1.0f, b0.pulse_freq_hz))));
            d.v[0].pulse_width_cycles = lerp(a0.pulse_width_cycles, b0.pulse_width_cycles);
            d.v[0].pulse_rise_cycles  = lerp(a0.pulse_rise_cycles, b0.pulse_rise_cycles);
        } else if (aon) {
            d.v[0] = a0;
            d.v[0].amplitude_norm = a0.amplitude_norm * (1.0f - a);
            d.sh[0] = A.sh[0];
        } else if (bon) {
            d.v[0] = b0;
            d.v[0].amplitude_norm = b0.amplitude_norm * a;
            d.sh[0] = B.sh[0];
        }
        for (int i = 1; i < 3; ++i) support_scale[i] = (a < 0.5f) ? (1.0f - 2.0f * a) : (2.0f * a - 1.0f);
        support_scale[0] = 1.0f;
        d.pos_target   = lerp(A.pos_target, B.pos_target);
        d.level_mod    = lerp(A.level_mod, B.level_mod);
        d.ellip_target = lerp(A.ellip_target, B.ellip_target);
        d.fast_motion  = A.fast_motion || B.fast_motion;
        for (int i = 0; i < 3; ++i) d.fast_env[i] = A.fast_env[i] || B.fast_env[i];
        return d;
    }

    // v3.3: Maps 1D midline sagittal coordinate s in [-1 (Perineum C), +1 (Glans A)]
    // along the Tip-forward A<->C corridor while keeping Scrotum B softly capped <= b_cap ("B-Guard").
    static void computeMidline3PWeights(float s, float center_bal, float b_cap, float out_w[3]) {
        const float u  = std::clamp(s, -1.0f, 1.0f);
        const float bc = std::clamp(b_cap, 0.15f, 1.0f);
        const float t  = 0.5f * (1.0f - std::cos(kPi * 0.5f * (u + 1.0f))); // 0 at C (-1) -> 1 at A (+1)
        const float b_bell = 0.5f * (1.0f + std::cos(kPi * u));             // 1 at s=0, 0 at s=+-1
        // Glans A stays continuously engaged (>= 0.45) while Perineum C supplies deep pelvic grounding;
        // Scrotum B stays a gentle comfort bridge bounded strictly by b_cap (expanding toward full station only as b_cap -> 1.0).
        const float wA = 0.45f + 0.55f * t;
        const float wC = 1.00f - 0.72f * t;
        const float wB = std::clamp(0.16f + (bc - 0.16f) * (0.28f + 0.72f * b_bell), 0.08f, bc);

        constexpr float kB = 1.8f;
        const float norm  = std::pow(std::pow(wA, kB) + std::pow(wB, kB) + std::pow(wC, kB), 1.0f / kB);
        const float max_w = std::max({wA, wB, wC, 1e-4f});
        const float spread = std::clamp((norm / max_w) - 1.0f, 0.0f, 0.6f);
        const float comp   = 1.0f / std::max(0.75f, (1.0f + spread * std::clamp(center_bal * 2.2f, 0.04f, 0.45f)));
        const float inv    = comp / max_w;
        out_w[0] = std::clamp(wA * inv, 0.08f, 1.0f);
        out_w[1] = std::clamp(wB * inv, 0.08f, bc);
        out_w[2] = std::clamp(wC * inv, 0.08f, 1.0f);
    }

    // v3: Update three independent 1/f pink-noise waves (tau = 3 s, 15 s, 60 s)
    void stepPinkWaves(float dt) {
        static constexpr float kTauS[3] = {3.0f, 15.0f, 60.0f};
        for (int i = 0; i < 3; ++i) {
            const float w = 2.0f * rand01() - 1.0f;
            const float a0 = std::exp(-dt / (kTauS[i] * 0.25f));
            const float a1 = std::exp(-dt / (kTauS[i] * 1.00f));
            const float a2 = std::exp(-dt / (kTauS[i] * 3.50f));
            v3_pink_state_[i][0] = a0 * v3_pink_state_[i][0] + (1.0f - a0) * w * 2.4f;
            v3_pink_state_[i][1] = a1 * v3_pink_state_[i][1] + (1.0f - a1) * w * 3.2f;
            v3_pink_state_[i][2] = a2 * v3_pink_state_[i][2] + (1.0f - a2) * w * 4.0f;
            v3_pink_wave_[i] = std::clamp(0.45f * v3_pink_state_[i][0] + 0.35f * v3_pink_state_[i][1] + 0.20f * v3_pink_state_[i][2], -1.0f, 1.0f);
        }
    }

    void designEngine2Mode(uint8_t mode_id, const HypnoMacroStateFrame& macro, const ResolvedMultiOscTargets& out,
                           float w, float b01, float quad_w, V2Design& d) {
        const float dt = kStreamDtSec;
        for (int i = 0; i < 3; ++i) { d.v[i] = makeDisabledVoice(); d.sh[i] = V2Shape{}; }
        ResolvedVoiceTargets& v0 = d.v[0];
        ResolvedVoiceTargets& v1 = d.v[1];
        V2Shape* sh = d.sh;
        V2Class& cls = d.cls;
        float& gap_target_ms = d.gap_target_ms;
        bool&  self_filled = d.self_filled;
        float& pos_target = d.pos_target;
        float& level_mod = d.level_mod;
        float& rot_period_s = d.rot_period_s;
        const float x_ex = 1.0f - b01;   // exhalation depth
        switch (mode_id) {
            // ================= CATEGORY 1: SENSUAL & BIOMIMETIC TOUCH =================
            case MODE_KRAUSE_HARMONIC_TIDE: {   // 0: Krause Harmonic Tide (45-75/s Tip-forward tide + 1550 Hz Velvet Swell shimmer)
                constexpr float kLead20Rad = 20.0f * kDegToRad;
                const float w_lead = std::clamp(w * std::cos(kLead20Rad) + quad_w * std::sin(kLead20Rad), -1.0f, 1.0f);
                const float rate = 45.0f + 30.0f * 0.5f * (w_lead + 1.0f);
                v0 = v2Voice(0.85f + 0.15f * b01, 860.0f, rate, 5.0f);
                sh[0].jitter = 0.08f; sh[0].pink_wander = true;
                v1 = v2Voice(0.75f + 0.21f * b01, 1550.0f, rate, 3.5f);
                sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                gap_target_ms = 10.0f;
                pos_target = 0.15f + 0.85f * b01; // Tip-forward A+C breath tide
                d.ellip_target = 0.12f + 0.10f * x_ex;
                break;
            }
            case MODE_TRKB_RET_BIOMIMETIC_PSTH: {   // 1: Biomimetic Velocity Surge (smooth continuous 48->86/s Tip wave, no abrupt snap)
                const float vel_abs = std::clamp(std::abs(quad_w), 0.0f, 1.0f);
                const float flare_soft = (out.in_exhale_off_flare || (quad_w < -0.35f && b01 > 0.35f)) && macro.crest_enabled ? 1.0f : 0.0f;
                const float rate = 48.0f + 38.0f * std::max(vel_abs, 0.55f * b01);
                v0 = v2Voice(0.84f + 0.16f * std::max(vel_abs, 0.70f * b01), 900.0f + 220.0f * b01, rate, 4.5f);
                sh[0].jitter = 0.05f; sh[0].pink_wander = true;
                v1 = v2Voice(0.78f + 0.14f * b01 + 0.08f * flare_soft, 1550.0f, rate, 3.5f);
                sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                gap_target_ms = 10.0f;
                pos_target = 0.30f + 0.70f * std::max(b01, 0.85f * flare_soft);
                d.ellip_target = 0.12f;
                break;
            }
            case MODE_MEISSNER_RA1_FLUTTER: {   // 2: Meissner Velvet Flutter (30-56/s Pearl multiplets anchored Tip-forward)
                const float rate = 30.0f + 26.0f * b01;
                v0 = v2Voice(0.84f + 0.16f * b01, 1080.0f, rate, 4.0f);
                sh[0].jitter = 0.12f; sh[0].pink_wander = true;
                sh[0].mult = 3; sh[0].gap_ms = 3.5f; sh[0].contour = V3_CONTOUR_PEARL;
                v1 = v2Voice(0.72f + 0.22f * b01, 1480.0f, 0.62f * rate, 3.5f);
                sh[1].jitter = 0.10f; sh[1].pink_wander = true; sh[1].contour = V3_CONTOUR_PEARL;
                self_filled = true;
                pos_target = 0.25f + 0.75f * b01;
                d.ellip_target = 0.20f;
                break;
            }
            case MODE_PHANTOM_CARESS_SALTATION: {   // 3: Phantom Caress (continuous gliding C->A caress, zero dead silence)
                const float speed = safeClampFloat(macro.motion_cm_s, 1.0f, 10.0f, 4.0f);
                const float cycle_s = std::clamp(8.5f / std::max(1.5f, speed), 1.8f, 3.4f);
                v3_saltation_t_ += dt;
                if (v3_saltation_t_ >= cycle_s) v3_saltation_t_ -= cycle_s;
                const float phase01  = v3_saltation_t_ / cycle_s;
                const float caress_u = 0.5f * (1.0f - std::cos(kTwoPi * phase01)); // smooth continuous 0 -> 1 -> 0 glide
                d.saltation_mode = true;
                const float carr = 1450.0f + 250.0f * caress_u;
                const float rate = 44.0f + 20.0f * caress_u;
                v0 = v2Voice(0.80f + 0.18f * caress_u, carr, rate, 4.0f);
                sh[0].mult = 3; sh[0].gap_ms = 3.5f; sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                sh[0].jitter = 0.05f; sh[0].pink_wander = true;
                v1 = v2Voice(0.74f + 0.20f * caress_u, 1600.0f, rate, 3.5f);
                sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                pos_target = -0.35f + 1.35f * caress_u; // smooth Perineum C -> Glans A glide, Tip always warm
                d.ellip_target = 0.14f;
                gap_target_ms = 12.0f;
                break;
            }
            case MODE_THREE_PHASE_DEEP_VORTEX: {   // 4: 3-Phase Deep Vortex (50-68/s Tip-weighted rotating Clarke swirl)
                const float rate = 50.0f + 18.0f * b01;
                v0 = v2Voice(0.88f + 0.12f * b01, 1150.0f + 250.0f * b01, rate, 4.5f);
                sh[0].jitter = 0.05f; sh[0].pink_wander = true; sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                v1 = v2Voice(0.72f + 0.20f * b01, 1500.0f, rate, 3.5f);
                sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                gap_target_ms = 10.0f;
                d.vortex_mode  = true;
                d.ellip_target = 0.55f + 0.20f * x_ex; // rotating 3P swirl while honoring B-Guard weights
                d.hand_abc     = ((breath_cycle_count_ & 1u) != 0u);
                pos_target     = 0.25f + 0.65f * b01;
                break;
            }

            // ================= CATEGORY 2: HYPNOTIC & PARASYMPATHETIC TRANCE =================
            case MODE_ISOCHRONIC_PACKET_LOCK: {   // 5: Isochronic Packet Lock (crisp Tip-forward packets locked 1:1 to 6-27 Hz)
                cls = V2_REFLEX;
                const float iso_hz = (macro.iso_hz >= 4.0f && macro.iso_hz <= 27.0f)
                                         ? macro.iso_hz
                                         : ((macro.iso_hz > 27.0f) ? (0.5f * macro.iso_hz) : 24.0f);
                const float pkt_hz = std::clamp(iso_hz, 6.0f, 27.0f);
                v0 = v2Voice(0.95f, 1200.0f + 250.0f * b01, pkt_hz, 3.5f);
                sh[0].mult    = (pkt_hz <= 16.0f) ? 3u : 2u;
                sh[0].gap_ms  = 3.5f;
                sh[0].contour = V3_CONTOUR_TEARDROP;
                self_filled   = true;
                pos_target    = 0.35f + 0.65f * b01; // Tip-forward lock
                d.iso_am      = true;
                d.ellip_target = 0.15f;
                break;
            }
            case MODE_EXHALE_PARASYMPATHETIC_VELVET: {   // 6: Exhale Parasympathetic Velvet (high-floor silky 1350-1700 Hz A+C bloom)
                const float rate = 42.0f + 22.0f * x_ex;
                const float stillness = (x_ex > 0.88f && out.climax_stage != CLIMAX_STAGE_3_AFTERGLOW_LANDING)
                                            ? (1.0f - 0.08f * ((x_ex - 0.88f) / 0.12f)) : 1.0f;
                v0 = v2Voice((0.78f + 0.20f * x_ex) * stillness, 1350.0f + 350.0f * x_ex, rate, 4.5f);
                sh[0].jitter  = 0.06f; sh[0].pink_wander = true;
                sh[0].mult    = 3; sh[0].gap_ms = 3.5f; sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                v1 = v2Voice(0.74f + 0.18f * x_ex, 1600.0f, rate, 3.5f);
                sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                gap_target_ms = 14.0f - 4.0f * x_ex;
                pos_target    = 0.10f + 0.65f * x_ex; // warm Tip + Root velvet bloom instead of B+C burial
                d.ellip_target = 0.22f + 0.15f * x_ex;
                break;
            }
            case MODE_FRACTAL_OCEAN_DRIFT: {   // 7: Fractal 1/f Ocean Drift (3 independent 1/f waves across Tip-forward A<->C corridor)
                const float p_fast = v3_pink_wave_[0]; // 3 s wave
                const float p_med  = v3_pink_wave_[1]; // 15 s wave
                const float p_slow = v3_pink_wave_[2]; // 60 s wave
                const float rate = std::clamp(60.0f + 18.0f * p_med, 42.0f, 78.0f);
                const float wid  = std::clamp(4.4f + 1.0f * p_fast, 3.5f, 5.8f);
                v0 = v2Voice(0.86f + 0.12f * p_fast, 1180.0f + 260.0f * p_slow, rate, wid);
                sh[0].jitter      = 0.14f; // bounded 1/f wander (<8% adjacent step, zero pulse drops!)
                sh[0].pink_wander = true;
                sh[0].mult        = (p_med > 0.25f) ? 3u : 2u;
                sh[0].gap_ms      = 3.5f;
                sh[0].contour     = (p_slow < -0.25f) ? V3_CONTOUR_VELVET_SWELL
                                                      : ((p_slow > 0.25f) ? V3_CONTOUR_PEARL : V3_CONTOUR_TEARDROP);
                self_filled       = true;
                pos_target        = std::clamp(0.45f + 0.50f * p_med + 0.20f * p_slow, -0.25f, 1.0f);
                d.ellip_target    = std::clamp(0.18f + 0.16f * p_slow, 0.08f, 0.36f);
                rot_period_s      = 60.0f;
                break;
            }

            // ================= CATEGORY 3: EDGING, DENIAL & DOPAMINERGIC TEASE =================
            case MODE_AROUSAL_GATEKEEPER_TEASE: {   // 8: Plateau Edge Surf (replaces low-hold/snap with smooth high-floor A+C surf!)
                cls = V2_REFLEX;
                const float surf_period_s = std::clamp(2.5f * safeClampFloat(out.breath_period_s, 4.0f, 20.0f, 10.0f), 14.0f, 36.0f);
                v3_tease_timer_s_ = std::fmod(v3_tease_timer_s_ + dt, surf_period_s);
                const float surf_u = 0.5f * (1.0f - std::cos(kTwoPi * (v3_tease_timer_s_ / surf_period_s)));
                const float blend_u = 0.55f * surf_u + 0.45f * b01;
                const float anchor_rate = 24.0f + 9.0f * surf_u; // 24..33/s steady Perineum C grounding
                v0 = v2Voice(0.84f + 0.12f * surf_u, 820.0f, anchor_rate, 5.0f);
                sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                // Lush continuous 48..66/s Glans A shimmer surfing smoothly between 80% and 98% (zero low holds, zero snaps)
                v1 = v2Voice(0.80f + 0.18f * blend_u, 1550.0f + 100.0f * surf_u, anchor_rate, 3.5f);
                sh[1].fill    = true;
                sh[1].fills   = 2u;
                sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                d.split_root_tip = true;
                pos_target       = 0.65f + 0.35f * surf_u;
                d.ellip_target   = 0.12f;
                break;
            }
            case MODE_ROOT_HOLD_TIP_SHIMMER: {   // 9: Split-Zone Counter-Drive (20/s Perineum C anchor + 60-80/s 1600 Hz Glans A fills)
                cls = V2_REFLEX;
                v0 = v2Voice(0.92f, 780.0f, 20.0f, 5.0f); // steady 20/s grounding on Perineum C (B softly capped)
                sh[0].contour = V3_CONTOUR_FLAT;
                v1 = v2Voice(0.82f + 0.16f * b01, 1600.0f, 20.0f, 3.5f); // interleaved gap-fills at full Q0 onto Glans A
                sh[1].fill    = true;
                sh[1].fills   = (b01 > 0.55f) ? 4u : 3u; // 60-80/s composite shimmer strictly in silent gaps!
                sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                d.split_root_tip = true;
                d.ellip_target   = 0.15f;
                break;
            }

            // ================= CATEGORY 4: SPINAL & PELVIC FLOOR REFLEX =================
            case MODE_SACRAL_REFLEX_DRIVER: {   // 10: Sacral Reflex + Tip Fill (33-40/s Perineum C + 66-80/s 1500 Hz Glans A fill)
                cls = V2_REFLEX;
                const float rate = 33.0f + 7.0f * b01;
                if (macro.m8_variant == 1) { // 5 ms Doublet feel + Tip fill
                    v0 = v2Voice(0.96f, 800.0f, rate, 5.0f);
                    sh[0].mult = 2; sh[0].gap_ms = 5.0f; sh[0].contour = V3_CONTOUR_FLAT;
                    v1 = v2Voice(0.78f + 0.16f * b01, 1520.0f, rate, 3.5f);
                    sh[1].fill = true; sh[1].fills = 1; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                } else if (macro.m8_variant == 2) { // 20/s steady sacral hold + 60/s Tip shimmer
                    v0 = v2Voice(0.92f, 820.0f, 20.0f, 5.0f);
                    sh[0].mult = 2; sh[0].gap_ms = 4.0f; sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                    v1 = v2Voice(0.80f + 0.14f * b01, 1560.0f, 20.0f, 3.5f);
                    sh[1].fill = true; sh[1].fills = 3; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                } else { // Smooth mid-gap Tip fill (default)
                    v0 = v2Voice(0.96f, 800.0f + 80.0f * b01, rate, 5.0f);
                    v1 = v2Voice(0.80f + 0.16f * b01, 1520.0f, rate, 3.5f);
                    sh[1].fill = true; sh[1].fills = 2; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                    gap_target_ms = 10.0f;
                }
                d.split_root_tip = true;
                d.ellip_target = 0.14f;
                break;
            }
            case MODE_BULBOCAVERNOSUS_THROB: {   // 11: Catch-Like Bulbocavernosus Throb (10-18/s CIT on C + 1550 Hz Glans A shimmer)
                cls = V2_REFLEX;
                const float rate = 10.0f + 8.0f * b01;
                const float wk = std::clamp((rate - 12.0f) / 4.0f, 0.0f, 1.0f);
                v0 = v2Voice(0.96f, 680.0f + 100.0f * b01, rate, 7.2f - 2.2f * wk * wk * (3.0f - 2.0f * wk));
                sh[0].mult      = 3;
                sh[0].gap_ms    = 4.5f;
                sh[0].cit_onset = true; // triggers 5 ms CIT onset doublet [1.0, 1.0, 0.75] on Perineum C
                // Interleaved Glans A shimmer keeps Tip actively engaged between deep pelvic throbs
                v1 = v2Voice(0.74f + 0.18f * b01, 1550.0f, rate, 3.5f);
                sh[1].fill      = true;
                sh[1].fills     = 3u;
                sh[1].contour   = V3_CONTOUR_VELVET_SWELL;
                d.split_root_tip = true;
                pos_target      = 0.20f;
                d.ellip_target  = 0.10f;
                break;
            }
            case MODE_THETA_BURST_SPINAL_WINDUP: {   // 12: Continuous Theta-Rippled Spinal Wind-Up (4.5-6.2 Hz A+C waves, zero silence)
                cls = V2_REFLEX;
                const float theta_hz = 4.5f + 1.7f * b01;
                v3_theta_phase_ += theta_hz * dt;
                if (v3_theta_phase_ >= 1.0f) v3_theta_phase_ -= 1.0f;
                const float theta_u = 0.5f * (1.0f - std::cos(kTwoPi * v3_theta_phase_)); // smooth continuous 0..1 theta wave
                v0 = v2Voice(0.84f + 0.14f * theta_u, 820.0f, 33.0f, 4.5f);
                sh[0].contour = V3_CONTOUR_VELVET_SWELL;
                v1 = v2Voice(0.80f + 0.20f * theta_u, 1520.0f + 160.0f * theta_u, 33.0f, 3.5f);
                sh[1].fill    = true;
                sh[1].fills   = 2u; // 66/s Glans A fills (99/s composite) rippling continuously at theta rate
                sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                d.split_root_tip = true;
                pos_target    = 0.65f + 0.35f * theta_u;
                d.ellip_target = 0.12f;
                break;
            }

            // ================= CATEGORY 5: CLIMAX ESCALATION & SUMMIT =================
            case MODE_PULSED_TRI_ZONE_WINDUP: {   // 13: Tip-Lock Escalation Wind-Up (33/s Perineum C + relentless 66->99/s Glans A)
                cls = V2_CLIMAX;
                const float prog = (out.climax_stage == CLIMAX_STAGE_1_SPINAL_WINDUP)
                                       ? safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.5f) : 0.65f;
                const float wave_hz = 3.5f + 2.5f * prog;
                windup_macro_phase_ += wave_hz * dt;
                if (windup_macro_phase_ >= 1.0f) windup_macro_phase_ -= 1.0f;
                const float wave_u = 0.5f * (1.0f - std::cos(kTwoPi * windup_macro_phase_));
                level_mod = 0.88f + 0.12f * wave_u;
                v0 = v2Voice(0.88f + 0.12f * wave_u, 780.0f, 33.0f, 5.0f); // deep 33/s sacral anchor on Perineum C
                sh[0].accent = true;
                const float tip_amp = 0.84f + 0.16f * std::max(prog, wave_u);
                v1 = v2Voice(tip_amp, 1520.0f + 180.0f * prog, 33.0f, 3.2f);
                sh[1].fill    = true;
                sh[1].fills   = 2u; // 99/s composite locked directly onto Glans A!
                sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                d.split_root_tip = true; // stays locked on A/C split across 100% of Wind-Up!
                gap_target_ms = 10.0f;
                pos_target    = 0.70f + 0.30f * prog;
                d.ellip_target = 0.15f * (1.0f - prog); // converges cleanly to 0.00 focal clarity on Glans A
                break;
            }
            case MODE_SYSTOLIC_EXPULSION_WAVE:
            default: {   // 14: Tip-Lock Relentless Summit (CIT Perineum C surges + relentless 99-105/s Glans A lock)
                cls = V2_CLIMAX;
                const uint8_t cx_prof = static_cast<uint8_t>(macro.climax_profile % CLIMAX_PROFILE_COUNT);
                v3_summit_clock_s_ += dt;
                d.split_root_tip = true; // Never abandon Glans A during Summit!

                if (out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT && cx_prof == CLIMAX_PROFILE_ROLLING_MULTI_SUMMIT) {
                    // Profile 2: Rolling Multi-Summit — 20 s Tip-Locked Crests <-> 10 s Smooth Tip-Warm A+C Valleys
                    const float cyc_t = std::fmod(v3_summit_clock_s_, 30.0f);
                    if (cyc_t < 20.0f) {
                        const float crest_u = cyc_t / 20.0f;
                        const float surge_period = 1.0f / (1.0f + 0.55f * crest_u);
                        v2_surge_phase_ += dt / surge_period;
                        if (v2_surge_phase_ >= 1.0f) v2_surge_phase_ -= 1.0f;
                        const float crest = 0.5f * (1.0f - std::cos(kTwoPi * v2_surge_phase_));
                        v0 = v2Voice(0.86f + 0.14f * crest, 780.0f, 33.0f, 5.0f);
                        sh[0].accent = true;
                        sh[0].cit_onset = (v2_surge_phase_ < 0.18f);
                        v1 = v2Voice(0.90f + 0.10f * crest, 1600.0f, 33.0f, 3.0f);
                        sh[1].fill = true; sh[1].fills = 2; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                        pos_target = 0.85f + 0.15f * crest;
                        d.ellip_target = 0.08f * (1.0f - crest);
                    } else {
                        // 10 s smooth Tip-warm surf valley (stays on A+C at 0.80, no abrupt drop onto B)
                        const float val_u = 0.5f * (1.0f - std::cos(kTwoPi * ((cyc_t - 20.0f) / 10.0f)));
                        v0 = v2Voice(0.80f + 0.06f * val_u, 850.0f, 33.0f, 4.5f);
                        v1 = v2Voice(0.80f + 0.08f * val_u, 1520.0f, 33.0f, 3.5f);
                        sh[1].fill = true; sh[1].fills = 2; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                        pos_target = 0.70f;
                        d.ellip_target = 0.16f;
                        d.in_anti_block_dip = true;
                    }
                    gap_target_ms = 10.0f;
                    break;
                }

                if (out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT && cx_prof == CLIMAX_PROFILE_REFLEX_OVERDRIVE) {
                    // Profile 3: Reflex Overdrive — Relentless 96-105/s Glans A + smooth 3 s rate ripple (zero B+C drop!)
                    const float cyc_t = std::fmod(v3_summit_clock_s_, 20.0f);
                    const float prog  = safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.65f);
                    float ripple_01 = 0.0f;
                    if (cyc_t >= 17.0f) {
                        // Smooth 3 s raised-cosine micro-breath (102/s -> 78/s, floor 0.90) staying locked on Glans A
                        ripple_01 = 0.5f * (1.0f - std::cos(kTwoPi * ((cyc_t - 17.0f) / 3.0f)));
                        d.in_anti_block_dip = (ripple_01 > 0.35f);
                    }
                    const float base_r = (32.0f + 3.0f * prog) * (1.0f - 0.22f * ripple_01); // 96..105/s -> ~78/s smooth ripple
                    v0 = v2Voice(0.96f - 0.06f * ripple_01, 800.0f, base_r, 4.5f);
                    sh[0].accent = true;
                    v1 = v2Voice(0.98f - 0.08f * ripple_01, 1650.0f - 80.0f * ripple_01, base_r, 3.0f);
                    sh[1].fill = true; sh[1].fills = 2; sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                    pos_target = 1.0f; // Locked onto Glans A
                    d.ellip_target = 0.05f + 0.05f * ripple_01;
                    gap_target_ms = 10.0f;
                    break;
                }

                // Profile 1 (Phasic Expulsion) & Profile 4 Summit: Tip-Lock CIT C Surges + Relentless Glans A Shimmer
                float surge_period;
                float series_target = 1.0f;
                if (v2_series_k_ >= 13) {
                    surge_period  = 1.6f;      // steady warm sustaining tail until user clicks Landing
                    series_target = 0.90f;
                } else if (v2_series_k_ >= 0) {
                    surge_period  = 0.6f + 0.08f * static_cast<float>(v2_series_k_);
                    series_target = 0.96f + 0.04f * std::max(0.0f, 1.0f - std::abs(static_cast<float>(v2_series_k_) - 6.0f) / 6.0f);
                } else if (out.climax_stage == CLIMAX_STAGE_2_LST_SUMMIT) {
                    const float prog = safeClampFloat(macro.climax_stage_progress_0_1, 0.0f, 1.0f, 0.5f);
                    surge_period = 1.0f / (1.0f + 0.7f * prog);                       // 1.0 -> 1.7 Hz peristaltic build
                } else {
                    surge_period = 1.0f / (1.0f + 0.35f * b01);
                }
                v2_surge_phase_ += dt / surge_period;
                if (v2_surge_phase_ >= 1.0f) {
                    v2_surge_phase_ -= 1.0f;
                    if (v2_series_k_ >= 0 && v2_series_k_ < 13) ++v2_series_k_;
                }
                v2_series_gain_ += std::clamp(series_target - v2_series_gain_, -0.30f * dt, 0.30f * dt);
                const float series_gain = v2_series_gain_;
                float crest = 0.5f * (1.0f - std::cos(kTwoPi * v2_surge_phase_));
                if (v2_series_k_ == -2) {
                    v2_clench_t_s_ += dt;
                    crest += (1.0f - crest) * std::min(1.0f, v2_clench_t_s_ / 0.25f);
                    if (v2_clench_t_s_ >= 2.0f) { v2_series_k_ = 0; v2_surge_phase_ = 0.5f; }
                }
                // Fire Catch-Like onset doublet on Perineum C while keeping Glans A relentlessly locked >= 90%!
                const bool cit_window = (v2_surge_phase_ < 0.18f && v2_series_k_ != -2);
                v0 = v2Voice(series_gain * (0.86f + 0.14f * crest), 780.0f, 33.0f, 5.0f);
                sh[0].accent    = true;
                sh[0].cit_onset = cit_window;
                v1 = v2Voice(series_gain * (0.90f + 0.10f * crest), 1620.0f, 33.0f, 3.0f);
                sh[1].fill    = true; sh[1].fills = 2;
                sh[1].contour = V3_CONTOUR_VELVET_SWELL;
                gap_target_ms = 10.0f;
                pos_target = 0.85f + 0.15f * crest; // Tip-locked Glans A cresting with Perineum C surges
                d.ellip_target = 0.06f * (1.0f - crest);
                d.contraction_k = static_cast<int8_t>((v2_series_k_ == -2) ? 0 : v2_series_k_);
                break;
            }
        }
    }

    void synthesizeEngine2(
        const HypnoMacroStateFrame& macro,
        EspSafetyGatekeeper& gk,
        ResolvedMultiOscTargets& out,
        uint8_t mode_id,
        float t_sec, float w, float b01, float dadt, float quad_w, float breath_omega,
        float character, bool climax_ws
    ) {
        (void)dadt;
        const float dt  = kStreamDtSec;
        out.engine2 = true;
        const float tau = safeClampFloat(macro.tau_us, 50.0f, 600.0f, 355.0f) * 1e-6f;
        out.tau_s = tau;
        auto kf = [tau](float f) { return kTwoPi * (f + 0.5f / tau); };   // body amps per coulomb of Q0
        bool any_pad_tau = false;
        float pad_tau_s[3] = {tau, tau, tau};
        for (int p = 0; p < 3; ++p) {
            const float tp = macro.tau_pad_us[p];
            if (std::isfinite(tp) && tp >= 50.0f && tp <= 600.0f) {
                pad_tau_s[p] = tp * 1e-6f;
                any_pad_tau = true;
            }
        }
        ResolvedVoiceTargets& v0 = out.voices[0];
        ResolvedVoiceTargets& v1 = out.voices[1];
        ResolvedVoiceTargets& v2 = out.voices[2];
        V2Shape sh[3];
        for (int i = 0; i < 3; ++i) out.voices[i] = makeDisabledVoice();

        // ---- level in sensation units (Rule 1) ------------------------------------------------------------------
        const float zero_a = gk.getCalibratedZeroAmps();
        const float max_a  = gk.getCalibratedMaxAmps();
        const bool calibrated = std::isfinite(macro.q_det_uc) && std::isfinite(macro.q_comf_uc) && std::isfinite(macro.q_max_uc) &&
                                macro.q_det_uc > 0.0f && macro.q_comf_uc > macro.q_det_uc && macro.q_max_uc > macro.q_comf_uc;
        if (calibrated) {
            const float pos_key = macro.q_comf_pos_0_200 * 1000.0f + macro.q_max_pos_0_200;
            if (macro.q_det_uc != v2_anchor_key_[0] || macro.q_comf_uc != v2_anchor_key_[1] || macro.q_max_uc != v2_anchor_key_[2] ||
                pos_key != v2_anchor_pos_key_ || !v2_curve_.power_law) {
                const float um = safeClampFloat(macro.q_max_pos_0_200, 4.0f, 200.0f, 150.0f) / 200.0f;
                const float uc = std::min(safeClampFloat(macro.q_comf_pos_0_200, 2.0f, 199.0f, 75.0f) / 200.0f, 0.95f * um);
                v2_curve_ = makeV2Curve(macro.q_det_uc * 1e-6f, macro.q_comf_uc * 1e-6f, macro.q_max_uc * 1e-6f, uc, um);
                v2_anchor_key_[0] = macro.q_det_uc; v2_anchor_key_[1] = macro.q_comf_uc; v2_anchor_key_[2] = macro.q_max_uc;
                v2_anchor_pos_key_ = pos_key;
            }
        } else {
            v2_curve_ = V2Curve{};
            v2_curve_.q_det = std::max(0.0f, zero_a) / kf(700.0f);
            v2_curve_.q_max = std::max(zero_a + 1e-4f, max_a) / kf(700.0f);
            v2_anchor_key_[0] = v2_anchor_key_[1] = v2_anchor_key_[2] = -1.0f;
        }
        // v3: Per-pad 2-anchor calibration curves (A Glans, B Scrotum, C Perineum) with Stevens power law b = 1.8
        bool any_pad_cal = false;
        for (int p = 0; p < 3; ++p) {
            const float qd = macro.q_det_pad_uc[p];
            const float qm = macro.q_max_pad_uc[p];
            const bool valid_p = std::isfinite(qd) && std::isfinite(qm) && qd > 0.0f && qm > qd;
            v3_pad_cal_active_[p] = valid_p;
            if (valid_p) {
                any_pad_cal = true;
                if (qd != v3_pad_cal_key_[p * 2] || qm != v3_pad_cal_key_[p * 2 + 1]) {
                    V2Curve pc{};
                    pc.q_det = qd * 1e-6f;
                    pc.q_max = qm * 1e-6f;
                    pc.power_law = true;
                    pc.u_max = safeClampFloat(macro.q_max_pos_0_200, 4.0f, 200.0f, 150.0f) / 200.0f;
                    pc.build(1.8f); // Stevens power law exponent b = 1.8
                    v3_pad_curve_[p] = pc;
                    v3_pad_cal_key_[p * 2]     = qd;
                    v3_pad_cal_key_[p * 2 + 1] = qm;
                }
            }
        }
        const float u     = std::clamp(gk.getLivePower0_200() / 200.0f, 0.0f, 1.0f);
        const float u_cap = std::clamp(gk.getEffectiveCeiling0_200() / 200.0f, 0.0f, 1.0f);
        const bool  live  = out.armed && out.master_body_current_amps > 1e-6f;
        const float q_cap = v2_curve_.eval(u_cap);
        const float q_lvl = live ? std::min(v2_curve_.eval(u), q_cap) : 0.0f;
        // milliamp power cap = the user's Q0 cap expressed at 1000 Hz, never above Max Cal / firmware maximum
        const float ceil_amps = std::min({std::max(0.0f, q_cap * kf(1000.0f)), max_a, kFirmwareMaxBodyCurrentAmps});
        out.q_level_uc = q_lvl * 1e6f;
        out.q_cap_uc   = q_cap * 1e6f;

        // ---- calibration test tone (spec 6.1 / 6.2) -------------------------------------------------------------
        // The tone is bounded by the user's power cap (not only Max Cal) and is ignored 10 s after the host last
        // refreshed test_hz / test_ma (spec 11.7), so a host that stops sending the keys cannot leave it running.
        if (macro.test_refresh_seq != v2_test_last_seq_) { v2_test_last_seq_ = macro.test_refresh_seq; v2_test_idle_s_ = 0.0f; }
        else v2_test_idle_s_ = std::min(v2_test_idle_s_ + dt, 1e9f);
        if (macro.test_hz > 1.0f && macro.test_ma > 0.0f && out.armed && v2_test_idle_s_ < 10.0f) {
            const float test_f = std::clamp(macro.test_hz, 300.0f, 2200.0f);
            float test_tau = tau;
            if (out.topology == TOPOLOGY_3P_STAR && any_pad_tau && macro.test_pad >= 1u && macro.test_pad <= 3u) {
                test_tau = pad_tau_s[macro.test_pad - 1u];
            }
            const float kf_test_700 = kTwoPi * (700.0f + 0.5f / test_tau);
            const float kf_test_f   = kTwoPi * (test_f + 0.5f / test_tau);
            const float q_cap_test_amps = std::max(0.0f, q_cap * kf(700.0f) * (kf_test_f / kf_test_700));
            // Charge-equivalent ceiling at test_f so high-frequency Body Curve Lab tones (1600-2000 Hz)
            // are bounded by the same Q0 cap rather than the lower 1000 Hz mA cap (still strictly <= Max Cal).
            const float test_ceil_amps = std::min({
                std::max(ceil_amps, q_cap_test_amps),
                max_a,
                kFirmwareMaxBodyCurrentAmps
            });
            const float tgt = std::min({macro.test_ma * 0.001f, max_a, test_ceil_amps, kFirmwareMaxBodyCurrentAmps});
            v2_test_amps_ = (tgt < v2_test_amps_) ? tgt : std::min(tgt, v2_test_amps_ + 0.025f * dt);   // +25 mA/s
            const float tpps = safeClampFloat(macro.test_pps, 1.0f, 150.0f, 50.0f);
            const float tcyc = (tpps <= 4.0f) ? 3.5f : 5.0f; // crisp single-tap feel for 2 Hz Tap-to-Sync
            v0 = v2Voice(1.0f, test_f, tpps, tcyc, 1.25f);
            v2AllConnected(out.topology, v0);
            float test_ellip = 0.0f;
            if (out.topology == TOPOLOGY_3P_STAR && macro.test_pad > 0u) {
                switch (macro.test_pad) {
                    case 1u: v0.electrodes[0] = 1.0f;  v0.electrodes[1] = 0.08f; v0.electrodes[2] = 0.08f; break; // Pad A Glans
                    case 2u: v0.electrodes[0] = 0.08f; v0.electrodes[1] = 1.0f;  v0.electrodes[2] = 0.08f; break; // Pad B Scrotum
                    case 3u: v0.electrodes[0] = 0.08f; v0.electrodes[1] = 0.08f; v0.electrodes[2] = 1.0f;  break; // Pad C Perineum
                    case 4u: v0.electrodes[0] = 1.0f;  v0.electrodes[1] = 1.0f;  v0.electrodes[2] = 0.08f; break; // Midpoint AB
                    case 5u: v0.electrodes[0] = 0.08f; v0.electrodes[1] = 1.0f;  v0.electrodes[2] = 1.0f;  break; // Midpoint BC
                    case 6u: v0.electrodes[0] = 1.0f;  v0.electrodes[1] = 0.08f; v0.electrodes[2] = 1.0f;  break; // Midpoint AC
                    case 7u: v0.electrodes[0] = 1.0f;  v0.electrodes[1] = 1.0f;  v0.electrodes[2] = 1.0f;  test_ellip = 0.85f; break; // 3P Center
                    default: break;
                }
                v0.electrodes[3] = 0.0f;
            } else if (out.topology == TOPOLOGY_4P_TETRA && macro.test_pad >= 1u && macro.test_pad <= 3u) {
                v0.electrodes[0] = (macro.test_pad == 1u) ? 1.0f : 0.08f;
                v0.electrodes[1] = (macro.test_pad == 2u) ? 1.0f : 0.08f;
                v0.electrodes[2] = (macro.test_pad == 3u) ? 1.0f : 0.08f;
                v0.electrodes[3] = 0.08f;
            }
            v0.amplitude_amps = v2_test_amps_;
            V2Shape tsh{};
            if (tpps <= 4.0f) {
                tsh.contour = V3_CONTOUR_TEARDROP;
                // Section 8.1.3: When host provides iso_hz/iso_ph (Tap-to-Sync 2 Hz Aligner),
                // phase-lock each crisp Glans A tap directly onto the host iso_ph peak (phase == 0.25).
                const float sync_hz = safeClampFloat(macro.iso_hz, 0.0f, 40.0f, 0.0f);
                if (sync_hz >= 0.4f) {
                    if (macro.iso_phase_seq != v2_iso_last_seq_) {
                        v2_iso_last_seq_ = macro.iso_phase_seq;
                        v2_iso_idle_s_ = 0.0f;
                        float err = macro.iso_phase_0_1 - v2_iso_phase_;
                        err -= std::round(err);
                        if (!v2_iso_have_ || std::abs(err) > 0.20f) v2_iso_phase_ = macro.iso_phase_0_1;
                        else v2_iso_phase_ += 0.20f * err;
                        v2_iso_have_ = true;
                    } else {
                        v2_iso_idle_s_ = std::min(v2_iso_idle_s_ + dt, 1e9f);
                    }
                    const bool sync_locked = v2_iso_have_ && v2_iso_idle_s_ < 0.5f;
                    v2_iso_phase_ -= std::floor(v2_iso_phase_);
                    if (sync_locked) {
                        // ~40 ms pulse gate centered at phase = 0.25 (sin(2*pi*ph) == +1)
                        float dph = v2_iso_phase_ - 0.25f;
                        dph -= std::round(dph);
                        const bool gate_on = (std::abs(dph) <= (0.022f * sync_hz));
                        v0.pulse_freq_hz  = 50.0f;
                        v0.amplitude_amps = gate_on ? v2_test_amps_ : 0.0f;
                        v0.amplitude_norm = gate_on ? 1.0f : 0.0f;
                        v2_iso_phase_ += sync_hz * dt;
                    }
                }
            }
            v0.shape_pf = tsh.pf();
            v0.shape_cf = tsh.cf();
            out.carrier_ellipticity      = test_ellip;
            out.hard_ceiling_amps        = test_ceil_amps;
            out.master_body_current_amps = v0.amplitude_amps;
            out.e2_ref_power_0_200       = 0.0f;
            out.steer_2nd_harm_ratio     = applySteerSlewLimit(0.0f, out.armed, true);
            out.interval_random_pct      = 0;
            computeDutyAndRateTelemetry(out);
            return;
        }
        v2_test_amps_ = 0.0f;

        // ---- slow drift (Rule 7): three slow OU processes + v3 three independent 1/f pink waves (3s, 15s, 60s) ----
        for (int i = 0; i < 3; ++i) {
            v2_drift_[i] += (-v2_drift_[i] / 40.0f) * dt + 0.10f * (2.0f * rand01() - 1.0f) * std::sqrt(dt);
            v2_drift_[i] = std::clamp(v2_drift_[i], -1.0f, 1.0f);
        }
        stepPinkWaves(dt);

        if (mode_id != v2_last_mode_) {
            v2_last_mode_ = mode_id;
            v2_adapt_t_s_ = 0.0f;
            if (mode_id != MODE_SYSTOLIC_EXPULSION_WAVE) v3_summit_clock_s_ = 0.0f;
        }
        // Contraction-series trigger: cx_seq is tracked on every tick, so an increment seen while another mode is
        // playing is consumed (it can no longer fire a stale series when Mode 12 next starts), and a series never
        // survives leaving Mode 12.
        if (!v2_cx_init_) { v2_cx_init_ = true; v2_last_cx_seq_ = macro.contraction_seq; }
        const bool cx_edge = (macro.contraction_seq != v2_last_cx_seq_);
        v2_last_cx_seq_ = macro.contraction_seq;
        if (mode_id != MODE_PUDENDAL_KRAUSE_CLIMAX_BURST) { v2_series_k_ = -1; v2_series_gain_ = 1.0f; }
        else if (cx_edge && live) { v2_series_k_ = -2; v2_clench_t_s_ = 0.0f; }
        // landing stage clock (spec 5.6: adaptation features resume 30 s into the landing; Glans Shield eases over 60 s)
        if (out.climax_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) {
            if (v2_stage3_t_s_ > 1e6f) v2_stage3_t_s_ = 0.0f; // rising edge into Stage 3 always starts clock at 0 s
            else v2_stage3_t_s_ = std::min(v2_stage3_t_s_ + dt, 1e6f);
        } else {
            v2_stage3_t_s_ = 1e9f;
        }
        if (climax_ws) v2_stage3_t_s_ = 0.0f;
        const bool landing_settle = (out.climax_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) && v2_stage3_t_s_ < 30.0f;
        // Rule 7 rests on the real adaptation time scale: sensation decays with 30-200 s time constants and recovers
        // over a similar time, so a rest has to last tens of seconds and come back slowly to do anything.
        const float rest_hold_s  = (std::isfinite(macro.rest_hold_s) && macro.rest_hold_s >= 1.0f) ? std::clamp(macro.rest_hold_s, 4.0f, 90.0f) : 0.0f;
        const float rest_every_s = safeClampFloat(macro.rest_every_s, 60.0f, 600.0f, 150.0f);
        auto next_rest_in = [&]() { return rest_every_s * (0.80f + 0.40f * rand01()); };
        if (mode_id != v2_last_fill_mode_) { v2_last_fill_mode_ = mode_id; v2_fill_n_prev_ = -1; }

        // ---- the twelve modes (spec section 4), crossfaded on the device when the mode changes ----------------------
        V2Design dsg;
        designEngine2Mode(mode_id, macro, out, w, b01, quad_w, dsg);
        uint8_t xf_from = mode_id;
        const float xf_a = stepModeCrossfade(mode_id, macro.crossfade_s, &xf_from);
        float xf_support_scale[3] = {1.0f, 1.0f, 1.0f};
        float xf_dip = 1.0f;
        if (xf_a < 1.0f && xf_from != mode_id) {
            V2Design from;
            designEngine2Mode(xf_from, macro, out, w, b01, quad_w, from);
            const bool both_climax = (from.cls == V2_CLIMAX && dsg.cls == V2_CLIMAX);
            const bool both_split_zone = (from.split_root_tip && dsg.split_root_tip &&
                                          from.sh[1].fill && dsg.sh[1].fill);
            dsg = blendV2Designs(from, dsg, xf_a, xf_support_scale);
            if (both_climax) {
                // Wind-up -> summit (Mode 11 -> 12): same anchor and the same phase-locked fill, so nothing discrete
                // switches. Keep the fill and the level up through the hand-off -- the build must not sag here.
                xf_support_scale[1] = xf_support_scale[2] = 1.0f;
            } else if (both_split_zone) {
                // Proposal E: Transitions between Split-Zone Root-and-Tip modes (Sacral Driver <-> Root Hold Tip Shimmer <->
                // Edge Surf) share the same C-anchor + A-fill architecture: keep Glans A shimmer continuous instead of
                // dropping v1 to zero at the crossfade midpoint.
                xf_support_scale[1] = 1.0f - 0.15f * std::sin(kPi * xf_a);
                xf_dip = 1.0f - 0.06f * std::sin(kPi * xf_a);
            } else {
                xf_dip = 1.0f - 0.20f * std::sin(kPi * xf_a);   // masks the discrete shape switch at the midpoint
            }
        }
        for (int i = 0; i < 3; ++i) {
            out.voices[i] = dsg.v[i];
            sh[i] = dsg.sh[i];
        }
        V2Class cls = dsg.cls;
        float gap_target_ms = dsg.gap_target_ms;
        bool  self_filled = dsg.self_filled;
        bool  fast_env[3] = {dsg.fast_env[0], dsg.fast_env[1], dsg.fast_env[2]};
        bool  fast_motion = dsg.fast_motion;
        bool  mode4_orbit = dsg.mode4_orbit;
        float pos_target = dsg.pos_target;
        float level_mod  = dsg.level_mod;
        float rot_period_s = dsg.rot_period_s;
        out.contraction_k = dsg.contraction_k;
        out.v2_class = cls;
        // Climax-class modes get the climax treatment (no randomness, valleys, crests or creep) at every stage,
        // including when Mode 11 / 12 is selected directly on the plateau.
        const bool climax_like = climax_ws || cls == V2_CLIMAX;
        const float drift_amt = (macro.jitter_enabled && !climax_like) ? (1.0f - character) : 0.0f;

        // ---- Rules 3, 5, 6 + host gates (v3: 1/f wander only, zero pulse drops, 2200 Hz upper carrier ceiling) ----
        for (int i = 0; i < 3; ++i) {
            if (cls != V2_TEXTURE || !macro.jitter_enabled) { sh[i].jitter = 0.0f; }
            sh[i].jitter *= (1.0f - character);
            sh[i].pink_wander = (sh[i].jitter > 0.0f);
        }
        if (drift_amt > 0.0f) {
            const float rate_amp = (cls == V2_TEXTURE) ? 0.06f : 0.025f;
            for (int i = 0; i < 3; ++i) {
                ResolvedVoiceTargets& vt = out.voices[i];
                if (vt.amplitude_norm <= 0.0005f) continue;
                vt.pulse_freq_hz *= 1.0f + rate_amp * v3_pink_wave_[1] * drift_amt;
                if (cls == V2_TEXTURE && mode_id != MODE_FRACTAL_OCEAN_DRIFT) {
                    vt.pulse_width_cycles += 0.4f * v3_pink_wave_[0] * drift_amt;
                }
            }
        }
        applyTexture(out.voices, macro.texture_0_1);
        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            vt.carrier_freq_hz    = std::clamp(vt.carrier_freq_hz, 500.0f, 2200.0f);   // v3: 2200 Hz upper ceiling
            vt.pulse_width_cycles = std::clamp(vt.pulse_width_cycles, 3.0f, 8.0f);     // Rule 3 hard maximum
            vt.pulse_rise_cycles  = std::clamp(vt.pulse_rise_cycles, kMinPulseRiseCycles, 0.5f * vt.pulse_width_cycles);
            if (i > 0 && vt.amplitude_norm < 0.35f) vt.amplitude_norm = 0.0f;           // Rule 2: >= 35 % or off
        }

        // ---- Rule 4 continuity (mode class + Character) -----------------------------------------------------------
        float g_target = self_filled ? 1e9f : gap_target_ms;
        if (character > 0.02f) g_target = std::min(g_target, 25.0f - 15.0f * character);
        if (g_target < 1e8f && v0.amplitude_norm > 0.0005f) {
            const float T0    = 1.0f / std::clamp(v0.pulse_freq_hz, 1.0f, 150.0f);
            const float d0    = v0.pulse_width_cycles / v0.carrier_freq_hz;
            const float group = sh[0].mult * d0 + (sh[0].mult - 1) * sh[0].gap_ms * 0.001f;
            int fi = -1;
            for (int i = 1; i < 3; ++i) if (out.voices[i].amplitude_norm > 0.0005f && sh[i].fill) fi = i;
            if (fi < 0) {
                for (int i = 1; i < 3 && fi < 0; ++i) {
                    if (out.voices[i].amplitude_norm <= 0.0005f) {
                        fi = i;
                        out.voices[i] = v2Voice(0.60f, v0.carrier_freq_hz, v0.pulse_freq_hz, v0.pulse_width_cycles, v0.pulse_rise_cycles);
                        sh[i] = V2Shape{};
                        sh[i].fill = true;
                        sh[i].fills = 0;
                    }
                }
            }
            if (fi >= 0) {
                const float df = out.voices[fi].pulse_width_cycles / out.voices[fi].carrier_freq_hz;
                auto gap_with = [&](int n) { return (T0 - group - n * df) / (n + 1); };
                int n = sh[fi].fill ? std::max<int>(0, sh[fi].fills) : 0;
                if (n > 0 && gap_with(n) < 0.0005f) n = 0;
                while (n < 4 && gap_with(n) * 1000.0f > g_target && gap_with(n + 1) >= 0.0005f) n++;
                // Hysteresis: the fill count only changes once the gap is 8 % past the target, so a rate hovering at a
                // threshold (Modes 2, 6, 10) no longer flips the composite rate back and forth.
                const int pn = v2_fill_n_prev_;
                if (pn >= 0 && pn != n && pn <= 4) {
                    const int n_min = sh[fi].fill ? std::max<int>(0, sh[fi].fills) : 0;
                    if (n == pn + 1 && pn >= n_min && gap_with(pn) * 1000.0f <= 1.08f * g_target) n = pn;
                    else if (n == pn - 1 && gap_with(pn) >= 0.0005f && gap_with(n) * 1000.0f > 0.92f * g_target) n = pn;
                }
                v2_fill_n_prev_ = n;
                if (n <= 0) {
                    out.voices[fi] = makeDisabledVoice();
                } else {
                    sh[fi].fills = static_cast<uint8_t>(n);
                }
            }
        }
        for (int i = 0; i < 3; ++i) {
            if (sh[i].fill) {
                sh[i].anchor = 0;
                if (out.voices[i].amplitude_norm > 0.0005f) out.voices[i].pulse_freq_hz = v0.pulse_freq_hz * sh[i].fills;
            }
        }

        // ---- iso-sensation burst-rate contour (spec 5.3) ----------------------------------------------------------
        for (int i = 1; i < 3; ++i) out.voices[i].amplitude_norm *= xf_support_scale[i];   // crossfading supports
        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            if (vt.amplitude_norm <= 0.0005f) continue;
            vt.iso_scale_applied = gk.computeIsoSensationScale(vt.pulse_freq_hz);
            vt.amplitude_norm = std::clamp(vt.amplitude_norm * vt.iso_scale_applied, 0.0f, 1.0f);
        }

        // ---- v3 routing, 3P Sagittal Chain {A Glans, B Scrotum, C Perineum}, 6 Spatial Modes, Field Ellipticity ----
        const float spacing = safeClampFloat(macro.elec_spacing_cm, 2.0f, 40.0f, 10.0f);
        const float speed   = safeClampFloat(macro.motion_cm_s, 1.0f, 10.0f, 3.0f);
        const float c_bal   = safeClampFloat(macro.center_balance, 0.001f, 0.25f, 0.08f);
        float vmax = 2.0f * speed / spacing;
        if (fast_motion) vmax *= 6.0f;
        if (mode4_orbit) {
            v2_orbit_phase_ += dt * speed / (kPi * spacing);
            if (v2_orbit_phase_ >= 1.0f) v2_orbit_phase_ -= 1.0f;
            pos_target = std::sin(kTwoPi * v2_orbit_phase_);
        }
        v2_pos_ += std::clamp(pos_target - v2_pos_, -vmax * dt, vmax * dt);
        const bool is_3p    = (out.topology == TOPOLOGY_3P_STAR);
        const bool is_multi = (is_3p || out.topology == TOPOLOGY_4P_TETRA);
        const float pan     = safeClampFloat(macro.spatial_pan, -1.0f, 1.0f, 0.0f);
        float raw_steer = 0.0f;
        applySpatialRoutingAndElectrodes(out.topology, out.spatial_mode, mode_id, w, b01, pan,
                                         (out.topology == TOPOLOGY_2P_BIPOLAR) ? 0.35f * v2_pos_ : 0.0f,
                                         v0, v1, v2, raw_steer, true);

        // v3: Carrier Ellipticity & Handedness defaults from mode + spatial routing
        float ellip_eff = dsg.ellip_target;
        bool  hand_abc  = dsg.hand_abc;
        bool site_rotation_active = false;
        float px = safeClampFloat(macro.spatial_pan_x, -1.0f, 1.0f, 0.0f);
        float py = safeClampFloat(macro.spatial_pan_y, -1.0f, 1.0f, 0.0f);
        const bool host_pan = std::sqrt(px * px + py * py) > 0.05f;

        if (is_3p) {
            // 3P Midline Sagittal Chain {A=Glans (+1), B=Scrotum (0, B-Guard capped), C=Perineum (-1)}
            const float b_cap    = safeClampFloat(macro.scrotum_b_cap, 0.15f, 1.0f, 0.45f);
            const bool  tip_lock = macro.tip_lock_en;
            const bool  split_active = dsg.split_root_tip || (out.spatial_mode == SPATIAL_SPLIT_ZONE_PING_PONG);
            if (tip_lock && !host_pan) {
                // Quick Tip-Lock (Channel A primary, Perineum C return, Scrotum B minimized <= min(0.22, b_cap))
                const float b_low = std::min(0.20f, b_cap);
                if (split_active && v1.amplitude_norm > 0.0005f) {
                    v0.electrodes[0] = 0.35f; v0.electrodes[1] = b_low; v0.electrodes[2] = 1.00f; v0.electrodes[3] = 0.0f;
                    v1.electrodes[0] = 1.00f; v1.electrodes[1] = std::min(0.16f, b_cap); v1.electrodes[2] = 0.28f; v1.electrodes[3] = 0.0f;
                    v2.electrodes[0] = 1.00f; v2.electrodes[1] = std::min(0.16f, b_cap); v2.electrodes[2] = 0.24f; v2.electrodes[3] = 0.0f;
                } else {
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = 1.00f;
                        out.voices[i].electrodes[1] = b_low;
                        out.voices[i].electrodes[2] = 0.45f;
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                }
                ellip_eff = std::min(ellip_eff, 0.10f);
            } else if (dsg.saltation_mode && !host_pan) {
                // Phantom Caress: smooth Tip-forward A<->C gliding caress respecting b_cap
                float mw[3];
                computeMidline3PWeights(v2_pos_, c_bal, b_cap, mw);
                for (int i = 0; i < 3; ++i) {
                    out.voices[i].electrodes[0] = mw[0];
                    out.voices[i].electrodes[1] = mw[1];
                    out.voices[i].electrodes[2] = mw[2];
                    out.voices[i].electrodes[3] = 0.0f;
                }
            } else if (split_active && !host_pan) {
                // Spatial Mode 4 (default) & Modes 8-14: Split-Zone Root & Tip Ping-Pong
                // V0 anchor fires on Perineum C (with B softly capped <= b_cap); V1 gap-fill jumps at full Q0 onto Glans A!
                const float b_v0 = climax_ws ? std::min(0.20f, b_cap) : std::min(0.32f, b_cap);
                const float b_v1 = climax_ws ? std::min(0.16f, b_cap) : std::min(0.22f, b_cap);
                if (v1.amplitude_norm > 0.0005f) {
                    v0.electrodes[0] = 0.25f; v0.electrodes[1] = b_v0; v0.electrodes[2] = 1.00f; v0.electrodes[3] = 0.0f;
                    v1.electrodes[0] = 1.00f; v1.electrodes[1] = b_v1; v1.electrodes[2] = 0.26f; v1.electrodes[3] = 0.0f;
                    v2.electrodes[0] = 1.00f; v2.electrodes[1] = b_v1; v2.electrodes[2] = 0.22f; v2.electrodes[3] = 0.0f;
                } else {
                    // Single-voice mode in Split-Zone: keep primary sensation firmly on Glans A with Perineum C return
                    v0.electrodes[0] = 1.00f; v0.electrodes[1] = b_v0; v0.electrodes[2] = 0.55f; v0.electrodes[3] = 0.0f;
                }
                ellip_eff = std::min(ellip_eff, climax_ws ? 0.12f : 0.20f);
            } else if (!host_pan) {
                if (out.spatial_mode == SPATIAL_PELVIC_VORTEX || dsg.vortex_mode) {
                    // Spatial Mode 2 / Deep Vortex: Tip-weighted A+C rotating swirl respecting b_cap
                    const float orb_speed = std::clamp(speed, 3.0f, 6.0f);
                    v2_orbit_phase_ += dt * orb_speed / (kPi * spacing);
                    if (v2_orbit_phase_ >= 1.0f) v2_orbit_phase_ -= 1.0f;
                    const float orb_u = 0.5f * (1.0f + std::sin(kTwoPi * v2_orbit_phase_));
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = 0.78f + 0.22f * orb_u;
                        out.voices[i].electrodes[1] = std::min(b_cap, 0.20f + 0.25f * (1.0f - orb_u));
                        out.voices[i].electrodes[2] = 0.55f + 0.45f * (1.0f - orb_u);
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                    ellip_eff = std::max(ellip_eff, 0.55f + 0.25f * (1.0f - b01));
                } else if (out.spatial_mode == SPATIAL_OCULAR_PENDULUM_TIP) {
                    // Spatial Mode 3: Bilateral Pacer across Perineum C <-> Glans A, with B gently capped <= b_cap
                    const float tip_pull = std::clamp(0.50f + 0.50f * b01, 0.40f, 1.0f);
                    const float p01 = 0.5f * (pan + 1.0f);
                    float wC = 0.35f + 0.65f * (1.0f - p01);
                    float wB = std::min(b_cap, 0.18f + (b_cap - 0.18f) * p01);
                    float wA = 0.55f + 0.45f * std::max(tip_pull, p01);
                    const float m = std::max({wA, wB, wC, 1e-4f});
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = std::max(0.08f, wA / m);
                        out.voices[i].electrodes[1] = std::clamp(wB / m, 0.08f, b_cap);
                        out.voices[i].electrodes[2] = std::max(0.08f, wC / m);
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                    ellip_eff = std::max(ellip_eff, 0.22f);
                } else if (out.spatial_mode == SPATIAL_CRADLE_TO_CROWN_BLOOM) {
                    // Spatial Mode 5: Warm A+C bloom cresting into razor-sharp Glans A focus (B capped <= b_cap)
                    const float surge_u = std::clamp(0.5f * (v2_pos_ + 1.0f), 0.0f, 1.0f);
                    const float bloom = surge_u * surge_u;
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = 0.62f + 0.38f * bloom;
                        out.voices[i].electrodes[1] = std::min(b_cap, 0.45f - 0.23f * bloom);
                        out.voices[i].electrodes[2] = 0.95f - 0.55f * bloom;
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                    ellip_eff = 0.45f * (1.0f - bloom);
                } else if (out.spatial_mode == SPATIAL_BALANCED_TRIANGLE_EMBRACE) {
                    // Spatial Mode 6: Rotating field across A/B/C with B bounded by b_cap
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = 1.0f;
                        out.voices[i].electrodes[1] = b_cap;
                        out.voices[i].electrodes[2] = 1.0f;
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                    ellip_eff = 0.75f;
                } else {
                    // Spatial Mode 1: Root-to-Tip Ascending Wave (Tip-forward A<->C corridor with B-Guard)
                    float mw[3];
                    computeMidline3PWeights(v2_pos_, c_bal, b_cap, mw);
                    for (int i = 0; i < 3; ++i) {
                        out.voices[i].electrodes[0] = mw[0];
                        out.voices[i].electrodes[1] = mw[1];
                        out.voices[i].electrodes[2] = mw[2];
                        out.voices[i].electrodes[3] = 0.0f;
                    }
                }
            } else {
                // Host explicit 2D pan override (user manual pan always wins directly)
                applyPan2DOverlay(out.topology, px, py, v0, v1, v2);
            }

            // Rule 7 gentle A<->C anti-habituation drift on non-climax plateau (never drags energy off A onto B!)
            const bool rotate = macro.anti_habituation_events_en && !climax_ws && cls != V2_CLIMAX && !host_pan && !tip_lock && !landing_settle &&
                                !dsg.saltation_mode && !split_active &&
                                out.spatial_mode != SPATIAL_OCULAR_PENDULUM_TIP &&
                                out.spatial_mode != SPATIAL_BALANCED_TRIANGLE_EMBRACE;
            if (rotate && rest_hold_s > 0.0f) {
                const float rot_period = rest_every_s * (rot_period_s / 90.0f);
                site_rotation_active = true;
                v2_rot_phase_ += dt / rot_period;
                if (v2_rot_phase_ >= 1.0f) v2_rot_phase_ -= 1.0f;
                const float ac_osc = 0.5f * (1.0f + std::sin(kTwoPi * v2_rot_phase_));
                for (int i = 0; i < 3; ++i) {
                    if (out.voices[i].amplitude_norm <= 0.0005f) continue;
                    out.voices[i].electrodes[0] = std::max(0.75f, out.voices[i].electrodes[0] * (0.85f + 0.15f * ac_osc));
                    out.voices[i].electrodes[1] = std::min(out.voices[i].electrodes[1], b_cap);
                    out.voices[i].electrodes[2] = std::clamp(out.voices[i].electrodes[2] * (0.65f + 0.35f * (1.0f - ac_osc)), 0.25f, 1.0f);
                    const float mx = std::max({out.voices[i].electrodes[0], out.voices[i].electrodes[1], out.voices[i].electrodes[2], 1e-4f});
                    out.voices[i].electrodes[0] /= mx;
                    out.voices[i].electrodes[1] = std::min(out.voices[i].electrodes[1] / mx, b_cap);
                    out.voices[i].electrodes[2] /= mx;
                }
            }

            // Global B-Guard safety cap on all automatic 3P routing (skipped only when user manually pans onto B)
            if (!host_pan) {
                for (int i = 0; i < 3; ++i) {
                    if (out.voices[i].amplitude_norm <= 0.0005f) continue;
                    out.voices[i].electrodes[1] = std::clamp(out.voices[i].electrodes[1], 0.08f, b_cap);
                }
            }

            // v3.3 STAGE 3 GLANS REFRACTORY SHIELD:
            // Protects Glans A (<= 18% -> easing back over 60 s) while routing soothing afterglow to Perineum C (B capped <= b_cap)
            if (out.climax_stage == CLIMAX_STAGE_3_AFTERGLOW_LANDING) {
                const float ease_60 = std::clamp(v2_stage3_t_s_ / 60.0f, 0.0f, 1.0f);
                const float wA_cap  = 0.18f + 0.72f * ease_60;
                for (int i = 0; i < 3; ++i) {
                    if (out.voices[i].amplitude_norm <= 0.0005f) continue;
                    out.voices[i].electrodes[0] = std::min(out.voices[i].electrodes[0], wA_cap);
                    out.voices[i].electrodes[1] = std::clamp(out.voices[i].electrodes[1], 0.08f, std::min(0.45f, b_cap));
                    out.voices[i].electrodes[2] = 1.00f;
                    out.voices[i].electrodes[3] = 0.0f;
                    out.voices[i].carrier_freq_hz = std::max(out.voices[i].carrier_freq_hz, 1500.0f);
                    sh[i].contour = V3_CONTOUR_VELVET_SWELL;
                }
                ellip_eff = std::max(ellip_eff, 0.35f * (1.0f - 0.50f * ease_60));
            }
            raw_steer = 0.0f; // Rule 9: position by 3P electrode weights + Kirchhoff-Triangle Clarke field
        } else if (is_multi) {
            if (!host_pan) {
                if (mode4_orbit) {
                    px += 0.55f * std::cos(kTwoPi * v2_orbit_phase_);
                    py += 0.55f * std::sin(kTwoPi * v2_orbit_phase_);
                } else {
                    py += 0.60f * v2_pos_;
                }
            }
            const bool rotate = macro.anti_habituation_events_en && !climax_ws && cls != V2_CLIMAX && !host_pan && !landing_settle &&
                                out.spatial_mode != SPATIAL_OCULAR_PENDULUM_TIP &&
                                out.spatial_mode != SPATIAL_BALANCED_TRIANGLE_EMBRACE;
            if (rotate) {
                const float rot_depth  = (rest_hold_s > 0.0f) ? 0.80f : 0.45f;
                const float rot_period = (rest_hold_s > 0.0f) ? rest_every_s * (rot_period_s / 90.0f) : rot_period_s;
                site_rotation_active = (rest_hold_s > 0.0f);
                v2_rot_phase_ += dt / rot_period;
                if (v2_rot_phase_ >= 1.0f) v2_rot_phase_ -= 1.0f;
                px += rot_depth * std::cos(kTwoPi * v2_rot_phase_);
                py += rot_depth * std::sin(kTwoPi * v2_rot_phase_);
            }
            const float m = std::sqrt(px * px + py * py);
            if (m > 0.95f) { px *= 0.95f / m; py *= 0.95f / m; }
            if (out.spatial_mode != SPATIAL_ROOT_TO_TIP_WAVE &&
                out.spatial_mode != SPATIAL_OCULAR_PENDULUM_TIP) {
                raw_steer = 0.0f;
            }
            applyPan2DOverlay(out.topology, px, py, v0, v1, v2);
        }

        // Apply optional explicit host ellipticity / handedness overrides
        if (std::isfinite(macro.carrier_ellipticity) && macro.carrier_ellipticity >= 0.0f) {
            ellip_eff = std::clamp(macro.carrier_ellipticity, 0.0f, 1.0f);
        }
        if (macro.carrier_hand_override == 0) hand_abc = false;
        else if (macro.carrier_hand_override == 1) hand_abc = true;
        out.carrier_ellipticity = is_3p ? std::clamp(ellip_eff, 0.0f, 1.0f) : 0.0f;
        out.carrier_hand_abc    = hand_abc;

        // v3 Proposal 1.3: Zone-Adapted Carrier Bias (Scrotal Comfort Carrier Floor >= 1050 Hz when focus weights
        // toward B; Perineum C stays grounded at 650-850 Hz) + Proposal 5.2 Hydrogel Wetting-In (+150 Hz)
        const float wet_hz = macro.peel_guard_en ? std::clamp(pad_contact_.wetting_boost_hz, 0.0f, 150.0f) : 0.0f;
        out.wetting_boost_hz = wet_hz;
        for (int c = 0; c < 4; ++c) {
            out.peel_state[c] = macro.peel_guard_en ? pad_contact_.peel_state[c] : 0u;
            out.peel_gain[c]  = macro.peel_guard_en ? pad_contact_.peel_gain[c]  : 1.0f;
        }
        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            if (vt.amplitude_norm <= 0.0005f) continue;
            if (is_3p) {
                const float w_sum = vt.electrodes[0] + vt.electrodes[1] + vt.electrodes[2];
                const float f_B   = (w_sum > 1e-4f) ? (vt.electrodes[1] / w_sum) : 0.0f;
                if (f_B > 0.30f) {
                    const float scrotal_floor = 650.0f + 400.0f * std::clamp((f_B - 0.30f) / 0.15f, 0.0f, 1.0f);
                    vt.carrier_freq_hz = std::max(vt.carrier_freq_hz, scrotal_floor); // >= 1050 Hz when B-focused!
                }
            }
            if (wet_hz > 0.5f) {
                vt.carrier_freq_hz = std::min(2200.0f, vt.carrier_freq_hz + wet_hz);
            }
            vt.carrier_freq_hz = std::clamp(vt.carrier_freq_hz, 500.0f, 2200.0f);
        }

        raw_steer = std::clamp(raw_steer, -0.35f, 0.35f);
        out.steer_2nd_harm_ratio = applySteerSlewLimit(raw_steer * steer_polarity_sign_, out.armed,
                                                       out.spatial_mode == SPATIAL_OCULAR_PENDULUM_TIP || fast_motion);

        // ---- level modulators (spec 5.2 / Rule 7 + Telemetry-Validated Glans-Offload Breathers) -------------------
        // Real anti-habituation contrast valleys: about every rest_every_s the level eases over 3 s to 52-60 %
        // (-40 to -48 % dip), holds for ~rest_hold_s (default 30 s) while offloading Glans A onto Perineum C on 3P,
        // and returns smoothly over 6-20 s. Runs on 3P plateau for ALL modes (gated only on !climax_ws, not cls != V2_CLIMAX)
        // so parking in climax-class modes on plateau still protects Glans A from numbness.
        const bool breathers_on = macro.anti_habituation_events_en && !climax_ws && live && !landing_settle &&
                                  rest_hold_s > 0.0f && (is_3p || !site_rotation_active);
        if (v2_breather_next_s_ < 0.0f) v2_breather_next_s_ = t_sec + next_rest_in();
        float breather_gain = 1.0f;
        float breather_sk   = 0.0f;
        if (!breathers_on) {
            v2_breather_phase_ = 0;
            if (t_sec > v2_breather_next_s_) v2_breather_next_s_ = t_sec + next_rest_in();
        } else {
            // Prefer starting on exhale onset; fallback if overdue > 15 s so static/quantized host breath never stalls breathers
            const bool exhale_start = (v2_prev_dadt_ > 0.0f && quad_w <= 0.0f) || !macro.breath_enabled ||
                                      (t_sec >= v2_breather_next_s_ + 15.0f);
            if (v2_breather_phase_ == 0 && t_sec >= v2_breather_next_s_ && exhale_start) {
                v2_breather_phase_ = 1; v2_breather_t_ = 0.0f;
                v2_breather_depth_ = 0.52f + 0.08f * rand01(); // genuine 40-48% recovery dip for mechanoreceptor reset
                v2_breather_hold_s_ = rest_hold_s * (0.80f + 0.40f * rand01());
                v2_breather_return_s_ = std::clamp(0.5f * v2_breather_hold_s_, 6.0f, 20.0f);
            }
            if (v2_breather_phase_ > 0) {
                v2_breather_t_ += dt;
                float k = 0.0f;
                if (v2_breather_phase_ == 1) { k = std::min(1.0f, v2_breather_t_ / 3.0f); if (v2_breather_t_ >= 3.0f) { v2_breather_phase_ = 2; v2_breather_t_ = 0.0f; } }
                else if (v2_breather_phase_ == 2) { k = 1.0f; if (v2_breather_t_ >= v2_breather_hold_s_) { v2_breather_phase_ = 3; v2_breather_t_ = 0.0f; } }
                else { k = std::max(0.0f, 1.0f - v2_breather_t_ / v2_breather_return_s_);
                       if (v2_breather_t_ >= v2_breather_return_s_) { v2_breather_phase_ = 0; v2_breather_next_s_ = t_sec + next_rest_in(); v2_adapt_t_s_ = 0.0f; } }
                breather_sk = 0.5f * (1.0f - std::cos(kPi * k));
                breather_gain = 1.0f - (1.0f - v2_breather_depth_) * breather_sk;
            }
        }
        v2_prev_dadt_ = quad_w;
        out.breather_active = (v2_breather_phase_ != 0);
        // 3P Glans-Offload Breather: during active breathers, smoothly rest Glans A down toward ~35% while keeping
        // Perineum C warm (>= 85%) so Krause/Meissner endings on Pad A resensitize without interrupting session flow.
        if (is_3p && breather_sk > 0.001f && !host_pan && !climax_ws) {
            const float b_cap_off = safeClampFloat(macro.scrotum_b_cap, 0.15f, 1.0f, 0.45f);
            const float a_scale   = 1.0f - 0.65f * breather_sk; // 1.0 -> 0.35 at breather peak
            for (int i = 0; i < 3; ++i) {
                if (out.voices[i].amplitude_norm <= 0.0005f) continue;
                out.voices[i].electrodes[0] = std::max(0.10f, out.voices[i].electrodes[0] * a_scale);
                out.voices[i].electrodes[1] = std::clamp(out.voices[i].electrodes[1], 0.08f, b_cap_off);
                out.voices[i].electrodes[2] = std::max(out.voices[i].electrodes[2], 0.85f * breather_sk);
            }
        }
        // afterglow valley: one full breath at ~62 % (-38 % contrast valley) every M breaths (never stacks with breather)
        const float valley_max_s = 1.6f * safeClampFloat(out.breath_period_s, 2.0f, 30.0f, 10.0f);
        v2_valley_t_s_ = out.in_afterglow_valley ? std::min(v2_valley_t_s_ + dt, 1e9f) : 0.0f;
        const bool valley_on = out.in_afterglow_valley && macro.breath_enabled && v2_valley_t_s_ < valley_max_s &&
                               macro.anti_habituation_events_en && !climax_like && !landing_settle && !out.breather_active;
        const float valley_gain = valley_on ? 0.62f : 1.0f;
        // adaptation compensation (host default on): +0.5 %/min, <= +20 %, auto-paused above 70 % live power (u >= 0.70)
        // so slow creep never pushes late sessions into desensitization; reset by rests / drops / mode changes.
        const bool drop_edge = (macro.drop_event_seq != v2_last_drop_seq_);
        if (drop_edge || out.fast_cut_active || !live) {
            v2_last_drop_seq_ = macro.drop_event_seq;
            v2_adapt_t_s_ = 0.0f;
        }
        // Only a true fractionation blackout drop resets the breather timer. Previously `valley_on` pushed
        // `v2_breather_next_s_` out by +45 s on every 50 s 6-breath valley, starving breathers indefinitely!
        if (v2_breather_phase_ == 0 && drop_edge) {
            v2_breather_next_s_ = std::max(v2_breather_next_s_, t_sec + next_rest_in());
        }
        if (u < 0.70f) {
            v2_adapt_t_s_ += dt;
        }
        const float adapt_taper = std::clamp((0.75f - u) / 0.10f, 0.0f, 1.0f); // 1.0 <= 65%, tapers to 0.0 at >= 75%
        const float raw_adapt   = (macro.adapt_comp && !climax_like) ? std::min(1.20f, 1.0f + 0.005f * v2_adapt_t_s_ / 60.0f) : 1.0f;
        const float adapt_gain  = 1.0f + adapt_taper * (raw_adapt - 1.0f);
        // slow modulators are rate-limited (0.8 / s) so the STM32 never sees an abrupt > 45 % drop.
        // Breather and valley do not stack: the deeper of the two applies.
        const float slow_target = std::min(breather_gain, valley_gain) * level_mod;
        v2_level_mod_s_ += std::clamp(slow_target - v2_level_mod_s_, -0.8f * dt, 0.8f * dt);
        // ---- isochronic phase tracker ----------------------------------------------------------------------------
        // The host sends the audio pulse rate and phase with every frame. The device runs its own phase at the 100 Hz
        // tick and pulls it gently toward the host value (frames arrive with a few ms of jitter), so the modulation
        // is smooth and stays locked to the sound instead of being a host-frame-rate staircase.
        const float iso_hz = safeClampFloat(macro.iso_hz, 0.0f, 40.0f, 0.0f);
        if (macro.iso_phase_seq != v2_iso_last_seq_) {
            v2_iso_last_seq_ = macro.iso_phase_seq;
            v2_iso_idle_s_ = 0.0f;
            float err = macro.iso_phase_0_1 - v2_iso_phase_;
            err -= std::round(err);
            if (!v2_iso_have_ || std::abs(err) > 0.20f) v2_iso_phase_ = macro.iso_phase_0_1;
            else v2_iso_phase_ += 0.15f * err;
            v2_iso_have_ = true;
        } else {
            v2_iso_idle_s_ = std::min(v2_iso_idle_s_ + dt, 1e9f);
        }
        const bool iso_locked = v2_iso_have_ && iso_hz >= 0.4f && v2_iso_idle_s_ < 0.5f;
        if (!iso_locked) v2_iso_have_ = false;
        v2_iso_phase_ -= std::floor(v2_iso_phase_);
        const float iso_wave = iso_locked ? std::sin(kTwoPi * v2_iso_phase_) : 0.0f;
        // Mode 5 modulator: locked to the audio pulse up to 27 Hz; otherwise free-running (half rate above 27 Hz,
        // 24 Hz with no tone). Depth 50 % (gain 0.5..1.0) keeps every 10 ms step above the STM32 fast-cut threshold.
        float am_gain = 1.0f;
        if (dsg.iso_am) {
            float am_wave;
            if (iso_locked && iso_hz <= 27.0f) {
                am_wave = iso_wave;
                v2_am_phase_ = v2_iso_phase_;
            } else {
                const float am_hz = (iso_hz >= 0.4f) ? 0.5f * iso_hz : 24.0f;
                am_wave = std::sin(kTwoPi * v2_am_phase_);
                v2_am_phase_ += am_hz * dt;
                v2_am_phase_ -= std::floor(v2_am_phase_);
            }
            am_gain = 1.0f - 0.13f * (1.0f - am_wave); // high-floor 0.74..1.00 rhythmic lock (no abrupt low->high snap)
        }
        if (iso_locked) v2_iso_phase_ += iso_hz * dt;   // advance for the next tick

        // fast accents: inhale crest (+8 %), audio / isochronic coupling (level only), audio / stutter transients
        float accent = 1.0f;
        if (out.in_inhale_peak_crest && macro.crest_enabled && macro.anti_habituation_events_en && !climax_like) {
            const float uu = std::clamp((kInhaleCrestDurationS - inhale_crest_timer_s_) / kInhaleCrestDurationS, 0.0f, 1.0f);
            accent *= 1.0f + 0.08f * std::sin(kPi * uu);
        }
        if (std::isfinite(macro.audio_couple_depth) && macro.audio_couple_depth > 0.001f && std::isfinite(macro.audio_rms_0_1)) {
            const float depth = std::clamp(macro.audio_couple_depth, 0.0f, 0.35f);
            accent *= (1.0f - 0.5f * depth + depth * std::clamp(macro.audio_rms_0_1, 0.0f, 1.0f));
        }
        if (!dsg.iso_am && std::isfinite(macro.isochronic_couple_depth) && macro.isochronic_couple_depth > 0.001f) {
            const float depth = std::clamp(macro.isochronic_couple_depth, 0.0f, 0.25f);
            if (iso_locked) {
                // Above ~12 Hz a level modulation is sampled too coarsely by 30-60 /s bursts and would beat against
                // them, so the depth tapers to zero at 20 Hz (Mode 5 carries faster rates on a fused 99 /s train).
                const float taper = std::clamp((20.0f - iso_hz) / 8.0f, 0.0f, 1.0f);
                accent *= (1.0f + depth * taper * iso_wave);
            } else if (iso_hz < 0.4f && std::isfinite(macro.isochronic_phase_mod)) {
                accent *= (1.0f + depth * std::clamp(macro.isochronic_phase_mod, -1.0f, 1.0f));   // host without phase reference
            }
        }
        // ---- effects-engine event accents (opt-in) -------------------------------------------------------------
        // Each event kind has a user-set strength carried in the host `ev` key (0 = off, the default). An event is a
        // smooth raised-sine bump of that strength -- no dip and no step -- and is edge-triggered on its counter.
        const int   ev   = static_cast<int>(macro.ev_pack);
        const float d_st = 0.01f * static_cast<float>(ev % 26);          // stutter tick
        const float d_bt = 0.01f * static_cast<float>((ev / 26) % 26);   // heartbeat / pendulum beat, audio transient
        const float d_fl = 0.01f * static_cast<float>((ev / 676) % 26);  // subliminal flash
        if (!v2_evt_init_) {
            v2_evt_init_ = true;
            last_stutter_seq_ = macro.stutter_event_seq;
            v2_last_beat_seq_ = macro.beat_event_seq;
            v2_last_flash_seq_ = macro.flash_event_seq;
        }
        if (macro.stutter_event_seq != last_stutter_seq_) { last_stutter_seq_ = macro.stutter_event_seq; if (d_st > 0.0f && v2_stut_t_s_ >= 0.140f) v2_stut_t_s_ = 0.0f; }
        if (macro.beat_event_seq != v2_last_beat_seq_)    { v2_last_beat_seq_ = macro.beat_event_seq;   if (d_bt > 0.0f && v2_beat_t_s_ >= 0.110f) v2_beat_t_s_ = 0.0f; }
        if (macro.flash_event_seq != v2_last_flash_seq_)  { v2_last_flash_seq_ = macro.flash_event_seq; if (d_fl > 0.0f && v2_flash_t_s_ >= 0.080f) v2_flash_t_s_ = 0.0f; }
        // legacy hosts flag audio transients with a held bit: rising edge only, at the beat strength
        const bool tr_flag = (macro.event_flags & FLAG_AUDIO_TRANSIENT_ACCENT) != 0;
        if (tr_flag && !v2_tr_prev_ && d_bt > 0.0f && v2_beat_t_s_ >= 0.110f) v2_beat_t_s_ = 0.0f;
        v2_tr_prev_ = tr_flag;
        // an event that arrives while its bump is still running merges into it (restarting would step the level down)
        auto bump = [](float t, float dur, float d) { return (t < dur) ? 1.0f + d * std::sin(kPi * t / dur) : 1.0f; };
        accent *= bump(v2_stut_t_s_, 0.140f, d_st) * bump(v2_beat_t_s_, 0.110f, d_bt) * bump(v2_flash_t_s_, 0.080f, d_fl);
        v2_stut_t_s_  = std::min(v2_stut_t_s_ + dt, 1e9f);
        v2_beat_t_s_  = std::min(v2_beat_t_s_ + dt, 1e9f);
        v2_flash_t_s_ = std::min(v2_flash_t_s_ + dt, 1e9f);
        accent = std::clamp(accent, 0.50f, 1.35f) * am_gain;

        // ---- per-voice envelope / electrode slew (engine-1 limiter on shares), then Q0 -> current ----------------
        out.hard_ceiling_amps        = ceil_amps;
        out.master_body_current_amps = std::min(q_lvl * kf(700.0f), ceil_amps);
        out.e2_ref_power_0_200       = gk.getLivePower0_200();
        limitShareFallsDuringCrossfade(out, xf_a < 1.0f && xf_from != mode_id);
        float designed[3];
        for (int i = 0; i < 3; ++i) designed[i] = out.voices[i].amplitude_norm;
        applyPerVoiceElectrodeSlewLimit(macro, out);
        const float master_amps = out.master_body_current_amps;
        for (int i = 0; i < 3; ++i) {
            if (!fast_env[i] || designed[i] <= 0.0005f || master_amps <= 1e-6f) continue;   // surges / flares: full speed
            ResolvedVoiceTargets& vt = out.voices[i];
            vt.amplitude_norm = designed[i];
            const float max_e = std::max({vt.electrodes[0], vt.electrodes[1], vt.electrodes[2], vt.electrodes[3]});
            prev_voice_amp_amps_[i] = master_amps * designed[i];
            for (int c = 0; c < 4; ++c) prev_voice_elec_amps_[i][c] = (max_e > 1e-5f) ? prev_voice_amp_amps_[i] * vt.electrodes[c] / max_e : 0.0f;
        }
        // ---- RMS-Equivalence Mode Gain Normalization (prevents high-duty plateau modes from overloading Glans A) ----
        // Telemetry showed 60 Hz continuous modes (e.g. stochastic_anti_habituation, three_phase_deep_vortex) delivered
        // ~47% higher Glans RMS per peak mA than root_hold_tip_shimmer and even more than Climax Wind-Up.
        // Normalize non-climax plateau modes whose Glans duty sum exceeds reference 0.18 down smoothly (floor 0.72x).
        // Hold v3_rms_norm_s_ steady during active breathers so Glans offload never causes a Perineum surge or exit overshoot.
        if (!out.breather_active) {
            float rms_norm_tgt = 1.0f;
            if (!climax_ws && cls != V2_CLIMAX && live) {
                float duty_a = 0.0f;
                for (int i = 0; i < 3; ++i) {
                    const ResolvedVoiceTargets& vt = out.voices[i];
                    if (vt.amplitude_norm <= 0.0005f) continue;
                    const float mult_i = static_cast<float>(std::max<uint8_t>(1u, sh[i].mult));
                    const float fc_i   = std::max(300.0f, vt.carrier_freq_hz);
                    const float d_i    = std::clamp((vt.pulse_freq_hz * mult_i * vt.pulse_width_cycles) / fc_i, 0.0f, 0.85f);
                    const float w_a    = is_3p ? std::max(0.0f, vt.electrodes[0]) : 1.0f;
                    const float a_eff  = vt.amplitude_norm * w_a;
                    duty_a += a_eff * a_eff * d_i;
                }
                if (duty_a > 0.18f) {
                    rms_norm_tgt = std::clamp(std::sqrt(0.18f / duty_a), 0.72f, 1.0f);
                }
            }
            v3_rms_norm_s_ += std::clamp(rms_norm_tgt - v3_rms_norm_s_, -0.60f * dt, 0.60f * dt);
        }

        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            vt.shape_pf = sh[i].pf();
            vt.shape_cf = sh[i].cf();
            vt.pulse_fall_cycles = sh[i].fall;
            if (vt.amplitude_norm <= 0.0005f || q_lvl <= 0.0f) { vt.amplitude_amps = 0.0f; continue; }
            // v3 Proposal 2.1: Per-pad 2-anchor Q0 curve blending when A/B/C anchors are calibrated
            float q_base = q_lvl;
            float q_cap_eff = q_cap;
            if (is_3p && any_pad_cal) {
                float w_sum = 0.0f, q_acc = 0.0f, qc_acc = 0.0f;
                for (int p = 0; p < 3; ++p) {
                    const float wp = std::max(0.0f, vt.electrodes[p]);
                    if (wp <= 1e-4f) continue;
                    const float qp  = v3_pad_cal_active_[p] ? std::min(v3_pad_curve_[p].eval(u), v3_pad_curve_[p].eval(u_cap)) : q_lvl;
                    const float qcp = v3_pad_cal_active_[p] ? v3_pad_curve_[p].eval(u_cap) : q_cap;
                    q_acc  += wp * qp;
                    qc_acc += wp * qcp;
                    w_sum  += wp;
                }
                if (w_sum > 1e-4f) {
                    q_base    = q_acc / w_sum;
                    q_cap_eff = qc_acc / w_sum;
                }
            }
            // v3 Proposal 5.1: Curved-Pad Peel Sting Guard — proportionally derate Q0 on peeling pads so local J never spikes
            float peel_scale = 1.0f;
            if (macro.peel_guard_en) {
                const int n_p = (out.topology == TOPOLOGY_2P_BIPOLAR) ? 2 : (is_3p ? 3 : 4);
                float w_tot = 0.0f, pg_acc = 0.0f;
                for (int c = 0; c < n_p; ++c) {
                    const float wc = std::max(0.0f, vt.electrodes[c]);
                    if (wc <= 1e-4f) continue;
                    w_tot  += wc;
                    pg_acc += wc * out.peel_gain[c];
                    if (out.peel_state[c] == 2u && is_3p) {
                        // Severe detachment: softly mute that pad's weight while keeping >= 0.08 floor for zero-sum stability
                        vt.electrodes[c] = std::min(vt.electrodes[c], 0.08f);
                    }
                }
                if (w_tot > 1e-4f) peel_scale = std::clamp(pg_acc / w_tot, 0.08f, 1.0f);
            }
            const float q_v = std::min(vt.amplitude_norm * q_base * peel_scale * v3_rms_norm_s_ * v2_level_mod_s_ * adapt_gain * accent * xf_dip, q_cap_eff);
            // Per-pad differential chronaxie (Proposal B): blend 1/tau linearly across active 3P electrode weights,
            // preserving exact 700 Hz calibration invariance via kf_global(700) / kf_v(700).
            float tau_v = tau;
            if (is_3p && any_pad_tau) {
                float w_sum_t = 0.0f, inv_tau_acc = 0.0f;
                for (int p = 0; p < 3; ++p) {
                    const float wp = std::max(0.0f, vt.electrodes[p]);
                    if (wp <= 1e-4f) continue;
                    inv_tau_acc += wp / pad_tau_s[p];
                    w_sum_t     += wp;
                }
                if (w_sum_t > 1e-4f && inv_tau_acc > 1e-4f) {
                    tau_v = std::clamp(w_sum_t / inv_tau_acc, 50e-6f, 600e-6f);
                }
            }
            auto kf_v = [tau_v](float hz) { return kTwoPi * (hz + 0.5f / tau_v); };
            const float q_eff_v = q_v * (kf(700.0f) / kf_v(700.0f));
            float f = vt.carrier_freq_hz;
            float amps = q_eff_v * kf_v(f);
            if (amps > ceil_amps && f > 950.0f) {
                const float f_fit = ceil_amps / (kTwoPi * q_eff_v) - 0.5f / tau_v;
                f = std::clamp(f_fit, 950.0f, f);
                vt.carrier_freq_hz = f;
                amps = q_eff_v * kf_v(f);
            }
            vt.amplitude_amps = std::clamp(amps, 0.0f, ceil_amps);
        }
        out.interval_random_pct = 0u;
        out.doublet_mask        = 0u;
        out.pulse_floor_pct     = 0u;
        computeDutyAndRateTelemetry(out);
    }

    void synthesizeDirectVoicesEngine2(
        const HypnoMacroStateFrame& macro,
        EspSafetyGatekeeper& gk,
        ResolvedMultiOscTargets& out,
        float t_sec = 0.0f
    ) {
        const float dt  = kStreamDtSec;
        out.engine2     = true;
        const float tau = safeClampFloat(macro.tau_us, 50.0f, 600.0f, 355.0f) * 1e-6f;
        out.tau_s       = tau;
        auto kf         = [tau](float f) { return kTwoPi * (f + 0.5f / tau); };

        bool any_pad_tau = false;
        float pad_tau_s[3] = {tau, tau, tau};
        for (int p = 0; p < 3; ++p) {
            const float tp = macro.tau_pad_us[p];
            if (std::isfinite(tp) && tp >= 50.0f && tp <= 600.0f) {
                pad_tau_s[p] = tp * 1e-6f;
                any_pad_tau = true;
            }
        }
        out.area_cm2 = safeClampFloat(macro.elec_area_cm2, 0.25f, 64.0f, 10.0f);
        for (int c = 0; c < 4; ++c) {
            static constexpr float kDefPadAreas[4] = {10.0f, 18.0f, 22.0f, 18.0f};
            out.pad_area_cm2[c] = safeClampFloat(macro.pad_area_cm2[c], 0.25f, 64.0f, kDefPadAreas[c]);
        }
        out.shannon_k     = safeClampFloat(macro.shannon_k, 0.94f, 2.0f, 1.55f);
        out.contraction_k = -1;

        const float zero_a = gk.getCalibratedZeroAmps();
        const float max_a  = gk.getCalibratedMaxAmps();
        const bool calibrated = std::isfinite(macro.q_det_uc) && std::isfinite(macro.q_comf_uc) && std::isfinite(macro.q_max_uc) &&
                                macro.q_det_uc > 0.0f && macro.q_comf_uc > macro.q_det_uc && macro.q_max_uc > macro.q_comf_uc;
        if (calibrated) {
            const float pos_key = macro.q_comf_pos_0_200 * 1000.0f + macro.q_max_pos_0_200;
            if (macro.q_det_uc != v2_anchor_key_[0] || macro.q_comf_uc != v2_anchor_key_[1] || macro.q_max_uc != v2_anchor_key_[2] ||
                pos_key != v2_anchor_pos_key_ || !v2_curve_.power_law) {
                const float um = safeClampFloat(macro.q_max_pos_0_200, 4.0f, 200.0f, 150.0f) / 200.0f;
                const float uc = std::min(safeClampFloat(macro.q_comf_pos_0_200, 2.0f, 199.0f, 75.0f) / 200.0f, 0.95f * um);
                v2_curve_ = makeV2Curve(macro.q_det_uc * 1e-6f, macro.q_comf_uc * 1e-6f, macro.q_max_uc * 1e-6f, uc, um);
                v2_anchor_key_[0] = macro.q_det_uc; v2_anchor_key_[1] = macro.q_comf_uc; v2_anchor_key_[2] = macro.q_max_uc;
                v2_anchor_pos_key_ = pos_key;
            }
        } else {
            v2_curve_ = V2Curve{};
            v2_curve_.q_det = std::max(0.0f, zero_a) / kf(700.0f);
            v2_curve_.q_max = std::max(zero_a + 1e-4f, max_a) / kf(700.0f);
            v2_anchor_key_[0] = v2_anchor_key_[1] = v2_anchor_key_[2] = -1.0f;
        }
        bool any_pad_cal = false;
        for (int p = 0; p < 3; ++p) {
            const float qd = macro.q_det_pad_uc[p];
            const float qm = macro.q_max_pad_uc[p];
            const bool valid_p = std::isfinite(qd) && std::isfinite(qm) && qd > 0.0f && qm > qd;
            v3_pad_cal_active_[p] = valid_p;
            if (valid_p) {
                any_pad_cal = true;
                if (qd != v3_pad_cal_key_[p * 2] || qm != v3_pad_cal_key_[p * 2 + 1]) {
                    V2Curve pc{};
                    pc.q_det = qd * 1e-6f;
                    pc.q_max = qm * 1e-6f;
                    pc.power_law = true;
                    pc.u_max = safeClampFloat(macro.q_max_pos_0_200, 4.0f, 200.0f, 150.0f) / 200.0f;
                    pc.build(1.8f);
                    v3_pad_curve_[p] = pc;
                    v3_pad_cal_key_[p * 2]     = qd;
                    v3_pad_cal_key_[p * 2 + 1] = qm;
                }
            }
        }

        const float u         = std::clamp(gk.getLivePower0_200() / 200.0f, 0.0f, 1.0f);
        const float u_cap     = std::clamp(gk.getEffectiveCeiling0_200() / 200.0f, 0.0f, 1.0f);
        const bool  live      = out.armed && out.master_body_current_amps > 1e-6f;
        const float q_cap     = v2_curve_.eval(u_cap);
        const float q_lvl     = live ? std::min(v2_curve_.eval(u), q_cap) : 0.0f;
        const float ceil_amps = std::min({std::max(0.0f, q_cap * kf(1000.0f)), max_a, kFirmwareMaxBodyCurrentAmps});
        out.q_level_uc = q_lvl * 1e6f;
        out.q_cap_uc   = q_cap * 1e6f;

        const bool is_3p      = (out.topology == TOPOLOGY_3P_STAR);
        const float eff_b_cap = (macro.direct_b_cap >= 0.15f)
                                    ? std::clamp(macro.direct_b_cap, 0.15f, 1.0f)
                                    : std::clamp(macro.scrotum_b_cap, 0.15f, 1.0f);

        ResolvedVoiceTargets cur_v[3];
        V2Shape cur_sh[3];
        for (int i = 0; i < 3; ++i) {
            cur_v[i] = v2Voice(
                macro.direct_voices[i].amplitude_norm,
                macro.direct_voices[i].carrier_freq_hz,
                macro.direct_voices[i].pulse_freq_hz,
                macro.direct_voices[i].pulse_width_cycles,
                macro.direct_voices[i].pulse_rise_cycles
            );
            for (int c = 0; c < 4; ++c) {
                cur_v[i].electrodes[c] = safeClampFloat(macro.direct_voices[i].electrodes[c], 0.0f, 1.0f, (c < 2) ? 1.0f : 0.0f);
            }
            if (out.topology == TOPOLOGY_2P_BIPOLAR) {
                cur_v[i].electrodes[2] = 0.0f;
                cur_v[i].electrodes[3] = 0.0f;
            } else if (is_3p) {
                cur_v[i].electrodes[1] = std::min(cur_v[i].electrodes[1], eff_b_cap);
                cur_v[i].electrodes[3] = 0.0f;
                if (cur_v[i].amplitude_norm > 0.0005f) {
                    if (cur_v[i].electrodes[0] < 0.08f && cur_v[i].electrodes[2] < 0.08f) {
                        cur_v[i].electrodes[0] = 0.5f;
                        cur_v[i].electrodes[2] = 0.5f;
                    }
                    for (int c = 0; c < 3; ++c) {
                        if (c == 1) cur_v[i].electrodes[c] = std::max(0.08f, std::min(eff_b_cap, cur_v[i].electrodes[c]));
                        else        cur_v[i].electrodes[c] = std::max(0.08f, cur_v[i].electrodes[c]);
                    }
                }
            }
            cur_sh[i] = V2Shape{};
            cur_sh[i].mult        = static_cast<uint8_t>(std::clamp<int>(macro.direct_mult[i], 1, 4));
            cur_sh[i].contour     = static_cast<uint8_t>(macro.direct_contour[i] & 3u);
            cur_sh[i].jitter      = std::clamp(macro.direct_jitter[i], 0.0f, 0.35f);
            cur_sh[i].pink_wander = true;
            cur_sh[i].gap_ms      = std::clamp(macro.direct_gap_ms[i], 2.5f, 6.0f);
            cur_sh[i].cit_onset   = ((macro.direct_cit_mask & (1u << i)) != 0u);
            if (i > 0 && macro.direct_fill[i] > 0u) {
                cur_sh[i].fill   = true;
                cur_sh[i].anchor = 0u;
                cur_sh[i].fills  = static_cast<uint8_t>(std::clamp<int>(macro.direct_fill[i], 1, 4));
            }
        }
        const float cur_ellip = is_3p ? std::clamp(macro.direct_ellip, 0.0f, 1.0f) : 0.0f;
        const bool  cur_hand  = (macro.direct_hand != 0);

        auto lerpVoice = [](const ResolvedVoiceTargets& a, const ResolvedVoiceTargets& b, float t) {
            ResolvedVoiceTargets r = (t < 0.5f) ? a : b;
            const float omt = 1.0f - t;
            r.carrier_freq_hz        = omt * a.carrier_freq_hz + t * b.carrier_freq_hz;
            r.pulse_freq_hz          = omt * a.pulse_freq_hz + t * b.pulse_freq_hz;
            r.pulse_width_cycles     = omt * a.pulse_width_cycles + t * b.pulse_width_cycles;
            r.pulse_rise_cycles      = omt * a.pulse_rise_cycles + t * b.pulse_rise_cycles;
            r.amplitude_norm         = omt * a.amplitude_norm + t * b.amplitude_norm;
            for (int c = 0; c < 4; ++c) {
                r.electrodes[c] = omt * a.electrodes[c] + t * b.electrodes[c];
            }
            return r;
        };

        // Discrete jump crossfade when direct_xf_seq increments (Explorer click / manual jump);
        // Smart Mode keeps direct_xf_seq constant so continuous morphing has zero dip.
        if (!direct_xf_init_) {
            direct_xf_init_      = true;
            direct_xf_last_seq_  = macro.direct_xf_seq;
            direct_xf_prog_      = 1.0f;
            for (int i = 0; i < 3; ++i) {
                direct_xf_prev_voices_[i]     = cur_v[i];
                direct_xf_prev_sh_[i]         = cur_sh[i];
                direct_xf_last_out_voices_[i] = cur_v[i];
                direct_xf_last_out_sh_[i]     = cur_sh[i];
            }
            direct_xf_prev_ellip_     = cur_ellip;
            direct_xf_prev_hand_      = cur_hand;
            direct_xf_last_out_ellip_ = cur_ellip;
            direct_xf_last_out_hand_  = cur_hand;
        } else if (macro.direct_xf_seq != direct_xf_last_seq_) {
            direct_xf_last_seq_ = macro.direct_xf_seq;
            if (out.armed && macro.crossfade_s > 0.05f) {
                for (int i = 0; i < 3; ++i) {
                    direct_xf_prev_voices_[i] = direct_xf_last_out_voices_[i];
                    direct_xf_prev_sh_[i]     = direct_xf_last_out_sh_[i];
                }
                direct_xf_prev_ellip_ = direct_xf_last_out_ellip_;
                direct_xf_prev_hand_  = direct_xf_last_out_hand_;
                direct_xf_prog_ = 0.0f;
            } else {
                direct_xf_prog_ = 1.0f;
            }
        }

        float xf_dip = 1.0f;
        float xf_alpha = 1.0f;
        bool in_xf = false;
        if (direct_xf_prog_ < 1.0f) {
            const float xf_dur = std::clamp(macro.crossfade_s, 0.4f, 4.0f);
            direct_xf_prog_    = std::min(1.0f, direct_xf_prog_ + dt / xf_dur);
            xf_dip             = 1.0f - 0.14f * std::sin(kPi * direct_xf_prog_);
            xf_alpha           = 0.5f - 0.5f * std::cos(kPi * direct_xf_prog_);
            in_xf              = (direct_xf_prog_ < 1.0f);
        }

        V2Shape sh[3];
        const bool use_prev_shape = in_xf && (direct_xf_prog_ < 0.5f);
        bool shape_reg_changed = false;
        if (!in_xf && out.armed) {
            for (int i = 0; i < 3; ++i) {
                if (cur_v[i].amplitude_norm <= 0.0005f) continue;
                const V2Shape& prev_s = direct_xf_last_out_sh_[i];
                if (cur_sh[i].mult != prev_s.mult ||
                    cur_sh[i].fills != prev_s.fills ||
                    cur_sh[i].cit_onset != prev_s.cit_onset ||
                    cur_sh[i].contour != prev_s.contour) {
                    shape_reg_changed = true;
                    break;
                }
            }
        }
        if (in_xf || !out.armed) {
            direct_shape_ramp_prog_ = 1.0f;
        } else if (shape_reg_changed && direct_shape_ramp_prog_ >= 0.5f) {
            for (int i = 0; i < 3; ++i) direct_shape_prev_sh_[i] = direct_xf_last_out_sh_[i];
            direct_shape_ramp_prog_ = 1.0f - std::min(1.0f, direct_shape_ramp_prog_);
        }
        float direct_shape_dip = 1.0f;
        if (direct_shape_ramp_prog_ < 1.0f) {
            direct_shape_ramp_prog_ = std::min(1.0f, direct_shape_ramp_prog_ + dt / 0.30f);
            direct_shape_dip = 1.0f - 0.08f * std::sin(kPi * direct_shape_ramp_prog_);
        }
        const bool use_shape_ramp_prev = (!in_xf && direct_shape_ramp_prog_ < 0.5f);
        for (int i = 0; i < 3; ++i) {
            out.voices[i] = in_xf ? lerpVoice(direct_xf_prev_voices_[i], cur_v[i], xf_alpha) : cur_v[i];
            sh[i]         = use_prev_shape
                ? direct_xf_prev_sh_[i]
                : (use_shape_ramp_prev ? direct_shape_prev_sh_[i] : cur_sh[i]);
            direct_xf_last_out_voices_[i] = out.voices[i];
            if (!use_shape_ramp_prev) direct_xf_last_out_sh_[i] = sh[i];
        }
        out.carrier_ellipticity = in_xf ? ((1.0f - xf_alpha) * direct_xf_prev_ellip_ + xf_alpha * cur_ellip) : cur_ellip;
        out.carrier_hand_abc    = use_prev_shape ? direct_xf_prev_hand_ : cur_hand;
        direct_xf_last_out_ellip_ = out.carrier_ellipticity;
        direct_xf_last_out_hand_  = out.carrier_hand_abc;

        // Pad contact monitor peel state/gain & wetting boost
        const float wet_hz = macro.peel_guard_en ? std::clamp(pad_contact_.wetting_boost_hz, 0.0f, 150.0f) : 0.0f;
        out.wetting_boost_hz = wet_hz;
        for (int c = 0; c < 4; ++c) {
            out.peel_state[c] = macro.peel_guard_en ? pad_contact_.peel_state[c] : 0u;
            out.peel_gain[c]  = macro.peel_guard_en ? pad_contact_.peel_gain[c]  : 1.0f;
        }
        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            if (vt.amplitude_norm <= 0.0005f) continue;
            if (is_3p) {
                const float w_sum = vt.electrodes[0] + vt.electrodes[1] + vt.electrodes[2];
                const float f_B   = (w_sum > 1e-4f) ? (vt.electrodes[1] / w_sum) : 0.0f;
                if (f_B > 0.30f) {
                    const float scrotal_floor = 650.0f + 400.0f * std::clamp((f_B - 0.30f) / 0.15f, 0.0f, 1.0f);
                    vt.carrier_freq_hz = std::max(vt.carrier_freq_hz, scrotal_floor);
                }
            }
            if (wet_hz > 0.5f) {
                vt.carrier_freq_hz = std::min(2200.0f, vt.carrier_freq_hz + wet_hz);
            }
            vt.carrier_freq_hz = std::clamp(vt.carrier_freq_hz, 450.0f, 2200.0f);
        }

        // 3P Glans-Offload Anti-Habituation Breathers for Smart Mode / Browse iS / Saved Modes
        // Executed BEFORE limitShareFallsDuringCrossfade & applyPerVoiceElectrodeSlewLimit so an
        // abrupt mid-breather disable (e.g. Smart -> Explore) never bypasses the hardware electrode slew limiter.
        const float rest_hold_s  = (std::isfinite(macro.rest_hold_s) && macro.rest_hold_s >= 1.0f) ? std::clamp(macro.rest_hold_s, 4.0f, 90.0f) : 0.0f;
        const float rest_every_s = safeClampFloat(macro.rest_every_s, 60.0f, 600.0f, 150.0f);
        auto next_rest_in = [&]() { return rest_every_s * (0.80f + 0.40f * rand01()); };
        const bool breathers_on = macro.direct_anti_hab && live && rest_hold_s > 0.0f;
        if (v2_breather_next_s_ < 0.0f) v2_breather_next_s_ = t_sec + next_rest_in();
        float breather_gain = 1.0f;
        float breather_sk   = 0.0f;
        if (!breathers_on) {
            v2_breather_phase_ = 0;
            if (t_sec > v2_breather_next_s_) v2_breather_next_s_ = t_sec + next_rest_in();
        } else {
            if (v2_breather_phase_ == 0 && t_sec >= v2_breather_next_s_) {
                v2_breather_phase_ = 1; v2_breather_t_ = 0.0f;
                v2_breather_depth_ = 0.52f + 0.08f * rand01();
                v2_breather_hold_s_ = rest_hold_s * (0.80f + 0.40f * rand01());
                v2_breather_return_s_ = std::clamp(0.5f * v2_breather_hold_s_, 6.0f, 20.0f);
            }
            if (v2_breather_phase_ > 0) {
                v2_breather_t_ += dt;
                float k = 0.0f;
                if (v2_breather_phase_ == 1) { k = std::min(1.0f, v2_breather_t_ / 3.0f); if (v2_breather_t_ >= 3.0f) { v2_breather_phase_ = 2; v2_breather_t_ = 0.0f; } }
                else if (v2_breather_phase_ == 2) { k = 1.0f; if (v2_breather_t_ >= v2_breather_hold_s_) { v2_breather_phase_ = 3; v2_breather_t_ = 0.0f; } }
                else { k = std::max(0.0f, 1.0f - v2_breather_t_ / v2_breather_return_s_);
                       if (v2_breather_t_ >= v2_breather_return_s_) { v2_breather_phase_ = 0; v2_breather_next_s_ = t_sec + next_rest_in(); } }
                breather_sk = 0.5f * (1.0f - std::cos(kPi * k));
                breather_gain = 1.0f - (1.0f - v2_breather_depth_) * breather_sk;
            }
        }
        out.breather_active = (v2_breather_phase_ != 0);
        if (is_3p && breather_sk > 0.001f) {
            const float a_scale = 1.0f - 0.65f * breather_sk;
            for (int i = 0; i < 3; ++i) {
                if (out.voices[i].amplitude_norm <= 0.0005f) continue;
                out.voices[i].electrodes[0] = std::max(0.10f, out.voices[i].electrodes[0] * a_scale);
                out.voices[i].electrodes[1] = std::clamp(out.voices[i].electrodes[1], 0.08f, eff_b_cap);
                out.voices[i].electrodes[2] = std::max(out.voices[i].electrodes[2], 0.85f * breather_sk);
            }
        }
        v2_level_mod_s_ += std::clamp(breather_gain - v2_level_mod_s_, -0.8f * dt, 0.8f * dt);

        const float desired_steer = safeClampFloat(macro.direct_steer_2nd_harm_ratio * steer_polarity_sign_, -0.50f, 0.50f, 0.0f);
        out.steer_2nd_harm_ratio  = applySteerSlewLimit(desired_steer, out.armed, false);
        out.hard_ceiling_amps     = ceil_amps;
        out.master_body_current_amps = std::min(q_lvl * kf(700.0f), ceil_amps);
        out.e2_ref_power_0_200    = gk.getLivePower0_200();
        limitShareFallsDuringCrossfade(out, direct_xf_prog_ < 1.0f);
        applyPerVoiceElectrodeSlewLimit(macro, out);

        // RMS-Equivalence Glans A duty normalization (hold steady during active breathers)
        if (!out.breather_active) {
            float rms_norm_tgt = 1.0f;
            if (live) {
                float duty_a = 0.0f;
                for (int i = 0; i < 3; ++i) {
                    const ResolvedVoiceTargets& vt = out.voices[i];
                    if (vt.amplitude_norm <= 0.0005f) continue;
                    const float mult_i = static_cast<float>(std::max<uint8_t>(1u, sh[i].mult));
                    const float fc_i   = std::max(300.0f, vt.carrier_freq_hz);
                    const float f_p_i  = (sh[i].fill && out.voices[0].pulse_freq_hz > 0.1f)
                        ? (out.voices[0].pulse_freq_hz * static_cast<float>(std::max<uint8_t>(1u, sh[i].fills)))
                        : vt.pulse_freq_hz;
                    const float d_i    = std::clamp((f_p_i * mult_i * vt.pulse_width_cycles) / fc_i, 0.0f, 0.85f);
                    const float w_a    = is_3p ? std::max(0.0f, vt.electrodes[0]) : 1.0f;
                    const float a_eff  = vt.amplitude_norm * w_a;
                    duty_a += a_eff * a_eff * d_i;
                }
                if (duty_a > 0.18f) {
                    rms_norm_tgt = std::clamp(std::sqrt(0.18f / duty_a), 0.72f, 1.0f);
                }
            }
            v3_rms_norm_s_ += std::clamp(rms_norm_tgt - v3_rms_norm_s_, -0.60f * dt, 0.60f * dt);
        }

        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& vt = out.voices[i];
            vt.shape_pf = sh[i].pf();
            vt.shape_cf = sh[i].cf();
            vt.pulse_fall_cycles = sh[i].fall;
            if (vt.amplitude_norm <= 0.0005f || q_lvl <= 0.0f) { vt.amplitude_amps = 0.0f; continue; }

            float q_base    = q_lvl;
            float q_cap_eff = q_cap;
            if (is_3p && any_pad_cal) {
                float w_sum = 0.0f, q_acc = 0.0f, qc_acc = 0.0f;
                for (int p = 0; p < 3; ++p) {
                    const float wp = std::max(0.0f, vt.electrodes[p]);
                    if (wp <= 1e-4f) continue;
                    const float qp  = v3_pad_cal_active_[p] ? std::min(v3_pad_curve_[p].eval(u), v3_pad_curve_[p].eval(u_cap)) : q_lvl;
                    const float qcp = v3_pad_cal_active_[p] ? v3_pad_curve_[p].eval(u_cap) : q_cap;
                    q_acc  += wp * qp;
                    qc_acc += wp * qcp;
                    w_sum  += wp;
                }
                if (w_sum > 1e-4f) {
                    q_base    = q_acc / w_sum;
                    q_cap_eff = qc_acc / w_sum;
                }
            }
            float peel_scale = 1.0f;
            if (macro.peel_guard_en) {
                const int n_p = (out.topology == TOPOLOGY_2P_BIPOLAR) ? 2 : (is_3p ? 3 : 4);
                float w_tot = 0.0f, pg_acc = 0.0f;
                for (int c = 0; c < n_p; ++c) {
                    const float wc = std::max(0.0f, vt.electrodes[c]);
                    if (wc <= 1e-4f) continue;
                    w_tot  += wc;
                    pg_acc += wc * out.peel_gain[c];
                    if (out.peel_state[c] == 2u && is_3p) {
                        vt.electrodes[c] = std::min(vt.electrodes[c], 0.08f);
                    }
                }
                if (w_tot > 1e-4f) peel_scale = std::clamp(pg_acc / w_tot, 0.08f, 1.0f);
            }
            const float q_v = std::min(vt.amplitude_norm * q_base * peel_scale * v3_rms_norm_s_ * v2_level_mod_s_ * xf_dip * direct_shape_dip, q_cap_eff);
            float tau_v = tau;
            if (is_3p && any_pad_tau) {
                float w_sum_t = 0.0f, inv_tau_acc = 0.0f;
                for (int p = 0; p < 3; ++p) {
                    const float wp = std::max(0.0f, vt.electrodes[p]);
                    if (wp <= 1e-4f) continue;
                    inv_tau_acc += wp / pad_tau_s[p];
                    w_sum_t     += wp;
                }
                if (w_sum_t > 1e-4f && inv_tau_acc > 1e-4f) {
                    tau_v = std::clamp(w_sum_t / inv_tau_acc, 50e-6f, 600e-6f);
                }
            }
            auto kf_v = [tau_v](float hz) { return kTwoPi * (hz + 0.5f / tau_v); };
            const float q_eff_v = q_v * (kf(700.0f) / kf_v(700.0f));
            float f    = vt.carrier_freq_hz;
            float amps = q_eff_v * kf_v(f);
            if (amps > ceil_amps && f > 950.0f) {
                const float f_fit = ceil_amps / (kTwoPi * q_eff_v) - 0.5f / tau_v;
                f = std::clamp(f_fit, 950.0f, f);
                vt.carrier_freq_hz = f;
                amps = q_eff_v * kf_v(f);
            }
            vt.amplitude_amps = std::clamp(amps, 0.0f, ceil_amps);
        }
        out.interval_random_pct = 0u;
        out.doublet_mask        = 0u;
        out.pulse_floor_pct     = 0u;
        computeDutyAndRateTelemetry(out);
    }

    float applySteerSlewLimit(float desired_steer, bool armed, bool bypass_slew = false) {
        if (!armed) {
            prev_steer_ratio_ = 0.0f;
            return 0.0f;
        }
        float target = safeClampFloat(desired_steer, -0.50f, 0.50f, 0.0f);
        if (bypass_slew) {
            prev_steer_ratio_ = target;
            return prev_steer_ratio_;
        }
        float max_step = kMaxSteerSlewPerSec * kStreamDtSec;
        float delta = std::clamp(target - prev_steer_ratio_, -max_step, +max_step);
        prev_steer_ratio_ = std::clamp(prev_steer_ratio_ + delta, -0.50f, 0.50f);
        return prev_steer_ratio_;
    }

    void applyPerVoiceElectrodeSlewLimit(
        const HypnoMacroStateFrame& macro,
        ResolvedMultiOscTargets& out
    ) {
        const float master_amps = (out.armed && out.master_body_current_amps > 0.0f)
                                      ? std::min(out.master_body_current_amps, out.hard_ceiling_amps)
                                      : 0.0f;
        if (!out.armed || master_amps <= 1e-6f) {
            for (int v = 0; v < 3; ++v) {
                prev_voice_amp_amps_[v] = 0.0f;
                for (int c = 0; c < 4; ++c) {
                    prev_voice_elec_amps_[v][c] = 0.0f;
                }
            }
            return;
        }

        const float slew_units_per_s = safeClampFloat(macro.upward_slew_per_sec, 2.0f, 15.0f, 4.0f);
        const float max_amps_step = std::max(
            0.00015f,
            ( std::max(0.010f, out.hard_ceiling_amps) * (slew_units_per_s / kSlewReferenceUnits) ) * kStreamDtSec
        );

        // Spatial redistribution (panning, orbit, routing changes) moves existing current between electrodes; limit it
        // to a smooth full-ceiling swing in >= 250 ms (4 x ceiling per second) instead of the slow level slew, so
        // 2-D panning and the Mode 4 orbit are not smeared. The voice's TOTAL current keeps the gentle level slew.
        const float max_elec_step = std::max(max_amps_step, std::max(0.010f, out.hard_ceiling_amps) * 12.0f * kStreamDtSec);
        const float max_voice_step = std::max(max_amps_step, master_amps * 1.5f * kStreamDtSec);
        for (int v = 0; v < 3; ++v) {
            auto& vt = out.voices[v];
            float max_e = std::max({vt.electrodes[0], vt.electrodes[1], vt.electrodes[2], vt.electrodes[3]});
            if (vt.amplitude_norm <= 0.0005f || max_e <= 1e-5f) {
                vt.amplitude_norm       = 0.0f;
                prev_voice_amp_amps_[v] = 0.0f;
                for (int c = 0; c < 4; ++c) {
                    prev_voice_elec_amps_[v][c] = 0.0f;
                }
                continue;
            }

            // v4: the slow safety slew lives on the master level (gatekeeper live power). Inside that level each
            // voice's envelope (breath swells, reflex arcs, mode switches, climax bursts) may rise at up to 150 % of
            // the master current per second -- the old level-slew rate here (~5 %/s of the cap) flattened them.
            float req_v_amps     = master_amps * vt.amplitude_norm;
            float allowed_v_amps = std::min(req_v_amps, prev_voice_amp_amps_[v] + max_voice_step);

            for (int c = 0; c < 4; ++c) {
                float w_c = vt.electrodes[c] / max_e;
                if (w_c > 1e-4f) {
                    float max_v_for_c = (prev_voice_elec_amps_[v][c] + max_elec_step) / w_c;
                    allowed_v_amps    = std::min(allowed_v_amps, max_v_for_c);
                }
            }

            vt.amplitude_norm       = std::clamp(allowed_v_amps / master_amps, 0.0f, 1.0f);
            prev_voice_amp_amps_[v] = allowed_v_amps;
            for (int c = 0; c < 4; ++c) {
                float w_c = vt.electrodes[c] / max_e;
                prev_voice_elec_amps_[v][c] = allowed_v_amps * w_c;
            }
        }
    }

    // Power-cap invariant: sum of commanded voice currents (output level x shares, after all fast modulation)
    // must never exceed the user's power cap (hard_ceiling_amps = effective ceiling) or the firmware maximum.
    static void enforcePowerCap(ResolvedMultiOscTargets& out) {
        const float master = std::min(out.master_body_current_amps, out.hard_ceiling_amps);
        if (!out.armed || master <= 1e-6f) return;
        const float cap_amps = std::min(out.hard_ceiling_amps, kFirmwareMaxBodyCurrentAmps);
        float total = 0.0f;
        for (int i = 0; i < 3; ++i) total += master * out.voices[i].amplitude_norm;
        if (total > cap_amps && total > 1e-9f) {
            const float k = cap_amps / total;
            for (int i = 0; i < 3; ++i) out.voices[i].amplitude_norm *= k;
        }
    }

    static void computeDutyAndRateTelemetry(ResolvedMultiOscTargets& out) {
        float sum_duty = 0.0f;
        float max_duty = 0.0f;
        float max_fp = 1.0f;
        for (int v = 0; v < 3; ++v) {
            const auto& vt = out.voices[v];
            if (vt.amplitude_norm > 0.0005f && vt.carrier_freq_hz >= 300.0f) {
                float dur = std::min(0.035f, vt.pulse_width_cycles / vt.carrier_freq_hz) + 0.0003f;
                float d_v = dur * vt.pulse_freq_hz;
                sum_duty += d_v;
                max_duty  = std::max(max_duty, d_v);
                max_fp    = std::max(max_fp, vt.pulse_freq_hz);
            }
        }
        // v4 summed-only: the union duty is bounded by the highest single-voice duty; every voice keeps its rate.
        (void)sum_duty;
        out.combined_duty_cycle = max_duty;
        out.rate_delivery_ratio = 1.0f;
        out.voice_rate_delivery_ratio[0] = 1.0f;
        out.voice_rate_delivery_ratio[1] = 1.0f;
        out.voice_rate_delivery_ratio[2] = 1.0f;
    }

    // Texture (Crisp 0 .. Full 1): toward Full, every active voice gets a deeper carrier (down to 0.7x, >= 300 Hz),
    // a longer burst (up to 1.5x cycles, <= 20) and a sharper onset (rise fraction glides to 25% of the burst).
    // Pulse rates, amplitudes, routing and the power cap are untouched; the STM32 still clamps each burst to 35 ms
    // and scales uniformly if the transformer volt-second / drive limits would be exceeded.
    static void applyTexture(ResolvedVoiceTargets* voices, float texture) {
        const float t = std::isfinite(texture) ? std::clamp(texture, 0.0f, 1.0f) : 0.0f;
        if (t <= 0.001f) return;
        const float carrier_scale = 1.0f - 0.30f * t;
        const float width_scale   = 1.0f + 0.50f * t;
        for (int i = 0; i < 3; ++i) {
            ResolvedVoiceTargets& v = voices[i];
            if (v.amplitude_norm <= 0.0005f) continue;
            const float rise_frac0 = (v.pulse_width_cycles > 1e-3f) ? (v.pulse_rise_cycles / v.pulse_width_cycles) : 0.45f;
            // never deepen a sweet-spot (>= 480 Hz) carrier below 480 Hz (volt-second saturation, see spec 3.x)
            v.carrier_freq_hz    = std::max(std::max(300.0f, std::min(v.carrier_freq_hz, 480.0f)), v.carrier_freq_hz * carrier_scale);
            v.pulse_width_cycles = std::min(20.0f, v.pulse_width_cycles * width_scale);
            const float rise_frac = rise_frac0 + (0.25f - rise_frac0) * t;
            v.pulse_rise_cycles  = std::clamp(rise_frac * v.pulse_width_cycles, kMinPulseRiseCycles, 0.5f * v.pulse_width_cycles);
        }
    }

    // Character (Layered 0 .. Buzz 1): concentrate the voice sum into the dominant voice. At Buzz the dominant
    // voice carries 92% of the (unchanged) sum and the support voices share the remaining 8%, giving a steady,
    // full-strength single pulse train like the Coyote. Total current, rates and routing are untouched.
    static void applyCharacter(ResolvedVoiceTargets* voices, float character) {
        const float c = std::isfinite(character) ? std::clamp(character, 0.0f, 1.0f) : 0.0f;
        if (c <= 0.001f) return;
        int   d   = 0;
        float sum = 0.0f;
        for (int i = 0; i < 3; ++i) {
            const float a = std::max(0.0f, voices[i].amplitude_norm);
            sum += a;
            if (a > voices[d].amplitude_norm) d = i;
        }
        const float a_d = voices[d].amplitude_norm;
        const float others = sum - a_d;
        if (sum <= 1e-4f || others <= 1e-6f) return;
        const float new_d = a_d + c * (std::max(a_d, 0.92f * sum) - a_d);
        const float k = std::max(0.0f, sum - new_d) / others;
        for (int i = 0; i < 3; ++i) {
            if (i == d) voices[i].amplitude_norm = new_d;
            else        voices[i].amplitude_norm *= k;
        }
    }

    static ResolvedVoiceTargets makeDisabledVoice() {
        ResolvedVoiceTargets v{};
        v.iso_scale_applied = 1.0f;
        return v;
    }

    static ResolvedVoiceTargets makeVoice(
        float amp_norm,
        float carrier_hz,
        float pulse_hz,
        float width_cycles,
        float rise_cycles
    ) {
        ResolvedVoiceTargets v{};
        v.amplitude_norm     = safeClampFloat(amp_norm, 0.0f, 1.0f, 0.0f);
        v.carrier_freq_hz    = safeClampFloat(carrier_hz, 300.0f, 2200.0f, 600.0f);
        v.pulse_freq_hz      = safeClampFloat(pulse_hz, 1.0f, 150.0f, 33.0f);
        v.pulse_width_cycles = safeClampFloat(width_cycles, 3.0f, 20.0f, 6.0f);
        v.pulse_rise_cycles  = safeClampFloat(rise_cycles, kMinPulseRiseCycles, 10.0f, 3.0f);
        v.electrodes[0]      = 1.0f;
        v.electrodes[1]      = 1.0f;
        v.electrodes[2]      = 0.0f;
        v.electrodes[3]      = 0.0f;
        v.iso_scale_applied  = 1.0f;
        return v;
    }

    void updateOrnsteinUhlenbeck() {
        prng_state_ ^= prng_state_ << 13;
        prng_state_ ^= prng_state_ >> 17;
        prng_state_ ^= prng_state_ << 5;
        float rand_norm = (static_cast<float>(prng_state_ & 0xFFFFu) / 32768.0f) - 1.0f;
        ou_noise_ += (-2.5f * ou_noise_ * kStreamDtSec) + 0.12f * rand_norm;
        ou_noise_ = std::clamp(ou_noise_, -1.0f, 1.0f);
    }

    static void applyIsoSensationAndCeiling(
        const EspSafetyGatekeeper& gatekeeper,
        ResolvedMultiOscTargets& out,
        bool preserve_v0_anchor = false
    ) {
        for (int i = 0; i < 3; ++i) {
            if (out.voices[i].amplitude_norm > 0.0005f) {
                float iso = gatekeeper.computeIsoSensationScale(out.voices[i].pulse_freq_hz);
                out.voices[i].iso_scale_applied = iso;
                out.voices[i].amplitude_norm    = std::clamp(out.voices[i].amplitude_norm * iso, 0.0f, 1.0f);
            } else {
                out.voices[i].iso_scale_applied = 1.0f;
                out.voices[i].amplitude_norm    = 0.0f;
            }
        }
        float norm_sum = out.voices[0].amplitude_norm +
                         out.voices[1].amplitude_norm +
                         out.voices[2].amplitude_norm;
        if (norm_sum > 1.0f) {
            float v12_sum = out.voices[1].amplitude_norm + out.voices[2].amplitude_norm;
            if (preserve_v0_anchor && out.voices[0].amplitude_norm < 0.45f && v12_sum > 1e-5f) {
                float avail_v12 = std::max(0.0f, 1.0f - out.voices[0].amplitude_norm);
                float scale_v12 = avail_v12 / v12_sum;
                out.voices[1].amplitude_norm *= scale_v12;
                out.voices[2].amplitude_norm *= scale_v12;
            } else {
                float inv_sum = 1.0f / norm_sum;
                out.voices[0].amplitude_norm *= inv_sum;
                out.voices[1].amplitude_norm *= inv_sum;
                out.voices[2].amplitude_norm *= inv_sum;
            }
        }
    }

    // Electrode layouts (spec 4.2): 2P A=Frenulum/Glans, B=Perineum. 3P A=Frenulum/Anterior (top), B=Left Perineum,
    // C=Right Perineum (posterior zone = B+C). 4P A=Anterior-Left, B=Anterior-Right, C=Posterior-Left,
    // D=Posterior-Right (anterior zone = A+B, posterior zone = C+D). 2x2 Pair 1 = A-B (anterior), Pair 2 = C-D.
    // Weights are per-electrode intensity "position vectors"; the STM32 normalises total intensity and projects
    // them to zero-sum currents, so moving weight relocates the sensation without changing its overall level.
    static void applySpatialRoutingAndElectrodes(
        ElectrodeTopology topo,
        SpatialRoutingMode spatial_mode,
        uint8_t mode_id,
        float breath_w,
        float b01,
        float pan,
        float mode_steer_bias,
        ResolvedVoiceTargets& v0,
        ResolvedVoiceTargets& v1,
        ResolvedVoiceTargets& v2,
        float& out_steer_ratio,
        bool anchor_spans_zones = false
    ) {
        // Item 11: Unified 2nd-harmonic steering ratio convention [-0.50, +0.50] across all spatial modes
        if (spatial_mode == SPATIAL_ANTIPHASE_RESPIRATORY_WAVE) {
            out_steer_ratio = std::clamp(0.35f * breath_w, -0.50f, 0.50f);
        } else if (spatial_mode == SPATIAL_BILATERAL_OCULAR_PENDULUM) {
            out_steer_ratio = std::clamp(0.35f * pan, -0.50f, 0.50f);
        } else if (spatial_mode == SPATIAL_SYNCHRONIZED_ZONE_MIRROR) {
            out_steer_ratio = 0.0f;
        } else {
            out_steer_ratio = std::clamp(mode_steer_bias + 0.35f * 0.25f * pan, -0.50f, 0.50f);
        }

        ResolvedVoiceTargets* list[3] = {&v0, &v1, &v2};
        auto set4 = [](ResolvedVoiceTargets& v, float a, float b, float c, float d) {
            v.electrodes[0] = a; v.electrodes[1] = b; v.electrodes[2] = c; v.electrodes[3] = d;
        };

        if (topo == TOPOLOGY_2P_BIPOLAR) {
            for (int i = 0; i < 3; ++i) set4(*list[i], 1.0f, 1.0f, 0.0f, 0.0f);
            return;
        }

        // 2x2 (spec 4.2.4): Voice 1 drives Pair 2 (I_D = -I_C), Voice 3 drives Pair 1 (I_B = -I_A), Voice 2 bridges
        // all four electrodes. Zone Mirror keeps every voice pair-isolated (V1 on Pair 2, V2/V3 on Pair 1).
        // v4: Modes 8/9/10 carry ~90% of the level in ONE anchor voice, so that anchor spans both zones / pairs
        // (otherwise the anterior zone would be left with only the light overtone).
        const bool single_anchor_mode = anchor_spans_zones ||
                                        (mode_id == MODE_PUDENDAL_DGN_REFLEX_WAVE ||
                                         mode_id == MODE_HYPOGASTRIC_SYMPATHETIC_THROB ||
                                         mode_id == MODE_PUDENDAL_HYPOGASTRIC_ARC);
        if (topo == TOPOLOGY_2X2_DUAL_BIPOLAR) {
            set4(v0, 0.0f, 0.0f, 1.0f, 1.0f);
            if (single_anchor_mode && spatial_mode != SPATIAL_SYNCHRONIZED_ZONE_MIRROR) set4(v0, 1.0f, 1.0f, 1.0f, 1.0f);
            set4(v2, 1.0f, 1.0f, 0.0f, 0.0f);
            if (spatial_mode == SPATIAL_SYNCHRONIZED_ZONE_MIRROR) {
                set4(v1, 1.0f, 1.0f, 0.0f, 0.0f);
            } else {
                set4(v1, 1.0f, 1.0f, 1.0f, 1.0f);
            }
            return;
        }

        const bool is_4p = (topo == TOPOLOGY_4P_TETRA);
        auto set_zone = [&](ResolvedVoiceTargets& v, float anterior, float posterior) {
            if (is_4p) set4(v, anterior, anterior, posterior, posterior);
            else       set4(v, anterior, posterior, posterior, 0.0f);
        };
        constexpr float kMinor = 0.20f;   // "primarily" routed: the other zone keeps a light 20% share

        switch (spatial_mode) {
            case SPATIAL_ROOT_TO_TIP_WAVE: {
                // Anterior (Glans A) swells on inhalation, posterior (Perineum C / Scrotum B) on exhalation
                const float ant  = 0.15f + 0.85f * b01;
                const float post = 0.15f + 0.85f * (1.0f - b01);
                for (int i = 0; i < 3; ++i) set_zone(*list[i], ant, post);
                break;
            }
            case SPATIAL_PELVIC_VORTEX:
            case SPATIAL_OCULAR_PENDULUM_TIP:
            case SPATIAL_CRADLE_TO_CROWN_BLOOM:
            case SPATIAL_BALANCED_TRIANGLE_EMBRACE: {
                for (int i = 0; i < 3; ++i) set_zone(*list[i], 1.0f, 1.0f);
                break;
            }
            case SPATIAL_SPLIT_ZONE_PING_PONG:
            default: {
                if (mode_id == MODE_PULSED_TRI_ZONE_WINDUP) {
                    set_zone(v0, kMinor, 1.0f);
                    set_zone(v1, 1.0f, 1.0f);
                    set_zone(v2, 1.0f, kMinor);
                } else {
                    set_zone(v0, single_anchor_mode ? 1.0f : kMinor, 1.0f);
                    set_zone(v1, 1.0f, kMinor);
                    set_zone(v2, 1.0f, kMinor);
                }
                break;
            }
        }
    }

    // Smooth 2-D spatial panning across the contact sites of 3P/4P topologies (spec 4.2.2/4.2.3). (pan_x, pan_y) in
    // the unit disc: direction = focus point (+y anterior, +x right), magnitude = focus depth. Each electrode's weight
    // is multiplied by a cosine-shaped focus factor; all connected electrodes keep >= 8% so the projection never
    // changes electrode count (no 3<->2 jumps) and the zero-sum balance stays smooth.
    static void applyPan2DOverlay(
        ElectrodeTopology topo,
        float pan_x,
        float pan_y,
        ResolvedVoiceTargets& v0,
        ResolvedVoiceTargets& v1,
        ResolvedVoiceTargets& v2
    ) {
        if (topo != TOPOLOGY_3P_STAR && topo != TOPOLOGY_4P_TETRA) return;
        const bool is_4p = (topo == TOPOLOGY_4P_TETRA);
        const int  n     = is_4p ? 4 : 3;
        static constexpr float kPos3[3][2] = {{0.0f, 1.0f}, {-0.8660254f, -0.5f}, {0.8660254f, -0.5f}};
        static constexpr float kPos4[4][2] = {{-0.7071068f, 0.7071068f}, {0.7071068f, 0.7071068f},
                                              {-0.7071068f, -0.7071068f}, {0.7071068f, -0.7071068f}};
        float m = std::sqrt(pan_x * pan_x + pan_y * pan_y);
        float ux = 0.0f, uy = 0.0f;
        if (m > 1e-3f) { ux = pan_x / m; uy = pan_y / m; }
        m = std::min(1.0f, m);
        ResolvedVoiceTargets* list[3] = {&v0, &v1, &v2};
        for (int i = 0; i < 3; ++i) {
            float* e = list[i]->electrodes;
            float max_e = 0.0f;
            for (int c = 0; c < n; ++c) {
                const float* pos = is_4p ? kPos4[c] : kPos3[c];
                const float raw_focus = std::clamp(0.5f * (1.0f + ux * pos[0] + uy * pos[1]), 0.0f, 1.0f);
                const float focus = raw_focus * raw_focus;
                e[c] *= (1.0f - m) + m * (0.08f + 0.92f * focus);
                max_e = std::max(max_e, e[c]);
            }
            for (int c = n; c < 4; ++c) e[c] = 0.0f;
            if (max_e > 1e-6f) {
                for (int c = 0; c < n; ++c) e[c] = std::max(0.08f, e[c] / max_e);
            }
        }
    }
};

// ============================================================================
// SECTION 4: PAIRING PROTOCOL, CANONICAL COMMAND PARSER, SECURITY POLICY & SYNC
// ============================================================================

struct BenchTelemetryStats {
    uint32_t      tx_frames                 = 0;
    uint32_t      rx_loopback_ok            = 0;
    uint32_t      rx_responses_ok           = 0;
    uint32_t      rx_notifications          = 0;
    uint32_t      rx_rpc_errors             = 0;
    uint32_t      rx_nan_rejected           = 0;
    Stm32RpcError last_rpc_error_code       = STM32_ERR_NONE;
    bool          stm32_playing             = false;
    uint32_t      rx_crc_errors             = 0;
    uint32_t      min_tick_dt_us            = 999999;
    uint32_t      max_tick_dt_us            = 0;
    float         measured_tick_rate_hz     = 100.0f;
    size_t        last_frame_bytes          = 0;
    uint8_t       led_r                     = 0;
    uint8_t       led_g                     = 0;
    uint8_t       led_b                     = 0;

    bool          stm32_caps_received       = false;
    bool          stm32_cap_threephase      = false;
    bool          stm32_cap_fourphase       = true;
    bool          stm32_cap_multi_osc       = true;
    bool          stm32_cap_battery         = false;
    bool          stm32_cap_device_volume   = true;
    float         stm32_cap_max_amps        = 0.200f;

    float         stm32_knob_volume         = 0.0f;
    bool          stm32_knob_locked         = false;
    bool          knob_baseline_initialized = false;
    float         stm32_rms_amps[4]         = {0.0f, 0.0f, 0.0f, 0.0f};
    float         stm32_peak_amps[4]        = {0.0f, 0.0f, 0.0f, 0.0f};
    float         stm32_output_watts        = 0.0f;
    float         stm32_skin_watts          = 0.0f;
    float         stm32_coil_res_ohm[4]     = {0.0f, 0.0f, 0.0f, 0.0f};
    float         stm32_coil_react_ohm[4]   = {0.0f, 0.0f, 0.0f, 0.0f};
    float         stm32_skin_res_ohm[4]     = {0.0f, 0.0f, 0.0f, 0.0f};
    // STM32 output-path diagnostics (teleplots mo_dbg_0..7): knob scale, watchdog atten, plan scale, rms scale (window
    // minima), pulses played, empty plans, max planned peak (mA), max commanded voice current (mA). -1 = not received.
    float         stm32_dbg[8]              = {-1.0f, -1.0f, -1.0f, -1.0f, -1.0f, -1.0f, -1.0f, -1.0f};
    uint32_t      stm32_charge_limit_events = 0;
    uint32_t      stm32_carrier_adapt_events = 0;
    uint32_t      stm32_rms_limited_pulses  = 0;
    float         stm32_skin_react_ohm[4]   = {0.0f, 0.0f, 0.0f, 0.0f};
    float         stm32_temp_c              = 0.0f;
    float         stm32_v_sys_min           = 0.0f;
    float         stm32_v_boost_max         = 0.0f;
    float         stm32_boost_duty          = 0.0f;
    float         stm32_actual_pulse_hz     = 0.0f;
    float         stm32_v_drive             = 0.0f;
    float         stm32_transformer_util    = 0.0f;
    float         stm32_voltage_util        = 0.0f;
    float         stm32_battery_soc         = 0.0f;
    float         stm32_battery_v           = 0.0f;
    float         stm32_battery_watts       = 0.0f;
    bool          stm32_wall_power          = false;
    uint32_t      stm32_button_state        = 0;
    uint32_t      stm32_button_ts_ms        = 0;
    uint32_t      stm32_button_seq          = 0;
    uint32_t      stm32_button_down_ts_ms   = 0;
    uint32_t      stm32_button_hold_ms      = 0;

    float         stm32_rms_a_amps          = 0.0f;
    float         stm32_rms_b_amps          = 0.0f;
    float         stm32_res_a_ohm           = 0.0f;
    float         stm32_react_a_ohm         = 0.0f;

    uint32_t      stm32_boot_count          = 0;
    bool          stm32_fatal_error         = false;
    bool          physical_event_pending    = false;
    uint32_t      last_signal_stats_rx_ms   = 0;
    uint32_t      last_any_stm32_rx_ms      = 0;
    uint32_t      tx_write_timeouts         = 0; // v2.8 Issue #20: Track UART write timeouts
    uint32_t      pending_start_req_id      = 0; // v2.9 Issue #14: Match Start response by request ID
    bool          start_ack_received        = false;
    uint32_t      pending_stop_req_id       = 0; // V4.3 Protection #4: Track RequestSignalStop ACK timeout
    uint32_t      stop_sent_ms              = 0;
    bool          awaiting_stop_ack         = false;
    uint32_t      stm32_nrst_kill_pulses    = 0; // V4.3 Protection #4: Count GPIO36 NRST second-processor hardware kills
    bool          pending_nrst_kill_pulse   = false;
};

inline void processDecodedStm32Frame(
    const FocstimNanopbDecoder::DecodedRpcFrame& dec,
    BenchTelemetryStats& stats,
    uint32_t now_ms = 0
) {
    stats.last_any_stm32_rx_ms = now_ms;
    if (dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageResponse) {
        if (dec.error_code != STM32_ERR_NONE) {
            stats.rx_rpc_errors++;
            stats.last_rpc_error_code = dec.error_code;
            if (dec.error_code == STM32_ERR_ALREADY_PLAYING) {
                // v2.8 Issue #6, v2.9 Issue #14 & v2.10 Audit #9: Require non-zero pending_start_req_id match
                if (stats.pending_start_req_id != 0 && dec.id == stats.pending_start_req_id) {
                    stats.start_ack_received      = true;
                    stats.stm32_playing           = true;
                    stats.last_signal_stats_rx_ms = now_ms;
                }
            } else if (dec.error_code == STM32_ERR_POWER_NOT_PRESENT ||
                       dec.error_code == STM32_ERR_OUTPUT_NOT_SUPPORTED) {
                stats.stm32_playing      = false;
                stats.start_ack_received = false;
                stats.stm32_fatal_error  = true;
                if (dec.error_code == STM32_ERR_OUTPUT_NOT_SUPPORTED) {
                    stats.stm32_caps_received = true;
                    stats.stm32_cap_multi_osc = false;
                }
            }
        } else {
            stats.rx_responses_ok++;
            if (dec.which_payload == FocstimNanopbEncoder::kFieldRequestSignalStart) {
                // v2.9 Issue #14 & v2.10 Audit #9: Only mark start_ack_received when pending_start_req_id != 0 and matches dec.id
                if (stats.pending_start_req_id != 0 && dec.id == stats.pending_start_req_id) {
                    stats.start_ack_received      = true;
                    stats.stm32_playing           = true;
                    stats.last_signal_stats_rx_ms = now_ms;
                }
            } else if (dec.which_payload == FocstimNanopbEncoder::kFieldRequestSignalStop) {
                stats.stm32_playing       = false;
                stats.awaiting_stop_ack   = false;
                stats.pending_stop_req_id = 0;
                // v2.10 Issue #8: Only clear pending_start_req_id if the Stop ACK is newer than the pending Start
                if (stats.pending_start_req_id == 0 || dec.id >= stats.pending_start_req_id) {
                    stats.start_ack_received   = false;
                    stats.pending_start_req_id = 0;
                }
            } else if (dec.which_payload == FocstimNanopbEncoder::kFieldRequestCapabilitiesGet) {
                stats.stm32_caps_received     = true;
                stats.stm32_cap_threephase    = dec.cap_threephase;
                stats.stm32_cap_fourphase     = dec.cap_fourphase;
                stats.stm32_cap_battery       = dec.cap_battery;
                stats.stm32_cap_device_volume = dec.cap_device_volume;
                if (dec.cap_max_amps > 0.0f) {
                    stats.stm32_cap_max_amps = dec.cap_max_amps;
                }
                stats.stm32_cap_multi_osc     = dec.cap_multi_osc;
            } else if (stats.stm32_playing) {
                // v2.8 Issue #6: Refresh play-state heartbeat timestamp on axis-batch responses while playing
                stats.last_signal_stats_rx_ms = now_ms;
            }
        }
    } else if (dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageNotification) {
        stats.rx_notifications++;
        if (dec.which_payload == FocstimNanopbDecoder::kNotifBoot) {
            stats.stm32_playing       = false;
            stats.stm32_caps_received = false;
            stats.awaiting_stop_ack   = false;
            stats.pending_stop_req_id = 0;
            stats.stm32_knob_volume   = 0.0f;
            stats.stm32_knob_locked   = false;
            stats.stm32_boot_count++;
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifDeviceVolume) {
            if (!stats.knob_baseline_initialized) {
                stats.knob_baseline_initialized = true;
            }
            stats.stm32_knob_volume = dec.notif_volume;
            stats.stm32_knob_locked = dec.notif_locked;
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifCurrents) {
            for (int i = 0; i < 4; ++i) {
                stats.stm32_rms_amps[i]  = dec.notif_rms_amps[i];
                stats.stm32_peak_amps[i] = dec.notif_peak_amps[i];
            }
            stats.stm32_rms_a_amps   = stats.stm32_rms_amps[0];
            stats.stm32_rms_b_amps   = stats.stm32_rms_amps[1];
            stats.stm32_output_watts = dec.notif_output_watts;
            stats.stm32_skin_watts   = dec.notif_skin_watts;
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifOutputResistance) {
            for (int i = 0; i < 4; ++i) {
                stats.stm32_coil_res_ohm[i]   = dec.notif_res_ohm[i];
                stats.stm32_coil_react_ohm[i] = dec.notif_react_ohm[i];
            }
            stats.stm32_res_a_ohm   = stats.stm32_coil_res_ohm[0];
            stats.stm32_react_a_ohm = stats.stm32_coil_react_ohm[0];
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifSkinResistance) {
            for (int i = 0; i < 4; ++i) {
                stats.stm32_skin_res_ohm[i]   = dec.notif_res_ohm[i];
                stats.stm32_skin_react_ohm[i] = dec.notif_react_ohm[i];
            }
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifSystemStats) {
            stats.stm32_temp_c      = dec.notif_temp_stm32;
            stats.stm32_v_sys_min   = dec.notif_v_sys_min;
            stats.stm32_v_boost_max = dec.notif_v_boost_max;
            stats.stm32_boost_duty  = dec.notif_boost_duty;
            if (stats.stm32_playing && now_ms > 0 && stats.last_signal_stats_rx_ms > 0 &&
                static_cast<int32_t>(now_ms - stats.last_signal_stats_rx_ms) > static_cast<int32_t>(kStm32PlayStateTimeoutMs)) {
                stats.stm32_playing = false;
            }
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifSignalStats) {
            stats.stm32_actual_pulse_hz  = dec.notif_actual_pulse_hz;
            stats.stm32_v_drive          = dec.notif_v_drive;
            stats.stm32_transformer_util = dec.notif_transformer_util;
            stats.stm32_voltage_util     = dec.notif_voltage_util;
            if (dec.notif_actual_pulse_hz <= 0.0f && dec.notif_v_drive <= 0.0f &&
                dec.notif_transformer_util <= 0.0f && dec.notif_voltage_util <= 0.0f) {
                // Only clear stm32_playing from zero signal stats when idle; while armed, STM32 can legitimately
                // report 0 drive during 0-power / breather / drop pauses and always emits explicit stm32_play_state=0 on stop.
                if (!stats.start_ack_received && stats.pending_start_req_id == 0) {
                    stats.stm32_playing = false;
                }
            } else if (stats.start_ack_received) {
                // v2.10 Issue #8: Only set stm32_playing=true from stats after Start ACK is received for current session
                stats.stm32_playing           = true;
                stats.last_signal_stats_rx_ms = now_ms;
            }
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifBattery) {
            stats.stm32_battery_v     = dec.notif_battery_v;
            stats.stm32_battery_watts = dec.notif_battery_watts;
            stats.stm32_battery_soc   = dec.notif_battery_soc;
            stats.stm32_wall_power    = dec.notif_wall_power;
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifButtonPress) {
            const uint32_t prev_btn_state = stats.stm32_button_state;
            stats.stm32_button_state = dec.notif_button_state;
            stats.stm32_button_ts_ms = dec.notif_button_ts_ms;
            if (dec.notif_button_state == 1u) {
                if (prev_btn_state != 1u) {
                    stats.stm32_button_down_ts_ms = dec.notif_button_ts_ms;
                }
                stats.physical_event_pending = true;
            } else if (dec.notif_button_state == 2u && prev_btn_state == 1u) {
                stats.stm32_button_hold_ms = (dec.notif_button_ts_ms >= stats.stm32_button_down_ts_ms)
                    ? (dec.notif_button_ts_ms - stats.stm32_button_down_ts_ms)
                    : 0u;
                stats.stm32_button_seq++;
            }
        } else if (dec.which_payload == FocstimNanopbDecoder::kNotifDebugTeleplot) {
            if (std::strncmp(dec.notif_teleplot_id, "mo_dbg_", 7) == 0 &&
                dec.notif_teleplot_id[7] >= '0' && dec.notif_teleplot_id[7] <= '7' && dec.notif_teleplot_id[8] == 0) {
                stats.stm32_dbg[dec.notif_teleplot_id[7] - '0'] = dec.notif_teleplot_val;
            } else if (std::strcmp(dec.notif_teleplot_id, "mo_charge_limit_events") == 0) {
                stats.stm32_charge_limit_events = static_cast<uint32_t>(std::max(0.0f, dec.notif_teleplot_val));
            } else if (std::strcmp(dec.notif_teleplot_id, "mo_carrier_adapt_events") == 0) {
                stats.stm32_carrier_adapt_events = static_cast<uint32_t>(std::max(0.0f, dec.notif_teleplot_val));
            } else if (std::strcmp(dec.notif_teleplot_id, "mo_rms_limited_pulses") == 0) {
                stats.stm32_rms_limited_pulses = static_cast<uint32_t>(std::max(0.0f, dec.notif_teleplot_val));
            } else if (std::strcmp(dec.notif_teleplot_id, "stm32_play_state") == 0) {
                // v2.9 Issue #14 & v2.10 Issue #8: Only allow heartbeat=1 to mark playing after Start ACK;
                // heartbeat=0 is always honored once Start ACK was received or when idle.
                if (dec.notif_teleplot_val > 0.5f) {
                    if (stats.start_ack_received) {
                        stats.stm32_playing           = true;
                        stats.last_signal_stats_rx_ms = now_ms;
                    }
                } else if (stats.start_ack_received || stats.pending_start_req_id == 0) {
                    stats.stm32_playing       = false;
                    stats.awaiting_stop_ack   = false;
                    stats.pending_stop_req_id = 0;
                }
            }
        }
    } else if (dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageRequest) {
        stats.rx_loopback_ok++;
    }
}

inline size_t formatHelloAckJsonLine(
    OperatingMode op_mode,
    const HypnoMacroStateFrame& macro,
    const BenchTelemetryStats& stats,
    const uint8_t ip_bytes[4],
    char* out_buf,
    size_t max_out,
    bool tcp_arm_en = false,
    bool tok_prov = false,
    unsigned stack_free = 0
) {
    if (out_buf == nullptr || max_out < 128) return 0;
    int n = std::snprintf(
        out_buf,
        max_out,
        "$HYPNO,hello_ack,{\"fw\":\"%s\",\"chip\":\"ESP32-S3\",\"cores\":2,"
        "\"op_mode\":\"%s\",\"synth_src\":%u,\"ip\":\"%u.%u.%u.%u\",\"tcp_port\":55533,"
        "\"stm32_caps\":{\"rx\":%s,\"fourphase\":%s,\"multi_osc\":%s,\"battery\":%s,\"knob\":%s,\"max_mA\":%.1f},"
        "\"safety\":{\"fw_ceil_0_200\":%.1f,\"fw_max_mA\":%.1f,\"wd_ms\":%u},"
        "\"tcp_arm_en\":%s,\"tok_prov\":%s,\"stack_free\":%u}\r\n",
        kFirmwareVersion,
        (op_mode == OPERATING_MULTI_OSC_STREAMER) ? "MULTI_OSC_STREAMER" : "BRIDGE_PASSTHROUGH",
        static_cast<unsigned>(macro.synth_source_mode),
        ip_bytes[0], ip_bytes[1], ip_bytes[2], ip_bytes[3],
        stats.stm32_caps_received ? "true" : "false",
        stats.stm32_cap_fourphase ? "true" : "false",
        stats.stm32_cap_multi_osc ? "true" : "false",
        stats.stm32_cap_battery ? "true" : "false",
        stats.stm32_cap_device_volume ? "true" : "false",
        stats.stm32_cap_max_amps * 1000.0f,
        kFirmwareHardCeiling0_200,
        kFirmwareMaxBodyCurrentAmps * 1000.0f,
        static_cast<unsigned>(EspSafetyGatekeeper::kWatchdogTimeoutMs),
        tcp_arm_en ? "true" : "false",
        tok_prov ? "true" : "false",
        stack_free
    );
    return (n > 0 && static_cast<size_t>(n) < max_out) ? static_cast<size_t>(n) : 0;
}

// v2.9 Issue #5: Compact stream ACK (~70 B) for 25 Hz macro/voices frames so high-rate streaming
// never truncates or floods UART/TCP buffers with 859 B full status replies on every frame.
inline size_t formatStreamAckJsonLine(
    uint32_t seq_no,
    bool armed,
    float master_amps,
    bool latched,
    char* out_buf,
    size_t max_out
) {
    if (out_buf == nullptr || max_out < 64) return 0;
    int n = std::snprintf(
        out_buf,
        max_out,
        "{\"type\":\"ack\",\"seq\":%lu,\"armed\":%s,\"master_mA\":%.2f,\"latch\":%s}\r\n",
        static_cast<unsigned long>(seq_no),
        armed ? "true" : "false",
        master_amps * 1000.0f,
        latched ? "true" : "false"
    );
    return (n > 0 && static_cast<size_t>(n) < max_out) ? static_cast<size_t>(n) : 0;
}

inline size_t formatTelemetryJsonLine(
    const ResolvedMultiOscTargets& targets,
    const EspSafetyGatekeeper& gatekeeper,
    const BenchTelemetryStats& stats,
    char* out_buf,
    size_t max_out
) {
    if (out_buf == nullptr || max_out < 256) return 0;
    int n = std::snprintf(
        out_buf,
        max_out,
        "$HYPNO,telem,{\"seq\":%lu,\"src\":%u,\"armed\":%s,\"playing\":%s,\"wd_trip\":%s,\"wd_latch\":%s,"
        "\"tick_hz\":%.1f,\"power\":[%.1f,%.1f,%.1f],\"i_body_mA\":%.2f,\"i_ceil_mA\":%.2f,\"steer\":%.2f,\"ramp_ms\":%lu,"
        "\"duty\":%.2f,\"rate_ratio\":%.2f,\"v_deliv\":[%.2f,%.2f,%.2f],"
        "\"events\":[%d,%d,%d,%d],"
        "\"v0\":[%.2f,%.0f,%.1f,%.2f],"
        "\"v1\":[%.2f,%.0f,%.1f,%.2f],"
        "\"v2\":[%.2f,%.0f,%.1f,%.2f],"
        "\"knob\":[%.3f,%s],\"btn\":%lu,\"btn_seq\":%lu,\"btn_ms\":%lu,"
        "\"rms_mA\":[%.2f,%.2f,%.2f,%.2f],\"skin_W\":%.3f,"
        "\"skin_z\":[[%.1f,%.1f],[%.1f,%.1f],[%.1f,%.1f],[%.1f,%.1f]],"
        "\"coil_z\":[[%.1f,%.1f],[%.1f,%.1f]],"
        "\"sys\":[%.1f,%.1f,%.2f,%.2f,%.1f],"
        "\"bat\":[%.1f,%.2f,%s],\"bp_s\":%.2f,"
        "\"ellip\":[%.2f,%d],\"peel\":[%u,%u,%u,%u],\"peel_g\":[%.2f,%.2f,%.2f,%.2f],\"wet_hz\":%.0f,"
        "\"lim\":[%lu,%lu,%lu],"
        "\"e2\":[%u,%.2f,%.2f,%u,%d],"
        "\"stm\":[%.3f,%.3f,%.3f,%.3f,%.0f,%.0f,%.2f,%.2f]}\n",
        static_cast<unsigned long>(targets.seq_no),
        static_cast<unsigned>(targets.synth_source),
        targets.armed ? "true" : "false",
        stats.stm32_playing ? "true" : "false",
        gatekeeper.isWatchdogTripped() ? "true" : "false",
        gatekeeper.isWatchdogLatchedDisarm() ? "true" : "false",
        stats.measured_tick_rate_hz,
        gatekeeper.getLivePower0_200(),
        gatekeeper.getTargetPower0_200(),
        gatekeeper.getEffectiveCeiling0_200(),
        targets.master_body_current_amps * 1000.0f,
        targets.hard_ceiling_amps * 1000.0f,
        targets.steer_2nd_harm_ratio,
        static_cast<unsigned long>(targets.ramp_interval_ms),
        targets.combined_duty_cycle,
        targets.rate_delivery_ratio,
        targets.voice_rate_delivery_ratio[0],
        targets.voice_rate_delivery_ratio[1],
        targets.voice_rate_delivery_ratio[2],
        targets.in_inhale_peak_crest ? 1 : 0,
        targets.in_exhale_off_flare ? 1 : 0,
        targets.in_refractory_dip ? 1 : 0,
        targets.in_afterglow_valley ? 1 : 0,
        targets.voices[0].amplitude_norm, targets.voices[0].carrier_freq_hz, targets.voices[0].pulse_freq_hz, targets.voices[0].iso_scale_applied,
        targets.voices[1].amplitude_norm, targets.voices[1].carrier_freq_hz, targets.voices[1].pulse_freq_hz, targets.voices[1].iso_scale_applied,
        targets.voices[2].amplitude_norm, targets.voices[2].carrier_freq_hz, targets.voices[2].pulse_freq_hz, targets.voices[2].iso_scale_applied,
        stats.stm32_knob_volume, stats.stm32_knob_locked ? "true" : "false",
        static_cast<unsigned long>(stats.stm32_button_state),
        static_cast<unsigned long>(stats.stm32_button_seq),
        static_cast<unsigned long>(stats.stm32_button_hold_ms),
        stats.stm32_rms_amps[0] * 1000.0f, stats.stm32_rms_amps[1] * 1000.0f, stats.stm32_rms_amps[2] * 1000.0f, stats.stm32_rms_amps[3] * 1000.0f,
        stats.stm32_skin_watts,
        stats.stm32_skin_res_ohm[0], stats.stm32_skin_react_ohm[0],
        stats.stm32_skin_res_ohm[1], stats.stm32_skin_react_ohm[1],
        stats.stm32_skin_res_ohm[2], stats.stm32_skin_react_ohm[2],
        stats.stm32_skin_res_ohm[3], stats.stm32_skin_react_ohm[3],
        stats.stm32_coil_res_ohm[0], stats.stm32_coil_react_ohm[0],
        stats.stm32_coil_res_ohm[1], stats.stm32_coil_react_ohm[1],
        stats.stm32_temp_c, stats.stm32_v_boost_max, stats.stm32_transformer_util, stats.stm32_voltage_util, stats.stm32_actual_pulse_hz,
        stats.stm32_battery_soc * 100.0f, stats.stm32_battery_v, stats.stm32_wall_power ? "true" : "false",
        targets.breath_period_s,
        targets.carrier_ellipticity, targets.carrier_hand_abc ? 1 : 0,
        static_cast<unsigned>(targets.peel_state[0]), static_cast<unsigned>(targets.peel_state[1]),
        static_cast<unsigned>(targets.peel_state[2]), static_cast<unsigned>(targets.peel_state[3]),
        targets.peel_gain[0], targets.peel_gain[1], targets.peel_gain[2], targets.peel_gain[3],
        targets.wetting_boost_hz,
        static_cast<unsigned long>(stats.stm32_charge_limit_events),
        static_cast<unsigned long>(stats.stm32_carrier_adapt_events),
        static_cast<unsigned long>(stats.stm32_rms_limited_pulses),
        targets.engine2 ? 2u : 1u, targets.q_level_uc, targets.q_cap_uc,
        targets.breather_active ? 1u : 0u, static_cast<int>(targets.contraction_k),
        stats.stm32_dbg[0], stats.stm32_dbg[1], stats.stm32_dbg[2], stats.stm32_dbg[3],
        stats.stm32_dbg[4], stats.stm32_dbg[5], stats.stm32_dbg[6], stats.stm32_dbg[7]
    );
    return (n > 0 && static_cast<size_t>(n) < max_out) ? static_cast<size_t>(n) : 0;
}

namespace json_detail {
inline const char* findKeyVal(const char* json, const char* key) {
    if (!json || !key) return nullptr;
    char pat[40];
    int plen = std::snprintf(pat, sizeof(pat), "\"%s\"", key);
    if (plen <= 0 || static_cast<size_t>(plen) >= sizeof(pat)) return nullptr;
    const char* p = std::strstr(json, pat);
    if (!p) return nullptr;
    p += plen;
    while (*p == ' ' || *p == '\t') ++p;
    if (*p != ':') return nullptr;
    ++p;
    while (*p == ' ' || *p == '\t') ++p;
    return p;
}

inline bool extractString(const char* json, const char* key, char* out_str, size_t max_len) {
    if (!out_str || max_len == 0) return false;
    out_str[0] = '\0';
    const char* p = findKeyVal(json, key);
    if (!p || *p != '"') return false;
    ++p;
    size_t i = 0;
    while (*p && *p != '"') {
        if (*p == '\\' && *(p + 1) != '\0') ++p;
        if (i + 1 >= max_len) return false;
        out_str[i++] = *p++;
    }
    if (*p != '"') return false;
    out_str[i] = '\0';
    return true;
}

inline bool extractFloatChecked(const char* json, const char* key, float& out_v, bool& io_had_nan) {
    const char* p = findKeyVal(json, key);
    if (!p) return false;
    char* endp = nullptr;
    float v = std::strtof(p, &endp);
    if (endp == p) {
        if (std::strncmp(p, "NaN", 3) == 0 || std::strncmp(p, "nan", 3) == 0 ||
            std::strncmp(p, "Inf", 3) == 0 || std::strncmp(p, "-Inf", 4) == 0) {
            io_had_nan = true;
        }
        return false;
    }
    if (!std::isfinite(v)) {
        io_had_nan = true;
        return false;
    }
    out_v = v;
    return true;
}

inline bool extractFloat(const char* json, const char* key, float& out_v) {
    bool dummy = false;
    return extractFloatChecked(json, key, out_v, dummy);
}

inline bool extractInt(const char* json, const char* key, int& out_v) {
    const char* p = findKeyVal(json, key);
    if (!p) return false;
    if (std::strncmp(p, "true", 4) == 0) { out_v = 1; return true; }
    if (std::strncmp(p, "false", 5) == 0) { out_v = 0; return true; }
    char* endp = nullptr;
    long v = std::strtol(p, &endp, 10);
    if (endp == p) return false;
    out_v = static_cast<int>(v);
    return true;
}
} // namespace json_detail

enum class CanonicalCmdType : uint8_t {
    CMD_UNKNOWN = 0,
    CMD_STATUS,
    CMD_DISARM,
    CMD_ARM,
    CMD_AUTH,
    CMD_GETCHALLENGE,
    CMD_AUTH_HMAC,
    CMD_SHOWTOKEN,
    CMD_SETTOKEN,
    CMD_TCPARM,
    CMD_TCPBRIDGE,
    CMD_PLAINAUTH,
    CMD_SETCAL,
    CMD_STEERSIGN,
    CMD_HELLO,
    CMD_MACRO,
    CMD_VOICES,
    CMD_CAL,
    CMD_STANDALONE,
    CMD_TELEMRATE,
    CMD_LOCKKNOB,
    CMD_POWER,
    CMD_LIMIT,
    CMD_MODE,
    CMD_SPATIAL,
    CMD_CLIMAX,
    CMD_FLOOR,
    CMD_ISOCAL,
    CMD_WIFI,
    CMD_TOPO,
    CMD_BRIDGE,
    CMD_STREAMER,
    CMD_LOOPBACK,
    CMD_ISO,
    CMD_WATCHDOGTEST,
    CMD_TCPMAC,
    CMD_STM32DFU,
    CMD_STM32RESET,
    CMD_SETKNOB,        // v4: `setknob <0..1>` host target strength -> STM32 knob position (keeps knob == target)
    CMD_COUNT
};

// v2.9 Issue #19: Compile-time static_assert verification over all CanonicalCmdType enum values
inline constexpr bool isCanonicalCommandHandled(CanonicalCmdType t) {
    switch (t) {
        case CanonicalCmdType::CMD_STATUS:
        case CanonicalCmdType::CMD_DISARM:
        case CanonicalCmdType::CMD_ARM:
        case CanonicalCmdType::CMD_AUTH:
        case CanonicalCmdType::CMD_GETCHALLENGE:
        case CanonicalCmdType::CMD_AUTH_HMAC:
        case CanonicalCmdType::CMD_SHOWTOKEN:
        case CanonicalCmdType::CMD_SETTOKEN:
        case CanonicalCmdType::CMD_TCPARM:
        case CanonicalCmdType::CMD_TCPBRIDGE:
        case CanonicalCmdType::CMD_PLAINAUTH:
        case CanonicalCmdType::CMD_SETCAL:
        case CanonicalCmdType::CMD_STEERSIGN:
        case CanonicalCmdType::CMD_HELLO:
        case CanonicalCmdType::CMD_MACRO:
        case CanonicalCmdType::CMD_VOICES:
        case CanonicalCmdType::CMD_CAL:
        case CanonicalCmdType::CMD_STANDALONE:
        case CanonicalCmdType::CMD_TELEMRATE:
        case CanonicalCmdType::CMD_LOCKKNOB:
        case CanonicalCmdType::CMD_POWER:
        case CanonicalCmdType::CMD_LIMIT:
        case CanonicalCmdType::CMD_MODE:
        case CanonicalCmdType::CMD_SPATIAL:
        case CanonicalCmdType::CMD_CLIMAX:
        case CanonicalCmdType::CMD_FLOOR:
        case CanonicalCmdType::CMD_ISOCAL:
        case CanonicalCmdType::CMD_WIFI:
        case CanonicalCmdType::CMD_TOPO:
        case CanonicalCmdType::CMD_BRIDGE:
        case CanonicalCmdType::CMD_STREAMER:
        case CanonicalCmdType::CMD_LOOPBACK:
        case CanonicalCmdType::CMD_ISO:
        case CanonicalCmdType::CMD_WATCHDOGTEST:
        case CanonicalCmdType::CMD_TCPMAC:
        case CanonicalCmdType::CMD_STM32DFU:
        case CanonicalCmdType::CMD_STM32RESET:
        case CanonicalCmdType::CMD_SETKNOB:
            return true;
        case CanonicalCmdType::CMD_UNKNOWN:
        case CanonicalCmdType::CMD_COUNT:
        default:
            return false;
    }
}

inline constexpr bool verifyAllCanonicalCommandsHandled() {
    for (uint8_t i = 1; i < static_cast<uint8_t>(CanonicalCmdType::CMD_COUNT); ++i) {
        if (!isCanonicalCommandHandled(static_cast<CanonicalCmdType>(i))) {
            return false;
        }
    }
    return !isCanonicalCommandHandled(CanonicalCmdType::CMD_UNKNOWN) &&
           !isCanonicalCommandHandled(CanonicalCmdType::CMD_COUNT);
}
static_assert(verifyAllCanonicalCommandsHandled(), "All CanonicalCmdType enum values must be handled");

inline constexpr const char* canonicalCmdTypeName(CanonicalCmdType t) {
    switch (t) {
        case CanonicalCmdType::CMD_STATUS:       return "status";
        case CanonicalCmdType::CMD_DISARM:       return "disarm";
        case CanonicalCmdType::CMD_ARM:          return "arm";
        case CanonicalCmdType::CMD_AUTH:         return "auth";
        case CanonicalCmdType::CMD_GETCHALLENGE: return "getchallenge";
        case CanonicalCmdType::CMD_AUTH_HMAC:    return "auth_hmac";
        case CanonicalCmdType::CMD_SHOWTOKEN:    return "showtoken";
        case CanonicalCmdType::CMD_SETTOKEN:     return "settoken";
        case CanonicalCmdType::CMD_TCPARM:       return "tcparm";
        case CanonicalCmdType::CMD_TCPBRIDGE:    return "tcpbridge";
        case CanonicalCmdType::CMD_PLAINAUTH:    return "plainauth";
        case CanonicalCmdType::CMD_SETCAL:       return "setcal";
        case CanonicalCmdType::CMD_STEERSIGN:    return "steersign";
        case CanonicalCmdType::CMD_HELLO:        return "hello";
        case CanonicalCmdType::CMD_MACRO:        return "macro";
        case CanonicalCmdType::CMD_VOICES:       return "voices";
        case CanonicalCmdType::CMD_CAL:          return "cal";
        case CanonicalCmdType::CMD_STANDALONE:   return "standalone";
        case CanonicalCmdType::CMD_TELEMRATE:    return "telemrate";
        case CanonicalCmdType::CMD_LOCKKNOB:     return "lockknob";
        case CanonicalCmdType::CMD_POWER:        return "power";
        case CanonicalCmdType::CMD_LIMIT:        return "limit";
        case CanonicalCmdType::CMD_MODE:         return "mode";
        case CanonicalCmdType::CMD_SPATIAL:      return "spatial";
        case CanonicalCmdType::CMD_CLIMAX:       return "climax";
        case CanonicalCmdType::CMD_FLOOR:        return "floor";
        case CanonicalCmdType::CMD_ISOCAL:       return "isocal";
        case CanonicalCmdType::CMD_WIFI:         return "wifi";
        case CanonicalCmdType::CMD_TOPO:         return "topo";
        case CanonicalCmdType::CMD_BRIDGE:       return "bridge";
        case CanonicalCmdType::CMD_STREAMER:     return "streamer";
        case CanonicalCmdType::CMD_LOOPBACK:     return "loopback";
        case CanonicalCmdType::CMD_ISO:          return "iso";
        case CanonicalCmdType::CMD_WATCHDOGTEST: return "watchdogtest";
        case CanonicalCmdType::CMD_TCPMAC:       return "tcpmac";
        case CanonicalCmdType::CMD_STM32DFU:     return "stm32dfu";
        case CanonicalCmdType::CMD_STM32RESET:   return "stm32reset";
        case CanonicalCmdType::CMD_SETKNOB:      return "setknob";
        default:                                 return "unknown";
    }
}

// v2.10 Issue #1: Strip the "mac":"..." field (and its separator comma) from a JSON line so the
// session MAC covers the exact received command payload bytes (power, ceil, boost, climax, mode, v0..v2).
inline void stripJsonMacField(const char* raw_json, char* out_clean, size_t max_out) {
    if (!out_clean || max_out == 0) return;
    out_clean[0] = '\0';
    if (!raw_json) return;
    size_t len = std::strlen(raw_json);
    while (len > 0 && (raw_json[len - 1] == '\r' || raw_json[len - 1] == '\n' ||
                       raw_json[len - 1] == ' '  || raw_json[len - 1] == '\t')) {
        len--;
    }
    const char* key_pos = nullptr;
    const char* search = raw_json;
    while (search < raw_json + len) {
        const char* hit = std::strstr(search, "\"mac\"");
        if (!hit || hit >= raw_json + len) break;
        const char* after = hit + 5;
        while (after < raw_json + len && (*after == ' ' || *after == '\t')) ++after;
        if (after < raw_json + len && *after == ':') {
            key_pos = hit;
            break;
        }
        search = hit + 5;
    }
    if (!key_pos) {
        size_t copy_n = std::min(len, max_out - 1);
        std::memcpy(out_clean, raw_json, copy_n);
        out_clean[copy_n] = '\0';
        return;
    }
    const char* val_start = key_pos + 5;
    while (val_start < raw_json + len && (*val_start == ' ' || *val_start == '\t' || *val_start == ':')) ++val_start;
    const char* val_end = val_start;
    if (val_start < raw_json + len && *val_start == '"') {
        val_end = val_start + 1;
        while (val_end < raw_json + len && *val_end != '"') {
            if (*val_end == '\\' && (val_end + 1) < raw_json + len) val_end += 2;
            else val_end++;
        }
        if (val_end < raw_json + len && *val_end == '"') val_end++;
    } else {
        while (val_end < raw_json + len && *val_end != ',' && *val_end != '}') val_end++;
    }
    const char* remove_start = key_pos;
    const char* remove_end   = val_end;
    const char* prev = key_pos;
    while (prev > raw_json && (*(prev - 1) == ' ' || *(prev - 1) == '\t')) --prev;
    if (prev > raw_json && *(prev - 1) == ',') {
        remove_start = prev - 1;
    } else {
        const char* next = val_end;
        while (next < raw_json + len && (*next == ' ' || *next == '\t')) ++next;
        if (next < raw_json + len && *next == ',') {
            remove_end = next + 1;
            while (remove_end < raw_json + len && (*remove_end == ' ' || *remove_end == '\t')) ++remove_end;
        }
    }
    size_t part1 = static_cast<size_t>(remove_start - raw_json);
    size_t part2 = static_cast<size_t>((raw_json + len) - remove_end);
    size_t pos = 0;
    size_t n1 = std::min(part1, max_out - 1);
    std::memcpy(out_clean, raw_json, n1);
    pos += n1;
    if (pos < max_out - 1 && part2 > 0) {
        size_t n2 = std::min(part2, (max_out - 1) - pos);
        std::memcpy(out_clean + pos, remove_end, n2);
        pos += n2;
    }
    out_clean[pos] = '\0';
}

struct ParsedCommand {
    CanonicalCmdType type               = CanonicalCmdType::CMD_UNKNOWN;
    bool             is_json            = false;
    bool             has_armed          = false; // v2.9 Issue #2: Distinguish explicit "armed" key from delta JSON frame
    bool             wants_arm          = false;
    bool             wants_disarm       = false; // v2.9 Issue #2: Explicit disarm intent (armed=0 or FLAG_DISARM_CLEAN)
    bool             wants_lock         = false;
    bool             standalone_en      = false;
    bool             has_nan_or_inf     = false; // v2.8 Issue #24: Count NaN/Inf/overflow in ASCII & JSON args
    bool             has_msg_seq        = false; // v2.9 Issue #12: Per-message monotonic sequence number
    bool             has_msg_mac        = false; // v2.9 Issue #12: Per-message HMAC-SHA256 tag
    uint32_t         msg_seq            = 0;
    char             msg_mac[68]        = {0};
    char             clean_payload[1024] = {0};  // v2.10 Issue #1 (v4: 1023-char lines): Exact received payload with "mac" removed
    int              int_arg            = 0;
    int              int_arg1           = 0;
    int              int_arg2           = 0;
    int              int_arg3           = 0;
    int              int_arg4           = 0;
    float            float_arg1         = 0.0f;
    float            float_arg2         = 0.0f;
    float            float_arg3         = 0.0f;
    int              parsed_arity       = 0;
    char             str_arg1[68]       = {0};
    char             str_arg2[68]       = {0};
    const char*      body_ptr           = nullptr;
};

inline bool matchAsciiKeywordCI(const char* s, const char* kw, const char** out_rest = nullptr) {
    if (!s || !kw) return false;
    while (*s == ' ' || *s == '\t') ++s;
    size_t klen = std::strlen(kw);
    for (size_t i = 0; i < klen; ++i) {
        if (std::tolower(static_cast<unsigned char>(s[i])) != std::tolower(static_cast<unsigned char>(kw[i]))) {
            return false;
        }
    }
    char next_c = s[klen];
    if (next_c != '\0' && next_c != ' ' && next_c != '\t' && next_c != ',' && next_c != '\r' && next_c != '\n') {
        return false;
    }
    const char* rest = s + klen;
    while (*rest == ' ' || *rest == '\t' || *rest == ',') ++rest;
    if (out_rest) *out_rest = rest;
    return true;
}

inline bool parseFiniteFloatToken(const char*& io_cursor, float& out_val, bool& io_had_nan) {
    if (!io_cursor) return false;
    const char* p = io_cursor;
    while (*p == ' ' || *p == '\t' || *p == ',') ++p;
    if (*p == '\0' || *p == '\r' || *p == '\n') return false;
    char* endp = nullptr;
    float v = std::strtof(p, &endp);
    if (endp == p) {
        if (matchAsciiKeywordCI(p, "nan") || matchAsciiKeywordCI(p, "-nan") ||
            matchAsciiKeywordCI(p, "inf") || matchAsciiKeywordCI(p, "-inf") ||
            matchAsciiKeywordCI(p, "+inf")) {
            io_had_nan = true;
        }
        return false;
    }
    if (!std::isfinite(v)) {
        io_had_nan = true;
        return false;
    }
    out_val = v;
    io_cursor = endp;
    return true;
}

inline bool parseCanonicalCommand(const char* raw_line, ParsedCommand& out, uint32_t* io_nan_rejected = nullptr) {
    out = {};
    if (!raw_line) return false;
    const char* p = raw_line;
    while (*p == ' ' || *p == '\t') ++p;
    if (matchAsciiKeywordCI(p, "$hypno", &p)) {
        while (*p == ' ' || *p == '\t' || *p == ',') ++p;
    }
    if (*p == '\0') return false;
    out.body_ptr = p;

    if (*p == '{') {
        out.is_json = true;
        stripJsonMacField(p, out.clean_payload, sizeof(out.clean_payload));
        char jtype[24] = {0};
        if (!json_detail::extractString(p, "type", jtype, sizeof(jtype))) {
            out.type = CanonicalCmdType::CMD_UNKNOWN;
            return false;
        }
        json_detail::extractString(p, "token", out.str_arg1, sizeof(out.str_arg1));
        if (json_detail::extractString(p, "mac", out.msg_mac, sizeof(out.msg_mac))) {
            out.has_msg_mac = (out.msg_mac[0] != '\0');
        }
        int seq_iv = 0;
        if (json_detail::extractInt(p, "seq", seq_iv) && seq_iv > 0) {
            out.has_msg_seq = true;
            out.msg_seq     = static_cast<uint32_t>(seq_iv);
        }
        int armed_iv = 0;
        bool has_armed = json_detail::extractInt(p, "armed", armed_iv);
        int flags_iv = 0;
        bool has_flags = json_detail::extractInt(p, "flags", flags_iv);
        bool flags_disarm = has_flags &&
                            (((static_cast<uint32_t>(flags_iv) & FLAG_DISARM_CLEAN) != 0) ||
                             ((static_cast<uint32_t>(flags_iv) & FLAG_ARMED) == 0));
        out.has_armed    = has_armed;
        out.wants_arm    = has_armed && (armed_iv != 0) && !flags_disarm;
        // v2.9 Issue #2: Only treat a frame as disarm intent when "armed":0 or FLAG_DISARM_CLEAN is explicitly sent!
        out.wants_disarm = (has_armed && (armed_iv == 0)) || flags_disarm;

        if (std::strcmp(jtype, "hello") == 0) {
            out.type = CanonicalCmdType::CMD_HELLO;
            return true;
        } else if (std::strcmp(jtype, "status") == 0) {
            out.type = CanonicalCmdType::CMD_STATUS;
            return true;
        } else if (std::strcmp(jtype, "disarm") == 0 || std::strcmp(jtype, "clearlatch") == 0) {
            out.type         = CanonicalCmdType::CMD_DISARM;
            out.wants_arm    = false;
            out.wants_disarm = true;
            return true;
        } else if (std::strcmp(jtype, "cal") == 0) {
            out.type = CanonicalCmdType::CMD_CAL;
            return true;
        } else if (std::strcmp(jtype, "standalone") == 0) {
            out.type = CanonicalCmdType::CMD_STANDALONE;
            int en_iv = 1;
            json_detail::extractInt(p, "enable", en_iv);
            out.standalone_en = (en_iv != 0);
            if (!has_armed) out.wants_arm = out.standalone_en;
            out.wants_disarm = !out.standalone_en || (has_armed && (armed_iv == 0));
            return true;
        } else if (std::strcmp(jtype, "macro") == 0) {
            out.type = CanonicalCmdType::CMD_MACRO;
            return true;
        } else if (std::strcmp(jtype, "voices") == 0) {
            out.type = CanonicalCmdType::CMD_VOICES;
            return true;
        } else if (std::strcmp(jtype, "stm32dfu") == 0 || std::strcmp(jtype, "bootloader") == 0) {
            out.type         = CanonicalCmdType::CMD_STM32DFU;
            out.wants_arm    = false;
            out.wants_disarm = true;
            return true;
        } else if (std::strcmp(jtype, "stm32reset") == 0) {
            out.type         = CanonicalCmdType::CMD_STM32RESET;
            out.wants_arm    = false;
            out.wants_disarm = true;
            return true;
        }
        out.type = CanonicalCmdType::CMD_UNKNOWN;
        return false;
    }

    {
        size_t plen = std::strlen(p);
        while (plen > 0 && (p[plen - 1] == '\r' || p[plen - 1] == '\n' || p[plen - 1] == ' ' || p[plen - 1] == '\t')) {
            plen--;
        }
        size_t copy_n = std::min(plen, sizeof(out.clean_payload) - 1);
        std::memcpy(out.clean_payload, p, copy_n);
        out.clean_payload[copy_n] = '\0';
    }
    const char* rest = nullptr;
    if (matchAsciiKeywordCI(p, "status", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_STATUS;
        return true;
    }
    if ((matchAsciiKeywordCI(p, "disarm", &rest) || matchAsciiKeywordCI(p, "clearlatch", &rest)) && *rest == '\0') {
        out.type         = CanonicalCmdType::CMD_DISARM;
        out.wants_disarm = true;
        return true;
    }
    if (matchAsciiKeywordCI(p, "arm", &rest) && *rest == '\0') {
        out.type         = CanonicalCmdType::CMD_ARM;
        out.has_armed    = true;
        out.wants_arm    = true;
        out.wants_disarm = false;
        return true;
    }
    if (matchAsciiKeywordCI(p, "hello", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_HELLO;
        return true;
    }
    if (matchAsciiKeywordCI(p, "bridge", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_BRIDGE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "streamer", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_STREAMER;
        return true;
    }
    if ((matchAsciiKeywordCI(p, "stm32dfu", &rest) || matchAsciiKeywordCI(p, "bootloader", &rest)) && *rest == '\0') {
        out.type         = CanonicalCmdType::CMD_STM32DFU;
        out.wants_disarm = true;
        return true;
    }
    if (matchAsciiKeywordCI(p, "stm32reset", &rest) && *rest == '\0') {
        out.type         = CanonicalCmdType::CMD_STM32RESET;
        out.wants_disarm = true;
        return true;
    }
    if (matchAsciiKeywordCI(p, "watchdogtest", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_WATCHDOGTEST;
        return true;
    }
    if (matchAsciiKeywordCI(p, "getchallenge", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_GETCHALLENGE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "showtoken", &rest) && *rest == '\0') {
        out.type = CanonicalCmdType::CMD_SHOWTOKEN;
        return true;
    }
    if (matchAsciiKeywordCI(p, "auth", &rest)) {
        if (*rest == '\0') return false;
        std::sscanf(rest, "%64s", out.str_arg1);
        out.type = CanonicalCmdType::CMD_AUTH;
        return true;
    }
    if (matchAsciiKeywordCI(p, "auth_hmac", &rest)) {
        if (*rest == '\0') return false;
        std::sscanf(rest, "%64s", out.str_arg1);
        out.type = CanonicalCmdType::CMD_AUTH_HMAC;
        return true;
    }
    if (matchAsciiKeywordCI(p, "settoken", &rest)) {
        if (*rest == '\0') return false;
        std::sscanf(rest, "%64s", out.str_arg1);
        out.type = CanonicalCmdType::CMD_SETTOKEN;
        return true;
    }
    if (matchAsciiKeywordCI(p, "tcparm", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_TCPARM;
        return true;
    }
    if (matchAsciiKeywordCI(p, "tcpbridge", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_TCPBRIDGE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "plainauth", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_PLAINAUTH;
        return true;
    }
    if (matchAsciiKeywordCI(p, "tcpmac", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_TCPMAC;
        return true;
    }
    if (matchAsciiKeywordCI(p, "loopback", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_LOOPBACK;
        return true;
    }
    if (matchAsciiKeywordCI(p, "cal", &rest) || matchAsciiKeywordCI(p, "setcal", &rest)) {
        const bool is_setcal = matchAsciiKeywordCI(p, "setcal");
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf) ||
            !parseFiniteFloatToken(cur, out.float_arg2, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.type = is_setcal ? CanonicalCmdType::CMD_SETCAL : CanonicalCmdType::CMD_CAL;
        return true;
    }
    if (matchAsciiKeywordCI(p, "iso", &rest) || matchAsciiKeywordCI(p, "isocal", &rest)) {
        const bool is_isocal = matchAsciiKeywordCI(p, "isocal");
        const char* cur = rest;
        out.int_arg1 = 1;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf) ||
            !parseFiniteFloatToken(cur, out.float_arg2, out.has_nan_or_inf) ||
            !parseFiniteFloatToken(cur, out.float_arg3, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
        if (*cur != '\0') {
            out.int_arg1 = std::atoi(cur);
        }
        out.type = is_isocal ? CanonicalCmdType::CMD_ISOCAL : CanonicalCmdType::CMD_ISO;
        return true;
    }
    if (matchAsciiKeywordCI(p, "steersign", &rest)) {
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.type = CanonicalCmdType::CMD_STEERSIGN;
        return true;
    }
    if (matchAsciiKeywordCI(p, "macro", &rest)) {
        char* endp = nullptr;
        long armed_val = std::strtol(rest, &endp, 10);
        if (endp == rest) return false;
        out.has_armed    = true;
        out.wants_arm    = (armed_val != 0);
        out.wants_disarm = !out.wants_arm;
        out.type         = CanonicalCmdType::CMD_MACRO;
        return true;
    }
    if (matchAsciiKeywordCI(p, "voices", &rest)) {
        char* endp = nullptr;
        long armed_val = std::strtol(rest, &endp, 10);
        if (endp == rest) return false;
        out.has_armed    = true;
        out.wants_arm    = (armed_val != 0);
        out.wants_disarm = !out.wants_arm;
        out.type         = CanonicalCmdType::CMD_VOICES;
        return true;
    }
    if (matchAsciiKeywordCI(p, "standalone", &rest)) {
        if (*rest == '\0') return false;
        out.standalone_en = (matchAsciiKeywordCI(rest, "on") || std::atoi(rest) != 0);
        out.int_arg1 = out.standalone_en ? 1 : 0;
        out.int_arg2 = 0;
        out.int_arg3 = 1;
        out.int_arg4 = 0;
        out.float_arg1 = 40.0f;
        out.float_arg2 = 80.0f;
        out.float_arg3 = 10.0f;
        int n_parsed = std::sscanf(rest, "%d %d %d %d %f %f %f",
                                   &out.int_arg1, &out.int_arg2, &out.int_arg3, &out.int_arg4,
                                   &out.float_arg1, &out.float_arg2, &out.float_arg3);
        if (!std::isfinite(out.float_arg1) || !std::isfinite(out.float_arg2) || !std::isfinite(out.float_arg3)) {
            out.has_nan_or_inf = true;
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.parsed_arity = n_parsed;
        out.has_armed    = true;
        out.wants_arm    = (out.int_arg1 != 0);
        out.wants_disarm = !out.wants_arm;
        out.type         = CanonicalCmdType::CMD_STANDALONE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "telemrate", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_TELEMRATE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "setknob", &rest)) {
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.float_arg1 = std::clamp(out.float_arg1, 0.0f, 1.0f);
        out.type = CanonicalCmdType::CMD_SETKNOB;
        return true;
    }
    if (matchAsciiKeywordCI(p, "lockknob", &rest)) {
        if (*rest == '\0') return false;
        char* endp = nullptr;
        long lv = std::strtol(rest, &endp, 10);
        out.wants_lock = (endp == rest) || (lv != 0);
        out.type       = CanonicalCmdType::CMD_LOCKKNOB;
        return true;
    }
    if (matchAsciiKeywordCI(p, "power", &rest)) {
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.type = CanonicalCmdType::CMD_POWER;
        return true;
    }
    if (matchAsciiKeywordCI(p, "limit", &rest)) {
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.type = CanonicalCmdType::CMD_LIMIT;
        return true;
    }
    if (matchAsciiKeywordCI(p, "mode", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_MODE;
        return true;
    }
    if (matchAsciiKeywordCI(p, "spatial", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_SPATIAL;
        return true;
    }
    if (matchAsciiKeywordCI(p, "climax", &rest)) {
        if (*rest == '\0') return false;
        out.float_arg1 = 1.0f;
        out.float_arg2 = 45.0f;
        out.parsed_arity = std::sscanf(rest, "%d %f %f", &out.int_arg1, &out.float_arg1, &out.float_arg2);
        if (out.parsed_arity < 1) return false;
        if (!std::isfinite(out.float_arg1) || !std::isfinite(out.float_arg2)) {
            out.has_nan_or_inf = true;
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.int_arg = out.int_arg1;
        out.type    = CanonicalCmdType::CMD_CLIMAX;
        return true;
    }
    if (matchAsciiKeywordCI(p, "floor", &rest)) {
        const char* cur = rest;
        if (!parseFiniteFloatToken(cur, out.float_arg1, out.has_nan_or_inf)) {
            if (out.has_nan_or_inf && io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        out.type = CanonicalCmdType::CMD_FLOOR;
        return true;
    }
    if (matchAsciiKeywordCI(p, "wifi", &rest)) {
        // Accepts `wifi <ssid> <pass>` or `wifi "<ssid with spaces>" "<pass with spaces>"` (\" and \\ escapes).
        auto read_token = [](const char*& cur, char* dst, size_t cap) -> bool {
            while (*cur == ' ' || *cur == '\t') ++cur;
            if (*cur == '\0') { dst[0] = '\0'; return false; }
            size_t n = 0;
            if (*cur == '"') {
                ++cur;
                while (*cur != '\0' && *cur != '"') {
                    char ch = *cur++;
                    if (ch == '\\' && *cur != '\0') ch = *cur++;
                    if (n + 1 >= cap) return false;
                    dst[n++] = ch;
                }
                if (*cur != '"') return false;
                ++cur;
            } else {
                while (*cur != '\0' && *cur != ' ' && *cur != '\t') {
                    if (n + 1 >= cap) return false;
                    dst[n++] = *cur++;
                }
            }
            dst[n] = '\0';
            return true;
        };
        const char* cur = rest;
        if (!read_token(cur, out.str_arg1, 33) || out.str_arg1[0] == '\0') return false;
        if (!read_token(cur, out.str_arg2, 65)) out.str_arg2[0] = '\0';
        out.type = CanonicalCmdType::CMD_WIFI;
        return true;
    }
    if (matchAsciiKeywordCI(p, "topo", &rest)) {
        if (*rest == '\0') return false;
        out.int_arg = out.int_arg1 = std::atoi(rest);
        out.type    = CanonicalCmdType::CMD_TOPO;
        return true;
    }

    out.type = CanonicalCmdType::CMD_UNKNOWN;
    return false;
}

// v2.8 Issue #4 & v2.9 Issue #3: Shared handler for the incremental configuration commands
inline bool applyIncrementalSettingCommand(
    const ParsedCommand& cmd,
    HypnoMacroStateFrame& io_macro,
    EspSafetyGatekeeper& io_gatekeeper,
    uint32_t& io_telem_period_ms,
    uint32_t now_ms,
    CommandOrigin origin = CommandOrigin::USB_SERIAL
) {
    switch (cmd.type) {
        case CanonicalCmdType::CMD_POWER:
            // v2.9 Issue #3: Only update target_power_0_200 and gatekeeper when armed (never pre-load power while disarmed)
            if (io_gatekeeper.isArmed()) {
                io_macro.target_power_0_200 = std::clamp(cmd.float_arg1, 0.0f, 200.0f);
                io_macro.seq_no++;
                io_gatekeeper.onPairedMacroFrameReceived(io_macro, now_ms);
            } else {
                io_macro.target_power_0_200 = 0.0f;
                io_macro.seq_no++;
            }
            return true;
        case CanonicalCmdType::CMD_LIMIT:
            // v2.9 Issue #3: Sticky user limit, lower-only over TCP, and never calls onPairedMacroFrameReceived when disarmed
            io_gatekeeper.setUserLimit0_200(cmd.float_arg1, origin == CommandOrigin::USB_SERIAL);
            io_macro.user_ceiling_0_200 = io_gatekeeper.getEffectiveCeiling0_200();
            io_macro.seq_no++;
            return true;
        case CanonicalCmdType::CMD_MODE:
            io_macro.receptor_mode_id = static_cast<uint8_t>(std::max(0, cmd.int_arg1) % MODE_COUNT);
            io_macro.seq_no++;
            return true;
        case CanonicalCmdType::CMD_SPATIAL:
            io_macro.spatial_mode_id = static_cast<uint8_t>(std::max(0, cmd.int_arg1) % SPATIAL_MODE_COUNT);
            io_macro.seq_no++;
            return true;
        case CanonicalCmdType::CMD_CLIMAX:
            io_macro.climax_stage = static_cast<uint8_t>(std::clamp(cmd.int_arg1, 0, 3));
            if (cmd.parsed_arity >= 2) {
                io_macro.climax_stage_progress_0_1 = std::clamp(cmd.float_arg1, 0.0f, 1.0f);
            }
            if (cmd.parsed_arity >= 3) {
                io_macro.climax_boost_pct = std::clamp(cmd.float_arg2, 0.0f, 80.0f);
            } else if (cmd.int_arg1 > 0 && io_macro.climax_boost_pct <= 0.0f) {
                io_macro.climax_boost_pct = 45.0f;
            }
            io_macro.seq_no++;
            if (io_gatekeeper.isArmed()) {
                io_gatekeeper.onPairedMacroFrameReceived(io_macro, now_ms);
            }
            return true;
        case CanonicalCmdType::CMD_FLOOR:
            io_macro.fractionation_floor_pct = std::clamp(cmd.float_arg1, 0.0f, 100.0f);
            io_macro.seq_no++;
            return true;
        case CanonicalCmdType::CMD_TOPO:
            io_macro.topology = static_cast<uint8_t>(std::clamp(cmd.int_arg1, 1, 4));
            io_macro.seq_no++;
            return true;
        case CanonicalCmdType::CMD_ISOCAL:
        case CanonicalCmdType::CMD_ISO:
            io_gatekeeper.setIsoSensationCalibration(
                cmd.float_arg1, cmd.float_arg2, cmd.float_arg3, cmd.int_arg1 != 0
            );
            return true;
        case CanonicalCmdType::CMD_TELEMRATE:
            if (cmd.int_arg1 <= 0) {
                io_telem_period_ms = 0u;
            } else {
                uint32_t hz = static_cast<uint32_t>(std::clamp(cmd.int_arg1, 1, 50));
                io_telem_period_ms = std::clamp<uint32_t>(1000u / hz, 20u, 1000u);
            }
            return true;
        default:
            return false;
    }
}

inline bool parseJsonHypnoFrame(
    const char* line,
    HypnoMacroStateFrame& io_frame,
    EspSafetyGatekeeper& io_gatekeeper,
    bool* out_is_hello = nullptr,
    CommandOrigin origin = CommandOrigin::USB_SERIAL,
    uint32_t* io_nan_rejected = nullptr
) {
    if (out_is_hello) *out_is_hello = false;
    ParsedCommand cmd{};
    if (!parseCanonicalCommand(line, cmd, io_nan_rejected) || !cmd.is_json) {
        return false;
    }
    const char* p = cmd.body_ptr;

    // v2.8 Issue #24: Do NOT run a naive substring check for "nan"/"inf" on the whole JSON string
    // (which falsely rejected valid tokens containing "nan" or "inf", e.g. "info-token-1234").
    // Instead, check every numeric field via extractFloatChecked so NaN, Inf, and 1e39 overflow
    // are accurately caught and counted in *io_nan_rejected!
    bool had_nan = false;

    if (cmd.type == CanonicalCmdType::CMD_HELLO) {
        if (out_is_hello) *out_is_hello = true;
        return true;
    }

    if (cmd.type == CanonicalCmdType::CMD_DISARM) {
        io_frame.seq_no++;
        io_frame.armed        = false;
        io_frame.event_flags &= ~FLAG_ARMED;
        io_frame.event_flags |= FLAG_DISARM_CLEAN;
        return true;
    }

    if (cmd.type == CanonicalCmdType::CMD_CAL) {
        float c15 = 35.0f, c33 = 38.0f, c60 = 41.0f;
        int en = 1;
        bool has_iso = json_detail::extractFloatChecked(p, "cal15", c15, had_nan) |
                       json_detail::extractFloatChecked(p, "cal33", c33, had_nan) |
                       json_detail::extractFloatChecked(p, "cal60", c60, had_nan);
        bool has_iso_en = json_detail::extractInt(p, "iso_en", en);
        float z_amps = 0.002f, m_amps = 0.100f;
        bool has_z = json_detail::extractFloatChecked(p, "zero_amps", z_amps, had_nan);
        bool has_m = json_detail::extractFloatChecked(p, "max_amps", m_amps, had_nan);
        float center_red = io_gatekeeper.getCenterReduction();
        bool has_center_red = json_detail::extractFloatChecked(p, "center_red", center_red, had_nan);
        float pad_db[4] = {
            io_gatekeeper.getElectrodeCalibDb(0),
            io_gatekeeper.getElectrodeCalibDb(1),
            io_gatekeeper.getElectrodeCalibDb(2),
            io_gatekeeper.getElectrodeCalibDb(3)
        };
        bool has_pad_db = false;
        const char* pdb_ptr = json_detail::findKeyVal(p, "pad_db");
        if (pdb_ptr && *pdb_ptr == '[') {
            const char* cur = pdb_ptr + 1;
            int pn = 0;
            while (pn < 4) {
                while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
                if (*cur == ']' || *cur == '\0') break;
                if (!parseFiniteFloatToken(cur, pad_db[pn], had_nan)) {
                    if (had_nan && io_nan_rejected) (*io_nan_rejected)++;
                    return false;
                }
                pn++;
            }
            has_pad_db = (pn == 4);
        }
        if (had_nan) {
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        // v2.9 Issue #4: Ignore iso-sensation and electrode dB trim calibration keys over TCP (USB-only)
        if ((has_iso || has_iso_en) && origin == CommandOrigin::USB_SERIAL) {
            io_gatekeeper.setIsoSensationCalibration(c15, c33, c60, en != 0);
        }
        if ((has_pad_db || has_center_red) && origin == CommandOrigin::USB_SERIAL) {
            io_gatekeeper.setElectrodeCalibration(pad_db, center_red);
        }
        if (has_z && has_m) {
            bool allow_inc = (origin == CommandOrigin::USB_SERIAL);
            io_gatekeeper.setCalibration(z_amps, m_amps, allow_inc);
            return true;
        }
        return (origin == CommandOrigin::USB_SERIAL) && (has_iso || has_iso_en || has_pad_db || has_center_red);
    }

    if (cmd.type == CanonicalCmdType::CMD_STANDALONE) {
        int en = 1, iv = 0;
        float fv = 0.0f;
        HypnoMacroStateFrame staged = io_frame;
        json_detail::extractInt(p, "enable", en);
        staged.synth_source_mode = (en != 0) ? SYNTH_SOURCE_STANDALONE_INTERNAL : SYNTH_SOURCE_PAIRED_MACRO;
        if (json_detail::extractInt(p, "armed", iv)) {
            staged.armed = (iv != 0);
            if (staged.armed) {
                staged.event_flags |= FLAG_ARMED;
                staged.event_flags &= ~FLAG_DISARM_CLEAN;
            } else {
                staged.event_flags &= ~FLAG_ARMED;
                staged.event_flags |= FLAG_DISARM_CLEAN;
            }
        }
        if (json_detail::extractInt(p, "mode", iv)) staged.receptor_mode_id = static_cast<uint8_t>(std::max(0, iv) % MODE_COUNT);
        if (json_detail::extractInt(p, "topo", iv)) staged.topology = static_cast<uint8_t>(std::clamp(iv, 1, 4));
        if (json_detail::extractInt(p, "spatial", iv)) staged.spatial_mode_id = static_cast<uint8_t>(std::max(0, iv) % SPATIAL_MODE_COUNT);
        if (json_detail::extractFloatChecked(p, "power", fv, had_nan)) staged.target_power_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "ceil", fv, had_nan)) staged.user_ceiling_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "period_s", fv, had_nan)) staged.standalone_breath_period_s = std::clamp(fv, 4.0f, 30.0f);
        if (json_detail::extractFloatChecked(p, "inhale_ratio", fv, had_nan)) staged.standalone_inhale_ratio = std::clamp(fv, 0.25f, 0.65f);
        if (json_detail::extractInt(p, "relief_n", iv)) staged.relief_every_n_breaths = static_cast<uint8_t>(std::clamp(iv, 0, 12));
        if (json_detail::extractInt(p, "afterglow_m", iv)) staged.afterglow_every_m_breaths = static_cast<uint8_t>(std::clamp(iv, 0, 20));
        if (json_detail::extractInt(p, "anti_hab", iv)) staged.anti_habituation_events_en = (iv != 0);
        if (json_detail::extractFloatChecked(p, "landing_pct", fv, had_nan)) staged.stage3_landing_pct = std::clamp(fv, 50.0f, 100.0f);
        if (json_detail::extractFloatChecked(p, "texture", fv, had_nan)) staged.texture_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractInt(p, "breath_en", iv)) staged.breath_enabled = (iv != 0);
        if (json_detail::extractInt(p, "crest_en", iv)) staged.crest_enabled = (iv != 0);
        if (json_detail::extractInt(p, "jitter_en", iv)) staged.jitter_enabled = (iv != 0);
        if (json_detail::extractFloatChecked(p, "character", fv, had_nan)) staged.character_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "pulse_floor", fv, had_nan)) staged.pulse_floor_0_1 = std::clamp(fv, 0.0f, 0.90f);
        if (json_detail::extractInt(p, "engine", iv)) staged.engine = static_cast<uint8_t>((iv == 1) ? 1 : 2);
        if (json_detail::extractFloatChecked(p, "tau_us", fv, had_nan)) staged.tau_us = std::clamp(fv, 50.0f, 600.0f);
        if (json_detail::extractFloatChecked(p, "q_det", fv, had_nan)) staged.q_det_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "q_comf", fv, had_nan)) staged.q_comf_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "q_max", fv, had_nan)) staged.q_max_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "elec_cm2", fv, had_nan)) staged.elec_area_cm2 = std::clamp(fv, 0.25f, 64.0f);
        if (json_detail::extractFloatChecked(p, "elec_cm", fv, had_nan)) staged.elec_spacing_cm = std::clamp(fv, 2.0f, 40.0f);
        if (json_detail::extractFloatChecked(p, "move_cms", fv, had_nan)) staged.motion_cm_s = std::clamp(fv, 1.0f, 10.0f);
        if (json_detail::extractFloatChecked(p, "shannon_k", fv, had_nan)) staged.shannon_k = std::clamp(fv, 0.94f, 2.0f);
        if (json_detail::extractInt(p, "adapt_comp", iv)) staged.adapt_comp = (iv != 0);
        if (json_detail::extractInt(p, "m8v", iv)) staged.m8_variant = static_cast<uint8_t>(std::clamp(iv, 0, 2));
        if (json_detail::extractInt(p, "cx_seq", iv)) staged.contraction_seq = static_cast<uint16_t>(iv & 0xFFFF);
        if (json_detail::extractFloatChecked(p, "test_hz", fv, had_nan)) { staged.test_hz = std::clamp(fv, 0.0f, 2200.0f); if (staged.test_hz <= 1.0f) staged.test_pad = 0; staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "test_ma", fv, had_nan)) { staged.test_ma = std::clamp(fv, 0.0f, 200.0f); if (staged.test_ma <= 0.0f) staged.test_pad = 0; staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "xf_s", fv, had_nan)) staged.crossfade_s = std::clamp(fv, 0.0f, 10.0f);
        if (json_detail::extractFloatChecked(p, "q_comf_p", fv, had_nan)) staged.q_comf_pos_0_200 = std::clamp(fv, 2.0f, 199.0f);
        if (json_detail::extractFloatChecked(p, "q_max_p", fv, had_nan)) staged.q_max_pos_0_200 = std::clamp(fv, 4.0f, 200.0f);
        if (json_detail::extractFloatChecked(p, "test_pps", fv, had_nan)) staged.test_pps = std::clamp(fv, 1.0f, 150.0f);
        if (json_detail::extractInt(p, "test_pad", iv)) { staged.test_pad = static_cast<uint8_t>(std::clamp(iv, 0, 7)); staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "iso_hz", fv, had_nan)) staged.iso_hz = std::clamp(fv, 0.0f, 40.0f);
        if (json_detail::extractFloatChecked(p, "iso_ph", fv, had_nan)) { staged.iso_phase_0_1 = fv - std::floor(fv); staged.iso_phase_seq++; }
        if (json_detail::extractFloatChecked(p, "rest_s", fv, had_nan)) staged.rest_hold_s = (fv < 1.0f) ? 0.0f : std::clamp(fv, 4.0f, 90.0f);
        if (json_detail::extractFloatChecked(p, "rest_every_s", fv, had_nan)) staged.rest_every_s = std::clamp(fv, 60.0f, 600.0f);
        // v3: 3P Sagittal-Chain calibration, ellipticity, climax profile & peel guard
        if (json_detail::extractInt(p, "cx_prof", iv)) staged.climax_profile = static_cast<uint8_t>(std::clamp(iv, 0, static_cast<int>(CLIMAX_PROFILE_COUNT - 1)));
        if (json_detail::extractFloatChecked(p, "ellip", fv, had_nan)) staged.carrier_ellipticity = (fv < 0.0f) ? -1.0f : std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractInt(p, "hand", iv)) staged.carrier_hand_override = static_cast<int8_t>(std::clamp(iv, -1, 1));
        if (json_detail::extractFloatChecked(p, "c_bal", fv, had_nan)) staged.center_balance = std::clamp(fv, 0.001f, 0.25f);
        if (json_detail::extractFloatChecked(p, "b_cap", fv, had_nan)) staged.scrotum_b_cap = std::clamp(fv, 0.15f, 1.0f);
        if (json_detail::extractInt(p, "tip_lock", iv)) staged.tip_lock_en = (iv != 0);
        if (json_detail::extractInt(p, "peel_en", iv)) staged.peel_guard_en = (iv != 0);
        auto parseArr = [&](const char* key, float* dst, int max_n, float lo, float hi) {
            const char* ap = json_detail::findKeyVal(p, key);
            if (!ap || *ap != '[') return;
            const char* cur = ap + 1;
            int idx = 0;
            while (idx < max_n) {
                while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
                if (*cur == ']' || *cur == '\0') break;
                float v_item = 0.0f;
                if (!parseFiniteFloatToken(cur, v_item, had_nan)) break;
                dst[idx++] = std::clamp(v_item, lo, hi);
            }
        };
        parseArr("pad_cm2", staged.pad_area_cm2, 4, 0.25f, 64.0f);
        parseArr("q_det_p", staged.q_det_pad_uc, 3, 0.0f, 50.0f);
        parseArr("q_max_p3", staged.q_max_pad_uc, 3, 0.0f, 50.0f);
        parseArr("tau_p", staged.tau_pad_us, 3, 0.0f, 600.0f);
        if (had_nan) {
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        staged.seq_no++;
        io_frame = staged;
        return true;
    }

    if (cmd.type == CanonicalCmdType::CMD_MACRO) {
        int iv = 0;
        float fv = 0.0f;
        HypnoMacroStateFrame staged = io_frame;
        staged.seq_no++;
        staged.synth_source_mode = SYNTH_SOURCE_PAIRED_MACRO;
        bool explicit_armed = json_detail::extractInt(p, "armed", iv);
        if (explicit_armed) staged.armed = (iv != 0);
        if (json_detail::extractInt(p, "mode", iv)) staged.receptor_mode_id = static_cast<uint8_t>(std::max(0, iv) % MODE_COUNT);
        if (json_detail::extractInt(p, "topo", iv)) staged.topology = static_cast<uint8_t>(std::clamp(iv, 1, 4));
        if (json_detail::extractInt(p, "stm_mode", iv)) {
            (void)iv; staged.stm32_output_mode = STM32_OUTPUT_MULTI_OSC_SUMMED;  // v4: interleaved removed
        }
        if (json_detail::extractFloatChecked(p, "power", fv, had_nan)) staged.target_power_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "ceil", fv, had_nan)) staged.user_ceiling_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "slew", fv, had_nan)) staged.upward_slew_per_sec = fv;
        if (json_detail::extractFloatChecked(p, "breath", fv, had_nan)) staged.breath_wave = fv;
        if (json_detail::extractFloatChecked(p, "dadt", fv, had_nan)) staged.breath_slope_dadt = fv;
        if (json_detail::extractFloatChecked(p, "pan", fv, had_nan)) staged.spatial_pan = fv;
        if (json_detail::extractFloatChecked(p, "boost", fv, had_nan)) staged.climax_boost_pct = fv;
        if (json_detail::extractInt(p, "flags", iv)) {
            staged.event_flags = static_cast<uint32_t>(iv) & ~FLAG_DIRECT_VOICE_OVERRIDE;
            if (!explicit_armed) {
                if ((staged.event_flags & FLAG_DISARM_CLEAN) != 0 || (staged.event_flags & FLAG_ARMED) == 0) {
                    staged.armed = false;
                }
            }
        } else {
            staged.event_flags = staged.armed ? FLAG_ARMED : FLAG_DISARM_CLEAN;
        }
        if (json_detail::extractInt(p, "stut_seq", iv)) staged.stutter_event_seq = static_cast<uint16_t>(iv);
        if (json_detail::extractInt(p, "beat_seq", iv)) staged.beat_event_seq = static_cast<uint16_t>(iv & 0xFFFF);
        if (json_detail::extractInt(p, "flash_seq", iv)) staged.flash_event_seq = static_cast<uint16_t>(iv & 0xFFFF);
        if (json_detail::extractInt(p, "ev", iv)) staged.ev_pack = static_cast<uint16_t>(std::clamp(iv, 0, 17575));
        if (json_detail::extractInt(p, "drop_seq", iv)) staged.drop_event_seq = static_cast<uint16_t>(iv);
        if (json_detail::extractInt(p, "spatial", iv)) staged.spatial_mode_id = static_cast<uint8_t>(std::max(0, iv) % SPATIAL_MODE_COUNT);
        if (json_detail::extractInt(p, "climax", iv)) staged.climax_stage = static_cast<uint8_t>(std::clamp(iv, 0, 3));
        if (json_detail::extractFloatChecked(p, "climax_prog", fv, had_nan)) staged.climax_stage_progress_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "baro_deg", fv, had_nan)) staged.baroreflex_offset_deg = std::clamp(fv, -60.0f, 60.0f);
        if (json_detail::extractFloatChecked(p, "floor_pct", fv, had_nan)) staged.fractionation_floor_pct = std::clamp(fv, 0.0f, 100.0f);
        if (json_detail::extractFloatChecked(p, "audio_rms", fv, had_nan)) staged.audio_rms_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "audio_depth", fv, had_nan)) staged.audio_couple_depth = std::clamp(fv, 0.0f, 0.35f);
        if (json_detail::extractFloatChecked(p, "iso_mod", fv, had_nan)) staged.isochronic_phase_mod = std::clamp(fv, -1.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "iso_depth", fv, had_nan)) staged.isochronic_couple_depth = std::clamp(fv, 0.0f, 0.25f);
        if (json_detail::extractFloatChecked(p, "bp_s", fv, had_nan)) staged.breath_period_s = (fv >= 2.0f) ? std::min(fv, 30.0f) : 0.0f;
        if (json_detail::extractFloatChecked(p, "pan_x", fv, had_nan)) staged.spatial_pan_x = std::clamp(fv, -1.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "pan_y", fv, had_nan)) staged.spatial_pan_y = std::clamp(fv, -1.0f, 1.0f);
        if (json_detail::extractInt(p, "relief_n", iv)) staged.relief_every_n_breaths = static_cast<uint8_t>(std::clamp(iv, 0, 12));
        if (json_detail::extractInt(p, "afterglow_m", iv)) staged.afterglow_every_m_breaths = static_cast<uint8_t>(std::clamp(iv, 0, 20));
        if (json_detail::extractInt(p, "anti_hab", iv)) staged.anti_habituation_events_en = (iv != 0);
        if (json_detail::extractFloatChecked(p, "landing_pct", fv, had_nan)) staged.stage3_landing_pct = std::clamp(fv, 50.0f, 100.0f);
        if (json_detail::extractFloatChecked(p, "texture", fv, had_nan)) staged.texture_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractInt(p, "breath_en", iv)) staged.breath_enabled = (iv != 0);
        if (json_detail::extractInt(p, "crest_en", iv)) staged.crest_enabled = (iv != 0);
        if (json_detail::extractInt(p, "jitter_en", iv)) staged.jitter_enabled = (iv != 0);
        if (json_detail::extractFloatChecked(p, "character", fv, had_nan)) staged.character_0_1 = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractFloatChecked(p, "pulse_floor", fv, had_nan)) staged.pulse_floor_0_1 = std::clamp(fv, 0.0f, 0.90f);
        if (json_detail::extractInt(p, "engine", iv)) staged.engine = static_cast<uint8_t>((iv == 1) ? 1 : 2);
        if (json_detail::extractFloatChecked(p, "tau_us", fv, had_nan)) staged.tau_us = std::clamp(fv, 50.0f, 600.0f);
        if (json_detail::extractFloatChecked(p, "q_det", fv, had_nan)) staged.q_det_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "q_comf", fv, had_nan)) staged.q_comf_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "q_max", fv, had_nan)) staged.q_max_uc = std::clamp(fv, 0.0f, 50.0f);
        if (json_detail::extractFloatChecked(p, "elec_cm2", fv, had_nan)) staged.elec_area_cm2 = std::clamp(fv, 0.25f, 64.0f);
        if (json_detail::extractFloatChecked(p, "elec_cm", fv, had_nan)) staged.elec_spacing_cm = std::clamp(fv, 2.0f, 40.0f);
        if (json_detail::extractFloatChecked(p, "move_cms", fv, had_nan)) staged.motion_cm_s = std::clamp(fv, 1.0f, 10.0f);
        if (json_detail::extractFloatChecked(p, "shannon_k", fv, had_nan)) staged.shannon_k = std::clamp(fv, 0.94f, 2.0f);
        if (json_detail::extractInt(p, "adapt_comp", iv)) staged.adapt_comp = (iv != 0);
        if (json_detail::extractInt(p, "m8v", iv)) staged.m8_variant = static_cast<uint8_t>(std::clamp(iv, 0, 2));
        if (json_detail::extractInt(p, "cx_seq", iv)) staged.contraction_seq = static_cast<uint16_t>(iv & 0xFFFF);
        if (json_detail::extractFloatChecked(p, "test_hz", fv, had_nan)) { staged.test_hz = std::clamp(fv, 0.0f, 2200.0f); if (staged.test_hz <= 1.0f) staged.test_pad = 0; staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "test_ma", fv, had_nan)) { staged.test_ma = std::clamp(fv, 0.0f, 200.0f); if (staged.test_ma <= 0.0f) staged.test_pad = 0; staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "xf_s", fv, had_nan)) staged.crossfade_s = std::clamp(fv, 0.0f, 10.0f);
        if (json_detail::extractFloatChecked(p, "q_comf_p", fv, had_nan)) staged.q_comf_pos_0_200 = std::clamp(fv, 2.0f, 199.0f);
        if (json_detail::extractFloatChecked(p, "q_max_p", fv, had_nan)) staged.q_max_pos_0_200 = std::clamp(fv, 4.0f, 200.0f);
        if (json_detail::extractFloatChecked(p, "test_pps", fv, had_nan)) staged.test_pps = std::clamp(fv, 1.0f, 150.0f);
        if (json_detail::extractInt(p, "test_pad", iv)) { staged.test_pad = static_cast<uint8_t>(std::clamp(iv, 0, 7)); staged.test_refresh_seq++; }
        if (json_detail::extractFloatChecked(p, "iso_hz", fv, had_nan)) staged.iso_hz = std::clamp(fv, 0.0f, 40.0f);
        if (json_detail::extractFloatChecked(p, "iso_ph", fv, had_nan)) { staged.iso_phase_0_1 = fv - std::floor(fv); staged.iso_phase_seq++; }
        if (json_detail::extractFloatChecked(p, "rest_s", fv, had_nan)) staged.rest_hold_s = (fv < 1.0f) ? 0.0f : std::clamp(fv, 4.0f, 90.0f);
        if (json_detail::extractFloatChecked(p, "rest_every_s", fv, had_nan)) staged.rest_every_s = std::clamp(fv, 60.0f, 600.0f);
        // v3: 3P Sagittal-Chain calibration, ellipticity, climax profile & peel guard
        if (json_detail::extractInt(p, "cx_prof", iv)) staged.climax_profile = static_cast<uint8_t>(std::clamp(iv, 0, static_cast<int>(CLIMAX_PROFILE_COUNT - 1)));
        if (json_detail::extractFloatChecked(p, "ellip", fv, had_nan)) staged.carrier_ellipticity = (fv < 0.0f) ? -1.0f : std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractInt(p, "hand", iv)) staged.carrier_hand_override = static_cast<int8_t>(std::clamp(iv, -1, 1));
        if (json_detail::extractFloatChecked(p, "c_bal", fv, had_nan)) staged.center_balance = std::clamp(fv, 0.001f, 0.25f);
        if (json_detail::extractFloatChecked(p, "b_cap", fv, had_nan)) staged.scrotum_b_cap = std::clamp(fv, 0.15f, 1.0f);
        if (json_detail::extractInt(p, "tip_lock", iv)) staged.tip_lock_en = (iv != 0);
        if (json_detail::extractInt(p, "peel_en", iv)) staged.peel_guard_en = (iv != 0);
        auto parseArr = [&](const char* key, float* dst, int max_n, float lo, float hi) {
            const char* ap = json_detail::findKeyVal(p, key);
            if (!ap || *ap != '[') return;
            const char* cur = ap + 1;
            int idx = 0;
            while (idx < max_n) {
                while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
                if (*cur == ']' || *cur == '\0') break;
                float v_item = 0.0f;
                if (!parseFiniteFloatToken(cur, v_item, had_nan)) break;
                dst[idx++] = std::clamp(v_item, lo, hi);
            }
        };
        parseArr("pad_cm2", staged.pad_area_cm2, 4, 0.25f, 64.0f);
        parseArr("q_det_p", staged.q_det_pad_uc, 3, 0.0f, 50.0f);
        parseArr("q_max_p3", staged.q_max_pad_uc, 3, 0.0f, 50.0f);
        parseArr("tau_p", staged.tau_pad_us, 3, 0.0f, 600.0f);
        if (had_nan) {
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        io_frame = staged;
        return true;
    }

    if (cmd.type == CanonicalCmdType::CMD_VOICES) {
        int iv = 0;
        float fv = 0.0f;
        HypnoMacroStateFrame staged = io_frame;
        staged.seq_no++;
        staged.synth_source_mode = SYNTH_SOURCE_PAIRED_DIRECT_VOICES;
        if (json_detail::extractInt(p, "armed", iv)) staged.armed = (iv != 0);
        if (json_detail::extractInt(p, "topo", iv)) staged.topology = static_cast<uint8_t>(std::clamp(iv, 1, 4));
        if (json_detail::extractInt(p, "stm_mode", iv)) {
            (void)iv; staged.stm32_output_mode = STM32_OUTPUT_MULTI_OSC_SUMMED;  // v4: interleaved removed
        }
        if (json_detail::extractFloatChecked(p, "power", fv, had_nan)) staged.target_power_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "ceil", fv, had_nan)) staged.user_ceiling_0_200 = fv;
        if (json_detail::extractFloatChecked(p, "slew", fv, had_nan)) staged.upward_slew_per_sec = fv;
        if (json_detail::extractFloatChecked(p, "steer", fv, had_nan)) staged.direct_steer_2nd_harm_ratio = std::clamp(fv, -0.50f, 0.50f);
        staged.direct_engine2 = (json_detail::extractInt(p, "engine", iv) && iv == 2);
        if (json_detail::extractFloatChecked(p, "ellip", fv, had_nan)) staged.direct_ellip = std::clamp(fv, 0.0f, 1.0f);
        if (json_detail::extractInt(p, "hand", iv)) staged.direct_hand = (iv != 0) ? 1 : 0;
        if (json_detail::extractFloatChecked(p, "b_cap", fv, had_nan)) staged.direct_b_cap = std::clamp(fv, 0.15f, 1.0f);
        if (json_detail::extractInt(p, "xf_seq", iv)) staged.direct_xf_seq = static_cast<uint16_t>(std::clamp(iv, 0, 65535));
        if (json_detail::extractFloatChecked(p, "xf_s", fv, had_nan)) staged.crossfade_s = std::clamp(fv, 0.0f, 10.0f);
        if (json_detail::extractFloatChecked(p, "tau_us", fv, had_nan)) staged.tau_us = std::clamp(fv, 50.0f, 600.0f);
        if (json_detail::extractFloatChecked(p, "shannon_k", fv, had_nan)) staged.shannon_k = std::clamp(fv, 0.94f, 2.0f);
        if (json_detail::extractInt(p, "peel_en", iv)) staged.peel_guard_en = (iv != 0);
        if (json_detail::extractInt(p, "anti_hab", iv)) staged.direct_anti_hab = (iv != 0);
        if (json_detail::extractFloatChecked(p, "rest_s", fv, had_nan)) {
            staged.rest_hold_s = (fv < 1.0f) ? 0.0f : std::clamp(fv, 4.0f, 90.0f);
        }
        if (json_detail::extractFloatChecked(p, "rest_every_s", fv, had_nan)) {
            staged.rest_every_s = std::clamp(fv, 60.0f, 600.0f);
        }
        if (had_nan) {
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
        staged.event_flags = (staged.armed ? FLAG_ARMED : FLAG_DISARM_CLEAN) | FLAG_DIRECT_VOICE_OVERRIDE;

        const char* vkeys[3] = {"v0", "v1", "v2"};
        const char* skeys[3] = {"s0", "s1", "s2"};
        staged.direct_cit_mask = 0u;
        for (int i = 0; i < 3; ++i) {
            const char* vp = json_detail::findKeyVal(p, vkeys[i]);
            if (vp && *vp == '[') {
                const char* cur = vp + 1;
                float vals[9] = {0.0f, 500.0f, 33.0f, 6.0f, 1.0f, 1.0f, 0.0f, 0.0f, 0.0f};
                int vn = 0;
                while (vn < 9) {
                    while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
                    if (*cur == ']' || *cur == '\0') break;
                    if (!parseFiniteFloatToken(cur, vals[vn], had_nan)) {
                        if (had_nan && io_nan_rejected) (*io_nan_rejected)++;
                        return false;
                    }
                    vn++;
                }
                if (vn >= 4) {
                    staged.direct_voices[i].amplitude_norm     = std::clamp(vals[0], 0.0f, 1.0f);
                    staged.direct_voices[i].carrier_freq_hz    = std::clamp(vals[1], 300.0f, 2200.0f);
                    staged.direct_voices[i].pulse_freq_hz      = std::clamp(vals[2], 1.0f, 150.0f);
                    staged.direct_voices[i].pulse_width_cycles = std::clamp(vals[3], 3.0f, 20.0f);
                    const float min_r = staged.direct_engine2 ? kMinPulseRiseCycles : 2.0f;
                    const float max_r = std::max(min_r, std::min(10.0f, staged.direct_voices[i].pulse_width_cycles * 0.5f));
                    staged.direct_voices[i].pulse_rise_cycles  = (vn >= 9 && vals[8] > 0.0f)
                                                                     ? std::clamp(vals[8], min_r, max_r)
                                                                     : std::clamp(vals[3] * 0.45f, min_r, max_r);
                    if (vn >= 8) {
                        staged.direct_voices[i].electrodes[0] = std::clamp(vals[4], 0.0f, 1.0f);
                        staged.direct_voices[i].electrodes[1] = std::clamp(vals[5], 0.0f, 1.0f);
                        staged.direct_voices[i].electrodes[2] = std::clamp(vals[6], 0.0f, 1.0f);
                        staged.direct_voices[i].electrodes[3] = std::clamp(vals[7], 0.0f, 1.0f);
                    } else {
                        staged.direct_voices[i].electrodes[0] = 1.0f;
                        staged.direct_voices[i].electrodes[1] = 1.0f;
                        staged.direct_voices[i].electrodes[2] = (staged.topology >= TOPOLOGY_3P_STAR) ? 1.0f : 0.0f;
                        staged.direct_voices[i].electrodes[3] = (staged.topology >= TOPOLOGY_4P_TETRA) ? 1.0f : 0.0f;
                    }
                }
            }
            // Optional Engine 2 per-voice shape [mult, contour, jitter, fill, gap_ms, cit]
            staged.direct_mult[i]    = 1u;
            staged.direct_contour[i] = 0u;
            staged.direct_jitter[i]  = 0.0f;
            staged.direct_fill[i]    = 0u;
            staged.direct_gap_ms[i]  = 4.0f;
            const char* sp = json_detail::findKeyVal(p, skeys[i]);
            if (sp && *sp == '[') {
                const char* cur = sp + 1;
                float svals[6] = {1.0f, 0.0f, 0.0f, 0.0f, 4.0f, 0.0f};
                int sn = 0;
                while (sn < 6) {
                    while (*cur == ' ' || *cur == '\t' || *cur == ',') ++cur;
                    if (*cur == ']' || *cur == '\0') break;
                    if (!parseFiniteFloatToken(cur, svals[sn], had_nan)) {
                        if (had_nan && io_nan_rejected) (*io_nan_rejected)++;
                        return false;
                    }
                    sn++;
                }
                if (sn >= 1) staged.direct_mult[i]    = static_cast<uint8_t>(std::clamp<long>(std::lround(svals[0]), 1L, 4L));
                if (sn >= 2) staged.direct_contour[i] = static_cast<uint8_t>(std::clamp<long>(std::lround(svals[1]), 0L, 3L));
                if (sn >= 3) staged.direct_jitter[i]  = std::clamp(svals[2], 0.0f, 0.35f);
                if (sn >= 4) staged.direct_fill[i]    = static_cast<uint8_t>(std::clamp<long>(std::lround(svals[3]), 0L, 4L));
                if (sn >= 5) staged.direct_gap_ms[i]  = std::clamp(svals[4], 2.5f, 6.0f);
                if (sn >= 6 && svals[5] > 0.5f) staged.direct_cit_mask |= static_cast<uint8_t>(1u << i);
            }
        }
        io_frame = staged;
        return true;
    }

    return false;
}

inline bool parseJsonCommandLine(
    const char* line,
    HypnoMacroStateFrame& io_frame,
    EspSafetyGatekeeper& io_gatekeeper,
    CommandOrigin origin = CommandOrigin::USB_SERIAL,
    uint32_t* io_nan_rejected = nullptr
) {
    return parseJsonHypnoFrame(line, io_frame, io_gatekeeper, nullptr, origin, io_nan_rejected);
}

inline bool parseMacroCommandLine(
    const char* line,
    HypnoMacroStateFrame& io_frame,
    uint32_t* io_nan_rejected = nullptr
) {
    if (line == nullptr) return false;
    const char* rest = nullptr;
    const char* p = line;
    while (*p == ' ' || *p == '\t') ++p;
    if (matchAsciiKeywordCI(p, "$hypno", &p)) {
        while (*p == ' ' || *p == '\t' || *p == ',') ++p;
    }
    if (!matchAsciiKeywordCI(p, "macro", &rest)) return false;

    if (std::strstr(rest, "nan") != nullptr || std::strstr(rest, "NaN") != nullptr ||
        std::strstr(rest, "inf") != nullptr || std::strstr(rest, "Inf") != nullptr) {
        if (io_nan_rejected) (*io_nan_rejected)++;
        return false;
    }

    int armed = 0, mode = 0, topo = 1, stm_mode = 6;
    float power = 0.0f, ceil_val = 80.0f, slew = 4.0f, breath = 0.0f, dadt = 0.0f, pan = 0.0f, boost = 0.0f;
    unsigned int flags = 0, stut_seq = 0, drop_seq = 0;
    int spatial_mode = 0, climax_stage = 0;
    float climax_prog = 1.0f, baro_deg = 0.0f, drop_floor = 0.0f, audio_rms = 0.0f, audio_depth = 0.0f, iso_mod = 0.0f, iso_depth = 0.0f;

    int n = std::sscanf(
        rest,
        "%d %d %d %d %f %f %f %f %f %f %f %u %u %u %d %d %f %f %f %f %f %f %f",
        &armed, &mode, &topo, &stm_mode,
        &power, &ceil_val, &slew, &breath, &dadt, &pan, &boost,
        &flags, &stut_seq, &drop_seq,
        &spatial_mode, &climax_stage, &climax_prog, &baro_deg, &drop_floor,
        &audio_rms, &audio_depth, &iso_mod, &iso_depth
    );
    if (n < 6) return false;
    if (!std::isfinite(power) || !std::isfinite(ceil_val) || !std::isfinite(slew) ||
        !std::isfinite(breath) || !std::isfinite(dadt) || !std::isfinite(pan) || !std::isfinite(boost) ||
        !std::isfinite(climax_prog) || !std::isfinite(baro_deg) || !std::isfinite(drop_floor) ||
        !std::isfinite(audio_rms) || !std::isfinite(audio_depth) || !std::isfinite(iso_mod) || !std::isfinite(iso_depth)) {
        if (io_nan_rejected) (*io_nan_rejected)++;
        return false;
    }

    io_frame.seq_no++;
    io_frame.synth_source_mode   = SYNTH_SOURCE_PAIRED_MACRO;
    io_frame.armed               = (armed != 0);
    io_frame.receptor_mode_id    = static_cast<uint8_t>(std::max(0, mode) % MODE_COUNT);
    io_frame.topology            = static_cast<uint8_t>(std::clamp(topo, 1, 4));
    io_frame.stm32_output_mode   = STM32_OUTPUT_MULTI_OSC_SUMMED; (void)stm_mode;  // v4: interleaved removed
    io_frame.target_power_0_200  = power;
    io_frame.user_ceiling_0_200  = ceil_val;
    if (n >= 7)  io_frame.upward_slew_per_sec = slew;
    if (n >= 8)  io_frame.breath_wave         = breath;
    if (n >= 9)  io_frame.breath_slope_dadt   = dadt;
    if (n >= 10) io_frame.spatial_pan         = pan;
    if (n >= 11) io_frame.climax_boost_pct    = boost;
    if (n >= 12) io_frame.event_flags         = static_cast<uint32_t>(flags) & ~FLAG_DIRECT_VOICE_OVERRIDE;
    else         io_frame.event_flags         = io_frame.armed ? FLAG_ARMED : FLAG_DISARM_CLEAN;
    if (n >= 13) io_frame.stutter_event_seq   = static_cast<uint16_t>(stut_seq);
    if (n >= 14) io_frame.drop_event_seq      = static_cast<uint16_t>(drop_seq);
    if (n >= 15) io_frame.spatial_mode_id     = static_cast<uint8_t>(std::max(0, spatial_mode) % SPATIAL_MODE_COUNT);
    if (n >= 16) io_frame.climax_stage        = static_cast<uint8_t>(std::clamp(climax_stage, 0, 3));
    if (n >= 17) io_frame.climax_stage_progress_0_1 = safeClampFloat(climax_prog, 0.0f, 1.0f, 1.0f);
    if (n >= 18) io_frame.baroreflex_offset_deg     = safeClampFloat(baro_deg, -60.0f, 60.0f, 0.0f);
    if (n >= 19) io_frame.fractionation_floor_pct   = safeClampFloat(drop_floor, 0.0f, 100.0f, 0.0f);
    if (n >= 20) io_frame.audio_rms_0_1             = safeClampFloat(audio_rms, 0.0f, 1.0f, 0.0f);
    if (n >= 21) io_frame.audio_couple_depth        = safeClampFloat(audio_depth, 0.0f, 0.35f, 0.0f);
    if (n >= 22) io_frame.isochronic_phase_mod      = safeClampFloat(iso_mod, -1.0f, 1.0f, 0.0f);
    if (n >= 23) io_frame.isochronic_couple_depth   = safeClampFloat(iso_depth, 0.0f, 0.25f, 0.0f);
    return true;
}

inline bool parseDirectVoicesCommandLine(
    const char* line,
    HypnoMacroStateFrame& io_frame,
    uint32_t* io_nan_rejected = nullptr
) {
    if (line == nullptr) return false;
    const char* rest = nullptr;
    const char* p = line;
    while (*p == ' ' || *p == '\t') ++p;
    if (matchAsciiKeywordCI(p, "$hypno", &p)) {
        while (*p == ' ' || *p == '\t' || *p == ',') ++p;
    }
    if (!matchAsciiKeywordCI(p, "voices", &rest)) return false;

    if (std::strstr(rest, "nan") != nullptr || std::strstr(rest, "NaN") != nullptr ||
        std::strstr(rest, "inf") != nullptr || std::strstr(rest, "Inf") != nullptr) {
        if (io_nan_rejected) (*io_nan_rejected)++;
        return false;
    }

    int armed = 0, topo = 1, stm_mode = 6;
    float power = 0.0f, ceil_val = 80.0f, slew = 4.0f, steer = 0.0f;
    float v0_a = 0.0f, v0_fc = 400.0f, v0_fp = 20.0f, v0_w = 6.0f;
    float v1_a = 0.0f, v1_fc = 680.0f, v1_fp = 40.0f, v1_w = 6.0f;
    float v2_a = 0.0f, v2_fc = 1100.0f, v2_fp = 70.0f, v2_w = 5.5f;

    int n = std::sscanf(
        rest,
        "%d %d %d %f %f %f %f %f %f %f %f %f %f %f %f %f %f %f %f",
        &armed, &topo, &stm_mode, &power, &ceil_val, &slew, &steer,
        &v0_a, &v0_fc, &v0_fp, &v0_w,
        &v1_a, &v1_fc, &v1_fp, &v1_w,
        &v2_a, &v2_fc, &v2_fp, &v2_w
    );
    if (n < 11) return false;

    const float all_f[] = {power, ceil_val, slew, steer, v0_a, v0_fc, v0_fp, v0_w, v1_a, v1_fc, v1_fp, v1_w, v2_a, v2_fc, v2_fp, v2_w};
    for (float val : all_f) {
        if (!std::isfinite(val)) {
            if (io_nan_rejected) (*io_nan_rejected)++;
            return false;
        }
    }

    io_frame.seq_no++;
    io_frame.synth_source_mode   = SYNTH_SOURCE_PAIRED_DIRECT_VOICES;
    io_frame.armed               = (armed != 0);
    io_frame.topology            = static_cast<uint8_t>(std::clamp(topo, 1, 4));
    io_frame.stm32_output_mode   = STM32_OUTPUT_MULTI_OSC_SUMMED; (void)stm_mode;  // v4: interleaved removed
    io_frame.target_power_0_200  = power;
    io_frame.user_ceiling_0_200  = ceil_val;
    io_frame.upward_slew_per_sec = slew;
    io_frame.event_flags         = (io_frame.armed ? FLAG_ARMED : FLAG_DISARM_CLEAN) | FLAG_DIRECT_VOICE_OVERRIDE;
    io_frame.direct_steer_2nd_harm_ratio = std::clamp(steer, -0.50f, 0.50f);

    const float amps[3] = {v0_a, v1_a, v2_a};
    const float fcs[3]  = {v0_fc, v1_fc, v2_fc};
    const float fps[3]  = {v0_fp, v1_fp, v2_fp};
    const float ws[3]   = {v0_w, v1_w, v2_w};
    for (int i = 0; i < 3; ++i) {
        io_frame.direct_voices[i].amplitude_norm     = std::clamp(amps[i], 0.0f, 1.0f);
        io_frame.direct_voices[i].carrier_freq_hz    = std::clamp(fcs[i], 300.0f, 2000.0f);
        io_frame.direct_voices[i].pulse_freq_hz      = std::clamp(fps[i], 1.0f, 150.0f);
        io_frame.direct_voices[i].pulse_width_cycles = std::clamp(ws[i], 3.0f, 20.0f);
        io_frame.direct_voices[i].pulse_rise_cycles  = std::clamp(ws[i] * 0.45f, 2.0f, 10.0f);
        io_frame.direct_voices[i].electrodes[0]      = 1.0f;
        io_frame.direct_voices[i].electrodes[1]      = 1.0f;
        io_frame.direct_voices[i].electrodes[2]      = (io_frame.topology >= TOPOLOGY_3P_STAR) ? 1.0f : 0.0f;
        io_frame.direct_voices[i].electrodes[3]      = (io_frame.topology >= TOPOLOGY_4P_TETRA) ? 1.0f : 0.0f;
    }
    return true;
}

inline void computeOpticalOscilloscopeRgb(
    const ResolvedMultiOscTargets& targets,
    uint8_t& out_r,
    uint8_t& out_g,
    uint8_t& out_b
) {
    if (!targets.armed || targets.master_body_current_amps <= 0.0005f) {
        out_r = 0;
        out_g = 12;
        out_b = 18;
        return;
    }
    float power_ratio = std::clamp(
        targets.master_body_current_amps / std::max(0.005f, targets.hard_ceiling_amps),
        0.0f,
        1.0f
    );
    out_r = static_cast<uint8_t>(std::clamp(targets.voices[0].amplitude_norm * power_ratio * 255.0f, 0.0f, 255.0f));
    out_g = static_cast<uint8_t>(std::clamp(targets.voices[1].amplitude_norm * power_ratio * 255.0f, 0.0f, 255.0f));
    out_b = static_cast<uint8_t>(std::clamp(targets.voices[2].amplitude_norm * power_ratio * 255.0f, 0.0f, 255.0f));
}

// v4 engine 2: shape code in the low 10 mantissa bits (STM32 MultiOscScheduler::strip_low10 / decode_shape)
inline float packLow10(float value, uint32_t code) {
    uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof(bits));
    bits = (bits & ~0x3FFu) | (code & 0x3FFu);
    float out = value;
    std::memcpy(&out, &bits, sizeof(out));
    return out;
}

// Item 2: Pack/unpack independent per-voice pulse_width_cycles and pulse_rise_cycles in the 32-bit float field
inline float packVoiceWidthAndRise(float width_cycles, float rise_cycles) {
    float w = std::isfinite(width_cycles) ? std::clamp(width_cycles, 3.0f, 20.0f) : 6.0f;
    float max_r = std::max(kMinPulseRiseCycles, std::min(10.0f, w * 0.5f));
    float r = (std::isfinite(rise_cycles) && rise_cycles > 0.0f)
                  ? std::clamp(rise_cycles, kMinPulseRiseCycles, max_r)
                  : std::clamp(w * 0.45f, kMinPulseRiseCycles, max_r);
    // v4: q = (rise - 1.25) * 100 in 0..875 (STM32 MULTI_OSC_RISE_PACK_BASE_CYCLES = 1.25)
    uint32_t q = static_cast<uint32_t>(std::clamp((r - kMinPulseRiseCycles) * 100.0f + 0.5f, 0.0f, 875.0f));
    uint32_t bits = 0;
    std::memcpy(&bits, &w, sizeof(uint32_t));
    bits = (bits & ~0x3FFu) | (q & 0x3FFu);
    float packed = w;
    std::memcpy(&packed, &bits, sizeof(float));
    return packed;
}

inline void unpackVoiceWidthAndRise(float packed_width, bool has_packed_rise, float& out_width, float& out_rise) {
    if (!std::isfinite(packed_width)) {
        out_width = 6.0f;
        out_rise  = 2.7f;
        return;
    }
    if (!has_packed_rise) {
        out_width = std::clamp(packed_width, 3.0f, 20.0f);
        out_rise  = std::clamp(out_width * 0.45f, kMinPulseRiseCycles, 10.0f);
        return;
    }
    uint32_t bits = 0;
    std::memcpy(&bits, &packed_width, sizeof(uint32_t));
    uint32_t q = bits & 0x3FFu;
    uint32_t w_bits = bits & ~0x3FFu;
    float w_raw = packed_width;
    std::memcpy(&w_raw, &w_bits, sizeof(float));
    out_width = std::clamp(std::round(w_raw * 100.0f) * 0.01f, 3.0f, 20.0f);
    float max_r = std::max(kMinPulseRiseCycles, std::min(10.0f, out_width * 0.5f));
    out_rise = (q <= 875u)
                   ? std::clamp(kMinPulseRiseCycles + static_cast<float>(q) * 0.01f, kMinPulseRiseCycles, max_r)
                   : std::clamp(out_width * 0.45f, kMinPulseRiseCycles, max_r);
}

// Worst-case byte-stuffed HDLC frame size for MultiOscBinaryStatePacket + 2-byte CRC16 + 2 flag delimiters
static constexpr size_t kMaxBinaryStateHdlcBytes = 2u + 2u * (sizeof(MultiOscBinaryStatePacket) + 2u);
static constexpr size_t kSafeHdlcBufBytes        = 256u;
static_assert(kSafeHdlcBufBytes >= kMaxBinaryStateHdlcBytes,
              "kSafeHdlcBufBytes must hold worst-case byte-stuffed MultiOscBinaryStatePacket HDLC frame");

// v3.1/v3.4 Binary Fast-Path: Pack all 3 voices (including per-voice pulse_rise_cycles in low 10 mantissa bits)
// + 2nd-harmonic steer + 12 uint8_t electrode weights + 4-bit inter-pulse random dither into a
// fixed 68-byte MultiOscBinaryStatePacket (~74 B HDLC frame = 0.80 ms wire time @ 921600 8E1).
inline size_t buildBinaryMultiOscTickHdlcFrame(
    uint32_t seq_no,
    const ResolvedMultiOscTargets& targets,
    uint8_t* out_hdlc_buf,
    size_t max_out,
    bool force_fast_cut = false
) {
    if (out_hdlc_buf == nullptr || max_out < 96) return 0;

    MultiOscBinaryStatePacket pkt{};
    pkt.magic  = MULTI_OSC_BINARY_MAGIC;
    uint8_t jitter_nibble = (targets.armed && targets.interval_random_pct <= 15u)
                                ? static_cast<uint8_t>((targets.interval_random_pct & 0x0Fu) << MULTI_OSC_JITTER_PCT_SHIFT)
                                : 0u;
    pkt.flags  = (targets.armed ? MULTI_OSC_FLAG_ARMED : 0u) |
                 ((targets.fast_cut_active || force_fast_cut) ? MULTI_OSC_FLAG_FAST_CUT : 0u) |
                 MULTI_OSC_FLAG_HAS_VOICE_RISE |
                 (targets.engine2 ? MULTI_OSC_FLAG_HAS_VOICE_SHAPE : 0u) |
                 jitter_nibble;
    pkt.seq_lo = static_cast<uint8_t>(seq_no & 0xFFu);
    uint32_t interval_ms = (targets.fast_cut_active || force_fast_cut)
                               ? kFastCutIntervalMs
                               : ((targets.ramp_interval_ms > 0) ? targets.ramp_interval_ms : kStreamDtMs);
    pkt.ramp_interval_ms = static_cast<uint8_t>(std::min<uint32_t>(interval_ms, 255u));

    // Power-cap invariant (final enforcement point): voice shares may exceed 1.0 x the output level during fast
    // modulation (crest / flare / audio coupling), but the SUM of the commanded voice currents never exceeds the
    // user's power cap (hard_ceiling_amps) or the firmware maximum. The STM32 additionally bounds every channel's
    // fundamental + 2nd-harmonic peak to that commanded sum.
    float capped_master = std::min(targets.master_body_current_amps, targets.hard_ceiling_amps);
    float cap_amps      = std::min(targets.hard_ceiling_amps, kFirmwareMaxBodyCurrentAmps);
    float total_amps    = 0.0f;
    for (int v = 0; v < 3; ++v) {
        const float nv = targets.voices[v].amplitude_norm;
        if (std::isfinite(nv) && nv > 0.0f) total_amps += capped_master * nv;
    }
    float ceiling_scale = (total_amps > cap_amps && total_amps > 1e-9f) ? (cap_amps / total_amps) : 1.0f;

    for (int v = 0; v < 3; ++v) {
        const ResolvedVoiceTargets& vt = targets.voices[v];
        const float body_amps = (targets.armed && capped_master > 0.0f)
                                    ? (capped_master * vt.amplitude_norm * ceiling_scale)
                                    : 0.0f;
        pkt.voices[v].amplitude_amps     = std::isfinite(body_amps) ? std::clamp(body_amps, 0.0f, kFirmwareMaxBodyCurrentAmps) : 0.0f;
        pkt.voices[v].carrier_freq_hz    = std::isfinite(vt.carrier_freq_hz) ? std::clamp(vt.carrier_freq_hz, 300.0f, 2200.0f) : 600.0f;
        pkt.voices[v].pulse_freq_hz      = std::isfinite(vt.pulse_freq_hz) ? std::clamp(vt.pulse_freq_hz, 1.0f, 150.0f) : 33.0f;
        pkt.voices[v].pulse_width_cycles = packVoiceWidthAndRise(vt.pulse_width_cycles, vt.pulse_rise_cycles);
        for (int c = 0; c < 4; ++c) {
            float e_clamped = std::isfinite(vt.electrodes[c]) ? std::clamp(vt.electrodes[c], 0.0f, 1.0f) : 0.0f;
            pkt.electrodes[v][c] = static_cast<uint8_t>(e_clamped * 255.0f + 0.5f);
        }
    }
    if (targets.engine2) {
        // Engine 2: absolute per-voice currents (Q0-converted; voices share time, so each is bounded by the cap on its
        // own -- the STM32 bounds every burst's peak to the cap sent with MOSC_CMD_SET_LEVEL_CAP) + shape codes.
        const float cap = std::min(targets.hard_ceiling_amps, kFirmwareMaxBodyCurrentAmps);
        for (int v = 0; v < 3; ++v) {
            const ResolvedVoiceTargets& vt = targets.voices[v];
            const float a = (targets.armed && std::isfinite(vt.amplitude_amps)) ? std::clamp(vt.amplitude_amps, 0.0f, cap) : 0.0f;
            pkt.voices[v].amplitude_amps  = a;
            pkt.voices[v].pulse_freq_hz   = packLow10(pkt.voices[v].pulse_freq_hz, vt.shape_pf);
            pkt.voices[v].carrier_freq_hz = packLow10(pkt.voices[v].carrier_freq_hz, vt.shape_cf);
        }
    }
    pkt.steer_2nd_harm = std::isfinite(targets.steer_2nd_harm_ratio)
                             ? std::clamp(targets.steer_2nd_harm_ratio, -0.50f, 0.50f)
                             : 0.0f;

    return HdlcX25Codec::encodeFrame(
        reinterpret_cast<const uint8_t*>(&pkt),
        sizeof(MultiOscBinaryStatePacket),
        out_hdlc_buf,
        max_out
    );
}

inline bool decodeBinaryMultiOscStatePacket(
    const uint8_t* payload,
    size_t len,
    MultiOscBinaryStatePacket& out_pkt
) {
    if (payload == nullptr || len != sizeof(MultiOscBinaryStatePacket) || payload[0] != MULTI_OSC_BINARY_MAGIC) {
        return false;
    }
    std::memcpy(&out_pkt, payload, sizeof(MultiOscBinaryStatePacket));
    if (!std::isfinite(out_pkt.steer_2nd_harm)) return false;
    for (int v = 0; v < 3; ++v) {
        if (!std::isfinite(out_pkt.voices[v].amplitude_amps) ||
            !std::isfinite(out_pkt.voices[v].carrier_freq_hz) ||
            !std::isfinite(out_pkt.voices[v].pulse_freq_hz) ||
            !std::isfinite(out_pkt.voices[v].pulse_width_cycles)) {
            return false;
        }
    }
    return true;
}

// v2.8 Issue #18: Separate checking whether electrode weights changed from committing them as sent,
// so skipped or failed voice frame writes never mark new electrode weights as already sent.
inline bool checkElectrodeWeightsChanged(
    const ResolvedMultiOscTargets& targets,
    const float prev_sent_electrodes[3][4]
) {
    for (int v = 0; v < 3; ++v) {
        for (int c = 0; c < 4; ++c) {
            if (std::abs(targets.voices[v].electrodes[c] - prev_sent_electrodes[v][c]) > 0.001f) {
                return true;
            }
        }
    }
    return false;
}

inline void commitElectrodeWeightsSent(
    const ResolvedMultiOscTargets& targets,
    float io_prev_sent_electrodes[3][4]
) {
    for (int v = 0; v < 3; ++v) {
        for (int c = 0; c < 4; ++c) {
            io_prev_sent_electrodes[v][c] = targets.voices[v].electrodes[c];
        }
    }
}

inline bool haveElectrodeWeightsChanged(
    const ResolvedMultiOscTargets& targets,
    float io_prev_sent_electrodes[3][4],
    bool commit_immediately = true
) {
    bool changed = checkElectrodeWeightsChanged(targets, io_prev_sent_electrodes);
    if (changed && commit_immediately) {
        commitElectrodeWeightsSent(targets, io_prev_sent_electrodes);
    }
    return changed;
}

struct BridgePassthroughMatcher {
    static constexpr const char* kPrefixHypno          = "$HYPNO,";
    static constexpr const char* kPrefixJson           = "{\"type\":";
    static constexpr size_t      kBufSize              = 1024;   // v4: matches the 1023-char USB/TCP line limit
    static constexpr uint64_t    kPrefixTimeoutDefault = 2000ULL;
    static constexpr uint64_t    kQuietGapForPrefixUs  = 10000ULL;

    char     cmd_buf[kBufSize]   = {0};
    size_t   cmd_pos             = 0;
    bool     in_hdlc             = false;
    bool     in_hypno_cmd        = false;
    bool     cmd_overflowed      = false;
    bool     at_line_start       = true;
    bool     has_rx_byte         = false;
    uint8_t  active_prefix        = 0;
    uint64_t last_prefix_byte_us  = 0;
    uint64_t last_any_byte_us     = 0;
    uint64_t last_binary_byte_us  = 0;
    uint64_t last_hdlc_flag_us    = 0;

    // v2.8 Issue #3: Clear all partial state on TCP accept, replacement, or disconnect
    void reset() {
        std::memset(cmd_buf, 0, sizeof(cmd_buf));
        cmd_pos              = 0;
        in_hdlc              = false;
        in_hypno_cmd         = false;
        cmd_overflowed       = false;
        at_line_start        = true;
        has_rx_byte          = false;
        active_prefix        = 0;
        last_prefix_byte_us  = 0;
        last_any_byte_us     = 0;
        last_binary_byte_us  = 0;
        last_hdlc_flag_us    = 0;
    }

    template <typename FlushFn>
    bool flushIfTimedOut(uint64_t now_us, FlushFn&& flush_to_stm32, uint64_t timeout_us = kPrefixTimeoutDefault) {
        if (cmd_pos > 0 && !in_hypno_cmd && (now_us - last_prefix_byte_us) >= timeout_us) {
            flush_to_stm32(reinterpret_cast<const uint8_t*>(cmd_buf), cmd_pos);
            cmd_pos       = 0;
            active_prefix = 0;
            return true;
        }
        return false;
    }

    template <typename FlushFn, typename CmdFn>
    void feedByte(uint8_t b, FlushFn&& flush_to_stm32, CmdFn&& on_hypno_command, uint64_t now_us = 0) {
        bool after_quiet_gap = !has_rx_byte || ((now_us >= last_any_byte_us) && ((now_us - last_any_byte_us) >= kQuietGapForPrefixUs));
        has_rx_byte      = true;
        last_any_byte_us = now_us;

        // v2.9 Issue #9: Recover from any out-of-step HDLC flag after a >= 10 ms quiet gap or >= 50 ms without 0x7E
        if ((after_quiet_gap || (in_hdlc && now_us > last_hdlc_flag_us && (now_us - last_hdlc_flag_us) >= 50000ULL)) &&
            !in_hypno_cmd && cmd_pos == 0) {
            in_hdlc = false;
        }
        bool is_non_ascii_binary = (b < 0x09u) || (b > 0x0Du && b < 0x20u) || (b >= 0x7Eu);
        if (is_non_ascii_binary || in_hdlc) {
            last_binary_byte_us = now_us;
        }
        bool binary_guard_clear = (last_binary_byte_us == 0) ||
                                  (now_us >= last_binary_byte_us && (now_us - last_binary_byte_us) >= kQuietGapForPrefixUs);

        if (!in_hdlc && (in_hypno_cmd || cmd_pos > 0 || binary_guard_clear)) {
            if (in_hypno_cmd) {
                last_prefix_byte_us = now_us;
                if (b == '\n' || b == '\r') {
                    cmd_buf[cmd_pos] = '\0';
                    bool was_overflow = cmd_overflowed;
                    cmd_pos        = 0;
                    in_hypno_cmd   = false;
                    cmd_overflowed = false;
                    active_prefix  = 0;
                    at_line_start  = true;
                    // v2.8 Issue #26: Reject >512 byte lines rather than executing a truncated command
                    if (!was_overflow) {
                        on_hypno_command(cmd_buf);
                    }
                } else if (!cmd_overflowed && cmd_pos + 1 < kBufSize) {
                    cmd_buf[cmd_pos++] = static_cast<char>(b);
                } else {
                    cmd_overflowed = true;
                }
                return;
            }

            if (cmd_pos == 0) {
                if (at_line_start || after_quiet_gap) {
                    if (b == static_cast<uint8_t>(kPrefixHypno[0])) {
                        active_prefix       = 1;
                        last_prefix_byte_us = now_us;
                        cmd_buf[cmd_pos++]  = static_cast<char>(b);
                        at_line_start       = false;
                        return;
                    } else if (b == static_cast<uint8_t>(kPrefixJson[0])) {
                        active_prefix       = 2;
                        last_prefix_byte_us = now_us;
                        cmd_buf[cmd_pos++]  = static_cast<char>(b);
                        at_line_start       = false;
                        return;
                    }
                }
            } else if (active_prefix == 1) {
                last_prefix_byte_us = now_us;
                if (std::tolower(b) == std::tolower(static_cast<unsigned char>(kPrefixHypno[cmd_pos]))) {
                    cmd_buf[cmd_pos++] = static_cast<char>(b);
                    if (cmd_pos == 7) {
                        in_hypno_cmd   = true;
                        cmd_overflowed = false;
                    }
                    return;
                } else {
                    flush_to_stm32(reinterpret_cast<const uint8_t*>(cmd_buf), cmd_pos);
                    cmd_pos       = 0;
                    active_prefix = 0;
                }
            } else if (active_prefix == 2) {
                last_prefix_byte_us = now_us;
                if (b == static_cast<uint8_t>(kPrefixJson[cmd_pos])) {
                    cmd_buf[cmd_pos++] = static_cast<char>(b);
                    if (cmd_pos == 8) {
                        in_hypno_cmd   = true;
                        cmd_overflowed = false;
                    }
                    return;
                } else {
                    flush_to_stm32(reinterpret_cast<const uint8_t*>(cmd_buf), cmd_pos);
                    cmd_pos       = 0;
                    active_prefix = 0;
                }
            }
        }

        if (b == HdlcX25Codec::kFlagByte) {
            in_hdlc           = !in_hdlc;
            last_hdlc_flag_us = now_us;
        }
        at_line_start = (!in_hdlc) && (b == '\n' || b == '\r');
        flush_to_stm32(&b, 1);
    }

    // v2.8 Issue #14: Chunked bridge forwarding so passthrough bytes are coalesced into single UART writes
    template <typename FlushFn, typename CmdFn>
    void feedChunk(const uint8_t* data, size_t len, FlushFn&& flush_to_stm32, CmdFn&& on_hypno_command, uint64_t now_us = 0) {
        if (!data || len == 0) return;
        uint8_t batch_buf[256];
        size_t  batch_len = 0;
        auto flush_batch = [&]() {
            if (batch_len > 0) {
                flush_to_stm32(batch_buf, batch_len);
                batch_len = 0;
            }
        };
        for (size_t i = 0; i < len; ++i) {
            feedByte(
                data[i],
                [&](const uint8_t* p, size_t n) {
                    for (size_t k = 0; k < n; ++k) {
                        if (batch_len >= sizeof(batch_buf)) {
                            flush_batch();
                        }
                        batch_buf[batch_len++] = p[k];
                    }
                },
                [&](const char* cmd_str) {
                    flush_batch();
                    on_hypno_command(cmd_str);
                },
                now_us
            );
        }
        flush_batch();
    }
};

// v2.8 Issue #8: Standard FIPS 180-4 SHA-256 & RFC 2104 HMAC-SHA256 for Challenge-Response Auth
struct Sha256DigestEngine {
    uint32_t state[8];
    uint64_t bitcount;
    uint8_t  buffer[64];

    static inline uint32_t rotr(uint32_t x, uint32_t n) { return (x >> n) | (x << (32u - n)); }

    void init() {
        state[0] = 0x6a09e667u; state[1] = 0xbb67ae85u; state[2] = 0x3c6ef372u; state[3] = 0xa54ff53au;
        state[4] = 0x510e527fu; state[5] = 0x9b05688cu; state[6] = 0x1f83d9abu; state[7] = 0x5be0cd19u;
        bitcount = 0;
        std::memset(buffer, 0, sizeof(buffer));
    }

    void transform(const uint8_t block[64]) {
        static constexpr uint32_t kTable[64] = {
            0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
            0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
            0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
            0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
            0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
            0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
            0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
            0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
        };
        uint32_t w[64];
        for (int i = 0; i < 16; ++i) {
            w[i] = (static_cast<uint32_t>(block[i * 4]) << 24) |
                   (static_cast<uint32_t>(block[i * 4 + 1]) << 16) |
                   (static_cast<uint32_t>(block[i * 4 + 2]) << 8) |
                   (static_cast<uint32_t>(block[i * 4 + 3]));
        }
        for (int i = 16; i < 64; ++i) {
            uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
            uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
        uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
        for (int i = 0; i < 64; ++i) {
            uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            uint32_t ch = (e & f) ^ ((~e) & g);
            uint32_t temp1 = h + S1 + ch + kTable[i] + w[i];
            uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t temp2 = S0 + maj;
            h = g; g = f; f = e; e = d + temp1;
            d = c; c = b; b = a; a = temp1 + temp2;
        }
        state[0] += a; state[1] += b; state[2] += c; state[3] += d;
        state[4] += e; state[5] += f; state[6] += g; state[7] += h;
    }

    void update(const uint8_t* data, size_t len) {
        if (!data || len == 0) return;
        size_t idx = static_cast<size_t>((bitcount >> 3) & 0x3Fu);
        bitcount += static_cast<uint64_t>(len) << 3;
        size_t i = 0;
        if (idx > 0) {
            size_t left = 64 - idx;
            if (len < left) {
                std::memcpy(buffer + idx, data, len);
                return;
            }
            std::memcpy(buffer + idx, data, left);
            transform(buffer);
            i += left;
        }
        for (; i + 64 <= len; i += 64) {
            transform(data + i);
        }
        if (i < len) {
            std::memcpy(buffer, data + i, len - i);
        }
    }

    void final(uint8_t digest[32]) {
        uint8_t pad[64] = {0x80u};
        size_t idx = static_cast<size_t>((bitcount >> 3) & 0x3Fu);
        size_t pad_len = (idx < 56) ? (56 - idx) : (120 - idx);
        uint64_t bits_be = bitcount;
        update(pad, pad_len);
        uint8_t len_bytes[8];
        for (int i = 0; i < 8; ++i) {
            len_bytes[i] = static_cast<uint8_t>((bits_be >> ((7 - i) * 8)) & 0xFFu);
        }
        update(len_bytes, 8);
        for (int i = 0; i < 8; ++i) {
            digest[i * 4]     = static_cast<uint8_t>((state[i] >> 24) & 0xFFu);
            digest[i * 4 + 1] = static_cast<uint8_t>((state[i] >> 16) & 0xFFu);
            digest[i * 4 + 2] = static_cast<uint8_t>((state[i] >> 8) & 0xFFu);
            digest[i * 4 + 3] = static_cast<uint8_t>(state[i] & 0xFFu);
        }
    }
};

struct NetworkSecurityPolicy {
    static constexpr size_t   kMinTokenLength          = 12;
    static constexpr uint32_t kAuthLockoutBaseMs       = 2000;
    static constexpr uint32_t kGlobalRateCapIntervalMs = 250;   // v2.10 Issue #5: Global attempt rate-cap (never locks out clean IPs for 10s)
    static constexpr uint32_t kAuthFailureDecayMs      = 10000; // v2.10 Issue #5: Decay failed_auth_count after 10s quiet period
    static constexpr uint32_t kTcpChallengeTimeoutMs   = 1500;  // v2.10 Issue #5: Must request getchallenge within 1.5s
    static constexpr uint32_t kTcpAuthTimeoutMs        = 3000;  // v2.10 Issue #5: Must complete auth_hmac within 3.0s
    static constexpr uint32_t kTcpIdleTimeoutMs        = 15000;
    static constexpr size_t   kMaxTrackedIps           = 4;

    struct IpAuthLockout {
        uint32_t ip_addr          = 0;
        uint32_t failed_count     = 0;
        uint32_t lockout_until_ms = 0;
        uint32_t last_fail_ms     = 0;
    };

    char          pairing_token[40]         = {0};
    bool          token_provisioned_by_user = false;
    bool          tcp_authenticated         = false;
    bool          tcp_arming_allowed        = false;
    bool          tcp_bridge_allowed        = false;
    bool          allow_plaintext_tcp_auth  = false; // v2.8 Issue #8: Disabled by default; require HMAC-SHA256 over TCP
    uint32_t      failed_auth_count         = 0;
    uint32_t      auth_lockout_until_ms     = 0;
    uint32_t      global_lockout_until_ms   = 0;
    uint32_t      last_auth_failure_ms      = 0;     // v2.10 Issue #5: Timestamp of last failed auth for decay & rate-cap
    uint32_t      last_authenticated_ip     = 0;     // v2.10 Issue #5: Remember last authenticated IP to allow evicting squatters
    uint32_t      login_rolling_counter     = 0;     // v2.10 Issue #10: Nonce counter mixed into plainauth session key
    bool          challenge_requested       = false; // v2.10 Issue #5: Track whether current unauth client requested getchallenge
    IpAuthLockout ip_lockouts[kMaxTrackedIps] = {};
    char          active_challenge[36]      = {0};   // v2.8 Issue #8: 128-bit (32-hex-char) challenge nonce
    char          session_key_hex[65]       = {0};   // v2.9 Issue #12: Per-session HMAC key derived at login
    uint32_t      last_tcp_msg_seq          = 0;     // v2.9 Issue #12: Monotonic anti-replay counter
    bool          require_tcp_session_mac   = false; // v2.9 Issue #12: Enforce per-message MAC when enabled (`tcpmac 1`)

    NetworkSecurityPolicy() {
        generateRandomDeviceToken(0x9E3779B97F4A7C15ULL);
    }

    static bool constantTimeEquals(const char* a, const char* b, size_t max_n) {
        if (!a || !b) return false;
        size_t la = std::strlen(a);
        size_t lb = std::strlen(b);
        uint8_t diff = static_cast<uint8_t>(la ^ lb);
        size_t n = std::min(max_n, std::max(la, lb));
        for (size_t i = 0; i < n; ++i) {
            uint8_t ca = (i < la) ? static_cast<uint8_t>(std::tolower(static_cast<unsigned char>(a[i]))) : 0u;
            uint8_t cb = (i < lb) ? static_cast<uint8_t>(std::tolower(static_cast<unsigned char>(b[i]))) : 0u;
            diff |= (ca ^ cb);
        }
        return (diff == 0) && (la > 0);
    }

    static bool constantTimeEqualsExactCase(const char* a, const char* b, size_t max_n) {
        if (!a || !b) return false;
        size_t la = std::strlen(a);
        size_t lb = std::strlen(b);
        uint8_t diff = static_cast<uint8_t>(la ^ lb);
        size_t n = std::min(max_n, std::max(la, lb));
        for (size_t i = 0; i < n; ++i) {
            uint8_t ca = (i < la) ? static_cast<uint8_t>(a[i]) : 0u;
            uint8_t cb = (i < lb) ? static_cast<uint8_t>(b[i]) : 0u;
            diff |= (ca ^ cb);
        }
        return (diff == 0) && (la > 0);
    }

    static uint64_t splitMix64(uint64_t z) {
        z += 0x9E3779B97F4A7C15ULL;
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
        return z ^ (z >> 31);
    }

    void generateRandomDeviceToken(uint64_t entropy_seed, uint64_t extra_entropy = 0) {
        uint64_t x = splitMix64(entropy_seed ^ extra_entropy);
        if (x == 0) x = 0xA53C9E4D1F2E3D4BULL;
        std::snprintf(pairing_token, sizeof(pairing_token), "%08lx%08lx",
                      static_cast<unsigned long>((x >> 32) & 0xFFFFFFFFULL),
                      static_cast<unsigned long>(x & 0xFFFFFFFFULL));
        token_provisioned_by_user = false;
        tcp_authenticated         = false;
    }

    static void xorObfuscateWithKey(const char* in_str, uint64_t hw_key, char* out_hex, size_t max_hex) {
        if (!in_str || !out_hex || max_hex < 3) return;
        size_t len = std::strlen(in_str);
        size_t pos = 0;
        for (size_t i = 0; i < len && (pos + 2) < max_hex; ++i) {
            uint8_t k = static_cast<uint8_t>((hw_key >> ((i % 8) * 8)) & 0xFFu) ^ static_cast<uint8_t>(0x5Au + i * 17u);
            uint8_t enc = static_cast<uint8_t>(in_str[i]) ^ k;
            std::snprintf(out_hex + pos, 3, "%02x", enc);
            pos += 2;
        }
        out_hex[pos] = '\0';
    }

    static bool xorDeobfuscateWithKey(const char* in_hex, uint64_t hw_key, char* out_str, size_t max_out) {
        if (!in_hex || !out_str || max_out == 0) return false;
        size_t hlen = std::strlen(in_hex);
        if ((hlen % 2) != 0 || (hlen / 2 + 1) > max_out) return false;
        size_t n = hlen / 2;
        for (size_t i = 0; i < n; ++i) {
            char byte_hex[3] = {in_hex[i * 2], in_hex[i * 2 + 1], '\0'};
            char* endp = nullptr;
            unsigned long v = std::strtoul(byte_hex, &endp, 16);
            if (endp != byte_hex + 2) return false;
            uint8_t k = static_cast<uint8_t>((hw_key >> ((i % 8) * 8)) & 0xFFu) ^ static_cast<uint8_t>(0x5Au + i * 17u);
            out_str[i] = static_cast<char>(static_cast<uint8_t>(v) ^ k);
        }
        out_str[n] = '\0';
        return true;
    }

    // v2.10 Issue #11: Reject weak dictionary/keyboard patterns ("password1234", "qwerty123456", "123456")
    static bool containsWeakPatternCI(const char* tok) {
        if (!tok) return true;
        char lower[40] = {0};
        size_t len = std::min<size_t>(std::strlen(tok), sizeof(lower) - 1);
        for (size_t i = 0; i < len; ++i) {
            lower[i] = static_cast<char>(std::tolower(static_cast<unsigned char>(tok[i])));
        }
        lower[len] = '\0';
        static constexpr const char* kWeakSubstrings[] = {
            "password", "qwerty", "123456", "abcdef", "admin", "letmein", "welcome", "hypnostation"
        };
        for (const char* pat : kWeakSubstrings) {
            if (std::strstr(lower, pat) != nullptr) return true;
        }
        return false;
    }

    static bool isTokenSufficientlyStrong(const char* tok) {
        if (!tok) return false;
        size_t len = std::strlen(tok);
        if (len < kMinTokenLength || len >= 40) return false;
        if (constantTimeEquals(tok, "hypnostation-v4", 39)) return false;
        if (containsWeakPatternCI(tok)) return false;
        bool has_upper = false, has_lower = false, has_digit = false, has_symbol = false;
        uint8_t seen[128] = {0};
        size_t unique_chars = 0;
        for (size_t i = 0; i < len; ++i) {
            unsigned char c = static_cast<unsigned char>(tok[i]);
            if (c <= 0x20u || c > 0x7Eu) return false;
            if (c >= 'A' && c <= 'Z') has_upper = true;
            else if (c >= 'a' && c <= 'z') has_lower = true;
            else if (c >= '0' && c <= '9') has_digit = true;
            else has_symbol = true;
            if (!seen[c]) {
                seen[c] = 1;
                unique_chars++;
            }
        }
        int classes = (has_upper ? 1 : 0) + (has_lower ? 1 : 0) + (has_digit ? 1 : 0) + (has_symbol ? 1 : 0);
        return (unique_chars >= 6) && (classes >= 2);
    }

    bool setToken(const char* new_tok, bool mark_user_provisioned = true) {
        if (!new_tok) return false;
        size_t len = std::strlen(new_tok);
        if (len < kMinTokenLength || len >= sizeof(pairing_token)) return false;
        if (mark_user_provisioned && !isTokenSufficientlyStrong(new_tok)) return false;
        if (!mark_user_provisioned && constantTimeEquals(new_tok, "hypnostation-v4", 39)) return false;
        std::strncpy(pairing_token, new_tok, sizeof(pairing_token) - 1);
        pairing_token[sizeof(pairing_token) - 1] = '\0';
        token_provisioned_by_user = mark_user_provisioned;
        tcp_authenticated         = false;
        session_key_hex[0]        = '\0';
        last_tcp_msg_seq          = 0;
        failed_auth_count         = 0;
        auth_lockout_until_ms     = 0;
        global_lockout_until_ms   = 0;
        last_auth_failure_ms      = 0;
        for (size_t i = 0; i < kMaxTrackedIps; ++i) ip_lockouts[i] = {};
        return true;
    }

    // v2.10 Issue #12: Restore a previously persisted token from NVS without silently dropping v2.8 tokens
    bool restoreStoredToken(const char* stored_tok, bool was_provisioned) {
        if (!stored_tok) return false;
        size_t len = std::strlen(stored_tok);
        if (len < kMinTokenLength || len >= sizeof(pairing_token)) return false;
        if (constantTimeEquals(stored_tok, "hypnostation-v4", 39)) return false;
        for (size_t i = 0; i < len; ++i) {
            unsigned char c = static_cast<unsigned char>(stored_tok[i]);
            if (c <= 0x20u || c > 0x7Eu) return false;
        }
        std::strncpy(pairing_token, stored_tok, sizeof(pairing_token) - 1);
        pairing_token[sizeof(pairing_token) - 1] = '\0';
        token_provisioned_by_user = was_provisioned;
        tcp_authenticated         = false;
        session_key_hex[0]        = '\0';
        last_tcp_msg_seq          = 0;
        return true;
    }

    // v2.8 Issue #8: Issue 128-bit (32-hex-char) challenge nonce
    const char* issueChallenge(uint64_t nonce_seed_hi, uint64_t nonce_seed_lo = 0) {
        uint64_t n_hi = splitMix64(nonce_seed_hi ^ 0xD6E8FEB86659FD93ULL);
        uint64_t n_lo = (nonce_seed_lo != 0) ? splitMix64(nonce_seed_lo ^ 0xA5A55A5AF0F00F0FULL)
                                             : splitMix64(n_hi ^ 0x9E3779B97F4A7C15ULL);
        std::snprintf(active_challenge, sizeof(active_challenge), "%08lx%08lx%08lx%08lx",
                      static_cast<unsigned long>((n_hi >> 32) & 0xFFFFFFFFULL),
                      static_cast<unsigned long>(n_hi & 0xFFFFFFFFULL),
                      static_cast<unsigned long>((n_lo >> 32) & 0xFFFFFFFFULL),
                      static_cast<unsigned long>(n_lo & 0xFFFFFFFFULL));
        challenge_requested = true;
        return active_challenge;
    }

    // v2.8 Issue #8: Cryptographic RFC 2104 HMAC-SHA256(key = token, msg = challenge) -> 64 hex chars
    static void computeChallengeDigest(const char* token, const char* challenge, char out_hex[65]) {
        uint8_t k_ipad[64];
        uint8_t k_opad[64];
        uint8_t key_buf[64] = {0};
        size_t key_len = token ? std::strlen(token) : 0;
        if (key_len > 64) {
            Sha256DigestEngine kctx;
            kctx.init();
            kctx.update(reinterpret_cast<const uint8_t*>(token), key_len);
            kctx.final(key_buf);
        } else if (key_len > 0) {
            std::memcpy(key_buf, token, key_len);
        }
        for (int i = 0; i < 64; ++i) {
            k_ipad[i] = key_buf[i] ^ 0x36u;
            k_opad[i] = key_buf[i] ^ 0x5cu;
        }
        uint8_t inner_digest[32];
        Sha256DigestEngine ictx;
        ictx.init();
        ictx.update(k_ipad, 64);
        if (challenge) {
            ictx.update(reinterpret_cast<const uint8_t*>(challenge), std::strlen(challenge));
        }
        ictx.final(inner_digest);

        uint8_t outer_digest[32];
        Sha256DigestEngine octx;
        octx.init();
        octx.update(k_opad, 64);
        octx.update(inner_digest, 32);
        octx.final(outer_digest);

        for (int i = 0; i < 32; ++i) {
            std::snprintf(out_hex + i * 2, 3, "%02x", outer_digest[i]);
        }
        out_hex[64] = '\0';
    }

    static void computeFocStimChallengeDigest(const char* token, const char* challenge, char out_hex[65]) {
        computeChallengeDigest(token, challenge, out_hex);
    }

    // v2.10 Issue #1: Per-message HMAC-SHA256 tag (first 16 hex chars = 64 bits) over
    // direction ("c2s") + monotonic seq + canonical command string name + exact clean payload (without "mac")
    static void computeSessionMessageMac(
        const char* session_key,
        uint32_t seq,
        const char* cmd_type_name,
        const char* clean_payload,
        char out_hex16[17]
    ) {
        static char msg[1100];   // c2s:<seq>:<cmd>:<payload up to 1023 chars> (static: keeps it off the task stack)
        std::snprintf(
            msg, sizeof(msg), "c2s:%lu:%s:%s",
            static_cast<unsigned long>(seq),
            cmd_type_name ? cmd_type_name : "unknown",
            clean_payload ? clean_payload : ""
        );
        char full_hex[65] = {0};
        computeChallengeDigest(session_key, msg, full_hex);
        std::memcpy(out_hex16, full_hex, 16);
        out_hex16[16] = '\0';
    }

    static void computeSessionMessageMac(
        const char* session_key,
        uint32_t seq,
        CanonicalCmdType cmd_type,
        const char* clean_payload,
        char out_hex16[17]
    ) {
        computeSessionMessageMac(session_key, seq, canonicalCmdTypeName(cmd_type), clean_payload, out_hex16);
    }

    // Overload for legacy 6-arg callers when clean_payload is not passed
    static void computeSessionMessageMac(
        const char* session_key,
        uint32_t seq,
        CanonicalCmdType cmd_type,
        bool /*wants_arm*/,
        bool /*wants_disarm*/,
        char out_hex16[17]
    ) {
        computeSessionMessageMac(session_key, seq, canonicalCmdTypeName(cmd_type), "", out_hex16);
    }

    bool verifySessionMac(const ParsedCommand& cmd) {
        if (cmd.type == CanonicalCmdType::CMD_GETCHALLENGE ||
            cmd.type == CanonicalCmdType::CMD_AUTH_HMAC ||
            cmd.type == CanonicalCmdType::CMD_AUTH ||
            (cmd.type == CanonicalCmdType::CMD_STATUS && !cmd.has_msg_mac && !cmd.has_msg_seq)) {
            return true;
        }
        // v2.10 Final Compact Patch (Item 1): Always accept pure CMD_DISARM regardless of mac/seq,
        // and exempt disarm-intent frames (cmd.wants_disarm) from the strict seq > last_tcp_msg_seq check
        // (while still verifying the MAC if one is attached to a macro/voices frame so tampered fields are rejected).
        // Item 15: Always permit CMD_DISARM or MAC-less emergency disarm without advancing last_tcp_msg_seq
        // unless a valid session MAC is attached and verified below.
        if (cmd.type == CanonicalCmdType::CMD_DISARM && (!cmd.has_msg_mac || !cmd.has_msg_seq || session_key_hex[0] == '\0')) {
            return true;
        }
        if (cmd.wants_disarm && !cmd.has_msg_mac && !cmd.has_msg_seq) {
            return true;
        }
        if (!cmd.has_msg_mac && !cmd.has_msg_seq) {
            return !require_tcp_session_mac;
        }
        if (!cmd.has_msg_mac || !cmd.has_msg_seq || session_key_hex[0] == '\0') {
            return false;
        }
        if (!cmd.wants_disarm && cmd.msg_seq <= last_tcp_msg_seq) {
            return false;
        }
        char expected_mac[17] = {0};
        computeSessionMessageMac(session_key_hex, cmd.msg_seq, cmd.type, cmd.clean_payload, expected_mac);
        if (!constantTimeEquals(expected_mac, cmd.msg_mac, 16)) {
            return false;
        }
        if (cmd.msg_seq > last_tcp_msg_seq) {
            last_tcp_msg_seq = cmd.msg_seq;
        }
        return true;
    }

    // v2.10 Issue #5: Per-IP exponential lockout + 250 ms global attempt rate-cap (never locks out clean IPs for 10s)
    bool isRateLimited(uint32_t now_ms, uint32_t client_ip = 0) const {
        if (client_ip == 0) {
            return (failed_auth_count > 0) && (static_cast<int32_t>(auth_lockout_until_ms - now_ms) > 0);
        }
        // Global rate-cap: at most 1 failed attempt per 250 ms across rotating IPs
        if (failed_auth_count >= kMaxTrackedIps &&
            static_cast<int32_t>(global_lockout_until_ms - now_ms) > 0) {
            return true;
        }
        for (size_t i = 0; i < kMaxTrackedIps; ++i) {
            if (ip_lockouts[i].ip_addr == client_ip) {
                return (ip_lockouts[i].failed_count > 0) &&
                       (static_cast<int32_t>(ip_lockouts[i].lockout_until_ms - now_ms) > 0);
            }
        }
        return false;
    }

    bool verifyToken(const char* candidate, uint32_t now_ms = 0, uint32_t client_ip = 0) {
        if (!token_provisioned_by_user) return false;
        decayFailuresIfQuiet(now_ms);
        if (isRateLimited(now_ms, client_ip)) return false;
        if (!candidate || std::strlen(candidate) < kMinTokenLength) {
            recordAuthFailure(now_ms, client_ip);
            return false;
        }
        if (constantTimeEqualsExactCase(candidate, pairing_token, sizeof(pairing_token))) {
            tcp_authenticated = true;
            if (client_ip != 0) last_authenticated_ip = client_ip;
            // v2.10 Issue #10: Mix device challenge + rolling login counter + timestamp into plainauth session key
            login_rolling_counter++;
            char sess_label[96] = {0};
            std::snprintf(
                sess_label, sizeof(sess_label), "plainauth:%s:%lu:%lu",
                active_challenge[0] != '\0' ? active_challenge : "init",
                static_cast<unsigned long>(login_rolling_counter),
                static_cast<unsigned long>(now_ms)
            );
            computeChallengeDigest(pairing_token, sess_label, session_key_hex);
            active_challenge[0] = '\0';
            last_tcp_msg_seq    = 0;
            clearAuthFailures(client_ip);
            return true;
        }
        recordAuthFailure(now_ms, client_ip);
        return false;
    }

    bool verifyChallengeResponse(const char* hex_digest, uint32_t now_ms = 0, uint32_t client_ip = 0) {
        if (!token_provisioned_by_user || active_challenge[0] == '\0') return false;
        decayFailuresIfQuiet(now_ms);
        if (isRateLimited(now_ms, client_ip)) return false;
        char challenge_copy[36] = {0};
        std::memcpy(challenge_copy, active_challenge, sizeof(challenge_copy) - 1);
        challenge_copy[sizeof(challenge_copy) - 1] = '\0';
        char expected[65] = {0};
        computeChallengeDigest(pairing_token, challenge_copy, expected);
        active_challenge[0] = '\0'; // One-time challenge nonce consumed on verification attempt
        if (constantTimeEquals(hex_digest, expected, 64)) {
            tcp_authenticated = true;
            if (client_ip != 0) last_authenticated_ip = client_ip;
            char sess_label[48] = {0};
            std::snprintf(sess_label, sizeof(sess_label), "sess:%s", challenge_copy);
            computeChallengeDigest(pairing_token, sess_label, session_key_hex);
            last_tcp_msg_seq = 0;
            clearAuthFailures(client_ip);
            return true;
        }
        recordAuthFailure(now_ms, client_ip);
        return false;
    }

    void onTcpSessionClosed() {
        tcp_authenticated    = false;
        // v4: tcp_arming_allowed is a persistent policy granted only over USB (`tcparm 1`, NVS key "tcp_arm") and
        // only effective with a user-provisioned token; every TCP command still requires the HMAC-authenticated
        // session, and a dropped session still disarms. It is therefore NOT reset per session any more.
        tcp_bridge_allowed   = false;
        challenge_requested  = false;
        active_challenge[0]  = '\0';
        session_key_hex[0]   = '\0';
        last_tcp_msg_seq     = 0;
    }

    static bool isKnobLockAllowed(bool want_lock) {
        return !want_lock;
    }

    bool isParsedCommandPermitted(
        CommandOrigin origin,
        const ParsedCommand& cmd,
        bool currently_armed,
        uint32_t now_ms = 0,
        uint32_t client_ip = 0
    ) {
        if (cmd.type == CanonicalCmdType::CMD_UNKNOWN) {
            return false;
        }
        if (cmd.type == CanonicalCmdType::CMD_LOCKKNOB && cmd.wants_lock) {
            return false;
        }

        if (origin == CommandOrigin::USB_SERIAL) {
            return true;
        }

        // v2.9 Issues #6 & #13: Only CMD_GETCHALLENGE is permitted before TCP authentication.
        // Both CMD_STATUS (#6) and CMD_DISARM (#13) over TCP require an authenticated session.
        if (cmd.type == CanonicalCmdType::CMD_GETCHALLENGE) {
            challenge_requested = true;
            return true;
        }

        // v2.8 Issue #8: Plaintext TCP auth (`auth <token>` or JSON `"token"`) is disabled by default
        // unless explicitly enabled over local USB via `plainauth 1`.
        if (cmd.type == CanonicalCmdType::CMD_AUTH) {
            if (!allow_plaintext_tcp_auth) {
                return false;
            }
            return verifyToken(cmd.str_arg1, now_ms, client_ip);
        }
        if (cmd.type == CanonicalCmdType::CMD_AUTH_HMAC) {
            return verifyChallengeResponse(cmd.str_arg1, now_ms, client_ip);
        }
        if (cmd.is_json && cmd.str_arg1[0] != '\0') {
            if (allow_plaintext_tcp_auth) {
                verifyToken(cmd.str_arg1, now_ms, client_ip);
            }
        }

        if (!tcp_authenticated || !token_provisioned_by_user) {
            return false;
        }

        // v2.10 Issue #9: Verify per-message session MAC & consume monotonic seq FIRST (before policy checks)
        // so a valid MAC'd frame that is denied by policy (e.g. armed:1 while tcparm=0) cannot be replayed later!
        if (!verifySessionMac(cmd)) {
            return false;
        }

        // v2.8 Issue #26 & v2.9 Issue #11: Deny hardware/flash/bench and operating-mode switch commands over TCP
        switch (cmd.type) {
            case CanonicalCmdType::CMD_WIFI:
            case CanonicalCmdType::CMD_SHOWTOKEN:
            case CanonicalCmdType::CMD_SETTOKEN:
            case CanonicalCmdType::CMD_TCPARM:
            case CanonicalCmdType::CMD_TCPBRIDGE:
            case CanonicalCmdType::CMD_PLAINAUTH:
            case CanonicalCmdType::CMD_TCPMAC:
            case CanonicalCmdType::CMD_SETCAL:
            case CanonicalCmdType::CMD_STEERSIGN:
            case CanonicalCmdType::CMD_LOOPBACK:
            case CanonicalCmdType::CMD_ISO:
            case CanonicalCmdType::CMD_ISOCAL:
            case CanonicalCmdType::CMD_BRIDGE:
            case CanonicalCmdType::CMD_STREAMER:
            case CanonicalCmdType::CMD_STM32DFU:
            case CanonicalCmdType::CMD_STM32RESET:
            case CanonicalCmdType::CMD_STANDALONE:
            case CanonicalCmdType::CMD_WATCHDOGTEST:
                return false;
            default:
                break;
        }

        if (!currently_armed && !tcp_arming_allowed && cmd.wants_arm) {
            return false;
        }

        return true;
    }

    bool isCommandPermitted(
        CommandOrigin origin,
        const char* raw_line,
        bool currently_armed,
        uint32_t now_ms = 0,
        uint32_t client_ip = 0
    ) {
        ParsedCommand cmd{};
        if (!parseCanonicalCommand(raw_line, cmd)) {
            return false;
        }
        return isParsedCommandPermitted(origin, cmd, currently_armed, now_ms, client_ip);
    }

private:
    void decayFailuresIfQuiet(uint32_t now_ms) {
        if (now_ms > 0 && last_auth_failure_ms > 0 &&
            static_cast<int32_t>(now_ms - last_auth_failure_ms) >= static_cast<int32_t>(kAuthFailureDecayMs)) {
            failed_auth_count       = 0;
            auth_lockout_until_ms   = 0;
            global_lockout_until_ms = 0;
        }
        for (size_t i = 0; i < kMaxTrackedIps; ++i) {
            if (ip_lockouts[i].ip_addr != 0 && ip_lockouts[i].last_fail_ms > 0 &&
                static_cast<int32_t>(now_ms - ip_lockouts[i].last_fail_ms) >= static_cast<int32_t>(kAuthFailureDecayMs)) {
                ip_lockouts[i].failed_count     = 0;
                ip_lockouts[i].lockout_until_ms = 0;
            }
        }
    }

    void clearAuthFailures(uint32_t client_ip) {
        failed_auth_count       = 0;
        auth_lockout_until_ms   = 0;
        global_lockout_until_ms = 0;
        if (client_ip == 0) {
            return;
        }
        for (size_t i = 0; i < kMaxTrackedIps; ++i) {
            if (ip_lockouts[i].ip_addr == client_ip) {
                ip_lockouts[i].failed_count     = 0;
                ip_lockouts[i].lockout_until_ms = 0;
            }
        }
    }

    void recordAuthFailure(uint32_t now_ms, uint32_t client_ip) {
        decayFailuresIfQuiet(now_ms);
        tcp_authenticated       = false;
        last_auth_failure_ms    = now_ms;
        failed_auth_count++;
        uint32_t mult = std::min<uint32_t>(failed_auth_count, 15u);
        auth_lockout_until_ms   = now_ms + (kAuthLockoutBaseMs * mult);
        // v2.10 Issue #5: Global attempt rate-cap (250 ms) prevents rotating-IP floods without locking out clean IPs for 10s
        global_lockout_until_ms = now_ms + kGlobalRateCapIntervalMs;

        if (client_ip != 0) {
            size_t slot = 0;
            bool found = false;
            for (size_t i = 0; i < kMaxTrackedIps; ++i) {
                if (ip_lockouts[i].ip_addr == client_ip) {
                    slot  = i;
                    found = true;
                    break;
                }
            }
            if (!found) {
                bool found_free = false;
                size_t oldest_slot = 0;
                for (size_t i = 0; i < kMaxTrackedIps; ++i) {
                    if (ip_lockouts[i].ip_addr == 0 ||
                        static_cast<int32_t>(ip_lockouts[i].lockout_until_ms - now_ms) <= 0) {
                        slot = i;
                        found_free = true;
                        break;
                    }
                    if (static_cast<int32_t>(ip_lockouts[i].lockout_until_ms - ip_lockouts[oldest_slot].lockout_until_ms) < 0) {
                        oldest_slot = i;
                    }
                }
                if (!found_free) {
                    slot = oldest_slot;
                }
                ip_lockouts[slot]         = {};
                ip_lockouts[slot].ip_addr = client_ip;
            }
            ip_lockouts[slot].failed_count++;
            ip_lockouts[slot].last_fail_ms = now_ms;
            uint32_t ip_mult = std::min<uint32_t>(ip_lockouts[slot].failed_count, 15u);
            ip_lockouts[slot].lockout_until_ms = now_ms + (kAuthLockoutBaseMs * ip_mult);
        }
    }
};

inline void computeFocStimChallengeDigest(const char* token, const char* challenge, char out_hex[65]) {
    NetworkSecurityPolicy::computeChallengeDigest(token, challenge, out_hex);
}

struct PendingUartTxQueue {
    static constexpr size_t kMaxFrames = 3;
    uint8_t frames[kMaxFrames][128];
    size_t  lens[kMaxFrames] = {0, 0, 0};
    size_t  count            = 0;

    void push(const uint8_t* data, size_t len) {
        if (len > 0 && len <= 128 && count < kMaxFrames) {
            std::memcpy(frames[count], data, len);
            lens[count] = len;
            count++;
        }
    }

    template <typename WriteFn>
    size_t flushAll(WriteFn&& write_uart) const {
        size_t sent_frames = 0;
        for (size_t i = 0; i < count; ++i) {
            if (write_uart(frames[i], lens[i])) {
                sent_frames++;
            }
        }
        return sent_frames;
    }
};

struct Stm32PlayStateSynchronizer {
    bool            prev_armed_sent          = false;
    bool            seen_playing_since_start = false; // v2.8 Issue #1: Detect STM32 self-stop after playing
    Stm32OutputMode last_mode_sent           = STM32_OUTPUT_UNKNOWN;
    uint32_t        last_start_attempt_ms    = 0;
    uint32_t        last_caps_query_ms       = 0;
    uint32_t        seen_boot_count          = 0;

    void reset() {
        prev_armed_sent          = false;
        seen_playing_since_start = false;
        last_mode_sent           = STM32_OUTPUT_UNKNOWN;
        last_start_attempt_ms    = 0;
    }

    template <typename WriteFn>
    void onEnterStreamerMode(
        uint32_t& io_req_id,
        BenchTelemetryStats& io_stats,
        WriteFn&& write_uart
    ) {
        ResolvedMultiOscTargets zero_targets{};
        zero_targets.armed            = false;
        zero_targets.fast_cut_active  = true;
        zero_targets.ramp_interval_ms = kFastCutIntervalMs;

        uint8_t pb_buf[32];
        uint8_t hdlc_buf[kSafeHdlcBufBytes];
        static_assert(sizeof(hdlc_buf) >= 2u + 2u * (sizeof(MultiOscBinaryStatePacket) + 2u),
                      "onEnterStreamerMode hdlc_buf too small for worst-case byte-stuffed cut frame");

        size_t z_len = buildBinaryMultiOscTickHdlcFrame(io_req_id++, zero_targets, hdlc_buf, sizeof(hdlc_buf), true);
        if (z_len > 0) write_uart(hdlc_buf, z_len);

        size_t pb_stop = FocstimNanopbEncoder::encodeRequestSignalStop(io_req_id++, pb_buf, sizeof(pb_buf));
        size_t h_stop  = HdlcX25Codec::encodeFrame(pb_buf, pb_stop, hdlc_buf, sizeof(hdlc_buf));
        if (h_stop > 0) write_uart(hdlc_buf, h_stop);

        size_t pb_caps = FocstimNanopbEncoder::encodeRequestCapabilitiesGet(io_req_id++, pb_buf, sizeof(pb_buf));
        size_t h_caps  = HdlcX25Codec::encodeFrame(pb_buf, pb_caps, hdlc_buf, sizeof(hdlc_buf));
        if (h_caps > 0) write_uart(hdlc_buf, h_caps);

        io_stats.stm32_playing           = false;
        io_stats.start_ack_received      = false;
        io_stats.pending_start_req_id    = 0;
        io_stats.awaiting_stop_ack       = false;
        io_stats.pending_stop_req_id     = 0;
        io_stats.pending_nrst_kill_pulse = false;
        reset();
    }

    template <typename WriteFn>
    void onLeaveStreamerMode(
        uint32_t& io_req_id,
        EspSafetyGatekeeper& io_gatekeeper,
        HypnoMacroStateFrame& io_macro,
        BenchTelemetryStats& io_stats,
        WriteFn&& write_uart
    ) {
        io_macro.armed        = false;
        io_macro.event_flags &= ~FLAG_ARMED;
        io_macro.event_flags |= FLAG_DISARM_CLEAN;
        io_gatekeeper.disarmClean();

        ResolvedMultiOscTargets zero_targets{};
        zero_targets.armed            = false;
        zero_targets.fast_cut_active  = true;
        zero_targets.ramp_interval_ms = kFastCutIntervalMs;
        uint8_t hdlc_buf[kSafeHdlcBufBytes];
        static_assert(sizeof(hdlc_buf) >= 2u + 2u * (sizeof(MultiOscBinaryStatePacket) + 2u),
                      "onLeaveStreamerMode hdlc_buf too small for worst-case byte-stuffed cut frame");
        size_t z_len = buildBinaryMultiOscTickHdlcFrame(io_req_id++, zero_targets, hdlc_buf, sizeof(hdlc_buf), true);
        if (z_len > 0) write_uart(hdlc_buf, z_len);

        uint8_t pb_buf[32];
        size_t pb_len = FocstimNanopbEncoder::encodeRequestSignalStop(io_req_id++, pb_buf, sizeof(pb_buf));
        size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, hdlc_buf, sizeof(hdlc_buf));
        if (h_len > 0) write_uart(hdlc_buf, h_len);

        io_stats.stm32_playing           = false;
        io_stats.start_ack_received      = false;
        io_stats.pending_start_req_id    = 0;
        io_stats.awaiting_stop_ack       = false;
        io_stats.pending_stop_req_id     = 0;
        io_stats.pending_nrst_kill_pulse = false;
        reset();
    }

    template <typename WriteFn>
    void step(
        uint32_t now_ms,
        uint32_t& io_req_id,
        ResolvedMultiOscTargets& io_targets,
        EspSafetyGatekeeper& io_gatekeeper,
        BenchTelemetryStats& io_stats,
        WriteFn&& write_uart,
        MultiOscTargetSynthesizer* opt_synth = nullptr,
        HypnoMacroStateFrame* opt_macro = nullptr
    ) {
        uint8_t pb_buf[64];
        uint8_t hdlc_buf[kSafeHdlcBufBytes];
        static_assert(sizeof(hdlc_buf) >= 2u + 2u * (sizeof(pb_buf) + 2u),
                      "Stm32PlayStateSynchronizer::step hdlc_buf too small for worst-case byte-stuffed frame");

        auto latchUnexpectedStop = [&]() {
            io_gatekeeper.onUnexpectedStm32Stop();
            if (opt_synth) opt_synth->resetSlewState();
            if (opt_macro) {
                opt_macro->armed        = false;
                opt_macro->event_flags &= ~FLAG_ARMED;
            }
            io_targets.armed                    = false;
            io_targets.master_body_current_amps = 0.0f;
            prev_armed_sent                     = false;
            seen_playing_since_start            = false;
            last_mode_sent                      = STM32_OUTPUT_UNKNOWN;
        };

        if (io_stats.stm32_fatal_error) {
            io_stats.stm32_fatal_error = false;
            io_stats.stm32_playing     = false;
            latchUnexpectedStop();
        }

        // V4.3 Protection #4A: Second-processor hardware kill (GPIO36 -> STM32 NRST) if STM32 stops
        // sending any UART responses/heartbeats for >= kStm32HardHangTimeoutMs (600 ms) while playing.
        if (io_stats.stm32_playing && seen_playing_since_start &&
            io_stats.last_any_stm32_rx_ms > 0 && now_ms > io_stats.last_any_stm32_rx_ms &&
            static_cast<int32_t>(now_ms - io_stats.last_any_stm32_rx_ms) >= static_cast<int32_t>(kStm32HardHangTimeoutMs)) {
            io_stats.stm32_nrst_kill_pulses++;
            io_stats.pending_nrst_kill_pulse = true;
            io_stats.stm32_playing           = false;
            io_stats.start_ack_received      = false;
            io_stats.pending_start_req_id    = 0;
            io_stats.awaiting_stop_ack       = false;
            io_stats.pending_stop_req_id     = 0;
            io_stats.stm32_caps_received     = false;
            io_stats.last_any_stm32_rx_ms    = now_ms;
            latchUnexpectedStop();
            return;
        }

        // V4.3 Protection #4B: Second-processor hardware kill (GPIO36 -> STM32 NRST) if RequestSignalStop
        // was sent on disarm and STM32 fails to acknowledge or stop within kStm32StopAckTimeoutMs (200 ms).
        if (io_stats.awaiting_stop_ack && now_ms > io_stats.stop_sent_ms &&
            static_cast<int32_t>(now_ms - io_stats.stop_sent_ms) >= static_cast<int32_t>(kStm32StopAckTimeoutMs)) {
            io_stats.awaiting_stop_ack       = false;
            io_stats.pending_stop_req_id     = 0;
            io_stats.stm32_nrst_kill_pulses++;
            io_stats.pending_nrst_kill_pulse = true;
            io_stats.stm32_playing           = false;
            io_stats.start_ack_received      = false;
            io_stats.pending_start_req_id    = 0;
            io_stats.stm32_caps_received     = false;
            io_stats.last_any_stm32_rx_ms    = now_ms;
            latchUnexpectedStop();
            return;
        }

        // v2.8 Issue #1: If STM32 rebooted while armed or after Start was sent, latch disarm & reset slew!
        if (io_stats.stm32_boot_count != seen_boot_count) {
            seen_boot_count        = io_stats.stm32_boot_count;
            io_stats.stm32_playing = false;
            if (prev_armed_sent || io_targets.armed || io_gatekeeper.isArmed()) {
                latchUnexpectedStop();
            } else {
                reset();
            }
        }

        if (!io_stats.stm32_caps_received &&
            (last_caps_query_ms == 0 || static_cast<int32_t>(now_ms - last_caps_query_ms) >= 500)) {
            last_caps_query_ms = now_ms;
            size_t pb_caps = FocstimNanopbEncoder::encodeRequestCapabilitiesGet(io_req_id++, pb_buf, sizeof(pb_buf));
            size_t h_caps  = HdlcX25Codec::encodeFrame(pb_buf, pb_caps, hdlc_buf, sizeof(hdlc_buf));
            write_uart(hdlc_buf, h_caps);
        }

        // v2.8 Issue #12: Require capabilities received AND cap_multi_osc before sending Start
        if (!io_stats.stm32_caps_received) {
            io_targets.armed                    = false;
            io_targets.master_body_current_amps = 0.0f;
            prev_armed_sent                     = false;
            seen_playing_since_start            = false;
            return;
        }

        if (!io_stats.stm32_cap_multi_osc) {
            io_gatekeeper.setStm32MultiOscCapability(false);
            if (opt_synth) opt_synth->resetSlewState();
            io_targets.armed                    = false;
            io_targets.master_body_current_amps = 0.0f;
            prev_armed_sent                     = false;
            seen_playing_since_start            = false;
            return;
        }

        if (io_gatekeeper.hasPendingElectrodeCalibSync()) {
            size_t pb_cal = FocstimNanopbEncoder::encodeRequestSetElectrodeCalib(
                io_gatekeeper.getElectrodeCalibDb(),
                io_gatekeeper.getCenterReduction(),
                pb_buf,
                sizeof(pb_buf)
            );
            size_t h_cal = HdlcX25Codec::encodeFrame(pb_buf, pb_cal, hdlc_buf, sizeof(hdlc_buf));
            if (h_cal > 0 && write_uart(hdlc_buf, h_cal)) {
                io_stats.tx_frames++;
                io_gatekeeper.clearPendingElectrodeCalibSync();
            }
        }

        if (io_targets.armed) {
            // v2.9 Issue #14: Only mark seen_playing_since_start after a Start OK / ALREADY_PLAYING response
            // matched by pending_start_req_id (preventing a stale heartbeat 1 from before Stop from latching).
            if (io_stats.stm32_playing && io_stats.start_ack_received) {
                seen_playing_since_start = true;
            } else if (prev_armed_sent && seen_playing_since_start && !io_stats.stm32_playing) {
                // v2.8 Issue #1: STM32 was playing during this armed session and stopped on its own
                // (e.g. 1.5s keepalive expiry or emergency stop). Do NOT silently restart at full amplitude!
                latchUnexpectedStop();
                return;
            }

            if (prev_armed_sent && last_mode_sent != STM32_OUTPUT_UNKNOWN && last_mode_sent != io_targets.stm32_mode) {
                size_t pb_stop = FocstimNanopbEncoder::encodeRequestSignalStop(io_req_id++, pb_buf, sizeof(pb_buf));
                size_t h_stop  = HdlcX25Codec::encodeFrame(pb_buf, pb_stop, hdlc_buf, sizeof(hdlc_buf));
                if (write_uart(hdlc_buf, h_stop)) {
                    io_stats.tx_frames++;
                    prev_armed_sent             = false;
                    seen_playing_since_start    = false;
                    io_stats.stm32_playing      = false;
                    io_stats.start_ack_received = false;
                    io_gatekeeper.resetLivePowerForStartRetry();
                    if (opt_synth) opt_synth->resetSlewState();
                }
            }

            bool need_start = !prev_armed_sent ||
                              (!io_stats.stm32_playing && static_cast<int32_t>(now_ms - last_start_attempt_ms) >= 120);
            if (need_start) {
                if (prev_armed_sent) {
                    // Initial start retry before STM32 acknowledged playing: keep slew at 0.0A
                    io_gatekeeper.resetLivePowerForStartRetry();
                    if (opt_synth) opt_synth->resetSlewState();
                    io_targets.master_body_current_amps = 0.0f;
                    for (int v = 0; v < 3; ++v) io_targets.voices[v].amplitude_amps = 0.0f;   // engine-2 absolute currents
                }
                uint32_t start_req_id = io_req_id++;
                size_t pb_start = FocstimNanopbEncoder::encodeRequestSignalStart(
                    start_req_id, io_targets.stm32_mode, pb_buf, sizeof(pb_buf)
                );
                size_t h_start = HdlcX25Codec::encodeFrame(pb_buf, pb_start, hdlc_buf, sizeof(hdlc_buf));
                last_start_attempt_ms = now_ms;
                if (write_uart(hdlc_buf, h_start)) {
                    io_stats.tx_frames++;
                    io_stats.pending_start_req_id = start_req_id;
                    io_stats.start_ack_received   = false;
                    io_stats.stm32_playing        = false;
                    prev_armed_sent               = true;
                    last_mode_sent                = io_targets.stm32_mode;
                }
            }
        } else {
            if (prev_armed_sent || io_stats.stm32_playing) {
                uint32_t stop_req_id = io_req_id++;
                size_t pb_stop = FocstimNanopbEncoder::encodeRequestSignalStop(stop_req_id, pb_buf, sizeof(pb_buf));
                size_t h_stop  = HdlcX25Codec::encodeFrame(pb_buf, pb_stop, hdlc_buf, sizeof(hdlc_buf));
                if (write_uart(hdlc_buf, h_stop)) {
                    io_stats.tx_frames++;
                    if (io_stats.last_any_stm32_rx_ms > 0 && now_ms > 0) {
                        io_stats.pending_stop_req_id = stop_req_id;
                        io_stats.stop_sent_ms        = now_ms;
                        io_stats.awaiting_stop_ack   = true;
                    }
                    prev_armed_sent               = false;
                    seen_playing_since_start      = false;
                    io_stats.stm32_playing        = false;
                    io_stats.start_ack_received   = false;
                    io_stats.pending_start_req_id = 0;
                    last_mode_sent                = STM32_OUTPUT_UNKNOWN;
                }
            }
        }
    }
};

} // namespace focstim_hybrid
// ============================================================================
// SECTION 5: ESP32-S3 ARDUINO / FREERTOS RUNTIME, I2C SLAVE & DUAL-MODE BRIDGE
// ============================================================================
#ifndef HOST_NATIVE_TEST

#include <Arduino.h>

// v4: Run loop() (USB/TCP command handling) on a 24 KB stack. Measured frames (-fstack-usage): loop() 2736 B +
// handleSerialCommand() 3248 B + parseJsonHypnoFrame() 1776 B = ~7.8 KB before library callees, which overran the
// 8 KB Arduino default and corrupted memory (malformed-command errors, missing settoken/hello replies).
SET_LOOP_TASK_STACK_SIZE(24 * 1024);
#include <WiFi.h>
#include <Wire.h>
#include <Preferences.h>
#include <esp_timer.h>
#include <esp_system.h>
#if __has_include(<hal/usb_serial_jtag_ll.h>)
#include <hal/usb_serial_jtag_ll.h>
#define HAS_USB_SERIAL_JTAG_LL 1
#else
#define HAS_USB_SERIAL_JTAG_LL 0
#endif
#include <cerrno>
// v2.10 Audit #8 & #12: Removed unused <driver/rmt.h> and require non-blocking lwIP sockets (MSG_DONTWAIT)
#if __has_include(<lwip/sockets.h>)
#include <lwip/sockets.h>
#elif __has_include(<sys/socket.h>)
#include <sys/socket.h>
#else
#error "lwip/sockets.h or sys/socket.h is required for non-blocking TCP writes"
#endif
#ifndef MSG_DONTWAIT
#error "MSG_DONTWAIT must be defined for non-blocking TCP writes"
#endif
#if __has_include(<esp_wifi.h>)
#include <esp_wifi.h>
#define HAS_ESP_WIFI_H 1
#else
#define HAS_ESP_WIFI_H 0
#endif
#if __has_include(<bootloader_random.h>)
#include <bootloader_random.h>
#define HAS_BOOTLOADER_RANDOM 1
#else
#define HAS_BOOTLOADER_RANDOM 0
#endif

using namespace focstim_hybrid;

// v2.8 Critical C2: Match FOC-Stim V4.3 Main PCB EasyEDA schematic routing for ESP32-S3-MINI-1:
//   PA2 (STM32 TXD0) -> ESP32 pad 28 (GPIO33 = RX)
//   PA3 (STM32 RXD0) -> ESP32 pad 29 (GPIO34 = TX)
//   PB9 (STM32 SDA)  -> ESP32 pad 33 (GPIO37 = SDA)
//   PA15 (STM32 SCL) -> ESP32 pad 34 (GPIO38 = SCL)
//   STM32 BOOT0      -> ESP32 GPIO35 (must remain high-Z INPUT so STM32 never enters bootloader by accident)
//   STM32 NRST       -> ESP32 GPIO36 (must remain high-Z INPUT so STM32 is never held in reset)
#ifndef FOCSTIM_PIN_STM32_UART_RX
#define FOCSTIM_PIN_STM32_UART_RX 33
#endif
#ifndef FOCSTIM_PIN_STM32_UART_TX
#define FOCSTIM_PIN_STM32_UART_TX 34
#endif
#ifndef FOCSTIM_PIN_I2C_SDA
#define FOCSTIM_PIN_I2C_SDA 37
#endif
#ifndef FOCSTIM_PIN_I2C_SCL
#define FOCSTIM_PIN_I2C_SCL 38
#endif
static constexpr int      kPinStm32UartRx    = FOCSTIM_PIN_STM32_UART_RX;
static constexpr int      kPinStm32UartTx    = FOCSTIM_PIN_STM32_UART_TX;
static constexpr uint32_t kStm32UartBaud     = 921600; // v3.0: 921600 8E1 runtime link (8x faster than 115200)
static constexpr uint32_t kStm32DfuUartBaud  = 115200; // Used only in explicit USB-only STM32 DFU bootloader mode
static constexpr int      kPinI2cSda        = FOCSTIM_PIN_I2C_SDA;
static constexpr int      kPinI2cScl        = FOCSTIM_PIN_I2C_SCL;
static constexpr int      kPinStm32Boot0    = 35; // V4.3 Main PCB U7 pad 31 -> STM32 PB8-BOOT0 (C35 100nF, R28 100k to GND)
static constexpr int      kPinStm32Nrst     = 36; // V4.3 Main PCB U7 pad 32 -> STM32 PG10-NRST (C26 100nF to GND)
static constexpr int      kPinEsp32DebugLed = 11; // V4.3 Main PCB U7 pad 15 (ESP32Debug -> R26 1k -> LED2 KT-0603R)
static constexpr int      kPinStm32Sleep    = 41; // V4.3 Main PCB U7 pad 37 (STM32SLEEP -> STM32 PB7)
static constexpr int      kPinBatPgood      = 42; // V4.3 Main PCB U7 pad 38 (BatPGOOD -> STM32 PF1 / BQ25619 PGOOD)
static constexpr uint16_t kRestimTcpPort    = 55533;
static std::atomic<bool>  g_stm32InDfuBaud{false};
static bool               g_stm32BootloaderPreSynced = false;
static int                g_stm32LastProbeByte       = -1;
static bool               g_stm32DfuSynced           = false;
static uint32_t           g_stm32DfuRxBytes          = 0;

// Workaround for arduino-esp32 2.0.17 HWCDC::write() bug (#9378 / #13048):
// When a host tool like stm32loader opens the COM port with DTR=0, HWCDC sets connected=false and
// queues TX bytes into tx_ring_buf without enabling USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY.
static inline void kickUsbCdcTx() {
#if HAS_USB_SERIAL_JTAG_LL && defined(ARDUINO_USB_MODE) && (ARDUINO_USB_MODE == 1)
    usb_serial_jtag_ll_ena_intr_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY);
#endif
}

// Direct USB_SERIAL_JTAG EP1_FIFO writer for binary STM32 DFU mode (g_stm32InDfuBaud == true).
// Bypasses arduino-esp32 2.0.17 HWCDC tx_ring_buf ISR completely during binary bootloader transfers to prevent:
//   1) HWCDC ISR check-then-clear race (clearing SERIAL_IN_EMPTY_INT_RAW when txfifo_writable()==0 and deadlocking tx_ring_buf),
//   2) HWCDC ISR dropping (queued_size - sent_size) bytes on multi-chunk READ_MEMORY (-v) bursts,
//   3) HWCDC ISR discarding the first ACK byte when stm32loader toggles DTR=0 (!connected),
//   4) Windows usbser.sys holding 64-byte full bulk packets waiting for a ZLP (we cap chunks at 60 B < 64 B).
static bool writeUsbDfuBytesDirect(const uint8_t* data, size_t len, uint32_t timeout_ms = 500) {
    if (!data || len == 0) return true;
#if HAS_USB_SERIAL_JTAG_LL && defined(ARDUINO_USB_MODE) && (ARDUINO_USB_MODE == 1)
    usb_serial_jtag_ll_disable_intr_mask(USB_SERIAL_JTAG_INTR_SERIAL_IN_EMPTY);
    size_t sent = 0;
    uint32_t t0 = millis();
    while (sent < len) {
        if (usb_serial_jtag_ll_txfifo_writable()) {
            size_t chunk = std::min<size_t>(len - sent, 60u);
            uint32_t written = usb_serial_jtag_ll_write_txfifo(data + sent, chunk);
            if (written > 0) {
                usb_serial_jtag_ll_txfifo_flush();
                sent += static_cast<size_t>(written);
                t0 = millis();
                // Wait up to 5 ms for the USB host to consume this short packet so EP1_FIFO is ready for the next write
                uint32_t tf = millis();
                while (!usb_serial_jtag_ll_txfifo_writable() && (millis() - tf) < 5u) {
                    delayMicroseconds(15);
                }
                continue;
            }
        }
        if ((millis() - t0) >= timeout_ms) {
            return false;
        }
        delayMicroseconds(15);
    }
    return true;
#else
    size_t w = Serial.write(data, len);
    Serial.flush();
    return (w == len);
#endif
}

using EspOperatingMode = focstim_hybrid::OperatingMode;

static HardwareSerial             Stm32Serial(1);
static WiFiServer                 g_tcpServer(kRestimTcpPort);
static WiFiClient                 g_tcpClient;
static Preferences                g_prefs;

static SemaphoreHandle_t          g_stateMutex = nullptr;
static SemaphoreHandle_t          g_uartMutex  = nullptr;
static SemaphoreHandle_t          g_tcpMutex   = nullptr;
static SemaphoreHandle_t          g_prefsMutex = nullptr;
static TaskHandle_t               g_rtTaskHandle = nullptr;
static portMUX_TYPE               g_ipIsrMux = portMUX_INITIALIZER_UNLOCKED;

static volatile EspOperatingMode  g_operatingMode = OPERATING_MULTI_OSC_STREAMER; // v3.0: Boot directly into Multi-Osc Streamer
static HypnoMacroStateFrame       g_macroState{};
static EspSafetyGatekeeper        g_gatekeeper;
static MultiOscNeuralSynthesizer  g_synth;
static ResolvedMultiOscTargets    g_latestTargets{};
static BenchTelemetryStats        g_stats{};
static HdlcX25StreamDecoder       g_stm32RxDecoder;
static Stm32PlayStateSynchronizer g_playSync;
static NetworkSecurityPolicy      g_netPolicy;
static BridgePassthroughMatcher   g_usbBridgeMatcher;
static BridgePassthroughMatcher   g_tcpBridgeMatcher;
static float                      g_prevSentElectrodes[3][4] = {};

static uint32_t                   g_rpcRequestId         = 1;
static volatile bool              g_loopbackBenchMode    = false;
static volatile bool              g_simulateWatchdogDrop = false;
static std::atomic<uint32_t>      g_watchdogDropStartMs{0};
static uint32_t                   g_usbTelemPeriodMs     = 0;                     // Quiet on USB boot for CLI/monitor; auto-enabled to 100ms (10Hz) on hello/macro/voices or telemrate
static bool                       g_usbTelemExplicitlySet = false;
static uint32_t                   g_tcpTelemPeriodMs     = kDefaultTelemPeriodMs;
static bool                       g_tcpServerStarted     = false;
static uint32_t                   g_lastUsbTelemPushMs   = 0;
static uint32_t                   g_lastTcpTelemPushMs   = 0;

// Issue #11, v2.8 Issue #20 & v2.9 Issue #17: Lock-free urgent flags and UART timeout counter
static std::atomic<bool>          g_urgentDisarmRequested{false};
static std::atomic<bool>          g_urgentZeroPowerRequested{false};
static std::atomic<bool>          g_urgentCutPending{false};
static std::atomic<uint32_t>      g_uartWriteTimeouts{0};
static std::atomic<bool>          g_pendingCapsLog{false};
static std::atomic<bool>          g_pendingNrstKillLog{false};

// STM32 DebugString forwarding (BSP_PrintDebugMsg: boot steps, self-test PASS/FAIL, faults).
// Chunks are reassembled on the Core 1 RX path into a small ring and printed from loop() as
// "[STM32] <text>" lines, so USB CDC writes never block the real-time UART task.
// Drop the oldest unprinted line when full (count reported as "(N log lines dropped)").
static constexpr size_t           kStm32LogMaxChars      = 224;
static constexpr size_t           kStm32LogQueueDepth    = 48;   // holds a full boot + self-test log
// Lines are only printed after the first complete USB text command (e.g. `status`/`hello`), so
// binary USB tools (stm32loader opens with 0x7F, never a text line) never see queued log text
// in place of their 0x79 ACK. Until then the ring keeps the most recent kStm32LogQueueDepth lines.
static volatile bool              g_usbConsoleActive     = false;
static portMUX_TYPE               g_stm32LogMux          = portMUX_INITIALIZER_UNLOCKED;
static char                       g_stm32LogQueue[kStm32LogQueueDepth][kStm32LogMaxChars + 1];
static size_t                     g_stm32LogHead         = 0;   // next slot to write
static size_t                     g_stm32LogCount        = 0;
static uint32_t                   g_stm32LogDropped      = 0;
static char                       g_stm32LogAssembly[kStm32LogMaxChars + 1] = {0};
static size_t                     g_stm32LogAssemblyLen  = 0;

// Called only from the STM32 RX path (single producer).
static void stm32LogAppendChunk(const char* chunk, uint8_t flags) {
    const uint8_t index = flags & 0x7Fu;
    const bool    more  = (flags & 0x80u) != 0;
    if (index == 0) {
        g_stm32LogAssemblyLen = 0;   // new message (also resyncs after a lost final chunk)
    }
    for (const char* c = chunk; *c != '\0' && g_stm32LogAssemblyLen < kStm32LogMaxChars; ++c) {
        char ch = *c;
        g_stm32LogAssembly[g_stm32LogAssemblyLen++] = (ch >= 0x20 && ch < 0x7F) ? ch : ' ';
    }
    g_stm32LogAssembly[g_stm32LogAssemblyLen] = '\0';
    if (more) {
        return;
    }
    portENTER_CRITICAL(&g_stm32LogMux);
    std::memcpy(g_stm32LogQueue[g_stm32LogHead], g_stm32LogAssembly, g_stm32LogAssemblyLen + 1);
    g_stm32LogHead = (g_stm32LogHead + 1) % kStm32LogQueueDepth;
    if (g_stm32LogCount < kStm32LogQueueDepth) {
        g_stm32LogCount++;
    } else {
        g_stm32LogDropped++;         // overwrote the oldest unprinted line
    }
    portEXIT_CRITICAL(&g_stm32LogMux);
    g_stm32LogAssemblyLen = 0;
}

// Called from loop() (consumer). Prints at most max_lines per call.
static void drainStm32LogToUsb(size_t max_lines) {
    if (!g_usbConsoleActive) {
        return;
    }
    char line[kStm32LogMaxChars + 1];
    for (size_t n = 0; n < max_lines; ++n) {
        uint32_t dropped = 0;
        bool have = false;
        portENTER_CRITICAL(&g_stm32LogMux);
        if (g_stm32LogCount > 0) {
            size_t tail = (g_stm32LogHead + kStm32LogQueueDepth - g_stm32LogCount) % kStm32LogQueueDepth;
            std::memcpy(line, g_stm32LogQueue[tail], sizeof(line));
            g_stm32LogCount--;
            have = true;
        }
        dropped = g_stm32LogDropped;
        g_stm32LogDropped = 0;
        portEXIT_CRITICAL(&g_stm32LogMux);
        if (dropped > 0) {
            Serial.printf("[STM32] (%lu log lines dropped)\r\n", static_cast<unsigned long>(dropped));
        }
        if (!have) {
            break;
        }
        Serial.printf("[STM32] %s\r\n", line);
    }
}

// v2.8 Issues #3, #10, #21, #26: Per-connection TCP session state and line buffers
static uint32_t                   g_tcpConnectMs         = 0;
static uint32_t                   g_tcpLastActivityMs    = 0;
static bool                       g_tcpWasAuthenticated  = false;
static std::atomic<bool>          g_armedByTcp{false};
static String                     g_usbLineBuffer;
static bool                       g_usbLineOverflowed    = false;
static String                     g_tcpLineBuffer;
static bool                       g_tcpLineOverflowed    = false;

static volatile uint8_t           g_i2cRegPointer        = 0x00;
static char                       g_wifiSsid[36]         = {0};
static char                       g_wifiPassword[68]     = {0};
// Issue #23: Staged I2C credential buffers written by ISR and committed atomically under g_ipIsrMux
static char                       g_i2cStageSsid[36]     = {0};
static char                       g_i2cStagePass[68]     = {0};
static volatile uint8_t           g_i2cPendingCmd        = 0;
static uint8_t                    g_cachedLocalIp[4]     = {0, 0, 0, 0};

static inline bool lockState(TickType_t timeout_ticks = pdMS_TO_TICKS(50)) {
    return (g_stateMutex != nullptr) && (xSemaphoreTake(g_stateMutex, timeout_ticks) == pdTRUE);
}
static inline void unlockState() {
    if (g_stateMutex != nullptr) xSemaphoreGive(g_stateMutex);
}
static inline bool lockUart(TickType_t timeout_ticks = pdMS_TO_TICKS(20)) {
    return (g_uartMutex != nullptr) && (xSemaphoreTake(g_uartMutex, timeout_ticks) == pdTRUE);
}
static inline void unlockUart() {
    if (g_uartMutex != nullptr) xSemaphoreGive(g_uartMutex);
}
static inline bool lockTcp(TickType_t timeout_ticks = pdMS_TO_TICKS(15)) {
    return (g_tcpMutex != nullptr) && (xSemaphoreTake(g_tcpMutex, timeout_ticks) == pdTRUE);
}
static inline void unlockTcp() {
    if (g_tcpMutex != nullptr) xSemaphoreGive(g_tcpMutex);
}
static inline bool lockPrefs(TickType_t timeout_ticks = pdMS_TO_TICKS(50)) {
    return (g_prefsMutex != nullptr) && (xSemaphoreTake(g_prefsMutex, timeout_ticks) == pdTRUE);
}
static inline void unlockPrefs() {
    if (g_prefsMutex != nullptr) xSemaphoreGive(g_prefsMutex);
}

static uint64_t getDeviceHardwareKey() {
    return static_cast<uint64_t>(ESP.getEfuseMac()) ^ 0xA55A9E3779B97F4AULL;
}

// v2.8 Issue #3 & #21: Reset all TCP line and matcher buffers on accept, squatter replacement, or disconnect
static void clearTcpInputBuffers() {
    g_tcpLineBuffer     = "";
    g_tcpLineOverflowed = false;
    g_tcpBridgeMatcher.reset();
}

// v2.10 Issue #3: Track active USB bridge usage so Wi-Fi-only HypnoStation sessions are not blocked at boot,
// while still protecting an active USB bridge/bootloader session from TCP interference.
static uint32_t g_lastUsbBridgeRxMs       = 0;
static bool     g_usbExplicitBridgeLocked = false;
static constexpr uint32_t kUsbBridgeActiveWindowMs = 5000;

static inline bool isUsbBridgeActivelyInUse(uint32_t now_ms) {
    if (g_operatingMode != OPERATING_BRIDGE_PASSTHROUGH) return false;
    if (g_usbExplicitBridgeLocked) return true;
    if (g_lastUsbBridgeRxMs > 0 &&
        static_cast<int32_t>(now_ms - g_lastUsbBridgeRxMs) < static_cast<int32_t>(kUsbBridgeActiveWindowMs)) {
        return true;
    }
    return false;
}

// v2.10 Critical C3: WiFiClient/NetworkClient in arduino-esp32 2.x/3.x does not override Print::availableForWrite()
// (which always returns 0). Use non-blocking socket ::send(fd, buf, len, MSG_DONTWAIT) + short SO_SNDTIMEO
// so TCP writes succeed without ever blocking loop()!
// v2.10 Audit #8: Direct non-blocking ::send(fd, buffer, size, MSG_DONTWAIT) with no blocking fallback or SO_SNDTIMEO
static inline void configureTcpClientSocketTimeouts(WiFiClient& client) {
    (void)client;
}

// v4: 16 KB TX queue for the active TCP session (g_tcpClient). Previously each reply was a single non-blocking
// send(): a momentarily full lwIP send buffer (Wi-Fi retries, 10 Hz telemetry + 40 Hz stream acks) either dropped
// the tail of a line (e.g. a truncated hello_ack) or closed the session. Now bytes are queued and drained with
// MSG_DONTWAIT each loop pass; the session is only closed if the client stalls long enough to overflow the queue.
// All access happens on the Arduino loop task (or with g_tcpMutex held).
static constexpr size_t kTcpTxQueueBytes = 16384;
static uint8_t          g_tcpTxQueue[kTcpTxQueueBytes];
static size_t           g_tcpTxHead = 0;   // index of the oldest queued byte
static size_t           g_tcpTxLen  = 0;

static inline void tcpTxReset() {
    g_tcpTxHead = 0;
    g_tcpTxLen  = 0;
}

static void tcpTxFlush(WiFiClient& client) {
    if (g_tcpTxLen == 0) return;
    if (!client || !client.connected()) { tcpTxReset(); return; }
    int fd = client.fd();
    if (fd < 0) { tcpTxReset(); return; }
    while (g_tcpTxLen > 0) {
        size_t contiguous = std::min(g_tcpTxLen, kTcpTxQueueBytes - g_tcpTxHead);
        ssize_t sent = ::send(fd, g_tcpTxQueue + g_tcpTxHead, contiguous, MSG_DONTWAIT);
        if (sent > 0) {
            g_tcpTxHead = (g_tcpTxHead + static_cast<size_t>(sent)) % kTcpTxQueueBytes;
            g_tcpTxLen -= static_cast<size_t>(sent);
            if (static_cast<size_t>(sent) < contiguous) break;   // kernel buffer full: retry next pass
        } else if (sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            break;
        } else {
            client.stop();
            tcpTxReset();
            return;
        }
    }
    if (g_tcpTxLen == 0) g_tcpTxHead = 0;
}

// Queue bytes for g_tcpClient. drop_if_full = true: discard this message if the queue lacks room (telemetry);
// false: a client that stalled long enough to fill 16 KB is disconnected.
static size_t tcpTxQueue(WiFiClient& client, const uint8_t* buffer, size_t size, bool drop_if_full) {
    if (!client || !client.connected() || !buffer || size == 0) return 0;
    tcpTxFlush(client);
    if (size > kTcpTxQueueBytes - g_tcpTxLen) {
        if (drop_if_full) return 0;
        client.stop();
        tcpTxReset();
        return 0;
    }
    size_t tail = (g_tcpTxHead + g_tcpTxLen) % kTcpTxQueueBytes;
    size_t first = std::min(size, kTcpTxQueueBytes - tail);
    std::memcpy(g_tcpTxQueue + tail, buffer, first);
    if (size > first) std::memcpy(g_tcpTxQueue, buffer + first, size - first);
    g_tcpTxLen += size;
    tcpTxFlush(client);
    return size;
}

static inline size_t sendTcpNonBlocking(
    WiFiClient& client,
    const uint8_t* buffer,
    size_t size,
    bool disconnect_on_wouldblock = false
) {
    if (!client || !client.connected() || !buffer || size == 0) return 0;
    if (&client == &g_tcpClient) {
        // Active session: queued delivery. "disconnect_on_wouldblock" now means "never drop: disconnect only if the
        // 16 KB queue overflows"; otherwise the message is dropped only when the queue has no room.
        return tcpTxQueue(client, buffer, size, !disconnect_on_wouldblock);
    }
    int fd = client.fd();
    if (fd < 0) {
        client.stop();
        return 0;
    }
    ssize_t sent = ::send(fd, buffer, size, MSG_DONTWAIT);
    if (sent >= 0) {
        return static_cast<size_t>(sent);
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
        if (disconnect_on_wouldblock) {
            client.stop();
        }
        return 0;
    }
    client.stop();
    return 0;
}

class NonBlockingTcpPrint : public Print {
public:
    explicit NonBlockingTcpPrint(WiFiClient& client, bool disconnect_on_full = true)
        : client_(client), disconnect_on_full_(disconnect_on_full) {}
    size_t write(uint8_t b) override {
        return write(&b, 1);
    }
    size_t write(const uint8_t* buffer, size_t size) override {
        if (&client_ == &g_tcpClient) {
            return tcpTxQueue(client_, buffer, size, false);   // command replies are never truncated
        }
        return sendTcpNonBlocking(client_, buffer, size, disconnect_on_full_);
    }
private:
    WiFiClient& client_;
    bool        disconnect_on_full_;
};

static bool writeUartAll(const uint8_t* buf, size_t len, uint32_t timeout_ms = 25) {
    if (len == 0) return true;
    // v2.9 Issue #9: Scale effective timeout with byte length (~10.48 B/ms at 115200 8E1 + 25 ms margin)
    // so 256-byte bridge chunks on a full 128 B FIFO never partially time out at 20 ms.
    uint32_t min_wire_ms    = static_cast<uint32_t>((len * 11u + 99u) / 100u) + 25u;
    uint32_t eff_timeout_ms = std::max(timeout_ms, min_wire_ms);
    if (!lockUart(pdMS_TO_TICKS(eff_timeout_ms))) {
        g_uartWriteTimeouts.fetch_add(1u);
        return false;
    }
    size_t sent = 0;
    uint32_t t0 = millis();
    while (sent < len) {
        int avail = Stm32Serial.availableForWrite();
        if (avail > 0) {
            size_t chunk = std::min(len - sent, static_cast<size_t>(avail));
            sent += Stm32Serial.write(buf + sent, chunk);
        } else {
            uint32_t now_w = millis();
            if ((now_w - t0) >= eff_timeout_ms) {
                g_uartWriteTimeouts.fetch_add(1u); // v2.8 Issue #20: Count partial/timeout UART writes
                unlockUart();
                return false;
            }
            if (g_stm32InDfuBaud) {
                delayMicroseconds(250);
            } else {
                vTaskDelay(1);
            }
        }
    }
    unlockUart();
    return true;
}

static bool writeDfuUartAll(const uint8_t* buf, size_t len, uint32_t timeout_ms = 250) {
    if (!buf || len == 0) return true;
    if (!lockUart(pdMS_TO_TICKS(timeout_ms))) {
        g_uartWriteTimeouts.fetch_add(1u);
        return false;
    }
    size_t sent = 0;
    uint32_t t0 = millis();
    while (sent < len) {
        int avail = Stm32Serial.availableForWrite();
        if (avail > 0) {
            size_t chunk = std::min(len - sent, static_cast<size_t>(avail));
            sent += Stm32Serial.write(buf + sent, chunk);
            t0 = millis();
        } else {
            if ((millis() - t0) >= timeout_ms) {
                g_uartWriteTimeouts.fetch_add(1u);
                unlockUart();
                return false;
            }
            delayMicroseconds(50);
        }
    }
    unlockUart();
    return true;
}

static bool saveCalibrationToNVS();
static bool saveWifiAndSecurityToNVS();

// v2.8 Issues #22 & #25: Mutex-protected NVS persistence + hardware RNG entropy + first-boot token persistence
static bool g_needEraseLegacyWifiNvs = false;

static void loadCalibrationFromNVS() {
    bool tcp_arm_nvs = false;
    bool need_persist_first_boot_token = false;
    bool v210_migrated = false;
    uint64_t hw_key = getDeviceHardwareKey();

    if (!lockPrefs()) return;
    if (g_prefs.begin("focstim_cal", true)) {
        float z    = g_prefs.isKey("zero_amps") ? g_prefs.getFloat("zero_amps", kDefaultBodyCurrentZeroAmps) : kDefaultBodyCurrentZeroAmps;
        float m    = g_prefs.isKey("max_amps")  ? g_prefs.getFloat("max_amps",  kDefaultBodyCurrentMaxAmps)  : kDefaultBodyCurrentMaxAmps;
        float c15  = g_prefs.isKey("iso_15hz")  ? g_prefs.getFloat("iso_15hz",  0.88f) : 0.88f;
        float c33  = g_prefs.isKey("iso_33hz")  ? g_prefs.getFloat("iso_33hz",  1.00f) : 1.00f;
        float c60  = g_prefs.isKey("iso_60hz")  ? g_prefs.getFloat("iso_60hz",  1.15f) : 1.15f;
        bool  ien  = g_prefs.isKey("iso_en")    ? g_prefs.getBool("iso_en",     true)  : true;
        float sgn  = g_prefs.isKey("steer_sgn") ? g_prefs.getFloat("steer_sgn", +1.0f) : +1.0f;
        String ssid     = g_prefs.isKey("wifi_ssid") ? g_prefs.getString("wifi_ssid", "") : String("");
        String pass_obf = g_prefs.isKey("pass_obf")  ? g_prefs.getString("pass_obf", "")  : String("");
        String tok_obf  = g_prefs.isKey("tok_obf")   ? g_prefs.getString("tok_obf", "")   : String("");
        bool   tok_prov = g_prefs.isKey("tok_prov")  ? g_prefs.getBool("tok_prov", false) : false;
        bool   tcp_mac  = g_prefs.isKey("tcp_mac")   ? g_prefs.getBool("tcp_mac", false)  : false;
        tcp_arm_nvs     = g_prefs.isKey("tcp_arm")   ? g_prefs.getBool("tcp_arm", false)  : false;
        v210_migrated   = g_prefs.isKey("v210_mig")  ? g_prefs.getBool("v210_mig", false) : false;
        g_prefs.end();

        g_gatekeeper.setCalibration(z, m, true);
        g_gatekeeper.setIsoSensationCalibration(c15, c33, c60, ien);
        g_synth.setSteerPolaritySign(sgn);
        g_netPolicy.require_tcp_session_mac = tcp_mac;
        if (ssid.length() > 0 && ssid.length() < sizeof(g_wifiSsid)) {
            std::strncpy(g_wifiSsid, ssid.c_str(), sizeof(g_wifiSsid) - 1);
        }
        if (pass_obf.length() > 0) {
            NetworkSecurityPolicy::xorDeobfuscateWithKey(pass_obf.c_str(), hw_key, g_wifiPassword, sizeof(g_wifiPassword));
        }
        char decoded_tok[40] = {0};
        // v2.10 Issue #12: Use restoreStoredToken when loading from NVS so existing v2.8 tokens are not dropped
        if (tok_obf.length() > 0 &&
            NetworkSecurityPolicy::xorDeobfuscateWithKey(tok_obf.c_str(), hw_key, decoded_tok, sizeof(decoded_tok)) &&
            g_netPolicy.restoreStoredToken(decoded_tok, tok_prov)) {
            need_persist_first_boot_token = false;
            // Persisted Wi-Fi arming policy only applies to a user-provisioned token
            g_netPolicy.tcp_arming_allowed = tcp_arm_nvs && g_netPolicy.token_provisioned_by_user;
        } else {
            need_persist_first_boot_token = true;
        }
    } else {
        need_persist_first_boot_token = true;
    }

    // v2.10 Issue #6: Run one-time migration unconditionally (even if focstim_cal did not exist yet)
    // and erase legacy plaintext credentials in both "focstim_s3" (v2.6) and "focstim_cal" (v2.7).
    if (!v210_migrated) {
        if (g_prefs.begin("focstim_s3", false)) {
            g_prefs.clear();
            g_prefs.end();
        }
        if (g_prefs.begin("focstim_cal", false)) {
            g_prefs.remove("wifi_pass");
            g_prefs.remove("password");
            g_prefs.remove("pass");
            g_prefs.remove("token");
            g_prefs.putBool("v210_mig", true);
            g_prefs.end();
        }
        g_needEraseLegacyWifiNvs = true;
    }
    unlockPrefs();

    if (need_persist_first_boot_token) {
#if HAS_BOOTLOADER_RANDOM
        bootloader_random_enable();
#endif
        uint64_t seed_hi = hw_key ^ (static_cast<uint64_t>(esp_random()) << 32) ^ static_cast<uint64_t>(esp_random());
        uint64_t seed_lo = static_cast<uint64_t>(esp_timer_get_time()) ^
                           (static_cast<uint64_t>(esp_random()) << 32) ^ static_cast<uint64_t>(esp_random());
#if HAS_BOOTLOADER_RANDOM
        bootloader_random_disable();
#endif
        g_netPolicy.generateRandomDeviceToken(seed_hi, seed_lo);
        saveWifiAndSecurityToNVS(); // Persist unique first-boot token immediately
        saveCalibrationToNVS();     // Persist default calibration keys so NVS blob lookups never log NOT_FOUND
    }
}

static bool saveCalibrationToNVS() {
    float zero_amps = 0.0f;
    float max_amps  = 0.0f;
    float iso_15hz  = 0.0f;
    float iso_33hz  = 0.0f;
    float iso_60hz  = 0.0f;
    bool  iso_en    = false;
    float steer_sgn = 1.0f;
    if (!lockState(pdMS_TO_TICKS(100))) return false;
    zero_amps = g_gatekeeper.getCalibratedZeroAmps();
    max_amps  = g_gatekeeper.getCalibratedMaxAmps();
    iso_15hz  = g_gatekeeper.getIsoComfort15Hz();
    iso_33hz  = g_gatekeeper.getIsoComfort33Hz();
    iso_60hz  = g_gatekeeper.getIsoComfort60Hz();
    iso_en    = g_gatekeeper.isIsoSensationEnabled();
    steer_sgn = g_synth.getSteerPolaritySign();
    unlockState();

    if (!lockPrefs()) return false;
    if (g_prefs.begin("focstim_cal", false)) {
        g_prefs.putFloat("zero_amps", zero_amps);
        g_prefs.putFloat("max_amps",  max_amps);
        g_prefs.putFloat("iso_15hz",  iso_15hz);
        g_prefs.putFloat("iso_33hz",  iso_33hz);
        g_prefs.putFloat("iso_60hz",  iso_60hz);
        g_prefs.putBool("iso_en",     iso_en);
        g_prefs.putFloat("steer_sgn", steer_sgn);
        g_prefs.end();
    }
    unlockPrefs();
    return true;
}

static bool saveWifiAndSecurityToNVS() {
    char ssid_snap[sizeof(g_wifiSsid)] = {0};
    char pass_snap[sizeof(g_wifiPassword)] = {0};
    char tok_snap[sizeof(g_netPolicy.pairing_token)] = {0};
    bool tok_prov = false;
    bool tcp_mac  = true;
    bool tcp_arm  = false;
    if (!lockState(pdMS_TO_TICKS(100))) return false;
    std::memcpy(ssid_snap, g_wifiSsid, sizeof(ssid_snap));
    ssid_snap[sizeof(ssid_snap) - 1] = '\0';
    std::memcpy(pass_snap, g_wifiPassword, sizeof(pass_snap));
    pass_snap[sizeof(pass_snap) - 1] = '\0';
    std::memcpy(tok_snap, g_netPolicy.pairing_token, sizeof(tok_snap));
    tok_snap[sizeof(tok_snap) - 1] = '\0';
    tok_prov = g_netPolicy.token_provisioned_by_user;
    tcp_mac  = g_netPolicy.require_tcp_session_mac;
    tcp_arm  = g_netPolicy.tcp_arming_allowed;
    unlockState();

    if (!lockPrefs()) return false;
    if (g_prefs.begin("focstim_cal", false)) {
        uint64_t hw_key = getDeviceHardwareKey();
        char pass_obf[140] = {0};
        char tok_obf[96]   = {0};
        NetworkSecurityPolicy::xorObfuscateWithKey(pass_snap, hw_key, pass_obf, sizeof(pass_obf));
        NetworkSecurityPolicy::xorObfuscateWithKey(tok_snap, hw_key, tok_obf, sizeof(tok_obf));
        g_prefs.putString("wifi_ssid", ssid_snap);
        g_prefs.putString("pass_obf",  pass_obf);
        g_prefs.putString("tok_obf",   tok_obf);
        g_prefs.putBool("tok_prov",    tok_prov);
        g_prefs.putBool("tcp_mac",     tcp_mac);
        g_prefs.putBool("tcp_arm",     tcp_arm);
        g_prefs.end();
    }
    unlockPrefs();
    return true;
}

// v2.8 Issue #23 & v4.3 Board Audit Issue #1:
// Protect I2C staging writes and command flag under g_ipIsrMux spinlock, and support both
// the native STM32 V4 I2C command map (FOC-Stim-master/src/esp32.h: 0x01..0x05) and legacy
// register-offset reads/writes (0x00, 0x04..0x07, 0x10, 0x20..0x3F, 0x40..0x7F).
#if defined(FOCSTIM_ENABLE_LEGACY_I2C_SLAVE)
static void onI2cReceive(int num_bytes) {
    if (num_bytes <= 0) return;
    uint8_t reg = static_cast<uint8_t>(Wire.read());
    g_i2cRegPointer = reg;
    num_bytes--;

    // Native STM32 ESP32::wifi_reconnect() calls i2cWriteBytes(0x05, nullptr, 0), sending only 1 byte (0x05)
    if (reg == FOCSTIM_ESP32_CMD_STM32_WIFI_RECONNECT) {
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        g_i2cPendingCmd = FOCSTIM_ESP32_CMD_WIFI_RECONNECT;
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
        while (num_bytes-- > 0) {
            (void)Wire.read();
        }
        return;
    }

    if (num_bytes <= 0) return;

    if (reg == FOCSTIM_ESP32_CMD_STM32_WIFI_SSID) {
        char local_buf[32];
        size_t count = 0;
        while (num_bytes > 0 && count < 32) {
            local_buf[count++] = static_cast<char>(Wire.read());
            num_bytes--;
        }
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        for (size_t i = 0; i < count; ++i) {
            g_i2cStageSsid[i] = local_buf[i];
        }
        g_i2cStageSsid[count] = '\0';
        g_i2cStageSsid[32]    = '\0';
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
    } else if (reg == FOCSTIM_ESP32_CMD_STM32_WIFI_PASSWORD) {
        char local_buf[64];
        size_t count = 0;
        while (num_bytes > 0 && count < 64) {
            local_buf[count++] = static_cast<char>(Wire.read());
            num_bytes--;
        }
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        for (size_t i = 0; i < count; ++i) {
            g_i2cStagePass[i] = local_buf[i];
        }
        g_i2cStagePass[count] = '\0';
        g_i2cStagePass[64]    = '\0';
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
    } else if (reg == FOCSTIM_ESP32_REG_CONTROL_CMD) {
        uint8_t cmd_byte = static_cast<uint8_t>(Wire.read());
        num_bytes--;
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        g_i2cPendingCmd = cmd_byte;
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
    } else if (reg >= FOCSTIM_ESP32_REG_WIFI_SSID &&
               reg < (FOCSTIM_ESP32_REG_WIFI_SSID + 32)) {
        size_t offset = reg - FOCSTIM_ESP32_REG_WIFI_SSID;
        char local_buf[32];
        size_t count = 0;
        while (num_bytes > 0 && (offset + count) < 32) {
            local_buf[count++] = static_cast<char>(Wire.read());
            num_bytes--;
        }
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        for (size_t i = 0; i < count; ++i) {
            g_i2cStageSsid[offset + i] = local_buf[i];
        }
        g_i2cStageSsid[32] = '\0';
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
    } else if (reg >= FOCSTIM_ESP32_REG_WIFI_PASSWORD &&
               reg < (FOCSTIM_ESP32_REG_WIFI_PASSWORD + 64)) {
        size_t offset = reg - FOCSTIM_ESP32_REG_WIFI_PASSWORD;
        char local_buf[64];
        size_t count = 0;
        while (num_bytes > 0 && (offset + count) < 64) {
            local_buf[count++] = static_cast<char>(Wire.read());
            num_bytes--;
        }
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        for (size_t i = 0; i < count; ++i) {
            g_i2cStagePass[offset + i] = local_buf[i];
        }
        g_i2cStagePass[64] = '\0';
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
    }
    while (num_bytes-- > 0) {
        (void)Wire.read();
    }
}

static void onI2cRequest() {
    uint8_t reg = g_i2cRegPointer;
    if (reg == FOCSTIM_ESP32_REG_FIRMWARE_VERSION) {
        Wire.write(kI2cProtocolVersion);
    } else if (reg == FOCSTIM_ESP32_CMD_STM32_FWVERSION) {
        // Return 3-byte firmware version {3, 2, 0} for STM32 ESP32_COMMAND_FWVERSION (0x01)
        const uint8_t fw_ver[3] = {3, 2, 0};
        Wire.write(fw_ver, sizeof(fw_ver));
    } else if (reg == FOCSTIM_ESP32_CMD_STM32_IP) {
        // Native STM32 ESP32::ip() reads 4 bytes at subAddress 0x02 (ESP32_COMMAND_IP)
        uint8_t ip_copy[4];
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        std::memcpy(ip_copy, g_cachedLocalIp, 4);
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
        Wire.write(ip_copy, 4);
    } else if (reg >= FOCSTIM_ESP32_REG_LOCAL_IP && reg < (FOCSTIM_ESP32_REG_LOCAL_IP + 4)) {
        uint8_t ip_copy[4];
        portENTER_CRITICAL_ISR(&g_ipIsrMux);
        std::memcpy(ip_copy, g_cachedLocalIp, 4);
        portEXIT_CRITICAL_ISR(&g_ipIsrMux);
        size_t start_idx = reg - FOCSTIM_ESP32_REG_LOCAL_IP;
        Wire.write(ip_copy + start_idx, 4 - start_idx);
    } else {
        Wire.write(0x00);
    }
}
#endif // defined(FOCSTIM_ENABLE_LEGACY_I2C_SLAVE)

// V4.3 Protection #4: Second-processor hardware kill via GPIO36 (STM32 NRST).
// Keeps GPIO35 (STM32 BOOT0) as high-Z INPUT (pulled low by R28 on PCB so STM32 boots to flash),
// and pulses GPIO36 (NRST) open-drain LOW for 5 ms so a hung STM32 resets immediately and floats
// PC6-PC9 (DRV8231A internal 100 kOhm pull-downs coast all four bridges) and PB10 (BOOST_EN -> off).
static void pulseStm32HardwareReset(bool log_as_safety_kill = true) {
    // V4.3 Schematic Audit: Actively discharge C35 (100 nF on BOOT0, RC = 10 ms via R28 = 100k)
    // before pulsing NRST LOW so STM32 guaranteed-samples PB8-BOOT0 = 0 and boots to user flash.
    digitalWrite(kPinStm32Boot0, LOW);
    pinMode(kPinStm32Boot0, OUTPUT);
    delay(5);

    digitalWrite(kPinStm32Nrst, LOW);
    pinMode(kPinStm32Nrst, OUTPUT_OPEN_DRAIN);
    delay(5);
    pinMode(kPinStm32Nrst, INPUT);
    delay(25); // C26 (100 nF) x R_PU (50 kOhm max) = 5 ms tau -> >99% HIGH before releasing BOOT0
    pinMode(kPinStm32Boot0, INPUT);

    if (log_as_safety_kill) {
        g_pendingNrstKillLog.store(true);
    }
}

// V4.3 Hardware Bootloader Entry (works on a brand-new blank STM32G473RCT6 or running MCU):
//   1. Switch Stm32Serial to 115200 8E1 FIRST (before resetting STM32) so GPIO34 (PA3 / USART2_RX) is
//      100% idle HIGH and never glitches the STM32 ROM bootloader's one-shot 0x7F auto-baud detector.
//   2. Drive GPIO35 (BOOT0) OUTPUT HIGH for 20 ms to fully charge C35 (100 nF) to 3.3 V, and keep BOOT0
//      driven HIGH for the entire duration of DFU mode.
//   3. Drive GPIO36 (NRST) OUTPUT LOW for 20 ms to discharge C26 (100 nF) and reset the STM32.
//   4. Release GPIO36 (NRST) to INPUT and wait 50 ms so NRST rises cleanly above V_IH while PB8-BOOT0 is HIGH,
//      then drain any reset transient byte from Stm32Serial RX.
static bool enterStm32HardwareBootloader() {
    if (!lockUart(pdMS_TO_TICKS(1000))) {
        return false;
    }
    Stm32Serial.flush();
    Stm32Serial.updateBaudRate(kStm32DfuUartBaud);
    while (Stm32Serial.available() > 0) {
        (void)Stm32Serial.read();
    }
    g_stm32InDfuBaud           = true;
    g_stm32BootloaderPreSynced = false;
    g_stm32LastProbeByte       = -1;
    g_stm32DfuSynced           = false;
    g_stm32DfuRxBytes          = 0;

    // Drive GPIO35 (BOOT0) HIGH and hold it HIGH throughout DFU mode so C35 (100 nF) stays at 3.3 V
    pinMode(kPinStm32Boot0, OUTPUT);
    digitalWrite(kPinStm32Boot0, HIGH);
    delay(15);

    // Try up to 2 fast NRST pulses + AN3155 0x7F auto-baud sync (~60 ms / 130 ms after NRST release,
    // total < 340 ms so even direct stm32loader auto-DFU completes within stm32loader's 500 ms first-try timeout).
    static constexpr uint32_t kPostResetDelaysMs[2] = {60u, 130u};
    for (int attempt = 0; attempt < 2; ++attempt) {
        digitalWrite(kPinStm32Nrst, LOW);
        pinMode(kPinStm32Nrst, OUTPUT_OPEN_DRAIN);
        delay(15);
        pinMode(kPinStm32Nrst, INPUT);
        delay(kPostResetDelaysMs[attempt]); // 60 ms / 130 ms >> 6 ms V_IH rise of C26 x internal 40k R_PU

        while (Stm32Serial.available() > 0) {
            (void)Stm32Serial.read();
        }
        const uint8_t sync_byte = 0x7Fu;
        Stm32Serial.write(&sync_byte, 1);
        Stm32Serial.flush();

        uint32_t t0 = millis();
        while ((millis() - t0) < 75u) {
            if (Stm32Serial.available() > 0) {
                int rx_b = Stm32Serial.read();
                g_stm32LastProbeByte = rx_b;
                if (rx_b == 0x79 || rx_b == 0x1F) {
                    // Drain any trailing byte and mark STM32 USART2 bootloader locked & ready for commands
                    while (Stm32Serial.available() > 0) {
                        (void)Stm32Serial.read();
                    }
                    g_stm32BootloaderPreSynced = true;
                    unlockUart();
                    return true;
                }
            }
            delay(1);
        }
    }
    unlockUart();
    return false;
}

static void setOnboardRgbLed(uint8_t r, uint8_t g, uint8_t b) {
    // V4.3 Schematic Audit Fix: NEVER call neopixelWrite(RGB_BUILTIN, ...) because board=esp32-s3-devkitc-1
    // maps RGB_BUILTIN to GPIO38 (which is I2C SCL on the FOC-Stim V4.3 Main PCB!) or GPIO48 (NC).
    // Instead, drive the actual V4.3 onboard red status LED on GPIO11 (net ESP32Debug -> R26 1k -> LED2).
    bool led_on = g_latestTargets.armed || ((static_cast<uint32_t>(r) + static_cast<uint32_t>(g) + static_cast<uint32_t>(b)) > 48u);
    digitalWrite(kPinEsp32DebugLed, led_on ? HIGH : LOW);
}

static void connectWiFiIfConfigured() {
    WiFi.persistent(false); // v2.8 Issue #25: Never store plaintext Wi-Fi credentials in default NVS
    if (g_needEraseLegacyWifiNvs) {
        g_needEraseLegacyWifiNvs = false;
        WiFi.mode(WIFI_STA);
#if HAS_ESP_WIFI_H
        (void)esp_wifi_restore();
#endif
        WiFi.disconnect(true, true);
    }
    char ssid_snap[sizeof(g_wifiSsid)] = {0};
    char pass_snap[sizeof(g_wifiPassword)] = {0};
    if (!lockState(pdMS_TO_TICKS(100))) return;
    std::memcpy(ssid_snap, g_wifiSsid, sizeof(ssid_snap));
    ssid_snap[sizeof(ssid_snap) - 1] = '\0';
    std::memcpy(pass_snap, g_wifiPassword, sizeof(pass_snap));
    pass_snap[sizeof(pass_snap) - 1] = '\0';
    unlockState();
    if (ssid_snap[0] == '\0') return;
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.begin(ssid_snap, pass_snap);
#if HAS_ESP_WIFI_H
    (void)esp_wifi_set_ps(WIFI_PS_NONE);
#endif
    if (!g_tcpServerStarted) {
        g_tcpServer.begin();
        g_tcpServer.setNoDelay(true);
        g_tcpServerStarted = true;
    }
    Serial.printf("[WIFI] Connecting to SSID '%s'...\r\n", ssid_snap);
}

// v4: Slow configuration work (NVS flash writes, first Wi-Fi stack start) runs on a low-priority worker task on
// core 0 instead of inside loop(). loop() is the only drain of the USB CDC RX queue; while the host streams 40 Hz
// macro frames (~350 B each) a stall of more than ~0.3 s overflowed the RX buffer and the chopped/merged lines were
// rejected as "unknown_or_malformed_command" (seen when toggling Wi-Fi arming or joining a Wi-Fi network).
static constexpr uint32_t CFG_WORK_SAVE_SECURITY = 1u << 0;
static constexpr uint32_t CFG_WORK_SAVE_CAL      = 1u << 1;
static constexpr uint32_t CFG_WORK_WIFI_CONNECT  = 1u << 2;
static TaskHandle_t          g_cfgWorkerHandle = nullptr;
static std::atomic<uint32_t> g_cfgWorkFlags{0};

static void runCfgWork(uint32_t flags) {
    uint32_t retry_flags = 0u;
    if ((flags & CFG_WORK_SAVE_SECURITY) && !saveWifiAndSecurityToNVS()) {
        retry_flags |= CFG_WORK_SAVE_SECURITY;
    }
    if ((flags & CFG_WORK_SAVE_CAL) && !saveCalibrationToNVS()) {
        retry_flags |= CFG_WORK_SAVE_CAL;
    }
    if (flags & CFG_WORK_WIFI_CONNECT) {
        // g_tcpServer is also serviced by loop() under g_tcpMutex
        if (lockTcp(pdMS_TO_TICKS(500))) {
            connectWiFiIfConfigured();
            unlockTcp();
        } else {
            retry_flags |= CFG_WORK_WIFI_CONNECT;
        }
    }
    if (retry_flags != 0u && g_cfgWorkerHandle != nullptr) {
        g_cfgWorkFlags.fetch_or(retry_flags);
    }
}

static void requestCfgWork(uint32_t flags) {
    if (g_cfgWorkerHandle == nullptr) {
        runCfgWork(flags);   // before the worker exists (boot): run inline
        return;
    }
    g_cfgWorkFlags.fetch_or(flags);
    xTaskNotifyGive(g_cfgWorkerHandle);
}

static void cfgWorkerTask(void*) {
    for (;;) {
        (void)ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
        uint32_t flags = g_cfgWorkFlags.exchange(0u);
        if (flags != 0u) runCfgWork(flags);
    }
}

// Issue #10 & v2.8 Issue #15: Never call writeUartAll while holding g_stateMutex, and clear stale
// urgent disarm/cut flags when entering streamer mode so a prior bridge-mode disarm cannot undo a later arm.
static void switchOperatingMode(EspOperatingMode new_mode, const char* reason) {
    PendingUartTxQueue tx_q;
    bool changed = false;
    if (lockState()) {
        EspOperatingMode old_mode = g_operatingMode;
        if (old_mode != new_mode) {
            changed = true;
            if (old_mode == OPERATING_MULTI_OSC_STREAMER) {
                g_playSync.onLeaveStreamerMode(
                    g_rpcRequestId, g_gatekeeper, g_macroState, g_stats,
                    [&](const uint8_t* buf, size_t len) -> bool {
                        tx_q.push(buf, len);
                        return true;
                    }
                );
                g_synth.resetSlewState();
            }
            g_operatingMode = new_mode;
            if (new_mode == OPERATING_MULTI_OSC_STREAMER) {
                g_urgentDisarmRequested.store(false);
                g_urgentZeroPowerRequested.store(false);
                g_urgentCutPending.store(false);
                g_gatekeeper.onModeChangedToStreamer();
                g_synth.resetSlewState();
                g_playSync.onEnterStreamerMode(
                    g_rpcRequestId, g_stats,
                    [&](const uint8_t* buf, size_t len) -> bool {
                        tx_q.push(buf, len);
                        return true;
                    }
                );
            }
        }
        unlockState();
    }
    if (changed) {
        if (new_mode == OPERATING_MULTI_OSC_STREAMER && g_stm32InDfuBaud) {
            // Leaving DFU 115200 baud back to runtime 921600 streamer: reset STM32 into flash application first
            pulseStm32HardwareReset(false);
            if (lockUart(pdMS_TO_TICKS(50))) {
                Stm32Serial.flush();
                Stm32Serial.updateBaudRate(kStm32UartBaud);
                while (Stm32Serial.available() > 0) {
                    (void)Stm32Serial.read();
                }
                g_stm32InDfuBaud           = false;
                g_stm32BootloaderPreSynced = false;
                g_stm32LastProbeByte       = -1;
                g_stm32DfuSynced           = false;
                g_stm32DfuRxBytes          = 0;
                unlockUart();
            }
            kickUsbCdcTx();
            delay(20);
        }
        tx_q.flushAll([](const uint8_t* buf, size_t len) {
            return writeUartAll(buf, len, 25);
        });
        (void)reason;
    }
}

static void pollStm32UartRx() {
    // v2.8 Issue #17 & v2.9 Issue #7: Drain up to 512 B per tick into a persistent staging buffer
    // so bytes are NEVER dropped if lockState(20) is temporarily busy; retry decoding next tick!
    static uint8_t s_rxStageBuf[512];
    static size_t  s_rxStageLen = 0;

    if (s_rxStageLen < sizeof(s_rxStageBuf) && lockUart(pdMS_TO_TICKS(5))) {
        while (Stm32Serial.available() > 0 && s_rxStageLen < sizeof(s_rxStageBuf)) {
            s_rxStageBuf[s_rxStageLen++] = static_cast<uint8_t>(Stm32Serial.read());
        }
        unlockUart();
    }
    if (s_rxStageLen == 0) return;

    uint32_t now_ms = millis();
    bool log_caps = false;
    BenchTelemetryStats caps_snap{};

    if (!lockState(pdMS_TO_TICKS(20))) return;
    for (size_t i = 0; i < s_rxStageLen; ++i) {
        uint8_t b = s_rxStageBuf[i];
        int res = g_stm32RxDecoder.feedByte(b);
        if (res == 1) {
            FocstimNanopbDecoder::DecodedRpcFrame dec{};
            if (FocstimNanopbDecoder::decodeRpcPayload(
                    g_stm32RxDecoder.payload(), g_stm32RxDecoder.payloadLength(), dec)) {
                if (dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageRequest && g_loopbackBenchMode) {
                    g_stats.rx_loopback_ok++;
                } else {
                    bool had_caps = g_stats.stm32_caps_received;
                    processDecodedStm32Frame(dec, g_stats, now_ms);
                    if (dec.which_payload == FocstimNanopbDecoder::kNotifDebugTeleplot && dec.notif_teleplot_sub == 1u) {
                        stm32LogAppendChunk(dec.notif_teleplot_id, dec.notif_teleplot_flags);
                    }
                    if (g_stats.physical_event_pending) {
                        g_stats.physical_event_pending = false;
                        // v2.8 Issue #7: Confirm AND arm standalone session when physical button is pressed
                        if (g_gatekeeper.confirmStandalonePhysicalButtonPress(g_stats.stm32_button_ts_ms, now_ms)) {
                            g_macroState.synth_source_mode = SYNTH_SOURCE_STANDALONE_INTERNAL;
                            g_macroState.armed             = g_gatekeeper.isArmed();
                            if (g_macroState.armed) {
                                g_macroState.event_flags |= FLAG_ARMED;
                                g_macroState.event_flags &= ~FLAG_DISARM_CLEAN;
                            }
                        }
                    }
                    if (g_stats.stm32_caps_received) {
                        g_gatekeeper.setStm32CapabilitiesVerified(true, g_stats.stm32_cap_multi_osc);
                    }
                    if (!had_caps && g_stats.stm32_caps_received &&
                        dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageResponse &&
                        dec.which_payload == FocstimNanopbEncoder::kFieldRequestCapabilitiesGet &&
                        dec.error_code == STM32_ERR_NONE) {
                        log_caps  = true;
                        caps_snap = g_stats;
                    }
                }
            }
        } else if (res == -1) {
            g_stats.rx_crc_errors++;
        }
    }
    s_rxStageLen = 0;
    unlockState();

    // v2.10 Audit #7: Defer [STM32-CAPS] Serial logging to Core 0 loop() so Core 1 never touches HWCDC Serial
    (void)caps_snap;
    if (log_caps) {
        g_pendingCapsLog.store(true);
    }
}

// ============================================================================
// REAL-TIME 100 Hz STREAMER TASK (CORE 1 — v3.1 Custom-Only Binary Fast-Path Architecture)
// ============================================================================
static void s3RealtimeStreamTask(void* /*param*/) {
    uint64_t next_deadline_us = esp_timer_get_time() + kStreamPeriodUs;
    uint64_t last_tick_us     = esp_timer_get_time();
    uint32_t sub_frame_cursor = 0;

    for (;;) {
        uint64_t now_us = esp_timer_get_time();
        bool woken_by_notify = false;
        if (now_us < next_deadline_us) {
            // Issue #1: Round wait UP to ceiling ms so FreeRTOS never wakes early in busy spin
            uint64_t rem_us  = next_deadline_us - now_us;
            uint32_t wait_ms = static_cast<uint32_t>((rem_us + 999ULL) / 1000ULL);
            if (wait_ms < 1u) wait_ms = 1u;
            uint32_t notified = ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait_ms));
            woken_by_notify = (notified > 0);
        } else {
            woken_by_notify = (ulTaskNotifyTake(pdTRUE, 0) > 0);
        }

        if (g_operatingMode != OPERATING_MULTI_OSC_STREAMER) {
            vTaskDelay(pdMS_TO_TICKS(20));
            next_deadline_us = esp_timer_get_time() + kStreamPeriodUs;
            last_tick_us     = esp_timer_get_time();
            continue;
        }

        now_us = esp_timer_get_time();
        bool urgent_disarm     = g_urgentDisarmRequested.exchange(false);
        bool urgent_zero_power = g_urgentZeroPowerRequested.exchange(false);
        bool urgent_cut        = g_urgentCutPending.exchange(false) || urgent_zero_power;

        // Issue #1 & Issue #6: If woken early by a notification (cut/disarm), ONLY transmit
        // the compact 51-byte cut frame (and stop if disarmed) without running a 25 Hz synthesis tick!
        if ((woken_by_notify || urgent_disarm || urgent_cut) && now_us < next_deadline_us) {
            uint32_t now_ms = static_cast<uint32_t>(now_us / 1000ULL);
            PendingUartTxQueue urgent_tx;
            if (lockState(pdMS_TO_TICKS(15))) {
                if (urgent_disarm) {
                    g_macroState.armed        = false;
                    g_macroState.event_flags &= ~FLAG_ARMED;
                    g_macroState.event_flags |= FLAG_DISARM_CLEAN;
                    g_gatekeeper.disarmClean();
                    g_synth.resetSlewState();
                    g_armedByTcp = false;
                } else if (urgent_zero_power) {
                    // v2.9 Issue #17: Apply target_power_0_200 = 0.0f before stepping gatekeeper for cut frame
                    g_macroState.target_power_0_200 = 0.0f;
                    if (g_gatekeeper.isArmed()) {
                        g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms);
                    }
                }
                bool fast_cut = false;
                g_gatekeeper.stepGatekeeper(
                    now_ms, 0.0f,
                    g_latestTargets.master_body_current_amps,
                    g_latestTargets.hard_ceiling_amps,
                    g_latestTargets.armed,
                    &fast_cut
                );
                g_latestTargets.fast_cut_active  = true;
                g_latestTargets.ramp_interval_ms = kFastCutIntervalMs;
                if (g_latestTargets.engine2) {
                    // Engine-2 frames carry absolute per-voice currents computed at the last synthesis tick. Scale
                    // them by the level reduction the gatekeeper just applied so this cut frame really cuts (never up).
                    // Force k_cut = 0 whenever disarmed, power <= 0.01, or ref <= 1e-3 (e.g. active calibration test
                    // tone where e2_ref_power_0_200 == 0) so urgent cut never leaves test-tone current active.
                    const float ref = g_latestTargets.e2_ref_power_0_200;
                    const float now_p = g_gatekeeper.getLivePower0_200();
                    const float k_cut = (!g_latestTargets.armed || !std::isfinite(now_p) || now_p <= 0.01f || ref <= 1e-3f)
                                            ? 0.0f
                                            : std::clamp(now_p / ref, 0.0f, 1.0f);
                    for (int v = 0; v < 3; ++v) g_latestTargets.voices[v].amplitude_amps *= k_cut;
                    g_latestTargets.e2_ref_power_0_200 = (k_cut <= 0.0f) ? 0.0f : std::min(ref, std::max(0.0f, now_p));
                    if (k_cut <= 0.0f) {
                        // Zero v2_test_amps_ alongside the 0 mA cut frame so the next 10 ms tick ramps the
                        // calibration test tone smoothly back up from 0 mA (+25 mA/s) instead of snapping.
                        g_synth.resetV2TestToneRamp();
                    }
                }

                uint8_t hdlc_buf[kSafeHdlcBufBytes];
                static_assert(sizeof(hdlc_buf) >= 2u + 2u * (sizeof(MultiOscBinaryStatePacket) + 2u),
                              "urgent-cut hdlc_buf too small for worst-case byte-stuffed MultiOscBinaryStatePacket");
                size_t cut_len = buildBinaryMultiOscTickHdlcFrame(
                    g_rpcRequestId++, g_latestTargets, hdlc_buf, sizeof(hdlc_buf), true
                );
                if (cut_len > 0) urgent_tx.push(hdlc_buf, cut_len);

                if (!g_latestTargets.armed) {
                    uint8_t pb_buf[32];
                    uint32_t stop_req_id = g_rpcRequestId++;
                    size_t pb_stop = FocstimNanopbEncoder::encodeRequestSignalStop(stop_req_id, pb_buf, sizeof(pb_buf));
                    size_t h_stop  = HdlcX25Codec::encodeFrame(pb_buf, pb_stop, hdlc_buf, sizeof(hdlc_buf));
                    if (h_stop > 0) urgent_tx.push(hdlc_buf, h_stop);
                    if ((g_playSync.prev_armed_sent || g_stats.stm32_playing) && g_stats.last_any_stm32_rx_ms > 0 && now_ms > 0) {
                        g_stats.pending_stop_req_id = stop_req_id;
                        g_stats.stop_sent_ms        = now_ms;
                        g_stats.awaiting_stop_ack   = true;
                    }
                    // v2.10 Issue #8: Clear start_ack_received and pending_start_req_id on early-wake urgent disarm
                    g_stats.stm32_playing              = false;
                    g_stats.start_ack_received         = false;
                    g_stats.pending_start_req_id       = 0;
                    g_playSync.prev_armed_sent          = false;
                    g_playSync.seen_playing_since_start = false;
                }
                unlockState();
            } else {
                // v2.8 Issue #11 & v2.10 Issue #7: Restore urgent flags and re-notify self so we retry in 1 ms (not 40 ms)!
                if (urgent_disarm)     g_urgentDisarmRequested.store(true);
                if (urgent_zero_power) g_urgentZeroPowerRequested.store(true);
                if (urgent_cut)        g_urgentCutPending.store(true);
                xTaskNotifyGive(xTaskGetCurrentTaskHandle());
                vTaskDelay(1);
                continue;
            }
            urgent_tx.flushAll([](const uint8_t* buf, size_t len) {
                if (g_operatingMode != OPERATING_MULTI_OSC_STREAMER) return false;
                return writeUartAll(buf, len, 15);
            });
            continue;
        }

        // Wait until next_deadline_us is reached before running full 100 Hz synthesis
        now_us = esp_timer_get_time();
        if (now_us < next_deadline_us) {
            if (urgent_disarm)     g_urgentDisarmRequested.store(true);
            if (urgent_zero_power) g_urgentZeroPowerRequested.store(true);
            if (urgent_cut)        g_urgentCutPending.store(true);
            continue;
        }

        // v3.1: Advance deadline drift-free by +10000 us (100.0 Hz; resync only if > 20 ms behind)
        next_deadline_us += kStreamPeriodUs;
        if (now_us > next_deadline_us + (2ULL * kStreamPeriodUs)) {
            next_deadline_us = now_us + kStreamPeriodUs;
        }

        uint32_t dt_us = static_cast<uint32_t>(now_us - last_tick_us);
        last_tick_us   = now_us;
        uint32_t now_ms = static_cast<uint32_t>(now_us / 1000ULL);

        // Item 17: Poll STM32 UART RX BEFORE acquiring lockState and stepping g_playSync so any Stop ACK
        // or heartbeat that arrived during the 10 ms sleep is processed before the 200 ms / 600 ms kill checks.
        pollStm32UartRx();

        // Issue #11: Never send zeroed frequencies if lockState fails; restore urgent flags and retry
        if (!lockState(pdMS_TO_TICKS(15))) {
            if (urgent_disarm)     g_urgentDisarmRequested.store(true);
            if (urgent_zero_power) g_urgentZeroPowerRequested.store(true);
            if (urgent_cut)        g_urgentCutPending.store(true);
            if (urgent_disarm || urgent_zero_power || urgent_cut) {
                xTaskNotifyGive(xTaskGetCurrentTaskHandle());
                vTaskDelay(1);
            }
            continue;
        }

        if (urgent_disarm) {
            g_macroState.armed        = false;
            g_macroState.event_flags &= ~FLAG_ARMED;
            g_macroState.event_flags |= FLAG_DISARM_CLEAN;
            g_gatekeeper.disarmClean();
            g_synth.resetSlewState();
            g_armedByTcp = false;
        } else if (urgent_zero_power) {
            g_macroState.target_power_0_200 = 0.0f;
            if (g_gatekeeper.isArmed()) {
                g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms);
            }
        }

        HypnoMacroStateFrame local_macro = g_macroState;
        if (g_simulateWatchdogDrop) {
            if ((now_ms - g_watchdogDropStartMs) > 1800) {
                g_simulateWatchdogDrop = false;
            }
        } else if (local_macro.synth_source_mode == SYNTH_SOURCE_STANDALONE_INTERNAL) {
            if (local_macro.armed && !g_gatekeeper.isArmed()) {
                local_macro.armed         = false;
                g_macroState.armed        = false;
                g_macroState.event_flags &= ~FLAG_ARMED;
            }
            if (local_macro.armed) {
                g_gatekeeper.onPairedMacroFrameReceived(local_macro, now_ms);
            }
        }

        // v2.8 Issue #6: Check if STM32 stopped emitting play-state / signal stats for > 3000 ms while armed
        if (g_stats.stm32_playing && g_stats.last_signal_stats_rx_ms > 0 &&
            static_cast<int32_t>(now_ms - g_stats.last_signal_stats_rx_ms) > static_cast<int32_t>(kStm32PlayStateTimeoutMs)) {
            g_stats.stm32_playing = false;
        }

        g_synth.stepImpedanceGuard(local_macro, g_gatekeeper.isArmed(),
                                   g_stats.stm32_skin_res_ohm, g_stats.stm32_skin_react_ohm,
                                   g_stats.stm32_rms_amps, kStreamDtSec);
        ResolvedMultiOscTargets local_targets{};
        g_synth.synthesizeTargets(local_macro, g_gatekeeper, now_ms, local_targets);
        // v2.8 Issue #2: Clear g_macroState.armed whenever gatekeeper disarms or latches
        if (!g_gatekeeper.isArmed()) {
            g_macroState.armed        = false;
            g_macroState.event_flags &= ~FLAG_ARMED;
            g_armedByTcp              = false;
        }
        g_latestTargets = local_targets;

        uint8_t r = 0, g = 0, b = 0;
        computeOpticalOscilloscopeRgb(local_targets, r, g, b);
        g_stats.led_r             = r;
        g_stats.led_g             = g;
        g_stats.led_b             = b;
        g_stats.tx_write_timeouts = g_uartWriteTimeouts.load();
        if (dt_us < g_stats.min_tick_dt_us) g_stats.min_tick_dt_us = dt_us;
        if (dt_us > g_stats.max_tick_dt_us) g_stats.max_tick_dt_us = dt_us;
        if (dt_us > 1000u) {
            float inst_hz = 1000000.0f / static_cast<float>(dt_us);
            g_stats.measured_tick_rate_hz = 0.90f * g_stats.measured_tick_rate_hz + 0.10f * inst_hz;
        }

        // v2.8 Issue #18: Check if electrode weights changed without committing until all 3 voice frames succeed
        bool electrodes_changed = checkElectrodeWeightsChanged(local_targets, g_prevSentElectrodes);
        bool include_electrodes = electrodes_changed || ((sub_frame_cursor % 5u) == 0u);
        sub_frame_cursor++;

        PendingUartTxQueue sync_tx;
        g_playSync.step(
            now_ms, g_rpcRequestId, local_targets, g_gatekeeper, g_stats,
            [&](const uint8_t* buf, size_t len) -> bool {
                sync_tx.push(buf, len);
                return true;
            },
            &g_synth,
            &g_macroState
        );
        g_latestTargets.armed                    = local_targets.armed;
        g_latestTargets.master_body_current_amps = local_targets.master_body_current_amps;

        bool do_nrst_kill = g_stats.pending_nrst_kill_pulse;
        g_stats.pending_nrst_kill_pulse = false;
        uint32_t base_req_id = g_rpcRequestId++;
        unlockState();

        if (do_nrst_kill) {
            pulseStm32HardwareReset();
        }

        // Flush play-state start/stop/caps frames outside g_stateMutex (#10 & #16)
        sync_tx.flushAll([](const uint8_t* buf, size_t len) {
            if (g_operatingMode != OPERATING_MULTI_OSC_STREAMER) return false;
            return writeUartAll(buf, len, 15);
        });

        // v4 voice shape (doublet voices + per-pulse floor) -> STM32 MOSC_CMD_SET_VOICE_SHAPE on change / every 1 s
        {
            static uint32_t s_lastShapeMs   = 0;
            static uint32_t s_lastShapeSent = 0xFFFFFFFFu;
            const uint32_t cap_q = static_cast<uint32_t>(std::lround(std::max(0.0f, local_targets.hard_ceiling_amps) * 2000.0f));
            const uint32_t shape = static_cast<uint32_t>((local_targets.doublet_mask & 0x07u) |
                                                         (static_cast<uint32_t>(local_targets.pulse_floor_pct) << 8) |
                                                         (local_targets.engine2 ? (1u << 3) : 0u) | (cap_q << 16)) ^
                                   static_cast<uint32_t>(std::lround(local_targets.tau_s * 1e6f + local_targets.area_cm2 * 7.0f +
                                                                     local_targets.shannon_k * 1000.0f)) * 2654435761u;
            if (g_operatingMode == OPERATING_MULTI_OSC_STREAMER && !g_stm32InDfuBaud &&
                (shape != s_lastShapeSent || static_cast<uint32_t>(now_ms - s_lastShapeMs) >= 1000u)) {
                const uint32_t tau_code  = local_targets.engine2
                                               ? static_cast<uint32_t>(std::clamp(std::lround(local_targets.tau_s / 5e-6f), 20L, 200L)) : 0u;
                const uint32_t area_code = static_cast<uint32_t>(std::clamp(std::lround((local_targets.area_cm2 > 0.0f ? local_targets.area_cm2 : 10.0f) / 0.25f), 1L, 255L));
                const uint32_t k_code    = static_cast<uint32_t>(std::clamp(std::lround(((local_targets.shannon_k > 0.0f ? local_targets.shannon_k : 1.55f) - 0.90f) / 0.04f), 1L, 28L));
                const uint32_t req = static_cast<uint32_t>(std::min<uint8_t>(local_targets.pulse_floor_pct, 90u)) |
                                     (50u << 8) |   // doublet gap 5.0 ms (0.1 ms units)
                                     (tau_code << 16) | (area_code << 24);
                uint8_t pb_buf[16];
                uint8_t shape_hdlc[32];
                size_t pb_len = FocstimNanopbEncoder::encodeControlPacket(MOSC_CMD_SET_VOICE_SHAPE,
                                                                          static_cast<uint8_t>((local_targets.doublet_mask & 0x07u) | (k_code << 3)),
                                                                          req, pb_buf, sizeof(pb_buf));
                size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, shape_hdlc, sizeof(shape_hdlc));
                bool ok = (h_len > 0 && writeUartAll(shape_hdlc, h_len, 10));
                // engine 2 per-burst peak bound (user's power cap in body amps; 0 = engine 1)
                float cap_a = local_targets.engine2 ? std::max(0.0f, local_targets.hard_ceiling_amps) : 0.0f;
                uint32_t cap_bits = 0;
                std::memcpy(&cap_bits, &cap_a, sizeof(cap_bits));
                pb_len = FocstimNanopbEncoder::encodeControlPacket(MOSC_CMD_SET_LEVEL_CAP, 0, cap_bits, pb_buf, sizeof(pb_buf));
                h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, shape_hdlc, sizeof(shape_hdlc));
                ok = ok && (h_len > 0 && writeUartAll(shape_hdlc, h_len, 10));
                if (ok) {
                    s_lastShapeSent = shape;
                    s_lastShapeMs   = now_ms;
                }
            }
        }

        // v3: Stream 3P Clarke carrier ellipticity, handedness & site-specific pad areas -> MOSC_CMD_SET_FIELD_CONFIG
        {
            static uint32_t s_lastFieldMs   = 0;
            static uint64_t s_lastFieldKey  = 0xFFFFFFFFFFFFFFFFULL;
            const uint32_t e_pct = static_cast<uint32_t>(std::clamp(std::lround(local_targets.carrier_ellipticity * 100.0f), 0L, 100L));
            const uint8_t  p_u8  = static_cast<uint8_t>((e_pct & 0x7Fu) | (local_targets.carrier_hand_abc ? 0x80u : 0x00u));
            uint32_t area_req = 0u;
            for (int c = 0; c < 4; ++c) {
                const uint32_t qa = static_cast<uint32_t>(std::clamp(std::lround(local_targets.pad_area_cm2[c] / 0.25f), 1L, 255L));
                area_req |= (qa << (c * 8));
            }
            const uint64_t fkey = (static_cast<uint64_t>(p_u8) << 32) | static_cast<uint64_t>(area_req);
            if (g_operatingMode == OPERATING_MULTI_OSC_STREAMER && !g_stm32InDfuBaud &&
                (fkey != s_lastFieldKey || static_cast<uint32_t>(now_ms - s_lastFieldMs) >= 1000u)) {
                uint8_t pb_buf[16];
                uint8_t field_hdlc[32];
                size_t pb_len = FocstimNanopbEncoder::encodeControlPacket(MOSC_CMD_SET_FIELD_CONFIG, p_u8, area_req, pb_buf, sizeof(pb_buf));
                size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, field_hdlc, sizeof(field_hdlc));
                if (h_len > 0 && writeUartAll(field_hdlc, h_len, 10)) {
                    s_lastFieldKey = fkey;
                    s_lastFieldMs  = now_ms;
                }
            }
        }

        // v3.0 Single-Packet Full-State Streaming at 921600 8E1:
        // Transmit the entire Multi-Oscillator state (16 dynamic axes = 162 B / 1.76 ms when electrodes are static,
        // or all 28 axes = 272 B / 2.95 ms when electrodes change; or 51 B / 0.55 ms on fast_cut_active) in a SINGLE
        // atomic HDLC frame per 50 Hz tick!
        uint8_t hdlc_buf[512];
        size_t total_tick_bytes = 0;
        uint32_t frames_sent = 0;
        bool all_voice_frames_sent = false;

        if (g_operatingMode == OPERATING_MULTI_OSC_STREAMER &&
            (local_targets.fast_cut_active || (!g_urgentCutPending.load() && !g_urgentDisarmRequested.load()))) {
            (void)include_electrodes;
            size_t flen = buildBinaryMultiOscTickHdlcFrame(
                base_req_id, local_targets, hdlc_buf, sizeof(hdlc_buf), local_targets.fast_cut_active
            );
            if (flen > 0 && writeUartAll(hdlc_buf, flen, 15)) {
                total_tick_bytes += flen;
                frames_sent++;
                all_voice_frames_sent = !local_targets.fast_cut_active;
            }
        }

        if (lockState(pdMS_TO_TICKS(10))) {
            // v2.8 Issue #18: Commit electrode weights as sent ONLY when all 3 voice frames succeeded
            if (include_electrodes && all_voice_frames_sent) {
                commitElectrodeWeightsSent(local_targets, g_prevSentElectrodes);
            }
            g_stats.tx_frames         += frames_sent;
            g_stats.last_frame_bytes   = total_tick_bytes;
            g_stats.tx_write_timeouts  = g_uartWriteTimeouts.load();
            unlockState();
        }

        setOnboardRgbLed(r, g, b);
        pollStm32UartRx();
    }
}

static void formatStatusReply(char* out_buf, size_t max_len) {
    ResolvedMultiOscTargets t{};
    BenchTelemetryStats     snap{};
    EspOperatingMode        op_mode = OPERATING_BRIDGE_PASSTHROUGH;
    float cal_zero = 0.0f, cal_max = 0.0f, iso15 = 0.88f, iso33 = 1.0f, iso60 = 1.15f;
    float steer_sgn = +1.0f;
    bool  iso_en = true, latch_disarm = false, tcp_auth = false, tok_prov = false;
    bool  standalone_pend = false, standalone_conf = false;

    if (lockState()) {
        t                      = g_latestTargets;
        snap                   = g_stats;
        snap.tx_write_timeouts = g_uartWriteTimeouts.load();
        op_mode                = g_operatingMode;
        cal_zero               = g_gatekeeper.getCalibratedZeroAmps();
        cal_max                = g_gatekeeper.getCalibratedMaxAmps();
        iso15                  = g_gatekeeper.getIsoComfort15Hz();
        iso33                  = g_gatekeeper.getIsoComfort33Hz();
        iso60                  = g_gatekeeper.getIsoComfort60Hz();
        iso_en                 = g_gatekeeper.isIsoSensationEnabled();
        latch_disarm           = g_gatekeeper.isWatchdogLatchedDisarm();
        standalone_pend        = g_gatekeeper.isStandaloneConfirmationPending();
        standalone_conf        = g_gatekeeper.isStandalonePhysicallyConfirmed();
        steer_sgn              = g_synth.getSteerPolaritySign();
        tcp_auth               = g_netPolicy.tcp_authenticated;
        tok_prov               = g_netPolicy.token_provisioned_by_user;
        unlockState();
    }
    std::snprintf(
        out_buf,
        max_len,
        "{\"type\":\"telemetry\",\"fw\":\"%s\",\"op_mode\":\"%s\",\"synth_src\":%u,\"seq\":%lu,"
        "\"armed\":%s,\"latch\":%s,\"tcp_auth\":%s,\"tok_prov\":%s,\"sa_pend\":%s,\"sa_conf\":%s,"
        "\"stm32_caps_ok\":%s,\"stm32_play\":%s,\"stm32_mode\":%u,\"topo\":%u,\"spatial\":%u,\"climax\":%u,"
        "\"master_mA\":%.2f,\"ceil_mA\":%.2f,\"cal_zero_mA\":%.2f,\"cal_max_mA\":%.2f,"
        "\"iso\":[%.2f,%.2f,%.2f,%d],\"knob_pct\":%.1f,\"knob_lock\":%s,"
        "\"v0_Hz\":%.1f,\"v1_Hz\":%.1f,\"v2_Hz\":%.1f,"
        "\"v0_fc\":%.0f,\"v1_fc\":%.0f,\"v2_fc\":%.0f,"
        "\"v0_a\":%.2f,\"v1_a\":%.2f,\"v2_a\":%.2f,\"steer\":%.2f,\"steer_sgn\":%.0f,"
        "\"duty\":%.2f,\"rate_deliv\":%.2f,\"v_deliv\":[%.2f,%.2f,%.2f],"
        "\"rms_mA\":[%.1f,%.1f,%.1f,%.1f],\"skin_ohm\":[%.0f,%.0f,%.0f,%.0f],"
        "\"watts\":%.2f,\"skin_W\":%.2f,\"v_drive\":%.1f,\"xfmr_util\":%.2f,\"volt_util\":%.2f,"
        "\"temp_C\":%.1f,\"bat_soc\":%.1f,\"bat_V\":%.2f,\"wall\":%s,"
        "\"tx\":%lu,\"tx_to\":%lu,\"rx_ok\":%lu,\"rx_notif\":%lu,\"rpc_err\":%lu,\"nan_rej\":%lu,\"crc_err\":%lu,"
        "\"tick_hz\":%.2f,\"e2\":[%u,%.2f,%.2f,%u,%d],\"ip\":\"%s\"}\r\n",
        kFirmwareVersion,
        (op_mode == OPERATING_MULTI_OSC_STREAMER) ? "STREAMER" : "BRIDGE",
        static_cast<unsigned>(t.synth_source),
        static_cast<unsigned long>(t.seq_no),
        t.armed ? "true" : "false",
        latch_disarm ? "true" : "false",
        tcp_auth ? "true" : "false",
        tok_prov ? "true" : "false",
        standalone_pend ? "true" : "false",
        standalone_conf ? "true" : "false",
        (snap.stm32_caps_received && snap.stm32_cap_multi_osc) ? "true" : "false",
        snap.stm32_playing ? "true" : "false",
        static_cast<unsigned>(t.stm32_mode),
        static_cast<unsigned>(t.topology),
        static_cast<unsigned>(t.spatial_mode),
        static_cast<unsigned>(t.climax_stage),
        t.master_body_current_amps * 1000.0f,
        t.hard_ceiling_amps * 1000.0f,
        cal_zero * 1000.0f,
        cal_max * 1000.0f,
        iso15, iso33, iso60, iso_en ? 1 : 0,
        snap.stm32_knob_volume * 100.0f,
        snap.stm32_knob_locked ? "true" : "false",
        t.voices[0].pulse_freq_hz,
        t.voices[1].pulse_freq_hz,
        t.voices[2].pulse_freq_hz,
        t.voices[0].carrier_freq_hz,
        t.voices[1].carrier_freq_hz,
        t.voices[2].carrier_freq_hz,
        t.voices[0].amplitude_norm,
        t.voices[1].amplitude_norm,
        t.voices[2].amplitude_norm,
        t.steer_2nd_harm_ratio,
        steer_sgn,
        t.combined_duty_cycle,
        t.rate_delivery_ratio,
        t.voice_rate_delivery_ratio[0], t.voice_rate_delivery_ratio[1], t.voice_rate_delivery_ratio[2],
        snap.stm32_rms_amps[0] * 1000.0f, snap.stm32_rms_amps[1] * 1000.0f,
        snap.stm32_rms_amps[2] * 1000.0f, snap.stm32_rms_amps[3] * 1000.0f,
        snap.stm32_skin_res_ohm[0], snap.stm32_skin_res_ohm[1],
        snap.stm32_skin_res_ohm[2], snap.stm32_skin_res_ohm[3],
        snap.stm32_output_watts,
        snap.stm32_skin_watts,
        snap.stm32_v_drive,
        snap.stm32_transformer_util,
        snap.stm32_voltage_util,
        snap.stm32_temp_c,
        snap.stm32_battery_soc * 100.0f,
        snap.stm32_battery_v,
        snap.stm32_wall_power ? "true" : "false",
        static_cast<unsigned long>(snap.tx_frames),
        static_cast<unsigned long>(snap.tx_write_timeouts),
        static_cast<unsigned long>(snap.rx_responses_ok),
        static_cast<unsigned long>(snap.rx_notifications),
        static_cast<unsigned long>(snap.rx_rpc_errors),
        static_cast<unsigned long>(snap.rx_nan_rejected),
        static_cast<unsigned long>(snap.rx_crc_errors),
        snap.measured_tick_rate_hz,
        t.engine2 ? 2u : 1u, t.q_level_uc, t.q_cap_uc, t.breather_active ? 1u : 0u, static_cast<int>(t.contraction_k),
        WiFi.localIP().toString().c_str()
    );
    // v2.9 Issue #5: Check snprintf bounds and guarantee valid closing '}\r\n' termination
    if (max_len >= 4) {
        size_t len = std::strlen(out_buf);
        if (len + 1 >= max_len || len < 2 || out_buf[len - 1] != '\n') {
            out_buf[max_len - 4] = '}';
            out_buf[max_len - 3] = '\r';
            out_buf[max_len - 2] = '\n';
            out_buf[max_len - 1] = '\0';
        }
    }
}

static void handleSerialCommand(
    const String& raw,
    Print& reply_stream,
    CommandOrigin origin = CommandOrigin::USB_SERIAL,
    uint32_t client_ip = 0
) {
    String cmd_str = raw;
    cmd_str.trim();
    if (cmd_str.length() == 0) return;

    uint32_t now_ms = millis();

    // Issue #2 & v2.8 Issue #24: Parse once into canonical command structure and count NaN/Inf rejections
    ParsedCommand cmd{};
    uint32_t local_nan_rej = 0;
    bool parsed_ok = parseCanonicalCommand(cmd_str.c_str(), cmd, &local_nan_rej);

    // v2.9 Issues #2, #13, #17:
    // - Use cmd.wants_disarm so delta JSON frames without an "armed" key never trigger urgent disarm (#2).
    // - Only set urgent disarm BEFORE policy check on local USB (#13: TCP disarm requires authentication).
    // - Do NOT set g_urgentCutPending before applying `power 0` under lockState (#17: avoids 5 ms cut at old amplitude).
    const bool is_unconditional_disarm = parsed_ok && (cmd.type == CanonicalCmdType::CMD_DISARM);
    const bool is_frame_disarm_intent  = parsed_ok && cmd.wants_disarm &&
                                         (cmd.type == CanonicalCmdType::CMD_MACRO ||
                                          cmd.type == CanonicalCmdType::CMD_VOICES ||
                                          cmd.type == CanonicalCmdType::CMD_STANDALONE);
    const bool is_zero_power_cut       = parsed_ok && (cmd.type == CanonicalCmdType::CMD_POWER && cmd.float_arg1 <= 0.01f);

    if (origin == CommandOrigin::USB_SERIAL && (is_unconditional_disarm || is_frame_disarm_intent)) {
        g_urgentDisarmRequested.store(true);
        if (g_rtTaskHandle != nullptr) {
            xTaskNotifyGive(g_rtTaskHandle);
        }
    }

    if (!parsed_ok) {
        if (local_nan_rej > 0 && lockState(pdMS_TO_TICKS(20))) {
            g_stats.rx_nan_rejected += local_nan_rej;
            unlockState();
        }
        char kw[20] = {0};
        {
            const char* c = cmd_str.c_str();
            size_t k = 0;
            while (*c != '\0' && *c != ' ' && *c != '\t' && *c != ',' && k + 1 < sizeof(kw)) {
                char ch = *c++;
                kw[k++] = (ch == '"' || ch == '\\' || ch < 0x20 || ch >= 0x7F) ? '?' : ch;
            }
        }
        reply_stream.printf("{\"type\":\"error\",\"msg\":\"unknown_or_malformed_command\",\"cmd\":\"%s\",\"len\":%u}\r\n",
                            kw, static_cast<unsigned>(cmd_str.length()));
        return;
    }

    bool permitted = false;
    bool rate_limited = false;
    bool tcp_now_auth = false;
    if (lockState(pdMS_TO_TICKS(100))) {
        // v2.8 Issue #2: Use g_gatekeeper.isArmed() ONLY (never stale g_macroState.armed)
        bool currently_armed = g_gatekeeper.isArmed();
        rate_limited = (origin == CommandOrigin::TCP_NETWORK) && g_netPolicy.isRateLimited(now_ms, client_ip);
        permitted    = g_netPolicy.isParsedCommandPermitted(origin, cmd, currently_armed, now_ms, client_ip);
        tcp_now_auth = g_netPolicy.tcp_authenticated;
        unlockState();
    } else if ((origin == CommandOrigin::USB_SERIAL || g_tcpWasAuthenticated) &&
               (is_unconditional_disarm || is_frame_disarm_intent || is_zero_power_cut)) {
        // v2.8 Issue #11 & v2.9 Issue #17: Lock-free fallback on lock timeout for authorized origins
        if (is_zero_power_cut) {
            g_urgentZeroPowerRequested.store(true);
            g_urgentCutPending.store(true);
        } else {
            g_urgentDisarmRequested.store(true);
        }
        if (g_rtTaskHandle != nullptr) {
            xTaskNotifyGive(g_rtTaskHandle);
        }
        reply_stream.println("{\"type\":\"ack\",\"armed\":false,\"urgent_atomic\":true}");
        return;
    } else {
        reply_stream.println("{\"type\":\"error\",\"msg\":\"state_lock_busy\"}");
        return;
    }

    if (origin == CommandOrigin::TCP_NETWORK && tcp_now_auth && permitted) {
        g_tcpWasAuthenticated = true;
        if (is_unconditional_disarm || is_frame_disarm_intent) {
            g_urgentDisarmRequested.store(true);
            if (g_rtTaskHandle != nullptr) xTaskNotifyGive(g_rtTaskHandle);
        }
    }

    if (!permitted) {
        if (rate_limited) {
            reply_stream.println("{\"type\":\"error\",\"msg\":\"auth_rate_limited\"}");
        } else {
            reply_stream.println("{\"type\":\"error\",\"msg\":\"unauthorized_or_policy_denied\"}");
        }
        return;
    }

    switch (cmd.type) {
        case CanonicalCmdType::CMD_GETCHALLENGE: {
            char chal[36] = {0};
            if (lockState(pdMS_TO_TICKS(50))) {
                uint64_t seed_hi = esp_timer_get_time() ^ (static_cast<uint64_t>(esp_random()) << 32) ^ static_cast<uint64_t>(esp_random());
                uint64_t seed_lo = (static_cast<uint64_t>(esp_random()) << 32) ^ static_cast<uint64_t>(esp_random());
                std::strncpy(chal, g_netPolicy.issueChallenge(seed_hi, seed_lo), sizeof(chal) - 1);
                unlockState();
            }
            reply_stream.printf("{\"type\":\"challenge\",\"nonce\":\"%s\"}\r\n", chal);
            return;
        }
        case CanonicalCmdType::CMD_AUTH:
        case CanonicalCmdType::CMD_AUTH_HMAC: {
            if (origin == CommandOrigin::USB_SERIAL) {
                reply_stream.println("{\"type\":\"ack\",\"usb_trusted\":true,\"note\":\"auth_is_for_tcp_sessions\"}");
            } else {
                g_tcpWasAuthenticated = true;
                reply_stream.println("{\"type\":\"ack\",\"tcp_auth\":true}");
            }
            return;
        }
        case CanonicalCmdType::CMD_SHOWTOKEN: {
            // v2.8 Issue #19: Copy under lockState, print after unlockState()
            char tok_copy[40] = {0};
            bool prov_copy = false;
            if (lockState(pdMS_TO_TICKS(50))) {
                std::memcpy(tok_copy, g_netPolicy.pairing_token, sizeof(tok_copy) - 1);
                tok_copy[sizeof(tok_copy) - 1] = '\0';
                prov_copy = g_netPolicy.token_provisioned_by_user;
                unlockState();
            }
            reply_stream.printf(
                "{\"type\":\"token_info\",\"token\":\"%s\",\"provisioned\":%s}\r\n",
                tok_copy,
                prov_copy ? "true" : "false"
            );
            return;
        }
        case CanonicalCmdType::CMD_SETTOKEN: {
            bool ok = false;
            if (lockState(pdMS_TO_TICKS(50))) {
                ok = g_netPolicy.setToken(cmd.str_arg1, true);
                unlockState();
            }
            if (ok) {
                requestCfgWork(CFG_WORK_SAVE_SECURITY);
                reply_stream.println("{\"type\":\"ack\",\"token_updated\":true,\"provisioned\":true}");
            } else {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"token_must_be_12_to_39_chars_and_not_default\"}");
            }
            return;
        }
        case CanonicalCmdType::CMD_TCPARM: {
            bool allow = false;
            if (lockState(pdMS_TO_TICKS(50))) {
                allow = (cmd.int_arg1 != 0) && g_netPolicy.token_provisioned_by_user;
                g_netPolicy.tcp_arming_allowed = allow;
                unlockState();
            }
            requestCfgWork(CFG_WORK_SAVE_SECURITY);
            reply_stream.printf("{\"type\":\"ack\",\"tcp_arming_allowed\":%s,\"tcp_arm_en\":%s}\r\n",
                                allow ? "true" : "false", allow ? "true" : "false");
            return;
        }
        case CanonicalCmdType::CMD_TCPBRIDGE: {
            // v3.0 Custom-Only Architecture: Runtime Restim TCP HDLC passthrough is permanently disabled.
            if (lockState(pdMS_TO_TICKS(50))) {
                g_netPolicy.tcp_bridge_allowed = false;
                unlockState();
            }
            reply_stream.println("{\"type\":\"ack\",\"tcp_bridge_allowed\":false,\"note\":\"restim_tcp_bridge_removed_in_v3\"}");
            return;
        }
        case CanonicalCmdType::CMD_PLAINAUTH: {
            bool allow = (cmd.int_arg1 != 0);
            if (lockState(pdMS_TO_TICKS(50))) {
                g_netPolicy.allow_plaintext_tcp_auth = allow;
                unlockState();
            }
            reply_stream.printf("{\"type\":\"ack\",\"allow_plaintext_tcp_auth\":%s}\r\n", allow ? "true" : "false");
            return;
        }
        case CanonicalCmdType::CMD_TCPMAC: {
            bool req_mac = (cmd.int_arg1 != 0);
            if (lockState(pdMS_TO_TICKS(50))) {
                g_netPolicy.require_tcp_session_mac = req_mac;
                unlockState();
            }
            // v2.10 Issue #4: Persist tcpmac across reboots
            requestCfgWork(CFG_WORK_SAVE_SECURITY);
            reply_stream.printf("{\"type\":\"ack\",\"require_tcp_session_mac\":%s}\r\n", req_mac ? "true" : "false");
            return;
        }
        case CanonicalCmdType::CMD_STEERSIGN: {
            if (lockState(pdMS_TO_TICKS(50))) {
                g_synth.setSteerPolaritySign(cmd.float_arg1);
                unlockState();
            }
            requestCfgWork(CFG_WORK_SAVE_CAL);
            reply_stream.printf("{\"type\":\"ack\",\"steer_sign\":%.0f}\r\n", (cmd.float_arg1 < 0.0f) ? -1.0f : +1.0f);
            return;
        }
        case CanonicalCmdType::CMD_BRIDGE: {
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = true;
                g_lastUsbBridgeRxMs       = now_ms;
            }
            switchOperatingMode(OPERATING_BRIDGE_PASSTHROUGH, "CMD_BRIDGE");
            reply_stream.println("{\"type\":\"ack\",\"mode\":\"BRIDGE\"}");
            return;
        }
        case CanonicalCmdType::CMD_STREAMER: {
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = false;
                g_lastUsbBridgeRxMs       = 0;
                if (!g_usbTelemExplicitlySet && g_usbTelemPeriodMs == 0) {
                    g_usbTelemPeriodMs = kDefaultTelemPeriodMs;
                }
            }
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "CMD_STREAMER");
            reply_stream.println("{\"type\":\"ack\",\"mode\":\"STREAMER\"}");
            return;
        }
        case CanonicalCmdType::CMD_STM32DFU: {
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = true;
                g_lastUsbBridgeRxMs       = now_ms;
            }
            // 1. Send RequestDebugEnterBootloader at 921600 8E1 only if STM32 was already confirmed running
            if (!g_stm32InDfuBaud && g_stats.last_any_stm32_rx_ms > 0) {
                uint8_t pb_buf[32];
                uint8_t hdlc_buf[64];
                uint32_t req_id = 1;
                if (lockState(pdMS_TO_TICKS(50))) {
                    req_id = g_rpcRequestId++;
                    unlockState();
                }
                size_t pb_len = FocstimNanopbEncoder::encodeRequestDebugEnterBootloader(req_id, pb_buf, sizeof(pb_buf));
                size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, hdlc_buf, sizeof(hdlc_buf));
                if (h_len > 0) {
                    writeUartAll(hdlc_buf, h_len, 25);
                    delay(250);
                }
            }
            // 2. Switch to OPERATING_BRIDGE_PASSTHROUGH FIRST and wait 15 ms so Core 1 s3RealtimeStreamTask
            // is parked and never injects HDLC frames while enterStm32HardwareBootloader() resets & syncs the STM32!
            switchOperatingMode(OPERATING_BRIDGE_PASSTHROUGH, "CMD_STM32DFU");
            delay(15);
            bool synced = enterStm32HardwareBootloader();
            reply_stream.printf(
                "{\"type\":\"ack\",\"mode\":\"BRIDGE\",\"stm32_dfu\":true,\"uart_baud\":115200,\"stm32_sync\":\"%s\",\"probe_rx\":%d}\r\n",
                synced ? "0x79_ACK" : "NO_REPLY",
                g_stm32LastProbeByte
            );
            if (origin == CommandOrigin::USB_SERIAL) {
                Serial.flush();
            }
            kickUsbCdcTx();
            return;
        }
        case CanonicalCmdType::CMD_STM32RESET: {
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = false;
                g_lastUsbBridgeRxMs       = 0;
            }
            pulseStm32HardwareReset(false);
            if (lockUart(pdMS_TO_TICKS(50))) {
                Stm32Serial.flush();
                Stm32Serial.updateBaudRate(kStm32UartBaud);
                while (Stm32Serial.available() > 0) {
                    (void)Stm32Serial.read();
                }
                g_stm32InDfuBaud           = false;
                g_stm32BootloaderPreSynced = false;
                g_stm32LastProbeByte       = -1;
                g_stm32DfuSynced           = false;
                g_stm32DfuRxBytes          = 0;
                unlockUart();
            }
            delay(20);
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "CMD_STM32RESET");
            reply_stream.println("{\"type\":\"ack\",\"mode\":\"STREAMER\",\"stm32_reset\":true,\"uart_baud\":921600}");
            kickUsbCdcTx();
            return;
        }
        case CanonicalCmdType::CMD_LOOPBACK: {
            g_loopbackBenchMode = (cmd.int_arg1 != 0);
            reply_stream.printf("{\"type\":\"ack\",\"loopback\":%s}\r\n", g_loopbackBenchMode ? "true" : "false");
            return;
        }
        case CanonicalCmdType::CMD_WATCHDOGTEST: {
            g_watchdogDropStartMs  = now_ms;
            g_simulateWatchdogDrop = true;
            reply_stream.println("{\"type\":\"ack\",\"msg\":\"Simulating 1800ms link drop\"}");
            return;
        }
        case CanonicalCmdType::CMD_DISARM: {
            if (lockState(pdMS_TO_TICKS(100))) {
                // v2.10 Issue #2: Clear staged power/climax/boost on disarm and only clear watchdog latch if permitted
                bool can_clear_latch = (origin == CommandOrigin::USB_SERIAL) || g_armedByTcp || g_netPolicy.tcp_arming_allowed;
                g_macroState.armed             = false;
                g_macroState.target_power_0_200 = 0.0f;
                g_macroState.climax_stage      = CLIMAX_STAGE_0_NONE;
                g_macroState.climax_boost_pct  = 0.0f;
                g_macroState.event_flags      &= ~FLAG_ARMED;
                g_macroState.event_flags      |= FLAG_DISARM_CLEAN;
                g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms, can_clear_latch);
                g_synth.resetSlewState();
                g_armedByTcp = false;
                unlockState();
            }
            if (g_rtTaskHandle != nullptr) {
                xTaskNotifyGive(g_rtTaskHandle);
            }
            reply_stream.println("{\"type\":\"ack\",\"armed\":false}");
            return;
        }
        case CanonicalCmdType::CMD_ARM: {
            // v2.10 Issue #3: Only block TCP arming in bridge mode when USB bridge is actively in use
            if (origin == CommandOrigin::TCP_NETWORK && isUsbBridgeActivelyInUse(now_ms)) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"usb_bridge_active\",\"armed\":false}");
                return;
            }
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = false;
                g_lastUsbBridgeRxMs       = 0;
            }
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "ARM_CMD");
            bool armed_ok = false;
            bool caps_pending = false;
            bool policy_denied = false;
            if (lockState(pdMS_TO_TICKS(100))) {
                // v2.9 Issue #16: Re-check TCP arming policy inside execution lockState
                if (origin == CommandOrigin::TCP_NETWORK && !g_gatekeeper.isArmed() && !g_netPolicy.tcp_arming_allowed) {
                    policy_denied = true;
                } else if (g_stats.stm32_caps_received && g_stats.stm32_cap_multi_osc) {
                    bool can_clear_latch = (origin == CommandOrigin::USB_SERIAL) || g_armedByTcp || g_netPolicy.tcp_arming_allowed;
                    g_macroState.synth_source_mode = SYNTH_SOURCE_PAIRED_MACRO;
                    g_macroState.armed             = true;
                    g_macroState.event_flags      |= FLAG_ARMED;
                    g_macroState.event_flags      &= ~FLAG_DISARM_CLEAN;
                    g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms, can_clear_latch);
                    armed_ok = g_gatekeeper.isArmed();
                    if (armed_ok) {
                        g_armedByTcp = (origin == CommandOrigin::TCP_NETWORK);
                    }
                } else {
                    caps_pending = !g_stats.stm32_caps_received;
                }
                unlockState();
            }
            if (policy_denied) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"unauthorized_or_policy_denied\"}");
            } else if (caps_pending) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"stm32_capabilities_not_yet_received\",\"armed\":false}");
            } else {
                reply_stream.printf("{\"type\":\"ack\",\"armed\":%s}\r\n", armed_ok ? "true" : "false");
            }
            return;
        }
        case CanonicalCmdType::CMD_SETKNOB: {
            if (g_operatingMode == OPERATING_BRIDGE_PASSTHROUGH) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"usb_bridge_active\"}");
                return;
            }
            uint8_t pb_buf[16];
            uint8_t hdlc_buf[32];
            uint32_t bits = 0;
            float frac = std::clamp(cmd.float_arg1, 0.0f, 1.0f);
            std::memcpy(&bits, &frac, sizeof(bits));
            size_t pb_len = FocstimNanopbEncoder::encodeControlPacket(MOSC_CMD_SET_VOLUME, 0, bits, pb_buf, sizeof(pb_buf));
            size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, hdlc_buf, sizeof(hdlc_buf));
            bool ok = (h_len > 0) && writeUartAll(hdlc_buf, h_len, 25);
            reply_stream.printf("{\"type\":\"ack\",\"setknob\":%.3f,\"ok\":%s}\r\n", frac, ok ? "true" : "false");
            return;
        }
        case CanonicalCmdType::CMD_LOCKKNOB: {
            // v2.10 Issue #14: Block TCP lockknob from injecting HDLC frames while in bridge mode
            if (origin == CommandOrigin::TCP_NETWORK && g_operatingMode == OPERATING_BRIDGE_PASSTHROUGH) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"usb_bridge_active\"}");
                return;
            }
            uint8_t pb_buf[32];
            uint8_t hdlc_buf[64];
            uint32_t req_id = 1;
            if (lockState(pdMS_TO_TICKS(50))) {
                req_id = g_rpcRequestId++;
                unlockState();
            }
            size_t pb_len = FocstimNanopbEncoder::encodeRequestLockDeviceVolume(req_id, false, pb_buf, sizeof(pb_buf));
            size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, hdlc_buf, sizeof(hdlc_buf));
            writeUartAll(hdlc_buf, h_len, 25);
            reply_stream.println("{\"type\":\"ack\",\"knob_lock\":false}");
            return;
        }
        case CanonicalCmdType::CMD_WIFI: {
            if (cmd.str_arg1[0] != '\0') {
                char ssid_copy[sizeof(g_wifiSsid)] = {0};
                std::strncpy(ssid_copy, cmd.str_arg1, sizeof(ssid_copy) - 1);
                ssid_copy[sizeof(ssid_copy) - 1] = '\0';
                if (lockState(pdMS_TO_TICKS(100))) {
                    std::strncpy(g_wifiSsid, cmd.str_arg1, sizeof(g_wifiSsid) - 1);
                    g_wifiSsid[sizeof(g_wifiSsid) - 1] = '\0';
                    std::strncpy(g_wifiPassword, cmd.str_arg2, sizeof(g_wifiPassword) - 1);
                    g_wifiPassword[sizeof(g_wifiPassword) - 1] = '\0';
                    unlockState();
                } else {
                    reply_stream.println("{\"type\":\"error\",\"msg\":\"state_lock_busy\"}");
                    return;
                }
                requestCfgWork(CFG_WORK_SAVE_SECURITY | CFG_WORK_WIFI_CONNECT);
                char ssid_esc[72] = {0};
                size_t k = 0;
                for (const char* c = ssid_copy; *c != '\0' && k + 2 < sizeof(ssid_esc); ++c) {
                    if (*c == '"' || *c == '\\') ssid_esc[k++] = '\\';
                    ssid_esc[k++] = (*c >= 0x20 && *c < 0x7F) ? *c : '?';
                }
                reply_stream.printf("{\"type\":\"ack\",\"wifi\":\"connecting\",\"ssid\":\"%s\"}\r\n", ssid_esc);
            } else {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"Usage: wifi <ssid> <password>\"}");
            }
            return;
        }
        case CanonicalCmdType::CMD_CAL:
        case CanonicalCmdType::CMD_SETCAL: {
            if (cmd.is_json) {
                bool ok = false;
                if (lockState(pdMS_TO_TICKS(100))) {
                    ok = parseJsonCommandLine(cmd_str.c_str(), g_macroState, g_gatekeeper, origin, &g_stats.rx_nan_rejected);
                    unlockState();
                }
                if (ok) {
                    // v2.8 Issue #26: Only write flash on USB calibration commands (prevent TCP flash wear)
                    if (origin == CommandOrigin::USB_SERIAL) {
                        requestCfgWork(CFG_WORK_SAVE_CAL);
                    }
                    char buf[1024];
                    formatStatusReply(buf, sizeof(buf));
                    reply_stream.print(buf);
                } else {
                    reply_stream.println("{\"type\":\"error\",\"msg\":\"cal_json_invalid\"}");
                }
                return;
            }
            bool allow_inc = (origin == CommandOrigin::USB_SERIAL);
            if (lockState(pdMS_TO_TICKS(50))) {
                g_gatekeeper.setCalibration(cmd.float_arg1, cmd.float_arg2, allow_inc);
                unlockState();
            }
            if (origin == CommandOrigin::USB_SERIAL) {
                requestCfgWork(CFG_WORK_SAVE_CAL);
            }
            char buf[1024];
            formatStatusReply(buf, sizeof(buf));
            reply_stream.print(buf);
            return;
        }
        case CanonicalCmdType::CMD_ISO:
        case CanonicalCmdType::CMD_ISOCAL: {
            if (lockState(pdMS_TO_TICKS(50))) {
                g_gatekeeper.setIsoSensationCalibration(
                    cmd.float_arg1, cmd.float_arg2, cmd.float_arg3, cmd.int_arg1 != 0
                );
                unlockState();
            }
            if (origin == CommandOrigin::USB_SERIAL) {
                requestCfgWork(CFG_WORK_SAVE_CAL);
            }
            char buf[1024];
            formatStatusReply(buf, sizeof(buf));
            reply_stream.print(buf);
            return;
        }
        // v2.8 Issue #4 & v2.9 Issues #3, #5, #11, #17: Explicit handlers for incremental commands
        case CanonicalCmdType::CMD_POWER:
        case CanonicalCmdType::CMD_LIMIT:
        case CanonicalCmdType::CMD_MODE:
        case CanonicalCmdType::CMD_SPATIAL:
        case CanonicalCmdType::CMD_CLIMAX:
        case CanonicalCmdType::CMD_FLOOR:
        case CanonicalCmdType::CMD_TOPO:
        case CanonicalCmdType::CMD_TELEMRATE: {
            bool wake_cut = false;
            if (lockState(pdMS_TO_TICKS(50))) {
                float prev_live = g_gatekeeper.getLivePower0_200();
                uint32_t& telem_period_ref = (origin == CommandOrigin::TCP_NETWORK) ? g_tcpTelemPeriodMs : g_usbTelemPeriodMs;
                if (cmd.type == CanonicalCmdType::CMD_TELEMRATE && origin == CommandOrigin::USB_SERIAL) {
                    g_usbTelemExplicitlySet = true;
                }
                applyIncrementalSettingCommand(cmd, g_macroState, g_gatekeeper, telem_period_ref, now_ms, origin);
                // v2.9 Issue #17: Set urgent cut AFTER applying the new power/limit value under lockState
                if ((cmd.type == CanonicalCmdType::CMD_POWER || cmd.type == CanonicalCmdType::CMD_LIMIT) &&
                    (g_gatekeeper.getTargetPower0_200() < prev_live - 1.5f ||
                     (cmd.type == CanonicalCmdType::CMD_POWER && cmd.float_arg1 <= 0.01f && prev_live > 0.01f))) {
                    wake_cut = true;
                    g_urgentCutPending.store(true);
                }
                unlockState();
            }
            if (wake_cut && g_rtTaskHandle != nullptr) {
                xTaskNotifyGive(g_rtTaskHandle);
            }
            char buf[1024];
            formatStatusReply(buf, sizeof(buf));
            reply_stream.print(buf);
            return;
        }
        case CanonicalCmdType::CMD_STANDALONE: {
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "STANDALONE_CMD");
            bool ok = false;
            bool need_phys_confirm = false;
            if (lockState(pdMS_TO_TICKS(100))) {
                if (cmd.is_json) {
                    ok = parseJsonCommandLine(cmd_str.c_str(), g_macroState, g_gatekeeper, origin, &g_stats.rx_nan_rejected);
                } else {
                    g_macroState.synth_source_mode = SYNTH_SOURCE_STANDALONE_INTERNAL;
                    g_macroState.armed             = (cmd.int_arg1 != 0);
                    g_macroState.receptor_mode_id  = static_cast<uint8_t>(std::max(0, cmd.int_arg2) % MODE_COUNT);
                    g_macroState.topology          = static_cast<uint8_t>(std::clamp(cmd.int_arg3, 1, 4));
                    g_macroState.spatial_mode_id   = static_cast<uint8_t>(std::max(0, cmd.int_arg4) % SPATIAL_MODE_COUNT);
                    g_macroState.target_power_0_200 = cmd.float_arg1;
                    g_macroState.user_ceiling_0_200 = cmd.float_arg2;
                    g_macroState.standalone_breath_period_s = std::clamp(cmd.float_arg3, 4.0f, 30.0f);
                    g_macroState.event_flags       = g_macroState.armed ? FLAG_ARMED : FLAG_DISARM_CLEAN;
                    g_macroState.seq_no++;
                    ok = true;
                }
                if (ok) {
                    // v2.8 Issue #7: Only request confirmation if not already confirmed/active
                    if (g_macroState.armed && !g_gatekeeper.isArmed() &&
                        !g_gatekeeper.isStandalonePhysicallyConfirmed() &&
                        !g_gatekeeper.isStandaloneSessionActive()) {
                        g_gatekeeper.requestStandaloneConfirmation(g_stats.stm32_button_ts_ms, now_ms);
                    }
                    g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms);
                    if (g_macroState.armed && !g_gatekeeper.isArmed()) {
                        need_phys_confirm  = true;
                        g_macroState.armed = false;
                        g_macroState.event_flags &= ~FLAG_ARMED;
                    }
                }
                unlockState();
            }
            if (need_phys_confirm) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"standalone_requires_physical_button_press_within_10s\"}");
            } else {
                char buf[1024];
                formatStatusReply(buf, sizeof(buf));
                reply_stream.print(buf);
            }
            return;
        }
        case CanonicalCmdType::CMD_MACRO:
        case CanonicalCmdType::CMD_VOICES:
        case CanonicalCmdType::CMD_HELLO: {
            // v2.10 Issue #3: Block TCP from switching out of bridge mode ONLY while USB bridge is actively in use
            if (origin == CommandOrigin::TCP_NETWORK && isUsbBridgeActivelyInUse(now_ms)) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"usb_bridge_active\"}");
                return;
            }
            if (origin == CommandOrigin::USB_SERIAL) {
                g_usbExplicitBridgeLocked = false;
                g_lastUsbBridgeRxMs       = 0;
            }
            if (cmd.type == CanonicalCmdType::CMD_HELLO) {
                switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "JSON_HELLO");
                EspOperatingMode    op_snap = OPERATING_MULTI_OSC_STREAMER;
                HypnoMacroStateFrame macro_snap{};
                BenchTelemetryStats  stats_snap{};
                uint8_t              ip_snap[4] = {0, 0, 0, 0};
                bool                 tcp_arm_snap  = false;
                bool                 tok_prov_snap = false;
                if (lockState(pdMS_TO_TICKS(50))) {
                    op_snap    = g_operatingMode;
                    macro_snap = g_macroState;
                    stats_snap = g_stats;
                    tcp_arm_snap  = g_netPolicy.tcp_arming_allowed;
                    tok_prov_snap = g_netPolicy.token_provisioned_by_user;
                    unlockState();
                }
                portENTER_CRITICAL(&g_ipIsrMux);
                std::memcpy(ip_snap, g_cachedLocalIp, 4);
                portEXIT_CRITICAL(&g_ipIsrMux);
                char buf[512];
                // v2.9 Issue #23: Call formatHelloAckJsonLine for `hello`
                if (formatHelloAckJsonLine(op_snap, macro_snap, stats_snap, ip_snap, buf, sizeof(buf), tcp_arm_snap, tok_prov_snap,
                                           static_cast<unsigned>(uxTaskGetStackHighWaterMark(nullptr))) > 0) {
                    reply_stream.print(buf);
                } else {
                    char sbuf[1024];
                    formatStatusReply(sbuf, sizeof(sbuf));
                    reply_stream.print(sbuf);
                }
                return;
            }
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER, "STREAM_FRAME");
            bool     ok            = false;
            bool     wake_drop     = false;
            bool     policy_denied = false;
            uint32_t seq_snap      = 0;
            bool     armed_snap    = false;
            float    master_snap   = 0.0f;
            bool     latch_snap    = false;
            if (lockState(pdMS_TO_TICKS(100))) {
                bool     prev_drop_flag = (g_macroState.event_flags & FLAG_FRACTIONATION_DROP) != 0;
                uint16_t prev_drop_seq  = g_macroState.drop_event_seq;
                bool     prev_armed     = g_gatekeeper.isArmed();

                // v2.9 Issue #16: Re-check TCP arming policy inside execution lockState
                const bool is_unverified_tcp_disarm = (origin == CommandOrigin::TCP_NETWORK) &&
                                                      g_netPolicy.require_tcp_session_mac &&
                                                      cmd.wants_disarm && !cmd.has_msg_mac;
                if (is_unverified_tcp_disarm) {
                    // Item 15: Accept MAC-less emergency disarm over TCP but do NOT mutate any other parameters!
                    g_macroState.seq_no++;
                    g_macroState.armed             = false;
                    g_macroState.target_power_0_200 = 0.0f;
                    g_macroState.climax_stage      = CLIMAX_STAGE_0_NONE;
                    g_macroState.climax_boost_pct  = 0.0f;
                    g_macroState.event_flags      &= ~FLAG_ARMED;
                    g_macroState.event_flags      |= FLAG_DISARM_CLEAN;
                    ok = true;
                } else if (origin == CommandOrigin::TCP_NETWORK && !prev_armed && !g_netPolicy.tcp_arming_allowed && cmd.wants_arm) {
                    policy_denied = true;
                } else {
                    HypnoMacroStateFrame staged_macro = g_macroState;
                    if (cmd.is_json) {
                        ok = parseJsonCommandLine(cmd_str.c_str(), staged_macro, g_gatekeeper, origin, &g_stats.rx_nan_rejected);
                    } else if (cmd.type == CanonicalCmdType::CMD_MACRO) {
                        ok = parseMacroCommandLine(cmd_str.c_str(), staged_macro, &g_stats.rx_nan_rejected);
                    } else {
                        ok = parseDirectVoicesCommandLine(cmd_str.c_str(), staged_macro, &g_stats.rx_nan_rejected);
                    }
                    if (ok && origin == CommandOrigin::TCP_NETWORK && !prev_armed && !g_netPolicy.tcp_arming_allowed && staged_macro.armed) {
                        policy_denied = true;
                        ok            = false;
                    }
                    if (ok) {
                        // v2.10 Issue #2: Do NOT allow TCP frames while disarmed and !tcp_arming_allowed to stage
                        // power, climax stage, or boost for a subsequent bare USB `arm`!
                        if (origin == CommandOrigin::TCP_NETWORK && !prev_armed && !g_netPolicy.tcp_arming_allowed) {
                            staged_macro.target_power_0_200        = 0.0f;
                            staged_macro.climax_stage              = CLIMAX_STAGE_0_NONE;
                            staged_macro.climax_stage_progress_0_1 = 0.0f;
                            staged_macro.climax_boost_pct          = 0.0f;
                        }
                        g_macroState = staged_macro;
                    }
                }

                if (ok) {
                    // v2.8 Issue #12: Do not allow arming before STM32 capabilities are verified
                    if (g_macroState.armed && (!g_stats.stm32_caps_received || !g_stats.stm32_cap_multi_osc)) {
                        g_macroState.armed        = false;
                        g_macroState.event_flags &= ~FLAG_ARMED;
                    }
                    // v2.10 Issue #2: Only allow clearing watchdog_latched_disarm_ from USB, the arming origin, or when tcp_arming_allowed
                    bool can_clear_latch = (origin == CommandOrigin::USB_SERIAL) || g_armedByTcp || g_netPolicy.tcp_arming_allowed;
                    g_gatekeeper.onPairedMacroFrameReceived(g_macroState, now_ms, can_clear_latch);
                    if (g_gatekeeper.isArmed()) {
                        if (!prev_armed) {
                            g_armedByTcp = (origin == CommandOrigin::TCP_NETWORK);
                        }
                    } else {
                        g_macroState.armed             = false;
                        g_macroState.target_power_0_200 = 0.0f;
                        g_macroState.climax_stage      = CLIMAX_STAGE_0_NONE;
                        g_macroState.climax_boost_pct  = 0.0f;
                        g_macroState.event_flags      &= ~FLAG_ARMED;
                        if (prev_armed) g_armedByTcp = false;
                    }
                    bool now_drop_flag = (g_macroState.event_flags & FLAG_FRACTIONATION_DROP) != 0;
                    wake_drop = (!prev_drop_flag && now_drop_flag) ||
                                (g_macroState.drop_event_seq != prev_drop_seq) ||
                                (prev_armed && !g_gatekeeper.isArmed());
                    if (wake_drop) {
                        g_urgentCutPending.store(true);
                    }
                    seq_snap    = g_macroState.seq_no;
                    armed_snap  = g_gatekeeper.isArmed();
                    master_snap = g_gatekeeper.scalePowerToAmps(g_gatekeeper.getLivePower0_200());
                    latch_snap  = g_gatekeeper.isWatchdogLatchedDisarm();
                }
                unlockState();
            }
            if (policy_denied) {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"unauthorized_or_policy_denied\"}");
            } else if (ok) {
                if (wake_drop && g_rtTaskHandle != nullptr) {
                    xTaskNotifyGive(g_rtTaskHandle);
                }
                // v2.9 Issue #5: Send compact ~70 B stream ACK for 25 Hz macro/voices frames
                char ack_buf[128];
                if (formatStreamAckJsonLine(seq_snap, armed_snap, master_snap, latch_snap, ack_buf, sizeof(ack_buf)) > 0) {
                    reply_stream.print(ack_buf);
                }
            } else {
                reply_stream.println("{\"type\":\"error\",\"msg\":\"frame_parse_or_nan_error\"}");
            }
            return;
        }
        case CanonicalCmdType::CMD_STATUS: {
            char buf[1024];
            formatStatusReply(buf, sizeof(buf));
            reply_stream.print(buf);
            return;
        }
        case CanonicalCmdType::CMD_UNKNOWN:
        default: {
            // v2.8 Issue #4: Never silently return normal status for unhandled commands
            reply_stream.println("{\"type\":\"error\",\"msg\":\"unhandled_command\"}");
            return;
        }
    }
}

void setup() {
    // V4.3 Schematic Audit: Ensure GPIO35 (BOOT0), GPIO36 (NRST), GPIO41 (STM32SLEEP), and GPIO42 (BatPGOOD)
    // are high-Z inputs immediately, and initialize GPIO11 (ESP32Debug red status LED) LOW.
    pinMode(kPinStm32Boot0, INPUT);
    pinMode(kPinStm32Nrst, INPUT);
    pinMode(kPinStm32Sleep, INPUT);
    pinMode(kPinBatPgood, INPUT);
    pinMode(kPinEsp32DebugLed, OUTPUT);
    digitalWrite(kPinEsp32DebugLed, LOW);

    // Item 12: Allocate 4096 B USB CDC RX & TX ring buffers (default HWCDC RX queue is only 256 B, which overflows
    // on stm32loader's 258-byte write_memory blocks!) and 5 ms TX timeout so status/telem lines never truncate or stall
    Serial.setRxBufferSize(16384);
    Serial.setTxBufferSize(4096);
    Serial.begin(115200);
    Serial.setTxTimeoutMs(5);
    g_usbLineBuffer.reserve(1024);
    delay(200);

    WiFi.persistent(false); // v2.8 Issue #25: Never persist plaintext Wi-Fi credentials in default NVS

    g_stateMutex = xSemaphoreCreateMutex();
    g_uartMutex  = xSemaphoreCreateMutex();
    g_tcpMutex   = xSemaphoreCreateMutex();
    g_prefsMutex = xSemaphoreCreateMutex();
    configASSERT(g_stateMutex != nullptr);
    configASSERT(g_uartMutex  != nullptr);
    configASSERT(g_tcpMutex   != nullptr);
    configASSERT(g_prefsMutex != nullptr);
    if (!g_stateMutex || !g_uartMutex || !g_tcpMutex || !g_prefsMutex) {
        Serial.println("[FATAL] FreeRTOS mutex allocation failed; halting.");
        Serial.flush();
        for (;;) {
            delay(1000);
        }
    }

    // v2.8 Issue #12: Require STM32 CapabilitiesGet response before allowing arming in production
    g_gatekeeper.setStm32CapabilitiesVerified(false, false);

    g_macroState                            = HypnoMacroStateFrame{};
    g_macroState.synth_source_mode          = SYNTH_SOURCE_PAIRED_MACRO;
    g_macroState.armed                      = false;
    g_macroState.receptor_mode_id           = MODE_KRAUSE_HARMONIC_TIDE;
    g_macroState.topology                   = TOPOLOGY_2P_BIPOLAR;
    g_macroState.spatial_mode_id            = SPATIAL_COMPLEMENTARY_SPLIT;
    g_macroState.stm32_output_mode          = STM32_OUTPUT_MULTI_OSC_SUMMED;
    g_macroState.climax_stage               = CLIMAX_STAGE_0_NONE;
    g_macroState.climax_stage_progress_0_1  = 1.0f;
    g_macroState.target_power_0_200         = 0.0f;
    g_macroState.user_ceiling_0_200         = 80.0f;
    g_macroState.upward_slew_per_sec        = 4.0f;
    g_macroState.event_flags                = FLAG_DISARM_CLEAN;
    // Item 20: Match HypnoMacroStateFrame defaults (relief every 3 breaths, afterglow valley every 6 breaths)
    g_macroState.relief_every_n_breaths     = 3;
    g_macroState.afterglow_every_m_breaths  = 6;
    g_macroState.anti_habituation_events_en = true;
    g_macroState.standalone_breath_period_s = 10.0f;
    g_macroState.standalone_inhale_ratio    = 0.40f;

    loadCalibrationFromNVS();

    Stm32Serial.setRxBufferSize(4096);
    // v2.8 Issue #5: Use hardware FIFO only (kUartTxRingBufferBytes = 0) so drop latency is < 18 ms
    Stm32Serial.setTxBufferSize(kUartTxRingBufferBytes);
    // v2.8 Critical C1: Open STM32 UART as SERIAL_8E1 to match STM32 main_focstim_v4.cpp:586 & AN3155 bootloader
    Stm32Serial.begin(kStm32UartBaud, SERIAL_8E1, kPinStm32UartRx, kPinStm32UartTx);

#if defined(FOCSTIM_ENABLE_LEGACY_I2C_SLAVE)
    Wire.onReceive(onI2cReceive);
    Wire.onRequest(onI2cRequest);
    // v4.3 Board Audit Issue #1: Match STM32 I2C_CLOCK_ESP32 = 400 kHz (config_g473re_focstim_v4.h:68)
    Wire.begin(static_cast<uint8_t>(FOCSTIM_ESP32_I2C_ADDRESS), kPinI2cSda, kPinI2cScl, 400000);
#else
    // Keep GPIO37 (SDA -> STM32 PB9) and GPIO38 (SCL -> STM32 PA15) as passive high-Z inputs so the
    // ESP32-S3 hardware I2C slave peripheral never stretches SCL LOW on the STM32 OLED/IMU I2C bus.
    pinMode(kPinI2cSda, INPUT);
    pinMode(kPinI2cScl, INPUT);
#endif

    // Only start g_tcpServer inside connectWiFiIfConfigured() after WiFi.mode(WIFI_STA) initializes lwIP tcpip_mbox
    connectWiFiIfConfigured();

    // If the physical STM32 BOOT0 button (SW3 -> GPIO35) was held HIGH at power-on, enter 115200 8E1 DFU bridge immediately
    // without sending 921600-baud HDLC traffic to the STM32 ROM bootloader.
    if (digitalRead(kPinStm32Boot0) == HIGH) {
        g_operatingMode           = OPERATING_BRIDGE_PASSTHROUGH;
        g_usbExplicitBridgeLocked = true;
        g_lastUsbBridgeRxMs       = millis();
        (void)enterStm32HardwareBootloader();
    } else {
        // Issue #25: Query STM32 capabilities immediately at startup
        uint8_t pb_buf[32];
        uint8_t hdlc_buf[64];
        size_t pb_caps = FocstimNanopbEncoder::encodeRequestCapabilitiesGet(g_rpcRequestId++, pb_buf, sizeof(pb_buf));
        size_t h_caps  = HdlcX25Codec::encodeFrame(pb_buf, pb_caps, hdlc_buf, sizeof(hdlc_buf));
        writeUartAll(hdlc_buf, h_caps, 25);
    }

    xTaskCreatePinnedToCore(cfgWorkerTask, "FOCStimCfg", 6144, nullptr, 1, &g_cfgWorkerHandle, 0);

    xTaskCreatePinnedToCore(
        s3RealtimeStreamTask,
        "FOCStimS3Stream",
        12288,
        nullptr,
        configMAX_PRIORITIES - 2,
        &g_rtTaskHandle,
        1
    );
    // Keep USB Serial TX ring buffer 100% empty at boot so binary tools (stm32loader / STM32CubeProgrammer)
    // never read leftover banner characters instead of 0x79 ACK. Use 'status', 'hello', or 'showtoken' in a monitor.
}

static void runDedicatedStm32DfuBridgePoll() {
    static uint32_t s_lastDfuYieldMs = 0;
    if (s_lastDfuYieldMs == 0) {
        s_lastDfuYieldMs = millis();
    }

    // Tight microsecond polling window (up to 8 ms) with zero Wi-Fi/TCP/mutex overhead during STM32 flashing
    uint64_t poll_start_us = esp_timer_get_time();
    while ((esp_timer_get_time() - poll_start_us) < 8000ULL) {
        uint32_t now_ms = millis();

        // Give the user 5 minutes (300,000 ms) to start stm32loader after typing stm32dfu;
        // once a firmware image (> 1024 B) has been uploaded in DFU mode, auto-reset into app mode after 4s of idle silence.
        static constexpr uint32_t kUsbBridgeDfuWaitTimeoutMs    = 300000;
        static constexpr uint32_t kUsbBridgeDfuPostFlashResetMs = 4000;
        uint32_t dfu_timeout_ms = (g_stm32DfuSynced && g_stm32DfuRxBytes > 1024u)
                                      ? kUsbBridgeDfuPostFlashResetMs
                                      : kUsbBridgeDfuWaitTimeoutMs;
        if (g_lastUsbBridgeRxMs > 0 &&
            static_cast<int32_t>(now_ms - g_lastUsbBridgeRxMs) >= static_cast<int32_t>(dfu_timeout_ms)) {
            g_usbExplicitBridgeLocked = false;
            g_lastUsbBridgeRxMs       = 0;
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER,
                                (g_stm32DfuSynced && g_stm32DfuRxBytes > 1024u)
                                    ? "DFU_FLASH_COMPLETE_AUTO_BOOT"
                                    : "BRIDGE_DFU_IDLE_TIMEOUT");
            return;
        }

        // 1. Host PC (stm32loader) -> STM32 USART2 bootloader
        if (Serial.available() > 0) {
            uint32_t prev_rx_ms = g_lastUsbBridgeRxMs;
            uint8_t  usb_rx_buf[512];
            size_t   usb_rx_len = 0;
            while (Serial.available() > 0 && usb_rx_len < sizeof(usb_rx_buf)) {
                usb_rx_buf[usb_rx_len++] = static_cast<uint8_t>(Serial.read());
            }

            // Before binary DFU sync is established, still allow text CLI commands (e.g. stm32reset / streamer)
            if (!g_stm32DfuSynced && usb_rx_buf[0] != 0x7Fu) {
                g_lastUsbBridgeRxMs = millis();
                g_usbBridgeMatcher.feedChunk(
                    usb_rx_buf,
                    usb_rx_len,
                    [](const uint8_t* data, size_t len) {
                        (void)writeDfuUartAll(data, len, 250);
                    },
                    [](const char* cmd_str) {
                        handleSerialCommand(String(cmd_str), Serial, CommandOrigin::USB_SERIAL, 0);
                    },
                    esp_timer_get_time()
                );
                if (!g_stm32InDfuBaud || g_operatingMode != OPERATING_BRIDGE_PASSTHROUGH) {
                    return;
                }
            } else {
                bool is_new_sync_attempt =
                    (usb_rx_len == 1 && usb_rx_buf[0] == 0x7Fu) &&
                    (!g_stm32DfuSynced ||
                     (prev_rx_ms > 0 && static_cast<int32_t>(now_ms - prev_rx_ms) >= 1500));

                if (is_new_sync_attempt) {
                    if (!g_stm32BootloaderPreSynced) {
                        (void)enterStm32HardwareBootloader();
                    }
                    g_lastUsbBridgeRxMs = millis();
                    if (g_stm32BootloaderPreSynced) {
                        while (Stm32Serial.available() > 0) {
                            (void)Stm32Serial.read();
                        }
                        g_stm32BootloaderPreSynced = false;
                        g_stm32DfuSynced           = true;
                        const uint8_t ack_byte     = 0x79u;
                        (void)writeUsbDfuBytesDirect(&ack_byte, 1);
                    } else {
                        (void)writeDfuUartAll(usb_rx_buf, 1, 100);
                    }
                } else {
                    g_lastUsbBridgeRxMs = millis();
                    g_stm32DfuRxBytes  += static_cast<uint32_t>(usb_rx_len);
                    (void)writeDfuUartAll(usb_rx_buf, usb_rx_len, 250);
                }
            }
        }

        // 2. STM32 USART2 bootloader -> Host PC (stm32loader)
        if (Stm32Serial.available() > 0) {
            // Coalesce back-to-back bytes up to 60 B (< 64 B USB short packet so Windows usbser.sys
            // completes the Bulk IN read immediately without waiting for a Zero-Length Packet)
            uint8_t stm_rx_buf[60];
            size_t  stm_rx_len = 0;
            while (stm_rx_len < sizeof(stm_rx_buf)) {
                if (Stm32Serial.available() > 0) {
                    stm_rx_buf[stm_rx_len++] = static_cast<uint8_t>(Stm32Serial.read());
                } else {
                    uint64_t wait_start_us = esp_timer_get_time();
                    bool     more_arrived  = false;
                    while ((esp_timer_get_time() - wait_start_us) < 200ULL) {
                        if (Stm32Serial.available() > 0) {
                            more_arrived = true;
                            break;
                        }
                    }
                    if (!more_arrived) {
                        break;
                    }
                }
            }
            if (stm_rx_len > 0) {
                g_lastUsbBridgeRxMs = millis();
                if (!g_stm32DfuSynced) {
                    for (size_t i = 0; i < stm_rx_len; ++i) {
                        if (stm_rx_buf[i] == 0x79u || stm_rx_buf[i] == 0x1Fu) {
                            g_stm32DfuSynced = true;
                            break;
                        }
                    }
                }
                (void)writeUsbDfuBytesDirect(stm_rx_buf, stm_rx_len);
            }
        }
    }

    uint32_t end_ms = millis();
    if ((Serial.available() == 0 && Stm32Serial.available() == 0) ||
        static_cast<int32_t>(end_ms - s_lastDfuYieldMs) >= 20) {
        s_lastDfuYieldMs = end_ms;
        vTaskDelay(1);
    }
}

void loop() {
    // Dedicated fast-path for STM32 115200 8E1 UART bootloader mode: bypasses all Serial.printf logs,
    // Wi-Fi/TCP polling, and HWCDC tx_ring_buf ISR races during stm32loader programming & verification.
    if (g_operatingMode == OPERATING_BRIDGE_PASSTHROUGH && g_stm32InDfuBaud) {
        runDedicatedStm32DfuBridgePoll();
        return;
    }

    uint32_t now_ms = millis();
    uint64_t now_us = esp_timer_get_time();

    if (g_pendingNrstKillLog.exchange(false)) {
        Serial.printf("[SAFETY-KILL] Pulsed STM32 NRST (GPIO%d) open-drain LOW for 5ms due to STM32 hang or unacknowledged stop!\r\n", kPinStm32Nrst);
    }

    // Forward STM32 BSP_PrintDebugMsg() text (boot steps, self-test PASS/FAIL, fault reasons) to USB
    drainStm32LogToUsb(4);

    // v2.10 Audit #7: Print deferred [STM32-CAPS] notification on Core 0 (never inside Core 1 real-time task)
    if (g_pendingCapsLog.exchange(false)) {
        BenchTelemetryStats caps_snap{};
        if (lockState(pdMS_TO_TICKS(10))) {
            caps_snap = g_stats;
            unlockState();
            Serial.printf(
                "[STM32-CAPS] 3p:%d 4p:%d multi_osc:%d bat:%d vol:%d max_A:%.3f\r\n",
                caps_snap.stm32_cap_threephase ? 1 : 0,
                caps_snap.stm32_cap_fourphase ? 1 : 0,
                caps_snap.stm32_cap_multi_osc ? 1 : 0,
                caps_snap.stm32_cap_battery ? 1 : 0,
                caps_snap.stm32_cap_device_volume ? 1 : 0,
                caps_snap.stm32_cap_max_amps
            );
        }
    }

    if (g_tcpServerStarted && WiFi.status() == WL_CONNECTED) {
        IPAddress ip = WiFi.localIP();
        portENTER_CRITICAL(&g_ipIsrMux);
        g_cachedLocalIp[0] = ip[0];
        g_cachedLocalIp[1] = ip[1];
        g_cachedLocalIp[2] = ip[2];
        g_cachedLocalIp[3] = ip[3];
        portEXIT_CRITICAL(&g_ipIsrMux);
    }

    // v2.8 Issue #23: Read and clear g_i2cPendingCmd atomically under spinlock
    uint8_t i2c_cmd = 0;
    portENTER_CRITICAL(&g_ipIsrMux);
    i2c_cmd = g_i2cPendingCmd;
    g_i2cPendingCmd = 0;
    portEXIT_CRITICAL(&g_ipIsrMux);

    if (i2c_cmd != 0) {
        if (i2c_cmd == FOCSTIM_ESP32_CMD_WIFI_RECONNECT) {
            char staged_ssid[sizeof(g_wifiSsid)] = {0};
            char staged_pass[sizeof(g_wifiPassword)] = {0};
            portENTER_CRITICAL(&g_ipIsrMux);
            std::memcpy(staged_ssid, g_i2cStageSsid, sizeof(staged_ssid));
            std::memcpy(staged_pass, g_i2cStagePass, sizeof(staged_pass));
            staged_ssid[sizeof(staged_ssid) - 1] = '\0';
            staged_pass[sizeof(staged_pass) - 1] = '\0';
            portEXIT_CRITICAL(&g_ipIsrMux);
            if (lockState(pdMS_TO_TICKS(100))) {
                std::memcpy(g_wifiSsid, staged_ssid, sizeof(g_wifiSsid));
                std::memcpy(g_wifiPassword, staged_pass, sizeof(g_wifiPassword));
                unlockState();
            }
            requestCfgWork(CFG_WORK_SAVE_SECURITY | CFG_WORK_WIFI_CONNECT);
        } else if (i2c_cmd == FOCSTIM_ESP32_CMD_WIFI_DISCONNECT) {
            WiFi.disconnect(true);
            portENTER_CRITICAL(&g_ipIsrMux);
            std::memset(g_cachedLocalIp, 0, 4);
            portEXIT_CRITICAL(&g_ipIsrMux);
        }
    }

    // v4: The STM32 display shows "no wifi" unless told the IP (the old I2C query path is disabled because it
    // stretched SCL and tripped the STM32 watchdog). Send it over the UART control channel instead.
    {
        static uint32_t s_lastIpPushMs = 0;
        static uint32_t s_lastIpSent   = 0xFFFFFFFFu;
        uint8_t ip_now[4];
        portENTER_CRITICAL(&g_ipIsrMux);
        std::memcpy(ip_now, g_cachedLocalIp, 4);
        portEXIT_CRITICAL(&g_ipIsrMux);
        if (WiFi.status() != WL_CONNECTED) std::memset(ip_now, 0, 4);
        const uint32_t ip_u32 = (static_cast<uint32_t>(ip_now[0]) << 24) | (static_cast<uint32_t>(ip_now[1]) << 16) |
                                (static_cast<uint32_t>(ip_now[2]) << 8)  |  static_cast<uint32_t>(ip_now[3]);
        if (g_operatingMode == OPERATING_MULTI_OSC_STREAMER && !g_stm32InDfuBaud &&
            (ip_u32 != s_lastIpSent || static_cast<uint32_t>(now_ms - s_lastIpPushMs) >= 5000u)) {
            uint8_t pb_buf[16];
            uint8_t hdlc_buf[32];
            size_t pb_len = FocstimNanopbEncoder::encodeControlPacket(MOSC_CMD_SET_WIFI_IP, 0, ip_u32, pb_buf, sizeof(pb_buf));
            size_t h_len  = HdlcX25Codec::encodeFrame(pb_buf, pb_len, hdlc_buf, sizeof(hdlc_buf));
            if (h_len > 0 && writeUartAll(hdlc_buf, h_len, 10)) {
                s_lastIpSent   = ip_u32;
                s_lastIpPushMs = now_ms;
            }
        }
    }

    // v2.9 Issue #6: Always process local USB Serial input FIRST before any TCP socket handling
    // so a local USB `disarm` is never delayed by network activity.
    // Bound per-loop USB RX draining so continuous host streaming never starves 10 Hz telemetry & knob readback.
    if (g_operatingMode != OPERATING_BRIDGE_PASSTHROUGH) {
        static constexpr size_t  kMaxUsbRxBytesPerLoop = 2048u;
        static constexpr uint8_t kMaxUsbCmdsPerLoop    = 4u;
        size_t  usb_rx_bytes     = 0;
        uint8_t usb_cmds_handled = 0;
        while (Serial.available() > 0 && usb_rx_bytes < kMaxUsbRxBytesPerLoop && usb_cmds_handled < kMaxUsbCmdsPerLoop) {
            uint8_t raw_b = static_cast<uint8_t>(Serial.read());
            ++usb_rx_bytes;
            // Auto-DFU entry: if stm32loader / STM32CubeProgrammer sends the AN3155 0x7F auto-baud sync byte
            // while disarmed at the start of a line, automatically enter STM32 hardware bootloader + 115200 8E1 bridge!
            if (raw_b == 0x7Fu && g_usbLineBuffer.length() == 0 && !g_gatekeeper.isArmed()) {
                g_usbExplicitBridgeLocked = true;
                g_lastUsbBridgeRxMs       = now_ms;
                switchOperatingMode(OPERATING_BRIDGE_PASSTHROUGH, "AUTO_AN3155_0x7F_SYNC");
                delay(15);
                bool synced = enterStm32HardwareBootloader();
                if (synced && g_stm32BootloaderPreSynced) {
                    g_stm32BootloaderPreSynced = false;
                    g_stm32DfuSynced           = true;
                    const uint8_t ack_byte = 0x79u;
                    (void)writeUsbDfuBytesDirect(&ack_byte, 1);
                } else {
                    const uint8_t sync_byte = 0x7Fu;
                    (void)writeDfuUartAll(&sync_byte, 1, 100);
                }
                break;
            }
            char c = static_cast<char>(raw_b);
            if (c == '\n' || c == '\r') {
                if (g_usbLineOverflowed) {
                    g_usbLineBuffer     = "";
                    g_usbLineOverflowed = false;
                    Serial.println("{\"type\":\"error\",\"msg\":\"line_too_long\"}");
                } else if (g_usbLineBuffer.length() > 0) {
                    g_usbConsoleActive = true;   // a text console/app is attached: STM32 log forwarding may start
                    handleSerialCommand(g_usbLineBuffer, Serial, CommandOrigin::USB_SERIAL, 0);
                    g_usbLineBuffer = "";
                    ++usb_cmds_handled;
                }
            } else if (!g_usbLineOverflowed) {
                if (g_usbLineBuffer.length() + 1 < 1024) {
                    g_usbLineBuffer += c;
                } else {
                    g_usbLineOverflowed = true;
                    g_usbLineBuffer     = "";
                }
            }
        }
    }

    // v2.8 Issues #3, #10, #21 & v2.9 Issue #15: Manage TCP connections, protect 5s handshake window,
    // 15s idle timeout, full session buffer cleanup, and authenticated disconnect disarm.
    bool tcp_disconnected_event = false;
    bool dropped_client_was_auth_or_armer = false;
    if (g_tcpServerStarted && lockTcp(pdMS_TO_TICKS(15))) {
        static bool s_had_tcp_client = false;
        bool currently_conn = static_cast<bool>(g_tcpClient) && g_tcpClient.connected();

        if (currently_conn) {
            bool is_auth  = false;
            bool chal_req = false;
            if (lockState(pdMS_TO_TICKS(10))) {
                is_auth  = g_netPolicy.tcp_authenticated;
                chal_req = g_netPolicy.challenge_requested;
                unlockState();
            }
            // v2.10 Issue #5: Require getchallenge within 1.5s and auth_hmac within 3.0s
            uint32_t ref_ms     = is_auth ? g_tcpLastActivityMs : g_tcpConnectMs;
            uint32_t timeout_ms = is_auth
                ? NetworkSecurityPolicy::kTcpIdleTimeoutMs
                : (chal_req ? NetworkSecurityPolicy::kTcpAuthTimeoutMs
                            : NetworkSecurityPolicy::kTcpChallengeTimeoutMs);
            if (static_cast<int32_t>(now_ms - ref_ms) > static_cast<int32_t>(timeout_ms)) {
                NonBlockingTcpPrint nb_out(g_tcpClient, false);
                nb_out.println("{\"type\":\"error\",\"msg\":\"tcp_session_timeout\"}");
                g_tcpClient.stop();
                currently_conn = false;
            }
        }

        if (g_tcpServer.hasClient()) {
            WiFiClient incoming = g_tcpServer.available();
            configureTcpClientSocketTimeouts(incoming);
            if (!currently_conn) {
                clearTcpInputBuffers();
                if (lockState(pdMS_TO_TICKS(10))) {
                    g_netPolicy.onTcpSessionClosed();
                    unlockState();
                }
                g_tcpWasAuthenticated = false;
                tcpTxReset();
                g_tcpClient           = incoming;
                g_tcpClient.setNoDelay(true);
                g_tcpConnectMs        = now_ms;
                g_tcpLastActivityMs   = now_ms;
                currently_conn        = true;
            } else {
                bool     existing_auth  = false;
                bool     chal_req       = false;
                uint32_t last_auth_ip   = 0;
                if (lockState(pdMS_TO_TICKS(10))) {
                    existing_auth = g_netPolicy.tcp_authenticated;
                    chal_req      = g_netPolicy.challenge_requested;
                    last_auth_ip  = g_netPolicy.last_authenticated_ip;
                    unlockState();
                }
                uint32_t incoming_ip = static_cast<uint32_t>(incoming.remoteIP());
                int32_t  conn_age_ms = static_cast<int32_t>(now_ms - g_tcpConnectMs);
                // v2.10 Issue #5: Allow evicting an unauthenticated connection if:
                //   1) The incoming connection is from the previously authenticated host IP, OR
                //   2) The unauthenticated client hasn't even requested getchallenge after 500 ms, OR
                //   3) The unauthenticated handshake window (2000 ms) has elapsed.
                bool can_evict_unauth = !existing_auth && (
                    (last_auth_ip != 0 && incoming_ip == last_auth_ip) ||
                    (!chal_req && conn_age_ms >= 500) ||
                    (conn_age_ms >= 2000)
                );
                if (can_evict_unauth) {
                    g_tcpClient.stop();
                    clearTcpInputBuffers();
                    if (lockState(pdMS_TO_TICKS(10))) {
                        g_netPolicy.onTcpSessionClosed();
                        unlockState();
                    }
                    g_tcpWasAuthenticated = false;
                    tcpTxReset();
                    g_tcpClient           = incoming;
                    g_tcpClient.setNoDelay(true);
                    g_tcpConnectMs        = now_ms;
                    g_tcpLastActivityMs   = now_ms;
                } else {
                    NonBlockingTcpPrint nb_inc(incoming, false);
                    nb_inc.println(existing_auth
                        ? "{\"type\":\"error\",\"msg\":\"busy_active_session\"}"
                        : "{\"type\":\"error\",\"msg\":\"handshake_in_progress\"}");
                    incoming.stop();
                }
            }
        }

        if (s_had_tcp_client && !currently_conn) {
            tcp_disconnected_event           = true;
            dropped_client_was_auth_or_armer = g_tcpWasAuthenticated || g_armedByTcp;
            g_tcpWasAuthenticated            = false;
            clearTcpInputBuffers();
        }
        s_had_tcp_client = currently_conn;
        unlockTcp();
    }

    if (tcp_disconnected_event) {
        if (dropped_client_was_auth_or_armer &&
            g_operatingMode == OPERATING_MULTI_OSC_STREAMER &&
            !g_gatekeeper.isStandaloneSessionActive()) {
            g_urgentDisarmRequested.store(true);
            if (g_rtTaskHandle != nullptr) {
                xTaskNotifyGive(g_rtTaskHandle);
            }
        }
        if (lockState(pdMS_TO_TICKS(50))) {
            g_netPolicy.onTcpSessionClosed();
            if (dropped_client_was_auth_or_armer &&
                g_operatingMode == OPERATING_MULTI_OSC_STREAMER &&
                !g_gatekeeper.isStandaloneSessionActive()) {
                g_gatekeeper.onConnectionDropped();
                g_synth.resetSlewState();
                g_macroState.armed        = false;
                g_macroState.event_flags &= ~FLAG_ARMED;
                g_macroState.event_flags |= FLAG_DISARM_CLEAN;
                g_armedByTcp              = false;
            }
            unlockState();
        }
    }

    if (g_operatingMode == OPERATING_BRIDGE_PASSTHROUGH) {
        // Give the user 5 minutes (300,000 ms) to start stm32loader after typing stm32dfu;
        // once a firmware image (> 256 B) has been uploaded in DFU mode, auto-reset into app mode after 8s of idle silence.
        static constexpr uint32_t kUsbBridgeDfuWaitTimeoutMs     = 300000;
        static constexpr uint32_t kUsbBridgeDfuPostFlashResetMs  = 8000;
        uint32_t dfu_timeout_ms = (g_stm32InDfuBaud && g_stm32DfuSynced && g_stm32DfuRxBytes > 256u)
                                      ? kUsbBridgeDfuPostFlashResetMs
                                      : kUsbBridgeDfuWaitTimeoutMs;
        if ((g_stm32InDfuBaud || g_usbExplicitBridgeLocked) &&
            g_lastUsbBridgeRxMs > 0 &&
            static_cast<int32_t>(now_ms - g_lastUsbBridgeRxMs) >= static_cast<int32_t>(dfu_timeout_ms)) {
            g_usbExplicitBridgeLocked = false;
            g_lastUsbBridgeRxMs       = 0;
            switchOperatingMode(OPERATING_MULTI_OSC_STREAMER,
                                (g_stm32DfuSynced && g_stm32DfuRxBytes > 256u) ? "DFU_FLASH_COMPLETE_AUTO_BOOT" : "BRIDGE_DFU_IDLE_TIMEOUT");
            return;
        }

        bool tcp_bridge_ok = false;
        if (lockState(pdMS_TO_TICKS(10))) {
            tcp_bridge_ok = g_netPolicy.tcp_authenticated && g_netPolicy.tcp_bridge_allowed;
            unlockState();
        }

        // Item 13: Decode HDLC frames with CRC16-X25 verification before triggering DFU (eliminates raw byte-substring false triggers)
        static HdlcX25StreamDecoder s_usbBridgeDfuDecoder;
        uint32_t prev_usb_bridge_rx_ms = g_lastUsbBridgeRxMs;
        auto forwardUsbBridgeChunkToStm32 = [now_ms, prev_usb_bridge_rx_ms](const uint8_t* data, size_t len) {
            g_lastUsbBridgeRxMs = millis();
            if (!data || len == 0) return;

            // If stm32loader sends the 1-byte AN3155 0x7F sync byte (either before DFU handshake is established,
            // or after >= 3000 ms of complete USB+UART silence when starting a new stm32loader run):
            bool is_new_sync_attempt = (len == 1 && data[0] == 0x7Fu) &&
                                       (!g_stm32DfuSynced || (prev_usb_bridge_rx_ms > 0 && static_cast<int32_t>(now_ms - prev_usb_bridge_rx_ms) >= 3000));
            if (is_new_sync_attempt) {
                if (!g_stm32InDfuBaud || !g_stm32BootloaderPreSynced) {
                    (void)enterStm32HardwareBootloader();
                }
                g_lastUsbBridgeRxMs = millis();
                if (g_stm32BootloaderPreSynced) {
                    // STM32 USART2 ROM bootloader is already synchronized and waiting in the command loop:
                    // reply 0x79 ACK directly to stm32loader so we don't send a duplicate 0x7F (which would NACK)!
                    g_stm32BootloaderPreSynced = false;
                    g_stm32DfuSynced           = true;
                    const uint8_t ack_byte = 0x79u;
                    Serial.write(&ack_byte, 1);
                    kickUsbCdcTx();
                } else {
                    writeUartAll(data, 1, 25);
                }
                if (lockState(pdMS_TO_TICKS(5))) {
                    g_stats.tx_frames++;
                    unlockState();
                }
                return;
            }

            if (g_stm32InDfuBaud) {
                g_stm32DfuRxBytes += static_cast<uint32_t>(len);
            }

            bool decoded_dfu_request = false;
            if (!g_stm32InDfuBaud) {
                for (size_t i = 0; i < len; ++i) {
                    if (s_usbBridgeDfuDecoder.feedByte(data[i]) == 1) {
                        FocstimNanopbDecoder::DecodedRpcFrame dec{};
                        if (FocstimNanopbDecoder::decodeRpcPayload(
                                s_usbBridgeDfuDecoder.payload(),
                                s_usbBridgeDfuDecoder.payloadLength(),
                                dec) &&
                            dec.which_message == FocstimNanopbEncoder::kFieldRpcMessageRequest &&
                            dec.which_payload == FocstimNanopbEncoder::kFieldRequestDebugEnterBootloader) {
                            decoded_dfu_request = true;
                        }
                    }
                }
            }

            if (writeUartAll(data, len, 50) && lockState(pdMS_TO_TICKS(5))) {
                g_stats.tx_frames++;
                unlockState();
            }

            // Item 13 & Item 25: If a CRC-valid MOSC_CMD_ENTER_BOOTLOADER frame was sent at 921600 8E1,
            // wait 250 ms for STM32 before_bootloader() VBUS drain (< 6V) and then assert BOOT0=HIGH + NRST pulse.
            if (decoded_dfu_request && !g_stm32InDfuBaud) {
                delay(250);
                enterStm32HardwareBootloader();
            }
        };

        g_usbBridgeMatcher.flushIfTimedOut(now_us, forwardUsbBridgeChunkToStm32);
        // v2.8 Issue #9: Gate timeout flush on authenticated + tcpbridge
        g_tcpBridgeMatcher.flushIfTimedOut(now_us, [tcp_bridge_ok](const uint8_t* data, size_t len) {
            if (tcp_bridge_ok) {
                if (writeUartAll(data, len, 25) && lockState(pdMS_TO_TICKS(5))) {
                    g_stats.tx_frames++;
                    unlockState();
                }
            }
        });

        // In DFU mode, read up to 512 B at once so an entire 258-byte stm32loader write_memory packet
        // (1B length + 256B data + 1B checksum) is read from HWCDC rx_queue and forwarded intact!
        int usb_uart_space = Stm32Serial.availableForWrite();
        uint8_t usb_rx_buf[512];
        size_t max_usb_chunk = g_stm32InDfuBaud
                                   ? sizeof(usb_rx_buf)
                                   : ((usb_uart_space > 0)
                                          ? std::clamp<size_t>(static_cast<size_t>(usb_uart_space), 32u, 128u)
                                          : 64u);
        size_t usb_rx_len = 0;
        while (Serial.available() > 0 && usb_rx_len < max_usb_chunk) {
            usb_rx_buf[usb_rx_len++] = static_cast<uint8_t>(Serial.read());
        }
        if (usb_rx_len > 0) {
            if (g_stm32InDfuBaud && (g_stm32DfuSynced || usb_rx_buf[0] == 0x7Fu)) {
                forwardUsbBridgeChunkToStm32(usb_rx_buf, usb_rx_len);
            } else {
                g_usbBridgeMatcher.feedChunk(
                    usb_rx_buf,
                    usb_rx_len,
                    forwardUsbBridgeChunkToStm32,
                    [](const char* cmd_str) { handleSerialCommand(String(cmd_str), Serial, CommandOrigin::USB_SERIAL, 0); },
                    esp_timer_get_time()
                );
            }
        }

        uint8_t stm_rx_buf[256];
        size_t  stm_rx_len = 0;
        if (lockUart(pdMS_TO_TICKS(5))) {
            while (Stm32Serial.available() > 0 && stm_rx_len < sizeof(stm_rx_buf)) {
                stm_rx_buf[stm_rx_len++] = static_cast<uint8_t>(Stm32Serial.read());
            }
            unlockUart();
        }
        if (stm_rx_len > 0) {
            if (g_stm32InDfuBaud) {
                g_lastUsbBridgeRxMs = millis();
            }
            bool forwarded_to_tcp = false;
            if (tcp_bridge_ok && lockTcp(pdMS_TO_TICKS(10))) {
                // v2.10 Critical C3: Use sendTcpNonBlocking instead of availableForWrite()
                if (sendTcpNonBlocking(g_tcpClient, stm_rx_buf, stm_rx_len, false) > 0) {
                    forwarded_to_tcp = true;
                }
                unlockTcp();
            }
            if (g_stm32InDfuBaud && !g_stm32DfuSynced) {
                for (size_t i = 0; i < stm_rx_len; ++i) {
                    if (stm_rx_buf[i] == 0x79u || stm_rx_buf[i] == 0x1Fu) {
                        g_stm32DfuSynced = true;
                        break;
                    }
                }
            }
            if (!forwarded_to_tcp) {
                Serial.write(stm_rx_buf, stm_rx_len);
                kickUsbCdcTx();
            }
        }

        // v2.8 Issue #14, v2.10 Critical C3 & Audit #4:
        // When !tcp_bridge_ok (e.g. Wi-Fi login from boot before tcpbridge is enabled), parse TCP input directly
        // as text lines so bare `getchallenge` and `auth_hmac` commands succeed and switch to streamer on `hello`!
        if (g_tcpServerStarted && lockTcp(pdMS_TO_TICKS(10))) {
            tcpTxFlush(g_tcpClient);
            if (g_tcpClient && g_tcpClient.connected() && g_tcpClient.available() > 0) {
                uint32_t remote_ip = static_cast<uint32_t>(g_tcpClient.remoteIP());
                if (!tcp_bridge_ok) {
                    NonBlockingTcpPrint nb_out(g_tcpClient, true);
                    while (g_tcpClient.available() > 0) {
                        g_tcpLastActivityMs = now_ms;
                        uint8_t b = static_cast<uint8_t>(g_tcpClient.read());
                        if (b == HdlcX25Codec::kFlagByte) {
                            g_tcpLineBuffer     = "";
                            g_tcpLineOverflowed = false;
                            nb_out.println("{\"type\":\"error\",\"msg\":\"tcp_bridge_disabled\"}");
                            continue;
                        }
                        char c = static_cast<char>(b);
                        if (c == '\n' || c == '\r') {
                            if (g_tcpLineOverflowed) {
                                g_tcpLineBuffer     = "";
                                g_tcpLineOverflowed = false;
                                nb_out.println("{\"type\":\"error\",\"msg\":\"line_too_long\"}");
                            } else if (g_tcpLineBuffer.length() > 0) {
                                handleSerialCommand(g_tcpLineBuffer, nb_out, CommandOrigin::TCP_NETWORK, remote_ip);
                                g_tcpLineBuffer = "";
                            }
                        } else if (!g_tcpLineOverflowed) {
                            if (g_tcpLineBuffer.length() + 1 < 1024) {
                                g_tcpLineBuffer += c;
                            } else {
                                g_tcpLineOverflowed = true;
                                g_tcpLineBuffer     = "";
                            }
                        }
                    }
                } else {
                    int uart_space = Stm32Serial.availableForWrite();
                    size_t max_chunk = (uart_space > 0) ? std::clamp<size_t>(static_cast<size_t>(uart_space), 32u, 128u) : 64u;
                    uint8_t tcp_rx_buf[128];
                    int n_read = g_tcpClient.read(tcp_rx_buf, std::min(max_chunk, sizeof(tcp_rx_buf)));
                    if (n_read > 0) {
                        g_tcpLastActivityMs = now_ms;
                        g_tcpBridgeMatcher.feedChunk(
                            tcp_rx_buf,
                            static_cast<size_t>(n_read),
                            [tcp_bridge_ok](const uint8_t* data, size_t len) {
                                if (tcp_bridge_ok) {
                                    if (writeUartAll(data, len, 25) && lockState(pdMS_TO_TICKS(5))) {
                                        g_stats.tx_frames++;
                                        unlockState();
                                    }
                                }
                            },
                            [remote_ip](const char* cmd_str) {
                                NonBlockingTcpPrint nb_out(g_tcpClient, true);
                                handleSerialCommand(String(cmd_str), nb_out, CommandOrigin::TCP_NETWORK, remote_ip);
                            },
                            esp_timer_get_time()
                        );
                    }
                }
            }
            unlockTcp();
        }
        if (!g_stm32InDfuBaud || (Serial.available() == 0 && Stm32Serial.available() == 0)) {
            vTaskDelay(1);
        }
        return;
    }

    if (g_tcpServerStarted && lockTcp(pdMS_TO_TICKS(10))) {
        tcpTxFlush(g_tcpClient);
        if (g_tcpClient && g_tcpClient.connected()) {
            uint32_t remote_ip = static_cast<uint32_t>(g_tcpClient.remoteIP());
            NonBlockingTcpPrint nb_out(g_tcpClient);
            while (g_tcpClient.available() > 0) {
                g_tcpLastActivityMs = now_ms;
                uint8_t b = static_cast<uint8_t>(g_tcpClient.read());
                if (b == HdlcX25Codec::kFlagByte) {
                    g_tcpLineBuffer     = "";
                    g_tcpLineOverflowed = false;
                    nb_out.println("{\"type\":\"error\",\"msg\":\"raw_hdlc_rejected_in_streamer_mode\"}");
                    continue;
                }
                char c = static_cast<char>(b);
                if (c == '\n' || c == '\r') {
                    if (g_tcpLineOverflowed) {
                        g_tcpLineBuffer     = "";
                        g_tcpLineOverflowed = false;
                        nb_out.println("{\"type\":\"error\",\"msg\":\"line_too_long\"}");
                    } else if (g_tcpLineBuffer.length() > 0) {
                        handleSerialCommand(g_tcpLineBuffer, nb_out, CommandOrigin::TCP_NETWORK, remote_ip);
                        g_tcpLineBuffer = "";
                    }
                } else if (!g_tcpLineOverflowed) {
                    if (g_tcpLineBuffer.length() + 1 < 1024) {
                        g_tcpLineBuffer += c;
                    } else {
                        g_tcpLineOverflowed = true;
                        g_tcpLineBuffer     = "";
                    }
                }
            }
        }
        unlockTcp();
    }

    // v2.8 Issue #4, #19 & v2.9 Issues #6, #11: Independent USB and TCP $HYPNO,telem pushes
    // with non-blocking TCP write check so TCP telemrate or stalled TCP peers never affect USB!
    bool due_usb = (g_usbTelemPeriodMs > 0) &&
                   (static_cast<int32_t>(now_ms - g_lastUsbTelemPushMs) >= static_cast<int32_t>(g_usbTelemPeriodMs));
    bool due_tcp = (g_tcpTelemPeriodMs > 0) &&
                   (static_cast<int32_t>(now_ms - g_lastTcpTelemPushMs) >= static_cast<int32_t>(g_tcpTelemPeriodMs));
    if (due_usb || due_tcp) {
        if (due_usb) g_lastUsbTelemPushMs = now_ms;
        if (due_tcp) g_lastTcpTelemPushMs = now_ms;
        ResolvedMultiOscTargets telem_targets{};
        EspSafetyGatekeeper     telem_gk{};
        BenchTelemetryStats     telem_stats{};
        bool                    send_to_tcp = false;
        if (lockState(pdMS_TO_TICKS(10))) {
            telem_targets                 = g_latestTargets;
            telem_gk                      = g_gatekeeper;
            telem_stats                   = g_stats;
            telem_stats.tx_write_timeouts = g_uartWriteTimeouts.load();
            send_to_tcp                   = g_netPolicy.tcp_authenticated;
            unlockState();

            char telem_line[1024];
            size_t tlen = formatTelemetryJsonLine(telem_targets, telem_gk, telem_stats, telem_line, sizeof(telem_line));
            if (tlen > 0) {
                if (due_usb && Serial.availableForWrite() >= static_cast<int>(tlen)) {
                    Serial.write(reinterpret_cast<const uint8_t*>(telem_line), tlen);
                }
                if (due_tcp && send_to_tcp && lockTcp(pdMS_TO_TICKS(5))) {
                    // v2.10 Critical C3: Send telemetry non-blocking (drop packet on EAGAIN without disconnecting)
                    if (g_tcpTxLen + tlen <= kTcpTxQueueBytes / 2) {
                        (void)tcpTxQueue(g_tcpClient, reinterpret_cast<const uint8_t*>(telem_line), tlen, true);
                    }
                    unlockTcp();
                }
            }
        }
    }

    vTaskDelay(pdMS_TO_TICKS(2));
}

#endif // HOST_NATIVE_TEST
