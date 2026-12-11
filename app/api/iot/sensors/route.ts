import { NextResponse } from "next/server";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getServerSupabase } from "@/app/lib/supabaseServer";
import { coordinateToCell } from "@/app/lib/geo";
import { localLines } from "@/app/lib/smsText";
import { cameraSnapshotPath } from "@/app/lib/cameraConsent";
import { detectedAtFromAge, getTiming, recordValveClose, startTiming, updateTiming } from "@/app/lib/iotTiming";

/**
 * Home sensor kit (one ESP32): DHT22, flame, SW-420 vibration, PIR motion, water.
 * Gas/smoke still goes to /api/iot/smoke (unchanged).
 *
 * POST body (all fields optional except nodeId):
 *   { nodeId, temperature, humidity, flame, vibration, motion, water, waterValue, valveClosed,
 *     flameAgeMs, vibAgeMs, waterAgeMs, gasAgeMs, valveCloseMs }   (ages = ms since the kit first saw it)
 *
 * Alerts (one active incident per node per kind, until resolved on the control desk):
 *   flame      -> incident_type "fire",      title "IOT Flame Alert"
 *   vibration  -> incident_type "intrusion", title "IOT Break-in Alert" + camera photo
 *   motion     -> shown live only (PIR is too noisy to raise incidents on its own)
 *   water      -> incident_type "water",     title "IOT Water Leak Alert" (needs database/add_water_incidents.sql)
 */

type HomeReading = {
  nodeId: string;
  temperature: number | null;
  humidity: number | null;
  flame: boolean;
  vibration: boolean;
  motion: boolean;
  water: boolean;
  waterValue: number | null;
  /** SG-90 gas shut-off valve: true once the ESP32 has turned the regulator off. */
  valveClosed: boolean;
  updatedAt: string;
  lastAlert?: { kind: string; incidentId: string; at: string } | null;
  snapshotAt?: string | null;
  /** ms the kit has seen gas above its limit (0 = not), used to spot a new gas event. */
  gasAgeMs?: number;
  /**
   * What the home agreed to share (kit SHARE_MODE): "full" = live readings + alert photos,
   * "alerts" = alarm states only (no temperature, humidity, motion, water level, no photos).
   */
  share?: "full" | "alerts";
};

const ALERTS = {
  flame: { title: "IOT Flame Alert", type: "fire", severity: 2 },
  vibration: { title: "IOT Break-in Alert", type: "intrusion", severity: 2 },
  water: { title: "IOT Water Leak Alert", type: "water", severity: 2 },
} as const;
type AlertKind = keyof typeof ALERTS;

const dataDir = path.join(process.cwd(), "data");
const readingsPath = path.join(dataDir, "iot-home-sensors.json");
const settingsPath = path.join(dataDir, "iot-settings.json");
const snapshotDir = path.join(dataDir, "snapshots");

const latest = new Map<string, HomeReading>();
/** Operator pressed "Reopen gas valve": delivered to the ESP32 in its next POST response. */
const valveResetRequests = new Set<string>();
const lastSmsAt = new Map<string, number>();
const SMS_COOLDOWN_MS = 10 * 60 * 1000;

async function loadSaved() {
  if (latest.size) return;
  try {
    const saved = JSON.parse(await readFile(readingsPath, "utf8")) as Record<string, HomeReading>;
    for (const [id, r] of Object.entries(saved)) latest.set(id, r);
  } catch {
    // nothing saved yet
  }
}

async function save() {
  await mkdir(dataDir, { recursive: true });
  await writeFile(readingsPath, JSON.stringify(Object.fromEntries(latest), null, 2));
}

async function sensorAlertsEnabled() {
  try {
    return JSON.parse(await readFile(settingsPath, "utf8")).sensorAlerts !== false;
  } catch {
    return true;
  }
}

const num = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const bool = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";

/** Grabs one JPEG from the ESP32-CAM and keeps it as data/snapshots/<incidentId>.jpg + latest.jpg */
async function grabSnapshot(name: string) {
  const base = process.env.CAMERA_URL?.trim().replace(/\/$/, "");
  if (!base) return false;
  try {
    const res = await fetch(`${base}${cameraSnapshotPath()}`, { signal: AbortSignal.timeout(4000), cache: "no-store" });
    if (!res.ok) return false;
    const jpg = Buffer.from(await res.arrayBuffer());
    await mkdir(snapshotDir, { recursive: true });
    await writeFile(path.join(snapshotDir, `${name}.jpg`), jpg);
    await writeFile(path.join(snapshotDir, "latest.jpg"), jpg);
    return true;
  } catch (error) {
    console.warn("Camera snapshot failed:", error instanceof Error ? error.message : error);
    return false;
  }
}

