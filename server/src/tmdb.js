import path from 'node:path';
import { config } from './config.js';
import { JsonStore } from './store.js';

export const IMG = 'https://image.tmdb.org/t/p';
const cache = new JsonStore(path.join(config.dataDir, 'tmdb.json'));
const inflight = new Map();
const NEG_TTL = 3 * 24 * 3600 * 1000; // retry misses after a few days

// Simple concurrency limiter so a 100-item browse page doesn't hammer TMDB.
let active = 0;
const waiters = [];
async function limited(fn) {
  if (active >= 8) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiters.shift()?.();
  }
}

async function get(pathname, params = {}) {
  const url = new URL(`https://api.themoviedb.org/3${pathname}`);
  url.searchParams.set('api_key', config.tmdbKey);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  return limited(async () => {
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
    return res.json();
  });
}

// Served via our /img proxy so the TV only ever talks to the Mac (and images get cached on disk).
const img = (p, size) => (p ? `/img/${size}${p}` : null);

function shape(r, type) {
  return {
    tmdbId: r.id,
    type,
    title: r.title || r.name,
    year: Number((r.release_date || r.first_air_date || '').slice(0, 4)) || null,
    overview: r.overview || '',
    rating: r.vote_average ? Math.round(r.vote_average * 10) / 10 : null,
    poster: img(r.poster_path, 'w342'),
    backdrop: img(r.backdrop_path, 'w1280'),
  };
}

async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && (hit.miss ? Date.now() - hit.at < NEG_TTL : true)) return hit.miss ? null : hit;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const v = await fn();
      cache.set(key, v || { miss: true, at: Date.now() });
      return v || null;
    } catch {
      return null; // network hiccup: don't cache
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Look up a movie or show from a parsed release name (+ optional imdb id from the indexer). */
export async function lookup(parsed, kind, imdb) {
  if (!config.tmdbKey || !parsed?.title) return null;
  const type = kind === 'tv' ? 'tv' : 'movie';

  if (imdb) {
    const id = String(imdb).startsWith('tt') ? imdb : `tt${String(imdb).padStart(7, '0')}`;
    const hit = await cached(`imdb:${id}`, async () => {
      const r = await get(`/find/${id}`, { external_source: 'imdb_id' });
      const m = r?.movie_results?.[0] || r?.tv_results?.[0];
      return m ? shape(m, r.movie_results?.[0] ? 'movie' : 'tv') : null;
    });
    if (hit) return hit;
  }

  const year = parsed.year || null;
  return cached(`${type}:${norm(parsed.title)}:${year || ''}`, async () => {
    const params = { query: parsed.title, include_adult: 'false' };
    if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = year;
    let r = await get(`/search/${type}`, params);
    if (!r?.results?.length && year) r = await get(`/search/${type}`, { query: parsed.title });
    const best = r?.results?.[0];
    return best ? shape(best, type) : null;
  });
}

export async function episode(tvId, season, ep) {
  if (!config.tmdbKey || !tvId || season == null || ep == null) return null;
  return cached(`ep:${tvId}:${season}:${ep}`, async () => {
    const r = await get(`/tv/${tvId}/season/${season}/episode/${ep}`);
    return r ? { name: r.name, overview: r.overview || '', still: img(r.still_path, 'w500'), airDate: r.air_date || null } : null;
  });
}
