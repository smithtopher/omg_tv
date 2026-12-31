import './log.js'; // first: captures console output for the setup page
import { config, VERSION, APP_NAME, deviceForToken } from './config.js';
import * as admin from './admin.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dgram from 'node:dgram';
import * as nzb from './newznab.js';
import * as sab from './sab.js';
import * as library from './library.js';
import * as hls from './transcode.js';
import * as tmdb from './tmdb.js';
import { IMG } from './tmdb.js';
import * as streams from './streams.js';
import * as progress from './progress.js';
import * as recent from './recent.js';
import * as saved from './saved.js';
import * as ratings from './ratings.js';
import * as languages from './languages.js';
import * as watchlist from './watchlist.js';
import * as releases from './releases.js';
import * as bad from './badreleases.js';
import { clientIp } from './net.js';
import * as activity from './activity.js';
import * as relayUsage from './relayusage.js';
import * as geoip from './geoip.js';
import * as maintenance from './maintenance.js';
import * as limits from './ratelimit.js';
import * as accounts from './accounts.js';
import * as notify from './notify.js';
import './relay.js'; // starts the Usenet relay if it's switched on

const DISCOVERY_PORT = 32515;

// Video responses in flight, so maintenance mode (or suspending someone) can cut them off.
const mediaResponses = new Set();
const DOWNLOADS_PER_DEVICE = 2;
const downloading = new Map(); // device key -> downloads running
maintenance.onStart(() => {
  for (const res of mediaResponses) res.destroy();
  mediaResponses.clear();
});
accounts.onRevoke((accountId) => {
  for (const res of mediaResponses) if (res.req?.device?.accountId === accountId) res.destroy();
});
// HOST=127.0.0.1 when a reverse proxy on this machine is the only way in (see the README).
const HOST = process.env.HOST || '0.0.0.0';
const LOOPBACK_ONLY = /^(127\.|::1$|localhost$)/.test(HOST);
const MIME = {
  '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
};

// Default to what a Fire TV Stick 4K can decode; the app sends its real list.
const DEFAULT_CAPS = { video: ['h264', 'hevc'], audio: ['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'vorbis'], maxHeight: 2160 };

function parseCaps(q) {
  return {
    video: q.get('video') ? q.get('video').split(',') : DEFAULT_CAPS.video,
    audio: q.get('audio') ? q.get('audio').split(',') : DEFAULT_CAPS.audio,
    maxHeight: Number(q.get('maxHeight') || DEFAULT_CAPS.maxHeight),
    // Browsers only play MP4 directly; the TV app plays MKV too (and doesn't send this).
    containers: q.get('containers') ? q.get('containers').split(',') : null,
    // Can the player choose among a direct-play file's audio tracks? Browsers can't (they send 0).
    audioSelect: q.get('audioSelect') !== '0',
  };
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};

const tooMany = (res, seconds) => send(res, 429,
  { error: `Too many requests. Try again in ${limits.fmt(seconds * 1000)}.`, retryAfter: seconds },
  { 'Retry-After': String(seconds) });

async function readJson(req) {
  let s = '';
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 1e6) throw Object.assign(new Error('body too large'), { status: 413 });
  }
  return s ? JSON.parse(s) : {};
}

