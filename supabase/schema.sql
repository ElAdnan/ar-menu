-- AR Menu SaaS — database schema
-- Run once in Supabase → SQL Editor. Safe to re-run (idempotent where practical).

-- ───────────────────────── Tables ─────────────────────────
create table if not exists public.plans (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  price_month numeric(10,2) not null default 0,
  currency    text not null default 'MAD',
  max_items   int,                       -- null = unlimited
  max_restaurants int not null default 1,
  is_default  boolean not null default false,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  full_name   text,
  role        text not null default 'owner' check (role in ('super_admin','owner')),
  plan_id     uuid references public.plans(id) on delete set null,
  disabled    boolean not null default false,
  created_at  timestamptz not null default now()
);

create table if not exists public.restaurants (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid references public.profiles(id) on delete set null,
  owner_email text,                      -- set by super admin; links automatically when that person signs up
  name        text not null,
  slug        text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  tagline     text,
  city        text,
  currency    text not null default 'MAD',
  languages   text[] not null default '{fr,en,ar}',
  default_lang text not null default 'fr',
  brand_color text not null default '#2f9e6b',
  logo_path   text,
  tables_count int not null default 10,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table if not exists public.categories (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  name          jsonb not null default '{}'::jsonb,   -- {"fr":"…","en":"…","ar":"…"}
  position      int not null default 0,
  created_at    timestamptz not null default now()
);

create table if not exists public.items (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  category_id   uuid references public.categories(id) on delete set null,
  name          jsonb not null default '{}'::jsonb,
  description   jsonb not null default '{}'::jsonb,
  price         numeric(10,2) not null default 0,
  kcal          int,
  allergens     text[] not null default '{}',
  model_path    text,                    -- path inside the "models" storage bucket
  model_size_m  numeric(5,3),            -- real-world width in metres (e.g. 0.32 for a pizza)
  is_scan       boolean not null default true,
  available     boolean not null default true,
  position      int not null default 0,
  views         int not null default 0,
  created_at    timestamptz not null default now()
);

alter table public.restaurants add column if not exists welcome_title jsonb not null default '{}'::jsonb;
alter table public.restaurants add column if not exists welcome_text  jsonb not null default '{}'::jsonb;

create index if not exists items_restaurant_idx on public.items(restaurant_id, position);
create index if not exists categories_restaurant_idx on public.categories(restaurant_id, position);
create index if not exists restaurants_owner_idx on public.restaurants(owner_id);

-- ───────────────────────── Helpers ─────────────────────────
create or replace function public.is_super_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.profiles where id = auth.uid() and role = 'super_admin' and not disabled);
$$;

create or replace function public.owns_restaurant(rid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from public.restaurants r join public.profiles p on p.id = r.owner_id
                where r.id = rid and r.owner_id = auth.uid() and not p.disabled);
$$;

-- New sign-up → profile (owner, default plan) + claim any restaurant reserved for that email
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, email, full_name, plan_id)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name',''),
          (select id from public.plans where is_default and active limit 1))
  on conflict (id) do nothing;
  update public.restaurants set owner_id = new.id
   where owner_id is null and lower(owner_email) = lower(new.email);
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Owners cannot promote themselves or change their own plan
create or replace function public.guard_profile_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_super_admin() then  -- SQL editor (no auth.uid) may change anything
    new.role := old.role; new.plan_id := old.plan_id; new.disabled := old.disabled; new.email := old.email;
  end if;
  return new;
end $$;
drop trigger if exists guard_profile on public.profiles;
create trigger guard_profile before update on public.profiles
  for each row execute function public.guard_profile_update();

-- Owners: restaurant count limited by plan; owner_id forced to themselves
create or replace function public.guard_restaurant_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare lim int; cnt int;
begin
  if public.is_super_admin() then return new; end if;
  new.owner_id := auth.uid(); new.owner_email := null;
  select coalesce(pl.max_restaurants, 1) into lim from public.profiles p left join public.plans pl on pl.id = p.plan_id where p.id = auth.uid();
  select count(*) into cnt from public.restaurants where owner_id = auth.uid();
  if cnt >= coalesce(lim,1) then raise exception 'Your plan allows % restaurant(s). Upgrade to add more.', coalesce(lim,1); end if;
  return new;
end $$;
drop trigger if exists guard_restaurant on public.restaurants;
create trigger guard_restaurant before insert on public.restaurants
  for each row execute function public.guard_restaurant_insert();

create or replace function public.guard_restaurant_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_super_admin() then new.owner_id := old.owner_id; new.owner_email := old.owner_email; end if;
  return new;
end $$;
drop trigger if exists guard_restaurant_upd on public.restaurants;
create trigger guard_restaurant_upd before update on public.restaurants
  for each row execute function public.guard_restaurant_update();

