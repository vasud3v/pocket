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
//   ARCHIVE_RETRY_SECONDS    first wait after a failed cycle      (default 15;
//                            doubles per consecutive failure, capped at pause)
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

const IS_GHA = process.env.GITHUB_ACTIONS === 'true';
const C = {
  reset: IS_GHA ? '\x1b[0m' : '',
  dim: IS_GHA ? '\x1b[2m' : '',
  bold: IS_GHA ? '\x1b[1m' : '',
  cyan: IS_GHA ? '\x1b[36m' : '',
  green: IS_GHA ? '\x1b[32m' : '',
  yellow: IS_GHA ? '\x1b[33m' : '',
  red: IS_GHA ? '\x1b[31m' : '',
};

function log(message) {
  console.log(`${C.dim}[archive ${stamp()}]${C.reset} ${message}`);
}

function writeSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try { fs.appendFileSync(summaryPath, `${markdown}\n`, 'utf8'); } catch { /* read-only */ }
}

function sleep(seconds) {
  return new Promise(resolve => setTimeout(resolve, seconds * 1000));
}

// Runs one script inside a collapsible GitHub Actions log group with timing
// and ANSI status badges so each cycle stays easy to scan.
function run(label, script, args) {
  const cmd = `node scripts/${script} ${args.join(' ')}`.trimEnd();
  // Keep every [tg-backup] line visible live (avoid leaving a ::group:: open
  // while interleaved [discord:bot-N] lines stream concurrently).
  log(`${C.cyan}${C.bold}▶ ${label}${C.reset} ${C.dim}(${cmd})${C.reset}`);
  const started = Date.now();
  // stderr goes to our stdout on purpose: fd 1 keeps both streams in archive.log.
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: process.env,
    stdio: ['inherit', 'inherit', 1],
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    if (IS_GHA) console.log(`::warning title=archive ${label}::Could not start: ${result.error.message}`);
    log(`${C.red}✗ ${label}${C.reset} could not start (${seconds}s): ${result.error.message}`);
    return { code: 1, seconds, label };
  }
  const code = result.status || 0;
  if (code === 0) {
    log(`${C.green}✓ ${label}${C.reset} ${C.dim}(${seconds}s)${C.reset}`);
  } else {
    if (IS_GHA) console.log(`::warning title=archive ${label}::Exited with code ${code} after ${seconds}s`);
    log(`${C.red}✗ ${label}${C.reset} ${C.dim}(${seconds}s, exit ${code})${C.reset}`);
  }
  return { code, seconds, label };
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
    log(`not configured yet (missing ${missing.map(([name]) => name).join(', ')}) — retrying shortly`);
    return false;
  }
  return true;
}

async function cycle(options, cycleNo = 1) {
  const results = [];
  // Preflight first: if the metadata tables are missing, nothing else is
  // worth running (and every later step would fail with the same error).
  const pre = run('preflight', 'archive-preflight.js', []);
  results.push(pre);
  if (pre.code !== 0) {
    writeCycleSummary(cycleNo, results, options);
    return false;
  }

  // Only shard 0 (coordinator, spoke-1) runs scan/orphans/ladder/audit/reclaim/verify.
  // Worker shards (spoke-2..4) stay dedicated to uploading their assigned shard
  // on their own Telegram bot token with zero collisions.
  const isCoordinator = options.shardIndex === 0;
  if (isCoordinator) {
    results.push(run('scan', 'archive-scan.js', ['--apply']));
    results.push(run('orphans', 'archive-orphans.js', ['--apply', '--max-pages', '40']));
  }

  // Only spend upload budget while the session still has time to finish.
  if (Date.now() / 1000 + 900 < options.until) {
    const backfillArgs = [
      '--max-items', String(options.maxItems),
      '--max-bytes', options.maxBytes,
      '--shard-index', String(options.shardIndex),
      '--shard-count', String(options.shardCount),
    ];
    if (options.botIndex !== null) backfillArgs.push('--bot-index', String(options.botIndex));
    results.push(run(`backfill (shard ${options.shardIndex}/${options.shardCount})`, 'archive-backfill.js', backfillArgs));
  } else {
    log(`${C.yellow}↷ skipping backfill${C.reset} — session ends soon`);
  }

  if (isCoordinator) {
    if (options.ladderItems > 0 && Date.now() / 1000 + 600 < options.until) {
      results.push(run('ladder', 'archive-ladder.js', [
        '--pending', String(options.ladderItems),
        '--budget-minutes', String(options.ladderBudget),
      ]));
    }

    results.push(run('audit', 'archive-restore.js', ['--audit', String(options.auditItems)]));

    if (options.reclaimHf === 'apply') {
      const reclaimArgs = [
        '--apply',
        '--max', String(options.reclaimMax),
        '--min-size-mb', String(options.reclaimMinSizeMb),
      ];
      if (options.serveFromArchive) reclaimArgs.push('--no-require-preview');
      results.push(run('reclaim-hf', 'archive-reclaim-hf.js', reclaimArgs));
    }

    if (options.deep) {
      results.push(run('deep-check', 'archive-deep-check.js', []));
    }

    results.push(run('verify', 'archive-verify.js', ['--restore', String(options.auditItems)]));
  }

  writeCycleSummary(cycleNo, results, options);
  return results.every(r => r.code === 0);
}

