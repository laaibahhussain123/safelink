import { distanceMeters } from "./geo";

export type LatLng = { latitude: number; longitude: number };

export type RoadRoute = {
  /** [latitude, longitude] pairs ready for Leaflet. */
  positions: [number, number][];
  distanceMeters: number;
  durationSeconds?: number;
  /** true when road routing was unavailable and a straight line is returned instead. */
  approximate: boolean;
};

/** Tried in order: your own OSRM_BASE_URL, the OSRM demo server, then the FOSSGIS car router. */
const OSRM_SERVERS = [
  process.env.OSRM_BASE_URL?.replace(/\/$/, ""),
  "https://router.project-osrm.org",
  "https://routing.openstreetmap.de/routed-car",
].filter((url, i, all): url is string => Boolean(url) && all.indexOf(url) === i);
const SUCCESS_TTL_MS = 30 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;
const cache = new Map<string, { expires: number; route: RoadRoute }>();
const inflight = new Map<string, Promise<RoadRoute>>();

const key = (from: LatLng, to: LatLng) =>
  [from.latitude, from.longitude, to.latitude, to.longitude].map((v) => v.toFixed(5)).join(",");

function straightLine(from: LatLng, to: LatLng): RoadRoute {
  return {
    positions: [
      [from.latitude, from.longitude],
      [to.latitude, to.longitude],
    ],
    distanceMeters: Math.round(distanceMeters(from, to)),
    approximate: true,
  };
}

/** The public OSRM server rate-limits bursts, so at most 2 requests run at a time. */
let active = 0;
const waiting: (() => void)[] = [];
async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  try {
    return await task();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

async function requestOsrm(from: LatLng, to: LatLng): Promise<RoadRoute> {
  return withSlot(async () => {
    for (const server of OSRM_SERVERS) {
      const route = await requestOsrmOnce(server, from, to, 0);
      if (route) return route;
    }
    console.warn("Road routing unavailable on every server, using straight line.");
    return straightLine(from, to);
  });
}

async function requestOsrmOnce(server: string, from: LatLng, to: LatLng, attempt: number): Promise<RoadRoute | null> {
  const url = `${server}/route/v1/driving/${from.longitude},${from.latitude};${to.longitude},${to.latitude}?overview=full&geometries=geojson&alternatives=false`;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(12000), cache: "no-store" });
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
      return requestOsrmOnce(server, from, to, attempt + 1);
    }
    if (!response.ok) throw new Error(`OSRM HTTP ${response.status}`);

    const payload = await response.json();
    const route = payload?.routes?.[0];
    const coordinates: [number, number][] | undefined = route?.geometry?.coordinates;

    if (!Array.isArray(coordinates) || coordinates.length < 2 || typeof route.distance !== "number") {
      throw new Error("OSRM returned no route");
    }

    // Join the exact incident / facility points to the snapped road so the line starts and ends on the markers.
    const positions: [number, number][] = [
      [from.latitude, from.longitude],
      ...coordinates.map(([lng, lat]) => [lat, lng] as [number, number]),
      [to.latitude, to.longitude],
    ];

    return {
      positions,
      distanceMeters: Math.round(route.distance),
      durationSeconds: typeof route.duration === "number" ? Math.round(route.duration) : undefined,
      approximate: false,
    };
  } catch (error) {
    console.warn(`Routing via ${server} failed:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** Driving route between two points, cached in memory. Never throws. */
export async function getRoadRoute(from: LatLng, to: LatLng): Promise<RoadRoute> {
  const k = key(from, to);
  const cached = cache.get(k);
  if (cached && cached.expires > Date.now()) return cached.route;

  const pending = inflight.get(k);
  if (pending) return pending;

  const promise = requestOsrm(from, to).then((route) => {
    cache.set(k, {
      route,
      expires: Date.now() + (route.approximate ? FAILURE_TTL_MS : SUCCESS_TTL_MS),
    });
    inflight.delete(k);
    if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
    return route;
  });

  inflight.set(k, promise);
  return promise;
}
