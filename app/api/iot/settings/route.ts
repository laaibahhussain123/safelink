import { NextResponse } from "next/server";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { requireOperator } from "@/app/lib/supabaseServer";

const settingsPath = path.join(process.cwd(), "data", "iot-settings.json");

async function read() {
  try {
    const saved = JSON.parse(await readFile(settingsPath, "utf8"));
    return { sensorAlerts: saved.sensorAlerts !== false };
  } catch {
    return { sensorAlerts: true };
  }
}

export async function GET() {
  return NextResponse.json(await read());
}

/** Body: { sensorAlerts: boolean } — turn real-sensor alerts on/off (operator only). */
export async function POST(req: Request) {
  const denied = await requireOperator(req);
  if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  const next = { sensorAlerts: body.sensorAlerts !== false };
  await mkdir(path.dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(next, null, 2));
  return NextResponse.json(next);
}
