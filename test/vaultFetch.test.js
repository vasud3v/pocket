'use strict';

// Offline tests for the guarded ranged source fetch (Task 1.2). Local HTTP
// servers only; VAULT_ALLOW_PRIVATE is used just for the loopback fixtures.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { openVaultSource, sanitizeFilename } = require('../src/vault/fetch');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function close(server) {
  return new Promise(resolve => server.close(resolve));
}
function makeBody(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = i % 251;
  return buf;
}
function opts(port, extra = {}) {
  return { allowedPorts: [port], allowPrivate: true, idleMs: 300, totalMs: 5000, partSize: 256, concurrency: 4, ...extra };
}

test('ranged source returns metadata, first bytes, and later ranges', async () => {
  const body = makeBody(700);
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end(body); return; }
    const start = Number(m[1]); const end = Math.min(Number(m[2]), body.length - 1);
    res.writeHead(206, {
      'content-type': 'video/mp4', 'etag': '"v1"', 'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-disposition': 'attachment; filename="clip.mp4"',
    });
    res.end(body.subarray(start, end + 1));
  });
  const port = await listen(server);
  try {
    const src = await openVaultSource({ url: `http://127.0.0.1:${port}/file.mp4`, maxBytes: 10000, ...opts(port) });
    assert.equal(src.mode, 'ranged');
    assert.equal(src.totalSize, 700);
    assert.equal(src.mime, 'video/mp4');
    assert.equal(src.filename, 'clip.mp4');
    assert.deepEqual(src.first, body.subarray(0, 256));
    const second = await src.fetchRange(256, 511);
    assert.deepEqual(second, body.subarray(256, 512));
    const last = await src.fetchRange(512, 699);
    assert.deepEqual(last, body.subarray(512, 700));
    src.close();
  } finally { await close(server); }
});

test('source that ignores Range becomes a single stream', async () => {
  const body = makeBody(600);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  });
  const port = await listen(server);
  try {
    const src = await openVaultSource({ url: `http://127.0.0.1:${port}/x.bin`, maxBytes: 10000, ...opts(port) });
    assert.equal(src.mode, 'stream');
    const chunks = [];
    for await (const c of src.stream) chunks.push(c);
    assert.deepEqual(Buffer.concat(chunks), body);
    src.close();
  } finally { await close(server); }
});

test('private target is rejected when VAULT_ALLOW_PRIVATE is off', async () => {
  const prev = process.env.VAULT_ALLOW_PRIVATE;
  delete process.env.VAULT_ALLOW_PRIVATE;
  try {
    await assert.rejects(
      openVaultSource({ url: 'http://127.0.0.1:9/x', allowedPorts: [9], allowPrivate: undefined }),
      err => err.code === 'blocked_target'
    );
  } finally { if (prev !== undefined) process.env.VAULT_ALLOW_PRIVATE = prev; }
});

test('redirect chain over the cap throws blocked_target', async () => {
  const server = http.createServer((req, res) => {
    const n = Number((/\/r(\d+)/.exec(req.url) || [])[1] || 0);
    res.writeHead(302, { location: `/r${n + 1}` });
    res.end();
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      openVaultSource({ url: `http://127.0.0.1:${port}/r0`, maxBytes: 1000, ...opts(port, { maxRedirects: 3 }) }),
      err => err.code === 'blocked_target'
    );
  } finally { await close(server); }
});

test('redirect to a private metadata address is refused before any request', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      openVaultSource({ url: `http://127.0.0.1:${port}/a`, maxBytes: 1000, ...opts(port, { allowPrivate: false }) }),
      err => err.code === 'blocked_target'
    );
  } finally { await close(server); }
});

test('mixed DNS answer is rejected by the source guard', async () => {
  await assert.rejects(
    openVaultSource({
      url: 'https://mixed.example/file', maxBytes: 1000,
      resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }],
      allowPrivate: false,
    }),
    err => err.code === 'blocked_target'
  );
});

