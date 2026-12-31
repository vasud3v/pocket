/**
 * MewPocket edge Worker (Cloudflare Workers Static Assets).
 *
 * This Worker fronts the static site in `public/` (uploaded as Worker assets
 * with the `ASSETS` binding) and proxies the backend routes to the API origin
 * (the Express control plane behind its Cloudflare tunnel), so the browser
 * stays same-origin: session cookies, the admin console and the upload
 * endpoints all work without CORS.
 *
 * Deployed with `wrangler deploy` (see wrangler.jsonc). It replaced the
 * Cloudflare Pages advanced-mode `_worker.js`, because Pages now serves
 * deployments as static assets only and never invoked the Functions bundle.
 *
 * Zero-downtime behaviour: backend blips (session handoffs, tunnel restarts)
 * are retried once, then answered with a stale cached /api/config when we
 * have one, or a plain-text 503 with Retry-After — never a raw Cloudflare
 * HTML error page.
 *
 * Routing order:
 *   1. Media (`/files/*`, `/i/*`) -> range-chunked edge cache (see below).
 *   2. Backend routes -> proxied to API_ORIGIN (method, headers, query and
 *      body — including streaming uploads and Range downloads — pass through).
 *   3. Browser pages (the SPA routes Express also serves) -> /index.html
 *      from the project's own static assets.
 *   4. Everything else -> served from the project's static assets.
 *
 * ---------------------------------------------------------------------------
 * Why media has its own path
 * ---------------------------------------------------------------------------
 * A `<video>` element asks for bytes with `Range: bytes=0-` and gets `206
 * Partial Content`. Cloudflare does not store 206 responses on any plan below
 * Enterprise, so a range request is a guaranteed cache bypass: every video
 * byte of every play crosses Worker -> tunnel -> GitHub Actions runner ->
 * Discord/HF CDN, and the first frame waits on all of that. That is the
 * buffering.
 *
 * The fix is to cache media in fixed, boundary-aligned chunks. Each chunk is
 * fetched from the origin once, stored in the edge cache as a plain 200
 * object, and the client's range is reassembled from those chunks. Two viewers
 * never request identical byte ranges, but their aligned chunks always
 * coincide — which is the only way a shared cache accumulates a hit rate.
 *
 * Everything here fails open: any unexpected status, missing header or thrown
 * error falls through to the plain streaming proxy, so delivering the media
 * always wins over caching it.
 */

const API_ORIGIN = 'https://api.mew-pocket.de5.net';

// Exact backend endpoints (plain-text API + auth + contact + ops console).
const PROXY_EXACT = new Set([
  '/admin',
  '/admin.html',
  '/user/api.php',
  '/user/dologin.php',
  '/user/doregister.php',
  '/user/reset_password.php',
  '/user/logout.php',
  '/litterbox/api.php',
  '/do_contact.php',
  '/ops',
]);

// Backend prefixes (JSON API, file delivery).
// /internal/ is the control plane's service-to-service surface (spoke
// heartbeats, node registry writes). It is secret-authenticated at the origin
// (X-Catbox-Secret -> 401 without the shared secret), but it MUST be proxied:
// the spokes' CONTROL_PLANE_URL points at this worker host, and dropping the
// prefix silently strands every spoke's heartbeat (2026-12-16 regression).
const PROXY_PREFIXES = ['/api/', '/files/', '/i/', '/internal/', '/vault/'];
const MEDIA_PREFIXES = ['/files/', '/i/'];

// SPA routes: the browser pages Express serves from index.html on the API
// origin. /user/* here is only reached after the exact .php endpoints above,
// so it covers /user/login.php, /user/register.php, /user/index.php, etc.
const PAGE_EXACT = new Set([
  '/',
  '/faq.php',
  '/tools.php',
  '/legal.php',
  '/contact.php',
  '/credits.php',
  '/nofun.php',
  '/litterbox.php',
]);

