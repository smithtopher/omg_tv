import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { config, events } from './config.js';

const HLS_ROOT = path.join(config.cacheDir, 'hls');
fs.rmSync(HLS_ROOT, { recursive: true, force: true });
fs.mkdirSync(HLS_ROOT, { recursive: true });

const sessions = new Map(); // sid -> session
const SEGMENT_SECONDS = 4;
const IDLE_KILL_MS = 90_000;

// Disk: ffmpeg would otherwise convert the whole film as fast as it can (a 10 GB release in a few
// minutes), filling the disk and hogging Usenet connections. So:
// - it's paused (SIGSTOP) once it's 3 minutes ahead of the furthest segment the player has asked
//   for, and resumed at 2 minutes;
// - Windows has no such signal: there, where ffmpeg supports it (6.1+), it reads a minute's burst
//   for a quick start, then 1.5x real time (-readrate). Only there: -readrate with real releases'
//   subtitle tracks slows reading to ~0.2x real time (measured, ffmpeg 8), so with -readrate no
//   subtitles are written;
// - segments 10 minutes behind that are deleted. Players restart the conversion for longer
//   backward seeks.
const READ_BURST_SECONDS = 60;
const READ_RATE = 1.5;
const KEEP_BEHIND_SEGMENTS = (10 * 60) / SEGMENT_SECONDS; // 10 minutes
const PAUSE_AHEAD_SEGMENTS = (3 * 60) / SEGMENT_SECONDS;
const RESUME_AHEAD_SEGMENTS = (2 * 60) / SEGMENT_SECONDS;
const CAN_PAUSE = process.platform !== 'win32';

// Does this ffmpeg know -readrate_initial_burst (6.1+)? Older ones reject unknown options outright.
let readRateSupport = null; // Promise<boolean>
function supportsReadRate() {
  readRateSupport ??= new Promise((resolve) => {
    if (!config.ffmpeg) return resolve(false);
    execFile(config.ffmpeg, ['-hide_banner', '-h', 'full'], { timeout: 20_000, maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
      const ok = !err && /readrate_initial_burst/.test(String(out));
      if (!ok) console.warn('[transcode] this ffmpeg is older than 6.1: converting without read pacing');
      resolve(ok);
    });
  });
  return readRateSupport;
}
const MIN_FREE_BYTES = 2 * 1024 ** 3;

/** Free and total bytes on the disk that holds conversions. */
export function diskSpace() {
  try {
    const st = fs.statfsSync(HLS_ROOT);
    return { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
  } catch {
    return null;
  }
}

// ---- encoder choice ----------------------------------------------------------------
// Hardware first (fast, cool, quiet), then software. Each candidate is proven with a tiny test
// encode, because ffmpeg lists encoders it was built with even when the GPU/driver isn't there.

const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';
const CANDIDATES = {
  darwin: ['h264_videotoolbox', 'libx264'],
  win32: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'],
  linux: ['h264_nvenc', 'h264_vaapi', 'h264_qsv', 'libx264'],
}[process.platform] || ['libx264'];
export const ENCODERS = ['h264_videotoolbox', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi', 'libx264'];

function preInput(enc) {
  return enc === 'h264_vaapi' ? ['-vaapi_device', VAAPI_DEVICE] : [];
}

function videoArgs(enc, height) {
  const scale = `scale=-2:'min(${height},ih)'`;
  const rate = ['-b:v', '10M', '-maxrate', '12M', '-bufsize', '20M'];
  switch (enc) {
    case 'h264_videotoolbox': return ['-c:v', enc, ...rate, '-profile:v', 'high', '-vf', `${scale},format=yuv420p`];
    case 'h264_nvenc': return ['-c:v', enc, '-preset', 'p4', ...rate, '-profile:v', 'high', '-forced-idr', '1', '-vf', `${scale},format=yuv420p`];
    case 'h264_qsv': return ['-c:v', enc, '-preset', 'faster', ...rate, '-profile:v', 'high', '-vf', `${scale},format=nv12`];
    case 'h264_amf': return ['-c:v', enc, '-quality', 'speed', ...rate, '-profile:v', 'high', '-vf', `${scale},format=nv12`];
    case 'h264_vaapi': return ['-c:v', enc, ...rate, '-profile:v', 'high', '-vf', `${scale},format=nv12,hwupload`];
    default: return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-maxrate', '12M', '-bufsize', '20M', '-profile:v', 'high', '-vf', `${scale},format=yuv420p`];
  }
}

function tryEncoder(enc) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error', ...preInput(enc), '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=0.5',
      ...videoArgs(enc, 360), '-frames:v', '6', '-f', 'null', '-'];
    execFile(config.ffmpeg, args, { timeout: 20_000 }, (err) => resolve(!err));
  });
}

