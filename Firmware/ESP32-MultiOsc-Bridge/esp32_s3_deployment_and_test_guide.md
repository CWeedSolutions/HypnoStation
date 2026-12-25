# FOC-Stim V4.3 ESP32-S3 & STM32G473RE Flashing, Deployment & Verification Guide (v3.2 / v3.4)

## 1. Pre-Flash Readiness Summary

Both firmware builds have been audited against the FOC-Stim V4.3 Main PCB schematic (`STM32G473RCT6`/`RET6` + `ESP32-S3-MINI-1-N8`) and verified across all 22 C++ unit test suites and 9 JavaScript integration suites:

* **ESP32-S3 Co-Processor (`ESP32-MultiOsc-Bridge/`)**:
  * `platformio.ini` includes `src_dir = .` and `build_src_filter = +<esp32_s3_focstim_hybrid_firmware.cpp>`, pinned to `espressif32 @ 6.9.0` with Native USB CDC (`-DARDUINO_USB_MODE=1 -DARDUINO_USB_CDC_ON_BOOT=1`).
  * Exact V4.3 PCB pin routing: `UART1 RX = GPIO33` (`STM32 PA2`), `TX = GPIO34` (`STM32 PA3`) @ `921600 8E1` runtime (`115200 8E1` in STM32 DFU mode); `I2C 0x72 SDA = GPIO37` (`STM32 PB9`), `SCL = GPIO38` (`STM32 PA15`); `LED2 = GPIO11` (`ESP32Debug`); `GPIO35` (`BOOT0`), `GPIO36` (`NRST`), `GPIO41` (`STM32SLEEP`), and `GPIO42` (`BatPGOOD`) initialized as high-Z `INPUT`.
  * Built-in `stm32dfu` and `stm32reset` commands drive `GPIO35` (`BOOT0`) and `GPIO36` (`NRST`) with active `C35` (`100 nF`) capacitor discharge so even a brand-new blank STM32G473 enters the AN3155 USART2 ROM bootloader over the single USB-C port without opening the enclosure or using an ST-Link.
* **STM32G473RE Main MCU (`FOC-Stim-master/`)**:
  * `platformio.ini` pins `platform = ststm32@~19.4.0`, ` Adafruit SSD1306 @ ^2.5.15`, `Adafruit GFX Library @ ^1.12.1`, and `STM32duino LSM6DSOX @ ^2.1.1`.
  * Provides two transformer environments: `focstim_v4` (default, for **Xicon `42TL004`**) and `focstim_v4_42tl001` (for **Xicon `42TL001`**).
  * Includes all V4.3 hardware fixes (`TIM1_AF1_BKCMP5E/6E/7E`, `OPAMP2`/`OPAMP3` on `OPAMP_NONINVERTINGINPUT_IO1`, `ADC12`/`ADC345` PLLP kernel clock, `TIM2` `ITR0` slave trigger for `VREFINT`/`VSYS`/temperature, `250 ms` IWDG, and `v3.4` cached fourphase projection + per-voice rise + electrode dB calibration + conditional unsteered polarity alternation).

---

## 2. Step-by-Step Hardware Flashing Procedure

> **Safety Rule:** Disconnect all output electrode cables and 3.5 mm / 4 mm leads from the front panel before flashing either microcontroller.

### Step 1: Identify Your Transformer Variant (`42TL004` vs. `42TL001`)
Inspect the four output transformers (`T1–T4`) on the FOC-Stim V4.3 PCB:
* **Xicon `42TL004` (standard V4.3 BOM):** Use PlatformIO environment `focstim_v4`.
* **Xicon `42TL001`:** Use PlatformIO environment `focstim_v4_42tl001`.

### Step 2: Flash the ESP32-S3 Co-Processor First (via USB-C)
On the FOC-Stim V4.3 Main PCB, the USB-C port connects directly to the ESP32-S3 native USB pins (`GPIO19` / `GPIO20`). You must flash the ESP32-S3 first so it can act as the USB-to-UART bridge and hardware `BOOT0`/`NRST` controller to flash the STM32.

1. Connect the FOC-Stim V4.3 USB-C port to your PC.
   * *Note for a brand-new blank ESP32-S3:* If the ESP32-S3 does not immediately enumerate as a USB serial port, hold the **ESP32 BOOT** button (`IO0`) on the PCB while plugging in USB-C (or tap **EN/RST** while holding **BOOT**), then release **BOOT**.
2. Open a terminal in the `ESP32-MultiOsc-Bridge` directory and flash the ESP32-S3:
   ```bash
   cd ESP32-MultiOsc-Bridge
   pio run -e esp32-s3-devkitc-1 -t upload
   ```
