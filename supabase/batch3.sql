-- AR Menu — batch 3: group ordering (one shared cart per table) and WhatsApp alerts. Safe to re-run.

-- ══ Group ordering ══
create table if not exists public.table_carts (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  table_label   text not null,
  lines         jsonb not null default '[]'::jsonb,   -- [{d: device, who, item_id, qty, opts, note}]
  order_id      uuid references public.orders(id) on delete set null,
  order_at      timestamptz,
  order_by      text,
  updated_at    timestamptz not null default now(),
  primary key (restaurant_id, table_label)
);
alter table public.table_carts enable row level security;   -- no policies: only the functions below touch it

create or replace function public.group_state(c public.table_carts) returns json language sql stable security definer set search_path = public as $$
  select json_build_object('lines', c.lines, 'updated_at', c.updated_at,
    'order', (select json_build_object('id', o.id, 'number', o.number, 'total', o.total, 'currency', o.currency, 'status', o.status, 'at', c.order_at, 'by', c.order_by)
              from public.orders o where o.id = c.order_id));
$$;

-- read the table's cart, and optionally replace this phone's lines in it
create or replace function public.group_sync(p_slug text, p_table text, p_device text, p_who text default null, p_lines jsonb default null) returns json
language plpgsql security definer set search_path = public as $$
declare r record; c public.table_carts; tbl text := left(trim(coalesce(p_table,'')), 20); dev text := left(coalesce(p_device,''), 40); l jsonb; mine jsonb := '[]'::jsonb;
begin
  select * into r from public.restaurants where slug = p_slug and active;
  if r.id is null or not r.ordering_enabled then raise exception 'Ordering is not available for this restaurant'; end if;
  if tbl = '' or dev = '' then raise exception 'Table missing'; end if;
  insert into public.table_carts(restaurant_id, table_label) values (r.id, tbl) on conflict do nothing;
  select * into c from public.table_carts where restaurant_id = r.id and table_label = tbl for update;
  if c.updated_at < now() - interval '4 hours' then
    c.lines := '[]'; c.order_id := null; c.order_at := null; c.order_by := null;
  end if;
  if p_lines is not null then
    if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) > 30 then raise exception 'Too many lines'; end if;
    for l in select * from jsonb_array_elements(p_lines) loop
      if not exists(select 1 from public.items where id = (l->>'item_id')::uuid and restaurant_id = r.id) then continue; end if;
      mine := mine || jsonb_build_object('d', dev, 'who', left(coalesce(nullif(trim(p_who),''), '?'), 30), 'item_id', l->>'item_id',
        'qty', greatest(1, least(20, coalesce((l->>'qty')::int, 1))), 'opts', coalesce(l->'opts', '[]'::jsonb), 'note', left(coalesce(l->>'note',''), 140));
    end loop;
    select coalesce(jsonb_agg(x), '[]'::jsonb) into c.lines from jsonb_array_elements(c.lines) x where x->>'d' <> dev;
    c.lines := c.lines || mine;
    if jsonb_array_length(c.lines) > 60 then raise exception 'This table''s order is full'; end if;
    c.updated_at := now();
  end if;
  update public.table_carts set lines = c.lines, order_id = c.order_id, order_at = c.order_at, order_by = c.order_by, updated_at = c.updated_at
   where restaurant_id = r.id and table_label = tbl;
  return public.group_state(c);
end $$;

-- send everything in the table's cart as one order
create or replace function public.group_send(p_slug text, p_table text, p_device text, p_who text default null, p_note text default null, p_lang text default null) returns json
language plpgsql security definer set search_path = public as $$
declare r record; c public.table_carts; tbl text := left(trim(coalesce(p_table,'')), 20); items jsonb; res json;
begin
  select * into r from public.restaurants where slug = p_slug and active;
  if r.id is null then raise exception 'Restaurant not found'; end if;
  select * into c from public.table_carts where restaurant_id = r.id and table_label = tbl for update;
  if c.restaurant_id is null or jsonb_array_length(c.lines) = 0 then raise exception 'Your order is empty'; end if;
  select jsonb_agg(jsonb_build_object('item_id', x->>'item_id', 'qty', x->'qty', 'opts', x->'opts',
           'note', trim(both ' ·' from concat_ws(' · ', nullif(x->>'who','?'), nullif(x->>'note',''))))) into items
    from jsonb_array_elements(c.lines) x;
  res := public.place_order(p_slug, tbl, items, p_note, p_lang);
  update public.table_carts set lines = '[]', order_id = (res->>'id')::uuid, order_at = now(), order_by = left(nullif(trim(p_who),''), 30), updated_at = now()
   where restaurant_id = r.id and table_label = tbl;
  return res;
