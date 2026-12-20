'use strict';

// Phase 0 is an accounting exercise: if the numbers are wrong, the backfill
// schedule is wrong. These tests pin the parts of the report a human reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyse, formatReport, formatBytes, mimeClass, bucketFor, locate, renditionHeights,
} = require('../src/archive/inventory');

const MB = 1024 * 1024;
const GB = 1024 * MB;

const discordRow = (name, size, extra = {}) => ({
  name,
  original_name: `${name}.bin`,
  mime: 'application/octet-stream',
  size,
  storage: 'discord',
  bot_id: 'primary',
  channel_id: '111',
  message_id: '222',
  attachment_id: '333',
  status: 'ready',
  ...extra,
});

const hfRow = (name, size, extra = {}) => ({
  name,
  original_name: `${name}.mp4`,
  mime: 'video/mp4',
  size,
  storage: 'hf',
  account_id: 'acct-1',
  object_key: `objects/${name}`,
  status: 'ready',
  ...extra,
});

test('counts files and bytes per storage backend', () => {
  const report = analyse([discordRow('a', 100), hfRow('b', 4 * GB), discordRow('c', 200)]);
  assert.equal(report.files, 3);
  assert.equal(report.bytes, 4 * GB + 300);
  assert.deepEqual(report.byStorage.discord, { files: 2, bytes: 300 });
  assert.deepEqual(report.byStorage.hf, { files: 1, bytes: 4 * GB });
});

test('a row with no usable byte location is reported, not silently dropped', () => {
  const report = analyse([
    discordRow('ok', 10),
    { name: 'nomsg', size: 10, storage: 'discord', status: 'ready' },
    { name: 'nokey', size: 10, storage: 'hf', account_id: 'acct-1', status: 'ready' },
    { name: 'weird', size: 10, storage: 's3', status: 'ready' },
  ]);
  assert.equal(report.unarchivable.length, 3);
  assert.match(report.warnings.join(' '), /cannot be archived/);
  // The reachable row still counts in the totals.
  assert.equal(report.files, 4);
});

test('sha256 duplicates are collapsed to one upload', () => {
  const sha = 'a'.repeat(64);
  const report = analyse([
    discordRow('one', 2 * GB, { sha256: sha }),
    discordRow('two', 2 * GB, { sha256: sha }),
    discordRow('three', 2 * GB, { sha256: sha }),
  ]);
  assert.equal(report.duplicates.bySha256.groups, 1);
  assert.equal(report.duplicates.bySha256.redundantFiles, 2);
  assert.equal(report.duplicates.bySha256.redundantBytes, 4 * GB);
  assert.equal(report.incremental, 2 * GB);
});

test('size+mime duplicates count only when sha256 is unknown', () => {
  const rows = [
    discordRow('x', 5 * GB, { mime: 'video/mp4' }),
    discordRow('y', 5 * GB, { mime: 'video/mp4' }),
  ];
  // Two different videos of the same size must NOT be called duplicates.
  assert.equal(analyse(rows).duplicates.byFingerprint.groups, 0);

  const same = [
    { name: 'p1', original_name: 'clip.mov', mime: 'video/quicktime', size: 700 * MB, storage: 'hf', account_id: 'a', object_key: 'k1' },
    { name: 'p2', original_name: 'clip.mov', mime: 'video/quicktime', size: 700 * MB, storage: 'hf', account_id: 'a', object_key: 'k2' },
  ];
  const report = analyse(same);
  assert.equal(report.duplicates.byFingerprint.groups, 1);
  assert.equal(report.duplicates.byFingerprint.redundantBytes, 700 * MB);
});

test('already-hashed rows are not double counted as fingerprint duplicates', () => {
  const sha = 'b'.repeat(64);
  const report = analyse([
    discordRow('one', GB, { sha256: sha }),
    discordRow('two', GB, { sha256: sha }),
  ]);
  assert.equal(report.duplicates.bySha256.redundantBytes, GB);
  assert.equal(report.duplicates.byFingerprint.groups, 0);
});

