"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient, type User } from "@supabase/supabase-js";
import { useEmergencyResponse, useSimulationState } from "../../lib/useLiveData";
import ResidentHomeCamera from "../../components/ResidentHomeCamera";
import {
  APPROXIMATE_ACCURACY_M,
  formatAccuracy,
  getPrecisePosition,
  type GpsFix,
} from "../../lib/preciseLocation";

type NearestNode = {
  node_id: string;
  node_number?: number | null;
  nodeNumber?: number | null;
  latitude: number;
  longitude: number;
  area: string;
  distanceMeters: number;
};

type LocationCheck = {
  state: "idle" | "locating" | "updated" | "confirmed" | "approximate" | "far" | "error";
  message: string;
  fix?: GpsFix;
  nearest?: NearestNode;
};

type ContextNode = { node_id: string; node_number?: number | null; latitude: number; longitude: number };
type ContextFacility = {
  id: string;
  name: string;
  kind: "hospital" | "fire_station" | "ambulance" | "police_station";
  latitude: number;
  longitude: number;
  phone?: string;
  distanceMeters?: number;
};

/** A GPS match farther than this from any node is treated as "outside the coverage area". */
const MAX_NODE_DISTANCE_M = 1500;

const MapView = dynamic(() => import("../../components/MapView"), {
  ssr: false,
});

type ResidentIncident = {
  incident_id: string;
  title: string;
  description?: string;
  incident_type: string;
  severity: number;
  status: string;
  started_at?: string;
  origin_node_id: string;
  distanceMeters: number;
  notifyRadius: number;
  area: string;
};

type ResidentProfile = {
  node_id: string;
  node_number?: number | null;
  area: string;
  latitude: number;
  longitude: number;
  full_name?: string;
  phone_number?: string;
  emergency_contact_name?: string;
  emergency_contact_phone?: string;
};

type PoliceStation = {
  name: string;
  phone: string;
  distanceMeters: number;
};

type FireStation = {
  name: string;
  phone: string;
  distanceMeters: number;
};

type Ambulance = {
  name: string;
  hospital: string;
  phone: string;
  distanceMeters: number;
};

