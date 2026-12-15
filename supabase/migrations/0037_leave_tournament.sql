-- 0037_leave_tournament.sql
-- A player still in a tournament can leave it themselves (0036 was the
-- organizer's way): give their place to a player already knocked out of it,
-- who has to accept first, or withdraw.
--
-- Giving a place: the player asks one knocked-out player of the tournament
-- (tournament_place_offers: one open ask per seat). Nothing changes until
-- that player accepts; then they take the seat as when the organizer
-- replaces a player (0036): every result and rating stays as it is, the match
-- keeps its time (as it was agreed: the new player took it on accepting), and
-- the player who left finishes in that round. The player asked can decline;
-- the one who asked can take it back. An ask goes once its match is decided,
-- or its seat or the player asked is taken some other way.
--
-- Withdrawing: the player is out of the tournament for good
-- (tournament_withdrawals). Their opponent goes through without playing, a
-- walkover; when the opponent isn't known yet, whoever comes through to that
-- match goes on the moment they are. A semifinal left that way sends the
-- player to the third-place match, which goes the same way: their opponent
-- there takes third place (nobody does if both semifinal losers withdrew).
-- No rating changes, as with any walkover; season points as for losing those
-- matches. A match with a result waiting to be confirmed is settled first.

create table public.tournament_withdrawals (
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  player_id     uuid not null references public.players (id) on delete cascade,
  withdrawn_at  timestamptz not null default now(),
  primary key (tournament_id, player_id)
);

create table public.tournament_place_offers (
  match_id      uuid not null references public.tournament_matches (id) on delete cascade,
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  from_player   uuid not null references public.players (id) on delete cascade,  -- giving their seat
  to_player     uuid not null references public.players (id) on delete cascade,  -- asked to take it
  offered_at    timestamptz not null default now(),
  primary key (match_id, from_player)
);

create index tournament_place_offers_tid_idx on public.tournament_place_offers (tournament_id);
create index tournament_place_offers_to_idx on public.tournament_place_offers (to_player);

-- Everyone signed in sees who withdrew; an ask only its two players.
alter table public.tournament_withdrawals enable row level security;
alter table public.tournament_place_offers enable row level security;
create policy "tournament withdrawals readable by authenticated"
  on public.tournament_withdrawals for select to authenticated using (true);
create policy "place offers readable by their two players"
  on public.tournament_place_offers for select to authenticated
  using (exists (
    select 1 from public.players p
     where p.user_id = auth.uid()
       and p.id in (tournament_place_offers.from_player, tournament_place_offers.to_player)
  ));
revoke all on public.tournament_withdrawals, public.tournament_place_offers from anon, authenticated;
grant select on public.tournament_withdrawals, public.tournament_place_offers to authenticated;
grant select, insert, update, delete on public.tournament_withdrawals, public.tournament_place_offers to service_role;

-- A walkover because a player withdrew, not yet told to the player who goes
-- through (the Edge Functions claim it).
alter table public.tournament_matches
  add column withdrawal_announced boolean not null default true;

-- ---------------------------------------------------------------------------
-- p_in takes p_out's seat in match p_match: 0036's checks and swap, for the
-- organizer (p_organizer: a time the match has is theirs now) or because
-- p_out asked p_in and they accepted. p_by: who did it. Asks for that seat
-- or to p_in go (p_in has a match now); so does p_in's withdrawal, if they
-- had withdrawn: they're back in.
-- ---------------------------------------------------------------------------

create or replace function public.give_tournament_seat(p_match uuid, p_out uuid, p_in uuid, p_by uuid, p_organizer boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  m        public.tournament_matches%rowtype;
  other    uuid;
  first_in uuid;
begin
  select * into m from public.tournament_matches where id = p_match for update;
  if not found then
    raise exception 'Match not found';
  end if;
  if not exists (select 1 from public.tournaments where id = m.tournament_id and status = 'active') then
    raise exception 'Players can only be replaced while the tournament is being played';
  end if;
  if m.status = 'completed' then
    raise exception 'This match has been played';
  end if;
  if p_out is null or (p_out is distinct from m.player_a and p_out is distinct from m.player_b) then
    raise exception 'Pick one of this match''s players to replace';
  end if;
  if p_in is null or p_in = p_out then
    raise exception 'Pick who takes their place';
  end if;
  if not exists (select 1 from public.tournament_participants
                  where tournament_id = m.tournament_id and player_id = p_in) then
    raise exception 'Only a player from this tournament can take the place';
  end if;
  if exists (select 1 from public.tournament_matches
              where tournament_id = m.tournament_id and status <> 'completed'
                and p_in in (player_a, player_b)) then
    raise exception '% still has a match to play in this tournament',
      coalesce((select display_name from public.players where id = p_in), 'That player');
  end if;

  other := case when m.player_a = p_out then m.player_b else m.player_a end;

  -- No time and nothing asked of anyone after this: the opponent's wish for
  -- this match counts again (0036), before the update below gives it its
  -- time or an ask (0018's trigger).
  if other is not null and m.scheduled_at is null and (m.proposed_at is null or m.proposed_by = p_out) then
    update public.tournament_paces set used_at = null
     where tournament_id = m.tournament_id and player_id = other
       and (round = m.round or (round = 0 and not public.has_played(m.tournament_id, other)));
  end if;

  -- A result waiting to be confirmed is dropped, as with a walkover.
  if m.pending_match_id is not null then
    update public.matches set status = 'rejected' where id = m.pending_match_id and status = 'pending';
  end if;

  -- Back in (before the update: their match mustn't go as a walkover).
  delete from public.tournament_withdrawals where tournament_id = m.tournament_id and player_id = p_in;
  delete from public.tournament_place_offers
   where (match_id = p_match and from_player = p_out)
      or (tournament_id = m.tournament_id and to_player = p_in);

  update public.tournament_matches
     set player_a = case when player_a = p_out then p_in else player_a end,
         player_b = case when player_b = p_out then p_in else player_b end,
         pending_match_id = null,
         -- A time the player going out asked for goes with them.
         proposed_at = case when proposed_by = p_out then null else proposed_at end,
         proposed_by = case when proposed_by = p_out then null else proposed_by end,
         proposal_announced = case when proposed_by = p_out then true else proposal_announced end,
         -- The time it has stays: the organizer's, when they made the change.
         time_source = case when scheduled_at is not null and p_organizer then 'organizer' else time_source end
   where id = p_match;

  -- The seat's first player, if it had been given away before.
  select player_out into first_in from public.tournament_replacements
   where match_id = p_match and player_in = p_out;
  if not found then
    insert into public.tournament_replacements (match_id, tournament_id, player_out, player_in, replaced_by)
    values (p_match, m.tournament_id, p_out, p_in, p_by);
  elsif first_in = p_in then
    delete from public.tournament_replacements where match_id = p_match and player_out = first_in;
  else
    update public.tournament_replacements set player_in = p_in, replaced_by = p_by, replaced_at = now()
     where match_id = p_match and player_out = first_in;
  end if;
end;
$$;

-- The organizer's way (0036), the same as before.
create or replace function public.replace_tournament_player(p_match uuid, p_admin uuid, p_out uuid, p_in uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.admins where player_id = p_admin) then
    raise exception 'Only admins can replace a player';
  end if;
  perform public.give_tournament_seat(p_match, p_out, p_in, p_admin, true);
end;
$$;

-- ---------------------------------------------------------------------------
-- Giving a place: p_from asks p_to (knocked out of the tournament) to take
-- their seat in match p_match; p_to accepts or declines; p_from can take the
-- ask back (returns who was asked).
-- ---------------------------------------------------------------------------

create or replace function public.offer_tournament_place(p_match uuid, p_from uuid, p_to uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  m     public.tournament_matches%rowtype;
  asked uuid;
begin
  select * into m from public.tournament_matches where id = p_match for update;
  if not found then
    raise exception 'Match not found';
  end if;
  if not exists (select 1 from public.tournaments where id = m.tournament_id and status = 'active') then
    raise exception 'You can only give your place while the tournament is being played';
  end if;
  if m.status = 'completed' then
    raise exception 'This match has been played';
  end if;
  if p_from is null or (p_from is distinct from m.player_a and p_from is distinct from m.player_b) then
    raise exception 'Only a player of this match can give their place';
  end if;
  if exists (select 1 from public.tournament_withdrawals where tournament_id = m.tournament_id and player_id = p_from) then
    raise exception 'You have withdrawn from this tournament';
  end if;
  if m.pending_match_id is not null then
    raise exception 'This match has a result waiting to be confirmed';
  end if;
  if p_to is null or p_to = p_from then
    raise exception 'Pick who takes your place';
  end if;
  if not exists (select 1 from public.tournament_participants
                  where tournament_id = m.tournament_id and player_id = p_to) then
    raise exception 'Only a player from this tournament can take your place';
  end if;
  if exists (select 1 from public.tournament_matches
              where tournament_id = m.tournament_id and status <> 'completed'
                and p_to in (player_a, player_b)) then
    raise exception '% still has a match to play in this tournament',
      coalesce((select display_name from public.players where id = p_to), 'That player');
  end if;
  select to_player into asked from public.tournament_place_offers where match_id = p_match and from_player = p_from;
  if found then
    raise exception 'You have already asked %: take that back first',
      coalesce((select display_name from public.players where id = asked), 'someone');
  end if;

  insert into public.tournament_place_offers (match_id, tournament_id, from_player, to_player)
  values (p_match, m.tournament_id, p_from, p_to);
end;
$$;

create or replace function public.cancel_tournament_place_offer(p_match uuid, p_from uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  asked uuid;
begin
  delete from public.tournament_place_offers where match_id = p_match and from_player = p_from
  returning to_player into asked;
  if asked is null then
    raise exception 'There is no ask to take back';
  end if;
  return asked;
end;
$$;

-- 'accepted' (p_to has the seat now) or 'declined'.
create or replace function public.answer_tournament_place_offer(p_match uuid, p_from uuid, p_to uuid, p_accept boolean)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.tournament_matches%rowtype;
begin
  -- The match first, as the swap locks it.
  select * into m from public.tournament_matches where id = p_match for update;
  perform 1 from public.tournament_place_offers
   where match_id = p_match and from_player = p_from and to_player = p_to
     for update;
  if not found then
    raise exception 'This ask is no longer open';
  end if;
  if not p_accept then
    delete from public.tournament_place_offers where match_id = p_match and from_player = p_from;
    return 'declined';
  end if;

  if not exists (select 1 from public.tournaments where id = m.tournament_id and status = 'active') then
    raise exception 'This tournament isn''t being played any more';
  end if;
  if m.status = 'completed' then
    raise exception 'That match has been decided';
  end if;
  if p_from is distinct from m.player_a and p_from is distinct from m.player_b then
    raise exception '% isn''t in that match any more',
      coalesce((select display_name from public.players where id = p_from), 'That player');
  end if;
  if m.pending_match_id is not null then
    raise exception 'That match has a result waiting to be confirmed';
  end if;
  if exists (select 1 from public.tournament_matches
              where tournament_id = m.tournament_id and status <> 'completed'
                and p_to in (player_a, player_b)) then
    raise exception 'You have a match to play in this tournament yourself';
  end if;
  perform public.give_tournament_seat(p_match, p_from, p_to, p_from, false);
  return 'accepted';
end;
$$;

-- ---------------------------------------------------------------------------
-- Withdrawals. settle_withdrawals gives every match ready to be played with a
-- player who withdrew to the other player, as a walkover, and moves them on
-- (in turn, through matches whose other player withdrew too). Both withdrew
-- (only ever the third-place match): it's over with nobody third. Returns
-- how many it settled.
-- ---------------------------------------------------------------------------

create or replace function public.settle_withdrawals(p_tournament uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  m      public.tournament_matches%rowtype;
  a_out  boolean;
  b_out  boolean;
  winner uuid;
  n      integer := 0;
begin
  loop
    select tm.* into m
      from public.tournament_matches tm
     where tm.tournament_id = p_tournament and tm.status = 'ready'
       and tm.player_a is not null and tm.player_b is not null and tm.pending_match_id is null
       and exists (select 1 from public.tournament_withdrawals w
                    where w.tournament_id = p_tournament and w.player_id in (tm.player_a, tm.player_b))
     order by tm.round, tm.slot
     limit 1
     for update;
    exit when not found;
    a_out := exists (select 1 from public.tournament_withdrawals where tournament_id = p_tournament and player_id = m.player_a);
    b_out := exists (select 1 from public.tournament_withdrawals where tournament_id = p_tournament and player_id = m.player_b);
    winner := case when a_out and b_out then null when a_out then m.player_b else m.player_a end;
    update public.tournament_matches
       set winner_id = winner, status = 'completed', walkover = true,
           proposed_at = null, proposed_by = null, proposal_announced = true,
           withdrawal_announced = (winner is null)
     where id = m.id;
    perform public.advance_tournament_winner(p_tournament, m.round, m.slot, winner);
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- p_player leaves the tournament they're playing in. Returns true when that
-- finished it (their walkover was its last match).
create or replace function public.forfeit_tournament(p_tournament uuid, p_player uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  m public.tournament_matches%rowtype;
begin
  if not exists (select 1 from public.tournaments where id = p_tournament and status = 'active') then
    raise exception 'You can only withdraw while the tournament is being played';
  end if;
  if not exists (select 1 from public.tournament_participants where tournament_id = p_tournament and player_id = p_player) then
    raise exception 'You''re not playing in this tournament';
  end if;
  if exists (select 1 from public.tournament_withdrawals where tournament_id = p_tournament and player_id = p_player) then
    raise exception 'You have already withdrawn from this tournament';
  end if;
  select * into m from public.tournament_matches
   where tournament_id = p_tournament and status <> 'completed' and p_player in (player_a, player_b)
   order by round
   limit 1
   for update;
  if not found then
    raise exception 'You have no match left to play in this tournament';
  end if;
  if m.pending_match_id is not null then
    raise exception 'Your match has a result waiting to be confirmed: once it''s settled you can withdraw';
  end if;

  insert into public.tournament_withdrawals (tournament_id, player_id) values (p_tournament, p_player);
  delete from public.tournament_place_offers where tournament_id = p_tournament and from_player = p_player;
  perform public.settle_withdrawals(p_tournament);
  return exists (select 1 from public.tournaments where id = p_tournament and status = 'completed');
end;
$$;

-- 0018's trigger, settling withdrawals first: a match whose players just
-- became known goes straight through as a walkover when one of them
-- withdrew (whichever way it got its players: a result, a walkover, the
-- third-place match filling); the rest get their time as before.
create or replace function public.schedule_changed_matches()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  tid         uuid;
  unscheduled boolean;
begin
  if pg_trigger_depth() > 1 then
    return null;
  end if;
  for tid, unscheduled in
    select n.tournament_id, bool_or(n.scheduled_at is null)
      from new_rows n
     where n.status = 'ready' and n.player_a is not null and n.player_b is not null
     group by n.tournament_id
  loop
    if public.settle_withdrawals(tid) > 0 or unscheduled then
      perform public.schedule_tournament_matches(tid);
    end if;
  end loop;
  return null;
end;
$$;

-- A decided match's asks go (it was played, or given as a walkover).
create or replace function public.drop_decided_place_offers()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.tournament_place_offers where match_id = new.id;
  return null;
end;
$$;

create trigger tournament_matches_drop_place_offers
  after update of status on public.tournament_matches
  for each row
  when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.drop_decided_place_offers();

-- ---------------------------------------------------------------------------
-- Access: the match-schedule Edge Function calls these as the service role.
-- ---------------------------------------------------------------------------

revoke all on function
  public.give_tournament_seat(uuid, uuid, uuid, uuid, boolean),
  public.settle_withdrawals(uuid),
  public.drop_decided_place_offers(),
  public.offer_tournament_place(uuid, uuid, uuid),
  public.cancel_tournament_place_offer(uuid, uuid),
  public.answer_tournament_place_offer(uuid, uuid, uuid, boolean),
  public.forfeit_tournament(uuid, uuid)
  from public, anon, authenticated;
grant execute on function
  public.offer_tournament_place(uuid, uuid, uuid),
  public.cancel_tournament_place_offer(uuid, uuid),
  public.answer_tournament_place_offer(uuid, uuid, uuid, boolean),
  public.forfeit_tournament(uuid, uuid)
  to service_role;
