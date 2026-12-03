-- AR Menu — two plans (setup fee + monthly), per-restaurant subscriptions, coupons (safe to re-run)

-- ── Plans ──
alter table public.plans add column if not exists setup_price numeric(10,2) not null default 0;      -- one-time: implementation + 3D dishes
alter table public.plans add column if not exists includes_ordering boolean not null default false;
alter table public.plans add column if not exists description jsonb not null default '{}'::jsonb;    -- {"fr": "...", "en": "..."}
alter table public.plans add column if not exists features jsonb not null default '{}'::jsonb;       -- {"fr": ["..."], "en": ["..."]}
alter table public.plans add column if not exists position int not null default 0;

update public.profiles set plan_id = null;
delete from public.plans where name in ('Free trial', 'Multi-site');
update public.plans set name = 'Menu 3D', includes_ordering = false, position = 1, price_month = 0, setup_price = 0, is_default = false, max_items = null,
  description = '{"fr":"Votre menu en réalité augmentée, un menu par restaurant.","en":"Your augmented reality menu, one menu per restaurant."}',
  features = '{"fr":["Menu AR sur iPhone & Android","Plats scannés en 3D","FR · EN · العربية","QR codes pour chaque table","Espace restaurant & statistiques"],"en":["AR menu on iPhone & Android","Dishes scanned in 3D","FR · EN · العربية","QR codes for every table","Restaurant dashboard & analytics"]}'
  where name = 'Pro';
insert into public.plans (name, price_month, setup_price, currency, includes_ordering, position, description, features)
select 'Menu 3D + Commande', 0, 0, 'MAD', true, 2,
  '{"fr":"Tout le Menu 3D, plus la commande depuis la table.","en":"Everything in Menu 3D, plus ordering from the table."}',
  '{"fr":["Tout le plan Menu 3D","Bouton Commander dans le menu","Commandes en direct dans votre espace","Alertes sonores et notifications","Connexion caisse (POS) sur demande"],"en":["Everything in Menu 3D","Order button in the menu","Live orders in your dashboard","Sound alerts and notifications","POS connection on request"]}'
where not exists (select 1 from public.plans where name = 'Menu 3D + Commande');

-- old per-user limits no longer apply
create or replace function public.guard_item_insert() returns trigger language plpgsql as $$ begin return new; end $$;
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, email, full_name) values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name',''))
  on conflict (id) do nothing;
  update public.restaurants set owner_id = new.id where owner_id is null and lower(owner_email) = lower(new.email);
  return new;
end $$;

-- only the super admin creates restaurants (quote-based service)
create or replace function public.guard_restaurant_insert() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_super_admin() then return new; end if;
  raise exception 'New restaurants are set up by AR Menu. Please request a quote.';
end $$;

-- ── Coupons ──
create table if not exists public.coupons (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique check (code ~ '^[A-Z0-9_-]{3,32}$'),
  description text,
  kind        text not null default 'percent' check (kind in ('percent','fixed')),
  value       numeric(10,2) not null check (value > 0),
  applies_to  text not null default 'both' check (applies_to in ('setup','monthly','both')),
  plan_id     uuid references public.plans(id) on delete set null,   -- null = any plan
  max_uses    int check (max_uses is null or max_uses > 0),
  used_count  int not null default 0,
  starts_on   date,
  ends_on     date,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  check (kind <> 'percent' or value <= 100)
);
alter table public.coupons enable row level security;
drop policy if exists coupons_admin on public.coupons;
create policy coupons_admin on public.coupons for all using (public.is_super_admin()) with check (public.is_super_admin());

-- public check from the quote form: says whether a code is valid, never lists codes
create or replace function public.check_coupon(p_code text, p_plan uuid default null) returns json
language plpgsql stable security definer set search_path = public as $$
declare c record;
begin
  select * into c from public.coupons where code = upper(trim(p_code));
  if c.id is null or not c.active
     or (c.starts_on is not null and current_date < c.starts_on)
     or (c.ends_on is not null and current_date > c.ends_on)
     or (c.max_uses is not null and c.used_count >= c.max_uses)
     or (c.plan_id is not null and p_plan is not null and c.plan_id <> p_plan) then
    return json_build_object('valid', false);
  end if;
  return json_build_object('valid', true, 'code', c.code, 'kind', c.kind, 'value', c.value, 'applies_to', c.applies_to,
    'plan', (select name from public.plans where id = c.plan_id), 'description', c.description, 'ends_on', c.ends_on);
