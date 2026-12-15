// Run with:  deno test supabase/functions/_shared

import { assertEquals } from 'jsr:@std/assert@1';

import { generateSingleElim, type BracketNode } from './bracket.ts';
import { computePlacements, placementLabel, placementPoints } from './points.ts';

Deno.test('placementPoints scales by round reached and tier', () => {
  const totalRounds = 3; // 8-player bracket
  assertEquals(placementPoints(null, totalRounds, 1), 100); // champion
  assertEquals(placementPoints(3, totalRounds, 1), 60); // lost the final
  assertEquals(placementPoints(2, totalRounds, 1), 36); // lost the semifinal
  assertEquals(placementPoints(1, totalRounds, 1), 18); // lost the quarterfinal
  // Tier doubles everything.
  assertEquals(placementPoints(null, totalRounds, 2), 200);
  assertEquals(placementPoints(3, totalRounds, 2), 120);
});

Deno.test('placementLabel reads naturally', () => {
  assertEquals(placementLabel(null, 3), 'Champion');
  assertEquals(placementLabel(3, 3), 'Runner-up');
  assertEquals(placementLabel(2, 3), 'Semifinalist');
  assertEquals(placementLabel(1, 3), 'Quarterfinalist');
  assertEquals(placementLabel(2, 3, 'won'), 'Third place');
  assertEquals(placementLabel(2, 3, 'lost'), 'Fourth place');
});

Deno.test('the third-place match: 45 for third, a semifinal\'s 36 for fourth', () => {
  assertEquals(placementPoints(2, 3, 1, 'won'), 45);
  assertEquals(placementPoints(2, 3, 1, 'lost'), 36);
  assertEquals(placementPoints(2, 3, 2, 'won'), 90);
});

// Helper: play out a bracket deterministically (player_a always wins).
function playOut(nodes: BracketNode[], totalRounds: number): BracketNode[] {
  const at = (r: number, s: number) => nodes.find((n) => n.round === r && n.slot === s)!;
  for (let r = 1; r <= totalRounds; r++) {
    for (const n of nodes.filter((x) => x.round === r)) {
      if (n.status === 'completed') continue; // bye already resolved
      if (!n.playerA || !n.playerB) continue;
      n.winner = n.playerA;
      n.status = 'completed';
      if (r < totalRounds) {
        const parent = at(r + 1, Math.floor(n.slot / 2));
        if (n.slot % 2 === 0) parent.playerA = n.playerA;
        else parent.playerB = n.playerA;
        if (parent.playerA && parent.playerB) parent.status = 'ready';
      }
    }
  }
  return nodes;
}

Deno.test('computePlacements over a played-out 4-player bracket', () => {
  const nodes = playOut(generateSingleElim(['p1', 'p2', 'p3', 'p4']), 2);
  const places = computePlacements(nodes, 2);
  const byPlayer = Object.fromEntries(places.map((p) => [p.playerId, p.lostRound]));

  // Seeding pairs: (p1,p4) and (p2,p3); player_a always wins => p1 champion.
  assertEquals(byPlayer['p1'], null); // champion
  assertEquals(byPlayer['p2'], 2); // lost the final (round 2)
  assertEquals(byPlayer['p4'], 1); // lost round 1
  assertEquals(byPlayer['p3'], 1); // lost round 1
  assertEquals(places.length, 4); // everyone placed exactly once
  // The third-place match not played (as in tournaments from before it): no third or fourth.
  assertEquals(places.some((p) => p.thirdPlace), false);
});

