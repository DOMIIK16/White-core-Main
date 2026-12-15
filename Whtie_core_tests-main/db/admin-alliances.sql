-- White Core admin console, alliances / team battles and site settings.
-- Run this against the Supabase project, e.g.
--   psql "$DATABASE_URL" -f db/admin-alliances.sql
-- or paste it into the Supabase SQL editor. It is idempotent.

-- ---------------------------------------------------------------------------
-- Admin audit log
-- ---------------------------------------------------------------------------
create table if not exists public.admin_audit_log (
  id          bigserial primary key,
  actor_email text not null,
  action      text not null,
  entity_type text,
  entity_id   text,
  details     jsonb not null default '{}'::jsonb,
  ip          text,
  created_at  timestamptz not null default now()
);

create index if not exists admin_audit_log_created_idx
  on public.admin_audit_log (created_at desc);
create index if not exists admin_audit_log_entity_idx
  on public.admin_audit_log (entity_type, entity_id);

alter table public.admin_audit_log enable row level security;

-- ---------------------------------------------------------------------------
-- Editable site settings (key/value JSON)
-- ---------------------------------------------------------------------------
create table if not exists public.site_settings (
  key        text primary key,
  value      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.site_settings enable row level security;

insert into public.site_settings (key, value) values
  ('announcement', '{"enabled": false, "message": "", "tone": "info"}'::jsonb),
  ('hero', '{"badge": "Get-Paid-To-Platform", "headline": "Refer friends and earn massive rewards", "tagline": "Your Network. Your Growth."}'::jsonb),
  ('support', '{"email": "support@whitecore.com", "whatsapp": ""}'::jsonb),
  ('registration', '{"open": true, "closed_message": "Registration is paused while we review new accounts. Please check back shortly."}'::jsonb),
  ('withdrawal', '{"minimum": 4000}'::jsonb),
  ('alerts', '{"telegram_bot_token": "", "telegram_chat_id": "", "alert_email": "", "resend_api_key": "", "alert_from": "White Core <onboarding@resend.dev>"}'::jsonb)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- Profile additions: suspension and alliance membership timestamp
-- ---------------------------------------------------------------------------
alter table public.profiles
  add column if not exists suspended_at timestamptz;
alter table public.profiles
  add column if not exists suspension_reason text;
alter table public.profiles
  add column if not exists alliance_joined_at timestamptz;
-- Incremented whenever sessions must be revoked everywhere (password change,
-- admin reset or "sign out of all devices"). The current value is stored in
-- the signed session cookie and checked on every authenticated request.
alter table public.profiles
  add column if not exists session_version integer not null default 0;

create index if not exists profiles_alliance_idx
  on public.profiles (alliance_id)
  where alliance_id is not null;

-- ---------------------------------------------------------------------------
-- Alliance additions
-- ---------------------------------------------------------------------------
alter table public.alliances
  add column if not exists description text not null default '';
alter table public.alliances
  add column if not exists emblem text not null default '⚔️';
alter table public.alliances
  add column if not exists updated_at timestamptz not null default now();

drop trigger if exists alliances_set_updated_at on public.alliances;
create trigger alliances_set_updated_at
  before update on public.alliances
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Invite codes
-- ---------------------------------------------------------------------------
create or replace function public.generate_alliance_code()
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code text;
  i integer;
begin
  loop
    v_code := '';
    for i in 1..8 loop
      v_code := v_code || substr(
        v_alphabet,
        1 + floor(random() * length(v_alphabet))::integer,
        1
      );
    end loop;
    exit when not exists (
      select 1 from public.alliances a where a.invite_code = v_code
    );
  end loop;
  return v_code;
end;
$function$;

-- ---------------------------------------------------------------------------
-- Create / join / leave an alliance
-- ---------------------------------------------------------------------------
create or replace function public.create_alliance(
  p_name text,
  p_description text default '',
  p_emblem text default '⚔️'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_name text := btrim(coalesce(p_name, ''));
  v_description text := btrim(coalesce(p_description, ''));
  v_emblem text := btrim(coalesce(nullif(p_emblem, ''), '⚔️'));
  v_profile public.profiles%rowtype;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if length(v_name) < 3 or length(v_name) > 40 then
    raise exception 'team name must be 3-40 characters' using errcode = '22023';
  end if;

  if length(v_description) > 160 then
    raise exception 'team description must be 160 characters or fewer' using errcode = '22023';
  end if;

  if length(v_emblem) > 8 then
    raise exception 'team emblem is too long' using errcode = '22023';
  end if;

  select *
    into v_profile
    from public.profiles p
    where p.id = v_uid
    for update;

  if not found then
    raise exception 'profile not found' using errcode = 'P0002';
  end if;

  if v_profile.alliance_id is not null then
    raise exception 'you are already in a team' using errcode = '22023';
  end if;

  insert into public.alliances (name, description, emblem, owner_id, invite_code)
  values (v_name, v_description, v_emblem, v_uid, public.generate_alliance_code())
  returning id into v_id;

  update public.profiles
    set alliance_id = v_id,
        alliance_joined_at = now()
    where id = v_uid;

  return v_id;
end;
$function$;

create or replace function public.join_alliance(p_code text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_alliance public.alliances%rowtype;
  v_profile public.profiles%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  if v_code = '' then
    raise exception 'enter an invite code' using errcode = '22023';
  end if;

  select *
    into v_alliance
    from public.alliances a
    where a.invite_code = v_code;

  if not found then
    raise exception 'invalid invite code' using errcode = 'P0002';
  end if;

  select *
    into v_profile
    from public.profiles p
    where p.id = v_uid
    for update;

  if not found then
    raise exception 'profile not found' using errcode = 'P0002';
  end if;

  if v_profile.alliance_id = v_alliance.id then
    return v_alliance.id;
  end if;

  if v_profile.alliance_id is not null then
    raise exception 'you are already in a team' using errcode = '22023';
  end if;

  update public.profiles
    set alliance_id = v_alliance.id,
        alliance_joined_at = now()
    where id = v_uid;

  return v_alliance.id;
end;
$function$;

create or replace function public.leave_alliance()
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_profile public.profiles%rowtype;
  v_next_owner uuid;
  v_remaining integer;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select *
    into v_profile
    from public.profiles p
    where p.id = v_uid
    for update;

  if not found or v_profile.alliance_id is null then
    return;
  end if;

  select count(*)::integer
    into v_remaining
    from public.profiles p
    where p.alliance_id = v_profile.alliance_id
      and p.id <> v_uid;

  if v_remaining > 0 then
    select p.id
      into v_next_owner
      from public.profiles p
      where p.alliance_id = v_profile.alliance_id
        and p.id <> v_uid
      order by p.alliance_joined_at nulls last, p.created_at
      limit 1;

    update public.alliances
      set owner_id = v_next_owner
      where id = v_profile.alliance_id
        and (owner_id = v_uid or owner_id is null);
  else
    delete from public.alliances a where a.id = v_profile.alliance_id;
  end if;

  update public.profiles
    set alliance_id = null,
        alliance_joined_at = null
    where id = v_uid;
end;
$function$;

create or replace function public.regenerate_alliance_code()
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_alliance public.alliances%rowtype;
  v_code text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select a.*
    into v_alliance
    from public.alliances a
    join public.profiles p on p.alliance_id = a.id
    where p.id = v_uid
    for update of a;

  if not found then
    raise exception 'you are not in a team' using errcode = 'P0002';
  end if;

  if v_alliance.owner_id <> v_uid then
    raise exception 'only the team owner can change the invite code' using errcode = '42501';
  end if;

  v_code := public.generate_alliance_code();

  update public.alliances
    set invite_code = v_code
    where id = v_alliance.id;

  return v_code;
end;
$function$;

-- ---------------------------------------------------------------------------
-- Team leaderboards
-- ---------------------------------------------------------------------------
drop view if exists public.alliance_leaderboard;
create view public.alliance_leaderboard as
with members as (
  select p.alliance_id,
         count(*)::integer as member_count,
         coalesce(sum(ps.referral_count), 0)::integer as referral_count,
         coalesce(sum(ps.total_earned), 0)::numeric(12,2) as total_earnings
    from public.profiles p
    left join public.profile_stats ps on ps.user_id = p.id
   where p.alliance_id is not null
   group by p.alliance_id
), ranked as (
  select a.id,
         a.name,
         a.emblem,
         a.description,
         a.created_at,
         coalesce(m.member_count, 0) as member_count,
         coalesce(m.referral_count, 0) as referral_count,
         coalesce(m.total_earnings, 0)::numeric(12,2) as total_earnings
    from public.alliances a
    left join members m on m.alliance_id = a.id
)
select row_number() over (
         order by referral_count desc, total_earnings desc, name, id
       )::integer as rank,
       id,
       name,
       emblem,
       description,
       created_at,
       member_count,
       referral_count,
       total_earnings
  from ranked;

drop view if exists public.alliance_monthly_leaderboard;
create view public.alliance_monthly_leaderboard as
with month_start as (
  select (date_trunc('month', now() at time zone 'Africa/Lagos')
          at time zone 'Africa/Lagos') as ts
), monthly as (
  select p.alliance_id,
         count(*)::integer as referral_count,
         coalesce(sum(r.commission_amount), 0)::numeric(12,2) as total_earnings
    from public.referrals r
    join public.profiles p on p.id = r.referrer_id
    cross join month_start ms
   where r.status = 'active'
     and r.activated_at >= ms.ts
     and p.alliance_id is not null
   group by p.alliance_id
), members as (
  select p.alliance_id, count(*)::integer as member_count
    from public.profiles p
   where p.alliance_id is not null
   group by p.alliance_id
), ranked as (
  select a.id,
         a.name,
         a.emblem,
         a.description,
         coalesce(m.member_count, 0) as member_count,
         coalesce(mo.referral_count, 0) as referral_count,
         coalesce(mo.total_earnings, 0)::numeric(12,2) as total_earnings
    from public.alliances a
    left join monthly mo on mo.alliance_id = a.id
    left join members m on m.alliance_id = a.id
   where coalesce(mo.referral_count, 0) > 0
)
select row_number() over (
         order by referral_count desc, total_earnings desc, name, id
       )::integer as rank,
       id,
       name,
       emblem,
       description,
       member_count,
       referral_count,
       total_earnings
  from ranked;
