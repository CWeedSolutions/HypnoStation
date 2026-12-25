#ifndef FOCSTIM_SIMPLE_AXIS
#define FOCSTIM_SIMPLE_AXIS

#ifdef ARDUINO
#include <Arduino.h>
#endif
#include <cstdint>
#include <cmath>
#include <algorithm>


struct SimpleAxis
{
    SimpleAxis(int id, float init, float min_value, float max_value)
        : id(id)
        , T0(0)
        , T1(0)
        , init_value(std::clamp(std::isfinite(init) ? init : min_value, min_value, max_value))
        , value0(std::clamp(std::isfinite(init) ? init : min_value, min_value, max_value))
        , value1(std::clamp(std::isfinite(init) ? init : min_value, min_value, max_value))
        , min_value(min_value)
        , max_value(max_value)
    {
    }

    float get(uint32_t now_ms) {
        if (!std::isfinite(value0) || !std::isfinite(value1)) {
            return min_value;
        }
        float p;
        if (T1 == T0)
        {
            p = 1.0f;
        }
        else
        {
            p = float(now_ms - T0) / float(T1 - T0);
            p = std::clamp(p, 0.0f, 1.0f);
        }
        float value = value0 + p * (value1 - value0);
        if (!std::isfinite(value)) {
            return min_value;
        }
        return std::clamp(value, min_value, max_value);
    }

    bool move_to(uint32_t now_ms, float value, uint32_t interval) {
        if (!std::isfinite(value)) {
            return false;
        }
        float clamped = std::clamp(value, min_value, max_value);
        if (interval == 0) {
            value0 = clamped;
            value1 = clamped;
            T0 = now_ms;
            T1 = now_ms;
        } else {
            value0 = this->get(now_ms);
            value1 = clamped;
            T0 = now_ms;
            T1 = now_ms + interval;
        }
        return true;
    }

    void reset_to_init(uint32_t now_ms = 0) {
        value0 = init_value;
        value1 = init_value;
        T0 = now_ms;
        T1 = now_ms;
    }

    uint32_t id;
    uint32_t T0;
    uint32_t T1;
    float init_value;
    float value0;
    float value1;
    float min_value;
    float max_value;

};

#endif
