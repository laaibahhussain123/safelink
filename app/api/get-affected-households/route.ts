import { NextResponse } from "next/server";
import { buildSimulationState } from "@/app/lib/simulationState";
import { errorMessage, jsonError } from "@/app/lib/supabaseServer";

export async function GET() {
  try {
    const { affected } = await buildSimulationState();
    return NextResponse.json(affected, { headers: { "Cache-Control": "no-store, max-age=0" } });
  } catch (error) {
    console.error("AFFECTED HOUSEHOLDS ERROR:", error);
    return jsonError(`Could not load affected households: ${errorMessage(error)}`, 503);
  }
}
