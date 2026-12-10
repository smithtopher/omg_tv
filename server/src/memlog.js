// Debug (memory leak hunt): log what the process holds every MEMLOG_MS (default 10 min), so a
// day's log shows whether JS objects, buffers, or neither (allocator) grow.
import fs from 'node:fs';
import v8 from 'node:v8';
import * as streams from './streams.js';
import * as nntp from './nntp.js';
import * as ns from './nzbstream.js';
import * as hls from './transcode.js';
import * as activity from './activity.js';
import * as nzb from './newznab.js';

const MS = Number(process.env.MEMLOG_MS) || 10 * 60_000;
const mb = (x) => Math.round(x / 1e6);

function procStatus() {
  try {
    const s = fs.readFileSync('/proc/self/status', 'utf8');
    const kb = (k) => Number(s.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] || 0) * 1024;
    return ` swap=${mb(kb('VmSwap'))} anon=${mb(kb('RssAnon'))}`;
  } catch { return ''; }
}

export function line() {
  const m = process.memoryUsage();
  const h = v8.getHeapStatistics();
  const parts = Object.entries({ ...streams.memStats(), ...ns.memStats(), ...nntp.memStats(), ...hls.memStats(), ...activity.memStats(), ...nzb.memStats() })
    .map(([k, v]) => `${k}=${v}`).join(' ');
  return `[mem] rss=${mb(m.rss)}${procStatus()} heap=${mb(m.heapUsed)}/${mb(h.total_heap_size)} ext=${mb(m.external)} ab=${mb(m.arrayBuffers)} | ${parts}`;
}

setInterval(() => console.log(line()), MS).unref();
