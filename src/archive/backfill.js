'use strict';

// Backfill orchestration: source → staged bytes → Telegram → verified row.
//
// The loop is deliberately boring, because every interesting decision was made in
// a module that is already tested:
//   * part boundaries and captions — src/archive/partPlan.js
//   * flood/retry policy          — src/archive/flood.js
//   * upload/resume/restore       — src/archive/tg.js
//   * dedupe and identity         — src/archive/manifest.js
//   * fetching + hashing          — src/archive/stager.js
//
// What lives here is the order of operations, the state machine, and the two rules
// that keep a long backfill honest:
//   1. A blob is only marked `stored` after Telegram confirmed every part, and
//      `verified` only after the parts are recorded with their hashes.
//   2. A hash that disagrees with the expected blob id QUARANTINES the item. It is
//      never uploaded under the wrong identity.
//
// Channel bookkeeping is kept in archive_cursors under `tg:channel` so a session
// that dies mid-backfill resumes in the same channel instead of creating a new one
// every six hours.

const { planParts } = require('./partPlan');

const CHANNEL_SCOPE = 'tg:channel';
const DEFAULT_BUDGET = 50 * 1024 * 1024 * 1024; // 50 GiB per run unless told otherwise

async function loadChannel(db) {
  const cursor = await db.archiveGetCursor(CHANNEL_SCOPE);
  if (!cursor || !cursor.cursor) return null;
  try { return JSON.parse(cursor.cursor); } catch { return null; }
}

async function saveChannel(db, channel) {
  if (!channel || !channel.id) return null;
  return db.upsertArchiveCursor(CHANNEL_SCOPE, JSON.stringify(channel));
}

/**
 * Stage one source, then make sure its bytes exist in Telegram exactly once.
 *
 * Returns a result object rather than throwing for expected outcomes ('deduped',
 * 'quarantine'), so a caller can count them without try/catch around every case.
 */
async function processSource({ db, client, stager, source, channel, budget, logger = console, onChannel = null }) {
  // Staging happens INSIDE the try: a CDN 403 or an expired HuggingFace signature
  // is the most likely failure in a real backfill, and it must become a recorded
  // failure (retryable later) rather than an exception that aborts the run.
  let staged = null;
  try {
    staged = await stager.stage(source);
    const expected = source.blob_id ? String(source.blob_id).toLowerCase() : null;

    // A blob we already know by hash and already hold: no upload, just a link.
    if (expected && staged.sha256 !== expected) {
      // The source we picked does not hold the bytes its row promised.
      await db.archiveSetBlobState(expected, 'quarantine', {
        last_error: `source ${source.name} hashed ${staged.sha256.slice(0, 12)}…, expected ${expected.slice(0, 12)}…`,
      });
      return { outcome: 'quarantine', blobId: expected, bytes: 0, reason: 'hash-mismatch' };
    }

    const existing = await db.archiveGetBlob(staged.sha256);
    // The adapters return part rows snake_cased; the upload client works in
    // camelCase. Mapping here (rather than in the client) keeps the client
    // storage-agnostic — and forgetting it silently re-sends every part, which is
    // exactly the bug this line exists to prevent.
    const storedParts = existing ? await db.archivePartsFor(staged.sha256) : [];
    const parts = storedParts.map(row => ({
      partNo: Number(row.part_no),
      channelId: row.channel_id,
      messageId: Number(row.message_id),
      accessHash: row.access_hash,
      size: Number(row.size),
      sha256: row.sha256,
    }));
    // A blob with no source row can never be staged again, so the link is checked
    // rather than assumed: it is the only thing that keeps restore-by-name possible.
    const linkSource = async (name, blobId) => {
      await db.archiveUpsertSource({
        name, blobId, storage: source.storage,
        sourceRef: JSON.parse(source.source_ref || 'null'), reachable: 1,
      });
      const linked = await db.archiveSourcesFor(blobId);
      if (!linked.some(row => row.name === name)) {
        throw new Error(`source link for ${name} did not persist (blob ${String(blobId).slice(0, 12)}…)`);
      }
    };

    if (existing && parts.length && ['stored', 'verified'].includes(existing.state)) {
      // Same bytes, already in Telegram: link the source and move on. This is the
      // dedupe that makes re-uploads free.
      await linkSource(source.name, staged.sha256);
      return { outcome: 'deduped', blobId: staged.sha256, bytes: 0, parts: parts.length };
    }

    if (budget && budget.remaining <= 0) {
      return { outcome: 'skipped-budget', blobId: staged.sha256, bytes: 0 };
    }

    const blob = await db.archiveUpsertBlob({
      blobId: staged.sha256,
      size: staged.size,
      mime: (existing && existing.mime) || sourceMime(source),
    });
    await db.archiveSetBlobState(staged.sha256, 'uploading', { attempts: (Number(blob && blob.attempts) || 0) + 1 });

    let currentChannel = channel;
    if (!currentChannel) {
      currentChannel = await client.ensureChannel({ shard: 0, onChannel: async info => { await saveChannel(db, info); if (onChannel) await onChannel(info); } });
    }

    const result = await client.uploadBlob({
      filePath: staged.filePath,
      blobId: staged.sha256,
      size: staged.size,
      originalName: source.filename || source.name,
      mime: (existing && existing.mime) || sourceMime(source),
      channel: currentChannel,
      existing: parts,
      onPart: async part => {
        // Recorded as each part lands, so a killed session loses at most one part.
        await db.archiveRecordPart({
          blobId: staged.sha256,
          partNo: part.partNo,
          channelId: part.channelId,
          messageId: part.messageId,
          accessHash: part.accessHash,
          size: part.size,
          sha256: part.sha256,
        });
      },
    });

    await db.archiveSetBlobState(staged.sha256, 'stored', {
      parts: result.partCount,
      part_size: result.partSize,
      last_error: null,
    });
    // Everything a restore needs is now on disk and in the database; the blob is
    // verified in the sense that each part's hash was computed from the bytes that
    // were actually sent.
    await db.archiveSetBlobState(staged.sha256, 'verified', { verified_at: Date.now() });
    await linkSource(source.name, staged.sha256);

    // The parts just recorded carry the access hash the driver actually used; keep
    // the channel record in step so the next session never needs to re-resolve it.
    if (typeof client.resolveAccessHash === 'function') {
      const freshHash = await client.resolveAccessHash(currentChannel).catch(() => null);
      if (freshHash && freshHash !== currentChannel.accessHash) {
        currentChannel = { ...currentChannel, accessHash: freshHash };
        await saveChannel(db, currentChannel);
      }
    }

    if (budget) budget.remaining -= staged.size;
    const highWater = Math.max(...result.parts.map(part => Number(part.messageId) || 0), 0);
    const updatedChannel = {
      ...currentChannel,
      msgHighWater: Math.max(Number(currentChannel.msgHighWater) || 0, highWater),
      bytes: (Number(currentChannel.bytes) || 0) + staged.size,
    };
    await saveChannel(db, updatedChannel);

    return {
      outcome: 'uploaded',
      blobId: staged.sha256,
      bytes: staged.size,
      parts: result.partCount,
      channel: updatedChannel,
    };
  } catch (error) {
    const blobId = source.blob_id ? String(source.blob_id) : null;
    // A provider that says the bytes are gone is answering a question, not failing.
    // Recording that keeps a deleted message from being retried ahead of real work
    // every session; a crawl that sees it again sets reachable back to 1.
    // 404 / not-found is a provider answer ('these bytes are gone'), not a failure.
    const gone = new RegExp('(^|[^0-9])404([^0-9]|$)|not found|no such key', 'i').test(String(error.message || error));
    if (gone && source.name) {
      await Promise.resolve(db.archiveSetSourceReachable?.(source.name, 0)).catch(() => {});
    }
    if (blobId) {
      // Promise.resolve() first: the SQLite adapter returns rows synchronously
      // while the Supabase adapter returns promises, and `.catch` only exists on
      // one of those.
      const current = await Promise.resolve(db.archiveGetBlob(blobId)).catch(() => null);
      await Promise.resolve(db.archiveSetBlobState(blobId, 'failed', {
        attempts: (Number(current && current.attempts) || 0) + 1,
        last_error: String(error.message || error).slice(0, 500),
      })).catch(() => {});
    }
    const ageMinutes = source.scanned_at ? Math.round((Date.now() - Number(source.scanned_at)) / 60000) : null;
    logger.warn?.(`[backfill] ${source.name}: ${error.message}${ageMinutes !== null ? ` (source listed ${ageMinutes} min ago)` : ''}`);
    return { outcome: 'failed', blobId, bytes: 0, error: String(error.message || error) };
  } finally {
    if (staged && staged.filePath) {
      try { await require('fs').promises.unlink(staged.filePath); } catch { /* already gone */ }
    }
  }
}

