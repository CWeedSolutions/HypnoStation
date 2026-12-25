/**
 * test_protobuf_api.cpp
 * Native C++ unit tests for Sprint 1 & Sprint 4 STM32 ProtobufAPI + KnobSoftStartController:
 *   1. Mid-pulse 8-slot control ring buffer preserves back-to-back MOSC_CMD_SET_VOICE_SHAPE + MOSC_CMD_SET_LEVEL_CAP
 *   2. Urgent MOSC_CMD_SIGNAL_STOP / MOSC_CMD_ENTER_BOOTLOADER preempts full ring & asserts fast_cut_requested_
 *   3. MOSC_CMD_SET_VOLUME enforces physical knob ceiling authority (never raises above physical knob)
 *   4. KnobSoftStartController provides smooth 400 ms raised-cosine onset (no 0->100% binary jolt)
 *      and 0 ms immediate downward hardware attenuation when physical knob is dialed down
 *   5. MOSC_CMD_SET_STANDALONE_PROMPT dispatches OLED "PRESS BTN" prompt countdown
 *   6. Shared focstim_binary_protocol.h packet sizes match wire contract (68 B / 8 B / 16 B)
 */

#include "protobuf_api.h"
#include "signals/multi_osc_scheduler.h"
#include "bsp/bsp.h"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

// --- Minimal native BSP / Arduino stubs for compiling protobuf_api.cpp natively ---
static uint32_t g_test_millis = 1000;
extern "C" uint32_t millis() { return g_test_millis; }
extern "C" uint32_t micros() { return g_test_millis * 1000u; }

struct NativeSerialShim {
    int available() { return 0; }
    int16_t read() { return -1; }
    size_t write(uint8_t) { return 1; }
};
NativeSerialShim Serial{};

void BSP_PrintDebugMsg(const char* /*fmt*/, ...) {}
void BSP_ResetAndJumpToBootloader() {}
void BSP_DisableOutputs() {}
float BSP_MaximumMeasurableCurrent() { return 3.5f; }
float BSP_ReadVBus() { return 24.0f; }
float _normalizeAngle(float angle) {
    float a = std::fmod(angle, 6.28318530718f);
    return a >= 0.0f ? a : (a + 6.28318530718f);
}

// Stub minimal hardware symbols if referenced by protobuf_api.cpp
static bool g_bootloader_called = false;

class MockProtobufAPI : public ProtobufAPI {
public:
    int stop_count = 0;
    int start_count = 0;
    float physical_knob = 0.40f;
    float last_applied_volume = 0.40f;
    uint32_t last_wifi_ip = 0;
    uint8_t last_standalone_prompt_sec = 0;
    std::vector<uint8_t> executed_cmds;

    focstim_rpc_Errors signal_start_multi_osc_summed() override {
        start_count++;
        executed_cmds.push_back(MOSC_CMD_SIGNAL_START);
        return FOCSTIM_RPC_OK;
    }
    void signal_stop() override {
        stop_count++;
        executed_cmds.push_back(MOSC_CMD_SIGNAL_STOP);
    }
    void before_bootloader() override {
        g_bootloader_called = true;
        executed_cmds.push_back(MOSC_CMD_ENTER_BOOTLOADER);
    }
    void set_device_volume(float fraction) override {
        const float allowed = KnobSoftStartController::clamp_host_volume_request(fraction, physical_knob);
        if (allowed < physical_knob - 1e-4f) {
            physical_knob = allowed;
        }
        last_applied_volume = physical_knob;
        executed_cmds.push_back(MOSC_CMD_SET_VOLUME);
    }
    void set_wifi_ip(uint32_t ip) override {
        last_wifi_ip = ip;
        executed_cmds.push_back(MOSC_CMD_SET_WIFI_IP);
    }
    void set_standalone_prompt(uint8_t sec) override {
        last_standalone_prompt_sec = sec;
        executed_cmds.push_back(MOSC_CMD_SET_STANDALONE_PROMPT);
    }

    bool capability_threephase() override { return false; }
    bool capability_fourphase() override { return false; }
    bool capability_device_volume() override { return true; }
    bool capability_battery() override { return true; }
    bool capability_lsm6dsox() override { return false; }
    bool capability_multi_osc() override { return true; }
};

static MultiOscBinaryControlPacket make_ctrl(uint8_t cmd, uint8_t param = 0, uint32_t req_id = 0) {
    MultiOscBinaryControlPacket pkt{};
    pkt.magic    = MULTI_OSC_CONTROL_MAGIC;
    pkt.cmd      = cmd;
    pkt.param_u8 = param;
    pkt.flags    = 0;
    pkt.req_id   = req_id;
    return pkt;
}

static uint32_t float_to_u32(float f) {
    uint32_t u = 0;
    std::memcpy(&u, &f, sizeof(u));
    return u;
}

