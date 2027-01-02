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
    // 2026-12-21, one 20s timeout out of ~200 queries killed a session job).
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

// Discord-backed HLS segment rows. Reads and writes use request() so the
// production curl transport applies on GitHub runners.
async function listDiscordHlsSegments(fileName, { quality = null, limit = 1000, offset = 0 } = {}) {
  const boundedLimit = Math.max(1, Math.min(1000, Number(limit) || 1000));
  const boundedOffset = Math.max(0, Number(offset) || 0);
  const filters = [`file_name=eq.${encodeURIComponent(fileName)}`];
  if (quality != null) filters.push(`quality=eq.${Number(quality)}`);
  return rawSelect(
    'discord_hls_segments',
    `${filters.join('&')}&order=quality.desc,seg_index.asc&limit=${boundedLimit}&offset=${boundedOffset}`,
  );
}

async function saveDiscordHlsSegment(row) {
  await request('POST', 'discord_hls_segments', {
    body: {
      file_name: row.file_name,
      quality: Number(row.quality),
      seg_index: Number(row.seg_index),
      duration_sec: Number(row.duration_sec) || 0,
      size_bytes: Number(row.size_bytes) || 0,
      bot_id: String(row.bot_id),
      channel_id: String(row.channel_id),
      message_id: String(row.message_id),
      attachment_id: row.attachment_id ? String(row.attachment_id) : null,
      cdn_url: row.cdn_url || null,
      cdn_expires_at: row.cdn_expires_at || null,
      created_at: Number(row.created_at) || Date.now(),
    },
    prefer: 'resolution=merge-duplicates',
  });
  return [];
}

async function getDiscordHlsSegment(fileName, quality, segIndex) {
  return first('discord_hls_segments', {
    file_name: `eq.${fileName}`,
    quality: `eq.${Number(quality)}`,
    seg_index: `eq.${Number(segIndex)}`,
    limit: 1,
  });
}

async function updateDiscordHlsSegment(id, row) {
  const body = {};
  if (row.cdn_url !== undefined) body.cdn_url = row.cdn_url || null;
  if (row.cdn_expires_at !== undefined) body.cdn_expires_at = row.cdn_expires_at || null;
  if (!Object.keys(body).length) return null;
  return patch('discord_hls_segments', { id: `eq.${id}` }, body);
}

// Video subtitles (TinyASR + embedded tracks). All reads/writes go through
// request() so GitHub runner curl transport applies automatically.
async function listSubtitles(fileName) {
  return rawSelect(
    'video_subtitles',
    `file_name=eq.${encodeURIComponent(fileName)}&order=source.desc,lang.asc`,
  );
}

async function getSubtitle(fileName, lang, source = null) {
  const params = {
    file_name: `eq.${fileName}`,
    lang: `eq.${lang}`,
    limit: 1,
  };
  if (source) params.source = `eq.${source}`;
  return first('video_subtitles', params);
}

async function saveSubtitle(row) {
  const now = Date.now();
  const body = {
    file_name: String(row.file_name),
    lang: String(row.lang || 'und'),
    label: String(row.label || row.lang || 'Auto'),
    source: String(row.source || 'tinyasr'),
    status: String(row.status || 'pending'),
    updated_at: Number(row.updated_at) || now,
  };
  if (row.vtt_content !== undefined) body.vtt_content = row.vtt_content;
  if (row.transcript_text !== undefined) body.transcript_text = row.transcript_text;
  if (row.speech_ratio !== undefined) body.speech_ratio = row.speech_ratio;
  if (row.word_count !== undefined) body.word_count = Math.round(Number(row.word_count) || 0);
  if (row.duration_s !== undefined) body.duration_s = Math.round(Number(row.duration_s) || 0);
  if (row.engine_version !== undefined) body.engine_version = row.engine_version;
  if (row.locked_by !== undefined) body.locked_by = row.locked_by;
  if (row.locked_at !== undefined) body.locked_at = row.locked_at;
  if (row.attempts !== undefined) body.attempts = Number(row.attempts) || 0;
  if (row.last_error !== undefined) body.last_error = row.last_error;
  if (row.created_at !== undefined) body.created_at = Number(row.created_at) || now;
  const rows = await request('POST', 'video_subtitles', {
    body,
    query: 'on_conflict=file_name,lang,source',
    prefer: 'resolution=merge-duplicates,return=representation',
  });
  return Array.isArray(rows) ? (rows[0] || null) : rows;
}

async function updateSubtitle(id, row = {}) {
  const body = { updated_at: Date.now() };
  for (const key of [
    'label', 'status', 'vtt_content', 'transcript_text', 'speech_ratio',
    'word_count', 'duration_s', 'engine_version', 'locked_by', 'locked_at',
    'attempts', 'last_error',
  ]) {
    if (row[key] !== undefined) {
      body[key] = (key === 'duration_s' || key === 'word_count' || key === 'attempts')
        ? (row[key] === null ? null : Math.round(Number(row[key]) || 0))
        : row[key];
    }
  }
  const rows = await patch('video_subtitles', { id: `eq.${id}` }, body);
  return Array.isArray(rows) ? (rows[0] || null) : rows;
}

async function deleteSubtitle(fileName, lang = null, source = null) {
  const params = { file_name: `eq.${fileName}` };
  if (lang) params.lang = `eq.${lang}`;
  if (source) params.source = `eq.${source}`;
  const deleted = await remove('video_subtitles', params);
  return Array.isArray(deleted) ? deleted.length : 0;
}

async function claimNextSubtitleJob(workerId, { leaseMs = 10 * 60 * 1000, maxAttempts = 3 } = {}) {
  const now = Date.now();
  const staleBefore = now - leaseMs;
  const candidates = await rawSelect(
    'video_subtitles',
    `attempts=lt.${maxAttempts}&or=(status.eq.pending,and(status.eq.running,locked_at.lt.${staleBefore}))&order=updated_at.asc&limit=10`,
  );
  if (!Array.isArray(candidates) || !candidates.length) return null;
  // Shuffle candidates so hub + all spokes don't all contend on row[0].
  const pool = candidates.slice();
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  for (const job of pool) {
    const updated = await request('PATCH', 'video_subtitles', {
      query: `id=eq.${encodeURIComponent(job.id)}&or=(status.eq.pending,and(status.eq.running,locked_at.lt.${staleBefore}))`,
      body: {
        status: 'running',
        locked_by: String(workerId),
        locked_at: now,
        attempts: (Number(job.attempts) || 0) + 1,
        updated_at: now,
      },
      prefer: 'return=representation',
    });
    if (Array.isArray(updated) && updated[0]) return updated[0];
  }
  return null;
}

