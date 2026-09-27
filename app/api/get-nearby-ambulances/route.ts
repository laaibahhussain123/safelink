import { NextResponse } from "next/server";
import { getServerSupabase } from "@/app/lib/supabaseServer";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { distanceMeters } from "@/app/lib/geo";


type Ambulance = {
  name: string;
  hospital: string;
  phone: string;
  latitude: number;
  longitude: number;
  available: boolean;
};

export async function GET(req: Request) {
  const nodeId = new URL(req.url).searchParams.get("nodeId")?.trim();
  if (!nodeId) {
    return NextResponse.json({ error: "nodeId is required" }, { status: 400 });
  }

  const { data: household } = await getServerSupabase()
    .from("households")
    .select("latitude,longitude")
    .eq("node_id", nodeId)
    .single();

  if (!household) {
    return NextResponse.json({ error: "Node not found" }, { status: 404 });
  }

  const filePath = path.join(process.cwd(), "public", "data", "ambulances.json");
  const ambulances = JSON.parse(await readFile(filePath, "utf8")) as Ambulance[];

  const nearest = ambulances
    .filter((ambulance) => ambulance.available)
    .map((ambulance) => ({
      name: ambulance.name,
      hospital: ambulance.hospital,
      phone: ambulance.phone,
      distanceMeters: Math.round(distanceMeters(household, ambulance)),
    }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, 3);

  return NextResponse.json(nearest);
}
