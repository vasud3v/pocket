'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldAttemptLocalRepair,
  hasDiskForRepair,
  planRepairMode,
  buildMp4RepairArgs,
} = require('../src/vault/repair');

test('shouldAttemptLocalRepair targets non-browser containers and skips plain mp4', () => {
  assert.equal(shouldAttemptLocalRepair('clip.ts', 'video/mp2t'), true);
  assert.equal(shouldAttemptLocalRepair('movie.mkv', 'video/x-matroska'), true);
  assert.equal(shouldAttemptLocalRepair('old.avi', 'video/x-msvideo'), true);
  assert.equal(shouldAttemptLocalRepair('phone.mov', 'video/quicktime'), true);
  assert.equal(shouldAttemptLocalRepair('ready.mp4', 'video/mp4'), false);
  assert.equal(shouldAttemptLocalRepair('photo.jpg', 'image/jpeg'), false);
});

test('hasDiskForRepair enforces 1.2x file size + 1 GiB headroom', () => {
  const GiB = 1024 ** 3;
  assert.equal(hasDiskForRepair(null, 4 * GiB), true);
  assert.equal(hasDiskForRepair(6 * GiB, 4 * GiB), true);
  assert.equal(hasDiskForRepair(4 * GiB, 4 * GiB), false);
});

test('planRepairMode chooses fast remux for H.264/AAC and encode for HEVC/AC3/corrupt', () => {
  assert.equal(planRepairMode({ videoCodec: 'h264', audioCodec: 'aac', pixFmt: 'yuv420p' }).mode, 'remux');
  assert.equal(planRepairMode({ videoCodec: 'hevc', audioCodec: 'aac', pixFmt: 'yuv420p' }).mode, 'encode');
  assert.equal(planRepairMode({ videoCodec: 'h264', audioCodec: 'ac3', pixFmt: 'yuv420p' }).mode, 'encode');
  assert.equal(planRepairMode({ corrupt: true }).mode, 'encode');
});

test('buildMp4RepairArgs emits remux copy or libx264/aac with faststart', () => {
  const remux = buildMp4RepairArgs({ inputPath: 'in.ts', outputPath: 'out.mp4', mode: 'remux' });
  assert.ok(remux.includes('copy'));
  assert.ok(remux.includes('+faststart'));
  assert.ok(remux.includes('+genpts+discardcorrupt'));

  const enc = buildMp4RepairArgs({ inputPath: 'in.mkv', outputPath: 'out.mp4', mode: 'encode' });
  assert.ok(enc.includes('libx264'));
  assert.ok(enc.includes('aac'));
  assert.ok(enc.includes('+faststart'));
});
