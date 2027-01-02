'use strict';

// Server-side timeline storyboards (seek-bar hover thumbnails).
//
// Hovering the seek bar used to decode frames in the browser with a hidden
// <video>, which meant fetching the file and seeking it for each frame — the
// preview card sat on "loading" for seconds on anything remote or large.
// Big players (YouTube, Jellyfin, Plex) pre-render a sprite sheet once: a grid
// of small frames evenly spaced across the duration, served as one image. The
// client crops the tile it needs with a single drawImage, so hover previews
// are instant and cost one ~60 KB request per video.
//
// This module produces that sheet with ffmpeg and caches it:
//   1. in memory (metadata + recent sheets),
//   2. on local disk under DATA_DIR/storyboards (fast path per session),
//   3. in the Redis cache (metadata across sessions when configured),
//   4. in the HF bucket under storyboards/ (durable across runner sessions).
//
// Routes (wired in server.js, both under /api/ so the edge Worker proxies them):
//   GET /api/storyboard/:name            JSON { ready, ... } (202 starts a job)
//   GET /api/storyboard/:name/sheet.jpg  the sprite sheet itself

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { mkdtemp } = require('./tmp');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');
const derivative = require('./derivative');
const cache = require('./cache');
const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');

const TILE_W = 240;
const TILE_H = 136; // even height: JPEG/mjpeg needs even dimensions, so a 5-row sheet is never cropped
// Every sprite sheet is a 5x5 grid - 25 frames per image, the same
// contact-sheet shape YouTube/Jellyfin trickplay uses. A long video gets
// several 5x5 sheets instead of one giant grid: each image stays ~1200x680 px
// (well inside browser image limits), the client fetches only the sheet the
// hovered time lands in, and short clips do not waste bytes on empty tiles.
const SHEET_COLS = 5;
const SHEET_ROWS = 5;
const TILES_PER_SHEET = SHEET_COLS * SHEET_ROWS;
const MAX_SHEETS = 8;
const JPEG_FRAME_Q = '5';
const JPEG_SHEET_Q = '4';
const MAX_DOWNLOAD_BYTES = 260 * 1024 * 1024;
const MAX_ACTIVE_JOBS = 2;
const FRAME_TIMEOUT_MS = 45 * 1000;
const PROBE_TIMEOUT_MS = 45 * 1000;
const NET_RW_TIMEOUT_US = 20 * 1000 * 1000;
const TILE_VF = `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${TILE_W}:${TILE_H},setsar=1`;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const META_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
// Each 5x5 sheet is ~110-160 KiB, so 250 sheets use ~30-40 MiB RAM max and
// keep virtually every video thumbnail warm in memory (1.7ms vs 650ms cold).
const MAX_SHEET_BUFFERS = 250;
const NAME_RE = /^[a-z0-9]{1,12}(\.[a-z0-9]{1,8})?$/i;
const KEY_PREFIX = 'storyboards/';
const META_CACHE_PREFIX = 'sb:meta:';
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ts|m2ts|mts|avi|flv|wmv|3gp|ogv|mpg|mpeg)$/i;

const metaMem = new Map();
const sheetMem = new Map();
const posterMem = new Map();
const failures = new Map();
const pending = new Set();
const queue = [];
let active = 0;
const counters = { generated: 0, failed: 0 };
const sweepStats = {
  warmLastRunAt: 0,
  warmLastScheduled: 0,
  pruneLastRunAt: 0,
  pruneLastPruned: 0,
};

// Visibility for /api/metrics and the admin overview: what the sweeps did
// last, how many sheets were rendered, and what the queue/cache hold now.
function metrics() {
  return {
    ...sweepStats,
    generated: counters.generated,
    failed: counters.failed,
    active,
    queued: queue.length,
    pending: pending.size,
    cachedMeta: metaMem.size,
    cachedSheets: sheetMem.size,
  };
}

function localDir() {
  return path.join(config.dataDir, 'storyboards');
}

function sheetMemKey(name, index) {
  return name + '#' + index;
}

function rememberSheet(name, index, buffer) {
  const key = sheetMemKey(name, index);
  if (sheetMem.has(key)) sheetMem.delete(key);
  sheetMem.set(key, buffer);
  while (sheetMem.size > MAX_SHEET_BUFFERS) {
    const oldest = sheetMem.keys().next().value;
    sheetMem.delete(oldest);
  }
}

function forgetSheetBuffers(name) {
  const prefix = name + '#';
  for (const key of Array.from(sheetMem.keys())) {
    if (key.startsWith(prefix)) sheetMem.delete(key);
  }
  posterMem.delete(name);
}

function rememberPoster(name, buffer) {
  if (!buffer || !buffer.length) return;
  posterMem.set(name, buffer);
  while (posterMem.size > MAX_SHEET_BUFFERS) {
    const oldest = posterMem.keys().next().value;
    posterMem.delete(oldest);
  }
}

function sheetCountOf(meta) {
  const count = Number(meta && meta.sheetCount);
  if (Number.isFinite(count) && count > 0) return Math.min(MAX_SHEETS, Math.floor(count));
  return 1; // legacy single-sheet meta
}

function isLegacyMeta(meta) {
  return !(Number(meta && meta.sheetCount) > 0);
}

// A local/bucket storyboard filename back to the file name it belongs to:
// `<name>.json`, legacy `<name>.jpg`, or `<name>-<index>.jpg`.
function parseStoryboardEntry(entry) {
  let name = String(entry || '');
  if (name.endsWith('.json')) name = name.slice(0, -5);
  else if (name.endsWith('.jpg')) name = name.slice(0, -4);
  else return '';
  if (!name || name.endsWith('.tmp')) return '';
  name = name.replace(/-\d+$/, '');
  return NAME_RE.test(name) ? name : '';
}

