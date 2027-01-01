'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const avSync = require('../src/avSync');

test('avSync: clean synced CFR file needs no fix', () => {
  const res = avSync.analyzeStreams({
    streams: [
      { codec_type: 'video', start_time: '0.000', duration: '120.000', r_frame_rate: '30/1', avg_frame_rate: '30/1' },
      { codec_type: 'audio', start_time: '0.015', duration: '120.120' },
    ],
  });
  assert.equal(res.needsFix, false);
  assert.deepEqual(res.reasons, []);
  assert.deepEqual(avSync.buildAvSyncFilterArgs(res), []);
});

test('avSync: detects container start_time skew and builds aresample filter', () => {
  const res = avSync.analyzeStreams({
    streams: [
      { codec_type: 'video', start_time: '0.000', duration: '60.0', r_frame_rate: '24000/1001', avg_frame_rate: '24000/1001' },
      { codec_type: 'audio', start_time: '0.350', duration: '60.0' },
    ],
  });
  assert.equal(res.needsFix, true);
  assert.equal(res.skewMs, 350);
  assert.ok(res.reasons.some(r => r.startsWith('start_time_skew:')));
  assert.deepEqual(avSync.buildAvSyncFilterArgs(res), ['-af', 'aresample=async=1:first_pts=0']);
});

test('avSync: detects VFR and audio/video duration drift', () => {
  const res = avSync.analyzeStreams({
    streams: [
      { codec_type: 'video', start_time: '0', duration: '100', r_frame_rate: '60/1', avg_frame_rate: '29.97/1' },
      { codec_type: 'audio', start_time: '0', duration: '102.5' },
    ],
  });
  assert.equal(res.needsFix, true);
  assert.equal(res.isVfr, true);
  assert.equal(res.durationDriftMs, 2500);
  const args = avSync.buildAvSyncFilterArgs(res);
  assert.ok(args.includes('-af'));
  assert.ok(args.includes('-fps_mode'));
  assert.ok(args.includes('cfr'));
});

test('avSync: lossless -itsoffset shifts audio or video accurately', () => {
  const delayAudio = avSync.buildLosslessShiftArgs('in.mp4', 'out.mp4', 250);
  assert.ok(delayAudio.includes('0.250'));
  assert.ok(delayAudio.includes('1:a:0'));
  assert.ok(delayAudio.includes('copy'));

  const delayVideo = avSync.buildLosslessShiftArgs('in.mp4', 'out.mp4', -400);
  assert.ok(delayVideo.includes('0.400'));
  assert.equal(delayVideo.indexOf('-itsoffset'), 2);
  assert.ok(delayVideo.includes('0:v:0'));
});
