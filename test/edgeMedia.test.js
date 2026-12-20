'use strict';

// Edge media cache tests (workers/mew-pocket-edge).
//
// A <video> element asks for `Range: bytes=0-`; Cloudflare never stores a 206
// below Enterprise, so the Worker reassembles ranges from aligned chunks it
// caches as plain 200 objects. These tests pin that behaviour: correct
// Content-Range/Content-Length on the first request, zero origin traffic on
// the next one, and a passthrough whenever the origin cannot do better.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKER_PATH = path.join(__dirname, '..', 'workers', 'mew-pocket-edge', 'index.js');

async function loadWorker() {
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  // The module is cached per URL, so append a nonce by re-encoding with a
  // comment; that keeps each test's fresh globals (fetch/caches) effective.
  const withNonce = `${source}\n// ${Math.random()}`;
  return (await import(`data:text/javascript;base64,${Buffer.from(withNonce).toString('base64')}` ?? moduleUrl)).default;
}

function fakeCaches() {
  const store = new Map();
  return {
    store,
    default: {
      async match(request) {
        const key = typeof request === 'string' ? request : request.url;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(request, response) {
        const key = typeof request === 'string' ? request : request.url;
        store.set(key, response.clone());
      },
      async delete(request) {
        const key = typeof request === 'string' ? request : request.url;
        return store.delete(key);
      },
    },
  };
}

// Minimal origin: serves `bytes` for a path, honouring Range like the Express
// media route does (206 + Content-Range, or 200 when the whole object fits).
function originServer(files, { ignoreRange = false, forceHtml = false } = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
    calls.push({
      url: url.toString(),
      range: headers.get('range'),
      cookie: headers.get('cookie'),
      accept: headers.get('accept'),
      cacheEverything: Boolean(init.cf && init.cf.cacheEverything),
    });
    const entry = files[url.pathname];
    if (!entry) return new Response('not found', { status: 404 });
    const range = ignoreRange ? null : /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') || '');
    // The Express origin answers HTML-accepting document requests with the
    // watch page, with private/no-store headers, and only watches bytes otherwise.
    const wantsHtml = String(headers.get('accept') || '').includes('text/html') && !range;
    if (entry.html && (forceHtml || wantsHtml)) {
      return new Response(entry.html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const file = entry.bytes;
    const total = file.length;
    if (!range) {
      return new Response(file, { status: 200, headers: { 'content-type': entry.type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable' } });
    }
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
    if (start >= total) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
    }
    return new Response(file.subarray(start, end + 1), {
      status: 206,
      headers: {
        'content-type': entry.type,
        'content-range': `bytes ${start}-${end}/${total}`,
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
      },
    });
  };
  return { fetchImpl, calls };
}

function makeFile(bytes, type = 'video/mp4') {
  const buffer = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 4096) buffer[i] = i % 251;
  return { bytes: buffer, type };
}

async function exercise({ files, request, env = {}, cache = fakeCaches(), originOptions = {} }) {
  const { fetchImpl, calls } = originServer(files, originOptions);
  const realFetch = globalThis.fetch;
  const realCaches = globalThis.caches;
  globalThis.fetch = fetchImpl;
  globalThis.caches = cache;
  const pending = [];
  try {
    const worker = await loadWorker();
    const response = await worker.fetch(request, { MEDIA_EDGE_CACHE: 'on', ASSETS: { fetch: async () => new Response('asset', { status: 200 }) }, ...env }, {
      waitUntil: promise => pending.push(promise),
    });
    await Promise.allSettled(pending);
    const body = new Uint8Array(await response.arrayBuffer());
    return { response, body, calls, cache };
  } finally {
    globalThis.fetch = realFetch;
    globalThis.caches = realCaches;
  }
}

const MIB = 1024 * 1024;

test('a range request is reassembled from aligned chunks with exact headers', async () => {
  const file = makeFile(10 * MIB);
  const { response, body, calls } = await exercise({
    files: { '/files/clip.mp4': file },
    request: new Request('https://mew-pocket.de5.net/files/clip.mp4', { headers: { range: 'bytes=0-' } }),
  });

  assert.equal(response.status, 206);
  assert.equal(body.byteLength, 10 * MIB);
  assert.equal(response.headers.get('content-range'), `bytes 0-${10 * MIB - 1}/${10 * MIB}`);
  assert.equal(response.headers.get('content-length'), String(10 * MIB));
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('x-mewpocket-media'), 'chunk-miss');
  // Bytes match the origin exactly, chunk boundary seams included.
  assert.deepEqual(Buffer.from(body), file.bytes);
  // One probe + warm chunks, never the whole file at once.
  assert.ok(calls.length <= 4, `expected a few origin range fetches, got ${calls.length}`);
  assert.ok(calls.every(call => call.range && call.range.startsWith('bytes=')));
});

test('a second viewer is served from the edge cache with no origin traffic', async () => {
  const file = makeFile(9 * MIB);
  const files = { '/files/warm.mp4': file };

  const sharedCache = fakeCaches();
  const first = await exercise({
    files,
    cache: sharedCache,
    request: new Request('https://mew-pocket.de5.net/files/warm.mp4', { headers: { range: 'bytes=0-' } }),
  });
  assert.equal(first.response.status, 206);

  // A different player, a different range, cache-busting query noise.
  const second = await exercise({
    files,
    cache: sharedCache,
    request: new Request('https://mew-pocket.de5.net/files/warm.mp4?_=1712345678&utm_source=chat', {
      headers: { range: 'bytes=1048576-' },
    }),
  });

  assert.equal(second.response.status, 206);
  assert.equal(second.calls.length, 0, 'cached chunks must not touch the origin');
  assert.equal(second.response.headers.get('x-mewpocket-media'), 'chunk-hit');
  assert.equal(second.response.headers.get('content-range'), `bytes ${MIB}-${9 * MIB - 1}/${9 * MIB}`);
  assert.deepEqual(Buffer.from(second.body), file.bytes.subarray(MIB));
});

test('suffix ranges resolve against the real object size', async () => {
  const file = makeFile(6 * MIB);
  const { response, body } = await exercise({
    files: { '/files/tail.mp4': file },
    request: new Request('https://mew-pocket.de5.net/files/tail.mp4', { headers: { range: 'bytes=-1024' } }),
  });
  assert.equal(response.status, 206);
  assert.equal(body.byteLength, 1024);
  assert.equal(response.headers.get('content-range'), `bytes ${6 * MIB - 1024}-${6 * MIB - 1}/${6 * MIB}`);
  assert.deepEqual(Buffer.from(body), file.bytes.subarray(6 * MIB - 1024));
});

test('requests without a range, and HEAD, stay on the plain proxy', async () => {
  const file = makeFile(2 * MIB);
  for (const request of [
    new Request('https://mew-pocket.de5.net/files/full.mp4'),
    new Request('https://mew-pocket.de5.net/files/full.mp4', { method: 'HEAD' }),
  ]) {
    const { response } = await exercise({ files: { '/files/full.mp4': file }, request });
    assert.ok([200, 206].includes(response.status));
  }
});

test('cookies are stripped from media subrequests so responses stay cacheable', async () => {
  const file = makeFile(1 * MIB);
  const { calls } = await exercise({
    files: { '/files/cookie.mp4': file },
    request: new Request('https://mew-pocket.de5.net/files/cookie.mp4', {
      headers: { range: 'bytes=0-', cookie: 'session=secret' },
    }),
  });
  assert.ok(calls.length > 0);
  assert.ok(calls.every(call => !call.cookie), 'no cookie may reach the origin for media');
});

test('a missing file falls back to the origin status instead of inventing bytes', async () => {
  const { response } = await exercise({
    files: {},
    request: new Request('https://mew-pocket.de5.net/files/gone.mp4', { headers: { range: 'bytes=0-' } }),
  });
  assert.equal(response.status, 404);
});

test('an origin that ignores Range never splices the wrong bytes', async () => {
  const file = makeFile(6 * MIB);
  const { response, body } = await exercise({
    files: { '/files/norange.mp4': file },
    originOptions: { ignoreRange: true },
    request: new Request('https://mew-pocket.de5.net/files/norange.mp4', { headers: { range: 'bytes=1048576-' } }),
  });
  // Either the whole object comes back (200) or a correct 206 slice of it.
  assert.ok([200, 206].includes(response.status));
  if (response.status === 206) {
    assert.deepEqual(Buffer.from(body), file.bytes.subarray(MIB));
  } else {
    assert.deepEqual(Buffer.from(body), file.bytes);
  }
});

test('a browser navigation to a share link reaches the watch page, not the media cache', async () => {
  const file = makeFile(2 * MIB);
  const watchPage = '<!doctype html><title>Watch</title><script src="/timeline.js?v=8"></script>';
  for (const headers of [
    { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'sec-fetch-dest': 'document' },
    { accept: 'text/html' },
  ]) {
    const { response, body, calls, cache } = await exercise({
      files: { '/files/clip.mp4': { bytes: file.bytes, type: file.type, html: watchPage } },
      request: new Request('https://mew-pocket.de5.net/files/clip.mp4', { headers: { ...headers, cookie: 'sid=1' } }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    assert.equal(response.headers.get('cache-control'), 'private, no-store', 'origin page headers must survive');
    assert.equal(Buffer.from(body).toString(), watchPage);
    assert.equal(cache.store.size, 0, 'an HTML page must never be stored in the media cache');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cacheEverything, false, 'document subrequests must not force zone caching');
    assert.ok(String(calls[0].accept).includes('text/html'));
    assert.equal(calls[0].cookie, 'sid=1', 'non-media proxy keeps cookies like the normal proxy path');
  }
});

test('HTML responses carry a one-time Clear-Site-Data cache reset', async () => {
  const file = makeFile(1 * MIB);
  const watchPage = '<!doctype html><title>Watch</title>';
  const files = { '/files/reset.mp4': { bytes: file.bytes, type: file.type, html: watchPage } };

  const first = await exercise({
    files,
    request: new Request('https://mew-pocket.de5.net/files/reset.mp4', { headers: { accept: 'text/html' } }),
  });
  assert.equal(first.response.headers.get('clear-site-data'), '"cache"');
  assert.match(first.response.headers.get('set-cookie') || '', /mwp_cc=2/);
  assert.equal(Buffer.from(first.body).toString(), watchPage);

  // The reset cookie makes it a one-time event per browser.
  const second = await exercise({
    files,
    request: new Request('https://mew-pocket.de5.net/files/reset.mp4', {
      headers: { accept: 'text/html', cookie: 'theme=dark; mwp_cc=2' },
    }),
  });
  assert.equal(second.response.headers.get('clear-site-data'), null);
  assert.equal(second.response.headers.get('set-cookie'), null);
  assert.equal(Buffer.from(second.body).toString(), watchPage);
});

test('the SPA shell carries the same one-time cache reset', async () => {
  const page = await exercise({
    files: {},
    env: {
      ASSETS: {
        fetch: async () => new Response('<!doctype html><title>MewPocket</title>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      },
    },
    request: new Request('https://mew-pocket.de5.net/'),
  });
  assert.equal(page.response.status, 200);
  assert.equal(page.response.headers.get('clear-site-data'), '"cache"');
  assert.match(page.response.headers.get('set-cookie') || '', /mwp_cc=2/);
});

test('an HTML response to the media path is passed through, never cached as media', async () => {
  const file = makeFile(1 * MIB);
  const watchPage = '<!doctype html><title>Watch</title>';
  const { response, body, cache } = await exercise({
    files: { '/files/page.mp4': { bytes: file.bytes, type: file.type, html: watchPage } },
    originOptions: { forceHtml: true },
    request: new Request('https://mew-pocket.de5.net/files/page.mp4'),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-mewpocket-media'), null);
  assert.equal(Buffer.from(body).toString(), watchPage);
  assert.equal(cache.store.size, 0);
});

test('MEDIA_EDGE_CACHE=off restores the plain proxy path', async () => {
  const file = makeFile(5 * MIB);
  const { response, calls, cache } = await exercise({
    files: { '/files/off.mp4': file },
    request: new Request('https://mew-pocket.de5.net/files/off.mp4', { headers: { range: 'bytes=0-' } }),
    env: { MEDIA_EDGE_CACHE: 'off' },
  });
  assert.equal(response.status, 206);
  assert.equal(cache.store.size, 0, 'no chunks stored when the cache is off');
  // The passthrough forwards the client range verbatim.
  assert.ok(calls.some(call => call.range === 'bytes=0-'));
});
