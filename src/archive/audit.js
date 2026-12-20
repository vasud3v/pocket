'use strict';

// Integrity audit: restore a sample, hash it, compare.
//
// This is the only thing that proves the archive still holds what it claims. It
// reads (never writes) and it is deliberately small: a full audit is the same work
// as a full restore, so the weekly job checks a sample and a mismatch escalates to
// a full pass.
//
// A mismatch is not a warning. It means a part is damaged or a channel was
// tampered with, and the blob must be re-uploaded from a live source before the
// source disappears too.

const { verifyBlob } = require('./restore');

/**
 * @param {object} input
 * @param {object} input.db
 * @param {object} input.client      archive client
 * @param {number} [input.count]     how many blobs to check
 * @param {Function} [input.logger]
 */
async function audit({ db, client, count = 3, logger = console, onResult = null }) {
  const sample = await db.archiveVerifiedBlobs(count);
  const results = [];
  for (const row of sample) {
    const result = await verifyBlob({ db, client, blobId: row.blob_id });
    results.push(result);
    if (onResult) await onResult(result);
    if (!result.ok) {
      logger.warn?.(`[audit] FAIL ${String(row.blob_id).slice(0, 12)}… ${result.error || 'hash mismatch'}`);
    }
  }
  const failures = results.filter(result => !result.ok);
  return {
    checked: results.length,
    passed: results.length - failures.length,
    failures: failures.length,
    bytes: results.reduce((sum, result) => sum + (Number(result.bytes) || 0), 0),
    results,
  };
}

module.exports = { audit };
