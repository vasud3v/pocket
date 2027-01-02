'use strict';

// In-process vault worker (Task 1.5, Task 3.4). Runs inside the existing hub
// when VAULT_WORKER_ENABLED=1: claim a transfer, fetch through the SSRF-guarded
// source, upload in parallel multipart parts, then finalize the private file.
// Also sweeps expired trash.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { tmpRoot } = require('../tmp');
const { openVaultSource, extensionOf } = require('./fetch');
const { openMagnetSource, isMagnetUrl, isTorrentUrl, parseMagnet } = require('./magnet');
const { openAria2Source, hasAria2 } = require('./aria2');
const { openLibtorrentSource, hasLibtorrent } = require('./libtorrent');
const { scrapeSwarmHealth } = require('./trackerScrape');
const { shouldAttemptLocalRepair, repairVideoFile } = require('./repair');

let activeWorkerStats = {
  enabled: false,
  workerId: null,
  engine: null,
  concurrency: 0,
  active: 0,
  sweepEnabled: false,
  claimDelayMs: 0,
};

function vaultTempDir() {
  const dir = process.env.VAULT_TEMP_DIR || tmpRoot();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

function getVaultWorkerStats() {
  let freeDiskBytes = null;
  if (typeof fs.statfsSync === 'function') {
    try {
      const stat = fs.statfsSync(vaultTempDir());
      const free = Number(stat.bavail) * Number(stat.bsize);
      if (Number.isFinite(free)) freeDiskBytes = free;
    } catch { /* ignore */ }
  }
  return { ...activeWorkerStats, freeDiskBytes };
}

function selectTorrentOpener(deps = {}) {
  if (deps.openMagnet) return deps.openMagnet;
  const engine = String(process.env.VAULT_TORRENT_ENGINE || 'auto').toLowerCase();
  if (engine === 'libtorrent' || (engine === 'auto' && hasLibtorrent())) return openLibtorrentSource;
  if (engine === 'aria2' || (engine === 'auto' && hasAria2())) return openAria2Source;
  return openMagnetSource;
}
const { createVaultUploader } = require('./upload');
const { classifyError, VaultError } = require('./errors');
const queue = require('./queue');

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function backend() { return require('../dbAdapter'); }

// Uploads need the HF pool (createMultipart plus per-account presign/complete).
// Callers often pass the storage facade, which exposes the pool as `.hf` or
// `.hfPool()`, so unwrap it here instead of failing with "needs a storage pool".
function resolveUploadStorage(storage) {
  const candidate = storage || require('../storage').getStorage();
  if (candidate && typeof candidate.createMultipart === 'function') return candidate;
  const pool = (candidate && candidate.hf) || (candidate && typeof candidate.hfPool === 'function' ? candidate.hfPool() : null);
  return pool && typeof pool.createMultipart === 'function' ? pool : candidate;
}

function makeFileName(ext) {
  const cleanExt = /^\.[a-z0-9]{1,10}$/i.test(ext || '') ? ext.toLowerCase() : '';
  return crypto.randomBytes(4).toString('hex') + cleanExt;
}

async function uniqueFileName(db, ext) {
  for (let i = 0; i < 10; i++) {
    const name = makeFileName(ext);
    const existing = await db.getFile(name);
    if (!existing) return name;
  }
  return makeFileName(ext);
}

async function removeStoredObject(storage, fileRow) {
  if (!fileRow) return true;
  if (fileRow.storage === 'discord') {
    if (storage && typeof storage.remove === 'function') {
      try {
        await storage.remove(fileRow);
        return true;
      } catch (err) {
        console.warn('[vault] discord remove failed:', err && err.message);
        return false;
      }
    }
    return true;
  }
  if (fileRow.storage !== 'hf' || !fileRow.object_key) return true;
  const hf = storage && (storage.hf || (typeof storage.hfPool === 'function' ? storage.hfPool() : null));
  if (!hf || typeof hf.removeObject !== 'function') return false;
  try {
    await hf.removeObject(fileRow.account_id, fileRow.object_key, Number(fileRow.size) || 0);
    return true;
  } catch (err) {
    const status = Number(err && err.status);
    if (status === 404 || (err && err.code === 'NoSuchKey')) return true;
    console.warn('[vault] object remove failed:', err && err.message);
    return false;
  }
}

// Removes trashed items past the retention window: object first, then rows.
async function purgeExpiredTrash({ db, storage, now = Date.now(), trashDays = envInt('VAULT_TRASH_DAYS', 30), limit = 100 } = {}) {
  const cutoff = now - trashDays * 24 * 60 * 60 * 1000;
  const items = await db.vaultTrashItemsOlderThan(cutoff, limit);
  let purged = 0;
  let kept = 0;
  for (const item of items) {
    const files = await db.vaultFilesForItemAll(item.id, item.owner_hash);
    let ok = true;
    for (const file of files) {
      if ((file.storage === 'hf' && file.object_key) || (file.storage === 'discord' && file.message_id)) {
        const removed = await removeStoredObject(storage, file);
        if (!removed) ok = false;
      }
    }
    if (!ok) { kept += 1; continue; }
    try {
      await db.vaultPurgeItem(item.id, item.owner_hash);
      await invalidatePurgedFiles(files);
      purged += 1;
    } catch (err) {
      kept += 1;
      console.warn('[vault] purge failed for item', item.id, err && err.message);
    }
  }
  return { purged, kept };
}

async function invalidatePurgedFiles(files) {
  let mediaCache = null;
  try { mediaCache = require('../mediaCache'); } catch { /* optional */ }
  let storyboard = null;
  try { storyboard = require('../storyboard'); } catch { /* optional */ }
  for (const file of files || []) {
    if (!file || !file.name) continue;
    if (mediaCache && typeof mediaCache.invalidate === 'function') {
      await Promise.resolve(mediaCache.invalidate(file.name, { purge: true, row: file })).catch(() => {});
    }
    if (storyboard && typeof storyboard.forget === 'function') {
      await Promise.resolve(storyboard.forget(file.name)).catch(() => {});
    }
  }
}

// Account deletion: cancel live transfers, purge every vault item and object.
// Idempotent: a second run finds nothing to do.
async function purgeAccount({ db, storage, ownerHash } = {}) {
  if (!ownerHash) return { cancelled: 0, purged: 0, failed: 0 };
  const active = await db.vaultListTransfers(ownerHash, { active: true, limit: 200 });
  for (const t of active) {
    try { await db.vaultCancelTransfer(t.id, ownerHash); } catch { /* keep going */ }
  }
  let purged = 0;
  let failed = 0;
  for (let page = 0; page < 10000; page++) {
    const items = await db.vaultListItems(ownerHash, { trashed: true, limit: 200 });
    if (!items.length) break;
    let progressed = false;
    for (const item of items) {
      const files = await db.vaultFilesForItemAll(item.id, ownerHash);
      let ok = true;
      for (const file of files) {
        if ((file.storage === 'hf' && file.object_key) || file.storage === 'discord') {
          const removed = await removeStoredObject(storage, file);
          if (!removed) ok = false;
        }
      }
      if (!ok) { failed += 1; continue; }
      await db.vaultPurgeItem(item.id, ownerHash);
      await invalidatePurgedFiles(files);
      purged += 1;
      progressed = true;
    }
    if (!progressed) break;
  }
  // Live (non-trashed) items too.
  for (let page = 0; page < 10000; page++) {
    const items = await db.vaultListItems(ownerHash, { trashed: false, limit: 200 });
    if (!items.length) break;
    let progressed = false;
    for (const item of items) {
      const files = await db.vaultFilesForItemAll(item.id, ownerHash);
      let ok = true;
      for (const file of files) {
        if ((file.storage === 'hf' && file.object_key) || file.storage === 'discord') {
          const removed = await removeStoredObject(storage, file);
          if (!removed) ok = false;
        }
      }
      if (!ok) { failed += 1; continue; }
      await db.vaultPurgeItem(item.id, ownerHash);
      await invalidatePurgedFiles(files);
      purged += 1;
      progressed = true;
    }
    if (!progressed) break;
  }
  return { cancelled: active.length, purged, failed };
}

// Parallel producer-consumer pipeline: up to `concurrency` workers fetch HTTP
// byte ranges and upload S3 multipart parts simultaneously, while tracking true
// uploaded byte progress (only counting bytes that have landed in storage).
async function pumpRanged(source, uploader, partSize, onBytes, concurrency = 8) {
  let offset = 0;
  let nextPart = 1;
  let bytesDone = 0;
  const tasks = [];

  if (source.first && source.first.length) {
    const firstBytes = source.first;
    const firstPart = nextPart++;
    offset = firstBytes.length;
    tasks.push(
      uploader.putRange(firstPart, firstBytes).then(() => {
        bytesDone += firstBytes.length;
        if (onBytes) onBytes(bytesDone);
      })
    );
  }

  const ranges = [];
  while (offset < source.totalSize) {
    const start = offset;
    const end = Math.min(offset + partSize - 1, source.totalSize - 1);
    ranges.push({ partNumber: nextPart++, start, end });
    offset = end + 1;
  }

  const workersCount = Math.max(1, Math.min(16, Number(concurrency) || 8, ranges.length || 1));
  let cursor = 0;
  let fatal = null;
  const runWorker = async () => {
    while (!fatal) {
      const idx = cursor++;
      if (idx >= ranges.length) break;
      const { partNumber, start, end } = ranges[idx];
      try {
        const buf = await source.fetchRange(start, end);
        if (fatal) break;
        await uploader.putRange(partNumber, buf);
        bytesDone += buf.length;
        if (onBytes) onBytes(bytesDone);
      } catch (err) {
        if (!fatal) fatal = err;
        break;
      }
    }
  };

  if (ranges.length) {
    for (let i = 0; i < workersCount; i++) tasks.push(runWorker());
  }
  await Promise.all(tasks);
  if (fatal) throw fatal;
  return uploader.finish({ totalSize: source.totalSize });
}

async function pumpStream(source, uploader, onBytes) {
  let received = 0;
  for await (const chunk of source.stream) {
    await uploader.write(chunk);
    received += chunk.length;
    if (onBytes) onBytes(received);
  }
  return uploader.finish({ totalSize: source.totalSize });
}

async function tryStoreSmallOnDiscord({ rawStorage, stream, fileName, originalName, mime, maxBytes, onBytes }) {
  if (!rawStorage || typeof rawStorage.upload !== 'function') return null;
  const tmpPath = path.join(vaultTempDir(), `vault-disc-${crypto.randomBytes(6).toString('hex')}${extensionOf(originalName)}`);
  let ws = null;
  let size = 0;
  try {
    ws = fs.createWriteStream(tmpPath);
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > maxBytes) throw new VaultError('too_large', 'Source is larger than Discord limit.');
      if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r));
      if (onBytes) onBytes(size);
    }
    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()));
    });
    ws = null;
    if (size <= 0) throw new VaultError('empty_file', 'The source returned an empty file.');
    const stored = await rawStorage.upload({
      filePath: tmpPath,
      originalName,
      mime: mime || 'application/octet-stream',
      size,
      name: fileName,
    });
    return { stored, size };
  } finally {
    if (ws) { try { ws.destroy(); } catch { /* ignore */ } }
    try { fs.rmSync(tmpPath, { force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
  }
}

// Processes one claimed transfer end to end. Always settles through the queue.
async function processTransfer(transfer, deps = {}) {
  const db = deps.db || backend();
  const rawStorage = deps.storage || (deps.getStorage ? deps.getStorage() : null) || require('../storage').getStorage();
  const storage = resolveUploadStorage(rawStorage);
  const { config: appConfig } = require('../config');
  const discordMaxBytes = Number(appConfig && appConfig.maxFileSize) || 20 * 1024 * 1024;
  const allowDiscordSmall = process.env.VAULT_DISCORD_SMALL !== '0'
    && rawStorage && typeof rawStorage.upload === 'function'
    && (!appConfig || !appConfig.discord || appConfig.discord.transport !== 'mock');
  const workerId = deps.workerId || transfer.lease_owner || 'worker';
  const leaseMs = deps.leaseMs || envInt('VAULT_LEASE_MS', 120000);
  const maxAttempts = deps.maxAttempts || envInt('VAULT_MAX_ATTEMPTS', 3);
  const partSize = deps.partSize || envInt('VAULT_PART_SIZE_MB', 32) * 1024 * 1024;
  const rangeConcurrency = deps.rangeConcurrency || envInt('VAULT_RANGE_CONCURRENCY', 8);
  const partConcurrency = deps.partConcurrency || envInt('VAULT_PART_CONCURRENCY', 16);
  const totalMs = deps.totalMs || envInt('VAULT_FETCH_TOTAL_MS', 60 * 60 * 1000);
  const idleMs = deps.idleMs || envInt('VAULT_FETCH_IDLE_MS', 30000);
  const signal = deps.signal;
  const transferId = transfer.id;
  // Local AbortController linked to caller signal + heartbeat lease/cancel loss
  // so cancelling a transfer kills WebTorrent / HTTP sockets immediately.
  const cancelController = new AbortController();
  const linkAbort = () => cancelController.abort();
  if (signal) {
    if (signal.aborted) cancelController.abort();
    else signal.addEventListener('abort', linkAbort, { once: true });
  }
  const effectiveSignal = cancelController.signal;

  let source = null;
  let uploader = null;
  let bytesFetched = 0;
  let currentStatusNote = null;
  let lastLeaseBeat = Date.now();
  const beat = async (patch = {}) => {
    const ok = await db.vaultHeartbeatTransfer(transferId, workerId, Date.now() + leaseMs, patch);
    if (!ok) {
      cancelController.abort();
      throw new VaultError('lease_lost', 'Lost the transfer lease.', { retryable: false });
    }
    lastLeaseBeat = Date.now();
  };
  const onBytes = (n) => {
    bytesFetched = Math.max(bytesFetched, Number(n) || 0);
    if (Date.now() - lastLeaseBeat >= 1000) {
      const patch = { bytesFetched };
      if (currentStatusNote) patch.statusNote = typeof currentStatusNote === 'function' ? currentStatusNote() : currentStatusNote;
      beat(patch).catch(() => {});
    }
  };
  // Poll cancel/lease even while waiting inside WebTorrent metadata lookup.
  const cancelPollMs = Math.max(2000, envInt('VAULT_CANCEL_POLL_MS', 5000));
  let cancelTimer = null;
  const startCancelPoll = () => {
    if (cancelTimer) return;
    cancelTimer = setInterval(() => {
      if (Date.now() - lastLeaseBeat < cancelPollMs - 500) return;
      const patch = { bytesFetched };
      if (currentStatusNote) patch.statusNote = typeof currentStatusNote === 'function' ? currentStatusNote() : currentStatusNote;
      beat(patch).catch(() => { cancelController.abort(); });
    }, cancelPollMs);
    if (cancelTimer.unref) cancelTimer.unref();
  };
  const stopCancelPoll = () => {
    if (cancelTimer) clearInterval(cancelTimer);
    cancelTimer = null;
    if (signal) signal.removeEventListener('abort', linkAbort);
  };

  try {
    if (transfer.cancel_requested) {
      await queue.failTransfer({ transferId, code: 'cancelled', message: 'Transfer cancelled.', retry: false, backoffMs: 0 });
      return { status: 'cancelled' };
    }
    if (Number(transfer.attempts) > maxAttempts) {
      await queue.failTransfer({ transferId, code: 'source_unavailable', message: 'Transfer exceeded its retry limit.', retry: false, backoffMs: 0 });
      return { status: 'failed' };
    }
    const item = await db.vaultGetItem(transfer.item_id, transfer.owner_hash, { includeDeleted: true });
    if (!item || item.deleted_at || item.status === 'takedown') {
      await queue.failTransfer({ transferId, code: 'not_found', message: 'Item was removed.', retry: false, backoffMs: 0 });
      return { status: 'failed' };
    }
    const transferFileId = crypto.randomUUID();
    let sourceOpts = {
      url: transfer.source_url,
      preferredName: transfer.requested_name || null,
      downloadAll: true,
      maxBytes: Number(transfer.max_bytes) || Number.MAX_SAFE_INTEGER,
      partSize,
      concurrency: rangeConcurrency,
      idleMs,
      torrentIdleMs: envInt('VAULT_TORRENT_IDLE_MS', 120000),
      totalMs,
      signal: effectiveSignal,
      resolve: deps.resolve,
      allowPrivate: deps.allowPrivate,
      allowedPorts: deps.allowedPorts,
      onBytes,
    };

const MAX_TORRENT_META_BYTES = 10 * 1024 * 1024;

async function readTorrentBuffer(src) {
  const chunks = [];
  let total = 0;
  if (src.mode === 'ranged') {
    if (src.first && src.first.length) {
      total += src.first.length;
      if (total > MAX_TORRENT_META_BYTES) throw new VaultError('too_large', 'That .torrent file is too large.');
      chunks.push(src.first);
    }
    while (total < src.totalSize) {
      const end = Math.min(total + 1024 * 1024 - 1, src.totalSize - 1);
      const buf = await src.fetchRange(total, end);
      total += buf.length;
      if (total > MAX_TORRENT_META_BYTES) throw new VaultError('too_large', 'That .torrent file is too large.');
      chunks.push(buf);
    }
  } else if (src.stream) {
    for await (const chunk of src.stream) {
      total += chunk.length;
      if (total > MAX_TORRENT_META_BYTES) throw new VaultError('too_large', 'That .torrent file is too large.');
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, total);
}

    // Surface active state immediately (especially for slow servers / magnet
    // metadata lookups) instead of looking stuck on "Waiting".
    await beat({ state: 'fetching', bytesFetched: 0 });
    startCancelPoll();
    const isMagnet = isMagnetUrl(transfer.source_url);
    const openSource = isMagnet
      ? selectTorrentOpener(deps)
      : openVaultSource;
    try {
      source = await openSource(sourceOpts);
    } catch (err) {
      // Automatic fallback chain: libtorrent -> aria2c -> WebTorrent.
      const fatal = !err
        || err.code === 'cancelled'
        || err.code === 'invalid_url'
        || err.code === 'too_large'
        || effectiveSignal.aborted;
      const canFallback = isMagnet && !deps.openMagnet && !fatal;
      let finalErr = err;
      if (canFallback && openSource !== openMagnetSource) {
        if (openSource === openLibtorrentSource && hasAria2()) {
          console.warn(`[vault] libtorrent failed (${err.message}); falling back to aria2c`);
          try {
            source = await openAria2Source(sourceOpts);
            finalErr = null;
          } catch (err2) {
            if (effectiveSignal.aborted || (err2 && (err2.code === 'cancelled' || err2.code === 'too_large'))) throw err2;
            console.warn(`[vault] aria2c failed (${err2.message}); falling back to WebTorrent`);
            try { source = await openMagnetSource(sourceOpts); finalErr = null; } catch (err3) { finalErr = err3; }
          }
        } else {
          console.warn(`[vault] ${openSource === openLibtorrentSource ? 'libtorrent' : 'aria2c'} failed (${err.message}); falling back to WebTorrent`);
          try { source = await openMagnetSource(sourceOpts); finalErr = null; } catch (err3) { finalErr = err3; }
        }
      }
      if (finalErr) {
        // Fast dead-torrent check: if all engines stalled/failed on a magnet,
        // scrape working UDP trackers before retrying blindly.
        if (isMagnet && !deps.openMagnet && finalErr.code === 'source_unavailable' && !effectiveSignal.aborted) {
          try {
            const parsed = parseMagnet(transfer.source_url);
            if (parsed && parsed.hash && /^[a-f0-9]{40}$/i.test(parsed.hash)) {
              const health = await scrapeSwarmHealth(parsed.hash, parsed.trackers);
              if (health.checked >= 2 && health.maxSeeders === 0 && health.maxLeechers === 0) {
                throw new VaultError(
                  'source_unavailable',
                  `No active seeders found (0 seeders, 0 leechers across ${health.checked} working trackers). This torrent appears to be dead.`,
                  { retryable: false },
                );
              }
            }
          } catch (scrapeErr) {
            if (scrapeErr && scrapeErr.retryable === false) throw scrapeErr;
          }
        }
        throw finalErr;
      }
    }
    // Auto-handoff .torrent URLs / application/x-bittorrent responses to aria2/WebTorrent
    // so Vault downloads the actual content instead of the tiny metadata file.
    if (!isMagnet && source && (isTorrentUrl(transfer.source_url) || /^application\/x-bittorrent\b/i.test(String(source.mime || '')))) {
      const metaSrc = source;
      let torrentBuffer;
      try {
        torrentBuffer = await readTorrentBuffer(metaSrc);
      } finally {
        try { metaSrc.close(); } catch { /* ignore */ }
      }
      const openTorrent = selectTorrentOpener(deps);
      try {
        source = await openTorrent({ ...sourceOpts, torrentBuffer });
      } catch (err) {
        const canFallback = openTorrent === openAria2Source
          && !deps.openMagnet
          && err
          && err.code !== 'cancelled'
          && err.code !== 'invalid_url'
          && err.code !== 'too_large'
          && !effectiveSignal.aborted;
        if (!canFallback) throw err;
        console.warn(`[vault] aria2c .torrent failed (${err.message}); falling back to WebTorrent`);
        source = await openMagnetSource({ ...sourceOpts, torrentBuffer });
      }
    }
    const knownTotal = Number(source && source.totalSize);
    if (Number.isFinite(knownTotal) && knownTotal > 0 && typeof db.vaultUpdateItem === 'function') {
      await Promise.resolve(db.vaultUpdateItem(transfer.item_id, transfer.owner_hash, { totalBytes: knownTotal })).catch(() => {});
    }
    if (!(source && source.mode === 'multi')) {
      await beat({ state: 'uploading', bytesFetched: 0 });
    }

    // Multi-file torrent: download, upload, and delete each file sequentially
    // so runner disk usage stays bounded even for huge multi-video packs.
    // On retry / runner rotation, skip files already saved as `ready` under
    // this vault_item so we resume right where the previous runner left off.
    if (source && source.mode === 'multi' && Array.isArray(source.files) && source.files.length) {
      const existingRows = typeof db.vaultFilesForItemAll === 'function'
        ? (await db.vaultFilesForItemAll(transfer.item_id, transfer.owner_hash).catch(() => []))
        : [];
      const existingByKey = new Map();
      const existingByName = new Map();
      for (const row of Array.isArray(existingRows) ? existingRows : []) {
        if (!row || row.deleted_at || row.status !== 'ready') continue;
        const lowerName = String(row.original_name || '').toLowerCase();
        const k = `${lowerName}::${Number(row.size) || 0}`;
        existingByKey.set(k, row);
        // Remuxed/repaired files change size (.ts -> .mp4), so allow matching
        // by original_name when the saved row is already a playable MP4.
        if (lowerName && String(row.mime || '').toLowerCase() === 'video/mp4') {
          existingByName.set(lowerName, row);
        }
      }

      const pendingIndices = [];
      let cumulativeBytes = 0;
      let skippedExisting = 0;
      let lastCompletedFile = null;
      for (let i = 0; i < source.files.length; i++) {
        const entry = source.files[i];
        const originalName = entry.filename || `file-${i + 1}`;
        const lowerName = String(originalName).toLowerCase();
        const k = `${lowerName}::${Number(entry.size) || 0}`;
        const found = existingByKey.get(k) || (shouldAttemptLocalRepair(originalName, entry.mime) ? existingByName.get(lowerName) : null);
        if (found) {
          cumulativeBytes += Number(found.size) || Number(entry.size) || 0;
          lastCompletedFile = found;
          skippedExisting += 1;
        } else {
          pendingIndices.push(i);
        }
      }
      if (skippedExisting > 0) {
        console.log(`[vault] resuming multi-file transfer ${transferId}: skipping ${skippedExisting}/${source.files.length} already-saved file(s)`);
      }

      let finalized = null;
      if (!pendingIndices.length && lastCompletedFile) {
        // All files were already uploaded before the previous runner died;
        // just finalize cleanly using the last saved row.
        try { source.close(); } catch { /* ignore */ }
        try { await beat({ bytesFetched: cumulativeBytes, state: 'finalizing', statusNote: null }); } catch { /* finalize checks cancel */ }
        finalized = await queue.finalizeTransfer({
          transferId,
          worker: workerId,
          fileName: lastCompletedFile.name,
          ownerHash: transfer.owner_hash,
          originalName: lastCompletedFile.original_name || 'vault-file',
          mime: lastCompletedFile.mime || 'application/octet-stream',
          size: Number(lastCompletedFile.size) || 0,
          objectKey: lastCompletedFile.object_key || null,
          accountId: lastCompletedFile.account_id || null,
          sha256: null,
        });
        if (!finalized) {
          await queue.failTransfer({ transferId, code: 'cancelled', message: 'Transfer cancelled.', retry: false, backoffMs: 0 });
          stopCancelPoll();
          return { status: 'cancelled' };
        }
        if (typeof db.vaultUpdateItem === 'function') {
          await Promise.resolve(db.vaultUpdateItem(transfer.item_id, transfer.owner_hash, { totalBytes: cumulativeBytes })).catch(() => {});
        }
        stopCancelPoll();
        return { status: 'done', file: finalized.file, transfer: finalized.transfer };
      }

      const skippedFiles = [];
      let expectedTotalBytes = Number(source.totalSize) || 0;
      let lastFileErr = null;
      for (let p = 0; p < pendingIndices.length; p++) {
        const i = pendingIndices[p];
        if (effectiveSignal.aborted) {
          throw new VaultError('cancelled', 'Transfer cancelled.', { retryable: false });
        }
        const entry = source.files[i];
        const originalName = entry.filename || `file-${i + 1}`;
        const peerInfo = () => {
          const peers = Number(source.numPeers) || 0;
          const spd = Number(source.downloadSpeed) || 0;
          const spdStr = spd >= 1024 * 1024
            ? `${(spd / (1024 * 1024)).toFixed(1)} MB/s`
            : spd >= 1024 ? `${Math.round(spd / 1024)} KB/s` : '';
          const parts = [`File ${i + 1} of ${source.files.length} · ${originalName}`];
          if (peers > 0 || spdStr) parts.push([`${peers} ${peers === 1 ? 'peer' : 'peers'}`, spdStr].filter(Boolean).join(' · '));
          if (skippedFiles.length) parts.push(`${skippedFiles.length} skipped`);
          return parts.join(' · ');
        };
        currentStatusNote = peerInfo;
        await beat({ state: 'uploading', bytesFetched: cumulativeBytes, statusNote: peerInfo() });
        const remainingBudget = sourceOpts.maxBytes - cumulativeBytes;
        if (Number(entry.size) > 0 && Number(entry.size) > remainingBudget) {
          skippedFiles.push(originalName);
          expectedTotalBytes = Math.max(cumulativeBytes, expectedTotalBytes - (Number(entry.size) || 0));
          if (typeof db.vaultUpdateItem === 'function') {
            await Promise.resolve(db.vaultUpdateItem(transfer.item_id, transfer.owner_hash, { totalBytes: expectedTotalBytes })).catch(() => {});
          }
          lastFileErr = new VaultError('too_large', 'Remaining files exceed the allowed size for this plan.', { retryable: false });
          continue;
        }
        const fileId = crypto.randomUUID();
        let ext = extensionOf(originalName);
        let fileName = await uniqueFileName(db, ext);
        let objectKey = `vault/${transfer.owner_hash}/${transfer.item_id}/${fileId}${ext}`;
        let mime = entry.mime || 'application/octet-stream';

        // Single-pass local repair for non-browser containers (.ts, .mkv, .avi,
        // .mov, etc.): download to D:\catbox_vault once -> remux/repair to MP4
        // locally -> upload ONLY the fixed playable MP4 -> delete temp files.
        if (process.env.VAULT_REPAIR_VIDEOS !== '0' && shouldAttemptLocalRepair(originalName, mime) && Number(entry.size) > 0) {
          const rawTmp = path.join(vaultTempDir(), `vault-raw-${crypto.randomBytes(6).toString('hex')}${ext}`);
          const fixedTmp = path.join(vaultTempDir(), `vault-fix-${crypto.randomBytes(6).toString('hex')}.mp4`);
          let uploadPath = rawTmp;
          let ws = null;
          let rawSize = 0;
          try {
            const entryStream = entry.createStream(effectiveSignal);
            ws = fs.createWriteStream(rawTmp);
            for await (const chunk of entryStream) {
              rawSize += chunk.length;
              if (rawSize > remainingBudget) throw new VaultError('too_large', 'File exceeds plan limit.', { retryable: false });
              if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r));
              onBytes(cumulativeBytes + rawSize);
            }
            await new Promise((resolve, reject) => ws.end((e) => (e ? reject(e) : resolve())));
            ws = null;
            currentStatusNote = () => `File ${i + 1} of ${source.files.length} · ${originalName} · Fixing video for web playback…`;
            await beat({ state: 'uploading', bytesFetched: cumulativeBytes + rawSize, statusNote: currentStatusNote() });
            const stats = getVaultWorkerStats();
            const rep = await repairVideoFile({
              inputPath: rawTmp,
              outputPath: fixedTmp,
              freeDiskBytes: stats.freeDiskBytes,
              fileSize: rawSize,
              signal: effectiveSignal,
            });
            if (rep && rep.repaired) {
              uploadPath = fixedTmp;
              ext = '.mp4';
              mime = 'video/mp4';
              fileName = await uniqueFileName(db, ext);
              objectKey = `vault/${transfer.owner_hash}/${transfer.item_id}/${fileId}${ext}`;
              console.log(`[vault] repaired ${originalName} via ${rep.mode} (${rawSize} -> ${rep.size} bytes)`);
            } else {
              console.warn(`[vault] repair skipped for ${originalName}: ${rep && rep.reason}`);
            }
            const upSize = fs.statSync(uploadPath).size;
            let savedOnDiscord = false;
            if (allowDiscordSmall && upSize > 0 && upSize <= discordMaxBytes) {
              try {
                const stored = await rawStorage.upload({
                  filePath: uploadPath, originalName, mime, size: upSize, name: fileName,
                });
                cumulativeBytes += upSize;
                await db.recordFile({
                  name: fileName, ownerHash: transfer.owner_hash, originalName, mime, size: upSize,
                  storage: 'discord', botId: stored.botId || stored.bot_id || null,
                  channelId: stored.channelId || stored.channel_id || null,
                  messageId: stored.messageId || stored.message_id || null,
                  attachmentId: stored.attachmentId || stored.attachment_id || null,
                  cdnUrl: stored.cdnUrl || stored.cdn_url || null,
                  cdnExpiresAt: stored.cdnExpiresAt || stored.cdn_expires_at || null,
                  status: 'ready', visibility: 'private', vaultItemId: transfer.item_id,
                });
                require('../subtitles/worker').queueForVideoIfNeeded({ name: fileName, mime, originalName }).catch(() => {});
                lastCompletedFile = { name: fileName, original_name: originalName, mime, size: upSize, object_key: null, account_id: null };
                savedOnDiscord = true;
              } catch (de) {
                console.warn(`[vault] Discord upload failed for repaired ${originalName} (${de && de.message}); falling back to HF`);
              }
            }
            if (!savedOnDiscord) {
              await db.vaultCreateTransferFile({
                id: fileId, transferId, itemId: transfer.item_id, fileName,
                originalName, mime, size: 0, objectKey, state: 'pending',
              });
              const repUploader = createVaultUploader({
                ownerHash: transfer.owner_hash, itemId: transfer.item_id, fileId,
                mime, ext, objectKey, storage, partSize,
                concurrency: partConcurrency, signal: effectiveSignal, putImpl: deps.putImpl,
              });
              repUploader.setLimit(Math.max(1, remainingBudget));
              let repResult;
              try {
                repResult = await pumpStream(
                  { stream: fs.createReadStream(uploadPath), totalSize: upSize },
                  repUploader,
                  () => {},
                );
              } catch (ue) {
                await repUploader.abort().catch(() => {});
                throw ue;
              }
              const finalSize = repResult.size || upSize;
              cumulativeBytes += finalSize;
              await db.recordFile({
                name: fileName, ownerHash: transfer.owner_hash, originalName, mime, size: finalSize,
                storage: 'hf', accountId: repResult.accountId || null,
                objectKey: repResult.key || objectKey, status: 'ready',
                visibility: 'private', vaultItemId: transfer.item_id,
              });
              require('../subtitles/worker').queueForVideoIfNeeded({ name: fileName, mime, originalName }).catch(() => {});
              lastCompletedFile = {
                name: fileName, original_name: originalName, mime, size: finalSize,
                object_key: repResult.key || objectKey, account_id: repResult.accountId || null,
              };
            }
            onBytes(cumulativeBytes);
            continue;
          } catch (err) {
            if (effectiveSignal.aborted || (err && (err.code === 'cancelled' || err.code === 'lease_lost'))) {
              currentStatusNote = null;
              throw err;
            }
            const isSkippable = !err || ['source_unavailable', 'empty_file', 'integrity_error', 'storage_unavailable'].includes(err.code);
            if (!isSkippable) { currentStatusNote = null; throw err; }
            console.warn(`[vault] skipping repaired file ${i + 1}/${source.files.length} (${originalName}): ${err && err.message}`);
            skippedFiles.push(originalName);
            expectedTotalBytes = Math.max(cumulativeBytes, expectedTotalBytes - (Number(entry.size) || 0));
            lastFileErr = err;
            continue;
          } finally {
            if (ws) { try { ws.destroy(); } catch { /* ignore */ } }
            try { fs.rmSync(rawTmp, { force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
            try { fs.rmSync(fixedTmp, { force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
            try { if (typeof entry.cleanupFile === 'function') entry.cleanupFile(); } catch { /* ignore */ }
          }
        }

        // Route small files (<= 20 MiB) to Discord first to preserve HF quota.
        const preferDiscord = allowDiscordSmall && Number(entry.size) > 0 && Number(entry.size) <= discordMaxBytes;
        if (preferDiscord) {
          let discOk = false;
          try {
            const entryStream = entry.createStream(effectiveSignal);
            const discRes = await tryStoreSmallOnDiscord({
              rawStorage,
              stream: entryStream,
              fileName,
              originalName,
              mime,
              maxBytes: Math.min(discordMaxBytes, remainingBudget),
              onBytes: (fileBytes) => onBytes(cumulativeBytes + fileBytes),
            });
            if (discRes && discRes.stored) {
              const st = discRes.stored;
              const fileSize = discRes.size || Number(entry.size) || 0;
              cumulativeBytes += fileSize;
              await db.recordFile({
                name: fileName,
                ownerHash: transfer.owner_hash,
                originalName,
                mime,
                size: fileSize,
                storage: 'discord',
                botId: st.botId || st.bot_id || null,
                channelId: st.channelId || st.channel_id || null,
                messageId: st.messageId || st.message_id || null,
                attachmentId: st.attachmentId || st.attachment_id || null,
                cdnUrl: st.cdnUrl || st.cdn_url || null,
                cdnExpiresAt: st.cdnExpiresAt || st.cdn_expires_at || null,
                status: 'ready',
                visibility: 'private',
                vaultItemId: transfer.item_id,
              });
              require('../subtitles/worker').queueForVideoIfNeeded({ name: fileName, mime, originalName }).catch(() => {});
              lastCompletedFile = {
                name: fileName,
                original_name: originalName,
                mime,
                size: fileSize,
                object_key: null,
                account_id: null,
              };
              onBytes(cumulativeBytes);
              discOk = true;
            }
          } catch (discErr) {
            if (effectiveSignal.aborted || (discErr && (discErr.code === 'cancelled' || discErr.code === 'lease_lost'))) {
              currentStatusNote = null;
              throw discErr;
            }
            console.warn(`[vault] Discord small-file upload failed for ${originalName} (${discErr && discErr.message}); falling back to HF`);
          } finally {
            try { if (typeof entry.cleanupFile === 'function') entry.cleanupFile(); } catch { /* ignore */ }
          }
          if (discOk) continue;
        }

        await db.vaultCreateTransferFile({
          id: fileId, transferId, itemId: transfer.item_id, fileName,
          originalName, mime, size: 0, objectKey, state: 'pending',
        });
        const entryUploader = createVaultUploader({
          ownerHash: transfer.owner_hash, itemId: transfer.item_id, fileId,
          mime, ext, objectKey, storage, partSize,
          concurrency: partConcurrency, signal: effectiveSignal, putImpl: deps.putImpl,
        });
        entryUploader.setLimit(Math.max(1, remainingBudget));
        let entryResult;
        try {
          const entryStream = entry.createStream(effectiveSignal);
          entryResult = await pumpStream(
            { stream: entryStream, totalSize: entry.size },
            entryUploader,
            (fileBytes) => onBytes(cumulativeBytes + fileBytes),
          );
        } catch (err) {
          await entryUploader.abort().catch(() => {});
          // Fatal cancel / lease loss always aborts the whole transfer.
          if (effectiveSignal.aborted || (err && (err.code === 'cancelled' || err.code === 'lease_lost'))) {
            currentStatusNote = null;
            throw err;
          }
          // Per-file stall/corrupt/empty error: skip this file and automatically
          // continue to the remaining files in the pack.
          const isSkippable = !err || ['source_unavailable', 'empty_file', 'integrity_error', 'storage_unavailable'].includes(err.code);
          if (!isSkippable) {
            currentStatusNote = null;
            throw err;
          }
          console.warn(`[vault] skipping file ${i + 1}/${source.files.length} (${originalName}): ${err && err.message}`);
          skippedFiles.push(originalName);
          expectedTotalBytes = Math.max(cumulativeBytes, expectedTotalBytes - (Number(entry.size) || 0));
          if (typeof db.vaultUpdateItem === 'function') {
            await Promise.resolve(db.vaultUpdateItem(transfer.item_id, transfer.owner_hash, { totalBytes: expectedTotalBytes })).catch(() => {});
          }
          lastFileErr = err;
          continue;
        } finally {
          try { if (typeof entry.cleanupFile === 'function') entry.cleanupFile(); } catch { /* ignore */ }
        }
        const fileSize = entryResult.size || entry.size || 0;
        cumulativeBytes += fileSize;
        await db.recordFile({
          name: fileName,
          ownerHash: transfer.owner_hash,
          originalName,
          mime,
          size: fileSize,
          storage: 'hf',
          accountId: entryResult.accountId || null,
          objectKey: entryResult.key || objectKey,
          status: 'ready',
          visibility: 'private',
          vaultItemId: transfer.item_id,
        });
        require('../subtitles/worker').queueForVideoIfNeeded({ name: fileName, mime, originalName }).catch(() => {});
        lastCompletedFile = {
          name: fileName,
          original_name: originalName,
          mime,
          size: fileSize,
          object_key: entryResult.key || objectKey,
          account_id: entryResult.accountId || null,
        };
        onBytes(cumulativeBytes);
      }

      currentStatusNote = null;
      try { source.close(); } catch { /* ignore */ }
      if (!lastCompletedFile) {
        throw lastFileErr || new VaultError('source_unavailable', 'No files in this torrent could be downloaded.', { retryable: true });
      }
      try { await beat({ bytesFetched: cumulativeBytes, state: 'finalizing', statusNote: null }); } catch { /* finalize checks cancel */ }
      finalized = await queue.finalizeTransfer({
        transferId,
        worker: workerId,
        fileName: lastCompletedFile.name,
        ownerHash: transfer.owner_hash,
        originalName: lastCompletedFile.original_name || 'vault-file',
        mime: lastCompletedFile.mime || 'application/octet-stream',
        size: Number(lastCompletedFile.size) || 0,
        objectKey: lastCompletedFile.object_key || null,
        accountId: lastCompletedFile.account_id || null,
        sha256: null,
      });
      if (!finalized) {
        await db.vaultHeartbeatTransfer(transferId, workerId, Date.now() + leaseMs, { bytesFetched: cumulativeBytes }).catch(() => {});
        await queue.failTransfer({ transferId, code: 'cancelled', message: 'Transfer cancelled.', retry: false, backoffMs: 0 });
        stopCancelPoll();
        return { status: 'cancelled' };
      }
      if (typeof db.vaultUpdateItem === 'function') {
        await Promise.resolve(db.vaultUpdateItem(transfer.item_id, transfer.owner_hash, { totalBytes: cumulativeBytes })).catch(() => {});
      }
      try {
        await db.vaultEvent(transfer.owner_hash, {
          itemId: transfer.item_id, transferId, type: 'ready',
          data: { bytes: cumulativeBytes, mode: 'multi', files: source.files.length, resumedSkipped: skippedExisting, failedSkipped: skippedFiles.length },
        });
      } catch { /* best effort */ }
      stopCancelPoll();
      return { status: 'done', file: finalized && finalized.file, transfer: finalized && finalized.transfer };
    }

    const originalName = transfer.requested_name || source.filename || 'vault-file';
    const ext = extensionOf(originalName) || extensionOf(source.filename || '');
    const fileName = await uniqueFileName(db, ext);
    const fileId = transferFileId;
    const objectKey = `vault/${transfer.owner_hash}/${transfer.item_id}/${fileId}${ext}`;
    const mime = source.mime || 'application/octet-stream';
    await db.vaultCreateTransferFile({
      id: fileId, transferId, itemId: transfer.item_id, fileName,
      originalName, mime, size: 0, objectKey, state: 'pending',
    });

    let result;
    try {
      uploader = createVaultUploader({
        ownerHash: transfer.owner_hash, itemId: transfer.item_id, fileId,
        mime, ext, objectKey, storage, partSize,
        concurrency: partConcurrency, signal: effectiveSignal, putImpl: deps.putImpl,
      });
      uploader.setLimit(sourceOpts.maxBytes);
      result = source.mode === 'ranged'
        ? await pumpRanged(source, uploader, partSize, onBytes, rangeConcurrency)
        : await pumpStream(source, uploader, onBytes);
    } catch (err) {
      // Range integrity failure: abort and restart once as a single stream.
      if (err && err.code === 'integrity_error' && source.mode === 'ranged' && !deps._restarted) {
        if (uploader) await uploader.abort().catch(() => {});
        try { source.close(); } catch { /* ignore */ }
        source = await (isMagnetUrl(transfer.source_url) ? openSource : openVaultSource)({ ...sourceOpts, forceStream: true });
        uploader = createVaultUploader({
          ownerHash: transfer.owner_hash, itemId: transfer.item_id, fileId,
          mime: source.mime || mime, ext, objectKey, storage, partSize,
          concurrency: partConcurrency, signal: effectiveSignal, putImpl: deps.putImpl,
        });
        uploader.setLimit(sourceOpts.maxBytes);
        result = await pumpStream(source, uploader, onBytes);
      } else {
        throw err;
      }
    }

    try { source.close(); } catch { /* ignore */ }
    const size = result.size || bytesFetched;
    try { await beat({ bytesFetched: size, state: 'finalizing' }); } catch { /* finalize still checks cancel */ }
    const finalized = await queue.finalizeTransfer({
      transferId, worker: workerId, fileName, ownerHash: transfer.owner_hash,
      originalName, mime, size, objectKey: result.key || objectKey,
      accountId: result.accountId || null, sha256: null,
    });
    if (!finalized) {
      // Cancelled between last byte and finalize.
      await db.vaultHeartbeatTransfer(transferId, workerId, Date.now() + leaseMs, { bytesFetched: size }).catch(() => {});
      await queue.failTransfer({ transferId, code: 'cancelled', message: 'Transfer cancelled.', retry: false, backoffMs: 0 });
      return { status: 'cancelled' };
    }
    try {
      await db.vaultEvent(transfer.owner_hash, {
        itemId: transfer.item_id, transferId, type: 'ready', data: { bytes: size, mode: source.mode, ranged: source.mode === 'ranged' },
      });
    } catch { /* events are best effort */ }
    stopCancelPoll();
    return { status: 'done', file: finalized.file, transfer: finalized.transfer };
  } catch (err) {
    stopCancelPoll();
    try { if (source) source.close(); } catch { /* ignore */ }
    try { if (uploader) await uploader.abort(); } catch { /* ignore */ }
    const cls = classifyError(err);
    try {
      await db.vaultHeartbeatTransfer(transferId, workerId, Date.now() + leaseMs, { bytesFetched }).catch(() => {});
    } catch { /* ignore */ }
    const retry = cls.retryable && Number(transfer.attempts) < maxAttempts;
    const backoffMs = retry
      ? Math.min(30000 * Math.pow(2, Math.max(0, Number(transfer.attempts) - 1)), 30 * 60 * 1000) * (1 + Math.random() * 0.25)
      : 0;
    const failCode = cls.code === 'integrity_error' ? 'source_unavailable' : cls.code;
    try {
      await queue.failTransfer({ transferId, code: failCode, message: err && err.message, retry, backoffMs });
    } catch (failErr) {
      console.warn('[vault] failed to record failure:', failErr && failErr.message);
    }
    return { status: 'failed', code: failCode };
  }
}

function hasEnoughDiskSpace(minFreeBytes) {
  if (!(minFreeBytes > 0) || typeof fs.statfsSync !== 'function') return true;
  try {
    const stat = fs.statfsSync(vaultTempDir());
    const free = Number(stat.bavail) * Number(stat.bsize);
    return !Number.isFinite(free) || free >= minFreeBytes;
  } catch {
    return true;
  }
}

async function runVaultWorkerOnce(deps = {}) {
  const db = deps.db || backend();
  const workerId = deps.workerId || process.env.VAULT_WORKER_ID || `hub-${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
  const leaseMs = deps.leaseMs || envInt('VAULT_LEASE_MS', 120000);
  const minFreeBytes = deps.minFreeBytes !== undefined
    ? Number(deps.minFreeBytes)
    : envInt('VAULT_MIN_FREE_BYTES', 0);
  if (minFreeBytes > 0 && !hasEnoughDiskSpace(minFreeBytes)) {
    return { worked: false, skipped: 'low_disk' };
  }
  const transfer = await db.vaultClaimTransfer(workerId, leaseMs);
  if (!transfer) return { worked: false };
  activeWorkerStats.active += 1;
  try {
    const result = await processTransfer(transfer, { ...deps, db, workerId, leaseMs });
    return { worked: true, transferId: transfer.id, ...result };
  } finally {
    activeWorkerStats.active = Math.max(0, activeWorkerStats.active - 1);
  }
}

function startVaultWorker(options = {}) {
  const concurrency = options.concurrency || envInt('VAULT_WORKER_CONCURRENCY', 2);
  const pollMs = options.pollMs || envInt('VAULT_POLL_MS', 2000);
  const claimDelayMs = options.claimDelayMs !== undefined
    ? Math.max(0, Number(options.claimDelayMs) || 0)
    : envInt('VAULT_CLAIM_DELAY_MS', 0);
  const workerId = options.workerId || process.env.VAULT_WORKER_ID
    || `hub-${os.hostname()}-${process.pid}-${crypto.randomBytes(2).toString('hex')}`;
  const sweepEnabled = options.sweepEnabled !== undefined
    ? Boolean(options.sweepEnabled)
    : process.env.VAULT_SWEEP_ENABLED !== '0';
  const enginePref = String(process.env.VAULT_TORRENT_ENGINE || 'auto').toLowerCase();
  const engine = enginePref === 'aria2' || (enginePref === 'auto' && hasAria2()) ? 'aria2c' : 'webtorrent';
  activeWorkerStats = {
    enabled: true,
    workerId,
    engine,
    concurrency,
    active: 0,
    sweepEnabled,
    claimDelayMs,
  };
  const stopController = new AbortController();
  let stopped = false;
  let timer = null;
  let sweepTimer = null;
  const loops = [];

async function reapStuckTransfers({ db, now = Date.now(), maxAttempts = envInt('VAULT_MAX_ATTEMPTS', 3), graceMs = 5 * 60 * 1000 } = {}) {
  const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!url || !key) return { reaped: 0 };
  const cutoff = now - graceMs;
  const res = await fetch(
    `${url}/rest/v1/vault_transfers?state=in.(queued,fetching,uploading,finalizing)&attempts=gte.${maxAttempts}&lease_until=lt.${cutoff}&select=id&limit=50`,
    { headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) }
  ).catch(() => null);
  if (!res || !res.ok) return { reaped: 0 };
  const rows = await res.json().catch(() => []);
  let reaped = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.id) continue;
    try {
      await queue.failTransfer({
        transferId: row.id,
        code: 'source_unavailable',
        message: 'Transfer stalled after maximum retries.',
        retry: false,
        backoffMs: 0,
      });
      reaped += 1;
    } catch { /* ignore */ }
  }
  return { reaped };
}

  async function sweep() {
    try {
      const db = options.db || backend();
      const reaped = await reapStuckTransfers({ db, now: Date.now() });
      if (reaped.reaped) console.log(`[vault] reaped ${reaped.reaped} stuck transfer(s)`);
    } catch { /* ignore */ }
    try {
      // Remove orphaned aria2/WebTorrent temp directories older than 2 hours (e.g. Windows EBUSY).
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      const baseTmp = vaultTempDir();
      let cleanedTmp = 0;
      for (const name of fs.readdirSync(baseTmp)) {
        if (!name.startsWith('mewpocket-aria2-') && !name.startsWith('mewpocket-wt-')) continue;
        const full = path.join(baseTmp, name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
            cleanedTmp += 1;
          }
        } catch { /* ignore */ }
      }
      if (cleanedTmp) console.log(`[vault] cleaned ${cleanedTmp} stale torrent temp dir(s)`);
    } catch { /* ignore */ }
    try {
      const db = options.db || backend();
      const result = await purgeExpiredTrash({
        db, storage: options.storage || require('../storage').getStorage(), now: Date.now(),
        trashDays: options.trashDays || envInt('VAULT_TRASH_DAYS', 30),
      });
      if (result.purged || result.kept) console.log(`[vault] trash sweep: purged=${result.purged} kept=${result.kept}`);
    } catch (err) {
      console.warn('[vault] trash sweep failed:', err && err.message);
    }
  }

  async function loop() {
    while (!stopped) {
      if (claimDelayMs > 0) {
        await new Promise(resolve => {
          timer = setTimeout(resolve, claimDelayMs);
          if (timer.unref) timer.unref();
        });
        if (stopped) break;
      }
      try {
        const result = await runVaultWorkerOnce({
          ...options,
          db: options.db || backend(),
          workerId,
          signal: stopController.signal,
        });
        if (result.worked) {
          console.log(`[vault] transfer ${result.transferId} ${result.status}${result.code ? ` (${result.code})` : ''}`);
        } else if (result.skipped === 'low_disk') {
          console.warn(`[vault] ${workerId}: skipping claim (low disk space)`);
        }
      } catch (err) {
        console.warn('[vault] worker tick failed:', err && err.message);
      }
      if (stopped) break;
      await new Promise(resolve => {
        timer = setTimeout(resolve, pollMs);
        if (timer.unref) timer.unref();
      });
    }
  }

  for (let i = 0; i < concurrency; i++) loops.push(loop());
  if (sweepEnabled) {
    sweep();
    sweepTimer = setInterval(sweep, 60 * 60 * 1000);
    if (sweepTimer.unref) sweepTimer.unref();
  }
  console.log(`[vault] worker started: slots=${concurrency} pollMs=${pollMs} delayMs=${claimDelayMs} engine=${engine} sweep=${sweepEnabled ? 'on' : 'off'} id=${workerId}`);

  async function stop() {
    stopped = true;
    activeWorkerStats.enabled = false;
    stopController.abort();
    if (timer) clearTimeout(timer);
    if (sweepTimer) clearInterval(sweepTimer);
    await Promise.race([
      Promise.allSettled(loops),
      new Promise(resolve => { const t = setTimeout(resolve, 15000); if (t.unref) t.unref(); }),
    ]);
  }
  return { stop, workerId, concurrency, pollMs, sweepEnabled, engine, claimDelayMs };
}

module.exports = {
  runVaultWorkerOnce, startVaultWorker, processTransfer, purgeExpiredTrash, purgeAccount, hasEnoughDiskSpace, getVaultWorkerStats,
};
