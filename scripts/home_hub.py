#!/usr/bin/env python3
"""
SafeLink home hub — 24/7 face recognition in Python (OpenCV), running next to SafeLink.

It watches the home camera (phone IP Webcam or ESP32-CAM) every second, even when nobody has the
SafeLink app open. Household members are recognised; when the resident has Away mode ON (from their
dashboard) and an UNKNOWN face appears, the hub sends that photo to the control room as an
"AI Suspicious Activity" alert.

Night: when Away mode is on and the room is dark, the hub turns on the phone's flashlight and night vision
(IP Webcam app), brightens frames before face detection, and reports movement it can't put a face to.

Models (downloaded automatically into hub/models the first time):
  - YuNet face detector         (OpenCV Zoo, MIT licence)
  - SFace face recognizer       (OpenCV Zoo, Apache-2.0)
  - YOLOX object detector        (Megvii YOLOX, Apache-2.0): people, knife, scissors, bat
                                  HUB_OBJECT_MODEL=m (default, YOLOX-M), l (YOLOX-L, most accurate, slower)
                                  or s (YOLOX-S from OpenCV Zoo, fastest)
Face data (128-number codes) is stored only on this machine in hub/household.json. No photos are kept.

Setup:   pip install opencv-python
Use:     python scripts/home_hub.py enroll Jaisika     # stand alone in front of the camera
         python scripts/home_hub.py list
         python scripts/home_hub.py forget Jaisika
         python scripts/home_hub.py                    # run the hub (add --show for a live window)

Reads from .env.local: CAMERA_URL, CAMERA_SNAPSHOT_PATH, CAMERA_NODE_ID, INTEGRATION_API_KEY
(optional SAFELINK_URL, default http://localhost:3000).
Live view: the hub serves the camera video WITH its boxes drawn in at http://127.0.0.1:8090/stream
          (HUB_STREAM_PORT to change; HUB_STREAM_HOST=127.0.0.1 keeps it on this computer only).
          Set NEXT_PUBLIC_HUB_STREAM_URL=http://localhost:8090/stream so the dashboard shows it.
Switches (.env.local): HUB_FACES=off disables face recognition, HUB_OBJECTS=off disables object detection.
          HUB_WEAPON_AI=owl uses OWL-ViT (Google, Apache-2.0) for weapons instead of YOLOX. It understands a knife
          held in a hand, but is slow, so it runs in the background, only while a person is in view.
          Needs: pip install torch transformers pillow. HUB_WEAPON_THRESHOLD (default 0.25) sets how sure it must be.
          HUB_WEAPON_ALWAYS=on checks for weapons even when no person is in view (uses more CPU).
"""
import base64
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

try:
    import cv2
    import numpy as np
except ImportError:
    sys.exit("OpenCV is missing. Run:  pip install opencv-python")

ROOT = Path(__file__).resolve().parent.parent
HUB = ROOT / "hub"
MODELS = HUB / "models"
FACES_FILE = HUB / "household.json"
MODEL_URLS = {
    "face_detection_yunet_2023mar.onnx": "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
    "face_recognition_sface_2021dec.onnx": "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
}
# Object models: file, download URL, whether the model expects RGB input (OpenCV Zoo) or BGR (Megvii release)
YOLO_MODELS = {
    "s": ("object_detection_yolox_2022nov.onnx", "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/object_detection_yolox/object_detection_yolox_2022nov.onnx", True),
    "m": ("yolox_m.onnx", "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_m.onnx", False),
    "l": ("yolox_l.onnx", "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_l.onnx", False),
}
MATCH = 0.363          # OpenCV's recommended cosine threshold for SFace: >= this = same person
DARK = 50              # average brightness (0-255) below which the room counts as dark
DARK_MOTION = 0.08     # share of the picture that must change to count as movement in the dark
SEND_EVERY_S = 60      # at most one alert photo per minute
CHECK_EVERY_S = 1.0    # (legacy) motion is still measured over ~1 s


def now():
    return datetime.now().strftime("%H:%M:%S")


