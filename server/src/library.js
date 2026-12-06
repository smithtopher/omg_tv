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

// Decide direct play vs HLS remux/transcode, given what the TV says it can decode.
export function decide(info, caps) {
  const videoOk = new Set(caps.video);
  const audioOk = new Set(caps.audio);
  const v = info.video[0];
  const audioPick =
    info.audio.find((a) => a.default && audioOk.has(a.codec)) || info.audio.find((a) => audioOk.has(a.codec)) || null;
  const anyAudio = info.audio.find((a) => a.default) || info.audio[0] || null;

  const containerOk = caps.containers
    ? (caps.containers.includes('mp4') && /mp4|mov/.test(info.formatNames)) || (caps.containers.includes('mkv') && /matroska/.test(info.formatNames))
    : /matroska|webm|mov|mp4/.test(info.formatNames);
  const vOk = v && videoOk.has(v.codec) && (!caps.maxHeight || v.height <= caps.maxHeight);
  const aOk = !anyAudio || !!audioPick;

  const reasons = [];
  if (!containerOk) reasons.push(`container ${info.container}`);
  if (!vOk) reasons.push(`video ${v?.codec} ${v?.height}p`);
  if (!aOk) reasons.push(`audio ${info.audio.map((a) => a.codec).join('/')}`);

  if (containerOk && vOk && aOk) return { mode: 'direct', reasons };
  return {
    mode: 'hls',
    reasons,
    copyVideo: !!vOk,
    audioStream: audioPick || anyAudio,
    copyAudio: !!audioPick,
  };
}
