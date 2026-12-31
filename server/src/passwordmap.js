// Password map for the Usenet relay: password-map.json in the settings folder, a flat
// { "password the download app sends": "password the provider gets" }, or { "to": "password", "name":
// "whose it is" } in place of the second one, for the relay's usage list. It's a file of its own so it
// can be backed up and edited separately; changes made by hand are picked up without a restart.
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { config } from './config.js';

export const FILE = path.join(config.dataDir, 'password-map.json');

let map = new Map(); // password -> { to, name }; a Map, so a password like "constructor" can't match something built in
let stamp = '';
let problem = '';

function load() {
  let now = 'none';
  try {
    const st = fs.statSync(FILE);
    now = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {}
  if (now === stamp) return map;
  stamp = now;
  problem = '';
  map = new Map();
  if (now === 'none') return map;
  try {
    const o = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('not an object');
    const entries = Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? { to: v, name: '' } : { to: v?.to, name: v?.name ?? '' }]);
    if (entries.some(([k, v]) => !k || typeof v.to !== 'string' || !v.to || typeof v.name !== 'string' || /[\r\n]/.test(k + v.to))) throw new Error('bad entry');
    map = new Map(entries);
  } catch {
    // Not the parser's own message: it can quote the file, and with it a password.
    problem = 'password-map.json can\'t be read: it must be one JSON object of "password": "replacement" pairs. No passwords are swapped.';
    console.warn(`[relay] ${problem}`);
  }
  return map;
}

export const size = () => load().size;
export const error = () => (load(), problem);
export const lookup = (password) => load().get(password);

/** For the setup page: the passwords to look for, never what they're swapped for. */
export const publicList = () => [...load()].map(([from, { name }]) => ({ from, name }));

const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** Check an edit from the setup page: [{ was, from, to, name }]; a blank `to` keeps the one saved under `was`. */
export function clean(rows) {
  const old = load();
  if (problem) throw bad(`${problem} Fix or delete the file on the server first.`);
  const next = new Map();
  for (const r of rows) {
    const from = String(r?.from ?? '').trim();
    const typed = String(r?.to ?? '').trim();
    const saved = old.get(String(r?.was ?? ''));
    const name = String(r?.name ?? saved?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!from && !typed && !name && !r?.was) continue; // an empty row
    if (!from) throw bad('Password map: fill in the password to look for, or remove the row');
    const to = typed || saved?.to;
    if (!to) throw bad('Password map: fill in what to swap each password for');
    if (/[\r\n]/.test(from + to)) throw bad('Password map: a password can\'t contain a line break');
    if (next.has(from)) throw bad('Password map: the same password is listed twice');
    next.set(from, { to, name });
  }
  return next;
}

export function save(next) {
  const tmp = FILE + '.tmp';
  // fromEntries defines plain properties, so even "__proto__" is stored as an ordinary key.
  const o = Object.fromEntries([...next].map(([from, { to, name }]) => [from, name ? { to, name } : to]));
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, FILE);
  load();
}

const PASS = /^(AUTHINFO[ \t]+PASS[ \t]+)(.*?)(\r?\n)$/i;
const MAX_LINE = 1024;
/** Could these bytes, with no line end yet, still become an AUTHINFO PASS line? */
function maybePass(buf) {
  if (buf.length > MAX_LINE) return false;
  const s = buf.toString('latin1').toUpperCase().replace(/[ \t]+/g, ' ');
  return s.startsWith('AUTHINFO PASS ') || 'AUTHINFO PASS '.startsWith(s);
}

/**
 * What the download app sends, with mapped passwords swapped. Everything else goes through as the
 * same bytes and at once: only a possible AUTHINFO PASS line is held until its end arrives, so
 * compressed or posted data can't get stuck waiting for a line end. `onMatch` gets the entry's name.
 */
export function swapper(onMatch) {
  let held = Buffer.alloc(0);
  let midLine = false; // the start of the current line has already been passed on
  return new Transform({
    transform(chunk, _enc, cb) {
      let buf = held.length ? Buffer.concat([held, chunk]) : chunk;
      held = Buffer.alloc(0);
      while (buf.length) {
        const nl = buf.indexOf(10);
        if (nl < 0) {
          if (!midLine && maybePass(buf)) held = Buffer.from(buf);
          else { this.push(buf); midLine = true; }
          break;
        }
        const line = buf.subarray(0, nl + 1);
        buf = buf.subarray(nl + 1);
        const m = !midLine && line.length <= MAX_LINE + 2 && maybePass(line.subarray(0, MAX_LINE)) && line.toString('utf8').match(PASS);
        const hit = m ? lookup(m[2]) : undefined;
        if (hit) onMatch?.(hit.name);
        this.push(hit ? Buffer.from(m[1] + hit.to + m[3]) : line);
        midLine = false;
      }
      cb();
    },
    flush(cb) {
      if (held.length) this.push(held);
      cb();
    },
  });
}
