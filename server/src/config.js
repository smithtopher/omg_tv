// Settings live in a JSON file in the user's normal app-data folder and are edited from the web
// setup page. On first run we seed them from .env (developer setups) and from SABnzbd's own config
// if it's installed, so most people only need to add an indexer and a TMDB key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { APP_NAME, VERSION } from './version.js';

export { APP_NAME, VERSION };

// Source checkout root (only meaningful when running from source, not from the packaged binary).
let SRC_ROOT = null;
try {
  SRC_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
} catch {}

const home = os.homedir();
const env = process.env;

function platformDirs() {
  if (env.WTFLICKS_DATA) return { data: env.WTFLICKS_DATA, cache: path.join(env.WTFLICKS_DATA, 'cache') };
  if (process.platform === 'darwin') {
    return { data: path.join(home, 'Library/Application Support', APP_NAME), cache: path.join(home, 'Library/Caches', APP_NAME) };
  }
  if (process.platform === 'win32') {
    const appdata = env.APPDATA || path.join(home, 'AppData/Roaming');
    const local = env.LOCALAPPDATA || path.join(home, 'AppData/Local');
    return { data: path.join(appdata, APP_NAME), cache: path.join(local, APP_NAME, 'Cache') };
  }
  return {
    data: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'wtflicks'),
    cache: path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'wtflicks'),
  };
}

const dirs = platformDirs();
fs.mkdirSync(dirs.data, { recursive: true });
fs.mkdirSync(dirs.cache, { recursive: true });
const SETTINGS_FILE = path.join(dirs.data, 'config.json');

// ---- .env (developer convenience) ----------------------------------------------------

function loadDotEnv(file) {
  if (!file || !fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (env[m[1]] === undefined) env[m[1]] = v;
  }
}
if (SRC_ROOT) loadDotEnv(path.join(SRC_ROOT, '.env'));

// ---- SABnzbd import ---------------------------------------------------------------------

export function sabIniPath() {
  const c = [];
  if (process.platform === 'darwin') c.push(path.join(home, 'Library/Application Support/SABnzbd/sabnzbd.ini'));
  if (process.platform === 'win32') {
    c.push(path.join(env.LOCALAPPDATA || '', 'sabnzbd/sabnzbd.ini'), path.join(env.APPDATA || '', 'sabnzbd/sabnzbd.ini'));
  }
  c.push(path.join(home, '.sabnzbd/sabnzbd.ini'), path.join(home, '.config/sabnzbd/sabnzbd.ini'));
  return c.find((f) => f && fs.existsSync(f)) || null;
}

/** Read SABnzbd's config: its API address/key, the Usenet server it uses, and its completed folder. */
export function readSabnzbd() {
  const file = sabIniPath();
  if (!file) return null;
  const misc = {};
  const servers = [];
  let section = '';
  let server = null;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const sub = line.match(/^\[\[([^\]]+)\]\]\s*$/);
    if (sub) {
      server = section === 'servers' ? { name: sub[1] } : null;
      if (server) servers.push(server);
      continue;
    }
    const s = line.match(/^\[([^\[\]]+)\]\s*$/);
    if (s) { section = s[1]; server = null; continue; }
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (!m) continue;
    const v = m[2].trim().replace(/^"(.*)"$/, '$1');
    if (section === 'misc') misc[m[1]] = v;
    else if (server) server[m[1]] = v;
  }
  const host = misc.host && !['0.0.0.0', '::', ''].includes(misc.host) ? misc.host : '127.0.0.1';
  const best = servers.filter((x) => x.enable !== '0' && x.host).sort((a, b) => Number(a.priority || 0) - Number(b.priority || 0))[0];
  const baseDir = path.dirname(file);
  const dir = (d) => (d ? (path.isAbsolute(d) ? d : path.join(process.platform === 'darwin' ? home : baseDir, d)) : null);
  return {
    file,
    sab: { url: `http://${host}:${misc.port || 8080}`, apiKey: misc.api_key || '' },
    usenet: best ? {
      host: best.host,
      port: Number(best.port || 563),
      ssl: best.ssl !== '0',
      username: best.username || '',
      password: best.password || '',
      // Leave SABnzbd headroom on the provider's connection limit
      connections: Math.max(4, Math.floor(Number(best.connections || 20) / 2)),
    } : null,
    completeDir: dir(misc.complete_dir),
  };
}

// ---- settings ---------------------------------------------------------------------------


