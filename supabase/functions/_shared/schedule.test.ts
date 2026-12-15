// Run with: deno test supabase/functions/_shared
import { assert, assertEquals } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2';

import type { PushMessage } from './messages.ts';
import {
  ADMIN_ACTIONS,
  announceDecidedAsks,
  announceOverdue,
  announceSchedules,
  announceWithdrawals,
  asksIn,
  parsePace,
  parseScheduleRequest,
} from './schedule.ts';

type Row = Record<string, unknown>;
type Note = { playerId: string; message: PushMessage };

// Just enough of the Supabase client for schedule.ts: filtered selects and
// updates (an update with .select() returns the rows it changed).
function fakeDb(tables: Record<string, Row[]>, failOn?: string) {
  const client = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let patch: Row | null = null;
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      const run = () => {
        if (table === failOn) return { data: null, error: { message: 'down' } };
        const hit = rows();
        if (patch) for (const r of hit) Object.assign(r, patch);
        return { data: hit, error: null };
      };
      const query = {
        select: () => query,
        update: (p: Row) => ((patch = p), query),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), query),
        in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), query),
        lt: (c: string, v: string) => (filters.push((r) => typeof r[c] === 'string' && (r[c] as string) < v), query),
        not: (c: string, _op: string, _v: unknown) => (filters.push((r) => r[c] !== null && r[c] !== undefined), query),
        single: () => Promise.resolve({ data: run().data?.[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => unknown) => resolve(run()),
      };
      return query;
    },
  };
  return client as unknown as SupabaseClient;
}

const players = [
  { id: 'ana', display_name: 'Ana' },
  { id: 'ben', display_name: 'Ben' },
  { id: 'cris', display_name: 'Cris' },
  { id: 'dan', display_name: 'Dan' },
];
const match = (id: string, round: number, a: string, b: string, at: string | null, announced: boolean, extra: Row = {}) => ({
  id,
  tournament_id: 't1',
  round,
  player_a: a,
  player_b: b,
  status: 'ready',
  scheduled_at: at,
  schedule_announced: announced,
  overdue_notified: false,
  ...extra,
});

Deno.test('the app\'s requests: what each action needs', () => {
  assertEquals(parseScheduleRequest({ action: 'propose', tournamentMatchId: 'm1', at: '2026-11-16T12:00:00+02:00' }), {
    ok: true,
    value: { action: 'propose', matchId: 'm1', at: '2026-11-16T10:00:00.000Z' },
  });
  assertEquals(parseScheduleRequest({ action: 'propose', tournamentMatchId: 'm1', at: 'soon' }), { ok: false, error: 'Pick a day and a time' });
  assertEquals(parseScheduleRequest({ action: 'accept', tournamentMatchId: ' m1 ' }), { ok: true, value: { action: 'accept', matchId: 'm1' } });
  assertEquals(parseScheduleRequest({ action: 'decline' }), { ok: false, error: 'tournamentMatchId is required' });
  assertEquals(parseScheduleRequest({ action: 'walkover', tournamentMatchId: 'm1' }), { ok: false, error: 'Who goes through?' });
  assertEquals(parseScheduleRequest({ action: 'dates', tournamentId: 't1', round: 2, startsOn: '2026-11-17', endsOn: '2026-11-18' }), {
    ok: true,
    value: { action: 'dates', tournamentId: 't1', round: 2, startsOn: '2026-11-17', endsOn: '2026-11-18' },
  });
  assertEquals(parseScheduleRequest({ action: 'dates', tournamentId: 't1', round: 0, startsOn: '2026-11-17', endsOn: '2026-11-18' }).ok, false);
  assertEquals(parseScheduleRequest({ action: 'dates', tournamentId: 't1', round: 1, startsOn: '17/11', endsOn: '2026-11-18' }), {
    ok: false,
    error: 'Pick the first and last day',
  });
  assertEquals(parseScheduleRequest({ action: 'nap', tournamentMatchId: 'm1' }).ok, false);
});

Deno.test('replacing a player (0036): who goes out, who comes in, an admin\'s call', () => {
  assertEquals(parseScheduleRequest({ action: 'replace', tournamentMatchId: 'm1', outId: ' p2 ', inId: 'p3' }), {
    ok: true,
    value: { action: 'replace', matchId: 'm1', outId: 'p2', inId: 'p3' },
  });
  assertEquals(parseScheduleRequest({ action: 'replace', tournamentMatchId: 'm1', inId: 'p3' }), { ok: false, error: "Who can't play?" });
  assertEquals(parseScheduleRequest({ action: 'replace', tournamentMatchId: 'm1', outId: 'p2', inId: '' }), {
    ok: false,
    error: 'Who takes their place?',
  });
  assertEquals(parseScheduleRequest({ action: 'replace', outId: 'p2', inId: 'p3' }), { ok: false, error: 'tournamentMatchId is required' });
  assertEquals((ADMIN_ACTIONS as readonly string[]).includes('replace'), true);
});