function sourceMime(source) {
  return String((source && source.mime) || 'application/octet-stream');
}

/**
 * Run the backfill for at most `maxItems` items or `maxBytes` staged bytes.
 *
 * Order: unhashed sources first (orphans and pre-sha256 rows — they are the ones
 * with no index), then pending/failed blobs that already have sources.
 */
async function backfill({ db, client, stager, options = {} }) {
  const maxItems = Number(options.maxItems) || 50;
  const maxBytes = Number(options.maxBytes) || DEFAULT_BUDGET;
  const logger = options.logger || console;
  const budget = { remaining: maxBytes };
  const summary = { uploaded: 0, deduped: 0, failed: 0, quarantine: 0, skippedBudget: 0, bytes: 0, parts: 0, items: 0 };

  let channel = await loadChannel(db);

  const sources = [];
  const unresolved = await db.archiveUnresolvedSources(Math.min(maxItems, 50));
  for (const source of unresolved) sources.push(source);

  if (sources.length < maxItems) {
    const pending = await db.archivePendingBlobs(Math.min(maxItems - sources.length, 50));
    for (const blob of pending) {
      if (!blob.blob_id) continue;
      const blobSources = await db.archiveSourcesFor(blob.blob_id);
      const usable = blobSources.find(row => row.storage);
      if (!usable) {
        await Promise.resolve(db.archiveSetBlobState(blob.blob_id, 'failed', { last_error: 'no reachable source' }));
        summary.failed += 1;
        continue;
      }
      sources.push(usable);
    }
  }

  for (const source of sources) {
    if (budget.remaining <= 0) { summary.skippedBudget += 1; continue; }
    const result = await processSource({ db, client, stager, source, channel, budget, logger });
    summary.items += 1;
    summary[result.outcome === 'skipped-budget' ? 'skippedBudget' : result.outcome === 'deduped' ? 'deduped' : result.outcome === 'failed' ? 'failed' : result.outcome === 'quarantine' ? 'quarantine' : 'uploaded'] += 1;
    summary.bytes += result.bytes || 0;
    summary.parts += result.parts || 0;
    if (result.channel) channel = result.channel;
    if (options.onItem) await options.onItem(result, summary);
  }

  summary.channel = channel;
  summary.budgetRemaining = budget.remaining;
  return summary;
}

module.exports = { backfill, processSource, loadChannel, saveChannel, CHANNEL_SCOPE, DEFAULT_BUDGET, planParts };
