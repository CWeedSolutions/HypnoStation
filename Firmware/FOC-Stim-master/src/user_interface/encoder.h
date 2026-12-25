#ifndef FOCSTIM_ENCODER_H
#define FOCSTIM_ENCODER_H

#include "bsp/bsp.h"

#ifdef BOARD_FOCSTIM_V4

class Encoder {
public:
    Encoder();

    void update();

    float percentage() const;
    float volume() const;
    void resetVolume();
    void setVolume(float volume);   // v4: move the knob position so volume() == volume (host target sync)
    float unlockProgress() const;

    void setLocked(bool b);
    bool isLocked();
    bool isQuickTurned() const;
    // ms since the physical knob last moved (user turning). Host knob-lowering requests are deferred while turning.
    uint32_t msSinceLastPhysicalMove() const;


private:
    uint16_t last_encoder_position;
    int position;
    bool locked;

    uint32_t last_update_time;
    float negative_velocity;
    uint32_t last_physical_move_ms = 0;
};

#endif
#endif