/** Serve a virtual (Usenet-backed) file with byte ranges, reading only what's asked for. */
async function serveSource(req, res, src, type, { filename, missing } = {}) {
  const size = src.size;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (filename) headers['Content-Disposition'] = `attachment; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
  const missingAtStart = missing?.();
  let start = 0;
  let end = size - 1;
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    start = range[1] ? Number(range[1]) : size - Number(range[2]);
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': size });
  }
  if (req.method === 'HEAD') return res.end();
  let closed = false;
  res.on('close', () => (closed = true));
  const it = src.read(start, end + 1);
  try {
    for await (const chunk of it) {
      if (closed) break;
      // A download stops rather than saving a file with zero-filled holes; the browser says it failed.
      if (missing && missing() > missingAtStart) throw new Error('articles missing from the Usenet server; download stopped');
      if (!res.write(chunk)) {
        await new Promise((r) => {
          const done = () => { res.off('drain', done); res.off('close', done); r(); };
          res.on('drain', done).on('close', done);
        });
      }
    }
  } catch (e) {
    console.error(`[stream] read ${start}-${end}: ${e.message}`);
    return res.destroy();
  } finally {
    it.return?.();
  }
  res.end();
}

function serveFile(req, res, file, { cache = false } = {}) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return send(res, 404, { error: 'not found' });
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'max-age=3600' : 'no-cache' };
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    if (start >= st.size || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}

const IMG_DIR = path.join(config.cacheDir, 'img');
fs.mkdirSync(IMG_DIR, { recursive: true });

async function serveImage(req, res, size, name) {
  const file = path.join(IMG_DIR, `${size}_${name}`);
  if (!fs.existsSync(file)) {
    try {
      const r = await fetch(`${IMG}/${size}/${name}`);
      if (!r.ok) return send(res, r.status, { error: 'image fetch failed' });
      await fs.promises.writeFile(file, Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      return send(res, 502, { error: e.message });
    }
  }
  res.writeHead(200, { 'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'max-age=604800' });
  fs.createReadStream(file).pipe(res);
}

// ---- routes -------------------------------------------------------------
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern}$`), fn });

route('GET', '/api/status', async () => {
  let sabOk = false;
  if (sab.enabled()) {
    try {
      await sab.queue();
      sabOk = true;
    } catch {}
  }
  return {
    name: os.hostname(), version: VERSION, sab: sabOk, sabEnabled: sab.enabled(),
    indexer: config.indexers.length > 0, usenet: !!config.nntp.host, tmdb: !!config.tmdbKey,
    setupUrl: admin.lanUrls()[0] || null,
    maintenance: maintenance.state() ? maintenance.body() : null,
  };
});

// Parental controls (ratings.js): every route that shows or plays titles goes through one of these.
const allowed = (req, items, titleOf) => ratings.only(progress.ownerOf(req), items, titleOf);
/** The same for finding new titles, which also keeps to the person's language (languages.js). */
const suggested = (req, items) => allowed(req, languages.only(progress.ownerOf(req), items));
const mustAllow = (req, title) => ratings.check(progress.ownerOf(req), title);
/** What a media id (an opened stream or a library file) is, for the above. */
const titleOfMedia = (item) => (item?.stream ? item.title : item?.meta);
const isLimited = (req) => !!ratings.limitOf(progress.ownerOf(req));
/** Video itself: answers and returns true when it's above this person's limit (also one set while it's playing). */
async function refused(req, res, mediaId) {
  if (!isLimited(req)) return false;
  try { await mustAllow(req, titleOfMedia(streams.get(mediaId) || library.get(mediaId))); return false; } catch (e) {
    send(res, e.status || 500, { error: e.message });
    return true;
  }
}
/** The download queue is everyone's, and only has release names: nothing for someone with a limit. */
const notLimited = (req) => { if (isLimited(req)) throw Object.assign(new Error("Downloads aren't available on your account."), { status: 403 }); };

route('GET', '/api/browse', async ({ q, req }) => ({
  items: await allowed(req, await nzb.latest({ cat: q.get('cat') || 'all', offset: Number(q.get('offset') || 0) }), (r) => r.meta),
}));

route('GET', '/api/search', async ({ q, req }) => ({
  items: await allowed(req, await nzb.search({ q: q.get('q') || '', cat: q.get('cat') || 'all', offset: Number(q.get('offset') || 0) }), (r) => r.meta),
}));

route('POST', '/api/grab', async ({ body, req }) => {
  const rel = nzb.getRelease(body.id);
  if (!rel) throw Object.assign(new Error('Unknown release; search again'), { status: 404 });
  await mustAllow(req, rel.listedFor || rel.meta);
  const r = await sab.addUrl({ url: rel.link, name: rel.title, category: rel.category });
  saved.add(progress.ownerOf(req), rel.listedFor || rel.meta);
  return r;
});

