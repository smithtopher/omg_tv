// Stream a video straight out of an NZB, without downloading it first.
//
// An NZB lists the Usenet articles (≈700 KB yEnc parts) that make up each posted file. Releases are
// either the bare video, a byte-split of it (.001/.002…), a stored (uncompressed) 7z, or a set of
// stored RAR volumes. In every case the video's bytes sit contiguously inside those files, so we
// can map any byte range of the video to a list of articles and fetch only those, on demand.
// Compressed or encrypted archives can't be streamed; we report why and the caller moves on.
import { XMLParser } from 'fast-xml-parser';
import crypto from 'node:crypto';
import os from 'node:os';
import * as nntp from './nntp.js';

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' });
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

/**
 * This release can't be streamed, whoever asks and however often: `code` says why, and
 * badreleases.js remembers it. Problems that may pass (login, network) are thrown as they are, never
 * as this.
 */
export class NotStreamable extends Error {
  constructor(message, code = 'format') {
    super(message);
    this.code = code; // format, gone (articles missing at the provider) or episode (not in this pack)
  }
}

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|ts|m2ts|mov|webm|wmv|mpg)$/i;
const JUNK_EXT = /\.(par2|nfo|sfv|srr|nzb|jpg|jpeg|png|txt|url|exe|srt|sub|idx)$/i;

// ---- article cache (shared across streams so seeks and re-probes are cheap) -----------
// About 10% of the machine's memory, in parts of ≈ 800 KB: 400 (≈ 320 MB) on 4 GB and up, ≈ 115 on a
// 1 GB VPS, where 400 got the server killed for running out of memory. Enough for each stream's
// look-ahead (PREFETCH parts) plus some going back.
const CACHE_MAX = Math.max(64, Math.min(400, Math.round(os.totalmem() * 0.1 / 800e3)));
const cache = new Map(); // message-id -> Promise<part>

function fetchPart(id) {
  let p = cache.get(id);
  if (p) {
    cache.delete(id);
    cache.set(id, p); // LRU touch
    return p;
  }
  p = nntp.body(id);
  p.catch(() => cache.delete(id));
  cache.set(id, p);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return p;
}

// ---- NZB parsing ---------------------------------------------------------------

const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function parseNzb(xml) {
  const doc = parser.parse(xml);
  const meta = arr(doc?.nzb?.head?.meta);
  const pw = meta.find((m) => m?.type === 'password');
  const password = pw ? unescape(String(pw['#text'] ?? '')) || null : null;
  const files = arr(doc?.nzb?.file).map((f, i) => {
    const subject = unescape(String(f.subject || ''));
    const name = subject.match(/"([^"]+)"/)?.[1] || subject.match(/([\w.\-+]+\.[a-z0-9]{2,4})\b/i)?.[1] || subject;
    const idx = subject.match(/[[(](\d+)\/(\d+)[\])]/);
    const segments = arr(f.segments?.segment)
      .map((s) => ({ number: Number(s.number), bytes: Number(s.bytes), id: String(s['#text'] ?? s).trim() }))
      .sort((a, b) => a.number - b.number);
    return { name, subject, order: idx ? Number(idx[1]) : i, segments, bytes: segments.reduce((n, s) => n + s.bytes, 0) };
  });
  if (!files.length) throw new NotStreamable('NZB has no files');
  return { files, password };
}

// ---- byte sources ----------------------------------------------------------------

const PREFETCH = 16; // parts kept in flight ahead of the reader

/** One posted file: a run of yEnc parts. */
class PostedFile {
  constructor(file, first) {
    this.file = file;
    this.name = first.name || file.name;
    this.size = first.total;
    this.partSize = first.end - first.begin; // all parts but the last share this size
    this.missing = 0;
  }

  partFor(off) {
    return Math.min(Math.floor(off / this.partSize), this.file.segments.length - 1);
  }

  async part(k) {
    const seg = this.file.segments[k];
    try {
      const p = await fetchPart(seg.id);
      return { begin: p.begin, data: p.data };
    } catch (e) {
      if (!(e instanceof nntp.MissingArticle)) throw e;
      // Can't repair on the fly: zero-fill so playback glitches instead of stopping.
      this.missing++;
      console.warn(`[stream] ${e.message} (${this.name} part ${k + 1}); filling with zeros`);
      const begin = k * this.partSize;
      return { begin, data: Buffer.alloc(Math.max(0, Math.min(this.partSize, this.size - begin))) };
    }
  }

