'use strict';

// The durable queue is what makes a conversion survive the session that started
// it. The rule under test: a lease that stops being renewed is free again, and
// nothing needs to run at shutdown for that to happen.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-queue-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';

require('../bootstrap');

const db = require('../src/db');

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test.beforeEach(() => {
  db.getDb();
  for (const row of db.dueConversions(100)) db.deleteConversion(row.name);
});

const enqueue = (name, size = 1000) => db.enqueueConversion({ name, plan: { kind: 'video' }, size });

test('a job can only be claimed once while its lease is alive', () => {
  enqueue('a.mkv');
  assert.equal(db.claimConversion('a.mkv'), true);
  assert.equal(db.claimConversion('a.mkv'), false, 'a live lease protects the owner');
});

test('an expired lease is claimable again with no shutdown step', () => {
  enqueue('b.mkv');
  assert.equal(db.claimConversion('b.mkv'), true);
  // Simulate the session dying: stop renewing and let the lease run out.
  db.setConversionState('b.mkv', 'running', { leaseUntil: Date.now() - 1000 });
  assert.equal(db.dueConversions(10).some(row => row.name === 'b.mkv'), true);
  assert.equal(db.claimConversion('b.mkv'), true, 'the next session takes it over');
});

test('a heartbeat keeps a long encode from being stolen', () => {
  enqueue('c.mkv');
  db.claimConversion('c.mkv', 50);
  db.heartbeatConversion('c.mkv', 60_000);
  const row = db.getConversion('c.mkv');
  assert.ok(row.lease_until > Date.now() + 30_000);
  assert.equal(db.claimConversion('c.mkv'), false);
});

test('a checkpoint survives and comes back parsed', () => {
  enqueue('d.mkv');
  db.claimConversion('d.mkv');
  db.saveConversionCheckpoint('d.mkv', { parts: [{ index: 0, key: 'derivatives/d.mkv/part-0000.ts', size: 12 }], complete: false });
  const row = db.getConversion('d.mkv');
  assert.equal(row.checkpoint.parts.length, 1);
  assert.equal(row.checkpoint.parts[0].key, 'derivatives/d.mkv/part-0000.ts');
});

test('an interrupted job is due; a finished one is not', () => {
  enqueue('e.mkv');
  db.claimConversion('e.mkv');
  db.setConversionState('e.mkv', 'interrupted', { leaseUntil: 0, lastError: 'session ended' });
  assert.equal(db.dueConversions(10).some(row => row.name === 'e.mkv'), true);

  db.setConversionState('e.mkv', 'done');
  assert.equal(db.dueConversions(10).some(row => row.name === 'e.mkv'), false);
});

test('re-enqueueing a finished job does not resurrect it', () => {
  enqueue('f.mkv');
  db.setConversionState('f.mkv', 'done');
  enqueue('f.mkv');
  assert.equal(db.getConversion('f.mkv').state, 'done');
});

test('the attempt counter records how many sessions tried', () => {
  enqueue('g.mkv');
  db.claimConversion('g.mkv');
  db.setConversionState('g.mkv', 'interrupted', { leaseUntil: 0 });
  db.claimConversion('g.mkv');
  assert.equal(Number(db.getConversion('g.mkv').attempts), 2);
});

test('a skipped conversion is settled, not retried every session', async () => {
  const derivative = require('../src/derivative');
  derivative.__resetPool();
  derivative.__setRunner(async () => ({ skip: true, reason: 'already-streamable' }));
  enqueue('skipme.mp4');
  derivative.enqueueDerive({
    name: 'skipme.mp4',
    plan: { kind: 'video', container: 'mp4', previewMime: 'video/mp4', previewExt: 'mp4' },
    size: 10,
    onSkip: async () => {},
  });
  for (let i = 0; i < 50 && db.getConversion('skipme.mp4').state !== 'done'; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(db.getConversion('skipme.mp4').state, 'done');
  assert.match(String(db.getConversion('skipme.mp4').last_error), /skipped/);
});
