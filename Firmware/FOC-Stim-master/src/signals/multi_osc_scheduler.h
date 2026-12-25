#ifndef FOCSTIM_MULTI_OSC_SCHEDULER_H
#define FOCSTIM_MULTI_OSC_SCHEDULER_H

#include "complex.h"
#include "vec.h"
#include "axis/simple_axis.h"
#include "signals/fourphase_math.h"
#include "signals/output_limits.h"
#include "signals/output_stage.h"

#include <cstdint>
#include <cstddef>
#include <cmath>
#include <cstring>
#include <algorithm>
#include "foc_utils.h"

// v3.2 Pure Binary Protocol Standalone Enum Definitions (replaces Nanopb focstim_rpc.pb.h)
#ifndef FOCSTIM_RPC_PB_H_INCLUDED
enum focstim_rpc_Errors : uint8_t {
    focstim_rpc_Errors_ERROR_UNKNOWN              = 0,
    focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED = 1,
    focstim_rpc_Errors_ERROR_UNKNOWN_REQUEST      = 2,
    focstim_rpc_Errors_ERROR_POWER_NOT_PRESENT    = 3,
    focstim_rpc_Errors_ERROR_ALREADY_PLAYING      = 4,
    focstim_rpc_Errors_ERROR_INVALID_AXIS_VALUE   = 5
};

enum focstim_rpc_OutputMode : uint8_t {
    focstim_rpc_OutputMode_OUTPUT_UNKNOWN                         = 0,
    focstim_rpc_OutputMode_OUTPUT_THREEPHASE                      = 2,
    focstim_rpc_OutputMode_OUTPUT_FOURPHASE                       = 3,
    focstim_rpc_OutputMode_OUTPUT_FOURPHASE_INDIVIDUAL_ELECTRODES = 4,
    focstim_rpc_OutputMode_OUTPUT_MULTI_OSC_INTERLEAVED           = 5, // Removed in v4: rejected with ERROR_OUTPUT_NOT_SUPPORTED
    focstim_rpc_OutputMode_OUTPUT_MULTI_OSC_SUMMED                = 6
};

enum focstim_rpc_ButtonState : uint8_t {
    focstim_rpc_ButtonState_BUTTON_UNKNOWN = 0,
    focstim_rpc_ButtonState_BUTTON_DOWN    = 1,
    focstim_rpc_ButtonState_BUTTON_UP      = 2
};

enum focstim_rpc_AxisType : uint32_t {
    focstim_rpc_AxisType_AXIS_UNKNOWN                        = 0,
    focstim_rpc_AxisType_AXIS_VOICE_1_AMPLITUDE_AMPS         = 100,
    focstim_rpc_AxisType_AXIS_VOICE_1_CARRIER_FREQUENCY_HZ   = 101,
    focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_FREQUENCY_HZ     = 102,
    focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_WIDTH_IN_CYCLES  = 103,
    focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_RISE_TIME_CYCLES = 104,
    focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_1_POWER      = 105,
    focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_2_POWER      = 106,
    focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_3_POWER      = 107,
    focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_4_POWER      = 108,

    focstim_rpc_AxisType_AXIS_VOICE_2_AMPLITUDE_AMPS         = 110,
    focstim_rpc_AxisType_AXIS_VOICE_2_CARRIER_FREQUENCY_HZ   = 111,
    focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_FREQUENCY_HZ     = 112,
    focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_WIDTH_IN_CYCLES  = 113,
    focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_RISE_TIME_CYCLES = 114,
    focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_1_POWER      = 115,
    focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_2_POWER      = 116,
    focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_3_POWER      = 117,
    focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_4_POWER      = 118,

    focstim_rpc_AxisType_AXIS_VOICE_3_AMPLITUDE_AMPS         = 120,
    focstim_rpc_AxisType_AXIS_VOICE_3_CARRIER_FREQUENCY_HZ   = 121,
    focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_FREQUENCY_HZ     = 122,
    focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_WIDTH_IN_CYCLES  = 123,
    focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_RISE_TIME_CYCLES = 124,
    focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_1_POWER      = 125,
    focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_2_POWER      = 126,
    focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_3_POWER      = 127,
    focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_4_POWER      = 128,

    focstim_rpc_AxisType_AXIS_VOICE_STEER_2ND_HARMONIC_RATIO = 130
};
#endif

static constexpr int    MULTI_OSC_MAX_VOICES                 = 3;
static constexpr int    MULTI_OSC_MAX_BURSTS_PER_WINDOW      = 5;       // v4: up to 5 exact-offset bursts per voice per window (150 Hz voice inside a chained ~35 ms window)
static constexpr size_t MULTI_OSC_MAX_BATCH_AXES             = 32;      // Supports all 28 Multi-Oscillator axes in a single atomic batch
static constexpr size_t MULTI_OSC_CANONICAL_AXIS_COUNT       = 28;      // v3.1: Pure 28 Multi-Oscillator axes (legacy Restim 0..45 axes & calibration/jitter axes removed)
static constexpr float  MULTI_OSC_MAX_PULSE_DURATION_SEC     = 0.035f;  // Stock 35ms cap to prevent UART overflow
static constexpr float  MULTI_OSC_MAX_SUMMED_DUTY            = 0.85f;   // Max single-voice pulse duty before proportional width scaling
static constexpr float  MULTI_OSC_Z_REF_FREQ_HZ              = 1000.0f; // Reference impedance frequency (Hz)
static constexpr float  MULTI_OSC_SUMMED_COALESCE_PHASE      = 0.65f;   // Coalesce voices within due window into a shared summed pulse
static constexpr float  MULTI_OSC_MAX_CARRIER_FREQ_HZ        = 2200.0f; // v3: Extended upper carrier ceiling (Ward & Robertson 1998)
static constexpr float  MULTI_OSC_MAX_2ND_HARMONIC_FREQ_HZ   = 2800.0f; // Allow 2nd-harmonic steering (2*f_c) up to 1400 Hz fundamental (fixes I-2)
static constexpr float  MULTI_OSC_MAX_SCHEDULER_DT_SEC       = 0.100f;  // Clamp post-idle dt_seconds <= 100 ms to prevent phase saturation burst (fixes I-8)
static constexpr float  MULTI_OSC_MIN_PULSE_WIDTH_CYCLES     = 3.0f;    // Issue #7: Minimum 3-cycle burst width for smooth raised-cosine onset
static constexpr float  MULTI_OSC_MIN_PULSE_RISE_CYCLES      = 1.25f;   // v4: 1.25-cycle minimum rise (sharp attack for deep modes; was 2.0)
static constexpr float  MULTI_OSC_RISE_PACK_BASE_CYCLES      = 1.25f;   // v4: packed rise q = (rise - base) * 100, 0..875 (10 bits)
static constexpr float  MULTI_OSC_ELECTRODE_ON_THRESHOLD     = 0.05f;   // Issue #28: Activate electrode above 5% of max weight
static constexpr float  MULTI_OSC_ELECTRODE_OFF_THRESHOLD    = 0.025f;  // Issue #28: Hysteresis off-threshold (2.5% of max weight)

