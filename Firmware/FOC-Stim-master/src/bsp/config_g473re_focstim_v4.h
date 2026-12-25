#if defined(BOARD_FOCSTIM_V4)
#ifndef FOCSTIM_CONFIG_G473RE_FOCSTIM_V4_H
#define FOCSTIM_CONFIG_G473RE_FOCSTIM_V4_H

#include "../signals/transformers.h"
#include "../signals/output_stage.h"

// transformer and output stage specs
static constexpr OutputStage OUTPUT_STAGE = {
    .resistance = 0.68f,    // driver Rdson (0.28) + inductor DCR (~0.39 nom on SMDRI127-221MT; 0.30 assumed here for cal stability) + traces (0.1 ohm)
    .inductance = 220e-6f,  // µH
    .capacitance = 2.2e-6f, // µF
#ifdef TRANSFORMER_42TL004
    .transformer = XICON_42TL004,
#elif defined(TRANSFORMER_42TL001)
    .transformer = XICON_42TL001,
#else
#error no transformer type declared
#endif
};

// High-speed ESP32-S3 <-> STM32G473RE UART link (v3.1 Custom-Only Binary Fast-Path @ 921600 8E1)
#define STM32_HIGH_SPEED_UART_BAUD      921600U
#define STM32_BOOTLOADER_UART_BAUD      115200U
#define MULTI_OSC_MAX_BATCH_ENTRIES     32U     // Supports full 28-axis Multi-Oscillator state
#define MULTI_OSC_BINARY_PACKET_BYTES   68U     // v3.1: 68 B packed binary state struct (~74 B HDLC frame = 0.80 ms @ 921600 8E1)
#define MULTI_OSC_FAST_CUT_TAPER_SAMPLES 50U    // v3.1: 1.0 ms (50 samples @ 50 kHz) smooth raised-cosine mid-pulse fast-cut taper

// current limits & unified Multi-Oscillator watchdog / keepalive timeouts (Restim 4.0s fallback removed)
#define BODY_CURRENT_MAX  0.20f  // in amps
#define ESTOP_CURRENT_LIMIT_MARGIN 0.12f    // accounts for measurement noise, driving current
#define AXIS_WATCHDOG_RAMP_START_MULTI_OSC_SECONDS 0.25f // Item 6: start ramping to zero after 250ms without batch updates
#define AXIS_WATCHDOG_RAMP_DURATION_MULTI_OSC_SECONDS 0.15f // Item 6: ramp to zero over 150ms (0.0 A by 400ms)
#define AXIS_KEEPALIVE_TIMEOUT_MULTI_OSC_SECONDS 1.50f // Item 6 & 13: ramp reaches 0.0 A at 400ms; hard keepalive stop at 1.50s
#define AXIS_KEEPALIVE_TIMEOUT_SECONDS AXIS_KEEPALIVE_TIMEOUT_MULTI_OSC_SECONDS

// Zero-hardware-mod safety thresholds (V4.3 Hardware Audit Protections 1..3; Items 8 & 10)
// - STM32_IWDG_TIMEOUT_MS = 500U (500 ms nominal, safely above stm32duino 100 ms I2C_TIMEOUT_TICK).
// - DRIVER_HARDWARE_OCP_AMPS is derived from the active transformer ratio + 0.35 A ripple/margin,
//   capped at 1.92 A primary (1.682 A for 42TL004, 1.920 A for 42TL001; below 1.933 A ADC full scale).
#define STM32_IWDG_TIMEOUT_MS                   500U
#define DRIVER_HARDWARE_OCP_RIPPLE_MARGIN_AMPS  0.35f
#define DRIVER_HARDWARE_OCP_MAX_PRIMARY_AMPS    1.92f
static constexpr float DRIVER_HARDWARE_OCP_AMPS =
    ((BODY_CURRENT_MAX * OUTPUT_STAGE.transformer.current_ratio + DRIVER_HARDWARE_OCP_RIPPLE_MARGIN_AMPS) < DRIVER_HARDWARE_OCP_MAX_PRIMARY_AMPS)
        ? (BODY_CURRENT_MAX * OUTPUT_STAGE.transformer.current_ratio + DRIVER_HARDWARE_OCP_RIPPLE_MARGIN_AMPS)
        : DRIVER_HARDWARE_OCP_MAX_PRIMARY_AMPS;

