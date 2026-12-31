// Who downloaded how much through the Usenet relay, kept 30 days in relay-history.jsonl in the data
// folder. A session is one person (password map name) at one address; it ends after 10 minutes
// without a download, and long ones are written every 6 hours so a crash loses little.
//
// File names are a best guess, and only there when the relay decrypts (a password map in use): Usenet
// has no titles, but articles carry the posted file's name in their yEnc header. Many posts use
// random names; those are only counted. To stay cheap a connection is looked at every 2 s, no more.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { locate } from './geoip.js';

const FILE = path.join(config.dataDir, 'relay-history.jsonl');
const DAY_MS = 24 * 3600_000;
const KEEP_MS = 30 * DAY_MS;
const KEEP_MAX = 2000; // sessions
const END_MS = 10 * 60_000;
const SPLIT_MS = 6 * 3600_000;
const LOOK_MS = 2000;
const MAX_NAMES = 20; // per session
const START_BYTES = 64 * 1024; // port scanners and failed logins never get this far
const MIN_BYTES = 1e6; // smaller sessions (a connection test) aren't written down

const sessions = new Map(); // `${ip}|${who}` -> session

function sessionFor(ip, who) {
  const key = `${ip}|${who || ''}`;
  let s = sessions.get(key);
  if (!s) {
    s = { key, who, ip, location: locate(ip), start: Date.now(), last: Date.now(), bytes: 0, names: new Map(), hidden: { bytes: 0 }, more: { bytes: 0 }, over: false };
    sessions.set(key, s);
  }
  return s;
}

/** "Show.S01E02.part03.rar" -> "Show.S01E02"; '' if it's only random characters. */
export function releaseName(file) {
  let n = file.replace(/[\x00-\x1f\x7f]/g, '').replace(/^.*[\\/]/, '').replace(/^"|"$/g, '').trim();
  n = n.replace(/\.\d{3}$/, ''); // .7z.001; only at the very end, so x.264 stays
  for (let was = ''; was !== n;) {
    was = n;
    n = n.replace(/\.(par2|vol\d+[+-]\d+|part\d+|rar|[r-z]\d\d|zip|z\d\d|7z|nzb|nfo|sfv|srr|srs|jpg|mkv|mp4|avi|ts|iso|srt|idx|sub)$/i, '');
  }
  n = n.slice(0, 120);
  return /^[a-z0-9]{16,}$/i.test(n) || /^[0-9a-f-]{16,}$/i.test(n) || !/[\p{L}\p{N}]/u.test(n) ? '' : n;
}

/** The posted file's name if an article starts in this chunk, else null. */
function yencName(chunk) {
  const at = chunk.indexOf('=ybegin ');
  if (at < 0) return null;
  const end = chunk.indexOf(10, at);
  if (end < 0 || end - at > 1024) return null; // cut off: the next article will do
  const line = chunk.toString('utf8', at, end);
  const name = line.indexOf(' name=');
  return name < 0 ? null : line.slice(name + 6).trim();
}

/** Counts one connection's downloads. `readable`: the relay decrypts, so names can be read. */
export function meter(ip, readable) {
  let who = null;
  let before = 0; // bytes until it counts as a download
  let s = null;
  let name = null; // null: not known yet
  let bucket = null; // where this connection's bytes go: one of the session's names
  let looked = 0;

  const pick = () => {
    if (name === null) return null;
    if (!name) return s.hidden;
    let b = s.names.get(name);
    if (!b) {
      if (s.names.size >= MAX_NAMES) return s.more;
      s.names.set(name, b = { bytes: 0 });
    }
    return b;
  };

  return {
    /** The login matched this password map entry. */
    login(label) { who = label; s = null; },
    data(chunk) {
      let n = chunk.length;
      if (!s) {
        before += n;
        if (before < START_BYTES) return;
        n = before;
      }
      if (!s || s.over) {
        s = sessionFor(ip, who);
        bucket = pick();
        before = START_BYTES;
      }
      const now = Date.now();
      s.last = now;
      s.bytes += n;
      if (readable && now - looked >= LOOK_MS) {
        const file = yencName(chunk);
        if (file !== null) {
          looked = now;
          name = releaseName(file);
          bucket = pick();
        }
      }
      if (bucket) bucket.bytes += n;
    },
  };
}

const entryOf = (s) => ({
  start: s.start, end: s.last, who: s.who, ip: s.ip, location: s.location, bytes: s.bytes,
  names: [...s.names].map(([name, b]) => [name, b.bytes]).sort((a, b) => b[1] - a[1]),
  hidden: s.hidden.bytes, more: s.more.bytes,
});

function finish(s) {
  s.over = true; // connections still open start a new session with their next bytes
  sessions.delete(s.key);
  if (s.bytes < MIN_BYTES) return;
  try {
    fs.appendFileSync(FILE, JSON.stringify(entryOf(s)) + '\n', { mode: 0o600 });
  } catch (e) {
    console.warn(`[relay] couldn't write usage: ${e.message}`);
  }
}

function sweep() {
  const now = Date.now();
  for (const s of [...sessions.values()]) if (now - s.last > END_MS || now - s.start > SPLIT_MS) finish(s);
}

/** Write unfinished sessions down (on shutdown). */
export function flush() {
  for (const s of [...sessions.values()]) finish(s);
}

function read() {
  let text;
  try { text = fs.readFileSync(FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const cutoff = Date.now() - KEEP_MS;
  return text.split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.end >= cutoff).slice(-KEEP_MAX);
}

function prune() {
  try {
    if (!fs.existsSync(FILE)) return;
    const keep = read();
    fs.writeFileSync(`${FILE}.tmp`, keep.map((e) => JSON.stringify(e) + '\n').join(''), { mode: 0o600 });
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (e) {
    console.warn(`[relay] couldn't prune usage: ${e.message}`);
  }
}

export function clear() {
  for (const s of sessions.values()) s.over = true;
  sessions.clear();
  fs.rmSync(FILE, { force: true });
}

/** For the setup page: totals per person (or address, without a name) and the latest sessions. */
export function report() {
  const now = Date.now();
  const all = [...read(), ...[...sessions.values()].map((s) => ({ ...entryOf(s), active: true }))];
  const people = new Map();
  for (const e of all) {
    const key = e.who ? `w${e.who}` : `i${e.ip}`;
    const p = people.get(key) || { who: e.who, ip: e.ip, location: e.location, day: 0, week: 0, month: 0 };
    Object.assign(p, { ip: e.ip, location: e.location });
    if (now - e.end < DAY_MS) p.day += e.bytes;
    if (now - e.end < 7 * DAY_MS) p.week += e.bytes;
    p.month += e.bytes;
    people.set(key, p);
  }
  return {
    people: [...people.values()].sort((a, b) => b.month - a.month),
    sessions: all.sort((a, b) => b.end - a.end).slice(0, 200),
  };
}

setInterval(sweep, 60_000).unref();
prune();
setInterval(prune, DAY_MS).unref();
