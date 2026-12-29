'use strict';

// Thin CLI tests (Task 4.3) with an injected fetch and streams.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../scripts/vault-cli');

function streams() {
  let out = '';
  let err = '';
  return {
    stdout: { write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function fakeFetch(state) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data), arrayBuffer: async () => Buffer.from(JSON.stringify(data)) });
    if (url.endsWith('/api/vault/transfers') && method === 'POST') {
      return json(202, { transfer: { id: 't1', state: 'queued' } });
    }
    if (url.endsWith('/api/vault/transfers/t1')) {
      state.polls = (state.polls || 0) + 1;
      return json(200, { transfer: { id: 't1', state: state.polls >= 2 ? 'done' : 'fetching' } });
    }
    if (url.endsWith('/api/vault/transfers/t2')) return json(202, { state: 'cancelling' });
    if (url.endsWith('/api/vault/items')) {
      return json(200, { items: [{ id: 'i1', status: 'ready', total_bytes: 3, files: [{ name: 'abc.mp4', original_name: 'demo.mp4', size: 3 }] }] });
    }
    if (url.endsWith('/api/vault/files/abc.mp4/ticket')) {
      return json(200, { url: 'https://cdn.example/ticket', expiresAt: Date.now() + 60000 });
    }
    if (url === 'https://cdn.example/ticket') {
      return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('xyz') };
    }
    if (url.endsWith('/api/vault/usage')) {
      return json(200, { plan: { code: 'free' }, fetchedBytes: 10, reservedBytes: 0, storageUsedBytes: 3 });
    }
    if (url.endsWith('/api/vault/items/bad')) return json(401, { error: { code: 'unauthorized', message: 'Sign in.' } });
    return json(404, { error: { code: 'not_found', message: 'Nope.' } });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test('add posts and polls until done, list prints a table, get downloads, cancel works', async () => {
  const state = {};
  const fetchImpl = fakeFetch(state);
  const s = streams();
  const deps = { fetch: fetchImpl, pollMs: 1, maxPolls: 10, stdout: s.stdout, stderr: s.stderr, env: { VAULT_API_URL: 'https://api.example', VAULT_API_TOKEN: 'tok' } };

  assert.equal(await main(['add', 'https://example.com/a.mp4'], deps), 0);
  assert.match(s.out, /queued t1/);
  assert.match(s.out, /state done/);
  assert.equal(state.polls, 2);

  const s2 = streams();
  assert.equal(await main(['list'], { ...deps, stdout: s2.stdout, stderr: s2.stderr }), 0);
  assert.match(s2.out, /^id\tstatus\tsize\ttitle/);
  assert.match(s2.out, /i1\tready\t3\tdemo\.mp4/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-cli-'));
  const outFile = path.join(dir, 'nested', 'out.bin');
  const s3 = streams();
  assert.equal(await main(['get', 'abc.mp4', outFile], { ...deps, stdout: s3.stdout, stderr: s3.stderr }), 0);
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'xyz');

  const s4 = streams();
  assert.equal(await main(['cancel', 't2'], { ...deps, stdout: s4.stdout, stderr: s4.stderr }), 0);
  assert.match(s4.out, /cancelled t2/);

  const s5 = streams();
  assert.equal(await main(['usage'], { ...deps, stdout: s5.stdout, stderr: s5.stderr }), 0);
  assert.match(s5.out, /plan\tfree/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('usage errors return 2; API errors return 3', async () => {
  const fetchImpl = fakeFetch({});
  const s = streams();
  const deps = { fetch: fetchImpl, stdout: s.stdout, stderr: s.stderr, env: { VAULT_API_URL: 'https://api.example', VAULT_API_TOKEN: 'tok' } };
  assert.equal(await main(['add'], deps), 2);
  assert.equal(await main(['bogus'], deps), 2);
  const missing = await main(['list'], { fetch: fetchImpl, stdout: s.stdout, stderr: s.stderr, env: {} });
  assert.equal(missing, 2);

  const failing = { fetch: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'Bad token.' } }) }), stdout: s.stdout, stderr: s.stderr, env: { VAULT_API_URL: 'https://x', VAULT_API_TOKEN: 't' } };
  assert.equal(await main(['list'], failing), 3);
});
