'use strict';

// The chunked upload protocol now accepts chunks in any order, so a client can
// keep several in flight and stop paying a round trip of idle time per chunk.
// That makes "which bytes do we actually have" the contract that matters:
// holes must never be treated as progress, and a hole must block completion.
const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../bootstrap'); // this checkout lives inside a folder named node_modules
const { addRange, contiguousBytes } = require('../src/uploadSessions');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-pipeline-'));
const PROJECT = path.join(__dirname, '..');

let server;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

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
      NODE_UPLOAD_SECRET: 'test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${BASE}/api/config`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await wait(100);
  }
  throw new Error('server did not start');
});

test.after(async () => {
  if (server) {
    server.kill();
    for (let i = 0; i < 50; i++) {
      if (server.exitCode !== null || server.signalCode) break;
      await wait(100);
    }
  }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows */ }
});

async function newSession(size) {
  const res = await fetch(`${BASE}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: 'pipeline.bin', mime: 'application/octet-stream', size }),
  });
  assert.equal(res.status, 201);
  return res.json();
}

function putChunk(session, offset, body) {
  return fetch(`${BASE}/api/uploads/${session.uploadId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Upload-Token': session.token,
      'X-Upload-Offset': String(offset),
    },
    body,
  });
}

const complete = session => fetch(`${BASE}/api/uploads/${session.uploadId}/complete`, {
  method: 'POST',
  headers: { 'X-Upload-Token': session.token },
});

test('range arithmetic merges overlaps and finds the first hole', () => {
  assert.deepEqual(addRange([], 0, 10), [[0, 10]]);
  assert.deepEqual(addRange([[0, 10]], 10, 20), [[0, 20]], 'touching ranges join');
  assert.deepEqual(addRange([[0, 10]], 20, 30), [[0, 10], [20, 30]], 'a gap stays a gap');
  assert.deepEqual(addRange([[0, 10], [20, 30]], 8, 22), [[0, 30]], 'an overlap bridges both');
  assert.deepEqual(addRange([[20, 30]], 0, 10), [[0, 10], [20, 30]], 'order does not matter');
  assert.equal(contiguousBytes([[0, 10], [20, 30]]), 10);
  assert.equal(contiguousBytes([[20, 30]]), 0);
  assert.equal(contiguousBytes([[0, 30]]), 30);
  assert.equal(contiguousBytes([[20, 30], [0, 10], [10, 20]]), 30, 'unsorted input still adds up');
});

test('chunks that arrive out of order are accepted but a hole is not progress', async () => {
  const session = await newSession(30);

  // Last chunk first - exactly what pipelining does.
  const tail = await putChunk(session, 20, 'CCCCCCCCCC');
  assert.equal(tail.status, 200);
  assert.equal((await tail.json()).received, 0, 'nothing is contiguous yet');

  const head = await putChunk(session, 0, 'AAAAAAAAAA');
  assert.equal((await head.json()).received, 10, 'the run from zero grew, not to 30');

  // Completion is refused while a byte in the middle is missing.
  const refused = await complete(session);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).received, 10);

  const middle = await putChunk(session, 10, 'BBBBBBBBBB');
  assert.equal((await middle.json()).complete, true, 'the gap closed the file');

  const done = await complete(session);
  assert.equal(done.status, 202);
});

test('re-sending a chunk is idempotent and does not corrupt the file', async () => {
  const session = await newSession(20);
  await putChunk(session, 0, 'aaaaaaaaaa');
  await putChunk(session, 10, 'bbbbbbbbbb');
  // A retry of the first chunk (the client does this after a timeout).
  const again = await putChunk(session, 0, 'aaaaaaaaaa');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).received, 20);

  const job = await (await complete(session)).json();
  let status;
  for (let i = 0; i < 60; i++) {
    status = await fetch(`${BASE}${job.status_url}`).then(r => r.json());
    if (status.status !== 'queued' && status.status !== 'uploading') break;
    await wait(100);
  }
  assert.equal(status.status, 'ready', status.error);
  const file = await fetch(status.url);
  assert.equal(await file.text(), 'aaaaaaaaaabbbbbbbbbb', 'the retry overwrote, it did not append');
});

test('a resume point is the first hole, not the file size', async () => {
  const session = await newSession(30);
  await putChunk(session, 0, 'one');
  await putChunk(session, 15, 'three');
  const probe = await fetch(`${BASE}/api/uploads/${session.uploadId}`, {
    headers: { 'X-Upload-Token': session.token },
  });
  const state = await probe.json();
  assert.equal(state.received, 3, 'a reload resumes at byte 3, not 18');
  assert.equal(state.complete, false);
});
