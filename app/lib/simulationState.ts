import { cellToBounds, coordinateToCell, distanceMeters } from "./geo";
import { AREA_PROFILES, nearestAreaProfile } from "./simulationProfiles";
import { getServerSupabase } from "./supabaseServer";

export type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

export type ActiveIncident = {
  incident_id: string;
  origin_node_id: string;
  title: string;
  description?: string | null;
  incident_type: "fire" | "gas" | "intrusion" | string;
  severity: number;
  status: string;
  started_at?: string | null;
  created_at?: string | null;
  origin?: Household | null;
  area?: string;
};

export type BurningCell = {
  incident_id: string;
  cell_x: number;
  cell_y: number;
  risk_level: number;
  decay_factor: number;
};

export type AlertRow = {
  incident_id: string;
  node_id: string;
  confirmed: boolean;
};

export type AffectedHousehold = Household & {
  incident_id: string;
  incident_type: string;
  severity: number;
  risk_level: number;
  confirmed?: boolean;
};

export type AreaScore = {
  area: string;
  zone: string;
  fireRisk: number;
  gasRisk: number;
  intrusionRisk: number;
  riskScore: number;
  safetyScore: number;
  affectedNodes: number;
};

export type SimulationState = {
  incidents: ActiveIncident[];
  cells: BurningCell[];
  alerts: AlertRow[];
  affected: AffectedHousehold[];
  areaScores: AreaScore[];
  cellCount: number;
  generatedAt: string;
};

/** Maximum number of active incidents the live views process. */
export const MAX_ACTIVE_INCIDENTS = 50;
const MAX_CELLS = 6000;
const IN_CHUNK = 100;

