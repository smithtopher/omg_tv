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

// Read SABnzbd's own config so the user doesn't have to copy the API key around.
function readSabIni() {
  const file = path.join(os.homedir(), 'Library/Application Support/SABnzbd/sabnzbd.ini');
  if (!fs.existsSync(file)) return {};
  const out = {};
  let section = '';
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const s = line.match(/^\[([^\[\]]+)\]\s*$/);
    if (s) { section = s[1]; continue; }
    if (line.startsWith('[[')) { section = 'sub'; continue; }
    if (section !== 'misc') continue;
    const m = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

const sabIni = readSabIni();
const env = process.env;
const sabHost = sabIni.host && sabIni.host !== '0.0.0.0' && sabIni.host !== '::' ? sabIni.host : '127.0.0.1';
const resolveSabDir = (d) => (d ? (path.isAbsolute(d) ? d : path.join(os.homedir(), d)) : null);

export const config = {
  root: ROOT,
  port: Number(env.PORT || 32400),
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
  mediaDirs: [
    resolveSabDir(sabIni.complete_dir) || path.join(os.homedir(), 'Downloads/complete'),
    ...(env.MEDIA_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean),
  ],
  dataDir: path.join(ROOT, 'data'),
  cacheDir: path.join(ROOT, 'cache'),
};

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.cacheDir, { recursive: true });
