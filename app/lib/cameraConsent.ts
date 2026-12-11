import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Resident-controlled camera consent, per home (node). Stored in data/camera-consent.json.
 * - shareUntil: the control room may see the live view until this time (null = private, the default)
 * - away: resident's "Away mode"; the AI on the resident's device then treats any person/face as suspicious
 * - lastSuspicious: the last frame the resident's AI sent to the control room
 */
export type CameraConsent = {
  shareUntil: string | null;
  away: boolean;
  lastSuspicious: { at: string; incidentId: string | null; summary: string } | null;
};

const file = path.join(process.cwd(), "data", "camera-consent.json");
const EMPTY: CameraConsent = { shareUntil: null, away: false, lastSuspicious: null };

async function readAll(): Promise<Record<string, CameraConsent>> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return {};
  }
}

export async function getConsent(nodeId: string): Promise<CameraConsent> {
  const all = await readAll();
  return { ...EMPTY, ...(all[nodeId] ?? {}) };
}

export async function updateConsent(nodeId: string, patch: Partial<CameraConsent>) {
  const all = await readAll();
  all[nodeId] = { ...EMPTY, ...(all[nodeId] ?? {}), ...patch };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(all, null, 2));
  return all[nodeId];
}

export function liveShared(consent: CameraConsent) {
  return Boolean(consent.shareUntil && new Date(consent.shareUntil).getTime() > Date.now());
}

/**
 * Photo path on the camera. ESP32-CAM: /capture (default). Android "IP Webcam" app: /shot.jpg.
 * Set CAMERA_SNAPSHOT_PATH in .env.local when using a phone.
 */
export function cameraSnapshotPath() {
  const p = process.env.CAMERA_SNAPSHOT_PATH?.trim() || "/capture";
  return p.startsWith("/") ? p : `/${p}`;
}

/** The home the ESP32-CAM belongs to (CAMERA_NODE_ID in .env.local). */
export function cameraNodeId() {
  return process.env.CAMERA_NODE_ID?.trim() || process.env.NEXT_PUBLIC_CAMERA_NODE_ID?.trim() || "";
}
