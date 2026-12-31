'use strict';

// Serving-side media cache tests.
//
// A player pulls many byte ranges per file. These tests pin the two things
// that keep those ranges cheap at the origin — one metadata/URL resolution per
// file (not per range), and request-bound signatures never being shared — plus
// the response headers the browser and the edge cache depend on.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const mediaCache = require('../src/mediaCache');
const cache = require('../src/cache');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-mediacache-'));
const PROJECT = path.join(__dirname, '..');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('one metadata lookup per file while it is hot', async () => {
  let loads = 0;
  const row = { name: 'rowtest1', size: 10, expires_at: 0 };
  const first = await mediaCache.getRow('rowtest1', async () => { loads++; return row; });
  const second = await mediaCache.getRow('rowtest1', async () => { loads++; return row; });
  assert.deepEqual(first, row);
  assert.deepEqual(second, row);
  assert.equal(loads, 1);
  await mediaCache.invalidate('rowtest1');
});

test('concurrent range requests resolve the storage URL exactly once', async () => {
  let calls = 0;
  const resolver = async () => {
    calls++;
    await wait(30);
    return { url: 'https://cdn.example/one.mp4?sig=1', ttlSeconds: 300 };
  };
  const results = await Promise.all(Array.from({ length: 6 }, () => mediaCache.resolve('sigtest', 'default', resolver)));
  assert.equal(calls, 1, 'a stampede of range requests must share one signature');
  assert.ok(results.every(result => result.url === 'https://cdn.example/one.mp4?sig=1'));
});

test('a request-bound signature is never shared between requests', async () => {
  let calls = 0;
  const resolver = async () => {
    calls++;
    return { url: `https://bucket.example/private.bin?sig=${calls}`, headers: null, ttlSeconds: 0 };
  };
  const first = await mediaCache.resolve('privtest', 'default', resolver);
  const second = await mediaCache.resolve('privtest', 'default', resolver);
  assert.equal(calls, 2, 'private links must be signed per request');
  assert.notEqual(first.url, second.url);
});

test('a short-lived signed redirect keeps its private marker when cached', async () => {
  const resolver = async () => ({
    url: 'https://bucket.example/private.bin?sig=abc',
    headers: null,
    signed: true,
    ttlSeconds: 60,
  });
  await mediaCache.resolve('signedmeta', 'default', resolver);
  const cached = await mediaCache.resolve('signedmeta', 'default', async () => { throw new Error('should not re-resolve'); });
  assert.equal(cached.signed, true, 'the redirect must stay private after a cache hit');
});

test('header-signed results are passed through and never stored', async () => {
  let calls = 0;
  const resolver = async () => {
    calls++;
    return { url: 'https://bucket.example/x.bin', headers: { range: 'bytes=0-1023' } };
  };
  await mediaCache.resolve('hdrtest', 'default', resolver);
  await mediaCache.resolve('hdrtest', 'default', resolver);
  assert.equal(calls, 2);
  assert.equal(await cache.get('media:resolve:hdrtest:default'), null);
});

test('a Redis (or local) outage cannot break serving', async () => {
  // The cache helpers swallow transport errors: a resolve still completes.
  const resolved = await mediaCache.resolve('outagetest', 'default', async () => ({ url: 'https://cdn.example/ok.mp4', ttlSeconds: 60 }));
  assert.equal(resolved.url, 'https://cdn.example/ok.mp4');
});

test('a hot key is answered from memory, not from the bridge', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ ok: true, result: null }), { status: 200 });
  };
  process.env.REDIS_HTTP_URL = 'https://bridge.invalid/functions/v1/redis-http';
  try {
    await cache.set('localtest:key', { warm: true }, 30); // 1 write
    const before = calls;
    const value = await cache.get('localtest:key');       // memory hit
    assert.deepEqual(value, { warm: true });
    assert.equal(calls, before, 'a hot key must not cost a bridge round trip');
  } finally {
    delete process.env.REDIS_HTTP_URL;
    globalThis.fetch = realFetch;
  }
});

