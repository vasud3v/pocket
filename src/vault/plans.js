'use strict';

// Single source for the built-in catalog. Production still reads vault_plans
// (see db.vaultPlans) so an admin can change limits without a deploy; these
// numbers are only the seed/fallback and the test fixture.
const GiB = 1024 ** 3;

const PLANS = Object.freeze({
  free: Object.freeze({
    code: 'free',
    displayName: 'Free',
    monthlyFetchBytes: 2 * GiB,
    softFetchBytes: 1 * GiB,
    storageBytes: 2 * GiB,
    maxFileBytes: 2 * GiB,
    maxActiveTransfers: 1,
    deliveryBps: 0,
    priceCents: 0,
  }),
  plus: Object.freeze({
    code: 'plus',
    displayName: 'Plus',
    monthlyFetchBytes: 100 * GiB,
    softFetchBytes: 100 * GiB,
    storageBytes: 100 * GiB,
    maxFileBytes: 20 * GiB,
    maxActiveTransfers: 2,
    deliveryBps: 0,
    priceCents: 499,
  }),
  unlimited: Object.freeze({
    code: 'unlimited',
    displayName: 'Unlimited',
    monthlyFetchBytes: 1000 * GiB,
    softFetchBytes: 1000 * GiB,
    storageBytes: 1000 * GiB,
    maxFileBytes: 50 * GiB,
    maxActiveTransfers: 5,
    deliveryBps: 0,
    priceCents: 0,
  }),
});

function unknownPlan(name) {
  const err = new Error(`Unknown vault plan: ${name}`);
  err.code = 'unknown_plan';
  return err;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Accepts either the snake_case row returned by the DB adapters or the
// camelCase catalog shape, and always returns the camelCase shape.
function normalizePlan(row) {
  if (!row || typeof row !== 'object') return null;
  const code = row.code || row.plan_code;
  if (!code) return null;
  const base = PLANS[code] || {};
  return {
    code,
    displayName: row.display_name ?? row.displayName ?? base.displayName ?? code,
    monthlyFetchBytes: num(
      row.monthly_fetch_bytes ?? row.monthlyFetchBytes,
      base.monthlyFetchBytes ?? 0
    ),
    softFetchBytes: num(
      row.soft_fetch_bytes ?? row.softFetchBytes,
      base.softFetchBytes ?? 0
    ),
    storageBytes: num(row.storage_bytes ?? row.storageBytes, base.storageBytes ?? 0),
    maxFileBytes: num(row.max_file_bytes ?? row.maxFileBytes, base.maxFileBytes ?? 0),
    maxActiveTransfers: num(
      row.max_active_transfers ?? row.maxActiveTransfers,
      base.maxActiveTransfers ?? 1
    ),
    deliveryBps: num(row.delivery_bps ?? row.deliveryBps, base.deliveryBps ?? 0),
    priceCents: num(row.price_cents ?? row.priceCents, base.priceCents ?? 0),
  };
}

function collectPlans(planRows) {
  const out = new Map();
  if (Array.isArray(planRows)) {
    for (const row of planRows) {
      const plan = normalizePlan(row);
      if (plan) out.set(plan.code, plan);
    }
  } else if (planRows && typeof planRows === 'object') {
    for (const row of Object.values(planRows)) {
      const plan = normalizePlan(row);
      if (plan) out.set(plan.code, plan);
    }
  }
  return out;
}

function getPlan(name) {
  const plan = PLANS[name];
  if (!plan) throw unknownPlan(name);
  return plan;
}

function findPlan(name, planRows) {
  const fromRows = collectPlans(planRows).get(name);
  if (fromRows) return fromRows;
  if (PLANS[name]) return normalizePlan(PLANS[name]);
  throw unknownPlan(name);
}

function hasActiveMembership(membership, now) {
  return Boolean(
    membership &&
      membership.status === 'active' &&
      Number.isFinite(Number(membership.period_end)) &&
      Number(membership.period_end) > now
  );
}

function resolvePlan(membership, planRows, now = Date.now()) {
  if (!hasActiveMembership(membership, now)) {
    return findPlan('free', planRows);
  }
  return findPlan(membership.plan_code ?? membership.planCode, planRows);
}

function monthStart(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function periodKey(membership, now = Date.now()) {
  if (hasActiveMembership(membership, now)) {
    const start = Number(membership.period_start ?? membership.periodStart);
    if (Number.isFinite(start)) return String(start);
  }
  return String(monthStart(now));
}

async function resolveUserMaxUploadBytes(db, ownerHash, fallbackBytes = 2 * GiB, now = Date.now()) {
  const base = Math.max(0, Number(fallbackBytes) || 0);
  if (!db || !ownerHash || typeof db.vaultMembership !== 'function') {
    return { maxBytes: base, plan: normalizePlan(PLANS.free) };
  }
  try {
    const [planRows, membership] = await Promise.all([
      typeof db.vaultPlans === 'function' ? db.vaultPlans() : [],
      db.vaultMembership(ownerHash),
    ]);
    const plan = resolvePlan(membership, planRows, now);
    const tierMax = Math.max(0, Number(plan && plan.maxFileBytes) || 0);
    return { maxBytes: Math.max(base, tierMax), plan };
  } catch {
    return { maxBytes: base, plan: normalizePlan(PLANS.free) };
  }
}

module.exports = {
  PLANS,
  getPlan,
  normalizePlan,
  resolvePlan,
  resolveUserMaxUploadBytes,
  periodKey,
  monthStart,
};
