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
// HTTP runs in its own task (httpWorker), so a slow server no longer stops
// the radio: the timeouts can allow a TLS handshake to Render. After a
// connection-level failure the worker backs off before trying again.
#ifndef HTTP_CONNECT_TIMEOUT_MS
#define HTTP_CONNECT_TIMEOUT_MS 5000
#endif
#ifndef HTTP_TIMEOUT_MS
#define HTTP_TIMEOUT_MS 8000
#endif
#ifndef HTTP_BACKOFF_MS
#define HTTP_BACKOFF_MS 10000
#endif
// Packets waiting to be posted: the latest one per pod (the backend keeps only
// the latest per pod too), held while Wi-Fi or the server is down.
#ifndef PENDING_POD_SLOTS
#define PENDING_POD_SLOTS 16
#endif
// A waiting packet older than this is dropped. Keep it <= the backend's
// TELEMETRY_MAX_AGE_MS (10 min), which rejects older ones.
#ifndef PENDING_MAX_AGE_MS
#define PENDING_MAX_AGE_MS 600000
#endif
// How often an online gateway asks the backend for Wi-Fi settings saved on
// the dashboard. Each check is one short HTTP request.
#ifndef CONFIG_SYNC_INTERVAL_MS
#define CONFIG_SYNC_INTERVAL_MS 15000
#endif
// After Save on the setup page: how long to wait for the new Wi-Fi before
// saying it failed. The hotspot stays open either way until Wi-Fi works.
#ifndef PORTAL_SAVE_WAIT_MS
#define PORTAL_SAVE_WAIT_MS 30000
#endif
// A hotspot opened with BOOT closes by itself after this long with nobody
// on it, if the gateway is online.
#ifndef PORTAL_IDLE_TIMEOUT_MS
#define PORTAL_IDLE_TIMEOUT_MS 300000
#endif
// Wi-Fi down this long (router off, wrong password) reopens the hotspot.
#ifndef PORTAL_REOPEN_AFTER_MS
#define PORTAL_REOPEN_AFTER_MS 60000
#endif
// While the hotspot is open and offline, how often to look for the saved
// Wi-Fi. Each look scans every channel and takes the hotspot off the air for
// a moment, so it is rare here and skipped while a phone is on the hotspot.
#ifndef PORTAL_STA_RETRY_MS
#define PORTAL_STA_RETRY_MS 60000
#endif
// Password of the ZamboAlert-Gateway-Setup hotspot. Set it in secrets.h.
#ifndef PORTAL_AP_PASSWORD
#define PORTAL_AP_PASSWORD "zamboalert-setup"
#define PORTAL_AP_PASSWORD_IS_DEFAULT 1
#endif
static_assert(sizeof(PORTAL_AP_PASSWORD) - 1 >= 8 && sizeof(PORTAL_AP_PASSWORD) - 1 <= 63,
              "PORTAL_AP_PASSWORD must be 8 to 63 characters (WPA2)");

String gatewayId;
unsigned long rxCount = 0;
unsigned long lastWifiAttempt = 0;
volatile unsigned long lastConfigSync = 0; // read by httpWorker, reset by loop()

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
bool portalManual = false;        // opened with BOOT: stays open while online
bool portalHandlersSet = false;   // WebServer::on() adds a handler per call
unsigned long portalStartedAt = 0;
unsigned long portalSavedAt = 0;  // 0 = Save not pressed since the portal opened
bool wifiWasConnected = false;
unsigned long wifiLostAt = 0;     // 0 = never connected since boot
// Wi-Fi was set on the gateway itself (setup page or SET_WIFI without a
// version): the next dashboard config it sees is older than that choice.
bool localWifiOverride = false;
String cfgServerUrl;
uint64_t cfgVersion = 0;
String serialLineBuf;

// Duplicate filter: the same pod packet can arrive several times via
// different relay pods. Only the first copy is printed/forwarded.
SeenFilter seenFilter;

// HTTP backoff state (set by httpWorker after a failure).
volatile bool httpBackoffActive = false;
unsigned long httpBackoffStart = 0;

