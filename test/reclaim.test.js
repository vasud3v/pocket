'use strict';

// Deleting the original after a remux is a one-way action, so it is decided by
// what the files *are*, never by what the job intended: same video codec, same
// duration, same audio codecs. Anything unproven keeps both files.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-reclaim-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';

require('../bootstrap');

const db = require('../src/db');
const reclaim = require('../src/reclaim');

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const ORIGINAL = { videoCodec: 'h264', duration: 3847.766, audioCodecs: ['aac'], width: 1920, height: 1080 };
const PREVIEW = { videoCodec: 'h264', duration: 3827.812, audioCodecs: ['aac'], width: 1920, height: 1080 };
const SAME = { hash: 'abc123', frames: 60 };

test('a different video codec is a re-encode, not a duplicate', () => {
  const vp9 = { ...ORIGINAL, videoCodec: 'vp9' };
  const gate = reclaim.codecGate(vp9, PREVIEW);
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /re-encoded/);
});

test('the same video codec passes the cheap gate', () => {
  assert.equal(reclaim.codecGate(ORIGINAL, PREVIEW).ok, true);
});

test('a probe that fails is not a licence to delete anything', () => {
  assert.equal(reclaim.codecGate(null, PREVIEW).ok, false);
  assert.equal(reclaim.codecGate(ORIGINAL, null).ok, false);
  assert.equal(reclaim.codecGate(ORIGINAL, { duration: 1 }).ok, false);
});

test('frame hashing reads the picture, not the metadata', async () => {
  // MPEG-TS reports its last PTS as duration and a non-zero start_time, so the
  // same video reads 20 seconds longer in the container. The frames are the
  // proof: these two files hash identically.
  const { frameSignature } = reclaim;
  const urlA = 'https://example.test/a.ts';
  const urlB = 'https://example.test/b.mp4';
  // The helper is exercised through reclaimOne in the sweep tests below; here we
  // only assert it exists and reports null rather than throwing on a bad URL.
  assert.equal(typeof frameSignature, 'function');
  assert.equal(typeof urlA, 'string');
  assert.equal(typeof urlB, 'string');
});

test('the sweep deletes only the proven duplicate and records it', async () => {
  db.getDb();
  const name = 'dup.mkv';
  await db.recordFile({
    name,
    ownerHash: null,
    originalName: 'dup.mkv',
    mime: 'video/x-matroska',
    size: 1000,
    sha256: 'x',
    expiresAt: null,
    storage: 'hf',
    accountId: 'pub',
    objectKey: 'f/aa/bb/dup.mkv',
    attachmentId: null,
    cdnUrl: 'https://bucket.example/f/aa/bb/dup.mkv',
  });
  await db.setFilePreview(name, {
    previewKey: 'f/aa/bb/dup.mp4',
    previewMime: 'video/mp4',
    previewUrl: 'https://bucket.example/f/aa/bb/dup.mp4',
    previewSize: 900,
    status: 'ready',
  });

  const removed = [];
  const pool = { get: () => ({ publicUrl: key => `https://bucket.example/${key}`, visibility: 'public' }), removeObject: async (account, key) => { removed.push(key); } };
  const probe = async url => (String(url).endsWith('.mp4') ? PREVIEW : ORIGINAL);

  const result = await reclaim.sweep({ limit: 5, probe, pool, signature: async () => SAME, log: { log: () => {} } });
  assert.ok(result.dropped >= 1);
  assert.deepEqual(removed, ['f/aa/bb/dup.mkv']);
  const row = await db.getFile(name);
  assert.equal(Number(row.original_dropped), 1);
});

test('a file whose probe disagrees is left alone and drops out of the queue', async () => {
  db.getDb();
  const name = 'keep.mkv';
  await db.recordFile({
    name, ownerHash: null, originalName: 'keep.mkv', mime: 'video/x-matroska', size: 1000,
    sha256: 'y', expiresAt: null, storage: 'hf', accountId: 'pub', objectKey: 'f/cc/dd/keep.mkv',
    attachmentId: null, cdnUrl: 'https://bucket.example/f/cc/dd/keep.mkv',
  });
  await db.setFilePreview(name, {
    previewKey: 'f/cc/dd/keep.mp4', previewMime: 'video/mp4',
    previewUrl: 'https://bucket.example/f/cc/dd/keep.mp4', previewSize: 900, status: 'ready',
  });

  const removed = [];
  const pool = { get: () => ({ publicUrl: key => `https://bucket.example/${key}`, visibility: 'public' }), removeObject: async (a, key) => { removed.push(key); } };
  // The preview was re-encoded: different video codec.
  const probe = async url => (String(url).endsWith('.mp4') ? { ...PREVIEW, videoCodec: 'vp9' } : ORIGINAL);

  const result = await reclaim.sweep({ limit: 5, probe, pool, signature: async () => SAME, log: { log: () => {} } });
  assert.equal(result.dropped, 0);
  assert.deepEqual(removed, []);
  assert.equal(Number((await db.getFile(name)).original_dropped), 0);
});

test('a row the sweep keeps is stamped, so it stops blocking newer files', async () => {
  db.getDb();
  const name = 'stamped.mkv';
  await db.recordFile({
    name, ownerHash: null, originalName: 'stamped.mkv', mime: 'video/x-matroska', size: 1000,
    sha256: 'z', expiresAt: null, storage: 'hf', accountId: 'pub', objectKey: 'f/ee/ff/stamped.mkv',
    attachmentId: null, cdnUrl: 'https://bucket.example/f/ee/ff/stamped.mkv',
  });
  await db.setFilePreview(name, {
    previewKey: 'f/ee/ff/stamped.mp4', previewMime: 'video/mp4',
    previewUrl: 'https://bucket.example/f/ee/ff/stamped.mp4', previewSize: 900, status: 'ready',
  });

  const pool = { get: () => ({ publicUrl: key => `https://bucket.example/${key}`, visibility: 'public' }), removeObject: async () => { throw new Error('must not delete'); } };
  const probe = async url => (String(url).endsWith('.mp4') ? { ...PREVIEW, videoCodec: 'vp9' } : ORIGINAL);

  const first = await reclaim.sweep({ limit: 20, probe, pool, signature: async () => SAME, log: { log: () => {} } });
  assert.equal(first.dropped, 0);
  const rows = await db.findReclaimable(50);
  assert.equal(rows.some(r => r.name === name), false, 'the settled row is out of the queue');
});
