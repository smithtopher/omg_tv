// Minimal NNTP client (TLS, AUTHINFO, BODY/STAT) with a connection pool and yEnc decoding.
// Enough to fetch Usenet articles on demand for streaming.
import tls from 'node:tls';
import net from 'node:net';
import { config, events } from './config.js';
import * as notify from './notify.js';

const CRLF_DOT_CRLF = Buffer.from('\r\n.\r\n');
const EMPTY = Buffer.alloc(0);

class Conn {
  constructor(server) {
    this.server = server;
    this.sock = null;
    // Received bytes not yet consumed: buf is a view of mem[start, start + buf.length). mem grows by
    // doubling, so an ~750 KB article costs a few copies instead of one per socket chunk.
    this.mem = EMPTY;
    this.start = 0;
    this.buf = EMPTY;
    this.waiter = null; // { multiline, resolve, reject }
    this.dead = false;
    this.onDead = null; // set by the pool
  }

  async open() {
    const { host, port, ssl } = this.server;
    await new Promise((resolve, reject) => {
      const onErr = (e) => reject(e);
      this.sock = ssl
        ? tls.connect({ host, port, servername: host }, resolve)
        : net.connect({ host, port }, resolve);
      this.sock.once('error', onErr);
      this.sock.setTimeout(30_000);
    });
    this.sock.on('data', (d) => this.onData(d));
    this.sock.on('error', (e) => this.fail(e));
    this.sock.on('close', () => this.fail(new Error('connection closed')));
    this.sock.on('timeout', () => this.fail(new Error('connection timed out')));
    const greet = await this.read(false);
    if (!/^20[01]/.test(greet.line)) throw new Error(`NNTP greeting: ${greet.line}`);
    if (this.server.username) {
      const u = await this.cmd(`AUTHINFO USER ${this.server.username}`);
      if (u.line.startsWith('381')) {
        const p = await this.cmd(`AUTHINFO PASS ${this.server.password}`);
        if (!p.line.startsWith('281')) throw new Error(`NNTP auth failed: ${p.line}`);
      } else if (!u.line.startsWith('281')) throw new Error(`NNTP auth failed: ${u.line}`);
    }
  }

  fail(e) {
    if (this.dead) return;
    this.dead = true;
    this.sock?.destroy();
    const w = this.waiter;
    this.waiter = null;
    w?.reject(e);
    this.onDead?.();
  }

  onData(d) {
    const len = this.buf.length;
    if (!len) {
      this.mem = d;
      this.start = 0;
    } else {
      if (this.start + len + d.length > this.mem.length) {
        // Socket chunks are never written into: a chunk used as mem is full, so this always copies first.
        const mem = Buffer.allocUnsafe(Math.max(2 * (len + d.length), 64 * 1024));
        this.mem.copy(mem, 0, this.start, this.start + len);
        this.mem = mem;
        this.start = 0;
      }
      d.copy(this.mem, this.start + len);
    }
    this.buf = this.mem.subarray(this.start, this.start + len + d.length);
    this.check();
  }

  consume(n) {
    this.start += n;
    this.buf = this.buf.subarray(n);
    if (!this.buf.length) { this.mem = EMPTY; this.start = 0; this.buf = EMPTY; } // let the big buffer go
  }

  check() {
    const w = this.waiter;
    if (!w) return;
    const eol = this.buf.indexOf('\r\n');
    if (eol < 0) return;
    const line = this.buf.subarray(0, eol).toString('latin1');
    const multi = w.multiline && /^2(22|20|21|15)/.test(line); // body/article/head/list carry data
    if (!multi) {
      this.consume(eol + 2);
      this.waiter = null;
      return w.resolve({ line });
    }
    // Data block ends with CRLF.CRLF; an empty body is just ".\r\n" right after the status line.
    let end;
    if (this.buf.length >= eol + 5 && this.buf[eol + 2] === 0x2e && this.buf[eol + 3] === 0x0d && this.buf[eol + 4] === 0x0a) {
      end = eol;
    } else {
      end = this.buf.indexOf(CRLF_DOT_CRLF, Math.max(eol, w.scanFrom || eol));
      if (end < 0) {
        w.scanFrom = Math.max(eol, this.buf.length - 4);
        return;
      }
    }
    // A view, not a copy: bytes already received are never overwritten (new ones go after them).
    const data = this.buf.subarray(eol + 2, end + 2); // include final CRLF of last line
    this.consume(end + 5);
    this.waiter = null;
    w.resolve({ line, data });
  }

