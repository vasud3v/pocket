'use strict';

// When a lossless remux makes the stored original a duplicate, we delete it.
// These tests cover the three places that has to be correct: the derivative
// reports it, the row records it, and every reader falls back to the preview.
require('../bootstrap'); // this checkout lives inside a folder named node_modules
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROJECT = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-drop-'));
process.env.DATA_DIR = dir;
process.env.DISCORD_TRANSPORT = 'mock';

const db = require('../src/db');
const { getStorage } = require('../src/storage');
const { dropRedundantOriginal } = require('../src/hfUpload');

test.after(() => {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows */ }
});

const baseRow = {
  name: 'abcdef0123456789abcd.mkv',
  storage: 'hf',
  account_id: 'pub',
  object_key: 'f/ab/cd/abcdef0123456789abcd.mkv',
  mime: 'video/x-matroska',
  size: 900,
  preview_key: 'f/ab/cd/abcdef0123456789abcd.mp4',
  preview_url: 'https://cdn.example/abcdef.mp4',
  preview_status: 'ready',
  preview_mime: 'video/mp4',
  cdn_url: 'https://cdn.example/abcdef.mkv',
};

test('the column exists and defaults to "original kept"', () => {
  const row = db.insertFile
    ? null
    : null;
  assert.equal(row, null); // placeholder so the real assertion below is obvious
  const columns = db.getDb().prepare('PRAGMA table_info(files)').all().map(r => r.name);
  assert.ok(columns.includes('original_dropped'), 'migration must add the column');
  const info = db.getDb().prepare('PRAGMA table_info(files)').all().find(r => r.name === 'original_dropped');
  assert.equal(info.dflt_value, '0', 'existing rows keep their original');
});

test('marking the original dropped is what ?original=1 reads', () => {
  db.getDb().prepare(`INSERT INTO files (name, original_name, mime, size, uploaded_at, storage, object_key, preview_key, preview_url, preview_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    baseRow.name, 'source.mkv', baseRow.mime, baseRow.size, Date.now(), 'hf', baseRow.object_key,
    baseRow.preview_key, baseRow.preview_url, 'ready',
  );
  const before = db.getFile(baseRow.name);
  assert.ok(!before.original_dropped, 'a fresh row keeps its original');
  db.setFilePreview(baseRow.name, { originalDropped: true });
  assert.equal(db.getFile(baseRow.name).original_dropped, 1);
  db.setFilePreview(baseRow.name, { originalDropped: false });
  assert.equal(db.getFile(baseRow.name).original_dropped, 0, 'the flag can be cleared');
});

test('a dropped original is served from the preview, not the object key', async () => {
  const storage = getStorage();
  const dropped = { ...baseRow, original_dropped: 1 };
  // With no live account the resolver falls back to the stored URLs, which is
  // exactly the branch a retired bucket takes - and it must pick the preview.
  const asOriginal = await storage.resolve(dropped, { original: true });
  assert.equal(asOriginal, baseRow.preview_url, '?original=1 must not 404 after the drop');
  const requested = await storage.resolveRequest(dropped, { original: true, method: 'GET' });
  assert.equal(requested.url, baseRow.preview_url);

  // Before the drop the original object is what a caller asking for it gets.
  const kept = { ...baseRow, original_dropped: 0 };
  const keptUrl = await storage.resolve(kept, { original: true });
  assert.equal(keptUrl, baseRow.cdn_url);
});

test('dropping the original marks the row first, then removes the object', async () => {
  const name = 'abcdef0123456789abcd.mkv';
  const calls = [];
  const pool = {
    removeObject: async (accountId, key, size) => {
      // The row must already say "dropped" when the object goes, so a crash
      // between the two steps can never leave a dead link.
      assert.equal(db.getFile(name).original_dropped, 1, 'metadata is written first');
      calls.push({ accountId, key, size });
      if (key.endsWith('.fail')) throw new Error('bucket said no');
    },
  };
  const result = await dropRedundantOriginal(pool, name, baseRow.object_key, 'pub');
  assert.deepEqual(result, { dropped: true, bytesFreed: 900 });
  assert.deepEqual(calls, [{ accountId: 'pub', key: baseRow.object_key, size: 900 }]);

  // A failed object delete is not fatal: the file still serves, the row is
  // still marked, and the failure is reported rather than thrown.
  db.setFilePreview(name, { originalDropped: false });
  // Without an explicit account the row's own account_id is used.
  db.getDb().prepare('UPDATE files SET account_id = ? WHERE name = ?').run('from-row', name);
  const fromRow = await (async () => {
    const seen = [];
    await dropRedundantOriginal({ removeObject: async (a) => seen.push(a) }, name, 'k2');
    return seen;
  })();
  assert.deepEqual(fromRow, ['from-row'], 'the row is the fallback');

  db.setFilePreview(name, { originalDropped: false });
  const failing = await dropRedundantOriginal(pool, name, 'somewhere.fail', 'pub');
  assert.equal(failing.dropped, true);
  assert.equal(failing.bytesFreed, 0);
  assert.match(failing.error, /bucket said no/);
  assert.equal(db.getFile(name).original_dropped, 1);

  // A missing row is a no-op, not a crash.
  const gone = await dropRedundantOriginal(pool, 'nosuchfile.mp4', 'x');
  assert.equal(gone.dropped, false);
});
