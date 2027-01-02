'use strict';

// TinyASR CPU runner (dkaraush/tinyasr / TelegramMessenger/TinyASR).
// - Discovers prebuilt `tinyasr` CLI binary (optional: returns graceful error
//   when not installed so the rest of the pipeline keeps running cleanly).
// - Extracts 16 kHz mono WAV in 5-minute overlapping chunks (10s overlap) to
//   keep RAM flat (< 64 MB) even on 4-hour+ videos.
// - Supports built-in Silero VAD speech gating and tinylid 78-language detection.
// - Formats output with smart word-timestamp WebVTT + paragraph transcript.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { mkdtemp, tmpRoot } = require('../tmp');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { config } = require('../config');
const vtt = require('./vtt');
const { labelForLang, normalizeLang } = require('./embedded');

const CHUNK_SECONDS = 5 * 60;
const CHUNK_OVERLAP_SECONDS = 10;
const MIN_SPEECH_RATIO = 0.01;
const DEFAULT_MODEL_DIR = process.env.TINYASR_MODEL_DIR || path.join(tmpRoot(), 'tinyasr-models');

let cachedBin = undefined;

function findBinary() {
  if (cachedBin !== undefined) return cachedBin;
  const explicit = process.env.TINYASR_BIN;
  if (explicit && fs.existsSync(explicit)) {
    cachedBin = explicit;
    return cachedBin;
  }
  for (const name of ['tinyasr', 'tinyasr-cli']) {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, [name], { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString('utf8').split(/\r?\n/)[0].trim();
      if (out) {
        cachedBin = out;
        return cachedBin;
      }
    } catch { /* not found */ }
  }
  cachedBin = null;
  return null;
}

function isAvailable() {
  return Boolean(findBinary());
}

function resetCacheForTest() {
  cachedBin = undefined;
}

