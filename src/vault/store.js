'use strict';

// Owner-scoped vault item store.
//
// Every function takes the owner's userhash (users.userhash / files.owner_hash)
// and delegates to the active metadata backend (SQLite locally, Supabase in
// production). The backend query includes `owner_hash = <owner>`, so another
// owner's row is simply absent: callers never see or mutate it.

const crypto = require('crypto');
const { isMagnetUrl, magnetTitle } = require('./magnet');

// Resolved per call, not at require time, so a test can point DATA_DIR at a
// fresh database after this module is loaded.
function backend() {
  return require('../dbAdapter');
}

function titleFromUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return 'Untitled';
  if (isMagnetUrl(value)) {
    const magnetName = magnetTitle(value);
    if (magnetName) return magnetName;
  }
  try {
    const url = new URL(value);
    const base = url.pathname.split('/').filter(Boolean).pop();
    const title = base ? decodeURIComponent(base) : url.hostname;
    return (title || 'Untitled').slice(0, 200);
  } catch {
    return value.slice(0, 200);
  }
}

async function createItem({ owner, url, title, sourceKind = 'url', sourceUrl, status = 'queued', totalBytes = 0 } = {}) {
  if (!owner) throw new Error('owner is required');
  const source = sourceUrl !== undefined ? sourceUrl : url;
  if (!source) throw new Error('url is required');
  const id = crypto.randomUUID();
  return backend().vaultCreateItem({
    id,
    ownerHash: String(owner),
    title: title || titleFromUrl(source),
    sourceKind,
    sourceUrl: source,
    status,
    totalBytes,
  });
}

async function getItem(id, owner) {
  if (!id || !owner) return null;
  return backend().vaultGetItem(String(id), String(owner));
}

// Includes soft-deleted rows; used by the trash view and restore/purge paths.
async function getItemForTrash(id, owner) {
  if (!id || !owner) return null;
  return backend().vaultGetItem(String(id), String(owner), { includeDeleted: true });
}

async function listItems(owner, options = {}) {
  if (!owner) return [];
  return backend().vaultListItems(String(owner), options);
}

async function softDeleteItem(id, owner) {
  if (!id || !owner) return false;
  return backend().vaultSoftDeleteItem(String(id), String(owner));
}

module.exports = {
  createItem,
  getItem,
  getItemForTrash,
  listItems,
  softDeleteItem,
  titleFromUrl,
};
