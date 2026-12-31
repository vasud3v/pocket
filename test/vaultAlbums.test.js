'use strict';

// Vault -> album publishing contract tests. Files stay in the private Vault
// library and are exposed only through album membership (album_shared).

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { freePort } = require('./freePort');

const PROJECT = path.join(__dirname, '..');
const DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-vault-albums-'));
const SECRET = 'a'.repeat(40);
const ALBUM_MAX_FILES = 4;

let server;
let base;
let dataDir;
let dbPath;
let ownerCookie;
let ownerHash;
let otherCookie;
let otherHash;
let seq = 0;
let fileSeq = 0;

const wait = ms => new Promise(r => setTimeout(r, ms));

function openDb() {
  const d = new DatabaseSync(dbPath);
  d.exec('PRAGMA busy_timeout = 5000');
  return d;
}

function nextName() {
  fileSeq += 1;
  return ('vf' + fileSeq.toString(36) + Math.random().toString(36).slice(2, 5)).slice(0, 12);
}

function seedVaultItem(owner, { title = 'Item', status = 'ready', fileCount = 1 } = {}) {
  seq += 1;
  const id = `itm-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  const now = Date.now() + seq;
  const names = [];
  const d = openDb();
  try {
    d.prepare(`INSERT INTO vault_items
      (id, owner_hash, title, source_kind, source_url, status, total_bytes, created_at, updated_at)
      VALUES (?, ?, ?, 'url', ?, ?, ?, ?, ?)`)
      .run(id, owner, title, `https://example.test/${id}`, status, 100 * fileCount, now, now);
    for (let i = 0; i < fileCount; i++) {
      const name = nextName();
      d.prepare(`INSERT INTO files
        (name, owner_hash, original_name, mime, size, uploaded_at, status, cdn_url,
         storage, account_id, object_key, visibility, vault_item_id, album_shared)
        VALUES (?, ?, ?, 'text/plain', ?, ?, 'ready', ?, 'hf', 'acct', ?, 'private', ?, 0)`)
        .run(name, owner, `${title}-part-${i + 1}.txt`, 100, now + i, `https://cdn.example.test/${name}`,
          `vault/${owner}/${name}`, id);
      names.push(name);
    }
  } finally {
    d.close();
  }
  return { id, title, files: names, names };
}

