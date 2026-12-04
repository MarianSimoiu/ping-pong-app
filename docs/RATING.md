# How ratings are computed

This document is the source of truth for **how every rating number is produced**.
The formulas here are implemented in
[`supabase/functions/_shared/glicko2.ts`](../supabase/functions/_shared/glicko2.ts),
and the worked numbers below are asserted by
[`glicko2.test.ts`](../supabase/functions/_shared/glicko2.test.ts) — so the code
and this doc can't drift apart. All rating math runs **server-side** in Edge
Functions (`confirm-match` when the opponent confirms a match, casual or
tournament; `submit-tournament-match` for a tournament result the organizer
records); clients never compute or write ratings.

Each player has **two numbers**:

1. A **skill rating** (Glicko-2) — updated after every match. *This document.*
2. **Season points** (WTA-style tournament points) — added in Phase 5; see the
   "Season points" section at the end for the intended design.

---

## 1. Skill rating: Glicko-2

Glicko-2 is an improved Elo. Besides the familiar **rating** (starts at **1500**),
each player carries:

- **RD** (rating deviation, starts at **350**) — how *uncertain* we are about the
  rating. Low RD = well-established; high RD = unproven. Shown in the app as `± RD`.
- **Volatility σ** (starts at **0.06**) — how erratic the player's results are.

Constants used (from `GLICKO2` in the code): scale `173.7178`, `τ = 0.5`,
provisional threshold `3` matches (the leaderboard threshold, §2.2).

### The update, step by step

For a player (rating `r`, deviation `RD`, volatility `σ`) who plays an opponent
(`rⱼ`, `RDⱼ`) with outcome `s` (win = 1, loss = 0):

1. **To the Glicko-2 scale:** `μ = (r − 1500) / 173.7178`, `φ = RD / 173.7178`.
2. **Opponent weighting:** `g(φⱼ) = 1 / √(1 + 3φⱼ²/π²)` — a less certain opponent
   (higher RDⱼ) counts for less.
3. **Expected score:** `E = 1 / (1 + e^(−g(φⱼ)·(μ − μⱼ)))` — the model's predicted
   win probability. **This is the fairness core:** if you're much stronger, `E` is
   near 1, so a win adds almost nothing and a loss costs a lot.
4. **Variance & delta:** `v = [g(φⱼ)² · E · (1−E)]⁻¹`, `Δ = v · g(φⱼ) · (s − E)`.
5. **New volatility σ′:** solved iteratively (Illinois algorithm) under `τ`.
6. **New deviation:** `φ′ = 1 / √(1/(φ² + σ′²) + 1/v)` — playing always *reduces*
   RD (we learn something); inactivity later *increases* it (see §2.4).
7. **New rating:** `μ′ = μ + φ′² · g(φⱼ) · (s − E)`.
8. **Back to display scale:** `r′ = 173.7178·μ′ + 1500`, `RD′ = 173.7178·φ′`.

### Worked example A — the canonical check

Player `1500 / 200 / 0.06` plays three in one period: **beats** `1400/30`,
**loses to** `1550/100`, **loses to** `1700/300`. Result:

> **rating 1464.06 · RD 151.52 · σ 0.05999**

This is Glickman's own published example; `glicko2.test.ts` asserts it.

### Worked example B — why weak opponents can't be farmed

An **established** strong player `1800 / RD 60` versus a weak `1200 / RD 60`:

| Outcome | New rating | Change |
|---|---|---|
| Beats the weak player (expected) | 1800.68 | **+0.68** |
| Loses to the weak player (upset) | 1779.79 | **−20.21** |

Beating someone you're supposed to beat is worth almost nothing; an upset loss is
worth ~30× more. Playing 10 easy games nets you a rounding error — and risks real
losses. This falls straight out of step 3, no special-casing needed.

### Worked example C — a fresh, even match

Two brand-new players `1500 / 350 / 0.06`. Winner → **1662.31**, loser →
**1337.69**, both RD → **290.32**. New players move fast (high RD) and converge
toward their true level within their first several games.

---

## 2. Anti-farming guards

Four guards keep the ladder fair. Guard 1 is inherent to Glicko-2 (above); the
other three are explicit and listed here with exact rules.

### 2.1 Opponent-strength weighting (inherent)
Covered by step 3. Beating weak players ≈ 0 points; losing to them is costly.
Worked example B is the proof.

### 2.2 Provisional players (the leaderboard threshold)
While `matches_played < 3` a player is **provisional**: they're on the
leaderboard without a rank, listed after the ranked players under "Not ranked
yet" (the nearest to a rank first). Their RD is high, so Glicko-2 already moves them quickly
toward their real level — the first 3 matches move a rating the most, and it
keeps settling after that. Rule: `isProvisional(n) = n < 3` in the engine
(recorded on each rating event), mirrored by `MIN_MATCHES_FOR_LEADERBOARD` in
the app. Players only ever see this one number; the app says "not ranked yet"
rather than "provisional".

