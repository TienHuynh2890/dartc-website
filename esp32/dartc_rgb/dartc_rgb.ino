/*
 * dartc_rgb — ESP32-C6 firmware for dartc-website.
 *
 * - Điều khiển LED RGB onboard (RGB_BUILTIN / GPIO 8 trên DevKitC-1).
 * - Gửi tín hiệu/heartbeat lên máy tính qua Serial (USB CDC, JSON lines).
 * - Nhận lệnh JSON từ Serial: {"cmd":"led","r":..,"g":..,"b":..} / {"cmd":"off"} / {"cmd":"ping"}.
 *
 * Board: ESP32C6 Dev Module (CDCOnBoot=cdc)
 */

#include <Arduino.h>

#ifndef RGB_BRIGHTNESS
#define RGB_BRIGHTNESS 64
#endif

// ESP32-C6-DevKitC-1 onboard WS2812 is usually GPIO 8.
#ifndef LED_PIN
#ifdef RGB_BUILTIN
#define LED_PIN RGB_BUILTIN
#else
#define LED_PIN 8
#endif
#endif

// BOOT button on most ESP32-C6 devkits
#ifndef BOOT_PIN
#define BOOT_PIN 9
#endif

static uint8_t ledR = 0, ledG = 0, ledB = 0;
static unsigned long lastHeartbeat = 0;
static unsigned long bootPressedAt = 0;
static bool bootWasPressed = false;
static String rxBuf;

static void emit(const String &json) {
  Serial.println(json);
  Serial.flush();
}

static void setLed(uint8_t r, uint8_t g, uint8_t b) {
  ledR = r; ledG = g; ledB = b;
  // rgbLedWrite uses 0-255. Scale by brightness for comfort.
  uint16_t scale = RGB_BRIGHTNESS;
  rgbLedWrite(LED_PIN, (r * scale) / 255, (g * scale) / 255, (b * scale) / 255);
}

static void emitStatus(const char *reason) {
  String s = "{";
  s += "\"type\":\"status\"";
  s += ",\"reason\":\""; s += reason; s += "\"";
  s += ",\"uptime_ms\":"; s += String((unsigned long)millis());
  s += ",\"r\":"; s += String(ledR);
  s += ",\"g\":"; s += String(ledG);
  s += ",\"b\":"; s += String(ledB);
  s += ",\"boot\":"; s += digitalRead(BOOT_PIN) == LOW ? "1" : "0";
  s += "}";
  emit(s);
}

static int jsonInt(const String &obj, const char *key, int defVal) {
  String pat = String("\"") + key + "\":";
  int i = obj.indexOf(pat);
  if (i < 0) return defVal;
  i += pat.length();
  while (i < (int)obj.length() && (obj[i] == ' ' || obj[i] == '\t')) i++;
  bool neg = false;
  if (i < (int)obj.length() && obj[i] == '-') { neg = true; i++; }
  if (i >= (int)obj.length() || !isDigit(obj[i])) return defVal;
  long val = 0;
  while (i < (int)obj.length() && isDigit(obj[i])) { val = val * 10 + (obj[i] - '0'); i++; }
  return (int)(neg ? -val : val);
}

static String jsonStr(const String &obj, const char *key) {
  String pat = String("\"") + key + "\":\"";
  int i = obj.indexOf(pat);
  if (i < 0) return "";
  i += pat.length();
  int j = obj.indexOf('"', i);
  if (j < 0) return "";
  return obj.substring(i, j);
}

static bool parseHexColor(const String &hex, uint8_t &r, uint8_t &g, uint8_t &b) {
  String h = hex;
  if (h.startsWith("#")) h = h.substring(1);
  if (h.length() != 6) return false;
  char buf[7];
  h.toCharArray(buf, sizeof(buf));
  char *end = nullptr;
  long val = strtol(buf, &end, 16);
  if (!end || *end != '\0') return false;
  r = (val >> 16) & 0xFF;
  g = (val >> 8) & 0xFF;
  b = val & 0xFF;
  return true;
}

static void handleLine(String line) {
  line.trim();
  if (line.length() == 0) return;

  String cmd = jsonStr(line, "cmd");
  if (cmd == "led") {
    String hex = jsonStr(line, "hex");
    uint8_t r = ledR, g = ledG, b = ledB;
    if (hex.length() > 0) {
      parseHexColor(hex, r, g, b);
    } else {
      r = constrain(jsonInt(line, "r", ledR), 0, 255);
      g = constrain(jsonInt(line, "g", ledG), 0, 255);
      b = constrain(jsonInt(line, "b", ledB), 0, 255);
    }
    setLed(r, g, b);
    emitStatus("led");
    return;
  }

  if (cmd == "off") {
    setLed(0, 0, 0);
    emitStatus("off");
    return;
  }

  if (cmd == "ping") {
    emitStatus("pong");
    return;
  }

  emit("{\"type\":\"error\",\"message\":\"unknown_cmd\"}");
}

void setup() {
  Serial.begin(115200);
  // USB CDC can take a moment; don't block forever.
  unsigned long start = millis();
  while (!Serial && (millis() - start) < 3000) {
    delay(10);
  }

  pinMode(BOOT_PIN, INPUT_PULLUP);
  setLed(0, 0, 0);

  String hello = "{";
  hello += "\"type\":\"hello\"";
  hello += ",\"board\":\"esp32c6\"";
  hello += ",\"firmware\":\"dartc-rgb\"";
  hello += ",\"version\":1";
  hello += ",\"led_pin\":"; hello += String(LED_PIN);
  hello += "}";
  emit(hello);
  emitStatus("boot");
}

void loop() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (rxBuf.length() > 0) {
        String line = rxBuf;
        rxBuf = "";
        handleLine(line);
      }
    } else {
      if (rxBuf.length() < 512) rxBuf += c;
    }
  }

  // BOOT button signal (active low)
  bool pressed = digitalRead(BOOT_PIN) == LOW;
  unsigned long now = millis();
  if (pressed && !bootWasPressed) {
    bootPressedAt = now;
    bootWasPressed = true;
  } else if (!pressed && bootWasPressed) {
    bootWasPressed = false;
    unsigned long dur = now - bootPressedAt;
    String ev = "{";
    ev += "\"type\":\"signal\"";
    ev += ",\"name\":\"boot_button\"";
    ev += ",\"action\":\"release\"";
    ev += ",\"duration_ms\":"; ev += String(dur);
    ev += ",\"uptime_ms\":"; ev += String(now);
    ev += "}";
    emit(ev);
  }

  if (now - lastHeartbeat >= 5000) {
    lastHeartbeat = now;
    emitStatus("heartbeat");
  }
}
