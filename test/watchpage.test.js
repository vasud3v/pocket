'use strict';

// Direct media links opened in a browser get a Plyr watch page; bots,
// non-HTML clients, media-range fetches, and ?stream=1 keep raw delivery.

const test = require('node:test');
const { freePort } = require('./freePort');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let PORT = 0; // assigned a free ephemeral port in before() (see test/freePort.js)
let BASE = '';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-watch-'));
const PROJECT = path.join(__dirname, '..');

let server;
let fileName = '';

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

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

  const form = new FormData();
  form.append('reqtype', 'fileupload');
  form.append('fileToUpload', new Blob([Buffer.alloc(2048, 3)], { type: 'video/mp4' }), 'clip.mp4');
  const up = await fetch(`${BASE}/user/api.php`, { method: 'POST', body: form });
  assert.equal(up.status, 200);
  fileName = new URL((await up.text()).trim()).pathname.split('/').pop();
  assert.match(fileName, /\.mp4$/);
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

test('browser navigation gets the Plyr watch page', async () => {
  const res = await fetch(`${BASE}/files/${fileName}`, {
    headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': CHROME_UA },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' 'nonce-/);
  // The inline bootstrap must carry the nonce the header allows.
  const nonce = csp.match(/'nonce-([^']+)'/)?.[1];
  assert.ok(nonce, 'expected a CSP nonce');
  for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/g)) {
    assert.ok(match[0].includes(`nonce="${nonce}"`), 'inline script must carry the CSP nonce');
  }
  assert.match(html, /<h1 class="name">/);
  assert.match(html, /plyr-player/);
  assert.match(html, /\/vendor\/plyr\.min\.js/);
  assert.match(html, /\/timeline\.css/);
  assert.match(html, /\/timeline\.js/);
  assert.match(html, /MewPlayer\.scan\(document\)/);
  assert.match(html, /\?stream=1/);
});

test('/watch/<name> always returns the player, even without an HTML Accept header', async () => {
  // The dedicated route is what album cards use. It must not depend on
  // negotiated Accept values or a cacheable /files redirect.
  const res = await fetch(`${BASE}/watch/${fileName}`, { headers: { Accept: '*/*' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const html = await res.text();
  assert.match(html, /plyr-player/);
  assert.match(html, /\?stream=1/);
  assert.match(html, /<h1 class="name">/);
  assert.match(res.headers.get('content-security-policy') || '', /script-src 'self' 'nonce-/);
});

test('/watch/<missing> is an HTML not-found page, not bare text', async () => {
  const res = await fetch(`${BASE}/watch/does-not-exist-12345.mp4`, { headers: { Accept: '*/*' } });
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'/);
  const html = await res.text();
  assert.match(html, /<h1>File not found<\/h1>/);
  assert.match(html, /href="\/"/);
});

test('non-HTML clients keep raw delivery', async () => {
  const res = await fetch(`${BASE}/files/${fileName}`, { headers: { Accept: '*/*' } });
  assert.match(res.headers.get('content-type') || '', /video\/mp4/);
});

test('bots keep raw delivery even with html Accept', async () => {
  const res = await fetch(`${BASE}/files/${fileName}`, {
    headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' },
  });
  assert.match(res.headers.get('content-type') || '', /video\/mp4/);
});

test('?stream=1 forces raw bytes for browsers', async () => {
  const res = await fetch(`${BASE}/files/${fileName}?stream=1`, {
    headers: { Accept: 'text/html', 'User-Agent': CHROME_UA },
  });
  assert.match(res.headers.get('content-type') || '', /video\/mp4/);
});
