-- AR Menu — menu scans (one row per QR scan / menu open). Safe to re-run.
create table if not exists public.menu_visits (
  id            bigint generated always as identity primary key,
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  table_label   text,
  lang          text,
  created_at    timestamptz not null default now()
);
create index if not exists menu_visits_rest_idx on public.menu_visits(restaurant_id, created_at desc);
alter table public.menu_visits enable row level security;
drop policy if exists visits_read on public.menu_visits;
create policy visits_read on public.menu_visits for select using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists visits_admin on public.menu_visits;
create policy visits_admin on public.menu_visits for all using (public.is_super_admin()) with check (public.is_super_admin());

create or replace function public.log_visit(p_slug text, p_table text default null, p_lang text default null) returns void
language plpgsql security definer set search_path = public as $$
declare rid uuid;
begin
  select id into rid from public.restaurants where slug = p_slug and active;
  if rid is null then return; end if;
  insert into public.menu_visits(restaurant_id, table_label, lang) values (rid, nullif(left(coalesce(p_table,''), 20), ''), left(p_lang, 5));
end $$;
grant execute on function public.log_visit(text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';
select 'visits ready' as status;
