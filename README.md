<div align="center">

# 🛡️ SafeLink

### Neighbourhood Risk Simulator, Resident Alert Portal & IoT Smoke Detection

A full-stack emergency-awareness platform that maps every household in a neighbourhood as a node, simulates how **fire, gas-leak and intrusion** incidents spread, routes the nearest **fire station, hospital and police** by road, and alerts affected residents by **SMS**. Alerts can come from a control-room operator or from a real **ESP32 smoke sensor**.

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL%20%2B%20Auth-3ECF8E?logo=supabase&logoColor=white)
![Leaflet](https://img.shields.io/badge/Leaflet-Maps-199900?logo=leaflet&logoColor=white)
![ESP32](https://img.shields.io/badge/ESP32-IoT-E7352C?logo=espressif&logoColor=white)
![Twilio](https://img.shields.io/badge/Twilio-SMS-F22F46?logo=twilio&logoColor=white)

</div>

---

## 📌 Table of contents

1. [The problem](#-the-problem)
2. [What SafeLink does](#-what-safelink-does)
3. [Screenshots](#-screenshots)
4. [Key features](#-key-features)
5. [Architecture](#-architecture)
6. [How it works (the interesting parts)](#-how-it-works-the-interesting-parts)
7. [Tech stack](#-tech-stack)
8. [Data model](#-data-model)
9. [API reference](#-api-reference)
10. [Project structure](#-project-structure)
11. [Getting started](#-getting-started)
12. [IoT hardware setup](#-iot-hardware-setup-esp32--mq-smoke-sensor)
13. [Security](#-security)
14. [Engineering highlights](#-engineering-highlights)
15. [Limitations & roadmap](#-limitations--roadmap)
16. [Data sources & credits](#-data-sources--credits)

---

## ❗ The problem

In dense neighbourhoods, a fire, gas leak or break-in in one home puts the homes around it at risk within minutes. Neighbours usually find out late. Nobody can quickly see **which homes are inside the danger zone**, and the **nearest responders** are often chosen by guesswork rather than by actual road distance.

## 💡 What SafeLink does

SafeLink turns a neighbourhood into a live **risk map**:

- **Every household is a node** on the map (real building locations imported from OpenStreetMap).
- **Operators** in a control room trigger incidents, watch risk **spread cell by cell** over a 50 m grid, and see the **affected homes** and per-area **risk/safety scores**.
- **Responders are routed by road.** The system picks the nearest fire station, police station or hospital by **driving distance**, not straight-line distance, and draws the route.
- **Residents** sign up, get linked to their home node **by GPS**, and see only incidents that can affect them, plus the nearest emergency contacts.
- **Real sensors trigger alerts.** An **ESP32 + MQ smoke sensor** feeds live readings. Crossing the threshold creates an incident automatically and sends an **SMS**.

---

## 📸 Screenshots

| Landing page | Operator login |
| --- | --- |
| ![Landing page](docs/screenshots/landing.png) | ![Operator login](docs/screenshots/operator-login.png) |

| Operator dashboard | Operator control desk |
| --- | --- |
| ![Operator dashboard](docs/screenshots/operator-dashboard.png) | ![Control desk](docs/screenshots/control-desk.png) |

| Road routes to nearest responders | Response facilities |
| --- | --- |
| ![Routes](docs/screenshots/routes.png) | ![Response facilities](docs/screenshots/Response-facilities.png) |

| Area-wise risk score | Resident dashboard |
| --- | --- |
| ![Area-wise risk score](docs/screenshots/Area-wise-risk-score.png) | ![Resident dashboard](docs/screenshots/resident-dashboard.png) |

| IoT live sensor readings | IoT smoke alert |
| --- | --- |
| ![Live readings](docs/screenshots/live-readings.png) | ![Smoke alert](docs/screenshots/smoke-alert.png) |

---

## ✨ Key features

### 🧑‍✈️ Operator control desk (`/operations`)
- Login-protected. Resident accounts are blocked from the operator console and from operator APIs.
- **Find any node** by number or ID. Search accepts `59`, `Node 59`, `Node 59 - 74bb1eea`, a full UUID, or a UUID prefix.
- **Trigger incidents:** Fire, Gas leak or Intrusion, at Low, Medium or High severity.
- **Expand Risk:** each click grows the danger zone by one ring of 50 m cells. Risk decays with distance, capped by severity (3, 5 or 8 rings).
- **Affected homes** are highlighted: high, medium and low risk for fire and gas; origin versus alerted nodes for intrusion.
- **Nearest responders by road.** Fire and gas incidents route from the fire station and to the hospital; intrusions route from the police station.
- **Area risk and safety scores** for 16 Hyderabad areas, calibrated with historical fire-risk, response-time and weather data.
- **Resolve Latest**, **Clear Simulation** (hide only) and **Reset All** (clean database state).
- A live status banner reports clearly when the backend is unreachable, instead of falsely showing the area as "SAFE".

### 🏠 Resident portal (`/resident/*`)
- Sign-up with **GPS-based node assignment**, with a manual picker as fallback.
- **Location re-check on every login.** The app takes several GPS readings, keeps the most accurate one, finds the exact nearest node and updates it. Approximate Wi-Fi/IP locations never move the node silently.
- **Personal incident feed:** only incidents within your alert radius (active incidents plus recent history).
- **Neighbourhood map** with your GPS position, neighbouring nodes, the nearest hospitals, fire station, police station and ambulance, and road routes for the incident closest to you.
- Profile management and emergency-contact details.

### 🔥 IoT smoke detection (`/iot`)
- **ESP32 + MQ smoke sensor** with warm-up, clean-air baseline calibration and spike smoothing.
- Two connection modes:
  - **Push:** the ESP32 POSTs readings to the server.
  - **Pull:** the server reads the ESP32, which works even on hotspots that block incoming connections.
- **Threshold crossed:** one incident, a risk cell on the map, and an SMS alert. No duplicate incidents while the alert is active; SMS at most once every 10 minutes per node.
- **Live/offline indicator**, a **Simulate smoke alert** button, and a **sensor-alerts ON/OFF** switch, so demos stay reliable.

### 📱 SMS alerts (Twilio, optional)
- Sent **only** when an incident is triggered (by an operator or by the IoT sensor), to the emergency contacts of residents near it.

---

## 🏗️ Architecture

```mermaid
flowchart LR
  subgraph Browser
    OP["Operator desk<br/>/operations"]
    RES["Resident portal<br/>/resident/*"]
    IOTUI["IoT monitor<br/>/iot"]
  end
  ESP["ESP32 + MQ smoke sensor"]
  subgraph Server["Next.js server (API routes)"]
    STATE["/api/simulation-state<br/>batched live snapshot"]
    ACT["Operator actions<br/>report · propagate · resolve · reset<br/>(auth required)"]
    ER["/api/get-emergency-response<br/>nearest facility by road"]
    RESAPI["/api/resident/*"]
    IOTAPI["/api/iot/smoke"]
    CACHE["Route cache + throttle"]
  end
  DB[("Supabase<br/>PostgreSQL + Auth")]
  OSRM["OSRM routing"]
  SMS["Twilio SMS"]

  OP -- "poll (non-overlapping)" --> STATE
  OP -- "Bearer JWT" --> ACT
  OP & RES --> ER
  RES -- "Bearer JWT" --> RESAPI
  IOTUI --> IOTAPI
  ESP -- "push: POST" --> IOTAPI
  IOTAPI -- "pull: GET /data" --> ESP
  STATE & ACT & ER & RESAPI & IOTAPI --> DB
  ER --> CACHE --> OSRM
  ACT & IOTAPI --> SMS
```

**Request flow (fire incident):**

1. The operator clicks **Trigger Incident**, which sends `POST /api/report-incident` with the operator's JWT. The request is validated, the incident is stored, and the origin risk cell is created from the nearest area profile. SMS goes to nearby residents' emergency contacts.
2. The map polls **one** endpoint, `/api/simulation-state`. It returns only *active* incidents, their cells, alerts, affected homes and area scores, built in a handful of batched queries. The next poll starts only after the previous one finishes, so the server can't be flooded.
3. `/api/get-emergency-response` takes the 3 nearest stations (straight-line), asks OSRM for **driving** routes, and returns the shortest one with its geometry. Routes are cached for 30 minutes and requests are throttled with retry. If routing is unavailable, a clearly labelled dashed line is drawn instead.

---

## 🔍 How it works (the interesting parts)

<details>
<summary><b>Risk propagation model</b></summary>

- The city is divided into a **50 m × 50 m grid**, using a lat/lng → metres projection around a fixed origin (`app/lib/geo.ts`).
- Initial **risk** and **decay factor** come from the nearest of 16 **area profiles** (`app/lib/simulationProfiles.ts`). Each profile covers historical fire-risk index, average response time, common cause, and temperature, humidity, wind and rain.
  - Fire: hotter, higher-risk areas spread further; rain dampens spread.
  - Gas: wind disperses, humidity dampens.
- **Expand Risk** adds the ring of neighbouring cells around the current zone. Each new cell gets `risk = max(15, baseRisk × decay^distance)` and is capped at a severity-based radius.
- A home is **affected** if it lies inside an active cell and its computed risk is 12 or more.
- **Intrusion** incidents are classified as a real attack or a false alarm using baseline probabilities, then alert nodes within 70–180 m.

</details>

<details>
<summary><b>Nearest node from GPS (exact, even in dense areas)</b></summary>

`/api/get-nearest-household` searches a square box around the GPS point and grows it until the closest node found is **guaranteed** to be the true nearest, meaning it is closer than the box edge. If a box is too dense for one database page (Supabase returns at most 1,000 rows), it looks closer first, or reads the box page by page. This was verified against brute force at 30 random points, including a 1,500-node dense block.

</details>

<details>
<summary><b>Shortest road route to the right responder</b></summary>

- The responder depends on the incident type: fire and gas get a fire station plus a hospital; intrusion gets a police station.
- The 3 nearest candidates by straight line are compared by **OSRM driving distance**, and the shortest road route wins.
- Once chosen with real road data, the facility stays **pinned for that incident**, so the map doesn't flicker between stations.
- The map auto-fits **once per new incident** and never overrides the user's own zoom or pan.

</details>

<details>
<summary><b>IoT pipeline</b></summary>

- **ESP32 firmware** (`hardware/`):
  - Takes 16-sample averaged readings, 5 times per second, with exponential smoothing.
  - Uses a 90-second warm-up that learns a clean-air baseline.
  - Sets the alert level to `max(150, baseline + margin)`.
  - Exposes `/data` (JSON) and a small status web page, and optionally POSTs to the server.
- **Server** (`/api/iot/smoke`) ingests a reading, keeps the latest reading per node, and creates **one** incident per alert episode. SMS is rate-limited to once per 10 minutes. The alert stays visible until an operator resolves it.

</details>

---

## 🧰 Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | **Next.js 16** (App Router), **React 19**, **TypeScript**, Tailwind CSS 4, framer-motion |
| Maps | **Leaflet** + react-leaflet, OpenStreetMap tiles |
| Backend | Next.js Route Handlers (Node.js runtime) |
| Database & Auth | **Supabase**: PostgreSQL, email/password Auth, Row-Level Security on resident profiles |
| Routing | **OSRM** driving routes (server-side, cached, throttled) |
| Messaging | **Twilio** SMS REST API |
| IoT | **ESP32** (Arduino core), MQ-series smoke/gas sensor, WebServer + HTTPClient |
| Data | OpenStreetMap buildings (via Overpass), hospitals/fire/police GeoJSON |
| Tooling | ESLint, TypeScript strict type-checking, a custom DB health check (`npm run check:db`) |

---

## 🗄️ Data model

| Table | Purpose | Key columns |
| --- | --- | --- |
| `households` | One row per home/building node | `node_id` (uuid), `node_number` (auto), `latitude`, `longitude` |
| `incidents` | Fire, gas or intrusion events | `incident_type`, `severity` (1–3), `status` (active/resolved), `origin_node_id` |
| `burning_cells` | 50 m grid cells of an active fire/gas incident | `incident_id`, `cell_x`, `cell_y`, `risk_level`, `decay_factor` |
| `alerts` | Nodes alerted by an intrusion | `incident_id`, `node_id`, `confirmed` |
| `resident_profiles` | Links an Auth user to a home node (RLS on) | `user_id`, `node_id`, `full_name`, `emergency_contact_phone` |

Schema: [`database/schema.sql`](database/schema.sql). Idempotent upgrade and cleanup: [`database/repair.sql`](database/repair.sql).

---

## 🔌 API reference

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| GET | `/api/simulation-state` | – | Active incidents, cells, alerts, affected homes, area scores |
| POST | `/api/report-incident` | Operator | Create a fire, gas or intrusion incident (validated) |
| POST | `/api/propagate-risk` | Operator | Grow every active fire/gas zone by one ring |
| POST | `/api/resolve-incident` | Operator | Resolve `{ incidentId }` or `{ latest: true }` |
| POST | `/api/reset-incidents` | Operator | Resolve all incidents and clear cells and alerts |
| GET | `/api/get-emergency-response` | – | Nearest facilities and road routes for an incident |
| GET | `/api/get-households` | – | Node search (number, ID, prefix, bounding box) |
| GET | `/api/get-nearest-household` | – | Exact nearest node to `latitude`/`longitude` |
| GET | `/api/nearby-facilities` | – | Nearest hospitals, fire station, police, ambulance |
| GET / POST / PATCH | `/api/resident/profile` | Resident | Read, create or update the resident profile and node |
| GET | `/api/resident/incidents` | Resident | Incidents relevant to the resident's node |
| GET / POST | `/api/iot/smoke` | – (device) | Latest reading / ingest a sensor reading |
| POST | `/api/iot/settings` | Operator | Turn real-sensor alerts on or off |

Operator and resident endpoints expect `Authorization: Bearer <Supabase access token>`.

---

## 📁 Project structure

```
safe/
├── app/
│   ├── api/                  # Route handlers (see API reference)
│   ├── components/           # MapView, auth panels
│   ├── lib/                  # geo maths, simulation model, routing, facilities,
│   │                         # server Supabase client + auth guard, live-data hooks
│   ├── operations/           # Operator control desk
│   ├── resident/             # Resident sign-up, login, dashboard, profile
│   ├── iot/                  # IoT smoke monitor
│   └── page.tsx              # Landing page
├── database/
│   ├── schema.sql            # Fresh database schema
│   ├── repair.sql            # Idempotent upgrade + cleanup script
│   └── legacy/               # Older migration scripts (kept for history)
├── hardware/
│   └── esp32_safelink_iot_smoke/   # ESP32 Arduino sketch
├── public/data/              # Hospitals, fire stations, police, ambulances
├── scripts/check-db.mjs      # `npm run check:db` health check
├── docs/                     # Supabase setup guide, technical audit, screenshots
└── .env.example              # Environment variable template
```

---

## 🚀 Getting started

### Prerequisites
- **Node.js 20.9+** (tested on 22)
- A free **Supabase** project
- Optional: a **Twilio** account (SMS), an **ESP32 + MQ sensor**

### 1. Clone and install
```bash
git clone https://github.com/laaibahhussain123/safelink.git
cd safelink
npm install
```

### 2. Configure environment
```bash
cp .env.example .env.local      # Windows: copy .env.example .env.local
```
Fill in `.env.local` with your Supabase URL, anon key and service-role key (**Project Settings → API**). Twilio and ESP32 values are optional.

### 3. Set up the database
1. Supabase → **SQL Editor**: run [`database/schema.sql`](database/schema.sql), then [`database/repair.sql`](database/repair.sql).
2. Import household nodes: **Table Editor → households → Import CSV** with columns `latitude,longitude`. You can generate them from OpenStreetMap with this [Overpass](https://overpass-turbo.eu) query:
   ```
   [out:csv(::lat, ::lon; true; ",")][timeout:180];
   way["building"](around:2500,<lat>,<lon>);
   out center;
   ```
   Rename the header to `latitude,longitude` before importing.
3. **Authentication → Providers → Email**: enable it. Optionally turn off email confirmation for local demos.

More detail: [`docs/SUPABASE_SETUP.md`](docs/SUPABASE_SETUP.md).

### 4. Check and run
```bash
npm run check:db     # verifies keys, tables, columns, data, map services
npm run dev          # http://localhost:3000
```

### 5. Use it
- **Operator:** `/signup` creates an operator account, then `/operations`.
- **Resident:** `/resident/signup` (allow location).
- **IoT monitor:** `/iot`.

### Scripts
| Command | Purpose |
| --- | --- |
| `npm run dev` | Development server (`-- -H 0.0.0.0` to allow devices on your network) |
| `npm run build` / `npm start` | Production build / serve |
| `npm run lint` | ESLint |
| `npm run check:db` | Database and configuration health check |

---

## 🔧 IoT hardware setup (ESP32 + MQ smoke sensor)

**Wiring**

| MQ sensor | ESP32 |
| --- | --- |
| VCC | VIN (5 V) |
| GND | GND |
| AO | GPIO34, through a voltage divider (10 kΩ from AO, 20 kΩ to GND), because ESP32 inputs are 3.3 V max |

LED on GPIO2 and buzzer on GPIO25 are optional.

**Firmware:** open `hardware/esp32_safelink_iot_smoke/esp32_safelink_iot_smoke.ino` in the Arduino IDE (board: *ESP32 Dev Module*). Set `WIFI_NAME`, `WIFI_PASSWORD` (a **2.4 GHz** network), `SAFELINK_ENDPOINT` and `NODE_ID`, then upload.

**Connect it to SafeLink.** Pull mode is recommended:
```env
ESP32_URL=http://<ESP32 IP shown in Serial Monitor>
ESP32_NODE_ID=<node_id the sensor belongs to>
```

The sensor needs about **90 s of warm-up**. To test it, use smoke from a blown-out match or incense stick; the sensor detects smoke and gas, not heat.

---

## 🔐 Security

- **Secrets never live in the repo.** `.env.local` is git-ignored, and [`.env.example`](.env.example) documents every variable without values.
- The **service-role key is used only server-side** (`app/lib/supabaseServer.ts`). The browser only receives the public anon key.
- **Role-based access:** mutating operator APIs verify the caller's Supabase JWT and reject resident accounts. Resident APIs return data only for the caller's own profile.
- **Row-Level Security** is enabled on `resident_profiles`.
- **Input validation** on all incident and profile endpoints, with clear 4xx errors. Database errors are never passed raw to the client.
- The ESP32 sketch ships with placeholder credentials. Real Wi-Fi details stay on the device.

> ⚠️ SafeLink is a simulation and demonstration platform, **not a certified emergency system**. Always contact official emergency services (112 / 101 / 108) in a real emergency.

---

## 🧠 Engineering highlights

- **Performance:** replaced four overlapping 2-second polls with N+1 queries per incident by **one batched snapshot endpoint** with non-overlapping polling. This cut API traffic by about 80% (22 → 4 requests per 10 s) and brought actions down to about 110 ms.
- **Robustness:** reset and cleanup logic works across schema versions. A health-check script and an idempotent repair migration make any database state recoverable.
- **Correctness:**
  - An exact nearest-neighbour search that respects Supabase's 1,000-row page limit.
  - UUID prefix search implemented as a range query, because ILIKE on UUID columns fails in PostgreSQL.
- **UX under unreliable networks:**
  - Server-side route caching with rate-limit backoff.
  - Honest "approximate" labelling of fallback routes and GPS readings.
  - An IoT pull mode that works on hotspots that block inbound connections.
- **Hardware signal processing:** warm-up, baseline calibration and smoothing turn a noisy analogue sensor into reliable alerts.
- **Testing:** end-to-end browser tests (Playwright) covering operator, resident, GPS and IoT flows were run against a local PostgreSQL reproduction during development. See [`docs/TECHNICAL_AUDIT.md`](docs/TECHNICAL_AUDIT.md).

---

## 🗺️ Limitations & roadmap

- [ ] Commit the automated test suite (Vitest for APIs, Playwright for flows) with CI
- [ ] Real-time updates with Supabase Realtime instead of polling
- [ ] Self-hosted OSRM for guaranteed routing availability
- [ ] Multiple sensors per node, and sensor health history
- [ ] Deploy (Vercel + Supabase) with a public demo account
- Known limits:
  - Area profiles cover 16 Hyderabad zones.
  - Spread is a grid model, not a physical fire/gas simulation.
  - The IoT reading cache is in memory and file-based, so it is not suited to serverless hosting.

---

## 📚 Data sources & credits

- Map tiles and building footprints: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL)
- Routing: [OSRM](https://project-osrm.org/)
- Hospitals, fire stations and police stations: OpenStreetMap extracts
- Area risk profiles: compiled Hyderabad fire-incident, response-time and weather statistics

---

<div align="center">

**Built by [Jaisika Pradhan , Laaibah Muzaffar Hussain , Azra Jabeen ](https://github.com/laaibahhussain123)** · [LinkedIn](https://www.linkedin.com/in/laaibah-muzaffar-hussain-272494324) · laaibahhussain34@gmail.com

If you found this interesting, feel free to ⭐ the repo.

</div>
