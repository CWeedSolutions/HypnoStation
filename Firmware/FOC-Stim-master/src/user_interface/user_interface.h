#ifndef FOCSTIM_USER_INTERFACE_H
#define FOCSTIM_USER_INTERFACE_H
#ifdef BOARD_FOCSTIM_V4


#include <SPI.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <cstring>


class UserInterface {
public:
	enum UIState {
		InitBSP,
		InitBattery,
		InitSelfTest,
		Idle,
		Connected,
		Playing,
		Error,
		SelfTestError,
		FirmwareUpdate,
	};

	UserInterface();

	// TODO: detect display
	void init();

	// repaint onto internal memory buffer (~600µs)
	void repaint();

	// full display update (~5200µs)
	void full_update();

	// update display in chunks (~260us), updates 1/32 of the display.
	void partial_update();

	// I2C fault isolation: after DISPLAY_MAX_CONSECUTIVE_FAILURES failed transfers the display is
	// marked offline and all display I2C traffic stops (headless operation), so a dead/held bus can
	// never stall loop() long enough to trip the 500 ms IWDG. service() retries every
	// DISPLAY_RECOVERY_INTERVAL_MS (bus recovery + re-init) and forces a full redraw on success.
	bool isOnline() const { return online; }
	void service();

	void setState(UIState state) {
		dirty |= state != this->state;
		this->state = state;
	}
	void setPowerLevel(float power) {
		dirty |= power != this->power;
		this->power = power;
	}
	void setLockState(bool locked) {
		dirty |= locked != this->locked;
		this->locked = locked;
	}
	void setUnlockProgress(float unlock_progress) {
		if (locked) {
			dirty |= unlock_progress != this->unlock_progress;
		}
		this->unlock_progress = unlock_progress;
	}
	void setBatteryPresent(bool is_present) {
		dirty |= is_present != this->battery_is_present;
		this->battery_is_present = is_present;
	}
	void setBatterySoc(float soc) {
		dirty |= soc != this->battery_soc;
		this->battery_soc = soc;
	}
	void setIP(uint32_t ip) {
		dirty |= ip != this->ip;
		this->ip = ip;
	}

	void setSelfTestErrorString(const char* error_string) {
		strncpy(this->error_string, error_string, sizeof(this->error_string) - 1);
		this->error_string[sizeof(this->error_string) - 1] = '\0';
	}

	void setFaultCode(const char* code, bool recoverable = true) {
		const char* src = (code && code[0] != '\0') ? code : "ERR";
		if (strncmp(this->fault_code, src, sizeof(this->fault_code) - 1) != 0 || this->fault_recoverable != recoverable) {
			dirty = true;
		}
		strncpy(this->fault_code, src, sizeof(this->fault_code) - 1);
		this->fault_code[sizeof(this->fault_code) - 1] = '\0';
		this->fault_recoverable = recoverable;
	}

	void clearFaultCode() {
		if (this->fault_code[0] != '\0' || this->fault_recoverable) {
			dirty = true;
		}
		this->fault_code[0] = '\0';
		this->fault_recoverable = false;
	}

	void setStandaloneArmPrompt(uint8_t remaining_sec) {
		if (this->standalone_prompt_sec != remaining_sec) {
			this->standalone_prompt_sec = remaining_sec;
			dirty = true;
		}
	}

	void hexdump();

private:
	Adafruit_SSD1306 display;
	UIState state;

	float power;	// (0, 1)
	bool locked;
	float unlock_progress;
	bool battery_is_present;
	float battery_soc;
	uint32_t ip;

	bool dirty;
	int partial_update_index;

	bool online = false;
	uint8_t consecutive_failures = 0;
	uint32_t last_recovery_attempt_ms = 0;

	bool probe();
	void record_transfer(bool ok);
	bool try_init();

	char error_string[256] = {0};
	char fault_code[16] = "ERR";
	bool fault_recoverable = false;
	uint8_t standalone_prompt_sec = 0;
};

#endif
#endif