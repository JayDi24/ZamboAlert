#include <Arduino.h>
#include <SPI.h>
#include <LoRa.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <PubSubClient.h>
#include "mesh_packet.h"
#include "config.h"

// =====================================================================
// ZamboAlert - Static Barangay Gateway Node
// ESP32 + SX1278 (LoRa) only - fixed install, surveyed coordinates,
// no onboard GPS (per project spec).
// Forwards every decoded packet over UART (always) and, if configured,
// over Wi-Fi via HTTP POST and/or MQTT publish to the Barangay Local
// Server.
// =====================================================================

// ---------- LoRa pins/radio settings (must match the pods) ----------
#ifndef LORA_SCK_PIN
#define LORA_SCK_PIN 18
#endif
#ifndef LORA_MISO_PIN
#define LORA_MISO_PIN 19
#endif
#ifndef LORA_MOSI_PIN
#define LORA_MOSI_PIN 23
#endif
#ifndef LORA_NSS_PIN
#define LORA_NSS_PIN 5
#endif
#ifndef LORA_RST_PIN
#define LORA_RST_PIN 14
#endif
#ifndef LORA_DIO0_PIN
#define LORA_DIO0_PIN 26
#endif
#ifndef LORA_FREQ_HZ
#define LORA_FREQ_HZ 433E6
#endif
#ifndef LORA_SF
#define LORA_SF 9
#endif
#ifndef LORA_BW_HZ
#define LORA_BW_HZ 125E3
#endif
#ifndef LORA_SYNC_WORD
#define LORA_SYNC_WORD 0x12
#endif

// ---------- Fixed, surveyed gateway coordinates (set once, by hand) ----------
#ifndef GATEWAY_LAT
#define GATEWAY_LAT 6.912345   // <-- replace with the barangay hall's surveyed latitude
#endif
#ifndef GATEWAY_LNG
#define GATEWAY_LNG 122.079876 // <-- replace with the barangay hall's surveyed longitude
#endif

// ---------- Forwarding toggles ----------
// Flip these in config.h. UART is always on (it's just Serial, already
// used for debug output); HTTP/MQTT are optional and independent.
#ifndef FORWARD_VIA_HTTP
#define FORWARD_VIA_HTTP 0
#endif
#ifndef FORWARD_VIA_MQTT
#define FORWARD_VIA_MQTT 0
#endif

#ifndef WIFI_SSID
#define WIFI_SSID "CHANGE_ME"
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD "CHANGE_ME"
#endif
#ifndef SERVER_URL
#error "SERVER_URL not set - add it to include/secrets.h (see secrets.h.example)"
#endif
#ifndef GATEWAY_API_KEY
#define GATEWAY_API_KEY "CHANGE_ME"
#endif
#ifndef MQTT_BROKER_HOST
#define MQTT_BROKER_HOST "192.168.1.100"
#endif
#ifndef MQTT_BROKER_PORT
#define MQTT_BROKER_PORT 1883
#endif
#ifndef MQTT_TOPIC
#define MQTT_TOPIC "zamboalert/telemetry"
#endif
#ifndef WIFI_RECONNECT_INTERVAL_MS
#define WIFI_RECONNECT_INTERVAL_MS 10000
#endif

// ---------- HTTP forward timing ----------
// Short timeouts so a slow/down backend can't stall the loop for long,
// and a backoff window after a connection-level failure so we don't
// spend ~1.5 s per packet retrying a dead server.
#ifndef HTTP_CONNECT_TIMEOUT_MS
#define HTTP_CONNECT_TIMEOUT_MS 1500
#endif
#ifndef HTTP_TIMEOUT_MS
#define HTTP_TIMEOUT_MS 2000
#endif
#ifndef HTTP_BACKOFF_MS
#define HTTP_BACKOFF_MS 10000
#endif
#ifndef CONFIG_SYNC_INTERVAL_MS
#define CONFIG_SYNC_INTERVAL_MS 60000
#endif

