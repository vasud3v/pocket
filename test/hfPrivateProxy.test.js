'use strict';

// Private bucket, proxy delivery (HF_PRIVATE_DELIVERY=proxy).
//
// Redirect mode hands the browser a presigned URL. Proxy mode keeps the bytes
// on our origin and authenticates each upstream GET with a header-signed SigV4
// request, which is the path every S3 SDK uses. The fake gateway verifies that
// signature for real, so this test fails if the signing is wrong.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BUCKET_PORT = 0; // free port, assigned in before()
let BASE = '';
let BUCKET = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-hf-proxy-'));
const PROJECT = path.join(__dirname, '..');
const SIZE = 9 * 1024 * 1024;
const SECRET = 'test-secret-key';
const REGION = 'us-east-1';

let server;
let bucket;
let userhash = '';
const uploads = new Map();
const stored = new Map();
const seen = [];

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function xml(body) {
  return { 'Content-Type': 'application/xml', 'Access-Control-Allow-Origin': '*' };
}

// Verify the server's header-signed GET the same way S3 does.
function verifySignature(req, url) {
  const auth = req.headers.authorization || '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]+)$/.exec(auth);
  if (!match) return 'missing or malformed Authorization';
  const credential = match[1];
  const signedHeaders = match[2];
  const signature = match[3];
  const parts = credential.split('/');
  parts.shift(); // access key id
  const scope = parts.join('/');
  const [date, region, service] = parts;
  const names = signedHeaders.split(';');
  const canonicalHeaders = names
    .map(name => `${name}:${String(req.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const payloadHash = req.headers['x-amz-content-sha256'] || '';
  const canonicalRequest = [
    req.method,
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    req.headers['x-amz-date'],
    scope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, date), region), service), 'aws4_request');
  const expected = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return expected === signature ? null : `signature mismatch for ${url.pathname}`;
}

function startBucket() {
  return new Promise(resolve => {
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url, BUCKET);
      const uploadId = url.searchParams.get('uploadId');
      const partNumber = Number(url.searchParams.get('partNumber'));

      if (url.searchParams.has('uploads')) {
        const id = `upload-${uploads.size + 1}`;
        uploads.set(id, { key: url.pathname, parts: new Map(), bodies: new Map() });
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
          const bodies = [...state.bodies.entries()].sort((a, b) => a[0] - b[0]).map(([, body]) => body);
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
      if (req.method === 'GET' || req.method === 'HEAD') {
        const body = stored.get(url.pathname);
        if (!body) { res.writeHead(404); res.end(); return; }
        const problem = verifySignature(req, url);
        const entry = { path: url.pathname, error: problem || null };
        seen.push(entry);
        if (problem) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end(problem);
          return;
        }
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
          const start = Number(range[1]);
          const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
          const slice = body.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${body.length}`,
          });
          res.end(req.method === 'HEAD' ? undefined : slice);
          return;
        }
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
    id: 'private-proxy',
    namespace: 'test',
    bucket: 'mewpocket',
    accessKey: 'HFAKTESTKEY',
    secret: SECRET,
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
      HF_PRIVATE_DELIVERY: 'proxy',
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

let fileUrl;

test('prepares a private proxy upload and publishes it', async () => {
  const register = await fetch(`${BASE}/user/doregister.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'proxyuser', email: 'proxy@example.com', password: 'password123' }),
  });
  assert.equal(register.status, 201);
  const cookie = register.headers.getSetCookie().find(value => value.startsWith('userhash='));
  userhash = decodeURIComponent(cookie.split(';')[0].slice('userhash='.length));

  const init = await fetch(`${BASE}/api/hf/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      originalName: 'proxy.bin',
      mime: 'application/octet-stream',
      size: SIZE,
      userhash,
    }),
  });
  assert.equal(init.status, 201);
  const session = await init.json();

  for (const part of session.parts) {
    const start = (part.number - 1) * session.partSize;
    const end = Math.min(start + session.partSize, SIZE);
    const put = await fetch(part.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(end - start, 5),
    });
    assert.equal(put.status, 200);
  }

  const view = await (await fetch(`${BASE}/api/hf/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': session.token },
  })).json();
  const done = await fetch(`${BASE}/api/hf/uploads/${session.uploadId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Upload-Token': session.token },
    body: JSON.stringify({ parts: view.parts }),
  });
  assert.equal(done.status, 202);
  fileUrl = (await done.json()).url;
});

test('serves a private file through the origin with a signed GET', async () => {
  const res = await fetch(fileUrl, { redirect: 'manual' });
  assert.equal(res.status, 200, 'proxy mode must stream, not redirect');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.length, SIZE);
  assert.ok(body.every(byte => byte === 5), 'streamed bytes match the uploaded object');

  // The upstream request was header-signed and carried no presigned query.
  assert.ok(seen.every(entry => !entry.error), JSON.stringify(seen.filter(entry => entry.error)));
  assert.ok(seen.length >= 1);
});

test('range requests keep the signature valid', async () => {
  const res = await fetch(fileUrl, {
    headers: { Range: 'bytes=0-15' },
    redirect: 'manual',
  });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 0-15/${SIZE}`);
  assert.equal(Buffer.from(await res.arrayBuffer()).length, 16);
  assert.ok(seen.every(entry => !entry.error), 'signed Range header must verify');
});

test('HEAD is signed as HEAD and returns the size without a body', async () => {
  const res = await fetch(fileUrl, { method: 'HEAD', redirect: 'manual' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(SIZE));
  assert.equal((await res.arrayBuffer()).byteLength, 0);
  assert.ok(seen.every(entry => !entry.error), 'signed HEAD must verify');
});
