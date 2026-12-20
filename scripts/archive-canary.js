'use strict';

// P1 canary: prove the Telegram archive works before pointing a terabyte at it.
//
// Three sizes, chosen because they are the three different code paths:
//   10 MB     - one message, below every limit
//   1900 MiB  - one free-tier message (the largest a free account can send)
//   4200 MiB  - larger than any single message: must split into parts
//
// For each: generate a file, upload it, restore it from Telegram, compare the
// SHA-256, and report throughput. A round-trip mismatch is a hard failure: the
// part planner or the driver is wrong and the backfill must not start.
//
// Usage:
//   node scripts/archive-canary.js              # all three sizes
//   node scripts/archive-canary.js --sizes 10mb,200mb
//   node scripts/archive-canary.js --dry-run     # no Telegram: prints the plan only
//   node scripts/archive-canary.js --keep        # leave the test channel in place
//
// Credentials: TG_SESSION (from scripts/tg-login-code.js) plus TG_API_ID/TG_API_HASH.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { createArchiveClient, createMtcuteDriver } = require('../src/archive/tg');
const { planParts } = require('../src/archive/partPlan');

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const DEFAULT_SIZES = [10 * MiB, 1900 * MiB, 4200 * MiB];

// Write a file of exactly `bytes` bytes without holding it in memory. The content
// is pseudo-random so a truncated or deduplicated upload cannot accidentally
// match: random data never compresses, so byte counts stay honest.
async function generateFile(filePath, bytes) {
  const hash = crypto.createHash('sha256');
  const sink = fs.createWriteStream(filePath);
  let written = 0;
  while (written < bytes) {
    const chunk = crypto.randomBytes(Math.min(8 * MiB, bytes - written));
    hash.update(chunk);
    if (!sink.write(chunk)) await new Promise(resolve => sink.once('drain', resolve));
    written += chunk.length;
  }
  await new Promise(resolve => sink.end(resolve));
  return { size: written, sha256: hash.digest('hex') };
}

function parseSizes(raw) {
  if (!raw) return DEFAULT_SIZES;
  return String(raw).split(',').map(part => {
    const match = /^([\d.]+)\s*(kb|mb|gb|mib|gib)?$/i.exec(part.trim());
    if (!match) throw new Error(`cannot parse size "${part}"`);
    const value = Number(match[1]);
    const unit = (match[2] || 'mb').toLowerCase();
    const factor = unit.startsWith('g') ? GiB : unit.startsWith('k') ? 1024 : MiB;
    return Math.round(value * factor);
  });
}

