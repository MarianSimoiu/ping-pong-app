// In-memory demo backend used when Supabase isn't configured (see env.ts DEMO).
// Lets the app run in the browser with populated, mutable sample data — no
// network, no auth, no database. This file is only reached on the DEMO path;
// with real Supabase env set, none of it runs.

import {
  canStartThisWeek,
  challengeBoost,
  thisWeek,
  type ChallengeOpponent,
  type ChallengeState,
} from '@/lib/challengeRules';
import type { DoublesPendingMatch, RankedTeam, Team } from '@/lib/doubles';
import type { PingResult, ReadyState } from '@/lib/ready';
import type { LeaderboardEntry, HistoryPoint, MatchHistoryItem, SeasonEntry } from '@/lib/leaderboard';
import {
  addDays,
  CLUB_CLOSES,
  CLUB_OPENS,
  clubClock,
  clubDay,
  clubMoment,
  formatDay,
  isWeekend,
  nextWeekday,
  PACE_DAYS,
  slotMinutes,
  type TableTime,
} from '@/lib/schedule';
import type {
  GameScore,
  PlaceOffer,
  TournamentDetail,
  TournamentPace,
  TournamentListItem,
  TournamentNode,
  TournamentParticipant,
  TournamentReplacement,
  TournamentRound,
  TournamentSummary,
} from '@/lib/tournaments';
import type { Achievement, Trophies } from '@/lib/achievements';
import { DEFAULT_TIER_LINES, type PlayerBadge, type Tier, type TierLine } from '@/lib/tiers';
import type { OpponentOption, PendingMatch, PlayerWithRating, SubmittedPendingMatch } from '@/lib/types';

const NOW = new Date().toISOString();
export const DEMO_ME = 'demo-me';

type P = {
  id: string;
  name: string;
  rating: number;
  rd: number;
  matches: number;
  avatarUrl?: string | null;
};

const players: P[] = [
  { id: DEMO_ME, name: 'You', rating: 1521, rd: 88, matches: 14, avatarUrl: null },
  { id: 'p2', name: 'Ana', rating: 1712, rd: 58, matches: 41 },
  { id: 'p3', name: 'Ben', rating: 1644, rd: 66, matches: 29 },
  { id: 'p4', name: 'Cris', rating: 1598, rd: 72, matches: 33 },
  { id: 'p5', name: 'Dana', rating: 1556, rd: 80, matches: 18 },
  { id: 'p6', name: 'Emil', rating: 1487, rd: 74, matches: 22 },
  { id: 'p7', name: 'Fei', rating: 1402, rd: 96, matches: 12 },
  { id: 'p8', name: 'Gabi', rating: 1368, rd: 120, matches: 7 },
  // Newcomers, not ranked yet: listed after the ranked players.
  { id: 'p9', name: 'Hana', rating: 1574, rd: 262, matches: 2 },
  { id: 'p10', name: 'Ion', rating: 1500, rd: 350, matches: 0 },
];
const byId = (id: string) => players.find((p) => p.id === id);

function toProfile(p: P): PlayerWithRating {
  return {
    id: p.id,
    user_id: `u-${p.id}`,
    display_name: p.name,
    avatar_url: p.avatarUrl ?? null,
    created_at: NOW,
    rating: {
      player_id: p.id,
      rating: p.rating,
      rd: p.rd,
      volatility: 0.06,
      matches_played: p.matches,
      last_played_at: NOW,
      updated_at: NOW,
    },
  };
}

// --- mutable state -----------------------------------------------------------

let pending: PendingMatch[] = [
  {
    matchId: 'pm1',
    submitterId: 'p2',
    submitterName: 'Ana',
    submitterAvatarUrl: null,
    iWon: false,
    myGames: 1,
    opponentGames: 2,
    games: [
      { myScore: 11, opponentScore: 7 },
      { myScore: 7, opponentScore: 11 },
      { myScore: 9, opponentScore: 11 },
    ],
    submittedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  },
  {
    matchId: 'pm2',
    submitterId: 'p6',
    submitterName: 'Emil',
    submitterAvatarUrl: null,
    iWon: true,
    myGames: 2,
    opponentGames: 0,
    games: [
      { myScore: 11, opponentScore: 5 },
      { myScore: 11, opponentScore: 9 },
    ],
    submittedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
  },
  {
    // Your challenge with Fei (and Fei's with you): confirming it is your 2nd
    // challenge win this week, +50% on the rating you gain.
    matchId: 'pm3',
    submitterId: 'p7',
    submitterName: 'Fei',
    submitterAvatarUrl: null,
    iWon: true,
    myGames: 2,
    opponentGames: 1,
    games: [
      { myScore: 11, opponentScore: 8 },
      { myScore: 6, opponentScore: 11 },
      { myScore: 11, opponentScore: 9 },
    ],
    submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    challenge: { bestOf: 3 },
  },
];

// Matches "you" submitted, still awaiting the opponent's confirmation — the
// mirror image of `pending` above. Static seed data, same as `pending`:
// demoSubmitMatch() only appends challenge matches (see its comment).
let submittedPending: SubmittedPendingMatch[] = [
  {
    matchId: 'spm1',
    opponentId: 'p4',
    opponentName: 'Cris',
    opponentAvatarUrl: null,
    iWon: true,
    myGames: 2,
    opponentGames: 1,
    games: [
      { myScore: 11, opponentScore: 8 },
      { myScore: 9, opponentScore: 11 },
      { myScore: 11, opponentScore: 7 },
    ],
    submittedAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
  },
];

// Numbers each demo bracket (declared before the tournaments below are built).
let bracketCount = 0;

type TStore = {
  summary: TournamentSummary;
  // While open: who registered, and when (pots are worked out live).
  registrations: { playerId: string; at: number }[];
  // Once drawn: everyone with their seed and frozen pot.
  participants: TournamentParticipant[];
  nodes: TournamentNode[];
  rounds: TournamentRound[]; // the days each round is played, once drawn (before 0034)
  paces?: (TournamentPace & { used?: boolean })[]; // when players would like to play (0034); kept once used (0035)
  replacements?: TournamentReplacement[]; // seats given to another player (0036)
  withdrawals?: string[]; // players who withdrew (0037)
  placeOffers?: PlaceOffer[]; // open asks to take a player's place (0037)
};
const tournaments: TStore[] = [finishedTournament(), sampleTournament(), openTournament(), lunchLeague(), coffeeBreakCup()];

// --- profile / leaderboard ---------------------------------------------------

export const demoMyProfile = (): PlayerWithRating => toProfile(byId(DEMO_ME)!);
// You're an admin in the demo, unless `pingpong.demo.player` is set (to see
// the app as a player does).
export function demoIsAdmin(): boolean {
  try {
    return globalThis.localStorage?.getItem('pingpong.demo.player') !== '1';
  } catch {
    return true;
  }
}
export function demoSetAvatar(uri: string): void {
  byId(DEMO_ME)!.avatarUrl = uri;
}
// The server's rules for a changed name (migration 0026), on the demo players.
export function demoSetName(name: string): string {
  const tidy = name.replace(/\s+/g, ' ').trim();
  const length = [...tidy].length;
  if (length < 2 || length > 30) throw new Error('A name needs 2 to 30 characters.');
  if (players.some((p) => p.id !== DEMO_ME && p.name.toLowerCase() === tidy.toLowerCase())) {
    throw new Error(`Someone already goes by ${tidy}. Add an initial or a nickname so people can tell you apart.`);
  }
  byId(DEMO_ME)!.name = tidy;
  return tidy;
}
export const demoPlayerById = (id: string): PlayerWithRating | null => {
  const p = byId(id);
  return p ? toProfile(p) : null;
};

// Everyone, in no order: fetchLeaderboard ranks them as it does the server's.
export function demoLeaderboard(): LeaderboardEntry[] {
  return players.map((p) => ({
    rank: null,
    playerId: p.id,
    displayName: p.name,
    avatarUrl: p.avatarUrl ?? null,
    rating: p.rating,
    rd: p.rd,
    matchesPlayed: p.matches,
    ...demoRecord(p.id),
    unanswered: demoUnanswered(p.id),
  }));
}

// Matches waiting on a player's answer: yours are the ones on Home (singles)
// and in Doubles; Cris is sitting on three, Fei on one.
const DEMO_UNANSWERED: Record<string, number> = { p4: 3, p7: 1 };
function demoUnanswered(id: string): number {
  return id === DEMO_ME ? pending.length + doublesToConfirm.length : (DEMO_UNANSWERED[id] ?? 0);
}

export function demoSeasonStandings(): SeasonEntry[] {
  const pts: Record<string, number> = { p2: 196, p3: 160, [DEMO_ME]: 96, p4: 60, p6: 36 };
  return Object.entries(pts)
    .map(([playerId, points]) => ({
      playerId,
      points,
      displayName: byId(playerId)?.name ?? '—',
      avatarUrl: byId(playerId)?.avatarUrl ?? null,
      events: points > 120 ? 3 : points > 60 ? 2 : 1,
      rank: 0,
    }))
    .sort((a, b) => b.points - a.points)
    .map((e, i) => ({ ...e, rank: i + 1 }));
}

export function demoRatingHistory(id: string): HistoryPoint[] {
  const base = byId(id)?.rating ?? 1500;
  const deltas = [-70, -40, -55, -10, 15, -5, 30, 45, 20];
  let r = base - 60;
  const points = deltas.map((d, i) => {
    r += d;
    return { at: new Date(Date.now() - (deltas.length - i) * 864e5).toISOString(), rating: r };
  });
  // No more points than matches played (a newcomer has few, or none).
  const played = byId(id)?.matches ?? points.length;
  return played === 0 ? [] : points.slice(-played);
}