String gatewayId;
unsigned long rxCount = 0;
unsigned long lastWifiAttempt = 0;
unsigned long lastConfigSync = 0;

// Runtime WiFi & Server config (loaded from ESP32 NVS, falling back to secrets.h)
Preferences prefs;
String cfgWifiSsid;
String cfgWifiPassword;

// Wi-Fi Setup Portal (AP fallback when offline or BOOT button held)
#define WIFI_PORTAL_AP_SSID "ZamboAlert-Gateway-Setup"
#define WIFI_BOOT_BTN_PIN 0
DNSServer dnsServer;
WebServer portalServer(80);
bool portalActive = false;
unsigned long portalStopAt = 0;
String cfgServerUrl;
uint64_t cfgVersion = 0;
String serialLineBuf;

// Duplicate filter: the same pod packet can arrive several times via
// different relay pods. Only the first copy is printed/forwarded.
SeenFilter seenFilter;

// HTTP backoff state (set after a failure with code <= 0).
bool httpBackoffActive = false;
unsigned long httpBackoffStart = 0;

WiFiClient wifiClient;
PubSubClient mqttClient(wifiClient);

const char* rssiQuality(int rssi) {
    if (rssi >= -50) return "Strong";
    if (rssi >= -70) return "Medium";
    return "Weak";
}

bool setupLora() {
    SPI.begin(LORA_SCK_PIN, LORA_MISO_PIN, LORA_MOSI_PIN, LORA_NSS_PIN);
    LoRa.setPins(LORA_NSS_PIN, LORA_RST_PIN, LORA_DIO0_PIN);
    if (!LoRa.begin(LORA_FREQ_HZ)) return false;

    LoRa.setSpreadingFactor(LORA_SF);
    LoRa.setSignalBandwidth(LORA_BW_HZ);
    LoRa.setCodingRate4(5);
    LoRa.setSyncWord(LORA_SYNC_WORD);
    LoRa.enableCrc();
    LoRa.receive();
    return true;
}

#if FORWARD_VIA_HTTP || FORWARD_VIA_MQTT
// Prints why the access point dropped or refused us.
void onWifiDisconnected(WiFiEvent_t event, WiFiEventInfo_t info) {
    uint8_t reason = info.wifi_sta_disconnected.reason;
    Serial.printf("\n[WiFi] disconnected, reason %u (%s)\n", reason,
                  WiFi.disconnectReasonName((wifi_err_reason_t)reason));
}

// Lists the networks this board can hear, to compare with cfgWifiSsid.
void printWifiScan() {
    WiFi.disconnect();
    delay(200);
    int n = WiFi.scanNetworks(false, true);
    Serial.printf("[WiFi] scan found %d network(s)\n", n);
    for (int i = 0; i < n; i++) {
        Serial.printf("  '%s' ch %d, %d dBm, auth %d, BSSID %s%s\n",
                      WiFi.SSID(i).c_str(), (int)WiFi.channel(i), (int)WiFi.RSSI(i),
                      (int)WiFi.encryptionType(i), WiFi.BSSIDstr(i).c_str(),
                      WiFi.SSID(i) == cfgWifiSsid ? "  <-- target" : "");
    }
    WiFi.scanDelete();
}

void loadGatewayConfig() {
    prefs.begin("zambo_gw", true);
    cfgWifiSsid = prefs.getString("ssid", WIFI_SSID);
    cfgWifiPassword = prefs.getString("pass", WIFI_PASSWORD);
    cfgServerUrl = prefs.getString("url", SERVER_URL);
    cfgVersion = prefs.getULong64("ver", 0);
    prefs.end();

    if (cfgWifiSsid.length() == 0) cfgWifiSsid = WIFI_SSID;
    if (cfgServerUrl.length() == 0) cfgServerUrl = SERVER_URL;
}

