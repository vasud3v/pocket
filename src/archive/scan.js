'use strict';

// The scanner: reads metadata rows, builds the blob manifest, and records it.
//
// Two rules make this safe to run repeatedly:
//   * it only ever writes archive_* rows — never `files`, never a byte store;
//   * every write is an upsert, so a second run changes nothing (proven by test).
//
// Dry-run is the default at the CLI level: looking before writing is worth one
// extra flag when the thing being written is the index of your archive.

const { buildManifest, backfillOrder } = require('./manifest');
const { analyse } = require('./inventory');

const PAGE_LIMIT = 200; // adminQuery caps a page at 200

async function readAllFiles(db, { page = PAGE_LIMIT, max = Infinity } = {}) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const batch = await db.adminQuery('files', { limit: page, offset, desc: false });
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    offset += batch.length;
    if (rows.length >= max) break;
    if (batch.length < page) break;
  }
  return max === Infinity ? rows : rows.slice(0, max);
}

/**
 * Record a manifest into the archive tables.
 *
 * @param {object} db           adapter (dbAdapter)
 * @param {object} manifest     output of buildManifest
 * @param {object} [options]    { dryRun, onProgress, existing }
 */
async function applyManifest(db, manifest, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const onProgress = options.onProgress || (() => {});
  const existing = options.existing || new Map(); // blobId -> row

  const summary = { blobsCreated: 0, blobsExisting: 0, sourcesWritten: 0, skipped: 0, verified: 0 };

  // Sources already confirmed gone by a provider (reachable = 0) must not be
  // re-asserted as reachable = 1 by every scan: the manifest is rebuilt from
  // metadata rows each cycle, so re-asserting them made the backfill retry the
  // same 404 objects (deleted Discord messages, missing HF derivatives) ahead
  // of real work on every session. They stay recorded; only an actual re-upload
  // (archiveUpsertSource from the uploader) revives them.
  const unreachableNames = new Set(
    !dryRun && typeof db.archiveUnreachableSourceNames === 'function'
      ? await db.archiveUnreachableSourceNames()
      : []
  );

  const allBlobs = backfillOrder(manifest.blobs);
  let processed = 0;
  const total = allBlobs.length;
  const logger = options.logger || null;
  let nextIdx = 0;
  const writeWorkers = dryRun ? 1 : Math.min(8, Math.max(1, allBlobs.length));

  const worker = async () => {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= allBlobs.length) break;
      const blob = allBlobs[idx];
      // A provisional blob has no identity yet: it becomes a real archive_blobs row
      // in P4, after the stager has streamed the bytes and learned the hash. Writing
      // a placeholder row here would create a second, different identity for the
      // same bytes later.
      if (blob.needsHash) {
        summary.skipped += 1;
        processed += 1;
        onProgress({ phase: 'skip-needs-hash', size: blob.size });
        continue;
      }

      const known = existing.get(blob.blobId);
      if (known && known.state === 'verified') {
        summary.verified += 1;
        summary.blobsExisting += 1;
        processed += 1;
        if (logger && (processed % 100 === 0 || processed === total)) {
          logger.log?.(`[scan] ${processed}/${total} blobs (${summary.blobsCreated} new, ${summary.verified} already verified)`);
        }
        continue;
      }
      if (known) {
        summary.blobsExisting += 1;
      } else {
        summary.blobsCreated += 1;
      }

      if (!dryRun) {
        await db.archiveUpsertBlob({ blobId: blob.blobId, size: blob.size, mime: blob.mime });
      }

      for (const source of blob.sources) {
        if (unreachableNames.has(source.name)) {
          summary.skipped += 1;
          continue;
        }
        summary.sourcesWritten += 1;
        if (dryRun) continue;
        await db.archiveUpsertSource({
          name: source.name,
          blobId: blob.blobId,
          storage: source.storage,
          sourceRef: source.sourceRef,
          reachable: 1,
        });
      }
      processed += 1;
      if (logger && (processed % 50 === 0 || processed === total)) {
        logger.log?.(`[scan] ${processed}/${total} blobs (${summary.blobsCreated} new, ${summary.verified} already verified)`);
      }
      onProgress({ phase: dryRun ? 'plan' : 'write', blobId: blob.blobId, size: blob.size, sources: blob.sources.length });
    }
  };

  await Promise.all(Array.from({ length: writeWorkers }, worker));

  return summary;
}

/**
 * One full scan: read, analyse, manifest, apply.
 */
async function scan(db, options = {}) {
  const rows = options.rows || await readAllFiles(db, { page: options.page, max: options.max || Infinity });
  const report = analyse(rows, { now: options.now });
  const manifest = buildManifest(rows, { limit: options.limit });

  let existing = new Map();
  if (typeof db.archiveGetBlob === 'function') {
    const withId = manifest.blobs.filter(blob => Boolean(blob.blobId));
    let checked = 0;
    let nextIdx = 0;
    const readWorkers = Math.min(10, Math.max(1, withId.length));
    await Promise.all(Array.from({ length: readWorkers }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= withId.length) break;
        const blob = withId[idx];
        const row = await db.archiveGetBlob(blob.blobId);
        if (row) existing.set(blob.blobId, row);
        checked += 1;
        if (options.logger && (checked % 100 === 0 || checked === withId.length)) {
          options.logger.log?.(`[scan] checked ${checked}/${withId.length} existing blob(s)`);
        }
      }
    }));
  }

  const applied = await applyManifest(db, manifest, {
    dryRun: Boolean(options.dryRun),
    existing,
    onProgress: options.onProgress,
    logger: options.logger,
  });

  return { rows: rows.length, report, manifest, applied, dryRun: Boolean(options.dryRun) };
}

module.exports = { scan, applyManifest, readAllFiles, PAGE_LIMIT };
