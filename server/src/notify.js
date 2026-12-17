// Phone notifications for the server's owner, through ntfy (https://ntfy.sh): a free app for
// Android and iPhone that shows whatever is published to a "topic" it's subscribed to. Nothing to
// sign up for; the topic's name is the only secret (anyone who knows it can read it), so the
// setup page suggests a long random one. A self-hosted ntfy server with an access token works too.
//
// Each kind of notification can be switched on and off on the setup page (settings.notify).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, getSettings, VERSION, APP_NAME } from './config.js';

export const EVENTS = {
  register: 'Someone asks for access',
  stream: 'Someone starts watching',
  restart: 'The server starts or restarts',
  memory: 'The server runs out of memory or stops unexpectedly',
  usenet: 'The Usenet provider stops working',
  disk: 'Disk space gets low',
};
export const DEFAULT_SERVER = 'https://ntfy.sh';
const TOPIC_RE = /^[-_A-Za-z0-9]{6,64}$/;
const PER_HOUR = 30; // ntfy.sh's free limits are far above this; it stops a runaway loop spamming the phone

export const newTopic = () => `wtflicks-${crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x')}`;

/** Saved settings with defaults filled in (the token stays here: never sent to the page). */
function saved() {
  const n = getSettings().notify || {};
  return {
    enabled: !!n.enabled,
    server: n.server || DEFAULT_SERVER,
    topic: n.topic || '',
    token: n.token || '',
    events: Object.fromEntries(Object.keys(EVENTS).map((k) => [k, n.events?.[k] !== false])),
  };
}

/** What the setup page sees. */
export function publicSettings() {
  const { token, ...rest } = saved();
  return { ...rest, tokenSet: !!token, labels: EVENTS };
}

/** Check and tidy an edit from the setup page; `token` is the already-resolved one. */
export function clean(b, token) {
  const server = String(b.server || DEFAULT_SERVER).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+(\/[^\s]*)?$/i.test(server)) throw Object.assign(new Error('Notifications: the ntfy server should look like https://ntfy.sh'), { status: 400 });
  const topic = String(b.topic || '').trim();
  if (b.enabled && !TOPIC_RE.test(topic)) throw Object.assign(new Error('Notifications: the topic needs 6–64 letters, digits, - or _'), { status: 400 });
  return {
    enabled: !!b.enabled, server, topic, token,
    events: Object.fromEntries(Object.keys(EVENTS).map((k) => [k, b.events?.[k] !== false])),
  };
}

const sentAt = [];

async function post(n, { title, message, priority = 3, tags = [] }) {
  const r = await fetch(n.server, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(n.token ? { Authorization: `Bearer ${n.token}` } : {}) },
    body: JSON.stringify({ topic: n.topic, title, message, priority, tags }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    const why = await r.text().catch(() => '');
    throw new Error(`ntfy answered ${r.status}${why ? `: ${why.slice(0, 200).trim()}` : ''}`);
  }
}

/** Send one, if notifications are on and this kind is wanted. Never throws. */
export function send(event, msg) {
  const n = saved();
  if (!n.enabled || !n.topic || !n.events[event]) return;
  const now = Date.now();
  while (sentAt.length && now - sentAt[0] > 3600_000) sentAt.shift();
  if (sentAt.length >= PER_HOUR) return;
  if (sentAt.push(now) === PER_HOUR) console.warn(`[notify] ${PER_HOUR} notifications in an hour: holding the rest back for a while`);
  post(n, msg).catch((e) => console.warn(`[notify] couldn't send "${msg.title}": ${e.message}`));
}

/** The setup page's "Send a test" (with the settings as typed). Throws when it fails. */
export async function test(n) {
  if (!TOPIC_RE.test(n.topic || '')) throw new Error('Enter a topic first (6–64 letters, digits, - or _)');
  await post(n, { title: `${APP_NAME} test`, message: `Notifications from ${os.hostname()} work.`, tags: ['white_check_mark'] });
}

// ---- server start: was the last run ended properly? ---------------------------------------

const MARKER = path.join(config.dataDir, 'running.json');

