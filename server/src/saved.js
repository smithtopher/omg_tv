// Films and shows someone saved to their device or sent to SABnzbd, per person (same owners as
// progress.js). We can't tell whether they were ever watched, so they only count as interest: they
// feed "Because you watched" (recent.js), which also stops recommending them.
//
// Saved in saved.json as owner -> [{ type, tmdbId, at }], newest first.
import path from 'node:path';
import * as accounts from './accounts.js';
import { config, getSettings } from './config.js';
import { JsonStore } from './store.js';
import * as tmdb from './tmdb.js';

const store = new JsonStore(path.join(config.dataDir, 'saved.json'), { mode: 0o600 });
const MAX = 200;
const BACKFILLED = 'meta:backfilled'; // no owner looks like this

export const listOf = (owner) => store.get(owner) || [];

/** `title`: { type, tmdbId }; anything else (an unknown title) is ignored. */
export function add(owner, title, at = Date.now()) {
  if (!title?.tmdbId || (title.type !== 'movie' && title.type !== 'tv')) return;
  const list = listOf(owner);
  const same = (e) => e.type === title.type && e.tmdbId === title.tmdbId;
  const latest = Math.max(at, list.find(same)?.at || 0);
  store.set(owner, [...list.filter((e) => !same(e)), { type: title.type, tmdbId: title.tmdbId, at: latest }]
    .sort((a, b) => b.at - a.at).slice(0, MAX));
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const MIN_BYTES = 50e6; // less was cancelled right away

/**
 * Once: take over the saves in the viewing history, from before they were kept here. The history has
 * names ("Trap (2024)", "Show · S01E02 · Name"), so each is looked up; only an exact match counts.
 */
export async function backfill(history) {
  if (store.get(BACKFILLED) || !config.tmdbKey) return;
  const byEmail = new Map(accounts.list().map((a) => [a.email, a.id]));
  const setup = new Set((getSettings().devices || []).filter((d) => d.setup).map((d) => d.id));
  let found = 0, skipped = 0;
  for (const e of history) {
    if (e.mode !== 'download' || !(e.bytes >= MIN_BYTES)) continue;
    const owner = e.email ? byEmail.get(e.email) : setup.has(e.deviceId) ? 'admin' : null;
    const show = /^(.+?) · S\d+E\d+/.exec(e.title || '');
    const film = /^(.+) \((\d{4})\)$/.exec(e.title || '');
    const [, title, year] = show || film || [];
    const m = owner && title ? await tmdb.lookup({ title, year: show ? null : Number(year) }, show ? 'tv' : 'movie').catch(() => null) : null;
    if (m && norm(m.title) === norm(title) && (show || m.year === Number(year))) { add(owner, m, e.end); found++; } else skipped++;
  }
  store.set(BACKFILLED, Date.now());
  if (found || skipped) console.log(`[saved] took over ${found} earlier saves from the history${skipped ? `, ${skipped} not recognised` : ''}`);
}
