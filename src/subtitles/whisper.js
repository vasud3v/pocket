'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('../config');
const vtt = require('./vtt');
const { normalizeLang } = require('./embedded');
const { mkdtemp, tmpRoot } = require('../tmp');

let _probe = null; // { python, available, checkedAt }

function which(bin) {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const child = spawn(cmd, [bin], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const line = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      resolve(line || null);
    });
    child.on('error', () => resolve(null));
  });
}

async function findPythonWithWhisper() {
  const now = Date.now();
  if (_probe && now - _probe.checkedAt < 10 * 60 * 1000) return _probe.python;
  const candidates = process.platform === 'win32'
    ? ['python', 'python3', 'py']
    : ['python3', 'python'];
  for (const bin of candidates) {
    const found = await which(bin);
    if (!found) continue;
    const ok = await new Promise((resolve) => {
      const child = spawn(found, ['-c', 'import faster_whisper, json; print("ok")'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve(code === 0 && out.includes('ok')));
      child.on('error', () => resolve(false));
    });
    if (ok) {
      _probe = { python: found, available: true, checkedAt: now };
      return found;
    }
  }
  _probe = { python: null, available: false, checkedAt: now };
  return null;
}

let _cachedFfmpegOk = undefined;

async function hasFfmpeg() {
  if (_cachedFfmpegOk !== undefined) return _cachedFfmpegOk;
  const bin = ffmpegBinPath();
  _cachedFfmpegOk = await new Promise((resolve) => {
    const child = spawn(bin, ['-version'], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return _cachedFfmpegOk;
}

async function hasFasterWhisper() {
  const [py, ff] = await Promise.all([findPythonWithWhisper(), hasFfmpeg()]);
  return Boolean(py && ff);
}

function ffmpegBinPath() {
  return (config.large && config.large.ffmpegPath) || 'ffmpeg';
}

function ffprobeBinPath() {
  const p = ffmpegBinPath();
  return p.replace(/ffmpeg(\.exe)?$/i, (m) => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'));
}

async function probeDurationSeconds(inputPath, { inputHeaders = null } = {}) {
  try {
    const args = ['-v', 'error'];
    const isRemote = /^https?:\/\//i.test(String(inputPath || ''));
    if (isRemote && inputHeaders) {
      const hdr = Object.entries(inputHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
      args.push('-headers', hdr);
    }
    args.push('-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', String(inputPath));
    const out = await new Promise((resolve) => {
      const child = spawn(ffprobeBinPath(), args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let buf = '';
      child.stdout.on('data', (d) => { buf += d; });
      child.on('close', (code) => resolve(code === 0 ? buf : ''));
      child.on('error', () => resolve(''));
    });
    const n = Number(String(out).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function statSize(inputPath) {
  try {
    if (/^https?:\/\//i.test(String(inputPath || ''))) return null;
    const st = await fsp.stat(String(inputPath));
    return st.isFile() ? Number(st.size) || 0 : null;
  } catch {
    return null;
  }
}

async function getFreeBytes(dir) {
  try {
    if (fs.promises.statfs) {
      const s = await fs.promises.statfs(dir);
      return Number(s.bavail) * Number(s.bsize);
    }
  } catch {}
  return null;
}

function estimateWavBytes(durationSec) {
  // 16kHz mono 16-bit PCM + small WAV header
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  return Math.ceil(durationSec * 16000 * 2 + 4096);
}

async function ensureDiskSpace(dir, neededBytes, label) {
  if (!neededBytes || neededBytes <= 0) return;
  const free = await getFreeBytes(dir);
  if (free == null) return; // can't determine -> don't block
  const headroom = Math.max(256 * 1024 * 1024, Math.floor(neededBytes * 0.15)); // 15% or 256MB
  if (free < neededBytes + headroom) {
    const err = new Error(`insufficient disk space for ${label}: need ~${Math.ceil((neededBytes + headroom) / (1024 * 1024))}MB free, have ${Math.ceil(free / (1024 * 1024))}MB on ${dir}`);
    err.code = 'insufficient_disk';
    throw err;
  }
}

function spawnCollect(bin, args, { timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      const err = new Error(`${path.basename(bin)} timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.code = 'timeout';
      reject(err);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > 10 * 1024 * 1024) stdout = stdout.slice(-10 * 1024 * 1024);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-512 * 1024);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ stdout, stderr });
      const err = new Error(`${path.basename(bin)} exited ${code}: ${stderr.trim().slice(-500)}`);
      err.code = code;
      err.stderr = stderr;
      reject(err);
    });
  });
}

async function extractAudioWavSegment(inputPath, wavPath, { ffmpegBin, inputHeaders = null, ss = 0, t = null, timeoutMs = 15 * 60 * 1000, retries = 3 } = {}) {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  const isRemote = /^https?:\/\//i.test(String(inputPath || ''));
  if (isRemote && inputHeaders) {
    const hdr = Object.entries(inputHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
    args.push('-headers', hdr);
  }
  if (isRemote) {
    args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
  }
  // Seek before input for local files (fast). For remote, seek before input too (works for HTTP range) then also safe.
  if (ss > 0) args.push('-ss', String(ss));
  args.push('-i', String(inputPath));
  if (t != null) args.push('-t', String(t));
  args.push('-vn', '-sn', '-dn', '-map', '0:a:0?', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await spawnCollect(ffmpegBin, args, { timeoutMs });
      return;
    } catch (err) {
      const msg = String((err && err.message) || '');
      const transient = isRemote && /502|503|530|429|econnreset|etimedout|connection reset|end of file|tls|ssl|i\/o error/i.test(msg);
      if (!transient || attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

function classifyError(err) {
  const msg = String((err && err.message) || err || '').toLowerCase();
  if (!msg) return 'unknown';
  if (msg.includes('no space left') || msg.includes('insufficient disk')) return 'disk_full';
  if (msg.includes('timed out') || (err && err.code === 'timeout')) return 'timeout';
  if (msg.includes('not installed') || msg.includes('whisper_unavailable')) return 'unavailable';
  return 'error';
}

function computeChunkSeconds(durationSec) {
  // 10 min chunks: good balance of overhead vs memory/time bound.
  // Smaller for very long files to keep per-chunk under timeout.
  if (durationSec && durationSec > 3 * 3600) return 300; // 5 min for >3h
  return 600;
}

function computePerChunkTimeoutMs(chunkSec) {
  // CPU whisper can be slower than realtime on small runners; give generous headroom.
  const factorMs = Number(process.env.WHISPER_TIMEOUT_FACTOR_MS_PER_SEC || 12000); // 12s processing budget per 1s audio
  const base = Math.max(5 * 60 * 1000, Math.round(chunkSec * factorMs));
  const cap = Number(process.env.WHISPER_CHUNK_TIMEOUT_MS || 25 * 60 * 1000);
  return Math.min(cap, base);
}

function computeMaxDurationSec() {
  const n = Number(process.env.WHISPER_MAX_DURATION_SEC || 4 * 3600); // default 4 hours
  return Number.isFinite(n) && n > 0 ? n : 4 * 3600;
}

function wordsToVtt(words) {
  const cues = [];
  let cur = null;
  const flush = () => { if (cur && cur.text.trim()) cues.push(cur); cur = null; };
  for (const w of (Array.isArray(words) ? words : [])) {
    const token = String(w && w.word != null ? w.word : '').trim();
    if (!token) continue;
    const start = Math.max(0, Number(w.start) || 0);
    const end = Math.max(start + 0.05, Number(w.end) || (start + 0.4));
    if (!cur) cur = { start, end, text: token };
    else {
      cur.text += (cur.text ? ' ' : '') + token;
      cur.end = end;
    }
    const dur = cur.end - cur.start;
    const punct = /[.!?…]$/.test(token);
    if (dur >= 5 || (punct && dur >= 1.2) || cur.text.length >= 90) flush();
  }
  flush();
  return vtt.formatCuesToVtt(cues);
}

function resolveTask(taskHint) {
  const raw = String(taskHint || process.env.WHISPER_TASK || 'translate').trim().toLowerCase();
  return raw === 'transcribe' ? 'transcribe' : 'translate';
}

const FOREIGN_SCRIPT_RE = /[\u0400-\u04FF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF]/g;

function isForeignScriptFallback(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (!clean) return false;
  const foreign = (clean.match(FOREIGN_SCRIPT_RE) || []).length;
  return foreign > 0 && foreign / clean.length >= 0.4;
}

async function runWhisperBatchPython(py, items, { task, timeoutMs }) {
  const script = path.join(__dirname, 'faster_whisper_run.py');
  const threads = Math.max(1, Math.min(os.cpus().length, Number(process.env.WHISPER_THREADS || os.cpus().length || 2)));
  const resolvedTask = resolveTask(task);
  const args = [script, '--batch-json', JSON.stringify(items), '--task', resolvedTask, '--threads', String(threads)];
  if (process.env.WHISPER_MODEL) args.push('--model', process.env.WHISPER_MODEL);
  const res = await spawnCollect(py, args, { timeoutMs });
  const line = (res.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`Invalid faster-whisper batch JSON output: ${err.message}`);
  }
  return Array.isArray(parsed && parsed.results) ? parsed.results : [];
}

async function runWhisperPython(py, wavPath, { lang, task, timeoutMs }) {
  const script = path.join(__dirname, 'faster_whisper_run.py');
  const threads = Math.max(1, Math.min(os.cpus().length, Number(process.env.WHISPER_THREADS || os.cpus().length || 2)));
  const resolvedTask = resolveTask(task);
  const args = [script, '--input', wavPath, '--lang', String(lang || 'auto'), '--task', resolvedTask, '--threads', String(threads)];
  if (process.env.WHISPER_MODEL) args.push('--model', process.env.WHISPER_MODEL);
  const res = await spawnCollect(py, args, { timeoutMs });
  const line = (res.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  let parsed;
  try { parsed = JSON.parse(line); } catch {
    const err = new Error('faster-whisper returned invalid JSON');
    err.code = 'bad_json';
    throw err;
  }
  return parsed;
}

async function transcribeWithWhisper(inputPath, { lang = 'auto', task = null, inputHeaders = null, timeoutMs = 20 * 60 * 1000, heartbeat = null } = {}) {
  const resolvedTask = resolveTask(task);
  const py = await findPythonWithWhisper();
  if (!py) {
    const err = new Error('faster-whisper is not installed');
    err.code = 'whisper_unavailable';
    throw err;
  }
  const tmpDir = await mkdtemp('mwp-fw-');
  try {
    const ffmpegBin = ffmpegBinPath();
    const inputStr = String(inputPath || '');
    const isRemote = /^https?:\/\//i.test(inputStr);
    const isHlsPlaylist = isRemote && /\.m3u8(\?|$)/i.test(inputStr);
    const localSize = await statSize(inputStr);
    const durationSec = await probeDurationSeconds(inputStr, { inputHeaders });
    const maxDur = computeMaxDurationSec();
    if (durationSec && durationSec > maxDur) {
      const err = new Error(`media too long for automatic subtitles (${Math.round(durationSec)}s > ${maxDur}s limit)`);
      err.code = 'too_long';
      throw err;
    }

    // Disk preflight (estimate). For remote unknown duration, estimate from local size if any.
    let estSeconds = durationSec;
    if (!estSeconds && localSize) {
      // rough fallback: assume ~1 Mbps average -> bytes/125000 sec, clamp 60..maxDur
      estSeconds = Math.max(60, Math.min(maxDur, localSize / 125000));
    }
    const estWav = estimateWavBytes(estSeconds || 600); // default 10 min if unknown
    await ensureDiskSpace(tmpDir, estWav, 'whisper audio extraction');

    // Decide chunking
    const chunkSec = computeChunkSeconds(durationSec || estSeconds || 0);
    const totalSec = durationSec || estSeconds || 0;
    const useChunking = !isHlsPlaylist && (totalSec > chunkSec || (!durationSec && localSize && localSize > 200 * 1024 * 1024));

    if (isHlsPlaylist) {
      // HLS: extract whole stream to wav (existing behavior) but with disk preflight + dynamic timeout.
      const wavPath = path.join(tmpDir, 'audio.wav');
      const extractTimeout = Math.min(30 * 60 * 1000, Math.max(10 * 60 * 1000, Math.round((totalSec || 1200) * 2000)));
      await extractAudioWavSegment(inputStr, wavPath, { ffmpegBin, inputHeaders, timeoutMs: extractTimeout });
      if (heartbeat) await heartbeat({ phase: 'transcribe' });
      const perTimeout = computePerChunkTimeoutMs(totalSec || 1200);
      const parsed = await runWhisperPython(py, wavPath, { lang, task: resolvedTask, timeoutMs: Math.max(timeoutMs, perTimeout) });
      return normalizeWhisperResult(parsed, lang, resolvedTask);
    }

    if (!useChunking) {
      const wavPath = path.join(tmpDir, 'audio.wav');
      const extractTimeout = Math.min(20 * 60 * 1000, Math.max(5 * 60 * 1000, Math.round((totalSec || 600) * 1500)));
      await extractAudioWavSegment(inputStr, wavPath, { ffmpegBin, inputHeaders, timeoutMs: extractTimeout });
      if (heartbeat) await heartbeat({ phase: 'transcribe' });
      const perTimeout = computePerChunkTimeoutMs(totalSec || durationSec || 600);
      const parsed = await runWhisperPython(py, wavPath, { lang, task: resolvedTask, timeoutMs: Math.max(timeoutMs, perTimeout) });
      return normalizeWhisperResult(parsed, lang, resolvedTask);
    }

    // Chunked path: extract+transcribe per window, merge.
    const allWords = [];
    let speechSeconds = 0;
    const explicitLang = normalizeLang(lang);
    const hasExplicitLang = Boolean(explicitLang && explicitLang !== 'auto' && explicitLang !== 'und');
    let detectedSourceLang = hasExplicitLang ? explicitLang : 'und';
    const overlapSec = 10;
    const stepSec = Math.max(60, chunkSec - overlapSec);
    const batchSize = Math.max(1, Math.min(6, Number(process.env.WHISPER_BATCH_CHUNKS || 4)));
    let chunkCount = 0;
    let droppedForeignTotal = 0;
    let rawWordsTotal = 0;
    const loopLimitSec = durationSec || maxDur;
    const maxChunks = Math.ceil(Math.min(loopLimitSec, maxDur) / stepSec) + 2;
    let consecutiveEmpty = 0;
    let offset = 0;
    let hitEnd = false;
    while (offset < loopLimitSec && !hitEnd && chunkCount < maxChunks) {
      const batch = [];
      for (let b = 0; b < batchSize && offset < loopLimitSec && chunkCount < maxChunks; b += 1) {
        chunkCount++;
        const wavPath = path.join(tmpDir, `chunk-${chunkCount}.wav`);
        const remaining = durationSec ? Math.max(0, durationSec - offset) : chunkSec;
        const thisLen = durationSec ? Math.min(chunkSec, remaining) : chunkSec;
        if (thisLen <= 0.5) { hitEnd = true; break; }
        const cutoffSec = chunkCount === 1 ? 0 : offset + overlapSec / 2;
        await ensureDiskSpace(tmpDir, estimateWavBytes(thisLen), `whisper chunk ${chunkCount}`);
        const extractTimeout = Math.min(15 * 60 * 1000, Math.max(3 * 60 * 1000, Math.round(thisLen * 1500)));
        await extractAudioWavSegment(inputStr, wavPath, { ffmpegBin, inputHeaders, ss: offset, t: thisLen, timeoutMs: extractTimeout });
        let wavSize = 0;
        try { const st = await fsp.stat(wavPath); wavSize = st.size || 0; } catch {}
        if (!durationSec && wavSize < 4000) {
          await fsp.rm(wavPath, { force: true }).catch(() => {});
          hitEnd = true;
          break;
        }
        const langForChunk = hasExplicitLang
          ? explicitLang
          : (detectedSourceLang !== 'und' && !(resolvedTask === 'translate' && detectedSourceLang === 'en')
              ? detectedSourceLang
              : 'auto');
        batch.push({ input: wavPath, lang: langForChunk, task: resolvedTask, offset, thisLen, cutoffSec, wavSize });
        if (durationSec && offset + thisLen >= durationSec - 0.5) { hitEnd = true; break; }
        offset += stepSec;
      }
      if (!batch.length) break;
      if (heartbeat) await heartbeat({ phase: 'transcribe', offset: batch[0].offset, chunk: chunkCount });
      const totalBatchSec = batch.reduce((s, item) => s + item.thisLen, 0);
      const batchTimeout = Math.min(60 * 60 * 1000, Math.max(computePerChunkTimeoutMs(batch[0].thisLen), computePerChunkTimeoutMs(totalBatchSec)));
      const parsedList = batch.length === 1
        ? [await runWhisperPython(py, batch[0].input, { lang: batch[0].lang, task: resolvedTask, timeoutMs: batchTimeout })]
        : await runWhisperBatchPython(
            py,
            batch.map(({ input, lang: l, task: t }) => ({ input, lang: l, task: t })),
            { task: resolvedTask, timeoutMs: batchTimeout },
          );
      for (let i = 0; i < batch.length; i += 1) {
        const meta = batch[i];
        const parsed = parsedList[i] || {};
        const chunkSource = normalizeLang(parsed.source_language || parsed.language) || (hasExplicitLang ? explicitLang : 'und');
        const chunkProb = Number(parsed.source_language_prob);
        const chunkSpeech = Number(parsed.speech_seconds) || 0;
        const chunkWords = Array.isArray(parsed.words) ? parsed.words : [];
        const confidentSource = hasExplicitLang
          || (chunkSource !== 'und' && chunkWords.length >= 20 && chunkSpeech >= 10 && (!Number.isFinite(chunkProb) || chunkProb >= 0.7 || chunkProb === 0));
        if (!hasExplicitLang && detectedSourceLang === 'und' && confidentSource) {
          detectedSourceLang = chunkSource;
        } else if (!hasExplicitLang && resolvedTask === 'translate' && detectedSourceLang === 'en' && chunkSource !== 'en' && chunkSource !== 'und' && confidentSource) {
          detectedSourceLang = chunkSource;
        }
        speechSeconds += chunkSpeech;
        rawWordsTotal += chunkWords.length;
        for (const w of chunkWords) {
          const token = String(w && w.word != null ? w.word : '').trim();
          if (!token) continue;
          if (resolvedTask === 'translate' && isForeignScriptFallback(token)) {
            droppedForeignTotal += 1;
            continue;
          }
          const start = (Number(w.start) || 0) + meta.offset;
          const end = (Number(w.end) || 0) + meta.offset;
          if (meta.cutoffSec > 0 && start < meta.cutoffSec) continue;
          const last = allWords[allWords.length - 1];
          if (last && token.toLowerCase() === String(last.word).toLowerCase() && Math.abs(start - last.start) < 1.0) continue;
          allWords.push({ word: token, start: round3(start), end: round3(Math.max(start, end)) });
        }
        await fsp.rm(meta.input, { force: true }).catch(() => {});
        if (!durationSec) {
          if (chunkWords.length === 0) consecutiveEmpty++; else consecutiveEmpty = 0;
          if (consecutiveEmpty >= 3) { hitEnd = true; break; }
        }
      }
    }

    if (resolvedTask === 'translate' && rawWordsTotal >= 10 && droppedForeignTotal / rawWordsTotal >= 0.8) {
      const err = new Error(`translation fallback detected (${droppedForeignTotal}/${rawWordsTotal} tokens remained non-English; check WHISPER_MODEL)`);
      err.code = 'translation_fallback';
      throw err;
    }

    const vttText = wordsToVtt(allWords);
    const cues = vtt.parseVtt(vttText);
    const fullText = vtt.buildTranscriptText(cues, 4);
    const durationOut = durationSec ? round2(durationSec) : (allWords.length ? round2(allWords[allWords.length - 1].end) : 0);
    return {
      lang: resolvedTask === 'translate' ? 'en' : detectedSourceLang,
      sourceLang: detectedSourceLang,
      task: resolvedTask,
      vtt: vttText,
      text: fullText,
      wordCount: allWords.length,
      speechSeconds: round2(speechSeconds),
      duration: durationOut,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000; }

function normalizeWhisperResult(parsed, langHint, taskHint = 'transcribe') {
  const resolvedTask = resolveTask(taskHint || (parsed && parsed.task));
  const rawWords = Array.isArray(parsed.words) ? parsed.words : [];
  const words = resolvedTask === 'translate'
    ? rawWords.filter(w => !isForeignScriptFallback(w && w.word))
    : rawWords;
  const cues = [];
  let cur = null;
  const flush = () => { if (cur && cur.text.trim()) cues.push(cur); cur = null; };
  for (const w of words) {
    const token = String(w && w.word != null ? w.word : '').trim();
    if (!token) continue;
    const start = Math.max(0, Number(w.start) || 0);
    const end = Math.max(start + 0.05, Number(w.end) || (start + 0.4));
    if (!cur) cur = { start, end, text: token };
    else { cur.text += (cur.text ? ' ' : '') + token; cur.end = end; }
    const dur = cur.end - cur.start;
    const punct = /[.!?…]$/.test(token);
    if (dur >= 5 || (punct && dur >= 1.2) || cur.text.length >= 90) flush();
  }
  flush();
  const vttText = vtt.formatCuesToVtt(cues);
  const parsedCues = vtt.parseVtt(vttText);
  const fullText = vtt.buildTranscriptText(parsedCues, 4);
  const sourceLang = normalizeLang(parsed.source_language || parsed.language) || normalizeLang(langHint) || 'und';
  return {
    lang: resolvedTask === 'translate' ? 'en' : sourceLang,
    sourceLang,
    task: resolvedTask,
    vtt: vttText,
    text: fullText,
    wordCount: words.length,
    speechSeconds: round2(parsed.speech_seconds),
    duration: round2(parsed.duration),
  };
}

function makeWavHeader(dataBytes, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20);  // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function formatWhisperOutput(parsed) {
  const norm = normalizeWhisperResult(parsed, parsed && parsed.language, parsed && parsed.task ? parsed.task : 'transcribe');
  const isNoSpeech = !norm.wordCount || (Number(parsed && parsed.speech_seconds) <= 0.2 && norm.wordCount === 0);
  return {
    status: isNoSpeech ? 'no_speech' : 'ready',
    lang: norm.lang,
    source_lang: norm.sourceLang,
    vtt_content: norm.vtt,
    transcript_text: norm.text,
    word_count: Math.round(Number(norm.wordCount) || 0),
    duration_s: Math.round(Number(norm.duration) || 0),
    speech_seconds: norm.speechSeconds,
  };
}

module.exports = {
  hasFasterWhisper,
  hasFfmpeg,
  transcribeWithWhisper,
  probeDurationSeconds,
  makeWavHeader,
  formatWhisperOutput,
  isForeignScriptFallback,
  resolveTask,
  _internals: { computePerChunkTimeoutMs, computeChunkSeconds, ensureDiskSpace, classifyError },
};
