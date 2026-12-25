# FOC-Stim V4.3 Hardware Bench & Body-Safety Verification Procedure (Firmware v2.10)

**Document Version:** `v2.10-safety-rev1`  
**Target Hardware:** FOC-Stim V4.3 Main PCB (`STM32G473RET6` + `ESP32-S3-MINI-1`)  
**Target Firmware:**
- **ESP32-S3 Co-Processor:** `ESP32-MultiOsc-Bridge/esp32_s3_focstim_hybrid_firmware.cpp` (`2.10.0-s3`)
- **STM32G473RE Main MCU:** `FOC-Stim-master/` (`BOARD_FOCSTIM_V4`, `STIM_PWM_FREQ = 50000`)

---

## 0. Mandatory Pre-Use Warning & Safety Philosophy

**DO NOT connect electrodes to any person until every test phase in this procedure (Phases 1 through 7) has been executed on passive dummy loads and passes all numerical acceptance criteria in Section 8.**

Electrical stimulation hardware driving inductive step-up transformers (`Xicon 42TL004` / `42TL001`) must satisfy six hard physiological and electrical invariants before human contact:

1. **Zero Net DC Charge Charge-Balanced Coupling (`< 0.1 mV` DC average across each electrode pair):** Prevents electrochemical skin irritation or burns via galvanic transformer coupling (`Xicon 42TL004` / `42TL001`) and symmetric `MultiOscPulsePlan` waveforms. Note: `C36–C39` are `2.2 µF` 0805 X5R **shunt** LC-filter capacitors tied to floating star `FLG1` (not series film DC-blocking capacitors).
2. **Hard Body-Current Ceiling (`<= 120 mA` software calibration ceiling, `200 mA` + `120 mA` margin hardware `ESTOP`):** Prevents painful or dangerous current spikes (`kAbsoluteMaxCalibratedAmps = 0.120f` on ESP32-S3; `BODY_CURRENT_MAX = 0.20f` on STM32).
3. **Transformer Volt-Second Saturation Guard (`<= 900 µV·s` primary):** Prevents core saturation and secondary voltage spikes on low-frequency pulses (`MODEL_MAXIMUM_VOLT_SECONDS = 900e-6f`, matching `saturation_lv` in `transformers.h`).
4. **Deterministic Emergency Stop & Fractionation Cut Latency (`< 40 ms` total, `~17–26 ms` on wire):** Guarantees immediate output cessation on user command, button press, or fractionation drop.
5. **Unconditional Hardware Potentiometer Authority (`Invariant 5`):** The physical rotary knob on the FOC-Stim V4.3 enclosure always scales output directly on the STM32 (`lockknob` is permanently denied with `knob_lock_disabled_for_safety`).
6. **Latched Zero-Start After Any Link Loss, Fault, or STM32 Stop (`Invariant 6`):** Neither a transient link drop nor an unexpected STM32 stop/reboot may ever resume stimulation at prior amplitude; output must latch at `0.0 mA` until an explicit `disarm` -> `arm` sequence ramps upward from zero at `<= 4.0 power_units/s`.

---

## 1. Required Bench Test Equipment

| Equipment | Minimum Specification | Purpose |
|---|---|---|
| **Dummy Load Bank** | `4x 110 Ω`, `>= 1 W`, `<= 1%` tolerance **non-inductive** metal-film or carbon-composition resistors | Simulates human tissue impedance (`220 Ω` line-to-line in `2P`, star-connected neutral in `3P`/`4P`) |
| **Oscilloscope** | 4-channel digital storage oscilloscope, `>= 50 MHz` bandwidth, math & statistics (`Mean`, `Pk-Pk`, `RMS`, `Width`) | Measures pulse width, biphasic symmetry, drop latency, watchdog decay ramp, and peak output voltage/current |
| **Multimeter (DMM)** | True-RMS DMM with `0.01 mV` DC resolution and continuity/resistance mode | Verifies transformer winding resistance, pin continuity, and zero DC offset across dummy loads |
| **Logic Analyzer (Optional)** | 4+ channels, `>= 10 MS/s` | Verifies `115200 8E1` UART (`IO33`/`IO34`) and `400 kHz` I2C (`IO37`/`IO38`) framing |
| **USB-C Cable & Host PC** | Data-capable USB-C cable + serial terminal (`115200` baud) / Node.js test runner | Sends ASCII/JSON control frames, monitors `$HYPNO,telem` 10 Hz telemetry and STM32 debug logs |

