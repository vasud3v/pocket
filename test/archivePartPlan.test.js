'use strict';

// The part planner is the one piece of the archive that cannot be fixed later:
// if the split is wrong, the bytes on Telegram are unrecoverable and the blob
// has to be re-downloaded from Discord. So the boundaries are pinned here.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planParts, captionFor, parseCaption, partFileName, limitsFor,
  CHUNK_SIZE, PART_SIZE_FREE, PART_SIZE_PREMIUM, MAX_CHUNKS_FREE, MAX_CHUNKS_PREMIUM,
} = require('../src/archive/partPlan');

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

test('a small file is a single part', () => {
  const plan = planParts(10 * MiB);
  assert.equal(plan.count, 1);
  assert.deepEqual(plan.parts[0], { partNo: 1, offset: 0, length: 10 * MiB });
});

test('1.9 GB fits one free-tier message, 2.1 GB does not', () => {
  assert.equal(planParts(1900 * MiB).count, 1);
  assert.equal(planParts(1900 * MiB + 1).count, 2);
});

test('4.2 GB splits into 2 parts with Premium and 3 without', () => {
  const size = Math.round(4.2 * GiB);
  assert.equal(planParts(size, { premium: true }).count, 2);
  assert.equal(planParts(size).count, 3);
});

test('Telegram "4 GB" is 4000 MiB of chunks, not 4 GiB — and we stay under it', () => {
  // 8000 chunks x 512 KiB = 4000 MiB = 4_194_304_000 bytes, while 4 GiB is
  // 4_294_967_296. Two distinct consequences, both pinned here:
  assert.equal(limitsFor({ premium: true }).chunkBudget, 4000 * MiB);
  // 1. The protocol ceiling, not our guess, is what a file may never exceed.
  const clamped = planParts(8 * GiB, { premium: true, partSize: 8 * GiB });
  assert.ok(clamped.partSize <= 4000 * MiB);
  // 2. Our own part size (3900 MiB, headroom) still splits a 4 GiB file, which
  //    is the safe outcome: a 4 GiB blob is 2 messages, never one rejection.
  assert.equal(planParts(3900 * MiB, { premium: true }).count, 1);
  assert.equal(planParts(3900 * MiB + 1, { premium: true }).count, 2);
  assert.equal(planParts(4 * GiB, { premium: true }).count, 2);
});

test('the free tier stops at 2000 MiB of chunks', () => {
  assert.equal(limitsFor().chunkBudget, 2000 * MiB);
  assert.equal(planParts(1900 * MiB).count, 1);
  assert.equal(planParts(1900 * MiB + 1).count, 2);
  const size = 4 * GiB;
  const free = planParts(size);
  assert.equal(free.count, 3);
  assert.equal(free.parts.reduce((sum, part) => sum + part.length, 0), size);
});

test('parts are contiguous, in order and cover the whole file', () => {
  const size = 17 * GiB + 12345;
  const plan = planParts(size, { premium: true });
  let expected = 0;
  for (const part of plan.parts) {
    assert.equal(part.offset, expected);
    assert.ok(part.length > 0);
    assert.ok(part.partNo >= 1);
    expected += part.length;
  }
  assert.equal(expected, size);
  assert.equal(plan.parts.at(-1).length, size - plan.parts.at(-1).offset);
});

test('no part ever exceeds the MTProto chunk budget', () => {
  for (const premium of [false, true]) {
    const limits = limitsFor({ premium });
    const size = (premium ? 4 : 2) * GiB;
    const plan = planParts(size, { premium });
    for (const part of plan.parts) {
      assert.ok(Math.ceil(part.length / CHUNK_SIZE) <= limits.maxChunks);
    }
  }
});

test('a caller-requested part size is honoured but clamped to the protocol ceiling', () => {
  const small = planParts(10 * MiB, { partSize: MiB });
  assert.equal(small.partSize, MiB);
  assert.equal(small.count, 10);
  // Asking for 8 GiB parts must not produce a part Telegram will refuse.
  const clamped = planParts(8 * GiB, { partSize: 8 * GiB, premium: true });
  assert.ok(clamped.partSize <= PART_SIZE_PREMIUM);
});

