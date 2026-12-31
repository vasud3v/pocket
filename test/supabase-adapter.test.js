'use strict';

// Contract tests for the PostgREST adapter. A live Supabase instance is still
// required for RLS/RPC behaviour, but request shapes, auth headers and error
// handling can be verified locally with a stubbed fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/adapters/supabase');

const ORIGINAL_ENV = {
  url: process.env.SUPABASE_URL,
  key: process.env.SUPABASE_SERVICE_ROLE_KEY,
};
let originalFetch;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test.before(() => {
  process.env.SUPABASE_URL = 'https://cloned.supabase.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key';
  originalFetch = global.fetch;
});

test.after(() => {
  global.fetch = originalFetch;
  for (const [name, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('reads use the service key and PostgREST eq filters', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return json([{ id: 7, username: 'bob' }]);
  };
  const user = await db.findUserByName('bob');
  assert.equal(user.username, 'bob');
  assert.match(calls[0].url, /^https:\/\/cloned\.supabase\.test\/rest\/v1\/users\?username=eq\.bob&limit=1$/);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.apikey, 'test-service-key');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-service-key');
});

test('findUserByName falls back to escaped ilike when casing differs', async () => {
  const calls = [];
  global.fetch = async (url) => {
    calls.push(decodeURIComponent(String(url)));
    if (String(url).includes('eq.')) return json([]);
    return json([
      { id: 8, username: 'abXc' },
      { id: 9, username: 'ab_c' },
    ]);
  };
  const user = await db.findUserByName('AB_C');
  assert.equal(user.id, 9);
  assert.equal(user.username, 'ab_c');
  assert.equal(calls.length, 2);
  assert.match(calls[1], /username=ilike\.AB\\_C&limit=5$/);
});

test('recordFile uses an idempotent upsert', async () => {
  let call;
  global.fetch = async (url, init) => {
    call = { url: String(url), init };
    return json([{ name: 'abc.txt' }], 201);
  };
  await db.recordFile({
    name: 'abc.txt', ownerHash: null, originalName: 'a.txt', mime: 'text/plain',
    size: 3, botId: 'b', channelId: 'c', messageId: 'm', attachmentId: 'a',
  });
  assert.match(call.url, /\/rest\/v1\/files$/);
  assert.equal(call.init.method, 'POST');
  assert.match(call.init.headers.Prefer, /resolution=merge-duplicates/);
  const body = JSON.parse(call.init.body);
  assert.equal(body.name, 'abc.txt');
  assert.equal(body.message_id, 'm');
});

test('claimJob calls the RPC and returns the claimed row', async () => {
  const urls = [];
  global.fetch = async (url, init) => {
    urls.push({ url: String(url), method: init.method });
    return json([{ job_id: 'job-1', status: 'uploading' }]);
  };
  const job = await db.claimJob();
  assert.equal(job.job_id, 'job-1');
  assert.deepEqual(urls, [{
    url: 'https://cloned.supabase.test/rest/v1/rpc/claim_upload_job',
    method: 'POST',
  }]);
});

test('node heartbeats publish staged disk usage', async () => {
  let body;
  global.fetch = async (url, init) => {
    if (init.method === 'POST') body = JSON.parse(init.body);
    return json([{ node_id: 'node-1' }]);
  };
  await db.upsertNode({ nodeId: 'node-1', draining: 1, stagedBytes: 4096, stagedFiles: 2 });
  assert.equal(body.staged_bytes, 4096);
  assert.equal(body.staged_files, 2);
  assert.equal(body.draining, true); // Postgres boolean column
});

test('deleteFileRows uses a parenthesised PostgREST in filter', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: decodeURIComponent(String(url)), method: init.method });
    return json([{ name: 'a.txt' }]);
  };
  const removed = await db.deleteFileRows(['a.txt', 'b.txt']);
  assert.equal(removed, 1);
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/files\?name=in\.\("a\.txt","b\.txt"\)/);
  assert.match(calls[1].url, /\/album_files\?file_name=in\.\("a\.txt","b\.txt"\)/);
  assert.match(calls[2].url, /\/video_heatmap\?name=in\.\("a\.txt","b\.txt"\)/);
  assert.ok(calls.every(c => c.method === 'DELETE'));
});

test('finishJob tolerates a job row removed mid-flight', async () => {
  global.fetch = async () => json([]);
  assert.equal(await db.finishJob('gone', { name: null }), null);
});

test('owner listings include the alive filter', async () => {
  let url;
  global.fetch = async (target) => { url = String(target); return json([]); };
  await db.filesByOwner('hash-1');
  assert.match(url, /owner_hash=eq\.hash-1/);
  assert.match(url, /or=\(expires_at\.is\.null,expires_at\.gt\.\d+\)/);
  assert.match(url, /order=uploaded_at\.desc/);
});

test('filesByOwner pages past PostgREST 1000-row cap with deterministic order', async () => {
  const urls = [];
  global.fetch = async (target) => {
    const url = String(target);
    urls.push(url);
    const offset = Number(new URL(url).searchParams.get('offset') || 0);
    if (offset === 0) {
      return json(Array.from({ length: 1000 }, (_, i) => ({ name: `f-${i}` })));
    }
    if (offset === 1000) {
      return json(Array.from({ length: 250 }, (_, i) => ({ name: `f-${1000 + i}` })));
    }
    return json([]);
  };
  const files = await db.filesByOwner('hash-big');
  assert.equal(files.length, 1250);
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]).searchParams.get('limit'), '1000');
  assert.equal(new URL(urls[0]).searchParams.get('offset'), '0');
  assert.equal(new URL(urls[1]).searchParams.get('limit'), '1000');
  assert.equal(new URL(urls[1]).searchParams.get('offset'), '1000');
  assert.match(urls[0], /order=uploaded_at\.desc,name\.asc/);
});