function isVideoRow(row) {
  if (!row) return false;
  const mime = String(row.mime || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('audio/') || mime.startsWith('image/')) return false;
  return VIDEO_EXT_RE.test(String(row.name || '') + ' ' + String(row.original_name || ''));
}

// 5x5 sheets across the duration. One sheet (25 frames) covers anything up to
// 7 minutes; longer videos get more 5x5 sheets so the time between tiles stays
// usable (2 sheets = 50 frames up to 30 min, 4 sheets = 100 frames up to 2 h,
// 6 sheets = 150 frames beyond that) - Jellyfin's tiled trickplay model.
function layoutFor(duration) {
  const seconds = Number(duration) || 0;
  let sheetCount = 1;
  if (seconds > 7200) sheetCount = 6;
  else if (seconds > 1800) sheetCount = 4;
  else if (seconds > 420) sheetCount = 2;
  return {
    cols: SHEET_COLS,
    rows: SHEET_ROWS,
    perSheet: TILES_PER_SHEET,
    sheetCount,
    count: sheetCount * TILES_PER_SHEET,
  };
}

function ffprobePath() {
  const p = config.large.ffmpegPath;
  return /ffmpeg(\.exe)?$/i.test(p)
    ? p.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'))
    : p;
}

// How many frame-extraction ffmpeg processes may run for one sheet. Measured:
// `-threads 0` (auto decoder threads) beats `-threads 1` by ~3x for a one-frame
// grab, and one worker per core keeps every core busy while each seek only
// decodes from the nearest keyframe to its target. When a second sheet starts
// the budget is split so two jobs never fight over the same cores.
function frameConcurrency() {
  const cpus = Math.max(1, (os.cpus() || []).length || 1);
  const wanted = Math.max(2, Math.min(8, cpus));
  return Math.max(1, Math.floor(wanted / Math.max(1, active)));
}

// ffmpeg/ffprobe HTTP headers go in as one CRLF string, each terminated.
function httpHeaderString(headers) {
  if (!headers) return '';
  if (typeof headers === 'string') return /[\r\n]$/.test(headers) ? headers : headers + '\r\n';
  const entries = headers instanceof Map ? Array.from(headers.entries()) : Object.entries(headers);
  const text = entries
    .filter(([key, value]) => key && value !== undefined && value !== null)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n');
  return text ? text + '\r\n' : '';
}

function inputProtocolArgs(source) {
  if (!source || !source.url) return [];
  const args = ['-rw_timeout', String(NET_RW_TIMEOUT_US)];
  const headers = httpHeaderString(source.headers);
  if (headers) args.push('-headers', headers);
  return args;
}