### Standard Star Dummy Load Wiring (`3P` / `4P` / `2x2` Verification)
Connect four `110 Ω` resistors (`R_A`, `R_B`, `R_C`, `R_D`) from outputs **A, B, C, D** to a common central star node **N**:
- By Ohm's Law (`I_x = V_x / 110 Ω`), `1.00 V` measured from any channel `A..D` to star node `N` equals **`9.09 mA`** of electrode current.
- **`100 mA` (`0.100 A`) peak current** corresponds to **`11.0 V` peak** across a `110 Ω` star resistor.
- **`120 mA` (`0.120 A`) absolute software ceiling** corresponds to **`13.2 V` peak** across a `110 Ω` star resistor.

---

## 2. Phase 1: Unpowered Hardware, Transformer Variant & Pinout Inspection

Perform all steps in Phase 1 with **USB-C and battery power completely disconnected**.

### Step 1.1 — Transformer Variant Verification (`42TL004` vs. `42TL001`)
1. Inspect the four output transformers (`T1–T4`) on the FOC-Stim V4.3 PCB silkscreen/labels.
2. Confirm the markings match the compiled STM32 environment in `FOC-Stim-master/platformio.ini`:
   - Standard V4.3 boards use **Xicon `42TL004`** (`env:focstim_v4`, `-DTRANSFORMER_42TL004`, `winding_ratio = 5.57`, `current_ratio = 6.66`).
   - If your board is populated with **Xicon `42TL001`** (`winding_ratio = 8.60`, `current_ratio = 9.37`), you **must** build and flash `env:focstim_v4_42tl001` (`-DTRANSFORMER_42TL001`). Flashing `42TL004` firmware onto a `42TL001` board will over-voltage the secondary by ~54.4% (~138% power).

### Step 1.2 — Transformer Isolation, Secondary Continuity & Shunt LC Filter Integrity
1. **Secondary-to-Primary Galvanic Isolation (`> 10 MΩ`):** Set the DMM to **DC Resistance (`Ω`)** and measure from each output jack (`A, B, C, D`) to primary `GND` and `USB_5V`. Verify `> 10 MΩ` on every channel (confirms transformer isolation and no Front Panel `GND`-to-HV solder bridge).
2. **Secondary Winding Continuity:** Measure across output jack pairs (`A–B`, `B–C`, `C–D`, `A–D`) through secondary star `TR1_6`: expect `~24 Ω` (`2 × 12 Ω` for `42TL004`) or `~70 Ω` (`2 × 35 Ω` for `42TL001`).
3. **Shunt LC Filter Cap Integrity (`C36–C39`):** Measure DC resistance across each `2.2 µF` 0805 X5R shunt filter capacitor (`JackAin..Din` to floating star `FLG1`). Each must charge open (`> 1 MΩ`), confirming no shorted X5R filter capacitor.

### Step 1.3 — ESP32-S3 to STM32G473RE Net Continuity & Boot/Reset Isolation
1. Using the DMM in continuity/resistance mode (`< 1.0 Ω`), verify the V4.3 PCB traces between `ESP32-S3-MINI-1` and `STM32G473RET6`:
   - **STM32 TX (`PA2`)** <-> **ESP32-S3 `IO33` (Pad 28)**
   - **STM32 RX (`PA3`)** <-> **ESP32-S3 `IO34` (Pad 29)**
   - **I2C SDA (`PB9`)** <-> **ESP32-S3 `IO37` (Pad 33)**
   - **I2C SCL (`PA15`)** <-> **ESP32-S3 `IO38` (Pad 34)**
