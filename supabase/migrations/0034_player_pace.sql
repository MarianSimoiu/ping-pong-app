-- 0034_player_pace.sql
-- The players set the pace of a tournament, not the organizer's round dates.
--
-- For each match a player chooses when they'd like to play it: as soon as
-- possible, or a day and time (11:00 to 18:00 on a weekday, up to a week
-- ahead). They choose when they join (for their first match) and when they
-- record or confirm a result that takes them to another match (the winner,
-- and a semifinal's loser, who plays for third place). A player who doesn't
-- choose plays as soon as possible.
--
-- Once both players of a match are known:
-- - both as soon as possible: it gets the first free time on the table (from
--   the weekday after the draw, then from a quarter of an hour on), as before;
-- - both the same time: it gets that time (or the first free one after it);
-- - otherwise nobody is made to play sooner than they want: the later of the
--   two wishes is asked of the other player, who accepts it or suggests
--   another time, until one of them accepts. Asking for another time can't be
--   turned down without suggesting one; taking your own ask back means as soon
--   as possible.
--
-- Rounds no longer get dates at the draw. Once a match has a time, either
-- player can still ask to move it (now up to a week ahead, weekdays), and an
-- admin can still move any match or give a walkover.

-- ---------------------------------------------------------------------------
-- What each player wants
-- ---------------------------------------------------------------------------

create table public.tournament_paces (
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  player_id     uuid not null references public.players (id) on delete cascade,
  round         integer not null default 0 check (round >= 0),  -- the round of the match it's for; 0: their first match (chosen when joining)
  wants_at      timestamptz,                                     -- the time they'd like; null: as soon as possible
  set_at        timestamptz not null default now(),
  primary key (tournament_id, player_id, round)
);

alter table public.tournament_paces enable row level security;
create policy "tournament paces readable by authenticated"
  on public.tournament_paces for select to authenticated using (true);
revoke all on public.tournament_paces from anon, authenticated;
grant select on public.tournament_paces to authenticated;
grant select, insert, update, delete on public.tournament_paces to service_role;

alter table public.tournament_matches
  add column proposal_announced boolean not null default true;  -- false: the time asked for from the players' wishes hasn't been told yet

-- How many days ahead a player can ask for: a week.
create or replace function public.pace_days() returns integer language sql immutable as $$ select 7 $$;

-- The first day a tournament's matches can be played: the weekday after its
-- kickoff (the draw), or today once it's being played.
create or replace function public.first_play_day(p_tournament uuid)
returns date
language sql
stable
security definer
set search_path = public
as $$
  select case when t.status = 'registration'
              then public.next_weekday((t.kickoff_at at time zone public.club_time_zone())::date)
              else public.club_today() end
    from public.tournaments t where t.id = p_tournament
$$;

-- Raises the reason if p_at can't be a time a player asks for: a weekday,
-- 11:00 to 18:00, from the first day of play up to a week after it.
create or replace function public.check_pace_time(p_tournament uuid, p_at timestamptz)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  len      interval;
  local_at timestamp;
  first    date;
begin
  select public.match_slot(best_of) into len from public.tournaments where id = p_tournament;
  local_at := p_at at time zone public.club_time_zone();
  first := public.first_play_day(p_tournament);
  if p_at < now() + interval '15 minutes' then
    raise exception 'Pick a time in the future';
  end if;
  if local_at::date < first then
    raise exception 'The first matches are on %', to_char(first, 'Dy FMDD Mon');
  end if;
  if local_at::date > first + public.pace_days() then
    raise exception 'Pick a day up to % at the latest', to_char(first + public.pace_days(), 'Dy FMDD Mon');
  end if;
  if extract(isodow from local_at) in (6, 7) then
    raise exception 'Matches are played on weekdays';
  end if;
  if local_at::time < public.club_opens() or (local_at + len)::time > public.club_closes()
     or (local_at + len)::date <> local_at::date then
    raise exception 'Matches are played between % and %', to_char(public.club_opens(), 'HH24:MI'),
      to_char(public.club_closes(), 'HH24:MI');
  end if;
end;
$$;

-- Whether a player has played in the tournament yet (a walkover counts; a bye
-- doesn't): until then, what they chose when joining is for their match.
create or replace function public.has_played(p_tournament uuid, p_player uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.tournament_matches
     where tournament_id = p_tournament and status = 'completed'
       and player_a is not null and player_b is not null
       and p_player in (player_a, player_b))
$$;

-- The time a player wants for their match in p_round: null for as soon as
-- possible (also when they didn't say).
create or replace function public.wanted_time(p_tournament uuid, p_player uuid, p_round integer)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select case
    when exists (select 1 from public.tournament_paces
                  where tournament_id = p_tournament and player_id = p_player and round = p_round)
      then (select wants_at from public.tournament_paces
             where tournament_id = p_tournament and player_id = p_player and round = p_round)
    when not public.has_played(p_tournament, p_player)
      then (select wants_at from public.tournament_paces
             where tournament_id = p_tournament and player_id = p_player and round = 0)
  end
$$;

-- A player's wish for their match in p_round is used (and, for their first
-- match, the one from when they joined).
create or replace function public.use_pace(p_tournament uuid, p_player uuid, p_round integer)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.tournament_paces
   where tournament_id = p_tournament and player_id = p_player
     and (round = p_round or (round = 0 and not public.has_played(p_tournament, p_player)));
$$;

-- The first free time on the table for p_match from p_from on: a weekday,
-- 11:00 to 18:00, in 5-minute steps. Null if there's none in a year.
create or replace function public.first_free_time(p_match uuid, p_len interval, p_from timestamptz)
returns timestamptz
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  day      date := (p_from at time zone public.club_time_zone())::date;
  start_at timestamptz;
  closes   timestamptz;
  tries    integer := 0;
begin
  while tries < 400 loop
    tries := tries + 1;
    if extract(isodow from day) not in (6, 7) then
      start_at := public.club_moment(day, public.club_opens());
      closes := public.club_moment(day, public.club_closes());
      while start_at + p_len <= closes loop
        if start_at >= p_from and public.clashing_match(p_match, start_at, p_len) is null then
          return start_at;
        end if;
        start_at := start_at + interval '5 minutes';
      end loop;
    end if;
    day := day + 1;
  end loop;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Times from the players' wishes. A match whose two players are known and
-- that has neither a time nor a time asked for gets one of them (see the
-- top). Returns how many matches got a time or an ask. Replaces 0030's: the
-- round dates are gone; the third-place match still goes ahead of the final.
-- ---------------------------------------------------------------------------

create or replace function public.schedule_tournament_matches(p_tournament uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  m        record;
  len      interval;
  total    integer;
  started  boolean;
  soonest  timestamptz;
  wa       timestamptz;
  wb       timestamptz;
  wish     timestamptz;
  at_time  timestamptz;
  n        integer := 0;
begin
  if not exists (select 1 from public.tournaments where id = p_tournament and status = 'active' and size is not null) then
    return 0;
  end if;
  select public.match_slot(best_of) into len from public.tournaments where id = p_tournament;
  select max(round) into total from public.tournament_matches where tournament_id = p_tournament;
  -- Play has started: a match was played, or given as a walkover (a bye is not).
  started := exists (
    select 1 from public.tournament_matches
     where tournament_id = p_tournament and status = 'completed'
       and player_a is not null and player_b is not null);
  -- As soon as possible: from a quarter of an hour on, once play has started;
  -- at the draw, from the weekday after it.
  soonest := case when started then now() + interval '15 minutes'
                  else public.club_moment(public.next_weekday(public.club_today()), public.club_opens()) end;

  for m in
    select tm.id, tm.round, tm.player_a, tm.player_b
      from public.tournament_matches tm
     where tm.tournament_id = p_tournament and tm.status = 'ready'
       and tm.scheduled_at is null and tm.proposed_at is null
       and tm.player_a is not null and tm.player_b is not null
     order by tm.round, (tm.round = total and tm.slot = 1) desc, tm.slot
  loop
    wa := public.wanted_time(p_tournament, m.player_a, m.round);
    wb := public.wanted_time(p_tournament, m.player_b, m.round);
    -- A wish that's no longer ahead is as soon as possible.
    if wa < soonest then wa := null; end if;
    if wb < soonest then wb := null; end if;
    wish := greatest(wa, wb);  -- (greatest skips nulls)
    at_time := public.first_free_time(m.id, len, coalesce(wish, soonest));
    if at_time is null then
      continue;
    end if;

    if wish is null or wa is not distinct from wb then
      -- Both as soon as possible, or both the same time: that's its time.
      update public.tournament_matches
         set scheduled_at = at_time, planned_on = (at_time at time zone public.club_time_zone())::date,
             proposed_at = null, proposed_by = null, proposal_announced = true,
             schedule_announced = false, overdue_notified = false
       where id = m.id;
    else
      -- The later wish is asked of the other player.
      update public.tournament_matches
         set proposed_at = at_time,
             proposed_by = case when wb is null or (wa is not null and wa >= wb) then m.player_a else m.player_b end,
             proposal_announced = false
       where id = m.id;
    end if;
    perform public.use_pace(p_tournament, m.player_a, m.round);
    perform public.use_pace(p_tournament, m.player_b, m.round);
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- ---------------------------------------------------------------------------
-- A player chooses when they'd like to play: p_at, or as soon as possible
-- (null). Before the draw it's for their first match (p_round null); after
-- it, for their match in p_round, until that match has a time or an ask.
-- ---------------------------------------------------------------------------

create or replace function public.set_tournament_pace(p_tournament uuid, p_player uuid, p_round integer, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.tournaments%rowtype;
  m public.tournament_matches%rowtype;
begin
  select * into t from public.tournaments where id = p_tournament;
  if not found then
    raise exception 'Tournament not found';
  end if;
  if not exists (select 1 from public.tournament_participants where tournament_id = p_tournament and player_id = p_player) then
    raise exception 'Join the tournament first';
  end if;
  if t.status = 'registration' then
    if p_round is not null then
      raise exception 'Until the draw, it''s for your first match';
    end if;
  elsif t.status = 'active' then
    if p_round is null or p_round < 1
       or not exists (select 1 from public.tournament_matches where tournament_id = p_tournament and round = p_round) then
      raise exception 'Which match?';
    end if;
    select * into m from public.tournament_matches
     where tournament_id = p_tournament and round = p_round and status <> 'completed'
       and p_player in (player_a, player_b)
     limit 1;
    if found and (m.scheduled_at is not null or m.proposed_at is not null) then
      raise exception 'Your match already has a time: ask to move it instead';
    end if;
  else
    raise exception 'This tournament isn''t open';
  end if;
  if p_at is not null then
    perform public.check_pace_time(p_tournament, p_at);
  end if;

  insert into public.tournament_paces (tournament_id, player_id, round, wants_at, set_at)
  values (p_tournament, p_player, coalesce(p_round, 0), p_at, now())
  on conflict (tournament_id, player_id, round) do update set wants_at = excluded.wants_at, set_at = now();
  perform public.schedule_tournament_matches(p_tournament);
end;
$$;

-- Leaving a tournament before the draw forgets what you chose.
create or replace function public.forget_paces()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.tournament_paces where tournament_id = old.tournament_id and player_id = old.player_id;
  return null;
end;
$$;

create trigger tournament_participants_forget_paces
  after delete on public.tournament_participants
  for each row execute function public.forget_paces();

-- ---------------------------------------------------------------------------
-- Asking for a time: up to a week ahead, on weekdays (0018's check_match_time
-- allowed a day after the planned one). Admins: any future time, as before.
-- ---------------------------------------------------------------------------

create or replace function public.check_match_time(p_match uuid, p_at timestamptz, p_by_admin boolean)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  m        record;
  len      interval;
  local_at timestamp;
  latest   date;
  other    uuid;
  o        record;
begin
  select t.best_of into m
    from public.tournament_matches tm join public.tournaments t on t.id = tm.tournament_id
   where tm.id = p_match;
  len := public.match_slot(m.best_of);
  local_at := p_at at time zone public.club_time_zone();

  if p_at < now() + interval '5 minutes' then
    raise exception 'Pick a time in the future';
  end if;
  if not p_by_admin then
    if local_at::time < public.club_opens() or (local_at + len)::time > public.club_closes()
       or (local_at + len)::date <> local_at::date then
      raise exception 'Matches are played between % and %', to_char(public.club_opens(), 'HH24:MI'),
        to_char(public.club_closes(), 'HH24:MI');
    end if;
    if extract(isodow from local_at) in (6, 7) then
      raise exception 'Matches are played on weekdays';
    end if;
    latest := public.club_today() + public.pace_days();
    if local_at::date > latest then
      raise exception 'Pick a day up to % at the latest', to_char(latest, 'Dy FMDD Mon');
    end if;
  end if;

  other := public.clashing_match(p_match, p_at, len);
  if other is not null then
    select coalesce(pa.display_name, '?') as a, coalesce(pb.display_name, '?') as b, o2.scheduled_at as at,
           o2.scheduled_at + public.match_slot(t2.best_of) as till
      into o
      from public.tournament_matches o2
      join public.tournaments t2 on t2.id = o2.tournament_id
      left join public.players pa on pa.id = o2.player_a
      left join public.players pb on pb.id = o2.player_b
     where o2.id = other;
    raise exception 'The table is taken then: % v % (%-%)', o.a, o.b,
      to_char(o.at at time zone public.club_time_zone(), 'HH24:MI'),
      to_char(o.till at time zone public.club_time_zone(), 'HH24:MI');
  end if;
end;
$$;

-- 0018's, with the players' own asks counted as told (the function tells the
-- other player itself).
create or replace function public.propose_match_time(p_match uuid, p_player uuid, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.tournament_matches%rowtype;
begin
  select * into m from public.tournament_matches where id = p_match for update;
  if not found then
    raise exception 'Match not found';
  end if;
  if p_player is null or p_player not in (m.player_a, m.player_b) then
    raise exception 'Only the two players can propose another time';
  end if;
  if m.status <> 'ready' then
    raise exception 'This match isn''t waiting to be played';
  end if;
  if m.scheduled_at = p_at then
    raise exception 'That''s already its time';
  end if;
  perform public.check_match_time(p_match, p_at, false);
  update public.tournament_matches
     set proposed_at = p_at, proposed_by = p_player, proposal_announced = true
   where id = p_match;
end;
$$;

-- 0018's answer. A match with no time yet can't be left without one: the
-- other player accepts, or suggests another time (propose_match_time), and
-- the one who asked taking it back means as soon as possible (it gets the
-- first free time). Returns 'accepted', 'declined' or 'withdrawn'.
create or replace function public.answer_match_time(p_match uuid, p_player uuid, p_accept boolean)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.tournament_matches%rowtype;
begin
  select * into m from public.tournament_matches where id = p_match for update;
  if not found then
    raise exception 'Match not found';
  end if;
  if p_player is null or p_player not in (m.player_a, m.player_b) then
    raise exception 'Only the two players can answer';
  end if;
  if m.status <> 'ready' or m.proposed_at is null then
    raise exception 'There''s no other time to answer';
  end if;

  if p_player = m.proposed_by then
    if p_accept then
      raise exception 'The other player has to accept it';
    end if;
    update public.tournament_matches set proposed_at = null, proposed_by = null, proposal_announced = true
     where id = p_match;
    -- (without a time, the update above gives it the first free one)
    return 'withdrawn';
  end if;

  if not p_accept then
    if m.scheduled_at is null then
      raise exception 'It has no time yet: suggest another one instead';
    end if;
    update public.tournament_matches set proposed_at = null, proposed_by = null, proposal_announced = true
     where id = p_match;
    return 'declined';
  end if;

  perform public.check_match_time(p_match, m.proposed_at, false);
  update public.tournament_matches
     set scheduled_at = m.proposed_at, planned_on = (m.proposed_at at time zone public.club_time_zone())::date,
         proposed_at = null, proposed_by = null, proposal_announced = true,
         schedule_announced = false, overdue_notified = false
   where id = p_match;
  return 'accepted';
end;
$$;

-- Round dates are gone: the players choose when they play.
create or replace function public.set_round_dates(p_tournament uuid, p_admin uuid, p_round integer, p_starts date, p_ends date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
begin
  raise exception 'Rounds have no dates now: the players choose when they play. You can still move a match.';
end;
$$;

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

revoke all on function public.first_play_day(uuid),
  public.check_pace_time(uuid, timestamptz),
  public.has_played(uuid, uuid),
  public.wanted_time(uuid, uuid, integer),
  public.use_pace(uuid, uuid, integer),
  public.first_free_time(uuid, interval, timestamptz),
  public.schedule_tournament_matches(uuid),
  public.set_tournament_pace(uuid, uuid, integer, timestamptz),
  public.forget_paces(),
  public.check_match_time(uuid, timestamptz, boolean),
  public.propose_match_time(uuid, uuid, timestamptz),
  public.answer_match_time(uuid, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.pace_days() to authenticated, service_role;
grant execute on function public.set_tournament_pace(uuid, uuid, integer, timestamptz),
  public.check_pace_time(uuid, timestamptz),
  public.check_match_time(uuid, timestamptz, boolean),
  public.propose_match_time(uuid, uuid, timestamptz),
  public.answer_match_time(uuid, uuid, boolean)
  to service_role;
