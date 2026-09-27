"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { createClient, type User } from "@supabase/supabase-js";
import { APPROXIMATE_ACCURACY_M, formatAccuracy, getPrecisePosition } from "../../lib/preciseLocation";

type Profile = {
  node_id: string;
  node_number?: number | null;
  area: string | null;
  full_name: string | null;
  phone_number: string | null;
  emergency_contact_name: string | null;
  emergency_contact_phone: string | null;
  email?: string;
  latitude?: number | null;
  longitude?: number | null;
};

type DetectedHousehold = {
  node_id: string;
  node_number?: number | null;
  nodeNumber?: number | null;
  latitude: number;
  longitude: number;
  area: string;
  distanceMeters: number;
};

export default function ResidentProfilePage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [fullName, setFullName] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [emergencyContactName, setEmergencyContactName] = useState("");
  const [emergencyContactPhone, setEmergencyContactPhone] = useState("");
  const [status, setStatus] = useState("Loading profile...");
  const [locationStatus, setLocationStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [updatingLocation, setUpdatingLocation] = useState(false);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [pickedNode, setPickedNode] = useState<{ node_id: string; label: string } | null>(null);
  const [nodeQuery, setNodeQuery] = useState("");
  const [nodeLookupStatus, setNodeLookupStatus] = useState("");

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const supabase = useMemo(() => {
    if (!supabaseUrl || !supabaseAnonKey) return null;
    return createClient(supabaseUrl, supabaseAnonKey);
  }, [supabaseUrl, supabaseAnonKey]);
  const profileNodeLabel = profile?.node_id
    ? `Node ${profile.node_number ?? "?"} - ${profile.node_id.slice(0, 8)}`
    : pickedNode
      ? `${pickedNode.label} (not saved yet)`
      : needsSetup
        ? "No node linked yet"
        : "Loading";

  const loadProfile = useCallback(async () => {
    if (!supabase) {
      setStatus("Supabase public keys are missing.");
      return;
    }

    const { data } = await supabase.auth.getSession();
    const session = data.session;

    if (!session) {
      router.push("/resident/login");
      return;
    }

    setUser(session.user);

    const response = await fetch("/api/resident/profile", {
      headers: { Authorization: `Bearer ${session.access_token}` },
      cache: "no-store",
    });
    const payload = await response.json().catch(() => null);

    if (response.status === 401) {
      router.replace("/resident/login");
      return;
    }

    if (response.status === 404 || payload?.needsSetup) {
      setProfile(null);
      setNeedsSetup(true);
      setStatus(
        "Your account is not linked to a household node yet. Step 1: click “Use my GPS location” (or enter your node number). Step 2: fill in your details and click Save profile."
      );
      return;
    }

    if (!response.ok || !payload?.profile) {
      setStatus(payload?.error || "Could not load profile.");
      return;
    }

    const nextProfile = payload.profile as Profile;
    setNeedsSetup(false);

    setProfile(nextProfile);
    setFullName(nextProfile.full_name ?? "");
    setPhoneNumber(nextProfile.phone_number ?? "");
    setEmergencyContactName(nextProfile.emergency_contact_name ?? "");
    setEmergencyContactPhone(nextProfile.emergency_contact_phone ?? "");
    setStatus("");
  }, [router, supabase]);

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      loadProfile().catch((error) => {
        console.error("Resident profile load failed:", error);
        setStatus("Could not load profile.");
      });
    }, 0);

    return () => window.clearTimeout(timeout);
  }, [loadProfile]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase) return;

    const { data } = await supabase.auth.getSession();
    const session = data.session;

    if (!session) {
      router.push("/resident/login");
      return;
    }

    const nodeId = pickedNode?.node_id ?? profile?.node_id;

    if (!nodeId) {
      setStatus(
        "Choose your household node first: click “Use my GPS location” or enter your node number, then save."
      );
      return;
    }

    setSaving(true);
    setStatus("");

    const response = await fetch("/api/resident/profile", {
      method: profile ? "PATCH" : "POST",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        nodeId,
        fullName,
        phoneNumber,
        emergencyContactName,
        emergencyContactPhone,
      }),
    });

    setSaving(false);

    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      setStatus(payload?.error || "Could not save profile.");
      return;
    }

    const wasSetup = !profile;
    setPickedNode(null);
    setStatus("Profile saved.");
    await loadProfile();
    if (wasSetup) {
      setStatus("Profile saved. Opening your dashboard...");
      router.push("/resident/dashboard");
    }
  };

  const findNode = async () => {
    const query = nodeQuery.trim();
    if (!query) {
      setNodeLookupStatus("Enter your node number (for example 42) or the full node ID.");
      return;
    }

    const params = new URLSearchParams({ q: query, limit: "1" });
    setNodeLookupStatus("Looking up node...");

    try {
      const response = await fetch(`/api/get-households?${params}`);
      const data = await response.json().catch(() => null);
      const node = Array.isArray(data) ? data[0] : null;

      if (!response.ok || !node) {
        setNodeLookupStatus(data?.error || "No node found with that number / ID.");
        return;
      }

      const label = `Node ${node.node_number ?? "?"} - ${String(node.node_id).slice(0, 8)}`;
      setPickedNode({ node_id: node.node_id, label });
      setNodeLookupStatus(`${label} selected. Now click Save profile.`);
    } catch {
      setNodeLookupStatus("Could not look up that node. Try again.");
    }
  };

  const updateLocation = async () => {
    if (!supabase) return;

    if (!navigator.geolocation) {
      setLocationStatus("Location access is not available in this browser.");
      return;
    }

    const { data } = await supabase.auth.getSession();
    const session = data.session;

    if (!session) {
      router.push("/resident/login");
      return;
    }

    setUpdatingLocation(true);
    setLocationStatus("Detecting your current location...");

    getPrecisePosition().then(
      (position) => {
        const params = new URLSearchParams({
          latitude: String(position.latitude),
          longitude: String(position.longitude),
        });

        fetch(`/api/get-nearest-household?${params}`)
          .then(async (response) => {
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

            const updateResponse = await fetch("/api/resident/profile", {
              method: profile ? "PATCH" : "POST",
              headers: {
                Authorization: `Bearer ${session.access_token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                nodeId: payload.node_id,
                fullName,
                phoneNumber,
                emergencyContactName,
                emergencyContactPhone,
              }),
            });

            if (!updateResponse.ok) {
              const errorPayload = await updateResponse
                .json()
                .catch(() => null);
              throw new Error(
                errorPayload?.error || "Could not update profile location."
              );
            }

            setLocationStatus(
              `Updated to Node ${payload.node_number ?? payload.nodeNumber ?? "?"} - ${payload.node_id.slice(0, 8)} in ${payload.area} (${payload.distanceMeters} m away, GPS accuracy ${formatAccuracy(position.accuracy)}).${
                position.accuracy > APPROXIMATE_ACCURACY_M
                  ? " Warning: this location is approximate (Wi-Fi/IP based). If the node is wrong, enter your node number instead or use your phone."
                  : ""
              }`
            );
            await loadProfile();
          })
          .catch((error) => {
            console.error("Resident location update failed:", error);
            setLocationStatus(
              error instanceof Error
                ? error.message
                : "Could not update your location."
            );
          })
          .finally(() => setUpdatingLocation(false));
      },
      (error) => {
        setUpdatingLocation(false);
        setLocationStatus(
          error instanceof Error
            ? error.message
            : "Location access was denied or unavailable. Enable location access to update your assigned node."
        );
      }
    );
  };

  return (
    <main className="min-h-screen bg-[#f7f3ea] text-[#101018]">
      <div className="h-14 bg-[repeating-linear-gradient(135deg,#101018_0,#101018_10px,#f7f3ea_10px,#f7f3ea_22px)]" />

      <section className="mx-auto w-full max-w-[980px] px-5 py-10 sm:px-8 lg:px-10">
        <header className="flex flex-wrap items-start justify-between gap-5">
          <div>
            <p className="mb-5 text-xs font-black uppercase tracking-[0.32em] text-[#817765]">
              Resident Portal
            </p>
            <h1 className="text-[clamp(3rem,8vw,6.8rem)] font-black leading-[0.86] tracking-normal">
              Profile
              <br />
              <span className="text-[#dc474f]">details</span>
            </h1>
          </div>
          <Link
            href="/resident/dashboard"
            className="rounded-[8px] border-2 border-[#101018] bg-white px-5 py-3 text-sm font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018]"
          >
            Dashboard
          </Link>
        </header>

        <section className="mt-10 grid gap-6 lg:grid-cols-[320px_1fr]">
          <aside className="rounded-[8px] border-2 border-[#101018] bg-white p-5 shadow-[8px_8px_0_#101018]">
            <p className="text-xs font-black uppercase tracking-[0.28em] text-[#817765]">
              Household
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
              <p>Email: {user?.email ?? profile?.email ?? "-"}</p>
              <p>Latitude: {profile?.latitude ?? "-"}</p>
              <p>Longitude: {profile?.longitude ?? "-"}</p>
            </div>
            <button
              type="button"
              onClick={updateLocation}
              disabled={updatingLocation}
              className="mt-5 w-full rounded-[8px] border-2 border-[#101018] bg-[#f0d35f] px-4 py-3 text-xs font-black uppercase tracking-[0.12em] shadow-[4px_4px_0_#101018] disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
            >
              {updatingLocation
                ? "Updating..."
                : profile
                  ? "Update Location"
                  : "Use my GPS location"}
            </button>
            {!profile && (
              <div className="mt-5 border-t-2 border-[#f0eadf] pt-4">
                <p className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Or enter your node
                </p>
                <div className="mt-2 flex gap-2">
                  <input
                    aria-label="Node number or ID"
                    value={nodeQuery}
                    onChange={(event) => setNodeQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        findNode();
                      }
                    }}
                    placeholder="Node number or ID"
                    className="w-full min-w-0 rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-3 py-2 text-sm font-bold outline-none"
                  />
                  <button
                    type="button"
                    onClick={findNode}
                    className="rounded-[8px] border-2 border-[#101018] bg-white px-3 py-2 text-xs font-black uppercase tracking-[0.12em]"
                  >
                    Find
                  </button>
                </div>
                {nodeLookupStatus && (
                  <p className="mt-2 text-xs font-bold text-[#766f64]">{nodeLookupStatus}</p>
                )}
              </div>
            )}
            {locationStatus && (
              <p className="mt-4 rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-3 text-xs font-bold text-[#766f64]">
                {locationStatus}
              </p>
            )}
          </aside>

          <form
            onSubmit={handleSubmit}
            className="rounded-[8px] border-2 border-[#101018] bg-white p-6 shadow-[8px_8px_0_#101018]"
          >
            <h2 className="text-3xl font-black">Personal details</h2>
            <div className="mt-6 space-y-5">
              <label className="block">
                <span className="text-xs font-black uppercase tracking-[0.18em] text-[#817765]">
                  Full name
                </span>
                <input
                  className="mt-2 w-full rounded-[8px] border-2 border-[#101018] bg-[#f7f3ea] px-4 py-3 text-sm font-bold outline-none focus:ring-4 focus:ring-[#f0d35f]"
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
                  value={emergencyContactName}
                  onChange={(event) => setEmergencyContactName(event.target.value)}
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

              {status && (
                <p className="rounded-[8px] border-2 border-[#cfc5b2] bg-[#f7f3ea] p-3 text-sm font-bold text-[#766f64]">
                  {status}
                </p>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full rounded-[8px] border-2 border-[#101018] bg-[#dc474f] px-4 py-3 text-sm font-black uppercase tracking-[0.12em] text-white shadow-[4px_4px_0_#101018] transition hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:bg-[#cfc5b2]"
              >
                {saving ? "Saving..." : "Save profile"}
              </button>
            </div>
          </form>
        </section>
      </section>
    </main>
  );
}
