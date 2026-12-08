/*
 * dartc_wifi — ESP32-C6 firmware nối thẳng lên dartc.site qua WiFi.
 *
 * Không cần cắm USB sau khi nạp. Board tự:
 *   - Kết nối WiFi "Cao Tien"
 *   - Giữ long-poll 20 giây chờ lệnh, server trả về ngay khi có lệnh
 *   - Hai task FreeRTOS: task mạng nhận lệnh, task lệnh thi hành song song
 *   - Thực thi lệnh LED RGB / relay / pulse / ping rồi gửi ack
 *
 * Giao diện: https://dartc.site/wifi.html
 * Server API: /__dartc/wifi/…
 *
 * Board: ESP32-C6 Dev Module
 *   Tools -> USB CDC On Boot: Enabled (để xem Serial qua USB khi cần)
 *   CPU: 160MHz, Flash 4MB
 *
 * Sửa WIFI_SSID / WIFI_PASS / SERVER_URL / TOKEN bên dưới nếu cần.
 * TOKEN phải khớp DARTC_ESP_TOKEN của server (mặc định như dưới).
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>

/* ===================== CẤU HÌNH ===================== */

#define WIFI_SSID   "Cao Tien"
#define WIFI_PASS   "29092002"

// Dùng https vì Cloudflare Tunnel chuyển http -> https.
#define SERVER_URL  "https://dartc.site"
#define DEVICE_TOKEN "dartc-c6-wifi-2026"

// Chân phần cứng (đổi theo board của bạn)
// ESP32-C6 DevKitC-1: LED RGB WS2812 onboard ở GPIO8 (RGB_BUILTIN).
#define LED_BRIGHTNESS 64
#define PIN_RELAY   4      // IN của module relay
#define RELAY_ACTIVE_LOW 0 // 0 = GPIO HIGH đóng relay (driver NPN)

// Nhịp: long-poll ngắn. Server trả lệnh ngay khi có; chu kỳ ngắn để ack không bị trễ.
#define WAIT_TIMEOUT_MS 3000UL
#define HTTP_TIMEOUT    12000

/* ===================== KIỂU DỮ LIỆU ===================== */

struct HttpResult {
  int code;
  String body;
};

/* ===================== TRẠNG THÁI ===================== */

static String deviceId;
static bool relayState = false;
static bool ledState = false;

// Hai task chạy song song: task mạng nhận/gửi HTTP, task lệnh thi hành phần cứng.
// Mutex bảo vệ trạng thái dùng chung.
static SemaphoreHandle_t stateMutex = nullptr;
static SemaphoreHandle_t httpMutex = nullptr;
static QueueHandle_t cmdQueue = nullptr;

// Ack chờ gửi (cmdTask ghi, netTask gửi ở vòng wait kế tiếp).
static volatile bool ackPending = false;
static char ackCmdId[96] = {0};
static char ackMsg[160] = {0};
static bool ackOk = false;

static inline void lockState() {
  if (stateMutex) xSemaphoreTake(stateMutex, portMAX_DELAY);
}
static inline void unlockState() {
  if (stateMutex) xSemaphoreGive(stateMutex);
}
static inline void lockHttp() {
  if (httpMutex) xSemaphoreTake(httpMutex, portMAX_DELAY);
}
static inline void unlockHttp() {
  if (httpMutex) xSemaphoreGive(httpMutex);
}

/* ===================== PHẦN CỨNG ===================== */

static void applyLed() {
  lockState();
  bool on = ledState;
  unlockState();
#ifdef RGB_BUILTIN
  uint8_t v = on ? LED_BRIGHTNESS : 0;
  rgbLedWrite(RGB_BUILTIN, v, v, v);
#else
  bool level = on ? LOW : HIGH;
  digitalWrite(8, level);
#endif
}

static void applyRelay() {
  lockState();
  bool on = relayState;
  unlockState();
#if PIN_RELAY >= 0
  bool level = RELAY_ACTIVE_LOW ? !on : on;
  digitalWrite(PIN_RELAY, level ? HIGH : LOW);
#endif
}

/* ===================== JSON TỐI GIẢN ===================== */

// Tìm giá trị chuỗi của "key":"..." trong body (đủ dùng cho response nhỏ).
static String jsonStr(const String &body, const char *key) {
  String pat = String("\"") + key + "\":\"";
  int i = body.indexOf(pat);
  if (i < 0) return "";
  i += pat.length();
  int j = body.indexOf('"', i);
  if (j < 0) return "";
  return body.substring(i, j);
}

static bool jsonBool(const String &body, const char *key) {
  String pat = String("\"") + key + "\":";
  int i = body.indexOf(pat);
  if (i < 0) return false;
  i += pat.length();
  return body.substring(i, i + 4) == "true";
}

static long jsonLong(const String &body, const char *key, long defVal) {
  String pat = String("\"") + key + "\":";
  int i = body.indexOf(pat);
  if (i < 0) return defVal;
  i += pat.length();
  int j = i;
  while (j < (int)body.length() && (isDigit(body[j]) || body[j] == '-')) j++;
  if (j == i) return defVal;
  return body.substring(i, j).toInt();
}

