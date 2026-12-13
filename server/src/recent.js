// The home screen's "Continue watching" and "Watched" rows, per person, from their progress entries.
//
// One card per film, per show (its latest episode) and per library file, newest first:
// - started but not finished -> Continue watching, resumes there;
// - a show whose latest episode was finished -> Continue watching with the next aired episode,
//   or Watched when there's none (yet);
// - a finished film or library file -> Watched.
import * as progress from './progress.js';
import * as tmdb from './tmdb.js';
import * as library from './library.js';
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

/** Remove a card from the rows (it comes back when that title is watched again). */
export function hide(owner, key) {
  const g = groups(owner).find((x) => x.key === key);
  if (g) progress.hide(owner, g.ids);
  return { ok: true };
}
