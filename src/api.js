'use strict';

// POST /user/api.php — the public file-hosting API.
//
// Request types observed on the reference service and implemented here:
//   fileupload      multipart: fileToUpload, userhash?      -> plain-text URL
//   urlupload       form: url, userhash?                    -> plain-text URL
//   deletefiles     form: userhash, files                   -> text status
//   createalbum     form: userhash?, title, desc, files     -> plain-text album URL
//   editalbum       form: userhash, short, title, desc, files
//   addtoalbum      form: userhash, short, files
//   removefromalbum form: userhash, short, files
//   deletealbum     form: userhash, short
//   deletealbums    form: userhash, shorts (space/comma separated)
//
// Successful file/album operations answer with the bare URL as plain text;
// failures answer with a 4xx status and a short plain-text reason.

const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');
const { config, publicUrl } = require('./config');
const db = require('./dbAdapter');
const { getStorage } = require('./storage');
const mediaCache = require('./mediaCache');
const edgeWarm = require('./edgeWarm');
const {
  randomName, extOf, extForMime, sanitizeOriginalName, isBlockedUpload, mimeFor, resolveMime,
  hashFile, limitMessage,
} = require('./util');

const MAX_TEMP_STEPS = [4, 8, 20, 40]; // retry ladder for name collisions

// A deleted file must not leave its hover storyboard behind: the sheet and its
// metadata are cached in memory, on disk, in Redis and in the HF bucket.
async function forgetStoryboard(name) {
  try {
    const storyboard = require('./storyboard');
    if (typeof storyboard.forget === 'function') await storyboard.forget(name);
  } catch { /* best effort */ }
}

function text(res, status, body) {
  res.status(status).type('text/plain; charset=utf-8').send(String(body));
}

// Pick an unused storage name: base name plus extension from the source file.
// Async so it works with both the sync SQLite and async Supabase adapters.
async function allocateName(originalName, mime) {
  const ext = extOf(originalName) || extForMime(mime);
  for (const attempt of MAX_TEMP_STEPS) {
    for (let i = 0; i < attempt; i++) {
      const name = ext ? `${randomName()}.${ext}` : randomName();
      if (!await db.getFile(name)) return name;
    }
  }
  return `${randomName(10)}.${ext || 'bin'}`;
}

// Send a staged upload to Discord, record its metadata, then remove the
// staging file. There is no permanent local byte storage.
async function commitUpload(context, tmpPath, originalName, mime, size, expiresAt = null, idempotencyKey = null) {
  const name = await allocateName(originalName, mime);
  const sha256 = await hashFile(tmpPath);
  // A browser that does not know a container sends application/octet-stream.
  // Trusting that literally left playable videos served as generic blobs, so an
  // unknown type now defers to the extension of the name the user uploaded.
  const finalMime = resolveMime(mime, originalName, name);
  const stored = await getStorage().upload({
    filePath: tmpPath,
    originalName: sanitizeOriginalName(originalName),
    mime: finalMime,
    size,
    idempotencyKey,
  });
  await db.recordFile({
    name,
    ownerHash: context.ownerHash || null,
    originalName: sanitizeOriginalName(originalName),
    mime: finalMime,
    size,
    sha256,
    expiresAt,
    ...stored,
  });
  require('./subtitles/worker').queueForVideoIfNeeded({ name, mime: finalMime, originalName }).catch(() => {});
  await fs.promises.unlink(tmpPath).catch(() => {});
  // Prime the edge for the first viewer. Fire and forget: the upload response
  // must never wait on the CDN, and a failure only costs a log line.
  edgeWarm.warmByName(name, () => db.getFile(name)).catch(() => {});
  // A .mkv/.ts/.avi that lands here is under the large-file threshold, which
  // used to mean it was never converted and never played. Queue it like any
  // other unplayable video; the worker handles the storage difference.
  require('./discordDerivative').queueForFile({
    name,
    mime: finalMime,
    originalName: sanitizeOriginalName(originalName),
    size,
    expires_at: expiresAt || null,
  });
  return name;
}

function ownerFromReq(req) {
  return (req.user && req.user.userhash)
    || (req.body && req.body.userhash ? String(req.body.userhash) : null);
}

