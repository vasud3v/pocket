'use strict';

// Manifest building: metadata rows → the blob/source graph the archive stores.
//
// The archive copies *blobs*, not files. Three re-uploads of the same video are
// one blob with three sources; that is what turns a multi-terabyte backfill into
// a much smaller number of Telegram messages.
//
// Identity comes in two grades:
//   * a recorded sha256  — exact, groupable now, uploadable immediately;
//   * no sha256 (older rows, and everything the orphan crawler finds) — grouped
//     by size + mime + original filename as a *hint*, and marked `needsHash` so
//     the stager resolves it by streaming the bytes once in P4.
//
// Pure: no I/O, no database. The scanner feeds it rows and writes the result.

const { locate, mimeClass } = require('./inventory');

const SHA256 = /^[0-9a-f]{64}$/;

function normaliseSha(value) {
  const text = String(value || '').trim().toLowerCase();
  return SHA256.test(text) ? text : null;
}

// Deliberately conservative: a name+size+mime match is strong evidence, but it is
// not proof, so these groups are only merged when NOTHING in the group has a hash.
// If any member has a hash, the group is split rather than guessed at.
function hintKey({ size, mime, name }) {
  return `${Number(size) || 0}|${String(mime || '').toLowerCase()}|${String(name || '').toLowerCase()}`;
}

/**
 * @param {Array<object>} rows  `files`-shaped metadata rows
 * @param {object} [options]    { limit }
 * @returns {{ blobs: Array, unarchivable: Array, stats: object }}
 */
function buildManifest(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const limit = Number(options.limit) > 0 ? Number(options.limit) : Infinity;

  const byBlob = new Map(); // blobId -> blob
  const byHint = new Map(); // hint key -> blob (provisional identity)
  const unarchivable = [];

  const stats = {
    rows: 0,
    blobs: 0,
    hashedBlobs: 0,
    provisionalBlobs: 0,
    duplicateRows: 0,
    bytes: 0,
    uniqueBytes: 0,
    needsHashBytes: 0,
    missingLocation: 0,
    skippedByLimit: 0,
  };

  for (const row of list) {
    stats.rows += 1;
    const size = Number(row && row.size) || 0;
    const mime = String((row && row.mime) || 'application/octet-stream');
    const name = row && row.name;
    stats.bytes += size;

    const where = locate(row);
    if (!where.ok) {
      stats.missingLocation += 1;
      unarchivable.push({ name, size, storage: where.storage, reason: where.reason });
      continue;
    }

    const source = {
      name,
      storage: where.storage,
      blobId: null,
      sourceRef: where.storage === 'hf'
        ? { accountId: row.account_id, objectKey: row.object_key }
        : {
          botId: row.bot_id || null,
          channelId: row.channel_id || null,
          messageId: row.message_id || null,
          attachmentId: row.attachment_id || null,
        },
    };

    const sha = normaliseSha(row.sha256);
    let blob = null;

    if (sha) {
      blob = byBlob.get(sha);
      if (!blob) {
        if (byBlob.size >= limit) { stats.skippedByLimit += 1; continue; }
        blob = {
          blobId: sha,
          size,
          mime,
          cls: mimeClass(mime, row.original_name),
          needsHash: false,
          sources: [],
        };
        byBlob.set(sha, blob);
      } else {
        stats.duplicateRows += 1;
      }
    } else {
      const key = hintKey({ size, mime, name: row.original_name || name });
      blob = byHint.get(key);
      if (!blob) {
        if (byHint.size + byBlob.size >= limit) { stats.skippedByLimit += 1; continue; }
        blob = {
          blobId: null,
          hint: key,
          size,
          mime,
          cls: mimeClass(mime, row.original_name),
          needsHash: true,
          sources: [],
        };
        byHint.set(key, blob);
      } else {
        stats.duplicateRows += 1;
      }
    }

    blob.sources.push(source);
  }

  // A provisional group must not contain a hashed row, or it would claim bytes it
  // cannot prove are the same. Those rows already went to byBlob, so nothing to
  // fix here — but a group of one hashed + one unhashed row of identical size is
  // exactly the case this guards, and the unhashed one stays separate on purpose.

  const blobs = [...byBlob.values(), ...byHint.values()];

  stats.blobs = blobs.length;
  stats.hashedBlobs = byBlob.size;
  stats.provisionalBlobs = byHint.size;
  for (const blob of blobs) {
    stats.uniqueBytes += blob.size;
    if (blob.needsHash) stats.needsHashBytes += blob.size;
  }
  return { blobs, unarchivable, stats };
}

// Stable ordering for the backfill: smallest first, so an early failure is caught
// on a 2 MB file instead of a 4 GB one, and hashed blobs before provisional ones
// (they can be uploaded without a staging pass).
function backfillOrder(blobs) {
  return blobs.slice().sort((a, b) => {
    if (a.needsHash !== b.needsHash) return a.needsHash ? 1 : -1;
    if (a.size !== b.size) return a.size - b.size;
    return String(a.blobId || a.hint).localeCompare(String(b.blobId || b.hint));
  });
}

function formatManifest({ blobs, unarchivable, stats }, formatBytes) {
  const bytes = formatBytes || (n => `${n} B`);
  const lines = [];
  lines.push('archive manifest');
  lines.push('---------------');
  lines.push(`  rows read            ${stats.rows}`);
  lines.push(`  blobs                ${stats.blobs}  (${stats.hashedBlobs} hashed, ${stats.provisionalBlobs} need hashing)`);
  lines.push(`  duplicate rows       ${stats.duplicateRows}  (same bytes, no second upload)`);
  lines.push(`  bytes total          ${bytes(stats.bytes)}`);
  lines.push(`  unique bytes         ${bytes(stats.uniqueBytes)}`);
  lines.push(`  needs a fetch+hash   ${bytes(stats.needsHashBytes)}`);
  lines.push(`  unarchivable rows    ${stats.missingLocation}`);
  if (stats.skippedByLimit) lines.push(`  skipped by --limit   ${stats.skippedByLimit}`);
  for (const entry of unarchivable.slice(0, 8)) {
    lines.push(`    ${entry.name}  ${entry.reason}`);
  }
  if (unarchivable.length > 8) lines.push(`    ... ${unarchivable.length - 8} more`);
  return lines.join('\n');
}

module.exports = { buildManifest, backfillOrder, formatManifest, hintKey, normaliseSha };
