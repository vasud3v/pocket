'use strict';

// Discord-backed HLS multi-quality streaming module.
//
// Workflow:
//   1. Hugging Face holds the uploaded video temporarily while a spoke encodes
//      the quality ladder (1080p, 720p, 480p, 360p) into ~10s MPEG-TS segments.
//   2. Segments are uploaded across healthy Discord bots/channels with resume
//      support (skipping any (quality, seg_index) already recorded).
//   3. verifySegmentsReady() proves every segment is present, contiguous, and
//      reachable before any temporary Hugging Face object is deleted.
//   4. Playback serves dynamic .m3u8 playlists pointing at /api/hls/:name/discord/...
//      and caches refreshed Discord CDN URLs for 18h (safely under ~24h expiry).

const MAX_SEGMENT_BYTES = 8 * 1024 * 1024; // 8 MiB safe ceiling under Discord's 10 MiB bot cap
const URL_CACHE_TTL_MS = 18 * 60 * 60 * 1000; // 18 hours

const localUrlCache = new Map();
const MAX_LOCAL_CACHE = 4000;

function cacheSet(key, url, expiresAt) {
  if (localUrlCache.size >= MAX_LOCAL_CACHE) {
    const oldest = localUrlCache.keys().next().value;
    if (oldest !== undefined) localUrlCache.delete(oldest);
  }
  localUrlCache.set(key, { url, expiresAt });
}

function cacheGet(key, now = Date.now()) {
  const hit = localUrlCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    localUrlCache.delete(key);
    return null;
  }
  return hit.url;
}

/**
 * Parses an ffmpeg-generated VOD .m3u8 playlist into ordered segment entries.
 */
function parseMediaPlaylist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let pendingDuration = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const num = parseFloat(line.slice(8).split(',')[0]);
      pendingDuration = Number.isFinite(num) && num > 0 ? num : null;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDuration !== null) {
      segments.push({
        index: segments.length,
        filename: line,
        durationSec: pendingDuration,
      });
      pendingDuration = null;
    }
  }
  return segments;
}

/**
 * Generates an HLS master playlist referencing each available quality variant.
 */
