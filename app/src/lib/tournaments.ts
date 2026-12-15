import * as demo from '@/lib/demo';
import { DEMO } from '@/lib/env';
import type { RawGameInput } from '@/lib/matches';
import { clubDay, slotMinutes, type TableTime } from '@/lib/schedule';
import { functionErrorMessage, supabase } from '@/lib/supabase';

// registration: open for players to join until kickoff_at; active: drawn and
// being played; draft is unused.
export type TournamentStatus = 'draft' | 'registration' | 'active' | 'completed' | 'cancelled';

export type TournamentSummary = {
  id: string;
  name: string;
  status: TournamentStatus;
  size: number | null; // bracket size, once drawn
  bestOf: number;
  tier: number;
  createdAt: string;
  kickoffAt: string | null; // null for tournaments from before registration existed
  endedAt: string | null; // when the final was played
  createdBy: string;
};

// A row of the Tournaments list.
export type TournamentListItem = TournamentSummary & {
  registeredCount: number | null; // players in it, for tournaments not over yet
  imIn: boolean; // the signed-in player is registered / in the draw
  champion: string | null; // the winner's name, once it's over
};

export type TournamentParticipant = {
  playerId: string;
  name: string;
  avatarUrl: string | null;
  seed: number | null; // given by the draw
  pot: number | null; // live during registration, frozen by the draw; none for older tournaments
  rating: number | null; // current during registration, at the draw after
  registeredAt: string | null; // breaks rating ties in the pots: earlier goes higher
};

export type TournamentNode = {
  id: string;
  round: number;
  slot: number;
  playerA: string | null;
  playerB: string | null;
  winnerId: string | null;
  status: 'pending' | 'ready' | 'completed';
  // When it's to be played, once both players are known (lib/schedule.ts).
  scheduledAt: string | null;
  plannedOn: string | null; // the day it was set for: players can move it a day past it at most
  proposedAt: string | null; // another time one player asked for, until the other answers
  proposedBy: string | null;
  walkover: boolean; // won without playing (the organizer's call)
  // How its time was set (0035): both as soon as possible, agreed by the two,
  // or by the organizer; null before that, or without a time.
  timeSource: TimeSource | null;
  // The points of each game once it's played, side A's first (none for a
  // walkover or a bye).
  games: GameScore[];
  // A result one of the players recorded, waiting for the other to confirm
  // it (0028): until then the match is still to be played.
  pending: PendingResult | null;
};

export type GameScore = { a: number; b: number };
export type TimeSource = 'asap' | 'agreed' | 'organizer';
export type PendingResult = { matchId: string; by: string; games: GameScore[] };

// The last round's first match is the final; its second is for third place,
// between the two semifinal losers (migration 0030; tournaments from before
// it have none, and both semifinal losers share third place).
export const isThirdPlace = (node: Pick<TournamentNode, 'round' | 'slot'>, totalRounds: number): boolean =>
  totalRounds >= 2 && node.round === totalRounds && node.slot === 1;
export const finalOf = (nodes: TournamentNode[], totalRounds: number): TournamentNode | undefined =>
  nodes.find((n) => n.round === totalRounds && n.slot === 0);

// Who took third place: the third-place match's winner, or (before it
// existed) both semifinal losers. Empty until it's decided.
export function thirdPlaces(nodes: TournamentNode[], totalRounds: number): string[] {
  const match = nodes.find((n) => isThirdPlace(n, totalRounds));
  if (match) return match.winnerId ? [match.winnerId] : [];
  return nodes
    .filter((n) => n.round === totalRounds - 1 && n.winnerId && n.playerA && n.playerB)
    .map((n) => (n.playerA === n.winnerId ? n.playerB : n.playerA) as string);
}

// Whether side A won these games (the most games; one game: the most points).
export const sideAWon = (games: GameScore[]): boolean =>
  games.filter((g) => g.a > g.b).length > games.filter((g) => g.b > g.a).length;

// A score, the winner's first: the games won ("2–1"), or the points of a
// one-game match ("11–7").
export function scoreLine(games: GameScore[], aWon: boolean): string {
  if (games.length === 1) {
    const { a, b } = games[0];
    return aWon ? `${a}–${b}` : `${b}–${a}`;
  }
  const aGames = games.filter((g) => g.a > g.b).length;
  const bGames = games.length - aGames;
  return aWon ? `${aGames}–${bGames}` : `${bGames}–${aGames}`;
}

