'use strict';

// Background upload job runner.
//
// The browser can opt into async uploads with `X-Catbox-Async: 1`. The request
// body is staged locally (on the node this would be D:\catbox_staging), a job
// row is written, and this runner performs the Discord upload out of band.
// Staged bytes are removed by commitUpload() only after Discord has confirmed.
//
// Every DB call is awaited so the runner works with both the synchronous
// SQLite adapter and the asynchronous Supabase/PostgREST adapter.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./dbAdapter');
const { config } = require('./config');

const STALE_AFTER_MS = config.uploadRecovery.staleAfterMs;
const CONCURRENCY = Math.max(1, parseInt(process.env.UPLOAD_JOB_CONCURRENCY || '4', 10));

const JOURNAL_SWEEP_MS = 60 * 1000;
const JOURNAL_AFTER_MS = 60 * 1000;

let started = false;
let onFileCommitted = null;
let active = 0;

// Called after a job records a new file so the HTTP layer can drop its short
// dashboard/album list caches instead of serving a pre-upload snapshot.
function setOnFileCommitted(fn) {
  onFileCommitted = typeof fn === 'function' ? fn : null;
}
let pumping = false;
let pollTimer = null;
let journalTimer = null;
let recoveryTimer = null;
let tempTimer = null;

async function enqueue(details) {
  const jobId = details.jobId || crypto.randomBytes(12).toString('hex');
  try {
    await db.createJob({
      jobId,
      nodeId: process.env.NODE_ID || 'local',
      stagedPath: details.stagedPath,
      ownerHash: details.ownerHash || null,
      originalName: details.originalName,
      mime: details.mime,
      size: details.size,
      expiresAt: details.expiresAt || null,
      batchId: details.batchId || null,
      batchItemIndex: details.batchItemIndex,
      sha256: details.sha256 || null,
    });
  } catch (err) {
    // A deterministic id makes a retried final acknowledgement safe even if
    // writing the completion marker failed after the job was created.
    const existing = await Promise.resolve().then(() => db.getJob(jobId)).catch(() => null);
    if (!existing) throw err;
  }
  kick();
  return jobId;
}

function publicJob(row, req) {
  if (!row) return null;
  const origin = config.baseUrl || (req ? `${req.protocol}://${req.get('host')}` : '');
  const job = {
    job_id: row.job_id,
    status: row.status,
    attempts: row.attempts,
    created_at: row.created_at,
  };
  if (row.status === 'ready' && row.file_name) {
    job.status = 'ready';
    job.url = `${origin.replace(/\/$/, '')}/files/${row.file_name}`;
  }
  if (row.status === 'failed') job.error = row.last_error || 'Upload failed.';
  job.status_url = `/api/jobs/${row.job_id}`;
  return job;
}

async function processJob(job) {
  try {
    if (!fs.existsSync(job.staged_path)) {
      // The body is gone (runner restart or temp sweep). Retrying cannot bring
      // it back, so fail terminally instead of burning the retry budget.
      throw Object.assign(
        new Error('The upload body was lost before it reached storage. Please upload the file again.'),
        { terminal: true }
      );
    }
    // Lazy require avoids a cycle: api.js requires jobs.js only when accepting
    // an async request, by which time this module is fully loaded.
    const { commitUpload } = require('./api');
    const name = await commitUpload(
      { ownerHash: job.owner_hash },
      job.staged_path,
      job.original_name,
      job.mime,
      job.size,
      job.expires_at,
      job.job_id
    );
    // commitUpload already recorded the metadata. A transient lookup failure
    // here must not turn a successful upload into a retry (and a duplicate
    // Discord message).
    // The SQLite adapter is synchronous; Supabase returns a promise.
    const file = await Promise.resolve().then(() => db.getFile(name)).catch(() => null);
    await db.finishJob(job.job_id, {
      name,
      botId: file && file.bot_id,
      channelId: file && file.channel_id,
    });
    try { onFileCommitted && onFileCommitted(); } catch { /* cache clearing is best-effort */ }
  } catch (err) {
    console.error(`job ${job.job_id} failed:`, err.message);
    const updated = err.terminal
      ? await db.failJob(job.job_id, err.message)
      : await db.finishJob(job.job_id, { error: err.message });
    if (updated && updated.status === 'failed') {
      await fs.promises.unlink(job.staged_path).catch(() => {});
    }
  } finally {
    active -= 1;
  }
}