/* ===================== HTTP ===================== */

// Gửi request (chỉ netTask dùng). Tạo client mới mỗi lần để tránh lỗi keep-alive.
static HttpResult httpCall(const String &method, const String &path, const String &payload) {
  HttpResult out = {0, ""};
  lockHttp();

  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  bool tls = String(SERVER_URL).startsWith("https://");
  if (tls) {
    secure.setInsecure();
    secure.setHandshakeTimeout(10);
    if (!http.begin(secure, SERVER_URL + path)) { unlockHttp(); return out; }
  } else {
    if (!http.begin(plain, SERVER_URL + path)) { unlockHttp(); return out; }
  }

  http.setTimeout(HTTP_TIMEOUT);
  http.setConnectTimeout(8000);
  http.addHeader("X-Dartc-Token", DEVICE_TOKEN);
  http.addHeader("Content-Type", "application/json");

  if (method == "POST") out.code = http.POST(payload);
  else out.code = http.GET();
  if (out.code > 0) out.body = http.getString();
  http.end();
  unlockHttp();
  return out;
}

// (ack được gửi kèm payload /wait để tránh mở thêm kết nối TLS song song)

/* ===================== SERIAL (tuỳ chọn) ===================== */

static void logf(const char *fmt, ...) {
  char buf[192];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  Serial.println(buf);
}

/* ===================== LỆNH ===================== */

static String stateJson() {
  lockState();
  bool relay = relayState;
  bool led = ledState;
  unlockState();

  String s = "{\"relay\":";
  s += relay ? "true" : "false";
  s += ",\"led\":";
  s += led ? "true" : "false";
  s += "}";
  return s;
}

// Thực thi một lệnh JSON đơn giản từ server.
// Trả về true nếu hợp lệ. message mô tả kết quả.
static bool runCommand(const String &body, String &message) {
  String cmd = jsonStr(body, "cmd");
  if (cmd.length() == 0) {
    message = "thiếu cmd";
    return false;
  }

  if (cmd == "ping") {
    message = "pong";
    return true;
  }

  if (cmd == "off") {
    lockState();
    relayState = false;
    ledState = false;
    unlockState();
    applyRelay();
    applyLed();
    message = "đã tắt";
    return true;
  }

  if (cmd == "led") {
    bool on = jsonBool(body, "on");
    lockState();
    ledState = on;
    unlockState();
    applyLed();
    message = on ? "LED bật" : "LED tắt";
    return true;
  }

  if (cmd == "relay") {
    bool on = jsonBool(body, "on");
    lockState();
    relayState = on;
    unlockState();
    applyRelay();
    message = on ? "relay đóng" : "relay ngắt";
    return true;
  }

  if (cmd == "pulse") {
    long ms = jsonLong(body, "ms", 500);
    if (ms < 50) ms = 50;
    if (ms > 10000) ms = 10000;
    lockState();
    relayState = true;
    unlockState();
    applyRelay();
    // Nhường CPU cho task nhận lệnh trong lúc chờ pulse.
    vTaskDelay(pdMS_TO_TICKS((uint32_t)ms));
    lockState();
    relayState = false;
    unlockState();
    applyRelay();
    message = String("pulse ") + ms + "ms";
    return true;
  }

  message = "lệnh không hỗ trợ: " + cmd;
  return false;
}

/* ===================== WIFI ===================== */

static void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  logf("Đang kết nối WiFi %s…", WIFI_SSID);

  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(250);
    Serial.print('.');
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    logf("WiFi OK, IP %s, RSSI %d dBm", WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    logf("WiFi thất bại, sẽ thử lại trong loop()");
  }
}

static void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  static uint32_t lastTry = 0;
  if (millis() - lastTry < 10000) return;
  lastTry = millis();
  logf("Mất WiFi, kết nối lại…");
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

/* ===================== LONG-POLL (task mạng) ===================== */

struct CmdMsg {
  char cmdId[96];
  char body[1024];
};

static String devicePayload() {
  String payload = "{";
  payload += "\"id\":\"" + deviceId + "\",";
  payload += "\"firmware\":\"dartc_wifi\",";
  payload += "\"version\":3,";
  payload += "\"chip\":\"" + String(ESP.getChipModel()) + "\",";
  payload += "\"ip\":\"" + WiFi.localIP().toString() + "\",";
  payload += "\"mac\":\"" + WiFi.macAddress() + "\",";
  payload += "\"rssi\":" + String(WiFi.RSSI()) + ",";
  payload += "\"heap\":" + String(ESP.getFreeHeap()) + ",";
  payload += "\"uptime\":" + String(millis() / 1000) + ",";
  payload += "\"state\":" + stateJson();
  payload += "}";
  return payload;
}

