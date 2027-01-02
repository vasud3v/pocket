'use strict';

// Resumable encoding for long videos.
//
// A session on GitHub Actions can vanish at any moment: a cancel gives the
// process ~10 seconds (SIGINT, then SIGTERM, then a kill), and a 6-hour job
// simply ends. A hour-long transcode therefore cannot be one ffmpeg call - if
// the session dies at 90% the next one starts at 0.
//
// So the output is encoded in independent segments of fixed duration. Each
// finished segment is uploaded immediately and recorded in the job's
// checkpoint, which lives in the durable queue (conversion_jobs). A resumed job
// reads the checkpoint, skips the segments that already exist, and only encodes
// what is missing. The last step concatenates the segments (stream copy, no
// re-encode) and remuxes the result into a faststart MP4.
//
// Segments are MPEG-TS because H.264/AAC in transport streams concatenate with
// `-c copy` without the moov/index problem that MP4 parts have.

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const { mkdtemp } = require('./tmp');
const path = require('path');

const DEFAULT_SEGMENT_SECONDS = 120;
// Below this, one pass is simpler and there is nothing worth resuming.
const DEFAULT_MIN_SECONDS = 240;

function segmentSeconds() {
  const value = Number(process.env.DERIVATIVE_SEGMENT_SECONDS);
  return Number.isFinite(value) && value >= 15 ? Math.min(1800, Math.floor(value)) : DEFAULT_SEGMENT_SECONDS;
}

function minResumableSeconds() {
  const value = Number(process.env.DERIVATIVE_RESUME_MIN_SECONDS);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_MIN_SECONDS;
}

// Is this job worth splitting? Only an actual re-encode of a genuinely long
// video: a remux takes seconds, and a short clip cannot outlive a session.
function shouldSegment(decision, durationSeconds) {
  if (!decision || decision.mode !== 'encode') return false;
  const duration = Number(durationSeconds) || 0;
  return duration >= minResumableSeconds();
}

// Fixed-duration windows covering [0, duration).
function segmentPlan(durationSeconds, size = segmentSeconds()) {
  const duration = Number(durationSeconds) || 0;
  if (!(duration > 0) || !(size > 0)) return [];
  const plan = [];
  for (let start = 0; start < duration; start += size) {
    plan.push({ index: plan.length, start: Math.round(start * 1000) / 1000, length: Math.round(Math.min(size, duration - start) * 1000) / 1000 });
  }
  return plan;
}

// Where a segment lives in storage. One prefix per file keeps cleanup trivial.
function segmentKey(name, index) {
  const clean = String(name || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return `derivatives/${clean}/part-${String(index).padStart(4, '0')}.ts`;
}

function concatList(entries) {
  return entries.map(entry => `file '${String(entry).replace(/'/g, "'\\''")}'`).join('\n') + '\n';
}

// Encode one window. Input seeking (-ss before -i) skips decode work, which is
// what makes a 2-minute window cost two minutes of CPU rather than being
// proportional to the offset.
function segmentArgs(source, out, start, length, baseArgs) {
  const args = baseArgs.slice();
  // The base command ends with the single-pass output path; a segment writes
  // its own file instead.
  if (args.length && args[args.length - 1] === source) args.push('');
  args.pop();
  const inputAt = args.indexOf('-i');
  const head = args.slice(0, inputAt);
  const tail = args.slice(inputAt);
  return [...head, '-ss', String(start), '-t', String(length), ...tail, '-f', 'mpegts', out];
}

// Concatenate the segment files and remux to the final container. Stream copy:
// the pixels were already decided when the segments were encoded.
function concatArgs(listPath, out) {
  return [
    '-y', '-nostdin',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-c', 'copy',
    '-movflags', '+faststart',
    '-tag:v', 'avc1',
    '-sn', '-dn',
    '-max_muxing_queue_size', '1024',
    out,
  ];
}

function makeWorkDir() {
  return mkdtemp('catbox-seg-');
}

function localPartPath(dir, index) {
  return path.join(dir, `part-${String(index).padStart(4, '0')}.ts`);
}

module.exports = {
  segmentSeconds,
  minResumableSeconds,
  shouldSegment,
  segmentPlan,
  segmentKey,
  segmentArgs,
  concatArgs,
  concatList,
  makeWorkDir,
  localPartPath,
  DEFAULT_SEGMENT_SECONDS,
  DEFAULT_MIN_SECONDS,
};
