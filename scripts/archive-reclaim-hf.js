'use strict';
// Reclaim MewPocket hot-copy space once a file's bytes are provably safe in
// Telegram.
//
// Deletes the SERVING original — HuggingFace object and/or Discord message —
// for VIDEOS ONLY, once every gate passes. Images and previews are never
// touched: images stay hot by policy, and previews/renditions are what keeps
// serving alive after the original is gone.
//
// The gates, in order, for every candidate:
//   1. the file's blob is verified in the archive (parts recorded, addressable),
//   2. a round trip happens RIGHT NOW: bytes are pulled back out of Telegram and
//      hashed — a recorded hash alone is not proof the messages still exist,
//   3. for HF videos, the ladder has produced renditions; for Discord videos the
//      derivative preview must be ready — either way the app must have something
//      to serve once the original is gone (the proven original_dropped fallback).
// Only then is the hot copy deleted (HF object via pool, Discord message via
// the storage facade) and the row flagged original_dropped, exactly like the
// existing derivative economy.
//
// Usage:
//   node scripts/archive-reclaim-hf.js [--dry-run|--apply] [--max 5]
//        [--min-size-mb 8] [--no-require-preview]

const fs = require('fs');

const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = {
    dryRun: true,
    max: 5,
    minSize: 8 * 1024 * 1024,
    requirePreview: process.env.ARCHIVE_SERVE !== '1',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply') args.dryRun = false;
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--max') args.max = Math.max(1, parseInt(argv[++i], 10) || 5);
    else if (argv[i] === '--min-size-mb') args.minSize = Math.max(0, parseInt(argv[++i], 10) || 0) * 1024 * 1024;
    else if (argv[i] === '--no-require-preview') args.requirePreview = false;
    else if (argv[i] === '--require-preview') args.requirePreview = true;
    else if (argv[i] === '--help' || args[i] === '-h') args.help = true;
  }
  return args;
}

function telegramCredentials() {
  const local = fs.existsSync('.tg-login.json') ? JSON.parse(fs.readFileSync('.tg-login.json', 'utf8')) : {};
  const apiId = process.env.TG_API_ID || local.apiId;
  const apiHash = process.env.TG_API_HASH || local.apiHash;
  const botTokens = process.env.TG_BOT_TOKENS || '';
  const session = process.env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  if (!apiId || !apiHash || (!botTokens && !session)) throw new Error('no Telegram credentials');
  return { apiId, apiHash, botTokens, session };
}

// Startup report so an operator can see at a glance whether every credential
// group the reclaim needs is present, or which one must be supplied.
function credentialReport() {
  const check = (label, ok, note) => `${ok ? 'ok  ' : 'MISS'} ${label}${note ? ` — ${note}` : ''}`;
  const lines = [];
  let creds;
  try {
    creds = telegramCredentials();
  } catch (err) {
    lines.push(check('Telegram (TG_API_ID/TG_API_HASH/TG_SESSION)', false, err.message));
    return lines;
  }
  lines.push(check('Telegram', Boolean(creds.apiId && creds.apiHash && (creds.botTokens || creds.session))));
  const dbUrl = process.env.SUPABASE_URL || process.env.HUB_SUPABASE_URL;
  const dbKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPA_SUPABASE_SERVICE_ROLE_KEY;
  lines.push(check('Supabase metadata (URL + service key)', Boolean(dbUrl && dbKey),
    dbUrl && dbKey ? '' : 'set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY'));
  let bots = 0;
  try { bots = parseBotTokenCount(); } catch { /* reported below */ }
  lines.push(check('Discord bots (DISCORD_BOTS)', bots > 0, bots ? `${bots} bot(s)` : 'the hub runtime writes this; the reclaim reads rows only'));
  let hfAccounts = 0;
  try {
    hfAccounts = (JSON.parse(process.env.HF_ACCOUNTS || '[]')).length;
  } catch { /* reported below */ }
  lines.push(check('HuggingFace accounts (HF_ACCOUNTS)', hfAccounts > 0, hfAccounts ? `${hfAccounts} account(s)` : 'large-path reclaims need this'));
  return lines;
}