let chosen = null; // Promise<string|null>
export function encoder() {
  if (!chosen) {
    chosen = (async () => {
      if (!config.ffmpeg) return null;
      const list = config.encoder && config.encoder !== 'auto' ? [config.encoder, ...CANDIDATES] : CANDIDATES;
      for (const enc of list) {
        if (await tryEncoder(enc)) {
          console.log(`[transcode] using ${enc}`);
          return enc;
        }
      }
      console.warn('[transcode] no working H.264 encoder found; files that need converting will fail');
      return null;
    })();
  }
  return chosen;
}
events.on('changed', () => { chosen = null; readRateSupport = null; });

/** For the setup page: which encoders work here. */
export async function probeEncoders() {
  if (!config.ffmpeg) return [];
  const out = [];
  for (const enc of [...new Set([...CANDIDATES, ...ENCODERS])]) out.push({ name: enc, works: await tryEncoder(enc) });
  return out;
}

// Text subtitles come out of the same ffmpeg run as the video, one growing WebVTT file per track
// (sub<stream index>.vtt): no extra reading from Usenet, and switching tracks needs no restart.
// Cue times are "source time - start": each file would otherwise be shifted on its own to start at
// zero, and tracks would disagree. Cues from before the start come out with negative times; the
// player skips them. Capped, though even 40 tracks cost only a few MB and ~1% more CPU.
const MAX_SUBTITLE_TRACKS = 50;

function subtitleArgs(subtitles, dir) {
  return subtitles.slice(0, MAX_SUBTITLE_TRACKS).flatMap((s) => [
    '-map', `0:${s.index}`, '-c:s', 'webvtt', '-avoid_negative_ts', 'disabled', '-flush_packets', '1', '-f', 'webvtt', path.join(dir, `sub${s.index}.vtt`),
  ]);
}

/**
 * Where the HLS stream's time 0 really is, in seconds of the source. Copied video can only start
 * at a keyframe, so it starts up to a few seconds before the requested time; one extra output
 * records the first video packet's time, relative to the requested start (e.g. -3000 ms).
 */