test('the free and premium ceilings are the documented ones', () => {
  assert.equal(CHUNK_SIZE, 512 * 1024);
  assert.equal(MAX_CHUNKS_FREE, 4000);
  assert.equal(MAX_CHUNKS_PREMIUM, 8000);
  assert.equal(MAX_CHUNKS_FREE * CHUNK_SIZE, 2000 * MiB);
  assert.equal(MAX_CHUNKS_PREMIUM * CHUNK_SIZE, 4000 * MiB);
  assert.ok(PART_SIZE_FREE < 2 * GiB);
  assert.ok(PART_SIZE_PREMIUM < 4 * GiB);
});

test('an empty or non-integer size is rejected instead of producing a bad plan', () => {
  assert.throws(() => planParts(0), /positive/);
  assert.throws(() => planParts(-5), /positive/);
  assert.throws(() => planParts(Number.NaN), /positive/);
  assert.throws(() => planParts(1.5), /integer/);
});

test('the caption round-trips, checksum included', () => {
  const blobId = 'd'.repeat(64);
  const partSha = 'e'.repeat(64);
  const text = captionFor({ blobId, partNo: 2, partCount: 5, size: 1234, partSize: 100, partSha });
  const parsed = parseCaption(text);
  assert.equal(parsed.blobId, blobId);
  assert.equal(parsed.partNo, 2);
  assert.equal(parsed.partCount, 5);
  assert.equal(parsed.size, 1234);
  assert.equal(parsed.partSize, 100);
  assert.equal(parsed.partSha, partSha);
  assert.equal(parsed.encrypted, false);
});

test('a caption without a checksum still parses (resume before hashing)', () => {
  const text = captionFor({ blobId: 'f'.repeat(64), partNo: 1, partCount: 1, size: 10 });
  const parsed = parseCaption(text);
  assert.equal(parsed.partNo, 1);
  assert.equal(parsed.partSha, null);
});

test('foreign or malformed captions are ignored, never guessed at', () => {
  assert.equal(parseCaption(''), null);
  assert.equal(parseCaption('just a normal message'), null);
  assert.equal(parseCaption('MPARCH|v9|blob=' + 'a'.repeat(64) + '|part=1/1'), null);
  assert.equal(parseCaption('MPARCH|v1|blob=short|part=1/1'), null);
  assert.equal(parseCaption('MPARCH|v1|blob=' + 'a'.repeat(64) + '|part=3/2'), null);
  assert.equal(parseCaption('MPARCH|v1|blob=' + 'a'.repeat(64) + '|part=x/2'), null);
});

test('captionFor refuses a blob id that is not a sha256', () => {
  assert.throws(() => captionFor({ blobId: 'abc', partNo: 1, partCount: 1, size: 1 }), /sha256/);
  assert.throws(() => captionFor({ blobId: 'a'.repeat(64), partNo: 0, partCount: 1, size: 1 }), /partNo/);
  assert.throws(() => captionFor({ blobId: 'a'.repeat(64), partNo: 2, partCount: 1, size: 1 }), /partCount/);
});

test('a caption rebuilt from a channel crawl is enough to re-fetch the blob', () => {
  // This is the disaster path: no database, only messages. Ordering by partNo
  // with the blob hash and total size in each caption must identify the file.
  const blobId = '9'.repeat(64);
  const captions = [
    captionFor({ blobId, partNo: 1, partCount: 3, size: 300, partSize: 100 }),
    captionFor({ blobId, partNo: 3, partCount: 3, size: 300, partSize: 100 }),
    captionFor({ blobId, partNo: 2, partCount: 3, size: 300, partSize: 100 }),
  ].map(parseCaption).sort((a, b) => a.partNo - b.partNo);
  assert.deepEqual(captions.map(c => c.partNo), [1, 2, 3]);
  assert.equal(captions[0].blobId, blobId);
  assert.equal(captions[0].size, 300);
  assert.equal(captions[0].partCount, 3);
});

test('part file names sort naturally and keep the extension', () => {
  const blobId = 'ab'.repeat(32);
  assert.equal(partFileName(blobId, 1, 12, 'holiday.mov'), 'abababababababab-p01of12.mov');
  assert.equal(partFileName(blobId, 12, 12, 'no-extension'), 'abababababababab-p12of12.bin');
  const names = [1, 2, 10, 11].map(n => partFileName(blobId, n, 12, 'a.mp4'));
  assert.deepEqual(names.slice().sort(), names); // zero padding keeps ordering
});
