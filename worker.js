'use strict';

// GPU conversion worker.
//
// The fleet converts on GitHub Actions runners: 4 vCPU, no GPU, software
// x264 — hours per large file. This entry point turns any machine with a
// real encoder (NVENC/QSV/AMF) into a conversion node for the same durable
// queue: it sweeps `conversion_jobs` for due rows through the exact recovery
// path the hub uses (derivative.resumePending), encodes with the hardware
// encoder the probe picks, and stores the derivative through the same
// storage adapters.
//
// It deliberately boots none of the public surface: no HTTP server, no
// Discord bots, no tunnel, no upload routing. If a heartbeat secret is
// configured it announces itself to the hub with an empty web_url, so the
// router can never send uploads to it but /api/nodes and /api/logs still
// see it.
//
//   node worker.js
//
// Required:  SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (durable queue + metadata)
//            and the storage credentials the files were written with
//            (DISCORD_BOTS and/or HF_ accounts) so sources can be downloaded
// Optional:  CONTROL_PLANE_URL + NODE_UPLOAD_SECRET + NODE_ID  (hub heartbeat)
//            WORKER_SWEEP_SECONDS (default 20), WORKER_LEASE_LIMIT (default 4)
//            DERIVATIVE_CONCURRENCY (default 3 — NVENC sessions are cheap)

require('./bootstrap');
require('./src/loadEnv').load();

// Announce as a worker unless the operator explicitly set a mode.
if (!process.env.NODE_MODE) process.env.NODE_MODE = 'worker';

const { config } = require('./src/config');

// A worker is long-lived, unlike an Actions runner: without this the preset
// chooser keeps assuming the session ends soon and never picks `slow` for a
// software fallback encode.
if (!process.env.DERIVATIVE_SESSION_BUDGET_MINUTES) {
  process.env.DERIVATIVE_SESSION_BUDGET_MINUTES = String(60 * 24 * 30);
}
if (!process.env.DERIVATIVE_CONCURRENCY) {
  // Hardware encoders run several concurrent sessions without starving the
  // process; libx264 falls back to the core-count rule inside the module.
  process.env.DERIVATIVE_CONCURRENCY = '3';
}

const db = require('./src/dbAdapter');
const derivative = require('./src/derivative');
const nodeRouting = require('./src/nodeRouting');
// Loading these registers the storage-specific queuers resumePending needs.
require('./src/discordDerivative');
require('./src/hfUpload');

const SWEEP_MS = Math.max(5, Number(process.env.WORKER_SWEEP_SECONDS) || 20) * 1000;
const LEASE_LIMIT = Math.max(1, Number(process.env.WORKER_LEASE_LIMIT) || 4);

function fail(message) {
  console.error(`[worker] cannot start: ${message}`);
  process.exit(1);
}

async function main() {
  // The durable queue is the whole point: without a shared metadata backend
  // this process would sweep its own private SQLite, which is not a fleet.
  if (db.backend !== 'supabase' && process.env.WORKER_ALLOW_SQLITE !== '1') {
    fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (durable conversion queue).');
  }

  if (!(await derivative.hasFfmpeg())) {
    fail('ffmpeg is not available on this machine.');
  }

  // resumePending marks a row failed when no queuer accepts it. A worker with
  // no storage credentials would therefore turn every pending row in the
  // fleet into a permanent failure — refuse to start instead.
  const discordConfigured = Boolean(process.env.DISCORD_BOTS);
  if (!discordConfigured && !config.large.enabled) {
    fail('no storage credentials: set DISCORD_BOTS (small files) and/or HF accounts (large files) so sources can be downloaded.');
  }

  const encoder = await derivative.detectVideoEncoder();
  console.log(`[worker] encoder: ${encoder}${encoder === 'libx264' ? ' (software — no hardware encoder found, still works but slow)' : ''}`);
  console.log(`[worker] backend: ${db.backend} · sweep every ${SWEEP_MS / 1000}s · lease limit ${LEASE_LIMIT} · slots ${derivative.encodingSlots()}`);

  let sweeps = 0;
  let converted = 0;
  async function sweep() {
    sweeps += 1;
    try {
      const resumed = await derivative.resumePending(LEASE_LIMIT);
      converted += resumed.length;
      if (resumed.length || sweeps % 10 === 1) {
        // Keep the log alive without spamming an idle feed: every sweep with
        // work, plus one in ten so "is it alive" is always answerable.
        console.log(`[worker] sweep ${sweeps}: ${resumed.length ? `resumed ${resumed.join(', ')}` : 'no due jobs'} (lifetime conversions: ${converted})`);
      }
    } catch (err) {
      console.error(`[worker] sweep ${sweeps} failed: ${err.message}`);
    }
    // Heartbeat with an empty web_url: the hub's router requires a public URL
    // before it forwards uploads, so a worker is visible in /api/nodes and
    // /api/logs but never receives traffic. Heartbeat failures are logged,
    // never fatal — conversions do not need the control plane.
    if (config.controlPlaneUrl && process.env.NODE_UPLOAD_SECRET) {
      const beat = await nodeRouting.heartbeatOnce({
        pending: derivative.queueDepth(),
        active: derivative.poolState ? derivative.poolState().active : 0,
      });
      if (!beat.ok) console.warn(`[worker] heartbeat skipped (HTTP ${beat.status}: ${beat.body || 'no response'})`);
    }
  }

  await sweep();
  setInterval(sweep, SWEEP_MS).unref();

  process.on('SIGINT', () => {
    console.log('[worker] shutting down; leased rows revert when the lease expires');
    process.exit(0);
  });
}

main().catch(err => fail(err.message));
