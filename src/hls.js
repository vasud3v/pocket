'use strict';

// Adaptive-bitrate HLS packaging for video derivatives.
//
// Each H.264 rendition is remuxed (bitstream copy, no re-encode) into one
// fragmented MP4 holding 4-second fragments, addressed with EXT-X-BYTERANGE.
// The playlist and metadata are stored on the rendition record in
// preview_renditions; media requests reuse the existing
// `/files/<name>?stream=1&hls=1&q=<height>` byte-range endpoint, so storage
// signing, the edge Worker media cache and the browser's own range handling
// all work unchanged.
//
// Files converted before this module existed (a single rendition, no ladder)
// are packaged lazily the first time their watch page is opened; the remux is
// a fast copy and only runs once per file.

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');

const SEGMENT_SECONDS = 4;
// Beyond this a single remux pass is too heavy for a background session job.
const MAX_HLS_SECONDS = 6 * 60 * 60;
const MIN_REMUX_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_REMUX_TIMEOUT_MS = 20 * 60 * 1000;

function derivative() { return require('./derivative'); }

function ffprobeBin() {
  const p = config.large.ffmpegPath;
  return /ffmpeg(\.exe)?$/i.test(p)
    ? p.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'))
    : p;
}

// The HLS media object lives next to the progressive rendition it was made
// from: film.mp4 -> film.hls.mp4.
function hlsKeyFor(mediaKey) {
  const clean = String(mediaKey || '');
  if (!clean) return '';
  if (/\.mp4$/i.test(clean)) return clean.replace(/\.mp4$/i, '.hls.mp4');
  return `${clean}.hls.mp4`;
}

function mediaUri(name, height) {
  return `/files/${encodeURIComponent(name)}?stream=1&hls=1&q=${Number(height)}`;
}

function widthForHeight(probe, height) {
  const w = Number(probe && probe.width) || 0;
  const h = Number(probe && probe.height) || 0;
  const target = Number(height) || 0;
  if (!w || !h || !target) return null;
  return Math.max(2, Math.round((w * target) / h / 2) * 2);
}

// Rewrite ffmpeg's single-file fMP4 playlist so every URI addresses the
// byte-range media endpoint instead of the local file name.
function rewritePlaylist(text, uri) {
  const lines = String(text || '').split(/\r?\n/);
  let segments = 0;
  const out = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#EXT-X-MAP:')) {
      return line.replace(/URI="[^"]*"/, `URI="${uri}"`);
    }
    if (trimmed.startsWith('#')) return line;
    segments += 1;
    return uri;
  });
  if (!segments) throw new Error('HLS playlist had no segments');
  return out.join('\n');
}

function masterPlaylist(variants) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const variant of variants) {
    const attributes = [
      `BANDWIDTH=${Math.round(Number(variant.bandwidth) || 0)}`,
      `AVERAGE-BANDWIDTH=${Math.round(Number(variant.bandwidth) || 0)}`,
    ];
    if (variant.width && variant.height) attributes.push(`RESOLUTION=${Number(variant.width)}x${Number(variant.height)}`);
    if (variant.codecs) attributes.push(`CODECS="${variant.codecs}"`);
    lines.push(`#EXT-X-STREAM-INF:${attributes.join(',')}`);
    lines.push(`${Number(variant.height)}.m3u8`);
  }
  return `${lines.join('\n')}\n`;
}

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

// H.264 renditions that carry a ready HLS variant (HF or Discord), highest first.
function variantsFromRow(row) {
  return parseRenditions(row)
    .filter(r => r && Number(r.height) > 0 && !r.codec && r.hls && (
      r.hls.provider === 'discord' || (r.hls.playlist && r.hls.key)
    ))
    .sort((a, b) => Number(b.height) - Number(a.height));
}

function hasHls(row) {
  return variantsFromRow(row).length > 0;
}

// Route path (relative) of the master playlist, or null when the file has none.
function masterPathFor(row) {
  const variants = variantsFromRow(row);
  if (!variants.length) return null;
  if (variants.some(r => r.hls && r.hls.provider === 'discord')) {
    return `/api/hls/${encodeURIComponent(row.name)}/discord/master.m3u8`;
  }
  return `/api/hls/${encodeURIComponent(row.name)}/master.m3u8`;
}

function sendMaster(res, row) {
  const variants = variantsFromRow(row);
  if (!variants.length) return res.status(404).type('text/plain').send('No adaptive stream for this file.');
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(masterPlaylist(variants.map(r => ({
    height: r.height,
    width: r.hls.width || r.width || null,
    bandwidth: r.hls.bandwidth,
    codecs: r.hls.codecs,
  }))));
}

