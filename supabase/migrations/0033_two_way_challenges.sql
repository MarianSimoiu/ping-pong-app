-- 0033_two_way_challenges.sql
-- Weekly challenges become two-way (docs/RATING.md §6). Opponents picked from
-- every active player turned out to be away (on leave, ill) too often, so a
-- challenge is now always between two players who both joined that week, and
-- it's both players' challenge.
--
-- - The pool: players who switched challenges on for this week and have 3+
--   matches. Each gets up to 3 opponents from it; fewer while few have joined
--   (with 3 players, 2 each), and more as others join during the week.
-- - Who suits whom ("fit", in rating points, lower is better): the rating
--   gap, plus 50 for each match the two played together in the last 3
--   months, plus 200 if they were each other's challenge last week.
-- - A challenge not played yet can change: when players join (or leave), a
--   pair gives way only if both of its players can each have someone with
--   room who suits them better (by at least 10 points, so a pair doesn't
--   change over nothing). Otherwise it stays.
--   Played challenges, and ones whose challenge match is waiting to be
--   confirmed, never change.
-- - Switching off mid-week calls off your challenges not played yet; your
--   opponents get new ones from the pool.
-- - When a player's challenges change after they were told about them, they
--   get "your challenges changed" (the hourly job, 09:00 to 21:00), unless
--   they made the change themselves (switching on) or Thursday's reminder,
--   which lists who's still to play, goes at the same time.
--
-- This week's one-sided challenges from before (an opponent who hadn't
-- joined) and pairs with players who've left go on deploy, and the pool is
-- paired again.

alter table public.challenge_weeks
  add column changed_at          timestamptz,  -- their challenges last changed
  add column change_notified_at  timestamptz;  -- "your challenges changed" sent

-- ---------------------------------------------------------------------------
-- The pool, and who suits whom
-- ---------------------------------------------------------------------------

-- This week's pool: switched on (from this week or before), in this week's
-- challenges, and with 3+ matches.
create or replace function public.challenge_pool(p_week date)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select w.player_id
    from public.challenge_weeks w
    join public.challenge_players cp on cp.player_id = w.player_id and cp.starts_on <= w.week_start
    join public.player_ratings r on r.player_id = w.player_id and r.matches_played >= 3
   where w.week_start = p_week
$$;

-- A pair that can't change any more: played, or with its challenge match
-- waiting to be confirmed.
create or replace function public.challenge_locked(p_week date, p_a uuid, p_b uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
           select 1 from public.challenges c
            where c.week_start = p_week and c.result is not null
              and ((c.player_id = p_a and c.opponent_id = p_b) or (c.player_id = p_b and c.opponent_id = p_a)))
      or exists (
           select 1 from public.matches x
            where x.status = 'pending' and x.challenge
              and ((x.player_a = p_a and x.player_b = p_b) or (x.player_a = p_b and x.player_b = p_a))
              and public.club_week_start((x.played_at at time zone public.club_time_zone())::date) = p_week)
$$;

-- How well two players suit each other, in rating points (lower is better).
create or replace function public.challenge_fit(p_week date, p_a uuid, p_b uuid)
returns double precision
language sql
stable
security definer
set search_path = public
as $$
  select abs(coalesce(ra.rating, 1500) - coalesce(rb.rating, 1500))
       + 50 * (select count(*) from public.matches m
                where m.status = 'confirmed' and m.played_at > now() - interval '90 days'
                  and ((m.player_a = p_a and m.player_b = p_b) or (m.player_a = p_b and m.player_b = p_a)))
       + case when exists (select 1 from public.challenges c
                            where c.week_start = p_week - 7
                              and ((c.player_id = p_a and c.opponent_id = p_b) or (c.player_id = p_b and c.opponent_id = p_a)))
              then 200 else 0 end
    from (select 1) one
    left join public.player_ratings ra on ra.player_id = p_a
    left join public.player_ratings rb on rb.player_id = p_b
$$;

-- How much better a new pick has to suit both players before a pair changes
-- (enough not to change over nothing).
create or replace function public.challenge_switch_margin()
returns double precision
language sql
immutable
as $$ select 10::double precision $$;

