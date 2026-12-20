'use strict';

// Phase 2 — scan the metadata backend into the archive manifest.
//
// Dry-run by default: it prints what it *would* record and writes nothing. Pass
// --apply to persist. Either way it only touches archive_* tables; `files` is read
// and never written, and no byte is fetched (hashing happens in P4).
//
// Usage:
//   node scripts/archive-scan.js                 # dry run against the live backend
//   node scripts/archive-scan.js --apply         # record blobs + sources
//   node scripts/archive-scan.js --limit 50 --apply
//   node scripts/archive-scan.js --json          # machine-readable
//
// Backend: SQLite locally, Supabase when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
// are set (the same rule as the rest of the app).

const { scan } = require('../src/archive/scan');
const { formatManifest } = require('../src/archive/manifest');
const { formatReport, formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = { apply: false, json: false, limit: Infinity, max: Infinity, page: 200, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--quiet') args.quiet = true;
    else if (arg === '--limit') args.limit = Math.max(1, parseInt(argv[++i], 10) || Infinity);
    else if (arg === '--max') args.max = Math.max(1, parseInt(argv[++i], 10) || Infinity);
    else if (arg === '--page') args.page = Math.max(1, Math.min(200, parseInt(argv[++i], 10) || 200));
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-scan.js [--apply] [--limit n] [--max n] [--json]');
    return;
  }

  const db = require('../src/dbAdapter');
  const dryRun = !args.apply;

  const result = await scan(db, {
    dryRun,
    limit: args.limit,
    max: args.max,
    page: args.page,
    onProgress: args.quiet || args.json ? undefined : ({ phase, size, blobId, sources }) => {
      if (phase === 'write' || phase === 'plan') process.stdout.write('.');
      else if (phase === 'skip-needs-hash') process.stdout.write('h');
    },
  });
  if (!args.quiet && !args.json) process.stdout.write('\n');

  if (args.json) {
    console.log(JSON.stringify({
      backend: db.backend,
      dryRun,
      stats: result.manifest.stats,
      applied: result.applied,
      unarchivable: result.manifest.unarchivable.slice(0, 50),
    }, null, 2));
    return;
  }

  console.log(formatManifest(result.manifest, formatBytes));
  console.log('');
  console.log('recorded');
  console.log('--------');
  console.log(`  blobs created      ${result.applied.blobsCreated}`);
  console.log(`  blobs already      ${result.applied.blobsExisting}${result.applied.verified ? ` (${result.applied.verified} verified)` : ''}`);
  console.log(`  sources written    ${result.applied.sourcesWritten}`);
  console.log(`  deferred (no hash) ${result.applied.skipped}  → resolved by the stager in P4`);
  console.log('');

  if (dryRun) {
    console.log('DRY RUN — nothing written. Re-run with --apply to record this manifest.');
    console.log('Legend: . = manifest entry, h = deferred (needs a hash)');
  } else {
    const stats = await db.archiveStats();
    console.log('archive tables now hold');
    for (const row of stats.byState) {
      console.log(`  ${String(row.state).padEnd(12)} ${String(row.files).padStart(6)} blob(s)  ${formatBytes(row.bytes)}`);
    }
    console.log(`  parts        ${stats.parts.parts} message(s)  ${formatBytes(stats.parts.bytes)}`);
    console.log(`  sources      ${stats.sources.total} (${stats.sources.reachable} reachable)`);
  }
  console.log(`\nbackend: ${db.backend}`);
}

main().catch(error => {
  console.error(`scan failed: ${error.message}`);
  process.exitCode = 1;
});
