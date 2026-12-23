// Rowan BLE Bridge
//
// Listens for Bluetooth LE advertisements (passively — it never connects to anything) and
// relays them to Rowan Hub over Wi-Fi, so Bluetooth sensors can live anywhere the bridge
// can hear them. Rowan Hub connects to the bridge (TCP port 8077) and receives one JSON
// line per advertisement:
//
//   {"mac":"C5:85:C5:46:62:67","rssi":-71,"adv":"020106…"}      raw advertising payload, hex
//   {"hello":"Rowan BLE Bridge","name":"Landing","version":"1.0.0"}   on connect, then every 15 s
//
// Scanning is active: each advert is relayed as soon as it's heard, and again with the
// device's scan response appended when one arrives (some sensors only put their battery
// level there). Relaying both means a lost scan response never costs a reading.
//
// Firmware updates: POST the .bin to http://<bridge>/update (user "admin", the bridge
// password). The hub side opens the connection, so it works across an IoT firewall.
//
// First boot (or no Wi-Fi saved): it opens a "Rowan-BLE-XXXX" Wi-Fi network with a setup
// page at http://192.168.4.1. Hold BOOT for 5 seconds to forget Wi-Fi and run setup again.

#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <Update.h>
#include <NimBLEDevice.h>
#include <esp_coexist.h>
#include <esp_wifi.h>

#define FW_VERSION "1.2.3"

static const uint16_t STREAM_PORT = 8077;
static const uint8_t  MAX_CLIENTS = 4;
static const int      BOOT_BUTTON = 0;
static const uint32_t RESEND_MS = 10000;          // repeat an unchanged advert at most this often
static const uint32_t HELLO_MS = 15000;           // heartbeat so the hub can spot a dead link
static const uint32_t WIFI_CONNECT_TIMEOUT_MS = 30000;
static const uint32_t SETUP_RETRY_MS = 5 * 60 * 1000; // saved Wi-Fi failed: offer setup, then retry
static const size_t   SEEN_SLOTS = 96;

// ── Settings ──────────────────────────────────────────────────────────────────

Preferences prefs;
String cfgSsid, cfgPass, cfgName, cfgOtaPass;
// Scan timing (ms). Wi-Fi and Bluetooth share one radio: the bigger the window's share of the
// interval, the more adverts are heard and the less airtime Wi-Fi gets. 90/100 lost ~57% of pings,
// but most of that turned out to be Wi-Fi power save (now off). At 120/320 a −90 dBm sensor is heard
// ~6×/min with battery; 30/320 (ESPHome's default) heard it ~1×/min — too close to the hub's 2-min offline limit.
uint16_t cfgScanInterval, cfgScanWindow;
bool cfgScanActive;

void loadSettings() {
  prefs.begin("bridge", true);
  cfgSsid = prefs.getString("ssid", "");
  cfgPass = prefs.getString("pass", "");
  cfgName = prefs.getString("name", "Rowan BLE Bridge");
  cfgOtaPass = prefs.getString("ota", "");
  cfgScanInterval = prefs.getUShort("scanInt", 320);
  cfgScanWindow = prefs.getUShort("scanWin", 120);
  cfgScanActive = prefs.getBool("scanAct", true);
  prefs.end();
}

void saveSettings(const String& ssid, const String& pass, const String& name, const String& ota) {
  prefs.begin("bridge", false);
  prefs.putString("ssid", ssid);
  prefs.putString("pass", pass);
  prefs.putString("name", name);
  if (ota.length()) prefs.putString("ota", ota); // blank keeps the old password
  prefs.end();
}

void forgetWifi() {
  prefs.begin("bridge", false);
  prefs.remove("ssid");
  prefs.remove("pass");
  prefs.end();
}

// ── BLE → queue (NimBLE host task) ────────────────────────────────────────────

struct Advert {
  uint8_t mac[6];
  int8_t  rssi;
  uint8_t full;     // 1 = advert + scan response
  uint8_t len;
  uint8_t data[62]; // legacy advert (31) + scan response (31)
};

QueueHandle_t advertQueue;
uint32_t advertsHeard = 0, advertsDropped = 0; // status page only — an occasional torn count is harmless

