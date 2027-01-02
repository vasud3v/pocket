'use strict';

// One-shot storyboard backfill script.
// Scans videos missing a real http(s):// storyboard (including any rows that
// only have mock /__mock_cdn/ URLs) and generates them via the existing
// storyboard.js pipeline without touching videos that already have thumbnails.
//
// Usage:
//   node scripts/backfill-storyboards.js --dry-run
//   node scripts/backfill-storyboards.js --limit 10
//   node scripts/backfill-storyboards.js --file db732a40.ts

require('../bootstrap');
require('../src/loadEnv').load();

const db = require('../src/dbAdapter');
const storyboard = require('../src/storyboard');
const storyboardDiscord = require('../src/storyboardDiscord');

function parseArgs(argv) {
  const opts = { dryRun: false, limit: 25, file: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--limit') opts.limit = Math.max(1, Number(argv[++i]) || 25);
    else if (a === '--file') opts.file = String(argv[++i] || '').trim();
  }
  return opts;
}

async function waitForIdle(maxMs = 120_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const st = storyboard.metrics ? storyboard.metrics() : { active: 0, queued: 0, pending: 0 };
    if (!st.active && !st.queued && !st.pending) return;
    await new Promise(r => setTimeout(r, 1500));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const backed = await storyboardDiscord.listBackedFileNames();
  console.log(`[backfill] videos with real storyboards: ${backed.size}`);

  let targets = [];
  if (opts.file) {
    targets = [opts.file];
  } else {
    const rows = (typeof db.recentFiles === 'function') ? await db.recentFiles(500) : [];
    for (const row of rows || []) {
      if (!row || !row.name) continue;
      if (!storyboard.isVideoRow(row)) continue;
      if (backed.has(row.name)) continue;
      targets.push(row.name);
      if (targets.length >= opts.limit) break;
    }
  }

  console.log(`[backfill] missing targets (${targets.length}): ${targets.join(', ') || 'none'}`);
  if (opts.dryRun || !targets.length) return;

  let scheduled = 0;
  for (const name of targets) {
    const res = await storyboard.warm(name);
    console.log(`[backfill] ${name} -> ${res}`);
    if (res === 'scheduled') scheduled += 1;
  }

  if (scheduled > 0) {
    console.log(`[backfill] waiting for ${scheduled} storyboard job(s) to finish…`);
    await waitForIdle();
    const finalStats = storyboard.metrics ? storyboard.metrics() : {};
    console.log(`[backfill] done:`, finalStats);
  }
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('[backfill] failed:', err && err.message || err);
    process.exit(1);
  });
