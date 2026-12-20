'use strict';

// Personal API tokens: the catbox-compatible upload API (`/user/api.php`) has
// always authenticated with the account's `userhash`, which is stored in a
// readable cookie and is awkward to paste into ShareX or a CLI. A token is a
// revocable bearer secret (`Authorization: Bearer mwp_...` or `X-API-Key`)
// scoped to the same account. Only its SHA-256 is stored.

const crypto = require('crypto');
const express = require('express');
const db = require('./dbAdapter');
const { config, publicUrl } = require('./config');
const { originAllowed } = require('./adminSecurity');

const TOKEN_PREFIX = 'mwp_';
const TOKEN_BYTES = 24; // 32 base64url characters
const TOKEN_RE = /^mwp_[A-Za-z0-9_-]{32}$/;
const MAX_TOKENS_PER_USER = 20;
const MAX_LABEL = 60;
const TOUCH_INTERVAL_MS = 60 * 1000;

const recentlyTouched = new Map();

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function displayPrefix(token) {
  return token.slice(0, TOKEN_PREFIX.length + 6);
}

function normalizeLabel(value) {
  const cleaned = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_LABEL);
  return cleaned || 'API token';
}

async function createToken(userId, label) {
  const existing = await db.apiTokensByUser(userId);
  if (existing.length >= MAX_TOKENS_PER_USER) {
    const error = new Error(`You can keep up to ${MAX_TOKENS_PER_USER} API tokens. Revoke one first.`);
    error.status = 409;
    throw error;
  }
  const cleanLabel = normalizeLabel(label);
  const createdAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = `${TOKEN_PREFIX}${crypto.randomBytes(TOKEN_BYTES).toString('base64url')}`;
    const tokenHash = hashToken(token);
    try {
      const id = await db.createApiToken({
        userId,
        label: cleanLabel,
        tokenHash,
        tokenPrefix: displayPrefix(token),
        createdAt,
      });
      return { id, label: cleanLabel, token, prefix: displayPrefix(token), createdAt };
    } catch (err) {
      // Unique violation on token_hash: astronomically unlikely, retry once.
      if (attempt < 2) continue;
      throw err;
    }
  }
  throw new Error('Could not create the token.');
}

async function listTokens(userId) {
  const rows = await db.apiTokensByUser(userId);
  return (rows || []).map(row => ({
    id: Number(row.id),
    label: row.label || '',
    prefix: row.token_prefix || '',
    createdAt: Number(row.created_at) || 0,
    lastUsedAt: row.last_used_at ? Number(row.last_used_at) : null,
  }));
}

function revokeToken(userId, id) {
  const number = Number(id);
  if (!Number.isInteger(number) || number <= 0) return Promise.resolve(false);
  return db.deleteApiToken(number, userId);
}

// Pull a bearer token out of an API request. Returns null when no token was
// presented, or { invalid: true } when one was presented but is not usable.
async function resolveRequestToken(req) {
  let token = '';
  const authorization = String(req.get('authorization') || '').trim();
  const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (bearer) token = bearer[1];
  else {
    const key = String(req.get('x-api-key') || '').trim();
    if (key) token = key;
  }
  if (!token) return null;
  if (!TOKEN_RE.test(token)) return { invalid: true };
  const row = await db.findApiTokenByHash(hashToken(token));
  if (!row) return { invalid: true };
  const user = await db.findUserById(row.user_id);
  if (!user) return { invalid: true };
  const now = Date.now();
  const last = recentlyTouched.get(row.id) || 0;
  if (now - last > TOUCH_INTERVAL_MS) {
    recentlyTouched.set(row.id, now);
    if (recentlyTouched.size > 5000) {
      for (const [id, at] of recentlyTouched) if (now - at > TOUCH_INTERVAL_MS) recentlyTouched.delete(id);
    }
    Promise.resolve().then(() => db.touchApiToken(row.id, now)).catch(() => {});
  }
  return { user, tokenId: Number(row.id) };
}

// Middleware for the file API endpoints only: a valid token signs the request
// in for that call. Dashboard and token management stay cookie-session only.
function authenticateMiddleware(req, res, next) {
  if (req.user) return next();
  resolveRequestToken(req)
    .then(resolved => {
      if (!resolved) return next();
      if (resolved.invalid) {
        return res.status(401).type('text/plain; charset=utf-8').send('That API token is not valid.');
      }
      req.user = resolved.user;
      req.userhash = resolved.user.userhash;
      req.apiTokenId = resolved.tokenId;
      req.authType = 'token';
      next();
    })
    .catch(next);
}

function apiError(res, error, fallback) {
  const status = Number(error && error.status) || 500;
  if (status >= 500) console.error('[tokens]', error && error.message ? error.message : error);
  res.status(status).json({ error: status >= 500 ? fallback : (error && error.message) || fallback });
}

function register(app) {
  const router = express.Router();

  // Token management is session-only and refuses cross-site writes.
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const site = String(req.get('sec-fetch-site') || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') {
      return res.status(403).json({ error: 'Cross-site requests are not allowed.' });
    }
    const origin = String(req.get('origin') || '').trim();
    if (origin) {
      let host = '';
      try { host = new URL(origin).host.toLowerCase(); } catch { host = ''; }
      const allowedHosts = new Set([String(req.get('host') || '').toLowerCase()]);
      const forwardedHost = String(req.get('x-forwarded-host') || '').split(',')[0].trim().toLowerCase();
      if (forwardedHost) allowedHosts.add(forwardedHost);
      if (config.baseUrl) {
        try { allowedHosts.add(new URL(config.baseUrl).host.toLowerCase()); } catch { /* ignore invalid baseUrl */ }
      }
      if (!host || (!allowedHosts.has(host) && !originAllowed(origin))) {
        return res.status(403).json({ error: 'Cross-site requests are not allowed.' });
      }
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Send JSON.' });
    }
    next();
  });

  router.use((req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Sign in to manage API tokens.' });
    next();
  });

  router.get('/', async (req, res) => {
    try {
      const tokens = await listTokens(req.user.id);
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        tokens,
        limit: MAX_TOKENS_PER_USER,
        endpoint: publicUrl(req, '/user/api.php'),
      });
    } catch (err) {
      apiError(res, err, 'Could not load API tokens.');
    }
  });

  router.post('/', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const created = await createToken(req.user.id, req.body && req.body.label);
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({
        ok: true,
        id: created.id,
        label: created.label,
        prefix: created.prefix,
        createdAt: created.createdAt,
        token: created.token,
        endpoint: publicUrl(req, '/user/api.php'),
      });
    } catch (err) {
      apiError(res, err, 'Could not create the token.');
    }
  });

  router.delete('/:id', async (req, res) => {
    try {
      const removed = await revokeToken(req.user.id, req.params.id);
      if (!removed) return res.status(404).json({ error: 'Token not found.' });
      res.json({ ok: true });
    } catch (err) {
      apiError(res, err, 'Could not revoke the token.');
    }
  });

  app.use('/api/tokens', router);
}

module.exports = {
  TOKEN_PREFIX,
  TOKEN_RE,
  MAX_TOKENS_PER_USER,
  hashToken,
  createToken,
  listTokens,
  revokeToken,
  resolveRequestToken,
  authenticateMiddleware,
  register,
};
