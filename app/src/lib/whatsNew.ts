import { challengesTwoWayLive } from '@/lib/challenges';
import { readyToPlayLive } from '@/lib/ready';
import { tournamentLeaveLive, tournamentPaceLive } from '@/lib/tournaments';
import { clubDay } from '@/lib/schedule';

// "What's new": a short note about an update, shown once to each player on
// each device the next time they open the app (components/WhatsNewSheet.tsx).
// To announce an update, put a new entry first in UPDATES with a new id:
// everyone who hasn't seen it gets it once, until its `until` day, after which
// it's no longer news. One note a visit, the newest first: a player who missed
// two gets the other one on their next visit. A note with `live` waits until
// its feature answers (the app can go live before the server side does).

export type Update = {
  id: string; // new for each announcement: remembered once seen
  until: string; // the last club day it's shown ("2026-12-31")
  emoji: string;
  title: string;
  subtitle: string;
  points: { icon: string; text: string }[];
  // A button that closes it and takes the player to the feature (a card on Home).
  action?: { label: string; to: HomeSection };
  // Whether the feature is there yet; until it is, the note isn't shown.
  live?: () => Promise<boolean>;
  // Only for players who've seen this other note (a change to it).
  after?: string;
  // Seeing this note counts as seeing these too (it already says what they do).
  covers?: string[];
};

export type HomeSection = 'ready' | 'challenges';

export const UPDATES: Update[] = [
  {
    id: '2026-12-leave-tournament',
    until: '2027-01-31',
    emoji: '🤒',
    title: "New: can't play? You decide",
    subtitle: "Ill or away during a tournament? Tap Can't play? on your match.",
    points: [
      {
        icon: '🔁',
        text: 'Give your place to a player already out of the tournament. They play your match, and on from there if they win, once they accept.',
      },
      { icon: '🏳️', text: 'Or withdraw: whoever you’d play next goes through without playing.' },
      {
        icon: '✅',
        text: 'You confirm first, and results so far and everyone’s rating stay as they are.',
      },
    ],
    live: tournamentLeaveLive,
  },
  {
    id: '2026-12-tournament-pace',
    until: '2027-01-31',
    emoji: '⏱',
    title: 'New: you choose when you play',
    subtitle: 'In tournaments the players set the pace now: no more set days for each round.',
    points: [
      {
        icon: '🗓',
        text: 'When you join a tournament, and when you win a match, choose: as soon as possible, or a day and time (tomorrow, the day after, up to a week ahead).',
      },
      { icon: '⚡', text: 'Both as soon as possible? Your match gets the first free time on the table.' },
      {
        icon: '🤝',
        text: 'Picked a day? Your opponent accepts it or suggests another time. Nobody has to play sooner than they want.',
      },
      {
        icon: '🙋',
        text: 'Don’t choose and it’s as soon as possible. You can change it on the tournament page until your match has a time.',
      },
    ],
    live: tournamentPaceLive,
  },
  {
    id: '2026-12-challenges-two-way',
    until: '2027-01-15',
    emoji: '⚡',
    title: 'Challenges are now two-way',
    subtitle: 'Your opponents are always players who joined that week, so they’re around to play.',
    points: [
      {
        icon: '🤝',
        text: 'Every challenge is between two players who both joined, and it counts for both: whoever wins gets the bonus.',
      },
      { icon: '👥', text: 'Few players joined? Fewer opponents for now: more come as others join.' },
      {
        icon: '🔄',
        text: 'An opponent you haven’t played can change when players join, but only to someone who suits you both better.',
      },
      {
        icon: '🔘',
        text: 'Switching off mid-week calls off the challenges you haven’t played, and your opponents get new ones.',
      },
    ],
    action: { label: 'Show me', to: 'challenges' },
    live: challengesTwoWayLive,
    after: '2026-11-weekly-challenges',
  },
  {
    id: '2026-12-ready-to-play',
    until: '2027-01-15',
    emoji: '🏓',
    title: 'New: ready to play',
    subtitle: 'Let others know you can play today, and see who else can.',
    points: [
      {
        icon: '🟢',
        text: 'Switch on Ready to play on Home when you can play. It stays on for the day and switches off at midnight.',
      },
      { icon: '👀', text: 'See who’s ready on Home, and a 🟢 by their name on the leaderboard.' },
      {
        icon: '📣',
        text: 'Tap Ping to tell someone who’s ready that you want to play, or ping everyone ready at once. Only ready players can be pinged.',
      },
    ],
    action: { label: 'Show me', to: 'ready' },
    live: readyToPlayLive,
  },
  {
    id: '2026-11-weekly-challenges',
    until: '2026-12-31',
    emoji: '⚡',
    title: 'New: weekly challenges',
    subtitle: 'Play the others who joined that week, and win bonus rating for it.',
    points: [
      {
        icon: '🎯',
        text: 'Join for the week and get up to 3 opponents from the other players who joined, close to your rating. Best of 3 or best of 5, you two decide.',
      },
      { icon: '📈', text: 'Win them for bonus rating: +25%, then +50%, then double. A loss counts as usual.' },
      {
        icon: '🏠',
        text: 'Find them on Home, in the ⚡ Weekly challenges card. After you play, tap Record next to your opponent.',
      },
      {
        icon: '🔘',
        text: 'Switch them on or off on that card, or in Profile → Settings. Join by Wednesday to start the same week.',
      },
    ],
    action: { label: 'Show me', to: 'challenges' },
    live: challengesTwoWayLive,
    covers: ['2026-12-challenges-two-way'],
  },
];

// The ids seen on this device (the first version kept just one id).
const seenKey = (userId: string) => `pingpong.whatsNew.seen.${userId}`;

function readSeen(userId: string): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(seenKey(userId));
    if (!raw) return [];
    if (!raw.startsWith('[')) return [raw];
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function markUpdateSeen(userId: string, id: string): void {
  try {
    const seen = readSeen(userId);
    const more = [id, ...(UPDATES.find((u) => u.id === id)?.covers ?? [])].filter((x) => !seen.includes(x));
    if (more.length) globalThis.localStorage?.setItem(seenKey(userId), JSON.stringify([...seen, ...more]));
  } catch {
    // Private mode: it shows again next time, no harm.
  }
}

// The update to show this player now: the newest that's still news, that
// they haven't seen on this device, and whose feature is there.
export async function nextUpdate(userId: string, now: number = Date.now()): Promise<Update | null> {
  const today = clubDay(now);
  const seen = readSeen(userId);
  for (const u of UPDATES) {
    if (today > u.until || seen.includes(u.id) || (u.after && !seen.includes(u.after))) continue;
    if (u.live && !(await u.live().catch(() => false))) continue;
    return u;
  }
  return null;
}

// "Show me": Home scrolls to that card when it next shows (now, if it's on
// screen; else once it's opened).
let requested: HomeSection | null = null;
const sectionListeners = new Set<() => void>();
export function requestHomeSection(section: HomeSection): void {
  requested = section;
  sectionListeners.forEach((l) => l());
}
export function takeHomeSectionRequest(): HomeSection | null {
  const section = requested;
  requested = null;
  return section;
}
export function onHomeSectionRequest(listener: () => void): () => void {
  sectionListeners.add(listener);
  return () => {
    sectionListeners.delete(listener);
  };
}

// Shown in this visit: the install, notification, tier and title popups then
// wait for the next one.
let shownThisVisit = false;
export const whatsNewThisVisit = (): boolean => shownThisVisit;
export function markWhatsNewShown(): void {
  shownThisVisit = true;
}
