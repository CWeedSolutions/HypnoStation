#if defined(BOARD_FOCSTIM_V4)

#include <Arduino.h>

#include "foc_utils.h"
#include "utils.h"
#include "stim_clock.h"
#include "trace.h"
#include "complex.h"
#include "signals/fourphase_math.h"
#include "signals/fourphase_model.h"
#include "signals/multi_osc_scheduler.h"
#include "battery/power_manager.h"
#include "battery/boost_control.h"
#include <Wire.h>
#include "axis/simple_axis.h"
#include "sensors/as5311.h"
#include "sensors/imu.h"
#include "sensors/pressure.h"
#include "user_interface/user_interface.h"
#include "user_interface/encoder.h"
#include "user_interface/button.h"
#include "esp32.h"
#include "foc_error.h"

#include "bsp/bsp.h"
#include "bsp/bootloader.h"

#include "protobuf_api.h"
#include "signals/transformers.h"
#include "signals/output_stage.h"

// v3.2 Pure Binary Custom-Only Architecture:
//   1. ThreephaseModel (`model3`), legacy Restim single-oscillator 3P/4P runtime paths, and Nanopb RPC/telemetry removed.
//   2. 6 unused Restim calibration/jitter SimpleAxis instances (24, 41..45) removed, leaving pure 28 Multi-Osc axes.
//   3. 68 B MultiOscBinaryStatePacket (0xA5), 8 B MultiOscBinaryControlPacket (0xA6), and <= 48 B Telemetry (0xA7) frames.
//   4. Mid-pulse UART polling + 1.0 ms (50-sample raised-cosine) smooth fast-cut taper inside FourphaseModel (~1.5 ms cut latency).
Trace trace{};
FourphaseModel model4{};
MultiOscScheduler multi_osc_scheduler{};
PowerManager power_manager{};
UserInterface user_interface{};
ESP32 esp32;
IMU imu;
AS5311 as5311{};
PressureSensor pressureSensor{};
Encoder encoder{};
Button button{};
BoostControl boostControl{};


// PlayStatus is defined in signals/multi_osc_scheduler.h
static PlayStatus play_status = PlayStatus::NotPlaying;
static KnobSoftStartController knob_soft_start{};
static bool vm_bleed_active = false;
static uint32_t vm_bleed_start_ms = 0U;

static void stop_vm_bleed() {
    if (vm_bleed_active) {
        BSP_DisableOutputs();
        vm_bleed_active = false;
    }
}

static void start_safe_vm_bleed() {
    // Active bleed is used ONLY after a clean normal stop (never on fault E-Stops).
    // U11 (Phase-D PhotoMOS) is OFF and boost is disabled before pulling EN1-4 high at 0% duty.
    BSP_SetTriacEnable(false);
    const float vbus = BSP_ReadVBus();
    if (vbus > 6.5f && vbus < BOOST_OVERVOLTAGE_THRESHOLD) {
        BSP_SetPWM4Atomic(0, 0, 0, 0);
        BSP_OutputEnable(true, true, true, true);
        vm_bleed_active = true;
        vm_bleed_start_ms = millis();
    } else {
        BSP_DisableOutputs();
        vm_bleed_active = false;
    }
}

static void reset_amplitude_axes_on_transition();


class FocstimV4ProtobufAPI : public ProtobufAPI {
public:
    FocstimV4ProtobufAPI() {};

    // v3.0/v3.2 Custom-Only Architecture: Stock Restim 3-phase and 4-phase single-oscillator modes are unsupported.
    focstim_rpc_Errors signal_start_threephase() override
    {
        return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED;
    }

    focstim_rpc_Errors signal_start_fourphase_individual_electrodes() override
    {
        return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED;
    }

    // v4: Interleaved multi-voice scheduling removed -- summed multi-carrier synthesis meets the output spec
    // (exact per-voice rate/width) where interleaving cannot (summed duty 0.9-2.0 vs 0.85 cap in 11 of 12 modes).
    focstim_rpc_Errors signal_start_multi_osc_interleaved() override
    {
        return focstim_rpc_Errors_ERROR_OUTPUT_NOT_SUPPORTED;
    }

    focstim_rpc_Errors signal_start_multi_osc_summed() override
    {
        if (play_status != PlayStatus::NotPlaying) {
            return focstim_rpc_Errors_ERROR_ALREADY_PLAYING;
        }
        stop_vm_bleed();
        encoder.setLocked(false); // Item 21: Physical potentiometer is never locked in Multi-Osc modes
        reset_amplitude_axes_on_transition();
        multi_osc_scheduler.reset();
        // Turn on U11 (Phase-D GAQY211G2S PhotoMOS relay) once at session start; 3 ms covers
        // both SUPSiC (0.8 ms) and Panasonic (1.0-3.0 ms) T_on so pulses never hot-switch U11.
        BSP_SetTriacEnable(true);
        delay(3);
        boostControl.play_started();
        BSP_WriteLedPattern(LedPattern::PlayingVeryLow);
        this->time_since_last_axis_command.reset(); // Issue #18 & Item 1c
        play_status = PlayStatus::PlayingMultiOscSummed;
        user_interface.setState(UserInterface::Playing);
        this->transmit_notification_debug_teleplot("stm32_play_state", 1.0f); // Issue #16 & Item 1c
        return FOCSTIM_RPC_OK;
    }

    void signal_stop() override
    {
        reset_amplitude_axes_on_transition();
        BSP_SetTriacEnable(false);
        BSP_DisableOutputs();
        boostControl.play_stopped();
        BSP_WriteLedPattern(LedPattern::Idle);
        user_interface.setState(UserInterface::Idle);
        play_status = PlayStatus::NotPlaying;
        imu.stop_stream();
        this->transmit_notification_debug_teleplot("stm32_play_state", 0.0f); // Issue #16 & Item 1c
        start_safe_vm_bleed();
    }

    focstim_rpc_Errors lock_device_volume(bool locked) override {
        if (locked && MultiOscScheduler::is_multi_osc_active(play_status)) {
            // Item 21 (Invariant 5): Never allow upstream RPC to lock the physical knob in Multi-Osc modes
            encoder.setLocked(false);
            return FOCSTIM_RPC_OK;
        }
        encoder.setLocked(locked);
        return FOCSTIM_RPC_OK;
    }

    void before_bootloader() override {
        stop_vm_bleed();
        BSP_SetTriacEnable(false);
        BSP_SetBoostVoltage(0);         // disable boost circuit
        BSP_SetBoostEnable(false);
        BSP_SetPWM4Atomic(0, 0, 0, 0);
        BSP_OutputEnable(1, 1, 1, 1);   // enable all drivers to drain all the energy in the boost caps
        Clock k;
        while (BSP_ReadVBus() > 6) {    // drain to 6v
            BSP_FeedWatchdog();
            k.step();
            if (k.time_seconds > 0.20f) {
                // bound drain to 200 ms so OLED update + BKP0R reset complete inside ESP32-S3's 250 ms DFU window
                break;
            }
        }
        BSP_DisableOutputs();
        BSP_SetTriacEnable(false);
        BSP_FeedWatchdog();

        user_interface.setState(UserInterface::FirmwareUpdate);
        user_interface.repaint();
        user_interface.full_update();
        BSP_FeedWatchdog();
    }

