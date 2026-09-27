create table if not exists public.resident_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  node_id uuid not null references public.households(node_id) on delete cascade,
  area text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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
