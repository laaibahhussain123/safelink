import { readFile } from "node:fs/promises";
import path from "node:path";
import { distanceMeters } from "./geo";
import { nearestAreaProfile } from "./simulationProfiles";

export type FacilityKind = "hospital" | "fire_station" | "ambulance" | "police_station";

export type Facility = {
  id: string;
  name: string;
  kind: FacilityKind;
  latitude: number;
  longitude: number;
  phone?: string;
  emergency?: boolean;
  area?: string;
  hospital?: string;
};

type GeoJsonFeature = {
  id?: string;
  properties?: Record<string, string>;
  geometry?: { type?: string; coordinates?: number[] };
};

let cached: Promise<Facility[]> | null = null;

const FALLBACK_POLICE: Facility[] = [
  { id: "fallback-jubilee-hills-police", name: "Jubilee Hills Police Station", kind: "police_station", latitude: 17.4304, longitude: 78.4081, phone: "100", emergency: true },
  { id: "fallback-banjara-hills-police", name: "Banjara Hills Police Station", kind: "police_station", latitude: 17.4149, longitude: 78.4386, phone: "100", emergency: true },
  { id: "fallback-madhapur-police", name: "Madhapur Police Station", kind: "police_station", latitude: 17.4486, longitude: 78.3915, phone: "100", emergency: true },
];

async function readJson<T>(...segments: string[]): Promise<T> {
  return JSON.parse(await readFile(path.join(process.cwd(), "public", "data", ...segments), "utf8")) as T;
}

async function load(): Promise<Facility[]> {
  const facilities: Facility[] = [];

  const geo = await readJson<{ features?: GeoJsonFeature[] }>("hospitals_firestations.geojson");
  for (const feature of geo.features ?? []) {
    const props = feature.properties ?? {};
    const coords = feature.geometry?.coordinates ?? [];
    const amenity = props.amenity;
    if (feature.geometry?.type !== "Point" || coords.length < 2) continue;
    if (amenity !== "hospital" && amenity !== "fire_station") continue;

    facilities.push({
      id: feature.id ?? props["@id"] ?? `${amenity}-${coords.join(",")}`,
      name: props.name || (amenity === "hospital" ? "Unnamed hospital" : "Unnamed fire station"),
      kind: amenity,
      latitude: coords[1],
      longitude: coords[0],
      phone:
        props.phone ||
        props["contact:phone"] ||
        props.emergency_telephone_code ||
        (amenity === "fire_station" ? "101" : ""),
      emergency: props.emergency === "yes",
    });
  }

  const police = await readJson<{ features?: GeoJsonFeature[] }>("police_stations.geojson");
  const policeStations = (police.features ?? [])
    .filter((f) => f.geometry?.type === "Point" && (f.geometry.coordinates?.length ?? 0) >= 2)
    .map((f, index) => {
      const [longitude, latitude] = f.geometry!.coordinates!;
      return {
        id: `police-${index}-${longitude},${latitude}`,
        name: f.properties?.name ?? "Police Station",
        kind: "police_station" as const,
        latitude,
        longitude,
        phone: f.properties?.phone || "100",
        emergency: true,
      };
    });
  facilities.push(...(policeStations.length > 0 ? policeStations : FALLBACK_POLICE));

  const ambulances = await readJson<
    { name: string; hospital: string; phone: string; latitude: number; longitude: number; available: boolean }[]
  >("ambulances.json");
  for (const ambulance of ambulances) {
    if (!ambulance.available) continue;
    facilities.push({
      id: `ambulance-${ambulance.name}`,
      name: ambulance.name,
      kind: "ambulance",
      latitude: ambulance.latitude,
      longitude: ambulance.longitude,
      phone: ambulance.phone,
      hospital: ambulance.hospital,
      emergency: true,
    });
  }

  for (const facility of facilities) {
    facility.area = nearestAreaProfile(facility.latitude, facility.longitude).area;
  }

  return facilities;
}

export function loadFacilities() {
  if (!cached) {
    cached = load().catch((error) => {
      cached = null;
      throw error;
    });
  }
  return cached;
}

/** Nearest facilities of one kind by straight-line distance. */
export async function nearestFacilities(
  kind: FacilityKind,
  origin: { latitude: number; longitude: number },
  count = 3
) {
  const facilities = await loadFacilities();
  return facilities
    .filter((facility) => facility.kind === kind)
    .map((facility) => ({ ...facility, distanceMeters: Math.round(distanceMeters(origin, facility)) }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, count);
}
