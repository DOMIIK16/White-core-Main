-- White Core engagement features: missions, XP, daily streaks and badges.
-- Run this against the Supabase project, e.g.
--   psql "$DATABASE_URL" -f db/engagement.sql
-- or paste it into the Supabase SQL editor. It is idempotent.

-- ---------------------------------------------------------------------------
-- Missions
-- ---------------------------------------------------------------------------
create table if not exists public.missions (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  title       text not null,
  description text not null default '',
  metric      text not null,
  cadence     text not null default 'once'
              check (cadence in ('once', 'daily', 'monthly')),
  goal        integer not null default 1 check (goal > 0),
  xp_reward   integer not null default 10 check (xp_reward >= 0),
  sort_order  integer not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

alter table public.missions enable row level security;

-- ---------------------------------------------------------------------------
-- Per-user mission state
-- ---------------------------------------------------------------------------
create table if not exists public.user_missions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles(id) on delete cascade,
  mission_id   uuid not null references public.missions(id) on delete cascade,
  period_key   text not null default 'once',
  progress     integer not null default 0,
  completed_at timestamptz,
  claimed_at   timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (user_id, mission_id, period_key)
);

create index if not exists user_missions_user_idx
  on public.user_missions (user_id);

alter table public.user_missions enable row level security;

-- ---------------------------------------------------------------------------
-- Daily check-ins
-- ---------------------------------------------------------------------------
create table if not exists public.check_ins (
  user_id       uuid not null references public.profiles(id) on delete cascade,
  check_in_date date not null,
  streak        integer not null default 1,
  created_at    timestamptz not null default now(),
  primary key (user_id, check_in_date)
);

create index if not exists check_ins_user_date_idx
  on public.check_ins (user_id, check_in_date desc);

alter table public.check_ins enable row level security;

-- ---------------------------------------------------------------------------
-- Seed missions
-- ---------------------------------------------------------------------------
insert into public.missions
  (code, title, description, metric, cadence, goal, xp_reward, sort_order)
values
  ('daily_checkin', 'Daily check-in',
   'Drop in every day to keep your streak alive.',
   'checkin', 'daily', 1, 10, 10),
  ('share_link', 'Share your link',
   'Share your referral link with someone today.',
   'share', 'daily', 1, 15, 20),
  ('payout_details', 'Payout ready',
   'Save your bank account so withdrawals can reach you.',
   'payout_details', 'once', 1, 25, 30),
  ('first_referral', 'First recruit',
   'Activate your first referral.',
   'active_referrals', 'once', 1, 50, 40),
  ('three_referrals', 'Squad builder',
   'Activate 3 referrals in total.',
   'active_referrals', 'once', 3, 150, 50),
  ('five_referrals', 'Core connector',
   'Activate 5 referrals in total.',
   'active_referrals', 'once', 5, 300, 60),
  ('monthly_three', 'Monthly push',
   'Activate 3 referrals this month.',
   'active_referrals_month', 'monthly', 3, 120, 70),
  ('silver_tier', 'Silver status',
   'Upgrade to the Silver tier.',
   'tier_silver', 'once', 1, 100, 80)
on conflict (code) do update
  set title       = excluded.title,
      description = excluded.description,
      metric      = excluded.metric,
      cadence     = excluded.cadence,
      goal        = excluded.goal,
      xp_reward   = excluded.xp_reward,
      sort_order  = excluded.sort_order,
      is_active   = true;

-- ---------------------------------------------------------------------------
-- Total XP helper
-- ---------------------------------------------------------------------------
create or replace function public.user_total_xp(p_user uuid)
returns integer
language sql
stable
security definer
set search_path to ''
as $function$
  select coalesce(sum(m.xp_reward), 0)::integer
    from public.user_missions um
    join public.missions m on m.id = um.mission_id
   where um.user_id = p_user
     and um.claimed_at is not null;
$function$;