void applyGatewayConfig(const String& ssid, const String& pass, const String& url, uint64_t ver) {
    bool wifiChanged = (ssid != cfgWifiSsid) || (pass != cfgWifiPassword);

    prefs.begin("zambo_gw", false);
    prefs.putString("ssid", ssid);
    prefs.putString("pass", pass);
    prefs.putString("url", url);
    prefs.putULong64("ver", ver);
    prefs.end();

    cfgWifiSsid = ssid;
    cfgWifiPassword = pass;
    cfgServerUrl = url;
    cfgVersion = ver;
    httpBackoffActive = false;

    Serial.printf("[Config] Applied config v%llu (SSID='%s', URL='%s')\n",
                  (unsigned long long)cfgVersion, cfgWifiSsid.c_str(), cfgServerUrl.c_str());

    if (wifiChanged) {
        Serial.println("[Config] WiFi credentials changed, reconnecting...");
        WiFi.disconnect();
        delay(100);
        WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPassword.c_str());
    }
}

bool beginHttpClient(HTTPClient& http, WiFiClientSecure& secureClient, const String& url) {
    http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
    http.setTimeout(HTTP_TIMEOUT_MS);
    if (url.startsWith("https://")) {
        secureClient.setInsecure();
        return http.begin(secureClient, url);
    }
    return http.begin(url);
}

String buildConfigUrl(const String& serverUrl, uint64_t ver) {
    int schemeIdx = serverUrl.indexOf("://");
    int pathIdx = schemeIdx >= 0 ? serverUrl.indexOf('/', schemeIdx + 3) : serverUrl.indexOf('/');
    String origin = pathIdx >= 0 ? serverUrl.substring(0, pathIdx) : serverUrl;
    char verBuf[24];
    snprintf(verBuf, sizeof(verBuf), "%llu", (unsigned long long)ver);
    return origin + "/api/gateway/config?version=" + String(verBuf);
}

void pollGatewayConfig() {
#if FORWARD_VIA_HTTP
    if (WiFi.status() != WL_CONNECTED || httpBackoffActive) return;
    unsigned long now = millis();
    if (now - lastConfigSync < CONFIG_SYNC_INTERVAL_MS) return;
    lastConfigSync = now;

    String configUrl = buildConfigUrl(cfgServerUrl, cfgVersion);
    WiFiClientSecure secureClient;
    HTTPClient http;
    if (!beginHttpClient(http, secureClient, configUrl)) return;
    http.addHeader("X-Gateway-Key", GATEWAY_API_KEY);
    int code = http.GET();
    if (code == 200) {
        String body = http.getString();
        JsonDocument doc;
        DeserializationError err = deserializeJson(doc, body);
        if (!err && !doc["upToDate"].as<bool>()) {
            const char* ssid = doc["ssid"] | "";
            const char* pass = doc["password"] | "";
            const char* url = doc["serverUrl"] | "";
            uint64_t ver = doc["version"] | 0ULL;
            if (strlen(ssid) > 0 && ver > cfgVersion) {
                String nextUrl = strlen(url) > 0 ? String(url) : cfgServerUrl;
                applyGatewayConfig(String(ssid), String(pass), nextUrl, ver);
            }
        }
    }
    http.end();
#endif
}

void connectWifi() {
    Serial.print("Connecting to WiFi '");
    Serial.print(cfgWifiSsid);
    Serial.print("' ");
    WiFi.mode(WIFI_STA);
    WiFi.onEvent(onWifiDisconnected, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
    WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPassword.c_str());

    unsigned long start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < 10000) {
        Serial.print(".");
        delay(300);
    }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
        Serial.print("WiFi connected. IP: ");
        Serial.println(WiFi.localIP());
    } else {
        Serial.println("WiFi connect failed (will retry in background).");
        printWifiScan();
    }
}

void stopWifiPortal() {
    if (!portalActive) return;
    portalServer.stop();
    dnsServer.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
    portalActive = false;
    portalStopAt = 0;
    Serial.println("[Portal] Wi-Fi Setup Portal stopped.");
}