function runProcess(bin, args, { timeoutMs = 5 * 60 * 1000, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
    });
    const outChunks = [];
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    if (captureStdout && child.stdout) child.stdout.on('data', d => outChunks.push(d));
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-4096); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(captureStdout ? Buffer.concat(outChunks).toString('utf8') : '');
      else reject(new Error(`${bin} exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

async function probeAudioInfo(inputPath) {
  const bin = (config.large && config.large.ffprobePath) || 'ffprobe';
  const out = await runProcess(bin, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=index,codec_type:stream_tags=language',
    '-of', 'json',
    inputPath,
  ], { timeoutMs: 20_000, captureStdout: true }).catch(() => '{}');
  let parsed = {};
  try { parsed = JSON.parse(out); } catch { return { hasAudio: false, duration: 0, audioLang: null }; }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const audio = streams.find(s => s.codec_type === 'audio');
  const duration = Number(parsed.format && parsed.format.duration) || 0;
  return {
    hasAudio: Boolean(audio),
    audioStreamIndex: audio ? Number(audio.index) : null,
    audioLang: audio && audio.tags && audio.tags.language ? normalizeLang(audio.tags.language) : null,
    duration,
  };
}

async function extractWavChunk(inputPath, outWav, startSec, durationSec, audioStreamIndex = null) {
  const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
  const args = ['-hide_banner', '-y'];
  if (startSec > 0) args.push('-ss', String(startSec));
  args.push('-i', inputPath);
  if (durationSec > 0) args.push('-t', String(durationSec));
  if (audioStreamIndex != null) args.push('-map', `0:${audioStreamIndex}`);
  else args.push('-map', '0:a:0');
  args.push('-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', outWav);
  await runProcess(bin, args, { timeoutMs: 3 * 60 * 1000 });
}

function mergeOverlappingWords(allWords, newWords, offsetSec, overlapCutoffSec) {
  for (const w of newWords) {
    const start = (Number(w.start ?? w.t0) || 0) + offsetSec;
    const end = Math.max(start, (Number(w.end ?? w.t1) || start + 0.15) + offsetSec);
    if (start < overlapCutoffSec) continue;
    allWords.push({
      word: String(w.word ?? w.text ?? '').trim(),
      start,
      end,
    });
  }
}

async function runTinyAsrChunk(bin, wavPath, { lang = 'auto', modelDir = DEFAULT_MODEL_DIR } = {}) {
  const args = ['--input', wavPath, '--format', 'json', '--vad', '--timestamps', '--model-dir', modelDir];
  if (lang && lang !== 'auto' && lang !== 'und') args.push('--lang', lang);
  const raw = await runProcess(bin, args, { timeoutMs: 10 * 60 * 1000, captureStdout: true });
  return JSON.parse(raw);
}

/**
 * Transcribes a local media file or HLS playlist into WebVTT + transcript.
 * Returns `{ status: 'ready' | 'no_speech', lang, label, vtt_content, ... }`.
 */
async function transcribeWithTinyAsr(inputPath, opts = {}) {
  const bin = opts.binary || findBinary();
  if (!bin) {
    const err = new Error('TinyASR binary is not installed (set TINYASR_BIN or install tinyasr on PATH)');
    err.code = 'tinyasr_unavailable';
    throw err;
  }
  const modelDir = opts.modelDir || DEFAULT_MODEL_DIR;
  await fsp.mkdir(modelDir, { recursive: true });

  const info = await probeAudioInfo(inputPath);
  if (!info.hasAudio) {
    return {
      status: 'no_speech',
      lang: opts.lang || 'und',
      label: labelForLang(opts.lang || 'und', 'Auto'),
      source: 'tinyasr',
      speech_ratio: 0,
      word_count: 0,
      duration_s: Math.ceil(info.duration || 0),
    };
  }

  const totalDur = info.duration > 0 ? info.duration : CHUNK_SECONDS;
  const tmpDir = await mkdtemp('mwp-asr-');
  const allWords = [];
  let detectedLang = opts.lang && opts.lang !== 'auto' ? normalizeLang(opts.lang) : (info.audioLang || 'und');
  let speechSeconds = 0;

  try {
    const step = CHUNK_SECONDS;
    let offset = 0;
    let chunkIdx = 0;
    while (offset < totalDur) {
      const dur = Math.min(CHUNK_SECONDS + CHUNK_OVERLAP_SECONDS, totalDur - offset);
      if (dur < 0.5) break;
      const wavPath = path.join(tmpDir, `chunk_${chunkIdx}.wav`);
      await extractWavChunk(inputPath, wavPath, offset, dur, info.audioStreamIndex);
      const res = await runTinyAsrChunk(bin, wavPath, {
        lang: detectedLang !== 'und' ? detectedLang : 'auto',
        modelDir,
      });
      await fsp.rm(wavPath, { force: true }).catch(() => {});

      if (res && res.language && detectedLang === 'und') {
        detectedLang = normalizeLang(res.language);
      }
      if (res && Number.isFinite(Number(res.speech_seconds))) {
        speechSeconds += Number(res.speech_seconds);
      } else if (res && Number.isFinite(Number(res.speech_ratio))) {
        speechSeconds += Number(res.speech_ratio) * Math.min(step, dur);
      }
      const chunkWords = Array.isArray(res && res.words) ? res.words : [];
      const cutoff = chunkIdx === 0 ? 0 : offset + CHUNK_OVERLAP_SECONDS / 2;
      mergeOverlappingWords(allWords, chunkWords, offset, cutoff);

      offset += step;
      chunkIdx += 1;
      if (info.duration <= 0) break;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const speechRatio = totalDur > 0 ? Math.min(1, speechSeconds / totalDur) : 0;
  if (!allWords.length || (speechSeconds > 0 && speechRatio < MIN_SPEECH_RATIO)) {
    return {
      status: 'no_speech',
      lang: detectedLang,
      label: labelForLang(detectedLang, 'Auto'),
      source: 'tinyasr',
      speech_ratio: Number(speechRatio.toFixed(4)),
      word_count: 0,
      duration_s: Math.ceil(totalDur),
      engine_version: 'tinyasr',
    };
  }

  const cues = vtt.buildCuesFromWords(allWords);
  const vttContent = vtt.formatCuesToVtt(cues, { karaoke: opts.karaoke === true });
  const transcriptText = vtt.buildTranscriptText(cues);
  return {
    status: 'ready',
    lang: detectedLang,
    label: labelForLang(detectedLang, 'Auto'),
    source: 'tinyasr',
    vtt_content: vttContent,
    transcript_text: transcriptText,
    speech_ratio: Number(speechRatio.toFixed(4)),
    word_count: vtt.countWords(transcriptText),
    duration_s: Math.ceil(totalDur),
    engine_version: 'tinyasr',
  };
}

module.exports = {
  CHUNK_SECONDS,
  CHUNK_OVERLAP_SECONDS,
  DEFAULT_MODEL_DIR,
  findBinary,
  isAvailable,
  resetCacheForTest,
  probeAudioInfo,
  extractWavChunk,
  mergeOverlappingWords,
  transcribeWithTinyAsr,
};