    // Sprint 4: Physical knob authority — host MOSC_CMD_SET_VOLUME may lower or match the physical knob,
    // never increase hardware volume above what the user physically dialed on the encoder.
    // Host requests are (a) app-side target changes and (b) acknowledgements that the app adopted a knob turn.
    // A request within one knob tick of the physical position is an acknowledgement: never move the knob for it.
    // A lower request is applied only once the user has stopped turning -- a request that arrives mid-turn was
    // computed from a stale knob reading and used to yank the knob (and the output) back while turning up.
    void set_device_volume(float fraction) override {
        constexpr float    kKnobAgreeTol       = 0.012f;   // > 1 encoder tick (1 % at the bottom, 0.25 % at the top)
        constexpr uint32_t kHostLowerDeferMs   = 600;
        const float current_phys = encoder.volume();
        const float allowed = KnobSoftStartController::clamp_host_volume_request(fraction, current_phys);
        if (allowed >= current_phys - kKnobAgreeTol) {
            if (std::isfinite(fraction) && fraction <= current_phys + kKnobAgreeTol) {
                knob_soft_start.host_synced(current_phys);
            }
        } else if (encoder.msSinceLastPhysicalMove() >= kHostLowerDeferMs) {
            encoder.setVolume(allowed);
            knob_soft_start.host_synced(encoder.volume());   // host lowered knob and target together
        }
        user_interface.setPowerLevel(encoder.volume());
        transmit_notification_device_volume(encoder.volume(), encoder.isLocked());
    }

    void set_wifi_ip(uint32_t ip) override {
        user_interface.setIP(ip);
    }

    void set_standalone_prompt(uint8_t remaining_sec) override {
        user_interface.setStandaloneArmPrompt(remaining_sec);
    }

    // v3.0/v3.2 Custom-Only Architecture: Report threephase=false, fourphase=false, multi_osc=true
    bool capability_threephase() override { return false; }
    bool capability_fourphase() override { return false; }
    bool capability_device_volume() override { return true; }
    bool capability_battery() override { return power_manager.is_battery_present; }
    bool capability_lsm6dsox() override { return imu.is_sensor_detected; }
    bool capability_multi_osc() override { return true; }

    void transmit_notification_system_stats(float v_boost_min, float v_boost_max) {
        Vec2f vsys_range = BSP_ReadVSYSRange();
        ProtobufAPI::transmit_notification_system_stats(
            BSP_ReadTemperatureSTM(),
            vsys_range.a,
            BSP_ReadChipAnalogVoltage(),
            v_boost_min,
            BSP_BoostDutyCycle(),
            vsys_range.b,
            v_boost_max
        );
    }
};

FocstimV4ProtobufAPI protobuf{};
ProtobufAPI* g_protobuf = &protobuf;

// v3.1 Pure 28-Axis Multi-Oscillator Table (indexed in O(1) via MultiOscScheduler::canonical_axis_index):
//   Indices 0..8:   Voice 1 axes (100..108)
//   Indices 9..17:  Voice 2 axes (110..118)
//   Indices 18..26: Voice 3 axes (120..128)
//   Index 27:       voice_steer_2nd_harmonic (130)
// All legacy Restim axes (0..39) and unused Restim calibration/jitter axes (24, 41..45) have been removed.
struct {
    // Multi-Oscillator Voice 1..3 axes (defaulting electrodes to 2-electrode Perineum-Frenulum A&B)
    SimpleAxis v1_amp{focstim_rpc_AxisType_AXIS_VOICE_1_AMPLITUDE_AMPS, 0, 0, BODY_CURRENT_MAX};
    SimpleAxis v1_carrier{focstim_rpc_AxisType_AXIS_VOICE_1_CARRIER_FREQUENCY_HZ, 450, 300, 2200};
    SimpleAxis v1_pulse_freq{focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_FREQUENCY_HZ, 33, 1, 150};
    SimpleAxis v1_pulse_width{focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_WIDTH_IN_CYCLES, 6, 3, 20};
    SimpleAxis v1_pulse_rise{focstim_rpc_AxisType_AXIS_VOICE_1_PULSE_RISE_TIME_CYCLES, 3, 1.25f, 10};
    SimpleAxis v1_e1{focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_1_POWER, 1, 0, 1};
    SimpleAxis v1_e2{focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_2_POWER, 1, 0, 1};
    SimpleAxis v1_e3{focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_3_POWER, 0, 0, 1};
    SimpleAxis v1_e4{focstim_rpc_AxisType_AXIS_VOICE_1_ELECTRODE_4_POWER, 0, 0, 1};

    SimpleAxis v2_amp{focstim_rpc_AxisType_AXIS_VOICE_2_AMPLITUDE_AMPS, 0, 0, BODY_CURRENT_MAX};
    SimpleAxis v2_carrier{focstim_rpc_AxisType_AXIS_VOICE_2_CARRIER_FREQUENCY_HZ, 750, 300, 2200};
    SimpleAxis v2_pulse_freq{focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_FREQUENCY_HZ, 48, 1, 150};
    SimpleAxis v2_pulse_width{focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_WIDTH_IN_CYCLES, 6, 3, 20};
    SimpleAxis v2_pulse_rise{focstim_rpc_AxisType_AXIS_VOICE_2_PULSE_RISE_TIME_CYCLES, 3, 1.25f, 10};
    SimpleAxis v2_e1{focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_1_POWER, 1, 0, 1};
    SimpleAxis v2_e2{focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_2_POWER, 1, 0, 1};
    SimpleAxis v2_e3{focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_3_POWER, 0, 0, 1};
    SimpleAxis v2_e4{focstim_rpc_AxisType_AXIS_VOICE_2_ELECTRODE_4_POWER, 0, 0, 1};

    SimpleAxis v3_amp{focstim_rpc_AxisType_AXIS_VOICE_3_AMPLITUDE_AMPS, 0, 0, BODY_CURRENT_MAX};
    SimpleAxis v3_carrier{focstim_rpc_AxisType_AXIS_VOICE_3_CARRIER_FREQUENCY_HZ, 1150, 300, 2200};
    SimpleAxis v3_pulse_freq{focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_FREQUENCY_HZ, 68, 1, 150};
    SimpleAxis v3_pulse_width{focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_WIDTH_IN_CYCLES, 5, 3, 20};
    SimpleAxis v3_pulse_rise{focstim_rpc_AxisType_AXIS_VOICE_3_PULSE_RISE_TIME_CYCLES, 2, 1.25f, 10};
    SimpleAxis v3_e1{focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_1_POWER, 1, 0, 1};
    SimpleAxis v3_e2{focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_2_POWER, 1, 0, 1};
    SimpleAxis v3_e3{focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_3_POWER, 0, 0, 1};
    SimpleAxis v3_e4{focstim_rpc_AxisType_AXIS_VOICE_3_ELECTRODE_4_POWER, 0, 0, 1};

    // Item 11: Widen 2nd-harmonic steering axis bounds to [-0.50, +0.50] (2:1 theoretical peak asymmetry limit)
    SimpleAxis voice_steer_2nd_harmonic{focstim_rpc_AxisType_AXIS_VOICE_STEER_2ND_HARMONIC_RATIO, 0, -0.50f, 0.50f};
} simple_axes;

static_assert(sizeof(simple_axes) / sizeof(SimpleAxis) == MULTI_OSC_CANONICAL_AXIS_COUNT,
              "simple_axes must match MULTI_OSC_CANONICAL_AXIS_COUNT (28) for O(1) lookup");

static void reset_amplitude_axes_on_transition() {
    uint32_t now = millis();
    simple_axes.v1_amp.reset_to_init(now);
    simple_axes.v2_amp.reset_to_init(now);
    simple_axes.v3_amp.reset_to_init(now);
}


static const char* fault_code_for_error(FOCError error)
{
    switch (error) {
        case OUTPUT_OVER_CURRENT:      return "OCP";
        case BOOST_OVER_VOLTAGE:       return "OVP";
        case BOOST_UNDER_VOLTAGE:      return "UVP";
        case BOOST_VOLTAGE_NOT_RISING: return "UVP";
        case BOARD_OVER_TEMPERATURE:   return "TEMP";
        case I2C_BUS_HANG:             return "I2C";
        case MODEL_TIMING_ERROR:       return "TIME";
        default:                       return "ERR";
    }
}

