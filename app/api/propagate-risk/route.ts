import { NextResponse } from "next/server";
import { coordinateToCell } from "@/app/lib/geo";
import { fetchActiveIncidents, fetchCells, fetchHouseholdsByIds } from "@/app/lib/simulationState";
import {
  errorMessage,
  getServerSupabase,
  jsonError,
  requireOperator,
} from "@/app/lib/supabaseServer";

/** How many rings (50 m cells) a fire / gas incident may spread, by severity. */
const MAX_RADIUS_BY_SEVERITY: Record<number, number> = { 1: 3, 2: 5, 3: 8 };
/** Spread never drops below this risk, so every click visibly grows the area until the radius cap. */
const MIN_SPREAD_RISK = 15;

const NEIGHBOURS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1],  [1, 0],  [1, 1],
];

type Cell = {
  incident_id: string;
  cell_x: number;
  cell_y: number;
  risk_level: number;
  decay_factor: number;
};

/**
 * Expand Risk: every click grows each active fire / gas incident by ONE ring of 50 m cells,
 * with risk decaying by distance from the origin, until the severity radius is reached.
 */
export async function POST(req: Request) {
  const denied = await requireOperator(req);
  if (denied) return denied;

  try {
    const supabase = getServerSupabase();
    const incidents = (await fetchActiveIncidents()).filter(
      (incident) => incident.incident_type === "fire" || incident.incident_type === "gas"
    );

    if (incidents.length === 0) {
      return NextResponse.json({
        message: "No active fire or gas incident to expand. Trigger one first.",
        createdCells: 0,
      });
    }

    const origins = await fetchHouseholdsByIds(incidents.map((i) => i.origin_node_id));
    // Paged read (Supabase returns at most 1000 rows per request).
    const cells = (await fetchCells(incidents.map((i) => i.incident_id))) as Cell[];
    const newCells: Cell[] = [];
    let atMaximum = 0;

    for (const incident of incidents) {
      const origin = origins.get(incident.origin_node_id);
      if (!origin) continue;

      const originCell = coordinateToCell(origin.latitude, origin.longitude);
      const incidentCells = cells.filter((cell) => cell.incident_id === incident.incident_id);
      const maxRadius = MAX_RADIUS_BY_SEVERITY[incident.severity] ?? 3;

      // Base values come from the origin cell (fall back to the strongest cell / defaults).
      const originRow =
        incidentCells.find((c) => c.cell_x === originCell.cellX && c.cell_y === originCell.cellY) ??
        incidentCells.reduce<Cell | undefined>(
          (best, c) => (!best || c.risk_level > best.risk_level ? c : best),
          undefined
        );
      const baseRisk = originRow?.risk_level ?? 45;
      const decay = originRow?.decay_factor ?? 0.65;

      const existing = new Set(incidentCells.map((c) => `${c.cell_x},${c.cell_y}`));
      if (incidentCells.length === 0) {
        // Origin cell missing (e.g. older data): recreate it first.
        newCells.push({
          incident_id: incident.incident_id,
          cell_x: originCell.cellX,
          cell_y: originCell.cellY,
          risk_level: baseRisk,
          decay_factor: decay,
        });
        existing.add(`${originCell.cellX},${originCell.cellY}`);
        continue;
      }

      let created = 0;
      for (const cell of incidentCells) {
        for (const [dx, dy] of NEIGHBOURS) {
          const x = cell.cell_x + dx;
          const y = cell.cell_y + dy;
          const key = `${x},${y}`;
          if (existing.has(key)) continue;

          const distance = Math.hypot(x - originCell.cellX, y - originCell.cellY);
          if (distance > maxRadius) continue;

          existing.add(key);
          created += 1;
          newCells.push({
            incident_id: incident.incident_id,
            cell_x: x,
            cell_y: y,
            risk_level: Math.round(
              Math.max(MIN_SPREAD_RISK, baseRisk * Math.pow(decay, distance)) * 10
            ) / 10,
            decay_factor: decay,
          });
        }
      }

      if (created === 0) atMaximum += 1;
    }

    for (let i = 0; i < newCells.length; i += 500) {
      const { error: insertError } = await supabase
        .from("burning_cells")
        .insert(newCells.slice(i, i + 500));
      if (insertError) throw insertError;
    }

    return NextResponse.json({
      message:
        newCells.length > 0
          ? `Risk expanded by ${newCells.length} new cell${newCells.length === 1 ? "" : "s"}.`
          : "Maximum spread reached for the current severity. Raise severity for a larger area.",
      createdCells: newCells.length,
      incidentsAtMaximum: atMaximum,
    });
  } catch (error) {
    console.error("PROPAGATE RISK ERROR:", error);
    return jsonError(`Expand risk failed: ${errorMessage(error)}`);
  }
}
