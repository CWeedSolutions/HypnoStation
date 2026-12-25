#if defined(BOARD_FOCSTIM_V4)

#include "bsp.h"
#include "utils.h"
#include "foc_utils.h"
#include "protobuf_api.h"

#include <stm32g4xx_ll_dac.h>
#include <stm32g4xx_ll_comp.h>
#include <stm32g4xx_ll_exti.h>
#include <algorithm>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif
#include <cmath>


#define ADC_VOLTAGE 2.9f
#define ADC_SCALE   4095
#define DAC_MAX_VALUE 4095

#define LED_TIMER_FREQ_Hz       1'000'000UL
#define LED_TIMER_PWM_FREQ_Hz   1000UL
#define LED_TIMER_PEAK          (LED_TIMER_FREQ_Hz / LED_TIMER_PWM_FREQ_Hz)
#define RED_LED_BRIGHTNESS      1.0f

#define DRIVER_RISEN 1000
#define DRIVER_KISEN 1500 // µa / A
#define DRIVER_SENSE_CURENT_TO_COIL_CURRENT (1e6f / DRIVER_KISEN)

// V4.3 Hardware Audit Protection #2 & #3 constants:
// - Boost FB network: V_M = 34.43 V at DAC = 0 V, 31.00 V at DAC = 387 counts, 30.00 V at DAC = 500 counts.
//   Clamping DAC1 >= BOOST_DAC_MIN_SAFE_VALUE (450 counts = 0.319 V -> V_M <= 30.4 V) guarantees firmware
//   can never command > 30.4 V even on math edge cases.
// - VMSENSE (200k / 20k = 11:1 divider, VREF+ = 2.9 V): 31.0 V = 2.8182 V at PB2 = 3979 ADC counts.
// - Driver hardware OCP (COMP5/6/7 -> TIM1 BKIN): 1.50 A coil current * 1.5 V/A (IPROPI) = 2.250 V = 3177 DAC counts.
static constexpr uint16_t BOOST_DAC_MIN_SAFE_VALUE = 450U;
static constexpr uint16_t VM_SENSE_OVERVOLTAGE_ADC_COUNTS =
    static_cast<uint16_t>((BOOST_OVERVOLTAGE_THRESHOLD / 11.0f) * (static_cast<float>(ADC_SCALE) / ADC_VOLTAGE) + 0.5f);
static constexpr uint16_t DRIVER_OCP_DAC_COUNTS =
    static_cast<uint16_t>(((DRIVER_HARDWARE_OCP_AMPS * DRIVER_KISEN * 1e-6f * DRIVER_RISEN) / ADC_VOLTAGE) * static_cast<float>(DAC_MAX_VALUE) + 0.5f);


#define ADC_SAMPLETIME_CURRENT_SENSE    ADC_SAMPLETIME_12CYCLES_5   // [ 12.5 + 12.5] clocks = 0.58µs
#define ADC_SAMPLETIME_VREFINT          ADC_SAMPLETIME_247CYCLES_5  // [247.5 + 12.5] clocks = 6.11µs   (datasheet: min 4µs)
#define ADC_SAMPLETIME_V_TS             ADC_SAMPLETIME_247CYCLES_5  // [247.5 + 12.5] clocks = 6.11µs   (datasheet: min 5µs)
#define ADC_SAMPLETIME_VBAT             ADC_SAMPLETIME_640CYCLES_5  // [640.5 + 12.5] clocks = 15.4µs   (datasheet: min 12µs)
#define ADC_SAMPLETIME_VM               ADC_SAMPLETIME_640CYCLES_5  // [640.5 + 12.5] clocks = 15.4µs
#define ADC_SAMPLETIME_VSYS             ADC_SAMPLETIME_640CYCLES_5  // [640.5 + 12.5] clocks = 15.4µs

// experimentally determined to be right in the middle of the triangular current waveform.
// Not sure why this isn't equal to driver propagation delay minus half the sampletime.
#define ADC_CURRENT_SENSE_DELAY         290e-9f     // seconds
#define ADC_TRIGGER_FREQ                10000
#define ADC_TRIGGER_DELAY               (ADC_CURRENT_SENSE_DELAY + 1e-6f)

// Drivers EN1 (enable) pins. Output
#define DRIVER_ENABLE_GPIO_PORT GPIOC
#define DRIVER_A_ENABLE_PIN LL_GPIO_PIN_7  // PC7
#define DRIVER_B_ENABLE_PIN LL_GPIO_PIN_9  // PC9
#define DRIVER_C_ENABLE_PIN LL_GPIO_PIN_8  // PC8
#define DRIVER_D_ENABLE_PIN LL_GPIO_PIN_6  // PC6

// Drivers EN2 (direction) pins. Output via TIM1
#define DRIVER_DIN_GPIO_PORT GPIOA
#define DRIVER_A_DIN_PIN LL_GPIO_PIN_10   // PA10 DIN4 AF6  tim1_ch3
#define DRIVER_B_DIN_PIN LL_GPIO_PIN_11   // PA11 DIN1 AF11 tim1_ch4
#define DRIVER_C_DIN_PIN LL_GPIO_PIN_8    // PA8  DIN2 AF6  tim1_ch1
#define DRIVER_D_DIN_PIN LL_GPIO_PIN_9    // PA9  DIN3 AF6  tim1_ch2

// Driver IPROPI current sense pins. Analog input (opamp)
#define SEN_GPIO_PORT GPIOB
#define SEN_A_PIN LL_GPIO_PIN_12    // PB12 opamp6   ADC_CHANNEL_VOPAMP6 on ADC4
#define SEN_B_PIN LL_GPIO_PIN_14    // PB14 opamp2   ADC_CHANNEL_VOPAMP2 on ADC2 (also COMP7_INP)
#define SEN_C_PIN LL_GPIO_PIN_13    // PB13 opamp3   ADC_CHANNEL_VOPAMP3_ADC3    (also COMP5_INP)
#define SEN_D_PIN LL_GPIO_PIN_11    // PB11 opamp4   ADC_CHANNEL_VOPAMP4 on ADC5 (also COMP6_INP)

// triac for phase 'D' enable. Output
#define OUT_D_EN_GPIO_PORT GPIOB
#define OUT_D_EN_PIN LL_GPIO_PIN_4   // PB4

// boost enable. Output open-drain with pullup enabled
#define BOOST_EN_GPIO_PORT GPIOB
#define BOOST_EN_PIN LL_GPIO_PIN_10 // PB10

// boost control. DAC1_OUT1
#define BOOST_DAC_GPIO_PORT GPIOA
#define BOOST_DAC_PIN LL_GPIO_PIN_4 // PA4

// VM sense, ADC2_IN12
#define VM_SENSE_GPIO_PORT GPIOB
#define VM_SENSE_PIN LL_GPIO_PIN_2  // PB2
#define ADC2_CHANNEL_VM_SENSE       ADC_CHANNEL_12

// VSYS sense, ADC2_IN15 and ADC4_IN5
#define VSYS_SENSE_GPIO_PORT GPIOB
#define VSYS_SENSE_PIN LL_GPIO_PIN_15 // PB15
#define ADC4_CHANNEL_VSYS_SENSE     ADC_CHANNEL_5

// VSYS comp, COMP1_INP
#define VSYS_COMP_GPIO_PORT GPIOB
#define VSYS_COMP_PIN LL_GPIO_PIN_1 // PB1
#define EXTI_LINE_VSYS_COMP         LL_EXTI_LINE_21

// PGOOD. Input
#define PGOOD_GPIO_PORT GPIOF
#define PGOOD_PIN LL_GPIO_PIN_1 // PF1-OSC_OUT

// Fault LED. Output via TIM20_CH2 (AF6)
#define LED_FAULT_GPIO_PORT GPIOC
#define LED_FAULT_PIN LL_GPIO_PIN_2 // PC2

// Frontpanel button (input pullup) / encoder (input)
#define ENCODER_GPIO_PORT GPIOA
#define ENCODER_BUTTON_PIN LL_GPIO_PIN_5 // PA5
#define ENCODER_A_PIN LL_GPIO_PIN_6      // PA6 TIM3_CH1 (AF2)
#define ENCODER_B_PIN LL_GPIO_PIN_7      // PA7 TIM3_CH2 (AF2)

// STM32 sleep pin to esp32. Input (TOOD: pullup/down?)
#define STM32_SLEEP_GPIO_PORT GPIOB
#define STM32_SLEEP_PIN LL_GPIO_PIN_7    // PB7

enum Priority {
    PRIO_COMP = 0,
    PRIO_DMA = 1,
    PRIO_TIM1_BOOKKEEPING = 2,
    PRIO_LED = 3,
};


static TIM_TypeDef *const pwm_timer = TIM1;
static TIM_TypeDef *const adc_trigger_timer = TIM2;
static TIM_TypeDef *const encoder_timer = TIM3;
static TIM_TypeDef *const app_and_led_timer = TIM20;

static COMP_TypeDef *const vsys_comp = COMP1;
static COMP_TypeDef *const phase_c_ocp_comp = COMP5; // PB13 = SEN_C
static COMP_TypeDef *const phase_d_ocp_comp = COMP6; // PB11 = SEN_D
static COMP_TypeDef *const phase_b_ocp_comp = COMP7; // PB14 = SEN_B
static DAC_TypeDef *const vsys_comp_dac = DAC3;
static DAC_TypeDef *const phase_ocp_dac = DAC4;      // DAC4_CH1 -> COMP5/COMP7 INM, DAC4_CH2 -> COMP6 INM
static DAC_TypeDef *const boost_control_dac = DAC1;
static USART_TypeDef *const usart2 = USART2;

struct BSP {
    BSP() {
        boost_dac_value = DAC_MAX_VALUE;
    }

    OPAMP_HandleTypeDef opamp2; // current b
    OPAMP_HandleTypeDef opamp3; // current c
    OPAMP_HandleTypeDef opamp4; // current a
    OPAMP_HandleTypeDef opamp6; // current d

    ADC_HandleTypeDef adc1; // regular: vrefint
    ADC_HandleTypeDef adc2; // regular: vm_sense        injected: b
    ADC_HandleTypeDef adc3; //                          injected: c     // TODO: add vbat?
    ADC_HandleTypeDef adc4; // regular: vsys_sense      injected: a
    ADC_HandleTypeDef adc5; // regular: ts              injected: d

    DMA_HandleTypeDef dma1;
    DMA_HandleTypeDef dma2;
    // DMA_HandleTypeDef dma3;
    DMA_HandleTypeDef dma4;
    DMA_HandleTypeDef dma5;
    DMA_HandleTypeDef dma_usart2_rx;

    static constexpr uint16_t UART_RX_DMA_BUF_SIZE = 1024U;
    volatile uint8_t uart_rx_dma_buf[UART_RX_DMA_BUF_SIZE];
    uint16_t uart_rx_dma_read_idx = 0U;
    bool uart_rx_dma_active = false;


    union {
        uint16_t adc1_buffer[1];
        struct {
            volatile uint16_t vrefint;
        };
    };
    union {
        uint16_t adc2_buffer[1];
        struct {
            volatile uint16_t vm_sense;
        };
    };
    union {
        uint16_t adc4_buffer[1];
        struct {
            volatile uint16_t vsys_sense;
        };
    };
    union {
        uint16_t adc5_buffer[1];
        struct {
            volatile uint16_t v_ts;
        };
    };

    std::function<void()> pwm_callback;

