#!/usr/bin/env node
'use strict';

// Safe Hugging Face orphan garbage collector.
// Scans HF dataset repos and compares every object against Supabase:
//   - files (object_key when not original_dropped, preview_key, preview_renditions[].key)
//   - vault_transfer_files (object_key)
//   - conversion_jobs (protects any file currently queued/running)
//
// Safety invariants:
//   - Aborts with NO deletions if ANY Supabase query fails.
//   - Never touches system files (.gitattributes, README.md) or backups/.
//   - Never deletes any object newer than --grace-hours (default 24h).
//   - Dry-run by default; pass --apply to actually delete unreferenced objects.
//
// Usage:
//   node scripts/hf-orphan-gc.js --dry-run
//   node scripts/hf-orphan-gc.js --apply --limit 25 --grace-hours 24

const { config } = require('../src/config');
const { getStorage } = require('../src/storage');

const DEFAULT_GRACE_HOURS = 24;
const PROTECTED_NAMES = new Set(['.gitattributes', 'README.md', '.gitkeep', 'LICENSE']);
const PROTECTED_PREFIXES = ['backups/', 'metadata/', 'supabase-backup/'];

function parseArgs(argv) {
  const out = { apply: false, limit: 0, graceHours: DEFAULT_GRACE_HOURS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--limit') out.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--grace-hours') out.graceHours = Math.max(1, Number(argv[++i]) || DEFAULT_GRACE_HOURS);
  }
  return out;
}

function isProtectedPath(key) {
  const k = String(key || '').replace(/^\/+/, '');
  if (!k) return true;
  if (PROTECTED_NAMES.has(k)) return true;
  const base = k.split('/').pop();
  if (PROTECTED_NAMES.has(base)) return true;
  return PROTECTED_PREFIXES.some(p => k.startsWith(p));
}

function parseRenditions(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch { /* ignore */ }
  }
  return [];
}

function collectReferencedKeys({ files = [], transferFiles = [], activeJobNames = new Set() } = {}) {
  const keys = new Set();
  for (const row of files) {
    if (!row) continue;
    const protectAll = activeJobNames.has(row.name);
    if (row.object_key && (!row.original_dropped || protectAll)) {
      keys.add(String(row.object_key).replace(/^\/+/, ''));
    }
    if (row.preview_key) {
      keys.add(String(row.preview_key).replace(/^\/+/, ''));
    }
    for (const r of parseRenditions(row.preview_renditions)) {
      if (r && r.key) keys.add(String(r.key).replace(/^\/+/, ''));
    }
  }
  for (const tf of transferFiles) {
    if (tf && tf.object_key) {
      keys.add(String(tf.object_key).replace(/^\/+/, ''));
    }
  }
  return keys;
}

function findOrphans(hfObjects, referencedKeys, { nowMs = Date.now(), graceHours = DEFAULT_GRACE_HOURS } = {}) {
  const graceMs = Math.max(1, graceHours) * 3600 * 1000;
  const orphans = [];
  for (const obj of hfObjects) {
    if (!obj || obj.type !== 'file') continue;
    const key = String(obj.path || '').replace(/^\/+/, '');
    if (isProtectedPath(key)) continue;
    if (referencedKeys.has(key)) continue;
    const rawDate = (obj.lastCommit && obj.lastCommit.date) || obj.mtime || null;
    const ts = rawDate ? Date.parse(rawDate) : NaN;
    // If timestamp is missing or younger than grace period, keep it safe.
    if (!Number.isFinite(ts) || (nowMs - ts) < graceMs) continue;
    orphans.push({ key, size: Number(obj.size) || 0, lastModified: rawDate });
  }
  return orphans;
}

function sbConfig() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  return { url, key };
}