  read(multiline) {
    if (this.dead) return Promise.reject(new Error('connection is dead'));
    return new Promise((resolve, reject) => {
      this.waiter = { multiline, resolve, reject };
      this.check();
    });
  }

  cmd(text, multiline = false) {
    this.sock.write(text + '\r\n');
    return this.read(multiline);
  }
}

// ---- pool --------------------------------------------------------------------

const idle = [];
const queue = [];
const live = new Set(); // every connection, busy or idle, so maintenance mode can drop them all
let open = 0;
let blocked = false; // maintenance mode: no connections at all

const blockedError = () => Object.assign(new Error('The server is down for maintenance'), { status: 503, maintenance: true });

/** Maintenance mode on: drop every connection now (including mid-download) and refuse new ones. */
export function block() {
  blocked = true;
  for (const w of queue.splice(0)) w.reject(blockedError());
  for (const c of live) c.fail(blockedError());
  live.clear();
  open -= idle.length;
  idle.length = 0;
}
export function unblock() {
  blocked = false;
}

/** Most connections WTFlicks will open, whatever is saved: the setup page offers the same range. */
export const MAX_CONNECTIONS = 50;

function maxConns() {
  return Math.max(1, Math.min(config.nntp.connections, MAX_CONNECTIONS));
}

/** Connections in use, open and allowed, for the setup page's "Now playing" panel. */
export const poolStats = () => ({ busy: open - idle.length, open, max: maxConns(), waiting: queue.length });

function noServer() {
  return Object.assign(new Error('No Usenet provider is set up yet. Add one on the server\'s setup page.'), { status: 503 });
}

async function acquire() {
  if (blocked) throw blockedError();
  if (!config.nntp.host) throw noServer();
  while (idle.length) {
    const c = idle.pop();
    if (!c.dead) return c;
    live.delete(c);
    open--;
  }
  if (open < maxConns()) {
    open++;
    const c = new Conn(config.nntp);
    live.add(c);
    c.onDead = () => forget(c);
    try {
      await c.open();
      notify.usenetWorked();
      return c;
    } catch (e) {
      if (!blocked) notify.usenetFailed(e);
      open--;
      live.delete(c);
      c.fail(e);
      // The slot is free again: let someone waiting try it, or they'd wait forever when every new
      // connection fails (e.g. the provider refusing logins): nothing else would ever wake them.
      const w = queue.shift();
      if (w) acquire().then(w.resolve, w.reject);
      throw e;
    }
  }
  return new Promise((resolve, reject) => queue.push({ resolve, reject }));
}

// A connection that dies while idle (the provider or our 30 s timeout closes it between bursts)
// leaves the pool at once. Forgetting it only when next picked left it in `live` forever: ~60 KB
// per closed TLS socket, dozens every few minutes while streaming. A busy one is handled by release().
function forget(c) {
  const i = idle.indexOf(c);
  if (i < 0) return;
  idle.splice(i, 1);
  live.delete(c);
  open--;
}

function release(c) {
  if (blocked && !c.dead) c.fail(blockedError());
  if (c.dead) {
    live.delete(c);
    open--;
    // Someone is waiting and we just lost a slot: let them open a fresh connection.
    const w = queue.shift();
    if (w) acquire().then(w.resolve, w.reject);
    return;
  }
  const w = queue.shift();
  if (w) w.resolve(c);
  else idle.push(c);
}

