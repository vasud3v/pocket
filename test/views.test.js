'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const views = require('../src/views');

test('views: formats singular, plural, thousands, and millions', () => {
  assert.equal(views.formatViews(0), '0 views');
  assert.equal(views.formatViews(1), '1 view');
  assert.equal(views.formatViews(42), '42 views');
  assert.equal(views.formatViews(1200), '1.2k views');
  assert.equal(views.formatViews(2000), '2k views');
  assert.equal(views.formatViews(1500000), '1.5M views');
});

test('views: deduplicates same viewer within 30m window', () => {
  views.clearDedupeForTest();
  const t0 = 1_000_000;
  assert.equal(views.shouldCountView('vid.mp4', 'ip1', t0), true);
  assert.equal(views.shouldCountView('vid.mp4', 'ip1', t0 + 5_000), false);
  assert.equal(views.shouldCountView('vid.mp4', 'ip2', t0 + 5_000), true);
  assert.equal(views.shouldCountView('vid.mp4', 'ip1', t0 + views.DEDUPE_TTL_MS + 1), true);
});
