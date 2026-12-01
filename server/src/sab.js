import { config } from './config.js';
import { parseRelease, displayName } from './release.js';

export const enabled = () => !!(config.sab.url && config.sab.apiKey);

async function api(params, sab = config.sab) {
  if (!sab.url || !sab.apiKey) throw Object.assign(new Error('SABnzbd is not set up (optional: add it on the setup page to download releases).'), { status: 503 });
  const url = new URL('/api', sab.url);
  url.searchParams.set('apikey', sab.apiKey);
  url.searchParams.set('output', 'json');
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw Object.assign(new Error(`Can't reach SABnzbd at ${sab.url} (is it running?)`), { status: 502 });
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw Object.assign(new Error(`SABnzbd HTTP ${res.status}`), { status: 502 });
  if (json.status === false) throw Object.assign(new Error(`SABnzbd: ${json.error}`), { status: 502 });
  return json;
}

const SAB_CAT = { movies: 'movies', tv: 'tv' };

function guessCat(newznabCat) {
  const c = String(newznabCat || '');
  if (c.startsWith('2')) return 'movies';
  if (c.startsWith('5')) return 'tv';
  return undefined;
}

export async function addUrl({ url, name, category }) {
  const cat = SAB_CAT[category] || guessCat(category);
  const r = await api({ mode: 'addurl', name: url, nzbname: name, cat });
  return { ok: true, nzoIds: r.nzo_ids || [] };
}

export async function queue() {
  const { queue: q } = await api({ mode: 'queue', limit: 100 });
  return {
    paused: q.paused,
    speed: q.speed,
    kbPerSec: Number(q.kbpersec || 0),
    timeLeft: q.timeleft,
    items: (q.slots || []).map((s) => ({
      id: s.nzo_id,
      title: s.filename,
      name: displayName(parseRelease(s.filename)),
      status: s.status,
      percent: Number(s.percentage || 0),
      sizeMb: Number(s.mb || 0),
      leftMb: Number(s.mbleft || 0),
      timeLeft: s.timeleft,
      category: s.cat,
    })),
  };
}

export async function history(limit = 50) {
  const { history: h } = await api({ mode: 'history', limit });
  return (h.slots || []).map((s) => ({
    id: s.nzo_id,
    title: s.name,
    name: displayName(parseRelease(s.name)),
    status: s.status, // Completed / Failed / Extracting / Verifying ...
    failMessage: s.fail_message || null,
    storage: s.storage || null,
    bytes: Number(s.bytes || 0),
    completed: s.completed ? new Date(s.completed * 1000).toISOString() : null,
    category: s.category,
  }));
}

export async function remove(id, { deleteFiles = false } = {}) {
  await api({ mode: 'queue', name: 'delete', value: id, del_files: deleteFiles ? 1 : 0 });
  await api({ mode: 'history', name: 'delete', value: id, del_files: deleteFiles ? 1 : 0 });
  return { ok: true };
}

export async function pauseResume(paused) {
  await api({ mode: paused ? 'pause' : 'resume' });
  return { ok: true };
}

export async function test(sab) {
  const r = await api({ mode: 'version' }, sab);
  await api({ mode: 'queue', limit: 1 }, sab); // version doesn't need the key; this does
  return { ok: true, version: r.version };
}
