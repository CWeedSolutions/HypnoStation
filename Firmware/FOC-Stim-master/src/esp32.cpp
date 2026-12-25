#ifdef BOARD_FOCSTIM_V4
#include "esp32.h"
#include <Wire.h>
#include "bsp/bsp.h"

ESP32::ESP32()
{

}

void ESP32::init()
{

}

uint32_t ESP32::ip()
{
    uint8_t buffer[4] = {0, 0, 0, 0};
    if (i2cReadBytes(ESP32_COMMAND_IP, buffer, 4) < 4) {
        return 0;
    }
    return (static_cast<uint32_t>(buffer[0]) << 24) |
           (static_cast<uint32_t>(buffer[1]) << 16) |
           (static_cast<uint32_t>(buffer[2]) << 8)  |
           (static_cast<uint32_t>(buffer[3]) << 0);
}

void ESP32::set_wifi_ssid(uint8_t *buf, uint8_t buflen)
{
    i2cWriteBytes(ESP32_COMMAND_WIFI_SSID, buf, buflen);
}

void ESP32::set_wifi_password(uint8_t *buf, uint8_t buflen)
{
    i2cWriteBytes(ESP32_COMMAND_WIFI_PASSWORD, buf, buflen);
}

void ESP32::wifi_reconnect()
{
	i2cWriteBytes(ESP32_COMMAND_WIFI_RECONNECT, nullptr, 0);
}

// Read a specified number of bytes over I2C at a given subAddress
int16_t ESP32::i2cReadBytes(uint8_t subAddress, uint8_t * dest, uint8_t count)
{
	Wire.setClock(I2C_CLOCK_ESP32);
	Wire.beginTransmission((uint8_t)ESP32_I2C_ADDRESS);
	Wire.write(subAddress);
	if (Wire.endTransmission(true) != 0) {
		Wire.setClock(I2C_CLOCK_NORMAL);
		return 0;
	}

	// Sometimes the buggy ESP32 driver will wrongly interprent successive read/write commands
	// as a repeated start condition, and infinitely hang the bus. Small delay avoids this :/
	delayMicroseconds(100);
	uint8_t got = Wire.requestFrom((uint8_t)ESP32_I2C_ADDRESS, count);
	if (got < count) {
		while (Wire.available()) {
			(void)Wire.read();
		}
		Wire.setClock(I2C_CLOCK_NORMAL);
		return 0;
	}

	for (int i=0; i<count; i++)
	{
		dest[i] = static_cast<uint8_t>(Wire.read());
	}

	Wire.setClock(I2C_CLOCK_NORMAL);
	return count;
}

// Write a specified number of bytes over I2C to a given subAddress
uint16_t ESP32::i2cWriteBytes(uint8_t subAddress, uint8_t * src, uint8_t count)
{
	Wire.setClock(I2C_CLOCK_ESP32);
	Wire.beginTransmission((uint8_t)ESP32_I2C_ADDRESS);
	Wire.write(subAddress);
	for (int i=0; i<count; i++)
	{
		Wire.write(src[i]);
	}
	Wire.endTransmission(true);

	Wire.setClock(I2C_CLOCK_NORMAL);
	return true;
}

#endif