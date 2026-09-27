import { NextResponse } from "next/server";
import { buildSimulationState } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

export const dynamic = "force-dynamic";

/** One call that returns everything the live map, status panel and area scores need. */
export async function GET() {
  try {
    const state = await buildSimulationState();
    return NextResponse.json(state, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("SIMULATION STATE ERROR:", error);
    return jsonError(`Could not load live simulation data: ${errorMessage(error)}`, 503);
  }
}
