import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Response-time log for the home kit (no third party, just a JSON file in data/).
 *
 * The ESP32 has no real clock, so it reports "how many ms ago did I first see this danger"
 * (gasAgeMs / flameAgeMs / vibAgeMs). The server turns that into a detection timestamp:
 *   detectedAt = time the report arrived - age
 * and then stamps when the incident reached the map and when the SMS left Twilio.
 */
export type ResponseTiming = {
  nodeId: string;
  kind: "gas" | "flame" | "vibration" | "water";
  detectedAt: string;
  incidentAt?: string | null;
  smsAt?: string | null;
  smsNote?: string | null;
  /** Gas only: ms from "gas first above the limit" to "servo finished closing", measured on the kit. */
  valveCloseMs?: number | null;
  valveClosedAt?: string | null;
};

const filePath = path.join(process.cwd(), "data", "iot-response-times.json");
const timings = new Map<string, ResponseTiming>();
let loaded = false;

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(await readFile(filePath, "utf8")) as Record<string, ResponseTiming>;
    for (const [id, t] of Object.entries(saved)) timings.set(id, t);
  } catch {
    // nothing saved yet
  }
}

async function save() {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(Object.fromEntries(timings), null, 2));
}

/** Kit-reported age in ms -> ISO time when the danger started (clamped to 0..10 min). */
export function detectedAtFromAge(ageMs: unknown, receivedAt = Date.now()) {
  const age = Number(ageMs);
  const safe = Number.isFinite(age) ? Math.min(Math.max(age, 0), 10 * 60 * 1000) : 0;
  return new Date(receivedAt - safe).toISOString();
}

/** Starts a new timing record when an incident is created. */
export async function startTiming(t: ResponseTiming) {
  await load();
  // If the kit already reported the valve closing for this same gas leak, keep that measurement.
  const cur = timings.get(t.nodeId);
  const sameLeak = cur && cur.kind === t.kind && Math.abs(new Date(cur.detectedAt).getTime() - new Date(t.detectedAt).getTime()) < 60_000;
  timings.set(t.nodeId, sameLeak ? { ...cur, ...t, valveCloseMs: cur.valveCloseMs, valveClosedAt: cur.valveClosedAt } : t);
  await save();
}

/** Adds fields (incidentAt, smsAt, valve...) to the node's latest record. */
export async function updateTiming(nodeId: string, patch: Partial<ResponseTiming>) {
  await load();
  const cur = timings.get(nodeId);
  if (!cur) return;
  timings.set(nodeId, { ...cur, ...patch });
  await save();
}

/** Valve closes can arrive before or after the smoke incident; keep them on the node's record either way. */
export async function recordValveClose(nodeId: string, valveCloseMs: number | null, gasAgeMs: unknown) {
  await load();
  const now = Date.now();
  const cur = timings.get(nodeId);
  const fresh = cur && cur.kind === "gas" && now - new Date(cur.detectedAt).getTime() < 5 * 60 * 1000;
  const base: ResponseTiming = fresh ? cur : { nodeId, kind: "gas", detectedAt: detectedAtFromAge(gasAgeMs, now) };
  timings.set(nodeId, { ...base, valveCloseMs, valveClosedAt: new Date(now).toISOString() });
  await save();
}

export async function getTiming(nodeId: string) {
  await load();
  const t = timings.get(nodeId);
  if (!t) return null;
  const ms = (iso?: string | null) => (iso ? new Date(iso).getTime() - new Date(t.detectedAt).getTime() : null);
  return { ...t, detectToMapMs: ms(t.incidentAt), detectToSmsMs: ms(t.smsAt) };
}