/** Last metrics sample before the stop (metrics.jsonl), to say whether memory was full. */
function lastSample() {
  try {
    const fd = fs.openSync(path.join(config.dataDir, 'metrics.jsonl'), 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    const line = buf.toString().trim().split('\n').at(-1);
    return JSON.parse(line); // [t, cpu, serverCpu, memUsed, serverMem, swapUsed, ...] (metrics.js COLUMNS)
  } catch {
    return null;
  }
}

export function started() {
  let before = null;
  try { before = JSON.parse(fs.readFileSync(MARKER, 'utf8')); } catch {}
  try { fs.writeFileSync(MARKER, JSON.stringify({ pid: process.pid, started: Date.now(), version: VERSION })); } catch {}
  if (!before) {
    send('restart', { title: `${APP_NAME} started`, message: `Version ${VERSION} on ${os.hostname()}.`, priority: 2, tags: ['arrows_counterclockwise'] });
    return;
  }
  // The marker was still there: the last run never got to shut down (killed, crashed, power cut).
  const s = lastSample();
  const recent = s && Date.now() - s[0] < 10 * 60_000;
  const full = MEMORY_KNOWN && recent && s[3] / os.totalmem() > 0.9;
  const mem = MEMORY_KNOWN && recent ? ` Just before, memory was ${Math.round((100 * s[3]) / os.totalmem())}% used and the server itself used ${Math.round(s[4] / 1e6)} MB.` : '';
  const what = full ? 'probably ran out of memory' : 'stopped unexpectedly';
  const msg = { title: `${APP_NAME} ${what}`, message: `It has started again (version ${VERSION}).${mem} Anyone watching was cut off.`, priority: 4, tags: ['warning'] };
  if (saved().events.memory) send('memory', msg);
  else send('restart', msg);
}

/** A proper shutdown (systemd stop, Ctrl-C): the next start isn't a crash. */
export function stopping() {
  try { fs.rmSync(MARKER, { force: true }); } catch {}
}

// ---- watched every minute by metrics.js -----------------------------------------------------

const DISK_LOW = 3 * 1024 ** 3; // conversions stop at 2 GB free
const DISK_OK = 4 * 1024 ** 3;
let diskWarned = false;
let memHigh = 0;
let memWarned = false;
// macOS counts its file cache as used memory, so "nearly full" is normal there: only judged elsewhere.
const MEMORY_KNOWN = process.platform !== 'darwin';

/** One metrics sample: memory { total, used, swapTotal, swapUsed }, disk { free, total } or null. */
export function check(mem, disk) {
  if (disk) {
    if (!diskWarned && disk.free < DISK_LOW) {
      diskWarned = true;
      send('disk', { title: 'Disk space low', message: `Only ${(disk.free / 1024 ** 3).toFixed(1)} GB free on ${os.hostname()}. Video conversions stop below 2 GB.`, priority: 4, tags: ['floppy_disk'] });
    } else if (diskWarned && disk.free > DISK_OK) diskWarned = false;
  }
  if (!MEMORY_KNOWN) return;
  const avail = (mem.total - mem.used) / mem.total;
  const swap = mem.swapTotal ? mem.swapUsed / mem.swapTotal : 0;
  const high = avail < 0.08 || swap > 0.75;
  memHigh = high ? memHigh + 1 : 0;
  if (!memWarned && memHigh >= 3) {
    memWarned = true;
    send('memory', {
      title: 'Memory nearly full',
      message: `${Math.round(100 * (1 - avail))}% of memory used${mem.swapTotal ? `, swap ${Math.round(100 * swap)}% used` : ''}; the server itself uses ${Math.round(process.memoryUsage().rss / 1e6)} MB.`,
      priority: 4, tags: ['warning'],
    });
  } else if (memWarned && avail > 0.2 && swap < 0.5) memWarned = false;
}

// ---- Usenet: told by nntp.js when opening a connection fails or works -----------------------

const usenetFails = [];
let usenetDown = false;

export function usenetFailed(err) {
  const now = Date.now();
  usenetFails.push(now);
  while (usenetFails.length && now - usenetFails[0] > 2 * 60_000) usenetFails.shift();
  // One refused connection happens (the provider's limit, a blip); three in two minutes is a problem.
  if (usenetDown || usenetFails.length < 3) return;
  usenetDown = true;
  send('usenet', { title: 'Usenet provider not working', message: `Can't connect to ${config.nntp.host}: ${err.message}. Streams will fail until this clears.`, priority: 4, tags: ['rotating_light'] });
}

export function usenetWorked() {
  usenetFails.length = 0;
  if (!usenetDown) return;
  usenetDown = false;
  send('usenet', { title: 'Usenet provider working again', message: `Connected to ${config.nntp.host} again.`, priority: 3, tags: ['white_check_mark'] });
}
