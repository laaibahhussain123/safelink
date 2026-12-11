"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { AreaScore } from "../lib/simulationState";
import { useEmergencyResponse, useSimulationState } from "../lib/useLiveData";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { useRouter } from "next/navigation";
import { createClient } from "@supabase/supabase-js";
import KitOfflineBanner from "@/app/components/KitOfflineBanner";
import SpreadForecastPanel, { useSpreadForecast } from "@/app/components/SpreadForecastPanel";

const MapView = dynamic(() => import("../components/MapView"), {
  ssr: false,
});

type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

type ActionResult = { message?: string; error?: string };

const incidentOptions = [
  { value: "fire", label: "Fire", tone: "red" },
  { value: "gas", label: "Gas Leak", tone: "teal" },
  { value: "intrusion", label: "Intrusion", tone: "blue" },
];

const severityOptions = [
  { value: 1, label: "Low" },
  { value: 2, label: "Medium" },
  { value: 3, label: "High" },
];

export default function Home() {
  const router = useRouter();
  const [nodeOptions, setNodeOptions] = useState<Household[]>([]);
  const [selectedHousehold, setSelectedHousehold] = useState<Household | null>(null);
  const [selectedNode, setSelectedNode] = useState("");
  const [nodeOffset, setNodeOffset] = useState(0);
  const [nodeSearch, setNodeSearch] = useState("");
  const [nodeListError, setNodeListError] = useState("");
  const [incidentType, setIncidentType] = useState("fire");
  const [severity, setSeverity] = useState(1);
  const [actionStatus, setActionStatus] = useState("");
  const [actionIsError, setActionIsError] = useState(false);
  const [isWorking, setIsWorking] = useState(false);
  const [hiddenIncidentIds, setHiddenIncidentIds] = useState<string[]>([]);
  const [authState, setAuthState] = useState<"checking" | "operator" | "resident">("checking");
  const [accessToken, setAccessToken] = useState("");
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const supabase = useMemo(() => {
    if (!supabaseUrl || !supabaseAnonKey) return null;
    return createClient(supabaseUrl, supabaseAnonKey);
  }, [supabaseUrl, supabaseAnonKey]);

  // ---- Access control: only logged-in operator accounts may use the control desk ----
  useEffect(() => {
    if (!supabase) return;
    let cancelled = false;

    supabase.auth.getSession().then(({ data }) => {
      if (cancelled) return;
      const session = data.session;
      if (!session) {
        router.replace("/login");
        return;
      }
      setAccessToken(session.access_token);
      setAuthState(
        session.user.user_metadata?.resident_role === "resident" ? "resident" : "operator"
      );
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) {
        router.replace("/login");
        return;
      }
      setAccessToken(session.access_token);
    });

    return () => {
      cancelled = true;
      listener.subscription.unsubscribe();
    };
  }, [router, supabase]);

  const isOperator = authState === "operator";

  // Keep IoT sensor readings flowing (ESP32 pull mode) while the control desk is open.
  useEffect(() => {
    if (!isOperator) return;
    const interval = window.setInterval(() => {
      fetch("/api/iot/smoke", { cache: "no-store" }).catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(interval);
  }, [isOperator]);

  // ---- Live data: ONE non-overlapping poll for map, status and area scores ----
  const {
    data: liveState,
    error: liveError,
    refresh: refreshLive,
  } = useSimulationState(isOperator, 2500);

  const latestIncidentId = liveState?.incidents?.[0]?.incident_id ?? "";
  const forecast = useSpreadForecast((liveState?.incidents ?? []).map((i) => i.incident_id).join(","));
  const { data: emergency, refresh: refreshEmergency } = useEmergencyResponse("simulator", {
    signature: latestIncidentId,
    enabled: isOperator,
  });

  const visibleCells = (liveState?.cells ?? []).filter(
    (cell) => !hiddenIncidentIds.includes(cell.incident_id)
  );
  const liveCount = visibleCells.length;
  const visibleIncidentCount = (liveState?.incidents ?? []).filter(
    (incident) => !hiddenIncidentIds.includes(incident.incident_id)
  ).length;
  const areaScores: AreaScore[] = liveState?.areaScores ?? [];

  const loadNodeOptions = useCallback(async () => {
    const params = new URLSearchParams({
      limit: nodeSearch.trim() ? "25" : "200",
    });
    const searchValue = nodeSearch.trim();

    if (searchValue) {
      // The server understands "59", "Node 59 - 74bb1eea", a full node ID or its first characters.
      params.set("q", searchValue);
    } else {
      params.set("offset", String(nodeOffset));
    }

    const response = await fetch(`/api/get-households?${params.toString()}`);
    const data = await response.json().catch(() => null);

    if (!response.ok) {
      setNodeListError(data?.error || "Could not load household nodes.");
      setNodeOptions([]);
      return;
    }

    setNodeListError("");
    if (Array.isArray(data)) {
      setNodeOptions(data);
      // Typing a node number (or a unique ID) selects that node straight away.
      if (searchValue) {
        const typedNumber = Number(searchValue);
        const match =
          data.find((node: Household) => Number.isFinite(typedNumber) && node.node_number === typedNumber) ??
          (data.length === 1 ? data[0] : null);
        if (match) {
          setSelectedNode(match.node_id);
          setSelectedHousehold(match);
        }
      }
    }
  }, [nodeOffset, nodeSearch]);

  useEffect(() => {
    if (!isOperator) return;
    const timeout = window.setTimeout(() => {
      loadNodeOptions().catch((error) => {
        console.error("Node picker load failed:", error);
        setNodeListError("Could not load household nodes.");
        setNodeOptions([]);
      });
    }, nodeSearch.trim() ? 300 : 0);
    return () => window.clearTimeout(timeout);
  }, [isOperator, loadNodeOptions, nodeSearch]);

  useEffect(() => {
    if (!actionStatus) return;

    const timeout = window.setTimeout(() => {
      setActionStatus("");
    }, 12000);

    return () => window.clearTimeout(timeout);
  }, [actionStatus]);

  const runAction = async (label: string, url: string, body?: unknown) => {
    if (isWorking) return;
    setIsWorking(true);
    setActionStatus(`${label}...`);
    setActionIsError(false);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(body ?? {}),
      });
      const payload = (await response.json().catch(() => null)) as ActionResult | null;

      if (!response.ok) {
        if (response.status === 401) router.replace("/login");
        throw new Error(payload?.error || `${label} failed (HTTP ${response.status}).`);
      }

      setActionStatus(payload?.message || `${label} complete.`);
      await refreshLive();
      await refreshEmergency();
    } catch (error) {
      setActionIsError(true);
      setActionStatus(error instanceof Error ? error.message : `${label} failed.`);
    } finally {
      setIsWorking(false);
    }
  };

  const triggerIncident = async () => {
    if (!selectedNode) {
      setActionStatus("Select a node first.");
      setActionIsError(true);
      return;
    }

    setHiddenIncidentIds([]);
    await runAction("Trigger incident", "/api/report-incident", {
      originNodeId: selectedNode,
      title: `${incidentType.toUpperCase()} detected`,
      description: "Simulated sensor event",
      incidentType,
      severity: incidentType === "intrusion" ? 1 : severity,
    });
  };

  const selectNode = async (nodeId: string) => {
    setSelectedNode(nodeId);

    if (!nodeId) {
      setSelectedHousehold(null);
      return;
    }

    const existing = nodeOptions.find((node) => node.node_id === nodeId);

    if (existing) {
      setSelectedHousehold(existing);
      setNodeSearch(String(existing.node_number ?? existing.node_id));
      return;
    }

    const response = await fetch(`/api/get-households?nodeId=${nodeId}`);
    const data = await response.json().catch(() => null);
    const household = Array.isArray(data) ? data[0] ?? null : null;
    setSelectedHousehold(household);

    if (household) {
      setNodeSearch(String(household.node_number ?? household.node_id));
    }
  };

  const expandRisk = async () => {
    await runAction("Expand risk", "/api/propagate-risk");
  };

  const resolveIncident = async () => {
    await runAction("Resolve latest", "/api/resolve-incident", { latest: true });
  };

  const resetSimulation = async () => {
    setHiddenIncidentIds([]);
    await runAction("Reset all", "/api/reset-incidents");
  };

  const clearSimulation = () => {
    const incidentIds = (liveState?.incidents ?? []).map((incident) => incident.incident_id);
    setHiddenIncidentIds(incidentIds);
    setActionIsError(false);
    setActionStatus(
      incidentIds.length > 0
        ? "Simulation cleared from this screen. Supabase records were kept (use Reset All to remove them)."
        : "No active simulation is visible."
    );
  };

  const isSafe = visibleIncidentCount === 0;
  const activeIncident = useMemo(
    () => incidentOptions.find((item) => item.value === incidentType),
    [incidentType]
  );
  const displayedNodeOptions = useMemo(() => {
    if (
      selectedHousehold &&
      !nodeOptions.some((node) => node.node_id === selectedHousehold.node_id)
    ) {
      return [selectedHousehold, ...nodeOptions];
    }

    return nodeOptions;
  }, [nodeOptions, selectedHousehold]);

  const selectFirstNodeOption = () => {
    const firstNode = displayedNodeOptions[0];

    if (!firstNode) {
      setActionStatus("No node matched that search.");
      setActionIsError(true);
      return;
    }

    selectNode(firstNode.node_id).catch((error) => {
      console.error("Node selection failed:", error);
      setActionStatus("Could not load that node.");
    });
  };

  const signOut = async () => {
    if (supabase) {
      await supabase.auth.signOut();
    }

    router.push("/");
  };

  if (!supabase) {
    return (
      <main className="grid min-h-screen place-items-center bg-[#f7f3ea] p-6 text-center font-bold text-[#6f5b15]">
        Supabase public keys are missing in .env.local, so the control desk cannot start.
      </main>
    );
  }

  if (authState !== "operator") {
    return (
      <main className="grid min-h-screen place-items-center bg-[#f7f3ea] p-6 text-[#101018]">
        <div className="max-w-md rounded-[8px] border-2 border-[#101018] bg-white p-6 text-center shadow-[8px_8px_0_#101018]">
          {authState === "checking" ? (
            <p className="font-bold text-[#766f64]">Checking operator login...</p>
          ) : (
            <>
              <p className="text-lg font-black">This is a resident account.</p>
              <p className="mt-2 text-sm font-bold text-[#766f64]">
                The control desk is for operators only. Sign out and log in with an operator
                account, or open the resident dashboard.
              </p>
              <div className="mt-5 grid gap-3">
                <button
                  type="button"
                  onClick={() => router.push("/resident/dashboard")}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#e9f4f1] px-4 py-3 text-xs font-black uppercase tracking-[0.14em]"
                >
                  Resident dashboard
                </button>
                <button
                  type="button"
                  onClick={signOut}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#101018] px-4 py-3 text-xs font-black uppercase tracking-[0.14em] text-white"
                >
                  Sign out
                </button>
              </div>
            </>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <motion.section
        initial={{ opacity: 0, y: 24 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.65, ease: [0.16, 1, 0.3, 1] }}
        className="mx-auto flex w-full max-w-[1180px] flex-col gap-10 px-5 py-10 sm:px-8 lg:px-10"
      >
        <KitOfflineBanner />
        <header className="grid gap-8 lg:grid-cols-[1fr_320px] lg:items-end">
          <div>
            <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
              SafeLink Control Room
            </p>
            <h1 className="max-w-5xl text-[clamp(3rem,8vw,7.5rem)] font-black leading-[0.86] tracking-normal">
              Neighborhood <span className="text-[#dc474f]">threats</span>
              <br />
              talk instantly
            </h1>
            <p className="mt-8 max-w-2xl text-lg leading-8 text-[#766f64]">
              Alerts spread across nearby homes, and the map shows the live
              risk field without changing the simulation logic.
            </p>
          </div>

          <div className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
            <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
              Current State
            </p>
            <div className="mt-5 flex items-end justify-between gap-4">
              <div>
                <p className="text-5xl font-black leading-none">{liveCount}</p>
                <p className="mt-2 text-sm font-bold text-[#766f64]">
                  active risk cells · {visibleIncidentCount} active incident
                  {visibleIncidentCount === 1 ? "" : "s"}
                </p>
              </div>
              <span
                className={`rounded-full border-2 px-4 py-2 text-xs font-black uppercase tracking-[0.16em] ${
                  isSafe
                    ? "border-[#54a399] bg-[#e7f2ef] text-[#33786f]"
                    : "border-[#dc474f] bg-[#f8e6e6] text-[#b7333a]"
                }`}
              >
                {liveError ? "Unknown" : isSafe ? "Safe" : "Active"}
              </span>
            </div>
            <button
              type="button"
              onClick={signOut}
              className="mt-5 w-full rounded-[8px] border-2 border-[#101018] bg-[#101018] px-4 py-3 text-xs font-black uppercase tracking-[0.14em] text-white shadow-[4px_4px_0_#101018]"
            >
              Sign out
            </button>
            <button
              type="button"
              onClick={() => router.push("/iot")}
              className="mt-3 w-full rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-4 py-3 text-xs font-black uppercase tracking-[0.14em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5"
            >
              Open IoT Dashboard
            </button>
          </div>
        </header>

        {liveError && (
          <div
            role="alert"
            className="rounded-[8px] border-2 border-[#dc474f] bg-[#f8e6e6] p-4 text-sm font-bold text-[#b7333a]"
          >
            Live data unavailable: {liveError} The map and status below may be out of date.
          </div>
        )}

        <section className="grid gap-6 lg:grid-cols-[360px_1fr]">
          <aside className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
            <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
              Simulation Desk
            </p>
            <h2 className="mt-4 text-4xl font-black leading-none">
              Create an alert
            </h2>

            <div className="mt-8 space-y-6">
              <label className="block">
                <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Select node
                </span>
                <div className="mt-2">
                  <input
                    type="text"
                    inputMode="text"
                    value={nodeSearch}
                    onChange={(event) => {
                      setNodeSearch(event.target.value);
                      setSelectedNode("");
                      setSelectedHousehold(null);
                      setNodeOffset(0);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        selectFirstNodeOption();
                      }
                    }}
                    placeholder="Type node number or ID"
                    className="w-full min-w-0 rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                  />
                </div>
                <select
                  className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                  value={selectedNode}
                  onChange={(event) => {
                    selectNode(event.target.value).catch((error) => {
                      console.error("Node selection failed:", error);
                      setActionStatus("Could not load that node.");
                    });
                  }}
                >
                  <option value="">Select node</option>
                  {displayedNodeOptions.map((house) => {
                    const pageIndex = nodeOptions.findIndex(
                      (node) => node.node_id === house.node_id
                    );
                    const fallbackNumber =
                      pageIndex >= 0 ? nodeOffset + pageIndex + 1 : "?";

                    return (
                      <option key={house.node_id} value={house.node_id}>
                        Node {house.node_number ?? fallbackNumber} -{" "}
                        {house.node_id.slice(0, 8)}
                      </option>
                    );
                  })}
                </select>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={nodeOffset === 0 || Boolean(nodeSearch.trim())}
                    onClick={() => setNodeOffset((current) => Math.max(0, current - 200))}
                    className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:border-[#cfc5b2] disabled:text-[#817765]"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={nodeOptions.length < 200 || Boolean(nodeSearch.trim())}
                    onClick={() => setNodeOffset((current) => current + 200)}
                    className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:border-[#cfc5b2] disabled:text-[#817765]"
                  >
                    Next
                  </button>
                </div>
                {nodeListError && (
                  <span className="mt-2 block text-xs font-bold text-[#b7333a]">
                    {nodeListError}
                  </span>
                )}
                <span className="mt-2 block text-xs font-bold text-[#766f64]">
                  {nodeSearch.trim()
                    ? `Showing ${nodeOptions.length} matching node option(s).`
                    : `Showing nodes ${nodeOffset + 1}-${nodeOffset + nodeOptions.length}. Use Previous or Next to browse the dataset.`}
                </span>
              </label>

              <div>
                <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Incident
                </span>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  {incidentOptions.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => setIncidentType(item.value)}
                      className={`min-h-12 rounded-[8px] border-2 px-2 text-sm font-black transition ${
                        incidentType === item.value
                          ? "border-[#101018] bg-[#101018] text-white"
                          : "border-[#cfc5b2] bg-[#f7f3ea] text-[#101018] hover:border-[#101018]"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              {incidentType !== "intrusion" && (
                <div>
                  <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                    Severity
                  </span>
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {severityOptions.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setSeverity(option.value)}
                        className={`min-h-12 rounded-[8px] border-2 px-2 text-sm font-black transition ${
                          severity === option.value
                            ? "border-[#101018] bg-[#101018] text-white"
                            : "border-[#cfc5b2] bg-[#f7f3ea] text-[#101018] hover:border-[#101018]"
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div
                className={`rounded-[8px] border-2 p-4 ${
                  activeIncident?.tone === "red"
                    ? "border-[#dc474f] bg-[#fbefef]"
                    : activeIncident?.tone === "teal"
                      ? "border-[#54a399] bg-[#e9f4f1]"
                      : "border-[#5f86a8] bg-[#ecf2f8]"
                }`}
              >
                <p className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Selected Mode
                </p>
                <p className="mt-2 text-2xl font-black">
                  {activeIncident?.label}
                </p>
              </div>

              <div className="grid gap-3">
                <button
                  type="button"
                  onClick={triggerIncident}
                  disabled={!selectedNode || isWorking}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2] disabled:text-[#817765]"
                >
                  Trigger Incident
                </button>
                <button
                  type="button"
                  onClick={expandRisk}
                  disabled={isWorking}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
                >
                  Expand Risk
                </button>
                <button
                  type="button"
                  onClick={resolveIncident}
                  disabled={isWorking}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#54a399] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
                >
                  Resolve Latest
                </button>
                <button
                  type="button"
                  onClick={clearSimulation}
                  disabled={isWorking}
                  className="rounded-[8px] border-2 border-[#101018] bg-white px-4 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
                >
                  Clear Simulation
                </button>
                <button
                  type="button"
                  onClick={resetSimulation}
                  disabled={isWorking}
                  className="rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
                >
                  Reset All
                </button>
              </div>
              {actionStatus && (
                <p
                  role="status"
                  className={`rounded-[8px] border-2 p-3 text-sm font-bold ${
                    actionIsError
                      ? "border-[#dc474f] bg-[#f8e6e6] text-[#b7333a]"
                      : "border-[#cfc5b2] bg-[#f7f3ea] text-[#766f64]"
                  }`}
                >
                  {actionStatus}
                </p>
              )}
            </div>
          </aside>

          <section className="overflow-hidden rounded-[8px] border-2 border-[#101018] bg-[#101018] shadow-[8px_8px_0_#101018]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#101018] bg-white px-5 py-4">
              <div>
                <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                  Live Map
                </p>
                <h2 className="text-3xl font-black leading-tight">
                  Risk propagation grid
                </h2>
              </div>
              <div className="flex flex-wrap gap-2 text-xs font-black uppercase tracking-[0.12em]">
                <span className="rounded-full bg-[#16a34a] px-3 py-2 text-white">
                  Hospital
                </span>
                <span className="rounded-full bg-[#2563eb] px-3 py-2 text-white">
                  Police
                </span>
                <span className="rounded-full bg-[#f97316] px-3 py-2 text-white">
                  Fire station
                </span>
                <span className="rounded-full bg-[#54a399] px-3 py-2 text-white">
                  Safe
                </span>
                <span className="rounded-full bg-[#f0d35f] px-3 py-2">
                  Warning
                </span>
                <span className="rounded-full bg-[#dc474f] px-3 py-2 text-white">
                  Danger
                </span>
              </div>
            </div>
            <div className="h-[min(68vh,640px)] min-h-[420px]">
              <MapView
                state={liveState}
                emergency={emergency}
                selectedNodeId={selectedNode}
                selectedHousehold={selectedHousehold}
                hiddenIncidentIds={hiddenIncidentIds}
                responseView="simulator"
                forecast={forecast}
                onNodeSelect={(nodeId) => {
                  selectNode(nodeId).catch((error) => {
                    console.error("Node selection failed:", error);
                    setActionStatus("Could not load that node.");
                  });
                }}
              />
            </div>
          </section>
        </section>

        <SpreadForecastPanel forecasts={forecast.filter((f) => !hiddenIncidentIds.includes(f.incidentId))} />

        <section className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                Area Scores
              </p>
              <h2 className="mt-2 text-3xl font-black">
                Risk Score / Safety Score
              </h2>
            </div>
            <p className="max-w-xl text-sm font-bold leading-6 text-[#766f64]">
              Risk Score = active fire risk + gas risk + intrusion risk. Safety
              Score = 100 - Risk Score.
            </p>
          </div>

          <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {areaScores
              .slice()
              .sort((a, b) => b.riskScore - a.riskScore)
              .map((score) => (
                <article
                  key={score.area}
                  className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-lg font-black">{score.area}</p>
                      <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#817765]">
                        {score.zone}
                      </p>
                    </div>
                    <span
                      className={`rounded-full px-3 py-2 text-xs font-black ${
                        score.riskScore > 70
                          ? "bg-[#dc474f] text-white"
                          : score.riskScore > 35
                            ? "bg-[#f0d35f]"
                            : "bg-[#54a399] text-white"
                      }`}
                    >
                      {score.riskScore}
                    </span>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-3 text-sm font-bold text-[#766f64]">
                    <p>Safety {score.safetyScore}</p>
                    <p>Nodes {score.affectedNodes}</p>
                    <p>Fire {score.fireRisk}</p>
                    <p>Gas {score.gasRisk}</p>
                    <p>Intrusion {score.intrusionRisk}</p>
                  </div>
                </article>
              ))}
          </div>
        </section>
      </motion.section>
    </main>
  );
}
