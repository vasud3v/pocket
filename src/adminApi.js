'use strict';

// Operator API behind the /admin console. Every request is origin-checked,
// authenticated and (for mutations) CSRF-protected. Rows are limited to fixed
// table/key/field allow-lists. File deletion purges Discord bytes before
// metadata so a failed purge leaves a recoverable row.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('./dbAdapter');
const adminAuth = require('./adminAuth');
const adminSecurity = require('./adminSecurity');
const adminPasskey = require('./adminPasskey');
const runtimeFlags = require('./runtimeFlags');
const { getStorage } = require('./storage');
const mediaCache = require('./mediaCache');
const jobs = require('./jobs');
const { config } = require('./config');
const util = require('./util');

const TABLE_KEYS = {
  users: 'id',
  sessions: 'token',
  files: 'name',
  albums: 'short',
  album_files: 'album_short',
  messages: 'id',
  upload_jobs: 'job_id',
  discord_bots: 'bot_id',
  nodes: 'node_id',
  upload_journal: 'id',
};

const PATCHABLE = {
  users: ['role'],
  files: ['status'],
  albums: ['title', 'description'],
  upload_jobs: ['status', 'attempts', 'last_error'],
  discord_bots: ['enabled', 'health'],
  nodes: ['draining', 'status'],
  upload_journal: ['resolved'],
  sessions: ['expires_at'],
};

const STATUS_VALUES = {
  files: ['queued', 'uploading', 'ready', 'failed'],
  upload_jobs: ['queued', 'uploading', 'ready', 'failed', 'dead'],
  nodes: ['unknown', 'up', 'down', 'draining'],
  discord_bots: ['unknown', 'healthy', 'unhealthy'],
};

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

const json = express.json({ limit: '64kb' });

function safeError(err, operation = 'admin') {
  // Keep provider/SDK details in the server log. Clients get a stable message
  // because raw errors can expose SQL, storage URLs and internal identifiers.
  console.error(`[admin] ${operation} failed:`, err && err.stack ? err.stack : err);
  return 'Action failed.';
}

function record(req, action, detail = {}) {
  return adminSecurity.audit(req, action, detail);
}

function cleanRow(table, row) {
  if (!row) return row;
  if (table === 'users') {
    const { password_hash, ...safe } = row; // eslint-disable-line no-unused-vars
    return safe;
  }
  return row;
}

function sanitizePatch(table, input) {
  const allowed = PATCHABLE[table] || [];
  const out = {};
  for (const field of allowed) {
    if (!(field in (input || {}))) continue;
    let value = input[field];
    if (field === 'enabled' || field === 'draining' || field === 'resolved') {
      value = Boolean(value);
    } else if (field === 'attempts') {
      value = Math.min(100, Math.max(0, parseInt(value, 10) || 0));
    } else if (field === 'expires_at') {
      value = Number(value) || Date.now();
    } else if (field === 'status') {
      const permitted = STATUS_VALUES[table] || [];
      value = String(value);
      if (permitted.length && !permitted.includes(value)) {
        throw new Error(`Invalid status. Use one of: ${permitted.join(', ')}`);
      }
    } else if (field === 'role') {
      value = String(value);
      if (value !== 'user' && value !== 'admin') throw new Error('Role must be user or admin.');
    } else if (field === 'health') {
      value = String(value).slice(0, 40);
    } else {
      value = String(value).slice(0, field === 'description' || field === 'last_error' ? 2000 : 200);
    }
    out[field] = value;
  }
  if (!Object.keys(out).length) throw new Error('No editable fields supplied.');
  return out;
}

// Discord is the only byte store. Delete the message with the same bot that
// uploaded it, and only then remove the metadata row. A failed purge keeps the
// row so the hourly sweep can retry instead of orphaning bytes forever.
async function purgeFiles(names) {
  const unique = [...new Set((names || []).map(n => String(n || '')).filter(Boolean))].slice(0, 50);
  const result = { requested: unique.length, deleted: [], failed: [] };
  const storage = getStorage();
  for (const name of unique) {
    let row;
    try {
      row = await db.getFile(name);
    } catch (err) {
      result.failed.push({ name, error: `lookup: ${safeError(err)}` });
      continue;
    }
    if (!row) {
      await mediaCache.invalidate(name, { purge: true }).catch(() => {});
      result.deleted.push(name); // already gone; treat as idempotent
      continue;
    }
    try {
      if (storage && storage.remove) await storage.remove(row);
    } catch (err) {
      result.failed.push({ name, error: `storage: ${safeError(err)}` });
      continue;
    }
    try {
      await db.deleteFileRows([name]);
      // The serving cache must forget the row in the same breath, or the next
      // request resolves a stale signed URL and answers 502 instead of 404.
      // The purge stops the edge from serving the bytes it just cached.
      await mediaCache.invalidate(name, { purge: true, row }).catch(() => {});
      try { await require('./storyboard').forget(name); } catch { /* best effort */ }
      result.deleted.push(name);
    } catch (err) {
      result.failed.push({ name, error: `metadata: ${safeError(err)}` });
    }
  }
  return result;
}

