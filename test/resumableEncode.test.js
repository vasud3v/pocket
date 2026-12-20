'use strict';

// A session can die in the middle of an encode. The job must resume from the
// segments that already finished instead of starting over - that is the whole
// point of segmenting, and it is what makes a 6-hour runner acceptable for
// hour-long videos.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-resume-'));
process.env.DATA_DIR = path.join(DIR, 'data');
process.env.DISCORD_TRANSPORT = 'mock';
process.env.DERIVATIVE_SEGMENT_SECONDS = '30';
process.env.DERIVATIVE_RESUME_MIN_SECONDS = '0';

require('../bootstrap');

const derivative = require('../src/derivative');
const resumable = require('../src/resumableEncode');

const SOURCE = path.join(DIR, 'source.mkv');
const STORE = path.join(DIR, 'store');
fs.mkdirSync(STORE, { recursive: true });

test.before(() => {
  // 96 seconds of VP9: three 30-second segments, and short enough to encode in
  // a couple of seconds per segment.
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-c:v', 'libvpx-vp9', '-b:v', '600k', '-deadline', 'realtime', '-cpu-used', '8',
    '-c:a', 'libopus', '-shortest', '-t', '96', '-f', 'matroska', SOURCE, '-y',
  ]);
});

test.after(() => {
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function store(sink, { failOn } = {}) {
  return async (key, mime, localPath) => {
    const name = key.replace(/[^A-Za-z0-9._-]/g, '_');
    if (failOn && key.includes(`part-${String(failOn).padStart(4, '0')}`)) {
      throw new Error('simulated session death');
    }
    const dest = path.join(STORE, name);
    fs.copyFileSync(localPath, dest);
    sink.push(key);
    return { key, url: `file://${dest}`, size: fs.statSync(dest).size };
  };
}

function job({ checkpoint, putObject, fetchCount }) {
  return {
    name: 'resume.mkv',
    key: 'f/aa/bb/resume.mkv',
    plan: { kind: 'video', container: 'other', previewMime: 'video/mp4', previewExt: 'mp4' },
    size: fs.statSync(SOURCE).size,
    checkpoint,
    stillExists: async () => true,
    readHead: async () => Buffer.alloc(0),
    fetchSource: async dest => fs.copyFileSync(SOURCE, dest),
    fetchObject: async (entry, dest) => {
      if (fetchCount) fetchCount.push(entry.key);
      const name = String(entry.key).replace(/[^A-Za-z0-9._-]/g, '_');
      fs.copyFileSync(path.join(STORE, name), dest);
    },
    putObject,
    saveCheckpoint: async checkpointNext => { job.lastCheckpoint = checkpointNext; },
  };
}

test('a dead session leaves finished segments behind', async () => {
  const sink = [];
  const first = job({ checkpoint: { parts: [] }, putObject: store(sink, { failOn: 2 }) });
  await assert.rejects(derivative.deriveOnce(first), /simulated session death/);

  assert.deepEqual(sink.map(k => k.split('part-')[1]), ['0000.ts', '0001.ts'],
    'the two segments that finished were stored before the failure');
  assert.ok(job.lastCheckpoint && job.lastCheckpoint.parts.length === 2,
    'and the checkpoint recorded them');
});

test('the next session encodes only what is missing', async () => {
  const checkpoint = job.lastCheckpoint;
  const sink = [];
  const fetched = [];
  const second = job({ checkpoint, putObject: store(sink), fetchCount: fetched });

  const result = await derivative.deriveOnce(second);

  assert.equal(result.previewMime, 'video/mp4');
  assert.equal(fetched.length, 2, 'the finished segments were fetched, not re-encoded');
  const encoded = sink.filter(key => key.includes('part-'));
  // 96 s at 30 s per segment is four windows; two were already done.
  assert.equal(encoded.length, 2, 'only the missing windows were encoded');
  assert.ok(sink.some(key => key.includes('mp4') || !key.includes('part-')), 'a final file was produced');

  // The concatenated result must be a real MP4, not a stub.
  const finalEntry = result.renditions && result.renditions[0];
  assert.ok(finalEntry && finalEntry.url, 'the result has a URL');
  const finalPath = String(finalEntry.url).replace('file://', '');
  const head = fs.readFileSync(finalPath).subarray(0, 12);
  assert.equal(head.subarray(4, 8).toString(), 'ftyp', 'the concatenated file is an MP4');
});

test('a completed checkpoint marks the job finished', async () => {
  assert.ok(job.lastCheckpoint && job.lastCheckpoint.complete === true,
    'the checkpoint is marked complete so the queue does not redo it');
});

test('segment planning covers the whole duration exactly once', () => {
  const plan = resumable.segmentPlan(365, 120);
  assert.deepEqual(plan.map(p => p.start), [0, 120, 240, 360]);
  assert.equal(plan.reduce((sum, p) => sum + p.length, 0), 365);
  assert.deepEqual(resumable.segmentPlan(0), []);
});

test('short clips and remuxes are not segmented', () => {
  const floor = resumable.minResumableSeconds();
  assert.equal(resumable.shouldSegment({ mode: 'remux' }, floor + 600), false, 'a remux takes seconds');
  assert.equal(resumable.shouldSegment({ mode: 'encode' }, Math.max(0, floor - 1)), floor === 0);
  assert.equal(resumable.shouldSegment({ mode: 'encode' }, floor + 600), true);
});

test('a preview that already exists is adopted instead of converted again', async () => {
  // A session can die between finishing the upload and recording it. The next
  // session must use those bytes, not spend another ten minutes re-uploading
  // them - that loop is exactly what kept a finished video stuck as "pending".
  const { existingObject } = require('../src/derivative');
  const account = {
    publicUrl: key => `https://bucket.example/${key}`,
    listObjects: async prefix => [
      { key: `${prefix}already.mp4`, size: 684145703 },
      { key: `${prefix}other.mp4`, size: 10 },
    ],
  };
  const found = await existingObject(account, 'f/59/06/already.mp4');
  assert.equal(found.key, 'f/59/06/already.mp4');
  assert.equal(found.size, 684145703);
  assert.equal(await existingObject(account, 'f/59/06/missing.mp4'), null);
  assert.equal(await existingObject({}, 'f/59/06/already.mp4'), null, 'a store that cannot list is simply not adopted from');
});
