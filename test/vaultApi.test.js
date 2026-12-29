'use strict';

// End-to-end vault API tests against a spawned hub process (Tasks 1.6, 2.2,
// 3.2, 3.5, 4.1, 4.2, 4.4). The worker is off; transfers stay queued.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { freePort } = require('./freePort');

const PROJECT = path.join(__dirname, '..');
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-vault-api-'));
const SECRET = 'v'.repeat(40);
let server;
let base;
let cookie;
let otherCookie;
let dataDir;

const wait = ms => new Promise(r => setTimeout(r, ms));

async function register(baseUrl, username, email) {
  const res = await fetch(`${baseUrl}/user/doregister.php`, {
    method: 'POST',
    body: new URLSearchParams([['username', username], ['email', email], ['password', 'supersecret1']]),
    redirect: 'manual',
  });
  assert.equal(res.status, 201, `register ${username}`);
  const c = res.headers.getSetCookie().find(v => v.startsWith('catsess='));
  assert.ok(c);
  return c.split(';')[0];
}

async function api(pathname, { method = 'GET', body, cookieValue = cookie, headers = {} } = {}) {
  const h = { ...headers };
  if (cookieValue) h.cookie = cookieValue;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { res, data };
}

test.before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  dataDir = path.join(DATA_ROOT, 'on');
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, DISCORD_TRANSPORT: 'mock',
      NODE_UPLOAD_SECRET: 'test-secret', ADMIN_TOKEN: 'test-admin-token',
      VAULT_ENABLED: '1', VAULT_URL_SECRET: SECRET, PUBLIC_BASE_URL: 'https://vault.example.test',
      SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) break; } catch { /* wait */ }
    await wait(100);
  }
  cookie = await register(base, 'vaulttester', 'vault@example.com');
  otherCookie = await register(base, 'otheruser', 'other@example.com');
});