def load_env():
    env = {}
    f = ROOT / ".env.local"
    if f.exists():
        for line in f.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    env.update({k: v for k, v in os.environ.items() if k in (
        "CAMERA_URL", "CAMERA_SNAPSHOT_PATH", "CAMERA_NODE_ID", "INTEGRATION_API_KEY", "SAFELINK_URL",
        "HUB_FACES", "HUB_OBJECTS", "HUB_OBJECT_MODEL", "HUB_WEAPON_AI", "HUB_WEAPON_THRESHOLD", "HUB_WEAPON_ALWAYS", "HUB_FPS", "HUB_STREAM_PORT", "HUB_STREAM_HOST")})
    return env


YOLO = None
ENV = load_env()
CAMERA = ENV.get("CAMERA_URL", "").rstrip("/")
SNAP_PATH = ENV.get("CAMERA_SNAPSHOT_PATH") or "/capture"
SNAP_PATH = SNAP_PATH if SNAP_PATH.startswith("/") else "/" + SNAP_PATH
NODE = ENV.get("CAMERA_NODE_ID", "")
KEY = ENV.get("INTEGRATION_API_KEY", "")
SAFELINK = (ENV.get("SAFELINK_URL") or "http://localhost:3000").rstrip("/")
FACES_ON = ENV.get("HUB_FACES", "on").lower() != "off"
OBJECTS_ON = ENV.get("HUB_OBJECTS", "on").lower() != "off"
WEAPON_AI = ENV.get("HUB_WEAPON_AI", "yolox").lower()
try:
    OWL_MIN = float(ENV.get("HUB_WEAPON_THRESHOLD", "0.25"))
except ValueError:
    OWL_MIN = 0.25
WEAPON_ALWAYS = ENV.get("HUB_WEAPON_ALWAYS", "off").lower() == "on"
OWL_SURE = max(OWL_MIN, 0.35)   # a single OWL sighting this confident is enough (shows at once)
WEAPON_HOLD_S = 4               # seconds a confirmed weapon stays on screen
try:
    LOOP_S = 1.0 / max(0.5, min(10.0, float(ENV.get("HUB_FPS", "4"))))   # faces + people this many times a second
except ValueError:
    LOOP_S = 0.25


def centre(b):
    return (b[0] + b[2] / 2, b[1] + b[3] / 2)


def nearest_person(box, people):
    """The person box closest to a point/box, or None."""
    if not people:
        return None
    cx, cy = centre(box)
    return min((p[2] for p in people), key=lambda pb: (centre(pb)[0] - cx) ** 2 + (centre(pb)[1] - cy) ** 2)
OBJECT_MODEL = ENV.get("HUB_OBJECT_MODEL", "m").lower()
OBJECT_MODEL = OBJECT_MODEL if OBJECT_MODEL in YOLO_MODELS else "m"


