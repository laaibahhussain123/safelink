/*
  SafeLink ESP32 smoke sensor  (MQ sensor on GPIO34, LED GPIO2, buzzer GPIO25)

  Before uploading, set:
    WIFI_NAME / WIFI_PASSWORD  -> a 2.4 GHz network (ESP32 cannot see 5 GHz Wi-Fi)
    SAFELINK_ENDPOINT          -> http://<your laptop IP>:3000/api/iot/smoke
                                  (laptop IP: run `ipconfig` on Windows, "IPv4 Address")
    NODE_ID                    -> a node_id that exists in the households table
  Serial Monitor: 115200 baud.
*/

#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>

const char* WIFI_NAME = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

const char* SAFELINK_ENDPOINT = "http://YOUR_LAPTOP_IP:3000/api/iot/smoke";
const char* NODE_ID = "PASTE_YOUR_NODE_ID_HERE";

const int SMOKE_PIN = 34;    // ADC1 pin: works while Wi-Fi is on
const int LED_PIN = 2;
const int BUZZER_PIN = 25;

const int SMOKE_ALERT_LEVEL = 150;        // minimum alert level
const int ALERT_MARGIN = 120;             // alert when reading rises this much above clean-air baseline
const unsigned long WARMUP_MS = 90000;   // MQ heater needs ~1.5 min to stabilise; no alerts before that
const unsigned long SEND_INTERVAL_MS = 5000;
const unsigned long WIFI_TIMEOUT_MS = 20000;

unsigned long lastSendAt = 0;
unsigned long lastPrintAt = 0;
WebServer server(80);
int smokeValue = 0;
String alertText = "Starting";

const char* wifiStatusText(wl_status_t s) {
  switch (s) {
    case WL_NO_SSID_AVAIL: return "network name not found (is it 2.4 GHz and in range?)";
    case WL_CONNECT_FAILED: return "connection failed (wrong password?)";
    case WL_CONNECTION_LOST: return "connection lost";
    case WL_DISCONNECTED: return "disconnected / still trying";
    case WL_IDLE_STATUS: return "idle";
    case WL_CONNECTED: return "connected";
    default: return "unknown";
  }
}

void listNearbyNetworks() {
  Serial.println("Scanning for Wi-Fi networks the ESP32 can see...");
  int n = WiFi.scanNetworks();
  if (n <= 0) Serial.println("  none found");
  for (int i = 0; i < n; i++) {
    Serial.printf("  %2d) %s  (signal %d dBm)%s\n", i + 1, WiFi.SSID(i).c_str(), WiFi.RSSI(i),
                  WiFi.SSID(i) == WIFI_NAME ? "  <-- yours" : "");
  }
  WiFi.scanDelete();
}

bool connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.disconnect(true);
  delay(200);
  WiFi.begin(WIFI_NAME, WIFI_PASSWORD);

  Serial.printf("Connecting to Wi-Fi \"%s\"", WIFI_NAME);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_TIMEOUT_MS) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("Wi-Fi connected. ESP32 IP: ");
    Serial.println(WiFi.localIP());
    return true;
  }

  Serial.printf("Wi-Fi NOT connected: %s\n", wifiStatusText(WiFi.status()));
  listNearbyNetworks();
  return false;
}

float smoothed = 0;          // moving average: ignores single-sample spikes
float baseline = 0;          // clean-air level learned during warm-up
int effectiveThreshold = 4095;
unsigned long lastSampleAt = 0;

int readAveraged() {
  long sum = 0;
  for (int i = 0; i < 16; i++) { sum += analogRead(SMOKE_PIN); delayMicroseconds(200); }
  return sum / 16;
}

void readSmokeSensor() {
  if (millis() - lastSampleAt < 200) return;   // sample 5x per second
  lastSampleAt = millis();

  int raw = readAveraged();
  smoothed = (smoothed == 0) ? raw : smoothed * 0.85 + raw * 0.15;   // ~1.5 s smoothing
  smokeValue = (int)smoothed;

  bool warmingUp = millis() < WARMUP_MS;
  if (warmingUp) {
    baseline = (baseline == 0) ? smoothed : baseline * 0.97 + smoothed * 0.03;
    effectiveThreshold = 4095;                      // never alert while warming up
  } else {
    effectiveThreshold = max(SMOKE_ALERT_LEVEL, (int)baseline + ALERT_MARGIN);
  }

  bool alert = !warmingUp && smokeValue >= effectiveThreshold;
  alertText = warmingUp ? "Warming up" : (alert ? "SMOKE ALERT" : "Normal");
  digitalWrite(LED_PIN, alert ? HIGH : LOW);
  digitalWrite(BUZZER_PIN, alert ? HIGH : LOW);
}

void sendSmokeReading() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi dropped - reconnecting...");
    connectWifi();
    return;
  }

  HTTPClient http;
  http.setTimeout(5000);
  http.begin(SAFELINK_ENDPOINT);
  http.addHeader("Content-Type", "application/json");

  String payload = String("{\"nodeId\":\"") + NODE_ID + "\",\"smokeValue\":" + smokeValue +
                   ",\"threshold\":" + effectiveThreshold + "}";
  int statusCode = http.POST(payload);

  Serial.printf("POST %d  sent %s\n", statusCode, payload.c_str());
  if (statusCode > 0) {
    Serial.print("SafeLink says: ");
    Serial.println(http.getString());
  } else {
    // Negative codes = could not reach the laptop at all.
    Serial.printf("Cannot reach SafeLink (%s). Check: laptop IP in SAFELINK_ENDPOINT, "
                  "same Wi-Fi, `npm run dev` running, Windows Firewall allows port 3000.\n",
                  http.errorToString(statusCode).c_str());
  }
  http.end();
}

void handleRoot() {
  readSmokeSensor();
  String page = "<!doctype html><html><head><meta name='viewport' content='width=device-width, initial-scale=1'>"
                "<meta http-equiv='refresh' content='2'><title>ESP32 Smoke Sensor</title></head>"
                "<body style='font-family:Arial;margin:24px'><h1>ESP32 Smoke Sensor</h1>";
  page += "<p>Status: <b>" + alertText + "</b></p><p style='font-size:48px'><b>" + String(smokeValue) +
          "</b></p><p>Alert level: " + String(effectiveThreshold) + "</p></body></html>";
  server.send(200, "text/html", page);
}

// SafeLink reads this (pull mode): http://<ESP32 IP>/data
void handleData() {
  readSmokeSensor();
  String json = String("{\"nodeId\":\"") + NODE_ID + "\",\"smokeValue\":" + smokeValue +
                ",\"threshold\":" + effectiveThreshold + "}";
  server.send(200, "application/json", json);
}

void setup() {
  Serial.begin(115200);
  delay(300);
  pinMode(LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  analogReadResolution(12);

  Serial.println("\nESP32 Smoke Sensor starting...");
  while (!connectWifi()) {
    Serial.println("Retrying in 5 seconds...\n");
    delay(5000);
  }

  Serial.print("Sending readings to: ");
  Serial.println(SAFELINK_ENDPOINT);
  server.on("/", handleRoot);
  server.on("/data", handleData);
  server.begin();
}

void loop() {
  readSmokeSensor();
  server.handleClient();

  if (millis() - lastPrintAt >= 1000) {
    lastPrintAt = millis();
    Serial.printf("Smoke: %d | baseline %d | alert at %d | %s\n", smokeValue, (int)baseline,
                  effectiveThreshold, alertText.c_str());
  }

  if (millis() - lastSendAt >= SEND_INTERVAL_MS) {
    lastSendAt = millis();
    sendSmokeReading();
  }
  delay(20);
}