// Browsers opt in by sending X-Catbox-Async: 1. Plain API clients keep the
// original synchronous 200 + plain-text URL contract.
function asyncRequested(req) {
  return String(req.get('X-Catbox-Async') || '') === '1';
}

async function acceptAsync(req, details) {
  const { enqueue } = require('./jobs');
  let jobId;
  try {
    jobId = await enqueue({
      stagedPath: details.stagedPath,
      ownerHash: ownerFromReq(req),
      originalName: details.originalName,
      mime: details.mime,
      size: details.size,
      expiresAt: details.expiresAt || null,
    });
  } catch (err) {
    // No job owns the body yet; remove it before returning an error.
    await fs.promises.unlink(details.stagedPath).catch(() => {});
    throw err;
  }
  // From here on the job runner owns the staged body, even if the client
  // disconnects before it receives the 202 response.
  if (typeof req.releaseStaged === 'function') req.releaseStaged();
  return {
    job_id: jobId,
    status: 'queued',
    status_url: `/api/jobs/${jobId}`,
  };
}

/* ------------------------- file upload ------------------------- */

async function handleFileUpload(req, res) {
  if (!req.file) return text(res, 400, 'No file was supplied.');
  const file = req.file;
  if (file.size > config.maxFileSize) {
    fs.unlink(file.path, () => {});
    // Clients route on this header: above the Discord ceiling the bytes belong
    // on the presigned bucket path (/api/hf/uploads).
    res.setHeader('X-Upload-Target', 'large');
    return text(res, 413, limitMessage());
  }
  if (isBlockedUpload(file.originalname, file.mimetype)) {
    fs.unlink(file.path, () => {});
    return text(res, 403, "That file type isn't allowed here.");
  }
  if (asyncRequested(req)) {
    const job = await acceptAsync(req, {
      stagedPath: file.path,
      originalName: file.originalname,
      mime: file.mimetype,
      size: file.size,
    });
    return res.status(202).json(job);
  }
  let name;
  try {
    name = await commitUpload({ ownerHash: ownerFromReq(req) }, file.path, file.originalname, file.mimetype, file.size);
  } catch (err) {
    console.error('commit failed:', err);
    fs.unlink(file.path, () => {});
    return text(res, 500, 'Something went wrong storing that file.');
  }
  return text(res, 200, publicUrl(req, `/files/${name}`));
}

/* --------------------------- url upload -------------------------- */

const MAX_REDIRECTS = 5;

// SSRF guard (audit F2): urlupload is unauthenticated, and the fetched bytes
// are handed back to the caller as a downloadable file, so a fetch of an
// internal address is a full read primitive against the hub's network.
// Block every non-global address, resolved AND on each redirect hop. The
// loopback test fixture opts out with URLUPLOAD_ALLOW_PRIVATE=1.
const URLUPLOAD_ALLOW_PRIVATE = process.env.URLUPLOAD_ALLOW_PRIVATE === '1';

function ipIsPrivate(ip) {
  const v = String(ip || '').toLowerCase();
  if (v.startsWith('::ffff:')) return ipIsPrivate(v.slice(7));
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;                       // this-network, private, loopback
    if (a === 169 && b === 254) return true;                                  // link-local incl. cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;                        // private
    if (a === 192 && b === 168) return true;                                  // private
    if (a === 100 && b >= 64 && b <= 127) return true;                       // CGNAT
    if (a >= 224) return true;                                                // multicast + reserved
  } else if (net.isIPv6(v)) {
    if (v === '::' || v === '::1') return true;                               // unspecified, loopback
    if (/^f[cd]/.test(v)) return true;                                        // unique local
    if (/^fe[89ab]/.test(v)) return true;                                     // link local
    if (/^ff/.test(v)) return true;                                           // multicast
  } else {
    return true;                                                              // not an IP: fail closed
  }
  return false;
}

async function assertPublicUrl(url) {
  const parsed = new URL(String(url));
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('blocked-scheme');
  if (URLUPLOAD_ALLOW_PRIVATE) return parsed;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else {
    const resolved = await dns.lookup(host, { all: true, verbatim: true });
    addresses = resolved.map(entry => entry.address);
  }
  if (!addresses.length || addresses.some(ipIsPrivate)) throw new Error('blocked-host');
  return parsed;
}

