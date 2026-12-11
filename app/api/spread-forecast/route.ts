import { NextResponse } from "next/server";
import { metersPerDegreeLatitude, metersPerDegreeLongitude } from "@/app/lib/geo";
import { fetchActiveIncidents, fetchHouseholdsByIds } from "@/app/lib/simulationState";
import { errorMessage, getServerSupabase, jsonError } from "@/app/lib/supabaseServer";
import { hamadaRos, lpgPpmToGm3, plumeConcentration, plumeOutline, stabilityClass } from "@/app/lib/spreadModels";

/**
 * GET /api/spread-forecast
 * Read-only forecast for every active fire / gas incident (IoT or manual). It never writes to the
 * database, so the existing risk grid, alerts, SMS and kit flow are untouched.
 *   fire -> Hamada urban fire spread (FireBench port): which houses the fire reaches, and when
 *   gas  -> Gaussian plume: wind-shaped gas zone, houses inside it
 * Wind is live from Open-Meteo (free, no key).
 */

type Wind = { speed: number; fromDeg: number; isDay: boolean; source: "live" | "assumed"; fetchedAt: number };

const WIND_CACHE_MS = 10 * 60 * 1000;
const windCache = new Map<string, Wind>();

async function getWind(lat: number, lon: number): Promise<Wind> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = windCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < WIND_CACHE_MS) return cached;
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=wind_speed_10m,wind_direction_10m,is_day&wind_speed_unit=ms`;
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
    const cur = (await res.json()).current;
    const wind: Wind = {
      speed: Number(cur.wind_speed_10m) || 0,
      fromDeg: Number(cur.wind_direction_10m) || 0,
      isDay: cur.is_day === 1,
      source: "live",
      fetchedAt: Date.now(),
    };
    windCache.set(key, wind);
    return wind;
  } catch (error) {
    console.warn("Wind lookup failed, using assumed wind:", errorMessage(error));
    const hour = new Date().getUTCHours() + 5.5; // IST
    return { speed: 2, fromDeg: 90, isDay: hour % 24 >= 6 && hour % 24 < 18, source: "assumed", fetchedAt: Date.now() };
  }
}

type House = { node_id: string; node_number: number | null; latitude: number; longitude: number };

async function housesAround(lat: number, lon: number, radiusM: number) {
  const dLat = radiusM / metersPerDegreeLatitude(lat);
  const dLon = radiusM / metersPerDegreeLongitude(lat);
  const { data, error } = await getServerSupabase()
    .from("households")
    .select("node_id,node_number,latitude,longitude")
    .gte("latitude", lat - dLat)
    .lte("latitude", lat + dLat)
    .gte("longitude", lon - dLon)
    .lte("longitude", lon + dLon)
    .limit(3000);
  if (error) throw error;
  return (data ?? []) as House[];
}

/** Building size and gap from the spacing of nearby building centroids (we only store centroids). */
function estimateSpacing(local: { e: number; n: number }[]) {
  const sample = local.slice(0, 300);
  if (sample.length < 5) return { sideLength: 10, separation: 4, estimated: false };
  const nearest = sample
    .map((p, i) => {
      let best = Infinity;
      sample.forEach((q, j) => {
        if (i !== j) best = Math.min(best, Math.hypot(p.e - q.e, p.n - q.n));
      });
      return best;
    })
    .filter((d) => d > 0.5 && d < 200)
    .sort((a, b) => a - b);
  if (!nearest.length) return { sideLength: 10, separation: 4, estimated: false };
  const pitch = nearest[Math.floor(nearest.length / 2)];
  const sideLength = Math.min(20, Math.max(6, 0.7 * pitch));
  return { sideLength: round(sideLength), separation: round(Math.max(1, pitch - sideLength)), estimated: true };
}

const round = (v: number, p = 1) => Math.round(v * 10 ** p) / 10 ** p;

/** Leak rate assumed from incident severity (the MQ-2 gives a raw reading, not a calibrated leak rate). */
const LEAK_G_PER_S: Record<number, number> = { 1: 1, 2: 5, 3: 12 };
/** LPG lower explosive limit 2.1 % = 21,000 ppm. Standard gas alarms trip at 10 % LEL. */
const GAS_DANGER_PPM = 2100; // 10 % LEL: explosion-risk zone
const GAS_CAUTION_PPM = 210; // 1 % LEL: no flames, no switches, ventilate
const FIRE_HORIZON_MIN = 60;
const FIRE_RINGS_MIN = [15, 30, 60];

export async function GET() {
  try {
    const incidents = (await fetchActiveIncidents()).filter(
      (i) => i.incident_type === "fire" || i.incident_type === "gas"
    );
    if (!incidents.length) return NextResponse.json({ forecasts: [] }, { headers: { "Cache-Control": "no-store" } });

    const origins = await fetchHouseholdsByIds(incidents.map((i) => i.origin_node_id));

    const forecasts = await Promise.all(
      incidents.map(async (incident) => {
        const origin = origins.get(incident.origin_node_id);
        if (!origin) return null;
        const lat0 = origin.latitude;
        const lon0 = origin.longitude;
        const mLat = metersPerDegreeLatitude(lat0);
        const mLon = metersPerDegreeLongitude(lat0);
        const toLatLng = (e: number, n: number): [number, number] => [lat0 + n / mLat, lon0 + e / mLon];

        const wind = await getWind(lat0, lon0);
        const rad = (wind.fromDeg * Math.PI) / 180;
        // unit vector the wind blows TOWARD (x = east, y = north)
        const wu = wind.speed > 0 ? -Math.sin(rad) : 0;
        const wv = wind.speed > 0 ? -Math.cos(rad) : 1;
        const windInfo = {
          speed: round(wind.speed),
          fromDeg: Math.round(wind.fromDeg),
          towardDeg: Math.round((wind.fromDeg + 180) % 360),
          source: wind.source,
        };
        const startedAt = new Date(incident.started_at ?? incident.created_at ?? Date.now()).getTime();
        const elapsedMin = Math.max(0, (Date.now() - startedAt) / 60000);

        if (incident.incident_type === "fire") {
          const spacingHouses = await housesAround(lat0, lon0, 150);
          const local = (list: House[]) =>
            list.map((h) => ({ h, e: (h.longitude - lon0) * mLon, n: (h.latitude - lat0) * mLat }));
          const spacing = estimateSpacing(local(spacingHouses));
          const ros = (nx: number, ny: number) =>
            hamadaRos(spacing.sideLength, spacing.separation, wu * wind.speed, wv * wind.speed, nx, ny);

          const rings = FIRE_RINGS_MIN.map((minutes) => ({
            minutes,
            polygon: Array.from({ length: 72 }, (_, i) => {
              const a = (i / 72) * 2 * Math.PI;
              const nx = Math.sin(a);
              const ny = Math.cos(a);
              const r = ros(nx, ny) * minutes * 60;
              return toLatLng(nx * r, ny * r);
            }),
          }));

          const maxReach = Math.max(...[0, 45, 90, 135, 180, 225, 270, 315].map((d) => {
            const a = (d * Math.PI) / 180;
            return ros(Math.sin(a), Math.cos(a));
          })) * FIRE_HORIZON_MIN * 60;
          const around = await housesAround(lat0, lon0, Math.min(800, maxReach + 20));
          const housesAtRisk = local(around)
            .filter(({ h, e, n }) => h.node_id !== origin.node_id && Math.hypot(e, n) > 0.5)
            .map(({ h, e, n }) => {
              const dist = Math.hypot(e, n);
              const etaMin = dist / ros(e / dist, n / dist) / 60;
              return { nodeId: h.node_id, nodeNumber: h.node_number, distanceM: Math.round(dist), etaMin: round(etaMin) };
            })
            .filter((x) => x.etaMin <= FIRE_HORIZON_MIN)
            .sort((a, b) => a.etaMin - b.etaMin);

          const a0 = Math.atan2(wu, wv);
          return {
            incidentId: incident.incident_id,
            type: "fire" as const,
            title: incident.title,
            origin: { nodeNumber: origin.node_number ?? null, latitude: lat0, longitude: lon0 },
            wind: windInfo,
            elapsedMin: round(elapsedMin),
            model: "Hamada urban fire spread (FireBench, WIRC-SJSU)",
            inputs: { ...spacing, fireResistantRatio: 0.6 },
            spreadRateMPerMin: {
              downwind: round(ros(Math.sin(a0), Math.cos(a0)) * 60),
              sideways: round(ros(Math.cos(a0), -Math.sin(a0)) * 60),
              upwind: round(ros(-Math.sin(a0), -Math.cos(a0)) * 60),
            },
            rings,
            housesAtRisk: housesAtRisk.slice(0, 40),
            housesAtRiskCount: housesAtRisk.length,
          };
        }

        // gas
        const q = LEAK_G_PER_S[incident.severity] ?? 1;
        const stability = stabilityClass(wind.speed, wind.isDay);
        const zone = (ppm: number) => {
          const { reach, outline } = plumeOutline(q, wind.speed, stability, lpgPpmToGm3(ppm));
          // local (x downwind, y crosswind) -> east/north
          return { ppm, reachM: reach, polygon: outline.map(([x, y]) => toLatLng(x * wu - y * wv, x * wv + y * wu)) };
        };
        const danger = zone(GAS_DANGER_PPM);
        const caution = zone(GAS_CAUTION_PPM);
        const around = await housesAround(lat0, lon0, Math.max(30, caution.reachM + 20));
        const houses = around
          .filter((h) => h.node_id !== origin.node_id)
          .map((h) => {
            const e = (h.longitude - lon0) * mLon;
            const n = (h.latitude - lat0) * mLat;
            const x = e * wu + n * wv;
            const y = -e * wv + n * wu;
            const ppm = (plumeConcentration(q, wind.speed, x, y, stability) * 1000 * 24.45) / 44.1;
            return { nodeId: h.node_id, nodeNumber: h.node_number, distanceM: Math.round(Math.hypot(e, n)), ppm: Math.round(ppm) };
          })
          .filter((h) => h.ppm >= GAS_CAUTION_PPM)
          .map((h) => ({ ...h, level: h.ppm >= GAS_DANGER_PPM ? ("danger" as const) : ("caution" as const) }))
          .sort((a, b) => b.ppm - a.ppm);

        return {
          incidentId: incident.incident_id,
          type: "gas" as const,
          title: incident.title,
          origin: { nodeNumber: origin.node_number ?? null, latitude: lat0, longitude: lon0 },
          wind: windInfo,
          elapsedMin: round(elapsedMin),
          model: "Gaussian plume, Briggs urban dispersion",
          inputs: { leakGramsPerSecond: q, stability, leakRateAssumedFromSeverity: true },
          zones: [caution, danger],
          housesAtRisk: houses.slice(0, 40),
          housesAtRiskCount: houses.length,
        };
      })
    );

    return NextResponse.json(
      { forecasts: forecasts.filter(Boolean), generatedAt: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("SPREAD FORECAST ERROR:", error);
    return jsonError(`Spread forecast failed: ${errorMessage(error)}`, 503);
  }
}
