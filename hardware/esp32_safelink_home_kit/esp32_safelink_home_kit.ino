/*
  SafeLink home kit — one ESP32, 7 parts
    DHT22 -> D4      Flame DO -> D27    SW-420 DO -> D26   Buzzer + -> D25
    Water -> D33     PIR OUT -> D14     MQ-2 AO -> D34 (MQ-2 powered from 3.3 V)
    SG-90 servo (gas shut-off): orange signal -> D18, red -> 5 V rail, brown -> GND

  Sends to SafeLink (laptop running `npm run dev`):
    gas/smoke  -> POST /api/iot/smoke    every 5 s (existing smoke pipeline: incident + map + SMS)
    the rest   -> POST /api/iot/sensors  every 2 s, and instantly when flame / vibration starts

  Before uploading, set WIFI_NAME, WIFI_PASSWORD, LAPTOP_IP and NODE_ID below.
  Libraries: "DHT sensor library" by Adafruit, "ESP32Servo" by Kevin Harrington.  Serial Monitor: 115200.

  Gas shut-off: when gas stays above GAS_LIMIT for 2 readings in a row the servo turns the
  regulator OFF and STAYS off (a real valve must never reopen by itself). It reopens only when
  the operator presses "Reopen valve" on the SafeLink IoT page AND gas is back below the limit.
*/

#include <WiFi.h>
#include <HTTPClient.h>
#include <DHT.h>
#include <ESP32Servo.h>

const char* WIFI_NAME     = "YOUR_HOTSPOT";
const char* WIFI_PASSWORD = "YOUR_PASSWORD";
const char* LAPTOP_IP     = "192.168.43.10";            // laptop IPv4 (ipconfig)
const char* NODE_ID       = "PASTE_YOUR_NODE_ID_HERE";  // from the IoT page "Watch node" box

const int DHT_PIN = 4, FLAME = 27, VIB = 26, BUZZ = 25, WATER = 33, PIR = 14, MQ2 = 34, SERVO_PIN = 18;
const int VALVE_OPEN_ANGLE = 0;     // regulator knob ON
const int VALVE_CLOSED_ANGLE = 90;  // regulator knob OFF (adjust to your regulator)
const int GAS_LIMIT = 700;      // 3.3 V MQ-2: clean air ~350
const int WATER_LIMIT = 1000;   // analog water reading that counts as a leak
const unsigned long VIB_HOLD_MS = 3000;  // a tap is short; keep "vibration" true for 3 s

DHT dht(DHT_PIN, DHT22);
Servo valve;
bool valveClosed = false;
unsigned long gasHighSince = 0;     // when gas first went above the limit (0 = it isn't)
const unsigned long GAS_CONFIRM_MS = 1500;   // must stay high this long before closing
const unsigned long MQ2_WARMUP_MS = 90000;   // MQ-2 reads high while heating up: no valve action before this

void setValve(bool closed) {
  valveClosed = closed;
  valve.write(closed ? VALVE_CLOSED_ANGLE : VALVE_OPEN_ANGLE);
  Serial.println(closed ? ">>> GAS VALVE CLOSED (leak detected)" : ">>> Gas valve reopened by operator");
}
String base;
unsigned long lastHome = 0, lastSmoke = 0, lastPrint = 0, vibUntil = 0;
bool prevFlame = false, prevVib = false;

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_NAME, WIFI_PASSWORD);
  Serial.printf("Connecting to %s", WIFI_NAME);
  unsigned long t = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t < 20000) { delay(500); Serial.print("."); }
  Serial.println(WiFi.status() == WL_CONNECTED ? "\nWi-Fi OK, ESP32 IP: " + WiFi.localIP().toString()
                                                : "\nWi-Fi FAILED (2.4 GHz? password?)");
}

String lastReply;

int post(const String& path, const String& json) {
  lastReply = "";
  if (WiFi.status() != WL_CONNECTED) { connectWifi(); return -1; }
  HTTPClient http;
  http.setTimeout(4000);
  http.begin(base + path);
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(json);
  if (code > 0) lastReply = http.getString();
  if (code <= 0) Serial.printf("Cannot reach SafeLink %s (%s): laptop IP / same hotspot / npm run dev / firewall port 3000?\n",
                               path.c_str(), http.errorToString(code).c_str());
  http.end();
  return code;
}

void setup() {
  Serial.begin(115200);
  pinMode(FLAME, INPUT); pinMode(VIB, INPUT); pinMode(PIR, INPUT);
  pinMode(BUZZ, OUTPUT); digitalWrite(BUZZ, LOW);
  analogReadResolution(12);
  dht.begin();
  valve.setPeriodHertz(50);
  valve.attach(SERVO_PIN, 500, 2400);
  setValve(false);
  base = String("http://") + LAPTOP_IP + ":3000";
  connectWifi();
  Serial.println("Sending to " + base);
}

void loop() {
  int gas = analogRead(MQ2);
  int water = analogRead(WATER);
  bool flame = digitalRead(FLAME) == LOW;
  if (digitalRead(VIB) == HIGH) vibUntil = millis() + VIB_HOLD_MS;
  bool vib = millis() < vibUntil;
  bool motion = digitalRead(PIR) == HIGH;
  bool leak = water > WATER_LIMIT;

  // Close the valve when gas stays above the limit for 1.5 s (ignores one-off spikes and MQ-2 warm-up).
  bool warmedUp = millis() > MQ2_WARMUP_MS;
  if (gas > GAS_LIMIT && warmedUp) { if (!gasHighSince) gasHighSince = millis(); }
  else gasHighSince = 0;
  bool valveJustClosed = false;
  if (!valveClosed && gasHighSince && millis() - gasHighSince >= GAS_CONFIRM_MS) { setValve(true); valveJustClosed = true; }

  digitalWrite(BUZZ, (gas > GAS_LIMIT || flame || leak || vib) ? HIGH : LOW);

  bool urgent = (flame && !prevFlame) || (vib && !prevVib) || valveJustClosed;
  prevFlame = flame; prevVib = vib;

  if (urgent || millis() - lastHome >= 2000) {
    lastHome = millis();
    float t = dht.readTemperature(), h = dht.readHumidity();
    String json = String("{\"nodeId\":\"") + NODE_ID + "\"" +
      ",\"temperature\":" + (isnan(t) ? String("null") : String(t, 1)) +
      ",\"humidity\":" + (isnan(h) ? String("null") : String(h, 0)) +
      ",\"flame\":" + (flame ? "true" : "false") +
      ",\"vibration\":" + (vib ? "true" : "false") +
      ",\"motion\":" + (motion ? "true" : "false") +
      ",\"water\":" + (leak ? "true" : "false") +
      ",\"waterValue\":" + water +
      ",\"valveClosed\":" + (valveClosed ? "true" : "false") + "}";
    int code = post("/api/iot/sensors", json);
    if (valveClosed && lastReply.indexOf("\"resetValve\":true") >= 0) {
      if (gas <= GAS_LIMIT) setValve(false);
      else Serial.println("Reopen refused: gas still above limit");
    }
    Serial.printf("sensors %d  T %.1f H %.0f | flame %d vib %d motion %d water %d\n", code, t, h, flame, vib, motion, water);
  }

  if (millis() - lastSmoke >= 5000) {
    lastSmoke = millis();
    String json = String("{\"nodeId\":\"") + NODE_ID + "\",\"smokeValue\":" + gas + ",\"threshold\":" + GAS_LIMIT + "}";
    int code = post("/api/iot/smoke", json);
    Serial.printf("smoke %d  gas %d\n", code, gas);
  }
  delay(50);
}
