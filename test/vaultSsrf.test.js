'use strict';

// Offline tests for the vault SSRF guard. No real DNS or sockets: every host
// lookup is injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isPrivateAddress, normalizeUrl, resolveSafeTarget } = require('../src/vault/ssrf');

const publicResolver = async () => [
  { address: '93.184.216.34', family: 4 },
  { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
];

function rejects(promise, code) {
  return assert.rejects(promise, err => {
    assert.equal(err.code, code);
    return true;
  });
}

test('allows an https URL whose resolved addresses are public', async () => {
  const target = await resolveSafeTarget('https://example.com/file', { resolve: publicResolver, allowPrivate: false });
  assert.equal(target.host, 'example.com');
  assert.equal(target.port, 443);
  assert.equal(target.address, '93.184.216.34');
  assert.equal(target.family, 4);
  assert.equal(target.url, 'https://example.com/file');
});

test('rejects non-http schemes', () => {
  for (const raw of ['file:///etc/passwd', 'ftp://example.com/a', 'data:text/plain,hi', 'javascript:alert(1)']) {
    assert.throws(() => normalizeUrl(raw), err => err.code === 'blocked_target');
  }
});

test('rejects embedded credentials', () => {
  assert.throws(() => normalizeUrl('https://user:pass@example.com/'), err => err.code === 'blocked_target');
  assert.throws(() => normalizeUrl('https://user@example.com/'), err => err.code === 'blocked_target');
});

test('rejects malformed and empty URLs', () => {
  for (const raw of ['', '   ', 'not a url', null, 'https://example.com/' + 'a'.repeat(5000)]) {
    assert.throws(() => normalizeUrl(raw), err => err.code === 'invalid_url');
  }
});

test('isPrivateAddress classifies IPv4 ranges', () => {
  for (const ip of [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0',
    '224.0.0.1', '239.255.255.255', '255.255.255.255', '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '93.184.216.34', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('isPrivateAddress classifies IPv6 ranges', () => {
  for (const ip of [
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1',
    'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '::ffff:192.168.1.1', '2001:db8::1', '64:ff9b::7f00:1',
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['2606:2800:220:1:248:1893:25c8:1946', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('rejects a mixed answer when one address is private', async () => {
  const resolver = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.7', family: 4 },
  ];
  await rejects(resolveSafeTarget('https://mixed.example/f', { resolve: resolver }), 'blocked_target');
});

test('rejects literal private hosts without DNS', async () => {
  const resolver = async () => { throw new Error('resolver must not run for IP literals'); };
  for (const raw of [
    'http://127.0.0.1/a', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/',
    'http://[fc00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/',
  ]) {
    await rejects(resolveSafeTarget(raw, { resolve: resolver, allowPrivate: false }), 'blocked_target');
  }
});

test('rejects ports outside VAULT_ALLOWED_PORTS (default 80,443)', async () => {
  for (const raw of ['http://example.com:8080/a', 'https://example.com:8443/a', 'http://example.com:22/a']) {
    await rejects(resolveSafeTarget(raw, { resolve: publicResolver, allowPrivate: false }), 'blocked_target');
  }
  assert.equal((await resolveSafeTarget('http://example.com/a', { resolve: publicResolver, allowPrivate: false })).port, 80);
  assert.equal((await resolveSafeTarget('https://example.com/a', { resolve: publicResolver, allowPrivate: false })).port, 443);
  const custom = await resolveSafeTarget('http://example.com:8080/a', {
    resolve: publicResolver, allowPrivate: false, allowedPorts: [80, 443, 8080],
  });
  assert.equal(custom.port, 8080);
});

test('empty DNS answer is rejected', async () => {
  await rejects(resolveSafeTarget('https://empty.example/a', {
    resolve: async () => [], allowPrivate: false,
  }), 'blocked_target');
});

test('DNS lookup failure is source_unavailable, not blocked_target', async () => {
  await rejects(resolveSafeTarget('https://nx.example/a', {
    resolve: async () => { throw new Error('ENOTFOUND'); }, allowPrivate: false,
  }), 'source_unavailable');
});

test('allowPrivate option or VAULT_ALLOW_PRIVATE=1 allows 127.0.0.1', async () => {
  const viaOption = await resolveSafeTarget('http://127.0.0.1:8080/a', {
    allowPrivate: true, allowedPorts: [80, 443, 8080],
  });
  assert.equal(viaOption.address, '127.0.0.1');
  assert.equal(viaOption.family, 4);

  const prev = process.env.VAULT_ALLOW_PRIVATE;
  process.env.VAULT_ALLOW_PRIVATE = '1';
  try {
    const viaEnv = await resolveSafeTarget('http://127.0.0.1/a', { allowedPorts: [80] });
    assert.equal(viaEnv.address, '127.0.0.1');
    // Without the flag the same URL is blocked.
    delete process.env.VAULT_ALLOW_PRIVATE;
    await rejects(resolveSafeTarget('http://127.0.0.1/a', { allowedPorts: [80] }), 'blocked_target');
  } finally {
    if (prev === undefined) delete process.env.VAULT_ALLOW_PRIVATE;
    else process.env.VAULT_ALLOW_PRIVATE = prev;
  }
});

test('VAULT_ALLOWED_PORTS env overrides the default allowlist', async () => {
  const prev = process.env.VAULT_ALLOWED_PORTS;
  process.env.VAULT_ALLOWED_PORTS = '80,443,8080';
  try {
    const target = await resolveSafeTarget('http://example.com:8080/a', { resolve: publicResolver, allowPrivate: false });
    assert.equal(target.port, 8080);
    await rejects(resolveSafeTarget('http://example.com:9090/a', { resolve: publicResolver, allowPrivate: false }), 'blocked_target');
  } finally {
    if (prev === undefined) delete process.env.VAULT_ALLOWED_PORTS;
    else process.env.VAULT_ALLOWED_PORTS = prev;
  }
});
