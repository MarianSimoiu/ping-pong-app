// Telling players when their tournament matches are (migration 0018 gives
// the times), when an opponent's withdrawal put them through (0037) and when
// an ask to take a place went with its match (0037), and the admins when a
// match wasn't played.

import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

import {
  matchOverdue,
  matchScheduled,
  matchTimeRequested,
  placeOfferOff,
  type PushMessage,
  withdrawalWalkover,
} from './messages.ts';
import { notifyEach } from './notify.ts';
import { clubDate, clubDayStart, matchName } from './rounds.ts';

type Note = { playerId: string; message: PushMessage };
type Send = (admin: SupabaseClient, notes: Note[]) => Promise<void>;

// What the app asks match-schedule for (pure, testable). The database checks
// the rules themselves (who, when, no clash on the table).
export type ScheduleRequest =
  | { action: 'pace'; tournamentId: string; round: number | null; at: string | null }
  | { action: 'propose' | 'move'; matchId: string; at: string }
  | { action: 'accept' | 'decline' | 'withdraw'; matchId: string }
  | { action: 'dates'; tournamentId: string; round: number; startsOn: string; endsOn: string }
  | { action: 'walkover'; matchId: string; winnerId: string }
  | { action: 'replace'; matchId: string; outId: string; inId: string }
  // A player leaving (0037): withdraw from the tournament, or ask a player
  // already out of it to take their seat (who accepts or declines; the one
  // who asked can take it back).
  | { action: 'forfeit'; tournamentId: string }
  | { action: 'offer_place'; matchId: string; toId: string }
  | { action: 'cancel_place'; matchId: string }
  | { action: 'accept_place' | 'decline_place'; matchId: string; fromId: string };

export const ADMIN_ACTIONS = ['move', 'dates', 'walkover', 'replace'] as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function parseScheduleRequest(
  body: Record<string, unknown>,
): { ok: true; value: ScheduleRequest } | { ok: false; error: string } {
  const action = body.action;
  if (action === 'pace') {
    const tournamentId = text(body.tournamentId);
    if (!tournamentId) return { ok: false, error: 'tournamentId is required' };
    const round = body.round ?? null;
    if (round !== null && (typeof round !== 'number' || !Number.isInteger(round) || round < 1)) {
      return { ok: false, error: 'Which match?' };
    }
    const pace = parsePace({ at: body.at ?? null });
    if (pace === 'bad' || !pace) return { ok: false, error: 'Pick a day and a time' };
    return { ok: true, value: { action, tournamentId, round, at: pace.at } };
  }
  if (action === 'dates') {
    const tournamentId = text(body.tournamentId);
    const round = body.round;
    const startsOn = text(body.startsOn);
    const endsOn = text(body.endsOn);
    if (!tournamentId) return { ok: false, error: 'tournamentId is required' };
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 1) return { ok: false, error: 'Which round?' };
    if (!startsOn || !DAY.test(startsOn) || !endsOn || !DAY.test(endsOn)) return { ok: false, error: 'Pick the first and last day' };
    return { ok: true, value: { action, tournamentId, round, startsOn, endsOn } };
  }
  if (action === 'forfeit') {
    const tournamentId = text(body.tournamentId);
    if (!tournamentId) return { ok: false, error: 'tournamentId is required' };
    return { ok: true, value: { action, tournamentId } };
  }
  const matchId = text(body.tournamentMatchId);
  if (!matchId) return { ok: false, error: 'tournamentMatchId is required' };
  if (action === 'propose' || action === 'move') {
    const at = typeof body.at === 'string' ? new Date(body.at) : null;
    if (!at || Number.isNaN(at.getTime())) return { ok: false, error: 'Pick a day and a time' };
    return { ok: true, value: { action, matchId, at: at.toISOString() } };
  }
  if (action === 'accept' || action === 'decline' || action === 'withdraw') return { ok: true, value: { action, matchId } };
  if (action === 'walkover') {
    const winnerId = text(body.winnerId);
    if (!winnerId) return { ok: false, error: 'Who goes through?' };
    return { ok: true, value: { action, matchId, winnerId } };
  }
  if (action === 'replace') {
    const outId = text(body.outId);
    const inId = text(body.inId);
    if (!outId) return { ok: false, error: "Who can't play?" };
    if (!inId) return { ok: false, error: 'Who takes their place?' };
    return { ok: true, value: { action, matchId, outId, inId } };
  }
  if (action === 'offer_place') {
    const toId = text(body.toId);
    if (!toId) return { ok: false, error: 'Who takes your place?' };
    return { ok: true, value: { action, matchId, toId } };
  }
  if (action === 'cancel_place') return { ok: true, value: { action, matchId } };
  if (action === 'accept_place' || action === 'decline_place') {
    const fromId = text(body.fromId);
    if (!fromId) return { ok: false, error: 'Whose ask?' };
    return { ok: true, value: { action, matchId, fromId } };
  }
  return {
    ok: false,
    error:
      'action must be pace, propose, accept, decline, withdraw, move, dates, walkover, replace, forfeit, offer_place, cancel_place, accept_place or decline_place',
  };
}

