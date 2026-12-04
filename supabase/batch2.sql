-- AR Menu — batch 2: staff accounts, kitchen access, reviews. Safe to re-run.

-- ── Staff ──
create table if not exists public.restaurant_staff (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  email         text not null,
  name          text,
  user_id       uuid references public.profiles(id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (restaurant_id, email)
);
alter table public.restaurant_staff enable row level security;

create or replace function public.link_staff() returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.email := lower(trim(new.email));
  select id into new.user_id from public.profiles where lower(email) = new.email limit 1;
  return new;
end $$;
drop trigger if exists link_staff on public.restaurant_staff;
create trigger link_staff before insert or update of email on public.restaurant_staff for each row execute function public.link_staff();

-- owner, super admin, or a staff member of this restaurant
create or replace function public.works_at(rid uuid) returns boolean language sql stable security definer set search_path = public as $$
  select public.owns_restaurant(rid) or public.is_super_admin() or exists(
    select 1 from public.restaurant_staff s join public.profiles p on p.id = s.user_id
    where s.restaurant_id = rid and s.user_id = auth.uid() and not p.disabled);
$$;

drop policy if exists staff_manage on public.restaurant_staff;
create policy staff_manage on public.restaurant_staff for all
  using (public.owns_restaurant(restaurant_id) or public.is_super_admin())
  with check (public.owns_restaurant(restaurant_id) or public.is_super_admin());
drop policy if exists staff_self on public.restaurant_staff;
create policy staff_self on public.restaurant_staff for select using (user_id = auth.uid());

-- staff can see the restaurant even when it's hidden, and work with orders, requests and tables
drop policy if exists restaurants_public on public.restaurants;
create policy restaurants_public on public.restaurants for select using (active or owner_id = auth.uid() or public.works_at(id));
drop policy if exists orders_read on public.orders;
create policy orders_read on public.orders for select using (public.works_at(restaurant_id));
drop policy if exists orders_update on public.orders;
create policy orders_update on public.orders for update using (public.works_at(restaurant_id));
drop policy if exists sr_read on public.service_requests;
create policy sr_read on public.service_requests for select using (public.works_at(restaurant_id));
drop policy if exists sr_update on public.service_requests;
create policy sr_update on public.service_requests for update using (public.works_at(restaurant_id));
drop policy if exists tables_read on public.restaurant_tables;
create policy tables_read on public.restaurant_tables for select using (public.works_at(restaurant_id));

-- staff (e.g. the kitchen) can mark a dish sold out / back in stock, nothing else
create or replace function public.set_sold_out(p_item uuid, p_value boolean) returns void
language plpgsql security definer set search_path = public as $$
declare rid uuid;
begin
  select restaurant_id into rid from public.items where id = p_item;
  if rid is null or not public.works_at(rid) then raise exception 'Not allowed'; end if;
  update public.items set sold_out = p_value where id = p_item;
end $$;
grant execute on function public.set_sold_out(uuid, boolean) to authenticated;

-- new sign-ups: profile, then link restaurants (owner) and staff invitations by email
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, email, full_name) values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name',''))
  on conflict (id) do nothing;
  update public.restaurants set owner_id = new.id where owner_id is null and lower(owner_email) = lower(new.email);
  update public.restaurant_staff set user_id = new.id where user_id is null and email = lower(new.email);
  return new;
end $$;

-- ── Reviews ──
alter table public.restaurants add column if not exists google_review_url text;

create table if not exists public.reviews (
  id            uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  order_id      uuid unique references public.orders(id) on delete set null,
  table_label   text,
  rating        int not null check (rating between 1 and 5),
  comment       text check (length(comment) <= 600),
  lang          text,
  created_at    timestamptz not null default now()
);
create index if not exists reviews_rest_idx on public.reviews(restaurant_id, created_at desc);
alter table public.reviews enable row level security;
drop policy if exists reviews_read on public.reviews;
create policy reviews_read on public.reviews for select using (public.works_at(restaurant_id));
drop policy if exists reviews_admin on public.reviews;
create policy reviews_admin on public.reviews for delete using (public.owns_restaurant(restaurant_id) or public.is_super_admin());

-- one review per order, only after ordering
create or replace function public.submit_review(p_order uuid, p_rating int, p_comment text default null, p_lang text default null) returns json
language plpgsql security definer set search_path = public as $$
declare o record; r record;
begin
  select * into o from public.orders where id = p_order;
  if o.id is null then raise exception 'Order not found'; end if;
  if o.created_at < now() - interval '2 days' then raise exception 'This order is too old to review'; end if;
  insert into public.reviews(restaurant_id, order_id, table_label, rating, comment, lang)
  values (o.restaurant_id, o.id, o.table_label, greatest(1, least(5, p_rating)), nullif(left(coalesce(p_comment,''), 600), ''), p_lang)
  on conflict (order_id) do update set rating = excluded.rating, comment = excluded.comment, created_at = now();
  select google_review_url into r from public.restaurants where id = o.restaurant_id;
  return json_build_object('ok', true, 'google', case when p_rating >= 4 then r.google_review_url end);
end $$;
grant execute on function public.submit_review(uuid, int, text, text) to anon, authenticated;

notify pgrst, 'reload schema';
select 'batch 2 ready' as status;