function defaults() {
  return {
    port: 32500,
    tmdbKey: '',
    indexers: [], // { id, name, url, apiKey, enabled }
    usenet: { host: '', port: 563, ssl: true, username: '', password: '', connections: 10 },
    sab: { url: '', apiKey: '' },
    mediaDirs: [],
    encoder: 'auto',
    ffmpegPath: '',
    adminPasswordHash: '',
    accessToken: crypto.randomBytes(24).toString('base64url'), // only for the server's own ffmpeg reads over loopback
    devices: [], // { id, name, ip, paired, tokenHash, accountId | setup }: each paired TV or browser has its own token
  };
}

/** First run: pull in whatever we can find so existing setups keep working. */
function seed() {
  const s = defaults();
  if (env.PORT) s.port = Number(env.PORT);
  if (env.TMDB_API_KEY) s.tmdbKey = env.TMDB_API_KEY;
  const omgKey = env.OMG_API_KEY || env.INDEXER_API_KEY;
  if (omgKey) {
    s.indexers.push({
      id: crypto.randomBytes(4).toString('hex'),
      name: env.INDEXER_NAME || (env.OMG_API_KEY ? 'omgwtfnzbs' : 'Indexer'),
      url: env.INDEXER_URL || env.OMG_API_URL || 'https://api.omgwtfnzbs.org/api',
      apiKey: omgKey,
      enabled: true,
    });
  }
  const sab = readSabnzbd();
  if (sab) {
    s.sab = sab.sab;
    if (sab.usenet) s.usenet = sab.usenet;
    if (sab.completeDir) s.mediaDirs.push(sab.completeDir);
  }
  if (env.SAB_URL) s.sab.url = env.SAB_URL;
  if (env.SAB_API_KEY) s.sab.apiKey = env.SAB_API_KEY;
  if (env.NNTP_HOST) s.usenet.host = env.NNTP_HOST;
  if (env.NNTP_PORT) s.usenet.port = Number(env.NNTP_PORT);
  if (env.NNTP_SSL) s.usenet.ssl = env.NNTP_SSL !== '0';
  if (env.NNTP_USER) s.usenet.username = env.NNTP_USER;
  if (env.NNTP_PASS) s.usenet.password = env.NNTP_PASS;
  if (env.NNTP_CONNECTIONS) s.usenet.connections = Number(env.NNTP_CONNECTIONS);
  for (const d of (env.MEDIA_DIRS || '').split(',').map((x) => x.trim()).filter(Boolean)) s.mediaDirs.push(d);
  // Old source checkouts kept data next to the code; bring watch progress and caches along.
  if (SRC_ROOT) {
    for (const f of ['tmdb.json', 'progress.json', 'probe.json']) {
      const from = path.join(SRC_ROOT, 'data', f);
      const to = path.join(dirs.data, f);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to);
    }
  }
  return s;
}

function writeSettings(s) {
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
}

