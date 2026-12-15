import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { STREAK_MIN, UPSET_DELTA_THRESHOLD } from '@/lib/commentary';
import { useBadges } from '@/context/BadgesContext';
import { fetchCatalog, type Achievement } from '@/lib/achievements';
import { challengesTwoWayLive } from '@/lib/challenges';
import { MIN_MATCHES_FOR_LEADERBOARD } from '@/lib/constants';
import { LEGEND_EMOJI, TIER_EMOJI, TIER_NAMES, type Tier } from '@/lib/tiers';
import { radius, spacing, useTheme, type Colors } from '@/theme';

// Every rating rule in plain language, in one place (opened from the ⓘ icons
// and links on Home, Leaderboard, Profile and player profiles). Numbers come
// from the app's constants where it has them; the same-opponent damping and
// the season-points table mirror supabase/functions/_shared/glicko2.ts
// (repeatFactor) and points.ts, so update this page when those change.

const N = MIN_MATCHES_FOR_LEADERBOARD;

const SEASON_POINTS: [string, number][] = [
  ['Champion', 100],
  ['Runner-up', 60],
  ['Third place', 45],
  ['Fourth place', 36],
  ['Quarterfinalist', 18],
  ['Round of 16', 9],
  ['Round of 32', 4],
];

// How far under a tier's line a player can fall before dropping (0014).
const DROP_MARGIN = 25;