route('GET', '/api/downloads', async ({ req }) => {
  if (isLimited(req)) return { queue: { speed: '', paused: false, items: [] }, history: [] };
  const [queue, history] = await Promise.all([sab.queue(), sab.history(30)]);
  return { queue, history };
});
route('DELETE', '/api/downloads/(\\w+)', async ({ m, q, req }) => notLimited(req) || sab.remove(m[1], { deleteFiles: q.get('files') === '1' }));
route('POST', '/api/downloads/pause', async ({ req }) => notLimited(req) || sab.pauseResume(true));
route('POST', '/api/downloads/resume', async ({ req }) => notLimited(req) || sab.pauseResume(false));

route('GET', '/api/library', async ({ req }) => ({ items: (await allowed(req, await library.scan(), (it) => it.meta)).map((it) => streams.withPosition(it, progress.ownerOf(req))) }));

function mediaOr404(id) {
  const item = streams.get(id) || library.get(id);
  if (!item) throw Object.assign(new Error('Unknown media id (rescan library)'), { status: 404 });
  return item;
}

route('GET', '/api/media/(\\w+)', async ({ m, q, req }) => {
  const item = mediaOr404(m[1]);
  await mustAllow(req, titleOfMedia(item));
  const info = await library.probe(item.path, item.size);
  const decision = library.decide(info, parseCaps(q));
  const { path: _p, stream: _s, ...pub } = item;
  return { ...pub, info, decision: { mode: decision.mode, reasons: decision.reasons } };
});

// Start playback: returns a URL the TV should hand to ExoPlayer.
route('POST', '/api/media/(\\w+)/play', async ({ m, q, body, req }) => {
  const item = mediaOr404(m[1]);
  await mustAllow(req, titleOfMedia(item));
  const caps = parseCaps(q);
  const info = await library.probe(item.path, item.size);
  const decision = library.decide(info, caps, { lang: body.audioLang, index: body.audio });
  const startAt = Number(body.start || 0);
  const forceHls = body.forceHls === true;
  // Every subtitle track, so players can list them; `url` once there's a file to load (converted
  // streams only: a player that wants subtitles on a direct-play file asks again with forceHls).
  const subtitleTracks = (info.subtitles || []).map((t) => ({
    index: t.index, codec: t.codec, language: t.language, title: t.title, forced: !!t.forced, hi: !!t.hi, text: library.isTextSubtitle(t), url: null,
  }));
  // Every audio track, and which one plays (direct play: the one the player should select).
  const audio = {
    audio: (info.audio || []).map((a) => ({
      index: a.index, codec: a.codec, language: a.language, title: a.title, channels: a.channels, default: !!a.default, decodable: caps.audio.includes(a.codec),
    })),
    audioIndex: decision.audioStream?.index ?? null,
  };
  if (decision.mode === 'direct' && !forceHls) {
    const ext = item.stream ? `.${item.container}` : path.extname(item.path);
    return { mode: 'direct', url: `/media/${item.id}/file${ext}`, start: startAt, duration: info.duration, subtitles: subtitleTracks, ...audio };
  }
  const d = decision.mode === 'direct'
    ? { copyVideo: true, copyAudio: true, audioStream: decision.audioStream }
    : decision;
  const r = await hls.start({
    mediaId: item.id, file: item.path, start: startAt, decision: d, caps, clientId: body.clientId, owner: req.device?.id || req.clientIp,
    subtitles: subtitleTracks.filter((t) => t.text),
  });
  for (const t of subtitleTracks) t.url = r.subtitles.find((x) => x.index === t.index)?.url || null;
  return {
    mode: 'hls', url: r.playlist, sessionId: r.sessionId, start: r.start, subtitleStart: r.subtitleStart,
    duration: info.duration, reasons: decision.reasons, subtitles: subtitleTracks, ...audio,
  };
});

