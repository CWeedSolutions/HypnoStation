# HypnoStation

Standalone cross-platform desktop video collage, media library, and audiovisual entrainment engine built with Electron, Vue 3, SQLite (`better-sqlite3`), and optional companion hardware controller integrations.

## Special Thank You To These Projects
Without these projects, mine would not have been possible.

- https://github.com/dungeonlab-open
- https://github.com/diglet48/FOC-Stim
- https://github.com/Amethyst-Sysadmin/Howl

## Features

- Multi-pane video and image collage engine with smart looping, playlists, tagging, and local SQLite persistence (`hypnostation.db`).
- Audiovisual entrainment tools (isochronic / binaural pacing, bilateral ocular pacer, visual effects, harmonic breath sync, and layout presets).
- Unified **Tactile Entrainment Studio** supporting both **DG-Lab Coyote 3.0** and **FOC-Stim V4.3**, complete with on-device **Neural Ideal Sensation Space (`Neural iS`)** optimization.
- Built-in media downloader & clip cutter powered by optional local `yt-dlp` and `ffmpeg`.
- Local-only runtime storage with zero cloud telemetry or bundled personal data.

## Tactile Entrainment Studio (Coyote 3.0 & FOC-Stim V4.3)

Both hardware backends share a unified 6-tab DAW workspace (**Perform**, **Synth**, **Mod**, **Hardware**, **Lab & Telemetry**, and **Neural iS**):

- **Transports**
  - **DG-Lab Coyote 3.0:** WebBluetooth BLE (`47L121000`), DG-LAB WebSocket bridge (with built-in scannable QR code), and offline **Virtual Sandbox**.
  - **FOC-Stim V4.3 (ESP32-S3 + STM32G473RE):** USB-C CDC Serial, authenticated Wi-Fi TCP (`:55533` with HMAC-SHA256 + per-message MACs), and offline **Virtual Sandbox**.
- **Synthesis Modes & Spatial Control**
  - **Coyote 3.0:** 16 categorized dual-channel modes (including `theta_burst_spinal_windup`, `arousal_gatekeeper_tease`, `root_hold_tip_shimmer`, and `phantom_caress_saltation`), 4×25 ms sub-frame waveform synthesis (1–100 Hz pulse rate), 1.8 s cosine crossfade, Dual-Channel routing modes, and a **1D A↔B Spatial Modulator** (shape, hold, dwell ratio, rate, depth, slew).
  - **FOC-Stim V4.3:** 15 categorized multi-oscillator modes across Engine 1 (3-voice direct synthesis) and Engine 2 (Q₀ Weiss-Lapicque charge normalization), 2P / 3P / 4P / 2×2 topologies, 2D Clarke vector field modulation, curved-pad peel/impedance guard, and hydrogel wetting compensation.
- **Climax Escalation, Pacing & Session Management**
  - 4 Climax Escalation profiles (`phasic_expulsion`, `rolling_multi_summit`, `reflex_overdrive`, `autonomous_edge_surf`), **Climax Now (`N`)** contraction burst series with personal latency learning, Stage 3 Landing %, true 20 Hz delaying **Edge Hold (`E` / `R`)**, and Dual-Channel Zone-A / Glans Refractory Shield.
  - Session Dose / Load Tracker, Climax Headroom Reserve (0–30%), Guarded Adaptive Habituation Creep, configurable Periodic Recovery Breathers, and 3-stage power calibration (Ch.A / Ch.B on Coyote; per-pad Q₀ anchors & chronaxie τ on FOC-Stim).
  - Audio/harmonic/baroreflex breath sync, phase-locked isochronic coupling with latency trim, scaled stutter/beat/flash event accents, and fractionation warm-hold recovery.
  - Opt-in 2 Hz **Session Telemetry**, **`B`** Sweet-Spot Bookmarks, post-session rating card, Blind 1 vs 2 **Feel Lab**, 3-minute adaptation test, 2 Hz tap-to-sync aligner, and Diagnostics JSON export.
- **Defense-in-Depth Safety**
  - Global **`F12`** 0 ms emergency stop (zeroes Ch.A & Ch.B and sends immediate hardware disarm from the main process), persistent always-on-top E-Stop button, hardware ceilings & absolute-only output frames, upward slew-rate limits, link-loss watchdogs, OS keep-awake (`powerSaveBlocker`) while armed, and unconditional physical potentiometer authority on FOC-Stim V4.3.

## Neural Ideal Sensation Space (`Neural iS`)

`Neural iS` is a fully local, on-device Bayesian preference optimization engine that learns what feels best for your own body and hardware setup. All training and inference run inside a dedicated Web Worker (with optional WebGPU acceleration) — nothing is ever sent to the cloud.

- **Two Dedicated Parameter Spaces**
  - **FOC-Stim V4.3 (25D):** 3-voice carrier frequencies, pulse widths, rise times, 2nd-harmonic polarity steering, Clarke ellipticity, 3P spatial trajectories, breath coupling, and rhythmic texture.
  - **Coyote 3.0 (14D):** Ch.A/B frequencies, spreads, duty & ripple, sub-frame patterns, `0xBF` balance, A↔B spatial panning, breath coupling, and stochastic micro-drift.
