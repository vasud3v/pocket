'use strict';

// The Telegram cold-archive session, run INSIDE the hub leg of
// catbox-fleet.yml instead of as its own workflow.
//
// Why here: the archive is metadata-bound (Supabase) and byte-bound
// (Telegram) and nothing else. As a separate workflow it needed its own
// runner, its own chain, and its own watchdog slot — three things to break,
// and a chain that died whenever the metadata leg restarted under it. The hub
// leg is already a 5h30m Windows session that only starts once Supabase is
// up, so the archive simply rides along: this process loops until the hub
// session ends, re-running each step and sleeping through transient outages.
//
// One cycle, in order (each step is the same script the old workflow ran):
//   preflight -> scan -> orphans -> backfill -> ladder -> audit -> verify
// A failed step is logged and the cycle continues to the next one; the next
// cycle retries. Nothing here can take the hub down: the parent starts this
// as a child process, streams its log, and kills it at session end.
//
// Usage (the hub leg starts it for you):
//   node scripts/archive-session.js
//
// Environment:
//   ARCHIVE_UNTIL            unix seconds when the session ends (default: now + 330 min)
//   ARCHIVE_MAX_ITEMS        blobs to upload per cycle            (default 40)
//   ARCHIVE_MAX_BYTES        upload budget per cycle              (default 400gb)
//   ARCHIVE_LADDER_ITEMS     videos to ladder per cycle           (default 2)
//   ARCHIVE_LADDER_BUDGET    encode budget per video, minutes     (default 30)
//   ARCHIVE_AUDIT_ITEMS      blobs to restore + hash per cycle    (default 2)
//   ARCHIVE_SERVE            1 to serve/embed verified files from Telegram (default 1)
//   ARCHIVE_RECLAIM_HF       'apply' to delete verified HF originals (default apply)
//   ARCHIVE_RECLAIM_MAX      max HF objects to reclaim per cycle   (default 10)
//   ARCHIVE_RECLAIM_MIN_SIZE_MB min object size in MiB to reclaim  (default 0)
//   ARCHIVE_DEEP             1 to run the deep multi-part check   (default off)
//   ARCHIVE_PAUSE_SECONDS    idle wait between cycles             (default 120)
//   ARCHIVE_ONCE             1 to run exactly one cycle and exit

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function num(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function stamp() {
  return new Date().toISOString().slice(11, 19);
}

function log(message) {
  console.log(`[archive ${stamp()}] ${message}`);
}

function sleep(seconds) {
  return new Promise(resolve => setTimeout(resolve, seconds * 1000));
}

// Runs one script with inherited stdio, so every line lands in the hub job
// log under [archive]-free but self-identifying output. Returns its exit code.
function run(label, script, args) {
  log(`> ${label}: node scripts/${script} ${args.join(' ')}`.trimEnd());
  const started = Date.now();
  // stderr goes to our stdout on purpose: the hub captures the two streams in
  // separate files and only tails stderr when this process dies, so a step
  // that fails loudly on stderr (a SyntaxError, a stack trace) would otherwise
  // be invisible in the job log. fd 1 keeps both streams in archive.log.
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: process.env,
    stdio: ['inherit', 'inherit', 1],
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    log(`! ${label} could not start: ${result.error.message}`);
    return 1;
  }
  log(`${result.status === 0 ? 'ok' : 'FAILED'} ${label} (${seconds}s, exit ${result.status})`);
  return result.status || 0;
}

function preflight() {
  const missing = [
    ['SUPABASE_URL', process.env.SUPABASE_URL],
    ['SUPABASE_SERVICE_ROLE_KEY', process.env.SUPABASE_SERVICE_ROLE_KEY],
    ['TG_API_ID', process.env.TG_API_ID],
    ['TG_API_HASH', process.env.TG_API_HASH],
    ['TG_BOT_TOKENS or TG_SESSION', process.env.TG_BOT_TOKENS || process.env.TG_SESSION],
  ].filter(([, value]) => !value);
  if (missing.length) {
    log(`not configured yet (missing ${missing.map(([name]) => name).join(', ')}) — retrying in 5 min`);
    return false;
  }
  return true;
}

