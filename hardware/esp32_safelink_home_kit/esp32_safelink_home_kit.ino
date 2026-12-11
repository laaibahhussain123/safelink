/*
  SafeLink home kit — one ESP32, 7 parts
    DHT22 -> D4      Flame DO -> D27    SW-420 DO -> D26   Buzzer + -> D25
    Water -> D33     PIR OUT -> D14     MQ-2 AO -> D34 (MQ-2 powered from 3.3 V)
    SG-90 servo (gas shut-off): orange signal -> D18, red -> 5 V rail, brown -> GND

  Sends to SafeLink (laptop running `npm run dev -- -H 0.0.0.0`):
    gas/smoke  -> POST /api/iot/smoke    every 5 s, and instantly when gas first goes above the limit
    the rest   -> POST /api/iot/sensors  every 2 s (this is also the heartbeat: 30 s of silence = "kit offline")

  Before uploading, set WIFI_NAME, WIFI_PASSWORD, LAPTOP_IP and NODE_ID below.

  Privacy (SHARE_MODE) — the home chooses what leaves the house:
    0 STANDALONE  nothing is sent, no Wi-Fi. Buzzer + automatic gas shut-off still work.
                  (To reopen the valve after a leak: fix the leak, then press the ESP32's EN/RST button.)
    1 ALERTS ONLY only alarm states are sent: when danger starts, plus a small "still alive" ping
                  every 15 s. No temperature, humidity, motion, water level or gas readings.
    2 FULL        everything, as before: live readings every 2 s, gas every 5 s, alert photos.
  Libraries: "DHT sensor library" by Adafruit, "ESP32Servo" by Kevin Harrington.  Serial Monitor: 115200.

  Gas shut-off: when gas stays above GAS_LIMIT for 1.5 s (after the 90 s MQ-2 warm-up) the servo turns the
  regulator OFF and STAYS off (a real valve must never reopen by itself). It reopens only when
  the operator presses "Reopen valve" on the SafeLink IoT page AND gas is back below the limit.

  Response times: the kit reports how many ms ago it first saw each danger (gasAgeMs, flameAgeMs,
  vibAgeMs) and how long the valve took to close (valveCloseMs). The dashboard turns these into
  "detected -> on map", "detected -> SMS sent" and "gas detected -> valve closed".

  Buzzer: sounds only for gas (after warm-up), flame, water leak or vibration. Every time it switches
  on, the Serial Monitor prints WHY, e.g. "BUZZER ON because: flame". If it beeps and the monitor says
  "BUZZER OFF", your buzzer module is the low-trigger type: set BUZZER_ACTIVE_LOW to true.
*/

#include <WiFi.h>
#include <HTTPClient.h>
#include <DHT.h>
#include <ESP32Servo.h>

const char* WIFI_NAME     = "YOUR_HOTSPOT";
const char* WIFI_PASSWORD = "YOUR_PASSWORD";
const char* LAPTOP_IP     = "192.168.43.10";            // laptop IPv4 (ipconfig)
const int SHARE_MODE = 2;           // 0 standalone, 1 alerts only, 2 full  (see top of file)
const char* NODE_ID       = "PASTE_YOUR_NODE_ID_HERE";  // from the IoT page "Watch node" box

const int DHT_PIN = 4, FLAME = 27, VIB = 26, BUZZ = 25, WATER = 33, PIR = 14, MQ2 = 34, SERVO_PIN = 18;
const int VALVE_OPEN_ANGLE = 0;     // regulator knob ON
const int VALVE_CLOSED_ANGLE = 90;  // regulator knob OFF (adjust to your regulator)
const int GAS_LIMIT = 700;      // 3.3 V MQ-2: clean air ~350
const int WATER_LIMIT = 1000;   // analog water reading that counts as a leak
const unsigned long VIB_HOLD_MS = 3000;  // a tap is short; keep "vibration" true for 3 s
const bool BUZZER_ACTIVE_LOW = false;    // true if your buzzer beeps when the pin is LOW
// Flame sensors also see sunlight / bright lamps. If "flame" stays on non-stop for this long it is
// treated as light, not fire, and ignored until the sensor reads clear again for 2 s.
const unsigned long FLAME_STUCK_MS = 8000;

