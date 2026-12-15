import { boostLabel } from './challenges.ts';
import { clubTime, THIRD_PLACE_MATCH } from './rounds.ts';
import { TIER_EMOJI, TIER_NAMES, type Tier } from './tiers.ts';

// The text of every push notification, in one place. The match Edge Functions
// pick one of these and send it through notify.ts. Scores and rating changes
// are always from the recipient's side.

export type PushMessage = {
  title: string;
  body: string;
  url: string; // the app page a tap opens
  tag?: string; // a newer notification with the same tag replaces the older one
};

type Result = { youWon: boolean; yourGames: number; theirGames: number };
type RatingChange = { delta: number; rating: number };

const score = (r: Result) => `${r.yourGames}–${r.theirGames}`;
const wonOrLost = (r: Result) => (r.youWon ? 'won' : 'lost');
const signed = (n: number) => (n >= 0 ? `+${n}` : `${n}`);

// Games won by each side, from the stored per-game scores (score_a is side a's).
export function gamesWon(games: { score_a: number; score_b: number }[]) {
  return {
    a: games.filter((g) => g.score_a > g.score_b).length,
    b: games.filter((g) => g.score_b > g.score_a).length,
  };
}

// To the opponent of a singles match that was just recorded (a challenge
// match, migration 0031, says so, with its format).
export function singlesToConfirm(
  o: Result & { matchId: string; submitter: string; challenge?: { bestOf: number } | null },
): PushMessage {
  return {
    title: o.challenge ? `${o.submitter} recorded a challenge match` : `${o.submitter} recorded a match`,
    body: o.challenge
      ? `You ${wonOrLost(o)} ${score(o)} (best of ${o.challenge.bestOf}). Tap to confirm or decline.`
      : `You ${wonOrLost(o)} ${score(o)}. Tap to confirm or decline.`,
    url: '/',
    tag: `match-${o.matchId}`,
  };
}

// To the player who recorded a singles match, once the opponent confirms it,
// with a challenge win's boost when there was one.
export function singlesConfirmed(
  o: Result & RatingChange & { matchId: string; opponent: string; boost?: number | null },
): PushMessage {
  const boost = o.boost ? ` (⚡ challenge win ${boostLabel(o.boost)})` : '';
  return {
    title: `${o.opponent} confirmed your match`,
    body: `You ${wonOrLost(o)} ${score(o)} · rating ${signed(o.delta)}${boost}, now ${o.rating}.`,
    url: '/',
    tag: `match-${o.matchId}`,
  };
}

