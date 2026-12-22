'use strict';

// DERIVATIVE_OFFLOAD=1 is the handoff from an ephemeral runner to a GPU
// conversion worker (worker.js). The rule under test: in offload mode the
// durable row is still written — that row IS the handoff — but nothing is
// queued in this process, because a 4-vCPU runner is the wrong machine for
// the encode. The worker-side half (resumePending claiming due rows) is the
// same recovery path conversionQueue.test.js already pins down.

require('../bootstrap');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-offload-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';
process.env.DERIVATIVE_OFFLOAD = '1';

require('../bootstrap');

const db = require('../src/db');
const derivative = require('../src/derivative');

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function offloadJob(name) {
  return {
    name,
    key: `f/ab/cd/${name}.mp4`,
    plan: { kind: 'video', container: 'mp4', previewMime: 'video/mp4', previewExt: 'mp4' },
    size: 40 * 1024 * 1024,
    onReady: async () => { throw new Error('offloaded job must not be processed here'); },
    onSkip: async () => { throw new Error('offloaded job must not be processed here'); },
    onFail: async () => { throw new Error('offloaded job must not be processed here'); },
  };
}

test('offload writes the durable row but queues nothing locally', async () => {
  const accepted = derivative.enqueueDerive(offloadJob('offloaded-1'));
  assert.equal(accepted, true, 'the caller treats the row as handled');
  // Give the async durable write a moment, then check both sides.
  await new Promise(resolve => setTimeout(resolve, 50));
  const row = await db.getConversion('offloaded-1');
  assert.ok(row, 'the durable row exists for the worker to claim');
  assert.equal(row.state, 'pending');
  // Nothing entered the local pool: an idle pool and an empty progress map.
  assert.equal(derivative.poolState().active, 0);
  assert.equal(derivative.poolState().queued, 0);
});

test('offload neither drops nor drains: queue-full capacity rules do not apply', async () => {
  process.env.DERIVATIVE_QUEUE_MAX = '0';
  try {
    // maxPending() reads the env at call time; with the normal path a droppable
    // MP4 would be refused outright. Offload must still accept and hand off.
    const accepted = derivative.enqueueDerive(offloadJob('offloaded-2'));
    assert.equal(accepted, true);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(await db.getConversion('offloaded-2'), 'row written despite a zero-depth local queue');
  } finally {
    delete process.env.DERIVATIVE_QUEUE_MAX;
  }
});
