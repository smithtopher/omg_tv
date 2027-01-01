// Titles being streamed straight from Usenet. Each one looks like a library item to the rest of the
// server (it has an id and a `path`), except its path is our own HTTP endpoint, which reads the
// bytes from NNTP on demand. ffprobe/ffmpeg read it like any other URL; the TV reads it directly.
import crypto from 'node:crypto';
import { config } from './config.js';
import * as nzb from './newznab.js';
import * as ns from './nzbstream.js';
import * as tmdb from './tmdb.js';
import * as releases from './releases.js';
import * as bad from './badreleases.js';
import path from 'node:path';
import * as progress from './progress.js';
import { JsonStore } from './store.js';

const items = new Map(); // id -> item
const nzbCache = new Map(); // release id -> xml
// Releases being downloaded, so a browser resuming one after a server restart still finds it.
// NZB links carry indexer API keys: only the server's user may read the file.
const downloads = new JsonStore(path.join(config.dataDir, 'downloads.json'), { mode: 0o600 });
const DOWNLOAD_KEEP_MS = 7 * 24 * 3600_000;

export const titleKey = ({ type, tmdbId, season, episode }) =>
  type === 'tv' ? `tv:${tmdbId}:${season}:${episode}` : `movie:${tmdbId}`;

const hashId = (key) => 'c' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 15);

/** Stable id per title/episode, so resume points survive switching releases or restarting. */
export const idFor = (t) => hashId(titleKey(t));

/** Id of one opened release of a title. Two devices can play the same title from different
 *  releases (each ranks releases by what it can play), so each release needs its own media URL. */
const streamIdFor = (t, releaseId) => hashId(`${titleKey(t)}|${releaseId}`);

export function get(id) {
  const item = items.get(id);
  if (item) item.used = Date.now();
  return item;
}

// Opened streams stay known while anyone might come back to them (a paused player, a resumed
// download), then are forgotten so they don't pile up between restarts (≈ 0.5 MB each: the NZB's
// segment list). A player asking for a forgotten id gets "unknown media id" and opens it again;
// a download reopens its release from downloads.json.
const STREAM_KEEP_MS = 2 * 24 * 3600_000;
const PRUNE_EVERY_MS = 3600_000;
function prune() {
  const old = Date.now() - STREAM_KEEP_MS;
  let n = 0;
  for (const [id, item] of items) if (item.used < old) { items.delete(id); n++; }
  if (n) console.log(`[stream] forgot ${n} stream${n === 1 ? '' : 's'} unused for 2 days; ${items.size} still open`);
}
setInterval(prune, PRUNE_EVERY_MS).unref();

export function progressFor(t, owner) {
  const p = progress.get(owner, idFor(t));
  return p ? { position: p.position || 0, duration: p.duration || null, watched: !!p.watched } : null;
}

async function fetchNzb(rel) {
  if (nzbCache.has(rel.id)) return nzbCache.get(rel.id);
  const res = await fetch(rel.link, { headers: { 'User-Agent': 'omg-tv/0.1' } });
  const xml = await res.text();
  if (!res.ok || !xml.includes('<nzb')) throw new Error(`couldn't download NZB (HTTP ${res.status})`);
  nzbCache.set(rel.id, xml);
  if (nzbCache.size > 50) nzbCache.delete(nzbCache.keys().next().value);
  return xml;
}

function internalUrl(id, container) {
  return `http://127.0.0.1:${config.port}/media/${id}/file.${container}?token=${encodeURIComponent(config.accessToken)}`;
}

/**
 * Open one specific release for streaming. `title` = { type, tmdbId, season?, episode? }. Whether it
 * can be played is remembered for everyone (badreleases.js); one known not to is still tried here.
 */
