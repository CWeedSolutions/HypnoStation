#ifdef BOARD_FOCSTIM_V4

#include "user_interface.h"

#include "user_interface/images/battery.xbm"
#include "user_interface/images/battery_empty.xbm"
#include "user_interface/images/battery_empty2.xbm"
#include "user_interface/images/padlock.xbm"

#include "stim_clock.h"
#include "bsp/bsp.h"
#include "protobuf_api.h"
#include <algorithm>
#ifdef min
#undef min
#endif
#ifdef max
#undef max
#endif

#define SCREEN_WIDTH 128 // OLED display width, in pixels
#define SCREEN_HEIGHT 32 // OLED display height, in pixels

#define OLED_RESET -1 // Reset pin # (or -1 if sharing Arduino reset pin)
#define SCREEN_ADDRESS 0x3C ///< See datasheet for Address; 0x3D for 128x64, 0x3C for 128x32


UserInterface::UserInterface()
    : display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET, I2C_CLOCK_NORMAL, I2C_CLOCK_NORMAL)
    , state(UIState::InitBSP)
{
}

#define DISPLAY_MAX_CONSECUTIVE_FAILURES 3
#define DISPLAY_RECOVERY_INTERVAL_MS     2000

bool UserInterface::probe()
{
    Wire.beginTransmission(SCREEN_ADDRESS);
    return Wire.endTransmission() == 0;
}

bool UserInterface::try_init()
{
    // display.begin() re-runs Wire.begin() (incl. stm32duino bus recovery) and re-sends the SSD1306
    // init sequence, so it doubles as the recovery path after an I2C fault.
    if (!probe()) {
        return false;
    }
    // SSD1306_SWITCHCAPVCC = generate display voltage from 3.3V internally
    bool ok = display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDRESS);
    Wire.setClock(I2C_CLOCK_NORMAL);
    return ok && probe();
}

void UserInterface::record_transfer(bool ok)
{
    if (ok) {
        consecutive_failures = 0;
        return;
    }
    if (++consecutive_failures >= DISPLAY_MAX_CONSECUTIVE_FAILURES && online) {
        online = false;
        last_recovery_attempt_ms = millis();
        BSP_PrintDebugMsg("display offline (I2C err)");
    }
}

void UserInterface::init()
{
    BSP_PrintDebugMsg("init display");
    last_recovery_attempt_ms = millis();
    online = try_init();
    consecutive_failures = 0;
    if (!online) {
        // Headless: keep booting so the ESP32/app link and safety logic still run.
        BSP_PrintDebugMsg("SSD1306 not found: headless");
        return;
    }

    // Show initial display buffer contents on the screen --
    // the library initializes this with an Adafruit splash screen.
    display.display();
}

void UserInterface::service()
{
    if (online) {
        return;
    }
    uint32_t now = millis();
    if (now - last_recovery_attempt_ms < DISPLAY_RECOVERY_INTERVAL_MS) {
        return;
    }
    last_recovery_attempt_ms = now;
    if (try_init()) {
        online = true;
        consecutive_failures = 0;
        partial_update_index = 0;
        dirty = true;   // force repaint; partial_update() streams the full frame within ~32 calls
        BSP_PrintDebugMsg("display recovered");
    }
}

