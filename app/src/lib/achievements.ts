import * as demo from '@/lib/demo';
import { DEMO } from '@/lib/env';
import { supabase } from '@/lib/supabase';

// Titles and trophies (migration 0015): the catalog of achievements, a
// player's progress toward each, their tournament honours, and the titles
// they can show. All worked out by the database from match history.

export type Achievement = {
  code: string;
  name: string;
  description: string;
  emoji: string;
  target: number;
  sort: number;
};

// A place on a tournament's podium: 1 the champion (the trophy), 2 the
// runner-up (silver), 3 the third-place match's winner (bronze; both semifinal
// losers in tournaments from before it).
export type Honour = {
  tournamentId: string;
  tournamentName: string;
  place: 1 | 2 | 3;
  won: boolean;
  at: string; // when it ended
  startedAt?: string | null; // its kickoff (or creation): the trophy's look goes by it
};

export type EarnedTitle = { title: string; label: string; earnedAt: string };

export type Trophies = {
  catalog: Achievement[];
  progress: Record<string, { progress: number; earnedAt: string | null }>;
  honours: Honour[]; // every podium they've been on, newest first
  titles: EarnedTitle[]; // every title the player can pick, earliest first
};

export async function fetchTrophies(playerId: string): Promise<Trophies> {
  if (DEMO) return demo.demoTrophies(playerId);
  const [cRes, pRes, hRes, tRes] = await Promise.all([
    supabase.from('achievements').select('code, name, description, emoji, target, sort').order('sort'),
    supabase.from('achievement_progress').select('code, progress, earned_at').eq('player_id', playerId),
    fetchPodiums(playerId),
    supabase.from('earned_titles').select('title, label, earned_at').eq('player_id', playerId).order('earned_at'),
  ]);
  for (const r of [cRes, pRes, tRes]) if (r.error) throw r.error;
  const progress: Trophies['progress'] = {};
  for (const r of (pRes.data ?? []) as any[]) progress[r.code] = { progress: r.progress, earnedAt: r.earned_at };
  return {
    catalog: (cRes.data ?? []) as Achievement[],
    progress,
    honours: hRes,
    titles: ((tRes.data ?? []) as any[]).map((t) => ({ title: t.title, label: t.label, earnedAt: t.earned_at })),
  };
}

// The player's podiums (tournament_podium, 0021), with when each tournament
// kicked off (the look of its trophy and medals).
async function fetchPodiums(playerId: string): Promise<Honour[]> {
  const honours = await fetchPlaces(playerId);
  const ids = [...new Set(honours.map((h) => h.tournamentId))];
  if (ids.length === 0) return honours;
  const { data } = await supabase.from('tournaments').select('id, kickoff_at, created_at').in('id', ids);
  const startOf = new Map(((data ?? []) as any[]).map((t) => [t.id as string, (t.kickoff_at ?? t.created_at) as string]));
  return honours.map((h) => ({ ...h, startedAt: startOf.get(h.tournamentId) ?? null }));
}

// Until tournament_podium is deployed, just their finals (tournament_honours).
async function fetchPlaces(playerId: string): Promise<Honour[]> {
  const podium = await supabase
    .from('tournament_podium')
    .select('tournament_id, tournament_name, place, at')
    .eq('player_id', playerId)
    .order('at', { ascending: false });
  if (!podium.error) {
    return ((podium.data ?? []) as any[]).map((h) => ({
      tournamentId: h.tournament_id,
      tournamentName: h.tournament_name,
      place: h.place,
      won: h.place === 1,
      at: h.at,
    }));
  }
  const finals = await supabase
    .from('tournament_honours')
    .select('tournament_id, tournament_name, won, at')
    .eq('player_id', playerId)
    .order('at', { ascending: false });
  if (finals.error) throw finals.error;
  return ((finals.data ?? []) as any[]).map((h) => ({
    tournamentId: h.tournament_id,
    tournamentName: h.tournament_name,
    place: h.won ? 1 : 2,
    won: h.won,
    at: h.at,
  }));
}

// Shows `title` (one of the player's earned titles) under their name, or
// none. The database refuses a title that isn't earned.
export async function setTitle(playerId: string, title: string | null): Promise<void> {
  if (DEMO) return demo.demoSetTitle(title);
  const { error } = await supabase.from('players').update({ title }).eq('id', playerId);
  if (error) throw error;
}

// The catalog alone (for How ratings work).
export async function fetchCatalog(): Promise<Achievement[]> {
  if (DEMO) return demo.demoTrophies(demo.DEMO_ME).catalog;
  const { data, error } = await supabase.from('achievements').select('code, name, description, emoji, target, sort').order('sort');
  if (error) throw error;
  return (data ?? []) as Achievement[];
}
