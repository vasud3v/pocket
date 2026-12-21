'use strict';

// P2 contract: rows → manifest → archive tables, with no double counting and no
// second run changing anything. These are the numbers the backfill schedule is
// built on, so they are pinned.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildManifest, backfillOrder, hintKey, normaliseSha } = require('../src/archive/manifest');
const { scan } = require('../src/archive/scan');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const row = (name, extra = {}) => ({
  name,
  original_name: extra.original_name || `${name}.mp4`,
  mime: extra.mime || 'video/mp4',
  size: extra.size === undefined ? 100 * MB : extra.size,
  storage: extra.storage || 'discord',
  bot_id: 'primary',
  channel_id: '111',
  message_id: `m-${name}`,
  attachment_id: `a-${name}`,
  sha256: extra.sha256 === undefined ? null : extra.sha256,
  status: 'ready',
  ...extra,
});

test('rows sharing a sha256 become one blob with many sources', () => {
  const manifest = buildManifest([
    row('one', { sha256: SHA_A }),
    row('two', { sha256: SHA_A }),
    row('three', { sha256: SHA_A }),
  ]);
  assert.equal(manifest.stats.blobs, 1);
  assert.equal(manifest.stats.duplicateRows, 2);
  assert.equal(manifest.blobs[0].sources.length, 3);
  assert.equal(manifest.stats.uniqueBytes, 100 * MB);
  assert.equal(manifest.stats.bytes, 300 * MB);
});

test('rows without a hash are provisional and explicitly deferred', () => {
  const manifest = buildManifest([row('noHash')]);
  assert.equal(manifest.stats.blobs, 1);
  assert.equal(manifest.stats.provisionalBlobs, 1);
  assert.equal(manifest.blobs[0].needsHash, true);
  assert.equal(manifest.blobs[0].blobId, null);
  assert.equal(manifest.stats.needsHashBytes, 100 * MB);
});

test('a hashed row is never merged into a provisional group', () => {
  // Same size, same name, one hashed and one not: they might be the same bytes,
  // but "might" is not good enough to make one blob out of two.
  const manifest = buildManifest([
    row('hashed', { sha256: SHA_A }),
    row('unhashed'),
  ]);
  assert.equal(manifest.stats.blobs, 2);
  assert.equal(manifest.stats.hashedBlobs, 1);
  assert.equal(manifest.stats.provisionalBlobs, 1);
});

test('an invalid or truncated sha256 is treated as unknown, not trusted', () => {
  assert.equal(normaliseSha('abc'), null);
  assert.equal(normaliseSha('A'.repeat(64)), 'a'.repeat(64));
  assert.equal(normaliseSha(null), null);
  const manifest = buildManifest([row('bad', { sha256: 'not-a-hash' })]);
  assert.equal(manifest.blobs[0].needsHash, true);
});

test('a row with no usable byte location is reported, never planned', () => {
  const manifest = buildManifest([
    row('ok', { sha256: SHA_A }),
    { name: 'nomsg', size: 10, storage: 'discord', status: 'ready' },
    { name: 'nokey', size: 10, storage: 'hf', account_id: 'a' },
  ]);
  assert.equal(manifest.stats.missingLocation, 2);
  assert.equal(manifest.unarchivable.length, 2);
  assert.equal(manifest.stats.blobs, 1);
  assert.match(manifest.unarchivable[0].reason, /message_id/);
});

test('the source reference keeps exactly what the restore path needs', () => {
  const manifest = buildManifest([
    row('d', { sha256: SHA_A, bot_id: 'primary', channel_id: '9', message_id: '77', attachment_id: 'att' }),
    row('h', {
      sha256: SHA_B, storage: 'hf', account_id: 'acct-1', object_key: 'objects/x.mp4', mime: 'video/mp4',
    }),
  ]);
  const discord = manifest.blobs.find(b => b.blobId === SHA_A).sources[0];
  assert.deepEqual(discord.sourceRef, { botId: 'primary', channelId: '9', messageId: '77', attachmentId: 'att' });
  const hf = manifest.blobs.find(b => b.blobId === SHA_B).sources[0];
  assert.deepEqual(hf.sourceRef, { accountId: 'acct-1', objectKey: 'objects/x.mp4' });
});

test('the backfill order is smallest-first, hashed before provisional', () => {
  const manifest = buildManifest([
    row('big', { sha256: SHA_A, size: 4 * GB }),
    row('small', { sha256: SHA_B, size: 2 * MB }),
    row('unknown', { size: MB }),
  ]);
  const order = backfillOrder(manifest.blobs);
  assert.equal(order[0].size, 2 * MB);
  assert.equal(order.at(-1).needsHash, true);
});

test('--limit stops adding blobs instead of silently truncating bytes', () => {
  const manifest = buildManifest([
    row('a', { sha256: SHA_A }),
    row('b', { sha256: SHA_B }),
    row('c', { sha256: 'c'.repeat(64) }),
  ], { limit: 2 });
  assert.equal(manifest.stats.blobs, 2);
  assert.equal(manifest.stats.skippedByLimit, 1);
});

/* ------------------------------ against a DB ----------------------------- */

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-scan-'));
  process.env.DATA_DIR = dir;
  // A fresh module registry per test file, so config picks up DATA_DIR.
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  }
  const db = require('../src/db');
  db.getDb();
  return { db, dir };
}

