// Setup page API (/admin/api/*) and TV pairing (/api/pair).
//
// The setup page is protected by an admin password chosen on first visit, and is only served to
// the local network (or Tailscale, or an SSH tunnel) unless ADMIN_FROM=any. Saved secrets are never
// sent back to the browser: the page only learns whether each one is set, and leaving a secret
// field blank keeps the saved value.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  config, getSettings, saveSettings, setAdminPassword, checkAdminPassword, newPairingCode, rotateAccessToken,
  addDevice, removeDevice,
  readSabnzbd, sabIniPath, findTool, normaliseIndexerUrl, VERSION,
} from './config.js';
import * as nzb from './newznab.js';
import * as nntp from './nntp.js';
import * as tmdb from './tmdb.js';
import * as sab from './sab.js';
import * as hls from './transcode.js';
import { recent, LOG_FILE } from './log.js';
import { clientIp, isHttps, adminAllowed, deviceName } from './net.js';
import * as activity from './activity.js';
import * as maintenance from './maintenance.js';
import * as limits from './ratelimit.js';

/* global __ADMIN_HTML__, __WATCH_HTML__, __HLS_JS__ */
// Packaged builds embed these at build time; from source they're read from disk.
const adminHtml = () => (typeof __ADMIN_HTML__ !== 'undefined' ? __ADMIN_HTML__ : fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8'));
const watchHtml = () => (typeof __WATCH_HTML__ !== 'undefined' ? __WATCH_HTML__ : fs.readFileSync(new URL('../public/watch.html', import.meta.url), 'utf8'));
let hlsJs = null;
const hlsJsSource = () => (hlsJs ??= typeof __HLS_JS__ !== 'undefined' ? __HLS_JS__ : fs.readFileSync(new URL('../node_modules/hls.js/dist/hls.min.js', import.meta.url), 'utf8'));

const sessions = new Map(); // id -> expiry
const SESSION_MS = 7 * 24 * 3600_000;
const COOKIE = 'wtflicks_admin';

// ---- small helpers -------------------------------------------------------------------

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};

async function body(req) {
  let s = '';
  for await (const c of req) {
    s += c;
    if (s.length > 1e6) throw Object.assign(new Error('body too large'), { status: 413 });
  }
  return s ? JSON.parse(s) : {};
}

// Wrong pairing codes and passwords back off per address (see ratelimit.js): 3 free tries, then
// 30 s, 1 min, 2 min, ... up to an hour. The answer says how long, in words and in Retry-After.
function lockedOut(res, backoff, ip, what) {
  const wait = backoff.wait(ip);
  if (!wait) return false;
  json(res, 429, { error: `Too many wrong ${what}. Try again in ${limits.fmt(wait)}.`, retryAfter: Math.ceil(wait / 1000) },
    { 'Retry-After': String(Math.ceil(wait / 1000)) });
  return true;
}
function wrong(res, backoff, ip, status, error) {
  const lock = backoff.fail(ip);
  json(res, status, { error: lock ? `${error}. Too many wrong tries: wait ${limits.fmt(lock)} before trying again.` : error },
    lock ? { 'Retry-After': String(Math.ceil(lock / 1000)) } : {});
}

// The per-IP throttle doesn't stop guessing spread over many addresses, so the code also stops
// working after this many wrong guesses in total, until a new one is made on the setup page.
// That caps an attacker's chance of guessing a 6-digit code at 1 in 50,000.
const MAX_PAIR_FAILS = 20;
const pairFails = { code: null, n: 0 };
function pairingLocked() {
  const code = getSettings().pairingCode;
  if (pairFails.code !== code) Object.assign(pairFails, { code, n: 0 });
  return pairFails.n >= MAX_PAIR_FAILS;
}

// Paired devices: last time each was seen (kept in memory, not written to disk on every request).
const lastSeen = new Map();
export const sawDevice = (device, ip) => device.id && lastSeen.set(device.id, { at: Date.now(), ip });

function sessionOf(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`${COOKIE}=([\\w-]+)`));
  if (!m) return null;
  const exp = sessions.get(m[1]);
  if (!exp || exp < Date.now()) return null;
  return m[1];
}

function newSession(req) {
  const id = crypto.randomBytes(24).toString('base64url');
  sessions.set(id, Date.now() + SESSION_MS);
  return `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${isHttps(req) ? '; Secure' : ''}`;
}