// "Ana", "Ana and Ben", "Ana, Ben and Cris".
function names(list: string[]): string {
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

// Monday (migration 0031): the week's challenges, to each player taking part.
export function challengesAnnounced(o: { opponents: string[] }): PushMessage {
  return {
    title: '⚡ Your challenges this week',
    body: `${names(o.opponents)}. Win them for bonus rating: +25%, then +50%, then double.`,
    url: '/',
    tag: 'challenges',
  };
}

// Thursday: the challenges still to play.
export function challengesReminder(o: { opponents: string[] }): PushMessage {
  const n = o.opponents.length;
  return {
    title: `⚡ ${n} challenge${n === 1 ? '' : 's'} left this week`,
    body: `${names(o.opponents)}. The week ends on Sunday.`,
    url: '/',
    tag: 'challenges',
  };
}

// When a player's challenges changed after they were told (migration 0033:
// players joined or left, and a pair changed), with who's still to play.
export function challengesChanged(o: { opponents: string[] }): PushMessage {
  return {
    title: '⚡ Your challenges changed',
    body: o.opponents.length
      ? `Still to play this week: ${names(o.opponents)}.`
      : 'Nobody left to play for now: you get new opponents when players join.',
    url: '/',
    tag: 'challenges',
  };
}

// To a player who's ready to play (migration 0032), pinged by another. A
// newer ping from the same player replaces an older one.
export function playPing(o: { from: string; fromId: string }): PushMessage {
  return {
    title: `🏓 ${o.from} wants to play`,
    body: `${o.from} is ready for a game now. Open the app to see who else is ready.`,
    url: '/',
    tag: `ping-${o.fromId}`,
  };
}

// To the player who recorded a singles match, if the opponent declines it.
export function singlesDeclined(o: Result & { matchId: string; opponent: string }): PushMessage {
  return {
    title: `${o.opponent} declined your match`,
    body: `Your ${score(o)} ${o.youWon ? 'win' : 'loss'} won't count.`,
    url: '/',
    tag: `match-${o.matchId}`,
  };
}

// To each opponent of a doubles match that was just recorded.
export function doublesToConfirm(
  o: Result & { matchId: string; submitter: string; submitterPartner: string; yourPartner: string },
): PushMessage {
  return {
    title: `${o.submitter} recorded a doubles match`,
    body: `You & ${o.yourPartner} ${wonOrLost(o)} ${score(o)} vs ${o.submitter} & ${o.submitterPartner}. Tap to confirm or decline.`,
    url: '/',
    tag: `doubles-${o.matchId}`,
  };
}

// To the other three players once one opponent confirms a doubles match:
// the team that recorded it, and the confirmer's partner.
export function doublesConfirmed(
  o: Result &
    RatingChange & {
      matchId: string;
      confirmer: string;
      yourPartner: string;
      opponents: [string, string];
      recordedByYourTeam: boolean;
    },
): PushMessage {
  return {
    title: o.recordedByYourTeam ? `${o.confirmer} confirmed your doubles match` : `${o.confirmer} confirmed a doubles match`,
    body: `You & ${o.yourPartner} ${wonOrLost(o)} ${score(o)} vs ${o.opponents[0]} & ${o.opponents[1]} · team rating ${signed(o.delta)}, now ${o.rating}.`,
    url: '/doubles',
    tag: `doubles-${o.matchId}`,
  };
}

// To the team that recorded a doubles match, if an opponent declines it.
export function doublesDeclined(
  o: Result & { matchId: string; decliner: string; opponents: [string, string] },
): PushMessage {
  return {
    title: `${o.decliner} declined your doubles match`,
    body: `Your ${score(o)} ${o.youWon ? 'win' : 'loss'} vs ${o.opponents[0]} & ${o.opponents[1]} won't count.`,
    url: '/doubles',
    tag: `doubles-${o.matchId}`,
  };
}

// --- Tournaments ---------------------------------------------------------------

const tournamentPage = (tournamentId: string) => `/tournaments/${tournamentId}`;

// To every player (anyone can register) when an admin opens a tournament.
export function tournamentOpened(o: { tournamentId: string; tournament: string }): PushMessage {
  return {
    title: `New tournament: ${o.tournament}`,
    body: 'Registration is open until kickoff. Tap to sign up.',
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// To the admins when someone registers for a tournament that's open. Tagged
// per player, so each sign-up alerts on its own (one with the same tag would
// replace the last without a sound).
export function tournamentRegistered(o: {
  tournamentId: string;
  tournament: string;
  player: string;
  playerId: string;
  count: number; // registered now, them included
}): PushMessage {
  return {
    title: `${o.tournament}: ${o.player} registered`,
    body: `${o.count} ${o.count === 1 ? 'player' : 'players'} registered so far.`,
    url: tournamentPage(o.tournamentId),
    tag: `registered-${o.tournamentId}-${o.playerId}`,
  };
}

// A match's time is when it's planned, not an appointment: two players who
// are both ready earlier just play, if the table's free.
const orEarlier = ", or earlier if you're both ready and the table's free";

// To each player once the draw is made: who they play first. `winnerOf` is
// set instead of `opponent` after a round-1 bye whose next opponent comes from
// a match still to play.
export function tournamentDrawn(o: {
  tournamentId: string;
  tournament: string;
  round: number;
  opponent: string | null;
  winnerOf: [string, string] | null;
  at?: string | null; // that match's time, once it has one
}): PushMessage {
  const next = o.opponent ? o.opponent : o.winnerOf ? `the winner of ${o.winnerOf[0]} v ${o.winnerOf[1]}` : null;
  const when = o.at ? ` on ${clubTime(o.at)}${orEarlier}` : '';
  let body: string;
  if (o.round === 1 && next) body = `Round 1: you play ${next}${when}. Good luck!`;
  else if (next) body = `You have a bye in round 1, then you play ${next}${when}.`;
  else body = 'Tap to see your place in the bracket.';
  return {
    title: `${o.tournament}: the draw is out`,
    body,
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// --- Match times (migration 0018). `match` reads like "semifinal" (rounds.ts).

// To both players when their match gets a time, or a new one.
export function matchScheduled(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  opponent: string;
  at: string;
  moved: boolean;
}): PushMessage {
  return {
    title: o.moved ? `${o.tournament}: your ${o.match} moved` : `${o.tournament}: your ${o.match}`,
    body: o.moved
      ? `You play ${o.opponent} on ${clubTime(o.at)} now.`
      : `You play ${o.opponent} on ${clubTime(o.at)}${orEarlier}. Can't make it? Propose another time.`,
    url: tournamentPage(o.tournamentId),
    tag: `match-time-${o.tournamentId}`,
  };
}

// To the other player when one proposes another time.
export function matchTimeProposed(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  proposer: string;
  at: string;
}): PushMessage {
  return {
    title: `${o.proposer} wants to move your ${o.match}`,
    body: `To ${clubTime(o.at)}. Open ${o.tournament} to accept or decline.`,
    url: tournamentPage(o.tournamentId),
    tag: `match-time-${o.tournamentId}`,
  };
}

// To the other player when a match with no time yet is asked for a time
// (migration 0034: one of the two chose a day, or suggested another time):
// they accept it or suggest another, but can't just turn it down.
export function matchTimeRequested(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  asker: string;
  at: string;
}): PushMessage {
  return {
    title: `${o.asker} would like to play your ${o.match}`,
    body: `On ${clubTime(o.at)}. Open ${o.tournament} to accept or suggest another time.`,
    url: tournamentPage(o.tournamentId),
    tag: `match-time-${o.tournamentId}`,
  };
}

// To the player who proposed, when the other keeps the time.
export function matchTimeDeclined(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  opponent: string;
  at: string;
}): PushMessage {
  return {
    title: `${o.opponent} kept your ${o.match} time`,
    body: `Still ${clubTime(o.at)}. You can propose another time in ${o.tournament}.`,
    url: tournamentPage(o.tournamentId),
    tag: `match-time-${o.tournamentId}`,
  };
}

// To the admins, the day after a match should have been played. With
// `recordedBy` one player recorded a result the other (`waitingFor`) hasn't
// confirmed: the organizer's own result settles it.
export function matchOverdue(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  playerA: string;
  playerB: string;
  at: string;
  recordedBy?: string | null;
  waitingFor?: string | null;
}): PushMessage {
  const unconfirmed = !!o.recordedBy && !!o.waitingFor;
  return {
    title: unconfirmed ? `${o.tournament}: a result isn't confirmed` : `${o.tournament}: a match wasn't played`,
    body: unconfirmed
      ? `${o.recordedBy} recorded ${o.playerA} v ${o.playerB} (${o.match}, due ${clubTime(o.at)}) and ${o.waitingFor} hasn't confirmed it. Record the result to settle it, or give a walkover.`
      : `${o.playerA} v ${o.playerB} (${o.match}) was due ${clubTime(o.at)}. Record the result or give a walkover.`,
    url: tournamentPage(o.tournamentId),
    tag: `overdue-${o.tournamentId}`,
  };
}

