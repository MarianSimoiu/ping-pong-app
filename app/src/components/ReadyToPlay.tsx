import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import { Avatar } from '@/components/Avatar';
import { PlayerLink } from '@/components/PlayerLink';
import { showAlert } from '@/lib/platformAlert';
import { canPing, fetchReadyState, pingPlayers, setReady, type PingResult, type ReadyState } from '@/lib/ready';
import { clubClock } from '@/lib/schedule';
import { radius, spacing, useTheme, type Colors } from '@/theme';

// "Ready to play" on Home (lib/ready.ts): your switch for today, who else is
// ready (each with Ping, and Ping everyone), and who pinged you today.

export type Ready = ReturnType<typeof useReady>;

// Your status and who's ready. `load(playerId)` once the player is known;
// switching and pinging reload it.
export function useReady() {
  const playerId = useRef<string | null>(null);
  const [state, setState] = useState<ReadyState | null>(null);
  const [busy, setBusy] = useState(false);
  const [pinging, setPinging] = useState<string | null>(null); // a player's id, or 'all'
  const [note, setNote] = useState<string | null>(null); // how the last ping went

  const load = useCallback(async (id?: string) => {
    // Called with the player on each visit to Home: last visit's note goes.
    if (id) {
      playerId.current = id;
      setNote(null);
    }
    if (!playerId.current) return;
    try {
      setState(await fetchReadyState(playerId.current));
    } catch {
      // Keeps what it showed; the next visit tries again.
    }
  }, []);

  const toggle = useCallback(
    async (on: boolean) => {
      setBusy(true);
      setNote(null);
      try {
        await setReady(on);
        await load();
      } catch (e) {
        showAlert('Couldn’t change it', e instanceof Error ? e.message : 'Something went wrong');
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const ping = useCallback(
    async (players: { playerId: string; name: string }[], key: string) => {
      setPinging(key);
      try {
        const results = await pingPlayers(players.map((p) => p.playerId));
        setNote(pingNote(results, players));
        await load();
      } catch (e) {
        showAlert('Couldn’t ping', e instanceof Error ? e.message : 'Something went wrong');
      } finally {
        setPinging(null);
      }
    },
    [load],
  );

  const readyIds = useMemo(
    () => new Set([...(state?.others.map((p) => p.playerId) ?? []), ...(state?.meSince && playerId.current ? [playerId.current] : [])]),
    [state],
  );

  return { state, busy, pinging, note, load, toggle, ping, readyIds };
}

const names = (list: string[]) =>
  list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;

// "Pinged Ana: she gets a notification." and the like.
function pingNote(results: PingResult[], players: { playerId: string; name: string }[]): string {
  const nameOf = (id: string) => players.find((p) => p.playerId === id)?.name ?? 'Someone';
  const pinged = results.filter((r) => r.pinged);
  const told = pinged.filter((r) => r.notified).map((r) => nameOf(r.playerId));
  const inApp = pinged.filter((r) => !r.notified).map((r) => nameOf(r.playerId));
  const recently = results.filter((r) => r.reason === 'pinged recently').map((r) => nameOf(r.playerId));
  const notReady = results.filter((r) => r.reason === 'not ready').map((r) => nameOf(r.playerId));
  const parts: string[] = [];
  if (told.length) parts.push(`${names(told)} ${told.length === 1 ? 'gets' : 'get'} a notification.`);
  if (inApp.length) {
    parts.push(`${names(inApp)} ${inApp.length === 1 ? 'has' : 'have'} notifications off: they’ll see it in the app.`);
  }
  if (recently.length) parts.push(`You pinged ${names(recently)} less than 30 minutes ago.`);
  if (notReady.length) parts.push(`${names(notReady)} ${notReady.length === 1 ? 'isn’t' : 'aren’t'} ready any more.`);
  return parts.length ? `${pinged.length ? '📣 ' : ''}${parts.join(' ')}` : 'Nobody to ping.';
}

// "12 min ago", or the time for anything older than an hour.
function ago(at: string, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  return `at ${clubClock(at)}`;
}

export function ReadyCard({ r, challengeIds }: { r: Ready; challengeIds: Set<string> }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const s = r.state;
  if (!s) return null;
  const me = s.meSince !== null;
  const pingable = s.others.filter((p) => canPing(s, p.playerId));

  return (
    <View style={styles.card} testID="ready-card">
      <View style={styles.header}>
        <Text style={styles.title}>🏓 Ready to play</Text>
        <Switch
          value={me}
          onValueChange={r.toggle}
          disabled={r.busy}
          accessibilityLabel="Ready to play today"
          trackColor={{ false: colors.border, true: colors.success }}
          thumbColor={colors.surface}
        />
      </View>
      <Text style={styles.status}>
        {me
          ? `You’re ready since ${clubClock(s.meSince!)} · it switches off at midnight`
          : 'Switch on to let others know you can play today. It switches off at midnight.'}
      </Text>

      {s.pingsToMe.slice(0, 3).map((p) => (
        <Text key={`${p.fromId}-${p.at}`} style={styles.pinged}>
          📣 {p.name} wants to play · {ago(p.at)}
        </Text>
      ))}

      {s.others.length === 0 ? (
        <Text style={styles.empty}>{me ? 'Nobody else is ready yet today.' : 'Nobody is ready yet today.'}</Text>
      ) : (
        <>
          <Text style={styles.sectionLabel}>Ready now · {s.others.length}</Text>
          {s.others.map((p) => {
            const can = canPing(s, p.playerId);
            return (
              <View key={p.playerId} style={styles.row}>
                <PlayerLink playerId={p.playerId} name={p.name} style={styles.who}>
                  <Avatar uri={p.avatarUrl} name={p.name} size={28} playerId={p.playerId} />
                  <View style={styles.whoText}>
                    <Text style={styles.name} numberOfLines={1}>
                      {p.name}
                      {challengeIds.has(p.playerId) ? ' ⚡' : ''}
                    </Text>
                    <Text style={styles.since} numberOfLines={1}>
                      {p.rating !== null ? `${Math.round(p.rating)} · ` : ''}since {clubClock(p.since)}
                    </Text>
                  </View>
                </PlayerLink>
                {can ? (
                  <Pressable
                    style={[styles.ping, r.pinging !== null && styles.dim]}
                    onPress={() => r.ping([p], p.playerId)}
                    disabled={r.pinging !== null}
                    accessibilityRole="button"
                    accessibilityLabel={`Ping ${p.name} to play`}
                  >
                    {r.pinging === p.playerId ? (
                      <ActivityIndicator size="small" color={colors.primaryText} />
                    ) : (
                      <Text style={styles.pingText}>Ping</Text>
                    )}
                  </Pressable>
                ) : (
                  <Text style={styles.pingedText}>Pinged ✓</Text>
                )}
              </View>
            );
          })}
          {pingable.length >= 2 && (
            <Pressable
              style={[styles.pingAll, r.pinging !== null && styles.dim]}
              onPress={() => r.ping(pingable, 'all')}
              disabled={r.pinging !== null}
              accessibilityRole="button"
            >
              {r.pinging === 'all' ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <Text style={styles.pingAllText}>📣 Ping everyone ready ({pingable.length})</Text>
              )}
            </Pressable>
          )}
        </>
      )}
      {r.note && <Text style={styles.note}>{r.note}</Text>}
    </View>
  );
}

function useStyles() {
  const { colors } = useTheme();
  return useMemo(() => createStyles(colors), [colors]);
}

function createStyles(colors: Colors) {
  return StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: radius.lg,
      padding: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      marginTop: spacing.lg,
    },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md },
    title: { color: colors.text, fontSize: 16, fontWeight: '700', flexShrink: 1 },
    status: { color: colors.textMuted, fontSize: 13, lineHeight: 18, marginTop: spacing.xs },
    pinged: { color: colors.text, fontSize: 13, fontWeight: '600', marginTop: spacing.sm },
    empty: { color: colors.textMuted, fontSize: 13, marginTop: spacing.sm },
    sectionLabel: {
      color: colors.textMuted,
      fontSize: 12,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginTop: spacing.md,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    who: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexShrink: 1 },
    whoText: { flexShrink: 1 },
    name: { color: colors.text, fontSize: 15, fontWeight: '600' },
    since: { color: colors.textMuted, fontSize: 12 },
    ping: {
      backgroundColor: colors.primary,
      borderRadius: radius.sm,
      paddingVertical: spacing.xs + 2,
      paddingHorizontal: spacing.md,
      minWidth: 64,
      alignItems: 'center',
    },
    pingText: { color: colors.primaryText, fontSize: 13, fontWeight: '700' },
    pingedText: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
    pingAll: {
      marginTop: spacing.sm,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: colors.primary,
      paddingVertical: spacing.sm,
      alignItems: 'center',
    },
    pingAllText: { color: colors.primary, fontSize: 14, fontWeight: '700' },
    note: { color: colors.textMuted, fontSize: 12, lineHeight: 17, marginTop: spacing.sm },
    dim: { opacity: 0.5 },
  });
}