Deno.test('leaving a tournament (0037): withdraw, or ask someone to take your place', () => {
  assertEquals(parseScheduleRequest({ action: 'forfeit', tournamentId: ' t1 ' }), { ok: true, value: { action: 'forfeit', tournamentId: 't1' } });
  assertEquals(parseScheduleRequest({ action: 'forfeit', tournamentMatchId: 'm1' }), { ok: false, error: 'tournamentId is required' });
  assertEquals(parseScheduleRequest({ action: 'offer_place', tournamentMatchId: 'm1', toId: 'p3' }), {
    ok: true,
    value: { action: 'offer_place', matchId: 'm1', toId: 'p3' },
  });
  assertEquals(parseScheduleRequest({ action: 'offer_place', tournamentMatchId: 'm1' }), { ok: false, error: 'Who takes your place?' });
  assertEquals(parseScheduleRequest({ action: 'cancel_place', tournamentMatchId: 'm1' }), {
    ok: true,
    value: { action: 'cancel_place', matchId: 'm1' },
  });
  assertEquals(parseScheduleRequest({ action: 'accept_place', tournamentMatchId: 'm1', fromId: 'p2' }), {
    ok: true,
    value: { action: 'accept_place', matchId: 'm1', fromId: 'p2' },
  });
  assertEquals(parseScheduleRequest({ action: 'decline_place', tournamentMatchId: 'm1', fromId: ' ' }), { ok: false, error: 'Whose ask?' });
  assertEquals(parseScheduleRequest({ action: 'accept_place', fromId: 'p2' }), { ok: false, error: 'tournamentMatchId is required' });
  // Every player's own call, not an admin's.
  for (const action of ['forfeit', 'offer_place', 'cancel_place', 'accept_place', 'decline_place']) {
    assertEquals((ADMIN_ACTIONS as readonly string[]).includes(action), false, action);
  }
});

Deno.test('a walkover because the opponent withdrew (0037): told to the player who goes through, once', async () => {
  const done = (id: string, round: number, slot: number, a: string, b: string, winner: string | null, announced: boolean) => ({
    ...match(id, round, a, b, null, true),
    slot,
    status: 'completed',
    winner_id: winner,
    withdrawal_announced: announced,
  });
  const tables = {
    tournaments: [{ id: 't1', name: 'Last Serve of 2026', size: 8 }],
    players,
    tournament_matches: [
      done('m1', 1, 0, 'ana', 'ben', 'ben', false), // Ana withdrew from her quarterfinal
      done('m2', 2, 0, 'ben', 'cris', 'ben', true), // told already
      done('m3', 3, 1, 'cris', 'dan', null, false), // both withdrew: nobody to tell
      done('m4', 3, 0, 'ben', 'dan', 'dan', false), // Ben withdrew from the final
    ],
  };
  const db = fakeDb(tables);
  const sent: Note[] = [];
  const send = (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve());
  assertEquals(await announceWithdrawals(db, 't1', send), ['ben', 'dan']);
  assertEquals(sent.map((n) => [n.playerId, n.message.title, n.message.body]), [
    ['ben', 'Last Serve of 2026: you go through', 'Ana withdrew from the tournament: your quarterfinal is a walkover to you.'],
    ['dan', 'Last Serve of 2026: walkover to you', 'Ben withdrew from the tournament: your final is a walkover to you.'],
  ]);
  assert(tables.tournament_matches.every((m) => m.withdrawal_announced), 'all claimed');
  assertEquals(await announceWithdrawals(db, 't1', send), []);
  assertEquals(sent.length, 2, 'once');
  // Never throws.
  assertEquals(await announceWithdrawals(fakeDb(tables, 'tournament_matches'), 't1', send), []);
});