def ensure_models():
    MODELS.mkdir(parents=True, exist_ok=True)
    for name, url in MODEL_URLS.items():
        path = MODELS / name
        if path.exists() and path.stat().st_size > 100_000:
            continue
        print(f"Downloading {name} (first run only)…")
        urllib.request.urlretrieve(url, path)
    global YOLO
    if OBJECTS_ON and YOLO is None:
        YOLO = load_object_model()
    det = cv2.FaceDetectorYN.create(str(MODELS / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.7, 0.3, 5000)
    rec = cv2.FaceRecognizerSF.create(str(MODELS / "face_recognition_sface_2021dec.onnx"), "")
    return det, rec


def load_object_model():
    """The chosen YOLOX size; falls back to any other size already on disk if it can't be downloaded."""
    order = [OBJECT_MODEL] + [k for k in ("m", "s", "l") if k != OBJECT_MODEL]
    for i, key in enumerate(order):
        name, url, rgb = YOLO_MODELS[key]
        path = MODELS / name
        if not (path.exists() and path.stat().st_size > 1_000_000):
            if i > 0:
                continue
            try:
                print(f"Downloading {name} (first run only)…")
                urllib.request.urlretrieve(url, path)
            except Exception as e:
                print(f"Could not download {name}: {e}")
                path.unlink(missing_ok=True)
                continue
        print(f"Object detection: YOLOX-{key.upper()}")
        return YoloX(path, rgb)
    raise SystemExit("No object model available. Set HUB_OBJECTS=off or check your internet.")


def grab():
    """One photo from the camera, or None."""
    if not CAMERA:
        sys.exit("CAMERA_URL is not set in .env.local")
    try:
        with urllib.request.urlopen(f"{CAMERA}{SNAP_PATH}?t={time.time()}", timeout=4) as r:
            data = np.frombuffer(r.read(), np.uint8)
        return cv2.imdecode(data, cv2.IMREAD_COLOR)
    except Exception as error:  # camera off, wrong IP, Wi-Fi drop
        print(f"[{now()}] camera unreachable: {error}")
        return None


BGR = {"known": (91, 138, 47), "unknown": (79, 71, 220), "person": (79, 71, 220), "weapon": (237, 58, 124)}


class LiveFeed:
    """Grabs camera frames non-stop and serves them as a video with the latest AI boxes drawn in,
    like the standalone test: the boxes are on the picture itself, so they never drift from it."""

    def __init__(self):
        self.frame, self.seq, self.boxes = None, 0, []
        self.lock = threading.Lock()
        threading.Thread(target=self._grab_loop, daemon=True).start()

    def _grab_loop(self):
        while True:
            img = grab()
            if img is None:
                time.sleep(0.5)
                continue
            with self.lock:
                self.frame, self.seq = img, self.seq + 1

    def latest(self):
        with self.lock:
            return (None if self.frame is None else self.frame.copy()), self.seq

    def set_boxes(self, view):
        with self.lock:
            self.boxes = list(view)

    def render(self, img):
        with self.lock:
            boxes = list(self.boxes)
        for b in boxes:
            col = BGR.get(b["kind"], (255, 255, 255))
            x, y, w, h = int(b["x"]), int(b["y"]), int(b["w"]), int(b["h"])
            cv2.rectangle(img, (x, y), (x + w, y + h), col, 3 if b["kind"] == "weapon" else 2)
            text = f"{b['label']} {round(b['score'] * 100)}%"
            (tw, th), _ = cv2.getTextSize(text, cv2.FONT_HERSHEY_SIMPLEX, 0.55, 2)
            ty = max(th + 6, y)
            cv2.rectangle(img, (x, ty - th - 6), (x + tw + 6, ty), col, -1)
            cv2.putText(img, text, (x + 3, ty - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 2)
        return img

    def serve(self, host, port):
        feed = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if not self.path.startswith("/stream"):
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                last = -1
                try:
                    while True:
                        img, seq = feed.latest()
                        if img is None or seq == last:
                            time.sleep(0.02)
                            continue
                        last = seq
                        ok, jpg = cv2.imencode(".jpg", feed.render(img), [cv2.IMWRITE_JPEG_QUALITY, 80])
                        if not ok:
                            continue
                        self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                                         + str(len(jpg)).encode() + b"\r\n\r\n" + jpg.tobytes() + b"\r\n")
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass

        try:
            server = ThreadingHTTPServer((host, port), Handler)
        except OSError as e:
            print(f"Live view stream not started (port {port} busy?): {e}")
            return
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        print(f"Live view with boxes: http://{'localhost' if host in ('127.0.0.1', '0.0.0.0') else host}:{port}/stream")


def faces_in(img, det, rec):
    h, w = img.shape[:2]
    det.setInputSize((w, h))
    _, found = det.detect(img)
    out = []
    for row in (found if found is not None else []):
        feat = rec.feature(rec.alignCrop(img, row))
        out.append((row, feat))
    return out


def load_household():
    try:
        return json.loads(FACES_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_household(data):
    HUB.mkdir(parents=True, exist_ok=True)
    FACES_FILE.write_text(json.dumps(data), encoding="utf-8")


def identify(feat, rec, household):
    best_name, best = None, -1.0
    for name, codes in household.items():
        for code in codes:
            score = rec.match(feat, np.array(code, dtype=np.float32).reshape(1, -1), cv2.FaceRecognizerSF_FR_COSINE)
            if score > best:
                best_name, best = name, score
    return (best_name if best >= MATCH else None), best


def enroll(name, report=print, models=None):
    det, rec = models or ensure_models()
    household = load_household()
    codes = household.get(name, [])
    report(f"Adding {name}…")
    taken, tries = 0, 0
    while taken < 5 and tries < 25:
        tries += 1
        time.sleep(1.2)
        img = grab()
        if img is None:
            continue
        faces = faces_in(img, det, rec)
        if len(faces) != 1:
            report(f"Adding {name}: {'no face seen' if not faces else 'only one person should be in view'}")
            continue
        codes.append(faces[0][1].flatten().tolist())
        taken += 1
        report(f"Adding {name}: {taken}/5")
    if taken == 0:
        report(f"Could not add {name}. Try again in good light.")
        return
    household[name] = codes
    save_household(household)
    report(f"{name} added.")


def away_mode():
    try:
        with urllib.request.urlopen(f"{SAFELINK}/api/iot/camera?consent={NODE}", timeout=4) as r:
            return bool(json.loads(r.read()).get("away"))
    except Exception:
        return False


def send_alert(img, summary):
    ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    if not ok:
        return
    body = json.dumps({
        "action": "suspicious",
        "nodeId": NODE,
        "summary": summary,
        "image": "data:image/jpeg;base64," + base64.b64encode(jpg.tobytes()).decode(),
    }).encode()
    req = urllib.request.Request(f"{SAFELINK}/api/iot/camera", data=body, method="POST",
                                 headers={"Content-Type": "application/json", "x-safelink-key": KEY})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            print(f"[{now()}] → alert sent to control room: {r.read().decode()[:120]}")
    except urllib.error.HTTPError as error:
        print(f"[{now()}] → alert refused ({error.code}): {error.read().decode()[:160]}")
    except Exception as error:
        print(f"[{now()}] → could not reach SafeLink at {SAFELINK}: {error}")


COCO = ("person bicycle car motorcycle airplane bus train truck boat traffic_light fire_hydrant stop_sign "
        "parking_meter bench bird cat dog horse sheep cow elephant bear zebra giraffe backpack umbrella handbag "
        "tie suitcase frisbee skis snowboard sports_ball kite baseball_bat baseball_glove skateboard surfboard "
        "tennis_racket bottle wine_glass cup fork knife spoon bowl banana apple sandwich orange broccoli carrot "
        "hot_dog pizza donut cake chair couch potted_plant bed dining_table toilet tv laptop mouse remote keyboard "
        "cell_phone microwave oven toaster sink refrigerator book clock vase scissors teddy_bear hair_drier "
        "toothbrush").split()
WEAPON_MIN = {"knife": 0.45, "scissors": 0.55, "baseball_bat": 0.5}   # confidence each needs
WEAPON_NAME = {"knife": "Knife", "scissors": "Scissors", "baseball_bat": "Bat", "gun": "Gun"}

# OWL-ViT prompts. Decoys are there on purpose: each box takes its single best label, so a phone becomes
# "a mobile phone" instead of being forced into "a knife".
OWL_WEAPONS = {"a knife": "knife", "a gun": "gun", "a baseball bat": "baseball_bat", "a pair of scissors": "scissors"}
OWL_DECOYS = ["a mobile phone", "a remote control", "a pen", "a spoon", "a hairbrush", "a charging cable"]


class OwlWeapons:
    """OWL-ViT weapon check in a background thread, so its slowness never holds up the camera loop.
    The model runs once per frame with all labels together, on half the CPU (the rest stays for faces + YOLOX)."""

    def __init__(self):
        import torch
        from transformers import OwlViTForObjectDetection, OwlViTProcessor
        self.torch = torch
        torch.set_num_threads(max(1, (os.cpu_count() or 2) // 2))
        print("Loading OWL-ViT weapon model (first run downloads ~600 MB)…")
        self.proc = OwlViTProcessor.from_pretrained("google/owlvit-base-patch32")
        self.model = OwlViTForObjectDetection.from_pretrained("google/owlvit-base-patch32").eval()
        self.labels = list(OWL_WEAPONS) + OWL_DECOYS
        self.frame, self.result, self.seq = None, [], 0
        self.lock = threading.Lock()
        threading.Thread(target=self._loop, daemon=True).start()

    def submit(self, bgr):
        with self.lock:
            self.frame = bgr

    def latest(self):
        with self.lock:
            return self.seq, self.result

    def detect(self, frame):
        from PIL import Image
        h, w = frame.shape[:2]
        inputs = self.proc(text=self.labels, images=Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)), return_tensors="pt")
        with self.torch.inference_mode():
            o = self.model(**inputs)
        logits = o.logits[0].float().numpy()        # (boxes, labels)
        boxes = o.pred_boxes[0].float().numpy()     # (boxes, 4) centre x, centre y, width, height as 0..1 of the image
        scores = 1 / (1 + np.exp(-logits.max(1)))
        cls = logits.argmax(1)
        keep = scores >= 0.1
        scores, cls, boxes = scores[keep], cls[keep], boxes[keep]
        xywh = [[int((cx - bw / 2) * w), int((cy - bh / 2) * h), int(bw * w), int(bh * h)] for cx, cy, bw, bh in boxes]
        idx = cv2.dnn.NMSBoxes(xywh, scores.tolist(), 0.1, 0.3) if xywh else []
        out = []
        for i in np.array(idx).flatten():
            weapon = OWL_WEAPONS.get(self.labels[int(cls[i])])   # decoys map to None and are ignored
            if weapon and scores[i] >= OWL_MIN:
                out.append((weapon, float(scores[i]), xywh[i]))
        return out

    def _loop(self):
        while True:
            with self.lock:
                frame, self.frame = self.frame, None
            if frame is None:
                time.sleep(0.05)
                continue
            try:
                t = time.time()
                out = self.detect(frame)
                ms = (time.time() - t) * 1000
                with self.lock:
                    self.result, self.seq = out, self.seq + 1
                if self.seq <= 3 or self.seq % 30 == 0:
                    print(f"[{now()}] weapon check took {ms:.0f} ms")
            except Exception as e:
                print(f"[{now()}] weapon check failed: {e}")
                time.sleep(1)


class YoloX:
    """YOLOX (any size) via OpenCV DNN, pre/post-processing as in OpenCV Zoo's reference code."""

    def __init__(self, path, rgb=True):
        self.rgb = rgb
        self.net = cv2.dnn.readNet(str(path))
        grids, strides = [], []
        for s in (8, 16, 32):
            n = 640 // s
            xv, yv = np.meshgrid(np.arange(n), np.arange(n))
            g = np.stack((xv, yv), 2).reshape(1, -1, 2)
            grids.append(g)
            strides.append(np.full((*g.shape[:2], 1), s))
        self.grids, self.strides = np.concatenate(grids, 1), np.concatenate(strides, 1)

    def detect(self, bgr, conf=0.35):
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB) if self.rgb else bgr
        r = min(640 / rgb.shape[0], 640 / rgb.shape[1])
        pad = np.full((640, 640, 3), 114.0, np.float32)
        small = cv2.resize(rgb, (int(rgb.shape[1] * r), int(rgb.shape[0] * r))).astype(np.float32)
        pad[: small.shape[0], : small.shape[1]] = small
        self.net.setInput(np.transpose(pad, (2, 0, 1))[None])
        d = self.net.forward(self.net.getUnconnectedOutLayersNames())[0][0]
        d[:, :2] = (d[:, :2] + self.grids) * self.strides
        d[:, 2:4] = np.exp(d[:, 2:4]) * self.strides
        boxes = d[:, :4].copy()
        boxes[:, 0] -= boxes[:, 2] / 2
        boxes[:, 1] -= boxes[:, 3] / 2
        scores = d[:, 4:5] * d[:, 5:]
        best, cls = scores.max(1), scores.argmax(1)
        keep = cv2.dnn.NMSBoxesBatched(boxes.tolist(), best.tolist(), cls.tolist(), conf, 0.5)
        return [(COCO[int(cls[k])], float(best[k]), (boxes[k] / r).astype(int).tolist()) for k in np.array(keep).flatten()]


def is_ip_webcam():
    return SNAP_PATH == "/shot.jpg"


def camera_cmd(path):
    """Best-effort command to the phone's IP Webcam app (flashlight, night vision)."""
    try:
        urllib.request.urlopen(f"{CAMERA}{path}", timeout=3).read()
        return True
    except Exception:
        return False


def brightness(img):
    return float(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).mean())


