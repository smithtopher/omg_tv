import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { config } from './config.js';
import { parseRelease, displayName } from './release.js';
import * as tmdb from './tmdb.js';
import * as bad from './badreleases.js';

// Newznab standard category ids
export const CATEGORIES = {
  movies: '2000',
  tv: '5000',
  all: '2000,5000', // this is a video app: hide music/books/software
};

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });

// Results are cached server-side so the API key embedded in NZB links never leaves the Mac.
const releaseCache = new Map(); // id -> release
const CACHE_MAX = 5000;

function remember(rel) {
  releaseCache.set(rel.id, rel);
  if (releaseCache.size > CACHE_MAX) releaseCache.delete(releaseCache.keys().next().value);
}

export function getRelease(id) {
  return releaseCache.get(id);
}

/** Put back a release saved earlier (a download being resumed after a restart). */
export const restoreRelease = remember;

function attrMap(item) {
  const raw = item['newznab:attr'] || item.attr || [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = {};
  // Keep the first value: e.g. category comes as parent (2000) then sub (2040).
  for (const a of list) if (a && a.name && !(a.name in out)) out[a.name] = a.value;
  return out;
}

function normalise(item, ix) {
  const attrs = attrMap(item);
  const title = String(item.title ?? '');
  const guid = typeof item.guid === 'object' ? item.guid['#text'] : item.guid;
  const link = item.enclosure?.url || item.link;
  const parsed = parseRelease(title);
  const rel = {
    id: crypto.createHash('sha1').update(`${ix.id || ix.url}|${guid || link || title}`).digest('hex').slice(0, 16),
    indexer: ix.name,
    title,
    name: displayName(parsed),
    parsed,
    size: Number(attrs.size || item.enclosure?.length || item.size || 0),
    category: attrs.category || item.category || '',
    grabs: attrs.grabs != null ? Number(attrs.grabs) : null,
    imdb: attrs.imdb || attrs.imdbid || null,
    pubDate: item.pubDate ? new Date(item.pubDate).toISOString() : null,
    link,
  };
  remember(rel);
  // Public shape (no link -> no api key leaks to the TV)
  const { link: _l, ...pub } = rel;
  return pub;
}

const capsCache = new Map(); // indexer url -> { at, value }

function indexerError(ix, msg, status = 502) {
  return Object.assign(new Error(`${ix.name}: ${msg}`), { status });
}

async function fetchXml(ix, params) {
  const url = new URL(ix.url);
  url.searchParams.set('apikey', ix.apiKey);
  if (ix.user) url.searchParams.set('user', ix.user);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'WTFlicks/1.0' }, signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw indexerError(ix, `can't reach ${new URL(ix.url).host} (${e.cause?.code || e.message})`);
  }
  const text = await res.text();
  if (!res.ok) throw indexerError(ix, `HTTP ${res.status}: ${text.slice(0, 160)}`);
  const doc = parser.parse(text);
  if (doc.error) throw indexerError(ix, `${doc.error.description || 'error'} (code ${doc.error.code})`);
  return { doc, text };
}

/** What searches does this indexer support? (t=caps, cached for a day) */
export async function capsFor(ix) {
  const hit = capsCache.get(ix.url);
  if (hit && Date.now() - hit.at < 86_400_000) return hit.value;
  const { doc } = await fetchXml(ix, { t: 'caps' });
  const s = doc.caps?.searching || {};
  const params = (k) => (s[k]?.available === 'yes' ? String(s[k].supportedParams || 'q').split(',').map((x) => x.trim()) : []);
  const value = {
    search: s.search?.available !== 'no',
    movie: params('movie-search'),
    tv: params('tv-search'),
    server: doc.caps?.server?.title || null,
  };
  capsCache.set(ix.url, { at: Date.now(), value });
  return value;
}

/** Used by the setup page's Test button. */
export async function testIndexer(ix) {
  const caps = await capsFor({ ...ix, url: ix.url });
  // caps doesn't always check the key; a tiny search does.
  await fetchXml(ix, { t: 'search', q: 'test', limit: 1, cat: CATEGORIES.all });
  return caps;
}