export async function prepare(releaseId, title) {
  const rel = nzb.getRelease(releaseId);
  if (!rel) throw Object.assign(new Error('Unknown release; open the title again'), { status: 404 });
  try {
    const item = await openRelease(rel, title);
    bad.worked(rel.id, title);
    return item;
  } catch (e) {
    const kept = bad.record(rel, title, e);
    console.warn(`[stream] can't open ${rel.title}: ${e.message}${kept ? ` (${e.code}: remembered)` : ''}`);
    throw e;
  }
}

async function openRelease(rel, title) {
  const t0 = Date.now();
  const xml = await fetchNzb(rel);
  const opened = await ns.open(xml, { season: title.season, episode: title.episode });
  const id = streamIdFor(title, rel.id);
  const progressId = idFor(title);
  const meta = await tmdb.details(title.type, title.tmdbId).catch(() => null);
  const ep = title.type === 'tv' ? await tmdb.episode(title.tmdbId, title.season, title.episode).catch(() => null) : null;
  const name = title.type === 'tv'
    ? `${meta?.title || rel.parsed.title} · S${String(title.season).padStart(2, '0')}E${String(title.episode).padStart(2, '0')}${ep?.name ? ` · ${ep.name}` : ''}`
    : `${meta?.title || rel.parsed.title}${meta?.year ? ` (${meta.year})` : ''}`;
  const item = {
    id,
    progressId,
    stream: opened.source,
    path: internalUrl(id, opened.container),
    file: opened.name,
    release: rel.title,
    releaseId: rel.id,
    name,
    size: opened.size,
    kind: title.type === 'tv' ? 'tv' : 'movie',
    parsed: rel.parsed,
    container: opened.container,
    // Saved downloads are named after the release: the file inside is often obfuscated.
    saveAs: `${rel.title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')}.${opened.container}`,
    missing: opened.missing,
    title,
    meta,
    episodeMeta: ep,
    next: title.type === 'tv' ? await nextEpisode(title).catch(() => null) : null,
    used: Date.now(), // (position etc. are per person: see withPosition)
  };
  items.set(id, item);
  console.log(`[stream ${id}] ${rel.title} → ${opened.kind}${opened.encrypted ? '+aes' : ''}/${opened.container} ${(opened.size / 1e9).toFixed(2)} GB, ${opened.files} files, ready in ${Date.now() - t0} ms`);
  return item;
}

/**
 * The episode after this one that has aired: the next in the season, else the first of the next
 * season. Null after the last aired episode, and after specials (season 0), which have no order. For the players' "Next episode" offer.
 */
export async function nextEpisode(t) {
  if (t.type !== 'tv' || t.season === 0) return null;
  const today = new Date().toISOString().slice(0, 10);
  const aired = (e) => e.airDate && e.airDate <= today;
  const shape = (e) => ({ type: 'tv', tmdbId: t.tmdbId, season: e.season, episode: e.episode, name: e.name || '', still: e.still || null });
  const same = (await tmdb.season(t.tmdbId, t.season)).filter((e) => e.episode > t.episode).sort((a, b) => a.episode - b.episode)[0];
  if (same) return aired(same) ? shape(same) : null;
  const d = await tmdb.details('tv', t.tmdbId);
  const ns = (d.seasons || []).map((x) => x.number).filter((n) => n > t.season).sort((a, b) => a - b)[0];
  if (ns == null) return null;
  const first = (await tmdb.season(t.tmdbId, ns)).sort((a, b) => a.episode - b.episode)[0];
  return first && aired(first) ? shape(first) : null;
}

// Release lists looked up ahead of time ("warm"), so pressing "Next episode" doesn't wait for the
// indexer. Only the search and the NZB download: nothing touches Usenet until it's actually played.
const WARM_MS = 30 * 60_000;
const warmed = new Map(); // `${titleKey}|${caps}` -> { at, list: Promise }