void startWifiPortal() {
    if (portalActive) return;
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP(WIFI_PORTAL_AP_SSID);
    IPAddress apIp = WiFi.softAPIP();
    dnsServer.start(53, "*", apIp);

    portalServer.on("/", HTTP_GET, []() {
        String html = F(
            "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>ZamboAlert Gateway Wi-Fi Setup</title>"
            "<style>body{font-family:sans-serif;max-width:420px;margin:24px auto;padding:0 16px;background:#0f172a;color:#f8fafc}"
            "h2{color:#38bdf8}label{display:block;margin-top:12px;font-size:14px;color:#cbd5e1}"
            "input{width:100%;padding:10px;margin-top:4px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#fff;box-sizing:border-box}"
            "button{width:100%;margin-top:18px;padding:12px;border:0;border-radius:6px;background:#0284c7;color:#fff;font-size:16px;font-weight:bold;cursor:pointer}"
            ".info{font-size:12px;color:#94a3b8;margin-top:8px}</style></head><body>"
            "<h2>ZamboAlert Gateway Wi-Fi</h2>"
            "<p class='info'>Gateway: ");
        html += gatewayId;
        html += F(" | Current SSID: ");
        html += cfgWifiSsid;
        html += F("</p><form method='POST' action='/save'>"
            "<label>Wi-Fi Name (SSID, 2.4 GHz)</label><input name='ssid' required placeholder='Enter Wi-Fi name'>"
            "<label>Wi-Fi Password</label><input name='pass' type='password' placeholder='Enter Wi-Fi password'>"
            "<button type='submit'>Save & Connect</button></form></body></html>");
        portalServer.send(200, "text/html", html);
    });

    portalServer.on("/save", HTTP_POST, []() {
        String ssid = portalServer.arg("ssid");
        String pass = portalServer.arg("pass");
        ssid.trim();
        if (ssid.length() == 0) {
            portalServer.send(400, "text/plain", "SSID cannot be empty.");
            return;
        }
        portalServer.send(200, "text/html",
            "<html><body style='font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:24px'>"
            "<h2 style='color:#4ade80'>Saved!</h2>"
            "<p>Connecting to <b>" + ssid + "</b>... You can close this page.</p></body></html>");
        applyGatewayConfig(ssid, pass, cfgServerUrl, cfgVersion);
        portalStopAt = millis() + 2000;
    });

    portalServer.onNotFound([]() {
        portalServer.sendHeader("Location", String("http://") + WiFi.softAPIP().toString() + "/", true);
        portalServer.send(302, "text/plain", "");
    });

    portalServer.begin();
    portalActive = true;
    Serial.printf("[Portal] Started AP '%s' at http://%s\n", WIFI_PORTAL_AP_SSID, apIp.toString().c_str());
}

void maintainWifi() {
    if (portalActive) {
        dnsServer.processNextRequest();
        portalServer.handleClient();
        if (portalStopAt != 0 && millis() >= portalStopAt) {
            stopWifiPortal();
        } else if (WiFi.status() == WL_CONNECTED && portalStopAt == 0) {
            stopWifiPortal();
        }
    }
    if (WiFi.status() == WL_CONNECTED) return;
    unsigned long now = millis();
    if (now - lastWifiAttempt < WIFI_RECONNECT_INTERVAL_MS) return;
    lastWifiAttempt = now;
    Serial.println("WiFi not connected, retrying...");
    WiFi.disconnect();
    WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPassword.c_str());
}
#endif

#if FORWARD_VIA_MQTT
void maintainMqtt() {
    if (WiFi.status() != WL_CONNECTED) return;
    if (mqttClient.connected()) { mqttClient.loop(); return; }

    Serial.print("Connecting to MQTT broker ");
    Serial.print(MQTT_BROKER_HOST);
    Serial.print("... ");
    if (mqttClient.connect(gatewayId.c_str())) {
        Serial.println("connected.");
    } else {
        Serial.print("failed, rc=");
        Serial.println(mqttClient.state());
    }
}
#endif