// ffprobe reads only the container header/index over HTTP, never the media
// bytes: this is what lets the sheet be built without downloading the file.
function probeRemote(source) {
  return new Promise(resolve => {
    const args = [
      '-v', 'error',
      ...inputProtocolArgs(source),
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,codec_type:format=duration',
      '-of', 'json', source.url,
    ];
    let child;
    try { child = spawn(ffprobePath(), args, { stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { resolve(null); return; }
    let out = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      resolve(null);
    }, PROBE_TIMEOUT_MS);
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('error', () => finish(null));
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out);
        const video = (parsed.streams || []).find(s => s.codec_type === 'video');
        const duration = Number(parsed.format && parsed.format.duration) || 0;
        if (!video || !(duration > 0) || !video.width || !video.height) return finish(null);
        finish({ duration, width: video.width, height: video.height });
      } catch { finish(null); }
    });
  });
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let tail = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, timeoutMs);
    child.stderr.on('data', d => { tail = (tail + d.toString()).slice(-4000); });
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
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${tail.slice(-300)}`));
    });
  });
}

// The bytes a viewer would play (the converted MP4 preview when there is one)
// so a .ts/.mkv original does not have to be pulled down just for thumbnails.
async function resolveSource(row) {
  const { getStorage } = require('./storage');
  const storage = getStorage();
  // Prefer the smallest H.264 rendition when a ladder exists.
  let quality;
  let discordQuality = null;
  try {
    const list = JSON.parse(row.preview_renditions || '[]');
    if (Array.isArray(list)) {
      const h264 = list
        .filter(r => r && Number(r.height) > 0 && !r.codec)
        .sort((a, b) => Number(a.height) - Number(b.height));
      if (h264.length) {
        quality = Number(h264[0].height);
        if (h264[0].hls && h264[0].hls.provider === 'discord') {
          discordQuality = quality;
        }
      }
    }
  } catch { quality = undefined; }

  // After HF copies are deleted (original_dropped=true) and migrated to Discord HLS,
  // generate storyboard frames straight from the lowest-quality Discord HLS playlist
  // instead of hitting a 404 on the removed HF object.
  if (discordQuality && row.name) {
    const isPublic = Boolean(row.album_shared) || (!row.vault_item_id && (row.visibility || 'public') === 'public');
    if (isPublic) {
      const base = String(config.baseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, '');
      return {
        url: `${base}/api/hls/${encodeURIComponent(row.name)}/discord/${discordQuality}.m3u8`,
        headers: {},
        isHls: true,
      };
    }
  }

  try {
    const resolved = await storage.resolveRequest(row, { method: 'GET', quality });
    let url = String(resolved.url || '');
    if (url.startsWith('/')) {
      const base = String(config.baseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, '');
      url = base + url;
    }
    return { url, headers: resolved.headers || {} };
  } catch (err) {
    if (discordQuality && row.name) {
      const base = String(config.baseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, '');
      return {
        url: `${base}/api/hls/${encodeURIComponent(row.name)}/discord/${discordQuality}.m3u8`,
        headers: {},
        isHls: true,
      };
    }
    throw err;
  }
}

async function downloadSource(resolved, dest) {
  const url = resolved.url;
  const headers = resolved.headers || {};
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(4 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`source fetch failed (${res.status})`);
  const declared = Number(res.headers.get('content-length')) || 0;
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error('source too large for storyboard');
  const writer = fs.createWriteStream(dest);
  let total = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_DOWNLOAD_BYTES) throw new Error('source too large for storyboard');
      if (!writer.write(buf)) await new Promise(r => writer.once('drain', r));
    }
  } catch (err) {
    writer.destroy();
    throw err;
  }
  await new Promise((resolve, reject) => {
    writer.once('finish', resolve);
    writer.once('error', reject);
    writer.end();
  });
  return total;
}

async function durableStore(name, meta, sheetPaths, metaPath, posterPath) {
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (!pool || !pool.enabled) return;
    let estimated = 1024;
    for (const sheetPath of sheetPaths) estimated += (await fsp.stat(sheetPath)).size;
    if (posterPath) { try { estimated += (await fsp.stat(posterPath)).size; } catch { /* no poster */ } }
    const account = pool.pick(estimated, { visibility: 'public' }) || pool.pick(estimated);
    if (!account) return;
    const sheetKeys = sheetPaths.map((_, index) => KEY_PREFIX + name + '-' + index + '.jpg');
    const metaKey = KEY_PREFIX + name + '.json';
    const reservation = 'sb:' + name;
    try { pool.reserve(reservation, account.id, estimated); } catch { /* optional accounting */ }
    try {
      for (let index = 0; index < sheetPaths.length; index++) {
        await derivative.uploadFile(account, sheetKeys[index], 'image/jpeg', sheetPaths[index]);
      }
      if (posterPath) {
        try { await derivative.uploadFile(account, KEY_PREFIX + name + '-poster.jpg', 'image/jpeg', posterPath); } catch { /* poster optional */ }
      }
      const metaDoc = { ...meta, accountId: account.id, sheetKeys, metaKey, poster: Boolean(posterPath) || Boolean(meta.poster) };
      await fsp.writeFile(metaPath, JSON.stringify(metaDoc));
      await derivative.uploadFile(account, metaKey, 'application/json', metaPath);
      meta.accountId = account.id;
      meta.sheetKeys = sheetKeys;
      meta.metaKey = metaKey;
      meta.poster = Boolean(posterPath) || Boolean(meta.poster);
      metaMem.set(name, meta);
      await cache.set(META_CACHE_PREFIX + name, meta, META_CACHE_TTL_SECONDS).catch(() => {});
    } finally {
      try { pool.release(reservation); } catch { /* optional */ }
    }
  } catch (err) {
    console.warn(`[storyboard] durable store skipped for ${name}: ${err.message}`);
  }
}

async function storeResult(name, meta, sheetPaths, posterPath) {
  // Read the freshly rendered sheets FIRST, then publish "ready": a client
  // that polls meta and immediately asks for a sheet must never hit a 404 in
  // the gap between "ready" and the first servable copy. The memory copies
  // also mean a failed disk write (a transient lock, a full disk) cannot
  // leave a sheet announced as ready that cannot be served.
  const buffers = [];
  for (let index = 0; index < sheetPaths.length; index++) {
    try { buffers.push(await fsp.readFile(sheetPaths[index])); } catch { buffers.push(null); }
  }
  for (let index = 0; index < buffers.length; index++) {
    if (buffers[index]) rememberSheet(name, index, buffers[index]);
  }
  if (posterPath) {
    try {
      const pbuf = await fsp.readFile(posterPath);
      if (pbuf.length) rememberPoster(name, pbuf);
    } catch { /* optional */ }
  }
  if (buffers.some(Boolean)) metaMem.set(name, meta);
  // Persist sheets to Discord in the background (independent of HF pool or
  // local disk availability) so thumbnails survive every restart forever.
  if (process.env.DISCORD_STORYBOARDS !== '0' && buffers.some(Boolean)) {
    require('./storyboardDiscord').saveSheetsToDiscord({
      fileName: name,
      meta,
      sheetBuffers: buffers,
    }).catch(() => {});
  }
  try {
    await fsp.mkdir(localDir(), { recursive: true });
    const localSheets = [];
    for (let index = 0; index < sheetPaths.length; index++) {
      const localSheet = path.join(localDir(), name + '-' + index + '.jpg');
      await fsp.copyFile(sheetPaths[index], localSheet);
      localSheets.push(localSheet);
    }
    if (posterPath) {
      try { await fsp.copyFile(posterPath, posterLocalPath(name)); } catch { /* optional */ }
    }
    const localMeta = path.join(localDir(), name + '.json');
    await fsp.writeFile(localMeta, JSON.stringify(meta));
    await durableStore(name, meta, localSheets, localMeta, posterPath);
  } catch (err) {
    // The in-memory copies already make the sheets servable this session.
    console.warn(`[storyboard] local cache skipped for ${name}: ${err.message}`);
  }
}

// Extract one frame per slot with parallel fast input seeks. Each worker jumps
// to just before its timestamp (decoding only from the nearest keyframe to the
// target) instead of a single pass decoding the whole file — the stitching cost
// of the old per-frame approach was 100 ffmpeg spawns; this keeps the spawns
// only where they pay off and gives each one real decoder threads.
async function extractFrames(name, dir, source, info, layout) {
  const interval = info.duration / layout.count;
  const framePath = i => path.join(dir, 'frame_' + String(i).padStart(4, '0') + '.jpg');
  const missing = new Set();
  for (let i = 0; i < layout.count; i++) missing.add(i);
  const netArgs = inputProtocolArgs(source);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= layout.count) return;
      const t = Math.min(Math.max(0, (i + 0.5) * interval), Math.max(0, info.duration - 0.08));
      // One retry hides a transient network or busy-origin hiccup; only a frame
      // that fails twice is left to the neighbour fill below.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await runFfmpeg([
            '-y', '-threads', '0', '-filter_threads', '1',
            ...netArgs,
            '-ss', t.toFixed(3), '-i', source.url || source.path,
            '-map', '0:V:0?', '-frames:v', '1', '-an', '-vf', TILE_VF, '-sn', '-dn',
            '-q:v', JPEG_FRAME_Q, framePath(i),
          ], FRAME_TIMEOUT_MS);
          missing.delete(i);
          break;
        } catch (err) {
          if (attempt === 0) {
            await new Promise(resolve => setTimeout(resolve, 400));
            continue;
          }
          // One bad seek must not throw away the whole sheet; the hole is
          // filled from a neighbour below.
          console.warn(`[storyboard] ${name} frame ${i} failed: ${err.message}`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(frameConcurrency(), layout.count) }, worker));
  const extracted = Array.from({ length: layout.count }, (_, i) => i).filter(i => !missing.has(i));
  if (!extracted.length) throw new Error('no frames extracted');
  for (const i of missing) {
    const nearest = extracted.reduce((best, cur) => (Math.abs(cur - i) < Math.abs(best - i) ? cur : best), extracted[0]);
    await fsp.copyFile(framePath(nearest), framePath(i));
  }
}

// Snapshot a Discord-backed HLS playlist to a local file with absolute segment
// URLs. ffmpeg then reads the playlist and its segments straight from the CDN
// instead of asking this origin for the playlist once per frame — which failed
// on a busy encoder with "Error opening input ... 127.0.0.1 ... m3u8".
async function snapshotHlsPlaylist(row, resolved, dir) {
  const base = String(resolved && resolved.url || '');
  if (!/^https?:\/\//i.test(base)) return null;
  try {
    const match = /\/discord\/(\d+)\.m3u8(?:\?|$)/.exec(base);
    if (match && row && row.name) {
      const quality = Number(match[1]);
      const segs = await require('./discordHlsStore').listDiscordHlsSegments(row.name, quality);
      const hlsDiscord = require('./hlsDiscord');
      if (Array.isArray(segs) && segs.length) {
        const sorted = [...segs].sort((a, b) => Number(a.seg_index) - Number(b.seg_index));
        const maxDur = Math.max(1, Math.ceil(sorted.reduce((m, s) => Math.max(m, Number(s.duration_sec) || 0), 0)));
        const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${maxDur}`,
          '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
        let complete = true;
        for (const seg of sorted) {
          const url = await hlsDiscord.resolveSegmentUrl(seg, { ttlMs: 3 * 60 * 60 * 1000 }).catch(() => null);
          if (!url) { complete = false; break; }
          lines.push(`#EXTINF:${(Number(seg.duration_sec) || 0).toFixed(3)},`);
          lines.push(url);
        }
        if (complete) {
          lines.push('#EXT-X-ENDLIST');
          const file = path.join(dir, 'source.m3u8');
          await fsp.writeFile(file, lines.join('\n') + '\n');
          return file;
        }
      }
    }
    // Fallback: fetch the playlist once and make its segment paths absolute.
    const res = await fetch(base, { headers: resolved.headers || {}, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text.includes('#EXTM3U')) return null;
    const rewritten = text.split(/\r?\n/)
      .map(line => (!line || line.startsWith('#') ? line : new URL(line, base).toString()))
      .join('\n');
    const file = path.join(dir, 'source.m3u8');
    await fsp.writeFile(file, rewritten + '\n');
    return file;
  } catch {
    return null;
  }
}

