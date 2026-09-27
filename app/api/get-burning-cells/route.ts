import { NextResponse } from "next/server";
import { buildSimulationState } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

/** Risk cells that belong to ACTIVE incidents only (cells of resolved incidents are never shown). */
export async function GET() {
  try {
    const { cells } = await buildSimulationState();
    return NextResponse.json(cells, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("BURNING CELLS ERROR:", error);
    return jsonError(`Could not load risk cells: ${errorMessage(error)}`, 503);
  }
}