async function renewSubtitleLease(id, workerId) {
  const now = Date.now();
  const updated = await request('PATCH', 'video_subtitles', {
    query: `id=eq.${encodeURIComponent(id)}&status=eq.running&locked_by=eq.${encodeURIComponent(workerId)}`,
    body: { locked_at: now, updated_at: now },
    prefer: 'return=representation',
  });
  return Array.isArray(updated) ? updated.length : 0;
}

async function searchSubtitles(query, { ownerHash = null, publicOnly = false, limit = 25 } = {}) {
  const term = String(query || '').trim();
  if (!term) return [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const safeTerm = term.replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
  const tsQuery = safeTerm ? safeTerm.split(/\s+/).filter(Boolean).join(' & ') : '';
  const queryFilter = tsQuery
    ? `search_vec=wfts(simple).${encodeURIComponent(safeTerm)}`
    : `transcript_text=ilike.*${encodeURIComponent(term)}*`;
  const rows = await rawSelect(
    'video_subtitles',
    `select=file_name,lang,label,source,word_count,duration_s,transcript_text,vtt_content,files!inner(original_name,visibility,owner_hash)&status=eq.ready&${queryFilter}&limit=${cap}`,
  );
  if (!Array.isArray(rows)) return [];
  return rows
    .filter(r => {
      const f = r.files || {};
      if (ownerHash) return f.owner_hash === ownerHash;
      if (publicOnly) return (f.visibility || 'public') === 'public';
      return true;
    })
    .map(r => ({
      file_name: r.file_name,
      lang: r.lang,
      label: r.label,
      source: r.source,
      word_count: r.word_count,
      duration_s: r.duration_s,
      transcript_text: r.transcript_text,
      vtt_content: r.vtt_content,
      original_name: r.files ? r.files.original_name : null,
      visibility: r.files ? r.files.visibility : 'public',
    }));
}

function aliveFilter(now = Date.now()) {
  // PostgREST OR syntax; encoded once by q() via a raw marker below.
  return `or=(expires_at.is.null,expires_at.gt.${now})`;
}

async function rawSelect(table, queryString) {
  return request('GET', table, { query: queryString });
}

// PostgREST caps every response at `max-rows` (1000 by default), silently
// truncating a plain GET. Stats and name lists must see every row, so page
// through the table with limit/offset until a short page arrives.
async function rawSelectAll(table, queryString = '', { pageSize = 1000 } = {}) {
  const size = Math.max(1, Math.min(1000, Number(pageSize) || 1000));
  const stripped = String(queryString || '')
    .split('&')
    .filter(part => part && !/^(limit|offset)=/.test(part));
  const rows = [];
  for (let offset = 0; ; offset += size) {
    const pageQuery = [...stripped, `limit=${size}`, `offset=${offset}`].join('&');
    const batch = await rawSelect(table, pageQuery);
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    if (batch.length < size) break;
  }
  return rows;
}

/* ---------------- users ---------------- */

async function createUser(username, email, passwordHash, userhash, role = 'user') {
  const rows = await insert('users', {
    username, email, password_hash: passwordHash, userhash, created_at: Date.now(),
    role: role === 'admin' ? 'admin' : 'user',
  });
  return Number(rows[0].id);
}

function escapeLike(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\*/g, '\\*');
}

async function findUserByName(username) {
  const value = String(username || '').trim();
  if (!value) return null;
  const exact = await first('users', { username: `eq.${value}`, limit: 1 });
  if (exact) return exact;
  const target = value.toLowerCase();
  const rows = await select('users', { username: `ilike.${escapeLike(value)}`, limit: 5 });
  return (Array.isArray(rows) ? rows : []).find(r => String(r.username || '').toLowerCase() === target) || null;
}

async function findUserByEmail(email) {
  const value = String(email || '').trim();
  if (!value) return null;
  const exact = await first('users', { email: `eq.${value}`, limit: 1 });
  if (exact) return exact;
  const target = value.toLowerCase();
  const rows = await select('users', { email: `ilike.${escapeLike(value)}`, limit: 5 });
  return (Array.isArray(rows) ? rows : []).find(r => String(r.email || '').toLowerCase() === target) || null;
}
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
  previewKey, previewMime, previewStatus, previewUrl, visibility, vaultItemId,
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
  // Vault columns arrive with migration 015; send them only for vault writes
  // so an ordinary upload deployed ahead of the migration keeps working.
  if (visibility === 'private' || vaultItemId) {
    row.visibility = visibility === 'private' ? 'private' : 'public';
    row.vault_item_id = vaultItemId || null;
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
  return rawSelectAll(
    'files',
    `owner_hash=eq.${encodeURIComponent(ownerHash)}&${aliveFilter()}&order=uploaded_at.desc,name.asc`
  );
}

// One page of public library files with optional server-side search. Returns
// at most limit+1 rows so the caller can tell whether another page exists.
async function filesByOwnerPage(ownerHash, { limit = 60, offset = 0, q = '' } = {}) {
  const lim = Math.max(1, Math.min(250, Number(limit) || 60));
  const off = Math.max(0, Number(offset) || 0);
  const query = String(q || '').trim().slice(0, 120);
  const now = Date.now();
  const params = {
    owner_hash: `eq.${ownerHash}`,
    vault_item_id: 'is.null',
    deleted_at: 'is.null',
    select: 'name,original_name,mime,size,uploaded_at,preview_status,preview_key,preview_mime,preview_url,preview_renditions,storage,expires_at,status',
    order: 'uploaded_at.desc,name.asc',
    limit: String(lim + 1),
    offset: String(off),
  };
  if (query) {
    const like = `*${escapeLike(query)}*`;
    params.and = `(or(expires_at.is.null,expires_at.gt.${now}),or(original_name.ilike.${like},name.ilike.${like}))`;
  } else {
    params.or = `(expires_at.is.null,expires_at.gt.${now})`;
  }
  return select('files', params);
}

