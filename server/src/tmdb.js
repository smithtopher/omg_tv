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

// TMDB accepts either a v3 API key (32 hex chars) or a v4 "read access token" (a long JWT).
function auth(url, key) {
  if (key.length > 40) return { Authorization: `Bearer ${key}` };
  url.searchParams.set('api_key', key);
  return {};
}

export async function testKey(key) {
  const url = new URL('https://api.themoviedb.org/3/configuration');
  const res = await fetch(url, { headers: auth(url, key), signal: AbortSignal.timeout(15_000) });
  if (res.status === 401) throw new Error('TMDB rejected the key');
  if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
  return { ok: true };
}

async function get(pathname, params = {}) {
  const url = new URL(`https://api.themoviedb.org/3${pathname}`);
  const headers = auth(url, config.tmdbKey);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  return limited(async () => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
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
    lang: r.original_language || null,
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

const CERT_TTL = 30 * 24 * 3600_000;
/** A title's age ratings, { country: [ratings] } (for ratings.js). Throws when TMDB can't be reached. */
export async function certifications(type, id) {
  const key = `cert:${type}:${id}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (Object.keys(hit.by).length ? CERT_TTL : NEG_TTL)) return hit.by;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const r = await get(type === 'tv' ? `/tv/${Number(id)}/content_ratings` : `/movie/${Number(id)}/release_dates`);
    const by = {};
    for (const c of r?.results || []) {
      if (!CERT_COUNTRIES.has(c.iso_3166_1)) continue;
      const all = [...new Set(type === 'tv' ? [c.rating] : (c.release_dates || []).map((d) => d.certification))].filter(Boolean);
      if (all.length) by[c.iso_3166_1] = [...(by[c.iso_3166_1] || []), ...all]; // (a country can be listed twice)
    }
    cache.set(key, { by, at: Date.now() });
    return by;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
const CERT_COUNTRIES = new Set(['US', 'GB', 'IE', 'AU', 'DE', 'NL']); // the ones ratings.js knows

// ---- catalog (browse TMDB directly, not just what's on the indexer) ------------------

const listCache = new Map(); // short-lived: trending/popular change daily
async function fresh(key, ttlMs, fn) {
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  // Deep scrolling makes many pages: keep memory bounded by dropping the oldest entries.
  if (listCache.size >= 600) for (const k of [...listCache.keys()].slice(0, 200)) listCache.delete(k);
  listCache.set(key, { at: Date.now(), value });
  return value;
}

const LISTS = {
  'movie:trending': '/trending/movie/week',
  'movie:popular': '/movie/popular',
  'movie:top_rated': '/movie/top_rated',
  'movie:now_playing': '/movie/now_playing',
  'tv:trending': '/trending/tv/week',
  'tv:popular': '/tv/popular',
  'tv:top_rated': '/tv/top_rated',
  'tv:on_the_air': '/tv/on_the_air',
};

function need() {
  if (!config.tmdbKey) throw Object.assign(new Error('No TMDB key is set up yet. Add one on the server\'s setup page.'), { status: 503 });
}

/** TMDB's genres for films or TV ({id, name}); they hardly ever change. */
export async function genres(type) {
  need();
  return fresh(`genres:${type}`, 24 * 3600_000, async () => {
    const r = await get(`/genre/${type}/list`);
    return (r?.genres || []).map((g) => ({ id: g.id, name: g.name }));
  });
}

export const MAX_PAGE = 50; // 1,000 titles; TMDB itself stops at 500 pages

const OLDEST_DECADE = 1960; // "Older" is everything before it

/**
 * A year filter: "2025" (that year), "1990s" (that decade) or "older" (before 1960). Returns
 * [from, to] as YYYY-MM-DD, `to` never later than today, or null for no filter. Throws on nonsense.
 */
export function yearRange(year) {
  if (!year) return null;
  const today = new Date().toISOString().slice(0, 10);
  const now = Number(today.slice(0, 4));
  const bad = () => { throw Object.assign(new Error(`unknown year ${year}`), { status: 400 }); };
  let from, to;
  if (year === 'older') [from, to] = [1870, OLDEST_DECADE - 1];
  else if (/^\d{4}$/.test(year)) [from, to] = [Number(year), Number(year)];
  else if (/^\d{3}0s$/.test(year)) { from = Number(year.slice(0, 4)); to = from + 9; }
  else bad();
  if (from < 1870 || from > now) bad();
  const end = `${to}-12-31`;
  return [`${from}-01-01`, end < today ? end : today];
}

/** Can TMDB filter this list (by language, and films by rating)? Not its own trending / in-cinemas / on-the-air lists. */
export const canFilter = (which, year) => /^g\d+$/.test(which) || !!year || which === 'popular' || which === 'top_rated';

/**
 * One page of a list: `which` is a named list (trending, popular, ...) or `g<genre id>`: that genre,
 * most popular first. `year` (see yearRange) narrows any of them to titles first released then: the
 * named lists turn into the most popular titles of those years (Top rated: the best rated), since
 * TMDB's trending and in-cinemas lists can't be filtered. Returns { items, more } where `more` says
 * whether a next page exists. `maxRating` (a US film rating, films only) and `langs`
 * (original languages) turn a named list into a filtered one, as `year` does: see canFilter.
 */
export async function listPage(type, which, page = 1, year = '', { maxRating = null, langs = null } = {}) {
  need();
  page = Math.min(Math.max(1, Math.floor(page) || 1), MAX_PAGE);
  const g = /^g(\d+)$/.exec(which);
  const range = yearRange(year);
  if (!g && !LISTS[`${type}:${which}`]) throw Object.assign(new Error(`unknown list ${type}/${which}`), { status: 404 });
  const discover = g || range || maxRating || langs;
  const p = discover ? `/discover/${type}` : LISTS[`${type}:${which}`];
  return fresh(`${type}:${which}:${year}:${page}:${maxRating || ''}:${langs || ''}`, 3600_000, async () => {
    let params = { page };
    if (discover) {
      // A minimum vote count keeps out the unknowns that discover otherwise ranks high.
      // (Lower for other languages than English, whose titles get far fewer votes.)
      const best = which === 'top_rated';
      const few = langs && !langs.includes('en');
      params = { sort_by: best ? 'vote_average.desc' : 'popularity.desc', 'vote_count.gte': best ? (few ? 50 : 300) : few ? 10 : 50, include_adult: 'false', page };
      if (g) params.with_genres = g[1];
      if (langs) params.with_original_language = langs.join('|');
      if (maxRating) Object.assign(params, { certification_country: 'US', 'certification.gte': 'G', 'certification.lte': maxRating });
      if (range) {
        const field = type === 'movie' ? 'primary_release_date' : 'first_air_date';
        params[`${field}.gte`] = range[0];
        params[`${field}.lte`] = range[1];
      }
    }
    const r = await get(p, params);
    const items = (r?.results || []).filter((x) => x.poster_path).map((x) => shape(x, type));
    return { items, more: page < Math.min(r?.total_pages || 0, MAX_PAGE) };
  });
}

export const list = async (type, which, page = 1) => (await listPage(type, which, page)).items;

export async function searchCatalog(q) {
  need();
  if (!q.trim()) return [];
  return fresh(`search:${q.toLowerCase()}`, 600_000, async () => {
    const r = await get('/search/multi', { query: q, include_adult: 'false' });
    return (r?.results || [])
      .filter((x) => (x.media_type === 'movie' || x.media_type === 'tv') && (x.poster_path || x.popularity > 5))
      .map((x) => shape(x, x.media_type));
  });
}

/** Best YouTube trailer key: official trailers first, then any trailer, then teasers; English preferred. */
function pickTrailer(videos = []) {
  const score = (v) => ({ Trailer: 4, Teaser: 2 }[v.type] || 0) + (v.official ? 1 : 0) + (v.iso_639_1 === 'en' ? 0.5 : 0);
  const best = videos.filter((v) => v.site === 'YouTube' && v.key && score(v) >= 2).sort((a, b) => score(b) - score(a))[0];
  return best ? best.key : null;
}

/**
 * "More like this": TMDB's recommendations, topped up with its "similar" titles (matched on genre and
 * keywords, so weaker) when there are few. Without overviews: these are cached by the hundred.
 */
function related(r, type) {
  const out = new Map();
  const add = (list) => {
    for (const x of list?.results || []) {
      if (out.size < 20 && x.id !== r.id && x.poster_path && !x.adult && !out.has(x.id)) out.set(x.id, { ...shape(x, type), overview: '' });
    }
  };
  add(r.recommendations);
  if (out.size < 8) add(r.similar);
  return [...out.values()];
}

export async function details(type, id) {
  need();
  return fresh(`details:${type}:${id}`, 6 * 3600_000, async () => {
    const r = await get(`/${type}/${id}`, { append_to_response: 'external_ids,videos,recommendations,similar' });
    if (!r) throw Object.assign(new Error('not found on TMDB'), { status: 404 });
    const d = {
      ...shape(r, type),
      genres: (r.genres || []).map((g) => g.name),
      genreIds: (r.genres || []).map((g) => g.id),
      runtime: r.runtime || r.episode_run_time?.[0] || null,
      tagline: r.tagline || '',
      imdbId: r.external_ids?.imdb_id || r.imdb_id || null,
      tvdbId: r.external_ids?.tvdb_id || null,
      trailer: pickTrailer(r.videos?.results),
      related: related(r, type),
    };
    if (type === 'tv') {
      d.seasons = (r.seasons || [])
        .filter((s) => s.season_number >= 0 && s.episode_count > 0)
        .map((s) => ({ number: s.season_number, name: s.name, episodes: s.episode_count, poster: img(s.poster_path, 'w342'), airDate: s.air_date || null }))
        .sort((a, b) => (a.number || Infinity) - (b.number || Infinity)); // season 0, the specials, last: players start on the first
      d.status = r.status || null;
    }
    return d;
  });
}

export async function season(tvId, n) {
  need();
  return fresh(`season:${tvId}:${n}`, 6 * 3600_000, async () => {
    const r = await get(`/tv/${tvId}/season/${n}`);
    if (!r) throw Object.assign(new Error('season not found'), { status: 404 });
    return (r.episodes || []).map((e) => ({
      season: e.season_number,
      episode: e.episode_number,
      name: e.name,
      overview: e.overview || '',
      still: img(e.still_path, 'w500'),
      airDate: e.air_date || null,
      runtime: e.runtime || null,
    }));
  });
}
