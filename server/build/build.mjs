// Build self-contained server executables.
//
//   node build/build.mjs                         -> this machine's OS/arch
//   node build/build.mjs linux-x64 windows-x64   -> other targets too
//
// 1. esbuild bundles the source and the setup page into one CommonJS file.
// 2. That becomes a Node "single executable application": the official Node binary for the target
//    with our script injected. The script blob is platform-independent (no code cache/snapshot),
//    so one machine can build every target. macOS binaries must then be signed (ad hoc: Apple
//    silicon runs nothing unsigned): with codesign on a Mac, elsewhere with rcodesign
//    (https://github.com/indygreg/apple-platform-rs), found on PATH or via RCODESIGN=<path>.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const cache = path.join(dist, '.node-cache');
fs.mkdirSync(cache, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = (process.env.VERSION || pkg.version).replace(/^v/, '');
const hostOs = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform];
const host = `${hostOs}-${process.arch}`;
const targets = process.argv.slice(2).length ? process.argv.slice(2) : [host];
const nodeVersion = process.version; // ship the same Node we build with

// ---- 1. bundle --------------------------------------------------------------------------
const bundle = path.join(dist, 'wtflicks.cjs');
console.log(`Bundling WTFlicks ${version} (Node ${nodeVersion})…`);
await esbuild.build({
  entryPoints: [path.join(root, 'src/main.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: bundle,
  logLevel: 'warning',
  logOverride: { 'empty-import-meta': 'silent' }, // only on code paths the bundle never takes
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __ADMIN_HTML__: JSON.stringify(fs.readFileSync(path.join(root, 'public/admin.html'), 'utf8')),
    __WATCH_HTML__: JSON.stringify(fs.readFileSync(path.join(root, 'public/watch.html'), 'utf8')),
    __REGISTER_HTML__: JSON.stringify(fs.readFileSync(path.join(root, 'public/register.html'), 'utf8')),
    __HLS_JS__: JSON.stringify(fs.readFileSync(path.join(root, 'node_modules/hls.js/dist/hls.min.js'), 'utf8')),
  },
});

const blob = path.join(dist, 'sea-prep.blob');
const seaConfig = path.join(dist, 'sea-config.json');
fs.writeFileSync(seaConfig, JSON.stringify({ main: bundle, output: blob, disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false }));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

// ---- 2. a Node binary per target ----------------------------------------------------------
function nodeBinary(target) {
  if (target === host) return process.execPath;
  const [os, arch] = target.split('-');
  const plat = { macos: 'darwin', linux: 'linux', windows: 'win' }[os];
  const name = `node-${nodeVersion}-${plat}-${arch}`;
  const out = path.join(cache, name, os === 'windows' ? 'node.exe' : 'bin/node');
  if (fs.existsSync(out)) return out;
  const ext = os === 'windows' ? 'zip' : os === 'linux' ? 'tar.xz' : 'tar.gz';
  const archive = path.join(cache, `${name}.${ext}`);
  console.log(`Downloading ${name}.${ext}…`);
  execFileSync('curl', ['-fsSL', '-o', archive, `https://nodejs.org/dist/${nodeVersion}/${name}.${ext}`], { stdio: 'inherit' });
  if (ext === 'zip') execFileSync('unzip', ['-q', '-o', archive, `${name}/node.exe`, '-d', cache]);
  else execFileSync('tar', ['-xf', archive, '-C', cache, `${name}/bin/node`]);
  fs.rmSync(archive);
  return out;
}

const rcodesign = process.env.RCODESIGN || (process.platform === 'darwin' ? null : 'rcodesign');

const postject = path.join(root, 'node_modules/postject/dist/cli.js');
for (const target of targets) {
  const [os] = target.split('-');
  const exe = path.join(dist, `wtflicks-${target}${os === 'windows' ? '.exe' : ''}`);
  fs.copyFileSync(nodeBinary(target), exe);
  fs.chmodSync(exe, 0o755);
  // rcodesign can't remove Node's own signature, but replaces it when signing.
  if (os === 'macos' && !rcodesign) execFileSync('codesign', ['--remove-signature', exe]);
  execFileSync(process.execPath, [postject, exe, 'NODE_SEA_BLOB', blob,
    '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(os === 'macos' ? ['--macho-segment-name', 'NODE_SEA'] : [])], { stdio: 'ignore' });
  if (os === 'macos') {
    if (rcodesign) execFileSync(rcodesign, ['sign', exe], { stdio: ['ignore', 'ignore', 'inherit'] });
    else execFileSync('codesign', ['--sign', '-', exe]);
  }
  console.log(`Built ${path.relative(root, exe)} (${(fs.statSync(exe).size / 1e6).toFixed(0)} MB)`);
}
for (const f of [blob, seaConfig]) fs.rmSync(f);