export function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${config.port}`);
}

const last4 = (s) => (s ? `…${String(s).slice(-4)}` : '');

function publicSettings() {
  const s = getSettings();
  return {
    port: s.port,
    tmdbKeySet: !!s.tmdbKey,
    tmdbKeyHint: last4(s.tmdbKey),
    indexers: (s.indexers || []).map((ix) => ({ id: ix.id, name: ix.name, url: ix.url, enabled: ix.enabled !== false, apiKeySet: !!ix.apiKey, apiKeyHint: last4(ix.apiKey) })),
    usenet: { host: s.usenet.host, port: s.usenet.port, ssl: s.usenet.ssl, username: s.usenet.username, connections: s.usenet.connections, passwordSet: !!s.usenet.password },
    sab: { url: s.sab.url, apiKeySet: !!s.sab.apiKey },
    mediaDirs: s.mediaDirs || [],
    encoder: s.encoder || 'auto',
    ffmpegPath: s.ffmpegPath || '',
  };
}

/** Apply an edit from the page. Blank secrets keep their saved values. */
function applyEdit(b) {
  const s = getSettings();
  const patch = {};
  if (b.port != null) patch.port = Math.max(1024, Math.min(65535, Number(b.port) || 32500));
  if (typeof b.tmdbKey === 'string' && b.tmdbKey.trim()) patch.tmdbKey = b.tmdbKey.trim();
  if (Array.isArray(b.indexers)) {
    patch.indexers = b.indexers.map((ix) => {
      const old = s.indexers.find((o) => o.id === ix.id);
      return {
        id: old?.id || crypto.randomBytes(4).toString('hex'),
        name: String(ix.name || '').trim() || new URL(normaliseIndexerUrl(ix.url) || 'https://indexer').hostname,
        url: normaliseIndexerUrl(ix.url),
        apiKey: String(ix.apiKey || '').trim() || old?.apiKey || '',
        enabled: ix.enabled !== false,
      };
    }).filter((ix) => ix.url);
  }
  if (b.usenet) {
    const u = b.usenet;
    patch.usenet = {
      host: String(u.host ?? s.usenet.host).trim(),
      port: Number(u.port ?? s.usenet.port) || 563,
      ssl: u.ssl ?? s.usenet.ssl,
      username: String(u.username ?? s.usenet.username).trim(),
      password: String(u.password || '') || s.usenet.password,
      connections: Math.max(1, Math.min(50, Number(u.connections ?? s.usenet.connections) || 10)),
    };
  }
  if (b.sab) {
    patch.sab = { url: String(b.sab.url ?? s.sab.url).trim().replace(/\/+$/, ''), apiKey: String(b.sab.apiKey || '').trim() || s.sab.apiKey };
    if (!patch.sab.url) patch.sab.apiKey = '';
  }
  if (Array.isArray(b.mediaDirs)) patch.mediaDirs = b.mediaDirs.map((d) => String(d).trim()).filter(Boolean);
  if (typeof b.encoder === 'string') patch.encoder = b.encoder;
  if (typeof b.ffmpegPath === 'string') patch.ffmpegPath = b.ffmpegPath.trim();
  const portChanged = patch.port != null && patch.port !== s.port;
  saveSettings(patch);
  return { portChanged };
}

function ffmpegVersion() {
  return new Promise((resolve) => {
    if (!config.ffmpeg) return resolve(null);
    execFile(config.ffmpeg, ['-version'], { timeout: 10_000 }, (err, out) => resolve(err ? null : String(out).split('\n')[0]));
  });
}

async function status() {
  const s = getSettings();
  return {
    version: VERSION,
    platform: `${process.platform}-${process.arch}`,
    hostname: os.hostname(),
    port: config.port,
    urls: lanUrls(),
    pairingCode: s.pairingCode,
    pairingLocked: pairingLocked(),
    maintenance: maintenance.state(),
    configured: {
      indexer: config.indexers.length > 0,
      usenet: !!(config.nntp.host && config.nntp.username),
      tmdb: !!config.tmdbKey,
      sab: sab.enabled(),
    },
    ffmpeg: { path: config.ffmpeg, ffprobe: config.ffprobe, version: await ffmpegVersion(), encoder: config.ffmpeg ? await hls.encoder() : null },
    sabnzbdFound: sabIniPath(),
    dataDir: config.dataDir,
    logFile: LOG_FILE,
  };
}

// ---- tests (use the typed value, or the saved one when the field was left blank) ---------

async function runTest(kind, b) {
  const s = getSettings();
  if (kind === 'indexer') {
    const old = s.indexers.find((o) => o.id === b.id);
    const ix = { name: b.name || 'Indexer', url: normaliseIndexerUrl(b.url || old?.url), apiKey: String(b.apiKey || '').trim() || old?.apiKey || '' };
    if (!ix.url || !ix.apiKey) throw new Error('Enter the indexer URL and API key');
    const caps = await nzb.testIndexer(ix);
    const by = [caps.movie.includes('imdbid') && 'films by IMDb id', caps.tv.includes('tvdbid') && 'TV by TVDB id'].filter(Boolean);
    return { message: `Connected${caps.server ? ` to ${caps.server}` : ''}. ${by.length ? `Searches ${by.join(' and ')}.` : 'Text search only (matching may be less exact).'}` };
  }
  if (kind === 'usenet') {
    const u = { ...s.usenet, ...b, port: Number(b.port || s.usenet.port), password: b.password || s.usenet.password };
    if (!u.host) throw new Error('Enter the server address');
    const r = await nntp.testServer(u);
    return { message: `Logged in to ${u.host} (${r.ms} ms)` };
  }
  if (kind === 'tmdb') {
    const key = String(b.tmdbKey || '').trim() || s.tmdbKey;
    if (!key) throw new Error('Enter a TMDB key');
    await tmdb.testKey(key);
    return { message: 'TMDB key works' };
  }
  if (kind === 'sab') {
    const r = await sab.test({ url: String(b.url || s.sab.url).replace(/\/+$/, ''), apiKey: String(b.apiKey || '').trim() || s.sab.apiKey });
    return { message: `Connected to SABnzbd ${r.version}` };
  }
  if (kind === 'ffmpeg') {
    const list = await hls.probeEncoders();
    return { message: list.length ? `Working encoders: ${list.filter((x) => x.works).map((x) => x.name).join(', ') || 'none'}` : 'ffmpeg not found', encoders: list };
  }
  throw Object.assign(new Error('unknown test'), { status: 404 });
}

// ---- routes ------------------------------------------------------------------------------

/** Returns true if it handled the request. */
export async function handle(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);
  const isSetupPage = req.method === 'GET' && (p === '/' || p === '/setup' || p === '/index.html');

  if ((isSetupPage || p.startsWith('/admin/')) && !adminAllowed(req)) {
    if (isSetupPage) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('The WTFlicks setup page is only available on the server\'s own network.\nTo watch, open /watch.\n');
    } else {
      json(res, 403, { error: 'The setup page is only available on the server\'s own network' });
    }
    return true;
  }

  if (isSetupPage) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(adminHtml());
    return true;
  }

  // The browser player (desktop client).
  if (req.method === 'GET' && (p === '/watch' || p === '/watch/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(watchHtml());
    return true;
  }
  if (req.method === 'GET' && p === '/watch/hls.min.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
    res.end(hlsJsSource());
    return true;
  }

  // Pairing: exchange the 6-digit code shown on the setup page for a token of this device's own.
  if (req.method === 'POST' && p === '/api/pair') {
    if (lockedOut(res, limits.pairing, ip, 'pairing codes')) return true;
    if (pairingLocked()) return json(res, 423, { error: 'Pairing is locked after too many wrong codes. Make a new code on the setup page.' }), true;
    const b = await body(req).catch(() => ({}));
    const want = Buffer.from(String(getSettings().pairingCode));
    const got = Buffer.from(String(b.code || '').trim());
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      if (++pairFails.n === MAX_PAIR_FAILS) console.warn(`[pair] ${MAX_PAIR_FAILS} wrong pairing codes: pairing locked until a new code is made`);
      return wrong(res, limits.pairing, ip, 403, 'Wrong pairing code'), true;
    }
    limits.pairing.succeed(ip);
    const name = deviceName(req);
    console.log(`[pair] ${name} at ${ip} paired`);
    return json(res, 200, { token: addDevice(name, ip), name: os.hostname() }), true;
  }

  if (!p.startsWith('/admin/api/')) return false;
  const route = p.slice('/admin/api/'.length);
  // Our page sends this header; a cross-site form can't, which blocks CSRF.
  if (req.method !== 'GET' && req.headers['x-wtflicks'] !== '1') return json(res, 403, { error: 'bad request' }), true;

  try {
    const hasPassword = !!getSettings().adminPasswordHash;
    const sid = sessionOf(req);

    if (route === 'state' && req.method === 'GET') {
      return json(res, 200, { hasPassword, loggedIn: !!sid, version: VERSION }), true;
    }
    if (route === 'password' && req.method === 'POST') {
      const b = await body(req);
      if (hasPassword && !sid) return json(res, 401, { error: 'Sign in first' }), true;
      if (String(b.password || '').length < 6) return json(res, 400, { error: 'Use at least 6 characters' }), true;
      setAdminPassword(b.password);
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSession(req) }), true;
    }
    if (route === 'login' && req.method === 'POST') {
      if (lockedOut(res, limits.login, ip, 'passwords')) return true;
      const b = await body(req);
      if (!hasPassword || !checkAdminPassword(b.password || '')) return wrong(res, limits.login, ip, 401, 'Wrong password'), true;
      limits.login.succeed(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSession(req) }), true;
    }
    if (route === 'logout' && req.method === 'POST') {
      if (sid) sessions.delete(sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` }), true;
    }

    if (!sid) return json(res, 401, { error: hasPassword ? 'Sign in first' : 'Create an admin password first' }), true;

    if (route === 'status' && req.method === 'GET') return json(res, 200, await status()), true;
    if (route === 'settings' && req.method === 'GET') return json(res, 200, publicSettings()), true;
    if (route === 'settings' && req.method === 'PUT') {
      const r = applyEdit(await body(req));
      return json(res, 200, { ...publicSettings(), ...r }), true;
    }
    // A browser signed in to this page can watch without typing the pairing code.
    if (route === 'watch-token' && req.method === 'POST') {
      return json(res, 200, { token: addDevice(`${deviceName(req)} (setup sign-in)`, ip), name: os.hostname() }), true;
    }
    if (route === 'maintenance' && req.method === 'POST') {
      const b = await body(req);
      maintenance.set(!!b.on, b.message);
      return json(res, 200, { maintenance: maintenance.state() }), true;
    }
    if (route === 'activity' && req.method === 'GET') return json(res, 200, activity.snapshot()), true;
    if (route === 'history' && req.method === 'DELETE') { activity.clearHistory(); return json(res, 200, { ok: true }), true; }
    if (route === 'logs' && req.method === 'GET') return json(res, 200, { lines: recent() }), true;
    if (route === 'import-sab' && req.method === 'POST') {
      const found = readSabnzbd();
      if (!found) return json(res, 404, { error: 'SABnzbd config not found on this computer' }), true;
      const s = getSettings();
      saveSettings({
        sab: found.sab,
        ...(found.usenet ? { usenet: found.usenet } : {}),
        mediaDirs: [...new Set([...(s.mediaDirs || []), ...(found.completeDir ? [found.completeDir] : [])])],
      });
      return json(res, 200, { ...publicSettings(), message: `Imported from ${found.file}` }), true;
    }
    if (route === 'pairing/new' && req.method === 'POST') { newPairingCode(); return json(res, 200, { pairingCode: getSettings().pairingCode }), true; }
    if (route === 'unpair-all' && req.method === 'POST') { rotateAccessToken(); lastSeen.clear(); return json(res, 200, { pairingCode: getSettings().pairingCode }), true; }
    if (route === 'devices' && req.method === 'GET') {
      return json(res, 200, {
        devices: (getSettings().devices || []).map(({ id, name, ip: at, paired }) => ({ id, name, ip: at, paired, lastSeen: lastSeen.get(id) || null })),
      }), true;
    }
    const dev = route.match(/^devices\/(\w+)$/);
    if (dev && req.method === 'DELETE') { removeDevice(dev[1]); lastSeen.delete(dev[1]); return json(res, 200, { ok: true }), true; }
    if (route === 'rescan-tools' && req.method === 'POST') { saveSettings({}); return json(res, 200, { ffmpeg: findTool('ffmpeg') }), true; }

    const t = route.match(/^test\/(\w+)$/);
    if (t && req.method === 'POST') {
      try {
        return json(res, 200, { ok: true, ...(await runTest(t[1], await body(req))) }), true;
      } catch (e) {
        return json(res, 200, { ok: false, message: e.message }), true;
      }
    }
    return json(res, 404, { error: 'no route' }), true;
  } catch (e) {
    console.error(`admin ${route}: ${e.message}`);
    return json(res, e.status || 500, { error: e.message }), true;
  }
}
