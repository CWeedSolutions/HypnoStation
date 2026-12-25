#include "encoder.h"
#include "bsp/bsp.h"

#ifdef BOARD_FOCSTIM_V4

#include <Arduino.h>

#define ENCODER_TOTAL_TICKS         200 // 1 rotation = 96 ticks
#define QUICK_TURN_TIME_CONSTANT_MS 500
#define QUICK_TURN_THRESHOLD        14  // about 1/8 turn

Encoder::Encoder()
{

}

void Encoder::update()
{
    uint16_t new_position = BSP_ReadEncoderPosition();
    int delta = static_cast<int16_t>(new_position - last_encoder_position);
    last_encoder_position = new_position;

    uint32_t time_ms = millis();
    if (!locked) {
        position = std::clamp<int>((int)position + delta, 0, ENCODER_TOTAL_TICKS);
    }
    if (delta != 0) {
        last_physical_move_ms = time_ms;
    }

    uint32_t dt = time_ms - last_update_time;
    last_update_time = time_ms;
    negative_velocity *= std::max(1 - float(dt) / QUICK_TURN_TIME_CONSTANT_MS, 0.f); // ~ exp(1 - dt/time_constant)
    if (delta < 0) {
        negative_velocity -= delta;
    }
}

float Encoder::percentage() const
{
    return float(position) / ENCODER_TOTAL_TICKS;
}

float Encoder::volume() const
{
    float x = float(position) / ENCODER_TOTAL_TICKS;
    // this function has a derivative of 2 at x=0 and 0.5 at x=1.
    // With 200 ticks, increments are 1% and 0.25% per tick respectively.
    return 0.5f * x * x * x - 1.5f * x * x + 2 * x;
}

void Encoder::resetVolume()
{
    position = 0;
}

void Encoder::setVolume(float target)
{
    target = std::clamp<float>(target, 0.0f, 1.0f);
    // volume() = 0.5x^3 - 1.5x^2 + 2x is strictly increasing on [0, 1]: invert by bisection, then snap to a tick
    float lo = 0.0f, hi = 1.0f;
    for (int k = 0; k < 24; ++k) {
        float mid = 0.5f * (lo + hi);
        float v = 0.5f * mid * mid * mid - 1.5f * mid * mid + 2.0f * mid;
        if (v < target) lo = mid; else hi = mid;
    }
    position = std::clamp<int>(int(0.5f * (lo + hi) * ENCODER_TOTAL_TICKS + 0.5f), 0, ENCODER_TOTAL_TICKS);
}

uint32_t Encoder::msSinceLastPhysicalMove() const
{
    return millis() - last_physical_move_ms;
}

float Encoder::unlockProgress() const
{
    return std::clamp<float>(negative_velocity / QUICK_TURN_THRESHOLD, 0, 1);
}

void Encoder::setLocked(bool b)
{
    locked = b;
}

bool Encoder::isLocked()
{
    return locked;
}

bool Encoder::isQuickTurned() const
{
    return negative_velocity >= QUICK_TURN_THRESHOLD;
}

#endif