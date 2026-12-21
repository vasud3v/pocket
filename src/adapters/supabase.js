'use strict';

// Supabase/Postgres metadata adapter. Implements the same function surface as
// src/db.js using PostgREST over fetch, so no additional npm package is needed.
// Selected by setting SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
//
// IMPORTANT: this is metadata only. Byte storage stays in Discord.

const crypto = require('crypto');
const { execFile } = require('child_process');

// Transport selection. Node's fetch (undici) requests relayed through the
// watchman worker still get a Cloudflare managed challenge from the Supabase
// zone when they originate on GitHub runner IPs, even with spoofed headers,
// while curl passes. Production therefore sets SUPABASE_TRANSPORT=curl; any
// environment without a curl binary falls back to fetch permanently.
let curlKnownBad = false;

function requestViaCurl(method, url, prefer, body) {
  const { key } = settings();
  const args = [
    '-sS',
    '--max-time', '20',
    '-X', method,
    '-H', `apikey: ${key}`,
    '-H', `Authorization: Bearer ${key}`,
    '-H', 'Content-Type: application/json',
  ];
  if (prefer) args.push('-H', `Prefer: ${prefer}`);
  if (body !== undefined) args.push('--data-binary', '@-');
  args.push('-w', '\n%{http_code}', url);
  return new Promise((resolve, reject) => {
    const child = execFile('curl', args, { timeout: 25_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const split = String(stdout).lastIndexOf('\n');
      const status = split >= 0 ? Number(String(stdout).slice(split + 1)) : NaN;
      if (!Number.isInteger(status)) return reject(new Error('curl response missing HTTP status'));
      resolve({ status, text: split >= 0 ? String(stdout).slice(0, split) : '' });
    });
    if (body !== undefined) child.stdin.end(JSON.stringify(body));
    else child.stdin.end();
  });
}

function settings() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  return { base: `${url.replace(/\/$/, '')}/rest/v1`, key };
}

function headers(prefer) {
  const { key } = settings();
  const h = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
  if (prefer) h.Prefer = prefer;
  return h;
}

async function request(method, resource, { query, body, prefer } = {}) {
  const { base } = settings();
  const url = `${base}/${resource}${query ? `?${query}` : ''}`;
  let status;
  let text;
  if (process.env.SUPABASE_TRANSPORT === 'curl' && !curlKnownBad) {
    // The relay is a Worker in front of a tunnel: a request can occasionally
    // hang until --max-time and leave curl with no response (seen on
    // 2026-12-21, archive scan died on one 20s timeout out of ~200 queries).
    // Retry the transport-level failure before giving up on the request.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        ({ status, text } = await requestViaCurl(method, url, prefer, body));
        break;
      } catch (err) {
        if (err && err.code === 'ENOENT') { curlKnownBad = true; break; }
        const transient = Boolean(err && (err.killed || err.signal
          || /Command failed|timed out|ETIMEDOUT|ECONNRESET/i.test(String(err.message || ''))));
        if (!transient || attempt === 3) throw err;
        await new Promise(resolve => setTimeout(resolve, 300 * attempt));
      }
    }
  }
  if (status === undefined) {
    const response = await fetch(url, {
      method,
      headers: headers(prefer),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    status = response.status;
    text = await response.text();
  }
  if (status < 200 || status >= 300) throw new Error(`Supabase ${method} ${resource} failed (${status}): ${text.slice(0, 300)}`);
  if (!text) return [];
  try { return JSON.parse(text); } catch { return []; }
}

function q(params = {}) {
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      out.set(key, `(${value.map(v => `"${String(v).replace(/"/g, '')}"`).join(',')})`);
    } else {
      out.set(key, String(value));
    }
  }
  return out.toString();
}

const select = (table, params) => request('GET', table, { query: q(params) });
const insert = (table, row) => request('POST', table, { body: row, prefer: 'return=representation' });
const upsert = (table, row) => request('POST', table, {
  body: row,
  prefer: 'return=representation,resolution=merge-duplicates',
});
const patch = (table, params, row) => request('PATCH', table, { query: q(params), body: row, prefer: 'return=representation' });
const remove = (table, params) => request('DELETE', table, { query: q(params), prefer: 'return=representation' });
const first = async (table, params) => (await select(table, params))[0] || null;

function aliveFilter(now = Date.now()) {
  // PostgREST OR syntax; encoded once by q() via a raw marker below.
  return `or=(expires_at.is.null,expires_at.gt.${now})`;
}

async function rawSelect(table, queryString) {
  return request('GET', table, { query: queryString });
}

/* ---------------- users ---------------- */

async function createUser(username, email, passwordHash, userhash, role = 'user') {
  const rows = await insert('users', {
    username, email, password_hash: passwordHash, userhash, created_at: Date.now(),
    role: role === 'admin' ? 'admin' : 'user',
  });
  return Number(rows[0].id);
}

const findUserByName = username => first('users', { username: `eq.${username}`, limit: 1 });
const findUserByEmail = email => first('users', { email: `eq.${email}`, limit: 1 });
const findUserByHash = userhash => userhash ? first('users', { userhash: `eq.${userhash}`, limit: 1 }) : null;
const findUserById = id => first('users', { id: `eq.${id}`, limit: 1 });