function seedAlbum(owner, short, title = 'Album') {
  const d = openDb();
  try {
    d.prepare('INSERT INTO albums (short, owner_hash, title, description, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(short, owner, title, '', Date.now() + (++seq));
  } finally {
    d.close();
  }
  return short;
}

function readFileRow(name) {
  const d = openDb();
  try {
    return d.prepare('SELECT * FROM files WHERE name = ?').get(name);
  } finally {
    d.close();
  }
}

async function register(username, email) {
  const res = await fetch(`${base}/user/doregister.php`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([['username', username], ['email', email], ['password', 'supersecret1']]),
    redirect: 'manual',
  });
  assert.equal(res.status, 201, `register ${username}`);
  const cookie = res.headers.getSetCookie().find(v => v.startsWith('catsess='));
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function api(pathname, { method = 'GET', body, cookie = ownerCookie, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { res, data, text };
}

async function postLegacy(fields, cookie = ownerCookie) {
  const res = await fetch(`${base}/user/api.php`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
  return { status: res.status, text: await res.text() };
}

async function publicFileStatus(name) {
  const res = await fetch(`${base}/files/${name}?stream=1`, { redirect: 'manual' });
  return res.status;
}

async function ticketStatus(name) {
  const { res } = await api(`/api/vault/files/${name}/ticket`, {
    method: 'POST',
    body: { kind: 'stream' },
  });
  return res.status;
}

async function albumData(short) {
  const res = await fetch(`${base}/api/albums/${short}?fresh=1`);
  if (!res.ok) return null;
  return res.json();
}

test.before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  dataDir = path.join(DATA_ROOT, 'vault-albums');
  dbPath = path.join(dataDir, 'catbox.db');
  server = spawn(process.execPath, ['server.js'], {
    cwd: PROJECT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DISCORD_TRANSPORT: 'mock',
      NODE_UPLOAD_SECRET: 'n'.repeat(40),
      ADMIN_TOKEN: 'a'.repeat(40),
      VAULT_ENABLED: '1',
      VAULT_URL_SECRET: SECRET,
      PUBLIC_BASE_URL: 'https://vault.example.test',
      ALBUM_MAX_FILES: String(ALBUM_MAX_FILES),
      SUPABASE_URL: '',
      SUPABASE_SERVICE_ROLE_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', chunk => process.stderr.write(chunk));
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/api/config`); if (r.ok) break; } catch { /* wait */ }
    await wait(100);
  }
  ownerCookie = await register('albumowner', 'albumowner@example.com');
  otherCookie = await register('albumother', 'albumother@example.com');
  const dash = await api('/api/dashboard');
  ownerHash = dash.data.user.userhash;
  const otherDash = await api('/api/dashboard', { cookie: otherCookie });
  otherHash = otherDash.data.user.userhash;
});

test.after(async () => {
  if (server) server.kill();
  await wait(300);
  try { fs.rmSync(DATA_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
});

test('publishing selected vault files adds them to the album while vault stays private and playable', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Selected Pack', fileCount: 3 });
  const album = seedAlbum(ownerHash, 'alb001', 'Selected Album');

  const denied = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', cookie: otherCookie, body: { albumShort: album },
  });
  assert.equal(denied.res.status, 404);

  const res = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST',
    body: { albumShort: album, fileNames: [item.files[0], item.files[2]] },
  });
  assert.equal(res.res.status, 200, res.text);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.albumShort, album);
  assert.deepEqual(res.data.added.sort(), [item.files[0], item.files[2]].sort());
  assert.equal(res.data.alreadyInAlbum.length, 0);
  assert.match(res.data.albumUrl, new RegExp(`/a/${album}$`));
  assert.ok(res.data.url.includes(item.files[0]));

  const data = await albumData(album);
  assert.deepEqual(data.files.map(f => f.name).sort(), [item.files[0], item.files[2]].sort());

  // Shared files are reachable publicly, the unselected file is still private.
  assert.equal(await publicFileStatus(item.files[0]), 302);
  assert.equal(await publicFileStatus(item.files[2]), 302);
  assert.equal(await publicFileStatus(item.files[1]), 404);

  // Vault stays private at rest: ticket delivery keeps working for every file.
  assert.equal(await ticketStatus(item.files[0]), 200);
  assert.equal(await ticketStatus(item.files[1]), 200);
  assert.equal(readFileRow(item.files[0]).visibility, 'private');
  assert.equal(readFileRow(item.files[0]).album_shared, 1);
  assert.equal(readFileRow(item.files[1]).album_shared, 0);

  // The vault item payload reflects the shared flag.
  const detail = await api(`/api/vault/items/${item.id}`);
  assert.equal(detail.res.status, 200);
  const files = detail.data.files || detail.data.item.files;
  assert.equal(files.find(f => f.name === item.files[0]).album_shared, 1);

  // Dashboard library does not mix vault files into My files; album carries count.
  const dash = await api('/api/dashboard');
  assert.equal(dash.data.files.some(f => f.name === item.files[0]), false);
  const dashAlbum = dash.data.albums.find(a => a.short === album);
  assert.equal(dashAlbum.fileCount, 2);
});

test('publishing is idempotent and validates the request strictly', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Validate Pack', fileCount: 2 });
  const album = seedAlbum(ownerHash, 'alb002', 'Validate Album');

  const missingAlbum = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { fileNames: [item.files[0]] },
  });
  assert.equal(missingAlbum.res.status, 400);
  assert.equal(missingAlbum.data.error.code, 'invalid_album');
  assert.equal(await publicFileStatus(item.files[0]), 404, 'a rejected publish leaks nothing');

  const emptySelection = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: [] },
  });
  assert.equal(emptySelection.res.status, 400);
  assert.equal(emptySelection.data.error.code, 'invalid_selection');

  const unknown = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: [item.files[0], 'nonexistent1'] },
  });
  assert.equal(unknown.res.status, 400);
  assert.equal(unknown.data.error.code, 'invalid_selection');
  assert.equal(readFileRow(item.files[0]).album_shared, 0, 'naming an unknown file rolls back the whole selection');

  const both = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, newAlbum: { title: 'Both' } },
  });
  assert.equal(both.res.status, 400);
  assert.equal(both.data.error.code, 'invalid_album');

  const first = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: item.files },
  });
  assert.equal(first.res.status, 200);
  assert.equal(first.data.added.length, 2);

  const again = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: [item.files[0]] },
  });
  assert.equal(again.res.status, 200);
  assert.equal(again.data.added.length, 0);
  assert.deepEqual(again.data.alreadyInAlbum, [item.files[0]]);
  assert.equal((await albumData(album)).files.length, 2);
});

test('creating a new album from the picker publishes atomically and lists it for the owner', async () => {
  const item = seedVaultItem(ownerHash, { title: 'New Album Pack', status: 'partial', fileCount: 2 });
  const before = await api('/api/vault/albums');
  assert.equal(before.res.status, 200);

  const res = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST',
    body: { newAlbum: { title: 'Fresh Album', description: 'from vault' }, fileNames: [item.files[1]] },
  });
  assert.equal(res.res.status, 200, res.text);
  const short = res.data.albumShort;
  assert.match(short, /^[a-z0-9]{6}$/);
  assert.equal(res.data.albumTitle, 'Fresh Album');
  assert.deepEqual(res.data.added, [item.files[1]]);

  const list = await api('/api/vault/albums');
  const created = list.data.albums.find(a => a.short === short);
  assert.ok(created);
  assert.equal(created.title, 'Fresh Album');
  assert.equal(created.fileCount, 1);

  const otherList = await api('/api/vault/albums', { cookie: otherCookie });
  assert.equal(otherList.data.albums.some(a => a.short === short), false);

  const filesRes = await api(`/api/vault/albums/${short}/files`);
  assert.equal(filesRes.res.status, 200);
  assert.deepEqual(filesRes.data.files, [item.files[1]]);
  const otherFiles = await api(`/api/vault/albums/${short}/files`, { cookie: otherCookie });
  assert.equal(otherFiles.res.status, 404);

  const page = await fetch(`${base}/a/${short}`);
  assert.equal(page.status, 200);
  const data = await albumData(short);
  assert.deepEqual(data.files.map(f => f.name), [item.files[1]]);
});

test('album capacity is enforced without leaking or partially publishing', async () => {
  const big = seedVaultItem(ownerHash, { title: 'Cap Pack', fileCount: ALBUM_MAX_FILES });
  const extra = seedVaultItem(ownerHash, { title: 'Overflow', fileCount: 1 });
  const res = await api(`/api/vault/items/${big.id}/publish`, {
    method: 'POST',
    body: { newAlbum: { title: 'Full Album' }, fileNames: big.files },
  });
  assert.equal(res.res.status, 200, res.text);
  const short = res.data.albumShort;

  const over = await api(`/api/vault/items/${extra.id}/publish`, {
    method: 'POST',
    body: { albumShort: short, fileNames: extra.files },
  });
  assert.equal(over.res.status, 413);
  assert.equal(over.data.error.code, 'album_full');
  assert.equal(readFileRow(extra.files[0]).album_shared, 0);
  assert.equal(await publicFileStatus(extra.files[0]), 404);
  assert.equal((await albumData(short)).files.length, ALBUM_MAX_FILES);
});

test('deletealbum does not destroy vault files and revokes access when no album remains', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Keep Me', fileCount: 1 });
  const name = item.files[0];
  const a1 = seedAlbum(ownerHash, 'alb005', 'Keep One');
  const a2 = seedAlbum(ownerHash, 'alb006', 'Keep Two');

  for (const short of [a1, a2]) {
    const res = await api(`/api/vault/items/${item.id}/publish`, {
      method: 'POST', body: { albumShort: short, fileNames: [name] },
    });
    assert.equal(res.res.status, 200, res.text);
  }
  assert.equal(await publicFileStatus(name), 302);
  assert.equal(readFileRow(name).album_shared, 1);

  const firstDelete = await postLegacy([
    ['reqtype', 'deletealbum'], ['userhash', ownerHash], ['short', a1],
  ]);
  assert.equal(firstDelete.status, 200, firstDelete.text);
  assert.ok(readFileRow(name), 'vault file row still exists after one album deletion');
  assert.equal(readFileRow(name).visibility, 'private');
  assert.equal(readFileRow(name).album_shared, 1, 'still shared through the second album');
  assert.equal(await publicFileStatus(name), 302);
  assert.equal(await ticketStatus(name), 200);

  const secondDelete = await postLegacy([
    ['reqtype', 'deletealbum'], ['userhash', ownerHash], ['short', a2],
  ]);
  assert.equal(secondDelete.status, 200, secondDelete.text);
  const row = readFileRow(name);
  assert.ok(row, 'vault file survives deleting its last album');
  assert.equal(row.visibility, 'private');
  assert.equal(row.album_shared, 0);
  assert.equal(await publicFileStatus(name), 404);
  assert.equal(await ticketStatus(name), 200, 'the vault copy keeps working');
  assert.ok((await api('/api/vault/items')).data.items.some(it => it.id === item.id));
});

test('removing a vault file from an album revokes its public access', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Remove Me', fileCount: 2 });
  const album = seedAlbum(ownerHash, 'alb007', 'Remove Album');
  const pub = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: item.files },
  });
  assert.equal(pub.res.status, 200);
  assert.equal(await publicFileStatus(item.files[0]), 302);

  const removed = await postLegacy([
    ['reqtype', 'removefromalbum'], ['userhash', ownerHash], ['short', album], ['files', item.files[0]],
  ]);
  assert.equal(removed.status, 200, removed.text);
  assert.match(removed.text, /Removed 1 file/);
  assert.equal(readFileRow(item.files[0]).album_shared, 0);
  assert.equal(await publicFileStatus(item.files[0]), 404);
  assert.equal(await publicFileStatus(item.files[1]), 302);
  assert.equal((await albumData(album)).files.length, 1);
});

test('legacy edit and delete paths cannot destroy or expose private vault files', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Edit Path', fileCount: 2 });
  const album = seedAlbum(ownerHash, 'alb010', 'Edit Album');
  const pub = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: item.files },
  });
  assert.equal(pub.res.status, 200);

  // Editing the album down to one file revokes the removed file's public URL.
  const edited = await postLegacy([
    ['reqtype', 'editalbum'], ['userhash', ownerHash], ['short', album],
    ['title', 'Edit Album 2'], ['desc', ''], ['files', item.files[0]],
  ]);
  assert.equal(edited.status, 200, edited.text);
  assert.equal(readFileRow(item.files[0]).album_shared, 1);
  assert.equal(readFileRow(item.files[1]).album_shared, 0);
  assert.equal(await publicFileStatus(item.files[0]), 302);
  assert.equal(await publicFileStatus(item.files[1]), 404);

  // deletefiles must not touch vault-owned rows (that would orphan the item).
  const del = await postLegacy([
    ['reqtype', 'deletefiles'], ['userhash', ownerHash], ['files', item.files[0]],
  ]);
  assert.equal(del.status, 200, del.text);
  assert.match(del.text, /Removed 0 file\(s\)/);
  assert.ok(readFileRow(item.files[0]), 'vault file row survives legacy deletefiles');
  assert.equal(await ticketStatus(item.files[0]), 200);
});

test('permanent vault item delete cleans album links and revokes every route', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Purge Me', fileCount: 1 });
  const name = item.files[0];
  const album = seedAlbum(ownerHash, 'alb011', 'Purge Album');
  const pub = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: [name] },
  });
  assert.equal(pub.res.status, 200);
  assert.equal(await publicFileStatus(name), 302);

  const purge = await api(`/api/vault/items/${item.id}?permanent=1`, { method: 'DELETE' });
  assert.equal(purge.res.status, 200, purge.text);
  assert.equal(readFileRow(name), undefined);
  assert.equal((await albumData(album)).files.length, 0);
  assert.equal(await publicFileStatus(name), 404);
  assert.equal(await ticketStatus(name), 404);
});

test('legacy addtoalbum refuses another account private vault file', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Private Owner File', fileCount: 1 });
  const otherAlbum = seedAlbum(otherHash, 'alb008', 'Other Album');

  const added = await postLegacy([
    ['reqtype', 'addtoalbum'], ['userhash', otherHash], ['short', otherAlbum], ['files', item.files[0]],
  ], otherCookie);
  assert.equal(added.status, 200, added.text);
  assert.match(added.text, /Added 0 file\(s\)/);
  assert.equal(readFileRow(item.files[0]).album_shared, 0);
  assert.equal(await publicFileStatus(item.files[0]), 404);
  assert.equal((await albumData(otherAlbum)).files.length, 0);
});

test('trashing a vault item unpublishes it from albums and restore does not resurrect links', async () => {
  const item = seedVaultItem(ownerHash, { title: 'Trash Me', fileCount: 1 });
  const name = item.files[0];
  const album = seedAlbum(ownerHash, 'alb009', 'Trash Album');
  const pub = await api(`/api/vault/items/${item.id}/publish`, {
    method: 'POST', body: { albumShort: album, fileNames: [name] },
  });
  assert.equal(pub.res.status, 200);

  const del = await api(`/api/vault/items/${item.id}`, { method: 'DELETE' });
  assert.equal(del.res.status, 202);
  assert.equal(readFileRow(name).album_shared, 0);
  assert.equal(readFileRow(name).deleted_at != null, true);
  assert.equal((await albumData(album)).files.length, 0);
  assert.equal(await publicFileStatus(name), 404);
  assert.equal(await ticketStatus(name), 404, 'ticket issuance rejects trashed items');

  const restored = await api(`/api/vault/items/${item.id}/restore`, { method: 'POST', body: {} });
  assert.equal(restored.res.status, 200);
  assert.equal(readFileRow(name).album_shared, 0);
  assert.equal((await albumData(album)).files.length, 0);
  assert.equal(await publicFileStatus(name), 404);
  assert.equal(await ticketStatus(name), 200);
});
