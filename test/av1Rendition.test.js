require('../bootstrap');
const test = require('node:test');
const assert = require('node:assert/strict');
const { renditionFor } = require('../src/storage/index');
const { buildAv1Args, detectAv1Encoder } = require('../src/derivative');

const row = {
  name: 'film.mkv',
  preview_renditions: JSON.stringify([
    { height: 1080, key: 'f/aa/bb/one.mp4', mime: 'video/mp4', size: 900, url: 'https://bucket/one.mp4' },
    { height: 1080, codec: 'av1', key: 'f/aa/bb/one.av1.mp4', mime: 'video/mp4', size: 500, url: 'https://bucket/one.av1.mp4' },
    { height: 720, key: 'f/aa/bb/one.720p.mp4', mime: 'video/mp4', size: 400, url: 'https://bucket/720.mp4' },
  ]),
};

test('a plain quality request gets the universally playable H.264 rendition', () => {
  const picked = renditionFor(row, 1080);
  assert.equal(picked.key, 'f/aa/bb/one.mp4');
  assert.equal(picked.codec, undefined);
});

test('a codec request names the AV1 sidecar exactly', () => {
  const picked = renditionFor(row, 1080, 'av1');
  assert.equal(picked.key, 'f/aa/bb/one.av1.mp4');
  assert.equal(picked.codec, 'av1');
});

test('an unknown codec or height resolves to nothing instead of the wrong file', () => {
  assert.equal(renditionFor(row, 1080, 'vp9'), null);
  assert.equal(renditionFor(row, 480, 'av1'), null);
  assert.equal(renditionFor(row, 720).key, 'f/aa/bb/one.720p.mp4');
  assert.equal(renditionFor({ name: 'x', preview_renditions: 'not json' }, 1080), null);
});

test('the AV1 encoder args produce an MP4 that plays in the browsers that support it', () => {
  const args = buildAv1Args('/in.mkv', '/out.mp4', { crf: '30', preset: '6', fps: 25, audio: { bitrateKbps: 128, channels: 2 } });
  const joined = args.join(' ');
  assert.match(joined, /-c:v libsvtav1/);
  assert.match(joined, /-preset 6/);
  assert.match(joined, /-crf 30/);
  assert.match(joined, /-tag:v av01/);
  assert.match(joined, /\+faststart/);
  assert.match(joined, /-g 50/, '2 second GOP at 25 fps');
  assert.match(joined, /format=yuv420p/);
  assert.match(joined, /-c:a aac/);
  assert.ok(args[args.length - 1] === '/out.mp4');
});

test('an MP3/AAC source can be stream-copied into AV1 too', () => {
  const args = buildAv1Args('/in.mp4', '/out.mp4', { copyAudio: true, fps: 30 });
  assert.match(args.join(' '), /-c:a copy/);
});

test('the encoder probe never throws, even with no binary configured', async () => {
  const encoder = await detectAv1Encoder();
  assert.ok(encoder === null || typeof encoder === 'string');
});
