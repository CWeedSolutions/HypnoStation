#ifndef FOCSTIM_BUTTON_H
#define FOCSTIM_BUTTON_H

#include <cstdint>
#ifdef ARDUINO
#include <Arduino.h>
#include "bsp/bsp.h"
#endif

#ifdef BOARD_FOCSTIM_V4

enum ButtonEvent {
    None,
    Press,
    Release
};

class Button {
public:
    static constexpr uint32_t kDebounceMs = 25U;

    Button() = default;

    // Pure wrap-safe debounce state machine (directly unit-testable on native).
    ButtonEvent update(bool raw_down, uint32_t now_ms) {
        if (raw_down != last_raw_down) {
            last_raw_down = raw_down;
            last_change_ms = now_ms;
        }
        if (raw_down != button_down && static_cast<uint32_t>(now_ms - last_change_ms) >= kDebounceMs) {
            button_down = raw_down;
            return button_down ? ButtonEvent::Press : ButtonEvent::Release;
        }
        return ButtonEvent::None;
    }

#ifdef ARDUINO
    ButtonEvent getEvent() {
        return update(BSP_ReadEncoderButton(), millis());
    }
#endif

private:
    bool button_down = false;
    bool last_raw_down = false;
    uint32_t last_change_ms = 0U;
};


#endif
#endif