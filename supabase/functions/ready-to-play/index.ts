// Edge Function: ready-to-play
//
// "Ready to play" (migration 0032), for the signed-in player, from Home:
//   { action: 'set', on: true | false }  -> { since }   ready for the rest of
//                                           today (it's off the next day), or not
//   { action: 'ping', to: [playerId…] }  -> { results }  "wants to play" pushes
// A ping goes only to players who are ready today, the same one at most once
// every 30 minutes, and makes the caller ready too. Each result says whether
// that player was pinged (or why not) and whether they have notifications on
// anywhere (if not, they'll only see the ping in the app).

import { caller } from '../_shared/caller.ts';
import { corsHeaders, jsonResponse } from '../_shared/cors.ts';
import { playPing } from '../_shared/messages.ts';
import { afterResponse, notifyPlayers } from '../_shared/notify.ts';
import { errorMessage } from '../_shared/tournaments.ts';

type Body = { action?: unknown; on?: unknown; to?: unknown };
type Result = { player_id: string; pinged: boolean; reason: string | null };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const who = await caller(req);
    if (who instanceof Response) return who;
    const { admin, playerId } = who;
    const body = (await req.json()) as Body;

    if (body.action === 'set') {
      if (typeof body.on !== 'boolean') return jsonResponse({ error: 'on must be true or false' }, 400);
      const { data: since, error } = await admin.rpc('set_ready', { p_player: playerId, p_on: body.on });
      if (error) return jsonResponse({ error: error.message }, 500);
      return jsonResponse({ since: since ?? null });
    }

    if (body.action === 'ping') {
      const to = Array.isArray(body.to) ? body.to.filter((x): x is string => typeof x === 'string') : [];
      if (to.length === 0) return jsonResponse({ error: 'Choose who to ping' }, 400);
      const { data, error } = await admin.rpc('ping_players', { p_from: playerId, p_to: to });
      if (error) return jsonResponse({ error: error.message }, error.code === 'P0001' ? 400 : 500);
      const results = (data ?? []) as Result[];
      const pinged = results.filter((r) => r.pinged).map((r) => r.player_id);

      // Who has notifications on somewhere; the push goes after the response.
      let withDevices = new Set<string>();
      if (pinged.length > 0) {
        const [{ data: me }, { data: devices }] = await Promise.all([
          admin.from('players').select('display_name').eq('id', playerId).single(),
          admin.from('push_subscriptions').select('player_id').in('player_id', pinged),
        ]);
        withDevices = new Set((devices ?? []).map((d) => d.player_id as string));
        await afterResponse(
          notifyPlayers(admin, pinged, playPing({ from: me?.display_name ?? 'Someone', fromId: playerId })),
        );
      }
      return jsonResponse({
        results: results.map((r) => ({
          playerId: r.player_id,
          pinged: r.pinged,
          reason: r.reason,
          notified: r.pinged && withDevices.has(r.player_id),
        })),
      });
    }

    return jsonResponse({ error: "action must be 'set' or 'ping'" }, 400);
  } catch (e) {
    return jsonResponse({ error: errorMessage(e) }, 500);
  }
});