route('DELETE', '/api/hls/(\\w+)', async ({ m }) => {
  hls.stop(m[1]);
  return { ok: true };
});

route('POST', '/api/media/(\\w+)/progress', async ({ m, body, req }) => {
  const position = Number(body.position || 0);
  const duration = Number(body.duration || 0);
  activity.progress(req, m[1], position, duration);
  const watched = duration > 0 && position / duration > 0.92;
  // Streams save under their title, not the release, so any release resumes where you left off.
  // Each person has their own (see progress.js), with what the title is for the home screen rows.
  const s = streams.get(m[1]);
  if (req.device?.viewAs) return { ok: true, watched, maintenance: !!maintenance.state() };
  if (!s && !library.get(m[1])) return { ok: false, watched, maintenance: !!maintenance.state() };
  const title = s ? s.title : { type: 'library' };
  progress.set(progress.ownerOf(req), s?.progressId || m[1], { position: watched ? 0 : position, duration, watched, at: Date.now(), title });
  if (watched) watchlist.watched(progress.ownerOf(req), title);
  // Players save progress every ~10 s, so this doubles as their maintenance check.
  return { ok: true, watched, maintenance: !!maintenance.state() };
});

// ---- catalog (TMDB) + streaming from Usenet --------------------------------

const withProgress = (req, type, tmdbId, extra = {}) => ({ ...extra, progress: streams.progressFor({ type, tmdbId, ...extra }, progress.ownerOf(req)) });

route('GET', '/api/catalog/home', async ({ req }) => {
  const rows = [
    ['Trending movies', 'movie', 'trending'],
    ['Trending TV', 'tv', 'trending'],
    ['Popular movies', 'movie', 'popular'],
    ['Popular TV', 'tv', 'popular'],
    ['In cinemas', 'movie', 'now_playing'],
    ['Top rated films', 'movie', 'top_rated'],
    ['Top rated TV', 'tv', 'top_rated'],
  ];
  const lists = await Promise.all(rows.map(([, t, w]) => ratings.listPage(progress.ownerOf(req), t, w).then((r) => r.items.slice(0, 20)).catch(() => [])));
  return { rows: rows.map(([title, type, which], i) => ({ title, type, which, items: lists[i] })).filter((r, i, all) => r.items.length
    // Trending is the same as Popular for languages TMDB has no trending list of (ratings.js).
    && !all.slice(0, i).some((o) => o.type === r.type && o.items.map((x) => x.tmdbId).join() === r.items.map((x) => x.tmdbId).join())) };
});

route('GET', '/api/catalog/list/(movie|tv)/(\\w+)', async ({ m, q, req }) => ratings.listPage(progress.ownerOf(req), m[1], m[2], Number(q.get('page') || 1), q.get('year') || ''));

route('GET', '/api/catalog/genres/(movie|tv)', async ({ m }) => ({ genres: await tmdb.genres(m[1]) }));

route('GET', '/api/catalog/search', async ({ q, req }) => ({ items: await suggested(req, await tmdb.searchCatalog(q.get('q') || '')) }));

route('GET', '/api/catalog/movie/(\\d+)', async ({ m, req }) => {
  await mustAllow(req, { type: 'movie', tmdbId: Number(m[1]) });
  const d = await tmdb.details('movie', Number(m[1]));
  return { ...d, related: await suggested(req, d.related), ...withProgress(req, 'movie', d.tmdbId), onList: watchlist.has(progress.ownerOf(req), 'movie', d.tmdbId) };
});

route('GET', '/api/catalog/tv/(\\d+)', async ({ m, req }) => {
  await mustAllow(req, { type: 'tv', tmdbId: Number(m[1]) });
  const d = await tmdb.details('tv', Number(m[1]));
  return { ...d, related: await suggested(req, d.related), onList: watchlist.has(progress.ownerOf(req), 'tv', d.tmdbId) };
});

