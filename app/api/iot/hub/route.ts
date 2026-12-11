import { NextResponse } from "next/server";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cameraNodeId } from "@/app/lib/cameraConsent";
import { getOrRecoverProfile } from "@/app/lib/residentProfile";
import { getRequestUser, isResidentAccount, jsonError } from "@/app/lib/supabaseServer";

/**
 * Relay between the resident's dashboard and the Python home hub (scripts/home_hub.py).
 * Face codes never pass through here: only commands ("enrol Jaisika") and the hub's status (names only).
 *
 * Resident (Bearer login, own home):
 *   GET  /api/iot/hub                     -> { online, members, message }
 *   POST /api/iot/hub { action: "enroll" | "forget", name }
 * Hub (header x-safelink-key: INTEGRATION_API_KEY):
 *   GET  /api/iot/hub?nodeId=<id>&hub=1   -> { commands } (and marks the hub online)
 *   POST /api/iot/hub { nodeId, members: [{ name, shots }], message }
 */

type Command = { id: string; action: "enroll" | "forget"; name: string; at: string };
type HubState = {
  commands: Command[];
  members: { name: string; shots: number }[];
  message: string;
  lastSeen: string | null;
};

const file = path.join(process.cwd(), "data", "hub.json");

/** Latest picture analysis from the hub (boxes + summary), kept in memory only. */
type HubView = {
  boxes: { label: string; score: number; x: number; y: number; w: number; h: number; kind: string }[];
  w: number;
  h: number;
  summary: string;
  suspicious: boolean;
  at: number;
};
const views = new Map<string, HubView>();
const EMPTY: HubState = { commands: [], members: [], message: "", lastSeen: null };

async function readAll(): Promise<Record<string, HubState>> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return {};
  }
}
async function writeAll(all: Record<string, HubState>) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(all, null, 2));
}

function isHub(req: Request) {
  const key = process.env.INTEGRATION_API_KEY?.trim();
  return Boolean(key && req.headers.get("x-safelink-key") === key);
}

// The dashboard asks for hub boxes 4x a second; remember who a login token belongs to for a minute
// instead of asking Supabase every time.
const residentCache = new Map<string, { nodeId: string | null; at: number }>();

async function residentHome(req: Request) {
  const token = req.headers.get("authorization") ?? "";
  const hit = token ? residentCache.get(token) : undefined;
  if (hit && Date.now() - hit.at < 60000) return hit.nodeId;
  const nodeId = await lookupResidentHome(req);
  if (token) {
    if (residentCache.size > 200) residentCache.clear();
    residentCache.set(token, { nodeId, at: Date.now() });
  }
  return nodeId;
}

async function lookupResidentHome(req: Request) {
  const user = await getRequestUser(req);
  if (!user || !isResidentAccount(user)) return null;
  const profile = await getOrRecoverProfile(user);
  const nodeId = profile?.node_id as string | undefined;
  if (!nodeId) return null;
  const camNode = cameraNodeId();
  return !camNode || camNode === nodeId ? nodeId : null;
}

const online = (s: HubState, nodeId: string) =>
  Boolean(
    (s.lastSeen && Date.now() - new Date(s.lastSeen).getTime() < 15000) ||
      Date.now() - (views.get(nodeId)?.at ?? 0) < 15000
  );

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const all = await readAll();

  if (isHub(req) && params.get("hub")) {
    const nodeId = params.get("nodeId")?.trim();
    if (!nodeId) return jsonError("nodeId is required.", 400);
    const state = { ...EMPTY, ...(all[nodeId] ?? {}) };
    const commands = state.commands;
    all[nodeId] = { ...state, commands: [], lastSeen: new Date().toISOString() };
    await writeAll(all);
    return NextResponse.json({ commands });
  }

  const nodeId = await residentHome(req);
  if (!nodeId) return jsonError("Log in as the resident of the home with the camera.", 401);
  const state = { ...EMPTY, ...(all[nodeId] ?? {}) };
  return NextResponse.json(
    {
      online: online(state, nodeId),
      members: state.members,
      message: state.message,
      pending: state.commands.length,
      view: Date.now() - (views.get(nodeId)?.at ?? 0) < 5000 ? views.get(nodeId) : null,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const all = await readAll();

  if (isHub(req)) {
    const nodeId = String(body.nodeId ?? "").trim();
    if (!nodeId) return jsonError("nodeId is required.", 400);
    // Frequent "what I see" updates stay in memory (no disk write every second).
    if (body.view && body.members === undefined && body.message === undefined) {
      const v = body.view;
      views.set(nodeId, {
        boxes: Array.isArray(v.boxes) ? v.boxes.slice(0, 30) : [],
        w: Number(v.w) || 1,
        h: Number(v.h) || 1,
        summary: String(v.summary ?? "").slice(0, 200),
        suspicious: Boolean(v.suspicious),
        at: Date.now(),
      });
      return NextResponse.json({ ok: true });
    }
    const state = { ...EMPTY, ...(all[nodeId] ?? {}) };
    const members = Array.isArray(body.members)
      ? body.members
          .map((m: { name?: unknown; shots?: unknown }) => ({ name: String(m.name ?? "").slice(0, 40), shots: Number(m.shots) || 0 }))
          .filter((m: { name: string }) => m.name)
      : state.members;
    const message = body.message === undefined ? state.message : String(body.message).slice(0, 160);
    all[nodeId] = { ...state, members, message, lastSeen: new Date().toISOString() };
    await writeAll(all);
    return NextResponse.json({ ok: true });
  }

  const nodeId = await residentHome(req);
  if (!nodeId) return jsonError("Log in as the resident of the home with the camera.", 401);
  const action = body.action === "forget" ? "forget" : body.action === "enroll" ? "enroll" : null;
  const name = String(body.name ?? "").trim().slice(0, 40);
  if (!action || !name) return jsonError("action (enroll | forget) and name are required.", 400);
  const state = { ...EMPTY, ...(all[nodeId] ?? {}) };
  const command: Command = { id: `${Date.now()}`, action, name, at: new Date().toISOString() };
  all[nodeId] = {
    ...state,
    commands: [...state.commands, command],
    message: action === "enroll" ? `Waiting for the hub to enrol ${name}…` : `Removing ${name}…`,
  };
  await writeAll(all);
  return NextResponse.json({ ok: true, queued: command });
}
