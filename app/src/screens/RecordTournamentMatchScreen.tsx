import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { MatchScoreForm } from '@/components/MatchScoreForm';
import { PaceSheet } from '@/components/MatchSheets';
import { useBadges } from '@/context/BadgesContext';
import type { RawGameInput } from '@/lib/matches';
import { showAlert } from '@/lib/platformAlert';
import { clubDay, paceDays } from '@/lib/schedule';
import { hasNextMatch, recordTournamentMatch, type Pace } from '@/lib/tournaments';
import type { TournamentsStackScreenProps } from '@/navigation/types';
import { spacing, useTheme, type Colors } from '@/theme';

// Recording a tournament match the way a normal one is recorded
// (MatchScoreForm): first the overall score, the games each player won, which
// has to fit the tournament's format (a best of 5: 3–0, 3–1 or 3–2); then the
// points of each of those games, one row per game. Your own match shows you
// first; the organizer recording someone else's sees them as the bracket has
// them. Either way the server gets them from the bracket's first player's side.
export function RecordTournamentMatchScreen({
  route,
  navigation,
}: TournamentsStackScreenProps<'RecordTournamentMatch'>) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { tournamentMatchId, playerAName, playerBName, bestOf, round, totalRounds, mySide, askPace } = route.params;
  const { refresh: refreshBadges } = useBadges();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A result that takes you to another match: when you'd like to play it (0034).
  const [nextAsk, setNextAsk] = useState<{ games: RawGameInput[]; won: boolean } | null>(null);

  const mine = mySide === 'a' || mySide === 'b';
  const left = mine ? 'You' : playerAName;
  const right = mine ? (mySide === 'a' ? playerBName : playerAName) : playerBName;
  const needed = Math.floor(bestOf / 2) + 1;
  const fits = needed === 1 ? '1–0' : `${needed}–0 to ${needed}–${needed - 1}`;

  // The form's left column is you (or the bracket's first player): back to
  // the bracket's sides for the server.
  const toBracket = (games: RawGameInput[]): RawGameInput[] =>
    mySide === 'b' ? games.map((g) => ({ score_a: g.score_b, score_b: g.score_a })) : games;

  async function onSubmit(formGames: RawGameInput[]) {
    setError(null);
    const games = toBracket(formGames);
    if (askPace && mine && round && totalRounds) {
      const leftWins = formGames.filter((g) => g.score_a > g.score_b).length;
      const won = leftWins > formGames.length - leftWins;
      if (hasNextMatch(won, round, totalRounds)) {
        setNextAsk({ games, won });
        return;
      }
    }
    await send(games);
  }

  async function send(games: RawGameInput[], pace?: Pace) {
    setSubmitting(true);
    try {
      const recorded = await recordTournamentMatch({ tournamentMatchId, games, ...(pace ? { pace } : {}) });
      if (recorded.status === 'pending') {
        // A player's result counts once their opponent confirms it (0028).
        showAlert(
          'Sent to confirm',
          `${recorded.waitingFor ?? 'Your opponent'} has to confirm the score before it counts. They've been told.`,
        );
      } else {
        refreshBadges(); // the organizer's result counts now, and can move tiers
      }
      navigation.goBack();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to record match');
      if (pace) throw e; // shown in the sheet
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SafeAreaView style={styles.container} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.matchup}>
          <Text style={styles.side} numberOfLines={1}>
            {left}
          </Text>
          <Text style={styles.vs}>vs</Text>
          <Text style={styles.side} numberOfLines={1}>
            {right}
          </Text>
        </View>
        <Text style={styles.format}>Best of {bestOf}</Text>

        <MatchScoreForm
          firstStep={1}
          sideA={left}
          sideB={right}
          winnerA={mine ? 'You won' : `${left} won`}
          bestOf={bestOf}
          hint={`Best of ${bestOf}: the first to win ${needed} ${needed === 1 ? 'game' : 'games'} takes the match. How many games did ${mine ? 'each of you' : 'each of them'} win? ${fits}.`}
          submitting={submitting}
          submitError={error}
          onSubmit={onSubmit}
          submitLabel="Record result"
        />
      </ScrollView>
      {nextAsk && (
        <PaceSheet
          title={
            nextAsk.won ? 'You won! When do you want to play your next match?' : 'When do you want to play for third place?'
          }
          subtitle="Your opponent confirms the result, then your next match gets its time."
          days={paceDays(clubDay(Date.now()), bestOf)}
          bestOf={bestOf}
          table={[]}
          confirmLabel="Record result"
          onDismiss={() => setNextAsk(null)}
          onConfirm={async (pace) => {
            await send(nextAsk.games, pace);
          }}
        />
      )}
    </SafeAreaView>
  );
}

function createStyles(colors: Colors) {
  return StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg },
    matchup: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', marginTop: spacing.md },
    side: { color: colors.text, fontSize: 18, fontWeight: '700', flex: 1, textAlign: 'center' },
    vs: { color: colors.textMuted, marginHorizontal: spacing.sm },
    format: { color: colors.textMuted, fontSize: 13, textAlign: 'center', marginTop: spacing.xs, marginBottom: spacing.sm },
  });
}
