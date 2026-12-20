'use strict';

// File naming and content-type rules. Both decide whether an uploaded video
// plays: a name without an extension lands as "<id>.bin", and an
// application/octet-stream record makes the browser download it instead of
// playing it.

require('../bootstrap');

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extOf, sanitizeOriginalName, mimeFor, extForMime, resolveMime,
} = require('../src/util');

test('a long name keeps its extension when it is shortened', () => {
  const long = `${'a'.repeat(160)}.mp4`;
  const kept = sanitizeOriginalName(long);
  assert.equal(kept.length, 100);
  assert.equal(extOf(kept), 'mp4', 'truncating must not eat the extension');
});

test('a long name with a compound extension keeps the last one', () => {
  const name = sanitizeOriginalName(`${'x'.repeat(120)}.tar.gz`);
  assert.equal(extOf(name), 'gz');
});

test('short names are left alone', () => {
  assert.equal(sanitizeOriginalName('holiday.mkv'), 'holiday.mkv');
  assert.equal(sanitizeOriginalName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeOriginalName(''), 'file');
});

test('the extension survives a name that is one long word', () => {
  const kept = sanitizeOriginalName(`${'b'.repeat(300)}.webm`);
  assert.ok(kept.endsWith('.webm'));
  assert.ok(kept.length <= 100);
});

test('browser spellings of a container map to a real extension', () => {
  // Chrome reports this for a .ts file, and it used to become ".bin".
  assert.equal(extForMime('video/vnd.dlna.mpeg-tts'), 'ts');
  assert.equal(extForMime('video/mp2t'), 'ts');
  assert.equal(extForMime('video/x-matroska'), 'mkv');
  assert.equal(extForMime('audio/x-m4a'), 'm4a');
  assert.equal(extForMime('image/heic'), 'heic');
});

test('an unknown subtype does not invent an extension', () => {
  assert.equal(extForMime('video/x-something-odd'), 'bin');
  assert.equal(extForMime('application/x-msdownload'), 'bin');
  assert.equal(extForMime(''), 'bin');
});

test('.ts and friends are served with a real media type', () => {
  assert.equal(mimeFor('clip.ts'), 'video/mp2t');
  assert.equal(mimeFor('clip.m2ts'), 'video/mp2t');
  assert.equal(mimeFor('clip.mkv'), 'video/x-matroska');
  assert.equal(mimeFor('clip.bin'), 'application/octet-stream');
});

test('a generic reported type defers to the extension', () => {
  assert.equal(resolveMime('application/octet-stream', 'holiday.mkv'), 'video/x-matroska');
  assert.equal(resolveMime('', 'holiday.mp4'), 'video/mp4');
  assert.equal(resolveMime('binary/octet-stream', 'clip.ts'), 'video/mp2t');
});

test('a specific reported type wins over the extension', () => {
  assert.equal(resolveMime('video/mp4', 'holiday.mkv'), 'video/mp4');
  assert.equal(resolveMime('audio/mpeg', 'song.mp3'), 'audio/mpeg');
});

test('an unknown type with an unknown name stays generic', () => {
  assert.equal(resolveMime('application/octet-stream', 'blob'), 'application/octet-stream');
  assert.equal(resolveMime('', ''), 'application/octet-stream');
});

test('the name falls back to the reported type when there is no extension', () => {
  // A name with no extension still has to become something: the mime decides.
  assert.equal(extForMime('video/mp4'), 'mp4');
});

test('a video above half a gigabyte still gets a conversion plan', () => {
  // The planning ceiling used to be 500 MiB while conversion allowed 1.5 GiB,
  // so a 700 MB .ts produced no plan and could never play.
  const { derivativePlan } = require('../src/derivative');
  const { config } = require('../src/config');
  const sevenHundred = 700 * 1024 ** 2;
  assert.ok(config.large.derivativeMaxBytes >= sevenHundred,
    'planning ceiling must not be below the conversion budget');
  const plan = derivativePlan({
    mime: 'video/vnd.dlna.mpeg-tts', originalName: 'clip.ts', size: sevenHundred, expiresAt: null,
  });
  assert.ok(plan, 'an unplayable 700 MB container must be planned');
  assert.equal(plan.previewMime, 'video/mp4');
});

test('a stale version query still resolves to the current best bytes', () => {
  // The shared link is /files/<name>; ?v= is only a cache key. A link copied
  // before a conversion must keep working after it, not 404 or serve the old
  // container, so the version never takes part in resolution.
  const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const resolver = source.slice(source.indexOf('async function serveFile'), source.indexOf('function fileCacheControl'));
  assert.ok(!/query\.v\b/.test(resolver.replace(/mediaVersion\(row\)/g, '')), 'resolution must not branch on ?v=');
});