  prefetch(off) {
    const k = this.partFor(off);
    for (let i = k; i < Math.min(k + PREFETCH, this.file.segments.length); i++) fetchPart(this.file.segments[i].id).catch(() => {});
  }

  async *read(start, end) {
    let k = this.partFor(start);
    const last = this.partFor(end - 1);
    const ahead = [];
    const queue = (i) => { if (i <= last && i < this.file.segments.length) ahead.push(this.part(i)); };
    for (let i = k; i < k + PREFETCH; i++) queue(i);
    let next = k + PREFETCH;
    let pos = start;
    while (pos < end && ahead.length) {
      const p = await ahead.shift();
      queue(next++);
      const pEnd = p.begin + p.data.length;
      if (pos < p.begin || pos >= pEnd) {
        // Uneven part sizes: the guess was off. Fall back to a direct lookup.
        const fixed = await this.seekPart(pos);
        if (!fixed) throw new Error(`can't locate byte ${pos} in ${this.name}`);
        yield* this.read(pos, end);
        return;
      }
      const s = pos - p.begin;
      const e = Math.min(p.data.length, end - p.begin);
      yield p.data.subarray(s, e);
      pos += e - s;
    }
  }

  async seekPart(pos) {
    // Rare: posters that use varying part sizes. Re-estimate from what we've seen.
    for (let k = 0; k < this.file.segments.length; k++) {
      const p = await this.part(k);
      if (pos >= p.begin && pos < p.begin + p.data.length) {
        this.partSize = Math.max(1, Math.floor(p.begin / Math.max(1, k)) || p.data.length);
        return true;
      }
      if (p.begin > pos) return false;
    }
    return false;
  }
}

/** A window [offset, offset+size) of another source. */
class Slice {
  constructor(src, offset, size) { Object.assign(this, { src, offset, size }); }
  prefetch(off) { this.src.prefetch(this.offset + off); }
  read(start, end) { return this.src.read(this.offset + start, this.offset + end); }
}

/** Several sources back to back (split files, RAR volumes). */
class Concat {
  constructor(parts) {
    this.parts = parts;
    this.size = parts.reduce((n, p) => n + p.size, 0);
  }
  prefetch(off) {
    let base = 0;
    for (const p of this.parts) {
      if (off < base + p.size) return p.prefetch(off - base);
      base += p.size;
    }
  }
  async *read(start, end) {
    let base = 0;
    for (let i = 0; i < this.parts.length; i++) {
      const p = this.parts[i];
      const pEnd = base + p.size;
      if (end <= base) break;
      if (start < pEnd) {
        // Warm up the next piece so crossing a volume boundary doesn't stall.
        if (end > pEnd && this.parts[i + 1]) this.parts[i + 1].prefetch(0);
        yield* p.read(Math.max(0, start - base), Math.min(p.size, end - base));
      }
      base = pEnd;
    }
  }
}

/** Read an exact byte range into one buffer (for headers). */
async function readBytes(src, start, len) {
  const bufs = [];
  for await (const b of src.read(start, Math.min(src.size, start + len))) bufs.push(b);
  return Buffer.concat(bufs);
}

// ---- format detection --------------------------------------------------------------

const RAR4 = Buffer.from('526172211a0700', 'hex');
const RAR5 = Buffer.from('526172211a070100', 'hex');
const SEVENZ = Buffer.from('377abcaf271c', 'hex');

function sniff(b) {
  if (b.subarray(0, 8).equals(RAR5)) return 'rar5';
  if (b.subarray(0, 7).equals(RAR4)) return 'rar4';
  if (b.subarray(0, 6).equals(SEVENZ)) return '7z';
  if (b.subarray(0, 8).toString('latin1') === 'PAR2\0PKT') return 'par2';
  return videoMagic(b, 0) ? 'video' : 'unknown';
}

