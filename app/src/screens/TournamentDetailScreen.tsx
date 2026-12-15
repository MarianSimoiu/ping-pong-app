import { useFocusEffect } from '@react-navigation/native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { BracketTree } from '@/components/BracketTree';
import { Countdown } from '@/components/Countdown';
import { DateTimeField } from '@/components/DateTimeField';
import { LeaveTournamentSheet, ManageMatchSheet, PaceSheet, ProposeTimeSheet } from '@/components/MatchSheets';
import { PlayerName } from '@/components/PlayerLink';
import { PotRules, PotsList, withYou } from '@/components/PotsList';
import {
  artTheme,
  burstColor,
  inscription,
  Medal,
  MedalBadge,
  rimInscription,
  Sunburst,
  Trophy,
  TrophyBadge,
} from '@/components/TournamentArt';
import { useAuth } from '@/context/AuthContext';
import { useBadges } from '@/context/BadgesContext';
import { pickChampionLine } from '@/lib/commentary';
import { defaultKickoff, fromLocalInputValue, toLocalInputValue, useNow } from '@/lib/countdown';
import { formatKickoff } from '@/lib/format';
import { groupByPot } from '@/lib/pots';
import { confirmMatch } from '@/lib/matches';
import { confirmAction, showAlert } from '@/lib/platformAlert';
import { fetchIsAdmin, fetchMyProfile } from '@/lib/players';
import {
  clubDay,
  firstPlayDay,
  formatDay,
  formatDayRange,
  formatMatchTime,
  isOverdue,
  matchTimeInText,
  paceDayLabel,
  paceDays,
  pickableDays,
  proposalDays,
  slotMinutes,
} from '@/lib/schedule';
import {
  answerMatchTime,
  answerTournamentPlaceOffer,
  approachOf,
  cancelTournament,
  cancelTournamentPlaceOffer,
  fetchTournamentDetail,
  finalOf,
  hasNextMatch,
  isPastKickoff,
  isThirdPlace,
  MIN_TOURNAMENT_PLAYERS,
  registerForTournament,
  requestKickoff,
  rescheduleTournament,
  roundDaysShown,
  scoreLine,
  seatCandidates,
  setTournamentPace,
  sideAWon,
  startTournamentNow,
  thirdPlaces,
  withdrawFromTournament,
  type Pace,
  type PendingResult,
  type TournamentDetail,
  type TournamentNode,
  type TournamentReplacement,
} from '@/lib/tournaments';
import type { TournamentsStackScreenProps } from '@/navigation/types';
import { radius, spacing, useTheme, type Colors } from '@/theme';

// As the server's notifications name them (_shared/rounds.ts): the last
// round's second match (`slot` 1) is the third-place match.
function roundLabel(round: number, totalRounds: number, slot = 0): string {
  if (isThirdPlace({ round, slot }, totalRounds)) return 'Third place';
  const fromEnd = totalRounds - round;
  if (fromEnd === 0) return 'Final';
  if (fromEnd === 1) return 'Semifinals';
  if (fromEnd === 2) return 'Quarterfinals';
  if (fromEnd === 3) return 'Round of 16';
  if (fromEnd === 4) return 'Round of 32';
  return `Round ${round}`;
}

// One match of a round, as in "your semifinal" (_shared/rounds.ts matchName).
function matchNoun(round: number, totalRounds: number, slot = 0): string {
  if (isThirdPlace({ round, slot }, totalRounds)) return 'third-place match';
  const fromEnd = totalRounds - round;
  if (fromEnd === 0) return 'final';
  if (fromEnd === 1) return 'semifinal';
  if (fromEnd === 2) return 'quarterfinal';
  return `round ${round} match`;
}

// Where the signed-in player stands in a drawn bracket. A semifinal lost
// leads to the third-place match (where there is one): 'third' is winning it.
// 'replaced': someone took their seat (0036). A match still to play comes
// first: a player out of it can be back in someone's seat.
type MyPath =
  | { kind: 'play'; node: TournamentNode; opponent: string }
  | { kind: 'wait'; node: TournamentNode; from: [string, string] | null }
  | { kind: 'out'; node: TournamentNode; by: string | null }
  | { kind: 'replaced'; node: TournamentNode; by: string }
  | { kind: 'third' }
  | { kind: 'won' };

function myPath(
  nodes: TournamentNode[],
  meId: string,
  totalRounds: number,
  replacements: TournamentReplacement[] = [],
): MyPath | null {
  const mine = nodes.filter((n) => n.playerA === meId || n.playerB === meId);
  const other = (n: TournamentNode) => (n.playerA === meId ? n.playerB : n.playerA);
  const third = mine.find((n) => isThirdPlace(n, totalRounds));
  const next = mine.filter((n) => n.status !== 'completed').sort((a, b) => a.round - b.round)[0];
  // The seat they last gave up, and the match they last lost.
  const swap = replacements
    .filter((r) => r.playerOut === meId)
    .map((r) => ({ r, node: nodes.find((n) => n.id === r.matchId) }))
    .filter((x): x is { r: TournamentReplacement; node: TournamentNode } => !!x.node)
    .sort((x, y) => y.node.round - x.node.round)[0];
  if (!next) {
    if (third?.status === 'completed') {
      return third.winnerId === meId ? { kind: 'third' } : { kind: 'out', node: third, by: other(third) };
    }
    const lost = mine
      .filter((n) => n.status === 'completed' && n.winnerId && n.winnerId !== meId)
      .sort((a, b) => b.round - a.round)[0];
    if (swap && (!lost || swap.node.round >= lost.round)) return { kind: 'replaced', node: swap.node, by: swap.r.playerIn };
    if (lost) return { kind: 'out', node: lost, by: other(lost) };
    return mine.length > 0 ? { kind: 'won' } : null;
  }
  const isA = next.playerA === meId;
  const opponent = isA ? next.playerB : next.playerA;
  if (opponent) return { kind: 'play', node: next, opponent };
  // Side A of a match is fed by slot 2s of the round before, side B by 2s + 1;
  // in the third-place match by the first and second semifinals' losers, so
  // the opponent comes from the other one.
  const feederSlot = next === third ? (isA ? 1 : 0) : next.slot * 2 + (isA ? 1 : 0);
  const feeder = nodes.find((n) => n.round === next.round - 1 && n.slot === feederSlot);
  return {
    kind: 'wait',
    node: next,
    from: feeder?.playerA && feeder.playerB ? [feeder.playerA, feeder.playerB] : null,
  };
}

type Me = { id: string; matchesPlayed: number };

const POTS_REFRESH_MS = 30_000;
// While it's being played: new times, proposals and results from others.
const BRACKET_REFRESH_MS = 60_000;
type Busy =
  | 'register'
  | 'withdraw'
  | 'start'
  | 'reschedule'
  | 'cancel'
  | 'accept'
  | 'decline'
  | 'takeBack'
  | 'confirmResult'
  | 'declineResult'
  | 'cancelPlace'
  | 'acceptPlace'
  | 'declinePlace'
  | null;
type Sheet = { kind: 'propose' | 'manage' | 'leave'; nodeId: string } | null;
// Choosing when to play (0034): joining, your first match, your next match,
// or confirming a result that takes you to another match.
type PaceAsk =
  | { kind: 'join' }
  | { kind: 'first' }
  | { kind: 'next'; round: number; match: string }
  | { kind: 'confirm'; matchId: string; round: number; won: boolean; score: string }
  | null;

