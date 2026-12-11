#!/usr/bin/env node
/**
 * SafeLink MQTT bridge — lets existing smart-home / security gear raise SafeLink alerts
 * without our kit. MQTT is the protocol most of that gear already speaks:
 * Home Assistant, Zigbee2MQTT (hundreds of Zigbee smoke / water / door sensors), Tasmota, Shelly.
 *
 * Run:   npm run mqtt-bridge
 *   - No MQTT_URL in .env.local -> starts its own MQTT broker on port 1883 (Aedes, MIT licence)
 *   - MQTT_URL=mqtt://192.168.x.x:1883 -> joins the home's EXISTING broker (e.g. Home Assistant's)
 *
 * Two kinds of messages are understood:
 *   1. SafeLink topic:  safelink/alert/<nodeId>/<fire|gas|intrusion|water>
 *        payload: anything, or JSON { "source": "...", "message": "...", "severity": 1-3 }
 *   2. Device topics listed in scripts/mqtt-devices.json, e.g. Zigbee2MQTT's
 *        zigbee2mqtt/kitchen_smoke  {"smoke":true}   -> fire
 *        zigbee2mqtt/bath_leak      {"water_leak":true} -> water
 *        zigbee2mqtt/front_door     {"contact":false} or {"vibration":true} -> intrusion
 *        any                        {"gas":true}      -> gas
 *      Only the moment a sensor turns ON is forwarded (not every repeat).
 *
 * Every alert goes to POST /api/integrations/alert, so it lands on the control map, resident
 * dashboards, dispatch and SMS exactly like a kit alert. Only the alert crosses over: no readings,
 * no video.
 */
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { Aedes } from "aedes";
import mqtt from "mqtt";

const root = process.cwd();

// --- tiny .env.local reader (no extra dependency) -------------------------------------------
function loadEnv(file) {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("#") && l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()])
  );
}
const env = { ...loadEnv(path.join(root, ".env.local")), ...process.env };
const API = (env.SAFELINK_URL || "http://localhost:3000").replace(/\/$/, "") + "/api/integrations/alert";
const KEY = env.INTEGRATION_API_KEY;
const PORT = Number(env.MQTT_PORT || 1883);
if (!KEY) {
  console.error("INTEGRATION_API_KEY is missing in .env.local — the bridge cannot send alerts.");
  process.exit(1);
}

const devicesFile = path.join(root, "scripts", "mqtt-devices.json");
const devices = existsSync(devicesFile) ? JSON.parse(readFileSync(devicesFile, "utf8")) : {};
const TYPES = ["fire", "gas", "intrusion", "water"];

// --- which alarm does a device message mean? ------------------------------------------------
function alarmsIn(payload) {
  const on = (v) => v === true || v === 1 || v === "ON" || v === "on" || v === "true";
  const found = [];
  if (on(payload.smoke) || on(payload.fire)) found.push("fire");
  if (on(payload.gas) || on(payload.co)) found.push("gas");
  if (on(payload.water_leak) || on(payload.leak) || on(payload.water)) found.push("water");
  if (payload.contact === false || on(payload.vibration) || on(payload.tamper) || on(payload.intrusion)) found.push("intrusion");
  return found;
}

async function sendAlert(nodeId, type, source, message, severity) {
  try {
    const res = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-safelink-key": KEY },
      body: JSON.stringify({ nodeId, type, source, message, severity }),
    });
    const body = await res.json().catch(() => ({}));
    console.log(`→ SafeLink ${type} alert for ${nodeId.slice(0, 8)} (${source}): ${res.status}`, JSON.stringify(body));
  } catch (error) {
    console.error(`→ Could not reach SafeLink at ${API}: ${error.message}. Is "npm run dev" running?`);
  }
}

const lastState = new Map(); // `${topic}:${type}` -> boolean, so only OFF->ON is forwarded

function handle(topic, raw) {
  const text = raw.toString();
  let payload = {};
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { value: text };
  }
  if (typeof payload !== "object" || payload === null) payload = { value: payload };

  // 1. safelink/alert/<nodeId>/<type>
  const m = topic.match(/^safelink\/alert\/([^/]+)\/([^/]+)$/);
  if (m) {
    const [, nodeId, type] = m;
    if (!TYPES.includes(type)) return console.warn(`Ignored ${topic}: type must be ${TYPES.join(", ")}`);
    return sendAlert(nodeId, type, payload.source || "MQTT device", payload.message, payload.severity);
  }

  // 2. a device listed in mqtt-devices.json
  const device = devices[topic];
  if (!device) return;
  const active = new Set(alarmsIn(payload));
  for (const type of TYPES) {
    const key = `${topic}:${type}`;
    const was = lastState.get(key) ?? false;
    const now = active.has(type);
    lastState.set(key, now);
    if (now && !was) sendAlert(device.nodeId, type, device.source || topic, device.message, device.severity);
  }
}

// --- connect -----------------------------------------------------------------------------------
let brokerUrl = env.MQTT_URL;
if (!brokerUrl) {
  const broker = await Aedes.createBroker();
  await new Promise((resolve, reject) => {
    const server = createServer(broker.handle);
    server.once("error", reject);
    server.listen(PORT, "0.0.0.0", resolve);
  }).catch((error) => {
    console.error(`Could not start the MQTT broker on port ${PORT}: ${error.message}`);
    process.exit(1);
  });
  brokerUrl = `mqtt://127.0.0.1:${PORT}`;
  console.log(`SafeLink MQTT broker running on port ${PORT} (devices on your Wi-Fi connect to this laptop's IP).`);
}

const client = mqtt.connect(brokerUrl, { clientId: `safelink-bridge-${process.pid}` });
client.on("connect", () => {
  const topics = ["safelink/alert/#", ...Object.keys(devices)];
  client.subscribe(topics, (err) => {
    if (err) return console.error("Subscribe failed:", err.message);
    console.log(`Bridge listening on ${brokerUrl} for: ${topics.join(", ")}`);
    console.log(`Forwarding alerts to ${API}`);
  });
});
client.on("message", handle);
client.on("error", (error) => console.error("MQTT error:", error.message));