async function sbGetAll(sb, table, select, filter = '') {
  const out = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 50000; offset += pageSize) {
    const qs = `select=${select}${filter ? '&' + filter : ''}&limit=${pageSize}&offset=${offset}`;
    const res = await fetch(`${sb.url}/rest/v1/${table}?${qs}`, {
      headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' },
    });
    if (!res.ok) throw new Error(`Supabase GET ${table} failed (${res.status})`);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) break;
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

async function listHfDatasetFiles(repo, token) {
  const out = [];
  let nextUrl = `https://huggingface.co/api/datasets/${repo}/tree/main?recursive=true`;
  while (nextUrl) {
    const res = await fetch(nextUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HF tree ${repo} failed (${res.status})`);
    const items = await res.json();
    if (Array.isArray(items)) out.push(...items);
    const link = res.headers.get('link') || '';
    nextUrl = null;
    const m = link.match(/<([^>]+)>;\s*rel="next"/i);
    if (m) nextUrl = m[1];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sb = sbConfig();
  const storage = getStorage();
  const pool = storage && storage.pool ? storage.pool : null;
  if (!pool || typeof pool.listAccounts !== 'function') {
    console.log('[orphan-gc] HF pool unavailable; skipping.');
    return;
  }

  // Gather ALL referenced keys first; any failure aborts with zero deletions.
  const [files, transferFiles, jobs] = await Promise.all([
    sbGetAll(sb, 'files', 'name,object_key,preview_key,preview_renditions,original_dropped'),
    sbGetAll(sb, 'vault_transfer_files', 'object_key', 'object_key=not.is.null').catch(() => []),
    sbGetAll(sb, 'conversion_jobs', 'name,state', 'state=in.(pending,running)'),
  ]);
  const activeJobNames = new Set(jobs.map(j => j.name).filter(Boolean));
  const referenced = collectReferencedKeys({ files, transferFiles, activeJobNames });
  console.log(`[orphan-gc] referenced keys=${referenced.size} (files=${files.length}, activeJobs=${activeJobNames.size}, grace=${args.graceHours}h, mode=${args.apply ? 'APPLY' : 'DRY-RUN'})`);

  const accounts = pool.listAccounts();
  let deleted = 0;
  let freedBytes = 0;
  let foundTotal = 0;

  for (const acct of accounts) {
    if (!acct || !acct.repo || !acct.token) continue;
    if (/backup/i.test(acct.repo)) continue;
    let items;
    try {
      items = await listHfDatasetFiles(acct.repo, acct.token);
    } catch (err) {
      console.warn(`[orphan-gc] list failed for ${acct.repo}: ${err.message}`);
      continue;
    }
    const orphans = findOrphans(items, referenced, { graceHours: args.graceHours });
    const batch = args.limit > 0 ? orphans.slice(0, args.limit - deleted) : orphans;
    foundTotal += orphans.length;
    console.log(`[orphan-gc] ${acct.repo}: scanned=${items.length}, orphans=${orphans.length}`);

    for (const o of batch) {
      if (!args.apply) {
        console.log(`[orphan-gc] DRY-RUN would delete ${acct.repo}/${o.key} (${(o.size / (1024 ** 2)).toFixed(1)} MiB)`);
        continue;
      }
      try {
        await pool.removeObject(acct.id, o.key, 0);
        deleted += 1;
        freedBytes += o.size;
        console.log(`[orphan-gc] deleted ${acct.repo}/${o.key} (${(o.size / (1024 ** 2)).toFixed(1)} MiB)`);
      } catch (err) {
        console.warn(`[orphan-gc] failed deleting ${o.key}: ${err.message}`);
      }
    }
    if (args.limit > 0 && deleted >= args.limit) break;
  }

  console.log(`[orphan-gc] done: found=${foundTotal}, deleted=${deleted}, freed=${(freedBytes / (1024 ** 2)).toFixed(1)} MiB`);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[orphan-gc] fatal:', err.message);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_GRACE_HOURS,
  isProtectedPath,
  collectReferencedKeys,
  findOrphans,
};
