'use strict';

// Cross-device sync API for Likes, Watch Later, and Continue Watching positions.
// Strictly authenticated (req.user required). Degrades gracefully before 024 migration.

const express = require('express');
const { config } = require('./config');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function sbCreds() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  return (url && key) ? { url, key } : null;
}

function normalizeStatePatch(body) {
  const patch = {};
  if (!body || typeof body !== 'object') return patch;
  if (typeof body.liked === 'boolean') patch.liked = body.liked;
  if (typeof body.watchLater === 'boolean') patch.watch_later = body.watchLater;
  if (body.positionSec !== undefined) {
    patch.position_sec = Math.max(0, Math.floor(Number(body.positionSec) || 0));
  }
  if (body.durationSec !== undefined) {
    patch.duration_sec = Math.max(0, Math.floor(Number(body.durationSec) || 0));
  }
  return patch;
}

function registerUserVideoState(app, { makeThrottle, asyncRoute }) {
  const wrap = asyncRoute || (fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next));
  const throttle = makeThrottle
    ? makeThrottle({ windowMs: 60_000, max: 120, name: 'user_video_state' })
    : (req, res, next) => next();

  app.get('/api/user/video-state', wrap(async (req, res) => {
    if (!req.user || !req.user.userhash) return res.status(401).json({ error: 'Sign in required.' });
    const sb = sbCreds();
    if (!sb) return res.json({ items: [] });
    const resp = await fetch(
      `${sb.url}/rest/v1/user_video_state?owner_hash=eq.${encodeURIComponent(req.user.userhash)}&order=updated_at.desc&limit=200`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return res.json({ items: [] });
    const rows = await resp.json();
    res.setHeader('Cache-Control', 'private, max-age=15');
    return res.json({ items: Array.isArray(rows) ? rows : [] });
  }));

  app.put('/api/user/video-state/:name', throttle, express.json({ limit: '4kb' }), wrap(async (req, res) => {
    if (!req.user || !req.user.userhash) return res.status(401).json({ error: 'Sign in required.' });
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return res.status(404).json({ error: 'Not found.' });
    const patch = normalizeStatePatch(req.body);
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'No state fields provided.' });
    const sb = sbCreds();
    if (!sb) return res.status(503).json({ error: 'Sync unavailable.' });
    const row = {
      owner_hash: req.user.userhash,
      file_name: name,
      ...patch,
      updated_at: Date.now(),
    };
    const resp = await fetch(`${sb.url}/rest/v1/user_video_state?on_conflict=owner_hash,file_name`, {
      method: 'POST',
      headers: {
        apikey: sb.key,
        Authorization: `Bearer ${sb.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation',
        'User-Agent': 'curl/8.5.0',
      },
      body: JSON.stringify(row),
    });
    if (!resp.ok) return res.status(502).json({ error: 'Could not save state.' });
    const saved = await resp.json();
    return res.json({ state: Array.isArray(saved) ? (saved[0] || row) : row });
  }));
}

module.exports = {
  normalizeStatePatch,
  registerUserVideoState,
};
