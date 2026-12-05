// Maintenance mode: the admin takes the server offline, e.g. to have all their Usenet connections
// for something else. Every Usenet connection is dropped at once (even mid-download), conversions
// and video responses are stopped, and players get 503 { maintenance: true } until it's switched
// off, when they pick up where they were. It's saved in the settings, so it survives a restart.
import { getSettings, saveSettings } from './config.js';
import * as nntp from './nntp.js';
import * as hls from './transcode.js';

const cutters = new Set();
/** Register something to run when maintenance starts (e.g. closing open video responses). */
export const onStart = (fn) => cutters.add(fn);

/** { on, message, since } while in maintenance, else null. */
export function state() {
  const m = getSettings().maintenance;
  return m?.on ? m : null;
}

export function set(on, message = '') {
  if (on) {
    const was = state();
    saveSettings({ maintenance: { on: true, message: String(message).trim().slice(0, 300), since: was?.since || Date.now() } });
    nntp.block();
    hls.stopAll();
    for (const fn of cutters) {
      try { fn(); } catch (e) { console.warn(`[maintenance] ${e.message}`); }
    }
    if (!was) console.log('[maintenance] on: Usenet connections closed, streams stopped');
  } else {
    if (!state()) return;
    saveSettings({ maintenance: { on: false } });
    nntp.unblock();
    console.log('[maintenance] off');
  }
}

/** The 503 body players get while in maintenance. */
export function body() {
  const m = state();
  return { error: 'The server is down for maintenance', maintenance: true, message: m?.message || '', since: m?.since || null };
}

/** What players may still do in maintenance: check status, save their position, drop a conversion. */
export function allowed(method, path) {
  return (method === 'GET' && path === '/api/status')
    || (method === 'POST' && /^\/api\/media\/\w+\/progress$/.test(path))
    || (method === 'DELETE' && /^\/api\/hls\/\w+$/.test(path));
}

if (state()) nntp.block(); // still in maintenance after a restart