async function generate(name, row) {
  if (!(await derivative.hasFfmpeg())) throw new Error('ffmpeg unavailable');
  const fresh = (await Promise.resolve().then(() => db.getFile(name)).catch(() => null)) || row;
  if (fresh && fresh.deleted_at) return null;
  const lockKey = `sb:lock:${name}`;
  const locked = await cache.lock(lockKey, 120).catch(() => true);
  if (!locked) return null;
  const dir = await mkdtemp('catbox-sb-');
  try {
    const resolved = await resolveSource(fresh);
    // Discord HLS sources are snapshotted to a local playlist so frame seeks do
    // not hit this busy origin for the playlist every time.
    let localPlaylist = null;
    if (resolved.isHls) localPlaylist = await snapshotHlsPlaylist(fresh, resolved, dir);
    const localSource = localPlaylist ? { path: localPlaylist } : null;
    const remote = !localSource && resolved.url && /^https?:\/\//i.test(resolved.url)
      ? { url: resolved.url, headers: resolved.headers || {} }
      : null;
    // Probe without downloading. The whole file used to be pulled down before
    // any work started, which alone could take a minute for a large or remote
    // source; ffprobe reads only the container header/index over HTTP.
    let info = null;
    if (localSource) {
      try { info = await derivative.probeMedia(localSource.path); } catch { info = null; }
      if (!info || !(Number(info.duration) > 0) || !info.width || !info.height) info = null;
    }
    if (!info && remote) {
      info = await probeRemote(remote);
      // One retry covers a probe timeout while the machine is busy encoding.
      if (!info) info = await probeRemote(remote);
    }
    let source = localSource || remote;
    if (!info) {
      // No remote probe: download once and probe the local file.
      const localPath = path.join(dir, 'source.bin');
      await downloadSource(resolved, localPath);
      const probed = await derivative.probeMedia(localPath);
      if (!probed || !(Number(probed.duration) > 0) || !probed.width || !probed.height) {
        throw new Error('not a decodable video');
      }
      info = probed;
      source = { path: localPath };
    }
    const layout = layoutFor(info.duration);
    const interval = info.duration / layout.count;
    // Streaming asks the host for only the byte ranges the seeks need. When
    // the host will not serve ranges (or drops under parallel reads) the whole
    // file is downloaded once and extracted locally.
    if (localSource) {
      await extractFrames(name, dir, localSource, info, layout);
    } else if (remote) {
      try {
        await extractFrames(name, dir, remote, info, layout);
      } catch (err) {
        console.warn(`[storyboard] ${name} remote extraction failed (${err.message}); downloading source`);
        try {
          const leftovers = await fsp.readdir(dir);
          await Promise.all(leftovers
            .filter(file => /^frame_\d+\.jpg$/.test(file))
            .map(file => fsp.rm(path.join(dir, file), { force: true }).catch(() => {})));
        } catch { /* the retry overwrites whatever is left */ }
        const localPath = path.join(dir, 'source.bin');
        await downloadSource(resolved, localPath);
        source = { path: localPath };
        await extractFrames(name, dir, source, info, layout);
      }
    } else {
      await extractFrames(name, dir, source, info, layout);
    }

    // Best-effort poster (real thumbnail) at a readable size; never fails the sheet.
    let posterPath = null;
    try { posterPath = await generatePosterFile(name, dir, source, info); } catch { posterPath = null; }
    // One ffmpeg run tiles every 5x5 sheet: the tile filter flushes one output
    // frame per 25 inputs and the image2 muxer writes sheet_1.jpg, sheet_2.jpg…
    await runFfmpeg([
      '-y', '-framerate', '1', '-start_number', '0', '-i', path.join(dir, 'frame_%04d.jpg'),
      '-vf', `tile=${layout.cols}x${layout.rows}`, '-frames:v', String(layout.sheetCount),
      '-q:v', JPEG_SHEET_Q, path.join(dir, 'sheet_%d.jpg'),
    ], 2 * 60 * 1000);
    const sheetPaths = [];
    let sheetBytes = 0;
    for (let index = 0; index < layout.sheetCount; index++) {
      const sheetPath = path.join(dir, 'sheet_' + (index + 1) + '.jpg');
      const stat = await fsp.stat(sheetPath);
      if (!stat.size) throw new Error('empty storyboard sheet');
      sheetBytes += stat.size;
      sheetPaths.push(sheetPath);
    }
    const meta = {
      name,
      cols: layout.cols,
      rows: layout.rows,
      count: layout.count,
      sheetCount: layout.sheetCount,
      tileW: TILE_W,
      tileH: TILE_H,
      duration: Math.round(info.duration * 100) / 100,
      interval: Math.round(interval * 1000) / 1000,
      version: Date.now().toString(36),
      generatedAt: Date.now(),
      poster: Boolean(posterPath),
    };
    await storeResult(name, meta, sheetPaths, posterPath);
    console.log(`[storyboard] ${name} ${layout.count} frame(s) in ${layout.sheetCount} sheet(s) ${sheetBytes} B${posterPath ? ' +poster' : ''}`);
    return meta;
  } finally {
    cache.unlock(lockKey).catch(() => {});
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function pump() {
  while (active < MAX_ACTIVE_JOBS && queue.length) {
    const job = queue.shift();
    active += 1;
    generate(job.name, job.row)
      .then(() => { failures.delete(job.name); counters.generated += 1; })
      .catch(err => {
        console.warn(`[storyboard] ${job.name}: ${err.message}`);
        failures.set(job.name, Date.now());
        counters.failed += 1;
      })
      .finally(() => {
        pending.delete(job.name);
        active -= 1;
        pump();
      });
  }
}

function schedule(name, row) {
  if (pending.has(name)) return;
  pending.add(name);
  queue.push({ name, row });
  pump();
}

async function loadMeta(name) {
  if (metaMem.has(name)) return metaMem.get(name);
  try {
    const raw = await fsp.readFile(path.join(localDir(), name + '.json'), 'utf8');
    const meta = JSON.parse(raw);
    if (meta && meta.version) {
      metaMem.set(name, meta);
      return meta;
    }
  } catch { /* not on disk */ }
  try {
    const hit = await cache.get(META_CACHE_PREFIX + name);
    if (hit && hit.version) {
      metaMem.set(name, hit);
      return hit;
    }
  } catch { /* cache optional */ }
  // Sheets stored on Discord (video_storyboards in Supabase) are the durable
  // copy. Check them BEFORE scheduling any work: without this lookup a fresh
  // process (or another machine) saw no local meta and re-rendered a sheet that
  // was already stored, so every page visit could start a new generation.
  if (process.env.DISCORD_STORYBOARDS !== '0') {
    try {
      const disc = await require('./storyboardDiscord').loadStoryboardMeta(name);
      if (disc && disc.ready) {
        const meta = {
          name,
          cols: Number(disc.cols) || SHEET_COLS,
          rows: Number(disc.rows) || SHEET_ROWS,
          count: Number(disc.count) || 0,
          sheetCount: Array.isArray(disc.sheets) && disc.sheets.length ? disc.sheets.length : 1,
          tileW: TILE_W,
          tileH: TILE_H,
          duration: Number(disc.duration) || 0,
          interval: Number(disc.interval) || 0,
          version: String(disc.version || 'v1'),
          provider: 'discord',
        };
        metaMem.set(name, meta);
        cache.set(META_CACHE_PREFIX + name, meta, META_CACHE_TTL_SECONDS).catch(() => {});
        return meta;
      }
    } catch { /* fall through to the legacy lookups */ }
  }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (pool && pool.enabled) {
      for (const account of pool.accounts || []) {
        try {
          const head = await account.head(KEY_PREFIX + name + '.json');
          if (!head || !head.exists) continue;
          const key = KEY_PREFIX + name + '.json';
          const url = account.visibility === 'private' && typeof account.signedGetUrl === 'function'
            ? account.signedGetUrl(key)
            : account.publicUrl(key);
          const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) continue;
          const meta = await res.json();
          if (!meta || !meta.version) continue;
          meta.accountId = account.id;
          metaMem.set(name, meta);
          cache.set(META_CACHE_PREFIX + name, meta, META_CACHE_TTL_SECONDS).catch(() => {});
          return meta;
        } catch { /* try the next account */ }
      }
    }
  } catch { /* durable lookup is optional */ }
  return null;
}

