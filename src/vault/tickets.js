'use strict';

// Stateless media tickets (Task 2.1). Payload is base64url JSON and the
// signature is HMAC-SHA256 over the encoded payload. Verification is constant
// time. There is no ticket table; rotating VAULT_URL_SECRET revokes all tickets.

const crypto = require('crypto');
const { VaultError } = require('./errors');

const KINDS = new Set(['stream', 'download', 'hls']);
const MIN_SECRET_BYTES = 32;
const MAX_TTL_SECONDS = 3600;

function secretFrom(options = {}) {
  const secret = options.secret !== undefined ? options.secret : process.env.VAULT_URL_SECRET;
  if (!secret) throw new VaultError('internal', 'VAULT_URL_SECRET is not set.');
  if (Buffer.byteLength(String(secret), 'utf8') < MIN_SECRET_BYTES
    && (options.production || process.env.NODE_ENV === 'production')) {
    throw new VaultError('internal', 'VAULT_URL_SECRET must be at least 32 bytes in production.');
  }
  return String(secret);
}

function ttlSeconds(options = {}) {
  const raw = options.ttlSeconds !== undefined ? options.ttlSeconds : Number(process.env.VAULT_TICKET_TTL || 600);
  const ttl = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 600;
  return Math.min(ttl, MAX_TTL_SECONDS);
}

function sign(payload, secret) {
  return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
}

function mintTicket({ fid, item, kind = 'stream', exp, oid }, options = {}) {
  if (!fid || !item || !oid) throw new VaultError('internal', 'Ticket fields are incomplete.');
  if (!KINDS.has(kind)) throw new VaultError('invalid_kind', 'Unknown ticket kind.');
  const secret = secretFrom(options);
  const now = options.now !== undefined ? options.now : Date.now();
  const ttl = ttlSeconds(options);
  const expiry = exp !== undefined ? Number(exp) : now + ttl * 1000;
  const maxExp = now + MAX_TTL_SECONDS * 1000;
  if (!Number.isFinite(expiry) || expiry > maxExp) throw new VaultError('internal', 'Ticket lifetime is too long.');
  const payload = Buffer.from(JSON.stringify({
    v: 1, fid: String(fid), item: String(item), kind, exp: Math.floor(expiry), oid: String(oid),
  })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

function verifyTicket(token, options = {}) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expected;
  let secret;
  try { secret = secretFrom(options); } catch { return null; }
  expected = sign(payload, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || data.v !== 1 || !KINDS.has(data.kind)) return null;
  const now = options.now !== undefined ? options.now : Date.now();
  if (!Number.isFinite(Number(data.exp)) || Number(data.exp) <= now) return null;
  return {
    fid: String(data.fid),
    item: String(data.item),
    kind: data.kind,
    exp: Number(data.exp),
    oid: String(data.oid),
  };
}

module.exports = { mintTicket, verifyTicket, KINDS, MAX_TTL_SECONDS, MIN_SECRET_BYTES };