async function setUserRole(userId, role) {
  await patch('users', { id: `eq.${userId}` }, { role: role === 'admin' ? 'admin' : 'user' });
}

async function setPassword(userId, passwordHash) {
  await patch('users', { id: `eq.${userId}` }, { password_hash: passwordHash });
}

/* ---------------- sessions ---------------- */

async function createSession(userId, ttlMs) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + ttlMs;
  await insert('sessions', { token, user_id: userId, expires_at: expiresAt });
  return { token, expiresAt };
}

async function getSession(token) {
  if (!token) return null;
  const row = await first('sessions', { token: `eq.${token}`, limit: 1 });
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) { await destroySession(token); return null; }
  return row;
}

const destroySession = token => remove('sessions', { token: `eq.${token}` });

/* ---------------- API tokens ---------------- */

async function createApiToken({ userId, label, tokenHash, tokenPrefix, createdAt }) {
  const rows = await insert('api_tokens', {
    user_id: userId,
    label: String(label || '').slice(0, 60),
    token_hash: tokenHash,
    token_prefix: tokenPrefix,
    created_at: createdAt || Date.now(),
  });
  return Number(rows[0].id);
}

async function apiTokensByUser(userId) {
  const rows = await select('api_tokens', {
    user_id: `eq.${userId}`,
    select: 'id,label,token_prefix,created_at,last_used_at',
    order: 'created_at.desc',
  });
  return Array.isArray(rows) ? rows : [];
}

const findApiTokenByHash = tokenHash => tokenHash
  ? first('api_tokens', { token_hash: `eq.${tokenHash}`, limit: 1 })
  : null;

async function touchApiToken(id, at) {
  await patch('api_tokens', { id: `eq.${id}` }, { last_used_at: at || Date.now() });
}

async function deleteApiToken(id, userId) {
  const rows = await remove('api_tokens', { id: `eq.${id}`, user_id: `eq.${userId}` });
  return Array.isArray(rows) && rows.length > 0;
}

async function deleteApiTokensForUser(userId) {
  const rows = await remove('api_tokens', { user_id: `eq.${userId}` });
  return Array.isArray(rows) ? rows.length : 0;
}

/* ---------------- files ---------------- */

async function recordFile({
  name, ownerHash, originalName, mime, size, sha256, expiresAt,
  botId, channelId, messageId, attachmentId, cdnUrl, cdnExpiresAt, status = 'ready',
  storage = 'discord', accountId, objectKey,
  previewKey, previewMime, previewStatus, previewUrl,
}) {
  // Idempotent replay after a lost acknowledgement; see src/db.js.
  const row = {
    name,
    owner_hash: ownerHash || null,
    original_name: originalName,
    mime,
    size,
    sha256: sha256 || null,
    uploaded_at: Date.now(),
    expires_at: expiresAt || null,
    bot_id: botId || null,
    channel_id: channelId || null,
    message_id: messageId || null,
    attachment_id: attachmentId || null,
    cdn_url: cdnUrl || null,
    cdn_expires_at: cdnExpiresAt || null,
    status,
  };
  // The three backend columns arrive with the large-upload migration. Sending
  // them only for large rows means a deploy that lands before the SQL migration
  // cannot break ordinary Discord uploads.
  if (storage !== 'discord' || accountId || objectKey) {
    row.storage = storage || 'discord';
    row.account_id = accountId || null;
    row.object_key = objectKey || null;
  }
  // Derivative columns arrive with the transcode migration; send them only
  // when a derivative is actually planned, for the same reason as above.
  if (previewKey || previewMime || previewStatus || previewUrl) {
    row.preview_key = previewKey || null;
    row.preview_mime = previewMime || null;
    row.preview_status = previewStatus || null;
    row.preview_url = previewUrl || null;
  }
  await upsert('files', row);
}

const getFile = name => first('files', { name: `eq.${name}`, limit: 1 });

// Same contract as the SQLite adapter: only hashes computed from stored bytes
// count, and the owner scope prevents cross-account hash probing.
async function findFileBySha256(sha256, ownerHash) {
  if (!/^[a-f0-9]{64}$/.test(String(sha256 || ''))) return null;
  const params = new URLSearchParams({
    sha256: `eq.${sha256}`,
    status: 'eq.ready',
    cdn_url: 'not.is.null',
    or: `(expires_at.is.null,expires_at.gt.${Date.now()})`,
    select: 'name,original_name,size,mime,expires_at',
    order: 'uploaded_at.desc',
    limit: '1',
  });
  if (ownerHash) params.set('owner_hash', `eq.${ownerHash}`);
  else params.set('owner_hash', 'is.null');
  const rows = await rawSelect('files', params.toString());
  return rows[0] || null;
}

async function filesByOwner(ownerHash) {
  return rawSelect('files', `owner_hash=eq.${encodeURIComponent(ownerHash)}&${aliveFilter()}&order=uploaded_at.desc`);
}

// Large-path helpers; same contract as the SQLite adapter.
async function findFileByObjectKey(objectKey) {
  if (!objectKey) return null;
  return first('files', { object_key: `eq.${objectKey}`, limit: 1 });
}