    volatile int vsys_high_cycles = 0;
    volatile uint16_t boost_dac_value = DAC_MAX_VALUE;
    volatile bool comp_ocp_tripped = false;
    volatile bool boost_ovp_tripped = false;
    volatile bool watchdog_enabled = false;
    uint32_t boost_on_cycles;
    uint32_t boost_off_cycles;

    uint16_t vsys_min = 0;
    uint16_t vsys_max = 0;

    float current_a_offset = 0;
    float current_b_offset = 0;
    float current_c_offset = 0;
    float current_d_offset = 0;

    LedPattern led_pattern;
    uint32_t led_pattern_progress;

    static uint16_t current_a() {
        return ADC4->JDR1;
    }
    static uint16_t current_b() {
        return ADC2->JDR1;
    }
    static uint16_t current_c() {
        return ADC3->JDR1;
    }
    static uint16_t current_d() {
        return ADC5->JDR1;
    }
};

BSP bsp = {};

static void enableInterruptWithPrio(IRQn_Type intr, int prio)
{
    NVIC_ClearPendingIRQ(intr);
    NVIC_SetPriority(intr, prio);
    NVIC_EnableIRQ(intr);
}

static uint32_t tim1_clk() {
    return HAL_RCC_GetPCLK2Freq();
};

static uint32_t tim2_clk()
{
    RCC_ClkInitTypeDef clkconfig;
    uint32_t flash_latency;

    HAL_RCC_GetClockConfig(&clkconfig, &flash_latency);

    if (clkconfig.APB1CLKDivider == RCC_HCLK_DIV1)
        return HAL_RCC_GetPCLK1Freq();
    else
        return HAL_RCC_GetPCLK1Freq() * 2;
}

