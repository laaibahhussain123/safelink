"use client";

/**
 * On-device vision for the resident's home camera. Everything runs in the resident's own browser
 * (TensorFlow.js); frames and faces are never sent to a cloud AI service.
 *
 *  - Object detection: COCO-SSD (mobilenet_v2; runs in the background every ~2 s so the video stays smooth) -> people, and weapon-like objects (knife, scissors, bat)
 *  - Face recognition: face-api.js (@vladmandic/face-api, MIT). The resident enrols household members;
 *    each face becomes a 128-number descriptor kept ONLY in this browser (localStorage). No photos are stored.
 *  - Suspicious-activity cues (heuristics, not a trained violence model):
 *      weapon-like object in view; "possible struggle" = 2+ people AND sudden large movement between frames.
 */

export type BoxKind = "person" | "known" | "unknown" | "weapon";
export type Box = { label: string; score: number; x: number; y: number; w: number; h: number; kind: BoxKind };
export type Analysis = {
  boxes: Box[];
  known: string[];
  unknownFaces: number;
  unverifiedPeople: number;
  weapons: string[];
  struggle: boolean;
  motion: number;
  suspicious: boolean;
  reasons: string[];
  summary: string;
};
type Member = { name: string; descriptor: number[] };

/* eslint-disable @typescript-eslint/no-explicit-any */
let loading: Promise<{ coco: any | null; faceapi: any }> | null = null;
const FACE_MODELS = "/models/face-api";
/** Tiny face detector: fast enough to run every 2 s on a laptop. */
const faceOptions = (faceapi: any) => new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.5 });
const MATCH_DISTANCE = 0.6; // face-api standard. Lower = stricter. Same person usually 0.3-0.55, different people 0.7+

export function loadVision() {
  if (!loading) {
    loading = (async () => {
      const tf = await import("@tensorflow/tfjs");
      await tf.ready();
      // Object model downloads from Google's TF.js hosting; if offline, faces still work (local models).
      let coco: any | null = null;
      try {
        const cocoSsd = await import("@tensorflow-models/coco-ssd");
        coco = await cocoSsd.load({ base: "mobilenet_v2" });
      } catch (error) {
        console.warn("Object detection unavailable (offline?), face recognition still runs:", error);
      }
      const faceapi: any = await import("@vladmandic/face-api/dist/face-api.esm-nobundle.js");
      await faceapi.nets.tinyFaceDetector.loadFromUri(FACE_MODELS); // fast face finder (190 KB)
      await faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODELS);
      await faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODELS);
      return { coco, faceapi };
    })();
    loading.catch(() => {
      loading = null; // allow a retry
    });
  }
  return loading;
}

/* ---------- household faces (this device only) ---------- */

const key = (nodeId: string) => `safelink.household.${nodeId}`;

export function household(nodeId: string): Member[] {
  try {
    return JSON.parse(localStorage.getItem(key(nodeId)) ?? "[]");
  } catch {
    return [];
  }
}

function saveHousehold(nodeId: string, members: Member[]) {
  try {
    localStorage.setItem(key(nodeId), JSON.stringify(members));
  } catch {
    // storage unavailable: enrolment lasts for this session only
  }
}

/** Enrol the single face in this frame as `name`. */
export async function enrolFace(img: HTMLImageElement, nodeId: string, name: string) {
  const { faceapi } = await loadVision();
  const faces = await faceapi
    .detectAllFaces(img, faceOptions(faceapi))
    .withFaceLandmarks()
    .withFaceDescriptors();
  if (faces.length === 0) throw new Error("No face found. Face the camera in good light and try again.");
  if (faces.length > 1) throw new Error("More than one face in view. Only one person should be in view.");
  const members = household(nodeId);
  members.push({ name: name.trim(), descriptor: Array.from(faces[0].descriptor as Float32Array) });
  saveHousehold(nodeId, members);
  return members;
}

export function removeMember(nodeId: string, name: string) {
  const members = household(nodeId).filter((m) => m.name !== name);
  saveHousehold(nodeId, members);
  return members;
}

export function forgetAllFaces(nodeId: string) {
  saveHousehold(nodeId, []);
}

/* ---------- movement between frames (for the struggle cue) ---------- */

