#include "protobuf_api.h"
#include "signals/multi_osc_scheduler.h"

#include "HDLC.h"
#include "CRC16_CCITT.h"

#ifdef ARDUINO
#include <Arduino.h>
#else
#include <cstddef>
#include <cstdint>
extern "C" uint32_t millis();
extern "C" uint32_t micros();
struct NativeSerialShim {
    int available() { return 0; }
    int16_t read() { return -1; }
    size_t write(uint8_t) { return 1; }
};
extern NativeSerialShim Serial;
#endif
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <cmath>
#include <algorithm>

#include "bsp/bsp.h"
#include "bsp/bootloader.h"

// v3.2 Firmware API version constants (replaces Nanopb focstim_rpc.pb.h constants)
// Version constants defined in protobuf_api.h / bsp.h

static inline int available_bytes() {
#if defined(ARDUINO) && defined(BOARD_FOCSTIM_V4)
    return BSP_UartRxAvailable();
#else
    return Serial.available();
#endif
}

int16_t read_byte() {
#if defined(ARDUINO) && defined(BOARD_FOCSTIM_V4)
    return BSP_UartRxRead();
#else
    return Serial.read();
#endif
};
void write_byte(uint8_t ch) {
    Serial.write(ch);
};
HDLC<read_byte, write_byte, 128, CRC16_CCITT> hdlc;

ProtobufAPI::ProtobufAPI()
    : simple(nullptr),
      simple_num(0)
{
}

void ProtobufAPI::init()
{
}

void ProtobufAPI::set_simple_axis(SimpleAxis *axis, int num_axis)
{
    simple = axis;
    simple_num = num_axis;
}

bool ProtobufAPI::process_incoming_messages() {
    bool any_frames_received = false;
    time_since_last_axis_command.step();

    // First execute any 8-byte binary control packets that arrived during mid-pulse polling
    MultiOscBinaryControlPacket staged_pkt{};
    while (pop_staged_control_packet(staged_pkt)) {
        handle_control_packet(staged_pkt);
        any_frames_received = true;
    }

    while (available_bytes()) {
        int retv = hdlc.receive();
        if (retv > 0) {
            handle_frame(hdlc.data, hdlc.len, false);
            any_frames_received = true;
        }
    }
    return any_frames_received;
}

bool ProtobufAPI::process_incoming_messages_mid_pulse() {
    bool any_frames_received = false;
    time_since_last_axis_command.step();
    // Bounded byte drain (<= 96 bytes per poll) so mid-pulse polling takes < 8 us even under burst traffic
    int max_bytes = 96;
    while (max_bytes-- > 0 && available_bytes()) {
        int retv = hdlc.receive();
        if (retv > 0) {
            handle_frame(hdlc.data, hdlc.len, true);
            any_frames_received = true;
            if (fast_cut_requested_) {
                break;
            }
        }
    }
    return any_frames_received;
}

void ProtobufAPI::transmit_binary_packet(const void *pkt, size_t len)
{
    if (pkt == nullptr || len == 0) return;
    hdlc.transmitBlock(reinterpret_cast<const uint8_t*>(pkt), len);
}

uint8_t build_cap_flags(ProtobufAPI *api, bool is_boot)
{
    uint8_t flags = 0;
    if (api->capability_threephase())    flags |= MOSC_CAP_THREEPHASE;
    if (api->capability_fourphase())     flags |= MOSC_CAP_FOURPHASE;
    if (api->capability_battery())       flags |= MOSC_CAP_BATTERY;
    if (api->capability_device_volume()) flags |= MOSC_CAP_DEVICE_VOLUME;
    if (api->capability_lsm6dsox())      flags |= MOSC_CAP_LSM6DSOX;
    if (api->capability_multi_osc())     flags |= MOSC_CAP_MULTI_OSC;
    if (is_boot)                         flags |= MOSC_CAP_IS_BOOT_NOTIF;
    return flags;
}

