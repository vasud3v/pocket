'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const upscaler = require('../public/upscaler');

test('upscaler: CORS safety guard allows same-origin and Discord HLS only', () => {
  assert.equal(upscaler.isCorsSafeUrl('/files/abc.mp4?stream=1', 'https://mew-pocket.de5.net'), true);
  assert.equal(upscaler.isCorsSafeUrl('blob:https://mew-pocket.de5.net/123', 'https://mew-pocket.de5.net'), true);
  assert.equal(upscaler.isCorsSafeUrl('https://mew-pocket.de5.net/api/hls/x/discord/master.m3u8', 'https://mew-pocket.de5.net'), true);
  assert.equal(upscaler.isCorsSafeUrl('https://other-cdn.example/video.mp4', 'https://mew-pocket.de5.net'), false);
});

test('upscaler: skips 1440p+ / 4K and sources exceeding display height', () => {
  assert.deepEqual(upscaler.shouldSkipForResolution(2160, 1080), { skip: true, reason: 'already_hd_4k' });
  assert.deepEqual(upscaler.shouldSkipForResolution(1440, 1440), { skip: true, reason: 'already_hd_4k' });
  assert.deepEqual(upscaler.shouldSkipForResolution(1080, 720), { skip: true, reason: 'source_exceeds_display' });
  assert.deepEqual(upscaler.shouldSkipForResolution(480, 1080), { skip: false, reason: null });
});

test('upscaler: watchdog steps down mode after sustained slow frames', () => {
  const wd = upscaler.createWatchdog({ thresholdMs: 45, badLimit: 3 });
  assert.equal(wd.record(60), false);
  assert.equal(wd.record(62), false);
  assert.equal(wd.record(58), true);
  assert.equal(upscaler.stepDownMode('cas'), 'crisp');
  assert.equal(upscaler.stepDownMode('crisp'), 'off');
  assert.equal(upscaler.nextMode('off'), 'crisp');
  assert.equal(upscaler.nextMode('cas'), 'off');
});

test('upscaler: caps backing resolution on desktop and coarse mobile', () => {
  const desk = upscaler.computeTargetSize(640, 360, 5000, 3000, 2, false);
  assert.ok(desk.width <= 3840 && desk.height <= 2160);
  const mob = upscaler.computeTargetSize(640, 360, 400, 300, 3, true);
  assert.ok(mob.width >= 640);
});