async function callOne(ix, params, { enrichMeta = true } = {}) {
  const { doc, text } = await fetchXml(ix, { extended: '1', ...params });
  const channel = doc.rss?.channel;
  if (!channel) throw indexerError(ix, `unexpected response: ${text.slice(0, 160)}`);
  const items = channel.item ? (Array.isArray(channel.item) ? channel.item : [channel.item]) : [];
  const rels = items.map((it) => normalise(it, ix));
  for (const r of rels) r.kind = kindOf(r);
  return enrichMeta ? enrich(rels) : rels;
}

function noIndexers() {
  return Object.assign(new Error('No indexer is set up yet. Add one on the server\'s setup page.'), { status: 503 });
}

/** Ask every enabled indexer; merge, drop duplicates (same release posted on several), newest first. */
async function callAll(build, opts) {
  const ixs = config.indexers;
  if (!ixs.length) throw noIndexers();
  const results = await Promise.allSettled(ixs.map(async (ix) => {
    const built = await build(ix);
    if (!built) return [];
    const { fallback, ...params } = built;
    const r = await callOne(ix, params, opts);
    return r.length || !fallback ? r : callOne(ix, fallback, opts);
  }));
  const ok = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
  const failed = results.filter((r) => r.status === 'rejected');
  for (const f of failed) console.warn(`[indexer] ${f.reason.message}`);
  if (!ok.length && failed.length === results.length) throw failed[0].reason;
  const seen = new Map();
  for (const r of ok) {
    const k = `${r.title.toLowerCase()}|${Math.round(r.size / 1e6)}`;
    const prev = seen.get(k);
    // A copy known not to play never hides one that might.
    const better = prev && (!!bad.get(r.id) !== !!bad.get(prev.id) ? !!bad.get(prev.id) : (r.grabs || 0) > (prev.grabs || 0));
    if (!prev || better) seen.set(k, r);
  }
  return [...seen.values()].sort((a, b) => String(b.pubDate).localeCompare(String(a.pubDate)));
}

function kindOf(r) {
  const c = String(r.category);
  if (c.startsWith('5') || r.parsed.season != null) return 'tv';
  return 'movie';
}

// Attach TMDB metadata (poster, overview...) so the TV can show artwork and group releases.
async function enrich(releases) {
  await Promise.all(
    releases.map(async (r) => {
      r.kind = kindOf(r);
      r.meta = await tmdb.lookup(r.parsed, r.kind, r.imdb).catch(() => null);
    }),
  );
  return releases;
}

export async function search({ q, cat = 'all', offset = 0, limit = 100 }) {
  const catId = CATEGORIES[cat] ?? cat;
  return callAll(() => ({ t: 'search', q, cat: catId, offset, limit }));
}

export async function latest({ cat = 'all', offset = 0, limit = 100 }) {
  return search({ q: '', cat, offset, limit });
}

const sxe = (season, ep) => (ep != null ? `S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}` : `S${String(season).padStart(2, '0')}`);

/** Movie releases: by IMDb id where the indexer supports it, else by title + year. No TMDB enrichment (caller knows the title). */
export async function movieSearch({ imdbid, q, limit = 100 }) {
  const id = imdbid ? String(imdbid).replace(/^tt/, '') : '';
  const text = { t: 'search', q, cat: CATEGORIES.movies, limit };
  return callAll(async (ix) => {
    const caps = await capsFor(ix).catch(() => ({ movie: [] }));
    if (id && caps.movie.includes('imdbid')) return { t: 'movie', imdbid: id, cat: CATEGORIES.movies, limit, fallback: q ? text : null };
    return q ? text : null;
  }, { enrichMeta: false });
}

/** TV releases: by TVDB id + season/episode where supported, else "Show S01E02". */
/** TV releases by words in their name only. */
export const tvNamed = (q, limit = 100) => callAll(async () => ({ t: 'search', q, cat: CATEGORIES.tv, limit }), { enrichMeta: false });

export async function tvSearch({ tvdbid, q, season, ep, limit = 100 }) {
  const text = q ? { t: 'search', q: `${q} ${sxe(season, ep)}`, cat: CATEGORIES.tv, limit } : null;
  return callAll(async (ix) => {
    const caps = await capsFor(ix).catch(() => ({ tv: [] }));
    const base = { t: 'tvsearch', season, ep, cat: CATEGORIES.tv, limit, fallback: text };
    if (tvdbid && caps.tv.includes('tvdbid')) return { ...base, tvdbid };
    if (q && caps.tv.includes('q')) return { ...base, q, fallback: text };
    return text;
  }, { enrichMeta: false });
}