// Derivative lifecycle for one file; only explicitly provided fields are
// written (see src/db.js for the same contract).
async function setFilePreview(name, { previewKey, previewMime, previewUrl, previewSize, previewRenditions, status, originalDropped } = {}) {
  const row = {};
  if (previewKey !== undefined) row.preview_key = previewKey || null;
  if (previewMime !== undefined) row.preview_mime = previewMime || null;
  if (previewUrl !== undefined) row.preview_url = previewUrl || null;
  if (previewSize !== undefined) row.preview_size = Number(previewSize) || 0;
  if (previewRenditions !== undefined) {
    row.preview_renditions = Array.isArray(previewRenditions) ? JSON.stringify(previewRenditions) : (previewRenditions || null);
  }
  if (status !== undefined) row.preview_status = status || null;
  // Only sent when asked for, so a deploy that lands before the SQL migration
  // cannot break ordinary derivative updates.
  if (originalDropped !== undefined) row.original_dropped = Boolean(originalDropped);
  if (!Object.keys(row).length) return;
  await patch('files', { name: `eq.${name}` }, row);
}

// Newest live files, any kind. Contract matches src/db.js: background sweeps
// filter the rows themselves.
async function recentFiles(limit = 20) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 20));
  return rawSelect('files', `${aliveFilter()}&order=uploaded_at.desc&limit=${bounded}`);
}

// Aggregate playback heat (the "most replayed" mountain) per video: 100
// watch-weight buckets over the duration. Same contract as src/db.js.
async function getHeatmap(name) {
  const row = await first('video_heatmap', { name: `eq.${encodeURIComponent(name)}`, limit: 1 });
  if (!row) return null;
  let buckets = row.buckets;
  if (typeof buckets === 'string') {
    try { buckets = JSON.parse(buckets); } catch { buckets = []; }
  }
  if (!Array.isArray(buckets)) buckets = [];
  return {
    name: row.name,
    duration: Number(row.duration) || 0,
    buckets: buckets.map(v => (Number(v) > 0 ? Number(v) : 0)),
    updatedAt: Number(row.updated_at) || 0,
  };
}

async function saveHeatmap(name, { duration = 0, buckets = [], updatedAt = Date.now() } = {}) {
  const list = (Array.isArray(buckets) ? buckets : []).map(v => Math.max(0, Number(v) || 0));
  await upsert('video_heatmap', {
    name,
    duration: Number(duration) || 0,
    buckets: list,
    updated_at: Number(updatedAt) || Date.now(),
  });
}

async function findFilesByPreviewStatus(status, limit = 20) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 20));
  return rawSelect(
    'files',
    `preview_status=eq.${encodeURIComponent(status)}&order=uploaded_at.asc&limit=${bounded}`,
  );
}

/* ---------------- redundant originals ---------------- */

async function findReclaimable(limit = 10) {
  const bounded = Math.max(1, Math.min(50, Number(limit) || 10));
  return rawSelect(
    'files',
    `preview_status=eq.ready&original_dropped=eq.false&storage=eq.hf&preview_key=not.is.null&object_key=not.is.null&reclaim_checked_at=is.null&order=uploaded_at.asc&limit=${bounded}`,
  );
}

async function markReclaimChecked(name, at = Date.now()) {
  await patch('files', { name: `eq.${name}` }, { reclaim_checked_at: at });
}

/* ---------------- durable conversion queue ---------------- */

// Same contract as the SQLite queue in src/db.js: the row is the queue, and a
// lease that stops being renewed is available to the next session.
async function enqueueConversion({ name, plan, size }) {
  const now = Date.now();
  const existing = await first('conversion_jobs', { name: `eq.${name}`, limit: 1 });
  const row = {
    name,
    plan: plan ? JSON.stringify(plan) : null,
    size: Number(size) || 0,
    state: existing && existing.state === 'done' ? 'done' : 'pending',
    lease_until: 0,
    updated_at: now,
  };
  if (existing) await patch('conversion_jobs', { name: `eq.${name}` }, row);
  else await insert('conversion_jobs', { ...row, attempts: 0, created_at: now });
}

async function claimConversion(name, leaseMs = 90 * 1000) {
  const now = Date.now();
  const row = await first('conversion_jobs', { name: `eq.${name}`, limit: 1 });
  if (!row) return false;
  const available = Number(row.lease_until) < now || ['pending', 'interrupted'].includes(row.state);
  if (!available) return false;
  await patch('conversion_jobs', { name: `eq.${name}` }, {
    state: 'running',
    lease_until: now + leaseMs,
    attempts: (Number(row.attempts) || 0) + 1,
    updated_at: now,
  });
  return true;
}

async function heartbeatConversion(name, leaseMs = 90 * 1000) {
  const now = Date.now();
  await patch('conversion_jobs', { name: `eq.${name}` }, { lease_until: now + leaseMs, updated_at: now });
}

