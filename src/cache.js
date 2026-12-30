'use strict';

// Small cache/rate-counter layer with two interchangeable backends:
//
//   1. Upstash Redis REST (card-free free tier)   — UPSTASH_REDIS_REST_URL
//   2. Redis over HTTPS bridge                    — REDIS_HTTP_URL
//      (the self-hosted stack in ../Supabase-Actions exposes
//       /functions/v1/redis-http; authenticate with the service key)
//
// When neither is configured it falls back to an in-process Map with TTLs, so
// the code path is identical in tests and on a bare dev box.
//
// Two rules keep this layer from ever costing latency:
//
//   * Local first. A process-local copy is checked before any network call, so
//     the second range request for a file never waits on Redis. Remote hits are
//     mirrored locally for a few seconds.
//   * Circuit breaker. The self-hosted Redis disappears for a minute or two
//     whenever the Actions runner is replaced. Two consecutive transport errors
//     open the breaker for 30 s, after which reads are local-only instead of
//     queueing on a dead tunnel.
//
// Keys used by the architecture:
//   rl:bot:{id} / rl:channel:{id}  - rate-limit counters
//   job:{jobId}                   - async job state
//   cdn:{messageId}               - signed CDN URL cache
//   media:row:{name}              - metadata row for a file being served
//   media:resolve:{name}:{v}      - resolved storage URL (never video bytes)
//   media:lock:{name}:{v}         - single-flight guard for the resolve above
//
// Video bytes never go in Redis: a bridge round trip costs more than a CDN
// hit, the memory is small, and the edge cache (Cloudflare's own for ranged
// requests) is the layer that removes the stalls. Redis holds the metadata that
// keeps the origin from re-querying Postgres and re-signing URLs per chunk.

const local = new Map();

const BRIDGE_TIMEOUT_MS = 1500;
const MIRROR_TTL_MS = 15000;
const LOCAL_MAX_ENTRIES = Math.max(100, Number(process.env.CACHE_LOCAL_MAX_ENTRIES) || 5000);
const LOCAL_MAX_TTL_MS = Math.max(1000, Number(process.env.CACHE_LOCAL_MAX_TTL_MS) || 5 * 60 * 1000);
const BREAKER_FAILURES = 2;
const BREAKER_COOLDOWN_MS = 30_000;

let consecutiveFailures = 0;
let remoteDownUntil = 0;
let localHits = 0;
let remoteHits = 0;
let misses = 0;
let evictions = 0;

function upstash() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function bridge() {
  return Boolean(process.env.REDIS_HTTP_URL);
}

function configured() {
  return upstash() || bridge();
}

function remoteReady() {
  return configured() && Date.now() >= remoteDownUntil;
}

function noteRemote(ok) {
  if (ok) {
    consecutiveFailures = 0;
    remoteDownUntil = 0;
    return;
  }
  consecutiveFailures += 1;
  if (consecutiveFailures >= BREAKER_FAILURES) {
    remoteDownUntil = Date.now() + BREAKER_COOLDOWN_MS;
  }
}

// Upstash takes a bare command array: ["SET", "key", "value", "EX", "60"].
async function upstashCommand(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Redis request failed (${response.status}).`);
  const payload = await response.json();
  return payload.result;
}

// The Supabase-Actions bridge takes {cmd, args} and answers {result} (or
// {value}, or a bare string depending on the function build). Accept all three
// so a bridge upgrade cannot silently disable caching.
async function bridgeCommand(command) {
  const token = process.env.REDIS_HTTP_TOKEN || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const response = await fetch(process.env.REDIS_HTTP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: token,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ cmd: command[0], args: command.slice(1) }),
    signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Redis bridge failed (${response.status}).`);
  const payload = await response.json().catch(() => null);
  if (payload === null) return null;
  if (typeof payload === 'object') {
    if ('result' in payload) return payload.result;
    if ('value' in payload) return payload.value;
  }
  return payload;
}

function command(args) {
  return upstash() ? upstashCommand(args) : bridgeCommand(args);
}

function decode(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

function cleanLocal(key) {
  const entry = local.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) { local.delete(key); return null; }
  // Refresh insertion order so frequently read keys stay in the L1 cache.
  local.delete(key);
  local.set(key, entry);
  return entry.value;
}