function sendVariant(res, row, file) {
  const match = /^(\d+)\.m3u8$/.exec(String(file || ''));
  if (!match) return res.status(404).type('text/plain').send('Not found.');
  const wanted = Number(match[1]);
  const entry = variantsFromRow(row).find(r => Number(r.height) === wanted);
  if (!entry) return res.status(404).type('text/plain').send('No such variant.');
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).send(entry.hls.playlist);
}

/* --------------------------- packaging pipeline --------------------------- */

function runRemux(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let tail = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`HLS remux timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stderr.on('data', d => { tail = (tail + d.toString()).slice(-2048); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`HLS remux exited ${code}: ${tail.slice(-300)}`));
    });
  });
}

// RFC 6381 codec string for EXT-X-STREAM-INF, read from the packaged media so
// the browser's capability check sees the real H.264 profile and level.
function probeCodecs(mediaPath) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(ffprobeBin(), [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,codec_name,profile,level',
        '-of', 'json', mediaPath,
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { resolve(''); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(''); }, 20 * 1000);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const streams = (JSON.parse(out).streams || []);
        const video = streams.find(s => s.codec_type === 'video');
        const audio = streams.find(s => s.codec_type === 'audio');
        const parts = [];
        if (video && video.codec_name === 'h264') {
          const profile = String(video.profile || '').toLowerCase();
          const idc = profile.includes('baseline') ? '42'
            : profile.includes('main') ? '4d'
              : profile.includes('high 10') ? '6e'
                : profile.includes('high 4:2:2') ? '7a'
                  : profile.includes('high 4:4:4') ? 'f4'
                    : '64';
          const level = Number(video.level) || 40;
          // RFC 6381: avc1.PPCCLL = profile_idc, constraint flags, level_idc.
          parts.push(`avc1.${idc}00${level.toString(16).padStart(2, '0')}`);
        }
        if (audio) {
          if (audio.codec_name === 'aac') parts.push('mp4a.40.2');
          else if (audio.codec_name === 'mp3') parts.push('mp4a.40.34');
        }
        resolve(parts.join(','));
      } catch {
        resolve('');
      }
    });
  });
}

// Remux one rendition into a single-file fMP4 HLS variant and upload it.
// Returns the `hls` metadata record stored on the rendition.
async function packageVariant({ inputPath, mediaKey, name, height, width, duration, putObject }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'catbox-hls-'));
  try {
    const playlistPath = path.join(dir, 'playlist.m3u8');
    const mediaPath = path.join(dir, 'media.m4s');
    const seconds = Math.max(1, Number(duration) || 0);
    const timeoutMs = Math.max(MIN_REMUX_TIMEOUT_MS, Math.min(MAX_REMUX_TIMEOUT_MS, seconds * 1000));
    await runRemux([
      '-y', '-i', inputPath,
      '-c', 'copy', '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
      '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS),
      '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_flags', 'single_file',
      '-hls_segment_filename', mediaPath,
      playlistPath,
    ], timeoutMs);
    const raw = await fsp.readFile(playlistPath, 'utf8');
    const size = (await fsp.stat(mediaPath)).size;
    if (!(size > 0)) throw new Error('HLS media is empty');
    const uri = mediaUri(name, height);
    const playlist = rewritePlaylist(raw, uri);
    const codecs = await probeCodecs(mediaPath);
    const stored = await putObject(mediaKey, 'video/mp4', mediaPath);
    const bandwidth = Math.max(100000, Math.round((size * 8) / seconds));
    return {
      key: (stored && stored.key) || mediaKey,
      url: (stored && stored.url) || null,
      size: (stored && Number(stored.size)) || size,
      bandwidth,
      width: Number(width) || null,
      height: Number(height) || null,
      codecs,
      playlist,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Attach HLS variants to freshly built H.264 renditions (called from the
// derivative pipeline right after encoding). `locals` maps rendition key ->
// local file path. Failures are logged and never fail the conversion.
async function attachToRenditions({ name, renditions, locals, probe, putObject }) {
  // Duplicate .hls.mp4 packaging doubles HF storage (47+ GiB wasted across
  // existing videos). Opt in explicitly with HLS_STORE_DUPLICATE=1 until
  // single-file fMP4 replaces progressive MP4 everywhere.
  if (process.env.HLS_STORE_DUPLICATE !== '1') return 0;
  if (!name || !Array.isArray(renditions) || !locals || typeof putObject !== 'function') return 0;
  const duration = Number(probe && probe.duration) || 0;
  if (!(duration > 0) || duration > MAX_HLS_SECONDS) return 0;
  let added = 0;
  for (const rendition of renditions) {
    if (!rendition || rendition.codec || rendition.hls || !Number(rendition.height)) continue;
    const local = locals.get(rendition.key);
    if (!local) continue;
    try {
      const height = Number(rendition.height);
      rendition.hls = await packageVariant({
        inputPath: local,
        mediaKey: hlsKeyFor(rendition.key),
        name,
        height,
        width: widthForHeight(probe, height) || probe.width || null,
        duration,
        putObject,
      });
      added += 1;
    } catch (err) {
      console.warn(`[hls] ${name} ${rendition.height}p packaging failed: ${err.message}`);
    }
  }
  return added;
}

/* -------------------- lazy packaging for existing files -------------------- */

const queued = [];
const queuedNames = new Set();
let working = false;
const MAX_QUEUE = 8;

function eligibleForHls(row) {
  if (!row || row.storage !== 'hf' || row.preview_status !== 'ready' || !row.preview_key || !row.account_id) return false;
  const mime = String(row.mime || '').toLowerCase();
  const ext = String(row.name || '').split('.').pop().toLowerCase();
  const isVideo = mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ts'].includes(ext);
  if (!isVideo) return false;
  const list = parseRenditions(row);
  if (!list.length) return false;
  if (list.some(r => r && r.hls)) return false;
  return list.some(r => r && !r.codec && Number(r.height) > 0 && r.key);
}

async function packageRow(row) {
  const storage = require('./storage').getStorage();
  const pool = storage.hfPool();
  const account = pool && pool.get(row.account_id);
  if (!account) return;
  const derivatives = derivative();
  const db = require('./dbAdapter');
  const list = parseRenditions(row);
  const primary = list.find(r => r && !r.codec && r.key === row.preview_key && Number(r.height) > 0)
    || list.find(r => r && !r.codec && Number(r.height) > 0 && r.key);
  if (!primary) return;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'catbox-hls-job-'));
  try {
    const local = path.join(dir, 'source.mp4');
    await derivatives.download(account, primary.key, local);
    const probe = await derivatives.probeMedia(local).catch(() => null) || {};
    const duration = Number(probe.duration) || 0;
    if (!(duration > 0) || duration > MAX_HLS_SECONDS) return;
    const height = Number(primary.height) || Number(probe.height) || 720;
    const hls = await packageVariant({
      inputPath: local,
      mediaKey: hlsKeyFor(primary.key),
      name: row.name,
      height,
      width: primary.width || widthForHeight(probe, height) || probe.width || null,
      duration,
      putObject: async (objectKey, mime, localPath) => {
        const size = await derivatives.uploadFile(account, objectKey, mime, localPath);
        return { key: objectKey, size, url: account.publicUrl(objectKey) };
      },
    });
    // Re-read the row: a conversion or deletion may have raced this job.
    const fresh = await db.getFile(row.name);
    if (!fresh || fresh.preview_status !== 'ready' || fresh.preview_key !== row.preview_key) return;
    const merged = parseRenditions(fresh).map(r => (r && r.key === primary.key && !r.hls ? { ...r, hls } : r));
    if (!merged.some(r => r && r.hls)) return;
    await db.setFilePreview(row.name, {
      previewRenditions: merged,
      previewSize: (Number(fresh.preview_size) || 0) + (Number(hls.size) || 0),
    });
    await require('./mediaCache').invalidate(row.name);
    console.log(`[hls] ${row.name} packaged ${height}p (${Math.round(hls.size / 1048576)} MiB)`);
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
        await packageRow(row);
      } catch (err) {
        console.warn(`[hls] ${row.name} packaging failed: ${err.message}`);
      }
    }
  } finally {
    working = false;
  }
}

// Queue a ready row for a one-time background HLS remux. Returns true when the
// row was queued (or is already queued).
function maybePackageRow(row) {
  if (!eligibleForHls(row)) return false;
  if (queuedNames.has(row.name)) return true;
  if (queued.length >= MAX_QUEUE) return false;
  queuedNames.add(row.name);
  queued.push({
    name: row.name,
    storage: row.storage,
    account_id: row.account_id,
    preview_status: row.preview_status,
    preview_key: row.preview_key,
    preview_size: row.preview_size,
    preview_renditions: row.preview_renditions,
    mime: row.mime,
    size: row.size,
  });
  Promise.resolve().then(drainQueue);
  return true;
}

module.exports = {
  SEGMENT_SECONDS,
  hlsKeyFor,
  mediaUri,
  rewritePlaylist,
  masterPlaylist,
  variantsFromRow,
  hasHls,
  masterPathFor,
  sendMaster,
  sendVariant,
  probeCodecs,
  packageVariant,
  attachToRenditions,
  eligibleForHls,
  maybePackageRow,
};
