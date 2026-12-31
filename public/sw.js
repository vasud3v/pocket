'use strict';

// MewPocket media service worker.
//
// The edge Worker (workers/mew-pocket-edge) makes the first play of a video
// fast for everyone. This worker warms the browser cache while the visitor is
// still hovering or scanning, so the click starts playing from local bytes,
// and makes a re-watch play with no origin work at all.
//
// How it stays safe: a range request is answered from cache only when every
// chunk covering the requested range is stored. A file larger than the budget
// keeps a usable cached prefix, so the first fragments still start locally.
// Anything else — a first view, a
// seek past the cached footage, a navigation to the watch page, a full
// download — is left untouched and goes to the network exactly as before. A
// broken cache entry can therefore never be the reason playback fails; the
// only possible outcomes are "served from cache" or "normal request".

const CACHE_NAME = 'mewpocket-media-v4';
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_BYTES = 64 * 1024 * 1024; // per file, keep browser quota sane
const MAX_CACHED_CHUNKS = Math.ceil(MAX_CACHED_BYTES / CHUNK_BYTES);
const MAX_FILES = 40;
const CHUNK_TIMEOUT_MS = 30_000;

// One prefetch per URL at a time: hover, focus and touch on the same card can
// all fire before the first HEAD returns, and each would otherwise download
// the same bytes again.
const prefetches = new Map();

// Prefetch is a background nicety, never a competitor to the player. The
// player's own range requests go straight to the network; prefetch waits until
// none are in flight and the connection has been idle for a moment before
// pulling its next 4 MiB chunk. One chunk at a time, so a prefetch can never
// occupy the whole connection or make a seek start later.
const QUIET_TAIL_MS = 350;
let activeRangeFetches = 0;
let lastRangeFetchAt = 0;
let prefetchLane = Promise.resolve();

function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

async function waitForQuiet() {
  for (;;) {
    if (activeRangeFetches > 0) {
      await sleep(120);
      continue;
    }
    const quietFor = Date.now() - lastRangeFetchAt;
    if (quietFor >= QUIET_TAIL_MS) return;
    await sleep(Math.min(QUIET_TAIL_MS - quietFor, 120));
  }
}

// Run one background chunk fetch after all earlier ones, waiting for playback
// traffic to settle first.
function queueChunk(task) {
  const run = prefetchLane.then(task, task);
  prefetchLane = run.catch(() => {});
  return run;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil((async () => {
  // Drop media caches from earlier worker versions so their quota is released.
  try {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith('mewpocket-media-') && name !== CACHE_NAME)
      .map(name => caches.delete(name).catch(() => false)));
  } catch { /* best effort */ }
  await self.clients.claim();
})()));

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

// Resolve the full size of the object before caching anything. A HEAD response
// is cheap, but an error page (tunnel 502/530) also carries a Content-Length;
// trusting that value stored a tiny `total` and made every later range fail
// with a wrong Content-Range. Accept only a 2xx HEAD, then fall back to a
// one-byte range probe that reads the real total from Content-Range.
async function probeTotal(url) {
  const head = await timedFetch(url, { method: 'HEAD' }).catch(() => null);
  if (head && (head.status === 200 || head.status === 206)) {
    const reported = Number(head.headers.get('content-length')) || 0;
    if (reported > 0) return reported;
  }
  const probe = await timedFetch(url, {
    headers: { range: 'bytes=0-0' },
    credentials: 'same-origin',
  }).catch(() => null);
  if (!probe || (probe.status !== 200 && probe.status !== 206)) return 0;
  let total = 0;
  if (probe.status === 200) {
    total = Number(probe.headers.get('content-length')) || 0;
  } else {
    const match = /\/(\d+)\s*$/.exec(probe.headers.get('content-range') || '');
    total = match ? Number(match[1]) : 0;
  }
  await probe.body?.cancel().catch(() => {});
  return total;
}

