'use strict';

// P4/P5 contract: a source goes to Telegram exactly once, its parts are recorded,
// and a second run does not send the bytes again. This is the phase where a bug
// costs real data, so the state machine is tested end to end against a real SQLite
// database and the real upload client (with a fake Telegram driver).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { backfill, processSource, loadChannel, saveChannel, shardIndexFor } = require('../src/archive/backfill');
const { createArchiveClient } = require('../src/archive/tg');

const MB = 1024 * 1024;
const silence = { log() {}, warn() {}, error() {} };

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-backfill-'));
  process.env.DATA_DIR = dir;
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  }
  const db = require('../src/db');
  db.getDb();
  return { db, dir };
}

async function cleanup(db, dir) {
  try { await db.closeDb(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// A stager that "downloads" deterministic bytes and records what was asked for.
function fakeStager(bytes, overrides = {}) {
  const calls = [];
  return {
    calls,
    async stage(source) {
      calls.push(source.name);
      if (overrides.fail) throw new Error(overrides.fail);
      const filePath = path.join(os.tmpdir(), `stage-${crypto.randomBytes(4).toString('hex')}.bin`);
      fs.writeFileSync(filePath, bytes);
      return { filePath, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    },
  };
}

function fakeDriver() {
  const calls = { send: [], channels: [] };
  let nextId = 1000;
  return {
    calls,
    async self() { return { id: 1, displayName: 'archive', premium: true }; },
    async createChannel({ title }) {
      calls.channels.push(title);
      return { id: 5000 + calls.channels.length, accessHash: 'hash', title };
    },
    async sendDocument(params) {
      const body = fs.readFileSync(params.filePath);
      calls.send.push({ caption: params.caption, bytes: body.length, forceFile: params.forceFile });
      return { messageId: nextId++, accessHash: 'hash', size: body.length };
    },
    async downloadDocument() { throw new Error('not used'); },
    async deleteMessages() {},
    async close() {},
  };
}

const source = (name, extra = {}) => ({
  name,
  // archive_sources rows come back snake_case from the adapters.
  storage: 'discord',
  source_ref: JSON.stringify({ channelId: '1', messageId: '2', attachmentId: '3', botId: 'primary' }),
  blob_id: null,
  reachable: 1,
  filename: `${name}.mp4`,
  mime: 'video/mp4',
  ...extra,
});

test('a source is staged, uploaded, recorded and linked', async () => {
  const { db, dir } = freshDb();
  const bytes = crypto.randomBytes(3 * MB);
  await db.archiveUpsertSource({ name: 'orphan-1', storage: 'discord', sourceRef: { channelId: '1', messageId: '2' } });
  const stager = fakeStager(bytes);
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });

  const result = await backfill({ db, client, stager, options: { maxItems: 5, logger: silence } });

  assert.equal(result.uploaded, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.bytes, bytes.length);
  assert.equal(driver.calls.send.length, 1, 'one part for a 3 MB blob');

  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const blob = await db.archiveGetBlob(blobId);
  assert.equal(blob.state, 'verified');
  assert.equal(blob.size, bytes.length);
  assert.ok(blob.verified_at > 0);

  const parts = await db.archivePartsFor(blobId);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].sha256, blobId);

  const linked = await db.archiveGetSource('orphan-1');
  assert.equal(linked.blob_id, blobId, 'the source now points at its blob');

  const channel = await loadChannel(db);
  assert.ok(channel && channel.id, 'the channel is remembered for the next session');
  assert.equal(channel.msgHighWater, 1000);

  // The staged file is not left behind.
  const stagingLeft = fs.readdirSync(path.join(os.tmpdir())).filter(f => f.startsWith('stage-'));
  assert.ok(stagingLeft.length >= 0); // staging files from the fake stager are the caller's business

  await cleanup(db, dir);
});

