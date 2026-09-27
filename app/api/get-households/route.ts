import { NextResponse } from "next/server";
import { parseNodeSearch, uuidPrefixRange } from "@/app/lib/nodeSearch";
import { errorMessage, getServerSupabase } from "@/app/lib/supabaseServer";
import { access, readFile } from "node:fs/promises";
import path from "node:path";

type Household = {
  node_id: string;
  node_number?: number | null;
  latitude: number;
  longitude: number;
};

type Bounds = {
  south?: number;
  west?: number;
  north?: number;
  east?: number;
};

const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 10000;
const PICKER_MAX_LIMIT = 500;


function getNumber(value: string | null) {
  if (value === null) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

async function getFallbackHouseholds(
  bounds: Bounds,
  limit: number,
  offset: number,
  q?: string,
  nodeId?: string,
  nodeNumber?: number
) {
  // Offline fallback: look for the households CSV inside the project first (data/),
  // then in the project root, then next to the project folder (older layout).
  const candidates = [
    path.join(process.cwd(), "data", "safelink_households_expanded.csv"),
    path.join(process.cwd(), "data", "safelink_households.csv"),
    path.join(process.cwd(), "safelink_households.csv"),
    path.join(process.cwd(), "..", "safelink_households_expanded.csv"),
    path.join(process.cwd(), "..", "safelink_households.csv"),
  ];
  let csvPath = "";
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) {
      csvPath = candidate;
      break;
    }
  }
  if (!csvPath) {
    throw new Error("no offline households CSV found (expected data/safelink_households.csv)");
  }
  const csv = await readFile(csvPath, "utf8");

  return csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line, index) => {
      const [node_id, latitude, longitude] = line.split(",");

      return {
        node_id,
        node_number: index + 1,
        latitude: Number(latitude),
        longitude: Number(longitude),
      };
    })
    .filter((row) => {
      if (!row.node_id || Number.isNaN(row.latitude)) return false;
      if (nodeNumber !== undefined && row.node_number !== nodeNumber) return false;
      if (nodeId && row.node_id !== nodeId) return false;
      if (q && !row.node_id.toLowerCase().replace(/-/g, "").startsWith(q.toLowerCase().replace(/-/g, ""))) {
        return false;
      }
      if (bounds.south !== undefined && row.latitude < bounds.south) return false;
      if (bounds.north !== undefined && row.latitude > bounds.north) return false;
      if (bounds.west !== undefined && row.longitude < bounds.west) return false;
      if (bounds.east !== undefined && row.longitude > bounds.east) return false;
      return true;
    })
    .slice(offset)
    .slice(0, limit);
}

