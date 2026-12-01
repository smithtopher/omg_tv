// Keep the last few hundred log lines in memory (shown on the setup page) and in a log file,
// with anything that looks like a credential masked.
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { config, getSettings } from './config.js';

const MAX_LINES = 400;
const MAX_FILE = 5 * 1024 * 1024;
export const LOG_FILE = path.join(config.dataDir, 'server.log');
const lines = [];

function secrets() {
  const s = getSettings();
  return [s.tmdbKey, s.accessToken, s.usenet?.password, s.usenet?.username, s.sab?.apiKey, ...(s.indexers || []).map((i) => i.apiKey)]
    .filter((x) => x && String(x).length >= 6);
}

export function redact(text) {
  let out = String(text).replace(/(apikey|api_key|token|password)=([^&\s"']+)/gi, '$1=***');
  for (const sec of secrets()) out = out.split(sec).join('***');
  return out;
}

function write(level, args) {
  const msg = redact(util.format(...args));
  const line = `${new Date().toISOString()} ${level.padEnd(5)} ${msg}`;
  lines.push(line);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_FILE) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
  return msg;
}

const orig = { log: console.log, warn: console.warn, error: console.error };
console.log = (...a) => orig.log(write('info', a));
console.warn = (...a) => orig.warn(write('warn', a));
console.error = (...a) => orig.error(write('error', a));

export const recent = () => lines.slice();