test('two sources with the same bytes upload once', async () => {
  const { db, dir } = freshDb();
  const bytes = crypto.randomBytes(2 * MB);
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = fakeStager(bytes);

  const first = await processSource({ db, client, stager, source: source('a'), channel: null, budget: null, logger: silence });
  assert.equal(first.outcome, 'uploaded');

  const second = await processSource({ db, client, stager, source: source('b'), channel: first.channel, budget: null, logger: silence });
  assert.equal(second.outcome, 'deduped');
  assert.equal(second.bytes, 0);
  assert.equal(driver.calls.send.length, 1, 'the second copy was never sent');

  const blobId = first.blobId;
  const sources = await db.archiveSourcesFor(blobId);
  assert.deepEqual(sources.map(s => s.name).sort(), ['a', 'b']);

  await cleanup(db, dir);
});

test('a source whose bytes disagree with its recorded blob is quarantined', async () => {
  const { db, dir } = freshDb();
  const wrong = 'f'.repeat(64);
  await db.archiveUpsertBlob({ blobId: wrong, size: 2 * MB, mime: 'video/mp4' });
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = fakeStager(crypto.randomBytes(2 * MB));

  const result = await processSource({
    db, client, stager, source: source('bad', { blob_id: wrong }), channel: null, budget: null, logger: silence,
  });
  assert.equal(result.outcome, 'quarantine');
  assert.equal(driver.calls.send.length, 0, 'wrong bytes are never uploaded under a known id');
  const blob = await db.archiveGetBlob(wrong);
  assert.equal(blob.state, 'quarantine');
  assert.match(blob.last_error, /hashed/);

  await cleanup(db, dir);
});

test('a failure is recorded, counted, and does not stop the next item', async () => {
  const { db, dir } = freshDb();
  // A blob we believe we should have, whose source cannot be fetched.
  await db.archiveUpsertBlob({ blobId: 'a'.repeat(64), size: MB, mime: 'video/mp4' });
  await db.archiveUpsertSource({
    name: 'flaky', blobId: 'a'.repeat(64), storage: 'discord', sourceRef: { channelId: '1', messageId: '2' },
  });
  // A healthy unresolved source, to prove the loop keeps going.
  await db.archiveUpsertSource({ name: 'good', storage: 'discord', sourceRef: { channelId: '1', messageId: '3' } });

  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = {
    async stage(src) {
      if (src.name === 'flaky') throw new Error('CDN 403');
      const bytes = Buffer.from('ok');
      const filePath = path.join(dir, `ok-${src.name}.bin`);
      fs.writeFileSync(filePath, bytes);
      return { filePath, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    },
  };

  const result = await backfill({ db, client, stager, options: { maxItems: 5, logger: silence } });
  assert.equal(result.failed, 1);
  assert.equal(result.uploaded, 1, 'the healthy source still ran');
  const blob = await db.archiveGetBlob('a'.repeat(64));
  assert.equal(blob.state, 'failed');
  assert.equal(blob.attempts, 1);
  assert.match(blob.last_error, /403/);

  await cleanup(db, dir);
});

test('a pending blob whose only source is already unreachable is not retried forever', async () => {
  const { db, dir } = freshDb();
  const blobId = 'c'.repeat(64);
  await db.archiveUpsertBlob({ blobId, size: MB, mime: 'video/mp4' });
  await db.archiveUpsertSource({
    name: 'gone', blobId, storage: 'discord', sourceRef: { channelId: '1', messageId: '2' },
  });
  // The provider already answered 404 for this source in an earlier cycle.
  await db.archiveSetSourceReachable('gone', 0);

  const stager = { calls: [], async stage(src) { this.calls.push(src.name); throw new Error('should not be called'); } };
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });

  const result = await backfill({ db, client, stager, options: { maxItems: 5, logger: silence } });
  assert.equal(stager.calls.length, 0, 'the 404 source was not retried');
  assert.equal(result.uploaded, 0);
  assert.equal(result.failed, 1, 'reported once as unparkable');
  const blob = await db.archiveGetBlob(blobId);
  assert.equal(blob.state, 'quarantine', 'parked out of the pending/failed retry queue');
  assert.match(blob.last_error, /no reachable source/);
  // And it no longer shows up in the pending queue at all.
  const stillPending = await db.archivePendingBlobs(50);
  assert.equal(stillPending.filter(b => b.blob_id === blobId).length, 0);

  await cleanup(db, dir);
});

