'use strict';

// Repair: drop archive parts that cannot be addressed any more, so the blob is
// re-uploaded instead of staying "verified" and unrestorable.
//
// The case this exists for: a part recorded without an access hash. The message is
// fine in Telegram, but a fresh process cannot build an inputPeer for it, so every
// restore fails with CHANNEL_INVALID. Re-uploading is cheap and certain; guessing
// an access hash is neither.
//
// Usage: node scripts/archive-repair.js [--dry-run] [--limit 50]

const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = { dryRun: false, limit: 50 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--limit') args.limit = Math.max(1, parseInt(argv[++i], 10) || 50);
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-repair.js [--dry-run] [--limit 50]');
    return;
  }

  const db = require('../src/dbAdapter');

  // First: sources recorded with an unusable reference (an object key of
  // "undefined" from the pre-fix crawler). They can never be staged, so leaving
  // them makes the uploader fail the same blob every session.
  let droppedSources = 0;
  for (const source of await db.archiveUnresolvedSources(args.limit)) {
    let ref = null;
    try { ref = JSON.parse(source.source_ref || 'null'); } catch { ref = null; }
    const brokenHf = String(source.storage || '').startsWith('hf')
      && (!ref || !ref.objectKey || ref.objectKey === 'undefined');
    const brokenDiscord = String(source.storage || '').startsWith('discord')
      && (!ref || !ref.messageId);
    if (!brokenHf && !brokenDiscord) continue;
    console.log(`${args.dryRun ? 'would drop' : 'dropping'} source ${source.name} (unusable reference)`);
    if (!args.dryRun) { await db.archiveDeleteSource(source.name); droppedSources += 1; }
  }
  if (droppedSources) console.log(`dropped ${droppedSources} unusable source(s)`);

  // Second: blobs already carrying a blob_id can still point at an unusable
  // source (the pair was linked before the crawler fix). Those sources are dropped
  // here too, otherwise the uploader retries them every session forever.
  let droppedLinked = 0;
  for (const blob of await db.archivePendingBlobs(args.limit)) {
    for (const source of await db.archiveSourcesFor(blob.blob_id)) {
      let ref = null;
      try { ref = JSON.parse(source.source_ref || 'null'); } catch { ref = null; }
      const unusable = String(source.storage || '').startsWith('hf')
        ? (!ref || !ref.objectKey || ref.objectKey === 'undefined')
        : (!ref || !ref.messageId);
      if (!unusable) continue;
      console.log(`${args.dryRun ? 'would drop' : 'dropping'} linked source ${source.name} (unusable reference)`);
      if (!args.dryRun) { await db.archiveDeleteSource(source.name); droppedLinked += 1; }
    }
  }
  if (droppedLinked) console.log(`dropped ${droppedLinked} unusable linked source(s)`);

  // Third: a verified blob whose parts are all present but whose sources are gone
  // (deleted Discord messages, a crawler that once dropped the link). The bytes are
  // in Telegram and restorable by hash, so the honest repair is a source that says
  // exactly that rather than another download of things we already hold.
  let synthesised = 0;
  for (const blob of await db.archiveVerifiedBlobs(args.limit)) {
    const parts = await db.archivePartsFor(blob.blob_id);
    if (!parts.length || parts.some(part => !part.message_id)) continue;
    const repairedAlready = (await db.archiveSourcesFor(blob.blob_id)).some(row => String(row.storage) === 'telegram');
    if (repairedAlready) continue;
    const unreachable = (await db.archiveSourcesFor(blob.blob_id)).filter(row => !row.reachable);
    const reachable = (await db.archiveSourcesFor(blob.blob_id)).filter(row => row.reachable);
    if (reachable.length) continue;
    console.log(`${args.dryRun ? 'would add' : 'adding'} telegram source for ${String(blob.blob_id).slice(0, 12)}… (${parts.length} part(s), ${unreachable.length} dead source(s))`);
    if (args.dryRun) continue;
    await db.archiveUpsertSource({
      name: `telegram:${blob.blob_id}`,
      blobId: blob.blob_id,
      storage: 'telegram',
      sourceRef: { parts: parts.length, channelId: parts[0].channel_id },
      reachable: 1,
    });
    synthesised += 1;
  }
  if (synthesised) console.log(`added ${synthesised} telegram source(s) for already-stored blobs`);

  const blobs = await db.archiveVerifiedBlobs(args.limit);
  let repaired = 0;
  let bytes = 0;

  for (const row of blobs) {
    const parts = await db.archivePartsFor(row.blob_id);
    const unaddressable = parts.filter(part => !part.access_hash);
    if (!unaddressable.length) continue;
    console.log(
      `${args.dryRun ? 'would repair' : 'repairing'} ${String(row.blob_id).slice(0, 12)}…  ` +
      `${formatBytes(row.size)}  ${unaddressable.length}/${parts.length} part(s) without an access hash`
    );
    if (args.dryRun) continue;
    const sources = await db.archiveSourcesFor(row.blob_id);
    if (!sources.length) {
      // Nothing can stage it any more: it is a test artifact, not an archive copy.
      await db.archiveDeleteBlob(row.blob_id);
      console.log(`  deleted blob row (no sources left)`);
      continue;
    }
    // Order matters: drop the parts first, then the state. A crash in between
    // leaves a "pending" blob with no parts, which the uploader handles; the
    // reverse would leave a "verified" blob with unusable parts.
    await db.archiveDeleteParts(row.blob_id);
    await db.archiveSetBlobState(row.blob_id, 'pending', { parts: 0, last_error: 'repaired: parts had no access hash' });
    repaired += 1;
    bytes += Number(row.size) || 0;
  }

  if (!repaired && !args.dryRun) {
    console.log('nothing to repair');
    return;
  }
  console.log(`\n${args.dryRun ? 'would re-upload' : 'queued for re-upload'}: ${repaired} blob(s), ${formatBytes(bytes)}`);
}

main().catch(error => {
  console.error(`repair failed: ${error.message}`);
  process.exitCode = 1;
});
