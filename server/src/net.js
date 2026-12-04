// Who is on the other end of a request.
//
// On a home network the server is reached directly. On the internet it should sit behind an HTTPS
// reverse proxy (Caddy, nginx) on the same machine, which connects from 127.0.0.1 and says who the
// real client is in X-Forwarded-For. We only believe that header when the connection itself comes
// from loopback or from an address listed in TRUST_PROXY, so a client can't fake its address.
import net from 'node:net';

const env = process.env;
const bare = (ip) => String(ip || '').replace(/^::ffff:/i, '');
const trusted = (env.TRUST_PROXY || '').split(',').map((s) => bare(s.trim())).filter(Boolean);

const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);

/** Loopback, private LAN, link-local or Tailscale (100.64.0.0/10) addresses. */
export function isPrivate(ip) {
  ip = bare(ip);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === '::1' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
}

function viaProxy(req) {
  const peer = bare(req.socket.remoteAddress);
  return isLoopback(peer) || trusted.includes(peer);
}

/** The client's address: the proxy's last X-Forwarded-For entry when proxied, else the peer. */
export function clientIp(req) {
  if (viaProxy(req)) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length) return bare(hops.at(-1));
  }
  return bare(req.socket.remoteAddress);
}

export const isHttps = (req) => !!req.socket.encrypted
  || (viaProxy(req) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');

/** The setup page is for the local network (or Tailscale / an SSH tunnel) unless ADMIN_FROM=any. */
export const adminAllowed = (req) => env.ADMIN_FROM === 'any' || isPrivate(clientIp(req));

/** A short label for a newly paired device, from its User-Agent. */
export function deviceName(req) {
  const ua = String(req.headers['user-agent'] || '');
  const model = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/)?.[1];
  if (/Dalvik|okhttp/i.test(ua)) return model ? `TV (${model.trim()})` : 'TV';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}