async function handleUrlUpload(req, res) {
  const url = String(req.body && req.body.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return text(res, 400, 'That does not look like an http(s) URL.');

  let target;
  try { target = new URL(url); } catch { return text(res, 400, 'That does not look like an http(s) URL.'); }

  // Follow redirects manually so every hop is re-validated: a public URL that
  // 302s to an internal address must not become a SSRF hop.
  let response = null;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      target = await assertPublicUrl(target);
      response = await fetch(target, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: { 'user-agent': 'SlabHost/1.0' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) break;
        target = new URL(location, target);
        continue;
      }
      break;
    }
  } catch (err) {
    if (err && (err.message === 'blocked-host' || err.message === 'blocked-scheme')) {
      return text(res, 400, 'That URL points somewhere this service cannot fetch from.');
    }
    // Mirrors the reference behaviour: unreachable hosts surface as 412.
    return text(res, 412, 'Could not reach that URL.');
  }
  if (!response || !response.ok || !response.body) return text(res, 412, 'Could not download that file.');

  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > config.maxFileSize) return text(res, 413, limitMessage());

  // Derive a filename: Content-Disposition, then URL path, then extension by mime.
  const disposition = response.headers.get('content-disposition') || '';
  const dispMatch = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  const urlName = path.basename(target.pathname) || '';
  const mime = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
  const originalName =
    sanitizeOriginalName(dispMatch ? decodeURIComponent(dispMatch[1]) : urlName) ||
    `file.${extForMime(mime)}`;
  if (isBlockedUpload(originalName, mime)) return text(res, 403, "That file type isn't allowed here.");

  const tmpPath = path.join(config.tmpDir, `url_${randomName(16)}`);
  let size = 0;
  const out = fs.createWriteStream(tmpPath);
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > config.maxFileSize) {
        reader.cancel();
        throw Object.assign(new Error('too big'), { tooBig: true });
      }
      if (!out.write(Buffer.from(value))) {
        await new Promise(r => out.once('drain', r));
      }
    }
    await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    fs.unlink(tmpPath, () => {});
    if (err.tooBig) return text(res, 413, limitMessage());
    console.error('url download failed:', err);
    return text(res, 412, 'Could not download that file.');
  }
  if (size === 0) { fs.unlink(tmpPath, () => {}); return text(res, 412, 'That URL returned nothing.'); }

  if (asyncRequested(req)) {
    const job = await acceptAsync(req, {
      stagedPath: tmpPath,
      originalName,
      mime,
      size,
    });
    return res.status(202).json(job);
  }
  let name;
  try {
    name = await commitUpload({ ownerHash: ownerFromReq(req) }, tmpPath, originalName, mime, size);
  } catch (err) {
    console.error('commit failed:', err);
    fs.unlink(tmpPath, () => {});
    return text(res, 500, 'Something went wrong storing that file.');
  }
  return text(res, 200, publicUrl(req, `/files/${name}`));
}

/* ------------------------- file deletion ------------------------- */

async function handleDeleteFiles(req, res) {
  const userhash = ownerFromReq(req) || '';
  const user = await db.findUserByHash(userhash);
  if (!user) return text(res, 401, 'A valid userhash is required to delete files.');

  const names = String(req.body.files || '').split(/\s+/).filter(Boolean);
  if (!names.length) return text(res, 400, 'No files were named.');

  let removed = 0;
  for (const name of names) {
    if (!/^[a-z0-9]{1,12}(\.[a-z0-9]{1,8})?$/i.test(name)) continue;
    const row = await db.getFile(name);
    if (!row || row.owner_hash !== userhash) continue;
    const isVaultFile = Boolean(row.vault_item_id);
    try {
      await getStorage().remove(row);
    } catch (err) {
      console.error('storage delete failed:', err);
      // Still allow explicit owner delete if the storage object was already removed.
      if (!/not found|404|nosuchkey/i.test(String(err && err.message || ''))) continue;
    }
    if (await db.deleteFilesOwnedBy([name], userhash)) {
      removed++;
      // Drop the serving cache so a deleted file cannot be resolved from a
      // cached row and a stale signed URL, and purge the edge copies so the
      // file stops streaming from the CDN immediately.
      await mediaCache.invalidate(name, { purge: true, row }).catch(() => {});
      await forgetStoryboard(name);
      // If deleting the last file under a Vault item, purge the empty item so
      // no orphan shell stays behind in the Vault library.
      if (isVaultFile && typeof db.vaultFilesForItemAll === 'function' && typeof db.vaultPurgeItem === 'function') {
        try {
          const remaining = await db.vaultFilesForItemAll(row.vault_item_id, userhash);
          if (!Array.isArray(remaining) || remaining.length === 0) {
            await db.vaultPurgeItem(row.vault_item_id, userhash);
          }
        } catch { /* non-fatal cleanup */ }
      }
    }
  }
  return text(res, 200, `Removed ${removed} file(s).`);
}