async function setConversionState(name, state, patchFields = {}) {
  const now = Date.now();
  const row = { state, updated_at: now };
  if (patchFields.leaseUntil !== undefined) row.lease_until = Number(patchFields.leaseUntil) || 0;
  if (patchFields.checkpoint !== undefined) {
    row.checkpoint = patchFields.checkpoint === null ? null : JSON.stringify(patchFields.checkpoint);
  }
  if (patchFields.lastError !== undefined) {
    row.last_error = patchFields.lastError ? String(patchFields.lastError).slice(0, 500) : null;
  }
  await patch('conversion_jobs', { name: `eq.${name}` }, row);
}

async function saveConversionCheckpoint(name, checkpoint) {
  const now = Date.now();
  await patch('conversion_jobs', { name: `eq.${name}` }, {
    checkpoint: checkpoint ? JSON.stringify(checkpoint) : null,
    updated_at: now,
  });
}

function parseCheckpoint(row) {
  if (!row) return null;
  let checkpoint = null;
  try { checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : null; } catch { checkpoint = null; }
  return { ...row, checkpoint };
}

async function getConversion(name) {
  return parseCheckpoint(await first('conversion_jobs', { name: `eq.${name}`, limit: 1 }));
}

async function dueConversions(limit = 10) {
  const now = Date.now();
  const bounded = Math.max(1, Math.min(50, Number(limit) || 10));
  const rows = await rawSelect(
    'conversion_jobs',
    `or=(state.in.(pending,interrupted),and(state.eq.running,lease_until.lt.${now}))&order=created_at.asc&limit=${bounded}`,
  );
  return (rows || []).map(parseCheckpoint);
}

async function deleteConversion(name) {
  await request('DELETE', 'conversion_jobs', { query: q({ name: `eq.${name}` }) });
}

// PostgREST has no portable GROUP BY aggregate through this thin client, so the
// rows are summed here. Only large-path rows are fetched, which is a small set
// even at hobby scale.
async function storageUsage() {
  const rows = await rawSelect('files', 'select=account_id,size,preview_size&storage=eq.hf&account_id=not.is.null');
  const totals = new Map();
  for (const row of rows) {
    const id = String(row.account_id || '');
    if (!id) continue;
    const entry = totals.get(id) || { account_id: id, bytes: 0, files: 0 };
    entry.bytes += (Number(row.size) || 0) + (Number(row.preview_size) || 0);
    entry.files += 1;
    totals.set(id, entry);
  }
  return [...totals.values()];
}

async function hfBytesForOwner(ownerHash) {
  if (!ownerHash) return 0;
  // Expired rows are deleted by the hourly sweep; not counting them keeps a
  // user from being blocked by files that are already unreachable.
  const rows = await rawSelect(
    'files',
    `select=size,expires_at&storage=eq.hf&owner_hash=eq.${encodeURIComponent(ownerHash)}`
  );
  const now = Date.now();
  return rows.reduce((total, row) => {
    if (row.expires_at && Number(row.expires_at) <= now) return total;
    return total + (Number(row.size) || 0);
  }, 0);
}

async function deleteFilesOwnedBy(names, ownerHash) {
  let removed = 0;
  for (const name of names) {
    const rows = await remove('files', {
      name: `eq.${name}`,
      owner_hash: `eq.${ownerHash}`,
    });
    if (rows.length) {
      removed += rows.length;
      await remove('album_files', { file_name: `eq.${name}` });
      await remove('video_heatmap', { name: `eq.${name}` });
    }
  }
  return removed;
}

async function expiredFiles() {
  return rawSelect('files', `expires_at=lte.${Date.now()}`);
}

async function deleteFileRows(names) {
  if (!names.length) return 0;
  // PostgREST `in` values must be a parenthesised, comma-separated list.
  const values = `(${names.map(n => `"${String(n).replace(/"/g, '')}"`).join(',')})`;
  const rows = await remove('files', { name: `in.${values}` });
  await remove('album_files', { file_name: `in.${values}` });
  await remove('video_heatmap', { name: `in.${values}` });
  return rows.length;
}

const purgeExpiredFiles = async () => deleteFileRows((await expiredFiles()).map(f => f.name));

/* ---------------- albums ---------------- */

async function createAlbum({ short, ownerHash, title, description }) {
  await insert('albums', {
    short, owner_hash: ownerHash || null, title, description: description || '', created_at: Date.now(),
  });
}

const getAlbum = short => first('albums', { short: `eq.${short}`, limit: 1 });

async function setAlbumOwner(short, ownerHash) {
  const rows = await patch('albums', { short: `eq.${short}` }, { owner_hash: ownerHash || null });
  return Array.isArray(rows) ? rows.length : 0;
}

async function deleteAlbum(short) {
  await remove('album_files', { album_short: `eq.${short}` });
  await remove('albums', { short: `eq.${short}` });
}

async function setAlbumMeta(short, title, description) {
  await patch('albums', { short: `eq.${short}` }, { title, description });
}

async function albumFileNames(short) {
  const rows = await rawSelect('album_files', `album_short=eq.${encodeURIComponent(short)}&order=position.asc`);
  return rows.map(r => r.file_name);
}

async function albumFiles(short) {
  const links = await rawSelect(
    'album_files',
    `select=files(*)&album_short=eq.${encodeURIComponent(short)}&order=position.asc`
  );
  const now = Date.now();
  return links
    .map(link => link.files)
    .filter(file => file && (!file.expires_at || Number(file.expires_at) > now));
}

