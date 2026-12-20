'use strict';

// P7 contract: a restore either produces the exact bytes or fails loudly. There is
// no "mostly restored" outcome, and an unarchived file must say so instead of
// returning an empty file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { restoreBlob, restoreByName, verifyBlob, toClientParts, resolveName } = require('../src/archive/restore');
const { audit } = require('../src/archive/audit');
const { createArchiveClient } = require('../src/archive/tg');

const MB = 1024 * 1024;
const silence = { log() {}, warn() {}, error() {} };

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-restore-'));
  process.env.DATA_DIR = dir;
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  }
  const db = require('../src/db');
  db.getDb();
  return { db, dir };
}

async function cleanup(db, dir) {
  try { await db.closeDb(); } catch { /* closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

// A driver that holds the parts in memory, exactly like Telegram would.
function fakeDriver(parts) {
  const stored = new Map(parts.map((body, index) => [500 + index, body]));
  return {
    stored,
    async self() { return { id: 1, displayName: 'a', premium: true }; },
    async createChannel() { return { id: 900, accessHash: 'h', title: 't' }; },
    async sendDocument() { throw new Error('read-only test'); },
    async downloadDocument({ messageId, toPath }) {
      const body = stored.get(Number(messageId));
      if (!body) throw new Error(`no message ${messageId}`);
      await fs.promises.writeFile(toPath, body);
      return { bytes: body.length };
    },
    async deleteMessages() {},
    async close() {},
  };
}

async function seedArchived(db, { name = 'blob-1', parts, blobId }) {
  await db.archiveUpsertBlob({ blobId, size: parts.reduce((sum, part) => sum + part.length, 0), mime: 'video/mp4' });
  for (let i = 0; i < parts.length; i += 1) {
    await db.archiveRecordPart({
      blobId,
      partNo: i + 1,
      channelId: '900',
      messageId: 500 + i,
      size: parts[i].length,
      sha256: crypto.createHash('sha256').update(parts[i]).digest('hex'),
    });
  }
  await db.archiveUpsertSource({ name, blobId, storage: 'discord', sourceRef: { channelId: '1', messageId: '2' } });
  await db.archiveSetBlobState(blobId, 'verified', { verified_at: Date.now() });
}

test('a restore rebuilds the exact bytes and matches the blob id', async () => {
  const { db, dir } = freshDb();
  const parts = [crypto.randomBytes(2 * MB), crypto.randomBytes(1 * MB + 7)];
  const blobId = crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
  await seedArchived(db, { parts, blobId });

  const driver = fakeDriver(parts);
  const client = createArchiveClient({ driver, logger: silence });
  const out = path.join(dir, 'out.bin');
  const result = await restoreBlob({ db, client, blobId, toPath: out });

  assert.equal(result.sha256, blobId);
  assert.equal(fs.readFileSync(out).equals(Buffer.concat(parts)), true);
  assert.equal(result.partCount, 2);
  await cleanup(db, dir);
});

test('restoring by name resolves through the source table', async () => {
  const { db, dir } = freshDb();
  const parts = [crypto.randomBytes(MB)];
  const blobId = crypto.createHash('sha256').update(parts[0]).digest('hex');
  await seedArchived(db, { name: 'aBcD1234', parts, blobId });

  const client = createArchiveClient({ driver: fakeDriver(parts), logger: silence });
  const result = await restoreByName({ db, client, name: 'aBcD1234', toPath: path.join(dir, 'by-name.bin') });
  assert.equal(result.blobId, blobId);
  await cleanup(db, dir);
});

test('an unknown blob fails with a message a human can act on', async () => {
  const { db, dir } = freshDb();
  const client = createArchiveClient({ driver: fakeDriver([]), logger: silence });
  await assert.rejects(
    restoreBlob({ db, client, blobId: 'e'.repeat(64), toPath: path.join(dir, 'x.bin') }),
    /not in the archive index/
  );
  await assert.rejects(
    restoreByName({ db, client, name: 'never-uploaded', toPath: path.join(dir, 'y.bin') }),
    /is not archived/
  );
  await cleanup(db, dir);
});

test('a blob with a row but no parts refuses to produce an empty file', async () => {
  const { db, dir } = freshDb();
  await db.archiveUpsertBlob({ blobId: 'a'.repeat(64), size: 10 * MB });
  const client = createArchiveClient({ driver: fakeDriver([]), logger: silence });
  await assert.rejects(
    restoreBlob({ db, client, blobId: 'a'.repeat(64), toPath: path.join(dir, 'z.bin') }),
    /no recorded parts/
  );
  assert.equal(fs.existsSync(path.join(dir, 'z.bin')), false);
  await cleanup(db, dir);
});

test('a damaged part is caught by the per-part hash before assembly', async () => {
  const { db, dir } = freshDb();
  const parts = [crypto.randomBytes(2 * MB), crypto.randomBytes(MB)];
  const blobId = crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');
  await seedArchived(db, { parts, blobId });

  const damaged = [parts[0], Buffer.alloc(parts[1].length, 9)];
  const client = createArchiveClient({ driver: fakeDriver(damaged), logger: silence });
  await assert.rejects(
    restoreBlob({ db, client, blobId, toPath: path.join(dir, 'damaged.bin') }),
    /checksum mismatch/
  );
  await cleanup(db, dir);
});

test('part rows are translated to the shape the client expects', () => {
  const mapped = toClientParts([{ part_no: 3, channel_id: '-100', message_id: '77', size: '99', sha256: 'a'.repeat(64) }]);
  assert.deepEqual(mapped[0], {
    partNo: 3, channelId: '-100', messageId: 77, accessHash: null, size: 99, sha256: 'a'.repeat(64),
  });
  assert.deepEqual(toClientParts([]), []);
  assert.deepEqual(toClientParts([{ part_no: 1 }]), [], 'a part without a message id is not restorable');
});

test('verifyBlob reports ok for an intact blob and never leaves temp files behind', async () => {
  const { db, dir } = freshDb();
  const parts = [crypto.randomBytes(MB)];
  const blobId = crypto.createHash('sha256').update(parts[0]).digest('hex');
  await seedArchived(db, { parts, blobId });

  const client = createArchiveClient({ driver: fakeDriver(parts), logger: silence });
  const result = await verifyBlob({ db, client, blobId, tmpDir: dir });
  assert.equal(result.ok, true);
  assert.equal(result.got, blobId);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.startsWith('verify-')), []);
  await cleanup(db, dir);
});

test('verifyBlob reports a mismatch instead of throwing', async () => {
  const { db, dir } = freshDb();
  const parts = [crypto.randomBytes(MB)];
  const blobId = crypto.createHash('sha256').update(parts[0]).digest('hex');
  await seedArchived(db, { parts, blobId });

  const client = createArchiveClient({ driver: fakeDriver([Buffer.alloc(MB, 1)]), logger: silence });
  const result = await verifyBlob({ db, client, blobId, tmpDir: dir });
  assert.equal(result.ok, false);
  assert.match(String(result.error || result.got), /mismatch|checksum/);
  await cleanup(db, dir);
});

test('the audit samples verified blobs and counts failures', async () => {
  const { db, dir } = freshDb();
  const good = [crypto.randomBytes(MB)];
  const goodId = crypto.createHash('sha256').update(good[0]).digest('hex');
  await seedArchived(db, { name: 'good', parts: good, blobId: goodId });

  const bad = [crypto.randomBytes(MB)];
  const badId = crypto.createHash('sha256').update(bad[0]).digest('hex');
  await db.archiveUpsertBlob({ blobId: badId, size: bad[0].length });
  await db.archiveRecordPart({
    blobId: badId, partNo: 1, channelId: '900', messageId: 599, size: bad[0].length,
    sha256: crypto.createHash('sha256').update(bad[0]).digest('hex'),
  });
  await db.archiveSetBlobState(badId, 'verified', { verified_at: Date.now() + 1 });

  // The driver holds the good bytes under 500 and nothing under 599.
  const client = createArchiveClient({ driver: fakeDriver(good), logger: silence });
  const result = await audit({ db, client, count: 5, logger: silence });

  assert.equal(result.checked, 2);
  assert.equal(result.passed, 1);
  assert.equal(result.failures, 1);
  await cleanup(db, dir);
});

test('resolveName falls back to the files table when no source was scanned', async () => {
  const { db, dir } = freshDb();
  await db.recordFile({
    name: 'noSource', ownerHash: null, originalName: 'x.bin', mime: 'application/octet-stream',
    size: 10, expiresAt: null, sha256: 'b'.repeat(64),
  });
  const resolved = await resolveName(db, 'noSource');
  assert.equal(resolved, 'b'.repeat(64));
  assert.equal(await resolveName(db, 'missing'), null);
  await cleanup(db, dir);
});
