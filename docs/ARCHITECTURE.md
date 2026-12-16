# Architecture

This document describes the technical design of the ping-pong tracker. For the
rating math specifically, see [`RATING.md`](RATING.md).

## Goals

- A **fluid phone app** to track players, 1v1 matches, and tournaments.
- A **fair rating system** that rewards good players on performance and cannot be
  farmed by playing many easy games.
- Cheap to run (free tier) and simple to operate (no self-managed servers).

## High-level shape

```
┌─────────────────────────┐        ┌──────────────────────────────────┐
│  Expo app (React Native)│ HTTPS  │           Supabase               │
│  runs on the phone      │ ─────► │  Postgres · Auth · Storage       │
│  - screens / UI         │ ◄───── │  Edge Functions (rating engine)  │
│  - @supabase/supabase-js│realtime│                                  │
└─────────────────────────┘        └──────────────────────────────────┘
```

- **Client** (`/app`): Expo + TypeScript. Talks to Supabase directly via
  `@supabase/supabase-js`. Distributed via Expo Go (dev), EAS Build (APK / store).
- **Backend** (`/supabase`): a managed Supabase project. No server to maintain.
  - **Postgres** holds all data.
  - **Auth** handles sign-up / sign-in.
  - **Edge Functions** run the rating engine server-side.
- **Rating engine**: pure functions in `supabase/functions/_shared` (unit-tested)
  invoked by the `submit-match` Edge Function. Clients **never** compute or write
  ratings — enforced by Row-Level Security.

## Why these choices

- **Expo / React Native** — one TypeScript codebase for iOS + Android with a
  native feel; instant preview via Expo Go; store-ready via EAS with no rewrite.
- **Supabase** — the data is relational (players ↔ matches ↔ tournaments ↔ rating
  history), which Postgres models cleanly; plus hosted Auth + realtime + free tier.
- **Server-side ratings** — if the phone computed ratings, a user could fake them.
  Running the engine in an Edge Function (writing with the service role) makes the
  numbers authoritative.

## Data model

The schema is built up across migrations in `supabase/migrations`. Phase 1
(`0001_foundation.sql`) introduces:

- **`players`** — `id`, `user_id` (→ `auth.users`), `display_name`, `avatar_url`,
  `created_at`. One row per authenticated user, auto-created on sign-up by the
  `handle_new_user` trigger. A player can update only their own row; a changed
  `display_name` is tidied and checked by `0026_player_names.sql`.
- **`player_ratings`** — current skill snapshot: `player_id`, `rating` (1500),
  `rd` (350), `volatility` (0.06), `matches_played`, `last_played_at`,
  `updated_at`.

Phase 2 (`0002_matches.sql`) adds `matches`, `match_games`, `rating_events`
(append-only audit), and the `apply_rated_match` RPC that persists a rated match
atomically. Phase 4 (`0003_tournaments.sql`) adds `tournaments`,
`tournament_participants`, `tournament_matches` (one row per bracket node), plus
`create_tournament` and `apply_tournament_result` RPCs. Phase 5
(`0004_season_points.sql`) adds `season_points` plus the `award_season_points`
RPC and the `season_standings(best_n)` ranking function. `0005_match_confirmation.sql`
adds a `status` column to `matches` and the confirmation RPCs (below).
`0009_admins.sql` adds `admins`, the players allowed to create tournaments
(read-only to the app; managed in the SQL Editor — see docs/DEPLOYMENT.md).
`0012_tournament_registration.sql` adds registration, pots and the kickoff
(below), `0013_tournament_kickoff_schedule.sql` the every-minute kickoff
check, and `0018_match_schedule.sql` round days and match times (below).

### Match confirmation

A **casual** match is not trusted on one player's word. `submit-match` stores it
as **`pending`** (match + games only, no rating change) via `create_pending_match`.
The **opponent** — the participant who did not submit it — then calls
`confirm-match` to **confirm** (ratings are computed *at that moment* via the shared
engine and applied by `confirm_match`) or **decline** (`reject_match` marks it
`rejected`). The repeat-opponent guard counts only `confirmed` matches. Tournament
matches are exempt: `apply_rated_match` writes them directly as `confirmed`.

