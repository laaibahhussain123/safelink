#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-unused-expressions -- ternary logging is intentional in this CLI script */
// SafeLink health check — run with:  npm run check:db
// Reads .env.local, checks the Supabase connection, keys, tables/columns, data counts,
// and the external map/routing services. Prints PASS / WARN / FAIL with how to fix.
// It only READS data; it never changes anything.

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

const root = process.cwd();
const results = [];
const log = (level, name, detail = "") => {
  results.push(level);
  const icon = level === "PASS" ? "✅" : level === "WARN" ? "⚠️ " : "❌";
  console.log(`${icon} ${level.padEnd(4)} ${name}${detail ? ` — ${detail}` : ""}`);
};

function loadEnv() {
  const env = { ...process.env };
  for (const file of [".env.local", ".env"]) {
    const full = path.join(root, file);
    if (!existsSync(full)) continue;
    for (const line of readFileSync(full, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && env[match[1]] === undefined) env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

function jwtRole(key) {
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8"));
    return payload.role ?? null;
  } catch {
    return null;
  }
}

const REQUIRED = {
  households: ["node_id", "node_number", "latitude", "longitude", "created_at"],
  incidents: ["incident_id", "origin_node_id", "title", "description", "incident_type", "severity", "status", "started_at", "resolved_at", "created_at"],
  alerts: ["incident_id", "node_id", "confirmed"],
  burning_cells: ["incident_id", "cell_x", "cell_y", "risk_level", "decay_factor"],
  resident_profiles: ["user_id", "node_id", "area", "full_name", "phone_number", "emergency_contact_name", "emergency_contact_phone", "notified_at", "updated_at"],
};

async function main() {
  console.log("\nSafeLink health check\n=====================\n");
  const env = loadEnv();

  // 1. Environment
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const service = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!existsSync(path.join(root, ".env.local"))) log("FAIL", ".env.local file", "not found in the project folder");
  for (const [name, value] of Object.entries({ NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_ANON_KEY: anon, SUPABASE_SERVICE_ROLE_KEY: service })) {
    value ? log("PASS", `${name} is set`) : log("FAIL", `${name} is missing`, "add it to .env.local");
  }
  if (!url || !service) return;

  const serviceRole = jwtRole(service);
  if (serviceRole === "anon" || service.startsWith("sb_publishable_") || service === anon) {
    log("FAIL", "SUPABASE_SERVICE_ROLE_KEY", "this is the PUBLIC anon key. Copy the service_role / secret key from Supabase → Project Settings → API");
  } else {
    log("PASS", "Service key looks like a server (service_role / secret) key");
  }

  const twilio = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"].filter((k) => env[k]);
  twilio.length === 3
    ? log("PASS", "Twilio SMS variables are set", "SMS alerts will be attempted")
    : log("WARN", "Twilio SMS not configured", "the app works; SMS alerts are simply skipped");

  const supabase = createClient(url, service, { auth: { persistSession: false } });

  // 2. Connection + tables/columns
  for (const [table, columns] of Object.entries(REQUIRED)) {
    const { error } = await supabase.from(table).select(columns.join(",")).limit(1);
    if (!error) {
      log("PASS", `Table ${table}`, "all required columns present");
      continue;
    }
    const msg = error.message || String(error);
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|network/i.test(msg)) {
      log("FAIL", "Cannot reach Supabase", `${msg}. Check internet access and that the project is not paused (Supabase dashboard → Restore project).`);
      return;
    }
    log("FAIL", `Table ${table}`, `${msg} → run database/repair.sql in the Supabase SQL Editor`);
  }

  // 3. Data
  const count = async (table, filter) => {
    let query = supabase.from(table).select("*", { count: "exact", head: true });
    if (filter) query = filter(query);
    const { count: n, error } = await query;
    return error ? null : n ?? 0;
  };

  const households = await count("households");
  households > 0
    ? log("PASS", "Household nodes", `${households} rows`)
    : log("FAIL", "Household nodes", "table is empty — import your households CSV (see README)");

  const unnumbered = await count("households", (q) => q.is("node_number", null));
  if (unnumbered > 0) log("WARN", "Household node numbers", `${unnumbered} nodes have no number → run database/repair.sql`);

  const active = await count("incidents", (q) => q.eq("status", "active"));
  const cells = await count("burning_cells");
  const alerts = await count("alerts");
  if (active !== null) {
    active > 20
      ? log("WARN", "Active incidents", `${active} still active from earlier runs → click Reset All in the control desk (or run database/repair.sql)`)
      : log("PASS", "Active incidents", `${active}`);
  }
  if (cells !== null) {
    cells > 2000
      ? log("WARN", "Risk cells", `${cells} rows (leftovers slow the app) → click Reset All`)
      : log("PASS", "Risk cells", `${cells}`);
  }
  if (alerts !== null) log("PASS", "Alerts", `${alerts}`);

  const profiles = await count("resident_profiles");
  if (profiles !== null) log("PASS", "Resident profiles", `${profiles}`);

  const iotNode = "f6f8b4e1-48c8-58e1-a529-c5c4815b4eb0";
  const { data: iot } = await supabase.from("households").select("node_id").eq("node_id", iotNode).maybeSingle();
  iot
    ? log("PASS", "IoT demo node exists", iotNode)
    : log("WARN", "IoT demo node missing", `node ${iotNode} not in households; open /iot?nodeId=<your node id> and use the same id in the ESP32 sketch`);

  // 4. Auth
  const { error: authError } = await supabase.auth.admin.listUsers({ page: 1, perPage: 1 });
  authError
    ? log("FAIL", "Supabase Auth admin access", `${authError.message} — the service key is probably wrong`)
    : log("PASS", "Supabase Auth reachable with service key");

  // 5. External services used by the map
  const probe = async (name, target) => {
    try {
      const response = await fetch(target, { signal: AbortSignal.timeout(6000), headers: { "User-Agent": "SafeLink-health-check" } });
      response.ok ? log("PASS", name) : log("WARN", name, `HTTP ${response.status}`);
    } catch (error) {
      log("WARN", name, `unreachable (${error.message}); map ${name.includes("tiles") ? "background" : "road routes"} will not show — straight lines are used instead`);
    }
  };
  await probe("OpenStreetMap map tiles", "https://tile.openstreetmap.org/0/0/0.png");
  await probe("OSRM road routing", "https://router.project-osrm.org/route/v1/driving/78.39,17.44;78.40,17.45?overview=false");
}

main()
  .catch((error) => log("FAIL", "Health check crashed", error.message))
  .finally(() => {
    const fails = results.filter((r) => r === "FAIL").length;
    const warns = results.filter((r) => r === "WARN").length;
    console.log(`\n${fails === 0 ? "✅ Ready" : "❌ Fix the FAIL items above"} — ${fails} fail, ${warns} warning(s)\n`);
    process.exitCode = fails === 0 ? 0 : 1;
  });
