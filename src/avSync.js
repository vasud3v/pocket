'use strict';

// Automatic A/V sync & drift repair using ffprobe + FFmpeg.
// Detects the most common real-world causes of out-of-sync .ts/.mkv/.mp4 videos:
//   1. Container start_time skew (|audioStart - videoStart| >= 80 ms)
//   2. Variable frame rate (VFR) causing gradual drift on browser/HLS seek
//   3. Audio/video stream duration mismatch (>= 500 ms on clips > 10s)
//
// Zero ML dependencies, zero false-positive shifts on already-synced videos,
// and includes a lossless -itsoffset helper for exact known ms offsets.

const { spawn } = require('child_process');
const { config } = require('./config');

const SKEW_THRESHOLD_MS = 80;
const DRIFT_THRESHOLD_MS = 500;
const VFR_RATIO_THRESHOLD = 0.10;
const MIN_DURATION_FOR_DRIFT_S = 10;

function parseRate(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (s.includes('/')) {
    const [num, den] = s.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
    return 0;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function analyzeStreams(probeJson) {
  const streams = Array.isArray(probeJson && probeJson.streams) ? probeJson.streams : [];
  const video = streams.find(s => s && s.codec_type === 'video');
  const audio = streams.find(s => s && s.codec_type === 'audio');
  if (!video || !audio) {
    return {
      needsFix: false,
      skewMs: 0,
      isVfr: false,
      durationDriftMs: 0,
      reasons: [],
      hasBothStreams: false,
    };
  }

  const vStart = Number(video.start_time) || 0;
  const aStart = Number(audio.start_time) || 0;
  const skewMs = Math.round((aStart - vStart) * 1000);

  const rFps = parseRate(video.r_frame_rate);
  const avgFps = parseRate(video.avg_frame_rate);
  const isVfr = rFps > 0 && avgFps > 0
    && Math.abs(rFps - avgFps) / Math.max(rFps, avgFps) > VFR_RATIO_THRESHOLD;

  const vDur = Number(video.duration) || 0;
  const aDur = Number(audio.duration) || 0;
  const durationDriftMs = (vDur > MIN_DURATION_FOR_DRIFT_S && aDur > MIN_DURATION_FOR_DRIFT_S)
    ? Math.round((aDur - vDur) * 1000)
    : 0;

  const reasons = [];
  if (Math.abs(skewMs) >= SKEW_THRESHOLD_MS) reasons.push(`start_time_skew:${skewMs}ms`);
  if (isVfr) reasons.push(`vfr:${avgFps.toFixed(2)}/${rFps.toFixed(2)}`);
  if (Math.abs(durationDriftMs) >= DRIFT_THRESHOLD_MS) reasons.push(`duration_drift:${durationDriftMs}ms`);

  return {
    needsFix: reasons.length > 0,
    skewMs,
    isVfr,
    durationDriftMs,
    rFps: Number(rFps.toFixed(3)),
    avgFps: Number(avgFps.toFixed(3)),
    reasons,
    hasBothStreams: true,
  };
}

function buildAvSyncFilterArgs(analysis) {
  if (!analysis || !analysis.needsFix) return [];
  const args = [];
  // Smoothly align audio timestamps to the video clock starting at PTS 0.
  args.push('-af', 'aresample=async=1:first_pts=0');
  if (analysis.isVfr) {
    args.push('-fps_mode', 'cfr');
  }
  return args;
}

/**
 * Builds lossless FFmpeg stream-copy args to shift audio relative to video.
 * - offsetMs > 0: delay audio (when audio comes BEFORE the action).
 * - offsetMs < 0: delay video (when audio comes AFTER the action).
 */
function buildLosslessShiftArgs(inputPath, outputPath, offsetMs) {
  const ms = Math.round(Number(offsetMs) || 0);
  if (ms === 0) {
    return ['-hide_banner', '-y', '-i', inputPath, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', outputPath];
  }
  const sec = (Math.abs(ms) / 1000).toFixed(3);
  if (ms > 0) {
    // Shift audio forward (later)
    return [
      '-hide_banner', '-y',
      '-i', inputPath,
      '-itsoffset', sec,
      '-i', inputPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      '-movflags', '+faststart',
      outputPath,
    ];
  }
  // Shift video forward (later) so late audio aligns earlier
  return [
    '-hide_banner', '-y',
    '-itsoffset', sec,
    '-i', inputPath,
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '1:a:0',
    '-c', 'copy',
    '-movflags', '+faststart',
    outputPath,
  ];
}

function probeAvSync(inputPath, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const bin = (config.large && config.large.ffprobePath) || 'ffprobe';
    const child = spawn(bin, [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,start_time,duration,r_frame_rate,avg_frame_rate',
      '-of', 'json',
      inputPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(analyzeStreams(null));
    }, timeoutMs);
    child.stdout.on('data', d => chunks.push(d));
    child.on('error', () => finish(analyzeStreams(null)));
    child.on('close', code => {
      if (code !== 0) return finish(analyzeStreams(null));
      try {
        finish(analyzeStreams(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        finish(analyzeStreams(null));
      }
    });
  });
}

module.exports = {
  SKEW_THRESHOLD_MS,
  DRIFT_THRESHOLD_MS,
  VFR_RATIO_THRESHOLD,
  parseRate,
  analyzeStreams,
  buildAvSyncFilterArgs,
  buildLosslessShiftArgs,
  probeAvSync,
};
