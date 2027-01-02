'use strict';

// Automatic background storyboard backfill for Discord HLS videos.
// Periodically finds videos that have real Discord HLS segments but no real
// storyboard row in `video_storyboards`, extracts 25 evenly spaced frames
// directly over HTTPS from the lowest-quality segments (never downloads the
// full video), stitches a 5x5 sheet_0.jpg, and uploads it via storyboardDiscord.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');
const { mkdtemp } = require('./tmp');
const discordHlsStore = require('./discordHlsStore');
const storyboardDiscord = require('./storyboardDiscord');

const COLS = 5;
const ROWS = 5;
const MAX_TILES = COLS * ROWS;
const TILE_W = 256;
const TILE_H = 144;
const FAILURE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = Math.max(60_000, (Number(process.env.STORYBOARD_HLS_BACKFILL_MINUTES) || 10) * 60 * 1000);
const DEFAULT_BATCH = Math.max(1, Number(process.env.STORYBOARD_HLS_BACKFILL_BATCH) || 2);

let timer = null;
let initialTimer = null;
let running = false;
const failedAt = new Map();
const statsState = { lastRunAt: 0, lastFound: 0, generated: 0, failed: 0 };

function sbCreds() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  return (url && key) ? { url, key } : null;
}

function getDiscordStorage() {
  try {
    const shared = require('./storage').getStorage();
    if (shared && shared.discord && typeof shared.discord.upload === 'function') return shared.discord;
  } catch { /* fallback */ }
  try {
    const { DiscordStorage } = require('./storage/discord');
    const bots = (config.discord && Array.isArray(config.discord.bots)) ? config.discord.bots : [];
    if (!bots.length) return null;
    return new DiscordStorage(config);
  } catch {
    return null;
  }
}

