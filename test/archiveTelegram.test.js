'use strict';

// The archive client is tested against a fake driver, because the decisions it
// makes (split boundaries, resume, short parts, channel rollover, restore
// verification) are the ones that can silently destroy an archive. No account,
// no network, no api_id needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createArchiveClient } = require('../src/archive/tg');
const { parseCaption } = require('../src/archive/partPlan');

const MiB = 1024 * 1024;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-test-'));
}

// Records what was sent, and keeps the bytes so a restore can be compared.
function fakeDriver({ premium = true, shortPart = null } = {}) {
  const calls = { send: [], deleted: [], channels: [] };
  const stored = new Map(); // messageId -> Buffer
  let nextId = 7000;
  return {
    calls,
    stored,
    premium,
    async self() { return { id: 1, displayName: 'archive', premium }; },
    async createChannel({ title }) {
      calls.channels.push(title);
      return { id: 900 + calls.channels.length, accessHash: `hash-${calls.channels.length}`, title };
    },
    async sendDocument(params) {
      const body = await fsp.readFile(params.filePath);
      const messageId = nextId++;
      stored.set(messageId, body);
      calls.send.push({ ...params, bytes: body.length, messageId });
      const size = shortPart === params.fileName ? body.length - 10 : body.length;
      return { messageId, accessHash: 'hash', size };
    },
    async downloadDocument({ messageId, toPath }) {
      const body = stored.get(Number(messageId));
      if (!body) throw new Error(`no such message ${messageId}`);
      await fsp.writeFile(toPath, body);
      return { bytes: body.length };
    },
    async deleteMessages({ ids }) { calls.deleted.push(...ids); },
    async close() {},
  };
}

function writeFile(dir, name, bytes) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

const silence = { log() {}, warn() {}, error() {} };

test('a small blob is one part with a caption that parses back', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(2 * MiB);
  const filePath = writeFile(dir, 'a.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, premium: true, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({ shard: 0 });

  const result = await client.uploadBlob({
    filePath, blobId, size: bytes.length, originalName: 'clip.mov', mime: 'video/quicktime',
    channel, video: { width: 1920, height: 1080, duration: 12 },
  });

  assert.equal(result.partCount, 1);
  assert.equal(result.parts.length, 1);
  assert.equal(driver.calls.send.length, 1);
  const caption = parseCaption(driver.calls.send[0].caption);
  assert.equal(caption.blobId, blobId);
  assert.equal(caption.partNo, 1);
  assert.equal(caption.partCount, 1);
  assert.equal(caption.partSha, blobId, 'the part hash of a single-part file is the blob hash');
  // A single-part video stays a video so Telegram will play it.
  assert.equal(driver.calls.send[0].forceFile, false);
  assert.deepEqual(driver.calls.send[0].video, { width: 1920, height: 1080, duration: 12 });
});

test('a multi-part blob is split at the part size, in order, and never sent as video', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(5 * MiB + 12345);
  const filePath = writeFile(dir, 'big.mov', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({
    driver, premium: true, partSize: 2 * MiB, concurrency: 1,
    stagingDir: path.join(dir, 'stage'), logger: silence,
  });
  const channel = await client.ensureChannel({ shard: 0 });
  const result = await client.uploadBlob({
    filePath, blobId, size: bytes.length, originalName: 'big.mov', mime: 'video/quicktime',
    channel, video: { width: 3840, height: 2160, duration: 30 },
  });

  assert.equal(result.partCount, 3);
  assert.deepEqual(result.parts.map(p => p.partNo), [1, 2, 3]);
  assert.equal(result.parts.reduce((sum, p) => sum + p.size, 0), bytes.length);
  for (const sent of driver.calls.send) {
    assert.equal(sent.forceFile, true, 'a fragment must never be presented as a playable video');
    assert.equal(sent.video, null);
    const caption = parseCaption(sent.caption);
    assert.equal(caption.partCount, 3);
    assert.ok(caption.partSha);
  }
  // The parts concatenate back to exactly the original bytes.
  const rebuilt = Buffer.concat(result.parts.map(p => driver.stored.get(p.messageId)));
  assert.equal(crypto.createHash('sha256').update(rebuilt).digest('hex'), blobId);
});

