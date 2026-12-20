'use strict';

// Phase 0 — read-only archive inventory.
//
// Answers "how much do we actually hold, and how much of it is duplicated"
// without touching a byte store, creating a Telegram account, or writing a row.
// Every later phase (session count, part budget, whether a 4K rung is worth it)
// is scheduled from the numbers this prints.
//
// Usage:
//   node scripts/archive-inventory.js                 # human report
//   node scripts/archive-inventory.js --json           # machine-readable
//   node scripts/archive-inventory.js --out inv.json   # also save the dump
//   node scripts/archive-inventory.js --page 200       # rows per request (<=200)
//
// It uses the same adapter the app uses, so it reads SQLite when run locally and
// Supabase when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set. Only SELECTs.

const fs = require('fs');
const path = require('path');

const PAGE_LIMIT = 200; // adminQuery caps at 200 per request

function parseArgs(argv) {
  const args = { json: false, out: null, page: PAGE_LIMIT, max: Infinity };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--page') args.page = Math.max(1, Math.min(PAGE_LIMIT, parseInt(argv[++i], 10) || PAGE_LIMIT));
    else if (arg === '--max') args.max = Math.max(1, parseInt(argv[++i], 10) || Infinity);
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

// adminQuery is synchronous on SQLite and async on Supabase; awaiting both is
// the whole trick and keeps this script backend-agnostic.
async function readAllFiles({ page, max }) {
  const db = require('../src/dbAdapter');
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
  return rows.slice(0, max === Infinity ? rows.length : max);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-inventory.js [--json] [--out file] [--page n] [--max n]');
    return;
  }
  const { analyse, formatReport } = require('../src/archive/inventory');
  const db = require('../src/dbAdapter');

  const rows = await readAllFiles(args);
  const report = analyse(rows, { now: Date.now() });
  report.backend = db.backend || 'unknown';

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(formatReport(report));
    console.log('');
    console.log(`backend: ${report.backend}`);
  }

  if (args.out) {
    const target = path.resolve(args.out);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\nsaved: ${target}`);
  }

  // Nothing above this line writes to a database or a byte store. Say so, so a
  // future reader never wonders whether running it was safe.
  console.log('\n(no rows written, no bytes fetched)');
}

main().catch(err => {
  console.error(`inventory failed: ${err.message}`);
  process.exitCode = 1;
});

module.exports = { readAllFiles, parseArgs };