-- ---------------------------------------------------------------------------
-- Mission progress for a user (used by the dashboard)
-- ---------------------------------------------------------------------------
create or replace function public.mission_board(p_user uuid)
returns table (
  code         text,
  title        text,
  description  text,
  metric       text,
  cadence      text,
  goal         integer,
  xp_reward    integer,
  progress     integer,
  claimed_at   timestamptz
)
language sql
stable
security definer
set search_path to ''
as $function$
  with period as (
    select to_char((now() at time zone 'Africa/Lagos')::date, 'YYYY-MM-DD') as day_key,
           to_char(now() at time zone 'Africa/Lagos', 'YYYY-MM') as month_key
  ), metrics as (
    select
      (select count(*) from public.referrals r
        where r.referrer_id = p_user and r.status = 'active')::integer as active_referrals,
      (select count(*) from public.referrals r
        where r.referrer_id = p_user and r.status = 'active'
          and r.activated_at >= (date_trunc('month', (now() at time zone 'Africa/Lagos')) at time zone 'Africa/Lagos'))::integer
        as active_referrals_month,
      (select 1 from public.check_ins c
        where c.user_id = p_user
          and c.check_in_date = (now() at time zone 'Africa/Lagos')::date)::integer as checked_today,
      (select case when p.payout_bank_name is not null
                    and p.payout_account_number is not null
                    and p.payout_account_name is not null
                   then 1 else 0 end
         from public.profiles p where p.id = p_user)::integer as payout_ready,
      (select case when tp.slug = 'tier2' then 1 else 0 end
         from public.profiles p join public.tier_plans tp on tp.id = p.tier_id
        where p.id = p_user)::integer as silver
  )
  select m.code, m.title, m.description, m.metric, m.cadence,
         m.goal, m.xp_reward,
         case m.metric
           when 'active_referrals' then coalesce(metrics.active_referrals, 0)
           when 'active_referrals_month' then coalesce(metrics.active_referrals_month, 0)
           when 'checkin' then coalesce(metrics.checked_today, 0)
           when 'payout_details' then coalesce(metrics.payout_ready, 0)
           when 'tier_silver' then coalesce(metrics.silver, 0)
           else coalesce(um.progress, 0)
         end::integer as progress,
         um.claimed_at
    from public.missions m
    cross join metrics
    left join public.user_missions um
      on um.user_id = p_user
     and um.mission_id = m.id
     and um.period_key = case m.cadence
           when 'daily' then (select day_key from period)
           when 'monthly' then (select month_key from period)
           else 'once'
         end
   where m.is_active
   order by m.sort_order;
$function$;

-- ---------------------------------------------------------------------------
-- Daily check-in (also grants the daily check-in mission XP)
-- ---------------------------------------------------------------------------
create or replace function public.daily_check_in()
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_today date := (now() at time zone 'Africa/Lagos')::date;
  v_existing public.check_ins%rowtype;
  v_previous public.check_ins%rowtype;
  v_streak integer;
  v_mission public.missions%rowtype;
  v_period text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_existing
    from public.check_ins c
   where c.user_id = v_uid and c.check_in_date = v_today;

  if found then
    return jsonb_build_object(
      'ok', false,
      'reason', 'already_checked_in',
      'streak', v_existing.streak,
      'total_xp', public.user_total_xp(v_uid)
    );
  end if;

  select * into v_previous
    from public.check_ins c
   where c.user_id = v_uid and c.check_in_date = v_today - 1;

  if found then
    v_streak := v_previous.streak + 1;
  else
    v_streak := 1;
  end if;

  insert into public.check_ins (user_id, check_in_date, streak)
  values (v_uid, v_today, v_streak);

  select * into v_mission
    from public.missions m
   where m.code = 'daily_checkin' and m.is_active;

  if found then
    v_period := to_char(v_today, 'YYYY-MM-DD');
    insert into public.user_missions
      (user_id, mission_id, period_key, progress, completed_at, claimed_at)
    values
      (v_uid, v_mission.id, v_period, v_mission.goal, now(), now())
    on conflict (user_id, mission_id, period_key) do update
      set progress     = greatest(user_missions.progress, excluded.progress),
          completed_at = coalesce(user_missions.completed_at, now()),
          claimed_at   = coalesce(user_missions.claimed_at, now()),
          updated_at   = now();
  end if;

  return jsonb_build_object(
    'ok', true,
    'streak', v_streak,
    'xp', coalesce(v_mission.xp_reward, 0),
    'total_xp', public.user_total_xp(v_uid)
  );
end;
$function$;

-- ---------------------------------------------------------------------------
-- Track a share click for the daily share mission
-- ---------------------------------------------------------------------------
create or replace function public.track_share()
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_mission public.missions%rowtype;
  v_period text;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_mission
    from public.missions m
   where m.code = 'share_link' and m.is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'mission_missing');
  end if;

  v_period := to_char((now() at time zone 'Africa/Lagos')::date, 'YYYY-MM-DD');

  insert into public.user_missions
    (user_id, mission_id, period_key, progress, completed_at)
  values
    (v_uid, v_mission.id, v_period, 1, now())
  on conflict (user_id, mission_id, period_key) do update
    set progress     = greatest(user_missions.progress, excluded.progress),
        completed_at = coalesce(user_missions.completed_at, now()),
        updated_at   = now();

  return jsonb_build_object('ok', true);
end;
$function$;