end $$;
grant execute on function public.group_sync(text, text, text, text, jsonb) to anon, authenticated;
grant execute on function public.group_send(text, text, text, text, text, text) to anon, authenticated;
revoke execute on function public.group_state(public.table_carts) from anon, authenticated, public;

-- ══ WhatsApp alerts (Meta WhatsApp Cloud API) ══
create extension if not exists pg_net;

alter table public.restaurants add column if not exists whatsapp_numbers text[] not null default '{}';
alter table public.restaurants add column if not exists whatsapp_alerts boolean not null default false;

create table if not exists public.wa_config (
  id          int primary key default 1 check (id = 1),
  phone_id    text,
  tpl_order   text default 'new_order',
  tpl_service text default 'table_request',
  tpl_lang    text default 'fr',
  enabled     boolean not null default false,
  updated_at  timestamptz not null default now()
);
insert into public.wa_config(id) values (1) on conflict do nothing;
alter table public.wa_config enable row level security;
drop policy if exists wa_admin on public.wa_config;
create policy wa_admin on public.wa_config for select using (public.is_super_admin());

-- the access token lives in Supabase Vault (encrypted); nothing ever returns it
create or replace function public.wa_send(p_to text, p_tpl text, p_params text[]) returns bigint
language plpgsql security definer set search_path = public as $$
declare cfg public.wa_config; tok text; num text := regexp_replace(coalesce(p_to,''), '\D', '', 'g'); params jsonb; msg jsonb;
begin
  select * into cfg from public.wa_config where id = 1;
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'whatsapp_token' limit 1;
  if cfg.phone_id is null or tok is null or num = '' or p_tpl is null then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('type', 'text', 'text', left(regexp_replace(coalesce(p, '-'), '\s+', ' ', 'g'), 900))), '[]'::jsonb)
    into params from unnest(p_params) p;
  msg := jsonb_build_object('messaging_product', 'whatsapp', 'to', num, 'type', 'template',
    'template', jsonb_build_object('name', p_tpl, 'language', jsonb_build_object('code', cfg.tpl_lang),
      'components', jsonb_build_array(jsonb_build_object('type', 'body', 'parameters', params))));
  return net.http_post(
    url := 'https://graph.facebook.com/v21.0/' || cfg.phone_id || '/messages',
    body := msg,
    headers := jsonb_build_object('Authorization', 'Bearer ' || tok, 'Content-Type', 'application/json'));
end $$;
revoke execute on function public.wa_send(text, text, text[]) from anon, authenticated, public;

-- new order → "New order #{{1}} · {{2}} · Table {{3}} · {{4}} · Total {{5}}"
create or replace function public.wa_on_order() returns trigger language plpgsql security definer set search_path = public as $$
declare r record; cfg public.wa_config; n text; summary text;
begin
  select * into cfg from public.wa_config where id = 1;
  select * into r from public.restaurants where id = new.restaurant_id;
  if not cfg.enabled or not r.whatsapp_alerts or coalesce(array_length(r.whatsapp_numbers, 1), 0) = 0 then return new; end if;
  select string_agg((l->>'qty') || '× ' || (l->>'name'), ', ') into summary from jsonb_array_elements(new.items) l;
  foreach n in array r.whatsapp_numbers loop
    perform public.wa_send(n, cfg.tpl_order, array[new.number::text, r.name, coalesce(new.table_label, '-'), coalesce(summary, '-'), trim(to_char(new.total, 'FM999999990.##')) || ' ' || new.currency]);
  end loop;
  return new;
