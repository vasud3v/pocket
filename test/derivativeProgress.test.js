'use strict';

// The conversion status the UI shows. What matters: the phases are honest (a
// queued job is not "converting"), a percentage is clamped, a finished job keeps
// answering for a while, and nothing leaks between files.

require('../bootstrap');

const test = require('node:test');
const assert = require('node:assert/strict');
const progress = require('../src/derivativeProgress');

test.beforeEach(() => progress.__reset?.());

test('a queued file is not reported as busy', () => {
  progress.set('abc.mkv', { phase: 'queued' });
  const state = progress.describe('abc.mkv');
  assert.equal(state.phase, 'queued');
  assert.equal(state.busy, false);
});

test('a working file is busy and carries its percentage', () => {
  progress.set('abc.mkv', { phase: 'encode', percent: 42.4 });
  const state = progress.describe('abc.mkv');
  assert.equal(state.phase, 'encode');
  assert.equal(state.busy, true);
  assert.equal(Math.round(state.percent), 42);
});

test('percentages are clamped to 0..100', () => {
  progress.set('a.mkv', { phase: 'encode', percent: 180 });
  assert.equal(progress.describe('a.mkv').percent, 100);
  progress.set('b.mkv', { phase: 'download', percent: -5 });
  assert.equal(progress.describe('b.mkv').percent, 0);
});

test('a finished job stops being busy but keeps answering', () => {
  progress.set('a.mkv', { phase: 'encode', percent: 80 });
  progress.set('a.mkv', { phase: 'done' });
  const state = progress.describe('a.mkv');
  assert.equal(state.phase, 'done');
  assert.equal(state.busy, false);
  assert.equal(state.percent, 100);
  assert.equal(progress.activeCount(), 0);
});

test('a failure says so instead of looking busy', () => {
  progress.set('a.mkv', { phase: 'failed', reason: 'conversion-failed' });
  const state = progress.describe('a.mkv');
  assert.equal(state.busy, false);
  assert.equal(state.reason, 'conversion-failed');
});

test('a status is per file and a snapshot only answers what was asked', () => {
  progress.set('one.mkv', { phase: 'encode', percent: 10 });
  progress.set('two.mkv', { phase: 'queued' });
  const snapshot = progress.snapshot(['one.mkv', 'missing.mkv']);
  assert.deepEqual(Object.keys(snapshot), ['one.mkv']);
  assert.equal(snapshot['one.mkv'].percent, 10);
});

test('an empty name is ignored rather than stored', () => {
  progress.set('', { phase: 'encode' });
  assert.equal(progress.describe(''), null);
});

test('an unknown phase falls back to queued', () => {
  progress.set('a.mkv', { phase: 'teleporting' });
  assert.equal(progress.describe('a.mkv').phase, 'queued');
});

test('a full path or query string still finds the file', () => {
  progress.set('/files/abc.mkv?stream=1', { phase: 'encode', percent: 5 });
  assert.equal(progress.describe('abc.mkv').phase, 'encode');
});

test('downloaded bytes become a percentage', () => {
  assert.equal(progress.fraction(50, 200), 25);
  assert.equal(progress.fraction(0, 0), null);
  assert.equal(progress.fraction(999, 200), 100);
});

test('the ETA is only offered once a percentage means something', () => {
  progress.set('slow.mkv', { phase: 'encode', percent: 1 });
  progress.set('moving.mkv', { phase: 'encode', percent: 50 });
  // Fake a start time a minute ago for the moving job.
  const entry = progress.get('moving.mkv');
  entry.startedAt = Date.now() - 60_000;
  const state = progress.describe('moving.mkv');
  assert.ok(state.etaMs > 30_000 && state.etaMs < 120_000, `unexpected eta ${state.etaMs}`);
  progress.set('early.mkv', { phase: 'encode', percent: 1 });
  progress.get('early.mkv').startedAt = Date.now() - 60_000;
  assert.equal(progress.describe('early.mkv').etaMs, undefined, 'no ETA from 1%');
});