export function demoMatchHistory(id: string): MatchHistoryItem[] {
  const opponents = players.filter((p) => p.id !== id);
  // A leading 3-win streak and a couple of big (|delta| >= 15) swings so the
  // streak banner and upset tags both have something to show in the demo.
  const sample: Array<[P, 'win' | 'loss', number]> = [
    [opponents[0], 'win', 9],
    [opponents[1], 'win', 22],
    [opponents[2], 'win', 7],
    [opponents[3], 'loss', -15],
    [opponents[4] ?? opponents[0], 'loss', -8],
  ];
  const rows: MatchHistoryItem[] = sample.slice(0, byId(id)?.matches ?? sample.length).map(([opponent, result, delta], i) => ({
    id: `mh-${id}-${i}`,
    opponentId: opponent.id,
    opponentName: opponent.name,
    opponentAvatarUrl: opponent.avatarUrl ?? null,
    result,
    delta,
    ratingAfter: (byId(id)?.rating ?? 1500) - i * 6,
    at: new Date(Date.now() - i * 864e5).toISOString(),
    games:
      result === 'win'
        ? [{ myScore: 11, opponentScore: 7 }, { myScore: 11, opponentScore: 9 }]
        : [{ myScore: 7, opponentScore: 11 }, { myScore: 9, opponentScore: 11 }],
  }));
  // Yours starts with this week's challenge win against Ana (+25%).
  if (id === DEMO_ME && rows[0]) {
    rows[0] = {
      ...rows[0],
      delta: 11,
      challenge: true,
      boost: 1.25,
      games: [{ myScore: 11, opponentScore: 7 }, { myScore: 8, opponentScore: 11 }, { myScore: 11, opponentScore: 9 }],
    };
  }
  return rows;
}

export const demoRecord = (id: string) => {
  const m = byId(id)?.matches ?? 0;
  return { wins: Math.ceil(m * 0.6), losses: Math.floor(m * 0.4) };
};
export const demoPlayerSeasonPoints = (id: string): number =>
  demoSeasonStandings().find((e) => e.playerId === id)?.points ?? 0;

// --- matches -----------------------------------------------------------------

export const demoOpponents = (): OpponentOption[] =>
  players.filter((p) => p.id !== DEMO_ME).map((p) => ({ id: p.id, display_name: p.name }));

export function demoSubmitMatch(input: {
  opponentId: string;
  games: { score_a: number; score_b: number }[];
  challenge?: { bestOf: number } | null;
}): { matchId: string; status: 'pending' } {
  const matchId = `m-${Date.now()}`;
  // Submitted by "you" → awaits the opponent, so a normal one doesn't join
  // your own list. A challenge match does, with the server's checks (0031).
  if (input.challenge) {
    const them = byId(input.opponentId)!;
    const open =
      myChallenges.some((c) => c.opponentId === them.id && c.result === null) || challengedBy.includes(them.id);
    if (!open) throw new Error('There\u2019s no challenge between you two this week to play.');
    const waiting =
      submittedPending.some((m) => m.challenge && m.opponentId === them.id) ||
      pending.some((m) => m.challenge && m.submitterId === them.id);
    if (waiting) throw new Error('Your challenge match is already recorded: it\u2019s waiting to be confirmed.');
    const myGames = input.games.filter((g) => g.score_a > g.score_b).length;
    submittedPending = [
      {
        matchId,
        opponentId: them.id,
        opponentName: them.name,
        opponentAvatarUrl: them.avatarUrl ?? null,
        iWon: myGames * 2 > input.games.length,
        myGames,
        opponentGames: input.games.length - myGames,
        games: input.games.map((g) => ({ myScore: g.score_a, opponentScore: g.score_b })),
        submittedAt: new Date().toISOString(),
        challenge: input.challenge,
      },
      ...submittedPending,
    ];
  }
  return { matchId, status: 'pending' };
}

export const demoPending = (): PendingMatch[] => [
  ...waitingResults(false).map(({ other, ...r }) => ({
    ...r,
    submitterId: other.id,
    submitterName: other.name,
    submitterAvatarUrl: other.avatarUrl ?? null,
  })),
  ...pending,
];

export const demoSubmittedPending = (): SubmittedPendingMatch[] => [
  ...waitingResults(true).map(({ other, ...r }) => ({
    ...r,
    opponentId: other.id,
    opponentName: other.name,
    opponentAvatarUrl: other.avatarUrl ?? null,
  })),
  ...submittedPending,
];

export function demoConfirm(
  matchId: string,
  action: 'confirm' | 'decline',
  pace?: { at: string | null },
): { status: string; you?: { delta: number; rating: number; rd: number; boost?: number | null } } {
  const result = waitingResult(matchId);
  if (result) {
    const { t, node } = result;
    if (action === 'confirm') keepNextPace(t, node, pace);
    const games = node.pending!.games;
    node.pending = null;
    if (action !== 'confirm') return { status: 'rejected' };
    const winner = aWonGames(games) ? node.playerA! : node.playerB!;
    node.games = games;
    advance(t, node, winner);
    const me = byId(DEMO_ME)!;
    const delta = winner === DEMO_ME ? 16 : -14;
    me.matches += 1;
    me.rating += delta;
    me.rd = Math.max(40, me.rd - 3);
    return { status: 'confirmed', you: { delta, rating: me.rating, rd: me.rd } };
  }
  const match = pending.find((m) => m.matchId === matchId);
  pending = pending.filter((m) => m.matchId !== matchId);
  if (action !== 'confirm' || !match) {
    return { status: action === 'confirm' ? 'confirmed' : 'rejected' };
  }
  const me = byId(DEMO_ME)!;
  let delta = match.iWon ? 14 : -12;
  // A challenge match settles your challenge with them (and theirs with you):
  // a win's gain is boosted by your challenge wins so far this week.
  let boost: number | null = null;
  if (match.challenge) {
    const mine = myChallenges.find((c) => c.opponentId === match.submitterId && c.result === null);
    if (mine) {
      if (match.iWon) {
        boost = challengeBoost(myChallenges.filter((c) => c.result === 'won').length);
        delta = Math.round(14 * boost);
      }
      Object.assign(mine, {
        result: match.iWon ? 'won' : 'lost',
        multiplier: boost,
        delta,
        score: { mine: match.myGames, theirs: match.opponentGames },
      });
    }
    challengedBy = challengedBy.filter((id) => id !== match.submitterId);
  }
  me.matches += 1;
  me.rating += delta;
  me.rd = Math.max(40, me.rd - 3);
  return { status: 'confirmed', you: { delta, rating: me.rating, rd: me.rd, boost } };
}

// --- weekly challenges -------------------------------------------------------

type DChallenge = Omit<ChallengeOpponent, 'name' | 'avatarUrl' | 'rating'>;

// You're in (since last week): Ana beaten (+25%), Fei and Dana still to play
// (Fei's match is waiting for you to confirm). Two-way (0033): each is theirs
// too.
let challengeStart: string | null = addDays(thisWeek(), -7);
let myChallenges: DChallenge[] = [
  { opponentId: 'p2', result: 'won', multiplier: 1.25, delta: 11, score: { mine: 2, theirs: 1 }, mutual: true },
  { opponentId: 'p7', result: null, multiplier: null, delta: null, score: null, mutual: true },
  { opponentId: 'p5', result: null, multiplier: null, delta: null, score: null, mutual: true },
];
let challengedBy: string[] = [];

export function demoChallengeState(): ChallengeState {
  return {
    week: thisWeek(),
    twoWay: true,
    canPlay: true,
    startsOn: challengeStart,
    mine: myChallenges.map((c) => {
      const p = byId(c.opponentId)!;
      return { ...c, name: p.name, avatarUrl: p.avatarUrl ?? null, rating: p.rating };
    }),
    pickedBy: challengedBy.map((id) => ({ playerId: id, name: byId(id)!.name, avatarUrl: byId(id)!.avatarUrl ?? null })),
  };
}

// The server's switch (0031): this week until Wednesday if asked, else from
// next Monday; this week's 3 straight away (three you've hardly played).
export function demoSetChallenges(on: boolean, startThisWeek: boolean): string | null {
  if (!on) {
    challengeStart = null;
    // Two-way (0033): the ones not played yet are called off, unless their
    // challenge match is waiting to be confirmed.
    const waiting = new Set([
      ...pending.filter((m) => m.challenge).map((m) => m.submitterId),
      ...submittedPending.filter((m) => m.challenge).map((m) => m.opponentId),
    ]);
    myChallenges = myChallenges.filter((c) => c.result !== null || waiting.has(c.opponentId));
    return null;
  }
  const week = thisWeek();
  const start = startThisWeek && canStartThisWeek() ? week : addDays(week, 7);
  challengeStart = challengeStart && challengeStart < start ? challengeStart : start;
  if (challengeStart <= week && myChallenges.length < 3) {
    const taken = new Set(myChallenges.map((c) => c.opponentId));
    const more = ['p4', 'p6', 'p3'].filter((id) => !taken.has(id)).slice(0, 3 - myChallenges.length);
    myChallenges = [
      ...myChallenges,
      ...more.map((opponentId) => ({ opponentId, result: null, multiplier: null, delta: null, score: null, mutual: true })),
    ];
  }
  return challengeStart;
}

// --- ready to play -----------------------------------------------------------

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
// You're ready (and Ben pinged you); so are Ana, Dana (one of your
// challenges) and Ben. Ben has notifications off.
let meReadySince: string | null = minutesAgo(25);
const readyOthers: { id: string; since: string }[] = [
  { id: 'p2', since: minutesAgo(95) },
  { id: 'p5', since: minutesAgo(40) },
  { id: 'p3', since: minutesAgo(14) },
];
const pingsToMe = [{ fromId: 'p3', at: minutesAgo(12) }];
const myPings: Record<string, string> = {};
const WITHOUT_NOTIFICATIONS = ['p3'];

export function demoReadyState(): ReadyState {
  const now = Date.now();
  return {
    today: clubDay(now),
    meSince: meReadySince,
    others: readyOthers.map(({ id, since }) => {
      const p = byId(id)!;
      return { playerId: id, name: p.name, avatarUrl: p.avatarUrl ?? null, rating: p.rating, since };
    }),
    pingedAt: Object.fromEntries(Object.entries(myPings).filter(([, at]) => now - Date.parse(at) < 30 * 60_000)),
    pingsToMe: pingsToMe.map(({ fromId, at }) => ({ fromId, name: byId(fromId)!.name, at })),
  };
}

export const demoReadyIds = (): Set<string> =>
  new Set([...readyOthers.map((r) => r.id), ...(meReadySince ? [DEMO_ME] : [])]);

export function demoSetReady(on: boolean): string | null {
  meReadySince = on ? (meReadySince ?? new Date().toISOString()) : null;
  return meReadySince;
}