async function probe(url, headers = {}) {
  const start = Date.now();
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    });
    return { ok: response.ok, status: response.status, ms: Date.now() - start };
  } catch (err) {
    return { ok: false, error: String(err.message).slice(0, 120), ms: Date.now() - start };
  }
}

async function health() {
  const result = {
    controlPlane: { ok: true },
    backend: db.backend || 'unknown',
    storage: config.discord.transport,
  };

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  result.supabase = supabaseUrl && supabaseKey
    ? await probe(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/users?select=id&limit=1`, {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`,
    })
    : { ok: false, error: 'not configured' };

  const base = (config.baseUrl || '').replace(/\/$/, '');
  result.edge = base ? await probe(`${base}/ping.txt`) : { ok: false, error: 'PUBLIC_BASE_URL not set' };

  try {
    const bots = await db.adminQuery('discord_bots', { limit: 50 });
    result.bots = bots.map(b => ({ id: b.bot_id, health: b.health, enabled: b.enabled }));
  } catch {
    result.bots = [];
  }
  return result;
}

// Hash the console's inline blocks so a strict CSP can be used without an
// external build step. The file is static, so cache the result.
let consolePage = null;
function consoleAsset() {
  if (consolePage) return consolePage;
  const file = path.join(__dirname, '..', 'public', 'admin.html');
  // The HTML parser normalizes CRLF/CR to LF before it computes CSP hashes or
  // hands the text to the VM, so hash exactly what the browser sees. Serving
  // the file verbatim would make every inline block fail on a CRLF checkout.
  const html = fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  const scriptHashes = [];
  const styleHashes = [];
  for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
    if (!match[1].trim()) continue;
    scriptHashes.push(`'sha256-${crypto.createHash('sha256').update(match[1]).digest('base64')}'`);
  }
  for (const match of html.matchAll(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi)) {
    if (!match[1].trim()) continue;
    styleHashes.push(`'sha256-${crypto.createHash('sha256').update(match[1]).digest('base64')}'`);
  }
  consolePage = { html, scriptHashes, styleHashes };
  return consolePage;
}

// Prevent an operator from removing every administrator, including themselves.
async function lastAdminGuard(req, res, id, action) {
  // Filter server-side instead of paging the first 200 users by recency: in a
  // large database the only administrator could sit outside that window and
  // the guard would wrongly allow deleting them.
  const adminRows = await db.adminQuery('users', { where: { role: 'admin' }, limit: 200 });
  const target = String(id);
  const isTargetAdmin = adminRows.some(row => String(row.id) === target);
  if (isTargetAdmin && adminRows.length <= 1) {
    res.status(409).json({ error: `Cannot ${action} the last administrator.` });
    return true;
  }
  if (action === 'delete' && req.user && String(req.user.id) === target) {
    res.status(409).json({ error: 'You cannot delete your own account from the console.' });
    return true;
  }
  if (action === 'demote' && req.user && String(req.user.id) === target) {
    res.status(409).json({ error: 'You cannot demote your own account from the console.' });
    return true;
  }
  return false;
}

// Full account purge: Discord bytes first, then albums, sessions and the user
// row. Shared by the dedicated endpoint and the generic table DELETE so both
// paths leave no orphaned files, sessions or Discord messages behind.
async function deleteUserCompletely(req, user) {
  // Vault data first: cancel live transfers, remove private objects, then rows.
  if (typeof db.vaultListTransfers === 'function') {
    try {
      const { purgeAccount } = require('./vault/worker');
      await purgeAccount({ db, storage: require('./storage').getStorage(), ownerHash: user.userhash });
    } catch (err) {
      console.error('vault purge failed:', err && err.message);
    }
  }
  // Page through the owner's files so libraries larger than one page are
  // fully purged instead of truncated at the first 200 rows.
  const names = [];
  for (;;) {
    const rows = await db.adminQuery('files', { where: { owner_hash: user.userhash }, limit: 200, offset: names.length });
    if (!rows.length) break;
    names.push(...rows.map(row => row.name));
    if (rows.length < 200) break;
  }
  const purged = await purgeFiles(names);
  const albums = await db.adminQuery('albums', { where: { owner_hash: user.userhash }, limit: 200 });
  for (const album of albums) await db.deleteAlbum(album.short);
  const sessions = await db.adminQuery('sessions', { where: { user_id: user.id }, limit: 200 });
  for (const session of sessions) await db.adminDelete('sessions', 'token', session.token);
  let tokens = 0;
  if (typeof db.deleteApiTokensForUser === 'function') {
    try { tokens = (await db.deleteApiTokensForUser(user.id)) || 0; } catch { tokens = 0; }
  }
  await db.adminDelete('users', 'id', user.id);
  return { purged, albums: albums.length, sessions: sessions.length, tokens };
}

