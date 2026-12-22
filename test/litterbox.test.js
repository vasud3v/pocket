'use strict';

// Temporary (Litterbox) upload hardening: invalid expiry values are rejected
// instead of becoming permanent, URL fetches refuse private hosts, and a
// timed upload actually stores the requested expiry.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-litter-'));
const PROJECT = path.join(__dirname, '..');

let server;
const wait = ms => new Promise(r => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${BASE}/api/config`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await wait(100);
  }
  throw new Error('server did not start');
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  await waitForServer();
});

test.after(async () => {
  if (server) {
    server.kill();
    for (let i = 0; i < 50; i++) {
      if (server.exitCode !== null || server.signalCode) break;
      await wait(100);
    }
  }
  try {
    fs.rmSync(DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch { /* WAL may linger on Windows */ }
});

test('chunked init rejects an invalid expiry instead of going permanent', async () => {
  const res = await fetch(`${BASE}/api/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalName: 'x.mp4', mime: 'video/mp4', size: 1000, time: 'bogus' }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /expiry is not valid/);
});

test('batch init rejects an invalid expiry', async () => {
  const res = await fetch(`${BASE}/api/uploads/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ originalName: 'x.mp4', mime: 'video/mp4', size: 1000, time: 'forever' }] }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /expiry is not valid/);
});

test('litterbox URL upload refuses private hosts (SSRF)', async () => {
  const form = new FormData();
  form.append('reqtype', 'urlupload');
  form.append('time', '1h');
  form.append('url', `http://127.0.0.1:${PORT}/api/config`);
  const res = await fetch(`${BASE}/litterbox/api.php`, { method: 'POST', body: form });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /cannot fetch from/);
});

test('litterbox upload stores the requested expiry and no owner', async () => {
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('time', '1h');
  form.append('fileToUpload', new Blob([Buffer.alloc(2048, 4)], { type: 'video/mp4' }), 'clip.mp4');
  const before = Date.now();
  const up = await fetch(`${BASE}/litterbox/api.php`, { method: 'POST', body: form });
  assert.equal(up.status, 200);
  const name = new URL((await up.text()).trim()).pathname.split('/').pop();

  const db = new DatabaseSync(path.join(DATA_DIR, 'catbox.db'));
  try {
    const row = db.prepare('SELECT expires_at, owner_hash FROM files WHERE name = ?').get(name);
    assert.ok(row, 'file row exists');
    assert.equal(row.owner_hash, null);
    assert.ok(row.expires_at >= before + 55 * 60 * 1000, `expires_at=${row.expires_at}`);
    assert.ok(row.expires_at <= Date.now() + 65 * 60 * 1000, `expires_at=${row.expires_at}`);
  } finally {
    db.close();
  }
});

test('litterbox upload rejects an invalid expiry', async () => {
  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('time', 'bogus');
  form.append('fileToUpload', new Blob([Buffer.alloc(128, 1)], { type: 'video/mp4' }), 'clip.mp4');
  const res = await fetch(`${BASE}/litterbox/api.php`, { method: 'POST', body: form });
  assert.equal(res.status, 400);
});
