'use strict';

// faster-whisper CPU subtitle engine (hub + all 4 spokes).
// - Zero Rust compilation: runs via Python `faster-whisper` (int8 CPU, Silero VAD).
// - Auto-detects 99 languages with word-level timestamps.
// - Works on local MP4/TS files AND remote Discord HLS .m3u8 URLs (extracts 16 kHz mono WAV).

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { config } = require('../config');
const vtt = require('./vtt');
const { labelForLang, normalizeLang } = require('./embedded');

const RUNNER_SCRIPT = path.join(__dirname, 'faster_whisper_run.py');
const MIN_SPEECH_RATIO = 0.01;

let cachedPython = undefined;
let cachedHasFfmpeg = undefined;

function hasFfmpegBinary() {
  if (cachedHasFfmpeg !== undefined) return cachedHasFfmpeg;
  const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 5_000 });
    cachedHasFfmpeg = true;
  } catch {
    cachedHasFfmpeg = false;
  }
  return cachedHasFfmpeg;
}

function findPythonWithWhisper() {
  if (cachedPython !== undefined) return cachedPython;
  const candidates = process.platform === 'win32'
    ? ['python', 'python3', 'py']
    : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-c', 'import faster_whisper'], { stdio: 'ignore', timeout: 10_000 });
      cachedPython = bin;
      return cachedPython;
    } catch { /* try next */ }
  }
  cachedPython = null;
  return null;
}

function isAvailable() {
  return Boolean(findPythonWithWhisper()) && hasFfmpegBinary();
}

function resetCacheForTest() {
  cachedPython = undefined;
  cachedHasFfmpeg = undefined;
}

function formatWhisperOutput(rawJson, fallbackLang = 'und') {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson) : (rawJson || {});
  const lang = normalizeLang(data.language || fallbackLang || 'und');
  const duration = Number(data.duration) || 0;
  const speechSeconds = Number(data.speech_seconds) || 0;
  const words = Array.isArray(data.words) ? data.words : [];
  const speechRatio = duration > 0 ? Math.min(1, speechSeconds / duration) : (words.length ? 1 : 0);

  if (!words.length || (duration > 0 && speechRatio < MIN_SPEECH_RATIO)) {
    return {
      status: 'no_speech',
      lang,
      label: labelForLang(lang, 'Auto'),
      source: 'tinyasr',
      speech_ratio: Number(speechRatio.toFixed(4)),
      word_count: 0,
      duration_s: Math.ceil(duration),
      engine_version: `faster-whisper-${process.env.WHISPER_MODEL || 'base'}`,
    };
  }

  const cues = vtt.buildCuesFromWords(words);
  const vttContent = vtt.formatCuesToVtt(cues);
  const transcriptText = vtt.buildTranscriptText(cues);
  return {
    status: 'ready',
    lang,
    label: labelForLang(lang, 'Auto'),
    source: 'tinyasr',
    vtt_content: vttContent,
    transcript_text: transcriptText,
    speech_ratio: Number(speechRatio.toFixed(4)),
    word_count: vtt.countWords(transcriptText),
    duration_s: Math.ceil(duration),
    engine_version: `faster-whisper-${process.env.WHISPER_MODEL || 'base'}`,
  };
}

function runCapture(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-2048); });
    child.on('error', e => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new Error(`${bin} exited ${code}: ${err.slice(-300)}`));
    });
  });
}

async function transcribeWithWhisper(inputPath, { lang = 'auto', inputHeaders = null, timeoutMs = 20 * 60 * 1000 } = {}) {
  const py = findPythonWithWhisper();
  if (!py) {
    const err = new Error('faster-whisper is not installed');
    err.code = 'whisper_unavailable';
    throw err;
  }
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mwp-fw-'));
  const wavPath = path.join(tmpDir, 'audio.wav');
  try {
    const ffmpegBin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    const isRemote = /^https?:\/\//i.test(String(inputPath || ''));
    const netArgs = [];
    if (isRemote) {
      netArgs.push('-user_agent', 'curl/8.5.0', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
      if (inputHeaders && typeof inputHeaders === 'object') {
        const hdrLines = Object.entries(inputHeaders)
          .filter(([, v]) => v != null && String(v).trim() !== '')
          .map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`);
        if (hdrLines.length) netArgs.push('-headers', `${hdrLines.join('\r\n')}\r\n`);
      }
    }
    await runCapture(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      ...netArgs,
      '-i', inputPath,
      '-map', '0:a:0?',
      '-vn', '-ac', '1', '-ar', '16000',
      '-f', 'wav', wavPath,
    ], 12 * 60 * 1000);
    const jsonStr = await runCapture(py, [
      RUNNER_SCRIPT,
      '--input', wavPath,
      '--lang', lang || 'auto',
      '--model', process.env.WHISPER_MODEL || 'base',
    ], timeoutMs);
    return formatWhisperOutput(jsonStr, lang);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  isAvailable,
  findPythonWithWhisper,
  resetCacheForTest,
  formatWhisperOutput,
  transcribeWithWhisper,
};
