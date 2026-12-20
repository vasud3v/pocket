'use strict';

// "Most replayed" heat map: reports are merged into 100 buckets per video,
// served normalised, capped per report, reset when the duration changes, and
// removed together with the file row.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-heat-test-'));
process.env.DATA_DIR = DATA_DIR;

const db = require('../src/db');
const heatmap = require('../src/heatmap');

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

async function get(name) {
  const res = fakeRes();
  await heatmap.handleGet({ params: { name } }, res);
  return res;
}

async function post(name, body) {
  const res = fakeRes();
  await heatmap.handlePost({ params: { name }, body }, res);
  return res;
}

test('heat map aggregates watch density and is removed with the file', async () => {
  db.recordFile({ name: 'heat1.mp4', originalName: 'heat.mp4', mime: 'video/mp4', size: 1000, storage: 'discord' });
  db.recordFile({ name: 'shot1.jpg', originalName: 'shot.jpg', mime: 'image/jpeg', size: 100, storage: 'discord' });

  // Unknown / non-video names are rejected outright.
  assert.equal((await get('nope.mp4')).statusCode, 404);
  assert.equal((await get('shot1.jpg')).statusCode, 404);
  assert.equal((await post('shot1.jpg', { duration: 10, buckets: [[1, 1]] })).statusCode, 404);

  // A video with no data yet answers with an empty, not-ready curve.
  const empty = await get('heat1.mp4');
  assert.equal(empty.statusCode, 200);
  assert.equal(empty.body.ok, true);
  assert.equal(empty.body.ready, false);
  assert.equal(empty.body.buckets.length, heatmap.BUCKETS);
  assert.ok(empty.body.buckets.every(v => v === 0));

  // Two reports merge into one aggregate.
  assert.equal((await post('heat1.mp4', { duration: 100, buckets: [[10, 5], [50, 10]] })).statusCode, 200);
  assert.equal((await post('heat1.mp4', { duration: 100, buckets: [[20, 3]] })).statusCode, 200);
  const curve = await get('heat1.mp4');
  assert.equal(curve.body.ready, true);
  assert.equal(curve.body.peak, 50);
  assert.equal(curve.body.peakRatio, 50.5 / heatmap.BUCKETS);
  assert.equal(curve.body.duration, 100);
  assert.equal(curve.body.total, 18);
  assert.equal(curve.body.buckets[50], 1);
  assert.ok(Math.abs(curve.body.buckets[10] - 0.5) < 1e-9);
  assert.ok(Math.abs(curve.body.buckets[20] - 0.3) < 1e-9);

  // Garbage entries are ignored without disturbing stored buckets.
  const ignored = await post('heat1.mp4', {
    duration: 100,
    buckets: [[999, 5], [-1, 2], ['x', 3], [5, 0], [6, -4], 'nope'],
  });
  assert.equal(ignored.statusCode, 200);
  assert.equal(ignored.body.ignored, true);
  assert.equal(db.getHeatmap('heat1.mp4').buckets[50], 10);

  // A single report cannot add more than MAX_INCREMENT to one bucket.
  await post('heat1.mp4', { duration: 100, buckets: [[0, 5000]] });
  assert.equal(db.getHeatmap('heat1.mp4').buckets[0], heatmap.MAX_INCREMENT);

  // A missing duration is a bad request.
  assert.equal((await post('heat1.mp4', { buckets: [[1, 1]] })).statusCode, 400);

  // A very different duration (file re-encoded) starts the curve over.
  await post('heat1.mp4', { duration: 400, buckets: [[2, 5]] });
  const reset = db.getHeatmap('heat1.mp4');
  assert.equal(reset.duration, 400);
  assert.equal(reset.buckets[2], 5);
  assert.equal(reset.buckets[50], 0);

  // Deleting the file row removes the heat map with it.
  db.deleteFileRows(['heat1.mp4']);
  assert.equal(db.getHeatmap('heat1.mp4'), null);
});
