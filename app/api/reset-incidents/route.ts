import { NextResponse } from "next/server";
import {
  errorMessage,
  getServerSupabase,
  jsonError,
  requireOperator,
} from "@/app/lib/supabaseServer";

/**
 * Reset All: resolves every active incident and removes ALL simulation cells and alerts
 * (including leftovers from older runs). Households and resident profiles are never touched.
 *
 * Filters use `incident_id` (present in every version of the schema) instead of primary-key
 * column names, so this also works on databases created from older schema versions.
 */
export async function POST(req: Request) {
  const denied = await requireOperator(req);
  if (denied) return denied;

  const supabase = getServerSupabase();
  const steps: string[] = [];

  try {
    let { data: resolved, error: incidentError } = await supabase
      .from("incidents")
      .update({ status: "resolved", resolved_at: new Date().toISOString() })
      .eq("status", "active")
      .select("incident_id");

    if (incidentError && errorMessage(incidentError).includes("resolved_at")) {
      // Older schema without resolved_at: resolve anyway.
      ({ data: resolved, error: incidentError } = await supabase
        .from("incidents")
        .update({ status: "resolved" })
        .eq("status", "active")
        .select("incident_id"));
    }

    if (incidentError) {
      steps.push(`resolve incidents: ${errorMessage(incidentError)}`);
    }

    const { count: cellsDeleted, error: cellError } = await supabase
      .from("burning_cells")
      .delete({ count: "exact" })
      .not("incident_id", "is", null);

    if (cellError) steps.push(`clear risk cells: ${errorMessage(cellError)}`);

    const { count: alertsDeleted, error: alertError } = await supabase
      .from("alerts")
      .delete({ count: "exact" })
      .not("incident_id", "is", null);

    if (alertError) steps.push(`clear alerts: ${errorMessage(alertError)}`);

    if (steps.length > 0) {
      console.error("RESET PARTIALLY FAILED:", steps);
      return jsonError(`Reset failed — ${steps.join("; ")}`);
    }

    return NextResponse.json({
      message: `Simulation reset: ${resolved?.length ?? 0} incident(s) resolved, ${cellsDeleted ?? 0} risk cell(s) and ${alertsDeleted ?? 0} alert(s) cleared.`,
      resolvedIncidents: resolved?.length ?? 0,
      cellsDeleted: cellsDeleted ?? 0,
      alertsDeleted: alertsDeleted ?? 0,
    });
  } catch (error) {
    console.error("RESET FAILED:", error);
    return jsonError(`Reset failed — ${errorMessage(error)}`);
  }
}
