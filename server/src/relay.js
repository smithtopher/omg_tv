// Usenet relay: a plain TCP pass-through to the Usenet provider, so a download app elsewhere
// (e.g. SABnzbd at home) reaches the provider from this server's IP. Some providers (Newshosting)
// allow one IP per account at a time; going through here keeps everything on one IP.
//
// Bytes are normally passed on untouched: the download app does its own SSL and login with the
// provider, so this server never sees the password or the articles. It only ever connects to
// the provider set up on the setup page, so it can't be used to reach anything else.
//
// With a password map (passwordmap.js) the relay has to read the login to swap the password. Then it
// ends the download app's SSL itself, with the certificate in the settings folder (relay-cert.pem and
// relay-key.pem), and makes its own, verified SSL connection to the provider. Only then can the usage
// list (relayusage.js) show file names; nothing else of what's read is kept.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { config, events, getSettings } from './config.js';
import { locate } from './geoip.js';
import * as maintenance from './maintenance.js';
import * as passwords from './passwordmap.js';
import * as usage from './relayusage.js';

export const DEFAULT_PORT = 5563;
export const MAX_CONNECTIONS = 50;
const IDLE_MS = 5 * 60_000; // download apps reconnect by themselves
const SEEN_MS = 10 * 60_000; // a client counts as "recent" this long after its last connection closes

/** Saved relay settings with defaults filled in. */
export function settings() {
  const r = getSettings().relay || {};
  return {
    enabled: !!r.enabled,
    port: Number(r.port) || DEFAULT_PORT,
    connections: Math.max(1, Math.min(MAX_CONNECTIONS, Number(r.connections) || MAX_CONNECTIONS)),
  };
}

let server = null;
let listening = null; // { port } once bound
let error = '';
const conns = new Set(); // { client, upstream, ip }
const clients = new Map(); // ip -> { ip, location, open, total, up, down, since, last }

// The certificate shown to download apps when passwords are swapped. Read again when the files
// change, so a renewed one is used without a restart.
const CERT_FILE = path.join(config.dataDir, 'relay-cert.pem');
const KEY_FILE = path.join(config.dataDir, 'relay-key.pem');
let cert = { stamp: null, context: null, expires: 0, error: '' };

function certificate() {
  let stamp = 'none';
  try { stamp = [CERT_FILE, KEY_FILE].map((f) => fs.statSync(f)).map((s) => `${s.mtimeMs}:${s.size}:${s.ino}`).join(); } catch {}
  if (stamp === cert.stamp) return cert;
  cert = { stamp, context: null, expires: 0, error: '' };
  if (stamp === 'none') {
    cert.error = 'no certificate: put relay-cert.pem and relay-key.pem in the settings folder';
    return cert;
  }
  try {
    const pem = fs.readFileSync(CERT_FILE);
    cert.context = tls.createSecureContext({ cert: pem, key: fs.readFileSync(KEY_FILE) });
    cert.expires = Date.parse(new crypto.X509Certificate(pem).validTo);
  } catch (e) {
    cert.context = null;
    cert.error = `relay-cert.pem and relay-key.pem can't be used (${e.code || e.message})`;
    console.warn(`[relay] ${cert.error}`);
  }
  return cert;
}

/** Whether new connections get their password swapped, and if not, why. */
function swapping() {
  const entries = passwords.size();
  const error = passwords.error();
  if (!entries) return { entries, active: false, error };
  if (!config.nntp.ssl) return { entries, active: true, error: '' };
  const c = certificate();
  const expired = c.context && c.expires < Date.now();
  return { entries, active: !!c.context, error: expired ? 'the certificate has expired' : c.error, expires: c.expires || null };
}

let warned = 0;
function upstreamFailed(e) {
  if (Date.now() - warned < 60_000) return;
  warned = Date.now();
  console.warn(`[relay] provider connection: ${e.message}`);
}

const plainIp = (a) => String(a || '').replace(/^::ffff:/, '');

