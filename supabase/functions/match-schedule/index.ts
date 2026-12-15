// Edge Function: match-schedule
//
// When tournament matches are played (migrations 0018 and 0034), and players
// leaving (0036, 0037). A player in a tournament:
//   pace      { tournamentId, round, at }   when they'd like to play their
//                                           match in `round` (null: their first
//                                           one, before the draw): `at`, or as
//                                           soon as possible (null)
//   forfeit   { tournamentId }              withdraw: whoever they'd play next
//                                           goes through without playing
// The two players of a match:
//   propose   { tournamentMatchId, at }    another time (11:00-18:00 club time,
//                                           from today up to a day after the
//                                           planned day); the other is asked
//   accept    { tournamentMatchId }         the other player: the match moves
//   decline   { tournamentMatchId }         ...or keeps its time
//   withdraw  { tournamentMatchId }         the one who proposed takes it back
//   offer_place  { tournamentMatchId, toId }   ask a player already out of the
//                                           tournament to take their seat
//   cancel_place { tournamentMatchId }      ...take that ask back
// The player asked:
//   accept_place  { tournamentMatchId, fromId }   take fromId's seat
//   decline_place { tournamentMatchId, fromId }
// Admins:
//   move      { tournamentMatchId, at }    any future time
//   dates     { tournamentId, round, startsOn, endsOn }   a round's days
//   walkover  { tournamentMatchId, winnerId }   the winner goes through unplayed
//   replace   { tournamentMatchId, outId, inId }   a player already out of the
//                                           tournament takes outId's seat (0036)
// The database checks every rule (who, when, no clash on the one table) and
// says why when it refuses. Everyone concerned gets a notification.

import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

import { corsHeaders, jsonResponse } from '../_shared/cors.ts';
import { caller } from '../_shared/caller.ts';
import {
  matchTimeDeclined,
  matchTimeProposed,
  matchTimeRequested,
  placeDeclined,
  placeOffered,
  placeOfferOff,
  placeTaken,
  playerReplaced,
  playerWithdrew,
  type PushMessage,
  walkoverGiven,
} from '../_shared/messages.ts';
import { afterResponse, notifyEach, notifyPlayers } from '../_shared/notify.ts';
import { announceRewards } from '../_shared/rewards.ts';
import { matchName } from '../_shared/rounds.ts';
import {
  ADMIN_ACTIONS,
  announceDecidedAsks,
  announceSchedules,
  announceWithdrawals,
  asksIn,
  parseScheduleRequest,
  type PlaceAsk,
} from '../_shared/schedule.ts';
import { awardSeasonPoints } from '../_shared/season.ts';
import { errorMessage, isRuleError } from '../_shared/tournaments.ts';

const refused = (error: unknown) => jsonResponse({ error: errorMessage(error) }, isRuleError(error) ? 400 : 500);

type Note = { playerId: string; message: PushMessage };
type Ask = PlaceAsk;

async function namesOf(admin: SupabaseClient, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map();
  const { data } = await admin.from('players').select('id, display_name').in('id', wanted);
  return new Map((data ?? []).map((p: { id: string; display_name: string }) => [p.id, p.display_name]));
}