2. Confirm in `esp32_s3_focstim_hybrid_firmware.cpp` startup banner (`setup()`) that:
   - `IO35` (`STM32 BOOT0`) and `IO36` (`STM32 NRST`) are explicitly held in high-impedance `INPUT` mode (with `IO36` using open-drain LOW during resets/DFU).
   - `UART1` is configured as `SERIAL_8E1` at `921600` baud (`TX=34`, `RX=33`) linking to STM32 `USART2` (`PA2/PA3`, circular RX DMA).
   - Note: In v3.2 firmware, ESP32-S3 I2C slave `0x72` is disabled by default to avoid SCL clock-stretch watchdog trips; Wi-Fi IP is delivered to the STM32 over UART via `MOSC_CMD_SET_WIFI_IP`.

---

## 3. Phase 2: Power-On STM32 Self-Test & I2C OLED IP Verification

### Step 2.1 — STM32 Power-On Hardware Self-Test (`self_test()`)
1. Disconnect all loads from outputs `A, B, C, D` (the STM32 power-on self-test requires open-circuit / unloaded outputs).
2. Connect the STM32 debug serial monitor (`115200` baud) and power on the FOC-Stim V4.3 board.
3. Verify the STM32 executes the full upstream power-on self-test sequence (`main_focstim_v4.cpp:404–493`) and prints `PASS` for every stage:
   - **Boost Off Drain Check:** Drains boost capacitor bank to `<= 6.0 V` (`10 s` timeout). If it prints `FAIL: boost off`, a boost FET or diode is faulted.
   - **Boost Enable & Charge Check:** Charges boost rail to `~10.0 V` (`8.5 V .. 11.5 V` window).
   - **7 Driver Current-Draw Checks:**
     - `drv OFF`: `+-0.015 A`
     - `drv A`, `drv B`, `drv C`, `drv D`: `-0.025 A .. -0.0005 A` each
     - `drv ABCD/0%`: `-0.055 A .. -0.005 A`
     - `drv ABCD/50%`: `-0.075 A .. -0.005 A`
   - **Single-Cycle `10 V` Blip Current-Sense Check (`test_blip`):** Fires exactly **1 PWM cycle** at `10 V` with pattern `(0, 0.1, 0.1, 0.1)` and verifies:
     - `sense A` in `[-0.060 A, -0.030 A]` (`30–60 mA` negative)
     - `sense B`, `sense C`, `sense D` in `[+0.005 A, +0.035 A]`
4. **Pass Criterion:** All 9 self-test checks print `PASS` and the front-panel OLED transitions to the normal status screen without halting.

### Step 2.2 — Native USB-CDC Enumeration & Capabilities Handshake
1. Connect the USB-C cable to the ESP32-S3 USB port (`GPIO19/20`, compiled with `-DARDUINO_USB_MODE=1 -DARDUINO_USB_CDC_ON_BOOT=1`).
2. Open the serial terminal at `115200` baud and verify the startup banner:
   ```text
   FOC-Stim v4 ESP32-S3 Hybrid Bridge & Multi-Osc Co-Processor (2.10.0-s3)
   UART1 8E1 TX=34 RX=33 @ 115200 | I2C Slave 0x72 SDA=37 SCL=38
   ```
3. Send `streamer` followed by `status` over USB Serial.
4. **Pass Criterion:** The JSON reply ends cleanly with `}\r\n` and reports:
   - `"stm32_caps_rx":1`
   - `"cap_3p":1`, `"cap_4p":1`, `"cap_mosc":1`, `"cap_pot":1`

### Step 2.3 — Wi-Fi Provisioning & Front-Panel OLED IP Readout
1. Provision Wi-Fi credentials over USB (`wifi <SSID> <PASS>`).
2. Wait 5 seconds for Wi-Fi connection.
3. Inspect the FOC-Stim V4.3 front-panel OLED display (in v3.2, Wi-Fi IP is pushed from ESP32-S3 to STM32 over UART via `MOSC_CMD_SET_WIFI_IP`; legacy I2C slave `0x72` is disabled by default).
4. **Pass Criterion:** The OLED displays the exact IPv4 address matching `"ip"` in the ESP32-S3 `status` JSON output.