// Public runtime data safe to cache at the edge for a short window (no
// cookies, no user data). It keeps the site rendering with correct limits
// during a backend session handoff.
const CACHEABLE_EXACT = new Set(['/api/config']);
const CACHE_TTL_SECONDS = 60;

// Versioned static assets are immutable: the ?v= query string is the cache
// key and a deploy ships a new one, so the browser can cache them for a
// year instead of revalidating on every visit (max-age=0 must-revalidate
// added a round trip to every repeat page view). sw.js is excluded: a
// service worker must revalidate to pick up deploys.
const IMMUTABLE_ASSET_TYPES = /\.(?:css|mjs|js|json|wasm|svg|png|jpg|jpeg|webp|avif|gif|ico|woff2?|ttf|otf)$/i;
function withCacheControl(response, value) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function withAssetCacheHeaders(request, url, response) {
  if (response.status !== 200 || !['GET', 'HEAD'].includes(request.method)) return response;
  const name = url.pathname;
  // HTML shells and the service worker must always revalidate so a deploy is
  // visible immediately. Only content-hashed ?v= assets may be immutable;
  // unversioned assets revalidate too instead of sitting in a 4-hour CDN cache.
  if (name === '/sw.js' || name === '/index.html' || name.endsWith('.html')) {
    return withCacheControl(response, 'no-cache, no-transform');
  }
  if (IMMUTABLE_ASSET_TYPES.test(name) && url.searchParams.has('v')) {
    return withCacheControl(response, 'public, max-age=31536000, immutable');
  }
  return withCacheControl(response, 'no-cache, no-transform');
}
const PROXY_RETRIES = 1;
const RETRY_DELAY_MS = 250;

// One-time client cache reset. Before the navigation fix, a browser that opened
// a /files/* share link could keep a cached 302 media redirect (upstream sent
// immutable, max-age=1y) or an old watch page HTML (the media proxy used to
// rewrite its cache-control to a week) together with the versioned assets that
// page referenced. Every HTML response therefore asks the browser to drop its
// HTTP cache once, guarded by a cookie so a browser gets the reset exactly once
// and keeps caching normally afterwards.
const CACHE_RESET_COOKIE = 'mwp_cc';
const CACHE_RESET_VERSION = '2';
function withOneTimeCacheReset(_request, response) {
  return response;
}

/* ------------------------- media cache settings ------------------------- */

// Chunk size. Aligned chunks are what let two different viewers share cache
// entries; 4 MiB is a good balance between origin chatter and wasted bytes.
const CHUNK_BYTES = 4 * 1024 * 1024;

// Store chunks for a week. File names are immutable (new upload = new name),
// and a takedown can be forced with a cache purge of the `media` tag.
const MEDIA_EDGE_TTL_SECONDS = 60 * 60 * 24 * 7;

// Only the byte ranges that describe *which file/quality* belong in the cache
// key. Cache-busters like `_=`, `t=` and UTM noise would otherwise fragment
// every viewer into its own entry.
const KEEP_QUERY = ['stream', 'q', 'original', 'v'];

// Stop chunk-caching very large originals: one streaming response can only
// make ~50 subrequests on the free plan, and a 2 GiB file would need 500.
// Renditions (what the player actually uses) sit far below this.
const MAX_CHUNKED_BYTES = 160 * 1024 * 1024;

// Chunks fetched ahead after the first play so seeking and the next viewer
// start from cache. 2 chunks = 8 MiB of instant-start runway.
const WARM_CHUNKS = 2;

// Status-based TTLs for the passthrough path: whole-object caching for files
// under the 512 MB per-object limit, short TTLs for redirects and errors.
const MEDIA_STATUS_TTL = {
  '200-206': MEDIA_EDGE_TTL_SECONDS,
  '301-302': 60,
  '304': 60,
  '404': 10,
  '500-599': 0,
};

// waitUntil shim: set at the start of each fetch invocation so helper
// functions can schedule background work (cache writes) without threading
// the execution context through every call.
let _waitUntil = null;
function ctxWaitFor(promise) { if (_waitUntil) _waitUntil(promise.catch(() => {})); }