// Pulls the 8-byte raw victimId field into a safe, printable string.
// Not guaranteed null-terminated on the wire, and could in principle
// contain characters that break JSON if a phone advertises a weird
// name, so anything non-alphanumeric is replaced with '_'.
void sanitizeVictimId(const char* raw, char* out, size_t outLen) {
    size_t n = 0;
    for (; n < 8 && n < outLen - 1 && raw[n] != 0; n++) {
        char c = raw[n];
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        out[n] = ok ? c : '_';
    }
    out[n] = 0;
}

bool hasRelayer(const MeshPacket& pkt) {
    return pkt.relayerId != ZA_RELAYER_NONE && pkt.relayerId != ZA_RELAYER_UNKNOWN;
}

// Builds the JSON body shared by both HTTP and MQTT forwarding.
void buildJson(const MeshPacket& pkt, int rssi, float snr, char* out, size_t outLen) {
    char victimId[9];
    sanitizeVictimId(pkt.victimId, victimId, sizeof(victimId));

    snprintf(out, outLen,
        "{\"gatewayId\":\"%s\",\"gatewayLat\":%.6f,\"gatewayLng\":%.6f,"
        "\"nodeId\":\"%08X\",\"seq\":%u,\"msgType\":%u,"
        "\"fix\":%s,\"lat\":%.6f,\"lng\":%.6f,\"sats\":%u,"
        "\"bleVictims\":%u,\"nearestRssi\":%d,\"nearestVictimId\":\"%s\",\"victimStatus\":%u,"
        "\"hopCount\":%u,\"uptime\":%u,\"loraRssi\":%d,\"loraSnr\":%.1f,\"disasterType\":%u}",
        gatewayId.c_str(), GATEWAY_LAT, GATEWAY_LNG,
        pkt.nodeId, pkt.seq, pkt.msgType,
        pkt.gpsFix ? "true" : "false",
        pkt.gpsFix ? pkt.lat_e6 / 1e6 : 0.0,
        pkt.gpsFix ? pkt.lng_e6 / 1e6 : 0.0,
        pkt.sats, pkt.bleVictims, pkt.nearestRssi, victimId, pkt.victimStatus,
        pkt.hopCount, pkt.uptimeSec, rssi, snr, pkt.disasterType);

    // relayerId only when a pod actually reported relaying it: left out for the
    // origin's own transmission and for 37-byte packets from old firmware.
    if (hasRelayer(pkt)) {
        size_t len = strlen(out);
        if (len > 0 && len + 24 < outLen) {
            snprintf(out + len - 1, outLen - (len - 1), ",\"relayerId\":\"%08X\"}", pkt.relayerId);
        }
    }
}