void UserInterface::repaint()
{
    if (dirty) {
        dirty = false;
    } else {
        return;
    }

    Clock k;

    // clear display
    display.clearDisplay();
    display.setTextColor(SSD1306_WHITE);

    // ###############
    // ## display power level
    switch (state) {
    case UIState::InitBSP:
    case UIState::InitBattery:
    case UIState::InitSelfTest:
    case UIState::Error:
    case UIState::SelfTestError:
        break;

    case UIState::Idle:
    case UIState::Connected:
    case UIState::Playing:
        display.setTextSize(1);
        display.setCursor(0, -2);
        display.print("power:");

        int vol_1000 = int(power * 1000 + 0.5f);

        int a = vol_1000 / 10;
        display.setTextSize(3);
        display.setCursor(0, 11);
        display.printf("%02i", a);

        int b = vol_1000 % 10;
        if (a < 100) {
            display.setTextSize(1);
            display.setCursor(12*3 - 2, 25);
            display.printf(".%1i", b);
        }

        if (locked) {
            int height = std::clamp<int>(padlock_height * (1 - unlock_progress) + 0.5f, 1, padlock_height);
            display.drawXBitmap(40, 0, padlock_bits, padlock_width, height, SSD1306_WHITE);
        }
        break;
    }

    // ###############
    // ## display battery charge level
    switch (state) {
    case UIState::InitBSP:
    case UIState::InitBattery:
    case UIState::InitSelfTest:
    case UIState::Idle:
    case UIState::Connected:
    case UIState::Playing:
    case UIState::Error:
    {
        int x0 = 104;
        int y0 = 0;

        if (battery_is_present) {
            int soc = std::min(100, std::max(int(battery_soc * 100), 0));
            if (soc < 10) {
                display.setCursor(x0+3+6, y0+2);
            } else if (soc < 100) {
                display.setCursor(x0+3+3, y0+2);
            } else {
                display.setCursor(x0+3, y0+2);
            }
            display.drawXBitmap(x0, 0, battery_bits, battery_width, battery_height, SSD1306_WHITE);
            display.setTextSize(1);
            display.printf("%i", soc);
        } else {
            display.drawXBitmap(x0, 0, battery_empty2_bits, battery_empty2_width, battery_empty2_height, SSD1306_WHITE);
        }
        break;
    }

    case UIState::SelfTestError:
    case UIState::FirmwareUpdate:
        break;
    }

    // ###############
    // ## status msg
    display.setTextSize(1);
    switch (state) {
    case UIState::InitBSP:
        display.setCursor(128 - 6*8, 31-7);
        display.print("init BSP");
        break;
    case UIState::InitBattery:
        display.setCursor(128 - 6*10, 31-7);
        display.print("detect bat");
        break;
    case UIState::InitSelfTest:
        display.setCursor(128 - 6*9, 31-7);
        display.print("self test");
        break;
    case UIState::Idle:
        if (standalone_prompt_sec > 0) {
            display.setCursor(128 - 6*11, 31-7-8);
            display.print(" PRESS BTN ");
            display.setCursor(128 - 6*11, 31-7);
            display.printf("  ARM (%2us)", (unsigned)standalone_prompt_sec);
        } else if (ip) {
            display.setCursor(128 - 6*11, 31-7-8);
            display.printf("ip: %3u.%3u\n", (ip >> 24) & 0xFF, (ip >> 16) & 0xFF);
            display.setCursor(128 - 6*11, 31-7);
            display.printf("    .%3u.%3u", (ip >> 8) & 0xFF, (ip >> 0) & 0xFF);
        } else {
            display.setCursor(128 - 6*10, 31-7);
            display.print("   no wifi");
        }
        break;
    case UIState::Connected:
        if (standalone_prompt_sec > 0) {
            display.setCursor(128 - 6*11, 31-7-8);
            display.print(" PRESS BTN ");
            display.setCursor(128 - 6*11, 31-7);
            display.printf("  ARM (%2us)", (unsigned)standalone_prompt_sec);
        } else {
            display.setCursor(128 - 6*10, 31-7);
            display.print(" connected");
        }
        break;
    case UIState::Playing:
        display.setCursor(128 - 6*10, 31-7);
        display.print("   playing");
        break;
    case UIState::Error:
        display.setCursor(0, 0);
        display.printf("FAULT: %s", (fault_code[0] != '\0') ? fault_code : "ERR");
        display.setCursor(0, 16);
        if (fault_recoverable) {
            display.print("HOLD BTN 1.5s CLR");
        } else {
            display.print("POWER CYCLE REQ");
        }
        break;
    case UIState::SelfTestError:
        display.setCursor(128 - 6*15, 31-7);
        display.print("self test error");

        display.setCursor(0, 0);
        display.print(error_string);
        break;
    case UIState::FirmwareUpdate:
        display.setCursor(0, 0);
        display.print("Firmware update");
        display.setCursor(0, 8);
        display.print("Remove electrodes!");
        display.setCursor(0, 24);
        display.printf("stm32 v%i.%i.%i", focstim_api_version_major, focstim_api_version_minor, focstim_api_version_revision);
        break;
    }
}

void UserInterface::full_update()
{
    if (!online) {
        return;
    }
    // Adafruit display() returns no status; probe first so a dead bus costs one bounded transfer
    // instead of a full-frame burst of timeouts.
    bool ok = probe();
    record_transfer(ok);
    if (!ok) {
        return;
    }
    display.display();
}

void UserInterface::partial_update()
{
    if (!online) {
        return;
    }
    int bytes_per_block = 16;
    int blocks_per_row = 128 / bytes_per_block;
    int block = partial_update_index % 32;
    partial_update_index = (partial_update_index + 1) % 32;

    Wire.beginTransmission(SCREEN_ADDRESS);
    Wire.write((uint8_t)0x00); // Co = 0, D/C = 0
    Wire.write(SSD1306_PAGEADDR);
    Wire.write(block / blocks_per_row);         // Page start address (0..3)
    Wire.write((SCREEN_HEIGHT / 8) - 1);        // Page end address (3 for 128x32 SSD1306)
    Wire.write(SSD1306_COLUMNADDR);
    Wire.write((block * bytes_per_block) % 128); // Column start
    Wire.write(127);                             // Column end address
    bool ok = Wire.endTransmission() == 0;
    record_transfer(ok);
    if (!ok) {
        return;
    }

    uint8_t *ptr = display.getBuffer() + bytes_per_block * block;
    Wire.beginTransmission(SCREEN_ADDRESS);
    Wire.write((uint8_t)0x40); // Co = 0, D/C = 1
    for (int i = 0; i < 16; i++) {
        Wire.write(ptr[i]);
    }
    record_transfer(Wire.endTransmission() == 0);
}

void UserInterface::hexdump()
{
    Serial.printf("dumping display data\r\n");
    for (int row = 0; row < 32; row++) {
        Serial.print("    [");
        for (int col = 0; col < (128/8); col++) {
            uint8_t u = 0;
            for (int pixel = 0; pixel < 8; pixel++) {
                u = u << 1;
                u |= display.getPixel(col * 8 + pixel, row);
            }
            if (col != 0) {
                Serial.printf(", ");
            }
            Serial.printf("0x%x", u);
        }
        Serial.print("],");
        Serial.println();
    }
    Serial.print("]\r\n");
}

#endif
