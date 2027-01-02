'use strict';

// Thin wrapper over the metadata adapter for `public.video_subtitles`.
// All reads/writes go through dbAdapter so production uses the same transport
// as the rest of the metadata layer (curl on GitHub runners).

const db = require('./dbAdapter');

async function listSubtitles(fileName) {
  if (typeof db.listSubtitles !== 'function') return [];
  return db.listSubtitles(fileName);
}

async function getSubtitle(fileName, lang, source = null) {
  if (typeof db.getSubtitle !== 'function') return null;
  return db.getSubtitle(fileName, lang, source);
}

async function saveSubtitle(row) {
  if (typeof db.saveSubtitle !== 'function') {
    throw new Error('video_subtitles storage is unavailable');
  }
  return db.saveSubtitle(row);
}

async function updateSubtitle(id, patch) {
  if (typeof db.updateSubtitle !== 'function') return null;
  return db.updateSubtitle(id, patch);
}

async function deleteSubtitle(fileName, lang = null, source = null) {
  if (typeof db.deleteSubtitle !== 'function') return 0;
  return db.deleteSubtitle(fileName, lang, source);
}

async function claimNextSubtitleJob(workerId, { leaseMs = 30 * 60 * 1000, maxAttempts = 3 } = {}) {
  if (typeof db.claimNextSubtitleJob !== 'function') return null;
  return db.claimNextSubtitleJob(workerId, { leaseMs, maxAttempts });
}

async function renewSubtitleLease(id, workerId) {
  if (typeof db.renewSubtitleLease === 'function') return db.renewSubtitleLease(id, workerId);
  if (typeof db.updateSubtitle === 'function') {
    return db.updateSubtitle(id, { locked_by: String(workerId), locked_at: Date.now(), updated_at: Date.now() });
  }
  return 0;
}

async function searchSubtitles(query, { ownerHash = null, publicOnly = false, limit = 25 } = {}) {
  if (typeof db.searchSubtitles !== 'function') return [];
  return db.searchSubtitles(query, { ownerHash, publicOnly, limit });
}

module.exports = {
  listSubtitles,
  getSubtitle,
  saveSubtitle,
  updateSubtitle,
  deleteSubtitle,
  claimNextSubtitleJob,
  renewSubtitleLease,
  searchSubtitles,
};
