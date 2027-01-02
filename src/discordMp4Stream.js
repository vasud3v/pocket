'use strict';

// On-the-fly Discord HLS -> fragmented MP4 stream remuxer.
// Keeps permanent /files/:name?download=1 links working forever after HF
// objects are deleted, with zero HF storage and ~20 MiB peak RAM/disk.

const { spawn } = require('child_process');
const { config } = require('./config');
const discordHlsStore = require('./discordHlsStore');

const MAX_ACTIVE_REMUX = Math.max(1, Number(process.env.DISCORD_REMUX_CONCURRENCY) || 4);
const MAX_PER_IP = Math.max(1, Number(process.env.DISCORD_REMUX_PER_IP) || 3);
const PREFETCH_CONCURRENCY = 3;

const stats = {
  active: 0,
  completed: 0,
  aborted: 0,
  failed: 0,
  rejectedBusy: 0,
};
const ipCounts = new Map();

function streamStats() {
  return { ...stats, maxActive: MAX_ACTIVE_REMUX };
}

function tryAcquireSlot(ip) {
  if (stats.active >= MAX_ACTIVE_REMUX) {
    stats.rejectedBusy += 1;
    return { ok: false, reason: 'server_busy' };
  }
  const key = String(ip || 'unknown');
  const cur = ipCounts.get(key) || 0;
  if (cur >= MAX_PER_IP) {
    stats.rejectedBusy += 1;
    return { ok: false, reason: 'ip_busy' };
  }
  stats.active += 1;
  ipCounts.set(key, cur + 1);
  let released = false;
  return {
    ok: true,
    release() {
      if (released) return;
      released = true;
      stats.active = Math.max(0, stats.active - 1);
      const next = (ipCounts.get(key) || 1) - 1;
      if (next <= 0) ipCounts.delete(key);
      else ipCounts.set(key, next);
    },
  };
}

async function resolveSegmentUrl(seg, storage, forceRefresh = false) {
  if (!forceRefresh && seg.cdn_url && Number(seg.cdn_expires_at) > Date.now() + 5 * 60 * 1000) {
    return seg.cdn_url;
  }
  if (!storage || typeof storage.resolve !== 'function') return seg.cdn_url || null;
  const fresh = await storage.resolve({
    storage: 'discord',
    bot_id: seg.bot_id,
    channel_id: seg.channel_id,
    message_id: seg.message_id,
    attachment_id: seg.attachment_id,
  });
  if (fresh) {
    let nextExp = Date.now() + 20 * 3600 * 1000;
    try {
      const { expiryFromUrl } = require('./storage/discord');
      const parsed = Number(expiryFromUrl(fresh));
      if (Number.isFinite(parsed) && parsed > Date.now()) nextExp = parsed;
    } catch { /* fallback */ }
    discordHlsStore.updateDiscordHlsSegment(seg.id, { cdn_url: fresh, cdn_expires_at: nextExp }).catch(() => {});
  }
  return fresh || seg.cdn_url || null;
}

async function fetchSegmentBytes(seg, storage, signal) {
  let forceRefresh = false;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal.aborted) throw new Error('aborted');
    const url = await resolveSegmentUrl(seg, storage, forceRefresh);
    if (!url) throw new Error(`missing URL for seg ${seg.seg_index}`);
    try {
      const res = await fetch(url, { signal });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      lastErr = new Error(`seg ${seg.seg_index} HTTP ${res.status}`);
      if (res.status === 403 || res.status === 404) forceRefresh = true;
    } catch (err) {
      if (signal.aborted) throw err;
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
  }
  throw lastErr || new Error(`seg ${seg.seg_index} failed`);
}

async function streamDiscordHlsAsMp4({
  req,
  res,
  fileName,
  quality,
  savedName,
  storage,
  asAttachment = true,
}) {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const slot = tryAcquireSlot(ip);
  if (!slot.ok) {
    res.setHeader('Retry-After', '10');
    return res.status(503).type('text/plain').send('Too many active video downloads. Please retry in a few seconds.');
  }

  const ac = new AbortController();
  let child = null;
  let aborted = false;

  const onClose = () => {
    aborted = true;
    ac.abort();
    if (child && !child.killed) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  };
  req.once('close', onClose);
  res.once('close', onClose);

  try {
    const segs = await discordHlsStore.listDiscordHlsSegments(fileName, quality);
    if (!Array.isArray(segs) || !segs.length) {
      if (!res.headersSent) res.status(404).type('text/plain').send('Discord HLS segments not found.');
      return;
    }

    const ffmpegBin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    child = spawn(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-fflags', '+discardcorrupt', '-ignore_unknown',
      '-f', 'mpegts', '-i', 'pipe:0',
      '-c', 'copy',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    const safeOut = String(savedName || `${fileName}.mp4`).replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Accept-Ranges', 'none');
    res.setHeader('Cache-Control', 'private, no-store');
    if (asAttachment) {
      res.setHeader('Content-Disposition', `attachment; filename="${safeOut}"; filename*=UTF-8''${encodeURIComponent(safeOut)}`);
    }

    child.stdout.pipe(res);
    child.stdin.on('error', () => { /* expected on client abort */ });
    child.stderr.on('data', () => { /* suppress verbose mux logs */ });

    const childDone = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => (code === 0 || aborted ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    });

    // Bounded sliding-window prefetch so memory stays ~15-25 MiB even on 8 GiB files.
    let nextFeed = 0;
    const inflight = new Map();
    const fill = () => {
      while (!aborted && inflight.size < PREFETCH_CONCURRENCY && nextFeed + inflight.size < segs.length) {
        const idx = nextFeed + inflight.size;
        const p = fetchSegmentBytes(segs[idx], storage, ac.signal);
        // Attach a rejection handler immediately so aborts on queued prefetches
        // never trigger Node 24's fatal unhandledRejection crash.
        p.catch(() => {});
        inflight.set(idx, p);
      }
    };

    fill();
    while (nextFeed < segs.length && !aborted) {
      const p = inflight.get(nextFeed);
      const buf = await p;
      inflight.delete(nextFeed);
      nextFeed += 1;
      fill();
      if (aborted) break;
      if (!child.stdin.write(buf)) {
        await new Promise(resolve => {
          child.stdin.once('drain', resolve);
          child.once('close', resolve);
        });
      }
    }
    inflight.clear();
    if (!aborted) child.stdin.end();
    await childDone;
    if (aborted) stats.aborted += 1;
    else stats.completed += 1;
  } catch (err) {
    if (aborted) stats.aborted += 1;
    else {
      stats.failed += 1;
      console.warn(`[discord-mp4-stream] failed for ${fileName} (${quality}p): ${err.message}`);
    }
    if (!res.headersSent) res.status(502).type('text/plain').send('Stream temporarily unavailable.');
    else if (!res.writableEnded) res.end();
  } finally {
    req.removeListener('close', onClose);
    res.removeListener('close', onClose);
    if (child && !child.killed) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    slot.release();
  }
}

module.exports = {
  MAX_ACTIVE_REMUX,
  streamStats,
  tryAcquireSlot,
  streamDiscordHlsAsMp4,
};
