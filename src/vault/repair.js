'use strict';

// Single-pass local video repair for Vault downloads.
//
// Files that browsers cannot play natively (.ts, .mkv, .avi, .mov, .wmv, .flv,
// .ogv, .m4v) are repaired on D:\catbox_vault right after download and before
// upload — avoiding double download/upload bandwidth and double HF storage.
//
// Strategy:
//   * Clean H.264/AAC inside .ts/.mkv/.mov -> fast stream-copy remux to .mp4
//   * Non-web codec / 10-bit / AC3 / corrupt -> fault-tolerant H.264 + AAC encode
//   * If disk is tight or ffmpeg fails -> fall back cleanly to uploading raw file

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { needsVideoRepair } = require('../hlsDiscord');

const REPAIR_EXTS = new Set([
  '.ts', '.mts', '.m2ts', '.mkv', '.avi', '.mov', '.wmv', '.asf',
  '.flv', '.f4v', '.ogv', '.m4v', '.mpg', '.mpeg', '.mpe', '.m2v',
  '.vob', '.webm', '.3gp', '.3g2', '.divx',
]);
const MIN_EXTRA_DISK_BYTES = 1024 * 1024 * 1024; // 1 GiB safety margin
const DEFAULT_REMUX_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_ENCODE_TIMEOUT_MS = 30 * 60 * 1000;

function extOf(filename) {
  return path.extname(String(filename || '')).toLowerCase();
}

function shouldAttemptLocalRepair(filename, mime = '') {
  const ext = extOf(filename);
  if (REPAIR_EXTS.has(ext)) return true;
  const m = String(mime || '').toLowerCase();
  return m === 'video/mp2t' || m === 'video/x-matroska' || m === 'video/x-msvideo' || m === 'video/quicktime';
}

function hasDiskForRepair(freeDiskBytes, fileSize) {
  if (freeDiskBytes == null || !Number.isFinite(Number(freeDiskBytes))) return true;
  const needed = Math.max(0, Number(fileSize) || 0) * 1.2 + MIN_EXTRA_DISK_BYTES;
  return Number(freeDiskBytes) >= needed;
}

function planRepairMode(probe = {}) {
  const { repair, reasons } = needsVideoRepair(probe);
  return {
    mode: repair ? 'encode' : 'remux',
    reasons,
  };
}

function buildMp4RepairArgs({ inputPath, outputPath, mode = 'remux', audioCodec = null }) {
  const args = [
    '-hide_banner',
    '-y',
    '-fflags', '+genpts+discardcorrupt',
    '-err_detect', 'ignore_err',
    '-i', String(inputPath),
    '-map', '0:v:0',
    '-map', '0:a:0?',
  ];
  if (mode === 'remux') {
    args.push('-c', 'copy');
    if (String(audioCodec || '').toLowerCase() === 'aac') {
      args.push('-bsf:a', 'aac_adtstoasc');
    }
  } else {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'high',
      '-level', '4.1',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ac', '2',
      '-ar', '48000',
    );
  }
  args.push('-movflags', '+faststart', '-max_muxing_queue_size', '1024', String(outputPath));
  return args;
}

function resolveBins() {
  let cfgFfmpeg = null;
  try { cfgFfmpeg = require('../config').config.large.ffmpegPath; } catch { /* ignore */ }
  const ffmpeg = process.env.FFMPEG_PATH || cfgFfmpeg || 'ffmpeg';
  const ffprobe = process.env.FFPROBE_PATH
    || (/ffmpeg(\.exe)?$/i.test(ffmpeg)
      ? ffmpeg.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'))
      : 'ffprobe');
  return { ffmpeg, ffprobe };
}

function runCommand(bin, args, { timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let proc;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return reject(err);
    }
    const finish = (err, val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    const killProc = (reason) => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      finish(new Error(reason));
    };
    const onAbort = () => killProc('Repair aborted.');
    const timer = timeoutMs > 0 ? setTimeout(() => killProc(`${bin} timed out after ${timeoutMs}ms`), timeoutMs) : null;
    if (timer && timer.unref) timer.unref();
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    proc.stdout.on('data', (d) => { if (stdout.length < 65536) stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { if (stderr.length < 65536) stderr += d.toString('utf8'); });
    proc.on('error', (err) => finish(err));
    proc.on('close', (code) => {
      if (code === 0) finish(null, { stdout, stderr });
      else finish(new Error(`${bin} exited ${code}: ${stderr.slice(-300).trim()}`));
    });
  });
}

async function probeLocalVideo(inputPath, { ffprobeBin, signal } = {}) {
  const bin = ffprobeBin || resolveBins().ffprobe;
  try {
    const { stdout } = await runCommand(bin, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_streams',
      '-show_format',
      String(inputPath),
    ], { timeoutMs: 30000, signal });
    const parsed = JSON.parse(stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const v = streams.find(s => s && s.codec_type === 'video') || {};
    const a = streams.find(s => s && s.codec_type === 'audio') || {};
    return {
      videoCodec: v.codec_name || null,
      audioCodec: a.codec_name || null,
      pixFmt: v.pix_fmt || null,
      width: Number(v.width) || null,
      height: Number(v.height) || null,
      duration: Number(parsed.format && parsed.format.duration) || 0,
    };
  } catch {
    return { videoCodec: null, audioCodec: null, pixFmt: null, corrupt: true };
  }
}

async function repairVideoFile({
  inputPath,
  outputPath,
  freeDiskBytes = null,
  fileSize = 0,
  ffmpegBin = null,
  ffprobeBin = null,
  signal = null,
  remuxTimeoutMs = DEFAULT_REMUX_TIMEOUT_MS,
  encodeTimeoutMs = DEFAULT_ENCODE_TIMEOUT_MS,
}) {
  if (!hasDiskForRepair(freeDiskBytes, fileSize)) {
    return { repaired: false, reason: 'low_disk' };
  }
  const bins = resolveBins();
  const ffmpeg = ffmpegBin || bins.ffmpeg;
  const ffprobe = ffprobeBin || bins.ffprobe;
  const probe = await probeLocalVideo(inputPath, { ffprobeBin: ffprobe, signal });
  const plan = planRepairMode(probe);

  const tryMode = async (mode) => {
    const args = buildMp4RepairArgs({ inputPath, outputPath, mode, audioCodec: probe.audioCodec });
    await runCommand(ffmpeg, args, {
      timeoutMs: mode === 'remux' ? remuxTimeoutMs : encodeTimeoutMs,
      signal,
    });
    const stat = fs.statSync(outputPath);
    if (!stat || stat.size <= 0) throw new Error('Repaired MP4 is empty.');
    return { repaired: true, mode, outputPath, size: stat.size, mime: 'video/mp4', ext: '.mp4' };
  };

  try {
    return await tryMode(plan.mode);
  } catch (firstErr) {
    try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
    if (plan.mode === 'remux' && !(signal && signal.aborted)) {
      try {
        return await tryMode('encode');
      } catch (secondErr) {
        try { fs.rmSync(outputPath, { force: true }); } catch { /* ignore */ }
        return { repaired: false, reason: secondErr.message };
      }
    }
    return { repaired: false, reason: firstErr.message };
  }
}

module.exports = {
  REPAIR_EXTS,
  shouldAttemptLocalRepair,
  hasDiskForRepair,
  planRepairMode,
  buildMp4RepairArgs,
  probeLocalVideo,
  repairVideoFile,
};
