'use strict';

// Reclaim HuggingFace space once a file's bytes are provably safe in Telegram.
//
// The gates, in order, for every candidate:
//   1. the file's blob is verified in the archive (parts recorded, addressable),
//   2. a round trip happens RIGHT NOW: bytes are pulled back out of Telegram and
//      hashed — a recorded hash alone is not proof the messages still exist,
//   3. for videos, the ladder has produced renditions, and the files row has a
//      preview the app can serve once the original object is gone (the same
//      fallback the app already uses for remuxed originals).
// Only then is the HF object deleted (Discord is never touched) and the row is
// flagged original_dropped, exactly like the existing derivative economy.
//
// Usage: node scripts/archive-reclaim-hf.js [--dry-run|--apply] [--max 5] [--min-size-mb 50] [--no-require-preview]

const fs = require('fs');

const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = {
    dryRun: true,
    max: 5,
    minSize: 50 * 1024 * 1024,
    requirePreview: process.env.ARCHIVE_SERVE !== '1',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') args.dryRun = false;
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--max') args.max = Math.max(1, parseInt(argv[++i], 10) || 5);
    else if (argv[i] === '--min-size-mb') args.minSize = Math.max(0, parseInt(argv[++i], 10) || 0) * 1024 * 1024;
    else if (argv[i] === '--no-require-preview') args.requirePreview = false;
    else if (argv[i] === '--require-preview') args.requirePreview = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

function telegramCredentials() {
  const local = fs.existsSync('.tg-login.json') ? JSON.parse(fs.readFileSync('.tg-login.json', 'utf8')) : {};
  const apiId = process.env.TG_API_ID || local.apiId;
  const apiHash = process.env.TG_API_HASH || local.apiHash;
  const botTokens = process.env.TG_BOT_TOKENS || '';
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || (!botTokens && !session)) throw new Error('no Telegram credentials');
  return { apiId, apiHash, botTokens, session };
}

