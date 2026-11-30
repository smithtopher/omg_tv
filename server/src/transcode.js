import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from './config.js';

const HLS_ROOT = path.join(config.cacheDir, 'hls');
fs.rmSync(HLS_ROOT, { recursive: true, force: true });
fs.mkdirSync(HLS_ROOT, { recursive: true });

const sessions = new Map(); // sid -> session
const SEGMENT_SECONDS = 4;
const IDLE_KILL_MS = 90_000;

function buildArgs({ file, start, decision, caps, dir }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (start > 0) args.push('-ss', String(start));
  args.push('-i', file, '-map', '0:v:0');
  if (decision.audioStream) args.push('-map', `0:${decision.audioStream.index}`);
  args.push('-sn', '-dn');

  if (decision.copyVideo) {
    args.push('-c:v', 'copy');
  } else {
    // Apple Silicon / Intel hardware encoder: fast and keeps the fans quiet.
    const height = Math.min(caps.maxHeight || 1080, 1080);
    args.push(
      '-c:v', 'h264_videotoolbox',
      '-b:v', '10M', '-maxrate', '12M', '-bufsize', '20M',
      '-profile:v', 'high',
      '-vf', `scale=-2:'min(${height},ih)',format=yuv420p`,
      '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
    );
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
  return args;
}

function waitForSegments(session, n = 2, timeoutMs = 45_000) {
  const playlist = path.join(session.dir, 'index.m3u8');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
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

export async function start({ mediaId, file, start = 0, decision, caps, clientId = 'default' }) {
  // One stream per TV: stop whatever this client was watching before.
  for (const s of sessions.values()) if (s.clientId === clientId) stop(s.id);

  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(HLS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  const args = buildArgs({ file, start, decision, caps, dir });
  console.log(`[hls ${id}] ffmpeg ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const session = { id, mediaId, clientId, dir, proc, start, stderr: '', exited: false, error: null, lastSeen: Date.now() };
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
  return { sessionId: id, playlist: `/hls/${id}/index.m3u8`, start };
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
  return path.join(s.dir, name);
}

export function stopAll() {
  for (const id of [...sessions.keys()]) stop(id);
}

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) if (now - s.lastSeen > IDLE_KILL_MS) stop(s.id);
}, 15_000).unref();