3. Once upload completes, press the reset button (or unplug and replug USB-C) and verify the ESP32-S3 responds at `115200` baud:
   * Open a serial monitor (`pio device monitor -b 115200` or WebSerial) and send:
     ```text
     status
     ```
   * Confirm you receive a `{"type":"telemetry","fw":"3.2.0-s3","op_mode":"STREAMER",...}` JSON line.

### Step 3: Build the STM32G473RE Firmware (`.bin` / `.hex`)
Open a terminal in the `FOC-Stim-master` directory and compile the STM32 firmware for your transformer variant:

* **For Xicon `42TL004` (standard):**
  ```bash
  cd FOC-Stim-master
  pio run -e focstim_v4
  ```
  Output files:
  * `.pio/build/focstim_v4/firmware.bin`
  * `.pio/build/focstim_v4/firmware.hex`

* **For Xicon `42TL001`:**
  ```bash
  cd FOC-Stim-master
  pio run -e focstim_v4_42tl001
  ```
  Output files:
  * `.pio/build/focstim_v4_42tl001/firmware.bin`
  * `.pio/build/focstim_v4_42tl001/firmware.hex`

### Step 4: Place the STM32 into ROM Bootloader (DFU) Mode via the ESP32-S3
You can trigger the STM32 AN3155 USART2 ROM bootloader either from a serial terminal or directly from HypnoStation (`dm.enterStm32DfuMode()`):

1. Over the ESP32-S3 USB serial port (`115200` baud), send:
   ```text
   stm32dfu
   ```
   *(Or JSON: `{"type":"stm32dfu"}`)*
2. The ESP32-S3 will:
   * Disarm any active output and switch to `BRIDGE` passthrough mode,
   * Drive `GPIO35` (`BOOT0`) HIGH for `2 ms` (charging `C35`), pulse `GPIO36` (`NRST`) LOW for `5 ms`, hold `BOOT0` HIGH for `25 ms` while `NRST` rises so the STM32 boots into the System Memory ROM bootloader (`0x1FFF0000`), actively discharge `C35` LOW, return both pins to high-Z `INPUT`, and switch `Stm32Serial` (`GPIO33`/`GPIO34`) to **`115200 8E1`**,
   * Reply with:
     ```json
     {"type":"ack","mode":"BRIDGE","stm32_dfu":true,"uart_baud":115200}
     ```
3. **Close your serial monitor / disconnect HypnoStation** so the COM / `/dev/ttyACM*` port is free for the STM32 flasher.

### Step 5: Flash the STM32G473RE Over the Same USB-C Port
Use either **`stm32loader`** (cross-platform Python CLI) or **STM32CubeProgrammer** (GUI/CLI) over the ESP32-S3 COM / `/dev/ttyACM*` port (`115200` baud, **Even parity `8E1`**):

* **Option A — Using `stm32loader` (CLI):**
  ```bash
  pip install stm32loader
  # Replace COMx or /dev/ttyACM0 with your ESP32-S3 serial port:
  stm32loader -p COMx -b 115200 -e -w -v .pio/build/focstim_v4/firmware.bin
  ```
* **Option B — Using STM32CubeProgrammer (GUI):**
  1. Select **UART** connection mode.
  2. Choose the ESP32-S3 port (`COMx` / `/dev/ttyACM0`), Baud rate = **`115200`**, Parity = **`Even`**.
  3. Click **Connect** (confirm Device ID `0x469` `STM32G47x/G48x`).
  4. Open `.pio/build/focstim_v4/firmware.hex` (or `firmware.bin` at address `0x08000000`), check **Verify programming**, and click **Start Programming**.
  5. Click **Disconnect** when finished.

### Step 6: Boot the STM32 into Application Mode & Verify Self-Test
1. Re-open your serial monitor (`115200` baud) or reconnect HypnoStation and send:
   ```text
   stm32reset
   ```
   *(Or power-cycle the FOC-Stim V4.3 unit.)*
2. The ESP32-S3 discharges `BOOT0`, pulses `NRST`, restores the `921600 8E1` runtime UART link, and returns to `STREAMER` mode:
   ```json
   {"type":"ack","mode":"STREAMER","stm32_reset":true,"uart_baud":921600}
   ```
3. **Watch the OLED screen on the FOC-Stim V4.3:**
   * It should sequence through `init BSP` $\rightarrow$ `detect bat` $\rightarrow$ `self test` $\rightarrow$ `no wifi` (or `ip: xxx.xxx.xxx.xxx`), displaying `power: 00.0` once the rotary potentiometer is at zero.
4. Send `hello` (or `status`) over USB serial and verify `"stm32_caps":{"rx":true,"fourphase":true,"multi_osc":true,"battery":true,"knob":true,"max_mA":200.0}`.

### Step 7: Initial Security & Wi-Fi Provisioning (Optional for Wireless TCP `55533`)
Over local USB serial (`115200` baud):
```text
settoken <your-12-to-39-char-strong-token>
wifi <your-ssid> <your-password>
tcparm 1
tcpmac 1
```
