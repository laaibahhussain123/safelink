import { NextResponse } from "next/server";
import { coordinateToCell } from "@/app/lib/geo";
import { localLines, type AlertType } from "@/app/lib/smsText";
import { errorMessage, getServerSupabase, jsonError } from "@/app/lib/supabaseServer";

/**
 * POST /api/integrations/alert — lets ANY existing security / fire system feed SafeLink, so a home
 * does not need our kit: a fire-alarm panel, a Home Assistant / Alexa routine, a CCTV with its own AI,
 * a third-party smoke detector hub, or a phone app.
 *
 * Header:  x-safelink-key: <INTEGRATION_API_KEY from .env.local>
 * Body:    { "nodeId": "<household node id>", "type": "fire" | "gas" | "intrusion" | "water",
 *            "source": "Home Assistant", "message"?: "Kitchen smoke detector", "severity"?: 1 | 2 | 3 }
 *
 * The alert then follows the same path as a SafeLink kit alert: incident on the control map,
 * resident alerts, responder dispatch, spread forecast, SMS (one per home + type per 10 min).
 * Only the ALERT is shared: no raw sensor data or video ever leaves the home's own system.
 */

const TYPES: AlertType[] = ["fire", "gas", "intrusion", "water"];
const TITLE: Record<AlertType, string> = {
  fire: "External Fire Alert",
  gas: "External Gas Alert",
  intrusion: "External Break-in Alert",
  water: "External Water Leak Alert",
};
const SMS_COOLDOWN_MS = 10 * 60 * 1000;
const lastSmsAt = new Map<string, number>();

/** true when Twilio accepted the SMS, otherwise the reason it was not sent. */
async function sendSms(body: string): Promise<true | string> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.TWILIO_ALERT_TO_NUMBER;
  if (!sid || !token || !from || !to) {
    const missing = [
      !sid && "TWILIO_ACCOUNT_SID",
      !token && "TWILIO_AUTH_TOKEN",
      !from && "TWILIO_FROM_NUMBER",
      !to && "TWILIO_ALERT_TO_NUMBER",
    ].filter(Boolean);
    console.warn("Integration SMS skipped: missing in .env.local ->", missing.join(", "));
    return `missing in .env.local: ${missing.join(", ")}`;
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
  });
  if (res.ok) return true;
  const detail = await res.text().catch(() => "");
  console.error("Integration SMS failed:", res.status, detail);
  let reason = `Twilio error ${res.status}`;
  try {
    const j = JSON.parse(detail);
    reason = `Twilio error ${j.code ?? res.status}: ${j.message ?? ""}`.trim();
  } catch {
    // keep the status-only reason
  }
  return reason;
}

export async function POST(req: Request) {
  const key = process.env.INTEGRATION_API_KEY?.trim();
  if (!key) return jsonError("Integrations are off: set INTEGRATION_API_KEY in .env.local.", 503);
  if (req.headers.get("x-safelink-key") !== key) return jsonError("Wrong or missing x-safelink-key.", 401);

  try {
    const body = await req.json().catch(() => ({}));
    const nodeId = String(body.nodeId ?? "").trim();
    const type = String(body.type ?? "").trim() as AlertType;
    const source = String(body.source ?? "External system").trim().slice(0, 60);
    const message = body.message ? String(body.message).slice(0, 300) : "";
    const severity = [1, 2, 3].includes(Number(body.severity)) ? Number(body.severity) : 2;
    if (!nodeId) return jsonError("nodeId is required.", 400);
    if (!TYPES.includes(type)) return jsonError(`type must be one of ${TYPES.join(", ")}.`, 400);

    const supabase = getServerSupabase();
    const { data: household } = await supabase
      .from("households")
      .select("node_id,node_number,latitude,longitude")
      .eq("node_id", nodeId)
      .maybeSingle();
    if (!household) return jsonError("Unknown nodeId: link this system to a SafeLink home first.", 404);

    // One open alert per home and type, like the kit.
    const { data: open } = await supabase
      .from("incidents")
      .select("incident_id")
      .eq("origin_node_id", nodeId)
      .eq("status", "active")
      .eq("incident_type", type)
      .limit(1)
      .maybeSingle();
    if (open) return NextResponse.json({ ok: true, duplicate: true, incidentId: open.incident_id });

    const { data: incident, error } = await supabase
      .from("incidents")
      .insert({
        origin_node_id: nodeId,
        title: `${TITLE[type]} (${source})`,
        description: message || `${source} reported a ${type} alert.`,
        incident_type: type,
        severity,
        status: "active",
        started_at: new Date().toISOString(),
      })
      .select()
      .single();
    if (error || !incident) throw error ?? new Error("Incident insert failed");

    if (type === "fire" || type === "gas") {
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

    let smsSent = false;
    let smsNote: string | undefined;
    const smsKey = `${nodeId}:${type}`;
    const waitMs = SMS_COOLDOWN_MS - (Date.now() - (lastSmsAt.get(smsKey) ?? 0));
    if (waitMs <= 0) {
      const label = household.node_number ? `Node ${household.node_number}` : `Node ${nodeId.slice(0, 8)}`;
      const result = await sendSms(
        `SafeLink ${TITLE[type].toUpperCase()} from ${source} at ${label}. Check the area immediately.` +
          localLines(type, label)
      );
      if (result === true) {
        smsSent = true;
        lastSmsAt.set(smsKey, Date.now()); // the 10-minute limit only starts after a real SMS
      } else {
        smsNote = result;
      }
    } else {
      smsNote = `skipped: one SMS per home and type every 10 min (${Math.ceil(waitMs / 60000)} min left)`;
    }

    return NextResponse.json({ ok: true, incidentId: incident.incident_id, smsSent, ...(smsNote ? { smsNote } : {}) });
  } catch (error) {
    console.error("INTEGRATION ALERT ERROR:", error);
    return jsonError(`Integration alert failed: ${errorMessage(error)}`);
  }
}
