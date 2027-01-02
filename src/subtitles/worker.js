'use strict';

const db = require('../dbAdapter');
const store = require('../subtitleStore');
const { extractEmbeddedTextTracks, normalizeLang, langToCountry } = require('./embedded');
const { hasTinyAsr, transcribeWithTinyAsr, isJunkCaptionText } = require('./tinyasr');
const { hasFasterWhisper, transcribeWithWhisper } = require('./whisper');
const { parseVtt } = require('./vtt');

let _asrProbe = null; // { whisper, tinyasr, checkedAt }

async function hasAsrEngine() {
  // Fast path: when a model is explicitly configured we trust it without
  // shelling out to a Python probe on every server tick.
  if (process.env.WHISPER_MODEL || process.env.WHISPER_BIN) return true;
  if (process.env.TINYASR_MODEL_DIR || process.env.TINYASR_BIN) return true;
  const now = Date.now();
  if (_asrProbe && (now - _asrProbe.checkedAt) < 5 * 60 * 1000) {
    return Boolean(_asrProbe.whisper || _asrProbe.tinyasr);
  }
  const [whisper, tinyasr] = await Promise.all([hasFasterWhisper(), hasTinyAsr()]);
  _asrProbe = { whisper: Boolean(whisper), tinyasr: Boolean(tinyasr), checkedAt: now };
  return Boolean(whisper || tinyasr);
}

async function preferredEngine() {
  if (process.env.WHISPER_MODEL || process.env.WHISPER_BIN) return 'whisper';
  if (process.env.TINYASR_MODEL_DIR || process.env.TINYASR_BIN) return 'tinyasr';
  const now = Date.now();
  if (!_asrProbe || (now - _asrProbe.checkedAt) >= 5 * 60 * 1000) {
    const [whisper, tinyasr] = await Promise.all([hasFasterWhisper(), hasTinyAsr()]);
    _asrProbe = { whisper: Boolean(whisper), tinyasr: Boolean(tinyasr), checkedAt: now };
  }
  if (_asrProbe.whisper) return 'whisper';
  if (_asrProbe.tinyasr) return 'tinyasr';
  return null;
}

function computeTimeoutMs(durationSec) {
  const factor = Number(process.env.WHISPER_TIMEOUT_FACTOR_MS_PER_SEC || 12000); // 12s budget per 1s media
  const minMs = 5 * 60 * 1000;
  const maxMs = Number(process.env.WHISPER_MAX_TIMEOUT_MS || 2 * 60 * 60 * 1000); // cap 2h
  const est = durationSec && Number.isFinite(durationSec) && durationSec > 0
    ? Math.round(durationSec * factor)
    : 20 * 60 * 1000;
  return Math.max(minMs, Math.min(maxMs, est));
}

async function renewLeaseLoop(jobId, workerId, stopRef) {
  const intervalMs = Number(process.env.SUBTITLE_LEASE_HEARTBEAT_MS || 2 * 60 * 1000);
  while (!stopRef.stop) {
    await new Promise((r) => setTimeout(r, intervalMs));
    if (stopRef.stop) break;
    try { await store.renewSubtitleLease(jobId, workerId); } catch { /* best effort */ }
  }
}

async function transcribeBestEngine(inputPath, { lang = 'auto', inputHeaders = null, durationSec = null, heartbeat = null } = {}) {
  const engine = await preferredEngine();
  if (engine === 'whisper') {
    const timeoutMs = computeTimeoutMs(durationSec);
    return { engine: 'whisper', result: await transcribeWithWhisper(inputPath, { lang, inputHeaders, timeoutMs, heartbeat }) };
  }
  if (engine === 'tinyasr') {
    return { engine: 'tinyasr', result: await transcribeWithTinyAsr(inputPath, { lang, inputHeaders }) };
  }
  const err = new Error('no ASR engine available');
  err.code = 'asr_unavailable';
  throw err;
}