// The server's rules (0032): only ready players, not yourself, once every 30
// minutes each; pinging makes you ready.
export function demoPing(ids: string[]): PingResult[] {
  demoSetReady(true);
  const now = Date.now();
  return [...new Set(ids)].map((id): PingResult => {
    const base = { playerId: id, pinged: false, notified: false };
    if (id === DEMO_ME) return { ...base, reason: 'yourself' };
    if (!readyOthers.some((r) => r.id === id)) return { ...base, reason: 'not ready' };
    if (myPings[id] && now - Date.parse(myPings[id]) < 30 * 60_000) return { ...base, reason: 'pinged recently' };
    myPings[id] = new Date(now).toISOString();
    return { playerId: id, pinged: true, reason: null, notified: !WITHOUT_NOTIFICATIONS.includes(id) };
  });
}

// --- doubles -----------------------------------------------------------------

type DTeam = { id: string; a: string; b: string; rating: number; rd: number; matches: number; wins: number; losses: number };

const teams: DTeam[] = [
  { id: 't1', a: 'p2', b: 'p3', rating: 1648, rd: 92, matches: 12, wins: 9, losses: 3 },
  { id: 't2', a: 'p4', b: 'p5', rating: 1583, rd: 108, matches: 8, wins: 5, losses: 3 },
  { id: 't3', a: DEMO_ME, b: 'p6', rating: 1541, rd: 131, matches: 5, wins: 3, losses: 2 },
  { id: 't4', a: 'p7', b: 'p8', rating: 1466, rd: 152, matches: 4, wins: 1, losses: 3 },
  { id: 't5', a: DEMO_ME, b: 'p2', rating: 1580, rd: 290, matches: 1, wins: 1, losses: 0 },
];

const toTeam = (t: DTeam): Team => {
  const m = (id: string) => ({ id, name: byId(id)!.name, avatarUrl: byId(id)!.avatarUrl ?? null });
  return {
    id: t.id,
    members: [m(t.a), m(t.b)],
    rating: t.rating,
    rd: t.rd,
    matchesPlayed: t.matches,
    wins: t.wins,
    losses: t.losses,
  };
};

export const demoTeamLeaderboard = (): RankedTeam[] =>
  teams
    .filter((t) => t.matches >= 3)
    .sort((x, y) => y.rating - x.rating)
    .map((t, i) => ({ ...toTeam(t), rank: i + 1 }));

export const demoMyTeams = (): Team[] =>
  teams
    .filter((t) => t.a === DEMO_ME || t.b === DEMO_ME)
    .sort((x, y) => y.rating - x.rating)
    .map(toTeam);

let doublesToConfirm: DoublesPendingMatch[] = [
  {
    matchId: 'dpm1',
    partnerId: 'p6',
    partnerName: 'Emil',
    opponentIds: ['p4', 'p5'],
    opponentNames: ['Cris', 'Dana'],
    submitterId: 'p4',
    submitterName: 'Cris',
    iWon: false,
    myGames: 1,
    opponentGames: 2,
    games: [
      { myScore: 11, opponentScore: 8 },
      { myScore: 9, opponentScore: 11 },
      { myScore: 10, opponentScore: 12 },
    ],
    submittedAt: new Date(Date.now() - 35 * 60 * 1000).toISOString(),
  },
];

const doublesAwaitingOpponents: DoublesPendingMatch[] = [
  {
    matchId: 'dspm1',
    partnerId: 'p2',
    partnerName: 'Ana',
    opponentIds: ['p7', 'p8'],
    opponentNames: ['Fei', 'Gabi'],
    submitterId: DEMO_ME,
    submitterName: 'You',
    iWon: true,
    myGames: 2,
    opponentGames: 0,
    games: [
      { myScore: 11, opponentScore: 6 },
      { myScore: 11, opponentScore: 9 },
    ],
    submittedAt: new Date(Date.now() - 90 * 60 * 1000).toISOString(),
  },
];

export const demoDoublesToConfirm = (): DoublesPendingMatch[] => [...doublesToConfirm];

export const demoDoublesAwaitingOpponents = (): DoublesPendingMatch[] => [...doublesAwaitingOpponents];

export function demoSubmitDoublesMatch(): { matchId: string; status: 'pending' } {
  // Like demoSubmitMatch: it waits on the opponents, so no list changes here.
  return { matchId: `dm-${Date.now()}`, status: 'pending' };
}

export function demoConfirmDoubles(
  matchId: string,
  action: 'confirm' | 'decline',
): { status: string; yourTeam?: { delta: number; rating: number; rd: number } } {
  const match = doublesToConfirm.find((m) => m.matchId === matchId);
  doublesToConfirm = doublesToConfirm.filter((m) => m.matchId !== matchId);
  if (action !== 'confirm' || !match) {
    return { status: action === 'confirm' ? 'confirmed' : 'rejected' };
  }
  const team = teams.find((t) => t.id === 't3')!; // You & Emil
  const delta = match.iWon ? 16 : -13;
  team.matches += 1;
  team.rating += delta;
  team.rd = Math.max(40, team.rd - 6);
  if (match.iWon) team.wins += 1;
  else team.losses += 1;
  return { status: 'confirmed', yourTeam: { delta, rating: team.rating, rd: team.rd } };
}

// --- tiers -------------------------------------------------------------------

// Tiers straight from the ratings with the default lines; Ana (best) is
// Legend and Fei hasn't played for a while, so every look shows up.
export function demoBadges(): { badges: Record<string, PlayerBadge>; lines: TierLine[] } {
  const lines = DEFAULT_TIER_LINES;
  const tierFor = (rating: number): Tier =>
    [...lines].reverse().find((l) => rating >= l.minRating)?.tier ?? 'bronze';
  const best = [...players].filter((p) => p.matches >= 3).sort((a, b) => b.rating - a.rating)[0];
  const leader = demoSeasonStandings()[0]?.playerId;
  const badges: Record<string, PlayerBadge> = {};
  for (const p of players) {
    const tier: Tier = p.matches >= 3 ? tierFor(p.rating) : 'unranked';
    const title = p.id === DEMO_ME ? myTitle : DEMO_TITLES[p.id] ?? null;
    badges[p.id] = {
      playerId: p.id,
      tier,
      bestTier: tier,
      legend: p.id === best?.id,
      inactive: p.id === 'p7',
      championCount: p.id === 'p2' ? 1 : 0,
      seasonLeader: p.id === leader,
      title,
      titleLabel: title ? titleLabel(title) : null,
    };
  }
  return { badges, lines };
}

// --- titles ------------------------------------------------------------------
// The same catalog as the migrations (0015-0038); progress made up per player,
// plus the finished Autumn Open (Ana beat Ben in the final).

const DEMO_CATALOG: Achievement[] = [
  { code: 'regular', name: 'Regular', description: 'Play 25 matches', emoji: '🏓', target: 25, sort: 10 },
  { code: 'iron_paddle', name: 'Iron Paddle', description: 'Play 100 matches', emoji: '🛡️', target: 100, sort: 20 },
  { code: 'social_butterfly', name: 'Social Butterfly', description: 'Play 15 different opponents', emoji: '🦋', target: 15, sort: 30 },
  { code: 'giant_slayer', name: 'Giant Slayer', description: 'Beat someone rated 300+ points above you who has played 10+ matches', emoji: '🗡️', target: 1, sort: 40 },
  { code: 'farmer', name: 'Farmer', description: 'Play 10+ matches against the same player and win at least 80% of them', emoji: '🌾', target: 10, sort: 45 },
  { code: 'comeback_kid', name: 'Comeback Kid', description: 'Win a match after losing the first two games', emoji: '🔄', target: 1, sort: 50 },
  { code: 'bagel_baker', name: 'Bagel Baker', description: 'Win a game 11–0', emoji: '🥯', target: 1, sort: 60 },
  { code: 'deuce_master', name: 'Deuce Master', description: 'Win 10 games that went past 10–10', emoji: '🎯', target: 10, sort: 70 },
  { code: 'on_fire', name: 'On Fire', description: 'Win 5 matches in a row against 3+ different opponents', emoji: '🔥', target: 5, sort: 80 },
  { code: 'doubles_dynamo', name: 'Doubles Dynamo', description: 'Win 20 doubles matches', emoji: '🤝', target: 20, sort: 90 },
  { code: 'ride_or_die', name: 'Ride or Die', description: 'Win 10 doubles matches with the same partner', emoji: '🫶', target: 10, sort: 92 },
  { code: 'partner_hopper', name: 'Partner Hopper', description: 'Play doubles with 5 different partners', emoji: '🔀', target: 5, sort: 94 },
  { code: 'finalist', name: 'Finalist', description: 'Reach a tournament final', emoji: '🎖️', target: 1, sort: 100 },
  { code: 'dark_horse', name: 'Dark Horse', description: 'Win your way into a tournament semifinal from the bottom pot', emoji: '🐴', target: 1, sort: 104 },
  { code: 'seed_killer', name: 'Beast Killer', description: 'Knock the #1 seed out of a tournament', emoji: '🐉', target: 1, sort: 106 },
  { code: 'unlucky', name: 'Unlucky', description: 'Lose the first match you play in a tournament', emoji: '🎲', target: 1, sort: 108 },
  { code: 'champion', name: 'Champion', description: 'Win a tournament', emoji: '🏆', target: 1, sort: 110 },
  { code: 'unkillable_demon_king', name: 'Unkillable Demon King', description: 'Win a tournament without losing a single game', emoji: '👹', target: 1, sort: 112 },
  { code: 'zombie_king', name: 'Zombie King', description: "Get knocked out of a tournament, then win it in someone else's place", emoji: '🧟', target: 1, sort: 113 },
  { code: 'supernova', name: 'Supernova', description: "Win 3 tournaments in a row (skipping one doesn't break the run)", emoji: '🌟', target: 3, sort: 114 },
  { code: 'lunch_break_legend', name: 'Lunch Break Legend', description: 'Win 10 matches between 12:00 and 14:00', emoji: '🥪', target: 10, sort: 120 },
  { code: 'night_owl', name: 'Night Owl', description: 'Play a match after 20:00', emoji: '🦉', target: 1, sort: 130 },
  { code: 'touch_grass', name: 'Touch Grass', description: 'Play 10 matches in one day', emoji: '🌱', target: 10, sort: 140 },
  { code: 'coin_flip', name: 'Coin Flip', description: 'Have exactly as many wins as losses after 20+ matches', emoji: '🪙', target: 1, sort: 150 },
];

