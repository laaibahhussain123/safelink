"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import HomeSensorsPanel from "@/app/components/HomeSensorsPanel";
import KitOfflineBanner from "@/app/components/KitOfflineBanner";

/**
 * By default the page follows whichever ESP32 reported most recently (any node).
 * Pin a node with /iot?nodeId=<uuid> or the "Watch node" box on the page.
 */
const DEFAULT_THRESHOLD = 420;

type SmokeResponse = {
  alert: boolean;
  duplicateSuppressed?: boolean;
  incidentId?: string;
  nodeId?: string;
  nodeNumber?: number | null;
  smokeValue: number | null;
  threshold: number;
  textsSent?: number;
  status: string;
  updatedAt?: string | null;
  sensorAlerts?: boolean;
  sensorOnline?: boolean;
  ageSeconds?: number | null;
  error?: string;
};

function formatStatus(status?: string) {
  if (!status) return "Waiting for ESP32 reading";
  return status
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export default function IotDashboard() {
  const [reading, setReading] = useState<SmokeResponse | null>(null);
  const [lastSeenAt, setLastSeenAt] = useState<string | null>(null);
  const [activeNodeId, setActiveNodeId] = useState("");
  const [nodeInput, setNodeInput] = useState("");
  const [nodeInputStatus, setNodeInputStatus] = useState("");

  const [controlStatus, setControlStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const operatorToken = async () => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return "";
    const { data } = await createClient(url, key).auth.getSession();
    return data.session?.access_token ?? "";
  };

  /** Sends a guaranteed smoke reading through the real pipeline (incident + map + SMS). */
  const simulateSmoke = async () => {
    const nodeId = reading?.nodeId || activeNodeId;
    if (!nodeId) {
      setControlStatus("No sensor node yet — type the node in the Watch box first.");
      return;
    }
    setBusy(true);
    // Use the real sensor's alert level (falls back to 150 if the sensor has not reported yet).
    const level =
      reading?.sensorOnline && reading.threshold && reading.threshold < 4095 ? reading.threshold : 150;
    const response = await fetch("/api/iot/smoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodeId, smokeValue: level + 150, threshold: level, simulated: true }),
    });
    const payload = await response.json().catch(() => null);
    setBusy(false);
    setControlStatus(
      response.ok
        ? payload?.duplicateSuppressed
          ? "An alert is already active for this node. Resolve it on the control desk first."
          : "Smoke alert triggered: incident created, map updated, SMS sent."
        : payload?.error || "Could not trigger the alert."
    );
  };

  const setSensorAlerts = async (enabled: boolean) => {
    setBusy(true);
    const response = await fetch("/api/iot/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await operatorToken()}` },
      body: JSON.stringify({ sensorAlerts: enabled }),
    });
    const payload = await response.json().catch(() => null);
    setBusy(false);
    setControlStatus(
      response.ok
        ? enabled
          ? "Real sensor alerts ON: the ESP32 can raise incidents and SMS."
          : "Real sensor alerts OFF: readings still shown live, but the sensor can never raise an alert or SMS."
        : payload?.error || "Log in as an operator to change this."
    );
  };

  const watchNode = async () => {
    const value = nodeInput.trim();
    if (!value) {
      setActiveNodeId("");
      setNodeInputStatus("Following the most recent sensor.");
      return;
    }
    const response = await fetch(`/api/get-households?${new URLSearchParams({ q: value, limit: "1" })}`);
    const data = await response.json().catch(() => null);
    const node = Array.isArray(data) ? data[0] : null;
    if (!node) {
      setNodeInputStatus("No node found with that number / ID.");
      return;
    }
    setActiveNodeId(node.node_id);
    setNodeInputStatus(`Watching Node ${node.node_number ?? node.node_id.slice(0, 8)}. Put this ID in the ESP32 sketch: ${node.node_id}`);
  };
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("nodeId")?.trim();
    if (fromUrl) {
      const timeout = window.setTimeout(() => setActiveNodeId(fromUrl), 0);
      return () => window.clearTimeout(timeout);
    }
  }, []);

  useEffect(() => {
    const loadLatestReading = async () => {
      try {
        const response = await fetch(
          activeNodeId
            ? `/api/iot/smoke?nodeId=${encodeURIComponent(activeNodeId)}`
            : "/api/iot/smoke",
          { cache: "no-store" }
        );
        const payload = (await response.json()) as SmokeResponse;

        if (response.ok) {
          setReading(payload);
          setLastSeenAt(new Date().toISOString());
          setLoadError("");
        } else {
          setLoadError(payload?.error || "Could not load the latest reading.");
        }
      } catch (error) {
        console.error("Latest IoT reading load failed:", error);
        setLoadError("Cannot reach the SafeLink server.");
      }
    };

    loadLatestReading();
    const interval = window.setInterval(loadLatestReading, 2000);
    return () => window.clearInterval(interval);
  }, [activeNodeId]);

  const smokeValue = reading?.smokeValue;
  // Always show the threshold the SERVER used (same value the ESP32 sends), so the page and incidents agree.
  const threshold = reading?.threshold ?? DEFAULT_THRESHOLD;
  const alertActive = Boolean(reading?.alert);
  const thresholdCrossed = alertActive;
  const activeNodeLabel = reading?.nodeNumber
    ? `Node ${reading.nodeNumber}`
    : reading?.nodeId
      ? `Node ${reading.nodeId.slice(0, 8)}`
      : "Waiting for a sensor";
  const shownNodeId = reading?.nodeId ?? activeNodeId;
  const recordedAt = reading?.updatedAt
    ? new Date(reading.updatedAt).toLocaleString()
    : "Waiting for ESP32";
  const pageSeenAt = useMemo(
    () => (lastSeenAt ? new Date(lastSeenAt).toLocaleTimeString() : "Starting"),
    [lastSeenAt]
  );

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto flex w-full max-w-[1180px] flex-col gap-8 px-5 py-10 sm:px-8 lg:px-10">
        <KitOfflineBanner />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/operations"
            className="rounded-[8px] border-2 border-[#101018] bg-white px-4 py-3 text-xs font-black uppercase tracking-[0.14em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
          >
            Back to Operations
          </Link>
          <span
            className={`rounded-full border-2 px-4 py-2 text-xs font-black uppercase tracking-[0.16em] ${
              alertActive
                ? "border-[#dc474f] bg-[#dc474f] text-white"
                : "border-[#54a399] bg-[#e7f2ef] text-[#33786f]"
            }`}
          >
            {alertActive ? "Alert Active" : "Normal"}
          </span>
        </div>

        <header className="grid gap-6 lg:grid-cols-[1fr_300px] lg:items-end">
          <div>
            <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
              SafeLink IoT Monitor
            </p>
            <h1 className="max-w-5xl text-[clamp(2.8rem,7vw,5.8rem)] font-black leading-[0.95] tracking-normal">
              Live smoke reading
              <br />
              <span className="text-[#dc474f]">from ESP32</span>
            </h1>
            <p className="mt-8 max-w-2xl text-lg leading-8 text-[#766f64]">
              This screen shows the latest ESP32 smoke reading (from whichever
              node the sensor reports for) and refreshes every two seconds.
            </p>
            <div className="mt-6 flex max-w-xl flex-wrap items-center gap-2">
              <input
                value={nodeInput}
                onChange={(event) => setNodeInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") watchNode();
                }}
                placeholder="Watch node (number or ID) — empty = latest sensor"
                className="min-w-0 flex-1 rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-sm font-bold outline-none"
              />
              <button
                type="button"
                onClick={watchNode}
                className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-4 py-2 text-xs font-black uppercase tracking-[0.12em]"
              >
                Watch
              </button>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={simulateSmoke}
                className="rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] text-white shadow-[3px_3px_0_#101018] disabled:opacity-50"
              >
                Simulate smoke alert
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setSensorAlerts(reading?.sensorAlerts === false)}
                className="rounded-[8px] border-2 border-[#101018] bg-white px-4 py-2 text-xs font-black uppercase tracking-[0.12em] shadow-[3px_3px_0_#101018] disabled:opacity-50"
              >
                Real sensor alerts: {reading?.sensorAlerts === false ? "OFF" : "ON"}
              </button>
            </div>
            {controlStatus && (
              <p className="mt-2 text-xs font-bold text-[#766f64]">{controlStatus}</p>
            )}
            {nodeInputStatus && (
              <p className="mt-2 break-all text-xs font-bold text-[#766f64]">{nodeInputStatus}</p>
            )}
            {loadError && (
              <p className="mt-4 rounded-[8px] border-2 border-[#dc474f] bg-[#f8e6e6] p-3 text-sm font-bold text-[#b7333a]">
                {loadError}
              </p>
            )}
          </div>

          <div className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
            <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
              Active Node
            </p>
            <p className="mt-4 text-4xl font-black leading-none">
              {activeNodeLabel}
            </p>
            <p className="mt-3 break-all text-xs font-bold text-[#766f64]">
              {shownNodeId || "No reading received yet"}
            </p>
          </div>
        </header>

        <section className="rounded-[8px] border-2 border-[#101018] bg-[#101018] p-5 text-white shadow-[8px_8px_0_#101018]">
          {thresholdCrossed && (
            <div className="mb-5 rounded-[8px] border-2 border-[#dc474f] bg-[#dc474f] p-4 text-white shadow-[4px_4px_0_#f7f3ea]">
              <p className="text-xs font-black uppercase tracking-[0.22em]">
                Smoke Threshold Alert
              </p>
              <p className="mt-2 text-2xl font-black">
                {reading?.status === "alert-active-until-resolved" || reading?.status === "alert-already-active"
                  ? "Smoke alert is active. It stays until you resolve it on the control desk."
                  : `Smoke value ${smokeValue} passed threshold ${threshold}.`}
              </p>
            </div>
          )}

          <div className="grid gap-5 lg:grid-cols-[1.1fr_0.9fr]">
            <div className="rounded-[8px] border-2 border-white bg-white p-6 text-[#101018]">
              <p className="text-xs font-black uppercase tracking-[0.24em] text-[#817765]">
                Live Sensor Value{" "}
                <span className={reading?.sensorOnline ? "text-[#33786f]" : "text-[#b7333a]"}>
                  {reading?.sensorOnline
                    ? "● online"
                    : reading?.ageSeconds != null
                      ? `● offline (last reading ${reading.ageSeconds}s ago)`
                      : "● waiting for sensor"}
                </span>
              </p>
              <p className="mt-5 text-[clamp(5rem,14vw,10rem)] font-black leading-none">
                {smokeValue ?? "--"}
              </p>
              <p className="mt-4 text-sm font-black uppercase tracking-[0.16em] text-[#817765]">
                Recorded: {recordedAt}
              </p>
            </div>

            <div className="grid gap-4">
              <div className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-5 text-[#101018]">
                <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                  Current Threshold
                </p>
                <p className="mt-3 text-5xl font-black">{threshold}</p>
                <p className="mt-2 text-sm font-bold text-[#766f64]">
                  Alert threshold used by the server for this sensor.
                </p>
              </div>

              <div className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-5 text-[#101018]">
                <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                  Current Result
                </p>
                <p className="mt-3 text-3xl font-black">
                  {formatStatus(reading?.status)}
                </p>
                <p className="mt-2 text-sm font-bold text-[#766f64]">
                  Page checked at {pageSeenAt}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-5 grid gap-4 md:grid-cols-2">
            <div className="rounded-[8px] border-2 border-white bg-white p-5 text-[#101018]">
              <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                SMS Sent
              </p>
              <p className="mt-3 text-5xl font-black">
                {reading?.textsSent ?? 0}
              </p>
            </div>

            <div className="rounded-[8px] border-2 border-white bg-white p-5 text-[#101018]">
              <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                Incident
              </p>
              <p className="mt-3 break-all text-2xl font-black">
                {reading?.incidentId
                  ? reading.incidentId.slice(0, 8)
                  : "Not created"}
              </p>
              {reading?.duplicateSuppressed && (
                <p className="mt-2 text-sm font-bold text-[#766f64]">
                  Existing active alert reused.
                </p>
              )}
            </div>
          </div>
        </section>

        <HomeSensorsPanel nodeId={reading?.nodeId || activeNodeId || undefined} />
      </section>
    </main>
  );
}
