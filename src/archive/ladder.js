'use strict';

// The archive video ladder: which renditions to build, and how.
//
// Policy differences from the serving pipeline (src/compressPlan.js), on purpose:
//   * this is an *archive*, so the top rung is the source resolution and nothing
//     is ever upscaled — a 1080p original does not become "4K" because 2160 is in
//     the table;
//   * up to four rungs instead of two, because a viewer years from now may be on
//     a phone or on a 4K TV and there is no second chance to re-encode a blob
//     whose source is gone;
//   * a hard time budget, because 4K x264 on a 4-core runner is ~3.5x realtime and
//     a 90-minute film must not hold a session hostage.
//
// Encoding is one ffmpeg invocation with a split filter, so the decode cost is paid
// once for every rung (the same trick src/derivative.js uses).

const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MiB = 1024 * 1024;

// Standard heights, ascending. A rung is only ever created at or below the source.
const RUNGS = [360, 480, 720, 1080, 1440, 2160];

// Minutes of encoder time per minute of source, per height. Software x264 at
// "medium" on a 4-core cloud runner; NVENC is roughly 4-6x faster at the same CRF
// for a slightly larger file.
const X264_MINUTES_PER_MINUTE = { 360: 0.25, 480: 0.35, 720: 0.55, 1080: 1.0, 1440: 1.9, 2160: 3.8 };
const NVENC_MINUTES_PER_MINUTE = { 360: 0.08, 480: 0.1, 720: 0.15, 1080: 0.28, 1440: 0.55, 2160: 1.1 };

// Bitrate ceilings (kbps) so a noisy source cannot produce a 720p rung bigger than
// its 1080p parent. Mirrors RUNG_MAX_KBPS in compressPlan, including the 2160 rung.
const RUNG_MAX_KBPS = { 360: 900, 480: 1400, 720: 2800, 1080: 5500, 1440: 9000, 2160: 18000 };
const CRF_FOR_HEIGHT = { 360: 23, 480: 22, 720: 21, 1080: 21, 1440: 22, 2160: 23 };

// Below this a ladder is pointless: one stream already plays everywhere.
const LADDER_MIN_BYTES = 8 * MiB;
const LADDER_MIN_RUNGS = 1;

const VIDEO_EXTENSIONS = /\.(mp4|mkv|mov|webm|m4v|avi|wmv|flv|ts|m2ts|mpg|mpeg)$/i;

/**
 * Is this blob a video worth laddering?
 *
 * A blob recovered by the orphan crawl often has no mime type - the crawler only
 * knows a filename - so trusting the mime alone excludes the largest real videos
 * in the archive. A recognised video extension on any of its sources counts.
 */
function isVideoBlob(blob, sources = []) {
  if (String((blob && blob.mime) || '').startsWith('video/')) return true;
  return (sources || []).some(source =>
    VIDEO_EXTENSIONS.test(String((source && source.filename) || ''))
    || VIDEO_EXTENSIONS.test(String((source && source.name) || '')));
}

function topRungFor(sourceHeight) {
  const height = Number(sourceHeight) || 0;
  if (height <= 0) return null;
  let best = null;
  for (const rung of RUNGS) if (rung <= height) best = rung;
  return best;
}

/**
 * Which renditions to build.
 *
 * @param {object} input
 * @param {number} input.height            source height in pixels
 * @param {number} [input.durationSeconds]
 * @param {number} [input.size]            source bytes
 * @param {string} [input.encoder]         'libx264' | 'h264_nvenc' | …
 * @param {number} [input.budgetMinutes]   wall-clock budget for this file
 * @param {number} [input.maxRungs]
 */
function planLadder({
  width = 0, height, durationSeconds = 0, size = 0, encoder = 'libx264', budgetMinutes = 60, maxRungs = 4,
} = {}) {
  // A rung is described by its SHORT side (720p means 720 rows in landscape and
  // 720 columns in portrait). Using the raw height would label a 1080x1920 phone
  // clip as "1920p" and plan rungs that do not exist.
  const longSide = Number(height) || 0;
  const shortSide = width && longSide ? Math.min(Number(width), longSide) : longSide;
  // Taller than wide: the short side is the width, so rungs scale it.
  const portrait = Boolean(width && longSide && Number(width) < longSide);
  const sourceHeight = shortSide;
  const seconds = Number(durationSeconds) || 0;
  const bytes = Number(size) || 0;
  const result = { heights: [], estimatedMinutes: 0, skipped: [], reason: null, sourceHeight, portrait };

  if (!sourceHeight) {
    result.reason = 'unknown source height';
    return result;
  }
  const top = topRungFor(sourceHeight);
  if (!top) {
    result.reason = 'source is smaller than the smallest rung (360p)';
    return result;
  }
  if (bytes > 0 && bytes < LADDER_MIN_BYTES) {
    result.reason = 'source is too small to need more than one stream';
    return result;
  }

  // Never upscale: a 1000p source gets 720p, not 1080p.
  const candidates = RUNGS.filter(rung => rung <= sourceHeight).sort((a, b) => b - a);
  const wanted = candidates.slice(0, Math.max(LADDER_MIN_RUNGS, maxRungs));

  const isHardware = /nvenc|qsv|amf|vaapi|videotoolbox/i.test(String(encoder));
  const table = isHardware ? NVENC_MINUTES_PER_MINUTE : X264_MINUTES_PER_MINUTE;
  // A decode pass costs something too, but only once for the whole ladder.
  const decodeMinutes = seconds > 0 ? (seconds / 60) * (isHardware ? 0.05 : 0.25) : 0;
  const minutesFor = rung => (seconds > 0 ? (seconds / 60) * (table[rung] || 1) : 0);

  // Keep the top rung (fidelity) and then the ones a viewer will actually pick,
  // dropping low rungs before high ones when the budget is tight.
  let total = decodeMinutes;
  for (const rung of wanted) {
    const cost = minutesFor(rung);
    if (total + cost > budgetMinutes && result.heights.length >= LADDER_MIN_RUNGS) {
      result.skipped.push({ height: rung, reason: 'encode-budget' });
      continue;
    }
    result.heights.push(rung);
    total += cost;
  }

  if (!result.heights.length) result.reason = 'encode budget too small for any rung';
  result.estimatedMinutes = Number(total.toFixed(1));
  return result;
}

