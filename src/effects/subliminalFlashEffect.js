/**
 * subliminalFlashEffect.js
 * Subliminal Text / Image Flash Layer Engine.
 * Flashes a brief 33ms - 100ms (2-6 frames at 60Hz) low-opacity (15% - 45%)
 * image or mantra affirmation overlay across the viewport, quantized to:
 *   - 'harmonic_turnover' (bottom of exhalation when cognitive resistance is lowest)
 *   - 'stutter_drop' (during stutter rewind ticks or Fractionation drop entry/exit)
 *   - 'interval' (periodic timer with optional random jitter)
 */

export class subliminalFlashEffect {
    mode = 'both';                   // 'text' | 'image' | 'both'
    trigger_mode = 'harmonic_turnover'; // 'harmonic_turnover' (breath peaks) | 'stutter_drop' | 'audio_peak' | 'interval'
    breath_peaks = 'exhale';         // breath mode: 'exhale' (bottom of exhalation) | 'inhale' (top of inhalation) | 'both'
    drop_timing = 'exit';            // fractionation drops: 'entry' (as the screen goes dark) | 'exit' (as it returns) | 'off'
    interval_s = 12;                 // Used when trigger_mode === 'interval' (3s - 60s)
    duration_ms = 55;                // Flash duration in milliseconds (25ms - 140ms)
    opacity = 0.28;                  // Flash opacity (0.08 - 0.65)
    mantras = [
        'RELAX DEEPLY',
        'LET GO',
        'DROP DEEPER',
        'SINK IN',
        'BREATHE & RELEASE',
        'SURRENDER FOCUS'
    ];
    imageGetter = null;              // Function returning random picture URL

    running = false;
    _timer = null;
    _hideTimeout = null;
    onFlash = null;                  // Callback({ visible, text, imageUrl, opacity })

    constructor(options = {}) {
        Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
        this.imageGetter = options.imageGetter || (() => '');
        this.onFlash = options.onFlash || (() => {});
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._scheduleIntervalIfNeeded();
    }

