'use strict';

// The vault API is absent unless VAULT_ENABLED=1 at startup. These cases start
// their own server against a throwaway data directory; the 401 path must not
// need a real database row because it never resolves an identity.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROJECT = path.join(__dirname, '..');
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-vault-routes-'));

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function startServer(name, extraEnv) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: path.join(DATA_ROOT, name),
    DISCORD_TRANSPORT: 'mock',
    NODE_UPLOAD_SECRET: 'test-secret',
    ADMIN_TOKEN: 'test-admin-token',
  };
  delete env.VAULT_ENABLED;
  Object.assign(env, extraEnv || {});
  const proc = spawn(process.execPath, ['server.js'], { cwd: PROJECT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr.on('data', chunk => process.stderr.write(chunk));
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`${base}/`);
      if (res.ok) return { base, proc };
    } catch { /* not up yet */ }
    await wait(100);
  }
  throw new Error(`server ${name} did not start`);
}

async function stopServer(server) {
  if (!server) return;
  server.proc.kill();
  for (let i = 0; i < 50; i++) {
    if (server.proc.exitCode !== null || server.proc.signalCode) break;
    await wait(100);
  }
}

async function registerSession(base) {
  const res = await fetch(`${base}/user/doregister.php`, {
    method: 'POST',
    body: new URLSearchParams([
      ['username', 'vaulttester'],
      ['email', 'vault@example.com'],
      ['password', 'supersecret1'],
    ]),
    redirect: 'manual',
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.getSetCookie().find(value => value.startsWith('catsess='));
  assert.ok(cookie, 'registration should set a session cookie');
  return cookie.split(';')[0];
}

let unflagged;
let flagged;

test.before(async () => {
  [unflagged, flagged] = await Promise.all([
    startServer('off', {}),
    startServer('on', { VAULT_ENABLED: '1' }),
  ]);
});

test.after(async () => {
  await Promise.all([stopServer(unflagged), stopServer(flagged)]);
  try { fs.rmSync(DATA_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
});

test('the vault API is a 404 while VAULT_ENABLED is unset', async () => {
  const res = await fetch(`${unflagged.base}/api/vault/transfers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/file.bin' }),
  });
  assert.equal(res.status, 404);
});

test('the flag-gated vault API rejects an anonymous request with 401', async () => {
  const res = await fetch(`${flagged.base}/api/vault/transfers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/file.bin' }),
  });
  assert.equal(res.status, 401);
  const payload = await res.json();
  assert.equal(payload.error.code, 'unauthorized');
});

test('a signed-in request with a malformed URL gets 400 invalid_url', async () => {
  const cookie = await registerSession(flagged.base);
  const res = await fetch(`${flagged.base}/api/vault/transfers`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'not a url' }),
  });
  assert.equal(res.status, 400);
  const payload = await res.json();
  assert.equal(payload.error.code, 'invalid_url');

  for (const badMagnet of ['magnet:?dn=no-hash', 'magnet:?xt=urn:btih:zzzz']) {
    const bad = await fetch(`${flagged.base}/api/vault/transfers`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: badMagnet }),
    });
    assert.equal(bad.status, 400, badMagnet);
    assert.equal((await bad.json()).error.code, 'invalid_url');
  }
});

test('a signed-in request can queue a magnet link and see only the masked hash', async () => {
  const base = flagged.base;
  const res = await fetch(`${base}/user/dologin.php`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([['username', 'vaulttester'], ['password', 'supersecret1']]),
    redirect: 'manual',
  });
  const cookie = (res.headers.getSetCookie() || []).find(v => v.startsWith('catsess='));
  assert.ok(cookie, 'login should set a session cookie');
  const session = cookie.split(';')[0];
  const magnet = 'magnet:?xt=urn:btih:' + 'a'.repeat(40) + '&dn=Route+Test&tr=udp%3A%2F%2Ftracker.example%3A80';
  const created = await fetch(`${base}/api/vault/transfers`, {
    method: 'POST',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ url: magnet }),
  });
  assert.equal(created.status, 202, await created.clone().text());
  const payload = await created.json();
  assert.equal(payload.transfer.state, 'queued');
  assert.equal(payload.item.title, 'Route Test');
  assert.equal(payload.transfer.source_url, 'magnet:?xt=urn:btih:aaaaaaaaaa…');
  assert.ok(!String(payload.transfer.source_url).includes('tracker.example'));

  const dup = await fetch(`${base}/api/vault/transfers`, {
    method: 'POST',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ url: magnet }),
  });
  assert.equal(dup.status, 200);
  const dupPayload = await dup.json();
  assert.equal(dupPayload.duplicate, true);
  assert.equal(dupPayload.transfer.id, payload.transfer.id);
});