let previous: Uint8ClampedArray | null = null;
function motionScore(img: HTMLImageElement) {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 48;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return 0;
  ctx.drawImage(img, 0, 0, 64, 48);
  const px = ctx.getImageData(0, 0, 64, 48).data;
  const grey = new Uint8ClampedArray(64 * 48);
  for (let i = 0; i < grey.length; i++) grey[i] = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3;
  let changed = 0;
  if (previous) for (let i = 0; i < grey.length; i++) if (Math.abs(grey[i] - previous[i]) > 30) changed++;
  const score = previous ? changed / grey.length : 0;
  previous = grey;
  return score;
}

const WEAPONS: Record<string, string> = { knife: "Knife", scissors: "Scissors", "baseball bat": "Bat" };
/** Confidence each object needs. Scissors are thin and often confused with wires, so they need more. */
const WEAPON_MIN: Record<string, number> = { knife: 0.55, scissors: 0.7, "baseball bat": 0.6 };
/** An object only counts once it is seen in 2 of the last 3 checks (filters one-off false detections). */
const weaponHistory: Record<string, boolean[]> = {};
function confirmed(cls: string, seenNow: boolean) {
  const h = (weaponHistory[cls] = [...(weaponHistory[cls] ?? []), seenNow].slice(-3));
  return seenNow && h.filter(Boolean).length >= 2;
}

export async function analyze(img: HTMLImageElement, nodeId: string): Promise<Analysis> {
  const { coco, faceapi } = await loadVision();
  const boxes: Box[] = [];

  const objects: { class: string; score: number; bbox: number[] }[] = coco ? await coco.detect(img, 10, 0.35) : [];
  let people = 0;
  const weapons: string[] = [];
  const bestWeapon: Record<string, { score: number; bbox: number[] }> = {};
  for (const d of objects) {
    const [x, y, w, h] = d.bbox;
    if (d.class === "person") {
      people++;
      boxes.push({ label: "Person", score: d.score, x, y, w, h, kind: "person" });
    } else if (d.class in WEAPONS && d.score >= WEAPON_MIN[d.class]) {
      if (!bestWeapon[d.class] || d.score > bestWeapon[d.class].score) bestWeapon[d.class] = d;
    }
  }
  for (const cls of Object.keys(WEAPONS)) {
    const d = bestWeapon[cls];
    if (!confirmed(cls, Boolean(d)) || !d) continue;
    const [x, y, w, h] = d.bbox;
    weapons.push(WEAPONS[cls]);
    boxes.push({ label: WEAPONS[cls], score: d.score, x, y, w, h, kind: "weapon" });
  }

  const members = household(nodeId);
  const matcher =
    members.length > 0
      ? new faceapi.FaceMatcher(
          members.map((m) => new faceapi.LabeledFaceDescriptors(m.name, [new Float32Array(m.descriptor)])),
          MATCH_DISTANCE
        )
      : null;
  const faces = await faceapi
    .detectAllFaces(img, faceOptions(faceapi))
    .withFaceLandmarks()
    .withFaceDescriptors();
  const known: string[] = [];
  let unknownFaces = 0;
  for (const f of faces) {
    const { x, y, width, height } = f.detection.box;
    const match = matcher ? matcher.findBestMatch(f.descriptor) : null;
    const name = match && match.label !== "unknown" ? match.label : null;
    if (name) known.push(name);
    else unknownFaces++;
    boxes.push({
      label: name ? `${name} (household)` : "Unknown face",
      score: f.detection.score,
      x,
      y,
      w: width,
      h: height,
      kind: name ? "known" : "unknown",
    });
  }

  const motion = motionScore(img);
  const struggle = people >= 2 && motion > 0.12;
  // People we could not match to a household face (e.g. face turned away).
  const unverifiedPeople = Math.max(0, people - known.length - unknownFaces);

  const reasons = [
    unknownFaces ? `${unknownFaces} unknown face${unknownFaces > 1 ? "s" : ""}` : "",
    unverifiedPeople ? `${unverifiedPeople} person${unverifiedPeople > 1 ? "s" : ""}, face not visible` : "",
    ...weapons.map((w) => `${w} in view`),
    struggle ? "possible struggle (2+ people, sudden movement)" : "",
  ].filter(Boolean);
  const knownText = known.length ? `${[...new Set(known)].join(", ")} (household)` : "";

  return {
    boxes,
    known,
    unknownFaces,
    unverifiedPeople,
    weapons,
    struggle,
    motion,
    suspicious: reasons.length > 0,
    reasons,
    summary: [knownText, ...reasons].filter(Boolean).join(" · ") || "Nobody seen",
  };
}
