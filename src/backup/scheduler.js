'use strict';

// Idle-time distributed HF/S3 -> Discord backup scheduler.
// Runs on spokes when HF_BACKUP_ENABLED=1 and BACKUP_CHANNEL_ID is configured.
// Strictly backs off whenever Vault transfers, staging uploads, or low disk
// are active, and paces chunks gently so user uploads never hit Discord 429s.

const fs = require('fs');
const os = require('os');
const { tmpRoot } = require('../tmp');
const { backupFile, DEFAULT_CHUNK_BYTES } = require('./engine');

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function supabaseConfig() {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!url || !key) return null;
  return { url, key };
}

async function sbRequest(cfg, method, pathAndQuery, { body, prefer } = {}) {
  const headers = {
    apikey: cfg.key,
    Authorization: `Bearer ${cfg.key}`,
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${cfg.url}/rest/v1/${pathAndQuery}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${pathAndQuery} failed (${res.status}): ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function hasEnoughDisk(minBytes) {
  if (!(minBytes > 0) || typeof fs.statfsSync !== 'function') return true;
  try {
    const stat = fs.statfsSync(tmpRoot());
    return Number(stat.bavail) * Number(stat.bsize) >= minBytes;
  } catch {
    return true;
  }
}

let lastResetWaitMs = 0;

async function uploadDiscordChunk({ token, channelId, fileName, chunkIndex, totalChunks, buffer, encrypted }) {
  const form = new FormData();
  const partName = `${fileName}.part${String(chunkIndex).padStart(4, '0')}${encrypted ? '.enc' : ''}`;
  form.append('payload_json', JSON.stringify({
    content: `[backup] ${fileName} · chunk ${chunkIndex + 1}/${totalChunks}${encrypted ? ' · aes-256-gcm' : ''}`,
  }));
  form.append('files[0]', new Blob([buffer], { type: 'application/octet-stream' }), partName);
  const res = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bot ${token}` },
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  // Proactively pace against Discord's bucket headers so we avoid triggering 429s.
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  const resetAfterSec = Number(res.headers.get('x-ratelimit-reset-after'));
  if (Number.isFinite(remaining) && remaining <= 0 && Number.isFinite(resetAfterSec) && resetAfterSec > 0) {
    lastResetWaitMs = Math.min(60000, Math.ceil((resetAfterSec + 0.5) * 1000));
  } else {
    lastResetWaitMs = 0;
  }
  if (res.status === 429) {
    const body = await res.json().catch(() => ({}));
    const headerRetry = Number(res.headers.get('retry-after'));
    const bodyRetry = Number(body && body.retry_after);
    const retrySec = Number.isFinite(bodyRetry) && bodyRetry > 0
      ? bodyRetry
      : (Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : 30);
    const err = new Error(`Discord rate limited (429), retry_after=${retrySec}s`);
    err.status = 429;
    err.retryAfterMs = Math.min(5 * 60 * 1000, Math.max(5000, Math.ceil((retrySec + 1) * 1000)));
    throw err;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`Discord backup upload failed (${res.status}): ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const msg = await res.json();
  return { channelId: String(msg.channel_id || channelId), messageId: String(msg.id), botId: process.env.DISCORD_BOT_ID || null };
}

function startBackupScheduler(options = {}) {
  const cfg = supabaseConfig();
  const channelId = String(options.channelId || process.env.BACKUP_CHANNEL_ID || '').trim();
  const botToken = String(options.botToken || process.env.DISCORD_BOT_TOKEN || '').trim();
  const encryptionKey = options.encryptionKey || process.env.BACKUP_ENCRYPTION_KEY || null;
  const workerId = String(options.workerId || process.env.VAULT_WORKER_ID || process.env.NODE_ID || os.hostname());
  const pollMs = options.pollMs || envInt('HF_BACKUP_POLL_MS', 30000);
  const paceMs = options.paceMs || envInt('HF_BACKUP_PACE_MS', 2500);
  const minFreeBytes = options.minFreeBytes || envInt('VAULT_MIN_FREE_BYTES', 5 * 1024 ** 3);
  const chunkSize = options.chunkSize || envInt('HF_BACKUP_CHUNK_BYTES', DEFAULT_CHUNK_BYTES);

  if (!cfg || !channelId || !botToken) {
    console.log('[hf-backup] disabled: missing SUPABASE_URL, BACKUP_CHANNEL_ID, or DISCORD_BOT_TOKEN');
    return null;
  }

  let stopped = false;
  let cooldownUntil = 0;
  let timer = null;
  const stopController = new AbortController();

  function isIdle() {
    if (Date.now() < cooldownUntil) return false;
    if (!hasEnoughDisk(minFreeBytes)) return false;
    try {
      const vaultStats = require('../vault/worker').getVaultWorkerStats();
      if (vaultStats && vaultStats.active > 0) return false;
    } catch { /* ignore */ }
    return true;
  }

  async function seedPendingFromFiles() {
    // Pull permanent HF files not yet in hf_backups; deduplicate by object_key.
    const files = await sbRequest(
      cfg,
      'GET',
      'files?storage=eq.hf&deleted_at=is.null&expires_at=is.null&select=name,account_id,object_key,visibility,size,sha256&order=size.asc&limit=50'
    ).catch(err => {
      console.warn('[hf-backup] seed query failed:', err && err.message);
      return [];
    });
    if (!Array.isArray(files) || !files.length) return;
    const existing = await sbRequest(cfg, 'GET', 'hf_backups?select=file_name,object_key&limit=2000').catch(() => []);
    const hlsRows = await sbRequest(cfg, 'GET', 'discord_hls_segments?select=file_name&limit=5000').catch(() => []);
    const seenNames = new Set((existing || []).map(r => r.file_name));
    const seenKeys = new Set((existing || []).map(r => r.object_key));
    const inDiscordHls = new Set((hlsRows || []).map(r => r.file_name));
    for (const f of files) {
      if (!f || !f.name || !f.object_key || !f.account_id) continue;
      if (seenNames.has(f.name) || seenKeys.has(f.object_key) || inDiscordHls.has(f.name)) continue;
      seenNames.add(f.name);
      seenKeys.add(f.object_key);
      await sbRequest(cfg, 'POST', 'hf_backups', {
        prefer: 'resolution=ignore-duplicates,return=minimal',
        body: {
          file_name: f.name,
          account_id: f.account_id,
          object_key: f.object_key,
          visibility: f.visibility === 'private' ? 'private' : 'public',
          size_bytes: Number(f.size) || 0,
          sha256: f.sha256 || null,
          chunk_size: chunkSize,
          state: 'pending',
          updated_at: Date.now(),
        },
      }).catch(() => {});
    }
  }

  async function tick() {
    if (stopped || !isIdle()) return;
    await seedPendingFromFiles().catch(() => {});
    const claimedRows = await sbRequest(cfg, 'POST', 'rpc/claim_hf_backup', {
      body: { p_worker: workerId, p_lease_ms: 120000, p_max_attempts: 5 },
    }).catch(() => []);
    const job = Array.isArray(claimedRows) ? claimedRows[0] : null;
    if (!job) return;

    const pool = require('../storage').getStorage().hf;
    const account = pool && typeof pool.get === 'function' ? pool.get(job.account_id) : null;
    if (!account) {
      await sbRequest(cfg, 'PATCH', `hf_backups?file_name=eq.${encodeURIComponent(job.file_name)}`, {
        body: { state: 'failed', last_error: `Unknown storage account: ${job.account_id}`, updated_at: Date.now() },
      }).catch(() => {});
      return;
    }

    const existingChunks = await sbRequest(cfg, 'GET', `hf_backup_chunks?file_name=eq.${encodeURIComponent(job.file_name)}&order=chunk_index.asc`).catch(() => []);
    const leaseTimer = setInterval(() => {
      sbRequest(cfg, 'PATCH', `hf_backups?file_name=eq.${encodeURIComponent(job.file_name)}&lease_owner=eq.${encodeURIComponent(workerId)}`, {
        body: { lease_until: Date.now() + 120000, updated_at: Date.now() },
      }).catch(() => {});
    }, 20000);
    if (leaseTimer.unref) leaseTimer.unref();

    try {
      const result = await backupFile({
        file: job,
        existingChunks,
        chunkSize: Number(job.chunk_size) || chunkSize,
        encryptionKey,
        requireEncryption: true,
        paceMs,
        signal: stopController.signal,
        isFileAlive: async () => {
          const rows = await sbRequest(cfg, 'GET', `files?name=eq.${encodeURIComponent(job.file_name)}&select=deleted_at&limit=1`).catch(() => null);
          return !rows || (rows.length > 0 && !rows[0].deleted_at);
        },
        readRange: async (start, end) => {
          const signed = account.signedGetRequest(job.object_key, { range: `bytes=${start}-${end}` });
          const res = await fetch(signed.url, { method: 'GET', headers: signed.headers, signal: AbortSignal.timeout(60000) });
          if (!res.ok) throw new Error(`Storage range read failed (${res.status})`);
          return Buffer.from(await res.arrayBuffer());
        },
        uploadChunk: async (args) => {
          // Verify lease is still ours before hitting Discord.
          const check = await sbRequest(cfg, 'GET', `hf_backups?file_name=eq.${encodeURIComponent(job.file_name)}&select=lease_owner&limit=1`).catch(() => null);
          if (check && check[0] && check[0].lease_owner !== workerId) {
            throw new Error('Lost backup lease before chunk upload.');
          }
          const sent = await uploadDiscordChunk({ token: botToken, channelId, ...args });
          if (lastResetWaitMs > 0) {
            await new Promise(r => { const t = setTimeout(r, lastResetWaitMs); if (t.unref) t.unref(); });
          }
          return sent;
        },
        saveChunk: async (row) => {
          await sbRequest(cfg, 'POST', 'hf_backup_chunks?on_conflict=file_name,chunk_index', {
            prefer: 'resolution=ignore-duplicates,return=minimal',
            body: row,
          });
        },
      });

      const now = Date.now();
      await sbRequest(cfg, 'PATCH', `hf_backups?file_name=eq.${encodeURIComponent(job.file_name)}`, {
        body: {
          state: result.status === 'verified' ? 'verified' : 'skipped',
          chunk_count: result.chunkCount || 0,
          encrypted: Boolean(result.encrypted),
          sha256: result.sha256 || job.sha256 || null,
          verified_at: result.status === 'verified' ? now : null,
          last_error: null,
          updated_at: now,
        },
      });
      console.log(`[hf-backup] ${job.file_name} ${result.status} (${result.uploaded || 0} uploaded, ${result.skipped || 0} skipped)`);
    } catch (err) {
      if (err && err.status === 429) {
        cooldownUntil = Date.now() + (Number(err.retryAfterMs) || 60000);
      }
      const statusCode = err && err.status;
      await sbRequest(cfg, 'PATCH', `hf_backups?file_name=eq.${encodeURIComponent(job.file_name)}`, {
        body: {
          state: statusCode === 413 ? 'failed' : 'pending',
          lease_until: statusCode === 413 ? 0 : (statusCode === 429 ? cooldownUntil : Date.now() + 60000),
          last_error: String(err && err.message || err).slice(0, 400),
          updated_at: Date.now(),
        },
      }).catch(() => {});
      console.warn(`[hf-backup] ${job.file_name} paused: ${err && err.message}`);
    } finally {
      clearInterval(leaseTimer);
    }
  }

  async function loop() {
    while (!stopped) {
      await tick().catch(err => console.warn('[hf-backup] tick error:', err && err.message));
      if (stopped) break;
      await new Promise(resolve => {
        timer = setTimeout(resolve, pollMs);
        if (timer.unref) timer.unref();
      });
    }
  }

  loop();
  console.log(`[hf-backup] idle scheduler started: worker=${workerId} channel=${channelId} paceMs=${paceMs}`);

  return {
    stop() {
      stopped = true;
      stopController.abort();
      if (timer) clearTimeout(timer);
    },
  };
}

module.exports = { startBackupScheduler };
