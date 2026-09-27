# SafeLink Supabase Setup

This project already reads Supabase keys from `.env.local`. You do not need to change the API route code to swap projects.

## 1. Create The Supabase Project

1. Go to `https://supabase.com/dashboard`.
2. Click `New project`.
3. Choose your organization.
4. Enter a project name, for example `safelink-ai`.
5. Set a database password and save it somewhere private.
6. Pick the nearest region.
7. Click `Create new project` and wait until the project is ready.

## 2. Create The Tables

1. Open the new Supabase project.
2. Go to `SQL Editor`.
3. Click `New query`.
4. Paste everything from `database/schema.sql`.
5. Click `Run`.

The app needs these tables:

| Table | Used for |
| --- | --- |
| `households` | Stores every tower/node location shown on the map. |
| `incidents` | Stores active and resolved fire, gas, and intrusion incidents. |
| `alerts` | Stores intrusion alert propagation for nearby nodes. |
| `burning_cells` | Stores the grid cells used for fire/gas risk spread. |

## 3. Add Household Data

The zip includes `safelink_households.csv` with 120 household rows.

1. In Supabase, go to `Table Editor`.
2. Open the `households` table.
3. Click `Insert` or `Import data from CSV`.
4. Upload `safelink_households.csv` from the project root.
5. Map columns like this:

| CSV column | Supabase column |
| --- | --- |
| `node_id` | `node_id` |
| `latitude` | `latitude` |
| `longitude` | `longitude` |

Leave `created_at` empty; Supabase will fill it automatically.

## 4. Replace The Keys

Open:

```text
.env.local
```

Replace the two values only:

```env
NEXT_PUBLIC_SUPABASE_URL=your_project_url_here
NEXT_PUBLIC_SUPABASE_ANON_KEY=your_anon_public_key_here
SUPABASE_SERVICE_ROLE_KEY=your_service_role_key_here
```

Where to find them:

1. In Supabase, open `Project Settings`.
2. Go to `API`.
3. Copy `Project URL` into `NEXT_PUBLIC_SUPABASE_URL`.
4. Copy the `anon public` key into `NEXT_PUBLIC_SUPABASE_ANON_KEY`.
5. Copy the `service_role` key into `SUPABASE_SERVICE_ROLE_KEY`.

Important: keep `SUPABASE_SERVICE_ROLE_KEY` only in `.env.local` and server routes. Do not put it in client components. This code is currently safe because the service role key is used inside `app/api/.../route.ts` files only.

The login and signup pages use `NEXT_PUBLIC_SUPABASE_ANON_KEY`, which is safe to expose to browser code. Do not use the service role key for login/signup pages.

## 5. Enable Login And Signup

1. In Supabase, go to `Authentication`.
2. Open `Providers`.
3. Make sure `Email` is enabled.
4. If you want users to log in immediately after signup, turn off email confirmation in the email provider settings. If confirmation stays on, users must confirm their email first.

## 6. Restart The App

After changing `.env.local`, stop the dev server and run:

```bash
npm run dev
```

Next.js only reloads environment variables cleanly after a restart.

## 7. Quick Test

1. Open the app.
2. Select a tower.
3. Trigger a `Fire` incident.
4. The selected area should show risk cells on the map.
5. Click `Expand Risk` to spread the cells.
6. Click `Resolve Latest` or `Reset All` to clear the simulation.

If the app shows no towers, check that `households` has rows and that `.env.local` points to the same Supabase project where you ran the SQL.