// Admins to tell about a change in a tournament, but not `skip` (who made it).
async function adminsBut(admin: SupabaseClient, skip: string[]): Promise<string[]> {
  const { data } = await admin.from('admins').select('player_id');
  return (data ?? []).map((r: { player_id: string }) => r.player_id).filter((id: string) => !skip.includes(id));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const who = await caller(req);
    if (who instanceof Response) return who;
    const { admin, playerId, isAdmin } = who;

    const parsed = parseScheduleRequest(await req.json());
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, 400);
    const a = parsed.value;
    if ((ADMIN_ACTIONS as readonly string[]).includes(a.action) && !isAdmin) {
      return jsonResponse({ error: 'Only admins can do that' }, 403);
    }

    if (a.action === 'pace') {
      const { error } = await admin.rpc('set_tournament_pace', {
        p_tournament: a.tournamentId,
        p_player: playerId,
        p_round: a.round,
        p_at: a.at,
      });
      if (error) return refused(error);
      // It may have given their match a time, or asked the other player for one.
      await afterResponse(announceSchedules(admin, a.tournamentId));
      return jsonResponse({ at: a.at });
    }

    if (a.action === 'dates') {
      const { data: moved, error } = await admin.rpc('set_round_dates', {
        p_tournament: a.tournamentId,
        p_admin: playerId,
        p_round: a.round,
        p_starts: a.startsOn,
        p_ends: a.endsOn,
      });
      if (error) return refused(error);
      await afterResponse(announceSchedules(admin, a.tournamentId, { moved: true }));
      return jsonResponse({ moved });
    }

    if (a.action === 'forfeit') {
      // For the messages: the match they leave, and an ask they had open.
      const [{ data: t }, { data: open }, asks] = await Promise.all([
        admin.from('tournaments').select('name, size').eq('id', a.tournamentId).maybeSingle(),
        admin
          .from('tournament_matches')
          .select('id, round, slot, player_a, player_b')
          .eq('tournament_id', a.tournamentId)
          .neq('status', 'completed'),
        asksIn(admin, a.tournamentId),
      ]);
      const { data: finished, error } = await admin.rpc('forfeit_tournament', {
        p_tournament: a.tournamentId,
        p_player: playerId,
      });
      if (error) return refused(error);

      const left = (open ?? []).find((m: { player_a: string | null; player_b: string | null }) =>
        m.player_a === playerId || m.player_b === playerId
      );
      const total = Math.log2(t?.size ?? 2);
      const opponent = left ? (left.player_a === playerId ? left.player_b : left.player_a) : null;
      const mine = asks.filter((o) => o.from_player === playerId);
      const nameOf = await namesOf(admin, [playerId, opponent, ...mine.map((o) => o.to_player)]);
      const about = { tournamentId: a.tournamentId, tournament: t?.name ?? 'The tournament' };
      const match = left ? matchName(left.round, total, left.slot) : 'match';
      const notes: Note[] = [
        ...mine.map((o) => ({
          playerId: o.to_player,
          message: placeOfferOff({ ...about, match, from: nameOf.get(playerId) ?? 'A player' }),
        })),
        ...(await adminsBut(admin, [playerId])).map((id) => ({
          playerId: id,
          message: playerWithdrew({
            ...about,
            player: nameOf.get(playerId) ?? 'A player',
            match,
            opponent: opponent ? nameOf.get(opponent) ?? 'their opponent' : null,
          }),
        })),
      ];
      await afterResponse(
        Promise.all([
          notifyEach(admin, notes),
          announceWithdrawals(admin, a.tournamentId).then((through) => announceRewards(admin, [...through, playerId])),
          announceSchedules(admin, a.tournamentId),
          // Others' asks for the matches that just went as walkovers.
          announceDecidedAsks(admin, a.tournamentId, asks.filter((o) => o.from_player !== playerId)),
        ]),
      );
      // A walkover in the last match finishes the tournament.
      const seasonPointsAwarded = await awardSeasonPoints(admin, a.tournamentId);
      return jsonResponse({ finished: !!finished, seasonPointsAwarded });
    }

    // The match, for the checks below and the messages.
    const { data: m, error: mError } = await admin
      .from('tournament_matches')
      .select('id, tournament_id, round, slot, player_a, player_b, scheduled_at, proposed_at, proposed_by, tournament:tournaments(name, size)')
      .eq('id', a.matchId)
      .maybeSingle();
    if (mError) throw mError;
    if (!m) return jsonResponse({ error: 'Match not found' }, 404);
    const t = Array.isArray(m.tournament) ? m.tournament[0] : m.tournament;
    const match = matchName(m.round, Math.log2(t.size ?? 2), m.slot);
    const extra = a.action === 'replace' ? a.inId : a.action === 'offer_place' ? a.toId : 'fromId' in a ? a.fromId : null;
    const names = await namesOf(admin, [m.player_a, m.player_b, extra, playerId]);
    const nameOf = (id: string | null) => (id && names.get(id)) || 'your opponent';
    const other = m.player_a === playerId ? m.player_b : m.player_a;
    const about = { tournamentId: m.tournament_id, tournament: t.name, match };

    switch (a.action) {
      case 'propose': {
        const { error } = await admin.rpc('propose_match_time', { p_match: m.id, p_player: playerId, p_at: a.at });
        if (error) return refused(error);
        // No time yet (0034): a time asked for, to accept or answer with another.
        const message = m.scheduled_at
          ? matchTimeProposed({ ...about, proposer: nameOf(playerId), at: a.at })
          : matchTimeRequested({ ...about, asker: nameOf(playerId), at: a.at });
        await afterResponse(notifyPlayers(admin, [other], message));
        return jsonResponse({ proposedAt: a.at });
      }
      case 'accept':
      case 'decline':
      case 'withdraw': {
        if (a.action === 'withdraw' && m.proposed_by !== playerId) {
          return jsonResponse({ error: 'Only the player who proposed it can take it back' }, 400);
        }
        if (a.action !== 'withdraw' && m.proposed_by === playerId) {
          return jsonResponse({ error: 'The other player has to answer it' }, 400);
        }
        const { data: outcome, error } = await admin.rpc('answer_match_time', {
          p_match: m.id,
          p_player: playerId,
          p_accept: a.action === 'accept',
        });
        if (error) return refused(error);
        if (outcome === 'accepted') {
          await afterResponse(announceSchedules(admin, m.tournament_id, { skip: playerId, moved: !!m.scheduled_at }));
        } else if (outcome === 'withdrawn' && !m.scheduled_at) {
          // Taking back an ask on a match with no time: as soon as possible.
          await afterResponse(announceSchedules(admin, m.tournament_id));
        } else if (outcome === 'declined' && m.proposed_by) {
          await afterResponse(
            notifyPlayers(
              admin,
              [m.proposed_by],
              matchTimeDeclined({ ...about, opponent: nameOf(playerId), at: m.scheduled_at }),
            ),
          );
        }
        return jsonResponse({ outcome });
      }
      case 'move': {
        const { error } = await admin.rpc('move_tournament_match', { p_match: m.id, p_admin: playerId, p_at: a.at });
        if (error) return refused(error);
        await afterResponse(announceSchedules(admin, m.tournament_id, { moved: true }));
        return jsonResponse({ scheduledAt: a.at });
      }
      case 'walkover': {
        const asks = await asksIn(admin, m.tournament_id);
        const { data: finished, error } = await admin.rpc('give_walkover', {
          p_match: m.id,
          p_admin: playerId,
          p_winner: a.winnerId,
        });
        if (error) return refused(error);
        const loser = a.winnerId === m.player_a ? m.player_b : m.player_a;
        await afterResponse(
          Promise.all([
            notifyEach(admin, [
              { playerId: a.winnerId, message: walkoverGiven({ ...about, youWon: true, opponent: nameOf(loser) }) },
              { playerId: loser, message: walkoverGiven({ ...about, youWon: false, opponent: nameOf(a.winnerId) }) },
            ]),
            announceRewards(admin, [a.winnerId, loser]),
            announceSchedules(admin, m.tournament_id),
            // The winner's next opponent may have withdrawn (0037): through again.
            announceWithdrawals(admin, m.tournament_id),
            // An ask to take a place in a match now decided is off.
            announceDecidedAsks(admin, m.tournament_id, asks),
          ]),
        );
        // Over now, by this walkover or one after it.
        const seasonPointsAwarded = await awardSeasonPoints(admin, m.tournament_id);
        return jsonResponse({ finished: !!finished || seasonPointsAwarded, seasonPointsAwarded });
      }
      case 'replace': {
        const asks = await asksIn(admin, m.tournament_id);
        const { error } = await admin.rpc('replace_tournament_player', {
          p_match: m.id,
          p_admin: playerId,
          p_out: a.outId,
          p_in: a.inId,
        });
        if (error) return refused(error);
        // What the match kept: its time, and a time the opponent had asked for
        // (now for the new player to answer). A new time or ask is told as usual.
        const opponent = m.player_a === a.outId ? m.player_b : m.player_a;
        const asked = m.proposed_at && opponent && m.proposed_by === opponent ? { at: m.proposed_at, move: !!m.scheduled_at } : null;
        const told = playerReplaced({
          ...about,
          replaced: nameOf(a.outId),
          replacement: nameOf(a.inId),
          opponent: opponent ? nameOf(opponent) : null,
          at: m.scheduled_at,
          asked,
        });
        // Asks that went with it (0037): another one for this seat (one to the
        // new player is just what happened), and others to the new player.
        const seat = (o: Ask) => o.match_id === m.id && o.from_player === a.outId;
        const gone = asks.filter((o) => (seat(o) ? o.to_player !== a.inId : o.to_player === a.inId));
        await afterResponse(
          notifyEach(admin, [
            { playerId: a.inId, message: told.replacement },
            ...(opponent && told.opponent ? [{ playerId: opponent, message: told.opponent }] : []),
            { playerId: a.outId, message: told.replaced },
            ...gone.map((o) =>
              seat(o)
                ? { playerId: o.to_player, message: placeOfferOff({ ...about, from: nameOf(a.outId) }) }
                : { playerId: o.from_player, message: placeDeclined({ ...about, to: nameOf(a.inId), taken: true }) }
            ),
          ]).then(() => announceSchedules(admin, m.tournament_id)),
        );
        return jsonResponse({ replaced: true });
      }
      case 'offer_place': {
        const { error } = await admin.rpc('offer_tournament_place', { p_match: m.id, p_from: playerId, p_to: a.toId });
        if (error) return refused(error);
        await afterResponse(
          notifyPlayers(
            admin,
            [a.toId],
            placeOffered({ ...about, from: nameOf(playerId), opponent: other ? nameOf(other) : null, at: m.scheduled_at }),
          ),
        );
        return jsonResponse({ offered: true });
      }
      case 'cancel_place': {
        const { data: asked, error } = await admin.rpc('cancel_tournament_place_offer', { p_match: m.id, p_from: playerId });
        if (error) return refused(error);
        if (asked) await afterResponse(notifyPlayers(admin, [asked], placeOfferOff({ ...about, from: nameOf(playerId) })));
        return jsonResponse({ cancelled: true });
      }
      case 'accept_place':
      case 'decline_place': {
        const asks = a.action === 'accept_place' ? await asksIn(admin, m.tournament_id) : [];
        const { data: outcome, error } = await admin.rpc('answer_tournament_place_offer', {
          p_match: m.id,
          p_from: a.fromId,
          p_to: playerId,
          p_accept: a.action === 'accept_place',
        });
        if (error) return refused(error);
        const me = nameOf(playerId);
        if (outcome !== 'accepted') {
          await afterResponse(notifyPlayers(admin, [a.fromId], placeDeclined({ ...about, to: me, taken: false })));
          return jsonResponse({ outcome });
        }
        // As when the organizer replaces a player (0036): the match keeps its
        // time, and a time the opponent asked for is the new player's to answer.
        const opponent = m.player_a === a.fromId ? m.player_b : m.player_a;
        const asked = m.proposed_at && opponent && m.proposed_by === opponent ? { at: m.proposed_at, move: !!m.scheduled_at } : null;
        const told = playerReplaced({
          ...about,
          replaced: nameOf(a.fromId),
          replacement: me,
          opponent: opponent ? nameOf(opponent) : null,
          at: m.scheduled_at,
          asked,
        });
        // Others who had asked this player: they took another place.
        const others = asks.filter((o) => o.to_player === playerId && !(o.match_id === m.id && o.from_player === a.fromId));
        const notes: Note[] = [
          { playerId: a.fromId, message: told.replaced },
          ...(opponent && told.opponent ? [{ playerId: opponent, message: told.opponent }] : []),
          ...others.map((o) => ({ playerId: o.from_player, message: placeDeclined({ ...about, to: me, taken: true }) })),
          ...(await adminsBut(admin, [playerId, a.fromId, ...(opponent ? [opponent] : [])])).map((id) => ({
            playerId: id,
            message: placeTaken({ ...about, from: nameOf(a.fromId), to: me, opponent: opponent ? nameOf(opponent) : null }),
          })),
        ];
        await afterResponse(notifyEach(admin, notes).then(() => announceSchedules(admin, m.tournament_id)));
        return jsonResponse({ outcome });
      }
    }
    return jsonResponse({ error: 'Unknown action' }, 400);
  } catch (e) {
    return refused(e);
  }
});
