import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.js';
import { parseRelease, displayName } from './release.js';
import * as sab from './sab.js';
import { JsonStore } from './store.js';
import * as tmdb from './tmdb.js';

const run = promisify(execFile);
const VIDEO_EXT = new Set(['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.ts', '.m2ts', '.webm', '.wmv', '.mpg', '.mpeg']);

const probeCache = new JsonStore(path.join(config.dataDir, 'probe.json'));
export const progress = new JsonStore(path.join(config.dataDir, 'progress.json'));

const byId = new Map(); // id -> { id, path, ... }

const idFor = (p) => crypto.createHash('sha1').update(p).digest('hex').slice(0, 16);

async function walk(dir, out, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('_UNPACK_') || e.name.startsWith('_FAILED_')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out, depth + 1);
    else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase()) && !/\bsample\b/i.test(e.name)) out.push(full);
  }
}

export async function scan() {
  const roots = new Set(config.mediaDirs);
  try {
    if (sab.enabled()) for (const h of await sab.history(200)) {
      if (h.status === 'Completed' && h.storage) roots.add(h.storage);
    }
  } catch {
    /* SAB down: still show what's on disk */
  }
  const files = [];
  for (const r of roots) {
    try {
      const st = await fs.promises.stat(r);
      if (st.isDirectory()) await walk(r, files);
      else if (VIDEO_EXT.has(path.extname(r).toLowerCase())) files.push(r);
    } catch {}
  }

  const unique = [...new Set(files)];
  const items = [];
  for (const file of unique) {
    let st;
    try {
      st = await fs.promises.stat(file);
    } catch {
      continue;
    }
    if (st.size < 30 * 1024 * 1024) continue; // skip junk/samples
    // Use the folder name when the file name is obfuscated
    const fileBase = path.basename(file);
    const folderBase = path.basename(path.dirname(file));
    const looksObfuscated = /^[a-f0-9]{16,}\./i.test(fileBase) || !/[a-z]{3}/i.test(fileBase.replace(/\.\w+$/, ''));
    const parsed = parseRelease(looksObfuscated ? folderBase : fileBase);
    const id = idFor(file);
    const p = progress.get(id);
    const item = {
      id,
      path: file,
      file: fileBase,
      name: displayName(parsed),
      parsed,
      size: st.size,
      addedAt: st.mtime.toISOString(),
      kind: parsed.season != null ? 'tv' : 'movie',
      position: p?.position || 0,
      duration: p?.duration || probeCache.get(file)?.duration || null,
      watched: !!p?.watched,
    };
    byId.set(id, item);
    items.push(item);
  }
  items.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  await Promise.all(
    items.map(async (it) => {
      it.meta = await tmdb.lookup(it.parsed, it.kind).catch(() => null);
      if (it.kind === 'tv' && it.meta?.tmdbId) {
        it.episodeMeta = await tmdb.episode(it.meta.tmdbId, it.parsed.season, it.parsed.episode).catch(() => null);
      }
    }),
  );
  return items.map(({ path: _p, ...pub }) => pub);
}

export function get(id) {
  return byId.get(id);
}

export async function probe(file, size) {
  // Streams are probed over our own HTTP endpoint; key them by URL (minus token) + size.
  const remote = /^https?:/.test(file);
  const st = remote ? { mtimeMs: 0, size } : await fs.promises.stat(file);
  const key = remote ? file.replace(/\?.*$/, '') : file;
  const cached = probeCache.get(key);
  if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) return cached;

  if (!config.ffprobe) throw Object.assign(new Error('ffprobe was not found. Install ffmpeg (see the setup page).'), { status: 503 });
  const { stdout } = await run(config.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
    maxBuffer: 20 * 1024 * 1024,
  });
  const j = JSON.parse(stdout);
  const streams = j.streams || [];
  const info = {
    mtime: st.mtimeMs,
    size: st.size,
    container: (j.format?.format_name || '').split(',')[0],
    formatNames: j.format?.format_name || '',
    duration: Number(j.format?.duration || 0),
    bitrate: Number(j.format?.bit_rate || 0),
    video: streams
      .filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
      .map((s) => ({ index: s.index, codec: s.codec_name, profile: s.profile, width: s.width, height: s.height, pixFmt: s.pix_fmt })),
    audio: streams
      .filter((s) => s.codec_type === 'audio')
      .map((s, i) => ({
        index: s.index,
        rel: i,
        codec: s.codec_name,
        channels: s.channels,
        language: s.tags?.language || null,
        title: s.tags?.title || null,
        default: !!s.disposition?.default,
      })),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({
        index: s.index, codec: s.codec_name, language: s.tags?.language || null, title: s.tags?.title || null,
        forced: !!s.disposition?.forced, hi: !!s.disposition?.hearing_impaired,
      })),
  };
  probeCache.set(key, info);
  return info;
}