- **Model & Exploration Stack**
  - Laplace-approximated **Gaussian Process** with ARD feature relevance, **Deep Neural Ensemble**, **36-cell Quality-Diversity (QD) Atlas**, **SVGD** particle diversity, and **Catmull-Rom geodesic morphing** between preferred regions.
- **6 Live Modes**
  - **Explore**, **Frontier** (high safe uncertainty), **A/B Duel** (pairwise preference voting), **1D Ridge Sweep**, **Browse iS**, and **Smart Mode** (autonomous geodesic gliding with contrast choreography & sustainability pacing).
- **Safety, Visualization & Persistence**
  - Automatic recoil/aversion detection (quick downward slider/knob drops teach the model where to avoid), sting-risk ceiling gating, live 2D PCA contour map, Saved Custom iS Modes, manual dimension sliders + locks, Undo/Dislike/Bookmark, and full JSON export/import stored locally under `<userData>/focstim_ml/` and `<userData>/coyote_ml/`.

## Prerequisites

- **Node.js** 22+ (20+ supported for older Electron releases) and `npm`
- Optional media tools (for video transcoding, thumbnails, and downloads):
  - `ffmpeg` / `ffprobe`
  - `yt-dlp`

### Installing Optional Media Tools

- **Windows:**
  ```powershell
  winget install Gyan.FFmpeg
  winget install yt-dlp.yt-dlp
  ```
- **macOS (Homebrew):**
  ```bash
  brew install ffmpeg yt-dlp
  ```
- **Linux (Debian / Ubuntu):**
  ```bash
  sudo apt update && sudo apt install -y ffmpeg
  # yt-dlp (latest release recommended)
  python3 -m pip install --user -U yt-dlp
  ```

## Development & Testing

```bash
npm ci --ignore-scripts
npm test
npm start
```

> Note: 4 firmware-verification test suites compile small C++17 harnesses using a local compiler (`g++`, `clang++`, or `c++`, overridable via `GXX_BIN` / `CXX`).

## Packaging

```bash
# Unpacked directory for local inspection
npm run build:dir

# Platform-specific installers / archives
npm run build:win     # NSIS installer + portable EXE
npm run build:mac     # DMG + ZIP (arm64 + x64)
npm run build:linux   # AppImage + deb + tar.gz (x64 + arm64)
```

> Note: Packaged builds store user data and `hypnostation.db` in the OS application data directory unless `PORTABLE_EXECUTABLE_DIR`, `HYPNOSTATION_PORTABLE`, or `HYPNOSTATION_MEDIA_ROOT` is set.

## Environment Variables

- `HYPNOSTATION_MEDIA_ROOT`: Override root directory for media files and local database.
- `HYPNOSTATION_DB_PATH`: Override SQLite database file path.
- `HYPNOSTATION_PORTABLE`: Force portable storage layout relative to the executable.
- `HYPNOSTATION_DISABLE_GPU_TWEAKS`: Disable custom GPU command-line flags if troubleshooting graphics drivers.
- `FFMPEG_PATH`, `FFPROBE_PATH`, `YT_DLP_PATH`: Override external binary locations.

## Linux Hardware Notes (Serial / Bluetooth)

- **Serial / USB bridges:** Ensure your user belongs to the serial group (typically `dialout` on Debian/Ubuntu or `uucp` on Arch) and reload udev rules if connecting USB-CDC devices.
  ```bash
  sudo usermod -aG dialout "$USER"
  ```
- **Bluetooth LE:** Ensure `bluez` is installed and the `bluetooth` service is active (`sudo systemctl enable --now bluetooth`).

## Companion Firmware & Flashing Guide (FOC-Stim V4.3)

Optional companion firmware projects live under `Firmware/`:

- `Firmware/ESP32-MultiOsc-Bridge/` — ESP32-S3-MINI-1 hybrid bridge & multi-oscillator co-processor (PlatformIO).
- `Firmware/FOC-Stim-master/` — Modified FOC-Stim V4 STM32G473RE firmware (PlatformIO). Upstream hardware schematics, 3D enclosure files, and docs are available at <https://github.com/diglet48/FOC-Stim> (omitted here to keep only the firmware build files).

Both projects include `Firmware/shared/strip_paths.py` to strip local workspace and home-directory paths from compiled binaries.

### Quick-Start Flashing Steps

> **Safety:** Disconnect all output electrode cables and 3.5 mm / 4 mm leads before flashing either microcontroller.

1. **Identify your output transformer variant (`T1–T4` on the V4.3 PCB):**
   - **Xicon `42TL004` (standard BOM):** use PlatformIO env `focstim_v4`
   - **Xicon `42TL001`:** use PlatformIO env `focstim_v4_42tl001`

2. **Flash the ESP32-S3 first over USB-C:**
   *(If a brand-new blank ESP32-S3 does not enumerate, hold **BOOT** / `IO0` while plugging in USB-C, then release.)*
   ```bash
   cd Firmware/ESP32-MultiOsc-Bridge
   pio run -e esp32-s3-devkitc-1 -t upload
   ```
   Reset/replug USB-C, open a serial monitor at `115200` baud, send `status`, and confirm you receive a JSON telemetry reply (`"op_mode":"STREAMER"`).

