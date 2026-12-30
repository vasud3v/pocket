'use strict';

// End-to-end test of the large-upload path against a fake S3 gateway.
//
// This exercises the real server, real SigV4 signing, real SQLite metadata and
// the real /files/:name redirect. Only the bucket is faked, so the test needs
// no Hugging Face account and no network access.

const test = require('node:test');
const { freePort } = require('./freePort');
const { uploadOrigins } = require('../src/csp');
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
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-hf-'));
const PROJECT = path.join(__dirname, '..');
const TWENTY_SIX_MB = 26 * 1024 * 1024;

let server;
let bucket;
let userhash = '';
const uploads = new Map(); // uploadId -> { parts: Map<number, {size, etag}> }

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
      const isInitiate = url.searchParams.has('uploads');

      if (isInitiate) {
        const id = `upload-${uploads.size + 1}`;
        uploads.set(id, { parts: new Map() });
        res.writeHead(200, xml());
        res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }
      if (req.method === 'PUT' && uploadId && partNumber) {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const size = Buffer.concat(chunks).length;
          const state = uploads.get(uploadId);
          if (!state) { res.writeHead(404); res.end(); return; }
          state.parts.set(partNumber, { size, etag: `etag-${partNumber}` });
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

function initBody(size, extra = {}) {
  return JSON.stringify({
    originalName: extra.originalName || 'movie.bin',
    mime: extra.mime || 'application/octet-stream',
    size,
    userhash,
    ...extra,
  });
}

test.before(async () => {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  BUCKET_PORT = await freePort();
  BUCKET = `http://127.0.0.1:${BUCKET_PORT}`;
  bucket = await startBucket();
  const accounts = [{
    id: 'test-account',
    namespace: 'test',
    bucket: 'mewpocket',
    accessKey: 'HFAKTESTKEY',
    secret: 'test-secret-key',
    endpoint: BUCKET,
    quotaBytes: 10 * 1024 ** 3,
    visibility: 'public',
    publicBase: 'https://huggingface.co/buckets',
  }, {
    // A second bucket with the opposite policy: this is what makes the storage
    // choice selectable instead of a server-wide constant.
    id: 'test-account-private',
    namespace: 'testprivate',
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
      HF_BUCKET: 'mewpocket',
      HF_PART_SIZE: String(8 * 1024 * 1024),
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

test('config advertises the large-upload path', async () => {
  const cfg = await (await fetch(`${BASE}/api/config`)).json();
  assert.equal(cfg.largeUploads, true);
  assert.equal(cfg.maxFileSize, 20 * 1024 * 1024);
  assert.equal(cfg.maxUploadSize, 2 * 1024 ** 3);
  assert.equal(cfg.largeUploadRequiresAccount, true);
});

test('config states the storage split: Discord below 20 MiB, bucket above', async () => {
  const res = await fetch(`${BASE}/api/config`);
  const cfg = await res.json();
  assert.equal(cfg.routing.discordMaxBytes, 20 * 1024 * 1024);
  assert.equal(cfg.routing.largeMinBytes, 20 * 1024 * 1024 + 1);
  assert.equal(cfg.routing.largeEnabled, true);
  assert.deepEqual(cfg.routing.visibilities, ['private', 'public']);
  assert.equal(cfg.routing.defaultVisibility, 'public');
  assert.equal(cfg.routing.visibilitySelectable, true);
  assert.deepEqual(cfg.largeUploadVisibility.options, ['private', 'public']);
});

test('anonymous uploads above the Discord limit are refused', async () => {
  const saved = userhash;
  userhash = '';
  const res = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(TWENTY_SIX_MB),
  });
  assert.equal(res.status, 401);
  assert.match(await res.text(), /need an account/i);
  userhash = saved;
});

test('the Discord endpoint points oversized files at the bucket path', async () => {
  const form = new FormData();
  // Comfortably over the 20 MiB Discord ceiling (multer rejects at the limit).
  form.append('reqtype', 'fileupload');
  form.append('fileToUpload', new Blob([Buffer.alloc(21 * 1024 * 1024, 1)], { type: 'video/mp4' }), 'big.mp4');
  form.append('userhash', userhash);
  const res = await fetch(`${BASE}/user/api.php`, { method: 'POST', body: form });
  assert.equal(res.status, 413);
  // Machine-readable routing hint for clients that retry on the large path.
  assert.equal(res.headers.get('x-upload-target'), 'large');
  assert.match(await res.text(), /larger files|20/i);
});

test('registers an account for the large path', async () => {
  const res = await fetch(`${BASE}/user/doregister.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'largeuser', email: 'large@example.com', password: 'password123' }),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.getSetCookie().find(value => value.startsWith('userhash='));
  assert.ok(cookie, 'userhash cookie is set');
  userhash = decodeURIComponent(cookie.split(';')[0].slice('userhash='.length));
});

test('rejects oversized and blocked uploads', async () => {
  const tooBig = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(2.1 * 1024 ** 3),
  });
  assert.equal(tooBig.status, 413);

  const blocked = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(TWENTY_SIX_MB, { originalName: 'virus.exe' }),
  });
  assert.equal(blocked.status, 403);
});

let session;

test('a requested private bucket is honoured, an unknown one is refused', async () => {
  const bad = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...JSON.parse(initBody(TWENTY_SIX_MB)), visibility: 'secret-squirrel' }),
  });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /private or public/i);

  const res = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...JSON.parse(initBody(TWENTY_SIX_MB)), visibility: 'private' }),
  });
  assert.equal(res.status, 201);
  const started = await res.json();
  assert.equal(started.visibility, 'private');
  assert.equal(started.storage, 'hf');
  // The signing account responded, so the upload really is on the private one.
  assert.match(started.parts[0].url, /X-Amz-Signature=/);

  // Release the reservation (exercises the abort path).
  const aborted = await fetch(`${BASE}/api/hf/uploads/${started.uploadId}`, {
    method: 'DELETE',
    headers: { 'X-Upload-Token': started.token },
  });
  assert.ok([200, 204].includes(aborted.status), `abort answered ${aborted.status}`);
});

test('no visibility requested falls back to the configured default', async () => {
  const res = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(TWENTY_SIX_MB),
  });
  assert.equal(res.status, 201);
  const started = await res.json();
  assert.equal(started.visibility, 'public');
  await fetch(`${BASE}/api/hf/uploads/${started.uploadId}`, {
    method: 'DELETE',
    headers: { 'X-Upload-Token': started.token },
  }).catch(() => {});
});

test('starts a multipart upload with signed part URLs', async () => {
  const res = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(TWENTY_SIX_MB),
  });
  assert.equal(res.status, 201);
  session = await res.json();
  assert.ok(session.token);
  assert.equal(session.size, TWENTY_SIX_MB);
  assert.equal(session.partCount, Math.ceil(TWENTY_SIX_MB / session.partSize));
  assert.equal(session.parts.length, session.partCount);
  // The bucket port is ephemeral now, so the origin is built from it.
  assert.match(session.parts[0].url, new RegExp(`^http://127\\.0\\.0\\.1:${BUCKET_PORT}/mewpocket/f/[a-f0-9]{2}/[a-f0-9]{2}/`));
  assert.match(session.parts[0].url, /X-Amz-Signature=[a-f0-9]{64}/);
});

test('resume status reports received parts and can re-sign URLs', async () => {
  const empty = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': session.token },
  });
  assert.equal(empty.status, 200);
  const before = await empty.json();
  assert.equal(before.received, 0);
  assert.equal(before.partCount, session.partCount);

  const resigned = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}/parts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
    body: JSON.stringify({ numbers: [1, 2, 999] }),
  });
  assert.equal(resigned.status, 200);
  const data = await resigned.json();
  assert.equal(data.parts.length, 2, 'out-of-range part numbers are ignored');
});

