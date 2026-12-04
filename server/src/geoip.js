// Approximate location (city, country) of a viewer's IP address, looked up on this server.
//
// Uses DB-IP's free "IP to City Lite" database (CC BY 4.0, https://db-ip.com), downloaded once a
// month into the cache folder. Addresses are never sent anywhere. The file is ~130 MB, so instead
// of loading it we read the few hundred bytes each lookup needs from disk (MaxMind DB format), and
// remember answers per address. Turn it off with GEOIP=off.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { config } from './config.js';
import { isPrivate } from './net.js';

const DIR = path.join(config.cacheDir, 'geoip');
const FILE = path.join(DIR, 'dbip-city-lite.mmdb');
const MAX_AGE_MS = 35 * 24 * 3600_000;
const enabled = process.env.GEOIP !== 'off';

// ---- MaxMind DB reader, reading from disk on demand ----------------------------------------

class Mmdb {
  constructor(file) {
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.pages = new Map(); // page number -> Buffer (small LRU)
    // Metadata sits after the last "\xAB\xCD\xEFMaxMind.com" marker, within the last 128 KB.
    const tailLen = Math.min(this.size, 128 * 1024);
    const tail = this.read(this.size - tailLen, tailLen);
    const at = tail.lastIndexOf(Buffer.from('ABCDEF4d61784d696e642e636f6d', 'hex'));
    if (at < 0) throw new Error('not a MaxMind DB file');
    this.meta = this.decode(this.size - tailLen + at + 14, 0)[0];
    const { node_count: nodes, record_size: rs, ip_version: v } = this.meta;
    Object.assign(this, { nodes, rs, nodeBytes: rs / 4, treeSize: (rs / 4) * nodes });
    this.dataStart = this.treeSize + 16;
    // IPv4 addresses live under ::/96 in an IPv6 tree: walk 96 zero bits once.
    this.v4Start = 0;
    if (v === 6) for (let i = 0; i < 96 && this.v4Start < nodes; i++) this.v4Start = this.record(this.v4Start, 0);
  }

  read(off, len) {
    const PAGE = 4096;
    const out = Buffer.alloc(len);
    for (let done = 0; done < len;) {
      const p = Math.floor((off + done) / PAGE);
      let page = this.pages.get(p);
      if (!page) {
        page = Buffer.alloc(PAGE);
        fs.readSync(this.fd, page, 0, PAGE, p * PAGE);
        this.pages.set(p, page);
        if (this.pages.size > 512) this.pages.delete(this.pages.keys().next().value);
      }
      const from = (off + done) % PAGE;
      done += page.copy(out, done, from, Math.min(PAGE, from + len - done));
    }
    return out;
  }

  record(node, bit) {
    const b = this.read(node * this.nodeBytes, this.nodeBytes);
    if (this.rs === 24) return bit ? b.readUIntBE(3, 3) : b.readUIntBE(0, 3);
    if (this.rs === 28) return bit ? ((b[3] & 0x0f) << 24) | b.readUIntBE(4, 3) : ((b[3] & 0xf0) << 20) | b.readUIntBE(0, 3);
    return bit ? b.readUInt32BE(4) : b.readUInt32BE(0);
  }

