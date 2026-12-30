'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PLANS,
  getPlan,
  resolvePlan,
  periodKey,
  monthStart,
} = require('../src/vault/plans');

const NOW = Date.UTC(2026, 11, 28, 12, 34, 56);
const HOUR = 3600 * 1000;

test('getPlan returns the numeric catalog and rejects unknown names', () => {
  assert.equal(getPlan('free').monthlyFetchBytes, 2 * 1024 ** 3);
  assert.equal(getPlan('plus').maxFileBytes, 20 * 1024 ** 3);
  assert.equal(getPlan('unlimited').maxActiveTransfers, 5);
  assert.equal(getPlan('plus').priceCents, 499);
  assert.throws(() => getPlan('platinum'), (err) => err.code === 'unknown_plan');
});

test('resolvePlan falls back to free for no, inactive, or expired membership', () => {
  assert.equal(resolvePlan(null, PLANS, NOW).code, 'free');
  assert.equal(
    resolvePlan({ plan_code: 'plus', status: 'cancelled', period_end: NOW + HOUR }, PLANS, NOW).code,
    'free'
  );
  assert.equal(
    resolvePlan({ plan_code: 'plus', status: 'active', period_end: NOW - 1 }, PLANS, NOW).code,
    'free'
  );
  assert.equal(
    resolvePlan({ plan_code: 'plus', status: 'active', period_end: NOW + HOUR }, PLANS, NOW).code,
    'plus'
  );
});

test('resolvePlan reads database rows supplied as snake_case or camelCase', () => {
  const rows = [
    {
      code: 'free',
      monthly_fetch_bytes: 1,
      soft_fetch_bytes: 1,
      storage_bytes: 1,
      max_file_bytes: 1,
      max_active_transfers: 1,
      delivery_bps: 0,
      price_cents: 0,
    },
    {
      code: 'plus',
      monthly_fetch_bytes: 7,
      soft_fetch_bytes: 5,
      storage_bytes: 9,
      max_file_bytes: 11,
      max_active_transfers: 2,
      delivery_bps: 123,
      price_cents: 499,
    },
  ];
  const plan = resolvePlan(
    { plan_code: 'plus', status: 'active', period_end: NOW + HOUR },
    rows,
    NOW
  );
  assert.equal(plan.monthlyFetchBytes, 7);
  assert.equal(plan.softFetchBytes, 5);
  assert.equal(plan.storageBytes, 9);
  assert.equal(plan.maxFileBytes, 11);
  assert.equal(plan.maxActiveTransfers, 2);
  assert.equal(plan.deliveryBps, 123);
  assert.equal(plan.priceCents, 499);

  const camel = resolvePlan(
    { plan_code: 'plus', status: 'active', period_end: NOW + HOUR },
    { plus: { code: 'plus', monthlyFetchBytes: 42, maxFileBytes: 43 } },
    NOW
  );
  assert.equal(camel.monthlyFetchBytes, 42);
  assert.equal(camel.maxFileBytes, 43);
});

test('resolvePlan rejects a membership whose plan is missing, even with paid dates', () => {
  assert.throws(
    () =>
      resolvePlan(
        { plan_code: 'ghost', status: 'active', period_end: NOW + HOUR },
        PLANS,
        NOW
      ),
    (err) => err.code === 'unknown_plan'
  );
});

test('resolvePlan is free at exactly period_end', () => {
  assert.equal(
    resolvePlan({ plan_code: 'unlimited', status: 'active', period_end: NOW }, PLANS, NOW).code,
    'free'
  );
});

test('monthStart is UTC midnight on the first of the month', () => {
  assert.equal(monthStart(NOW), Date.UTC(2026, 11, 1));
  assert.equal(monthStart(Date.UTC(2027, 0, 1, 0, 0, 0)), Date.UTC(2027, 0, 1));
});

test('periodKey is the UTC month start for free and the membership start for paid', () => {
  const periodStart = Date.UTC(2026, 10, 15, 8, 0, 0);
  assert.equal(periodKey(null, NOW), String(monthStart(NOW)));
  assert.equal(
    periodKey(
      { plan_code: 'plus', status: 'active', period_start: periodStart, period_end: NOW + HOUR },
      NOW
    ),
    String(periodStart)
  );
  assert.equal(
    periodKey(
      { plan_code: 'plus', status: 'active', period_start: periodStart, period_end: NOW - 1 },
      NOW
    ),
    String(monthStart(NOW))
  );
});