def low_light_boost(img):
    """Brighten a dark frame (contrast boost + gamma) so faces stand out from the noise."""
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    l, a, b = cv2.split(lab)
    l = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8)).apply(l)
    out = cv2.cvtColor(cv2.merge((l, a, b)), cv2.COLOR_LAB2BGR)
    lut = np.array([((i / 255.0) ** 0.6) * 255 for i in range(256)]).astype("uint8")
    return cv2.LUT(out, lut)


def motion(prev, img):
    small = cv2.cvtColor(cv2.resize(img, (64, 48)), cv2.COLOR_BGR2GRAY)
    if prev is None:
        return small, 0.0
    return small, float((cv2.absdiff(small, prev) > 25).mean())


def api(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"{SAFELINK}{path}", data=data, method=method,
                                 headers={"Content-Type": "application/json", "x-safelink-key": KEY})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read() or b"{}")


def report_status(message=None):
    """Tell the resident's dashboard who is enrolled (names only) and what the hub is doing."""
    members = [{"name": n, "shots": len(c)} for n, c in load_household().items()]
    try:
        payload = {"nodeId": NODE, "members": members}
        if message is not None:
            payload["message"] = message
        api("POST", "/api/iot/hub", payload)
    except Exception:
        pass
    if message:
        print(f"[{now()}] {message}")


