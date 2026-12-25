# Third-Party Notices

This directory contains a modified firmware build derived from upstream open-source projects.

## Upstream Project

- **FOC-Stim** by `diglet48` — <https://github.com/diglet48/FOC-Stim>
  - Original hardware designs, STM32G4 firmware architecture, schematics, 3D enclosure files, documentation, and board definitions originate from the upstream `diglet48/FOC-Stim` repository (upstream `docs/`, `3d files/`, `schematics/`, and `README.md` are omitted here to keep only the modified firmware build files — obtain them from the upstream repository).
  - Note: Nanopb and legacy ESC1 targets are excluded from the active V4 multi-oscillator build configuration; refer to `platformio.ini` for the active build filter.

## Bundled Libraries (`lib/`)

- **HDLC (`lib/hdlc`)** — Serial HDLC framing helper included with upstream FOC-Stim.

## External PlatformIO Dependencies (`platformio.ini`)

Downloaded automatically during build under their respective upstream licenses:

- **Adafruit SSD1306** (`adafruit/Adafruit SSD1306`) — BSD License
- **Adafruit GFX Library** (`adafruit/Adafruit GFX Library`) — BSD License
- **STM32duino LSM6DSOX** (`stm32duino/STM32duino LSM6DSOX`) — BSD-3-Clause License
- **Arduino core for STM32** (`ststm32` / `Arduino_Core_STM32`) — LGPL-2.1 / BSD / STMicroelectronics HAL licenses