The `unanswered_matches` view (`0022_unanswered_matches.sql`) counts what's
waiting on each player's answer: pending singles they're in but didn't record,
and pending doubles the other team recorded (for both opponents, until one of
them answers). The leaderboard shows it under the player's name ("⏳ 3
unanswered matches"); if the view can't be read, the board shows without it.

### Tournaments (Phase 4)

Single-elimination brackets whose matches feed the **same** rating engine as
casual play (`context = 'tournament'`). A tournament goes through:

1. **Registration** (`status = 'registration'`). An admin creates it with a
   name, format and kickoff time (`create-tournament` → `open_tournament`);
   every other player gets a notification. A trigger refuses any
   tournament whose creator isn't in `admins`, whoever inserts it. Until the
   kickoff, any player registers or withdraws (`tournament-registration` →
   `register_for_tournament` / `withdraw_from_tournament`, which hold the
   rules; until `0020_open_registration.sql` only players on the leaderboard
   could). Each sign-up is pushed to the admins (`announceRegistration`: who,
   and how many are in; not to the player themselves). The `tournament_live_pots` view splits the registered players into
   pots by current rating, 1500 for a player with no rated match yet (4 pots
   from 8 players, else 2; ties to whoever registered first), so every player
   sees their pot change live. The tournament page
   shows everyone the pots with the rules: how they're made, and for each pot
   the ranks and ratings it covers and what its round 1 would be if the draw
   were made now (`app/src/lib/pots.ts`, kept in step with the draw by
   `_shared/app-pots.test.ts`); it refreshes every 30 s while open.
2. **Kickoff.** At the kickoff time, `pg_cron` (`0013`) calls
   `tournament-kickoff`, deployed without the user-token check because the
   database calls it; the app also calls it when it shows a tournament past
   its kickoff, and an admin can press "Start now" (`manage-tournament`).
   `_shared/kickoff.ts` reads the pots, `_shared/draw.ts` shuffles each pot
   (Web Crypto) and seeds them in order (Pot 1 first), and the standard
   bracket (`_shared/bracket.ts`, byes to the top seeds, no size limit) then
   pairs Pot 1 with Pot 4 and Pot 2 with Pot 3 in round 1. `kickoff_tournament`
   stores the frozen pots, seeds and bracket and starts it only once, and only
   if the field didn't change during the draw (otherwise the draw is made
   again). Each player is notified of their first opponent. With fewer than
   4 players nothing happens: registration is closed and the admin moves the
   kickoff or cancels (`manage-tournament` → `reschedule_tournament` /
   `cancel_tournament`, registered players are notified).
