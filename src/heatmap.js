'use strict';

// "Most replayed" heat map: the mountain YouTube draws above the video
// timeline, peaking where viewers watch and re-watch most.
//
// Every player reports anonymous watch density: seconds actually watched per
// time bucket, plus a bonus when the viewer rewinds to re-watch a spot. The
// server adds the increments into 100 buckets across the duration and returns
// the curve normalised to 0..1 so the client can draw it. Nothing per-viewer
// is stored: the row is a single aggregate per video.
//
// Routes (wired in server.js, both under /api/ so the edge proxies them):
//   GET  /api/heatmap/:name   JSON { ready, buckets[100], peak, peakRatio, ... }
//   POST /api/heatmap/:name   body { duration, buckets: [[index, weight], ...] }

const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');

const BUCKETS = 100;
const MAX_INCREMENT = 120;      // watch-weight one report may add to one bucket
const MAX_ENTRIES_PER_POST = 200;
const MAX_BUCKET_VALUE = 1e9;   // saturate instead of overflowing
const NAME_RE = /^[a-z0-9]{1,12}(\.[a-z0-9]{1,8})?$/i;

// Same-name reports can arrive together (two viewers pausing at once). Chain
// the read-merge-write per name so one increment is never lost to the other.
const chains = new Map();

function serialize(name, task) {
  const previous = chains.get(name) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.catch(() => {}).finally(() => {
    if (chains.get(name) === tail) chains.delete(name);
  });
  chains.set(name, tail);
  return next;
}

async function rowFor(name) {
  if (!NAME_RE.test(String(name || ''))) return null;
  const row = await mediaCache.getRow(name, () => db.getFile(name)).catch(() => null);
  if (!row) return null;
  if (row.expires_at && row.expires_at <= Date.now()) return null;
  if (!require('./storyboard').isVideoRow(row)) return null;
  return row;
}

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function emptyCurve(name) {
  return {
    ok: true,
    ready: false,
    name,
    bucketCount: BUCKETS,
    duration: 0,
    total: 0,
    peak: -1,
    peakRatio: 0,
    buckets: new Array(BUCKETS).fill(0),
    updatedAt: 0,
  };
}

function publicHeat(doc) {
  const buckets = [];
  for (let i = 0; i < BUCKETS; i++) {
    const value = Array.isArray(doc.buckets) ? Number(doc.buckets[i]) : 0;
    buckets.push(value > 0 ? value : 0);
  }
  let max = 0;
  let peak = -1;
  let total = 0;
  for (let i = 0; i < BUCKETS; i++) {
    total += buckets[i];
    if (buckets[i] > max) { max = buckets[i]; peak = i; }
  }
  return {
    ok: true,
    ready: max > 0,
    name: doc.name,
    bucketCount: BUCKETS,
    duration: Number(doc.duration) || 0,
    total: Math.round(total * 10) / 10,
    peak,
    peakRatio: peak >= 0 ? (peak + 0.5) / BUCKETS : 0,
    buckets: max > 0 ? buckets.map(value => round3(value / max)) : buckets,
    updatedAt: Number(doc.updatedAt) || 0,
  };
}

async function handleGet(req, res) {
  const name = String(req.params.name || '');
  const row = await rowFor(name);
  if (!row) return res.status(404).json({ ok: false, error: 'Not found.' });
  let doc = null;
  try { doc = await db.getHeatmap(name); } catch { doc = null; }
  res.setHeader('Cache-Control', 'private, max-age=30');
  if (!doc) return res.json(emptyCurve(name));
  return res.json(publicHeat(doc));
}

async function handlePost(req, res) {
  const name = String(req.params.name || '');
  const row = await rowFor(name);
  if (!row) return res.status(404).json({ ok: false, error: 'Not found.' });
  const body = req.body || {};
  const duration = Number(body.duration);
  if (!Number.isFinite(duration) || !(duration > 0) || duration > 24 * 3600) {
    return res.status(400).json({ ok: false, error: 'A valid duration is required.' });
  }
  const entries = Array.isArray(body.buckets) ? body.buckets.slice(0, MAX_ENTRIES_PER_POST) : [];

  const result = await serialize(name, async () => {
    let doc = null;
    try { doc = await db.getHeatmap(name); } catch { doc = null; }
    const buckets = new Array(BUCKETS).fill(0);
    // A changed duration means the file was re-encoded or replaced: start over
    // rather than smearing the old timeline onto the new one.
    const sameDuration = Boolean(doc)
      && Number(doc.duration) > 0
      && Math.abs(Number(doc.duration) - duration) <= Math.max(2, duration * 0.1);
    if (sameDuration) {
      for (let i = 0; i < Math.min(BUCKETS, doc.buckets.length); i++) {
        buckets[i] = Math.max(0, Number(doc.buckets[i]) || 0);
      }
    }
    let changed = false;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const index = Math.floor(Number(entry[0]));
      const value = Number(entry[1]);
      if (!Number.isFinite(index) || index < 0 || index >= BUCKETS) continue;
      if (!Number.isFinite(value) || !(value > 0)) continue;
      buckets[index] = Math.min(MAX_BUCKET_VALUE, buckets[index] + Math.min(MAX_INCREMENT, value));
      changed = true;
    }
    if (!changed && sameDuration) return { ignored: true };
    await db.saveHeatmap(name, { duration, buckets, updatedAt: Date.now() });
    return { saved: true };
  });

  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true, ...result });
}

module.exports = { handleGet, handlePost, BUCKETS, MAX_INCREMENT, MAX_BUCKET_VALUE };