void queueAdvert(const NimBLEAdvertisedDevice* dev, uint8_t full) {
  Advert a;
  const uint8_t* addr = dev->getAddress().getVal(); // little-endian
  for (int i = 0; i < 6; i++) a.mac[i] = addr[5 - i];
  a.rssi = dev->getRSSI();
  a.full = full;
  const std::vector<uint8_t>& p = dev->getPayload();
  a.len = p.size() > sizeof(a.data) ? sizeof(a.data) : p.size();
  memcpy(a.data, p.data(), a.len);
  if (xQueueSend(advertQueue, &a, 0) != pdTRUE) advertsDropped++;
}

class ScanCallbacks : public NimBLEScanCallbacks {
  // Every advert, straight away. NimBLE keeps restarting its scan-response wait while a
  // device keeps advertising, so a sensor whose responses get lost would otherwise go quiet.
  void onDiscovered(const NimBLEAdvertisedDevice* dev) override {
    advertsHeard++;
    queueAdvert(dev, 0);
  }

  // Scannable devices again, once their scan response is in (or it timed out)
  void onResult(const NimBLEAdvertisedDevice* dev) override {
    if (dev->isScannable()) queueAdvert(dev, 1);
  }

  void onScanEnd(const NimBLEScanResults&, int) override {
    NimBLEDevice::getScan()->start(0, false, true); // scan forever
  }
} scanCallbacks;

void startBle() {
  NimBLEDevice::init("");
  // Wi-Fi first when they clash — a missed advert is repeated in a second; a missed beacon
  // in power save loses everything queued for the bridge
  esp_coex_preference_set(ESP_COEX_PREFER_WIFI);
  NimBLEScan* scan = NimBLEDevice::getScan();
  scan->setScanCallbacks(&scanCallbacks, true); // true = report every advert, not just new devices
  scan->setActiveScan(cfgScanActive);           // active: ask for scan responses (battery levels live there)
  scan->setInterval(cfgScanInterval);
  scan->setWindow(cfgScanWindow);
  scan->setMaxResults(0);                       // don't keep results — we stream them
  scan->start(0, false, true);
}

// ── Recently heard devices: dedupe, and the status page ──────────────────────

struct Seen {
  uint8_t  mac[6];
  uint32_t hash[2];                // [0] advert alone, [1] advert + scan response
  uint32_t lastHeard, lastSent[2];
  int8_t   rssi;
  char     name[21];
};
Seen seen[SEEN_SLOTS];
size_t seenCount = 0;

uint32_t fnv1a(const uint8_t* d, size_t n) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < n; i++) { h ^= d[i]; h *= 16777619u; }
  return h;
}

// Local name from the advert's AD structures (0x09 complete, 0x08 shortened)
void advName(const Advert& a, char* out, size_t outLen) {
  out[0] = 0;
  for (size_t i = 0; i + 1 < a.len;) {
    uint8_t l = a.data[i];
    if (l == 0 || i + 1 + l > a.len) break;
    uint8_t type = a.data[i + 1];
    if (type == 0x09 || type == 0x08) {
      size_t n = min((size_t)(l - 1), outLen - 1);
      memcpy(out, &a.data[i + 2], n);
      out[n] = 0;
      if (type == 0x09) return;
    }
    i += l + 1;
  }
}

Seen* findOrAddSeen(const uint8_t* mac) {
  for (size_t i = 0; i < seenCount; i++)
    if (!memcmp(seen[i].mac, mac, 6)) return &seen[i];
  size_t slot = seenCount;
  if (seenCount < SEEN_SLOTS) seenCount++;
  else { // evict whoever we heard from least recently
    slot = 0;
    for (size_t i = 1; i < SEEN_SLOTS; i++) if (seen[i].lastHeard < seen[slot].lastHeard) slot = i;
  }
  memset(&seen[slot], 0, sizeof(Seen));
  memcpy(seen[slot].mac, mac, 6);
  return &seen[slot];
}

