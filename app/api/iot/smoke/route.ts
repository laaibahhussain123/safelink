import { NextResponse } from "next/server";
import { getServerSupabase } from "@/app/lib/supabaseServer";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { coordinateToCell } from "@/app/lib/geo";
import { localLines } from "@/app/lib/smsText";
import { detectedAtFromAge, startTiming, updateTiming } from "@/app/lib/iotTiming";

const SMOKE_ALERT_LEVEL = 420;


type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

type ResidentProfile = {
  user_id: string;
  full_name?: string | null;
  phone_number?: string | null;
  emergency_contact_name?: string | null;
  emergency_contact_phone?: string | null;
};

type LatestSmokeReading = {
  alert: boolean;
  duplicateSuppressed?: boolean;
  incidentId?: string;
  nodeId: string;
  smokeValue: number;
  threshold: number;
  textsSent?: number;
  status: string;
  updatedAt: string;
};

const latestSmokeReadings = new Map<string, LatestSmokeReading>();
const lastSmsAt = new Map<string, number>();
const SMS_COOLDOWN_MS = 10 * 60 * 1000;
const settingsPath = path.join(process.cwd(), "data", "iot-settings.json");

/** Operator switch: when false, the real sensor is only displayed and never raises incidents / SMS. */
async function sensorAlertsEnabled() {
  try {
    const saved = JSON.parse(await readFile(settingsPath, "utf8"));
    return saved.sensorAlerts !== false;
  } catch {
    return true;
  }
}

async function activeIotIncident(nodeId: string) {
  const { data } = await getServerSupabase()
    .from("incidents")
    .select("incident_id")
    .eq("origin_node_id", nodeId)
    .eq("status", "active")
    .ilike("title", "IOT Smoke Alert%")
    .limit(1)
    .maybeSingle();
  return data as { incident_id: string } | null;
}
const readingsPath = path.join(process.cwd(), "data", "iot-latest-readings.json");

async function readSavedSmokeReadings() {
  try {
    const saved = await readFile(readingsPath, "utf8");
    return JSON.parse(saved) as Record<string, LatestSmokeReading>;
  } catch {
    return {};
  }
}

async function saveSmokeReadings() {
  await mkdir(path.dirname(readingsPath), { recursive: true });
  await writeFile(
    readingsPath,
    JSON.stringify(Object.fromEntries(latestSmokeReadings), null, 2)
  );
}

async function rememberSmokeReading(reading: LatestSmokeReading) {
  latestSmokeReadings.set(reading.nodeId, reading);
  await saveSmokeReadings();
  return reading;
}

function normalizePhone(phone: string) {
  const trimmed = phone.trim();
  if (trimmed.startsWith("+")) return trimmed;

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length > 10) return `+${digits}`;

  return trimmed;
}

async function sendSms(to: string, body: string) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;

  if (!accountSid || !authToken || !from) {
    console.warn(
      "Twilio SMS skipped: missing TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, or TWILIO_FROM_NUMBER."
    );
    return false;
  }

  const params = new URLSearchParams({
    To: normalizePhone(to),
    From: from,
    Body: body,
  });

  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    console.error("IoT Twilio SMS failed:", response.status, errorText);
  }

  return response.ok;
}