exception when others then return new;   -- an alert problem must never block an order
end $$;
drop trigger if exists wa_on_order on public.orders;
create trigger wa_on_order after insert on public.orders for each row execute function public.wa_on_order();

-- waiter / bill → "{{1}} · Table {{2}} · {{3}}"
create or replace function public.wa_on_request() returns trigger language plpgsql security definer set search_path = public as $$
declare r record; cfg public.wa_config; n text;
begin
  select * into cfg from public.wa_config where id = 1;
  select * into r from public.restaurants where id = new.restaurant_id;
  if not cfg.enabled or not r.whatsapp_alerts or coalesce(array_length(r.whatsapp_numbers, 1), 0) = 0 then return new; end if;
  foreach n in array r.whatsapp_numbers loop
    perform public.wa_send(n, cfg.tpl_service, array[r.name, coalesce(new.table_label, '-'), case when new.kind = 'bill' then 'demande l''addition' else 'appelle un serveur' end]);
  end loop;
  return new;
exception when others then return new;
end $$;
drop trigger if exists wa_on_request on public.service_requests;
create trigger wa_on_request after insert on public.service_requests for each row execute function public.wa_on_request();

-- super admin settings
create or replace function public.wa_status() returns json language plpgsql security definer set search_path = public as $$
declare cfg public.wa_config;
begin
  if not public.is_super_admin() then raise exception 'Not allowed'; end if;
  select * into cfg from public.wa_config where id = 1;
  return json_build_object('phone_id', cfg.phone_id, 'tpl_order', cfg.tpl_order, 'tpl_service', cfg.tpl_service, 'tpl_lang', cfg.tpl_lang, 'enabled', cfg.enabled,
    'has_token', exists(select 1 from vault.secrets where name = 'whatsapp_token'));
end $$;

create or replace function public.wa_save(p_phone_id text, p_tpl_order text, p_tpl_service text, p_lang text, p_enabled boolean, p_token text default null) returns void
language plpgsql security definer set search_path = public as $$
declare sid uuid;
begin
  if not public.is_super_admin() then raise exception 'Not allowed'; end if;
  update public.wa_config set phone_id = nullif(trim(p_phone_id), ''), tpl_order = nullif(trim(p_tpl_order), ''), tpl_service = nullif(trim(p_tpl_service), ''),
    tpl_lang = coalesce(nullif(trim(p_lang), ''), 'fr'), enabled = coalesce(p_enabled, false), updated_at = now() where id = 1;
  if nullif(trim(coalesce(p_token, '')), '') is not null then
    select id into sid from vault.secrets where name = 'whatsapp_token';
    if sid is null then perform vault.create_secret(trim(p_token), 'whatsapp_token', 'WhatsApp Cloud API access token');
    else perform vault.update_secret(sid, trim(p_token)); end if;
  end if;
end $$;

create or replace function public.wa_test(p_to text) returns bigint language plpgsql security definer set search_path = public as $$
declare cfg public.wa_config;
begin
  if not public.is_super_admin() then raise exception 'Not allowed'; end if;
  select * into cfg from public.wa_config where id = 1;
  return public.wa_send(p_to, cfg.tpl_order, array['0', 'AR Menu (test)', '7', '2× Tajine, 1× Thé à la menthe', '150 MAD']);
end $$;

-- Meta's latest answers, to see why a message didn't arrive
create or replace function public.wa_log() returns table(id bigint, status_code int, content text, created timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_super_admin() then raise exception 'Not allowed'; end if;
  return query select h.id, h.status_code, left(coalesce(h.content::text, h.error_msg), 400), h.created from net._http_response h order by h.id desc limit 15;
end $$;
grant execute on function public.wa_status() to authenticated;
grant execute on function public.wa_save(text, text, text, text, boolean, text) to authenticated;
grant execute on function public.wa_test(text) to authenticated;
grant execute on function public.wa_log() to authenticated;

notify pgrst, 'reload schema';
select 'batch 3 ready' as status;