// The score of a played match, the winner's first. Null without games (a walkover).
export function winningScore(node: Pick<TournamentNode, 'games' | 'winnerId' | 'playerA'>): string | null {
  if (!node.winnerId || node.games.length === 0) return null;
  return scoreLine(node.games, node.winnerId === node.playerA);
}

// The days a round is played (club days, "2026-11-16"): planned at the draw,
// or `fixed` by an admin (its matches then stay within them, 0029).
export type TournamentRound = { round: number; startsOn: string; endsOn: string; fixed: boolean };

// The days to show for a round. Once play has started a match gets the first
// free time as soon as both its players are known (0029), often before its
// round's planned day: so the days its matches have times on, else the plan.
// Days an admin set stand as they are.
export function roundDaysShown(
  round: TournamentRound | null,
  nodes: TournamentNode[],
  roundNo: number,
): { startsOn: string; endsOn: string } | null {
  if (round?.fixed) return { startsOn: round.startsOn, endsOn: round.endsOn };
  const days = nodes
    .filter((n) => n.round === roundNo && n.scheduledAt)
    .map((n) => clubDay(n.scheduledAt!))
    .sort();
  if (days.length > 0) return { startsOn: days[0], endsOn: days[days.length - 1] };
  return round ? { startsOn: round.startsOn, endsOn: round.endsOn } : null;
}

// Whether the players' choices of when to play (0034) are deployed (the app
// can go live first).
export async function tournamentPaceLive(): Promise<boolean> {
  if (DEMO) return true;
  const { error } = await supabase.from('tournament_paces').select('round').limit(1);
  return !error;
}

// Whether the server lets players leave tournaments themselves yet (0037).
export async function tournamentLeaveLive(): Promise<boolean> {
  if (DEMO) return true;
  const { error } = await supabase.from('tournament_withdrawals').select('player_id').limit(1);
  return !error;
}

// When a player would like to play a match (migration 0034): at a time, or as
// soon as possible (null).
export type Pace = { at: string | null };
// What a player chose for their match in `round` (0: their first match, chosen
// when joining). Kept once the match gets a time (0035): everyone can see it.
export type TournamentPace = { playerId: string; round: number; at: string | null };

// A player's approach for their match in `round` (0035): their choice for it,
// or for their first match the one from when they joined. `chosen` false: they
// didn't say, so as soon as possible.
export function approachOf(
  paces: TournamentPace[],
  nodes: TournamentNode[],
  playerId: string,
  round: number,
): { at: string | null; chosen: boolean } {
  const own = paces.find((p) => p.playerId === playerId && p.round === round);
  if (own) return { at: own.at, chosen: true };
  const played = nodes.some(
    (n) => n.status === 'completed' && n.playerA && n.playerB && (n.playerA === playerId || n.playerB === playerId),
  );
  const first = !played ? paces.find((p) => p.playerId === playerId && p.round === 0) : undefined;
  return first ? { at: first.at, chosen: true } : { at: null, chosen: false };
}

// Whether a player still has a match after one in `round`: the winner, until
// the final; a semifinal's loser plays for third place.
export const hasNextMatch = (won: boolean, round: number, totalRounds: number): boolean =>
  won ? round < totalRounds : totalRounds >= 2 && round === totalRounds - 1;

export type TournamentDetail = {
  tournament: TournamentSummary;
  // Registration: by pot, best rating first. Drawn: by seed.
  participants: TournamentParticipant[];
  nodes: TournamentNode[];
  nameById: Record<string, string>;
  totalRounds: number; // 0 until the draw
  rounds: TournamentRound[]; // once drawn
  // Every match waiting on the table, in any tournament: the times taken.
  table: TableTime[];
  // The players' choices of when to play (0034), and whether the server has
  // them yet (until it does, matches get their times as before).
  paces: TournamentPace[];
  paceLive: boolean;
  // Seats given to another player (0036): one per seat, its first player and
  // who has it now.
  replacements: TournamentReplacement[];
  // Players who withdrew (0037): out, their opponents through without playing.
  withdrawals: string[];
  // Open asks to take a player's place (0037): only the signed-in player's
  // own, made or received.
  placeOffers: PlaceOffer[];
};

// A player who can't go on asking one already out of the tournament to take
// their seat in a match (migration 0037), until they accept or decline.
export type PlaceOffer = { matchId: string; fromPlayer: string; toPlayer: string };

// A player who couldn't go on, and the player already out of the tournament
// who took their seat in a match (migration 0036).
export type TournamentReplacement = { matchId: string; playerOut: string; playerIn: string };