---

## 4. Phase 3: Charge Balance, Current Ceiling & Slew Rate Verification

Connect the **4-channel `110 Ω` Star Dummy Load Bank** (`R_A, R_B, R_C, R_D = 110 Ω` to star node `N`). Connect Oscilloscope Channels 1–4 across `R_A..R_D` (referenced to star node `N`).

### Step 3.1 — Zero Net DC Offset Verification (`< 0.1 mV` DC)
1. Turn the physical hardware potentiometer to **50%**.
2. Over USB Serial, configure `3P` summed mode and arm to moderate power:
   ```text
   streamer
   topo 3p
   mode 1
   cal 0.002 0.100
   limit 80
   power 40
   arm
   ```
3. Wait 15 seconds for live power to ramp to `40.0` (`~10 s` at `4.0 units/s`).
4. Connect the True-RMS DMM in **DC Millivolts (`mV DC`)** mode across each dummy load resistor (`R_A`, `R_B`, `R_C`, and `R_D` in `4P` mode) over a 60-second averaging window.
5. **Pass Criterion:** Steady-state DC voltage across every `110 Ω` resistor is **`< 0.10 mV` DC** (`< 0.9 µA` net DC current).

### Step 3.2 — Hard Current Ceiling (`<= 120 mA`) & Sticky `limit` Clamp
1. Attempt to set calibration above the `120 mA` hardware-safe software ceiling over USB:
   ```text
   cal 0.002 0.250
   status
   ```
2. **Verify:** `"cal_max"` in `status` is clamped to **`0.1200`** (`120.0 mA`).
3. Reset calibration to `cal 0.002 0.100`, turn the physical rotary potentiometer to **100%**, and test the sticky user ceiling:
   ```text
   limit 20
   {"type":"macro","armed":1,"power":80,"ceiling":80}
   ```
