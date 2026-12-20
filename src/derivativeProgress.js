'use strict';

// What the transcoder is doing right now, per file.
//
// The work happens minutes after the upload response, so the only honest answer
// to "why will this video not play" is a live status: queued, downloading,
// analysing, encoding at N%, uploading the result. This module is just the
// bookkeeping - the worker writes, the API reads, nothing is persisted because a
// finished job is not interesting and a dead session has no progress to show.

const PHASES = new Set(['queued', 'download', 'probe', 'encode', 'remux', 'upload', 'done', 'skipped', 'failed']);

// A finished entry stays visible for a few minutes: the page that is already
// polling gets to see "ready" instead of the status vanishing under it.
const KEEP_DONE_MS = 5 * 60 * 1000;

const jobs = new Map();

function normaliseName(name) {
  return String(name || '').split('?')[0].split('/').pop() || '';
}

function set(name, patch) {
  const key = normaliseName(name);
  if (!key) return null;
  const now = Date.now();
  const previous = jobs.get(key) || {};
  const next = {
    phase: 'queued',
    percent: null,
    mode: null,
    reason: null,
    queuedAt: previous.queuedAt || now,
    startedAt: previous.startedAt || null,
    updatedAt: now,
    ...previous,
    ...patch,
  };
  if (!PHASES.has(next.phase)) next.phase = 'queued';
  // Any working phase means the job has actually started; a queued one has not.
  if (next.phase !== 'queued' && next.phase !== 'done' && next.phase !== 'skipped' && next.phase !== 'failed' && !next.startedAt) {
    next.startedAt = now;
  }
  // "Done" always means complete, whatever the last frame count said.
  if (next.phase === 'done') next.percent = 100;
  // Within one phase the bar only moves forward: an encoder that retries with a
  // different codec starts counting frames again, and a bar that jumps backwards
  // reads as a failure rather than a retry.
  if (Number.isFinite(next.percent) && previous.phase === next.phase
    && Number.isFinite(previous.percent) && previous.percent > next.percent
    && !['done', 'skipped', 'failed', 'queued'].includes(next.phase)) {
    next.percent = previous.percent;
  }
  if (Number.isFinite(next.percent)) {
    next.percent = Math.round(Math.max(0, Math.min(100, next.percent)) * 10) / 10;
  }
  jobs.set(key, next);
  return next;
}

function get(name) {
  const key = normaliseName(name);
  const entry = key ? jobs.get(key) : null;
  if (!entry) return null;
  if (isFinished(entry) && Date.now() - entry.updatedAt > KEEP_DONE_MS) {
    jobs.delete(key);
    return null;
  }
  return entry;
}

function isFinished(entry) {
  return entry && ['done', 'skipped', 'failed'].includes(entry.phase);
}

function clear(name) {
  const key = normaliseName(name);
  if (key) jobs.delete(key);
}

// Percent for a phase that reads bytes rather than frames.
function fraction(received, total) {
  const whole = Number(total) || 0;
  if (!whole) return null;
  const share = (Math.max(0, Number(received) || 0) / whole) * 100;
  return Math.round(Math.min(100, share) * 10) / 10;
}

// Everything the client needs to render a status line, and nothing more.
function describe(name) {
  const entry = get(name);
  if (!entry) return null;
  const out = { phase: entry.phase, percent: entry.percent, mode: entry.mode || null };
  if (entry.phase === 'queued') out.busy = false;
  else out.busy = !isFinished(entry);
  if (entry.phase === 'failed') out.reason = entry.reason || null;
  // A finished job reports how long it took, not how long ago it was started.
  out.ageMs = Date.now() - entry.updatedAt;
  if (entry.startedAt) out.elapsedMs = (isFinished(entry) ? entry.updatedAt : Date.now()) - entry.startedAt;
  if (out.busy && entry.startedAt && Number.isFinite(entry.percent) && entry.percent > 2) {
    const spent = Date.now() - entry.startedAt;
    out.etaMs = Math.max(0, Math.round((spent / entry.percent) * (100 - entry.percent)));
  }
  return out;
}

function snapshot(names) {
  const wanted = Array.isArray(names) ? names : String(names || '').split(',').filter(Boolean);
  const out = {};
  for (const name of wanted) {
    const described = describe(name);
    if (described) out[normaliseName(name)] = described;
  }
  return out;
}

function activeCount() {
  let count = 0;
  for (const entry of jobs.values()) if (!isFinished(entry)) count += 1;
  return count;
}

// Drop old finished entries so a long session does not grow an unbounded map.
function sweep(now = Date.now()) {
  for (const [key, entry] of jobs) {
    if (isFinished(entry) && now - entry.updatedAt > KEEP_DONE_MS) jobs.delete(key);
  }
}

module.exports = {
  set, get, clear, describe, snapshot, activeCount, sweep, fraction, PHASES, KEEP_DONE_MS,
  // Test-only: a suite needs a clean registry between cases.
  __reset: () => jobs.clear(),
};