// --- Results (migration 0028): one player records it, the other confirms it.

type TournamentResult = Result & { tournamentId: string; tournament: string; match: string; matchId: string };

// To the other player when one records their match.
export function tournamentResultToConfirm(o: TournamentResult & { recorder: string }): PushMessage {
  return {
    title: `${o.recorder} recorded your ${o.match}`,
    body: `${o.tournament}: you ${wonOrLost(o)} ${score(o)}. It counts once you confirm it. Tap to confirm or decline.`,
    url: tournamentPage(o.tournamentId),
    tag: `result-${o.matchId}`,
  };
}

// To the player who recorded it, once the other confirms it.
export function tournamentResultConfirmed(o: TournamentResult & RatingChange & { opponent: string }): PushMessage {
  return {
    title: `${o.opponent} confirmed your ${o.match}`,
    body: `${o.tournament}: you ${wonOrLost(o)} ${score(o)} · rating ${signed(o.delta)}, now ${o.rating}.`,
    url: tournamentPage(o.tournamentId),
    tag: `result-${o.matchId}`,
  };
}

// To the player who recorded it, if the other declines it.
export function tournamentResultDeclined(o: TournamentResult & { opponent: string }): PushMessage {
  return {
    title: `${o.opponent} declined your ${o.match} result`,
    body: `Your ${score(o)} ${o.youWon ? 'win' : 'loss'} doesn't count. Agree on the score and record it again, or ask the organizer.`,
    url: tournamentPage(o.tournamentId),
    tag: `result-${o.matchId}`,
  };
}