function releaseList(title, caps, d) {
  const key = `${titleKey(title)}|${JSON.stringify(caps || {})}`;
  const now = Date.now();
  for (const [k, w] of warmed) if (now - w.at > WARM_MS) warmed.delete(k);
  const hit = warmed.get(key);
  // (Unless the indexer cache has dropped its releases since.)
  if (hit) return hit.list.then((l) => (!l[0] || nzb.getRelease(l[0].id) ? l : (warmed.delete(key), releaseList(title, caps, d))));
  const list = title.type === 'tv' ? releases.forEpisode(d, title.season, title.episode, caps) : releases.forMovie(d, caps);
  warmed.set(key, { at: now, list });
  list.catch(() => warmed.delete(key));
  return list;
}

function forgetList(title) {
  for (const k of warmed.keys()) if (k.startsWith(`${titleKey(title)}|`)) warmed.delete(k);
}

/** Look up a title's releases and fetch the best one's NZB now, for a quick start later. */
export async function warm(title, caps) {
  const d = await tmdb.details(title.type, title.tmdbId);
  const list = await releaseList(title, caps, d);
  const best = list.find((r) => !bad.get(r.id, title));
  const rel = best && nzb.getRelease(best.id);
  if (rel) await fetchNzb(rel).catch(() => {});
  console.log(`[stream] warmed ${titleKey(title)}: ${list.length} releases`);
}

const AUTO_TRIES = 15; // each one costs a download at the indexer
const AUTO_MS = 30_000;
const AUTO_TROUBLE = 3; // failures in a row that weren't the release's fault: trying more won't help

/** Find releases for a title and open the best one that can actually be streamed. */
export async function auto(title, caps) {
  const d = await tmdb.details(title.type, title.tmdbId);
  const all = await releaseList(title, caps, d);
  if (!all.length) throw Object.assign(new Error('No releases found on the indexer'), { status: 404 });
  const list = all.filter((r) => !bad.get(r.id, title));
  if (!list.length) throw Object.assign(new Error(`No playable release: ${all.length === 1 ? 'the only one' : `all ${all.length}`} on the indexer failed before. Try again another day.`), { status: 422 });
  const tried = [];
  const until = Date.now() + AUTO_MS;
  let trouble = 0;
  for (const r of list.slice(0, AUTO_TRIES)) {
    if (tried.length && Date.now() > until) break;
    try {
      const item = await prepare(r.id, title);
      return { item, tried };
    } catch (e) {
      tried.push({ title: r.title, reason: e.message });
      trouble = e instanceof ns.NotStreamable ? 0 : trouble + 1;
      if (trouble >= AUTO_TROUBLE) throw e;
      // Search again next time: another copy of this post may have been left out as a duplicate.
      if (!trouble) forgetList(title);
    }
  }
  const more = list.length - tried.length;
  const err = Object.assign(new Error(`None of the top ${tried.length} releases can be streamed (${tried[0]?.reason || 'unknown'}). ${more ? `Press Play again to try the other ${more}.` : 'Try again another day.'}`), { status: 422 });
  err.tried = tried;
  throw err;
}

export const publicItem = ({ stream: _s, path: _p, missing: _m, title: _t, used: _u, ...pub }) => pub;

/** A media item (stream or library file) with where this person is in it. */
export function withPosition(item, owner) {
  const p = progress.get(owner, item.progressId || item.id);
  return { ...item, position: p?.position || 0, duration: p?.duration || item.duration || null, watched: !!p?.watched };
}

/** The opened release behind a download URL, opening it again if the server restarted since. */
export async function forDownload(id) {
  const now = Date.now();
  for (const [k, d] of Object.entries(downloads.data)) if (now - d.at > DOWNLOAD_KEEP_MS) downloads.delete(k);
  let item = items.get(id);
  if (!item) {
    const saved = downloads.get(id);
    if (!saved) return null;
    if (!nzb.getRelease(saved.release.id)) nzb.restoreRelease(saved.release);
    item = await prepare(saved.release.id, saved.title);
  }
  downloads.set(id, { at: now, release: nzb.getRelease(item.releaseId), title: item.title });
  return item;
}
