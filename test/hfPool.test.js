'use strict';

// Pool placement, accounting and failover. The S3 client is replaced with a
// deterministic fake, so these run without credentials or network access.

const test = require('node:test');
const assert = require('node:assert/strict');
const { HfPool } = require('../src/storage/pool');
const { HfError } = require('../src/storage/hf');

const GB = 1024 ** 3;

function fakeAccount(id, { quotaBytes = 10 * GB, fail, visibility = 'public' } = {}) {
  return {
    id,
    namespace: id,
    bucket: 'b',
    configured: true,
    visibility,
    quotaBytes,
    fail: fail || null,
    calls: 0,
    async createMultipart() {
      this.calls++;
      if (this.fail) throw this.fail;
      return `upload-${id}`;
    },
    async remove() {},
    presignPart: () => 'https://example/part',
    resolveUrl: key => `https://example/${key}`,
  };
}

function makePool(accounts) {
  return new HfPool(accounts, {
    logger: { warn() {}, log() {}, error() {} },
    createAccount: entry => entry,
  });
}

test('picks the account with the most headroom', () => {
  const small = fakeAccount('small', { quotaBytes: 10 * GB });
  const large = fakeAccount('large', { quotaBytes: 100 * GB });
  const pool = makePool([small, large]);
  assert.equal(pool.pick(1 * GB).id, 'large');
});

test('reservations reduce headroom and are released on abort', async () => {
  const a = fakeAccount('a', { quotaBytes: 10 * GB });
  const pool = makePool([a]);
  pool.syncUsage([{ account_id: 'a', bytes: 9 * GB }]);
  assert.equal(pool.pick(2 * GB), null);
  pool.reserve('k1', 'a', 512 * 1024 ** 2, 'owner');
  assert.equal(pool.pick(1 * GB), null);
  assert.equal(pool.reservedForOwner('owner'), 512 * 1024 ** 2);
  pool.release('k1');
  assert.equal(pool.pick(1 * GB).id, 'a');
});

test('commit converts a reservation into confirmed usage exactly once', () => {
  const a = fakeAccount('a', { quotaBytes: 10 * GB });
  const pool = makePool([a]);
  pool.reserve('k', 'a', 1 * GB);
  pool.commit('k');
  pool.commit('k');
  assert.equal(pool.used('a'), 1 * GB);
});

test('failover moves to the next account when one rejects the upload', async () => {
  const dead = fakeAccount('dead', { fail: new HfError('denied', { status: 403, code: 'AccessDenied' }) });
  const alive = fakeAccount('alive');
  const pool = makePool([dead, alive]);
  const created = await pool.createMultipart('key', { size: 1 * GB, mime: 'text/plain' });
  assert.equal(created.account.id, 'alive');
  assert.equal(created.uploadId, 'upload-alive');
  assert.equal(pool.stats().find(s => s.id === 'dead').state, 'cooling');
  // A cooling account is skipped, not retried on every request.
  assert.equal(pool.pick(1 * GB).id, 'alive');
  assert.equal(dead.calls, 1);
});

test('returns 507 when every usable account is full', async () => {
  const pool = makePool([fakeAccount('a', { quotaBytes: 1 * GB })]);
  pool.syncUsage([{ account_id: 'a', bytes: 1 * GB }]);
  await assert.rejects(
    () => pool.createMultipart('key', { size: 2 * GB, mime: 'text/plain' }),
    err => err.status === 507 && err.code === 'InsufficientStorage'
  );
});

test('returns 503 when every account is cooling down', async () => {
  const pool = makePool([fakeAccount('a')]);
  pool.noteFailure('a', new HfError('bad credentials', { status: 401 }));
  await assert.rejects(
    () => pool.createMultipart('key', { size: 1 * GB, mime: 'text/plain' }),
    err => err.status === 503
  );
});

test('abandoned reservations are swept after the TTL', () => {
  const pool = makePool([fakeAccount('a')]);
  pool.reserve('old', 'a', 1 * GB);
  assert.equal(pool.sweepReservations(Date.now() + 25 * 60 * 60 * 1000), 1);
  assert.equal(pool.used('a'), 0);
});

