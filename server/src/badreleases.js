// Releases that turned out not to be playable, remembered for everyone, so Play doesn't try them
// again and they're left out of the release lists.
//
// Keyed by the post (its id at the indexer), never by its name: the same name is often posted
// several times, and one copy may be fine. Only failures the release itself is to blame for are
// kept: errors carrying one of the codes below. A login, network or indexer problem has no code and
// is never remembered, or one outage would hide good releases.
//
//   gone     articles no longer at the Usenet provider: 1 day, then 30 days when it fails again.
//            Posts under a day old may still be arriving: 1 hour, and it doesn't count as a failure.
//   format   compressed, password protected, an archive we can't read: until the server is updated
//            (it may read it by then)
//   episode  a season pack without the wanted episode in it: the same, for that episode only
import path from 'node:path';
import { config, VERSION } from './config.js';
import { JsonStore } from './store.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const GONE_FIRST = DAY;
const GONE_AGAIN = 30 * DAY;
const GONE_FRESH = HOUR;
const FORMAT = 90 * DAY; // or the next server version, whichever comes first
const KEEP = 30 * DAY; // after it ran out, so a second failure is known to be one
const MAX = 5000;

const store = new JsonStore(path.join(config.dataDir, 'bad-releases.json'), { mode: 0o600 });

const keyFor = (id, title, code) => (code === 'episode' ? `${id}|${title.season}x${title.episode}` : id);

function active(e) {
  if (!e || e.until <= Date.now()) return false;
  // Another provider may still have the articles; another version may read the format.
  return e.code === 'gone' ? e.host === config.nntp.host : e.version === VERSION;
}

/** The reason a release can't be played ({ code, reason, … }), or null. `title` also checks its episode. */
export function get(id, title) {
  const e = store.get(id);
  if (active(e)) return e;
  const ep = title?.type === 'tv' ? store.get(keyFor(id, title, 'episode')) : null;
  return active(ep) ? ep : null;
}

/** Remember a failure, if it's one that says something about the release. Returns whether it was. */
export function record(rel, title, err) {
  if (!['gone', 'format', 'episode'].includes(err.code)) return false;
  const key = keyFor(rel.id, title, err.code);
  const old = store.get(key);
  const now = Date.now();
  let until = now + FORMAT;
  let fails = 1;
  if (err.code === 'gone') {
    const same = old?.code === 'gone' && old.host === config.nntp.host;
    const posted = Date.parse(rel.pubDate || '');
    if (now - posted < DAY) {
      fails = 0;
      until = now + GONE_FRESH;
    } else {
      // Failing again while it's still remembered (someone picked it from an open list) isn't new evidence.
      fails = same ? Math.max(1, old.fails + (active(old) ? 0 : 1)) : 1;
      until = same && active(old) && old.fails === fails ? old.until : now + (fails > 1 ? GONE_AGAIN : GONE_FIRST);
    }
  }
  store.set(key, {
    release: rel.title, indexer: rel.indexer, code: err.code, reason: String(err.message).slice(0, 200), at: now, until, fails,
    ...(err.code === 'gone' ? { host: config.nntp.host } : { version: VERSION }),
  });
  prune();
  return true;
}

/** It opened after all. */
export function worked(id, title) {
  for (const k of [id, keyFor(id, title, 'episode')]) if (store.get(k)) store.delete(k);
}

function prune() {
  const now = Date.now();
  for (const [k, e] of Object.entries(store.data)) if (!(e.until + KEEP > now)) store.delete(k);
  const keys = Object.keys(store.data);
  if (keys.length <= MAX) return;
  keys.sort((a, b) => store.data[a].at - store.data[b].at);
  for (const k of keys.slice(0, keys.length - MAX)) store.delete(k);
}

/** For the setup page: what's hidden now, newest first. */
export function list(limit = 200) {
  const all = Object.entries(store.data).filter(([, e]) => active(e)).sort((a, b) => b[1].at - a[1].at);
  return { total: all.length, items: all.slice(0, limit).map(([key, { release, indexer, code, reason, at, until, fails }]) => ({ key, release, indexer, code, reason, at, until, fails })) };
}
export const allow = (key) => { if (store.get(key)) store.delete(key); };
export function clear() {
  store.data = {};
  store.flush();
}