/* --------------------------- albums ------------------------------ */

function validShort(short) { return /^[a-z0-9]{6}$/i.test(String(short || '')); }

async function allocateShort() {
  for (let i = 0; i < 40; i++) {
    const short = randomName();
    if (!await db.getAlbum(short)) return short;
  }
  return randomName(10);
}

// "files" arguments are single-space separated names; dedupe, keep order.
function parseFileList(raw) {
  const seen = new Set();
  const out = [];
  for (const n of String(raw || '').split(/\s+/).filter(Boolean)) {
    if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

// A file can be linked into an album when it is a public library file, or a
// live vault file owned by the album's owner. Another account's private vault
// file is never linkable. Vault files shared this way keep visibility=private
// and receive files.album_shared=true.
async function linkableAlbumFiles(ownerHash, names) {
  const allowed = [];
  for (const name of names) {
    const row = await db.getFile(name);
    if (!row || row.deleted_at) continue;
    if (row.expires_at && Number(row.expires_at) <= Date.now()) continue;
    if (row.vault_item_id) {
      if (!ownerHash || row.owner_hash !== ownerHash) continue;
      const item = await db.vaultGetItem(row.vault_item_id, ownerHash, { includeDeleted: true });
      if (!item || item.deleted_at || item.status === 'takedown') continue;
      allowed.push(name);
      continue;
    }
    const isPublic = row.visibility == null || (row.visibility !== 'private' && row.visibility !== 'internal');
    if (isPublic) allowed.push(name);
  }
  return allowed;
}

// Clears the serving metadata cache after album membership changes. Removing
// an album link revokes public reachability, so purge the edge copy as well.
async function invalidateAlbumFileCaches(names, { purge = false } = {}) {
  const seen = new Set();
  for (const name of names || []) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const row = await Promise.resolve().then(() => db.getFile(name)).catch(() => null);
    if (!row) continue;
    if (!row.vault_item_id && !purge) continue;
    await mediaCache.invalidate(name, { purge, row }).catch(() => {});
  }
}

async function handleCreateAlbum(req, res) {
  // A valid session is authoritative; the body field is the fallback for the
  // plain reference-style API clients that authenticate with userhash only.
  const userhash = ownerFromReq(req) || '';
  const user = userhash ? await db.findUserByHash(userhash) : null;
  if (userhash && !user) return text(res, 401, 'That userhash is not valid.');

  const title = String(req.body.title || '').trim().slice(0, 200);
  const desc = String(req.body.desc || '').trim().slice(0, 2000);
  const files = parseFileList(req.body.files);
  if (!title) return text(res, 400, 'An album needs a title.');
  if (!files.length) return text(res, 400, 'An album needs at least one file.');
  if (files.length > config.albumMaxFiles) {
    return text(res, 413, `Albums are limited to ${config.albumMaxFiles} files.`);
  }

  const short = await allocateShort();
  const ownerHash = user ? userhash : null;
  const allowed = await linkableAlbumFiles(ownerHash, files);
  await db.createAlbum({ short, ownerHash, title, description: desc });
  await db.setAlbumFiles(short, allowed);
  await invalidateAlbumFileCaches(allowed, { purge: false });
  return text(res, 200, publicUrl(req, `/a/${short}`));
}

// The reference service treats editalbum as a direct overwrite of every
// supplied field, so all three are required here as well.
async function handleEditAlbum(req, res) {
  const album = await ownAlbum(req, res);
  if (!album) return null;
  const title = String(req.body.title || '').trim().slice(0, 200);
  const desc = String(req.body.desc || '').trim().slice(0, 2000);
  const files = parseFileList(req.body.files);
  if (!title) return text(res, 400, 'An album needs a title.');
  if (files.length > config.albumMaxFiles) {
    return text(res, 413, `Albums are limited to ${config.albumMaxFiles} files.`);
  }
  const oldNames = await db.albumFileNames(album.short);
  const ownerHash = album.owner_hash || ownerFromReq(req) || '';
  const allowed = await linkableAlbumFiles(ownerHash, files);
  await db.setAlbumMeta(album.short, title, desc);
  await db.setAlbumFiles(album.short, allowed);
  await invalidateAlbumFileCaches(oldNames, { purge: true });
  await invalidateAlbumFileCaches(allowed, { purge: false });
  return text(res, 200, publicUrl(req, `/a/${album.short}`));
}

async function handleAddToAlbum(req, res) {
  const album = await ownAlbum(req, res);
  if (!album) return null;
  const files = parseFileList(req.body.files);
  if (!files.length) return text(res, 400, 'No files were named.');
  const ownerHash = album.owner_hash || ownerFromReq(req) || '';
  const allowed = await linkableAlbumFiles(ownerHash, files);
  const existing = new Set(await db.albumFileNames(album.short));
  const pending = allowed.filter(name => !existing.has(name));
  if (await db.albumCount(album.short) + pending.length > config.albumMaxFiles) {
    return text(res, 413, `Albums are limited to ${config.albumMaxFiles} files.`);
  }
  const added = await db.addToAlbum(album.short, allowed);
  await invalidateAlbumFileCaches(allowed, { purge: false });
  return text(res, 200, `Added ${added} file(s).`);
}

async function handleRemoveFromAlbum(req, res) {
  const album = await ownAlbum(req, res);
  if (!album) return null;
  const files = parseFileList(req.body.files);
  if (!files.length) return text(res, 400, 'No files were named.');
  const removed = await db.removeFromAlbum(album.short, files);
  await invalidateAlbumFileCaches(files, { purge: true });
  return text(res, 200, `Removed ${removed} file(s).`);
}

// Deleting an album removes the files it owns from core storage (Discord/HF
// objects, metadata row, edge cache, hover storyboard) as well as the album
// links. Files owned by another account that were merely linked into the album
// are left untouched — only their album link disappears.
async function deleteAlbumFiles(album, userhash) {
  const names = await db.albumFileNames(album.short);
  const links = await db.albumLinksForFiles(names);
  const albumsByFile = new Map();
  for (const link of links || []) {
    if (!albumsByFile.has(link.file_name)) albumsByFile.set(link.file_name, []);
    albumsByFile.get(link.file_name).push(link.album_short);
  }
  const storage = getStorage();
  let removed = 0;
  for (const name of names) {
    const row = await db.getFile(name);
    if (!row) continue;
    // Vault files are never destroyed by deleting an album; they return to
    // the private Vault library (or stay shared through another album).
    if (row.vault_item_id) continue;
    // A file still linked to another album must remain in storage and in that
    // album; only this album's link is removed by deleteAlbum().
    if (!album.owner_hash || row.owner_hash !== album.owner_hash) continue;
    const inOtherAlbum = (albumsByFile.get(name) || []).some(short => short !== album.short);
    if (inOtherAlbum) continue;
    try {
      await storage.remove(row);
    } catch (err) {
      console.error('album file delete failed:', err);
      continue;
    }
    try {
      if (await db.deleteFilesOwnedBy([name], userhash)) {
        removed += 1;
        await mediaCache.invalidate(name, { purge: true, row }).catch(() => {});
        await forgetStoryboard(name);
      }
    } catch (err) {
      console.error('album file metadata delete failed:', err);
    }
  }
  return removed;
}

async function purgeUnlinkedVaultAlbumFiles(names) {
  for (const name of new Set(names || [])) {
    const row = await Promise.resolve().then(() => db.getFile(name)).catch(() => null);
    if (row && row.vault_item_id) {
      await mediaCache.invalidate(name, { purge: true, row }).catch(() => {});
    }
  }
}

async function handleDeleteAlbum(req, res) {
  const album = await ownAlbum(req, res);
  if (!album) return null;
  const userhash = ownerFromReq(req) || '';
  const names = await db.albumFileNames(album.short);
  const files = await deleteAlbumFiles(album, userhash);
  await db.deleteAlbum(album.short);
  await purgeUnlinkedVaultAlbumFiles(names);
  if (!files) return text(res, 200, 'Album deleted.');
  return text(res, 200, 'Album deleted. ' + files + ' file' + (files === 1 ? '' : 's') + ' removed from storage too.');
}

// Bulk form of deletealbum: "shorts" is a whitespace/comma separated list.
// Every album must belong to the caller; albums owned by someone else are
// skipped (and only reported when nothing at all was deleted).
async function handleDeleteAlbums(req, res) {
  const userhash = ownerFromReq(req) || '';
  const user = await db.findUserByHash(userhash);
  if (!user) return text(res, 401, 'A valid userhash is required to manage albums.');
  const shorts = [...new Set(String(req.body.shorts || '').split(/[\s,]+/).filter(Boolean))];
  if (!shorts.length) return text(res, 400, 'No albums were named.');
  if (shorts.length > 200) return text(res, 413, 'Too many albums in one request.');
  let deleted = 0;
  let forbidden = 0;
  let filesRemoved = 0;
  for (const short of shorts) {
    if (!validShort(short)) continue;
    const album = await db.getAlbum(short);
    if (!album) continue;
    if (!album.owner_hash || album.owner_hash !== userhash) { forbidden += 1; continue; }
    const names = await db.albumFileNames(album.short);
    const files = await deleteAlbumFiles(album, userhash);
    await db.deleteAlbum(album.short);
    await purgeUnlinkedVaultAlbumFiles(names);
    deleted += 1;
    filesRemoved += files;
  }
  if (!deleted) {
    if (forbidden) return text(res, 403, 'You do not own those albums.');
    return text(res, 404, 'No such album.');
  }
  const tail = filesRemoved ? ' and ' + filesRemoved + ' file' + (filesRemoved === 1 ? '' : 's') : '';
  return text(res, 200, 'Deleted ' + deleted + ' album' + (deleted === 1 ? '' : 's') + tail + '.');
}

// Shared ownership gate for every mutating album request.
async function ownAlbum(req, res) {
  const userhash = ownerFromReq(req) || '';
  const user = await db.findUserByHash(userhash);
  if (!user) { text(res, 401, 'A valid userhash is required to manage albums.'); return null; }
  const short = String(req.body.short || '');
  if (!validShort(short)) { text(res, 400, 'That album id is not valid.'); return null; }
  const album = await db.getAlbum(short);
  if (!album) { text(res, 404, 'No such album.'); return null; }
  // Anonymous albums exist but are permanently unmanageable.
  if (!album.owner_hash || album.owner_hash !== userhash) {
    text(res, 403, 'You do not own that album.'); return null;
  }
  return album;
}

/* --------------------------- router ------------------------------ */

// Multipart forms may repeat a field name (the upload form ships hidden inputs
// and the upload script also appends them). Multer then hands us an array.
// Collapse each repeated field to its last non-empty value, which is what a
// single-valued form post would have produced.
function singleValue(value) {
  if (!Array.isArray(value)) return value;
  const parts = value.filter(v => v !== undefined && v !== null && v !== '');
  return parts.length ? parts[parts.length - 1] : '';
}

function normalizeBody(body) {
  const out = {};
  for (const [key, value] of Object.entries(body || {})) out[key] = singleValue(value);
  return out;
}

async function handleApi(req, res) {
  req.body = normalizeBody(req.body);
  const reqtype = String(req.body.reqtype || '').trim();
  switch (reqtype) {
    case 'fileupload':      return handleFileUpload(req, res);
    case 'urlupload':       return handleUrlUpload(req, res);
    case 'deletefiles':     return handleDeleteFiles(req, res);
    case 'createalbum':     return handleCreateAlbum(req, res);
    case 'editalbum':       return handleEditAlbum(req, res);
    case 'addtoalbum':      return handleAddToAlbum(req, res);
    case 'removefromalbum': return handleRemoveFromAlbum(req, res);
    case 'deletealbum':     return handleDeleteAlbum(req, res);
    case 'deletealbums':    return handleDeleteAlbums(req, res);
    default:                return text(res, 412, 'Unknown or missing reqtype.');
  }
}

module.exports = { handleApi, allocateName, commitUpload, ipIsPrivate, assertPublicUrl };
