'use strict';

// Phase 4/5 — copy staged blobs into Telegram and record where each part landed.
//
// This is the only script that uploads. It is resumable: parts already recorded are
// skipped, sources already linked are skipped, and a killed run resumes from the
// same channel.
//
// Usage:
//   node scripts/archive-backfill.js --dry-run          # show the queue, upload nothing
//   node scripts/archive-backfill.js --max-items 20     # small first batch
//   node scripts/archive-backfill.js --max-bytes 200gb  # budget for this run
//
// Credentials: TG_API_ID, TG_API_HASH, TG_SESSION, plus the Discord/HF credentials
// the app already uses. The first live run should be `--max-items 3`.

const fs = require('fs');
const path = require('path');

const { backfill, loadChannel } = require('../src/archive/backfill');
const { createArchiveClient, createArchiveDriverFromEnv, parseBotTokens } = require('../src/archive/tg');
const { createStager } = require('../src/archive/stager');
const { formatBytes } = require('../src/archive/inventory');

function parseSize(raw, fallback) {
  if (!raw) return fallback;
  const match = /^([\d.]+)\s*(b|kb|mb|gb|tb)?$/i.exec(String(raw).trim());
  if (!match) return fallback;
  const value = Number(match[1]);
  const unit = (match[2] || 'b').toLowerCase();
  const factor = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[unit] || 1;
  return Math.round(value * factor);
}

function parseArgs(argv) {
  const args = {
    maxItems: 20,
    maxBytes: null,
    shardIndex: Number(process.env.ARCHIVE_SHARD_INDEX) || 0,
    shardCount: Math.max(1, Number(process.env.ARCHIVE_SHARD_COUNT) || 1),
    botIndex: process.env.ARCHIVE_BOT_INDEX !== undefined && process.env.ARCHIVE_BOT_INDEX !== ''
      ? Number(process.env.ARCHIVE_BOT_INDEX)
      : null,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--max-items') args.maxItems = Math.max(1, parseInt(argv[++i], 10) || 20);
    else if (arg === '--max-bytes') args.maxBytes = parseSize(argv[++i], null);
    else if (arg === '--shard-index') args.shardIndex = Math.max(0, parseInt(argv[++i], 10) || 0);
    else if (arg === '--shard-count') args.shardCount = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (arg === '--bot-index') args.botIndex = Math.max(0, parseInt(argv[++i], 10) || 0);
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-backfill.js [--max-items n] [--max-bytes 50gb] [--dry-run] [--json]');
    return;
  }

  const db = require('../src/dbAdapter');
  const channel = await loadChannel(db);
  const unresolved = await db.archiveUnresolvedSources(args.maxItems);
  const pending = await db.archivePendingBlobs(args.maxItems);

  if (args.dryRun) {
    const stats = await db.archiveStats();
    console.log('archive backfill (dry run)');
    console.log('--------------------------');
    console.log(`  backend            ${db.backend}`);
    console.log(`  channel            ${channel ? `${channel.title || channel.id} (shard ${channel.shard ?? 0})` : 'none yet — one will be created'}`);
    console.log(`  unhashed sources   ${unresolved.length}  (staged and hashed first)`);
    console.log(`  pending blobs      ${pending.length}`);
    console.log(`  budget             ${args.maxBytes ? formatBytes(args.maxBytes) : 'default 50 GiB'}`);
    console.log('');
    for (const row of stats.byState) {
      console.log(`  ${String(row.state).padEnd(12)} ${String(row.files).padStart(6)} blob(s)  ${formatBytes(row.bytes)}`);
    }
    if (!unresolved.length && !pending.length) {
      console.log('\n  nothing queued: run scripts/archive-scan.js --apply and scripts/archive-orphans.js --apply first');
    }
    return;
  }

  // Optional dedicated bot pin per matrix job (spoke-1 -> bot 0, spoke-2 -> bot 1, etc.)
  let driverEnv = process.env;
  if (args.botIndex !== null && Number.isFinite(args.botIndex)) {
    const allTokens = parseBotTokens(process.env.TG_BOT_TOKENS);
    if (allTokens.length) {
      const picked = allTokens[args.botIndex % allTokens.length];
      driverEnv = { ...process.env, TG_BOT_TOKENS: picked };
    }
  }
  const driver = await createArchiveDriverFromEnv({ env: driverEnv, logger: console });
  const stagingDir = process.env.STAGING_DIR || path.join(require('os').tmpdir(), 'mparch');
  const me = await driver.self();
  const envConcurrency = Number(process.env.ARCHIVE_CONCURRENCY);
  const concurrency = Number.isFinite(envConcurrency) && envConcurrency > 0
    ? Math.min(Math.floor(envConcurrency), 8)
    : Math.min(driver.poolSize || 2, 5);
  const client = createArchiveClient({
    driver,
    premium: Boolean(me.premium),
    concurrency: 2,
    stagingDir,
    logger: console,
  });

  const storage = require('../src/storage').getStorage();
  const stager = createStager({
    discord: storage.discord,
    hfPool: storage.hfPool && storage.hfPool(),
    stagingDir,
    logger: console,
  });

  let stopping = false;
  process.once('SIGINT', () => { stopping = true; console.log('[backfill] SIGINT — finishing in-flight uploads...'); });
  process.once('SIGTERM', () => { stopping = true; console.log('[backfill] SIGTERM — finishing in-flight uploads...'); });

  console.log(`account: ${me.displayName} — ${me.premium ? 'premium' : 'free'} | shard: ${args.shardIndex}/${args.shardCount} | workers: ${concurrency}${driver.isPool ? ` (pool=${driver.poolSize})` : ''} | staging: ${stagingDir}`);

  const summary = await backfill({
    db, client, stager,
    options: {
      maxItems: args.maxItems,
      maxBytes: args.maxBytes,
      concurrency,
      shardIndex: args.shardIndex,
      shardCount: args.shardCount,
      shouldStop: () => stopping,
      logger: console,
      onItem: (result, running) => {
        const label = result.outcome.padEnd(14);
        const size = result.bytes ? formatBytes(result.bytes) : '—';
        console.log(`  ${result.tag || ''}${label} ${size.padStart(10)}  ${String(result.blobId || '').slice(0, 10)}  (${running.items} item(s))`);
      },
    },
  });

  console.log('');
  console.log('backfill summary');
  console.log('----------------');
  console.log(`  uploaded        ${summary.uploaded}  ${formatBytes(summary.bytes)} in ${summary.parts} part(s)`);
  console.log(`  deduped         ${summary.deduped}  (same bytes already in Telegram)`);
  console.log(`  failed          ${summary.failed}`);
  console.log(`  quarantined     ${summary.quarantine}  (hash disagreed with the row)`);
  console.log(`  skipped (budget)${summary.skippedBudget}`);
  console.log(`  channel         ${summary.channel ? `${summary.channel.title || summary.channel.id} shard ${summary.channel.shard ?? 0}, ${summary.channel.msgHighWater || 0} msg` : 'none'}`);
  console.log(`  budget left     ${formatBytes(summary.budgetRemaining)}`);
  if (args.json) console.log(JSON.stringify(summary, null, 2));

  await driver.close();
}

main().catch(error => {
  console.error(`backfill failed: ${error.message}`);
  process.exitCode = 1;
});