// Store one aligned chunk as a plain 200 (Cache Storage rejects 206) plus the
// total size, so a later range request can be answered with exact
// Content-Range bounds. A short or mismatched body is rejected: caching it
// would splice wrong bytes into every range that crosses the chunk boundary.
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
  if (response.status === 200) {
    if (bytes.byteLength !== total) return false;
  } else {
    const match = /^bytes (\d+)-(\d+)\/(\d+)\s*$/i.exec(response.headers.get('content-range') || '');
    if (!match) return false;
    const rangeStart = Number(match[1]);
    const rangeEnd = Number(match[2]);
    const rangeTotal = Number(match[3]);
    if (rangeStart !== start || rangeTotal !== total) return false;
    const expected = Math.min(end, total - 1) - start + 1;
    if (expected <= 0 || rangeEnd - rangeStart + 1 !== expected || bytes.byteLength !== expected) return false;
  }
  const headers = new Headers({
    'content-type': response.headers.get('content-type') || 'application/octet-stream',
    'content-length': String(bytes.byteLength),
    'x-mewpocket-total': String(total),
    'x-mewpocket-start': String(start),
  });
  await cache.put(new Request(chunkKey(url, index)), new Response(bytes, { status: 200, headers }));
  return true;
}

async function writeMeta(cache, url, total, prefix) {
  await cache.put(new Request(metaKey(url)), new Response(JSON.stringify({ total, prefix, at: Date.now() }), {
    headers: { 'content-type': 'application/json' },
  }));
}

// Pull the first bytes of a file into the browser cache, chunk by chunk. Small
// files are cached whole; files above the per-file budget keep a contiguous
// prefix up to that budget, which is enough to start playback locally.
async function fetchPrefix(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin !== self.location.origin) return false;
  const cache = await caches.open(CACHE_NAME);

  const total = await probeTotal(url);
  if (!total) return false;

  const chunks = Math.ceil(total / CHUNK_BYTES);
  const wanted = Math.min(chunks, MAX_CACHED_CHUNKS);

  // Already as complete as this worker is willing to cache: nothing to do.
  const meta = await cache.match(new Request(metaKey(url))).catch(() => null);
  if (meta) {
    const stored = await meta.json().catch(() => null);
    if (stored && Number(stored.total) === total && Number(stored.prefix) >= wanted) return true;
  }

  let prefix = 0;
  for (let index = 0; index < wanted; index++) {
    const cached = await cache.match(new Request(chunkKey(url, index))).catch(() => null);
    if (!cached) {
      const ok = await queueChunk(async () => {
        await waitForQuiet();
        return cacheChunk(cache, url, index, total).catch(() => false);
      });
      if (!ok) break; // network or origin said no: keep the prefix fetched so far
    }
    prefix = index + 1;
    // Publish after every chunk: a hover that turns into a click mid-prefetch
    // can then start from the bytes already in browser storage.
    await writeMeta(cache, url, total, prefix).catch(() => {});
  }
  if (prefix) await trim(cache, fileOf(url));
  return prefix > 0;
}

// One prefetch per URL at a time. Hover, focus and touch on the same card can
// all fire before the first HEAD returns; without this they download the same
// bytes in parallel.
function prefetchFile(url) {
  let key;
  try {
    key = fileOf(url);
  } catch {
    return Promise.resolve(false);
  }
  const inFlight = prefetches.get(key);
  if (inFlight) return inFlight;
  const run = fetchPrefix(url).catch(() => false).finally(() => {
    if (prefetches.get(key) === run) prefetches.delete(key);
  });
  prefetches.set(key, run);
  return run;
}

const HLS_MASTER_RE = /^\/api\/hls\/([^/]+)\/master\.m3u8$/;

