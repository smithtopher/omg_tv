// The language each person sees titles in, set under People on the setup page (accounts.js
// `language`; none = all). It's about a title's original language (TMDB knows no other): dubs don't
// count. A preference, not a lock like ratings.js: it applies to finding things (Home's lists, films
// and TV, search, recommendations), not to what someone already watches, put on their watch list or
// has in the library, and nothing is refused.
import * as accounts from './accounts.js';

export const CHOICES = {
  en: 'English', ar: 'Arabic', zh: 'Chinese', da: 'Danish', nl: 'Dutch', fi: 'Finnish', fr: 'French', de: 'German',
  el: 'Greek', he: 'Hebrew', hi: 'Hindi', hu: 'Hungarian', it: 'Italian', ja: 'Japanese', ko: 'Korean', no: 'Norwegian',
  fa: 'Persian', pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', es: 'Spanish', sv: 'Swedish', ta: 'Tamil',
  te: 'Telugu', th: 'Thai', tr: 'Turkish', uk: 'Ukrainian',
};
const ALSO = { zh: ['cn'], no: ['nb'] }; // TMDB's own code for Cantonese, and Bokmål

/** The TMDB codes this person sees, or null for all. */
export function codesOf(owner) {
  const l = accounts.get(owner)?.language;
  return l ? [l, ...(ALSO[l] || [])] : null;
}

/** Only the titles (as tmdb.js gives them, with `lang`) in this person's language. */
export function only(owner, items, titleOf = (x) => x) {
  const codes = codesOf(owner);
  return codes ? items.filter((x) => codes.includes(titleOf(x)?.lang)) : items;
}