function client(ip) {
  let c = clients.get(ip);
  if (!c) {
    c = { ip, location: locate(ip), open: 0, total: 0, up: 0, down: 0, since: Date.now(), last: Date.now() };
    clients.set(ip, c);
    console.log(`[relay] connection from ${ip}${c.location ? ` (${c.location})` : ''}`);
  }
  return c;
}

function onConnection(raw) {
  const ip = plainIp(raw.remoteAddress);
  const { connections } = settings();
  if (maintenance.state() || !config.nntp.host || conns.size >= connections) {
    // The download app is talking SSL, so there's no way to send it a readable reason: just close.
    raw.destroy();
    return;
  }
  const c = client(ip);
  c.open++;
  c.total++;
  c.last = Date.now();
  const { host, port, ssl } = config.nntp;
  const swap = swapping().active;
  raw.setNoDelay(true);
  raw.on('error', () => {}); // reported on `sock` too, which closes both sides
  const sock = swap && ssl ? new tls.TLSSocket(raw, { isServer: true, secureContext: certificate().context }) : raw;
  const upstream = swap && ssl ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host }) : net.connect({ host, port });
  if (swap) upstream.on('error', upstreamFailed);
  const entry = { client: sock, upstream, ip };
  conns.add(entry);
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    conns.delete(entry);
    c.open--;
    c.last = Date.now();
    sock.destroy();
    upstream.destroy();
  };
  for (const s of [sock, upstream]) {
    s.setNoDelay(true);
    s.setTimeout(IDLE_MS, close);
    s.on('error', close);
    s.on('close', close);
  }
  sock.on('data', (d) => { c.up += d.length; });
  const meter = usage.meter(ip, swap || !ssl);
  upstream.on('data', (d) => { c.down += d.length; meter.data(d); });
  if (swap) sock.pipe(passwords.swapper(meter.login)).pipe(upstream);
  else sock.pipe(upstream);
  upstream.pipe(sock);
}

/** Close every relayed connection (maintenance mode, or the relay being switched off). */
export function dropAll() {
  for (const e of [...conns]) { e.client.destroy(); e.upstream.destroy(); }
}

function stop() {
  if (!server) return;
  server.close();
  server = null;
  listening = null;
  dropAll();
}

/** Start, stop or move the relay to match the settings. Called at startup and on every save. */
export function sync() {
  const want = settings();
  if (!want.enabled) {
    if (server) console.log('[relay] off');
    stop();
    error = '';
    return;
  }
  if (server?.port === want.port) return;
  stop();
  error = '';
  const srv = net.createServer(onConnection);
  srv.port = want.port;
  srv.maxConnections = MAX_CONNECTIONS * 2; // stragglers beyond the cap are closed in onConnection
  srv.on('error', (e) => {
    error = e.code === 'EADDRINUSE' ? `Port ${want.port} is already in use by another program.`
      : e.code === 'EACCES' ? `Not allowed to use port ${want.port}.` : e.message;
    console.warn(`[relay] ${error}`);
    if (server === srv) { server = null; listening = null; }
  });
  // All addresses, even when the web server only listens on 127.0.0.1 behind a reverse proxy:
  // an HTTPS proxy can't pass this traffic on.
  srv.listen(want.port, () => {
    listening = { port: want.port };
    console.log(`[relay] passing port ${want.port} on to ${config.nntp.host || '(no Usenet provider yet)'}:${config.nntp.port}`);
  });
  server = srv;
}

/** For the setup page's "Now playing" panel. */
export function stats() {
  const s = settings();
  const now = Date.now();
  for (const [ip, c] of clients) if (!c.open && now - c.last > SEEN_MS) clients.delete(ip);
  return {
    enabled: s.enabled,
    listening: !!listening,
    port: s.port,
    error,
    open: conns.size,
    max: s.connections,
    swap: swapping(),
    clients: [...clients.values()].map(({ ip, location, open, total, up, down, since }) => ({ ip, location, open, total, up, down, since })),
  };
}

maintenance.onStart(dropAll);
// New provider: connections already relayed stay with the old one until they close by themselves,
// which is what the download app expects; new ones go to the new provider.
events.on('changed', sync);
sync();
