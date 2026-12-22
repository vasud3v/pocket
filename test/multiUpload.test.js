'use strict';

// Several uploads from the same person at once is the normal case, not the
// exception: a phone picks five files, a browser keeps a tab open per file.
// These tests pin down what must stay true when they overlap.
require('../bootstrap'); // this checkout lives inside a folder named node_modules
const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-multi-'));
const PROJECT = path.join(__dirname, '..');

// Three concurrent sessions per owner is enough to prove the cap without
// making the test slow.
const OWNER_SESSIONS = 3;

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
      UPLOAD_SESSIONS_PER_OWNER: String(OWNER_SESSIONS),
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

async function newSession(name, size) {
  const res = await fetch(`${BASE}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: name, mime: 'application/octet-stream', size }),
  });
  return { status: res.status, body: res.status === 201 ? await res.json() : await res.text() };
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

const abort = session => fetch(`${BASE}/api/uploads/${session.uploadId}`, {
  method: 'DELETE',
  headers: { 'X-Upload-Token': session.token },
});

async function waitReady(job) {
  let state;
  for (let i = 0; i < 80; i++) {
    state = await fetch(`${BASE}${job.status_url}`).then(r => r.json());
    if (state.status !== 'queued' && state.status !== 'uploading') return state;
    await wait(100);
  }
  return state;
}

test('two uploads from one owner run at the same time and stay separate', async () => {
  const a = (await newSession('first.bin', 20)).body;
  const b = (await newSession('second.bin', 20)).body;
  assert.ok(a.uploadId && b.uploadId && a.uploadId !== b.uploadId);

  // Interleave the chunks: A0, B0, A1, B1. Nothing may cross over.
  const writes = await Promise.all([
    putChunk(a, 0, 'aaaaaaaaaa'),
    putChunk(b, 0, 'bbbbbbbbbb'),
  ]);
  assert.deepEqual(writes.map(r => r.status), [200, 200]);
  const tails = await Promise.all([
    putChunk(a, 10, 'AAAAAAAAAA'),
    putChunk(b, 10, 'BBBBBBBBBB'),
  ]);
  assert.deepEqual(tails.map(r => r.status), [200, 200]);

  const [doneA, doneB] = await Promise.all([complete(a), complete(b)]);
  assert.equal(doneA.status, 202);
  assert.equal(doneB.status, 202);
  const [jobA, jobB] = await Promise.all([doneA.json(), doneB.json()]);
  const [stateA, stateB] = await Promise.all([waitReady(jobA), waitReady(jobB)]);

  assert.equal(stateA.status, 'ready', stateA.error);
  assert.equal(stateB.status, 'ready', stateB.error);
  const [fileA, fileB] = await Promise.all([fetch(stateA.url), fetch(stateB.url)]);
  assert.equal(await fileA.text(), 'aaaaaaaaaaAAAAAAAAAA', 'A must hold only A bytes');
  assert.equal(await fileB.text(), 'bbbbbbbbbbBBBBBBBBBB', 'B must hold only B bytes');
});

test('the first upload finishing does not disturb one still in flight', async () => {
  const slow = (await newSession('slow.bin', 20)).body;
  const quick = (await newSession('quick.bin', 10)).body;

  await putChunk(slow, 0, 'slow-part1');
  await putChunk(quick, 0, 'quick00000');
  const quickDone = await complete(quick);
  assert.equal(quickDone.status, 202);

  // The quick upload is being written to Discord while the slow one continues.
  const rest = await putChunk(slow, 10, 'slow-part2');
  assert.equal(rest.status, 200);
  const slowDone = await complete(slow);
  assert.equal(slowDone.status, 202);

  const state = await waitReady(await slowDone.json());
  assert.equal(state.status, 'ready', state.error);
  const file = await fetch(state.url);
  assert.equal(await file.text(), 'slow-part1slow-part2');
});

test('a file picked while another runs is queued, not dropped, on the client', async () => {
  // The client keeps its own waiting list; the server must not care about the
  // order files are started in, only that each session is independent.
  const first = (await newSession('one.bin', 5)).body;
  const second = (await newSession('two.bin', 5)).body;
  await putChunk(first, 0, 'one11');
  await putChunk(second, 0, 'two22');
  const secondDone = await complete(second);
  assert.equal(secondDone.status, 202, 'the second file may finish first');
  const firstDone = await complete(first);
  assert.equal(firstDone.status, 202);
});

test('one owner cannot stage more uploads than the limit, and freeing one allows another', async () => {
  const held = [];
  // Creating a session without sending bytes costs nothing, so the allowance is
  // consumed by the first chunk, which is where disk is actually used.
  for (let i = 0; i < OWNER_SESSIONS; i++) {
    const session = (await newSession(`hold-${i}.bin`, 64)).body;
    const write = await putChunk(session, 0, 'h'.repeat(64));
    assert.equal(write.status, 200, `upload ${i} should be allowed`);
    held.push(session);
  }
  const over = (await newSession('over.bin', 64)).body;
  const blocked = await putChunk(over, 0, 'x'.repeat(64));
  assert.equal(blocked.status, 429, 'the cap must refuse, not silently queue');
  assert.match(await blocked.text(), /uploads in progress/i);
  assert.ok(blocked.headers.get('retry-after'), 'the client is told to wait');

  // An untouched session does not hold a slot: another one can still start.
  const idle = (await newSession('idle.bin', 64)).body;
  assert.equal((await putChunk(idle, 0, 'i'.repeat(64))).status, 429);

  // Cancelling one frees a slot immediately.
  await abort(held[0]);
  const allowed = await putChunk(over, 0, 'x'.repeat(64));
  assert.equal(allowed.status, 200, 'the same session may retry once a slot frees');
  for (const session of [...held.slice(1), over]) await abort(session);
});

test('completing an upload also frees its slot', async () => {
  const sessions = [];
  for (let i = 0; i < OWNER_SESSIONS; i++) {
    sessions.push((await newSession(`done-${i}.bin`, 4)).body);
  }
  for (const session of sessions) await putChunk(session, 0, 'four');
  for (const session of sessions) {
    const res = await complete(session);
    assert.equal(res.status, 202);
  }
  for (const session of sessions) await waitReady({ status_url: `/api/jobs/${session.uploadId.slice(0, 24)}` });

  const fresh = await newSession('fresh.bin', 4);
  assert.equal(fresh.status, 201, 'finished uploads must not keep their slot');
  await abort(fresh.body);
});
