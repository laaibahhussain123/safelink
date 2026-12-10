-- =====================================================================
-- SafeLink: switch households to ALL Hyderabad buildings (OpenStreetMap)
-- Run ONCE in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run.
-- Then on your laptop:  npm run import:hyd
-- =====================================================================

-- ---------- STEP 1: WIPE (deletes ALL SafeLink data) -----------------
-- Removes every household, incident, alert, risk cell and resident profile.
-- Login accounts (auth.users) are kept; residents re-pick their home after login.
-- Only run this the first time. Delete or comment these lines afterwards.
truncate table
  public.burning_cells,
  public.alerts,
  public.incidents,
  public.resident_profiles,
  public.households
restart identity cascade;

-- ---------- STEP 2: one row per OSM building, never duplicated --------
alter table public.households add column if not exists osm_id text;
create unique index if not exists households_osm_id_key on public.households(osm_id);

-- Bigger imports: give the API a little more time per request.
alter role authenticator set statement_timeout = '60s';
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
