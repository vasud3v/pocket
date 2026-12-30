'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAria2Args, hasAria2 } = require('../src/vault/aria2');

test('buildAria2Args configures fast non-seeding DHT/PEX download with trackers', () => {
  const args = buildAria2Args({
    target: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
    dir: '/tmp/test-aria2',
    trackers: ['udp://tracker.opentrackr.org:1337/announce', 'https://tracker.example/announce'],
    maxConns: 90,
  });

  assert.ok(args.includes('--seed-time=0'));
  assert.ok(args.includes('--bt-stop-timeout=60'));
  assert.ok(args.includes('--follow-torrent=mem'));
  assert.ok(args.includes('--enable-dht=true'));
  assert.ok(args.includes('--bt-enable-lpd=true'));
  assert.ok(args.includes('--enable-peer-exchange=true'));
  assert.ok(args.includes('--file-allocation=none'));
  assert.ok(args.includes('--bt-max-peers=90'));
  assert.ok(args.includes('--bt-tracker=udp://tracker.opentrackr.org:1337/announce,https://tracker.example/announce'));
  assert.ok(args.includes('--dir=/tmp/test-aria2'));
  assert.equal(args[args.length - 1], 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567');
});

test('hasAria2 returns a boolean without throwing', () => {
  assert.equal(typeof hasAria2({ force: true }), 'boolean');
});