void macString(const uint8_t* mac, char* out) {
  sprintf(out, "%02X:%02X:%02X:%02X:%02X:%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

// ── Hub connections ───────────────────────────────────────────────────────────

WiFiServer streamServer(STREAM_PORT);
WiFiClient clients[MAX_CLIENTS];
uint32_t lastHello = 0;

// `line` must have room for the newline we append
void sendLine(char* line, size_t len) {
  line[len++] = '\n';
  for (auto& c : clients) {
    if (!c || !c.connected()) continue;
    // A hub that stops reading shouldn't stall the bridge — drop it, it will reconnect
    if (c.write((const uint8_t*)line, len) != len) c.stop();
  }
}

void sendHello(WiFiClient* only = nullptr) {
  char line[161];
  int n = snprintf(line, sizeof(line) - 1, "{\"hello\":\"Rowan BLE Bridge\",\"name\":\"%s\",\"version\":\"%s\",\"uptime\":%lu}",
                   cfgName.c_str(), FW_VERSION, (unsigned long)(millis() / 1000));
  if (only) { line[n++] = '\n'; only->write((const uint8_t*)line, n); }
  else sendLine(line, n);
}

void acceptClients() {
  WiFiClient incoming = streamServer.accept();
  if (!incoming) return;
  for (auto& c : clients) {
    if (!c || !c.connected()) {
      c.stop();
      c = incoming;
      c.setNoDelay(true);
      c.setTimeout(500); // ms a write may wait for a slow hub before it's dropped
      sendHello(&c);
      Serial.printf("Hub connected from %s\n", c.remoteIP().toString().c_str());
      return;
    }
  }
  incoming.stop(); // full
}

uint8_t clientCount() {
  uint8_t n = 0;
  for (auto& c : clients) if (c && c.connected()) n++;
  return n;
}

void relayAdverts() {
  Advert a;
  char line[221]; // longest: 62-byte payload as hex + fields + newline
  // Bounded so the web server and OTA still get a turn when it's busy
  for (int budget = 40; budget-- && xQueueReceive(advertQueue, &a, 0) == pdTRUE;) {
    uint32_t now = millis();
    Seen* s = findOrAddSeen(a.mac);
    uint32_t h = fnv1a(a.data, a.len);
    s->lastHeard = now;
    s->rssi = a.rssi;
    if (!s->name[0]) advName(a, s->name, sizeof(s->name));
    if (h == s->hash[a.full] && now - s->lastSent[a.full] < RESEND_MS) continue;
    s->hash[a.full] = h;
    s->lastSent[a.full] = now;

    char mac[18];
    macString(a.mac, mac);
    int n = snprintf(line, sizeof(line), "{\"mac\":\"%s\",\"rssi\":%d,\"adv\":\"", mac, a.rssi);
    for (uint8_t i = 0; i < a.len; i++) n += sprintf(line + n, "%02x", a.data[i]);
    n += sprintf(line + n, "\"}");
    sendLine(line, n);
  }
}

// ── Web pages ─────────────────────────────────────────────────────────────────

WebServer web(80);
DNSServer dns;
bool setupMode = false;
uint32_t setupStarted = 0;

String htmlEscape(const String& s) {
  String o;
  for (char ch : s) {
    if (ch == '&') o += "&amp;"; else if (ch == '<') o += "&lt;"; else if (ch == '>') o += "&gt;";
    else if (ch == '"') o += "&quot;"; else o += ch;
  }
  return o;
}

const char PAGE_HEAD[] PROGMEM = R"(<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Rowan BLE Bridge</title><style>
:root{color-scheme:light dark;--fg:#1d1d1f;--bg:#f5f5f7;--card:#fff;--muted:#6e6e73;--accent:#3a7d44}
@media(prefers-color-scheme:dark){:root{--fg:#f5f5f7;--bg:#000;--card:#1c1c1e;--muted:#98989d}}
body{font:16px -apple-system,system-ui,sans-serif;margin:0;background:var(--bg);color:var(--fg)}
main{max-width:640px;margin:0 auto;padding:16px}h1{font-size:22px}
.card{background:var(--card);border-radius:12px;padding:16px;margin:12px 0}
label{display:block;font-weight:600;margin:12px 0 4px}input,select{width:100%;box-sizing:border-box;font-size:16px;padding:10px;border-radius:8px;border:1px solid #8884}
button{margin-top:16px;width:100%;min-height:44px;font-size:16px;border:0;border-radius:10px;background:var(--accent);color:#fff}
small,.muted{color:var(--muted)}table{width:100%;border-collapse:collapse;font-size:14px}td,th{text-align:left;padding:6px 4px;border-bottom:1px solid #8882}
code{font-size:13px}</style></head><body><main><h1>Rowan BLE Bridge</h1>)";

void sendPage(const String& body) {
  web.send(200, "text/html", String(FPSTR(PAGE_HEAD)) + body + "</main></body></html>");
}

const char* signalWord(int rssi) {
  return rssi >= -65 ? "strong" : rssi >= -80 ? "good" : rssi >= -90 ? "weak" : "very weak";
}

void handleStatus() {
  String b = "<div class=card><b>" + htmlEscape(cfgName) + "</b><br><small>Firmware " FW_VERSION " · Wi-Fi " +
             htmlEscape(WiFi.SSID()) + " (" + WiFi.RSSI() + " dBm) · " + WiFi.localIP().toString() +
             " · up " + String(millis() / 60000) + " min</small><br><small>Scanning " + (cfgScanActive ? "actively" : "passively") + ", " + cfgScanWindow + " of every " + cfgScanInterval + " ms · Rowan Hub connections: " + clientCount() +
             " · adverts heard: " + advertsHeard + (advertsDropped ? " · dropped: " + String(advertsDropped) : "") +
             "</small></div><div class=card><b>Bluetooth devices heard in the last 2 minutes</b>"
             "<table><tr><th>MAC</th><th>Name</th><th>Signal</th></tr>";
  uint32_t now = millis();
  // Strongest first
  size_t order[SEEN_SLOTS], n = 0;
  for (size_t i = 0; i < seenCount; i++) if (now - seen[i].lastHeard < 120000) order[n++] = i;
  for (size_t i = 1; i < n; i++)
    for (size_t j = i; j > 0 && seen[order[j]].rssi > seen[order[j - 1]].rssi; j--) std::swap(order[j], order[j - 1]);
  for (size_t k = 0; k < n; k++) {
    Seen& s = seen[order[k]];
    char mac[18];
    macString(s.mac, mac);
    b += "<tr><td><code>" + String(mac) + "</code></td><td>" + htmlEscape(s.name) + "</td><td>" + s.rssi + " dBm <small>" +
         signalWord(s.rssi) + "</small></td></tr>";
  }
  b += "</table><small>Phones and laptops change their Bluetooth address often, so they come and go.</small></div>";
  sendPage(b);
}

void handleSetupForm() {
  int found = WiFi.scanComplete();
  String opts;
  if (found > 0) {
    for (int i = 0; i < found; i++) {
      String s = WiFi.SSID(i);
      if (!s.length() || opts.indexOf(">" + htmlEscape(s) + "<") >= 0) continue;
      opts += "<option>" + htmlEscape(s) + "</option>";
    }
  }
  sendPage(
    "<form class=card method=post action=/save>"
    "<label>Wi-Fi network</label><input name=ssid list=nets required value=\"" + htmlEscape(cfgSsid) + "\">"
    "<datalist id=nets>" + opts + "</datalist><small>2.4 GHz only. Rowan Hub must be able to reach this network.</small>"
    "<label>Wi-Fi password</label><input name=pass type=password>"
    "<label>Bridge name</label><input name=name maxlength=40 value=\"" + htmlEscape(cfgName) + "\"><small>Where it lives, e.g. Landing</small>"
    "<label>Bridge password</label><input name=ota type=password minlength=8 placeholder=\"" +
    (cfgOtaPass.length() ? "Leave blank to keep the current one" : "At least 8 characters") + "\"" + (cfgOtaPass.length() ? "" : " required") + ">"
    "<small>Needed to update this bridge's firmware over Wi-Fi (user name: admin).</small>"
    "<button>Save and connect</button></form>");
  WiFi.scanNetworks(true); // refresh the list for next time
}

void handleSave() {
  String ssid = web.arg("ssid"), pass = web.arg("pass"), name = web.arg("name"), ota = web.arg("ota");
  name.trim();
  if (!ssid.length() || (ota.length() && ota.length() < 8) || (!ota.length() && !cfgOtaPass.length())) {
    web.send(400, "text/plain", "Wi-Fi network and a bridge password of 8+ characters are required");
    return;
  }
  saveSettings(ssid, pass, name.length() ? name : String("Rowan BLE Bridge"), ota);
  sendPage("<div class=card><b>Saved.</b><p>The bridge is restarting and joining <b>" + htmlEscape(ssid) +
           "</b>. Reconnect this phone to your normal Wi-Fi. If it can't join, the setup network comes back within a couple of minutes.</p></div>");
  delay(1500);
  ESP.restart();
}

void captiveRedirect() {
  web.sendHeader("Location", "http://192.168.4.1/", true);
  web.send(302, "text/plain", "");
}

// ── Wi-Fi ─────────────────────────────────────────────────────────────────────

String setupSsid() {
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char s[20];
  sprintf(s, "Rowan-BLE-%02X%02X", mac[4], mac[5]);
  return s;
}

void startSetupMode() {
  setupMode = true;
  setupStarted = millis();
  WiFi.disconnect();
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(setupSsid().c_str());
  dns.start(53, "*", WiFi.softAPIP());
  WiFi.scanNetworks(true);
  web.on("/", HTTP_GET, handleSetupForm);
  web.on("/save", HTTP_POST, handleSave);
  web.onNotFound(captiveRedirect);
  web.begin();
  Serial.printf("Setup mode: join Wi-Fi \"%s\" and open http://192.168.4.1\n", setupSsid().c_str());
}

// Serial diagnostics: why Wi-Fi drops (beacon timeouts point at radio sharing with Bluetooth)
uint32_t wifiDrops = 0;
void onWifiEvent(arduino_event_id_t event, arduino_event_info_t info) {
  if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
    wifiDrops++;
    Serial.printf("[%lus] Wi-Fi dropped, reason %u (%s)\n", (unsigned long)(millis() / 1000), info.wifi_sta_disconnected.reason,
                  WiFi.disconnectReasonName((wifi_err_reason_t)info.wifi_sta_disconnected.reason));
  } else if (event == ARDUINO_EVENT_WIFI_STA_GOT_IP) {
    Serial.printf("[%lus] Wi-Fi up: %s (%d dBm)\n", (unsigned long)(millis() / 1000), WiFi.localIP().toString().c_str(), WiFi.RSSI());
  }
}

void logStatus() {
  static uint32_t last = 0;
  if (millis() - last < 10000) return;
  last = millis();
  Serial.printf("[%lus] wifi=%d rssi=%d drops=%u heard=%u dropped=%u hubs=%u heap=%u\n", (unsigned long)(millis() / 1000),
                WiFi.status(), WiFi.RSSI(), wifiDrops, advertsHeard, advertsDropped, clientCount(), ESP.getFreeHeap());
}

bool connectWifi() {
  WiFi.onEvent(onWifiEvent);
  WiFi.mode(WIFI_STA);
  WiFi.setHostname("rowan-ble-bridge");
  WiFi.setSleep(true); // modem sleep is required when Wi-Fi and Bluetooth share the radio
  WiFi.setAutoReconnect(true);
  WiFi.begin(cfgSsid.c_str(), cfgPass.c_str());
  Serial.printf("Joining %s", cfgSsid.c_str());
  for (uint32_t t = millis(); millis() - t < WIFI_CONNECT_TIMEOUT_MS; delay(250)) {
    if (WiFi.status() == WL_CONNECTED) {
      Serial.printf("\nConnected: %s (%d dBm)\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
      return true;
    }
    Serial.print('.');
  }
  Serial.println("\nCouldn't join Wi-Fi");
  return false;
}

// ── Firmware update over HTTP ─────────────────────────────────────────────────

bool updateAuthorised() {
  return cfgOtaPass.length() && web.authenticate("admin", cfgOtaPass.c_str());
}

void handleUpdateDone() {
  if (!updateAuthorised()) return web.requestAuthentication();
  bool ok = !Update.hasError();
  web.send(ok ? 200 : 500, "text/plain", ok ? "Updated - restarting\n" : String("Update failed: ") + Update.errorString() + "\n");
  delay(500);
  if (ok) ESP.restart();
  else NimBLEDevice::getScan()->start(0, false, true);
}

void handleUpdateUpload() {
  HTTPUpload& up = web.upload();
  if (!updateAuthorised()) return; // rejected in handleUpdateDone
  if (up.status == UPLOAD_FILE_START) {
    Serial.printf("Firmware update: %s\n", up.filename.c_str());
    NimBLEDevice::getScan()->stop(); // radio and CPU to the upload
    for (auto& c : clients) c.stop();
    Update.begin(UPDATE_SIZE_UNKNOWN);
  } else if (up.status == UPLOAD_FILE_WRITE) {
    if (Update.write(up.buf, up.currentSize) != up.currentSize) Update.printError(Serial);
  } else if (up.status == UPLOAD_FILE_END) {
    if (Update.end(true)) Serial.printf("Firmware update: %u bytes OK\n", up.totalSize);
    else Update.printError(Serial);
  } else if (up.status == UPLOAD_FILE_ABORTED) {
    Update.abort();
  }
}

// GET /scan?interval=320&window=60&active=1 (admin + bridge password) — tune scanning without
// reflashing; saved, applied straight away. Without parameters it just reports the settings.
void handleScanSettings() {
  if (!updateAuthorised()) return web.requestAuthentication();
  if (web.hasArg("interval") || web.hasArg("window") || web.hasArg("active")) {
    long iv = web.hasArg("interval") ? web.arg("interval").toInt() : cfgScanInterval;
    long wn = web.hasArg("window") ? web.arg("window").toInt() : cfgScanWindow;
    bool ac = web.hasArg("active") ? web.arg("active") != "0" : cfgScanActive;
    if (iv < 20 || iv > 10000 || wn < 10 || wn > iv) return web.send(400, "text/plain", "Need 20 <= interval <= 10000 and 10 <= window <= interval (ms)\n");
    cfgScanInterval = iv; cfgScanWindow = wn; cfgScanActive = ac;
    prefs.begin("bridge", false);
    prefs.putUShort("scanInt", iv); prefs.putUShort("scanWin", wn); prefs.putBool("scanAct", ac);
    prefs.end();
    NimBLEScan* scan = NimBLEDevice::getScan();
    scan->stop();
    scan->setActiveScan(ac); scan->setInterval(iv); scan->setWindow(wn);
    scan->start(0, false, true);
  }
  web.send(200, "application/json", String("{\"interval\":") + cfgScanInterval + ",\"window\":" + cfgScanWindow +
           ",\"active\":" + (cfgScanActive ? "true" : "false") + ",\"heard\":" + advertsHeard + ",\"dropped\":" + advertsDropped + "}\n");
}

void startServices() {
  web.on("/", HTTP_GET, handleStatus);
  web.on("/update", HTTP_POST, handleUpdateDone, handleUpdateUpload);
  web.on("/scan", HTTP_GET, handleScanSettings);
  web.onNotFound([] { web.send(404, "text/plain", "Not found"); });
  web.begin();
  streamServer.begin();
  startBle();
  // Power save loses ~75% of traffic on this kind of network (same as Tasmota's Sleep).
  // Turn it off if the Wi-Fi/Bluetooth coexistence allows it.
  esp_err_t ps = esp_wifi_set_ps(WIFI_PS_NONE);
  wifi_ps_type_t now;
  esp_wifi_get_ps(&now);
  Serial.printf("Wi-Fi power save off: %s (mode now %d)\n", esp_err_to_name(ps), (int)now);
  Serial.printf("Streaming adverts on port %u\n", STREAM_PORT);
}

// Hold BOOT for 5 s → forget Wi-Fi and restart into setup
void checkResetButton() {
  static uint32_t pressedAt = 0;
  if (digitalRead(BOOT_BUTTON) == LOW) {
    if (!pressedAt) pressedAt = millis();
    else if (millis() - pressedAt > 5000) {
      Serial.println("BOOT held — forgetting Wi-Fi");
      forgetWifi();
      delay(200);
      ESP.restart();
    }
  } else {
    pressedAt = 0;
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\nRowan BLE Bridge " FW_VERSION);
  pinMode(BOOT_BUTTON, INPUT_PULLUP);
  advertQueue = xQueueCreate(64, sizeof(Advert));
  loadSettings();

  if (cfgSsid.length() && connectWifi()) startServices();
  else startSetupMode();
}

void loop() {
  checkResetButton();
  web.handleClient();

  if (setupMode) {
    dns.processNextRequest();
    // Saved Wi-Fi was just unavailable (e.g. router rebooting) — go back and try it again
    if (cfgSsid.length() && millis() - setupStarted > SETUP_RETRY_MS && WiFi.softAPgetStationNum() == 0) ESP.restart();
    delay(2);
    return;
  }

  acceptClients();
  relayAdverts();
  logStatus();
  if (millis() - lastHello > HELLO_MS) {
    lastHello = millis();
    sendHello();
  }
  delay(1);
}