// Subtitles a browser can show once converted to WebVTT. Picture-based ones (PGS, VobSub) would
// need burning into the video, which means converting it.
const TEXT_SUBTITLES = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
export const isTextSubtitle = (s) => TEXT_SUBTITLES.has(s.codec);

// Languages: files use ISO 639-2 (bibliographic "fre" or terminology "fra"), players send 639-1
// ("en") or 639-2. Everything is compared as 639-2/T.
const B2T = { fre: 'fra', ger: 'deu', dut: 'nld', chi: 'zho', cze: 'ces', gre: 'ell', rum: 'ron', baq: 'eus', may: 'msa', per: 'fas',
  arm: 'hye', geo: 'kat', ice: 'isl', mac: 'mkd', alb: 'sqi', bur: 'mya', slo: 'slk', tib: 'bod', wel: 'cym', scc: 'srp', scr: 'hrv', nob: 'nor', nno: 'nor' };
const TWO = { en: 'eng', fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por', nl: 'nld', sv: 'swe', da: 'dan', no: 'nor', nb: 'nor', nn: 'nor',
  fi: 'fin', pl: 'pol', ru: 'rus', uk: 'ukr', cs: 'ces', sk: 'slk', tr: 'tur', el: 'ell', hu: 'hun', ro: 'ron', bg: 'bul', hr: 'hrv', sr: 'srp',
  sl: 'slv', ja: 'jpn', ko: 'kor', zh: 'zho', ar: 'ara', he: 'heb', hi: 'hin', th: 'tha', vi: 'vie', id: 'ind', ms: 'msa', fa: 'fas',
  ta: 'tam', te: 'tel', ca: 'cat', eu: 'eus', gl: 'glg', is: 'isl', et: 'est', lv: 'lav', lt: 'lit', ga: 'gle', cy: 'cym' };
export function langCode(l) {
  if (!l) return null;
  const c = String(l).toLowerCase().split(/[-_]/)[0];
  return TWO[c] || B2T[c] || c;
}

/**
 * Which audio track to play: one asked for by index, else the listener's language, else a track
 * titled "Original", else one the player can decode, else the default. Commentaries come last.
 */
export function pickAudio(info, caps, { lang = null, index = null } = {}) {
  const tracks = info.audio || [];
  if (!tracks.length) return null;
  if (index != null && index !== '') {
    const t = tracks.find((a) => a.index === Number(index));
    if (t) return t;
  }
  const want = langCode(lang);
  const ok = new Set(caps.audio);
  const score = (a) => (want && langCode(a.language) === want ? 1000 : 0)
    - (/comment/i.test(a.title || '') ? 500 : 0)
    + (/original/i.test(a.title || '') ? 100 : 0)
    + (ok.has(a.codec) ? 20 : 0)
    + (a.default ? 10 : 0);
  return tracks.reduce((best, a) => (score(a) > score(best) ? a : best)); // ties: the earlier track
}

// Decide direct play vs HLS remux/transcode, given what the player can decode and which audio
// track it should play (prefs: { lang, index }).
export function decide(info, caps, prefs = {}) {
  const videoOk = new Set(caps.video);
  const audioOk = new Set(caps.audio);
  const v = info.video[0];
  const chosen = pickAudio(info, caps, prefs);
  // A browser plays a file's default (or first) audio track and can't switch: direct play only if
  // that's the one we want. The TV app picks the track itself (caps.audioSelect).
  const browserTrack = info.audio.find((a) => a.default) || info.audio[0] || null;

  const containerOk = caps.containers
    ? (caps.containers.includes('mp4') && /mp4|mov/.test(info.formatNames)) || (caps.containers.includes('mkv') && /matroska/.test(info.formatNames))
    : /matroska|webm|mov|mp4/.test(info.formatNames);
  const vOk = v && videoOk.has(v.codec) && (!caps.maxHeight || v.height <= caps.maxHeight);
  const aOk = !chosen || audioOk.has(chosen.codec);
  const trackOk = caps.audioSelect !== false || !chosen || chosen === browserTrack;

  const reasons = [];
  if (!containerOk) reasons.push(`container ${info.container}`);
  if (!vOk) reasons.push(`video ${v?.codec} ${v?.height}p`);
  if (!aOk) reasons.push(`audio ${chosen.codec}`);
  if (aOk && !trackOk) reasons.push('audio track choice');

  if (containerOk && vOk && aOk && trackOk) return { mode: 'direct', reasons, audioStream: chosen };
  return {
    mode: 'hls',
    reasons,
    copyVideo: !!vOk,
    audioStream: chosen,
    copyAudio: aOk,
  };
}
