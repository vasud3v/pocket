'use strict';

// /api/vault/* — the vault API. server.js only loads this module when
// VAULT_ENABLED=1, so an unflagged deployment has no vault routes at all.
//
// Auth mirrors the file API: a browser session (req.user from
// sessionMiddleware) or a personal token (Authorization: Bearer / X-API-Key).
// Every query downstream is scoped by the owner's userhash.

const express = require('express');
const apiTokens = require('../apiTokens');
const plans = require('./plans');
const usage = require('./usage');
const queue = require('./queue');
const tickets = require('./tickets');
const { VaultError } = require('./errors');
const { parseMagnet, isMagnetUrl, maskMagnet, torrentBufferToMagnet } = require('./magnet');
const { randomName } = require('../util');
const { config } = require('../config');
const { mediaConnectSrc } = require('../csp');

function backend() { return require('../dbAdapter'); }

// Shared across route registrations so server.js can invalidate it after legacy
// album mutations that change files.album_shared.
const vaultItemsCache = new Map();
const vaultAlbumsCache = new Map();
const ALBUMS_CACHE_TTL_MS = 10 * 1000;
function invalidateCaches() {
  vaultItemsCache.clear();
  vaultAlbumsCache.clear();
}

function vaultError(res, status, code, message, extra = {}) {
  return res.status(status).json({ error: { code, message, ...extra } });
}

const ERROR_STATUS = {
  invalid_url: 400, blocked_target: 400, invalid_kind: 400, invalid_cursor: 400, invalid_plan: 400,
  unauthorized: 401, forbidden: 403, plan_required: 403, quota_exceeded: 403,
  storage_exceeded: 403, too_many_transfers: 403, not_found: 404,
  too_large: 413, too_many_parts: 413, empty_file: 422, cancelled: 409, duplicate: 409,
  invalid_selection: 400, invalid_album: 400, album_full: 413,
  storage_unavailable: 503, storage_rejected: 502, source_unavailable: 502,
  source_denied: 502, source_missing: 502, source_rejected: 502,
};

function wrap(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(err => {
      if (res.headersSent) return next(err);
      const code = (err && err.code) || 'internal';
      const status = ERROR_STATUS[code];
      if (status) return vaultError(res, status, code, err.message || 'Vault request failed.');
      return next(err);
    });
  };
}

// Returns the caller's userhash, or null. A request with no credentials never
// touches the database.
async function ownerForRequest(req) {
  if (req.user && req.user.userhash) return req.user.userhash;
  const resolved = await apiTokens.resolveRequestToken(req);
  if (!resolved || resolved.invalid) return null;
  req.user = resolved.user;
  return resolved.user && resolved.user.userhash ? resolved.user.userhash : null;
}

function requireVaultUser(req, res, next) {
  ownerForRequest(req)
    .then(owner => {
      if (!owner) return vaultError(res, 401, 'unauthorized', 'Sign in to use the vault.');
      req.vaultOwner = owner;
      next();
    })
    .catch(next);
}

// Shape check only; DNS/private-address guarding belongs to the worker's
// resolveSafeTarget so a name that changes between submit and fetch is still
// checked at connection time.
function normalizeSourceUrl(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 4096) return null;
  if (isMagnetUrl(value)) {
    const magnet = parseMagnet(value);
    return magnet ? magnet.url : null;
  }
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url.toString();
}

const readJson = express.json({ limit: '16kb' });
function jsonBody(req, res, next) {
  readJson(req, res, err => {
    if (!err) return next();
    if (err.type === 'entity.parse.failed') {
      return vaultError(res, 400, 'invalid_url', 'Send a JSON body containing a url.');
    }
    if (err.type === 'entity.too.large') {
      return vaultError(res, 413, 'too_large', 'That request is too large.');
    }
    return next(err);
  });
}

function maskUrl(raw) {
  if (!raw) return raw;
  if (isMagnetUrl(raw)) return maskMagnet(raw);
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch { return raw; }
}

function publicTransfer(row, full = false) {
  if (!row) return row;
  const out = { ...row };
  if (!full && out.source_url) out.source_url = maskUrl(out.source_url);
  return out;
}

function publicPlan(plan) {
  return {
    code: plan.code,
    display_name: plan.displayName,
    monthly_fetch_bytes: plan.monthlyFetchBytes,
    soft_fetch_bytes: plan.softFetchBytes,
    storage_bytes: plan.storageBytes,
    max_file_bytes: plan.maxFileBytes,
    max_active_transfers: plan.maxActiveTransfers,
    delivery_bps: plan.deliveryBps,
    price_cents: plan.priceCents,
  };
}

function vaultOrigin(env) {
  const raw = String((env.VAULT_ORIGIN || env.PUBLIC_BASE_URL) || '').trim();
  if (!raw) throw new VaultError('internal', 'PUBLIC_BASE_URL or VAULT_ORIGIN is not configured.');
  return raw.replace(/\/+$/, '');
}

