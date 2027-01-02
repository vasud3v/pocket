'use strict';

// End-to-end Discord HLS packager:
//   1. Remuxes each already-encoded local H.264 MP4 rung into MPEG-TS HLS
//      segments (stream copy — seconds, zero re-encoding).
//   2. Automatically shrinks segment duration (10s -> 5s -> 3s) if any single
//      chunk exceeds MAX_SEGMENT_BYTES (safe under Discord's 20 MiB cap).
//   3. Uploads every chunk via the existing DiscordStorage (multi-bot rotation,
//      adaptive rate-limit bucket, enforce_nonce idempotency).
//   4. Persists segment rows into Supabase `public.discord_hls_segments`.
//   5. Verifies every segment across every rendition is stored with message_id
//      BEFORE returning verified: true (caller must never delete HF otherwise).

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { mkdtemp } = require('./tmp');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');
const hlsDiscord = require('./hlsDiscord');
const store = require('./discordHlsStore');

const SEGMENT_DURATIONS = [10, 5, 3];
const MAX_SEGMENT_BYTES = 18 * 1024 * 1024; // safe margin below Discord 20 MiB cap

function runFfmpegSegment(inputPath, outDir, segSeconds, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const playlist = path.join(outDir, 'index.m3u8');
    const pattern = path.join(outDir, 'seg_%05d.ts');
    const args = [
      '-hide_banner', '-y',
      '-i', inputPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c', 'copy',
      '-f', 'hls',
      '-hls_time', String(segSeconds),
      '-hls_playlist_type', 'vod',
      '-hls_flags', 'independent_segments',
      '-hls_segment_filename', pattern,
      playlist,
    ];
    const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`ffmpeg HLS segmenting timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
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
      if (code === 0) resolve(playlist);
      else reject(new Error(`ffmpeg HLS segmenting exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

function getDiscordStorage() {
  try {
    const { DiscordStorage } = require('./storage/discord');
    const bots = (config.discord && Array.isArray(config.discord.bots)) ? config.discord.bots : [];
    if (!bots.length) return null;
    return new DiscordStorage(config);
  } catch {
    return null;
  }
}

async function segmentUnderLimit(inputPath, baseDir, quality) {
  for (const segSec of SEGMENT_DURATIONS) {
    const outDir = path.join(baseDir, `dhs-${quality}-${segSec}s`);
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(outDir, { recursive: true });
    const playlistPath = await runFfmpegSegment(inputPath, outDir, segSec);
    const text = await fsp.readFile(playlistPath, 'utf8');
    const segments = hlsDiscord.parseMediaPlaylist(text);
    if (!segments.length) throw new Error(`No HLS segments produced for ${quality}p`);
    let tooLarge = false;
    for (const seg of segments) {
      const segPath = path.join(outDir, seg.filename);
      const stat = await fsp.stat(segPath);
      seg.filePath = segPath;
      seg.size = stat.size;
      if (stat.size > MAX_SEGMENT_BYTES) {
        tooLarge = true;
        break;
      }
    }
    if (!tooLarge) return { outDir, segments, segSec };
  }
  throw new Error(`Could not segment ${quality}p below ${MAX_SEGMENT_BYTES} bytes per chunk`);
}

/**
 * Segments and uploads all encoded H.264 renditions to Discord.
 * Never throws away Hugging Face objects — returns { verified: true, ... }
 * only after EVERY segment of EVERY rendition is saved in Supabase with a
 * Discord message_id.
 */
async function packageAndUploadToDiscord({
  fileName,
  renditions,
  locals = null,
  localFor = null,
  releaseLocal = null,
  dir,
  probe = null,
  discordStorage = null,
  saveSegment = null,
  loadExisting = null,
  paceMs = 120,
}) {
  const candidates = (renditions || []).filter(r => r && !r.codec && (localFor || (locals && locals.has(r.key))));
  for (const r of candidates) {
    if (!(Number(r.height) > 0)) {
      r.height = (probe && Number(probe.height) > 0) ? Math.round(Number(probe.height)) : 720;
    }
  }
  if (!fileName || !candidates.length) return { ok: false, verified: false, reason: 'no-renditions' };

  const discord = discordStorage || getDiscordStorage();
  if (!discord) return { ok: false, verified: false, reason: 'no-discord' };

  const saveFn = saveSegment || (row => store.saveDiscordHlsSegment(row));
  const loadFn = loadExisting || (name => store.listDiscordHlsSegments(name));
  const existing = await loadFn(fileName);

  const expected = [];
  const uploadedByQuality = [];

  for (const r of candidates) {
    const quality = Number(r.height);
    let localPath = null;
    try {
      localPath = localFor ? await localFor(r) : locals.get(r.key);
      if (!localPath || !fs.existsSync(localPath)) continue;
      const { segments } = await segmentUnderLimit(localPath, dir, quality);
    expected.push({ quality, count: segments.length });

    const botCount = (config.discord && Array.isArray(config.discord.bots)) ? config.discord.bots.length : 0;
    const uploadConcurrency = Number(process.env.DISCORD_HLS_CONCURRENCY)
      || Math.min(6, Math.max(2, botCount || 3));

    const saved = await hlsDiscord.uploadRenditionSegments({
      fileName,
      quality,
      segments,
      maxSegmentBytes: MAX_SEGMENT_BYTES,
      paceMs,
      concurrency: uploadConcurrency,
      existingSegments: existing,
      readSegment: seg => fsp.readFile(seg.filePath),
      uploadAttachment: async ({ attachmentName, segIndex, buffer }) => {
        const tmpPath = path.join(dir, attachmentName);
        if (!fs.existsSync(tmpPath)) await fsp.writeFile(tmpPath, buffer);
        const nonce = hlsDiscord.makeSafeNonce(fileName, quality, segIndex);
        try {
          const uploaded = await discord.upload({
            filePath: tmpPath,
            originalName: attachmentName,
            mime: 'video/mp2t',
            idempotencyKey: nonce,
          });
          return {
            botId: uploaded.botId,
            channelId: uploaded.channelId,
            messageId: uploaded.messageId,
            attachmentId: uploaded.attachmentId,
            cdnUrl: uploaded.cdnUrl,
            cdnExpiresAt: uploaded.cdnExpiresAt,
          };
        } finally {
          await fsp.rm(tmpPath, { force: true }).catch(() => {});
        }
      },
      saveSegment: saveFn,
      onSegmentSaved: async (seg) => {
        if (seg && seg.filePath) await fsp.rm(seg.filePath, { force: true }).catch(() => {});
      },
      onStats: (st) => {
        console.log(`[hls-upload] ${fileName} ${quality}p: ${st.uploaded} segs in ${st.elapsedSec}s (${st.mbPerSec} MiB/s, concurrency=${st.concurrency}, retries=${st.retries}, skipped=${st.skipped})`);
      },
    });
    const avgDuration = segments.reduce((sum, s) => sum + (Number(s.duration) || 0), 0);
    const totalBytes = segments.reduce((sum, s) => sum + (Number(s.size) || 0), 0);
    const bandwidth = avgDuration > 0 ? Math.round((totalBytes * 8) / avgDuration) : undefined;
    r.hls = {
      provider: 'discord',
      masterPath: `/api/hls/${encodeURIComponent(fileName)}/discord/master.m3u8`,
      height: quality,
      width: probe && probe.height ? Math.round((Number(probe.width) || quality) * (quality / Number(probe.height))) : undefined,
      bandwidth,
    };
    uploadedByQuality.push({ quality, count: saved.length });
    } finally {
      if (releaseLocal && localPath) {
        try { await releaseLocal(r, localPath); } catch { /* best effort */ }
      }
    }
  }

  const allRows = await loadFn(fileName);
  const checks = await Promise.all(expected.map(({ quality, count }) => (
    hlsDiscord.verifySegmentsReady({
      expectedCount: count,
      uploadedSegments: allRows.filter(row => Number(row.quality) === quality),
    })
  )));
  const verified = expected.length > 0 && checks.every(check => check && check.ok);

  return {
    ok: verified,
    verified,
    provider: 'discord',
    masterPath: `/api/hls/${encodeURIComponent(fileName)}/discord/master.m3u8`,
    qualities: uploadedByQuality,
  };
}

/* -------------------- lazy upgrade for existing videos -------------------- */

// Files converted before the Discord HLS pipeline existed have ready H.264
// renditions on Hugging Face but no `discord_hls_segments` rows. Their watch
// page triggers this one-time background job: download the renditions, upload
// every segment to Discord, verify, then record the Discord variant on the
// row so the next load plays from Discord. Hugging Face copies are kept.

const VIDEO_EXT = /^(mp4|m4v|webm|mov|mkv|ts)$/i;
const queued = [];
const queuedNames = new Set();
const failedNames = new Set();
const MAX_QUEUE = 2;
let working = false;

function parseRenditions(row) {
  if (!row) return [];
  if (Array.isArray(row.preview_renditions)) return row.preview_renditions;
  if (typeof row.preview_renditions !== 'string' || !row.preview_renditions) return [];
  try {
    const list = JSON.parse(row.preview_renditions);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function h264Renditions(row) {
  return parseRenditions(row).filter(r => (
    r && !r.codec && Number(r.height) > 0 && r.key
    && (!r.mime || String(r.mime).toLowerCase().startsWith('video/'))
  ));
}

function eligibleForDiscordHls(row) {
  if (process.env.DISCORD_HLS_ENABLED === '0') return false;
  if (!row || row.storage !== 'hf' || row.preview_status !== 'ready') return false;
  if (!row.preview_key || !row.account_id) return false;
  const mime = String(row.mime || '').toLowerCase();
  const ext = String(row.name || '').split('.').pop().toLowerCase();
  if (!mime.startsWith('video/') && !VIDEO_EXT.test(ext)) return false;
  const list = parseRenditions(row);
  if (list.some(r => r && r.hls && r.hls.provider === 'discord')) return false;
  return h264Renditions(row).length > 0;
}

async function packageRow(row) {
  const storage = require('./storage').getStorage();
  const pool = storage.hfPool ? storage.hfPool() : null;
  const account = pool && pool.get(row.account_id);
  if (!account) return { ok: false, reason: 'no-account' };
  const derivatives = require('./derivative');
  const db = require('./dbAdapter');
  const candidates = h264Renditions(row);
  if (!candidates.length) return { ok: false, reason: 'no-renditions' };
  const dir = await mkdtemp('catbox-dhls-job-');
  try {
    // Smallest rendition first so the first Discord segments appear sooner.
    candidates.sort((a, b) => Number(a.height) - Number(b.height));
    const probe = {};
    const res = await packageAndUploadToDiscord({
      fileName: row.name,
      renditions: candidates,
      localFor: async r => {
        const local = path.join(dir, `r-${Number(r.height)}.mp4`);
        await derivatives.download(account, r.key, local);
        if (!probe.duration) {
          Object.assign(probe, await derivatives.probeMedia(local).catch(() => null) || {});
        }
        return local;
      },
      releaseLocal: async (r, local) => { await fsp.rm(local, { force: true }).catch(() => {}); },
      dir,
      probe,
    });
    if (!res || !res.verified) return { ok: false, reason: (res && res.reason) || 'not-verified' };
    const fresh = await db.getFile(row.name);
    if (!fresh || fresh.preview_status !== 'ready') return { ok: false, reason: 'stale-row' };
    const byKey = new Map(candidates.filter(r => r.hls).map(r => [r.key, r.hls]));
    if (!byKey.size) return { ok: false, reason: 'no-variants' };
    const merged = parseRenditions(fresh).map(r => (r && byKey.has(r.key) ? { ...r, hls: byKey.get(r.key) } : r));
    await db.setFilePreview(row.name, { previewRenditions: merged });
    await require('./mediaCache').invalidate(row.name);
    console.log(`[discord-hls] ${row.name} uploaded (${res.qualities.map(q => `${q.quality}p:${q.count}`).join(', ')})`);
    return res;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function drainQueue() {
  if (working) return;
  working = true;
  try {
    while (queued.length) {
      const row = queued.shift();
      queuedNames.delete(row.name);
      try {
        const res = await packageRow(row);
        if (!res || !res.ok) {
          if (failedNames.size >= 500) failedNames.delete(failedNames.values().next().value);
          failedNames.add(row.name);
          console.warn(`[discord-hls] ${row.name} not packaged: ${(res && res.reason) || 'failed'}`);
        }
      } catch (err) {
        if (failedNames.size >= 500) failedNames.delete(failedNames.values().next().value);
        failedNames.add(row.name);
        console.warn(`[discord-hls] ${row.name} packaging failed: ${err.message}`);
      }
    }
  } finally {
    working = false;
  }
}

function maybePackageRow(row) {
  if (!eligibleForDiscordHls(row)) return false;
  if (queuedNames.has(row.name) || failedNames.has(row.name)) return false;
  if (queued.length >= MAX_QUEUE) return false;
  queuedNames.add(row.name);
  queued.push(row);
  Promise.resolve().then(drainQueue);
  return true;
}

module.exports = {
  packageAndUploadToDiscord,
  segmentUnderLimit,
  packageRow,
  maybePackageRow,
  eligibleForDiscordHls,
  MAX_SEGMENT_BYTES,
};