async function libraryStats(ownerHash) {
  try {
    const result = await rpc('library_stats', { p_owner_hash: ownerHash });
    const row = Array.isArray(result) ? result[0] : result;
    return {
      files: Number(row && (row.file_count ?? row.files)) || 0,
      bytes: Number(row && (row.total_bytes ?? row.bytes)) || 0,
    };
  } catch (err) {
    // Older databases without migration 020: fall back to paging size columns.
    if (!/Could not find|PGRST202|does not exist|404/i.test(String(err && err.message || ''))) throw err;
    const rows = await rawSelectAll(
      'files',
      `owner_hash=eq.${encodeURIComponent(ownerHash)}&vault_item_id=is.null&deleted_at=is.null&${aliveFilter()}&select=size&order=name.asc`
    );
    let bytes = 0;
    for (const row of rows) bytes += Number(row.size) || 0;
    return { files: rows.length, bytes };
  }
}

// Per-owner live file count and byte total for the admin Users table.
async function usageByOwner(ownerHashes) {
  const hashes = [...new Set((ownerHashes || []).filter(Boolean).map(String))];
  const out = {};
  for (const hash of hashes) out[hash] = { files: 0, bytes: 0 };
  if (!hashes.length) return out;
  const values = `(${hashes.map(h => `"${h.replace(/"/g, '')}"`).join(',')})`;
  const rows = await rawSelectAll(
    'files',
    `select=owner_hash,size,preview_size&owner_hash=in.${values}&${aliveFilter()}&order=name.asc`
  );
  for (const row of rows) {
    const entry = out[row.owner_hash];
    if (!entry) continue;
    entry.files += 1;
    entry.bytes += (Number(row.size) || 0) + (Number(row.preview_size) || 0);
  }
  return out;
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
  return rawSelect('files', `${aliveFilter()}&or=(visibility.is.null,visibility.eq.public)&deleted_at=is.null&order=uploaded_at.desc&limit=${bounded}`);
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

// HF/Vault files that have never been planned for conversion yet.
// Newest-first + offset pagination prevents old images/small MP4s/already-queued
// rows from starving newly uploaded videos.
async function findFilesNeedingPreview(limit = 100, offset = 0) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  return rawSelect(
    'files',
    `storage=eq.hf&preview_status=is.null&or=(original_dropped.is.null,original_dropped.eq.false)&status=eq.ready&order=uploaded_at.desc&limit=${bounded}&offset=${off}`,
  );
}

/* ---------------- redundant originals ---------------- */

async function listFailedConversions(limit = 50) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
  return rawSelect(
    'files',
    `select=name,original_name,size,account_id,uploaded_at,preview_status&preview_status=eq.failed&order=uploaded_at.desc&limit=${bounded}`,
  );
}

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
function unwrapJson(value) {
  let cur = value;
  for (let i = 0; i < 10 && typeof cur === 'string'; i++) {
    const trimmed = cur.trim();
    if (!trimmed) return null;
    try { cur = JSON.parse(trimmed); } catch { return null; }
  }
  return cur && typeof cur === 'object' ? cur : null;
}

async function enqueueConversion({ name, plan, size }) {
  const now = Date.now();
  const existing = await first('conversion_jobs', { name: `eq.${name}`, limit: 1 });
  const normalizedPlan = unwrapJson(plan);
  const planJson = normalizedPlan ? JSON.stringify(normalizedPlan) : null;
  const bytes = Number(size) || 0;
  if (existing) {
    // A resume sweep can re-enqueue a job another worker already holds.
    // Clearing a live lease or reopening a finished row made the sweep restart
    // running encodes and queue the same file again on every tick.
    const leased = existing.state === 'running' && Number(existing.lease_until) > now;
    const row = { plan: planJson, size: bytes, updated_at: now };
    if (!leased && existing.state !== 'done') {
      row.state = 'pending';
      row.lease_until = 0;
    }
    await patch('conversion_jobs', { name: `eq.${name}` }, row);
    return;
  }
  await insert('conversion_jobs', {
    name, plan: planJson, size: bytes, state: 'pending', lease_until: 0,
    attempts: 0, created_at: now, updated_at: now,
  });
}

async function claimConversion(name, leaseMs = 90 * 1000) {
  const now = Date.now();
  // Single atomic conditional PATCH so two spokes polling simultaneously can
  // never both claim and encode the same conversion job.
  const rows = await patch('conversion_jobs', {
    name: `eq.${name}`,
    or: `(lease_until.lt.${now},state.in.(pending,interrupted))`,
  }, {
    state: 'running',
    lease_until: now + leaseMs,
    updated_at: now,
  });
  if (!Array.isArray(rows) || !rows.length) return false;
  const claimed = rows[0];
  await patch('conversion_jobs', { name: `eq.${name}` }, {
    attempts: (Number(claimed.attempts) || 0) + 1,
  }).catch(() => {});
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
  const checkpoint = unwrapJson(row.checkpoint);
  const plan = unwrapJson(row.plan);
  return { ...row, plan, checkpoint };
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
  const rows = await rawSelectAll('files', 'select=account_id,size,preview_size&storage=eq.hf&account_id=not.is.null&order=name.asc');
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
  const rows = await rawSelectAll(
    'files',
    `select=size,expires_at&storage=eq.hf&owner_hash=eq.${encodeURIComponent(ownerHash)}&order=name.asc`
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
  return rawSelectAll('files', `expires_at=lte.${Date.now()}&order=name.asc`);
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
  const names = await albumFileNames(short);
  await remove('album_files', { album_short: `eq.${short}` });
  await remove('albums', { short: `eq.${short}` });
  await refreshAlbumShared(names);
}

async function setAlbumMeta(short, title, description) {
  await patch('albums', { short: `eq.${short}` }, { title, description });
}

async function albumFileNames(short) {
  const rows = await rawSelectAll('album_files', `album_short=eq.${encodeURIComponent(short)}&order=position.asc,file_name.asc`);
  return rows.map(r => r.file_name);
}

function inFilter(values) {
  return `in.(${values.map(v => `"${String(v).replace(/"/g, '')}"`).join(',')})`;
}