    _scheduleIntervalIfNeeded() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        if (!this.running) return;
        // In harmonic_turnover mode, keep a safety fallback longer than the max 20s breath cycle
        // Never fire unprompted fallback flashes in event-driven modes ('stutter_drop' | 'audio_peak')
        if (this.trigger_mode !== 'interval' && this.trigger_mode !== 'harmonic_turnover') {
            return;
        }
        const periodMs = Math.max(2000, this.interval_s * 1000);
        this._timer = setInterval(() => {
            if (!this.running) return;
            if (this.trigger_mode === 'interval') {
                this.triggerFlash('interval');
            } else if (this.trigger_mode === 'harmonic_turnover' && (!this._lastFlashTime || (performance.now() - this._lastFlashTime > 25000))) {
                this.triggerFlash('fallback');
            }
        }, periodMs);
    }

    /** Bottom of exhalation. */
    onHarmonicTurnover() {
        if (!this.running) return;
        if (this.trigger_mode === 'harmonic_turnover' && (this.breath_peaks === 'exhale' || this.breath_peaks === 'both')) {
            this.triggerFlash('harmonic_turnover');
        }
    }

    /** Top of inhalation. */
    onHarmonicPeak() {
        if (!this.running) return;
        if (this.trigger_mode === 'harmonic_turnover' && (this.breath_peaks === 'inhale' || this.breath_peaks === 'both')) {
            this.triggerFlash('harmonic_peak');
        }
    }

    /** Stutter rewind tick. */
    onStutterTick() {
        if (!this.running) return;
        if (this.trigger_mode === 'stutter_drop' || this.trigger_mode === 'harmonic_turnover') {
            this.triggerFlash('stutter');
        }
    }

    /**
     * Fractionation drop. phase = 'entry' when the screen goes dark, 'exit' when it returns. Only the phase chosen in
     * drop_timing flashes, so each drop gives one flash (it used to flash at both).
     */
    onFractionationDrop(phase = 'entry') {
        if (!this.running) return;
        if (this.trigger_mode !== 'stutter_drop' && this.trigger_mode !== 'harmonic_turnover') return;
        if (this.drop_timing !== phase) return;
        this.triggerFlash('drop_' + phase);
    }

    /** Back-compat: callers that cannot tell stutter from drop. Treated as a stutter tick. */
    onStutterOrDrop() {
        this.onStutterTick();
    }

    onAudioTransientPeak() {
        if (!this.running) return;
        if (this.trigger_mode === 'audio_peak') {
            const now = (typeof performance !== 'undefined') ? performance.now() : Date.now();
            if (!this._lastFlashTime || (now - this._lastFlashTime) >= 850) {
                this.triggerFlash('audio_peak');
            }
        }
    }

    triggerFlash(source = 'manual') {
        if (!this.running && source !== 'manual') return;
        this._lastFlashTime = performance.now();

        let text = '';
        let imageUrl = '';

        const pickText = () => {
            const list = (Array.isArray(this.mantras) && this.mantras.length > 0) ? this.mantras : ['RELAX DEEPLY'];
            return list[Math.floor(Math.random() * list.length)];
        };
        const pickImage = () => {
            return (typeof this.imageGetter === 'function') ? (this.imageGetter() || '') : '';
        };

        if (this.mode === 'text') {
            text = pickText();
        } else if (this.mode === 'image') {
            imageUrl = pickImage();
            if (!imageUrl) text = pickText();
        } else {
            text = pickText();
            imageUrl = pickImage();
        }

        if (this._hideTimeout) clearTimeout(this._hideTimeout);

        try {
            this.onFlash({
                visible: true,
                text,
                imageUrl,
                opacity: this.opacity
            });
        } catch (e) {}

        const dur = Math.max(20, Math.min(250, Number(this.duration_ms) || 55));
        this._hideTimeout = setTimeout(() => {
            try {
                this.onFlash({
                    visible: false,
                    text: '',
                    imageUrl: '',
                    opacity: 0
                });
            } catch (e) {}
        }, dur);
    }

    stop() {
        this.running = false;
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        if (this._hideTimeout) {
            clearTimeout(this._hideTimeout);
            this._hideTimeout = null;
        }
        try {
            this.onFlash({ visible: false, text: '', imageUrl: '', opacity: 0 });
        } catch (e) {}
    }

    isRunning() {
        return this.running;
    }

    updateSettings(settings = {}) {
        if (settings.mode !== undefined) this.mode = settings.mode;
        if (settings.trigger_mode !== undefined) this.trigger_mode = settings.trigger_mode;
        if (settings.breath_peaks !== undefined) {
            this.breath_peaks = ['exhale', 'inhale', 'both'].includes(settings.breath_peaks) ? settings.breath_peaks : 'exhale';
        }
        if (settings.drop_timing !== undefined) {
            this.drop_timing = ['entry', 'exit', 'off'].includes(settings.drop_timing) ? settings.drop_timing : 'exit';
        }
        if (settings.interval_s !== undefined) this.interval_s = Math.max(2, Math.min(120, Number(settings.interval_s) || 12));
        if (settings.duration_ms !== undefined) this.duration_ms = Math.max(25, Math.min(200, Number(settings.duration_ms) || 55));
        if (settings.opacity !== undefined) {
            const v = Number(settings.opacity);
            this.opacity = Math.max(0.0, Math.min(0.75, Number.isFinite(v) ? v : 0.28));
        }
        if (Array.isArray(settings.mantras) && settings.mantras.length > 0) {
            this.mantras = settings.mantras.map(s => String(s || '').trim()).filter(Boolean);
        } else if (typeof settings.mantrasText === 'string') {
            const parsed = settings.mantrasText.split(/[,\n]+/).map(s => s.trim()).filter(Boolean);
            if (parsed.length > 0) this.mantras = parsed;
        }
        if (this.running) {
            this._scheduleIntervalIfNeeded();
        }
    }
}