async function cycle(options) {
  // Preflight first: if the metadata tables are missing, nothing else is
  // worth running (and every later step would fail with the same error).
  if (run('preflight', 'archive-preflight.js', []) !== 0) return false;

  run('scan', 'archive-scan.js', ['--apply']);
  run('orphans', 'archive-orphans.js', ['--apply', '--max-pages', '40']);

  // Only spend upload budget while the session still has time to finish the
  // audit afterwards.
  if (Date.now() / 1000 + 900 < options.until) {
    run('backfill', 'archive-backfill.js', [
      '--max-items', String(options.maxItems),
      '--max-bytes', options.maxBytes,
    ]);
  } else {
    log('skipping backfill — session ends soon');
  }

  if (options.ladderItems > 0 && Date.now() / 1000 + 600 < options.until) {
    run('ladder', 'archive-ladder.js', [
      '--pending', String(options.ladderItems),
      '--budget-minutes', String(options.ladderBudget),
    ]);
  }

  run('audit', 'archive-restore.js', ['--audit', String(options.auditItems)]);

  if (options.reclaimHf === 'apply') {
    const reclaimArgs = [
      '--apply',
      '--max', String(options.reclaimMax),
      '--min-size-mb', String(options.reclaimMinSizeMb),
    ];
    if (options.serveFromArchive) reclaimArgs.push('--no-require-preview');
    run('reclaim-hf', 'archive-reclaim-hf.js', reclaimArgs);
  }

  if (options.deep) {
    run('deep-check', 'archive-deep-check.js', []);
  }

  // Last, always: the layer-by-layer verdict. It also re-verifies the
  // Telegram session and the schema, so a broken cycle names its layer.
  run('verify', 'archive-verify.js', ['--restore', String(options.auditItems)]);
  return true;
}

async function main() {
  const options = {
    until: num('ARCHIVE_UNTIL', Math.floor(Date.now() / 1000) + 330 * 60),
    maxItems: num('ARCHIVE_MAX_ITEMS', 40),
    maxBytes: process.env.ARCHIVE_MAX_BYTES || '400gb',
    ladderItems: Number.isFinite(Number(process.env.ARCHIVE_LADDER_ITEMS)) ? Number(process.env.ARCHIVE_LADDER_ITEMS) : 2,
    ladderBudget: num('ARCHIVE_LADDER_BUDGET', 30),
    auditItems: num('ARCHIVE_AUDIT_ITEMS', 2),
    serveFromArchive: process.env.ARCHIVE_SERVE !== '0',
    reclaimHf: process.env.ARCHIVE_RECLAIM_HF || 'apply',
    reclaimMax: num('ARCHIVE_RECLAIM_MAX', 10),
    reclaimMinSizeMb: Number.isFinite(Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB)) && Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB) >= 0
      ? Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB)
      : 0,
    deep: process.env.ARCHIVE_DEEP === '1',
    pause: num('ARCHIVE_PAUSE_SECONDS', 120),
    once: process.env.ARCHIVE_ONCE === '1',
  };

  const staging = process.env.STAGING_DIR;
  if (staging) {
    try { fs.mkdirSync(staging, { recursive: true }); } catch { /* the stager retries */ }
  }

  log(`session start — until ${new Date(options.until * 1000).toISOString()}`
    + ` (backfill ${options.maxItems} items / ${options.maxBytes}, ladder ${options.ladderItems}, audit ${options.auditItems})`);

  let stopping = false;
  process.on('SIGTERM', () => { stopping = true; log('SIGTERM — stopping after this step'); });
  process.on('SIGINT', () => { stopping = true; });

  let cycleNo = 0;
  while (!stopping) {
    cycleNo += 1;
    log(`--- cycle ${cycleNo} ---`);
    const ready = preflight();
    if (ready) {
      try {
        await cycle(options);
      } catch (error) {
        log(`cycle crashed: ${error && error.message}`);
      }
    }
    if (options.once) break;
    const remaining = options.until - Date.now() / 1000;
    if (remaining < 180) break;
    const wait = Math.min(options.pause, remaining - 60);
    log(`idle ${Math.round(wait)}s — ${Math.round(remaining / 60)} min of session left`);
    // Sleep in slices so a SIGTERM does not wait out the whole pause.
    const wakeAt = Date.now() + wait * 1000;
    while (!stopping && Date.now() < wakeAt) await sleep(Math.min(5, wait));
  }
  log(`session end after ${cycleNo} cycle(s)`);
}

main().catch(error => {
  log(`fatal: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