-- ---------------------------------------------------------------------------
-- Claim a completed mission
-- ---------------------------------------------------------------------------
create or replace function public.claim_mission(p_code text)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid uuid := auth.uid();
  v_mission public.missions%rowtype;
  v_period text;
  v_progress integer;
  v_row public.user_missions%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into v_mission
    from public.missions m
   where m.code = p_code and m.is_active;

  if not found then
    raise exception 'mission not found' using errcode = 'P0002';
  end if;

  v_period := case v_mission.cadence
    when 'daily' then to_char((now() at time zone 'Africa/Lagos')::date, 'YYYY-MM-DD')
    when 'monthly' then to_char(now() at time zone 'Africa/Lagos', 'YYYY-MM')
    else 'once'
  end;

  select * into v_row
    from public.user_missions um
   where um.user_id = v_uid
     and um.mission_id = v_mission.id
     and um.period_key = v_period;

  if found and v_row.claimed_at is not null then
    return jsonb_build_object(
      'ok', false,
      'reason', 'already_claimed',
      'total_xp', public.user_total_xp(v_uid)
    );
  end if;

  v_progress := case v_mission.metric
    when 'active_referrals' then (
      select count(*)::integer from public.referrals r
       where r.referrer_id = v_uid and r.status = 'active')
    when 'active_referrals_month' then (
      select count(*)::integer from public.referrals r
       where r.referrer_id = v_uid and r.status = 'active'
         and r.activated_at >= (date_trunc('month', (now() at time zone 'Africa/Lagos')) at time zone 'Africa/Lagos'))
    when 'checkin' then (
      select count(*)::integer from public.check_ins c
       where c.user_id = v_uid
         and c.check_in_date = (now() at time zone 'Africa/Lagos')::date)
    when 'payout_details' then (
      select case when p.payout_bank_name is not null
                    and p.payout_account_number is not null
                    and p.payout_account_name is not null
                  then 1 else 0 end
         from public.profiles p where p.id = v_uid)
    when 'tier_silver' then (
      select case when tp.slug = 'tier2' then 1 else 0 end
        from public.profiles p join public.tier_plans tp on tp.id = p.tier_id
       where p.id = v_uid)
    else coalesce(v_row.progress, 0)
  end;

  v_progress := coalesce(v_progress, 0);

  if v_progress < v_mission.goal then
    return jsonb_build_object(
      'ok', false,
      'reason', 'not_complete',
      'progress', v_progress,
      'goal', v_mission.goal
    );
  end if;

  insert into public.user_missions
    (user_id, mission_id, period_key, progress, completed_at, claimed_at)
  values
    (v_uid, v_mission.id, v_period, v_progress, now(), now())
  on conflict (user_id, mission_id, period_key) do update
    set progress     = greatest(user_missions.progress, excluded.progress),
        completed_at = coalesce(user_missions.completed_at, now()),
        claimed_at   = coalesce(user_missions.claimed_at, now()),
        updated_at   = now();

  return jsonb_build_object(
    'ok', true,
    'xp', v_mission.xp_reward,
    'total_xp', public.user_total_xp(v_uid)
  );
end;
$function$;

-- ---------------------------------------------------------------------------
-- Leaderboard helpers
-- ---------------------------------------------------------------------------

-- Monthly leaderboard: commissions earned and referrals activated this month.
create or replace view public.monthly_leaderboard as
with month_start as (
  select date_trunc('month', (now() at time zone 'Africa/Lagos')) at time zone 'Africa/Lagos' as ts
), earnings as (
  select t.user_id, sum(t.amount)::numeric(12,2) as amount
    from public.transactions t, month_start
   where t.type in ('referral_commission', 'refund')
     and t.status = 'completed'
     and t.amount > 0
     and t.created_at >= month_start.ts
   group by t.user_id
), refs as (
  select r.referrer_id, count(*)::integer as count
    from public.referrals r, month_start
   where r.status = 'active'
     and r.activated_at >= month_start.ts
   group by r.referrer_id
)
select row_number() over (
         order by coalesce(e.amount, 0) desc,
                  coalesce(rf.count, 0) desc,
                  p.username
       )::integer as rank,
       p.username,
       p.avatar_url,
       tp.slug as tier_slug,
       tp.name as tier_name,
       coalesce(rf.count, 0) as referral_count,
       coalesce(e.amount, 0)::numeric(12,2) as total_earnings
  from public.profiles p
  join public.tier_plans tp on tp.id = p.tier_id
  left join earnings e on e.user_id = p.id
  left join refs rf on rf.referrer_id = p.id
 where coalesce(e.amount, 0) > 0 or coalesce(rf.count, 0) > 0;

grant select on public.missions to authenticated;
grant select on public.user_missions to authenticated;
grant select on public.check_ins to authenticated;
grant select on public.monthly_leaderboard to authenticated;
grant execute on function public.user_total_xp(uuid) to authenticated;
grant execute on function public.mission_board(uuid) to authenticated;
grant execute on function public.daily_check_in() to authenticated;
grant execute on function public.track_share() to authenticated;
grant execute on function public.claim_mission(text) to authenticated;