### 2.3 Diminishing repeat-opponent returns
The direct fix for "I'll just play the same weak friend 10 times today." Let
`k` = how many times these two have **already** played **today** (last 24 h)
before the current game. The current game's **rating change is multiplied** by:

| Current game of the day (vs same opponent) | `k` | Factor |
|---|---|---|
| 1st | 0 | **1.0** |
| 2nd | 1 | **1.0** |
| 3rd | 2 | **0.5** |
| 4th | 3 | **0.25** |
| 5th and beyond | ≥4 | **0.0** |

Only the **rating move** is damped; **RD and σ still update normally** (a played
game is still information). Implemented as
`applyRepeatFactor(before, after, repeatFactor(k))`. So the 5th+ game against the
same person on the same day cannot change either player's rating at all.

### 2.4 Inactivity / RD decay
Sit out and the system becomes *less sure* you're still that good. For `p` rating
periods of inactivity, `RD` grows: `φ ← √(φ² + σ²·p)`, capped at 350 (you're never
more uncertain than a newcomer). Rule: `applyInactivity(player, p)`. Example: a
settled `1600 / RD 80` player after a long idle stretch → RD grows back toward the
default while the rating itself is unchanged. The growth is applied when the
player next plays (it's part of that match's `rd_before`), so the ± RD shown in
the app doesn't change during the break itself — the first match back just
moves the rating a bit more.

---

## 3. Where each guard lives

| Guard | Function | Applied in |
|---|---|---|
| Opponent weighting | `updateRating` (step 3) | every match |
| Provisional | `isProvisional` / `MIN_MATCHES_FOR_LEADERBOARD` | who gets a rank (the rest are listed last); flag on each rating event |
| Repeat-opponent | `repeatFactor` + `applyRepeatFactor` | `confirm-match` before persisting (casual matches) |
| Challenge boost (§6) | `challengeBoost` + `computeRatingUpdate`'s `boost` | `confirm-match`, a challenge match's winner |
| Inactivity/RD | `applyInactivity` | every rated match, before the update (`engine.ts`) |

Every match writes an append-only pair of rows to **`rating_events`** recording
`rating_before/after`, `rd_before/after`, `volatility_before/after`, `delta`,
`repeat_factor`, `provisional` and, for a challenge win, `challenge_multiplier`
— so any number in the app can be traced back to its inputs.

---

## 4. Season points (WTA-style)

A **separate** number from skill rating, answering "what have you achieved lately?"
Implemented in [`_shared/points.ts`](../supabase/functions/_shared/points.ts) and
asserted by `points.test.ts`.

**How points are earned.** Only **tournament placement** earns points — never
casual games. When a tournament finishes, every participant is awarded points for
how far they advanced, multiplied by the tournament's **tier** (a Grand-Slam-like
event uses a higher tier and pays proportionally more). Base points for a tier-1
event:

| Finish | Points (tier 1) |
|---|---|
| Champion | 100 |
| Runner-up (lost final) | 60 |
| Third place (won the third-place match) | 45 |
| Fourth place (lost it) | 36 |
| Quarterfinalist | 18 |
| Round of 16 | 9 |
| Round of 32 | 4 |
| Earlier | 2 |

`placementPoints(lostRound, totalRounds, tier, thirdPlace)` rounds `base × tier`.
A player's finish is read from the completed bracket by `computePlacements`:
where they lost their one real match on the way (byes don't count), and the
final's winner is the champion. The two semifinal losers then play each other
for third place (migration 0030): its winner gets 45, its loser keeps a
semifinal's 36. (Tournaments from before it have no third-place match: both
semifinal losers got 36, "Semifinalist".)

**The rolling window (this is the anti-farming part).** A player's **season
standing** is the **sum of their best `N = 8` results** whose `expires_at` is still
in the future, where each award expires **52 weeks** (`WINDOW_DAYS = 364`) after it
was earned. Computed by the `season_standings(best_n)` SQL function. Consequences:

- You **cannot** inflate it with easy games — points come only from tournaments.
- It **rewards showing up and winning big events**, exactly like the WTA.
- It **decays**: stop competing and old results roll off after a year.

### Worked example

A **4-player** tournament (`totalRounds = 2`), tier 1, played to seed (top seed
wins every match, seed 3 the third-place match):

| Player | Finish | `lostRound` | Points |
|---|---|---|---|
| Seed 1 | Champion | — | **100** |
| Seed 2 | Runner-up | 2 | **60** |
| Seed 3 | Lost the semifinal, won the third-place match | 1 | **45** |
| Seed 4 | Lost the semifinal and the third-place match | 1 | **36** |

`points.test.ts` asserts these values (on an 8-player bracket too), and that
each participant is placed exactly once. At tier 2 every number doubles
(champion 200, runner-up 120, …).

