'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const rec = require('../src/recommendations');

test('recommendations: tokenizes meaningful terms and strips stop words', () => {
  const toks = rec.tokenize('STARS-375_1080p_the_clip.mp4');
  assert.ok(toks.includes('stars'));
  assert.ok(toks.includes('375'));
  assert.ok(!toks.includes('1080p'));
  assert.ok(!toks.includes('the'));
  assert.ok(!toks.includes('mp4'));
});

test('recommendations: ranks same-pack and similar titles highest', () => {
  const target = {
    name: 'a.mp4',
    original_name: 'Tokyo Travel Vlog Part 1.mp4',
    mime: 'video/mp4',
    size: 100_000_000,
    vault_item_id: 'pack-1',
    visibility: 'private',
  };
  const candidates = [
    { name: 'b.mp4', original_name: 'Tokyo Travel Vlog Part 2.mp4', mime: 'video/mp4', size: 110_000_000, vault_item_id: 'pack-1', visibility: 'private' },
    { name: 'c.mp4', original_name: 'Tokyo Food Tour.mp4', mime: 'video/mp4', size: 95_000_000, vault_item_id: 'pack-2', visibility: 'private' },
    { name: 'd.mp4', original_name: 'Random Cooking Lesson.mp4', mime: 'video/mp4', size: 90_000_000, vault_item_id: 'pack-3', visibility: 'private' },
    { name: 'img.jpg', original_name: 'Tokyo.jpg', mime: 'image/jpeg', size: 500_000, vault_item_id: 'pack-1', visibility: 'private' },
  ];
  const ranked = rec.rankRecommendations(target, candidates, { limit: 10 });
  assert.equal(ranked.length, 3); // image excluded
  assert.equal(ranked[0].name, 'b.mp4');
  assert.equal(ranked[0].reason, 'Same pack');
  assert.equal(ranked[1].name, 'c.mp4');
  assert.equal(ranked[1].watchUrl, '/vault/watch/c.mp4');
});

test('recommendations: produces varied fallback order across different videos', () => {
  const candidates = Array.from({ length: 16 }, (_, i) => ({
    name: `v${i}.mp4`,
    original_name: `unique${i}.mp4`,
    mime: 'video/mp4',
    size: 10_000_000,
    uploaded_at: Date.now() - i * 1000,
    visibility: 'public',
  }));
  const r1 = rec.rankRecommendations({ name: 'x1.mp4', original_name: 'alpha.mp4', size: 10_000_000 }, candidates, { limit: 6 });
  const r2 = rec.rankRecommendations({ name: 'x2.mp4', original_name: 'beta.mp4', size: 10_000_000 }, candidates, { limit: 6 });
  assert.notDeepEqual(r1.map(x => x.name), r2.map(x => x.name));
});

test('recommendations: boosts co-viewed videos ("Watchers also liked")', () => {
  const candidates = [
    { name: 'a1.mp4', original_name: 'first.mp4', mime: 'video/mp4', size: 10_000_000, view_count: 1, uploaded_at: Date.now() },
    { name: 'a2.mp4', original_name: 'second.mp4', mime: 'video/mp4', size: 10_000_000, view_count: 1, uploaded_at: Date.now() },
  ];
  const coViews = new Map([['a2.mp4', 4.5]]);
  const ranked = rec.rankRecommendations({ name: 'src.mp4', original_name: 'start.mp4', size: 10_000_000 }, candidates, { coViews });
  assert.equal(ranked[0].name, 'a2.mp4');
  assert.equal(ranked[0].reason, 'Watchers also liked');
});