async function setAlbumFiles(short, names) {
  await remove('album_files', { album_short: `eq.${short}` });
  let pos = 0;
  const seen = new Set();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!await getFile(name)) continue;
    await insert('album_files', { album_short: short, file_name: name, position: pos++ });
  }
  return pos;
}

async function addToAlbum(short, names) {
  let added = 0;
  for (const name of names) {
    const existing = await first('album_files', { album_short: `eq.${short}`, file_name: `eq.${name}`, limit: 1 });
    if (existing || !await getFile(name)) continue;
    const rows = await rawSelect('album_files', `album_short=eq.${encodeURIComponent(short)}&order=position.desc&limit=1`);
    await insert('album_files', { album_short: short, file_name: name, position: rows.length ? Number(rows[0].position) + 1 : 0 });
    added++;
  }
  return added;
}

async function removeFromAlbum(short, names) {
  let removed = 0;
  for (const name of names) {
    const rows = await remove('album_files', { album_short: `eq.${short}`, file_name: `eq.${name}` });
    removed += rows.length;
  }
  return removed;
}

async function albumCount(short) {
  const rows = await select('album_files', { album_short: `eq.${short}`, select: 'file_name' });
  return rows.length;
}

const albumsByOwner = ownerHash => rawSelect('albums', `owner_hash=eq.${encodeURIComponent(ownerHash)}&order=created_at.desc`);

/* ---------------- messages ---------------- */

async function addMessage(name, email, body) {
  await insert('messages', { name, email: email || null, body, created_at: Date.now() });
}

/* ---------------- jobs ---------------- */

async function createJob(job) {
  const now = Date.now();
  await insert('upload_jobs', {
    job_id: job.jobId,
    node_id: job.nodeId || 'local',
    staged_path: job.stagedPath,
    owner_hash: job.ownerHash || null,
    original_name: job.originalName,
    mime: job.mime,
    size: job.size,
    expires_at: job.expiresAt || null,
    status: 'queued',
    attempts: 0,
    created_at: now,
    updated_at: now,
    batch_id: job.batchId || null,
    batch_item_index: Number.isInteger(job.batchItemIndex) ? job.batchItemIndex : null,
    sha256: job.sha256 || null,
  });
  return getJob(job.jobId);
}

const getJob = jobId => first('upload_jobs', { job_id: `eq.${jobId}`, limit: 1 });

// Atomic claim provided by the claim_upload_job() RPC in infra/supabase/schema.sql.
async function claimJob() {
  const rows = await request('POST', 'rpc/claim_upload_job', { body: {} });
  return rows[0] || null;
}

async function finishJob(jobId, { name, botId, channelId, error }) {
  const job = await getJob(jobId);
  // A job row can be removed while a worker is finishing; do not crash there.
  if (!job) return null;
  const backoffMs = Math.min(30_000, 1000 * 2 ** Math.max(0, Number(job.attempts) - 1));
  const status = error ? (Number(job.attempts) >= 3 ? 'failed' : 'queued') : 'ready';
  const rows = await patch('upload_jobs', { job_id: `eq.${jobId}` }, {
    status,
    file_name: name || null,
    bot_id: botId || null,
    channel_id: channelId || null,
    last_error: error || null,
    updated_at: Date.now() + (status === 'queued' ? backoffMs : 0),
  });
  return rows[0] || null;
}

async function staleJobs(olderThanMs) {
  return rawSelect('upload_jobs', `status=eq.uploading&updated_at=lte.${Date.now() - olderThanMs}`);
}

async function requeueJob(jobId) {
  await patch('upload_jobs', { job_id: `eq.${jobId}` }, { status: 'queued', updated_at: Date.now() });
}

// Terminal failure for cases where a retry cannot help (missing staged body).
async function failJob(jobId, error) {
  const rows = await patch('upload_jobs', { job_id: `eq.${jobId}` }, {
    status: 'failed',
    last_error: error || 'Upload failed.',
    updated_at: Date.now(),
  });
  return rows[0] || null;
}

async function activeStagedPaths() {
  const rows = await rawSelect('upload_jobs', 'status=in.(queued,uploading)&select=staged_path');
  return rows.map(row => row.staged_path).filter(Boolean);
}

async function jobsByBatch(batchId) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(batchId || ''))) return [];
  return rawSelect(
    'upload_jobs',
    `batch_id=eq.${encodeURIComponent(batchId)}&order=batch_item_index.asc&limit=100`
  );
}