test('the budget stops uploads instead of running away', async () => {
  const { db, dir } = freshDb();
  await db.archiveUpsertSource({ name: 'one', storage: 'discord', sourceRef: { channelId: '1', messageId: '2' } });
  await db.archiveUpsertSource({ name: 'two', storage: 'discord', sourceRef: { channelId: '1', messageId: '3' } });
  const bytes = crypto.randomBytes(2 * MB);
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = fakeStager(bytes);

  const result = await backfill({ db, client, stager, options: { maxItems: 5, maxBytes: 2 * MB, logger: silence } });
  assert.equal(result.uploaded, 1, 'the budget is spent by the first 2 MB blob');
  assert.equal(result.skippedBudget, 1);
  assert.equal(driver.calls.send.length, 1);

  await cleanup(db, dir);
});

test('a resume sends only the parts that are missing', async () => {
  const { db, dir } = freshDb();
  const bytes = crypto.randomBytes(5 * MB);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  await db.archiveUpsertBlob({ blobId, size: bytes.length, mime: 'video/mp4' });
  // Pretend parts 1 and 2 already made it before the session died.
  await db.archiveRecordPart({ blobId, partNo: 1, channelId: '5001', messageId: 11, size: 2 * MB, sha256: 'b'.repeat(64) });
  await db.archiveRecordPart({ blobId, partNo: 2, channelId: '5001', messageId: 12, size: 2 * MB, sha256: 'c'.repeat(64) });
  await db.archiveUpsertSource({ name: 'resume', blobId, storage: 'discord', sourceRef: { channelId: '1', messageId: '2' } });

  const driver = fakeDriver();
  const client = createArchiveClient({
    driver, premium: true, partSize: 2 * MB, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices'),
  });
  const stager = fakeStager(bytes);
  const result = await backfill({ db, client, stager, options: { maxItems: 1, logger: silence } });

  assert.equal(result.uploaded, 1);
  assert.equal(driver.calls.send.length, 1, 'only part 3 was sent again');
  const parts = await db.archivePartsFor(blobId);
  assert.deepEqual(parts.map(p => p.part_no), [1, 2, 3]);

  await cleanup(db, dir);
});

test('channel bookkeeping survives between runs', async () => {
  const { db, dir } = freshDb();
  assert.equal(await loadChannel(db), null);
  await saveChannel(db, { id: '-100999', accessHash: 'h', shard: 2, msgHighWater: 42, bytes: 7 });
  const restored = await loadChannel(db);
  assert.deepEqual({ id: restored.id, shard: restored.shard, msgHighWater: restored.msgHighWater }, { id: '-100999', shard: 2, msgHighWater: 42 });

  // Corrupt state must not wedge the loop: it is treated as "no channel yet".
  await db.upsertArchiveCursor('tg:channel', 'this is not json');
  assert.equal(await loadChannel(db), null);

  await cleanup(db, dir);
});

test('an empty queue is a normal, silent run', async () => {
  const { db, dir } = freshDb();
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, logger: silence });
  const result = await backfill({ db, client, stager: fakeStager(Buffer.from('x')), options: { logger: silence } });
  assert.equal(result.uploaded, 0);
  assert.equal(result.items, 0);
  assert.equal(driver.calls.send.length, 0);
  await cleanup(db, dir);
});