const daysAgo = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
const DEMO_PROGRESS: Record<string, Record<string, { progress: number; earnedAt: string | null }>> = {
  [DEMO_ME]: {
    regular: { progress: 14, earnedAt: null },
    social_butterfly: { progress: 7, earnedAt: null },
    giant_slayer: { progress: 1, earnedAt: daysAgo(5) },
    farmer: { progress: 6, earnedAt: null },
    bagel_baker: { progress: 1, earnedAt: daysAgo(12) },
    deuce_master: { progress: 6, earnedAt: null },
    on_fire: { progress: 3, earnedAt: null },
    doubles_dynamo: { progress: 3, earnedAt: null },
    lunch_break_legend: { progress: 7, earnedAt: null },
    touch_grass: { progress: 4, earnedAt: null },
    ride_or_die: { progress: 3, earnedAt: null },
    partner_hopper: { progress: 2, earnedAt: null },
  },
  p2: {
    regular: { progress: 25, earnedAt: daysAgo(60) },
    iron_paddle: { progress: 41, earnedAt: null },
    social_butterfly: { progress: 15, earnedAt: daysAgo(40) },
    deuce_master: { progress: 10, earnedAt: daysAgo(20) },
    on_fire: { progress: 5, earnedAt: daysAgo(15) },
    lunch_break_legend: { progress: 10, earnedAt: daysAgo(9) },
    night_owl: { progress: 1, earnedAt: daysAgo(33) },
    unkillable_demon_king: { progress: 1, earnedAt: daysAgo(25) }, // the Autumn Open without dropping a game
    supernova: { progress: 1, earnedAt: null }, // the Autumn Open: one in a row
  },
  p3: {
    regular: { progress: 25, earnedAt: daysAgo(30) },
    social_butterfly: { progress: 11, earnedAt: null },
    seed_killer: { progress: 1, earnedAt: daysAgo(26) },
    farmer: { progress: 10, earnedAt: daysAgo(4) },
    touch_grass: { progress: 10, earnedAt: daysAgo(18) },
  },
  // Cris and Dana lost their Autumn Open semifinals, their first matches there.
  p4: { unlucky: { progress: 1, earnedAt: daysAgo(26) } },
  p5: { unlucky: { progress: 1, earnedAt: daysAgo(26) } },
};
const AUTUMN = { tournamentId: 'demo-t0', tournamentName: 'Autumn Open', at: daysAgo(25), startedAt: daysAgo(30) };
// The Autumn Open's podium: Ana won the final against Ben; Cris beat Dana for third place.
const DEMO_HONOURS: Record<string, 1 | 2 | 3> = { p2: 1, p3: 2, p4: 3 };
const DEMO_TITLES: Record<string, string> = { p2: 'unkillable_demon_king', p3: 'finalist' };
let myTitle: string | null = null;

function titleLabel(title: string): string {
  if (title.startsWith('champion:')) return `Champion · ${AUTUMN.tournamentName}`;
  return DEMO_CATALOG.find((a) => a.code === title)?.name ?? title;
}

export function demoTrophies(playerId: string): Trophies {
  const progress = { ...(DEMO_PROGRESS[playerId] ?? {}) };
  const p = byId(playerId);
  if (p && !progress.regular) progress.regular = { progress: Math.min(p.matches, 25), earnedAt: null };
  const place = DEMO_HONOURS[playerId];
  const honours = place ? [{ ...AUTUMN, place, won: place === 1 }] : [];
  const titles = [
    ...Object.entries(progress)
      .filter(([, v]) => v.earnedAt)
      .map(([code, v]) => ({ title: code, label: titleLabel(code), earnedAt: v.earnedAt! })),
    ...(place && place <= 2 ? [{ title: 'finalist', label: 'Finalist', earnedAt: AUTUMN.at }] : []),
    ...(place === 1 ? [{ title: 'champion:demo-t0', label: titleLabel('champion:demo-t0'), earnedAt: AUTUMN.at }] : []),
  ].sort((a, b) => (a.earnedAt < b.earnedAt ? -1 : 1));
  return { catalog: DEMO_CATALOG, progress, honours, titles };
}

export function demoSetTitle(title: string | null): void {
  if (title && !demoTrophies(DEMO_ME).titles.some((t) => t.title === title)) throw new Error("That title isn't earned yet");
  myTitle = title;
}

// --- tournaments -------------------------------------------------------------
// Mirrors the server: registration until kickoff for anyone (1500 with no
// matches yet), live pots (4 from 8 players, else 2), the draw at kickoff (each
// pot shuffled, Pot 1 seeded first, standard bracket), admin start/move/cancel.

const MIN_PLAYERS = 4;
// For the pots and the draw, as tournament_live_pots (0020).
const potRating = (p: P) => (p.matches === 0 ? 1500 : p.rating);

// The last round's second match is for third place, between the semifinal
// losers (0030); its first is the final. (As lib/tournaments' isThirdPlace,
// which this module can't import: that one imports this. A function
// declaration, as the demo tournaments are built before this line runs.)
function isThird(n: Pick<TournamentNode, 'round' | 'slot'>, rounds: number): boolean {
  return rounds >= 2 && n.round === rounds && n.slot === 1;
}

function listItem(t: TStore): TournamentListItem {
  const ids = t.summary.status === 'registration' ? t.registrations.map((r) => r.playerId) : t.participants.map((p) => p.playerId);
  const current = t.summary.status === 'registration' || t.summary.status === 'active';
  const final = t.summary.size ? t.nodes.find((n) => n.round === Math.log2(t.summary.size!) && n.slot === 0) : undefined;
  const champion = t.summary.status === 'completed' && final?.winnerId ? byId(final.winnerId)?.name ?? null : null;
  return { ...t.summary, registeredCount: current ? ids.length : null, imIn: ids.includes(DEMO_ME), champion };
}

// Postgres's ntile: n rows into k buckets as equal as possible, bigger first.
function ntile(i: number, n: number, k: number): number {
  const base = Math.floor(n / k);
  const extra = n % k;
  const inBig = extra * (base + 1);
  return i < inBig ? Math.floor(i / (base + 1)) + 1 : extra + Math.floor((i - inBig) / base) + 1;
}

function livePots(t: TStore): TournamentParticipant[] {
  const regs = t.registrations
    .map((r) => ({ at: r.at, p: byId(r.playerId)! }))
    .sort((a, b) => potRating(b.p) - potRating(a.p) || a.at - b.at);
  const k = regs.length >= 8 ? 4 : regs.length >= 2 ? 2 : 1;
  return regs.map(({ p, at }, i) => ({
    playerId: p.id,
    name: p.name,
    avatarUrl: p.avatarUrl ?? null,
    seed: null,
    pot: ntile(i, regs.length, k),
    rating: potRating(p),
    registeredAt: new Date(at).toISOString(),
  }));
}

const find = (id: string) => {
  const t = tournaments.find((x) => x.summary.id === id);
  if (!t) throw new Error('Tournament not found');
  return t;
};

function closedReason(t: TStore): string | null {
  if (t.summary.status === 'cancelled') return 'This tournament was cancelled';
  if (t.summary.status !== 'registration') return 'This tournament has already started';
  if (t.summary.kickoffAt && new Date(t.summary.kickoffAt).getTime() <= Date.now()) return 'Registration closed at kickoff';
  return null;
}

export const demoTournaments = (): TournamentListItem[] =>
  tournaments.map(listItem).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

export function demoTournamentDetail(id: string): TournamentDetail {
  const t = find(id);
  const participants =
    t.summary.status === 'registration'
      ? livePots(t)
      : [...t.participants].sort((a, b) => (a.seed ?? 0) - (b.seed ?? 0));
  const nameById: Record<string, string> = {};
  for (const p of participants) nameById[p.playerId] = p.name;
  return {
    tournament: { ...t.summary },
    participants,
    nodes: t.nodes.map((n) => ({ ...n })),
    nameById,
    totalRounds: t.summary.size ? Math.log2(t.summary.size) : 0,
    rounds: t.rounds.map((r) => ({ ...r })),
    table: demoTable(),
    paces: (t.paces ?? []).map(({ playerId, round, at }) => ({ playerId, round, at })),
    paceLive: true,
    replacements: (t.replacements ?? []).map((r) => ({ ...r })),
    withdrawals: [...(t.withdrawals ?? [])],
    // Only your own asks, made or received (as the server lets you read).
    placeOffers: (t.placeOffers ?? [])
      .filter((o) => o.fromPlayer === DEMO_ME || o.toPlayer === DEMO_ME)
      .map((o) => ({ ...o })),
  };
}

export function demoCreateTournament(input: { name: string; bestOf: number; kickoffAt: string }): { tournamentId: string } {
  const id = `t-${Date.now()}`;
  tournaments.push({
    summary: {
      id,
      name: input.name,
      status: 'registration',
      size: null,
      bestOf: input.bestOf,
      tier: 1,
      createdAt: new Date().toISOString(),
      kickoffAt: input.kickoffAt,
      endedAt: null,
      createdBy: DEMO_ME,
    },
    registrations: [],
    participants: [],
    nodes: [],
    rounds: [],
  });
  return { tournamentId: id };
}

export function demoRegister(id: string, join: boolean, pace?: { at: string | null }): void {
  const t = find(id);
  const closed = closedReason(t);
  if (closed) throw new Error(closed);
  if (!join) {
    t.registrations = t.registrations.filter((r) => r.playerId !== DEMO_ME);
    t.paces = (t.paces ?? []).filter((p) => p.playerId !== DEMO_ME);
    return;
  }
  if (pace?.at) checkPaceTime(t, pace.at);
  if (!t.registrations.some((r) => r.playerId === DEMO_ME)) t.registrations.push({ playerId: DEMO_ME, at: Date.now() });
  if (pace) keepPace(t, DEMO_ME, 0, pace.at);
}

// --- When players would like to play (0034) -----------------------------------

