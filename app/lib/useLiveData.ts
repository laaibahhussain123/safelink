"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SimulationState } from "./simulationState";
import type { EmergencyResponse } from "./emergencyTypes";

/**
 * Polls `url` without ever overlapping requests: the next request is scheduled only after
 * the previous one finished. Pauses while the tab is hidden. `refresh()` fetches immediately.
 */
function usePolling<T>(url: string | null, intervalMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(Boolean(url));
  const timer = useRef<number | undefined>(undefined);
  const running = useRef(false);
  const alive = useRef(true);
  const urlRef = useRef(url);
  urlRef.current = url;

  const run = useCallback(async () => {
    const current = urlRef.current;
    if (!current || running.current) return;
    running.current = true;
    window.clearTimeout(timer.current);

    try {
      const response = await fetch(current, { cache: "no-store" });
      const payload = await response.json().catch(() => null);

      if (!alive.current || urlRef.current !== current) return;

      if (!response.ok) {
        setError(payload?.error || `Request failed (HTTP ${response.status}).`);
      } else {
        setData(payload as T);
        setError("");
      }
    } catch (err) {
      if (alive.current) {
        setError(
          err instanceof Error && err.message
            ? `Cannot reach the SafeLink server (${err.message}).`
            : "Cannot reach the SafeLink server."
        );
      }
    } finally {
      running.current = false;
      if (alive.current) {
        setLoading(false);
        timer.current = window.setTimeout(() => {
          if (document.hidden) {
            // Try again later without hitting the server while the tab is in the background.
            timer.current = window.setTimeout(run, intervalMs);
            return;
          }
          run();
        }, intervalMs);
      }
    }
  }, [intervalMs]);

  useEffect(() => {
    alive.current = true;
    if (!url) {
      setData(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    run();
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, [url, run]);

  const refresh = useCallback(async () => {
    // Wait for any in-flight request so the refresh reflects the latest change.
    for (let i = 0; i < 40 && running.current; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await run();
  }, [run]);

  return { data, error, loading, refresh };
}

export function useSimulationState(enabled = true, intervalMs = 2500) {
  return usePolling<SimulationState>(enabled ? "/api/simulation-state" : null, intervalMs);
}

/**
 * Emergency response (nearest facilities + road routes). Refetches whenever the
 * `signature` (e.g. the set of active incident ids) changes, and every 20 s.
 */
export function useEmergencyResponse(
  view: "simulator" | "resident",
  options: { incidentId?: string | null; signature: string; enabled?: boolean }
) {
  const enabled = options.enabled !== false && options.signature !== "";
  const params = new URLSearchParams({ view });
  if (options.incidentId) params.set("incidentId", options.incidentId);
  params.set("s", options.signature);

  return usePolling<EmergencyResponse[]>(enabled ? `/api/get-emergency-response?${params}` : null, 20000);
}