test('usage sync ignores unknown accounts and reports quota state', () => {
  const pool = makePool([fakeAccount('a', { quotaBytes: 2 * GB })]);
  pool.syncUsage([
    { account_id: 'a', bytes: 1.5 * GB },
    { account_id: 'ghost', bytes: 99 * GB },
  ]);
  const [state] = pool.stats();
  assert.equal(state.usedBytes, 1.5 * GB);
  assert.equal(state.headroomBytes, 0.5 * GB);
  assert.equal(state.state, 'ok');
});

test('public and private accounts can share one pool', () => {
  const open = fakeAccount('open', { quotaBytes: 10 * GB, visibility: 'public' });
  const closed = fakeAccount('closed', { quotaBytes: 20 * GB, visibility: 'private' });
  const pool = makePool([open, closed]);
  // Placement is by headroom, so the private account can win a large upload.
  assert.equal(pool.pick(15 * GB).id, 'closed');
  const byId = new Map(pool.stats().map(state => [state.id, state]));
  assert.equal(byId.get('open').visibility, 'public');
  assert.equal(byId.get('closed').visibility, 'private');
});


test('placement can be restricted to one storage visibility', () => {
  const pool = makePool([
    fakeAccount('pub', { visibility: 'public' }),
    fakeAccount('priv', { visibility: 'private' }),
  ]);
  assert.equal(pool.pick(1024, { visibility: 'private' }).id, 'priv');
  assert.equal(pool.pick(1024, { visibility: 'public' }).id, 'pub');
  // No restriction: whoever has the most headroom.
  assert.ok(['pub', 'priv'].includes(pool.pick(1024).id));
});

test('an unservable visibility never falls back to another bucket', async () => {
  const pool = makePool([fakeAccount('pub', { visibility: 'public' })]);
  assert.equal(pool.pick(1024, { visibility: 'private' }), null);
  // createMultipart must report capacity, not silently place it publicly.
  await assert.rejects(
    () => pool.createMultipart('k', { size: 1024, visibility: 'private' }),
    err => err instanceof HfError && err.status === 507,
  );
});

test('a probe marks dead buckets out and the fleet unavailable', async () => {
  const good = fakeAccount('good');
  good.probe = async () => true;
  const dead = fakeAccount('dead');
  dead.probe = async () => false;
  const pool = makePool([good, dead]);

  const results = await pool.probe();
  assert.deepEqual(results.map(r => [r.id, r.ok]), [['good', true], ['dead', false]]);
  assert.equal(pool.isUsable('good'), true);
  assert.equal(pool.isUsable('dead'), false, 'a bucket that cannot answer is not usable');
  assert.equal(pool.isAvailable(), true, 'one healthy bucket is enough');

  const snap = pool.snapshot();
  assert.equal(snap.enabled, true);
  assert.equal(snap.available, true);
  const byId = Object.fromEntries(snap.accounts.map(a => [a.id, a]));
  assert.equal(byId.good.healthy, true);
  assert.equal(byId.dead.healthy, false);
  assert.ok(byId.dead.lastError);
  assert.equal(typeof byId.good.headroomBytes, 'number');
});

test('a throwing probe is contained and cools the bucket down', async () => {
  const boom = fakeAccount('boom');
  boom.probe = async () => { throw new HfError('signature mismatch', { status: 403 }); };
  const pool = makePool([boom]);
  const results = await pool.probe();
  assert.deepEqual(results, [{ id: 'boom', ok: false, error: 'signature mismatch' }]);
  assert.equal(pool.isAvailable(), false, 'nothing usable means the path is unavailable');
  assert.equal(pool.snapshot().available, false);
});

test('a full fleet is unavailable even when every bucket is healthy', () => {
  const tiny = fakeAccount('tiny', { quotaBytes: 1024 });
  const pool = makePool([tiny]);
  pool.syncUsage([{ account_id: 'tiny', bytes: 2048 }]);
  assert.equal(pool.isUsable('tiny'), true);
  assert.equal(pool.isAvailable(), false, 'no headroom means no large uploads');
});