function isVaultPath(pathname) {
  return pathname === '/vault' || pathname.startsWith('/vault/');
}

function isProxyPath(pathname) {
  if (PROXY_EXACT.has(pathname)) return true;
  return PROXY_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

function isMediaPath(pathname) {
  return MEDIA_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

// A browser opening a share link (address bar, link click, bookmark) is a
// document navigation: it must reach the origin's watch page so the player UI
// renders, not the media byte pipeline. A <video> element, a download or a
// fetch() never matches: those carry Range, a non-document Sec-Fetch-Dest, or
// do not accept HTML. Returns true for HTML-accepting GET/HEAD without Range.
function isDocumentNavigation(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (request.headers.has('range')) return false;
  const dest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (dest && dest !== 'document' && dest !== 'iframe') return false;
  return String(request.headers.get('accept') || '').toLowerCase().includes('text/html');
}

function isPagePath(pathname) {
  if (PAGE_EXACT.has(pathname)) return true;
  return pathname.startsWith('/user/') || pathname.startsWith('/a/');
}

function upstreamUrl(url) {
  const upstream = new URL(API_ORIGIN);
  upstream.pathname = url.pathname;
  upstream.search = url.search;
  return upstream.toString();
}

/* ---------------------------- media helpers ----------------------------- */

// The cache identity of one media object: origin + path + the params that
// select bytes. Everything else is dropped so cache entries are shared.
function mediaKey(url) {
  const kept = KEEP_QUERY
    .filter(name => url.searchParams.has(name))
    .sort()
    .map(name => `${name}=${url.searchParams.get(name)}`);
  return `${url.origin}${url.pathname}${kept.length ? `?${kept.join('&')}` : ''}`;
}

// "bytes=0-", "bytes=100-199", "bytes=-500" -> { start, end } (end null = open)
// Returns null for anything unparseable, so the caller can fall back.
function parseRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!match) return null;
  const start = match[1];
  const end = match[2];
  if (!start && !end) return null;
  if (!start) {
    const suffix = Number(end);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return { start: -suffix, end: null };
  }
  const from = Number(start);
  const to = end ? Number(end) : null;
  if (!Number.isFinite(from) || (to !== null && to < from)) return null;
  return { start: from, end: to };
}

function totalFromContentRange(value) {
  const match = /\/(\d+)\s*$/.exec(String(value || ''));
  return match ? Number(match[1]) : 0;
}

function chunkCacheKey(key, index) {
  const separator = key.includes('?') ? '&' : '?';
  // v2: older entries could hold short chunks written before length checks.
  return `${key}${separator}__mc2=${index}`;
}

// Only metadata a player needs. Never leak storage/CDN headers.
const MEDIA_HEADERS = [
  'content-type',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
];

function copyMediaHeaders(from, to) {
  for (const name of MEDIA_HEADERS) {
    const value = from.get(name);
    if (value) to.set(name, value);
  }
  if (!to.has('accept-ranges')) to.set('accept-ranges', 'bytes');
}


