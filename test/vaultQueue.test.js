'use strict';

// Queue, quota, worker, and trash-purge tests on a fresh SQLite database.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mewpocket-vault-queue-'));
  process.env.DATA_DIR = dir;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.VAULT_URL_SECRET = 's'.repeat(40);
  for (const mod of ['../src/config', '../src/db', '../src/dbAdapter', '../bootstrap']) {
    delete require.cache[require.resolve(mod)];
  }
  require('../bootstrap');
  const db = require('../src/db');
  const store = require('../src/vault/store');
  const queue = require('../src/vault/queue');
  const usage = require('../src/vault/usage');
  return { dir, db, store, queue, usage };
}

test('enqueue reserves quota, claim gives one row, heartbeat and lease rules hold', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const now = Date.now();
  db.vaultSetMembership({ ownerHash: 'owner-a', planCode: 'plus', status: 'active', periodStart: now, periodEnd: now + 86400000 });

  const created = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/a.mp4' });
  assert.equal(created.duplicate, false);
  assert.equal(created.transfer.state, 'queued');
  assert.ok(created.transfer.max_bytes > 0);
  assert.equal(created.transfer.reserved_bytes, created.transfer.max_bytes);
  assert.equal(Number(created.item.total_bytes), 0);

  const usageRow = db.vaultUsage('owner-a', created.periodKey);
  assert.equal(Number(usageRow.reserved_bytes), Number(created.transfer.reserved_bytes));
  assert.equal(Number(usageRow.fetched_bytes), 0);

  // Duplicate live source returns the existing transfer, no new reservation.
  const dup = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/a.mp4' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.transfer.id, created.transfer.id);
  assert.equal(db.vaultActiveTransferCount('owner-a'), 1);

  // Idempotency key returns the same row too.
  const keyed1 = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/b.mp4', idempotencyKey: 'k1' });
  assert.equal(keyed1.duplicate, false);
  const keyed2 = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/c.mp4', idempotencyKey: 'k1' });
  assert.equal(keyed2.duplicate, true);
  assert.equal(keyed2.transfer.id, keyed1.transfer.id);

  // Claim only one row while the other is already leased.
  const first = await queue.claimTransfer('worker-1', 120000);
  assert.ok(first);
  assert.equal(first.state, 'fetching');
  assert.equal(first.attempts, 1);
  const second = await queue.claimTransfer('worker-2', 120000);
  assert.ok(second && second.id !== first.id);
  const third = await queue.claimTransfer('worker-3', 120000);
  assert.equal(third, null);

  // Heartbeat from owner extends; from non-owner does nothing.
  const beats = await queue.heartbeatTransfer(first.id, 'worker-1', 60000, { bytesFetched: 123 });
  assert.ok(beats);
  assert.equal(Number(db.vaultGetTransferById(first.id).bytes_fetched), 123);
  const wrong = await queue.heartbeatTransfer(first.id, 'someone-else', 60000, { bytesFetched: 999 });
  assert.equal(wrong, 0);
  assert.equal(Number(db.vaultGetTransferById(first.id).bytes_fetched), 123);

  // A lease of 1 ms expires and the row is claimable again with attempts incremented.
  const shortLease = await queue.claimTransfer('worker-4', 1);
  // Lease the remaining queued row briefly, wait, then reclaim it.
  if (!shortLease) {
    const t = db.vaultGetTransferById(keyed1.transfer.id);
    db.vaultCancelTransfer(t.id, 'owner-a');
    // Create a fresh row for the lease-expiry check.
    const fresh = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/d.mp4' });
    const claimed = await queue.claimTransfer('worker-5', 1);
    assert.equal(claimed.id, fresh.transfer.id);
    await new Promise(r => setTimeout(r, 10));
    const reclaimed = await queue.claimTransfer('worker-6', 60000);
    assert.equal(reclaimed.id, fresh.transfer.id);
    assert.equal(reclaimed.attempts, 2);
  } else {
    await new Promise(r => setTimeout(r, 10));
    const reclaimed = await queue.claimTransfer('worker-6', 60000);
    assert.equal(reclaimed.id, shortLease.id);
    assert.equal(reclaimed.attempts, 2);
  }
  db.closeDb();
});

