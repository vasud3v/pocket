#!/usr/bin/env node
'use strict';

// One-shot / resumable migration: moves already-converted HF videos
// (preview_status = 'ready') to Discord HLS with ZERO re-encoding:
//   1. Downloads each existing MP4 rung (preview_renditions or preview_key).
//   2. Segments via ffmpeg -c copy (10s -> 5s -> 3s if > 18 MiB).
//   3. Uploads every segment to Discord via hlsDiscordPackager.
//   4. Verifies every segment is saved in discord_hls_segments with message_id.
//   5. Updates files.preview_renditions with hls.provider = 'discord'.
//   6. ONLY when verified AND --drop-hf is passed, removes HF objects and
//      marks original_dropped = true.
//
// Usage:
//   node scripts/migrate-hf-to-discord-hls.js --dry-run
//   node scripts/migrate-hf-to-discord-hls.js --limit 5
//   node scripts/migrate-hf-to-discord-hls.js --name 23dcd4f3.ts --drop-hf
//   node scripts/migrate-hf-to-discord-hls.js --drop-hf

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { config } = require('../src/config');
const derivative = require('../src/derivative');
const { getStorage } = require('../src/storage');
const { packageAndUploadToDiscord } = require('../src/hlsDiscordPackager');

function parseArgs(argv) {
  const out = { dryRun: false, dropHf: false, limit: 0, name: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--drop-hf') out.dropHf = true;
    else if (a === '--limit') out.limit = Number(argv[++i]) || 0;
    else if (a === '--name') out.name = String(argv[++i] || '').trim() || null;
  }
  return out;
}

function parseRenditions(row) {
  if (!row) return [];
  if (Array.isArray(row.preview_renditions)) return row.preview_renditions;
  if (typeof row.preview_renditions === 'string' && row.preview_renditions) {
    try {
      const parsed = JSON.parse(row.preview_renditions);
      return Array.isArray(parsed) ? parsed : [];
    } catch { /* ignore */ }
  }
  return [];
}

function sbConfig() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  return { url, key };
}