function chunk<T>(items: T[], size = IN_CHUNK) {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function fetchActiveIncidents(limit = MAX_ACTIVE_INCIDENTS) {
  const supabase = getServerSupabase();
  const { data, error } = await supabase
    .from("incidents")
    .select("*")
    .eq("status", "active")
    .order("started_at", { ascending: false })
    .limit(limit);

  if (error) throw error;
  return (data ?? []) as ActiveIncident[];
}

export async function fetchHouseholdsByIds(nodeIds: string[]) {
  const supabase = getServerSupabase();
  const unique = Array.from(new Set(nodeIds.filter(Boolean)));
  const rows: Household[] = [];

  for (const ids of chunk(unique)) {
    const { data, error } = await supabase.from("households").select("*").in("node_id", ids);
    if (error) throw error;
    rows.push(...((data ?? []) as Household[]));
  }

  return new Map(rows.map((row) => [row.node_id, row]));
}

export async function fetchCells(incidentIds: string[]) {
  const supabase = getServerSupabase();
  const rows: BurningCell[] = [];

  for (const ids of chunk(incidentIds, 50)) {
    for (let from = 0; rows.length < MAX_CELLS; from += 1000) {
      const { data, error } = await supabase
        .from("burning_cells")
        .select("incident_id,cell_x,cell_y,risk_level,decay_factor")
        .in("incident_id", ids)
        .range(from, from + 999);

      if (error) throw error;
      rows.push(...((data ?? []) as BurningCell[]));
      if (!data || data.length < 1000) break;
    }
  }

  // Remove duplicate cells (can exist in older data) so each grid square is drawn once per incident.
  const seen = new Set<string>();
  return rows.filter((cell) => {
    const key = `${cell.incident_id}:${cell.cell_x},${cell.cell_y}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function fetchAlerts(incidentIds: string[]) {
  const supabase = getServerSupabase();
  const rows: AlertRow[] = [];

  for (const ids of chunk(incidentIds, 50)) {
    const { data, error } = await supabase
      .from("alerts")
      .select("incident_id,node_id,confirmed")
      .in("incident_id", ids)
      .limit(2000);

    if (error) throw error;
    rows.push(...((data ?? []) as AlertRow[]));
  }

  return rows;
}

async function fetchHouseholdsInBounds(bounds: {
  south: number;
  west: number;
  north: number;
  east: number;
}) {
  const { data, error } = await getServerSupabase()
    .from("households")
    .select("*")
    .gte("latitude", bounds.south)
    .lte("latitude", bounds.north)
    .gte("longitude", bounds.west)
    .lte("longitude", bounds.east)
    .limit(1500);

  if (error) throw error;
  return (data ?? []) as Household[];
}

function computeAreaScores(incidents: ActiveIncident[], affected: AffectedHousehold[]) {
  const scores = new Map(
    AREA_PROFILES.map((profile) => [
      profile.area,
      {
        area: profile.area,
        zone: profile.zone,
        fireRisk: 0,
        gasRisk: 0,
        intrusionRisk: 0,
        riskScore: 0,
        safetyScore: 100,
        affectedNodes: 0,
      } as AreaScore,
    ])
  );

  const bump = (row: AreaScore, type: string, risk: number) => {
    if (type === "fire") row.fireRisk = Math.max(row.fireRisk, risk);
    else if (type === "gas") row.gasRisk = Math.max(row.gasRisk, risk);
    else if (type === "intrusion") row.intrusionRisk = Math.max(row.intrusionRisk, risk);
  };

  for (const household of affected) {
    const row = scores.get(nearestAreaProfile(household.latitude, household.longitude).area);
    if (!row) continue;
    row.affectedNodes += 1;
    bump(row, household.incident_type, household.risk_level);
  }

  for (const incident of incidents) {
    if (!incident.origin) continue;
    const row = scores.get(
      nearestAreaProfile(incident.origin.latitude, incident.origin.longitude).area
    );
    if (!row) continue;
    const fallbackRisk =
      incident.incident_type === "intrusion"
        ? 60
        : incident.severity === 3
          ? 80
          : incident.severity === 2
            ? 60
            : 40;
    bump(row, incident.incident_type, fallbackRisk);
  }

  return Array.from(scores.values()).map((row) => {
    const riskScore = Math.min(100, Math.round(row.fireRisk + row.gasRisk + row.intrusionRisk));
    return {
      ...row,
      fireRisk: Math.round(row.fireRisk),
      gasRisk: Math.round(row.gasRisk),
      intrusionRisk: Math.round(row.intrusionRisk),
      riskScore,
      safetyScore: Math.max(0, 100 - riskScore),
    };
  });
}

/**
 * Builds the complete live simulation picture in a handful of batched queries:
 * only ACTIVE incidents, their cells, their alerts, the affected nodes and area scores.
 */
export async function buildSimulationState(): Promise<SimulationState> {
  const incidents = await fetchActiveIncidents();
  const generatedAt = new Date().toISOString();

  if (incidents.length === 0) {
    return {
      incidents: [],
      cells: [],
      alerts: [],
      affected: [],
      areaScores: computeAreaScores([], []),
      cellCount: 0,
      generatedAt,
    };
  }

  // fire / gas spread over grid cells; intrusion and water leaks are single-home alerts.
  const isSpread = (type: string) => type === "fire" || type === "gas";
  const spreadIds = incidents
    .filter((incident) => isSpread(incident.incident_type))
    .map((incident) => incident.incident_id);
  const intrusionIds = incidents
    .filter((incident) => !isSpread(incident.incident_type))
    .map((incident) => incident.incident_id);

  const [origins, cells, alerts] = await Promise.all([
    fetchHouseholdsByIds(incidents.map((incident) => incident.origin_node_id)),
    spreadIds.length ? fetchCells(spreadIds) : Promise.resolve([] as BurningCell[]),
    intrusionIds.length ? fetchAlerts(intrusionIds) : Promise.resolve([] as AlertRow[]),
  ]);

  for (const incident of incidents) {
    incident.origin = origins.get(incident.origin_node_id) ?? null;
    if (incident.origin) {
      incident.area = nearestAreaProfile(incident.origin.latitude, incident.origin.longitude).area;
    }
  }

  const affected = new Map<string, AffectedHousehold>();
  const cellsByIncident = new Map<string, BurningCell[]>();
  for (const cell of cells) {
    const list = cellsByIncident.get(cell.incident_id) ?? [];
    list.push(cell);
    cellsByIncident.set(cell.incident_id, list);
  }

  // Fire / gas: nodes that sit inside an active risk cell.
  await Promise.all(
    incidents
      .filter((incident) => isSpread(incident.incident_type) && incident.origin)
      .map(async (incident) => {
        const incidentCells = cellsByIncident.get(incident.incident_id) ?? [];
        if (incidentCells.length === 0) return;

        const cellKeys = new Set(incidentCells.map((cell) => `${cell.cell_x},${cell.cell_y}`));
        const bounds = incidentCells.reduce(
          (current, cell) => {
            const [[south, west], [north, east]] = cellToBounds(cell.cell_x, cell.cell_y);
            return {
              south: Math.min(current.south, south),
              west: Math.min(current.west, west),
              north: Math.max(current.north, north),
              east: Math.max(current.east, east),
            };
          },
          { south: Infinity, west: Infinity, north: -Infinity, east: -Infinity }
        );

        const nearby = await fetchHouseholdsInBounds(bounds);

        for (const household of nearby) {
          const { cellX, cellY } = coordinateToCell(household.latitude, household.longitude);
          if (!cellKeys.has(`${cellX},${cellY}`)) continue;

          let maxRisk = household.node_id === incident.origin_node_id ? 100 : 0;
          for (const cell of incidentCells) {
            const cellDistance = Math.hypot(cell.cell_x - cellX, cell.cell_y - cellY);
            maxRisk = Math.max(maxRisk, cell.risk_level * Math.pow(cell.decay_factor, cellDistance));
          }

          if (maxRisk < 12) continue;

          const existing = affected.get(household.node_id);
          if (existing && existing.risk_level >= maxRisk) continue;

          affected.set(household.node_id, {
            ...household,
            incident_id: incident.incident_id,
            incident_type: incident.incident_type,
            severity: incident.severity,
            risk_level: Math.round(maxRisk),
            confirmed: household.node_id === incident.origin_node_id,
          });
        }
      })
  );

  // Intrusion: nodes with an alert row.
  if (alerts.length > 0) {
    const alertHouseholds = await fetchHouseholdsByIds(alerts.map((alert) => alert.node_id));
    const incidentById = new Map(incidents.map((incident) => [incident.incident_id, incident]));

    for (const alert of alerts) {
      const household = alertHouseholds.get(alert.node_id);
      const incident = incidentById.get(alert.incident_id);
      if (!household || !incident || affected.has(household.node_id)) continue;

      affected.set(household.node_id, {
        ...household,
        incident_id: incident.incident_id,
        incident_type: incident.incident_type,
        severity: incident.severity,
        risk_level: alert.confirmed ? 100 : 60,
        confirmed: alert.confirmed,
      });
    }
  }

  const affectedList = Array.from(affected.values()).slice(0, 1500);

  return {
    incidents,
    cells,
    alerts,
    affected: affectedList,
    areaScores: computeAreaScores(incidents, affectedList),
    cellCount: cells.length,
    generatedAt,
  };
}

export { distanceMeters };