test('slices carry the right bytes and per-part hashes', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(3 * MiB);
  const filePath = writeFile(dir, 'x.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, partSize: MiB, concurrency: 1, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  const result = await client.uploadBlob({ filePath, blobId, size: bytes.length, originalName: 'x.bin', channel });

  result.parts.forEach((part, index) => {
    const expected = bytes.subarray(index * MiB, (index + 1) * MiB);
    assert.equal(driver.stored.get(part.messageId).equals(expected), true, `part ${part.partNo} bytes`);
    assert.equal(part.sha256, crypto.createHash('sha256').update(expected).digest('hex'));
  });
});

test('resume skips parts already recorded and uploads only the rest', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(4 * MiB);
  const filePath = writeFile(dir, 'r.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, partSize: MiB, concurrency: 1, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  const existing = [{ partNo: 1, messageId: 111, channelId: '900', size: MiB, sha256: 'a'.repeat(64) }, { partNo: 2, messageId: 112 }];

  const result = await client.uploadBlob({
    filePath, blobId, size: bytes.length, originalName: 'r.bin', channel, existing,
  });
  assert.equal(driver.calls.send.length, 2, 'only parts 3 and 4 are sent');
  assert.deepEqual(result.parts.map(p => p.partNo), [1, 2, 3, 4]);
  assert.equal(result.parts[1].messageId, 112, 'already-stored parts are preserved untouched');
});

test('the per-part callback fires as each part lands, so progress survives a crash', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(3 * MiB);
  const filePath = writeFile(dir, 'c.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, partSize: MiB, concurrency: 1, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  const seen = [];
  await client.uploadBlob({
    filePath, blobId, size: bytes.length, originalName: 'c.bin', channel,
    onPart: row => seen.push(row.partNo),
    onProgress: p => seen.push(`progress-${p.done}/${p.total}`),
  });
  assert.deepEqual(seen.filter(v => typeof v === 'number'), [1, 2, 3]);
  assert.equal(seen.at(-1), 'progress-3/3');
});

test('a part that arrives short is a failure, not an archived file', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(MiB);
  const filePath = writeFile(dir, 's.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  // Make the driver misreport the stored size, the way a truncated upload would.
  driver.sendDocument = async (params) => {
    const body = await fsp.readFile(params.filePath);
    const messageId = 500;
    driver.stored.set(messageId, body);
    return { messageId, accessHash: 'h', size: body.length - 1 };
  };
  const client = createArchiveClient({ driver, stagingDir: path.join(dir, 'stage'), logger: silence, sleep: async () => {} });
  const channel = await client.ensureChannel({});
  await assert.rejects(
    client.uploadBlob({ filePath, blobId, size: bytes.length, originalName: 's.bin', channel }),
    /stored \d+ bytes, expected \d+/
  );
});

test('a declared size that disagrees with the file refuses to start', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(1000);
  const filePath = writeFile(dir, 'd.bin', bytes);
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  await assert.rejects(
    client.uploadBlob({ filePath, blobId: 'e'.repeat(64), size: 9999, originalName: 'd.bin', channel }),
    /does not match/
  );
  assert.equal(driver.calls.send.length, 0);
});

test('restore rebuilds the blob byte-for-byte and verifies the hash', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(3 * MiB + 7);
  const filePath = writeFile(dir, 'orig.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, partSize: MiB, concurrency: 1, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  const { parts } = await client.uploadBlob({ filePath, blobId, size: bytes.length, originalName: 'orig.bin', channel });

  const target = path.join(dir, 'restored', 'orig.bin');
  const restored = await client.restoreBlob({ parts, toPath: target, blobId });
  assert.equal(restored.sha256, blobId);
  assert.equal(fs.readFileSync(target).equals(bytes), true);
  // Temp part files are cleaned up.
  assert.deepEqual(fs.readdirSync(path.dirname(target)).filter(f => f.includes('.p')), []);
});

