'use strict';

// Phase 7/8 — take a file back out of Telegram, or check that it is still intact.
//
// Usage:
//   node scripts/archive-restore.js --name aBcD1234 --out ./restored.bin
//   node scripts/archive-restore.js --blob <sha256> --out ./restored.bin
//   node scripts/archive-restore.js --audit 5
//
// Every restore ends with the same check: the concatenated bytes must hash to the
// blob id. A mismatch exits non-zero, because it means the archive and the index
// disagree about what is stored.

const fs = require('fs');
const path = require('path');

const { restoreBlob, restoreByName } = require('../src/archive/restore');
const { audit } = require('../src/archive/audit');
const { createArchiveClient, createMtcuteDriver } = require('../src/archive/tg');
const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = { name: null, blob: null, out: null, audit: 0, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--name') args.name = argv[++i];
    else if (arg === '--blob') args.blob = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--audit') args.audit = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (arg === '--json') args.json = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.name && !args.blob && !args.audit)) {
    console.log('Usage: node scripts/archive-restore.js (--name <file> | --blob <sha256>) --out <path>');
    console.log('       node scripts/archive-restore.js --audit <count>');
    return;
  }

  const db = require('../src/dbAdapter');
  let localState = {};
  try { localState = JSON.parse(fs.readFileSync('.tg-login.json', 'utf8')); } catch { localState = {}; }
  const apiId = process.env.TG_API_ID || localState.apiId;
  const apiHash = process.env.TG_API_HASH || localState.apiHash;
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) throw new Error('need TG_API_ID, TG_API_HASH and TG_SESSION');

  const driver = await createMtcuteDriver({ apiId, apiHash, session });
  const client = createArchiveClient({ driver, premium: true, logger: console });

  try {
    if (args.audit) {
      const result = await audit({
        db, client, count: args.audit,
        onResult: row => console.log(`  ${row.ok ? 'ok  ' : 'FAIL'} ${String(row.blobId).slice(0, 12)}…  ${row.bytes ? formatBytes(row.bytes) : row.error || ''}`),
      });
      if (args.json) console.log(JSON.stringify(result, null, 2));
      console.log(`\naudit: ${result.checked} checked, ${result.passed} passed, ${result.failures} failed (${formatBytes(result.bytes)})`);
      if (result.failures) {
        console.log('A failure means a part is damaged: re-upload that blob from a live source.');
        process.exitCode = 1;
      }
      return;
    }

    const out = path.resolve(args.out || `restored-${Date.now()}.bin`);
    const onProgress = ({ done, total }) => process.stdout.write(`\r  part ${done}/${total}   `);
    const result = args.name
      ? await restoreByName({ db, client, name: args.name, toPath: out, onProgress })
      : await restoreBlob({ db, client, blobId: args.blob, toPath: out, onProgress });
    process.stdout.write('\n');
    console.log(`restored ${formatBytes(result.bytes)} → ${out}`);
    console.log(`sha256   ${result.sha256}`);
    if (result.sha256 !== result.blobId) {
      console.log('MISMATCH: the restored bytes are not the archived blob');
      process.exitCode = 1;
    } else {
      console.log('verified: matches the blob id');
    }
  } finally {
    await driver.close();
  }
}

main().catch(error => {
  console.error(`restore failed: ${error.message}`);
  process.exitCode = 1;
});
