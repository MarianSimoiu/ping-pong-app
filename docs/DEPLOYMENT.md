# Deployment

End-to-end setup for the ping-pong tracker: the Supabase backend, local
development, and building/shipping the Expo app. Everything here uses free tiers
to start.

## Prerequisites

- **Node.js** 18+ and **npm**
- **Supabase CLI** — https://supabase.com/docs/guides/cli (`brew install supabase/tap/supabase` or npm)
- **Deno** (optional, to run the rating-engine tests) — https://deno.com
- Accounts (free): **Supabase**, and for app builds **Expo** (EAS). App-store
  publishing later needs Google Play ($25 once) and/or Apple ($99/yr).

---

## 1. Backend (Supabase)

### Option A — local (fastest for development)

From the repo root:

```bash
supabase start        # boots local Postgres, Auth, Studio; prints API URL + anon key
supabase db reset     # applies every migration in supabase/migrations
supabase functions serve   # serves the Edge Functions locally
```

`supabase start` prints an **API URL** and **anon key** — use those in `app/.env`.

### Option B — hosted project (for real users)

1. Create a project at https://supabase.com (note the project ref).
2. Link and push the schema + functions:

   ```bash
   supabase link --project-ref <your-project-ref>
   supabase db push                       # applies any migrations not yet applied
   supabase functions deploy submit-match
   supabase functions deploy confirm-match
   supabase functions deploy create-tournament
   supabase functions deploy tournament-registration
   supabase functions deploy manage-tournament
   supabase functions deploy tournament-kickoff --no-verify-jwt
   supabase functions deploy submit-tournament-match
   supabase functions deploy match-schedule
   supabase functions deploy submit-doubles-match
   supabase functions deploy confirm-doubles-match
   supabase functions deploy push-subscription
   supabase functions deploy challenge-settings
   supabase functions deploy challenge-notices --no-verify-jwt
   supabase functions deploy ready-to-play
   ```

   Or skip the local CLI entirely: the **Deploy Supabase** GitHub workflow
   (`.github/workflows/supabase-deploy.yml`) runs the same `db push` and
   `functions deploy` (then `tournament-kickoff` and `challenge-notices` again
   with `--no-verify-jwt`, since the database calls them without a user's
   token) on every merge that
   touches `supabase/`, and can be run
   by hand from the Actions tab. It needs two repository secrets
   (Settings → Secrets and variables → Actions):
   - `SUPABASE_ACCESS_TOKEN`: Supabase dashboard → Account → Access Tokens
   - `SUPABASE_DB_PASSWORD`: the project's database password (Project
     Settings → Database; resetting it there doesn't affect the app, which
     uses API keys)

3. **No function secrets to set.** The functions read `SUPABASE_URL`,
   `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`, which Supabase injects
   automatically into deployed Edge Functions. Push notifications need no
   setup either: the server creates its own signing keys (in `push_keys`) the
   first time someone turns notifications on.
4. Grab the project's **API URL** and **anon key** from Project Settings → API for
   the app's `.env`. Never put the **service role** key in the app.

### Troubleshooting: confirmation link shows "can't reach this page" / "localhost refused to connect"

This is a **Supabase dashboard setting**, not an app bug. Supabase sends
users to **Authentication → URL Configuration → Site URL** after confirming
their email — by default that's `http://localhost:3000`, which only works if
you happen to be running something there yourself. The confirmation itself
already succeeded (Supabase marks the email confirmed *before* that final
redirect) — the browser error is just a dead-end redirect. **The fix: go back
to the app and sign in normally**, it'll work.

To stop this from happening to every new user, set **Site URL** to wherever
the app is actually reachable:
- Deployed to Vercel (see Option C below)? Use that `https://....vercel.app` URL.
- Only testing in a Codespace dev server? There's no stable URL to set — the
  error is harmless and expected; deploying to Vercel is the real fix.

With the Site URL set, a confirmation link opens the app already signed in.
**Password-reset links** ("Forgot password?" on the sign-in screen) depend on
it too: the app asks Supabase to send people back to its own address, which
must be the Site URL or listed under **Redirect URLs** on the same page.
Otherwise the link lands on the wrong page and the reset can't finish.

### Migrations in this repo

