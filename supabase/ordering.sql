-- AR Menu — table ordering (run after schema.sql; safe to re-run)

alter table public.restaurants add column if not exists ordering_enabled boolean not null default false;   -- only a super admin can switch this on
alter table public.restaurants add column if not exists order_mode text not null default 'dashboard' check (order_mode in ('dashboard','pos'));
alter table public.restaurants add column if not exists pos_provider text;            -- requested POS (clover, square, lightspeed, other…)
alter table public.restaurants add column if not exists pos_note text;
alter table public.restaurants add column if not exists pos_requested_at timestamptz;

-- owners may not switch ordering on themselves
create or replace function public.guard_restaurant_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_super_admin() then
    new.owner_id := old.owner_id; new.owner_email := old.owner_email; new.ordering_enabled := old.ordering_enabled;
  end if;
  return new;
end $$;

create or replace function public.guard_restaurant_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare lim int; cnt int;
begin
  if auth.uid() is null or public.is_super_admin() then return new; end if;
  new.owner_id := auth.uid(); new.owner_email := null; new.ordering_enabled := false;
  select coalesce(pl.max_restaurants, 1) into lim from public.profiles p left join public.plans pl on pl.id = p.plan_id where p.id = auth.uid();
  select count(*) into cnt from public.restaurants where owner_id = auth.uid();
  if cnt >= coalesce(lim,1) then raise exception 'Your plan allows % restaurant(s). Upgrade to add more.', coalesce(lim,1); end if;
  return new;
end $$;

create table if not exists public.orders (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  number        int not null,                         -- per-restaurant ticket number
  table_label   text,
  items         jsonb not null,                       -- [{item_id, name, price, qty, note}]
  total         numeric(10,2) not null,
  currency      text not null default 'MAD',
  note          text,
  lang          text,
  status        text not null default 'new' check (status in ('new','preparing','ready','served','cancelled')),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists orders_restaurant_idx on public.orders(restaurant_id, created_at desc);
alter table public.orders replica identity full;

alter table public.orders enable row level security;
drop policy if exists orders_read on public.orders;
create policy orders_read on public.orders for select using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists orders_update on public.orders;
create policy orders_update on public.orders for update using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists orders_delete on public.orders;
create policy orders_delete on public.orders for delete using (public.is_super_admin());
-- no insert policy: guests can only order through place_order(), which checks everything

create or replace function public.touch_order() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists touch_order on public.orders;
create trigger touch_order before update on public.orders for each row execute function public.touch_order();

-- Guests place orders here. Prices come from the database, never from the browser.
create or replace function public.place_order(p_slug text, p_table text, p_items jsonb, p_note text default null, p_lang text default null)
returns json language plpgsql security definer set search_path = public as $$
declare r record; line jsonb; it record; qty int; lines jsonb := '[]'::jsonb; tot numeric := 0; num int; oid uuid; nm text; recent int;
begin
  select * into r from public.restaurants where slug = p_slug and active;
  if r.id is null then raise exception 'Restaurant not found'; end if;
  if not r.ordering_enabled then raise exception 'Ordering is not available for this restaurant'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Your order is empty'; end if;
  if jsonb_array_length(p_items) > 40 then raise exception 'Too many lines in one order'; end if;
  select count(*) into recent from public.orders where restaurant_id = r.id and coalesce(table_label,'') = coalesce(left(p_table,20),'') and created_at > now() - interval '1 minute';
  if recent >= 3 then raise exception 'Please wait a moment before sending another order'; end if;
  for line in select * from jsonb_array_elements(p_items) loop
    qty := greatest(1, least(20, coalesce((line->>'qty')::int, 1)));
    select * into it from public.items where id = (line->>'item_id')::uuid and restaurant_id = r.id and available;
    if it.id is null then raise exception 'A dish in your order is no longer available'; end if;
    nm := coalesce(it.name->>coalesce(p_lang, r.default_lang), it.name->>r.default_lang, it.name->>'fr', it.name->>'en', it.name->>'ar', '');
    lines := lines || jsonb_build_object('item_id', it.id, 'name', nm, 'price', it.price, 'qty', qty, 'note', left(coalesce(line->>'note',''), 140));
    tot := tot + it.price * qty;
  end loop;
  perform pg_advisory_xact_lock(hashtext(r.id::text));
  select coalesce(max(number), 0) + 1 into num from public.orders where restaurant_id = r.id;
  insert into public.orders(restaurant_id, number, table_label, items, total, currency, note, lang)
  values (r.id, num, nullif(left(coalesce(p_table,''), 20), ''), lines, tot, r.currency, nullif(left(coalesce(p_note,''), 300), ''), p_lang)
  returning id into oid;
  return json_build_object('id', oid, 'number', num, 'total', tot, 'currency', r.currency);
end $$;
grant execute on function public.place_order(text, text, jsonb, text, text) to anon, authenticated;

-- Guests follow their own order by its id (unguessable)
create or replace function public.order_status(p_id uuid) returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('number', number, 'status', status, 'total', total, 'currency', currency) from public.orders where id = p_id;
$$;
grant execute on function public.order_status(uuid) to anon, authenticated;

-- Live updates in the dashboard
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'orders') then
    alter publication supabase_realtime add table public.orders;
  end if;
end $$;

notify pgrst, 'reload schema';
