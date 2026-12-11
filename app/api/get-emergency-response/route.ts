import { NextResponse } from "next/server";
import { nearestFacilities, type Facility, type FacilityKind } from "@/app/lib/facilities";
import { getRoadRoute, type RoadRoute } from "@/app/lib/routing";
import { errorMessage, getServerSupabase, jsonError } from "@/app/lib/supabaseServer";

type RoutedFacility = Facility & {
  distanceMeters: number;
  routeDistanceMeters?: number;
  durationSeconds?: number;
  showRoute: boolean;
  routeFrom: "origin" | "facility";
  route?: RoadRoute;
};

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

/**
 * Once a facility has been chosen for an incident using real road routes, keep that choice,
 * so the map does not switch between stations when the routing service is briefly slow.
 */
const chosenFacility = new Map<string, string>();

/**
 * Picks the facility with the SHORTEST ROAD ROUTE among the 3 nearest (straight-line) candidates.
 * Responders (fire / police) travel facility -> incident; patients travel incident -> hospital.
 */
async function bestFacility(
  kind: FacilityKind,
  origin: { latitude: number; longitude: number },
  withRoute: boolean,
  incidentId = ""
): Promise<RoutedFacility | undefined> {
  const allCandidates = await nearestFacilities(kind, origin, withRoute ? 3 : 1);
  if (allCandidates.length === 0) return undefined;

  const memoKey = `${incidentId}:${kind}`;
  const remembered = chosenFacility.get(memoKey);
  const candidates =
    remembered && allCandidates.some((c) => c.id === remembered)
      ? allCandidates.filter((c) => c.id === remembered)
      : allCandidates;

  const routeFrom: RoutedFacility["routeFrom"] = kind === "hospital" ? "origin" : "facility";

  if (!withRoute) {
    return { ...candidates[0], showRoute: false, routeFrom };
  }

  const routed = await Promise.all(
    candidates.map(async (facility) => {
      const route =
        routeFrom === "origin"
          ? await getRoadRoute(origin, facility)
          : await getRoadRoute(facility, origin);
      return { facility, route };
    })
  );

  const roadRoutes = routed.filter((item) => !item.route.approximate);
  const pool = roadRoutes.length > 0 ? roadRoutes : routed;
  const best = pool.reduce((a, b) => (b.route.distanceMeters < a.route.distanceMeters ? b : a));

  if (incidentId && roadRoutes.length === routed.length) {
    chosenFacility.set(memoKey, best.facility.id);
    if (chosenFacility.size > 500) chosenFacility.delete(chosenFacility.keys().next().value as string);
  }

  return {
    ...best.facility,
    routeDistanceMeters: best.route.distanceMeters,
    durationSeconds: best.route.durationSeconds,
    showRoute: true,
    routeFrom,
    route: best.route,
  };
}

const km = (facility?: RoutedFacility) =>
  facility ? ((facility.routeDistanceMeters ?? facility.distanceMeters) / 1000).toFixed(2) : "0";

const distanceLabel = (facility: RoutedFacility) =>
  facility.route
    ? facility.route.approximate
      ? `${km(facility)} km straight-line (road routing unavailable)`
      : `${km(facility)} km by road${facility.durationSeconds ? `, ~${Math.max(1, Math.round(facility.durationSeconds / 60))} min` : ""}`
    : `${km(facility)} km away`;

export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const view = params.get("view") === "resident" ? "resident" : "simulator";
    const incidentId = params.get("incidentId")?.trim();
    const supabase = getServerSupabase();

    let query = supabase
      .from("incidents")
      .select("incident_id,origin_node_id,incident_type,severity,status,title")
      .eq("status", "active");

    if (incidentId) query = query.eq("incident_id", incidentId);

    const { data: incidents, error } = await query
      .order("started_at", { ascending: false })
      .limit(1);

    if (error) throw error;
    if (!incidents || incidents.length === 0) {
      return NextResponse.json([], { headers: NO_STORE });
    }

    const incident = incidents[0];
    const { data: origin, error: originError } = await supabase
      .from("households")
      .select("node_id,latitude,longitude")
      .eq("node_id", incident.origin_node_id)
      .maybeSingle();

    if (originError) throw originError;
    if (!origin) return NextResponse.json([], { headers: NO_STORE });

    const needsFire = incident.incident_type === "fire" || incident.incident_type === "gas";
    const needsPolice = incident.incident_type === "intrusion";
    // Water leak / flooding: Fire & Emergency Services handle flood rescue and pumping.
    const needsFloodTeam = incident.incident_type === "water";

    const [hospital, fireStation, policeStation, ambulance] = await Promise.all([
      bestFacility("hospital", origin, needsFire, incident.incident_id),
      needsFire || needsFloodTeam
        ? bestFacility("fire_station", origin, true, incident.incident_id)
        : Promise.resolve(undefined),
      needsPolice
        ? bestFacility("police_station", origin, true, incident.incident_id)
        : Promise.resolve(undefined),
      needsFire && view === "resident"
        ? bestFacility("ambulance", origin, false)
        : Promise.resolve(undefined),
    ]);

    const notifications = [
      fireStation &&
        (needsFloodTeam
          ? `Notify ${fireStation.name} for water leak / flooding (${distanceLabel(fireStation)}).`
          : `Notify ${fireStation.name} (${distanceLabel(fireStation)}).`),
      needsFire && hospital && `Route to ${hospital.name} (${distanceLabel(hospital)}).`,
      policeStation && `Notify ${policeStation.name} (${distanceLabel(policeStation)}).`,
      ambulance && `Dispatch ${ambulance.name} (${distanceLabel(ambulance)}).`,
    ].filter(Boolean);

    return NextResponse.json(
      [
        {
          incident_id: incident.incident_id,
          incident_type: incident.incident_type,
          origin,
          hospital,
          fireStation,
          policeStation,
          ambulance,
          notifications,
        },
      ],
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error("EMERGENCY RESPONSE ERROR:", error);
    return jsonError(`Emergency response failed: ${errorMessage(error)}`);
  }
}
