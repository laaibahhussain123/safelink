create extension if not exists "pgcrypto";

create table if not exists public.households (
  node_id uuid primary key default gen_random_uuid(),
  node_number integer unique,
  osm_id text unique,
  latitude double precision not null,
  longitude double precision not null,
  created_at timestamptz not null default now()
);

create table if not exists public.incidents (
  incident_id uuid primary key default gen_random_uuid(),
  origin_node_id uuid not null references public.households(node_id) on delete cascade,
  title text not null,
  description text,
  incident_type text not null check (incident_type in ('fire', 'gas', 'intrusion', 'water')),
  severity integer not null default 1 check (severity between 1 and 3),
  status text not null default 'active' check (status in ('active', 'resolved')),
  started_at timestamptz not null default now(),
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.alerts (
  alert_id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references public.incidents(incident_id) on delete cascade,
  node_id uuid not null references public.households(node_id) on delete cascade,
  confirmed boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.burning_cells (
  burning_cell_id uuid primary key default gen_random_uuid(),
  incident_id uuid not null references public.incidents(incident_id) on delete cascade,
  cell_x integer not null,
  cell_y integer not null,
  risk_level double precision not null default 40,
  decay_factor double precision not null default 0.6,
  created_at timestamptz not null default now()
);

create table if not exists public.resident_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  node_id uuid not null references public.households(node_id) on delete cascade,
  area text,
  full_name text,
  phone_number text,
  emergency_contact_name text,
  emergency_contact_phone text,
  notified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists households_location_idx
  on public.households(latitude, longitude);

create index if not exists households_node_number_idx
  on public.households(node_number);

create index if not exists incidents_status_created_idx
  on public.incidents(status, created_at desc);

create index if not exists alerts_incident_idx
  on public.alerts(incident_id);

create index if not exists alerts_node_idx
  on public.alerts(node_id);

create index if not exists burning_cells_incident_idx
  on public.burning_cells(incident_id);

create index if not exists burning_cells_grid_idx
  on public.burning_cells(cell_x, cell_y);

create index if not exists resident_profiles_node_idx
  on public.resident_profiles(node_id);

alter table public.resident_profiles enable row level security;

drop policy if exists "Residents can read own profile" on public.resident_profiles;
create policy "Residents can read own profile"
  on public.resident_profiles
  for select
  using (auth.uid() = user_id);

drop policy if exists "Residents can insert own profile" on public.resident_profiles;
create policy "Residents can insert own profile"
  on public.resident_profiles
  for insert
  with check (auth.uid() = user_id);

drop policy if exists "Residents can update own profile" on public.resident_profiles;
create policy "Residents can update own profile"
  on public.resident_profiles
  for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