async function loadSheet(name, meta, index) {
  const sheetIndex = Math.max(0, Math.floor(Number(index) || 0));
  if (sheetIndex >= sheetCountOf(meta)) return null;
  const memKey = sheetMemKey(name, sheetIndex);
  if (sheetMem.has(memKey)) {
    const hit = sheetMem.get(memKey);
    sheetMem.delete(memKey);
    sheetMem.set(memKey, hit);
    return hit;
  }
  // Legacy single-sheet storyboards kept their sheet at `<name>.jpg`; the 5x5
  // format names each sheet `<name>-<index>.jpg`.
  const localName = isLegacyMeta(meta) ? name + '.jpg' : name + '-' + sheetIndex + '.jpg';
  try {
    const buf = await fsp.readFile(path.join(localDir(), localName));
    if (buf.length) {
      rememberSheet(name, sheetIndex, buf);
      return buf;
    }
  } catch { /* not on disk */ }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    const account = pool && meta.accountId ? pool.get(meta.accountId) : null;
    if (account) {
      const keys = Array.isArray(meta.sheetKeys) ? meta.sheetKeys : null;
      const key = (keys && keys[sheetIndex]) || meta.sheetKey || (KEY_PREFIX + localName);
      const url = account.visibility === 'private' && typeof account.signedGetUrl === 'function'
        ? account.signedGetUrl(key)
        : account.publicUrl(key);
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length) {
          rememberSheet(name, sheetIndex, buf);
          fsp.mkdir(localDir(), { recursive: true })
            .then(() => fsp.writeFile(path.join(localDir(), localName), buf))
            .catch(() => {});
          return buf;
        }
      }
    }
  } catch { /* fall through to 404 */ }
  return null;
}

