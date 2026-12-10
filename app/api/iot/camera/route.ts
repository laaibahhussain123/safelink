import { readFile } from "node:fs/promises";
import path from "node:path";

const snapshotDir = path.join(process.cwd(), "data", "snapshots");

/**
 * GET /api/iot/camera                 -> latest alert photo (data/snapshots/latest.jpg)
 * GET /api/iot/camera?incident=<id>   -> photo taken when that incident was raised
 * GET /api/iot/camera?live=1          -> fresh photo straight from the ESP32-CAM
 */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const headers = { "Content-Type": "image/jpeg", "Cache-Control": "no-store" };

  if (params.get("live")) {
    const base = process.env.CAMERA_URL?.trim().replace(/\/$/, "");
    if (!base) return new Response("CAMERA_URL not set", { status: 404 });
    try {
      const res = await fetch(`${base}/capture`, { signal: AbortSignal.timeout(4000), cache: "no-store" });
      if (!res.ok) return new Response("Camera error", { status: 502 });
      return new Response(await res.arrayBuffer(), { headers });
    } catch {
      return new Response("Camera unreachable", { status: 504 });
    }
  }

  const id = (params.get("incident") ?? "latest").replace(/[^a-zA-Z0-9-]/g, "");
  try {
    return new Response(new Uint8Array(await readFile(path.join(snapshotDir, `${id}.jpg`))), { headers });
  } catch {
    return new Response("No photo yet", { status: 404 });
  }
}