function register(app) {
  const router = express.Router();

  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Public plan catalog (authenticated like the rest of /api/vault).
  router.get('/plans', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const rows = await db.vaultPlans();
    const list = (Array.isArray(rows) && rows.length ? rows.map(plans.normalizePlan) : Object.values(plans.PLANS));
    res.json({ plans: list.map(publicPlan) });
  }));

  router.get('/usage', requireVaultUser, wrap(async (req, res) => {
    const snap = await usage.snapshot(req.vaultOwner);
    res.json(snap);
  }));

  /* ------------------------------ transfers ------------------------------ */

  function parseEd2kFileLink(raw) {
    const s = String(raw || '').trim();
    if (!/^ed2k:\/\//i.test(s)) return null;
    const m = /^ed2k:\/\/\|file\|([^|]+)\|(\d+)\|([a-f0-9]{32})\|/i.exec(s);
    if (!m) return { name: null, size: null, hash: null };
    let name = m[1];
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    return {
      name: String(name || '').slice(0, 120),
      size: Number(m[2]) || null,
      hash: m[3].toUpperCase(),
    };
  }

  function formatBytesShort(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
  }

  router.post('/transfers', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const body = req.body || {};
    const ed2k = parseEd2kFileLink(body.url);
    if (ed2k) {
      const parts = [];
      if (ed2k.name) parts.push(`"${ed2k.name}"`);
      if (ed2k.size) parts.push(formatBytesShort(ed2k.size));
      if (ed2k.hash) parts.push(`MD4 ${ed2k.hash.slice(0, 8)}…`);
      const detail = parts.length ? ` (${parts.join(', ')})` : '';
      return vaultError(
        res,
        400,
        'unsupported_ed2k',
        `That's an eD2k/eMule link${detail}, not a BitTorrent magnet. Use a magnet:? link, a .torrent file/URL, or a direct http(s):// URL.`,
      );
    }
    const url = normalizeSourceUrl(body.url);
    if (!url) return vaultError(res, 400, 'invalid_url', 'Enter a valid http(s) URL or magnet link.');
    const name = body.name ? String(body.name).slice(0, 200) : null;
    const idempotencyKey = (body.idempotencyKey || req.get('Idempotency-Key') || '').toString().trim().slice(0, 200) || null;
    // Duplicate/idempotent requests return the existing row before plan
    // limits are checked: they never create a new transfer or reservation.
    const db = backend();
    if (idempotencyKey) {
      const existing = await db.vaultGetTransferByIdempotency(req.vaultOwner, idempotencyKey);
      if (existing) {
        const item = await db.vaultGetItem(existing.item_id, req.vaultOwner, { includeDeleted: true });
        return res.status(200).json({ duplicate: true, reason: 'idempotency', transfer: publicTransfer(existing), item });
      }
    }
    const liveItem = await db.vaultGetItemLiveBySource(req.vaultOwner, 'url', url);
    if (liveItem) {
      const live = await db.vaultGetLiveTransferForItem(liveItem.id);
      if (live) {
        return res.status(200).json({ duplicate: true, reason: 'live_source', transfer: publicTransfer(live), item: liveItem });
      }
    }
    const gate = await usage.assertCanStartTransfer(req.vaultOwner);
    if (!gate.ok) return vaultError(res, ERROR_STATUS[gate.code] || 403, gate.code, gate.message);
    const result = await queue.enqueueTransfer({
      owner: req.vaultOwner, url, name, idempotencyKey,
    });
    if (result.duplicate) {
      return res.status(200).json({
        duplicate: true, reason: result.duplicateReason,
        transfer: publicTransfer(result.transfer),
        item: result.item,
      });
    }
    return res.status(202).json({
      transfer: publicTransfer(result.transfer),
      item: result.item,
    });
  }));

  const readTorrentRaw = express.raw({
    type: ['application/x-bittorrent', 'application/octet-stream'],
    limit: '10mb',
  });

  router.post('/torrents', requireVaultUser, (req, res, next) => {
    readTorrentRaw(req, res, err => {
      if (!err) return next();
      if (err.type === 'entity.too.large') {
        return vaultError(res, 413, 'too_large', 'That .torrent file is larger than 10 MB.');
      }
      return next(err);
    });
  }, wrap(async (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length < 16) {
      return vaultError(res, 400, 'invalid_url', 'Upload a valid .torrent file.');
    }
    const converted = torrentBufferToMagnet(buf);
    if (!converted || !converted.url) {
      return vaultError(res, 400, 'invalid_url', 'Could not read that .torrent file.');
    }
    const db = backend();
    const liveItem = await db.vaultGetItemLiveBySource(req.vaultOwner, 'url', converted.url);
    if (liveItem) {
      const live = await db.vaultGetLiveTransferForItem(liveItem.id);
      if (live) {
        return res.status(200).json({ duplicate: true, reason: 'live_source', transfer: publicTransfer(live), item: liveItem });
      }
    }
    const gate = await usage.assertCanStartTransfer(req.vaultOwner);
    if (!gate.ok) return vaultError(res, ERROR_STATUS[gate.code] || 403, gate.code, gate.message);
    const result = await queue.enqueueTransfer({
      owner: req.vaultOwner,
      url: converted.url,
      name: converted.name || null,
    });
    if (result.duplicate) {
      return res.status(200).json({
        duplicate: true,
        reason: result.duplicateReason,
        transfer: publicTransfer(result.transfer),
        item: result.item,
      });
    }
    return res.status(202).json({
      transfer: publicTransfer(result.transfer),
      item: result.item,
    });
  }));

  router.get('/transfers', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const full = req.query.full === '1';
    let rows = await db.vaultListTransfers(req.vaultOwner, { limit, active: req.query.active === '1' });
    if (req.query.state) {
      const wanted = String(req.query.state).split(',').map(s => s.trim()).filter(Boolean);
      rows = rows.filter(row => wanted.includes(row.state));
    }
    const itemTotals = new Map();
    const ACTIVE_STATES = new Set(['queued', 'fetching', 'uploading', 'finalizing']);
    const itemIds = [...new Set(
      rows
        .filter(row => row && ACTIVE_STATES.has(row.state) && row.item_id)
        .map(row => row.item_id)
    )];
    await Promise.all(itemIds.map(async (itemId) => {
      try {
        const item = await db.vaultGetItem(itemId, req.vaultOwner, { includeDeleted: true });
        if (item && Number(item.total_bytes) > 0) itemTotals.set(itemId, Number(item.total_bytes));
      } catch { /* best effort */ }
    }));
    res.json({
      transfers: rows.map(row => {
        const out = publicTransfer(row, full);
        if (itemTotals.has(row.item_id)) out.total_bytes = itemTotals.get(row.item_id);
        return out;
      }),
    });
  }));

  router.get('/transfers/:id', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const transfer = await db.vaultGetTransfer(req.params.id, req.vaultOwner);
    if (!transfer) return vaultError(res, 404, 'not_found', 'Transfer not found.');
    const item = await db.vaultGetItem(transfer.item_id, req.vaultOwner, { includeDeleted: true });
    const files = await db.vaultListTransferFiles(transfer.id);
    const full = req.query.full === '1';
    const out = publicTransfer(transfer, full);
    if (item && Number(item.total_bytes) > 0) out.total_bytes = Number(item.total_bytes);
    res.json({ transfer: out, item, files });
  }));

  router.post('/transfers/:id/retry', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    const existing = await db.vaultGetTransfer(req.params.id, req.vaultOwner);
    if (!existing) return vaultError(res, 404, 'not_found', 'Transfer not found.');
    if (!['failed', 'cancelled'].includes(existing.state)) {
      return vaultError(res, 409, 'duplicate', 'That transfer is already running or finished.');
    }
    if (!existing.source_url) {
      return vaultError(res, 400, 'invalid_url', 'No saved source link is available for this transfer.');
    }
    const row = await db.vaultRetryTransfer(existing.id, req.vaultOwner);
    res.status(202).json({ ok: true, state: row ? row.state : 'queued', transfer: publicTransfer(row) });
  }));

  router.delete('/transfers/:id', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const existing = await db.vaultGetTransfer(req.params.id, req.vaultOwner);
    if (!existing) return vaultError(res, 404, 'not_found', 'Transfer not found.');
    if (['done', 'failed', 'cancelled'].includes(existing.state)) {
      return vaultError(res, 409, 'duplicate', 'That transfer has already finished.');
    }
    const row = await queue.cancelTransfer(existing.id, req.vaultOwner);
    res.status(202).json({ state: row && row.state === 'cancelled' ? 'cancelled' : 'cancelling', transfer: publicTransfer(row) });
  }));

  /* -------------------------------- items -------------------------------- */

  async function attachFiles(db, owner, rows) {
    if (!rows || !rows.length) return [];
    if (typeof db.vaultItemFilesForItems === 'function') {
      const rowsFiles = await db.vaultItemFilesForItems(owner, rows.map(item => item.id));
      const byItem = new Map();
      for (const row of rowsFiles || []) {
        const itemId = row.vault_item_id || row.item_id;
        if (!itemId) continue;
        const file = { ...row };
        delete file.vault_item_id;
        delete file.item_id;
        if (!byItem.has(itemId)) byItem.set(itemId, []);
        byItem.get(itemId).push(file);
      }
      return rows.map(item => ({ ...item, files: byItem.get(item.id) || [] }));
    }
    const out = [];
    for (const item of rows) {
      const files = await db.vaultItemFiles(item.id, owner);
      out.push({ ...item, files });
    }
    return out;
  }

  const itemsCache = vaultItemsCache;
  const ITEMS_CACHE_TTL_MS = 5 * 1000;
  const ITEMS_CACHE_MAX = 150;

  router.get('/items', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    if (req.query.since !== undefined) {
      const sinceRaw = String(req.query.since);
      const sinceMs = /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw);
      if (!Number.isFinite(sinceMs)) return vaultError(res, 400, 'invalid_cursor', 'since must be an ISO date or epoch milliseconds.');
      let afterUpdatedAt = null;
      let afterId = null;
      if (req.query.cursor) {
        if (!/^\d+:[A-Za-z0-9_-]+$/.test(String(req.query.cursor))) {
          return vaultError(res, 400, 'invalid_cursor', 'Malformed cursor.');
        }
        const [ts, id] = String(req.query.cursor).split(':');
        afterUpdatedAt = Number(ts);
        afterId = id;
      }
      const items = await db.vaultListItemsSince(req.vaultOwner, { since: sinceMs, afterUpdatedAt, afterId, limit });
      const last = items[items.length - 1];
      const nextCursor = items.length === limit && last ? `${last.updated_at}:${last.id}` : null;
      return res.json({ items: await attachFiles(db, req.vaultOwner, items), nextCursor, since: sinceMs });
    }
    const trashed = req.query.trashed === '1';
    const q = req.query.q ? String(req.query.q).slice(0, 200) : '';
    const before = req.query.before ? Number(req.query.before) : null;
    const cacheKey = `${req.vaultOwner}:${trashed ? 1 : 0}:${limit}:${before || ''}:${q}`;
    if (req.query.fresh !== '1') {
      const hit = itemsCache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        res.setHeader('Cache-Control', 'private, max-age=3, stale-while-revalidate=15');
        res.setHeader('X-Mew-Cache', 'hit');
        return res.json(hit.payload);
      }
      if (hit) itemsCache.delete(cacheKey);
    }
    const rows = await db.vaultListItems(req.vaultOwner, {
      trashed,
      q,
      limit,
      before,
    });
    const payload = { items: await attachFiles(db, req.vaultOwner, rows) };
    itemsCache.set(cacheKey, { payload, expiresAt: Date.now() + ITEMS_CACHE_TTL_MS });
    while (itemsCache.size > ITEMS_CACHE_MAX) {
      itemsCache.delete(itemsCache.keys().next().value);
    }
    res.setHeader('Cache-Control', 'private, max-age=3, stale-while-revalidate=15');
    res.setHeader('X-Mew-Cache', 'miss');
    res.json(payload);
  }));

  /* ------------------------------- albums -------------------------------- */

  async function allocateAlbumShort(db) {
    for (let i = 0; i < 60; i++) {
      const short = randomName(6);
      if (!await db.getAlbum(short)) return short;
    }
    throw new VaultError('internal', 'Could not allocate an album id.');
  }

  router.get('/albums', requireVaultUser, wrap(async (req, res) => {
    const cached = vaultAlbumsCache.get(req.vaultOwner);
    if (req.query.fresh !== '1' && cached && cached.expiresAt > Date.now()) {
      res.setHeader('X-Mew-Cache', 'hit');
      return res.json(cached.payload);
    }
    const db = backend();
    const [rows, counts] = await Promise.all([
      db.albumsByOwner(req.vaultOwner),
      typeof db.albumCountsByOwner === 'function'
        ? Promise.resolve().then(() => db.albumCountsByOwner(req.vaultOwner))
        : Promise.resolve(null),
    ]);
    let albums;
    if (counts) {
      albums = (rows || []).map(album => ({
        short: album.short,
        title: album.title,
        description: album.description,
        createdAt: album.created_at,
        fileCount: Number(counts[album.short]) || 0,
      }));
    } else {
      albums = await Promise.all((rows || []).map(async album => ({
        short: album.short,
        title: album.title,
        description: album.description,
        createdAt: album.created_at,
        fileCount: await Promise.resolve().then(() => db.albumCount(album.short)).catch(() => 0),
      })));
    }
    const payload = { albums };
    vaultAlbumsCache.set(req.vaultOwner, { payload, expiresAt: Date.now() + ALBUMS_CACHE_TTL_MS });
    while (vaultAlbumsCache.size > 150) vaultAlbumsCache.delete(vaultAlbumsCache.keys().next().value);
    res.setHeader('X-Mew-Cache', 'miss');
    res.json(payload);
  }));

  router.get('/albums/:short/files', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const album = await db.getAlbum(String(req.params.short || ''));
    if (!album || !album.owner_hash || album.owner_hash !== req.vaultOwner) {
      return vaultError(res, 404, 'not_found', 'Album not found.');
    }
    const files = await db.albumFileNames(album.short);
    res.json({
      album: { short: album.short, title: album.title, description: album.description },
      files,
      fileCount: files.length,
    });
  }));

  router.get('/items/:id', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const item = await db.vaultGetItem(req.params.id, req.vaultOwner, { includeDeleted: true });
    if (!item) return vaultError(res, 404, 'not_found', 'Item not found.');
    const files = await db.vaultItemFiles(item.id, req.vaultOwner);
    res.json({ item, files, playback: null });
  }));

  router.patch('/items/:id', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    const existing = await db.vaultGetItem(req.params.id, req.vaultOwner);
    if (!existing) return vaultError(res, 404, 'not_found', 'Item not found.');
    const title = req.body && req.body.title !== undefined ? String(req.body.title).trim() : '';
    if (!title || title.length > 200) return vaultError(res, 400, 'invalid_url', 'Title must be 1 to 200 characters.');
    const item = await db.vaultUpdateItem(existing.id, req.vaultOwner, { title });
    res.json({ item });
  }));

  async function purgeVaultItemNow(db, itemId, owner) {
    const files = await db.vaultFilesForItemAll(itemId, owner);
    const storage = require('../storage').getStorage();
    const pool = storage && (storage.hf || (typeof storage.hfPool === 'function' ? storage.hfPool() : null));
    for (const file of files || []) {
      if (file && file.storage === 'hf' && file.object_key && pool) {
        if (typeof pool.removeObject === 'function') {
          try {
            await pool.removeObject(file.account_id, file.object_key, Number(file.size) || 0);
          } catch (err) {
            const status = Number(err && err.status);
            if (status !== 404 && !(err && err.code === 'NoSuchKey')) {
              throw new Error(`Could not remove object from storage: ${err && err.message || 'unknown error'}`);
            }
          }
        }
      }
      if (file && file.storage === 'discord' && storage && typeof storage.remove === 'function') {
        await Promise.resolve(storage.remove(file)).catch(() => {});
      }
      if (file && file.name) {
        const mediaCache = require('../mediaCache');
        if (typeof mediaCache.invalidate === 'function') {
          await Promise.resolve(mediaCache.invalidate(file.name, { purge: true, row: file })).catch(() => {});
        }
        try {
          const storyboard = require('../storyboard');
          if (typeof storyboard.forget === 'function') await Promise.resolve(storyboard.forget(file.name)).catch(() => {});
        } catch { /* best effort */ }
      }
    }
    await db.vaultPurgeItem(itemId, owner);
  }

  router.delete('/items/:id', requireVaultUser, wrap(async (req, res) => {
    const db = backend();
    const permanent = req.query.permanent === '1' || req.query.permanent === 'true';
    if (permanent) {
      const existing = await db.vaultGetItem(req.params.id, req.vaultOwner, { includeDeleted: true });
      if (!existing) return vaultError(res, 404, 'not_found', 'Item not found.');
      const live = await db.vaultGetLiveTransferForItem(existing.id);
      if (live && typeof db.vaultCancelTransfer === 'function') {
        await Promise.resolve(db.vaultCancelTransfer(live.id, req.vaultOwner)).catch(() => {});
      }
      await purgeVaultItemNow(db, existing.id, req.vaultOwner);
      invalidateCaches();
      return res.json({ ok: true, purged: true });
    }
    const existing = await db.vaultGetItem(req.params.id, req.vaultOwner);
    if (!existing) return vaultError(res, 404, 'not_found', 'Item not found.');
    const files = await db.vaultFilesForItemAll(existing.id, req.vaultOwner);
    const live = await db.vaultGetLiveTransferForItem(existing.id);
    if (live && typeof db.vaultCancelTransfer === 'function') {
      await Promise.resolve(db.vaultCancelTransfer(live.id, req.vaultOwner)).catch(() => {});
    }
    await db.vaultSoftDeleteItem(existing.id, req.vaultOwner);
    const mediaCache = require('../mediaCache');
    for (const file of files || []) {
      if (file && file.name && typeof mediaCache.invalidate === 'function') {
        await Promise.resolve(mediaCache.invalidate(file.name, { purge: true, row: file })).catch(() => {});
      }
    }
    invalidateCaches();
    res.status(202).json({ ok: true });
  }));

  router.post('/trash/empty', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    let purged = 0;
    for (let page = 0; page < 50; page++) {
      const rows = await db.vaultListItems(req.vaultOwner, { trashed: true, limit: 100 });
      if (!Array.isArray(rows) || !rows.length) break;
      for (const item of rows) {
        await purgeVaultItemNow(db, item.id, req.vaultOwner);
        purged += 1;
      }
    }
    invalidateCaches();
    res.json({ ok: true, purged });
  }));

  router.post('/items/:id/restore', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    const item = await db.vaultGetItem(req.params.id, req.vaultOwner, { includeDeleted: true });
    if (!item || !item.deleted_at) return vaultError(res, 404, 'not_found', 'Item is not in the trash.');
    const trashDays = Number(process.env.VAULT_TRASH_DAYS);
    const days = Number.isFinite(trashDays) && trashDays > 0 ? trashDays : 30;
    if (Number(item.deleted_at) < Date.now() - days * 24 * 60 * 60 * 1000) {
      return vaultError(res, 409, 'cancelled', 'The trash window for this item has passed.');
    }
    await db.vaultRestoreItem(item.id, req.vaultOwner);
    invalidateCaches();
    res.json({ item: await db.vaultGetItem(item.id, req.vaultOwner) });
  }));

  /* ------------------------------- tickets ------------------------------- */

  router.post('/files/:name/ticket', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    const name = String(req.params.name || '');
    const kind = (req.body && req.body.kind) || 'stream';
    if (!tickets.KINDS.has(kind)) return vaultError(res, 400, 'invalid_kind', 'Ticket kind must be stream, download, or hls.');
    if (kind === 'hls') return vaultError(res, 400, 'invalid_kind', 'HLS delivery is not enabled for vault items; use stream or download.');
    const file = await db.getFile(name);
    if (!file || file.visibility === 'public' || file.deleted_at || !file.vault_item_id || file.owner_hash !== req.vaultOwner) {
      return vaultError(res, 404, 'not_found', 'File not found.');
    }
    const item = await db.vaultGetItem(file.vault_item_id, req.vaultOwner, { includeDeleted: true });
    if (!item || item.deleted_at || item.status === 'takedown') {
      return vaultError(res, 404, 'not_found', 'File not found.');
    }
    const origin = vaultOrigin(process.env);
    const now = Date.now();
    const ttlRaw = Number(process.env.VAULT_TICKET_TTL || 600);
    const ttl = Math.min(Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 600, tickets.MAX_TTL_SECONDS);
    const token = tickets.mintTicket({
      fid: name, item: item.id, kind, oid: req.vaultOwner, exp: now + ttl * 1000,
    }, { secret: process.env.VAULT_URL_SECRET, now, ttlSeconds: ttl });
    const ticket = tickets.verifyTicket(token, { secret: process.env.VAULT_URL_SECRET, now });
    const url = kind === 'hls'
      ? `${origin}/vault/hls/${token}/master.m3u8`
      : `${origin}/vault/media/${token}`;
    const previewReady = kind === 'stream' && file.preview_status === 'ready' && Boolean(file.preview_key);
    res.json({
      url,
      expiresAt: ticket ? ticket.exp : now + ttl * 1000,
      previewStatus: file.preview_status || null,
      previewMime: previewReady ? (file.preview_mime || 'video/mp4') : null,
      mime: previewReady ? (file.preview_mime || 'video/mp4') : (file.mime || null),
    });
  }));

  router.post('/items/:id/publish', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const db = backend();
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const item = await db.vaultGetItem(req.params.id, req.vaultOwner, { includeDeleted: true });
    if (!item || item.deleted_at || item.status === 'takedown') {
      return vaultError(res, 404, 'not_found', 'Item not found.');
    }

    let requestedFileNames = null;
    if (body.fileNames !== undefined && body.fileNames !== null) {
      if (!Array.isArray(body.fileNames)) {
        return vaultError(res, 400, 'invalid_selection', 'fileNames must be an array of file names.');
      }
      const clean = body.fileNames.map(n => (typeof n === 'string' ? n.trim() : ''));
      if (!clean.length || clean.some(n => !n)) {
        return vaultError(res, 400, 'invalid_selection', 'Select at least one valid file to add.');
      }
      requestedFileNames = [...new Set(clean)];
    }

    const albumShort = typeof body.albumShort === 'string' ? body.albumShort.trim() : '';
    const newAlbumInput = body.newAlbum && typeof body.newAlbum === 'object' && !Array.isArray(body.newAlbum) ? body.newAlbum : null;
    if (body.newAlbum !== undefined && body.newAlbum !== null && !newAlbumInput) {
      return vaultError(res, 400, 'invalid_album', 'Provide a title for the new album.');
    }
    if (albumShort && newAlbumInput) {
      return vaultError(res, 400, 'invalid_album', 'Choose an existing album or create a new one, not both.');
    }
    if (!albumShort && !newAlbumInput) {
      return vaultError(res, 400, 'invalid_album', 'Choose an album for these files.');
    }

    let createdShort = null;
    let targetShort = albumShort;
    if (newAlbumInput) {
      const title = String(newAlbumInput.title || '').trim().slice(0, 200);
      const description = String(newAlbumInput.description || newAlbumInput.desc || '').trim().slice(0, 2000);
      if (!title) return vaultError(res, 400, 'invalid_album', 'A new album needs a title.');
      createdShort = await allocateAlbumShort(db);
      targetShort = createdShort;
      await db.createAlbum({ short: createdShort, ownerHash: req.vaultOwner, title, description });
    }

    let result;
    try {
      result = await db.vaultPublishFilesToAlbum({
        ownerHash: req.vaultOwner,
        albumShort: targetShort,
        itemId: item.id,
        fileNames: requestedFileNames,
        maxFiles: config.albumMaxFiles,
      });
    } catch (err) {
      if (createdShort) await Promise.resolve(db.deleteAlbum(createdShort)).catch(() => {});
      throw err;
    }
    if (!result || !result.ok) {
      if (createdShort) await Promise.resolve(db.deleteAlbum(createdShort)).catch(() => {});
      const code = result && result.code ? result.code : 'internal';
      const status = ERROR_STATUS[code] || 500;
      return vaultError(res, status, code, (result && result.message) || 'Could not add those files to the album.');
    }

    const targetAlbum = result.album || await db.getAlbum(targetShort);
    const published = Array.isArray(result.published) ? result.published : [];
    const added = Array.isArray(result.added) ? result.added : published;
    const alreadyInAlbum = Array.isArray(result.alreadyInAlbum) ? result.alreadyInAlbum : [];
    const mediaCache = require('../mediaCache');
    if (typeof mediaCache.invalidate === 'function') {
      for (const name of published) {
        await Promise.resolve(mediaCache.invalidate(name)).catch(() => {});
      }
    }
    invalidateCaches();
    if (typeof db.vaultEvent === 'function') {
      await Promise.resolve(db.vaultEvent(req.vaultOwner, {
        itemId: item.id,
        type: 'publish',
        data: {
          files: added,
          selected: published,
          alreadyInAlbum,
          albumShort: targetAlbum ? targetAlbum.short : targetShort,
          newAlbum: Boolean(newAlbumInput),
        },
      })).catch(() => {});
    }
    const origin = vaultOrigin(process.env);
    const firstFile = added[0] || published[0] || null;
    res.json({
      ok: true,
      files: published,
      added,
      alreadyInAlbum,
      albumShort: targetAlbum ? targetAlbum.short : targetShort,
      albumTitle: targetAlbum ? targetAlbum.title : null,
      albumFileCount: Number.isFinite(Number(result.albumFileCount)) ? Number(result.albumFileCount) : null,
      albumUrl: `${origin}/a/${encodeURIComponent(targetAlbum ? targetAlbum.short : targetShort)}`,
      url: firstFile ? `${origin}/files/${encodeURIComponent(firstFile)}` : null,
    });
  }));

  /* -------------------------------- admin -------------------------------- */

  router.post('/admin/membership', requireVaultUser, jsonBody, wrap(async (req, res) => {
    const adminAuth = require('../adminAuth');
    if (!adminAuth.isAdmin(req)) return vaultError(res, 403, 'forbidden', 'Admin access is required.');
    const db = backend();
    const body = req.body || {};
    let owner = body.ownerUserhash || body.owner || null;
    if (!owner && body.username) {
      const user = await db.findUserByName(String(body.username));
      if (!user) return vaultError(res, 404, 'not_found', 'User not found.');
      owner = user.userhash;
    }
    if (!owner) return vaultError(res, 400, 'invalid_url', 'Send an owner userhash or a username.');
    const planCode = String(body.plan || body.planCode || '').trim();
    let plan;
    try {
      const rows = await db.vaultPlans();
      plan = rows.find(row => row.code === planCode)
        ? plans.normalizePlan(rows.find(row => row.code === planCode))
        : plans.normalizePlan(plans.getPlan(planCode));
    } catch {
      return vaultError(res, 400, 'invalid_plan', 'Unknown plan code.');
    }
    if (!plan) return vaultError(res, 400, 'invalid_plan', 'Unknown plan code.');
    const now = Date.now();
    const periodStart = Number.isFinite(Number(body.periodStart)) && body.periodStart ? Number(body.periodStart) : now;
    const periodEnd = Number.isFinite(Number(body.periodEnd)) && body.periodEnd ? Number(body.periodEnd) : now + 30 * 24 * 60 * 60 * 1000;
    if (periodEnd <= periodStart) return vaultError(res, 400, 'invalid_plan', 'periodEnd must be after periodStart.');
    const status = body.status === 'inactive' ? 'inactive' : 'active';
    const membership = await db.vaultSetMembership({
      ownerHash: String(owner), planCode: plan.code, status, periodStart, periodEnd,
      source: 'admin', grantedBy: req.vaultOwner,
    });
    await db.vaultEvent(String(owner), {
      type: 'admin.membership',
      data: { plan: plan.code, status, periodStart, periodEnd, actor: req.vaultOwner },
    });
    const snap = await usage.snapshot(String(owner), { now });
    res.json({ membership, usage: snap });
  }));

  // Standalone owner-authenticated Vault watch page — matches /files/:name
  // cinema player layout identically, with Prev/Next pack nav and Download.
  app.get('/vault/watch/:name', wrap(async (req, res) => {
    if (!req.user || !req.user.userhash) {
      return res.redirect(302, '/user/login.php');
    }
    const owner = req.user.userhash;
    const db = backend();
    const name = String(req.params.name || '');
    const file = await db.getFile(name);
    if (!file || file.deleted_at || !file.vault_item_id || file.owner_hash !== owner) {
      return res.status(404).type('text/plain').send('Vault video not found.');
    }
    const item = await db.vaultGetItem(file.vault_item_id, owner, { includeDeleted: true });
    if (!item || item.deleted_at || item.status === 'takedown') {
      return res.status(404).type('text/plain').send('Vault video not found.');
    }
    const origin = vaultOrigin(process.env);
    const now = Date.now();
    const ttlRaw = Number(process.env.VAULT_TICKET_TTL || 1800);
    const ttl = Math.min(Math.max(Number.isFinite(ttlRaw) ? ttlRaw : 1800, 300), tickets.MAX_TTL_SECONDS);
    const streamToken = tickets.mintTicket({
      fid: name, item: item.id, kind: 'stream', oid: owner, exp: now + ttl * 1000,
    }, { secret: process.env.VAULT_URL_SECRET, now, ttlSeconds: ttl });
    const dlToken = tickets.mintTicket({
      fid: name, item: item.id, kind: 'download', oid: owner, exp: now + ttl * 1000,
    }, { secret: process.env.VAULT_URL_SECRET, now, ttlSeconds: ttl });
    const streamUrl = `${origin}/vault/media/${streamToken}`;
    const downloadUrl = `${origin}/vault/media/${dlToken}`;

    const previewReady = file.preview_status === 'ready' && Boolean(file.preview_key);
    const servedMime = previewReady ? (file.preview_mime || 'video/mp4') : (file.mime || '');
    const siblings = (await db.vaultItemFiles(item.id, owner) || []).filter(f => (
      /^video\//i.test(String(f.mime || '')) || /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ogv|ts|mts|m2ts)$/i.test(String(f.name || ''))
    ));
    const idx = siblings.findIndex(f => f.name === name);
    const prevFile = idx > 0 ? siblings[idx - 1] : null;
    const nextFile = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;

    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const title = esc(file.original_name || file.name);
    const nonce = require('crypto').randomBytes(16).toString('base64');
    const navLinks = [
      `<a href="${esc(downloadUrl)}">Download</a>`,
      prevFile ? `<a href="/vault/watch/${encodeURIComponent(prevFile.name)}">&lsaquo; Prev</a>` : '',
      nextFile ? `<a href="/vault/watch/${encodeURIComponent(nextFile.name)}">Next &rsaquo;</a>` : '',
      `<a href="/vault">Back to Vault</a>`,
    ].filter(Boolean).join('');
    const mimeAttr = servedMime ? ` data-mime="${esc(servedMime)}"` : '';
    const origAttr = !previewReady && file.original_name ? ` data-original-name="${esc(file.original_name)}"` : '';
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#221d27">
<title>${title} · Vault · MewPocket</title>
<link rel="icon" type="image/svg+xml" href="/assets/mewpocket.svg?v=2">
<link rel="stylesheet" href="/vendor/plyr.css?v=3.7.8">
<link rel="stylesheet" href="/timeline.css?v=mewpocket-11">
<link rel="stylesheet" href="/player.css?v=mewpocket-18">
<style>
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:24px 16px;display:flex;align-items:center;justify-content:center;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:radial-gradient(1100px 640px at 50% -12%,#2b1c34 0%,#171120 52%,#0b0810 100%)}
main{width:min(1040px,100%);margin:0 auto}
figure{margin:0}
.plyr{background:#050308}
figcaption{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:14px 4px 0}
figcaption .name{font-size:14.5px;font-weight:650;line-height:1.35;word-break:break-all;color:rgba(255,255,255,.95)}
figcaption h1{margin:0}
figcaption nav{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
figcaption nav a{display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(255,255,255,.06);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;transition:background-color .16s ease,border-color .16s ease}
figcaption nav a:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.24)}
figcaption nav a:first-child{background:#f472b6;border-color:transparent;color:#1a1020;font-weight:700}
figcaption nav a:first-child:hover{background:#f9a8d4}
.badge{display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(245,158,11,.18);border:1px solid rgba(245,158,11,.4);color:#fcd34d;vertical-align:middle}
</style>
</head>
<body class="watch-page">
<main>
<figure>
<video class="plyr-player" controls playsinline preload="auto" data-mwp-file="${esc(name)}"${mimeAttr}${origAttr} src="${esc(streamUrl)}"></video>
<figcaption><h1 class="name">${title}${!previewReady && /\.(ts|mts|m2ts)$/i.test(name) ? '<span class="badge">Processing</span>' : ''}</h1><nav>${navLinks}</nav></figcaption>
</figure>
</main>
<script src="/vendor/plyr.min.js?v=3.7.8" defer></script>
<script src="/vendor/hls.min.js?v=1.6.15" defer></script>
<script src="/vendor/mpegts.min.js?v=1.7.3" defer></script>
<script src="/timeline.js?v=mewpocket-14" defer></script>
<script src="/subtitles-ui.js?v=1" defer></script>
<script src="/upscaler.js?v=2" defer></script>
<script src="/watch-bar.js?v=3" defer></script>
<script src="/continue-watching.js?v=2" defer></script>
<script src="/recommendations.js?v=3" defer></script>
<script src="/player-init.js?v=19" defer></script>
<script nonce="${nonce}">
document.addEventListener('DOMContentLoaded',function(){
  if(window.MewPlayer){window.MewPlayer.scan(document);}
});
</script>
</body>
</html>`;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src ${mediaConnectSrc().join(' ')}; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).type('text/html; charset=utf-8').send(html);
  }));

  app.use('/api/vault', router);
}

module.exports = {
  register,
  requireVaultUser,
  ownerForRequest,
  normalizeSourceUrl,
  vaultOrigin,
  invalidateCaches,
};