function posterFramePath(dir) { return path.join(dir, 'poster.jpg'); }
function posterLocalPath(name) { return path.join(localDir(), name + '-poster.jpg'); }

async function generatePosterFile(name, dir, source, info) {
  const out = posterFramePath(dir);
  const duration = Math.max(0, Number(info && info.duration) || 0);
  // Pick a stable, usually non-black moment (10% in, min 2s) and fall back to 0.
  const picks = [...new Set([Math.min(Math.max(2, duration * 0.1), Math.max(0, duration - 0.2)), 2, 0])].filter(t => t >= 0);
  for (const t of picks) {
    try {
      await runFfmpeg([
        '-y', '-threads', '0',
        ...inputProtocolArgs(source),
        '-ss', Number(t).toFixed(3), '-i', source.url || source.path,
        '-map', '0:V:0?', '-frames:v', '1', '-an',
        '-vf', "scale=960:-2:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=yuv420p",
        '-q:v', '3', out,
      ], FRAME_TIMEOUT_MS);
      const st = await fsp.stat(out).catch(() => null);
      if (st && st.size > 1024) return out;
    } catch { /* try next timestamp */ }
  }
  return null;
}

async function loadPoster(name) {
  if (!NAME_RE.test(String(name || ''))) return null;
  if (posterMem.has(name)) return posterMem.get(name);
  try {
    const buf = await fsp.readFile(posterLocalPath(name));
    if (buf.length) { rememberPoster(name, buf); return buf; }
  } catch { /* not on disk */ }
  return null;
}