function parseBotTokenCount() {
  const raw = process.env.DISCORD_BOTS || process.env.HUB_DISCORD_BOTS || '';
  if (!raw) return 0;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed.filter(b => b && b.token).length : 0;
}

// Two candidate classes:
//   - served VIDEOS: files rows (HF- or Discord-backed) whose sha256 is a
//     verified archive blob. Deletion needs the preview fallback to be ready
//     so the app keeps serving after the original is gone.
//   - orphans: HF objects the crawler found that no files row knows about. They
//     are not served by anything, so once the archive copy round-trips they are
//     the safest and largest reclaim of all. (Unchanged by videos-only policy:
//     an orphan's type is unknown, and it serves nothing.)
async function candidates(db) {
  const servedRows = await db.rawSelect('files',
    'select=name,size,sha256,mime,storage,account_id,object_key,bot_id,channel_id,message_id,'
    + 'preview_key,preview_url,preview_status,preview_renditions,original_dropped'
    + '&status=eq.ready&order=uploaded_at.desc&limit=1000');
  const byHash = new Map();
  for (const row of servedRows) {
    const key = String(row.sha256 || '').toLowerCase();
    if (!key) continue;
    if (!byHash.has(key)) byHash.set(key, []);
    byHash.get(key).push(row);
  }

  const blobs = await db.archiveVerifiedBlobs(500);
  const out = [];
  for (const blob of blobs) {
    const rows = (byHash.get(String(blob.blob_id)) || [])
      // Videos only, per policy: images keep their hot copies, and previews/
      // renditions are separate objects that are never candidates here.
      .filter(row => String(row.mime || '').toLowerCase().startsWith('video/'));
    if (!rows.length) continue;
    const sources = await db.archiveSourcesFor(blob.blob_id);
    const hfSource = sources.find(source => String(source.storage || '').startsWith('hf')
      && source.source_ref && !source.source_ref.includes('"objectKey":"undefined"'));
    let ref = null;
    if (hfSource) {
      try { ref = JSON.parse(hfSource.source_ref || 'null'); } catch { ref = null; }
    }
    out.push({ blob, rows, ref });
  }
  return out;
}

