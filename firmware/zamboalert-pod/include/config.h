#pragma once
// =====================================================================
// ZamboAlert - Portable Rescuer Signal Pod - config.h
// Fill in / adjust values below as needed for your hardware and build.
// =====================================================================

// ---------- GPS (GY-GPS6MV2 / NEO-6M) ----------
// Wiring: VCC -> ESP32 5V (the module has its own 3.3V regulator), GND -> GND.
#define GPS_BAUD 9600
#define GPS_RX_PIN 22   // ESP32 GPIO22 <- GPS TX
#define GPS_TX_PIN 21   // ESP32 GPIO21 -> GPS RX

// ---------- LoRa radio (SX1278 / Ra-01) ----------
// Wiring: 3.3V -> ESP32 3V3 (never 5V), GND -> ESP32 GND (right side, pin 1).
// Frequency/SF/BW/sync word must match the gateway's config.h exactly.
#define LORA_SCK_PIN   18
#define LORA_MISO_PIN  19
#define LORA_MOSI_PIN  23
#define LORA_NSS_PIN   5
#define LORA_RST_PIN   14
#define LORA_DIO0_PIN  4
#define LORA_FREQ_HZ   433E6
// 17 dBm for field range. Wire the LoRa module's 3.3V and GND straight to the
// ESP32 3V3/GND pins, not through the breadboard rails, or TX fails.
// Drop to 2 dBm (minimum power, ~18mA) if the pod resets on transmit while
// running on USB power.
#define LORA_TX_POWER_DBM 17
#define LORA_SF        9
#define LORA_BW_HZ     125E3
#define LORA_SYNC_WORD 0x12

// ---------- BLE SOS detection ----------
// The Citizen app advertises this service UUID when an SOS is active.
// The name prefix remains supported for older beacon implementations.
#define VICTIM_BLE_NAME_PREFIX "ZA-SOS"
#define SOS_SERVICE_UUID "fef10001-7b82-4b93-b2c2-0f81ea3300a1"
// BLE GATT service/characteristic exposed by this pod so a paired rescuer
// phone can read live telemetry & relayed LoRa SOS packets completely offline.
#define POD_GATT_SERVICE_UUID "fef10002-7b82-4b93-b2c2-0f81ea3300a1"
#define POD_GATT_CHAR_UUID    "fef10003-7b82-4b93-b2c2-0f81ea3300a1"
// RSSI (dBm) at which the pod considers itself "close" to a victim.
// -85 is realistic for smartphones indoors or at normal room distances (was -65 which was too strict).
#define PROXIMITY_RSSI_THRESHOLD -85
// How many times a mesh packet can be relayed before it's dropped.
#define MESH_TTL 4

// ---------- Indoor testing fallback ----------
// If 1, assigns default coordinates when NEO-6M has no fix yet so the
// web map can display the pod during indoor desk testing. When real GPS locks,
// real satellite coordinates automatically take precedence.
// MUST stay 0 for deployment: only real GPS fixes may be reported (with 1, a
// pod without a lock is reported as gpsFix=1 at the fake FALLBACK_LAT/LNG).
#define GPS_INDOOR_TEST_FALLBACK 0
#define FALLBACK_LAT 6.912345
#define FALLBACK_LNG 122.079876
