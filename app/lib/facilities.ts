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

/** Optional all-Hyderabad export from Overpass Turbo (hospitals, fire stations, police). */
async function readCityFacilities() {
  try {
    return await readJson<{ features?: GeoJsonFeature[] }>("hyd_facilities.geojson");
  } catch {
    return null;
  }
}

function pointOf(feature: GeoJsonFeature) {
  const g = feature.geometry;
  if (g?.type === "Point" && (g.coordinates?.length ?? 0) >= 2) return g.coordinates as number[];
  return null;
}

/** Skip stations the public can't use: air force / army / airport / private ones (no road route either). */
/** Closed military / airport grounds in Hyderabad (south, west, north, east). Stations inside them are not public. */
const CLOSED_AREAS = [
  [17.535, 78.505, 17.575, 78.545], // Hakimpet Air Force Station
];

function insideClosedArea(lat: number, lon: number) {
  return CLOSED_AREAS.some(([s, w, n, e]) => lat >= s && lat <= n && lon >= w && lon <= e);
}

function notForPublic(props: Record<string, string>, coords?: number[]) {
  if (coords && coords.length >= 2 && insideClosedArea(coords[1], coords[0])) return true;
  if (["private", "no", "military", "restricted"].includes(String(props.access ?? "").toLowerCase())) return true;
  if (props.military || props.landuse === "military") return true;
  const text = `${props.name ?? ""} ${props.operator ?? ""} ${props["operator:type"] ?? ""}`;
  return /air ?force|\biaf\b|army|military|defen[cs]e|cantonment board|airport|aerodrome|\bmilitary\b/i.test(text);
}

/**
 * Official fire stations (Telangana Fire Services, via data.telangana.gov.in / OpenCity KML).
 * Drop the KML at public/data/hyd_fire_stations.kml; every <Placemark> with a Point becomes a station.
 */
async function readOfficialKml(file: string, kind: "fire_station" | "hospital"): Promise<Facility[]> {
  let kml = "";
  try {
    kml = await readFile(path.join(process.cwd(), "public", "data", file), "utf8");
  } catch {
    return [];
  }
  const decode = (t: string) =>
    t.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const stations: Facility[] = [];
  for (const [index, block] of [...kml.matchAll(/<Placemark[\s\S]*?<\/Placemark>/gi)].map((m) => m[0]).entries()) {
    const coords = block.match(/<coordinates>\s*([-\d.]+)\s*,\s*([-\d.]+)/i);
    if (!coords) continue;
    const longitude = Number(coords[1]);
    const latitude = Number(coords[2]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    // Name: <name>, else a SimpleData field like "Name"/"Station", else the ward ("100-SANATH NAGAR" -> "Sanath Nagar").
    const fields = Object.fromEntries(
      [...block.matchAll(/<SimpleData\s+name="([^"]+)"\s*>([\s\S]*?)<\/SimpleData>/gi)].map((m) => [m[1], decode(m[2])])
    );
    const fieldName = Object.entries(fields).find(
      ([k, v]) => /name|station/i.test(k) && !/ward|circle|zone|district/i.test(k) && v
    )?.[1];
    const ward = Object.entries(fields).find(([k, v]) => /ward/i.test(k) && v)?.[1]?.replace(/^\d+\s*-\s*/, "");
    const titleCase = (t: string) => t.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    const rawName = decode(block.match(/<name>([\s\S]*?)<\/name>/i)?.[1] ?? "") || fieldName || (ward ? titleCase(ward) : "");
    const name =
      kind === "fire_station"
        ? rawName ? (/fire/i.test(rawName) ? rawName : `${rawName} Fire Station`) : "Fire Station"
        : rawName || "Hospital";
    stations.push({
      id: `official-${kind}-${index}`,
      name,
      kind,
      latitude,
      longitude,
      phone: kind === "fire_station" ? "101" : "108",
      emergency: true,
    });
  }
  return stations;
}

/** UTM (WGS84, northern hemisphere) easting/northing -> [lon, lat]. Telangana's files use EPSG:32644 (zone 44N). */
function utmToLonLat(easting: number, northing: number, zone: number): [number, number] {
  const a = 6378137;
  const f = 1 / 298.257223563;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const x = easting - 500000;
  const m = northing / k0;
  const mu = m / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 =
    mu +
    ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) +
    ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu) +
    ((151 * e1 ** 3) / 96) * Math.sin(6 * mu);
  const n1 = a / Math.sqrt(1 - e2 * Math.sin(phi1) ** 2);
  const t1 = Math.tan(phi1) ** 2;
  const c1 = ep2 * Math.cos(phi1) ** 2;
  const r1 = (a * (1 - e2)) / (1 - e2 * Math.sin(phi1) ** 2) ** 1.5;
  const d = x / (n1 * k0);
  const lat =
    phi1 -
    ((n1 * Math.tan(phi1)) / r1) *
      ((d * d) / 2 -
        ((5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * ep2) * d ** 4) / 24 +
        ((61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * ep2 - 3 * c1 * c1) * d ** 6) / 720);
  const lon =
    (d - ((1 + 2 * t1 + c1) * d ** 3) / 6 + ((5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * ep2 + 24 * t1 * t1) * d ** 5) / 120) /
    Math.cos(phi1);
  return [((zone - 1) * 6 - 180 + 3) + (lon * 180) / Math.PI, (lat * 180) / Math.PI];
}