// When a player would like to play a match (migration 0034): `at`, or as
// soon as possible (null). Sent with a registration, and with a result that
// takes the player to another match.
export type PaceChoice = { at: string | null };

// A pace from a request body: null if there's none, 'bad' if it can't be read.
export function parsePace(v: unknown): PaceChoice | null | 'bad' {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object') return 'bad';
  const at = (v as { at?: unknown }).at;
  if (at === undefined || at === null) return { at: null };
  if (typeof at !== 'string') return 'bad';
  const when = new Date(at);
  return Number.isNaN(when.getTime()) ? 'bad' : { at: when.toISOString() };
}

// Keeps a player's choice for their next match, after the one in `round`
// (the final, or the third-place match after a semifinal): nothing after the
// last round. The database's message if it refuses the time, else null.
export async function chooseNextMatchPace(
  admin: SupabaseClient,
  o: { tournamentId: string; playerId: string; round: number; totalRounds: number; pace: PaceChoice | null },
): Promise<string | null> {
  if (!o.pace || o.round >= o.totalRounds) return null;
  const { error } = await admin.rpc('set_tournament_pace', {
    p_tournament: o.tournamentId,
    p_player: o.playerId,
    p_round: o.round + 1,
    p_at: o.pace.at,
  });
  return error ? error.message : null;
}

async function names(admin: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  const { data, error } = await admin.from('players').select('id, display_name').in('id', ids);
  if (error) throw error;
  return new Map((data ?? []).map((p: { id: string; display_name: string }) => [p.id, p.display_name]));
}

