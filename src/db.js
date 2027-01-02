'use strict';

const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { config } = require('./config');

let db = null;

function getDb() {
  if (db) return db;
  fs.mkdirSync(config.tmpDir, { recursive: true });
  db = new DatabaseSync(config.dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    -- Several upload sessions finish at once; a write that finds the database
    -- mid-checkpoint should wait instead of failing the request.
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      userhash      TEXT NOT NULL UNIQUE,
      created_at    INTEGER NOT NULL,
      role          TEXT NOT NULL DEFAULT 'user'
    );

    CREATE TABLE IF NOT EXISTS files (
      name           TEXT PRIMARY KEY,
      owner_hash     TEXT,
      original_name  TEXT NOT NULL,
      mime           TEXT NOT NULL,
      size           INTEGER NOT NULL,
      sha256         TEXT,
      uploaded_at    INTEGER NOT NULL,
      expires_at     INTEGER,
      bot_id         TEXT,
      channel_id     TEXT,
      message_id     TEXT,
      attachment_id  TEXT,
      cdn_url        TEXT,
      cdn_expires_at INTEGER,
      status         TEXT NOT NULL DEFAULT 'ready',
      storage        TEXT NOT NULL DEFAULT 'discord',
      account_id     TEXT,
      object_key     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner_hash);

    CREATE TABLE IF NOT EXISTS albums (
      short       TEXT PRIMARY KEY,
      owner_hash  TEXT,
      title       TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS album_files (
      album_short TEXT NOT NULL,
      file_name   TEXT NOT NULL,
      position    INTEGER NOT NULL,
      PRIMARY KEY (album_short, file_name)
    );
    CREATE INDEX IF NOT EXISTS idx_album_files ON album_files(album_short, position);

    CREATE TABLE IF NOT EXISTS sessions (
      token      TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    -- Personal API tokens (ShareX, scripts, CLI). Only the SHA-256 of the
    -- token is stored; the plaintext is shown once when it is created.
    CREATE TABLE IF NOT EXISTS api_tokens (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      INTEGER NOT NULL,
      label        TEXT NOT NULL DEFAULT '',
      token_hash   TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      email      TEXT NOT NULL,
      body       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS upload_jobs (
      job_id        TEXT PRIMARY KEY,
      node_id       TEXT NOT NULL,
      bot_id        TEXT,
      channel_id    TEXT,
      staged_path   TEXT NOT NULL,
      owner_hash    TEXT,
      original_name TEXT NOT NULL,
      mime          TEXT NOT NULL,
      size          INTEGER NOT NULL,
      expires_at    INTEGER,
      status        TEXT NOT NULL DEFAULT 'queued',
      attempts      INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT,
      file_name     TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON upload_jobs(status);

    CREATE TABLE IF NOT EXISTS conversion_jobs (
      name          TEXT PRIMARY KEY,
      plan          TEXT,
      size          INTEGER NOT NULL DEFAULT 0,
      state         TEXT NOT NULL DEFAULT 'pending',
      lease_until   INTEGER NOT NULL DEFAULT 0,
      attempts      INTEGER NOT NULL DEFAULT 0,
      checkpoint    TEXT,
      last_error    TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversion_state ON conversion_jobs(state, lease_until);
    CREATE TABLE IF NOT EXISTS discord_hls_segments (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name      TEXT NOT NULL,
      quality        INTEGER NOT NULL,
      seg_index      INTEGER NOT NULL,
      duration_sec   REAL NOT NULL DEFAULT 0,
      size_bytes     INTEGER NOT NULL DEFAULT 0,
      bot_id         TEXT NOT NULL,
      channel_id     TEXT NOT NULL,
      message_id     TEXT NOT NULL,
      attachment_id  TEXT,
      cdn_url        TEXT,
      cdn_expires_at INTEGER,
      created_at     INTEGER NOT NULL,
      UNIQUE (file_name, quality, seg_index)
    );
    CREATE TABLE IF NOT EXISTS video_subtitles (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      file_name       TEXT NOT NULL,
      lang            TEXT NOT NULL DEFAULT 'und',
      label           TEXT NOT NULL DEFAULT 'Auto',
      source          TEXT NOT NULL DEFAULT 'tinyasr',
      status          TEXT NOT NULL DEFAULT 'pending',
      vtt_content     TEXT,
      transcript_text TEXT,
      speech_ratio    REAL,
      word_count      INTEGER NOT NULL DEFAULT 0,
      duration_s      INTEGER NOT NULL DEFAULT 0,
      engine_version  TEXT,
      locked_by       TEXT,
      locked_at       INTEGER,
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      UNIQUE (file_name, lang, source)
    );
    CREATE INDEX IF NOT EXISTS idx_video_subtitles_file ON video_subtitles(file_name, status);
    CREATE INDEX IF NOT EXISTS idx_video_subtitles_claim ON video_subtitles(status, locked_at);
    CREATE TABLE IF NOT EXISTS nodes (
      node_id        TEXT PRIMARY KEY,
      hostname       TEXT NOT NULL,
      web_url        TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'up',
      pending        INTEGER NOT NULL DEFAULT 0,
      active         INTEGER NOT NULL DEFAULT 0,
      draining       INTEGER NOT NULL DEFAULT 0,
      staged_bytes   INTEGER NOT NULL DEFAULT 0,
      staged_files   INTEGER NOT NULL DEFAULT 0,
      last_heartbeat INTEGER
    );

    -- Aggregate watch/rewind density per video: the "most replayed" mountain.
    -- 100 buckets over the duration, stored as a small JSON array of weights.
    CREATE TABLE IF NOT EXISTS video_heatmap (
      name       TEXT PRIMARY KEY,
      duration   REAL NOT NULL DEFAULT 0,
      buckets    TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS upload_journal (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id     TEXT NOT NULL,
      file_name  TEXT,
      stage      TEXT NOT NULL,
      error      TEXT,
      metadata   TEXT,
      attempts   INTEGER NOT NULL DEFAULT 0,
      resolved   INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_journal_unresolved
      ON upload_journal(resolved);

  `);
  migrateUsersTable();
  migrateFilesTable();
  migrateNodesTable();
  migrateJobsTable();
  migrateVault();
  return db;
}

// Vault is additive. It is local to this SQLite file for tests and dev; the
// production hub uses the Postgres migration in supabase/migrations/015.
function migrateVault() {
  const columns = new Set(db.prepare('PRAGMA table_info(files)').all().map(row => row.name));
  if (!columns.has('visibility')) db.exec("ALTER TABLE files ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'");
  if (!columns.has('vault_item_id')) db.exec('ALTER TABLE files ADD COLUMN vault_item_id TEXT');
  if (!columns.has('deleted_at')) db.exec('ALTER TABLE files ADD COLUMN deleted_at INTEGER');
  if (!columns.has('original_deleted_at')) db.exec('ALTER TABLE files ADD COLUMN original_deleted_at INTEGER');
  let addedAlbumShared = false;
  if (!columns.has('album_shared')) {
    db.exec('ALTER TABLE files ADD COLUMN album_shared INTEGER NOT NULL DEFAULT 0');
    addedAlbumShared = true;
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_files_vault_item ON files(vault_item_id);

    CREATE TABLE IF NOT EXISTS vault_plans (
      code                TEXT PRIMARY KEY,
      display_name        TEXT NOT NULL,
      monthly_fetch_bytes INTEGER NOT NULL,
      soft_fetch_bytes    INTEGER NOT NULL,
      storage_bytes       INTEGER NOT NULL,
      max_file_bytes      INTEGER NOT NULL,
      max_active_transfers INTEGER NOT NULL DEFAULT 1,
      delivery_bps        INTEGER NOT NULL DEFAULT 0,
      price_cents         INTEGER NOT NULL DEFAULT 0,
      created_at          INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vault_memberships (
      owner_hash   TEXT PRIMARY KEY,
      plan_code    TEXT NOT NULL,
      status       TEXT NOT NULL,
      period_start INTEGER NOT NULL,
      period_end   INTEGER NOT NULL,
      source       TEXT NOT NULL DEFAULT 'admin',
      granted_by   TEXT,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vault_items (
      id              TEXT PRIMARY KEY,
      owner_hash      TEXT NOT NULL,
      title           TEXT NOT NULL,
      source_kind     TEXT NOT NULL DEFAULT 'url',
      source_url      TEXT,
      status          TEXT NOT NULL DEFAULT 'queued',
      total_bytes     INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      deleted_at      INTEGER,
      takedown_at     INTEGER,
      takedown_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_vault_items_owner ON vault_items(owner_hash, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_vault_item_live_source
      ON vault_items(owner_hash, source_kind, source_url)
      WHERE deleted_at IS NULL AND status IN ('queued', 'fetching');

    CREATE TABLE IF NOT EXISTS vault_transfers (
      id               TEXT PRIMARY KEY,
      owner_hash       TEXT NOT NULL,
      item_id          TEXT NOT NULL,
      kind             TEXT NOT NULL DEFAULT 'url',
      source_url       TEXT,
      requested_name   TEXT,
      max_bytes        INTEGER NOT NULL,
      reserved_bytes   INTEGER NOT NULL,
      state            TEXT NOT NULL DEFAULT 'queued',
      attempts         INTEGER NOT NULL DEFAULT 0,
      next_attempt_at  INTEGER NOT NULL DEFAULT 0,
      lease_owner      TEXT,
      lease_until      INTEGER NOT NULL DEFAULT 0,
      bytes_fetched    INTEGER NOT NULL DEFAULT 0,
      error_code       TEXT,
      error_message    TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      idempotency_key  TEXT,
      period_key       TEXT,
      created_at       INTEGER NOT NULL,
      started_at       INTEGER,
      finished_at      INTEGER,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_vault_transfers_claim ON vault_transfers(state, next_attempt_at, lease_until);
    CREATE INDEX IF NOT EXISTS idx_vault_transfers_owner ON vault_transfers(owner_hash, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_vault_transfer_idem
      ON vault_transfers(owner_hash, idempotency_key) WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS vault_transfer_files (
      id            TEXT PRIMARY KEY,
      transfer_id   TEXT NOT NULL,
      item_id       TEXT NOT NULL,
      file_name     TEXT UNIQUE,
      original_name TEXT NOT NULL,
      mime          TEXT,
      size          INTEGER NOT NULL DEFAULT 0,
      object_key    TEXT,
      state         TEXT NOT NULL DEFAULT 'pending',
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_vault_tf_transfer ON vault_transfer_files(transfer_id);

    CREATE TABLE IF NOT EXISTS vault_usage (
      owner_hash    TEXT NOT NULL,
      period_key    TEXT NOT NULL,
      fetched_bytes INTEGER NOT NULL DEFAULT 0,
      reserved_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner_hash, period_key)
    );

    CREATE TABLE IF NOT EXISTS vault_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_hash  TEXT NOT NULL,
      item_id     TEXT,
      transfer_id TEXT,
      type        TEXT NOT NULL,
      data        TEXT NOT NULL DEFAULT '{}',
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_vault_events_item ON vault_events(item_id, id);
  `);
  if (addedAlbumShared) {
    // Older builds "published" vault files by flipping visibility to public.
    // Reconcile that state: vault files stay private at rest and are shared
    // only while they are linked to a live album.
    db.exec(`
      UPDATE files
         SET visibility = 'private',
             album_shared = CASE
               WHEN EXISTS (SELECT 1 FROM album_files af WHERE af.file_name = files.name) THEN 1
               ELSE 0
             END
       WHERE vault_item_id IS NOT NULL AND visibility = 'public';
      UPDATE files
         SET album_shared = 1
       WHERE vault_item_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM album_files af WHERE af.file_name = files.name);
      DELETE FROM album_files
       WHERE file_name IN (
         SELECT f.name FROM files f JOIN vault_items vi ON vi.id = f.vault_item_id
          WHERE vi.deleted_at IS NOT NULL OR vi.status = 'takedown'
       );
      UPDATE files
         SET album_shared = 0
       WHERE vault_item_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM album_files af WHERE af.file_name = files.name);
    `);
  }
  const now = Date.now();
  const plan = db.prepare(`INSERT OR IGNORE INTO vault_plans
    (code, display_name, monthly_fetch_bytes, soft_fetch_bytes, storage_bytes, max_file_bytes,
     max_active_transfers, delivery_bps, price_cents, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const p of [
    ['free', 'Free', 2 * 1024 ** 3, 1 * 1024 ** 3, 2 * 1024 ** 3, 2 * 1024 ** 3, 1, 0, 0],
    ['plus', 'Plus', 100 * 1024 ** 3, 100 * 1024 ** 3, 100 * 1024 ** 3, 20 * 1024 ** 3, 2, 0, 499],
    ['unlimited', 'Unlimited', 1000 * 1024 ** 3, 1000 * 1024 ** 3, 1000 * 1024 ** 3, 50 * 1024 ** 3, 3, 0, 0],
  ]) plan.run(...p, now);
}

// Older installs had no roles; everyone was a regular account.
function migrateUsersTable() {
  const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map(row => row.name));
  if (!columns.has('role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
}

// Existing installs only have the original columns. Add Discord metadata
// columns in place so upgrades do not lose file records.
function migrateFilesTable() {
  const columns = new Set(
    db.prepare('PRAGMA table_info(files)').all().map(row => row.name)
  );
  const additions = {
    sha256: 'TEXT',
    bot_id: 'TEXT',
    channel_id: 'TEXT',
    message_id: 'TEXT',
    attachment_id: 'TEXT',
    cdn_url: 'TEXT',
    cdn_expires_at: 'INTEGER',
    status: "TEXT NOT NULL DEFAULT 'ready'",
    // Which byte backend owns the object. Existing rows default to Discord, so
    // no backfill is needed when the large-upload path is switched on.
    storage: "TEXT NOT NULL DEFAULT 'discord'",
    account_id: 'TEXT',
    object_key: 'TEXT',
    // Transcoded preview derivative (MP4/JPG) for inline playback; see
    // src/derivative.js. NULL status = not applicable / not planned.
    preview_key: 'TEXT',
    preview_mime: 'TEXT',
    preview_status: 'TEXT',
    preview_url: 'TEXT',
    preview_size: 'INTEGER',
    preview_renditions: 'TEXT',
    // Set when the stored original was deleted because the derivative is the
    // same bitstream (a pure container rewrite). ?original=1 falls back to the
    // preview instead of 404ing.
    original_dropped: 'INTEGER NOT NULL DEFAULT 0',
    // When the reclaim sweep last looked at this row. Without it a file that is
    // legitimately not a duplicate (a re-encode) stays at the front of the queue
    // forever and starves every newer file.
    reclaim_checked_at: 'INTEGER',
  };
  for (const [name, type] of Object.entries(additions)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE files ADD COLUMN ${name} ${type}`);
  }
}

// Batches and content hashes are additive. Existing rows keep NULLs and stay
// fully usable; new sessions populate them going forward.
function migrateJobsTable() {
  const columns = new Set(
    db.prepare('PRAGMA table_info(upload_jobs)').all().map(row => row.name)
  );
  const additions = {
    batch_id: 'TEXT',
    batch_item_index: 'INTEGER',
    sha256: 'TEXT',
  };
  for (const [name, type] of Object.entries(additions)) {
    if (!columns.has(name)) db.exec(`ALTER TABLE upload_jobs ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_batch ON upload_jobs(batch_id)');
}

// Add staging-usage columns to node tables created by older builds.
function migrateNodesTable() {
  const columns = new Set(
    db.prepare('PRAGMA table_info(nodes)').all().map(row => row.name)
  );
  if (!columns.has('staged_bytes')) db.exec('ALTER TABLE nodes ADD COLUMN staged_bytes INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('staged_files')) db.exec('ALTER TABLE nodes ADD COLUMN staged_files INTEGER NOT NULL DEFAULT 0');
}

function closeDb() {
  if (db) { db.close(); db = null; }
}

/* ---------------- users ---------------- */

function createUser(username, email, passwordHash, userhash, role = 'user') {
  const r = getDb().prepare(
    'INSERT INTO users (username, email, password_hash, userhash, created_at, role) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(username, email, passwordHash, userhash, Date.now(), role === 'admin' ? 'admin' : 'user');
  return Number(r.lastInsertRowid);
}

function findUserByName(username) {
  const value = String(username || '').trim();
  if (!value) return null;
  return getDb().prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) LIMIT 1').get(value) || null;
}

function findUserByEmail(email) {
  const value = String(email || '').trim();
  if (!value) return null;
  return getDb().prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1').get(value) || null;
}

function findUserByHash(userhash) {
  if (!userhash) return null;
  return getDb().prepare('SELECT * FROM users WHERE userhash = ?').get(userhash);
}

function findUserById(id) {
  return getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
}

function setUserRole(userId, role) {
  getDb().prepare('UPDATE users SET role = ? WHERE id = ?')
    .run(role === 'admin' ? 'admin' : 'user', userId);
}

function setPassword(userId, passwordHash) {
  getDb().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
}

/* ---------------- sessions ---------------- */

function createSession(userId, ttlMs) {
  const token = require('crypto').randomBytes(32).toString('hex');
  const expiresAt = Date.now() + ttlMs;
  getDb().prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, expiresAt);
  return { token, expiresAt };
}

function getSession(token) {
  if (!token) return null;
  const s = getDb().prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) { destroySession(token); return null; }
  return s;
}

function destroySession(token) {
  getDb().prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

/* ---------------- API tokens ---------------- */

function createApiToken({ userId, label, tokenHash, tokenPrefix, createdAt }) {
  const r = getDb().prepare(
    'INSERT INTO api_tokens (user_id, label, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(userId, String(label || '').slice(0, 60), tokenHash, tokenPrefix, createdAt || Date.now());
  return Number(r.lastInsertRowid);
}

function apiTokensByUser(userId) {
  return getDb().prepare(
    'SELECT id, label, token_prefix, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC'
  ).all(userId);
}

function findApiTokenByHash(tokenHash) {
  if (!tokenHash) return null;
  return getDb().prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(tokenHash);
}

function touchApiToken(id, at) {
  getDb().prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(at || Date.now(), id);
}

function deleteApiToken(id, userId) {
  const r = getDb().prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, userId);
  return r.changes > 0;
}

function deleteApiTokensForUser(userId) {
  const r = getDb().prepare('DELETE FROM api_tokens WHERE user_id = ?').run(userId);
  return r.changes;
}

/* ---------------- files ---------------- */

function recordFile({
  name, ownerHash, originalName, mime, size, sha256, expiresAt,
  botId, channelId, messageId, attachmentId, cdnUrl, cdnExpiresAt, status = 'ready',
  storage = 'discord', accountId, objectKey,
  previewKey, previewMime, previewStatus, previewUrl, visibility, vaultItemId,
}) {
  // Idempotent: a node may replay metadata after a lost acknowledgement. If the
  // row already exists the first write won, so keep it and do not throw.
  getDb().prepare(
    `INSERT OR IGNORE INTO files
      (name, owner_hash, original_name, mime, size, sha256, uploaded_at, expires_at,
       bot_id, channel_id, message_id, attachment_id, cdn_url, cdn_expires_at, status,
       storage, account_id, object_key, preview_key, preview_mime, preview_status, preview_url,
       visibility, vault_item_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    name, ownerHash || null, originalName, mime, size, sha256 || null, Date.now(), expiresAt || null,
    botId || null, channelId || null, messageId || null, attachmentId || null,
    cdnUrl || null, cdnExpiresAt || null, status, storage || 'discord',
    accountId || null, objectKey || null,
    previewKey || null, previewMime || null, previewStatus || null, previewUrl || null,
    visibility === 'private' ? 'private' : 'public', vaultItemId || null
  );
}

function getFile(name) {
  return getDb().prepare('SELECT * FROM files WHERE name = ?').get(name);
}

// A client-supplied hash is only a hint: it is matched against hashes the
// server computed from bytes it actually stored. Scope by owner so one account
// can never learn about another account's files through a hash collision.
function findFileBySha256(sha256, ownerHash) {
  if (!/^[a-f0-9]{64}$/.test(String(sha256 || ''))) return null;
  return getDb().prepare(
    `SELECT name, original_name, size, mime, expires_at FROM files
      WHERE sha256 = ? AND status = 'ready' AND cdn_url IS NOT NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND owner_hash IS ?
      ORDER BY uploaded_at DESC LIMIT 1`
  ).get(sha256, Date.now(), ownerHash || null) || null;
}

// Large-path helpers -------------------------------------------------------
// An object key identifies exactly one stored object. Used to make completion
// idempotent when the client retries after a lost acknowledgement.
function findFileByObjectKey(objectKey) {
  if (!objectKey) return null;
  return getDb().prepare('SELECT * FROM files WHERE object_key = ? LIMIT 1').get(String(objectKey)) || null;
}

// Derivative lifecycle for one file. Only fields explicitly provided are
// written, so partial updates (e.g. status-only on failure) keep the rest.
function setFilePreview(name, { previewKey, previewMime, previewUrl, previewSize, previewRenditions, status, originalDropped } = {}) {
  const sets = [];
  const values = [];
  if (previewKey !== undefined) { sets.push('preview_key = ?'); values.push(previewKey || null); }
  if (previewMime !== undefined) { sets.push('preview_mime = ?'); values.push(previewMime || null); }
  if (previewUrl !== undefined) { sets.push('preview_url = ?'); values.push(previewUrl || null); }
  if (previewSize !== undefined) { sets.push('preview_size = ?'); values.push(Number(previewSize) || 0); }
  if (previewRenditions !== undefined) {
    sets.push('preview_renditions = ?');
    values.push(Array.isArray(previewRenditions) ? JSON.stringify(previewRenditions) : (previewRenditions || null));
  }
  if (status !== undefined) { sets.push('preview_status = ?'); values.push(status || null); }
  if (originalDropped !== undefined) { sets.push('original_dropped = ?'); values.push(originalDropped ? 1 : 0); }
  if (!sets.length) return;
  values.push(name);
  getDb().prepare(`UPDATE files SET ${sets.join(', ')} WHERE name = ?`).run(...values);
}

// Aggregate playback heat (the "most replayed" mountain) per video: 100
// watch-weight buckets over the duration, stored as a small JSON array.
function getHeatmap(name) {
  const row = getDb().prepare(
    'SELECT name, duration, buckets, updated_at FROM video_heatmap WHERE name = ?'
  ).get(name);
  if (!row) return null;
  let buckets = [];
  try { buckets = JSON.parse(row.buckets); } catch { buckets = []; }
  if (!Array.isArray(buckets)) buckets = [];
  return {
    name: row.name,
    duration: Number(row.duration) || 0,
    buckets: buckets.map(v => (Number(v) > 0 ? Number(v) : 0)),
    updatedAt: Number(row.updated_at) || 0,
  };
}

function saveHeatmap(name, { duration = 0, buckets = [], updatedAt = Date.now() } = {}) {
  const list = (Array.isArray(buckets) ? buckets : []).map(v => Math.max(0, Number(v) || 0));
  getDb().prepare(
    `INSERT INTO video_heatmap (name, duration, buckets, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       duration = excluded.duration,
       buckets = excluded.buckets,
       updated_at = excluded.updated_at`
  ).run(name, Number(duration) || 0, JSON.stringify(list), Number(updatedAt) || Date.now());
}

// Newest live files, any kind. Background sweeps (storyboard warming) filter
// the rows themselves; newest-first so recent uploads are covered first.
function recentFiles(limit = 20) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 20));
  return getDb().prepare(
    "SELECT * FROM files WHERE (expires_at IS NULL OR expires_at > ?) AND (visibility IS NULL OR visibility = 'public') AND deleted_at IS NULL ORDER BY uploaded_at DESC LIMIT ?"
  ).all(Date.now(), bounded);
}

// Rows whose derivative was planned but never finished (e.g. the session
// restarted mid-job). Re-queued on startup by the HF upload module.
function findFilesByPreviewStatus(status, limit = 20) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 20));
  return getDb().prepare(
    'SELECT * FROM files WHERE preview_status = ? ORDER BY uploaded_at ASC LIMIT ?'
  ).all(status, bounded);
}

function findFilesNeedingPreview(limit = 100, offset = 0) {
  const bounded = Math.max(1, Math.min(100, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  return getDb().prepare(
    `SELECT * FROM files
      WHERE storage = 'hf'
        AND preview_status IS NULL
        AND COALESCE(original_dropped, 0) = 0
        AND status = 'ready'
      ORDER BY uploaded_at DESC
      LIMIT ? OFFSET ?`
  ).all(bounded, off);
}

// Confirmed bytes per bucket account. This is what the pool starts from: the
// provider exposes no quota endpoint, so our own rows are the source of truth.
function storageUsage() {
  return getDb().prepare(
    `SELECT account_id, SUM(size + COALESCE(preview_size, 0)) AS bytes, COUNT(*) AS files
       FROM files
      WHERE storage = 'hf' AND account_id IS NOT NULL
      GROUP BY account_id`
  ).all();
}

// Per-user ceiling for large uploads.
function hfBytesForOwner(ownerHash) {
  if (!ownerHash) return 0;
  const row = getDb().prepare(
    `SELECT COALESCE(SUM(size), 0) AS bytes FROM files
      WHERE owner_hash = ? AND storage = 'hf'
        AND (expires_at IS NULL OR expires_at > ?)`
  ).get(ownerHash, Date.now());
  return Number(row && row.bytes) || 0;
}

function filesByOwner(ownerHash) {
  return getDb().prepare(
    'SELECT * FROM files WHERE owner_hash = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY uploaded_at DESC'
  ).all(ownerHash, Date.now());
}

// One page of the public library with server-side search, so a account with
// thousands of uploads never serializes its whole file table into one payload.
function filesByOwnerPage(ownerHash, { limit = 60, offset = 0, q = '' } = {}) {
  const lim = Math.max(1, Math.min(250, Number(limit) || 60));
  const off = Math.max(0, Number(offset) || 0);
  const query = String(q || '').trim().slice(0, 120);
  const params = [ownerHash, Date.now()];
  let where = "owner_hash = ? AND vault_item_id IS NULL AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";
  if (query) {
    const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    where += " AND (original_name LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')";
    params.push(like, like);
  }
  params.push(lim + 1, off);
  return getDb().prepare(
    `SELECT name, original_name, mime, size, uploaded_at, preview_status, preview_key, preview_mime,
            preview_url, preview_renditions, storage, expires_at, status
       FROM files
      WHERE ${where}
      ORDER BY uploaded_at DESC, name ASC
      LIMIT ? OFFSET ?`
  ).all(...params);
}

function libraryStats(ownerHash) {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
       FROM files
      WHERE owner_hash = ? AND vault_item_id IS NULL AND deleted_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)`
  ).get(ownerHash, Date.now());
  return { files: Number(row && row.files) || 0, bytes: Number(row && row.bytes) || 0 };
}

// Per-owner live file count and byte total for the admin Users table.
function usageByOwner(ownerHashes) {
  const hashes = [...new Set((ownerHashes || []).filter(Boolean).map(String))];
  const out = {};
  for (const hash of hashes) out[hash] = { files: 0, bytes: 0 };
  if (!hashes.length) return out;
  const placeholders = hashes.map(() => '?').join(',');
  const rows = getDb().prepare(
    `SELECT owner_hash, COUNT(*) AS files, COALESCE(SUM(size + COALESCE(preview_size, 0)), 0) AS bytes
       FROM files
      WHERE owner_hash IN (${placeholders})
        AND (expires_at IS NULL OR expires_at > ?)
      GROUP BY owner_hash`
  ).all(...hashes, Date.now());
  for (const row of rows) {
    out[row.owner_hash] = { files: Number(row.files) || 0, bytes: Number(row.bytes) || 0 };
  }
  return out;
}

// Deletes rows for the given names that belong to ownerHash.
// Returns the number of rows actually removed.
function deleteFilesOwnedBy(names, ownerHash) {
  const d = getDb();
  const stmt = d.prepare('DELETE FROM files WHERE name = ? AND owner_hash = ?');
  const albumLink = d.prepare('DELETE FROM album_files WHERE file_name = ?');
  const delHeat = d.prepare('DELETE FROM video_heatmap WHERE name = ?');
  let removed = 0;
  for (const name of names) {
    const r = stmt.run(name, ownerHash);
    if (r.changes > 0) { removed += r.changes; albumLink.run(name); delHeat.run(name); }
  }
  return removed;
}

// Rows whose temporary lifetime has ended. Discord message deletion is the
// caller's responsibility; the database layer never touches byte storage.
function expiredFiles() {
  return getDb().prepare(
    'SELECT * FROM files WHERE expires_at IS NOT NULL AND expires_at <= ?'
  ).all(Date.now());
}

// Delete metadata rows only. Used after storage.remove() has succeeded.
function deleteFileRows(names) {
  const d = getDb();
  const delFile = d.prepare('DELETE FROM files WHERE name = ?');
  const delAlbum = d.prepare('DELETE FROM album_files WHERE file_name = ?');
  const delHeat = d.prepare('DELETE FROM video_heatmap WHERE name = ?');
  let removed = 0;
  for (const name of names) {
    removed += delFile.run(name).changes;
    delAlbum.run(name);
    delHeat.run(name);
  }
  return removed;
}

// Backwards-compatible helper: strips expired metadata without touching disk.
function purgeExpiredFiles() {
  return deleteFileRows(expiredFiles().map(f => f.name));
}

/* ---------------- albums ---------------- */

function createAlbum({ short, ownerHash, title, description }) {
  getDb().prepare('INSERT INTO albums (short, owner_hash, title, description, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(short, ownerHash || null, title, description || '', Date.now());
}

// Albums created through the plain API without a userhash are anonymous by
// design; this is the admin's way to attach one to an account afterwards.
function setAlbumOwner(short, ownerHash) {
  const info = getDb().prepare('UPDATE albums SET owner_hash = ? WHERE short = ?').run(ownerHash || null, short);
  return Number(info.changes) || 0;
}

function getAlbum(short) {
  return getDb().prepare('SELECT * FROM albums WHERE short = ?').get(short);
}

function deleteAlbum(short) {
  const d = getDb();
  const names = d.prepare('SELECT file_name FROM album_files WHERE album_short = ?').all(short).map(r => r.file_name);
  d.prepare('DELETE FROM album_files WHERE album_short = ?').run(short);
  d.prepare('DELETE FROM albums WHERE short = ?').run(short);
  refreshAlbumShared(names);
}

function setAlbumMeta(short, title, description) {
  getDb().prepare('UPDATE albums SET title = ?, description = ? WHERE short = ?')
    .run(title, description, short);
}

function albumFileNames(short) {
  return getDb().prepare('SELECT file_name FROM album_files WHERE album_short = ? ORDER BY position')
    .all(short).map(r => r.file_name);
}

// Full file rows for an album, ordered. A linked file is only listed when it
// is still live and publicly reachable: legacy public files, or private vault
// files that are shared because they belong to this album.
function albumFiles(short) {
  return getDb().prepare(
    `SELECT f.* FROM album_files af
     JOIN files f ON f.name = af.file_name
     WHERE af.album_short = ?
       AND (f.expires_at IS NULL OR f.expires_at > ?)
       AND f.deleted_at IS NULL
       AND (
         (f.vault_item_id IS NULL AND (f.visibility IS NULL OR f.visibility NOT IN ('private', 'internal')))
         OR (
           f.vault_item_id IS NOT NULL
           AND f.album_shared = 1
           AND EXISTS (
             SELECT 1 FROM vault_items vi
              WHERE vi.id = f.vault_item_id
                AND vi.deleted_at IS NULL
                AND vi.status <> 'takedown'
           )
         )
       )
     ORDER BY af.position`
  ).all(short, Date.now());
}

// Keeps files.album_shared in sync with actual album membership for vault
// files. Non-vault rows keep album_shared = 0. Bumps the owning vault item so
// sync clients observe the exposure change.
function refreshAlbumShared(names) {
  const d = getDb();
  const list = [...new Set((names || []).filter(Boolean))];
  if (!list.length) return;
  const lookup = d.prepare(`
    SELECT f.name, f.vault_item_id, f.owner_hash, f.album_shared,
           EXISTS (SELECT 1 FROM album_files af WHERE af.file_name = f.name) AS linked,
           COALESCE((
             SELECT CASE WHEN vi.deleted_at IS NULL AND vi.status <> 'takedown' THEN 1 ELSE 0 END
               FROM vault_items vi WHERE vi.id = f.vault_item_id
           ), 0) AS live
      FROM files f
     WHERE f.name = ?
  `);
  const update = d.prepare('UPDATE files SET album_shared = ? WHERE name = ? AND vault_item_id IS NOT NULL');
  const bump = d.prepare('UPDATE vault_items SET updated_at = ? WHERE id = ? AND owner_hash = ?');
  const now = Date.now();
  for (const name of list) {
    const row = lookup.get(name);
    if (!row || !row.vault_item_id) continue;
    const desired = row.linked && row.live ? 1 : 0;
    if (Number(row.album_shared || 0) === desired) continue;
    update.run(desired, name);
    bump.run(now, row.vault_item_id, row.owner_hash);
  }
}

// Which album links reference each file name. Used before album deletion to
// leave files that are still shared with another album untouched.
function albumLinksForFiles(names) {
  const list = [...new Set((names || []).filter(Boolean))];
  if (!list.length) return [];
  const placeholders = list.map(() => '?').join(',');
  return getDb().prepare(
    `SELECT file_name, album_short FROM album_files WHERE file_name IN (${placeholders})`
  ).all(...list);
}

// Replaces the album's file membership with the given ordered list.
// Only names that actually exist on the host are kept; duplicates are dropped.
function setAlbumFiles(short, names) {
  const d = getDb();
  const exists = d.prepare('SELECT 1 FROM files WHERE name = ?');
  const oldNames = d.prepare('SELECT file_name FROM album_files WHERE album_short = ?').all(short).map(r => r.file_name);
  d.prepare('DELETE FROM album_files WHERE album_short = ?').run(short);
  const insert = d.prepare('INSERT OR IGNORE INTO album_files (album_short, file_name, position) VALUES (?, ?, ?)');
  let pos = 0;
  const seen = new Set();
  const kept = [];
  for (const n of names) {
    if (seen.has(n)) continue;
    seen.add(n);
    if (!exists.get(n)) continue;
    insert.run(short, n, pos++);
    kept.push(n);
  }
  refreshAlbumShared([...oldNames, ...kept]);
  return pos;
}

function addToAlbum(short, names) {
  const d = getDb();
  const exists = d.prepare('SELECT 1 FROM files WHERE name = ?');
  const present = d.prepare('SELECT 1 FROM album_files WHERE album_short = ? AND file_name = ?');
  const maxRow = d.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM album_files WHERE album_short = ?').get(short);
  let pos = maxRow.m + 1;
  const insert = d.prepare('INSERT OR IGNORE INTO album_files (album_short, file_name, position) VALUES (?, ?, ?)');
  let added = 0;
  const touched = [];
  for (const n of names) {
    if (present.get(short, n)) continue;
    if (!exists.get(n)) continue;
    insert.run(short, n, pos++);
    added++;
    touched.push(n);
  }
  refreshAlbumShared(touched);
  return added;
}

function removeFromAlbum(short, names) {
  const d = getDb();
  const del = d.prepare('DELETE FROM album_files WHERE album_short = ? AND file_name = ?');
  let removed = 0;
  const touched = [];
  for (const n of names) {
    const changes = del.run(short, n).changes;
    removed += changes;
    if (changes) touched.push(n);
  }
  refreshAlbumShared(touched);
  return removed;
}

function albumCount(short) {
  return getDb().prepare('SELECT COUNT(*) AS c FROM album_files WHERE album_short = ?').get(short).c;
}

function albumsByOwner(ownerHash) {
  return getDb().prepare('SELECT * FROM albums WHERE owner_hash = ? ORDER BY created_at DESC').all(ownerHash);
}

// All album file counts for an owner in one query instead of one round-trip
// per album (an account with dozens of albums paid dozens of sequential calls).
function albumCountsByOwner(ownerHash) {
  const rows = getDb().prepare(
    `SELECT a.short AS short, COUNT(af.file_name) AS count
       FROM albums a
       LEFT JOIN album_files af ON af.album_short = a.short
      WHERE a.owner_hash = ?
      GROUP BY a.short`
  ).all(ownerHash);
  const out = {};
  for (const row of rows) out[row.short] = Number(row.count) || 0;
  return out;
}

/* ---------------- messages ---------------- */

function addMessage(name, email, body) {
  getDb().prepare('INSERT INTO messages (name, email, body, created_at) VALUES (?, ?, ?, ?)')
    .run(name, email, body, Date.now());
}

/* ---------------- nodes ---------------- */

function upsertNode({
  nodeId, hostname, webUrl, pending = 0, active = 0,
  draining = 0, status = 'up', stagedBytes = 0, stagedFiles = 0,
}) {
  const now = Date.now();
  getDb().prepare(
    `INSERT INTO nodes (node_id, hostname, web_url, status, pending, active,
                        draining, staged_bytes, staged_files, last_heartbeat)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(node_id) DO UPDATE SET
       hostname = excluded.hostname, web_url = excluded.web_url,
       status = excluded.status, pending = excluded.pending,
       active = excluded.active, draining = excluded.draining,
       staged_bytes = excluded.staged_bytes, staged_files = excluded.staged_files,
       last_heartbeat = excluded.last_heartbeat`
  ).run(
    nodeId, hostname || nodeId, webUrl || '', status, pending, active, draining,
    stagedBytes, stagedFiles, now
  );
  return getNode(nodeId);
}

function getNode(nodeId) {
  return getDb().prepare('SELECT * FROM nodes WHERE node_id = ?').get(nodeId);
}

function listNodes() {
  return getDb().prepare('SELECT * FROM nodes ORDER BY node_id').all();
}

/* ---------------- upload jobs ---------------- */

function createJob(job) {
  const now = Date.now();
  getDb().prepare(
    `INSERT INTO upload_jobs
      (job_id, node_id, staged_path, owner_hash, original_name, mime, size,
       expires_at, status, attempts, created_at, updated_at,
       batch_id, batch_item_index, sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`
  ).run(
    job.jobId, job.nodeId || 'local', job.stagedPath, job.ownerHash || null,
    job.originalName, job.mime, job.size, job.expiresAt || null, now, now,
    job.batchId || null, Number.isInteger(job.batchItemIndex) ? job.batchItemIndex : null,
    job.sha256 || null
  );
  return getJob(job.jobId);
}

// Aggregate job health for the admin Jobs panel. Counts are bounded so a huge
// backlog cannot make the console unresponsive.
function jobsByBatch(batchId) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(String(batchId || ''))) return [];
  return getDb().prepare(
    'SELECT * FROM upload_jobs WHERE batch_id = ? ORDER BY batch_item_index, created_at'
  ).all(batchId);
}

function jobStats(staleAfterMs = 180_000) {
  const d = getDb();
  const counts = d.prepare(
    `SELECT
       SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
       SUM(CASE WHEN status = 'uploading' THEN 1 ELSE 0 END) AS uploading,
       SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
       COUNT(*) AS total
     FROM upload_jobs`
  ).get();
  const stale = Number(d.prepare(
    "SELECT COUNT(*) AS n FROM upload_jobs WHERE status = 'uploading' AND updated_at <= ?"
  ).get(Date.now() - staleAfterMs).n);
  const retried = Number(d.prepare('SELECT COUNT(*) AS n FROM upload_jobs WHERE attempts > 1').get().n);
  const byBot = d.prepare(
    "SELECT bot_id AS id, COUNT(*) AS jobs FROM upload_jobs WHERE bot_id IS NOT NULL GROUP BY bot_id ORDER BY jobs DESC LIMIT 20"
  ).all();
  const byBatch = d.prepare(
    "SELECT batch_id AS id, COUNT(*) AS jobs, SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM upload_jobs WHERE batch_id IS NOT NULL GROUP BY batch_id ORDER BY MIN(created_at) DESC LIMIT 20"
  ).all();
  return {
    queued: counts.queued || 0,
    uploading: counts.uploading || 0,
    ready: counts.ready || 0,
    failed: counts.failed || 0,
    total: counts.total || 0,
    stale,
    retried,
    byBot,
    byBatch,
  };
}

function getJob(jobId) {
  return getDb().prepare('SELECT * FROM upload_jobs WHERE job_id = ?').get(jobId);
}

// Atomically claim one queued job for this process.
function claimJob() {
  const d = getDb();
  const next = d.prepare(
    'SELECT job_id FROM upload_jobs WHERE status = ? AND updated_at <= ? ORDER BY created_at LIMIT 1'
  ).get('queued', Date.now());
  if (!next) return null;
  const changed = d.prepare(
    "UPDATE upload_jobs SET status = 'uploading', attempts = attempts + 1, updated_at = ? WHERE job_id = ? AND status = 'queued'"
  ).run(Date.now(), next.job_id).changes;
  return changed ? getJob(next.job_id) : null;
}

function finishJob(jobId, { name, botId, channelId, error }) {
  const job = getJob(jobId);
  if (!job) return null; // row removed while the worker was finishing
  // Exponential backoff for retryable failures; give up after three attempts.
  const backoffMs = Math.min(30_000, 1000 * 2 ** Math.max(0, job.attempts - 1));
  const status = error ? (job.attempts >= 3 ? 'failed' : 'queued') : 'ready';
  const updatedAt = Date.now() + (status === 'queued' ? backoffMs : 0);
  getDb().prepare(
    `UPDATE upload_jobs SET status = ?, file_name = ?, bot_id = ?, channel_id = ?,
     last_error = ?, updated_at = ? WHERE job_id = ?`
  ).run(status, name || null, botId || null, channelId || null, error || null, updatedAt, jobId);
  return getJob(jobId);
}

// Jobs left in 'uploading' by a dead process are safe to retry: the staged file
// is still present and Discord writes are idempotent by message, not by row.
function staleJobs(olderThanMs) {
  return getDb().prepare(
    "SELECT * FROM upload_jobs WHERE status = 'uploading' AND updated_at <= ?"
  ).all(Date.now() - olderThanMs);
}

function requeueJob(jobId) {
  getDb().prepare(
    "UPDATE upload_jobs SET status = 'queued', updated_at = ? WHERE job_id = ?"
  ).run(Date.now(), jobId);
}

// Give up on a job immediately when retrying can never succeed (for example
// the staged body was deleted by a temp-file sweep or a previous crash).
function failJob(jobId, error) {
  const job = getJob(jobId);
  if (!job) return null;
  getDb().prepare(
    "UPDATE upload_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE job_id = ?"
  ).run(error || 'Upload failed.', Date.now(), jobId);
  return getJob(jobId);
}

// Staged paths that must be preserved by the orphan sweep.
function activeStagedPaths() {
  return getDb().prepare(
    "SELECT staged_path FROM upload_jobs WHERE status IN ('queued', 'uploading')"
  ).all().map(row => row.staged_path).filter(Boolean);
}

/* ---------------- upload journal ---------------- */
// Records "Discord succeeded but metadata failed" events so a sweep can
// reconcile them: record the file metadata, or delete the orphan message.

function addJournal(entry) {
  getDb().prepare(
    `INSERT INTO upload_journal (job_id, file_name, stage, error, metadata, attempts, resolved, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    entry.jobId || '', entry.fileName || null, entry.stage || 'metadata',
    entry.error || null, entry.metadata ? JSON.stringify(entry.metadata) : null,
    entry.attempts || 0, Date.now()
  );
}

function unresolvedJournal(olderThanMs = 0) {
  return getDb().prepare(
    'SELECT * FROM upload_journal WHERE resolved = 0 AND created_at <= ? ORDER BY id'
  ).all(Date.now() - olderThanMs);
}

function resolveJournal(id) {
  getDb().prepare('UPDATE upload_journal SET resolved = 1 WHERE id = ?').run(id);
}

function journalStats() {
  return getDb().prepare(
    `SELECT COUNT(*) AS unresolved,
            COALESCE(SUM(CASE WHEN created_at <= ? THEN 1 ELSE 0 END), 0) AS due
     FROM upload_journal WHERE resolved = 0`
  ).get(Date.now() - 60_000);
}

/* ---------------- admin (whitelisted generic access) ---------------- */

// The admin console needs read access to every metadata table, but a generic
// query helper must never become an arbitrary-SQL endpoint. Both the table and
// every filter key are validated against fixed allow-lists and values are
// always bound as parameters.
const ADMIN_TABLES = new Set([
  'users', 'sessions', 'files', 'albums', 'album_files', 'messages',
  'upload_jobs', 'discord_bots', 'nodes', 'upload_journal', 'api_tokens',
]);
const ADMIN_SEARCH = {
  users: ['username', 'email', 'userhash'],
  sessions: ['token'],
  files: ['name', 'original_name', 'owner_hash', 'sha256', 'status'],
  albums: ['short', 'title', 'description', 'owner_hash'],
  album_files: ['album_short', 'file_name'],
  messages: ['name', 'email', 'body'],
  upload_jobs: ['job_id', 'node_id', 'file_name', 'original_name', 'status', 'last_error', 'batch_id'],
  discord_bots: ['bot_id', 'channel_id', 'health'],
  nodes: ['node_id', 'hostname', 'web_url', 'status'],
  upload_journal: ['job_id', 'file_name', 'stage', 'error'],
  api_tokens: ['label', 'token_prefix'],
};
const ADMIN_ORDER = {
  users: 'id', sessions: 'expires_at', files: 'uploaded_at', albums: 'created_at',
  album_files: 'album_short', messages: 'created_at', upload_jobs: 'created_at',
  discord_bots: 'bot_id', nodes: 'node_id', upload_journal: 'id', api_tokens: 'created_at',
};

function adminTableExists(table) {
  try { getDb().prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(); return true; }
  catch { return false; }
}

function adminWhere(table, options = {}) {
  const clauses = [];
  const params = [];
  const search = String(options.q || '').replace(/[*%_]/g, '').slice(0, 120);
  const columns = ADMIN_SEARCH[table] || [];
  if (search && columns.length) {
    clauses.push(`(${columns.map(col => `CAST(${col} AS TEXT) LIKE ?`).join(' OR ')})`);
    columns.forEach(() => params.push(`%${search}%`));
  }
  const where = options.where && typeof options.where === 'object' ? options.where : {};
  for (const [key, value] of Object.entries(where)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(key)) continue;
    if (value === undefined || value === null) clauses.push(`${key} IS NULL`);
    else { clauses.push(`${key} = ?`); params.push(value); }
  }
  return { sql: clauses.join(' AND '), params };
}

function adminQuery(table, options = {}) {
  if (!ADMIN_TABLES.has(table)) throw new Error('Unsupported admin table');
  if (!adminTableExists(table)) return [];
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);
  const where = adminWhere(table, options);
  const orderCol = ADMIN_ORDER[table] || 'id';
  const direction = options.desc === false ? 'ASC' : 'DESC';
  const sql = `SELECT * FROM ${table}${where.sql ? ` WHERE ${where.sql}` : ''} ORDER BY ${orderCol} ${direction} LIMIT ? OFFSET ?`;
  return getDb().prepare(sql).all(...where.params, limit, offset);
}

function adminCount(table, options = {}) {
  if (!ADMIN_TABLES.has(table)) throw new Error('Unsupported admin table');
  if (!adminTableExists(table)) return 0;
  const where = adminWhere(table, options);
  const sql = `SELECT COUNT(*) AS total FROM ${table}${where.sql ? ` WHERE ${where.sql}` : ''}`;
  return Number(getDb().prepare(sql).get(...where.params).total);
}

function adminDelete(table, key, value) {
  if (!ADMIN_TABLES.has(table) || !/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error('Invalid admin target');
  if (!adminTableExists(table)) return false;
  const result = getDb().prepare(`DELETE FROM ${table} WHERE ${key} = ?`).run(value);
  return result.changes > 0;
}

function adminUpdate(table, key, value, patch) {
  if (!ADMIN_TABLES.has(table) || !/^[a-z_][a-z0-9_]*$/.test(key)) throw new Error('Invalid admin target');
  const entries = Object.entries(patch || {});
  if (!entries.length) return false;
  for (const [field] of entries) {
    if (!/^[a-z_][a-z0-9_]*$/.test(field)) throw new Error('Invalid admin field');
  }
  const set = entries.map(([field]) => `${field} = ?`).join(', ');
  const result = getDb().prepare(`UPDATE ${table} SET ${set} WHERE ${key} = ?`)
    .run(...entries.map(([, fieldValue]) => fieldValue), value);
  return result.changes > 0;
}

/* ---------------- redundant originals ---------------- */

// Rows whose preview is ready but whose original was never settled: either the
// session died before the cleanup ran, or the preview was adopted later.
function listFailedConversions(limit = 50) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
  return getDb().prepare(`
    SELECT name, original_name, size, account_id, uploaded_at, preview_status
    FROM files
    WHERE preview_status = 'failed'
    ORDER BY uploaded_at DESC
    LIMIT ?
  `).all(bounded);
}

function findReclaimable(limit = 10) {
  const bounded = Math.max(1, Math.min(50, Number(limit) || 10));
  return getDb().prepare(`
    SELECT * FROM files
     WHERE preview_status = 'ready'
       AND COALESCE(original_dropped, 0) = 0
       AND storage = 'hf'
       AND preview_key IS NOT NULL
       AND object_key IS NOT NULL
       AND reclaim_checked_at IS NULL
     ORDER BY uploaded_at ASC
     LIMIT ?
  `).all(bounded);
}

// Settle a row the sweep examined: dropped originals are marked by
// setFilePreview(originalDropped), kept ones are stamped so the next pass moves
// on instead of re-probing them forever.
function markReclaimChecked(name, at = Date.now()) {
  getDb().prepare('UPDATE files SET reclaim_checked_at = ? WHERE name = ?').run(at, name);
}

/* ---------------- durable conversion queue ---------------- */

// A conversion is a long job on a machine that can vanish between sessions.
// The row is the queue: whoever holds the lease owns the work, and a lease that
// stops being renewed (session cancelled, runner killed) is simply available
// again to the next session. No signal handling is required for that to work.
function unwrapJson(value) {
  let cur = value;
  for (let i = 0; i < 10 && typeof cur === 'string'; i++) {
    const trimmed = cur.trim();
    if (!trimmed) return null;
    try { cur = JSON.parse(trimmed); } catch { return null; }
  }
  return cur && typeof cur === 'object' ? cur : null;
}

function listDiscordHlsSegments(fileName, { quality = null, limit = 1000, offset = 0 } = {}) {
  const args = [fileName];
  let where = 'file_name = ?';
  if (quality != null) { where += ' AND quality = ?'; args.push(Number(quality)); }
  args.push(Math.max(1, Math.min(1000, Number(limit) || 1000)), Math.max(0, Number(offset) || 0));
  return getDb().prepare(
    `SELECT * FROM discord_hls_segments WHERE ${where} ORDER BY quality DESC, seg_index ASC LIMIT ? OFFSET ?`,
  ).all(...args);
}

function saveDiscordHlsSegment(row) {
  getDb().prepare(`
    INSERT INTO discord_hls_segments (
      file_name, quality, seg_index, duration_sec, size_bytes, bot_id,
      channel_id, message_id, attachment_id, cdn_url, cdn_expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_name, quality, seg_index) DO UPDATE SET
      duration_sec = excluded.duration_sec,
      size_bytes = excluded.size_bytes,
      bot_id = excluded.bot_id,
      channel_id = excluded.channel_id,
      message_id = excluded.message_id,
      attachment_id = excluded.attachment_id,
      cdn_url = excluded.cdn_url,
      cdn_expires_at = excluded.cdn_expires_at
  `).run(
    row.file_name, Number(row.quality), Number(row.seg_index),
    Number(row.duration_sec) || 0, Number(row.size_bytes) || 0,
    String(row.bot_id), String(row.channel_id), String(row.message_id),
    row.attachment_id ? String(row.attachment_id) : null,
    row.cdn_url || null, row.cdn_expires_at || null,
    Number(row.created_at) || Date.now(),
  );
  return [];
}

function getDiscordHlsSegment(fileName, quality, segIndex) {
  return getDb().prepare(
    'SELECT * FROM discord_hls_segments WHERE file_name = ? AND quality = ? AND seg_index = ? LIMIT 1',
  ).get(fileName, Number(quality), Number(segIndex)) || null;
}

function updateDiscordHlsSegment(id, row) {
  const sets = [];
  const values = [];
  if (row.cdn_url !== undefined) { sets.push('cdn_url = ?'); values.push(row.cdn_url || null); }
  if (row.cdn_expires_at !== undefined) { sets.push('cdn_expires_at = ?'); values.push(row.cdn_expires_at || null); }
  if (!sets.length) return null;
  values.push(id);
  getDb().prepare(`UPDATE discord_hls_segments SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return true;
}

// ---------------------------------------------------------------------------
// Video subtitles (TinyASR + embedded tracks)
// ---------------------------------------------------------------------------
function listSubtitles(fileName) {
  return getDb().prepare(
    'SELECT id, file_name, lang, label, source, status, speech_ratio, word_count, duration_s, engine_version, attempts, last_error, created_at, updated_at, vtt_content, transcript_text FROM video_subtitles WHERE file_name = ? ORDER BY CASE source WHEN \'uploaded\' THEN 0 WHEN \'embedded\' THEN 1 WHEN \'tinyasr\' THEN 2 ELSE 3 END, lang ASC',
  ).all(String(fileName));
}

function getSubtitle(fileName, lang, source = null) {
  if (source) {
    return getDb().prepare(
      'SELECT * FROM video_subtitles WHERE file_name = ? AND lang = ? AND source = ? LIMIT 1',
    ).get(String(fileName), String(lang), String(source)) || null;
  }
  return getDb().prepare(
    'SELECT * FROM video_subtitles WHERE file_name = ? AND lang = ? ORDER BY CASE source WHEN \'uploaded\' THEN 0 WHEN \'embedded\' THEN 1 WHEN \'tinyasr\' THEN 2 ELSE 3 END LIMIT 1',
  ).get(String(fileName), String(lang)) || null;
}

function saveSubtitle(row) {
  const now = Date.now();
  const fileName = String(row.file_name);
  const lang = String(row.lang || 'und');
  const source = String(row.source || 'tinyasr');
  getDb().prepare(`
    INSERT INTO video_subtitles (
      file_name, lang, label, source, status, vtt_content, transcript_text,
      speech_ratio, word_count, duration_s, engine_version, locked_by, locked_at,
      attempts, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_name, lang, source) DO UPDATE SET
      label = excluded.label,
      status = excluded.status,
      vtt_content = COALESCE(excluded.vtt_content, video_subtitles.vtt_content),
      transcript_text = COALESCE(excluded.transcript_text, video_subtitles.transcript_text),
      speech_ratio = COALESCE(excluded.speech_ratio, video_subtitles.speech_ratio),
      word_count = COALESCE(excluded.word_count, video_subtitles.word_count),
      duration_s = COALESCE(excluded.duration_s, video_subtitles.duration_s),
      engine_version = COALESCE(excluded.engine_version, video_subtitles.engine_version),
      locked_by = excluded.locked_by,
      locked_at = excluded.locked_at,
      attempts = COALESCE(excluded.attempts, video_subtitles.attempts),
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(
    fileName, lang, String(row.label || lang), source, String(row.status || 'pending'),
    row.vtt_content !== undefined ? row.vtt_content : null,
    row.transcript_text !== undefined ? row.transcript_text : null,
    row.speech_ratio !== undefined && row.speech_ratio !== null ? Number(row.speech_ratio) : null,
    Number(row.word_count) || 0,
    Number(row.duration_s) || 0,
    row.engine_version || null,
    row.locked_by || null,
    row.locked_at != null ? Number(row.locked_at) : null,
    Number(row.attempts) || 0,
    row.last_error || null,
    Number(row.created_at) || now,
    Number(row.updated_at) || now,
  );
  return getSubtitle(fileName, lang, source);
}

function updateSubtitle(id, patch = {}) {
  const allowed = [
    'label', 'status', 'vtt_content', 'transcript_text', 'speech_ratio',
    'word_count', 'duration_s', 'engine_version', 'locked_by', 'locked_at',
    'attempts', 'last_error',
  ];
  const sets = [];
  const values = [];
  for (const key of allowed) {
    if (patch[key] !== undefined) {
      sets.push(`${key} = ?`);
      values.push(patch[key]);
    }
  }
  sets.push('updated_at = ?');
  values.push(Date.now());
  values.push(id);
  getDb().prepare(`UPDATE video_subtitles SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return getDb().prepare('SELECT * FROM video_subtitles WHERE id = ? LIMIT 1').get(id) || null;
}

function deleteSubtitle(fileName, lang = null, source = null) {
  if (lang && source) {
    return getDb().prepare('DELETE FROM video_subtitles WHERE file_name = ? AND lang = ? AND source = ?')
      .run(String(fileName), String(lang), String(source)).changes;
  }
  if (lang) {
    return getDb().prepare('DELETE FROM video_subtitles WHERE file_name = ? AND lang = ?')
      .run(String(fileName), String(lang)).changes;
  }
  return getDb().prepare('DELETE FROM video_subtitles WHERE file_name = ?').run(String(fileName)).changes;
}

function claimNextSubtitleJob(workerId, { leaseMs = 15 * 60 * 1000, maxAttempts = 3 } = {}) {
  const now = Date.now();
  const staleBefore = now - leaseMs;
  const candidate = getDb().prepare(`
    SELECT * FROM video_subtitles
    WHERE attempts < ?
      AND (status = 'pending' OR (status = 'running' AND COALESCE(locked_at, 0) < ?))
    ORDER BY updated_at ASC
    LIMIT 1
  `).get(maxAttempts, staleBefore);
  if (!candidate) return null;
  const info = getDb().prepare(`
    UPDATE video_subtitles
    SET status = 'running', locked_by = ?, locked_at = ?, attempts = attempts + 1, updated_at = ?
    WHERE id = ?
      AND (status = 'pending' OR (status = 'running' AND COALESCE(locked_at, 0) < ?))
  `).run(String(workerId), now, now, candidate.id, staleBefore);
  if (!info.changes) return null;
  return getDb().prepare('SELECT * FROM video_subtitles WHERE id = ? LIMIT 1').get(candidate.id) || null;
}

function renewSubtitleLease(id, workerId) {
  const now = Date.now();
  const info = getDb().prepare(`
    UPDATE video_subtitles
    SET locked_at = ?, locked_by = ?, updated_at = ?
    WHERE id = ? AND status = 'running' AND (locked_by = ? OR locked_by IS NULL)
  `).run(now, String(workerId), now, Number(id), String(workerId));
  return info.changes || 0;
}

function searchSubtitles(query, { ownerHash = null, publicOnly = false, limit = 25 } = {}) {
  const term = String(query || '').trim();
  if (!term) return [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const args = [`%${term}%`];
  let filter = `s.status = 'ready' AND s.transcript_text LIKE ?`;
  if (ownerHash) {
    filter += ' AND f.owner_hash = ?';
    args.push(String(ownerHash));
  } else if (publicOnly) {
    filter += " AND COALESCE(f.visibility, 'public') = 'public'";
  }
  args.push(cap);
  return getDb().prepare(`
    SELECT s.file_name, s.lang, s.label, s.source, s.word_count, s.duration_s,
           s.transcript_text, s.vtt_content, f.original_name, f.visibility
    FROM video_subtitles s
    JOIN files f ON f.name = s.file_name
    WHERE ${filter}
    ORDER BY s.updated_at DESC
    LIMIT ?
  `).all(...args);
}

function enqueueConversion({ name, plan, size }) {
  const now = Date.now();
  const normalizedPlan = unwrapJson(plan);
  getDb().prepare(`
    INSERT INTO conversion_jobs (name, plan, size, state, lease_until, attempts, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', 0, 0, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      plan = excluded.plan,
      size = excluded.size,
      state = CASE
        WHEN conversion_jobs.state = 'done' THEN conversion_jobs.state
        WHEN conversion_jobs.state = 'running' AND conversion_jobs.lease_until > ? THEN conversion_jobs.state
        ELSE 'pending'
      END,
      lease_until = CASE
        WHEN conversion_jobs.state = 'running' AND conversion_jobs.lease_until > ? THEN conversion_jobs.lease_until
        ELSE 0
      END,
      updated_at = excluded.updated_at
  `).run(name, normalizedPlan ? JSON.stringify(normalizedPlan) : null, Number(size) || 0, now, now, now, now);
}

function claimConversion(name, leaseMs = 90 * 1000) {
  const now = Date.now();
  const result = getDb().prepare(`
    UPDATE conversion_jobs
       SET state = 'running', lease_until = ?, attempts = attempts + 1, updated_at = ?
     WHERE name = ? AND (lease_until < ? OR state IN ('pending', 'interrupted'))
  `).run(now + leaseMs, now, name, now);
  return result.changes > 0;
}

function heartbeatConversion(name, leaseMs = 90 * 1000) {
  const now = Date.now();
  getDb().prepare('UPDATE conversion_jobs SET lease_until = ?, updated_at = ? WHERE name = ?')
    .run(now + leaseMs, now, name);
}

function setConversionState(name, state, patch = {}) {
  const now = Date.now();
  const sets = ['state = ?', 'updated_at = ?'];
  const values = [state, now];
  if (patch.leaseUntil !== undefined) { sets.push('lease_until = ?'); values.push(Number(patch.leaseUntil) || 0); }
  if (patch.checkpoint !== undefined) {
    sets.push('checkpoint = ?');
    values.push(patch.checkpoint === null ? null : JSON.stringify(patch.checkpoint));
  }
  if (patch.lastError !== undefined) { sets.push('last_error = ?'); values.push(patch.lastError ? String(patch.lastError).slice(0, 500) : null); }
  values.push(name);
  getDb().prepare(`UPDATE conversion_jobs SET ${sets.join(', ')} WHERE name = ?`).run(...values);
}

function saveConversionCheckpoint(name, checkpoint) {
  const now = Date.now();
  getDb().prepare('UPDATE conversion_jobs SET checkpoint = ?, updated_at = ? WHERE name = ?')
    .run(JSON.stringify(checkpoint || null), now, name);
}

function getConversion(name) {
  const row = getDb().prepare('SELECT * FROM conversion_jobs WHERE name = ?').get(name);
  if (!row) return null;
  return { ...row, plan: unwrapJson(row.plan), checkpoint: unwrapJson(row.checkpoint) };
}

// Work nobody is holding any more: never claimed, interrupted, or leased by a
// session that has since died.
function dueConversions(limit = 10) {
  const now = Date.now();
  return getDb().prepare(`
    SELECT * FROM conversion_jobs
     WHERE state IN ('pending', 'interrupted')
        OR (state = 'running' AND lease_until < ?)
     ORDER BY created_at ASC
     LIMIT ?
  `).all(now, limit).map(row => ({
    ...row,
    plan: unwrapJson(row.plan),
    checkpoint: unwrapJson(row.checkpoint),
  }));
}

function deleteConversion(name) {
  getDb().prepare('DELETE FROM conversion_jobs WHERE name = ?').run(name);
}

/* ---------------- vault ---------------- */

function vaultPlans() {
  return getDb().prepare('SELECT * FROM vault_plans ORDER BY monthly_fetch_bytes ASC').all();
}

function vaultMembership(ownerHash) {
  if (!ownerHash) return null;
  return getDb().prepare('SELECT * FROM vault_memberships WHERE owner_hash = ?').get(ownerHash) || null;
}

function vaultSetMembership({ ownerHash, planCode, status = 'active', periodStart, periodEnd, source = 'admin', grantedBy = null }) {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO vault_memberships (owner_hash, plan_code, status, period_start, period_end, source, granted_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_hash) DO UPDATE SET
      plan_code = excluded.plan_code, status = excluded.status,
      period_start = excluded.period_start, period_end = excluded.period_end,
      source = excluded.source, granted_by = excluded.granted_by, updated_at = excluded.updated_at
  `).run(ownerHash, planCode, status, periodStart, periodEnd, source, grantedBy, now);
  return vaultMembership(ownerHash);
}

function vaultCreateItem({ id, ownerHash, title, sourceKind = 'url', sourceUrl = null, status = 'queued', totalBytes = 0 }) {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO vault_items (id, owner_hash, title, source_kind, source_url, status, total_bytes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, ownerHash, title, sourceKind, sourceUrl, status, totalBytes || 0, now, now);
  return vaultGetItem(id, ownerHash);
}

function vaultGetItem(id, ownerHash, { includeDeleted = false } = {}) {
  const row = getDb().prepare('SELECT * FROM vault_items WHERE id = ? AND owner_hash = ?').get(id, ownerHash);
  if (!row) return null;
  if (!includeDeleted && row.deleted_at) return null;
  return row;
}

function vaultGetItemLiveBySource(ownerHash, sourceKind, sourceUrl) {
  return getDb().prepare(`
    SELECT * FROM vault_items
     WHERE owner_hash = ? AND source_kind = ? AND source_url = ?
       AND deleted_at IS NULL AND status IN ('queued', 'fetching')
     LIMIT 1
  `).get(ownerHash, sourceKind, sourceUrl) || null;
}

function vaultListItems(ownerHash, { trashed = false, limit = 100, q = '', before = null, since = null } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const params = [ownerHash];
  const where = ['owner_hash = ?', trashed ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'];
  if (q) {
    where.push("(title LIKE ? ESCAPE '\\' OR source_url LIKE ? ESCAPE '\\')");
    const like = '%' + String(q).replace(/[\\%_]/g, m => '\\' + m) + '%';
    params.push(like, like);
  }
  if (before !== null && before !== undefined) { where.push('created_at < ?'); params.push(Number(before)); }
  if (since !== null && since !== undefined) { where.push('updated_at > ?'); params.push(Number(since)); }
  params.push(n);
  return getDb().prepare(`SELECT * FROM vault_items WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params);
}

function vaultUpdateItem(id, ownerHash, patch = {}) {
  const sets = [];
  const values = [];
  for (const [key, col] of Object.entries({
    title: 'title', status: 'status', totalBytes: 'total_bytes', deletedAt: 'deleted_at',
    takedownAt: 'takedown_at', takedownReason: 'takedown_reason',
  })) {
    if (patch[key] !== undefined) { sets.push(`${col} = ?`); values.push(patch[key]); }
  }
  if (!sets.length) return vaultGetItem(id, ownerHash, { includeDeleted: true });
  sets.push('updated_at = ?'); values.push(Date.now());
  values.push(id, ownerHash);
  getDb().prepare(`UPDATE vault_items SET ${sets.join(', ')} WHERE id = ? AND owner_hash = ?`).run(...values);
  return vaultGetItem(id, ownerHash, { includeDeleted: true });
}

function vaultCreateTransfer(t) {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO vault_transfers
      (id, owner_hash, item_id, kind, source_url, requested_name, max_bytes, reserved_bytes,
       state, period_key, idempotency_key, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    t.id, t.ownerHash, t.itemId, t.kind || 'url', t.sourceUrl || null, t.requestedName || null,
    t.maxBytes, t.reservedBytes ?? t.maxBytes, t.state || 'queued', t.periodKey || null,
    t.idempotencyKey || null, t.createdAt || now, now
  );
  return vaultGetTransfer(t.id, t.ownerHash);
}

function vaultGetTransfer(id, ownerHash) {
  return getDb().prepare('SELECT * FROM vault_transfers WHERE id = ? AND owner_hash = ?').get(id, ownerHash) || null;
}

function vaultGetTransferById(id) {
  return getDb().prepare('SELECT * FROM vault_transfers WHERE id = ?').get(id) || null;
}

function vaultListTransfers(ownerHash, { limit = 50, active = false } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return getDb().prepare(`
    SELECT * FROM vault_transfers WHERE owner_hash = ?
      ${active ? "AND state IN ('queued','fetching','uploading','finalizing')" : ''}
     ORDER BY created_at DESC LIMIT ?
  `).all(ownerHash, n);
}

function vaultClaimTransfer(worker, leaseMs, now = Date.now()) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const row = d.prepare(`
      SELECT * FROM vault_transfers
       WHERE state IN ('queued','fetching','uploading','finalizing')
         AND next_attempt_at <= ? AND lease_until < ? AND cancel_requested = 0
       ORDER BY created_at ASC LIMIT 1
    `).get(now, now);
    if (!row) { d.exec('COMMIT'); return null; }
    const leaseUntil = now + leaseMs;
    const r = d.prepare(`
      UPDATE vault_transfers
         SET state = 'fetching', lease_owner = ?, lease_until = ?, attempts = attempts + 1,
             started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE id = ? AND lease_until < ?
    `).run(worker, leaseUntil, now, now, row.id, now);
    d.exec('COMMIT');
    if (!r.changes) return null;
    return vaultGetTransferById(row.id);
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultRetryTransfer(id, ownerHash) {
  const d = getDb();
  const row = d.prepare('SELECT * FROM vault_transfers WHERE id = ? AND owner_hash = ?').get(id, ownerHash);
  if (!row) return null;
  if (!['failed', 'cancelled'].includes(row.state)) return row;
  const now = Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare(`
      UPDATE vault_transfers
         SET state = 'queued', attempts = 0, next_attempt_at = 0,
             lease_owner = NULL, lease_until = 0, cancel_requested = 0,
             error_code = NULL, error_message = NULL, finished_at = NULL,
             updated_at = ?
       WHERE id = ? AND owner_hash = ?
    `).run(now, id, ownerHash);
    d.prepare(`
      UPDATE vault_items SET status = 'queued', updated_at = ?
       WHERE id = ? AND owner_hash = ? AND status NOT IN ('ready','takedown')
    `).run(now, row.item_id, ownerHash);
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM vault_transfers WHERE id = ? AND owner_hash = ?').get(id, ownerHash);
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultHeartbeatTransfer(id, worker, leaseUntil, patch = {}) {
  const sets = ['lease_until = ?', 'updated_at = ?'];
  const values = [leaseUntil, Date.now()];
  if (patch.bytesFetched !== undefined) { sets.push('bytes_fetched = ?'); values.push(Math.max(0, Number(patch.bytesFetched) || 0)); }
  if (patch.state !== undefined) { sets.push('state = ?'); values.push(patch.state); }
  if (patch.statusNote !== undefined) { sets.push('error_message = ?'); values.push(patch.statusNote); }
  values.push(id, worker);
  const r = getDb().prepare(`UPDATE vault_transfers SET ${sets.join(', ')} WHERE id = ? AND lease_owner = ?`).run(...values);
  return r.changes;
}

function vaultCancelTransfer(id, ownerHash) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const row = d.prepare('SELECT * FROM vault_transfers WHERE id = ? AND owner_hash = ?').get(id, ownerHash);
    if (!row) { d.exec('COMMIT'); return null; }
    const now = Date.now();
    const active = ['queued', 'fetching', 'uploading', 'finalizing'].includes(row.state);
    if (active) {
      d.prepare(`
        UPDATE vault_transfers SET cancel_requested = 1, state = 'cancelled', finished_at = ?,
          lease_owner = NULL, lease_until = 0, updated_at = ? WHERE id = ? AND owner_hash = ?
      `).run(now, now, id, ownerHash);
      d.prepare("UPDATE vault_items SET status = 'cancelled', updated_at = ? WHERE id = ? AND owner_hash = ? AND status NOT IN ('ready','takedown')")
        .run(now, row.item_id, ownerHash);
      // Release the reservation now so a cancel frees the plan quota even if
      // no worker ever calls failTransfer for this row.
      if (row.period_key && (row.reserved_bytes || row.bytes_fetched)) {
        d.prepare('INSERT OR IGNORE INTO vault_usage (owner_hash, period_key) VALUES (?, ?)').run(row.owner_hash, row.period_key);
        d.prepare(`
          UPDATE vault_usage SET fetched_bytes = fetched_bytes + ?,
            reserved_bytes = MAX(0, reserved_bytes - ?) WHERE owner_hash = ? AND period_key = ?
        `).run(row.bytes_fetched || 0, row.reserved_bytes || 0, row.owner_hash, row.period_key);
      }
      // Zero the amounts so a later failTransfer cannot refund twice.
      d.prepare('UPDATE vault_transfers SET reserved_bytes = 0, bytes_fetched = 0 WHERE id = ?').run(id);
    } else {
      d.prepare('UPDATE vault_transfers SET cancel_requested = 1, updated_at = ? WHERE id = ? AND owner_hash = ?')
        .run(now, id, ownerHash);
    }
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM vault_transfers WHERE id = ?').get(id) || null;
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultCreateTransferFile(f) {
  getDb().prepare(`
    INSERT INTO vault_transfer_files (id, transfer_id, item_id, file_name, original_name, mime, size, object_key, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(f.id, f.transferId, f.itemId, f.fileName || null, f.originalName, f.mime || null,
    f.size || 0, f.objectKey || null, f.state || 'pending', f.createdAt || Date.now());
  return vaultGetTransferFile(f.fileName) || getDb().prepare('SELECT * FROM vault_transfer_files WHERE id = ?').get(f.id);
}

function vaultGetTransferFile(fileName) {
  return getDb().prepare('SELECT * FROM vault_transfer_files WHERE file_name = ?').get(fileName) || null;
}

function vaultListTransferFiles(transferId) {
  return getDb().prepare('SELECT * FROM vault_transfer_files WHERE transfer_id = ? ORDER BY created_at ASC').all(transferId);
}

function vaultUsage(ownerHash, periodKey) {
  return getDb().prepare('SELECT * FROM vault_usage WHERE owner_hash = ? AND period_key = ?').get(ownerHash, periodKey)
    || { owner_hash: ownerHash, period_key: periodKey, fetched_bytes: 0, reserved_bytes: 0 };
}

// Returns false when the plan's monthly fetch ceiling would be exceeded. The
// caller passes the ceiling read from vault_plans; this function is the single
// place that compares fetched + reserved + requested.
function vaultReserveUsage(ownerHash, periodKey, amount, limitBytes) {
  const d = getDb();
  const amountN = Math.max(0, Number(amount) || 0);
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare('INSERT OR IGNORE INTO vault_usage (owner_hash, period_key) VALUES (?, ?)').run(ownerHash, periodKey);
    const row = d.prepare('SELECT * FROM vault_usage WHERE owner_hash = ? AND period_key = ?').get(ownerHash, periodKey);
    if (row.fetched_bytes + row.reserved_bytes + amountN > limitBytes) { d.exec('COMMIT'); return false; }
    d.prepare('UPDATE vault_usage SET reserved_bytes = reserved_bytes + ? WHERE owner_hash = ? AND period_key = ?')
      .run(amountN, ownerHash, periodKey);
    d.exec('COMMIT');
    return true;
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultEvent(ownerHash, { itemId = null, transferId = null, type, data = {} }) {
  getDb().prepare('INSERT INTO vault_events (owner_hash, item_id, transfer_id, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ownerHash, itemId, transferId, type, JSON.stringify(data || {}), Date.now());
}

function vaultEvents(itemId, limit = 100) {
  return getDb().prepare('SELECT * FROM vault_events WHERE item_id = ? ORDER BY id ASC LIMIT ?').all(itemId, limit)
    .map(row => { let data = {}; try { data = JSON.parse(row.data); } catch { data = {}; } return { ...row, data }; });
}

function vaultItemFiles(itemId, ownerHash) {
  return getDb().prepare(`
    SELECT f.name, f.original_name, f.mime, f.size, f.status, f.visibility, f.album_shared
      FROM files f JOIN vault_items i ON i.id = f.vault_item_id
     WHERE f.vault_item_id = ? AND i.owner_hash = ? AND f.deleted_at IS NULL
     ORDER BY f.uploaded_at ASC
  `).all(itemId, ownerHash);
}

// Batch file lookup for a page of vault items (avoids one query per item).
function vaultItemFilesForItems(ownerHash, itemIds) {
  const ids = [...new Set((itemIds || []).filter(Boolean))];
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return getDb().prepare(`
    SELECT f.vault_item_id, f.name, f.original_name, f.mime, f.size, f.status, f.visibility, f.album_shared
      FROM files f
     WHERE f.owner_hash = ? AND f.vault_item_id IN (${placeholders}) AND f.deleted_at IS NULL
     ORDER BY f.uploaded_at ASC, f.name ASC
  `).all(ownerHash, ...ids);
}

function vaultFinalizeTransfer({ transferId, worker = null, fileName, ownerHash, originalName, mime, size, objectKey, accountId, sha256 = null }) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const t = d.prepare('SELECT * FROM vault_transfers WHERE id = ?').get(transferId);
    if (!t) { d.exec('COMMIT'); return null; }
    if (t.state === 'done') {
      const existing = d.prepare('SELECT * FROM files WHERE name = ?').get(fileName);
      d.exec('COMMIT');
      return { transfer: t, file: existing || null };
    }
    if (t.cancel_requested) {
      d.prepare("UPDATE vault_transfers SET state = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?")
        .run(Date.now(), Date.now(), transferId);
      d.exec('COMMIT');
      return null;
    }
    d.prepare(`
      INSERT OR IGNORE INTO files
        (name, owner_hash, original_name, mime, size, sha256, uploaded_at, expires_at, status,
         storage, account_id, object_key, visibility, vault_item_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'ready', 'hf', ?, ?, 'private', ?)
    `).run(fileName, ownerHash || t.owner_hash, originalName, mime || 'application/octet-stream', size || t.bytes_fetched,
      sha256, Date.now(), accountId || null, objectKey || null, t.item_id);
    const now = Date.now();
    d.prepare(`
      UPDATE vault_transfer_files SET state = 'stored', file_name = ?, object_key = ?, size = ?, mime = ?
       WHERE transfer_id = ?
         AND (
           file_name = ?
           OR (file_name IS NULL AND (SELECT COUNT(*) FROM vault_transfer_files WHERE transfer_id = ?) = 1)
         )
    `).run(fileName, objectKey || null, size || t.bytes_fetched, mime || null, transferId, fileName, transferId);
    d.prepare(`
      UPDATE vault_transfers SET state = 'done', finished_at = ?, updated_at = ?,
        lease_until = 0, error_code = NULL, error_message = NULL WHERE id = ?
    `).run(now, now, transferId);
    d.prepare(`
      UPDATE vault_items SET status = 'ready', total_bytes = ?, updated_at = ? WHERE id = ?
    `).run(size || t.bytes_fetched, now, t.item_id);
    if (t.period_key) {
      d.prepare('INSERT OR IGNORE INTO vault_usage (owner_hash, period_key) VALUES (?, ?)').run(t.owner_hash, t.period_key);
      d.prepare(`
        UPDATE vault_usage SET fetched_bytes = fetched_bytes + ?,
          reserved_bytes = MAX(0, reserved_bytes - ?)
         WHERE owner_hash = ? AND period_key = ?
      `).run(t.bytes_fetched || 0, t.reserved_bytes || 0, t.owner_hash, t.period_key);
    }
    d.exec('COMMIT');
    return {
      transfer: d.prepare('SELECT * FROM vault_transfers WHERE id = ?').get(transferId),
      file: d.prepare('SELECT * FROM files WHERE name = ?').get(fileName),
    };
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultFailTransfer({ transferId, code, message, retry = false, backoffMs = 0 }) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const t = d.prepare('SELECT * FROM vault_transfers WHERE id = ?').get(transferId);
    if (!t) { d.exec('COMMIT'); return null; }
    const now = Date.now();
    const cleanMsg = message ? String(message).slice(0, 500) : null;
    if (retry) {
      d.prepare(`
        UPDATE vault_transfers SET state = 'queued', lease_owner = NULL, lease_until = 0,
          next_attempt_at = ?, error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?
      `).run(now + Math.max(0, backoffMs), code || 'retry', cleanMsg, now, transferId);
      d.prepare("UPDATE vault_items SET status = 'queued', updated_at = ? WHERE id = ?").run(now, t.item_id);
    } else {
      d.prepare(`
        UPDATE vault_transfers SET state = 'failed', lease_owner = NULL, lease_until = 0,
          finished_at = ?, error_code = ?, error_message = ?, updated_at = ? WHERE id = ?
      `).run(now, code || 'failed', cleanMsg, now, transferId);
      d.prepare("UPDATE vault_items SET status = 'failed', updated_at = ? WHERE id = ?").run(now, t.item_id);
      if (t.period_key) {
        d.prepare('INSERT OR IGNORE INTO vault_usage (owner_hash, period_key) VALUES (?, ?)').run(t.owner_hash, t.period_key);
        d.prepare(`
          UPDATE vault_usage SET fetched_bytes = fetched_bytes + ?,
            reserved_bytes = MAX(0, reserved_bytes - ?) WHERE owner_hash = ? AND period_key = ?
        `).run(t.bytes_fetched || 0, t.reserved_bytes || 0, t.owner_hash, t.period_key);
      }
    }
    d.exec('COMMIT');
    return d.prepare('SELECT * FROM vault_transfers WHERE id = ?').get(transferId);
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultGetTransferByIdempotency(ownerHash, idempotencyKey) {
  if (!idempotencyKey) return null;
  return getDb().prepare('SELECT * FROM vault_transfers WHERE owner_hash = ? AND idempotency_key = ? LIMIT 1')
    .get(ownerHash, String(idempotencyKey)) || null;
}

function vaultGetLiveTransferForItem(itemId) {
  return getDb().prepare(`
    SELECT * FROM vault_transfers WHERE item_id = ? AND state IN ('queued','fetching','uploading','finalizing')
     ORDER BY created_at DESC LIMIT 1
  `).get(itemId) || null;
}

function vaultStorageBytes(ownerHash) {
  if (!ownerHash) return 0;
  const row = getDb().prepare('SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE owner_hash = ? AND vault_item_id IS NOT NULL')
    .get(ownerHash);
  return Number(row && row.total) || 0;
}

function vaultActiveTransferCount(ownerHash) {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS n FROM vault_transfers
     WHERE owner_hash = ? AND state IN ('queued','fetching','uploading','finalizing')
  `).get(ownerHash);
  return Number(row && row.n) || 0;
}

// One transaction: reserve monthly quota, insert item, insert transfer.
function vaultEnqueueTransfer({ item, transfer, amount, limitBytes }) {
  const d = getDb();
  const amountN = Math.max(0, Number(amount) || 0);
  const now = transfer.createdAt || Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    if (transfer.idempotencyKey) {
      const existing = d.prepare('SELECT id FROM vault_transfers WHERE owner_hash = ? AND idempotency_key = ? LIMIT 1')
        .get(transfer.ownerHash, transfer.idempotencyKey);
      if (existing) { d.exec('ROLLBACK'); return { ok: false, reason: 'duplicate_idem' }; }
    }
    const live = d.prepare(`
      SELECT id FROM vault_items WHERE owner_hash = ? AND source_kind = ? AND source_url = ?
        AND deleted_at IS NULL AND status IN ('queued','fetching') LIMIT 1
    `).get(transfer.ownerHash, item.sourceKind || 'url', transfer.sourceUrl);
    if (live) { d.exec('ROLLBACK'); return { ok: false, reason: 'duplicate_live' }; }
    d.prepare('INSERT OR IGNORE INTO vault_usage (owner_hash, period_key) VALUES (?, ?)').run(transfer.ownerHash, transfer.periodKey);
    const usage = d.prepare('SELECT * FROM vault_usage WHERE owner_hash = ? AND period_key = ?').get(transfer.ownerHash, transfer.periodKey);
    if (usage.fetched_bytes + usage.reserved_bytes + amountN > limitBytes) {
      d.exec('ROLLBACK');
      return { ok: false, reason: 'quota' };
    }
    d.prepare('UPDATE vault_usage SET reserved_bytes = reserved_bytes + ? WHERE owner_hash = ? AND period_key = ?')
      .run(amountN, transfer.ownerHash, transfer.periodKey);
    d.prepare(`
      INSERT INTO vault_items (id, owner_hash, title, source_kind, source_url, status, total_bytes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(item.id, item.ownerHash, item.title, item.sourceKind || 'url', item.sourceUrl || null,
      item.status || 'queued', item.totalBytes || 0, now, now);
    d.prepare(`
      INSERT INTO vault_transfers
        (id, owner_hash, item_id, kind, source_url, requested_name, max_bytes, reserved_bytes,
         state, period_key, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(transfer.id, transfer.ownerHash, item.id, transfer.kind || 'url', transfer.sourceUrl || null,
      transfer.requestedName || null, amountN, amountN, transfer.state || 'queued', transfer.periodKey || null,
      transfer.idempotencyKey || null, now, now);
    d.exec('COMMIT');
    return { ok: true, item: vaultGetItem(item.id, item.ownerHash), transfer: vaultGetTransfer(transfer.id, transfer.ownerHash) };
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    const msg = String(err && err.message || '');
    if (/uq_vault_transfer_idem/.test(msg)) return { ok: false, reason: 'duplicate_idem' };
    if (/uq_vault_item_live_source/.test(msg)) return { ok: false, reason: 'duplicate_live' };
    throw err;
  }
}

// Keyset pagination for app sync: (updated_at, id) ascending, stable cursor.
function vaultListItemsSince(ownerHash, { since = 0, afterUpdatedAt = null, afterId = null, limit = 100 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const params = [ownerHash];
  const where = ['owner_hash = ?', 'updated_at > ?'];
  params.push(Number(since) || 0);
  if (afterUpdatedAt !== null && afterUpdatedAt !== undefined) {
    where.push('(updated_at > ? OR (updated_at = ? AND id > ?))');
    params.push(Number(afterUpdatedAt), Number(afterUpdatedAt), String(afterId || ''));
  }
  params.push(n);
  return getDb().prepare(`SELECT * FROM vault_items WHERE ${where.join(' AND ')} ORDER BY updated_at ASC, id ASC LIMIT ?`).all(...params);
}

function vaultFilesForItemAll(itemId, ownerHash) {
  return getDb().prepare('SELECT * FROM files WHERE vault_item_id = ? AND owner_hash = ?')
    .all(itemId, ownerHash);
}

function vaultPurgeItem(itemId, ownerHash) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const item = d.prepare('SELECT * FROM vault_items WHERE id = ? AND owner_hash = ?').get(itemId, ownerHash);
    if (!item) { d.exec('COMMIT'); return { ok: true, missing: true }; }
    const files = d.prepare('SELECT name FROM files WHERE vault_item_id = ? AND owner_hash = ?').all(itemId, ownerHash);
    for (const file of files) {
      d.prepare('DELETE FROM album_files WHERE file_name = ?').run(file.name);
      d.prepare('DELETE FROM video_heatmap WHERE name = ?').run(file.name);
    }
    d.prepare('DELETE FROM files WHERE vault_item_id = ? AND owner_hash = ?').run(itemId, ownerHash);
    d.prepare('DELETE FROM vault_transfer_files WHERE item_id = ?').run(itemId);
    d.prepare('DELETE FROM vault_transfers WHERE item_id = ? AND owner_hash = ?').run(itemId, ownerHash);
    d.prepare('DELETE FROM vault_items WHERE id = ? AND owner_hash = ?').run(itemId, ownerHash);
    d.exec('COMMIT');
    return { ok: true, files };
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultTrashItemsOlderThan(cutoff, limit = 100) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return getDb().prepare(`
    SELECT * FROM vault_items WHERE deleted_at IS NOT NULL AND deleted_at <= ?
     ORDER BY deleted_at ASC LIMIT ?
  `).all(Number(cutoff), n);
}

function vaultSoftDeleteItem(id, ownerHash) {
  const d = getDb();
  const now = Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    const r = d.prepare('UPDATE vault_items SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_hash = ? AND deleted_at IS NULL')
      .run(now, now, id, ownerHash);
    if (r.changes) {
      const files = d.prepare('SELECT name FROM files WHERE vault_item_id = ?').all(id);
      d.prepare('UPDATE files SET deleted_at = ?, album_shared = 0 WHERE vault_item_id = ? AND deleted_at IS NULL').run(now, id);
      for (const file of files) d.prepare('DELETE FROM album_files WHERE file_name = ?').run(file.name);
    }
    d.exec('COMMIT');
    return r.changes > 0;
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultRestoreItem(id, ownerHash) {
  const now = Date.now();
  const r = getDb().prepare('UPDATE vault_items SET deleted_at = NULL, updated_at = ? WHERE id = ? AND owner_hash = ? AND deleted_at IS NOT NULL')
    .run(now, id, ownerHash);
  if (r.changes) {
    getDb().prepare('UPDATE files SET deleted_at = NULL WHERE vault_item_id = ? AND deleted_at IS NOT NULL').run(id);
  }
  return r.changes > 0;
}

function vaultTakedownItem(id, reason) {
  const d = getDb();
  const now = Date.now();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare("UPDATE vault_items SET status = 'takedown', takedown_at = ?, takedown_reason = ?, updated_at = ? WHERE id = ?")
      .run(now, String(reason || '').slice(0, 500), now, id);
    d.prepare('UPDATE vault_transfers SET cancel_requested = 1 WHERE item_id = ?').run(id);
    const files = d.prepare('SELECT name FROM files WHERE vault_item_id = ?').all(id);
    for (const file of files) {
      d.prepare('DELETE FROM album_files WHERE file_name = ?').run(file.name);
      d.prepare('UPDATE files SET album_shared = 0 WHERE name = ? AND vault_item_id IS NOT NULL').run(file.name);
    }
    d.exec('COMMIT');
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

// Atomically links a selection of vault files to an owned album and marks
// them album_shared so the album page can serve them while the vault item and
// ticket delivery stay private. Returns domain failures as { ok: false, code }
// so both sqlite and the Postgres RPC share one contract.
function vaultPublishFilesToAlbum({ ownerHash, albumShort, itemId, fileNames = null, maxFiles = null }) {
  const d = getDb();
  const fail = (code, message) => ({ ok: false, code, message });
  d.exec('BEGIN IMMEDIATE');
  try {
    const album = d.prepare('SELECT * FROM albums WHERE short = ?').get(albumShort);
    if (!album || !album.owner_hash || album.owner_hash !== ownerHash) {
      d.exec('ROLLBACK');
      return fail('not_found', 'Album not found.');
    }
    const item = d.prepare('SELECT * FROM vault_items WHERE id = ? AND owner_hash = ?').get(itemId, ownerHash);
    if (!item || item.deleted_at || item.status === 'takedown') {
      d.exec('ROLLBACK');
      return fail('not_found', 'Item not found.');
    }
    const rows = d.prepare(`
      SELECT f.name FROM files f
       WHERE f.vault_item_id = ? AND f.owner_hash = ? AND f.deleted_at IS NULL
       ORDER BY f.uploaded_at ASC, f.name ASC
    `).all(itemId, ownerHash);
    if (!rows.length) {
      d.exec('ROLLBACK');
      return fail('not_found', 'No ready files to publish.');
    }
    const available = new Set(rows.map(r => r.name));
    let selected;
    if (fileNames === null || fileNames === undefined) {
      selected = rows.map(r => r.name);
    } else {
      if (!Array.isArray(fileNames)) {
        d.exec('ROLLBACK');
        return fail('invalid_selection', 'fileNames must be an array.');
      }
      const requested = [];
      const seenReq = new Set();
      for (const raw of fileNames) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (!name) {
          d.exec('ROLLBACK');
          return fail('invalid_selection', 'Select at least one valid file to publish.');
        }
        if (!seenReq.has(name)) { seenReq.add(name); requested.push(name); }
      }
      if (!requested.length) {
        d.exec('ROLLBACK');
        return fail('invalid_selection', 'Select at least one file to publish.');
      }
      if (requested.some(name => !available.has(name))) {
        d.exec('ROLLBACK');
        return fail('invalid_selection', 'Some selected files are not part of this item.');
      }
      selected = requested;
    }
    const existing = new Set(d.prepare('SELECT file_name FROM album_files WHERE album_short = ?')
      .all(album.short).map(r => r.file_name));
    const alreadyInAlbum = selected.filter(n => existing.has(n));
    const toAdd = selected.filter(n => !existing.has(n));
    const currentCount = d.prepare('SELECT COUNT(*) AS c FROM album_files WHERE album_short = ?').get(album.short).c;
    if (Number(maxFiles) > 0 && currentCount + toAdd.length > Number(maxFiles)) {
      const room = Math.max(0, Number(maxFiles) - currentCount);
      d.exec('ROLLBACK');
      return fail('album_full', room === 0
        ? `This album is full (${Number(maxFiles)} files max). Remove a file or choose another album.`
        : `This album only has room for ${room} more file${room === 1 ? '' : 's'} (${Number(maxFiles)} max). Select fewer files.`);
    }
    let pos = Number(d.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM album_files WHERE album_short = ?').get(album.short).m) + 1;
    const insert = d.prepare('INSERT OR IGNORE INTO album_files (album_short, file_name, position) VALUES (?, ?, ?)');
    for (const name of toAdd) insert.run(album.short, name, pos++);
    const mark = d.prepare('UPDATE files SET album_shared = 1 WHERE name = ? AND owner_hash = ? AND vault_item_id IS NOT NULL');
    for (const name of selected) mark.run(name, ownerHash);
    const now = Date.now();
    d.prepare('UPDATE vault_items SET updated_at = ? WHERE id = ? AND owner_hash = ?').run(now, itemId, ownerHash);
    const totalCount = currentCount + toAdd.length;
    d.exec('COMMIT');
    return {
      ok: true,
      published: selected,
      added: toAdd,
      alreadyInAlbum,
      album: { short: album.short, title: album.title, description: album.description },
      albumFileCount: totalCount,
    };
  } catch (err) {
    try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function vaultSetFileVisibility(name, ownerHash, visibility) {
  const next = visibility === 'public' ? 'public' : 'private';
  getDb().prepare('UPDATE files SET visibility = ? WHERE name = ? AND owner_hash = ?').run(next, name, ownerHash);
  return getFile(name);
}

function ensureAdminPasskeysTable() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS admin_passkeys (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT 'Device',
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
  `);
}

function parsePasskeyRow(row) {
  if (!row) return null;
  let transports = [];
  try { transports = JSON.parse(row.transports || '[]'); } catch { transports = []; }
  return { ...row, backed_up: Boolean(row.backed_up), transports: Array.isArray(transports) ? transports : [] };
}

function listAdminPasskeys() {
  ensureAdminPasskeysTable();
  return getDb().prepare('SELECT * FROM admin_passkeys ORDER BY created_at DESC').all().map(parsePasskeyRow);
}

function getAdminPasskey(id) {
  ensureAdminPasskeysTable();
  return parsePasskeyRow(getDb().prepare('SELECT * FROM admin_passkeys WHERE id = ?').get(String(id)));
}

function saveAdminPasskey(row) {
  ensureAdminPasskeysTable();
  getDb().prepare(`
    INSERT INTO admin_passkeys (id, label, public_key, counter, device_type, backed_up, transports, created_by, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET label = excluded.label, counter = excluded.counter
  `).run(
    String(row.id),
    String(row.label || 'Device').slice(0, 60),
    String(row.public_key),
    Number(row.counter) || 0,
    row.device_type || null,
    row.backed_up ? 1 : 0,
    JSON.stringify(Array.isArray(row.transports) ? row.transports : []),
    row.created_by || null,
    Number(row.created_at) || Date.now(),
    row.last_used_at ? Number(row.last_used_at) : null,
  );
  return getAdminPasskey(row.id);
}

function updateAdminPasskeyCounter(id, counter, lastUsedAt = Date.now()) {
  ensureAdminPasskeysTable();
  return getDb().prepare('UPDATE admin_passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
    .run(Number(counter) || 0, Number(lastUsedAt) || Date.now(), String(id)).changes;
}

function deleteAdminPasskey(id) {
  ensureAdminPasskeysTable();
  return getDb().prepare('DELETE FROM admin_passkeys WHERE id = ?').run(String(id)).changes;
}

  module.exports = {
  getDb, closeDb,
  createUser, findUserByName, findUserByEmail, findUserByHash, findUserById, setUserRole, setPassword,
  createSession, getSession, destroySession,
  createApiToken, apiTokensByUser, findApiTokenByHash, touchApiToken, deleteApiToken, deleteApiTokensForUser,
  recordFile, getFile, filesByOwner, filesByOwnerPage, libraryStats, usageByOwner, deleteFilesOwnedBy,
  expiredFiles, deleteFileRows, purgeExpiredFiles, recentFiles,
  findFileByObjectKey, storageUsage, hfBytesForOwner, setFilePreview, findFilesByPreviewStatus, findFilesNeedingPreview,
  listDiscordHlsSegments, saveDiscordHlsSegment, getDiscordHlsSegment, updateDiscordHlsSegment,
  listSubtitles, getSubtitle, saveSubtitle, updateSubtitle, deleteSubtitle,
  claimNextSubtitleJob, searchSubtitles,
  getHeatmap, saveHeatmap,
  findReclaimable, markReclaimChecked, listFailedConversions,
  enqueueConversion, claimConversion, heartbeatConversion, setConversionState,
  saveConversionCheckpoint, getConversion, dueConversions, deleteConversion,
  createAlbum, getAlbum, deleteAlbum, setAlbumMeta, setAlbumOwner, albumFileNames, albumFiles,
  setAlbumFiles, addToAlbum, removeFromAlbum, albumCount, albumsByOwner, albumCountsByOwner,
  albumLinksForFiles, refreshAlbumShared,
  addMessage,
  createJob, getJob, claimJob, finishJob, failJob, staleJobs, requeueJob, activeStagedPaths,
  findFileBySha256, jobsByBatch, jobStats,
  upsertNode, getNode, listNodes,
  addJournal, unresolvedJournal, resolveJournal, journalStats,
  listAdminPasskeys, getAdminPasskey, saveAdminPasskey, updateAdminPasskeyCounter, deleteAdminPasskey,
  adminQuery, adminCount, adminDelete, adminUpdate,
  vaultPlans, vaultMembership, vaultSetMembership, vaultCreateItem, vaultGetItem,
  vaultGetItemLiveBySource, vaultListItems, vaultUpdateItem, vaultCreateTransfer, vaultGetTransfer,
  vaultItemFilesForItems,
  vaultGetTransferById, vaultListTransfers, vaultClaimTransfer, vaultHeartbeatTransfer, vaultRetryTransfer,
  vaultCancelTransfer, vaultCreateTransferFile, vaultGetTransferFile, vaultListTransferFiles,
  vaultUsage, vaultReserveUsage, vaultEvent, vaultEvents, vaultItemFiles,
  vaultFinalizeTransfer, vaultFailTransfer, vaultSoftDeleteItem, vaultRestoreItem, vaultTakedownItem,
  vaultPublishFilesToAlbum,
  vaultGetTransferByIdempotency, vaultGetLiveTransferForItem, vaultStorageBytes, vaultActiveTransferCount,
  vaultEnqueueTransfer, vaultListItemsSince, vaultFilesForItemAll, vaultPurgeItem, vaultTrashItemsOlderThan,
  vaultSetFileVisibility,
};