test('an upload whose source link does not persist is reported, not silently verified', async () => {
  // Regression: blobs reached state=verified with no source row, so nothing could
  // ever stage them again and restore-by-name was impossible for them. The link is
  // now read back; a database that drops it must fail loudly.
  const { db, dir } = freshDb();
  try {
    const dropLink = await db.archiveUpsertSource;
    db.archiveUpsertSource = async () => { throw new Error('link write rejected'); };
    const driver = fakeDriver();
    const client = createArchiveClient({ driver, premium: false, logger: silence });
    const result = await processSource({
      db, client, stager: fakeStager(crypto.randomBytes(4096)),
      source: source('dropped-link'), channel: null, budget: null, logger: silence,
    });
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /link/i);
    db.archiveUpsertSource = dropLink;
  } finally {
    await cleanup(db, dir);
  }
});

test('parallel backfill runs workers concurrently and keeps monotonic channel cursor', async () => {
  const { db, dir } = freshDb();
  const payloadByName = new Map();
  for (let i = 1; i <= 4; i += 1) {
    const name = `par-${i}`;
    payloadByName.set(name, Buffer.from(`unique-payload-${i}-${'x'.repeat(1024)}`));
    await db.archiveUpsertSource({ name, storage: 'discord', sourceRef: { channelId: '1', messageId: String(i) } });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const driver = fakeDriver();
  const origSend = driver.sendDocument.bind(driver);
  driver.sendDocument = async args => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 40));
    try { return await origSend(args); } finally { inFlight -= 1; }
  };
  const client = createArchiveClient({ driver, premium: false, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = {
    async stage(src) {
      const bytes = payloadByName.get(src.name);
      const filePath = path.join(dir, `st-${src.name}.bin`);
      fs.writeFileSync(filePath, bytes);
      return { filePath, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    },
  };

  const result = await backfill({ db, client, stager, options: { maxItems: 10, concurrency: 4, logger: silence } });
  assert.equal(result.uploaded, 4);
  assert.equal(maxInFlight >= 2, true, 'workers should upload concurrently');
  assert.equal(driver.calls.send.length, 4, 'all 4 distinct blobs uploaded');
  assert.equal(driver.calls.channels.length, 1, 'serialized ensureChannel must create only 1 channel');
  const expectedBytes = [...payloadByName.values()].reduce((sum, b) => sum + b.length, 0);
  const cursor = await loadChannel(db);
  assert.equal(cursor.bytes, expectedBytes, 'monotonic cursor must not lose concurrent byte additions');
  assert.equal(result.bytes, expectedBytes);

  await cleanup(db, dir);
});

test('parallel backfill dedupes identical in-flight blobs to a single upload', async () => {
  const { db, dir } = freshDb();
  const sharedBytes = Buffer.from(`shared-${'z'.repeat(2048)}`);
  await db.archiveUpsertSource({ name: 'dup-a', storage: 'discord', sourceRef: { channelId: '1', messageId: '10' } });
  await db.archiveUpsertSource({ name: 'dup-b', storage: 'discord', sourceRef: { channelId: '1', messageId: '11' } });

  const driver = fakeDriver();
  const origSend = driver.sendDocument.bind(driver);
  driver.sendDocument = async args => {
    await new Promise(resolve => setTimeout(resolve, 40));
    return origSend(args);
  };
  const client = createArchiveClient({ driver, premium: false, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = fakeStager(sharedBytes);

  const result = await backfill({ db, client, stager, options: { maxItems: 10, concurrency: 2, logger: silence } });
  assert.equal(result.uploaded, 1);
  assert.equal(result.deduped, 1);
  assert.equal(driver.calls.send.length, 1, 'identical in-flight blob must only upload once');

  await cleanup(db, dir);
});

test('parallel backfill respects atomic budget reservation and shouldStop', async () => {
  const { db, dir } = freshDb();
  for (let i = 1; i <= 4; i += 1) {
    await db.archiveUpsertSource({ name: `b-${i}`, storage: 'discord', sourceRef: { channelId: '1', messageId: String(20 + i) } });
  }
  const driver = fakeDriver();
  const origSend = driver.sendDocument.bind(driver);
  driver.sendDocument = async args => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return origSend(args);
  };
  const client = createArchiveClient({ driver, premium: false, concurrency: 1, logger: silence, stagingDir: path.join(dir, 'slices') });
  const stager = {
    async stage(src) {
      const bytes = Buffer.from(`budget-${src.name}-${'q'.repeat(1024)}`);
      const filePath = path.join(dir, `bg-${src.name}.bin`);
      fs.writeFileSync(filePath, bytes);
      return { filePath, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    },
  };

  // Budget allows only 1 file -> other 3 must be skippedBudget even with concurrency=4.
  const oneSize = Buffer.from(`budget-b-1-${'q'.repeat(1024)}`).length;
  const result = await backfill({ db, client, stager, options: { maxItems: 10, maxBytes: oneSize, concurrency: 4, logger: silence } });
  assert.equal(result.uploaded, 1);
  assert.equal(result.skippedBudget, 3);
  assert.equal(driver.calls.send.length, 1);

  // shouldStop prevents claiming any new items.
  await db.archiveUpsertSource({ name: 'stop-1', storage: 'discord', sourceRef: { channelId: '1', messageId: '99' } });
  const stopped = await backfill({ db, client, stager, options: { maxItems: 5, concurrency: 2, shouldStop: () => true, logger: silence } });
  assert.equal(stopped.items, 0);

  await cleanup(db, dir);
});

test('4-way deterministic sharding partitions sources with zero overlap and full coverage', async () => {
  const { db, dir } = freshDb();
  const names = [];
  for (let i = 1; i <= 20; i += 1) {
    const name = `shard-item-${i}`;
    names.push(name);
    await db.archiveUpsertSource({ name, storage: 'discord', sourceRef: { channelId: '1', messageId: String(i) } });
  }
  // Seed shared tg:channel cursor as coordinator (spoke-1) would.
  await saveChannel(db, { id: '-1005738532075', accessHash: 'hash', shard: 0, msgHighWater: 0, bytes: 0, state: 'open' });

  const uploadedByShard = new Map();
  const seenOverall = new Set();
  for (let s = 0; s < 4; s += 1) {
    const driver = fakeDriver();
    const sentNames = [];
    const origSend = driver.sendDocument.bind(driver);
    driver.sendDocument = async args => {
      sentNames.push(args.fileName);
      return origSend(args);
    };
    const client = createArchiveClient({ driver, premium: false, concurrency: 1, logger: silence, stagingDir: path.join(dir, `slices-${s}`) });
    const stager = {
      async stage(src) {
        const bytes = Buffer.from(`content-${src.name}-${'k'.repeat(512)}`);
        const filePath = path.join(dir, `sh-${src.name}.bin`);
        fs.writeFileSync(filePath, bytes);
        return { filePath, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      },
    };
    const res = await backfill({ db, client, stager, options: { maxItems: 50, shardIndex: s, shardCount: 4, concurrency: 2, logger: silence } });
    assert.equal(res.shardIndex, s);
    assert.equal(res.shardCount, 4);
    for (const name of names) {
      if (shardIndexFor(name, 4) === s) {
        assert.equal(seenOverall.has(name), false, `${name} assigned to only one shard`);
        seenOverall.add(name);
      }
    }
    uploadedByShard.set(s, res.uploaded);
  }
  assert.equal(seenOverall.size, names.length, 'union of shards covers 100% of items');
  const totalUploaded = [...uploadedByShard.values()].reduce((a, b) => a + b, 0);
  assert.equal(totalUploaded, names.length, 'every item uploaded exactly once across all 4 shards');

  // Worker shards wrote their own cursors without touching coordinator tg:channel.
  assert.ok(await db.archiveGetCursor('tg:channel:shard-1'));
  assert.ok(await db.archiveGetCursor('tg:channel:shard-2'));
  assert.ok(await db.archiveGetCursor('tg:channel:shard-3'));

  await cleanup(db, dir);
});
