'use strict';

// The compression policy decides what happens to every uploaded video, so its
// edge cases matter more than its happy path. These tests are the contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  planCompression, acceptResult, h264Playable, sourceDensity, videoBitrateBps,
  crfForHeight, bitrateForHeight, resolutionFactor, ladderHeightsFor,
  LADDER_MIN_BYTES,
} = require('../src/compressPlan');

const MB = 1024 * 1024;
const HD = { width: 1920, height: 1080, fps: 30 };
// 12 Mbit/s 1080p30 = 0.193 bits/pixel: real headroom, a normal camera file.
const FAT = { ...HD, videoBitrate: 12_000_000 };
// 1.2 Mbit/s 1080p30 = 0.019 bits/pixel: a lean web download, nothing to win.
const LEAN = { ...HD, videoBitrate: 1_200_000 };

const h264 = { ...FAT, videoCodec: 'h264', profile: 'High', pixFmt: 'yuv420p', audioCodecs: ['aac'], audioBitrate: 128_000, channels: 2 };
const hevc = { ...FAT, videoCodec: 'hevc', profile: 'Main 10', pixFmt: 'yuv420p10le', audioCodecs: ['aac'], audioBitrate: 128_000, channels: 2 };

test('playable H.264 in MP4 is left completely alone', () => {
  const plan = planCompression({ probe: h264, size: 400 * MB, container: 'mp4' });
  assert.equal(plan.mode, 'skip');
  assert.equal(plan.reason, 'already-playable');
  assert.equal(plan.playable, true);
  assert.equal(plan.maxrateKbps, null, 'no encode, no bitrate ceiling');
});

test('the same H.264 in Matroska is remuxed, never re-encoded', () => {
  const plan = planCompression({ probe: h264, size: 400 * MB, container: 'other' });
  assert.equal(plan.mode, 'remux');
  assert.equal(plan.reason, 'container-only');
  assert.equal(plan.playable, false, 'it does not play as uploaded');
  assert.equal(plan.crf, null, 'a remux has no quality setting');
});

test('H.264 with audio MP4 cannot carry copies the video and rebuilds only the audio', () => {
  const plan = planCompression({
    probe: { ...h264, audioCodecs: ['opus'] }, size: 400 * MB, container: 'other',
  });
  assert.equal(plan.mode, 'remux');
  assert.equal(plan.reason, 'audio-only');
  assert.equal(plan.audio.copy, false);
  assert.equal(plan.audio.bitrateKbps, 128);
});

test('codecs no browser decodes always take the encode path', () => {
  for (const [codec, profile, pixFmt] of [
    ['hevc', 'Main 10', 'yuv420p10le'],
    ['vp9', null, 'yuv420p'],
    ['av1', 'Main', 'yuv420p'],
    ['mpeg4', null, 'yuv420p'],
    ['wmv3', null, 'yuv420p'],
    ['vc1', null, 'yuv420p'],
    ['mpeg2video', 'High', 'yuv420p'],
  ]) {
    const plan = planCompression({
      probe: { ...FAT, videoCodec: codec, profile, pixFmt, audioCodecs: ['aac'] },
      size: 400 * MB,
      container: 'other',
    });
    assert.equal(plan.mode, 'encode', `${codec} must be encoded`);
    assert.ok(plan.crf >= 20, `${codec} must get a quality target`);
  }
});

test('H.264 that is not 8-bit 4:2:0 is not treated as playable', () => {
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'High 10', pixFmt: 'yuv420p10le' }), false);
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'High 4:2:2', pixFmt: 'yuv422p' }), false);
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'High 4:4:4 Predictive', pixFmt: 'yuv444p' }), false);
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'High', pixFmt: 'yuv420p10le' }), false);
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'High', pixFmt: 'yuv420p' }), true);
  assert.equal(h264Playable({ videoCodec: 'h264', profile: 'Constrained Baseline', pixFmt: 'yuv420p' }), true);
  assert.equal(h264Playable({ videoCodec: 'h264' }), true, 'no profile reported is not evidence against it');
  assert.equal(h264Playable({ videoCodec: 'hevc' }), false);
});

