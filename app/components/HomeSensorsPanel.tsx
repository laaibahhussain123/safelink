"use client";

import { useEffect, useState } from "react";

type HomeReading = {
  nodeId?: string;
  temperature?: number | null;
  humidity?: number | null;
  flame?: boolean;
  vibration?: boolean;
  motion?: boolean;
  water?: boolean;
  waterValue?: number | null;
  valveClosed?: boolean;
  updatedAt?: string;
  lastAlert?: { kind: string; incidentId: string; at: string } | null;
  snapshotAt?: string | null;
  sensorOnline?: boolean;
  ageSeconds?: number;
  status?: string;
  timing?: {
    kind: "gas" | "flame" | "vibration" | "water";
    detectedAt: string;
    detectToMapMs: number | null;
    detectToSmsMs: number | null;
    smsNote?: string | null;
    valveCloseMs?: number | null;
  } | null;
};

const KIND_LABEL = { gas: "Gas leak", flame: "Fire (flame)", vibration: "Break-in (vibration)", water: "Water leak" } as const;
const secs = (ms?: number | null) => (ms == null ? null : `${(ms / 1000).toFixed(1)} s`);

/** "How fast did SafeLink react?" Measured on every real alert: kit clock + server clock, no third party. */
function ResponseTimes({ t }: { t: NonNullable<HomeReading["timing"]> }) {
  const rows = [
    { label: "Detected → on control map", value: secs(t.detectToMapMs) ?? "--" },
    { label: "Detected → SMS sent", value: secs(t.detectToSmsMs) ?? (t.smsNote || "--") },
    ...(t.kind === "gas" ? [{ label: "Gas detected → valve closed", value: secs(t.valveCloseMs) ?? "waiting for kit" }] : []),
  ];
  return (
    <div className="mt-4 rounded-[8px] border-2 border-[#101018] bg-[#fff8df] p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs font-black uppercase tracking-[0.2em] text-[#6f5b15]">Response time · last alert</p>
        <p className="text-xs font-bold text-[#766f64]">
          {KIND_LABEL[t.kind]} · detected {new Date(t.detectedAt).toLocaleTimeString()}
        </p>
      </div>
      <div className={`mt-3 grid gap-3 ${rows.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
        {rows.map((row) => (
          <div key={row.label} className="min-w-0 rounded-[8px] border-2 border-[#e2cf8f] bg-white p-3">
            <p className="text-[11px] font-black uppercase tracking-[0.14em] text-[#817765]">{row.label}</p>
            <p className="mt-1 break-words text-[clamp(1.1rem,2vw,1.75rem)] font-black leading-tight">{row.value}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

const CAMERA_URL = process.env.NEXT_PUBLIC_CAMERA_URL?.trim().replace(/\/$/, "") ?? "";

function Tile({ label, value, danger }: { label: string; value: string; danger?: boolean }) {
  return (
    <div
      className={`min-w-0 rounded-[8px] border-2 p-4 ${
        danger ? "border-[#dc474f] bg-[#dc474f] text-white" : "border-[#cfc5b2] bg-[#f7f3ea] text-[#101018]"
      }`}
    >
      <p className={`truncate text-xs font-black uppercase tracking-[0.2em] ${danger ? "text-white" : "text-[#817765]"}`}>{label}</p>
      <p className="mt-2 break-words text-[clamp(1.1rem,2vw,1.75rem)] font-black leading-tight">{value}</p>
    </div>
  );
}

/** Live DHT22 / flame / vibration / motion / water tiles + ESP32-CAM video and last alert photo. */
export default function HomeSensorsPanel({ nodeId }: { nodeId?: string }) {
  const [r, setR] = useState<HomeReading | null>(null);
  const [camError, setCamError] = useState(false);
  // "stream" = direct MJPEG from the camera; "snap" = photos through the server every second (fallback).
  const [camMode, setCamMode] = useState<"stream" | "snap">("stream");
  const [camLoaded, setCamLoaded] = useState(false);
  const [snapTick, setSnapTick] = useState(0);
  // Privacy: the live view stays closed unless there is an alert at this home or someone opens it on purpose.
  const [liveOpened, setLiveOpened] = useState(false);
  const [polledAt, setPolledAt] = useState(0);

  const alertRecent = r?.lastAlert ? polledAt - new Date(r.lastAlert.at).getTime() < 10 * 60 * 1000 : false;
  const alertNow = Boolean(r?.flame || r?.vibration || r?.water || r?.valveClosed || alertRecent);
  const showLive = alertNow || liveOpened;

  useEffect(() => {
    if (!CAMERA_URL || !showLive || camMode !== "stream" || camLoaded) return;
    const t = window.setTimeout(() => setCamMode("snap"), 6000);
    return () => window.clearTimeout(t);
  }, [camMode, camLoaded, showLive]);

  useEffect(() => {
    if (camMode !== "snap" || !showLive) return;
    const t = window.setInterval(() => setSnapTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [camMode, showLive]);

  useEffect(() => {
    const load = async () => {
      try {
        const res = await fetch(`/api/iot/sensors${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`, {
          cache: "no-store",
        });
        if (res.ok) {
          setR(await res.json());
          setPolledAt(Date.now());
        }
      } catch {
        // keep last reading
      }
    };
    load();
    const t = window.setInterval(load, 2000);
    return () => window.clearInterval(t);
  }, [nodeId]);

  const [valveBusy, setValveBusy] = useState(false);
  const reopenValve = async () => {
    if (!r?.nodeId) return;
    setValveBusy(true);
    await fetch("/api/iot/sensors", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId: r.nodeId, action: "reset-valve" }),
    }).catch(() => null);
    window.setTimeout(() => setValveBusy(false), 6000);
  };

  const yn = (v?: boolean, yes = "Detected") => (v ? yes : "Clear");
  const temp = r?.temperature != null ? `${r.temperature.toFixed(1)}°C` : "--";
  const hum = r?.humidity != null ? `${Math.round(r.humidity)}%` : "--";

  return (
    <section className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">Home sensors + camera</p>
        <span className={`text-xs font-black uppercase tracking-[0.16em] ${r?.sensorOnline ? "text-[#33786f]" : "text-[#b7333a]"}`}>
          {r?.sensorOnline ? "● online" : r?.ageSeconds != null ? `● offline (${r.ageSeconds}s ago)` : "● waiting for sensor"}
        </span>
      </div>

      <div
        className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[8px] border-2 p-4 ${
          r?.valveClosed ? "border-[#dc474f] bg-[#dc474f] text-white" : "border-[#54a399] bg-[#e7f2ef] text-[#101018]"
        }`}
      >
        <div>
          <p className={`text-xs font-black uppercase tracking-[0.2em] ${r?.valveClosed ? "text-white" : "text-[#33786f]"}`}>
            Gas shut-off valve
          </p>
          <p className="mt-1 text-2xl font-black">
            {r?.valveClosed ? "CLOSED: gas supply cut automatically" : "Open: gas supply normal"}
          </p>
        </div>
        {r?.valveClosed && (
          <button
            type="button"
            disabled={valveBusy}
            onClick={reopenValve}
            className="rounded-[8px] border-2 border-[#101018] bg-white px-4 py-2 text-xs font-black uppercase tracking-[0.12em] text-[#101018] disabled:opacity-50"
          >
            {valveBusy ? "Sent, waiting for ESP32…" : "Reopen valve (area is safe)"}
          </button>
        )}
      </div>

      {r?.timing && <ResponseTimes t={r.timing} />}

      <div className="mt-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Tile label="Temperature" value={temp} danger={(r?.temperature ?? 0) >= 50} />
        <Tile label="Humidity" value={hum} />
        <Tile label="Flame" value={yn(r?.flame)} danger={r?.flame} />
        <Tile label="Vibration" value={yn(r?.vibration)} danger={r?.vibration} />
        <Tile label="Motion" value={yn(r?.motion)} />
        <Tile label="Water" value={yn(r?.water, "Leak")} danger={r?.water} />
      </div>

      <div className="mt-5 grid gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
              Live camera{showLive && alertNow ? " · opened by alert" : ""}
            </p>
            {liveOpened && !alertNow && (
              <button type="button" onClick={() => setLiveOpened(false)} className="text-xs font-black underline">
                Close live view
              </button>
            )}
          </div>
          {CAMERA_URL && !showLive ? (
            <div className="grid aspect-[4/3] place-items-center rounded-[8px] border-2 border-[#101018] bg-[#1b1b24] p-6 text-center text-white">
              <div>
                <p className="text-lg font-black">Privacy mode</p>
                <p className="mt-2 text-sm font-bold text-white/75">
                  The live view opens by itself only when this home raises an alert.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setLiveOpened(true);
                    setCamLoaded(false);
                    setCamMode("stream");
                  }}
                  className="mt-4 rounded-[8px] border-2 border-white px-4 py-2 text-xs font-black uppercase tracking-[0.14em]"
                >
                  Open live view (with consent)
                </button>
              </div>
            </div>
          ) : CAMERA_URL && !camError ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={camMode === "stream" ? `${CAMERA_URL}:81/stream` : `/api/iot/camera?live=1&t=${snapTick}`}
              alt="ESP32-CAM live video"
              onLoad={() => setCamLoaded(true)}
              onError={() => (camMode === "stream" ? setCamMode("snap") : setCamError(true))}
              className="aspect-[4/3] w-full rounded-[8px] border-2 border-[#101018] bg-[#101018] object-cover"
            />
          ) : (
            <div className="grid aspect-[4/3] place-items-center rounded-[8px] border-2 border-dashed border-[#cfc5b2] p-4 text-center text-sm font-bold text-[#766f64]">
              {CAMERA_URL
                ? "Camera not reachable. Same hotspot? Camera powered?"
                : "Set NEXT_PUBLIC_CAMERA_URL in .env.local to show live video."}
              {camError && (
                <button
                  type="button"
                  onClick={() => {
                    setCamError(false);
                    setCamLoaded(false);
                    setCamMode("stream");
                  }}
                  className="mt-2 underline"
                >
                  Retry
                </button>
              )}
            </div>
          )}
        </div>

        <div>
          <p className="mb-2 text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
            Last alert photo {r?.snapshotAt ? `· ${new Date(r.snapshotAt).toLocaleString()}` : ""}
          </p>
          {r?.snapshotAt ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={`/api/iot/camera?t=${encodeURIComponent(r.snapshotAt)}`}
              alt="Photo taken when the alert fired"
              className="aspect-[4/3] w-full rounded-[8px] border-2 border-[#dc474f] object-cover"
            />
          ) : (
            <div className="grid aspect-[4/3] place-items-center rounded-[8px] border-2 border-dashed border-[#cfc5b2] p-4 text-center text-sm font-bold text-[#766f64]">
              No alert photo yet. A break-in (vibration) or flame alert takes one automatically.
            </div>
          )}
          {r?.lastAlert && (
            <p className="mt-2 text-xs font-bold text-[#766f64]">
              Last alert: {r.lastAlert.kind} · incident {r.lastAlert.incidentId.slice(0, 8)}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