// Mirrors check_pace_time: a weekday, 11:00 to 18:00, from the first day of
// play (the weekday after kickoff, or today) up to a week after it.
function checkPaceTime(t: TStore, at: string): void {
  const ms = new Date(at).getTime();
  const len = slotMinutes(t.summary.bestOf) * 60_000;
  const first =
    t.summary.status === 'registration' && t.summary.kickoffAt
      ? nextWeekday(clubDay(t.summary.kickoffAt))
      : clubDay(Date.now());
  const day = clubDay(ms);
  if (!(ms >= Date.now() + 15 * 60_000)) throw new Error('Pick a time in the future');
  if (day < first) throw new Error(`The first matches are on ${formatDay(first)}`);
  if (day > addDays(first, PACE_DAYS)) throw new Error(`Pick a day up to ${formatDay(addDays(first, PACE_DAYS))} at the latest`);
  if (isWeekend(day)) throw new Error('Matches are played on weekdays');
  if (clubClock(ms) < CLUB_OPENS || clubClock(ms + len) > CLUB_CLOSES || clubDay(ms + len) !== day) {
    throw new Error(`Matches are played between ${CLUB_OPENS} and ${CLUB_CLOSES}`);
  }
}

function keepPace(t: TStore, playerId: string, round: number, at: string | null, used = false): void {
  t.paces = [...(t.paces ?? []).filter((p) => !(p.playerId === playerId && p.round === round)), { playerId, round, at, used }];
}

const hasPlayed = (t: TStore, playerId: string) =>
  t.nodes.some((n) => n.status === 'completed' && n.playerA && n.playerB && (n.playerA === playerId || n.playerB === playerId));

// Mirrors wanted_time: their choice for that round's match, or (for their
// first match) the one from when they joined; null: as soon as possible.
// (Choices already used don't count again: 0035.)
function wantedTime(t: TStore, playerId: string, round: number): number | null {
  const paces = t.paces ?? [];
  const own = paces.find((p) => p.playerId === playerId && p.round === round);
  const first = !own && !hasPlayed(t, playerId) ? paces.find((p) => p.playerId === playerId && p.round === 0) : undefined;
  const pick = own ?? first;
  return pick && !pick.used && pick.at ? new Date(pick.at).getTime() : null;
}

// Mirrors use_pace (0035): kept, marked used.
function usePace(t: TStore, playerId: string, round: number): void {
  const first = !hasPlayed(t, playerId);
  for (const p of t.paces ?? []) {
    if (p.playerId === playerId && (p.round === round || (first && p.round === 0))) p.used = true;
  }
}

// Mirrors set_tournament_pace.
export function demoSetPace(id: string, round: number | null, at: string | null): void {
  const t = find(id);
  const playerIn =
    t.summary.status === 'registration'
      ? t.registrations.some((r) => r.playerId === DEMO_ME)
      : t.participants.some((p) => p.playerId === DEMO_ME);
  if (!playerIn) throw new Error('Join the tournament first');
  if (t.summary.status === 'registration') {
    if (round !== null) throw new Error("Until the draw, it's for your first match");
  } else if (t.summary.status === 'active') {
    if (round === null || !t.nodes.some((n) => n.round === round)) throw new Error('Which match?');
    const m = t.nodes.find((n) => n.round === round && n.status !== 'completed' && isMine(n));
    if (m && (m.scheduledAt || m.proposedAt)) throw new Error('Your match already has a time: ask to move it instead');
  } else {
    throw new Error("This tournament isn't open");
  }
  if (at) checkPaceTime(t, at);
  keepPace(t, DEMO_ME, round ?? 0, at);
  scheduleMatches(t);
}

// The next match's choice, sent with a result (chooseNextMatchPace).
function keepNextPace(t: TStore, node: TournamentNode, pace: { at: string | null } | undefined): void {
  if (!pace || !t.summary.size || node.round >= Math.log2(t.summary.size)) return;
  if (pace.at) checkPaceTime(t, pace.at);
  keepPace(t, DEMO_ME, node.round + 1, pace.at);
}

function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function draw(t: TStore): void {
  const pots = livePots(t);
  if (pots.length < MIN_PLAYERS) throw new Error(`A tournament needs at least ${MIN_PLAYERS} players to start`);
  const seeded = [1, 2, 3, 4].flatMap((pot) => shuffled(pots.filter((p) => p.pot === pot)));
  const { nodes, size } = buildBracket(seeded.map((p) => p.playerId));
  t.participants = seeded.map((p, i) => ({ ...p, seed: i + 1 }));
  t.nodes = nodes;
  t.summary.size = size;
  t.summary.status = 'active';
  t.rounds = [];
  scheduleMatches(t);
}

export function demoStartNow(id: string): void {
  const t = find(id);
  if (t.summary.status !== 'registration') throw new Error('This tournament has already started');
  draw(t);
  t.summary.kickoffAt = new Date().toISOString();
}

export function demoKickoffDue(): void {
  for (const t of tournaments) {
    const due = t.summary.status === 'registration' && !!t.summary.kickoffAt && new Date(t.summary.kickoffAt).getTime() <= Date.now();
    if (due && t.registrations.length >= MIN_PLAYERS) draw(t);
  }
}

export function demoReschedule(id: string, kickoffAt: string): void {
  const t = find(id);
  if (t.summary.status !== 'registration') throw new Error("Only a tournament that hasn't started can be rescheduled");
  if (new Date(kickoffAt).getTime() <= Date.now()) throw new Error('Pick a kickoff time in the future');
  t.summary.kickoffAt = kickoffAt;
}

export function demoCancel(id: string): void {
  const t = find(id);
  if (t.summary.status !== 'registration') throw new Error("Only a tournament that hasn't started can be cancelled");
  t.summary.status = 'cancelled';
}

// Whether side A won these games (the most games; one game: the most points).
const aWonGames = (games: GameScore[]) =>
  games.filter((g) => g.a > g.b).length > games.filter((g) => g.b > g.a).length;

// Mirrors submit-tournament-match (0028): a result you record as one of the
// players waits for your opponent to confirm it (nobody does in the demo);
// as the organizer (you're an admin here) it counts straight away.
export function demoRecordTournamentMatch(input: {
  tournamentMatchId: string;
  games: Array<{ score_a: number; score_b: number }>;
  pace?: { at: string | null };
}): { status: 'pending' | 'confirmed'; winnerId: string; waitingFor?: string | null } {
  const { t, node } = nodeOf(input.tournamentMatchId);
  if (node.status !== 'ready' || !node.playerA || !node.playerB) throw new Error('This match is not ready to be played yet');
  const games = input.games.map((g) => ({ a: g.score_a, b: g.score_b }));
  const winner = aWonGames(games) ? node.playerA : node.playerB;
  if (node.playerA === DEMO_ME || node.playerB === DEMO_ME) {
    if (node.pending) throw new Error('A result for this match is already waiting to be confirmed');
    keepNextPace(t, node, input.pace);
    node.pending = { matchId: `tr-${Date.now()}`, by: DEMO_ME, games };
    Object.assign(node, { proposedAt: null, proposedBy: null });
    const other = node.playerA === DEMO_ME ? node.playerB : node.playerA;
    return { status: 'pending', winnerId: winner, waitingFor: byId(other)?.name ?? null };
  }
  node.pending = null;
  node.games = games;
  advance(t, node, winner);
  return { status: 'confirmed', winnerId: winner };
}

// A tournament result waiting to be confirmed, by its match id.
function waitingResult(matchId: string): { t: TStore; node: TournamentNode } | null {
  for (const t of tournaments) {
    const node = t.nodes.find((n) => n.pending?.matchId === matchId);
    if (node) return { t, node };
  }
  return null;
}

// Results waiting in tournaments you play in: recorded by you, or for you to confirm.
function waitingResults(recordedByYou: boolean) {
  return tournaments.flatMap((t) =>
    t.nodes
      .filter((n) => n.pending && (n.playerA === DEMO_ME || n.playerB === DEMO_ME) && (n.pending.by === DEMO_ME) === recordedByYou)
      .map((n) => {
        const iAmA = n.playerA === DEMO_ME;
        const other = byId((iAmA ? n.playerB : n.playerA)!)!;
        const games = n.pending!.games.map((g) => ({ myScore: iAmA ? g.a : g.b, opponentScore: iAmA ? g.b : g.a }));
        const myGames = games.filter((g) => g.myScore > g.opponentScore).length;
        return {
          matchId: n.pending!.matchId,
          other,
          iWon: myGames > games.length - myGames,
          myGames,
          opponentGames: games.length - myGames,
          games,
          submittedAt: n.scheduledAt ?? new Date().toISOString(),
          tournament: {
            id: t.summary.id,
            name: t.summary.name,
            round: n.round,
            totalRounds: t.summary.size ? Math.log2(t.summary.size) : undefined,
            bestOf: t.summary.bestOf,
          },
        };
      }),
  );
}

// The match is over: the winner goes on (and the next match gets its time); a
// semifinal's loser to the third-place match, seated first so it gets the
// earlier time (0030). The final and the third-place match both played, the
// tournament is over.
function advance(t: TStore, node: TournamentNode, winner: string | null): void {
  Object.assign(node, { winnerId: winner, status: 'completed', proposedAt: null, proposedBy: null });
  // Its asks to take a place go (0037).
  t.placeOffers = (t.placeOffers ?? []).filter((o) => o.matchId !== node.id);
  const rounds = Math.log2(t.summary.size!);
  if (node.round < rounds) {
    const parent = t.nodes.find((n) => n.round === node.round + 1 && n.slot === Math.floor(node.slot / 2))!;
    if (node.slot % 2 === 0) parent.playerA = winner;
    else parent.playerB = winner;
    const third = node.round === rounds - 1 ? t.nodes.find((n) => isThird(n, rounds)) : undefined;
    if (third) {
      const loser = node.playerA === winner ? node.playerB : node.playerA;
      if (node.slot === 0) third.playerA = loser;
      else third.playerB = loser;
      if (third.playerA && third.playerB) third.status = 'ready';
    }
    if (parent.playerA && parent.playerB) parent.status = 'ready';
    // A match with a player who withdrew goes as a walkover (0037), before
    // the rest get their times.
    settle(t);
    scheduleMatches(t);
  } else if (t.nodes.every((n) => n.round !== rounds || n.status === 'completed')) {
    t.summary.status = 'completed';
    t.summary.endedAt = new Date().toISOString();
  }
}

