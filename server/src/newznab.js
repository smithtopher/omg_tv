import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { config } from './config.js';
import { parseRelease, displayName } from './release.js';
import * as tmdb from './tmdb.js';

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

function attrMap(item) {
  const raw = item['newznab:attr'] || item.attr || [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = {};
  // Keep the first value: e.g. category comes as parent (2000) then sub (2040).
  for (const a of list) if (a && a.name && !(a.name in out)) out[a.name] = a.value;
  return out;
}

function normalise(item) {
  const attrs = attrMap(item);
  const title = String(item.title ?? '');
  const guid = typeof item.guid === 'object' ? item.guid['#text'] : item.guid;
  const link = item.enclosure?.url || item.link;
  const parsed = parseRelease(title);
  const rel = {
    id: crypto.createHash('sha1').update(String(guid || link || title)).digest('hex').slice(0, 16),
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

async function call(params, { enrichMeta = true } = {}) {
  if (!config.omg.apiKey) throw Object.assign(new Error('OMG_API_KEY is not set in server/.env'), { status: 500 });
  const url = new URL(config.omg.apiUrl);
  url.searchParams.set('apikey', config.omg.apiKey);
  if (config.omg.user) url.searchParams.set('user', config.omg.user);
  url.searchParams.set('extended', '1');
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);

  const res = await fetch(url, { headers: { 'User-Agent': 'omg-tv/0.1' } });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`Indexer HTTP ${res.status}: ${text.slice(0, 200)}`), { status: 502 });

  const doc = parser.parse(text);
  if (doc.error) {
    throw Object.assign(new Error(`Indexer error ${doc.error.code}: ${doc.error.description}`), { status: 502 });
  }
  const channel = doc.rss?.channel;
  if (!channel) throw Object.assign(new Error(`Unexpected indexer response: ${text.slice(0, 200)}`), { status: 502 });
  const items = channel.item ? (Array.isArray(channel.item) ? channel.item : [channel.item]) : [];
  const rels = items.map(normalise);
  if (!enrichMeta) {
    for (const r of rels) r.kind = kindOf(r);
    return rels;
  }
  return enrich(rels);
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
  return call({ t: 'search', q, cat: catId, offset, limit });
}

export async function latest({ cat = 'all', offset = 0, limit = 100 }) {
  return search({ q: '', cat, offset, limit });
}

/** Movie releases by IMDb id (falls back to a title search). No TMDB enrichment: the caller knows the title. */
export async function movieSearch({ imdbid, q, limit = 100 }) {
  const id = imdbid ? String(imdbid).replace(/^tt/, '') : '';
  let r = id ? await call({ t: 'movie', imdbid: id, cat: CATEGORIES.movies, limit }, { enrichMeta: false }) : [];
  if (!r.length && q) r = await call({ t: 'search', q, cat: CATEGORIES.movies, limit }, { enrichMeta: false });
  return r;
}

/** TV releases by TVDB id + season (+ episode). Falls back to "Show S01E02" text search. */
export async function tvSearch({ tvdbid, q, season, ep, limit = 100 }) {
  let r = tvdbid ? await call({ t: 'tvsearch', tvdbid, season, ep, cat: CATEGORIES.tv, limit }, { enrichMeta: false }) : [];
  if (!r.length && q) {
    const tag = ep != null ? `S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}` : `S${String(season).padStart(2, '0')}`;
    r = await call({ t: 'search', q: `${q} ${tag}`, cat: CATEGORIES.tv, limit }, { enrichMeta: false });
  }
  return r;
}

export async function caps() {
  const url = new URL(config.omg.apiUrl);
  url.searchParams.set('t', 'caps');
  url.searchParams.set('apikey', config.omg.apiKey);
  const res = await fetch(url);
  return parser.parse(await res.text());
}