end $$;
grant execute on function public.check_coupon(text, uuid) to anon, authenticated;

-- ── Subscriptions (one per restaurant; private: owner reads, super admin manages) ──
create table if not exists public.subscriptions (
  restaurant_id uuid primary key references public.restaurants(id) on delete cascade,
  plan_id       uuid references public.plans(id) on delete set null,
  coupon_id     uuid references public.coupons(id) on delete set null,
  setup_price   numeric(10,2),        -- agreed one-time price after discount
  monthly_price numeric(10,2),        -- agreed monthly price after discount
  currency      text not null default 'MAD',
  status        text not null default 'pending' check (status in ('pending','active','paused','cancelled')),
  started_on    date,
  note          text,
  updated_at    timestamptz not null default now()
);
alter table public.subscriptions enable row level security;
drop policy if exists subs_read on public.subscriptions;
create policy subs_read on public.subscriptions for select using (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists subs_admin on public.subscriptions;
create policy subs_admin on public.subscriptions for all using (public.is_super_admin()) with check (public.is_super_admin());

-- the order button follows the plan; coupons count their uses
create or replace function public.sync_subscription() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  update public.restaurants set ordering_enabled = coalesce((select includes_ordering from public.plans where id = new.plan_id), false)
   where id = new.restaurant_id;
  if new.coupon_id is not null and (tg_op = 'INSERT' or new.coupon_id is distinct from old.coupon_id) then
    update public.coupons set used_count = used_count + 1 where id = new.coupon_id;
  end if;
  return new;
end $$;
drop trigger if exists sync_subscription on public.subscriptions;
create trigger sync_subscription before insert or update on public.subscriptions for each row execute function public.sync_subscription();

create or replace function public.sync_plan_ordering() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.includes_ordering is distinct from old.includes_ordering then
    update public.restaurants r set ordering_enabled = new.includes_ordering from public.subscriptions s where s.restaurant_id = r.id and s.plan_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists sync_plan_ordering on public.plans;
create trigger sync_plan_ordering after update on public.plans for each row execute function public.sync_plan_ordering();

-- ── Quote requests remember the chosen plan and promo code ──
alter table public.leads add column if not exists plan_id uuid references public.plans(id) on delete set null;
alter table public.leads add column if not exists coupon_code text check (length(coupon_code) <= 32);

notify pgrst, 'reload schema';
select name, includes_ordering, setup_price, price_month from public.plans order by position;

-- ── Usernames + automatic owner linking (added later) ──
alter table public.profiles add column if not exists username text unique check (username is null or username ~ '^[a-z0-9._-]{3,30}$');
create or replace function public.email_for_login(p_login text) returns text language sql stable security definer set search_path = public as $$
  select case when position('@' in p_login) > 0 then lower(trim(p_login)) else (select email from public.profiles where username = lower(trim(p_login)) and not disabled) end; $$;
grant execute on function public.email_for_login(text) to anon, authenticated;
create or replace function public.username_available(p_username text) returns boolean language sql stable security definer set search_path = public as $$
  select not exists (select 1 from public.profiles where username = lower(trim(p_username)) and id <> coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid)); $$;
grant execute on function public.username_available(text) to anon, authenticated;
create or replace function public.link_owner() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.owner_email is not null then
    new.owner_email := lower(trim(new.owner_email));
    if new.owner_id is null or (tg_op = 'UPDATE' and new.owner_email is distinct from old.owner_email) then
      select id into new.owner_id from public.profiles where lower(email) = new.owner_email limit 1;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists link_owner on public.restaurants;
create trigger link_owner before insert or update on public.restaurants for each row execute function public.link_owner();