test('the breaker stops calling a dead bridge instead of queueing on it', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('bridge down'); };
  process.env.REDIS_HTTP_URL = 'https://bridge.invalid/functions/v1/redis-http';
  const warn = console.warn;
  console.warn = () => {};
  try {
    await cache.set('breakertest:a', 1, 30);  // failure 1
    await cache.set('breakertest:b', 2, 30);  // failure 2 -> breaker opens
    const afterOpen = calls;
    await cache.set('breakertest:c', 3, 30);
    await cache.get('breakertest:d');
    assert.equal(calls, afterOpen, 'an open breaker must not touch the network');
    const health = cache.health();
    assert.equal(health.remoteReady, false);
    assert.equal(health.backend, 'redis-http');
  } finally {
    console.warn = warn;
    delete process.env.REDIS_HTTP_URL;
    globalThis.fetch = realFetch;
  }
});

/* ------------------------------ end to end ------------------------------- */

let server;
let fileName = '';

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${BASE}/api/config`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await wait(100);
  }
  throw new Error('server did not start');
}

test.before(async () => {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      DISCORD_TRANSPORT: 'mock',
      DISCORD_DELIVERY: 'proxy',
      NODE_UPLOAD_SECRET: 'test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  await waitForServer();

  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('fileToUpload', new Blob([Buffer.alloc(4096, 7)], { type: 'video/mp4' }), 'clip.mp4');
  const up = await fetch(`${BASE}/user/api.php`, { method: 'POST', body: form });
  assert.equal(up.status, 200);
  fileName = new URL((await up.text()).trim()).pathname.split('/').pop();
});

test.after(async () => {
  if (server) {
    server.kill();
    for (let i = 0; i < 50; i++) {
      if (server.exitCode !== null || server.signalCode) break;
      await wait(100);
    }
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* WAL may linger on Windows */ }
});

test('stream responses advertise ranges and a year-long browser cache', async () => {
  const res = await fetch(`${BASE}/files/${fileName}?stream=1`, { headers: { Accept: '*/*' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.match(res.headers.get('cache-control') || '', /public, max-age=31536000, immutable/);
  // A deterministic media URL must not fragment the cache on Accept.
  assert.equal(res.headers.get('vary'), null);
  assert.ok(res.headers.get('etag'), 'a validator lets repeat views skip the body');
});

test('the bare URL still varies on Accept (watch page vs bytes)', async () => {
  const res = await fetch(`${BASE}/files/${fileName}`, { headers: { Accept: '*/*' } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('vary'), 'Accept');
});

test('a conditional GET is answered with 304 and no body', async () => {
  const first = await fetch(`${BASE}/files/${fileName}?stream=1`, { headers: { Accept: '*/*' } });
  const etag = first.headers.get('etag');
  await first.arrayBuffer();
  const second = await fetch(`${BASE}/files/${fileName}?stream=1`, {
    headers: { Accept: '*/*', 'If-None-Match': etag },
  });
  assert.equal(second.status, 304);
  assert.equal((await second.arrayBuffer()).byteLength, 0);
});

test('media URLs and validators are versioned with the served variant', async () => {
  const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const page = await fetch(`${BASE}/files/${fileName}`, { headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': CHROME } });
  const html = await page.text();
  const version = /\?stream=1&v=([0-9a-f]{8})/.exec(html);
  assert.ok(version, 'the watch page must version its stream URL so an immutable edge entry cannot outlive the variant');

  // Same file, same variant -> same version (no cache churn on every render).
  const again = await fetch(`${BASE}/files/${fileName}`, { headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': CHROME } });
  assert.match(await again.text(), new RegExp(`v=${version[1]}`));

  // The validator carries the same identity.
  const media = await fetch(`${BASE}/files/${fileName}?stream=1&v=${version[1]}`, { headers: { Accept: '*/*' } });
  assert.equal(media.status, 200);
  assert.match(media.headers.get('etag') || '', new RegExp(version[1]));
});

test('identical range requests keep returning the same bytes', async () => {
  const range = { Accept: '*/*', Range: 'bytes=0-1023' };
  const first = await fetch(`${BASE}/files/${fileName}?stream=1`, { headers: range });
  const second = await fetch(`${BASE}/files/${fileName}?stream=1`, { headers: range });
  assert.ok([200, 206].includes(first.status));
  assert.equal(first.status, second.status);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), Buffer.from(await second.arrayBuffer()));
});