route('GET', '/api/catalog/tv/(\\d+)/season/(\\d+)', async ({ m, req }) => {
  const tmdbId = Number(m[1]);
  await mustAllow(req, { type: 'tv', tmdbId });
  const eps = await tmdb.season(tmdbId, Number(m[2]));
  return { episodes: eps.map((e) => ({ ...e, ...withProgress(req, 'tv', tmdbId, { season: e.season, episode: e.episode }) })) };
});

// Release choices for a title (for the "pick a release" list on the TV), without those known not to
// play. SABnzbd can still use some of them (it unpacks compressed archives), so with SABnzbd set up
// only those whose articles are gone are left out.
route('GET', '/api/catalog/(movie|tv)/(\\d+)/releases', async ({ m, q, req }) => {
  await mustAllow(req, { type: m[1], tmdbId: Number(m[2]) });
  const d = await tmdb.details(m[1], Number(m[2]));
  const caps = parseCaps(q);
  const title = { type: m[1], tmdbId: d.tmdbId, season: Number(q.get('season')), episode: Number(q.get('episode')) };
  const all = m[1] === 'tv' ? await releases.forEpisode(d, title.season, title.episode, caps) : await releases.forMovie(d, caps);
  for (const r of all) { const rel = nzb.getRelease(r.id); if (rel) rel.listedFor = { type: title.type, tmdbId: title.tmdbId }; } // for /api/grab
  const items = all.filter((r) => {
    const b = bad.get(r.id, title);
    return !b || (sab.enabled() && b.code !== 'gone');
  });
  return { items, hidden: all.length - items.length };
});

function titleFrom(body) {
  const t = { type: body.type === 'tv' ? 'tv' : 'movie', tmdbId: Number(body.tmdbId) };
  if (!t.tmdbId) throw Object.assign(new Error('tmdbId required'), { status: 400 });
  if (t.type === 'tv') {
    t.season = Number(body.season);
    t.episode = Number(body.episode);
    if (!t.season && t.season !== 0) throw Object.assign(new Error('season/episode required'), { status: 400 });
  }
  return t;
}

// Press play: pick the best release that can be streamed, open it, return a media item to play.
route('POST', '/api/stream/auto', async ({ q, body, req }) => {
  const title = titleFrom(body);
  await mustAllow(req, title);
  const { item, tried } = await streams.auto(title, parseCaps(q));
  return { ...streams.withPosition(streams.publicItem(item), progress.ownerOf(req)), tried };
});

// The player is near the end of an episode: look up the next one's releases now, so "Next
// episode" starts quickly. Answers at once; the lookup carries on in the background.
route('POST', '/api/stream/warm', async ({ q, body, req }) => {
  const t = titleFrom(body);
  await mustAllow(req, t);
  streams.warm(t, parseCaps(q)).catch((e) => console.warn(`[stream] warm ${streams.titleKey(t)}: ${e.message}`));
  return { ok: true };
});

// Stream one specific release.
route('POST', '/api/stream', async ({ body, req }) => {
  const title = titleFrom(body);
  await mustAllow(req, title);
  return streams.withPosition(streams.publicItem(await streams.prepare(String(body.releaseId), title)), progress.ownerOf(req));
});

// The home screen's "Continue watching" and "Watched" rows, for whoever is asking.
route('GET', '/api/recent', async ({ req }) => recent.rows(progress.ownerOf(req)));
route('GET', '/api/foryou', async ({ req }) => recent.forYou(progress.ownerOf(req)));
route('POST', '/api/recent/hide', async ({ body, req }) => recent.hide(progress.ownerOf(req), String(body.key || '')));

// "My WTF Watch List" (watchlist.js): GET the list, POST { type, tmdbId, on } to add or remove.
route('GET', '/api/watchlist', async ({ req }) => ({ items: await allowed(req, await watchlist.items(progress.ownerOf(req))) }));
route('POST', '/api/watchlist', async ({ body, req }) => {
  if (body.on !== false) await mustAllow(req, { type: body.type === 'tv' ? 'tv' : 'movie', tmdbId: Number(body.tmdbId) });
  return watchlist.set(progress.ownerOf(req), body.type, body.tmdbId, body.on !== false);
});