test('a 10-bit H.264 inside MP4 is re-encoded and may not grow', () => {
  const probe = { ...FAT, videoCodec: 'h264', profile: 'High 10', pixFmt: 'yuv420p10le', audioCodecs: ['aac'] };
  const plan = planCompression({ probe, size: 400 * MB, container: 'mp4' });
  assert.equal(plan.mode, 'encode');
  assert.equal(plan.playable, false, 'browsers cannot decode it even though it is H.264');
  assert.ok(plan.maxrateKbps <= 12_000, 'the output may not exceed the source bitrate');
});

test('a lean source is only converted for compatibility and allowed a little growth', () => {
  const probe = { ...LEAN, videoCodec: 'vp9', audioCodecs: ['opus'], audioBitrate: 96_000 };
  const plan = planCompression({ probe, size: 60 * MB, container: 'other', durationSeconds: 400 });
  assert.equal(plan.mode, 'encode');
  assert.equal(plan.reason, 'compatibility-only');
  assert.equal(plan.lean, true);
  assert.equal(plan.maxrateKbps, 1500, '1.25x of a 1.2 Mbit source: enough to match it, not to bloat');
  assert.ok(plan.bpp < 0.02);
});

test('a fat source is capped at the source bitrate and at what the rung needs', () => {
  const plan = planCompression({ probe: hevc, size: 900 * MB, container: 'mov', durationSeconds: 120 });
  assert.equal(plan.reason, 'has-headroom');
  assert.equal(plan.maxrateKbps, 5500, '1080p needs 5.5 Mbit/s, well under the 12 Mbit source');
  const fat4k = planCompression({
    probe: { ...hevc, width: 3840, height: 2160, videoBitrate: 60_000_000 },
    size: 2000 * MB, container: 'mov', durationSeconds: 120,
  });
  assert.equal(fat4k.maxrateKbps, 18_000, 'a 4K rung is capped at 18 Mbit/s, not at the source');
});

test('quality target climbs with resolution so 4K does not eat CRF 19 bits', () => {
  assert.equal(crfForHeight(480), 20);
  assert.equal(crfForHeight(720), 21);
  assert.equal(crfForHeight(1080), 22);
  assert.equal(crfForHeight(1440), 23);
  assert.equal(crfForHeight(2160), 23);
  assert.equal(crfForHeight(null), 20);
});

test('the rung bitrate table is monotonic and covers every height', () => {
  const heights = [240, 360, 480, 720, 1080, 1440, 2160, 4320];
  const caps = heights.map(bitrateForHeight);
  for (let i = 1; i < caps.length; i++) assert.ok(caps[i] >= caps[i - 1], 'caps never decrease');
  assert.equal(bitrateForHeight(1080), 5500);
  assert.equal(bitrateForHeight(4320), 18_000, 'above 4K keeps the 4K ceiling');
});

test('small sources earn the faster preset, large ones veryfast', () => {
  const small = planCompression({ probe: { ...LEAN, videoCodec: 'vp9', audioCodecs: [] }, size: 20 * MB, container: 'other' });
  assert.equal(small.preset, 'faster');
  const large = planCompression({ probe: { ...LEAN, videoCodec: 'vp9', audioCodecs: [] }, size: 500 * MB, container: 'other' });
  assert.equal(large.preset, 'veryfast');
});