function videoStart(session) {
  if (!session.firstPacketFile) return session.start;
  try {
    const text = fs.readFileSync(session.firstPacketFile, 'utf8');
    const tb = text.match(/^#tb 0: (\d+)\/(\d+)/m);
    const pkt = text.match(/^0,\s*(-?\d+),/m);
    if (tb && pkt) return Math.max(0, session.start + (Number(pkt[1]) * Number(tb[1])) / Number(tb[2]));
  } catch {}
  return session.start;
}

function buildArgs({ file, start, decision, caps, dir, enc, pace, subtitles = [] }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (!decision.copyVideo) args.push(...preInput(enc));
  if (pace) args.push('-readrate', String(READ_RATE), '-readrate_initial_burst', String(READ_BURST_SECONDS));
  if (start > 0) args.push('-ss', String(start));
  args.push('-i', file, '-map', '0:v:0');
  if (decision.audioStream) args.push('-map', `0:${decision.audioStream.index}`);
  args.push('-sn', '-dn');

  if (decision.copyVideo) {
    args.push('-c:v', 'copy');
  } else {
    if (!enc) throw Object.assign(new Error('This video needs converting, but no working H.264 encoder was found (check ffmpeg on the setup page).'), { status: 503 });
    const height = Math.min(caps.maxHeight || 1080, 1080);
    args.push(...videoArgs(enc, height), '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`);
  }

  if (decision.audioStream) {
    if (decision.copyAudio) args.push('-c:a', 'copy');
    else if (caps.audio.includes('eac3') && (decision.audioStream.channels || 2) > 2) {
      args.push('-c:a', 'eac3', '-b:a', '640k', '-ac', '6');
    } else {
      args.push('-c:a', 'aac', '-b:a', '256k', '-ac', '2');
    }
  }

  args.push(
    '-max_muxing_queue_size', '2048',
    '-f', 'hls',
    '-hls_time', String(SEGMENT_SECONDS),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_flags', 'independent_segments+temp_file',
    '-hls_segment_filename', path.join(dir, 'seg%05d.ts'),
    path.join(dir, 'index.m3u8'),
  );
  if (decision.copyVideo) {
    args.push('-map', '0:v:0', '-c:v', 'copy', '-frames:v', '1', '-avoid_negative_ts', 'disabled', '-flush_packets', '1', '-f', 'framecrc', path.join(dir, 'first.txt'));
  }
  args.push(...subtitleArgs(subtitles, dir));
  return args;
}

function waitForSegments(session, n = 2, timeoutMs = 45_000) {
  const playlist = path.join(session.dir, 'index.m3u8');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      // Stopped because a newer request (e.g. another seek) replaced it: not a failure.
      if (session.killed) return reject(Object.assign(new Error('Replaced by a newer request'), { status: 409 }));
      if (session.error) return reject(new Error(session.error));
      let count = 0;
      try {
        count = (fs.readFileSync(playlist, 'utf8').match(/#EXTINF/g) || []).length;
      } catch {}
      if (count >= n || (session.exited && count > 0)) return resolve();
      if (session.exited) return reject(new Error(`ffmpeg exited: ${session.stderr.slice(-500)}`));
      if (Date.now() - started > timeoutMs) return reject(new Error('Timed out waiting for transcoder'));
      setTimeout(tick, 250);
    };
    tick();
  });
}

// Each paired device may run this many conversions at once (a second tab, a seek racing the old
// session). clientId is chosen by the player, so it can't be trusted to limit this on its own.
const MAX_PER_DEVICE = 2;

export async function start({ mediaId, file, start = 0, decision, caps, clientId = 'default', owner = null, subtitles = [] }) {
  // One stream per TV: stop whatever this client was watching before.
  for (const s of sessions.values()) if (s.clientId === clientId) stop(s.id);
  if (owner) {
    const mine = [...sessions.values()].filter((s) => s.owner === owner).sort((a, b) => a.started - b.started);
    for (const s of mine.slice(0, Math.max(0, mine.length - MAX_PER_DEVICE + 1))) stop(s.id);
  }

  const disk = diskSpace();
  if (disk && disk.free < MIN_FREE_BYTES) {
    console.warn(`[hls] refusing to convert: only ${(disk.free / 1e9).toFixed(1)} GB free`);
    throw Object.assign(new Error("The server's disk is nearly full, so it can't convert this video right now."), { status: 507 });
  }
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(HLS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  if (!config.ffmpeg) throw Object.assign(new Error('ffmpeg was not found. Install it (see the setup page).'), { status: 503 });
  const enc = decision.copyVideo ? null : await encoder();
  let args;
  try {
    const pace = !CAN_PAUSE && (await supportsReadRate());
    args = buildArgs({ file, start, decision, caps, dir, enc, pace, subtitles: pace ? [] : subtitles });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  console.log(`[hls ${id}] ffmpeg ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ').replace(/token=[^\s&"]+/g, 'token=***')}`);

  const proc = spawn(config.ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const mode = !decision.copyVideo ? 'video converted' : decision.copyAudio ? 'repackaged' : 'sound converted';
  const firstPacketFile = decision.copyVideo ? path.join(dir, 'first.txt') : null;
  const session = { id, mediaId, clientId, owner, started: Date.now(), mode, dir, proc, start, firstPacketFile, stderr: '', exited: false, error: null, lastSeen: Date.now(), maxSeg: -1, pruned: 0 };
  proc.stderr.on('data', (d) => (session.stderr = (session.stderr + d).slice(-4000)));
  proc.on('exit', (code) => {
    session.exited = true;
    if (code && code !== 255 && !session.killed) {
      session.error = `ffmpeg exit ${code}: ${session.stderr.slice(-500)}`;
      console.error(`[hls ${id}] ${session.error}`);
    }
  });
  proc.on('error', (e) => (session.error = e.message));
  sessions.set(id, session);

  await waitForSegments(session);
  // start: where the stream's time 0 is in the source; subtitleStart: what cue times count from.
  return {
    sessionId: id, playlist: `/hls/${id}/index.m3u8`, start: videoStart(session), subtitleStart: start,
    subtitles: subtitles.slice(0, MAX_SUBTITLE_TRACKS).map((s) => ({ index: s.index, url: `/hls/${id}/sub${s.index}.vtt` })),
  };
}

export function stop(id) {
  const s = sessions.get(id);
  if (!s) return;
  s.killed = true;
  if (!s.exited) s.proc.kill('SIGKILL');
  sessions.delete(id);
  fs.rm(s.dir, { recursive: true, force: true }, () => {});
}

export function filePath(id, name) {
  const s = sessions.get(id);
  if (!s || !/^[\w.-]+$/.test(name)) return null;
  s.lastSeen = Date.now();
  const n = name.match(/^seg(\d+)\.ts$/);
  if (n) s.maxSeg = Math.max(s.maxSeg, Number(n[1]));
  return path.join(s.dir, name);
}

/** Pause ffmpeg when it's far enough ahead of the player; resume when the player catches up. */
function pace(s) {
  if (!CAN_PAUSE || s.exited || s.killed) return;
  let produced = 0;
  try {
    produced = (fs.readFileSync(path.join(s.dir, 'index.m3u8'), 'utf8').match(/#EXTINF/g) || []).length;
  } catch {
    return;
  }
  const ahead = produced - 1 - Math.max(s.maxSeg, 0);
  try {
    if (!s.paused && ahead > PAUSE_AHEAD_SEGMENTS) {
      s.proc.kill('SIGSTOP');
      s.paused = true;
    } else if (s.paused && ahead < RESUME_AHEAD_SEGMENTS) {
      s.proc.kill('SIGCONT');
      s.paused = false;
    }
  } catch {}
}

/** Delete segments far behind the furthest one the player has asked for. */
function prune(s) {
  const upTo = s.maxSeg - KEEP_BEHIND_SEGMENTS;
  for (; s.pruned < upTo; s.pruned++) {
    fs.rm(path.join(s.dir, `seg${String(s.pruned).padStart(5, '0')}.ts`), { force: true }, () => {});
  }
}

/** What a session is playing and how, for activity tracking. */
export function info(id) {
  const s = sessions.get(id);
  return s ? { mediaId: s.mediaId, mode: s.mode } : null;
}
export const count = () => sessions.size;

export function stopAll() {
  for (const id of [...sessions.keys()]) stop(id);
}

setInterval(() => {
  for (const s of sessions.values()) pace(s);
}, 2_000).unref();

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastSeen > IDLE_KILL_MS) stop(s.id);
    else prune(s);
  }
}, 15_000).unref();

/** Debug (memory). */
export const memStats = () => ({ conversions: sessions.size });