---

## 5. Doubles (2v2): team ratings

Doubles is ranked by **team**, not by player. A team is a pair of players: it's
created automatically the first time the pair records a match, and has its own
Glicko-2 rating, separate from both players' singles ratings (Ana & Ben and
Ana & Cris are different teams). Implemented in
[`_shared/doubles.ts`](../supabase/functions/_shared/doubles.ts) and asserted by
`doubles.test.ts`.

- **Same math as singles.** `computeTeamRatingUpdate` runs the team-vs-team match
  through the singles engine (`computeRatingUpdate`), keyed by team id: a team
  starts at **1500 / RD 350 / σ 0.06**, and two new teams produce exactly worked
  example C (winner → 1662.31, loser → 1337.69).
- **Inactivity decay** (§2.4) applies per team, from the team's last match.
- **Repeat-opponent guard** (§2.3) counts confirmed matches between the **same
  two teams** in the last 24 h.
- **Confirmation:** either of the two opponents confirms (or declines); the
  submitter's team can't.
- **Leaderboard:** a team is ranked after **3 confirmed matches** together (the
  app's `MIN_MATCHES_FOR_LEADERBOARD`, as in singles). The team leaderboard is
  under Doubles on the Leaderboard tab, and in the Doubles tab.
- Doubles matches never change singles ratings, and don't earn season points.

---

## 6. Weekly challenges

Optional, and weekly (migrations `0031_weekly_challenges.sql`, and
`0033_two_way_challenges.sql` for how opponents are picked now). A player who
switches them on, on Home or in Settings, gets **up to 3 opponents a week**,
Monday to Sunday in club time, from the **other players who joined** that
week: every challenge is two-way, both players' challenge. (Before 0033 any
active player could be picked, whether or not they'd joined, and too often
they were away that week.) Each is played as one **challenge match**, best of
3 or best of 5 as the two agree; winning it boosts the rating you gain.

**Joining and leaving.** Switched on by Wednesday, a player can start the same
week (paired at once); otherwise they start next Monday. A player needs 3
matches to be paired. Switching off mid-week calls off their challenges not
played yet, and their opponents get new ones.

**Who suits whom** (`challenge_fit`, in rating points, lower is better):

| | Points |
|---|---|
| the two players' rating gap | the gap |
| each confirmed match between the two in the last 90 days | +50 |
| they were each other's challenge last week | +200 |

**Pairing** (`make_challenges`: on Monday, whenever someone joins or leaves,
and every hour):

1. Only two-way pairs between players in the pool (joined, 3+ matches): any
   other not played yet goes (a player who left, or a one-sided pick from
   before 0033).
2. **A pair not played yet can change, only if it's better for both.** Worst
   pair first: it gives way when each of its two players can have someone
   with room who suits them better (by at least 10 points, so a pair doesn't
   change over nothing); then each gets their new opponent (one new player
   with room for two can take both). Otherwise it stays. Played pairs, and
   ones whose challenge match is waiting to be confirmed, never change.
3. Room left: the pairs that suit best first.

So with 3 players each plays the other 2, and more come as others join; a
player who joins late can wait if everyone else has 3 opponents and no pair
would suit both of its players better. When a player's challenges change
after they were told about them, they get "⚡ Your challenges changed" (with
who's still to play) on the next hourly run between 09:00 and 21:00: not for a
change they made themselves by switching on, and not as well as Thursday's
reminder in the same hour, which lists who's still to play anyway.

**The match.** Recorded and confirmed like any casual match, with its format:
`resolveChallengeMatch` takes 2–0 or 2–1 in a best of 3, and 3–0, 3–1 or 3–2
in a best of 5. One challenge match between two players waits for
confirmation at a time; the first one confirmed settles the challenge (both
players', when it's both), and later matches between them that week count as
usual.

**The boost** (`challengeBoost`, applied by `confirm-match` through
`computeRatingUpdate`'s `boost`). If it was the winner's challenge, their
rating **gain** is multiplied by how many challenges they'd already won that
week:

| Challenge wins before this one | Boost | A +12 win becomes |
|---|---|---|
| 0 | ×1.25 | +15 |
| 1 | ×1.5 | +18 |
| 2 | ×2 | +24 |

It goes on top of the repeat-opponent damping (§2.3), and RD and volatility
update as usual. The loser's change is as usual, also when it was their
challenge, and an unplayed challenge costs nothing. Because only wins are
boosted, challenge winners gain a little more than they otherwise would: the
reward for playing new people, at most three boosted wins a week. Stored as
`rating_events.challenge_multiplier`; the `challenges` row keeps the result,
the boost and the match.

**Notifications** (`challenge-notices`, called by the hourly `run_challenges`
job when something is due): "your challenges this week" on Monday from 09:00,
a reminder of the open ones on Thursday from 10:00, and "your challenges
changed" after a change, never after 21:00.