let settings;
let firstRun = false;
try {
  settings = { ...defaults(), ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
} catch {
  settings = seed();
  firstRun = true;
  writeSettings(settings);
}
if (env.PORT) settings.port = Number(env.PORT); // handy for running a second copy

// The shared 6-digit pairing code is gone (since 0.8.11): people sign in with their own email and
// code. Unpair every device paired with the shared code, and give the server's own key (which TVs
// before 0.5 shared) a new value, so nothing handed out with either still works.
if ('pairingCode' in settings) {
  const devices = settings.devices || [];
  const kept = devices
    .filter((d) => d.accountId || d.setup || /\(setup sign-in\)$/.test(d.name || ''))
    .map((d) => (d.accountId ? d : { ...d, setup: true }));
  const { pairingCode, ...rest } = settings;
  settings = { ...rest, devices: kept, accessToken: crypto.randomBytes(24).toString('base64url') };
  writeSettings(settings);
  console.log(`Shared pairing code retired: ${devices.length - kept.length} device(s) paired with it unpaired`);
}

// ---- tools (ffmpeg / ffprobe) -----------------------------------------------------------

/** Find ffmpeg/ffprobe: setting, env, next to our binary, PATH, then the usual install spots. */
export function findTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const local = env.LOCALAPPDATA || '';
  const dirsToTry = [
    settings.ffmpegPath ? path.dirname(settings.ffmpegPath) : null,
    env.FFMPEG_DIR,
    path.dirname(process.execPath),
    path.join(dirs.data, 'bin'),
    ...(env.PATH || '').split(path.delimiter),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'] : []),
    ...(process.platform === 'win32'
      ? [path.join(local, 'Microsoft/WinGet/Links'), 'C:/ffmpeg/bin', path.join(env.ProgramFiles || 'C:/Program Files', 'ffmpeg/bin'), path.join(env.ChocolateyInstall || 'C:/ProgramData/chocolatey', 'bin')]
      : []),
    ...(process.platform === 'linux' ? ['/usr/bin', '/usr/local/bin', '/snap/bin'] : []),
  ];
  // winget's Gyan.FFmpeg unpacks to ...\Packages\Gyan.FFmpeg*\ffmpeg-*\bin
  if (process.platform === 'win32') {
    const pk = path.join(local, 'Microsoft/WinGet/Packages');
    try {
      for (const d of fs.readdirSync(pk).filter((x) => /ffmpeg/i.test(x))) {
        for (const sub of fs.readdirSync(path.join(pk, d))) dirsToTry.push(path.join(pk, d, sub, 'bin'));
      }
    } catch {}
  }
  for (const d of dirsToTry) {
    if (!d) continue;
    const f = path.join(d, exe);
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

// ---- the live config other modules read -----------------------------------------------------

const normUrl = (u) => {
  let s = String(u || '').trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = `https://${s}`;
  if (s && !/\/api$/i.test(s)) s += '/api';
  return s;
};

export const events = new EventEmitter();
export const config = {
  dataDir: dirs.data,
  cacheDir: dirs.cache,
  settingsFile: SETTINGS_FILE,
  firstRun,
};

function apply() {
  const s = settings;
  Object.assign(config, {
    port: Number(s.port) || 32500,
    tmdbKey: s.tmdbKey || '',
    indexers: (s.indexers || []).map((ix) => ({ ...ix, url: normUrl(ix.url) })).filter((ix) => ix.enabled !== false && ix.url && ix.apiKey),
    nntp: { ...defaults().usenet, ...s.usenet, port: Number(s.usenet?.port) || 563, connections: Number(s.usenet?.connections) || 10 },
    sab: { url: (s.sab?.url || '').replace(/\/+$/, ''), apiKey: s.sab?.apiKey || '' },
    mediaDirs: [...new Set(s.mediaDirs || [])],
    accessToken: s.accessToken,
    encoder: s.encoder || 'auto',
    ffmpeg: findTool('ffmpeg'),
    ffprobe: findTool('ffprobe'),
  });
}
apply();

export function getSettings() {
  return settings;
}

/** Merge a patch into the saved settings and apply it live. */
export function saveSettings(patch) {
  settings = { ...settings, ...patch };
  writeSettings(settings);
  const before = JSON.stringify(config.nntp);
  apply();
  if (JSON.stringify(config.nntp) !== before) events.emit('usenet-changed');
  events.emit('changed');
  return settings;
}

// Unpair everything: no devices, and a new internal key.
export const rotateAccessToken = () => saveSettings({ accessToken: crypto.randomBytes(24).toString('base64url'), devices: [] });

// ---- paired devices ----------------------------------------------------------------------
// We keep only a hash of each device's token, so the settings file can't be used to impersonate one.
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('base64url');

/** A new device key: `accountId` when paired with someone's email and code, else a browser signed in to the setup page. */
export function addDevice(name, ip, accountId = null) {
  const token = crypto.randomBytes(24).toString('base64url');
  const device = { id: crypto.randomBytes(6).toString('hex'), name, ip, paired: Date.now(), tokenHash: tokenHash(token), ...(accountId ? { accountId } : { setup: true }) };
  saveSettings({ devices: [...(settings.devices || []), device] });
  return token;
}
export const removeDevice = (id) => saveSettings({ devices: (settings.devices || []).filter((d) => d.id !== id) });
/** Unpair every device of an account; returns their ids. */
export function removeAccountDevices(accountId) {
  const gone = (settings.devices || []).filter((d) => d.accountId === accountId).map((d) => d.id);
  if (gone.length) saveSettings({ devices: settings.devices.filter((d) => d.accountId !== accountId) });
  return gone;
}

/** The device a token belongs to, { internal: true } for the server's own key (loopback only), or null. */
export function deviceForToken(token) {
  if (!token) return null;
  const h = tokenHash(token);
  if (crypto.timingSafeEqual(Buffer.from(h), Buffer.from(tokenHash(settings.accessToken)))) return { internal: true };
  return (settings.devices || []).find((d) => d.tokenHash === h && (d.accountId || d.setup)) || null;
}

// Admin password (scrypt)
export function setAdminPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 32);
  saveSettings({ adminPasswordHash: `scrypt$${salt.toString('base64')}$${hash.toString('base64')}` });
}
export function checkAdminPassword(pw) {
  const [kind, salt, hash] = String(settings.adminPasswordHash || '').split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length);
  return crypto.timingSafeEqual(want, got);
}
export const normaliseIndexerUrl = normUrl;