// Whether a player still has a match to play in the bracket.
export const stillPlaying = (nodes: TournamentNode[], playerId: string): boolean =>
  nodes.some((n) => n.status !== 'completed' && (n.playerA === playerId || n.playerB === playerId));

// Who could take a seat in `node` (0036, 0037): the tournament's players with
// no match left to play, by name.
export function seatCandidates(
  participants: { playerId: string; name: string }[],
  nodes: TournamentNode[],
  node: TournamentNode,
): { id: string; name: string }[] {
  return participants
    .filter((p) => p.playerId !== node.playerA && p.playerId !== node.playerB && !stillPlaying(nodes, p.playerId))
    .map((p) => ({ id: p.playerId, name: p.name }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

// A tournament waiting for the draw although its kickoff time has come.
export function isPastKickoff(t: Pick<TournamentSummary, 'status' | 'kickoffAt'>, now = Date.now()): boolean {
  return t.status === 'registration' && !!t.kickoffAt && new Date(t.kickoffAt).getTime() <= now;
}

// The minimum field for a draw (MIN_PLAYERS in the kickoff function).
export const MIN_TOURNAMENT_PLAYERS = 4;

const SUMMARY_COLUMNS = 'id, name, status, size, best_of, tier, created_at, kickoff_at, end_date, created_by';

function mapSummary(row: any): TournamentSummary {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    size: row.size,
    bestOf: row.best_of,
    tier: row.tier,
    createdAt: row.created_at,
    kickoffAt: row.kickoff_at,
    endedAt: row.end_date ?? null,
    createdBy: row.created_by,
  };
}

// Every tournament, newest first, with how many players are in the ones not
// over yet and whether the signed-in user (`myUserId`, the auth user) is.
export async function fetchTournaments(myUserId: string | null): Promise<TournamentListItem[]> {
  if (DEMO) return demo.demoTournaments();
  const { data, error } = await supabase
    .from('tournaments')
    .select(SUMMARY_COLUMNS)
    .order('created_at', { ascending: false });
  if (error) throw error;
  const rows = data ?? [];

  const current = rows.filter((t: any) => t.status === 'registration' || t.status === 'active').map((t: any) => t.id);
  const counts = new Map<string, number>();
  const mine = new Set<string>();
  if (current.length > 0) {
    const { data: entries, error: pError } = await supabase
      .from('tournament_participants')
      .select('tournament_id, player:players(user_id)')
      .in('tournament_id', current);
    if (pError) throw pError;
    for (const e of (entries ?? []) as any[]) {
      counts.set(e.tournament_id, (counts.get(e.tournament_id) ?? 0) + 1);
      const player = Array.isArray(e.player) ? e.player[0] : e.player;
      if (myUserId && player?.user_id === myUserId) mine.add(e.tournament_id);
    }
  }
  // The champions of the ones that are over (tournament_podium, 0021). Only a
  // nicety for the list: without it, a finished tournament shows no winner.
  const champions = new Map<string, string>();
  const over = rows.filter((t: any) => t.status === 'completed').map((t: any) => t.id);
  if (over.length > 0) {
    const { data: winners } = await supabase
      .from('tournament_podium')
      .select('tournament_id, display_name')
      .eq('place', 1)
      .in('tournament_id', over);
    for (const w of (winners ?? []) as any[]) champions.set(w.tournament_id, w.display_name);
  }
  return rows.map((t: any) => ({
    ...mapSummary(t),
    registeredCount: current.includes(t.id) ? counts.get(t.id) ?? 0 : null,
    imIn: mine.has(t.id),
    champion: champions.get(t.id) ?? null,
  }));
}

// A played match as stored: its own player_a, who recorded it, and its games' points.
type PlayedMatch = {
  player_a: string;
  created_by: string;
  games: { game_no: number; score_a: number; score_b: number }[];
};

// Its games turned to the node's sides, in case the match has them the other way.
const gamesOf = (n: any, played?: PlayedMatch): GameScore[] =>
  [...(played?.games ?? [])]
    .sort((x, y) => x.game_no - y.game_no)
    .map((g) => (played!.player_a === n.player_a ? { a: g.score_a, b: g.score_b } : { a: g.score_b, b: g.score_a }));

const mapNode = (n: any, played?: PlayedMatch, pending?: PlayedMatch): TournamentNode => ({
  id: n.id,
  round: n.round,
  slot: n.slot,
  playerA: n.player_a,
  playerB: n.player_b,
  winnerId: n.winner_id,
  status: n.status,
  scheduledAt: n.scheduled_at ?? null,
  plannedOn: n.planned_on ?? null,
  proposedAt: n.proposed_at ?? null,
  proposedBy: n.proposed_by ?? null,
  walkover: !!n.walkover,
  timeSource: n.time_source ?? null,
  games: gamesOf(n, played),
  pending:
    n.pending_match_id && pending
      ? { matchId: n.pending_match_id, by: pending.created_by, games: gamesOf(n, pending) }
      : null,
});

export async function fetchTournamentDetail(id: string): Promise<TournamentDetail> {
  if (DEMO) return demo.demoTournamentDetail(id);
  const [tRes, pRes, liveRes, nRes, rRes, tableRes, gamesRes, paceRes, sourceRes, swapRes, leftRes, askRes] = await Promise.all([
    supabase.from('tournaments').select(SUMMARY_COLUMNS).eq('id', id).single(),
    supabase
      .from('tournament_participants')
      .select('seed, pot, rating_at_draw, registered_at, player:players(id, display_name, avatar_url)')
      .eq('tournament_id', id)
      .order('seed', { ascending: true }),
    // Only has rows while the tournament is open for registration.
    supabase
      .from('tournament_live_pots')
      .select('player_id, display_name, avatar_url, rating, pot, registered_at')
      .eq('tournament_id', id)
      .order('pot', { ascending: true })
      .order('rating', { ascending: false }),
    supabase
      .from('tournament_matches')
      .select(
        'id, round, slot, player_a, player_b, winner_id, status, scheduled_at, planned_on, proposed_at, proposed_by, walkover, match_id, pending_match_id',
      )
      .eq('tournament_id', id)
      .order('round', { ascending: true })
      .order('slot', { ascending: true }),
    supabase
      .from('tournament_rounds')
      .select('round, starts_on, ends_on, fixed')
      .eq('tournament_id', id)
      .order('round', { ascending: true }),
    // The one table: what's booked from today on, in any tournament.
    supabase
      .from('tournament_matches')
      .select('id, scheduled_at, tournament:tournaments(best_of)')
      .eq('status', 'ready')
      .gte('scheduled_at', new Date(Date.now() - 864e5).toISOString()),
    // The games of the matches played in it, for the scores on the bracket,
    // and of the results waiting to be confirmed.
    supabase
      .from('matches')
      .select('id, player_a, created_by, games:match_games(game_no, score_a, score_b)')
      .eq('tournament_id', id)
      .in('status', ['confirmed', 'pending']),
    supabase.from('tournament_paces').select('player_id, round, wants_at').eq('tournament_id', id),
    // How each time was set (0035): on its own, so the page still loads before it's deployed.
    supabase.from('tournament_matches').select('id, time_source').eq('tournament_id', id),
    // Seats given to another player (0036), the same way.
    supabase.from('tournament_replacements').select('match_id, player_out, player_in').eq('tournament_id', id),
    // Who withdrew, and the asks to take a place that are the player's own (0037).
    supabase.from('tournament_withdrawals').select('player_id').eq('tournament_id', id),
    supabase.from('tournament_place_offers').select('match_id, from_player, to_player').eq('tournament_id', id),
  ]);
  if (tRes.error) throw tRes.error;
  if (pRes.error) throw pRes.error;
  if (liveRes.error) throw liveRes.error;
  if (nRes.error) throw nRes.error;
  if (rRes.error) throw rRes.error;
  if (tableRes.error) throw tableRes.error;

  const participants: TournamentParticipant[] =
    tRes.data.status === 'registration'
      ? (liveRes.data ?? []).map((row: any) => ({
          playerId: row.player_id,
          name: row.display_name,
          avatarUrl: row.avatar_url ?? null,
          seed: null,
          pot: row.pot,
          rating: row.rating,
          registeredAt: row.registered_at,
        }))
      : (pRes.data ?? []).map((row: any) => {
          const player = Array.isArray(row.player) ? row.player[0] : row.player;
          return {
            playerId: player.id,
            name: player.display_name,
            avatarUrl: player.avatar_url ?? null,
            seed: row.seed,
            pot: row.pot,
            rating: row.rating_at_draw,
            registeredAt: row.registered_at,
          };
        });
  const nameById: Record<string, string> = {};
  for (const p of participants) nameById[p.playerId] = p.name;

  // The scores are a nicety: without them the bracket still shows who won.
  const playedById = new Map<string, PlayedMatch>(
    gamesRes.error ? [] : (gamesRes.data ?? []).map((m: any) => [m.id, m as PlayedMatch]),
  );
  const sourceOf = new Map<string, string | null>(
    sourceRes.error ? [] : (sourceRes.data ?? []).map((r: any) => [r.id, r.time_source ?? null]),
  );
  const nodes: TournamentNode[] = (nRes.data ?? []).map((n: any) =>
    mapNode(
      { ...n, time_source: sourceOf.get(n.id) ?? null },
      n.match_id ? playedById.get(n.match_id) : undefined,
      n.pending_match_id ? playedById.get(n.pending_match_id) : undefined,
    ),
  );
  const rounds: TournamentRound[] = (rRes.data ?? []).map((r: any) => ({
    round: r.round,
    startsOn: r.starts_on,
    endsOn: r.ends_on,
    fixed: !!r.fixed,
  }));
  const table: TableTime[] = (tableRes.data ?? []).map((m: any) => {
    const t = Array.isArray(m.tournament) ? m.tournament[0] : m.tournament;
    const start = new Date(m.scheduled_at).getTime();
    return { matchId: m.id, start, end: start + slotMinutes(t?.best_of ?? 3) * 60_000 };
  });

  const tournament = mapSummary(tRes.data);
  return {
    tournament,
    participants,
    nodes,
    nameById,
    totalRounds: tournament.size ? Math.log2(tournament.size) : 0,
    rounds,
    table,
    paces: paceRes.error
      ? []
      : (paceRes.data ?? []).map((p: any) => ({ playerId: p.player_id, round: p.round, at: p.wants_at ?? null })),
    paceLive: !paceRes.error,
    replacements: swapRes.error
      ? []
      : (swapRes.data ?? []).map((r: any) => ({ matchId: r.match_id, playerOut: r.player_out, playerIn: r.player_in })),
    withdrawals: leftRes.error ? [] : (leftRes.data ?? []).map((r: any) => r.player_id),
    placeOffers: askRes.error
      ? []
      : (askRes.data ?? []).map((r: any) => ({ matchId: r.match_id, fromPlayer: r.from_player, toPlayer: r.to_player })),
  };
}

async function invoke<T>(fn: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>(fn, { body });
  if (error) throw new Error(await functionErrorMessage(error));
  if (!data) throw new Error(`No response from ${fn}`);
  return data;
}

// Admins only: opens a tournament for registration until `kickoffAt`.
export async function createTournament(input: {
  name: string;
  bestOf: number;
  kickoffAt: string;
}): Promise<{ tournamentId: string }> {
  if (DEMO) return demo.demoCreateTournament(input);
  return invoke<{ tournamentId: string }>('create-tournament', input);
}

// With `pace`: when they'd like to play their first match (0034).
export async function registerForTournament(tournamentId: string, pace?: Pace): Promise<void> {
  if (DEMO) return demo.demoRegister(tournamentId, true, pace);
  await invoke('tournament-registration', { tournamentId, action: 'register', ...(pace ? { pace } : {}) });
}

// When the player would like to play their match in `round` (null: their
// first, before the draw), until it has a time or one is asked for (0034).
export async function setTournamentPace(tournamentId: string, round: number | null, at: string | null): Promise<void> {
  if (DEMO) return demo.demoSetPace(tournamentId, round, at);
  await invoke('match-schedule', { action: 'pace', tournamentId, round, at });
}

export async function withdrawFromTournament(tournamentId: string): Promise<void> {
  if (DEMO) return demo.demoRegister(tournamentId, false);
  await invoke('tournament-registration', { tournamentId, action: 'withdraw' });
}

// Admins only: make the draw now instead of at the kickoff time.
export async function startTournamentNow(tournamentId: string): Promise<void> {
  if (DEMO) return demo.demoStartNow(tournamentId);
  await invoke('manage-tournament', { tournamentId, action: 'start' });
}

// Admins only: move the kickoff.
export async function rescheduleTournament(tournamentId: string, kickoffAt: string): Promise<void> {
  if (DEMO) return demo.demoReschedule(tournamentId, kickoffAt);
  await invoke('manage-tournament', { tournamentId, action: 'reschedule', kickoffAt });
}

// Admins only: call off a tournament that hasn't started.
export async function cancelTournament(tournamentId: string): Promise<void> {
  if (DEMO) return demo.demoCancel(tournamentId);
  await invoke('manage-tournament', { tournamentId, action: 'cancel' });
}

// Asks the server to start any tournament whose kickoff time has come. The
// database does this on its own every minute; the app asks too when it shows
// one that's due, so whoever is watching sees the draw straight away.
export async function requestKickoff(): Promise<void> {
  if (DEMO) return demo.demoKickoffDue();
  await invoke('tournament-kickoff', {});
}

// A player's result waits for their opponent to confirm it ('pending', with
// who that is); the organizer's counts straight away ('confirmed').
export type RecordedResult = { status: 'pending' | 'confirmed'; winnerId: string; waitingFor?: string | null };

// With `pace`: when the player recording it would like to play their next
// match (0034).
export async function recordTournamentMatch(input: {
  tournamentMatchId: string;
  games: RawGameInput[];
  pace?: Pace;
}): Promise<RecordedResult> {
  if (DEMO) return demo.demoRecordTournamentMatch(input);
  return invoke<RecordedResult>('submit-tournament-match', input);
}

// --- When matches are played (the match-schedule function) ------------------

// A player asks to move their match to `at`; it moves once the other accepts.
export async function proposeMatchTime(tournamentMatchId: string, at: string): Promise<void> {
  if (DEMO) return demo.demoProposeMatchTime(tournamentMatchId, at);
  await invoke('match-schedule', { action: 'propose', tournamentMatchId, at });
}

// The other player accepts or declines the time asked for; the one who asked
// can take it back (withdraw). A match with no time yet (0034) can't be
// declined, only answered with another time; taking it back there means as
// soon as possible.
export async function answerMatchTime(
  tournamentMatchId: string,
  action: 'accept' | 'decline' | 'withdraw',
): Promise<void> {
  if (DEMO) return demo.demoAnswerMatchTime(tournamentMatchId, action);
  await invoke('match-schedule', { action, tournamentMatchId });
}

// Admins only: move a match to any future time.
export async function moveTournamentMatch(tournamentMatchId: string, at: string): Promise<void> {
  if (DEMO) return demo.demoMoveMatch(tournamentMatchId, at);
  await invoke('match-schedule', { action: 'move', tournamentMatchId, at });
}

// Admins only: `winnerId` goes through without the match being played (no
// rating change).
export async function giveWalkover(tournamentMatchId: string, winnerId: string): Promise<void> {
  if (DEMO) return demo.demoGiveWalkover(tournamentMatchId, winnerId);
  await invoke('match-schedule', { action: 'walkover', tournamentMatchId, winnerId });
}

// Admins only (0036): a player already out of the tournament takes the seat
// of one who can't go on, in this match. Results so far and ratings stay.
export async function replaceTournamentPlayer(tournamentMatchId: string, outId: string, inId: string): Promise<void> {
  if (DEMO) return demo.demoReplaceTournamentPlayer(tournamentMatchId, outId, inId);
  await invoke('match-schedule', { action: 'replace', tournamentMatchId, outId, inId });
}

// The signed-in player leaves a tournament they're playing in (0037): whoever
// they'd play next goes through without playing.
export async function forfeitTournament(tournamentId: string): Promise<void> {
  if (DEMO) return demo.demoForfeitTournament(tournamentId);
  await invoke('match-schedule', { action: 'forfeit', tournamentId });
}

// The signed-in player asks `toId` (already out of the tournament) to take
// their seat in this match (0037); nothing changes until they accept.
export async function offerTournamentPlace(tournamentMatchId: string, toId: string): Promise<void> {
  if (DEMO) return demo.demoOfferPlace(tournamentMatchId, toId);
  await invoke('match-schedule', { action: 'offer_place', tournamentMatchId, toId });
}

// ...and takes that ask back.
export async function cancelTournamentPlaceOffer(tournamentMatchId: string): Promise<void> {
  if (DEMO) return demo.demoCancelPlaceOffer(tournamentMatchId);
  await invoke('match-schedule', { action: 'cancel_place', tournamentMatchId });
}

// The player asked takes `fromId`'s seat in this match, or declines.
export async function answerTournamentPlaceOffer(tournamentMatchId: string, fromId: string, accept: boolean): Promise<void> {
  if (DEMO) return demo.demoAnswerPlaceOffer(tournamentMatchId, fromId, accept);
  await invoke('match-schedule', { action: accept ? 'accept_place' : 'decline_place', tournamentMatchId, fromId });
}
