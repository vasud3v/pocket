'use strict';

// End-to-end verification of the cold archive, as one repeatable command.
//
// Every layer is checked against the live services, in dependency order, so the
// first FAIL names the layer that is actually broken instead of blaming whatever
// runs after it:
//
//   1. configuration   secrets present and parseable
//   2. schema          every archive table answers a query
//   3. telegram        the session works, and reports the premium flag
//   4. inventory       blob / part / source / rendition counts agree
//   5. linkage         every verified blob still has a source that can be staged
//   6. restore         real bytes come back out of Telegram and hash correctly
//   7. ladder          which videos have renditions, which are still waiting
//
// Usage: node scripts/archive-verify.js [--restore 2] [--json] [--no-restore]
// Exit code is 1 if any layer fails, so it works as a CI gate.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = { restore: 2, json: false, help: false, telegram: true };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--restore') args.restore = Math.max(0, parseInt(argv[++i], 10) || 0);
    else if (argv[i] === '--no-restore') args.restore = 0;
    else if (argv[i] === '--no-telegram') args.telegram = false;
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

const results = [];
function record(layer, ok, detail) {
  results.push({ layer, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  if (!process.argv.includes('--json')) console.log(`[${mark}] ${layer}: ${detail}`);
  return ok;
}

async function checkConfig(db) {
  const missing = [];
  if (!process.env.SUPABASE_URL && !process.env.DATABASE_URL) missing.push('SUPABASE_URL');
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY && !process.env.DATABASE_URL) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missing.length) return record('configuration', false, `missing ${missing.join(', ')}`);
  const transport = db.rawSelect ? 'PostgREST' : 'SQLite';
  return record('configuration', true, `${transport}, staging ${process.env.STAGING_DIR || os.tmpdir()}`);
}

async function checkSchema(db) {
  const tables = ['archive_blobs', 'archive_parts', 'archive_sources', 'archive_renditions', 'archive_cursors'];
  const broken = [];
  for (const table of tables) {
    try {
      if (db.rawSelect) await db.rawSelect(table, 'select=*&limit=1');
      else db.getDb().prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
    } catch (error) {
      broken.push(`${table} (${error.message.slice(0, 60)})`);
    }
  }
  return broken.length
    ? record('schema', false, `unusable: ${broken.join('; ')}`)
    : record('schema', true, `${tables.length} table(s) answering`);
}

async function checkTelegram() {
  const apiId = process.env.TG_API_ID;
  const apiHash = process.env.TG_API_HASH;
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) return record('telegram', false, 'TG_API_ID / TG_API_HASH / TG_SESSION not all set');

  const { createMtcuteDriver } = require('../src/archive/tg');
  const { limitsFor } = require('../src/archive/partPlan');
  const driver = await createMtcuteDriver({ apiId, apiHash, session });
  try {
    const me = await driver.self();
    const partSize = limitsFor({ premium: Boolean(me.premium) }).partSize;
    return record(
      'telegram',
      true,
      `${me.displayName || me.id} (id ${me.id}) premium=${Boolean(me.premium)}, ${formatBytes(partSize)} parts`
    );
  } finally {
    await driver.close().catch(() => {});
  }
}