// v3.1/v3.2/v4.3 Packed Binary Protocol (`0xA5` 68 B State, `0xA6` 8 B Control, `0xA7` <= 48 B Telemetry):
// Shared single-source-of-truth header preventing drift between STM32G473RE and ESP32-S3.
#if defined(__has_include)
  #if __has_include("../../../shared/focstim_binary_protocol.h")
    #include "../../../shared/focstim_binary_protocol.h"
  #endif
#endif

#ifndef FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED
#define FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED 1
static constexpr uint8_t MULTI_OSC_BINARY_MAGIC  = 0xA5u;
static constexpr uint8_t MULTI_OSC_CONTROL_MAGIC = 0xA6u;
static constexpr uint8_t MULTI_OSC_TELEM_MAGIC   = 0xA7u;

static constexpr uint8_t MULTI_OSC_FLAG_ARMED          = (1u << 0);
static constexpr uint8_t MULTI_OSC_FLAG_FAST_CUT       = (1u << 1);
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_RISE = (1u << 2); // Item 2: Per-voice pulse_rise_cycles packed in low 10 mantissa bits of pulse_width_cycles
static constexpr uint8_t MULTI_OSC_FLAG_HAS_VOICE_SHAPE = (1u << 3); // v4 engine 2: per-voice shape codes in the low 10 mantissa bits of
                                                                     // pulse_freq_hz and carrier_freq_hz (see MultiOscVoiceShape)
static constexpr uint8_t MULTI_OSC_JITTER_PCT_SHIFT    = 4u;        // Item 5: Bits 4..7 of flags encode inter-pulse interval random % (0..15%)
static constexpr uint8_t MULTI_OSC_JITTER_PCT_MASK     = 0xF0u;

enum MultiOscControlCmd : uint8_t {
    MOSC_CMD_NOP                 = 0,
    MOSC_CMD_GET_CAPABILITIES    = 1,
    MOSC_CMD_SIGNAL_START        = 2, // param_u8 = Stm32OutputMode (6=Summed; 5=Interleaved removed in v4)
    MOSC_CMD_SIGNAL_STOP         = 3,
    MOSC_CMD_LOCK_VOLUME         = 4, // param_u8 = lock (0/1)
    MOSC_CMD_ENTER_BOOTLOADER    = 5,
    MOSC_CMD_FW_VERSION          = 6,
    MOSC_CMD_SET_VOLUME          = 8, // v4: req_id = IEEE-754 float bits of the knob/target fraction 0..1 (host -> knob sync)
    MOSC_CMD_SET_WIFI_IP         = 9, // v4: req_id = IPv4 address (a<<24 | b<<16 | c<<8 | d); 0 = not on Wi-Fi
    MOSC_CMD_SET_VOICE_SHAPE     = 10, // v4: param_u8 bits0..2 = doublet voice mask, bits3..7 = Shannon k code (0 = 1.70,
                                       //     else 1.50 + 0.02 * code, <= 2.00); req_id byte0 = per-pulse floor % (0..90),
                                       //     byte1 = doublet gap in 0.1 ms (20..100), byte2 = chronaxie tau / 5 us
                                       //     (0 = level not in Q0 units), byte3 = smallest electrode area in 0.25 cm2 (0 = 9 cm2)
    MOSC_CMD_SET_LEVEL_CAP       = 11, // v4 engine 2: req_id = float bits of the user's power cap in body amps (per-burst peak bound)
    MOSC_CMD_SET_ELECTRODE_CALIB = 7,  // Item 4: req_id = 4 signed int8_t pad trims in 0.1 dB [-60..+60], param_u8 = center_reduction * 1000 (1..200)
    MOSC_CMD_SET_STANDALONE_PROMPT = 12,
    MOSC_CMD_SET_FIELD_CONFIG    = 13  // v3: param_u8 b0..6 = ellip 0..100, b7 = hand (0=C->B->A, 1=A->B->C); req_id = 4x pad area (0.25 cm2)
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
    MultiOscBinaryVoiceWire voices[MULTI_OSC_MAX_VOICES]; // 3 * 16 B = 48 B
    float                   steer_2nd_harm;   // 4 B (-0.50 .. +0.50)
    uint8_t                 electrodes[MULTI_OSC_MAX_VOICES][4]; // 12 B (0..255 -> 0.0f..1.0f)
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
#endif // !FOCSTIM_BINARY_PROTOCOL_TYPES_DEFINED

/**
 * Sprint 4: STM32 Physical Knob Soft-Start & Immediate Downward Attenuation Controller.
 * - Replaces the binary 0/1 knob_gate switch with a smooth 400 ms raised-cosine soft-start ramp.
 * - Applies immediate (0 ms) downward hardware attenuation whenever the user dials the physical knob down.
 * - Enforces hardware authority by refusing host MOSC_CMD_SET_VOLUME increases above the physical knob.
 */
struct KnobSoftStartController {
    static constexpr float kZeroThreshold   = 0.004f;
    static constexpr float kSoftStartSec    = 0.400f; // 400 ms smooth onset ramp
    // Turn-down attenuation is TRANSIENT: it bridges the ~100-300 ms until the host has lowered its target to the new
    // knob position, then releases. It used to persist until the knob passed its old high-water mark, so a dip to a
    // low knob position followed by turning back up left the output at (low / high) -- near zero -- indefinitely.
    static constexpr float kDownHoldSec     = 0.600f; // hold after the last downward knob movement
    static constexpr float kDownHoldRecover = 0.250f; // then release smoothly back to 1

