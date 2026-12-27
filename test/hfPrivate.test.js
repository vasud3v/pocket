'use strict';

// Private-bucket variant of the large-upload path.
//
// Public buckets redirect /files/:name to a stable CDN URL. Private buckets
// must instead redirect to a fresh presigned GET every time, or the link would
// either leak a permanent credential or stop working. This boots the real
// server against a fake S3 gateway with visibility=private and checks that the
// download redirect is signed, scoped to the object, and actually serves bytes.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BUCKET_PORT = 0; // free port, assigned in before()
let BASE = '';
let BUCKET = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-hf-private-'));
const PROJECT = path.join(__dirname, '..');
const SIZE = 26 * 1024 * 1024;

let server;
let bucket;
let userhash = '';
const uploads = new Map();
const stored = new Map(); // key -> Buffer

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function xml(body) {
  return { 'Content-Type': 'application/xml', 'Access-Control-Allow-Origin': '*' };
}

function startBucket() {
  return new Promise(resolve => {
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url, BUCKET);
      const uploadId = url.searchParams.get('uploadId');
      const partNumber = Number(url.searchParams.get('partNumber'));

      if (url.searchParams.has('uploads')) {
        const id = `upload-${uploads.size + 1}`;
        uploads.set(id, { key: url.pathname, parts: new Map() });
        res.writeHead(200, xml());
        res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }
      if (req.method === 'PUT' && uploadId && partNumber) {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          const state = uploads.get(uploadId);
          if (!state) { res.writeHead(404); res.end(); return; }
          state.parts.set(partNumber, { size: body.length, etag: `etag-${partNumber}` });
          state.bodies = state.bodies || new Map();
          state.bodies.set(partNumber, body);
          res.writeHead(200, { ETag: `"etag-${partNumber}"`, 'Access-Control-Allow-Origin': '*' });
          res.end();
        });
        return;
      }
      if (req.method === 'GET' && uploadId) {
        const state = uploads.get(uploadId);
        if (!state) { res.writeHead(404, xml()); res.end('<Error><Code>NoSuchUpload</Code></Error>'); return; }
        const parts = [...state.parts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([number, part]) => `<Part><PartNumber>${number}</PartNumber><Size>${part.size}</Size><ETag>"${part.etag}"</ETag></Part>`)
          .join('');
        res.writeHead(200, xml());
        res.end(`<ListPartsResult><IsTruncated>false</IsTruncated>${parts}</ListPartsResult>`);
        return;
      }
      if (req.method === 'POST' && uploadId) {
        const state = uploads.get(uploadId);
        if (state) {
          // The S3 part size limit means the last part is whatever is left;
          // the fake simply concatenates what it was given.
          const bodies = [...(state.bodies || new Map()).entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, body]) => body);
          stored.set(state.key, Buffer.concat(bodies));
        }
        res.writeHead(200, xml());
        res.end('<CompleteMultipartUploadResult><ETag>"final-etag"</ETag></CompleteMultipartUploadResult>');
        return;
      }
      if (req.method === 'DELETE') {
        if (uploadId) uploads.delete(uploadId);
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }
      // Presigned GET of a completed object.
      if (req.method === 'GET' || req.method === 'HEAD') {
        const body = stored.get(url.pathname);
        if (!body) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      res.writeHead(400);
      res.end();
    });
    fake.listen(BUCKET_PORT, '127.0.0.1', () => resolve(fake));
  });
}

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
  BUCKET_PORT = await freePort();
  BUCKET = `http://127.0.0.1:${BUCKET_PORT}`;
  bucket = await startBucket();
  const accounts = [{
    id: 'private-account',
    namespace: 'test',
    bucket: 'mewpocket',
    accessKey: 'HFAKTESTKEY',
    secret: 'test-secret-key',
    endpoint: BUCKET,
    quotaBytes: 10 * 1024 ** 3,
    visibility: 'private',
    publicBase: 'https://huggingface.co/buckets',
  }];
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      DISCORD_TRANSPORT: 'mock',
      NODE_UPLOAD_SECRET: 'test-secret',
      HF_ACCOUNTS: JSON.stringify(accounts),
      HF_PART_SIZE: String(8 * 1024 * 1024),
      HF_PRIVATE_DELIVERY: 'redirect',
      HF_PRESIGN_TTL: '3600',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  await waitForServer();
});