// Windows will not delete a directory whose SQLite file is still open, so the
// handle is closed first. A cleanup failure must not mask a test failure.
async function cleanup(db, dir) {
  try { await db.closeDb(); } catch { /* already closed */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
}

test('scan writes blobs and sources, and a second run changes nothing', async () => {
  const { db, dir } = freshDb();
  const rows = [
    row('one', { sha256: SHA_A }),
    row('two', { sha256: SHA_A }),
    row('other', { sha256: SHA_B }),
    row('unhashed'),
  ];

  const first = await scan(db, { rows, dryRun: false });
  assert.equal(first.applied.blobsCreated, 2, 'two hashed blobs');
  assert.equal(first.applied.sourcesWritten, 3, 'three sources landed on hashed blobs');
  assert.equal(first.applied.skipped, 1, 'the unhashed row is deferred');

  const stats = await db.archiveStats();
  const pending = stats.byState.find(row2 => row2.state === 'pending');
  assert.equal(pending.files, 2);

  const second = await scan(db, { rows, dryRun: false });
  assert.equal(second.applied.blobsCreated, 0, 'nothing new the second time');
  assert.equal(second.applied.blobsExisting, 2);
  const after = await db.archiveStats();
  assert.deepEqual(after.byState, stats.byState, 'row counts are unchanged');

  await cleanup(db, dir);
});

test('a scan does not revive a source the provider already confirmed 404', async () => {
  const { db, dir } = freshDb();
  const rows = [row('one', { sha256: SHA_A })];
  await scan(db, { rows, dryRun: false });
  const sources = await db.archiveSourcesFor(SHA_A);
  assert.equal(sources.length, 1);
  const sourceName = sources[0].name;
  // The backfill tried to fetch it and the provider answered 404.
  await db.archiveSetSourceReachable(sourceName, 0);
  assert.equal((await db.archiveGetSource(sourceName)).reachable, 0);

  // The next scan rebuilds the same manifest from metadata rows; it must NOT
  // flip reachable back to 1 (that made the backfill retry the same 404
  // objects ahead of real work on every session).
  const again = await scan(db, { rows, dryRun: false });
  assert.equal(again.applied.sourcesWritten, 0, 'unreachable source is left alone');
  assert.equal((await db.archiveGetSource(sourceName)).reachable, 0);
  assert.ok(again.applied.skipped >= 1);

  await cleanup(db, dir);
});

test('a dry run writes nothing at all', async () => {
  const { db, dir } = freshDb();
  const result = await scan(db, { rows: [row('x', { sha256: SHA_A })], dryRun: true });
  assert.equal(result.applied.blobsCreated, 1);
  const stats = await db.archiveStats();
  assert.equal(stats.byState.length, 0, 'no rows written');
  await cleanup(db, dir);
});

test('blob state, parts and cursors round-trip through the adapter', async () => {
  const { db, dir } = freshDb();
  await db.archiveUpsertBlob({ blobId: SHA_A, size: 5 * MB, mime: 'video/mp4' });
  const stored = await db.archiveGetBlob(SHA_A);
  assert.equal(stored.size, 5 * MB);
  assert.equal(stored.state, 'pending');

  // A pending blob is what the uploader picks up first.
  const pendingBefore = await db.archivePendingBlobs(5);
  assert.equal(pendingBefore.length, 1);
  assert.equal(pendingBefore[0].blob_id, SHA_A);

  const patched = await db.archiveSetBlobState(SHA_A, 'stored', { parts: 2, part_size: 1900 * MB });
  assert.equal(patched.state, 'stored');
  assert.equal(patched.parts, 2);

  // A patch may not rewrite identity or size.
  const guarded = await db.archiveSetBlobState(SHA_A, null, { blob_id: 'z'.repeat(64), size: 1 });
  assert.equal(guarded.size, 5 * MB);

  await db.archiveRecordPart({ blobId: SHA_A, partNo: 1, channelId: '-100123', messageId: 500, size: 1900 * MB, sha256: SHA_B });
  await db.archiveRecordPart({ blobId: SHA_A, partNo: 2, channelId: '-100123', messageId: 501, size: 100 * MB });
  const parts = await db.archivePartsFor(SHA_A);
  assert.deepEqual(parts.map(p => p.part_no), [1, 2]);
  assert.equal(parts[0].message_id, 500);

  await db.upsertArchiveCursor('discord:channel:111', 'msg-900');
  const cursor = await db.archiveGetCursor('discord:channel:111');
  assert.equal(cursor.cursor, 'msg-900');

  // Once uploaded, the blob leaves the pending queue.
  const pendingAfter = await db.archivePendingBlobs(5);
  assert.equal(pendingAfter.length, 0);

  await cleanup(db, dir);
});

test('hintKey is stable across case and mime spelling', () => {
  const a = hintKey({ size: 10, mime: 'Video/MP4', name: 'Clip.MP4' });
  const b = hintKey({ size: 10, mime: 'video/mp4', name: 'clip.mp4' });
  assert.equal(a, b);
  assert.notEqual(a, hintKey({ size: 11, mime: 'video/mp4', name: 'clip.mp4' }));
});