test.after(async () => {
  if (server) server.kill();
  await wait(300);
  try { fs.rmSync(DATA_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test('plans and usage endpoints return the seeded catalog and a free snapshot', async () => {
  const plans = await api('/api/vault/plans');
  assert.equal(plans.res.status, 200);
  assert.deepEqual(plans.data.plans.map(p => p.code).sort(), ['free', 'plus', 'unlimited']);
  const usage = await api('/api/vault/usage');
  assert.equal(usage.res.status, 200);
  assert.equal(usage.data.plan.code, 'free');
  assert.equal(usage.data.fetchedBytes, 0);
  assert.ok(usage.data.limits.monthlyFetchBytes > 0);
});

test('admin membership is admin-only and changes the plan', async () => {
  const denied = await api('/api/vault/admin/membership', {
    method: 'POST', cookieValue: otherCookie,
    body: { username: 'vaulttester', plan: 'plus', periodEnd: Date.now() + 86400000 },
  });
  assert.equal(denied.res.status, 403);
  assert.equal(denied.data.error.code, 'forbidden');

  // Promote the user in SQLite, then call the admin endpoint again.
  const db = new DatabaseSync(path.join(dataDir, 'catbox.db'));
  db.exec('PRAGMA busy_timeout = 5000');
  db.prepare("UPDATE users SET role = 'admin' WHERE username = 'vaulttester'").run();
  db.close();

  const badPlan = await api('/api/vault/admin/membership', {
    method: 'POST', body: { username: 'vaulttester', plan: 'nope', periodEnd: Date.now() + 86400000 },
  });
  assert.equal(badPlan.res.status, 400);
  assert.equal(badPlan.data.error.code, 'invalid_plan');

  const ok = await api('/api/vault/admin/membership', {
    method: 'POST', body: { username: 'vaulttester', plan: 'plus', periodEnd: Date.now() + 86400000 },
  });
  assert.equal(ok.res.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.membership.plan_code, 'plus');
  assert.equal(ok.data.usage.plan.code, 'plus');
  const usage = await api('/api/vault/usage');
  assert.equal(usage.data.plan.code, 'plus');
});

test('create, duplicate, idempotency, masking, cancel, and owner scoping', async () => {
  const bad = await api('/api/vault/transfers', { method: 'POST', body: { url: 'https://user:pass@example.com/a.mp4' } });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.data.error.code, 'invalid_url');

  const created = await api('/api/vault/transfers', { method: 'POST', body: { url: 'https://example.com/a.mp4?token=secret' } });
  assert.equal(created.res.status, 202, JSON.stringify(created.data));
  assert.equal(created.data.transfer.state, 'queued');
  assert.equal(created.data.item.title, 'a.mp4');
  assert.ok(!String(created.data.transfer.source_url).includes('token='), 'source query string is masked by default');

  const dup = await api('/api/vault/transfers', { method: 'POST', body: { url: 'https://example.com/a.mp4?token=secret' } });
  assert.equal(dup.res.status, 200);
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.transfer.id, created.data.transfer.id);

  const keyed = await api('/api/vault/transfers', { method: 'POST', headers: { 'Idempotency-Key': 'key-1' }, body: { url: 'https://example.com/b.mp4' } });
  assert.equal(keyed.res.status, 202);
  const keyedAgain = await api('/api/vault/transfers', { method: 'POST', headers: { 'Idempotency-Key': 'key-1' }, body: { url: 'https://example.com/c.mp4' } });
  assert.equal(keyedAgain.res.status, 200);
  assert.equal(keyedAgain.data.transfer.id, keyed.data.transfer.id);

  // Another user cannot see or cancel the transfer.
  const foreign = await api(`/api/vault/transfers/${created.data.transfer.id}`, { cookieValue: otherCookie });
  assert.equal(foreign.res.status, 404);
  const foreignCancel = await api(`/api/vault/transfers/${created.data.transfer.id}`, { method: 'DELETE', cookieValue: otherCookie });
  assert.equal(foreignCancel.res.status, 404);

  const full = await api(`/api/vault/transfers/${created.data.transfer.id}?full=1`);
  assert.equal(full.res.status, 200);
  assert.ok(String(full.data.transfer.source_url).includes('token=secret'));

  const cancel = await api(`/api/vault/transfers/${keyed.data.transfer.id}`, { method: 'DELETE' });
  assert.equal(cancel.res.status, 202);
  assert.ok(['cancelling', 'cancelled'].includes(cancel.data.state));
  const cancelAgain = await api(`/api/vault/transfers/${keyed.data.transfer.id}`, { method: 'DELETE' });
  assert.equal(cancelAgain.res.status, 409);

  const list = await api('/api/vault/transfers');
  assert.equal(list.res.status, 200);
  assert.ok(Array.isArray(list.data.transfers));
  assert.ok(list.data.transfers.every(t => !String(t.source_url || '').includes('token=')));
});

test('items list, search, rename, trash, restore, sync cursor, and ticket 404s', async () => {
  const list = await api('/api/vault/items');
  assert.equal(list.res.status, 200);
  const item = list.data.items.find(i => i.title === 'a.mp4');
  assert.ok(item);
  assert.ok(Array.isArray(item.files));

  const search = await api('/api/vault/items?q=a.mp4');
  assert.ok(search.data.items.some(i => i.id === item.id));
  const none = await api('/api/vault/items?q=zzzz-not-found');
  assert.deepEqual(none.data.items, []);

  const patched = await api(`/api/vault/items/${item.id}`, { method: 'PATCH', body: { title: 'Renamed.mp4' } });
  assert.equal(patched.res.status, 200);
  assert.equal(patched.data.item.title, 'Renamed.mp4');

  const foreign = await api(`/api/vault/items/${item.id}`, { cookieValue: otherCookie });
  assert.equal(foreign.res.status, 404);

  // Sync: keyset pagination returns each row once.
  const since = await api('/api/vault/items?since=0&limit=1');
  assert.equal(since.res.status, 200);
  assert.equal(since.data.items.length, 1);
  assert.ok(since.data.nextCursor);
  const next = await api(`/api/vault/items?since=0&limit=1&cursor=${encodeURIComponent(since.data.nextCursor)}`);
  assert.equal(next.res.status, 200);
  assert.ok(next.data.items.length >= 1);
  assert.notEqual(next.data.items[0].id, since.data.items[0].id);
  const future = await api(`/api/vault/items?since=${Date.now() + 86400000}`);
  assert.equal(future.data.items.length, 0);
  const invalidSince = await api('/api/vault/items?since=not-a-date');
  assert.equal(invalidSince.res.status, 400);
  assert.equal(invalidSince.data.error.code, 'invalid_cursor');

  const del = await api(`/api/vault/items/${item.id}`, { method: 'DELETE' });
  assert.equal(del.res.status, 202);
  const trashed = await api('/api/vault/items?trashed=1');
  assert.ok(trashed.data.items.some(i => i.id === item.id));
  const restored = await api(`/api/vault/items/${item.id}/restore`, { method: 'POST', body: {} });
  assert.equal(restored.res.status, 200);

  const ticket = await api('/api/vault/files/doesnotexist.mp4/ticket', { method: 'POST', body: { kind: 'stream' } });
  assert.equal(ticket.res.status, 404);
});

test('API tokens work for the vault; revoked or invalid tokens get 401', async () => {
  const created = await api('/api/tokens', { method: 'POST', body: { label: 'cli' } });
  assert.equal(created.res.status, 201);
  const token = created.data.token;
  const ok = await api('/api/vault/usage', { cookieValue: null, headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.res.status, 200);
  assert.equal(ok.data.plan.code, 'plus');

  const bad = await api('/api/vault/usage', { cookieValue: null, headers: { authorization: 'Bearer not-a-real-token' } });
  assert.equal(bad.res.status, 401);

  const revoked = await api(`/api/tokens/${created.data.id}`, { method: 'DELETE' });
  assert.equal(revoked.res.status, 200);
  const after = await api('/api/vault/usage', { cookieValue: null, headers: { authorization: `Bearer ${token}` } });
  assert.equal(after.res.status, 401);
});