test('usageByOwner aggregates live file counts and bytes per owner', async () => {
  let seenUrl;
  global.fetch = async (target) => {
    seenUrl = decodeURIComponent(String(target));
    return json([
      { owner_hash: 'u1', size: 1000, preview_size: 250 },
      { owner_hash: 'u1', size: 500, preview_size: null },
      { owner_hash: 'u2', size: 2048, preview_size: 0 },
    ]);
  };
  const usage = await db.usageByOwner(['u1', 'u2', 'u3']);
  assert.match(seenUrl, /owner_hash=in\.\("u1","u2","u3"\)/);
  assert.match(seenUrl, /or=\(expires_at\.is\.null,expires_at\.gt\.\d+\)/);
  assert.deepEqual(usage, {
    u1: { files: 2, bytes: 1750 },
    u2: { files: 1, bytes: 2048 },
    u3: { files: 0, bytes: 0 },
  });
});

test('backend errors surface with status and body detail', async () => {
  global.fetch = async () => new Response('permission denied', { status: 403 });
  await assert.rejects(
    () => db.findUserByName('bob'),
    /Supabase GET users failed \(403\): permission denied/
  );
});

test('createUser writes the admin role when requested', async () => {
  let call;
  global.fetch = async (url, init) => {
    call = { url: String(url), init };
    return json([{ id: 7 }], 201);
  };
  const id = await db.createUser('boss', 'boss@example.test', 'hash', 'userhash-1', 'admin');
  assert.equal(id, 7);
  assert.equal(JSON.parse(call.init.body).role, 'admin');
});

test('adminQuery wraps OR search inside a single AND expression', async () => {
  let url;
  global.fetch = async requestUrl => {
    url = String(requestUrl);
    return json([{ name: 'abc.gif' }]);
  };
  await db.adminQuery('files', { q: 'gif', where: { status: 'ready' }, limit: 3, offset: 2 });
  const parsed = new URL(url);
  const expression = parsed.searchParams.get('and');
  assert.match(expression, /^\(or\(name\.ilike\.%gif%,original_name\.ilike\.%gif%,/);
  assert.match(expression, /,status\.eq\.ready\)$/);
  assert.equal(parsed.searchParams.get('limit'), '3');
  assert.equal(parsed.searchParams.get('offset'), '2');
  assert.equal(parsed.searchParams.get('order'), 'uploaded_at.desc');
});

test('vaultPublishFilesToAlbum calls the publish RPC with array selection', async () => {
  let call;
  global.fetch = async (url, init) => {
    call = { url: String(url), init, body: init.body ? JSON.parse(init.body) : null };
    return json({ ok: true, added: ['a'], alreadyInAlbum: [], published: ['a'], album: { short: 'abc123', title: 'T' } });
  };
  const result = await db.vaultPublishFilesToAlbum({
    ownerHash: 'owner-1', albumShort: 'abc123', itemId: 'item-1', fileNames: ['a'], maxFiles: 500,
  });
  assert.equal(call.url, 'https://cloned.supabase.test/rest/v1/rpc/publish_vault_files_to_album');
  assert.equal(call.init.method, 'POST');
  assert.deepEqual(call.body, {
    p_owner_hash: 'owner-1',
    p_album_short: 'abc123',
    p_item_id: 'item-1',
    p_file_names: ['a'],
    p_max_files: 500,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.added, ['a']);
});

test('adminQuery wraps exact filters and rejects unknown tables', async () => {
  let url;
  global.fetch = async requestUrl => {
    url = String(requestUrl);
    return json([{ token: 'abc' }]);
  };
  await db.adminQuery('sessions', { where: { user_id: 1 } });
  assert.equal(new URL(url).searchParams.get('and'), '(user_id.eq.1)');
  await assert.rejects(() => db.adminQuery('password_reset_tokens', {}), /Unsupported admin table/);
});


test('library stats and album counts use the aggregate RPCs', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    const target = String(url);
    calls.push({ target, body: init.body ? JSON.parse(init.body) : null });
    if (target.endsWith('/rpc/library_stats')) {
      return json([{ file_count: 12, total_bytes: 3456 }]);
    }
    if (target.endsWith('/rpc/album_file_counts')) {
      return json([{ short: 'abc123', file_count: 3 }, { short: 'zzz999', file_count: 0 }]);
    }
    return json([]);
  };
  const stats = await db.libraryStats('owner-1');
  assert.deepEqual(stats, { files: 12, bytes: 3456 });
  const counts = await db.albumCountsByOwner('owner-1');
  assert.deepEqual(counts, { abc123: 3, zzz999: 0 });
  assert.deepEqual(calls.map(call => call.target), [
    'https://cloned.supabase.test/rest/v1/rpc/library_stats',
    'https://cloned.supabase.test/rest/v1/rpc/album_file_counts',
  ]);
  assert.deepEqual(calls[0].body, { p_owner_hash: 'owner-1' });
  assert.deepEqual(calls[1].body, { p_owner_hash: 'owner-1' });
});

test('paged library query asks for one extra row and applies search server-side', async () => {
  let target = '';
  global.fetch = async url => {
    target = decodeURIComponent(String(url));
    return json([{ name: 'a.jpg' }]);
  };
  const rows = await db.filesByOwnerPage('owner-1', { limit: 60, offset: 120, q: 'cat_1' });
  assert.equal(rows.length, 1);
  assert.match(target, /owner_hash=eq\.owner-1/);
  assert.match(target, /vault_item_id=is\.null/);
  assert.match(target, /limit=61/);
  assert.match(target, /offset=120/);
  assert.match(target, /original_name\.ilike\.\*cat/);
  assert.match(target, /name\.ilike\.\*cat/);
});