// --- when matches are played -------------------------------------------------
// Mirrors 0018, 0027 and 0029: one round per weekday from the draw, each match
// the first free time on the one table (11:00-18:00, back to back, tried 5
// minutes apart): on its round's days at the draw, then as soon as both its
// players are known (unless an admin fixed its round's days). Players propose
// another time up to a day after the planned one and the other answers,
// admins move matches, set round dates and give walkovers. You're an admin
// here; nobody answers your proposals.

const nodeOf = (id: string) => {
  for (const t of tournaments) {
    const node = t.nodes.find((n) => n.id === id);
    if (node) return { t, node };
  }
  throw new Error('Match not found');
};

// Every match waiting on the table, in any tournament.
function demoTable(): TableTime[] {
  return tournaments.flatMap((t) =>
    t.nodes
      .filter((n) => n.status === 'ready' && n.scheduledAt)
      .map((n) => {
        const start = new Date(n.scheduledAt!).getTime();
        return { matchId: n.id, start, end: start + slotMinutes(t.summary.bestOf) * 60_000 };
      }),
  );
}

const clash = (matchId: string, at: number, len: number) =>
  demoTable().find((x) => x.matchId !== matchId && x.start < at + len && at < x.end);

// Mirrors first_free_time: a weekday, 11:00 to 18:00, 5-minute steps.
function firstFreeTime(matchId: string, len: number, from: number): number | null {
  let day = clubDay(from);
  for (let tries = 0; tries < 400; tries++, day = addDays(day, 1)) {
    if (isWeekend(day)) continue;
    const closes = clubMoment(day, CLUB_CLOSES).getTime();
    for (let at = clubMoment(day, CLUB_OPENS).getTime(); at + len <= closes; at += 5 * 60_000) {
      if (at >= from && !clash(matchId, at, len)) return at;
    }
  }
  return null;
}

// Mirrors schedule_tournament_matches (0034): a match whose two players are
// known gets the first free time when both want to play as soon as possible
// (from the weekday after the draw, then from a quarter of an hour on), their
// time when both want the same, else the later wish is asked of the other.
function scheduleMatches(t: TStore): void {
  if (t.summary.status !== 'active' || !t.summary.size) return;
  const len = slotMinutes(t.summary.bestOf) * 60_000;
  const now = Date.now();
  const rounds = Math.log2(t.summary.size);
  // In order, the third-place match ahead of the final (0030).
  const waiting = t.nodes
    .filter((n) => n.status === 'ready' && !n.scheduledAt && !n.proposedAt && n.playerA && n.playerB)
    .sort((a, b) => a.round - b.round || Number(isThird(b, rounds)) - Number(isThird(a, rounds)) || a.slot - b.slot);
  // Play has started (a match played or given as a walkover; a bye isn't one).
  const started = t.nodes.some((n) => n.status === 'completed' && n.playerA && n.playerB);
  const soonest = started ? now + 15 * 60_000 : clubMoment(nextWeekday(clubDay(now)), CLUB_OPENS).getTime();
  for (const n of waiting) {
    let wa = wantedTime(t, n.playerA!, n.round);
    let wb = wantedTime(t, n.playerB!, n.round);
    if (wa !== null && wa < soonest) wa = null;
    if (wb !== null && wb < soonest) wb = null;
    const wish = wa === null ? wb : wb === null ? wa : Math.max(wa, wb);
    const at = firstFreeTime(n.id, len, wish ?? soonest);
    if (at === null) continue;
    if (wish === null || wa === wb) {
      Object.assign(n, {
        scheduledAt: new Date(at).toISOString(),
        plannedOn: clubDay(at),
        proposedAt: null,
        proposedBy: null,
        timeSource: wish === null ? 'asap' : 'agreed',
      });
    } else {
      const asker = wb === null || (wa !== null && wa >= wb) ? n.playerA : n.playerB;
      Object.assign(n, { proposedAt: new Date(at).toISOString(), proposedBy: asker });
    }
    usePace(t, n.playerA!, n.round);
    usePace(t, n.playerB!, n.round);
  }
}

// Throws the reason `at` can't be the match's time, as the database does.
function checkTime(t: TStore, node: TournamentNode, at: string, byAdmin: boolean): void {
  const ms = new Date(at).getTime();
  const len = slotMinutes(t.summary.bestOf) * 60_000;
  if (!(ms >= Date.now() + 5 * 60_000)) throw new Error('Pick a time in the future');
  if (!byAdmin) {
    const day = clubDay(ms);
    if (clubClock(ms) < CLUB_OPENS || clubClock(ms + len) > CLUB_CLOSES || clubDay(ms + len) !== day) {
      throw new Error(`Matches are played between ${CLUB_OPENS} and ${CLUB_CLOSES}`);
    }
    if (isWeekend(day)) throw new Error('Matches are played on weekdays');
    // Up to a week ahead (0034).
    const latest = addDays(clubDay(Date.now()), PACE_DAYS);
    if (day > latest) throw new Error(`Pick a day up to ${formatDay(latest)} at the latest`);
  }
  const other = clash(node.id, ms, len);
  if (other) {
    const o = nodeOf(other.matchId).node;
    const name = (id: string | null) => byId(id ?? '')?.name ?? '?';
    throw new Error(
      `The table is taken then: ${name(o.playerA)} v ${name(o.playerB)} (${clubClock(other.start)}-${clubClock(other.end)})`,
    );
  }
}

const isMine = (n: TournamentNode) => n.playerA === DEMO_ME || n.playerB === DEMO_ME;

export function demoProposeMatchTime(id: string, at: string): void {
  const { t, node } = nodeOf(id);
  if (!isMine(node)) throw new Error('Only the two players can propose another time');
  if (node.status !== 'ready') throw new Error("This match isn't waiting to be played");
  if (node.scheduledAt && new Date(node.scheduledAt).getTime() === new Date(at).getTime()) {
    throw new Error("That's already its time");
  }
  checkTime(t, node, at, false);
  Object.assign(node, { proposedAt: new Date(at).toISOString(), proposedBy: DEMO_ME });
}

export function demoAnswerMatchTime(id: string, action: 'accept' | 'decline' | 'withdraw'): void {
  const { t, node } = nodeOf(id);
  if (!isMine(node)) throw new Error('Only the two players can answer');
  if (node.status !== 'ready' || !node.proposedAt) throw new Error("There's no other time to answer");
  if (action === 'withdraw' && node.proposedBy !== DEMO_ME) {
    throw new Error('Only the player who proposed it can take it back');
  }
  if (action !== 'withdraw' && node.proposedBy === DEMO_ME) throw new Error('The other player has to answer it');
  // A match with no time yet (0034): no declining, only another time.
  if (action === 'decline' && !node.scheduledAt) throw new Error('It has no time yet: suggest another one instead');
  if (action === 'accept') {
    checkTime(t, node, node.proposedAt, false);
    Object.assign(node, { scheduledAt: node.proposedAt, plannedOn: clubDay(node.proposedAt), timeSource: 'agreed' });
  }
  // Taking back an ask on a match with no time: as soon as possible is your choice now (0035).
  if (action === 'withdraw' && !node.scheduledAt) keepPace(t, DEMO_ME, node.round, null, true);
  Object.assign(node, { proposedAt: null, proposedBy: null });
  // Taking back an ask on a match with no time: as soon as possible.
  if (!node.scheduledAt) scheduleMatches(t);
}

export function demoMoveMatch(id: string, at: string): void {
  const { t, node } = nodeOf(id);
  if (node.status !== 'ready' || !node.playerA || !node.playerB) {
    throw new Error('Only a match waiting to be played can be moved');
  }
  checkTime(t, node, at, true);
  Object.assign(node, {
    scheduledAt: new Date(at).toISOString(),
    plannedOn: clubDay(at),
    proposedAt: null,
    proposedBy: null,
    timeSource: 'organizer',
  });
}

export function demoGiveWalkover(id: string, winnerId: string): void {
  const { t, node } = nodeOf(id);
  if (node.status !== 'ready' || !node.playerA || !node.playerB) {
    throw new Error('Only a match waiting to be played can be given as a walkover');
  }
  if (winnerId !== node.playerA && winnerId !== node.playerB) throw new Error('The winner has to be one of the two players');
  node.pending = null;
  node.walkover = true;
  advance(t, node, winnerId);
}

// Mirrors replace_tournament_player (0036): a player already out takes the
// seat of one who can't go on; the match keeps its time.
export function demoReplaceTournamentPlayer(id: string, outId: string, inId: string): void {
  const { t, node } = nodeOf(id);
  giveSeat(t, node, outId, inId, true);
}

// Mirrors give_tournament_seat (0036, 0037): `organizer` when the organizer
// made the change (the time is theirs then).
function giveSeat(t: TStore, node: TournamentNode, outId: string, inId: string, organizer: boolean): void {
  const id = node.id;
  if (t.summary.status !== 'active') throw new Error('Players can only be replaced while the tournament is being played');
  if (node.status === 'completed') throw new Error('This match has been played');
  if (outId !== node.playerA && outId !== node.playerB) throw new Error("Pick one of this match's players to replace");
  if (!inId || inId === outId) throw new Error('Pick who takes their place');
  if (!t.participants.some((p) => p.playerId === inId)) throw new Error('Only a player from this tournament can take the place');
  if (t.nodes.some((n) => n.status !== 'completed' && (n.playerA === inId || n.playerB === inId))) {
    throw new Error(`${byId(inId)?.name ?? 'That player'} still has a match to play in this tournament`);
  }
  const other = node.playerA === outId ? node.playerB : node.playerA;
  // No time and nothing asked of anyone after this: the opponent's wish counts again.
  if (other && !node.scheduledAt && (!node.proposedAt || node.proposedBy === outId)) {
    const first = !hasPlayed(t, other);
    for (const p of t.paces ?? []) {
      if (p.playerId === other && (p.round === node.round || (first && p.round === 0))) p.used = false;
    }
  }
  node.pending = null;
  // Back in; asks for this seat, or to them, go (0037).
  t.withdrawals = (t.withdrawals ?? []).filter((p) => p !== inId);
  t.placeOffers = (t.placeOffers ?? []).filter((o) => !(o.matchId === id && o.fromPlayer === outId) && o.toPlayer !== inId);
  if (node.playerA === outId) node.playerA = inId;
  else node.playerB = inId;
  if (node.proposedBy === outId) Object.assign(node, { proposedAt: null, proposedBy: null });
  if (node.scheduledAt && organizer) node.timeSource = 'organizer';
  // One row per seat: its first player, and who has it now.
  const swaps = t.replacements ?? [];
  const seat = swaps.find((r) => r.matchId === id && r.playerIn === outId);
  if (!seat) swaps.push({ matchId: id, playerOut: outId, playerIn: inId });
  else if (seat.playerOut === inId) swaps.splice(swaps.indexOf(seat), 1);
  else seat.playerIn = inId;
  t.replacements = swaps;
  scheduleMatches(t);
}