async function handlePoster(req, res) {
  const name = String(req.params.name || '');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const buf = await loadPoster(name);
  if (buf && buf.length) {
    const etag = `"poster-${name}-${buf.length}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(buf.length));
    return res.status(200).end(buf);
  }
  // No dedicated single-frame poster yet: trigger background warm and return
  // 404 so clients fall back to a properly cropped single tile from the
  // storyboard sprite sheet instead of rendering a 5x5 collage as the poster.
  warm(name).catch(() => {});
  res.setHeader('Cache-Control', 'no-store');
  return res.status(404).type('text/plain').send('Not found.');
}

async function stateFor(name) {
  if (!NAME_RE.test(name)) return { state: 'missing' };
  const row = await mediaCache.getRow(name, () => db.getFile(name)).catch(() => null);
  if (!row) return { state: 'missing' };
  if (row.expires_at && row.expires_at <= Date.now()) return { state: 'missing' };
  if (!isVideoRow(row)) return { state: 'unavailable' };
  const meta = await loadMeta(name);
  if (meta) return { state: 'ready', meta };
  const failedAt = failures.get(name);
  if (failedAt && Date.now() - failedAt < FAILURE_TTL_MS) return { state: 'unavailable' };
  if (!(await derivative.hasFfmpeg())) {
    failures.set(name, Date.now());
    return { state: 'unavailable' };
  }
  schedule(name, row);
  return { state: 'pending' };
}

function publicMeta(meta) {
  const sheetCount = sheetCountOf(meta);
  const version = encodeURIComponent(meta.version);
  const base = `/api/storyboard/${encodeURIComponent(meta.name)}/sheet.jpg`;
  const sheets = [];
  for (let index = 0; index < sheetCount; index++) {
    sheets.push(`${base}?i=${index}&v=${version}`);
  }
  return {
    ready: true,
    name: meta.name,
    cols: meta.cols,
    rows: meta.rows,
    count: meta.count,
    sheetCount,
    tileW: meta.tileW,
    tileH: meta.tileH,
    duration: meta.duration,
    interval: meta.interval,
    version: meta.version,
    poster: Boolean(meta.poster),
    posterUrl: `/api/poster/${encodeURIComponent(meta.name)}.jpg?single=1&v=${version}`,
    sheet: sheets[0],
    sheets,
  };
}

// Start rendering a sheet in the background without waiting for a client to
// poll for it. Called when a video's conversion settles, when a watch page is
// served and when an album lists videos, so by the time the pointer reaches the
// seek bar the sheet is usually already cached and the hover is instant.
//
// Returns 'ready' when a sheet already exists (memory, disk, cache or bucket),
// 'scheduled' when one was queued (or is already rendering) and false when the
// file does not get a sheet. Callers that ignore the value (`.catch(...)`)
// still work; the warm sweep counts only the newly scheduled ones.
async function warm(name) {
  if (!NAME_RE.test(String(name || ''))) return false;
  if (process.env.DISCORD_STORYBOARDS !== '0') {
    try {
      if (await require('./storyboardDiscord').loadStoryboardMeta(name)) return 'ready';
    } catch { /* keep going */ }
  }
  try {
    if (await loadMeta(name)) return 'ready';
  } catch { /* keep going */ }
  const row = await mediaCache.getRow(name, () => db.getFile(name)).catch(() => null);
  if (!row) return false;
  if (row.expires_at && row.expires_at <= Date.now()) return false;
  if (!isVideoRow(row)) return false;
  const failedAt = failures.get(name);
  if (failedAt && Date.now() - failedAt < FAILURE_TTL_MS) return false;
  if (pending.has(name)) return 'scheduled';
  schedule(name, row);
  return 'scheduled';
}

// Warm the newest videos that do not have a sheet yet. The periodic sweep in
// server.js calls this; tests can pass an explicit `rows` list instead of the
// adapter's recentFiles(). Returns how many renders were newly scheduled.
async function runWarmSweep({ batch = 10, scan = 200, rows } = {}) {
  let list = rows;
  if (!Array.isArray(list)) {
    if (typeof db.recentFiles !== 'function') return 0;
    list = await db.recentFiles(scan);
  }
  let backed = new Set();
  if (process.env.DISCORD_STORYBOARDS !== '0') {
    try {
      backed = await require('./storyboardDiscord').listBackedFileNames();
    } catch { /* non-fatal */ }
  }
  let scheduled = 0;
  for (const row of list || []) {
    if (scheduled >= batch) break;
    if (!isVideoRow(row)) continue;
    if (backed.has(row.name)) continue;
    if ((await warm(row.name)) === 'scheduled') scheduled += 1;
  }
  sweepStats.warmLastRunAt = Date.now();
  sweepStats.warmLastScheduled = scheduled;
  return scheduled;
}

async function handleMeta(req, res) {
  const name = String(req.params.name || '');
  if (process.env.DISCORD_STORYBOARDS !== '0' && NAME_RE.test(name)) {
    const discMeta = await require('./storyboardDiscord').loadStoryboardMeta(name).catch(() => null);
    if (discMeta) {
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
      return res.status(200).json(discMeta);
    }
  }
  const result = await stateFor(name);
  if (result.state === 'missing') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ ready: false, status: 'missing' });
  }
  if (result.state === 'unavailable') {
    // File exists, just no storyboard yet / ffmpeg unavailable. Return 200 with
    // ready:false so browsers don't log red 404 console errors for every card.
    res.setHeader('Cache-Control', 'private, max-age=30');
    return res.status(200).json({ ready: false, status: 'unavailable' });
  }
  if (result.state === 'pending') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(202).json({ ready: false, status: 'pending' });
  }
  // The sheet URLs carry the version, so a ready meta is stable and safe to
  // cache at the edge for public media (requirePublicMedia already guards private).
  res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
  return res.status(200).json(publicMeta(result.meta));
}

async function proxyDiscordSheet(res, req, name, index, versionHint) {
  const ver = String(versionHint || 'v1');
  const etag = `"sb-${name}-${ver}-${index}"`;
  const memKey = `${name}:${index}`;
  const cached = sheetMem.get(memKey);
  if (cached && cached.length) {
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (req.headers['if-none-match'] === etag) { res.status(304).end(); return true; }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(cached.length));
    res.status(200).end(cached);
    return true;
  }
  const discUrl = await require('./storyboardDiscord').resolveSheetUrl(name, index).catch(() => null);
  if (!discUrl || !/^https?:\/\//i.test(discUrl)) return false;
  try {
    const upstream = await fetch(discUrl);
    if (upstream.ok) {
      const ab = await upstream.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length > 0 && buf.length <= 2 * 1024 * 1024) {
        rememberSheet(name, index, buf);
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (req.headers['if-none-match'] === etag) { res.status(304).end(); return true; }
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Length', String(buf.length));
        res.status(200).end(buf);
        return true;
      }
    }
  } catch { /* fall back to redirect below */ }
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.redirect(302, discUrl);
  return true;
}

async function handleSheet(req, res) {
  const name = String(req.params.name || '');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const meta = await loadMeta(name);
  const index = Math.max(0, Math.floor(Number((req.query || {}).i) || 0));
  const versionHint = String((req.query || {}).v || (meta && meta.version) || 'v1');
  if (!meta) {
    if (process.env.DISCORD_STORYBOARDS !== '0') {
      if (await proxyDiscordSheet(res, req, name, index, versionHint)) return;
    }
    return res.status(404).type('text/plain').send('Not found.');
  }
  if (index >= sheetCountOf(meta)) return res.status(404).type('text/plain').send('Not found.');
  const buf = await loadSheet(name, meta, index);
  if (!buf) {
    if (process.env.DISCORD_STORYBOARDS !== '0') {
      if (await proxyDiscordSheet(res, req, name, index, versionHint)) return;
    }
    return res.status(404).type('text/plain').send('Not found.');
  }
  const etag = `"sb-${name}-${meta.version}-${index}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', String(buf.length));
  return res.status(200).end(buf);
}

// Drop every cached copy of a file's storyboard (used when the file itself is
// deleted). Best effort: a leftover sprite is harmless, but cleaning it keeps
// the bucket and disk cache honest.
async function forget(name) {
  if (!NAME_RE.test(String(name || ''))) return;
  let meta = metaMem.get(name) || null;
  if (!meta) {
    try { meta = await cache.get(META_CACHE_PREFIX + name); } catch { meta = null; }
  }
  metaMem.delete(name);
  forgetSheetBuffers(name);
  failures.delete(name);
  const sheetCount = Math.max(sheetCountOf(meta), MAX_SHEETS);
  try {
    // Legacy single-sheet file plus every 5x5 sheet this video could have.
    await fsp.rm(path.join(localDir(), name + '.jpg'), { force: true });
    await fsp.rm(path.join(localDir(), name + '-poster.jpg'), { force: true });
    await fsp.rm(path.join(localDir(), name + '.json'), { force: true });
    for (let index = 0; index < sheetCount; index++) {
      await fsp.rm(path.join(localDir(), name + '-' + index + '.jpg'), { force: true });
    }
  } catch { /* not on disk */ }
  try { await cache.del(META_CACHE_PREFIX + name); } catch { /* cache optional */ }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (pool && pool.enabled) {
      const accounts = [];
      const known = meta && meta.accountId && pool.get(meta.accountId);
      if (known) accounts.push(known);
      else for (const account of pool.accounts || []) accounts.push(account);
      const keys = [KEY_PREFIX + name + '.jpg', KEY_PREFIX + name + '-poster.jpg', KEY_PREFIX + name + '.json'];
      for (let index = 0; index < sheetCount; index++) {
        keys.push(KEY_PREFIX + name + '-' + index + '.jpg');
      }
      for (const account of accounts) {
        for (const key of keys) {
          try { await account.remove(key); } catch { /* best effort */ }
        }
      }
    }
  } catch { /* durable cleanup optional */ }
}

