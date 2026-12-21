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

    -- """ Telegram cold archive (src/archive, PLAN-TELEGRAM-ARCHIVE.md) """
    -- One row per unique byte sequence we hold, keyed by its sha256. The archive
    -- copies blobs, not files: three re-uploads of the same video are one blob
    -- with three sources pointing at it.
    CREATE TABLE IF NOT EXISTS archive_blobs (
      blob_id      TEXT PRIMARY KEY,
      size         INTEGER NOT NULL,
      mime         TEXT NOT NULL DEFAULT 'application/octet-stream',
      state        TEXT NOT NULL DEFAULT 'pending',
      attempts     INTEGER NOT NULL DEFAULT 0,
      last_error   TEXT,
      parts        INTEGER NOT NULL DEFAULT 0,
      part_size    INTEGER NOT NULL DEFAULT 0,
      encrypted    INTEGER NOT NULL DEFAULT 0,
      ladder_state TEXT,
      created_at   INTEGER NOT NULL,
      verified_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_archive_blob_state ON archive_blobs(state);

    -- Every place a blob can be read from. name is files.name for a row we know,
    -- or a synthetic 'discord:<chan>:<msg>:<att>' for an orphan found by crawl.
    CREATE TABLE IF NOT EXISTS archive_sources (
      name       TEXT PRIMARY KEY,
      blob_id    TEXT,
      storage    TEXT NOT NULL,
      source_ref TEXT,
      reachable  INTEGER NOT NULL DEFAULT 1,
      scanned_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_archive_source_blob ON archive_sources(blob_id);

    -- One row per Telegram message that holds part of a blob. channel/message ids
    -- are the recovery path: the bytes live here, not in this database.
    CREATE TABLE IF NOT EXISTS archive_parts (
      blob_id     TEXT NOT NULL,
      part_no     INTEGER NOT NULL,
      channel_id  TEXT NOT NULL,
      message_id  INTEGER NOT NULL,
      access_hash TEXT,
      size        INTEGER NOT NULL,
      sha256      TEXT,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (blob_id, part_no)
    );

    -- Transcoded renditions stored next to the original (the 4K ladder).
    CREATE TABLE IF NOT EXISTS archive_renditions (
      blob_id   TEXT NOT NULL,
      height    INTEGER NOT NULL,
      codec     TEXT NOT NULL DEFAULT 'h264',
      container TEXT NOT NULL DEFAULT 'mp4',
      size      INTEGER NOT NULL DEFAULT 0,
      part_blob TEXT,
      hls       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (blob_id, height, codec)
    );

    -- Per-scope pagination for the crawler (DB rows, one Discord channel, one
    -- HuggingFace bucket), so a scan can resume instead of starting over.
    CREATE TABLE IF NOT EXISTS archive_cursors (
      scope      TEXT PRIMARY KEY,
      cursor     TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  migrateUsersTable();
  migrateFilesTable();
  migrateNodesTable();
  migrateJobsTable();
  return db;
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
  return getDb().prepare('SELECT * FROM users WHERE username = ?').get(username);
}

function findUserByEmail(email) {
  return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email);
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
  previewKey, previewMime, previewStatus, previewUrl,
}) {
  // Idempotent: a node may replay metadata after a lost acknowledgement. If the
  // row already exists the first write won, so keep it and do not throw.
  getDb().prepare(
    `INSERT OR IGNORE INTO files
      (name, owner_hash, original_name, mime, size, sha256, uploaded_at, expires_at,
       bot_id, channel_id, message_id, attachment_id, cdn_url, cdn_expires_at, status,
       storage, account_id, object_key, preview_key, preview_mime, preview_status, preview_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    name, ownerHash || null, originalName, mime, size, sha256 || null, Date.now(), expiresAt || null,
    botId || null, channelId || null, messageId || null, attachmentId || null,
    cdnUrl || null, cdnExpiresAt || null, status, storage || 'discord',
    accountId || null, objectKey || null,
    previewKey || null, previewMime || null, previewStatus || null, previewUrl || null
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
    'SELECT * FROM files WHERE expires_at IS NULL OR expires_at > ? ORDER BY uploaded_at DESC LIMIT ?'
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
  getDb().prepare('DELETE FROM album_files WHERE album_short = ?').run(short);
  getDb().prepare('DELETE FROM albums WHERE short = ?').run(short);
}

function setAlbumMeta(short, title, description) {
  getDb().prepare('UPDATE albums SET title = ?, description = ? WHERE short = ?')
    .run(title, description, short);
}

function albumFileNames(short) {
  return getDb().prepare('SELECT file_name FROM album_files WHERE album_short = ? ORDER BY position')
    .all(short).map(r => r.file_name);
}

// Full file rows for an album, ordered.
function albumFiles(short) {
  return getDb().prepare(
    `SELECT f.* FROM album_files af
     JOIN files f ON f.name = af.file_name
     WHERE af.album_short = ?
       AND (f.expires_at IS NULL OR f.expires_at > ?)
     ORDER BY af.position`
  ).all(short, Date.now());
}

// Replaces the album's file membership with the given ordered list.
// Only names that actually exist on the host are kept; duplicates are dropped.
function setAlbumFiles(short, names) {
  const d = getDb();
  const exists = d.prepare('SELECT 1 FROM files WHERE name = ?');
  d.prepare('DELETE FROM album_files WHERE album_short = ?').run(short);
  const insert = d.prepare('INSERT OR IGNORE INTO album_files (album_short, file_name, position) VALUES (?, ?, ?)');
  let pos = 0;
  const seen = new Set();
  for (const n of names) {
    if (seen.has(n)) continue;
    seen.add(n);
    if (!exists.get(n)) continue;
    insert.run(short, n, pos++);
  }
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
  for (const n of names) {
    if (present.get(short, n)) continue;
    if (!exists.get(n)) continue;
    insert.run(short, n, pos++);
    added++;
  }
  return added;
}

function removeFromAlbum(short, names) {
  const d = getDb();
  const del = d.prepare('DELETE FROM album_files WHERE album_short = ? AND file_name = ?');
  let removed = 0;
  for (const n of names) removed += del.run(short, n).changes;
  return removed;
}

function albumCount(short) {
  return getDb().prepare('SELECT COUNT(*) AS c FROM album_files WHERE album_short = ?').get(short).c;
}

function albumsByOwner(ownerHash) {
  return getDb().prepare('SELECT * FROM albums WHERE owner_hash = ? ORDER BY created_at DESC').all(ownerHash);
}

/* ---------------- messages ---------------- */

function addMessage(name, email, body) {
  getDb().prepare('INSERT INTO messages (name, email, body, created_at) VALUES (?, ?, ?, ?)')
    .run(name, email, body, Date.now());
}

/* ---------------- nodes ---------------- */

/* ---------------------- Telegram cold archive ---------------------- */
// Dedupe is by sha256: two rows with the same bytes are one blob. A row whose
// hash is not known yet becomes a blob with a provisional identity that the
// stager resolves in P4 (see src/archive/manifest.js).

function archiveUpsertBlob({ blobId, size, mime = 'application/octet-stream', state = 'pending' }) {
  getDb().prepare(
    `INSERT INTO archive_blobs (blob_id, size, mime, state, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(blob_id) DO UPDATE SET size = excluded.size, mime = excluded.mime`
  ).run(blobId, Number(size) || 0, mime, state, Date.now());
  return archiveGetBlob(blobId);
}

function archiveGetBlob(blobId) {
  return getDb().prepare('SELECT * FROM archive_blobs WHERE blob_id = ?').get(blobId) || null;
}

function archiveUpsertSource({ name, blobId, storage, sourceRef = null, reachable = 1 }) {
  getDb().prepare(
    `INSERT INTO archive_sources (name, blob_id, storage, source_ref, reachable, scanned_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       -- The crawler re-writes every source each session with no blob id. Letting
       -- that overwrite the link the uploader wrote detaches a verified blob from
       -- every source it has, which is unrecoverable by name.
       blob_id = COALESCE(excluded.blob_id, archive_sources.blob_id), storage = excluded.storage,
       source_ref = excluded.source_ref, reachable = excluded.reachable,
       scanned_at = excluded.scanned_at`
  ).run(name, blobId || null, storage, sourceRef ? JSON.stringify(sourceRef) : null, reachable ? 1 : 0, Date.now());
  return archiveGetSource(name);
}

function archiveGetSource(name) {
  return getDb().prepare('SELECT * FROM archive_sources WHERE name = ?').get(name) || null;
}

function archiveSourcesFor(blobId) {
  return getDb().prepare('SELECT * FROM archive_sources WHERE blob_id = ? ORDER BY name').all(blobId);
}

// Only these columns may be patched: an accidental object spread must never be
// able to rewrite a blob's identity (blob_id) or its size.
const ARCHIVE_BLOB_PATCHABLE = new Set(['state', 'attempts', 'last_error', 'parts', 'part_size', 'encrypted', 'ladder_state', 'verified_at']);

function archiveSetBlobState(blobId, state, patch = {}) {
  const fields = [];
  const params = [];
  for (const [key, value] of Object.entries(patch || {})) {
    if (!ARCHIVE_BLOB_PATCHABLE.has(key)) continue;
    fields.push(`${key} = ?`);
    params.push(value);
  }
  if (state) { fields.push('state = ?'); params.push(state); }
  if (!fields.length) return archiveGetBlob(blobId);
  getDb().prepare(`UPDATE archive_blobs SET ${fields.join(', ')} WHERE blob_id = ?`).run(...params, blobId);
  return archiveGetBlob(blobId);
}

function archiveRecordPart({ blobId, partNo, channelId, messageId, accessHash = null, size = 0, sha256 = null }) {
  getDb().prepare(
    `INSERT INTO archive_parts (blob_id, part_no, channel_id, message_id, access_hash, size, sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(blob_id, part_no) DO UPDATE SET
       channel_id = excluded.channel_id, message_id = excluded.message_id,
       access_hash = excluded.access_hash, size = excluded.size, sha256 = excluded.sha256`
  ).run(blobId, Number(partNo), String(channelId), Number(messageId), accessHash ? String(accessHash) : null, Number(size) || 0, sha256, Date.now());
  return archivePartsFor(blobId);
}

// Repair path: drops the recorded parts of one blob so it is re-uploaded. Used
// when a part cannot be addressed (a missing access hash) — the row is worthless
// if the message cannot be found again.
function archiveDeleteParts(blobId) {
  const info = getDb().prepare('DELETE FROM archive_parts WHERE blob_id = ?').run(blobId);
  return Number(info.changes) || 0;
}

function archiveDeleteSource(name) {
  const info = getDb().prepare('DELETE FROM archive_sources WHERE name = ?').run(name);
  return Number(info.changes) || 0;
}

function archiveDeleteBlob(blobId) {
  getDb().prepare('DELETE FROM archive_parts WHERE blob_id = ?').run(blobId);
  getDb().prepare('DELETE FROM archive_renditions WHERE blob_id = ?').run(blobId);
  const info = getDb().prepare('DELETE FROM archive_blobs WHERE blob_id = ?').run(blobId);
  return Number(info.changes) || 0;
}

function archivePartsFor(blobId) {
  return getDb().prepare('SELECT * FROM archive_parts WHERE blob_id = ? ORDER BY part_no').all(blobId);
}

function archivePendingBlobs(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  return getDb().prepare(
    "SELECT * FROM archive_blobs WHERE state IN ('pending', 'failed') ORDER BY size ASC LIMIT ?"
  ).all(bounded);
}

// Blobs that are archived and verified — the audit sample comes from here.
function archiveVerifiedBlobs(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  return getDb().prepare(
    "SELECT blob_id, size, verified_at FROM archive_blobs WHERE state = 'verified' ORDER BY verified_at DESC LIMIT ?"
  ).all(bounded);
}

function archiveUpsertRendition({ blobId, height, codec = 'h264', container = 'mp4', size = 0, partBlob = null, hls = 0 }) {
  getDb().prepare(
    `INSERT INTO archive_renditions (blob_id, height, codec, container, size, part_blob, hls)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(blob_id, height, codec) DO UPDATE SET
       container = excluded.container, size = excluded.size,
       part_blob = excluded.part_blob, hls = excluded.hls`
  ).run(blobId, Number(height), String(codec), String(container), Number(size) || 0, partBlob || null, hls ? 1 : 0);
  return archiveRenditionsFor(blobId);
}

function archiveRenditionsFor(blobId) {
  return getDb().prepare('SELECT * FROM archive_renditions WHERE blob_id = ? ORDER BY height DESC').all(blobId);
}

// Sources whose bytes have not been hashed yet: orphan-crawl findings and rows
// that predate the sha256 column. The stager works through these in P4.
function archiveUnresolvedSources(limit = 10) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 10));
  // reachable = 0 means the provider said the bytes are gone (a deleted message, a
  // removed object). Retrying those every session starves the real queue, so they
  // are skipped here and only surface in stats.
  return getDb().prepare(
    'SELECT * FROM archive_sources WHERE blob_id IS NULL AND reachable = 1 ORDER BY scanned_at ASC LIMIT ?'
  ).all(bounded);
}

// The provider already answered: these bytes no longer exist there. A crawl re-sets
// reachable to 1 if it sees them again, so this is never permanent by accident.
function archiveSetSourceReachable(name, reachable) {
  const info = getDb().prepare('UPDATE archive_sources SET reachable = ? WHERE name = ?')
    .run(reachable ? 1 : 0, name);
  return Number(info.changes) || 0;
}

// Names of sources the provider already confirmed gone (reachable = 0). The
// scanner uses this to stop re-asserting reachable = 1 on every cycle for
// sources that 404 - otherwise a dead derivative row is re-queued forever.
function archiveUnreachableSourceNames() {
  return getDb().prepare('SELECT name FROM archive_sources WHERE reachable = 0').all().map(row => row.name);
}

function archiveStats() {
  const d = getDb();
  const byState = d.prepare('SELECT state, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM archive_blobs GROUP BY state').all();
  const parts = d.prepare('SELECT COUNT(*) AS parts, COALESCE(SUM(size), 0) AS bytes FROM archive_parts').get();
  const sources = d.prepare('SELECT COUNT(*) AS total, SUM(reachable) AS reachable FROM archive_sources').get();
  return { byState, parts, sources };
}

function upsertArchiveCursor(scope, cursor) {
  getDb().prepare(
    `INSERT INTO archive_cursors (scope, cursor, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`
  ).run(scope, String(cursor), Date.now());
  return archiveGetCursor(scope);
}

function archiveGetCursor(scope) {
  return getDb().prepare('SELECT * FROM archive_cursors WHERE scope = ?').get(scope) || null;
}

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
function enqueueConversion({ name, plan, size }) {
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO conversion_jobs (name, plan, size, state, lease_until, attempts, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', 0, 0, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      plan = excluded.plan,
      size = excluded.size,
      state = CASE WHEN conversion_jobs.state = 'done' THEN conversion_jobs.state ELSE 'pending' END,
      lease_until = 0,
      updated_at = excluded.updated_at
  `).run(name, JSON.stringify(plan || null), Number(size) || 0, now, now);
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
  let checkpoint = null;
  try { checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : null; } catch { checkpoint = null; }
  return { ...row, checkpoint };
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
  `).all(now, limit).map(row => {
    let checkpoint = null;
    try { checkpoint = row.checkpoint ? JSON.parse(row.checkpoint) : null; } catch { checkpoint = null; }
    return { ...row, checkpoint };
  });
}

function deleteConversion(name) {
  getDb().prepare('DELETE FROM conversion_jobs WHERE name = ?').run(name);
}

module.exports = {
  getDb, closeDb,
  createUser, findUserByName, findUserByEmail, findUserByHash, findUserById, setUserRole, setPassword,
  createSession, getSession, destroySession,
  createApiToken, apiTokensByUser, findApiTokenByHash, touchApiToken, deleteApiToken, deleteApiTokensForUser,
  recordFile, getFile, filesByOwner, deleteFilesOwnedBy,
  expiredFiles, deleteFileRows, purgeExpiredFiles, recentFiles,
  findFileByObjectKey, storageUsage, hfBytesForOwner, setFilePreview, findFilesByPreviewStatus,
  getHeatmap, saveHeatmap,
  findReclaimable, markReclaimChecked,
  enqueueConversion, claimConversion, heartbeatConversion, setConversionState,
  saveConversionCheckpoint, getConversion, dueConversions, deleteConversion,
  createAlbum, getAlbum, deleteAlbum, setAlbumMeta, setAlbumOwner, albumFileNames, albumFiles,
  setAlbumFiles, addToAlbum, removeFromAlbum, albumCount, albumsByOwner,
  addMessage,
  createJob, getJob, claimJob, finishJob, failJob, staleJobs, requeueJob, activeStagedPaths,
  findFileBySha256, jobsByBatch, jobStats,
  archiveUpsertBlob, archiveGetBlob, archiveUpsertSource, archiveGetSource, archiveSourcesFor,
  archiveSetBlobState, archiveRecordPart, archivePartsFor, archiveDeleteParts, archiveDeleteSource, archiveDeleteBlob, archivePendingBlobs, archiveStats, archiveSetSourceReachable,
  archiveUnreachableSourceNames,
  archiveUnresolvedSources, archiveUpsertRendition, archiveRenditionsFor, archiveVerifiedBlobs,
  upsertArchiveCursor, archiveGetCursor,
  upsertNode, getNode, listNodes,
  addJournal, unresolvedJournal, resolveJournal, journalStats,
  adminQuery, adminCount, adminDelete, adminUpdate,
};