function videoMagic(b, at) {
  if (b.length < at + 12) return null;
  if (b.readUInt32BE(at) === 0x1a45dfa3) return 'mkv';
  if (b.toString('latin1', at + 4, at + 8) === 'ftyp') return 'mp4';
  if (b.toString('latin1', at, at + 4) === 'RIFF' && b.toString('latin1', at + 8, at + 11) === 'AVI') return 'avi';
  if (b[at] === 0x47 && b[at + 188] === 0x47) return 'ts';
  return null;
}

// RAR5 variable-length integers
function vint(b, o) {
  let v = 0, shift = 0, i = o;
  for (; i < b.length; i++) {
    v += (b[i] & 0x7f) * 2 ** shift;
    shift += 7;
    if (!(b[i] & 0x80)) return [v, i + 1];
  }
  throw new Error('truncated vint');
}

// ---- RAR5 (with AES-256 decryption) ----------------------------------------------

const kdfCache = new Map();
function rar5Key(password, salt, lg2) {
  const k = `${salt.toString('hex')}:${lg2}`;
  if (!kdfCache.has(k)) kdfCache.set(k, crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, 2 ** lg2, 32, 'sha256'));
  return kdfCache.get(k);
}

function aesDecrypt(key, iv, data) {
  const d = crypto.createDecipheriv(key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}

/**
 * Parse the headers at the start of a RAR5 volume. Handles archives whose headers are encrypted
 * (type-4 encryption header, then every header is IV + AES-CBC ciphertext).
 * Returns { volume, entries[] } where each entry has the byte range of its data in this volume and,
 * if the data is encrypted, the key/IV to decrypt it.
 */
function rar5Headers(b, password) {
  const entries = [];
  let volume = 0;
  let headKey = null;
  let o = 8;
  while (o + 16 < b.length) {
    let h = b; // buffer holding the (decrypted) header
    let hStart = o; // offset of the header's CRC within h
    let after; // offset in b just past this header
    if (headKey) {
      const iv = b.subarray(o, o + 16);
      const first = aesDecrypt(headKey, iv, b.subarray(o + 16, o + 32));
      const [hsize, p] = vint(first, 4);
      const total = Math.ceil((p + hsize) / 16) * 16;
      if (o + 16 + total > b.length) break;
      h = aesDecrypt(headKey, iv, b.subarray(o + 16, o + 16 + total));
      hStart = 0;
      after = o + 16 + total;
    }
    let [hsize, p] = vint(h, hStart + 4);
    const headerEnd = p + hsize;
    if (!headKey) after = headerEnd;
    let type, flags, dsize = 0;
    [type, p] = vint(h, p);
    [flags, p] = vint(h, p);
    if (flags & 1) [, p] = vint(h, p); // extra area size
    if (flags & 2) [dsize, p] = vint(h, p);

    if (type === 4) {
      // Archive encryption header: every following header is encrypted.
      if (!password) throw new NotStreamable('archive is password protected and the NZB has no password');
      let encFlags, lg2;
      [, p] = vint(h, p); // version
      [encFlags, p] = vint(h, p);
      lg2 = h[p++];
      const salt = h.subarray(p, p + 16);
      headKey = rar5Key(password, salt, lg2);
    } else if (type === 1) {
      let aflags;
      [aflags, p] = vint(h, p);
      if (aflags & 2) [volume] = vint(h, p);
    } else if (type === 2) {
      let fflags, unp, comp, nameLen;
      [fflags, p] = vint(h, p);
      [unp, p] = vint(h, p);
      [, p] = vint(h, p); // attributes
      if (fflags & 2) p += 4;
      if (fflags & 4) p += 4;
      [comp, p] = vint(h, p);
      [, p] = vint(h, p); // host os
      [nameLen, p] = vint(h, p);
      const name = h.toString('utf8', p, p + nameLen);
      let enc = null;
      for (let e = p + nameLen; e < headerEnd; ) {
        let rsize, rtype, q;
        [rsize, q] = vint(h, e);
        const recEnd = q + rsize;
        [rtype, q] = vint(h, q);
        if (rtype === 1) {
          if (!password) throw new NotStreamable('archive is password protected and the NZB has no password');
          [, q] = vint(h, q); // version
          [, q] = vint(h, q); // flags
          const lg2 = h[q++];
          const salt = h.subarray(q, q + 16);
          const iv = Buffer.from(h.subarray(q + 16, q + 32));
          enc = { key: rar5Key(password, salt, lg2), iv };
        }
        e = recEnd;
      }
      entries.push({ name, unpacked: unp, method: (comp >> 7) & 7, enc, dataOffset: after, dataSize: dsize, split: { before: !!(flags & 8), after: !!(flags & 16) } });
    } else if (type === 5) {
      break;
    }
    o = after + dsize;
    if (dsize && o > b.length) break; // data runs past what we fetched: that's the big file
  }
  return { volume, entries };
}

/** AES-CBC data inside a volume: decrypt any range by also reading the preceding cipher block. */
class Decrypted {
  constructor(src, key, iv, size) { Object.assign(this, { src, key, iv, size }); }
  prefetch(off) { this.src.prefetch(off); }
  async *read(start, end) {
    const a = Math.floor(start / 16) * 16;
    const z = Math.min(this.src.size, Math.ceil(end / 16) * 16);
    let iv = a === 0 ? this.iv : await readBytes(this.src, a - 16, 16);
    const dec = crypto.createDecipheriv(this.key.length === 32 ? 'aes-256-cbc' : 'aes-128-cbc', this.key, iv);
    dec.setAutoPadding(false);
    let pos = a; // plaintext offset of the next byte dec.update returns
    for await (const c of this.src.read(a, z)) {
      const out = dec.update(c);
      const s = Math.max(0, start - pos);
      const e = Math.min(out.length, end - pos);
      if (e > s) yield out.subarray(s, e);
      pos += out.length;
    }
  }
}

/** Find the file entries in one RAR volume's header bytes. */
function rarEntry(b, kind, password) {
  if (kind === 'rar5') return rar5Headers(b, password);
  const entries = [];
  {
    let o = 7;
    while (o + 7 <= b.length) {
      const type = b[o + 2];
      const flags = b.readUInt16LE(o + 3);
      const hsize = b.readUInt16LE(o + 5);
      if (hsize < 7) break;
      let add = 0;
      if (type === 0x73 && flags & 0x0080) throw new NotStreamable('old-style RAR with encrypted headers (not supported yet)');
      if (type === 0x74) {
        let pack = b.readUInt32LE(o + 7);
        let unp = b.readUInt32LE(o + 11);
        const method = b[o + 25];
        const nameLen = b.readUInt16LE(o + 26);
        let n = o + 32;
        if (flags & 0x100) {
          pack += b.readUInt32LE(n) * 2 ** 32;
          unp += b.readUInt32LE(n + 4) * 2 ** 32;
          n += 8;
        }
        const name = b.toString('latin1', n, n + nameLen).split('\0')[0];
        if (flags & 0x04) throw new NotStreamable('old-style encrypted RAR (not supported yet)');
        entries.push({ name, unpacked: unp, method: method === 0x30 ? 0 : method, enc: null, dataOffset: o + hsize, dataSize: pack });
        add = pack;
      } else if (flags & 0x8000) {
        add = b.readUInt32LE(o + 7);
      }
      if (type === 0x7b) break;
      o += hsize + add;
      if (add && o > b.length) break;
    }
  }
  return { volume: null, entries };
}

// ---- release analysis ------------------------------------------------------------

const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

function volumeKey(name) {
  // .rar before .r00, .r01… ; .part01.rar … ; .7z.001 …
  const m = name.match(/\.r(\d{2,3})$/i);
  if (m) return [name.replace(/\.r\d{2,3}$/i, ''), Number(m[1]) + 1];
  if (/\.rar$/i.test(name) && !/\.part\d+\.rar$/i.test(name)) return [name.replace(/\.rar$/i, ''), 0];
  return [name, 0];
}

function setBase(name) {
  return name
    .replace(/\.part\d+\.rar$/i, '')
    .replace(/\.(rar|r\d{2,3})$/i, '')
    .replace(/(\.7z)?\.\d{3}$/i, '')
    .replace(/\.7z$/i, '');
}

/** Group the NZB's files into candidate sets (one per video / archive). */
function fileSets(files) {
  const useful = files.filter((f) => !JUNK_EXT.test(f.name) && f.segments.length);
  const obfuscated = useful.filter((f) => !/\.(rar|r\d{2,3}|7z|\d{3})$/i.test(f.name) && !VIDEO_EXT.test(f.name));
  const sets = new Map();
  for (const f of useful) {
    const key = obfuscated.includes(f) ? '(unnamed)' : VIDEO_EXT.test(f.name) ? f.name : setBase(f.name);
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key).push(f);
  }
  return [...sets.entries()].map(([key, fs]) => {
    fs.sort((a, b) => {
      if (key === '(unnamed)') return a.order - b.order;
      const [ab, an] = volumeKey(a.name);
      const [bb, bn] = volumeKey(b.name);
      return ab === bb ? an - bn : natural(a.name, b.name);
    });
    return { key, files: fs, bytes: fs.reduce((n, f) => n + f.bytes, 0) };
  });
}

