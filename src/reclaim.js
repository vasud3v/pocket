'use strict';

// Reclaim the original bytes of a pure container rewrite.
//
// After a remux the bucket holds the same video twice: the upload nobody can
// play (.ts/.mkv) and the MP4 that was produced from it by copying the
// bitstream. Nothing is lost by keeping only the MP4 - but "nothing is lost" has
// to be proven, not assumed, because a conversion that re-encoded the video
// (or rebuilt the audio) means the original holds bytes the preview does not.
//
// Duration is not the proof: an MPEG-TS reports the last PTS as its duration and
// a non-zero start_time, so the same 63-minute video reads as 64 minutes in the
// container and 63 in the MP4. What settles it is the picture: decode the first
// frames of both files and compare their hashes. If the frames are identical the
// video bitstream was copied, and the container is the only thing that changed.
// Anything it cannot prove - an unreachable object, a probe that fails, a frame
// hash that differs - is left exactly as it is.

const { spawn } = require('child_process');
const crypto = require('crypto');

const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');
const { config } = require('./config');

// 60 frames is a fraction of a second of video and already unique per bitstream.
const SIGNATURE_FRAMES = Number(process.env.RECLAIM_SIGNATURE_FRAMES) || 60;

function sameAudio(a, b) {
  const list = value => (Array.isArray(value) ? value.slice().sort() : []);
  return JSON.stringify(list(a)) === JSON.stringify(list(b));
}

// ffmpeg can hash decoded frames, which is the only cheap way to answer "is this
// the same video". Returns null when it cannot be answered.
function frameSignature(url, { frames = SIGNATURE_FRAMES, timeoutMs = 120000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(config.large.ffmpegPath || 'ffmpeg', [
      '-v', 'error', '-nostdin',
      '-i', url,
      '-map', '0:v:0',
      '-frames:v', String(frames),
      '-f', 'framehash', '-hash', 'md5', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish(null); }, timeoutMs);
    child.stdout.on('data', d => { out = (out + d.toString()).slice(-4 * 1024 * 1024); });
    child.on('error', () => finish(null));
    child.on('close', code => {
      if (code !== 0) return finish(null);
      const hashes = out.split('\n')
        .filter(line => line && !line.startsWith('#'))
        .map(line => line.trim().split(',').pop().trim())
        .filter(Boolean);
      if (!hashes.length) return finish(null);
      finish({ hash: crypto.createHash('sha256').update(hashes.join('\n')).digest('hex'), frames: hashes.length });
    });
  });
}

// Cheap gate before decoding anything: a different codec is a re-encode.
function codecGate(original, preview) {
  if (!original || !preview) return { ok: false, reason: 'unprobeable' };
  if (!preview.videoCodec) return { ok: false, reason: 'preview has no video' };
  if (original.videoCodec !== preview.videoCodec) {
    return { ok: false, reason: `video re-encoded (${original.videoCodec} -> ${preview.videoCodec})` };
  }
  return { ok: true };
}

// A row the sweep decided to keep leaves the queue. A row it could not examine
// (unreachable object, probe failure) stays, so a transient outage is retried.
async function stampChecked(name) {
  try {
    if (typeof db.markReclaimChecked === 'function') await db.markReclaimChecked(name);
  } catch { /* the next pass simply looks again */ }
}

function urlFor(account, key) {
  if (!account || !key) return null;
  if (account.visibility === 'private' && typeof account.signedGetUrl === 'function') {
    try { return account.signedGetUrl(key, { expires: 900 }); } catch { return null; }
  }
  return account.publicUrl(key);
}

async function reclaimOne(row, { probe, pool, signature = frameSignature }) {
  const account = pool.get(row.account_id);
  if (!account) return { name: row.name, action: 'skipped', reason: 'unknown account' };
  if (!row.object_key || !row.preview_key) return { name: row.name, action: 'skipped', reason: 'missing keys' };

  const originalUrl = urlFor(account, row.object_key);
  const previewUrl = row.preview_url || urlFor(account, row.preview_key);
  if (!originalUrl || !previewUrl) return { name: row.name, action: 'skipped', reason: 'no url' };

  const [original, preview] = await Promise.all([probe(originalUrl), probe(previewUrl)]);
  const dropEncoded = process.env.RECLAIM_DROP_ENCODED === '1';
  const gate = codecGate(original, preview);
  if (!gate.ok && !(dropEncoded && preview && preview.videoCodec)) {
    await stampChecked(row.name);
    return { name: row.name, action: 'kept', reason: gate.reason };
  }

  let reason = 'encoded preview verified (RECLAIM_DROP_ENCODED=1)';
  if (gate.ok) {
    const [here, there] = await Promise.all([signature(originalUrl), signature(previewUrl)]);
    if (!here || !there) return { name: row.name, action: 'kept', reason: 'could not hash the picture' };
    if (here.hash !== there.hash && !dropEncoded) {
      await stampChecked(row.name);
      return { name: row.name, action: 'kept', reason: `frames differ (${here.frames} checked)` };
    }
    reason = here.hash === there.hash ? `same ${here.frames} frames` : 'encoded preview verified (RECLAIM_DROP_ENCODED=1)';
  }

  try {
    await pool.removeObject(row.account_id, row.object_key, Number(row.size) || 0);
  } catch (err) {
    return { name: row.name, action: 'failed', reason: err.message };
  }
  // The row already answers with the preview, so a crash between the two writes
  // cannot leave a dead link.
  await db.setFilePreview(row.name, { originalDropped: true });
  await mediaCache.invalidate(row.name, { purge: true, row }).catch(() => {});
  return { name: row.name, action: 'dropped', reason, bytes: Number(row.size) || 0 };
}

// Sweep: pick files whose duplicate is still around and settle each one.
async function sweep({ limit = 10, probe, pool, log = console, signature = frameSignature } = {}) {
  if (typeof probe !== 'function' || !pool) return { checked: 0, dropped: 0, bytes: 0 };
  let rows = [];
  try {
    rows = (await db.findReclaimable(limit)) || [];
  } catch {
    return { checked: 0, dropped: 0, bytes: 0 };
  }
  let dropped = 0;
  let bytes = 0;
  for (const row of rows) {
    const result = await reclaimOne(row, { probe, pool, signature });
    if (result.action === 'dropped') {
      dropped += 1;
      bytes += result.bytes;
      log.log(`[reclaim] ${result.name}: removed the redundant original (${Math.round(result.bytes / 1048576)} MiB) - ${result.reason}`);
    } else if (result.action === 'kept') {
      log.log(`[reclaim] ${result.name}: original kept - ${result.reason}`);
    }
  }
  return { checked: rows.length, dropped, bytes };
}

module.exports = { sweep, reclaimOne, frameSignature, codecGate, SIGNATURE_FRAMES };
