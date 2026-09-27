import { NextResponse } from "next/server";
import { distanceMeters, metersPerDegreeLatitude, metersPerDegreeLongitude } from "@/app/lib/geo";
import { nearestAreaProfile } from "@/app/lib/simulationProfiles";
import { getServerSupabase } from "@/app/lib/supabaseServer";

type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

/** Supabase returns at most this many rows per request. */
const PAGE = 1000;

function getNumber(value: string | null) {
  if (value === null || value.trim() === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

async function nodesInBox(
  latitude: number,
  longitude: number,
  radiusDegrees: number,
  pages = 1
) {
  const rows: Household[] = [];
  for (let page = 0; page < pages; page += 1) {
    const { data, error } = await getServerSupabase()
      .from("households")
      .select("*")
      .gte("latitude", latitude - radiusDegrees)
      .lte("latitude", latitude + radiusDegrees)
      .gte("longitude", longitude - radiusDegrees)
      .lte("longitude", longitude + radiusDegrees)
      .order("node_id", { ascending: true })
      .range(page * PAGE, page * PAGE + PAGE - 1);

    if (error) throw error;
    rows.push(...((data ?? []) as Household[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

/**
 * Exact nearest node to a GPS point.
 * Searches a square box around the point and grows it until the closest node found is
 * guaranteed to be the true nearest (closer than the box edge). If a box is so dense that
 * Supabase truncates the result, it shrinks the box instead — so a dense city never gives
 * a "nearest" node from an arbitrary part of the table.
 */
async function findNearest(latitude: number, longitude: number) {
  const point = { latitude, longitude };
  let radius = 0.002; // ≈ 220 m
  let best: (Household & { distanceMeters: number }) | null = null;
  let grewFromSmaller = false;

  for (let attempt = 0; attempt < 16 && radius <= 2; attempt += 1) {
    let rows = await nodesInBox(latitude, longitude, radius);

    if (rows.length >= PAGE) {
      if (!grewFromSmaller && radius > 0.0002) {
        radius /= 3; // very dense area: look closer first
        continue;
      }
      // A smaller box had nothing close enough, so read this whole box page by page.
      rows = await nodesInBox(latitude, longitude, radius, 60);
    }

    for (const row of rows) {
      const d = distanceMeters(point, row);
      if (!best || d < best.distanceMeters) best = { ...row, distanceMeters: d };
    }

    const edgeMeters = Math.min(
      radius * metersPerDegreeLatitude(latitude),
      radius * metersPerDegreeLongitude(latitude)
    );

    if (best && best.distanceMeters <= edgeMeters) return best;
    radius *= 3;
    grewFromSmaller = true;
  }

  return best;
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const latitude = getNumber(params.get("latitude"));
  const longitude = getNumber(params.get("longitude"));

  if (
    latitude === undefined ||
    longitude === undefined ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  ) {
    return NextResponse.json({ error: "Valid latitude and longitude are required." }, { status: 400 });
  }

  try {
    const nearest = await findNearest(latitude, longitude);

    if (!nearest) {
      return NextResponse.json(
        { error: "No household nodes found near this location." },
        { status: 404 }
      );
    }

    let nodeNumber = nearest.node_number ?? null;
    if (!nodeNumber) {
      const { count } = await getServerSupabase()
        .from("households")
        .select("node_id", { count: "exact", head: true })
        .lte("node_id", nearest.node_id);
      nodeNumber = count ?? null;
    }

    return NextResponse.json(
      {
        node_id: nearest.node_id,
        node_number: nodeNumber,
        nodeNumber,
        latitude: nearest.latitude,
        longitude: nearest.longitude,
        area: nearestAreaProfile(nearest.latitude, nearest.longitude).area,
        distanceMeters: Math.round(nearest.distanceMeters),
        gpsLatitude: latitude,
        gpsLongitude: longitude,
        gpsArea: nearestAreaProfile(latitude, longitude).area,
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (error) {
    console.error("NEAREST HOUSEHOLD ERROR:", error);
    return NextResponse.json(
      { error: "Could not look up household nodes right now. Please try again." },
      { status: 503 }
    );
  }
}