void processPacket(const uint8_t* data, int len, int rssi, float snr) {
    MeshPacket pkt;
    if (!decodePacket(data, len, pkt)) {
        Serial.print("[LoRa RX] Invalid packet: len=");
        Serial.print(len);
        Serial.print(" (expected ");
        Serial.print((int)sizeof(MeshPacket));
        Serial.print("), magic=0x");
        Serial.print(len > 0 ? data[0] : 0, HEX);
        Serial.println(" - check sync word or RF saturation (move devices further apart)");
        return;
    }

    if (seenFilter.seenBefore(pkt.nodeId, pkt.seq)) {
        Serial.print("[LoRa RX] duplicate node=");
        Serial.printf("%08X", pkt.nodeId);
        Serial.print(" seq="); Serial.print(pkt.seq);
        Serial.print(" hopsLeft="); Serial.print(pkt.hopCount);
        Serial.println(" (ignored)");
        return;
    }
    rxCount++;

    // ---- Always: print to Serial (this IS the UART forward to the
    // local server if it's plugged in via USB and reading this port) ----
    Serial.println();
    Serial.print("========== RX #"); Serial.print(rxCount);
    Serial.print(" node="); Serial.print(pkt.nodeId, HEX);
    Serial.print(" seq="); Serial.println(pkt.seq);
    Serial.print("Type: "); Serial.println(pkt.msgType == ZA_MSG_SOS ? "SOS [ALERT]" : "telemetry");
    if (pkt.gpsFix) {
        Serial.print("Pos : "); Serial.print(pkt.lat_e6 / 1e6, 6);
        Serial.print(", "); Serial.println(pkt.lng_e6 / 1e6, 6);
    } else {
        Serial.println("Pos : no fix");
    }
    Serial.print("Victims nearby: "); Serial.print(pkt.bleVictims);
    Serial.print("  Nearest RSSI: "); Serial.println(pkt.nearestRssi);
    Serial.print("Hops left: "); Serial.print(pkt.hopCount);
    if (hasRelayer(pkt)) {
        Serial.printf("  Relayed by: %08X", pkt.relayerId);
    } else if (pkt.relayerId == ZA_RELAYER_UNKNOWN && pkt.hopCount < 4) { // 4 = pod MESH_TTL
        Serial.print("  Relayed by: ? (old pod firmware)");
    }
    Serial.print("  LoRa RSSI: "); Serial.print(rssi);
    Serial.print(" ["); Serial.print(rssiQuality(rssi)); Serial.println("]");

    char json[448];
    buildJson(pkt, rssi, snr, json, sizeof(json));

    // Machine-readable UART forward
    Serial.print("JSON:");
    Serial.println(json);

#if FORWARD_VIA_HTTP
    if (httpBackoffActive && millis() - httpBackoffStart >= HTTP_BACKOFF_MS) {
        httpBackoffActive = false;
    }
    if (WiFi.status() != WL_CONNECTED) {
        Serial.println("HTTP forward: skipped (WiFi not connected)");
    } else if (httpBackoffActive) {
        Serial.println("HTTP forward: skipped (backoff)");
    } else {
        WiFiClientSecure secureClient;
        HTTPClient http;
        beginHttpClient(http, secureClient, cfgServerUrl);
        http.addHeader("Content-Type", "application/json");
        http.addHeader("X-Gateway-Key", GATEWAY_API_KEY);
        int code = http.POST((uint8_t*)json, strlen(json));
        http.end();
        Serial.print("HTTP forward: ");
        Serial.println((code > 0 && code < 300) ? "OK" : ("FAILED code=" + String(code)));
        if (code <= 0) {
            // Connection-level failure (server down/unreachable/timeout):
            // pause HTTP for a while so the gateway stays responsive.
            httpBackoffActive = true;
            httpBackoffStart = millis();
            Serial.print("HTTP forward: backing off for ");
            Serial.print(HTTP_BACKOFF_MS / 1000);
            Serial.println(" s");
        }
    }
#endif

#if FORWARD_VIA_MQTT
    if (mqttClient.connected()) {
        bool ok = mqttClient.publish(MQTT_TOPIC, json);
        Serial.print("MQTT publish: ");
        Serial.println(ok ? "OK" : "FAILED");
    }
#endif

    Serial.println("==============================");
}

void handleLoraRx() {
    int packetSize = LoRa.parsePacket();
    if (packetSize > 0) {
        uint8_t data[sizeof(MeshPacket)];
        int len = 0;
        while (LoRa.available() && len < (int)sizeof(data)) {
            data[len++] = (uint8_t)LoRa.read();
        }
        while (LoRa.available()) LoRa.read();
        int rssi = LoRa.packetRssi();
        float snr = LoRa.packetSnr();
        // Bytes/RSSI/SNR are copied out, so re-arm the radio BEFORE the
        // slow part (Serial print + HTTP POST) - otherwise the gateway is
        // deaf to other pods for as long as the backend takes to answer.
        LoRa.receive(); // re-enable continuous reception
        processPacket(data, len, rssi, snr);
    }
}

