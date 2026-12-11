-- Run once in Supabase (SQL Editor): lets the kit raise "water" (leak / flooding) incidents.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'public.incidents'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%incident_type%'
  loop
    execute format('alter table public.incidents drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.incidents
  add constraint incidents_incident_type_check
  check (incident_type in ('fire', 'gas', 'intrusion', 'water'));