3. **Play** (`active` → `completed`). A result counts once both players
   agree on it (`0028_tournament_confirmation.sql`), like a casual match.
   When one of the two players records it, `submit-tournament-match` stores
   it as a pending match (`record_tournament_result`: context `tournament`,
   linked from the node's `pending_match_id`) and the other is notified;
   the node stays ready, and the bracket shows the score with ⏳. The other
   confirms or declines it through `confirm-match`, which for a tournament
   result runs the shared rating engine without repeat-opponent damping,
   then `confirm_tournament_result` completes the node and advances the
   winner (`advance_tournament_winner`; a semifinal's loser goes to the
   third-place match, `0030_third_place.sql`), or finishes the tournament
   once the final and the third-place match are both played, which awards
   season points (`_shared/season.ts`); declining
   (`reject_match`) leaves the match still to be recorded. The recorder is
   told either way. A result the organizer or an admin records, not as one
   of the players, counts straight away (`apply_tournament_result`) and
   replaces one still waiting, as a walkover does; both players are told.
   Pending results show in the same "awaiting confirmation" lists as casual
   ones, labelled with the tournament, and count as unanswered matches. A
   match still unconfirmed the day after its date reaches the admins as
   such. The rating orchestration lives in `_shared/engine.ts`, shared by
   `confirm-match` and `submit-tournament-match`.

**Who sets the pace** (`0034_player_pace.sql`). The players, not round
dates: for each match a player chooses when they'd like to play it, as soon
as possible or a day and time (11:00–18:00, weekdays, up to a week ahead:
`check_pace_time`), kept in `tournament_paces` (per player and round; round 0
is their first match, chosen when registering) until that match gets a time.
They choose when they register (`tournament-registration` with `pace`), when
they record or confirm a result that takes them to another match
(`submit-tournament-match` / `confirm-match` with `pace`, kept for the next
round by `chooseNextMatchPace`: the winner, and a semifinal's loser for third
place), and on the tournament page until the match has a time
(`match-schedule` `pace` → `set_tournament_pace`). No choice means as soon as
possible. Once both players of a match are known, `schedule_tournament_matches`
gives it the first free time when both want as soon as possible (from the
weekday after the draw, then from a quarter of an hour on), their time when
both asked for the same, and otherwise asks the later wish of the other
player (`proposed_at` / `proposed_by` on a match with no time,
`proposal_announced` until `announceSchedules` has told them:
"… would like to play your …"). On a match with no time the other player
accepts or suggests another time; there's no declining, and the one who asked
taking it back means as soon as possible (`answer_match_time`). Asking to
move a match with a time now goes up to a week ahead, weekdays
(`check_match_time`). Rounds no longer get dates: `set_round_dates` refuses.
The app asks with `PaceSheet` (`components/MatchSheets.tsx`) on the
tournament page, the record screen and Home's results to confirm, and hides
it until the server has `tournament_paces` (`paceLive`).

Since `0035_pace_visibility.sql` a choice is kept once its match gets a time
or an ask (`used_at`; `wanted_time` skips used ones), so the tournament page
shows every player's approach for their matches (`approachOf`): as soon as
possible, or another day. Everyone sees it in **Upcoming matches** and, for
their opponent, on their own match card and Up next card (the day only); the
organizer also sees the time, and each match's state: agreed by both, both as
soon as possible, set by the organizer (`tournament_matches.time_source`), or
a time asked for that's waiting for an answer. A time asked for and not agreed
yet shows on the bracket only to the organizer and the two players.
(`tournament_paces` and the asks stay readable to signed-in players at the
database: it's the app that keeps the agreements to the organizer.)

**Replacing a player** (`0036_replace_player.sql`): when someone can't go on
(they're ill, say) and a player already knocked out of the same tournament
takes their place, the organizer opens their next match on the bracket and
picks **Replace a player** (also while that match still waits for its other
player). `replace_tournament_player` puts the new player in the seat, through
`match-schedule` (`replace`, admins only). Only that match changes: every
result so far and every rating stays; the match keeps its time (an ask to
move it by the player going out goes with them, one asked of them is the new
player's to answer; a match with no time gets one as usual, the opponent's
wish counting again); a result waiting to be confirmed is dropped, as with a
walkover. The new player has to be in the tournament with no match left to
play in it. `tournament_replacements` keeps each seat's first player and who
has it now (replacing again updates it, putting the first player back
removes it): the tournament page shows who took whose place, and the season
points count the player who went out as having lost that match (the
third-place match as their semifinal); a player who came back in finishes
where they went out last (`computePlacements`). The new player, their
opponent and the player going out are told.

**Leaving a tournament** (`0037_leave_tournament.sql`): players do it
themselves too, from **Can't play?** on their match card (`LeaveTournamentSheet`).
They can ask a knocked-out player of the tournament to take their place
(`offer_tournament_place`, one open ask per seat in `tournament_place_offers`,
which only its two players can read): nothing changes until that player
accepts (`answer_tournament_place_offer`), and then the seat changes hands
through the same `give_tournament_seat` as the organizer's replace, except
that the time stays as it was agreed rather than becoming the organizer's.
The player asked can decline and the asker can take it back
(`cancel_tournament_place_offer`); an ask goes when its match is decided
(trigger) or the seat or the player asked is taken some other way, and the
player asked is told (`announceDecidedAsks` compares the asks read before a
result, a confirmation, a walkover or a withdrawal with the matches decided
after it). Or they
withdraw (`forfeit_tournament`, kept in `tournament_withdrawals`):
`settle_withdrawals` gives every ready match with a withdrawn player to the
other one as a walkover, at once or the moment the opponent is known: 0018's
trigger runs it before giving matches their times, so it catches a result, a
confirmation, a walkover or the third-place match filling alike (a semifinal
left that way takes the third-place match with it; both semifinal losers gone,
nobody is third). Not while a result waits to be confirmed. These walkovers
are flagged `withdrawal_announced = false` until `announceWithdrawals` tells
the player who went through, after each action that can cause one. All of it
goes through `match-schedule` (`forfeit`, `offer_place`, `cancel_place`,
`accept_place`, `decline_place`); the organizers are told about withdrawals
and agreed swaps. A player who withdrew can come back by taking someone's
place.

**When matches are played** (`0018_match_schedule.sql`; since 0034 the
players choose, above). At the draw,
`tournament_rounds` gives each round a day (one per weekday from the next
one). Triggers on `tournaments` and `tournament_matches` give every match
whose two players are known the first free time (`schedule_tournament_matches`):
one table, 11:00–18:00 club time, matches back to back and never overlapping
(`0027_match_lengths.sql`: 15 minutes at best of 1, 20 at best of 3, 25 at
best of 5, 30 at best of 7; start times tried 5 minutes apart), so the draw,
each result and each walkover schedule the next matches. At the draw that's
on the round's day (round 1 the weekday after it). Once play has started (a
match played or given as a walkover), a match whose players become known
gets the first free time from then on, 15 minutes ahead at least, on a
weekday, the same day if there's room (`0029_next_match_asap.sql`): the
winners play on without waiting for their round's planned day. A round
whose days an admin set (`set_round_dates`) is `fixed` and keeps its
matches within them. The app shows a round with the days its matches have
times on, else its planned days (`roundDaysShown`), and an admin's days as
they are. A time is a plan, not an appointment: two players who are
both ready earlier play when the table's free (the app and the
notifications say so); nothing stops a result being recorded before it. `match-schedule`
carries the rest, each step an RPC that checks the rules and says why it
refuses: a player proposes another time (from today until a day after the
planned day; `propose_match_time`), the opponent accepts or declines, or the
proposer takes it back (`answer_match_time`); admins move a match
(`move_tournament_match`), change a round's days (`set_round_dates`, whose
matches outside the new days are scheduled again) and give walkovers
(`give_walkover`: the winner advances, nothing rated). Players hear about
every new or moved time (`announceSchedules` in `_shared/schedule.ts`, sent
once each through `schedule_announced`). A match still not played the day
after its date is overdue (`is_overdue`): the every-minute job then calls
`tournament-kickoff`, which tells every admin once (`announceOverdue`). The
app shows the times and round days on the bracket, the proposal flow on the
player's match card, and the organizer's tools (`components/MatchSheets.tsx`),
with the times picked from `lib/schedule.ts` (the same rules, in club time
whatever the phone's zone).

The bracket is drawn as a tree (`components/BracketTree.tsx`): a column per
round with its days, each match half-way between the two it comes from and
joined to them by lines, then the champion; under the final, the
third-place match ("Third place", the last round's slot 1) and beside it the
bronze medallist. Between a match's two players
it shows the winning score once it's played (games won, or the points of a
one-game match; read from `match_games`), "Walkover", or its time while it's
waiting to be played; and each player's row ends with their points in every
game, lined up with the other player's, bold where they won the game (paler
while a result waits to be confirmed). The boxes widen past best of 3 so
the names keep their room. It scrolls sideways where it's wider than the screen
and opens on the round being played, and it zooms from the whole bracket
across the screen up to twice its size: pinch it (two fingers also drag it
around), Ctrl + scroll or a Mac trackpad's pinch on a computer, or **Zoom
out** / **Zoom in** to jump between the whole bracket and the usual size.
On the web the gestures are handled by the tree itself (`usePinchZoom`): its
scroller has `touch-action: pan-x pan-y` so the browser never zooms the whole
app, one finger still scrolls the tree or the page, and while fingers move the
zoom is drawn straight onto the page, keeping the point under them still, then
settles into React state (on the whole bracket or the usual size when it ends
near either). Whether it opens on the whole bracket is kept on the device
(`pingpong.bracket.zoomedOut`).

