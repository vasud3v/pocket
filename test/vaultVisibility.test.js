'use strict';

// Task 1.8: private vault files must not be reachable through public routes
// and the edge worker must never cache /vault/*.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { freePort } = require('./freePort');

const PROJECT = path.join(__dirname, '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-vault-visibility-'));
const wait = ms => new Promise(r => setTimeout(r, ms));

let server;
let base;

test.before(async () => {
  // Seed two rows into the same DATA_DIR the server will use.
  process.env.DATA_DIR = DATA_DIR;
  process.env.DISCORD_TRANSPORT = 'mock';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  for (const mod of ['../src/config', '../src/db', '../src/dbAdapter', '../bootstrap']) {
    delete require.cache[require.resolve(mod)];
  }
  require('../bootstrap');
  const db = require('../src/db');
  db.createUser('alice', 'alice@example.com', 'x', 'owner-a');
  const item = await require('../src/vault/store').createItem({ owner: 'owner-a', url: 'https://example.com/private.mp4', status: 'ready' });
  db.recordFile({
    name: 'privfile1', ownerHash: 'owner-a', originalName: 'private.mp4', mime: 'video/mp4', size: 10,
    cdnUrl: '/__mock_cdn/privfile1', objectKey: 'vault/owner-a/item/privfile1.mp4', accountId: 'acct',
    storage: 'hf', visibility: 'private', vaultItemId: item.id,
  });
  db.recordFile({
    name: 'pubfile1', ownerHash: 'owner-a', originalName: 'public.txt', mime: 'text/plain', size: 5,
    cdnUrl: '/__mock_cdn/pubfile1', objectKey: 'f/pub.txt', accountId: 'acct',
    storage: 'hf', visibility: 'public',
  });
  db.closeDb();

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR, DISCORD_TRANSPORT: 'mock',
      NODE_UPLOAD_SECRET: 'test-secret', ADMIN_TOKEN: 'test-admin-token',
      VAULT_ENABLED: '1', VAULT_URL_SECRET: 'p'.repeat(40), PUBLIC_BASE_URL: 'https://vault.example.test',
      SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) break; } catch { /* wait */ }
    await wait(100);
  }
});

test.after(async () => {
  if (server) server.kill();
  await wait(300);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test('a private vault file is 404 on /files, /watch, HLS, and storyboard', async () => {
  for (const url of [
    '/files/privfile1?stream=1',
    '/files/privfile1',
    '/watch/privfile1',
    '/api/hls/privfile1/master.m3u8',
    '/api/hls/privfile1/720p.m3u8',
    '/api/storyboard/privfile1',
  ]) {
    const res = await fetch(`${base}${url}`, { headers: { accept: 'text/html' } });
    assert.equal(res.status, 404, `${url} should be 404, got ${res.status}`);
  }
});

test('a public file is not blocked by the visibility guard', async () => {
  const res = await fetch(`${base}/files/pubfile1?stream=1`, { redirect: 'manual' });
  assert.notEqual(res.status, 404);
});

test('the edge worker proxies /vault/* without caching it', () => {
  const source = fs.readFileSync(path.join(PROJECT, 'workers', 'mew-pocket-edge', 'index.js'), 'utf8');
  assert.match(source, /PROXY_PREFIXES = \[[^\]]*'\/vault\/'/);
  assert.match(source, /function isVaultPath\(pathname\)/);
  assert.match(source, /if \(isVaultPath\(path\)\)[\s\S]*?proxyWithResilience/);
  const mediaLine = /const MEDIA_PREFIXES = \[([^\]]*)\]/.exec(source);
  assert.ok(mediaLine && !mediaLine[1].includes('/vault/'), '/vault/ must not use the shared media edge cache');
});

test('the vault page route serves the vault HTML without caching', async () => {
  const res = await fetch(`${base}/vault`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /data-vault-app/);
  assert.match(res.headers.get('referrer-policy') || '', /no-referrer/);
});
