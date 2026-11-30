// Turn scene release names into something nicer to show on a TV.
// "The.Show.S02E05.1080p.WEB.h264-GRP" -> { title: "The Show", season: 2, episode: 5, quality: "1080p" }

const QUALITY = /\b(2160p|1080p|720p|576p|480p|4k|uhd)\b/i;
const SOURCE = /\b(blu-?ray|bdrip|brrip|web-?dl|webrip|web|hdtv|dvdrip|remux)\b/i;
const CODEC = /\b(x264|x265|h\.?264|h\.?265|hevc|av1|xvid)\b/i;

export function parseRelease(name) {
  const base = name.replace(/\.(mkv|mp4|avi|m4v|ts|mov|wmv|webm)$/i, '');
  const clean = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  const out = { raw: name, title: clean, year: null, season: null, episode: null };

  const ep = clean.match(/^(.*?)\s*\bS(\d{1,4})\s?E(\d{1,3})\b/i) || clean.match(/^(.*?)\s*\b(\d{1,2})x(\d{2})\b/);
  const seasonOnly = clean.match(/^(.*?)\s*\bS(\d{1,2})\b(?!\s?E)/i);
  const year = clean.match(/^(.*?)\s*[(\[]?\b((?:19|20)\d{2})\b[)\]]?/);

  if (ep) {
    out.title = ep[1];
    out.season = Number(ep[2]);
    out.episode = Number(ep[3]);
  } else if (seasonOnly) {
    out.title = seasonOnly[1];
    out.season = Number(seasonOnly[2]);
  } else if (year && year[1].length > 0) {
    out.title = year[1];
    out.year = Number(year[2]);
  }
  if (!ep && year) out.year = Number(year[2]);

  out.title = out.title.replace(/[-\s]+$/, '').trim() || clean;
  // "Show 2026 S01E08" / "Show (2019) S01E01": the year belongs to the show, not the title
  const ty = out.season != null && out.title.match(/^(.+?)\s*[(\[]?((?:19|20)\d{2})[)\]]?$/);
  if (ty) { out.title = ty[1]; out.year = Number(ty[2]); }
  out.quality = (clean.match(QUALITY) || [])[1]?.toLowerCase() || null;
  out.source = (clean.match(SOURCE) || [])[1] || null;
  out.codec = (clean.match(CODEC) || [])[1] || null;
  return out;
}

export function displayName(p) {
  let s = p.title;
  if (p.season != null && p.episode != null) s += ` · S${String(p.season).padStart(2, '0')}E${String(p.episode).padStart(2, '0')}`;
  else if (p.season != null) s += ` · Season ${p.season}`;
  else if (p.year) s += ` (${p.year})`;
  return s;
}