async function withConn(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    const c = await acquire();
    try {
      const r = await fn(c);
      release(c);
      return r;
    } catch (e) {
      lastErr = e;
      c.fail(e);
      release(c);
      if (blocked) break;
    }
  }
  throw lastErr;
}

export class MissingArticle extends Error {}
/** The article is there, but isn't in the format video is posted in. */
export class NotYenc extends Error {}

const wrap = (id) => (id.startsWith('<') ? id : `<${id}>`);

/** Fetch and yEnc-decode one article. Resolves to { data, begin, end, total, name }. */
export async function body(messageId) {
  const r = await withConn((c) => c.cmd(`BODY ${wrap(messageId)}`, true));
  if (r.line.startsWith('430') || r.line.startsWith('423')) throw new MissingArticle(`missing article ${messageId}`);
  if (!r.line.startsWith('222')) throw new Error(`NNTP BODY: ${r.line}`);
  return yDecode(r.data);
}

/** Does the article exist? (cheap: no body transferred) Throws unless the provider says yes or no. */
export async function stat(messageId) {
  const r = await withConn((c) => c.cmd(`STAT ${wrap(messageId)}`));
  if (r.line.startsWith('223')) return true;
  if (r.line.startsWith('430') || r.line.startsWith('423')) return false;
  throw new Error(`NNTP STAT: ${r.line}`);
}

export function closeAll() {
  for (const c of [...idle]) c.fail(new Error('shutdown')); // each one forgets itself
}

// New provider details: drop pooled connections so the next request uses them.
events.on('usenet-changed', closeAll);

/** Setup page "Test": connect, log in, check the server answers. */
export async function testServer(server) {
  const c = new Conn(server);
  const t0 = Date.now();
  try {
    await c.open();
    const r = await c.cmd('DATE');
    return { ok: true, ms: Date.now() - t0, reply: r.line };
  } finally {
    try { c.sock?.write('QUIT\r\n'); } catch {}
    c.fail(new Error('done'));
  }
}

// ---- yEnc ----------------------------------------------------------------------

const kv = (line) => {
  const out = {};
  // name= is always last and may contain spaces
  const nameAt = line.indexOf(' name=');
  if (nameAt >= 0) out.name = line.slice(nameAt + 6).trim();
  const head = nameAt >= 0 ? line.slice(0, nameAt) : line;
  for (const m of head.matchAll(/(\w+)=(\S+)/g)) out[m[1]] = m[2];
  return out;
};

/** Decode a dot-stuffed NNTP body containing a yEnc part. */
export function yDecode(raw) {
  const out = Buffer.allocUnsafe(raw.length);
  let o = 0;
  let i = 0;
  const n = raw.length;
  let ybegin = null;
  let ypart = null;
  let inData = false;
  while (i < n) {
    // one line per iteration
    let eol = raw.indexOf(0x0a, i);
    if (eol < 0) eol = n;
    let s = i;
    let e = eol > i && raw[eol - 1] === 0x0d ? eol - 1 : eol;
    if (raw[s] === 0x2e && raw[s + 1] === 0x2e) s++; // dot-unstuffing
    if (raw[s] === 0x3d && raw[s + 1] === 0x79) {
      // =y control line
      const line = raw.subarray(s, e).toString('latin1');
      if (line.startsWith('=ybegin')) { ybegin = kv(line); inData = true; }
      else if (line.startsWith('=ypart')) ypart = kv(line);
      else if (line.startsWith('=yend')) inData = false;
    } else if (inData) {
      for (let j = s; j < e; j++) {
        let c = raw[j];
        if (c === 0x3d) {
          j++;
          c = raw[j] - 64;
        }
        out[o++] = (c - 42) & 0xff;
      }
    }
    i = eol + 1;
  }
  if (!ybegin) throw new NotYenc('article is not yEnc');
  const total = Number(ybegin.size);
  const begin = ypart ? Number(ypart.begin) - 1 : 0;
  const end = ypart ? Number(ypart.end) : total;
  return { data: out.subarray(0, o), begin, end, total, name: ybegin.name || '' };
}