function buildProxyInit(request, url, { media = false } = {}) {
  const headers = new Headers(request.headers);
  // Keep the API's absolute-URL builder correct even when PUBLIC_BASE_URL
  // is unset: with TRUST_PROXY=1 Express reads these forwarded values.
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  if (media) {
    // Cookies are irrelevant to file bytes and would make the response
    // uncacheable at the edge; they also leak the session into a subrequest
    // that talks to a public URL.
    headers.delete('cookie');
    headers.delete('authorization');
    headers.delete('cf-connecting-ip');
  }
  const init = { method: request.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body;
  const acceptsHtml = String(headers.get('accept') || '').toLowerCase().includes('text/html');
  if (media && !acceptsHtml) {
    // Force the subrequest through the zone cache even though the origin is a
    // tunnel and the response is generated by Express. Cache Rules still
    // apply to this URL (the rule matches the fetched URL, not the visitor's),
    // which is where Origin Range Requests is enabled. Never force it for an
    // HTML-accepting request: the origin answers those with the per-viewer
    // watch page, which must not be stored under the file URL.
    init.cf = {
      cacheEverything: true,
      cacheTtlByStatus: MEDIA_STATUS_TTL,
      cacheTags: ['media'],
    };
  }
  return init;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Only Cloudflare tunnel failures are worth retrying: 52x/53x are generated
// by the edge itself when the tunnel has no connector (1033 -> 530) or the
// origin cannot be reached. Application 5xx responses (for example the
// upload endpoint's "Something went wrong storing that file.") must reach the
// client unchanged instead of being retried and masked by a 503.
function isRetryable(status) { return status >= 520 && status <= 539; }

async function proxyWithResilience(request, url, { media = false } = {}) {
  const hasBody = !['GET', 'HEAD'].includes(request.method);
  // The body stream can only be consumed once, so keep a clone for the retry.
  const retryCopy = hasBody ? request.clone() : null;

  for (let attempt = 0; attempt <= PROXY_RETRIES; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS);
    const attemptRequest = attempt === 0 ? request : retryCopy;
    let response;
    try {
      response = await fetch(upstreamUrl(url), buildProxyInit(attemptRequest, url, { media }));
    } catch {
      continue; // network error: retry, then degrade
    }
    if (media && (response.status === 200 || response.status === 206)) {
      // The visitor's copy should be cacheable too: this is what makes a
      // rewind or a second play free even without the edge chunk cache.
      const headers = new Headers(response.headers);
      // Never hold an HTML page (the watch page) in the media cache: it is
      // per-viewer HTML, not bytes. Caching it under the file URL would pin
      // an old player UI at the edge for a week and hand HTML to the video tag.
      if (/text\/html/i.test(headers.get('content-type') || '')) return response;
      if (!headers.has('cache-control') || /no-store|private/i.test(headers.get('cache-control') || '')) {
        headers.set('cache-control', `public, max-age=${MEDIA_EDGE_TTL_SECONDS}`);
      }
      if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
      headers.set('x-mewpocket-media', response.headers.get('cf-cache-status') || 'miss');
      return new Response(response.body, { status: response.status, headers });
    }
    if (!isRetryable(response.status)) {
      if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname) && response.status === 200) {
        cacheConfig(request, response);
      }
      return response;
    }
    await response.body?.cancel().catch(() => {});
  }

  // Degrade: stale cached config first, then a graceful plain-text 503.
  if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname)) {
    const stale = await caches.default.match(request).catch(() => null);
    if (stale) {
      const headers = new Headers(stale.headers);
      headers.set('X-MewPocket-Cache', 'stale');
      headers.set('Retry-After', '30');
      return new Response(stale.body, { status: 200, headers });
    }
  }
  const wantsJson = url.pathname.startsWith('/api/')
    || /application\/json/i.test(request.headers.get('Accept') || '');
  if (wantsJson) {
    return new Response(JSON.stringify({
      error: 'hub_restarting',
      message: 'The server is starting up. Please try again shortly.',
      retryAfter: 15,
    }), {
      status: 503,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Retry-After': '15',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  return new Response('The server is starting up. Please try again shortly.', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '30',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/* -------------------------- chunked media cache ------------------------- */

// One aligned chunk, from the edge cache when possible. Returns null when the
// origin cannot satisfy the chunk (404, 416, tunnel error) so the caller can
// fall back to a plain proxy rather than guessing.
async function loadChunk(key, index, inflight) {
  const cacheKey = chunkCacheKey(key, index);
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);

  const promise = (async () => {
    const start = index * CHUNK_BYTES;
    const end = start + CHUNK_BYTES - 1;
    const hit = await caches.default.match(new Request(cacheKey)).catch(() => null);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      const total = Number(hit.headers.get('x-chunk-total')) || 0;
      const expected = total > start ? Math.min(end + 1, total) - start : 0;
      if (total > 0 && expected > 0 && bytes.byteLength === expected) {
        return { bytes, total, contentType: hit.headers.get('content-type') || '', cached: true };
      }
      // Corrupt or short entry: fall through and fetch a fresh chunk.
    }

    const origin = upstreamUrl(new URL(key));
    let upstream;
    try {
      upstream = await fetch(origin, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          range: `bytes=${start}-${end}`,
          'user-agent': 'MewPocket-edge/1.0',
        },
      });
    } catch {
      return null;
    }
    if (upstream.status !== 200 && upstream.status !== 206) {
      await upstream.body?.cancel().catch(() => {});
      return null;
    }

    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (!bytes.byteLength) return null;

    // An origin that ignores Range answers 200 with the whole object. Those
    // bytes always start at offset 0, so they are only ever valid as chunk 0;
    // treating them as chunk N would splice the wrong bytes into a player.
    if (upstream.status === 200 && index !== 0) return null;
    let total;
    if (upstream.status === 200) {
      total = bytes.byteLength;
    } else {
      const rangeMatch = /^bytes (\d+)-(\d+)\/(\d+)\s*$/i.exec(upstream.headers.get('content-range') || '');
      if (!rangeMatch) return null;
      const rangeStart = Number(rangeMatch[1]);
      const rangeEnd = Number(rangeMatch[2]);
      total = Number(rangeMatch[3]);
      const expected = total > start ? Math.min(end + 1, total) - start : 0;
      // A short body or a different start offset must not be cached or served
      // as this chunk: the caller falls back to a plain proxied range instead.
      if (rangeStart !== start || expected <= 0
          || rangeEnd - rangeStart + 1 !== expected || bytes.byteLength !== expected) return null;
    }
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    if (!total || total > MAX_CHUNKED_BYTES) {
      // Out of subrequest budget: serve this chunk but do not keep it.
      return { bytes, total: total || bytes.byteLength, contentType, cached: false };
    }

    const stored = new Response(bytes, {
      status: 200,
      headers: {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
        'cache-control': `public, max-age=${MEDIA_EDGE_TTL_SECONDS}`,
        'x-chunk-total': String(total),
      },
    });
    ctxWaitFor(caches.default.put(new Request(chunkCacheKey(key, upstream.status === 200 ? 0 : index)), stored).catch(() => {}));
    return { bytes, total, contentType, cached: false };
  })();

  inflight.set(cacheKey, promise);
  return promise;
}