test('quota reservation rejects a transfer above the monthly cap and changes nothing', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const now = Date.now();
  const period = String(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1));
  db.getDb().prepare('INSERT INTO vault_usage (owner_hash, period_key, fetched_bytes, reserved_bytes) VALUES (?, ?, ?, ?)')
    .run('owner-a', period, 2 * 1024 ** 3, 0); // free cap reached (2 GiB)
  await assert.rejects(
    queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/big.mp4' }),
    err => err.code === 'quota_exceeded'
  );
  assert.equal(db.vaultActiveTransferCount('owner-a'), 0);
  const snap = await require('../src/vault/usage').snapshot('owner-a');
  assert.equal(snap.remainingBytes, 0);
  db.closeDb();
});

test('finalize is idempotent; failure charges fetched bytes and releases the rest', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const created = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/f.mp4' });
  const claimed = await queue.claimTransfer('w1', 120000);
  assert.equal(claimed.id, created.transfer.id);
  await queue.heartbeatTransfer(claimed.id, 'w1', 120000, { bytesFetched: 500 });
  const fin1 = await queue.finalizeTransfer({
    transferId: claimed.id, worker: 'w1', fileName: 'vaultfile1.mp4', ownerHash: 'owner-a',
    originalName: 'f.mp4', mime: 'video/mp4', size: 500, objectKey: 'vault/owner-a/item/file.mp4', accountId: 'acct-1',
  });
  assert.equal(fin1.transfer.state, 'done');
  assert.equal(fin1.file.visibility, 'private');
  assert.equal(fin1.file.vault_item_id, created.item.id);
  const fin2 = await queue.finalizeTransfer({
    transferId: claimed.id, worker: 'w1', fileName: 'vaultfile1.mp4', ownerHash: 'owner-a',
    originalName: 'f.mp4', mime: 'video/mp4', size: 500, objectKey: 'vault/owner-a/item/file.mp4', accountId: 'acct-1',
  });
  assert.equal(fin2.transfer.state, 'done');
  const count = db.getDb().prepare('SELECT COUNT(*) AS n FROM files WHERE vault_item_id = ?').get(created.item.id).n;
  assert.equal(count, 1);
  const period = created.periodKey;
  const usageAfter = db.vaultUsage('owner-a', period);
  assert.equal(Number(usageAfter.fetched_bytes), 500);
  assert.equal(Number(usageAfter.reserved_bytes), 0);

  // Failure path: retry=false charges actual bytes and releases the reservation.
  const created2 = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/g.mp4' });
  const claimed2 = await queue.claimTransfer('w1', 120000);
  assert.equal(claimed2.id, created2.transfer.id);
  await queue.heartbeatTransfer(claimed2.id, 'w1', 120000, { bytesFetched: 300 });
  await queue.failTransfer({ transferId: claimed2.id, code: 'source_unavailable', message: 'boom', retry: false, backoffMs: 0 });
  const t2 = db.vaultGetTransferById(claimed2.id);
  assert.equal(t2.state, 'failed');
  assert.equal(t2.error_code, 'source_unavailable');
  const usageFinal = db.vaultUsage('owner-a', period);
  assert.equal(Number(usageFinal.fetched_bytes), 800);
  assert.equal(Number(usageFinal.reserved_bytes), 0);

  // Retry keeps the reservation and requeues.
  const created3 = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/h.mp4' });
  const claimed3 = await queue.claimTransfer('w1', 120000);
  await queue.failTransfer({ transferId: claimed3.id, code: 'source_unavailable', message: 'later', retry: true, backoffMs: 5000 });
  const t3 = db.vaultGetTransferById(claimed3.id);
  assert.equal(t3.state, 'queued');
  assert.ok(Number(t3.next_attempt_at) > Date.now());
  assert.ok(Number(db.vaultUsage('owner-a', period).reserved_bytes) >= Number(created3.transfer.reserved_bytes));
  db.closeDb();
});

