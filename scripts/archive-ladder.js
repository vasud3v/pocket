'use strict';

// Phase 6 runner — build the rendition ladder for videos already archived.
//
// Order of operations, and why it is this order:
//   1. the ORIGINAL is already safe in Telegram (P4) before any encoding starts,
//   2. the source is fetched once and probed,
//   3. every rung is encoded in ONE ffmpeg pass,
//   4. each rung is archived as its own blob (dedupe applies to it too),
//   5. archive_renditions records which heights the original now has.
//
// A failed encode leaves the original untouched and records `ladder_state='partial'`,
// never a lost file.
//
// Usage:
//   node scripts/archive-ladder.js --pending 5          # videos with no ladder yet
//   node scripts/archive-ladder.js --blob <sha256>
//   node scripts/archive-ladder.js --dry-run --pending 5

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { planLadder, runLadder, isVideoBlob, LADDER_MIN_BYTES } = require('../src/archive/ladder');
const { createStager } = require('../src/archive/stager');
const { createArchiveClient, createMtcuteDriver } = require('../src/archive/tg');
const { loadChannel, saveChannel } = require('../src/archive/backfill');
const { formatBytes } = require('../src/archive/inventory');

const MiB = 1024 * 1024;

function parseArgs(argv) {
  const args = { pending: 0, blob: null, dryRun: false, budgetMinutes: 45, maxRungs: 4 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pending') args.pending = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (arg === '--blob') args.blob = argv[++i];
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--budget-minutes') args.budgetMinutes = Math.max(1, parseInt(argv[++i], 10) || 45);
    else if (arg === '--max-rungs') args.maxRungs = Math.max(1, Math.min(4, parseInt(argv[++i], 10) || 4));
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

// Videos that are archived but have no ladder decision yet.
async function ladderCandidates(db, limit) {
  const rows = await db.archiveVerifiedBlobs(200);
  const out = [];
  for (const row of rows) {
    const blob = await db.archiveGetBlob(row.blob_id);
    if (!blob) continue;
    // Terminal states are the ones where a retry cannot help: the bytes turned out
    // not to be a video ('quarantine', 'unprobeable') or a rule said no ('skipped:*').
    // Everything else - 'encoding' left by a killed session, 'unknown-source' from
    // before the link fix, a failed encode - must be retryable, or one bad session
    // would exclude a video from the ladder forever.
    const LADDER_TERMINAL = /^(quarantine|unprobeable|skipped:|ready$)/;
    if (blob.ladder_state && LADDER_TERMINAL.test(blob.ladder_state) && blob.ladder_state !== 'partial') continue;
    const sources = await db.archiveSourcesFor(blob.blob_id);
    if (!isVideoBlob(blob, sources)) continue;
    // Below this size a rendition is larger than its source; without the floor the
    // first candidate slot went to a 280-byte file with a video-looking name.
    if ((Number(blob.size) || 0) < LADDER_MIN_BYTES) continue;
    out.push(blob);
    if (out.length >= limit) break;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-ladder.js [--pending n | --blob <sha256>] [--budget-minutes 45] [--max-rungs 4] [--dry-run]');
    return;
  }

  const db = require('../src/dbAdapter');
  let candidates;
  if (args.blob) {
    const wanted = String(args.blob).toLowerCase();
    let blob = await db.archiveGetBlob(wanted);
    if (!blob && wanted.length >= 8) {
      // A sha256 is 64 characters and the logs print only the first 12, so let a
      // unique prefix stand in for the whole id. Ambiguity is an error, not a guess.
      const matches = (await db.archiveVerifiedBlobs(500)).filter(row => String(row.blob_id).startsWith(wanted));
      if (matches.length > 1) throw new Error(`--blob ${wanted} matches ${matches.length} blobs; give more characters`);
      blob = matches[0] || null;
    }
    candidates = [blob].filter(Boolean);
    if (!candidates.length) throw new Error(`no archived blob matches ${wanted}`);
  } else {
    candidates = await ladderCandidates(db, args.pending || 3);
  }

  if (!candidates.length) {
    console.log('no archived videos waiting for a ladder');
    return;
  }

  if (args.dryRun) {
    console.log('ladder plan (dry run)');
    console.log('---------------------');
    for (const blob of candidates) {
      console.log(`  ${blob.blob_id.slice(0, 12)}…  ${formatBytes(blob.size).padStart(10)}  mime ${blob.mime}  ladder ${blob.ladder_state || 'none'}`);
    }
    console.log('\nA probe is needed for the real heights; run without --dry-run.');
    return;
  }

  let localState = {};
  try { localState = JSON.parse(fs.readFileSync('.tg-login.json', 'utf8')); } catch { localState = {}; }
  const apiId = process.env.TG_API_ID || localState.apiId;
  const apiHash = process.env.TG_API_HASH || localState.apiHash;
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) throw new Error('need TG_API_ID, TG_API_HASH and TG_SESSION');

  const storage = require('../src/storage').getStorage();
  const stager = createStager({
    discord: storage.discord,
    hfPool: storage.hfPool && storage.hfPool(),
    stagingDir: process.env.STAGING_DIR || path.join(os.tmpdir(), 'mparch'),
  });

  const driver = await createMtcuteDriver({ apiId, apiHash, session });
  const me = await driver.self();
  const client = createArchiveClient({ driver, premium: Boolean(me.premium), concurrency: 2, logger: console });
  const { probeMedia, detectVideoEncoder } = require('../src/derivative');
  const encoder = await detectVideoEncoder();
  const ffmpegPath = process.env.HF_FFMPEG_PATH || process.env.FFMPEG_PATH || 'ffmpeg';
  let channel = await loadChannel(db);

  try {
    for (const blob of candidates) {
      console.log(`\n=== ${blob.blob_id.slice(0, 12)}…  ${formatBytes(blob.size)} ===`);
      const sources = await db.archiveSourcesFor(blob.blob_id);
      const usable = sources.find(source => source.storage);
      if (!usable) {
        // Say what was actually found: an empty list and a list of unusable rows
        // are different problems and the first only looks like a missing source.
        const described = sources.length
          ? sources.map(row => `${row.storage || '(no storage)'}${row.reachable ? '' : ' unreachable'}`).join(', ')
          : 'none recorded';
        console.log(`  no reachable source; skipping (sources: ${described})`);
        await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: 'unknown-source' });
        continue;
      }

      await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: 'encoding' });
      const staged = await stager.stage(usable);
      const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mparch-ladder-'));
      try {
        // The staged copy must be the blob we think it is, or the renditions would
        // describe a different video than the one the row points at.
        if (staged.sha256 !== blob.blob_id) {
          console.log(`  staged bytes hashed ${staged.sha256.slice(0, 12)}…, expected ${blob.blob_id.slice(0, 12)}… — skipping`);
          await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: 'quarantine' });
          continue;
        }

        const probe = await probeMedia(staged.filePath);
        if (!probe || !probe.height) {
          console.log('  probe failed (not a readable video); skipping');
          await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: 'unprobeable' });
          continue;
        }

        const plan = planLadder({
          width: probe.width,
          height: probe.height,
          durationSeconds: probe.duration || 0,
          size: staged.size,
          encoder,
          budgetMinutes: args.budgetMinutes,
          maxRungs: args.maxRungs,
        });
        console.log(`  source ${probe.width}x${probe.height} ${Math.round(probe.duration || 0)}s → rungs ${plan.heights.join('/')} (est ${plan.estimatedMinutes} min, ${encoder})`);
        if (!plan.heights.length) {
          await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: `skipped:${plan.reason}` });
          continue;
        }

        const encoded = await runLadder({
          inputFile: staged.filePath, outDir, plan, ffmpegPath, encoder,
          fps: probe.fps, logger: console,
        });
        if (!encoded.renditions.length) {
          await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: 'partial' });
          continue;
        }

        for (const rendition of encoded.renditions) {
          const bytes = await fsp.readFile(rendition.filePath);
          const rungId = crypto.createHash('sha256').update(bytes).digest('hex');
          if (!channel) {
            channel = await client.ensureChannel({ shard: 0, onChannel: async info => { await saveChannel(db, info); } });
          }
          const uploaded = await client.uploadBlob({
            filePath: rendition.filePath,
            blobId: rungId,
            size: rendition.size,
            originalName: `${path.basename(blob.blob_id.slice(0, 8))}-${rendition.height}p.mp4`,
            mime: 'video/mp4',
            channel,
            video: { width: 0, height: rendition.height, duration: probe.duration || 0 },
          });
          for (const part of uploaded.parts) {
            await db.archiveRecordPart({
              blobId: rungId, partNo: part.partNo, channelId: part.channelId,
              messageId: part.messageId, accessHash: part.accessHash, size: part.size, sha256: part.sha256,
            });
          }
          // The blob row must exist before anything references it: the source
          // carries a foreign key into archive_blobs, and writing it first threw 23503
          // after the encode had already finished - losing a real 15-minute encode.
          await db.archiveUpsertBlob({ blobId: rungId, size: rendition.size, mime: 'video/mp4' });
          await db.archiveSetBlobState(rungId, 'verified', { verified_at: Date.now(), parts: uploaded.partCount, part_size: uploaded.partSize });
          await db.archiveUpsertSource({
            name: `rung:${blob.blob_id.slice(0, 12)}:${rendition.height}`,
            blobId: rungId, storage: 'telegram', sourceRef: { height: rendition.height, parent: blob.blob_id },
          });
          await db.archiveUpsertRendition({
            blobId: blob.blob_id, height: rendition.height, size: rendition.size, partBlob: rungId, container: 'mp4',
          });
          console.log(`  archived ${rendition.height}p  ${formatBytes(rendition.size)}  as ${rungId.slice(0, 10)}…`);
        }

        const finalState = encoded.skipped.length ? 'partial' : 'ready';
        await db.archiveSetBlobState(blob.blob_id, null, { ladder_state: finalState });
        if (channel) await saveChannel(db, { ...channel, bytes: (Number(channel.bytes) || 0) });
      } finally {
        await fsp.unlink(staged.filePath).catch(() => {});
        await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } finally {
    await driver.close();
  }
}

main().catch(error => {
  console.error(`ladder failed: ${error.message}`);
  process.exitCode = 1;
});
