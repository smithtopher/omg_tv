// Setup page API (/admin/api/*), pairing (/api/pair) and access requests (/register, /api/register).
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
  config, getSettings, saveSettings, setAdminPassword, checkAdminPassword, rotateAccessToken,
  addDevice, removeDevice, removeAccountDevices,
  readSabnzbd, sabIniPath, findTool, normaliseIndexerUrl, VERSION,
} from './config.js';
import * as nzb from './newznab.js';
import * as nntp from './nntp.js';
import * as tmdb from './tmdb.js';
import * as sab from './sab.js';
import * as hls from './transcode.js';
import { recent, LOG_FILE } from './log.js';
import { clientIp, isHttps, adminAllowed, deviceName, isPrivate } from './net.js';
import { locate } from './geoip.js';
import * as activity from './activity.js';
import * as metrics from './metrics.js';
import * as maintenance from './maintenance.js';
import * as limits from './ratelimit.js';
import * as accounts from './accounts.js';
import * as ratings from './ratings.js';
import * as languages from './languages.js';
import * as relay from './relay.js';
import * as relayUsage from './relayusage.js';
import * as passwords from './passwordmap.js';
import * as notify from './notify.js';
import * as badReleases from './badreleases.js';

/* global __ADMIN_HTML__, __WATCH_HTML__, __REGISTER_HTML__, __HLS_JS__ */
// Packaged builds embed these at build time; from source they're read from disk.
const adminHtml = () => (typeof __ADMIN_HTML__ !== 'undefined' ? __ADMIN_HTML__ : fs.readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8'));
const watchHtml = () => (typeof __WATCH_HTML__ !== 'undefined' ? __WATCH_HTML__ : fs.readFileSync(new URL('../public/watch.html', import.meta.url), 'utf8'));
const registerHtml = () => (typeof __REGISTER_HTML__ !== 'undefined' ? __REGISTER_HTML__ : fs.readFileSync(new URL('../public/register.html', import.meta.url), 'utf8'));
let hlsJs = null;
const hlsJsSource = () => (hlsJs ??= typeof __HLS_JS__ !== 'undefined' ? __HLS_JS__ : fs.readFileSync(new URL('../node_modules/hls.js/dist/hls.min.js', import.meta.url), 'utf8'));

const sessions = new Map(); // id -> expiry
const SESSION_MS = 7 * 24 * 3600_000;
const REMOTE_SESSION_MS = 24 * 3600_000; // signed in from the internet (ADMIN_FROM=any)
const REMOTE_MIN_PASSWORD = 12;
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

// "View as": the browser player as someone else sees it, opened from the People list. The key lives in
// memory only, works while the setup page's sign-in does, and changes nothing of theirs (see
// VIEW_AS_POST in index.js). The page asks for a new one each time it loads.
const viewKeys = new Map(); // token -> { sid, until, device }
const VIEW_AS_MS = 4 * 3600_000;
function viewAs(sid, accountId) {
  const a = accounts.get(accountId);
  if (!a) throw Object.assign(new Error('No such account'), { status: 404 });
  if (a.status !== 'approved') throw Object.assign(new Error(`${a.email} isn't approved, so there's nothing to see`), { status: 409 });
  for (const [k, v] of viewKeys) if (v.until < Date.now() || !sessions.has(v.sid)) viewKeys.delete(k);
  const token = crypto.randomBytes(24).toString('base64url');
  viewKeys.set(token, { sid, until: Date.now() + VIEW_AS_MS, device: { id: `view-${a.id}`, name: `Setup page, viewing as ${a.email}`, accountId: a.id, viewAs: true } });
  console.log(`[admin] viewing as ${a.email}`);
  return { token, email: a.email };
}
export function viewAsDevice(token) {
  const v = viewKeys.get(token);
  return v && v.until > Date.now() && sessions.get(v.sid) > Date.now() ? v.device : null;
}

function newSession(req, ms = SESSION_MS) {
  const id = crypto.randomBytes(24).toString('base64url');
  sessions.set(id, Date.now() + ms);
  return `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ms / 1000}${isHttps(req) ? '; Secure' : ''}`;
}

// Internet sign-in (only possible with ADMIN_FROM=any) is held to stricter rules than the home
// network: a longer password, a harsher back-off per address, and a pause for everyone after 10
// wrong passwords in an hour (so guessing spread over many addresses gets nowhere).
const REMOTE_FAILS_PER_HOUR = 10;
const remoteFails = [];
function remoteLoginPaused() {
  const hourAgo = Date.now() - 3600_000;
  while (remoteFails.length && remoteFails[0] < hourAgo) remoteFails.shift();
  return remoteFails.length >= REMOTE_FAILS_PER_HOUR ? remoteFails[0] + 3600_000 - Date.now() : 0;
}

/**
 * A blank secret field means "keep the saved one", but never for a different destination: someone
 * signed in to this page could otherwise point the Usenet server, an indexer or SABnzbd at their
 * own machine, press Test, and collect the saved password or key.
 */
function keepSecret(typed, saved, sameDestination, what) {
  const t = String(typed || '').trim();
  if (t) return t;
  if (saved && !sameDestination) throw Object.assign(new Error(`Type the ${what} again: a saved one isn't sent to a different server.`), { status: 400 });
  return saved || '';
}
/** The ntfy access token: typed, or the saved one (only for the same ntfy server); '' clears it. */
function notifyToken(b, s) {
  if (b.clearToken) return '';
  const server = String(b.server || notify.DEFAULT_SERVER).trim().replace(/\/+$/, '');
  return keepSecret(b.token, s.notify?.token, server === (s.notify?.server || notify.DEFAULT_SERVER), 'ntfy access token');
}
const sameUsenet = (a, b) => String(a.host || '').trim().toLowerCase() === String(b.host || '').trim().toLowerCase()
  && Number(a.port) === Number(b.port) && (!!a.ssl || !b.ssl);

export function lanUrls() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${config.port}`);
}

/**
 * The relay sends the password map's replacements to the Usenet server, so they're bound to it like
 * any saved secret (see keepSecret): the map has to be emptied before pointing at another server.
 */
function checkMapDestination(next, saved) {
  if (passwords.size() && !sameUsenet(next, saved)) {
    throw Object.assign(new Error('The relay\'s password map holds passwords for the current Usenet server. Remove its entries first, then change the server.'), { status: 400 });
  }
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
    relay: relay.settings(),
    passwordMap: passwords.publicList(),
    notify: { ...notify.publicSettings(), suggestedTopic: notify.newTopic() },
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
        apiKey: keepSecret(ix.apiKey, old?.apiKey, normaliseIndexerUrl(ix.url) === normaliseIndexerUrl(old?.url), 'API key'),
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
      connections: Math.max(1, Math.min(nntp.MAX_CONNECTIONS, Number(u.connections ?? s.usenet.connections) || 10)),
    };
    patch.usenet.password = keepSecret(u.password, s.usenet.password, sameUsenet(patch.usenet, s.usenet), 'Usenet password');
    checkMapDestination(patch.usenet, s.usenet);
  }
  if (b.sab) {
    const url = String(b.sab.url ?? s.sab.url).trim().replace(/\/+$/, '');
    patch.sab = { url, apiKey: url ? keepSecret(b.sab.apiKey, s.sab.apiKey, url === s.sab.url, 'SABnzbd API key') : '' };
    if (!patch.sab.url) patch.sab.apiKey = '';
  }
  if (b.relay) {
    const r = relay.settings();
    const port = Number(b.relay.port ?? r.port) || relay.DEFAULT_PORT;
    if (port < 1024 || port > 65535) throw Object.assign(new Error('Relay port: use 1024 to 65535'), { status: 400 });
    if (port === Number(patch.port ?? s.port)) throw Object.assign(new Error('The relay needs a port of its own, not the server\'s'), { status: 400 });
    patch.relay = {
      enabled: !!(b.relay.enabled ?? r.enabled),
      port,
      connections: Math.max(1, Math.min(relay.MAX_CONNECTIONS, Number(b.relay.connections ?? r.connections) || relay.MAX_CONNECTIONS)),
    };
  }
  const map = Array.isArray(b.passwordMap) ? passwords.clean(b.passwordMap) : null;
  if (b.notify) patch.notify = notify.clean(b.notify, notifyToken(b.notify, s));
  if (Array.isArray(b.mediaDirs)) patch.mediaDirs = b.mediaDirs.map((d) => String(d).trim()).filter(Boolean);
  if (typeof b.encoder === 'string') patch.encoder = b.encoder;
  if (typeof b.ffmpegPath === 'string') patch.ffmpegPath = b.ffmpegPath.trim();
  const portChanged = patch.port != null && patch.port !== s.port;
  if (map) passwords.save(map);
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
    pendingAccounts: accounts.pendingCount(),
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
    const url = normaliseIndexerUrl(b.url || old?.url);
    const ix = { name: b.name || 'Indexer', url, apiKey: keepSecret(b.apiKey, old?.apiKey, url === normaliseIndexerUrl(old?.url), 'API key') };
    if (!ix.url || !ix.apiKey) throw new Error('Enter the indexer URL and API key');
    const caps = await nzb.testIndexer(ix);
    const by = [caps.movie.includes('imdbid') && 'films by IMDb id', caps.tv.includes('tvdbid') && 'TV by TVDB id'].filter(Boolean);
    return { message: `Connected${caps.server ? ` to ${caps.server}` : ''}. ${by.length ? `Searches ${by.join(' and ')}.` : 'Text search only (matching may be less exact).'}` };
  }
  if (kind === 'usenet') {
    const u = { ...s.usenet, ...b, port: Number(b.port || s.usenet.port) };
    u.password = keepSecret(b.password, s.usenet.password, sameUsenet(u, s.usenet), 'Usenet password');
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
    const url = String(b.url || s.sab.url).replace(/\/+$/, '');
    const r = await sab.test({ url, apiKey: keepSecret(b.apiKey, s.sab.apiKey, url === s.sab.url, 'SABnzbd API key') });
    return { message: `Connected to SABnzbd ${r.version}` };
  }
  if (kind === 'notify') {
    await notify.test(notify.clean({ ...b, enabled: true }, notifyToken(b, s)));
    return { message: 'Sent: check your phone' };
  }
  if (kind === 'ffmpeg') {
    const list = await hls.probeEncoders();
    return { message: list.length ? `Working encoders: ${list.filter((x) => x.works).map((x) => x.name).join(', ') || 'none'}` : 'ffmpeg not found', encoders: list };
  }
  throw Object.assign(new Error('unknown test'), { status: 404 });
}

// ---- people's own access -----------------------------------------------------------------

const whereFrom = (ip) => (isPrivate(ip) ? ip : `${ip}${locate(ip) ? ` (${locate(ip)})` : ''}`);

/** POST /api/register { email, code }: a request for access, approved on the setup page. */
async function register(req, res, ip) {
  const wait = limits.registrations.wait(ip) || limits.unauthorised.take(ip) * 1000;
  if (wait) {
    return json(res, 429, { error: `Too many requests from your network. Try again in ${limits.fmt(wait)}.`, retryAfter: Math.ceil(wait / 1000) },
      { 'Retry-After': String(Math.ceil(wait / 1000)) });
  }
  try {
    const b = await body(req);
    const stored = await accounts.register(b.email, b.code, ip, locate(ip));
    // Accepted (stored, or the email already has an account): same answer, and it counts either way.
    limits.registrations.use(ip);
    console.log(stored ? `[accounts] ${accounts.normaliseEmail(b.email)} asked for access from ${whereFrom(ip)}` : `[accounts] repeat request for an existing account from ${whereFrom(ip)}`);
    if (stored) {
      notify.send('register', {
        title: 'New access request', priority: 4, tags: ['bust_in_silhouette'],
        message: `${accounts.normaliseEmail(b.email)} from ${locate(ip) || ip} asks to watch. Approve or decline under People on the setup page.`,
      });
    }
    json(res, 200, { ok: true, message: 'Request received. Once the server\'s owner approves it, sign in on your TV or in your browser with this email and code.' });
  } catch (e) {
    json(res, e.status || 400, { error: e.status ? e.message : 'Bad request' });
  }
}

async function pairAccount(req, res, ip, b) {
  const r = await accounts.verify(b.email, b.code);
  if (r.locked) return json(res, 423, { error: 'This account is locked after too many wrong codes. Ask the server\'s owner to unlock it.' });
  if (!r.account) return wrong(res, limits.pairing, ip, 403, 'Wrong email or code');
  limits.pairing.succeed(ip);
  const a = r.account;
  if (a.status === 'pending') return json(res, 403, { error: 'Your request is still waiting for approval. Try again once the server\'s owner has approved it.' });
  if (a.status !== 'approved') return json(res, 403, { error: 'This account is suspended. Ask the server\'s owner.' });
  const name = deviceName(req);
  console.log(`[pair] ${name} at ${whereFrom(ip)} paired as ${a.email}`);
  return json(res, 200, { token: addDevice(name, ip, a.id), name: os.hostname(), email: a.email });
}

/** Setup page: approve, decline, suspend, resume, unlock, code (new code), or DELETE. */
async function accountAction(req, id, action) {
  if (req.method === 'DELETE' && !action) {
    const a = accounts.remove(id);
    for (const d of removeAccountDevices(id)) lastSeen.delete(d);
    console.log(`[accounts] deleted ${a.email}`);
    return { ok: true };
  }
  if (req.method !== 'POST') throw Object.assign(new Error('no route'), { status: 404 });
  if (action === 'decline') {
    if (accounts.get(id)?.status !== 'pending') throw Object.assign(new Error('Only a request waiting for approval can be declined'), { status: 409 });
    console.log(`[accounts] declined ${accounts.remove(id).email}`);
    return { ok: true };
  }
  if (action === 'code') {
    await accounts.setCode(id, (await body(req)).code);
    return { ok: true };
  }
  if (action === 'rating') {
    const max = String((await body(req)).max || '');
    if (max && !ratings.CHOICES.includes(max)) throw Object.assign(new Error('Unknown rating'), { status: 400 });
    accounts.setMaxRating(id, max || null);
    return { ok: true };
  }
  if (action === 'language') {
    const language = String((await body(req)).language || '');
    if (language && !Object.hasOwn(languages.CHOICES, language)) throw Object.assign(new Error('Unknown language'), { status: 400 });
    accounts.setLanguage(id, language || null);
    return { ok: true };
  }
  const fn = { approve: accounts.approve, suspend: accounts.suspend, resume: accounts.resume, unlock: accounts.unlock }[action];
  if (!fn) throw Object.assign(new Error('no route'), { status: 404 });
  fn(id);
  return { ok: true };
}

// ---- routes ------------------------------------------------------------------------------

/** Returns true if it handled the request. */
export async function handle(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);
  // HEAD as well as GET (link checkers, curl -I); Node leaves the body off HEAD replies by itself.
  const read = req.method === 'GET' || req.method === 'HEAD';
  const isSetupPage = read && (p === '/' || p === '/setup' || p === '/index.html');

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
  if (read && (p === '/watch' || p === '/watch/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(watchHtml());
    return true;
  }
  // Asking for access: anyone may, the admin approves on this page.
  if (read && (p === '/register' || p === '/register/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
    res.end(registerHtml());
    return true;
  }
  if (req.method === 'POST' && p === '/api/register') return register(req, res, ip), true;
  if (read && p === '/watch/hls.min.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
    res.end(hlsJsSource());
    return true;
  }

  // Pairing: exchange someone's email and code for a token of this device's own. (Apps before 0.8
  // sent only the old shared code, which is gone: they're told to update.)
  if (req.method === 'POST' && p === '/api/pair') {
    if (lockedOut(res, limits.pairing, ip, 'codes')) return true;
    const b = await body(req).catch(() => ({}));
    if (String(b.email || '').trim()) return pairAccount(req, res, ip, b), true;
    return json(res, 400, { error: 'The shared pairing code no longer works. Update the app, then sign in with your email and code.' }), true;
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
      const remote = !isPrivate(ip);
      // Otherwise whoever reached a fresh server over the internet first would own it.
      if (!hasPassword && remote) return json(res, 403, { error: 'Create the admin password from the server\'s own network first.' }), true;
      if (hasPassword && !sid) return json(res, 401, { error: 'Sign in first' }), true;
      const min = remote ? REMOTE_MIN_PASSWORD : 6;
      if (String(b.password || '').length < min) return json(res, 400, { error: `Use at least ${min} characters` }), true;
      setAdminPassword(b.password);
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSession(req) }), true;
    }
    if (route === 'login' && req.method === 'POST') {
      const remote = !isPrivate(ip);
      const backoff = remote ? limits.remoteLogin : limits.login;
      if (remote) {
        const paused = remoteLoginPaused();
        if (paused) {
          return json(res, 429, { error: `Signing in from the internet is paused for ${limits.fmt(paused)} after too many wrong passwords. Use the server's own network, or wait.` },
            { 'Retry-After': String(Math.ceil(paused / 1000)) }), true;
        }
      }
      if (lockedOut(res, backoff, ip, 'passwords')) return true;
      const b = await body(req);
      const pw = String(b.password || '');
      // Checked before the password itself, so this says nothing about whether a short one was right.
      if (remote && hasPassword && pw.length < REMOTE_MIN_PASSWORD) {
        remoteFails.push(Date.now());
        return wrong(res, backoff, ip, 401, `Signing in from the internet needs a password of at least ${REMOTE_MIN_PASSWORD} characters. Change it on the server's own network`), true;
      }
      if (!hasPassword || !checkAdminPassword(pw)) {
        if (remote && remoteFails.push(Date.now()) === REMOTE_FAILS_PER_HOUR) console.warn(`[admin] ${REMOTE_FAILS_PER_HOUR} wrong passwords from the internet in an hour: internet sign-in paused`);
        return wrong(res, backoff, ip, 401, 'Wrong password'), true;
      }
      backoff.succeed(ip);
      if (remote) {
        console.log(`[admin] signed in from the internet: ${ip}${locate(ip) ? ` (${locate(ip)})` : ''}`);
        return json(res, 200, { ok: true }, { 'Set-Cookie': newSession(req, REMOTE_SESSION_MS) }), true;
      }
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
    // A browser signed in to this page can watch without an account of its own.
    if (route === 'watch-token' && req.method === 'POST') {
      return json(res, 200, { token: addDevice(`${deviceName(req)} (setup sign-in)`, ip), name: os.hostname() }), true;
    }
    if (route === 'maintenance' && req.method === 'POST') {
      const b = await body(req);
      maintenance.set(!!b.on, b.message);
      return json(res, 200, { maintenance: maintenance.state() }), true;
    }
    if (route === 'activity' && req.method === 'GET') return json(res, 200, activity.snapshot()), true;
    if (route === 'metrics' && req.method === 'GET') {
      const hours = Math.min(168, Math.max(1, Number(url.searchParams.get('hours')) || 24));
      return json(res, 200, metrics.series(hours)), true;
    }
    if (route === 'history' && req.method === 'DELETE') { activity.clearHistory(); return json(res, 200, { ok: true }), true; }
    if (route === 'relay-usage' && req.method === 'GET') return json(res, 200, relayUsage.report()), true;
    if (route === 'relay-usage' && req.method === 'DELETE') { relayUsage.clear(); return json(res, 200, { ok: true }), true; }
    if (route === 'bad-releases' && req.method === 'GET') return json(res, 200, badReleases.list()), true;
    if (route === 'bad-releases/allow' && req.method === 'POST') { badReleases.allow(String((await body(req)).key || '')); return json(res, 200, badReleases.list()), true; }
    if (route === 'bad-releases' && req.method === 'DELETE') { badReleases.clear(); return json(res, 200, badReleases.list()), true; }
    if (route === 'logs' && req.method === 'GET') return json(res, 200, { lines: recent() }), true;
    if (route === 'import-sab' && req.method === 'POST') {
      const found = readSabnzbd();
      if (!found) return json(res, 404, { error: 'SABnzbd config not found on this computer' }), true;
      const s = getSettings();
      if (found.usenet) checkMapDestination(found.usenet, s.usenet);
      saveSettings({
        sab: found.sab,
        ...(found.usenet ? { usenet: found.usenet } : {}),
        mediaDirs: [...new Set([...(s.mediaDirs || []), ...(found.completeDir ? [found.completeDir] : [])])],
      });
      return json(res, 200, { ...publicSettings(), message: `Imported from ${found.file}` }), true;
    }
    if (route === 'unpair-all' && req.method === 'POST') { rotateAccessToken(); lastSeen.clear(); return json(res, 200, { ok: true }), true; }
    if (route === 'devices' && req.method === 'GET') {
      return json(res, 200, {
        devices: (getSettings().devices || []).map(({ id, name, ip: at, paired, accountId }) => ({
          id, name, ip: at, paired, lastSeen: lastSeen.get(id) || null, email: accountId ? accounts.get(accountId)?.email || null : null,
        })),
      }), true;
    }
    if (route === 'accounts' && req.method === 'GET') {
      const devices = getSettings().devices || [];
      return json(res, 200, {
        languages: languages.CHOICES,
        accounts: accounts.list().map((a) => {
          const mine = devices.filter((d) => d.accountId === a.id);
          const seen = Math.max(0, ...mine.map((d) => lastSeen.get(d.id)?.at || 0));
          return { ...a, devices: mine.length, lastSeen: seen || null };
        }),
      }), true;
    }
    const acct = route.match(/^accounts\/(\w+)(?:\/(\w+))?$/);
    if (acct && acct[2] === 'viewas' && req.method === 'POST') return json(res, 200, viewAs(sid, acct[1])), true;
    if (acct) return json(res, 200, await accountAction(req, acct[1], acct[2])), true;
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