// Guards everything loop() and httpWorker share: pendingPosts, pendingConfig,
// and cfgServerUrl/cfgVersion while loop() changes them.
SemaphoreHandle_t httpLock = nullptr;

struct HttpLockGuard {
    HttpLockGuard() { if (httpLock) xSemaphoreTake(httpLock, portMAX_DELAY); }
    ~HttpLockGuard() { if (httpLock) xSemaphoreGive(httpLock); }
};

// Longest telemetry JSON (buildJson) incl. its terminator; the worst case
// (every field at its longest, relayerId, victim GPS) is about 470 bytes.
#define ZA_JSON_MAX 576

// One waiting post per pod: a newer packet from the same pod replaces it.
struct PendingPost {
    bool used;
    uint32_t nodeId;
    unsigned long heardAt; // millis() when the radio received it
    char json[ZA_JSON_MAX];
};
PendingPost pendingPosts[PENDING_POD_SLOTS];

// Dashboard config fetched by httpWorker, applied by loop() (Wi-Fi and NVS
// changes stay on the loop task).
struct PendingConfig {
    bool checked;  // a 200 answer was parsed
    bool changed;  // ...and it carries a newer config
    String ssid, pass, url;
    uint64_t ver;
};
PendingConfig pendingConfig = {false, false, "", "", "", 0};

// Ends the backoff once its time is up. Checked on every HTTP use, so a quiet
// mesh (no packets) no longer leaves the config check paused for good.
bool httpBackoffOver() {
    if (httpBackoffActive && millis() - httpBackoffStart >= HTTP_BACKOFF_MS) {
        httpBackoffActive = false;
    }
    return !httpBackoffActive;
}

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
    localWifiOverride = prefs.getBool("local", false);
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
    {
        HttpLockGuard lock;
        cfgServerUrl = url;
        cfgVersion = ver;
    }
    httpBackoffActive = false;

    Serial.printf("[Config] Applied config v%llu (SSID='%s', URL='%s')\n",
                  (unsigned long long)cfgVersion, cfgWifiSsid.c_str(), cfgServerUrl.c_str());

    if (wifiChanged) {
        Serial.println("[Config] WiFi credentials changed, reconnecting...");
        WiFi.disconnect();
        delay(100);
        WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPassword.c_str());
        lastWifiAttempt = millis();
    }
}

void setLocalWifiOverride(bool on) {
    localWifiOverride = on;
    prefs.begin("zambo_gw", false);
    prefs.putBool("local", on);
    prefs.end();
}