  /** Decode the value at absolute offset `off`; pointers are relative to `base`. Returns [value, next]. */
  decode(off, base) {
    const cb = this.read(off++, 1)[0];
    let type = cb >> 5;
    if (type === 1) { // pointer
      const ss = (cb >> 3) & 3;
      const b = this.read(off, ss + 1);
      const v = cb & 7;
      const ptr = ss === 0 ? (v << 8) | b[0]
        : ss === 1 ? ((v << 16) | b.readUInt16BE(0)) + 2048
          : ss === 2 ? ((v << 24) | b.readUIntBE(0, 3)) + 526336
            : b.readUInt32BE(0);
      return [this.decode(base + ptr, base)[0], off + ss + 1];
    }
    if (type === 0) type = 7 + this.read(off++, 1)[0];
    let size = cb & 0x1f;
    if (size >= 29) {
      const n = size - 28;
      const b = this.read(off, n);
      off += n;
      size = n === 1 ? 29 + b[0] : n === 2 ? 285 + b.readUInt16BE(0) : 65821 + b.readUIntBE(0, 3);
    }
    switch (type) {
      case 2: return [this.read(off, size).toString('utf8'), off + size];
      case 3: return [this.read(off, 8).readDoubleBE(0), off + 8];
      case 4: return [this.read(off, size), off + size];
      case 5: case 6: case 9: case 10: case 8: {
        let n = 0;
        for (const x of this.read(off, size)) n = n * 256 + x;
        return [n, off + size];
      }
      case 7: {
        const o = {};
        for (let i = 0; i < size; i++) {
          let k, v;
          [k, off] = this.decode(off, base);
          [v, off] = this.decode(off, base);
          o[k] = v;
        }
        return [o, off];
      }
      case 11: {
        const a = [];
        for (let i = 0; i < size; i++) { let v; [v, off] = this.decode(off, base); a.push(v); }
        return [a, off];
      }
      case 14: return [!!size, off];
      case 15: return [this.read(off, 4).readFloatBE(0), off + 4];
      default: return [null, off + size];
    }
  }

  lookup(ip) {
    let bits;
    let node;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
      bits = ip.split('.').flatMap((o) => [...Number(o).toString(2).padStart(8, '0')]);
      node = this.meta.ip_version === 6 ? this.v4Start : 0;
    } else {
      const [head, tail = ''] = ip.split('::');
      const h = head ? head.split(':') : [];
      const t = tail ? tail.split(':') : [];
      const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
      bits = groups.flatMap((g) => [...parseInt(g || '0', 16).toString(2).padStart(16, '0')]);
      node = 0;
    }
    for (const b of bits) {
      if (node >= this.nodes) break;
      node = this.record(node, b === '1' ? 1 : 0);
    }
    if (node <= this.nodes) return null; // == nodes: not found
    return this.decode(node - this.nodes + this.treeSize, this.dataStart)[0];
  }
}

// ---- download and lookups ------------------------------------------------------------------

let db = null;
let downloading = null;
const cache = new Map(); // ip -> label

function openDb() {
  try {
    db?.fd != null && fs.closeSync(db.fd);
  } catch {}
  db = null;
  cache.clear();
  try {
    if (fs.existsSync(FILE)) db = new Mmdb(FILE);
  } catch (e) {
    console.warn(`[geoip] can't read ${FILE}: ${e.message}`);
  }
}

async function download() {
  fs.mkdirSync(DIR, { recursive: true });
  const now = new Date();
  // This month's file appears on the 1st or so; fall back to last month's.
  for (const d of [now, new Date(now.getFullYear(), now.getMonth() - 1, 1)]) {
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const res = await fetch(`https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`).catch(() => null);
    if (!res?.ok) continue;
    const tmp = `${FILE}.tmp`;
    await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
    fs.renameSync(tmp, FILE);
    console.log(`[geoip] location database updated (DB-IP Lite ${month})`);
    return openDb();
  }
  throw new Error('no DB-IP download available');
}

/** Download the database if it's missing or over a month old. Runs in the background. */
export function refresh() {
  if (!enabled || downloading) return;
  let age = Infinity;
  try { age = Date.now() - fs.statSync(FILE).mtimeMs; } catch {}
  if (!db) openDb();
  if (age < MAX_AGE_MS) return;
  downloading = download()
    .catch((e) => console.warn(`[geoip] couldn't download the location database: ${e.message}`))
    .finally(() => { downloading = null; });
}

/** "Helsinki, FI", "Local network", or the bare address when unknown. */
export function locate(ip) {
  if (!ip) return '';
  if (isPrivate(ip)) return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ? 'Tailscale' : 'Local network';
  if (cache.has(ip)) return cache.get(ip);
  let label = '';
  try {
    const r = db?.lookup(ip);
    if (r) label = [r.city?.names?.en, r.country?.iso_code].filter(Boolean).join(', ');
  } catch (e) {
    console.warn(`[geoip] lookup failed: ${e.message}`);
  }
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  cache.set(ip, label);
  return label;
}

if (enabled) setInterval(refresh, 24 * 3600_000).unref();
