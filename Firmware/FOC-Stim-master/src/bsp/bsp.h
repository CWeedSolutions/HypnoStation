#ifndef FOCSTIM_BSP_H
#define FOCSTIM_BSP_H

#if defined(BOARD_FOCSTIM_V3)
#include "config_g431b_esc1.h"
#elif defined(BOARD_FOCSTIM_V4)
#include "config_g473re_focstim_v4.h"
#else
#error "Unrecognized board centered"
#endif

#include "../vec.h"
#include <functional>
#include <cstdint>

// Firmware & API Version Constants (v3.2 Pure Binary Architecture — replaces Nanopb version.pb.h)
#ifndef FOCSTIM_API_VERSION_DEFINED
#define FOCSTIM_API_VERSION_DEFINED
static constexpr int focstim_api_version_major    = 3;
static constexpr int focstim_api_version_minor    = 2;
static constexpr int focstim_api_version_revision = 0;
#endif


void BSP_Init();

// Enables/disables the triac handling Output enable pin for all drivers
void BSP_OutputEnable(bool a, bool b, bool c);
#ifdef BSP_ENABLE_FOURPHASE
void BSP_OutputEnable(bool a, bool b, bool c, bool d);
#endif

void BSP_DisableOutputs();

/*
Update the current sense offsets to cancel out some temperature drift in the driver ICs.
Call only when the drivers are enabled, PWM duty cycle at 50% and current is zero.
*/
void BSP_AdjustCurrentSenseOffsets();

void BSP_AttachPWMInterrupt(std::function<void()> fn);

// Set the PWM duty cycle for the 3 phases
// Atomic version disables update event during register write, use
// when calling from outside the PWM interrupt.
void BSP_SetPWM3(float a, float b, float c);
void BSP_SetPWM3Atomic(float a, float b, float c);
#ifdef BSP_ENABLE_FOURPHASE
void BSP_SetPWM4(float a, float b, float c, float d);
void BSP_SetPWM4Atomic(float a, float b, float c, float d);
#endif

// Read the phase currents in amps
Vec3f BSP_ReadPhaseCurrents3();
#ifdef BSP_ENABLE_FOURPHASE
Vec4f BSP_ReadPhaseCurrents4();
#endif

void BSP_WriteStatusLED(bool on);
void BSP_WriteFaultLED(bool on);

float BSP_ReadTemperatureSTM();         // returns STM internal temp sensor in °C
float BSP_ReadTemperatureOnboardNTC();  // returns onboard NTC sensor in °C

float BSP_ReadVBus();
float BSP_MaximumMeasurableCurrent();

#ifdef BOARD_FOCSTIM_V4
float BSP_ReadVSYS();
Vec2f BSP_ReadVSYSRange();
float BSP_ReadChipAnalogVoltage();
void BSP_SetBoostEnable(bool enable);
void BSP_SetBoostVoltage(float boost_voltage);
void BSP_SetBoostMinimumInputVoltage(float voltage);
void BSP_SetTriacEnable(bool enable);
float BSP_BoostDutyCycle();
void BSP_WriteGreenLedBrightness(float a);
void BSP_WriteRedLedBrightness(float a);
bool BSP_ReadPGood();
bool BSP_ReadEncoderButton();
uint16_t BSP_ReadEncoderPosition();

// Circular RX DMA helpers for USART2 (921600 8E1) to prevent RXNE overruns during 50 kHz ISRs.
void BSP_InitUartRxDma();
int BSP_UartRxAvailable();
int16_t BSP_UartRxRead();

enum LedPattern {
    Idle,
    Error,
    PlayingVeryLow,
    PlayingLow,
    PlayingMedium,
    PlayingHigh,
};
void BSP_WriteLedPattern(LedPattern pattern);

// Zero-hardware-mod safety protections (V4.3 Hardware Audit Protections 1..3):
// 1. Independent Hardware Watchdog (IWDG) so a hung MCU resets and floats PC6-PC9 (EN1-EN4 -> low).
// 2. COMP5/6/7 -> TIM1 BKIN hardware over-current trip at 1.50 A primary (2.25 V on IPROPI).
// 3. 50 kHz TIM1 ISR VMSENSE over-voltage cut (>= 31.0 V) + DAC1 pre-bias before BOOST_EN.
void BSP_InitWatchdog(uint32_t timeout_ms = 100);
void BSP_FeedWatchdog();
bool BSP_ConsumeComparatorOvercurrentTrip();
bool BSP_ConsumeBoostOvervoltageTrip();
#endif


void BSP_PrintDebugMsg(const char *fmt, ...);

#endif