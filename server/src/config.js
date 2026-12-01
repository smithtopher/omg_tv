import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

// Read SABnzbd's own config so the user doesn't have to copy keys and Usenet logins around.
function readSabIni() {
  const file = path.join(os.homedir(), 'Library/Application Support/SABnzbd/sabnzbd.ini');
  const out = { misc: {}, servers: [] };
  if (!fs.existsSync(file)) return out;
  let section = '';
  let server = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const sub = line.match(/^\[\[([^\]]+)\]\]\s*$/);
    if (sub) {
      server = section === 'servers' ? { name: sub[1] } : null;
      if (server) out.servers.push(server);
      continue;
    }
    const s = line.match(/^\[([^\[\]]+)\]\s*$/);
    if (s) { section = s[1]; server = null; continue; }
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (!m) continue;
    const v = m[2].trim().replace(/^"(.*)"$/, '$1');
    if (section === 'misc') out.misc[m[1]] = v;
    else if (server) server[m[1]] = v;
  }
  return out;
}

const ini = readSabIni();
const sabIni = ini.misc;
// First enabled Usenet server SABnzbd uses (highest priority = lowest number).
const usenet = ini.servers.filter((x) => x.enable !== '0' && x.host).sort((a, b) => Number(a.priority || 0) - Number(b.priority || 0))[0] || {};
const env = process.env;
const sabHost = sabIni.host && sabIni.host !== '0.0.0.0' && sabIni.host !== '::' ? sabIni.host : '127.0.0.1';
const resolveSabDir = (d) => (d ? (path.isAbsolute(d) ? d : path.join(os.homedir(), d)) : null);

export const config = {
  root: ROOT,
  port: Number(env.PORT || 32500),
  accessToken: env.ACCESS_TOKEN || '',
  tmdbKey: env.TMDB_API_KEY || '',
  omg: {
    apiUrl: env.OMG_API_URL || 'https://api.omgwtfnzbs.org/api',
    apiKey: env.OMG_API_KEY || '',
    user: env.OMG_USER || '',
  },
  sab: {
    url: env.SAB_URL || `http://${sabHost}:${sabIni.port || 8080}`,
    apiKey: env.SAB_API_KEY || sabIni.api_key || '',
  },
  // Usenet provider for streaming (NNTP_* in .env override what's in sabnzbd.ini)
  nntp: {
    host: env.NNTP_HOST || usenet.host || '',
    port: Number(env.NNTP_PORT || usenet.port || 563),
    ssl: (env.NNTP_SSL || usenet.ssl || '1') !== '0',
    username: env.NNTP_USER || usenet.username || '',
    password: env.NNTP_PASS || usenet.password || '',
    // Leave SABnzbd some headroom on the provider's connection limit
    connections: Number(env.NNTP_CONNECTIONS || Math.max(4, Math.floor(Number(usenet.connections || 20) / 2))),
  },
  mediaDirs: [
    resolveSabDir(sabIni.complete_dir) || path.join(os.homedir(), 'Downloads/complete'),
    ...(env.MEDIA_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean),
  ],
  dataDir: path.join(ROOT, 'data'),
  cacheDir: path.join(ROOT, 'cache'),
};

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.cacheDir, { recursive: true });