function kick() {
  if (!started || pollTimer) return;
  pollTimer = setInterval(() => pump().catch(err => {
    console.error('job pump failed:', err);
  }), 250);
  pollTimer.unref();
  pump().catch(err => console.error('job pump failed:', err));
}

// Claim one job at a time and start work until the concurrency cap is reached.
// The `pumping` guard prevents a slow async claim from overlapping the timer.
async function pump() {
  if (!started || pumping) return;
  pumping = true;
  try {
    while (active < CONCURRENCY) {
      const job = await db.claimJob();
      if (!job) break;
      active += 1;
      // processJob always decrements `active` in its own finally block. Only
      // log here: decrementing again would double-count a failure thrown from
      // inside processJob's catch handler and let the runner exceed its cap.
      processJob(job).catch(err => {
        console.error('unexpected job runner error:', err);
      });
    }
  } finally {
    pumping = false;
  }
}

// Replay journaled metadata for writes that reached Discord but failed to be
// recorded. recordFile() is idempotent, so replay is safe.
async function reconcileJournal({ force = false } = {}) {
  let rows;
  try {
    rows = await db.unresolvedJournal(force ? 0 : JOURNAL_AFTER_MS);
  } catch (err) {
    console.error('journal sweep failed to read:', err.message);
    return;
  }
  for (const row of rows) {
    if (!row.metadata) continue; // nothing to replay; needs manual Discord cleanup
    try {
      const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      await db.recordFile(meta);
      await db.resolveJournal(row.id);
      try { onFileCommitted && onFileCommitted(); } catch { /* cache clearing is best-effort */ }
    } catch (err) {
      console.error(`journal ${row.id} replay failed:`, err.message);
    }
  }
}

// A runner that dies mid-upload leaves its jobs in `uploading`. A one-shot
// recovery at boot is not enough: the process can lose a single pump tick and
// stall forever. Sweep continuously so those jobs are retried promptly.
async function requeueStaleJobs() {
  try {
    const stale = await db.staleJobs(STALE_AFTER_MS);
    for (const job of stale) {
      console.error(`job ${job.job_id} was abandoned; requeueing`);
      await db.requeueJob(job.job_id);
    }
  } catch (err) {
    console.error('stale job sweep failed:', err.message);
  }
}

// Delete tmp files that no live request or queued job still needs. mtime is
// refreshed while a body is being written, so active uploads are never swept
// even when a client is very slow.
async function sweepTempFiles() {
  const cutoff = Date.now() - config.uploadRecovery.tempMaxAgeMs;
  let entries, protectedPaths;
  try {
    entries = await fs.promises.readdir(config.tmpDir, { withFileTypes: true });
    protectedPaths = new Set(await db.activeStagedPaths());
  } catch (err) {
    console.error('temp sweep could not inspect state:', err.message);
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(config.tmpDir, entry.name);
    if (protectedPaths.has(full)) continue;
    try {
      const stat = await fs.promises.stat(full);
      if (stat.mtimeMs <= cutoff) await fs.promises.unlink(full);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('temp sweep skipped a file:', err.message);
    }
  }
}

async function start() {
  if (started) return;
  started = true;
  await requeueStaleJobs();
  await sweepTempFiles();
  kick();
  reconcileJournal().catch(err => console.error('initial journal sweep failed:', err));
  journalTimer = setInterval(() => {
    reconcileJournal().catch(err => console.error('journal sweep failed:', err));
  }, JOURNAL_SWEEP_MS);
  journalTimer.unref();
  recoveryTimer = setInterval(() => {
    requeueStaleJobs().catch(err => console.error('recovery sweep failed:', err));
  }, config.uploadRecovery.sweepMs);
  recoveryTimer.unref();
  tempTimer = setInterval(() => {
    sweepTempFiles().catch(err => console.error('temp sweep failed:', err));
  }, config.uploadRecovery.tempSweepMs);
  tempTimer.unref();
}

function stop() {
  started = false;
  if (pollTimer) clearInterval(pollTimer);
  if (journalTimer) clearInterval(journalTimer);
  if (recoveryTimer) clearInterval(recoveryTimer);
  if (tempTimer) clearInterval(tempTimer);
  pollTimer = null;
  journalTimer = null;
  recoveryTimer = null;
  tempTimer = null;
}

module.exports = { enqueue, publicJob, start, stop, reconcileJournal, setOnFileCommitted };