async function processLocalVideo(fileName, inputPath, opts = {}) {
  const allowAsr = opts.allowAsr !== false;
  const defaultLang = normalizeLang(opts.defaultLang) || 'auto';
  let embedded = [];
  try {
    embedded = await extractEmbeddedTextTracks(inputPath);
  } catch (err) {
    console.warn(`[subtitles] ffprobe extract failed for ${fileName}: ${err.message}`);
  }
  for (const track of embedded) {
    const cues = parseVtt(track.vtt);
    const text = cues.map((c) => c.text).join(' ').trim();
    await store.saveSubtitle({
      file_name: fileName,
      lang: track.lang,
      label: track.label,
      source: 'embedded',
      status: 'ready',
      vtt_content: track.vtt,
      transcript_text: text,
      speech_ratio: null,
      word_count: text ? text.split(/\s+/).length : 0,
      duration_s: null,
      engine_version: 'ffmpeg-subtitles',
      attempts: 0,
      last_error: null,
    });
  }
  if (embedded.length > 0) {
    console.log(`[subtitles] ${fileName}: saved ${embedded.length} embedded track(s)`);
    return { embedded: embedded.length, asr: false };
  }

  if (!allowAsr) return { embedded: 0, asr: false };
  if (!(await hasAsrEngine())) {
    console.log(`[subtitles] ${fileName}: no embedded subs and no ASR engine available`);
    return { embedded: 0, asr: false, reason: 'no_engine' };
  }

  try {
    const fileRow = await db.getFile(fileName);
    if (fileRow && (fileRow.media_kind || '').toLowerCase() !== 'video' && (fileRow.media_kind || '').toLowerCase() !== 'audio') {
      return { embedded: 0, asr: false, reason: 'not_media' };
    }
    const existing = await store.getSubtitleBySource(fileName, defaultLang, 'tinyasr');
    if (existing && existing.status === 'ready') return { embedded: 0, asr: false, reason: 'already_ready' };

    const pendingRow = await store.saveSubtitle({
      file_name: fileName,
      lang: defaultLang,
      label: langToCountry(defaultLang),
      source: 'tinyasr',
      status: 'running',
      vtt_content: null,
      transcript_text: null,
      speech_ratio: null,
      word_count: 0,
      duration_s: null,
      engine_version: 'faster-whisper',
      attempts: ((existing && existing.attempts) || 0) + 1,
      last_error: null,
    });

    const stopRef = { stop: false };
    // Heartbeat to keep lease fresh during long transcriptions
    const hb = renewLeaseLoop(pendingRow.id, 'inline', stopRef);
    let result;
    let usedEngine = 'whisper';
    try {
      let durationSec = null;
      try { const { probeDurationSeconds } = require('./whisper'); durationSec = await probeDurationSeconds(inputPath, {}); } catch {}
      const out = await transcribeBestEngine(inputPath, { lang: defaultLang, durationSec, heartbeat: () => store.renewSubtitleLease(pendingRow.id, 'inline').catch(() => {}) });
      result = out.result;
      usedEngine = out.engine || 'whisper';
    } finally {
      stopRef.stop = true;
      await hb.catch(() => {});
    }
    const isJunk = isJunkCaptionText(result.text);
    await store.saveSubtitle({
      file_name: fileName,
      lang: result.lang || defaultLang,
      label: langToCountry(result.lang || defaultLang),
      source: 'tinyasr',
      status: result.wordCount === 0 || isJunk ? 'no_speech' : 'ready',
      vtt_content: isJunk ? 'WEBVTT\n' : result.vtt,
      transcript_text: isJunk ? '' : result.text,
      speech_ratio: result.duration > 0 ? Math.min(1, result.speechSeconds / result.duration) : 0,
      word_count: isJunk ? 0 : result.wordCount,
      duration_s: result.duration || 0,
      engine_version: usedEngine === 'tinyasr' ? 'tinyasr-cli' : 'faster-whisper',
      attempts: ((existing && existing.attempts) || 0) + 1,
      last_error: null,
    });
    console.log(`[subtitles] ${fileName}: ASR ${result.wordCount === 0 ? 'no_speech' : 'ready'} (${result.wordCount} words, ${(result.speechSeconds || 0).toFixed(1)}s speech)`);
    return { embedded: 0, asr: true, wordCount: result.wordCount };
  } catch (err) {
    console.warn(`[subtitles] ${fileName}: ASR failed: ${err.message}`);
    try {
      const existing = await store.getSubtitleBySource(fileName, defaultLang, 'tinyasr');
      await store.saveSubtitle({
        file_name: fileName,
        lang: defaultLang,
        label: langToCountry(defaultLang),
        source: 'tinyasr',
        status: 'failed',
        vtt_content: existing && existing.vtt_content || null,
        transcript_text: existing && existing.transcript_text || null,
        speech_ratio: existing && existing.speech_ratio || null,
        word_count: existing && existing.word_count || 0,
        duration_s: existing && existing.duration_s || null,
        engine_version: 'faster-whisper',
        attempts: ((existing && existing.attempts) || 0) + 1,
        last_error: err.message,
      });
    } catch { /* best effort */ }
    return { embedded: 0, asr: false, reason: 'asr_error', error: err.message };
  }
}

