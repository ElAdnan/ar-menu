-- AR Menu — quote requests from the homepage (safe to re-run)
create table if not exists public.leads (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 2 and 80),
  business    text not null check (length(business) between 2 and 120),
  city        text check (length(city) <= 60),
  phone       text check (length(phone) <= 30),
  email       text check (length(email) <= 120),
  kind        text check (kind in ('restaurant','cafe','hotel','other')),
  dishes      text check (length(dishes) <= 20),
  wants       text[] not null default '{}',
  message     text check (length(message) <= 1000),
  lang        text,
  status      text not null default 'new' check (status in ('new','contacted','won','lost')),
  created_at  timestamptz not null default now(),
  check (phone is not null or email is not null)
);
create index if not exists leads_created_idx on public.leads(created_at desc);
alter table public.leads enable row level security;

drop policy if exists leads_insert on public.leads;
create policy leads_insert on public.leads for insert to anon, authenticated with check (status = 'new');
drop policy if exists leads_admin on public.leads;
create policy leads_admin on public.leads for select using (public.is_super_admin());
drop policy if exists leads_admin_upd on public.leads;
create policy leads_admin_upd on public.leads for update using (public.is_super_admin());
drop policy if exists leads_admin_del on public.leads;
create policy leads_admin_del on public.leads for delete using (public.is_super_admin());

-- basic spam brake: at most 5 requests per minute overall
create or replace function public.guard_lead() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.leads where created_at > now() - interval '1 minute') >= 5 then
    raise exception 'Too many requests, please try again in a minute';
  end if;
  return new;
end $$;
drop trigger if exists guard_lead on public.leads;
create trigger guard_lead before insert on public.leads for each row execute function public.guard_lead();

notify pgrst, 'reload schema';
select 'leads ready' as status;
