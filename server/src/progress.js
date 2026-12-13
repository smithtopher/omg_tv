// Where each person is in each title (resume points and "watched"), and their recently watched.
//
// Saved in progress.json as `${owner}|${id}` -> { position, duration, watched, at, title }, where
// owner is the person's account (or "admin" for setup-page sign-ins) and id is a title's progress
// id (streams.idFor) or a library file's id. `title` says what it was, for the home screen rows:
// { type: 'movie'|'tv', tmdbId, season?, episode? } or { type: 'library' }.
//
// Before 0.8.17 everyone shared one resume point per title, keyed by id alone. Those entries can't be
// attributed to anyone, so they stay as a fallback: someone without their own entry for a title
// still resumes where it was, until they save their own. They never appear in anyone's rows.
import path from 'node:path';
import { config } from './config.js';
import { JsonStore } from './store.js';

const store = new JsonStore(path.join(config.dataDir, 'progress.json'));

/** Whose progress a request saves and reads. */
export const ownerOf = (req) => {
  const d = req?.device;
  if (!d) return 'nobody';
  return d.accountId || (d.setup ? 'admin' : `device:${d.id}`);
};

const key = (owner, id) => `${owner}|${id}`;

/** This person's entry for a title, else the old shared one. */
export function get(owner, id) {
  return store.get(key(owner, id)) || store.get(id) || null;
}

export function set(owner, id, entry) {
  store.set(key(owner, id), entry); // a new save also brings back a title removed from the rows
}

/** This person's own entries, newest first: [{ id, ...entry }]. */
export function entriesOf(owner) {
  const pre = owner + '|';
  const out = [];
  for (const [k, v] of Object.entries(store.data)) if (k.startsWith(pre) && v?.at) out.push({ id: k.slice(pre.length), ...v });
  return out.sort((a, b) => b.at - a.at);
}

/** Take these entries out of the rows (until watched again). */
export function hide(owner, ids) {
  for (const id of ids) {
    const e = store.get(key(owner, id));
    if (e) store.set(key(owner, id), { ...e, hidden: true });
  }
}