    float ramp_progress_   = 0.0f;
    float prev_knob_vol_   = 0.0f;
    float down_atten_      = 1.0f;
    float hold_s_          = 0.0f;
    bool  active_          = false;

    void reset() {
        ramp_progress_ = 0.0f;
        prev_knob_vol_ = 0.0f;
        down_atten_    = 1.0f;
        hold_s_        = 0.0f;
        active_        = false;
    }

    // The host has adopted the current knob position (or lowered knob and target together): its commanded level
    // now carries the reduction, so skip the rest of the hold and start releasing the attenuation.
    void host_synced(float knob_vol) {
        (void)knob_vol;
        if (!active_) return;
        hold_s_ = 0.0f;
    }

    // Physical knob authority: host may lower or match the physical knob, never raise output above it.
    static float clamp_host_volume_request(float requested_fraction, float physical_knob_vol) {
        if (!std::isfinite(requested_fraction)) return std::max(0.0f, std::min(1.0f, physical_knob_vol));
        const float req  = std::max(0.0f, std::min(1.0f, requested_fraction));
        const float phys = std::max(0.0f, std::min(1.0f, physical_knob_vol));
        return std::min(req, phys);
    }

    float step(float knob_vol, float dt_sec) {
        const float v  = std::isfinite(knob_vol) ? std::max(0.0f, std::min(1.0f, knob_vol)) : 0.0f;
        const float dt = (std::isfinite(dt_sec) && dt_sec > 0.0f) ? std::min(dt_sec, 0.100f) : 0.0f;

        if (v <= kZeroThreshold) {
            reset();
            return 0.0f;
        }

        if (!active_) {
            active_        = true;
            ramp_progress_ = 0.0f;
            prev_knob_vol_ = v;
            down_atten_    = 1.0f;
            hold_s_        = 0.0f;
        } else if (v < prev_knob_vol_ - 1e-4f) {
            // Immediate 0 ms attenuation proportional to this knob reduction (multiplies across a continuous turn)
            down_atten_ *= std::max(0.0f, std::min(1.0f, v / std::max(prev_knob_vol_, kZeroThreshold)));
            hold_s_ = kDownHoldSec;
        } else if (hold_s_ > 0.0f) {
            hold_s_ = std::max(0.0f, hold_s_ - dt);
        } else if (down_atten_ < 1.0f) {
            down_atten_ = std::min(1.0f, down_atten_ + (dt / kDownHoldRecover));
        }
        prev_knob_vol_ = v;

        ramp_progress_ = std::min(1.0f, ramp_progress_ + (dt / kSoftStartSec));
        const float smooth_ramp = 0.5f * (1.0f - std::cos(3.14159265358979323846f * ramp_progress_));
        return std::max(0.0f, std::min(1.0f, smooth_ramp * down_atten_));
    }
};

// v2.8 Issue #31: Compile-time hardware transformer polarity sign (+1.0f default).
// Note: In streamer mode, the ESP32-S3 also provides a runtime `steersign` (+1/-1) multiplier
// on axis 130 (`AXIS_VOICE_STEER_2ND_HARMONIC_RATIO`). Keep MULTI_OSC_STEER_POLARITY_SIGN at +1.0f
// unless building standalone STM32 firmware for a board with inverted secondary windings.
#ifndef MULTI_OSC_STEER_POLARITY_SIGN
#define MULTI_OSC_STEER_POLARITY_SIGN (+1.0f)
#endif

enum PlayStatus {
    NotPlaying = 0,
    PlayingThreephase = 1, // Deprecated in v3.0 (Restim compatibility removed; returns ERROR_OUTPUT_NOT_SUPPORTED)
    PlayingFourphase = 2,  // Deprecated in v3.0 (Restim compatibility removed; returns ERROR_OUTPUT_NOT_SUPPORTED)
    PlayingMultiOscInterleaved = 3, // Removed in v4 (summed synthesis only); never entered, kept for enum stability
    PlayingMultiOscSummed = 4
};

enum class PlayPulseBranch : uint8_t {
    None = 0,
    Threephase = 1,
    FourphaseStock = 2,
    MultiOscInterleaved = 3,
    MultiOscSummed = 4
};

enum class AxisMoveStatus : uint8_t {
    Ok = 0,
    InvalidAxisValue = 5, // Matches focstim_rpc_Errors_ERROR_INVALID_AXIS_VALUE = 5
    UnknownAxis = 2       // Matches focstim_rpc_Errors_ERROR_UNKNOWN_REQUEST = 2
};

struct MultiOscVoiceParams {
    float amplitude_amps = 0.0f;       // Body-side amplitude in Amps (0..BODY_CURRENT_MAX)
    float carrier_frequency_hz = 800.0f;
    // OUTPUT_MULTI_OSC_SUMMED preserves each voice's independent pulse_frequency_hz, pulse_width_cycles,
    // and pulse_rise_cycles via MultiOscScheduler's per-voice burst phase accumulators and cosine envelopes.
    float pulse_frequency_hz = 50.0f;
    float pulse_width_cycles = 6.0f;
    float pulse_rise_cycles = 3.0f;
    Vec4f electrodes = {1.0f, 1.0f, 0.0f, 0.0f}; // Default: 2-electrode Perineum-Frenulum (A & B)
    float start_offset_seconds = 0.0f;            // First burst start offset inside a summed pulse window
    int   burst_count = 1;                        // v2.9 Issue #10: Number of offset bursts in this window (1..MULTI_OSC_MAX_BURSTS_PER_WINDOW)
    float start_offsets_seconds[MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {};
    float pulse_fall_cycles = 0.0f;               // v4: fall time in carrier cycles (0 = symmetric, fall = rise)
};

// v4/v3 engine 2 per-voice burst shaping (packed into the 0xA5 frame when MULTI_OSC_FLAG_HAS_VOICE_SHAPE is set).
//  pulse_freq_hz low 10 bits: b0 fill role, b1-2 fill count - 1, b3-4 multiplet count - 1,
//                             b5-7 multiplet gap code (2.5 + 0.5 * c ms), b8-9 fall code (0 = = rise, 1 = 1.0, 2 = 0.75, 3 = 1.5 cycles)
//  carrier_freq_hz low 10 bits: b0-2 1/f wander bound (5% steps, 0..35%), b3-4 multiplet contour (0=Flat, 1=Velvet Swell, 2=Teardrop, 3=Pearl),
//                             b5 Catch-Like onset doublet (CIT), b6 accent alternate beats, b7-8 anchor voice index, b9 1/f pink wander flag
enum MultiOscMultipletContour : uint8_t {
    CONTOUR_FLAT         = 0,
    CONTOUR_VELVET_SWELL = 1, // [0.60, 0.85, 1.00]
    CONTOUR_TEARDROP     = 2, // [1.00, 0.78, 0.58]
    CONTOUR_PEARL        = 3  // [0.70, 1.00, 0.70]
};

struct MultiOscVoiceShape {
    bool    fill_role         = false;   // fires only inside its anchor's gaps, phase-locked to the anchor's beats
    uint8_t anchor            = 0;
    uint8_t fill_count        = 1;       // fills per anchor beat (1..4)
    uint8_t multiplet         = 1;       // bursts per beat (1..4)
    float   multiplet_gap_sec = 0.004f;  // SILENT gap between the end of one multiplet burst and the next onset
    float   fall_cycles       = 0.0f;    // 0 = symmetric envelope
    float   jitter            = 0.0f;    // +/- bounded 1/f pink-noise wander excursion (0..0.35, <8% adjacent step)
    uint8_t contour           = CONTOUR_FLAT; // 0=Flat, 1=Velvet Swell, 2=Teardrop, 3=Symmetric Pearl
    bool    cit_onset         = false;   // Catch-Like Inducing Train 5-8 ms onset doublet on Perineum C
    bool    pink_wander       = true;    // 1/f fractal wander (zero random pulse drops)
    float   drop_insert       = 0.0f;    // Deprecated in v3 (kept at 0.0f; random pulse drops eliminated)
    bool    accent_alternate  = false;   // every second beat (and its multiplet) at 1 / 1.15 of the commanded amplitude
};

struct MultiOscProjectedVoice {
    Complex p1 = {};
    Complex p2 = {};
    Complex p3 = {};
    Complex p4 = {};
    Complex v1 = {};
    Complex v2 = {};
    Complex v3 = {};
    Complex v4 = {};
    // Item 11: Per-voice 2nd-harmonic (2*f_v) steering phasors so every active voice
    // receives directional steering gated by its own burst envelope.
    bool    harmonic_active = false;
    float   harmonic_carrier_frequency_hz = 1600.0f;
    Complex h_p1 = {};
    Complex h_p2 = {};
    Complex h_p3 = {};
    Complex h_p4 = {};
    Complex h_v1 = {};
    Complex h_v2 = {};
    Complex h_v3 = {};
    Complex h_v4 = {};
    float carrier_frequency_hz = 800.0f;
    float driving_current_amps = 0.0f;
    float volt_seconds = 0.0f;
    float v_drive = 0.0f;
    float pulse_duration_seconds = 0.008f; // Single burst duration (width_cycles / f_carr, <= 35 ms)
    float rise_duration_seconds = 0.003f;  // Single burst cosine rise duration
    float fall_duration_seconds = 0.0f;    // v4: cosine fall duration (0 = same as rise)
    float start_offset_seconds = 0.0f;     // First burst delay before voice envelope begins inside play_pulse_multi
    int   burst_count = 1;                 // v2.9 Issue #10: Number of offset bursts in this window (1..MULTI_OSC_MAX_BURSTS_PER_WINDOW)
    float start_offsets_seconds[MULTI_OSC_MAX_BURSTS_PER_WINDOW] = {};
    bool active = false;
};

struct MultiOscSummedPlan {
    MultiOscProjectedVoice voices[MULTI_OSC_MAX_VOICES];
    // Dominant voice 2nd-harmonic steering summary (and per-voice harmonics in voices[v].h_p1..4).
    // Item 11: Adding 2nd-harmonic steering preserves full un-attenuated fundamental current unless
    // total channel peak current would exceed max_driving_current or volt-second/v_drive limits bind.
    MultiOscProjectedVoice harmonic_steer_voice = {};
    bool harmonic_mirrored_in_voice2 = false;
    int active_count = 0;
    int dominant_voice_index = 0;
    float scale_factor = 1.0f;         // Uniform conservative scale factor in (0, 1]
    float total_volt_seconds = 0.0f;
    float total_v_drive_requested = 0.0f;
    float total_v_drive_actual = 0.0f;
    float max_channel_peak_cmd_amps = 0.0f;
    float pulse_duration_seconds = 0.008f; // Envelope span = max(start_offsets_seconds[b] + pulse_duration_seconds) across active voices
    float rise_duration_seconds = 0.003f;
};

class MultiOscScheduler {
public:
    using VoiceElectrodeLatchArray = bool[4];

