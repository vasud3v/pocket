'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sbd = require('../src/storyboardDiscord');

test('storyboardDiscord: builds standard metadata shape from Supabase rows', () => {
  const meta = sbd.buildMetaFromRows('clip.mp4', [
    { sheet_index: 1, cols: 5, rows: 5, frame_count: 50, duration_sec: 100, interval_sec: 2, version: 'abc' },
    { sheet_index: 0, cols: 5, rows: 5, frame_count: 50, duration_sec: 100, interval_sec: 2, version: 'abc' },
  ]);
  assert.equal(meta.ready, true);
  assert.equal(meta.provider, 'discord');
  assert.equal(meta.sheets.length, 2);
  assert.ok(meta.sheet.includes('i=0&v=abc'));
  assert.ok(meta.sheets[1].includes('i=1&v=abc'));
});

test('storyboardDiscord: rejects partial uploads missing sheet 0', () => {
  const meta = sbd.buildMetaFromRows('partial.mp4', [
    { sheet_index: 1, cols: 5, rows: 5, frame_count: 50, duration_sec: 100, interval_sec: 2, version: 'abc' },
  ]);
  assert.equal(meta, null);
});

test('storyboardDiscord: detects fresh vs expiring Discord CDN URLs', () => {
  const now = 1_000_000_000;
  assert.equal(sbd.isUrlFresh({ cdn_url: 'https://cdn.discordapp.com/x', cdn_expires_at: now + 3600_000 }, now), true);
  assert.equal(sbd.isUrlFresh({ cdn_url: 'https://cdn.discordapp.com/x', cdn_expires_at: now + 60_000 }, now), false);
  assert.equal(sbd.isUrlFresh({ cdn_url: null, cdn_expires_at: now + 3600_000 }, now), false);
});