export function HowRatingsWorkScreen() {
  const styles = useStyles();
  const { lines } = useBadges();
  const [catalog, setCatalog] = useState<Achievement[]>([]);
  // Two-way challenges (0033) are live: until then, 0031's rules.
  const [twoWay, setTwoWay] = useState(true);
  useEffect(() => {
    fetchCatalog()
      .then(setCatalog)
      .catch(() => {});
    challengesTwoWayLive()
      .then(setTwoWay)
      .catch(() => {});
  }, []);
  const lineOf = (tier: Tier) => Math.round(lines.find((l) => l.tier === tier)?.minRating ?? 0);
  const tierRows: [string, string][] = [
    [`${TIER_EMOJI.bronze} Bronze`, `under ${lineOf('silver')}`],
    ...(['silver', 'gold', 'platinum', 'diamond'] as Tier[]).map(
      (t): [string, string] => [`${TIER_EMOJI[t]} ${TIER_NAMES[t]}`, `from ${lineOf(t)}`],
    ),
  ];

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.intro}>
          The short version: win confirmed matches, especially against stronger players. The
          details are below.
        </Text>

        <Section title="Skill rating">
          <P>
            Everyone starts at <B>1500</B>. After every confirmed match, your rating moves by how
            surprising the result was:
          </P>
          <Bullet>Beat someone rated well above you: a big gain.</Bullet>
          <Bullet>Beat someone rated well below you: it barely moves, since you were expected to win.</Bullet>
          <Bullet>Lose to someone rated well below you: a big drop.</Bullet>
          <P>
            So playing easy opponents over and over can't pump up a rating. Only who won the match
            counts, not the game scores.
          </P>
        </Section>

        <Section title="± (how sure the rating is)">
          <P>
            The <B>±</B> next to a rating is its uncertainty: <B>smaller means more reliable</B>.
            For example, 1600 ± 80 means the real level is very likely between about 1440 and 1760.
          </P>
          <Bullet>
            Everyone starts at ± 350, and every confirmed match shrinks it: roughly ± 200 after 3
            matches, ± 130 after 10 and ± 90 after 20.
          </Bullet>
          <Bullet>
            While it's big, each result moves your rating a lot, so new players climb or drop fast.
            Once it's small, results only nudge it.
          </Bullet>
          <Bullet>
            After a long break it grows a little, because the system is less sure you're still at
            that level. That shows up at your next match, which moves your rating a bit more.
          </Bullet>
        </Section>

        <Section title="The leaderboard">
          <P>
            Everyone is on the leaderboard, but you get a rank after <B>{N} confirmed matches</B>.
            Until then you're listed after the ranked players, under "Not ranked yet". Your first{' '}
            {N} matches move your rating the most.
          </P>
          <P>
            Players are ranked by rating alone; the ± says how far to trust each number. A newcomer
            at 1750 ± 200 can rank above a regular at 1700 ± 70, but their rating is far less
            certain.
          </P>
        </Section>

        <Section title="Tiers">
          <P>
            Every ranked player has a tier from their rating, shown as a ring around their photo:
          </P>
          <View style={styles.table}>
            {tierRows.map(([label, from], i) => (
              <View key={label} style={[styles.tableRow, i > 0 && styles.tableDivider]}>
                <Text style={styles.tableCell}>{label}</Text>
                <Text style={[styles.tableCell, styles.tablePoints]}>{from}</Text>
              </View>
            ))}
          </View>
          <Bullet>You move up as soon as your rating reaches the next line.</Bullet>
          <Bullet>
            You only drop once you're {DROP_MARGIN} points under your tier's line, so one bad match
            near a line doesn't flip you.
          </Bullet>
          <Bullet>
            {LEGEND_EMOJI} <B>Legend</B> is #1 on the leaderboard, with its own ring.
          </Bullet>
          <Bullet>After 30 days without a match the ring turns grey until you play again.</Bullet>
        </Section>

        <Section title="Recording matches">
          <P>
            Record a match from Home. It only counts once <B>your opponent confirms it</B>: they
            see it under "Awaiting your confirmation". If they decline, it never counts. Matches
            you're waiting on show under "Awaiting opponent's confirmation".
          </P>
          <P>
            On the leaderboard, <B>⏳ unanswered matches</B> under a name are how many matches are
            waiting for that player to confirm or decline. A doubles match counts for both
            opponents until one of them answers.
          </P>
          <P>
            Turn on <B>Notifications</B> in Profile → Settings to be told when someone records a
            match against you, and when yours is confirmed or declined.
          </P>
        </Section>

        <Section title="Playing the same person a lot">
          <P>Within 24 hours, matches against the same opponent move ratings less:</P>
          <Bullet>1st and 2nd match: full effect</Bullet>
          <Bullet>3rd: half</Bullet>
          <Bullet>4th: a quarter</Bullet>
          <Bullet>5th and later: no rating change</Bullet>
          <P>They still count as matches played and in your win–loss record.</P>
        </Section>

        <Section title="Weekly challenges">
          {twoWay ? (
            <>
              <P>
                Switch them on from Home or Settings and you get <B>up to 3 opponents a week</B>,
                Monday to Sunday, from the <B>other players who joined</B> that week, so they're
                around to play. Every challenge is two-way: it's both players' challenge. Opponents
                are the ones closest to your rating, counting a player you've played a lot lately,
                or last week's opponent, as further away. You need {N} matches to get opponents.
              </P>
              <P>
                Few players joined? You get fewer opponents for now (with 3 players, 2 each), and
                more as others join. An opponent you haven't played yet can change when players
                join or leave, but <B>only when it suits you both better</B>: if your opponent would
                get someone better and so would you. Otherwise you keep each other. Played
                challenges, and ones whose match is waiting to be confirmed, never change.
              </P>
            </>
          ) : (
            <P>
              Switch them on from Home or Settings and you get <B>3 opponents every week</B>, Monday
              to Sunday, picked so you play people you rarely meet: the ones you've played least in
              the last 3 months, not last week's, within about 300 rating points, and only active
              players (at least {N} matches, and one in the last 30 days). Other challenge players
              come first.
            </P>
          )}
          <P>
            You and your opponent pick <B>best of 3 or best of 5</B>. Record it from Home as usual:
            choose them, then "Best of 3" or "Best of 5". Each challenge is one match: once it's
            played, more matches against them that week count as usual.
          </P>
          <P>Win your challenge and the rating you gain gets a boost:</P>
          <Bullet>1st challenge win of the week: +25%</Bullet>
          <Bullet>2nd: +50%</Bullet>
          <Bullet>3rd: double</Bullet>
          <P>
            A loss counts as usual, and a challenge you don't get to costs nothing. Join by
            Wednesday to start the same week; after that you start next Monday.{' '}
            {twoWay
              ? "Switching off mid-week calls off the challenges you haven't played, and your opponents get new ones."
              : "Switched off, this week's challenges still count if you play them."}
          </P>
        </Section>

        <Section title="2v2 doubles">
          <P>
            In doubles, every pair of players is a <B>team</B> with its own rating, separate from
            singles. Ana & Ben and Ana & Cris are different teams. A team is created automatically
            the first time the pair records a match.
          </P>
          <Bullet>
            A team rating works like a singles one: it starts at 1500 ± 350 and moves by how
            surprising each result was.
          </Bullet>
          <Bullet>Either of the two opponents confirms the match; if one declines, it never counts.</Bullet>
          <Bullet>
            A team appears on the team leaderboard after {N} confirmed matches together. It's under
            Doubles on the Leaderboard tab, and in the Doubles tab.
          </Bullet>
          <Bullet>The same two teams playing again within 24 hours count less, as in singles.</Bullet>
          <Bullet>
            Doubles matches don't change your singles rating and don't earn season points, which come
            only from tournaments.
          </Bullet>
        </Section>

        <Section title="Titles and trophies">
          <P>
            Achievements are worked out from your matches (old ones count too). Each one you earn is
            a title: pick one in Profile to show under your name. Times of day are Romanian time,
            and the lunch, night and one-day titles count singles and doubles.
          </P>
          {catalog.map((a) => (
            <Bullet key={a.code}>
              {a.emoji} <B>{a.name}</B>: {a.description.charAt(0).toLowerCase() + a.description.slice(1)}.
            </Bullet>
          ))}
          <P>
            🏆 Tournament champions get a gold laurel around their photo and a title for each
            tournament they win. 👑 Whoever leads the season points wears a crown while they hold
            the lead. Every podium goes on the Trophies tab of your profile: the tournament's trophy
            for a win, a silver medal for a lost final, bronze for third place.
          </P>
        </Section>

        <Section title="Tournaments and season points">
          <P>
            Only admins create tournaments. Until kickoff, anyone can register or withdraw, and sees
            which pot their rating puts them in (1500 if they haven't played a match yet): 4 pots
            from 8 players, otherwise 2. At kickoff the pots freeze and the draw is made: in round 1,
            Pot 1 plays Pot 4 and Pot 2 plays Pot 3, and the top seeds get any byes.
          </P>
          <P>
            The two semifinal losers play each other in a <B>third-place match</B>: the winner takes
            third place and the bronze medal, the loser finishes fourth. It gets its time on the
            table ahead of the final, and the tournament ends once both are played.
          </P>
          <P>
            Matches are lined up back to back on the one table, from 11:00 to 18:00 (Bucharest time)
            on weekdays: 20 minutes each at best of 3 (15 at best of 1, 25 at best of 5, 30 at best
            of 7). <B>You choose when you play</B> each match: when you register (for your first
            match), and when you record or confirm a result that takes you on (the winner, and a
            semifinal's loser for third place). As soon as possible, or a day and time up to a week
            ahead; don't choose and it's as soon as possible.
          </P>
          <P>
            If you both want to play as soon as possible, the match gets the <B>first free time</B> on
            the table: from the weekday after the draw, then the same day if there's room, so winners
            can play on straight away. If one of you picks a day, nobody is made to play sooner than
            they want: that time is asked of the other, who accepts it or suggests another, until one
            of you accepts. The time is flexible: if you're both ready earlier, go to the table and
            play if it's free. You can still ask to move a match, up to a week ahead; it moves once
            your opponent accepts. A match not played on its day is the organizer's to decide: a
            result, a new time or a walkover.
          </P>
          <P>
            Everyone can see what each player chose for their upcoming matches (as soon as possible,
            or another day) under Upcoming matches on the tournament page, and you see your
            opponent's on your match card. The organizer also sees whether the two of you agreed on
            your time.
          </P>
          <P>
            Tournament matches change your skill rating like any other match (a walkover doesn't).
            One player records the result and <B>the other confirms it</B>; only then does it count
            and the winner go on. If they decline, the match is still to be recorded. A result the
            organizer records counts straight away.
          </P>
          <P>
            If you can't go on (you're ill, say), tap <B>Can't play?</B> on your match. A player
            already out of the same tournament can <B>take your place</B>: you ask them, and nothing
            changes until they accept (the organizer can also make the swap). Every result so far and
            everyone's rating stay as they are, and the match keeps its time. You finish where you
            left, as if you'd lost that match; the player who came in goes as far as they get.
          </P>
          <P>
            Or <B>withdraw</B>: whoever you'd play next goes through without playing (a walkover,
            also in the third-place match if you leave in the semifinals). Your results so far and
            your rating stay; you finish where you left.
          </P>
          <P>
            <B>Season points</B> are a separate ranking (the Season points tab), earned only by how
            far you get in a tournament:
          </P>
          <View style={styles.table}>
            {SEASON_POINTS.map(([finish, points], i) => (
              <View key={finish} style={[styles.tableRow, i > 0 && styles.tableDivider]}>
                <Text style={styles.tableCell}>{finish}</Text>
                <Text style={[styles.tableCell, styles.tablePoints]}>{points}</Text>
              </View>
            ))}
          </View>
          <P>Your best 8 results from the last 52 weeks count; older ones drop off.</P>
        </Section>

        <Section title="Labels you'll see">
          <Bullet>
            <B>🔥 SHOCKER</B> (or 😱 on a loss): a match that moved the rating by{' '}
            {UPSET_DELTA_THRESHOLD} points or more, so an upset.
          </Bullet>
          <Bullet>
            <B>Streak banner</B>: {STREAK_MIN} or more wins (or losses) in a row.
          </Bullet>
        </Section>
      </ScrollView>
    </SafeAreaView>
  );
}

