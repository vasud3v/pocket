'use strict';

// Personal API tokens for ShareX / scripts: creation, listing, authentication
// against the Catbox-compatible upload API, revocation, and CSRF guards.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Own port: 3181 is also used by test/improvements.test.js, and node --test
// runs files in parallel - sharing it made this suite talk to the other
// server (different rate limits) and fail with a spurious 429.
let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-tokens-test-'));
const PROJECT = path.join(__dirname, '..');

let server;
let sessionCookie = '';
let userhash = '';
let createdToken = null;

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${BASE}/`);
      if (res.ok || res.status === 410) return;
    } catch { /* not up yet */ }
    await wait(100);
  }
  throw new Error('server did not start');
}

function formBody(fields) {
  const body = new URLSearchParams();
  for (const [key, value] of fields) body.append(key, value);
  return body;
}

async function uploadWithToken(token, filename, contents) {
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('fileToUpload', new Blob([contents], { type: 'text/plain' }), filename);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${BASE}/user/api.php`, { method: 'POST', headers, body: form });
  return { status: res.status, text: await res.text() };
}

test.before(async () => {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      DISCORD_TRANSPORT: 'mock',
      NODE_UPLOAD_SECRET: 'test-secret',
      ADMIN_TOKEN: 'test-admin-token',
      UPLOAD_MAX_PER_MIN: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  await waitForServer();

  const res = await fetch(`${BASE}/user/doregister.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody([
      ['username', 'tokenuser'],
      ['email', 'tokenuser@example.com'],
      ['password', 'supersecret1'],
    ]),
    redirect: 'manual',
  });
  assert.equal(res.status, 201);
  const cookies = res.headers.getSetCookie();
  userhash = decodeURIComponent(cookies.find(c => c.startsWith('userhash=')).split(';')[0].slice('userhash='.length));
  sessionCookie = cookies.find(c => c.startsWith('catsess=')).split(';')[0];
});

test.after(async () => {
  if (server) {
    server.kill();
    for (let i = 0; i < 50; i++) {
      if (server.exitCode !== null || server.signalCode) break;
      await wait(100);
    }
  }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
});

test('token management requires a signed-in session', async () => {
  const list = await fetch(`${BASE}/api/tokens`);
  assert.equal(list.status, 401);
  const create = await fetch(`${BASE}/api/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'nope' }),
  });
  assert.equal(create.status, 401);
});

test('creates a token shown once and lists only its prefix', async () => {
  const res = await fetch(`${BASE}/api/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify({ label: 'ShareX on desktop' }),
  });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.match(data.token, /^mwp_[A-Za-z0-9_-]{32}$/);
  assert.equal(data.label, 'ShareX on desktop');
  assert.equal(data.prefix, data.token.slice(0, 10));
  assert.match(data.endpoint, /\/user\/api\.php$/);
  createdToken = data;

  const list = await fetch(`${BASE}/api/tokens`, { headers: { cookie: sessionCookie } }).then(r => r.json());
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].label, 'ShareX on desktop');
  assert.equal(list.tokens[0].prefix, data.prefix);
  assert.equal(list.tokens[0].token, undefined, 'plaintext token must never be listed again');
  assert.equal(list.tokens[0].lastUsedAt, null);
});

test('a token uploads to the account without a userhash', async () => {
  const up = await uploadWithToken(createdToken.token, 'sharex-shot.txt', 'from sharex');
  assert.equal(up.status, 200, up.text);
  assert.match(up.text.trim(), /\/files\/[a-z0-9]+\.txt$/i);

  const dashboard = await fetch(`${BASE}/api/dashboard`, { headers: { cookie: sessionCookie } }).then(r => r.json());
  assert.ok(dashboard.files.some(file => file.originalName === 'sharex-shot.txt'));

  // X-API-Key is accepted as an alternative to the Authorization header.
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('fileToUpload', new Blob(['via x-api-key'], { type: 'text/plain' }), 'apikey.txt');
  const keyed = await fetch(`${BASE}/user/api.php`, {
    method: 'POST', headers: { 'X-API-Key': createdToken.token }, body: form,
  });
  assert.equal(keyed.status, 200, await keyed.text());

  const list = await fetch(`${BASE}/api/tokens`, { headers: { cookie: sessionCookie } }).then(r => r.json());
  assert.ok(list.tokens[0].lastUsedAt > 0, 'last used time should be recorded');
});

test('a token can delete files it owns without a userhash', async () => {
  const up = await uploadWithToken(createdToken.token, 'to-delete.txt', 'bye');
  assert.equal(up.status, 200, up.text);
  const name = up.text.trim().split('/').pop();
  const res = await fetch(`${BASE}/user/api.php`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${createdToken.token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody([['reqtype', 'deletefiles'], ['files', name]]),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  assert.match(body, /Removed 1 file/);
});

test('invalid tokens are rejected and do not fall back to anonymous uploads', async () => {
  const bad = await uploadWithToken('mwp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bad.txt', 'nope');
  assert.equal(bad.status, 401);
  assert.match(bad.text, /token is not valid/i);

  const malformed = await uploadWithToken('not-a-token', 'bad.txt', 'nope');
  assert.equal(malformed.status, 401);
});

test('token management refuses cross-site writes', async () => {
  const res = await fetch(`${BASE}/api/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: sessionCookie,
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ label: 'csrf' }),
  });
  assert.equal(res.status, 403);

  const spoofed = await fetch(`${BASE}/api/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: sessionCookie,
      Origin: 'https://evil.example',
      'X-Forwarded-Host': 'mew-pocket.pages.dev',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ label: 'csrf' }),
  });
  assert.equal(spoofed.status, 403);
});

test('token management allows proxied same-origin writes via X-Forwarded-Host', async () => {
  const res = await fetch(`${BASE}/api/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: sessionCookie,
      Origin: 'https://mew-pocket.pages.dev',
      'X-Forwarded-Host': 'mew-pocket.pages.dev',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ label: 'Proxied ShareX' }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  assert.match(body.token, /^mwp_[A-Za-z0-9_-]{32}$/);
  const cleanup = await fetch(`${BASE}/api/tokens/${body.id}`, {
    method: 'DELETE',
    headers: {
      cookie: sessionCookie,
      Origin: 'https://mew-pocket.pages.dev',
      'X-Forwarded-Host': 'mew-pocket.pages.dev',
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(cleanup.status, 200);
});

test('revoking a token stops it immediately', async () => {
  const revoke = await fetch(`${BASE}/api/tokens/${createdToken.id}`, {
    method: 'DELETE',
    headers: { cookie: sessionCookie },
  });
  assert.equal(revoke.status, 200);
  const after = await uploadWithToken(createdToken.token, 'revoked.txt', 'nope');
  assert.equal(after.status, 401);
  const list = await fetch(`${BASE}/api/tokens`, { headers: { cookie: sessionCookie } }).then(r => r.json());
  assert.equal(list.tokens.length, 0);
  const again = await fetch(`${BASE}/api/tokens/${createdToken.id}`, {
    method: 'DELETE', headers: { cookie: sessionCookie },
  });
  assert.equal(again.status, 404);
});

test('userhash still works for existing API clients', async () => {
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('userhash', userhash);
  form.append('fileToUpload', new Blob(['legacy client'], { type: 'text/plain' }), 'legacy.txt');
  const res = await fetch(`${BASE}/user/api.php`, { method: 'POST', body: form });
  assert.equal(res.status, 200, await res.text());
});
