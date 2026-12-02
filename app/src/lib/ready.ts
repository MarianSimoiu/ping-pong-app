import * as demo from '@/lib/demo';
import { DEMO } from '@/lib/env';
import { clubDay, clubMoment } from '@/lib/schedule';
import { functionErrorMessage, supabase } from '@/lib/supabase';

// "Ready to play" (migration 0032): a player switches it on (Home) to say they
// can play today; it's off again the next day (midnight, club time). Everyone
// sees who's ready, and can ping them to play: only players who are ready,
// the same one at most once every 30 minutes. Pinging makes you ready too.

// Keep in step with ping_cooldown() in 0032_ready_to_play.sql.
export const PING_COOLDOWN_MS = 30 * 60_000;

export type ReadyPlayer = {
  playerId: string;
  name: string;
  avatarUrl: string | null;
  rating: number | null;
  since: string;
};

export type ReadyState = {
  today: string; // the club day
  meSince: string | null; // when you got ready today; null: not ready
  others: ReadyPlayer[]; // everyone else who's ready today, earliest first
  pingedAt: Record<string, string>; // your pings in the last 30 minutes, by player
  pingsToMe: { fromId: string; name: string; at: string }[]; // today's, newest first
};

export type PingResult = {
  playerId: string;
  pinged: boolean;
  reason: 'yourself' | 'not ready' | 'pinged recently' | null;
  notified: boolean; // they have notifications on somewhere
};

const one = <T>(x: T | T[] | null | undefined): T | null => (Array.isArray(x) ? (x[0] ?? null) : (x ?? null));

// Whether the server side is there yet (0032 deployed; the app can go live
// first): until then its What's new note waits.
export async function readyToPlayLive(): Promise<boolean> {
  if (DEMO) return true;
  const { error } = await supabase.from('ready_to_play').select('player_id').limit(1);
  return !error;
}

// Who's ready today (for the leaderboard's 🟢).
export async function fetchReadyIds(): Promise<Set<string>> {
  if (DEMO) return demo.demoReadyIds();
  const { data, error } = await supabase.from('ready_to_play').select('player_id').eq('ready_on', clubDay(Date.now()));
  if (error) throw error;
  return new Set((data ?? []).map((r: any) => r.player_id as string));
}

export async function fetchReadyState(myPlayerId: string): Promise<ReadyState> {
  if (DEMO) return demo.demoReadyState();
  const now = Date.now();
  const today = clubDay(now);
  const [ready, sent, received] = await Promise.all([
    supabase
      .from('ready_to_play')
      .select('player_id, since, player:players!ready_to_play_player_id_fkey(display_name, avatar_url, rating:player_ratings(rating))')
      .eq('ready_on', today)
      .order('since'),
    supabase
      .from('play_pings')
      .select('to_player, created_at')
      .eq('from_player', myPlayerId)
      .gte('created_at', new Date(now - PING_COOLDOWN_MS).toISOString()),
    supabase
      .from('play_pings')
      .select('from_player, created_at, sender:players!play_pings_from_player_fkey(display_name)')
      .eq('to_player', myPlayerId)
      .gte('created_at', clubMoment(today, '00:00').toISOString())
      .order('created_at', { ascending: false })
      .limit(5),
  ]);
  if (ready.error) throw ready.error;
  if (sent.error) throw sent.error;
  if (received.error) throw received.error;

  const rows = (ready.data ?? []) as any[];
  const mine = rows.find((r) => r.player_id === myPlayerId);
  const pingedAt: Record<string, string> = {};
  for (const p of (sent.data ?? []) as any[]) {
    if (!pingedAt[p.to_player] || p.created_at > pingedAt[p.to_player]) pingedAt[p.to_player] = p.created_at;
  }
  return {
    today,
    meSince: mine?.since ?? null,
    others: rows
      .filter((r) => r.player_id !== myPlayerId)
      .map((r) => {
        const player = one<any>(r.player);
        return {
          playerId: r.player_id,
          name: player?.display_name ?? 'Someone',
          avatarUrl: player?.avatar_url ?? null,
          rating: one<any>(player?.rating)?.rating ?? null,
          since: r.since,
        };
      }),
    pingedAt,
    pingsToMe: ((received.data ?? []) as any[]).map((p) => ({
      fromId: p.from_player,
      name: one<any>(p.sender)?.display_name ?? 'Someone',
      at: p.created_at,
    })),
  };
}

// Ready for the rest of today, or not. Since when you're ready, or null.
export async function setReady(on: boolean): Promise<string | null> {
  if (DEMO) return demo.demoSetReady(on);
  const { data, error } = await supabase.functions.invoke<{ since: string | null }>('ready-to-play', {
    body: { action: 'set', on },
  });
  if (error) throw new Error(await functionErrorMessage(error));
  return data?.since ?? null;
}

// Ping ready players to play.
export async function pingPlayers(playerIds: string[]): Promise<PingResult[]> {
  if (DEMO) return demo.demoPing(playerIds);
  const { data, error } = await supabase.functions.invoke<{ results: PingResult[] }>('ready-to-play', {
    body: { action: 'ping', to: playerIds },
  });
  if (error) throw new Error(await functionErrorMessage(error));
  return data?.results ?? [];
}

// Whether you can ping this player again now (30 minutes after your last ping).
export function canPing(s: ReadyState, playerId: string, now: number = Date.now()): boolean {
  const last = s.pingedAt[playerId];
  return !last || now - Date.parse(last) >= PING_COOLDOWN_MS;
}
