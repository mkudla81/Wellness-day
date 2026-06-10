// SSRF-hardened outbound HTTP. Provider URLs and booking paths are
// user-supplied, so before every request (and every redirect hop) we resolve
// the target host and refuse private, loopback, link-local, and otherwise
// non-public addresses — blocking access to internal services and cloud
// metadata endpoints (e.g. 169.254.169.254). Disable only for trusted
// intranets or tests via ALLOW_PRIVATE_HOSTS.
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from './config.js';

const USER_AGENT =
  'Mozilla/5.0 (compatible; WellnessDayBot/1.0; personal booking assistant)';

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0;
}

const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32]
].map(([base, bits]) => ({ base: ipv4ToInt(base), mask: bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0 }));

function isPrivateV4(ip) {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(({ base, mask }) => (n & mask) === (base & mask));
}

function isPrivateV6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  // IPv4-mapped (::ffff:1.2.3.4) — evaluate the embedded v4 address.
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateV4(mapped[1]);
  const head = parseInt(lower.split(':')[0] || '0', 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  return false;
}

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) return isPrivateV4(ip);
  if (net.isIPv6(ip)) return isPrivateV6(ip);
  return true; // unknown format → treat as unsafe
}

// Validate protocol and resolve the host, throwing if it maps to a blocked
// address. Returns the resolved IP (useful to pin the connection).
export async function assertPublicUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Blocked non-http(s) URL: ${u.protocol}`);
  }
  if (config.allowPrivateHosts) return null;

  const host = u.hostname;
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error(`Blocked request to private address ${host}`);
    return host;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve host ${host}`);
  }
  if (!records.length) throw new Error(`Host ${host} did not resolve`);
  for (const { address } of records) {
    if (isPrivateAddress(address)) {
      throw new Error(`Blocked request to ${host} (resolves to private address ${address})`);
    }
  }
  return records[0].address;
}

// Fetch with SSRF checks on every hop, an outbound timeout, and a response
// size cap. Redirects are followed manually so each Location is re-validated.
export async function safeFetch(url, opts = {}) {
  const {
    maxRedirects = 5,
    timeoutMs = config.outboundTimeoutMs,
    maxBytes = config.maxResponseBytes,
    headers = {},
    ...rest
  } = opts;

  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, {
      ...rest,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': USER_AGENT, ...headers }
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) return capBody(res, maxBytes);
      current = new URL(loc, current).href;
      continue;
    }
    return capBody(res, maxBytes);
  }
  throw new Error(`Too many redirects for ${url}`);
}

// Guard against decompression bombs / huge pages by capping how much we read.
function capBody(res, maxBytes) {
  const len = Number(res.headers.get('content-length') || 0);
  if (len && len > maxBytes) {
    throw new Error(`Response too large (${len} bytes > ${maxBytes})`);
  }
  const originalText = res.text.bind(res);
  res.text = async () => {
    const body = await originalText();
    return body.length > maxBytes ? body.slice(0, maxBytes) : body;
  };
  return res;
}
