// Data in and out over this computer's internet connection: a rate for the chart on the setup page,
// and totals per calendar month (UTC, as hosting companies bill).
//
// The kernel already counts every byte per network interface, so this only reads those counters once
// a minute (metrics.js) instead of counting in the server. They cover everything on the computer:
// streams, Usenet, the relay, updates. Linux only; elsewhere sample() returns null.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { JsonStore } from './store.js';

const PROC = '/proc';
const lines = (f) => fs.readFileSync(path.join(PROC, f), 'utf8').split('\n');

/**
 * The interface the default route uses. Only that one: loopback would count a stream again on its
 * way through a reverse proxy or ffmpeg, and VPN or container interfaces their share twice.
 */
function defaultInterface() {
  try {
    for (const l of lines('net/route')) {
      const f = l.split('\t');
      if (f[1] === '00000000' && f[7] === '00000000') return f[0];
    }
  } catch {}
  try {
    for (const l of lines('net/ipv6_route')) {
      const f = l.trim().split(/\s+/);
      if (/^0{32}$/.test(f[0]) && f[1] === '00' && f[9] !== 'lo') return f[9];
    }
  } catch {}
  return null;
}

/** { iface, rx, tx, boot }: bytes since the computer (`boot`) started, or null. */
function counters() {
  if (process.platform !== 'linux') return null;
  try {
    const iface = defaultInterface();
    const l = iface && lines('net/dev').find((x) => x.trim().startsWith(`${iface}:`));
    if (!l) return null;
    const n = l.slice(l.indexOf(':') + 1).trim().split(/\s+/).map(Number);
    if (!Number.isFinite(n[0]) || !Number.isFinite(n[8])) return null;
    return { iface, rx: n[0], tx: n[8], boot: lines('sys/kernel/random/boot_id')[0].trim() };
  } catch {
    return null;
  }
}

const month = (t) => new Date(t).toISOString().slice(0, 7);

// { since, last: counters, months: { '2026-12': [in, out] } }
const store = new JsonStore(path.join(config.dataDir, 'traffic.json'));
let prev = null; // { rx, tx, at } of the sample before, for the rate

/** When the computer started (ms), or null. */
function bootTime() {
  try { return Date.now() - parseFloat(lines('uptime')[0]) * 1000; } catch { return null; }
}

/** What to add to the totals, given the counters saved last time (maybe before a restart). */
function added(c, last) {
  if (!last) return [0, 0];
  if (last.boot !== c.boot) return [c.rx, c.tx]; // rebooted: the counters began again at 0
  if (last.iface !== c.iface) return [0, 0]; // another connection: its older bytes may not be new
  return [c.rx >= last.rx ? c.rx - last.rx : c.rx, c.tx >= last.tx ? c.tx - last.tx : c.tx];
}

/** Take one sample: add to the totals and return the average [in, out] in bits/s since the last, or null. */
export function sample() {
  const c = counters();
  if (!c) { prev = null; return null; }
  const now = Date.now();
  const last = store.get('last');
  const months = store.get('months') || {};
  let [rx, tx] = added(c, last);
  if (!last) {
    // First time: if the computer started this month, everything since then belongs to this month.
    const boot = bootTime();
    const known = boot && month(boot) === month(now);
    if (known) [rx, tx] = [c.rx, c.tx];
    store.set('since', Math.round(known ? boot : now));
  }
  const m = (months[month(now)] ||= [0, 0]);
  m[0] += rx;
  m[1] += tx;
  store.set('months', months);
  store.set('last', c); // one write for all of these (JsonStore waits a moment)

  const p = prev;
  prev = { ...c, at: now };
  if (!p || p.iface !== c.iface || c.rx < p.rx || c.tx < p.tx || now <= p.at) return null;
  const bits = (a, b) => Math.round(((b - a) * 8000) / (now - p.at));
  return [bits(p.rx, c.rx), bits(p.tx, c.tx)];
}

/** Totals in bytes for the setup page ({ since, thisMonth, lastMonth, total }, each [in, out]), or null. */
export function totals() {
  const months = store.get('months');
  if (!months) return null;
  const d = new Date();
  const before = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  const total = [0, 0];
  for (const [i, o] of Object.values(months)) { total[0] += i; total[1] += o; }
  return { since: store.get('since'), thisMonth: months[month(d)] || [0, 0], lastMonth: months[month(before)] || null, total };
}