def post_view(view, w, h, summary, suspicious):
    """Send what the hub sees (boxes + summary) so the resident's dashboard can draw it."""
    try:
        api("POST", "/api/iot/hub", {"nodeId": NODE, "view": {"boxes": view, "w": w, "h": h,
                                                               "summary": summary, "suspicious": suspicious}})
    except Exception:
        pass


def handle_commands(models):
    """Commands the resident pressed in the dashboard (Add face / remove)."""
    try:
        commands = api("GET", f"/api/iot/hub?nodeId={NODE}&hub=1").get("commands", [])
    except Exception:
        return
    for c in commands:
        name = c.get("name", "").strip()
        if not name:
            continue
        if c.get("action") == "enroll":
            enroll(name, report=report_status, models=models)
        elif c.get("action") == "forget":
            h = load_household()
            h.pop(name, None)
            save_household(h)
            report_status(f"{name} removed.")


def run(show):
    if not (NODE and KEY):
        sys.exit("Set CAMERA_NODE_ID and INTEGRATION_API_KEY in .env.local first.")
    det, rec = ensure_models()
    household = load_household()
    print(f"Home hub watching {CAMERA}{SNAP_PATH} for home {NODE[:8]}… "
          f"Household: {', '.join(household) or 'nobody enrolled yet'}. "
          f"Faces {'ON' if FACES_ON else 'OFF'}, objects {'ON' if OBJECTS_ON else 'OFF'}. Ctrl+C to stop.")
    last_sent, away, away_checked, last_line, synced = 0.0, False, 0.0, "", 0.0
    night_on, dark_count, prev_small, moved, motion_at = False, 0, None, 0.0, 0.0
    weapon_seen = {k: [] for k in WEAPON_NAME}  # last 3 checks per weapon type (2 of 3 = confirmed)
    owl, owl_seq, weapons = None, 0, []
    weapon_hold = {}   # weapon type -> (time last confirmed, (name, score, box)); keeps the box up for WEAPON_HOLD_S
    if WEAPON_AI == "owl":
        try:
            owl = OwlWeapons()
            print("Weapons: OWL-ViT (background, only while a person is in view)")
        except Exception as e:
            print(f"OWL-ViT not available ({e}). Using YOLOX for weapons. Install: pip install torch transformers pillow")
    report_status("")
    feed = LiveFeed()
    try:
        port = int(ENV.get("HUB_STREAM_PORT", "8090"))
    except ValueError:
        port = 8090
    feed.serve(ENV.get("HUB_STREAM_HOST", "127.0.0.1"), port)
    last_seq = -1
    while True:
        start = time.time()
        if start - synced > 2:
            handle_commands((det, rec))
            synced = time.time()
        if start - away_checked > 5:
            away, away_checked = away_mode(), start
            household = load_household()  # pick up new enrolments
            report_status()
        img, seq = feed.latest()
        if img is not None and seq == last_seq:
            img = None                      # no new picture yet
        last_seq = seq if img is not None else last_seq
        if img is None:
            time.sleep(0.03)
            continue
        if img is not None:
            light = brightness(img)
            dark = light < DARK
            dark_count = dark_count + 1 if dark else 0
            # Night mode: only while Away mode is on, so it never shines a light at people at home.
            if away and dark_count >= 2 and not night_on and is_ip_webcam():
                camera_cmd("/enabletorch")
                camera_cmd("/settings/night_vision?set=on")
                night_on = True
                print(f"[{now()}] dark room (brightness {light:.0f}/255) → phone flashlight + night vision ON")
            if night_on and not away:
                camera_cmd("/disabletorch")
                camera_cmd("/settings/night_vision?set=off")
                night_on = False
                print(f"[{now()}] Away mode off → flashlight + night vision OFF")
            if time.time() - motion_at >= 1.0:          # movement is measured over ~1 s, as before
                prev_small, moved = motion(prev_small, img)
                motion_at = time.time()
            seen = low_light_boost(img) if dark else img
            if dark:
                det.setScoreThreshold(0.6)
            labels, unknown, view = [], 0, []
            found = faces_in(seen, det, rec) if FACES_ON else []
            det.setScoreThreshold(0.7)
            img = seen.copy()
            # Objects (YOLOX): people + weapon-like objects; a weapon counts when seen in 2 of the last 3 checks.
            objects = YOLO.detect(seen) if OBJECTS_ON else []
            people = [o for o in objects if o[0] == "person" and o[1] >= 0.5]
            if owl:
                # OWL-ViT: send the newest frame while someone is in view; use its answer whenever a new one is ready.
                if people or WEAPON_ALWAYS or not OBJECTS_ON:
                    owl.submit(seen.copy())
                seq, found_w = owl.latest()
                new_result = seq != owl_seq
                owl_seq = seq
            else:
                found_w, new_result = objects, True
            if new_result:
                best = {}
                for cls, score, box in found_w:
                    ok = cls in WEAPON_NAME and (owl or score >= WEAPON_MIN.get(cls, 1))
                    if ok and score > best.get(cls, (0,))[0]:
                        best[cls] = (score, box)
                for cls in WEAPON_NAME:
                    weapon_seen[cls] = (weapon_seen[cls] + [cls in best])[-3:]
                    sure = owl and cls in best and best[cls][0] >= OWL_SURE   # one very confident OWL sighting counts
                    if cls in best and (sum(weapon_seen[cls]) >= 2 or sure):
                        box = best[cls][1]
                        weapon_hold[cls] = (time.time(), (WEAPON_NAME[cls], best[cls][0], box), nearest_person(box, people))
            # Between (slow) weapon checks, move each weapon box along with the person holding it.
            for cls, (t_seen, (name, score, box), anchor) in list(weapon_hold.items()):
                if anchor is None:
                    continue
                now_p = nearest_person(anchor, people)
                if now_p is None:
                    continue
                dx = centre(now_p)[0] - centre(anchor)[0]
                dy = centre(now_p)[1] - centre(anchor)[1]
                weapon_hold[cls] = (t_seen, (name, score, [int(box[0] + dx), int(box[1] + dy), box[2], box[3]]), now_p)
            # Show each confirmed weapon for a few seconds, so one missed check doesn't make it flicker.
            weapon_hold = {c: v for c, v in weapon_hold.items() if time.time() - v[0] < WEAPON_HOLD_S}
            if owl and not (people or WEAPON_ALWAYS or not OBJECTS_ON):
                weapon_hold = {}
            weapons = [v[1] for v in weapon_hold.values()]
            for _, score, (x, y, w, h) in people:
                cv2.rectangle(img, (x, y), (x + w, y + h), (79, 71, 220), 1)
                view.append({"label": "Person", "score": round(score, 2), "x": x, "y": y, "w": w, "h": h, "kind": "person"})
            for label, score, (x, y, w, h) in weapons:
                cv2.rectangle(img, (x, y), (x + w, y + h), (237, 58, 124), 2)
                cv2.putText(img, f"{label} {score:.2f}", (x, max(15, y - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (237, 58, 124), 2)
                labels.append(f"{label} {score:.2f}")
                view.append({"label": label, "score": round(score, 2), "x": x, "y": y, "w": w, "h": h, "kind": "weapon"})
            known = 0
            for row, feat in found:
                name, score = identify(feat, rec, household)
                x, y, w, h = [int(v) for v in row[:4]]
                colour = (91, 138, 47) if name else (79, 71, 220)
                text = f"{name} {score:.2f}" if name else f"Unknown {max(score, 0):.2f}"
                cv2.rectangle(img, (x, y), (x + w, y + h), colour, 2)
                cv2.putText(img, text, (x, max(15, y - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.55, colour, 2)
                labels.append(text)
                unknown += 0 if name else 1
                known += 1 if name else 0
                view.append({"label": f"{name} (household)" if name else "Unknown face", "score": round(float(max(score, 0)), 2),
                             "x": x, "y": y, "w": w, "h": h, "kind": "known" if name else "unknown"})
            hidden = max(0, len(people) - len(found))      # people whose face can't be seen
            struggle = len(people) >= 2 and moved > 0.12
            reasons = ([f"{unknown} unknown face{'s' if unknown > 1 else ''}"] if unknown else []) + \
                      [f"{w[0]} in view" for w in weapons] + \
                      ([f"{hidden} person{'s' if hidden > 1 else ''} seen" + ("" if not FACES_ON else ", face not visible")] if hidden else []) + \
                      (["possible struggle"] if struggle else [])
            names = sorted({l.rsplit(" ", 1)[0] for l in labels if l.split(" ")[0] not in ("Unknown", *WEAPON_NAME.values())})
            summary = " · ".join(([f"{', '.join(names)} (household)"] if names else []) + reasons) or "Nobody seen"
            post_view(view, img.shape[1], img.shape[0], summary, bool(reasons))
            feed.set_boxes(view)
            line = (f"[{now()}] {summary}  (Away mode {'ON' if away else 'off'}"
                    f"{', dark' if dark else ''})")
            if line[11:] != last_line:
                print(line)
                last_line = line[11:]
            if away and reasons and time.time() - last_sent > SEND_EVERY_S:
                send_alert(img, f"{', '.join(reasons)} (home hub)")
                last_sent = time.time()
            elif away and dark and not found and moved > DARK_MOTION and time.time() - last_sent > SEND_EVERY_S:
                # Too dark to see a face, but something is moving: report it rather than stay blind.
                send_alert(img, "movement in the dark, face not visible (home hub)")
                last_sent = time.time()
            if show:
                cv2.imshow("SafeLink home hub (press q to quit)", img)
                if cv2.waitKey(1) & 0xFF == ord("q"):
                    break
        time.sleep(max(0.0, LOOP_S - (time.time() - start)))


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["enroll"] and len(args) >= 2:
        enroll(" ".join(args[1:]))
    elif args[:1] == ["list"]:
        print(", ".join(f"{n} ({len(c)} codes)" for n, c in load_household().items()) or "nobody enrolled")
    elif args[:1] == ["forget"] and len(args) >= 2:
        h = load_household()
        h.pop(" ".join(args[1:]), None)
        save_household(h)
        print("forgotten")
    else:
        try:
            run("--show" in args)
        except KeyboardInterrupt:
            if is_ip_webcam():
                camera_cmd("/disabletorch")  # never leave the phone's light on after stopping
            print("\nHome hub stopped.")