async function albumFiles(short) {
  const links = await rawSelectAll(
    'album_files',
    `select=files(*)&album_short=eq.${encodeURIComponent(short)}&order=position.asc,file_name.asc`
  );
  const now = Date.now();
  return links
    .map(link => link.files)
    .filter(file => {
      if (!file || file.deleted_at) return false;
      if (file.expires_at && Number(file.expires_at) <= now) return false;
      if (file.vault_item_id) return Boolean(file.album_shared);
      const vis = file.visibility == null ? 'public' : file.visibility;
      return vis !== 'private' && vis !== 'internal';
    });
}

// Keeps files.album_shared in sync with actual album membership for vault
// files. Non-vault rows keep album_shared = false.
async function refreshAlbumShared(names) {
  const list = [...new Set((names || []).filter(Boolean))];
  if (!list.length) return;
  const files = await select('files', {
    name: inFilter(list),
    select: 'name,vault_item_id,album_shared',
  });
  const vaultFiles = (files || []).filter(f => f && f.vault_item_id);
  if (!vaultFiles.length) return;
  const links = await rawSelectAll('album_files', `file_name=${inFilter(vaultFiles.map(f => f.name))}&select=file_name`);
  const linked = new Set(links.map(row => row.file_name));
  const itemIds = [...new Set(vaultFiles.map(f => f.vault_item_id))];
  const items = await select('vault_items', {
    id: inFilter(itemIds),
    select: 'id,deleted_at,status',
  });
  const live = new Set((items || [])
    .filter(item => item && !item.deleted_at && item.status !== 'takedown')
    .map(item => item.id));
  const enable = [];
  const disable = [];
  const bumpedItems = new Set();
  for (const file of vaultFiles) {
    const desired = linked.has(file.name) && live.has(file.vault_item_id);
    if (Boolean(file.album_shared) === desired) continue;
    (desired ? enable : disable).push(file.name);
    bumpedItems.add(file.vault_item_id);
  }
  if (enable.length) await patch('files', { name: inFilter(enable) }, { album_shared: true });
  if (disable.length) await patch('files', { name: inFilter(disable) }, { album_shared: false });
  if (bumpedItems.size) {
    await patch('vault_items', { id: inFilter([...bumpedItems]) }, { updated_at: Date.now() });
  }
}

async function albumLinksForFiles(names) {
  const list = [...new Set((names || []).filter(Boolean))];
  if (!list.length) return [];
  const rows = await rawSelectAll(
    'album_files',
    `file_name=${inFilter(list)}&select=file_name,album_short`
  );
  return rows.map(row => ({ file_name: row.file_name, album_short: row.album_short }));
}

async function setAlbumFiles(short, names) {
  const oldNames = await albumFileNames(short);
  await remove('album_files', { album_short: `eq.${short}` });
  let pos = 0;
  const seen = new Set();
  const kept = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!await getFile(name)) continue;
    await insert('album_files', { album_short: short, file_name: name, position: pos++ });
    kept.push(name);
  }
  await refreshAlbumShared([...oldNames, ...kept]);
  return pos;
}

async function addToAlbum(short, names) {
  let added = 0;
  const touched = [];
  for (const name of names) {
    const existing = await first('album_files', { album_short: `eq.${short}`, file_name: `eq.${name}`, limit: 1 });
    if (existing || !await getFile(name)) continue;
    const rows = await rawSelect('album_files', `album_short=eq.${encodeURIComponent(short)}&order=position.desc&limit=1`);
    await insert('album_files', { album_short: short, file_name: name, position: rows.length ? Number(rows[0].position) + 1 : 0 });
    added++;
    touched.push(name);
  }
  await refreshAlbumShared(touched);
  return added;
}

async function removeFromAlbum(short, names) {
  let removed = 0;
  const touched = [];
  for (const name of names) {
    const rows = await remove('album_files', { album_short: `eq.${short}`, file_name: `eq.${name}` });
    if (Array.isArray(rows) && rows.length) touched.push(name);
    removed += Array.isArray(rows) ? rows.length : 0;
  }
  await refreshAlbumShared(touched);
  return removed;
}

async function albumCount(short) {
  const rows = await rawSelectAll(
    'album_files',
    `album_short=eq.${encodeURIComponent(short)}&select=file_name&order=file_name.asc`
  );
  return rows.length;
}

const albumsByOwner = ownerHash => rawSelectAll(
  'albums',
  `owner_hash=eq.${encodeURIComponent(ownerHash)}&order=created_at.desc,short.asc`
);

async function albumCountsByOwner(ownerHash) {
  try {
    const result = await rpc('album_file_counts', { p_owner_hash: ownerHash });
    const rows = Array.isArray(result) ? result : [];
    const out = {};
    for (const row of rows) out[row.short] = Number(row.file_count) || 0;
    return out;
  } catch (err) {
    if (!/Could not find|PGRST202|does not exist|404/i.test(String(err && err.message || ''))) throw err;
    const albums = await select('albums', { owner_hash: `eq.${ownerHash}`, select: 'short' });
    const shorts = (albums || []).map(a => a.short).filter(Boolean);
    const out = {};
    for (const short of shorts) out[short] = 0;
    if (!shorts.length) return out;
    const links = await rawSelectAll(
      'album_files',
      `album_short=${inFilter(shorts)}&select=album_short&order=file_name.asc`
    );
    for (const link of links) {
      if (link && out[link.album_short] !== undefined) out[link.album_short] += 1;
    }
    return out;
  }
}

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

/* ---------------- vault ---------------- */

const rpc = (fn, args) => request('POST', `rpc/${fn}`, { body: args });
const clampLimit = (value, fallback, max = 200) => Math.min(Math.max(Number(value) || fallback, 1), max);

async function vaultPlans() {
  return select('vault_plans', { order: 'monthly_fetch_bytes.asc' });
}

async function vaultMembership(ownerHash) {
  if (!ownerHash) return null;
  return first('vault_memberships', { owner_hash: `eq.${ownerHash}`, limit: 1 });
}

async function vaultSetMembership({
  ownerHash, planCode, status = 'active', periodStart, periodEnd, source = 'admin', grantedBy = null,
}) {
  await upsert('vault_memberships', {
    owner_hash: ownerHash,
    plan_code: planCode,
    status,
    period_start: periodStart,
    period_end: periodEnd,
    source,
    granted_by: grantedBy,
    updated_at: Date.now(),
  });
  return vaultMembership(ownerHash);
}