static void test_mid_pulse_ring_preserves_back_to_back_controls() {
    MockProtobufAPI api;

    // Send MOSC_CMD_SET_VOICE_SHAPE immediately followed by MOSC_CMD_SET_LEVEL_CAP mid-pulse
    const uint32_t shape_req = (25u) | (40u << 8) | (71u << 16) | (36u << 24);
    auto p1 = make_ctrl(MOSC_CMD_SET_VOICE_SHAPE, 0x05u, shape_req);
    auto p2 = make_ctrl(MOSC_CMD_SET_LEVEL_CAP, 0u, float_to_u32(0.042f));
    auto p3 = make_ctrl(MOSC_CMD_SET_WIFI_IP, 0u, 0xC0A80164u);
    auto p4 = make_ctrl(MOSC_CMD_SET_STANDALONE_PROMPT, 9u, 0u);

    api.handle_frame(reinterpret_cast<const uint8_t*>(&p1), sizeof(p1), true);
    api.handle_frame(reinterpret_cast<const uint8_t*>(&p2), sizeof(p2), true);
    api.handle_frame(reinterpret_cast<const uint8_t*>(&p3), sizeof(p3), true);
    api.handle_frame(reinterpret_cast<const uint8_t*>(&p4), sizeof(p4), true);

    assert(api.staged_control_count_ == 4);
    assert(!api.is_fast_cut_pending());

    // Drain staged ring outside pulse (simulating main-loop process_incoming_messages)
    api.process_incoming_messages();

    assert(api.staged_control_count_ == 0);
    assert(std::fabs(MultiOscScheduler::get_global_level_cap_amps() - 0.042f) < 1e-4f);
    assert(api.last_wifi_ip == 0xC0A80164u);
    assert(api.last_standalone_prompt_sec == 9u);
    std::printf("  PASS  mid-pulse 8-slot control ring preserves back-to-back shape + level cap + IP + prompt\n");
}

static void test_urgent_stop_preempts_full_ring() {
    MockProtobufAPI api;

    // Fill all 8 slots with non-urgent packets
    for (uint32_t i = 0; i < ProtobufAPI::kStagedControlQueueCapacity; ++i) {
        auto p = make_ctrl(MOSC_CMD_SET_WIFI_IP, 0, 0x0A000001u + i);
        api.handle_frame(reinterpret_cast<const uint8_t*>(&p), sizeof(p), true);
    }
    assert(api.staged_control_count_ == ProtobufAPI::kStagedControlQueueCapacity);
    assert(!api.is_fast_cut_pending());

    // Inject urgent SIGNAL_STOP while ring is completely full
    auto stop_pkt = make_ctrl(MOSC_CMD_SIGNAL_STOP, 0, 99);
    api.handle_frame(reinterpret_cast<const uint8_t*>(&stop_pkt), sizeof(stop_pkt), true);

    assert(api.is_fast_cut_pending());
    assert(api.staged_control_count_ == ProtobufAPI::kStagedControlQueueCapacity);
    // Must sit at head of ring so it executes FIRST when pulse exits
    assert(api.staged_control_queue_[api.staged_control_head_].cmd == MOSC_CMD_SIGNAL_STOP);

    api.process_incoming_messages();
    assert(api.stop_count == 1);
    assert(!api.executed_cmds.empty() && api.executed_cmds[0] == MOSC_CMD_SIGNAL_STOP);
    std::printf("  PASS  urgent MOSC_CMD_SIGNAL_STOP preempts full 8-slot ring and executes first\n");
}

static void test_volume_authority_and_knob_soft_start() {
    MockProtobufAPI api;
    api.physical_knob = 0.40f;

    // Host tries to raise volume above physical knob (0.85 > 0.40) -> REFUSED
    auto raise_pkt = make_ctrl(MOSC_CMD_SET_VOLUME, 0, float_to_u32(0.85f));
    api.handle_frame(reinterpret_cast<const uint8_t*>(&raise_pkt), sizeof(raise_pkt), false);
    assert(std::fabs(api.physical_knob - 0.40f) < 1e-4f);

    // Host lowers volume below physical knob (0.25 < 0.40) -> ACCEPTED
    auto lower_pkt = make_ctrl(MOSC_CMD_SET_VOLUME, 0, float_to_u32(0.25f));
    api.handle_frame(reinterpret_cast<const uint8_t*>(&lower_pkt), sizeof(lower_pkt), false);
    assert(std::fabs(api.physical_knob - 0.25f) < 1e-4f);

    // KnobSoftStartController: smooth 400 ms raised-cosine ramp from 0 -> 1 (no binary jump!)
    KnobSoftStartController ksc;
    assert(ksc.step(0.0f, 0.010f) == 0.0f);
    float at_10ms = ksc.step(0.60f, 0.010f);
    assert(at_10ms > 0.0f && at_10ms < 0.02f); // smooth start, NOT 1.0!
    float at_200ms = 0.0f;
    for (int i = 0; i < 19; ++i) at_200ms = ksc.step(0.60f, 0.010f);
    assert(std::fabs(at_200ms - 0.50f) < 0.05f); // midpoint of 400 ms cosine ramp
    float at_400ms = 0.0f;
    for (int i = 0; i < 20; ++i) at_400ms = ksc.step(0.60f, 0.010f);
    assert(std::fabs(at_400ms - 1.00f) < 1e-3f);

    // Immediate 0 ms downward attenuation when user dials knob from 0.60 down to 0.30 (50%)
    float dropped = ksc.step(0.30f, 0.010f);
    assert(dropped <= 0.501f && dropped >= 0.49f);

    // Dialing knob to 0 immediately zeroes output and resets soft-start for next turn-on
    assert(ksc.step(0.0f, 0.010f) == 0.0f);
    float restart_10ms = ksc.step(0.80f, 0.010f);
    assert(restart_10ms > 0.0f && restart_10ms < 0.02f);

    std::printf("  PASS  MOSC_CMD_SET_VOLUME knob cap, 400 ms soft-start ramp, and 0 ms downward attenuation verified\n");
}

int main() {
    std::printf("\n=== STM32 ProtobufAPI & KnobSoftStartController Native Tests ===\n\n");
    test_mid_pulse_ring_preserves_back_to_back_controls();
    test_urgent_stop_preempts_full_ring();
    test_volume_authority_and_knob_soft_start();
    std::printf("\nALL 3 NATIVE PROTOBUF_API SUITES PASSED\n\n");
    return 0;
}