/** Official police stations GeoJSON (OpenCity / Govt of Telangana) at public/data/hyd_police_official.geojson */
async function readOfficialPolice(): Promise<Facility[]> {
  // State file (districts / suburbs) + city file (Hyderabad commissionerate). Either may be missing.
  const all: Facility[] = [];
  for (const file of ["hyd_police_official.geojson", "hyd_police_city.geojson"]) {
    for (const station of await readPoliceFile(file)) {
      if (!all.some((s) => distanceMeters(s, station) < 150)) all.push(station);
    }
  }
  return all;
}

async function readPoliceFile(file: string): Promise<Facility[]> {
  let geo: { features?: GeoJsonFeature[]; crs?: { properties?: { name?: string } } } | null = null;
  try {
    geo = await readJson<{ features?: GeoJsonFeature[]; crs?: { properties?: { name?: string } } }>(file);
  } catch {
    return [];
  }
  const utmZone = Number(String(geo?.crs?.properties?.name ?? "").match(/326(\d\d)\b/)?.[1] ?? 0);
  const out: Facility[] = [];
  for (const [index, f] of (geo?.features ?? []).entries()) {
    const g = f.geometry as { type?: string; coordinates?: unknown } | undefined;
    let point: number[] | null = null;
    if (g?.type === "Point") point = g.coordinates as number[];
    else if (g?.type === "MultiPoint") point = (g.coordinates as number[][])[0];
    else if (g?.type === "Polygon" || g?.type === "MultiPolygon") {
      const ring = (g.type === "Polygon" ? (g.coordinates as number[][][])[0] : (g.coordinates as number[][][][])[0][0]) ?? [];
      if (ring.length) point = [ring.reduce((a, c) => a + c[0], 0) / ring.length, ring.reduce((a, c) => a + c[1], 0) / ring.length];
    }
    if (!point || point.length < 2) continue;
    if (utmZone || Math.abs(Number(point[0])) > 180) point = utmToLonLat(Number(point[0]), Number(point[1]), utmZone || 44);
    const props = (f.properties ?? {}) as Record<string, unknown>;
    const lat = Number(point[1]);
    const lon = Number(point[0]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < 17.0 || lat > 17.8 || lon < 78.0 || lon > 78.9) continue; // Telangana file: keep Hyderabad area only
    const nameKey =
      Object.keys(props).find((k) => /name_of_the_property/i.test(k) && props[k]) ??
      Object.keys(props).find((k) => /name|station|ps_?nm|^ps$/i.test(k) && !/district|zone|division|circle|commiss|mandal/i.test(k) && props[k]);
    const raw = nameKey ? String(props[nameKey]).replace(/_/g, " ").trim() : "";
    // The state file also lists quarters, messes, HQs and offices: keep only actual police stations.
    const isStation = /police station|\bp\.?s\.?\b/i.test(raw);
    if (raw && !isStation && /quarter|qrtr|qtrs|mess|head ?quarter|\bhq\b|camp|\bdpo\b|\bsp\b|lines|barrack|training|office|guest house|residence|godown|store/i.test(raw)) continue;
    out.push({
      id: `official-police-${file}-${index}`,
      name: raw ? (/police|\bps\b|p\.s/i.test(raw) ? raw : `${raw} Police Station`) : "Police Station",
      kind: "police_station",
      latitude: lat,
      longitude: lon,
      phone: "100",
      emergency: true,
    });
  }
  return out;
}

async function load(): Promise<Facility[]> {
  const facilities: Facility[] = [];
  const city = await readCityFacilities();

  const geo = city ?? (await readJson<{ features?: GeoJsonFeature[] }>("hospitals_firestations.geojson"));
  for (const feature of geo.features ?? []) {
    const props = feature.properties ?? {};
    const coords = pointOf(feature) ?? [];
    const amenity = props.amenity;
    if (coords.length < 2) continue;
    if (amenity !== "hospital" && amenity !== "fire_station") continue;
    if (notForPublic(props, coords)) continue;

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

  // Official lists win; an OSM entry of the same kind within the radius is the same place.
  const mergeOfficial = (official: Facility[], radius: number) => {
    if (!official.length) return;
    const kind = official[0].kind;
    for (let i = facilities.length - 1; i >= 0; i--) {
      const f = facilities[i];
      if (f.kind === kind && official.some((o) => distanceMeters(o, f) < radius)) facilities.splice(i, 1);
    }
    facilities.push(...official);
  };
  mergeOfficial(await readOfficialKml("hyd_fire_stations.kml", "fire_station"), 400);
  mergeOfficial(await readOfficialKml("hyd_hospitals_official.kml", "hospital"), 150);

  const cityPolice = (city?.features ?? []).filter(
    (f) => f.properties?.amenity === "police" && !notForPublic(f.properties ?? {}, pointOf(f) ?? undefined)
  );
  const police = cityPolice.length
    ? { features: cityPolice }
    : await readJson<{ features?: GeoJsonFeature[] }>("police_stations.geojson");
  const policeStations = (police.features ?? [])
    .filter((f) => pointOf(f) !== null)
    .map((f, index) => {
      const [longitude, latitude] = f.geometry!.coordinates!;
      return {
        id: `police-${index}-${longitude},${latitude}`,
        name: f.properties?.name || "Police Station",
        kind: "police_station" as const,
        latitude,
        longitude,
        phone: f.properties?.phone || "100",
        emergency: true,
      };
    });
  const officialPolice = await readOfficialPolice();
  if (officialPolice.length) {
    // Official list first; keep OSM ones only where no official station is within 300 m.
    facilities.push(...officialPolice, ...policeStations.filter((p) => !officialPolice.some((o) => distanceMeters(o, p) < 300)));
  } else {
    facilities.push(...(policeStations.length > 0 ? policeStations : FALLBACK_POLICE));
  }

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