// "View as" (admin.js) may play things, but not change anything: what isn't listed here is refused,
// and progress and saved titles aren't kept.
const VIEW_AS_POST = /^\/api\/(stream(\/auto|\/warm)?|media\/\w+\/(play|progress)|hls\/\w+)$/;

// ---- server -------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    if (await admin.handle(req, res, url)) return;
  } catch (e) {
    return send(res, e.status || 500, { error: e.message });
  }

  // Everything the TV uses needs the token it got when pairing.
  if ((p.startsWith('/api/') || p.startsWith('/media/') || p.startsWith('/hls/') || p.startsWith('/download/'))) {
    const ip = clientIp(req);
    const key = req.headers['x-token'] || url.searchParams.get('token');
    let device = deviceForToken(key) || admin.viewAsDevice(key);
    // The server's own key is only for ffmpeg/ffprobe reading a source over loopback.
    const internal = !!device?.internal;
    if (internal && !/^(127\.|::1$|::ffff:127\.)/.test(ip)) device = null;
    if (!device) {
      // Only failed requests count against the address, so a stale device can't lock out others there.
      const wait = limits.unauthorised.take(ip);
      return wait ? tooMany(res, wait) : send(res, 401, { error: 'Not paired with this server', needsPairing: true });
    }
    // Paired with someone's email: only while their account is approved. A suspended account keeps
    // its keys (so resuming it needs no new pairing) but gets nothing.
    if (device.accountId && accounts.get(device.accountId)?.status !== 'approved') {
      const wait = limits.unauthorised.take(ip);
      return wait ? tooMany(res, wait) : send(res, 403, { error: 'This account is suspended. Ask the server\'s owner.', suspended: true });
    }
    if (device.viewAs && !['GET', 'HEAD'].includes(req.method) && !VIEW_AS_POST.test(p)) {
      return send(res, 403, { error: 'You\'re viewing as someone else, so changes are switched off.' });
    }
    // ffmpeg/ffprobe reading a source isn't a viewer.
    if (!internal) {
      admin.sawDevice(device, ip);
      Object.assign(req, { device, clientIp: ip });
      const wait = limits.forDevice(device.id, req.method, p);
      if (wait) return tooMany(res, wait);
    }
    if (maintenance.state() && !maintenance.allowed(req.method, p)) return send(res, 503, maintenance.body());
    if (p.startsWith('/media/') || p.startsWith('/hls/') || p.startsWith('/download/')) {
      mediaResponses.add(res);
      res.on('close', () => mediaResponses.delete(res));
    }
  }

  // Media bytes
  let m;
  if ((m = p.match(/^\/img\/(w\d+|original)\/([\w-]+\.(?:jpg|png))$/))) {
    const wait = limits.images.take(clientIp(req));
    return wait ? tooMany(res, wait) : serveImage(req, res, m[1], m[2]);
  }
  if ((m = p.match(/^\/media\/(\w+)\/file(\.\w+)?$/))) {
    const s = streams.get(m[1]);
    if (await refused(req, res, m[1])) return;
    if (req.method === 'GET') activity.request(req, res, m[1], 'direct play');
    if (s) return serveSource(req, res, s.stream, MIME[`.${s.container}`] || 'application/octet-stream');
    const item = library.get(m[1]);
    return item ? serveFile(req, res, item.path) : send(res, 404, { error: 'not found' });
  }
  // Save a release to the device as it is (no conversion). The name at the end is only for the browser.
  if ((m = p.match(/^\/download\/(\w+)\/[^/]+$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
    const key = req.device?.id || 'internal';
    if (req.method === 'GET' && (downloading.get(key) || 0) >= DOWNLOADS_PER_DEVICE) {
      return send(res, 429, { error: `At most ${DOWNLOADS_PER_DEVICE} downloads at a time on each device. Wait for one to finish.` });
    }
    let item;
    try {
      item = await streams.forDownload(m[1]);
      if (item) await mustAllow(req, item.title);
    } catch (e) {
      console.warn(`[download] ${m[1]}: ${e.message}`);
      return send(res, e.status || 502, { error: e.message });
    }
    if (!item) return send(res, 404, { error: 'Unknown download: choose the release again' });
    if (req.method === 'GET') {
      downloading.set(key, (downloading.get(key) || 0) + 1);
      res.on('close', () => { const n = downloading.get(key) - 1; if (n > 0) downloading.set(key, n); else downloading.delete(key); });
      activity.request(req, res, item.id, 'download');
      if (req.device && !req.device.viewAs) saved.add(progress.ownerOf(req), item.title);
      if (!req.headers.range) console.log(`[download] ${item.release} (${(item.size / 1e9).toFixed(2)} GB) to ${req.device?.name || 'a device'}`);
    }
    return serveSource(req, res, item.stream, MIME[`.${item.container}`] || 'application/octet-stream', { filename: item.saveAs, missing: item.missing });
  }
  if ((m = p.match(/^\/hls\/(\w+)\/([\w.-]+)$/))) {
    const info = hls.info(m[1]);
    if (info && await refused(req, res, info.mediaId)) return;
    if (info) activity.request(req, res, info.mediaId, info.mode);
    const f = hls.filePath(m[1], m[2]);
    return f ? serveFile(req, res, f) : send(res, 404, { error: 'session gone' });
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const match = p.match(r.re);
    if (!match) continue;
    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      return send(res, 200, await r.fn({ m: match, q: url.searchParams, body, req }));
    } catch (e) {
      // Maintenance started while this was running (e.g. opening a release): say so, not "failed".
      if (maintenance.state()) return send(res, 503, maintenance.body());
      console.error(`${req.method} ${p}:`, e.message);
      return send(res, e.status || 500, { error: e.message, ...(e.tried ? { tried: e.tried } : {}) });
    }
  }

  send(res, 404, { error: 'no route' });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use (is ${APP_NAME} already running?). Set a different port with PORT=… or on the setup page.`);
  } else {
    console.error(e.message);
  }
  process.exit(1);
});

server.listen(config.port, HOST, () => {
  const urls = admin.lanUrls();
  console.log(`${APP_NAME} server ${VERSION} on port ${config.port}`);
  console.log(`Setup page: ${urls[0] || `http://localhost:${config.port}`}  (also http://localhost:${config.port})`);
  const missing = [!config.indexers.length && 'indexer', !config.nntp.host && 'Usenet provider', !config.tmdbKey && 'TMDB key', !config.ffmpeg && 'ffmpeg'].filter(Boolean);
  if (missing.length) console.log(`Still to set up: ${missing.join(', ')}`);
  console.log(`Settings: ${config.settingsFile}`);
  notify.started();
});

// LAN discovery: the TV broadcasts "OMGTV?" and we answer with our port. Pointless (and only
// advertises us) on an internet server: off with DISCOVERY=off, or when only listening on loopback.
if (process.env.DISCOVERY !== 'off' && !LOOPBACK_ONLY) {
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('message', (msg, rinfo) => {
    if (msg.toString().trim() !== 'OMGTV?') return;
    const reply = Buffer.from(JSON.stringify({ app: 'omgtv', product: APP_NAME, name: os.hostname(), port: config.port, version: VERSION }));
    udp.send(reply, rinfo.port, rinfo.address);
  });
  udp.on('error', (e) => console.warn('discovery disabled:', e.message));
  udp.bind(DISCOVERY_PORT);
}

geoip.refresh();
saved.backfill(activity.readHistory()).catch((e) => console.warn(`[saved] ${e.message}`));

const shutdown = () => {
  notify.stopping();
  activity.flush();
  relayUsage.flush();
  hls.stopAll();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
