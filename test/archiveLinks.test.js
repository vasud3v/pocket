'use strict';

// The source->blob link is the only thing that makes restore-by-name possible, and
// it is written by one process (the uploader) and re-written by another (the crawl),
// every session. These tests pin the rule that keeps them from fighting: a crawl
// that knows no blob id must never clear one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mparch-links-'));
  process.env.DATA_DIR = dir;
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}src${path.sep}`)) delete require.cache[key];
  }
  const db = require('../src/db');
  db.getDb();
  return { db, dir };
}

const BLOB = 'c'.repeat(64);

test('a re-crawl with no blob id keeps the link the uploader wrote', async () => {
  const { db, dir } = freshDb();
  try {
    await db.archiveUpsertBlob({ blobId: BLOB, size: 10 });
    await db.archiveUpsertSource({ name: 'hf:a:obj', storage: 'hf-orphan', sourceRef: { accountId: 'a', objectKey: 'obj' } });
    assert.equal((await db.archiveSourcesFor(BLOB)).length, 0, 'a fresh crawl records no blob id');

    await db.archiveUpsertSource({ name: 'hf:a:obj', blobId: BLOB, storage: 'hf-orphan' });
    assert.equal((await db.archiveSourcesFor(BLOB)).length, 1, 'the uploader links it');

    // Next session, the crawler sees the object again and upserts without a blob id.
    await db.archiveUpsertSource({ name: 'hf:a:obj', storage: 'hf-orphan', sourceRef: { accountId: 'a', objectKey: 'obj' } });
    const linked = await db.archiveSourcesFor(BLOB);
    assert.equal(linked.length, 1, 'the link must survive a crawl that carries no blob id');
    assert.equal(linked[0].blob_id, BLOB);
  } finally {
    try { await db.closeDb(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an explicit link still replaces an old one', async () => {
  const { db, dir } = freshDb();
  try {
    const other = 'd'.repeat(64);
    await db.archiveUpsertBlob({ blobId: BLOB, size: 10 });
    await db.archiveUpsertBlob({ blobId: other, size: 10 });
    await db.archiveUpsertSource({ name: 'hf:a:obj', blobId: BLOB, storage: 'hf-orphan' });
    await db.archiveUpsertSource({ name: 'hf:a:obj', blobId: other, storage: 'hf-orphan' });
    const row = await db.archiveGetSource('hf:a:obj');
    assert.equal(row.blob_id, other);
  } finally {
    try { await db.closeDb(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a source the provider says is gone stops starving the queue', async () => {
  // Deleted Discord messages were retried first, every session, forever. The
  // provider's 404 now records reachable=0 and selection skips it; a later crawl
  // sets it back to 1, so nothing is lost by accident.
  const { db, dir } = freshDb();
  try {
    await db.archiveUpsertSource({ name: 'discord:c:1:2', storage: 'discord-orphan', sourceRef: { channelId: 'c', messageId: '1', attachmentId: '2' } });
    assert.equal((await db.archiveUnresolvedSources(10)).length, 1);
    assert.equal(await db.archiveSetSourceReachable('discord:c:1:2', 0), 1);
    assert.equal((await db.archiveUnresolvedSources(10)).length, 0, 'an unreachable source is not offered for staging');

    // The crawl sees it again (it is back), and it is offered again.
    await db.archiveUpsertSource({ name: 'discord:c:1:2', storage: 'discord-orphan', sourceRef: { channelId: 'c', messageId: '1', attachmentId: '2' } });
    assert.equal((await db.archiveUnresolvedSources(10)).length, 1);
  } finally {
    try { await db.closeDb(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