// Reassemble the requested slice out of aligned chunks. Every chunk is either
// a cache hit or a single origin range fetch, and chunks are pulled lazily as
// the player consumes the stream — so playback starts on the first chunk.
function chunkedBody(key, start, end, inflight) {
  let offset = start;
  return new ReadableStream({
    async pull(controller) {
      if (offset > end) { controller.close(); return; }
      const index = Math.floor(offset / CHUNK_BYTES);
      const chunk = await loadChunk(key, index, inflight);
      if (!chunk) { controller.error(new Error('chunk unavailable')); return; }
      const chunkStart = index * CHUNK_BYTES;
      const from = offset - chunkStart;
      const to = Math.min(chunk.bytes.byteLength, end - chunkStart + 1);
      if (to <= from) { controller.close(); return; }
      controller.enqueue(chunk.bytes.subarray(from, to));
      offset = chunkStart + to;
    },
  });
}

// Fire-and-forget warm of the chunks just after the playhead so the next seek
// (and the next viewer at this PoP) starts from cache.
function warmChunks(key, firstIndex, total, inflight) {
  const last = Math.min(
    Math.floor((total - 1) / CHUNK_BYTES),
    firstIndex + WARM_CHUNKS,
  );
  for (let index = firstIndex + 1; index <= last; index++) {
    ctxWaitFor(loadChunk(key, index, inflight).catch(() => {}));
  }
}

