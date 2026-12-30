'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { planChunks, backupFile, restoreFile, sha256Hex } = require('../src/backup/engine');

test('planChunks splits files cleanly into fixed-size ranges', () => {
  const chunks = planChunks(25, 10);
  assert.deepEqual(chunks, [
    { index: 0, start: 0, end: 9, plainSize: 10 },
    { index: 1, start: 10, end: 19, plainSize: 10 },
    { index: 2, start: 20, end: 24, plainSize: 5 },
  ]);
});

test('backupFile encrypts private files and restoreFile decrypts byte-for-byte', async () => {
  const payload = crypto.randomBytes(1024 * 3 + 17);
  const key = 'super-secret-backup-key-for-test';
  const storedMessages = new Map();
  const savedChunks = [];

  const file = {
    file_name: 'priv1.bin',
    object_key: 'vault/u1/i1/priv1.bin',
    visibility: 'private',
    size_bytes: payload.length,
  };

  const backupRes = await backupFile({
    file,
    chunkSize: 1024,
    encryptionKey: key,
    requireEncryption: true,
    readRange: async (start, end) => payload.subarray(start, end + 1),
    uploadChunk: async ({ chunkIndex, buffer, encrypted }) => {
      assert.equal(encrypted, true);
      assert.notDeepEqual(buffer, payload.subarray(chunkIndex * 1024, Math.min((chunkIndex + 1) * 1024, payload.length)));
      const msgId = `msg-${chunkIndex}`;
      storedMessages.set(msgId, buffer);
      return { channelId: 'chan-1', messageId: msgId, botId: 'bot-1' };
    },
    saveChunk: async (row) => { savedChunks.push(row); },
  });

  assert.equal(backupRes.status, 'verified');
  assert.equal(backupRes.chunkCount, 4);
  assert.equal(backupRes.uploaded, 4);
  assert.equal(backupRes.encrypted, true);
  assert.equal(backupRes.sha256, sha256Hex(payload));

  const out = [];
  const restoreRes = await restoreFile({
    manifest: { file_name: file.file_name, chunk_count: backupRes.chunkCount, encrypted: true, sha256: backupRes.sha256 },
    chunks: savedChunks,
    encryptionKey: key,
    fetchChunk: async (row) => storedMessages.get(row.discord_message_id),
    writeChunk: async (buf) => { out.push(buf); },
  });

  assert.equal(restoreRes.status, 'restored');
  assert.deepEqual(Buffer.concat(out), payload);

  // Wrong key must fail loudly.
  await assert.rejects(() => restoreFile({
    manifest: { file_name: file.file_name, chunk_count: backupRes.chunkCount, encrypted: true, sha256: backupRes.sha256 },
    chunks: savedChunks,
    encryptionKey: 'wrong-key',
    fetchChunk: async (row) => storedMessages.get(row.discord_message_id),
    writeChunk: async () => {},
  }));
});

test('backupFile refuses plaintext private backup when requireEncryption is true', async () => {
  await assert.rejects(
    () => backupFile({
      file: { file_name: 'p.bin', object_key: 'k', visibility: 'private', size_bytes: 10 },
      requireEncryption: true,
      encryptionKey: null,
      readRange: async () => Buffer.alloc(10),
      uploadChunk: async () => ({ channelId: 'c', messageId: 'm' }),
      saveChunk: async () => {},
    }),
    /BACKUP_ENCRYPTION_KEY is missing/
  );
});

test('backupFile resumes cleanly and skips already uploaded chunks', async () => {
  const payload = Buffer.from('0123456789abcdefghij');
  const uploadedIdx = [];
  const res = await backupFile({
    file: { file_name: 'r.bin', object_key: 'k', visibility: 'public', size_bytes: payload.length },
    chunkSize: 10,
    existingChunks: [{ chunk_index: 0, plain_size: 10, byte_size: 10, discord_channel_id: 'c', discord_message_id: 'm0' }],
    readRange: async (start, end) => payload.subarray(start, end + 1),
    uploadChunk: async ({ chunkIndex }) => {
      uploadedIdx.push(chunkIndex);
      return { channelId: 'c', messageId: `m${chunkIndex}` };
    },
    saveChunk: async () => {},
  });

  assert.equal(res.status, 'verified');
  assert.equal(res.skipped, 1);
  assert.equal(res.uploaded, 1);
  assert.deepEqual(uploadedIdx, [1]);
});

test('restoreFile detects missing chunk and corrupted SHA-256 loudly', async () => {
  await assert.rejects(
    () => restoreFile({
      manifest: { file_name: 'x.bin', chunk_count: 2, encrypted: false },
      chunks: [{ chunk_index: 0, byte_size: 3, plain_size: 3, chunk_sha256: sha256Hex(Buffer.from('abc')) }],
      fetchChunk: async () => Buffer.from('abc'),
      writeChunk: async () => {},
    }),
    /missing chunk_index 1/
  );

  await assert.rejects(
    () => restoreFile({
      manifest: { file_name: 'x.bin', chunk_count: 1, encrypted: false },
      chunks: [{ chunk_index: 0, byte_size: 3, plain_size: 3, chunk_sha256: sha256Hex(Buffer.from('abc')) }],
      fetchChunk: async () => Buffer.from('xyz'),
      writeChunk: async () => {},
    }),
    /SHA-256 mismatch/
  );
});
