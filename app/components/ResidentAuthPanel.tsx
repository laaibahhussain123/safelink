"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { APPROXIMATE_ACCURACY_M, formatAccuracy, getPrecisePosition } from "../lib/preciseLocation";
import { nearestAreaProfile } from "../lib/simulationProfiles";

type ResidentAuthPanelProps = {
  mode: "login" | "signup";
};

type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

type DetectedHousehold = Household & {
  area: string;
  distanceMeters: number;
  nodeNumber?: number | null;
  gpsLatitude?: number;
  gpsLongitude?: number;
};

export default function ResidentAuthPanel({ mode }: ResidentAuthPanelProps) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [emergencyContactName, setEmergencyContactName] = useState("");
  const [emergencyContactPhone, setEmergencyContactPhone] = useState("");
  const [nodeOptions, setNodeOptions] = useState<Household[]>([]);
  const [selectedNode, setSelectedNode] = useState("");
  const [selectedNodeNumber, setSelectedNodeNumber] = useState<number | null>(
    null
  );
  const [detectedArea, setDetectedArea] = useState("");
  const [locationMessage, setLocationMessage] = useState("");
  const [useManualNodePicker, setUseManualNodePicker] = useState(false);
  const [nodeOffset, setNodeOffset] = useState(0);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [detectingLocation, setDetectingLocation] = useState(false);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const isConfigured = Boolean(supabaseUrl && supabaseAnonKey);
  const isSignup = mode === "signup";

  const selectedHousehold = useMemo(
    () => nodeOptions.find((node) => node.node_id === selectedNode) ?? null,
    [nodeOptions, selectedNode]
  );
  const selectedArea = selectedHousehold
    ? nearestAreaProfile(
        selectedHousehold.latitude,
        selectedHousehold.longitude
      ).area
    : detectedArea;
  const selectedNodeLabel = selectedNode
    ? `Node ${selectedNodeNumber ?? "?"} - ${selectedNode.slice(0, 8)}`
    : "";

  const assignNearestNode = useCallback(
    async (latitude: number, longitude: number, accuracy?: number) => {
      const params = new URLSearchParams({
        latitude: String(latitude),
        longitude: String(longitude),
      });
      const response = await fetch(`/api/get-nearest-household?${params}`);
      const payload = (await response.json()) as
        | DetectedHousehold
        | { error?: string };

      if (!response.ok || !("node_id" in payload)) {
        throw new Error(
          "error" in payload && payload.error
            ? payload.error
            : "Could not detect the nearest node."
        );
      }

      setSelectedNode(payload.node_id);
      setSelectedNodeNumber(payload.nodeNumber ?? null);
      setDetectedArea(payload.area);
      setUseManualNodePicker(false);
      const approximate = accuracy !== undefined && accuracy > APPROXIMATE_ACCURACY_M;
      setLocationMessage(
        `GPS matched to Node ${payload.nodeNumber ?? "?"} - ${payload.node_id.slice(0, 8)} in ${payload.area} (${payload.distanceMeters} m away${
          accuracy !== undefined ? `, accuracy ${formatAccuracy(accuracy)}` : ""
        }).${
          approximate
            ? " This location is only approximate (Wi-Fi/IP based) — if it is wrong, use your phone, or pick your node manually below."
            : ""
        }`
      );
      if (approximate) setUseManualNodePicker(true);
    },
    []
  );

  const requestSignupLocation = useCallback(() => {
    if (!isSignup) return;

    if (!navigator.geolocation) {
      setUseManualNodePicker(true);
      setLocationMessage(
        "Location access is not available in this browser. Select your node manually to continue."
      );
      return;
    }

    setDetectingLocation(true);
    setLocationMessage("Detecting your location to assign the nearest node...");

    getPrecisePosition()
      .then((fix) =>
        assignNearestNode(fix.latitude, fix.longitude, fix.accuracy).catch((error) => {
          console.error("Nearest node lookup failed:", error);
          setUseManualNodePicker(true);
          setLocationMessage(
            "We could not match your GPS location to a node. Select your node manually to continue."
          );
        })
      )
      .catch((error) => {
        setUseManualNodePicker(true);
        setLocationMessage(
          `${error instanceof Error ? error.message : "Location unavailable."} You can also select your node manually.`
        );
      })
      .finally(() => setDetectingLocation(false));
  }, [assignNearestNode, isSignup]);

  const loadNodeOptions = useCallback(async () => {
    const params = new URLSearchParams({
      limit: "200",
      offset: String(nodeOffset),
    });
    const response = await fetch(`/api/get-households?${params.toString()}`);
    const data = await response.json();

    setNodeOptions(Array.isArray(data) ? data : []);
  }, [nodeOffset]);

  useEffect(() => {
    if (!isSignup || !useManualNodePicker) return;

    const timeout = window.setTimeout(() => {
      loadNodeOptions().catch((error) => {
        console.error("Resident node picker failed:", error);
        setNodeOptions([]);
      });
    }, 0);

    return () => window.clearTimeout(timeout);
  }, [isSignup, loadNodeOptions, useManualNodePicker]);

  useEffect(() => {
    if (!isSignup) return;

    const timeout = window.setTimeout(() => {
      requestSignupLocation();
    }, 0);

    return () => window.clearTimeout(timeout);
  }, [isSignup, requestSignupLocation]);

  useEffect(() => {
    if (!status) return;

    const timeout = window.setTimeout(() => setStatus(""), 10000);
    return () => window.clearTimeout(timeout);
  }, [status]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (!isConfigured || !supabaseUrl || !supabaseAnonKey) {
      setStatus("Add Supabase public keys in .env.local first.");
      return;
    }

    if (isSignup && !selectedNode) {
      setStatus(
        useManualNodePicker
          ? "Select your house node first."
          : "Enable location access so we can assign your nearest node."
      );
      return;
    }

    setLoading(true);
    setStatus("");

    const supabase = createClient(supabaseUrl, supabaseAnonKey);
    const result = isSignup
      ? await supabase.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/resident/dashboard`,
            data: {
              resident_role: "resident",
              node_id: selectedNode,
              node_number: selectedNodeNumber,
              full_name: fullName,
              phone_number: phoneNumber,
              emergency_contact_name: emergencyContactName,
              emergency_contact_phone: emergencyContactPhone,
            },
          },
        })
      : await supabase.auth.signInWithPassword({ email, password });

    if (result.error) {
      setLoading(false);
      setStatus(result.error.message);
      return;
    }

    const session = result.data.session;

    if (!session) {
      setLoading(false);
      setStatus(
        "Account created. After email confirmation, you will be sent to the resident dashboard."
      );
      return;
    }

    if (!isSignup) {
      setLoading(false);
      router.push("/resident/dashboard?locate=1");
      router.refresh();
      return;
    }

    const profileResponse = await fetch("/api/resident/profile", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nodeId: selectedNode,
        fullName,
        phoneNumber,
        emergencyContactName,
        emergencyContactPhone,
      }),
    });

    setLoading(false);

    if (!profileResponse.ok) {
      const payload = await profileResponse.json().catch(() => null);
      setStatus(payload?.error || "Could not save resident node.");
      return;
    }

    router.push("/resident/dashboard");
    router.refresh();
  };

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto grid min-h-[calc(100vh-56px)] w-full max-w-[1120px] gap-8 px-5 py-10 sm:px-8 lg:grid-cols-[1fr_440px] lg:items-center lg:px-10">
        <div>
          <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
            Resident Portal
          </p>
          <h1 className="text-[clamp(3.2rem,8vw,7rem)] font-black leading-[0.86] tracking-normal">
            Area alerts
            <br />
            <span className="text-[#dc474f]">read only</span>
          </h1>
          <p className="mt-8 max-w-xl text-lg leading-8 text-[#766f64]">
            Residents choose their household node and view only incidents that
            can affect that node. The portal does not create, resolve, or delete
            incidents.
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="rounded-[8px] border-2 border-[#101018] bg-white p-6 shadow-[8px_8px_0_#101018]"
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
                SafeLink
              </p>
              <h2 className="mt-3 text-4xl font-black leading-none">
                {isSignup ? "Resident signup" : "Resident login"}
              </h2>
            </div>
            <Link
              href="/"
              className="rounded-full border-2 border-[#101018] px-4 py-2 text-xs font-black uppercase tracking-[0.12em] transition hover:bg-[#101018] hover:text-white"
            >
              Home
            </Link>
          </div>

          <div className="mt-8 space-y-5">
            {isSignup && (
              <>
                <label className="block">
                  <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                    Full name
                  </span>
                  <input
                    className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                    type="text"
                    value={fullName}
                    onChange={(event) => setFullName(event.target.value)}
                    required
                  />
                </label>

                <label className="block">
                  <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                    Phone number
                  </span>
                  <input
                    className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                    type="tel"
                    value={phoneNumber}
                    onChange={(event) => setPhoneNumber(event.target.value)}
                    required
                  />
                </label>

                <label className="block">
                  <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                    Emergency contact name
                  </span>
                  <input
                    className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                    type="text"
                    value={emergencyContactName}
                    onChange={(event) =>
                      setEmergencyContactName(event.target.value)
                    }
                    required
                  />
                </label>

                <label className="block">
                  <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                    Emergency contact phone
                  </span>
                  <input
                    className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                    type="tel"
                    value={emergencyContactPhone}
                    onChange={(event) =>
                      setEmergencyContactPhone(event.target.value)
                    }
                    required
                  />
                </label>
              </>
            )}

            {isSignup && (
              <div className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-4">
                <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Household node
                </span>
                {useManualNodePicker ? (
                  <div className="mt-3">
                    <select
                      className="w-full rounded-[8px] border-2 border-[#101018] bg-white px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                      value={selectedNode}
                      onChange={(event) => {
                        const nextNode = event.target.value;
                        const optionIndex = nodeOptions.findIndex(
                          (node) => node.node_id === nextNode
                        );

                        setSelectedNode(nextNode);
                        setSelectedNodeNumber(
                          optionIndex >= 0
                            ? nodeOptions[optionIndex].node_number ??
                                nodeOffset + optionIndex + 1
                            : null
                        );
                        setDetectedArea("");
                      }}
                      required
                    >
                      <option value="">Select your node</option>
                      {nodeOptions.map((house, index) => (
                        <option key={house.node_id} value={house.node_id}>
                          Node {house.node_number ?? nodeOffset + index + 1} -{" "}
                          {house.node_id.slice(0, 8)}
                        </option>
                      ))}
                    </select>
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={nodeOffset === 0}
                        onClick={() =>
                          setNodeOffset((current) => Math.max(0, current - 200))
                        }
                        className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:border-[#cfc5b2] disabled:text-[#817765]"
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        disabled={nodeOptions.length < 200}
                        onClick={() =>
                          setNodeOffset((current) => current + 200)
                        }
                        className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] disabled:cursor-not-allowed disabled:border-[#cfc5b2] disabled:text-[#817765]"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3">
                    <p className="text-lg font-black">
                      {selectedNodeLabel || "Detecting nearest node..."}
                    </p>
                    {selectedNode && (
                      <p className="mt-1 break-all text-xs font-bold text-[#766f64]">
                        ID: {selectedNode}
                      </p>
                    )}
                  </div>
                )}
                <p className="mt-2 text-xs font-bold text-[#766f64]">
                  {selectedArea
                    ? `Area: ${selectedArea}`
                    : locationMessage ||
                      `Showing nodes ${nodeOffset + 1}-${nodeOffset + nodeOptions.length}.`}
                </p>
                {locationMessage && selectedArea && (
                  <p className="mt-2 text-xs font-bold text-[#766f64]">
                    {locationMessage}
                  </p>
                )}
                {useManualNodePicker && (
                  <button
                    type="button"
                    onClick={requestSignupLocation}
                    disabled={detectingLocation}
                    className="mt-3 rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em] shadow-[3px_3px_0_#101018] disabled:cursor-not-allowed disabled:border-[#cfc5b2] disabled:text-[#817765]"
                  >
                    {detectingLocation ? "Detecting..." : "Try GPS again"}
                  </button>
                )}
              </div>
            )}

            <label className="block">
              <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                Email
              </span>
              <input
                className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </label>

            <label className="block">
              <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                Password
              </span>
              <input
                className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
                type="password"
                value={password}
                minLength={6}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </label>

            {status && (
              <p className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-3 text-sm font-bold text-[#766f64]">
                {status}
              </p>
            )}

            <button
              type="submit"
              disabled={loading || (isSignup && !selectedNode)}
              className="w-full rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
            >
              {loading ? "Working..." : isSignup ? "Create resident" : "Log in"}
            </button>
          </div>

          <p className="mt-6 text-center text-sm font-bold text-[#766f64]">
            {isSignup ? "Already registered?" : "Need resident access?"}{" "}
            <Link
              href={isSignup ? "/resident/login" : "/resident/signup"}
              className="text-[#dc474f] underline"
            >
              {isSignup ? "Log in" : "Sign up"}
            </Link>
          </p>
        </form>
      </section>
    </main>
  );
}