// HLS playback fetches byte ranges from `/files/<name>?stream=1&hls=1&q=<h>`,
// not the progressive `/files/<name>?stream=1` URL. Prefetching the
// progressive URL would warm bytes the player never asks for, so resolve the
// master playlist to the first (highest) variant that hls.js starts on. When
// the master or variant is missing (HLS is optional and many videos have only
// the progressive file) the caller's progressive fallback is prefetched
// instead, in the same 4 MiB aligned chunks.
async function prefetchHls(masterUrl, fallbackUrl) {
  let master;
  try {
    master = new URL(masterUrl, self.location.origin);
  } catch {
    return;
  }
  if (master.origin !== self.location.origin) return;
  const match = HLS_MASTER_RE.exec(master.pathname);
  if (!match) return;

  const response = await timedFetch(master.href, { credentials: 'same-origin' }).catch(() => null);
  if (!response || !response.ok) {
    if (fallbackUrl) await prefetchFile(fallbackUrl);
    return;
  }
  const text = await response.text().catch(() => '');
  const variant = /(?:^|\n)(\d+)\.m3u8\s*(?:\n|$)/.exec(text);
  if (!variant) {
    if (fallbackUrl) await prefetchFile(fallbackUrl);
    return;
  }
  const media = `/files/${match[1]}?stream=1&hls=1&q=${variant[1]}`;
  const warmed = await prefetchFile(new URL(media, master.origin).href);
  if (!warmed && fallbackUrl) await prefetchFile(fallbackUrl);
}

// Bounded cache: drop the least-recently used media entries once the count
// grows past the cap. Cache Storage has no LRU of its own.
async function trim(cache, protect) {
  const keys = await cache.keys();
  const files = new Set(keys.map(request => fileOf(request.url)));
  if (files.size <= MAX_FILES) return;
  const extra = [...files].slice(0, files.size - MAX_FILES);
  for (const file of extra) {
    if (protect && file === protect) continue;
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
  const chunks = Math.ceil(total / CHUNK_BYTES);
  const prefix = Number.isFinite(Number(meta.prefix))
    ? Math.max(0, Math.min(chunks, Number(meta.prefix)))
    : 0;
  if (!prefix) return null;
  // Never promise bytes beyond the contiguous prefix on disk. A short 206 is
  // valid HTTP, and the player's next request continues on the network.
  const availableEnd = prefix * CHUNK_BYTES - 1;
  const start = range.start < 0 ? Math.max(0, total + range.start) : range.start;
  const requestedEnd = range.end === null ? total - 1 : Math.min(range.end, total - 1);
  const end = Math.min(requestedEnd, availableEnd);
  if (start >= total || start > end) return null;

  const first = Math.floor(start / CHUNK_BYTES);
  const last = Math.floor(end / CHUNK_BYTES);
  const parts = [];
  let contentType = 'application/octet-stream';
  for (let index = first; index <= last; index++) {
    const chunk = await cache.match(new Request(chunkKey(url, index)));
    if (!chunk) return null; // incomplete: let the network answer instead
    // A chunk must hold its whole aligned slice; reject anything that was
    // cached short (an old entry or a truncated upstream read).
    const chunkStart = index * CHUNK_BYTES;
    const expected = Math.min(chunkStart + CHUNK_BYTES, total) - chunkStart;
    const chunkBytes = new Uint8Array(await chunk.arrayBuffer());
    const storedStart = Number(chunk.headers.get('x-mewpocket-start'));
    if ((Number.isFinite(storedStart) && storedStart !== chunkStart)
        || chunkBytes.byteLength !== expected) return null;
    if (index === first) contentType = chunk.headers.get('content-type') || contentType;
    parts.push({ index, bytes: chunkBytes });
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
  if (!data || typeof data.url !== 'string') return;
  if (data.type === 'mewpocket-prefetch') {
    event.waitUntil(prefetchFile(data.url).catch(() => {}));
  } else if (data.type === 'mewpocket-prefetch-hls') {
    const fallback = typeof data.fallback === 'string' && data.fallback ? data.fallback : '';
    event.waitUntil(prefetchHls(data.url, fallback).catch(() => {}));
  }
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
    // Track authoritative range traffic so background prefetch yields to it.
    activeRangeFetches += 1;
    try {
      return await fetch(request);
    } finally {
      activeRangeFetches = Math.max(0, activeRangeFetches - 1);
      lastRangeFetchAt = Date.now();
    }
  })());
});
