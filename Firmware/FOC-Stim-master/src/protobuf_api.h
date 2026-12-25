#ifndef FOCSTIM_PROTOBUF_API_H
#define FOCSTIM_PROTOBUF_API_H

#include "signals/multi_osc_scheduler.h"
#include "axis/simple_axis.h"
#include "stim_clock.h"

#include <cstdarg>
#include <cstddef>
#include <cstdint>

// Firmware & API Version Constants (v3.2 Pure Binary Architecture — replaces Nanopb version.pb.h)
#ifndef FOCSTIM_API_VERSION_DEFINED
#define FOCSTIM_API_VERSION_DEFINED
static constexpr int focstim_api_version_major    = 3;
static constexpr int focstim_api_version_minor    = 2;
static constexpr int focstim_api_version_revision = 0;
#endif

static constexpr uint8_t kFocstimFwVersionMajor    = static_cast<uint8_t>(focstim_api_version_major);
static constexpr uint8_t kFocstimFwVersionMinor    = static_cast<uint8_t>(focstim_api_version_minor);
static constexpr uint8_t kFocstimFwVersionRevision = static_cast<uint8_t>(focstim_api_version_revision);


// Wire-compatible alias for focstim_rpc_Errors_ERROR_UNKNOWN (0 = success, Review B5)
static constexpr focstim_rpc_Errors FOCSTIM_RPC_OK = focstim_rpc_Errors_ERROR_UNKNOWN;

class ProtobufAPI;

extern ProtobufAPI *g_protobuf;

class ProtobufAPI {
public:
    ProtobufAPI();
    virtual ~ProtobufAPI() {};

    void init();
    void set_simple_axis(SimpleAxis *axis, int num_axis);

    bool process_incoming_messages();

    // v3.2 Real-Time Safe Mid-Pulse Poll:
    // Processes 68 B MultiOscBinaryStatePacket (0xA5 magic) frames in < 3 us in O(1) and 8 B
    // MultiOscBinaryControlPacket (0xA6 magic) frames in < 0.5 us. If a Stop or EnterBootloader
    // control packet arrives mid-pulse, fast_cut_requested_ is immediately asserted and the 8 B
    // packet is staged for main-loop execution after the 1.0 ms fast-cut taper finishes!
    bool process_incoming_messages_mid_pulse();

    // Returns true (and clears flag) if a 68 B binary state packet or 8 B Stop/Bootloader control packet requested a fast-cut
    bool consume_fast_cut_request() {
        bool v = fast_cut_requested_;
        fast_cut_requested_ = false;
        return v;
    }

    // Non-destructive check used by mid-pulse fast-cut poll
    bool is_fast_cut_pending() const {
        return fast_cut_requested_;
    }

    void transmit_binary_packet(const void *pkt, size_t len);

    void transmit_notification_boot();
    void transmit_notification_device_volume(float value, bool locked);
    void transmit_notification_currents(
        float rms_a, float rms_b, float rms_c, float rms_d,
        float peak_a, float peak_b, float peak_c, float peak_d,
        float output_power, float output_power_skin,
        float peak_cmd);
    void transmit_notification_output_resistance(
        float resistance_a, float reluctance_a,
        float resistance_b, float reluctance_b,
        float resistance_c, float reluctance_c,
        float resistance_d, float reluctance_d);
    void transmit_notification_skin_resistance(
        float resistance_a, float reluctance_a,
        float resistance_b, float reluctance_b,
        float resistance_c, float reluctance_c,
        float resistance_d, float reluctance_d);
    void transmit_notification_signal_stats(float actual_pulse_frequency, float v_drive, float transformer_utilization, float voltage_utilization);
    void transmit_notification_system_stats(
        float temp_stm32, float v_sys_min, float v_ref,
        float v_boost_min, float boost_duty_cycle,
        float v_sys_max, float v_boost_max);
    void transmit_notification_battery(
        float voltage, float soc, float charge_rate,
        float temperature, bool usb5v_present);
    void transmit_notification_lsm6dsox(int acc_x, int acc_y, int acc_z, int gyr_x, int gyr_y, int gyr_z);
    void transmit_notification_pressure(float pressure);
    void transmit_notification_button_press(bool press, uint32_t timestamp_ms);

    void transmit_ack_caps_response(uint8_t orig_cmd, focstim_rpc_Errors errorcode, uint32_t id);
    void transmit_error_response(focstim_rpc_Errors errorcode, uint32_t id);

    void transmit_notification_debug_string(const char* fmt, ...);
    void transmit_notification_debug_string(const char* fmt, va_list args);
    void transmit_notification_debug_as5311(int raw, int tracked, int flags);
    void transmit_notification_debug_teleplot(const char* id, float value);

    void handle_control_packet(const MultiOscBinaryControlPacket &pkt);
    void handle_frame(const uint8_t* data, size_t data_len, bool mid_pulse_only = false);

    // Virtual hooks overridden by FocstimV4ProtobufAPI
    virtual focstim_rpc_Errors lock_device_volume(bool locked) { (void)locked; return focstim_rpc_Errors_ERROR_UNKNOWN_REQUEST; }

    virtual focstim_rpc_Errors signal_start_threephase() { return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED; }
    virtual focstim_rpc_Errors signal_start_fourphase() { return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED; }
    virtual focstim_rpc_Errors signal_start_fourphase_individual_electrodes() { return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED; }
    virtual focstim_rpc_Errors signal_start_multi_osc_interleaved() { return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED; }
    virtual focstim_rpc_Errors signal_start_multi_osc_summed() { return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED; }
    virtual void before_bootloader() {}
    virtual void set_device_volume(float fraction) { (void)fraction; }   // v4: host-driven knob position sync (capped by physical knob)
    virtual void set_wifi_ip(uint32_t ip) { (void)ip; }                  // v4: ESP32 station IP for the display
    virtual void set_standalone_prompt(uint8_t remaining_sec) { (void)remaining_sec; } // Sprint 4: OLED "PRESS BTN" prompt
    virtual void signal_stop() {}

    virtual bool capability_threephase() = 0;
    virtual bool capability_fourphase() = 0;
    virtual bool capability_device_volume() = 0;
    virtual bool capability_battery() = 0;
    virtual bool capability_lsm6dsox() = 0;
    virtual bool capability_multi_osc() { return false; }

    SimpleAxis *simple;
    int simple_num;

    Clock time_since_last_axis_command;
    bool fast_cut_requested_ = false;
    static constexpr size_t kStagedControlQueueCapacity = 8;
    MultiOscBinaryControlPacket staged_control_queue_[kStagedControlQueueCapacity]{};
    size_t staged_control_head_  = 0;
    size_t staged_control_count_ = 0;

private:
    static bool is_urgent_control_cmd(uint8_t cmd) {
        return cmd == MOSC_CMD_SIGNAL_STOP || cmd == MOSC_CMD_ENTER_BOOTLOADER;
    }
    void stage_control_packet(const MultiOscBinaryControlPacket& pkt);
    bool pop_staged_control_packet(MultiOscBinaryControlPacket& out_pkt);
};

#endif