function encoderArgs(height, encoder) {
  const cap = RUNG_MAX_KBPS[height];
  if (/nvenc/i.test(encoder)) {
    // NVENC has no CRF; constant-quality mode is -cq with a VBR rate control, and
    // the ceiling keeps the rung in the same ballpark as the x264 path.
    return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(CRF_FOR_HEIGHT[height] + 1),
      '-b:v', `${cap}k`, '-maxrate', `${cap}k`, '-bufsize', `${cap * 2}k`];
  }
  return ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(CRF_FOR_HEIGHT[height]),
    '-profile:v', 'high', '-maxrate', `${cap}k`, '-bufsize', `${cap * 2}k`];
}

/**
 * One ffmpeg invocation producing every rung.
 *
 * @param {object} input
 * @param {string} input.inputFile
 * @param {string} input.outDir
 * @param {Array<{height:number}>} input.outputs
 */
function ffmpegLadderArgs({ inputFile, outDir, outputs, encoder = 'libx264', audioBitrateKbps = 128, fps = null, portrait = false }) {
  const args = ['-y', '-i', inputFile];
  const split = outputs.map((_, i) => `[f${i}]`).join('');
  const filters = outputs
    .map((out, i) => {
      // Landscape: fix the height (scale=-2:H). Portrait: fix the width, or the
      // short side would be ignored and the rung would be enormous.
      const scale = portrait ? `scale=${out.height}:-2` : `scale=-2:${out.height}`;
      return `[f${i}]${scale}:flags=lanczos,setsar=1[v${i}]`;
    })
    .join(';');
  args.push('-filter_complex', `[0:v]split=${outputs.length}${split};${filters}`);

  outputs.forEach((out, i) => {
    args.push('-map', `[v${i}]`, '-map', '0:a:0?');
    args.push(...encoderArgs(out.height, encoder));
    if (fps) args.push('-r', String(Math.min(Number(fps) || 60, 60)));
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${audioBitrateKbps}k`);
    args.push('-tag:v', 'avc1', '-pix_fmt', 'yuv420p', '-sn', '-dn', '-movflags', '+faststart');
    args.push(path.join(outDir, `${out.height}p.mp4`));
  });
  return args;
}

function spawnFfmpeg(bin, args, { timeoutMs = 60 * 60 * 1000, onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('ffmpeg timed out')); }, timeoutMs);
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
      if (onLine) onLine(stderr);
    });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ code });
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    });
  });
}

/**
 * Build the ladder for one source file.
 *
 * Returns { renditions: [{ height, filePath, size }], skipped, estimatedMinutes }.
 * A failing encode is not fatal for the blob: the original bytes are already
 * archived, and a missing rung is recorded rather than propagated.
 */
async function runLadder({
  inputFile, outDir, plan, ffmpegPath = 'ffmpeg', encoder = 'libx264',
  audioBitrateKbps = 128, fps = null, timeoutMs, logger = console,
}) {
  if (!plan || !plan.heights || !plan.heights.length) {
    return { renditions: [], skipped: (plan && plan.skipped) || [], reason: plan ? plan.reason : 'no plan' };
  }
  await fsp.mkdir(outDir, { recursive: true });
  const outputs = plan.heights.map(height => ({ height }));
  const args = ffmpegLadderArgs({ inputFile, outDir, outputs, encoder, audioBitrateKbps, fps, portrait: Boolean(plan.portrait) });

  const started = Date.now();
  try {
    await spawnFfmpeg(ffmpegPath, args, { timeoutMs });
  } catch (error) {
    logger.warn?.(`[ladder] encode failed: ${error.message}`);
    return { renditions: [], skipped: plan.heights.map(height => ({ height, reason: `encode-failed: ${error.message.slice(0, 120)}` })), reason: 'encode-failed' };
  }

  const renditions = [];
  for (const output of outputs) {
    const filePath = path.join(outDir, `${output.height}p.mp4`);
    try {
      const stat = await fsp.stat(filePath);
      renditions.push({ height: output.height, filePath, size: stat.size });
    } catch {
      // One rung missing means ffmpeg wrote some but not all: report it, keep the rest.
      logger.warn?.(`[ladder] ${output.height}p missing after encode`);
    }
  }
  logger.log?.(`[ladder] ${renditions.length}/${outputs.length} rung(s) in ${Math.round((Date.now() - started) / 1000)}s`);
  return { renditions, skipped: plan.skipped || [], reason: null };
}

module.exports = {
  planLadder, runLadder, ffmpegLadderArgs, encoderArgs, topRungFor, spawnFfmpeg, isVideoBlob,
  RUNGS, RUNG_MAX_KBPS, CRF_FOR_HEIGHT, LADDER_MIN_BYTES, X264_MINUTES_PER_MINUTE, NVENC_MINUTES_PER_MINUTE,
};