async function sbGet(sb, queryPath, retries = 8) {
  for (let i = 0; i < retries; i++) {
    const res = await fetch(`${sb.url}/rest/v1/${queryPath}`, {
      headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' },
    });
    if (res.ok) return res.json();
    if ((res.status === 502 || res.status === 503 || res.status === 530 || res.status === 429) && i < retries - 1) {
      const waitMs = Math.min(30000, 5000 * (i + 1));
      console.warn(`[migrate] Supabase GET ${res.status}, retrying in ${waitMs / 1000}s (${i + 1}/${retries})...`);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(`Supabase GET ${queryPath} failed (${res.status})`);
  }
}

async function sbPatch(sb, queryPath, body, retries = 6) {
  for (let i = 0; i < retries; i++) {
    const res = await fetch(`${sb.url}/rest/v1/${queryPath}`, {
      method: 'PATCH',
      headers: {
        apikey: sb.key,
        Authorization: `Bearer ${sb.key}`,
        'Content-Type': 'application/json',
        'User-Agent': 'curl/8.5.0',
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return;
    if ((res.status === 502 || res.status === 503 || res.status === 530 || res.status === 429) && i < retries - 1) {
      const waitMs = Math.min(30000, 5000 * (i + 1));
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }
    const t = await res.text().catch(() => '');
    throw new Error(`Supabase PATCH ${queryPath} failed (${res.status}): ${t.slice(0, 200)}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sb = sbConfig();
  const pool = getStorage().hfPool();
  if (!pool || !pool.accounts || !pool.accounts.length) {
    throw new Error('No HF accounts configured (HF_ACCOUNTS).');
  }

const { tmpRoot } = require('../src/tmp');
const COOLDOWN_PATH = path.join(tmpRoot(), 'mwp-migrate-cooldown.json');
const LOCK_DIR = path.join(tmpRoot(), 'mwp-migrate-locks');
const COOLDOWN_MS = 60 * 60 * 1000; // skip a failing file for 1h so it never blocks the queue
const LOCK_STALE_MS = 30 * 60 * 1000;

function tryLockVideo(name) {
  try {
    fs.mkdirSync(LOCK_DIR, { recursive: true });
    const lockFile = path.join(LOCK_DIR, `${String(name).replace(/[^a-zA-Z0-9._-]/g, '_')}.lock`);
    if (fs.existsSync(lockFile)) {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) return null;
      fs.rmSync(lockFile, { force: true });
    }
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return lockFile;
  } catch {
    return null;
  }
}

function unlockVideo(lockFile) {
  if (!lockFile) return;
  try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ }
}

function loadCooldown() {
  try {
    const raw = JSON.parse(fs.readFileSync(COOLDOWN_PATH, 'utf8'));
    const now = Date.now();
    const clean = {};
    for (const [k, until] of Object.entries(raw || {})) {
      if (Number(until) > now) clean[k] = Number(until);
    }
    return clean;
  } catch {
    return {};
  }
}

function saveCooldown(map) {
  try { fs.writeFileSync(COOLDOWN_PATH, JSON.stringify(map)); } catch { /* ignore */ }
}

function isAlreadyOnDiscord(row) {
    const rends = parseRenditions(row);
    return rends.some(r => r && r.hls && r.hls.provider === 'discord');
  }

  let rows;
  if (args.name) {
    rows = await sbGet(sb, `files?select=*&name=eq.${encodeURIComponent(args.name)}&limit=1`);
  } else {
    rows = await sbGet(
      sb,
      'files?select=*&storage=eq.hf&preview_status=eq.ready&order=size.asc&limit=500',
    );
  }

  const cooldown = args.name ? {} : loadCooldown();

  // Determine completion from files.preview_renditions (hls.provider === 'discord'),
  // NOT from discord_hls_segments presence: PostgREST caps GET at 1000 rows AND
  // a single partial segment from a failed run would otherwise permanently skip
  // resuming that video (existing segments are reused idempotently on resume).
  function isVideoLocked(name) {
    try {
      const lockFile = path.join(LOCK_DIR, `${String(name).replace(/[^a-zA-Z0-9._-]/g, '_')}.lock`);
      if (!fs.existsSync(lockFile)) return false;
      return (Date.now() - fs.statSync(lockFile).mtimeMs) < LOCK_STALE_MS;
    } catch {
      return false;
    }
  }

  const targets = (rows || []).filter(r => {
    if (!r || !r.name || !r.account_id) return false;
    if (!args.name && isAlreadyOnDiscord(r)) return false;
    if (!args.name && cooldown[r.name]) return false;
    if (!args.name && isVideoLocked(r.name)) return false;
    return Boolean(r.preview_key || parseRenditions(r).length);
  });
  const selected = args.limit > 0 ? targets.slice(0, args.limit) : targets;
  console.log(`[migrate] found ${targets.length} ready HF video(s) not yet in Discord HLS; processing ${selected.length}`);

  if (args.dryRun) {
    for (const r of selected) {
      const rends = parseRenditions(r);
      console.log(`  DRY-RUN ${r.name} | orig=${((Number(r.size) || 0) / 1048576).toFixed(1)} MiB | renditions=${rends.length || 1} | dropOrig=${Boolean(r.original_dropped)}`);
    }
    return;
  }

  let ok = 0;
  let failed = 0;
  for (const row of selected) {
    const lockFile = tryLockVideo(row.name);
    if (!lockFile) {
      console.log(`[migrate] skipping ${row.name}: locked by another parallel worker`);
      continue;
    }
    const account = pool.get(row.account_id);
    if (!account) {
      console.warn(`[migrate] skipping ${row.name}: unknown HF account ${row.account_id}`);
      if (!args.name) {
        cooldown[row.name] = Date.now() + COOLDOWN_MS;
        saveCooldown(cooldown);
      }
      unlockVideo(lockFile);
      failed += 1;
      continue;
    }
    const dir = await fsp.mkdtemp(path.join(tmpRoot(), 'mwp-dhsmig-'));
    try {
      let rends = parseRenditions(row).filter(r => r && r.key && !r.codec);
      if (!rends.length && row.preview_key) {
        rends = [{ height: 720, key: row.preview_key, mime: row.preview_mime || 'video/mp4', size: Number(row.preview_size) || 0 }];
      }
      if (!rends.length) {
        throw new Error('no playable non-codec MP4 rendition found');
      }
      const locals = new Map();
      for (const r of rends) {
        const dest = path.join(dir, `rung-${r.height || 0}.mp4`);
        await derivative.download(account, r.key, dest);
        locals.set(r.key, dest);
      }
      const probe = await derivative.probeMedia(locals.get(rends[0].key)).catch(() => null);
      for (let i = 0; i < rends.length; i++) {
        if (!(Number(rends[i].height) > 0)) {
          const p = i === 0 ? probe : await derivative.probeMedia(locals.get(rends[i].key)).catch(() => null);
          const inferred = Number(p && p.height) > 0 ? Math.round(Number(p.height)) : 720;
          console.log(`[migrate] ${row.name} rung[${i}] had height=0; using probed/fallback ${inferred}p`);
          rends[i].height = inferred;
        }
      }
      console.log(`[migrate] packaging ${row.name} (${rends.length} rung(s)) -> Discord HLS...`);
      const res = await packageAndUploadToDiscord({
        fileName: row.name,
        renditions: rends,
        locals,
        dir,
        probe,
      });
      if (!res || !res.verified) {
        throw new Error(`Discord HLS verification failed (${res && res.reason || 'incomplete'})`);
      }

      await sbPatch(sb, `files?name=eq.${encodeURIComponent(row.name)}`, {
        preview_renditions: JSON.stringify(rends),
      });
      console.log(`[migrate] OK ${row.name} -> ${res.masterPath} (${res.qualities.map(q => `${q.quality}p:${q.count}`).join(', ')})`);

      // Best-effort embedded subtitle extraction while the downloaded MP4 is on disk
      // (instant, zero ASR blocking so HF migration stays fast). ASR runs in the
      // dedicated parallel subtitle worker loop.
      if (process.env.SUBTITLE_AUTO !== '0') {
        try {
          const firstLocal = locals.values().next().value;
          if (firstLocal) {
            await require('../src/subtitles/worker').processLocalVideo(row.name, firstLocal, {
              allowAsr: false,
            });
          }
        } catch (subErr) {
          console.warn(`[migrate] subtitles skipped for ${row.name}: ${subErr.message}`);
        }
      }

      if (args.dropHf) {
        // Pre-flight check: verify first and last Discord segments are live (HEAD 200)
        // before deleting ANY Hugging Face object.
        const firstQ = res.qualities && res.qualities[0] ? Number(res.qualities[0].quality) : 0;
        if (firstQ > 0) {
          const dStore = require('../src/discordHlsStore');
          const segRows = await dStore.listDiscordHlsSegments(row.name, firstQ);
          if (!segRows || !segRows.length) {
            throw new Error(`refusing HF delete for ${row.name}: 0 Discord segments found`);
          }
          const checkSegs = segRows.length > 1 ? [segRows[0], segRows[segRows.length - 1]] : [segRows[0]];
          for (const seg of checkSegs) {
            if (!seg.cdn_url) continue;
            const headRes = await fetch(seg.cdn_url, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
            const cl = Number(headRes.headers.get('content-length') || 0);
            if (!headRes.ok || (headRes.headers.has('content-length') && cl <= 0)) {
              throw new Error(`refusing HF delete for ${row.name}: Discord seg ${seg.seg_index} HEAD failed (${headRes.status}, len=${cl})`);
            }
          }
        }
        // Grace window so any in-flight hub cache reads see the updated Discord metadata
        // before the HF objects disappear.
        await new Promise(r => setTimeout(r, 10_000));
        const keysToDrop = new Set();
        for (const r of rends) if (r.key) keysToDrop.add(r.key);
        if (row.preview_key) keysToDrop.add(row.preview_key);
        if (row.object_key && !row.original_dropped) keysToDrop.add(row.object_key);
        for (const k of keysToDrop) {
          try {
            await pool.removeObject(row.account_id, k, 0);
            console.log(`[migrate] deleted HF object ${k}`);
          } catch (rmErr) {
            console.warn(`[migrate] HF delete failed for ${k}: ${rmErr.message}`);
          }
        }
        await sbPatch(sb, `files?name=eq.${encodeURIComponent(row.name)}`, {
          original_dropped: true,
        });
      }
      if (cooldown[row.name]) {
        delete cooldown[row.name];
        saveCooldown(cooldown);
      }
      ok += 1;
    } catch (err) {
      failed += 1;
      console.error(`[migrate] FAILED ${row.name}: ${err.message}`);
      if (!args.name) {
        cooldown[row.name] = Date.now() + COOLDOWN_MS;
        saveCooldown(cooldown);
        console.warn(`[migrate] cooled down ${row.name} for 60m so other videos continue migrating`);
      }
    } finally {
      unlockVideo(lockFile);
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  console.log(`[migrate] finished: ok=${ok}, failed=${failed}`);
  if (failed > 0 && ok === 0) process.exit(1);
}

main().catch(err => {
  console.error('[migrate] fatal:', err.message);
  process.exit(1);
});