void trigger_emergency_stop(FOCError error)
{
    vm_bleed_active = false;
    BSP_SetTriacEnable(false);
    BSP_DisableOutputs();
    BSP_SetBoostEnable(false);
    BSP_WriteLedPattern(LedPattern::Error);
    knob_soft_start.reset();

    bool recoverable = (error != I2C_BUS_HANG);
    switch (error) {
        case OUTPUT_OVER_CURRENT:
        case MODEL_TIMING_ERROR:
        trace.print_mainloop_trace();
        if (MultiOscScheduler::is_multi_osc_active(play_status)) {
            model4.debug_stats_teleplot();
        }
        break;
        case BOOST_VOLTAGE_NOT_RISING:
        case BOOST_UNDER_VOLTAGE:
        case BOOST_OVER_VOLTAGE:
        case BOARD_OVER_TEMPERATURE:
        case I2C_BUS_HANG:
        break;
    }

    play_status = PlayStatus::NotPlaying;
    protobuf.transmit_notification_signal_stats(0.0f, 0.0f, 0.0f, 0.0f);
    protobuf.transmit_notification_debug_teleplot("stm32_play_state", 0.0f);
    user_interface.setFaultCode(fault_code_for_error(error), recoverable);
    user_interface.setState(UserInterface::Error);
    user_interface.repaint();
    user_interface.full_update();
}

// Sprint 4: Allow a 1.5 s rotary encoder long-press to clear transient faults once hardware returns to safe bounds.
static bool poll_fault_clear_long_press(FOCError error)
{
    static constexpr uint32_t kLongPressClearMs = 1500u;
    uint32_t hold_ms = 0;
    while (true) {
        BSP_DisableOutputs();
        BSP_SetBoostEnable(false);
        BSP_FeedWatchdog();
        delay(50);

        bool safe_to_clear = true;
        if (error == FOCError::BOARD_OVER_TEMPERATURE) {
            safe_to_clear = (BSP_ReadTemperatureSTM() < (MAXIMUM_TEMPERATURE - 5.0f));
        } else if (error == FOCError::BOOST_OVER_VOLTAGE) {
            safe_to_clear = (BSP_ReadVBus() < BOOST_OVERVOLTAGE_THRESHOLD);
        } else if (error == FOCError::I2C_BUS_HANG) {
            safe_to_clear = false;
        }

        if (safe_to_clear && BSP_ReadEncoderButton()) {
            hold_ms += 50u;
            if (hold_ms >= kLongPressClearMs) {
                reset_amplitude_axes_on_transition();
                knob_soft_start.reset();
                encoder.resetVolume();
                user_interface.clearFaultCode();
                user_interface.setState(UserInterface::Idle);
                user_interface.repaint();
                user_interface.full_update();
                BSP_WriteLedPattern(LedPattern::Idle);
                BSP_PrintDebugMsg("Transient fault %s cleared via rotary long-press.", fault_code_for_error(error));
                return true;
            }
        } else {
            hold_ms = 0;
        }
    }
}