async function vaultCreateItem({ id, ownerHash, title, sourceKind = 'url', sourceUrl = null, status = 'queued', totalBytes = 0 }) {
  const now = Date.now();
  await insert('vault_items', {
    id,
    owner_hash: ownerHash,
    title,
    source_kind: sourceKind,
    source_url: sourceUrl,
    status,
    total_bytes: totalBytes || 0,
    created_at: now,
    updated_at: now,
  });
  return vaultGetItem(id, ownerHash);
}

async function vaultGetItem(id, ownerHash, { includeDeleted = false } = {}) {
  const params = { id: `eq.${id}`, owner_hash: `eq.${ownerHash}`, limit: 1 };
  if (!includeDeleted) params.deleted_at = 'is.null';
  return first('vault_items', params);
}

async function vaultGetItemLiveBySource(ownerHash, sourceKind, sourceUrl) {
  return first('vault_items', {
    owner_hash: `eq.${ownerHash}`,
    source_kind: `eq.${sourceKind}`,
    source_url: `eq.${sourceUrl}`,
    deleted_at: 'is.null',
    status: 'in.(queued,fetching)',
    limit: 1,
  });
}

async function vaultListItems(ownerHash, { trashed = false, limit = 100, q = '', before = null, since = null } = {}) {
  const params = {
    owner_hash: `eq.${ownerHash}`,
    deleted_at: trashed ? 'not.is.null' : 'is.null',
    order: 'created_at.desc,id.desc',
    limit: clampLimit(limit, 100),
  };
  if (q) {
    const like = '*' + String(q).replace(/[%_,()]/g, ' ').trim() + '*';
    params.or = `(title.ilike.${like},source_url.ilike.${like})`;
  }
  if (before !== null && before !== undefined) params.created_at = `lt.${Number(before)}`;
  if (since !== null && since !== undefined) params.updated_at = `gt.${Number(since)}`;
  return select('vault_items', params);
}

async function vaultUpdateItem(id, ownerHash, patchData = {}) {
  const row = {};
  for (const [key, col] of Object.entries({
    title: 'title', status: 'status', totalBytes: 'total_bytes', deletedAt: 'deleted_at',
    takedownAt: 'takedown_at', takedownReason: 'takedown_reason',
  })) {
    if (patchData[key] !== undefined) row[col] = patchData[key];
  }
  if (Object.keys(row).length) {
    row.updated_at = Date.now();
    await patch('vault_items', { id: `eq.${id}`, owner_hash: `eq.${ownerHash}` }, row);
  }
  return vaultGetItem(id, ownerHash, { includeDeleted: true });
}

async function vaultCreateTransfer(t) {
  const now = Date.now();
  await insert('vault_transfers', {
    id: t.id,
    owner_hash: t.ownerHash,
    item_id: t.itemId,
    kind: t.kind || 'url',
    source_url: t.sourceUrl || null,
    requested_name: t.requestedName || null,
    max_bytes: t.maxBytes,
    reserved_bytes: t.reservedBytes ?? t.maxBytes,
    state: t.state || 'queued',
    period_key: t.periodKey || null,
    idempotency_key: t.idempotencyKey || null,
    created_at: t.createdAt || now,
    updated_at: now,
  });
  return vaultGetTransfer(t.id, t.ownerHash);
}

async function vaultGetTransfer(id, ownerHash) {
  return first('vault_transfers', { id: `eq.${id}`, owner_hash: `eq.${ownerHash}`, limit: 1 });
}

async function vaultGetTransferById(id) {
  return first('vault_transfers', { id: `eq.${id}`, limit: 1 });
}

async function vaultListTransfers(ownerHash, { limit = 50, active = false } = {}) {
  const params = {
    owner_hash: `eq.${ownerHash}`,
    order: 'created_at.desc',
    limit: clampLimit(limit, 50),
  };
  if (active) params.state = 'in.(queued,fetching,uploading,finalizing)';
  return select('vault_transfers', params);
}

async function vaultClaimTransfer(worker, leaseMs) {
  const rows = await rpc('claim_vault_transfer', { p_worker: worker, p_lease_ms: leaseMs });
  return Array.isArray(rows) ? (rows[0] || null) : (rows || null);
}

async function vaultRetryTransfer(id, ownerHash) {
  const row = await vaultGetTransfer(id, ownerHash);
  if (!row) return null;
  if (!['failed', 'cancelled'].includes(row.state)) return row;
  const now = Date.now();
  await patch('vault_transfers', { id: `eq.${id}`, owner_hash: `eq.${ownerHash}` }, {
    state: 'queued',
    attempts: 0,
    next_attempt_at: 0,
    lease_owner: null,
    lease_until: 0,
    cancel_requested: 0,
    error_code: null,
    error_message: null,
    finished_at: null,
    updated_at: now,
  });
  await patch('vault_items', { id: `eq.${row.item_id}`, owner_hash: `eq.${ownerHash}`, status: 'not.in.(ready,takedown)' }, {
    status: 'queued',
    updated_at: now,
  }).catch(() => {});
  return vaultGetTransfer(id, ownerHash);
}

async function vaultHeartbeatTransfer(id, worker, leaseUntil, patchData = {}) {
  const result = await rpc('heartbeat_vault_transfer', {
    p_transfer_id: id,
    p_worker: worker,
    p_lease_ms: Math.max(0, leaseUntil - Date.now()),
    p_bytes_fetched: patchData.bytesFetched === undefined ? null : Math.max(0, Number(patchData.bytesFetched) || 0),
    p_state: patchData.state === undefined ? null : patchData.state,
  });
  const ok = result === true || Number(result) > 0;
  if (ok && patchData.statusNote !== undefined) {
    await patch('vault_transfers', { id: `eq.${id}`, lease_owner: `eq.${worker}` }, { error_message: patchData.statusNote }).catch(() => {});
  }
  return ok;
}

