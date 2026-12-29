'use strict';

// Quota snapshot, start-of-transfer checks, and the optional delivery throttle.

const plans = require('./plans');
const { VaultError } = require('./errors');

function backend() { return require('../dbAdapter'); }

async function snapshot(owner, { now = Date.now() } = {}) {
  if (!owner) throw new VaultError('unauthorized', 'Sign in to use the vault.');
  const db = backend();
  const [planRows, membership] = await Promise.all([
    db.vaultPlans(),
    db.vaultMembership(owner),
  ]);
  const plan = plans.resolvePlan(membership, planRows, now);
  const periodKey = plans.periodKey(membership, now);
  const usage = await db.vaultUsage(owner, periodKey);
  const storageUsed = await db.vaultStorageBytes(owner);
  const fetched = Number(usage.fetched_bytes) || 0;
  const reserved = Number(usage.reserved_bytes) || 0;
  const monthly = plan.monthlyFetchBytes;
  const remaining = Math.max(0, monthly - fetched - reserved);
  const throttled = plan.deliveryBps > 0;
  return {
    plan: {
      code: plan.code,
      displayName: plan.displayName,
      monthlyFetchBytes: plan.monthlyFetchBytes,
      softFetchBytes: plan.softFetchBytes,
      storageBytes: plan.storageBytes,
      maxFileBytes: plan.maxFileBytes,
      maxActiveTransfers: plan.maxActiveTransfers,
      deliveryBps: plan.deliveryBps,
      priceCents: plan.priceCents,
    },
    period: { key: periodKey },
    fetchedBytes: fetched,
    reservedBytes: reserved,
    remainingBytes: remaining,
    storageUsedBytes: storageUsed,
    storageLimitBytes: plan.storageBytes,
    limits: {
      monthlyFetchBytes: plan.monthlyFetchBytes,
      softFetchBytes: plan.softFetchBytes,
      storageBytes: plan.storageBytes,
      maxFileBytes: plan.maxFileBytes,
      maxActiveTransfers: plan.maxActiveTransfers,
      deliveryBps: plan.deliveryBps,
    },
    deliveryBps: plan.deliveryBps,
    throttled,
  };
}

async function activeTransferCount(owner) {
  const db = backend();
  if (typeof db.vaultActiveTransferCount === 'function') return db.vaultActiveTransferCount(owner);
  const rows = await db.vaultListTransfers(owner, { active: true, limit: 200 });
  return rows.length;
}

// Checks run in plan order; the first failure is the code returned to the API.
async function assertCanStartTransfer(owner, { now = Date.now() } = {}) {
  const snap = await snapshot(owner, { now });
  if (!snap.plan || snap.plan.storageBytes <= 0) {
    return { ok: false, code: 'plan_required', message: 'Your account needs a storage plan before you can add files.' };
  }
  const active = await activeTransferCount(owner);
  if (active >= snap.plan.maxActiveTransfers) {
    return { ok: false, code: 'too_many_transfers', message: 'You already have the maximum number of transfers running.' };
  }
  if (snap.storageUsedBytes >= snap.plan.storageBytes) {
    return { ok: false, code: 'storage_exceeded', message: 'There is not enough storage left for this file.' };
  }
  if (snap.remainingBytes <= 0) {
    return { ok: false, code: 'quota_exceeded', message: 'This file would go over your monthly fetch allowance.' };
  }
  return { ok: true, snapshot: snap };
}

// Token bucket used only when a plan sets delivery_bps > 0. Rate is bytes/s.
// `take(bytes)` resolves once those bytes may be sent. `now` and `sleep` are
// injectable so tests run without real time.
function createThrottle({ rate, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const bytesPerMs = rate > 0 ? rate / 1000 : Infinity;
  const capacity = rate > 0 ? rate : Infinity; // 1 second burst
  let tokens = capacity;
  let last = now();
  let totalWaited = 0;
  async function take(bytes) {
    if (!(rate > 0) || !(bytes > 0)) return 0;
    let remaining = bytes;
    let waited = 0;
    while (remaining > 0) {
      const t = now();
      const elapsed = Math.max(0, t - last);
      if (elapsed > 0) {
        tokens = Math.min(capacity, tokens + elapsed * bytesPerMs);
        last = t;
      }
      if (tokens >= remaining) {
        tokens -= remaining;
        remaining = 0;
        break;
      }
      const use = Math.max(0, tokens);
      tokens = 0;
      remaining -= use;
      // Wait only for one bucket of tokens; the next loop refills from the
      // elapsed time between `last` and `now()`.
      const batch = Math.min(remaining, capacity);
      const needMs = batch / bytesPerMs;
      if (needMs > 0) {
        await sleep(needMs);
        waited += needMs;
        totalWaited += needMs;
        last = t;
      }
    }
    return waited;
  }
  return { rate, take, get waitedMs() { return totalWaited; } };
}

module.exports = { snapshot, activeTransferCount, assertCanStartTransfer, createThrottle, resolvePlanFor: async (owner, now) => (await snapshot(owner, { now })).plan };
