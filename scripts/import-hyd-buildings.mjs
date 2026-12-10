#!/usr/bin/env node
// Import every OSM building in Hyderabad into public.households.
//   npm run import:hyd              (upload)
//   npm run import:hyd -- --dry-run (count only)
// Uses files in data/osm/manual/ (Overpass Turbo exports) if present, else downloads tiles.
// Safe to re-run: never deletes, never duplicates (households.osm_id unique, ON CONFLICT DO NOTHING).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const BBOX = { south: 17.2, west: 78.2, north: 17.6, east: 78.7 };
const TILE = 0.05;
const BATCH = 1000;
const MAX_ROWS_WITHOUT_FORCE = 1_500_000;
const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const force = args.has("--force");
const tileDir = path.join(root, "data", "osm", "tiles");
const manualDir = path.join(root, "data", "osm", "manual");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadEnv() {
  const env = { ...process.env };
  for (const file of [".env.local", ".env"]) {
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    for (const line of readFileSync(full, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

function tiles() {
  const out = [];
  for (let s = BBOX.south; s < BBOX.north - 1e-9; s += TILE)
    for (let w = BBOX.west; w < BBOX.east - 1e-9; w += TILE)
      out.push({ s: +s.toFixed(4), w: +w.toFixed(4), n: +Math.min(s + TILE, BBOX.north).toFixed(4), e: +Math.min(w + TILE, BBOX.east).toFixed(4) });
  return out;
}

async function fetchTile(t, attempt = 0) {
  const query = `[out:json][timeout:180];(way["building"](${t.s},${t.w},${t.n},${t.e});relation["building"](${t.s},${t.w},${t.n},${t.e}););out ids center qt;`;
  const endpoint = ENDPOINTS[attempt % ENDPOINTS.length];
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "SafeLink-import/1.0" },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(240_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) throw new Error(json.remark);
    return json.elements ?? [];
  } catch (error) {
    if (attempt >= 7) throw error;
    const wait = Math.min(60, 5 * 2 ** attempt);
    console.log(`   retry in ${wait}s (${error.message})`);
    await sleep(wait * 1000);
    return fetchTile(t, attempt + 1);
  }
}

function readManual() {
  if (!existsSync(manualDir)) return null;
  const files = readdirSync(manualDir).filter((f) => /\.(json|geojson)$/i.test(f));
  if (!files.length) return null;
  const buildings = new Map();
  for (const file of files) {
    const json = JSON.parse(readFileSync(path.join(manualDir, file), "utf8"));
    let n = 0;
    for (const el of json.elements ?? []) {
      const c = el.center ?? (el.lat !== undefined ? { lat: el.lat, lon: el.lon } : null);
      if (!c || el.type === "node") continue;
      buildings.set(`${el.type[0]}${el.id}`, [+c.lat.toFixed(6), +c.lon.toFixed(6)]);
      n++;
    }
    for (const f of json.features ?? []) {
      const id = String(f.id ?? f.properties?.["@id"] ?? "");
      const m = id.match(/^(way|relation)\/(\d+)$/);
      if (!m || f.geometry?.type !== "Point") continue;
      const [lon, lat] = f.geometry.coordinates;
      buildings.set(`${m[1][0]}${m[2]}`, [+lat.toFixed(6), +lon.toFixed(6)]);
      n++;
    }
    console.log(`${file}: ${n.toLocaleString()} buildings`);
  }
  return buildings;
}

async function downloadAll() {
  const manual = readManual();
  if (manual) {
    console.log("Using files from data/osm/manual (no download).");
    return manual;
  }
  mkdirSync(tileDir, { recursive: true });
  const list = tiles();
  const buildings = new Map();
  for (const [i, t] of list.entries()) {
    const file = path.join(tileDir, `${t.s}_${t.w}.json`);
    let elements;
    if (existsSync(file)) {
      elements = JSON.parse(readFileSync(file, "utf8"));
    } else {
      process.stdout.write(`Tile ${i + 1}/${list.length} (${t.s},${t.w}) ... `);
      elements = (await fetchTile(t)).filter((el) => el.center)
        .map((el) => [`${el.type[0]}${el.id}`, +el.center.lat.toFixed(6), +el.center.lon.toFixed(6)]);
      writeFileSync(file, JSON.stringify(elements));
      console.log(`${elements.length} buildings`);
      await sleep(1500);
    }
    for (const [id, lat, lon] of elements) buildings.set(id, [lat, lon]);
  }
  return buildings;
}

async function main() {
  console.log(`\nSafeLink: Hyderabad buildings import ${dryRun ? "(dry run)" : ""}\n`);
  const buildings = await downloadAll();
  console.log(`\nUnique buildings: ${buildings.size.toLocaleString()}`);
  console.log(`Estimated database size: ~${Math.round((buildings.size * 260) / 1e6)} MB`);
  if (dryRun) return console.log("Dry run: nothing uploaded.");
  if (buildings.size > MAX_ROWS_WITHOUT_FORCE && !force)
    return console.log("Too many rows for the Supabase free plan. Shrink the area or run with --force.");

  const env = loadEnv();
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local");
  const supabase = createClient(url, key, { auth: { persistSession: false } });

  const probe = await supabase.from("households").select("osm_id").limit(1);
  if (probe.error) throw new Error(`households.osm_id missing: run database/hyd_buildings.sql first (${probe.error.message})`);

  const { data: top } = await supabase.from("households").select("node_number")
    .not("node_number", "is", null).order("node_number", { ascending: false }).limit(1);
  let nextNumber = (top?.[0]?.node_number ?? 0) + 1;

  const rows = [...buildings.entries()]
    .map(([osm_id, [latitude, longitude]]) => ({ osm_id, latitude, longitude, h: createHash("md5").update(osm_id).digest("hex") }))
    .sort((a, b) => a.h.localeCompare(b.h));

  let sent = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH).map(({ osm_id, latitude, longitude }) => ({ osm_id, latitude, longitude, node_number: nextNumber++ }));
    for (let attempt = 0; ; attempt++) {
      const { error } = await supabase.from("households").upsert(batch, { onConflict: "osm_id", ignoreDuplicates: true });
      if (!error) break;
      if (attempt >= 5) throw new Error(`Upload failed at row ${i}: ${error.message}`);
      console.log(`   batch retry (${error.message})`);
      await sleep(3000 * (attempt + 1));
    }
    sent += batch.length;
    if ((i / BATCH) % 20 === 0 || sent === rows.length) console.log(`Uploaded ${sent.toLocaleString()} / ${rows.length.toLocaleString()}`);
  }
  const { count } = await supabase.from("households").select("node_id", { count: "exact", head: true });
  console.log(`\nDone. households now has ${count?.toLocaleString()} rows. Re-running is safe (no duplicates).`);
}

main().catch((error) => {
  console.error("\nImport stopped:", error.message);
  console.error("Fix the problem and run the same command again; it continues where it stopped.");
  process.exit(1);
});