void self_test() {
    auto check_value = [](bool passfail, const char* test_string) {
        if (passfail) {
            BSP_PrintDebugMsg("PASS: %s", test_string);
        } else {
            BSP_PrintDebugMsg("FAIL: %s", test_string);

            user_interface.setState(UserInterface::SelfTestError);
            user_interface.setSelfTestErrorString(test_string);
            user_interface.repaint();
            user_interface.full_update();

            while (1) {
                BSP_SetTriacEnable(false);
                BSP_DisableOutputs();
                BSP_SetBoostEnable(false);
                for (int w = 0; w < 20; ++w) {
                    BSP_FeedWatchdog();
                    delay(50);
                }
                BSP_PrintDebugMsg("FAIL: %s", test_string);
            }
        }
    };

    auto is_within = [](float value, float minimum, float maximum) {
        return (value >= minimum) && (value <= maximum);
    };

    auto current_draw = [](float v1, float v2, float dt) {
        float v_avg = (v1 + v2) / 2;
        float capacitance = 230e-6;
        float energy = 0.5f * capacitance * (v1 * v1 - v2 * v2);    // joules = 0.5 * capacitance * voltage^2
        float watt = energy / dt;
        return watt / v_avg;
    };

    char buffer[255];

    BSP_PrintDebugMsg("self test starting");

    // check if board temperature is in valid range
    {
        float temperature = BSP_ReadTemperatureSTM();
        float minimum = 1.0f;
        float maximum = MAXIMUM_TEMPERATURE;
        snprintf(buffer, sizeof(buffer), "stm32 temperature %.2f deg C (valid range %.0f to %.0f)", temperature, minimum, maximum);
        check_value(is_within(temperature, minimum, maximum), buffer);
    }

    // check if board analog value is in valid range
    {
        float temperature = BSP_ReadChipAnalogVoltage();
        float minimum = 2.9f - 0.05f;
        float maximum = 2.9f + 0.05f;
        snprintf(buffer, sizeof(buffer), "stm32 analog voltage %.2fV (valid range %.2fV to %.2fV)", temperature, minimum, maximum);
        check_value(is_within(temperature, minimum, maximum), buffer);
    }

    // Check if VSYS is in valid range
    {
        float vsys = BSP_ReadVSYS();
        float minimum = 3.0f;
        float maximum = 5.4f;
        snprintf(buffer, sizeof(buffer), "vsys %.2fV (valid range %.2fV to %.2fV)", vsys, minimum, maximum);
        check_value(is_within(vsys, minimum, maximum), buffer);
    }

    // check if boost caps are in valid range
    {
        float vbus = BSP_ReadVBus();
        float minimum = 3.0f;
        float maximum = 30.0f;
        snprintf(buffer, sizeof(buffer), "vbus %.2fV (valid range %.2fV to %.2fV)", vbus, minimum, maximum);
        check_value(is_within(vbus, minimum, maximum), buffer);
    }

    // discharge the boost caps to <= 6v
    {
        // enable drivers for faster draining
        BSP_SetPWM4Atomic(0, 0, 0, 0);
        BSP_OutputEnable(true, true, true, true);

        Clock k;
        float vbus_initial = BSP_ReadVBus();
        float target = 6.0f;
        float maximum_time = 1.0f;  // draiting from the maximum voltage of 30V takes 600ms
        float vbus = vbus_initial;
        while ((vbus >= target) && (k.time_seconds <= maximum_time)) {
            vbus = BSP_ReadVBus();
            k.step();
            delay(1);
        }
        bool passfail = k.time_seconds <= maximum_time;
        BSP_DisableOutputs();

        snprintf(buffer, sizeof(buffer), "drain vbus from %.2fV to %.2fV in %.0fms (target < %.2fV)", vbus_initial, vbus, k.time_seconds * 1000, target);
        check_value(passfail, buffer);
    }

    // charge the boost caps to 10V
    {
        Clock k;
        float vbus_initial = BSP_ReadVBus();
        (void)vbus_initial;
        float target = 10.0f;
        float minimum = 9.5f;
        float maximum = 10.5f;
        float maximum_time = 0.05f;
        BSP_SetBoostVoltage(target);
        BSP_SetBoostEnable(true);
        delay(int(maximum_time * 1000));
        float vbus = BSP_ReadVBus();

        snprintf(buffer, sizeof(buffer), "charge vbus to %.2fV (vbus: %.2f, valid range: %.2fV to %.2fV)", target, vbus, minimum, maximum);
        check_value(is_within(vbus, minimum, maximum), buffer);
    }

    // measure the current draw from boost caps
    {
        auto test_current_draw = [&](float voltage, float dt, float minimum_draw, float maximum_draw, Vec4f driver_state, float pwm, const char* test_name) {
            BSP_OutputEnable(bool(driver_state.a), bool(driver_state.b), bool(driver_state.c), bool(driver_state.d));
            BSP_SetPWM4Atomic(pwm, pwm, pwm, pwm);
            BSP_SetBoostVoltage(voltage);
            BSP_SetBoostEnable(true);
            delay(20);  // charge
            BSP_SetBoostEnable(false);
            float v1 = BSP_ReadVBus();
            delay(int(dt * 1000)); // discharge
            float v2 = BSP_ReadVBus();
            BSP_DisableOutputs();
            BSP_SetPWM4(0, 0, 0, 0);
            float current = current_draw(v1, v2, dt);

            snprintf(buffer, sizeof(buffer), "%s draw %5.2fmA (valid range %.1fmA to %.1fmA)", test_name, current*1000, minimum_draw*1000, maximum_draw*1000);
            check_value(is_within(current, minimum_draw, maximum_draw), buffer);
        };

        float mA = 1e-3f;
        float uA = 1e-6f;
        test_current_draw(10, 0.20f, -100 * uA, 400 * uA,  {0, 0, 0, 0}, 0,  "drv OFF");
        test_current_draw(10, 0.05f, 1.5f * mA, 3 * mA,    {1, 0, 0, 0}, 0,  "drv A");
        test_current_draw(10, 0.05f, 1.5f * mA, 3 * mA,    {0, 1, 0, 0}, 0,  "drv B");
        test_current_draw(10, 0.05f, 1.5f * mA, 3 * mA,    {0, 0, 1, 0}, 0,  "drv C");
        test_current_draw(10, 0.05f, 1.5f * mA, 3 * mA,    {0, 0, 0, 1}, 0,  "drv D");
        test_current_draw(10, 0.02f, 7 * mA, 12 * mA,      {1, 1, 1, 1}, 0,  "drv ABCD/0%");
        test_current_draw(10, 0.02f, 7 * mA, 12 * mA,      {1, 1, 1, 1}, .5, "drv ABCD/50%");
    }

    // send a short pulse on all drivers
    {
        BSP_SetBoostVoltage(10);
        BSP_SetBoostEnable(true);

        // Turn on U11 (Phase-D GAQY211G2S) once for the entire blip test sequence (3 ms settle).
        BSP_SetTriacEnable(true);
        delay(3);

        BSP_SetPWM4(0, 0, 0, 0);
        BSP_OutputEnable(1, 1, 1, 1);
        for(int i = 0; i < 1000; i++) {
            BSP_AdjustCurrentSenseOffsets();
            delayMicroseconds(10);
        };
        BSP_OutputEnable(0, 0, 0, 0);

        // The blip is sequenced by the ADC3 JEOS (current-sense) interrupt: 6 PWM periods = 120 us at 50 kHz.
        // Bound the wait so a dead ADC trigger / interrupt fails the self-test visibly instead of hanging setup().
        static constexpr uint32_t BLIP_TIMEOUT_US = 20000;
        auto test_blip = [&](Vec4f pwm) {
            BSP_SetPWM4(0, 0, 0, 0);
            BSP_OutputEnable(1, 1, 1, 1);

            delayMicroseconds(500);

            volatile int i = 0;
            Vec4f currents;
            auto interrrupt_fn = [&]{
                switch (i++) {
                    case 0:
                        BSP_SetPWM4(pwm.a, pwm.b, pwm.c, pwm.d);
                        break;
                    case 1:
                        BSP_SetPWM4(0, 0, 0, 0);
                        break;
                    case 2:
                        currents = BSP_ReadPhaseCurrents4();
                        break;
                }
            };

            BSP_AttachPWMInterrupt(interrrupt_fn);
            uint32_t t_start = micros();
            bool timed_out = false;
            while (i <= 5) {
                if ((micros() - t_start) > BLIP_TIMEOUT_US) {
                    timed_out = true;
                    break;
                }
                delayMicroseconds(10);
            };
            BSP_SetPWM4(0, 0, 0, 0);
            BSP_DisableOutputs();
            BSP_AttachPWMInterrupt(nullptr);

            if (timed_out) {
                snprintf(buffer, sizeof(buffer), "current-sense ADC interrupt timeout (%i of 6 PWM periods)", int(i));
                check_value(false, buffer); // enters the self-test FAIL safe-state (outputs off, error on display)
            }

            return currents;
        };

        float current_min = 30; // mA
        float current_max = 60; // mA
        {
            Vec4f currents = test_blip(Vec4f(0, .1, .1, .1));
            float current = -1000 * currents.a; // mA
            snprintf(buffer, sizeof(buffer), "sense A %.1fmA (valid range %.0fmA to %.0fmA)", current, current_min, current_max);
            check_value(is_within(current, current_min, current_max), buffer);
        }
        {
            Vec4f currents = test_blip(Vec4f(.1, 0, .1, .1));
            float current = -1000 * currents.b; // mA
            snprintf(buffer, sizeof(buffer), "sense B %.1fmA (valid range %.0fmA to %.0fmA)", current, current_min, current_max);
            check_value(is_within(current, current_min, current_max), buffer);
        }
        {
            Vec4f currents = test_blip(Vec4f(.1, .1, 0, .1));
            float current = -1000 * currents.c; // mA
            snprintf(buffer, sizeof(buffer), "sense C %.1fmA (valid range %.0fmA to %.0fmA)", current, current_min, current_max);
            check_value(is_within(current, current_min, current_max), buffer);
        }
        {
            Vec4f currents = test_blip(Vec4f(.1, .1, .1, 0));
            float current = -1000 * currents.d; // mA
            snprintf(buffer, sizeof(buffer), "sense D %.1fmA (valid range %.0fmA to %.0fmA)", current, current_min, current_max);
            check_value(is_within(current, current_min, current_max), buffer);
        }

        BSP_SetTriacEnable(false);
        BSP_SetBoostEnable(false);
    }

    BSP_PrintDebugMsg("self test completed");
}

// called before clock initialization
void pre_setup()
{
    BSP_CheckJumpToBootloader();
}

void setup()
{
    // v3.1 Custom-Only Architecture: High-speed 921600 8E1 UART link to ESP32-S3 (8x faster than stock 115200)
    // Uses USART2 (PA2/PA3) with circular RX DMA to prevent RXNE overruns during 50 kHz ISRs.
    Serial.begin(STM32_HIGH_SPEED_UART_BAUD, SERIAL_8E1);
    BSP_InitUartRxDma();
    Wire.setSCL(PA15);
    Wire.setSDA(PB9);
#if defined(ARDUINO_ARCH_STM32)
    Wire.setTimeout(20); // Item 10: Bound I2C transaction timeout to 20 ms (well inside 250 ms IWDG window)
#endif

    protobuf.init();
    protobuf.set_simple_axis(
        reinterpret_cast<SimpleAxis *>(&simple_axes),
        sizeof(simple_axes) / sizeof(SimpleAxis));

    user_interface.init();
    user_interface.setState(UserInterface::InitBSP);
    user_interface.repaint();
    user_interface.full_update();

    BSP_PrintDebugMsg("BSP init");
    BSP_Init();
    BSP_WriteLedPattern(LedPattern::Idle);
    protobuf.transmit_notification_boot();
    user_interface.repaint();
    user_interface.full_update();

    user_interface.setState(UserInterface::InitBattery);
    user_interface.repaint();
    user_interface.full_update();

    power_manager.init();
    user_interface.setBatteryPresent(power_manager.is_battery_present);
    if (power_manager.is_battery_present) {
        user_interface.setBatterySoc(power_manager.cached_soc());
    }
    esp32.init();

    user_interface.setState(UserInterface::InitSelfTest);
    user_interface.repaint();
    user_interface.full_update();

    self_test();

    user_interface.setState(UserInterface::Idle);
    user_interface.repaint();
    user_interface.full_update();

    model4.init(&trigger_emergency_stop);
    // v3.1 Upgrade #3: Real-time safe mid-pulse UART polling inside FourphaseModel's producer wait loop
    // (once every 8 samples = 160 us). Uses process_incoming_messages_mid_pulse() so 68 B 0xA5 binary packets
    // decode in < 3 us while control frames are staged for main-loop execution after the 1.0 ms fast-cut taper!
    model4.set_mid_pulse_fast_cut_poll([&]() -> bool {
        protobuf.process_incoming_messages_mid_pulse();
        if (!MultiOscScheduler::is_multi_osc_active(play_status)) {
            return true;
        }
        if (protobuf.consume_fast_cut_request()) {
            return true;
        }
        return false;
    });

    as5311.init(0.001f, 0.01f);
    imu.init();
    pressureSensor.init();
    // Keep shared PA15/PB9 I2C bus at 400 kHz Fast-Mode after sensor init so 1 MHz never glitches SSD1306 or ESP32-S3
    Wire.setClock(400000UL);

    // Protection #1 & Item 10: Start STM32 Independent Watchdog (500 ms timeout) after self_test() completes
    // and zero the TIM3 encoder counter + baseline so any knob movement during self_test() starts cleanly at 0%.
    BSP_InitWatchdog(STM32_IWDG_TIMEOUT_MS);
    encoder.update();
    encoder.resetVolume();
    user_interface.setLockState(encoder.isLocked());
    user_interface.setPowerLevel(encoder.volume());
    user_interface.repaint();
    user_interface.full_update();
}