// Delete storyboard artifacts whose file row is gone (deleted, expired, or a
// non-video). The delete hook cleans up inline, but a deletion made while this
// process was down leaves a sheet behind. Scans the local disk cache and, when
// a bucket pool is configured, the durable `storyboards/` prefix. Returns how
// many orphaned videos were cleaned up.
async function pruneOrphans({ limit = 25, exists } = {}) {
  const cap = Math.max(1, Math.min(200, Number(limit) || 25));
  const check = typeof exists === 'function'
    ? exists
    : async name => {
      // A failed metadata lookup must keep the sheet, not delete it: a short
      // Supabase outage during the prune sweep used to make every sheet look
      // orphaned and wipe the local cache.
      let row;
      try { row = await db.getFile(name); } catch { return true; }
      if (!row) return false;
      if (row.expires_at && row.expires_at <= Date.now()) return false;
      return isVideoRow(row);
    };
  const verdicts = new Map();
  const alive = async name => {
    if (verdicts.has(name)) return verdicts.get(name);
    let ok = true;
    try { ok = Boolean(await check(name)); } catch { ok = true; }
    verdicts.set(name, ok);
    return ok;
  };
  const orphans = new Set();
  const noteEntry = entry => {
    const name = parseStoryboardEntry(entry);
    if (name) orphans.add(name);
  };
  try {
    for (const entry of await fsp.readdir(localDir())) noteEntry(entry);
  } catch { /* no local cache yet */ }
  // Durable bucket keys use the same naming (<name>.json, legacy <name>.jpg,
  // <name>-<i>.jpg), so a single prefix listing finds them all. Listing
  // failures are ignored; local cleanup still proceeds.
  const bucketEntries = [];
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (pool && pool.enabled) {
      for (const account of pool.accounts || []) {
        if (typeof account.listObjects !== 'function') continue;
        let objects = [];
        try { objects = await account.listObjects(KEY_PREFIX); } catch { objects = []; }
        for (const object of objects || []) {
          const key = String((object && object.key) || '');
          if (!key.startsWith(KEY_PREFIX)) continue;
          const name = parseStoryboardEntry(key.slice(KEY_PREFIX.length));
          if (!name) continue;
          bucketEntries.push({ account, key, name });
          orphans.add(name);
        }
      }
    }
  } catch { /* durable scan optional */ }
  let removed = 0;
  for (const name of orphans) {
    if (removed >= cap) break;
    if (await alive(name)) continue;
    for (const entry of bucketEntries) {
      if (entry.name !== name) continue;
      try { await entry.account.remove(entry.key); } catch { /* best effort */ }
    }
    await forget(name);
    removed += 1;
  }
  sweepStats.pruneLastRunAt = Date.now();
  sweepStats.pruneLastPruned = removed;
  if (removed) console.log(`[storyboard] pruned ${removed} orphaned sheet(s)`);
  return removed;
}

function __reset() {
  metaMem.clear();
  sheetMem.clear();
  failures.clear();
  pending.clear();
  queue.length = 0;
  active = 0;
  counters.generated = 0;
  counters.failed = 0;
}

module.exports = {
  handleMeta,
  handleSheet,
  handlePoster,
  loadPoster,
  layoutFor,
  isVideoRow,
  warm,
  runWarmSweep,
  forget,
  pruneOrphans,
  metrics,
  TILE_W,
  TILE_H,
  SHEET_COLS,
  SHEET_ROWS,
  TILES_PER_SHEET,
  __reset,
};
