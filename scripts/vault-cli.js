#!/usr/bin/env node
'use strict';

// Thin vault CLI (Task 4.3). Node built-ins only. Base URL and token come from
// VAULT_API_URL and VAULT_API_TOKEN (or --api-url / --api-token). Exit codes:
// 0 success, 2 usage error, 3 API error.

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { args[key] = next; i += 1; }
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

function usage(stderr) {
  stderr.write([
    'usage: vault-cli <command> [args]',
    '  add <url> [--name N] [--api-token T] [--api-url U]',
    '  list',
    '  get <file-name> <output-path>',
    '  cancel <transfer-id>',
    '  usage',
    '',
  ].join('\n'));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main(argv, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const args = parseArgs(argv);
  const cmd = args._[0];
  const base = String(args['api-url'] || deps.env?.VAULT_API_URL || process.env.VAULT_API_URL || '').replace(/\/+$/, '');
  const token = String(args['api-token'] || deps.env?.VAULT_API_TOKEN || process.env.VAULT_API_TOKEN || '');
  const pollMs = Number(deps.pollMs ?? 250);
  const maxPolls = Number(deps.maxPolls ?? 400);
  if (!cmd || cmd === 'help' || cmd === '--help') { usage(stderr); return cmd ? 0 : 2; }
  if (!base || !token) { stderr.write('Set VAULT_API_URL and VAULT_API_TOKEN (or pass --api-url/--api-token).\n'); return 2; }

  async function api(p, opts = {}) {
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(opts.headers || {}) };
    let body;
    if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
    const res = await fetchImpl(`${base}${p}`, { method: opts.method || 'GET', headers, body });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const code = (data && data.error && data.error.code) || `http_${res.status}`;
      const message = (data && data.error && data.error.message) || text || 'Request failed.';
      const err = new Error(`${code}: ${message}`);
      err.exitCode = 3;
      throw err;
    }
    return data;
  }

  try {
    if (cmd === 'add') {
      const url = args._[1];
      if (!url) { stderr.write('add needs a URL.\n'); return 2; }
      const created = await api('/api/vault/transfers', { method: 'POST', body: { url, name: args.name || undefined } });
      const transfer = created.transfer || created;
      stdout.write(`queued ${transfer.id}\n`);
      let current = transfer;
      for (let i = 0; i < maxPolls; i++) {
        if (['done', 'failed', 'cancelled'].includes(current.state)) break;
        await sleep(pollMs);
        const data = await api(`/api/vault/transfers/${encodeURIComponent(transfer.id)}`);
        current = data.transfer || current;
      }
      stdout.write(`state ${current.state}\n`);
      return current.state === 'done' ? 0 : 3;
    }
    if (cmd === 'list') {
      const data = await api('/api/vault/items');
      const items = (data && data.items) || [];
      stdout.write('id\tstatus\tsize\ttitle\n');
      for (const item of items) {
        const files = item.files || [];
        const size = files.length ? files[0].size : item.total_bytes;
        const title = files.length ? (files[0].original_name || files[0].name) : (item.title || '');
        stdout.write(`${item.id}\t${item.status}\t${size || 0}\t${title}\n`);
      }
      return 0;
    }
    if (cmd === 'get') {
      const name = args._[1];
      const out = args._[2];
      if (!name || !out) { stderr.write('get needs a file name and an output path.\n'); return 2; }
      const ticket = await api(`/api/vault/files/${encodeURIComponent(name)}/ticket`, { method: 'POST', body: { kind: 'download' } });
      const res = await fetchImpl(ticket.url);
      if (!res.ok) { stderr.write(`download failed: HTTP ${res.status}\n`); return 3; }
      const buf = Buffer.from(await res.arrayBuffer());
      const target = path.resolve(out);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      stdout.write(`saved ${buf.length} bytes to ${target}\n`);
      return 0;
    }
    if (cmd === 'cancel') {
      const id = args._[1];
      if (!id) { stderr.write('cancel needs a transfer id.\n'); return 2; }
      await api(`/api/vault/transfers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      stdout.write(`cancelled ${id}\n`);
      return 0;
    }
    if (cmd === 'usage') {
      const data = await api('/api/vault/usage');
      stdout.write(`plan\t${data.plan && data.plan.code}\n`);
      stdout.write(`fetched\t${data.fetchedBytes}\n`);
      stdout.write(`reserved\t${data.reservedBytes}\n`);
      stdout.write(`storage\t${data.storageUsedBytes}\n`);
      return 0;
    }
    usage(stderr);
    return 2;
  } catch (err) {
    stderr.write(`${err && err.message ? err.message : 'Request failed.'}\n`);
    return err && err.exitCode ? err.exitCode : 3;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { main, parseArgs };
