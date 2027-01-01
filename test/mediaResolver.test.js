'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mr = require('../src/mediaResolver');
const remux = require('../src/discordMp4Stream');

test('mediaResolver: classifies all 4 storage states accurately', () => {
  const discRend = JSON.stringify([{ height: 720, key: 'k720', hls: { provider: 'discord', count: 10 } }]);
  assert.equal(mr.storageState({ storage: 'hf', object_key: 'orig', preview_renditions: '[]' }), 'hf_only');
  assert.equal(mr.storageState({ storage: 'hf', object_key: 'orig', preview_renditions: discRend }), 'dual');
  assert.equal(mr.storageState({ storage: 'hf', original_dropped: true, preview_renditions: discRend }), 'discord_only');
  assert.equal(mr.storageState({ storage: 'hf', original_dropped: true, preview_renditions: '[]' }), 'missing');
});

test('mediaResolver: picks best Discord rendition and version suffix', () => {
  const row = {
    storage: 'hf',
    original_dropped: true,
    preview_renditions: JSON.stringify([
      { height: 1080, key: 'k1080', hls: { provider: 'discord', count: 20 } },
      { height: 480, key: 'k480', hls: { provider: 'discord', count: 20 } },
      { height: 720, key: 'k720', hls: { provider: 'discord', count: 20 } },
    ]),
  };
  assert.equal(mr.bestDiscordRendition(row, 720).height, 720);
  assert.equal(mr.bestDiscordRendition(row, 500).height, 480);
  assert.equal(mr.bestDiscordRendition(row, 0).height, 1080);
  assert.equal(mr.shouldServeFromDiscord(row), true);
  assert.equal(mr.versionSuffix(row), 'd');
});

test('discordMp4Stream: enforces per-IP slot limit cleanly', () => {
  const s1 = remux.tryAcquireSlot('10.0.0.1');
  assert.equal(s1.ok, true);
  const s2 = remux.tryAcquireSlot('10.0.0.1');
  assert.equal(s2.ok, false);
  assert.equal(s2.reason, 'ip_busy');
  s1.release();
  const s3 = remux.tryAcquireSlot('10.0.0.1');
  assert.equal(s3.ok, true);
  s3.release();
});