DHT dht(DHT_PIN, DHT22);
Servo valve;
bool valveClosed = false;
unsigned long gasHighSince = 0;     // when gas first went above the limit (0 = it isn't)
const unsigned long GAS_CONFIRM_MS = 1500;   // must stay high this long before closing
const unsigned long MQ2_WARMUP_MS = 90000;   // MQ-2 reads high while heating up: no valve / buzzer / alert before this
unsigned long valveCloseMs = 0;     // last measured "gas detected -> valve fully closed"
unsigned long flameSince = 0, vibSince = 0, waterSince = 0;   // when each danger started (0 = not active)
unsigned long flameRawSince = 0, flameClearSince = 0;
bool flameBlinded = false;  // sensor is seeing ambient light, flame ignored

// Move the servo, then switch it off so it doesn't sit there buzzing, heating and draining USB power.
void moveServo(int angle) {
  valve.attach(SERVO_PIN, 500, 2400);
  valve.write(angle);
  delay(600);
  valve.detach();
}

void setValve(bool closed) {
  valveClosed = closed;
  moveServo(closed ? VALVE_CLOSED_ANGLE : VALVE_OPEN_ANGLE);
  Serial.println(closed ? ">>> GAS VALVE CLOSED (leak detected)" : ">>> Gas valve OPEN");
}

void buzzer(bool on) {
  digitalWrite(BUZZ, (on != BUZZER_ACTIVE_LOW) ? HIGH : LOW);
}

String base;
unsigned long lastHome = 0, lastSmoke = 0, vibUntil = 0;
bool prevFlame = false, prevVib = false, prevLeak = false, prevBuzz = false;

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

unsigned long ageOf(unsigned long since) { return since ? millis() - since : 0; }

void sendSmoke(int gas, bool warmedUp) {
  lastSmoke = millis();
  String json = String("{\"nodeId\":\"") + NODE_ID + "\",\"smokeValue\":" + gas + ",\"threshold\":" + GAS_LIMIT +
    ",\"gasAgeMs\":" + ageOf(gasHighSince) + ",\"warmingUp\":" + (warmedUp ? "false" : "true") + "}";
  int code = post("/api/iot/smoke", json);
  Serial.printf("smoke %d  gas %d%s\n", code, gas, warmedUp ? "" : "  (MQ-2 warming up)");
}

void setup() {
  Serial.begin(115200);
  pinMode(FLAME, INPUT); pinMode(VIB, INPUT); pinMode(PIR, INPUT);
  pinMode(BUZZ, OUTPUT); buzzer(false);
  analogReadResolution(12);
  dht.begin();
  valve.setPeriodHertz(50);
  // Self-test at power-on: the arm wiggles CLOSED -> OPEN so you can see the servo works.
  Serial.println("Servo self-test...");
  moveServo(VALVE_CLOSED_ANGLE);
  setValve(false);
  base = String("http://") + LAPTOP_IP + ":3000";
  if (SHARE_MODE == 0) {
    Serial.println("STANDALONE mode: nothing leaves this home. Buzzer and gas shut-off are active.");
  } else {
    connectWifi();
    Serial.println("Sending to " + base + (SHARE_MODE == 1 ? "  (ALERTS ONLY: no readings shared)" : ""));
  }
}