async function proxyMediaChunked(request, url, key) {
  const range = parseRange(request.headers.get('range'));
  if (!range) return proxyWithResilience(request, url, { media: true });

  const inflight = new Map();
  const probeIndex = range.start < 0 ? 0 : Math.floor(range.start / CHUNK_BYTES);
  const probe = await loadChunk(key, probeIndex, inflight);
  if (!probe) return proxyWithResilience(request, url, { media: true });

  const total = probe.total;
  if (!total || total > MAX_CHUNKED_BYTES) return proxyWithResilience(request, url, { media: true });

  const start = range.start < 0 ? Math.max(0, total + range.start) : range.start;
  const end = range.end === null ? total - 1 : Math.min(range.end, total - 1);
  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes' },
    });
  }

  const headers = new Headers();
  headers.set('content-type', probe.contentType || 'application/octet-stream');
  headers.set('accept-ranges', 'bytes');
  headers.set('content-range', `bytes ${start}-${end}/${total}`);
  headers.set('content-length', String(end - start + 1));
  headers.set('cache-control', `public, max-age=${MEDIA_EDGE_TTL_SECONDS}`);
  headers.set('x-mewpocket-media', probe.cached ? 'chunk-hit' : 'chunk-miss');

  warmChunks(key, probeIndex, total, inflight);

  if (start === 0 && end === total - 1 && probe.bytes.byteLength === total) {
    return new Response(probe.bytes, { status: 206, headers });
  }
  return new Response(chunkedBody(key, start, end, inflight), { status: 206, headers });
}

// Entry point for `/files/*` and `/i/*`.
async function proxyMedia(request, url) {
  if (!['GET', 'HEAD'].includes(request.method)) return proxyWithResilience(request, url, { media: true });
  const key = mediaKey(url);
  if (request.method === 'HEAD' || !/^bytes=/i.test(request.headers.get('range') || '')) {
    // No range: the plain proxy is right, and Cloudflare can store the whole
    // object itself when it is under the per-object cache limit.
    return proxyWithResilience(request, url, { media: true });
  }
  try {
    return await proxyMediaChunked(request, url, key);
  } catch {
    // Never let the cache layer be the reason a video will not play.
    return proxyWithResilience(request, url, { media: true });
  }
}

