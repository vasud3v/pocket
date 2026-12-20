'use strict';

// uploadFileThrottled: the driver's own chunk uploader.
//
// It exists because mtcute's uploader puts up to (upload connections x 3)
// saveBigFilePart requests in flight at once and wakes every in-flight part
// into the same FLOOD_WAIT again (seen 2026-12-20 on a 494 MiB HLS file).
// These tests pin the two properties that fix that: bounded concurrency and
// one shared flood gate, with no real network or real sleeping.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const Long = require('long');
const { uploadFileThrottled, BIG_FILE_MIN_SIZE, MAX_UPLOAD_CHUNK } = require('../src/archive/tg');

const quiet = { log() {}, warn() {} };

test('small files go through saveFilePart and return an inputFile', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'up-test-'));
  try {
    const size = 25 * 8192;
    const filePath = path.join(dir, 'small.bin');
    await fsp.writeFile(filePath, Buffer.alloc(size, 7));
    let clock = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const got = [];
    const call = async (req) => {
      assert.strictEqual(req._, 'upload.saveFilePart');
      assert.ok(!('fileTotalParts' in req));
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(req.bytes.length <= 8192);
      got.push(req.filePart);
      inFlight -= 1;
      return true;
    };
    const res = await uploadFileThrottled({
      call, filePath, size, Long, concurrency: 2, chunkSize: 8192,
      logger: quiet, now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    assert.strictEqual(res._, 'inputFile');
    assert.strictEqual(res.parts, 25);
    assert.strictEqual(res.name, 'small.bin');
    assert.strictEqual(res.md5Checksum, '');
    assert.strictEqual(got.length, 25);
    assert.strictEqual(new Set(got).size, 25);
    assert.ok(maxInFlight <= 2, `max in flight ${maxInFlight} should be <= 2`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a FLOOD_WAIT pauses every worker and the part is retried after the gate', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'up-test-'));
  try {
    const size = 20 * 8192;
    const filePath = path.join(dir, 'flood.bin');
    await fsp.writeFile(filePath, Buffer.alloc(size, 1));
    let clock = 0;
    const warnings = [];
    const callsAfterFlood = [];
    let floodAt = null;
    let flooded = false;
    const succeeded = [];
    const call = async (req) => {
      if (floodAt !== null) callsAfterFlood.push(clock);
      if (req.filePart === 3 && !flooded) {
        flooded = true;
        floodAt = clock;
        const error = new Error('FLOOD_WAIT_2');
        error.code = 420;
        error.seconds = 2;
        throw error;
      }
      succeeded.push(req.filePart);
      return true;
    };
    const res = await uploadFileThrottled({
      call, filePath, size, Long, concurrency: 2, chunkSize: 8192,
      logger: { log() {}, warn: (...a) => warnings.push(a.join(' ')) },
      now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    assert.strictEqual(res.parts, 20);
    assert.strictEqual(succeeded.length, 20);
    assert.strictEqual(new Set(succeeded).size, 20);
    assert.strictEqual(warnings.filter(w => /FLOOD_WAIT_2/.test(w)).length, 1);
    // 2s announced wait + 1s guard: nothing may be sent before the gate opens.
    for (const at of callsAfterFlood) assert.ok(at >= floodAt + 3000, `call at ${at} ignored the flood gate`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('files over 10 MiB use saveBigFilePart and return an inputFileBig', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'up-test-'));
  try {
    const size = BIG_FILE_MIN_SIZE + 12345;
    const filePath = path.join(dir, 'big.bin');
    await fsp.writeFile(filePath, Buffer.alloc(size, 3));
    const expectedParts = Math.ceil(size / MAX_UPLOAD_CHUNK);
    let clock = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let total = 0;
    const lengths = new Map();
    const call = async (req) => {
      assert.strictEqual(req._, 'upload.saveBigFilePart');
      assert.strictEqual(req.fileTotalParts, expectedParts);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setImmediate(resolve));
      lengths.set(req.filePart, req.bytes.length);
      total += req.bytes.length;
      inFlight -= 1;
      return true;
    };
    const res = await uploadFileThrottled({
      call, filePath, size, Long, fileName: 'big.bin',
      logger: quiet, now: () => clock, sleep: async (ms) => { clock += ms; },
    });
    assert.strictEqual(res._, 'inputFileBig');
    assert.strictEqual(res.parts, expectedParts);
    assert.strictEqual(res.name, 'big.bin');
    assert.strictEqual(total, size);
    assert.strictEqual(lengths.get(0), MAX_UPLOAD_CHUNK);
    assert.strictEqual(lengths.get(expectedParts - 1), 12345);
    assert.ok(maxInFlight <= 2, `max in flight ${maxInFlight} should be <= 2`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('fatal errors are not retried', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'up-test-'));
  try {
    const filePath = path.join(dir, 'fatal.bin');
    await fsp.writeFile(filePath, Buffer.alloc(4096, 1));
    let calls = 0;
    const call = async () => {
      calls += 1;
      const error = new Error('FILE_PARTS_INVALID');
      error.code = 400;
      throw error;
    };
    await assert.rejects(
      uploadFileThrottled({ call, filePath, size: 4096, Long, logger: quiet }),
      /FILE_PARTS_INVALID/,
    );
    assert.strictEqual(calls, 1);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