/**
 * Claims one pending subtitle job from the shared DB queue and executes it
 * when a media source resolver is supplied.
 */
async function runNextQueuedJob({ workerId, resolveInputPath, releaseInputPath = null } = {}) {
  if (!workerId || typeof resolveInputPath !== 'function') return null;
  if (!(await hasAsrEngine())) return null;
  const job = await store.claimNextSubtitleJob(workerId);
  if (!job) return null;
  let localPath = null;
  const stopRef = { stop: false };
  const hb = renewLeaseLoop(job.id, workerId, stopRef);
  try {
    const resolved = await resolveInputPath(job.file_name, job);
    const inputUrl = typeof resolved === 'string' ? resolved : (resolved && resolved.url ? String(resolved.url) : null);
    const inputHeaders = (resolved && typeof resolved === 'object' && resolved.headers) ? resolved.headers : null;
    const inputSize = (resolved && typeof resolved === 'object' && resolved.size) ? Number(resolved.size) : null;
    localPath = inputUrl;
    if (!inputUrl) {
      await store.updateSubtitle(job.id, { status: 'failed', last_error: 'Source media unavailable', locked_by: null, locked_at: null });
      return { jobId: job.id, status: 'failed' };
    }
    // Guardrail: very large files on small runners can be skipped via env
    const maxBytes = Number(process.env.WHISPER_MAX_BYTES || 0);
    if (maxBytes > 0 && inputSize && inputSize > maxBytes) {
      await store.updateSubtitle(job.id, { status: 'failed', last_error: `media too large for automatic subtitles (${Math.round(inputSize/1024/1024)}MB > ${Math.round(maxBytes/1024/1024)}MB limit)`, locked_by: null, locked_at: null });
      return { jobId: job.id, status: 'failed', error: 'too_large' };
    }
    // probe duration for dynamic timeout; best-effort
    let durationSec = null;
    try {
      const { probeDurationSeconds } = require('./whisper');
      durationSec = await probeDurationSeconds(inputUrl, { inputHeaders });
    } catch { /* ignore */ }

    const { engine, result } = await transcribeBestEngine(inputUrl, { lang: job.lang || 'auto', inputHeaders, durationSec, heartbeat: () => store.renewSubtitleLease(job.id, workerId).catch(() => {}) });
    await store.saveSubtitle({
      file_name: job.file_name,
      lang: result.lang || job.lang || 'und',
      label: langToCountry(result.lang || job.lang || 'und'),
      source: job.source || 'tinyasr',
      status: result.wordCount === 0 ? 'no_speech' : 'ready',
      vtt_content: result.vtt,
      transcript_text: result.text,
      speech_ratio: result.duration > 0 ? Math.min(1, result.speechSeconds / result.duration) : 0,
      word_count: result.wordCount,
      duration_s: result.duration || 0,
      engine_version: 'faster-whisper',
      attempts: job.attempts || 1,
      last_error: null,
      locked_by: null,
      locked_at: null,
    });
    return { jobId: job.id, status: result.wordCount === 0 ? 'no_speech' : 'ready' };
  } catch (err) {
    console.warn(`[subtitles] queued job ${job.file_name} failed: ${err.message}`);
    const errMsg = err && err.message ? String(err.message) : 'transcription failed';
    // Mark too_long/insufficient_disk as failed but keep message clear; attempts already incremented by claim
    await store.updateSubtitle(job.id, { status: 'failed', last_error: errMsg.slice(0, 500), locked_by: null, locked_at: null });
    return { jobId: job.id, status: 'failed', error: errMsg };
  } finally {
    stopRef.stop = true;
    await hb.catch(() => {});
    if (localPath && typeof releaseInputPath === 'function') {
      await releaseInputPath(localPath, job).catch(() => {});
    }
  }
}

module.exports = {
  processLocalVideo,
  runNextQueuedJob,
  hasTinyAsr,
  hasFasterWhisper,
  hasAsrEngine,
};
