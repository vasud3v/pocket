'use strict';

// Phase 3 — find bytes we still hold but the index no longer mentions.
//
// Walks Discord channel history and HuggingFace buckets, compares against the
// `files` table, and reports what only exists in storage. With --apply it records
// those findings as archive sources so the uploader can still copy them.
//
// It deliberately does NOT write `files` rows: inventing names in the table the
// web app serves could collide with a real upload, and a wrong row is worse than
// an unindexed file. The archive can hold the bytes without the app serving them.
//
// Usage:
//   node scripts/archive-orphans.js                     # both sources, dry run
//   node scripts/archive-orphans.js --discord           # discord only
//   node scripts/archive-orphans.js --hf --apply        # record hf findings
//   node scripts/archive-orphans.js --max-pages 5 --include-small
//
// Needs the same Discord/HF credentials the app already uses (DISCORD_BOTS /
// DISCORD_CHANNEL_ID / HF_ACCOUNTS). Read-only against both providers.

const { readAllFiles } = require('../src/archive/scan');
const { reconcile, formatReconciliation } = require('../src/archive/orphans');
const { crawlDiscordChannel, crawlHfBuckets, discordChannelTargets, discordPageFetcher } = require('../src/archive/crawl');
const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = {
    discord: false, hf: false, apply: false, json: false, quiet: false,
    includeSmall: false, maxPages: Infinity, maxObjects: Infinity,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--discord') args.discord = true;
    else if (arg === '--hf') args.hf = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--quiet') args.quiet = true;
    else if (arg === '--include-small') args.includeSmall = true;
    else if (arg === '--max-pages') args.maxPages = Math.max(1, parseInt(argv[++i], 10) || Infinity);
    else if (arg === '--max-objects') args.maxObjects = Math.max(1, parseInt(argv[++i], 10) || Infinity);
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  // Neither flag means both: the common case is "find everything".
  if (!args.discord && !args.hf) { args.discord = true; args.hf = true; }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-orphans.js [--discord] [--hf] [--apply] [--max-pages n] [--max-objects n] [--include-small] [--json]');
    return;
  }

  const db = require('../src/dbAdapter');
  const rows = await readAllFiles(db, { page: 200 });
  if (!args.quiet && !args.json) console.log(`scanning ${rows.length} metadata row(s)\n`);

  const found = { discord: [], hf: [] };

  if (args.discord || args.hf) {
    // Imported lazily: a metadata-only run should not need byte-store config.
    const storage = require('../src/storage').getStorage();

    if (args.discord) {
      const bots = (storage.discord && storage.discord.bots) || [];
      const targets = discordChannelTargets(bots);
      if (!targets.length) {
        if (!args.quiet) console.log('! no Discord bots with a channel configured — skipping discord crawl');
      } else {
        const fetchPage = discordPageFetcher(storage.discord, channelId => {
          const bot = bots.find(b => String(b.channelId) === String(channelId));
          return bot || storage.discord.pickBot();
        });
        for (const target of targets) {
          const result = await crawlDiscordChannel({
            fetchPage,
            channelId: target.channelId,
            botId: target.botIds[0],
            maxPages: args.maxPages,
            onPage: args.quiet || args.json ? null : ({ page, seen }) => {
              if (page % 10 === 0) process.stdout.write(`\r  channel ${target.channelId}: ${page} page(s), ${seen} attachment(s)   `);
            },
          });
          if (!args.quiet && !args.json) process.stdout.write(`\r  channel ${target.channelId}: ${result.pages} page(s), ${result.attachments.length} attachment(s)${result.truncated ? ' (truncated by --max-pages)' : ''}\n`);
          found.discord.push(...result.attachments);
        }
      }
    }

    if (args.hf) {
      const pool = storage.hfPool && storage.hfPool();
      const accounts = (pool && pool.accounts) || [];
      if (!accounts.length) {
        if (!args.quiet) console.log('! no HuggingFace accounts configured — skipping hf crawl');
      } else {
        found.hf = await crawlHfBuckets({
          accounts,
          maxObjectsPerAccount: args.maxObjects,
          onAccount: args.quiet || args.json ? null : ({ accountId, count }) => {
            console.log(`  hf ${accountId}: ${count} object(s)`);
          },
        });
      }
    }
  }

  const result = reconcile({ rows, discord: found.discord, hf: found.hf, includeSmall: args.includeSmall });

  if (args.json) {
    console.log(JSON.stringify({
      backend: db.backend,
      applied: Boolean(args.apply),
      stats: result.stats,
      orphans: result.orphans.slice(0, 200),
      noise: result.noise.slice(0, 50),
    }, null, 2));
  } else {
    console.log('');
    console.log(formatReconciliation(result, formatBytes));
  }

  if (args.apply) {
    let written = 0;
    for (const orphan of result.orphans) {
      await db.archiveUpsertSource({
        name: orphan.name,
        blobId: null,
        storage: orphan.storage,
        sourceRef: orphan.sourceRef,
        reachable: 1,
      });
      written += 1;
    }
    if (!args.json) console.log(`\nrecorded ${written} orphan source(s) — the stager hashes them in P4`);
  } else if (!args.json) {
    console.log('\nDRY RUN — nothing written. Re-run with --apply to record these sources.');
  }

  console.log(`\nbackend: ${db.backend}`);
}

main().catch(error => {
  console.error(`orphan scan failed: ${error.message}`);
  process.exitCode = 1;
});
