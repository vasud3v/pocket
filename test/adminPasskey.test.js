'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const adminPasskey = require('../src/adminPasskey');

test('adminPasskey: resolveRp derives RP ID and origin safely', () => {
  const prev = process.env.ADMIN_RP_ID;
  delete process.env.ADMIN_RP_ID;
  try {
    const req = {
      secure: false,
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
      get(k) { return this.headers[String(k).toLowerCase()]; },
    };
    const rp = adminPasskey.resolveRp(req);
    assert.equal(rp.rpID, 'localhost');
    assert.equal(rp.expectedOrigin, 'http://localhost:3000');

    process.env.ADMIN_RP_ID = 'mew-pocket.de5.net';
    const prodReq = {
      secure: true,
      headers: { origin: 'https://mew-pocket.de5.net', host: 'mew-pocket.de5.net' },
      get(k) { return this.headers[String(k).toLowerCase()]; },
    };
    const prodRp = adminPasskey.resolveRp(prodReq);
    assert.equal(prodRp.rpID, 'mew-pocket.de5.net');
    assert.equal(prodRp.expectedOrigin, 'https://mew-pocket.de5.net');
  } finally {
    if (prev === undefined) delete process.env.ADMIN_RP_ID;
    else process.env.ADMIN_RP_ID = prev;
  }
});

test('adminPasskey: challenge is single-use and purpose-scoped', () => {
  const { saveChallenge, consumeChallenge, clearChallengesForTest } = adminPasskey._internals;
  clearChallengesForTest();
  const cookies = {};
  const res = {
    append(name, value) {
      if (name === 'Set-Cookie') {
        const m = String(value).match(/^([^=]+)=([^;]*)/);
        if (m) cookies[m[1]] = decodeURIComponent(m[2]);
      }
    },
  };
  saveChallenge({ headers: {} }, res, {
    challenge: 'chal-123',
    rpID: 'localhost',
    expectedOrigin: 'http://localhost:3000',
    purpose: 'login',
  });
  const req = { headers: { cookie: `${adminPasskey.CHALLENGE_COOKIE}=${encodeURIComponent(cookies[adminPasskey.CHALLENGE_COOKIE])}` } };

  // Wrong purpose consumes & rejects
  assert.equal(consumeChallenge(req, res, 'register'), null);
  // Replay after consume must fail
  assert.equal(consumeChallenge(req, res, 'login'), null);

  // Matching purpose succeeds once
  saveChallenge({ headers: {} }, res, {
    challenge: 'chal-456',
    rpID: 'localhost',
    expectedOrigin: 'http://localhost:3000',
    purpose: 'login',
  });
  const req2 = { headers: { cookie: `${adminPasskey.CHALLENGE_COOKIE}=${encodeURIComponent(cookies[adminPasskey.CHALLENGE_COOKIE])}` } };
  const hit = consumeChallenge(req2, res, 'login');
  assert.ok(hit);
  assert.equal(hit.challenge, 'chal-456');
  assert.equal(consumeChallenge(req2, res, 'login'), null);
});

test('adminPasskey: cleanLabel and sanitizePasskeyRow strip internal fields', () => {
  assert.equal(adminPasskey.cleanLabel('  My\nLaptop  '), 'My Laptop');
  assert.equal(adminPasskey.cleanLabel(''), 'My Device');
  const out = adminPasskey.sanitizePasskeyRow({
    id: 'cred1',
    label: 'Work Laptop',
    public_key: 'SECRET_SHOULD_NOT_LEAK',
    counter: 3,
    device_type: 'singleDevice',
    backed_up: 0,
    transports: ['internal'],
    created_by: 'admin',
    created_at: 1000,
    last_used_at: 2000,
  });
  assert.equal(out.id, 'cred1');
  assert.equal(out.public_key, undefined);
  assert.equal(out.backedUp, false);
  assert.deepEqual(out.transports, ['internal']);
});

test('db: admin_passkeys CRUD in SQLite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mwp-pk-'));
  const prev = process.env.DB_PATH;
  process.env.DB_PATH = path.join(tmpDir, 'test.db');
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/db')];
  const db = require('../src/db');
  try {
    db.saveAdminPasskey({
      id: 'cred-abc',
      label: 'Surface Laptop',
      public_key: 'PUBKEY_B64U',
      counter: 0,
      device_type: 'singleDevice',
      backed_up: false,
      transports: ['internal'],
      created_by: 'token',
      created_at: 12345,
    });
    assert.equal(db.listAdminPasskeys().length, 1);
    assert.equal(db.getAdminPasskey('cred-abc').label, 'Surface Laptop');
    db.updateAdminPasskeyCounter('cred-abc', 5, 99999);
    const updated = db.getAdminPasskey('cred-abc');
    assert.equal(updated.counter, 5);
    assert.equal(updated.last_used_at, 99999);
    assert.equal(db.deleteAdminPasskey('cred-abc'), 1);
    assert.equal(db.listAdminPasskeys().length, 0);
  } finally {
    if (prev === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
