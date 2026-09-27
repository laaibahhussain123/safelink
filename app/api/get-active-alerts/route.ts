import { NextResponse } from "next/server";
import { buildSimulationState } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

export async function GET() {
  try {
    const { alerts, incidents } = await buildSimulationState();
    const byId = new Map(incidents.map((incident) => [incident.incident_id, incident]));
    return NextResponse.json(
      alerts.map((alert) => ({
        node_id: alert.node_id,
        confirmed: alert.confirmed,
        incidents: byId.has(alert.incident_id) ? [byId.get(alert.incident_id)] : [],
      })),
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (error) {
    console.error("ACTIVE ALERTS ERROR:", error);
    return jsonError(`Could not load alerts: ${errorMessage(error)}`, 503);
  }
}
