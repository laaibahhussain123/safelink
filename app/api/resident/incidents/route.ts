import { NextResponse } from "next/server";
import { alertRadiusMeters } from "@/app/lib/alertRadius";
import { distanceMeters } from "@/app/lib/geo";
import {
  explainDbError,
  getHousehold,
  getOrRecoverProfile,
} from "@/app/lib/residentProfile";
import { fetchHouseholdsByIds } from "@/app/lib/simulationState";
import { nearestAreaProfile } from "@/app/lib/simulationProfiles";
import { getRequestUser, getServerSupabase, jsonError } from "@/app/lib/supabaseServer";

type IncidentRow = {
  incident_id: string;
  title: string;
  description?: string | null;
  incident_type: string;
  severity: number;
  status: string;
  started_at?: string | null;
  origin_node_id: string;
};

const INCIDENT_COLUMNS =
  "incident_id,title,description,incident_type,severity,status,started_at,origin_node_id";

export async function GET(req: Request) {
  const user = await getRequestUser(req);
  if (!user) return jsonError("Your session expired. Please log in again.", 401);

  try {
    const profile = await getOrRecoverProfile(user);

    if (!profile) {
      return NextResponse.json({ profile: null, needsSetup: true, incidents: [] });
    }

    const residentHousehold = await getHousehold(profile.node_id);
    if (!residentHousehold) {
      return NextResponse.json({
        profile,
        needsSetup: true,
        incidents: [],
        error: "Your linked household node no longer exists. Choose a new node on your profile.",
      });
    }

    const supabase = getServerSupabase();
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const [activeResult, recentResult] = await Promise.all([
      supabase
        .from("incidents")
        .select(INCIDENT_COLUMNS)
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(200),
      supabase
        .from("incidents")
        .select(INCIDENT_COLUMNS)
        .neq("status", "active")
        .gte("started_at", since)
        .order("started_at", { ascending: false })
        .limit(200),
    ]);

    if (activeResult.error) throw activeResult.error;
    if (recentResult.error) throw recentResult.error;

    const rows = [...(activeResult.data ?? []), ...(recentResult.data ?? [])] as IncidentRow[];
    const origins = await fetchHouseholdsByIds(rows.map((row) => row.origin_node_id));

    const relevant = rows
      .map((incident) => {
        const origin = origins.get(incident.origin_node_id);
        if (!origin) return null;

        const distance = Math.round(distanceMeters(residentHousehold, origin));
        const radius = alertRadiusMeters(incident.incident_type, incident.severity);
        const isRelevant = distance <= radius || incident.origin_node_id === profile.node_id;
        if (!isRelevant) return null;

        return {
          ...incident,
          distanceMeters: distance,
          notifyRadius: radius,
          area: nearestAreaProfile(origin.latitude, origin.longitude).area,
        };
      })
      .filter((incident): incident is NonNullable<typeof incident> => incident !== null);

    // Every active incident, plus the 5 most recent resolved ones as history.
    const incidents = [
      ...relevant.filter((incident) => incident.status === "active"),
      ...relevant.filter((incident) => incident.status !== "active").slice(0, 5),
    ];

    // SMS is sent only when an incident is triggered (manual trigger or IoT smoke alert),
    // never from this read-only feed.
    return NextResponse.json(
      {
        profile: {
          ...profile,
          email: user.email,
          node_number: residentHousehold.node_number ?? null,
          latitude: residentHousehold.latitude,
          longitude: residentHousehold.longitude,
        },
        incidents,
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (error) {
    console.error("RESIDENT INCIDENTS ERROR:", error);
    return jsonError(`Could not load your incidents: ${explainDbError(error)}`, 500);
  }
}