// PostgREST has no GROUP BY, so aggregate a bounded recent window in memory.
async function jobStats(staleAfterMs = 180_000) {
  const rows = await rawSelect(
    'upload_jobs',
    'select=job_id,status,bot_id,batch_id,attempts,created_at,updated_at&order=created_at.desc&limit=1000'
  );
  const cutoff = Date.now() - staleAfterMs;
  const stats = {
    queued: 0, uploading: 0, ready: 0, failed: 0, total: rows.length,
    stale: 0, retried: 0, byBot: [], byBatch: [],
  };
  const bots = new Map();
  const batches = new Map();
  for (const row of rows) {
    const status = String(row.status || '');
    if (Object.prototype.hasOwnProperty.call(stats, status)) stats[status] += 1;
    if (status === 'uploading' && Number(row.updated_at) <= cutoff) stats.stale += 1;
    if (Number(row.attempts) > 1) stats.retried += 1;
    if (row.bot_id) {
      const entry = bots.get(row.bot_id) || { id: row.bot_id, jobs: 0 };
      entry.jobs += 1;
      bots.set(row.bot_id, entry);
    }
    if (row.batch_id) {
      const entry = batches.get(row.batch_id) || { id: row.batch_id, jobs: 0, ready: 0, failed: 0 };
      entry.jobs += 1;
      if (status === 'ready') entry.ready += 1;
      if (status === 'failed') entry.failed += 1;
      batches.set(row.batch_id, entry);
    }
  }
  stats.byBot = [...bots.values()].sort((a, b) => b.jobs - a.jobs).slice(0, 20);
  stats.byBatch = [...batches.values()].slice(0, 20);
  return stats;
}

/* ---------------- nodes ---------------- */

async function upsertNode({
  nodeId, hostname, webUrl, pending = 0, active = 0,
  draining = 0, status = 'up', stagedBytes = 0, stagedFiles = 0,
}) {
  await upsert('nodes', {
    node_id: nodeId,
    hostname: hostname || nodeId,
    web_url: webUrl || '',
    status,
    pending,
    active,
    // Postgres column is boolean; the control plane sends 0/1 for SQLite.
    draining: Boolean(draining),
    staged_bytes: stagedBytes,
    staged_files: stagedFiles,
    last_heartbeat: Date.now(),
  });
  return getNode(nodeId);
}

const getNode = nodeId => first('nodes', { node_id: `eq.${nodeId}`, limit: 1 });
const listNodes = () => rawSelect('nodes', 'order=node_id.asc');

/* ---------------- upload journal ---------------- */

async function addJournal(entry) {
  await insert('upload_journal', {
    job_id: entry.jobId || '',
    file_name: entry.fileName || null,
    stage: entry.stage || 'metadata',
    error: entry.error || null,
    metadata: entry.metadata || null,
    attempts: entry.attempts || 0,
    resolved: false,
    created_at: Date.now(),
  });
}

function unresolvedJournal(olderThanMs = 0) {
  return rawSelect(
    'upload_journal',
    `resolved=eq.false&created_at=lte.${Date.now() - olderThanMs}&order=id.asc`
  );
}

const resolveJournal = id => patch('upload_journal', { id: `eq.${id}` }, { resolved: true });

async function journalStats() {
  const all = await rawSelect('upload_journal', 'resolved=eq.false&select=created_at');
  const cutoff = Date.now() - 60_000;
  return {
    unresolved: all.length,
    due: all.filter(row => Number(row.created_at) <= cutoff).length,
  };
}

/* ---------------- admin (whitelisted generic access) ---------------- */

const ADMIN_TABLES = new Set([
  'users', 'sessions', 'files', 'albums', 'album_files', 'messages',
  'upload_jobs', 'discord_bots', 'nodes', 'upload_journal', 'api_tokens',
]);
const ADMIN_SEARCH = {
  users: ['username', 'email', 'userhash'],
  sessions: ['token'],
  files: ['name', 'original_name', 'owner_hash', 'sha256', 'status'],
  albums: ['short', 'title', 'description', 'owner_hash'],
  album_files: ['album_short', 'file_name'],
  messages: ['name', 'email', 'body'],
  upload_jobs: ['job_id', 'node_id', 'file_name', 'original_name', 'status', 'last_error', 'batch_id'],
  discord_bots: ['bot_id', 'channel_id', 'health'],
  nodes: ['node_id', 'hostname', 'web_url', 'status'],
  upload_journal: ['job_id', 'file_name', 'stage', 'error'],
  api_tokens: ['label', 'token_prefix'],
};
const ADMIN_ORDER = {
  users: 'id', sessions: 'expires_at', files: 'uploaded_at', albums: 'created_at',
  album_files: 'album_short', messages: 'created_at', upload_jobs: 'created_at',
  discord_bots: 'bot_id', nodes: 'node_id', upload_journal: 'id', api_tokens: 'created_at',
};

function adminCheck(table) {
  if (!ADMIN_TABLES.has(table)) throw new Error('Unsupported admin table');
}

function adminFilter(table, options = {}) {
  const clauses = [];
  const params = new URLSearchParams();
  const search = String(options.q || '').replace(/[*%_,()]/g, '').slice(0, 120);
  const columns = ADMIN_SEARCH[table] || [];
  if (search && columns.length) {
    // A search term matches ANY allow-listed column, so the inner expression
    // must be an OR; the outer AND combines it with exact-match filters.
    clauses.push(`or(${columns.map(col => `${col}.ilike.%${search}%`).join(',')})`);
  }
  const where = options.where && typeof options.where === 'object' ? options.where : {};
  for (const [key, value] of Object.entries(where)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) continue;
    clauses.push(value === null || value === undefined ? `${key}.is.null` : `${key}.eq.${value}`);
  }
  // PostgREST requires the whole expression to be wrapped once. Bare
  // `and=foo.eq.1` is parsed as a column named "andfoo" instead of a filter.
  if (clauses.length) params.set('and', `(${clauses.join(',')})`);
  return params;
}