void initGPIO()
{
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_GPIOC_CLK_ENABLE();
    __HAL_RCC_GPIOD_CLK_ENABLE();
    __HAL_RCC_GPIOF_CLK_ENABLE();

    // TODO: bootloader pin

    // Drivers EN1 (enable) pins. Output
    LL_GPIO_SetPinMode(DRIVER_ENABLE_GPIO_PORT, DRIVER_A_ENABLE_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_SetPinMode(DRIVER_ENABLE_GPIO_PORT, DRIVER_B_ENABLE_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_SetPinMode(DRIVER_ENABLE_GPIO_PORT, DRIVER_C_ENABLE_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_SetPinMode(DRIVER_ENABLE_GPIO_PORT, DRIVER_D_ENABLE_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_ResetOutputPin(DRIVER_ENABLE_GPIO_PORT, DRIVER_A_ENABLE_PIN | DRIVER_B_ENABLE_PIN | DRIVER_C_ENABLE_PIN | DRIVER_D_ENABLE_PIN);

    // Drivers EN2 (direction) pins. Output via TIM1
    LL_GPIO_SetPinMode(DRIVER_DIN_GPIO_PORT, DRIVER_A_DIN_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetPinMode(DRIVER_DIN_GPIO_PORT, DRIVER_B_DIN_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetPinMode(DRIVER_DIN_GPIO_PORT, DRIVER_C_DIN_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetPinMode(DRIVER_DIN_GPIO_PORT, DRIVER_D_DIN_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetAFPin_8_15(DRIVER_DIN_GPIO_PORT, DRIVER_A_DIN_PIN, LL_GPIO_AF_6);
    LL_GPIO_SetAFPin_8_15(DRIVER_DIN_GPIO_PORT, DRIVER_B_DIN_PIN, LL_GPIO_AF_11);
    LL_GPIO_SetAFPin_8_15(DRIVER_DIN_GPIO_PORT, DRIVER_C_DIN_PIN, LL_GPIO_AF_6);
    LL_GPIO_SetAFPin_8_15(DRIVER_DIN_GPIO_PORT, DRIVER_D_DIN_PIN, LL_GPIO_AF_6);
    LL_GPIO_SetPinSpeed(DRIVER_DIN_GPIO_PORT, DRIVER_A_DIN_PIN, LL_GPIO_SPEED_FREQ_VERY_HIGH);
    LL_GPIO_SetPinSpeed(DRIVER_DIN_GPIO_PORT, DRIVER_B_DIN_PIN, LL_GPIO_SPEED_FREQ_VERY_HIGH);
    LL_GPIO_SetPinSpeed(DRIVER_DIN_GPIO_PORT, DRIVER_C_DIN_PIN, LL_GPIO_SPEED_FREQ_VERY_HIGH);
    LL_GPIO_SetPinSpeed(DRIVER_DIN_GPIO_PORT, DRIVER_D_DIN_PIN, LL_GPIO_SPEED_FREQ_VERY_HIGH);
    LL_GPIO_SetPinOutputType(DRIVER_DIN_GPIO_PORT, DRIVER_A_DIN_PIN, LL_GPIO_OUTPUT_PUSHPULL);
    LL_GPIO_SetPinOutputType(DRIVER_DIN_GPIO_PORT, DRIVER_B_DIN_PIN, LL_GPIO_OUTPUT_PUSHPULL);
    LL_GPIO_SetPinOutputType(DRIVER_DIN_GPIO_PORT, DRIVER_C_DIN_PIN, LL_GPIO_OUTPUT_PUSHPULL);
    LL_GPIO_SetPinOutputType(DRIVER_DIN_GPIO_PORT, DRIVER_D_DIN_PIN, LL_GPIO_OUTPUT_PUSHPULL);

    // Driver IPROPI current sense pins. Analog input (opamp)
    LL_GPIO_SetPinMode(SEN_GPIO_PORT, SEN_B_PIN, LL_GPIO_MODE_ANALOG);
    LL_GPIO_SetPinMode(SEN_GPIO_PORT, SEN_C_PIN, LL_GPIO_MODE_ANALOG);
    LL_GPIO_SetPinMode(SEN_GPIO_PORT, SEN_D_PIN, LL_GPIO_MODE_ANALOG);
    LL_GPIO_SetPinMode(SEN_GPIO_PORT, SEN_A_PIN, LL_GPIO_MODE_ANALOG);

    // triac for phase 'D' enable. Output
    LL_GPIO_SetPinMode(OUT_D_EN_GPIO_PORT, OUT_D_EN_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_ResetOutputPin(OUT_D_EN_GPIO_PORT, OUT_D_EN_PIN); // disable triac

    // boost enable. Output open-drain with pullup enabled
    LL_GPIO_SetPinMode(BOOST_EN_GPIO_PORT, BOOST_EN_PIN, LL_GPIO_MODE_OUTPUT);
    LL_GPIO_SetPinOutputType(BOOST_EN_GPIO_PORT, BOOST_EN_PIN, LL_GPIO_OUTPUT_OPENDRAIN);
    LL_GPIO_SetPinPull(BOOST_EN_GPIO_PORT, BOOST_EN_PIN, LL_GPIO_PULL_UP);
    LL_GPIO_ResetOutputPin(BOOST_EN_GPIO_PORT, BOOST_EN_PIN); // disable boost

    // boost control. DAC1_OUT1
    LL_GPIO_SetPinMode(BOOST_DAC_GPIO_PORT, BOOST_DAC_PIN, LL_GPIO_MODE_ANALOG);

    // VM sense, ADC2_IN12
    LL_GPIO_SetPinMode(VM_SENSE_GPIO_PORT, VM_SENSE_PIN, LL_GPIO_MODE_ANALOG);

    // VSYS sense, ADC2_IN15
    LL_GPIO_SetPinMode(VSYS_SENSE_GPIO_PORT, VSYS_SENSE_PIN, LL_GPIO_MODE_ANALOG);

    // VSYS comp, COMP1_INP
    LL_GPIO_SetPinMode(VSYS_COMP_GPIO_PORT, VSYS_COMP_PIN, LL_GPIO_MODE_ANALOG);

    // PGOOD. Input
    LL_GPIO_SetPinMode(PGOOD_GPIO_PORT, PGOOD_PIN, LL_GPIO_MODE_INPUT);

    // Fault LED. Output via TIM20_CH2 (AF6)
    LL_GPIO_SetPinMode(LED_FAULT_GPIO_PORT, LED_FAULT_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetAFPin_0_7(LED_FAULT_GPIO_PORT, LED_FAULT_PIN, LL_GPIO_AF_6);

    // Frontpanel button (input pullup; PA5 has no external pull-up, only R41=1k series)
    // Encoder A/B (no internal pull-up: V4.3 has external 10k pull-ups R37/R38 ahead of 10k series R30/R36;
    // enabling internal ~25-40k pull-ups formed a divider degrading V_OL to 0.95 V vs 0.99 V V_IL,max)
    LL_GPIO_SetPinMode(ENCODER_GPIO_PORT, ENCODER_BUTTON_PIN, LL_GPIO_MODE_INPUT);
    LL_GPIO_SetPinPull(ENCODER_GPIO_PORT, ENCODER_BUTTON_PIN, LL_GPIO_PULL_UP);
    LL_GPIO_SetPinMode(ENCODER_GPIO_PORT, ENCODER_A_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetPinPull(ENCODER_GPIO_PORT, ENCODER_A_PIN, LL_GPIO_PULL_NO);
    LL_GPIO_SetAFPin_0_7(ENCODER_GPIO_PORT, ENCODER_A_PIN, LL_GPIO_AF_2);
    LL_GPIO_SetPinMode(ENCODER_GPIO_PORT, ENCODER_B_PIN, LL_GPIO_MODE_ALTERNATE);
    LL_GPIO_SetPinPull(ENCODER_GPIO_PORT, ENCODER_B_PIN, LL_GPIO_PULL_NO);
    LL_GPIO_SetAFPin_0_7(ENCODER_GPIO_PORT, ENCODER_B_PIN, LL_GPIO_AF_2);


    // default states
    BSP_OutputEnable(false, false, false, false);
}

void initPwm()
{
    __HAL_RCC_TIM1_CLK_ENABLE();

    // configure timer frequency
    uint32_t overflow = tim1_clk() / (STIM_PWM_FREQ * 2);
    uint32_t period = overflow / 0x10000 + 1;
    pwm_timer->PSC = period - 1;
    pwm_timer->ARR = overflow / period - 1;

    // pwm mode, update event every full period
    pwm_timer->RCR = 1;
    pwm_timer->CR1 |= TIM_COUNTERMODE_CENTERALIGNED3;

    // pwm mode 1 and preload enable
    pwm_timer->CCMR1 |= TIM_CCMR1_OC1PE | TIM_CCMR1_OC1M_2 | TIM_CCMR1_OC1M_1;
    pwm_timer->CCMR1 |= TIM_CCMR1_OC2PE | TIM_CCMR1_OC2M_2 | TIM_CCMR1_OC2M_1;
    pwm_timer->CCMR2 |= TIM_CCMR2_OC3PE | TIM_CCMR2_OC3M_2 | TIM_CCMR2_OC3M_1;
    pwm_timer->CCMR2 |= TIM_CCMR2_OC4PE | TIM_CCMR2_OC4M_2 | TIM_CCMR2_OC4M_1;

    pwm_timer->CCR1 = 0;
    pwm_timer->CCR2 = 0;
    pwm_timer->CCR3 = 0;
    pwm_timer->CCR4 = 0;

    // flip polarity (because DRV8231A)
    pwm_timer->CCER |= TIM_CCER_CC1P | TIM_CCER_CC2P | TIM_CCER_CC3P | TIM_CCER_CC4P;

    // only generate interrupt on timer overflow, not EGR
    pwm_timer->CR1  |= TIM_CR1_URS;

    // enable update interrupt
    pwm_timer->DIER |= TIM_DIER_UIE;

    // force outputs low after break event.
    pwm_timer->BDTR |= TIM_BDTR_OSSI;

    // use update event to trigger TIM1_TRGO
    pwm_timer->CR2 |= LL_TIM_TRGO_UPDATE;   // tim1 update (= pwm peak) triggers TIM1_TRGO

    enableInterruptWithPrio(TIM1_UP_TIM16_IRQn, PRIO_TIM1_BOOKKEEPING); // TIM1_UP_TIM16_IRQHandler

    // Setup OC5 to trigger TIM1_TRGO2 a specific time after pwm peak.
    // pwm mode 1 and preload enable
    pwm_timer->CCMR3 |= TIM_CCMR3_OC5PE | TIM_CCMR3_OC5M_2 | TIM_CCMR3_OC5M_1;
    uint32_t delay_ticks = static_cast<uint32_t>((ADC_CURRENT_SENSE_DELAY * STIM_PWM_FREQ) * (overflow * 2) + 0.5f);
    pwm_timer->CCR5 = pwm_timer->ARR - delay_ticks; // note: fails if 0 or equal to ARR
    pwm_timer->CR2 |= LL_TIM_TRGO2_OC5; // OC5 triggers TIM1_TRGO2
}

void initADCTriggerTimer()
{
    __HAL_RCC_TIM2_CLK_ENABLE();

    uint32_t clk = tim2_clk();
    adc_trigger_timer->PSC = 0;
    adc_trigger_timer->ARR = (clk / ADC_TRIGGER_FREQ) - 1;
    adc_trigger_timer->CCR1 = uint32_t(ADC_TRIGGER_DELAY * float(clk));

    adc_trigger_timer->EGR |= TIM_EGR_UG;  // force update of shadow registers
    adc_trigger_timer->CR1 |= TIM_CR1_OPM; // set one-pulse-mode
    adc_trigger_timer->CR2 |= LL_TIM_TRGO_OC1REF;   // select OC1 event as trigger output

    // Item 5: Slave trigger-mode setup (ITR0 = TIM1, trigger mode) and retriggerable OPM mode 2
    // so T2_TRGO fires on every TIM1 cycle to sample ADC1 (VREFINT), ADC4 (VSYS), and ADC5 (v_ts).
    MODIFY_REG(adc_trigger_timer->SMCR, TIM_SMCR_TS_Msk, TIM_TS_ITR0);                      // internal trigger tim_itr0 = TIM1
    MODIFY_REG(adc_trigger_timer->SMCR, TIM_SMCR_SMS_Msk, TIM_SMCR_SMS_2 | TIM_SMCR_SMS_1); // trigger mode (start, no reset)
    MODIFY_REG(adc_trigger_timer->CCMR1, TIM_CCMR1_OC1M_Msk, TIM_CCMR1_OC1M_3 | TIM_CCMR1_OC1M_0); // Retriggerable OPM mode 2
}

void initLedTimer()
{
    __HAL_RCC_TIM20_CLK_ENABLE();

    uint32_t prescaler = SystemCoreClock / LED_TIMER_FREQ_Hz;
    app_and_led_timer->PSC = prescaler - 1;
    app_and_led_timer->ARR = LED_TIMER_PEAK - 1;

    app_and_led_timer->EGR |= TIM_EGR_UG; // Force update of shadow registers.
    app_and_led_timer->CR1 |= TIM_CR1_URS; // Only overflow generates interrupt.
    app_and_led_timer->DIER |= TIM_DIER_UIE; // Enable update interrupt.

    // pwm mode 1 and preload enable
    app_and_led_timer->CCMR1 |= TIM_CCMR1_OC2PE | TIM_CCMR1_OC2M_2 | TIM_CCMR1_OC2M_1; // ch2 = red
    app_and_led_timer->CCER |= TIM_CCER_CC2E;
    app_and_led_timer->CCR2 = 0;
    app_and_led_timer->BDTR |= TIM_BDTR_MOE;

    enableInterruptWithPrio(TIM20_UP_IRQn, PRIO_LED);
    app_and_led_timer->CR1 |= TIM_CR1_CEN;
}

void configureOpamp(OPAMP_HandleTypeDef *hopamp, OPAMP_TypeDef *instance, uint32_t vinp_pin) {
    hopamp->Instance = instance;
    hopamp->Init.PowerMode = OPAMP_POWERMODE_HIGHSPEED;
    hopamp->Init.Mode = OPAMP_FOLLOWER_MODE;
    hopamp->Init.NonInvertingInput = vinp_pin;
    hopamp->Init.InternalOutput = ENABLE;
    hopamp->Init.TimerControlledMuxmode = OPAMP_TIMERCONTROLLEDMUXMODE_DISABLE;
    hopamp->Init.PgaConnect = OPAMP_PGA_CONNECT_INVERTINGINPUT_NO;
    hopamp->Init.UserTrimming = OPAMP_TRIMMING_FACTORY;

    HAL_StatusTypeDef status;
    status = HAL_OPAMP_Init(hopamp);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("opamp init failed %i\n", status);
        Error_Handler();
    }

    status = HAL_OPAMP_Start(hopamp);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("opamp start failed %i\n", status);
        Error_Handler();
    }
}

void initOpamp()
{
    // Item 3: Restore upstream VINP routing matching STM32G473RE datasheet & V4.3 PCB netlist:
    // - Current B (ISEN1+): PB14 = OPAMP2_VINP1 (IO1) -> internal OPAMP2_VOUT (ADC2_IN16)
    configureOpamp(&bsp.opamp2, OPAMP2, OPAMP_NONINVERTINGINPUT_IO1);
    // - Current C (ISEN2+): PB13 = OPAMP3_VINP1 (IO1) -> internal OPAMP3_VOUT (ADC3_IN13)
    configureOpamp(&bsp.opamp3, OPAMP3, OPAMP_NONINVERTINGINPUT_IO1);
    // - Current D (ISEN3+): PB11 = OPAMP4_VINP2 (IO2) -> internal OPAMP4_VOUT (ADC5_IN5)
    configureOpamp(&bsp.opamp4, OPAMP4, OPAMP_NONINVERTINGINPUT_IO2);
    // - Current A (ISEN4+): PB12 = OPAMP6_VINP0 (IO0) -> internal OPAMP6_VOUT (ADC4_IN17)
    configureOpamp(&bsp.opamp6, OPAMP6, OPAMP_NONINVERTINGINPUT_IO0);
}


void configureADC1(ADC_HandleTypeDef *hadc)
{
    ADC_MultiModeTypeDef multimode = {0};
    ADC_ChannelConfTypeDef sConfig = {0};

    /** Common config
     */
    hadc->Instance = ADC1;
    hadc->Init.ClockPrescaler = ADC_CLOCK_ASYNC_DIV4;
    hadc->Init.Resolution = ADC_RESOLUTION_12B;
    hadc->Init.DataAlign = ADC_DATAALIGN_RIGHT;
    hadc->Init.GainCompensation = 0;
    hadc->Init.ScanConvMode = ADC_SCAN_ENABLE;
    hadc->Init.EOCSelection = ADC_EOC_SINGLE_CONV;
    hadc->Init.LowPowerAutoWait = DISABLE;
    hadc->Init.ContinuousConvMode = DISABLE;
    hadc->Init.NbrOfConversion = 1;
    hadc->Init.DiscontinuousConvMode = DISABLE;
    hadc->Init.ExternalTrigConv = ADC_EXTERNALTRIG_T2_TRGO;
    hadc->Init.ExternalTrigConvEdge = ADC_EXTERNALTRIGCONVEDGE_RISING;
    hadc->Init.DMAContinuousRequests = ENABLE;
    hadc->Init.Overrun = ADC_OVR_DATA_PRESERVED;
    if (HAL_ADC_Init(hadc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_Init failed!\n");
        Error_Handler();
    }

    /** Configure the ADC multi-mode
     */
    multimode.Mode = ADC_MODE_INDEPENDENT;
    if (HAL_ADCEx_MultiModeConfigChannel(hadc, &multimode) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADCEx_MultiModeConfigChannel failed!\n");
        Error_Handler();
    }

    sConfig.SingleDiff = ADC_SINGLE_ENDED;
    sConfig.OffsetNumber = ADC_OFFSET_NONE;
    sConfig.Offset = 0;

    // vrefint
    sConfig.Channel = ADC_CHANNEL_VREFINT;
    sConfig.Rank = ADC_REGULAR_RANK_1;
    sConfig.SamplingTime = ADC_SAMPLETIME_VREFINT;
    if (HAL_ADC_ConfigChannel(hadc, &sConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_ConfigChannel failed!");
        Error_Handler();
    }
}

void configureADC2(ADC_HandleTypeDef *hadc)
{
    ADC_ChannelConfTypeDef sConfig = {0};

    /** Common config
     */
    hadc->Instance = ADC2;
    hadc->Init.ClockPrescaler = ADC_CLOCK_ASYNC_DIV4;
    hadc->Init.Resolution = ADC_RESOLUTION_12B;
    hadc->Init.DataAlign = ADC_DATAALIGN_RIGHT;
    hadc->Init.GainCompensation = 0;
    hadc->Init.ScanConvMode = ADC_SCAN_ENABLE;
    hadc->Init.EOCSelection = ADC_EOC_SINGLE_CONV;
    hadc->Init.LowPowerAutoWait = DISABLE;
    hadc->Init.ContinuousConvMode = DISABLE;
    hadc->Init.NbrOfConversion = 1;
    hadc->Init.DiscontinuousConvMode = DISABLE;
    hadc->Init.ExternalTrigConv = ADC_EXTERNALTRIG_T1_TRGO; // trigger at peak of pwm
    hadc->Init.ExternalTrigConvEdge = ADC_EXTERNALTRIGCONVEDGE_RISING;
    hadc->Init.DMAContinuousRequests = ENABLE;
    hadc->Init.Overrun = ADC_OVR_DATA_PRESERVED;
    if (HAL_ADC_Init(hadc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_Init failed!\n");
        Error_Handler();
    }
    sConfig.SingleDiff = ADC_SINGLE_ENDED;
    sConfig.OffsetNumber = ADC_OFFSET_NONE;
    sConfig.Offset = 0;

    // vm_sense
    sConfig.Channel = ADC2_CHANNEL_VM_SENSE;
    sConfig.Rank = ADC_REGULAR_RANK_1;
    sConfig.SamplingTime = ADC_SAMPLETIME_VM;
    if (HAL_ADC_ConfigChannel(hadc, &sConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_ConfigChannel failed!");
        Error_Handler();
    }

    // current b
    ADC_InjectionConfTypeDef sInjectedConfig = {0};
    sInjectedConfig.InjectedChannel = ADC_CHANNEL_VOPAMP2;
    sInjectedConfig.InjectedRank = ADC_INJECTED_RANK_1;
    sInjectedConfig.InjectedNbrOfConversion = 1;
    sInjectedConfig.InjectedSamplingTime = ADC_SAMPLETIME_CURRENT_SENSE;
    sInjectedConfig.InjectedSingleDiff = ADC_SINGLE_ENDED;
    sInjectedConfig.ExternalTrigInjecConv = ADC_EXTERNALTRIGINJEC_T1_TRGO2;
    sInjectedConfig.ExternalTrigInjecConvEdge = ADC_EXTERNALTRIGINJECCONV_EDGE_RISING;
    sInjectedConfig.AutoInjectedConv = DISABLE;
    sInjectedConfig.InjectedDiscontinuousConvMode = DISABLE;
    sInjectedConfig.InjectedOffsetNumber = ADC_OFFSET_NONE;

    if (HAL_ADCEx_InjectedConfigChannel(hadc, &sInjectedConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADCEx_InjectedConfigChannel failed!");
        Error_Handler();
    }
}

void configureADC3(ADC_HandleTypeDef *hadc)
{
    ADC_ChannelConfTypeDef sConfig = {0};

    /** Common config
     */
    hadc->Instance = ADC3;
    hadc->Init.ClockPrescaler = ADC_CLOCK_ASYNC_DIV4;
    hadc->Init.Resolution = ADC_RESOLUTION_12B;
    hadc->Init.DataAlign = ADC_DATAALIGN_RIGHT;
    hadc->Init.GainCompensation = 0;
    hadc->Init.ScanConvMode = ADC_SCAN_ENABLE;
    hadc->Init.EOCSelection = ADC_EOC_SINGLE_CONV;
    hadc->Init.LowPowerAutoWait = DISABLE;
    hadc->Init.ContinuousConvMode = DISABLE;
    hadc->Init.NbrOfConversion = 0;
    hadc->Init.DiscontinuousConvMode = DISABLE;
    // hadc->Init.ExternalTrigConv = ADC_EXTERNALTRIG_T2_TRGO;
    // hadc->Init.ExternalTrigConvEdge = ADC_EXTERNALTRIGCONVEDGE_RISING;
    hadc->Init.DMAContinuousRequests = ENABLE;
    hadc->Init.Overrun = ADC_OVR_DATA_PRESERVED;

    if (HAL_ADC_Init(hadc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_Init failed!\n");
        Error_Handler();
    }
    sConfig.SingleDiff = ADC_SINGLE_ENDED;
    sConfig.OffsetNumber = ADC_OFFSET_NONE;
    sConfig.Offset = 0;

    // current c
    ADC_InjectionConfTypeDef sInjectedConfig = {0};
    sInjectedConfig.InjectedChannel = ADC_CHANNEL_VOPAMP3_ADC3;
    sInjectedConfig.InjectedRank = ADC_INJECTED_RANK_1;
    sInjectedConfig.InjectedNbrOfConversion = 1;
    sInjectedConfig.InjectedSamplingTime = ADC_SAMPLETIME_CURRENT_SENSE;
    sInjectedConfig.InjectedSingleDiff = ADC_SINGLE_ENDED;
    sInjectedConfig.ExternalTrigInjecConv = ADC_EXTERNALTRIGINJEC_T1_TRGO2;
    sInjectedConfig.ExternalTrigInjecConvEdge = ADC_EXTERNALTRIGINJECCONV_EDGE_RISING;
    sInjectedConfig.AutoInjectedConv = DISABLE;
    sInjectedConfig.InjectedDiscontinuousConvMode = DISABLE;
    sInjectedConfig.InjectedOffsetNumber = ADC_OFFSET_NONE;

    if (HAL_ADCEx_InjectedConfigChannel(hadc, &sInjectedConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADCEx_InjectedConfigChannel failed!");
        Error_Handler();
    }
}

void configureADC4(ADC_HandleTypeDef *hadc)
{
    ADC_ChannelConfTypeDef sConfig = {0};

    /** Common config
     */
    hadc->Instance = ADC4;
    hadc->Init.ClockPrescaler = ADC_CLOCK_ASYNC_DIV4;
    hadc->Init.Resolution = ADC_RESOLUTION_12B;
    hadc->Init.DataAlign = ADC_DATAALIGN_RIGHT;
    hadc->Init.GainCompensation = 0;
    hadc->Init.ScanConvMode = ADC_SCAN_ENABLE;
    hadc->Init.EOCSelection = ADC_EOC_SINGLE_CONV;
    hadc->Init.LowPowerAutoWait = DISABLE;
    hadc->Init.ContinuousConvMode = DISABLE;
    hadc->Init.NbrOfConversion = 1;
    hadc->Init.DiscontinuousConvMode = DISABLE;
    hadc->Init.ExternalTrigConv = ADC_EXTERNALTRIG_T2_TRGO;
    hadc->Init.ExternalTrigConvEdge = ADC_EXTERNALTRIGCONVEDGE_RISING;
    hadc->Init.DMAContinuousRequests = ENABLE;
    hadc->Init.Overrun = ADC_OVR_DATA_PRESERVED;

    if (HAL_ADC_Init(hadc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_Init failed!\n");
        Error_Handler();
    }
    sConfig.SingleDiff = ADC_SINGLE_ENDED;
    sConfig.OffsetNumber = ADC_OFFSET_NONE;
    sConfig.Offset = 0;

    // VSYS_sense
    sConfig.Channel = ADC4_CHANNEL_VSYS_SENSE;
    sConfig.Rank = ADC_REGULAR_RANK_1;
    sConfig.SamplingTime = ADC_SAMPLETIME_VSYS;
    if (HAL_ADC_ConfigChannel(hadc, &sConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_ConfigChannel failed!");
        Error_Handler();
    }

    // current a
    ADC_InjectionConfTypeDef sInjectedConfig = {0};
    sInjectedConfig.InjectedChannel = ADC_CHANNEL_VOPAMP6;
    sInjectedConfig.InjectedRank = ADC_INJECTED_RANK_1;
    sInjectedConfig.InjectedNbrOfConversion = 1;
    sInjectedConfig.InjectedSamplingTime = ADC_SAMPLETIME_CURRENT_SENSE;
    sInjectedConfig.InjectedSingleDiff = ADC_SINGLE_ENDED;
    sInjectedConfig.ExternalTrigInjecConv = ADC_EXTERNALTRIGINJEC_T1_TRGO2;
    sInjectedConfig.ExternalTrigInjecConvEdge = ADC_EXTERNALTRIGINJECCONV_EDGE_RISING;
    sInjectedConfig.AutoInjectedConv = DISABLE;
    sInjectedConfig.InjectedDiscontinuousConvMode = DISABLE;
    sInjectedConfig.InjectedOffsetNumber = ADC_OFFSET_NONE;

    if (HAL_ADCEx_InjectedConfigChannel(hadc, &sInjectedConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADCEx_InjectedConfigChannel failed!");
        Error_Handler();
    }
}

void configureADC5(ADC_HandleTypeDef *hadc)
{
    ADC_ChannelConfTypeDef sConfig = {0};

    /** Common config
     */
    hadc->Instance = ADC5;
    hadc->Init.ClockPrescaler = ADC_CLOCK_ASYNC_DIV4;
    hadc->Init.Resolution = ADC_RESOLUTION_12B;
    hadc->Init.DataAlign = ADC_DATAALIGN_RIGHT;
    hadc->Init.GainCompensation = 0;
    hadc->Init.ScanConvMode = ADC_SCAN_ENABLE;
    hadc->Init.EOCSelection = ADC_EOC_SINGLE_CONV;
    hadc->Init.LowPowerAutoWait = DISABLE;
    hadc->Init.ContinuousConvMode = DISABLE;
    hadc->Init.NbrOfConversion = 1;
    hadc->Init.DiscontinuousConvMode = DISABLE;
    hadc->Init.ExternalTrigConv = ADC_EXTERNALTRIG_T2_TRGO;
    hadc->Init.ExternalTrigConvEdge = ADC_EXTERNALTRIGCONVEDGE_RISING;
    hadc->Init.DMAContinuousRequests = ENABLE;
    hadc->Init.Overrun = ADC_OVR_DATA_PRESERVED;

    if (HAL_ADC_Init(hadc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_Init failed!\n");
        Error_Handler();
    }
    sConfig.SingleDiff = ADC_SINGLE_ENDED;
    sConfig.OffsetNumber = ADC_OFFSET_NONE;
    sConfig.Offset = 0;

    // internal temperature
    sConfig.Channel = ADC_CHANNEL_TEMPSENSOR_ADC5;
    sConfig.Rank = ADC_REGULAR_RANK_1;
    sConfig.SamplingTime = ADC_SAMPLETIME_V_TS;
    if (HAL_ADC_ConfigChannel(hadc, &sConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADC_ConfigChannel failed!");
        Error_Handler();
    }

    // current d
    ADC_InjectionConfTypeDef sInjectedConfig = {0};
    sInjectedConfig.InjectedChannel = ADC_CHANNEL_VOPAMP4;
    sInjectedConfig.InjectedRank = ADC_INJECTED_RANK_1;
    sInjectedConfig.InjectedNbrOfConversion = 1;
    sInjectedConfig.InjectedSamplingTime = ADC_SAMPLETIME_CURRENT_SENSE;
    sInjectedConfig.InjectedSingleDiff = ADC_SINGLE_ENDED;
    sInjectedConfig.ExternalTrigInjecConv = ADC_EXTERNALTRIGINJEC_T1_TRGO2;
    sInjectedConfig.ExternalTrigInjecConvEdge = ADC_EXTERNALTRIGINJECCONV_EDGE_RISING;
    sInjectedConfig.AutoInjectedConv = DISABLE;
    sInjectedConfig.InjectedDiscontinuousConvMode = DISABLE;
    sInjectedConfig.InjectedOffsetNumber = ADC_OFFSET_NONE;

    if (HAL_ADCEx_InjectedConfigChannel(hadc, &sInjectedConfig) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_ADCEx_InjectedConfigChannel failed!");
        Error_Handler();
    }
}

void initADC()
{
    __HAL_RCC_ADC12_CLK_ENABLE();
    __HAL_RCC_ADC345_CLK_ENABLE();

    // Item 4: Configure 170 MHz PLLP kernel clock on ADC12 and ADC345 (required by ADC_CLOCK_ASYNC_DIV4)
    RCC_PeriphCLKInitTypeDef PeriphClkInit = {};
    PeriphClkInit.PeriphClockSelection = RCC_PERIPHCLK_ADC12 | RCC_PERIPHCLK_ADC345;
    PeriphClkInit.Adc12ClockSelection = RCC_ADC12CLKSOURCE_PLL;     // 170MHz
    PeriphClkInit.Adc345ClockSelection = RCC_ADC345CLKSOURCE_PLL;   // 170MHz
    if (HAL_RCCEx_PeriphCLKConfig(&PeriphClkInit) != HAL_OK) {
        BSP_PrintDebugMsg("HAL_RCCEx_PeriphCLKConfig failed!\n");
        Error_Handler();
    }

    configureADC1(&bsp.adc1);
    configureADC2(&bsp.adc2);
    configureADC3(&bsp.adc3);
    configureADC4(&bsp.adc4);
    configureADC5(&bsp.adc5);

    HAL_StatusTypeDef status;
    status = HAL_ADCEx_Calibration_Start(&bsp.adc1, ADC_SINGLE_ENDED);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("ADC calibration failed: %i\n", status);
        Error_Handler();
    }
    status = HAL_ADCEx_Calibration_Start(&bsp.adc2, ADC_SINGLE_ENDED);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("ADC calibration failed: %i\n", status);
        Error_Handler();
    }
    status = HAL_ADCEx_Calibration_Start(&bsp.adc3, ADC_SINGLE_ENDED);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("ADC calibration failed: %i\n", status);
        Error_Handler();
    }
    status = HAL_ADCEx_Calibration_Start(&bsp.adc4, ADC_SINGLE_ENDED);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("ADC calibration failed: %i\n", status);
        Error_Handler();
    }
    status = HAL_ADCEx_Calibration_Start(&bsp.adc5, ADC_SINGLE_ENDED);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("ADC calibration failed: %i\n", status);
        Error_Handler();
    }
}

void configureDMA(ADC_HandleTypeDef *hadc, DMA_HandleTypeDef *hdma_adc, DMA_Channel_TypeDef *channel, uint32_t request)
{
    hdma_adc->Instance = channel;
    hdma_adc->Init.Request = request;
    hdma_adc->Init.Direction = DMA_PERIPH_TO_MEMORY;
    hdma_adc->Init.PeriphInc = DMA_PINC_DISABLE;
    hdma_adc->Init.MemInc = DMA_MINC_ENABLE;
    hdma_adc->Init.PeriphDataAlignment = DMA_PDATAALIGN_HALFWORD;
    hdma_adc->Init.MemDataAlignment = DMA_MDATAALIGN_HALFWORD;
    hdma_adc->Init.Mode = DMA_CIRCULAR;
    hdma_adc->Init.Priority = DMA_PRIORITY_LOW;
    HAL_DMA_DeInit(hdma_adc);
    if (HAL_DMA_Init(hdma_adc) != HAL_OK)
    {
        BSP_PrintDebugMsg("HAL_DMA_Init failed!\n");
        Error_Handler();
    }
    __HAL_LINKDMA(hadc, DMA_Handle, *hdma_adc);
}

void initDMA()
{
    /* DMA controller clock enable */
    __HAL_RCC_DMAMUX1_CLK_ENABLE();
    __HAL_RCC_DMA1_CLK_ENABLE();

    configureDMA(&bsp.adc1, &bsp.dma1, DMA1_Channel1, DMA_REQUEST_ADC1);
    configureDMA(&bsp.adc2, &bsp.dma2, DMA1_Channel2, DMA_REQUEST_ADC2);
    // configureDMA(&bsp.adc3, &bsp.dma3, DMA1_Channel3, DMA_REQUEST_ADC3);
    configureDMA(&bsp.adc4, &bsp.dma4, DMA1_Channel4, DMA_REQUEST_ADC4);
    configureDMA(&bsp.adc5, &bsp.dma5, DMA1_Channel5, DMA_REQUEST_ADC5);

    HAL_StatusTypeDef status;
    status = HAL_ADC_Start_DMA(&bsp.adc1, (uint32_t *)bsp.adc1_buffer, sizeof(bsp.adc1_buffer) / 2);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("DMA start adc1 failed, %i\n", status);
        Error_Handler();
    }

    status = HAL_ADC_Start_DMA(&bsp.adc2, (uint32_t *)bsp.adc2_buffer, sizeof(bsp.adc2_buffer) / 2);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("DMA start adc2 failed, %i\n", status);
        Error_Handler();
    }

    status = HAL_ADC_Start(&bsp.adc3);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("DMA start adc3 failed, %i\n", status);
        Error_Handler();
    }

    status = HAL_ADC_Start_DMA(&bsp.adc4, (uint32_t *)bsp.adc4_buffer, sizeof(bsp.adc4_buffer) / 2);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("DMA start adc4 failed, %i\n", status);
        Error_Handler();
    }

    status = HAL_ADC_Start_DMA(&bsp.adc5, (uint32_t *)bsp.adc5_buffer, sizeof(bsp.adc5_buffer) / 2);
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("DMA start adc5 failed, %i\n", status);
        Error_Handler();
    }

    LL_ADC_INJ_StartConversion(bsp.adc2.Instance);
    LL_ADC_INJ_StartConversion(bsp.adc3.Instance);
    LL_ADC_INJ_StartConversion(bsp.adc4.Instance);
    LL_ADC_INJ_StartConversion(bsp.adc5.Instance);

    // DMA interrupt
    SET_BIT(DMA1_Channel4->CCR, DMA_CCR_TCIE);  // DMA4 transfer complete interrupt.
    enableInterruptWithPrio(DMA1_Channel4_IRQn, PRIO_DMA);

    // ADC current sense done interrupt
    enableInterruptWithPrio(ADC3_IRQn, PRIO_DMA);
    ADC3->IER |= ADC_IER_JEOSIE;            // enable ADC group injected end of sequence conversions interrupt
    CLEAR_BIT(ADC3->IER, ADC_IER_OVRIE);    // disable ADC group regular overrun interrupt
}

void initDAC()
{
    __HAL_RCC_DAC1_CLK_ENABLE();
    __HAL_RCC_DAC3_CLK_ENABLE();
    __HAL_RCC_DAC4_CLK_ENABLE();

    // DAC1_CH1, used for boost control (PA4 = VMCON).
    // Protection #3: Pre-load DHR12R1 = DAC_MAX_VALUE (2.90 V = minimum boost voltage command)
    // BEFORE enabling DAC1_CH1 so PA4 never glitches to 0 V (34.4 V boost target) during startup!
    LL_DAC_InitTypeDef DAC_InitStruct = {
        .TriggerSource = LL_DAC_TRIG_SOFTWARE,
        .WaveAutoGeneration = LL_DAC_WAVE_AUTO_GENERATION_NONE,
        .OutputBuffer = LL_DAC_OUTPUT_BUFFER_ENABLE,
        .OutputConnection = LL_DAC_OUTPUT_CONNECT_GPIO,
        .OutputMode = LL_DAC_OUTPUT_MODE_NORMAL
    };
    ErrorStatus status;
    status = LL_DAC_Init(boost_control_dac, LL_DAC_CHANNEL_1, &DAC_InitStruct);
    if (status != ErrorStatus::SUCCESS)
    {
        BSP_PrintDebugMsg("DAC initialization failed: %i\n", status);
        Error_Handler();
    }
    bsp.boost_dac_value = DAC_MAX_VALUE;
    boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
    LL_DAC_Enable(boost_control_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);


    // DAC3_CH1, used for COMP1 (VSYS undervoltage comparator)
    DAC_InitStruct = LL_DAC_InitTypeDef{
        .TriggerSource = LL_DAC_TRIG_SOFTWARE,
        .WaveAutoGeneration = LL_DAC_WAVE_AUTO_GENERATION_NONE,
        .OutputBuffer = LL_DAC_OUTPUT_BUFFER_DISABLE,
        .OutputConnection = LL_DAC_OUTPUT_CONNECT_INTERNAL,
        .OutputMode = LL_DAC_OUTPUT_MODE_NORMAL
    };
    status = LL_DAC_Init(vsys_comp_dac, LL_DAC_CHANNEL_1, &DAC_InitStruct);
    if (status != ErrorStatus::SUCCESS)
    {
        BSP_PrintDebugMsg("DAC initialization failed: %i\n", status);
        Error_Handler();
    }
    vsys_comp_dac->DHR12R1 = DAC_MAX_VALUE;
    LL_DAC_Enable(vsys_comp_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(vsys_comp_dac, LL_DAC_CHANNEL_1);

    // Protection #2: DAC4_CH1 (feeds COMP5 & COMP7 INM) and DAC4_CH2 (feeds COMP6 INM)
    // set to DRIVER_OCP_DAC_COUNTS (2.250 V = 1.50 A primary coil current on DRV8231A IPROPI).
    status = LL_DAC_Init(phase_ocp_dac, LL_DAC_CHANNEL_1, &DAC_InitStruct);
    if (status != ErrorStatus::SUCCESS)
    {
        BSP_PrintDebugMsg("DAC4 CH1 initialization failed: %i\n", status);
        Error_Handler();
    }
    status = LL_DAC_Init(phase_ocp_dac, LL_DAC_CHANNEL_2, &DAC_InitStruct);
    if (status != ErrorStatus::SUCCESS)
    {
        BSP_PrintDebugMsg("DAC4 CH2 initialization failed: %i\n", status);
        Error_Handler();
    }
    phase_ocp_dac->DHR12R1 = DRIVER_OCP_DAC_COUNTS;
    phase_ocp_dac->DHR12R2 = DRIVER_OCP_DAC_COUNTS;
    LL_DAC_Enable(phase_ocp_dac, LL_DAC_CHANNEL_1);
    LL_DAC_Enable(phase_ocp_dac, LL_DAC_CHANNEL_2);
    LL_DAC_TrigSWConversion(phase_ocp_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(phase_ocp_dac, LL_DAC_CHANNEL_2);

    delayMicroseconds(10); // Wait for DAC1/3/4 outputs to settle (datasheet max 7.5 µs)
    boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
    vsys_comp_dac->DHR12R1 = DAC_MAX_VALUE;
    phase_ocp_dac->DHR12R1 = DRIVER_OCP_DAC_COUNTS;
    phase_ocp_dac->DHR12R2 = DRIVER_OCP_DAC_COUNTS;
    LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(vsys_comp_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(phase_ocp_dac, LL_DAC_CHANNEL_1);
    LL_DAC_TrigSWConversion(phase_ocp_dac, LL_DAC_CHANNEL_2);
}

void initCOMP()
{
    LL_COMP_InitTypeDef COMP_InitStruct = {
        .InputPlus = LL_COMP_INPUT_PLUS_IO2,        // PB1
        .InputMinus = LL_COMP_INPUT_MINUS_DAC3_CH1,
        .InputHysteresis = LL_COMP_HYSTERESIS_30MV, // ~60 mV hysteresis at VSYS via 2:1 R2/R9 divider
        .OutputPolarity = LL_COMP_OUTPUT_LEVEL_HIGH,
        .OutputBlankingSource = LL_COMP_BLANKINGSRC_NONE
    };

    LL_COMP_Init(vsys_comp, &COMP_InitStruct);
    vsys_comp->CSR |= COMP_CSR_EN;

    // Protection #2: Configure COMP5 (PB13 = SEN_C), COMP6 (PB11 = SEN_D), and COMP7 (PB14 = SEN_B)
    // to trip TIM1 BKIN in hardware if any phase current exceeds 1.50 A primary (2.25 V on IPROPI).
    LL_COMP_InitTypeDef ocp_comp5_7_init = {
        .InputPlus = LL_COMP_INPUT_PLUS_IO1,        // PB13 on COMP5, PB14 on COMP7
        .InputMinus = LL_COMP_INPUT_MINUS_DAC4_CH1, // 2.25 V (1.50 A threshold)
        .InputHysteresis = LL_COMP_HYSTERESIS_30MV,
        .OutputPolarity = LL_COMP_OUTPUT_LEVEL_HIGH,
        .OutputBlankingSource = LL_COMP_BLANKINGSRC_NONE
    };
    LL_COMP_Init(phase_c_ocp_comp, &ocp_comp5_7_init);
    LL_COMP_Init(phase_b_ocp_comp, &ocp_comp5_7_init);

    LL_COMP_InitTypeDef ocp_comp6_init = {
        .InputPlus = LL_COMP_INPUT_PLUS_IO1,        // PB11 on COMP6
        .InputMinus = LL_COMP_INPUT_MINUS_DAC4_CH2, // 2.25 V (1.50 A threshold)
        .InputHysteresis = LL_COMP_HYSTERESIS_30MV,
        .OutputPolarity = LL_COMP_OUTPUT_LEVEL_HIGH,
        .OutputBlankingSource = LL_COMP_BLANKINGSRC_NONE
    };
    LL_COMP_Init(phase_d_ocp_comp, &ocp_comp6_init);

    phase_c_ocp_comp->CSR |= COMP_CSR_EN;
    phase_d_ocp_comp->CSR |= COMP_CSR_EN;
    phase_b_ocp_comp->CSR |= COMP_CSR_EN;
    delayMicroseconds(10); // Wait for COMP5/6/7 startup propagation (< 5 µs)

    // Item 1a & Item 9: Route COMP5 (Phase C / PB13), COMP6 (Phase D / PB11), COMP7 (Phase B / PB14)
    // to TIM1 Break Input (AF1). Note: Phase A (PB12) has no hardware COMPx_INP pin on STM32G473RE
    // and is protected at 50 kHz by the ADC4 software OCP + Phases B/C/D return-path comparators.
#ifndef TIM1_AF1_BKCMP5E
#define TIM1_AF1_BKCMP5E TIM1_AF1_BKCOMP5E
#define TIM1_AF1_BKCMP6E TIM1_AF1_BKCOMP6E
#define TIM1_AF1_BKCMP7E TIM1_AF1_BKCOMP7E
#endif
    pwm_timer->AF1 = (pwm_timer->AF1 & ~(TIM1_AF1_BKINE))
                   | TIM1_AF1_BKCMP5E
                   | TIM1_AF1_BKCMP6E
                   | TIM1_AF1_BKCMP7E;

    // Enable TIM1 Break (BKE) with digital filter BKF=9 (64 f_TIM_KERNEL clocks = ~376 ns @ 170 MHz,
    // rejecting the <290 ns DRV8231A low-side turn-on spike) and OSSI=1.
    pwm_timer->SR &= ~TIM_SR_BIF;
    pwm_timer->BDTR = (pwm_timer->BDTR & ~(TIM_BDTR_BKF_Msk | TIM_BDTR_AOE))
                    | TIM_BDTR_OSSI
                    | TIM_BDTR_BKE
                    | TIM_BDTR_BKP
                    | (9UL << TIM_BDTR_BKF_Pos);
    delayMicroseconds(2);
    if ((pwm_timer->SR & TIM_SR_BIF) != 0U) {
        // Item 9: Never invert BKP if BIF is set at idle (which would silently disable hardware OCP
        // if DAC4 failed to come up). Halt immediately in Error_Handler().
        BSP_PrintDebugMsg("COMP5/6/7 BIF fault at idle!\n");
        Error_Handler();
    }
}

void initEXTI()
{
    // COMP1
    LL_EXTI_InitTypeDef EXTI_InitStruct = {
        .Line_0_31 = EXTI_LINE_VSYS_COMP,
        .LineCommand = ENABLE,
        .Mode = LL_EXTI_MODE_IT,
        .Trigger = LL_EXTI_TRIGGER_FALLING
    };
    LL_EXTI_Init(&EXTI_InitStruct);

    enableInterruptWithPrio(COMP1_2_3_IRQn, PRIO_COMP);
}

void initEncoderTimer()
{
    __HAL_RCC_TIM3_CLK_ENABLE();

    encoder_timer->CR1   = TIM_CR1_CKD_1; // f_DTS = f_TIM / 4 for input glitch filter
    encoder_timer->ARR   = 0xFFFFU;
    encoder_timer->CNT   = 0U;
    encoder_timer->TISEL = 0U; // TIMx_CH1 = tim_ti1_in0 and TIMx_CH2 = tim_ti2_in0
    // Map IC1->TI1, IC2->TI2 with hardware digital filter (IC1F=0xF, IC2F=0xF: N=8 @ f_DTS/32 ~= 6 us debounce)
    encoder_timer->CCMR1 = TIM_CCMR1_CC1S_0 | TIM_CCMR1_CC2S_0
                         | (0x0FUL << TIM_CCMR1_IC1F_Pos)
                         | (0x0FUL << TIM_CCMR1_IC2F_Pos);
    encoder_timer->SMCR  = TIM_SMCR_SMS_0 | TIM_SMCR_SMS_1; // Counting on tim_ti1 and tim_ti2 x4 mode
    encoder_timer->CCER  = TIM_CCER_CC1P;                   // invert polarity so clockwise = increase

    encoder_timer->CR1  |= TIM_CR1_CEN;
}

void initVRef()
{
    HAL_SYSCFG_DisableVREFBUF();
    MODIFY_REG(VREFBUF->CSR, VREFBUF_CSR_VRS_Msk, VREFBUF_CSR_VRS_1); // VRS 10 = 2.9v
    CLEAR_BIT(VREFBUF->CSR, VREFBUF_CSR_HIZ);  // VREF+ pin is internally connected to the voltage reference buffer output

    HAL_StatusTypeDef status;
    status = HAL_SYSCFG_EnableVREFBUF();
    if (status != HAL_OK)
    {
        BSP_PrintDebugMsg("vrefbuf init failed %i\n", status);
        Error_Handler();
    }
}

void BSP_Init()
{
    initGPIO();
    initPwm();
    initADCTriggerTimer();
    initVRef();
    initADC();
    initOpamp();
    initDMA();
    initDAC();
    initCOMP();
    initEXTI();
    initLedTimer();
    initEncoderTimer();

    // enable timer. DIR bit aligns timer update event with either peak or through.
    pwm_timer->CR1 |= TIM_CR1_CEN;
    delay(1);   // run all ADC triggers
}

extern "C"
{
    // ADC injected channel complete interrupt.
    // triggers when new current samples from the ADC are available.
    void ADC3_IRQHandler(void)
    {
        if (ADC3->ISR & ADC_ISR_JEOS) {
            ADC3->ISR = ADC_ISR_JEOS;   // clear interrupt bit

            if (bsp.pwm_callback) {
                bsp.pwm_callback();
            }
        };
    }

    // DMA4 interrupt, triggers when vsys_sense is available.
    void DMA1_Channel4_IRQHandler(void)
    {
        if (DMA1->ISR & DMA_ISR_TCIF4) {
            bsp.vsys_min = std::min<uint16_t>(bsp.vsys_min, static_cast<uint16_t>(bsp.vsys_sense));
            bsp.vsys_max = std::max<uint16_t>(bsp.vsys_max, static_cast<uint16_t>(bsp.vsys_sense));

            DMA1->IFCR = DMA_IFCR_CGIF4 | DMA_IFCR_CTCIF4 | DMA_IFCR_CHTIF4;
        } else {
            DMA1->IFCR = DMA_IFCR_CGIF4 | DMA_IFCR_CHTIF4;
        }
    }

    // Comparator interrupt. Triggers when VSYS falls below the threshold
    void COMP1_2_3_IRQHandler(void)
    {
        if (EXTI->PR1 & EXTI_LINE_VSYS_COMP) {
            EXTI->PR1 = EXTI_LINE_VSYS_COMP;
            LL_EXTI_DisableIT_0_31(EXTI_LINE_VSYS_COMP);  // mask interrupt in EXTI->IMR1 to prevent storm

            // Disable the boost by driving the fb voltage as high as possible and triggering DAC1 conversion.
            boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
            LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
            bsp.vsys_high_cycles = 0;
        }
    }

    // tim1 peak interrupt (50 kHz / 20 µs), do bookkeeping + real-time hardware fault cuts..
    void TIM1_UP_TIM16_IRQHandler(void)
    {
        pwm_timer->SR &= ~TIM_SR_UIF;

        // Protection #2: If COMP5/6/7 hardware break (TIM_SR_BIF) tripped MOE (<400 ns),
        // immediately pull PC6-PC9 (DRV8231A EN1-EN4) LOW on this 20 µs tick so all 4 bridges coast (Hi-Z)
        // and shut down the boost converter.
        if ((pwm_timer->SR & TIM_SR_BIF) != 0U) {
            pwm_timer->SR = ~TIM_SR_BIF;
            DRIVER_ENABLE_GPIO_PORT->BRR = DRIVER_A_ENABLE_PIN | DRIVER_B_ENABLE_PIN | DRIVER_C_ENABLE_PIN | DRIVER_D_ENABLE_PIN;
            OUT_D_EN_GPIO_PORT->BRR = OUT_D_EN_PIN;
            pwm_timer->BDTR &= ~TIM_BDTR_MOE;
            boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
            LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
            LL_GPIO_ResetOutputPin(BOOST_EN_GPIO_PORT, BOOST_EN_PIN);
            bsp.comp_ocp_tripped = true;
            return;
        }

        // Protection #3: 50 kHz (20 µs) real-time VMSENSE over-voltage cut (>= 31.0 V = 3979 ADC counts).
        // Cuts BOOST_EN (PB10), drives DAC1 to 2.9 V, clears TIM1 MOE, and floats EN1-EN4 within 20 µs
        // without waiting up to 35 ms for the main-loop pulse producer to return.
        if (bsp.vm_sense >= VM_SENSE_OVERVOLTAGE_ADC_COUNTS) {
            DRIVER_ENABLE_GPIO_PORT->BRR = DRIVER_A_ENABLE_PIN | DRIVER_B_ENABLE_PIN | DRIVER_C_ENABLE_PIN | DRIVER_D_ENABLE_PIN;
            OUT_D_EN_GPIO_PORT->BRR = OUT_D_EN_PIN;
            pwm_timer->BDTR &= ~TIM_BDTR_MOE;
            boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
            LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
            LL_GPIO_ResetOutputPin(BOOST_EN_GPIO_PORT, BOOST_EN_PIN);
            bsp.boost_dac_value = DAC_MAX_VALUE;
            bsp.boost_ovp_tripped = true;
            return;
        }

        // DEBUG
        if (boost_control_dac->DHR12R1 == DAC_MAX_VALUE) {
            bsp.boost_off_cycles++;
        } else {
            bsp.boost_on_cycles++;
        }

        // count number of cycles VSYS is above the undervoltage threshold
        const bool vsys_high = (vsys_comp->CSR & COMP_CSR_VALUE_Msk) != 0U;
        const bool comp_irq_enabled = (EXTI->IMR1 & EXTI_LINE_VSYS_COMP) != 0U;
        const bool interrupt_pending = (EXTI->PR1 & EXTI_LINE_VSYS_COMP) != 0U;
        if (!comp_irq_enabled) {
            // In brownout cooldown: ignore stale PR1 latches from bounces while masked so recovery cannot deadlock.
            if (vsys_high) {
                bsp.vsys_high_cycles++;
            } else {
                bsp.vsys_high_cycles = 0;
            }
        } else {
            if (vsys_high && !interrupt_pending) {
                bsp.vsys_high_cycles++;
            } else {
                bsp.vsys_high_cycles = 0;
            }
        }

        // enable boost if VSYS is persistently above the undervoltage threshold
        if (bsp.vsys_high_cycles >= 2 && !bsp.boost_ovp_tripped && !bsp.comp_ocp_tripped) {
            __disable_irq();
            if ((vsys_comp->CSR & COMP_CSR_VALUE_Msk) != 0U) {
                if (!comp_irq_enabled) {
                    EXTI->PR1 = EXTI_LINE_VSYS_COMP;
                    LL_EXTI_EnableIT_0_31(EXTI_LINE_VSYS_COMP);  // unmask COMP1 interrupt in EXTI->IMR1
                }
                const uint16_t raw_dac = bsp.boost_dac_value;
                uint16_t safe_dac = std::clamp<uint16_t>(raw_dac, BOOST_DAC_MIN_SAFE_VALUE, DAC_MAX_VALUE);
                boost_control_dac->DHR12R1 = safe_dac;
                LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
            } else {
                bsp.vsys_high_cycles = 0;
            }
            __enable_irq();
        }
    }

    // 1000hz timer for LED and app.
    void TIM20_UP_IRQHandler(void)
    {
        if (app_and_led_timer->SR & TIM_SR_UIF) {         // Update
            app_and_led_timer->SR &= ~TIM_SR_UIF;         // Clear the interrupt.

            // process LED pattern
            switch (bsp.led_pattern) {
            case Idle:
                bsp.led_pattern_progress = (bsp.led_pattern_progress + 1) % 1024;
                BSP_WriteRedLedBrightness(bsp.led_pattern_progress < 100 ? .5 : .1);
            break;
            case Error:
                bsp.led_pattern_progress = (bsp.led_pattern_progress + 1) % 400;
                BSP_WriteRedLedBrightness(bsp.led_pattern_progress < 100 ? 1 : .5);
            break;
            case PlayingVeryLow:
            case PlayingLow:
            case PlayingMedium:
            case PlayingHigh:
                bsp.led_pattern_progress = (bsp.led_pattern_progress + 1) % 1024;
                BSP_WriteRedLedBrightness(bsp.led_pattern_progress / 1024.f * 0.5f);
            break;
            }
        }
    }
}

void BSP_OutputEnable(bool a, bool b, bool c, bool d)
{
    if (bsp.comp_ocp_tripped || bsp.boost_ovp_tripped) {
        OUT_D_EN_GPIO_PORT->BRR = OUT_D_EN_PIN;
        a = false;
        b = false;
        c = false;
        d = false;
    }

    // BSP_PrintDebugMsg("output enable: %i %i %i %i", a, b, c, d);
    // Note: OUT_D_EN (U11 GAQY211G2S PhotoMOS relay, T_on=0.8-3.0 ms) is controlled at session
    // boundaries via BSP_SetTriacEnable() rather than toggled per pulse here.
    HAL_GPIO_WritePin(DRIVER_ENABLE_GPIO_PORT, DRIVER_A_ENABLE_PIN, (GPIO_PinState)a);
    HAL_GPIO_WritePin(DRIVER_ENABLE_GPIO_PORT, DRIVER_B_ENABLE_PIN, (GPIO_PinState)b);
    HAL_GPIO_WritePin(DRIVER_ENABLE_GPIO_PORT, DRIVER_C_ENABLE_PIN, (GPIO_PinState)c);
    HAL_GPIO_WritePin(DRIVER_ENABLE_GPIO_PORT, DRIVER_D_ENABLE_PIN, (GPIO_PinState)d);

    if (a) {
        SET_BIT(pwm_timer->CCER, TIM_CCER_CC3E);
    } else {
        CLEAR_BIT(pwm_timer->CCER, TIM_CCER_CC3E);
    }
    if (b) {
        SET_BIT(pwm_timer->CCER, TIM_CCER_CC4E);
    } else {
        CLEAR_BIT(pwm_timer->CCER, TIM_CCER_CC4E);
    }
    if (c) {
        SET_BIT(pwm_timer->CCER, TIM_CCER_CC1E);
    } else {
        CLEAR_BIT(pwm_timer->CCER, TIM_CCER_CC1E);
    }
    if (d) {
        SET_BIT(pwm_timer->CCER, TIM_CCER_CC2E);
    } else {
        CLEAR_BIT(pwm_timer->CCER, TIM_CCER_CC2E);
    }

    if (a || b || c || d) {
        pwm_timer->SR &= ~TIM_SR_BIF;
        pwm_timer->BDTR |= TIM_BDTR_MOE;
    } else {
        pwm_timer->BDTR &= ~(TIM_BDTR_MOE);
    }
}

void BSP_OutputEnable(bool a, bool b, bool c)
{
    BSP_OutputEnable(a, b, c, false);
}

void BSP_DisableOutputs() {
    BSP_OutputEnable(false, false, false, false);
}

void BSP_AttachPWMInterrupt(std::function<void()> fn)
{
    std::function<void()> tmp;
    __disable_irq();
    __DSB();
    __ISB();
    std::swap(bsp.pwm_callback, tmp);
    std::swap(bsp.pwm_callback, fn);
    __DSB();
    __ISB();
    __enable_irq();

    // tmp destructor called about here
}

void BSP_SetPWM3(float a, float b, float c)
{
    uint32_t arr = pwm_timer->ARR;
    uint32_t ccr_a = std::clamp<int32_t>((int32_t)(a * arr + 0.5f), 0, arr);
    uint32_t ccr_b = std::clamp<int32_t>((int32_t)(b * arr + 0.5f), 0, arr);
    uint32_t ccr_c = std::clamp<int32_t>((int32_t)(c * arr + 0.5f), 0, arr);
    uint32_t ccr_d = 0;

    pwm_timer->CCR1 = ccr_c;
    pwm_timer->CCR2 = ccr_d;
    pwm_timer->CCR3 = ccr_a;
    pwm_timer->CCR4 = ccr_b;
}

void BSP_SetPWM3Atomic(float a, float b, float c)
{
    SET_BIT(pwm_timer->CR1, TIM_CR1_UDIS_Msk);
    BSP_SetPWM3(a, b, c);
    CLEAR_BIT(pwm_timer->CR1, TIM_CR1_UDIS_Msk);
}

void BSP_SetPWM4(float a, float b, float c, float d)
{
    uint32_t arr = pwm_timer->ARR;
    uint32_t ccr_a = std::clamp<int32_t>((int32_t)(a * arr + 0.5f), 0, arr);
    uint32_t ccr_b = std::clamp<int32_t>((int32_t)(b * arr + 0.5f), 0, arr);
    uint32_t ccr_c = std::clamp<int32_t>((int32_t)(c * arr + 0.5f), 0, arr);
    uint32_t ccr_d = std::clamp<int32_t>((int32_t)(d * arr + 0.5f), 0, arr);

    pwm_timer->CCR1 = ccr_c;
    pwm_timer->CCR2 = ccr_d;
    pwm_timer->CCR3 = ccr_a;
    pwm_timer->CCR4 = ccr_b;
}

void BSP_SetPWM4Atomic(float a, float b, float c, float d)
{
    SET_BIT(pwm_timer->CR1, TIM_CR1_UDIS_Msk);
    BSP_SetPWM4(a, b, c, d);
    CLEAR_BIT(pwm_timer->CR1, TIM_CR1_UDIS_Msk);
}

Vec3f BSP_ReadPhaseCurrents3()
{
    float gain = 1;
    float factor = ADC_VOLTAGE / ADC_SCALE / DRIVER_RISEN * DRIVER_SENSE_CURENT_TO_COIL_CURRENT / -gain;

    return Vec3f(
        (bsp.current_a() - bsp.current_a_offset) * factor,
        (bsp.current_b() - bsp.current_b_offset) * factor,
        (bsp.current_c() - bsp.current_c_offset) * factor);
}

Vec4f BSP_ReadPhaseCurrents4()
{
    float gain = 1;
    float factor = ADC_VOLTAGE / ADC_SCALE / DRIVER_RISEN * DRIVER_SENSE_CURENT_TO_COIL_CURRENT / -gain;

    return Vec4f(
        (bsp.current_a() - bsp.current_a_offset) * factor,
        (bsp.current_b() - bsp.current_b_offset) * factor,
        (bsp.current_c() - bsp.current_c_offset) * factor,
        (bsp.current_d() - bsp.current_d_offset) * factor);
}

float BSP_MaximumMeasurableCurrent()
{
    // approx 1.93 ampere
    float gain = 1;
    float factor = ADC_VOLTAGE / ADC_SCALE / DRIVER_RISEN * DRIVER_SENSE_CURENT_TO_COIL_CURRENT / -gain;
    uint16_t range = ADC_SCALE - 10;    // small safety margin
    float a = std::abs((ADC_SCALE - bsp.current_a_offset) * factor);
    float b = std::abs((ADC_SCALE - bsp.current_b_offset) * factor);
    float c = std::abs((ADC_SCALE - bsp.current_c_offset) * factor);
    float d = std::abs((ADC_SCALE - bsp.current_d_offset) * factor);
    return std::max<float>({a, b, c, d});
}

void BSP_WriteStatusLED(bool on)
{

}

void BSP_WriteFaultLED(bool on)
{

}

float BSP_ReadTemperatureSTM()
{
    float ts_data = bsp.v_ts * (ADC_VOLTAGE / TEMPSENSOR_CAL_VREFANALOG * 1000);
    float offset = TEMPSENSOR_CAL1_TEMP;
    float slope = (TEMPSENSOR_CAL2_TEMP - TEMPSENSOR_CAL1_TEMP) / float((*TEMPSENSOR_CAL2_ADDR - *TEMPSENSOR_CAL1_ADDR));
    float temp = offset + (ts_data - *TEMPSENSOR_CAL1_ADDR) * slope;
    return temp;
}

float BSP_ReadTemperatureOnboardNTC()
{
    return 0;   // not supported
}

void BSP_AdjustCurrentSenseOffsets()
{
    // The DRV8231A has some offset error, on my board between 0v and 0.008v (~5mA drive current)
    bsp.current_a_offset += (bsp.current_a() - bsp.current_a_offset) * 0.01f;
    bsp.current_b_offset += (bsp.current_b() - bsp.current_b_offset) * 0.01f;
    bsp.current_c_offset += (bsp.current_c() - bsp.current_c_offset) * 0.01f;
    bsp.current_d_offset += (bsp.current_d() - bsp.current_d_offset) * 0.01f;
}

float BSP_ReadVBus()
{
    float adc_voltage = bsp.vm_sense * (ADC_VOLTAGE / ADC_SCALE);
    const float multiplier = (20 + 200) / 20.f;
    return adc_voltage * multiplier;
}

float BSP_ReadVSYS()
{
    float adc_voltage = bsp.vsys_sense * (ADC_VOLTAGE / ADC_SCALE);
    const float multiplier = (100 + 100) / 100.f;
    return adc_voltage * multiplier;
}

Vec2f BSP_ReadVSYSRange()
{
    float adc_voltage_min = bsp.vsys_min * (ADC_VOLTAGE / ADC_SCALE);
    bsp.vsys_min = ADC_SCALE;
    float adc_voltage_max = bsp.vsys_max * (ADC_VOLTAGE / ADC_SCALE);
    bsp.vsys_max = 0;
    const float multiplier = (100 + 100) / 100.f;
    return {adc_voltage_min * multiplier, adc_voltage_max * multiplier};
}

float BSP_ReadChipAnalogVoltage()
{
    return __LL_ADC_CALC_VREFANALOG_VOLTAGE(bsp.vrefint, LL_ADC_RESOLUTION_12B) * 0.001f;
}

void BSP_SetBoostEnable(bool enable)
{
    if (enable && !bsp.boost_ovp_tripped && !bsp.comp_ocp_tripped) {
        // Protection #3: Always pre-bias DAC1_CH1 (PA4 = VMCON) to a verified safe count
        // (>= BOOST_DAC_MIN_SAFE_VALUE) and wait 10 µs for the DAC buffer to settle BEFORE
        // asserting PB10 (BOOST_EN) so the boost converter never sees a 0 V (34.4 V) startup transient.
        const uint16_t raw_dac = bsp.boost_dac_value;
        uint16_t safe_dac = std::clamp<uint16_t>(raw_dac, BOOST_DAC_MIN_SAFE_VALUE, DAC_MAX_VALUE);
        bsp.boost_dac_value = safe_dac;
        boost_control_dac->DHR12R1 = safe_dac;
        LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
        delayMicroseconds(10);
        HAL_GPIO_WritePin(BOOST_EN_GPIO_PORT, BOOST_EN_PIN, GPIO_PIN_SET);
    } else {
        HAL_GPIO_WritePin(BOOST_EN_GPIO_PORT, BOOST_EN_PIN, GPIO_PIN_RESET);
        boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
        LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
    }
}

void BSP_SetBoostVoltage(float boost_voltage)
{
    // DAC 2.4v or higher -> boost ~4v
    // DAC 0.2v           -> boost 31.9v
    // DAC 0.0v           -> boost 34.4v
    // With output buffer on, min DAC output is 0.2v, and VM_sense caps out at 31.9v.
    // use 30v max to have some headroom for over-voltage detection.
    if (!std::isfinite(boost_voltage) || boost_voltage <= 0.0f) {
        bsp.boost_dac_value = DAC_MAX_VALUE;
        boost_control_dac->DHR12R1 = DAC_MAX_VALUE;
        LL_DAC_TrigSWConversion(boost_control_dac, LL_DAC_CHANNEL_1);
        return;
    }
    boost_voltage = std::min(BOOST_MAXIMUM_VOLTAGE, std::max(0.f, boost_voltage));

    float fb = 1.229f;
    float rtop = 1000000;
    float rbot = 69000;
    float rdac = 80000;
    float vdac = (fb * (1 + rtop / rbot + rtop / rdac) - boost_voltage) * (rdac / rtop);
    // inverse: boost_voltage = fb * (1 + rtop / rbot + rtop / rdac) - vdac * (rtop / rdac);
    int value = std::clamp<int>(int(vdac * (DAC_MAX_VALUE / ADC_VOLTAGE)), BOOST_DAC_MIN_SAFE_VALUE, DAC_MAX_VALUE);

    // Item 6: Store bsp.boost_dac_value ONLY; let TIM1_UP_TIM16_IRQHandler apply it when
    // bsp.vsys_high_cycles >= 2 so COMP1 VSYS brown-out protection is never bypassed by the main loop.
    bsp.boost_dac_value = static_cast<uint16_t>(value);
}

void BSP_SetBoostMinimumInputVoltage(float voltage)
{
    vsys_comp_dac->DHR12R1 = (voltage / 2) * (ADC_SCALE / ADC_VOLTAGE);
    LL_DAC_TrigSWConversion(vsys_comp_dac, LL_DAC_CHANNEL_1);
}

void BSP_SetTriacEnable(bool enable)
{
    if (enable && (bsp.comp_ocp_tripped || bsp.boost_ovp_tripped)) {
        enable = false;
    }
    HAL_GPIO_WritePin(OUT_D_EN_GPIO_PORT, OUT_D_EN_PIN, enable ? GPIO_PIN_SET : GPIO_PIN_RESET);
}

void BSP_InitUartRxDma()
{
    __HAL_RCC_DMAMUX1_CLK_ENABLE();
    __HAL_RCC_DMA1_CLK_ENABLE();

    bsp.dma_usart2_rx.Instance = DMA1_Channel6;
    bsp.dma_usart2_rx.Init.Request = DMA_REQUEST_USART2_RX;
    bsp.dma_usart2_rx.Init.Direction = DMA_PERIPH_TO_MEMORY;
    bsp.dma_usart2_rx.Init.PeriphInc = DMA_PINC_DISABLE;
    bsp.dma_usart2_rx.Init.MemInc = DMA_MINC_ENABLE;
    bsp.dma_usart2_rx.Init.PeriphDataAlignment = DMA_PDATAALIGN_BYTE;
    bsp.dma_usart2_rx.Init.MemDataAlignment = DMA_MDATAALIGN_BYTE;
    bsp.dma_usart2_rx.Init.Mode = DMA_CIRCULAR;
    bsp.dma_usart2_rx.Init.Priority = DMA_PRIORITY_HIGH;
    HAL_DMA_DeInit(&bsp.dma_usart2_rx);
    if (HAL_DMA_Init(&bsp.dma_usart2_rx) != HAL_OK) {
        return;
    }

    // Disable USART2 RX/error interrupts so stm32duino handles TX only and never steals RX bytes.
    // Clearing DDRE ensures transient framing/noise glitches never abort circular RX DMA.
    CLEAR_BIT(usart2->CR1, USART_CR1_RXNEIE_RXFNEIE | USART_CR1_PEIE);
    CLEAR_BIT(usart2->CR3, USART_CR3_EIE | USART_CR3_DDRE);

    usart2->ICR = USART_ICR_ORECF | USART_ICR_FECF | USART_ICR_NECF | USART_ICR_PECF;
    while ((usart2->ISR & USART_ISR_RXNE_RXFNE) != 0U) {
        (void)usart2->RDR;
    }

    CLEAR_BIT(DMA1_Channel6->CCR, DMA_CCR_EN);
    DMA1_Channel6->CPAR = reinterpret_cast<uint32_t>(&usart2->RDR);
    DMA1_Channel6->CMAR = reinterpret_cast<uint32_t>(bsp.uart_rx_dma_buf);
    DMA1_Channel6->CNDTR = BSP::UART_RX_DMA_BUF_SIZE;
    DMA1->IFCR = DMA_IFCR_CGIF6 | DMA_IFCR_CTCIF6 | DMA_IFCR_CHTIF6 | DMA_IFCR_CTEIF6;
    SET_BIT(DMA1_Channel6->CCR, DMA_CCR_EN);
    SET_BIT(usart2->CR3, USART_CR3_DMAR);

    bsp.uart_rx_dma_read_idx = 0U;
    bsp.uart_rx_dma_active = true;
}

int BSP_UartRxAvailable()
{
    if (!bsp.uart_rx_dma_active) {
        return Serial.available();
    }
    usart2->ICR = USART_ICR_ORECF | USART_ICR_FECF | USART_ICR_NECF | USART_ICR_PECF;
    const uint16_t mask = BSP::UART_RX_DMA_BUF_SIZE - 1U;
    const uint16_t wr = static_cast<uint16_t>((BSP::UART_RX_DMA_BUF_SIZE - DMA1_Channel6->CNDTR) & mask);
    return static_cast<int>((wr - bsp.uart_rx_dma_read_idx) & mask);
}

int16_t BSP_UartRxRead()
{
    if (!bsp.uart_rx_dma_active) {
        return static_cast<int16_t>(Serial.read());
    }
    usart2->ICR = USART_ICR_ORECF | USART_ICR_FECF | USART_ICR_NECF | USART_ICR_PECF;
    const uint16_t mask = BSP::UART_RX_DMA_BUF_SIZE - 1U;
    const uint16_t wr = static_cast<uint16_t>((BSP::UART_RX_DMA_BUF_SIZE - DMA1_Channel6->CNDTR) & mask);
    if (wr == bsp.uart_rx_dma_read_idx) {
        return -1;
    }
    const uint8_t ch = bsp.uart_rx_dma_buf[bsp.uart_rx_dma_read_idx];
    bsp.uart_rx_dma_read_idx = static_cast<uint16_t>((bsp.uart_rx_dma_read_idx + 1U) & mask);
    return static_cast<int16_t>(ch);
}

float BSP_BoostDutyCycle()
{
    float duty = float(bsp.boost_on_cycles) / float(bsp.boost_on_cycles + bsp.boost_off_cycles);
    bsp.boost_on_cycles = 0;
    bsp.boost_off_cycles = 0;
    return duty;
}

void BSP_WriteGreenLedBrightness(float a)
{
}

void BSP_WriteRedLedBrightness(float a)
{
    app_and_led_timer->CCR2 = uint32_t(std::clamp<float>(a, 0.0f, 1.0f) * (LED_TIMER_PEAK - 1) * RED_LED_BRIGHTNESS);
}

bool BSP_ReadPGood()
{
    return LL_GPIO_IsInputPinSet(PGOOD_GPIO_PORT, PGOOD_PIN);
}

bool BSP_ReadEncoderButton()
{
    return !LL_GPIO_IsInputPinSet(ENCODER_GPIO_PORT, ENCODER_BUTTON_PIN);
}

uint16_t BSP_ReadEncoderPosition()
{
    return encoder_timer->CNT;
}

void BSP_WriteLedPattern(LedPattern pattern)
{
    bsp.led_pattern = pattern;
}

// Protection #1: STM32 Independent Watchdog (IWDG, clocked by 32 kHz LSI).
// Using prescaler /32 (IWDG->PR = 3 -> 1.0 kHz = 1 ms/tick), timeout_ms maps directly to RLR.
// If the MCU hangs, IWDG resets the STM32 within timeout_ms (~500 ms), immediately floating
// PC6-PC9 so the DRV8231A internal 100 kOhm IN1/IN2 pull-downs coast all four bridges
// (V4.3 has no external pull-downs on PC6-PC9; R34-R35 are 1 kOhm IPROPI sense resistors
// and R36-R37 are 10 kOhm encoder resistors).
void BSP_InitWatchdog(uint32_t timeout_ms)
{
    // Reset encoder hardware counter right before entering loop() so any knob rotation during self_test() starts cleanly at 0
    encoder_timer->CNT = 0U;

#ifdef DBGMCU_APB1FZR1_DBG_IWDG_STOP
    DBGMCU->APB1FZR1 |= DBGMCU_APB1FZR1_DBG_IWDG_STOP;
#endif
    // RM0440 Section 41.3.2 & HAL_IWDG_Init:
    // 1. Enable LSI oscillator explicitly and wait up to 5 ms for LSIRDY so IWDG clock domain is active
    SET_BIT(RCC->CSR, RCC_CSR_LSION);
    uint32_t t0 = millis();
    while ((RCC->CSR & RCC_CSR_LSIRDY) == 0U && (millis() - t0) < 5U) {
        __NOP();
    }
    // 2. Start IWDG first (0xCCCC), then unlock registers (0x5555), program PR & RLR, wait for SR == 0, then reload (0xAAAA)
    uint32_t effective_ms = std::max<uint32_t>(timeout_ms, 500U);
    uint32_t reload = std::clamp<uint32_t>(effective_ms, 15U, 4095U) - 1U;
    IWDG->KR  = 0xCCCCU; // Start independent watchdog
    IWDG->KR  = 0x5555U; // Enable register access
    IWDG->PR  = 0x03U;   // Prescaler /32 (32 kHz LSI / 32 = 1 kHz = 1.0 ms per tick)
    IWDG->RLR = reload;
    t0 = millis();
    while ((IWDG->SR & (IWDG_SR_PVU | IWDG_SR_RVU | IWDG_SR_WVU)) != 0U && (millis() - t0) < 20U) {
        __NOP();
    }
    IWDG->KR  = 0xAAAAU; // Reload counter once PVU/RVU clear
    bsp.watchdog_enabled = true;
}

void BSP_FeedWatchdog()
{
    if (bsp.watchdog_enabled && (IWDG->SR & (IWDG_SR_PVU | IWDG_SR_RVU | IWDG_SR_WVU)) == 0U) {
        IWDG->KR = 0xAAAAU;
    }
}

bool BSP_ConsumeComparatorOvercurrentTrip()
{
    if (bsp.comp_ocp_tripped) {
        bsp.comp_ocp_tripped = false;
        return true;
    }
    return false;
}

bool BSP_ConsumeBoostOvervoltageTrip()
{
    if (bsp.boost_ovp_tripped) {
        bsp.boost_ovp_tripped = false;
        return true;
    }
    return false;
}

void BSP_PrintDebugMsg(const char *fmt, ...)
{
    va_list args;
    va_start(args, fmt);
    g_protobuf->transmit_notification_debug_string(fmt, args);
    va_end(args);
}

#endif