# SafeLink — Neighbourhood Risk Simulator & Resident Alert Portal

> **Status (24 September 2026, after the repair round):**
>
> - Every issue from the technical audit and from your manual testing has been fixed.
> - The production build, type-check and lint pass.
> - **35 of 35 end-to-end browser tests pass** in dev mode and in production mode.
> - The tests started from a deliberately "broken" database: 150 stuck incidents and 4,600 leftover risk cells.
> - Before the inspection, do the 3 steps in **[§0 What you need to do](#0-what-you-need-to-do-before-the-inspection)**.

---

## 0. What you need to do before the inspection

Do these once, in this order. Allow about 15 minutes.

**Step 1 — Put your settings file back.**

- Copy your existing `.env.local` into this project folder, next to `package.json`.
- It is not included in the fixed copy on purpose, because it contains secret keys.

**Step 2 — Repair and clean the database.** This is the most important step.

1. Open **Supabase → your project → SQL Editor → New query**.
2. Open the file `database/repair.sql` from this project. Copy everything, paste it into the editor and click **Run**.

What the script does:

- Adds any missing columns or tables your database needs.
- Numbers your household nodes.
- Resolves the old stuck "active" incidents.
- Deletes leftover red risk cells and alerts.

What it never touches: households, user accounts or resident profiles. It is safe to run more than once. At the end it shows a small summary table; `active_incidents`, `risk_cells` and `alerts` should all be **0**.

**Step 3 — Install, check and start.**

```bash
npm install          # the first time only
npm run check:db     # health check: every line should be ✅ (⚠️ warnings are OK)
npm run dev          # open http://localhost:3000
```

Then log in as an **operator** at `/login`.

- Your resident account (the one that lands on the resident dashboard) cannot open the control desk. That is intentional; see §4.
- If you have no operator account, click **Sign Up** on the home page. Use a different email from your resident account.

Also, **rotate your keys** when you can. The original zip contained your live Supabase service-role key and Twilio token. You can do this in the Supabase dashboard (**Project Settings → API**) and in the Twilio console. Then update `.env.local`.

---

## 1. Project Overview

**Problem.** When a fire, gas leak or intrusion happens in a dense neighbourhood, nearby homes and responders find out late. It is also hard for them to see which homes are at risk and where the nearest help is.

**Solution.** SafeLink turns every household into a **node** on a map of Hyderabad and provides:

- **Operator control desk (`/operations`).** Operators trigger simulated fire, gas or intrusion incidents. They can watch risk spread over a 50 m grid, see the affected homes and per-area risk scores, and see the **shortest road route** from the nearest fire station or police station, and to the nearest hospital.
- **Resident portal (`/resident/*`).** Residents link their home node by GPS or by node number. They then see only the incidents that can affect them, with nearby ambulance, police and fire-station contacts.
- **IoT smoke sensing (`/iot`).** An ESP32 board with an MQ smoke sensor posts readings. A reading at or above the threshold (420) creates a fire incident automatically.
- **SMS alerts (Twilio, optional).** The system texts residents' emergency contacts when an incident happens near them.

**Users:** safety-desk operators, residents, and emergency-response stakeholders.

---

## 2. Technology Stack

| Layer | Technology |
| --- | --- |
| Framework | Next.js 16.1.6 (App Router), React 19.2.3, TypeScript 5 |
| UI | Tailwind CSS 4, framer-motion |
| Maps | Leaflet 1.9 + react-leaflet 5, OpenStreetMap tiles |
| Routing | OSRM driving routes, called **server-side** with caching (`OSRM_BASE_URL` can override the public server) |
| Backend | Next.js API routes (Node.js runtime) |
| Database / Auth | Supabase (PostgreSQL + email/password Auth) via `@supabase/supabase-js` 2.97 |
| SMS | Twilio REST API (optional) |
| Data files | `public/data/hospitals_firestations.geojson` (995 hospitals, 7 fire stations), `police_stations.geojson` (14), `ambulances.json` (5, dial 108) |
| IoT | ESP32 + MQ smoke sensor (`hardware/esp32_safelink_iot_smoke/esp32_safelink_iot_smoke.ino`) |

---

## 3. System Architecture

```mermaid
flowchart LR
  subgraph Browser
    OP["Operator desk /operations"]
    RES["Resident portal /resident/*"]
    IOTUI["IoT monitor /iot"]
  end
  ESP["ESP32 smoke sensor"]
  subgraph Server["Next.js server"]
    STATE["/api/simulation-state<br/>(one batched live snapshot)"]
    ACT["Operator actions<br/>report / propagate / resolve / reset<br/>(login required)"]
    ER["/api/get-emergency-response<br/>nearest facility by ROAD distance"]
    RESAPI["/api/resident/*"]
    IOTAPI["/api/iot/smoke"]
    ROUTE["Route cache (OSRM)"]
  end
  SB[("Supabase<br/>Postgres + Auth")]
  OSRM["OSRM"]
  TW["Twilio"]

  OP -- "poll every 2.5 s (never overlapping)" --> STATE
  OP -- "Bearer token" --> ACT
  OP & RES --> ER
  RES -- "Bearer token" --> RESAPI
  RES --> STATE
  IOTUI --> IOTAPI
  ESP -- POST --> IOTAPI
  STATE & ACT & ER & RESAPI & IOTAPI --> SB
  ER --> ROUTE --> OSRM
  ACT & RESAPI & IOTAPI --> TW
```

**Key data flow:**

- The map, the "Current State" counter and the Area Scores all come from **one** call, `/api/simulation-state`. It returns only **active** incidents, their risk cells, alerts, affected nodes and area scores, built in a few batched queries.
- The next refresh starts only after the previous one has finished, so the server can never be flooded.
- Road routes are fetched once per incident on the server and cached for 30 minutes. If routing is unavailable, a **dashed** straight line is drawn and labelled as approximate.

**Tables:** `households`, `incidents`, `alerts`, `burning_cells` and `resident_profiles`. See `database/schema.sql` for a fresh database and `database/repair.sql` for existing ones.

---

## 4. Installation and Setup

**Prerequisites**

- Node.js 20.9 or newer (tested on Node 22).
- A Supabase project with the Email auth provider enabled.
- Household nodes loaded in the `households` table.

**Environment variables (`.env.local`)**

| Variable | Required | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Yes | Project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Yes | Public anon key (browser login) |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | **Secret** service-role key (server only). `npm run check:db` warns if you pasted the anon key here by mistake. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` | Optional | SMS alerts; skipped when missing |
| `TWILIO_ALERT_TO_NUMBER` | Optional | Extra recipient for IoT smoke SMS |
| `OSRM_BASE_URL` | Optional | Your own OSRM server; defaults to the public demo server |

**Database**

- **New database:** run `database/schema.sql`, import your households, then run `database/repair.sql`.
- **Existing database:** run `database/repair.sql` only.
- **Optional offline fallback:** put a `data/safelink_households.csv` file (columns `node_id,latitude,longitude`) in the project. The node picker then still works if Supabase is unreachable.

**Commands**

```bash
npm install
npm run check:db   # connection, keys, tables/columns, data, map services
npm run dev        # development: http://localhost:3000
npm run build && npm start   # production
npx tsc --noEmit && npm run lint   # static checks (both clean)
```

**Accounts and roles**

- **Operator:** any account created via `/signup`.
- **Resident:** any account created via `/resident/signup`. These are marked `resident_role = resident`.
- Resident accounts are blocked from the control desk and from operator APIs.
- To use one person for both roles, create two accounts with different emails.

---

## 5. How to Operate the Project (demo script)

### A. Operator control desk

1. Log in at `/login` → you land on `/operations`. Anonymous visitors are sent back to `/login`.
2. **Reset All** first. The status box shows *"Simulation reset: N incident(s) resolved…"* and **Current State** shows `0 active risk cells · 0 active incidents · SAFE`.
3. **Select node:** type a node number (e.g. `15`) and press **Enter**.
4. Choose **Fire** + **Medium** and click **Trigger Incident**. You see:
   - *"Incident created"*
   - the origin cell on the map
   - a **red road route from the nearest fire station** and a **green road route to the nearest hospital**
5. Click **Expand Risk** several times.
   - Each click adds a ring of 50 m cells: *"Risk expanded by N new cells"*.
   - At the severity limit you see *"Maximum spread reached…"*. The limit is 3 rings for Low, 5 for Medium and 8 for High.
6. Watch **Area Scores** update for the affected area.
7. **Intrusion:** pick another node and trigger **Intrusion**. Nearby nodes are alerted, and a **blue route from the nearest police station** is drawn.
8. **Resolve Latest** resolves the newest incident. **Clear Simulation** hides incidents from this screen only. **Reset All** removes everything.

### B. Resident portal

1. **Resident Sign Up:** allow location. The page shows *"GPS matched to Node N"*. If location is blocked, use the manual picker. Fill in the details and submit.
2. The **dashboard** shows your node, name, phone and emergency contact. The feed lists active incidents within your alert radius plus the 5 most recent resolved ones. The map shows only incidents relevant to you, with routes for the nearest one.
3. **Every time a resident logs in, GPS is checked automatically.** The app takes the most accurate reading it can get within about 12 seconds, finds the exactly nearest household node, and:
   - **Updates the node** if you are now at a different node. The green banner shows the node, your distance from it and the GPS accuracy.
   - **Confirms the node** if you are still at the same one.
   - **Does not change anything** if the reading is only approximate (worse than ±500 m, typical of laptops using Wi-Fi or internet-provider location), or if no node exists within 1.5 km. You can still choose **Use this location anyway**.

   **Update my location** on the dashboard repeats the check at any time. The map has **My node**, **My location** and **Show routes** buttons, shows neighbouring nodes (grey) and the nearest hospitals, fire station, police station and ambulance, and zooms to street level (level 19).
4. If an account has no linked node yet, the dashboard shows **"Finish setting up your resident profile"**. It no longer redirects in a loop. On **Profile**, click **Use my GPS location** or enter your node number, click **Find**, then **Save profile**.
5. **Profile** also lets you edit details and move to a new node with **Update Location**.

### C. IoT smoke sensor

**Demo-safe controls on `/iot`:**
- **Simulate smoke alert** sends a guaranteed alert through the real pipeline: incident, map, dashboard and SMS.
- **Real sensor alerts: ON/OFF** (operator only). When OFF, the ESP32 reading is still shown live, but it can never raise an alert or SMS.
- Each alert creates **one** incident and at most one SMS every 10 minutes per node. The alert stays visible until **Resolve Latest** or **Reset All**.

**Recommended connection (pull mode, no firewall/hotspot issues):** add these to `.env.local` and restart `npm run dev`:
```
ESP32_URL=http://<ESP32 IP shown in Serial Monitor>
ESP32_NODE_ID=<household node_id the sensor belongs to>
```
The server reads `http://<ESP32 IP>/data` every ~2–3 s while the control desk or IoT page is open. If you can open the ESP32's page in the laptop browser, it works. The ESP32's own POST requests are then optional.


- The ESP32 sends a reading every 5 s.
- `/iot` shows the latest value, the real node number and the **server's** threshold (420).
- A value of 420 or more creates **one** fire incident with **one** risk cell. Repeat readings within 5 minutes are merged.
- After **Reset All** or **Resolve Latest**, the IoT page returns to **Normal**.

To test without hardware:

```bash
curl -X POST http://localhost:3000/api/iot/smoke -H "Content-Type: application/json" \
  -d '{"nodeId":"f6f8b4e1-48c8-58e1-a529-c5c4815b4eb0","smokeValue":500}'
```

If that node ID is not in your households table, `npm run check:db` warns you. In that case use `/iot?nodeId=<your node id>`, and put the same ID in the sketch.

---

## 6. Current Feature Status

Evidence level:

- **[L]:** verified end-to-end in the audit's local reproduction. That is the production code, PostgreSQL 16 with the project schema, a local stand-in for the Supabase REST and Auth APIs (including the 1,000-row response limit), and real Chromium.
- **[You]:** confirmed by you: Supabase is reachable, login works, and households has data.
- Live Supabase and the public map services could not be reached from the audit sandbox.

### 6.1 Fully Working (35/35 automated checks pass)

| Feature | Status | What was tested | Evidence/result | Problem, if any | Required action |
|---|---|---|---|---|---|
| Build, type-check, lint | Fully Working | `next build`, `tsc`, `eslint` | Exit 0, no warnings | — | — |
| Operator access control | Fully Working | Anonymous page visit and API call; resident account on `/operations` | [L] redirect to `/login`; API returns 401; resident sees "This is a resident account" | — | Use an operator account |
| Reset All (incl. old-schema databases) | Fully Working | 150 stuck incidents + 4,600 cells; also a DB with renamed PK columns / no `resolved_at` | [L] "150 incident(s) resolved, 5000 risk cell(s)… cleared" in ~110 ms; the old code failed with `column "alert_id" does not exist` | — | — |
| Only live cells shown (no stale red boxes) | Fully Working | Map / counter after reset and after one IoT trigger | [L] 0 cells after reset; exactly 1 cell after one IoT reading | — | — |
| Responsive control desk | Fully Working | API calls counted over 10 s; action response times | [L] 4 requests / 10 s (old: ~22 plus overlapping); every action finished in ~110 ms | — | — |
| Trigger Fire / Gas / Intrusion | Fully Working | UI triggers | [L] incident created; intrusion alerts propagated | — | — |
| Expand Risk | Fully Working | 6 clicks, Medium fire in Madhapur (a zone where it used to do nothing) | [L] 1 → 9 → 25 → 49 → 77 → 81 cells, then "Maximum spread reached"; no duplicate cells | — | — |
| Shortest road route to nearest facility | Fully Working | Route data per incident type | [L] the shortest of the 3 nearest candidates is chosen; fire → fire station + hospital; intrusion → police only; the line starts and ends exactly on the markers; the map no longer jumps | Public OSRM not reachable from the sandbox (tested with a local OSRM stand-in) | Check on the venue network (`npm run check:db`) |
| Resolve Latest / Clear Simulation | Fully Working | UI | [L] active 2 → 1; clear hides but keeps records | — | — |
| Area risk/safety scores | Fully Working | UI panel | [L] updates with affected nodes | — | — |
| IoT ingestion + dashboard | Fully Working | Readings 500 / 200; reset | [L] 1 incident / 1 cell at 500; 200 shows Normal; label "Node 1", threshold 420; alert clears after reset | — | — |
| Resident sign-up (GPS and manual) | Fully Working | Both paths | [L] Node 120 assigned by GPS; manual picker works | — | — |
| Resident without linked node (your bug) | Fully Working | Account with no profile | [L] no redirect loop; setup banner; clear "choose your node first" message; node lookup → save → dashboard shows node, name, phone, contact | — | — |
| Resident dashboard feed + map | Fully Working | Near and far incidents | [L] only the nearby incident is listed; the map shows only that incident's cells and routes | — | — |
| Resident profile edit / Update Location | Fully Working | Edit and save | [L] saved | — | — |
| Database-down reporting | Fully Working | Stopped the database | [L] clear 503 message and red banner; the counter shows "Unknown" instead of a false "SAFE" | — | — |
| Households offline fallback | Fully Working | DB down, with and without CSV | [L] serves `data/safelink_households.csv` when present; otherwise a clear 503 | The CSV is not supplied | Optional: add the CSV |
| Input validation | Fully Working | Invalid type, severity, node | [L] 400 with clear messages | — | — |
| Ambulance **Call** buttons | Fully Working | Data check | All dial **108** (Telangana ambulance dispatch) instead of fake numbers | — | — |
| DB health check & repair | Fully Working | `npm run check:db`; `database/repair.sql` on an old-style DB, run twice | [L] all ✅; repair is idempotent | — | Run both on your project |

### 6.2 Could Not Be Verified from the audit sandbox

| Feature | Status | Reason | What to do |
|---|---|---|---|
| Live Supabase project | Could Not Be Verified (you confirmed it works) | Sandbox network policy | `npm run check:db` |
| OpenStreetMap tiles / public OSRM | Could Not Be Verified | Sandbox network policy | `npm run check:db` on the demo laptop / venue Wi-Fi |
| Twilio SMS | Could Not Be Verified | Deliberately not sent to real numbers | Send one test incident near a resident whose emergency contact is your own phone |
| ESP32 hardware | Could Not Be Verified | No hardware | Flash the sketch, check `POST status: 200` in the Serial Monitor |

### 6.3 Not Implemented / intentionally unchanged

| Feature | Status | Note |
|---|---|---|
| Automatic severity escalation over time | Not wired in (by choice) | `/api/escalate-incidents` works (operator login required), but nothing calls it automatically. Automatic severity jumps during a live demo would be confusing. It can be scheduled later. |
| Automated test suite inside the repo | Not Implemented | The audit's 35 browser tests ran from an external harness |
| Dependency upgrades | Not done (needs your approval) | `npm audit` lists advisories in `next` ≤ 16.3.2 and transitive packages. Upgrading Next.js is a separate, tested change. |

**Readiness:** 20 of 20 testable feature groups are Fully Working (100% of what could be verified). Four external items can only be checked on your machine. **Rating: Ready with Minor Fixes.** The remaining "fixes" are the 3 setup steps in §0, not code changes.

---

## 7. What was wrong and what was changed

| Your report / audit item | Root cause found | Fix |
|---|---|---|
| **Reset All says "Reset failed"** | The reset deleted rows using the column names `alert_id` / `burning_cell_id`. Databases created from an older schema don't have them, so the query errored after incidents were already resolved and before cells were deleted. | Reset now filters on `incident_id` (present in every schema version). It tolerates a missing `resolved_at`, reports the exact reason if anything fails, and reports how much it cleared. |
| **Red boxes remain after reset; IoT "too many risk cells"** | The map and counter loaded **every** row in `burning_cells`, including cells from resolved incidents that failed resets had left behind. | Only cells of **active** incidents are shown or counted. `database/repair.sql` and Reset All clear the leftovers. |
| **Buttons lag / Expand Risk does nothing** | Four endpoints were polled every 2–3 s using `setInterval` (requests piled up), each re-querying every active incident one by one. Area Scores even called another API over HTTP. In some areas, the spread formula (`risk × decay < 20`) never produced new cells. | One batched `/api/simulation-state` endpoint, polled without overlap and paused when the tab is hidden. Expand Risk now grows one ring per click up to a severity limit, with a clear message at the limit. Buttons are disabled while an action runs. |
| **Weird map routes** | Routes were computed in the browser with "foot" and "driving" profiles mixed, plus hard-coded road patches. A straight dashed "guide" line showed whenever OSRM was slow. The map re-zoomed on every refresh. Every incident type drew all three routes. | Server-side **driving** routes, cached. The nearest facility is chosen by **road distance** among the 3 closest. Routes depend on the incident type. Approximate lines are drawn only when routing is down and are labelled. The map zooms once per incident. |
| **Resident dashboard redirects to profile; saving fails; details missing** | Your account has no `resident_profiles` row and no node in its sign-up data. The dashboard redirected, and the profile page then saved **without a node**, so the server rejected it with "Select a household node". | The dashboard shows a setup banner instead of redirecting. The profile page lets you link a node (GPS or node number) and saves reliably. Database errors now explain the fix (e.g. "run database/repair.sql"). |
| **Weird route on the resident map** | The resident map showed the **latest incident anywhere in the city** and all risk cells. | The resident map shows only incidents within your alert radius, with routes for the nearest one. |
| Audit: open control desk / APIs | No login checks | Login required. Mutating APIs need a valid operator token. The ESP32 endpoint stays open for the device. |
| Audit: IoT threshold 150 vs 420; label "Node 574689" | Hard-coded page values | The page uses the server's threshold and the real node number. The alert clears after the incident is resolved. |
| Audit: placeholder ambulance numbers | Dummy data | All set to 108 (the real dispatch number). |
| Audit: DB failure shown as SAFE | Errors converted to empty lists | Errors return 503 and show a red banner. |
| Audit: CSV fallback path | Wrong path, not caught | Looks in `data/` first and fails with a clear message. |
| Audit: inconsistent alert radius | Two different formulas | Shared `app/lib/alertRadius.ts`. |
| **Round 3:** node search showed `operator does not exist: uuid ~~* unknown` | Typed text was matched with `ILIKE` against the UUID `node_id` column, which PostgreSQL does not allow. This happened whenever the text was not a plain number, e.g. `Node 59 - 74bb1eea`. | Search now understands `59`, `Node 59`, `Node 59 - 74bb1eea`, a full node ID, or its first characters, and matches ID prefixes with a UUID range. |
| **Round 3:** wrong area (node far from the user's real location) | The node comes from the location your **browser** reports. Laptops without GPS often report a Wi-Fi or internet-provider location kilometres away, and the old code accepted a single rough reading without showing its accuracy. The nearest-node search could also return a node from the wrong part of the table in very dense areas. | Several readings are taken and the best one is kept. Accuracy is shown, and approximate readings never change the node silently. The nearest-node search is now exact (checked against brute force at 30 points, including a 1,500-node dense block). |
| **Round 3:** map blank when zooming in | The map allowed zoom levels above 19, where OpenStreetMap has no tiles. | Zoom is capped at 19 (street level). |
| **Round 3:** control-desk map keeps zooming out | The map re-fitted itself whenever route data changed, which happens often when the public routing server is slow or rate-limited. | It fits once per new incident and never after you move or zoom. **Show routes** re-fits on demand. The chosen station is kept stable, and routing requests are throttled with a retry. |
| Audit: unused/debug endpoints | `/api/propagate-wave`, `/test-reset` | Removed (nothing used them). |

**New files:**

- `app/lib/*`: shared server client, auth guard, simulation state, routing, facilities, resident profile helpers and a polling hook
- `app/api/simulation-state/route.ts`
- `database/repair.sql`
- `scripts/check-db.mjs`

---

## 8. NBA Inspection Demo Checklist

**Safe to demonstrate:** everything in §5.

**Before the inspection:**

- [ ] `.env.local` copied in; keys rotated
- [ ] `database/repair.sql` run; summary shows 0 active incidents / cells / alerts
- [ ] `npm run check:db` shows only ✅ (⚠️ on map services means no internet)
- [ ] Operator account and resident account both log in
- [ ] Resident account is linked to a node near the node you will use in the demo
- [ ] One full rehearsal of §5 A → B → C, then **Reset All**
- [ ] (Optional) One SMS test to your own phone; ESP32 posts successfully

**Recommended order:** Reset All → Fire (Medium) + Expand Risk ×3 → show routes and Area Scores → Intrusion → resident dashboard in a second browser → IoT reading → Resolve Latest → Reset All.

**GPS tip:** use a **phone** (or a laptop with location services on) for the resident demo. A laptop's Wi-Fi/IP location can be kilometres off. The app will say so and will not move the node.

**Avoid:** pressing **Call** buttons during the demo (they dial real emergency numbers), and running without internet (no map background or road routes).

---

## 9. Known Limitations

- **External services:** map tiles and road routing need internet. Routing uses the public OSRM demo server, which has no uptime guarantee; set `OSRM_BASE_URL` to use your own. SMS needs a funded Twilio account; trial accounts can only text verified numbers.
- **Display limits:** live views process the 50 most recent active incidents (Reset All clears older ones).
- **Simulation model:** 16 fixed area profiles, a simple 50 m grid, and random real/false classification for intrusions.
- **IoT storage:** the latest IoT reading is kept in `data/iot-latest-readings.json`, which is not durable on serverless hosting.
- **Security advisories:** `npm audit` advisories remain until Next.js is upgraded (needs approval and retesting).

---

## 10. Final Audit Summary

1. **How much works?** All 20 testable feature groups pass end-to-end (35/35 browser checks). Only external services (live Supabase from the sandbox, map tiles, OSRM, Twilio, ESP32) could not be exercised from the audit environment.
2. **Working with no changes needed:** everything in §6.1.
3. **Broken or incomplete:** nothing known. Auto-escalation is intentionally not scheduled, and there is no in-repo test suite.
4. **Must be done before the inspection:** the 3 steps in §0. The key one is running `database/repair.sql` to clear the stuck data.
5. **Safe to demonstrate?** Yes, once `npm run check:db` is all ✅ and you have done one rehearsal.