void loop() {
  int gas = analogRead(MQ2);
  int water = analogRead(WATER);
  bool flameRaw = digitalRead(FLAME) == LOW;
  if (flameRaw) {
    flameClearSince = 0;
    if (!flameRawSince) flameRawSince = millis();
    if (!flameBlinded && millis() - flameRawSince >= FLAME_STUCK_MS) {
      flameBlinded = true;
      Serial.println("Flame sensor ON non-stop: treating it as sunlight/lamp light and ignoring it (cover or turn the sensor away)");
    }
  } else {
    flameRawSince = 0;
    if (!flameClearSince) flameClearSince = millis();
    if (flameBlinded && millis() - flameClearSince >= 2000) {
      flameBlinded = false;
      Serial.println("Flame sensor clear again: flame detection back on");
    }
  }
  bool flame = flameRaw && !flameBlinded;
  if (digitalRead(VIB) == HIGH) vibUntil = millis() + VIB_HOLD_MS;
  bool vib = millis() < vibUntil;
  bool motion = digitalRead(PIR) == HIGH;
  bool leak = water > WATER_LIMIT;

  if (flame && !flameSince) flameSince = millis();
  if (!flame) flameSince = 0;
  if (vib && !vibSince) vibSince = millis();
  if (!vib) vibSince = 0;
  if (leak && !waterSince) waterSince = millis();
  if (!leak) waterSince = 0;

  // Gas counts only after the MQ-2 has warmed up (it reads high for ~90 s after power-on).
  bool warmedUp = millis() > MQ2_WARMUP_MS;
  bool gasHigh = warmedUp && gas > GAS_LIMIT;
  bool gasJustHigh = false;
  if (gasHigh) { if (!gasHighSince) { gasHighSince = millis(); gasJustHigh = true; } }
  else gasHighSince = 0;

  // Close the valve when gas stays above the limit for 1.5 s (ignores one-off spikes).
  bool valveJustClosed = false;
  if (!valveClosed && gasHighSince && millis() - gasHighSince >= GAS_CONFIRM_MS) {
    setValve(true);
    valveCloseMs = millis() - gasHighSince;   // detection -> servo finished turning
    valveJustClosed = true;
    Serial.printf(">>> valve closed %lu ms after gas was detected\n", valveCloseMs);
  }

  bool buzz = gasHigh || flame || leak || vib;
  buzzer(buzz);
  if (buzz != prevBuzz) {
    if (buzz) {
      Serial.print("BUZZER ON because:");
      if (gasHigh) Serial.printf(" gas(%d)", gas);
      if (flame) Serial.print(" flame(turn the flame sensor's blue screw if nothing is burning)");
      if (leak) Serial.printf(" water(%d)", water);
      if (vib) Serial.print(" vibration");
      Serial.println();
    } else {
      Serial.println("BUZZER OFF");
    }
    prevBuzz = buzz;
  }

  // Gas first goes high: report it right away instead of waiting for the 5 s timer.
  if (SHARE_MODE == 2 && (gasJustHigh || millis() - lastSmoke >= 5000)) sendSmoke(gas, warmedUp);
  // Alerts only: the gas level is sent only while there IS a leak (that is the alert itself).
  if (SHARE_MODE == 1 && gasHigh && (gasJustHigh || millis() - lastSmoke >= 5000)) sendSmoke(gas, warmedUp);

  bool urgent = (flame && !prevFlame) || (vib && !prevVib) || (leak && !prevLeak) || valveJustClosed;
  prevFlame = flame; prevVib = vib; prevLeak = leak;

  if (SHARE_MODE == 0) {  // standalone: everything above already ran locally; send nothing
    delay(50);
    return;
  }
  if (SHARE_MODE == 1 && (urgent || millis() - lastHome >= 15000)) {
    lastHome = millis();
    String json = String("{\"nodeId\":\"") + NODE_ID + "\",\"share\":\"alerts\"" +
      ",\"flame\":" + (flame ? "true" : "false") +
      ",\"vibration\":" + (vib ? "true" : "false") +
      ",\"water\":" + (leak ? "true" : "false") +
      ",\"valveClosed\":" + (valveClosed ? "true" : "false") +
      ",\"flameAgeMs\":" + ageOf(flameSince) +
      ",\"vibAgeMs\":" + ageOf(vibSince) +
      ",\"waterAgeMs\":" + ageOf(waterSince) +
      ",\"gasAgeMs\":" + ageOf(gasHighSince) +
      ",\"valveCloseMs\":" + valveCloseMs + "}";
    int code = post("/api/iot/sensors", json);
    if (valveClosed && lastReply.indexOf("\"resetValve\":true") >= 0) {
      if (gas <= GAS_LIMIT) setValve(false);
      else Serial.println("Reopen refused: gas still above limit");
    }
    Serial.printf("alerts-only ping %d | flame %d vib %d water %d valve %s\n",
                  code, flame, vib, leak, valveClosed ? "CLOSED" : "open");
  }
  if (SHARE_MODE == 2 && (urgent || millis() - lastHome >= 2000)) {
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
      ",\"valveClosed\":" + (valveClosed ? "true" : "false") +
      ",\"flameAgeMs\":" + ageOf(flameSince) +
      ",\"vibAgeMs\":" + ageOf(vibSince) +
      ",\"waterAgeMs\":" + ageOf(waterSince) +
      ",\"gasAgeMs\":" + ageOf(gasHighSince) +
      ",\"valveCloseMs\":" + valveCloseMs + "}";
    int code = post("/api/iot/sensors", json);
    if (valveClosed && lastReply.indexOf("\"resetValve\":true") >= 0) {
      if (gas <= GAS_LIMIT) setValve(false);
      else Serial.println("Reopen refused: gas still above limit");
    }
    Serial.printf("sensors %d  T %.1f H %.0f | gas %d flame %d%s vib %d motion %d water %d | buzzer %s\n",
                  code, t, h, gas, flame, flameBlinded ? "(light, ignored)" : "", vib, motion, water, buzz ? "ON" : "off");
  }
  delay(50);
}
