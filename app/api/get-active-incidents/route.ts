import { NextResponse } from "next/server";
import { fetchActiveIncidents } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

export async function GET() {
  try {
    const incidents = await fetchActiveIncidents();
    return NextResponse.json(incidents, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("GET ACTIVE INCIDENTS ERROR:", error);
    return jsonError(`Could not load active incidents: ${errorMessage(error)}`, 503);
  }
}
