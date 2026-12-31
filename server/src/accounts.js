// People with their own access: each registers an email and a 6-digit code of their choosing at
// /register, the admin approves them on the setup page, and from then on they pair any number of
// TVs and browsers with that email and code. Suspending an account stops all its devices at once;
// deleting it unpairs them.
//
// Kept in accounts.json in the data folder (dozens of people at most). Codes are stored as scrypt
// hashes. A code someone picks is weak, so each account locks after MAX_FAILS wrong codes until
// the admin unlocks it, on top of the per-address back-off in ratelimit.js.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.js';

const FILE = path.join(config.dataDir, 'accounts.json');
const scrypt = promisify(crypto.scrypt);
export const MAX_FAILS = 10;
/** Requests waiting for approval, from everyone: stops a flood from many addresses. */
export const MAX_PENDING = 50;

const revoked = [];
/** Called with an account's id when it's suspended or deleted (to cut off what it's streaming). */
export const onRevoke = (fn) => revoked.push(fn);

let accounts = load(); // { id, email, codeHash, status: pending|approved|suspended, requested, decided, ip, location, fails }

function load() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[accounts] can't read ${FILE}: ${e.message}`);
    return [];
  }
  try {
    const a = JSON.parse(text);
    if (Array.isArray(a)) return a;
  } catch {}
  // Never overwrite a file we couldn't understand: keep it aside for a human to look at.
  const aside = `${FILE}.unreadable-${Date.now()}`;
  try { fs.renameSync(FILE, aside); } catch {}
  console.error(`[accounts] ${FILE} is damaged; moved it to ${aside} and started with no accounts`);
  return [];
}

function save() {
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(accounts, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

const fail = (status, error) => Object.assign(new Error(error), { status });

export const normaliseEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/** Codes anyone would try first: one digit repeated, runs like 123456, 121212, 123123. */
export function weakCode(code) {
  const d = [...code].map(Number);
  const step = d[1] - d[0];
  if (Math.abs(step) <= 1 && d.every((x, i) => !i || x - d[i - 1] === step)) return true;
  return /^(\d\d)\1\1$/.test(code) || /^(\d\d\d)\1$/.test(code);
}

function checkNewCode(code) {
  const c = String(code ?? '').trim();
  if (!/^\d{6}$/.test(c)) throw fail(400, 'The code must be 6 digits');
  if (weakCode(c)) throw fail(400, 'That code is too easy to guess. Choose a less obvious one.');
  return c;
}

async function hashCode(code) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(code, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function codeMatches(stored, code) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(String(code), Buffer.from(salt, 'base64'), want.length);
  return crypto.timingSafeEqual(want, got);
}
// Checked against when there's no such account, so the answer takes as long either way.
let dummy = null;
const dummyHash = async () => (dummy ??= await hashCode(crypto.randomBytes(8).toString('hex')));

const byEmail = (email) => accounts.find((a) => a.email === email);
export const get = (id) => accounts.find((a) => a.id === id) || null;
export const pendingCount = () => accounts.filter((a) => a.status === 'pending').length;

/**
 * A request from /register. Validation errors throw (status 400). If the email already has an
 * account, nothing changes and the caller answers exactly as for a new request, so the page
 * doesn't tell anyone who has an account. Returns true if a request was stored.
 */
export async function register(email, code, ip, location) {
  const e = normaliseEmail(email);
  if (!validEmail(e)) throw fail(400, 'Enter a valid email address');
  const c = checkNewCode(code);
  if (byEmail(e)) return false;
  if (pendingCount() >= MAX_PENDING) throw fail(503, 'Not taking new requests right now. Try again later.');
  const codeHash = await hashCode(c);
  if (byEmail(e)) return false; // registered while we were hashing
  accounts.push({
    id: crypto.randomBytes(6).toString('hex'), email: e, codeHash, status: 'pending',
    requested: Date.now(), decided: null, ip, location: location || null, fails: 0,
  });
  save();
  return true;
}

/**
 * Pairing with an email and code. Returns { account } when the code is right (whatever the
 * account's status), { locked: true } once the account has had too many wrong codes, or {}.
 */
export async function verify(email, code) {
  const a = byEmail(normaliseEmail(email));
  const c = String(code ?? '').trim();
  if (!a) {
    await codeMatches(await dummyHash(), c);
    return {};
  }
  if (a.fails >= MAX_FAILS) return { locked: true };
  if (!(await codeMatches(a.codeHash, c))) {
    a.fails = (a.fails || 0) + 1;
    save();
    if (a.fails === MAX_FAILS) console.warn(`[accounts] ${a.email}: ${MAX_FAILS} wrong codes, locked until unlocked on the setup page`);
    return a.fails >= MAX_FAILS ? { locked: true } : {};
  }
  if (a.fails) { a.fails = 0; save(); }
  return { account: a };
}

/** For the setup page (no code hashes). */
export const list = () => accounts.map(({ codeHash, ...a }) => ({ ...a, locked: (a.fails || 0) >= MAX_FAILS }));

function change(id, fn) {
  const a = get(id);
  if (!a) throw fail(404, 'No such account');
  fn(a);
  save();
  return a;
}

export const approve = (id) => change(id, (a) => {
  if (a.status !== 'pending') throw fail(409, 'Only a request waiting for approval can be approved');
  Object.assign(a, { status: 'approved', decided: Date.now() });
  console.log(`[accounts] approved ${a.email}`);
});
export const suspend = (id) => change(id, (a) => {
  if (a.status !== 'approved') throw fail(409, 'Only an approved account can be suspended');
  Object.assign(a, { status: 'suspended', decided: Date.now() });
  console.log(`[accounts] suspended ${a.email}`);
  for (const fn of revoked) fn(a.id);
});
export const resume = (id) => change(id, (a) => {
  if (a.status !== 'suspended') throw fail(409, 'This account isn\'t suspended');
  Object.assign(a, { status: 'approved', decided: Date.now() });
  console.log(`[accounts] resumed ${a.email}`);
});
export const unlock = (id) => change(id, (a) => { a.fails = 0; console.log(`[accounts] unlocked ${a.email}`); });

/** Parental controls: the highest rating this person may see (one of ratings.js CHOICES), or null for no limit. */
export const setMaxRating = (id, rating) => change(id, (a) => {
  if (rating) a.maxRating = rating;
  else delete a.maxRating;
  console.log(`[accounts] rating limit for ${a.email}: ${rating || 'none'}`);
});

/** Only suggest titles in this language (one of languages.js CHOICES), or null for all. */
export const setLanguage = (id, language) => change(id, (a) => {
  if (language) a.language = language;
  else delete a.language;
  console.log(`[accounts] language for ${a.email}: ${language || 'all'}`);
});

export async function setCode(id, code) {
  const c = checkNewCode(code);
  const codeHash = await hashCode(c);
  return change(id, (a) => {
    Object.assign(a, { codeHash, fails: 0 });
    console.log(`[accounts] new code for ${a.email}`);
  });
}

/** Delete an account (declining a request does the same, so that email may ask again). */
export function remove(id) {
  const a = get(id);
  if (!a) throw fail(404, 'No such account');
  accounts = accounts.filter((x) => x.id !== id);
  save();
  for (const fn of revoked) fn(a.id);
  return a;
}