function buildMasterPlaylist(variants, fileName = null) {
  const sorted = [...(variants || [])]
    .filter(v => v && Number(v.quality || v.height) > 0)
    .sort((a, b) => Number(b.quality || b.height) - Number(a.quality || a.height));
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  for (const v of sorted) {
    const q = Number(v.quality || v.height);
    const bw = Math.round(Number(v.bandwidth) || q * 1500);
    const attrs = [`BANDWIDTH=${bw}`];
    if (v.width && q) attrs.push(`RESOLUTION=${Number(v.width)}x${q}`);
    if (v.codecs) attrs.push(`CODECS="${v.codecs}"`);
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`);
    lines.push(fileName
      ? `/api/hls/${encodeURIComponent(fileName)}/discord/${q}.m3u8`
      : `${q}.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Generates an HLS VOD media playlist for a single quality backed by Discord segments.
 */
function buildMediaPlaylist(fileName, quality, segments) {
  const sorted = [...(segments || [])].sort((a, b) => Number(a.seg_index) - Number(b.seg_index));
  if (!sorted.length) throw new Error('Cannot build HLS playlist with zero segments.');
  const maxDur = Math.max(1, Math.ceil(sorted.reduce((m, s) => Math.max(m, Number(s.duration_sec) || 0), 0)));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${maxDur}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  for (const seg of sorted) {
    const dur = (Number(seg.duration_sec) || 0).toFixed(3);
    lines.push(`#EXTINF:${dur},`);
    lines.push(`/api/hls/${encodeURIComponent(fileName)}/discord/${Number(quality)}/${Number(seg.seg_index)}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Discord HLS upload aborted.'));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (t.unref) t.unref();
  });
}

/**
 * Generates a unique, Discord-safe idempotency nonce (<= 25 alphanumeric chars).
 * Uses a deterministic SHA-1 prefix when the full filename + quality + index
 * would exceed 25 chars so long filenames never collide after truncation.
 */
function makeSafeNonce(fileName, quality, segIndex) {
  const clean = String(fileName || '').replace(/[^a-zA-Z0-9]/g, '');
  const suffix = `${Number(quality) || 0}p${Number(segIndex) || 0}`;
  const full = `${clean}${suffix}`;
  if (full.length <= 25) return full;
  const crypto = require('crypto');
  const hash8 = crypto.createHash('sha1').update(`${fileName}|${quality}|${segIndex}`).digest('hex').slice(0, 8);
  return `${hash8}${suffix}`.slice(0, 25);
}

/**
 * Uploads all MPEG-TS segments for one rendition to Discord with:
 * - Pre-flight size check (fails fast before spawning concurrent uploads)
 * - Bounded AIMD worker pool (auto-throttles on 429/burst errors, recovers +1 after 10 clean uploads)
 * - Per-segment retry with jittered exponential backoff
 * - Lazy per-worker buffer reads (flat RAM even on multi-hour 1080p videos)
 * - Optional onSegmentSaved(seg) callback for instant temp .ts cleanup
 * - Deterministic seg_index ASC sorting on return
 */
async function uploadRenditionSegments({
  fileName,
  quality,
  segments,
  readSegment,
  existingSegments = [],
  uploadAttachment,
  saveSegment,
  paceMs = 0,
  concurrency = 1,
  maxRetries = 3,
  maxSegmentBytes = MAX_SEGMENT_BYTES,
  signal = null,
  onProgress = null,
  onSegmentSaved = null,
  onStats = null,
}) {
  const existingSet = new Set();
  const saved = [];
  for (const ex of existingSegments || []) {
    if (ex && ex.message_id && Number(ex.quality) === Number(quality)) {
      existingSet.add(Number(ex.seg_index));
      saved.push(ex);
    }
  }

  // 1. Pre-flight size check on any segment with a known size.
  const pending = [];
  let skipped = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (existingSet.has(Number(seg.index))) {
      skipped += 1;
      continue;
    }
    const knownSize = Number(seg.size) || 0;
    if (knownSize > maxSegmentBytes) {
      const err = new Error(`Segment ${seg.index} (${knownSize} bytes) exceeds max Discord segment size (${maxSegmentBytes}).`);
      err.code = 'segment_too_large';
      throw err;
    }
    pending.push(seg);
  }

  if (!pending.length) {
    saved.sort((a, b) => Number(a.seg_index) - Number(b.seg_index));
    return { uploaded: 0, skipped, retries: 0, total: segments.length, segments: saved };
  }

  const maxWorkers = Math.max(1, Math.min(8, Math.floor(Number(concurrency) || 1)));
  let activeLimit = maxWorkers;
  let inFlight = 0;
  let goodStreak = 0;
  let uploaded = 0;
  let retries = 0;
  let totalBytes = 0;
  let nextIdx = 0;
  let fatalErr = null;
  const startedAt = Date.now();
  const waiters = [];

  function notifyWaiters() {
    while (waiters.length && inFlight < activeLimit) {
      const wake = waiters.shift();
      wake();
    }
  }

  async function acquireSlot() {
    while (inFlight >= activeLimit) {
      if (fatalErr) throw fatalErr;
      if (signal && signal.aborted) throw new Error('Discord HLS upload aborted.');
      await new Promise(resolve => waiters.push(resolve));
    }
    inFlight += 1;
  }

  function releaseSlot() {
    inFlight = Math.max(0, inFlight - 1);
    notifyWaiters();
  }

  async function uploadOneWithRetry(seg) {
    const buf = await readSegment(seg);
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new Error(`Segment ${seg.index} is empty.`);
    }
    if (buf.length > maxSegmentBytes) {
      const err = new Error(`Segment ${seg.index} (${buf.length} bytes) exceeds max Discord segment size (${maxSegmentBytes}).`);
      err.code = 'segment_too_large';
      throw err;
    }
    const attName = `${fileName}-${quality}p-${String(seg.index).padStart(5, '0')}.ts`;
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (fatalErr) throw fatalErr;
      if (signal && signal.aborted) throw new Error('Discord HLS upload aborted.');
      try {
        const stored = await uploadAttachment({
          fileName,
          quality,
          segIndex: seg.index,
          totalSegments: segments.length,
          attachmentName: attName,
          buffer: buf,
        });
        if (!stored || !stored.channelId || !stored.messageId) {
          throw new Error(`Upload for segment ${seg.index} did not return channelId/messageId.`);
        }
        const row = {
          file_name: fileName,
          quality: Number(quality),
          seg_index: Number(seg.index),
          duration_sec: Number(seg.durationSec) || 0,
          size_bytes: buf.length,
          bot_id: String(stored.botId || 'hub'),
          channel_id: String(stored.channelId),
          message_id: String(stored.messageId),
          attachment_id: stored.attachmentId ? String(stored.attachmentId) : null,
          cdn_url: stored.cdnUrl || null,
          cdn_expires_at: stored.cdnExpiresAt || null,
          created_at: Date.now(),
        };
        await saveSegment(row);
        saved.push(row);
        existingSet.add(Number(seg.index));
        uploaded += 1;
        totalBytes += buf.length;
        goodStreak += 1;
        if (goodStreak >= 10 && activeLimit < maxWorkers) {
          activeLimit += 1;
          goodStreak = 0;
          notifyWaiters();
        }
        if (onSegmentSaved) {
          try { await onSegmentSaved(seg, row); } catch { /* best effort cleanup */ }
        }
        if (onProgress) onProgress({ index: skipped + uploaded, total: segments.length, uploaded, skipped });
        return;
      } catch (err) {
        lastErr = err;
        if (err && err.code === 'segment_too_large') throw err;
        if (signal && signal.aborted) throw err;
        goodStreak = 0;
        const is429 = /429|rate limit/i.test(String(err && err.message || ''));
        if (is429 || activeLimit > 1) {
          activeLimit = Math.max(1, Math.floor(activeLimit / 2));
        }
        if (attempt < maxRetries) {
          retries += 1;
          const base = 1000 * (2 ** attempt);
          const jitter = Math.floor(Math.random() * 400);
          await sleep(Math.min(15_000, base + jitter), signal);
        }
      }
    }
    throw lastErr || new Error(`Segment ${seg.index} failed after ${maxRetries + 1} attempts.`);
  }

  async function worker() {
    while (!fatalErr) {
      if (signal && signal.aborted) {
        fatalErr = new Error('Discord HLS upload aborted.');
        notifyWaiters();
        return;
      }
      const idx = nextIdx;
      if (idx >= pending.length) return;
      nextIdx += 1;
      const seg = pending[idx];
      try {
        await acquireSlot();
        await uploadOneWithRetry(seg);
        if (paceMs > 0 && nextIdx < pending.length) await sleep(paceMs, signal);
      } catch (err) {
        if (!fatalErr) fatalErr = err;
        notifyWaiters();
        return;
      } finally {
        releaseSlot();
      }
    }
  }

  const workers = Array.from({ length: Math.min(maxWorkers, pending.length) }, () => worker());
  await Promise.all(workers);
  if (fatalErr) throw fatalErr;

  saved.sort((a, b) => Number(a.seg_index) - Number(b.seg_index));
  const elapsedSec = Math.max(0.01, (Date.now() - startedAt) / 1000);
  const stats = {
    uploaded,
    skipped,
    retries,
    total: segments.length,
    concurrency: maxWorkers,
    bytes: totalBytes,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    mbPerSec: Number(((totalBytes / (1024 * 1024)) / elapsedSec).toFixed(2)),
  };
  if (typeof onStats === 'function') onStats(stats);
  return { ...stats, segments: saved };
}

/**
 * Verify-before-delete guard: returns { ok: true } ONLY when every expected
 * segment index 0..expectedCount-1 exists with a valid message_id and
 * optional HEAD spot-check succeeds on the first and last segment.
 */
async function verifySegmentsReady({ expectedCount, uploadedSegments, spotCheck = null }) {
  const count = Number(expectedCount) || 0;
  if (count <= 0) return { ok: false, reason: 'no_segments' };
  const byIdx = new Map();
  for (const s of uploadedSegments || []) {
    if (!s || !s.message_id || !s.channel_id) continue;
    byIdx.set(Number(s.seg_index), s);
  }
  const missing = [];
  for (let i = 0; i < count; i++) {
    if (!byIdx.has(i)) missing.push(i);
  }
  if (missing.length) {
    return { ok: false, reason: 'missing_segments', missing };
  }
  if (typeof spotCheck === 'function') {
    const first = byIdx.get(0);
    const last = byIdx.get(count - 1);
    const checks = first === last ? [first] : [first, last];
    for (const seg of checks) {
      const reachable = await spotCheck(seg);
      if (!reachable) return { ok: false, reason: 'spot_check_failed', segIndex: seg.seg_index };
    }
  }
  return { ok: true, count };
}

/**
 * Resolves a playable Discord CDN URL for a segment, caching refreshed URLs
 * in memory (and optionally Redis) for 18h (under Discord's ~24h expiry).
 */
async function resolveSegmentUrl(segment, {
  now = Date.now(),
  ttlMs = URL_CACHE_TTL_MS,
  forceRefresh = false,
  fetchMessageUrl = null,
  externalCache = null,
  persistUrl = null,
} = {}) {
  if (!segment || !segment.channel_id || !segment.message_id) return null;
  const cacheKey = `dhs:url:${segment.channel_id}:${segment.message_id}:${segment.attachment_id || 0}`;

  if (forceRefresh) {
    localUrlCache.delete(cacheKey);
  } else {
    const memHit = cacheGet(cacheKey, now);
    if (memHit) return memHit;

    if (externalCache && typeof externalCache.get === 'function') {
      try {
        const extHit = await externalCache.get(cacheKey);
        if (extHit) {
          cacheSet(cacheKey, extHit, now + Math.min(ttlMs, 60 * 60 * 1000));
          return extHit;
        }
      } catch { /* ignore cache miss */ }
    }

    // Use stored URL if still comfortably fresh (> 1h remaining).
    const storedExp = Number(segment.cdn_expires_at) || 0;
    if (segment.cdn_url && storedExp > now + 60 * 60 * 1000) {
      cacheSet(cacheKey, segment.cdn_url, Math.min(storedExp - 60000, now + ttlMs));
      return segment.cdn_url;
    }
  }

  if (typeof fetchMessageUrl !== 'function') {
    return segment.cdn_url || null;
  }

  const fresh = await fetchMessageUrl(segment);
  if (!fresh || !fresh.url) return null;
  const exp = Number(fresh.expiresAt) || (now + ttlMs);
  cacheSet(cacheKey, fresh.url, Math.min(exp, now + ttlMs));
  if (externalCache && typeof externalCache.set === 'function') {
    try { await externalCache.set(cacheKey, fresh.url, Math.floor(Math.min(exp - now, ttlMs) / 1000)); } catch { /* ignore */ }
  }
  if (typeof persistUrl === 'function') {
    try { await persistUrl(segment, fresh.url, exp); } catch { /* best effort */ }
  }
  return fresh.url;
}

/**
 * Deletes every unique Discord attachment message referenced by a file's HLS
 * segments so removing a file never orphans Discord messages.
 */
async function deleteDiscordHlsMessages(segments, { removeMessage, paceMs = 150, signal = null } = {}) {
  if (typeof removeMessage !== 'function') return { deleted: 0, failed: 0 };
  const seen = new Set();
  const targets = [];
  for (const s of segments || []) {
    if (!s || !s.channel_id || !s.message_id) continue;
    const key = `${s.channel_id}:${s.message_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(s);
  }
  let deleted = 0;
  let failed = 0;
  for (let i = 0; i < targets.length; i++) {
    if (signal && signal.aborted) break;
    try {
      await removeMessage(targets[i]);
      deleted += 1;
    } catch {
      failed += 1;
    }
    if (paceMs > 0 && i < targets.length - 1) await sleep(paceMs, signal);
  }
  return { deleted, failed, total: targets.length };
}

const WEB_VIDEO_CODECS = new Set(['h264', 'avc1']);
const WEB_AUDIO_CODECS = new Set(['aac', 'mp3']);

/**
 * Decides whether a probed video needs full repair/transcoding to play
 * reliably across all browsers in MewPocket's HLS player.
 */
function needsVideoRepair(probe = {}) {
  const vCodec = String(probe.videoCodec || probe.codec || '').toLowerCase();
  const aCodec = String(probe.audioCodec || '').toLowerCase();
  const pixFmt = String(probe.pixFmt || '').toLowerCase();
  const reasons = [];
  if (!vCodec || !WEB_VIDEO_CODECS.has(vCodec)) reasons.push(`video_codec:${vCodec || 'unknown'}`);
  if (aCodec && !WEB_AUDIO_CODECS.has(aCodec)) reasons.push(`audio_codec:${aCodec}`);
  if (pixFmt && pixFmt !== 'yuv420p' && pixFmt !== 'yuvj420p') reasons.push(`pix_fmt:${pixFmt}`);
  if (probe.corrupt || probe.badTimestamps) reasons.push('corrupt_or_bad_pts');
  return { repair: reasons.length > 0, reasons };
}

/**
 * Builds ffmpeg arguments that tolerate corrupted packets / broken timestamps
 * and output web-universal H.264 (yuv420p) + stereo AAC HLS MPEG-TS segments.
 */
function buildRepairHlsArgs({
  inputPath,
  playlistPath,
  segmentPattern,
  segmentSeconds = 10,
  height = null,
  copyVideo = false,
  copyAudio = false,
}) {
  const segDur = Math.max(2, Math.min(15, Number(segmentSeconds) || 10));
  const args = [
    '-hide_banner',
    '-y',
    '-fflags', '+genpts+discardcorrupt',
    '-err_detect', 'ignore_err',
    '-i', String(inputPath),
    '-map', '0:v:0',
    '-map', '0:a:0?',
  ];
  if (copyVideo && !height) {
    args.push('-c:v', 'copy');
  } else {
    if (height && Number(height) > 0) {
      args.push('-vf', `scale=-2:${Number(height)}:force_original_aspect_ratio=decrease,format=yuv420p`);
    } else {
      args.push('-pix_fmt', 'yuv420p');
    }
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '22',
      '-profile:v', 'high',
      '-level', '4.1',
      '-sc_threshold', '0',
      '-force_key_frames', `expr:gte(t,n_forced*${segDur})`,
    );
  }
  if (copyAudio) {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000');
  }
  args.push(
    '-max_muxing_queue_size', '1024',
    '-f', 'hls',
    '-hls_time', String(segDur),
    '-hls_list_size', '0',
    '-hls_segment_type', 'mpegts',
    '-hls_flags', 'independent_segments',
    '-hls_segment_filename', String(segmentPattern),
    String(playlistPath),
  );
  return args;
}

module.exports = {
  MAX_SEGMENT_BYTES,
  URL_CACHE_TTL_MS,
  makeSafeNonce,
  parseMediaPlaylist,
  buildMasterPlaylist,
  buildMediaPlaylist,
  uploadRenditionSegments,
  verifySegmentsReady,
  resolveSegmentUrl,
  deleteDiscordHlsMessages,
  needsVideoRepair,
  buildRepairHlsArgs,
};