test('oversized Content-Length and chunked oversize both fail with too_large', async () => {
  const big = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 999999 });
    res.end('x');
  });
  const portBig = await listen(big);
  try {
    await assert.rejects(
      openVaultSource({ url: `http://127.0.0.1:${portBig}/big`, maxBytes: 1000, ...opts(portBig) }),
      err => err.code === 'too_large'
    );
  } finally { await close(big); }

  const chunked = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const chunk = Buffer.alloc(400, 1);
    let sent = 0;
    const tick = () => {
      if (sent >= 2000) { res.end(); return; }
      res.write(chunk); sent += chunk.length;
      setImmediate(tick);
    };
    tick();
  });
  const portChunk = await listen(chunked);
  try {
    const src = await openVaultSource({ url: `http://127.0.0.1:${portChunk}/chunked`, maxBytes: 1000, ...opts(portChunk) });
    await assert.rejects(async () => { for await (const _ of src.stream) { /* consume */ } }, err => err.code === 'too_large');
    src.close();
  } finally { await close(chunked); }
});

test('stalled source hits the idle timeout', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 10 });
    res.write('ab');
    // never end
  });
  const port = await listen(server);
  try {
    const src = await openVaultSource({ url: `http://127.0.0.1:${port}/slow`, maxBytes: 100, ...opts(port, { idleMs: 120, totalMs: 1000 }) });
    await assert.rejects(async () => { for await (const _ of src.stream) { /* consume */ } }, err => err.code === 'source_unavailable');
    src.close();
  } finally { await close(server); }
});

test('403 is terminal and 429/503 retry then succeed', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/forbidden') { res.writeHead(403); res.end(); return; }
    hits += 1;
    if (hits === 1) { res.writeHead(429, { 'retry-after': '0' }); res.end(); return; }
    if (hits === 2) { res.writeHead(503); res.end(); return; }
    const body = Buffer.from('hello world');
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': body.length });
    res.end(body);
  });
  const port = await listen(server);
  try {
    await assert.rejects(
      openVaultSource({ url: `http://127.0.0.1:${port}/forbidden`, maxBytes: 100, ...opts(port) }),
      err => err.code === 'source_denied'
    );
    const src = await openVaultSource({ url: `http://127.0.0.1:${port}/ok`, maxBytes: 100, ...opts(port) });
    const chunks = [];
    for await (const c of src.stream) chunks.push(c);
    assert.equal(Buffer.concat(chunks).toString(), 'hello world');
    assert.equal(hits, 3);
    src.close();
  } finally { await close(server); }
});

test('fetchRange rejects a changed validator or ignored range as integrity_error', async () => {
  let etag = '"v1"';
  let ignoreRange = false;
  const body = makeBody(600);
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!m || ignoreRange) { res.writeHead(200, { 'content-length': body.length, 'etag': etag }); res.end(body); return; }
    const start = Number(m[1]); const end = Math.min(Number(m[2]), body.length - 1);
    res.writeHead(206, {
      'etag': etag, 'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${body.length}`,
    });
    res.end(body.subarray(start, end + 1));
  });
  const port = await listen(server);
  try {
    const src = await openVaultSource({ url: `http://127.0.0.1:${port}/f`, maxBytes: 1000, ...opts(port) });
    assert.equal(src.mode, 'ranged');
    etag = '"v2"';
    await assert.rejects(src.fetchRange(256, 511), err => err.code === 'integrity_error');
    src.close();
    // Restart as a single stream over the same server.
    etag = '"v2"'; ignoreRange = true;
    const restarted = await openVaultSource({ url: `http://127.0.0.1:${port}/f`, maxBytes: 1000, ...opts(port, { forceStream: true }) });
    const chunks = [];
    for await (const c of restarted.stream) chunks.push(c);
    assert.deepEqual(Buffer.concat(chunks), body);
    restarted.close();
  } finally { await close(server); }
});

test('filenames are sanitized', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFilename('report-final.pdf'), 'report-final.pdf');
  assert.equal(sanitizeFilename('bad\r\nname.txt'), 'badname.txt');
  assert.equal(sanitizeFilename(''), 'vault-file');
});
