// Edge Function: tournament-registration
//
// The signed-in player registers for a tournament, or withdraws, before its
// kickoff. The rules live in the database (register_for_tournament /
// withdraw_from_tournament, migrations 0012 and 0020): anyone can register
// (with no matches yet, they count as 1500 for the pots), and nobody can join
// or leave once kickoff time has come. Each sign-up is pushed to the admins.

import { corsHeaders, jsonResponse } from '../_shared/cors.ts';
import { caller } from '../_shared/caller.ts';
import { afterResponse } from '../_shared/notify.ts';
import { announceRegistration } from '../_shared/registration.ts';
import { parsePace } from '../_shared/schedule.ts';
import { errorMessage, isRuleError } from '../_shared/tournaments.ts';

// With a registration, `pace`: when they'd like to play their first match
// (migration 0034): { at } a time, or { at: null } as soon as possible.
type Body = { tournamentId?: string; action?: 'register' | 'withdraw'; pace?: unknown };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const who = await caller(req);
    if (who instanceof Response) return who;

    const { tournamentId, action, pace: rawPace } = (await req.json()) as Body;
    if (!tournamentId) return jsonResponse({ error: 'tournamentId is required' }, 400);
    if (action !== 'register' && action !== 'withdraw') {
      return jsonResponse({ error: 'action must be register or withdraw' }, 400);
    }

    const pace = parsePace(rawPace);
    if (pace === 'bad') return jsonResponse({ error: 'Pick a day and a time' }, 400);
    // A time that can't be asked for is refused before joining.
    if (action === 'register' && pace?.at) {
      const { error: timeError } = await who.admin.rpc('check_pace_time', { p_tournament: tournamentId, p_at: pace.at });
      if (timeError) return jsonResponse({ error: timeError.message }, isRuleError(timeError) ? 400 : 500);
    }

    const { error } = await who.admin.rpc(
      action === 'register' ? 'register_for_tournament' : 'withdraw_from_tournament',
      { p_tournament: tournamentId, p_player: who.playerId },
    );
    if (error) return jsonResponse({ error: error.message }, isRuleError(error) ? 400 : 500);
    if (action === 'register' && pace) {
      const { error: paceError } = await who.admin.rpc('set_tournament_pace', {
        p_tournament: tournamentId,
        p_player: who.playerId,
        p_round: null,
        p_at: pace.at,
      });
      if (paceError) return jsonResponse({ error: paceError.message }, isRuleError(paceError) ? 400 : 500);
    }

    if (action === 'register') await afterResponse(announceRegistration(who.admin, tournamentId, who.playerId));
    return jsonResponse({ registered: action === 'register' });
  } catch (e) {
    return jsonResponse({ error: errorMessage(e) }, 500);
  }
});