Deno.test('an ask to take a place whose match was decided (0037): the player asked is told it is off', async () => {
  const tables = {
    tournaments: [{ id: 't1', name: 'Last Serve of 2026', size: 8 }],
    players,
    tournament_matches: [
      { ...match('m1', 2, 'ana', 'ben', null, true), slot: 0, status: 'completed' }, // played after all
      { ...match('m2', 2, 'cris', 'dan', null, true), slot: 1 }, // still to play
      { ...match('m3', 3, 'ben', 'dan', null, true), slot: 1, status: 'completed' }, // third place: a walkover
    ],
    tournament_place_offers: [
      { match_id: 'm2', tournament_id: 't1', from_player: 'cris', to_player: 'ana' },
      { match_id: 'x9', tournament_id: 't2', from_player: 'ben', to_player: 'ana' },
    ],
  };
  const before = [
    { match_id: 'm1', from_player: 'ana', to_player: 'dan' },
    { match_id: 'm2', from_player: 'cris', to_player: 'ana' },
    { match_id: 'm3', from_player: 'ben', to_player: 'cris' },
  ];
  const sent: Note[] = [];
  const send = (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve());
  assertEquals(await announceDecidedAsks(fakeDb(tables), 't1', before, send), ['dan', 'cris']);
  assertEquals(sent.map((n) => [n.playerId, n.message.title, n.message.body]), [
    ['dan', "Last Serve of 2026: Ana's ask is off", "You don't need to take Ana's place in the semifinal any more."],
    ['cris', "Last Serve of 2026: Ben's ask is off", "You don't need to take Ben's place in the third-place match any more."],
  ]);
  // Nothing asked before: nothing to read or tell. And it never throws.
  assertEquals(await announceDecidedAsks(fakeDb(tables, 'tournament_matches'), 't1', [], send), []);
  assertEquals(await announceDecidedAsks(fakeDb(tables, 'tournament_matches'), 't1', before, send), []);
  assertEquals(sent.length, 2);

  // The open asks, read before a change: the tournament's own; none when they can't be read.
  assertEquals((await asksIn(fakeDb(tables), 't1')).map((o) => [o.match_id, o.from_player, o.to_player]), [['m2', 'cris', 'ana']]);
  assertEquals(await asksIn(fakeDb(tables, 'tournament_place_offers'), 't1'), []);
});

Deno.test('choosing when to play (0034): a time, or as soon as possible', () => {
  assertEquals(parseScheduleRequest({ action: 'pace', tournamentId: 't1', round: 2, at: '2026-12-15T13:00:00+02:00' }), {
    ok: true,
    value: { action: 'pace', tournamentId: 't1', round: 2, at: '2026-12-15T11:00:00.000Z' },
  });
  assertEquals(parseScheduleRequest({ action: 'pace', tournamentId: 't1', round: null, at: null }), {
    ok: true,
    value: { action: 'pace', tournamentId: 't1', round: null, at: null },
  });
  assertEquals(parseScheduleRequest({ action: 'pace', tournamentId: 't1' }), {
    ok: true,
    value: { action: 'pace', tournamentId: 't1', round: null, at: null },
  });
  assertEquals(parseScheduleRequest({ action: 'pace', tournamentId: 't1', round: 0, at: null }), { ok: false, error: 'Which match?' });
  assertEquals(parseScheduleRequest({ action: 'pace', tournamentId: 't1', round: 1, at: 'later' }), { ok: false, error: 'Pick a day and a time' });
  assertEquals(parseScheduleRequest({ action: 'pace', round: 1 }), { ok: false, error: 'tournamentId is required' });

  assertEquals(parsePace(undefined), null);
  assertEquals(parsePace({}), { at: null });
  assertEquals(parsePace({ at: null }), { at: null });
  assertEquals(parsePace({ at: '2026-12-15T13:00:00+02:00' }), { at: '2026-12-15T11:00:00.000Z' });
  assertEquals(parsePace({ at: 'tomorrow' }), 'bad');
  assertEquals(parsePace('soon'), 'bad');
});

Deno.test('a time asked for from the players\' wishes: told to the player asked, once', async () => {
  const tables = {
    tournaments: [{ id: 't1', name: 'Last Serve of 2026', size: 8 }],
    players,
    tournament_matches: [
      match('m1', 1, 'ana', 'ben', null, true, { proposed_at: '2026-12-15T11:00:00Z', proposed_by: 'ben', proposal_announced: false }),
      match('m2', 1, 'cris', 'dan', null, true, { proposed_at: '2026-12-16T12:00:00Z', proposed_by: 'cris', proposal_announced: true }),
    ],
  };
  const db = fakeDb(tables);
  const sent: Note[] = [];
  const send = (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve());
  await announceSchedules(db, 't1', {}, send);
  assertEquals(sent.map((n) => [n.playerId, n.message.title, n.message.body]), [
    ['ana', 'Ben would like to play your quarterfinal', 'On Tue 15 Dec, 13:00. Open Last Serve of 2026 to accept or suggest another time.'],
  ]);
  assertEquals((tables.tournament_matches[0] as Row).proposal_announced, true);
  await announceSchedules(db, 't1', {}, send);
  assertEquals(sent.length, 1, 'once');
});