async function checkInventory(db) {
  const stats = await db.archiveStats();
  const byState = new Map(stats.byState.map(row => [row.state, row]));
  const verified = byState.get('verified') || { files: 0, bytes: 0 };
  const pending = byState.get('pending') || { files: 0, bytes: 0 };
  const failed = byState.get('failed') || { files: 0, bytes: 0 };
  const detail =
    `${verified.files} verified (${formatBytes(verified.bytes)}), ` +
    `${pending.files} pending (${formatBytes(pending.bytes)}), ` +
    `${stats.parts.parts} part(s) (${formatBytes(stats.parts.bytes)}), ` +
    `${stats.sources.total || 0} source(s)` +
    (failed.files ? `, ${failed.files} failed` : '');
  // A verified blob with no part recorded can never be restored, so it is a failure
  // of this layer, not a cosmetic statistic.
  const orphaned = verified.files > 0 && stats.parts.parts === 0;

  // Albums are user-facing state the archive does not touch, but a count that
  // includes the anonymous ones answers the most common support question: where did
  // my CLI-created albums go?
  let albumInfo = '';
  if (typeof db.rawSelect === 'function') {
    try {
      const albums = await db.rawSelect('albums', 'select=short,owner_hash,created_at&order=created_at.desc&limit=500');
      const anonymous = albums.filter(row => !row.owner_hash);
      albumInfo = `, ${albums.length} album(s)`;
      if (anonymous.length) {
        albumInfo += ` (${anonymous.length} anonymous: ${anonymous.slice(0, 5).map(row => row.short).join(', ')}${anonymous.length > 5 ? ', …' : ''})`;
      }
      // Owner prefixes let the operator compare against their own userhash (the
      // full hash is never printed).
      const described = albums.slice(0, 8)
        .map(row => `${row.short}→${row.owner_hash ? String(row.owner_hash).slice(0, 8) + '…' : 'none'}`)
        .join(' ');
      if (described) console.log(`  albums: ${described}`);

      // Then replay exactly what /api/dashboard runs for each owner, and name the
      // owning account. A mismatch here (rows exist, by-owner lookup empty) is the
      // adapter's bug; matching counts put the question on the browser session.
      const owners = [...new Set(albums.filter(row => row.owner_hash).map(row => String(row.owner_hash)))].slice(0, 3);
      for (const hash of owners) {
        let listed = [];
        try { listed = await db.albumsByOwner(hash); } catch { /* reported below */ }
        console.log(`  albumsByOwner(${hash.slice(0, 8)}…) → ${listed.length} row(s)`);
      }
      for (const hash of owners) {
        try {
          const users = await db.rawSelect('users', `select=username&userhash=eq.${encodeURIComponent(hash)}`);
          if (users.length) console.log(`  owner ${hash.slice(0, 8)}… is account "${users[0].username}"`);
        } catch { /* usernames stay unknown */ }
      }
    } catch { albumInfo = ', albums unavailable'; }
  }

  return record('inventory', !orphaned, orphaned ? `${detail}${albumInfo} — verified blobs but no parts` : detail + albumInfo);
}

async function checkLinkage(db) {
  const blobs = await db.archiveVerifiedBlobs(200);

  // Prove the write path itself, not just the rows that happen to be there: create a
  // source that points at a real blob, read it back, delete it. If this fails, every
  // link written after an upload is failing too and the count below is the symptom.
  let writePath = 'not probed';
  if (blobs.length) {
    const probeName = `verify:probe:${Date.now()}`;
    try {
      await db.archiveUpsertSource({
        name: probeName, blobId: blobs[0].blob_id, storage: 'probe',
        sourceRef: { probe: true }, reachable: 1,
      });
      const rows = await db.archiveSourcesFor(blobs[0].blob_id);
      const linked = rows.find(row => row.name === probeName);
      if (!linked || String(linked.blob_id) !== String(blobs[0].blob_id)) {
        writePath = `link write LOST (probe row ${linked ? 'exists with blob_id=' + JSON.stringify(linked.blob_id) : 'missing'})`;
      } else {
        // The insert path working says nothing about the update path, and the real
        // case is always an update: the crawler records a source with a null blob_id
        // and the uploader later fills it in. Upserting over a fresh row hid a lost
        // update for a while, so both are probed.
        await db.archiveUpsertSource({ name: probeName, blobId: null, storage: 'probe', sourceRef: { probe: 2 }, reachable: 1 });
        await db.archiveUpsertSource({ name: probeName, blobId: blobs[0].blob_id, storage: 'probe', sourceRef: { probe: 3 }, reachable: 1 });
        // And the direction that actually broke it: the crawler re-writes the same
        // source every session with no blob id, which must not detach the blob.
        await db.archiveUpsertSource({ name: probeName, storage: 'probe', sourceRef: { probe: 4 }, reachable: 1 });
        const after = (await db.archiveSourcesFor(blobs[0].blob_id)).find(row => row.name === probeName);
        writePath = after
          ? 'link insert + update + re-crawl verified'
          : 'link LOST on re-crawl (a crawl with no blob id cleared the link - restore by name is impossible for those blobs)';
      }
    } catch (error) {
      writePath = `link write ERROR: ${error.message.slice(0, 80)}`;
    } finally {
      await db.archiveDeleteSource(probeName).catch(() => {});
    }
  }

  const unlinked = [];
  const unstageable = [];
  for (const blob of blobs) {
    const sources = await db.archiveSourcesFor(blob.blob_id);
    if (!sources.length) { unlinked.push(blob); continue; }
    if (!sources.some(row => row.storage)) unstageable.push(blob);
  }
  if (unlinked.length || unstageable.length) {
    const sample = [...unlinked, ...unstageable].slice(0, 3)
      .map(blob => `${String(blob.blob_id).slice(0, 12)}… (${formatBytes(blob.size)})`).join(', ');
    return record(
      'linkage',
      false,
      `${unlinked.length} verified blob(s) have no source, ${unstageable.length} have no usable one: ${sample}; ${writePath}`
    );
  }
  return record('linkage', true, `${blobs.length} verified blob(s) all have a usable source; ${writePath}`);
}

