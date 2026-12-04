-- AR Menu — batch 1: dish options, specials, opening hours, sold out, pairings, waiter / bill requests. Safe to re-run.

alter table public.restaurants add column if not exists timezone text not null default 'Africa/Casablanca';

alter table public.items add column if not exists options jsonb not null default '[]'::jsonb;   -- [{name:{fr,en,ar}, required, multi, choices:[{name:{...}, price}]}]
alter table public.items add column if not exists is_special boolean not null default false;   -- "Plat du jour"
alter table public.items add column if not exists is_chef boolean not null default false;      -- "Choix du chef"
alter table public.items add column if not exists sold_out boolean not null default false;
alter table public.items add column if not exists available_from time;                         -- e.g. 07:00 (breakfast)
alter table public.items add column if not exists available_to time;                           -- e.g. 12:00
alter table public.items add column if not exists pairs_with uuid[] not null default '{}';     -- "Goes well with"

-- is a dish orderable right now?
create or replace function public.item_open(it public.items, tz text) returns boolean language sql stable as $$
  select it.available and not it.sold_out and (
    it.available_from is null or it.available_to is null
    or (it.available_from <= it.available_to and (now() at time zone tz)::time between it.available_from and it.available_to)
    or (it.available_from > it.available_to and ((now() at time zone tz)::time >= it.available_from or (now() at time zone tz)::time <= it.available_to)));
$$;

-- orders: prices and options are always computed here, never trusted from the browser
create or replace function public.place_order(p_slug text, p_table text, p_items jsonb, p_note text default null, p_lang text default null)
returns json language plpgsql security definer set search_path = public as $$
declare r record; line jsonb; it public.items; qty int; lines jsonb := '[]'::jsonb; tot numeric := 0; num int; oid uuid; nm text; recent int;
        opt jsonb; grp jsonb; ch jsonb; gi int; ci int; unit numeric; picked text[]; counts int[]; L text;
begin
  select * into r from public.restaurants where slug = p_slug and active;
  if r.id is null then raise exception 'Restaurant not found'; end if;
  if not r.ordering_enabled then raise exception 'Ordering is not available for this restaurant'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Your order is empty'; end if;
  if jsonb_array_length(p_items) > 40 then raise exception 'Too many lines in one order'; end if;
  select count(*) into recent from public.orders where restaurant_id = r.id and coalesce(table_label,'') = coalesce(left(p_table,20),'') and created_at > now() - interval '1 minute';
  if recent >= 3 then raise exception 'Please wait a moment before sending another order'; end if;
  L := coalesce(p_lang, r.default_lang);
  for line in select * from jsonb_array_elements(p_items) loop
    qty := greatest(1, least(20, coalesce((line->>'qty')::int, 1)));
    select * into it from public.items where id = (line->>'item_id')::uuid and restaurant_id = r.id;
    if it.id is null or not public.item_open(it, r.timezone) then raise exception 'A dish in your order is not available right now'; end if;
    nm := coalesce(it.name->>L, it.name->>r.default_lang, it.name->>'fr', it.name->>'en', it.name->>'ar', '');
    unit := it.price; picked := '{}';
    counts := array_fill(0, array[greatest(jsonb_array_length(it.options), 1)]);
    for opt in select * from jsonb_array_elements(coalesce(line->'opts', '[]'::jsonb)) loop
      gi := (opt->>0)::int; ci := (opt->>1)::int;
      grp := it.options->gi; ch := grp->'choices'->ci;
      if grp is null or ch is null then raise exception 'An option in your order is no longer available'; end if;
      counts[gi + 1] := counts[gi + 1] + 1;
      if not coalesce((grp->>'multi')::boolean, false) and counts[gi + 1] > 1 then raise exception 'Choose only one option for %', coalesce(grp->'name'->>L, grp->'name'->>'fr', ''); end if;
      unit := unit + coalesce((ch->>'price')::numeric, 0);
      picked := picked || coalesce(ch->'name'->>L, ch->'name'->>r.default_lang, ch->'name'->>'fr', ch->'name'->>'en', '');
    end loop;
    for gi in 0 .. jsonb_array_length(it.options) - 1 loop
      if coalesce((it.options->gi->>'required')::boolean, false) and counts[gi + 1] = 0 then
        raise exception 'Please choose: %', coalesce(it.options->gi->'name'->>L, it.options->gi->'name'->>'fr', '');
      end if;
    end loop;
    lines := lines || jsonb_build_object('item_id', it.id, 'name', nm, 'options', to_jsonb(picked), 'price', unit, 'qty', qty, 'note', left(coalesce(line->>'note',''), 140));
    tot := tot + unit * qty;
  end loop;
  perform pg_advisory_xact_lock(hashtext(r.id::text));
  select coalesce(max(number), 0) + 1 into num from public.orders where restaurant_id = r.id;
  insert into public.orders(restaurant_id, number, table_label, items, total, currency, note, lang)
  values (r.id, num, nullif(left(coalesce(p_table,''), 20), ''), lines, tot, r.currency, nullif(left(coalesce(p_note,''), 300), ''), p_lang)
  returning id into oid;
  return json_build_object('id', oid, 'number', num, 'total', tot, 'currency', r.currency);
end $$;
grant execute on function public.place_order(text, text, jsonb, text, text) to anon, authenticated;

-- "Call the waiter" / "Ask for the bill"
create table if not exists public.service_requests (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  table_label   text,
  kind          text not null check (kind in ('waiter','bill')),
  status        text not null default 'open' check (status in ('open','done')),
  created_at    timestamptz not null default now(),
  done_at       timestamptz
);
create index if not exists service_requests_idx on public.service_requests(restaurant_id, created_at desc);
alter table public.service_requests enable row level security;
drop policy if exists sr_read on public.service_requests;
create policy sr_read on public.service_requests for select using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists sr_update on public.service_requests;
create policy sr_update on public.service_requests for update using (public.owns_restaurant(restaurant_id) or public.is_super_admin());

create or replace function public.request_service(p_slug text, p_table text, p_kind text) returns json
language plpgsql security definer set search_path = public as $$
declare r record; sid uuid; open_id uuid;
begin
  select * into r from public.restaurants where slug = p_slug and active;
  if r.id is null then raise exception 'Restaurant not found'; end if;
  if not r.ordering_enabled then raise exception 'Not available for this restaurant'; end if;
  if p_kind not in ('waiter','bill') then raise exception 'Unknown request'; end if;
  select id into open_id from public.service_requests
   where restaurant_id = r.id and coalesce(table_label,'') = coalesce(left(p_table,20),'') and kind = p_kind and status = 'open' and created_at > now() - interval '15 minutes' limit 1;
  if open_id is not null then return json_build_object('id', open_id, 'already', true); end if;
  insert into public.service_requests(restaurant_id, table_label, kind) values (r.id, nullif(left(coalesce(p_table,''),20),''), p_kind) returning id into sid;
  return json_build_object('id', sid, 'already', false);
end $$;
grant execute on function public.request_service(text, text, text) to anon, authenticated;

notify pgrst, 'reload schema';
select 'batch 1 ready' as status;