// Two candidate classes:
//   - served files: a files row whose sha256 is a verified blob. Deletion needs
//     a preview to serve afterwards (the app's original_dropped fallback).
//   - orphans: HF objects the crawler found that no files row knows about. They
//     are not served by anything, so once the archive copy round-trips they are
//     the safest and largest reclaim of all.
async function candidates(db) {
  const servedRows = await db.rawSelect('files',
    'select=name,size,sha256,mime,object_key,account_id,preview_key,preview_status,original_dropped'
    + '&status=eq.ready&object_key=not.is.null&order=uploaded_at.desc&limit=1000');
  const byHash = new Map(servedRows.map(row => [String(row.sha256 || '').toLowerCase(), row]));

  const blobs = await db.archiveVerifiedBlobs(500);
  const out = [];
  for (const blob of blobs) {
    const sources = await db.archiveSourcesFor(blob.blob_id);
    const hfSource = sources.find(source => String(source.storage || '').startsWith('hf')
      && source.source_ref && !source.source_ref.includes('"objectKey":"undefined"'));
    if (!hfSource) continue;
    let ref = null;
    try { ref = JSON.parse(hfSource.source_ref || 'null'); } catch { ref = null; }
    if (!ref || !ref.objectKey) continue;
    const served = byHash.get(String(blob.blob_id));
    out.push({ blob, source: hfSource, ref, served });
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-reclaim-hf.js [--dry-run|--apply] [--max 5] [--min-size-mb 50] [--no-require-preview]');
    return;
  }

  const db = require('../src/dbAdapter');
  const mediaCache = require('../src/mediaCache');
  const list = (await candidates(db))
    .filter(entry => Number(entry.served ? entry.served.size : entry.blob.size) >= args.minSize
      && !(entry.served && entry.served.original_dropped))
    .sort((a, b) => (Number(b.served ? b.served.size : b.blob.size) - Number(a.served ? a.served.size : a.blob.size)))
    .slice(0, args.max);
  if (!list.length) {
    console.log('no reclaimable files: nothing on HuggingFace has a verified archive copy big enough');
    return;
  }

  const { createMtcuteDriver, createBotPoolDriver, parseBotTokens, createArchiveClient } = require('../src/archive/tg');
  const { verifyBlob } = require('../src/archive/restore');
  const pool = require('../src/storage').getStorage().hfPool && require('../src/storage').getStorage().hfPool();

  const creds = telegramCredentials();
  const botTokens = parseBotTokens(creds.botTokens);
  const driver = botTokens.length
    ? await createBotPoolDriver({ apiId: creds.apiId, apiHash: creds.apiHash, botTokens, session: creds.session })
    : await createMtcuteDriver(creds);
  let freed = 0;
  let reclaimed = 0;
  try {
    const me = await driver.self();
    const client = createArchiveClient({ driver, premium: Boolean(me.premium), concurrency: 1, logger: console });

    for (const { blob, ref, served } of list) {
      const size = Number(served ? served.size : blob.size) || 0;
      const label = `${String(served ? served.name : ref.objectKey).slice(0, 24)}… ${formatBytes(size)}`;

      // Gate 2 is live, not recorded: restore the bytes and hash them now.
      const outcome = await verifyBlob({ db, client, blobId: blob.blob_id });
      if (!outcome.ok) {
        console.log(`keep  ${label}  round trip FAILED (${outcome.error || 'hash mismatch'}) — HF copy stays`);
        continue;
      }

      if (served) {
        if (args.requirePreview) {
          // Gate 3a: a video keeps its HF copy until the ladder has produced
          // renditions from it.
          if (String(served.mime || '').startsWith('video/')) {
            const renditions = await db.archiveRenditionsFor(blob.blob_id);
            if (!renditions.length) {
              console.log(`keep  ${label}  no renditions yet — HF copy stays until the ladder runs`);
              continue;
            }
          }
          // Gate 3b: after the original object is gone the app must still serve
          // something. The proven fallback is the preview object (original_dropped),
          // which stays on HF by design in this stage.
          if (!served.preview_key || served.preview_status !== 'ready') {
            console.log(`keep  ${label}  no ready preview to serve instead — HF copy stays`);
            continue;
          }
        } else {
          console.log(`  ${label}  served file: Telegram serving enabled, skipping duplicate HF preview requirement`);
        }
      } else {
        console.log(`  ${label}  orphan object: not served by anything, deletion is zero-risk`);
      }

      const accountId = served ? served.account_id : ref.accountId;
      const objectKey = served ? served.object_key : ref.objectKey;

      if (args.dryRun) {
        console.log(`would reclaim ${label}  (round trip ok, object ${String(objectKey).slice(0, 32)}…)`);
        freed += size;
        continue;
      }

      try {
        await pool.removeObject(accountId, objectKey, size);
      } catch (error) {
        const msg = String(error.message || error);
        const alreadyGone = /(^|[^0-9])404([^0-9]|$)|not found|no such key/i.test(msg);
        if (!alreadyGone) {
          console.log(`keep  ${label}  HF delete failed: ${msg.slice(0, 80)}`);
          continue;
        }
        console.log(`  ${label}  HF object already absent (404), marking original_dropped`);
      }
      if (served) {
        await db.setFilePreview(served.name, { originalDropped: true });
        await mediaCache.invalidate(served.name).catch(() => {});
      }
      console.log(`reclaimed ${label}  (Telegram copy round-trip verified)`);
      freed += size;
      reclaimed += 1;
    }
  } finally {
    await driver.close().catch(() => {});
  }

  console.log(`\n${args.dryRun ? 'dry run: would free' : 'freed'} ${formatBytes(freed)} on HuggingFace (${reclaimed} object(s) deleted)`);
  if (args.dryRun) console.log('run again with --apply to delete for real');
}

main().catch(error => {
  console.error(`reclaim failed: ${error.message}`);
  process.exitCode = 1;
});
