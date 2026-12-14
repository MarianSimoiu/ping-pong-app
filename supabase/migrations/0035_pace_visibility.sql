-- 0035_pace_visibility.sql
-- Who wants to play when, and how each match got its time: 0034's players'
-- pace, made visible.
--
-- - A player's choice for a match (tournament_paces) is kept once its match
--   gets a time or an ask from it (used_at), instead of deleted: everyone can
--   see each player's approach for their matches, as soon as possible or
--   another day. Taking your own ask back (as soon as possible) is kept as
--   your choice too.
-- - tournament_matches.time_source says how a match got its time: 'asap'
--   (both as soon as possible), 'agreed' (both asked for the same time, or one
--   accepted the other's), 'organizer' (an admin set it); null for times from
--   before this. The app shows the organizer whether the two agreed.

alter table public.tournament_paces
  add column used_at timestamptz;  -- its match got a time or an ask from it

alter table public.tournament_matches
  add column time_source text check (time_source in ('asap', 'agreed', 'organizer'));

-- The time a player wants for their match in p_round, from a choice not used
-- yet: null for as soon as possible (also when they didn't say).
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
             where tournament_id = p_tournament and player_id = p_player and round = p_round and used_at is null)
    when not public.has_played(p_tournament, p_player)
      then (select wants_at from public.tournament_paces
             where tournament_id = p_tournament and player_id = p_player and round = 0 and used_at is null)
  end
$$;

-- A player's choice for their match in p_round is used (and, for their first
-- match, the one from when they joined): kept, marked used.
create or replace function public.use_pace(p_tournament uuid, p_player uuid, p_round integer)
returns void
language sql
security definer
set search_path = public
as $$
  update public.tournament_paces set used_at = now()
   where tournament_id = p_tournament and player_id = p_player and used_at is null
     and (round = p_round or (round = 0 and not public.has_played(p_tournament, p_player)));
$$;

-- 0034's scheduling, noting how each time was set.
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
             schedule_announced = false, overdue_notified = false,
             time_source = case when wish is null then 'asap' else 'agreed' end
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


-- 0034's, a choice made again counting as not used.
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
  on conflict (tournament_id, player_id, round) do update set wants_at = excluded.wants_at, set_at = now(), used_at = null;
  perform public.schedule_tournament_matches(p_tournament);
end;
$$;


-- 0034's answer: taking back an ask on a match with no time is kept as that
-- player's choice (as soon as possible); an accepted time is an agreed one.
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
    if m.scheduled_at is null then
      -- No time yet: taking it back means as soon as possible, which is
      -- their choice for this match now.
      insert into public.tournament_paces (tournament_id, player_id, round, wants_at, set_at, used_at)
      values (m.tournament_id, p_player, m.round, null, now(), now())
      on conflict (tournament_id, player_id, round) do update set wants_at = null, set_at = now(), used_at = now();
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
         schedule_announced = false, overdue_notified = false, time_source = 'agreed'
   where id = p_match;
  return 'accepted';
end;
$$;


-- 0018's move: the organizer set it.
create or replace function public.move_tournament_match(p_match uuid, p_admin uuid, p_at timestamptz)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.tournament_matches%rowtype;
begin
  if not exists (select 1 from public.admins where player_id = p_admin) then
    raise exception 'Only admins can move a match';
  end if;
  select * into m from public.tournament_matches where id = p_match for update;
  if not found then
    raise exception 'Match not found';
  end if;
  if m.status <> 'ready' or m.player_a is null or m.player_b is null then
    raise exception 'Only a match waiting to be played can be moved';
  end if;
  perform public.check_match_time(p_match, p_at, true);
  update public.tournament_matches
     set scheduled_at = p_at, planned_on = (p_at at time zone public.club_time_zone())::date,
         proposed_at = null, proposed_by = null, schedule_announced = false, overdue_notified = false,
         time_source = 'organizer'
   where id = p_match;
end;
$$;

revoke all on function public.wanted_time(uuid, uuid, integer),
  public.use_pace(uuid, uuid, integer),
  public.schedule_tournament_matches(uuid),
  public.set_tournament_pace(uuid, uuid, integer, timestamptz),
  public.answer_match_time(uuid, uuid, boolean),
  public.move_tournament_match(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.set_tournament_pace(uuid, uuid, integer, timestamptz),
  public.answer_match_time(uuid, uuid, boolean),
  public.move_tournament_match(uuid, uuid, timestamptz)
  to service_role;