Deno.test('new match times are told to both players, once', async () => {
  const tables = {
    tournaments: [{ id: 't1', name: 'Winter Cup', size: 8 }],
    players,
    tournament_matches: [
      match('m1', 2, 'ana', 'ben', '2026-11-17T09:00:00Z', false),
      match('m2', 2, 'cris', 'dan', '2026-11-17T09:30:00Z', true), // already told
      match('m3', 3, 'ana', 'cris', null, false), // no time yet
    ],
  };
  const db = fakeDb(tables);
  const sent: Note[] = [];
  const send = (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve());
  await announceSchedules(db, 't1', {}, send);
  assertEquals(sent.map((n) => [n.playerId, n.message.title, n.message.body]), [
    ['ana', 'Winter Cup: your semifinal', "You play Ben on Tue 17 Nov, 11:00, or earlier if you're both ready and the table's free. Can't make it? Propose another time."],
    ['ben', 'Winter Cup: your semifinal', "You play Ana on Tue 17 Nov, 11:00, or earlier if you're both ready and the table's free. Can't make it? Propose another time."],
  ]);
  assertEquals(tables.tournament_matches[0].schedule_announced, true);

  // Told already: nothing more.
  await announceSchedules(db, 't1', {}, send);
  assertEquals(sent.length, 2);

  // A moved time, with the player who accepted it left out.
  tables.tournament_matches[1].schedule_announced = false;
  await announceSchedules(db, 't1', { skip: 'cris', moved: true }, send);
  assertEquals(sent.slice(2).map((n) => [n.playerId, n.message.title, n.message.body]), [
    ['dan', 'Winter Cup: your semifinal moved', 'You play Cris on Tue 17 Nov, 11:30 now.'],
  ]);

  // A database failure is logged, never thrown.
  tables.tournament_matches[0].schedule_announced = false;
  await announceSchedules(fakeDb(tables, 'tournament_matches'), 't1', {}, () => Promise.reject(new Error('not reached')));
});

Deno.test('matches not played by the day after their date: every admin is told, once', async () => {
  const now = new Date('2026-11-18T08:00:00Z'); // Wednesday 10:00 in Bucharest
  const tables = {
    admins: [{ player_id: 'dan' }, { player_id: 'cris' }],
    tournaments: [{ id: 't1', name: 'Winter Cup', size: 8 }],
    players,
    tournament_matches: [
      match('m1', 1, 'ana', 'ben', '2026-11-16T09:00:00Z', true), // Monday: overdue
      match('m2', 1, 'cris', 'dan', '2026-11-17T15:00:00Z', true), // yesterday 17:00: overdue
      match('m3', 1, 'ana', 'dan', '2026-11-18T07:00:00Z', true), // today: not yet
      match('m4', 1, 'ben', 'cris', '2026-11-16T09:30:00Z', true, { status: 'completed' }), // played
    ],
  };
  const sent: Note[] = [];
  const send = (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve());
  await announceOverdue(fakeDb(tables), now, send);
  assertEquals(sent.map((n) => n.playerId), ['dan', 'cris', 'dan', 'cris']);
  assertEquals(sent[0].message.title, "Winter Cup: a match wasn't played");
  assertEquals(sent[0].message.body, 'Ana v Ben (quarterfinal) was due Mon 16 Nov, 11:00. Record the result or give a walkover.');
  assertEquals(sent[2].message.body, 'Cris v Dan (quarterfinal) was due Tue 17 Nov, 17:00. Record the result or give a walkover.');
  assert(tables.tournament_matches.slice(0, 2).every((m) => m.overdue_notified));
  assertEquals(tables.tournament_matches[2].overdue_notified, false);

  await announceOverdue(fakeDb(tables), now, send);
  assertEquals(sent.length, 4, 'told once');
});

Deno.test('an overdue match with a result one player recorded: the admins hear who is still to confirm it', async () => {
  const now = new Date('2026-11-18T08:00:00Z');
  const tables = {
    admins: [{ player_id: 'dan' }],
    tournaments: [{ id: 't1', name: 'Winter Cup', size: 4 }],
    players,
    matches: [{ id: 'r1', created_by: 'ben' }],
    tournament_matches: [match('m1', 1, 'ana', 'ben', '2026-11-16T09:00:00Z', true, { pending_match_id: 'r1' })],
  };
  const sent: Note[] = [];
  await announceOverdue(fakeDb(tables), now, (_: SupabaseClient, notes: Note[]) => (sent.push(...notes), Promise.resolve()));
  assertEquals(sent.length, 1);
  assertEquals(sent[0].message.title, "Winter Cup: a result isn't confirmed");
  assertEquals(
    sent[0].message.body,
    "Ben recorded Ana v Ben (semifinal, due Mon 16 Nov, 11:00) and Ana hasn't confirmed it. Record the result to settle it, or give a walkover.",
  );
});