test('audio is never re-encoded above what the source spent, and mono stays mono', () => {
  const voice = planCompression({
    probe: { ...FAT, videoCodec: 'hevc', audioCodecs: ['opus'], audioBitrate: 48_000, channels: 1 },
    size: 40 * MB, container: 'other',
  });
  assert.equal(voice.audio.bitrateKbps, 48, 'a 48k voice track is not inflated');
  assert.equal(voice.audio.channels, null, 'mono is left mono');
  const surround = planCompression({
    probe: { ...FAT, videoCodec: 'hevc', audioCodecs: ['ac3'], audioBitrate: 640_000, channels: 6 },
    size: 400 * MB, container: 'other',
  });
  assert.equal(surround.audio.bitrateKbps, 128, 'caps at 128k, not 640k');
  assert.equal(surround.audio.channels, 2, 'surround is downmixed');
  const silent = planCompression({ probe: { ...FAT, videoCodec: 'hevc', audioCodecs: [] }, size: 40 * MB, container: 'other' });
  assert.equal(silent.audio.copy, true, 'no audio to transcode');
  assert.equal(silent.audio.channels, null);
});

test('missing metadata never crashes and never guesses a bitrate ceiling', () => {
  const unprobed = planCompression({ probe: null, size: 5 * MB, container: 'other' });
  assert.equal(unprobed.mode, 'encode');
  assert.equal(unprobed.reason, 'unprobed');
  assert.equal(unprobed.maxrateKbps, bitrateForHeight(720), 'a rung default, not a guess at the source');
  const noFps = planCompression({ probe: { videoCodec: 'hevc', width: 1920, height: 1080, fps: null, audioCodecs: [] }, size: 100 * MB, container: 'other' });
  assert.equal(noFps.bpp, null);
  const noSize = planCompression({ probe: { videoCodec: 'hevc', ...HD, audioCodecs: [] }, size: 0, container: 'other' });
  assert.equal(noSize.mode, 'encode');
  const zeroDuration = planCompression({ probe: { videoCodec: 'hevc', ...HD, audioCodecs: [] }, size: 100 * MB, container: 'other', durationSeconds: 0 });
  assert.equal(zeroDuration.mode, 'encode', 'a zero duration must not divide by zero');
  const oddDimensions = planCompression({ probe: { videoCodec: 'hevc', width: 1081, height: 607, fps: 29.97, audioCodecs: [] }, size: 8 * MB, container: 'other' });
  assert.equal(oddDimensions.mode, 'encode');
});

test('bitrate falls back to file size over duration when the stream does not report it', () => {
  const probe = { videoCodec: 'hevc', ...HD, audioBitrate: 128_000 };
  // 100 MB over 200 s = 4.19 Mbit/s total, 4.06 Mbit/s after audio.
  const estimated = videoBitrateBps({ probe, size: 100 * MB, durationSeconds: 200 });
  assert.ok(estimated > 4_000_000 && estimated < 4_200_000, String(estimated));
  const density = sourceDensity({ probe, size: 100 * MB, durationSeconds: 200 });
  assert.ok(density.raw > 0.06 && density.raw < 0.07, String(density.raw));
  assert.equal(videoBitrateBps({ probe, size: 0, durationSeconds: 0 }), null);
});

test('density is normalised for resolution so 4K is not judged like 720p', () => {
  assert.equal(resolutionFactor(3840, 2160), 0.6);
  assert.equal(resolutionFactor(2560, 1440), 0.7);
  assert.equal(resolutionFactor(1920, 1080), 0.8);
  assert.equal(resolutionFactor(1280, 720), 1);
  const uhd = sourceDensity({ probe: { ...HD, width: 3840, height: 2160, videoBitrate: 12_000_000 }, size: 0 });
  const hd = sourceDensity({ probe: HD_12MBIT(), size: 0 });
  assert.ok(uhd.normalized < hd.normalized, 'the same bitrate is denser at 4K');
});

function HD_12MBIT() { return { ...HD, videoBitrate: 12_000_000 }; }