// --- leaving a tournament (0037) ---------------------------------------------
// Mirrors 0037: you withdraw (whoever you'd play next goes through without
// playing), or ask a player already out to take your seat, who accepts or
// declines. Nobody answers your asks here; Ben asks you in the Coffee Break Cup.

const stillIn = (t: TStore, playerId: string) =>
  t.nodes.some((n) => n.status !== 'completed' && (n.playerA === playerId || n.playerB === playerId));

// Every match ready to be played with a player who withdrew goes to the other
// as a walkover (nobody's when both did: the third-place match).
function settle(t: TStore): void {
  const out = new Set(t.withdrawals ?? []);
  for (;;) {
    const n = t.nodes
      .filter((x) => x.status === 'ready' && x.playerA && x.playerB && !x.pending && (out.has(x.playerA) || out.has(x.playerB)))
      .sort((a, b) => a.round - b.round || a.slot - b.slot)[0];
    if (!n) return;
    const aOut = out.has(n.playerA!);
    const bOut = out.has(n.playerB!);
    n.walkover = true;
    advance(t, n, aOut && bOut ? null : aOut ? n.playerB : n.playerA);
  }
}

export function demoForfeitTournament(id: string): void {
  const t = find(id);
  if (t.summary.status !== 'active') throw new Error('You can only withdraw while the tournament is being played');
  if (!t.participants.some((p) => p.playerId === DEMO_ME)) throw new Error("You're not playing in this tournament");
  if ((t.withdrawals ?? []).includes(DEMO_ME)) throw new Error('You have already withdrawn from this tournament');
  const node = t.nodes
    .filter((n) => n.status !== 'completed' && (n.playerA === DEMO_ME || n.playerB === DEMO_ME))
    .sort((a, b) => a.round - b.round)[0];
  if (!node) throw new Error('You have no match left to play in this tournament');
  if (node.pending) throw new Error("Your match has a result waiting to be confirmed: once it's settled you can withdraw");
  t.withdrawals = [...(t.withdrawals ?? []), DEMO_ME];
  t.placeOffers = (t.placeOffers ?? []).filter((o) => o.fromPlayer !== DEMO_ME);
  settle(t);
  scheduleMatches(t);
}

export function demoOfferPlace(id: string, toId: string): void {
  const { t, node } = nodeOf(id);
  if (t.summary.status !== 'active') throw new Error('You can only give your place while the tournament is being played');
  if (node.status === 'completed') throw new Error('This match has been played');
  if (node.playerA !== DEMO_ME && node.playerB !== DEMO_ME) throw new Error('Only a player of this match can give their place');
  if ((t.withdrawals ?? []).includes(DEMO_ME)) throw new Error('You have withdrawn from this tournament');
  if (node.pending) throw new Error('This match has a result waiting to be confirmed');
  if (!toId || toId === DEMO_ME) throw new Error('Pick who takes your place');
  if (!t.participants.some((p) => p.playerId === toId)) throw new Error('Only a player from this tournament can take your place');
  if (stillIn(t, toId)) throw new Error(`${byId(toId)?.name ?? 'That player'} still has a match to play in this tournament`);
  const asked = (t.placeOffers ?? []).find((o) => o.matchId === id && o.fromPlayer === DEMO_ME);
  if (asked) throw new Error(`You have already asked ${byId(asked.toPlayer)?.name ?? 'someone'}: take that back first`);
  t.placeOffers = [...(t.placeOffers ?? []), { matchId: id, fromPlayer: DEMO_ME, toPlayer: toId }];
}

export function demoCancelPlaceOffer(id: string): void {
  const { t } = nodeOf(id);
  const before = (t.placeOffers ?? []).length;
  t.placeOffers = (t.placeOffers ?? []).filter((o) => !(o.matchId === id && o.fromPlayer === DEMO_ME));
  if (t.placeOffers.length === before) throw new Error('There is no ask to take back');
}

export function demoAnswerPlaceOffer(id: string, fromId: string, accept: boolean): void {
  const { t, node } = nodeOf(id);
  const ask = (t.placeOffers ?? []).find((o) => o.matchId === id && o.fromPlayer === fromId && o.toPlayer === DEMO_ME);
  if (!ask) throw new Error('This ask is no longer open');
  if (!accept) {
    t.placeOffers = (t.placeOffers ?? []).filter((o) => o !== ask);
    return;
  }
  if (t.summary.status !== 'active') throw new Error("This tournament isn't being played any more");
  if (node.status === 'completed') throw new Error('That match has been decided');
  if (node.playerA !== fromId && node.playerB !== fromId) {
    throw new Error(`${byId(fromId)?.name ?? 'That player'} isn't in that match any more`);
  }
  if (node.pending) throw new Error('That match has a result waiting to be confirmed');
  if (stillIn(t, DEMO_ME)) throw new Error('You have a match to play in this tournament yourself');
  giveSeat(t, node, fromId, DEMO_ME, false);
}

// --- helpers -----------------------------------------------------------------

// Standard bracket seeding (same as the server's bracket.ts): for 8,
// [1, 8, 4, 5, 2, 7, 3, 6], so seeds 1 and 2 can only meet in the final.
function seedOrder(size: number): number[] {
  let order = [1, 2];
  while (order.length < size) {
    const sum = order.length * 2 + 1;
    order = order.flatMap((s) => [s, sum - s]);
  }
  return order;
}

// A single-elimination bracket from players in seed order; byes go to the top
// seeds and move them straight on. The last round also has the third-place
// match (slot 1), when both semifinals are real matches (as bracket.ts).
function buildBracket(ids: string[]): { nodes: TournamentNode[]; size: number } {
  let size = 2;
  while (size < ids.length) size *= 2;
  const rounds = Math.log2(size);
  const stamp = `${Date.now()}-${++bracketCount}`; // unique even for brackets built in the same millisecond
  const nodes: TournamentNode[] = [];
  const third = rounds >= 3 || (rounds === 2 && ids.length === size);
  for (let r = 1; r <= rounds; r++) {
    for (let s = 0; s < size / 2 ** r + (r === rounds && third ? 1 : 0); s++) {
      nodes.push({
        id: `n-${stamp}-${r}-${s}`,
        round: r,
        slot: s,
        playerA: null,
        playerB: null,
        winnerId: null,
        status: 'pending',
        scheduledAt: null,
        plannedOn: null,
        proposedAt: null,
        proposedBy: null,
        walkover: false,
        timeSource: null,
        games: [],
        pending: null,
      });
    }
  }
  const at = (r: number, s: number) => nodes.find((n) => n.round === r && n.slot === s)!;
  const order = seedOrder(size);
  const player = (seed: number) => (seed <= ids.length ? ids[seed - 1] : null);
  for (let s = 0; s < size / 2; s++) {
    const node = at(1, s);
    node.playerA = player(order[s * 2]);
    node.playerB = player(order[s * 2 + 1]);
    if (node.playerA && node.playerB) node.status = 'ready';
  }
  for (let s = 0; s < size / 2; s++) {
    const node = at(1, s);
    if (!!node.playerA !== !!node.playerB) {
      const w = (node.playerA ?? node.playerB)!;
      node.winnerId = w;
      node.status = 'completed';
      if (rounds >= 2) {
        const parent = at(2, Math.floor(s / 2));
        if (s % 2 === 0) parent.playerA = w;
        else parent.playerB = w;
        if (parent.playerA && parent.playerB) parent.status = 'ready';
      }
    }
  }
  return { nodes, size };
}

// A finished tournament: Ana beat Dana 2–0 and Ben beat Cris 2–1, then Cris
// beat Dana 2–1 for third place and Ana won the final against Ben 2–1 (her
// champion title and laurel come from it).
function finishedTournament(): TStore {
  const ids = ['p2', 'p3', 'p4', 'p5'];
  const { nodes, size } = buildBracket(ids);
  const firstRound: GameScore[][] = [
    [{ a: 11, b: 6 }, { a: 11, b: 8 }], // Ana v Dana
    [{ a: 11, b: 9 }, { a: 8, b: 11 }, { a: 11, b: 7 }], // Ben v Cris
  ];
  for (const n of nodes.filter((x) => x.round === 1)) {
    n.winnerId = n.playerA;
    n.status = 'completed';
    n.games = firstRound[n.slot];
  }
  const final = nodes.find((n) => n.round === 2 && n.slot === 0)!;
  final.playerA = 'p2';
  final.playerB = 'p3';
  final.winnerId = 'p2';
  final.status = 'completed';
  final.games = [{ a: 11, b: 9 }, { a: 9, b: 11 }, { a: 12, b: 10 }];
  // Third place: the first semifinal's loser on side A, the second's on B.
  Object.assign(nodes.find((n) => isThird(n, 2))!, {
    playerA: 'p5',
    playerB: 'p4',
    winnerId: 'p4',
    status: 'completed',
    games: [{ a: 11, b: 8 }, { a: 6, b: 11 }, { a: 9, b: 11 }],
  });
  return {
    summary: {
      id: 'demo-t0',
      name: 'Autumn Open',
      status: 'completed',
      size,
      bestOf: 3,
      tier: 1,
      createdAt: new Date(Date.now() - 30 * 864e5).toISOString(),
      kickoffAt: null,
      endedAt: new Date(Date.now() - 25 * 864e5).toISOString(),
      createdBy: DEMO_ME,
    },
    registrations: [],
    participants: ids.map((playerId, i) => ({
      playerId,
      seed: i + 1,
      pot: null,
      name: byId(playerId)?.name ?? '—',
      avatarUrl: null,
      rating: byId(playerId)?.rating ?? null,
      registeredAt: null,
    })),
    nodes,
    rounds: [], // from before rounds had dates
  };
}

