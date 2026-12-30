'use strict';

// The derivative worker pool. What matters here is scheduling rather than
// encoding: how many run at once, which one goes first, and that a duplicate
// never runs twice.
//
// The rule the pool exists for: pool_size x threads_per_ffmpeg <= cores.
// Every ffmpeg defaults to -threads 0 (all cores), so two of them fighting for
// the same cores finish slower than one running alone.

require('../bootstrap');

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

process.env.DERIVATIVE_CONCURRENCY = '2';
process.env.DERIVATIVE_THREADS = '2';

const derivative = require('../src/derivative');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function videoJob(name, { droppable = false } = {}) {
  return {
    name,
    key: `f/ab/cd/${name}.mp4`,
    plan: droppable
      ? { kind: 'video', container: 'mp4', previewMime: 'video/mp4', previewExt: 'mp4' }
      : { kind: 'video', container: 'other', previewMime: 'video/mp4', previewExt: 'mp4' },
    size: 40 * 1024 * 1024,
    onReady: async () => {},
    onSkip: async () => {},
    onFail: async () => {},
  };
}

const waitForIdle = async (limitMs = 5000) => {
  const started = Date.now();
  for (;;) {
    if (derivative.poolState().active === 0 && derivative.poolState().queued === 0) return;
    if (Date.now() - started > limitMs) throw new Error('pool did not drain');
    await sleep(10);
  }
};

test('the pool never runs more encodes than the configured slots', async () => {
  derivative.__resetPool();
  let active = 0;
  let peak = 0;
  derivative.__setRunner(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await sleep(40);
    active -= 1;
    return {};
  });

  for (let i = 0; i < 6; i++) derivative.enqueueDerive(videoJob(`clip${i}`));
  await waitForIdle();

  assert.equal(derivative.encodingSlots(), 2);
  assert.equal(peak, 2, 'two slots means exactly two encodes in flight');
  assert.equal(derivative.poolState().completed, 6);
});

test('a file that cannot play goes before an optional ladder', async () => {
  derivative.__resetPool();
  const started = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  derivative.__setRunner(async job => {
    started.push(job.name);
    // The first two jobs hold both slots so the rest actually queue up.
    if (started.length <= 2) await gate;
    await sleep(5);
    return {};
  });

  derivative.enqueueDerive(videoJob('holder-1'));
  derivative.enqueueDerive(videoJob('holder-2'));
  await sleep(10);
  assert.equal(derivative.poolState().active, 2, 'both slots busy, so the rest wait');

  derivative.enqueueDerive(videoJob('optional', { droppable: true }));
  derivative.enqueueDerive(videoJob('must-convert'));
  release();
  await waitForIdle();

  assert.deepEqual(started.slice(0, 2), ['holder-1', 'holder-2']);
  assert.equal(started[2], 'must-convert',
    'with both kinds waiting, the unplayable file is taken first');
  assert.equal(started[3], 'optional');
});

test('the same object is never queued twice', async () => {
  derivative.__resetPool();
  let runs = 0;
  derivative.__setRunner(async () => {
    runs += 1;
    await sleep(30);
    return {};
  });

  const job = videoJob('twice');
  derivative.enqueueDerive(job);
  derivative.enqueueDerive(videoJob('twice')); // boot sweep racing a live upload
  await waitForIdle();

  assert.equal(runs, 1);
});

test('one failing encode does not stall the pool', async () => {
  derivative.__resetPool();
  const done = [];
  derivative.__setRunner(async job => {
    await sleep(10);
    if (job.name === 'bad') throw new Error('ffmpeg exited 1');
    done.push(job.name);
    return {};
  });

  derivative.enqueueDerive(videoJob('bad'));
  derivative.enqueueDerive(videoJob('good-1'));
  derivative.enqueueDerive(videoJob('good-2'));
  await waitForIdle();

  assert.deepEqual(done.sort(), ['good-1', 'good-2']);
  assert.equal(derivative.poolState().failed, 1);
});

test('an optional job is dropped once the queue is full, an unplayable one is not', () => {
  derivative.__resetPool();
  const previous = process.env.DERIVATIVE_QUEUE_MAX;
  // A ceiling of zero is the clearest case: no optional work may be queued at
  // all, while a file that cannot play still goes through.
  process.env.DERIVATIVE_QUEUE_MAX = '0';
  derivative.__setRunner(async () => ({ skip: true, reason: 'test' }));

  try {
    assert.equal(derivative.enqueueDerive(videoJob('filler', { droppable: true })), false);
    assert.equal(derivative.enqueueDerive(videoJob('unplayable')), true,
      'never dropped: converting it is what makes the file play');
  } finally {
    if (previous === undefined) delete process.env.DERIVATIVE_QUEUE_MAX;
    else process.env.DERIVATIVE_QUEUE_MAX = previous;
    derivative.__resetPool();
  }
});

test('the thread budget keeps every ffmpeg inside the core count', () => {
  const cores = os.cpus().length || 2;
  assert.ok(derivative.encodingSlots() * derivative.threadsPerJob() <= Math.max(1, cores));
});

test('an explicit thread setting is honoured', () => {
  process.env.DERIVATIVE_THREADS = '1';
  try {
    assert.equal(derivative.threadsPerJob(), 1);
  } finally {
    process.env.DERIVATIVE_THREADS = '2';
  }
});

test('the preset follows the session clock instead of being fixed', () => {
  const derivative = require('../src/derivative');
  const { estimatedEncodeMs, presetForRemainingBudget } = derivative;
  const meta = { height: 1080, fps: 25, durationSeconds: 1800 };
  // A 30 minute 1080p encode is hours of medium work; slow is dearer still.
  const slow = estimatedEncodeMs({ ...meta, preset: 'slow', threads: 4 });
  const medium = estimatedEncodeMs({ ...meta, preset: 'medium', threads: 4 });
  assert.ok(slow > medium, 'slow costs more time than medium');
  assert.ok(medium > 0);
  // Default returns the plan's fast preset; DERIVATIVE_X264_PRESET=auto
  // opts into the legacy budget-based slow/medium/fast ladder.
  const prev = process.env.DERIVATIVE_X264_PRESET;
  try {
    delete process.env.DERIVATIVE_X264_PRESET;
    assert.equal(presetForRemainingBudget({ preset: 'veryfast' }, { height: 1080, fps: 25, durationSeconds: 120 }), 'veryfast');
    process.env.DERIVATIVE_X264_PRESET = 'auto';
    const plenty = presetForRemainingBudget({ preset: 'medium' }, { height: 1080, fps: 25, durationSeconds: 120 });
    assert.equal(plenty, 'slow');
    const huge = presetForRemainingBudget({ preset: 'medium' }, { height: 2160, fps: 60, durationSeconds: 3 * 3600 });
    assert.notEqual(huge, 'slow');
  } finally {
    if (prev === undefined) delete process.env.DERIVATIVE_X264_PRESET;
    else process.env.DERIVATIVE_X264_PRESET = prev;
  }
});
