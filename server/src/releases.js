// Find and rank indexer releases for a TMDB title, for "press play and it just works".
import * as nzb from './newznab.js';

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

export async function forEpisode(d, season, episode, caps) {
  const [eps, packs] = await Promise.all([
    nzb.tvSearch({ tvdbid: d.tvdbId, q: d.title, season, ep: episode }),
    nzb.tvSearch({ tvdbid: d.tvdbId, q: d.title, season }).catch(() => []),
  ]);
  const okTitle = (r) => d.tvdbId || titleMatches(r, d.title);
  const single = eps
    .filter((r) => r.parsed.season === season && r.parsed.episode === episode && okTitle(r))
    .map((r) => ({ ...publicShape(r), pack: false, score: score(r, caps, { expectBytes: (d.runtime || 45) * 60e6 }) }));
  const seen = new Set(single.map((r) => r.id));
  const packed = packs
    .filter((r) => !seen.has(r.id) && r.parsed.season === season && r.parsed.episode == null && okTitle(r))
    .map((r) => ({ ...publicShape(r), pack: true, score: score(r, caps, { expectBytes: 15e9 }) - 10 }));
  return [...single, ...packed].sort((a, b) => b.score - a.score);
}