export default function ResidentDashboardPage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<ResidentProfile | null>(null);
  const [incidents, setIncidents] = useState<ResidentIncident[]>([]);
  const [policeStations, setPoliceStations] = useState<PoliceStation[]>([]);
  const [ambulances, setAmbulances] = useState<Ambulance[]>([]);
  const [status, setStatus] = useState("Loading resident dashboard...");
  const [needsSetup, setNeedsSetup] = useState(false);
  const [locationCheck, setLocationCheck] = useState<LocationCheck>({ state: "idle", message: "" });
  const [contextNodes, setContextNodes] = useState<ContextNode[]>([]);
  const [contextFacilities, setContextFacilities] = useState<ContextFacility[]>([]);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const supabase = useMemo(() => {
    if (!supabaseUrl || !supabaseAnonKey) return null;
    return createClient(supabaseUrl, supabaseAnonKey);
  }, [supabaseUrl, supabaseAnonKey]);

  const activeIncidents = useMemo(
    () => incidents.filter((incident) => incident.status === "active"),
    [incidents]
  );
  const activeIncidentIds = useMemo(
    () => activeIncidents.map((incident) => incident.incident_id),
    [activeIncidents]
  );
  const hasIntrusionIncident = activeIncidents.some(
    (incident) => incident.incident_type === "intrusion"
  );
  const hasActiveIncident = activeIncidents.length > 0;
  const hasFireOrGasIncident = activeIncidents.some(
    (incident) =>
      incident.incident_type === "fire" || incident.incident_type === "gas" || incident.incident_type === "water"
  );
  // The closest active incident drives the routes shown on the resident map.
  const focusIncident = useMemo(
    () =>
      activeIncidents.reduce<ResidentIncident | null>(
        (best, incident) =>
          !best || incident.distanceMeters < best.distanceMeters ? incident : best,
        null
      ),
    [activeIncidents]
  );
  const getToken = useCallback(async () => {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data.session?.access_token ?? null;
  }, [supabase]);

  const profileNodeLabel = profile?.node_id
    ? `Node ${profile.node_number ?? "?"} - ${profile.node_id.slice(0, 8)}`
    : needsSetup
      ? "Not linked yet"
      : "Loading";

  const { data: liveState } = useSimulationState(Boolean(profile) && hasActiveIncident, 4000);
  const { data: emergency } = useEmergencyResponse("resident", {
    incidentId: focusIncident?.incident_id,
    signature: focusIncident?.incident_id ?? "",
    enabled: Boolean(profile),
  });
  const fireStations: FireStation[] = useMemo(() => {
    const station = emergency?.[0]?.fireStation;
    return station
      ? [
          {
            name: station.name,
            phone: station.phone ?? "101",
            distanceMeters: station.routeDistanceMeters ?? station.distanceMeters,
          },
        ]
      : [];
  }, [emergency]);

  const loadDashboard = useCallback(async () => {
    if (!supabase) {
      setStatus("Supabase public keys are missing.");
      return false;
    }

    const { data } = await supabase.auth.getSession();
    const session = data.session;

    if (!session) {
      router.replace("/resident/login");
      return false;
    }

    setUser(session.user);

    let response: Response;
    try {
      response = await fetch("/api/resident/incidents", {
        headers: { Authorization: `Bearer ${session.access_token}` },
        cache: "no-store",
      });
    } catch {
      // Server restarting / recompiling or network blip: keep the last data and retry quietly.
      setStatus("Connection to the SafeLink server was interrupted. Retrying...");
      return true;
    }
    const payload = await response.json().catch(() => null);

    if (response.status === 401) {
      router.replace("/resident/login");
      return false;
    }

    if (!response.ok) {
      setStatus(payload?.error || "Could not load resident incidents.");
      return true;
    }

    if (!payload?.profile || payload?.needsSetup) {
      setNeedsSetup(true);
      setProfile(payload?.profile ?? null);
      setIncidents([]);
      setStatus(payload?.error || "");
      return true;
    }

    setNeedsSetup(false);
    setProfile(payload.profile);
    setIncidents(Array.isArray(payload.incidents) ? payload.incidents : []);
    setStatus("");
    return true;
  }, [router, supabase]);

  useEffect(() => {
    if (!profile?.node_id || !hasIntrusionIncident) return;

    fetch(`/api/get-nearby-police?nodeId=${profile.node_id}`)
      .then((response) => (response.ok ? response.json() : []))
      .then((data) => setPoliceStations(Array.isArray(data) ? data.slice(0, 3) : []))
      .catch((error) => {
        console.error("Nearby police load failed:", error);
        setPoliceStations([]);
      });
  }, [hasIntrusionIncident, profile?.node_id]);

  useEffect(() => {
    if (!profile?.node_id || !hasActiveIncident) return;

    fetch(`/api/get-nearby-ambulances?nodeId=${profile.node_id}`)
      .then((response) => (response.ok ? response.json() : []))
      .then((data) => setAmbulances(Array.isArray(data) ? data : []))
      .catch((error) => {
        console.error("Nearby ambulances load failed:", error);
        setAmbulances([]);
      });
  }, [hasActiveIncident, profile?.node_id]);

  // Non-overlapping refresh every 5 s (the next load starts only after the previous one finished).
  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;

    const tick = async () => {
      let keepGoing = true;
      try {
        keepGoing = await loadDashboard();
      } catch (error) {
        console.warn("Resident dashboard load failed:", error);
        setStatus("Could not reach the SafeLink server. Retrying...");
      }
      if (!stopped && keepGoing) timer = window.setTimeout(tick, 5000);
    };

    tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [loadDashboard]);

  // ---- GPS: find the household node closest to where the resident is right now ----
  const saveNode = useCallback(
    async (nearest: NearestNode) => {
      if (!supabase) return false;
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) return false;

      const response = await fetch("/api/resident/profile", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId: nearest.node_id }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error || "Could not update your household node.");
      }
      return true;
    },
    [supabase]
  );

  const runLocationCheck = useCallback(
    async (currentNodeId?: string | null) => {
      setLocationCheck({ state: "locating", message: "Finding your current location (this can take up to 12 seconds)..." });

      try {
        const fix = await getPrecisePosition();
        const params = new URLSearchParams({
          latitude: String(fix.latitude),
          longitude: String(fix.longitude),
        });
        const response = await fetch(`/api/get-nearest-household?${params}`, { cache: "no-store" });
        const nearest = (await response.json().catch(() => null)) as (NearestNode & { error?: string }) | null;

        if (!response.ok || !nearest?.node_id) {
          setLocationCheck({
            state: "error",
            fix,
            message: nearest?.error || "Could not match your location to a household node.",
          });
          return;
        }

        const label = `Node ${nearest.node_number ?? nearest.nodeNumber ?? "?"} (${nearest.area})`;
        const where = `You are ${Math.round(nearest.distanceMeters)} m from it · GPS accuracy ${formatAccuracy(fix.accuracy)}.`;

        if (fix.accuracy > APPROXIMATE_ACCURACY_M) {
          setLocationCheck({
            state: "approximate",
            fix,
            nearest,
            message: `Your device only reported an approximate location (${formatAccuracy(fix.accuracy)}), usually from Wi-Fi or the internet provider on a laptop. The nearest node to that guess is ${label}. Your node was NOT changed automatically.`,
          });
          return;
        }

        if (nearest.distanceMeters > MAX_NODE_DISTANCE_M) {
          setLocationCheck({
            state: "far",
            fix,
            nearest,
            message: `There is no household node near your current position — the closest is ${label}, ${(nearest.distanceMeters / 1000).toFixed(1)} km away. Your node was not changed.`,
          });
          return;
        }

        if (nearest.node_id === currentNodeId) {
          setLocationCheck({ state: "confirmed", fix, nearest, message: `Location confirmed: you are at ${label}. ${where}` });
          return;
        }

        await saveNode(nearest);
        setLocationCheck({ state: "updated", fix, nearest, message: `Household node updated to ${label} from your current location. ${where}` });
        await loadDashboard();
      } catch (error) {
        setLocationCheck({
          state: "error",
          message: error instanceof Error ? error.message : "Could not get your location.",
        });
      }
    },
    [loadDashboard, saveNode]
  );

  // Every fresh login (…/dashboard?locate=1) re-checks GPS once and updates the node if needed.
  const locateRequested = useRef(false);
  useEffect(() => {
    if (locateRequested.current || !profile?.node_id) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("locate") !== "1") return;
    locateRequested.current = true;
    window.history.replaceState(null, "", window.location.pathname);
    const timeout = window.setTimeout(() => runLocationCheck(profile.node_id), 0);
    return () => window.clearTimeout(timeout);
  }, [profile?.node_id, runLocationCheck]);

  // Neighbourhood context for the map: nearby nodes and the closest emergency services.
  useEffect(() => {
    if (profile?.latitude === undefined || profile?.longitude === undefined) return;
    const { latitude, longitude } = profile;
    const d = 0.004; // ≈ 450 m
    const bounds = new URLSearchParams({
      south: String(latitude - d),
      north: String(latitude + d),
      west: String(longitude - d),
      east: String(longitude + d),
      limit: "400",
    });

    fetch(`/api/get-households?${bounds}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => setContextNodes(Array.isArray(rows) ? rows : []))
      .catch(() => setContextNodes([]));

    fetch(`/api/nearby-facilities?latitude=${latitude}&longitude=${longitude}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => setContextFacilities(Array.isArray(rows) ? rows : []))
      .catch(() => setContextFacilities([]));
  }, [profile?.latitude, profile?.longitude]); // eslint-disable-line react-hooks/exhaustive-deps

  const signOut = async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
    router.push("/");
  };

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto w-full max-w-[1180px] px-5 py-10 sm:px-8 lg:px-10">
        <header className="flex flex-wrap items-start justify-between gap-5">
          <div>
            <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
              Resident Portal
            </p>
            <h1 className="max-w-4xl text-[clamp(3rem,8vw,6.8rem)] font-black leading-[0.86] tracking-normal">
              Your area
              <br />
              <span className="text-[#dc474f]">incident feed</span>
            </h1>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/resident/profile"
              className="rounded-[8px] border-2 border-[#101018] bg-white px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018]"
            >
              Profile
            </Link>
            <Link
              href="/"
              className="rounded-[8px] border-2 border-[#101018] bg-white px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018]"
            >
              Home
            </Link>
            <button
              type="button"
              onClick={signOut}
              className="rounded-[8px] border-2 border-[#101018] bg-[#101018] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018]"
            >
              Sign out
            </button>
          </div>
        </header>

        {locationCheck.state !== "idle" && (
          <div
            role="status"
            data-testid="location-banner"
            className={`mt-8 flex flex-wrap items-center justify-between gap-4 rounded-[8px] border-2 p-4 text-sm font-bold ${
              locationCheck.state === "updated" || locationCheck.state === "confirmed"
                ? "border-[#54a399] bg-[#e7f2ef] text-[#285f58]"
                : locationCheck.state === "locating"
                  ? "border-[#cfc5b2] bg-white text-[#766f64]"
                  : "border-[#d9a400] bg-[#fff8db] text-[#6f5b15]"
            }`}
          >
            <span className="max-w-3xl">{locationCheck.message}</span>
            <span className="flex flex-wrap gap-2">
              {locationCheck.state === "approximate" && locationCheck.nearest && (
                <button
                  type="button"
                  onClick={async () => {
                    const nearest = locationCheck.nearest!;
                    try {
                      await saveNode(nearest);
                      setLocationCheck({
                        state: "updated",
                        fix: locationCheck.fix,
                        nearest,
                        message: `Household node updated to Node ${nearest.node_number ?? nearest.nodeNumber ?? "?"} (${nearest.area}).`,
                      });
                      await loadDashboard();
                    } catch (error) {
                      setLocationCheck({ state: "error", message: error instanceof Error ? error.message : "Update failed." });
                    }
                  }}
                  className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.1em]"
                >
                  Use this location anyway
                </button>
              )}
              {locationCheck.state !== "locating" && (
                <button
                  type="button"
                  onClick={() => setLocationCheck({ state: "idle", message: "", fix: locationCheck.fix })}
                  className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.1em]"
                >
                  Dismiss
                </button>
              )}
            </span>
          </div>
        )}

        {needsSetup && (
          <div
            role="alert"
            className="mt-8 flex flex-wrap items-center justify-between gap-4 rounded-[8px] border-2 border-[#d9a400] bg-[#fff8db] p-5 shadow-[6px_6px_0_#101018]"
          >
            <div>
              <p className="text-lg font-black">Finish setting up your resident profile</p>
              <p className="mt-1 text-sm font-bold text-[#6f5b15]">
                {status ||
                  "Your account is not linked to a household node yet, so we cannot show nearby incidents."}{" "}
                Link your home node once and the dashboard will work automatically.
              </p>
            </div>
            <Link
              href="/resident/profile"
              className="rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018]"
            >
              Set up profile
            </Link>
          </div>
        )}

        <section className="mt-10 grid gap-6 lg:grid-cols-[320px_1fr]">
          <aside className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
            <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
              Resident Node
            </p>
            <p className="mt-4 break-all text-2xl font-black">
              {profileNodeLabel}
            </p>
            {profile?.node_id && (
              <p className="mt-2 break-all text-xs font-bold text-[#766f64]">
                ID: {profile.node_id}
              </p>
            )}
            <div className="mt-5 space-y-3 text-sm font-bold text-[#766f64]">
              <p>Area: {profile?.area ?? "-"}</p>
              <p>Email: {user?.email ?? "-"}</p>
              <p>Name: {profile?.full_name || "-"}</p>
              <p>Phone: {profile?.phone_number || "-"}</p>
              <p>
                Emergency: {profile?.emergency_contact_name || "-"}
                {profile?.emergency_contact_phone ? ` (${profile.emergency_contact_phone})` : ""}
              </p>
              <p>Access: read-only</p>
            </div>

            <div className="mt-6 border-t-2 border-[#f0eadf] pt-5">
              <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                Your location
              </p>
              {locationCheck.fix ? (
                <p className="mt-2 text-xs font-bold text-[#766f64]">
                  GPS: {locationCheck.fix.latitude.toFixed(5)}, {locationCheck.fix.longitude.toFixed(5)} (
                  {formatAccuracy(locationCheck.fix.accuracy)})
                </p>
              ) : (
                <p className="mt-2 text-xs font-bold text-[#766f64]">
                  Checked automatically every time you log in.
                </p>
              )}
              <button
                type="button"
                disabled={locationCheck.state === "locating" || !profile}
                onClick={() => runLocationCheck(profile?.node_id)}
                className="mt-3 w-full rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-4 py-3 text-xs font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
              >
                {locationCheck.state === "locating" ? "Locating..." : "Update my location"}
              </button>
            </div>
          </aside>

          <section className="grid gap-6">
            <section className="overflow-hidden rounded-[8px] border-2 border-[#101018] bg-[#101018] shadow-[8px_8px_0_#101018]">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#101018] bg-white px-5 py-4">
                <div>
                  <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                    Resident Map
                  </p>
                  <h2 className="text-3xl font-black leading-tight">
                    Active routes and affected cells
                  </h2>
                </div>
                <div className="flex flex-wrap gap-2 text-xs font-black uppercase tracking-[0.12em]">
                  <span className="rounded-full bg-[#16a34a] px-3 py-2 text-white">
                    Hospital
                  </span>
                  <span className="rounded-full bg-[#54a399] px-3 py-2 text-white">
                    Ambulance
                  </span>
                  <span className="rounded-full bg-[#f97316] px-3 py-2 text-white">
                    Fire Station
                  </span>
                  <span className="rounded-full bg-[#2563eb] px-3 py-2 text-white">
                    Police
                  </span>
                </div>
              </div>
              <div className="h-[min(58vh,560px)] min-h-[380px]">
                <MapView
                  state={liveState}
                  emergency={emergency}
                  incidentFilter={activeIncidentIds}
                  selectedNodeId={profile?.node_id}
                  selectedHousehold={
                    profile
                      ? {
                          node_id: profile.node_id,
                          latitude: profile.latitude,
                          longitude: profile.longitude,
                        }
                      : null
                  }
                  responseView="resident"
                  contextNodes={contextNodes}
                  contextFacilities={contextFacilities}
                  gpsFix={locationCheck.fix ?? null}
                />
              </div>
            </section>

            {profile?.node_id && <ResidentHomeCamera nodeId={profile.node_id} getToken={getToken} />}

            <section className="rounded-[8px] border-2 border-[#101018] bg-white shadow-[8px_8px_0_#101018]">
            <div className="border-b-2 border-[#101018] px-5 py-4">
              <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                Relevant Incidents
              </p>
              <h2 className="text-3xl font-black">Active and past alerts</h2>
            </div>

            {status && (
              <p className="m-5 rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-4 text-sm font-bold text-[#766f64]">
                {status}
              </p>
            )}

            {!status && incidents.length === 0 && (
              <p className="m-5 rounded-[8px] border-2 border-[#54a399] bg-[#e9f4f1] p-4 text-sm font-bold text-[#33786f]">
                No active or past incidents are relevant to this node.
              </p>
            )}

            <div className="divide-y-2 divide-[#eee3d3]">
              {incidents.map((incident) => (
                <article key={incident.incident_id} className="p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-black uppercase tracking-[0.2em] text-[#817765]">
                        {incident.incident_type} / severity {incident.severity}
                      </p>
                      <h3 className="mt-2 text-2xl font-black">
                        {incident.title}
                      </h3>
                    </div>
                    <span
                      className={`rounded-full border-2 px-3 py-2 text-xs font-black uppercase tracking-[0.12em] ${
                        incident.status === "active"
                          ? "border-[#dc474f] bg-[#fbefef] text-[#b7333a]"
                          : "border-[#54a399] bg-[#e9f4f1] text-[#33786f]"
                      }`}
                    >
                      {incident.status}
                    </span>
                  </div>
                  <p className="mt-3 text-sm font-bold leading-6 text-[#766f64]">
                    {incident.area} / {incident.distanceMeters} m away / alert
                    radius {incident.notifyRadius} m
                  </p>
                  <p className="mt-2 text-xs font-bold text-[#817765]">
                    {incident.started_at
                      ? new Date(incident.started_at).toLocaleString()
                      : "No timestamp"}
                  </p>
                  {incident.incident_type === "intrusion" &&
                    policeStations.length > 0 && (
                      <div className="mt-4 rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] p-4">
                        <p className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                          Nearby Police Stations
                        </p>
                        <div className="mt-3 grid gap-3">
                          {policeStations.map((station) => (
                            <div
                              key={`${incident.incident_id}-${station.name}`}
                              className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-[#eee3d3] pt-3 first:border-t-0 first:pt-0"
                            >
                              <div>
                                <p className="text-sm font-black">
                                  {station.name}
                                </p>
                                <p className="text-xs font-bold text-[#766f64]">
                                  {(station.distanceMeters / 1000).toFixed(2)} km
                                  away
                                </p>
                              </div>
                              <a
                                href={`tel:${station.phone}`}
                                className="rounded-[8px] border-2 border-[#101018] bg-white px-4 py-2 text-xs font-black uppercase tracking-[0.12em] shadow-[3px_3px_0_#101018]"
                              >
                                Call
                              </a>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                </article>
              ))}
            </div>
          </section>

          {hasActiveIncident && ambulances.length > 0 && (
            <section className="rounded-[8px] border-2 border-[#101018] bg-white shadow-[8px_8px_0_#101018]">
              <div className="border-b-2 border-[#101018] px-5 py-4">
                <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                  Nearby Ambulances
                </p>
                <h2 className="text-3xl font-black">Available emergency transport</h2>
              </div>
              <div className="divide-y-2 divide-[#eee3d3]">
                {ambulances.map((ambulance) => (
                  <article
                    key={ambulance.name}
                    className="flex flex-wrap items-center justify-between gap-3 p-5"
                  >
                    <div>
                      <h3 className="text-xl font-black">{ambulance.name}</h3>
                      <p className="mt-1 text-sm font-bold text-[#766f64]">
                        {ambulance.hospital} /{" "}
                        {(ambulance.distanceMeters / 1000).toFixed(2)} km away
                      </p>
                    </div>
                    <a
                      href={`tel:${ambulance.phone}`}
                      className="rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] text-white shadow-[3px_3px_0_#101018]"
                    >
                      Call
                    </a>
                  </article>
                ))}
              </div>
            </section>
          )}

          {hasFireOrGasIncident && fireStations.length > 0 && (
            <section className="rounded-[8px] border-2 border-[#101018] bg-white shadow-[8px_8px_0_#101018]">
              <div className="border-b-2 border-[#101018] px-5 py-4">
                <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                  Fire Response
                </p>
                <h2 className="text-3xl font-black">Nearest station to call</h2>
              </div>
              <div className="divide-y-2 divide-[#eee3d3]">
                {fireStations.map((station, index) => (
                  <article
                    key={`${station.name}-${station.phone}-${station.distanceMeters}-${index}`}
                    className="flex flex-wrap items-center justify-between gap-3 p-5"
                  >
                    <div>
                      <h3 className="text-xl font-black">{station.name}</h3>
                      <p className="mt-1 text-sm font-bold text-[#766f64]">
                        {(station.distanceMeters / 1000).toFixed(2)} km away
                      </p>
                    </div>
                    <a
                      href={`tel:${station.phone || "101"}`}
                      className="rounded-[8px] border-2 border-[#101018] bg-[#f97316] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] text-white shadow-[3px_3px_0_#101018]"
                    >
                      Call
                    </a>
                  </article>
                ))}
              </div>
            </section>
          )}
          </section>
        </section>
      </section>
    </main>
  );
}
