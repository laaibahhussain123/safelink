/*
  SafeLink ESP32-CAM (AI Thinker) on the MB USB board
    http://<camera IP>/capture     one JPEG photo   (SafeLink grabs this when an alert fires)
    http://<camera IP>:81/stream   live video       (shown on the SafeLink IoT page)

  Board: AI Thinker ESP32-CAM.  Serial Monitor 115200, press RST to see the IP.
  Put that IP in SafeLink .env.local as CAMERA_URL and NEXT_PUBLIC_CAMERA_URL (http://192.168.x.x).
*/

#include "esp_camera.h"
#include <WiFi.h>
#include "esp_http_server.h"

const char* WIFI_NAME     = "YOUR_HOTSPOT";
const char* WIFI_PASSWORD = "YOUR_PASSWORD";

#define BOUNDARY "123456789000000000000987654321"
static const char* STREAM_TYPE = "multipart/x-mixed-replace;boundary=" BOUNDARY;
static const char* SEP = "\r\n--" BOUNDARY "\r\n";
static const char* PART = "Content-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n";

static void cors(httpd_req_t* req) { httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*"); }

esp_err_t captureHandler(httpd_req_t* req) {
  camera_fb_t* fb = esp_camera_fb_get();
  if (fb) { esp_camera_fb_return(fb); fb = esp_camera_fb_get(); }  // drop the stale frame, take a fresh one
  if (!fb) { httpd_resp_send_500(req); return ESP_FAIL; }
  httpd_resp_set_type(req, "image/jpeg");
  cors(req);
  esp_err_t res = httpd_resp_send(req, (const char*)fb->buf, fb->len);
  esp_camera_fb_return(fb);
  Serial.println("Photo sent");
  return res;
}

esp_err_t streamHandler(httpd_req_t* req) {
  httpd_resp_set_type(req, STREAM_TYPE);
  cors(req);
  char part[64];
  esp_err_t res = ESP_OK;
  while (res == ESP_OK) {
    camera_fb_t* fb = esp_camera_fb_get();
    if (!fb) return ESP_FAIL;
    size_t n = snprintf(part, sizeof part, PART, fb->len);
    res = httpd_resp_send_chunk(req, SEP, strlen(SEP));
    if (res == ESP_OK) res = httpd_resp_send_chunk(req, part, n);
    if (res == ESP_OK) res = httpd_resp_send_chunk(req, (const char*)fb->buf, fb->len);
    esp_camera_fb_return(fb);
  }
  return res;
}

void startServers() {
  httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
  httpd_handle_t photo = NULL, video = NULL;

  httpd_uri_t cap = {};
  cap.uri = "/capture"; cap.method = HTTP_GET; cap.handler = captureHandler;
  httpd_uri_t root = cap; root.uri = "/";
  if (httpd_start(&photo, &cfg) == ESP_OK) {
    httpd_register_uri_handler(photo, &cap);
    httpd_register_uri_handler(photo, &root);
  }

  cfg.server_port = 81;            // video on its own server so photos still work while streaming
  cfg.ctrl_port += 1;
  httpd_uri_t st = {};
  st.uri = "/stream"; st.method = HTTP_GET; st.handler = streamHandler;
  if (httpd_start(&video, &cfg) == ESP_OK) httpd_register_uri_handler(video, &st);
}

void setup() {
  Serial.begin(115200);
  camera_config_t c = {};
  c.ledc_channel = LEDC_CHANNEL_0; c.ledc_timer = LEDC_TIMER_0;
  c.pin_d0 = 5;  c.pin_d1 = 18; c.pin_d2 = 19; c.pin_d3 = 21;
  c.pin_d4 = 36; c.pin_d5 = 39; c.pin_d6 = 34; c.pin_d7 = 35;
  c.pin_xclk = 0; c.pin_pclk = 22; c.pin_vsync = 25; c.pin_href = 23;
  c.pin_sccb_sda = 26; c.pin_sccb_scl = 27;
  c.pin_pwdn = 32; c.pin_reset = -1;
  c.xclk_freq_hz = 20000000;
  c.pixel_format = PIXFORMAT_JPEG;
  c.grab_mode = CAMERA_GRAB_LATEST;
  // QVGA = less lag. Change to FRAMESIZE_VGA for a sharper picture.
  c.frame_size = FRAMESIZE_QVGA; c.jpeg_quality = 15;
  c.fb_count = psramFound() ? 2 : 1;
  c.fb_location = psramFound() ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  if (esp_camera_init(&c) != ESP_OK) { Serial.println("Camera init failed: reseat the ribbon"); return; }

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_NAME, WIFI_PASSWORD);
  Serial.print("Wi-Fi connecting");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }

  startServers();
  String ip = WiFi.localIP().toString();
  Serial.println("\nCamera Ready!");
  Serial.println("  Photo:  http://" + ip + "/capture");
  Serial.println("  Video:  http://" + ip + ":81/stream");
  Serial.println("  .env.local ->  CAMERA_URL=http://" + ip + "   NEXT_PUBLIC_CAMERA_URL=http://" + ip);
}

void loop() { delay(10000); }