void setup() {
    Serial.begin(115200);
    delay(1000);

    gatewayId = "GW-" + String((uint32_t)(ESP.getEfuseMac() >> 16), HEX);

    Serial.println();
    Serial.println("========================================");
    Serial.println("     ZAMBOALERT - STATIC BARANGAY GATEWAY");
    Serial.println("========================================");
    Serial.print("Gateway ID: "); Serial.println(gatewayId);
    Serial.print("Fixed location: "); Serial.print(GATEWAY_LAT, 6);
    Serial.print(", "); Serial.println(GATEWAY_LNG, 6);
    Serial.println();

    seenFilter.init();

    if (!setupLora()) {
        Serial.println("LoRa init FAILED - check SX1278 wiring/power. Halting.");
        while (true) delay(1000);
    }
    Serial.print("LoRa mesh radio listening @ ");
    Serial.print(LORA_FREQ_HZ / 1E6, 1);
    Serial.print("MHz, SF"); Serial.print(LORA_SF);
    Serial.print(", sync 0x"); Serial.print(LORA_SYNC_WORD, HEX);
    Serial.println(".");

    loadGatewayConfig();
    pinMode(WIFI_BOOT_BTN_PIN, INPUT_PULLUP);

#if FORWARD_VIA_HTTP || FORWARD_VIA_MQTT
    connectWifi();
    if (WiFi.status() != WL_CONNECTED) {
        startWifiPortal();
    }
#endif
#if FORWARD_VIA_MQTT
    mqttClient.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
#endif
#if FORWARD_VIA_HTTP
    Serial.print("HTTP forwarding to: "); Serial.println(cfgServerUrl);
#endif
#if FORWARD_VIA_MQTT
    Serial.print("MQTT forwarding to: "); Serial.print(MQTT_BROKER_HOST);
    Serial.print(" topic "); Serial.println(MQTT_TOPIC);
#endif

    Serial.println();
    Serial.println("Wiring (no GPS on this node - fixed location above):");
    Serial.printf("SX1278 -> 3V3/GND, SCK%d MISO%d MOSI%d NSS%d RST%d DIO0 %d\n",
                  LORA_SCK_PIN, LORA_MISO_PIN, LORA_MOSI_PIN,
                  LORA_NSS_PIN, LORA_RST_PIN, LORA_DIO0_PIN);
    Serial.println("Interactive testing: Type 't' in Serial for test Telemetry, 's' for test SOS.");
}

void processSerialCommand(const String& cmd) {
    if (cmd.startsWith("SET_WIFI:")) {
        JsonDocument doc;
        DeserializationError err = deserializeJson(doc, cmd.substring(9));
        if (err) {
            Serial.println("WIFI_UPDATED:ERR invalid_json");
            return;
        }
        const char* ssid = doc["ssid"] | "";
        const char* pass = doc["password"] | "";
        const char* url = doc["serverUrl"] | "";
        uint64_t ver = doc["version"] | (cfgVersion + 1);
        if (strlen(ssid) == 0) {
            Serial.println("WIFI_UPDATED:ERR missing_ssid");
            return;
        }
        String nextUrl = strlen(url) > 0 ? String(url) : cfgServerUrl;
        applyGatewayConfig(String(ssid), String(pass), nextUrl, ver);
        Serial.println("WIFI_UPDATED:OK");
    }
}

