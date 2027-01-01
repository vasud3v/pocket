'use strict';

// Video Views tracking API with short IP+file deduplication so refreshes
// do not inflate counts. Uses the atomic Supabase RPC `increment_file_view`
// (and gracefully handles local SQLite / missing column before migration).

const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');
const { config } = require('./config');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const DEDUPE_TTL_MS = 30 * 60 * 1000; // 30 min per IP/viewer per video
const MAX_DEDUPE_ENTRIES = 10_000;
const seen = new Map();

function formatViews(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M views`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k views`;
  return n === 1 ? '1 view' : `${n} views`;
}

function shouldCountView(fileName, viewerKey, nowMs = Date.now()) {
  const k = `${fileName}|${viewerKey || 'anon'}`;
  const last = seen.get(k);
  if (last && (nowMs - last) < DEDUPE_TTL_MS) return false;
  if (seen.size >= MAX_DEDUPE_ENTRIES) {
    const oldest = seen.keys().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.set(k, nowMs);
  return true;
}

function clearDedupeForTest() {
  seen.clear();
}

async function incrementViewInSupabase(name) {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key) return null;
  const res = await fetch(`${url}/rest/v1/rpc/increment_file_view`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'curl/8.5.0',
    },
    body: JSON.stringify({ p_name: name }),
  });
  if (!res.ok) return null;
  const val = await res.json();
  return Number.isFinite(Number(val)) ? Number(val) : null;
}

async function recordCoViewInSupabase(srcName, dstName) {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key || !srcName || !dstName || srcName === dstName) return;
  await fetch(`${url}/rest/v1/rpc/record_co_view`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'curl/8.5.0',
    },
    body: JSON.stringify({ p_src: srcName, p_dst: dstName, p_weight: 1.0 }),
  }).catch(() => {});
}

function registerViews(app, { isPublicFileRow, makeThrottle, asyncRoute }) {
  const wrap = asyncRoute || (fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next));
  const viewThrottle = makeThrottle
    ? makeThrottle({ windowMs: 60_000, max: 60, name: 'views' })
    : (req, res, next) => next();

  app.get('/api/views/:name', wrap(async (req, res) => {
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return res.status(404).json({ error: 'Not found.' });
    const row = await mediaCache.getRow(name, () => db.getFile(name));
    if (!row) return res.status(404).json({ error: 'Not found.' });
    const isPublic = typeof isPublicFileRow === 'function' ? isPublicFileRow(row) : (row.visibility || 'public') === 'public';
    const isOwner = Boolean(req.user && (req.user.role === 'admin' || req.user.userhash === row.owner_hash));
    if (!isPublic && !isOwner) return res.status(404).json({ error: 'Not found.' });
    const count = Math.max(0, Number(row.view_count) || 0);
    res.setHeader('Cache-Control', 'private, max-age=15');
    return res.json({ fileName: name, viewCount: count, label: formatViews(count) });
  }));

  app.post('/api/views/:name', viewThrottle, require('express').json({ limit: '2kb' }), wrap(async (req, res) => {
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return res.status(404).json({ error: 'Not found.' });
    const row = await mediaCache.getRow(name, () => db.getFile(name));
    if (!row) return res.status(404).json({ error: 'Not found.' });
    const isPublic = typeof isPublicFileRow === 'function' ? isPublicFileRow(row) : (row.visibility || 'public') === 'public';
    const isOwner = Boolean(req.user && (req.user.role === 'admin' || req.user.userhash === row.owner_hash));
    if (!isPublic && !isOwner) return res.status(404).json({ error: 'Not found.' });

    const viewerKey = (req.user && req.user.userhash)
      || String(req.headers['cf-connecting-ip'] || req.ip || 'anon');
    const current = Math.max(0, Number(row.view_count) || 0);
    if (!shouldCountView(name, viewerKey)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ fileName: name, viewCount: current, counted: false, label: formatViews(current) });
    }
    const nextCount = await incrementViewInSupabase(name).catch(() => null);
    const prevName = req.body && typeof req.body.prevName === 'string' ? req.body.prevName.trim() : '';
    if (prevName && NAME_RE.test(prevName) && prevName !== name) {
      recordCoViewInSupabase(prevName, name).catch(() => {});
    }
    const finalCount = nextCount != null ? nextCount : current + 1;
    if (typeof mediaCache.invalidate === 'function') {
      mediaCache.invalidate(name).catch(() => {});
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ fileName: name, viewCount: finalCount, counted: true, label: formatViews(finalCount) });
  }));
}

module.exports = {
  DEDUPE_TTL_MS,
  formatViews,
  shouldCountView,
  clearDedupeForTest,
  registerViews,
};
