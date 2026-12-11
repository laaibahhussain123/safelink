// Copies the face detection + recognition model files that ship inside @vladmandic/face-api (MIT)
// into public/models/face-api so the browser loads them from this app (no internet needed).
// Runs automatically after `npm install` (postinstall).
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const src = path.join(process.cwd(), "node_modules", "@vladmandic", "face-api", "model");
const dst = path.join(process.cwd(), "public", "models", "face-api");
const models = ["tiny_face_detector_model", "face_landmark_68_model", "face_recognition_model"];

if (!existsSync(src)) {
  console.warn("face-api models not found; run npm install first.");
  process.exit(0);
}
mkdirSync(dst, { recursive: true });
for (const m of models) {
  for (const f of [`${m}-weights_manifest.json`, `${m}.bin`]) copyFileSync(path.join(src, f), path.join(dst, f));
}
console.log(`Face models copied to ${path.relative(process.cwd(), dst)}`);
