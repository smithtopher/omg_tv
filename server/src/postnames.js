// File names found inside posted files, for the relay's usage list: a post under a random name often
// still holds the real one. par2 files list the names (and a checksum of the start) of the files they
// protect; RAR volumes start with the name of the file packed in them, also when its data is
// encrypted. Pure parsing of untrusted bytes: anything unexpected just gives fewer names.

const PAR2 = Buffer.from('PAR2\0PKT');
const FILE_DESC = Buffer.from('PAR 2.0\0FileDesc');
const MAX_FOUND = 1000;

export const isPar2 = (b) => b.length >= 8 && b.subarray(0, 8).equals(PAR2);

/** The files a par2 file protects, as far as `b` goes: [{ name, md5 }], md5 (hex) of their first 16 KB. */
export function par2Files(b) {
  const out = [];
  for (let o = 0; out.length < MAX_FOUND && (o = b.indexOf(PAR2, o)) >= 0 && o + 120 <= b.length;) {
    const len = Number(b.readBigUInt64LE(o + 8));
    if (len < 64 || len % 4) { o += 8; continue; }
    if (o + len > b.length) break;
    if (len > 120 && b.subarray(o + 48, o + 64).equals(FILE_DESC)) {
      out.push({ md5: b.toString('hex', o + 96, o + 112), name: b.toString('utf8', o + 120, o + len).replace(/\0+$/, '') });
    }
    o += len;
  }
  return out;
}

/** The first file name in a RAR volume (paths with /), or '' (not a RAR, or its headers are encrypted). */
export function rarName(b) {
  try {
    if (b.length < 32 || b.toString('latin1', 0, 6) !== 'Rar!\x1a\x07') return '';
    return (b[6] === 0 ? rar4Name(b) : b[6] === 1 && b[7] === 0 ? rar5Name(b) : '').replaceAll('\\', '/');
  } catch {
    return ''; // ran off the end
  }
}

function rar4Name(b) {
  for (let o = 7; o + 32 <= b.length;) {
    const type = b[o + 2];
    const flags = b.readUInt16LE(o + 3);
    const size = b.readUInt16LE(o + 5);
    if (size < 7 || (type === 0x73 && flags & 0x80)) return '';
    if (type === 0x74) {
      const at = o + 32 + (flags & 0x100 ? 8 : 0);
      const end = at + b.readUInt16LE(o + 26);
      return end > b.length ? '' : b.toString('utf8', at, end).split('\0')[0]; // after a \0: packed Unicode
    }
    o += size + (flags & 0x8000 ? b.readUInt32LE(o + 7) : 0);
  }
  return '';
}

function rar5Name(b) {
  let p = 8;
  const vint = () => {
    for (let v = 0, m = 1; ; m *= 128) {
      if (p >= b.length || m > 2 ** 49) throw new Error('bad number');
      const c = b[p++];
      v += (c & 0x7f) * m;
      if (c < 0x80) return v;
    }
  };
  for (;;) {
    p += 4; // checksum
    const size = vint();
    const end = p + size;
    const type = vint();
    const flags = vint();
    if (flags & 1) vint(); // extra area
    const data = flags & 2 ? vint() : 0;
    if (type === 2) {
      const f = vint();
      vint(); // size
      vint(); // attributes
      p += (f & 2 ? 4 : 0) + (f & 4 ? 4 : 0); // time, checksum
      vint(); // compression
      vint(); // system
      const len = vint();
      return p + len > b.length ? '' : b.toString('utf8', p, p + len);
    }
    if (type === 4 || type === 5 || !size) return ''; // encrypted headers, or the end
    p = end + data;
  }
}
