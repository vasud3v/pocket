'use strict';

// Live Pipeline Status API & manual lossless A/V shift trigger.
// Strictly owner/admin-authenticated for private/mutating endpoints.

const express = require('express');
const db = require('./dbAdapter');
const avSync = require('./avSync');
const { config } = require('./config');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

let statusCache = { at: 0, data: null };
const STATUS_CACHE_MS = 10_000;

async function fetchSupabaseSummary() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key) return null;
  const hdr = { apikey: key, Authorization: `Bearer ${key}`, 'User-Agent': 'curl/8.5.0' };
  const safeGet = async (p) => {
    try {
      const r = await fetch(`${url}/rest/v1/${p}`, { headers: hdr });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  };
  const [jobs, segs, subs, hfFiles] = await Promise.all([
    safeGet('conversion_jobs?select=name,state,attempts,last_error,updated_at&order=updated_at.desc&limit=12'),
    safeGet('discord_hls_segments?select=file_name,size_bytes&limit=1000'),
    safeGet('video_subtitles?select=status&limit=500'),
    safeGet('files?storage=eq.hf&select=size,original_dropped&limit=1000'),
  ]);

  let hfDropped = 0;
  let hfDroppedBytes = 0;
  let hfLeft = 0;
  let hfLeftBytes = 0;
  if (Array.isArray(hfFiles)) {
    for (const f of hfFiles) {
      const sz = Number(f.size) || 0;
      if (f.original_dropped) { hfDropped += 1; hfDroppedBytes += sz; }
      else { hfLeft += 1; hfLeftBytes += sz; }
    }
  }

  const byFile = new Set();
  let segBytes = 0;
  let segCount = 0;
  if (Array.isArray(segs)) {
    for (const s of segs) {
      byFile.add(s.file_name);
      segBytes += Number(s.size_bytes) || 0;
      segCount += 1;
    }
  }
  const subCounts = { ready: 0, pending: 0, running: 0, failed: 0 };
  if (Array.isArray(subs)) {
    for (const s of subs) {
      if (subCounts[s.status] !== undefined) subCounts[s.status] += 1;
    }
  }
  return {
    jobs: Array.isArray(jobs) ? jobs : [],
    discordHls: {
      sampledSegments: segCount,
      sampledFiles: byFile.size,
      sampledBytes: segBytes,
      truncated: segCount >= 1000,
    },
    subtitles: subCounts,
    hf: {
      droppedCount: hfDropped,
      droppedBytes: hfDroppedBytes,
      remainingCount: hfLeft,
      remainingBytes: hfLeftBytes,
    },
    avSyncAuto: true,
    hfOrphanGc: process.env.HF_ORPHAN_GC !== '0',
    discordHlsMigrate: process.env.DISCORD_HLS_MIGRATE !== '0',
  };
}

function registerPipelineRoutes(app, { makeThrottle, asyncRoute }) {
  const wrap = asyncRoute || (fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next));
  const shiftThrottle = makeThrottle
    ? makeThrottle({ windowMs: 60_000, max: 15, name: 'avsync_shift' })
    : (req, res, next) => next();

  app.get('/api/pipeline/status', wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in required.' });
    if (Date.now() - statusCache.at < STATUS_CACHE_MS && statusCache.data) {
      res.setHeader('Cache-Control', 'private, max-age=10');
      return res.json(statusCache.data);
    }
    const summary = await fetchSupabaseSummary();
    const payload = summary || {
      jobs: [],
      discordHls: { sampledSegments: 0, sampledFiles: 0, sampledBytes: 0, truncated: false },
      subtitles: { ready: 0, pending: 0, running: 0, failed: 0 },
      avSyncAuto: true,
      hfOrphanGc: process.env.HF_ORPHAN_GC !== '0',
      discordHlsMigrate: process.env.DISCORD_HLS_MIGRATE !== '0',
    };
    statusCache = { at: Date.now(), data: payload };
    res.setHeader('Cache-Control', 'private, max-age=10');
    return res.json(payload);
  }));

  // Manual lossless A/V sync shift trigger (queues conversion job with requested offsetMs)
  app.post('/api/avsync/:name/shift', shiftThrottle, express.json({ limit: '4kb' }), wrap(async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in required.' });
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return res.status(404).json({ error: 'File not found.' });
    const row = await db.getFile(name);
    if (!row) return res.status(404).json({ error: 'File not found.' });
    if (req.user.role !== 'admin' && row.owner_hash !== req.user.userhash) {
      return res.status(403).json({ error: 'Owner authentication required.' });
    }
    const offsetMs = Math.round(Number(req.body && req.body.offsetMs) || 0);
    if (offsetMs < -10000 || offsetMs > 10000 || offsetMs === 0) {
      return res.status(400).json({ error: 'offsetMs must be a non-zero integer between -10000 and 10000.' });
    }
    const argsPreview = avSync.buildLosslessShiftArgs('input.mp4', 'output.mp4', offsetMs);
    if (typeof db.enqueueConversion === 'function') {
      await db.enqueueConversion({
        name: row.name,
        plan: {
          kind: 'video',
          container: 'mp4',
          previewMime: 'video/mp4',
          previewExt: 'mp4',
          avShiftMs: offsetMs,
        },
        size: Number(row.size) || 0,
      });
    }
    statusCache.at = 0;
    return res.status(202).json({
      queued: true,
      fileName: row.name,
      offsetMs,
      shiftDirection: offsetMs > 0 ? 'delay_audio' : 'delay_video',
      ffmpegPreview: argsPreview.join(' '),
    });
  }));
}

module.exports = { registerPipelineRoutes };
