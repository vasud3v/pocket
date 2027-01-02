'use strict';

// Backfill REAL Discord-backed storyboard sprite sheets for videos that only
// exist as Discord HLS segments — WITHOUT downloading the full video!
//
// For each video it:
//   1. Reads the segment list from Supabase `discord_hls_segments` (lowest quality first).
//   2. Picks up to 25 evenly spaced segments across the timeline.
//   3. Extracts 1 frame (256x144) from each segment directly over HTTPS via ffmpeg.
//   4. Stitches the frames into a 5x5 sheet_0.jpg.
//   5. Deletes any stale /__mock_cdn/ rows for that video and uploads the real sheet to Discord.
//
// Usage:
//   node scripts/backfill-hls-storyboards.js 23dcd4f3.ts db732a40.ts ...

require('../bootstrap');
require('../src/loadEnv').load();

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('../src/config');
const { mkdtemp } = require('../src/tmp');
const discordHlsStore = require('../src/discordHlsStore');
const storyboardDiscord = require('../src/storyboardDiscord');

const COLS = 5;
const ROWS = 5;
const MAX_TILES = COLS * ROWS;
const TILE_W = 256;
const TILE_H = 144;

function runFfmpeg(args, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    const child = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('ffmpeg timeout'));
    }, timeoutMs);
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-240)}`));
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

function getDiscordStorage() {
  try {
    const shared = require('../src/storage').getStorage();
    if (shared && shared.discord && typeof shared.discord.upload === 'function') return shared.discord;
  } catch { /* fallback */ }
  const { DiscordStorage } = require('../src/storage/discord');
  return new DiscordStorage(config);
}

async function deleteMockRows(fileName) {
  const sbUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const sbKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!sbUrl || !sbKey) return;
  await fetch(
    `${sbUrl}/rest/v1/video_storyboards?file_name=eq.${encodeURIComponent(fileName)}&cdn_url=like.${encodeURIComponent('/__mock_cdn/%')}`,
    {
      method: 'DELETE',
      headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'User-Agent': 'curl/8.5.0' },
    },
  ).catch(() => {});
}

async function processVideo(fileName, discordStorage) {
  const sbUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const sbKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  const qResp = await fetch(
    `${sbUrl}/rest/v1/discord_hls_segments?file_name=eq.${encodeURIComponent(fileName)}&select=quality&limit=200`,
    { headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'User-Agent': 'curl/8.5.0' } },
  );
  if (!qResp.ok) throw new Error(`HTTP ${qResp.status} listing qualities`);
  const qRows = await qResp.json();
  const qualities = [...new Set((Array.isArray(qRows) ? qRows : []).map(r => Number(r.quality) || 0).filter(Boolean))].sort((a, b) => a - b);
  if (!qualities.length) {
    console.log(`[hls-sb] ${fileName}: no Discord HLS segments found`);
    return false;
  }
  const quality = qualities[0];
  const segs = (await discordHlsStore.listDiscordHlsSegments(fileName, quality))
    .filter(s => s && /^https?:\/\//i.test(String(s.cdn_url || '')));
  if (!segs.length) {
    console.log(`[hls-sb] ${fileName}: no valid segment URLs for ${quality}p`);
    return false;
  }

  const totalDur = segs.reduce((a, s) => a + (Number(s.duration_sec) || 0), 0);
  const count = Math.min(MAX_TILES, segs.length);
  const picks = [];
  for (let i = 0; i < count; i += 1) {
    const idx = count === 1 ? 0 : Math.min(segs.length - 1, Math.round((i / (count - 1)) * (segs.length - 1)));
    picks.push(segs[idx]);
  }

  const dir = await mkdtemp('mwp-hlssb-');
  try {
    console.log(`[hls-sb] ${fileName}: extracting ${picks.length} frames from ${quality}p segments (${segs.length} total, ~${Math.round(totalDur)}s)`);
    const tilePaths = new Array(picks.length).fill(null);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, picks.length) }, async () => {
      while (cursor < picks.length) {
        const i = cursor++;
        const seg = picks[i];
        const url = await resolveSegUrl(seg, discordStorage);
        if (!url) continue;
        const out = path.join(dir, `t_${String(i).padStart(2, '0')}.jpg`);
        try {
          await runFfmpeg([
            '-ss', '0.5',
            '-i', url,
            '-frames:v', '1',
            '-vf', `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2:color=black`,
            '-q:v', '4',
            '-y', out,
          ]);
          const st = await fsp.stat(out).catch(() => null);
          if (st && st.size > 0) tilePaths[i] = out;
        } catch {
          // Retry at 0s if segment is very short
          try {
            await runFfmpeg([
              '-i', url,
              '-frames:v', '1',
              '-vf', `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2:color=black`,
              '-q:v', '4',
              '-y', out,
            ]);
            const st = await fsp.stat(out).catch(() => null);
            if (st && st.size > 0) tilePaths[i] = out;
          } catch { /* skip single tile */ }
        }
      }
    });
    await Promise.all(workers);

    const good = tilePaths.filter(Boolean);
    if (!good.length) {
      console.log(`[hls-sb] ${fileName}: failed to extract any frames`);
      return false;
    }

    // Rename sequentially so ffmpeg image2 sequence reads every extracted frame cleanly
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
    if (!buf.length) throw new Error('empty sheet_0.jpg');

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
    console.log(`[hls-sb] ${fileName}: DONE (${good.length} tiles, ${Math.round(buf.length / 1024)} KiB, saved=${res.saved})`);
    return res.saved > 0;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const names = process.argv.slice(2).filter(a => a && !a.startsWith('-'));
  if (!names.length) {
    console.error('Usage: node scripts/backfill-hls-storyboards.js <file1> [file2 ...]');
    process.exit(1);
  }
  const discordStorage = getDiscordStorage();
  let ok = 0;
  for (const name of names) {
    try {
      if (await processVideo(name, discordStorage)) ok += 1;
    } catch (err) {
      console.error(`[hls-sb] ${name}: ERROR ${err.message}`);
    }
  }
  console.log(`[hls-sb] finished: ${ok}/${names.length} uploaded`);
}

main()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('[hls-sb] fatal:', err.message);
    process.exit(1);
  });