function mib(bytes) {
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

function parseArgs(argv) {
  const args = { dryRun: false, keep: false, sizes: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--keep') args.keep = true;
    else if (argv[i] === '--sizes') args.sizes = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sizes = parseSizes(args.sizes);

  // The plan is printed first, always: it is the same arithmetic the uploader
  // will use, so a wrong answer is visible before a byte leaves the machine.
  console.log('Telegram archive canary');
  console.log('-----------------------');
  for (const size of sizes) {
    for (const premium of [false, true]) {
      const plan = planParts(size, { premium });
      console.log(
        `  ${mib(size).padStart(11)}  ${premium ? 'premium' : 'free   '}  ` +
        `${String(plan.count).padStart(2)} part(s) of ${mib(plan.partSize)}`
      );
    }
  }

  if (args.dryRun) {
    console.log('\n--dry-run: no credentials used, nothing uploaded.');
    return;
  }

  const apiId = process.env.TG_API_ID;
  const apiHash = process.env.TG_API_HASH;
  const session = process.env.TG_SESSION || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) {
    throw new Error('need TG_API_ID, TG_API_HASH and TG_SESSION (run scripts/tg-login-code.js first)');
  }

  const driver = await createMtcuteDriver({ apiId, apiHash, session });
  const me = await driver.self().catch(() => ({ displayName: 'unknown', premium: false }));
  console.log(`\naccount: ${me.displayName} — ${me.premium ? 'PREMIUM (4 GB messages)' : 'free (2000 MiB messages)'}`);

  const client = createArchiveClient({
    driver,
    premium: Boolean(me.premium),
    concurrency: 2,
    logger: console,
  });

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'mparch-canary-'));

  // Reuse the canary channel between runs. A Telegram account may only own a
  // handful of channels, so creating one per canary run would eventually fail.
  const channelFile = path.resolve('.tg-canary-channel.json');
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(channelFile, 'utf8')); } catch { existing = null; }

  const channel = await client.ensureChannel({
    shard: 0,
    current: existing,
    onChannel: info => {
      console.log(`channel: ${info.title} (id ${info.id})`);
      if (info.state !== 'sealed') {
        try { fs.writeFileSync(channelFile, `${JSON.stringify(info, null, 2)}\n`); } catch { /* best-effort */ }
      }
    },
  });

  const results = [];
  try {
    for (const size of sizes) {
      const label = mib(size);
      const source = path.join(work, `canary-${size}.bin`);
      console.log(`\n=== ${label} ===`);
      process.stdout.write(`  generate … `);
      const generated = await generateFile(source, size);
      console.log(`done (sha256 ${generated.sha256.slice(0, 12)}…)`);

      const uploadStart = Date.now();
      let lastShown = -1;
      const { parts, partCount } = await client.uploadBlob({
        filePath: source,
        blobId: generated.sha256,
        size: generated.size,
        originalName: `canary-${size}.bin`,
        mime: 'application/octet-stream',
        channel,
        onProgress: ({ done, total }) => {
          const percent = Math.floor((done / total) * 100);
          if (percent !== lastShown) { lastShown = percent; process.stdout.write(`\r  upload ${percent}% (${done}/${total} parts)   `); }
        },
      });
      const uploadMs = Date.now() - uploadStart;
      const upRate = (generated.size / MiB) / (uploadMs / 1000);
      console.log(`\r  upload   ${partCount} part(s) in ${(uploadMs / 1000).toFixed(1)}s → ${upRate.toFixed(2)} MiB/s      `);

      const restorePath = path.join(work, `restored-${size}.bin`);
      const restoreStart = Date.now();
      const restored = await client.restoreBlob({ parts, toPath: restorePath, blobId: generated.sha256 });
      const restoreMs = Date.now() - restoreStart;
      const downRate = (restored.bytes / MiB) / (restoreMs / 1000);
      console.log(`  restore  ${mib(restored.bytes)} in ${(restoreMs / 1000).toFixed(1)}s → ${downRate.toFixed(2)} MiB/s`);

      const ok = restored.sha256 === generated.sha256;
      console.log(`  verify   ${ok ? 'PASS' : 'FAIL'} (${restored.sha256.slice(0, 12)}… vs ${generated.sha256.slice(0, 12)}…)`);
      results.push({ size, partCount, ok, upRate, downRate, uploadMs, restoreMs, parts });

      await fsp.unlink(source).catch(() => {});
      await fsp.unlink(restorePath).catch(() => {});
      if (!ok) break;
    }
  } finally {
    if (!args.keep) {
      // The canary's bytes are worthless; leaving them would put random data in
      // the archive forever, which is exactly the mess this system exists to avoid.
      let deleted = 0;
      for (const result of results) {
        try {
          const { deleted: count } = await client.removeParts({ channel, parts: result.parts });
          deleted += count;
        } catch (error) {
          console.log(`  cleanup: could not delete parts of ${mib(result.size)} (${error.message})`);
        }
      }
      console.log(`\ncleanup: deleted ${deleted} test message(s)`);
    } else {
      console.log('\n--keep: test messages left in the channel.');
    }
    await driver.close();
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }

  console.log('\nsummary');
  const allOk = results.length === sizes.length && results.every(r => r.ok);
  for (const result of results) {
    console.log(`  ${mib(result.size).padStart(11)}  ${String(result.partCount).padStart(2)} part(s)  up ${result.upRate.toFixed(1)} MiB/s  down ${result.downRate.toFixed(1)} MiB/s  ${result.ok ? 'verified' : 'MISMATCH'}`);
  }
  const upAvg = results.reduce((sum, r) => sum + r.upRate, 0) / (results.length || 1);
  console.log(`\n  average upload: ${upAvg.toFixed(2)} MiB/s`);
  // The phase gate from the plan: below this, the Go sidecar becomes plan B.
  // Two different questions, deliberately reported separately:
  //   correctness — did the bytes survive the round trip? (gate for P5)
  //   throughput  — is this machine's link fast enough? (only meaningful when
  //                 run on the runner; a home connection measures your ISP)
  console.log(`  speed gate (>= 8 MiB/s): ${upAvg >= 8 ? 'PASS' : 'FAIL — this link is slow; measure again on the runner'}`);
  console.log(`  verdict: ${allOk ? 'CORRECT — bytes verified, safe to start P5' : 'FAIL — do not start the backfill'}`);
  if (!allOk) process.exitCode = 1;
}

main().catch(error => {
  console.error(`canary failed: ${error.message}`);
  process.exitCode = 1;
});
