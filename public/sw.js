'use strict';

// MewPocket media service worker.
//
// The edge Worker (workers/mew-pocket-edge) makes the first play of a video
// fast for everyone. This worker makes the *second* play instant for one
// browser, and makes an already-watched clip play with no network at all.
//
// How it stays safe: it never intercepts a request unless the complete file is
// already in the browser's Cache Storage. Anything else — a first view, a
// seek past the cached footage, a navigation to the watch page, a full
// download — is left untouched and goes to the network exactly as before. A
// broken cache entry can therefore never be the reason playback fails; the
// only possible outcomes are "served from cache" or "normal request".

const CACHE_NAME = 'mewpocket-media-v2';
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_BYTES = 64 * 1024 * 1024; // per file, keep browser quota sane
const MAX_FILES = 40;
const CHUNK_TIMEOUT_MS = 30_000;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

// Cache entries are keyed by a synthetic query parameter, never a fragment:
// the Cache API drops the fragment from the match key, so every `#chunk-N`
// entry collapsed onto the same object (the metadata write wiped the chunks).
function mediaKey(url, suffix) {
  const keyed = new URL(url);
  keyed.searchParams.set('__mwp', suffix);
  return keyed.toString();
}

function chunkKey(url, index) {
  return mediaKey(url, `c${index}`);
}

function metaKey(url) {
  return mediaKey(url, 'meta');
}

// Same file, regardless of which synthetic key it was stored under.
function fileOf(requestUrl) {
  const base = new URL(requestUrl);
  base.searchParams.delete('__mwp');
  return base.toString();
}

function parseRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    return Number.isFinite(suffix) && suffix > 0 ? { start: -suffix, end: null } : null;
  }
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : null;
  if (!Number.isFinite(start) || (end !== null && end < start)) return null;
  return { start, end };
}

async function timedFetch(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHUNK_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Store one aligned chunk as a plain 200 (Cache Storage rejects 206) plus the
// total size, so a later range request can be answered with exact
// Content-Range bounds.
async function cacheChunk(cache, url, index, total) {
  const start = index * CHUNK_BYTES;
  const end = start + CHUNK_BYTES - 1;
  const response = await timedFetch(url, {
    headers: { range: `bytes=${start}-${end}` },
    credentials: 'same-origin',
  });
  if (response.status !== 200 && response.status !== 206) return false;
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength) return false;
  // An origin that ignores Range answers 200 with everything, which always
  // starts at offset 0. Storing that as chunk N would serve the wrong bytes,
  // so only chunk 0 may keep it.
  if (response.status === 200 && index !== 0) return false;
  const headers = new Headers({
    'content-type': response.headers.get('content-type') || 'application/octet-stream',
    'content-length': String(bytes.byteLength),
    'x-mewpocket-total': String(total),
    'x-mewpocket-start': String(start),
  });
  await cache.put(new Request(chunkKey(url, index)), new Response(bytes, { status: 200, headers }));
  return true;
}

// Pull a whole file into the browser cache, chunk by chunk, stopping early if
// the file is too large to be worth it or the connection drops.
async function prefetchFile(url) {
  if (!/^https?:$/.test(new URL(url).protocol)) return;
  const cache = await caches.open(CACHE_NAME);

  const head = await timedFetch(url, { method: 'HEAD' }).catch(() => null);
  const reported = Number(head?.headers.get('content-length')) || 0;
  const total = reported || 0;
  if (!total || total > MAX_CACHED_BYTES) return;

  // Already complete: nothing to do.
  const meta = await cache.match(new Request(metaKey(url))).catch(() => null);
  if (meta) {
    const stored = await meta.json().catch(() => null);
    if (stored && stored.total === total) return;
  }

  const chunks = Math.ceil(total / CHUNK_BYTES);
  for (let index = 0; index < chunks; index++) {
    const cached = await cache.match(new Request(chunkKey(url, index))).catch(() => null);
    if (cached) continue;
    const ok = await cacheChunk(cache, url, index, total).catch(() => false);
    if (!ok) return; // network or origin said no: keep a partial prefix only
  }
  if (chunks === 1) {
    // A single chunk IS the whole file, so make sure it is filed as chunk 0.
    const only = await cache.match(new Request(chunkKey(url, 0))).catch(() => null);
    if (!only) return;
  }

  await cache.put(new Request(metaKey(url)), new Response(JSON.stringify({ total, at: Date.now() }), {
    headers: { 'content-type': 'application/json' },
  }));
  await trim(cache);
}

// Bounded cache: drop the least-recently used media entries once the count
// grows past the cap. Cache Storage has no LRU of its own.
async function trim(cache) {
  const keys = await cache.keys();
  const files = new Set(keys.map(request => fileOf(request.url)));
  if (files.size <= MAX_FILES) return;
  const extra = [...files].slice(0, files.size - MAX_FILES);
  for (const file of extra) {
    for (const entry of keys) {
      if (fileOf(entry.url) !== file) continue;
      await cache.delete(entry).catch(() => {});
    }
  }
}

async function cachedSlice(url, range) {
  const cache = await caches.open(CACHE_NAME);
  const metaResponse = await cache.match(new Request(metaKey(url)));
  if (!metaResponse) return null;
  const meta = await metaResponse.json().catch(() => null);
  if (!meta || !meta.total) return null;

  const total = Number(meta.total);
  const start = range.start < 0 ? Math.max(0, total + range.start) : range.start;
  const end = range.end === null ? total - 1 : Math.min(range.end, total - 1);
  if (start >= total || start > end) return null;

  const first = Math.floor(start / CHUNK_BYTES);
  const last = Math.floor(end / CHUNK_BYTES);
  const parts = [];
  let contentType = 'application/octet-stream';
  for (let index = first; index <= last; index++) {
    const chunk = await cache.match(new Request(chunkKey(url, index)));
    if (!chunk) return null; // incomplete: let the network answer instead
    if (index === first) contentType = chunk.headers.get('content-type') || contentType;
    parts.push({ index, bytes: new Uint8Array(await chunk.arrayBuffer()) });
  }

  const size = end - start + 1;
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    const chunkStart = part.index * CHUNK_BYTES;
    const from = Math.max(0, start - chunkStart);
    const to = Math.min(part.bytes.byteLength, end - chunkStart + 1);
    if (to <= from) continue;
    body.set(part.bytes.subarray(from, to), offset);
    offset += to - from;
  }
  if (offset !== size) return null;

  return new Response(body, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'content-type': contentType,
      'content-length': String(size),
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      'x-mewpocket-cache': 'browser',
    },
  });
}

self.addEventListener('message', event => {
  const data = event.data;
  if (!data || data.type !== 'mewpocket-prefetch' || typeof data.url !== 'string') return;
  event.waitUntil(prefetchFile(data.url).catch(() => {}));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/files/') && !url.pathname.startsWith('/i/')) return;

  // Never touch a navigation or the watch page itself.
  const accept = request.headers.get('accept') || '';
  if (request.mode === 'navigate' || accept.includes('text/html')) return;

  const range = parseRange(request.headers.get('range'));
  if (!range) return; // full downloads stay on the network

  event.respondWith((async () => {
    try {
      const cached = await cachedSlice(url.href, range);
      if (cached) return cached;
    } catch { /* fall through to the network */ }
    return fetch(request);
  })());
});
