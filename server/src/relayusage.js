// Who downloaded how much through the Usenet relay, kept 30 days in relay-history.jsonl in the data
// folder. A session is one person (password map name) at one address; it ends after 10 minutes
// without a download, and long ones are written every 6 hours so a crash loses little.
//
// File names are a best guess, and only there when the relay decrypts (a password map in use): Usenet
// has no titles, but articles carry the posted file's name in their yEnc header. Many posts use random
// names. Then the start of the file is read for a real one: from a RAR volume's own header, or from a
// par2 file, which names other files by a checksum of their first 16 KB. What stays random is only
// counted. An article's data isn't searched (its header says how long it is), so this costs little.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { locate } from './geoip.js';
import { yDecode } from './nntp.js';
import { isPar2, par2Files, rarName } from './postnames.js';

const FILE = path.join(config.dataDir, 'relay-history.jsonl');
const DAY_MS = 24 * 3600_000;
const KEEP_MS = 30 * DAY_MS;
const KEEP_MAX = 2000; // sessions
const END_MS = 10 * 60_000;
const SPLIT_MS = 6 * 3600_000;
const MAX_NAMES = 20; // per session, in the list
const MAX_FILES = 1000; // per session, in memory; also for checksums
const HASH_BYTES = 16384; // what par2 checksums cover
const HEAD_BYTES = 18 * 1024; // enough yEnc for that
const PAR2_BYTES = 128 * 1024;
const START_BYTES = 64 * 1024; // port scanners and failed logins never get this far
const MIN_BYTES = 1e6; // smaller sessions (a connection test) aren't written down

const sessions = new Map(); // `${ip}|${who}` -> session

function sessionFor(ip, who) {
  const key = `${ip}|${who || ''}`;
  let s = sessions.get(key);
  if (!s) {
    s = { key, who, ip, location: locate(ip), start: Date.now(), last: Date.now(), bytes: 0, over: false,
      files: new Map(), // posted name without .part01.rar etc. -> { bytes, label, sure }
      rest: { bytes: 0 }, // files beyond MAX_FILES
      hashes: new Map(), // md5 of a file's first 16 KB -> its entry in `files`
      par2: new Map(), // the same md5 -> its real name, from a par2 file
    };
    sessions.set(key, s);
  }
  return s;
}

/** "Show.S01E02.part03.rar" -> "Show.S01E02" */
function stem(file) {
  let n = file.replace(/[\x00-\x1f\x7f]/g, '').replace(/^.*[\\/]/, '').replace(/^"|"$/g, '').trim();
  n = n.replace(/\.\d{3}$/, ''); // .7z.001; only at the very end, so x.264 stays
  for (let was = ''; was !== n;) {
    was = n;
    n = n.replace(/\.(par2|vol\d+[+-]\d+|part\d+|rar|[r-z]\d\d|zip|z\d\d|7z|nzb|nfo|sfv|srr|srs|jpg|mkv|mp4|avi|ts|iso|srt|idx|sub)$/i, '');
  }
  return n.slice(0, 120);
}
const isRandom = (n) => /^[a-z0-9]{16,}$/i.test(n) || /^[0-9a-f-]{16,}$/i.test(n) || !/[\p{L}\p{N}]/u.test(n) || n.includes('\ufffd');
/** One word with digits in it, like "x7Kq20fbA": shown, but a name from inside the file is better. */
const isDoubtful = (n) => /^(?=.*\d)(?=.*[a-z])[a-z0-9]{8,}$/i.test(n);

/** A readable release name for a file name (its folder's, if the file's own is random), or ''. */
export function releaseName(file) {
  const n = stem(file);
  if (!isRandom(n) && !isDoubtful(n)) return n;
  const folder = file.split(/[\\/]/).at(-2) || '';
  if (folder && !isRandom(folder) && !isDoubtful(folder)) return folder.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
  return isRandom(n) ? '' : n;
}

function fileFor(s, posted) {
  const key = stem(posted);
  let f = s.files.get(key);
  if (!f) {
    if (s.files.size >= MAX_FILES) return s.rest;
    const label = releaseName(posted);
    f = { bytes: 0, label, sure: !!label && !isDoubtful(label) };
    s.files.set(key, f);
  }
  return f;
}

/** Use a name found inside a post for this file, if it's better than what we have. */
function rename(f, name) {
  const label = releaseName(name);
  if (!label || f.sure) return;
  f.label = label;
  f.sure = !isDoubtful(label);
}

/** Look for names in the (yEnc) start of a file. `raw` may stop anywhere. */
function readHead(s, f, raw, ended) {
  let data;
  try { ({ data } = yDecode(raw)); } catch { return; }
  if (isPar2(data)) {
    for (const { md5, name } of par2Files(data)) {
      if (!releaseName(name)) continue;
      rename(f, name);
      if (s.par2.size < MAX_FILES) s.par2.set(md5, name);
      const other = s.hashes.get(md5);
      if (other) rename(other, name);
    }
    return;
  }
  rename(f, rarName(data));
  if (f.sure || (!ended && data.length < HASH_BYTES)) return;
  const md5 = crypto.createHash('md5').update(data.subarray(0, HASH_BYTES)).digest('hex');
  if (s.par2.has(md5)) rename(f, s.par2.get(md5));
  else if (s.hashes.size < MAX_FILES) s.hashes.set(md5, f);
}

