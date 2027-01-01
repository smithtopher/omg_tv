// Find and rank indexer releases for a TMDB title, for "press play and it just works".
import * as nzb from './newznab.js';
import * as tmdb from './tmdb.js';

const norm = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();

function titleMatches(rel, title) {
  const a = norm(rel.parsed.title);
  const b = norm(title);
  return a === b || a.startsWith(b + ' ') || a.replace(/^the /, '') === b.replace(/^the /, '');
}

const HEIGHT = { '2160p': 2160, '4k': 2160, uhd: 2160, '1080p': 1080, '720p': 720, '576p': 576, '480p': 480 };

/**
 * Higher is better. We want something that streams smoothly to a Fire Stick and plays without a
 * transcode where possible: 1080p, h264/hevc, a sensible size, and a popular (well-seeded) post.
 */
function score(rel, caps, { expectBytes }) {
  let s = 0;
  const t = rel.title.toLowerCase();
  const h = HEIGHT[rel.parsed.quality] || (/(dvdrip|sdtv|xvid)/.test(t) ? 480 : 720);
  const maxH = caps?.maxHeight || 1080;
  if (h > maxH) s -= 40;
  else s += { 2160: 20, 1080: 30, 720: 18, 576: 6, 480: 4 }[h] || 0;
  if (/\bremux\b/.test(t)) s -= 15; // huge bitrate, lossless audio
  if (/\b(cam|ts|telesync|hdcam|tc|telecine|screener|scr)\b/.test(t)) s -= 60;
  if (/\b(hevc|x265|h\.?265)\b/.test(t)) s += caps?.video?.includes('hevc') ? 4 : -10;
  const tenBit = /\b10.?bit\b/.test(t);
  if (/\b(x264|h\.?264|avc)\b/.test(t)) s += tenBit ? -30 : 3; // 10-bit H.264 has no hardware decoder anywhere
  if (/\b(av1)\b/.test(t)) s += caps?.video?.includes('av1') ? 2 : -20;
  if (/\b(hdr|dv|dovi|dolby.?vision)\b/.test(t) && maxH < 2160) s -= 8;
  if (/\b(web-?dl|webrip|web|bluray|blu-ray)\b/.test(t)) s += 4;
  if (/\b(dts-?hd|truehd|atmos)\b/.test(t)) s -= 3; // needs audio transcode on most sticks
  s += Math.min(12, Math.log2(1 + (rel.grabs || 0)) * 1.5);
  if (expectBytes) {
    const r = rel.size / expectBytes;
    if (r > 4) s -= 12;
    else if (r < 0.15) s -= 15;
  }
  return Math.round(s * 10) / 10;
}

const publicShape = ({ link: _l, ...r }) => r;

export async function forMovie(d, caps) {
  const rels = await nzb.movieSearch({ imdbid: d.imdbId, q: `${d.title} ${d.year || ''}`.trim() });
  return rels
    .filter((r) => r.parsed.season == null)
    .filter((r) => (d.imdbId && r.imdb) || (titleMatches(r, d.title) && (!d.year || !r.parsed.year || Math.abs(r.parsed.year - d.year) <= 1)))
    .map((r) => ({ ...publicShape(r), score: score(r, caps, { expectBytes: (d.runtime || 110) * 60e6 }) }))
    .sort((a, b) => b.score - a.score);
}

// Specials (season 0) are numbered differently everywhere, and often posted as S02E00 or without a
// number ("Father.Ted.S02.A.Christmassy.Ted"), so they're also looked for by name.
const words = (s) => norm(String(s || '').replace(/['’`]/g, ''));
const PLAIN = /\b(a|an|and|the|of|new|years?|eve|day|christmas|xmas|halloween|easter|holiday|special|specials|episode|part|pilot|\d+)\b/g;

/** Is this release the special called `e.name`? */
export function isSpecial(rel, show, e) {
  const { season, episode } = rel.parsed;
  if (season > 0 && episode > 0) return false; // a normal episode
  const t = words(rel.title), s = words(show);
  if (!t.startsWith(`${s} `) && !t.startsWith(`${s.replace(/^the /, '')} `)) return false;
  let name = words(e.name);
  if (name.startsWith(`${s} `)) name = name.slice(s.length + 1);
  if (!name || !` ${t.slice(s.length - (t.startsWith(`${s} `) ? 0 : 4))} `.includes(` ${name} `)) return false;
  // "Christmas Special" says nothing by itself: then the year has to be right too.
  return name.replace(PLAIN, '').replace(/ /g, '').length >= 4 || (!!e.airDate && t.includes(` ${e.airDate.slice(0, 4)} `));
}

async function specialsByName(d, episode, caps) {
  const e = (await tmdb.season(d.tmdbId, 0)).find((x) => x.episode === episode);
  if (!e?.name) return [];
  const show = words(d.title), name = words(e.name);
  const found = await nzb.tvNamed(name.startsWith(`${show} `) ? name : `${show} ${name}`);
  return found.filter((r) => isSpecial(r, d.title, e))
    .map((r) => ({ ...publicShape(r), pack: false, score: score(r, caps, { expectBytes: (e.runtime || d.runtime || 45) * 60e6 }) + 25 })); // surer than the number
}

export async function forEpisode(d, season, episode, caps) {
  const [eps, packs, named] = await Promise.all([
    nzb.tvSearch({ tvdbid: d.tvdbId, q: d.title, season, ep: episode }),
    nzb.tvSearch({ tvdbid: d.tvdbId, q: d.title, season }).catch(() => []),
    season === 0 ? specialsByName(d, episode, caps).catch(() => []) : [],
  ]);
  const okTitle = (r) => d.tvdbId || titleMatches(r, d.title);
  const byName = new Set(named.map((r) => r.id));
  const single = eps
    .filter((r) => !byName.has(r.id) && r.parsed.season === season && r.parsed.episode === episode && okTitle(r))
    .map((r) => ({ ...publicShape(r), pack: false, score: score(r, caps, { expectBytes: (d.runtime || 45) * 60e6 }) }));
  const seen = new Set([...byName, ...single.map((r) => r.id)]);
  const packed = packs
    .filter((r) => !seen.has(r.id) && r.parsed.season === season && r.parsed.episode == null && okTitle(r))
    .map((r) => ({ ...publicShape(r), pack: true, score: score(r, caps, { expectBytes: 15e9 }) - 10 }));
  return [...named, ...single, ...packed].sort((a, b) => b.score - a.score);
}
