-- AR Menu — named tables per restaurant (each gets its own QR code). Safe to re-run.
create table if not exists public.restaurant_tables (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  label         text not null check (length(trim(label)) between 1 and 20),
  position      int not null default 0,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, label)
);
create index if not exists restaurant_tables_idx on public.restaurant_tables(restaurant_id, position);
alter table public.restaurant_tables enable row level security;
drop policy if exists tables_read on public.restaurant_tables;
create policy tables_read on public.restaurant_tables for select using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists tables_write on public.restaurant_tables;
create policy tables_write on public.restaurant_tables for all
  using (public.owns_restaurant(restaurant_id) or public.is_super_admin())
  with check (public.owns_restaurant(restaurant_id) or public.is_super_admin());

-- existing restaurants: create tables 1..N from the old "number of tables" setting
insert into public.restaurant_tables (restaurant_id, label, position)
select r.id, g::text, g from public.restaurants r cross join lateral generate_series(1, greatest(r.tables_count, 1)) g
where not exists (select 1 from public.restaurant_tables t where t.restaurant_id = r.id);

notify pgrst, 'reload schema';
select r.name, count(t.*) as tables from public.restaurants r left join public.restaurant_tables t on t.restaurant_id = r.id group by r.name;
