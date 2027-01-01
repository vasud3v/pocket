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

function makeWavHeader(dataBytes, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const buf = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

async function extractAudioFromHlsParallel(m3u8Url, wavPath, { ffmpegBin, inputHeaders = null, concurrency = 6 } = {}) {
  const hdrs = { 'User-Agent': 'curl/8.5.0', ...(inputHeaders || {}) };
  const plRes = await fetch(m3u8Url, { headers: hdrs, signal: AbortSignal.timeout(30_000) });
  if (!plRes.ok) throw new Error(`HLS playlist fetch failed (${plRes.status})`);
  const plText = await plRes.text();
  const base = new URL(m3u8Url);
  const segUrls = plText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => new URL(l, base).toString());
  if (!segUrls.length) throw new Error('HLS playlist contained no segments');

  const tmpDir = path.dirname(wavPath);
  const pcmParts = new Array(segUrls.length);
  let nextIdx = 0;

  const worker = async () => {
    for (;;) {
      const i = nextIdx++;
      if (i >= segUrls.length) return;
      const segPath = path.join(tmpDir, `seg_${i}.ts`);
      const pcmPath = path.join(tmpDir, `seg_${i}.pcm`);
      try {
        let buf = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const res = await fetch(segUrls[i], { headers: hdrs, signal: AbortSignal.timeout(60_000) });
          if (res.ok) {
            buf = Buffer.from(await res.arrayBuffer());
            break;
          }
          if (attempt === 2) throw new Error(`seg ${i} HTTP ${res.status}`);
          await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
        }
        await fsp.writeFile(segPath, buf);
        await runCapture(ffmpegBin, [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-fflags', '+discardcorrupt', '-ignore_unknown',
          '-i', segPath,
          '-map', '0:a:0?',
          '-vn', '-ac', '1', '-ar', '16000',
          '-f', 's16le', pcmPath,
        ], 60_000);
        const stat = await fsp.stat(pcmPath).catch(() => null);
        if (stat && stat.size > 0) pcmParts[i] = pcmPath;
      } finally {
        await fsp.rm(segPath, { force: true }).catch(() => {});
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, segUrls.length) }, () => worker());
  await Promise.all(workers);

  let totalBytes = 0;
  for (const p of pcmParts) {
    if (!p) continue;
    const st = await fsp.stat(p).catch(() => null);
    if (st) totalBytes += st.size;
  }
  const fh = await fsp.open(wavPath, 'w');
  try {
    await fh.write(makeWavHeader(totalBytes, 16000, 1, 16));
    for (const p of pcmParts) {
      if (!p) continue;
      const chunk = await fsp.readFile(p);
      await fh.write(chunk);
      await fsp.rm(p, { force: true }).catch(() => {});
    }
  } finally {
    await fh.close();
  }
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
    const inputStr = String(inputPath || '');
    const isRemote = /^https?:\/\//i.test(inputStr);
    const isHlsPlaylist = isRemote && /\.m3u8(\?|$)/i.test(inputStr);
    if (isHlsPlaylist) {
      await extractAudioFromHlsParallel(inputStr, wavPath, { ffmpegBin, inputHeaders, concurrency: 6 });
    } else {
      const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(inputStr);
      const netArgs = [];
      if (isRemote) {
        netArgs.push('-user_agent', 'curl/8.5.0', '-rw_timeout', '30000000');
        if (!isLoopback) {
          netArgs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
        }
        if (inputHeaders && typeof inputHeaders === 'object') {
          const hdrLines = Object.entries(inputHeaders)
            .filter(([, v]) => v != null && String(v).trim() !== '')
            .map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`);
          if (hdrLines.length) netArgs.push('-headers', `${hdrLines.join('\r\n')}\r\n`);
        }
      }
      await runCapture(ffmpegBin, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-fflags', '+discardcorrupt', '-ignore_unknown',
        ...netArgs,
        '-i', inputPath,
        '-map', '0:a:0?',
        '-vn', '-ac', '1', '-ar', '16000',
        '-f', 'wav', wavPath,
      ], 12 * 60 * 1000);
    }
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
  makeWavHeader,
  extractAudioFromHlsParallel,
  transcribeWithWhisper,
};
