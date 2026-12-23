// A week of this computer's CPU, memory, swap, disk and network use, for the charts on the setup page.
//
// One sample a minute, appended as a JSON array to metrics.jsonl in the data folder (~1 MB for
// 7 days), so the history survives a restart or a crash, which is when it's most wanted. Nothing
// is kept in memory between samples; the file is read only when the setup page asks for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import * as hls from './transcode.js';
import * as nntp from './nntp.js';
import { playingCount } from './activity.js';
import * as notify from './notify.js';
import * as traffic from './traffic.js';

const FILE = path.join(config.dataDir, 'metrics.jsonl');
const EVERY_MS = 60_000;
const KEEP_MS = 7 * 24 * 3600_000;
const POINTS = 720; // most points sent for one chart; longer ranges are bucketed down to this

// Columns of one line, in order. `start` is 1 on the first sample after the server started. New ones
// go at the end: lines written by older versions are shorter. netIn/netOut are bits/s.
export const COLUMNS = ['t', 'cpu', 'serverCpu', 'memUsed', 'serverMem', 'swapUsed', 'diskFree', 'playing', 'conversions', 'usenet', 'start', 'netIn', 'netOut'];

/** Memory and swap in bytes. Linux: from /proc/meminfo (MemAvailable counts reclaimable cache as free). */
function memory() {
  const total = os.totalmem();
  if (process.platform === 'linux') {
    try {
      const m = {};
      for (const l of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
        const [k, v] = l.split(':');
        if (v) m[k] = parseInt(v, 10) * 1024;
      }
      return { total, used: total - (m.MemAvailable ?? os.freemem()), swapTotal: m.SwapTotal || 0, swapUsed: (m.SwapTotal || 0) - (m.SwapFree || 0) };
    } catch {}
  }
  return { total, used: total - os.freemem(), swapTotal: 0, swapUsed: 0 };
}

function cpuTimes() {
  let busy = 0, all = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    const sum = t.user + t.nice + t.sys + t.idle + t.irq;
    all += sum;
    busy += sum - t.idle;
  }
  return { busy, all };
}

let lastCpu = cpuTimes();
let lastProc = process.cpuUsage();
let lastAt = process.hrtime.bigint();
let first = true;

const pct = (x) => Math.max(0, Math.min(100, Math.round(x * 10) / 10));

function sample() {
  const cpu = cpuTimes();
  const proc = process.cpuUsage();
  const now = process.hrtime.bigint();
  const elapsedUs = Number(now - lastAt) / 1000;
  const sys = cpu.all > lastCpu.all ? (100 * (cpu.busy - lastCpu.busy)) / (cpu.all - lastCpu.all) : 0;
  // Share of the whole machine (all cores), so it sits under the system line.
  const server = (100 * (proc.user - lastProc.user + proc.system - lastProc.system)) / (elapsedUs * os.cpus().length);
  lastCpu = cpu; lastProc = proc; lastAt = now;

  const mem = memory();
  const disk = hls.diskSpace();
  const net = traffic.sample();
  const row = [Date.now(), pct(sys), pct(server), mem.used, process.memoryUsage().rss, mem.swapUsed,
    disk ? disk.free : null, playingCount(), hls.count(), nntp.poolStats().open, first ? 1 : 0, net?.[0] ?? null, net?.[1] ?? null];
  first = false;
  notify.check(mem, disk);
  fs.appendFile(FILE, JSON.stringify(row) + '\n', () => {});
}

function read() {
  let text;
  try { text = fs.readFileSync(FILE, 'utf8'); } catch { return []; }
  const rows = [];
  for (const l of text.split('\n')) {
    if (!l) continue;
    try { const r = JSON.parse(l); if (Array.isArray(r)) rows.push(r); } catch {}
  }
  return rows;
}

/** Drop samples older than a week (rewrites the file; at start and every 6 hours). */
function prune() {
  const cut = Date.now() - KEEP_MS;
  const rows = read();
  if (!rows.length || rows[0][0] >= cut) return;
  const tmp = FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, rows.filter((r) => r[0] >= cut).map((r) => JSON.stringify(r) + '\n').join(''));
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error(`[metrics] prune: ${e.message}`);
  }
}

/**
 * Samples for the last `hours`, bucketed to at most POINTS. A bucket keeps the peak of each
 * value (lowest free disk), so a short spike never disappears in a long range.
 */
export function series(hours) {
  const since = Date.now() - hours * 3600_000;
  const rows = read().filter((r) => r[0] >= since);
  const per = Math.max(1, Math.ceil(rows.length / POINTS));
  let out = rows;
  if (per > 1) {
    out = [];
    for (let i = 0; i < rows.length; i += per) {
      const b = rows.slice(i, i + per);
      out.push(COLUMNS.map((c, k) => {
        if (k === 0) return b[0][0];
        const vals = b.map((r) => r[k]).filter((v) => v != null);
        if (!vals.length) return null;
        return c === 'diskFree' ? Math.min(...vals) : Math.max(...vals);
      }));
    }
  }
  const mem = memory();
  const disk = hls.diskSpace();
  return {
    columns: COLUMNS,
    rows: out,
    every: EVERY_MS * per,
    totals: { cpus: os.cpus().length, mem: mem.total, swap: mem.swapTotal, disk: disk?.total ?? null },
    traffic: traffic.totals(),
    now: Date.now(),
  };
}

setTimeout(prune, 30_000).unref();
setInterval(prune, 6 * 3600_000).unref();
setInterval(sample, EVERY_MS).unref();