// Tells both players of each match in the tournament that got a time (or a
// new one) they haven't been told: claimed first, so two calls can't both
// send it. `skip` already knows (the player who just accepted the time);
// `moved` for a time that changed. And a time asked for from the players'
// wishes (0034), to the player asked. Never throws.
export async function announceSchedules(
  admin: SupabaseClient,
  tournamentId: string,
  opts: { skip?: string; moved?: boolean } = {},
  send: Send = notifyEach,
): Promise<void> {
  try {
    const { data: claimed, error } = await admin
      .from('tournament_matches')
      .update({ schedule_announced: true })
      .eq('tournament_id', tournamentId)
      .eq('schedule_announced', false)
      .eq('status', 'ready')
      .not('scheduled_at', 'is', null)
      .select('round, slot, player_a, player_b, scheduled_at');
    if (error) throw error;
    const { data: asked, error: askedError } = await admin
      .from('tournament_matches')
      .update({ proposal_announced: true })
      .eq('tournament_id', tournamentId)
      .eq('proposal_announced', false)
      .eq('status', 'ready')
      .not('proposed_at', 'is', null)
      .select('round, slot, player_a, player_b, proposed_at, proposed_by');
    if (askedError) throw askedError;
    if ((!claimed || claimed.length === 0) && (!asked || asked.length === 0)) return;

    const { data: t, error: tError } = await admin.from('tournaments').select('name, size').eq('id', tournamentId).single();
    if (tError) throw tError;
    const total = Math.log2(t.size);
    const nameOf = await names(admin, [...(claimed ?? []), ...(asked ?? [])].flatMap((m) => [m.player_a, m.player_b]));

    const notes: Note[] = [];
    for (const m of asked ?? []) {
      const other = m.proposed_by === m.player_a ? m.player_b : m.player_a;
      notes.push({
        playerId: other,
        message: matchTimeRequested({
          tournamentId,
          tournament: t.name,
          match: matchName(m.round, total, m.slot),
          asker: nameOf.get(m.proposed_by) ?? 'Your opponent',
          at: m.proposed_at,
        }),
      });
    }
    for (const m of claimed ?? []) {
      for (const [me, them] of [[m.player_a, m.player_b], [m.player_b, m.player_a]] as [string, string][]) {
        if (me === opts.skip) continue;
        notes.push({
          playerId: me,
          message: matchScheduled({
            tournamentId,
            tournament: t.name,
            match: matchName(m.round, total, m.slot),
            opponent: nameOf.get(them) ?? 'your opponent',
            at: m.scheduled_at,
            moved: !!opts.moved,
          }),
        });
      }
    }
    if (notes.length > 0) await send(admin, notes);
  } catch (e) {
    console.warn('Schedule announcement failed', e);
  }
}

// Tells each player who went through because their opponent withdrew
// (0037: when they did, or when this player came through to them). Claimed
// first, so two calls can't both send it. Returns who went through (for their
// rewards: a final won this way makes a champion). Never throws.
export async function announceWithdrawals(
  admin: SupabaseClient,
  tournamentId: string,
  send: Send = notifyEach,
): Promise<string[]> {
  try {
    const { data: claimed, error } = await admin
      .from('tournament_matches')
      .update({ withdrawal_announced: true })
      .eq('tournament_id', tournamentId)
      .eq('withdrawal_announced', false)
      .select('round, slot, player_a, player_b, winner_id');
    if (error) throw error;
    const won = (claimed ?? []).filter((m) => m.winner_id && m.player_a && m.player_b);
    if (won.length === 0) return [];

    const { data: t, error: tError } = await admin.from('tournaments').select('name, size').eq('id', tournamentId).single();
    if (tError) throw tError;
    const total = Math.log2(t.size);
    const nameOf = await names(admin, won.flatMap((m) => [m.player_a, m.player_b]));
    await send(
      admin,
      won.map((m) => ({
        playerId: m.winner_id,
        message: withdrawalWalkover({
          tournamentId,
          tournament: t.name,
          match: matchName(m.round, total, m.slot),
          withdrawn: nameOf.get(m.winner_id === m.player_a ? m.player_b : m.player_a) ?? 'Your opponent',
        }),
      })),
    );
    return won.map((m) => m.winner_id);
  } catch (e) {
    console.warn('Withdrawal announcement failed', e);
    return [];
  }
}

// An open ask to take a player's place (0037).
export type PlaceAsk = { match_id: string; from_player: string; to_player: string };

// The open asks in a tournament: read before a change, to tell who an ask
// that went was meant for. Never throws (none, when they can't be read).
export async function asksIn(admin: SupabaseClient, tournamentId: string): Promise<PlaceAsk[]> {
  const { data, error } = await admin
    .from('tournament_place_offers')
    .select('match_id, from_player, to_player')
    .eq('tournament_id', tournamentId);
  if (error) {
    console.warn('Could not read the asks to take a place', error);
    return [];
  }
  return (data ?? []) as PlaceAsk[];
}