test('large-upload CSP origins derive from namespace or explicit endpoint', () => {
  assert.deepEqual(uploadOrigins([{ namespace: 'mewpocket' }]), ['https://mewpocket.s3.hf.co']);
  assert.deepEqual(uploadOrigins([{ endpoint: 'https://s3.example.com:9000/' }]), ['https://s3.example.com:9000']);
  assert.deepEqual(uploadOrigins([{ namespace: 'a' }, { namespace: 'a' }, null]), ['https://a.s3.hf.co']);
});

test('page CSP allows direct part uploads to the configured bucket origin', async () => {
  const res = await fetch(`${BASE}/user/index.php`);
  const csp = res.headers.get('content-security-policy') || '';
  const escaped = BUCKET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, new RegExp(`connect-src[^;]*${escaped}`));
});

test('uploads parts directly to the bucket and completes the file', async () => {
  for (const part of session.parts) {
    const start = (part.number - 1) * session.partSize;
    const end = Math.min(start + session.partSize, TWENTY_SIX_MB);
    const body = Buffer.alloc(end - start, 7);
    const put = await fetch(part.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    });
    assert.equal(put.status, 200);
  }

  const status = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': session.token },
  });
  const view = await status.json();
  assert.equal(view.received, TWENTY_SIX_MB);

  const done = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
    body: JSON.stringify({ parts: view.parts }),
  });
  assert.equal(done.status, 202);
  const result = await done.json();
  assert.match(result.url, new RegExp(`^${BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/files/[a-z0-9]+\\.[a-z0-9]+$`));
  session.url = result.url;
  session.name = result.name;
});

test('completed upload redirects downloads to the bucket CDN', async () => {
  const res = await fetch(session.url, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const location = res.headers.get('location');
  assert.match(location, /^https:\/\/huggingface\.co\/buckets\/test\/mewpocket\/resolve\/f\//);
});

test('completion is idempotent', async () => {
  const again = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
    body: JSON.stringify({ parts: [] }),
  });
  assert.equal(again.status, 202);
  const data = await again.json();
  assert.equal(data.url, session.url);
});

test('additional large uploads are allowed with no per-user quota', async () => {
  const res = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: initBody(TWENTY_SIX_MB, { originalName: 'second.bin' }),
  });
  assert.equal(res.status, 201);
  const extra = await res.json();
  assert.ok(extra.uploadId);
  await fetch(`${BASE}/api/hf/uploads/${extra.uploadId}`, {
    method: 'DELETE',
    headers: { 'X-Upload-Token': extra.token },
  }).catch(() => {});
});

test('a tampered token is rejected', async () => {
  const forged = `${session.token.split('.')[0]}.${'a'.repeat(43)}`;
  const res = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': forged },
  });
  assert.equal(res.status, 401);
});
