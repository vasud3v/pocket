'use strict';

// Uploader tests (Task 1.3) with a fake storage object and in-memory PUT sink.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVaultUploader } = require('../src/vault/upload');

function fakeStorage({ failPart = 0, delay = 0 } = {}) {
  const calls = { createMultipart: 0, presign: [], complete: null, abort: 0, puts: [] };
  const parts = new Map();
  let n = 0;
  const storage = {
    calls,
    async createMultipart(key, { mime }) {
      calls.createMultipart += 1;
      return {
        account: {
          id: 'acct-1',
          presignPart(key2, uploadId, partNumber) {
            calls.presign.push(partNumber);
            return `http://fake.local/put/${partNumber}?x=${++n}`;
          },
          async complete(key2, uploadId, list) {
            calls.complete = { key: key2, uploadId, parts: list };
            return { etag: 'final-etag' };
          },
          async abort() { calls.abort += 1; },
        },
        uploadId: 'upload-1',
      };
    },
  };
  return { storage, calls, parts };
}

function fakePut(calls, { failPart = 0, delay = 0 } = {}) {
  return async (url, init) => {
    const partNumber = Number(/\/put\/(\d+)/.exec(url)[1]);
    calls.puts.push({ partNumber, size: init.body.length });
    if (delay) await new Promise(r => setTimeout(r, delay));
    if (failPart === partNumber) {
      return { ok: false, status: 500, headers: { get: () => null } };
    }
    return { ok: true, status: 200, headers: { get: name => (name.toLowerCase() === 'etag' ? `"etag-${partNumber}"` : null) } };
  };
}

const MiB = 1024 * 1024;

test('stream mode splits 40 MiB into 16/16/8 parts and completes in order', async () => {
  const { storage, calls } = fakeStorage();
  const uploader = createVaultUploader({
    ownerHash: 'owner-a', itemId: 'item-1', fileId: 'file-1', mime: 'video/mp4', ext: '.mp4',
    storage, partSize: 16 * MiB, concurrency: 8, putImpl: fakePut(calls),
  });
  const total = 40 * MiB;
  let sent = 0;
  let seed = 1;
  while (sent < total) {
    const size = Math.min(777777, total - sent);
    const chunk = Buffer.alloc(size, seed++ % 251);
    await uploader.write(chunk);
    sent += size;
  }
  const result = await uploader.finish({ totalSize: total });
  assert.equal(result.size, total);
  assert.equal(result.key, 'vault/owner-a/item-1/file-1.mp4');
  assert.equal(result.accountId, 'acct-1');
  const parts = calls.complete.parts;
  assert.deepEqual(parts.map(p => p.number), [1, 2, 3]);
  const sizes = calls.puts.sort((a, b) => a.partNumber - b.partNumber).map(p => p.size);
  assert.deepEqual(sizes, [16 * MiB, 16 * MiB, 8 * MiB]);
  assert.ok(sizes.slice(0, -1).every(s => s >= 5 * MiB));
  assert.equal(calls.abort, 0);
});

test('ranged mode accepts an exact multiple and keeps ascending part numbers', async () => {
  const { storage, calls } = fakeStorage();
  const uploader = createVaultUploader({
    ownerHash: 'o', itemId: 'i', fileId: 'f', mime: 'application/octet-stream', ext: '.bin',
    storage, partSize: 16 * MiB, concurrency: 8, putImpl: fakePut(calls, { delay: 5 }),
  });
  const result = await uploader.finish({
    totalSize: 32 * MiB,
    ...(await Promise.all([
      uploader.putRange(1, Buffer.alloc(16 * MiB, 1)),
      uploader.putRange(2, Buffer.alloc(16 * MiB, 2)),
    ])),
  });
  assert.equal(result.size, 32 * MiB);
  assert.deepEqual(calls.complete.parts.map(p => p.number), [1, 2]);
});

test('at most the configured number of PUTs is ever in flight', async () => {
  const { storage, calls } = fakeStorage();
  let inFlight = 0;
  let peak = 0;
  const inner = fakePut(calls, { delay: 20 });
  const putImpl = async (url, init) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try { return await inner(url, init); } finally { inFlight -= 1; }
  };
  const uploader = createVaultUploader({
    ownerHash: 'o', itemId: 'i', fileId: 'f', mime: 'video/mp4', ext: '.mp4',
    storage, partSize: 5 * MiB, concurrency: 3, putImpl,
  });
  const jobs = [];
  for (let n = 1; n <= 8; n++) jobs.push(uploader.putRange(n, Buffer.alloc(5 * MiB, n)));
  await Promise.all(jobs);
  const result = await uploader.finish({ totalSize: 40 * MiB });
  assert.equal(result.size, 40 * MiB);
  assert.ok(peak <= 3, `peak in-flight PUTs was ${peak}`);
  assert.equal(calls.abort, 0);
});

test('a failed part retries with a fresh presigned URL and aborts once when it never recovers', async () => {
  const { storage, calls } = fakeStorage();
  const uploader = createVaultUploader({
    ownerHash: 'o', itemId: 'i', fileId: 'f', mime: 'video/mp4', ext: '.mp4',
    storage, partSize: 5 * MiB, concurrency: 2, putImpl: fakePut(calls, { failPart: 1 }),
  });
  await assert.rejects(uploader.putRange(1, Buffer.alloc(5 * MiB, 1)), err => err.code === 'storage_unavailable');
  assert.equal(calls.presign.length, 3); // one initial + two retries
  assert.equal(calls.abort, 1);
  assert.equal(calls.complete, null);
});

test('zero-byte source fails with empty_file and never completes', async () => {
  const { storage, calls } = fakeStorage();
  const uploader = createVaultUploader({
    ownerHash: 'o', itemId: 'i', fileId: 'f', mime: 'video/mp4', ext: '.mp4',
    storage, partSize: 5 * MiB, concurrency: 2, putImpl: fakePut(calls),
  });
  await assert.rejects(uploader.finish({ totalSize: 0 }), err => err.code === 'empty_file');
  assert.equal(calls.abort, 0); // no multipart upload was ever created
  assert.equal(calls.complete, null);
});

test('size mismatch fails with integrity_error before any upload starts', async () => {
  const { storage, calls } = fakeStorage();
  const uploader = createVaultUploader({
    ownerHash: 'o', itemId: 'i', fileId: 'f', mime: 'video/mp4', ext: '.mp4',
    storage, partSize: 5 * MiB, concurrency: 2, putImpl: fakePut(calls),
  });
  await uploader.write(Buffer.alloc(100));
  await assert.rejects(uploader.finish({ totalSize: 200 }), err => err.code === 'integrity_error');
  assert.equal(calls.abort, 0);
  assert.equal(calls.complete, null);
});
