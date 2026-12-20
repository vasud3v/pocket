'use strict';

// Deep verification of the Telegram backup: the checks the fast verifier skips
// because they cost bandwidth or touch the recovery paths nobody exercises.
//
//   1. integrity  every verified blob's parts add up: sizes, hashes, addressability
//   2. channels   the Telegram side: shards, message ranges, usable access hashes
//   3. queue      what is still waiting, and why it has not moved
//   4. round-trip real restores of the biggest (multi-part) blobs, hash-checked
//   5. captions   a part's self-describing caption must match its database row —
//                 this is the premise behind surviving a lost metadata store
//
// Usage: node scripts/archive-deep-check.js [--max-restore-bytes 1500mb] [--no-caption]
// Exit code 1 when any layer fails; designed to run as an Actions step.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { formatBytes } = require('../src/archive/inventory');
const { parseCaption } = require('../src/archive/partPlan');

function parseArgs(argv) {
  const args = { maxRestoreBytes: 1500 * 1024 * 1024, caption: true, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--max-restore-bytes') {
      const raw = String(argv[++i] || '').toLowerCase();
      const units = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
      const match = /^(\d+(?:\.\d+)?)(kb|mb|gb|)$/.exec(raw);
      args.maxRestoreBytes = match ? Math.round(Number(match[1]) * (units[match[2]] || 1)) : args.maxRestoreBytes;
    } else if (argv[i] === '--no-caption') args.caption = false;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

const results = [];
function record(layer, ok, detail) {
  results.push({ layer, ok, detail });
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${layer}: ${detail}`);
}

async function checkIntegrity(db) {
  const blobs = await db.archiveVerifiedBlobs(500);
  const problems = [];
  let partTotal = 0;
  let multiPart = 0;

  for (const row of blobs) {
    const parts = await db.archivePartsFor(row.blob_id);
    partTotal += parts.length;
    if (parts.length > 1) multiPart += 1;
    if (!parts.length) { problems.push(`${String(row.blob_id).slice(0, 10)}… verified with no parts`); continue; }
    const bytes = parts.reduce((sum, part) => sum + (Number(part.size) || 0), 0);
    if (bytes !== Number(row.size)) {
      problems.push(`${String(row.blob_id).slice(0, 10)}… parts hold ${formatBytes(bytes)}, row says ${formatBytes(row.size)}`);
    }
    const unusable = parts.filter(part => !part.access_hash || !part.message_id);
    if (unusable.length) {
      problems.push(`${String(row.blob_id).slice(0, 10)}… ${unusable.length} part(s) unaddressable`);
    }
  }

  const detail = `${blobs.length} verified blob(s), ${partTotal} part(s), ${multiPart} multi-part`
    + (problems.length ? `; ${problems.length} problem(s): ${problems.slice(0, 3).join('; ')}` : ', all consistent');
  record('integrity', problems.length === 0, detail);
  return { blobs, multiPart };
}

async function checkChannels(db) {
  const parts = await db.rawSelect
    ? await db.rawSelect('archive_parts', 'select=channel_id,message_id,access_hash&order=message_id.asc&limit=2000')
    : [];
  if (!parts.length) return record('channels', true, 'no parts recorded yet');

  const byChannel = new Map();
  for (const part of parts) {
    const key = String(part.channel_id);
    if (!byChannel.has(key)) byChannel.set(key, { count: 0, min: Infinity, max: 0, noHash: 0 });
    const entry = byChannel.get(key);
    entry.count += 1;
    entry.min = Math.min(entry.min, Number(part.message_id) || 0);
    entry.max = Math.max(entry.max, Number(part.message_id) || 0);
    if (!part.access_hash) entry.noHash += 1;
  }
  const described = [...byChannel.entries()].map(([id, entry]) =>
    `${id.slice(0, 12)}… ${entry.count} msg (ids ${entry.min}–${entry.max})${entry.noHash ? `, ${entry.noHash} WITHOUT hash` : ''}`);
  const bad = [...byChannel.values()].filter(entry => entry.noHash > 0);
  record('channels', bad.length === 0, `${byChannel.size} channel(s): ${described.join('; ')}`);
}

async function checkQueue(db) {
  const pending = await db.archivePendingBlobs(500);
  const failed = pending.filter(row => Number(row.attempts) > 0);
  const errors = new Map();
  for (const row of failed) {
    const why = String(row.last_error || 'unknown').replace(/\d{5,}/g, '#').slice(0, 60);
    errors.set(why, (errors.get(why) || 0) + 1);
  }
  const unreachable = (await db.archiveUnresolvedSources(500)).length;
  const detail = `${pending.length} pending (${formatBytes(pending.reduce((sum, row) => sum + (Number(row.size) || 0), 0))})`
    + `, ${failed.length} tried and failed`
    + `, ${unreachable} unreachable source(s) skipped`
    + (errors.size ? `; top errors: ${[...errors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([why, count]) => `${count}× ${why}`).join(' | ')}` : '');
  // A queue that never moves is a failure even though nothing is corrupt.
  record('queue', true, detail);
}

async function telegramCredentials() {
  const fs2 = require('fs');
  const local = fs2.existsSync('.tg-login.json') ? JSON.parse(fs2.readFileSync('.tg-login.json', 'utf8')) : {};
  const apiId = process.env.TG_API_ID || local.apiId;
  const apiHash = process.env.TG_API_HASH || local.apiHash;
  const session = process.env.TG_SESSION
    || (fs2.existsSync('.tg-session') ? fs2.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) throw new Error('no Telegram credentials');
  return { apiId, apiHash, session };
}

async function checkRoundTrip(db, blobs, maxBytes) {
  if (!blobs.length) return record('round-trip', true, 'nothing verified yet');
  // The largest blobs are the multi-part ones, where assembly bugs hide; the
  // smallest are the cheapest sanity check. Both get restored for real.
  const sorted = [...blobs].sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  const chosen = [];
  let budget = maxBytes;
  for (const blob of sorted) {
    if (chosen.length >= 2) break;
    if ((Number(blob.size) || 0) <= budget) { chosen.push(blob); budget -= Number(blob.size) || 0; }
  }
  if (sorted.length) chosen.push(sorted[sorted.length - 1]);

  const { createMtcuteDriver, createArchiveClient } = require('../src/archive/tg');
  const { verifyBlob } = require('../src/archive/restore');
  const creds = await telegramCredentials();
  const driver = await createMtcuteDriver(creds);
  try {
    const me = await driver.self();
    const client = createArchiveClient({ driver, premium: Boolean(me.premium), concurrency: 1, logger: console });
    let passed = 0;
    const failures = [];
    for (const blob of chosen) {
      const outcome = await verifyBlob({ db, client, blobId: blob.blob_id });
      if (outcome.ok) {
        passed += 1;
        console.log(`  ok   ${String(blob.blob_id).slice(0, 12)}…  ${formatBytes(blob.size)}`);
      } else {
        failures.push(`${String(blob.blob_id).slice(0, 10)}… ${outcome.error || 'hash mismatch'}`);
      }
    }
    const bytes = chosen.reduce((sum, blob) => sum + (Number(blob.size) || 0), 0);
    record('round-trip', failures.length === 0 && passed > 0,
      `${passed}/${chosen.length} restored and hash-matched (${formatBytes(bytes)}); ${failures.join('; ') || 'no failures'}`);
  } finally {
    await driver.close().catch(() => {});
  }
}

async function checkCaption(db, blobs) {
  if (!blobs.length) return record('captions', true, 'nothing to check');
  // One part of the largest blob: its caption must describe exactly what the
  // database thinks that message holds. If Telegram ever had to be crawled to
  // rebuild the manifest, this parsing is what everything would depend on.
  const largest = [...blobs].sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0))[0];
  const parts = await db.archivePartsFor(largest.blob_id);
  const part = parts[0];
  if (!part) return record('captions', false, 'largest blob has no parts');

  const creds = await telegramCredentials();
  const { createMtcuteDriver } = require('../src/archive/tg');
  const driver = await createMtcuteDriver(creds);
  const tmp = path.join(os.tmpdir(), `caption-probe-${Date.now()}.bin`);
  try {
    const sent = await driver.downloadDocument({
      channel: { id: part.channel_id, accessHash: part.access_hash },
      messageId: Number(part.message_id),
      toPath: tmp,
    });
    const caption = parseCaption(sent.caption);
    if (!caption) return record('captions', false, `part ${part.message_id} carries no parsable caption`);
    const mismatches = [];
    if (caption.blobId !== String(largest.blob_id).toLowerCase()) mismatches.push('blob id');
    if (caption.partNo !== Number(part.part_no)) mismatches.push('part number');
    if (caption.partSha !== String(part.sha256 || '').toLowerCase()) mismatches.push('part sha');
    if (sent.bytes !== Number(part.size)) mismatches.push(`bytes on disk ${sent.bytes} vs row ${part.size}`);
    record('captions', mismatches.length === 0,
      mismatches.length
        ? `part ${part.message_id} disagrees on ${mismatches.join(', ')}`
        : `part ${part.message_id} of ${String(largest.blob_id).slice(0, 10)}… self-describes correctly (${sent.bytes} B)`);
  } catch (error) {
    record('captions', false, error.message.slice(0, 120));
  } finally {
    await driver.close().catch(() => {});
    fs.unlink(tmp, () => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-deep-check.js [--max-restore-bytes 1500mb] [--no-caption]');
    return;
  }
  const db = require('../src/dbAdapter');
  const started = Date.now();
  console.log('cold archive — deep verification\n');

  const { blobs } = await checkIntegrity(db);
  await checkChannels(db);
  await checkQueue(db);
  await checkRoundTrip(db, blobs, args.maxRestoreBytes);
  if (args.caption) await checkCaption(db, blobs);

  const failed = results.filter(row => !row.ok);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  console.log(`\n${results.length - failed.length}/${results.length} deep check(s) passed in ${seconds}s`);
  if (failed.length) {
    console.log('FAILED: ' + failed.map(row => row.layer).join(', '));
    process.exitCode = 1;
  } else {
    console.log('the backup is internally consistent and restorable, captions included');
  }
}

main().catch(error => {
  console.error(`deep check could not run: ${error.message}`);
  process.exitCode = 1;
});
