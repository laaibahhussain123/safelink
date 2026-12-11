"use client";

import { useEffect, useState } from "react";

type LatLng = [number, number];
type Wind = { speed: number; fromDeg: number; towardDeg: number; source: "live" | "assumed" };

export type FireForecast = {
  incidentId: string;
  type: "fire";
  title: string;
  origin: { nodeNumber: number | null; latitude: number; longitude: number };
  wind: Wind;
  elapsedMin: number;
  model: string;
  inputs: { sideLength: number; separation: number; estimated: boolean; fireResistantRatio: number };
  spreadRateMPerMin: { downwind: number; sideways: number; upwind: number };
  rings: { minutes: number; polygon: LatLng[] }[];
  housesAtRisk: { nodeId: string; nodeNumber: number | null; distanceM: number; etaMin: number }[];
  housesAtRiskCount: number;
};

export type GasForecast = {
  incidentId: string;
  type: "gas";
  title: string;
  origin: { nodeNumber: number | null; latitude: number; longitude: number };
  wind: Wind;
  elapsedMin: number;
  model: string;
  inputs: { leakGramsPerSecond: number; stability: string };
  zones: { ppm: number; reachM: number; polygon: LatLng[] }[];
  housesAtRisk: { nodeId: string; nodeNumber: number | null; distanceM: number; ppm: number; level: "danger" | "caution" }[];
  housesAtRiskCount: number;
};

export type SpreadForecast = FireForecast | GasForecast;

/** Polls /api/spread-forecast (read-only physics forecast) every 30 s. */
export function useSpreadForecast(refreshKey?: unknown) {
  const [forecasts, setForecasts] = useState<SpreadForecast[]>([]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/spread-forecast", { cache: "no-store" });
        if (res.ok && alive) setForecasts((await res.json()).forecasts ?? []);
      } catch {
        // keep last forecast
      }
    };
    load();
    const t = window.setInterval(load, 30000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [refreshKey]);
  return forecasts;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];
const node = (n: number | null, id: string) => (n ? `Node ${n}` : `Node ${id.slice(0, 6)}`);

export default function SpreadForecastPanel({ forecasts }: { forecasts: SpreadForecast[] }) {
  if (!forecasts.length) return null;

  return (
    <section className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
      <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">Spread forecast</p>
      <h2 className="mt-2 text-3xl font-black">Where it goes next</h2>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        {forecasts.map((f) => (
          <article key={f.incidentId} className="min-w-0 rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xl font-black">
                {f.type === "fire" ? "Fire" : "Gas leak"} at {f.origin.nodeNumber ? `Node ${f.origin.nodeNumber}` : "origin"}
              </h3>
              <span className="text-xs font-bold text-[#766f64]">{Math.round(f.elapsedMin)} min since alert</span>
            </div>
            <p className="mt-1 text-sm font-bold text-[#4d473f]">
              Wind {f.wind.speed} m/s from {compass(f.wind.fromDeg)} → spreads toward {compass(f.wind.towardDeg)}
              {f.wind.source === "assumed" && " (live wind unavailable: assumed)"}
            </p>

            {f.type === "fire" ? (
              <>
                <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                  {(["downwind", "sideways", "upwind"] as const).map((k) => (
                    <div key={k} className="rounded-[8px] border-2 border-[#e2cf8f] bg-white p-2">
                      <p className="text-[10px] font-black uppercase tracking-[0.14em] text-[#817765]">{k}</p>
                      <p className="text-lg font-black">{f.spreadRateMPerMin[k]} m/min</p>
                    </div>
                  ))}
                </div>
                <p className="mt-3 text-sm font-black">
                  {f.housesAtRiskCount
                    ? `${f.housesAtRiskCount} houses reached within 60 min`
                    : "No other houses reached within 60 min"}
                </p>
                <ul className="mt-2 max-h-48 space-y-1 overflow-auto text-sm">
                  {f.housesAtRisk.slice(0, 12).map((h) => {
                    const left = h.etaMin - f.elapsedMin;
                    return (
                      <li key={h.nodeId} className="flex justify-between gap-2 rounded bg-white px-2 py-1 font-bold">
                        <span>{node(h.nodeNumber, h.nodeId)} · {h.distanceM} m</span>
                        <span className={left <= 0 ? "text-[#dc474f]" : left <= 15 ? "text-[#b45309]" : ""}>
                          {left <= 0 ? "likely reached" : `~${Math.round(left)} min`}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-2 text-[11px] font-bold text-[#817765]">
                  {f.model}. Buildings ~{f.inputs.sideLength} m, gaps ~{f.inputs.separation} m
                  {f.inputs.estimated ? " (estimated from building spacing)" : " (default)"}.
                </p>
              </>
            ) : (
              <>
                <p className="mt-3 text-sm font-black">
                  Gas zone reaches ~{f.zones[0]?.reachM ?? 0} m downwind
                  {f.zones[1]?.reachM ? `; explosion-risk zone ~${f.zones[1].reachM} m` : "; no outdoor explosion-risk zone"}
                </p>
                <ul className="mt-2 max-h-48 space-y-1 overflow-auto text-sm">
                  {f.housesAtRisk.length === 0 && <li className="font-bold text-[#766f64]">No neighbouring house inside the gas zone.</li>}
                  {f.housesAtRisk.slice(0, 12).map((h) => (
                    <li key={h.nodeId} className="flex justify-between gap-2 rounded bg-white px-2 py-1 font-bold">
                      <span>{node(h.nodeNumber, h.nodeId)} · {h.distanceM} m</span>
                      <span className={h.level === "danger" ? "text-[#dc474f]" : "text-[#b45309]"}>
                        {h.level === "danger" ? "evacuate" : "no flames / switches"}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-[11px] font-bold text-[#817765]">
                  {f.model}. Leak rate {f.inputs.leakGramsPerSecond} g/s assumed from severity; stability class {f.inputs.stability}.
                  Zones: 1% and 10% of LPG&apos;s explosive limit.
                </p>
              </>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