// Records the dashboard's config version without switching Wi-Fi to it.
void adoptConfigVersion(uint64_t ver) {
    {
        HttpLockGuard lock;
        cfgVersion = ver;
    }
    prefs.begin("zambo_gw", false);
    prefs.putULong64("ver", ver);
    prefs.end();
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

String urlEncode(const String& s) {
    static const char* hex = "0123456789ABCDEF";
    String out;
    out.reserve(s.length() * 3);
    for (size_t i = 0; i < s.length(); i++) {
        uint8_t c = (uint8_t)s[i];
        if (isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            out += (char)c;
        } else {
            out += '%';
            out += hex[c >> 4];
            out += hex[c & 0x0F];
        }
    }
    return out;
}

String buildConfigUrl(const String& serverUrl, uint64_t ver) {
    int schemeIdx = serverUrl.indexOf("://");
    int pathIdx = schemeIdx >= 0 ? serverUrl.indexOf('/', schemeIdx + 3) : serverUrl.indexOf('/');
    String origin = pathIdx >= 0 ? serverUrl.substring(0, pathIdx) : serverUrl;
    char verBuf[24];
    snprintf(verBuf, sizeof(verBuf), "%llu", (unsigned long long)ver);
    // gatewayId and ssid let the dashboard show which gateway is online and on
    // which Wi-Fi; this check runs every 15 s, so it is also the heartbeat.
    return origin + "/api/gateway/config?version=" + String(verBuf) +
           "&gatewayId=" + urlEncode(gatewayId) + "&ssid=" + urlEncode(WiFi.SSID());
}

// Runs on httpWorker: asks the backend for Wi-Fi settings saved on the
// dashboard. Only reads; loop() applies the answer (applyPendingConfig).
void pollGatewayConfig() {
#if FORWARD_VIA_HTTP
    if (WiFi.status() != WL_CONNECTED || !httpBackoffOver()) return;
    unsigned long now = millis();
    if (now - lastConfigSync < CONFIG_SYNC_INTERVAL_MS) return;
    lastConfigSync = now;

    String serverUrl;
    uint64_t version;
    {
        HttpLockGuard lock;
        serverUrl = cfgServerUrl;
        version = cfgVersion;
    }
    String configUrl = buildConfigUrl(serverUrl, version);
    WiFiClientSecure secureClient;
    HTTPClient http;
    if (!beginHttpClient(http, secureClient, configUrl)) return;
    http.addHeader("X-Gateway-Key", GATEWAY_API_KEY);
    int code = http.GET();
    if (code == 200) {
        String body = http.getString();
        JsonDocument doc;
        DeserializationError err = deserializeJson(doc, body);
        if (!err) {
            HttpLockGuard lock;
            pendingConfig.checked = true;
            if (!doc["upToDate"].as<bool>()) {
                const char* ssid = doc["ssid"] | "";
                uint64_t ver = doc["version"] | 0ULL;
                if (strlen(ssid) > 0 && ver > version) {
                    pendingConfig.changed = true;
                    pendingConfig.ssid = ssid;
                    pendingConfig.pass = (const char*)(doc["password"] | "");
                    pendingConfig.url = (const char*)(doc["serverUrl"] | "");
                    pendingConfig.ver = ver;
                }
            }
        }
    }
    http.end();
#endif
}

// Runs on loop(): applies a config answer httpWorker fetched.
void applyPendingConfig() {
#if FORWARD_VIA_HTTP
    PendingConfig cfg;
    {
        HttpLockGuard lock;
        if (!pendingConfig.checked) return;
        cfg = pendingConfig;
        pendingConfig.checked = false;
        pendingConfig.changed = false;
    }
    if (cfg.changed && cfg.ver > cfgVersion) {
        if (localWifiOverride) {
            // Saved on the dashboard before Wi-Fi was set here: older
            // than what the person at the gateway just chose.
            Serial.printf("[Config] Kept Wi-Fi '%s' set on the gateway; dashboard config v%llu ('%s') is older.\n",
                          cfgWifiSsid.c_str(), (unsigned long long)cfg.ver, cfg.ssid.c_str());
            adoptConfigVersion(cfg.ver);
        } else {
            String nextUrl = cfg.url.length() > 0 ? cfg.url : cfgServerUrl;
            applyGatewayConfig(cfg.ssid, cfg.pass, nextUrl, cfg.ver);
        }
    }
    // From here on, a dashboard save is newer than the local choice.
    if (localWifiOverride) setLocalWifiOverride(false);
#endif
}

// ---------- Waiting posts (loop() adds, httpWorker sends) ----------

// Keeps this packet as its pod's waiting post, replacing an older one. When
// every slot is taken by other pods, the oldest waiting post is dropped.
void queuePendingPost(uint32_t nodeId, const char* json) {
#if FORWARD_VIA_HTTP
    HttpLockGuard lock;
    int slot = -1;
    int freeSlot = -1;
    int oldest = 0;
    for (int i = 0; i < PENDING_POD_SLOTS; i++) {
        if (pendingPosts[i].used && pendingPosts[i].nodeId == nodeId) { slot = i; break; }
        if (!pendingPosts[i].used && freeSlot < 0) freeSlot = i;
        if (pendingPosts[i].used && pendingPosts[oldest].used &&
            pendingPosts[i].heardAt < pendingPosts[oldest].heardAt) oldest = i;
    }
    if (slot < 0) slot = freeSlot;
    if (slot < 0) {
        slot = oldest;
        Serial.printf("HTTP forward: queue full, dropped waiting packet from %08X\n", pendingPosts[slot].nodeId);
    }
    pendingPosts[slot].used = true;
    pendingPosts[slot].nodeId = nodeId;
    pendingPosts[slot].heardAt = millis();
    strncpy(pendingPosts[slot].json, json, sizeof(pendingPosts[slot].json) - 1);
    pendingPosts[slot].json[sizeof(pendingPosts[slot].json) - 1] = 0;
#endif
}

int pendingPostCount() {
    HttpLockGuard lock;
    int n = 0;
    for (int i = 0; i < PENDING_POD_SLOTS; i++) if (pendingPosts[i].used) n++;
    return n;
}

// Runs on httpWorker: posts the oldest waiting packet, if any. Its body gets
// "ageMs" so the backend dates it to when the radio heard it.
void sendOnePendingPost() {
#if FORWARD_VIA_HTTP
    if (WiFi.status() != WL_CONNECTED || !httpBackoffOver()) return;

    int slot = -1;
    uint32_t nodeId = 0;
    unsigned long heardAt = 0;
    char body[ZA_JSON_MAX + 32]; // + ,"ageMs":N
    String serverUrl;
    {
        HttpLockGuard lock;
        unsigned long now = millis();
        for (int i = 0; i < PENDING_POD_SLOTS; i++) {
            if (!pendingPosts[i].used) continue;
            if (now - pendingPosts[i].heardAt > PENDING_MAX_AGE_MS) {
                Serial.printf("HTTP forward: dropped packet from %08X (waited over %d min)\n",
                              pendingPosts[i].nodeId, PENDING_MAX_AGE_MS / 60000);
                pendingPosts[i].used = false;
                continue;
            }
            if (slot < 0 || pendingPosts[i].heardAt < pendingPosts[slot].heardAt) slot = i;
        }
        if (slot < 0) return;
        nodeId = pendingPosts[slot].nodeId;
        heardAt = pendingPosts[slot].heardAt;
        // The stored JSON ends with '}': add ageMs before it.
        size_t len = strlen(pendingPosts[slot].json);
        if (len < 2) { pendingPosts[slot].used = false; return; }
        snprintf(body, sizeof(body), "%.*s,\"ageMs\":%lu}", (int)(len - 1), pendingPosts[slot].json,
                 (unsigned long)(now - heardAt));
        serverUrl = cfgServerUrl;
    }

    WiFiClientSecure secureClient;
    HTTPClient http;
    int code = -1;
    if (beginHttpClient(http, secureClient, serverUrl)) {
        http.addHeader("Content-Type", "application/json");
        http.addHeader("X-Gateway-Key", GATEWAY_API_KEY);
        code = http.POST((uint8_t*)body, strlen(body));
        http.end();
    }

    bool delivered = code >= 200 && code < 300;
    // The server refused this packet for good (bad packet, bad key): retrying
    // the same bytes cannot help.
    bool refused = code >= 400 && code < 500 && code != 408 && code != 429;
    {
        HttpLockGuard lock;
        // Only clear the slot if no newer packet from this pod replaced it.
        if ((delivered || refused) && pendingPosts[slot].used &&
            pendingPosts[slot].nodeId == nodeId && pendingPosts[slot].heardAt == heardAt) {
            pendingPosts[slot].used = false;
        }
    }
    Serial.printf("HTTP forward %08X: %s (code %d)\n", nodeId,
                  delivered ? "OK" : refused ? "REFUSED, dropped" : "FAILED, will retry", code);
    if (!delivered && !refused) {
        // Server down/unreachable/timeout or 5xx (e.g. Render waking up):
        // keep the packet and wait before the next try.
        httpBackoffActive = true;
        httpBackoffStart = millis();
        Serial.printf("HTTP forward: backing off for %d s\n", HTTP_BACKOFF_MS / 1000);
    }
#endif
}

#if FORWARD_VIA_HTTP
// All HTTP lives here, on core 0, so loop() (core 1) keeps the LoRa radio
// serviced while a request waits on the network.
void httpWorker(void*) {
    for (;;) {
        pollGatewayConfig();
        sendOnePendingPost();
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}
#endif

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

// Escapes text (a Wi-Fi name) for the setup page.
String htmlEscape(const String& s) {
    String out;
    out.reserve(s.length() + 8);
    for (size_t i = 0; i < s.length(); i++) {
        char c = s[i];
        if (c == '&') out += F("&amp;");
        else if (c == '<') out += F("&lt;");
        else if (c == '>') out += F("&gt;");
        else if (c == '"') out += F("&quot;");
        else if (c == '\'') out += F("&#39;");
        else out += c;
    }
    return out;
}

bool portalSaveFailed = false;    // the last Save did not reach Wi-Fi in time

void stopWifiPortal() {
    if (!portalActive) return;
    portalServer.stop();
    dnsServer.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    portalActive = false;
    portalManual = false;
    portalSavedAt = 0;
    portalSaveFailed = false;
    Serial.println("[Portal] Wi-Fi Setup Portal stopped.");
}

void sendPortalPage() {
    String html = F(
        "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
        "<title>ZamboAlert Gateway Wi-Fi Setup</title>"
        "<style>body{font-family:sans-serif;max-width:420px;margin:24px auto;padding:0 16px;background:#0f172a;color:#f8fafc}"
        "h2{color:#38bdf8}label{display:block;margin-top:12px;font-size:14px;color:#cbd5e1}"
        "input{width:100%;padding:10px;margin-top:4px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#fff;box-sizing:border-box}"
        "button{width:100%;margin-top:18px;padding:12px;border:0;border-radius:6px;background:#0284c7;color:#fff;font-size:16px;font-weight:bold;cursor:pointer}"
        ".info{font-size:12px;color:#94a3b8;margin-top:8px}.warn{color:#fca5a5}.ok{color:#4ade80}</style></head><body>"
        "<h2>ZamboAlert Gateway Wi-Fi</h2>"
        "<p class='info'>Gateway: ");
    html += gatewayId;
    html += F(" | Current SSID: ");
    html += htmlEscape(cfgWifiSsid);
    html += F("</p>");
    if (WiFi.status() == WL_CONNECTED) {
        html += F("<p class='info ok'>Gateway is online on this Wi-Fi.</p>");
    } else if (portalSaveFailed) {
        html += F("<p class='info warn'>Could not join '");
        html += htmlEscape(cfgWifiSsid);
        html += F("'. Check the name and password (2.4 GHz only) and try again.</p>");
    } else if (portalSavedAt != 0) {
        html += F("<p class='info'>Connecting to '");
        html += htmlEscape(cfgWifiSsid);
        html += F("'... reopen this page in a few seconds.</p>");
    }
    html += F("<form method='POST' action='/save'>"
        "<label>Wi-Fi Name (SSID, 2.4 GHz)</label><input name='ssid' required placeholder='Enter Wi-Fi name'>"
        "<label>Wi-Fi Password</label><input name='pass' type='password' placeholder='Enter Wi-Fi password'>"
        "<button type='submit'>Save & Connect</button></form></body></html>");
    portalServer.send(200, "text/html", html);
}

void handlePortalSave() {
    String ssid = portalServer.arg("ssid");
    String pass = portalServer.arg("pass");
    ssid.trim();
    if (ssid.length() == 0) {
        portalServer.send(400, "text/plain", "SSID cannot be empty.");
        return;
    }
    if (ssid.length() > 32 || pass.length() > 63) {
        portalServer.send(400, "text/plain", "Wi-Fi name is at most 32 characters, password at most 63.");
        return;
    }
    portalServer.send(200, "text/html",
        "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head>"
        "<body style='font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:24px'>"
        "<h2 style='color:#4ade80'>Saved!</h2>"
        "<p>Connecting to <b>" + htmlEscape(ssid) + "</b>...</p>"
        "<p style='color:#94a3b8;font-size:13px'>When it connects, this hotspot turns off. "
        "If it can't connect, the hotspot stays on: rejoin it and open this page to try again.</p>"
        "</body></html>");
    portalServer.client().flush();
    delay(100); // let the reply leave before the radio changes channel
    bool sameWifi = ssid == cfgWifiSsid && pass == cfgWifiPassword;
    applyGatewayConfig(ssid, pass, cfgServerUrl, cfgVersion);
    if (sameWifi && WiFi.status() != WL_CONNECTED) {
        WiFi.begin(cfgWifiSsid.c_str(), cfgWifiPassword.c_str());
        lastWifiAttempt = millis();
    }
    setLocalWifiOverride(true);
    portalSavedAt = millis();
    portalSaveFailed = false;
    Serial.printf("[Portal] Saved Wi-Fi '%s', connecting...\n", ssid.c_str());
}

// manual = opened with the BOOT button. Such a hotspot stays open while the
// gateway is online; an automatic one closes as soon as Wi-Fi works.
void startWifiPortal(bool manual) {
    if (portalActive) {
        if (manual && !portalManual) {
            portalManual = true;
            portalStartedAt = millis();
            Serial.println("[Portal] Already open; it now stays open until Save or 5 min idle.");
        }
        return;
    }
    portalManual = manual;
    portalStartedAt = millis();
    portalSavedAt = 0;
    portalSaveFailed = false;

    WiFi.mode(WIFI_AP_STA);
    if (WiFi.status() != WL_CONNECTED) {
        // Offline: the automatic reconnect scans channels nonstop, which keeps
        // the hotspot off the air. maintainWifi() retries on its own, rarely.
        WiFi.setAutoReconnect(false);
        WiFi.disconnect();
        lastWifiAttempt = millis();
    }
    WiFi.softAP(WIFI_PORTAL_AP_SSID, PORTAL_AP_PASSWORD);
    IPAddress apIp = WiFi.softAPIP();
    dnsServer.start(53, "*", apIp);

    if (!portalHandlersSet) {
        portalServer.on("/", HTTP_GET, sendPortalPage);
        portalServer.on("/save", HTTP_POST, handlePortalSave);
        portalServer.onNotFound([]() {
            portalServer.sendHeader("Location", String("http://") + WiFi.softAPIP().toString() + "/", true);
            portalServer.send(302, "text/plain", "");
        });
        portalHandlersSet = true;
    }

    portalServer.begin();
    portalActive = true;
    Serial.printf("[Portal] Started AP '%s' at http://%s (%s)\n", WIFI_PORTAL_AP_SSID,
                  apIp.toString().c_str(), manual ? "BOOT button" : "Wi-Fi offline");
#ifdef PORTAL_AP_PASSWORD_IS_DEFAULT
    Serial.println("[Portal] Using the default hotspot password - set PORTAL_AP_PASSWORD in secrets.h.");
#endif
}

void maintainWifi() {
    unsigned long now = millis();
    bool connected = WiFi.status() == WL_CONNECTED;

    if (connected && !wifiWasConnected) {
        Serial.print("WiFi connected. IP: ");
        Serial.println(WiFi.localIP());
        // Ask the dashboard for new settings right away, not a full interval later.
        lastConfigSync = now - CONFIG_SYNC_INTERVAL_MS;
    } else if (!connected && wifiWasConnected) {
        wifiLostAt = now;
    }
    wifiWasConnected = connected;

    if (portalActive) {
        dnsServer.processNextRequest();
        portalServer.handleClient();

        bool saveSettled = portalSavedAt != 0 && now - portalSavedAt >= 3000;
        if (connected && (!portalManual || saveSettled)) {
            // Offline hotspot: Wi-Fi is back. BOOT hotspot: the saved Wi-Fi worked.
            stopWifiPortal();
        } else if (connected && portalManual && portalSavedAt == 0 &&
                   WiFi.softAPgetStationNum() == 0 &&
                   now - portalStartedAt >= PORTAL_IDLE_TIMEOUT_MS) {
            Serial.println("[Portal] Nobody joined the hotspot; closing it.");
            stopWifiPortal();
        } else if (!connected && portalSavedAt != 0 && !portalSaveFailed &&
                   now - portalSavedAt >= PORTAL_SAVE_WAIT_MS) {
            portalSaveFailed = true;
            Serial.printf("[Portal] Could not join '%s'. Hotspot stays open - check the name/password.\n",
                          cfgWifiSsid.c_str());
        }
    }
    if (connected) return;

    // Offline for a while (router off, wrong password): reopen the hotspot
    // so the Wi-Fi can be changed without a restart.
    if (!portalActive && wifiLostAt != 0 && now - wifiLostAt >= PORTAL_REOPEN_AFTER_MS) {
        startWifiPortal(false);
    }

    // A reconnect attempt scans every channel and takes the hotspot off the
    // air, so while it is open (and no Save is being tried) look rarely, and
    // not at all while a phone is on it.
    unsigned long retryEvery = WIFI_RECONNECT_INTERVAL_MS;
    if (portalActive && (portalSavedAt == 0 || portalSaveFailed)) {
        if (WiFi.softAPgetStationNum() > 0) return;
        retryEvery = PORTAL_STA_RETRY_MS;
    }
    if (now - lastWifiAttempt < retryEvery) return;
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

bool hasVictimGps(const MeshPacket& pkt) {
    return pkt.victimLat_e6 != 0 || pkt.victimLng_e6 != 0;
}

// Builds the JSON body shared by both HTTP and MQTT forwarding.
// victimLat/victimLng/victimAccuracy/hdop are null unless a v3 packet carried
// them (v1/v2 packets decode with those fields 0).
void buildJson(const MeshPacket& pkt, int rssi, float snr, char* out, size_t outLen) {
    char victimId[9];
    sanitizeVictimId(pkt.victimId, victimId, sizeof(victimId));

    char victimLat[16] = "null", victimLng[16] = "null", victimAcc[8] = "null", hdop[8] = "null";
    if (hasVictimGps(pkt)) {
        snprintf(victimLat, sizeof(victimLat), "%.6f", pkt.victimLat_e6 / 1e6);
        snprintf(victimLng, sizeof(victimLng), "%.6f", pkt.victimLng_e6 / 1e6);
        if (pkt.victimAccM) snprintf(victimAcc, sizeof(victimAcc), "%u", pkt.victimAccM);
    }
    if (pkt.hdop10) snprintf(hdop, sizeof(hdop), "%.1f", pkt.hdop10 / 10.0);

    snprintf(out, outLen,
        "{\"gatewayId\":\"%s\",\"gatewayLat\":%.6f,\"gatewayLng\":%.6f,"
        "\"nodeId\":\"%08X\",\"seq\":%u,\"msgType\":%u,"
        "\"fix\":%s,\"lat\":%.6f,\"lng\":%.6f,\"sats\":%u,"
        "\"bleVictims\":%u,\"nearestRssi\":%d,\"nearestVictimId\":\"%s\",\"victimStatus\":%u,"
        "\"hopCount\":%u,\"uptime\":%u,\"loraRssi\":%d,\"loraSnr\":%.1f,\"disasterType\":%u,"
        "\"victimLat\":%s,\"victimLng\":%s,\"victimAccuracy\":%s,\"hdop\":%s}",
        gatewayId.c_str(), GATEWAY_LAT, GATEWAY_LNG,
        pkt.nodeId, pkt.seq, pkt.msgType,
        pkt.gpsFix ? "true" : "false",
        pkt.gpsFix ? pkt.lat_e6 / 1e6 : 0.0,
        pkt.gpsFix ? pkt.lng_e6 / 1e6 : 0.0,
        pkt.sats, pkt.bleVictims, pkt.nearestRssi, victimId, pkt.victimStatus,
        pkt.hopCount, pkt.uptimeSec, rssi, snr, pkt.disasterType,
        victimLat, victimLng, victimAcc, hdop);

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
        Serial.print(" (expected 37, 41 or 51), magic=0x");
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
        Serial.print(", "); Serial.print(pkt.lng_e6 / 1e6, 6);
        Serial.print("  HDOP: ");
        if (pkt.hdop10) Serial.println(pkt.hdop10 / 10.0, 1); else Serial.println("?");
    } else {
        Serial.println("Pos : no fix");
    }
    if (hasVictimGps(pkt)) {
        Serial.print("Victim GPS: "); Serial.print(pkt.victimLat_e6 / 1e6, 6);
        Serial.print(", "); Serial.print(pkt.victimLng_e6 / 1e6, 6);
        Serial.print("  accuracy: ");
        if (pkt.victimAccM == 0) Serial.println("?");
        else { if (pkt.victimAccM == 255) Serial.print(">="); Serial.print(pkt.victimAccM); Serial.println(" m"); }
    }
    Serial.print("Packet: "); Serial.print(len); Serial.println(" bytes");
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

    char json[ZA_JSON_MAX];
    buildJson(pkt, rssi, snr, json, sizeof(json));

    // Machine-readable UART forward
    Serial.print("JSON:");
    Serial.println(json);

#if FORWARD_VIA_HTTP
    // httpWorker posts it; until then it waits (Wi-Fi down, server down).
    queuePendingPost(pkt.nodeId, json);
    Serial.printf("HTTP forward: queued (%d waiting)%s\n", pendingPostCount(),
                  WiFi.status() == WL_CONNECTED ? "" : " - WiFi not connected");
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
        // Bytes/RSSI/SNR are copied out, so re-arm the radio before printing.
        // (HTTP no longer runs here: httpWorker posts in the background.)
        LoRa.receive(); // re-enable continuous reception
        processPacket(data, len, rssi, snr);
    }
}

void setup() {
    Serial.begin(115200);
    delay(1000);
    httpLock = xSemaphoreCreateMutex();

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
    if (WiFi.status() == WL_CONNECTED) {
        wifiWasConnected = true;
        lastConfigSync = millis() - CONFIG_SYNC_INTERVAL_MS; // check the dashboard now
    } else {
        startWifiPortal(false);
    }
#endif
#if FORWARD_VIA_MQTT
    mqttClient.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
#endif
#if FORWARD_VIA_HTTP
    Serial.print("HTTP forwarding to: "); Serial.println(cfgServerUrl);
    // 12 KB stack: a TLS (https) request needs far more than the 2 KB default.
    xTaskCreatePinnedToCore(httpWorker, "httpWorker", 12288, nullptr, 1, nullptr, 0);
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
        // The backend's USB push carries the dashboard's version; a line
        // typed by hand has none and counts as a choice made at the gateway.
        bool fromDashboard = doc["version"].is<uint64_t>();
        uint64_t ver = doc["version"] | (cfgVersion + 1);
        if (strlen(ssid) == 0) {
            Serial.println("WIFI_UPDATED:ERR missing_ssid");
            return;
        }
        String nextUrl = strlen(url) > 0 ? String(url) : cfgServerUrl;
        applyGatewayConfig(String(ssid), String(pass), nextUrl, ver);
        if (localWifiOverride != !fromDashboard) setLocalWifiOverride(!fromDashboard);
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
        testPkt.victimLat_e6 = 0;
        testPkt.victimLng_e6 = 0;
        testPkt.victimAccM = 0;
        testPkt.hdop10 = 12;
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
        // Phone about 50 m north of the pod, 8 m accuracy (v3 beacon GPS).
        testPkt.victimLat_e6 = (int32_t)(GATEWAY_LAT * 1e6) + 450;
        testPkt.victimLng_e6 = (int32_t)(GATEWAY_LNG * 1e6);
        testPkt.victimAccM = 8;
        testPkt.hdop10 = 12;
        processPacket((const uint8_t*)&testPkt, sizeof(MeshPacket), -55, 9.0);
    }
}

void loop() {
#if FORWARD_VIA_HTTP || FORWARD_VIA_MQTT
    // Hold BOOT button (GPIO 0) for 2 seconds to open the Wi-Fi Setup Portal.
    // Fires once per press, so holding it longer doesn't reopen it.
    static unsigned long bootHoldStart = 0;
    static bool bootHandled = false;
    if (digitalRead(WIFI_BOOT_BTN_PIN) == LOW) {
        if (bootHoldStart == 0) {
            bootHoldStart = millis();
        } else if (!bootHandled && millis() - bootHoldStart >= 2000) {
            bootHandled = true;
            startWifiPortal(true);
        }
    } else {
        bootHoldStart = 0;
        bootHandled = false;
    }

    maintainWifi();
    applyPendingConfig();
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
        Serial.print(" | Waiting to post: ");
        Serial.print(pendingPostCount());
#endif
        Serial.println(" | Tip: Send 't' or 's' in Serial to test HTTP");
    }

    delay(10);
}