test('video ladder is summarised by best stored height', () => {
  const renditions = JSON.stringify([
    { height: 2160, size: 4 * GB },
    { height: 1080, size: GB },
    { height: 720, codec: 'av1', size: 400 * MB },
  ]);
  const report = analyse([hfRow('clip', 9 * GB, { preview_renditions: renditions })]);
  assert.equal(report.videos.files, 1);
  assert.equal(report.videos.withLadder, 1);
  assert.equal(report.videos.withAv1, 1);
  assert.equal(report.videos.heights[2160], 1);
  assert.equal(report.videos.source4kCandidates, 1);
  assert.equal(report.ladderBytes, 4 * GB + GB + 400 * MB);
});

test('a video with no ladder is counted but not credited with heights', () => {
  const report = analyse([hfRow('raw', 2 * GB)]);
  assert.equal(report.videos.files, 1);
  assert.equal(report.videos.withLadder, 0);
  assert.deepEqual(report.videos.heights, {});
});

test('broken rendition JSON degrades to "no ladder" instead of throwing', () => {
  const report = analyse([hfRow('bad', GB, { preview_renditions: '{not json' })]);
  assert.equal(report.videos.withLadder, 0);
  assert.equal(report.videos.files, 1);
});

test('expiring rows are counted separately and do not break totals', () => {
  const now = 1_000_000;
  const report = analyse([
    discordRow('soon', 100, { expires_at: now + 1000 }),
    discordRow('later', 100, { expires_at: now - 1000 }),
    discordRow('forever', 100),
  ], { now });
  assert.equal(report.expiring, 1);
  assert.equal(report.expiringBytes, 100);
  assert.equal(report.bytes, 300);
});

test('an empty backend produces a warning, not a crash', () => {
  const report = analyse([]);
  assert.equal(report.files, 0);
  assert.match(report.warnings.join(' '), /no rows/);
  assert.match(formatReport(report), /Catbox archive inventory/);
});

test('size buckets cover every row', () => {
  const rows = [
    discordRow('a', 500 * 1024),
    discordRow('b', 5 * MB),
    discordRow('c', 50 * MB),
    discordRow('d', 500 * MB),
    discordRow('e', 5 * GB),
    discordRow('f', 50 * GB),
  ];
  const report = analyse(rows);
  const total = Object.values(report.sizeBuckets).reduce((sum, bucket) => sum + bucket.files, 0);
  assert.equal(total, rows.length);
  assert.equal(report.sizeBuckets['<1 MB'].files, 1);
  assert.equal(report.sizeBuckets['>10 GB'].files, 1);
});

test('helpers classify the way the report claims', () => {
  assert.equal(mimeClass('video/mp4', 'a.mp4'), 'video');
  assert.equal(mimeClass('', 'a.MKV'), 'video');
  assert.equal(mimeClass('image/heic', 'a.heic'), 'image');
  assert.equal(mimeClass('audio/flac', 'a.flac'), 'audio');
  assert.equal(mimeClass('', 'a.7z'), 'archive');
  assert.equal(mimeClass('text/plain', 'a.txt'), 'document');
  assert.equal(bucketFor(0), '<1 MB');
  assert.equal(bucketFor(20 * GB), '>10 GB');
  assert.equal(locate({ storage: 'discord', message_id: 1, channel_id: 2 }).ok, true);
  assert.equal(locate({ storage: 'hf', account_id: 'a', object_key: 'k' }).ok, true);
  assert.equal(locate({ storage: 'hf', account_id: 'a' }).ok, false);
  assert.equal(renditionHeights({ preview_renditions: JSON.stringify([{ height: 720 }]) })[0], 720);
  assert.deepEqual(renditionHeights({ preview_renditions: 'nope' }), []);
});

test('formatBytes stays readable across the range', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(3 * GB), '3 GB');
  assert.equal(formatBytes(2.5 * 1024 * GB), '2.5 TB');
});

test('the formatted report mentions the decisions it informs', () => {
  const report = analyse([
    discordRow('one', 2 * GB, { sha256: 'c'.repeat(64) }),
    discordRow('two', 2 * GB, { sha256: 'c'.repeat(64) }),
    hfRow('clip', 4 * GB, { preview_renditions: JSON.stringify([{ height: 2160, size: GB }]) }),
  ]);
  const text = formatReport(report);
  assert.match(text, /duplicates/);
  assert.match(text, /4K available/);
  assert.match(text, /upload after dedupe/);
});