-- A pair, both ways (two-way: the challenge is both players'), and both told
-- their challenges changed.
create or replace function public.challenge_pair_add(p_week date, p_a uuid, p_b uuid)
returns void
language sql
security definer
set search_path = public
as $$
  insert into public.challenges (week_start, player_id, opponent_id)
  values (p_week, p_a, p_b), (p_week, p_b, p_a)
  on conflict do nothing;
  update public.challenge_weeks set changed_at = now()
   where week_start = p_week and player_id in (p_a, p_b);
$$;

-- A pair not played yet, gone (both ways).
create or replace function public.challenge_pair_remove(p_week date, p_a uuid, p_b uuid)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.challenges
   where week_start = p_week and result is null
     and ((player_id = p_a and opponent_id = p_b) or (player_id = p_b and opponent_id = p_a));
  update public.challenge_weeks set changed_at = now()
   where week_start = p_week and player_id in (p_a, p_b);
$$;

-- The best pick with room for a player, suiting them at least as well as
-- `p_fit_at_most` (none if nobody does): not themselves or `p_not`, not
-- already their opponent, and with a place free (two for `p_needs_two`, who
-- is taking the other player of the pair too).
create or replace function public.challenge_best_pick(
  p_week date, p_player uuid, p_not uuid, p_fit_at_most double precision, p_needs_two uuid
)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select p.id
    from public.challenge_pool(p_week) p(id)
   where p.id not in (p_player, p_not)
     and public.challenges_needed(p_week, p.id) >= case when p.id = p_needs_two then 2 else 1 end
     and not public.challenge_paired(p_week, p_player, p.id)
     and public.challenge_fit(p_week, p_player, p.id) <= p_fit_at_most
   order by public.challenge_fit(p_week, p_player, p.id), p.id
   limit 1
$$;

-- ---------------------------------------------------------------------------
-- Making the week's pairs (the hourly job, and whenever someone joins or leaves)
-- ---------------------------------------------------------------------------

-- 0031's make_challenges, two-way. Returns how many pairs it changed.
create or replace function public.make_challenges(p_week date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  changes  integer := 0;
  s        record;
  better   uuid;
  other    uuid;
  rounds   integer := 0;
  moved    boolean;
begin
  -- One run at a time: the hourly job, and someone joining or leaving.
  perform pg_advisory_xact_lock(hashtext('make_challenges'));

  -- Everyone taking part this week gets their week.
  insert into public.challenge_weeks (week_start, player_id)
  select p_week, cp.player_id from public.challenge_players cp where cp.starts_on <= p_week
  on conflict do nothing;

  -- 1. Only two-way challenges between players in the pool: any other not
  --    played yet goes (a one-sided pick from before, or a player who left).
  for s in
    select c.player_id as a, c.opponent_id as b
      from public.challenges c
     where c.week_start = p_week and c.result is null
       and not public.challenge_locked(p_week, c.player_id, c.opponent_id)
       and (c.player_id not in (select public.challenge_pool(p_week))
         or c.opponent_id not in (select public.challenge_pool(p_week))
         or not exists (select 1 from public.challenges r
                         where r.week_start = p_week and r.player_id = c.opponent_id and r.opponent_id = c.player_id))
  loop
    continue when not exists (select 1 from public.challenges c
                               where c.week_start = p_week and c.result is null
                                 and ((c.player_id = s.a and c.opponent_id = s.b) or (c.player_id = s.b and c.opponent_id = s.a)));
    perform public.challenge_pair_remove(p_week, s.a, s.b);
    changes := changes + 1;
  end loop;

  -- 2. Better pairs for both: a pair not played yet (the worst first) gives
  --    way when each of its two players can have someone with room who suits
  --    them better (by the margin). Otherwise it stays.
  loop
    moved := false;
    for s in
      select c.player_id as a, c.opponent_id as b, public.challenge_fit(p_week, c.player_id, c.opponent_id) as fit
        from public.challenges c
       where c.week_start = p_week and c.result is null and c.player_id < c.opponent_id
         and not public.challenge_locked(p_week, c.player_id, c.opponent_id)
       order by 3 desc, 1, 2
    loop
      continue when not exists (select 1 from public.challenges c
                                 where c.week_start = p_week and c.result is null
                                   and c.player_id = s.a and c.opponent_id = s.b);
      better := public.challenge_best_pick(p_week, s.a, s.b, s.fit - public.challenge_switch_margin(), null);
      continue when better is null;
      -- The same new player can take both, if they have room for two.
      other := public.challenge_best_pick(p_week, s.b, s.a, s.fit - public.challenge_switch_margin(), better);
      continue when other is null;
      perform public.challenge_pair_remove(p_week, s.a, s.b);
      perform public.challenge_pair_add(p_week, s.a, better);
      perform public.challenge_pair_add(p_week, s.b, other);
      changes := changes + 1;
      moved := true;
    end loop;
    rounds := rounds + 1;
    exit when not moved or rounds >= 5;
  end loop;

  -- 3. Room left: the pairs that suit best first (equal ones in random order).
  for s in
    select a.id as a, b.id as b
      from public.challenge_pool(p_week) a(id)
      join public.challenge_pool(p_week) b(id) on b.id > a.id
     where public.challenges_needed(p_week, a.id) > 0
       and public.challenges_needed(p_week, b.id) > 0
       and not public.challenge_paired(p_week, a.id, b.id)
     order by public.challenge_fit(p_week, a.id, b.id) + random()
  loop
    continue when public.challenges_needed(p_week, s.a) = 0 or public.challenges_needed(p_week, s.b) = 0;
    perform public.challenge_pair_add(p_week, s.a, s.b);
    changes := changes + 1;
  end loop;

  return changes;
end;
$$;

-- ---------------------------------------------------------------------------
-- The switch: off now also calls off this week's challenges not played yet
-- ---------------------------------------------------------------------------

create or replace function public.set_challenges(p_player uuid, p_on boolean, p_this_week boolean default false)
returns date
language plpgsql
security definer
set search_path = public
as $$
declare
  today      date := public.club_today();
  this_week  date := public.club_week_start(today);
  start      date;
begin
  if not p_on then
    delete from public.challenge_players where player_id = p_player;
    -- Out of the pool: their challenges not played yet go, and their
    -- opponents get new ones.
    perform public.make_challenges(this_week);
    return null;
  end if;

  start := case when p_this_week and extract(isodow from today) <= 3 then this_week else this_week + 7 end;
  insert into public.challenge_players (player_id, starts_on) values (p_player, start)
  on conflict (player_id) do update
    set starts_on = least(public.challenge_players.starts_on, excluded.starts_on);
  select cp.starts_on into start from public.challenge_players cp where cp.player_id = p_player;

  if start <= this_week then
    perform public.make_challenges(this_week);
    -- They're looking at them: no "your challenges this week", nor "your
    -- challenges changed", for them.
    update public.challenge_weeks
       set announced_at = coalesce(announced_at, now()), change_notified_at = now()
     where week_start = this_week and player_id = p_player;
  end if;
  return start;
end;
$$;

-- ---------------------------------------------------------------------------
-- Notifications: also "your challenges changed"
-- ---------------------------------------------------------------------------

-- 0031's, with "changed": after a player was told their challenges, they
-- changed. One notice a player at a time: a reminder due in the same hour
-- already lists who's still to play, so it stands for the change too.
create or replace function public.due_challenge_notices(p_at timestamptz default now())
returns table (player_id uuid, kind text)
language sql
stable
security definer
set search_path = public
as $$
  with clock as (
    select (p_at at time zone public.club_time_zone()) as t,
           public.club_week_start((p_at at time zone public.club_time_zone())::date) as wk
  ), remind as (
    select w.player_id
      from public.challenge_weeks w, clock
     where w.week_start = clock.wk and w.announced_at is not null and w.reminded_at is null
       and extract(isodow from clock.t) >= 4 and clock.t::time >= '10:00' and clock.t::time < '21:00'
       and exists (select 1 from public.challenge_players cp where cp.player_id = w.player_id)
       and exists (select 1 from public.challenges c
                    where c.week_start = w.week_start and c.player_id = w.player_id and c.result is null)
  )
  select w.player_id, 'announce'::text
    from public.challenge_weeks w, clock
   where w.week_start = clock.wk and w.announced_at is null
     and clock.t::time >= '09:00' and clock.t::time < '21:00'
     and exists (select 1 from public.challenge_players cp where cp.player_id = w.player_id)
     and exists (select 1 from public.challenges c where c.week_start = w.week_start and c.player_id = w.player_id)
  union all
  select r.player_id, 'remind'::text from remind r
  union all
  select w.player_id, 'changed'::text
    from public.challenge_weeks w, clock
   where w.week_start = clock.wk and w.announced_at is not null
     and w.changed_at > greatest(w.announced_at, coalesce(w.change_notified_at, '-infinity'::timestamptz))
     and clock.t::time >= '09:00' and clock.t::time < '21:00'
     and exists (select 1 from public.challenge_players cp where cp.player_id = w.player_id)
     and w.player_id not in (select r.player_id from remind r)
$$;

-- 0031's claim, with "changed" (naming the opponents still to play).
create or replace function public.claim_challenge_notices(p_at timestamptz default now())
returns table (player_id uuid, kind text, opponents text[])
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  wk date := public.club_week_start((p_at at time zone public.club_time_zone())::date);
begin
  return query
  with due as (
    select d.player_id, d.kind from public.due_challenge_notices(p_at) d
  ), announced as (
    update public.challenge_weeks w set announced_at = now()
      from due
     where due.kind = 'announce' and w.week_start = wk and w.player_id = due.player_id and w.announced_at is null
    returning w.player_id
  ), reminded as (
    -- The reminder lists who's still to play: any change so far is told too.
    update public.challenge_weeks w set reminded_at = now(), change_notified_at = now()
      from due
     where due.kind = 'remind' and w.week_start = wk and w.player_id = due.player_id and w.reminded_at is null
    returning w.player_id
  ), changed as (
    update public.challenge_weeks w set change_notified_at = now()
      from due
     where due.kind = 'changed' and w.week_start = wk and w.player_id = due.player_id
       and w.changed_at > greatest(w.announced_at, coalesce(w.change_notified_at, '-infinity'::timestamptz))
    returning w.player_id
  ), claimed as (
    select a.player_id, 'announce'::text as kind from announced a
    union all
    select r.player_id, 'remind'::text from reminded r
    union all
    select c.player_id, 'changed'::text from changed c
  )
  select cl.player_id, cl.kind,
         array(select p.display_name
                 from public.challenges x
                 join public.players p on p.id = x.opponent_id
                where x.week_start = wk and x.player_id = cl.player_id
                  and (cl.kind = 'announce' or x.result is null)
                order by x.created_at, p.display_name)
    from claimed cl;
end;
$$;

-- ---------------------------------------------------------------------------
-- Access, and this week paired again the two-way way
-- ---------------------------------------------------------------------------

revoke all on function public.challenge_pool(date),
  public.challenge_locked(date, uuid, uuid),
  public.challenge_fit(date, uuid, uuid),
  public.challenge_pair_add(date, uuid, uuid),
  public.challenge_pair_remove(date, uuid, uuid),
  public.challenge_best_pick(date, uuid, uuid, double precision, uuid),
  public.make_challenges(date),
  public.set_challenges(uuid, boolean, boolean),
  public.due_challenge_notices(timestamptz),
  public.claim_challenge_notices(timestamptz)
  from public, anon, authenticated;
grant execute on function public.challenge_switch_margin() to authenticated, service_role;
grant execute on function public.make_challenges(date),
  public.set_challenges(uuid, boolean, boolean),
  public.due_challenge_notices(timestamptz),
  public.claim_challenge_notices(timestamptz)
  to service_role;

select public.make_challenges(public.club_week_start());
