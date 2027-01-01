'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const refresher = require('../src/discordUrlRefresher');
const state = require('../src/userVideoState');

test('discordUrlRefresher: detects missing and expiring URLs accurately', () => {
  const now = 1_000_000_000;
  assert.equal(refresher.isExpiringSoon({ channel_id: 'c', message_id: 'm', cdn_expires_at: null }, now), true);
  assert.equal(refresher.isExpiringSoon({ channel_id: 'c', message_id: 'm', cdn_expires_at: now + 3600_000 }, now), true);
  assert.equal(refresher.isExpiringSoon({ channel_id: 'c', message_id: 'm', cdn_expires_at: now + 10 * 3600_000 }, now), false);
});

test('userVideoState: normalizes and clamps state patches safely', () => {
  assert.deepEqual(
    state.normalizeStatePatch({ liked: true, watchLater: false, positionSec: -5, durationSec: 120.7 }),
    { liked: true, watch_later: false, position_sec: 0, duration_sec: 120 },
  );
  assert.deepEqual(state.normalizeStatePatch({ unknown: 'x' }), {});
});
