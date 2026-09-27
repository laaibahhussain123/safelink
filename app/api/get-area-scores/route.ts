import { NextResponse } from "next/server";
import { buildSimulationState } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

export async function GET() {
  try {
    const { areaScores } = await buildSimulationState();
    return NextResponse.json(areaScores, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("AREA SCORES ERROR:", error);
    return jsonError(`Could not load area scores: ${errorMessage(error)}`, 503);
  }
}
