'use strict';

// Read-only WebDAV tests (Task 6.1): OPTIONS, PROPFIND depth 1, ranged GET,
// owner scoping, Basic token auth, and rejection of write methods.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const SECRET = 'w'.repeat(40);
const BODY = Buffer.from('abcdefghijklmnopqrstuvwxyz0123456789');

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mewpocket-vault-dav-'));
  process.env.DATA_DIR = dir;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.VAULT_URL_SECRET = SECRET;
  for (const mod of ['../src/config', '../src/db', '../src/dbAdapter', '../bootstrap']) {
    delete require.cache[require.resolve(mod)];
  }
  require('../bootstrap');
  return { dir, db: require('../src/db'), queue: require('../src/vault/queue'), apiTokens: require('../src/apiTokens') };
}

test('WebDAV is read-only, owner-scoped, and requires a token', async () => {
  const { db, queue, apiTokens } = freshEnv();
  const aliceId = db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const bobId = db.createUser('bob', 'bob@example.com', 'x', 'owner-b');
  const aliceToken = (await apiTokens.createToken(aliceId, 'dav')).token;
  const bobToken = (await apiTokens.createToken(bobId, 'dav')).token;

  async function seed(owner, fileName) {
    await queue.enqueueTransfer({ owner, url: `https://example.com/${fileName}` });
    const t = await queue.claimTransfer('w', 60000);
    db.getDb().prepare('UPDATE vault_transfers SET bytes_fetched = ? WHERE id = ?').run(BODY.length, t.id);
    return queue.finalizeTransfer({
      transferId: t.id, worker: 'w', fileName, ownerHash: owner,
      originalName: 'report.pdf', mime: 'application/pdf', size: BODY.length,
      objectKey: `vault/${owner}/item/${fileName}`, accountId: 'acct',
    });
  }
  await seed('owner-a', 'alicefile.pdf');
  await seed('owner-b', 'bobfile.pdf');

  const upstream = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]); const end = Math.min(Number(m[2]), BODY.length - 1);
      res.writeHead(206, { 'content-type': 'application/pdf', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${BODY.length}` });
      res.end(BODY.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': BODY.length });
    res.end(BODY);
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const storage = {
    vaultSignedUrl() { return 'https://never'; },
    vaultSignedRequest(row, opts) { return { url: `http://127.0.0.1:${upstreamPort}/obj`, headers: {} }; },
  };
  const app = express();
  const { registerVaultDelivery } = require('../src/vault/delivery');
  registerVaultDelivery(app, { secret: SECRET, storage, env: { VAULT_URL_SECRET: SECRET } });
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = token => `Basic ${Buffer.from(`alice:${token}`).toString('base64')}`;

  try {
    const anon = await fetch(`${base}/vault/dav/`, { method: 'OPTIONS' });
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get('www-authenticate'), /Basic/);

    const options = await fetch(`${base}/vault/dav/`, { method: 'OPTIONS', headers: { authorization: auth(aliceToken) } });
    assert.equal(options.status, 200);
    assert.equal(options.headers.get('dav'), '1');
    assert.match(options.headers.get('allow'), /PROPFIND/);
    assert.ok(!/PUT|DELETE/.test(options.headers.get('allow')));

    const propfind = await fetch(`${base}/vault/dav/`, {
      method: 'PROPFIND', headers: { authorization: auth(aliceToken), depth: '1' },
    });
    assert.equal(propfind.status, 207);
    const xml = await propfind.text();
    assert.match(xml, /<D:multistatus/);
    assert.match(xml, /\/vault\/dav\/alicefile\.pdf/);
    assert.ok(!xml.includes('bobfile.pdf'), 'other owner\'s file must not be listed');

    const badAuth = await fetch(`${base}/vault/dav/`, { method: 'PROPFIND', headers: { authorization: auth('wrong-token') } });
    assert.equal(badAuth.status, 401);

    const own = await fetch(`${base}/vault/dav/alicefile.pdf`, { headers: { authorization: auth(aliceToken), range: 'bytes=2-5' } });
    assert.equal(own.status, 206);
    assert.equal(own.headers.get('content-range'), `bytes 2-5/${BODY.length}`);
    assert.match(own.headers.get('content-disposition'), /^attachment;/);
    assert.equal(await own.text(), BODY.subarray(2, 6).toString());

    const head = await fetch(`${base}/vault/dav/alicefile.pdf`, { method: 'HEAD', headers: { authorization: auth(aliceToken) } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(BODY.length));

    const notMine = await fetch(`${base}/vault/dav/bobfile.pdf`, { headers: { authorization: auth(aliceToken) } });
    assert.equal(notMine.status, 404);
    const validBob = await fetch(`${base}/vault/dav/bobfile.pdf`, { headers: { authorization: auth(bobToken) } });
    assert.equal(validBob.status, 200);

    const put = await fetch(`${base}/vault/dav/new.txt`, { method: 'PUT', headers: { authorization: auth(aliceToken) }, body: 'x' });
    assert.equal(put.status, 405);
    const del = await fetch(`${base}/vault/dav/alicefile.pdf`, { method: 'DELETE', headers: { authorization: auth(aliceToken) } });
    assert.equal(del.status, 405);
  } finally {
    server.closeAllConnections?.(); server.close();
    upstream.closeAllConnections?.(); upstream.close();
    db.closeDb();
  }
});
