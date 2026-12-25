# HypnoStation

Standalone cross-platform desktop video collage, media library, and audiovisual entrainment engine built with Electron, SQLite (`better-sqlite3`), and optional hardware bridge integrations.

## Special Thank You To These Projects
Without these projects, mine would not have been possible.

- https://github.com/dungeonlab-open
- https://github.com/diglet48/FOC-Stim
- https://github.com/Amethyst-Sysadmin/Howl

## Features

- Multi-pane video and image collage engine with smart looping, playlists, tagging, and local SQLite persistence (`hypnostation.db`).
- Audiovisual entrainment tools (isochronic / binaural pacing, bilateral ocular pacer, visual effects, and layout presets).
- Optional hardware bridge support (FOC-Stim V4 TCP/Serial bridge and Bluetooth LE integrations) with immediate `F12` emergency disarm handling.
- Local-only runtime storage with zero bundled personal data.

## Prerequisites

- **Node.js** 20+ (22 recommended) and `npm`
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
npm ci
npm test
npm start
```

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

## Firmware

Optional companion firmware projects live under `Firmware/`:

- `Firmware/ESP32-MultiOsc-Bridge/` — ESP32-S3-MINI-1 hybrid bridge & multi-oscillator co-processor (PlatformIO).
- `Firmware/FOC-Stim-master/` — Modified FOC-Stim V4 STM32G4 firmware (PlatformIO). See [Firmware/FOC-Stim-master/NOTICE.md](Firmware/FOC-Stim-master/NOTICE.md) for upstream attributions.

Both projects include `Firmware/shared/strip_paths.py` to strip local workspace and home-directory paths from compiled binaries.

## Hardware Safety Notice

Connecting electrical stimulation hardware involves inherent physical risks. Always verify wiring, electrode contact, current limits, and firmware configuration before enabling output. Keep the **F12** emergency disarm shortcut accessible during hardware sessions, never use hardware while unattended or impaired, and follow all applicable safety guidelines from the hardware manufacturer.

This software is provided "as is" under the ISC license without warranty of any kind.
