// The home screen's "Continue watching", "Watched" and "Because you watched" rows, per person, from their progress entries.
//
// One card per film, per show (its latest episode) and per library file, newest first:
// - started but not finished -> Continue watching, resumes there;
// - a show whose latest episode was finished -> Continue watching with the next aired episode,
//   or Watched when there's none (yet);
// - a finished film or library file -> Watched.
import * as progress from './progress.js';
import * as tmdb from './tmdb.js';
import * as library from './library.js';
import * as watchlist from './watchlist.js';
import * as saved from './saved.js';
import * as ratings from './ratings.js';
import * as languages from './languages.js';
import { nextEpisode, idFor } from './streams.js';

const MAX = 20;

const groupOf = (e) => (e.title?.type === 'tv' ? `tv:${e.title.tmdbId}` : e.title?.type === 'movie' ? `movie:${e.title.tmdbId}` : `lib:${e.id}`);

/** Latest entry per film / show / file, with the ids of all its entries (to remove them together). */
function groups(owner) {
  const out = new Map();
  for (const e of progress.entriesOf(owner)) {
    if (!e.title) continue;
    const g = groupOf(e);
    if (!out.has(g)) out.set(g, { key: g, latest: e, ids: [] });
    out.get(g).ids.push(e.id);
    if (e.title.season > 0 && !e.hidden) out.get(g).regular ||= e;
  }
  return [...out.values()].filter((g) => !g.latest.hidden);
}

async function card(owner, g) {
  // After a finished special (season 0), a show carries on from its latest normal episode.
  const e = g.latest.title.season === 0 && g.latest.watched && g.regular ? g.regular : g.latest;
  const t = e.title;
  const base = { key: g.key, at: g.latest.at, position: e.position || 0, duration: e.duration || null, watched: !!e.watched };
  if (t.type === 'library') {
    const item = library.get(e.id);
    if (!item) return null; // the file is gone
    return { ...base, type: 'library', row: e.watched ? 'watched' : 'continue', action: e.watched ? 'watched' : 'resume', libraryId: e.id, name: item.name, file: item.file };
  }
  const d = await tmdb.details(t.type, t.tmdbId).catch(() => null);
  const show = { type: t.type, tmdbId: t.tmdbId, title: d?.title || '', year: d?.year || null, poster: d?.poster || null, backdrop: d?.backdrop || null };
  if (t.type === 'movie') return { ...base, ...show, row: e.watched ? 'watched' : 'continue', action: e.watched ? 'watched' : 'resume' };
  const ep = { season: t.season, episode: t.episode };
  if (!e.watched) {
    const m = (await tmdb.season(t.tmdbId, t.season).catch(() => [])).find((x) => x.episode === t.episode);
    return { ...base, ...show, ...ep, episodeName: m?.name || '', still: m?.still || null, row: 'continue', action: 'resume' };
  }
  const n = await nextEpisode({ type: 'tv', tmdbId: t.tmdbId, season: t.season, episode: t.episode }).catch(() => null);
  if (!n) return { ...base, ...show, ...ep, row: 'watched', action: 'watched' };
  // The next one, from wherever this person got to in it (usually the start).
  const np = progress.get(owner, idFor(n));
  return {
    ...show, key: g.key, at: g.latest.at, season: n.season, episode: n.episode, episodeName: n.name, still: n.still,
    position: np && !np.watched ? np.position || 0 : 0, duration: np?.duration || null, watched: false, row: 'continue', action: 'next',
  };
}

export async function rows(owner) {
  // Library files are only known after a scan (none yet since the server started).
  if (groups(owner).some((g) => g.latest.title.type === 'library' && !library.get(g.latest.id))) await library.scan().catch(() => {});
  // With a rating limit (ratings.js), what's above it is left out, also when it was watched before.
  const visible = await ratings.only(owner, groups(owner).slice(0, MAX * 3), (g) => (g.latest.title.type === 'library' ? library.get(g.latest.id)?.meta : g.latest.title));
  const cards = (await Promise.all(visible.map((g) => card(owner, g).catch(() => null)))).filter(Boolean);
  return {
    continue: cards.filter((c) => c.row === 'continue').slice(0, MAX),
    watched: cards.filter((c) => c.row === 'watched').slice(0, MAX),
  };
}

const SEEDS = 10; // how many of the latest titles count (watched ones, and as many saved ones)
const SAVED_WEIGHT = 0.6; // people don't always watch what they download
const MIN_SHOWN = 4; // fewer isn't worth a row

/** Watched, or far enough in to call it that: a show from its second entry, else 10 minutes. */
const reallyWatched = (g) => g.latest.watched || g.ids.length > 1 || (g.latest.position || 0) >= 600;

/**
 * "Because you watched…": what TMDB recommends for this person's latest titles, best first. A title
 * recommended for several of them, for a more recent one, or higher up its list, ranks higher. Leaves
 * out what they've started (removed from the rows or not), saved, or put on their watch list.
 * Returns { because: [names of the titles behind it], how: 'watched' | 'saved' | 'watched or saved'
 * (what they did with those), items }.
 */
export async function forYou(owner) {
  const started = progress.entriesOf(owner).filter((e) => e.title?.tmdbId);
  const saves = saved.listOf(owner);
  const keyOf = (t) => `${t.type}:${t.tmdbId}`;
  const seen = new Set([...started.map(groupOf), ...saves.map(keyOf)]);
  const watched = groups(owner).filter((g) => g.latest.title.type !== 'library' && reallyWatched(g)).map((g) => g.latest.title);
  // Not what already counts as watched, nor what was removed from the rows.
  const not = new Set([...watched.map(keyOf), ...started.filter((e) => e.hidden).map(groupOf)]);
  const all = [
    ...watched.slice(0, SEEDS).map((t, i) => ({ t, i, how: 'watched', weight: 1 })),
    ...saves.filter((t) => !not.has(keyOf(t))).slice(0, SEEDS).map((t, i) => ({ t, i, how: 'saved', weight: SAVED_WEIGHT })),
  ];
  const seeds = await ratings.only(owner, all, (s) => s.t);
  const found = await Promise.all(seeds.map((s) => tmdb.details(s.t.type, s.t.tmdbId).catch(() => null)));
  const picks = new Map();
  found.forEach((d, n) => d?.related.forEach((m, rank) => {
    const key = keyOf(m);
    if (seen.has(key) || watchlist.has(owner, m.type, m.tmdbId)) return;
    const p = picks.get(key) || { m, score: 0, from: [] };
    p.score += seeds[n].weight * (1 - seeds[n].i / (SEEDS * 2)) * (1 - rank / 40);
    p.from.push(n);
    picks.set(key, p);
  }));
  const ranked = languages.only(owner, [...picks.values()], (p) => p.m).sort((a, b) => b.score - a.score).slice(0, MAX * 4);
  const best = (await ratings.only(owner, ranked, (p) => p.m)).slice(0, MAX);
  if (best.length < MIN_SHOWN) return { because: [], how: 'watched', items: [] };
  const count = new Map(); // seed -> how many of these it's behind
  for (const p of best) for (const n of p.from) count.set(n, (count.get(n) || 0) + seeds[n].weight);
  const top = [...count].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([n]) => n);
  const how = [...new Set(top.map((n) => seeds[n].how))].sort().reverse().join(' or ');
  return { because: top.map((n) => found[n].title), how, items: best.map((p) => p.m) };
}

/** Remove a card from the rows (it comes back when that title is watched again). */
export function hide(owner, key) {
  const g = groups(owner).find((x) => x.key === key);
  if (g) progress.hide(owner, g.ids);
  return { ok: true };
}