void ProtobufAPI::transmit_ack_caps_response(uint8_t orig_cmd, focstim_rpc_Errors errorcode, uint32_t id)
{
    MultiOscBinaryAckCapsPacket pkt{};
    pkt.magic       = MULTI_OSC_TELEM_MAGIC;
    pkt.type        = MOSC_TELEM_ACK_CAPS;
    pkt.orig_cmd    = orig_cmd;
    pkt.error_code  = static_cast<uint8_t>(errorcode);
    pkt.req_id      = id;
    pkt.cap_flags   = build_cap_flags(this, orig_cmd == MOSC_CMD_NOP);
    pkt.fw_major    = kFocstimFwVersionMajor;
    pkt.fw_minor    = kFocstimFwVersionMinor;
    pkt.fw_revision = kFocstimFwVersionRevision;
    pkt.max_amps    = BODY_CURRENT_MAX;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_boot()
{
    transmit_ack_caps_response(MOSC_CMD_NOP, FOCSTIM_RPC_OK, 0);
}

void ProtobufAPI::transmit_notification_device_volume(float value, bool locked)
{
    MultiOscBinaryInputEventPacket pkt{};
    pkt.magic        = MULTI_OSC_TELEM_MAGIC;
    pkt.type         = MOSC_TELEM_INPUT_EVENT;
    pkt.sub_type     = 0; // DeviceVolume
    pkt.state_flag   = locked ? 1u : 0u;
    pkt.volume       = value;
    pkt.timestamp_ms = millis();
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_currents(
    float rms_a, float rms_b, float rms_c, float rms_d,
    float peak_a, float peak_b, float peak_c, float peak_d,
    float output_power, float output_power_skin,
    float peak_cmd)
{
    MultiOscBinaryCurrentsPacket pkt{};
    pkt.magic             = MULTI_OSC_TELEM_MAGIC;
    pkt.type              = MOSC_TELEM_CURRENTS;
    pkt.sub_type          = 0;
    pkt.reserved          = 0;
    pkt.rms_amps[0]       = rms_a;
    pkt.rms_amps[1]       = rms_b;
    pkt.rms_amps[2]       = rms_c;
    pkt.rms_amps[3]       = rms_d;
    pkt.peak_amps[0]      = peak_a;
    pkt.peak_amps[1]      = peak_b;
    pkt.peak_amps[2]      = peak_c;
    pkt.peak_amps[3]      = peak_d;
    pkt.output_power      = output_power;
    pkt.output_power_skin = output_power_skin;
    pkt.peak_cmd          = peak_cmd;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_output_resistance(
    float resistance_a, float reluctance_a,
    float resistance_b, float reluctance_b,
    float resistance_c, float reluctance_c,
    float resistance_d, float reluctance_d)
{
    MultiOscBinaryImpedancePacket pkt{};
    pkt.magic             = MULTI_OSC_TELEM_MAGIC;
    pkt.type              = MOSC_TELEM_IMPEDANCE;
    pkt.is_skin           = 0; // Coil output resistance
    pkt.reserved          = 0;
    pkt.resistance_ohm[0] = resistance_a;
    pkt.resistance_ohm[1] = resistance_b;
    pkt.resistance_ohm[2] = resistance_c;
    pkt.resistance_ohm[3] = resistance_d;
    pkt.reactance_ohm[0]  = reluctance_a;
    pkt.reactance_ohm[1]  = reluctance_b;
    pkt.reactance_ohm[2]  = reluctance_c;
    pkt.reactance_ohm[3]  = reluctance_d;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_skin_resistance(
    float resistance_a, float reluctance_a,
    float resistance_b, float reluctance_b,
    float resistance_c, float reluctance_c,
    float resistance_d, float reluctance_d)
{
    MultiOscBinaryImpedancePacket pkt{};
    pkt.magic             = MULTI_OSC_TELEM_MAGIC;
    pkt.type              = MOSC_TELEM_IMPEDANCE;
    pkt.is_skin           = 1; // High-side skin resistance
    pkt.reserved          = 0;
    pkt.resistance_ohm[0] = resistance_a;
    pkt.resistance_ohm[1] = resistance_b;
    pkt.resistance_ohm[2] = resistance_c;
    pkt.resistance_ohm[3] = resistance_d;
    pkt.reactance_ohm[0]  = reluctance_a;
    pkt.reactance_ohm[1]  = reluctance_b;
    pkt.reactance_ohm[2]  = reluctance_c;
    pkt.reactance_ohm[3]  = reluctance_d;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_signal_stats(
    float actual_pulse_frequency, float v_drive,
    float transformer_utilization, float voltage_utilization)
{
    MultiOscBinarySignalStatsPacket pkt{};
    pkt.magic                   = MULTI_OSC_TELEM_MAGIC;
    pkt.type                    = MOSC_TELEM_SIGNAL_STATS;
    pkt.sub_type                = 0;
    pkt.reserved                = 0;
    pkt.actual_pulse_frequency  = actual_pulse_frequency;
    pkt.v_drive                 = v_drive;
    pkt.transformer_utilization = transformer_utilization;
    pkt.voltage_utilization     = voltage_utilization;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_system_stats(
    float temp_stm32, float v_sys_min, float v_ref,
    float v_boost_min, float boost_duty_cycle,
    float v_sys_max, float v_boost_max)
{
    MultiOscBinarySystemStatsPacket pkt{};
    pkt.magic            = MULTI_OSC_TELEM_MAGIC;
    pkt.type             = MOSC_TELEM_SYSTEM_STATS;
    pkt.sub_type         = 0;
    pkt.reserved         = 0;
    pkt.temp_stm32       = temp_stm32;
    pkt.v_sys_min        = v_sys_min;
    pkt.v_ref            = v_ref;
    pkt.v_boost_min      = v_boost_min;
    pkt.boost_duty_cycle = boost_duty_cycle;
    pkt.v_sys_max        = v_sys_max;
    pkt.v_boost_max      = v_boost_max;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_battery(
    float voltage, float soc, float charge_rate,
    float temperature, bool usb5v_present)
{
    MultiOscBinaryBatteryPacket pkt{};
    pkt.magic            = MULTI_OSC_TELEM_MAGIC;
    pkt.type             = MOSC_TELEM_BATTERY;
    pkt.usb5v_present    = usb5v_present ? 1u : 0u;
    pkt.reserved         = 0;
    pkt.voltage          = voltage;
    pkt.soc              = soc;
    pkt.charge_rate_watt = charge_rate;
    pkt.temperature      = temperature;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_lsm6dsox(int acc_x, int acc_y, int acc_z, int gyr_x, int gyr_y, int gyr_z)
{
    MultiOscBinarySensorPacket pkt{};
    pkt.magic       = MULTI_OSC_TELEM_MAGIC;
    pkt.type        = MOSC_TELEM_SENSOR_STREAM;
    pkt.sub_type    = 0;
    pkt.reserved    = 0;
    pkt.imu_axes[0] = static_cast<int16_t>(acc_x);
    pkt.imu_axes[1] = static_cast<int16_t>(acc_y);
    pkt.imu_axes[2] = static_cast<int16_t>(acc_z);
    pkt.imu_axes[3] = static_cast<int16_t>(gyr_x);
    pkt.imu_axes[4] = static_cast<int16_t>(gyr_y);
    pkt.imu_axes[5] = static_cast<int16_t>(gyr_z);
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_pressure(float pressure)
{
    MultiOscBinarySensorPacket pkt{};
    pkt.magic    = MULTI_OSC_TELEM_MAGIC;
    pkt.type     = MOSC_TELEM_SENSOR_STREAM;
    pkt.sub_type = 1;
    pkt.reserved = 0;
    std::memcpy(pkt.imu_axes, &pressure, sizeof(float));
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_button_press(bool press, uint32_t timestamp_ms)
{
    focstim_rpc_ButtonState state = press ? focstim_rpc_ButtonState_BUTTON_DOWN : focstim_rpc_ButtonState_BUTTON_UP;
    MultiOscBinaryInputEventPacket pkt{};
    pkt.magic        = MULTI_OSC_TELEM_MAGIC;
    pkt.type         = MOSC_TELEM_INPUT_EVENT;
    pkt.sub_type     = 1; // ButtonPress
    pkt.state_flag   = static_cast<uint8_t>(state);
    pkt.volume       = 0.0f;
    pkt.timestamp_ms = timestamp_ms;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_error_response(focstim_rpc_Errors errorcode, uint32_t id)
{
    transmit_ack_caps_response(0xFFu, errorcode, id); // 0xFF = error response (never sets MOSC_ACK_FLAG_IS_BOOT_NOTIF)
}

void ProtobufAPI::transmit_notification_debug_string(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    transmit_notification_debug_string(fmt, args);
    va_end(args);
}

// DebugString chunking (wire format unchanged: 36 B MultiOscBinaryDebugPacket, sub_type = 1):
//   key[]    = up to 27 chars of text + NUL
//   reserved = bit 7: more chunks follow, bits 0..6: chunk index (0 = first chunk of a new message)
// Older ESP32 builds that ignore `reserved` simply see the first 27 chars, as before.
static constexpr uint8_t DEBUG_STRING_MORE_FLAG  = 0x80;
static constexpr size_t  DEBUG_STRING_MAX_CHUNKS = 8;   // 8 * 27 = 216 chars max

void ProtobufAPI::transmit_notification_debug_string(const char *fmt, va_list args)
{
    char text[DEBUG_STRING_MAX_CHUNKS * (sizeof(MultiOscBinaryDebugPacket::key) - 1) + 1];
    int rc = vsnprintf(text, sizeof(text), fmt, args);
    size_t len = (rc < 0) ? 0 : std::min<size_t>(static_cast<size_t>(rc), sizeof(text) - 1);
    // Strip trailing newlines (several BSP messages end in "\n")
    while (len > 0 && (text[len - 1] == '\n' || text[len - 1] == '\r')) {
        text[--len] = '\0';
    }

    constexpr size_t chunk_chars = sizeof(MultiOscBinaryDebugPacket::key) - 1;
    size_t offset = 0;
    uint8_t index = 0;
    do {
        MultiOscBinaryDebugPacket pkt{};
        pkt.magic    = MULTI_OSC_TELEM_MAGIC;
        pkt.type     = MOSC_TELEM_DEBUG_TELEPLOT;
        pkt.sub_type = 1; // DebugString
        size_t n = std::min<size_t>(chunk_chars, len - offset);
        std::memcpy(pkt.key, text + offset, n);
        pkt.key[n] = '\0';
        offset += n;
        pkt.reserved = static_cast<uint8_t>((index & 0x7F) | ((offset < len) ? DEBUG_STRING_MORE_FLAG : 0));
        pkt.value = 0.0f;
        transmit_binary_packet(&pkt, sizeof(pkt));
        index++;
    } while (offset < len);
}

void ProtobufAPI::transmit_notification_debug_as5311(int raw, int tracked, int flags)
{
    MultiOscBinaryDebugPacket pkt{};
    pkt.magic    = MULTI_OSC_TELEM_MAGIC;
    pkt.type     = MOSC_TELEM_DEBUG_TELEPLOT;
    pkt.sub_type = 2; // AS5311
    pkt.reserved = static_cast<uint8_t>(flags & 0xFF);
    snprintf(pkt.key, sizeof(pkt.key), "as5311:%d", raw);
    pkt.value    = static_cast<float>(tracked);
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::transmit_notification_debug_teleplot(const char *id, float value)
{
    MultiOscBinaryDebugPacket pkt{};
    pkt.magic    = MULTI_OSC_TELEM_MAGIC;
    pkt.type     = MOSC_TELEM_DEBUG_TELEPLOT;
    pkt.sub_type = 0; // Teleplot
    pkt.reserved = 0;
    if (id != nullptr) {
        std::strncpy(pkt.key, id, sizeof(pkt.key) - 1);
        pkt.key[sizeof(pkt.key) - 1] = '\0';
    }
    pkt.value = value;
    transmit_binary_packet(&pkt, sizeof(pkt));
}

void ProtobufAPI::handle_control_packet(const MultiOscBinaryControlPacket &pkt)
{
    switch (pkt.cmd) {
        case MOSC_CMD_GET_CAPABILITIES:
        case MOSC_CMD_FW_VERSION:
            transmit_ack_caps_response(pkt.cmd, FOCSTIM_RPC_OK, pkt.req_id);
            break;

        case MOSC_CMD_SIGNAL_START: {
            focstim_rpc_Errors error = focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED;
            switch (static_cast<focstim_rpc_OutputMode>(pkt.param_u8)) {
                case focstim_rpc_OutputMode_OUTPUT_MULTI_OSC_INTERLEAVED:
                    error = signal_start_multi_osc_interleaved();
                    break;
                case focstim_rpc_OutputMode_OUTPUT_MULTI_OSC_SUMMED:
                    error = signal_start_multi_osc_summed();
                    break;
                case focstim_rpc_OutputMode_OUTPUT_THREEPHASE:
                    error = signal_start_threephase();
                    break;
                case focstim_rpc_OutputMode_OUTPUT_FOURPHASE:
                    error = signal_start_fourphase();
                    break;
                case focstim_rpc_OutputMode_OUTPUT_FOURPHASE_INDIVIDUAL_ELECTRODES:
                    error = signal_start_fourphase_individual_electrodes();
                    break;
                default:
                    break;
            }
            if (error == FOCSTIM_RPC_OK) {
                time_since_last_axis_command.reset(); // Issue #18: Reset keepalive timer on successful SignalStart
            }
            transmit_ack_caps_response(MOSC_CMD_SIGNAL_START, error, pkt.req_id);
            break;
        }

        case MOSC_CMD_SIGNAL_STOP:
            fast_cut_requested_ = true;
            signal_stop();
            transmit_ack_caps_response(MOSC_CMD_SIGNAL_STOP, FOCSTIM_RPC_OK, pkt.req_id);
            break;

        case MOSC_CMD_LOCK_VOLUME: {
            focstim_rpc_Errors error = lock_device_volume(pkt.param_u8 != 0);
            transmit_ack_caps_response(MOSC_CMD_LOCK_VOLUME, error, pkt.req_id);
            break;
        }

        case MOSC_CMD_ENTER_BOOTLOADER:
            fast_cut_requested_ = true;
            before_bootloader();
            BSP_ResetAndJumpToBootloader();
            break;

        case MOSC_CMD_SET_VOLUME: {
            float fraction = 0.0f;
            static_assert(sizeof(fraction) == sizeof(pkt.req_id), "float/u32 size");
            std::memcpy(&fraction, &pkt.req_id, sizeof(fraction));
            if (std::isfinite(fraction)) {
                set_device_volume(std::min(1.0f, std::max(0.0f, fraction)));
            }
            break;
        }

        case MOSC_CMD_SET_WIFI_IP:
            set_wifi_ip(pkt.req_id);
            break;

        case MOSC_CMD_SET_STANDALONE_PROMPT:
            set_standalone_prompt(pkt.param_u8);
            break;

        case MOSC_CMD_SET_VOICE_SHAPE:
            (void)MultiOscScheduler::apply_voice_shape_control_packet(pkt);   // fire-and-forget (resent every 1 s)
            break;

        case MOSC_CMD_SET_LEVEL_CAP:
            (void)MultiOscScheduler::apply_level_cap_control_packet(pkt);     // fire-and-forget (resent every 1 s)
            break;

        case MOSC_CMD_SET_FIELD_CONFIG:
            (void)MultiOscScheduler::apply_field_config_control_packet(pkt);  // v3: 3P carrier ellipticity, handedness & per-pad areas
            break;

        case MOSC_CMD_SET_ELECTRODE_CALIB: {
            bool ok = MultiOscScheduler::apply_electrode_calib_control_packet(pkt);
            transmit_ack_caps_response(
                MOSC_CMD_SET_ELECTRODE_CALIB,
                ok ? FOCSTIM_RPC_OK : focstim_rpc_Errors_ERROR_INVALID_AXIS_VALUE,
                0u
            );
            break;
        }

        default:
            transmit_ack_caps_response(pkt.cmd, focstim_rpc_Errors_ERROR_UNKNOWN_REQUEST, pkt.req_id);
            break;
    }
}

void ProtobufAPI::stage_control_packet(const MultiOscBinaryControlPacket& pkt)
{
    const bool incoming_urgent = is_urgent_control_cmd(pkt.cmd);
    if (incoming_urgent) {
        fast_cut_requested_ = true;
    }

    if (staged_control_count_ < kStagedControlQueueCapacity) {
        if (incoming_urgent) {
            // Prioritize stop / bootloader at the front of the ring so it runs first on pulse exit
            staged_control_head_ = (staged_control_head_ + kStagedControlQueueCapacity - 1) % kStagedControlQueueCapacity;
            staged_control_queue_[staged_control_head_] = pkt;
        } else {
            const size_t tail = (staged_control_head_ + staged_control_count_) % kStagedControlQueueCapacity;
            staged_control_queue_[tail] = pkt;
        }
        staged_control_count_++;
        return;
    }

    // Ring buffer is full:
    if (incoming_urgent) {
        // Never drop stop/bootloader: evict the newest non-urgent entry (or tail) and place urgent packet at front
        size_t victim_rel = staged_control_count_ - 1;
        for (size_t i = staged_control_count_; i > 0; --i) {
            const size_t idx = (staged_control_head_ + i - 1) % kStagedControlQueueCapacity;
            if (!is_urgent_control_cmd(staged_control_queue_[idx].cmd)) {
                victim_rel = i - 1;
                break;
            }
        }
        // Shift entries [0..victim_rel-1] right by 1 to open slot 0 at head
        for (size_t i = victim_rel; i > 0; --i) {
            const size_t dst = (staged_control_head_ + i) % kStagedControlQueueCapacity;
            const size_t src = (staged_control_head_ + i - 1) % kStagedControlQueueCapacity;
            staged_control_queue_[dst] = staged_control_queue_[src];
        }
        staged_control_queue_[staged_control_head_] = pkt;
        return;
    }

    // Non-urgent when full: coalesce with an existing slot of the same command if present; never evict urgent entries
    for (size_t i = 0; i < staged_control_count_; ++i) {
        const size_t idx = (staged_control_head_ + i) % kStagedControlQueueCapacity;
        if (staged_control_queue_[idx].cmd == pkt.cmd) {
            staged_control_queue_[idx] = pkt;
            return;
        }
    }
}

bool ProtobufAPI::pop_staged_control_packet(MultiOscBinaryControlPacket& out_pkt)
{
    if (staged_control_count_ == 0) return false;
    out_pkt = staged_control_queue_[staged_control_head_];
    staged_control_queue_[staged_control_head_] = {};
    staged_control_head_ = (staged_control_head_ + 1) % kStagedControlQueueCapacity;
    staged_control_count_--;
    return true;
}

void ProtobufAPI::handle_frame(const uint8_t* data, size_t data_len, bool mid_pulse_only)
{
    if (data == nullptr || data_len == 0) return;

    // 1. v3.1/v3.2 Packed Binary Fast-Path (68 B MultiOscBinaryStatePacket, 0xA5 magic):
    // Decodes all 3 voices + 2nd-harmonic steer + 12 uint8_t electrode weights in O(1) (< 3 us),
    // derives pulse_rise_cycles on the STM32, and skips per-tick ACKs.
    if (data_len == sizeof(MultiOscBinaryStatePacket) && data[0] == MULTI_OSC_BINARY_MAGIC) {
        MultiOscBinaryStatePacket pkt;
        std::memcpy(&pkt, data, sizeof(MultiOscBinaryStatePacket));
        bool keepalive_reset = false;
        bool fast_cut = false;
        AxisMoveStatus status = MultiOscScheduler::apply_binary_state_packet(
            simple, simple_num, pkt, millis(), &keepalive_reset, &fast_cut
        );
        if (status == AxisMoveStatus::Ok) {
            if (keepalive_reset) {
                time_since_last_axis_command.reset();
            }
            if (fast_cut) {
                fast_cut_requested_ = true;
            }
        }
        return;
    }

    // 2. v3.2 Pure Binary Control Packet (8 B MultiOscBinaryControlPacket, 0xA6 magic):
    // Replaces Nanopb RequestCapabilitiesGet, RequestSignalStart, RequestSignalStop,
    // RequestLockDeviceVolume, and RequestDebugEnterBootloader (< 0.5 us decode).
    if (data_len == sizeof(MultiOscBinaryControlPacket) && data[0] == MULTI_OSC_CONTROL_MAGIC) {
        MultiOscBinaryControlPacket pkt;
        std::memcpy(&pkt, data, sizeof(MultiOscBinaryControlPacket));
        if (mid_pulse_only) {
            stage_control_packet(pkt);
            return;
        }
        handle_control_packet(pkt);
        return;
    }
}