export function TournamentDetailScreen({ route, navigation }: TournamentsStackScreenProps<'TournamentDetail'>) {
  const { colors, scheme } = useTheme();
  const styles = useMemo(() => createStyles(colors, scheme === 'dark'), [colors, scheme]);
  const { session } = useAuth();
  const { refresh: refreshBadges } = useBadges();
  const userId = session?.user.id ?? null;
  const { tournamentId } = route.params;
  const [detail, setDetail] = useState<TournamentDetail | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rescheduling, setRescheduling] = useState(false);
  const [newKickoff, setNewKickoff] = useState('');
  const [sheet, setSheet] = useState<Sheet>(null);
  const [paceAsk, setPaceAsk] = useState<PaceAsk>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const [d, profile, admin] = await Promise.all([
        fetchTournamentDetail(tournamentId),
        userId ? fetchMyProfile(userId).catch(() => null) : Promise.resolve(null),
        userId ? fetchIsAdmin(userId).catch(() => false) : Promise.resolve(false),
      ]);
      setDetail(d);
      setMe(profile ? { id: profile.id, matchesPlayed: profile.rating?.matches_played ?? 0 } : null);
      setIsAdmin(admin);
      // Opened from a notification, the route has no name yet.
      navigation.setOptions({ title: d.tournament.name });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tournament');
    } finally {
      setLoading(false);
    }
  }, [tournamentId, userId, navigation]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const isOpen = detail?.tournament.status === 'registration';
  const now = useNow(isOpen ? 1000 : null);

  // While registration is open the pots move as people join, withdraw or play
  // rated matches: keep the page current while it's on screen.
  useFocusEffect(
    useCallback(() => {
      if (!isOpen) return;
      const refresh = setInterval(load, POTS_REFRESH_MS);
      return () => clearInterval(refresh);
    }, [isOpen, load]),
  );
  const isActive = detail?.tournament.status === 'active';
  useFocusEffect(
    useCallback(() => {
      if (!isActive) return;
      const refresh = setInterval(load, BRACKET_REFRESH_MS);
      return () => clearInterval(refresh);
    }, [isActive, load]),
  );
  const pastKickoff = !!detail && isPastKickoff(detail.tournament, now);
  const drawDue = pastKickoff && (detail?.participants.length ?? 0) >= MIN_TOURNAMENT_PLAYERS;

  // The kickoff has come with enough players: ask for the draw right away
  // (the server also does it on its own within a minute), then check back
  // until it's there.
  const askedForDraw = useRef(false);
  useEffect(() => {
    if (!drawDue) return;
    if (!askedForDraw.current) {
      askedForDraw.current = true;
      requestKickoff()
        .catch(() => {})
        .then(load);
    }
    const poll = setInterval(load, 10_000);
    return () => clearInterval(poll);
  }, [drawDue, load]);

  // When the draw replaces the registration page (or a tournament is
  // cancelled), start the new page from the top.
  const scrollRef = useRef<ScrollView>(null);
  const status = detail?.tournament.status;
  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [status]);

  // Computed before the early returns below so the hook order stays stable.
  const champion =
    detail?.tournament.status === 'completed' ? finalOf(detail.nodes, detail.totalRounds)?.winnerId ?? null : null;
  const championName = champion ? detail?.nameById[champion] : null;
  // Picked once per champion so it doesn't change on every re-render/refresh.
  const championLine = useMemo(() => (championName ? pickChampionLine(championName) : null), [championName]);

  if (loading && !detail) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator color={colors.text} style={{ marginTop: spacing.xl }} />
      </SafeAreaView>
    );
  }
  if (error || !detail) {
    return (
      <SafeAreaView style={styles.container}>
        <Text style={styles.error}>{error ?? 'Not found'}</Text>
      </SafeAreaView>
    );
  }

  const {
    tournament,
    participants,
    nodes,
    nameById,
    totalRounds,
    rounds: roundDays,
    table,
    paces,
    paceLive,
    replacements,
    withdrawals,
    placeOffers,
  } = detail;
  // "AUTUMN OPEN 2026" on its trophy and medals: the year it ended, or (before
  // that) the year of its kickoff. Their look goes by the month it kicks off.
  const letteredAt = tournament.endedAt ?? tournament.kickoffAt ?? tournament.createdAt;
  const lettering = inscription(tournament.name, letteredAt);
  const rim = rimInscription(tournament.name, letteredAt);
  const theme = artTheme(tournament.kickoffAt ?? tournament.createdAt);
  const count = participants.length;
  const meId = me?.id ?? null;
  const myEntry = meId ? participants.find((p) => p.playerId === meId) : undefined;
  const myRank = meId
    ? groupByPot(participants)
        .flatMap((g) => g.players)
        .find((p) => p.playerId === meId)?.rank ?? null
    : null;
  const nameOf = (id: string | null, fallback: string) => (id ? nameById[id] ?? 'Unknown' : fallback);
  const avatarById = new Map(participants.map((p) => [p.playerId, p.avatarUrl]));
  const avatarOf = (id: string | null) => (id ? avatarById.get(id) ?? null : null);
  const players =(n: number) => `${n} ${n === 1 ? 'player' : 'players'}`;

  async function run(kind: Busy, action: () => Promise<void>) {
    setBusy(kind);
    setActionError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  }

  async function withdraw() {
    const ok = await confirmAction(`Withdraw from ${tournament.name}?`, 'You can register again until kickoff.', 'Withdraw');
    if (ok) run('withdraw', () => withdrawFromTournament(tournamentId));
  }

  async function startNow() {
    const ok = await confirmAction(
      `Start ${tournament.name} now?`,
      `Registration closes and the draw is made with the ${players(count)} registered. Everyone is told who they play.`,
      'Start now',
    );
    if (ok) run('start', () => startTournamentNow(tournamentId));
  }

  async function cancel() {
    const ok = await confirmAction(
      `Cancel ${tournament.name}?`,
      "The registered players are told. This can't be undone.",
      'Cancel tournament',
    );
    if (ok) run('cancel', () => cancelTournament(tournamentId));
  }

  function openReschedule() {
    const current = tournament.kickoffAt ? new Date(tournament.kickoffAt) : null;
    setNewKickoff(toLocalInputValue(current && current.getTime() > Date.now() ? current : defaultKickoff()));
    setActionError(null);
    setRescheduling(true);
  }

  function saveReschedule() {
    const date = fromLocalInputValue(newKickoff);
    if (!date || date.getTime() <= Date.now() + 60_000) {
      setActionError('Pick a kickoff time in the future');
      return;
    }
    run('reschedule', async () => {
      await rescheduleTournament(tournamentId, date.toISOString());
      setRescheduling(false);
    });
  }

  function onNodePress(node: TournamentNode) {
    if (node.status !== 'ready' || !node.playerA || !node.playerB) return;
    navigation.navigate('RecordTournamentMatch', {
      tournamentMatchId: node.id,
      tournamentId,
      playerAName: nameOf(node.playerA, 'A'),
      playerBName: nameOf(node.playerB, 'B'),
      bestOf: tournament.bestOf,
      // To ask when you'd like to play your next match (0034).
      round: node.round,
      totalRounds,
      mySide: node.playerA === meId ? 'a' : node.playerB === meId ? 'b' : null,
      askPace: paceLive,
    });
  }

  // The players of a match, its organizer and admins can record it (as the
  // server allows).
  const canRecord = (node: TournamentNode) =>
    !!meId && (node.playerA === meId || node.playerB === meId || tournament.createdBy === meId || isAdmin);
  // Admins can also move a match waiting to be played, give a walkover, or
  // give a player's seat to someone already out (0036): that one also while
  // the match waits for its other player.
  const canManage = (node: TournamentNode) =>
    isAdmin && tournament.status === 'active' && node.status !== 'completed' && (!!node.playerA || !!node.playerB);
  // Who could take a seat (0036, 0037): the tournament's players with no match left to play.
  const candidatesFor = (node: TournamentNode) => seatCandidates(participants, nodes, node);
  // An ask to take my place in this match, still open (0037).
  const myAskFor = (node: TournamentNode) =>
    placeOffers.find((o) => o.fromPlayer === meId && o.matchId === node.id) ?? null;

  function onMatchPress(node: TournamentNode) {
    if (canManage(node)) {
      setActionError(null);
      setSheet({ kind: 'manage', nodeId: node.id });
    } else if (node.status === 'ready' && canRecord(node)) {
      onNodePress(node);
    }
  }

  const clock = Date.now();
  const roundDates = (round: number) => roundDays.find((r) => r.round === round) ?? null;

  // What you chose for your match in `round` (0034): that round's choice, or
  // for your first match the one from when you joined; else as soon as possible.
  const played = !!meId && nodes.some((n) => n.status === 'completed' && n.playerA && n.playerB && (n.playerA === meId || n.playerB === meId));
  function myWish(round: number): Pace | null {
    const own = paces.find((p) => p.playerId === meId && p.round === round);
    const first = !own && !played ? paces.find((p) => p.playerId === meId && p.round === 0) : undefined;
    return own ?? first ?? null;
  }
  const wishText = (p: Pace | null) => (p?.at ? formatMatchTime(p.at, clock) : 'as soon as possible');

  // A player's approach for their match `n` (0035): what they chose, as
  // everyone sees it (as soon as possible, or another day: the organizer
  // also sees the time). Null when it isn't known: a time set before choices
  // were kept.
  function approachLabel(n: TournamentNode, playerId: string): string | null {
    const a = approachOf(paces, nodes, playerId, n.round);
    let at = a.at;
    if (!a.chosen) {
      // An ask they made says they picked a day; a time from before: unknown.
      if (n.proposedBy === playerId && n.proposedAt && !n.scheduledAt) at = n.proposedAt;
      else if (n.status === 'ready' && n.scheduledAt && n.timeSource === null) return null;
    }
    if (!at) return 'as soon as possible';
    return `another day, ${isAdmin ? formatMatchTime(at, clock) : paceDayLabel(clubDay(at), clock)}`;
  }
  const choosePace = (ask: Exclude<PaceAsk, null>) => {
    setActionError(null);
    setPaceAsk(ask);
  };
  const sheetNode = sheet ? nodes.find((n) => n.id === sheet.nodeId) ?? null : null;
  const closeSheet = () => setSheet(null);
  const sheetDone = () => {
    setSheet(null);
    load();
  };

  const button = (
    label: string,
    onPress: () => void,
    kind: Busy,
    variant: 'primary' | 'secondary' | 'danger' = 'primary',
    disabled = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      style={[
        styles.button,
        variant === 'secondary' && styles.buttonSecondary,
        variant === 'danger' && styles.buttonDanger,
        (disabled || (busy !== null && (kind === null || busy !== kind))) && styles.buttonDisabled,
      ]}
      onPress={onPress}
      disabled={disabled || busy !== null}
    >
      {kind !== null && busy === kind ? (
        <ActivityIndicator color={variant === 'primary' ? colors.primaryText : colors.text} />
      ) : (
        <Text
          style={[
            styles.buttonText,
            variant === 'secondary' && styles.buttonTextSecondary,
            variant === 'danger' && styles.buttonTextDanger,
          ]}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );

  // --- Open for registration -------------------------------------------------

  function renderRegistration() {
    // Anyone can register; with no rated match yet, a player counts as 1500.
    const unrated = !!me && me.matchesPlayed === 0;
    let status: React.ReactNode = null;
    if (pastKickoff && drawDue) {
      status = (
        <View style={[styles.card, styles.centerRow]}>
          <ActivityIndicator color={colors.primary} />
          <Text style={styles.cardTitle}>Making the draw…</Text>
        </View>
      );
    } else if (pastKickoff) {
      status = (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Registration closed</Text>
          <Text style={styles.cardText}>
            Kickoff came with {players(count)}; a tournament needs at least {MIN_TOURNAMENT_PLAYERS}. Waiting for the
            organizer to move the kickoff or cancel.
          </Text>
        </View>
      );
    } else if (myEntry) {
      status = (
        <View style={[styles.card, styles.cardHighlight]}>
          <Text style={styles.cardTitle}>✓ You're registered</Text>
          {myEntry.pot !== null && (
            <Text style={styles.potLine}>
              {myRank !== null ? (
                <>
                  You're <Text style={styles.potStrong}>#{myRank}</Text> of {count} →{' '}
                </>
              ) : (
                "You're in "
              )}
              <Text style={styles.potStrong}>Pot {myEntry.pot}</Text> for now
            </Text>
          )}
          <Text style={styles.cardText}>
            Your pot can change until kickoff as players join, withdraw or play rated matches (see the pots below).
            {unrated ? ' Until you play a rated match, you count as 1500.' : ''} You'll get a notification with your
            first opponent.
          </Text>
          {paceLive && (
            <Text style={styles.paceLine} testID="first-match-pace">
              Your first match: <Text style={styles.strong}>{wishText(myWish(0))}</Text>
            </Text>
          )}
          {paceLive && button('Change when you play', () => choosePace({ kind: 'first' }), null, 'secondary')}
          {button('Withdraw', withdraw, 'withdraw', 'secondary')}
        </View>
      );
    } else if (me) {
      status = (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Registration is open</Text>
          <Text style={styles.cardText}>
            Join before kickoff and see which pot your rating puts you in.
            {unrated ? " No matches yet? You're in too: you count as 1500." : ''}
          </Text>
          {button(
            'Register',
            () => (paceLive ? choosePace({ kind: 'join' }) : run('register', () => registerForTournament(tournamentId))),
            'register',
          )}
        </View>
      );
    }

    return (
      <>
        {renderPrizes()}
        <View style={styles.hero}>
          <Text style={styles.heroLabel}>{pastKickoff ? 'Kickoff time has come' : 'Kickoff in'}</Text>
          {!pastKickoff && tournament.kickoffAt && <Countdown to={tournament.kickoffAt} now={now} />}
          <Text style={styles.heroMeta}>
            {tournament.kickoffAt ? formatKickoff(tournament.kickoffAt) : ''} · Best of {tournament.bestOf} ·{' '}
            {count} registered
          </Text>
        </View>

        {status}
        {actionError && !rescheduling && <Text style={styles.actionError}>{actionError}</Text>}

        {isAdmin && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Organizer</Text>
            {button('Start now', startNow, 'start', 'primary', count < MIN_TOURNAMENT_PLAYERS)}
            {count < MIN_TOURNAMENT_PLAYERS && (
              <Text style={styles.cardNote}>
                Starting needs at least {MIN_TOURNAMENT_PLAYERS} players ({count} so far).
              </Text>
            )}
            {rescheduling ? (
              <View style={styles.reschedule}>
                <Text style={styles.cardNote}>New kickoff</Text>
                <DateTimeField
                  label="New kickoff date and time"
                  value={newKickoff}
                  onChange={setNewKickoff}
                  min={toLocalInputValue(new Date())}
                />
                {actionError && <Text style={styles.actionError}>{actionError}</Text>}
                <View style={styles.buttonRow}>
                  <View style={{ flex: 1 }}>{button('Save', saveReschedule, 'reschedule')}</View>
                  <View style={{ flex: 1 }}>
                    {button('Back', () => (setRescheduling(false), setActionError(null)), null, 'secondary')}
                  </View>
                </View>
              </View>
            ) : (
              button('Move kickoff', openReschedule, 'reschedule', 'secondary')
            )}
            {button('Cancel tournament', cancel, 'cancel', 'danger')}
          </View>
        )}

        <View style={styles.sectionRow}>
          <Text style={[styles.sectionLabel, styles.sectionLabelInRow]}>Pots</Text>
          <Text style={styles.live}>● Live · refreshes every 30 s</Text>
        </View>
        <PotRules count={count} />
        {count > 0 && <PotsList participants={participants} meId={meId} mode="live" />}
      </>
    );
  }

  // --- Drawn: the bracket ----------------------------------------------------

  function renderMyPath() {
    if (!meId) return null;
    // Withdrew (0037): out, whatever is left goes as walkovers.
    if (withdrawals.includes(meId)) {
      const seat = nodes.find((n) => n.status !== 'completed' && (n.playerA === meId || n.playerB === meId));
      return (
        <View style={styles.card} testID="my-withdrawn">
          <Text style={styles.cardTitle}>🏳️ You withdrew</Text>
          <Text style={styles.cardText}>
            You're out of {tournament.name}.
            {seat
              ? ` Whoever comes through to your ${matchNoun(seat.round, totalRounds, seat.slot)} goes on without playing.`
              : ''}{' '}
            Your results so far stay.
          </Text>
        </View>
      );
    }
    const path = myPath(nodes, meId, totalRounds, replacements);
    if (!path || path.kind === 'won') return null;
    if (path.kind === 'replaced') {
      return (
        <View style={styles.card} testID="my-replaced">
          <Text style={styles.cardTitle}>You're out</Text>
          <Text style={styles.cardText}>
            <PlayerName playerId={path.by} name={nameOf(path.by, '')} style={styles.strong} /> took your place in the{' '}
            {matchNoun(path.node.round, totalRounds, path.node.slot)}. Your results so far stay.
          </Text>
        </View>
      );
    }
    if (path.kind === 'third') {
      return (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>🥉 Third place</Text>
          <Text style={styles.cardText}>You won the third-place match, and the bronze medal.</Text>
        </View>
      );
    }
    if (path.kind === 'out') {
      const by = path.by && (
        <PlayerName playerId={path.by} name={nameOf(path.by, '')} style={styles.strong} />
      );
      return (
        <View style={styles.card}>
          {isThirdPlace(path.node, totalRounds) ? (
            <>
              <Text style={styles.cardTitle}>Fourth place</Text>
              <Text style={styles.cardText}>Lost the third-place match{by && <> to {by}</>}.</Text>
            </>
          ) : (
            <>
              <Text style={styles.cardTitle}>You're out</Text>
              <Text style={styles.cardText}>
                Lost{by && <> to {by}</>} in the {roundLabel(path.node.round, totalRounds).toLowerCase()}.
              </Text>
            </>
          )}
        </View>
      );
    }
    const round = roundLabel(path.node.round, totalRounds, path.node.slot);
    if (path.kind === 'play') {
      const node = path.node;
      const opponent = nameOf(path.opponent, '');
      // A result one of you recorded, waiting for the other (0028): it's been
      // played, so no times or recording until it's confirmed or declined.
      const result = node.pending;
      const ready = node.status === 'ready' && !result;
      const overdue = !result && isOverdue(node, clock);
      const askedByThem = ready && !!node.proposedAt && node.proposedBy === path.opponent;
      const askedByMe = ready && !!node.proposedAt && node.proposedBy === meId;
      // No time yet (0034): a time asked for, to accept or answer with another.
      const unset = ready && !node.scheduledAt;
      const canPropose =
        ready &&
        !!node.scheduledAt &&
        !node.proposedAt &&
        !overdue &&
        pickableDays(proposalDays(clock), tournament.bestOf, clock).length > 0;
      const suggest = () => {
        setActionError(null);
        setSheet({ kind: 'propose', nodeId: node.id });
      };
      return (
        <View style={[styles.card, styles.cardHighlight]}>
          <Text style={styles.cardKicker}>Your match · {round}</Text>
          <Text style={styles.versus}>
            vs <PlayerName playerId={path.opponent} name={opponent} />
          </Text>
          {paceLive && !result && approachLabel(node, path.opponent) && (
            <Text style={styles.approachLine} testID="opponent-approach">
              {opponent} wants to play {approachLabel(node, path.opponent)}.
            </Text>
          )}
          {result && renderResult(node, result, path.opponent, opponent)}
          {ready && node.scheduledAt && (
            <Text style={[styles.when, overdue && styles.whenOverdue]}>🗓 {formatMatchTime(node.scheduledAt, clock)}</Text>
          )}
          {ready && node.scheduledAt && !overdue && (
            <Text style={styles.flexibleNote}>
              Flexible: if you're both ready earlier, go to the table and play if it's free.
            </Text>
          )}
          {overdue && (
            <Text style={styles.cardText}>
              It wasn't played on its day. Play it and record the result soon: the organizer has been told and decides
              what happens next.
            </Text>
          )}
          {unset && !node.proposedAt && <Text style={styles.cardText}>Its time is being set.</Text>}
          {askedByThem && unset && (
            <View style={styles.proposal} testID="time-asked">
              <Text style={styles.proposalText}>
                <PlayerName playerId={path.opponent} name={opponent} style={styles.strong} /> would like to play on{' '}
                <Text style={styles.strong}>{formatMatchTime(node.proposedAt!, clock)}</Text>.
              </Text>
              <View style={styles.buttonRow}>
                <View style={{ flex: 1 }}>
                  {button('Accept', () => run('accept', () => answerMatchTime(node.id, 'accept')), 'accept')}
                </View>
                <View style={{ flex: 1 }}>{button('Another time', suggest, null, 'secondary')}</View>
              </View>
            </View>
          )}
          {askedByMe && unset && (
            <View style={styles.proposal} testID="time-asked">
              <Text style={styles.proposalText}>
                You asked for <Text style={styles.strong}>{formatMatchTime(node.proposedAt!, clock)}</Text>. Waiting
                for <PlayerName playerId={path.opponent} name={opponent} style={styles.strong} /> to accept it or
                suggest another time.
              </Text>
              <View style={styles.buttonRow}>
                <View style={{ flex: 1 }}>{button('Another time', suggest, null, 'secondary')}</View>
                <View style={{ flex: 1 }}>
                  {button(
                    'As soon as possible',
                    () => run('takeBack', () => answerMatchTime(node.id, 'withdraw')),
                    'takeBack',
                    'secondary',
                  )}
                </View>
              </View>
            </View>
          )}
          {askedByThem && !unset && (
            <View style={styles.proposal}>
              <Text style={styles.proposalText}>
                <PlayerName playerId={path.opponent} name={opponent} style={styles.strong} /> asks to move it to{' '}
                <Text style={styles.strong}>{formatMatchTime(node.proposedAt!, clock)}</Text>.
              </Text>
              <View style={styles.buttonRow}>
                <View style={{ flex: 1 }}>
                  {button('Accept', () => run('accept', () => answerMatchTime(node.id, 'accept')), 'accept')}
                </View>
                <View style={{ flex: 1 }}>
                  {button(
                    'Keep the time',
                    () => run('decline', () => answerMatchTime(node.id, 'decline')),
                    'decline',
                    'secondary',
                  )}
                </View>
              </View>
            </View>
          )}
          {askedByMe && !unset && (
            <View style={styles.proposal}>
              <Text style={styles.proposalText}>
                You asked to move it to <Text style={styles.strong}>{formatMatchTime(node.proposedAt!, clock)}</Text>.
                Waiting for <PlayerName playerId={path.opponent} name={opponent} style={styles.strong} /> to accept.
              </Text>
              {button(
                'Take it back',
                () => run('takeBack', () => answerMatchTime(node.id, 'withdraw')),
                'takeBack',
                'secondary',
              )}
            </View>
          )}
          {canPropose &&
            button(
              'Propose another time',
              () => {
                setActionError(null);
                setSheet({ kind: 'propose', nodeId: node.id });
              },
              null,
              'secondary',
            )}
          {ready && button('Record result', () => onNodePress(node), null)}
          {!result && renderLeave(node)}
        </View>
      );
    }
    const dates = roundDaysShown(roundDates(path.node.round), nodes, path.node.round);
    return (
      <View style={styles.card}>
        <Text style={styles.cardKicker}>
          Up next · {round}
          {dates ? ` · ${formatDayRange(dates.startsOn, dates.endsOn)}` : ''}
        </Text>
        <Text style={styles.cardText}>
          {path.from ? (
            <>
              You play the {isThirdPlace(path.node, totalRounds) ? 'loser' : 'winner'} of{' '}
              <PlayerName playerId={path.from[0]} name={nameOf(path.from[0], '')} style={styles.strong} /> v{' '}
              <PlayerName playerId={path.from[1]} name={nameOf(path.from[1], '')} style={styles.strong} />
              {isThirdPlace(path.node, totalRounds) ? ', for third place and the bronze medal.' : '.'}
            </>
          ) : (
            'Your opponent is decided by an earlier match.'
          )}{' '}
          {paceLive
            ? 'It gets its time once they have.'
            : "Your match gets its time as soon as they've played."}
        </Text>
        {paceLive && path.from && (
          <Text style={styles.approachLine} testID="their-approaches">
            {path.from
              .map((id) => [id, approachLabel(path.node, id)] as const)
              .filter(([, label]) => label)
              .map(([id, label]) => `${nameOf(id, '')} wants to play ${label}`)
              .join('. ')}
            .
          </Text>
        )}
        {paceLive && (
          <>
            <Text style={styles.paceLine} testID="next-match-pace">
              When you'd like to play it: <Text style={styles.strong}>{wishText(myWish(path.node.round))}</Text>
            </Text>
            {button(
              'Change when you play',
              () =>
                choosePace({
                  kind: 'next',
                  round: path.node.round,
                  match: matchNoun(path.node.round, totalRounds, path.node.slot),
                }),
              null,
              'secondary',
            )}
          </>
        )}
        {renderLeave(path.node)}
      </View>
    );
  }

  // Can't play your next match (0037): an ask you made for someone to take
  // your place, waiting for them; and the way to ask one, or to withdraw.
  function renderLeave(node: TournamentNode) {
    const ask = myAskFor(node);
    return (
      <>
        {ask && (
          <View style={styles.proposal} testID="place-asked">
            <Text style={styles.proposalText}>
              🔁 You asked <PlayerName playerId={ask.toPlayer} name={nameOf(ask.toPlayer, '')} style={styles.strong} /> to
              take your place. Waiting for them to accept or decline; until then nothing changes.
            </Text>
            {button(
              'Take it back',
              () => run('cancelPlace', () => cancelTournamentPlaceOffer(node.id)),
              'cancelPlace',
              'secondary',
            )}
          </View>
        )}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setActionError(null);
            setSheet({ kind: 'leave', nodeId: node.id });
          }}
          disabled={busy !== null}
          style={styles.leaveLink}
          testID="cant-play"
        >
          <Text style={styles.leaveLinkText}>Can't play?</Text>
        </Pressable>
      </>
    );
  }

  // Asks to take someone's place (0037), for the player asked: what it means,
  // then accept (confirmed first) or decline.
  function renderOffers() {
    if (!meId) return null;
    const open = placeOffers
      .filter((o) => o.toPlayer === meId)
      .map((o) => ({ o, node: nodes.find((n) => n.id === o.matchId) }))
      .filter(
        (x): x is { o: (typeof placeOffers)[number]; node: TournamentNode } =>
          !!x.node && x.node.status !== 'completed' && (x.node.playerA === x.o.fromPlayer || x.node.playerB === x.o.fromPlayer),
      );
    return open.map(({ o, node }) => {
      const from = nameOf(o.fromPlayer, '');
      const opponent = node.playerA === o.fromPlayer ? node.playerB : node.playerA;
      const match = matchNoun(node.round, totalRounds, node.slot);
      const against = opponent ? ` against ${nameOf(opponent, '')}` : '';
      const when = node.scheduledAt ? ` ${matchTimeInText(node.scheduledAt, clock)}` : '';
      async function accept() {
        const ok = await confirmAction(
          `Take ${from}'s place?`,
          `You play the ${match}${against}${when}, and on from there if you win. ${from} is out of ${tournament.name} then. Every result so far and everyone's rating stay as they are.`,
          'Take their place',
        );
        if (ok) run('acceptPlace', () => answerTournamentPlaceOffer(node.id, o.fromPlayer, true));
      }
      return (
        <View key={`${o.matchId}-${o.fromPlayer}`} style={[styles.card, styles.cardHighlight]} testID="place-offer">
          <Text style={styles.cardKicker}>Asked to take a place</Text>
          <Text style={styles.cardTitle}>
            <PlayerName playerId={o.fromPlayer} name={from} /> asks you to play for them
          </Text>
          <Text style={styles.cardText}>
            {from} can't play their {match}
            {opponent ? (
              <>
                {' '}
                against <PlayerName playerId={opponent} name={nameOf(opponent, '')} style={styles.strong} />
              </>
            ) : (
              ' (their opponent is still to be decided)'
            )}
            {node.scheduledAt ? (
              <>
                {' '}
                <Text style={styles.strong}>{matchTimeInText(node.scheduledAt, clock)}</Text>
              </>
            ) : null}
            . If you accept, you take their place: you play it, and on from there if you win. Results so far and
            ratings stay as they are.
          </Text>
          <View style={styles.buttonRow}>
            <View style={{ flex: 1 }}>{button('Take their place', accept, 'acceptPlace')}</View>
            <View style={{ flex: 1 }}>
              {button(
                'Decline',
                () => run('declinePlace', () => answerTournamentPlaceOffer(node.id, o.fromPlayer, false)),
                'declinePlace',
                'secondary',
              )}
            </View>
          </View>
        </View>
      );
    });
  }

  // A result waiting to be confirmed, on the player's own match card: theirs
  // to confirm or decline, or waiting for their opponent.
  function renderResult(node: TournamentNode, result: PendingResult, opponentId: string, opponent: string) {
    const iAmA = node.playerA === meId;
    const mine = result.games.map((g) => (iAmA ? [g.a, g.b] : [g.b, g.a]));
    const myGames = mine.filter(([x, y]) => x > y).length;
    const iWon = myGames > mine.length - myGames;
    // Your side first: games won, or a one-game match's points.
    const score = mine.length === 1 ? `${mine[0][0]}–${mine[0][1]}` : `${myGames}–${mine.length - myGames}`;
    // Each game's score kept on one line (word joiners around the dash).
    const games = mine.length > 1 ? ` (${mine.map(([x, y]) => `${x}\u2060–\u2060${y}`).join(', ')})` : '';
    const byMe = result.by === meId;
    const who = <PlayerName playerId={opponentId} name={opponent} style={styles.strong} />;

    async function answer(action: 'confirm' | 'decline') {
      // A result that takes you to another match: when you'd like to play it
      // first (0034).
      if (action === 'confirm' && paceLive && hasNextMatch(iWon, node.round, totalRounds)) {
        choosePace({ kind: 'confirm', matchId: result.matchId, round: node.round, won: iWon, score });
        return;
      }
      if (
        action === 'decline' &&
        !(await confirmAction(
          'Decline this result?',
          `It won't count, and the match is still to be recorded. Agree on the score with ${opponent} and record it again, or ask the organizer.`,
          'Decline',
        ))
      ) {
        return;
      }
      run(action === 'confirm' ? 'confirmResult' : 'declineResult', async () => {
        const answered = await confirmMatch(result.matchId, action);
        if (action === 'confirm') {
          refreshBadges(); // the result can move tiers
          if (answered.you) {
            const d = answered.you.delta;
            showAlert(
              'Result confirmed',
              `You ${iWon ? 'won' : 'lost'} ${score}. Rating ${d >= 0 ? '+' : ''}${d}, now ${answered.you.rating}.`,
            );
          }
        }
      });
    }

    return (
      <View style={styles.proposal}>
        <Text style={styles.proposalText}>
          {byMe ? 'You recorded it: ' : <>{who} recorded it: </>}
          you {iWon ? 'won' : 'lost'} <Text style={styles.strong}>{score}</Text>
          {games}.
        </Text>
        <Text style={styles.cardText}>
          {byMe ? (
            <>
              Waiting for {who} to confirm it. It counts, and the winner goes on, once they do.
            </>
          ) : (
            'It counts, and the winner goes on, once you confirm it.'
          )}
        </Text>
        {!byMe && (
          <View style={styles.buttonRow}>
            <View style={{ flex: 1 }}>{button('Confirm', () => answer('confirm'), 'confirmResult')}</View>
            <View style={{ flex: 1 }}>{button('Decline', () => answer('decline'), 'declineResult', 'danger')}</View>
          </View>
        )}
      </View>
    );
  }

  // When you'd like to play (0034): joining, your first or next match, or a
  // result that takes you to another match.
  function renderPaceSheet(ask: Exclude<PaceAsk, null>) {
    const first = firstPlayDay(tournament, clock);
    const copy = {
      join: {
        title: 'When do you want to play your first match?',
        subtitle: `The first matches are on ${formatDay(first)}. You can change this until the draw.`,
        confirm: 'Register',
      },
      first: {
        title: 'When do you want to play your first match?',
        subtitle: 'You can change it until the draw.',
        confirm: 'Save',
      },
      next: {
        title: `When do you want to play your ${ask.kind === 'next' ? ask.match : 'next match'}?`,
        subtitle: 'You can change it until it has a time.',
        confirm: 'Save',
      },
      confirm: {
        title:
          ask.kind === 'confirm' && !ask.won
            ? 'When do you want to play for third place?'
            : 'You won! When do you want to play your next match?',
        subtitle: 'The result counts once you confirm it.',
        confirm: 'Confirm result',
      },
    }[ask.kind];
    const initial = ask.kind === 'first' ? myWish(0) : ask.kind === 'next' ? myWish(ask.round) : null;

    async function save(pace: Pace) {
      if (ask.kind === 'join') await registerForTournament(tournamentId, pace);
      else if (ask.kind === 'first') await setTournamentPace(tournamentId, null, pace.at);
      else if (ask.kind === 'next') await setTournamentPace(tournamentId, ask.round, pace.at);
      else {
        const answered = await confirmMatch(ask.matchId, 'confirm', pace);
        refreshBadges(); // the result can move tiers
        if (answered.you) {
          const d = answered.you.delta;
          showAlert(
            'Result confirmed',
            `You ${ask.won ? 'won' : 'lost'} ${ask.score}. Rating ${d >= 0 ? '+' : ''}${d}, now ${answered.you.rating}.`,
          );
        }
      }
      setPaceAsk(null);
      await load();
    }

    return (
      <PaceSheet
        title={copy.title}
        subtitle={copy.subtitle}
        days={paceDays(first, tournament.bestOf, clock)}
        bestOf={tournament.bestOf}
        table={table}
        initial={initial}
        confirmLabel={copy.confirm}
        onDismiss={() => setPaceAsk(null)}
        onConfirm={save}
      />
    );
  }

  // Admins: the matches not played on their day, to decide.
  function renderOverdue() {
    if (!isAdmin || tournament.status !== 'active') return null;
    const late = nodes.filter((n) => isOverdue(n, clock));
    if (late.length === 0) return null;
    return (
      <View style={[styles.card, styles.cardWarning]}>
        <Text style={styles.cardKicker}>Organizer</Text>
        <Text style={styles.cardTitle}>
          ⚠ {late.length === 1 ? "1 match wasn't played on its day" : `${late.length} matches weren't played on their day`}
        </Text>
        <Text style={styles.cardText}>Record the result, move it to another time, or give a walkover.</Text>
        {late.map((n) => (
          <Pressable
            key={n.id}
            accessibilityRole="button"
            style={styles.lateRow}
            onPress={() => onMatchPress(n)}
          >
            <View style={{ flex: 1 }}>
              <Text style={styles.lateName}>
                {nameOf(n.playerA, '?')} v {nameOf(n.playerB, '?')}
              </Text>
              <Text style={styles.lateMeta}>
                {roundLabel(n.round, totalRounds, n.slot)} ·{' '}
                {n.pending
                  ? `${nameOf(n.pending.by, '?')} recorded ${scoreLine(n.pending.games, sideAWon(n.pending.games))}, not confirmed yet`
                  : `due ${formatMatchTime(n.scheduledAt!, clock)}`}
              </Text>
            </View>
            <Text style={styles.record}>Decide ›</Text>
          </Pressable>
        ))}
      </View>
    );
  }

  // Until it's over: what's up for grabs, lettered as the real ones will be
  // (the champion's trophy, silver for the runner-up, bronze for third place),
  // set out like a podium.
  function renderPrizes() {
    return (
      <View style={[styles.hero2, theme === 'winter' && styles.hero2Winter, styles.prizes]}>
        <View style={styles.prizesBurst} pointerEvents="none">
          <Sunburst size={340} color={burstColor(theme, scheme === 'dark')} />
        </View>
        <Text style={[styles.heroKicker, styles.prizesKicker]}>Up for grabs</Text>
        <View style={styles.prizeRow}>
          <View style={styles.prizeSide}>
            <View style={styles.prizeArt}>
              <Medal place={2} size={62} text={rim} theme={theme} label={`The ${tournament.name} silver medal`} />
            </View>
            <Text style={styles.prizeLabel}>Runner-up</Text>
          </View>
          <View style={styles.prizeMain}>
            <View style={styles.prizeArt}>
              <Trophy size={124} text={lettering} theme={theme} label={`The ${tournament.name} trophy`} />
            </View>
            <Text style={[styles.prizeLabel, styles.prizeLabelMain]}>Champion</Text>
          </View>
          <View style={styles.prizeSide}>
            <View style={styles.prizeArt}>
              <Medal place={3} size={62} text={rim} theme={theme} label={`The ${tournament.name} bronze medal`} />
            </View>
            <Text style={styles.prizeLabel}>
              {nodes.some((n) => isThirdPlace(n, totalRounds)) ? 'Third place' : 'Both semifinal losers'}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  // Over: the champion with the trophy, then the podium (the runner-up's
  // silver medal, and bronze for the third-place match's winner, or both
  // semifinal losers before there was one, as the server's tournament_podium
  // has it).
  function renderPodium() {
    const final = finalOf(nodes, totalRounds);
    if (!final?.winnerId) return null;
    const runnerUp = final.playerA === final.winnerId ? final.playerB : final.playerA;
    const thirds = thirdPlaces(nodes, totalRounds);
    const places: { place: 1 | 2 | 3; label: string; ids: string[] }[] = [
      { place: 1, label: 'Champion', ids: [final.winnerId] },
      ...(runnerUp ? [{ place: 2 as const, label: 'Runner-up', ids: [runnerUp] }] : []),
      ...(thirds.length > 0 ? [{ place: 3 as const, label: 'Third place', ids: thirds }] : []),
    ];
    // Each name opens its player's profile.
    const names = (ids: string[]) =>
      ids.map((id, i) => (
        <React.Fragment key={id}>
          {i > 0 && ' · '}
          <PlayerName playerId={id} name={nameOf(id, '?')}>
            {withYou(nameOf(id, '?'), id === meId)}
          </PlayerName>
        </React.Fragment>
      ));
    return (
      <>
        <View style={[styles.hero2, theme === 'winter' && styles.hero2Winter]}>
          <View style={styles.heroBurst} pointerEvents="none">
            <Sunburst size={400} color={burstColor(theme, scheme === 'dark')} />
          </View>
          <Trophy size={170} text={lettering} theme={theme} label={`The ${tournament.name} trophy`} />
          <Text style={styles.heroKicker}>Champion</Text>
          <Text style={styles.heroName}>{names([final.winnerId])}</Text>
          {championLine && <Text style={styles.heroLine}>{championLine}</Text>}
        </View>
        <Text style={styles.sectionLabel}>Podium</Text>
        <View style={styles.podium}>
          {places.map((p, i) => (
            <View key={p.place} style={[styles.podiumRow, i > 0 && styles.podiumDivider]}>
              <View style={styles.podiumArt}>
                {p.place === 1 ? (
                  <TrophyBadge size={30} theme={theme} />
                ) : (
                  <MedalBadge place={p.place} size={28} theme={theme} />
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.podiumPlace}>{p.label}</Text>
                <Text style={styles.podiumName}>{names(p.ids)}</Text>
              </View>
            </View>
          ))}
        </View>
      </>
    );
  }

  // The matches still to play (0035): who plays whom, when, and what each
  // player chose (as soon as possible or another day), for everyone. The
  // organizer also sees whether the two agreed on their time, how it was set,
  // and any time asked for that's waiting for an answer.
  function renderUpcoming() {
    const upcoming = nodes
      .filter((n) => n.status !== 'completed' && (n.playerA || n.playerB))
      .sort(
        (a, b) =>
          a.round - b.round ||
          Number(isThirdPlace(b, totalRounds)) - Number(isThirdPlace(a, totalRounds)) ||
          a.slot - b.slot,
      );
    if (upcoming.length === 0) return null;
    const who = (id: string | null) =>
      id ? <PlayerName playerId={id} name={nameOf(id, '?')} style={styles.strong} /> : <Text>TBD</Text>;
    return (
      <>
        <Text style={styles.sectionLabel}>Upcoming matches</Text>
        <View style={styles.upcoming}>
          {upcoming.map((n, i) => {
            const noun = matchNoun(n.round, totalRounds, n.slot);
            const ready = n.status === 'ready' && !!n.playerA && !!n.playerB;
            const players = [n.playerA, n.playerB].filter((id): id is string => !!id);
            // Who withdrew (0037) won't play it: no time wish, just that.
            const out = players.filter((id) => withdrawals.includes(id));
            const choices = players
              .filter((id) => !out.includes(id))
              .map((id) => [id, approachLabel(n, id)] as const)
              .filter(([, label]) => label);
            return (
              <View key={n.id} style={[styles.upRow, i > 0 && styles.upDivider]} testID="upcoming-match">
                <Text style={styles.upTitle}>
                  {noun.charAt(0).toUpperCase() + noun.slice(1)}: {who(n.playerA)} v {who(n.playerB)}
                </Text>
                {ready && n.scheduledAt && !n.pending && (
                  <Text style={styles.upTime}>🗓 {formatMatchTime(n.scheduledAt, clock)}</Text>
                )}
                {choices.map(([id, label]) => (
                  <Text key={id} style={styles.upChoice}>
                    {nameOf(id, '?')}: {label}
                  </Text>
                ))}
                {out.map((id) => (
                  <Text key={`out-${id}`} style={styles.upChoice} testID="upcoming-withdrawn">
                    🏳️ {id === meId ? 'You' : nameOf(id, '?')} withdrew: whoever comes through goes on without playing.
                  </Text>
                ))}
                {isAdmin && (
                  <Text style={styles.upAdmin} testID="upcoming-organizer">
                    <Text style={styles.upAdminTag}>ORGANIZER ONLY · </Text>
                    {organizerNote(n)}
                  </Text>
                )}
              </View>
            );
          })}
        </View>
      </>
    );
  }

  // For the organizer: where a match stands on its time.
  function organizerNote(n: TournamentNode): string {
    if (n.status !== 'ready' || !n.playerA || !n.playerB) return 'Waiting for the other player to be known.';
    if (n.pending) return 'Played: a result is waiting to be confirmed.';
    const asker = n.proposedBy ? nameOf(n.proposedBy, '?') : '';
    const asked = n.proposedBy ? nameOf(n.proposedBy === n.playerA ? n.playerB : n.playerA, '?') : '';
    if (!n.scheduledAt) {
      return n.proposedAt
        ? `⏳ Not agreed yet: ${asker} asked for ${formatMatchTime(n.proposedAt, clock)}, waiting for ${asked}.`
        : 'Getting its time.';
    }
    const how =
      n.timeSource === 'agreed'
        ? '✓ Agreed by both.'
        : n.timeSource === 'asap'
          ? '⚡ Both as soon as possible: the first free time.'
          : n.timeSource === 'organizer'
            ? 'Set by the organizer.'
            : 'Has its time.';
    return n.proposedAt
      ? `${how} ${asker} asked to move it to ${formatMatchTime(n.proposedAt, clock)}, waiting for ${asked}.`
      : how;
  }

  function renderBracket() {
    // The rounds being played: the tree opens on the first of them.
    const playing = tournament.status === 'active' ? nodes.filter((n) => n.status === 'ready').map((n) => n.round) : [];
    const hasPots = participants.some((p) => p.pot !== null);
    return (
      <>
        {tournament.status === 'completed' ? renderPodium() : renderPrizes()}
        {tournament.status === 'active' && renderOffers()}
        {tournament.status === 'active' && renderMyPath()}
        {actionError && <Text style={styles.actionError}>{actionError}</Text>}
        {renderOverdue()}
        {tournament.status === 'active' && paceLive && (
          <Text style={styles.scheduleHint}>
            🗓 One table, 11:00 to 18:00 Bucharest time on weekdays, {slotMinutes(tournament.bestOf)} minutes a match.
            The players choose when they play: both as soon as possible, and a match gets the first free time on the
            table; a day picked by one of them is asked of the other, who accepts it or suggests another time. The
            times are flexible: if you're both ready earlier, play when the table's free.
          </Text>
        )}
        {tournament.status === 'active' && !paceLive && roundDays.length > 0 && (
          <Text style={styles.scheduleHint}>
            🗓 One table, 11:00 to 18:00 Bucharest time, {slotMinutes(tournament.bestOf)} minutes a match. Round 1
            starts the weekday after the draw; after that, as soon as a match's two players are known it gets the
            first free time on the table, the same day if there's room. The times are flexible: if you're both ready
            earlier, play when the table's free; or agree another time, up to a day later.
          </Text>
        )}

        {tournament.status === 'active' && paceLive && renderUpcoming()}

        {renderReplacements()}
        <Text style={styles.sectionLabel}>Bracket</Text>
        <BracketTree
          nodes={nodes}
          totalRounds={totalRounds}
          bestOf={tournament.bestOf}
          champion={champion}
          meId={meId}
          now={clock}
          nameOf={nameOf}
          avatarOf={avatarOf}
          roundTitle={(round) => roundLabel(round, totalRounds)}
          roundDays={(round) => {
            const dates = roundDaysShown(roundDates(round), nodes, round);
            return dates ? formatDayRange(dates.startsOn, dates.endsOn) : null;
          }}
          canPress={(node) => canManage(node) || (node.status === 'ready' && !node.pending && canRecord(node))}
          // A time asked for and not agreed yet: the organizer and the two players only.
          canSeeAsk={(node) => isAdmin || (!!meId && (node.playerA === meId || node.playerB === meId))}
          withdrawn={withdrawals}
          onPressMatch={onMatchPress}
          startRound={playing.length > 0 ? Math.min(...playing) : 1}
        />

        {hasPots && (
          <>
            <Text style={styles.sectionLabel}>Pots at the draw</Text>
            <PotsList participants={participants} meId={meId} mode="frozen" />
          </>
        )}
      </>
    );
  }

  // Seats given to another player (0036), and who withdrew (0037), for
  // everyone: who's in for whom, and who's out.
  function renderReplacements() {
    const shown = replacements
      .map((r) => ({ r, node: nodes.find((n) => n.id === r.matchId) }))
      .filter((x): x is { r: TournamentReplacement; node: TournamentNode } => !!x.node)
      .sort((x, y) => x.node.round - y.node.round || x.node.slot - y.node.slot);
    if (shown.length === 0 && withdrawals.length === 0) return null;
    return (
      <View style={styles.swaps}>
        {withdrawals.map((id) => (
          <Text key={`left-${id}`} style={styles.swapText} testID="withdrawal-note">
            🏳️ {id === meId ? 'You' : <PlayerName playerId={id} name={nameOf(id, '')} style={styles.strong} />} withdrew
            from the tournament.
          </Text>
        ))}
        {shown.map(({ r, node }) => (
          <Text key={`${r.matchId}-${r.playerOut}`} style={styles.swapText} testID="replacement-note">
            🔁{' '}
            {r.playerIn === meId ? (
              'You'
            ) : (
              <PlayerName playerId={r.playerIn} name={nameOf(r.playerIn, '')} style={styles.strong} />
            )}{' '}
            took{' '}
            {r.playerOut === meId ? (
              'your'
            ) : (
              <>
                <PlayerName playerId={r.playerOut} name={nameOf(r.playerOut, '')} style={styles.strong} />
                's
              </>
            )}{' '}
            place in the {matchNoun(node.round, totalRounds, node.slot)}.
          </Text>
        ))}
      </View>
    );
  }

  function renderCancelled() {
    return (
      <>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Cancelled</Text>
          <Text style={styles.cardText}>The organizer called this tournament off before the draw.</Text>
        </View>
        {count > 0 && (
          <>
            <Text style={styles.sectionLabel}>Had registered</Text>
            <PotsList participants={participants} meId={meId} mode="plain" />
          </>
        )}
      </>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <ScrollView ref={scrollRef} contentContainerStyle={styles.content}>
        {tournament.status === 'registration'
          ? renderRegistration()
          : tournament.status === 'cancelled'
            ? renderCancelled()
            : renderBracket()}
      </ScrollView>
      {paceAsk && renderPaceSheet(paceAsk)}
      {sheet?.kind === 'propose' && sheetNode?.status === 'ready' && (
        <ProposeTimeSheet
          node={sheetNode}
          bestOf={tournament.bestOf}
          table={table}
          opponent={nameOf(sheetNode.playerA === meId ? sheetNode.playerB : sheetNode.playerA, 'Your opponent')}
          onDismiss={closeSheet}
          onDone={sheetDone}
        />
      )}
      {sheet?.kind === 'leave' && sheetNode && meId && sheetNode.status !== 'completed' && (
        <LeaveTournamentSheet
          node={sheetNode}
          meId={meId}
          tournamentId={tournamentId}
          tournamentName={tournament.name}
          matchName={matchNoun(sheetNode.round, totalRounds, sheetNode.slot)}
          nameOf={(id) => nameOf(id, 'TBD')}
          candidates={candidatesFor(sheetNode)}
          asked={myAskFor(sheetNode)?.toPlayer ?? null}
          thirdPlaceNext={sheetNode.round === totalRounds - 1 && nodes.some((n) => isThirdPlace(n, totalRounds))}
          onDismiss={closeSheet}
          onDone={sheetDone}
        />
      )}
      {sheet?.kind === 'manage' && sheetNode && canManage(sheetNode) && (
        <ManageMatchSheet
          node={sheetNode}
          tournamentName={tournament.name}
          bestOf={tournament.bestOf}
          roundName={roundLabel(sheetNode.round, totalRounds, sheetNode.slot)}
          table={table}
          nameOf={(id) => nameOf(id, '?')}
          matchName={matchNoun(sheetNode.round, totalRounds, sheetNode.slot)}
          candidates={candidatesFor(sheetNode)}
          onRecord={() => {
            setSheet(null);
            onNodePress(sheetNode);
          }}
          onDismiss={closeSheet}
          onDone={sheetDone}
        />
      )}
    </SafeAreaView>
  );
}

function createStyles(colors: Colors, dark = false) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg, paddingBottom: spacing.xl },
    hero: {
      backgroundColor: colors.surface,
      borderRadius: radius.lg,
      borderWidth: 1,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
      marginBottom: spacing.md,
    },
    heroLabel: {
      color: colors.textMuted,
      fontSize: 13,
      fontWeight: '600',
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      textAlign: 'center',
    },
    heroMeta: { color: colors.textMuted, fontSize: 13, textAlign: 'center' },
    card: {
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      padding: spacing.md,
      gap: spacing.sm,
      marginBottom: spacing.md,
    },
    cardHighlight: { borderColor: colors.primary },
    cardWarning: { borderColor: colors.danger },
    centerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
    cardTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
    cardKicker: {
      color: colors.textMuted,
      fontSize: 12,
      fontWeight: '600',
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    versus: { color: colors.text, fontSize: 22, fontWeight: '800' },
    when: { color: colors.text, fontSize: 16, fontWeight: '700' },
    whenOverdue: { color: colors.danger },
    flexibleNote: { color: colors.textMuted, fontSize: 13, lineHeight: 18, marginTop: 2 },
    proposal: {
      backgroundColor: colors.surfaceAlt,
      borderRadius: radius.sm,
      padding: spacing.md - 4,
      gap: spacing.sm,
    },
    proposalText: { color: colors.text, fontSize: 15, lineHeight: 21 },
    strong: { fontWeight: '700' },
    lateRow: {
      flexDirection: 'row',
      alignItems: 'center',
      borderTopWidth: 1,
      borderTopColor: colors.border,
      paddingTop: spacing.sm,
    },
    lateName: { color: colors.text, fontSize: 15, fontWeight: '600' },
    lateMeta: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
    scheduleHint: { color: colors.textMuted, fontSize: 13, lineHeight: 19, marginBottom: spacing.xs },
    // "Can't play?" (0037): quiet, under the match's own buttons.
    leaveLink: { alignSelf: 'center', paddingVertical: spacing.xs, paddingHorizontal: spacing.md },
    leaveLinkText: { color: colors.textMuted, fontSize: 14, fontWeight: '600', textDecorationLine: 'underline' },
    swaps: { gap: spacing.xs, marginTop: spacing.sm },
    swapText: { color: colors.textMuted, fontSize: 13, lineHeight: 19 },
    dateField: { flex: 1, gap: spacing.xs },
    fieldLabel: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
    notice: { color: colors.success, fontSize: 13, fontWeight: '600', marginBottom: spacing.sm },
    cardText: { color: colors.textMuted, fontSize: 14, lineHeight: 20 },
    cardNote: { color: colors.textMuted, fontSize: 13 },
    paceLine: { color: colors.text, fontSize: 15, lineHeight: 21 },
    approachLine: { color: colors.textMuted, fontSize: 14, lineHeight: 20 },
    upcoming: {
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.md,
    },
    upRow: { paddingVertical: spacing.sm + 2, gap: 2 },
    upDivider: { borderTopWidth: 1, borderTopColor: colors.border },
    upTitle: { color: colors.text, fontSize: 15, lineHeight: 21 },
    upTime: { color: colors.text, fontSize: 14, fontWeight: '600' },
    upChoice: { color: colors.textMuted, fontSize: 13, lineHeight: 18 },
    upAdmin: { color: colors.text, fontSize: 13, lineHeight: 18, fontWeight: '600', marginTop: 2 },
    upAdminTag: { color: colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 0.4 },
    potLine: { color: colors.text, fontSize: 16 },
    potStrong: { color: colors.primary, fontWeight: '800' },
    reschedule: { gap: spacing.sm },
    buttonRow: { flexDirection: 'row', gap: spacing.sm },
    button: {
      backgroundColor: colors.primary,
      borderRadius: radius.md,
      paddingVertical: 12,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 46,
    },
    buttonSecondary: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
    buttonDanger: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.danger },
    buttonDisabled: { opacity: 0.45 },
    buttonText: { color: colors.primaryText, fontSize: 15, fontWeight: '700' },
    buttonTextSecondary: { color: colors.text },
    buttonTextDanger: { color: colors.danger },
    actionError: { color: colors.danger, fontSize: 14, marginBottom: spacing.sm },
    sectionLabel: {
      color: colors.textMuted,
      fontSize: 13,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginTop: spacing.md,
      marginBottom: spacing.sm,
    },
    sectionRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      marginTop: spacing.md,
      marginBottom: spacing.sm,
    },
    sectionLabelInRow: { marginTop: 0, marginBottom: 0 },
    live: { color: colors.success, fontSize: 12, fontWeight: '600' },
    hero2: {
      backgroundColor: dark ? '#2A2019' : '#FFF8EE',
      borderColor: dark ? '#6B4A2E' : '#E7B98C',
      borderWidth: 1,
      borderRadius: radius.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.md,
      paddingHorizontal: spacing.md,
      alignItems: 'center',
      overflow: 'hidden',
      marginBottom: spacing.xs,
    },
    // A winter tournament's (TournamentArt's artTheme): cool instead of warm.
    hero2Winter: {
      backgroundColor: dark ? '#18212B' : '#F5F9FF',
      borderColor: dark ? '#34506B' : '#B7D3EE',
    },
    heroBurst: { position: 'absolute', top: -96, left: '50%', marginLeft: -200 },
    heroKicker: {
      color: dark ? colors.textMuted : '#765F61',
      fontSize: 12,
      fontWeight: '700',
      textTransform: 'uppercase',
      letterSpacing: 0.6,
      marginTop: spacing.xs,
    },
    heroName: { color: colors.text, fontSize: 28, fontWeight: '800', textAlign: 'center' },
    heroLine: { color: dark ? colors.textMuted : '#765F61', fontSize: 14, textAlign: 'center', marginTop: 2 },
    prizes: { marginBottom: spacing.md },
    // Centered on the trophy: kicker (about 28 px from the top) plus half the trophy's 155.
    prizesBurst: { position: 'absolute', top: -64, left: '50%', marginLeft: -170 },
    prizesKicker: { marginTop: 0, marginBottom: spacing.xs },
    prizeRow: { flexDirection: 'row', alignItems: 'flex-start', alignSelf: 'stretch', justifyContent: 'center' },
    prizeSide: { flex: 1, alignItems: 'center' },
    prizeMain: { width: 136, alignItems: 'center' },
    // As tall as the trophy, so the medals stand on the same line as its base.
    prizeArt: { height: 155, justifyContent: 'flex-end', alignItems: 'center' },
    prizeLabel: {
      color: dark ? colors.textMuted : '#765F61',
      fontSize: 12,
      fontWeight: '700',
      textAlign: 'center',
      marginTop: spacing.xs,
    },
    prizeLabelMain: { color: colors.text },
    podium: {
      backgroundColor: colors.surface,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: spacing.md,
    },
    podiumRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md - 2, paddingVertical: 10 },
    podiumDivider: { borderTopWidth: 1, borderTopColor: colors.border },
    podiumArt: { width: 36, alignItems: 'center' },
    podiumPlace: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
    podiumName: { color: colors.text, fontSize: 16, fontWeight: '700' },
    record: { color: colors.primary, fontWeight: '600', marginLeft: spacing.md },
    error: { color: colors.danger, padding: spacing.lg },
  });
}