-- Owners: item count limited by plan
create or replace function public.guard_item_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare lim int; cnt int;
begin
  if public.is_super_admin() then return new; end if;
  select pl.max_items into lim from public.restaurants r join public.profiles p on p.id = r.owner_id
    left join public.plans pl on pl.id = p.plan_id where r.id = new.restaurant_id;
  if lim is not null then
    select count(*) into cnt from public.items where restaurant_id = new.restaurant_id;
    if cnt >= lim then raise exception 'Your plan allows % dishes. Upgrade to add more.', lim; end if;
  end if;
  return new;
end $$;
drop trigger if exists guard_item on public.items;
create trigger guard_item before insert on public.items
  for each row execute function public.guard_item_insert();

-- Public view counter (no direct write access needed)
create or replace function public.count_view(item uuid) returns void
language sql security definer set search_path = public as $$
  update public.items set views = views + 1 where id = item;
$$;
grant execute on function public.count_view(uuid) to anon, authenticated;

-- ───────────────────────── Row level security ─────────────────────────
alter table public.plans       enable row level security;
alter table public.profiles    enable row level security;
alter table public.restaurants enable row level security;
alter table public.categories  enable row level security;
alter table public.items       enable row level security;

drop policy if exists plans_read on public.plans;
create policy plans_read on public.plans for select using (true);
drop policy if exists plans_admin on public.plans;
create policy plans_admin on public.plans for all using (public.is_super_admin()) with check (public.is_super_admin());

drop policy if exists profiles_self on public.profiles;
create policy profiles_self on public.profiles for select using (id = auth.uid() or public.is_super_admin());
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update using (id = auth.uid() or public.is_super_admin());
drop policy if exists profiles_admin_delete on public.profiles;
create policy profiles_admin_delete on public.profiles for delete using (public.is_super_admin());

drop policy if exists restaurants_public on public.restaurants;
create policy restaurants_public on public.restaurants for select using (active or owner_id = auth.uid() or public.is_super_admin());
drop policy if exists restaurants_insert on public.restaurants;
create policy restaurants_insert on public.restaurants for insert with check (auth.uid() is not null);
drop policy if exists restaurants_update on public.restaurants;
create policy restaurants_update on public.restaurants for update using (owner_id = auth.uid() or public.is_super_admin());
drop policy if exists restaurants_delete on public.restaurants;
create policy restaurants_delete on public.restaurants for delete using (owner_id = auth.uid() or public.is_super_admin());

drop policy if exists categories_public on public.categories;
create policy categories_public on public.categories for select using (true);
drop policy if exists categories_write on public.categories;
create policy categories_write on public.categories for all
  using (public.owns_restaurant(restaurant_id) or public.is_super_admin())
  with check (public.owns_restaurant(restaurant_id) or public.is_super_admin());

drop policy if exists items_public on public.items;
create policy items_public on public.items for select using (true);
drop policy if exists items_write on public.items;
create policy items_write on public.items for all
  using (public.owns_restaurant(restaurant_id) or public.is_super_admin())
  with check (public.owns_restaurant(restaurant_id) or public.is_super_admin());

-- ───────────────────────── Storage (3D models + logos) ─────────────────────────
insert into storage.buckets (id, name, public, file_size_limit)
values ('models','models', true, 52428800)
on conflict (id) do update set public = true, file_size_limit = 52428800;

-- files live at  <restaurant_id>/<file name>
drop policy if exists models_read on storage.objects;
create policy models_read on storage.objects for select using (bucket_id = 'models');
drop policy if exists models_write on storage.objects;
create policy models_write on storage.objects for insert to authenticated
  with check (bucket_id = 'models' and (public.is_super_admin() or public.owns_restaurant(((storage.foldername(name))[1])::uuid)));
drop policy if exists models_update on storage.objects;
create policy models_update on storage.objects for update to authenticated
  using (bucket_id = 'models' and (public.is_super_admin() or public.owns_restaurant(((storage.foldername(name))[1])::uuid)));
drop policy if exists models_delete on storage.objects;
create policy models_delete on storage.objects for delete to authenticated
  using (bucket_id = 'models' and (public.is_super_admin() or public.owns_restaurant(((storage.foldername(name))[1])::uuid)));

-- ───────────────────────── Starter plans ─────────────────────────
insert into public.plans (name, price_month, max_items, max_restaurants, is_default)
select * from (values ('Free trial', 0::numeric, 5, 1, true), ('Pro', 299::numeric, null::int, 1, false), ('Multi-site', 799::numeric, null::int, 5, false)) v
where not exists (select 1 from public.plans);