test('worker fetches a range-capable source into a private file and settles usage', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const body = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < body.length; i++) body[i] = i % 251;
  const server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!m) { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': body.length }); res.end(body); return; }
    const start = Number(m[1]); const end = Math.min(Number(m[2]), body.length - 1);
    res.writeHead(206, {
      'content-type': 'video/mp4', 'etag': '"w1"', 'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${body.length}`,
    });
    res.end(body.subarray(start, end + 1));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const prevPrivate = process.env.VAULT_ALLOW_PRIVATE;
  process.env.VAULT_ALLOW_PRIVATE = '1';

  const received = [];
  const fake = {
    aborted: 0, uploads: 0, completed: null,
    async createMultipart(key, { mime }) {
      fake.uploads += 1;
      return {
        account: {
          id: 'acct-fake',
          presignPart: (k, u, n) => `http://fake.local/part/${n}`,
          complete: async (k, u, parts) => { fake.completed = { key: k, parts }; return { etag: 'done' }; },
          abort: async () => { fake.aborted += 1; },
        },
        uploadId: `u-${fake.uploads}`,
      };
    },
  };
  const putImpl = async (url, init) => {
    const n = Number(/\/part\/(\d+)/.exec(url)[1]);
    received[n] = Buffer.from(init.body);
    return { ok: true, status: 200, headers: { get: name => (name.toLowerCase() === 'etag' ? `"p${n}"` : null) } };
  };
  try {
    const created = await queue.enqueueTransfer({ owner: 'owner-a', url: `http://127.0.0.1:${port}/video.mp4` });
    const { runVaultWorkerOnce } = require('../src/vault/worker');
    const result = await runVaultWorkerOnce({
      workerId: 'test-worker', storage: { hf: fake }, putImpl, allowedPorts: [port],
      partSize: 256 * 1024, partConcurrency: 2, rangeConcurrency: 2,
    });
    assert.equal(result.status, 'done');
    const transfer = db.vaultGetTransferById(created.transfer.id);
    assert.equal(transfer.state, 'done');
    const item = db.vaultGetItem(created.item.id, 'owner-a');
    assert.equal(item.status, 'ready');
    assert.equal(Number(item.total_bytes), body.length);
    const file = db.getFile(result.file.name);
    assert.equal(file.visibility, 'private');
    assert.equal(file.vault_item_id, created.item.id);
    assert.ok(file.object_key.startsWith('vault/owner-a/'));
    assert.equal(Number(file.size), body.length);
    const usageRow = db.vaultUsage('owner-a', created.periodKey);
    assert.equal(Number(usageRow.fetched_bytes), body.length);
    assert.equal(Number(usageRow.reserved_bytes), 0);
    assert.equal(fake.aborted, 0);
    assert.deepEqual(received.slice(1).reduce((acc, part) => Buffer.concat([acc, part]), Buffer.alloc(0)), body);
    assert.equal(fake.completed.parts.length, 4);
  } finally {
    server.close();
    if (prevPrivate === undefined) delete process.env.VAULT_ALLOW_PRIVATE;
    else process.env.VAULT_ALLOW_PRIVATE = prevPrivate;
    db.closeDb();
  }
});

