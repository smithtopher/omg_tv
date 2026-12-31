// Parental controls: the highest rating each person may see, set under People on the setup page
// (accounts.js `maxRating`; none = no limit). Applied here on the server, so both apps, including
// old versions, show and play only what's allowed.
//
// Everything is brought to the US film scale; US TV ratings and, for titles without a US one, a few
// other countries' are matched to it by age. Whoever has a limit never gets titles without any
// rating, or whose rating can't be checked right now.
import * as accounts from './accounts.js';
import * as languages from './languages.js';
import * as tmdb from './tmdb.js';

const LEVEL = { G: 1, PG: 2, 'PG-13': 3, R: 4 }; // NC-17 (5) only without a limit
export const CHOICES = Object.keys(LEVEL);

const COUNTRIES = [ // the first one that rated it counts
  ['US', { G: 1, 'TV-Y': 1, 'TV-G': 1, PG: 2, 'TV-Y7': 2, 'TV-PG': 2, 'PG-13': 3, 'TV-14': 3, R: 4, 'TV-MA': 4, 'NC-17': 5 }],
  ['GB', { U: 1, PG: 2, '12A': 3, 12: 3, 15: 4, 18: 4, R18: 5 }],
  ['IE', { G: 1, PG: 2, '12A': 3, 12: 3, '15A': 4, 15: 4, 16: 4, 18: 4 }],
  ['AU', { P: 1, C: 1, G: 1, PG: 2, M: 3, 'MA 15+': 4, 'R 18+': 4, 'X 18+': 5, RC: 5 }],
  ['DE', { 0: 1, 6: 2, 12: 3, 16: 4, 18: 4 }],
  ['NL', { AL: 1, 6: 2, 9: 2, 12: 3, 14: 4, 16: 4, 18: 4 }],
];

/** A title's level from TMDB's { country: [ratings] }; the strictest where a country has several. 0: unrated. */
export function levelOf(byCountry) {
  for (const [c, scale] of COUNTRIES) {
    const levels = (byCountry[c] || []).map((r) => scale[r]).filter(Boolean);
    if (levels.length) return Math.max(...levels);
  }
  return 0;
}

/** The limit of whoever this is (progress.js owners), or null. Setup-page sign-ins have none. */
export const limitOf = (owner) => accounts.get(owner)?.maxRating || null;

async function allows(limit, t) {
  if (!t?.tmdbId) return false;
  const level = levelOf(await tmdb.certifications(t.type, t.tmdbId));
  return level > 0 && level <= (LEVEL[limit] || 0); // (a limit we don't know allows nothing)
}

/** Only those of `items` this person may see; `titleOf` gives an item's { type, tmdbId }. */
export async function only(owner, items, titleOf = (x) => x) {
  const limit = limitOf(owner);
  if (!limit) return items;
  const ok = await Promise.all(items.map((x) => allows(limit, titleOf(x)).catch(() => false)));
  return items.filter((_, i) => ok[i]);
}

/** Throws unless this person may see the title. */
export async function check(owner, title) {
  const limit = limitOf(owner);
  if (!limit) return;
  let ok;
  try { ok = await allows(limit, title); } catch {
    throw Object.assign(new Error("This title's age rating can't be checked right now. Try again in a moment."), { status: 503 });
  }
  if (!ok) throw Object.assign(new Error("This title isn't available on your account (age rating)."), { status: 403 });
}

const PAGES = 3; // of TMDB's, for one of ours, where TMDB can't filter itself

/** tmdb.listPage for this person: within their rating limit and in their language. */
export async function listPage(owner, type, which, page = 1, year = '') {
  const limit = limitOf(owner);
  const langs = languages.codesOf(owner);
  if (!limit && !langs) return tmdb.listPage(type, which, page, year);
  page = Math.max(1, Math.floor(page) || 1);
  // Installed TV apps stop at an empty first page, so look further for something to show. Later
  // pages then repeat titles, which the players skip.
  let r = await oneOfOurs(owner, limit, langs, type, which, page, year);
  for (let i = 1; !r.items.length && r.more && i < 4; i++) r = await oneOfOurs(owner, limit, langs, type, which, page + i, year);
  return r;
}
async function oneOfOurs(owner, limit, langs, type, which, page, year) {
  // TMDB's trending list is nearly all English: for other languages, the most popular titles instead.
  const can = tmdb.canFilter(which, year) || (which === 'trending' && langs && !langs.includes('en'));
  const by = can ? { langs, maxRating: type === 'movie' ? limit : null } : {};
  const n = (limit && !by.maxRating) || (langs && !by.langs) ? PAGES : 1;
  const from = (page - 1) * n + 1;
  const seen = new Set();
  const items = [];
  let more = false;
  for (let p = from; p < from + n && p <= tmdb.MAX_PAGE; p++) {
    const r = await tmdb.listPage(type, which, p, year, by);
    for (const x of r.items) if (!seen.has(x.tmdbId)) { seen.add(x.tmdbId); items.push(x); }
    more = r.more;
    if (!more) break;
  }
  return { items: await only(owner, languages.only(owner, items)), more: more && from + n <= tmdb.MAX_PAGE };
}