Deno.test('computePlacements with the third-place match played', () => {
  const nodes = playOut(generateSingleElim(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']), 3);
  // The semifinal losers (p4 lost to p1, p3 to p2) play for third: as the
  // database seats them, side A from the first semifinal, B from the second.
  const third = nodes.find((n) => n.round === 3 && n.slot === 1)!;
  Object.assign(third, { playerA: 'p4', playerB: 'p3', winner: 'p3', status: 'completed' });
  const places = computePlacements(nodes, 3);
  assertEquals(places.length, 8);
  const of = (id: string) => places.find((p) => p.playerId === id)!;
  const points = (id: string) => placementPoints(of(id).lostRound, 3, 1, of(id).thirdPlace);
  const label = (id: string) => placementLabel(of(id).lostRound, 3, of(id).thirdPlace);
  assertEquals(['p1', 'p2', 'p3', 'p4', 'p5'].map(label), ['Champion', 'Runner-up', 'Third place', 'Fourth place', 'Quarterfinalist']);
  assertEquals(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'].map(points), [100, 60, 45, 36, 18, 18, 18, 18]);
});

// A semifinal (and later the third-place match) where a knocked-out player
// took the seat of one who couldn't play (migration 0036).
Deno.test('computePlacements with a replaced player: out where they left, the new player where they go out last', () => {
  // 8 players; player_a wins every round-1 match: p1, p2, p3, p4 through.
  const nodes = generateSingleElim(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']);
  const at = (r: number, s: number) => nodes.find((n) => n.round === r && n.slot === s)!;
  for (const n of nodes.filter((x) => x.round === 1)) Object.assign(n, { winner: n.playerA, status: 'completed' });
  const qf = nodes.filter((n) => n.round === 1);
  const sf0 = at(2, 0);
  const sf1 = at(2, 1);
  Object.assign(sf0, { playerA: qf[0].playerA, playerB: qf[1].playerA });
  Object.assign(sf1, { playerA: qf[2].playerA, playerB: qf[3].playerA });
  // sf0's first player can't play; the loser of the first quarterfinal takes their seat, and wins it.
  const out = sf0.playerA!;
  const back = qf[0].playerB!;
  Object.assign(sf0, { playerA: back, winner: back, status: 'completed' });
  Object.assign(sf1, { winner: sf1.playerA, status: 'completed' });
  Object.assign(at(3, 0), { playerA: back, playerB: sf1.playerA, winner: sf1.playerA, status: 'completed' });
  Object.assign(at(3, 1), { playerA: sf0.playerB, playerB: sf1.playerB, winner: sf0.playerB, status: 'completed' });
  const places = computePlacements(nodes, 3, [{ playerId: out, round: 2, slot: 0 }]);
  const of = (id: string) => places.find((p) => p.playerId === id)!;
  const label = (id: string) => placementLabel(of(id).lostRound, 3, of(id).thirdPlace);
  assertEquals(places.length, 8, 'everyone placed once');
  assertEquals(label(out), 'Semifinalist', 'out in the semifinal they left');
  assertEquals(placementPoints(of(out).lostRound, 3, 1), 36, 'a semifinal’s points');
  assertEquals(label(back), 'Runner-up', 'lost the final after coming back: where they went out last');
  assertEquals(label(sf1.playerA!), 'Champion');
  assertEquals(label(sf0.playerB!), 'Third place');
  assertEquals(label(sf1.playerB!), 'Fourth place');
});

Deno.test('computePlacements: replaced in the third-place match, and the newcomer from further back', () => {
  const nodes = playOut(generateSingleElim(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']), 3);
  // p4 lost the first semifinal but couldn't play for third place: p5 (out in round 1) took the seat, and lost it.
  const third = nodes.find((n) => n.round === 3 && n.slot === 1)!;
  Object.assign(third, { playerA: 'p5', playerB: 'p3', winner: 'p3', status: 'completed' });
  const places = computePlacements(nodes, 3, [{ playerId: 'p4', round: 3, slot: 1 }]);
  const of = (id: string) => places.find((p) => p.playerId === id)!;
  const label = (id: string) => placementLabel(of(id).lostRound, 3, of(id).thirdPlace);
  const points = (id: string) => placementPoints(of(id).lostRound, 3, 1, of(id).thirdPlace);
  assertEquals(label('p4'), 'Semifinalist', 'the third-place match counts as their semifinal, not the final');
  assertEquals(points('p4'), 36);
  assertEquals(label('p3'), 'Third place');
  assertEquals(label('p5'), 'Fourth place');
  assertEquals(points('p5'), 36, 'a fourth place’s points, not a first round’s');
  assertEquals(label('p1'), 'Champion');
});