    MultiOscScheduler() {
        reset();
    }

    void reset() {
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            phase_accum_[v]                  = 1.0f; // Ready immediately on start
            summed_voice_width_scale_[v]     = 1.0f;
            summed_voice_width_scale_sum_[v] = 0.0f;
            summed_voice_min_width_scale_[v] = 1.0f;
            summed_voice_burst_count_[v]     = 0;
            summed_voice_shortened_count_[v] = 0;
            for (int c = 0; c < 4; ++c) {
                electrode_active_latch_[v][c] = (c < 2);
            }
        }
        round_robin_cursor_             = 0;
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            pend_n_[v] = 0;
            accent_phase_[v] = false;
            cit_prev_[v] = false;
            pink_prev_[v] = 0.0f;
            for (int o = 0; o < 3; ++o) pink_b_[v][o] = 0.0f;
        }
        for (int c = 0; c < 4; ++c) rms_ms_[c] = 0.0f;
        rng_ = 0x9E3779B9u;
        charge_limit_events_ = 0;
    }

    void reset_summed_width_window() {
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            summed_voice_width_scale_sum_[v] = 0.0f;
            summed_voice_min_width_scale_[v] = 1.0f;
            summed_voice_burst_count_[v]     = 0;
        }
    }

    static PlayPulseBranch classify_play_branch(PlayStatus status) {
        switch (status) {
            case PlayStatus::PlayingThreephase:
                return PlayPulseBranch::Threephase;
            case PlayStatus::PlayingFourphase:
                return PlayPulseBranch::FourphaseStock;
            case PlayStatus::PlayingMultiOscInterleaved:
                return PlayPulseBranch::MultiOscInterleaved;
            case PlayStatus::PlayingMultiOscSummed:
                return PlayPulseBranch::MultiOscSummed;
            case PlayStatus::NotPlaying:
            default:
                return PlayPulseBranch::None;
        }
    }

    static bool is_fourphase_or_multi_osc_active(PlayStatus status) {
        return status == PlayStatus::PlayingFourphase ||
               status == PlayStatus::PlayingMultiOscInterleaved ||
               status == PlayStatus::PlayingMultiOscSummed;
    }

    static bool is_multi_osc_active(PlayStatus status) {
        return status == PlayStatus::PlayingMultiOscInterleaved ||
               status == PlayStatus::PlayingMultiOscSummed;
    }

    static float keepalive_timeout_for_status(PlayStatus status, float stock_timeout_s, float multi_osc_timeout_s) {
        if (status == PlayStatus::PlayingMultiOscInterleaved ||
            status == PlayStatus::PlayingMultiOscSummed) {
            return multi_osc_timeout_s;
        }
        return stock_timeout_s;
    }

    // Item 6 & Issue #5: In Multi-Osc modes, ramp output amplitude linearly to 0.0 once no axis updates
    // have arrived for > ramp_start_s (250 ms), reaching 0.0 within ramp_duration_s (150 ms).
    static float compute_watchdog_attenuation(
        PlayStatus status,
        float time_since_last_axis_sec,
        float ramp_start_s = 0.25f,
        float ramp_duration_s = 0.15f
    ) {
        if (status != PlayStatus::PlayingMultiOscInterleaved &&
            status != PlayStatus::PlayingMultiOscSummed) {
            return 1.0f;
        }
        if (!std::isfinite(time_since_last_axis_sec) || time_since_last_axis_sec <= ramp_start_s) {
            return 1.0f;
        }
        if (ramp_duration_s <= 1e-6f) {
            return 0.0f;
        }
        float progress = (time_since_last_axis_sec - ramp_start_s) / ramp_duration_s;
        return std::clamp(1.0f - progress, 0.0f, 1.0f);
    }

    // v3.1 Performance Optimization: Direct O(1) index mapping for the pure 28-axis Multi-Oscillator table
    // (Indices 0..8 = Voice 1 [100..108], 9..17 = Voice 2 [110..118], 18..26 = Voice 3 [120..128], 27 = Steer [130]).
    // The 6 unused Restim calibration/jitter axes (24, 41..45) have been removed.
    static inline int canonical_axis_index(uint32_t axis_id) {
        if (axis_id >= 100u && axis_id <= 108u) return static_cast<int>(0u + (axis_id - 100u));
        if (axis_id >= 110u && axis_id <= 118u) return static_cast<int>(9u + (axis_id - 110u));
        if (axis_id >= 120u && axis_id <= 128u) return static_cast<int>(18u + (axis_id - 120u));
        if (axis_id == 130u) return 27;
        return -1;
    }

    static inline SimpleAxis* find_axis_fast(SimpleAxis* axes, int num_axes, uint32_t axis_id) {
        if (axes == nullptr || num_axes <= 0) return nullptr;
        int fast_idx = canonical_axis_index(axis_id);
        if (fast_idx >= 0 && fast_idx < num_axes && axes[fast_idx].id == axis_id) {
            return &axes[fast_idx];
        }
        for (int i = 0; i < num_axes; ++i) {
            if (axes[i].id == axis_id) {
                return &axes[i];
            }
        }
        return nullptr;
    }

    static inline float derive_pulse_rise_cycles(float pulse_width_cycles) {
        float w = std::isfinite(pulse_width_cycles)
                      ? std::clamp(pulse_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f)
                      : 6.0f;
        return std::clamp(w * 0.45f, MULTI_OSC_MIN_PULSE_RISE_CYCLES, 10.0f);
    }

    // Item 2: Losslessly pack/unpack independent per-voice pulse_width_cycles (3.00..20.00) and
    // pulse_rise_cycles (2.00..10.00 in 0.01-cycle steps, 0..800) inside the 32-bit IEEE-754 float
    // field `MultiOscBinaryVoiceWire::pulse_width_cycles` without increasing the 68 B wire packet size.
    static inline float pack_voice_width_and_rise(float pulse_width_cycles, float pulse_rise_cycles) {
        float w = std::isfinite(pulse_width_cycles)
                      ? std::clamp(pulse_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f)
                      : 6.0f;
        float max_r = std::max(MULTI_OSC_MIN_PULSE_RISE_CYCLES, std::min(10.0f, w * 0.5f));
        float r = (std::isfinite(pulse_rise_cycles) && pulse_rise_cycles > 0.0f)
                      ? std::clamp(pulse_rise_cycles, MULTI_OSC_MIN_PULSE_RISE_CYCLES, max_r)
                      : std::clamp(derive_pulse_rise_cycles(w), MULTI_OSC_MIN_PULSE_RISE_CYCLES, max_r);
        uint32_t q = static_cast<uint32_t>(std::clamp((r - MULTI_OSC_RISE_PACK_BASE_CYCLES) * 100.0f + 0.5f, 0.0f, 875.0f));
        uint32_t bits = 0;
        std::memcpy(&bits, &w, sizeof(uint32_t));
        bits = (bits & ~0x3FFu) | (q & 0x3FFu);
        float packed = w;
        std::memcpy(&packed, &bits, sizeof(float));
        return packed;
    }

    static inline void unpack_voice_width_and_rise(
        float packed_width_cycles,
        bool has_packed_rise,
        float* out_width_cycles,
        float* out_rise_cycles
    ) {
        if (!std::isfinite(packed_width_cycles)) {
            if (out_width_cycles) *out_width_cycles = 6.0f;
            if (out_rise_cycles)  *out_rise_cycles  = 2.7f;
            return;
        }
        if (!has_packed_rise) {
            float w = std::clamp(packed_width_cycles, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f);
            if (out_width_cycles) *out_width_cycles = w;
            if (out_rise_cycles)  *out_rise_cycles  = derive_pulse_rise_cycles(w);
            return;
        }
        uint32_t bits = 0;
        std::memcpy(&bits, &packed_width_cycles, sizeof(uint32_t));
        uint32_t q = bits & 0x3FFu;
        uint32_t w_bits = bits & ~0x3FFu;
        float w_raw = packed_width_cycles;
        std::memcpy(&w_raw, &w_bits, sizeof(float));
        float w = std::clamp(std::round(w_raw * 100.0f) * 0.01f, MULTI_OSC_MIN_PULSE_WIDTH_CYCLES, 20.0f);
        float max_r = std::max(MULTI_OSC_MIN_PULSE_RISE_CYCLES, std::min(10.0f, w * 0.5f));
        float r = (q <= 875u)
                      ? std::clamp(MULTI_OSC_RISE_PACK_BASE_CYCLES + static_cast<float>(q) * 0.01f, MULTI_OSC_MIN_PULSE_RISE_CYCLES, max_r)
                      : derive_pulse_rise_cycles(w);
        if (out_width_cycles) *out_width_cycles = w;
        if (out_rise_cycles)  *out_rise_cycles  = r;
    }

    // v4 engine 2: voice shape <-> low 10 mantissa bits of pulse_freq_hz / carrier_freq_hz (value error < 0.1 Hz)
    static inline float pack_low10(float value, uint32_t code) {
        uint32_t bits = 0;
        std::memcpy(&bits, &value, sizeof(bits));
        bits = (bits & ~0x3FFu) | (code & 0x3FFu);
        float out = value;
        std::memcpy(&out, &bits, sizeof(out));
        return out;
    }
    static inline float strip_low10(float packed, uint32_t* out_code) {
        uint32_t bits = 0;
        std::memcpy(&bits, &packed, sizeof(bits));
        if (out_code) *out_code = bits & 0x3FFu;
        bits &= ~0x3FFu;
        float out = packed;
        std::memcpy(&out, &bits, sizeof(out));
        return out;
    }
    static inline uint32_t shape_pf_code(const MultiOscVoiceShape& sh) {
        const uint32_t fills = static_cast<uint32_t>(std::clamp<int>(sh.fill_count, 1, 4) - 1);
        const uint32_t mult  = static_cast<uint32_t>(std::clamp<int>(sh.multiplet, 1, 4) - 1);
        const uint32_t gap   = static_cast<uint32_t>(std::clamp(std::lround((sh.multiplet_gap_sec * 1000.0f - 2.5f) / 0.5f), 0L, 7L));
        uint32_t fall = 0u;
        if (sh.fall_cycles > 0.01f) fall = (sh.fall_cycles < 0.875f) ? 2u : ((sh.fall_cycles < 1.25f) ? 1u : 3u);
        return (sh.fill_role ? 1u : 0u) | (fills << 1) | (mult << 3) | (gap << 5) | (fall << 8);
    }
    static inline uint32_t shape_cf_code(const MultiOscVoiceShape& sh) {
        const uint32_t jit     = static_cast<uint32_t>(std::clamp(std::lround(sh.jitter / 0.05f), 0L, 7L));
        const uint32_t contour = static_cast<uint32_t>(sh.contour & 3u);
        const uint32_t cit     = sh.cit_onset ? (1u << 5) : 0u;
        const uint32_t acc     = sh.accent_alternate ? (1u << 6) : 0u;
        const uint32_t anc     = static_cast<uint32_t>(sh.anchor & 3u) << 7;
        const uint32_t pink    = sh.pink_wander ? (1u << 9) : 0u;
        return jit | (contour << 3) | cit | acc | anc | pink;
    }
    static inline MultiOscVoiceShape decode_shape(uint32_t pf_code, uint32_t cf_code) {
        MultiOscVoiceShape sh{};
        sh.fill_role         = (pf_code & 1u) != 0;
        sh.fill_count        = static_cast<uint8_t>(((pf_code >> 1) & 3u) + 1u);
        sh.multiplet         = static_cast<uint8_t>(((pf_code >> 3) & 3u) + 1u);
        sh.multiplet_gap_sec = (2.5f + 0.5f * static_cast<float>((pf_code >> 5) & 7u)) * 0.001f;
        static constexpr float kFall[4] = {0.0f, 1.0f, 0.75f, 1.5f};
        sh.fall_cycles       = kFall[(pf_code >> 8) & 3u];
        sh.jitter            = 0.05f * static_cast<float>(cf_code & 7u);
        sh.contour           = static_cast<uint8_t>((cf_code >> 3) & 3u);
        sh.cit_onset         = ((cf_code >> 5) & 1u) != 0;
        sh.drop_insert       = 0.0f; // v3: random pulse drops eliminated
        sh.accent_alternate  = ((cf_code >> 6) & 1u) != 0;
        sh.anchor            = static_cast<uint8_t>(std::min<uint32_t>((cf_code >> 7) & 3u, 2u));
        sh.pink_wander       = ((cf_code >> 9) & 1u) != 0 || (sh.jitter > 0.0f);
        return sh;
    }

    // Item 5: Pack/unpack inter-pulse pause random dither fraction (0.00..0.15 -> 0..15%) in flags bits 4..7
    static inline uint8_t pack_interval_random_flags(uint8_t base_flags, float random_fraction) {
        if (!std::isfinite(random_fraction) || random_fraction <= 0.0f) {
            return static_cast<uint8_t>(base_flags & ~MULTI_OSC_JITTER_PCT_MASK);
        }
        uint32_t pct = static_cast<uint32_t>(std::clamp(random_fraction * 100.0f + 0.5f, 0.0f, 15.0f));
        return static_cast<uint8_t>((base_flags & ~MULTI_OSC_JITTER_PCT_MASK) | ((pct & 0x0Fu) << MULTI_OSC_JITTER_PCT_SHIFT));
    }

    static inline float unpack_interval_random_fraction(uint8_t flags) {
        uint32_t pct = (static_cast<uint32_t>(flags & MULTI_OSC_JITTER_PCT_MASK) >> MULTI_OSC_JITTER_PCT_SHIFT) & 0x0Fu;
        return static_cast<float>(pct) * 0.01f;
    }

    static void set_global_pulse_interval_random(float random_fraction);
    static float get_global_pulse_interval_random();

    // v4 voice shaping (MOSC_CMD_SET_VOICE_SHAPE):
    //  - per-pulse floor: a firing voice is lifted to >= floor x the commanded level (sum of all voice currents),
    //    so a solo burst is not left at its 25-35 % share; overlapping bursts are still bounded to the level.
    //  - doublet: a flagged voice fires a second, phase-locked burst `gap` after the end of each primary burst.
    static void set_global_voice_shape(float pulse_floor_frac, uint8_t doublet_mask, float doublet_gap_sec);
    static float get_global_pulse_floor();
    static uint8_t get_global_doublet_mask();
    static float get_global_doublet_gap_sec();
    static MultiOscBinaryControlPacket encode_voice_shape_control_packet(float pulse_floor_frac, uint8_t doublet_mask,
                                                                         float doublet_gap_sec);
    static bool apply_voice_shape_control_packet(const MultiOscBinaryControlPacket& pkt);

    // v4/v3 engine 2 globals (frame shape flag, chronaxie / electrode safety parameters, user power cap, 3P field config)
    static void set_global_safety_params(float tau_sec, float area_cm2, float shannon_k);
    static float get_global_tau_sec();          // 0 = commanded currents are plain mA (no Q0 carrier compensation)
    static float get_global_area_cm2();
    static float get_global_shannon_k();
    static float charge_limit_coulomb();        // sqrt(10^k * A) uC (v3: Q_phys = I / (pi * f) per half-cycle)
    static float charge_limit_coulomb_for_pad(int ch); // Site-specific Shannon charge limit using A_eff[ch]
    static float rms_limit_amps(float carrier_hz); // IEC 60601-2-10 figures, scaled down below 2 cm2
    static float rms_limit_amps_for_pad(int ch, float carrier_hz);
    static void set_global_field_config(float ellipticity, bool handedness_abc, const float pad_areas_cm2[4]);
    static float get_global_carrier_ellipticity();
    static bool  get_global_carrier_handedness_abc();
    static float get_global_pad_area_cm2(int ch);
    static MultiOscBinaryControlPacket encode_field_config_control_packet(
        float ellipticity, bool handedness_abc, const float pad_areas_cm2[4]);
    static bool apply_field_config_control_packet(const MultiOscBinaryControlPacket& pkt);
    static void set_global_level_cap_amps(float cap_amps);
    static float get_global_level_cap_amps();
    static bool apply_level_cap_control_packet(const MultiOscBinaryControlPacket& pkt);
    static MultiOscBinaryControlPacket encode_level_cap_control_packet(float cap_amps);
    static bool get_global_shape_active();
    static void set_global_shape_active(bool active);
    static MultiOscVoiceShape get_global_voice_shape(int v);
    static void set_global_voice_shape_for(int v, const MultiOscVoiceShape& sh);

    // v4 engine 2: event scheduler. Every call fires AT MOST ONE burst (anchor beat, multiplet follower, phase-locked
    // gap fill, inserted beat or a free texture voice), so each burst is its own play_pulse window separated by its
    // exact silent gap; bursts never overlap (a free voice that comes due during another burst waits for its end).
    int step_event_scheduler(
        const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
        float dt_seconds,
        MultiOscVoiceParams out_scheduled_voices[MULTI_OSC_MAX_VOICES],
        float* out_next_total_duration_sec = nullptr
    );

    // v4 invariant 8: rolling (1 s) rms current per electrode. Returns the scale (<= 1) to apply to this plan so no
    // electrode's 1-s rms exceeds rms_limit_amps(), and records the (scaled) energy.
    float rms_limit_step(const MultiOscSummedPlan& plan, float dt_since_last_sec, float drv_per_body_ratio);
    static void scale_plan(MultiOscSummedPlan& plan, float scale);
    uint32_t get_charge_limit_events() const { return charge_limit_events_; }
    static uint32_t get_global_charge_limit_events();
    static uint32_t get_global_carrier_adapt_events();

    // Item 4: Per-electrode dB calibration trims (calib_4a..4d in [-6.0..+6.0 dB]) & center reduction (0.001..0.200)
    static MultiOscBinaryControlPacket encode_electrode_calib_control_packet(
        Vec4f calib_db,
        float reduction_in_center = 0.14f,
        uint8_t flags = 0
    );
    static bool apply_electrode_calib_control_packet(const MultiOscBinaryControlPacket& pkt);
    static void set_global_electrode_calibration(Vec4f calib_db, float reduction_in_center = 0.14f);
    static Vec4f get_global_electrode_calib_db();
    static float get_global_center_reduction();

    // Item 6: Conditional alternate-pulse pi polarity toggle when 2nd-harmonic steering is inactive (|steer| <= 0.01f)
    static inline float advance_pulse_start_angle(
        float prev_random_angle,
        float steer_2nd_harmonic_ratio,
        bool* io_polarity
    ) {
        float next_angle = _normalizeAngle(prev_random_angle + (_2PI * 9.0f / 557.0f));
        const bool steering_active = std::isfinite(steer_2nd_harmonic_ratio) &&
                                     (std::abs(steer_2nd_harmonic_ratio) > 0.01f);
        if (io_polarity != nullptr) {
            if (steering_active) {
                *io_polarity = false;
            } else {
                *io_polarity = !(*io_polarity);
            }
        }
        return next_angle;
    }

    // Issue #28 & v2.8 Issue #27: Shared 2-, 3-, and 4-electrode zero-sum projection with 5% activation threshold
    // and per-channel hysteresis state (`io_active_latch[4]`) so weights ramping near zero
    // (e.g. (1, 1, 0.01, 0)) do not abruptly switch topology between 2-, 3-, and 4-electrode projection.
    static ComplexFourphasePoints project_voice_electrodes(
        float driving_current_amps,
        Vec4f electrodes,
        Vec4f calibration_db,
        float reduction_in_center,
        bool flip_polarity,
        float start_angle,
        bool* io_active_latch = nullptr
    );

    bool* get_electrode_latch(int v) {
        return (v >= 0 && v < MULTI_OSC_MAX_VOICES) ? electrode_active_latch_[v] : nullptr;
    }

    VoiceElectrodeLatchArray* get_electrode_latch_table() {
        return electrode_active_latch_;
    }

    static AxisMoveStatus apply_axis_move_to(
        SimpleAxis* axes,
        int num_axes,
        uint32_t axis_id,
        float value,
        uint32_t interval_ms,
        uint32_t now_ms,
        bool* out_keepalive_reset = nullptr
    );

    static AxisMoveStatus apply_axis_batch_move_to(
        SimpleAxis* axes,
        int num_axes,
        const uint32_t* axis_ids,
        const float* values,
        size_t entry_count,
        uint32_t shared_interval_ms,
        uint32_t now_ms,
        bool* out_keepalive_reset = nullptr
    );

    // v3.1 Binary Fast-Path: Validates and applies a 68 B MultiOscBinaryStatePacket in O(1) (< 3 us),
    // deriving pulse_rise_cycles on the STM32 and unscaling uint8_t electrode weights.
    static AxisMoveStatus apply_binary_state_packet(
        SimpleAxis* axes,
        int num_axes,
        const MultiOscBinaryStatePacket& pkt,
        uint32_t now_ms,
        bool* out_keepalive_reset = nullptr,
        bool* out_fast_cut_triggered = nullptr
    );

    // Phase 2 Multi-Rate Burst Coalescence Scheduler for OUTPUT_MULTI_OSC_SUMMED
    // (v2.9 Issues #10 & #21: multi-burst start offsets per voice & tightened coalescing window)
    int step_summed_burst_scheduler(
        const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
        float dt_seconds,
        MultiOscVoiceParams out_scheduled_voices[MULTI_OSC_MAX_VOICES],
        float* out_next_total_duration_sec = nullptr,
        float* out_combined_duty_cycle = nullptr,
        float* out_width_scale = nullptr,
        float coalesce_threshold = MULTI_OSC_SUMMED_COALESCE_PHASE
    );

    // Issue #17 & v2.8 Issue #13 telemetry accessors
    float get_summed_voice_width_scale(int v) const {
        return (v >= 0 && v < MULTI_OSC_MAX_VOICES) ? summed_voice_width_scale_[v] : 1.0f;
    }
    float get_summed_voice_avg_width_scale(int v) const {
        if (v < 0 || v >= MULTI_OSC_MAX_VOICES) return 1.0f;
        return (summed_voice_burst_count_[v] > 0)
                   ? (summed_voice_width_scale_sum_[v] / static_cast<float>(summed_voice_burst_count_[v]))
                   : summed_voice_width_scale_[v];
    }
    float get_summed_voice_min_width_scale(int v) const {
        if (v < 0 || v >= MULTI_OSC_MAX_VOICES) return 1.0f;
        return (summed_voice_burst_count_[v] > 0) ? summed_voice_min_width_scale_[v] : summed_voice_width_scale_[v];
    }
    float get_summed_worst_min_width_scale() const {
        float wmin = 1.0f;
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            wmin = std::min(wmin, get_summed_voice_min_width_scale(v));
        }
        return wmin;
    }
    uint32_t get_summed_shortened_count(int v) const {
        return (v >= 0 && v < MULTI_OSC_MAX_VOICES) ? summed_voice_shortened_count_[v] : 0u;
    }

    static MultiOscSummedPlan plan_summed_pulse(
        const MultiOscVoiceParams voices[MULTI_OSC_MAX_VOICES],
        Vec4f calibration_db,
        float reduction_in_center,
        float encoder_volume,
        float max_body_current_amps,
        float steer_2nd_harmonic_ratio,
        float base_random_angle,
        Complex z1_ref, Complex z2_ref, Complex z3_ref, Complex z4_ref,
        float z_ref_frequency_hz,
        OutputLimits limits,
        OutputStage stage,
        bool (*io_voice_electrode_latch)[4] = nullptr,
        float commanded_level_body_amps = -1.0f,   // v4: sum of ALL voices' commanded currents (< 0: firing voices only)
        float pulse_floor_frac = 0.0f              // v4: per-pulse floor (fraction of the commanded level)
    );

