// Rate limits and back-offs, kept in memory (a restart clears them).
//
// - Back-off for guesses (sign-in codes, admin password), per address: a few free tries, then a
//   lock-out that doubles with each further wrong guess, up to an hour. A right guess clears it;
//   so does a day without guessing.
// - Request budgets (token buckets): per address for requests without a valid key and for poster
//   images, per paired device for the API. The expensive calls get their own, smaller budgets:
//   indexer searches (indexers cap API calls per day) and starting playback (ffmpeg).

/** A token bucket per key: `burst` requests at once, refilled at `perSecond`. */
export class Bucket {
  constructor(name, { burst, perSecond }) {
    Object.assign(this, { name, burst, perSecond, keys: new Map(), warned: new Map() });
  }

  /** Take one; returns 0 if allowed, else seconds until the next one is allowed. */
  take(key) {
    const now = Date.now();
    let b = this.keys.get(key);
    if (!b) this.keys.set(key, (b = { tokens: this.burst, at: now }));
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    // Log once a minute per key, so a flood doesn't flood the log too.
    if (now - (this.warned.get(key) || 0) > 60_000) {
      this.warned.set(key, now);
      console.warn(`[ratelimit] ${this.name}: ${key} is over its limit`);
    }
    return Math.ceil((1 - b.tokens) / this.perSecond);
  }

  /** Over the limit right now, without using one up? */
  blocked(key) {
    const b = this.keys.get(key);
    if (!b) return 0;
    const tokens = Math.min(this.burst, b.tokens + ((Date.now() - b.at) / 1000) * this.perSecond);
    return tokens >= 1 ? 0 : Math.ceil((1 - tokens) / this.perSecond);
  }

  prune() {
    const now = Date.now();
    for (const [k, b] of this.keys) if (now - b.at > 3600_000) this.keys.delete(k);
    for (const [k, t] of this.warned) if (now - t > 3600_000) this.warned.delete(k);
  }
}

/** Escalating lock-out after wrong guesses. */
export class Backoff {
  constructor(name, { free = 3, baseMs = 30_000, maxMs = 3600_000, forgetMs = 24 * 3600_000 } = {}) {
    Object.assign(this, { name, free, baseMs, maxMs, forgetMs, keys: new Map() });
  }

  /** Milliseconds this key must still wait (0 = may try now). */
  wait(key) {
    const e = this.keys.get(key);
    if (!e) return 0;
    if (Date.now() - e.last > this.forgetMs) {
      this.keys.delete(key);
      return 0;
    }
    return Math.max(0, e.until - Date.now());
  }

  /** A wrong guess: returns the lock-out it earned (ms, 0 while still within the free tries). */
  fail(key) {
    const now = Date.now();
    const e = this.keys.get(key) && now - this.keys.get(key).last <= this.forgetMs ? this.keys.get(key) : { n: 0, until: 0 };
    e.n++;
    e.last = now;
    const over = e.n - this.free;
    const lock = over > 0 ? Math.min(this.maxMs, this.baseMs * 2 ** (over - 1)) : 0;
    e.until = now + lock;
    this.keys.set(key, e);
    if (lock) console.warn(`[ratelimit] ${this.name}: ${e.n} wrong tries from ${key}, locked for ${fmt(lock)}`);
    return lock;
  }

  succeed(key) {
    this.keys.delete(key);
  }

  prune() {
    const now = Date.now();
    for (const [k, e] of this.keys) if (now - e.last > this.forgetMs) this.keys.delete(k);
  }
}

/** At most `max` uses per key in any `windowMs` (counts only what the caller records with use()). */
export class Quota {
  constructor(name, { max, windowMs }) {
    Object.assign(this, { name, max, windowMs, keys: new Map() });
  }

  #recent(key) {
    const since = Date.now() - this.windowMs;
    const times = (this.keys.get(key) || []).filter((t) => t > since);
    if (times.length) this.keys.set(key, times); else this.keys.delete(key);
    return times;
  }

  /** Milliseconds until this key may use one again (0 = now). */
  wait(key) {
    const times = this.#recent(key);
    return times.length < this.max ? 0 : times[0] + this.windowMs - Date.now();
  }

  use(key) {
    this.keys.set(key, [...this.#recent(key), Date.now()]);
  }

  prune() {
    for (const k of [...this.keys.keys()]) this.#recent(k);
  }
}

/** "45 s", "4 min", "1 h". */
export function fmt(ms) {
  const s = Math.ceil(ms / 1000);
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.ceil(s / 60)} min` : `${Math.round(s / 3600)} h`;
}

// ---- the limits ----------------------------------------------------------------------------

export const pairing = new Backoff('pairing code');
export const login = new Backoff('admin password');
/** Admin sign-in from the internet: 3 tries, then 5 min doubling up to a day. */
export const remoteLogin = new Backoff('admin password from the internet', { free: 3, baseMs: 5 * 60_000, maxMs: 24 * 3600_000 });

/** Access requests at /register, per address: only ones that were accepted count. */
export const registrations = new Quota('access requests', { max: 2, windowMs: 24 * 3600_000 });

/** Requests with a missing or wrong key, per address (scanners, old devices after "Unpair all"). */
export const unauthorised = new Bucket('requests without a valid key', { burst: 30, perSecond: 0.5 });
/** Poster images, per address (no key needed: they're plain <img> tags). */
export const images = new Bucket('poster images', { burst: 300, perSecond: 10 });
/** Everything under /api, per device. A TV's home screen makes a burst of calls. */
export const api = new Bucket('API requests', { burst: 120, perSecond: 4 });
/** Calls that hit the indexer, per device: a minute's burst, and a cap per hour. */
export const indexer = new Bucket('indexer searches', { burst: 20, perSecond: 1 / 3 });
export const indexerHourly = new Bucket('indexer searches per hour', { burst: 150, perSecond: 150 / 3600 });
/** Starting playback (may start ffmpeg), per device. Seeking in a converted stream restarts it. */
export const playback = new Bucket('starting playback', { burst: 30, perSecond: 0.5 });

const INDEXER_ROUTES = [/^\/api\/search$/, /^\/api\/browse$/, /^\/api\/stream(\/auto)?$/, /^\/api\/catalog\/(movie|tv)\/\d+\/releases$/];
const PLAY_ROUTE = /^\/api\/media\/\w+\/play$/;

/** Budgets for one request from a paired device; seconds to wait, or 0. */
export function forDevice(deviceKey, method, path) {
  if (!path.startsWith('/api/')) return 0;
  let wait = api.take(deviceKey);
  if (wait) return wait;
  if (INDEXER_ROUTES.some((re) => re.test(path))) {
    wait = indexer.take(deviceKey) || indexerHourly.take(deviceKey);
    if (wait) return wait;
  }
  if (method === 'POST' && PLAY_ROUTE.test(path)) return playback.take(deviceKey);
  return 0;
}

setInterval(() => {
  for (const x of [pairing, registrations, login, remoteLogin, unauthorised, images, api, indexer, indexerHourly, playback]) x.prune();
}, 600_000).unref();