test('the ladder is gated by height, size and duration', () => {
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 500 * MB, durationSeconds: 600 }), [1080, 1440]);
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: LADDER_MIN_BYTES - 1, durationSeconds: 600 }), []);
  assert.deepEqual(ladderHeightsFor({ height: 2160, size: 40 * MB, durationSeconds: 5 }), []);
  assert.deepEqual(ladderHeightsFor({ height: 720, size: 500 * MB, durationSeconds: 600 }), [360, 480]);
  assert.deepEqual(ladderHeightsFor({ height: 720, size: 10 * MB, durationSeconds: 600 }), []);
  assert.deepEqual(ladderHeightsFor({ height: 360, size: 500 * MB, durationSeconds: 600 }), []);
});

test('a round trip that gains nothing is refused, unless the source could not play', () => {
  assert.equal(acceptResult({ sourceBytes: 1000, outputBytes: 0, sourcePlayable: false }).accept, false);
  assert.equal(acceptResult({ sourceBytes: 1000, outputBytes: 1200, sourcePlayable: false }).accept, true, 'compatibility beats size');
  assert.equal(acceptResult({ sourceBytes: 1000, outputBytes: 980, sourcePlayable: true }).accept, false, 'a 2% saving is not worth the generation loss');
  assert.equal(acceptResult({ sourceBytes: 1000, outputBytes: 400, sourcePlayable: true }).accept, true);
  assert.equal(acceptResult({ sourceBytes: 1000, outputBytes: 1000, sourcePlayable: true, remuxed: true }).accept, true, 'a remux is never a loss');
});

test('an AV1 sidecar is opt-in and only planned for clips short enough to encode', () => {
  const { av1PlanFor, av1CrfForHeight } = require('../src/compressPlan');
  assert.equal(av1PlanFor({ height: 1080, durationSeconds: 300, size: 40 * 1024 * 1024 }), null, 'disabled by default on CPU runners');
  const prev = process.env.DERIVATIVE_AV1;
  process.env.DERIVATIVE_AV1 = '1';
  try {
    const short = av1PlanFor({ height: 1080, durationSeconds: 300, size: 40 * 1024 * 1024 });
    assert.equal(short.codec, 'av1');
    assert.equal(short.encoder, 'libsvtav1');
    assert.equal(short.crf, 30);
    assert.equal(av1PlanFor({ height: 1080, durationSeconds: 4 * 3600, size: 2e9 }), null, 'a feature-length file is H.264 only');
    assert.equal(av1PlanFor({ height: 240, durationSeconds: 20, size: 9e6 }), null, 'no sidecar for a thumbnail-sized clip');
    assert.equal(av1PlanFor({ height: 1080, durationSeconds: 30, size: 1024 * 1024 }), null, 'a tiny clip does not need two copies');
    assert.ok(av1CrfForHeight(2160) > av1CrfForHeight(480));
  } finally {
    if (prev === undefined) delete process.env.DERIVATIVE_AV1;
    else process.env.DERIVATIVE_AV1 = prev;
  }
});

test('a plan carries the AV1 decision when opted in, and a skipped file needs none', () => {
  const h264 = { videoCodec: 'h264', profile: 'High', pixFmt: 'yuv420p', width: 1920, height: 1080, fps: 25, duration: 120, audioCodecs: ['aac'] };
  const prev = process.env.DERIVATIVE_AV1;
  process.env.DERIVATIVE_AV1 = '1';
  try {
    const encode = planCompression({ probe: { ...h264, videoCodec: 'hevc' }, size: 40 * 1024 * 1024, container: 'mkv' });
    assert.ok(encode.av1, 'a real encode gets an AV1 sidecar when DERIVATIVE_AV1=1');
    const skip = planCompression({ probe: h264, size: 4 * 1024 * 1024, container: 'mp4' });
    assert.equal(skip.mode, 'skip');
    assert.equal(skip.av1, null);
  } finally {
    if (prev === undefined) delete process.env.DERIVATIVE_AV1;
    else process.env.DERIVATIVE_AV1 = prev;
  }
});
