'use strict';

// Transfer queue facade (Task 1.4). All durable state lives in the metadata
// backend; this module is the single state machine used by routes and worker.

const crypto = require('crypto');
const plans = require('./plans');
const { VaultError } = require('./errors');
const { isMagnetUrl, magnetTitle, maskMagnet } = require('./magnet');

function backend() { return require('../dbAdapter'); }

async function resolveOwnerPlan(owner, now = Date.now()) {
  const [planRows, membership] = await Promise.all([
    backend().vaultPlans(),
    backend().vaultMembership(owner),
  ]);
  const plan = plans.resolvePlan(membership, planRows, now);
  return { plan, membership, periodKey: plans.periodKey(membership, now) };
}

function titleFromUrl(raw) {
  if (isMagnetUrl(raw)) {
    const magnetName = magnetTitle(raw);
    if (magnetName) return magnetName;
  }
  try {
    const url = new URL(String(raw));
    const base = url.pathname.split('/').filter(Boolean).pop();
    const title = base ? decodeURIComponent(base) : url.hostname;
    return (title || 'Untitled').slice(0, 200);
  } catch { return 'Untitled'; }
}

function maskedSourceUrl(raw) {
  if (isMagnetUrl(raw)) return maskMagnet(raw);
  try {
    const url = new URL(String(raw));
    return `${url.origin}${url.pathname}`;
  } catch { return null; }
}

async function enqueueTransfer({ owner, url, name, idempotencyKey = null, kind = 'url' } = {}) {
  if (!owner) throw new VaultError('invalid_url', 'An owner is required.');
  const db = backend();
  if (idempotencyKey) {
    const existing = await db.vaultGetTransferByIdempotency(owner, idempotencyKey);
    if (existing) {
      const item = await db.vaultGetItem(existing.item_id, owner, { includeDeleted: true });
      return { duplicate: true, duplicateReason: 'idempotency', transfer: existing, item };
    }
  }
  const liveItem = await db.vaultGetItemLiveBySource(owner, kind, url);
  if (liveItem) {
    const live = await db.vaultGetLiveTransferForItem(liveItem.id);
    if (live) return { duplicate: true, duplicateReason: 'live_source', transfer: live, item: liveItem };
  }

  const { plan, periodKey } = await resolveOwnerPlan(owner);
  const usage = await db.vaultUsage(owner, periodKey);
  const monthlyRemaining = Math.max(0, plan.monthlyFetchBytes - (Number(usage.fetched_bytes) || 0) - (Number(usage.reserved_bytes) || 0));
  if (monthlyRemaining <= 0 || plan.monthlyFetchBytes <= 0) {
    throw new VaultError('quota_exceeded', 'This file would go over your monthly fetch allowance.');
  }
  const storageUsed = await db.vaultStorageBytes(owner);
  const storageHeadroom = Math.max(0, plan.storageBytes - storageUsed);
  if (storageHeadroom <= 0) {
    throw new VaultError('storage_exceeded', 'There is not enough storage left for this file.');
  }
  const amount = Math.min(plan.maxFileBytes, monthlyRemaining, storageHeadroom);
  if (amount <= 0) throw new VaultError('too_large', 'This file is larger than the limit for your plan.');

  const itemId = crypto.randomUUID();
  const transferId = crypto.randomUUID();
  const title = name ? String(name).slice(0, 200) : titleFromUrl(url);
  const now = Date.now();
  const created = await db.vaultEnqueueTransfer({
    item: {
      id: itemId, ownerHash: owner, title, sourceKind: kind, sourceUrl: url,
      status: 'queued', totalBytes: 0, createdAt: now,
    },
    transfer: {
      id: transferId, ownerHash: owner, itemId, kind, sourceUrl: url,
      requestedName: name ? String(name).slice(0, 200) : null,
      maxBytes: amount, reservedBytes: amount, state: 'queued',
      periodKey, idempotencyKey: idempotencyKey ? String(idempotencyKey).slice(0, 200) : null,
      createdAt: now,
    },
    amount,
    limitBytes: plan.monthlyFetchBytes,
  });
  if (!created || !created.ok) {
    if (created && created.reason === 'duplicate_idem') {
      const existing = await db.vaultGetTransferByIdempotency(owner, idempotencyKey);
      if (existing) {
        const item = await db.vaultGetItem(existing.item_id, owner, { includeDeleted: true });
        return { duplicate: true, duplicateReason: 'idempotency', transfer: existing, item };
      }
    }
    if (created && created.reason === 'duplicate_live') {
      const liveItem = await db.vaultGetItemLiveBySource(owner, kind, url);
      if (liveItem) {
        const live = await db.vaultGetLiveTransferForItem(liveItem.id);
        if (live) return { duplicate: true, duplicateReason: 'live_source', transfer: live, item: liveItem };
      }
    }
    throw new VaultError('quota_exceeded', 'This file would go over your monthly fetch allowance.');
  }
  return { duplicate: false, transfer: created.transfer, item: created.item, plan, periodKey };
}

async function claimTransfer(worker, leaseMs) {
  return backend().vaultClaimTransfer(worker, leaseMs);
}

async function heartbeatTransfer(id, worker, leaseMs, patch = {}) {
  const leaseUntil = Date.now() + leaseMs;
  return backend().vaultHeartbeatTransfer(id, worker, leaseUntil, patch);
}

async function finalizeTransfer(args) {
  return backend().vaultFinalizeTransfer(args);
}

async function failTransfer(args) {
  return backend().vaultFailTransfer(args);
}

async function cancelTransfer(id, owner) {
  return backend().vaultCancelTransfer(id, owner);
}

async function getTransfer(id, owner) {
  return backend().vaultGetTransfer(id, owner);
}

module.exports = {
  resolveOwnerPlan,
  enqueueTransfer,
  claimTransfer,
  heartbeatTransfer,
  finalizeTransfer,
  failTransfer,
  cancelTransfer,
  getTransfer,
  titleFromUrl,
  maskedSourceUrl,
};
