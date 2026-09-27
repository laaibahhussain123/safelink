-- =====================================================================
-- SafeLink – database repair / upgrade script (safe to run many times)
-- =====================================================================
-- Run in Supabase: Dashboard → SQL Editor → New query → paste → Run.
--
-- What it does:
--   1. Creates any missing SafeLink table.
--   2. Adds any missing column the current app code needs (older databases).
--   3. Adds node numbering + helpful indexes.
--   4. Cleans up leftover simulation data (stuck "active" incidents,
--      risk cells and alerts from old runs).
--
-- What it NEVER touches: your household nodes, resident accounts or
-- resident profiles. Incidents are only marked "resolved", never deleted.
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------- 1. Tables ------------------------------------------------
create table if not exists public.households (
  node_id uuid primary key default gen_random_uuid(),
  latitude double precision not null,
  longitude double precision not null,
  created_at timestamptz not null default now()
);

create table if not exists public.incidents (
  incident_id uuid primary key default gen_random_uuid(),
  origin_node_id uuid not null references public.households(node_id) on delete cascade,
  title text not null default 'Incident',
  incident_type text not null,
  severity integer not null default 1,
  status text not null default 'active',
  created_at timestamptz not null default now()
);

create table if not exists public.alerts (
  alert_id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references public.incidents(incident_id) on delete cascade,
  node_id uuid not null references public.households(node_id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.burning_cells (
  burning_cell_id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references public.incidents(incident_id) on delete cascade,
  cell_x integer not null,
  cell_y integer not null,
  created_at timestamptz not null default now()
);

create table if not exists public.resident_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  node_id uuid not null references public.households(node_id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ---------- 2. Missing columns --------------------------------------
alter table public.households        alter column node_id set default gen_random_uuid();
alter table public.households        add column if not exists node_number integer;
alter table public.households        add column if not exists created_at timestamptz not null default now();

alter table public.incidents         add column if not exists description text;
alter table public.incidents         add column if not exists started_at timestamptz not null default now();
alter table public.incidents         add column if not exists resolved_at timestamptz;
alter table public.incidents         add column if not exists created_at timestamptz not null default now();

alter table public.alerts            add column if not exists confirmed boolean not null default false;

alter table public.burning_cells     add column if not exists risk_level double precision not null default 40;
alter table public.burning_cells     add column if not exists decay_factor double precision not null default 0.6;

alter table public.resident_profiles add column if not exists area text;
alter table public.resident_profiles add column if not exists full_name text;
alter table public.resident_profiles add column if not exists phone_number text;
alter table public.resident_profiles add column if not exists emergency_contact_name text;
alter table public.resident_profiles add column if not exists emergency_contact_phone text;
alter table public.resident_profiles add column if not exists notified_at timestamptz;
alter table public.resident_profiles add column if not exists updated_at timestamptz not null default now();

-- ---------- 3. Node numbers + indexes ---------------------------------
with numbered as (
  select node_id,
         row_number() over (order by created_at asc, node_id asc)::integer
           + coalesce((select max(node_number) from public.households), 0) as n
  from public.households
  where node_number is null
)
update public.households h
set node_number = numbered.n
from numbered
where h.node_id = numbered.node_id;

create or replace function public.assign_household_node_number()
returns trigger language plpgsql as $$
begin
  if new.node_number is null then
    select coalesce(max(node_number), 0) + 1 into new.node_number from public.households;
  end if;
  return new;
end;
$$;

drop trigger if exists set_household_node_number on public.households;
create trigger set_household_node_number
before insert on public.households
for each row execute function public.assign_household_node_number();

create index if not exists households_location_idx      on public.households(latitude, longitude);
create index if not exists households_node_number_idx   on public.households(node_number);
create index if not exists incidents_status_created_idx on public.incidents(status, created_at desc);
create index if not exists incidents_status_started_idx on public.incidents(status, started_at desc);
create index if not exists alerts_incident_idx          on public.alerts(incident_id);
create index if not exists alerts_node_idx              on public.alerts(node_id);
create index if not exists burning_cells_incident_idx   on public.burning_cells(incident_id);
create index if not exists burning_cells_grid_idx       on public.burning_cells(cell_x, cell_y);
create index if not exists resident_profiles_node_idx   on public.resident_profiles(node_id);

-- Resident profiles: row-level security (the app's server uses the service-role key).
alter table public.resident_profiles enable row level security;
drop policy if exists "Residents can read own profile" on public.resident_profiles;
create policy "Residents can read own profile" on public.resident_profiles
  for select using (auth.uid() = user_id);
drop policy if exists "Residents can insert own profile" on public.resident_profiles;
create policy "Residents can insert own profile" on public.resident_profiles
  for insert with check (auth.uid() = user_id);
drop policy if exists "Residents can update own profile" on public.resident_profiles;
create policy "Residents can update own profile" on public.resident_profiles
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ---------- 4. Clean leftover simulation data -------------------------
update public.incidents
set status = 'resolved', resolved_at = coalesce(resolved_at, now())
where status = 'active';

delete from public.burning_cells;
delete from public.alerts;

-- Refresh PostgREST's schema cache so the API sees new columns immediately.
notify pgrst, 'reload schema';

-- ---------- Summary ----------------------------------------------------
select
  (select count(*) from public.households)                           as households,
  (select count(*) from public.households where node_number is null) as households_without_number,
  (select count(*) from public.incidents where status = 'active')    as active_incidents,
  (select count(*) from public.burning_cells)                        as risk_cells,
  (select count(*) from public.alerts)                               as alerts,
  (select count(*) from public.resident_profiles)                    as resident_profiles;