// To both players when the organizer records their match (it counts straight away).
export function tournamentResultByOrganizer(o: TournamentResult & { opponent: string }): PushMessage {
  return {
    title: `${o.tournament}: your ${o.match} result`,
    body: `The organizer recorded it: you ${wonOrLost(o)} ${score(o)} against ${o.opponent}.`,
    url: tournamentPage(o.tournamentId),
    tag: `result-${o.matchId}`,
  };
}

// To both players when an admin gives a walkover.
export function walkoverGiven(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  youWon: boolean;
  opponent: string;
}): PushMessage {
  // Nothing to go through to after the final or the third-place match.
  const last = o.match === 'final' || o.match === THIRD_PLACE_MATCH;
  return o.youWon
    ? {
        title: last ? `${o.tournament}: walkover to you` : `${o.tournament}: you go through`,
        body: `The organizer gave you your ${o.match} against ${o.opponent} as a walkover.`,
        url: tournamentPage(o.tournamentId),
        tag: `tournament-${o.tournamentId}`,
      }
    : {
        title: `${o.tournament}: walkover to ${o.opponent}`,
        body: `The organizer gave ${o.opponent} your ${o.match} as a walkover.`,
        url: tournamentPage(o.tournamentId),
        tag: `tournament-${o.tournamentId}`,
      };
}

// When the organizer gives a player's seat in a match to someone already out
// of the tournament (migration 0036): to the player coming in, their
// opponent (once known) and the player going out. `at`: the time the match
// keeps (none: it gets one, told as usual); `asked`: a time the opponent had
// asked for, now for the new player to answer (`move`: to move the match).
export function playerReplaced(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  replaced: string;
  replacement: string;
  opponent: string | null;
  at: string | null;
  asked: { at: string; move: boolean } | null;
}): { replacement: PushMessage; opponent: PushMessage | null; replaced: PushMessage } {
  const page = { url: tournamentPage(o.tournamentId), tag: `tournament-${o.tournamentId}` };
  const against = o.opponent ? ` against ${o.opponent}` : '';
  let next: string;
  if (o.asked && o.opponent) {
    next = o.asked.move
      ? ` It's on ${clubTime(o.at ?? o.asked.at)}; ${o.opponent} asked to move it to ${clubTime(o.asked.at)}: open ${o.tournament} to accept or decline.`
      : ` ${o.opponent} would like to play on ${clubTime(o.asked.at)}: open ${o.tournament} to accept or suggest another time.`;
  } else if (o.at) {
    next = ` It's on ${clubTime(o.at)}. Can't make it? Propose another time.`;
  } else if (!o.opponent) {
    next = ' Your opponent is still to be decided.';
  } else {
    next = '';
  }
  return {
    replacement: {
      title: `${o.tournament}: you're back in`,
      body: `You take ${o.replaced}'s place in the ${o.match}${against}.${next}`,
      ...page,
    },
    opponent: o.opponent
      ? {
          title: `${o.tournament}: new opponent`,
          body: `${o.replaced} can't play your ${o.match}: ${o.replacement} takes their place${o.at ? `, still on ${clubTime(o.at)}` : ''}.`,
          ...page,
        }
      : null,
    replaced: {
      title: `${o.tournament}: ${o.replacement} takes your place`,
      body: `In the ${o.match}${against}. Your results so far stay.`,
      ...page,
    },
  };
}

// --- Leaving a tournament (migration 0037): a player gives their place to one
// already knocked out of it, who has to accept first, or withdraws.

// To the player asked to take someone's place. `opponent` null: not known
// yet; `at` null: no time yet.
export function placeOffered(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  from: string;
  opponent: string | null;
  at: string | null;
}): PushMessage {
  const against = o.opponent ? ` against ${o.opponent}` : '';
  const when = o.at ? ` on ${clubTime(o.at)}` : '';
  return {
    title: `${o.from} asks you to take their place`,
    body: `${o.from} can't play their ${o.match}${against}${when}. Open ${o.tournament} to accept or decline.`,
    url: tournamentPage(o.tournamentId),
    tag: `place-${o.tournamentId}`,
  };
}

// To the player asked, once the ask is off: taken back, or the player who
// asked withdrew or lost their seat some other way.
export function placeOfferOff(o: { tournamentId: string; tournament: string; match: string; from: string }): PushMessage {
  return {
    title: `${o.tournament}: ${o.from}'s ask is off`,
    body: `You don't need to take ${o.from}'s place in the ${o.match} any more.`,
    url: tournamentPage(o.tournamentId),
    tag: `place-${o.tournamentId}`,
  };
}

