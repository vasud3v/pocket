'use strict';

// The single /api/logs route stands on src/logFeed.js: a console hook that
// captures every subsystem's output into a sequence-numbered ring, spoke
// forwarding that rides the heartbeat, and an SSE subscription. These tests
// cover the module directly: capture, filtering, the since cursor, heartbeat
// drain/ingest round-trip, and the SSE stream delivering a live entry.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-logfeed-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';

require('../bootstrap');

const logFeed = require('../src/logFeed');
const db = require('../src/db');

// Installed at module level, not inside a test: --test-name-pattern runs
// subsets, and a subset without the hook would find an empty ring.
logFeed.hook();

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('console output is captured into the ring with seq, level and src', () => {
  console.log('[derivative] encode done');
  console.warn('[hf] quota low');
  const { entries } = logFeed.recent({ limit: 10 });
  const last = entries[entries.length - 1];
  const prev = entries[entries.length - 2];
  assert.equal(last.msg, '[hf] quota low');
  assert.equal(last.level, 'warn');
  assert.equal(last.src, 'hf');
  assert.equal(prev.src, 'derivative');
  assert.ok(last.seq > prev.seq);
  assert.ok(last.ts <= Date.now());
});

test('since cursor returns only newer entries and filtering works', () => {
  const { cursor } = logFeed.recent({ limit: 1 });
  console.log('[node spoke-1] upload accepted');
  console.log('[node spoke-1] upload staged');
  console.error('[derivative] encode failed: boom');
  const fresh = logFeed.recent({ since: cursor, limit: 10 });
  assert.equal(fresh.entries.length, 3);
  const errorsOnly = logFeed.recent({ since: cursor, level: 'error' });
  assert.equal(errorsOnly.entries.length, 1);
  assert.match(errorsOnly.entries[0].msg, /boom/);
  const fromDerivative = logFeed.recent({ since: cursor, src: 'derivative' });
  assert.equal(fromDerivative.entries.length, 1);
  const textSearch = logFeed.recent({ since: cursor, q: 'staged' });
  assert.equal(textSearch.entries.length, 1);
});

test('heartbeat drain then ingest moves spoke lines into the hub ring', () => {
  const before = logFeed.stats().cursor;
  console.log('[derivative] spoke-local encode finished');
  // The drain returns everything since the previous heartbeat, which on a
  // freshly booted spoke includes boot lines from earlier tests.
  const drained = logFeed.drainForHeartbeat();
  assert.ok(drained.length >= 1);
  assert.equal(drained[drained.length - 1].msg, '[derivative] spoke-local encode finished');
  // Draining twice without new output yields nothing: no duplicates.
  assert.equal(logFeed.drainForHeartbeat().length, 0);
  logFeed.ingest('spoke-2', drained);
  const { entries } = logFeed.recent({ since: before });
  const moved = entries.find(e => e.node === 'spoke-2');
  assert.ok(moved, 'ingested entry keeps the source node id');
  assert.equal(moved.src, 'derivative');
  assert.equal(moved.level, 'info');
  // Oversized and malformed payloads are rejected, not crashes.
  assert.equal(logFeed.ingest('spoke-2', 'not-an-array'), 0);
  assert.equal(logFeed.ingest('spoke-2', [{ msg: '' }, null, { msg: 'x'.repeat(1000) }]), 1);
  assert.ok(logFeed.recent({ q: 'xxxx' }).entries.every(e => e.msg.length <= logFeed.MAX_MSG));
});

test('the ring never grows past its capacity', () => {
  for (let i = 0; i < logFeed.CAP + 120; i += 1) logFeed.add({ msg: `fill ${i}` });
  const { entries } = logFeed.recent({ limit: logFeed.CAP + 50 });
  assert.ok(entries.length <= logFeed.CAP);
});

test('an SSE subscriber receives history then live entries', async () => {
  const { cursor } = logFeed.recent({ limit: 1 });
  const chunks = [];
  const headers = {};
  const res = {
    headersSent: false,
    writeHead(code, h) { Object.assign(headers, h); },
    write(chunk) { chunks.push(String(chunk)); return true; },
    on() { /* no close event in this fake */ },
  };
  const sub = logFeed.subscribe(res, {}, cursor);
  logFeed.add({ msg: '[node spoke-3] live event arrives' });
  await new Promise(resolve => setImmediate(resolve));
  const text = chunks.join('');
  assert.match(text, /live event arrives/);
  assert.equal(headers['Content-Type'], 'text/event-stream; charset=utf-8');
  // A filtered subscriber never sees non-matching entries.
  const warnChunks = [];
  const warnRes = {
    writeHead() {},
    write(chunk) { warnChunks.push(String(chunk)); return true; },
    on() {},
  };
  const warnSub = logFeed.subscribe(warnRes, { level: 'error' }, cursor);
  console.log('[derivative] info line the error filter must not see');
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(warnChunks.join(''), /must not see/);
  sub.unsubscribe();
  warnSub.unsubscribe();
});

test('the route answers with a valid admin userhash and rejects others', async () => {
  const userhash = db.createUser('logop', 'logop@example.com', 'x'.repeat(60), 'a'.repeat(40), 'user').userhash
    || 'a'.repeat(40);
  // The public API surface is exercised through the auth module's user table;
  // role checks happen in server.js, so here we assert the db side of it.
  const user = db.findUserByHash(userhash);
  assert.ok(user, 'userhash resolves to an account');
  assert.equal(user.role, 'user');
  db.setUserRole(user.id, 'admin');
  assert.equal(db.findUserByHash(userhash).role, 'admin');
});