void loop()
{
    static Clock total_pulse_length_timer;
    static float pulse_total_duration = 0;
    static Clock actual_pulse_frequency_clock;
    static Clock rms_current_clock;
    static uint32_t pulse_counter = 0;
    static float actual_pulse_frequency = 0;
    static Clock print_system_stats_clock;
    static Clock play_state_heartbeat_clock;
    static Clock idle_display_slice_clock;
    static float v_drive_max = 0;
    static float v_boost_min = 99;
    static float v_boost_max = 0;
    static Clock boost_not_ready_clock;
    static bool boost_is_ready = false;

    static Clock device_volume_nospam;
    static float device_volume_last_value = -1.0f;

    // Protection #1: Feed STM32 hardware watchdog on every main-loop pass
    BSP_FeedWatchdog();

    // do comms
    protobuf.process_incoming_messages();
    if (protobuf.consume_fast_cut_request()) {
        pulse_total_duration = 0.0f;
    }

    // Protection #2: Check if COMP5/6/7 -> TIM1 BKIN hardware over-current trip fired
    if (BSP_ConsumeComparatorOvercurrentTrip()) {
        trigger_emergency_stop(FOCError::OUTPUT_OVER_CURRENT);
        while (1)
        {
            BSP_DisableOutputs();
            BSP_SetBoostEnable(false);
            BSP_PrintDebugMsg("hardware comparator over-current trip (COMP5/6/7 -> TIM1 BKIN > %.2fA). Restart device to proceed.", DRIVER_HARDWARE_OCP_AMPS);
            for (int w = 0; w < 100; ++w) {
                BSP_FeedWatchdog();
                delay(50);
            }
        }
    }

    // safety: temperature
    float temperature = BSP_ReadTemperatureSTM();
    if (temperature >= MAXIMUM_TEMPERATURE) {
        trigger_emergency_stop(FOCError::BOARD_OVER_TEMPERATURE);
        BSP_PrintDebugMsg(
            "temperature limit exceeded %.2f. Hold rotary button 1.5s once cooled to clear.",
            temperature);
        poll_fault_clear_long_press(FOCError::BOARD_OVER_TEMPERATURE);
        return;
    }

    float vbus = BSP_ReadVBus();
    v_boost_min = min(v_boost_min, vbus);
    v_boost_max = max(v_boost_max, vbus);
    // Protection #3: Check both 50 kHz ISR VMSENSE OVP latch and main-loop VBus reading
    if (vbus >= BOOST_OVERVOLTAGE_THRESHOLD || BSP_ConsumeBoostOvervoltageTrip()) {
        trigger_emergency_stop(FOCError::BOOST_OVER_VOLTAGE);
        BSP_PrintDebugMsg(
            "boost overvoltage detected %.2f. Hold rotary button 1.5s once safe to clear.",
            vbus);
        poll_fault_clear_long_press(FOCError::BOOST_OVER_VOLTAGE);
        return;
    }

    // check for hung I2C bus
    if (digitalRead(PA15) == 0 && digitalRead(PB9) == 0) {
        trigger_emergency_stop(FOCError::I2C_BUS_HANG);
        while (1) {
            BSP_DisableOutputs();
            BSP_SetBoostEnable(false);
            BSP_PrintDebugMsg("I2C bus hang");
            for (int w = 0; w < 100; ++w) {
                BSP_FeedWatchdog();
                delay(50);
            }
        }
    }

    // encoder stuff
    encoder.update();
    device_volume_nospam.step();
    bool do_transmit_device_volume = false;
    do_transmit_device_volume |= (device_volume_nospam.time_seconds > 1);
    do_transmit_device_volume |= (device_volume_nospam.time_seconds > 0.1f
        && (encoder.volume() != device_volume_last_value));
    if (do_transmit_device_volume) {
        device_volume_nospam.reset();
        device_volume_last_value = encoder.volume();
        protobuf.transmit_notification_device_volume(encoder.volume(), encoder.isLocked());
    }

    // process button events
    switch (button.getEvent()) {
        case ButtonEvent::Press:
            protobuf.transmit_notification_button_press(true, millis());
            break;
        case ButtonEvent::Release:
            protobuf.transmit_notification_button_press(false, millis());
        break;
        default:
        break;
    };

    // process encoder quick-turns
    if (encoder.isLocked()) {
        if (encoder.isQuickTurned()) {
            encoder.setLocked(false);
            encoder.resetVolume();
            protobuf.transmit_notification_device_volume(encoder.volume(), encoder.isLocked());
        }
    }
    user_interface.setLockState(encoder.isLocked());
    user_interface.setUnlockProgress(encoder.unlockProgress());
    user_interface.setPowerLevel(encoder.volume());

    // v2.8 Issue #6: Send stm32_play_state heartbeat every 250 ms unconditionally
    play_state_heartbeat_clock.step();
    if (play_state_heartbeat_clock.time_seconds > 0.25f) {
        play_state_heartbeat_clock.reset();
        protobuf.transmit_notification_debug_teleplot(
            "stm32_play_state",
            play_status == PlayStatus::NotPlaying ? 0.0f : 1.0f
        );
    }

    // every few seconds, print system stats
    print_system_stats_clock.step();
    if (print_system_stats_clock.time_seconds > .5) {
        print_system_stats_clock.reset();
        protobuf.transmit_notification_system_stats(v_boost_min, v_boost_max);
        v_boost_min = 99;
        v_boost_max = 0;

        if (power_manager.is_battery_present) {
            protobuf.transmit_notification_battery(
                power_manager.cached_voltage,
                power_manager.cached_soc(),
                power_manager.cached_power,
                power_manager.cached_temperature,
                !BSP_ReadPGood());
            user_interface.setBatterySoc(power_manager.cached_soc());
        }
    }

    // Note: Do not poll esp32.ip() over I2C (0x72) or poll unstreamed IMU FIFO at 1 MHz in loop();
    // addressing 0x72 causes the ESP32-S3 hardware I2C slave to clock-stretch SCL (PA15) and trip the watchdog at t=0.4s.
    as5311.update();
    pressureSensor.update();
    power_manager.update();

    // Repaint display buffer immediately when dirty, and pace 16-byte partial_update() slices to <= 1 kHz when idle
    // so the 400 kHz I2C bus is never saturated while NotPlaying.
    user_interface.service();   // headless-on-I2C-fault: retries display init every 2 s while offline
    user_interface.repaint();
    idle_display_slice_clock.step();
    if (MultiOscScheduler::is_multi_osc_active(play_status) || idle_display_slice_clock.time_seconds >= 0.001f) {
        idle_display_slice_clock.reset();
        user_interface.partial_update();
    }

    // start/stop
    if (!MultiOscScheduler::is_multi_osc_active(play_status)) {
        if (vm_bleed_active) {
            const float idle_vbus = BSP_ReadVBus();
            if (idle_vbus <= 6.5f || static_cast<uint32_t>(millis() - vm_bleed_start_ms) >= 650U) {
                stop_vm_bleed();
            }
        }
        boost_not_ready_clock.reset();
        BSP_WriteLedPattern(LedPattern::Idle);
        return;
    }

    // Unified Multi-Oscillator keepalive timer (1.50 s hard stop, paired with 250 -> 400 ms linear attenuation ramp).
    if (protobuf.time_since_last_axis_command.time_seconds > AXIS_KEEPALIVE_TIMEOUT_MULTI_OSC_SECONDS) {
        BSP_PrintDebugMsg("Comms lost? Stopping.");
        reset_amplitude_axes_on_transition();
        play_status = PlayStatus::NotPlaying;
        BSP_WriteLedPattern(LedPattern::Idle);
        user_interface.setState(UserInterface::Idle);
        BSP_SetTriacEnable(false);
        BSP_DisableOutputs();
        boostControl.play_stopped();
        imu.stop_stream();
        protobuf.transmit_notification_signal_stats(0.0f, 0.0f, 0.0f, 0.0f);
        protobuf.transmit_notification_debug_teleplot("stm32_play_state", 0.0f);
        start_safe_vm_bleed();
        return;
    }

    // stall out idle portion of the pulse
    total_pulse_length_timer.step();
    if (total_pulse_length_timer.time_seconds <= pulse_total_duration) {
        return;
    }

    // delay pulse until the boost capacitors are filled up, reducing the pulse frequency if necessary
    if (! boostControl.boost_is_ready()) {
        if (boost_is_ready) {
            boost_is_ready = false;
            boost_not_ready_clock.reset();
        }

        boost_not_ready_clock.step();
        if (boost_not_ready_clock.time_seconds > 0.1f) {
            trigger_emergency_stop(FOCError::BOOST_UNDER_VOLTAGE);
            trace.print_mainloop_trace();
            BSP_PrintDebugMsg(
                "boost undervoltage detected %.2f. Hold rotary button 1.5s to clear.",
                vbus);
            poll_fault_clear_long_press(FOCError::BOOST_UNDER_VOLTAGE);
            return;
        }
        return;
    }
    boost_is_ready = true;

    // ready to generate next pulse!
    MainLoopTraceLine *traceline = trace.next_main_loop_line();
    total_pulse_length_timer.reset();
    traceline->t_start = total_pulse_length_timer.last_update_time;

    // calculate stats
    pulse_counter++;
    actual_pulse_frequency_clock.step();
    actual_pulse_frequency = focstim_lerp(.05f, actual_pulse_frequency, 1e6f / actual_pulse_frequency_clock.dt_micros);

    // v3.1/v3.4: Read the 28 Multi-Oscillator axes + restored global electrode dB calibration,
    // inter-pulse pause micro-dither (Item 5), and conditional unsteered polarity alternation (Item 6).
    uint32_t now_ms = millis();
    const Vec4f calib4 = MultiOscScheduler::get_global_electrode_calib_db();
    const float calibration_4_reduction_in_center = MultiOscScheduler::get_global_center_reduction();
    const float pulse_interval_random = MultiOscScheduler::get_global_pulse_interval_random();
    const float steer_ratio = simple_axes.voice_steer_2nd_harmonic.get(now_ms);

    static bool polarity = false;
    static float random_start_angle = 0.0f;
    random_start_angle = MultiOscScheduler::advance_pulse_start_angle(random_start_angle, steer_ratio, &polarity);
    const float effective_summed_start_angle = polarity ? _normalizeAngle(random_start_angle + _PI) : random_start_angle;

    float driving_current_amps = 0.0f;
    float pulse_carrier_frequency = 800.0f;
    OutputLimits output_limits(boostControl.max_allowed_vdrive(), MODEL_MAXIMUM_VOLT_SECONDS, MODEL_FIXED_RESISTANCE);

    MultiOscVoiceParams voices_cfg[MULTI_OSC_MAX_VOICES] = {
        {
            simple_axes.v1_amp.get(now_ms),
            simple_axes.v1_carrier.get(now_ms),
            simple_axes.v1_pulse_freq.get(now_ms),
            simple_axes.v1_pulse_width.get(now_ms),
            simple_axes.v1_pulse_rise.get(now_ms),
            Vec4f{
                simple_axes.v1_e1.get(now_ms),
                simple_axes.v1_e2.get(now_ms),
                simple_axes.v1_e3.get(now_ms),
                simple_axes.v1_e4.get(now_ms)
            },
            0.0f
        },
        {
            simple_axes.v2_amp.get(now_ms),
            simple_axes.v2_carrier.get(now_ms),
            simple_axes.v2_pulse_freq.get(now_ms),
            simple_axes.v2_pulse_width.get(now_ms),
            simple_axes.v2_pulse_rise.get(now_ms),
            Vec4f{
                simple_axes.v2_e1.get(now_ms),
                simple_axes.v2_e2.get(now_ms),
                simple_axes.v2_e3.get(now_ms),
                simple_axes.v2_e4.get(now_ms)
            },
            0.0f
        },
        {
            simple_axes.v3_amp.get(now_ms),
            simple_axes.v3_carrier.get(now_ms),
            simple_axes.v3_pulse_freq.get(now_ms),
            simple_axes.v3_pulse_width.get(now_ms),
            simple_axes.v3_pulse_rise.get(now_ms),
            Vec4f{
                simple_axes.v3_e1.get(now_ms),
                simple_axes.v3_e2.get(now_ms),
                simple_axes.v3_e3.get(now_ms),
                simple_axes.v3_e4.get(now_ms)
            },
            0.0f
        }
    };

    // Item 6: Ramp Multi-Osc output to zero once no batch updates arrive for > 250 ms
    const float mo_watchdog_atten = MultiOscScheduler::compute_watchdog_attenuation(
        play_status,
        protobuf.time_since_last_axis_command.time_seconds,
        AXIS_WATCHDOG_RAMP_START_MULTI_OSC_SECONDS,
        AXIS_WATCHDOG_RAMP_DURATION_MULTI_OSC_SECONDS
    );
    // Sprint 4: Replace binary 0/1 knob_gate jolt with a 400 ms raised-cosine soft-start ramp
    // and immediate 0 ms downward hardware attenuation whenever the physical knob is turned down.
    const float knob_scale = knob_soft_start.step(
        encoder.volume(),
        actual_pulse_frequency_clock.dt_micros * 1e-6f
    );
    const float effective_mo_volume = knob_scale * mo_watchdog_atten;

    // Output-path diagnostics (forwarded by the ESP32 as telemetry "stm":[...]): worst case over each 100-pass window
    // of every factor between the commanded voice currents and the drive, so a silent output can be attributed.
    static float    dbg_knob_min   = 1.0f;   // knob soft-start scale
    static float    dbg_wd_min     = 1.0f;   // comms-watchdog attenuation
    static float    dbg_plan_min   = 1.0f;   // plan scale (volt-seconds / drive voltage / level-cap bound)
    static float    dbg_rms_min    = 1.0f;   // rolling-rms limiter scale
    static uint32_t dbg_plans      = 0;      // pulses actually played
    static uint32_t dbg_dropped    = 0;      // scheduler fired a voice but the plan came back empty
    static float    dbg_peak_max   = 0.0f;   // largest planned body-current peak (A)
    static float    dbg_cmd_max    = 0.0f;   // largest voice current commanded by the ESP32 (A)
    dbg_knob_min = std::min(dbg_knob_min, knob_scale);
    dbg_wd_min   = std::min(dbg_wd_min, mo_watchdog_atten);

    static uint32_t rms_limited_pulses = 0;
    // Phase 2: Summed Multi-Carrier Bounded Pulse via step_summed_burst_scheduler + model4.play_pulse_multi.
    MultiOscVoiceParams scheduled_voices[MULTI_OSC_MAX_VOICES];
    float next_total_dur_sec = 0.010f;
    float summed_duty        = 0.0f;
    float summed_width_scale = 1.0f;

    // v4 engine 2 (frame carries per-voice shape codes): one discrete burst per play_pulse window, each separated by
    // its exact silent gap (anchor -> multiplet followers -> phase-locked fills). Engine 1: summed window scheduler.
    const bool engine2 = MultiOscScheduler::get_global_shape_active();
    int scheduled_count = engine2
        ? multi_osc_scheduler.step_event_scheduler(
              voices_cfg,
              actual_pulse_frequency_clock.dt_micros * 1e-6f,
              scheduled_voices,
              &next_total_dur_sec)
        : multi_osc_scheduler.step_summed_burst_scheduler(
              voices_cfg,
              actual_pulse_frequency_clock.dt_micros * 1e-6f,
              scheduled_voices,
              &next_total_dur_sec,
              &summed_duty,
              &summed_width_scale);

    if (pulse_counter % 100 == 0) {
        protobuf.transmit_notification_debug_teleplot("mo_summed_duty", summed_duty);
        protobuf.transmit_notification_debug_teleplot("mo_summed_wscale_min", multi_osc_scheduler.get_summed_worst_min_width_scale());
        protobuf.transmit_notification_debug_teleplot("mo_charge_limit_events", static_cast<float>(MultiOscScheduler::get_global_charge_limit_events()));
        protobuf.transmit_notification_debug_teleplot("mo_carrier_adapt_events", static_cast<float>(MultiOscScheduler::get_global_carrier_adapt_events()));
        protobuf.transmit_notification_debug_teleplot("mo_rms_limited_pulses", static_cast<float>(rms_limited_pulses));
        multi_osc_scheduler.reset_summed_width_window();
    }
    if (pulse_counter % 100 == 70) {
        protobuf.transmit_notification_debug_teleplot("mo_dbg_0", dbg_knob_min);
        protobuf.transmit_notification_debug_teleplot("mo_dbg_1", dbg_wd_min);
        protobuf.transmit_notification_debug_teleplot("mo_dbg_2", dbg_plan_min);
        protobuf.transmit_notification_debug_teleplot("mo_dbg_3", dbg_rms_min);
        protobuf.transmit_notification_debug_teleplot("mo_dbg_4", static_cast<float>(dbg_plans));
        protobuf.transmit_notification_debug_teleplot("mo_dbg_5", static_cast<float>(dbg_dropped));
        protobuf.transmit_notification_debug_teleplot("mo_dbg_6", dbg_peak_max * 1000.0f);
        protobuf.transmit_notification_debug_teleplot("mo_dbg_7", dbg_cmd_max * 1000.0f);
        dbg_knob_min = dbg_wd_min = dbg_plan_min = dbg_rms_min = 1.0f;
        dbg_plans = dbg_dropped = 0;
        dbg_peak_max = dbg_cmd_max = 0.0f;
    }
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        if (std::isfinite(voices_cfg[v].amplitude_amps)) dbg_cmd_max = std::max(dbg_cmd_max, voices_cfg[v].amplitude_amps);
    }

    // v4: the commanded level = sum of ALL voices' currents (the ESP32 already bounds it to the user's power cap);
    // the summed plan bounds every burst's channel peak to it, whichever voices fire in this window.
    float commanded_level_body_amps = 0.0f;
    for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
        const float a = voices_cfg[v].amplitude_amps;
        if (std::isfinite(a) && a > 0.0005f && voices_cfg[v].electrodes.max() > 0.001f) commanded_level_body_amps += a;
    }
    commanded_level_body_amps = std::min(commanded_level_body_amps, BODY_CURRENT_MAX);
    if (engine2) {
        // Engine 2 voices share TIME, not amplitude (each may fire at up to the full level), so the per-burst peak
        // bound is the user's power cap sent by the ESP32 (fallback: the strongest commanded voice).
        float strongest = 0.0f;
        for (int v = 0; v < MULTI_OSC_MAX_VOICES; ++v) {
            const float a = voices_cfg[v].amplitude_amps;
            if (std::isfinite(a) && a > strongest) strongest = a;
        }
        const float cap = MultiOscScheduler::get_global_level_cap_amps();
        commanded_level_body_amps = std::min(BODY_CURRENT_MAX, (cap > 0.0f) ? cap : strongest);
    }

    MultiOscSummedPlan plan{};
    if (scheduled_count > 0) {
        plan = MultiOscScheduler::plan_summed_pulse(
            scheduled_voices,
            calib4,
            calibration_4_reduction_in_center,
            effective_mo_volume,
            BODY_CURRENT_MAX,
            steer_ratio,
            effective_summed_start_angle,
            model4.z1, model4.z2, model4.z3, model4.z4,
            model4.previous_frequency,
            output_limits,
            OUTPUT_STAGE,
            multi_osc_scheduler.get_electrode_latch_table(),
            commanded_level_body_amps,
            engine2 ? 0.0f : MultiOscScheduler::get_global_pulse_floor()
        );
        // v4 invariant 8: rolling 1-s rms current per electrode
        static uint32_t s_last_rms_us = 0;
        const uint32_t now_us = micros();
        const float rms_dt = (s_last_rms_us == 0) ? 0.0f : static_cast<float>(now_us - s_last_rms_us) * 1e-6f;
        s_last_rms_us = now_us;
        if (plan.active_count > 0) {
            const float rms_scale = multi_osc_scheduler.rms_limit_step(plan, rms_dt, OUTPUT_STAGE.transformer.current_ratio);
            MultiOscScheduler::scale_plan(plan, rms_scale);
            if (rms_scale < 0.999f) rms_limited_pulses++;
            dbg_rms_min  = std::min(dbg_rms_min, rms_scale);
            dbg_plan_min = std::min(dbg_plan_min, plan.scale_factor);
            dbg_plans++;
            dbg_peak_max = std::max(dbg_peak_max, plan.max_channel_peak_cmd_amps / OUTPUT_STAGE.transformer.current_ratio);
        } else {
            dbg_dropped++;
        }
    }

    if (plan.active_count > 0) {
        float v_pause_dur = std::max(0.0f, next_total_dur_sec - plan.pulse_duration_seconds);
        if (!engine2 && pulse_interval_random > 0.001f && v_pause_dur > 0.0f) {
            v_pause_dur *= float_rand(1.0f - pulse_interval_random, 1.0f + pulse_interval_random);
        }
        if (engine2) {
            // The event scheduler clamps dt to MULTI_OSC_MAX_SCHEDULER_DT_SEC, so sleeping a whole slow interval
            // here made rates below 10 /s play at 2T - 0.1 s. Wake at least every 50 ms; the scheduler returns
            // "nothing due" and the idle branch below waits out the remainder with full phase accuracy.
            v_pause_dur = std::min(v_pause_dur, 0.5f * MULTI_OSC_MAX_SCHEDULER_DT_SEC);
        }
        pulse_total_duration = plan.pulse_duration_seconds + v_pause_dur;
        traceline->dt_next = pulse_total_duration * 1e6f;
        traceline->i_max_cmd = plan.max_channel_peak_cmd_amps;
        driving_current_amps = plan.max_channel_peak_cmd_amps;
        pulse_carrier_frequency = plan.voices[plan.dominant_voice_index].carrier_frequency_hz;

        BSP_OutputEnable(true, true, true, true);
        delayMicroseconds(500);
        BSP_AdjustCurrentSenseOffsets();

        model4.play_pulse_multi(
            plan,
            plan.max_channel_peak_cmd_amps + ESTOP_CURRENT_LIMIT_MARGIN,
            OUTPUT_STAGE
        );

        BSP_DisableOutputs();
        model4.normalize_impedance_to_reference(MULTI_OSC_Z_REF_FREQ_HZ, OUTPUT_STAGE);
        boostControl.update(model4.pulse_stats.v_drive_requested, model4.pulse_stats.v_bus_min);
    } else {
        model4.pulse_stats = {};
        model4.pulse_stats.v_bus_min = vbus;
        model4.pulse_stats.v_bus_max = vbus;
        // Nothing due yet: wait exactly until the scheduler's next lead voice is due (<= 10 ms), so voice
        // onsets are not quantized to a fixed 10 ms idle tick.
        pulse_total_duration = (scheduled_count > 0) ? 0.010f : std::clamp(next_total_dur_sec, 0.0002f, 0.010f);
        traceline->dt_next = pulse_total_duration * 1e6f;
        traceline->i_max_cmd = 0.0f;
        driving_current_amps = 0.0f;
        actual_pulse_frequency = focstim_lerp(.05f, actual_pulse_frequency, 0.0f);
    }

    // v3.1: If a mid-pulse 1.0 ms fast-cut taper aborted the pulse early (or play_status transitioned to NotPlaying),
    // zero out pulse_total_duration so the next loop pass immediately applies the cut/disarm state without waiting for v_pause_dur!
    if (model4.pulse_stats.early_cut_triggered || !MultiOscScheduler::is_multi_osc_active(play_status)) {
        pulse_total_duration = 0.0f;
    }

    // Fix I-12: Update front-panel LED pattern from actual Multi-Osc driving_current_amps
    float mo_body_amps  = driving_current_amps / OUTPUT_STAGE.transformer.current_ratio;
    float mo_volume_pct = mo_body_amps / BODY_CURRENT_MAX;
    if (mo_volume_pct < .02f) {
        BSP_WriteLedPattern(LedPattern::PlayingVeryLow);
    } else if (mo_volume_pct < .2f) {
        BSP_WriteLedPattern(LedPattern::PlayingLow);
    } else if (mo_volume_pct < .6f) {
        BSP_WriteLedPattern(LedPattern::PlayingMedium);
    } else {
        BSP_WriteLedPattern(LedPattern::PlayingHigh);
    }

    // store stats
    total_pulse_length_timer.step();
    traceline->dt_play = total_pulse_length_timer.dt_micros;

    traceline->skipped_update_steps = model4.skipped_update_steps;
    traceline->v_drive = model4.pulse_stats.v_drive_actual;
    v_drive_max = max(v_drive_max, model4.pulse_stats.v_drive_actual);

    auto current_max = model4.pulse_stats.current_max;
    traceline->i_max_a = current_max.a;
    traceline->i_max_b = current_max.b;
    traceline->i_max_c = current_max.c;
    traceline->i_max_d = current_max.d;

    traceline->v_boost_min = model4.pulse_stats.v_bus_min;
    traceline->v_boost_max = model4.pulse_stats.v_bus_max;
    v_boost_min = min(v_boost_min, model4.pulse_stats.v_bus_min);
    v_boost_max = max(v_boost_max, model4.pulse_stats.v_bus_max);
    traceline->saturation_v_s = model4.pulse_stats.volt_seconds;

    traceline->Z_a = model4.z1;
    traceline->Z_b = model4.z2;
    traceline->Z_c = model4.z3;
    traceline->Z_d = model4.z4;

    // send notification: pulse current and watts
    if (pulse_counter % 50 == 0) {
        rms_current_clock.step();
        auto rms = model4.estimate_rms_current(rms_current_clock.dt_seconds);
        const float z4_freq = (model4.previous_frequency > 0.0f) ? model4.previous_frequency : pulse_carrier_frequency;
        float power_total =
            OUTPUT_STAGE.power_total(rms.a, model4.z1, z4_freq) +
            OUTPUT_STAGE.power_total(rms.b, model4.z2, z4_freq) +
            OUTPUT_STAGE.power_total(rms.c, model4.z3, z4_freq) +
            OUTPUT_STAGE.power_total(rms.d, model4.z4, z4_freq);
        float power_skin =
            OUTPUT_STAGE.power_skin(rms.a, model4.z1, z4_freq) +
            OUTPUT_STAGE.power_skin(rms.b, model4.z2, z4_freq) +
            OUTPUT_STAGE.power_skin(rms.c, model4.z3, z4_freq) +
            OUTPUT_STAGE.power_skin(rms.d, model4.z4, z4_freq);

        protobuf.transmit_notification_currents(
            rms.a / OUTPUT_STAGE.transformer.current_ratio,
            rms.b / OUTPUT_STAGE.transformer.current_ratio,
            rms.c / OUTPUT_STAGE.transformer.current_ratio,
            rms.d / OUTPUT_STAGE.transformer.current_ratio,
            abs(model4.total_stats.current_max.a) / OUTPUT_STAGE.transformer.current_ratio,
            abs(model4.total_stats.current_max.b) / OUTPUT_STAGE.transformer.current_ratio,
            abs(model4.total_stats.current_max.c) / OUTPUT_STAGE.transformer.current_ratio,
            abs(model4.total_stats.current_max.d) / OUTPUT_STAGE.transformer.current_ratio,
            power_total, power_skin,
            abs(driving_current_amps) / OUTPUT_STAGE.transformer.current_ratio
        );
        model4.total_stats.current_max = {};
        model4.total_stats.current_squared = {};
    }

    // send notification: model resistance estimation (low-side)
    if (pulse_counter % 50 == 10) {
        protobuf.transmit_notification_output_resistance(
            model4.z1.real(), model4.z1.imag(),
            model4.z2.real(), model4.z2.imag(),
            model4.z3.real(), model4.z3.imag(),
            model4.z4.real(), model4.z4.imag());
    }

    // send notification: skin resistance estimation (high-side)
    if ((pulse_counter % 50) == 20) {
        const float z4_freq = (model4.previous_frequency > 0.0f) ? model4.previous_frequency : pulse_carrier_frequency;
        Complex s1 = OUTPUT_STAGE.body_impedance(model4.z1, z4_freq);
        Complex s2 = OUTPUT_STAGE.body_impedance(model4.z2, z4_freq);
        Complex s3 = OUTPUT_STAGE.body_impedance(model4.z3, z4_freq);
        Complex s4 = OUTPUT_STAGE.body_impedance(model4.z4, z4_freq);
        g_protobuf->transmit_notification_skin_resistance(
            s1.real(), s1.imag(),
            s2.real(), s2.imag(),
            s3.real(), s3.imag(),
            s4.real(), s4.imag());
    }

    // v3.2: Stagger producer margin teleplot (pulse_counter % 100 == 30) from signal stats (pulse_counter % 50 == 40)
    // so UART telemetry frames are never sent back-to-back on the same loop iteration.
    if (pulse_counter % 100 == 30) {
        protobuf.transmit_notification_debug_teleplot("mo_min_prod_lead", static_cast<float>(model4.total_stats.min_producer_queue_lead));
        protobuf.transmit_notification_debug_teleplot("mo_max_prod_cycles", static_cast<float>(model4.total_stats.max_producer_sample_cycles));
        model4.total_stats.min_producer_queue_lead = FourphaseModel::max_producer_queue_length;
        model4.total_stats.max_producer_sample_cycles = 0;
    }

    // send notification: pulse stats (20 B MultiOscBinarySignalStatsPacket)
    if (pulse_counter % 50 == 40) {
        float volt_seconds = model4.total_stats.volt_seconds;
        model4.total_stats.volt_seconds = 0;
        protobuf.transmit_notification_signal_stats(
            actual_pulse_frequency,
            v_drive_max,
            std::min(1.f, volt_seconds / MODEL_MAXIMUM_VOLT_SECONDS),
            std::min(1.f, boostControl.utilizaton_percent(v_drive_max)));
        v_drive_max = 0;
    }
}

#endif