static String waitPayload(bool includeAck, const String &cid, const String &msg, bool ok) {
  String payload = "{";
  payload += "\"id\":\"" + deviceId + "\",";
  payload += "\"firmware\":\"dartc_wifi\",";
  payload += "\"version\":4,";
  payload += "\"chip\":\"" + String(ESP.getChipModel()) + "\",";
  payload += "\"ip\":\"" + WiFi.localIP().toString() + "\",";
  payload += "\"mac\":\"" + WiFi.macAddress() + "\",";
  payload += "\"rssi\":" + String(WiFi.RSSI()) + ",";
  payload += "\"heap\":" + String(ESP.getFreeHeap()) + ",";
  payload += "\"uptime\":" + String(millis() / 1000) + ",";
  payload += "\"state\":" + stateJson();
  if (includeAck) {
    payload += ",\"ack\":{\"cmdId\":\"" + cid + "\",\"ok\":" + String(ok ? "true" : "false");
    payload += ",\"message\":\"" + msg + "\",\"state\":" + stateJson() + "}";
  }
  payload += "}";
  return payload;
}

// Task 1: long-poll. Khi có ack chờ thì dùng timeout 1s để gửi ack nhanh.
static void netTask(void *) {
  String lastCmdId = "";
  for (;;) {
    ensureWifi();
    if (WiFi.status() != WL_CONNECTED) {
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    lockState();
    bool hasAck = ackPending;
    String cid = ackCmdId;
    String msg = ackMsg;
    bool aok = ackOk;
    unlockState();
    uint32_t waitSec = hasAck ? 1 : (WAIT_TIMEOUT_MS / 1000);

    String path = "/__dartc/wifi/wait?timeout=" + String(waitSec);
    HttpResult r = httpCall("POST", path, waitPayload(hasAck, cid, msg, aok));
    if (r.code != 200) {
      if (r.code != 0) logf("wait lỗi code=%d", r.code);
      vTaskDelay(pdMS_TO_TICKS(300));
      continue;
    }
    // Chỉ xoá ack sau khi server nhận thành công.
    if (hasAck) {
      lockState();
      if (ackPending && String(ackCmdId) == cid) ackPending = false;
      unlockState();
    }

    String cmdId = jsonStr(r.body, "cmdId");
    if (cmdId.length() == 0) continue;
    if (cmdId == lastCmdId) {
      // Trùng lệnh do server gửi lại: báo ack để server xoá khỏi hàng đợi.
      lockState();
      snprintf(ackCmdId, sizeof(ackCmdId), "%s", cmdId.c_str());
      snprintf(ackMsg, sizeof(ackMsg), "duplicate");
      ackOk = true;
      ackPending = true;
      unlockState();
      continue;
    }
    lastCmdId = cmdId;

    CmdMsg *m = new CmdMsg();
    if (!m) continue;
    snprintf(m->cmdId, sizeof(m->cmdId), "%s", cmdId.c_str());
    snprintf(m->body, sizeof(m->body), "%s", r.body.c_str());
    if (xQueueSend(cmdQueue, &m, 0) != pdTRUE) delete m;
  }
}

// Task 2: thi hành lệnh; ack sẽ được netTask gửi kèm ở vòng wait tiếp theo.
static void cmdTask(void *) {
  for (;;) {
    CmdMsg *m = nullptr;
    if (xQueueReceive(cmdQueue, &m, portMAX_DELAY) != pdTRUE || !m) continue;

    String body(m->body);
    String cmdId(m->cmdId);
    String message;
    bool ok = runCommand(body, message);
    logf("lệnh %s -> %s (%s)", jsonStr(body, "cmd").c_str(), ok ? "OK" : "FAIL", message.c_str());

    lockState();
    snprintf(ackCmdId, sizeof(ackCmdId), "%s", cmdId.c_str());
    snprintf(ackMsg, sizeof(ackMsg), "%s", message.c_str());
    ackOk = ok;
    ackPending = true;
    unlockState();

    delete m;
  }
}

/* ===================== SETUP / LOOP ===================== */

void setup() {
  Serial.begin(115200);
  delay(300);

  stateMutex = xSemaphoreCreateMutex();
  httpMutex = xSemaphoreCreateMutex();
  cmdQueue = xQueueCreate(8, sizeof(CmdMsg *));

#if PIN_RELAY >= 0
  pinMode(PIN_RELAY, OUTPUT);
#endif
#ifdef RGB_BUILTIN
  rgbLedWrite(RGB_BUILTIN, 0, 0, 0);
#else
  pinMode(8, OUTPUT);
#endif
  relayState = false;
  ledState = false;
  applyRelay();
  applyLed();

  String mac = WiFi.macAddress();
  mac.replace(":", "");
  deviceId = "c6-" + mac.substring(mac.length() - 6);

  logf("");
  logf("=== dartc_wifi (ESP32-C6) ===");
  logf("Thiết bị: %s", deviceId.c_str());
  logf("Server: %s", SERVER_URL);

  connectWifi();

  // Task mạng ưu tiên cao hơn để nhận lệnh ngay; task lệnh chạy nền.
  xTaskCreate(netTask, "net", 10240, nullptr, 3, nullptr);
  xTaskCreate(cmdTask, "cmd", 8192, nullptr, 2, nullptr);
}

void loop() {
  // Mọi việc nằm trong 2 task FreeRTOS.
  vTaskDelay(pdMS_TO_TICKS(1000));
}
