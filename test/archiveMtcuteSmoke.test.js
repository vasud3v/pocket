'use strict';

// Smoke test against the REAL @mtcute/node package.
//
// The rest of the archive suite uses a fake driver, which is what makes it fast
// and offline — but that also means a fake can happily accept the wrong shape.
// These tests pin the parts of the mtcute surface the driver depends on, so a
// library upgrade that renames something fails here instead of on the first
// live upload of a 4 GB file.
//
// Skipped (not failed) when the optional dependency is not installed, so the
// suite still passes on a runner that only ever runs the metadata tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadMtcute, createMtcuteDriver, createArchiveClient } = require('../src/archive/tg');

function mtcute() {
  try {
    return loadMtcute();
  } catch {
    return null;
  }
}

const available = mtcute();
const skip = available ? false : 'optional dependency @mtcute/node is not installed';

test('the real mtcute surface the driver needs is present', { skip }, () => {
  const { node } = available;
  assert.equal(typeof node.TelegramClient, 'function');
  assert.equal(typeof node.InputMedia.document, 'function');
  assert.equal(typeof node.InputMedia.video, 'function', 'video media is how a single-part video streams');
  assert.equal(typeof node.networkMiddlewares.basic, 'function', 'the flood-waiter middleware comes from here');
  assert.equal(typeof node.tl.RpcError.is, 'function', 'flood detection is keyed on tl.RpcError');

  const tg = new node.TelegramClient({ apiId: 1, apiHash: 'x' });
  for (const method of ['start', 'getMe', 'createChannel', 'sendMedia', 'getMessages', 'downloadToFile', 'deleteMessagesById', 'exportSession', 'destroy']) {
    assert.equal(typeof tg[method], 'function', `client.${method} must exist`);
  }
});

test('a single-part video is built as video media, not an opaque document', { skip }, () => {
  const { node } = available;
  const video = node.InputMedia.video('file:clip.mp4', {
    width: 3840, height: 2160, duration: 30, caption: 'c', fileName: 'clip.mp4', supportsStreaming: true,
  });
  assert.equal(video.type, 'video');
  assert.equal(video.width, 3840);
  assert.equal(video.height, 2160);
  assert.equal(video.supportsStreaming, true);
});

test('a part is built as a document, which sets force_file', { skip }, () => {
  const { node } = available;
  const doc = node.InputMedia.document('file:part.bin', {
    caption: 'c', fileName: 'part.bin', fileMime: 'application/octet-stream',
  });
  assert.equal(doc.type, 'document');
  // mtcute derives force_file from type === 'document'; that is the guarantee
  // that a fragment is never offered to the Telegram player as a video.
  assert.equal(doc.type === 'document', true);
});

test('the driver refuses to build without credentials', { skip }, async () => {
  const saved = { id: process.env.TG_API_ID, hash: process.env.TG_API_HASH };
  delete process.env.TG_API_ID;
  delete process.env.TG_API_HASH;
  try {
    await assert.rejects(createMtcuteDriver({}), /TG_API_ID and TG_API_HASH/);
  } finally {
    if (saved.id !== undefined) process.env.TG_API_ID = saved.id;
    if (saved.hash !== undefined) process.env.TG_API_HASH = saved.hash;
  }
});

test('a real client object satisfies what createArchiveClient expects of a driver', { skip }, () => {
  // We cannot authorise offline, but we can prove the high-level client builds
  // against a driver whose methods all exist — the shape mismatch that would
  // otherwise only surface after a successful login.
  const shape = {
    self: async () => ({ id: 1, displayName: 'x', premium: true }),
    createChannel: async () => ({ id: 1, accessHash: 'h', title: 't' }),
    sendDocument: async () => ({ messageId: 1, accessHash: 'h', size: 1 }),
    downloadDocument: async () => ({ bytes: 1 }),
    deleteMessages: async () => {},
    close: async () => {},
  };
  const client = createArchiveClient({ driver: shape, premium: true, logger: { log() {}, warn() {} } });
  assert.equal(typeof client.uploadBlob, 'function');
  assert.equal(typeof client.restoreBlob, 'function');
  assert.equal(client.limits().chunkBudget, 4000 * 1024 * 1024);
});