function useStyles() {
  const { colors } = useTheme();
  return useMemo(() => createStyles(colors), [colors]);
}

type Children = { children: React.ReactNode };

function P({ children }: Children) {
  return <Text style={useStyles().p}>{children}</Text>;
}

function B({ children }: Children) {
  return <Text style={useStyles().bold}>{children}</Text>;
}

function Bullet({ children }: Children) {
  const styles = useStyles();
  return (
    <View style={styles.bulletRow}>
      <Text style={styles.bulletDot}>•</Text>
      <Text style={[styles.p, styles.bulletText]}>{children}</Text>
    </View>
  );
}

function Section({ title, children }: Children & { title: string }) {
  const styles = useStyles();
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{title}</Text>
      {children}
    </View>
  );
}

function createStyles(colors: Colors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg, paddingBottom: spacing.xl },
    intro: { color: colors.text, fontSize: 15, lineHeight: 22, marginBottom: spacing.md },
    card: {
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      padding: spacing.md,
      marginBottom: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      gap: spacing.sm,
    },
    cardTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
    p: { color: colors.textMuted, fontSize: 14, lineHeight: 21 },
    bold: { color: colors.text, fontWeight: '700' },
    bulletRow: { flexDirection: 'row', gap: spacing.sm },
    bulletDot: { color: colors.textMuted, fontSize: 14, lineHeight: 21 },
    bulletText: { flex: 1 },
    table: {
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    tableRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs + 2,
    },
    tableDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
    tableCell: { color: colors.text, fontSize: 14 },
    tablePoints: { fontWeight: '700' },
  });
}
