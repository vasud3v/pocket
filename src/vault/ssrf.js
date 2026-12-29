'use strict';

// SSRF guard for vault source fetches (Task 1.1).
//
// Pure module: no network calls and no timers. The caller may inject `resolve`
// so tests run offline and the fetcher can pin the validated address later.
// Every reject is a VaultGuardError with code 'blocked_target' except a bad
// input URL ('invalid_url') and a DNS lookup failure ('source_unavailable').

const dns = require('dns');
const net = require('net');

const DEFAULT_PORTS = [80, 443];

class VaultGuardError extends Error {
  constructor(code, reason, message) {
    super(message || 'Target is not allowed.');
    this.name = 'VaultGuardError';
    this.code = code;
    this.reason = reason;
  }
}

function blocked(reason, message) {
  return new VaultGuardError('blocked_target', reason, message || 'That URL points somewhere this service cannot fetch from.');
}

function invalid(reason, message) {
  return new VaultGuardError('invalid_url', reason, message || 'Enter a valid http(s) URL.');
}

function isPrivateIPv4(value) {
  const parts = value.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = nums;
  if (a === 0 || a === 10 || a === 127) return true;                     // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true;                    // CGNAT
  if (a === 169 && b === 254) return true;                              // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;                     // private
  if (a === 192 && b === 0 && c === 0) return true;                     // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true;                     // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true;                   // 6to4 relay anycast
  if (a === 192 && b === 168) return true;                              // private
  if (a === 198 && (b === 18 || b === 19)) return true;                 // benchmarking
  if (a === 198 && b === 51 && c === 100) return true;                  // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;                   // TEST-NET-3
  if (a >= 224) return true;                                            // multicast, reserved, broadcast
  return false;
}

function expandIPv6(address) {
  let value = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  if (value.includes('%')) return null;                                 // zone id is never allowed
  if (!value.includes(':')) return null;
  // Embedded IPv4 tail, e.g. ::ffff:127.0.0.1
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return null;
    const nums = tail.split('.').map(Number);
    if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    value = value.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - (head.length + rest.length);
    if (fill < 0) return null;
    groups = [...head, ...new Array(fill).fill('0'), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (nums.some(n => Number.isNaN(n))) return null;
  return nums;
}

function isPrivateIPv6(address) {
  const g = expandIPv6(address);
  if (!g) return true;                                                  // not a valid IPv6: fail closed
  const first = g[0];
  if (g.every(n => n === 0)) return true;                               // ::
  if (g.slice(0, 7).every(n => n === 0) && g[7] === 1) return true;     // ::1
  if ((first & 0xfe00) === 0xfc00) return true;                         // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true;                         // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return true;                         // ff00::/8 multicast
  if (first === 0x2001 && g[1] === 0x0db8) return true;                 // 2001:db8::/32 documentation
  if (first === 0x0100 && g.slice(1, 4).every(n => n === 0)) return true; // 100::/64 discard
  if (first === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every(n => n === 0)) return true; // NAT64
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  const zeroPrefix = g.slice(0, 5).every(n => n === 0);
  if (zeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIPv4(v4);
  }
  return false;
}

function isPrivateAddress(ip) {
  const value = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (value.startsWith('::ffff:')) {
    const tail = value.slice(7);
    if (net.isIPv4(tail)) return isPrivateIPv4(tail);
  }
  if (net.isIPv4(value)) return isPrivateIPv4(value);
  if (net.isIPv6(value)) return isPrivateIPv6(value);
  return true;                                                          // not an IP: fail closed
}

function parsePorts(value) {
  if (Array.isArray(value)) {
    const list = value.map(Number).filter(n => Number.isInteger(n) && n > 0 && n < 65536);
    return list.length ? list : DEFAULT_PORTS.slice();
  }
  if (typeof value === 'string' && value.trim()) {
    const list = value.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0 && n < 65536);
    return list.length ? list : DEFAULT_PORTS.slice();
  }
  return DEFAULT_PORTS.slice();
}

function normalizeUrl(raw) {
  if (typeof raw !== 'string' && !(raw instanceof URL)) throw invalid('type', 'Enter a valid http(s) URL.');
  const value = raw instanceof URL ? raw.toString() : raw.trim();
  if (!value || value.length > 4096) throw invalid('length', 'Enter a valid http(s) URL.');
  let url;
  try { url = new URL(value); } catch { throw invalid('unparseable', 'Enter a valid http(s) URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw blocked('scheme', 'Only http(s) URLs are allowed.');
  if (url.username || url.password) throw blocked('credentials', 'URLs with a username or password are not allowed.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw blocked('host', 'That URL has no host.');
  if (host.includes('%')) throw blocked('zone_id', 'IPv6 zone identifiers are not allowed.');
  return url;
}

// Resolves the URL's host and returns one validated address to connect to.
// Every resolved address must be public unless allowPrivate is on. When the
// host is an IP literal, no DNS lookup happens.
async function resolveSafeTarget(raw, options = {}) {
  const url = raw instanceof URL ? normalizeUrl(raw.toString()) : normalizeUrl(raw);
  const allowPrivate = options.allowPrivate !== undefined
    ? Boolean(options.allowPrivate)
    : process.env.VAULT_ALLOW_PRIVATE === '1';
  const allowedPorts = options.allowedPorts !== undefined
    ? parsePorts(options.allowedPorts)
    : parsePorts(process.env.VAULT_ALLOWED_PORTS);
  const port = url.port
    ? Number(url.port)
    : (url.protocol === 'https:' ? 443 : 80);
  if (!allowedPorts.includes(port)) {
    throw blocked('port', 'That port is not allowed for vault fetches.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    const resolve = typeof options.resolve === 'function' ? options.resolve : dns.promises.lookup;
    let resolved;
    try {
      resolved = await resolve(host, { all: true, verbatim: true });
    } catch (err) {
      throw new VaultGuardError('source_unavailable', 'dns', 'Could not look up that host.');
    }
    const list = Array.isArray(resolved) ? resolved : [resolved];
    addresses = list
      .map(entry => (typeof entry === 'string' ? entry : entry && entry.address))
      .filter(Boolean);
  }
  if (!addresses.length) throw blocked('dns_empty', 'That host did not resolve to an address.');
  if (!allowPrivate) {
    for (const address of addresses) {
      if (isPrivateAddress(address)) throw blocked('private_address', 'That URL points to a private or internal address.');
    }
  }
  const address = addresses[0];
  return {
    url: url.toString(),
    host,
    port,
    address,
    family: net.isIPv6(address) ? 6 : 4,
  };
}

module.exports = {
  VaultGuardError,
  isPrivateAddress,
  normalizeUrl,
  resolveSafeTarget,
  parsePorts,
  DEFAULT_PORTS,
};
