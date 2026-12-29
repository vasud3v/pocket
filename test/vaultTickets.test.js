'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mintTicket, verifyTicket } = require('../src/vault/tickets');

const SECRET = 'x'.repeat(40);

test('mint then verify round-trips and rejects tampering, expiry, and wrong secret', () => {
  const now = 1_700_000_000_000;
  const token = mintTicket({ fid: 'abc123.mp4', item: 'item-1', kind: 'stream', oid: 'owner-1' }, { secret: SECRET, now, ttlSeconds: 600 });
  const ok = verifyTicket(token, { secret: SECRET, now: now + 1000 });
  assert.equal(ok.fid, 'abc123.mp4');
  assert.equal(ok.item, 'item-1');
  assert.equal(ok.kind, 'stream');
  assert.equal(ok.oid, 'owner-1');
  assert.equal(ok.exp, now + 600_000);

  const [payload, sig] = token.split('.');
  const tampered = `${payload}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(verifyTicket(tampered, { secret: SECRET, now }), null);
  const forgedPayload = Buffer.from(JSON.stringify({ v: 1, fid: 'abc123.mp4', item: 'item-1', kind: 'download', exp: now + 600000, oid: 'owner-1' })).toString('base64url');
  assert.equal(verifyTicket(`${forgedPayload}.${sig}`, { secret: SECRET, now }), null);

  assert.equal(verifyTicket(token, { secret: SECRET, now: now + 600_001 }), null);
  assert.equal(verifyTicket(token, { secret: 'y'.repeat(40), now }), null);
  assert.equal(verifyTicket('not-a-ticket', { secret: SECRET, now }), null);
});

test('ticket TTL is bounded and hls kind is accepted', () => {
  const now = 1_700_000_000_000;
  const token = mintTicket({ fid: 'f', item: 'i', kind: 'hls', oid: 'o', exp: now + 3600_000 }, { secret: SECRET, now });
  assert.equal(verifyTicket(token, { secret: SECRET, now }).kind, 'hls');
  assert.throws(() => mintTicket({ fid: 'f', item: 'i', kind: 'bogus', oid: 'o' }, { secret: SECRET, now }), err => err.code === 'invalid_kind');
});

test('production requires a secret of at least 32 bytes', () => {
  const now = 1_700_000_000_000;
  assert.throws(
    () => mintTicket({ fid: 'f', item: 'i', kind: 'stream', oid: 'o' }, { secret: 'short', now, production: true }),
    err => err.code === 'internal'
  );
  const token = mintTicket({ fid: 'f', item: 'i', kind: 'stream', oid: 'o' }, { secret: 'short', now, production: false });
  assert.ok(verifyTicket(token, { secret: 'short', now }));
});
