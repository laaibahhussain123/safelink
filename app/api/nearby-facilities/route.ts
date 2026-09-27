import { NextResponse } from "next/server";
import { nearestFacilities } from "@/app/lib/facilities";

/** Nearest hospitals / fire station / police station / ambulance to a point (straight-line). */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const latitude = Number(params.get("latitude"));
  const longitude = Number(params.get("longitude"));

  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    return NextResponse.json({ error: "latitude and longitude are required" }, { status: 400 });
  }

  const origin = { latitude, longitude };
  const [hospitals, fireStations, police, ambulances] = await Promise.all([
    nearestFacilities("hospital", origin, 2),
    nearestFacilities("fire_station", origin, 1),
    nearestFacilities("police_station", origin, 1),
    nearestFacilities("ambulance", origin, 1),
  ]);

  return NextResponse.json([...hospitals, ...fireStations, ...police, ...ambulances], {
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
