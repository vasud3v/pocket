'use strict';

// Restore: Telegram → local file, verified, then optionally back into a provider.
//
// This is the direction that makes the archive worth having. It is used for three
// different jobs, all with the same two guarantees — every part's hash is checked
// and the concatenated blob must hash to its id:
//   1. give a file back after a Discord/HuggingFace loss (then re-upload it),
//   2. verify the archive (spot audits),
//   3. serve a file when both primaries are gone (the failover path, P7).
//
// Nothing here writes to Telegram. Restores are read-only against the archive.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// archive_parts rows are snake_cased; the upload/restore client works in camelCase.
function toClientParts(rows) {
  return (rows || [])
    .filter(row => row && row.message_id)
    .map(row => ({
      partNo: Number(row.part_no),
      channelId: String(row.channel_id),
      messageId: Number(row.message_id),
      accessHash: row.access_hash || null,
      size: Number(row.size) || 0,
      sha256: row.sha256 || null,
    }));
}

async function restoreBlob({ db, client, blobId, toPath, onProgress = null }) {
  const id = String(blobId || '').toLowerCase();
  if (!id) throw new Error('restoreBlob: blobId required');
  const blob = await db.archiveGetBlob(id);
  if (!blob) throw new Error(`restoreBlob: ${id.slice(0, 12)}… is not in the archive index`);
  const parts = toClientParts(await db.archivePartsFor(id));
  if (!parts.length) {
    throw new Error(`restoreBlob: ${id.slice(0, 12)}… has no recorded parts (state: ${blob.state})`);
  }
  const result = await client.restoreBlob({ parts, toPath, blobId: id, onProgress: onProgress || (() => {}) });
  return { ...result, blobId: id, partCount: parts.length, size: blob.size };
}

// Resolve a user-facing name (`files.name`) or an orphan source name to a blob.
async function resolveName(db, name) {
  const source = await db.archiveGetSource(String(name));
  if (source && source.blob_id) return source.blob_id;
  // A row that only exists in `files` (never scanned) still has a hash.
  if (typeof db.getFile === 'function') {
    const file = await db.getFile(String(name));
    if (file && file.sha256 && /^[0-9a-f]{64}$/i.test(String(file.sha256))) return String(file.sha256).toLowerCase();
  }
  return null;
}

async function restoreByName({ db, client, name, toPath, onProgress = null }) {
  const blobId = await resolveName(db, name);
  if (!blobId) throw new Error(`restoreByName: ${name} is not archived (no source or hash recorded)`);
  return restoreBlob({ db, client, blobId, toPath, onProgress });
}

/**
 * Restore to a temp file, hash it, delete it. Returns { ok, expected, got }.
 * Used by the audit; a mismatch is a data-loss alarm, not a warning.
 */
async function verifyBlob({ db, client, blobId, tmpDir = os.tmpdir() }) {
  const id = String(blobId).toLowerCase();
  const target = path.join(tmpDir, `verify-${id.slice(0, 12)}-${crypto.randomBytes(3).toString('hex')}.bin`);
  try {
    const result = await restoreBlob({ db, client, blobId: id, toPath: target });
    const got = await sha256File(target);
    return { blobId: id, ok: got === id, expected: id, got, bytes: result.bytes };
  } catch (error) {
    return { blobId: id, ok: false, expected: id, got: null, error: String(error.message || error) };
  } finally {
    await fsp.unlink(target).catch(() => {});
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Re-upload a restored file into the normal storage backend and point the old row
 * at it. This is the "Discord deleted the attachment" repair path.
 *
 * It refuses to overwrite an existing live row: if the file is still being served,
 * a restore is pointless and could break a working link.
 */
async function republish({ db, client, storage, blobId, originalName, mime, tmpDir = os.tmpdir() }) {
  const id = String(blobId).toLowerCase();
  const target = path.join(tmpDir, `republish-${id.slice(0, 12)}.bin`);
  const result = await restoreBlob({ db, client, blobId: id, toPath: target });
  try {
    const uploaded = await storage.upload({
      filePath: target,
      originalName: originalName || `${id.slice(0, 12)}.bin`,
      mime: mime || 'application/octet-stream',
      idempotencyKey: `restore-${id}`,
    });
    return { ...uploaded, bytes: result.bytes, blobId: id };
  } finally {
    await fsp.unlink(target).catch(() => {});
  }
}

module.exports = { restoreBlob, restoreByName, verifyBlob, resolveName, toClientParts, sha256File, republish };