/** Spot-check that the articles still exist (old posts lose parts to retention/takedowns). */
async function healthCheck(files) {
  const all = files.flatMap((f) => f.segments);
  const step = Math.max(1, Math.floor(all.length / 40));
  const sample = all.filter((_, i) => i % step === 0 || i === all.length - 1);
  // Only a plain "no such article" counts as missing, not a connection that failed.
  let error = null;
  const ok = (await Promise.all(sample.map((s) => nntp.stat(s.id).catch((e) => { error = e; return null; })))).filter((x) => x !== null);
  if (ok.length < sample.length / 2) throw error;
  return { checked: ok.length, missing: ok.filter((x) => !x).length };
}

/**
 * Work out how to read the video out of an NZB.
 * `want` (optional) = { season, episode } to pick the right file from a season pack.
 */
export async function open(xml, want = {}) {
  const { files, password } = parseNzb(xml);
  let sets = fileSets(files).sort((a, b) => b.bytes - a.bytes);
  if (want.season != null && want.episode != null && sets.length > 1) {
    const re = new RegExp(`S0*${want.season}E0*${want.episode}(?!\\d)|\\b${want.season}x0*${want.episode}\\b`, 'i');
    const hit = sets.filter((s) => re.test(s.key) || s.files.some((f) => re.test(f.name)));
    if (hit.length) sets = hit;
    else if (sets.filter((s) => s.bytes > sets[0].bytes * 0.3).length > 1) {
      throw new NotStreamable(`couldn't find S${want.season}E${want.episode} in this pack`, 'episode');
    }
  }
  const set = sets[0];
  if (!set) throw new NotStreamable('nothing playable in NZB');

  // First part of every file: sizes for all, archive headers for RAR volumes, and a way to spot
  // obfuscated par2 files (no usable name) so we can drop them.
  let firsts = await Promise.all(set.files.map((f) => fetchPart(f.segments[0].id).catch((e) => e)));
  // Not the release's fault (login, network): say so, rather than calling the articles missing.
  const trouble = firsts.find((x) => x instanceof Error && !(x instanceof nntp.MissingArticle) && !(x instanceof nntp.NotYenc));
  if (trouble) throw trouble;
  if (firsts[0] instanceof nntp.MissingArticle) throw new NotStreamable(`first article is missing: ${firsts[0].message}`, 'gone');
  if (firsts[0] instanceof Error) throw new NotStreamable(`unsupported post: ${firsts[0].message}`);
  const lost = set.files.filter((_, i) => firsts[i] instanceof nntp.MissingArticle);
  const keep = set.files.map((_, i) => !(firsts[i] instanceof Error) && sniff(firsts[i].data) !== 'par2');
  set.files = set.files.filter((_, i) => keep[i]);
  firsts = firsts.filter((_, i) => keep[i]);
  if (!set.files.length) throw new NotStreamable('nothing playable in NZB');

  const health = await healthCheck(set.files);
  if (health.missing > Math.max(1, health.checked * 0.05)) {
    throw new NotStreamable(`${health.missing}/${health.checked} sampled articles are gone from the server`, 'gone');
  }

  // An obfuscated set can include a small file (.nfo, .sfv) we can't tell by its name. RAR5 volumes
  // are numbered and must add up to the whole video, so there anything else can be left out.
  if (set.key === '(unnamed)' && firsts.some((x) => sniff(x.data) === 'rar5')) {
    const rar = firsts.map((x) => sniff(x.data) === 'rar5');
    set.files = set.files.filter((_, i) => rar[i]);
    firsts = firsts.filter((_, i) => rar[i]);
  }

  let posted = set.files.map((f, i) => new PostedFile(f, firsts[i]));
  const kind = sniff(firsts[0].data);

  let source, container, encrypted = false, name = posted[0].name;
  if (kind === 'video') {
    source = posted.length === 1 ? posted[0] : new Concat(posted);
    container = videoMagic(firsts[0].data, 0);
  } else if (kind === '7z') {
    // Split 7z volumes are a plain byte split of one archive.
    const archive = posted.length === 1 ? posted[0] : new Concat(posted);
    const sig = await readBytes(archive, 0, 64);
    const packedSize = Number(sig.readBigUInt64LE(12)); // next-header offset = size of packed streams
    container = videoMagic(sig, 32);
    if (!container) throw new NotStreamable('7z archive is compressed or encrypted');
    source = new Slice(archive, 32, packedSize);
  } else if (kind === 'rar4' || kind === 'rar5') {
    // Parse every volume's headers; RAR5 tells us each volume's number, so obfuscated sets
    // posted out of order still line up.
    const vols = posted.map((p, i) => {
      if (sniff(firsts[i].data) !== kind) throw new NotStreamable(`unexpected file in RAR set: ${p.name}`);
      return { p, ...rarEntry(firsts[i].data, kind, password) };
    });
    if (vols.every((v) => v.volume != null)) vols.sort((a, b) => a.volume - b.volume);
    const first = vols[0].entries.filter((x) => VIDEO_EXT.test(x.name)).sort((a, b) => b.unpacked - a.unpacked)[0];
    if (!first) throw new NotStreamable(`no video inside the archive (${vols[0].entries.map((e) => e.name).join(', ') || 'no files'})`);
    if (first.method !== 0) throw new NotStreamable('archive is compressed (not stored)');
    const picked = first.name;
    const unpacked = first.unpacked;
    const parts = [];
    for (const v of vols) {
      const e = v.entries.find((x) => x.name === picked);
      if (!e) continue; // e.g. a trailing volume holding only another file
      parts.push(new Slice(v.p, e.dataOffset, e.dataSize));
    }
    // Encrypted data is ONE continuous AES-CBC stream across all volumes (each volume carries the
    // same starting IV in its header, but carries on from the previous volume's last block), padded
    // to 16 bytes at the very end. Verified byte-for-byte against 7-Zip's extraction.
    source = first.enc ? new Decrypted(new Concat(parts), first.enc.key, first.enc.iv, unpacked) : new Concat(parts);
    const stored = parts.reduce((n, x) => n + x.size, 0);
    if (first.enc ? stored - unpacked < 0 || stored - unpacked >= 16 : stored !== unpacked) {
      const sums = `${stored} of ${unpacked} bytes`;
      if (lost.length) throw new NotStreamable(`${lost.length} of ${vols.length + lost.length} RAR volumes can't be read, their first article is missing (${sums})`, 'gone');
      throw new NotStreamable(`RAR volumes don't add up (${sums}); set may be incomplete`);
    }
    name = picked;
    const head = await readBytes(source, 0, 512);
    container = videoMagic(head, 0);
    if (!container) throw new NotStreamable(first.enc ? 'wrong password (decrypted data is not a video)' : `${picked} doesn't look like a video`);
    encrypted = !!first.enc;
  } else {
    throw new NotStreamable(`unsupported release format (${kind})`);
  }

  if (!/\.\w{2,4}$/.test(name) || !VIDEO_EXT.test(name)) name = `${set.key}.${container}`;
  return { source, name, size: source.size, container, kind, encrypted, files: set.files.length, health, missing: missingCounter(posted) };
}

// Missing articles are zero-filled so playback carries on; a download checks this and stops instead.
// Made out here on purpose: a closure inside open() would share open()'s scope, keeping the first
// article of every file (`firsts`, ≈ 0.8 MB each) alive for as long as the stream is known. That
// leaked ~30–60 MB per release opened, until the server ran out of memory.
function missingCounter(posted) {
  return () => posted.reduce((n, p) => n + p.missing, 0);
}

export { readBytes };
