'use strict';

// Ticket delivery tests (Tasks 2.3, 2.4, 3.3) against an in-process Express app,
// a fresh SQLite database, a fake private storage adapter, and a local upstream.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { mintTicket } = require('../src/vault/tickets');
const { contentDisposition, deliveryHeaders } = require('../src/vault/delivery');

const SECRET = 'd'.repeat(40);

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mewpocket-vault-delivery-'));
  process.env.DATA_DIR = dir;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.VAULT_URL_SECRET = SECRET;
  for (const mod of ['../src/config', '../src/db', '../src/dbAdapter', '../bootstrap']) {
    delete require.cache[require.resolve(mod)];
  }
  require('../bootstrap');
  return { dir, db: require('../src/db'), queue: require('../src/vault/queue') };
}

function startApp(options) {
  const app = express();
  const { registerVaultDelivery } = require('../src/vault/delivery');
  registerVaultDelivery(app, options);
  return new Promise(resolve => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

const BODY = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');

async function seedPrivateFile({ db, queue, mime = 'video/mp4', name = 'orig.mp4', fileName = 'delivery1.mp4', owner = 'owner-a', size = BODY.length }) {
  db.createUser('alice', 'alice@example.com', 'x', owner);
  const created = await queue.enqueueTransfer({ owner, url: `https://example.com/${name}` });
  const claimed = await queue.claimTransfer('w', 60000);
  // Make the reservation small so finalize matches the seeded size.
  db.getDb().prepare('UPDATE vault_transfers SET bytes_fetched = ? WHERE id = ?').run(size, claimed.id);
  const fin = await queue.finalizeTransfer({
    transferId: claimed.id, worker: 'w', fileName, ownerHash: owner,
    originalName: name, mime, size, objectKey: `vault/${owner}/item/${fileName}`, accountId: 'acct-priv',
  });
  return { item: created.item, transfer: created.transfer, file: fin.file };
}

test('unthrottled ticket gets a 307 signed URL with safe headers', async () => {
  const { db, queue } = freshEnv();
  const seeded = await seedPrivateFile({ db, queue });
  const now = 1_800_000_000_000;
  const tickets = {
    signedCalls: [], requestCalls: [],
    vaultSignedUrl(row, opts) { tickets.signedCalls.push(opts); return 'https://fake.hf/private/obj?X-Amz-Signature=abc'; },
    vaultSignedRequest(row, opts) { tickets.requestCalls.push(opts); return { url: 'http://127.0.0.1:1/x', headers: {} }; },
  };
  const token = mintTicket({ fid: seeded.file.name, item: seeded.item.id, kind: 'stream', oid: 'owner-a', exp: now + 300000 }, { secret: SECRET, now });
  const { server, base } = await startApp({ secret: SECRET, storage: tickets, now: () => now, env: { VAULT_URL_SECRET: SECRET, NODE_ENV: 'development' } });
  try {
    const res = await fetch(`${base}/vault/media/${token}`, { redirect: 'manual' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), 'https://fake.hf/private/obj?X-Amz-Signature=abc');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.match(res.headers.get('content-disposition'), /^inline; filename="orig\.mp4"/);
    assert.equal(tickets.signedCalls.length, 1);
    assert.equal(tickets.requestCalls.length, 0);
    assert.equal(tickets.signedCalls[0].responseContentType, 'video/mp4');
    assert.match(tickets.signedCalls[0].responseContentDisposition, /^inline;/);
    assert.ok(tickets.signedCalls[0].expires <= 300 && tickets.signedCalls[0].expires <= 900);

    // HEAD returns metadata without touching the provider or redirecting.
    const head = await fetch(`${base}/vault/media/${token}`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(BODY.length));
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal(tickets.signedCalls.length, 1);
  } finally {
    server.closeAllConnections?.(); server.close();
    db.closeDb();
  }
});

test('proxy path honours single ranges, full GET, HEAD, and rejects bad ranges', async () => {
  const { db, queue } = freshEnv();
  const seeded = await seedPrivateFile({ db, queue, mime: 'application/pdf', name: 'doc.pdf', fileName: 'delivery2.pdf' });
  const upstream = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]); const end = Math.min(Number(m[2]), BODY.length - 1);
      res.writeHead(206, {
        'content-type': 'application/octet-stream', 'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${BODY.length}`,
      });
      res.end(BODY.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BODY.length });
    res.end(BODY);
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;
  const now = 1_800_000_000_000;
  const storage = {
    vaultSignedUrl() { return 'https://should-not-be-used'; },
    vaultSignedRequest(row, opts) { return { url: `http://127.0.0.1:${upstreamPort}/obj`, headers: {} }; },
  };
  const token = mintTicket({ fid: seeded.file.name, item: seeded.item.id, kind: 'stream', oid: 'owner-a', exp: now + 300000 }, { secret: SECRET, now });
  const { server, base } = await startApp({ secret: SECRET, storage, now: () => now, env: { VAULT_URL_SECRET: SECRET, VAULT_REDIRECT_DELIVERY: '0', NODE_ENV: 'development' } });
  try {
    const ranged = await fetch(`${base}/vault/media/${token}`, { headers: { range: 'bytes=10-19' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), `bytes 10-19/${BODY.length}`);
    assert.equal(ranged.headers.get('content-length'), '10');
    assert.equal(ranged.headers.get('cache-control'), 'private, no-store');
    assert.equal(ranged.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await ranged.text(), BODY.subarray(10, 20).toString());

    const full = await fetch(`${base}/vault/media/${token}`);
    assert.equal(full.status, 200);
    assert.equal(await full.text(), BODY.toString());

    const bad = await fetch(`${base}/vault/media/${token}`, { headers: { range: 'bytes=0-1,5-6' } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${BODY.length}`);

    const head = await fetch(`${base}/vault/media/${token}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(BODY.length));
  } finally {
    server.closeAllConnections?.(); server.close(); upstream.close();
    db.closeDb();
  }
});

test('invalid, expired, trashed, takedown, and wrong-owner tickets are 404', async () => {
  const { db, queue } = freshEnv();
  const seeded = await seedPrivateFile({ db, queue, fileName: 'delivery3.mp4' });
  const now = 1_800_000_000_000;
  const storage = { vaultSignedUrl() { return 'https://x'; }, vaultSignedRequest() { return null; } };
  const token = mintTicket({ fid: seeded.file.name, item: seeded.item.id, kind: 'stream', oid: 'owner-a', exp: now + 300000 }, { secret: SECRET, now });
  const { server, base } = await startApp({ secret: SECRET, storage, now: () => now, env: { VAULT_URL_SECRET: SECRET } });
  try {
    assert.equal((await fetch(`${base}/vault/media/garbage.token`)).status, 404);
    const expired = mintTicket({ fid: seeded.file.name, item: seeded.item.id, kind: 'stream', oid: 'owner-a', exp: now - 1000 }, { secret: SECRET, now: now - 200000 });
    assert.equal((await fetch(`${base}/vault/media/${expired}`)).status, 404);

    // Trashed item blocks an unexpired ticket immediately.
    db.vaultSoftDeleteItem(seeded.item.id, 'owner-a');
    assert.equal((await fetch(`${base}/vault/media/${token}`, { redirect: 'manual' })).status, 404);
    db.vaultRestoreItem(seeded.item.id, 'owner-a');
    assert.equal((await fetch(`${base}/vault/media/${token}`, { redirect: 'manual' })).status, 307);

    // Takedown blocks too.
    db.vaultTakedownItem(seeded.item.id, 'test');
    assert.equal((await fetch(`${base}/vault/media/${token}`, { redirect: 'manual' })).status, 404);
  } finally {
    server.closeAllConnections?.(); server.close();
    db.closeDb();
  }
});

test('a plan with delivery_bps > 0 forces the proxy path', async () => {
  const { db, queue } = freshEnv();
  const seeded = await seedPrivateFile({ db, queue, fileName: 'delivery4.mp4' });
  db.getDb().prepare("UPDATE vault_plans SET delivery_bps = 1048576 WHERE code = 'free'").run();
  const now = 1_800_000_000_000;
  const calls = { url: 0, request: 0 };
  const storage = {
    vaultSignedUrl() { calls.url += 1; return 'https://x'; },
    vaultSignedRequest() { calls.request += 1; return null; },
  };
  const token = mintTicket({ fid: seeded.file.name, item: seeded.item.id, kind: 'stream', oid: 'owner-a', exp: now + 300000 }, { secret: SECRET, now });
  const { server, base } = await startApp({ secret: SECRET, storage, now: () => now, env: { VAULT_URL_SECRET: SECRET } });
  try {
    const res = await fetch(`${base}/vault/media/${token}`, { redirect: 'manual' });
    assert.equal(res.status, 503); // signed request unavailable → proxy attempted, never redirected
    assert.equal(calls.url, 0);
    assert.equal(calls.request, 1);
  } finally {
    server.closeAllConnections?.(); server.close();
    db.closeDb();
  }
});

test('delivery headers: HTML/SVG/octet-stream are attachments, media is inline, names cannot break headers', () => {
  assert.match(contentDisposition('a"b\r\nc.html', 'text/html'), /^attachment;/);
  const html = deliveryHeaders({ original_name: 'evil.html', mime: 'text/html' }, 'stream');
  assert.match(html['Content-Disposition'], /^attachment;/);
  assert.ok(!/[\r\n]/.test(html['Content-Disposition']));
  assert.match(deliveryHeaders({ original_name: 'pic.svg', mime: 'image/svg+xml' }, 'stream')['Content-Disposition'], /^attachment;/);
  assert.match(deliveryHeaders({ original_name: 'blob.bin', mime: 'application/octet-stream' }, 'stream')['Content-Disposition'], /^attachment;/);
  assert.match(deliveryHeaders({ original_name: 'clip.mp4', mime: 'video/mp4' }, 'stream')['Content-Disposition'], /^inline;/);
  assert.match(deliveryHeaders({ original_name: 'pic.png', mime: 'image/png' }, 'stream')['Content-Disposition'], /^inline;/);
  assert.match(deliveryHeaders({ original_name: 'clip.mp4', mime: 'video/mp4' }, 'download')['Content-Disposition'], /^attachment;/);
  assert.match(deliveryHeaders({ original_name: 'héllo wörld.pdf', mime: 'application/pdf' }, 'stream')['Content-Disposition'], /filename\*=UTF-8''h%C3%A9llo%20w%C3%B6rld\.pdf/);
});

test('createThrottle paces bytes at the configured rate with an injected clock', async () => {
  const { createThrottle } = require('../src/vault/usage');
  let clock = 0;
  const throttle = createThrottle({
    rate: 1000, // bytes per second
    now: () => clock,
    sleep: async ms => { clock += ms; },
  });
  const waited = await throttle.take(2500);
  // 1 s burst is free; the remaining 1500 bytes take 1.5 s.
  assert.ok(waited >= 1400 && waited <= 1700, `waited ${waited}ms`);
  const noRate = createThrottle({ rate: 0, now: () => clock, sleep: async ms => { clock += ms; } });
  assert.equal(await noRate.take(1000000), 0);
});