// Delete one row's hot copy. HF rows go object-by-object (previews/renditions
// stay); Discord rows lose their message. 404 counts as success: the bytes are
// already gone, which is the state we wanted.
async function deleteHotCopy({ pool, discord, row }) {
  if (row.storage === 'hf') {
    const account = row.account_id;
    try {
      await pool.removeObject(account, row.object_key, Number(row.size) || 0);
      return { ok: true, note: 'HF object deleted' };
    } catch (error) {
      const msg = String(error.message || error);
      if (/(^|[^0-9])404([^0-9]|$)|not found|no such key/i.test(msg)) {
        return { ok: true, note: 'HF object already absent (404)' };
      }
      return { ok: false, note: `HF delete failed: ${msg.slice(0, 80)}` };
    }
  }
  try {
    await discord.remove(row);
    return { ok: true, note: 'Discord message deleted' };
  } catch (error) {
    const msg = String(error.message || error);
    if (/(^|[^0-9])404([^0-9]|$)|Unknown Discord bot/i.test(msg)) {
      return { ok: true, note: 'Discord message already absent' };
    }
    return { ok: false, note: `Discord delete failed: ${msg.slice(0, 80)}` };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-reclaim-hf.js [--dry-run|--apply] [--max 5] [--min-size-mb 8] [--no-require-preview]');
    return;
  }

  console.log('credentials:');
  for (const line of credentialReport()) console.log(`  ${line}`);

  const db = require('../src/dbAdapter');
  const mediaCache = require('../src/mediaCache');
  const storage = require('../src/storage').getStorage();
  const entries = (await candidates(db))
    .map(entry => ({
      ...entry,
      rows: entry.rows.filter(row => Number(row.size || entry.blob.size) >= args.minSize
        && !(row.original_dropped)),
    }))
    .filter(entry => entry.rows.length)
    .sort((a, b) => Number(b.blob.size) - Number(a.blob.size))
    .slice(0, args.max);
  if (!entries.length) {
    console.log('no reclaimable files: no video has a verified archive copy big enough');
    return;
  }

  const { createMtcuteDriver, createBotPoolDriver, parseBotTokens, createArchiveClient } = require('../src/archive/tg');
  const { verifyBlob } = require('../src/archive/restore');

  const creds = telegramCredentials();
  const botTokens = parseBotTokens(creds.botTokens || '');
  const driver = botTokens.length
    ? await createBotPoolDriver({ apiId: creds.apiId, apiHash: creds.apiHash, botTokens, session: creds.session })
    : await createMtcuteDriver(creds);
  let freed = 0;
  let reclaimed = 0;
  try {
    const me = await driver.self();
    const client = createArchiveClient({ driver, premium: Boolean(me.premium), concurrency: 1, logger: console });

    for (const { blob, rows, ref } of entries) {
      const label = `${String(rows[0].name).slice(0, 24)}… ${formatBytes(Number(blob.size) || 0)}${rows.length > 1 ? ` (+${rows.length - 1} dedup)` : ''}`;

      // Gate 2 is live, not recorded: restore the bytes and hash them now.
      const outcome = await verifyBlob({ db, client, blobId: blob.blob_id });
      if (!outcome.ok) {
        console.log(`keep  ${label}  round trip FAILED (${outcome.error || 'hash mismatch'}) — hot copies stay`);
        continue;
      }

      const deletions = [];
      for (const row of rows) {
        if (args.requirePreview) {
          // Gate 3: after the original is gone the app must still serve
          // something. HF videos also wait for the archive ladder (their
          // serving fallback is the ladder's rendition); Discord videos fall
          // back to the derivative preview, which is ready by now.
          if (row.storage === 'hf' && !(await db.archiveRenditionsFor(blob.blob_id)).length) {
            console.log(`keep  ${row.name.slice(0, 32)}…  no renditions yet — HF copy stays until the ladder runs`);
            continue;
          }
          if (row.preview_status !== 'ready') {
            console.log(`keep  ${row.name.slice(0, 32)}…  no ready preview to serve instead — hot copy stays`);
            continue;
          }
        }
        deletions.push(row);
      }
      if (!deletions.length) continue;

      if (args.dryRun) {
        for (const row of deletions) {
          const where = row.storage === 'hf' ? `HF object ${String(row.object_key).slice(0, 24)}…` : `Discord msg ${row.message_id}`;
          console.log(`would reclaim ${row.name.slice(0, 32)}…  ${formatBytes(Number(row.size) || 0)}  (${where}, round trip ok)`);
        }
        freed += deletions.reduce((sum, row) => sum + (Number(row.size) || 0), 0);
        continue;
      }

      for (const row of deletions) {
        const result = await deleteHotCopy({ pool: storage.hfPool && storage.hfPool(), discord: storage.discord, row });
        if (!result.ok) {
          console.log(`keep  ${row.name.slice(0, 32)}…  ${result.note}`);
          continue;
        }
        await db.setFilePreview(row.name, { originalDropped: true });
        await mediaCache.invalidate(row.name).catch(() => {});
        console.log(`reclaimed ${row.name.slice(0, 32)}…  ${formatBytes(Number(row.size) || 0)}  (${result.note})`);
        freed += Number(row.size) || 0;
        reclaimed += 1;
      }
    }
  } finally {
    await driver.close().catch(() => {});
  }

  console.log(`\n${args.dryRun ? 'dry run: would free' : 'freed'} ${formatBytes(freed)} from MewPocket hot storage (${reclaimed} hot copy(ies) deleted)`);
  if (args.dryRun) console.log('run again with --apply to delete for real');
}

main().catch(error => {
  console.error(`reclaim failed: ${error.message}`);
  process.exitCode = 1;
});