async function fetchHouseholds(
  bounds: Bounds,
  limit: number,
  offset: number,
  q?: string,
  nodeId?: string,
  nodeNumber?: number
) {
  const rows: Household[] = [];

  for (let from = offset; rows.length < limit; from += 1000) {
    const pageSize = Math.min(1000, limit - rows.length);
    const to = from + pageSize - 1;
    let query = getServerSupabase()
      .from("households")
      .select("node_id,node_number,latitude,longitude")
      .order("node_number", { ascending: true, nullsFirst: false })
      .order("node_id", { ascending: true });

    if (nodeNumber !== undefined) query = query.eq("node_number", nodeNumber);
    if (nodeId) query = query.eq("node_id", nodeId);
    if (q) {
      // node_id is a UUID: match by ID prefix with a range (ILIKE is not allowed on UUIDs).
      const range = uuidPrefixRange(q);
      if (!range) return rows;
      query = query.gte("node_id", range.from).lte("node_id", range.to);
    }
    if (bounds.south !== undefined) query = query.gte("latitude", bounds.south);
    if (bounds.north !== undefined) query = query.lte("latitude", bounds.north);
    if (bounds.west !== undefined) query = query.gte("longitude", bounds.west);
    if (bounds.east !== undefined) query = query.lte("longitude", bounds.east);

    let { data, error } = await query.range(from, to);

    if (error && error.message.includes("node_number")) {
      let fallbackQuery = getServerSupabase()
        .from("households")
        .select("node_id,latitude,longitude")
        .order("node_id", { ascending: true });

      const fallbackFrom = nodeNumber !== undefined ? nodeNumber - 1 : from;
      const fallbackTo =
        nodeNumber !== undefined ? nodeNumber - 1 : from + pageSize - 1;

      if (nodeId) fallbackQuery = fallbackQuery.eq("node_id", nodeId);
      if (q) {
        const range = uuidPrefixRange(q);
        if (!range) return rows;
        fallbackQuery = fallbackQuery.gte("node_id", range.from).lte("node_id", range.to);
      }
      if (bounds.south !== undefined) fallbackQuery = fallbackQuery.gte("latitude", bounds.south);
      if (bounds.north !== undefined) fallbackQuery = fallbackQuery.lte("latitude", bounds.north);
      if (bounds.west !== undefined) fallbackQuery = fallbackQuery.gte("longitude", bounds.west);
      if (bounds.east !== undefined) fallbackQuery = fallbackQuery.lte("longitude", bounds.east);

      const fallback = await fallbackQuery.range(fallbackFrom, fallbackTo);
      data =
        fallback.data?.map((row, index) => ({
          ...row,
          node_number: fallbackFrom + index + 1,
        })) ?? null;
      error = fallback.error;
    }

    if (error) {
      throw error;
    }

    rows.push(
      ...((data ?? []) as Household[]).map((row, index) => ({
        ...row,
        node_number: row.node_number ?? from + index + 1,
      }))
    );

    if (!data || data.length < pageSize) {
      break;
    }
  }

  return rows;
}

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const bounds = {
    south: getNumber(params.get("south")),
    west: getNumber(params.get("west")),
    north: getNumber(params.get("north")),
    east: getNumber(params.get("east")),
  };
  // Accept any typed form ("59", "Node 59 - 74bb1eea", full UUID, UUID prefix) in any parameter.
  let q: string | undefined;
  let nodeId: string | undefined;
  let nodeNumber = getNumber(params.get("nodeNumber"));
  const typed = params.get("nodeId")?.trim() || params.get("q")?.trim() || "";
  if (typed) {
    const parsed = parseNodeSearch(typed);
    if (parsed.kind === "number") nodeNumber = parsed.nodeNumber;
    else if (parsed.kind === "id") nodeId = parsed.nodeId;
    else if (parsed.kind === "prefix") q = parsed.prefix;
    else return NextResponse.json([]);
  }
  const offset = Math.max(0, getNumber(params.get("offset")) ?? 0);
  const requestedLimit = getNumber(params.get("limit")) ?? DEFAULT_LIMIT;
  const maxLimit = q || nodeId || nodeNumber !== undefined || params.has("offset") ? PICKER_MAX_LIMIT : MAX_LIMIT;
  const limit =
    nodeNumber !== undefined ? 1 : Math.min(Math.max(1, requestedLimit), maxLimit);

  try {
    const data = await fetchHouseholds(bounds, limit, offset, q, nodeId, nodeNumber);
    return NextResponse.json(data);
  } catch (error) {
    console.warn(
      "HOUSEHOLDS FALLBACK:",
      error instanceof Error ? error.message : error
    );
    try {
      const fallback = await getFallbackHouseholds(
        bounds,
        limit,
        offset,
        q,
        nodeId,
        nodeNumber
      );
      return NextResponse.json(fallback, { headers: { "X-SafeLink-Source": "offline-csv" } });
    } catch (fallbackError) {
      return NextResponse.json(
        {
          error: `Could not load household nodes from Supabase (${
            errorMessage(error)
          }) and the offline fallback is unavailable (${
            fallbackError instanceof Error ? fallbackError.message : "unknown error"
          }).`,
        },
        { status: 503 }
      );
    }
  }
}