async function vaultCancelTransfer(id, ownerHash) {
  const row = await vaultGetTransfer(id, ownerHash);
  if (!row) return null;
  const now = Date.now();
  const active = ['queued', 'fetching', 'uploading', 'finalizing'].includes(row.state);
  if (active) {
    // fail_vault_transfer releases the usage reservation atomically; then
    // relabel the row as cancelled and zero the amounts so a later worker
    // pass cannot refund twice.
    await rpc('fail_vault_transfer', {
      p_transfer_id: id,
      p_code: 'cancelled',
      p_message: 'Transfer cancelled.',
      p_retry: false,
      p_backoff_ms: 0,
    });
    await patch('vault_transfers', { id: `eq.${id}`, owner_hash: `eq.${ownerHash}` }, {
      cancel_requested: true,
      state: 'cancelled',
      finished_at: now,
      reserved_bytes: 0,
      bytes_fetched: 0,
      updated_at: now,
    });
    await patch('vault_items', { id: `eq.${row.item_id}`, owner_hash: `eq.${ownerHash}` }, {
      status: 'cancelled',
      updated_at: now,
    });
  } else {
    await patch('vault_transfers', { id: `eq.${id}`, owner_hash: `eq.${ownerHash}` }, {
      cancel_requested: true,
      updated_at: now,
    });
  }
  return vaultGetTransfer(id, ownerHash);
}

async function vaultCreateTransferFile(f) {
  const row = {
    id: f.id,
    transfer_id: f.transferId,
    item_id: f.itemId,
    file_name: f.fileName || null,
    original_name: f.originalName,
    mime: f.mime || null,
    size: f.size || 0,
    object_key: f.objectKey || null,
    state: f.state || 'pending',
    created_at: f.createdAt || Date.now(),
  };
  await insert('vault_transfer_files', row);
  return (f.fileName ? await vaultGetTransferFile(f.fileName) : null)
    || first('vault_transfer_files', { id: `eq.${f.id}`, limit: 1 });
}

async function vaultGetTransferFile(fileName) {
  return first('vault_transfer_files', { file_name: `eq.${fileName}`, limit: 1 });
}

async function vaultListTransferFiles(transferId) {
  return select('vault_transfer_files', { transfer_id: `eq.${transferId}`, order: 'created_at.asc' });
}

async function vaultUsage(ownerHash, periodKey) {
  return (await first('vault_usage', {
    owner_hash: `eq.${ownerHash}`, period_key: `eq.${periodKey}`, limit: 1,
  })) || { owner_hash: ownerHash, period_key: periodKey, fetched_bytes: 0, reserved_bytes: 0 };
}

async function vaultReserveUsage(ownerHash, periodKey, amount, limitBytes) {
  const result = await rpc('reserve_vault_bytes', {
    p_owner_hash: ownerHash,
    p_period_key: periodKey,
    p_amount: Math.max(0, Number(amount) || 0),
    p_limit_bytes: limitBytes,
  });
  return result === true || Number(result) > 0;
}

async function vaultEvent(ownerHash, { itemId = null, transferId = null, type, data = {} }) {
  await insert('vault_events', {
    owner_hash: ownerHash,
    item_id: itemId,
    transfer_id: transferId,
    type,
    data: data || {},
    created_at: Date.now(),
  });
}

async function vaultEvents(itemId, limit = 100) {
  const rows = await select('vault_events', {
    item_id: `eq.${itemId}`,
    order: 'id.asc',
    limit: clampLimit(limit, 100, 1000),
  });
  return rows.map(row => {
    let data = row.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = {}; } }
    return { ...row, data: data || {} };
  });
}

async function vaultItemFiles(itemId, ownerHash) {
  return select('files', {
    select: 'name,original_name,mime,size,status,visibility,album_shared',
    owner_hash: `eq.${ownerHash}`,
    vault_item_id: `eq.${itemId}`,
    deleted_at: 'is.null',
    order: 'uploaded_at.asc',
  });
}

async function vaultItemFilesForItems(ownerHash, itemIds) {
  const ids = [...new Set((itemIds || []).filter(Boolean))];
  if (!ids.length) return [];
  return rawSelectAll(
    'files',
    `owner_hash=eq.${encodeURIComponent(ownerHash)}&vault_item_id=${inFilter(ids)}&deleted_at=is.null&select=vault_item_id,name,original_name,mime,size,status,visibility,album_shared&order=uploaded_at.asc,name.asc`
  );
}

async function vaultFinalizeTransfer({
  transferId, fileName, ownerHash, originalName, mime, size, objectKey, accountId, sha256 = null,
}) {
  const transfer = await rpc('finalize_vault_transfer', {
    p_transfer_id: transferId,
    p_file_name: fileName,
    p_original_name: originalName,
    p_mime: mime || null,
    p_size: size || 0,
    p_object_key: objectKey || null,
    p_account_id: accountId || null,
    p_sha256: sha256 || null,
  });
  if (!transfer || transfer.state !== 'done') return null;
  return {
    transfer,
    file: (await getFile(fileName)) || null,
  };
}

async function vaultFailTransfer({ transferId, code, message, retry = false, backoffMs = 0 }) {
  const transfer = await rpc('fail_vault_transfer', {
    p_transfer_id: transferId,
    p_code: code || (retry ? 'retry' : 'failed'),
    p_message: message ? String(message).slice(0, 500) : null,
    p_retry: Boolean(retry),
    p_backoff_ms: Math.max(0, Number(backoffMs) || 0),
  });
  return transfer || null;
}

async function vaultGetTransferByIdempotency(ownerHash, idempotencyKey) {
  if (!idempotencyKey) return null;
  return first('vault_transfers', {
    owner_hash: `eq.${ownerHash}`, idempotency_key: `eq.${idempotencyKey}`, limit: 1,
  });
}

async function vaultGetLiveTransferForItem(itemId) {
  const rows = await select('vault_transfers', {
    item_id: `eq.${itemId}`,
    state: 'in.(queued,fetching,uploading,finalizing)',
    order: 'created_at.desc',
    limit: 1,
  });
  return rows[0] || null;
}

async function vaultStorageBytes(ownerHash) {
  if (!ownerHash) return 0;
  const rows = await rawSelectAll('files',
    `select=size&owner_hash=eq.${encodeURIComponent(ownerHash)}&vault_item_id=not.is.null`);
  return rows.reduce((total, row) => total + (Number(row.size) || 0), 0);
}

