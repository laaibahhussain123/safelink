alter table public.households
  add column if not exists node_number integer;

with numbered_households as (
  select
    node_id,
    row_number() over (
      order by created_at asc, node_id asc
    )::integer as next_node_number
  from public.households
)
update public.households as households
set node_number = numbered_households.next_node_number
from numbered_households
where households.node_id = numbered_households.node_id;

alter table public.households
  alter column node_number set not null;

create unique index if not exists households_node_number_key
  on public.households(node_number);

create index if not exists households_node_number_idx
  on public.households(node_number);

create or replace function public.assign_household_node_number()
returns trigger
language plpgsql
as $$
begin
  if new.node_number is null then
    select coalesce(max(node_number), 0) + 1
    into new.node_number
    from public.households;
  end if;

  return new;
end;
$$;

drop trigger if exists set_household_node_number on public.households;

create trigger set_household_node_number
before insert on public.households
for each row
execute function public.assign_household_node_number();
