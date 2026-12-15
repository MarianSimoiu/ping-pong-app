-- 0036_replace_player.sql
-- Someone can't go on in a tournament (they're ill, say) and a player already
-- knocked out of it takes their place, when the two agree: the organizer puts
-- the new player in their seat for their next match. Only that match changes.
-- Every result so far (theirs and everyone's) and every rating stays as it
-- is; the player who goes out keeps their wins and finishes in the round
-- they left (season points as for losing that match, points.ts); whoever
-- comes in plays the match as their own from then on.
--
-- The match keeps its time: either player can still ask to move it, and the
-- organizer can move it. A time the player going out had asked for goes with
-- them; one asked of them is now for the new player to answer. A match with
-- no time yet gets one (or an ask) as usual, the opponent's wish counting
-- again. A result one of them recorded that wasn't confirmed yet is dropped,
-- as with a walkover.
--
-- tournament_replacements keeps who took whose seat in each match, for
-- everyone to see and for the placements: one row per seat, its first player
-- and whoever has it now. Replacing the new player again changes the row;
-- putting the first player back removes it.

create table public.tournament_replacements (
  match_id      uuid not null references public.tournament_matches (id) on delete cascade,
  tournament_id uuid not null references public.tournaments (id) on delete cascade,
  player_out    uuid not null references public.players (id) on delete cascade,  -- the seat's first player
  player_in     uuid not null references public.players (id) on delete cascade,  -- who has it now
  replaced_by   uuid references public.players (id) on delete set null,          -- the admin
  replaced_at   timestamptz not null default now(),
  primary key (match_id, player_out)
);

create index tournament_replacements_tid_idx on public.tournament_replacements (tournament_id);

alter table public.tournament_replacements enable row level security;
create policy "tournament replacements readable by authenticated"
  on public.tournament_replacements for select to authenticated using (true);
revoke all on public.tournament_replacements from anon, authenticated;
grant select on public.tournament_replacements to authenticated;
grant select, insert, update, delete on public.tournament_replacements to service_role;

-- ---------------------------------------------------------------------------
-- An admin puts p_in in p_out's seat in match p_match (see the top). p_in has
-- to be a player of the tournament with no match left to play in it.
-- ---------------------------------------------------------------------------

create or replace function public.replace_tournament_player(p_match uuid, p_admin uuid, p_out uuid, p_in uuid)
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
  if not exists (select 1 from public.admins where player_id = p_admin) then
    raise exception 'Only admins can replace a player';
  end if;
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
  -- this match counts again (the new player's is as soon as possible, unless
  -- they choose), so that the update below gives it its time or an ask as
  -- usual (0018's trigger).
  if other is not null and m.scheduled_at is null and (m.proposed_at is null or m.proposed_by = p_out) then
    update public.tournament_paces set used_at = null
     where tournament_id = m.tournament_id and player_id = other
       and (round = m.round or (round = 0 and not public.has_played(m.tournament_id, other)));
  end if;

  -- A result waiting to be confirmed is dropped, as with a walkover.
  if m.pending_match_id is not null then
    update public.matches set status = 'rejected' where id = m.pending_match_id and status = 'pending';
  end if;

  update public.tournament_matches
     set player_a = case when player_a = p_out then p_in else player_a end,
         player_b = case when player_b = p_out then p_in else player_b end,
         pending_match_id = null,
         -- A time the player going out asked for goes with them.
         proposed_at = case when proposed_by = p_out then null else proposed_at end,
         proposed_by = case when proposed_by = p_out then null else proposed_by end,
         proposal_announced = case when proposed_by = p_out then true else proposal_announced end,
         -- The time it has stays: now the organizer's.
         time_source = case when scheduled_at is not null then 'organizer' else time_source end
   where id = p_match;

  -- The seat's first player, if it had been given away before.
  select player_out into first_in from public.tournament_replacements
   where match_id = p_match and player_in = p_out;
  if not found then
    insert into public.tournament_replacements (match_id, tournament_id, player_out, player_in, replaced_by)
    values (p_match, m.tournament_id, p_out, p_in, p_admin);
  elsif first_in = p_in then
    delete from public.tournament_replacements where match_id = p_match and player_out = first_in;
  else
    update public.tournament_replacements set player_in = p_in, replaced_by = p_admin, replaced_at = now()
     where match_id = p_match and player_out = first_in;
  end if;
end;
$$;

revoke all on function public.replace_tournament_player(uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.replace_tournament_player(uuid, uuid, uuid, uuid) to service_role;