private:
    float    phase_accum_[MULTI_OSC_MAX_VOICES];
    float    summed_voice_width_scale_[MULTI_OSC_MAX_VOICES];
    float    summed_voice_width_scale_sum_[MULTI_OSC_MAX_VOICES];
    float    summed_voice_min_width_scale_[MULTI_OSC_MAX_VOICES];
    uint32_t summed_voice_burst_count_[MULTI_OSC_MAX_VOICES];
    uint32_t summed_voice_shortened_count_[MULTI_OSC_MAX_VOICES];
    bool     electrode_active_latch_[MULTI_OSC_MAX_VOICES][4];
    int      round_robin_cursor_;

    // v4 engine 2 event scheduler state
    static constexpr int kMaxPending = 8;
    float    pend_wait_[MULTI_OSC_MAX_VOICES][kMaxPending];
    float    pend_gain_[MULTI_OSC_MAX_VOICES][kMaxPending];
    int      pend_n_[MULTI_OSC_MAX_VOICES];
    bool     accent_phase_[MULTI_OSC_MAX_VOICES];
    bool     cit_prev_[MULTI_OSC_MAX_VOICES];
    float    pink_b_[MULTI_OSC_MAX_VOICES][3];
    float    pink_prev_[MULTI_OSC_MAX_VOICES];
    uint32_t rng_;
    float    rms_ms_[4];          // exponentially averaged I^2 per electrode (body amps^2), 1 s time constant
    uint32_t charge_limit_events_;
    float rand_pm1() {            // uniform in [-1, 1]
        rng_ ^= rng_ << 13; rng_ ^= rng_ >> 17; rng_ ^= rng_ << 5;
        return static_cast<float>(rng_ & 0xFFFFFFu) / 8388607.5f - 1.0f;
    }
    // v3: Bounded 1/f fractal pink-noise interval wander (< 8% adjacent-beat step, zero random drops)
    float next_pink_wander(int v, float max_jit) {
        if (v < 0 || v >= MULTI_OSC_MAX_VOICES || max_jit <= 1e-4f) return 0.0f;
        const float w = rand_pm1();
        pink_b_[v][0] = 0.997f * pink_b_[v][0] + w * 0.029917f;
        pink_b_[v][1] = 0.985f * pink_b_[v][1] + w * 0.032526f;
        pink_b_[v][2] = 0.950f * pink_b_[v][2] + w * 0.048176f;
        const float raw = std::clamp((pink_b_[v][0] + pink_b_[v][1] + pink_b_[v][2] + w * 0.02f) * 3.2f, -1.0f, 1.0f);
        const float target = raw * std::clamp(max_jit, 0.0f, 0.35f);
        const float step   = std::clamp(target - pink_prev_[v], -0.075f, +0.075f); // strictly < 8% adjacent-beat step
        pink_prev_[v]      = std::clamp(pink_prev_[v] + step, -max_jit, max_jit);
        return pink_prev_[v];
    }
    void push_pending(int v, float wait, float gain) {
        if (v < 0 || v >= MULTI_OSC_MAX_VOICES || pend_n_[v] >= kMaxPending) return;
        pend_wait_[v][pend_n_[v]] = wait;
        pend_gain_[v][pend_n_[v]] = gain;
        pend_n_[v]++;
    }
};

#endif // FOCSTIM_MULTI_OSC_SCHEDULER_H
