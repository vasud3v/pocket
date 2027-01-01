'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gc = require('../scripts/hf-orphan-gc');

test('orphan-gc: protects system files and backups prefixes', () => {
  assert.equal(gc.isProtectedPath('README.md'), true);
  assert.equal(gc.isProtectedPath('.gitattributes'), true);
  assert.equal(gc.isProtectedPath('backups/db.tar.zst'), true);
  assert.equal(gc.isProtectedPath('metadata/index.json'), true);
  assert.equal(gc.isProtectedPath('vault/user/item/file.mp4'), false);
});

test('orphan-gc: collects all referenced keys and respects active jobs', () => {
  const referenced = gc.collectReferencedKeys({
    files: [
      {
        name: 'migrated.mp4',
        object_key: 'a/orig.mp4',
        original_dropped: true,
        preview_key: 'a/preview.mp4',
        preview_renditions: JSON.stringify([{ height: 720, key: 'a/720.mp4' }]),
      },
      {
        name: 'active.mp4',
        object_key: 'b/orig.mp4',
        original_dropped: true, // protected because in activeJobNames
      },
    ],
    transferFiles: [{ object_key: 'c/staging.mp4' }],
    activeJobNames: new Set(['active.mp4']),
  });
  assert.equal(referenced.has('a/orig.mp4'), false);
  assert.equal(referenced.has('a/preview.mp4'), true);
  assert.equal(referenced.has('a/720.mp4'), true);
  assert.equal(referenced.has('b/orig.mp4'), true);
  assert.equal(referenced.has('c/staging.mp4'), true);
});

test('orphan-gc: only flags unreferenced files older than grace period', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00Z');
  const referenced = new Set(['keep/video.mp4']);
  const hfObjects = [
    { type: 'file', path: 'keep/video.mp4', size: 100, lastCommit: { date: '2026-12-01T00:00:00Z' } },
    { type: 'file', path: 'stale/orphan.mp4', size: 500, lastCommit: { date: '2026-12-25T00:00:00Z' } },
    { type: 'file', path: 'fresh/upload.mp4', size: 300, lastCommit: { date: '2027-01-01T06:00:00Z' } },
    { type: 'file', path: 'unknown/nodate.mp4', size: 200 },
    { type: 'file', path: 'backups/state.tar', size: 900, lastCommit: { date: '2026-12-01T00:00:00Z' } },
    { type: 'directory', path: 'stale', size: 0 },
  ];
  const orphans = gc.findOrphans(hfObjects, referenced, { nowMs, graceHours: 24 });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].key, 'stale/orphan.mp4');
  assert.equal(orphans[0].size, 500);
});
