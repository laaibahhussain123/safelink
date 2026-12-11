import { NextResponse } from "next/server";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cameraNodeId, cameraSnapshotPath, getConsent, liveShared, updateConsent } from "@/app/lib/cameraConsent";
import { getOrRecoverProfile } from "@/app/lib/residentProfile";
import { getRequestUser, getServerSupabase, isResidentAccount, jsonError } from "@/app/lib/supabaseServer";

const snapshotDir = path.join(process.cwd(), "data", "snapshots");

/**
 * GET  /api/iot/camera                 -> latest alert photo (data/snapshots/latest.jpg)
 * GET  /api/iot/camera?incident=<id>   -> photo taken for that incident
 * GET  /api/iot/camera?live=1          -> fresh frame from the ESP32-CAM. PRIVATE: allowed only for the
 *                                         home's own resident (Bearer token), or for the control room while
 *                                         the resident has pressed "Share live view".
 * GET  /api/iot/camera?consent=<nodeId> -> { shareUntil, away, lastSuspicious, shared } for that home
 * POST /api/iot/camera  (resident only, their own home)
 *        { action: "share", minutes }   share live view with the control room for N minutes
 *        { action: "stop" }             stop sharing now
 *        { action: "away", on }         Away mode on/off
 *        { action: "suspicious", image: "data:image/jpeg;base64,...", summary } -> alert + photo to operators
 * The Python home hub may also send { action: "suspicious", nodeId, image, summary } with header
 * x-safelink-key: <INTEGRATION_API_KEY>  (and nothing else).
 */

async function residentHome(req: Request) {
  const user = await getRequestUser(req);
  if (!user || !isResidentAccount(user)) return null;
  const profile = await getOrRecoverProfile(user);
  if (!profile?.node_id) return null;
  return profile.node_id as string;
}

async function freshFrame() {
  const base = process.env.CAMERA_URL?.trim().replace(/\/$/, "");
  if (!base) return new Response("CAMERA_URL not set", { status: 404 });
  try {
    const res = await fetch(`${base}${cameraSnapshotPath()}`, { signal: AbortSignal.timeout(4000), cache: "no-store" });
    if (!res.ok) return new Response("Camera error", { status: 502 });
    return new Response(await res.arrayBuffer(), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  } catch {
    return new Response("Camera unreachable", { status: 504 });
  }
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;

  const consentFor = params.get("consent");
  if (consentFor) {
    const consent = await getConsent(consentFor);
    return NextResponse.json({ ...consent, shared: liveShared(consent) }, { headers: { "Cache-Control": "no-store" } });
  }

  if (params.get("live")) {
    const camNode = cameraNodeId();
    const home = await residentHome(req);
    const ownResident = Boolean(home && (!camNode || home === camNode));
    const shared = camNode ? liveShared(await getConsent(camNode)) : false;
    if (!ownResident && !shared) {
      return new Response("Live view is private: the resident has not shared it.", { status: 403 });
    }
    return freshFrame();
  }

  const id = (params.get("incident") ?? "latest").replace(/[^a-zA-Z0-9-]/g, "");
  try {
    return new Response(new Uint8Array(await readFile(path.join(snapshotDir, `${id}.jpg`))), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  } catch {
    return new Response("No photo yet", { status: 404 });
  }
}

const lastSuspiciousAt = new Map<string, number>();

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));

  // The Python home hub (scripts/home_hub.py) sends suspicious photos with the integration key.
  const hubKey = process.env.INTEGRATION_API_KEY?.trim();
  const fromHub = Boolean(hubKey && req.headers.get("x-safelink-key") === hubKey);
  if (fromHub && body.action !== "suspicious") return jsonError("The home hub may only send suspicious photos.", 403);

  const nodeId = fromHub ? String(body.nodeId ?? "").trim() : await residentHome(req);
  if (!nodeId) return jsonError(fromHub ? "nodeId is required." : "Log in as the resident of this home.", fromHub ? 400 : 401);
  const camNode = cameraNodeId();
  if (camNode && camNode !== nodeId) return jsonError("No SafeLink camera is linked to your home.", 403);

  if (body.action === "share") {
    const minutes = Math.min(120, Math.max(1, Number(body.minutes) || 30));
    const until = new Date(Date.now() + minutes * 60000).toISOString();
    return NextResponse.json(await updateConsent(nodeId, { shareUntil: until }));
  }
  if (body.action === "stop") {
    return NextResponse.json(await updateConsent(nodeId, { shareUntil: null }));
  }
  if (body.action === "away") {
    return NextResponse.json(await updateConsent(nodeId, { away: Boolean(body.on) }));
  }

  if (body.action === "suspicious") {
    if (Date.now() - (lastSuspiciousAt.get(nodeId) ?? 0) < 30000) {
      return NextResponse.json({ ok: true, skipped: "one suspicious photo per 30 s" });
    }
    const match = String(body.image ?? "").match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return jsonError("image must be a JPEG data URL.", 400);
    const jpg = Buffer.from(match[1], "base64");
    if (jpg.length > 2_000_000) return jsonError("image too large.", 413);
    lastSuspiciousAt.set(nodeId, Date.now());
    const summary = String(body.summary ?? "Person seen").slice(0, 120);

    const supabase = getServerSupabase();
    const title = "AI Suspicious Activity";
    const { data: open } = await supabase
      .from("incidents")
      .select("incident_id")
      .eq("origin_node_id", nodeId)
      .eq("status", "active")
      .eq("title", title)
      .limit(1)
      .maybeSingle();

    let incidentId = open?.incident_id as string | undefined;
    if (!incidentId) {
      const { data: incident, error } = await supabase
        .from("incidents")
        .insert({
          origin_node_id: nodeId,
          title,
          description: `${fromHub ? "Home hub AI (Python)" : "Resident's on-device AI"} flagged this while Away mode was on: ${summary}. Photo attached.`,
          incident_type: "intrusion",
          severity: 2,
          status: "active",
          started_at: new Date().toISOString(),
        })
        .select("incident_id")
        .single();
      if (error || !incident) return jsonError(`Could not raise the alert: ${error?.message ?? "unknown"}`);
      incidentId = incident.incident_id as string;
      await supabase.from("alerts").insert({ incident_id: incidentId, node_id: nodeId, confirmed: true });
    }

    await mkdir(snapshotDir, { recursive: true });
    await writeFile(path.join(snapshotDir, `${incidentId}.jpg`), jpg);
    await writeFile(path.join(snapshotDir, "latest.jpg"), jpg);
    const at = new Date().toISOString();
    await updateConsent(nodeId, { lastSuspicious: { at, incidentId, summary } });
    return NextResponse.json({ ok: true, incidentId, at });
  }

  return jsonError("Unknown action.", 400);
}