/** How many bytes at the end of `b` could be the start of `mark`, cut off by the end of a chunk. */
function cutOff(b, mark) {
  for (let n = Math.min(mark.length - 1, b.length); n > 0; n--) if (b.toString('latin1', b.length - n) === mark.slice(0, n)) return n;
  return 0;
}

/**
 * Follows the articles in one connection's downloads. Returns a function to feed it chunks; it calls
 * `onFile(name)` as an article starts, which says whether to read the start of that file, and then
 * `onHead(raw, ended)`.
 */
function articles(onFile, onHead) {
  let held = null; // an article's header lines or a mark, cut off by the end of a chunk
  let skip = 0; // bytes of article data still to pass by
  let head = null; // { parts, size, want } while reading the start of a file

  const endHead = (ended) => {
    const raw = Buffer.concat(head.parts);
    // Room for more, and it's a par2 file: those can have a lot before the names.
    if (!ended && head.want === HEAD_BYTES) {
      let start = null;
      try { start = yDecode(raw).data; } catch {}
      if (start && isPar2(start)) { head.want = PAR2_BYTES; head.parts = [raw]; return; }
    }
    head = null;
    onHead(raw, ended);
  };

  return (chunk) => {
    let b = chunk;
    if (held) { b = Buffer.concat([held, chunk]); held = null; }
    for (let at = 0; at < b.length;) {
      if (head) {
        const piece = b.subarray(at, at + head.want - head.size);
        const end = piece.indexOf('\r\n=yend');
        const cut = end < 0 && at + piece.length === b.length ? cutOff(piece, '\r\n=yend') : 0;
        if (cut) held = Buffer.from(piece.subarray(piece.length - cut));
        const take = piece.subarray(0, end < 0 ? piece.length - cut : end + 2);
        head.parts.push(Buffer.from(take)); // a copy, so the chunk itself isn't kept
        head.size += take.length;
        at += take.length;
        skip = end < 0 ? Math.max(0, skip - take.length) : 0;
        if (end >= 0 || head.size >= head.want) endHead(end >= 0);
        if (cut) return;
        continue;
      }
      if (skip) {
        const n = Math.min(skip, b.length - at);
        skip -= n;
        at += n;
        continue;
      }
      const start = b.indexOf('=ybegin ', at);
      if (start < 0) {
        const cut = cutOff(b, '=ybegin ');
        if (cut) held = Buffer.from(b.subarray(b.length - cut));
        return;
      }
      const eol = b.indexOf(10, start);
      const line = eol < 0 ? '' : b.toString('utf8', start, eol).trim();
      const multi = / part=\d/.test(line);
      const eol2 = multi && eol >= 0 ? b.indexOf(10, eol + 1) : eol;
      if (eol < 0 || eol2 < 0) {
        if (b.length - start <= 2048) held = Buffer.from(b.subarray(start));
        return;
      }
      at = eol2 + 1;
      const nameAt = line.indexOf(' name=');
      if (nameAt < 0) continue;
      const range = multi ? b.toString('latin1', eol + 1, eol2).match(/^=ypart begin=(\d+) end=(\d+)/) : null;
      const size = range ? range[2] - range[1] + 1 : multi ? 0 : Number(line.match(/ size=(\d+)/)?.[1]) || 0;
      skip = Math.min(Math.max(0, size), 4e6); // yEnc only makes it longer; the limit is for a header that lies
      const first = multi ? range?.[1] === '1' : true;
      if (onFile(line.slice(nameAt + 6).trim()) && first) head = { parts: [Buffer.from(b.subarray(start, at))], size: at - start, want: HEAD_BYTES };
    }
  };
}

/** Counts one connection's downloads. `readable`: the relay decrypts, so names can be read. */
export function meter(ip, readable) {
  let who = null;
  let before = 0; // bytes until it counts as a download
  let s = null;
  let posted = null; // the file now being downloaded, null: not known yet
  let file = null; // its entry in the session

  const enter = () => {
    s = sessionFor(ip, who);
    file = posted === null ? null : fileFor(s, posted);
  };
  const follow = readable && articles((name) => {
    if (!s || s.over) enter();
    if (name !== posted || !file) {
      posted = name;
      file = fileFor(s, name);
    }
    return file !== s.rest && (!file.sure || /\.par2"?$/i.test(name));
  }, (raw, ended) => {
    if (file && !s.over) readHead(s, file, raw, ended);
  });

  return {
    /** The login matched this password map entry. */
    login(label) { who = label; s = null; },
    data(chunk) {
      if (follow) {
        try { follow(chunk); } catch (e) { console.warn(`[relay] reading names: ${e.message}`); }
      }
      const n = before + chunk.length;
      if (!s && n < START_BYTES) { before = n; return; } // unless an article started: then there's a session
      before = 0;
      if (!s || s.over) enter();
      s.last = Date.now();
      s.bytes += n;
      if (file) file.bytes += n;
    },
  };
}

function entryOf(s) {
  const names = new Map();
  for (const f of s.files.values()) names.set(f.label, (names.get(f.label) || 0) + f.bytes);
  const hidden = names.get('') || 0;
  names.delete('');
  const list = [...names].sort((a, b) => b[1] - a[1]);
  return {
    start: s.start, end: s.last, who: s.who, ip: s.ip, location: s.location, bytes: s.bytes,
    names: list.slice(0, MAX_NAMES), hidden, more: list.slice(MAX_NAMES).reduce((n, x) => n + x[1], s.rest.bytes),
  };
}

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