function runFfmpeg(args, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    const child = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const to = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('ffmpeg timeout'));
    }, timeoutMs);
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => { clearTimeout(to); reject(err); });
    child.on('close', code => {
      clearTimeout(to);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-200)}`));
    });
  });
}

async function resolveSegUrl(seg, storage) {
  if (seg.cdn_url && /^https?:\/\//i.test(seg.cdn_url) && Number(seg.cdn_expires_at) > Date.now() + 60_000) {
    return seg.cdn_url;
  }
  if (storage && typeof storage.resolve === 'function') {
    const fresh = await storage.resolve({
      storage: 'discord',
      bot_id: seg.bot_id,
      channel_id: seg.channel_id,
      message_id: seg.message_id,
      attachment_id: seg.attachment_id,
    }).catch(() => null);
    if (fresh) return fresh;
  }
  return seg.cdn_url || null;
}

async function deleteMockRows(fileName) {
  const sb = sbCreds();
  if (!sb) return;
  await fetch(
    `${sb.url}/rest/v1/video_storyboards?file_name=eq.${encodeURIComponent(fileName)}&cdn_url=like.${encodeURIComponent('/__mock_cdn/%')}`,
    {
      method: 'DELETE',
      headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' },
    },
  ).catch(() => {});
}

async function listHlsFileNames() {
  const sb = sbCreds();
  if (!sb) return [];
  try {
    // Only sample seg_index=0 rows so this stays tiny even with 100k+ segments.
    const resp = await fetch(
      `${sb.url}/rest/v1/discord_hls_segments?seg_index=eq.0&select=file_name,quality,cdn_url&limit=2000`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return [];
    const rows = await resp.json();
    const byFile = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || !r.file_name || !/^https?:\/\//i.test(String(r.cdn_url || ''))) continue;
      const q = Number(r.quality) || 9999;
      if (!byFile.has(r.file_name) || q < byFile.get(r.file_name)) byFile.set(r.file_name, q);
    }
    return [...byFile.entries()].map(([name, quality]) => ({ name, quality }));
  } catch {
    return [];
  }
}

async function backfillOne(fileName, quality, discordStorage) {
  const segs = (await discordHlsStore.listDiscordHlsSegments(fileName, quality))
    .filter(s => s && /^https?:\/\//i.test(String(s.cdn_url || '')));
  if (!segs.length) return false;

  const totalDur = segs.reduce((a, s) => a + (Number(s.duration_sec) || 0), 0);
  const count = Math.min(MAX_TILES, segs.length);
  const picks = [];
  for (let i = 0; i < count; i += 1) {
    const idx = count === 1 ? 0 : Math.min(segs.length - 1, Math.round((i / (count - 1)) * (segs.length - 1)));
    picks.push(segs[idx]);
  }

  const dir = await mkdtemp('mwp-hlssb-auto-');
  try {
    const tilePaths = new Array(picks.length).fill(null);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(3, picks.length) }, async () => {
      while (cursor < picks.length) {
        const i = cursor++;
        const url = await resolveSegUrl(picks[i], discordStorage);
        if (!url) continue;
        const out = path.join(dir, `t_${String(i).padStart(2, '0')}.jpg`);
        const vf = `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2:color=black`;
        try {
          await runFfmpeg(['-ss', '0.5', '-i', url, '-frames:v', '1', '-vf', vf, '-q:v', '4', '-y', out]);
          const st = await fsp.stat(out).catch(() => null);
          if (st && st.size > 0) tilePaths[i] = out;
        } catch {
          try {
            await runFfmpeg(['-i', url, '-frames:v', '1', '-vf', vf, '-q:v', '4', '-y', out]);
            const st = await fsp.stat(out).catch(() => null);
            if (st && st.size > 0) tilePaths[i] = out;
          } catch { /* skip single tile */ }
        }
      }
    });
    await Promise.all(workers);

    const good = tilePaths.filter(Boolean);
    if (!good.length) return false;

    const seqDir = path.join(dir, 'seq');
    await fsp.mkdir(seqDir, { recursive: true });
    for (let i = 0; i < good.length; i += 1) {
      await fsp.copyFile(good[i], path.join(seqDir, `f_${String(i).padStart(2, '0')}.jpg`));
    }
    const sheetPath = path.join(dir, 'sheet_0.jpg');
    await runFfmpeg([
      '-framerate', '1',
      '-i', path.join(seqDir, 'f_%02d.jpg'),
      '-vf', `tile=${COLS}x${ROWS}`,
      '-frames:v', '1',
      '-q:v', '4',
      '-y', sheetPath,
    ]);
    const buf = await fsp.readFile(sheetPath);
    if (!buf.length) return false;

    await deleteMockRows(fileName);
    const meta = {
      name: fileName,
      cols: COLS,
      rows: ROWS,
      count: good.length,
      tileW: TILE_W,
      tileH: TILE_H,
      duration: totalDur,
      interval: good.length > 0 ? totalDur / good.length : 0,
      version: Date.now().toString(36),
    };
    const res = await storyboardDiscord.saveSheetsToDiscord({
      fileName,
      meta,
      sheetBuffers: [buf],
      discordStorage,
    });
    return res.saved > 0;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runSweep({ batch = DEFAULT_BATCH } = {}) {
  if (running || process.env.DISCORD_STORYBOARDS === '0') return 0;
  const discordStorage = getDiscordStorage();
  if (!discordStorage) return 0;
  running = true;
  statsState.lastRunAt = Date.now();
  let done = 0;
  try {
    const [hlsFiles, backed] = await Promise.all([
      listHlsFileNames(),
      storyboardDiscord.listBackedFileNames(),
    ]);
    const now = Date.now();
    const missing = hlsFiles.filter(f => {
      if (backed.has(f.name)) return false;
      const failTs = failedAt.get(f.name);
      return !(failTs && now - failTs < FAILURE_TTL_MS);
    });
    statsState.lastFound = missing.length;
    if (!missing.length) return 0;

    const slice = missing.slice(0, batch);
    for (const item of slice) {
      try {
        const ok = await backfillOne(item.name, item.quality, discordStorage);
        if (ok) {
          done += 1;
          statsState.generated += 1;
          failedAt.delete(item.name);
          console.log(`[storyboard-hls-backfill] generated storyboard for ${item.name} (${item.quality}p)`);
        } else {
          statsState.failed += 1;
          failedAt.set(item.name, Date.now());
        }
      } catch (err) {
        statsState.failed += 1;
        failedAt.set(item.name, Date.now());
        console.warn(`[storyboard-hls-backfill] ${item.name} failed: ${err.message}`);
      }
    }
    return done;
  } finally {
    running = false;
  }
}

function start({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  if (timer || process.env.DISCORD_STORYBOARDS === '0') return;
  initialTimer = setTimeout(() => {
    runSweep().catch(() => {});
  }, 90_000);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();
  timer = setInterval(() => {
    runSweep().catch(() => {});
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
}

function stop() {
  if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
}

function stats() {
  return { ...statsState, running };
}

module.exports = { runSweep, start, stop, stats, listHlsFileNames };
