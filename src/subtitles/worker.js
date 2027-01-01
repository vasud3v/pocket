'use strict';

// Fleet-safe subtitle worker for MewPocket.
// - Primary path: sidecar hook called right after deriveOnce while the local
//   video file is already on disk (zero extra download!).
// - Always runs the instant embedded-subtitle extractor first (0 ASR CPU).
// - Falls back to TinyASR when installed and enabled.
// - Yields gracefully when disabled or when TinyASR binary is not present.

const store = require('../subtitleStore');
const { extractEmbeddedSubtitles } = require('./embedded');
const tinyasr = require('./tinyasr');
const whisper = require('./whisper');

function hasAsrEngine() {
  return whisper.isAvailable() || tinyasr.isAvailable();
}

async function transcribeBestEngine(inputPath, opts = {}) {
  if (whisper.isAvailable()) {
    return whisper.transcribeWithWhisper(inputPath, opts);
  }
  return tinyasr.transcribeWithTinyAsr(inputPath, opts);
}

let activeCount = 0;

function isBusy() {
  return activeCount > 0;
}

/**
 * Extracts subtitles for a local file already on disk.
 * Never throws in best-effort sidecar mode so video encoding never fails
 * because of subtitles.
 */
async function processLocalVideo(fileName, inputPath, opts = {}) {
  if (!fileName || !inputPath) return { ok: false, reason: 'missing_args' };
  activeCount += 1;
  try {
    const saved = [];
    // 1. Embedded subtitle fast-path (zero ASR CPU)
    if (opts.skipEmbedded !== true) {
      const embedded = await extractEmbeddedSubtitles(inputPath).catch(() => []);
      for (const track of embedded) {
        await store.saveSubtitle({ file_name: fileName, ...track });
        saved.push({ lang: track.lang, source: 'embedded', word_count: track.word_count });
      }
      if (saved.length && opts.forceAsr !== true) {
        return { ok: true, mode: 'embedded', tracks: saved };
      }
    }

    // 2. Automatic speech-to-text (faster-whisper preferred, TinyASR fallback)
    if (opts.allowAsr !== false && hasAsrEngine()) {
      const res = await transcribeBestEngine(inputPath, {
        lang: opts.lang || 'auto',
        karaoke: opts.karaoke === true,
      });
      await store.saveSubtitle({ file_name: fileName, ...res });
      saved.push({ lang: res.lang, source: 'tinyasr', status: res.status, word_count: res.word_count || 0 });
      return { ok: true, mode: whisper.isAvailable() ? 'faster-whisper' : 'tinyasr', status: res.status, tracks: saved };
    }

    if (opts.queueIfUnavailable && opts.allowAsr !== false) {
      await store.saveSubtitle({
        file_name: fileName,
        lang: opts.lang && opts.lang !== 'auto' ? opts.lang : 'und',
        label: 'Auto (Queued)',
        source: 'tinyasr',
        status: 'pending',
      });
      return { ok: true, mode: 'queued', tracks: saved };
    }

    return { ok: true, mode: saved.length ? 'embedded' : 'skipped', tracks: saved };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    activeCount = Math.max(0, activeCount - 1);
  }
}

/**
 * Claims one pending subtitle job from the shared DB queue and executes it
 * when a media source resolver is supplied.
 */
async function runNextQueuedJob({ workerId, resolveInputPath, releaseInputPath = null } = {}) {
  if (!workerId || typeof resolveInputPath !== 'function') return null;
  if (!hasAsrEngine()) return null;
  const job = await store.claimNextSubtitleJob(workerId);
  if (!job) return null;
  let localPath = null;
  try {
    const resolved = await resolveInputPath(job.file_name, job);
    const inputUrl = typeof resolved === 'string' ? resolved : (resolved && resolved.url ? String(resolved.url) : null);
    const inputHeaders = (resolved && typeof resolved === 'object' && resolved.headers) ? resolved.headers : null;
    localPath = inputUrl;
    if (!inputUrl) {
      await store.updateSubtitle(job.id, { status: 'failed', last_error: 'Source media unavailable', locked_by: null, locked_at: null });
      return { jobId: job.id, status: 'failed' };
    }
    const res = await transcribeBestEngine(inputUrl, { lang: job.lang || 'auto', inputHeaders });
    await store.saveSubtitle({
      file_name: job.file_name,
      lang: res.lang,
      label: res.label,
      source: 'tinyasr',
      status: res.status,
      vtt_content: res.vtt_content || null,
      transcript_text: res.transcript_text || null,
      speech_ratio: res.speech_ratio,
      word_count: res.word_count || 0,
      duration_s: res.duration_s || 0,
      engine_version: res.engine_version || 'tinyasr',
      locked_by: null,
      locked_at: null,
      last_error: null,
    });
    if (res.lang !== job.lang) {
      await store.deleteSubtitle(job.file_name, job.lang, 'tinyasr').catch(() => {});
    }
    return { jobId: job.id, fileName: job.file_name, lang: res.lang, status: res.status };
  } catch (err) {
    const failed = (Number(job.attempts) || 1) >= 3;
    await store.updateSubtitle(job.id, {
      status: failed ? 'failed' : 'pending',
      last_error: String(err && err.message ? err.message : err).slice(0, 400),
      locked_by: null,
      locked_at: null,
    });
    return { jobId: job.id, status: failed ? 'failed' : 'retrying', error: err.message };
  } finally {
    if (localPath && typeof releaseInputPath === 'function') {
      await Promise.resolve(releaseInputPath(localPath)).catch(() => {});
    }
  }
}

module.exports = {
  isBusy,
  hasAsrEngine,
  processLocalVideo,
  runNextQueuedJob,
};
