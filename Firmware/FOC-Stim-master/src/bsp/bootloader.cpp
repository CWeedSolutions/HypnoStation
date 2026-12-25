#include "bsp/bootloader.h"

#include "stm32g4xx_hal.h"

#define BOOTLOADER_MAGIC 0x10203040U
#define BOOT_ADDR        0x1FFF0000U // STM32G473xx System Memory ROM Bootloader base address
#define MCU_IRQS         102U        // STM32G473xx NVIC IRQ count (up to FMAC_IRQn = 101)

struct boot_vectable_ {
    uint32_t Initial_SP;
    void (*Reset_Handler)(void);
};

#define BOOTVTAB ((struct boot_vectable_ *)BOOT_ADDR)

void BSP_ResetAndJumpToBootloader()
{
    // Enable PWR and RTCAPB peripheral clocks before unlocking backup domain so TAMP->BKP0R
    // writes succeed reliably regardless of prior peripheral clock state.
    __HAL_RCC_PWR_CLK_ENABLE();
    __HAL_RCC_RTCAPB_CLK_ENABLE();
    HAL_PWR_EnableBkUpAccess();
    TAMP->BKP0R = BOOTLOADER_MAGIC;
    __DSB();
    NVIC_SystemReset();
}

void BSP_CheckJumpToBootloader()
{
    // pre_setup() runs at the start of SystemClock_Config() before PWR clock is enabled by HAL;
    // enable PWR and RTCAPB clocks explicitly so TAMP->BKP0R can be read and cleared!
    __HAL_RCC_PWR_CLK_ENABLE();
    __HAL_RCC_RTCAPB_CLK_ENABLE();
    HAL_PWR_EnableBkUpAccess();
    if (TAMP->BKP0R == BOOTLOADER_MAGIC) {
        TAMP->BKP0R = 0U;
        __DSB();

        /* Disable all interrupts */
        __disable_irq();

        /* Ensure TIM1 and all outputs are disabled */
        __HAL_RCC_TIM1_CLK_ENABLE();
        TIM1->BDTR &= ~TIM_BDTR_MOE;
        TIM1->CR1  &= ~TIM_CR1_CEN;

        /* Set the clock to the default HSI state */
        HAL_RCC_DeInit();
        HAL_DeInit();

        /* Disable Systick timer */
        SysTick->CTRL = 0U;
        SysTick->LOAD = 0U;
        SysTick->VAL  = 0U;

        /* Clear Interrupt Enable Register & Interrupt Pending Register */
        for (uint8_t i = 0; i < (MCU_IRQS + 31U) / 32U; i++)
        {
            NVIC->ICER[i] = 0xFFFFFFFFU;
            NVIC->ICPR[i] = 0xFFFFFFFFU;
        }

        __HAL_RCC_SYSCFG_CLK_ENABLE();           // Make sure SYSCFG is clocked
        __HAL_SYSCFG_REMAPMEMORY_SYSTEMFLASH();  // Remap System Memory (0x1FFF0000) to 0x00000000
        SCB->VTOR = 0U;                          // Set vector table offset to 0
        __DSB();                                 // Ensure VTOR and remap complete
        __ISB();                                 // Flush pipeline

        uint32_t const *const SYS_MEM = (uint32_t const *)BOOT_ADDR;
        __set_MSP(SYS_MEM[0]);                   // Set up the ROM bootloader stack pointer
        __DSB();
        __ISB();

        /* Re-enable interrupts for the ST System Memory ROM bootloader (AN2606) */
        __enable_irq();

        void (*startBootLoader)(void) = (void (*)(void))SYS_MEM[1];
        startBootLoader();                       // Does not return
        while (1) {}
    }
}