test('restore refuses a part whose stored checksum does not match', async () => {
  const dir = tempDir();
  const bytes = crypto.randomBytes(2 * MiB);
  const filePath = writeFile(dir, 'tamper.bin', bytes);
  const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, partSize: MiB, concurrency: 1, stagingDir: path.join(dir, 'stage'), logger: silence });
  const channel = await client.ensureChannel({});
  const { parts } = await client.uploadBlob({ filePath, blobId, size: bytes.length, originalName: 'tamper.bin', channel });

  // Corrupt the stored bytes behind Telegram's back.
  driver.stored.set(parts[1].messageId, Buffer.alloc(MiB, 7));
  await assert.rejects(
    client.restoreBlob({ parts, toPath: path.join(dir, 'out.bin'), blobId }),
    /checksum mismatch/
  );
});

test('restore rejects non-contiguous parts instead of producing a truncated file', async () => {
  const dir = tempDir();
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, logger: silence });
  await assert.rejects(
    client.restoreBlob({
      parts: [{ partNo: 1, messageId: 1 }, { partNo: 3, messageId: 3 }],
      toPath: path.join(dir, 'x.bin'),
    }),
    /not contiguous/
  );
  await assert.rejects(client.restoreBlob({ parts: [], toPath: path.join(dir, 'y.bin') }), /no parts/);
});

test('channel rollover seals the old shard and opens the next one', async () => {
  const dir = tempDir();
  const driver = fakeDriver();
  const client = createArchiveClient({
    driver, channelMessageLimit: 100, stagingDir: path.join(dir, 'stage'), logger: silence,
  });
  assert.equal(client.decideChannel(null).action, 'create');
  assert.equal(client.decideChannel({ msgHighWater: 10 }).action, 'reuse');
  assert.equal(client.decideChannel({ msgHighWater: 100 }).action, 'seal-and-create');

  const persisted = [];
  const first = await client.ensureChannel({ shard: 0, onChannel: c => persisted.push(c) });
  assert.equal(first.shard, 0);
  assert.match(first.title, /mempocket|mewpocket-archive-0000/);

  const second = await client.ensureChannel({ shard: 0, current: { ...first, msgHighWater: 100 }, onChannel: c => persisted.push(c) });
  assert.equal(second.shard, 1);
  // The old channel is sealed first, then the new one is recorded as open.
  assert.equal(persisted[0].state, 'open');
  const sealed = persisted.find(c => c.state === 'sealed');
  assert.ok(sealed, 'the full channel must be sealed, not written to again');
  assert.equal(sealed.id, first.id);
  assert.equal(persisted.at(-1).id, second.id);
  assert.equal(persisted.at(-1).state, 'open');
  assert.equal(driver.calls.channels.length, 2);
  assert.match(driver.calls.channels[1], /0001/);
});

test('keepalive is one cheap authenticated call', async () => {
  const driver = fakeDriver({ premium: true });
  const client = createArchiveClient({ driver, logger: silence });
  const me = await client.keepalive();
  assert.equal(me.id, 1);
  assert.equal(me.premium, true);
});

test('removing parts deletes exactly those message ids', async () => {
  const driver = fakeDriver();
  const client = createArchiveClient({ driver, logger: silence });
  const result = await client.removeParts({ channel: { id: '900' }, parts: [{ messageId: 5 }, { messageId: 6 }, null] });
  assert.equal(result.deleted, 2);
  assert.deepEqual(driver.calls.deleted, [5, 6]);
  assert.deepEqual(await client.removeParts({ channel: { id: '900' }, parts: [] }), { deleted: 0 });
});

test('the client advertises the right limits for the account tier', () => {
  const free = createArchiveClient({ driver: fakeDriver(), premium: false, logger: silence });
  const paid = createArchiveClient({ driver: fakeDriver(), premium: true, logger: silence });
  assert.equal(free.limits().chunkBudget, 2000 * MiB);
  assert.equal(paid.limits().chunkBudget, 4000 * MiB);
});

test('a missing driver fails at construction, not mid-backfill', () => {
  assert.throws(() => createArchiveClient({}), /driver is required/);
});