3. **Build the STM32G473RE firmware:**
   ```bash
   cd ../FOC-Stim-master
   pio run -e focstim_v4            # or: pio run -e focstim_v4_42tl001
   ```
   Outputs are written to `.pio/build/<env>/firmware.bin` and `firmware.hex`.

4. **Put the STM32 into ROM bootloader (DFU) mode via the ESP32-S3 (no ST-Link or opening the case needed):**
   Over the ESP32-S3 USB serial port (`115200` baud), send:
   ```text
   stm32dfu
   ```
   Wait for `{"type":"ack","mode":"BRIDGE","stm32_dfu":true,"uart_baud":115200}`, then **close the serial monitor** (and disconnect HypnoStation) to free the port.

5. **Flash the STM32G473RE over the same USB-C port (`115200` baud, Even parity `8E1`):**
   - **CLI (`stm32loader`):**
     ```bash
     pip install stm32loader
     # Replace COMx or /dev/ttyACM0 with your ESP32-S3 serial port:
     stm32loader -p COMx -b 115200 -e -w -v .pio/build/focstim_v4/firmware.bin
     ```
   - **GUI (STM32CubeProgrammer):** Select **UART**, port = ESP32-S3 COM/`/dev/ttyACM*`, baud **`115200`**, parity **`Even`**, connect (confirm Device ID `0x469`), flash `firmware.hex` (or `firmware.bin` at `0x08000000`) with **Verify programming**, then disconnect.

6. **Boot into application mode & verify:**
   Reconnect a serial monitor (`115200` baud) and send `stm32reset` (or power-cycle). Confirm the OLED runs `init BSP → detect bat → self test` and that sending `hello` / `status` reports `"stm32_caps":{"rx":true,"fourphase":true,"multi_osc":true,...}`.

7. **Optional — Provision Wi-Fi TCP (`:55533`) security over local USB serial:**
   ```text
   settoken <your-12-to-39-char-strong-token>
   wifi <your-ssid> <your-password>
   tcparm 1
   tcpmac 1
   ```

For full pinout, troubleshooting, and safety verification details, see:
- [Firmware/ESP32-MultiOsc-Bridge/esp32_s3_deployment_and_test_guide.md](Firmware/ESP32-MultiOsc-Bridge/esp32_s3_deployment_and_test_guide.md)
- [Firmware/ESP32-MultiOsc-Bridge/focstim_v4_3_body_safety_test_procedure.md](Firmware/ESP32-MultiOsc-Bridge/focstim_v4_3_body_safety_test_procedure.md)

## Open-Source Projects & Acknowledgments

HypnoStation builds on and draws inspiration from the following open-source projects and hardware communities:

- **Desktop & Runtime:** [Electron](https://www.electronjs.org/), [Vue 3](https://vuejs.org/) (bundled locally offline), [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [electron-builder](https://www.electron.build/)
- **Media & Icons:** [FFmpeg / FFprobe](https://ffmpeg.org/), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [Seal](https://github.com/JunkFood02/Seal) (downloader UX inspiration), [Google Material Symbols](https://fonts.google.com/icons) & [Material Design Icons](https://pictogrammers.com/library/mdi/)
- **E-Stim Hardware & Research:** [FOC-Stim](https://github.com/diglet48/FOC-Stim) and [restim](https://github.com/diglet48/restim) by `diglet48`, [Howl](https://github.com/Amethyst-Sysadmin/Howl), [dungeonlab-open](https://github.com/dungeonlab-open), and the open [DG-LAB Coyote 3.0](https://github.com/DG-LAB-OPENSOURCE/DG-LAB-OPENSOURCE) Bluetooth/WebSocket protocol
- **Firmware Frameworks & Libraries:** [PlatformIO](https://platformio.org/), [Arduino Core for STM32](https://github.com/stm32duino/Arduino_Core_STM32), [arduino-esp32](https://github.com/espressif/arduino-esp32), [SimpleFOC](https://github.com/simplefoc/Arduino-FOC) (upstream math/architecture reference), `lib/hdlc` (bundled with upstream FOC-Stim), [Adafruit SSD1306](https://github.com/adafruit/Adafruit_SSD1306), [Adafruit GFX Library](https://github.com/adafruit/Adafruit-GFX-Library), [STM32duino LSM6DSOX](https://github.com/stm32duino/LSM6DSOX), and [stm32loader](https://github.com/florisla/stm32loader)

See [Firmware/FOC-Stim-master/NOTICE.md](Firmware/FOC-Stim-master/NOTICE.md) for firmware-specific third-party attributions.

## Hardware Safety Notice

Connecting electrical stimulation hardware involves inherent physical risks. Always verify wiring, electrode contact, current limits, and firmware configuration before enabling output. Keep the **F12** emergency disarm shortcut accessible during hardware sessions, never use hardware while unattended or impaired, and follow all applicable safety guidelines from the hardware manufacturer.

This software is provided "as is" under the ISC license without warranty of any kind.