void triggerTestPacket(char ch) {
    // Test packets share one fake nodeId, so each injection gets a fresh
    // seq - otherwise the duplicate filter would drop repeated 't'/'s'.
    static uint32_t testSeq = 900;
    if (ch == 't' || ch == 'T') {
        Serial.println("[TEST] Generating simulated Telemetry to test HTTP / Dashboard...");
        MeshPacket testPkt;
        testPkt.magic = ZA_MAGIC;
        testPkt.msgType = ZA_MSG_TELEMETRY;
        testPkt.nodeId = 0xAA11BB22;
        testPkt.seq = ++testSeq;
        testPkt.lat_e6 = (int32_t)(GATEWAY_LAT * 1e6);
        testPkt.lng_e6 = (int32_t)(GATEWAY_LNG * 1e6);
        testPkt.sats = 6;
        testPkt.gpsFix = 1;
        testPkt.bleVictims = 0;
        testPkt.nearestRssi = -127;
        memset(testPkt.victimId, 0, sizeof(testPkt.victimId));
        testPkt.victimStatus = 0;
        testPkt.hopCount = 4;
        testPkt.uptimeSec = millis() / 1000;
        testPkt.disasterType = ZA_DISASTER_UNKNOWN;
        testPkt.relayerId = ZA_RELAYER_NONE;
        processPacket((const uint8_t*)&testPkt, sizeof(MeshPacket), -65, 8.5);
    } else if (ch == 's' || ch == 'S') {
        Serial.println("[TEST] Generating simulated SOS to test HTTP / Dashboard...");
        MeshPacket testPkt;
        testPkt.magic = ZA_MAGIC;
        testPkt.msgType = ZA_MSG_SOS;
        testPkt.nodeId = 0xAA11BB22;
        testPkt.seq = ++testSeq;
        testPkt.lat_e6 = (int32_t)(GATEWAY_LAT * 1e6);
        testPkt.lng_e6 = (int32_t)(GATEWAY_LNG * 1e6);
        testPkt.sats = 6;
        testPkt.gpsFix = 1;
        testPkt.bleVictims = 1;
        testPkt.nearestRssi = -55;
        strncpy(testPkt.victimId, "VIC-01", 8);
        testPkt.victimStatus = 0;
        testPkt.hopCount = 4;
        testPkt.uptimeSec = millis() / 1000;
        testPkt.disasterType = ZA_DISASTER_FLOOD;
        testPkt.relayerId = ZA_RELAYER_NONE;
        processPacket((const uint8_t*)&testPkt, sizeof(MeshPacket), -55, 9.0);
    }
}

void loop() {
#if FORWARD_VIA_HTTP || FORWARD_VIA_MQTT
    // Hold BOOT button (GPIO 0) for 2 seconds to open Wi-Fi Setup Portal
    static unsigned long bootHoldStart = 0;
    if (digitalRead(WIFI_BOOT_BTN_PIN) == LOW) {
        if (bootHoldStart == 0) bootHoldStart = millis();
        else if (millis() - bootHoldStart >= 2000 && !portalActive) {
            startWifiPortal();
        }
    } else {
        bootHoldStart = 0;
    }

    maintainWifi();
    pollGatewayConfig();
#endif
#if FORWARD_VIA_MQTT
    maintainMqtt();
#endif
    handleLoraRx();

    // Check for interactive Serial test commands and SET_WIFI provisioning lines
    while (Serial.available()) {
        char ch = (char)Serial.read();
        if (ch == '\r') continue;
        if (ch == '\n') {
            serialLineBuf.trim();
            if (serialLineBuf.length() == 1 &&
                (serialLineBuf[0] == 't' || serialLineBuf[0] == 'T' ||
                 serialLineBuf[0] == 's' || serialLineBuf[0] == 'S')) {
                triggerTestPacket(serialLineBuf[0]);
            } else if (serialLineBuf.length() > 0) {
                processSerialCommand(serialLineBuf);
            }
            serialLineBuf = "";
        } else if (serialLineBuf.length() == 0 &&
                   // Not 'S': it starts SET_WIFI:, so it must reach the buffer.
                   // A lone "S" + newline still fires the test SOS above.
                   (ch == 't' || ch == 'T' || ch == 's')) {
            triggerTestPacket(ch);
        } else if (serialLineBuf.length() < 512) {
            serialLineBuf += ch;
        }
    }

    // Periodic heartbeat on Serial so user knows gateway is healthy and listening
    static unsigned long lastHeartbeat = 0;
    unsigned long now = millis();
    if (now - lastHeartbeat >= 20000) {
        lastHeartbeat = now;
        Serial.print("[Gateway Status] Radio listening @ ");
        Serial.print(LORA_FREQ_HZ / 1E6, 1);
        Serial.print("MHz | Packets received: ");
        Serial.print(rxCount);
#if FORWARD_VIA_HTTP
        Serial.print(" | WiFi: ");
        Serial.print(WiFi.status() == WL_CONNECTED ? "Connected (" + WiFi.localIP().toString() + ")" : "Disconnected");
#endif
        Serial.println(" | Tip: Send 't' or 's' in Serial to test HTTP");
    }

    delay(10);
}
