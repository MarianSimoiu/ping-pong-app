-- 0032_ready_to_play.sql
-- "Ready to play": a player switches it on (on Home) to say they can play
-- today. It lasts for the club day and is gone the next: ready_on is that
-- day, so nothing has to switch it off. Everyone sees who's ready, and can
-- ping them ("Ana wants to play", a push notification, through the
-- ready-to-play Edge Function). Only players who are ready can be pinged, the
-- same player at most once every 30 minutes, and pinging makes you ready too.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- Who's ready, on which club day, and since when.
create table public.ready_to_play (
  player_id  uuid primary key references public.players (id) on delete cascade,
  ready_on   date not null,
  since      timestamptz not null default now()
);

-- Every ping: who called whom to play, and when.
create table public.play_pings (
  id           uuid primary key default gen_random_uuid(),
  from_player  uuid not null references public.players (id) on delete cascade,
  to_player    uuid not null references public.players (id) on delete cascade,
  created_at   timestamptz not null default now(),
  constraint ping_not_yourself check (from_player <> to_player)
);

create index play_pings_to_idx on public.play_pings (to_player, created_at desc);
create index play_pings_pair_idx on public.play_pings (from_player, to_player, created_at desc);

-- Everyone signed in sees who's ready; a ping only its two players.
alter table public.ready_to_play enable row level security;
alter table public.play_pings enable row level security;
create policy "ready players readable by authenticated"
  on public.ready_to_play for select to authenticated using (true);
create policy "pings readable by their two players"
  on public.play_pings for select to authenticated
  using (exists (
    select 1 from public.players p
     where p.user_id = auth.uid() and p.id in (play_pings.from_player, play_pings.to_player)
  ));
revoke all on public.ready_to_play, public.play_pings from anon, authenticated;
grant select on public.ready_to_play, public.play_pings to authenticated;
grant select, insert, update, delete on public.ready_to_play, public.play_pings to service_role;

-- ---------------------------------------------------------------------------
-- Functions (the ready-to-play Edge Function calls these as the service role)
-- ---------------------------------------------------------------------------

-- How soon the same player can ping the same player again.
create or replace function public.ping_cooldown()
returns interval
language sql
immutable
as $$ select interval '30 minutes' $$;

grant execute on function public.ping_cooldown() to authenticated, service_role;

create or replace function public.is_ready_today(p_player uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.ready_to_play r
     where r.player_id = p_player and r.ready_on = public.club_today()
  )
$$;

-- On: ready for the rest of today (since now, or since earlier today if they
-- already were). Off: not ready. Returns since when they're ready, or null.
create or replace function public.set_ready(p_player uuid, p_on boolean)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare
  today  date := public.club_today();
  s      timestamptz;
begin
  if not p_on then
    delete from public.ready_to_play where player_id = p_player;
    return null;
  end if;
  insert into public.ready_to_play (player_id, ready_on, since)
  values (p_player, today, now())
  on conflict (player_id) do update
    set since = case when public.ready_to_play.ready_on = today then public.ready_to_play.since else now() end,
        ready_on = today
  returning since into s;
  return s;
end;
$$;

-- Pings players to play: each one that's ready today, unless it's you or you
-- pinged them in the last 30 minutes. You're ready from then on too. Returns
-- every player asked for: pinged, or why not ('yourself', 'not ready',
-- 'pinged recently').
create or replace function public.ping_players(p_from uuid, p_to uuid[])
returns table (player_id uuid, pinged boolean, reason text)
language plpgsql
security definer
set search_path = public
as $$
declare
  target  uuid;
begin
  if coalesce(cardinality(p_to), 0) = 0 then
    return;
  end if;
  if cardinality(p_to) > 50 then
    raise exception 'Ping at most 50 players at once.';
  end if;
  perform public.set_ready(p_from, true);

  foreach target in array array(select distinct t from unnest(p_to) t) loop
    player_id := target;
    pinged := false;
    if target = p_from then
      reason := 'yourself';
    elsif not public.is_ready_today(target) then
      reason := 'not ready';
    elsif exists (
      select 1 from public.play_pings x
       where x.from_player = p_from and x.to_player = target
         and x.created_at > now() - public.ping_cooldown()
    ) then
      reason := 'pinged recently';
    else
      insert into public.play_pings (from_player, to_player) values (p_from, target);
      pinged := true;
      reason := null;
    end if;
    return next;
  end loop;
end;
$$;

revoke all on function public.is_ready_today(uuid),
  public.set_ready(uuid, boolean),
  public.ping_players(uuid, uuid[])
  from public, anon, authenticated;
grant execute on function public.set_ready(uuid, boolean),
  public.ping_players(uuid, uuid[])
  to service_role;