function setLocal(key, entry) {
  if (local.has(key)) local.delete(key);
  while (local.size >= LOCAL_MAX_ENTRIES) {
    const oldest = local.keys().next().value;
    if (oldest === undefined) break;
    local.delete(oldest);
    evictions += 1;
  }
  local.set(key, entry);
}

function mirror(key, value) {
  setLocal(key, { value, expiresAt: Date.now() + MIRROR_TTL_MS });
}

async function get(key) {
  // Local first: the hot path for a player pulling many ranges out of one file.
  const cached = cleanLocal(key);
  if (cached !== null) {
    localHits += 1;
    return cached;
  }
  if (!remoteReady()) {
    misses += 1;
    return null;
  }
  try {
    const value = decode(await command(['GET', key]));
    noteRemote(true);
    if (value !== null) {
      remoteHits += 1;
      mirror(key, value);
    } else {
      misses += 1;
    }
    return value;
  } catch {
    noteRemote(false);
    misses += 1;
    return null;
  }
}

async function set(key, value, ttlSeconds = 0) {
  const localTtlMs = ttlSeconds > 0
    ? Math.min(ttlSeconds * 1000, LOCAL_MAX_TTL_MS)
    : LOCAL_MAX_TTL_MS;
  setLocal(key, { value, expiresAt: Date.now() + localTtlMs });
  if (!remoteReady()) return value;
  try {
    const serialized = JSON.stringify(value);
    if (ttlSeconds > 0) await command(['SET', key, serialized, 'EX', String(Math.ceil(ttlSeconds))]);
    else await command(['SET', key, serialized]);
    noteRemote(true);
  } catch {
    // Best effort: the local copy above still serves this process.
    noteRemote(false);
  }
  return value;
}

async function del(key) {
  local.delete(key);
  if (!remoteReady()) return;
  try {
    await command(['DEL', key]);
    noteRemote(true);
  } catch {
    noteRemote(false);
  }
}

// Cross-process single-flight guard. Returns true when this caller owns the
// lock. Without Redis this is always true, and the local in-flight map in
// src/mediaCache.js already collapses concurrent resolves in this process.
async function lock(key, ttlSeconds = 10) {
  if (!remoteReady()) return true;
  try {
    const result = await command(['SET', key, '1', 'NX', 'EX', String(Math.ceil(ttlSeconds))]);
    noteRemote(true);
    return result === 'OK';
  } catch {
    // A broken lock service must not block a serve: take the lock locally.
    noteRemote(false);
    return true;
  }
}

async function unlock(key) {
  if (!remoteReady()) return;
  try {
    await command(['DEL', key]);
    noteRemote(true);
  } catch {
    noteRemote(false);
  }
}

// Fixed-window counter. Returns the new count. Bots/channels also read Discord's
// X-RateLimit headers; this is a coarse secondary guard.
async function incr(key, windowSeconds = 1) {
  if (remoteReady()) {
    try {
      const count = await command(['INCR', key]);
      if (count === 1) await command(['EXPIRE', key, String(windowSeconds)]);
      noteRemote(true);
      return Number(count);
    } catch {
      noteRemote(false);
    }
  }
  const now = Date.now();
  const entry = local.get(key);
  if (!entry || entry.windowEnd <= now) {
    setLocal(key, { value: 0, windowEnd: now + windowSeconds * 1000, expiresAt: now + windowSeconds * 1000 });
  }
  const next = local.get(key);
  next.value += 1;
  return next.value;
}

function backend() {
  if (upstash()) return 'upstash';
  if (bridge()) return 'redis-http';
  return 'memory';
}

// Exposed for /api/metrics: operators need to see whether the shared cache is
// actually carrying traffic or the breaker is holding it open.
function health() {
  const total = localHits + remoteHits + misses;
  const hitRate = total > 0 ? Number(((localHits + remoteHits) / total).toFixed(4)) : null;
  return {
    backend: backend(),
    remoteReady: remoteReady(),
    failures: consecutiveFailures,
    localSize: local.size,
    localMax: LOCAL_MAX_ENTRIES,
    localHits,
    remoteHits,
    misses,
    evictions,
    hitRate,
  };
}

module.exports = { get, set, del, incr, lock, unlock, configured, backend, health };