async function adminCount(table, options = {}) {
  adminCheck(table);
  const params = adminFilter(table, options);
  params.set('select', '*');
  const rows = await rawSelect(table, params.toString());
  return rows.length;
}

async function adminQuery(table, options = {}) {
  adminCheck(table);
  const params = adminFilter(table, options);
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);
  params.set('select', '*');
  params.set('order', `${ADMIN_ORDER[table] || 'id'}.desc`);
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  return rawSelect(table, params.toString());
}

async function adminDelete(table, key, value) {
  adminCheck(table);
  if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error('Invalid admin target');
  const rows = await remove(table, { [key]: `eq.${value}` });
  return Array.isArray(rows) && rows.length > 0;
}

async function adminUpdate(table, key, value, patchData) {
  adminCheck(table);
  if (!/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error('Invalid admin target');
  const entries = Object.entries(patchData || {});
  if (!entries.length) return null;
  for (const [field] of entries) {
    if (!/^[a-z_][a-z0-9_]*$/.test(field)) throw new Error('Invalid admin field');
  }
  const rows = await patch(table, { [key]: `eq.${value}` }, Object.fromEntries(entries));
  return Array.isArray(rows) && rows.length > 0;
}

/* ---------------------- Telegram cold archive ---------------------- */
// Same contract as the SQLite adapter in src/db.js. The archive only ever moves
// forward (upsert + patch), so no lock or transaction is needed: two concurrent
// writers would write the same values.

const ARCHIVE_BLOB_PATCHABLE = new Set(['state', 'attempts', 'last_error', 'parts', 'part_size', 'encrypted', 'ladder_state', 'verified_at']);

async function archiveUpsertBlob({ blobId, size, mime = 'application/octet-stream', state = 'pending' }) {
  await upsert('archive_blobs', {
    blob_id: blobId, size: Number(size) || 0, mime, state, created_at: Date.now(),
  });
  return archiveGetBlob(blobId);
}

const archiveGetBlob = blobId => first('archive_blobs', { blob_id: `eq.${blobId}`, limit: 1 });

async function archiveUpsertSource({ name, blobId, storage, sourceRef = null, reachable = 1 }) {
  // PostgREST cannot express COALESCE in a merge, so a crawl that has no blob id
  // simply omits the column: merge-duplicates leaves an existing link intact and a
  // new row still defaults to null.
  const row = {
    name,
    storage,
    source_ref: sourceRef ? JSON.stringify(sourceRef) : null,
    // Postgres column is boolean; callers pass 0/1 for SQLite parity.
    reachable: Boolean(reachable),
    scanned_at: Date.now(),
  };
  if (blobId) row.blob_id = blobId;
  await upsert('archive_sources', row);
  return archiveGetSource(name);
}

const archiveGetSource = name => first('archive_sources', { name: `eq.${name}`, limit: 1 });

async function archiveSetSourceReachable(name, reachable) {
  const rows = await patch('archive_sources', { name: `eq.${name}` }, { reachable: Boolean(reachable) });
  return Array.isArray(rows) ? rows.length : 0;
}

const archiveSourcesFor = blobId => select('archive_sources', { blob_id: `eq.${blobId}`, order: 'name.asc' });

async function archiveSetBlobState(blobId, state, patchData = {}) {
  const row = {};
  for (const [key, value] of Object.entries(patchData || {})) {
    if (!ARCHIVE_BLOB_PATCHABLE.has(key)) continue;
    row[key] = key === 'encrypted' ? Boolean(value) : value;
  }
  if (state) row.state = state;
  if (!Object.keys(row).length) return archiveGetBlob(blobId);
  await patch('archive_blobs', { blob_id: `eq.${blobId}` }, row);
  return archiveGetBlob(blobId);
}

async function archiveRecordPart({ blobId, partNo, channelId, messageId, accessHash = null, size = 0, sha256 = null }) {
  await upsert('archive_parts', {
    blob_id: blobId,
    part_no: Number(partNo),
    channel_id: String(channelId),
    message_id: Number(messageId),
    access_hash: accessHash ? String(accessHash) : null,
    size: Number(size) || 0,
    sha256,
    created_at: Date.now(),
  });
  return archivePartsFor(blobId);
}

async function archiveDeleteParts(blobId) {
  const rows = await remove('archive_parts', { blob_id: `eq.${blobId}` });
  return Array.isArray(rows) ? rows.length : 0;
}

async function archiveDeleteSource(name) {
  const rows = await remove('archive_sources', { name: `eq.${name}` });
  return Array.isArray(rows) ? rows.length : 0;
}

async function archiveDeleteBlob(blobId) {
  await remove('archive_parts', { blob_id: `eq.${blobId}` });
  await remove('archive_renditions', { blob_id: `eq.${blobId}` });
  const rows = await remove('archive_blobs', { blob_id: `eq.${blobId}` });
  return Array.isArray(rows) ? rows.length : 0;
}

const archivePartsFor = blobId => select('archive_parts', { blob_id: `eq.${blobId}`, order: 'part_no.asc' });

function archivePendingBlobs(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  return select('archive_blobs', {
    state: 'in.(pending,failed)', order: 'size.asc', limit: bounded,
  });
}

function archiveVerifiedBlobs(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  return select('archive_blobs', {
    state: 'eq.verified', order: 'verified_at.desc', limit: bounded, select: 'blob_id,size,verified_at',
  });
}

async function archiveUpsertRendition({ blobId, height, codec = 'h264', container = 'mp4', size = 0, partBlob = null, hls = 0 }) {
  await upsert('archive_renditions', {
    blob_id: blobId,
    height: Number(height),
    codec: String(codec),
    container: String(container),
    size: Number(size) || 0,
    part_blob: partBlob || null,
    hls: Boolean(hls),
  });
  return archiveRenditionsFor(blobId);
}

const archiveRenditionsFor = blobId => select('archive_renditions', { blob_id: `eq.${blobId}`, order: 'height.desc' });

// Sources whose bytes have not been hashed yet (orphan crawl, pre-sha256 rows).
function archiveUnresolvedSources(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  // reachable=0 is a provider-confirmed miss (deleted message, removed object);
  // retrying those every session starves the queue.
  return select('archive_sources', {
    blob_id: 'is.null', reachable: 'eq.true', order: 'scanned_at.asc', limit: bounded,
  });
}

// Names of sources the provider already confirmed gone (reachable = 0). The
// scanner uses this to stop re-asserting reachable = 1 on every cycle for
// sources that 404 - otherwise a dead derivative row is re-queued forever.
async function archiveUnreachableSourceNames() {
  const rows = await rawSelect('archive_sources', 'select=name&reachable=eq.false');
  return (rows || []).map(row => row.name);
}

async function archiveStats() {
  // PostgREST cannot GROUP BY, so we count per state and sum client-side. The
  // archive has few states and this runs rarely (status endpoint, reports).
  const states = ['pending', 'staging', 'uploading', 'stored', 'verified', 'failed', 'quarantine'];
  const byState = [];
  for (const state of states) {
    const rows = await rawSelect('archive_blobs', `select=size&state=eq.${encodeURIComponent(state)}`);
    if (!rows.length) continue;
    byState.push({ state, files: rows.length, bytes: rows.reduce((sum, row) => sum + (Number(row.size) || 0), 0) });
  }
  const parts = await rawSelect('archive_parts', 'select=size');
  const sources = await rawSelect('archive_sources', 'select=reachable');
  return {
    byState,
    parts: { parts: parts.length, bytes: parts.reduce((sum, row) => sum + (Number(row.size) || 0), 0) },
    sources: { total: sources.length, reachable: sources.filter(row => row.reachable).length },
  };
}

async function upsertArchiveCursor(scope, cursor) {
  await upsert('archive_cursors', { scope, cursor: String(cursor), updated_at: Date.now() });
  return archiveGetCursor(scope);
}

const archiveGetCursor = scope => first('archive_cursors', { scope: `eq.${scope}`, limit: 1 });

module.exports = {
  getDb: () => null,
  closeDb: async () => {},
  archiveUpsertBlob, archiveGetBlob, archiveUpsertSource, archiveGetSource, archiveSourcesFor,
  archiveSetBlobState, archiveRecordPart, archivePartsFor, archiveDeleteParts, archiveDeleteSource, archiveDeleteBlob, archivePendingBlobs, archiveStats,
  archiveUnresolvedSources, archiveUpsertRendition, archiveRenditionsFor, archiveVerifiedBlobs, archiveSetSourceReachable,
  archiveUnreachableSourceNames,
  // Generic read used by the archive preflight and stats: PostgREST only, so it
  // has no SQLite counterpart and shipped without an export the first time.
  rawSelect,
  upsertArchiveCursor, archiveGetCursor,
  createUser, findUserByName, findUserByEmail, findUserByHash, findUserById, setUserRole, setPassword,
  createSession, getSession, destroySession,
  createApiToken, apiTokensByUser, findApiTokenByHash, touchApiToken, deleteApiToken, deleteApiTokensForUser,
  recordFile, getFile, filesByOwner, deleteFilesOwnedBy, recentFiles,
  findFileByObjectKey, storageUsage, hfBytesForOwner, setFilePreview, findFilesByPreviewStatus,
  getHeatmap, saveHeatmap,
  findReclaimable, markReclaimChecked,
  enqueueConversion, claimConversion, heartbeatConversion, setConversionState,
  saveConversionCheckpoint, getConversion, dueConversions, deleteConversion,
  expiredFiles, deleteFileRows, purgeExpiredFiles,
  createAlbum, getAlbum, deleteAlbum, setAlbumMeta, setAlbumOwner, albumFileNames, albumFiles,
  setAlbumFiles, addToAlbum, removeFromAlbum, albumCount, albumsByOwner,
  addMessage,
  createJob, getJob, claimJob, finishJob, failJob, staleJobs, requeueJob, activeStagedPaths,
  findFileBySha256, jobsByBatch, jobStats,
  upsertNode, getNode, listNodes,
  addJournal, unresolvedJournal, resolveJournal, journalStats,
  adminQuery, adminCount, adminDelete, adminUpdate,
};