async function vaultActiveTransferCount(ownerHash) {
  const rows = await select('vault_transfers', {
    select: 'id',
    owner_hash: `eq.${ownerHash}`,
    state: 'in.(queued,fetching,uploading,finalizing)',
    limit: 500,
  });
  return rows.length;
}

async function vaultEnqueueTransfer({ item, transfer, amount, limitBytes }) {
  const reserved = await vaultReserveUsage(transfer.ownerHash, transfer.periodKey, amount, limitBytes);
  if (!reserved) return { ok: false, reason: 'quota' };
  const now = transfer.createdAt || Date.now();
  try {
    const idem = await vaultGetTransferByIdempotency(transfer.ownerHash, transfer.idempotencyKey);
    if (idem) return { ok: false, reason: 'duplicate_idem' };
    const live = await vaultGetItemLiveBySource(transfer.ownerHash, item.sourceKind || 'url', transfer.sourceUrl);
    if (live) return { ok: false, reason: 'duplicate_live' };
    await insert('vault_items', {
      id: item.id, owner_hash: item.ownerHash, title: item.title,
      source_kind: item.sourceKind || 'url', source_url: item.sourceUrl || null,
      status: item.status || 'queued', total_bytes: item.totalBytes || 0,
      created_at: now, updated_at: now,
    });
    await insert('vault_transfers', {
      id: transfer.id, owner_hash: transfer.ownerHash, item_id: item.id,
      kind: transfer.kind || 'url', source_url: transfer.sourceUrl || null,
      requested_name: transfer.requestedName || null, max_bytes: amount, reserved_bytes: amount,
      state: transfer.state || 'queued', period_key: transfer.periodKey || null,
      idempotency_key: transfer.idempotencyKey || null, created_at: now, updated_at: now,
    });
    return {
      ok: true,
      item: await vaultGetItem(item.id, item.ownerHash),
      transfer: await vaultGetTransfer(transfer.id, transfer.ownerHash),
    };
  } catch (err) {
    const msg = String(err && err.message || '');
    if (/uq_vault_transfer_idem|duplicate key/i.test(msg)) return { ok: false, reason: 'duplicate_idem' };
    if (/uq_vault_item_live_source/.test(msg)) return { ok: false, reason: 'duplicate_live' };
    throw err;
  }
}

async function vaultListItemsSince(ownerHash, { since = 0, afterUpdatedAt = null, afterId = null, limit = 100 } = {}) {
  const params = {
    owner_hash: `eq.${ownerHash}`,
    updated_at: `gt.${Number(since) || 0}`,
    order: 'updated_at.asc,id.asc',
    limit: clampLimit(limit, 100, 500),
  };
  if (afterUpdatedAt !== null && afterUpdatedAt !== undefined) {
    params.and = `(updated_at.gt.${Number(afterUpdatedAt)},or(updated_at.eq.${Number(afterUpdatedAt)},id.gt.${String(afterId || '')}))`;
  }
  return select('vault_items', params);
}

async function vaultFilesForItemAll(itemId, ownerHash) {
  return select('files', {
    vault_item_id: `eq.${itemId}`, owner_hash: `eq.${ownerHash}`,
  });
}

async function vaultPurgeItem(itemId, ownerHash) {
  const item = await first('vault_items', { id: `eq.${itemId}`, owner_hash: `eq.${ownerHash}`, limit: 1 });
  if (!item) return { ok: true, missing: true };
  const files = await vaultFilesForItemAll(itemId, ownerHash);
  const names = files.map(row => row.name).filter(Boolean);
  if (names.length) {
    await remove('album_files', { file_name: inFilter(names) });
    await remove('video_heatmap', { name: inFilter(names) });
  }
  await remove('files', { vault_item_id: `eq.${itemId}`, owner_hash: `eq.${ownerHash}` });
  await remove('vault_transfer_files', { item_id: `eq.${itemId}` });
  await remove('vault_transfers', { item_id: `eq.${itemId}`, owner_hash: `eq.${ownerHash}` });
  await remove('vault_items', { id: `eq.${itemId}`, owner_hash: `eq.${ownerHash}` });
  return { ok: true, files: files.map(row => ({ name: row.name })) };
}

async function vaultTrashItemsOlderThan(cutoff, limit = 100) {
  return select('vault_items', {
    deleted_at: `not.is.null`,
    and: `(deleted_at.lte.${Number(cutoff)})`,
    order: 'deleted_at.asc',
    limit: clampLimit(limit, 100, 500),
  });
}

async function vaultSoftDeleteItem(id, ownerHash) {
  const now = Date.now();
  const files = await vaultFilesForItemAll(id, ownerHash);
  const names = files.map(row => row.name).filter(Boolean);
  const rows = await patch('vault_items', {
    id: `eq.${id}`, owner_hash: `eq.${ownerHash}`, deleted_at: 'is.null',
  }, { deleted_at: now, updated_at: now });
  if (Array.isArray(rows) && rows.length) {
    await patch('files', { vault_item_id: `eq.${id}`, deleted_at: 'is.null' }, { deleted_at: now, album_shared: false });
    if (names.length) await remove('album_files', { file_name: inFilter(names) });
    return true;
  }
  return false;
}

async function vaultRestoreItem(id, ownerHash) {
  const now = Date.now();
  const rows = await patch('vault_items', {
    id: `eq.${id}`, owner_hash: `eq.${ownerHash}`, deleted_at: 'not.is.null',
  }, { deleted_at: null, updated_at: now });
  if (Array.isArray(rows) && rows.length) {
    await patch('files', { vault_item_id: `eq.${id}`, deleted_at: 'not.is.null' }, { deleted_at: null });
    return true;
  }
  return false;
}

async function vaultTakedownItem(id, reason) {
  const now = Date.now();
  await patch('vault_items', { id: `eq.${id}` }, {
    status: 'takedown',
    takedown_at: now,
    takedown_reason: String(reason || '').slice(0, 500),
    updated_at: now,
  });
  await patch('vault_transfers', { item_id: `eq.${id}` }, { cancel_requested: true });
  const files = await select('files', { vault_item_id: `eq.${id}`, select: 'name' });
  const names = (files || []).map(row => row.name).filter(Boolean);
  if (names.length) {
    await remove('album_files', { file_name: inFilter(names) });
    await patch('files', { name: inFilter(names), vault_item_id: `eq.${id}` }, { album_shared: false });
  }
}

