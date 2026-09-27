import { NextResponse } from "next/server";
import { getServerSupabase } from "@/app/lib/supabaseServer";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { distanceMeters } from "@/app/lib/geo";


type PoliceFeature = {
  type: "Feature";
  properties?: {
    name?: string;
    phone?: string;
  };
  geometry?: {
    type: "Point";
    coordinates: [number, number];
  };
};

type PoliceCollection = {
  type: "FeatureCollection";
  features: PoliceFeature[];
};

const fallbackPoliceStations = [
  {
    name: "Jubilee Hills Police Station",
    phone: "100",
    latitude: 17.4304,
    longitude: 78.4081,
    area: "Jubilee Hills",
  },
  {
    name: "Banjara Hills Police Station",
    phone: "100",
    latitude: 17.4149,
    longitude: 78.4386,
    area: "Banjara Hills",
  },
  {
    name: "Madhapur Police Station",
    phone: "100",
    latitude: 17.4486,
    longitude: 78.3915,
    area: "Madhapur",
  },
];

async function routeDistanceMeters(
  origin: { latitude: number; longitude: number },
  station: { latitude: number; longitude: number }
) {
  const routeUrl = `https://router.project-osrm.org/route/v1/driving/${station.longitude},${station.latitude};${origin.longitude},${origin.latitude}?overview=false`;

  try {
    const response = await fetch(routeUrl, {
      signal: AbortSignal.timeout(3500),
    });
    const payload = await response.json();
    const distance = payload?.routes?.[0]?.distance;

    return typeof distance === "number" ? Math.round(distance) : null;
  } catch {
    return null;
  }
}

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

  const filePath = path.join(process.cwd(), "public", "data", "police_stations.geojson");
  const collection = JSON.parse(await readFile(filePath, "utf8")) as PoliceCollection;

  const stations = collection.features
    .filter((feature) => feature.geometry?.type === "Point")
    .map((feature) => {
      const [longitude, latitude] = feature.geometry!.coordinates;

      return {
        name: feature.properties?.name ?? "Police Station",
        phone: feature.properties?.phone ?? "",
        latitude,
        longitude,
        distanceMeters: Math.round(
          distanceMeters(household, { latitude, longitude })
        ),
      };
    });

  const sourceStations =
    stations.length > 0
      ? stations
      : fallbackPoliceStations.map((station) => ({
          name: station.name,
          phone: station.phone,
          latitude: station.latitude,
          longitude: station.longitude,
          distanceMeters: Math.round(distanceMeters(household, station)),
        }));

  const nearestByAir = sourceStations
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, 25);
  const nearestStations = await Promise.all(
    nearestByAir.map(async (station) => {
      const routeDistance = await routeDistanceMeters(household, station);

      return {
        name: station.name,
        phone: station.phone,
        distanceMeters: routeDistance ?? station.distanceMeters,
      };
    })
  );

  const sortedStations = nearestStations
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, 5);

  return NextResponse.json(sortedStations);
}