test('worker retries a failing source, then marks the transfer failed with the charge', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('nope');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const prevPrivate = process.env.VAULT_ALLOW_PRIVATE;
  process.env.VAULT_ALLOW_PRIVATE = '1';
  try {
    const created = await queue.enqueueTransfer({ owner: 'owner-a', url: `http://127.0.0.1:${port}/no.mp4` });
    const { runVaultWorkerOnce } = require('../src/vault/worker');
    const result = await runVaultWorkerOnce({ workerId: 'w', storage: {}, allowedPorts: [port], maxAttempts: 2 });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'source_denied');
    assert.equal(hits, 1); // 403 is terminal, no retry
    const transfer = db.vaultGetTransferById(created.transfer.id);
    assert.equal(transfer.state, 'failed');
    assert.equal(transfer.error_code, 'source_denied');
    assert.equal(Number(db.vaultUsage('owner-a', created.periodKey).reserved_bytes), 0);
  } finally {
    server.close();
    if (prevPrivate === undefined) delete process.env.VAULT_ALLOW_PRIVATE;
    else process.env.VAULT_ALLOW_PRIVATE = prevPrivate;
    db.closeDb();
  }
});

test('expired trash is purged after its objects are removed; a storage failure keeps the row', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const created = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/trash.mp4' });
  const claimed = await queue.claimTransfer('w1', 120000);
  await queue.finalizeTransfer({
    transferId: claimed.id, worker: 'w1', fileName: 'trashtest.mp4', ownerHash: 'owner-a',
    originalName: 'trash.mp4', mime: 'video/mp4', size: 10, objectKey: 'vault/owner-a/item/trashtest.mp4', accountId: 'acct',
  });
  db.vaultSoftDeleteItem(created.item.id, 'owner-a');
  db.getDb().prepare('UPDATE vault_items SET deleted_at = ? WHERE id = ?').run(Date.now() - 40 * 86400000, created.item.id);

  const { purgeExpiredTrash } = require('../src/vault/worker');
  let removeShouldFail = true;
  const storage = { hf: { async removeObject() { if (removeShouldFail) throw new Error('HF down'); } } };
  const kept = await purgeExpiredTrash({ db, storage, now: Date.now(), trashDays: 30 });
  assert.equal(kept.kept, 1);
  assert.equal(kept.purged, 0);
  assert.ok(db.vaultGetItem(created.item.id, 'owner-a', { includeDeleted: true }));

  removeShouldFail = false;
  const purged = await purgeExpiredTrash({ db, storage, now: Date.now(), trashDays: 30 });
  assert.equal(purged.purged, 1);
  assert.equal(db.vaultGetItem(created.item.id, 'owner-a', { includeDeleted: true }), null);
  assert.equal(db.getFile('trashtest.mp4'), undefined);
  db.closeDb();
});

test('cancelling an active transfer releases its reservation so a free plan can fetch again', async () => {
  const { db, queue } = freshEnv();
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');

  const first = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/one.mp4' });
  assert.equal(first.transfer.state, 'queued');
  const before = db.vaultUsage('owner-a', first.periodKey);
  assert.equal(Number(before.reserved_bytes), Number(first.transfer.reserved_bytes));

  const cancelled = await queue.cancelTransfer(first.transfer.id, 'owner-a');
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.cancel_requested, 1);
  assert.equal(Number(cancelled.reserved_bytes), 0);
  const after = db.vaultUsage('owner-a', first.periodKey);
  assert.equal(Number(after.reserved_bytes), 0);
  assert.equal(Number(after.fetched_bytes), 0);

  // Free plan has room again: a second transfer does not hit quota_exceeded.
  const second = await queue.enqueueTransfer({ owner: 'owner-a', url: 'https://example.com/two.mp4' });
  assert.equal(second.duplicate, false);
  assert.equal(second.transfer.state, 'queued');

  // Cancelling twice keeps the refund idempotent.
  const again = await queue.cancelTransfer(first.transfer.id, 'owner-a');
  assert.equal(again.state, 'cancelled');
  assert.equal(Number(db.vaultUsage('owner-a', first.periodKey).reserved_bytes), Number(second.transfer.reserved_bytes));
  db.closeDb();
});