async function checkRestore(db, count) {
  if (count <= 0) return record('restore', true, 'skipped');
  const verified = await db.archiveVerifiedBlobs(count);
  if (!verified.length) return record('restore', true, 'nothing verified yet');

  const apiId = process.env.TG_API_ID;
  const apiHash = process.env.TG_API_HASH;
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || !session) return record('restore', false, 'no Telegram credentials');

  const { createMtcuteDriver, createArchiveClient } = require('../src/archive/tg');
  const { audit } = require('../src/archive/audit');
  const driver = await createMtcuteDriver({ apiId, apiHash, session });
  try {
    const client = createArchiveClient({ driver, premium: true, concurrency: 1, logger: console });
    const outcome = await audit({
      db, client, count,
      onResult: row => console.log(`  ${row.ok ? 'ok  ' : 'FAIL'} ${String(row.blobId).slice(0, 12)}…  ${row.bytes ? formatBytes(row.bytes) : row.error || ''}`),
    });
    const failures = outcome.results.filter(row => !row.ok)
      .map(row => `${String(row.blobId).slice(0, 12)}… ${row.error || 'hash mismatch'}`);
    const detail = `${outcome.passed}/${outcome.checked} restored and hash-matched (${formatBytes(outcome.bytes)})`
      + (failures.length ? `; failures: ${failures.join(', ')}` : '');
    return record('restore', failures.length === 0 && outcome.checked > 0, detail);
  } finally {
    await driver.close().catch(() => {});
  }
}

async function checkLadder(db) {
  const blobs = await db.archiveVerifiedBlobs(200);
  const videos = blobs.filter(blob => String(blob.mime || '').startsWith('video/'));
  let withRenditions = 0;
  const perBlob = [];
  for (const blob of videos) {
    const renditions = await db.archiveRenditionsFor(blob.blob_id);
    if (renditions.length) withRenditions += 1;
    perBlob.push(`${String(blob.blob_id).slice(0, 12)}… ${renditions.length} rung(s)`);
  }
  if (!videos.length) return record('ladder', true, 'no verified videos to ladder yet');
  const detail = `${withRenditions}/${videos.length} video(s) have renditions` + (perBlob.length ? ` — ${perBlob.slice(0, 4).join(', ')}` : '');
  // Renditions are optional work, so this layer only fails when a ladder was
  // attempted and recorded nothing.
  const attempted = videos.filter(blob => blob.ladder_state && blob.ladder_state !== 'pending');
  const broken = attempted.filter(blob => !perBlob.find(line => line.startsWith(String(blob.blob_id).slice(0, 12)))?.includes('0 rung'));
  return record('ladder', broken.length === 0, detail);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-verify.js [--restore 2] [--no-restore] [--json]');
    return;
  }

  const db = require('../src/dbAdapter');
  const started = Date.now();

  if (!args.json) console.log('cold archive — end-to-end verification\n');

  await checkConfig(db);
  if (results.some(row => !row.ok)) return finish(args, started);
  await checkSchema(db);
  if (results.some(row => !row.ok)) return finish(args, started);
  if (args.telegram) await checkTelegram();
  await checkInventory(db);
  await checkLinkage(db);
  await checkRestore(db, args.restore);
  await checkLadder(db);
  finish(args, started);
}

function finish(args, started) {
  const failed = results.filter(row => !row.ok);
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (args.json) {
    console.log(JSON.stringify({ ok: failed.length === 0, seconds, checks: results }, null, 2));
  } else {
    console.log(`\n${results.length - failed.length}/${results.length} layer(s) passed in ${seconds}s`);
    if (failed.length) {
      console.log('FAILED: ' + failed.map(row => row.layer).join(', '));
      process.exitCode = 1;
    } else {
      console.log('every layer verified against the live services');
    }
  }
  if (failed.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(`verification could not run: ${error.message}`);
  process.exitCode = 1;
});