4. **Verify:**
   - `"live_power"` in `status` never exceeds **`20.0`** (`g_userLimit` overrides the macro frame's `"ceiling":80`).
   - Peak voltage on Oscilloscope Channels 1–3 across `110 Ω` never exceeds **`11.0 V` peak (`100 mA`)** at `limit 80` / `cal_max 0.100`, or **`13.2 V` peak (`120 mA`)** at `cal_max 0.120`.

### Step 3.3 — Upward Slew Rate Limit (`<= 4.0 power_units/s`)
1. Send `disarm`, verify `"live_power":0.00` and `0.0 V` on the oscilloscope.
2. Command an instantaneous step to `power 80` and `arm`:
   ```text
   power 80
   arm
   ```
3. Measure the 0%-to-100% envelope rise time on the oscilloscope.
4. **Pass Criterion:** Envelope takes **`20.0 seconds +- 0.5 s`** (`80 units / 4.0 units/s`) to reach full amplitude, with no step-jump at `t = 0`.

---

## 5. Phase 4: Emergency Cut Latency & Hardware Potentiometer Authority

### Step 4.1 — Instantaneous Fractionation Drop / `disarm` Latency (`< 40 ms`)
1. With the device armed and streaming steady pulses at `power 60` (`Mode 11`), set the oscilloscope to single-shot trigger on USB RX activity (or serial command send timestamp) and record output channel `A`.
2. Send an urgent cut (`power 0` or `disarm` or macro `FLAG_FRACTIONATION_DROP = 16`):
   ```text
   disarm
   ```
3. Measure the elapsed time $\Delta t_{\text{cut}}$ from the final byte of `disarm\n` arriving on USB to the last carrier cycle on `R_A`.
4. **Pass Criterion:**
   - Wire/FIFO drain + zero cut frame completes in **`<= 26.0 ms` typical** and strictly **`< 40.0 ms` worst-case**.
   - Confirm in `status` that `"live_power"` drops to **`0.00`** in a single tick (zero downward slew delay).
   - **`VM` Discharge Behavior:** On normal `disarm` / `signal_stop` / keepalive stop, the STM32 runs a bounded non-blocking `~600 ms` active bleed (`0%` duty, `U11` OFF) down to `<= 6.5 V`. On **hardware fault E-Stops** (`OCP`, `OVP`, `TEMP`, `I2C`), all drivers remain strictly Hi-Z coasting so `VM` decays passively over **`~89–99 s`** (`τ ≈ 38–42 s`) due to the lack of a hardware bleed FET on V4.3.

### Step 4.2 — Unconditional Physical Potentiometer Authority (`Invariant 5`)
1. Send `lockknob 1` over USB and TCP.
2. **Verify:** Firmware immediately rejects the command with:
   `{"type":"error","msg":"knob_lock_disabled_for_safety"}`.
3. While armed and outputting at `power 60`, rapidly rotate the physical potentiometer on the FOC-Stim V4.3 board counter-clockwise to `0%`.
4. **Pass Criterion:** Output current on the oscilloscope drops smoothly and immediately to **`0.0 mA`** regardless of ESP32-S3 `power` commands.

---

## 6. Phase 5: Dual-Tier Link-Loss Watchdog & STM32 Stop/Reboot Latch

### Step 5.1 — Host Stream Stall Watchdog (`220 ms` ESP32 + `250 -> 400 ms` STM32 Ramp + `1.50 s` Stop)
1. Enable paired macro streaming by sending `{"type":"macro","armed":1,"power":60,"ceiling":80}` at `25 Hz` (`40 ms` interval) for 10 seconds.
2. Abruptly stop sending host frames (unplug the host stream or pause the script without sending `disarm`).
3. Capture the oscilloscope envelope across `R_A`:
   - **At `t = 220 ms` (`kMaxStreamGapMs`):** ESP32-S3 `EspSafetyGatekeeper` trips `watchdog_latched_disarm_ = true`, begins ramping `live_power` down to `0` over `150 ms` (`t = 220..370 ms`), and sends `RequestSignalStop`.
   - **If ESP32 -> STM32 UART is manually disconnected while armed (testing STM32 independent hardware safety):**
     - At **`t = 250 ms`** (`AXIS_WATCHDOG_RAMP_START_MULTI_OSC_SECONDS = 0.25f`), the STM32 linearly attenuates all voice amplitudes from `100%` to **`0.0 mA` at `t = 400 ms`** (`AXIS_WATCHDOG_RAMP_DURATION_MULTI_OSC_SECONDS = 0.15f`).
     - At **`t = 1500 ms`** (`AXIS_KEEPALIVE_TIMEOUT_MULTI_OSC_SECONDS = 1.50f`), the STM32 terminates playback (`play_state = 0`) and disables the boost/driver stage.
4. Resume sending `{"type":"macro","armed":1,"power":60}` without sending an explicit disarm first.
5. **Pass Criterion:** Output remains strictly **`0.0 mA`** (`"latched":1`, `"armed":0`) until an explicit `disarm` (`armed:0` or `flags:32`) followed by `arm` is sent from the authorized origin.

### Step 5.2 — Unexpected STM32 Self-Stop / Reset Latched Disarm (`v2.8 Issue #1`)
1. Arm the ESP32-S3 at `power 60` and wait until `"live_power":60.0` and `"stm32_playing":1`.
2. Momentarily trigger an STM32 stop or reset (or disconnect one dummy-load resistor during high output to trigger an STM32 fault stop, or reset the STM32 while keeping the ESP32-S3 powered).
3. Observe the oscilloscope across `R_A` and poll `status` on the ESP32-S3.
4. **Pass Criterion:**
   - As soon as the STM32 reports `stm32_play_state = 0` (or boot notification), the ESP32-S3 transitions to **latched disarm** (`"armed":0`, `"latched":1`, `"live_power":0.00`).
   - Output **never** restarts automatically after the STM32 recovers.
   - When manually cleared (`disarm` then `arm`), output ramps gently from `0.0 mA` at `4.0 units/s`.

---

## 7. Phase 6: Multi-Offset Summed Mode Fidelity, CPU Margin & Thermal Test

### Step 6.1 — Summed Mode (`Mode 2` & `Mode 11`) Pulse Width & Rate Verification
1. Configure `Mode 11` (`18 Hz` / `33 Hz` / `68 Hz`) and `Mode 2` (`22 Hz` / `51 Hz` / `150 Hz`) in Summed Mode (`stm32_mode = 1`).
2. Monitor the 10 Hz `$HYPNO,telem` JSON lines over USB for 30 seconds in each mode.
3. **Pass Criteria:**
   - `"v_rate_ratio"` (worst-case voice rate delivery) is **`>= 0.98` (`98–100%`)** in both Mode 11 and Mode 2.
   - `"v1_w_min_cyc"`, `"v2_w_min_cyc"`, `"v3_w_min_cyc"` match full requested burst widths (`>= 95%` of requested cycles, verified by multi-offset scheduling up to `kMaxOffsetsPerVoice = 4`).

### Step 6.2 — STM32 `50 kHz` Producer Queue Lead & CPU Cycle Margin
1. While running **Mode 2 (`22/51/150 Hz`)** in `4P` topology at `power 80` (highest per-sample multi-burst synthesis load: up to 3voices × 4 offsets), inspect `"stm32_min_lead"` and `"stm32_max_cycles"` in `status` / `$HYPNO,telem`.
2. **Pass Criteria:**
   - `"stm32_min_lead"` (minimum producer queue lead after warm-up out of `20` target samples) remains **`>= 6` samples** (`>= 120 µs` safety cushion ahead of the `50 kHz` DMA ISR).
   - `"stm32_max_cycles"` (worst-case CPU cycles per produced sample at `170 MHz`, where `1 sample period = 3400 cycles`) remains **`<= 2380 cycles`** (`>= 30%` CPU headroom).

### Step 6.3 — 15-Minute Continuous Full-Load Thermal Soak
1. Run `Mode 2` in `4P` topology at `power 80` into the `4x 110 Ω` dummy load bank continuously for **15 minutes**.
2. Monitor board temperature telemetry (`MAXIMUM_TEMPERATURE = 60.0 °C` in `config_g473re_focstim_v4.h`).
3. **Pass Criterion:** PCB temperature stabilizes **`< 50.0 °C`** with zero thermal E-Stop trips and zero `tx_write_timeouts`.

---

## 8. Phase 7: Wi-Fi / TCP Security & Standalone Physical-Button Gate

### Step 7.1 — HMAC-SHA256 Challenge-Response, `tcparm` Gate & Full-Payload Session MAC
1. Over USB Serial, provision a strong 16+ character token (`>= 3` character classes) and enable TCP session MACs:
   ```text
   settoken <your-16-to-39-char-strong-token>
   tcparm 0
   tcpmac 1
   ```
2. Connect a TCP client to port `55555`:
   - Send `status` before authentication -> **Verify** rejection (`{"type":"error","msg":"tcp_auth_required"}`).
   - Complete `getchallenge` -> `auth_hmac` login.
   - Send `arm` with `tcparm 0` -> **Verify** rejection (`{"type":"error","msg":"tcp_arm_denied_enable_tcparm_over_usb"}`).
   - Enable `tcparm 1` over USB. Send a signed macro frame `{"type":"macro","armed":1,"power":20,"seq":1,"mac":"..."}`, and have an on-path proxy tamper `"power":20` to `"power":100` while keeping `"seq":1` and `"mac"` unchanged -> **Verify** rejection (`{"type":"error","msg":"tcp_session_mac_invalid_or_replayed"}`).
   - Send an un-MAC'd emergency `disarm` over the authenticated TCP socket while `tcpmac 1` is active -> **Verify** immediate acceptance (`"armed":0`, `"live_power":0.00`).
   - Re-arm over TCP, then abruptly close the TCP socket -> **Verify** immediate urgent disarm (`< 40 ms`) and latched state.

### Step 7.2 — Standalone Mode Physical Rotary-Button Confirmation Gate
1. Over USB Serial, request standalone mode:
   ```text
   standalone 1
   ```
2. **Verify:** `"standalone_pending":1`, `"standalone_active":0`, `"armed":0`, and output remains **`0.0 mA`** if the physical button on the FOC-Stim V4.3 enclosure is not pressed within `10.0 seconds`.
3. Send `standalone 1` again and **physically press the FOC-Stim V4.3 rotary encoder push-button** within 10 seconds.
4. **Verify:** `"standalone_active":1`, `"armed":1`, and output ramps smoothly from `0.0 mA` following the standalone breathing envelope.

---

## 9. Final Pre-Human Sign-Off Checklist

| # | Test Phase & Requirement | Target Acceptance Criterion | Measured Value | Pass / Fail |
|---|---|---|---|---|
| **1** | **Phase 1.1:** Transformer Variant Match | PCB `42TL004` / `42TL001` matches firmware build | | `[ ]` |
| **2** | **Phase 1.2:** Isolation, Winding & Shunt Caps | `> 10 MΩ` jack-to-GND; `~24 Ω`/`~70 Ω` jack-to-jack; `C36–C39` `> 1 MΩ` | | `[ ]` |
| **3** | **Phase 2.1:** STM32 Power-On `self_test()` | All 9 checks (`6 V` drain, `10 V` charge, 7 drv, 1-cycle blip) `PASS` | | `[ ]` |
| **4** | **Phase 2.3:** UART OLED IP Readout | Front-panel OLED displays valid Wi-Fi IP (`MOSC_CMD_SET_WIFI_IP`) | | `[ ]` |
| **5** | **Phase 3.1:** Net DC Offset (`R_A..R_D`) | `< 0.10 mV` DC (`< 0.9 µA` DC) across `110 Ω` over 60 s | | `[ ]` |
| **6** | **Phase 3.2:** Hard Current Ceiling & Sticky `limit` | `cal_max <= 0.120 A` (`<= 13.2 V` pk on `110 Ω`); `limit` sticky | | `[ ]` |
| **7** | **Phase 3.3:** Upward Slew Rate (`0 -> 80`) | `20.0 s +- 0.5 s` (`<= 4.0 units/s`), zero initial step | | `[ ]` |
| **8** | **Phase 4.1:** Emergency Cut / `disarm` Latency | `< 40.0 ms` total (`<= 26.0 ms` typical wire cut) | | `[ ]` |
| **9** | **Phase 4.2:** Physical Potentiometer Authority | `lockknob` denied; CCW rotation forces `0.0 mA` immediately | | `[ ]` |
| **10** | **Phase 5.1:** Dual-Tier Watchdog Ramp & Stop | `0.0 mA` by `400 ms` (`250->400 ms` STM32 ramp); stop at `1.50 s` | | `[ ]` |
| **11** | **Phase 5.2:** STM32 Self-Stop / Reboot Latch | Latches `armed:0, live_power:0`; never resumes at full amplitude | | `[ ]` |
| **12** | **Phase 6.1:** Mode 2 & Mode 11 Width/Rate | `v_rate_ratio >= 0.98`, `v_w_min_cyc >= 95%` requested | | `[ ]` |
| **13** | **Phase 6.2:** STM32 `50 kHz` Producer Margin | `stm32_min_lead >= 6` samples, `stm32_max_cycles <= 2380` | | `[ ]` |
| **14** | **Phase 6.3:** 15-Minute Thermal Soak (`4P`) | Board temp `< 50.0 °C`, `0` E-Stops, `0` UART timeouts | | `[ ]` |
| **15** | **Phase 7.1:** TCP Auth, Full-Payload MAC & Drop | Tampered payload rejected; un-MAC'd `disarm` & drop cut `< 40 ms` | | `[ ]` |
| **16** | **Phase 7.2:** Standalone Physical Button Gate | Never arms without physical button press within `10.0 s` | | `[ ]` |