Tournaments from before registration existed have no kickoff time or pots
and show as before. The app only reads the tournament tables; every change is
an RPC called by an Edge Function with the service role.

### Doubles (2v2)

Ranked by **team**: `0010_doubles.sql` adds `teams` (one row per pair of
players, created on first use by `team_for_pair`, with its own Glicko-2 rating),
`doubles_matches` + `doubles_games`, and `team_rating_events`. The flow mirrors
casual singles: `submit-doubles-match` stores the match as `pending`
(`create_pending_doubles_match`), then **either opponent** calls
`confirm-doubles-match` to confirm (`confirm_doubles_match` applies both teams'
updates, computed by `_shared/doubles.ts` through the same engine) or decline
(`reject_doubles_match`). The repeat guard counts confirmed matches between the
same two teams in the last 24 h. See docs/RATING.md §5.

### Weekly challenges

Optional, switched on from Home's card or Settings (`challenge-settings` →
`set_challenges`). `0031_weekly_challenges.sql` keeps who takes part
(`challenge_players`, from which Monday), each player's week
(`challenge_weeks`, with when they were told and reminded) and the challenges
themselves (`challenges`: one row per player per opponent per week; when both
take part and were paired together, each has their own row; since
`0033_two_way_challenges.sql` every pair is two-way, between two players who
both joined). Every hour, and whenever someone joins or leaves,
`make_challenges` drops pairs that aren't two-way any more, changes a pair not
played yet only when both its players get someone better, and fills what's
missing (the rules are in docs/RATING.md §6); `challenge_weeks.changed_at`
notes a change. Every hour `pg_cron` runs `run_challenges`, which calls the
`challenge-notices` function when a notice is due ("your challenges this
week", the Thursday reminder, "your challenges changed"); it claims the due
ones (`claim_challenge_notices`, so each goes once) and pushes them.

A challenge match is a casual match with `matches.challenge` set and its
format in `best_of` (3 or 5): `submit-match` checks the score fits
(`resolveChallengeMatch`) and `create_pending_match` that there's an open
challenge between the two and no other challenge match of theirs waiting.
On confirm, `confirm-match` asks `match_challenges` which challenges it
settles and how many the winner had already won that week, boosts the
winner's rating gain (×1.25, ×1.5, ×2), and `confirm_match` stores the boost on
the rating event and settles the challenges in the same transaction (if one
was settled meanwhile, nothing is confirmed and the player tries again).

The app reads the tables directly (`lib/challenges.ts`; the rules alone, for
the demo too, in `lib/challengeRules.ts`). Home's card (`components/
Challenges.tsx`) shows the week: each opponent with Record (which opens Record
a match on them), "Waiting to be confirmed", or how it went, and who picked
you. Recording against a challenge opponent asks Best of 3, Best of 5 or
Normal match; pending matches and match history mark challenge matches (⚡,
with a win's boost).

### Ready to play

A player says they can play today with the switch on Home's "Ready to play"
card (`components/ReadyToPlay.tsx`, `lib/ready.ts`). `0032_ready_to_play.sql`
keeps it in `ready_to_play` as the club day it's for (`ready_on`), so it's off
the next day with nothing to switch it off. Everyone signed in sees who's
ready (the card's list, a 🟢 by the name on the leaderboard and by a
challenge opponent), and can ping them to play: the `ready-to-play` function
calls `ping_players`, which pings only players ready today, not the caller,
and the same player at most once every 30 minutes (`ping_cooldown()`), records
each ping in `play_pings` (readable only by its two players) and makes the
caller ready too; then it pushes "Ana wants to play" to the pinged and tells
the caller who has notifications off (they see the ping on their card
instead). Switching on and off is the same function (`set_ready`).

### Tiers

Players on the leaderboard have a tier from their skill rating: Bronze,
Silver, Gold, Platinum, Diamond (`0014_tiers.sql`). The lines are in
`tier_lines`; a trigger on `player_ratings` keeps `player_tiers` up to date
whatever changed the rating: up as soon as a line is reached, down only 25
points under the tier's line (so one match near a line doesn't flip it), and
records every move in `tier_changes`. After a rated result, `confirm-match`
and `submit-tournament-match` call `announceRewards` (`_shared/rewards.ts`),
which pushes promotions ("Promoted to Gold"). The app reads everyone's tier
from the `player_badges` view (one row per player, plus Legend for #1 on the
leaderboard and "inactive" after 30 days without a match) through
`BadgesContext`, and draws it as a ring around avatars (`Avatar` with a
`playerId`), a label on the leaderboard and a tier card with the way to the
next line on profiles. `TierCelebration` shows "Promoted to Gold" once per
device when the player's tier went up since they last saw it.

### Titles and trophies

`0015_titles.sql` adds achievements (the `achievements` catalog: Regular,
Iron Paddle, Social Butterfly, Giant Slayer, Comeback Kid, Bagel Baker, Deuce
Master, On Fire, Doubles Dynamo, Finalist, Champion; `0016_more_titles.sql`
adds Lunch Break Legend, Night Owl, Touch Grass, Coin Flip, Dark Horse, Seed
Killer, Ride or Die and Partner Hopper, with times of day in
`club_time_zone()`; `0017_title_tweaks.sql` sets Giant Slayer's gap to 300 in
`giant_slayer_gap()` and renames Seed Killer to Beast Killer;
`0019_unkillable_demon_king.sql` adds Unkillable Demon King, a tournament won
without losing a game; `0023_giant_slayer_min_matches.sql` counts a Giant
Slayer win only over an opponent with 10 rated matches already played, set in
`giant_slayer_min_matches()`; `0024_farmer.sql` adds Farmer, 10+ singles
matches against the same player with at least 80% won, set in
`farmer_min_matches()` and `farmer_min_percent()`; `0025_supernova_unlucky.sql`
adds Supernova, 3 tournaments won in a row of those a player takes part in,
and Unlucky, losing the first match played in a tournament;
`0038_zombie_king.sql` adds Zombie King, a tournament won from a seat taken
over after being knocked out of it, from `tournament_replacements`). Views work them out from
the match history, so older matches count and nothing can be faked:
`achievement_progress` (progress and when each was first completed),
`tournament_honours` (who played each completed final) and `earned_titles`
(every title a player can show: an achievement, or "Champion · <tournament>"
per tournament won). A player picks one with `players.title`; a trigger
refuses a title that isn't earned, and `player_badges` only shows it while it
still is. `player_badges` also gives the number of tournaments won (a gold
laurel around the avatar) and the season-points leader (a crown).
`announceRewards` pushes new titles once each (`achievement_notices`; titles
earned before 0015 count as announced), after singles, tournament and doubles
results. In the app: the title next to names on the leaderboard and under them
on profiles, a cabinet on profiles (`TrophyCabinet`) with two tabs — Titles
(progress toward each, and on your own profile the title to show) and Trophies
(every podium, and the crown) — and `TitleCelebration` ("2 new titles") once
per device, never in the same visit as another popup.

**Trophy and medals.** `0021_tournament_podium.sql` adds `tournament_podium`:
each completed tournament's champion (1), runner-up (2) and third place (3):
since `0030_third_place.sql` the third-place match's winner, before it both
semifinal losers. The app draws the champion's trophy
and the silver and bronze medals (`components/TournamentArt.tsx`, SVG in a
cartoon style, lettered with the tournament's name and year in Lilita One,
bundled through `@expo-google-fonts/lilita-one`; no year is added to a name
that already has one, like "Last Serve of 2026"). Their look follows the
season of the tournament's kickoff (`artTheme`, so it doesn't change when it
ends): winter from December to February (snow, snowflakes, holly, a Santa hat
on the ball, red and green medal ribbons, a cool-toned prize card), autumn
otherwise (leaves and acorns). They show from the start:
until a tournament is over, its page opens with what's up for grabs (the
trophy between the two medals) and its row in the Tournaments list carries the
trophy. Once it's over, the page shows the champion with the trophy, then the
podium; the list row, who won it and when; and each player's Trophies tab,
what they won. The Tournaments list has two areas (`TournamentsScreen`):
active tournaments (open for registration, soonest kickoff first, then those
being played) and past ones (completed or cancelled, the last to end first),
each saying so when it's empty.

### Push notifications

Players switch notifications on per device in Profile → Settings, or from the
"Turn on notifications?" popup (`components/PushPromptSheet.tsx`) that a
signed-in player with them off sees a few seconds after opening the app ("Not
now" hides it for 3 days; never in a visit where the install popup shows).
That's web only (the browser or the installed app); on iPhone/iPad only the
Home Screen app can get them, iOS 16.4+. `app/src/lib/push.ts` asks for permission and subscribes
through the service worker (`app/public/sw.js`, which shows each notification
and opens the app on its page when tapped); the `push-subscription` Edge
Function stores the device in `push_subscriptions`
(`0011_push_notifications.sql`, invisible to the app). Signing out turns them
off on that device. `submit-match`, `confirm-match`, `submit-doubles-match`
and `confirm-doubles-match` then notify the players involved
(`_shared/notify.ts`, texts in `_shared/messages.ts`): a match to confirm, or
a match they recorded confirmed (with the rating change) or declined. The
tournament functions notify too: a new tournament open for registration, the
draw (each player's first opponent and when), a moved kickoff, a
cancellation, each match's time (and any change), a proposed time to answer
or a declined one, a walkover, and admins a match not played on its day.
`challenge-notices` sends players in weekly challenges their week's opponents
on Monday and a reminder of the open ones on Thursday, and `ready-to-play`
the pings to players who are ready to play. Sending
is standard Web Push (`_shared/webpush.ts`: RFC 8291 encryption and VAPID,
Web Crypto only), signed with a key pair the server creates on first use and
keeps in `push_keys`. A subscription the push service reports as gone is
deleted.

### Staying up to date

The service worker caches nothing, so opening the app always loads the
latest deploy. But phones keep the installed app alive in the background for
days, and an app left open across a deploy goes on running the old version
(after the third-place match went live, its players' old apps still showed
them as out, with nothing to record). `app/src/lib/appUpdate.ts` closes that
gap: whenever the app comes back on screen after at least 30 seconds away, it
fetches the deployed page and compares its script (whose name changes with
every build) with the one it's running; if they differ, it reloads, on the
same page. It reloads at most once per new build, and does nothing in
development.

### What's new

When a signed-in player opens the app (web), a short "What's new" popup
(`components/WhatsNewSheet.tsx`) tells them about an update: what it is, where
to find it, and how to switch it on or off. Each update shows once per player
on each device (the ids seen are remembered in
`pingpong.whatsNew.seen.<user id>`), and only until its `until` day; one a
visit, the newest first, so a player who missed two gets the other next time. It comes about 1.5 seconds after the
app opens, ahead of the install, notification, tier and title popups, which
then wait for the next visit; if one of them is already open, What's new
waits instead. Its button can take the player to the feature (for weekly
challenges, Home scrolled to the challenges card). To announce the next
update, add an entry at the top of `UPDATES` in `app/src/lib/whatsNew.ts`
with a new `id`.

## Security model (Row-Level Security)

- Any **authenticated** user can **read** `players` and `player_ratings`
  (needed for leaderboards and profiles).
- A user can **update only their own** `players` row (profile).
- **No client policy** allows writing `player_ratings` — only the Edge Function,
  running as the service role, updates ratings. This is what makes ratings
  non-cheatable.

## App structure (`/app/src`)

```
lib/env.ts          SUPABASE_URL/ANON_KEY + the DEMO flag (true when either is unset)
lib/supabase.ts     Configured Supabase client (session persisted via AsyncStorage)
lib/demo.ts         In-memory demo backend (sample players/matches/tournament)
lib/commentary.ts   Hype play-by-play line pools + pickers (match result, champion,
                    home tip, streaks) — pure, no I/O
lib/avatar.ts       Uploads a picked photo to the `avatars` Storage bucket and
                    writes its public URL to players.avatar_url
lib/                players, matches, leaderboard, tournaments data-access helpers
lib/schedule.ts     Tournament match times in club time (Bucharest): the hours, slots
                    and the times a player or admin can pick (the database's rules)
context/AuthContext Session state + sign-in / sign-up / sign-out / password-reset helpers;
                    signs in from email links (lib/authLink.ts reads them from the URL)
navigation/         Root switch (auth vs app), bottom tabs, and per-tab stacks
screens/            SignIn, Home, SubmitMatch, Leaderboard, PlayerProfile,
                    Tournaments, Profile
components/          RatingChart (react-native-svg), Avatar, BracketTree, Placeholder
theme.ts            Shared colors / spacing
```

### Demo mode

Every data function in `lib/*.ts` starts with `if (DEMO) return demo.xyz(...)`.
When `app/.env` has no Supabase URL/key, `DEMO` is `true`: `AuthContext` seeds a
stand-in signed-in session and all reads/writes hit `lib/demo.ts`'s in-memory
store instead of the network — so the whole app (auth, matches, confirmation,
leaderboard, profiles, tournaments) is explorable and clickable with **zero
backend setup**. Setting real Supabase env vars turns this off automatically;
production behavior is unaffected since `DEMO` can only be true when
configuration is missing.

Navigation shows the sign-in screen when there is no session, and the tab
navigator (Home · Leaderboard · Tournaments · Doubles · Profile) once signed in.
Every tab is a stack, and every stack has the Player-profile screen (and How
ratings work, which a profile links to): tapping a player anywhere, their photo
or name, pushes their profile on top of the current screen in the same tab, so
Back comes straight back (`components/PlayerLink.tsx`: `useOpenPlayer`, the
`PlayerLink` block and the inline `PlayerName`). That covers the leaderboard
rows, match history, pending and awaited matches, doubles teams and cards, the
tournament pots, podium and "your match" lines, and the bracket, where each
player opens their profile and the line between two players opens recording or
managing the match. A profile's own match list opens further profiles.

The Profile tab (your own) has one row of tabs (`components/SegmentedTabs.tsx`):
Stats · History · Pending · Awards. Stats and History are the numbers, rating
chart and match list a player profile shows (`StatsRow`, `MatchHistoryList`);
Pending is every match waiting on an answer: yours to confirm or decline
(singles `PendingMatchCard`, as on Home; doubles `DoublesMatchCard`) and the
ones you recorded, waiting on your opponents. Its count turns red while
something waits on you, and it's the tab Profile opens on then. Awards is the
titles and trophies (`TrophyCabinet`, with its own Titles · Trophies switch; a
player profile shows it as a section instead). A row of four sizes each tab to
its label, and scrolls sideways on a phone too narrow for all of them (320 px).

The ⚙️ Settings button next to the Profile heading opens Settings
(`screens/SettingsScreen.tsx`, `/profile/settings`), where the account and app
settings live, off the profile page itself: your name (Edit changes it), who
you're signed in as, Dark mode, the Notifications switch (web only), How
ratings work, Install (while the browser can), and Sign out.

Changing your name is a plain update of your own `players` row
(`updateMyName` in `lib/players.ts`). A trigger from `0026_player_names.sql`
tidies a changed name (any run of whitespace becomes one space, the ends are
trimmed) and refuses one under 2 or over 30 characters, or one another player
already has, whatever the case or spacing, so nobody can pass for someone
else. The app shows the server's reason. Sign-ups aren't checked (a refusal
there would fail the whole sign-up), and existing names stay as they are
until their player changes them.

### Commentary

`lib/commentary.ts` picks a hype play-by-play line from a small pool based on
real match context — score margin, a rating-delta "upset" threshold
(`UPSET_DELTA_THRESHOLD`), or a win/loss streak length — never generic filler.
It's wired into: the match-confirmation alert on Home (using the actual rating
delta from `confirm-match`'s response), the tournament champion banner, Home's
rotating tip card, and small profile flourishes (a streak banner, an "UPSET"
tag on big-swing matches) and leaderboard medals (🥇🥈🥉 for the top 3). To
support the confirm-flow line, `confirm-match`'s response gained a
caller-relative `you: { delta, rating, rd }` field (and `demoConfirm` mirrors
it) alongside the existing `status`/`repeatFactor`.

## Build phases

1. **Foundation** *(this phase)* — Expo scaffold + navigation, Supabase client,
   `players`/`player_ratings` + auth, this document.
2. **Matches + rating engine** — match schema, `rating_events`, pure `glicko2.ts`
   + tests, `submit-match` Edge Function, submit-match screen, `RATING.md`.
3. **Leaderboard & profiles** *(done)* — every player on the board, ranked
   from 3 matches (the rest listed after them, "Not ranked yet"),
   player profiles with W–L record, match history, and a rating-over-time chart.
4. **Tournaments** *(done)* — single-elim schema, rating-seeded brackets with
   byes, bracket UI, and tournament matches feeding the shared rating engine.
5. **Season points (WTA layer)** *(done)* — `season_points`, tier-weighted
   placement points on a rolling 52-week best-N window, awarded when a tournament
   completes; Season-points leaderboard tab and profile stat.
6. **Ship** — EAS build, share APK, RLS review, optional OTA updates.