// Asks from `before` whose match has been decided since (played, or given
// as a walkover): 0037 dropped them, and the player asked is told it's off.
// Returns who was told. Never throws.
export async function announceDecidedAsks(
  admin: SupabaseClient,
  tournamentId: string,
  before: PlaceAsk[],
  send: Send = notifyEach,
): Promise<string[]> {
  if (before.length === 0) return [];
  try {
    const { data: decided, error } = await admin
      .from('tournament_matches')
      .select('id, round, slot')
      .in('id', [...new Set(before.map((o) => o.match_id))])
      .eq('status', 'completed');
    if (error) throw error;
    const done = new Map((decided ?? []).map((m: { id: string; round: number; slot: number }) => [m.id, m]));
    const gone = before.filter((o) => done.has(o.match_id));
    if (gone.length === 0) return [];

    const { data: t, error: tError } = await admin.from('tournaments').select('name, size').eq('id', tournamentId).single();
    if (tError) throw tError;
    const total = Math.log2(t.size);
    const nameOf = await names(admin, gone.map((o) => o.from_player));
    await send(
      admin,
      gone.map((o) => {
        const m = done.get(o.match_id)!;
        return {
          playerId: o.to_player,
          message: placeOfferOff({
            tournamentId,
            tournament: t.name,
            match: matchName(m.round, total, m.slot),
            from: nameOf.get(o.from_player) ?? 'A player',
          }),
        };
      }),
    );
    return gone.map((o) => o.to_player);
  } catch (e) {
    console.warn('Announcing the asks that went failed', e);
    return [];
  }
}

// Tells the admins about every match still not played the day after its
// date (once each). Never throws.
export async function announceOverdue(admin: SupabaseClient, now = new Date(), send: Send = notifyEach): Promise<void> {
  try {
    const todayStarts = clubDayStart(clubDate(now)).toISOString();
    const { data: claimed, error } = await admin
      .from('tournament_matches')
      .update({ overdue_notified: true })
      .eq('status', 'ready')
      .eq('overdue_notified', false)
      .lt('scheduled_at', todayStarts)
      .select('tournament_id, round, slot, player_a, player_b, scheduled_at, pending_match_id');
    if (error) throw error;
    if (!claimed || claimed.length === 0) return;

    const [{ data: admins, error: aError }, { data: tournaments, error: tError }] = await Promise.all([
      admin.from('admins').select('player_id'),
      admin.from('tournaments').select('id, name, size').in('id', [...new Set(claimed.map((m) => m.tournament_id))]),
    ]);
    if (aError) throw aError;
    if (tError) throw tError;
    const byId = new Map((tournaments ?? []).map((t: { id: string; name: string; size: number }) => [t.id, t]));
    const nameOf = await names(admin, claimed.flatMap((m) => [m.player_a, m.player_b]));
    // Results one player recorded and the other hasn't confirmed (0028): who recorded each.
    const pendingIds = claimed.map((m) => m.pending_match_id).filter((id): id is string => !!id);
    const recorderOf = new Map<string, string>();
    if (pendingIds.length > 0) {
      const { data: pending, error: pError } = await admin.from('matches').select('id, created_by').in('id', pendingIds);
      if (pError) throw pError;
      for (const p of (pending ?? []) as { id: string; created_by: string }[]) recorderOf.set(p.id, p.created_by);
    }

    const notes: Note[] = [];
    for (const m of claimed) {
      const t = byId.get(m.tournament_id);
      if (!t) continue;
      const recorder = m.pending_match_id ? recorderOf.get(m.pending_match_id) : undefined;
      const waiting = recorder ? (recorder === m.player_a ? m.player_b : m.player_a) : undefined;
      const message = matchOverdue({
        tournamentId: m.tournament_id,
        tournament: t.name,
        match: matchName(m.round, Math.log2(t.size), m.slot),
        playerA: nameOf.get(m.player_a) ?? '?',
        playerB: nameOf.get(m.player_b) ?? '?',
        at: m.scheduled_at,
        recordedBy: recorder ? nameOf.get(recorder) ?? '?' : null,
        waitingFor: waiting ? nameOf.get(waiting) ?? '?' : null,
      });
      for (const a of admins ?? []) notes.push({ playerId: a.player_id, message });
    }
    if (notes.length > 0) await send(admin, notes);
  } catch (e) {
    console.warn('Overdue announcement failed', e);
  }
}
