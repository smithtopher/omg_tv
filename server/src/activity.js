// Who is watching what right now, from where, and a 30-day history of plays.
//
// Everything here hangs off requests the server handles anyway: media and HLS requests say a
// device is streaming (and how many bytes it gets), and the players' progress reports every ~10 s
// say where they are. One "play" is one device watching one title; it ends after 10 minutes with
// no requests, and is then appended to history.jsonl in the data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, getSettings } from './config.js';
import { locate } from './geoip.js';
import * as streams from './streams.js';
import * as library from './library.js';
import * as hls from './transcode.js';
import * as nntp from './nntp.js';
import * as maintenance from './maintenance.js';
import * as accounts from './accounts.js';
import * as relay from './relay.js';
import * as notify from './notify.js';

const HISTORY = path.join(config.dataDir, 'history.jsonl');
const KEEP_MS = 30 * 24 * 3600_000;
const PLAYING_MS = 30_000; // any request this recent: "playing", else "paused"
const END_MS = 10 * 60_000; // nothing for this long: the play is over
const RATE_WINDOW_MS = 30_000;

const plays = new Map(); // `${deviceId}|${titleId}` -> play

function deviceOf(device) {
  return {
    id: device.id,
    name: (getSettings().devices || []).find((d) => d.id === device.id)?.name || device.name,
    email: device.accountId && !device.viewAs ? accounts.get(device.accountId)?.email || null : null,
  };
}

/** The title behind a media id, or null if the server doesn't know it (e.g. a stale id after a restart). */
function titleOf(mediaId) {
  const s = streams.get(mediaId);
  if (s) return { titleId: s.progressId, title: s.name, release: s.release };
  const l = library.get(mediaId);
  return l ? { titleId: mediaId, title: l.name, release: path.basename(l.path) } : null;
}

function playFor(device, ip, mediaId) {
  const dev = deviceOf(device);
  const t = titleOf(mediaId);
  if (!t) return null;
  const key = `${dev.id}|${t.titleId}`;
  let p = plays.get(key);
  if (!p) {
    p = {
      key, deviceId: dev.id, device: dev.name, email: dev.email, ip, location: locate(ip), ...t,
      mode: null, start: Date.now(), last: Date.now(), bytes: 0, samples: [],
      position: null, duration: null, watched: 0, lastReport: null,
    };
    plays.set(key, p);
    console.log(`[activity] ${p.device}${p.email ? ` of ${p.email}` : ''} (${p.location || ip}) started ${p.title}`);
    notify.send('stream', { title: `▶ ${p.title}`, message: `${p.device}${p.email ? ` (${p.email})` : ''}${p.location ? `, ${p.location}` : ''}`, priority: 2, tags: ['tv'] });
  }
  if (p.ip !== ip) Object.assign(p, { ip, location: locate(ip) });
  p.last = Date.now();
  return p;
}

/** A media or HLS request. `internal` requests (ffmpeg reading the source) aren't viewers. */
export function request(req, res, mediaId, mode) {
  if (!req.device || !mediaId) return;
  const p = playFor(req.device, req.clientIp, mediaId);
  if (!p) return;
  p.mode = mode;
  // Count bytes as they're sent: a direct-play range request can run for minutes.
  const write = res.write;
  res.write = function (chunk, ...rest) {
    if (chunk) p.bytes += chunk.length;
    p.last = Date.now();
    return write.call(this, chunk, ...rest);
  };
}

/** A player's progress report (position in seconds). */
export function progress(req, mediaId, position, duration) {
  if (!req.device) return;
  const p = playFor(req.device, req.clientIp, mediaId);
  if (!p) return;
  const now = Date.now();
  if (p.lastReport) {
    const d = position - p.lastReport.position;
    // Count time actually watched; skip seeks and gaps.
    if (d > 0 && d <= (now - p.lastReport.at) / 1000 + 5) p.watched += d;
  }
  p.lastReport = { position, at: now };
  Object.assign(p, { position, duration: duration || p.duration });
}

function rate(p) {
  if (p.samples.length < 2) return 0;
  const [t0, b0] = p.samples[0];
  const [t1, b1] = p.samples.at(-1);
  return t1 > t0 ? Math.round(((b1 - b0) * 8) / ((t1 - t0) / 1000)) : 0; // bits/s
}

function record(p) {
  const entry = {
    start: p.start, end: p.last, device: p.device, deviceId: p.deviceId, email: p.email, ip: p.ip, location: p.location,
    title: p.title, release: p.release, mode: p.mode, bytes: p.bytes, watched: Math.round(p.watched),
    position: p.position != null ? Math.round(p.position) : null, duration: p.duration ? Math.round(p.duration) : null,
  };
  try {
    fs.appendFileSync(HISTORY, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (e) {
    console.warn(`[activity] couldn't write history: ${e.message}`);
  }
}

function sweep() {
  const now = Date.now();
  for (const p of plays.values()) {
    p.samples.push([now, p.bytes]);
    while (p.samples.length > 2 && now - p.samples[0][0] > RATE_WINDOW_MS) p.samples.shift();
    if (now - p.last > END_MS) {
      plays.delete(p.key);
      console.log(`[activity] ${p.device} stopped ${p.title}`);
      record(p);
    }
  }
}

/** Write unfinished plays to history (on shutdown). */
export function flush() {
  for (const p of plays.values()) record(p);
  plays.clear();
}

export function readHistory() {
  try {
    const cutoff = Date.now() - KEEP_MS;
    return fs.readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.end >= cutoff);
  } catch {
    return [];
  }
}

/** Drop plays older than 30 days. */
function prune() {
  const keep = readHistory();
  try {
    if (!fs.existsSync(HISTORY)) return;
    const tmp = `${HISTORY}.tmp`;
    fs.writeFileSync(tmp, keep.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
    fs.renameSync(tmp, HISTORY);
  } catch (e) {
    console.warn(`[activity] couldn't prune history: ${e.message}`);
  }
}

/** Delete the whole history (button on the setup page). */
export function clearHistory() {
  try { fs.rmSync(HISTORY, { force: true }); } catch {}
}

/** How many plays had a request in the last 30 s. */
export function playingCount() {
  const now = Date.now();
  let n = 0;
  for (const p of plays.values()) if (now - p.last < PLAYING_MS) n++;
  return n;
}

export function snapshot() {
  const now = Date.now();
  const active = [...plays.values()].sort((a, b) => a.start - b.start).map((p) => ({
    device: p.device, email: p.email, ip: p.ip, location: p.location, title: p.title, release: p.release, mode: p.mode,
    status: now - p.last < PLAYING_MS ? 'playing' : 'paused', start: p.start, last: p.last,
    position: p.position, duration: p.duration, bytes: p.bytes, bitrate: rate(p),
  }));
  const [load1] = os.loadavg();
  return {
    active,
    history: readHistory().reverse().slice(0, 500),
    system: {
      cpus: os.cpus().length,
      load: Math.round(load1 * 100) / 100,
      memory: { total: os.totalmem(), free: os.freemem(), server: process.memoryUsage().rss },
      usenet: nntp.poolStats(),
      relay: relay.stats(),
      conversions: hls.count(),
      disk: hls.diskSpace(),
      maintenance: !!maintenance.state(),
      uptime: Math.round(process.uptime()),
    },
  };
}

setInterval(sweep, 5_000).unref();
prune();
setInterval(prune, 24 * 3600_000).unref();