async function sendIotSmokeTexts(
  household: Household,
  smokeValue: number,
  threshold: number
) {
  const { data } = await getServerSupabase()
    .from("resident_profiles")
    .select(
      "user_id,full_name,phone_number,emergency_contact_name,emergency_contact_phone"
    )
    .eq("node_id", household.node_id);

  const profiles = (data ?? []) as ResidentProfile[];
  const fallbackPhone = process.env.TWILIO_ALERT_TO_NUMBER;
  const recipients = new Set<string>();

  for (const profile of profiles) {
    if (profile.emergency_contact_phone) {
      recipients.add(profile.emergency_contact_phone);
    } else if (profile.phone_number) {
      recipients.add(profile.phone_number);
    }
  }

  if (fallbackPhone) {
    recipients.add(fallbackPhone);
  }

  let sentCount = 0;
  const nodeLabel = household.node_number
    ? `Node ${household.node_number}`
    : `Node ${household.node_id.slice(0, 8)}`;

  for (const phone of recipients) {
    const sent = await sendSms(
      phone,
      `SafeLink SMOKE ALERT: sensor at ${nodeLabel} reads ${smokeValue} (alert level ${threshold}). Possible fire - check the area immediately.` +
        localLines("gas", nodeLabel)
    );

    if (sent) {
      sentCount += 1;
    }
  }

  return sentCount;
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    return await ingestReading(
      String(body.nodeId ?? body.originNodeId ?? "").trim(),
      Number(body.smokeValue ?? body.value),
      Number(body.threshold ?? SMOKE_ALERT_LEVEL),
      body.simulated === true,
      body.gasAgeMs,
      body.warmingUp === true
    );
  } catch (error) {
    console.error("IOT SMOKE ERROR:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

/**
 * PULL MODE (no firewall/hotspot problems): if ESP32_URL is set in .env.local, the server
 * reads http://<ESP32_URL>/data itself instead of waiting for the ESP32 to POST.
 * The laptop only needs to be able to open the ESP32's page in a browser.
 */
let lastPullAt = 0;
let pulling: Promise<void> | null = null;
async function pullFromEsp32() {
  const base = process.env.ESP32_URL?.trim().replace(/\/$/, "");
  if (!base || pulling || Date.now() - lastPullAt < 2000) return pulling ?? undefined;
  lastPullAt = Date.now();
  pulling = (async () => {
    try {
      const response = await fetch(`${base}/data`, { signal: AbortSignal.timeout(2500), cache: "no-store" });
      const data = await response.json();
      const nodeId = String(process.env.ESP32_NODE_ID || data.nodeId || "").trim();
      if (nodeId && Number.isFinite(Number(data.smokeValue))) {
        await ingestReading(nodeId, Number(data.smokeValue), Number(data.threshold ?? SMOKE_ALERT_LEVEL));
      }
    } catch (error) {
      console.warn("ESP32 pull failed:", error instanceof Error ? error.message : error);
    } finally {
      pulling = null;
    }
  })();
  return pulling;
}

async function ingestReading(
  nodeId: string,
  smokeValue: number,
  threshold: number,
  simulated = false,
  gasAgeMs?: unknown,
  warmingUp = false
) {
  // A simulated alert must never replace the live sensor reading shown on the dashboard.
  const remember = simulated
    ? async (reading: LatestSmokeReading) => reading
    : rememberSmokeReading;
  try {

    if (!nodeId) {
      return NextResponse.json({ error: "nodeId is required" }, { status: 400 });
    }

    if (!Number.isFinite(smokeValue)) {
      return NextResponse.json(
        { error: "smokeValue must be a number" },
        { status: 400 }
      );
    }

    let { data: household, error: householdError } = await getServerSupabase()
      .from("households")
      .select("node_id,node_number,latitude,longitude")
      .eq("node_id", nodeId)
      .single();

    if (householdError && householdError.message.includes("node_number")) {
      const fallback = await getServerSupabase()
        .from("households")
        .select("node_id,latitude,longitude")
        .eq("node_id", nodeId)
        .single();

      household = fallback.data
        ? { ...fallback.data, node_number: null }
        : null;
      householdError = fallback.error;
    }

    if (householdError || !household) {
      return NextResponse.json({ error: "Node not found" }, { status: 404 });
    }

    const receivedAt = Date.now();
    const alertsOn = simulated || (await sensorAlertsEnabled());
    // The MQ-2 reads high for the first ~90 s while its heater warms up: never alert on that.
    const alert = alertsOn && !warmingUp && smokeValue >= threshold;

    if (!alertsOn) {
      return NextResponse.json(await remember({
        alert: false,
        nodeId,
        smokeValue,
        threshold,
        status: "sensor-alerts-paused",
        updatedAt: new Date().toISOString(),
      }));
    }

    if (!alert) {
      return NextResponse.json(await remember({
        alert: false,
        nodeId,
        smokeValue,
        threshold,
        status: warmingUp ? "sensor-warming-up" : "normal",
        updatedAt: new Date().toISOString(),
      }));
    }

    // One incident per alert: while an IoT incident for this node is still active
    // (until Resolve / Reset), further high readings never create more incidents or SMS.
    const recentIncident = await activeIotIncident(nodeId);

    if (recentIncident) {
      return NextResponse.json(await remember({
        alert: true,
        duplicateSuppressed: true,
        incidentId: recentIncident.incident_id,
        nodeId,
        smokeValue,
        threshold,
        status: "alert-already-active",
        updatedAt: new Date().toISOString(),
      }));
    }

    const { data: incident, error: incidentError } = await getServerSupabase()
      .from("incidents")
      .insert({
        origin_node_id: nodeId,
        title: "IOT Smoke Alert",
        description: `${simulated ? "Simulated smoke test" : "ESP32 MQ smoke sensor"} crossed threshold ${threshold}. Smoke value: ${smokeValue}.`,
        incident_type: "fire",
        severity: 2,
        status: "active",
        started_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (incidentError || !incident) {
      console.error("IoT incident insert failed:", incidentError);
      return NextResponse.json(
        { error: "Failed to create IoT incident" },
        { status: 500 }
      );
    }

    const { cellX, cellY } = coordinateToCell(
      household.latitude,
      household.longitude
    );

    await getServerSupabase().from("burning_cells").insert({
      incident_id: incident.incident_id,
      cell_x: cellX,
      cell_y: cellY,
      risk_level: 70,
      decay_factor: 0.62,
    });

    await getServerSupabase().from("alerts").insert({
      incident_id: incident.incident_id,
      node_id: nodeId,
      confirmed: true,
    });
    if (!simulated) {
      await startTiming({
        nodeId,
        kind: "gas",
        detectedAt: detectedAtFromAge(gasAgeMs, receivedAt),
        incidentAt: new Date().toISOString(),
      });
    }

    // SMS at most once every 10 minutes per sensor node, even if alerts repeat.
    let textsSent = 0;
    if (Date.now() - (lastSmsAt.get(nodeId) ?? 0) >= SMS_COOLDOWN_MS) {
      lastSmsAt.set(nodeId, Date.now());
      textsSent = await sendIotSmokeTexts(household as Household, smokeValue, threshold);
      if (!simulated) {
        await updateTiming(nodeId, textsSent > 0
          ? { smsAt: new Date().toISOString() }
          : { smsNote: "SMS not sent (check Twilio in .env.local)" });
      }
    } else if (!simulated) {
      await updateTiming(nodeId, { smsNote: "SMS skipped: one per 10 min per node" });
    }

    return NextResponse.json(await remember({
      alert: true,
      duplicateSuppressed: false,
      incidentId: incident.incident_id,
      nodeId,
      smokeValue,
      threshold,
      textsSent,
      status: "iot-smoke-incident-created",
      updatedAt: new Date().toISOString(),
    }));
  } catch (error) {
    console.error("IOT SMOKE ERROR:", error);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function GET(req: Request) {
  await pullFromEsp32();
  let nodeId = new URL(req.url).searchParams.get("nodeId")?.trim();

  if (!nodeId) {
    // No node given: follow whichever sensor reported most recently.
    const saved = { ...(await readSavedSmokeReadings()), ...Object.fromEntries(latestSmokeReadings) };
    const newest = Object.values(saved).sort((a, b) =>
      String(b.updatedAt).localeCompare(String(a.updatedAt))
    )[0];
    if (!newest) {
      return NextResponse.json({
        alert: false,
        nodeId: null,
        nodeNumber: null,
        smokeValue: null,
        threshold: SMOKE_ALERT_LEVEL,
        status: "waiting-for-esp32-reading",
        updatedAt: null,
      });
    }
    nodeId = newest.nodeId;
  }

  let latest = latestSmokeReadings.get(nodeId);

  if (!latest) {
    const savedReadings = await readSavedSmokeReadings();
    latest = savedReadings[nodeId];

    if (latest) {
      latestSmokeReadings.set(nodeId, latest);
    }
  }

  let nodeNumber: number | null = null;
  try {
    const { data: household } = await getServerSupabase()
      .from("households")
      .select("*")
      .eq("node_id", nodeId)
      .maybeSingle();
    nodeNumber = household?.node_number ?? null;
  } catch {
    nodeNumber = null;
  }

  if (!latest) {
    return NextResponse.json({
      alert: false,
      nodeId,
      nodeNumber,
      smokeValue: null,
      threshold: SMOKE_ALERT_LEVEL,
      status: "waiting-for-esp32-reading",
      updatedAt: null,
    });
  }

  // If the incident created by this reading was resolved / reset, stop showing an active alert.
  if (latest.alert && latest.incidentId) {
    try {
      const { data: incident } = await getServerSupabase()
        .from("incidents")
        .select("status")
        .eq("incident_id", latest.incidentId)
        .maybeSingle();

      if (!incident || incident.status !== "active") {
        return NextResponse.json({
          ...latest,
          nodeNumber,
          alert: false,
          status: "alert-resolved",
        });
      }
    } catch {
      // Keep showing the stored reading if the database cannot be reached.
    }
  }

  // The alert stays visible until the operator resolves it, even if the latest reading is normal again.
  const sensorAlerts = await sensorAlertsEnabled();
  if (!latest.alert) {
    try {
      const open = await activeIotIncident(nodeId);
      if (open) {
        return NextResponse.json({
          ...latest,
          nodeNumber,
          sensorAlerts,
          ...freshness(latest),
          alert: true,
          incidentId: open.incident_id,
          status: "alert-active-until-resolved",
        });
      }
    } catch {
      // ignore: show the plain reading
    }
  }

  return NextResponse.json({ ...latest, nodeNumber, sensorAlerts, ...freshness(latest) });
}

/** Tells the page whether the ESP32 is still sending (last reading within 15 s). */
function freshness(reading: LatestSmokeReading) {
  const ageSeconds = reading.updatedAt
    ? Math.round((Date.now() - new Date(reading.updatedAt).getTime()) / 1000)
    : null;
  return { ageSeconds, sensorOnline: ageSeconds !== null && ageSeconds <= 15 };
}
