
'use strict';

// The range math is what a video player's seeking depends on; these tests pin it
// without touching Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRange, planPart, planStream, dropBytes, TG_ALIGN } = require('../src/archive/telegramSource');
const { Transform } = require('stream');

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

test('range parsing covers the forms players actually send', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-200', 1000), { start: 800, end: 999 });
  assert.deepEqual(parseRange('bytes=0-', 1000), { start: 0, end: 999 }, 'an open-ended range is still a range request (206)');
  assert.deepEqual(parseRange('bytes=999-', 1000), { start: 999, end: 999 }, 'the last byte is a valid range');
  assert.deepEqual(parseRange('bytes=1000-', 1000), { invalid: true }, 'past the end is 416');
  assert.deepEqual(parseRange('bytes=900-1000', 1000), { start: 900, end: 999 }, 'an end past the size is clamped, not rejected');
  assert.deepEqual(parseRange('bytes=abc', 1000), { invalid: true });
  assert.equal(parseRange(null, 1000), null);
});

test('part download plans are 4 KiB aligned and drop only the padding', () => {
  // A part starting at file position 0, range starting at 6000:
  const plan = planPart({ partStart: 0, partSize: 1_000_000, fileStart: 6000, fileEnd: 9999 });
  assert.equal(plan.offset % TG_ALIGN, 0, 'offset must be protocol-aligned');
  assert.equal(plan.offset + plan.skip, 6000, 'skip plus offset lands exactly on the range start');
  assert.equal(plan.offset + plan.limit - 1, 9999, 'offset plus limit covers the range end inclusively');
  // A range starting before this part: no skip at all.
  const head = planPart({ partStart: 4096, partSize: 8192, fileStart: 0, fileEnd: 9999 });
  assert.equal(head.skip, 0);
  assert.equal(head.offset, 0);
  // A part outside the range is excluded.
  assert.equal(planPart({ partStart: 0, partSize: 100, fileStart: 500, fileEnd: 999 }), null);
});

test('multi-part tiling picks the overlapping parts in order', () => {
  const parts = [
    { part_no: 1, size: 1000 },
    { part_no: 2, size: 1000 },
    { part_no: 3, size: 1000 },
  ];
  const steps = planStream(parts, { start: 900, end: 2100 });
  assert.deepEqual(steps.map(step => step.part.part_no), [1, 2, 3]);
  assert.equal(steps[0].plan.skip, 900);
  assert.equal(steps[2].plan.limit, 101, 'the last part contributes only up to the range end');
  assert.equal(planStream(parts, { start: 3000, end: 3100 }).length, 0);
});

test('dropBytes removes exactly the aligned padding', async () => {
  const stream = Transform.from([
    Buffer.from([1, 2, 3, 4, 5]),
    Buffer.from([6, 7, 8]),
  ]);
  const out = await collect(stream.pipe(dropBytes(2)));
  assert.deepEqual([...out], [3, 4, 5, 6, 7, 8]);
  const none = await collect(Transform.from([Buffer.from('ab')]).pipe(dropBytes(0)));
  assert.equal(none.toString(), 'ab');
});