function register(app) {
  const protectedApi = express.Router();
  protectedApi.use(adminSecurity.securityHeaders);
  protectedApi.use(adminSecurity.ipGuard);
  protectedApi.use(adminSecurity.originGuard);
  protectedApi.use(adminAuth.requireAdmin);
  protectedApi.use(adminAuth.requireCsrf);
  // Re-check the database role on every request so a revoked admin loses access
  // immediately even if their signed cookie has not expired yet.
  protectedApi.use(asyncRoute(async (req, res, next) => {
    if (req.user) {
      const fresh = await db.findUserById(req.user.id);
      if (!fresh || fresh.role !== 'admin') {
        return res.status(403).json({ error: 'Administrator role was revoked.' });
      }
    }
    next();
  }));

  // The console itself is served from the API origin so its session cookie is
  // same-origin. The Cloudflare Pages worker proxies /admin here (see
  // public/_worker.js).
  app.get('/admin', (req, res) => {
    adminSecurity.securityHeaders(req, res, () => {});
    const { html, scriptHashes, styleHashes } = consoleAsset();
    res.setHeader('Content-Security-Policy', adminSecurity.csp(scriptHashes, styleHashes));
    res.type('html').send(html);
  });

  app.use('/api/admin', adminSecurity.securityHeaders);
  app.use('/api/admin', adminSecurity.ipGuard);

  app.get('/api/admin/status', asyncRoute(async (req, res) => {
    const authenticated = adminAuth.isAdmin(req);
    const byAccount = Boolean(req.user && req.user.role === 'admin');
    let passkeyCount = 0;
    if (typeof db.listAdminPasskeys === 'function') {
      try {
        const list = await db.listAdminPasskeys();
        passkeyCount = Array.isArray(list) ? list.length : 0;
      } catch { passkeyCount = 0; }
    }
    res.json({
      enabled: adminAuth.adminEnabled(),
      authenticated,
      method: authenticated ? (req.adminMethod || (byAccount ? 'account' : 'token')) : null,
      username: byAccount ? req.user.username : null,
      tokenEnabled: adminAuth.tokenEnabled() && !(adminAuth.passkeyOnlyEnabled() && passkeyCount > 0),
      passkeyOnly: adminAuth.passkeyOnlyEnabled() && passkeyCount > 0,
      passkeyEnabled: typeof db.listAdminPasskeys === 'function',
      passkeyCount,
      idleMinutes: Math.round(adminAuth.IDLE_MS / 60000),
      mfaConfigured: adminAuth.mfaConfigured(),
      mfaRequired: adminAuth.mfaRequired(),
      mfaSatisfied: adminAuth.mfaSatisfied(req),
      csrf: authenticated ? adminAuth.csrfFor(req) : null,
    });
  }));

  /* ----------------------- WebAuthn / Passkey login ----------------------- */

  app.post('/api/admin/passkey/login/options', adminSecurity.originGuard, asyncRoute(async (req, res) => {
    if (typeof db.listAdminPasskeys !== 'function') {
      return res.status(503).json({ error: 'Passkey storage is not configured.' });
    }
    const list = await db.listAdminPasskeys();
    if (!Array.isArray(list) || !list.length) {
      return res.status(404).json({ error: 'No admin passkeys are registered yet. Sign in with ADMIN_TOKEN first.' });
    }
    const options = await adminPasskey.buildAuthenticationOptions(req, res, list);
    res.json(options);
  }));

  app.post('/api/admin/passkey/login/verify', adminSecurity.originGuard, json, asyncRoute(async (req, res) => {
    if (adminAuth.tooManyAttempts(req)) {
      return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    }
    const body = req.body || {};
    const credId = String(body.id || '').trim();
    if (!credId) {
      adminAuth.recordFailure(req);
      return res.status(400).json({ error: 'Missing passkey credential ID.' });
    }
    const row = typeof db.getAdminPasskey === 'function' ? await db.getAdminPasskey(credId) : null;
    if (!row) {
      adminAuth.recordFailure(req);
      record(req, 'admin.passkey.login.failed', { reason: 'unknown_credential' });
      return res.status(401).json({ error: 'Unrecognized passkey.' });
    }
    try {
      const result = await adminPasskey.verifyAuthentication(req, res, body, row);
      if (typeof db.updateAdminPasskeyCounter === 'function') {
        await db.updateAdminPasskeyCounter(row.id, result.newCounter, result.lastUsedAt);
      }
      adminAuth.clearAttempts(req);
      adminAuth.issue(req, res, { byToken: true, byPasskey: true });
      record(req, 'admin.passkey.login.success', { id: row.id, label: row.label });
      res.json({ ok: true, csrf: adminAuth.csrfFor(req) });
    } catch (err) {
      adminAuth.recordFailure(req);
      record(req, 'admin.passkey.login.failed', { reason: err.message });
      res.status(err.status || 401).json({ error: err.message || 'Passkey sign-in failed.' });
    }
  }));

  app.post('/api/admin/login', adminSecurity.originGuard, json, asyncRoute(async (req, res) => {
    if (adminAuth.passkeyOnlyEnabled() && typeof db.listAdminPasskeys === 'function') {
      const pks = await db.listAdminPasskeys().catch(() => []);
      if (Array.isArray(pks) && pks.length > 0) {
        return res.status(403).json({ error: 'Token sign-in is locked. Use your registered fingerprint / passkey.' });
      }
    }
    if (!adminAuth.tokenEnabled()) {
      return res.status(503).json({ error: 'Token sign-in is disabled. Sign in with an admin account instead.' });
    }
    if (adminAuth.tooManyAttempts(req)) {
      return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    }
    if (!adminAuth.verifyToken(req.body && req.body.token)) {
      adminAuth.recordFailure(req);
      record(req, 'admin.login.failed');
      return res.status(401).json({ error: 'Incorrect admin token.' });
    }
    adminAuth.clearAttempts(req);
    adminAuth.issue(req, res, { byToken: true });
    record(req, 'admin.login.success');
    res.json({ ok: true, csrf: adminAuth.csrfFor(req) });
  }));

  app.post('/api/admin/logout', adminSecurity.originGuard, (req, res) => {
    record(req, 'admin.logout', { username: req.user && req.user.username });
    adminAuth.clearCookie(res, req);
    res.json({ ok: true });
  });

  // Optional TOTP step-up. Disabled unless ADMIN_OTP_SECRET is configured.
  app.post('/api/admin/mfa/verify', adminSecurity.originGuard, json, (req, res) => {
    if (!adminAuth.isAdmin(req)) return res.status(401).json({ error: 'Admin sign-in required.' });
    if (!adminAuth.verifyTotp(req.body && req.body.code)) {
      record(req, 'admin.mfa.failed');
      return res.status(401).json({ error: 'Invalid authenticator code.' });
    }
    adminAuth.markMfa(req, res);
    record(req, 'admin.mfa.success');
    res.json({ ok: true, csrf: adminAuth.csrfFor(req) });
  });

  app.use('/api/admin', protectedApi);

  app.get('/api/admin/passkeys', asyncRoute(async (req, res) => {
    if (typeof db.listAdminPasskeys !== 'function') return res.json({ passkeys: [] });
    const rows = await db.listAdminPasskeys();
    res.json({ passkeys: (rows || []).map(adminPasskey.sanitizePasskeyRow) });
  }));

  app.post('/api/admin/passkey/register/options', json, asyncRoute(async (req, res) => {
    if (typeof db.listAdminPasskeys !== 'function') {
      return res.status(503).json({ error: 'Passkey storage is not configured.' });
    }
    const existing = await db.listAdminPasskeys();
    const crossPlatform = Boolean(req.body && req.body.crossPlatform);
    const options = await adminPasskey.buildRegistrationOptions(req, res, existing, { crossPlatform });
    res.json(options);
  }));

  app.post('/api/admin/passkey/register/verify', json, asyncRoute(async (req, res) => {
    if (typeof db.saveAdminPasskey !== 'function') {
      return res.status(503).json({ error: 'Passkey storage is not configured.' });
    }
    const body = req.body || {};
    try {
      const recordRow = await adminPasskey.verifyRegistration(req, res, body.response || body, body.label);
      const saved = await db.saveAdminPasskey(recordRow);
      record(req, 'admin.passkey.registered', { id: recordRow.id, label: recordRow.label });
      res.status(201).json({ ok: true, passkey: adminPasskey.sanitizePasskeyRow(saved || recordRow) });
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message || 'Could not register passkey.' });
    }
  }));

  app.delete('/api/admin/passkeys/:id', asyncRoute(async (req, res) => {
    if (typeof db.deleteAdminPasskey !== 'function') {
      return res.status(503).json({ error: 'Passkey storage is not configured.' });
    }
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Passkey ID is required.' });
    const existing = typeof db.listAdminPasskeys === 'function' ? await db.listAdminPasskeys() : [];
    if ((adminAuth.passkeyOnlyEnabled() || !adminAuth.tokenEnabled()) && existing.length <= 1) {
      return res.status(409).json({ error: 'Cannot remove the last passkey while passkey-only mode is active.' });
    }
    const removed = await db.deleteAdminPasskey(id);
    if (!removed) return res.status(404).json({ error: 'Passkey not found.' });
    record(req, 'admin.passkey.deleted', { id });
    res.json({ ok: true });
  }));

  app.get('/api/admin/overview', asyncRoute(async (req, res) => {
    const counts = {};
    for (const table of Object.keys(TABLE_KEYS)) {
      try { counts[table] = await db.adminCount(table); }
      catch { counts[table] = null; }
    }
    let journal = null;
    try { journal = await db.journalStats(); } catch { journal = null; }
    let discord = null;
    try { discord = getStorage().stats ? getStorage().stats() : null; } catch { discord = null; }
    res.json({
      ok: true,
      backend: db.backend || 'unknown',
      storage: config.discord.transport,
      runtime: runtimeFlags.get(),
      config: {
        maxFileSize: config.maxFileSize,
        maxFileSizeHuman: util.humanSize(config.maxFileSize),
        fileDelivery: config.fileDelivery,
        albumMaxFiles: config.albumMaxFiles,
        sessionTtlDays: Math.round(config.sessionTtlMs / 86400000),
        rateLimit: config.rateLimit,
        blockedExtensions: config.blockedExtensions,
      },
      counts,
      journal,
      discord,
      storyboard: require('./storyboard').metrics(),
    });
  }));

  // Purpose-built Jobs view: aggregates that drive the dashboard cards plus a
  // bounded recent queue. Uses the same adapter surface as the rest of the
  // console so it works on both SQLite and Supabase.
  app.get('/api/admin/jobs', asyncRoute(async (req, res) => {
    const stats = db.jobStats ? await db.jobStats(config.uploadRecovery.staleAfterMs) : null;
    const rows = await db.adminQuery('upload_jobs', { limit: 50 });
    const batches = stats && stats.byBatch && stats.byBatch.length
      ? await Promise.all(stats.byBatch.slice(0, 10).map(async batch => ({
        ...batch,
        items: typeof db.jobsByBatch === 'function' ? await db.jobsByBatch(batch.id) : [],
      })))
      : [];
    res.json({
      ok: true,
      stats,
      recent: rows.map(row => cleanRow('upload_jobs', row)),
      batches,
    });
  }));

  app.get('/api/admin/audit', (req, res) => {
    res.json({ ok: true, events: adminSecurity.recentAudit(100), max: adminSecurity.MAX_EVENTS });
  });

  app.get('/api/admin/health', asyncRoute(async (req, res) => res.json(await health())));

  app.get('/api/admin/runtime', (req, res) => res.json(runtimeFlags.get()));
  app.patch('/api/admin/runtime', json, (req, res) => {
    const next = runtimeFlags.set(req.body || {});
    record(req, 'admin.runtime.update', { fields: Object.keys(req.body || {}) });
    res.json(next);
  });

  app.get('/api/admin/tables/:table', asyncRoute(async (req, res) => {
    const table = req.params.table;
    if (!TABLE_KEYS[table]) return res.status(400).json({ error: 'Unsupported table.' });
    const options = { q: req.query.q, limit: req.query.limit, offset: req.query.offset };
    const rows = await db.adminQuery(table, options);
    const total = await db.adminCount(table, { q: req.query.q });
    let cleaned = rows.map(row => cleanRow(table, row));
    if (table === 'users' && typeof db.usageByOwner === 'function') {
      const usage = await db.usageByOwner(rows.map(row => row.userhash));
      cleaned = cleaned.map(row => {
        const entry = usage[row.userhash] || { files: 0, bytes: 0 };
        return { ...row, file_count: entry.files, used_bytes: entry.bytes };
      });
    }
    res.json({
      table,
      rows: cleaned,
      total,
      key: TABLE_KEYS[table],
      editable: PATCHABLE[table] || [],
    });
  }));

  app.patch('/api/admin/tables/:table', json, asyncRoute(async (req, res) => {
    const table = req.params.table;
    if (!TABLE_KEYS[table]) return res.status(400).json({ error: 'Unsupported table.' });
    const patch = sanitizePatch(table, req.body && req.body.patch);
    const value = req.body && req.body.value;
    if (value === undefined || value === null || value === '') return res.status(400).json({ error: 'A row key is required.' });

    if (table === 'users' && patch.role && patch.role !== 'admin') {
      if (await lastAdminGuard(req, res, value, 'demote')) return;
    }
    // Only an existing admin can elevate another account; prevents a compromised
    // low-privilege session from creating a second administrator via a stale form.
    if (table === 'users' && patch.role === 'admin' && req.user && String(req.user.id) === String(value)) {
      return res.status(409).json({ error: 'Use an existing admin account to elevate others.' });
    }

    const ok = await db.adminUpdate(table, TABLE_KEYS[table], value, patch);
    record(req, 'admin.table.update', { table, value: String(value).slice(0, 120), fields: Object.keys(patch) });
    res.json({ ok, table, value, patch });
  }));

  app.delete('/api/admin/tables/:table', json, asyncRoute(async (req, res) => {
    const table = req.params.table;
    if (!TABLE_KEYS[table]) return res.status(400).json({ error: 'Unsupported table.' });
    const value = req.body && req.body.value;
    if (value === undefined || value === null || value === '') return res.status(400).json({ error: 'A row key is required.' });
    if (table === 'files') {
      const result = await purgeFiles([value]);
      record(req, 'admin.file.delete', { name: String(value).slice(0, 200) });
      return res.json(result);
    }
    if (table === 'albums') {
      // Deleting an album in the console must also delete the files it owns,
      // not just the album row and links.
      const album = await db.getAlbum(String(value));
      if (!album) return res.status(404).json({ error: 'Album not found.' });
      const names = await db.albumFileNames(album.short);
      const owned = [];
      for (const name of names) {
        const row = await db.getFile(name);
        if (row && row.owner_hash && row.owner_hash === album.owner_hash) owned.push(name);
      }
      const purged = owned.length ? await purgeFiles(owned) : { requested: 0, deleted: [], failed: [] };
      await db.deleteAlbum(album.short);
      record(req, 'admin.album.delete', { short: album.short, files: purged.deleted.length });
      return res.json({ ok: true, table, value, files: purged.deleted.length, purged });
    }
    if (table === 'users') {
      // Deleting a user through the generic table API must purge everything the
      // dedicated endpoint purges; a bare row delete would orphan sessions,
      // files and their Discord messages.
      const user = await db.findUserById(value);
      if (!user) return res.status(404).json({ error: 'User not found.' });
      if (await lastAdminGuard(req, res, value, 'delete')) return;
      const result = await deleteUserCompletely(req, user);
      record(req, 'admin.user.delete', { username: user.username, id: String(value).slice(0, 120), via: 'table' });
      return res.json({ ok: true, table, value, ...result });
    }
    const ok = await db.adminDelete(table, TABLE_KEYS[table], value);
    record(req, 'admin.table.delete', { table, value: String(value).slice(0, 120) });
    res.json({ ok, table, value });
  }));

  // CLI-created albums that never carried a userhash are anonymous: they work
  // publicly but appear in nobody's library. This attaches them to an account.
  app.post('/api/admin/albums/claim', json, asyncRoute(async (req, res) => {
    const shorts = (Array.isArray(req.body && req.body.shorts) ? req.body.shorts : [])
      .map(short => String(short).trim()).filter(Boolean).slice(0, 100);
    if (!shorts.length) return res.status(400).json({ error: 'Name at least one album short.' });

    // Default: the requesting admin claims them for their own account, which is
    // the common case; a username covers fixing someone else's library.
    let target = req.user;
    const wanted = String((req.body && req.body.username) || '').trim();
    if (wanted) {
      target = await db.findUserByName(wanted);
      if (!target) return res.status(404).json({ error: 'No account with that name.' });
    }

    let claimed = 0;
    const missing = [];
    for (const short of shorts) {
      const album = await db.getAlbum(short);
      if (!album) { missing.push(short); continue; }
      await db.setAlbumOwner(short, target.userhash);
      claimed += 1;
    }
    record(req, 'admin.albums.claim', { requested: shorts.length, claimed, owner: target.username });
    res.json({ ok: true, claimed, missing, owner: target.username });
  }));

  app.post('/api/admin/files/delete', json, asyncRoute(async (req, res) => {
    const names = req.body && (Array.isArray(req.body.names) ? req.body.names : req.body.name ? [req.body.name] : []);
    if (!names || !names.length) return res.status(400).json({ error: 'No files selected.' });
    const result = await purgeFiles(names);
    record(req, 'admin.files.bulk_delete', { count: names.length });
    res.json(result);
  }));

  app.post('/api/admin/users/delete', json, asyncRoute(async (req, res) => {
    const id = req.body && req.body.id;
    if (id === undefined || id === null || id === '') return res.status(400).json({ error: 'A user id is required.' });
    const user = await db.findUserById(id);
    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (await lastAdminGuard(req, res, id, 'delete')) return;

    const result = await deleteUserCompletely(req, user);
    record(req, 'admin.user.delete', { username: user.username, id: String(id).slice(0, 120) });
    res.json({ ok: true, user: user.username, ...result });
  }));

  app.post('/api/admin/jobs/:id/requeue', asyncRoute(async (req, res) => {
    const job = await db.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    await db.requeueJob(req.params.id);
    record(req, 'admin.job.requeue', { job: String(req.params.id).slice(0, 120) });
    res.json({ ok: true, job_id: req.params.id, status: 'queued' });
  }));

  app.post('/api/admin/jobs/:id/fail', json, asyncRoute(async (req, res) => {
    const job = await db.failJob(req.params.id, String((req.body && req.body.error) || 'Marked failed by operator.').slice(0, 500));
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    record(req, 'admin.job.fail', { job: String(req.params.id).slice(0, 120) });
    res.json({ ok: true, job });
  }));

  app.post('/api/admin/journal/:id/resolve', asyncRoute(async (req, res) => {
    await db.resolveJournal(req.params.id);
    record(req, 'admin.journal.resolve', { id: String(req.params.id).slice(0, 120) });
    res.json({ ok: true, id: req.params.id });
  }));

  app.post('/api/admin/journal/reconcile', asyncRoute(async (req, res) => {
    await jobs.reconcileJournal({ force: true });
    record(req, 'admin.journal.reconcile');
    res.json({ ok: true });
  }));

  /* ---------------------------- vault admin ----------------------------- */

  async function resolveVaultTarget(raw) {
    const value = String(raw || '').trim();
    if (!value) return null;
    if (typeof db.findUserByName === 'function') {
      const byName = await db.findUserByName(value);
      if (byName && byName.userhash) return { owner: byName.userhash, user: byName };
    }
    if (/^[a-f0-9]{16,64}$/i.test(value)) return { owner: value, user: null };
    return null;
  }

  async function fetchAllSupabasePages(url, key, pathAndQuery, { pageSize = 1000, maxPages = 50, timeoutMs = 15000 } = {}) {
    const out = [];
    const hdrs = { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'curl/8.5.0' };
    for (let page = 0; page < maxPages; page += 1) {
      const sep = pathAndQuery.includes('?') ? '&' : '?';
      const resp = await fetch(`${url}/rest/v1/${pathAndQuery}${sep}limit=${pageSize}&offset=${page * pageSize}`, {
        headers: hdrs,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`Supabase query failed: HTTP ${resp.status}`);
      const rows = await resp.json();
      if (!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if (rows.length < pageSize) break;
    }
    return out;
  }

  app.get('/api/admin/backups/status', asyncRoute(async (_req, res) => {
    const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
    if (!url || !key) return res.json({ enabled: false, counts: {}, totalBytes: 0, verifiedBytes: 0, lastVerifiedAt: null });
    let rows;
    try {
      rows = await fetchAllSupabasePages(url, key, 'hf_backups?select=state,size_bytes,verified_at');
    } catch (err) {
      return res.json({ enabled: false, error: err.message, counts: {}, totalBytes: 0, verifiedBytes: 0, lastVerifiedAt: null });
    }
    const counts = { pending: 0, running: 0, verified: 0, failed: 0, skipped: 0 };
    let totalBytes = 0;
    let verifiedBytes = 0;
    let lastVerifiedAt = null;
    for (const r of rows) {
      const s = r.state || 'pending';
      counts[s] = (counts[s] || 0) + 1;
      const sz = Number(r.size_bytes) || 0;
      totalBytes += sz;
      if (s === 'verified') {
        verifiedBytes += sz;
        const va = Number(r.verified_at) || 0;
        if (va && (!lastVerifiedAt || va > lastVerifiedAt)) lastVerifiedAt = va;
      }
    }
    res.json({ enabled: true, total: rows.length, counts, totalBytes, verifiedBytes, lastVerifiedAt });
  }));

  app.get('/api/admin/vault/plans', asyncRoute(async (_req, res) => {
    const vaultPlans = require('./vault/plans');
    const rows = typeof db.vaultPlans === 'function' ? await db.vaultPlans() : [];
    const list = (Array.isArray(rows) && rows.length ? rows.map(vaultPlans.normalizePlan) : Object.values(vaultPlans.PLANS))
      .filter(Boolean);
    res.json({ plans: list });
  }));

  async function scanVaultOrphans() {
    const storage = getStorage();
    const pool = storage && (storage.hf || (typeof storage.hfPool === 'function' ? storage.hfPool() : null));
    if (!pool || !Array.isArray(pool.accounts) || !pool.accounts.length) {
      return { enabled: false, accounts: [], orphans: [], totalOrphans: 0, totalOrphanBytes: 0 };
    }
    const url = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
    const knownKeys = new Set();
    if (url && key) {
      const [fileRows, pendingRows, activeXferRows] = await Promise.all([
        fetchAllSupabasePages(url, key, 'files?select=object_key&object_key=like.vault/*'),
        fetchAllSupabasePages(url, key, 'vault_transfer_files?select=object_key,transfer_id&state=eq.pending').catch(() => []),
        fetchAllSupabasePages(url, key, 'vault_transfers?select=id&state=in.(queued,fetching,uploading,finalizing)').catch(() => []),
      ]);
      for (const r of fileRows) {
        if (r && r.object_key) knownKeys.add(r.object_key);
      }
      const activeTransferIds = new Set();
      for (const t of activeXferRows) {
        if (t && t.id) activeTransferIds.add(t.id);
      }
      for (const tf of pendingRows) {
        if (tf && tf.object_key && activeTransferIds.has(tf.transfer_id)) knownKeys.add(tf.object_key);
      }
    }
    const accounts = [];
    const orphans = [];
    let totalOrphanBytes = 0;
    for (const acct of pool.accounts) {
      if (typeof acct.listObjects !== 'function') {
        accounts.push({ id: acct.id, bucket: acct.bucket, error: 'listObjects unavailable' });
        continue;
      }
      try {
        const objs = await acct.listObjects('vault/');
        const acctOrphans = objs.filter(o => o && o.key && !knownKeys.has(o.key));
        const totalBytes = objs.reduce((s, o) => s + (Number(o.size) || 0), 0);
        const orphanBytes = acctOrphans.reduce((s, o) => s + (Number(o.size) || 0), 0);
        totalOrphanBytes += orphanBytes;
        accounts.push({ id: acct.id, bucket: acct.bucket, count: objs.length, totalBytes, orphanCount: acctOrphans.length, orphanBytes });
        for (const o of acctOrphans) orphans.push({ accountId: acct.id, key: o.key, size: Number(o.size) || 0 });
      } catch (err) {
        accounts.push({ id: acct.id, bucket: acct.bucket, error: safeError(err) });
      }
    }
    return { enabled: true, knownDbKeys: knownKeys.size, accounts, orphans, totalOrphans: orphans.length, totalOrphanBytes };
  }

  app.get('/api/admin/vault/orphans', asyncRoute(async (_req, res) => {
    res.json(await scanVaultOrphans());
  }));

  app.post('/api/admin/vault/orphans/purge', json, asyncRoute(async (req, res) => {
    const storage = getStorage();
    const pool = storage && (storage.hf || (typeof storage.hfPool === 'function' ? storage.hfPool() : null));
    if (!pool || typeof pool.removeObject !== 'function') return res.status(503).json({ error: 'Storage pool unavailable.' });
    const scan = await scanVaultOrphans();
    let deleted = 0;
    let freedBytes = 0;
    const failed = [];
    for (const o of scan.orphans) {
      try {
        await pool.removeObject(o.accountId, o.key, o.size);
        deleted += 1;
        freedBytes += o.size;
      } catch (err) {
        const status = Number(err && err.status);
        if (status === 404 || (err && err.code === 'NoSuchKey')) {
          deleted += 1;
          freedBytes += o.size;
        } else {
          failed.push({ accountId: o.accountId, key: o.key, error: safeError(err) });
        }
      }
    }
    record(req, 'admin.vault.orphans.purge', { deleted, freedBytes, failed: failed.length });
    res.json({ ok: true, deleted, freedBytes, failed });
  }));

  app.get('/api/admin/vault/membership', asyncRoute(async (req, res) => {
    const vaultUsage = require('./vault/usage');
    const target = await resolveVaultTarget(req.query.user || req.query.username || req.query.owner);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    const membership = await db.vaultMembership(target.owner);
    const snap = await vaultUsage.snapshot(target.owner);
    res.json({
      owner: target.owner,
      username: target.user ? target.user.username : null,
      role: target.user ? target.user.role : null,
      membership,
      usage: snap,
    });
  }));

  app.post('/api/admin/vault/membership', json, asyncRoute(async (req, res) => {
    const vaultPlans = require('./vault/plans');
    const vaultUsage = require('./vault/usage');
    const body = req.body || {};
    const target = await resolveVaultTarget(body.username || body.user || body.owner || body.ownerUserhash);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    const planCode = String(body.plan || body.planCode || '').trim();
    const rows = typeof db.vaultPlans === 'function' ? await db.vaultPlans() : [];
    const matched = (Array.isArray(rows) ? rows : []).find(r => r && r.code === planCode);
    let plan = matched ? vaultPlans.normalizePlan(matched) : null;
    if (!plan) {
      try { plan = vaultPlans.normalizePlan(vaultPlans.getPlan(planCode)); } catch { plan = null; }
    }
    if (!plan) return res.status(400).json({ error: 'Unknown vault plan.' });
    const now = Date.now();
    const periodStart = Number.isFinite(Number(body.periodStart)) && Number(body.periodStart) > 0 ? Number(body.periodStart) : now;
    const periodEnd = Number.isFinite(Number(body.periodEnd)) && Number(body.periodEnd) > periodStart
      ? Number(body.periodEnd)
      : now + 30 * 24 * 60 * 60 * 1000;
    const status = body.status === 'inactive' ? 'inactive' : 'active';
    const actor = (req.user && req.user.username) || (req.user && req.user.userhash) || 'admin';
    const membership = await db.vaultSetMembership({
      ownerHash: target.owner,
      planCode: plan.code,
      status,
      periodStart,
      periodEnd,
      source: 'admin',
      grantedBy: actor,
    });
    if (typeof db.vaultEvent === 'function') {
      await db.vaultEvent(target.owner, {
        type: 'admin.membership',
        data: { plan: plan.code, status, periodStart, periodEnd, actor },
      }).catch(() => {});
    }
    record(req, 'admin.vault.membership', {
      user: target.user ? target.user.username : target.owner.slice(0, 12),
      plan: plan.code,
      status,
    });
    const usage = await vaultUsage.snapshot(target.owner, { now });
    res.json({
      owner: target.owner,
      username: target.user ? target.user.username : null,
      membership,
      usage,
    });
  }));

  // Structured audit endpoint for the console (process-local ring buffer).
  app.use('/api/admin', (error, _req, res, _next) => {
    console.error('admin api error:', error);
    if (!res.headersSent) res.status(500).json({ error: safeError(error) });
  });
}

module.exports = { register, purgeFiles, deleteUserCompletely, TABLE_KEYS };