// In progress, 8 players. Quarterfinals yesterday: you beat Cris 2–1, Ana beat
// Gabi 2–0, Dana went through on a walkover, and Ben v Fei wasn't played (overdue:
// the organizer decides). Semifinals today and tomorrow: yours against Ana is
// tomorrow at 11:00, and Ana asks to move it to 16:00.
function sampleTournament(): TStore {
  // In seed order (Pot 1 first): seeds 1 v 8, 4 v 5, 2 v 7, 3 v 6 meet first.
  const ids = ['p2', 'p3', 'p5', 'p4', DEMO_ME, 'p6', 'p7', 'p8'];
  const { nodes, size } = buildBracket(ids);
  const today = clubDay(Date.now());
  const [yesterday, tomorrow] = [addDays(today, -1), addDays(today, 1)];
  const at = (day: string, hhmm: string) => clubMoment(day, hhmm).toISOString();
  const node = (round: number, slot: number) => nodes.find((n) => n.round === round && n.slot === slot)!;
  const played = (round: number, slot: number, winner: string, extra: Partial<TournamentNode> = {}) => {
    const n = node(round, slot);
    Object.assign(n, { winnerId: winner, status: 'completed', ...extra });
    const parent = node(round + 1, Math.floor(slot / 2));
    if (slot % 2 === 0) parent.playerA = winner;
    else parent.playerB = winner;
    if (parent.playerA && parent.playerB) parent.status = 'ready';
  };
  played(1, 0, 'p2', {
    scheduledAt: at(yesterday, '11:00'),
    plannedOn: yesterday,
    games: [{ a: 11, b: 7 }, { a: 11, b: 5 }],
  }); // Ana v Gabi
  played(1, 1, DEMO_ME, {
    scheduledAt: at(yesterday, '11:30'),
    plannedOn: yesterday,
    games: [{ a: 11, b: 8 }, { a: 9, b: 11 }, { a: 7, b: 11 }],
  }); // Cris v you
  // Ben v Fei: both asked for the same time (0035: agreed), not played.
  Object.assign(node(1, 2), { scheduledAt: at(yesterday, '16:00'), plannedOn: yesterday, timeSource: 'agreed' });
  played(1, 3, 'p5', { walkover: true }); // Dana v Emil
  // Ana v you: both as soon as possible; Ana asks to move it.
  Object.assign(node(2, 0), {
    scheduledAt: at(tomorrow, '11:00'),
    plannedOn: tomorrow,
    proposedAt: at(tomorrow, '16:00'),
    proposedBy: 'p2',
    timeSource: 'asap',
  });
  const pots = [1, 1, 2, 2, 3, 3, 4, 4];
  return {
    summary: {
      id: 'demo-t1',
      name: 'Friday Night Cup',
      status: 'active',
      size,
      bestOf: 3,
      tier: 1,
      createdAt: new Date(Date.now() - 4 * 864e5).toISOString(),
      kickoffAt: new Date(Date.now() - 2 * 864e5).toISOString(),
      endedAt: null,
      createdBy: DEMO_ME,
    },
    registrations: [],
    participants: ids.map((playerId, i) => ({
      playerId,
      seed: i + 1,
      pot: pots[i],
      name: byId(playerId)?.name ?? '—',
      avatarUrl: null,
      rating: byId(playerId)?.rating ?? null,
      registeredAt: null,
    })),
    nodes,
    rounds: [
      { round: 1, startsOn: yesterday, endsOn: yesterday, fixed: false },
      { round: 2, startsOn: today, endsOn: tomorrow, fixed: false },
      { round: 3, startsOn: nextWeekday(tomorrow), endsOn: nextWeekday(tomorrow), fixed: false },
    ],
    // What players chose (0034, kept once used: 0035): Ben and Fei the same
    // time; Dana another day for her semifinal.
    paces: [
      { playerId: 'p3', round: 1, at: at(yesterday, '16:00'), used: true },
      { playerId: 'p7', round: 1, at: at(yesterday, '16:00'), used: true },
      { playerId: 'p5', round: 2, at: at(nextWeekday(tomorrow), '14:00') },
    ],
  };
}

// In progress, 4 players, with results waiting to be confirmed (0028): Emil
// recorded your semifinal (he won 2–1), yours to confirm or decline; Fei
// recorded hers against Gabi (2–0), for Gabi to confirm.
function lunchLeague(): TStore {
  const ids = [DEMO_ME, 'p7', 'p8', 'p6']; // seeds 1-4: you v Emil, Fei v Gabi
  const { nodes, size } = buildBracket(ids);
  const today = clubDay(Date.now());
  const at = (hhmm: string) => clubMoment(today, hhmm).toISOString();
  const node = (round: number, slot: number) => nodes.find((n) => n.round === round && n.slot === slot)!;
  Object.assign(node(1, 0), {
    scheduledAt: at('12:00'),
    plannedOn: today,
    pending: { matchId: 'demo-result-1', by: 'p6', games: [{ a: 9, b: 11 }, { a: 11, b: 8 }, { a: 7, b: 11 }] },
  });
  Object.assign(node(1, 1), {
    scheduledAt: at('12:20'),
    plannedOn: today,
    pending: { matchId: 'demo-result-2', by: 'p7', games: [{ a: 11, b: 6 }, { a: 11, b: 9 }] },
  });
  return {
    summary: {
      id: 'demo-t3',
      name: 'Lunch League',
      status: 'active',
      size,
      bestOf: 3,
      tier: 1,
      createdAt: new Date(Date.now() - 3 * 864e5).toISOString(),
      kickoffAt: new Date(Date.now() - 864e5).toISOString(),
      endedAt: null,
      createdBy: 'p2',
    },
    registrations: [],
    participants: ids.map((playerId, i) => ({
      playerId,
      seed: i + 1,
      pot: i < 2 ? 1 : 2,
      name: byId(playerId)?.name ?? '—',
      avatarUrl: null,
      rating: byId(playerId)?.rating ?? null,
      registeredAt: null,
    })),
    nodes,
    rounds: [
      { round: 1, startsOn: today, endsOn: today, fixed: false },
      { round: 2, startsOn: nextWeekday(today), endsOn: nextWeekday(today), fixed: false },
    ],
  };
}

// In progress, 4 players: Ben beat you in your semifinal and Dana beat you for
// third place, so you're out. Ben can't play the final against Ana tomorrow
// and asks you to take his place (0037): yours to accept or decline.
function coffeeBreakCup(): TStore {
  const ids = ['p3', 'p2', 'p5', DEMO_ME]; // seeds 1-4: Ben v you, Ana v Dana
  const { nodes, size } = buildBracket(ids);
  const today = clubDay(Date.now());
  const [yesterday, tomorrow] = [addDays(today, -1), nextWeekday(today)];
  const at = (day: string, hhmm: string) => clubMoment(day, hhmm).toISOString();
  const node = (round: number, slot: number) => nodes.find((n) => n.round === round && n.slot === slot)!;
  Object.assign(node(1, 0), {
    winnerId: 'p3',
    status: 'completed',
    scheduledAt: at(yesterday, '12:00'),
    plannedOn: yesterday,
    games: [{ a: 11, b: 8 }, { a: 9, b: 11 }, { a: 11, b: 6 }],
  }); // Ben v you
  Object.assign(node(1, 1), {
    winnerId: 'p2',
    status: 'completed',
    scheduledAt: at(yesterday, '12:30'),
    plannedOn: yesterday,
    games: [{ a: 11, b: 5 }, { a: 11, b: 7 }],
  }); // Ana v Dana
  Object.assign(node(2, 1), {
    playerA: DEMO_ME,
    playerB: 'p5',
    winnerId: 'p5',
    status: 'completed',
    scheduledAt: at(yesterday, '15:00'),
    plannedOn: yesterday,
    games: [{ a: 11, b: 9 }, { a: 7, b: 11 }, { a: 8, b: 11 }],
  }); // third place: Dana beat you
  const final = Object.assign(node(2, 0), {
    playerA: 'p3',
    playerB: 'p2',
    status: 'ready',
    scheduledAt: at(tomorrow, '12:00'),
    plannedOn: tomorrow,
    timeSource: 'asap',
  });
  return {
    summary: {
      id: 'demo-t4',
      name: 'Coffee Break Cup',
      status: 'active',
      size,
      bestOf: 3,
      tier: 1,
      createdAt: new Date(Date.now() - 2 * 864e5).toISOString(),
      kickoffAt: new Date(Date.now() - 1.5 * 864e5).toISOString(),
      endedAt: null,
      createdBy: 'p2',
    },
    registrations: [],
    participants: ids.map((playerId, i) => ({
      playerId,
      seed: i + 1,
      pot: i < 2 ? 1 : 2,
      name: byId(playerId)?.name ?? '—',
      avatarUrl: null,
      rating: byId(playerId)?.rating ?? null,
      registeredAt: null,
    })),
    nodes,
    rounds: [],
    paces: [],
    placeOffers: [{ matchId: final.id, fromPlayer: 'p3', toPlayer: DEMO_ME }],
  };
}

// Open for registration, kickoff in two days at 18:00: seven players in, so
// two pots, until an eighth (you) makes it four. Each asked for a time for
// their first match on the first day of play (0034): after the draw, your
// opponent's is asked of you, unless you asked for a later one.
function openTournament(): TStore {
  const kickoff = new Date(Date.now() + 2 * 864e5);
  kickoff.setHours(18, 0, 0, 0);
  const others = ['p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const firstDay = nextWeekday(clubDay(kickoff));
  const wishes = ['12:00', '12:40', '13:20', '14:00', '14:40', '15:20', '16:00'];
  return {
    summary: {
      id: 'demo-t2',
      name: 'Winter Cup',
      status: 'registration',
      size: null,
      bestOf: 3,
      tier: 1,
      createdAt: new Date(Date.now() - 864e5).toISOString(),
      kickoffAt: kickoff.toISOString(),
      endedAt: null,
      createdBy: DEMO_ME,
    },
    registrations: others.map((playerId, i) => ({ playerId, at: Date.now() - (others.length - i) * 36e5 })),
    participants: [],
    nodes: [],
    rounds: [],
    paces: others.map((playerId, i) => ({ playerId, round: 0, at: clubMoment(firstDay, wishes[i]).toISOString() })),
  };
}