// Cache a successful /api/config at the edge under the incoming request URL
// (the same key cache.match uses during degradation). response.clone() tees
// the stream so the client-facing response keeps its body. Fire and forget:
// caching must never delay or break the response.
function cacheConfig(request, response) {
  try {
    // A fetched Response's headers are immutable, so build a new Response for
    // the cache entry (mutating clone.headers throws and silently disabled the
    // cache entirely).
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`);
    headers.delete('Set-Cookie');
    headers.delete('Vary');
    const cacheable = new Response(response.clone().body, { status: 200, headers });
    ctxWaitFor(caches.default.put(request, cacheable));
  } catch { /* non-fatal */ }
}

export default {
  async fetch(request, env, ctx) {
    _waitUntil = ctx && ctx.waitUntil ? ctx.waitUntil.bind(ctx) : null;
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Vault delivery is never cached at the edge: media tickets are bearer
    // tokens in the path and must not become a shared cache key.
    if (isVaultPath(path)) {
      return withOneTimeCacheReset(request, await proxyWithResilience(request, url));
    }

    // Media first: bytes are the whole point of the site and they must not
    // wait on the generic proxy path.
    if (isMediaPath(path) && env.MEDIA_EDGE_CACHE !== 'off') {
      // Opening a share link is a document navigation: let the origin answer
      // with its watch page (or a redirect for non-video files) untouched,
      // keeping its private/no-store headers. Only byte requests belong in
      // the media cache.
      if (isDocumentNavigation(request)) return withOneTimeCacheReset(request, await proxyWithResilience(request, url));
      return proxyMedia(request, url);
    }

    // HLS playlists & Discord HLS segments: add CORS and edge-cache hot .ts
    // segments / .m3u8 playlists so hls.js never hits CORS blocks and popular
    // videos are served straight from Cloudflare's edge.
    if (path.startsWith('/api/hls/') && ['GET', 'HEAD'].includes(request.method)) {
      const cacheableHls = path.includes('/discord/') && !url.searchParams.has('refresh');
      if (cacheableHls) {
        const hit = await caches.default.match(request).catch(() => null);
        if (hit) {
          const h = new Headers(hit.headers);
          h.set('Access-Control-Allow-Origin', '*');
          h.set('X-MewPocket-Cache', 'hit');
          return new Response(hit.body, { status: hit.status, headers: h });
        }
      }
      const upstream = await proxyWithResilience(request, url);
      const outHeaders = new Headers(upstream.headers);
      outHeaders.set('Access-Control-Allow-Origin', '*');
      const isSeg = path.endsWith('.ts');
      if (cacheableHls && isSeg && upstream.status === 307) {
        const loc = upstream.headers.get('location');
        if (loc) {
          try {
            const segRes = await fetch(loc, { method: request.method });
            if (segRes.status === 200) {
              const sh = new Headers(segRes.headers);
              sh.set('Access-Control-Allow-Origin', '*');
              sh.set('Cache-Control', 'public, max-age=3600');
              sh.set('Content-Type', 'video/mp2t');
              const cachedResp = new Response(segRes.body, { status: 200, headers: sh });
              ctx.waitUntil(caches.default.put(request, cachedResp.clone()).catch(() => {}));
              return cachedResp;
            }
          } catch { /* fall through to returning 307 redirect */ }
        }
      }
      const resp = new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      if (cacheableHls && upstream.status === 200) {
        ctx.waitUntil(caches.default.put(request, resp.clone()).catch(() => {}));
      }
      return resp;
    }

    if (isProxyPath(path)) {
      // /api/config is public, identical for everyone and already cached for
      // 60 s. Answer it from the edge cache when fresh: on the free plan every
      // proxied request costs a Worker request *and* a metadata-DB query, and
      // the app asks for this on every page load.
      if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname)) {
        const hit = await caches.default.match(request).catch(() => null);
        if (hit) {
          const headers = new Headers(hit.headers);
          headers.set('X-MewPocket-Cache', 'hit');
          return new Response(hit.body, { status: hit.status, headers });
        }
      }
      // Return the upstream response untouched: Set-Cookie, CSP, Range and
      // Cache-Control headers all belong to the backend that produced them.
      return withOneTimeCacheReset(request, await proxyWithResilience(request, url));
    }

    // Browsers request /favicon.ico even when the document declares SVG/PNG
    // icons; serve the real mark instead of a 404.
    if (path === '/favicon.ico') {
      const icon = await env.ASSETS.fetch(new URL('/assets/mewpocket-512.png', url.origin));
      if (icon.status === 200) return withCacheControl(icon, 'no-cache, no-transform');
    }

    // The bare account entry was lost in the migration; send it to sign-in
    // instead of rendering the SPA's not-found view with an HTTP 404.
    if (path === '/user' || path === '/user/') {
      return Response.redirect(new URL('/user/login.php', url.origin).toString(), 308);
    }

    if (isPagePath(path) && ['GET', 'HEAD'].includes(request.method)) {
      // Serve the SPA shell for the browser pages; app.js renders the page.
      const pageShell = await env.ASSETS.fetch(new URL('/index.html', url.origin));
      return withOneTimeCacheReset(request, withCacheControl(pageShell, 'no-cache, no-transform'));
    }

    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404 || !['GET', 'HEAD'].includes(request.method)) {
      return withAssetCacheHeaders(request, url, asset);
    }

    // SPA fallback: unknown browser routes render the app shell, exactly like
    // the Pages project did. This lives here rather than in
    // `not_found_handling` so that plain asset requests go straight from the
    // asset layer and never spend Workers request quota.
    const shell = await env.ASSETS.fetch(new URL('/index.html', url.origin));
    if (shell.status !== 200) return asset;
    const shellHeaders = new Headers(shell.headers);
    shellHeaders.set('Cache-Control', 'no-cache, no-transform');
    return withOneTimeCacheReset(request, new Response(request.method === 'HEAD' ? null : shell.body, {
      status: asset.status,
      headers: shellHeaders,
    }));
  },
};
