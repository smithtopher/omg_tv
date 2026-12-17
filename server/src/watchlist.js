// "My WTF Watch List": films and shows someone saved for later, per person (same owners as
// progress.js: their account, "admin" for setup-page sign-ins, else the device).
//
// Saved in watchlist.json as owner -> [{ type, tmdbId, added }], newest first. A film leaves the
// list once it's been watched to the end; a show stays until it's removed.
import path from 'node:path';
import { config } from './config.js';
import { JsonStore } from './store.js';
import * as tmdb from './tmdb.js';

const store = new JsonStore(path.join(config.dataDir, 'watchlist.json'));
const MAX = 200;

const same = (a, b) => a.type === b.type && a.tmdbId === b.tmdbId;
const listOf = (owner) => store.get(owner) || [];

export const has = (owner, type, tmdbId) => listOf(owner).some((e) => same(e, { type, tmdbId }));

/** Add (on) or remove (off) a title. */
export function set(owner, type, tmdbId, on) {
  const t = { type: type === 'tv' ? 'tv' : 'movie', tmdbId: Number(tmdbId) };
  if (!t.tmdbId) throw Object.assign(new Error('tmdbId required'), { status: 400 });
  const rest = listOf(owner).filter((e) => !same(e, t));
  if (on) store.set(owner, [{ ...t, added: Date.now() }, ...rest].slice(0, MAX));
  else if (rest.length) store.set(owner, rest);
  else store.delete(owner);
  return { ok: true, onList: !!on };
}

/** A film was watched to the end: it's done with. */
export function watched(owner, title) {
  if (title?.type === 'movie' && has(owner, 'movie', title.tmdbId)) set(owner, 'movie', title.tmdbId, false);
}

/** The list with posters and names, newest first (titles TMDB no longer knows are skipped). */
export async function items(owner) {
  const out = await Promise.all(listOf(owner).map(async (e) => {
    const d = await tmdb.details(e.type, e.tmdbId).catch(() => null);
    if (!d) return null;
    return { type: e.type, tmdbId: e.tmdbId, title: d.title, year: d.year, overview: d.overview, rating: d.rating, poster: d.poster, backdrop: d.backdrop, added: e.added };
  }));
  return out.filter(Boolean);
}