async function vaultPublishFilesToAlbum({ ownerHash, albumShort, itemId, fileNames = null, maxFiles = null }) {
  const args = {
    p_owner_hash: ownerHash,
    p_album_short: albumShort,
    p_item_id: itemId,
    p_file_names: fileNames === null || fileNames === undefined ? null : fileNames,
    p_max_files: Number(maxFiles) > 0 ? Number(maxFiles) : null,
  };
  const result = await rpc('publish_vault_files_to_album', args);
  if (Array.isArray(result)) return result[0] || { ok: false, code: 'internal', message: 'Publish failed.' };
  if (typeof result === 'string') {
    try { return JSON.parse(result); } catch { /* fall through */ }
  }
  return result || { ok: false, code: 'internal', message: 'Publish failed.' };
}

async function vaultSetFileVisibility(name, ownerHash, visibility) {
  const next = visibility === 'public' ? 'public' : 'private';
  await patch('files', { name: `eq.${name}`, owner_hash: `eq.${ownerHash}` }, { visibility: next });
  return getFile(name);
}

/* ---------------- admin passkeys (WebAuthn) ---------------- */

function isMissingPasskeyTable(err) {
  return /Could not find|PGRST205|42P01|does not exist|relation.*admin_passkeys/i.test(String((err && err.message) || err || ''));
}

async function listAdminPasskeys() {
  try {
    return await rawSelectAll('admin_passkeys', 'order=created_at.desc');
  } catch (err) {
    if (isMissingPasskeyTable(err)) return [];
    throw err;
  }
}

async function getAdminPasskey(id) {
  try {
    return await first('admin_passkeys', { id: `eq.${id}` });
  } catch (err) {
    if (isMissingPasskeyTable(err)) return null;
    throw err;
  }
}

async function saveAdminPasskey(row) {
  await insert('admin_passkeys', {
    id: String(row.id),
    label: String(row.label || 'Device').slice(0, 60),
    public_key: String(row.public_key),
    counter: Number(row.counter) || 0,
    device_type: row.device_type || null,
    backed_up: Boolean(row.backed_up),
    transports: Array.isArray(row.transports) ? row.transports : [],
    created_by: row.created_by || null,
    created_at: Number(row.created_at) || Date.now(),
    last_used_at: row.last_used_at ? Number(row.last_used_at) : null,
  });
  return getAdminPasskey(row.id);
}

async function updateAdminPasskeyCounter(id, counter, lastUsedAt = Date.now()) {
  return patch('admin_passkeys', { id: `eq.${id}` }, {
    counter: Number(counter) || 0,
    last_used_at: Number(lastUsedAt) || Date.now(),
  });
}

async function deleteAdminPasskey(id) {
  const rows = await remove('admin_passkeys', { id: `eq.${id}` });
  return Array.isArray(rows) ? rows.length : 0;
}

module.exports = {
  getDb: () => null,
  closeDb: async () => {},
  // Generic PostgREST-only reads with no SQLite counterpart.
  rawSelect, rawSelectAll,
  createUser, findUserByName, findUserByEmail, findUserByHash, findUserById, setUserRole, setPassword,
  createSession, getSession, destroySession,
  createApiToken, apiTokensByUser, findApiTokenByHash, touchApiToken, deleteApiToken, deleteApiTokensForUser,
  recordFile, getFile, filesByOwner, filesByOwnerPage, libraryStats, usageByOwner, deleteFilesOwnedBy, recentFiles,
  findFileByObjectKey, storageUsage, hfBytesForOwner, setFilePreview, findFilesByPreviewStatus, findFilesNeedingPreview,
  listDiscordHlsSegments, saveDiscordHlsSegment, getDiscordHlsSegment, updateDiscordHlsSegment,
  listSubtitles, getSubtitle, saveSubtitle, updateSubtitle, deleteSubtitle,
  claimNextSubtitleJob, renewSubtitleLease, searchSubtitles,
  getHeatmap, saveHeatmap,
  findReclaimable, markReclaimChecked, listFailedConversions,
  enqueueConversion, claimConversion, heartbeatConversion, setConversionState,
  saveConversionCheckpoint, getConversion, dueConversions, deleteConversion,
  expiredFiles, deleteFileRows, purgeExpiredFiles,
  createAlbum, getAlbum, deleteAlbum, setAlbumMeta, setAlbumOwner, albumFileNames, albumFiles,
  setAlbumFiles, addToAlbum, removeFromAlbum, albumCount, albumsByOwner, albumCountsByOwner,
  albumLinksForFiles, refreshAlbumShared,
  addMessage,
  createJob, getJob, claimJob, finishJob, failJob, staleJobs, requeueJob, activeStagedPaths,
  findFileBySha256, jobsByBatch, jobStats,
  upsertNode, getNode, listNodes,
  addJournal, unresolvedJournal, resolveJournal, journalStats,
  vaultPlans, vaultMembership, vaultSetMembership, vaultCreateItem, vaultGetItem,
  vaultGetItemLiveBySource, vaultListItems, vaultUpdateItem,
  vaultItemFilesForItems,
  vaultCreateTransfer, vaultGetTransfer, vaultGetTransferById, vaultListTransfers,
  vaultClaimTransfer, vaultHeartbeatTransfer, vaultRetryTransfer, vaultCancelTransfer,
  vaultCreateTransferFile, vaultGetTransferFile, vaultListTransferFiles,
  vaultUsage, vaultReserveUsage, vaultEvent, vaultEvents, vaultItemFiles,
  vaultFinalizeTransfer, vaultFailTransfer, vaultSoftDeleteItem, vaultRestoreItem, vaultTakedownItem,
  vaultPublishFilesToAlbum,
  vaultGetTransferByIdempotency, vaultGetLiveTransferForItem, vaultStorageBytes, vaultActiveTransferCount,
  vaultEnqueueTransfer, vaultListItemsSince, vaultFilesForItemAll, vaultPurgeItem, vaultTrashItemsOlderThan,
  vaultSetFileVisibility,
  listAdminPasskeys, getAdminPasskey, saveAdminPasskey, updateAdminPasskeyCounter, deleteAdminPasskey,
  adminQuery, adminCount, adminDelete, adminUpdate,
};
