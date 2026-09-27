import { NextResponse } from "next/server";
import {
  errorMessage,
  getServerSupabase,
  jsonError,
  requireOperator,
} from "@/app/lib/supabaseServer";

/**
 * Resolves one incident and clears its cells / alerts.
 * Body: { incidentId } or { latest: true } to resolve the most recent active incident.
 */
export async function POST(req: Request) {
  const denied = await requireOperator(req);
  if (denied) return denied;

  try {
    const supabase = getServerSupabase();
    const body = await req.json().catch(() => ({}));
    let incidentId = typeof body?.incidentId === "string" ? body.incidentId.trim() : "";

    if (!incidentId && body?.latest) {
      const { data, error } = await supabase
        .from("incidents")
        .select("incident_id")
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1);

      if (error) throw error;
      incidentId = data?.[0]?.incident_id ?? "";

      if (!incidentId) {
        return NextResponse.json({ message: "No active incident to resolve.", resolved: 0 });
      }
    }

    if (!incidentId) {
      return jsonError("incidentId required", 400);
    }

    let { error: incidentError } = await supabase
      .from("incidents")
      .update({ status: "resolved", resolved_at: new Date().toISOString() })
      .eq("incident_id", incidentId);
    if (incidentError && errorMessage(incidentError).includes("resolved_at")) {
      ({ error: incidentError } = await supabase
        .from("incidents")
        .update({ status: "resolved" })
        .eq("incident_id", incidentId));
    }
    if (incidentError) throw incidentError;

    const { error: alertError } = await supabase.from("alerts").delete().eq("incident_id", incidentId);
    if (alertError) throw alertError;

    const { error: cellError } = await supabase
      .from("burning_cells")
      .delete()
      .eq("incident_id", incidentId);
    if (cellError) throw cellError;

    return NextResponse.json({
      message: "Latest incident resolved.",
      resolved: 1,
      incidentId,
    });
  } catch (error) {
    console.error("RESOLVE ERROR:", error);
    return jsonError(`Resolve failed: ${errorMessage(error)}`);
  }
}