// board temperature limits
#define MAXIMUM_TEMPERATURE 60.f    // degrees celsius.

// boost voltage control
#define STIM_DYNAMIC_VOLTAGE
#define BOOST_MINIMUM_VOLTAGE       10.f            // boost voltage setpoint (min)
#define BOOST_MAXIMUM_VOLTAGE       29.5f           // boost voltage setpoint (max)
#define BOOST_OVERVOLTAGE_THRESHOLD 31.f            // e-stop when exceeded (enforced at 50 kHz in TIM1 ISR)

// pwm
#define STIM_PWM_FREQ 50000 // TIM1 center-aligned switching frequency is 50.0 kHz (ARR=1699 @ 170 MHz)
#define STIM_PWM_MINIMUM_OFF_TIME 3e-6f // limited by pwm-rejection of current sense. Experimentally determined to be 2.6us.
#define STIM_PWM_MAX_DUTY_CYCLE float(1 - STIM_PWM_MINIMUM_OFF_TIME * STIM_PWM_FREQ)
#define STIM_PWM_MAX_VDRIVE (STIM_PWM_MAX_DUTY_CYCLE * STIM_BOOST_VOLTAGE_LOW_THRESHOLD)

// deadtime compensation
#define DEADTIME_COMPENSATION_ENABLE
#define DEADTIME_COMPENSATION_MAGIC_VALUE  185e-9f   // experimentally determined. Close to driver deadtime (200ns).
#define DEADTIME_COMPENSATION_PERCENTAGE (DEADTIME_COMPENSATION_MAGIC_VALUE * STIM_PWM_FREQ)
#define DEADTIME_COMPENSATION_CURRENT_THRESHOLD .025f // experimentally determined (at 22v)

// initial conditions and limits for the model
#define MODEL_IMPEDANCE_INIT {5.5f, 1.3}    // 110ohm resistors with 42TL004 @ 1000hz
#define MODEL_RESISTANCE_MIN 1.4f
#define MODEL_RESISTANCE_MAX 80.f
#define MODEL_PHASE_ANGLE_MIN -1.5f
#define MODEL_PHASE_ANGLE_MAX 1.5f

// transformer saturation
#define MODEL_FIXED_RESISTANCE      1.7f        // traces (0.1) + driver Rdson (0.3) + low pass filter (0.3) + transformer low-side resistance (1.0)
#define MODEL_MAXIMUM_VOLT_SECONDS  900e-6f     // Xicon 42TL004 and 42TL001 saturation_lv knee (transformers.h)

// I2C clocks: Keep all devices on the shared 4.7k pull-up bus (PA15/PB9) at 400 kHz Fast-Mode
// so 1 MHz clocks never desynchronize the SSD1306 controller or ESP32-S3 I2C slave peripheral.
#define I2C_CLOCK_NORMAL        400'000ULL
#define I2C_CLOCK_DISPLAY       400'000ULL
#define I2C_CLOCK_LSM6DSOX      400'000ULL
#define I2C_CLOCK_MICROPRESSURE 400'000ULL
#define I2C_CLOCK_BQ27411       400'000ULL
#define I2C_CLOCK_ESP32         400'000ULL

#ifndef CURRENT_SENSE_SCALE_HALF
#define CURRENT_SENSE_SCALE_HALF
#endif
#ifndef BSP_ENABLE_FOURPHASE
#define BSP_ENABLE_FOURPHASE
#endif
#ifndef BATTERY_ENABLE
#define BATTERY_ENABLE
#endif

#endif
#endif
