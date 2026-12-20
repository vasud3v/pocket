'use strict';

// Derivatives on the plain Discord path (≤ 20 MB). Only the bucket path used to
// convert anything, so a 12 MB .mkv or .ts stayed unplayable forever: too small
// for the bucket, never queued for a transcode.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-dd-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';
process.env.PORT = '3241';

require('../bootstrap');

const db = require('../src/db');
const derivative = require('../src/derivative');
const discordDerivative = require('../src/discordDerivative');
const { getStorage } = require('../src/storage');

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('an unplayable small video is queued, a playable one is not', async () => {
  derivative.__resetPool();
  const queued = [];
  derivative.__setRunner(async job => {
    queued.push(job.name);
    return {};
  });

  // .mkv is not playable in a browser, whatever its size.
  assert.equal(discordDerivative.queueForFile({
    name: 'film.mkv', mime: 'video/x-matroska', originalName: 'film.mkv', size: 12 * 1024 * 1024, expires_at: null,
  }), true);

  // A small .mp4 is already exactly what we would produce.
  assert.equal(discordDerivative.queueForFile({
    name: 'clip.mp4', mime: 'video/mp4', originalName: 'clip.mp4', size: 3 * 1024 * 1024, expires_at: null,
  }), false);

  // A file that expires in minutes is not worth converting.
  assert.equal(discordDerivative.queueForFile({
    name: 'soon.mkv', mime: 'video/x-matroska', originalName: 'soon.mkv', size: 12 * 1024 * 1024,
    expires_at: Date.now() + 5 * 60 * 1000,
  }), false);

  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(queued, ['film.mkv']);
});

test('the job carries its own source and sink instead of a bucket account', async () => {
  derivative.__resetPool();
  let captured = null;
  derivative.__setRunner(async job => {
    captured = job;
    return { skip: true, reason: 'test' };
  });

  discordDerivative.queueForFile({
    name: 'probe.ts', mime: 'video/vnd.dlna.mpeg-tts', originalName: 'probe.ts', size: 700000, expires_at: null,
  });
  await new Promise(resolve => setTimeout(resolve, 50));

  assert.ok(captured, 'the worker saw the job');
  assert.equal(typeof captured.fetchSource, 'function');
  assert.equal(typeof captured.putObject, 'function');
  assert.equal(typeof captured.readHead, 'function');
  assert.equal(captured.account, undefined, 'no bucket account is involved');
});

test('a converted preview is stored, and its handle can delete it later', async () => {
  const file = path.join(DATA_DIR, 'preview.mp4');
  fs.writeFileSync(file, Buffer.from('000000186674797069736f6d', 'hex'));

  const stored = await discordDerivative.storePreview(
    { name: 'x1.mkv', original_name: 'holiday.mkv' },
    file,
    'video/mp4',
  );

  assert.ok(stored.url, 'the preview has a URL to serve');
  assert.ok(stored.size > 0);
  assert.ok(stored.key, 'the preview has a key to store');
  assert.ok(stored.extra && stored.extra.message_id, 'the storage handle records its message');
});

test('serving prefers the preview once it is ready, and can still give the original', async () => {
  const storage = getStorage();
  const a = path.join(DATA_DIR, 'orig.mkv');
  const b = path.join(DATA_DIR, 'preview.mp4');
  fs.writeFileSync(a, Buffer.from('1a45dfa3', 'hex'));           // matroska magic
  fs.writeFileSync(b, Buffer.from('000000186674797069736f6d', 'hex')); // ftyp isom

  const original = await storage.upload({ filePath: a, originalName: 'holiday.mkv', mime: 'video/x-matroska' });
  const preview = await storage.upload({ filePath: b, originalName: 'holiday.preview.mp4', mime: 'video/mp4' });

  const row = {
    storage: 'discord',
    attachment_id: original.attachmentId,
    cdn_url: original.cdnUrl,
    preview_status: 'ready',
    preview_key: preview.attachmentId,
    preview_url: preview.cdnUrl,
  };

  assert.equal(await storage.resolve(row), preview.cdnUrl, 'the playable bytes win');
  assert.equal(await storage.resolve(row, { original: true }), original.cdnUrl, 'the original stays reachable');
});