async function sendSms(body: string) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.TWILIO_ALERT_TO_NUMBER;
  if (!sid || !token || !from || !to) return "SMS not set up (.env.local)";
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
  });
  if (!res.ok) console.error("IoT SMS failed:", res.status, await res.text().catch(() => ""));
  return res.ok ? true : `Twilio error ${res.status}`;
}

async function raiseAlert(nodeId: string, kind: AlertKind, reading: HomeReading, detectedAt: string) {
  const alertsOnly = reading.share === "alerts";
  const cfg = ALERTS[kind];
  const supabase = getServerSupabase();

  const { data: open } = await supabase
    .from("incidents")
    .select("incident_id")
    .eq("origin_node_id", nodeId)
    .eq("status", "active")
    .ilike("title", `${cfg.title}%`)
    .limit(1)
    .maybeSingle();
  if (open) return null; // already alerting for this node

  const { data: household } = await supabase
    .from("households")
    .select("node_id,node_number,latitude,longitude")
    .eq("node_id", nodeId)
    .maybeSingle();
  if (!household) return null;

  const description =
    kind === "flame"
      ? `ESP32 flame sensor detected fire.${reading.temperature != null ? ` Room temperature ${reading.temperature.toFixed(1)} °C.` : ""}`
      : kind === "water"
        ? `ESP32 water sensor detected a leak / flooding (reading ${reading.waterValue ?? "?"}). Camera photo captured.`
        : "ESP32 vibration sensor detected a forced-entry impact. Camera photo captured.";

  const { data: incident, error } = await supabase
    .from("incidents")
    .insert({
      origin_node_id: nodeId,
      title: cfg.title,
      description,
      incident_type: cfg.type,
      severity: cfg.severity,
      status: "active",
      started_at: new Date().toISOString(),
    })
    .select()
    .single();
  if (error || !incident) {
    console.error("IoT home incident insert failed:", error);
    return null;
  }

  if (cfg.type === "fire") {
    const { cellX, cellY } = coordinateToCell(household.latitude, household.longitude);
    await supabase.from("burning_cells").insert({
      incident_id: incident.incident_id,
      cell_x: cellX,
      cell_y: cellY,
      risk_level: 70,
      decay_factor: 0.62,
    });
  }
  await supabase.from("alerts").insert({ incident_id: incident.incident_id, node_id: nodeId, confirmed: true });
  await startTiming({ nodeId, kind, detectedAt, incidentAt: new Date().toISOString() });

  // Alerts-only homes never get a camera photo taken.
  const snapped = alertsOnly ? false : await grabSnapshot(incident.incident_id);
  const key = `${nodeId}:${kind}`;
  if (Date.now() - (lastSmsAt.get(key) ?? 0) >= SMS_COOLDOWN_MS) {
    lastSmsAt.set(key, Date.now());
    const label = household.node_number ? `Node ${household.node_number}` : `Node ${nodeId.slice(0, 8)}`;
    const sms = await sendSms(
      `SafeLink ${cfg.title.replace("IOT ", "").toUpperCase()} at ${label}. Check the area immediately.` +
        localLines(cfg.type, label)
    );
    await updateTiming(nodeId, sms === true ? { smsAt: new Date().toISOString() } : { smsNote: sms });
  } else {
    await updateTiming(nodeId, { smsNote: "SMS skipped: one per 10 min per node" });
  }

  return { kind, incidentId: incident.incident_id as string, at: new Date().toISOString(), snapped };
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const nodeId = String(body.nodeId ?? "").trim();
    if (!nodeId) return NextResponse.json({ error: "nodeId is required" }, { status: 400 });

    await loadSaved();
    const prev = latest.get(nodeId);
    // Alerts-only kits send alarm states only; anything else they send is dropped, never stored.
    const alertsOnly = body.share === "alerts";
    const reading: HomeReading = {
      nodeId,
      share: alertsOnly ? "alerts" : "full",
      temperature: alertsOnly ? null : num(body.temperature),
      humidity: alertsOnly ? null : num(body.humidity),
      flame: bool(body.flame),
      vibration: bool(body.vibration),
      motion: alertsOnly ? false : bool(body.motion),
      water: bool(body.water),
      waterValue: alertsOnly ? null : num(body.waterValue),
      valveClosed: bool(body.valveClosed),
      updatedAt: new Date().toISOString(),
      lastAlert: prev?.lastAlert ?? null,
      snapshotAt: prev?.snapshotAt ?? null,
    };

    // Gas valve just closed on the kit: log how long it took (measured on the ESP32).
    if (reading.valveClosed && !prev?.valveClosed) {
      await recordValveClose(nodeId, num(body.valveCloseMs), body.gasAgeMs);
    }

    const ages: Record<AlertKind, unknown> = { flame: body.flameAgeMs, vibration: body.vibAgeMs, water: body.waterAgeMs };
    const created: string[] = [];
    if (await sensorAlertsEnabled()) {
      for (const kind of Object.keys(ALERTS) as AlertKind[]) {
        if (!reading[kind]) continue;
        const result = await raiseAlert(nodeId, kind, reading, detectedAtFromAge(ages[kind]));
        if (result) {
          reading.lastAlert = { kind: result.kind, incidentId: result.incidentId, at: result.at };
          if (result.snapped) reading.snapshotAt = result.at;
          created.push(kind);
        }
      }
    }

    // Fresh "last alert photo" every time a danger starts again, even while its incident is
    // already open (a new incident takes its own photo above). Gas included. Max one per 5 s.
    const gasStarted = Number(body.gasAgeMs) > 0 && !(Number(prev?.gasAgeMs) > 0);
    const started =
      (reading.flame && !prev?.flame) ||
      (reading.vibration && !prev?.vibration) ||
      (reading.water && !prev?.water) ||
      gasStarted;
    reading.gasAgeMs = Number(body.gasAgeMs) || 0;
    const lastSnap = reading.snapshotAt ? new Date(reading.snapshotAt).getTime() : 0;
    if (started && !alertsOnly && !created.length && Date.now() - lastSnap > 5000) {
      const at = new Date().toISOString();
      if (await grabSnapshot(`${nodeId.slice(0, 8)}-${at.replace(/[^0-9]/g, "")}`)) reading.snapshotAt = at;
    }

    latest.set(nodeId, reading);
    await save();
    const resetValve = valveResetRequests.delete(nodeId);
    return NextResponse.json({ ok: true, created, resetValve });
  } catch (error) {
    console.error("IOT SENSORS ERROR:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/** GET /api/iot/sensors[?nodeId=] -> latest home-sensor reading (most recent node by default). */
/** A kit that sends nothing for this long is flagged offline (it normally reports every 2 s). */
const OFFLINE_AFTER_S = 30;
/** Kits silent for longer than this are treated as switched off for the day, not as an emergency. */
const FORGET_AFTER_S = 6 * 60 * 60;

async function nodeNumbers(ids: string[]) {
  if (!ids.length) return new Map<string, number | null>();
  const { data } = await getServerSupabase().from("households").select("node_id,node_number").in("node_id", ids);
  return new Map((data ?? []).map((h: { node_id: string; node_number: number | null }) => [h.node_id, h.node_number]));
}

export async function GET(req: Request) {
  await loadSaved();
  const params = new URL(req.url).searchParams;

  // GET /api/iot/sensors?kits=1 -> heartbeat of every kit, for the control-room "kit offline" banner.
  if (params.get("kits")) {
    const now = Date.now();
    const kits = [...latest.values()]
      .map((r) => ({ nodeId: r.nodeId, ageSeconds: Math.round((now - new Date(r.updatedAt).getTime()) / 1000), lastSeen: r.updatedAt }))
      .filter((k) => k.ageSeconds <= FORGET_AFTER_S);
    const numbers = await nodeNumbers(kits.map((k) => k.nodeId)).catch(() => new Map());
    return NextResponse.json({
      offlineAfterSeconds: OFFLINE_AFTER_S,
      kits: kits.map((k) => ({ ...k, nodeNumber: numbers.get(k.nodeId) ?? null, online: k.ageSeconds <= OFFLINE_AFTER_S })),
    });
  }

  const nodeId = params.get("nodeId")?.trim();
  const reading = nodeId
    ? latest.get(nodeId)
    : [...latest.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!reading) return NextResponse.json({ status: "waiting-for-esp32-reading" });
  const ageSeconds = Math.round((Date.now() - new Date(reading.updatedAt).getTime()) / 1000);
  const timing = await getTiming(reading.nodeId);
  return NextResponse.json({ ...reading, ageSeconds, sensorOnline: ageSeconds <= OFFLINE_AFTER_S, timing });
}

/** PUT /api/iot/sensors  { nodeId, action: "reset-valve" } -> ESP32 reopens the gas valve on its next report. */
export async function PUT(req: Request) {
  const body = await req.json().catch(() => ({}));
  const nodeId = String(body.nodeId ?? "").trim();
  if (!nodeId || body.action !== "reset-valve") {
    return NextResponse.json({ error: "nodeId and action: reset-valve required" }, { status: 400 });
  }
  valveResetRequests.add(nodeId);
  return NextResponse.json({ ok: true, queued: true });
}