test.after(async () => {
  if (server) {
    server.kill();
    for (let i = 0; i < 50; i++) {
      if (server.exitCode !== null || server.signalCode) break;
      await wait(100);
    }
  }
  if (bucket) await new Promise(resolve => bucket.close(resolve));
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* WAL file may linger briefly on Windows */ }
});

test('registers an account for the private large path', async () => {
  const res = await fetch(`${BASE}/user/doregister.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'privateuser', email: 'private@example.com', password: 'password123' }),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.getSetCookie().find(value => value.startsWith('userhash='));
  assert.ok(cookie);
  userhash = decodeURIComponent(cookie.split(';')[0].slice('userhash='.length));
});

let session;
let fileUrl;

test('uploads a private object through presigned part URLs', async () => {
  const init = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      originalName: 'secret.bin',
      mime: 'application/octet-stream',
      size: SIZE,
      userhash,
    }),
  });
  assert.equal(init.status, 201);
  session = await init.json();

  for (const part of session.parts) {
    const start = (part.number - 1) * session.partSize;
    const end = Math.min(start + session.partSize, SIZE);
    const put = await fetch(part.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(end - start, 9),
    });
    assert.equal(put.status, 200);
  }

  const status = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': session.token },
  });
  const view = await status.json();
  assert.equal(view.received, SIZE);

  const done = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
    body: JSON.stringify({ parts: view.parts }),
  });
  assert.equal(done.status, 202);
  const result = await done.json();
  fileUrl = result.url;
  assert.match(fileUrl, /\/files\/[a-z0-9]+\.[a-z0-9]+$/);
});

test('a private file redirects to a browser-cached signed bucket URL', async () => {
  const res = await fetch(fileUrl, { redirect: 'manual' });
  assert.equal(res.status, 302);
  // private = never held at a shared edge; max-age lets a player's Range
  // requests reuse one signature instead of re-entering the origin per range.
  assert.equal(res.headers.get('cache-control'), 'private, max-age=300');
  const location = res.headers.get('location');
  // Never the anonymous huggingface.co/buckets path: that returns 401/404 for
  // a private bucket and would leak the object name to an unauthenticated CDN.
  assert.ok(!location.includes('huggingface.co/buckets'), location);
  const signed = new URL(location);
  assert.equal(signed.origin, BUCKET);
  assert.match(signed.pathname, /^\/mewpocket\/f\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{24}\.bin$/);
  assert.match(signed.searchParams.get('X-Amz-Signature') || '', /^[a-f0-9]{64}$/);
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '3600');

  // The signed URL is the download, and it is object-scoped.
  const body = await fetch(location);
  assert.equal(body.status, 200);
  assert.equal((await body.arrayBuffer()).byteLength, SIZE);
});

test('GET range redirects share one signature, HEAD gets its own', async () => {
  const first = await fetch(fileUrl, { redirect: 'manual' });
  const second = await fetch(fileUrl, { redirect: 'manual' });
  const a = first.headers.get('location');
  const b = second.headers.get('location');
  assert.equal(a, b, 'range requests reuse the same short-lived browser signature');
  assert.ok(a.includes('X-Amz-Signature='));

  // S3 presigned URLs sign the HTTP method. A HEAD must never be redirected
  // to a GET signature (the CDN would answer 403), and must not be cached.
  const head = await fetch(fileUrl, { method: 'HEAD', redirect: 'manual' });
  assert.equal(head.status, 302);
  assert.equal(head.headers.get('cache-control'), 'private, no-store');
  assert.notEqual(head.headers.get('location'), a, 'HEAD has its own signature');
});
