'use strict';

// Serving-side metadata cache for /files/<name>.
//
// A video player does not ask for the file once: it asks for `bytes=0-`, then
// seeks, then the next quality, then the next viewer. Every one of those
// range requests lands on the origin, and without this module each one costs a
// metadata query *plus* a fresh signed storage URL. On a GitHub Actions runner
// behind a tunnel that is pure latency in front of the first frame.
//
// This module caches only metadata — never file bytes:
//
//   media:row:{name}          the DB row, short TTL so deletions still win
//   media:resolve:{name}:{v}  the resolved storage URL/key for one variant
//
// Resolution is single-flight: N concurrent chunk requests miss the cache
// together, exactly one resolves and the rest wait for its result. The lock is
// local (always) and in Redis (when configured) so it also holds across the
// processes of a node fleet.

const cache = require('./cache');
const edgePurge = require('./edgePurge');

const ROW_TTL_SECONDS = 60;
const RESOLVE_TTL_SECONDS = 300;
const LOCK_TTL_SECONDS = 10;
const LOCK_WAIT_MS = 60;
const LOCK_WAIT_TRIES = 20;

// Process-local in-flight maps: the first line of defence against a stampede,
// and the only one when Redis is not configured.
const rowInflight = new Map();
const resolveInflight = new Map();

function resolveKey(name, variant) {
  return `media:resolve:${name}:${variant}`;
}

function lockKey(name, variant) {
  return `media:lock:${name}:${variant}`;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Cache hits are cheap; a loader that throws must not poison the entry.
async function getRow(name, loader) {
  if (rowInflight.has(name)) return rowInflight.get(name);
  const promise = (async () => {
    const cached = await cache.get(`media:row:${name}`);
    if (cached && typeof cached === 'object' && 'missing' in cached) {
      // Negative entry: a 404 is worth remembering for a few seconds, but a
      // file that is still uploading must not get stuck behind it.
      if (Date.now() < Number(cached.until || 0)) return null;
    }
    if (cached && cached.row) return cached.row;

    const row = await loader();
    await cache.set(`media:row:${name}`, row ? { row } : { missing: true, until: Date.now() + 5000 }, ROW_TTL_SECONDS);
    return row;
  })();
  rowInflight.set(name, promise);
  try {
    return await promise;
  } finally {
    rowInflight.delete(name);
  }
}

// `resolver` must return { url, headers } where headers is null for a plain
// (cacheable) URL. Header-signed requests are bound to the exact method and
// range, so they are never shared: they are returned without being stored.
async function resolve(name, variant, resolver) {
  const key = resolveKey(name, variant || 'default');
  if (resolveInflight.has(key)) return resolveInflight.get(key);

  const promise = (async () => {
    const cached = await cache.get(key);
    if (cached && cached.url) {
      // Guard against a signed URL that the storage CDN has already expired.
      const remaining = cached.expiresAt
        ? Math.floor((Number(cached.expiresAt) - Date.now()) / 1000)
        : RESOLVE_TTL_SECONDS;
      if (!cached.expiresAt || remaining > 30) {
        // Keep the remaining lifetime on cache hits so the caller can still
        // set a safe Cache-Control TTL on the redirect (it used to hit 0 and
        // fall back to no-store, which kept stable CDN redirects uncached).
        return {
          ...cached,
          ttlSeconds: Math.max(1, Math.min(Number(cached.ttlSeconds) || RESOLVE_TTL_SECONDS, remaining)),
        };
      }
    }

    // One resolver per variant across processes; losers wait, then read the
    // winner's entry instead of hammering Discord/HF for another signature.
    const owned = await cache.lock(lockKey(name, variant || 'default'), LOCK_TTL_SECONDS);
    if (!owned) {
      for (let attempt = 0; attempt < LOCK_WAIT_TRIES; attempt++) {
        await wait(LOCK_WAIT_MS);
        const shared = await cache.get(key);
        if (shared && shared.url) return shared;
      }
    }

    let resolved;
    try {
      resolved = await resolver();
    } finally {
      await cache.unlock(lockKey(name, variant || 'default'));
    }
    if (!resolved || !resolved.url) return resolved;
    // Request-bound results (header-signed proxy fetches, presigned private
    // URLs) are delivered once and never stored: sharing one would hand a
    // later request a signature minted for a different method or range.
    if (resolved.headers || resolved.ttlSeconds === 0) return resolved;

    const ttl = Number(resolved.ttlSeconds) > 0
      ? Math.min(Number(resolved.ttlSeconds), RESOLVE_TTL_SECONDS)
      : RESOLVE_TTL_SECONDS;
    const entry = {
      url: resolved.url,
      expiresAt: resolved.expiresAt || (Date.now() + ttl * 1000),
      ttlSeconds: ttl,
      // Preserve the "browser-only redirect" marker across cache hits so a
      // signed URL is never accidentally promoted to a publicly cacheable 302.
      signed: Boolean(resolved.signed),
    };
    await cache.set(key, entry, ttl);
    return entry;
  })();

  resolveInflight.set(key, promise);
  try {
    return await promise;
  } finally {
    resolveInflight.delete(key);
  }
}

// Called on delete, expiry purge and derivative completion so a stale row can
// never outlive the file it points at.
//
// `purge: true` additionally drops the edge copies. It is opt-in because some
// callers invalidate speculatively (a 404 on a still-uploading file), and a
// purge there would be wasted API calls. Delete paths pass the row so the
// rendition URLs can be purged too.
async function invalidate(name, { purge = false, row = null } = {}) {
  rowInflight.delete(name);
  await cache.del(`media:row:${name}`);
  for (const base of ['default', 'original', 'q:360', 'q:720', 'q:1080', 'q:1440', 'q:2160',
    'hls:360', 'hls:720', 'hls:1080', 'hls:1440', 'hls:2160']) {
    await cache.del(resolveKey(name, base));
    // HEAD redirects are cached separately from GET (method is signed).
    await cache.del(resolveKey(name, `${base}:head`));
  }
  if (purge) {
    // Fire and forget: the metadata is already gone, and a slow purge must not
    // hold the delete response open.
    edgePurge.purgeFile(name, row || {}).catch(() => {});
  }
}

module.exports = { getRow, resolve, invalidate, ROW_TTL_SECONDS, RESOLVE_TTL_SECONDS };