| File | Adds |
|---|---|
| `0001_foundation.sql` | `players`, `player_ratings`, sign-up trigger, RLS |
| `0002_matches.sql` | `matches`, `match_games`, `rating_events`, `apply_rated_match` |
| `0003_tournaments.sql` | tournaments + bracket tables, `create_tournament`, `apply_tournament_result` |
| `0004_season_points.sql` | `season_points`, `award_season_points`, `season_standings` |
| `0005_match_confirmation.sql` | `matches.status`, `create_pending_match`, `confirm_match`, `reject_match` |
| `0006_avatar_storage.sql` | public `avatars` Storage bucket, upload limited to your own folder |
| `0007_freeform_casual_matches.sql` | casual matches record however many games were played |
| `0008_player_records.sql` | `player_records` view (win/loss counted in the database) |
| `0009_admins.sql` | `admins` (who can create tournaments) |
| `0010_doubles.sql` | 2v2: `teams` (one per pair, with its own rating), `doubles_matches`, `doubles_games`, `team_rating_events`, `team_records`, and the pending/confirm/decline RPCs |
| `0011_push_notifications.sql` | `push_subscriptions` (one per device with notifications on) and `push_keys` (the server's own key pair), both invisible to the app |
| `0012_tournament_registration.sql` | registration until a kickoff time (`tournaments.kickoff_at`, statuses `registration`/`cancelled`), pots (`tournament_live_pots` view; frozen `pot`/`seed`/`rating_at_draw` on participants), the register/withdraw/kickoff/reschedule/cancel RPCs, and a trigger that refuses any tournament not created by an admin |
| `0013_tournament_kickoff_schedule.sql` | every minute, `pg_cron` checks for a tournament due to start and calls `tournament-kickoff` through `pg_net` (see below) |
| `0014_tiers.sql` | tiers (Bronze to Diamond) from the skill rating: `tier_lines` (set from the ratings when it ran), `player_tiers` kept up to date by a trigger, `tier_changes` (used to announce promotions), and the `player_badges` view the app reads for avatar rings (with Legend and inactive) |
| `0015_titles.sql` | titles and trophies: the `achievements` catalog, the `achievement_progress`, `tournament_honours` and `earned_titles` views (worked out from match history), `players.title` (only an earned title can be set), `achievement_notices` (each unlock is pushed once), and `player_badges` gains the champion count, the season-points leader and the shown title |
| `0016_more_titles.sql` | eight more titles (Lunch Break Legend, Night Owl, Touch Grass, Coin Flip, Dark Horse, Seed Killer, Ride or Die, Partner Hopper) in the catalog and `achievement_progress`, and `club_time_zone()` (see below). Not marked as announced: players who already qualify hear about it with their next match |
| `0017_title_tweaks.sql` | Giant Slayer takes a 300+ point gap (`giant_slayer_gap()`; was 150): a shown Giant Slayer earned from a smaller gap is cleared, and announced again when earned for real. Seed Killer is renamed Beast Killer 🐉 |
| `0018_match_schedule.sql` | when tournament matches are played (see below): `tournament_rounds` (each round's days), match times on `tournament_matches` (`scheduled_at`, `planned_on`, a pending `proposed_at`/`proposed_by`, `walkover`), automatic times on the one table, the propose/answer/move/round-dates/walkover RPCs, and the every-minute job also reports matches not played on their day. Tournaments already in progress get their dates and times when it runs. Walkovers don't count for Dark Horse or Beast Killer |
| `0019_unkillable_demon_king.sql` | the Unkillable Demon King 👹 title: win a tournament without losing a single game (walkovers count neither way; at least one match played). Tournaments already played count; not marked as announced, so a player who already qualifies hears about it with their next match |
| `0020_open_registration.sql` | anyone can register for a tournament (no more 3-match rule); in the pots and the draw, a player with no rated match yet counts as 1500 |
| `0021_tournament_podium.sql` | the `tournament_podium` view: each completed tournament's champion, runner-up and both semifinal losers, for the trophy and the silver and bronze medals the app shows. Tournaments already played count |
| `0022_unanswered_matches.sql` | the `unanswered_matches` view: how many pending matches wait on each player to confirm or decline (singles they didn't record; doubles the other team recorded, for both opponents), shown on the leaderboard |
| `0023_giant_slayer_min_matches.sql` | Giant Slayer counts only a win over someone who had already played 10 rated singles matches (`giant_slayer_min_matches()`). Whoever had it only from beating newcomers loses it: cleared from under their name, and announced again when earned for real |
| `0024_farmer.sql` | the Farmer 🌾 title: play 10+ rated singles matches against the same player and win at least 80% of them (`farmer_min_matches()`, `farmer_min_percent()`). Matches already played count; not marked as announced, so a player who already qualifies hears about it with their next match |
| `0025_supernova_unlucky.sql` | two tournament titles: Supernova 🌟 (win 3 tournaments in a row, counting the ones a player takes part in, so skipping one doesn't break the run) and Unlucky 🎲 (lose the first match you play in a tournament; byes and walkovers aren't played matches). Tournaments already played count; not marked as announced, so a player who already qualifies hears about it with their next match |
| `0026_player_names.sql` | players change their name from Profile → Settings: a trigger tidies a changed `display_name` (whitespace runs made one space, ends trimmed) and refuses one under 2 or over 30 characters, or another player's (ignoring case and spacing). Sign-ups and existing names aren't touched |
| `0027_match_lengths.sql` | shorter tournament match slots, back to back from 11:00: 15 minutes at best of 1, 20 at best of 3, 25 at best of 5, 30 at best of 7 (was 30, 30, 45, 60); start times tried 5 minutes apart (was 15). Matches that already have a time keep it |
| `0028_tournament_confirmation.sql` | tournament results are confirmed by both players: a player's result waits as a pending match (`tournament_matches.pending_match_id`, `record_tournament_result`) until the other confirms it (`confirm_tournament_result`: ratings, then the bracket moves on) or declines it (`reject_match` frees the match); an organizer's result (`apply_tournament_result`) or a walkover replaces one still waiting |
| `0029_next_match_asap.sql` | once play has started, a tournament match whose two players are known gets the first free time from then on (11:00–18:00 weekdays, 15 minutes ahead, the same day if there's room) instead of its round's planned day; at the draw nothing changes; `tournament_rounds.fixed` marks the rounds whose days an admin set (`set_round_dates`), which keep their matches within them |
| `0030_third_place.sql` | a third-place match between the two semifinal losers: the last round's slot 1, beside the final (slot 0). Each semifinal's loser is seated as it's decided (`seat_third_place`); it gets its time ahead of the final; the tournament completes once both are played. Tournaments being played get theirs on deploy; finished ones keep both bronzes. `tournament_honours`, `tournament_podium` (one bronze, the third-place winner's) and `achievement_progress` (Supernova, Dark Horse) take the final as slot 0 |
| `0031_weekly_challenges.sql` | weekly challenges: players who switch them on (`challenge_players`, via the `challenge-settings` function) get 3 opponents a week (`challenges`, made by `make_challenges`: least played in 3 months, not last week's, within ~300 rating, active players only); a challenge match (`matches.challenge`, best of 3 or 5) settles one on confirm, and a winner's gain is boosted ×1.25, ×1.5, ×2 (`rating_events.challenge_multiplier`). Every hour `pg_cron` runs `run_challenges`, which makes what's missing and calls `challenge-notices` (Monday's list, Thursday's reminder) |
| `0032_ready_to_play.sql` | "ready to play": a player's switch for today (`ready_to_play.ready_on`, the club day, so it's off the next day by itself), set through the `ready-to-play` function (`set_ready`); pings to play (`play_pings`, `ping_players`): only to players ready today, not yourself, the same player at most once every 30 minutes (`ping_cooldown()`), and pinging makes you ready. Who's ready is readable by everyone signed in; a ping only by its two players |
| `0033_two_way_challenges.sql` | weekly challenges become two-way: opponents only from the players who joined that week (`challenge_pool`: switched on, 3+ matches); with few players, fewer opponents, more as others join. A pair not played yet changes only when both its players get someone who suits them better (`challenge_fit`: the rating gap, +50 per match together in the last 90 days, +200 for last week's pair; by at least 10). Switching off calls off your challenges not played yet. `challenge_weeks.changed_at` / `change_notified_at` and a "your challenges changed" notice. On deploy, this week's one-sided picks go and the week is paired again |
| `0034_player_pace.sql` | the players set a tournament's pace, not round dates: `tournament_paces` keeps when each player would like to play each match (as soon as possible, or a day and time up to a week ahead, weekdays 11:00–18:00; round 0 is the first match, chosen when registering); `set_tournament_pace` / `check_pace_time`. A match whose two players are known gets the first free time when both want as soon as possible, their time when both asked for the same, otherwise the later wish is asked of the other player (`proposal_announced`), who accepts or suggests another (no declining a match with no time; taking your ask back means as soon as possible). Proposals go up to a week ahead on weekdays. No more round dates at the draw; `set_round_dates` refuses |
| `0035_pace_visibility.sql` | the players' choices are kept once their match gets a time or an ask (`tournament_paces.used_at`), so the app can show each player's approach (as soon as possible or another day); `tournament_matches.time_source` (`asap` / `agreed` / `organizer`) says how each time was set, for the organizer; taking back an ask on a match with no time is kept as an as-soon-as-possible choice |
| `0036_replace_player.sql` | an admin can give a player's seat in a match to a player already out of the tournament (`replace_tournament_player`, via `match-schedule`'s `replace`): results so far and ratings stay, the match keeps its time; `tournament_replacements` records each seat's first player and who has it now (shown on the tournament page, used for season points) |
| `0037_leave_tournament.sql` | players leave a tournament themselves: ask a knocked-out player to take their place (`tournament_place_offers`; `offer_tournament_place` / `cancel_tournament_place_offer` / `answer_tournament_place_offer`, the swap shared with 0036 as `give_tournament_seat`), or withdraw (`forfeit_tournament`, `tournament_withdrawals`): `settle_withdrawals` (run from 0018's trigger) gives their matches to the opponent as walkovers, now or once the opponent is known; `tournament_matches.withdrawal_announced` for telling who went through |
| `0038_zombie_king.sql` | the Zombie King 🧟 title: get knocked out of a tournament, then win it in someone else's place (a champion who took over a seat, by the organizer's replace or an accepted ask). Tournaments already played count; not marked as announced, so a player who already qualifies hears about it with their next match |

### Club time zone

The time-of-day titles (Lunch Break Legend: 12:00–14:00, Night Owl: from
20:00, Touch Grass: one day) and tournament match times read the time in
`club_time_zone()`, `Europe/Bucharest`. For another zone, run in the SQL
Editor (and change `CLUB_TIME_ZONE` in `app/src/lib/schedule.ts` and
`supabase/functions/_shared/rounds.ts` to match):

```sql
create or replace function public.club_time_zone() returns text
language sql immutable as $$ select 'Europe/London'::text $$;
```

### Tournament match times

From `0018`, tournament matches have times, on one table, between 11:00 and
18:00 club time (`club_opens()`, `club_closes()`), back to back and never
overlapping: since `0027` a match takes 15 minutes at best of 1, 20 at best of
3, 25 at best of 5 and 30 at best of 7 (`match_slot()`). The time is flexible:
players who are both ready earlier play when the table's free.

- **Round days.** At the draw each round gets a day: one round per weekday,
  starting the weekday after the draw. An admin changes a round's days on the
  tournament page (Edit next to the round); its matches outside the new days
  get new times in them.
- **Match times.** As soon as both players of a match are known (the draw, a
  result, a walkover), it gets the first free time on its round's days, and
  both players are notified.
- **Players** can propose another time: 11:00 to 18:00, from today up to one
  day after the day it was set for. The opponent accepts (the match moves) or
  keeps the time; until then it stays as it was.
- **Admins** can move any match waiting to be played (the app offers the next
  3 weeks, 11:00 to 18:00; the database takes any future time), or give a
  walkover (one player goes through; no match recorded, no rating change).
- **Not played on its day:** the day after, the match shows as overdue and
  every admin gets a notification (once): record the result, move it, or give
  a walkover.

The same every-minute job as the kickoff (below) checks for overdue matches,
so nothing else needs setting up. To change the hours, replace
`club_opens()`/`club_closes()` the same way as `club_time_zone()` above (and
`CLUB_OPENS`/`CLUB_CLOSES` in `app/src/lib/schedule.ts`).

### Admins

Only players listed in the `admins` table can create tournaments: the
Tournaments tab shows **+ New** only to them, the `create-tournament`
function rejects everyone else, and since `0012` the database itself refuses
a tournament whose creator isn't an admin, however it's inserted (even from
the SQL Editor). Admins also start, move and cancel tournaments
(`manage-tournament`), and set round days, move matches and give walkovers
(`match-schedule`). Nobody can add themselves from the app. To
make someone an admin, run this in the Supabase **SQL Editor** with the email
they sign in with:

```sql
insert into public.admins (player_id)
select p.id from public.players p
join auth.users u on u.id = p.user_id
where u.email = 'their-sign-in@email.com';
```

To remove an admin, delete their row the same way:
`delete from public.admins where player_id = (select p.id from public.players p join auth.users u on u.id = p.user_id where u.email = 'their-sign-in@email.com');`

### Tier lines

The tiers' rating lines were set from the players' ratings when `0014` ran
(about 20% Bronze, 30% Silver, 25% Gold, 15% Platinum, 10% Diamond). To see or
move them, in the SQL Editor:

```sql
select * from public.tier_lines order by min_rating;
update public.tier_lines set min_rating = 1650 where tier = 'diamond';
select public.refresh_player_tiers();  -- re-tier everyone from the new lines
```

### Tournament kickoff

A tournament starts at its kickoff time on its own: `0013` turns on Supabase's
`pg_cron` and `pg_net` extensions and schedules a check every minute that
calls the `tournament-kickoff` function when a tournament is due with at least
4 players (the function makes the draw and notifies everyone). The app also
asks for the draw when someone has the tournament open at kickoff. If the
migration couldn't turn the extensions on, it only warns ("Tournaments won't
start on their own…"): turn on **pg_cron** and **pg_net** under Database →
Extensions, then run the `do $$ … $$;` block at the end of
`0013_tournament_kickoff_schedule.sql` in the SQL Editor. To check it's
scheduled: `select jobname, schedule from cron.job;` should list
`tournament-kickoff`.

### Weekly challenges

`0031` schedules `run_challenges` every hour (minute 7) with `pg_cron`: it
makes the week's challenges that are missing and, when a notification is due,
calls the `challenge-notices` function (deployed with `--no-verify-jwt`, like
`tournament-kickoff`). If `pg_cron` wasn't on, the migration only warns
("Weekly challenges won't be made on their own…"): turn it on, then run the
`do $$ … $$;` block at the end of `0031_weekly_challenges.sql`. Players who
join by Wednesday get this week's straight away either way. To check:
`select jobname, schedule from cron.job;` lists `weekly-challenges`, and

```sql
select * from public.challenges where week_start = public.club_week_start();
```

shows this week's.

---

## 2. App (Expo)

```bash
cd app
cp .env.example .env      # fill EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY
npm install
npm run typecheck         # optional: TypeScript check
npx expo start            # scan the QR code with the Expo Go app
```

The app talks to whichever Supabase you pointed `.env` at (local or hosted).

### Option C — Web (free, reaches every device — no install)

The app already runs on the web (`react-native-web`); this turns it into a
shareable link instead of a dev-server QR code.

```bash
cd app
npm run build:web     # optional local sanity check -> app/dist
```

To deploy it for real:

1. Create a free account at https://vercel.com and connect your GitHub.
2. "Add New… → Project" → import this repo. The repo's `vercel.json` already
   pins the build command and output directory, so no manual build settings
   are needed.
3. In the Vercel project's **Environment Variables**, add
   `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` (same values
   as `app/.env`, pointed at your hosted Supabase project).
4. Deploy. You get a free URL like `https://<your-project>.vercel.app` —
   share that link with anyone, any device, no install. Every push to `main`
   auto-redeploys it.
5. In the Supabase dashboard: **Authentication → URL Configuration**, set
   **Site URL** to that same Vercel URL, so email-confirmation links land back
   on the live app.

This is additive — the Android APK path below still works for anyone who
wants an installed app icon.

---

## 3. Tests

The rating and bracket logic is pure and unit-tested:

```bash
deno test supabase/functions/_shared
```

This runs the Glicko-2, match-resolution, bracket, and season-points tests,
including Glickman's canonical worked example and the numbers in
[`RATING.md`](RATING.md).

---

## 4. Building & shipping the app (EAS)

```bash
cd app
npm install -g eas-cli    # if not already installed
eas login

# Android APK you can share with friends directly (no store):
eas build --platform android --profile preview

# Production builds for the stores:
eas build --platform android --profile production
eas build --platform ios --profile production   # needs an Apple Developer account
```

- The **preview** profile (see `app/eas.json`) produces an installable **APK** —
  send the link, friends install it. Best for a club.
- `eas submit --platform android|ios` uploads to the stores when you're ready.
- After a store release, ship JS-only updates over the air:

  ```bash
  eas update --branch production
  ```

Set the app's Supabase env for builds via EAS environment variables (or an
`.env` picked up at build time); use the hosted project's URL + anon key.

---

## Security notes

- All rating and tournament writes go through Edge Functions using the **service
  role**; clients only ever hold the **anon** key.
- Every data table has RLS: authenticated users can **read**, and can **write only
  their own profile**. Ratings, matches, tournaments, season points, and admins
  have **no client write policy** — they change only via the server-side
  functions/RPCs (or, for admins, the SQL Editor).
- Keep the service-role key server-side only. It must never appear in `app/` or in
  any `EXPO_PUBLIC_*` variable.