function writeCycleSummary(cycleNo, results, options) {
  const passed = results.filter(r => r.code === 0).length;
  const failed = results.length - passed;
  const rows = results.map(r => {
    const badge = r.code === 0 ? '✅ Pass' : `❌ Fail (exit ${r.code})`;
    return `| \`${r.label}\` | ${badge} | ${r.seconds}s |`;
  }).join('\n');
  const poolNote = process.env.TG_BOT_TOKENS ? '5-bot MTProto pool' : 'user session';
  writeSummary([
    `### Telegram Archive — Cycle #${cycleNo} (${passed}/${results.length} passed${failed ? `, ${failed} failed` : ''})`,
    `Mode: **${poolNote}** · Serve: **${options.serveFromArchive ? 'ON' : 'OFF'}** · HF reclaim: **${options.reclaimHf}** · Staging: \`${process.env.STAGING_DIR || 'tmp'}\``,
    '',
    '| Step | Status | Duration |',
    '| :--- | :--- | ---: |',
    rows,
    '',
  ].join('\n'));
}

async function main() {
  const options = {
    until: num('ARCHIVE_UNTIL', Math.floor(Date.now() / 1000) + 330 * 60),
    maxItems: num('ARCHIVE_MAX_ITEMS', 40),
    maxBytes: process.env.ARCHIVE_MAX_BYTES || '400gb',
    ladderItems: Number.isFinite(Number(process.env.ARCHIVE_LADDER_ITEMS)) ? Number(process.env.ARCHIVE_LADDER_ITEMS) : 2,
    ladderBudget: num('ARCHIVE_LADDER_BUDGET', 30),
    auditItems: num('ARCHIVE_AUDIT_ITEMS', 2),
    shardIndex: Number(process.env.ARCHIVE_SHARD_INDEX) || 0,
    shardCount: Math.max(1, Number(process.env.ARCHIVE_SHARD_COUNT) || 1),
    botIndex: process.env.ARCHIVE_BOT_INDEX !== undefined && process.env.ARCHIVE_BOT_INDEX !== ''
      ? Number(process.env.ARCHIVE_BOT_INDEX)
      : null,
    serveFromArchive: process.env.ARCHIVE_SERVE !== '0',
    reclaimHf: process.env.ARCHIVE_RECLAIM_HF || 'apply',
    reclaimMax: num('ARCHIVE_RECLAIM_MAX', 10),
    reclaimMinSizeMb: Number.isFinite(Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB)) && Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB) >= 0
      ? Number(process.env.ARCHIVE_RECLAIM_MIN_SIZE_MB)
      : 0,
    deep: process.env.ARCHIVE_DEEP === '1',
    pause: num('ARCHIVE_PAUSE_SECONDS', 120),
    retry: num('ARCHIVE_RETRY_SECONDS', 15),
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
  let failureStreak = 0;
  while (!stopping) {
    cycleNo += 1;
    log(`${C.cyan}${C.bold}━━━ Cycle #${cycleNo} ━━━${C.reset}`);
    let cycleOk = false;
    const ready = preflight();
    if (ready) {
      try {
        cycleOk = await cycle(options, cycleNo);
      } catch (error) {
        log(`${C.red}✗ cycle crashed:${C.reset} ${error && error.message}`);
      }
    }
    if (options.once) break;
    const remaining = options.until - Date.now() / 1000;
    if (remaining < 180) break;
    let wait;
    if (cycleOk) {
      failureStreak = 0;
      wait = Math.min(options.pause, remaining - 60);
      log(`idle ${Math.round(wait)}s — ${Math.round(remaining / 60)} min of session left`);
    } else {
      // A failed cycle (e.g. a pool bot hit FLOOD_WAIT or the preflight gate
      // was not ready yet) should not sit out the full idle pause. Retry
      // quickly with capped exponential backoff so the shard resumes as soon
      // as the transient condition clears.
      failureStreak += 1;
      const retryBase = Math.max(5, options.retry);
      const backoff = retryBase * (2 ** Math.min(failureStreak - 1, 6));
      wait = Math.min(backoff, options.pause, remaining - 60);
      log(`${C.yellow}cycle failed${C.reset} (streak ${failureStreak}) — retrying in ${Math.round(wait)}s`);
    }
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