// To the player who asked, when the player asked declines, or `taken`: took
// another player's place first.
export function placeDeclined(o: { tournamentId: string; tournament: string; to: string; taken: boolean }): PushMessage {
  return {
    title: `${o.tournament}: ${o.to} can't take your place`,
    body: o.taken
      ? `${o.to} took another player's place. Ask someone else, or withdraw.`
      : `${o.to} declined. Ask someone else, or withdraw.`,
    url: tournamentPage(o.tournamentId),
    tag: `place-${o.tournamentId}`,
  };
}

// To the admins when a player takes another's place because they asked.
export function placeTaken(o: {
  tournamentId: string;
  tournament: string;
  match: string;
  from: string;
  to: string;
  opponent: string | null;
}): PushMessage {
  return {
    title: `${o.tournament}: ${o.to} takes ${o.from}'s place`,
    body: `In the ${o.match}${o.opponent ? ` against ${o.opponent}` : ''}: ${o.from} asked and ${o.to} accepted.`,
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// To the player who goes through because their opponent withdrew (when they
// did, or when this player came through to them).
export function withdrawalWalkover(o: { tournamentId: string; tournament: string; match: string; withdrawn: string }): PushMessage {
  // Nothing to go through to after the final or the third-place match.
  const last = o.match === 'final' || o.match === THIRD_PLACE_MATCH;
  return {
    title: last ? `${o.tournament}: walkover to you` : `${o.tournament}: you go through`,
    body: `${o.withdrawn} withdrew from the tournament: your ${o.match} is a walkover to you.`,
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// To the admins when a player withdraws: `opponent` goes through now (null:
// not known yet, whoever comes through will).
export function playerWithdrew(o: {
  tournamentId: string;
  tournament: string;
  player: string;
  match: string;
  opponent: string | null;
}): PushMessage {
  return {
    title: `${o.tournament}: ${o.player} withdrew`,
    body: o.opponent
      ? `${o.opponent} gets the ${o.match} as a walkover.`
      : `Whoever comes through to their ${o.match} gets it as a walkover.`,
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// To the registered players when an admin moves the kickoff.
export function tournamentRescheduled(o: { tournamentId: string; tournament: string }): PushMessage {
  return {
    title: `${o.tournament}: kickoff moved`,
    body: "You're still registered. Tap to see the new time.",
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// To the registered players when an admin cancels before the draw.
export function tournamentCancelled(o: { tournamentId: string; tournament: string }): PushMessage {
  return {
    title: `${o.tournament} is cancelled`,
    body: 'The organizer called it off before the draw.',
    url: tournamentPage(o.tournamentId),
    tag: `tournament-${o.tournamentId}`,
  };
}

// --- Tiers ---------------------------------------------------------------------

// To a player who just moved up a tier (or got their first one at 3 matches).
export function tierPromotion(o: {
  from: Tier;
  to: Tier;
  next: { tier: Tier; rating: number } | null;
}): PushMessage {
  const name = `${TIER_NAMES[o.to]} ${TIER_EMOJI[o.to]}`.trim();
  return {
    title: o.from === 'unranked' ? `You're placed in ${name}` : `Promoted to ${name}`,
    body: o.next
      ? `Next up: ${TIER_NAMES[o.next.tier]} at ${o.next.rating}.`
      : 'The top tier. Top the leaderboard to become Legend.',
    url: '/profile',
    tag: 'tier',
  };
}

// --- Titles --------------------------------------------------------------------

export type Unlock = { name: string; emoji: string; description: string; tournament?: string };

// To a player who just earned one or more titles (all from one result).
export function titlesUnlocked(unlocks: Unlock[]): PushMessage {
  const champion = unlocks.find((u) => u.tournament);
  const names = unlocks.map((u) => u.name).join(', ');
  if (champion) {
    return {
      title: `Champion of ${champion.tournament} 🏆`,
      body: unlocks.length > 1
        ? `New titles: ${names}. A gold laurel now goes around your avatar.`
        : 'A new title, and a gold laurel now goes around your avatar.',
      url: '/profile',
      tag: 'titles',
    };
  }
  if (unlocks.length === 1) {
    const [u] = unlocks;
    return {
      title: `New title: ${u.name} ${u.emoji}`,
      body: `${u.description}. Show it under your name from your profile.`,
      url: '/profile',
      tag: 'titles',
    };
  }
  return {
    title: `${unlocks.length} new titles`,
    body: `${names}. Show one under your name from your profile.`,
    url: '/profile',
    tag: 'titles',
  };
}
