"use client";

import { Marker, Popup } from "react-leaflet";
import L from "leaflet";
import { useEffect, useMemo, useState } from "react";
import type { EmergencyFacility } from "../lib/emergencyTypes";

/** How much faster than real life the vehicles drive on screen (a 6-minute drive takes 18 s). */
export const SIM_SPEED = 20;

export type VehicleRoute = {
  key: string;
  kind: EmergencyFacility["kind"];
  name: string;
  positions: [number, number][];
  distanceMeters: number;
  durationSeconds?: number;
  /** true when the route starts at the incident (patient to hospital), false when it starts at the station. */
  fromIncident: boolean;
};

const VEHICLE: Record<EmergencyFacility["kind"], { emoji: string; label: string; color: string }> = {
  fire_station: { emoji: "🚒", label: "Fire truck", color: "#f97316" },
  police_station: { emoji: "🚓", label: "Police", color: "#2563eb" },
  hospital: { emoji: "🚑", label: "Ambulance", color: "#16a34a" },
  ambulance: { emoji: "🚑", label: "Ambulance", color: "#54a399" },
};

function toRad(d: number) {
  return (d * Math.PI) / 180;
}

function segmentMeters(a: [number, number], b: [number, number]) {
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function formatClock(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function iconFor(kind: EmergencyFacility["kind"], text: string, arrived: boolean) {
  const v = VEHICLE[kind];
  return L.divIcon({
    className: "",
    iconSize: [0, 0],
    html: `<div style="transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;pointer-events:auto">
      <div style="font-size:30px;line-height:1;filter:drop-shadow(0 2px 2px rgba(0,0,0,.45))">${v.emoji}</div>
      <div style="margin-top:2px;white-space:nowrap;border:2px solid #101018;border-radius:999px;background:${arrived ? "#101018" : v.color};color:#fff;font:800 11px/1 Archivo,system-ui,sans-serif;letter-spacing:.06em;padding:4px 8px">${text}</div>
    </div>`,
  });
}

/** Animated responders: each one drives along its road route with a live ETA countdown. */
export default function ResponseVehicles({ routes }: { routes: VehicleRoute[] }) {
  const [startedAt, setStartedAt] = useState<Record<string, number>>({});
  const [now, setNow] = useState(() => Date.now());

  const routeKeys = routes.map((r) => r.key).join("|");

  // Remember when each responder was dispatched, so polling refreshes don't restart the drive.
  useEffect(() => {
    const t = window.setTimeout(() => {
      setStartedAt((prev) => {
        const next: Record<string, number> = {};
        for (const r of routes) next[r.key] = prev[r.key] ?? Date.now();
        return next;
      });
    }, 0);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKeys]);

  useEffect(() => {
    if (!routes.length) return;
    const t = window.setInterval(() => setNow(Date.now()), 150);
    return () => window.clearInterval(t);
  }, [routes.length]);

  const prepared = useMemo(
    () =>
      routes.map((r) => {
        // Vehicles always drive from the station / hospital to the incident.
        const path = r.fromIncident ? [...r.positions].reverse() : r.positions;
        const cumulative = [0];
        for (let i = 1; i < path.length; i++) cumulative.push(cumulative[i - 1] + segmentMeters(path[i - 1], path[i]));
        const total = cumulative[cumulative.length - 1] || 1;
        // Real drive time from the router; without it assume 30 km/h city speed.
        const realSeconds = r.durationSeconds ?? (r.distanceMeters / 1000 / 30) * 3600;
        return { ...r, path, cumulative, total, realSeconds };
      }),
    [routes]
  );

  return (
    <>
      {prepared.map((r) => {
        const start = startedAt[r.key];
        if (start === undefined || r.path.length < 2) return null;
        const simElapsed = ((now - start) / 1000) * SIM_SPEED;
        const progress = Math.min(1, simElapsed / Math.max(1, r.realSeconds));
        const arrived = progress >= 1;
        const target = progress * r.total;

        let i = 1;
        while (i < r.cumulative.length - 1 && r.cumulative[i] < target) i++;
        const segStart = r.cumulative[i - 1];
        const segLen = r.cumulative[i] - segStart || 1;
        const f = Math.min(1, Math.max(0, (target - segStart) / segLen));
        const a = r.path[i - 1];
        const b = r.path[i];
        const position: [number, number] = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];

        const remaining = r.realSeconds * (1 - progress);
        const text = arrived ? "ON SCENE" : `ETA ${formatClock(remaining)}`;

        return (
          <Marker key={r.key} position={position} icon={iconFor(r.kind, text, arrived)} zIndexOffset={1000}>
            <Popup>
              <strong>{VEHICLE[r.kind].label}</strong>
              <br />
              From {r.name}
              <br />
              {(r.total / 1000).toFixed(2)} km · real drive {formatClock(r.realSeconds)}
              <br />
              {arrived ? "Arrived on scene" : `Arriving in ${formatClock(remaining)}`}
              <br />
              <em>Shown {SIM_SPEED}× faster than real time</em>
            </Popup>
          </Marker>
        );
      })}
    </>
  );
}
