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
  }
  return [...out.values()].filter((g) => !g.latest.hidden);
}

async function card(owner, g) {
  const e = g.latest;
  const t = e.title;
  const base = { key: g.key, at: e.at, position: e.position || 0, duration: e.duration || null, watched: !!e.watched };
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
    ...show, key: g.key, at: e.at, season: n.season, episode: n.episode, episodeName: n.name, still: n.still,
    position: np && !np.watched ? np.position || 0 : 0, duration: np?.duration || null, watched: false, row: 'continue', action: 'next',
  };
}

export async function rows(owner) {
  // Library files are only known after a scan (none yet since the server started).
  if (groups(owner).some((g) => g.latest.title.type === 'library' && !library.get(g.latest.id))) await library.scan().catch(() => {});
  const cards = (await Promise.all(groups(owner).slice(0, MAX * 3).map((g) => card(owner, g).catch(() => null)))).filter(Boolean);
  return {
    continue: cards.filter((c) => c.row === 'continue').slice(0, MAX),
    watched: cards.filter((c) => c.row === 'watched').slice(0, MAX),
  };
}

const SEEDS = 10; // how many of the latest titles count
const MIN_SHOWN = 4; // fewer isn't worth a row

/** Watched, or far enough in to call it that: a show from its second entry, else 10 minutes. */
const reallyWatched = (g) => g.latest.watched || g.ids.length > 1 || (g.latest.position || 0) >= 600;

/**
 * "Because you watched…": what TMDB recommends for this person's latest titles, best first. A title
 * recommended for several of them, for a more recent one, or higher up its list, ranks higher. Leaves
 * out what they've started (removed from the rows or not) and what's on their watch list.
 * Returns { because: [names of the titles behind it], items }.
 */
export async function forYou(owner) {
  const seen = new Set(progress.entriesOf(owner).filter((e) => e.title?.tmdbId).map(groupOf));
  const seeds = groups(owner).filter((g) => g.latest.title.type !== 'library' && reallyWatched(g)).slice(0, SEEDS);
  const found = await Promise.all(seeds.map((g) => tmdb.details(g.latest.title.type, g.latest.title.tmdbId).catch(() => null)));
  const picks = new Map();
  found.forEach((d, i) => d?.related.forEach((m, rank) => {
    const key = `${m.type}:${m.tmdbId}`;
    if (seen.has(key) || watchlist.has(owner, m.type, m.tmdbId)) return;
    const p = picks.get(key) || { m, score: 0, from: [] };
    p.score += (1 - i / (SEEDS * 2)) * (1 - rank / 40);
    p.from.push(d.title);
    picks.set(key, p);
  }));
  const best = [...picks.values()].sort((a, b) => b.score - a.score).slice(0, MAX);
  if (best.length < MIN_SHOWN) return { because: [], items: [] };
  const names = new Map();
  for (const p of best) for (const t of p.from) names.set(t, (names.get(t) || 0) + 1);
  return { because: [...names].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t]) => t), items: best.map((p) => p.m) };
}

/** Remove a card from the rows (it comes back when that title is watched again). */
export function hide(owner, key) {
  const g = groups(owner).find((x) => x.key === key);
  if (g) progress.hide(owner, g.ids);
  return { ok: true };
}
