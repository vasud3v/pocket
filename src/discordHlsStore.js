'use strict';

// Thin wrapper over the metadata adapter for `public.discord_hls_segments`
// with a bounded in-memory segment cache so playback and seeking avoid
// hundreds of Supabase round-trips per video.
// All reads/writes go through dbAdapter so production uses the same transport
// as the rest of the metadata layer (curl on GitHub runners, where plain fetch
// gets a Cloudflare challenge from the Supabase zone).

const db = require('./dbAdapter');

const MAX_SEG_CACHE = 5000;
const SEG_CACHE_TTL_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const segCache = new Map();

function segKey(fileName, quality, segIndex) {
  return `${fileName}|${Number(quality)}|${Number(segIndex)}`;
}

function cacheSegment(row) {
  if (!row || !row.file_name || row.quality == null || row.seg_index == null) return;
  const now = Date.now();
  let expiresAt = now + SEG_CACHE_TTL_MS;
  const cdnExp = Number(row.cdn_expires_at);
  if (Number.isFinite(cdnExp) && cdnExp > 0) {
    expiresAt = Math.min(expiresAt, cdnExp - EXPIRY_MARGIN_MS);
  }
  if (expiresAt <= now) return;
  const k = segKey(row.file_name, row.quality, row.seg_index);
  if (segCache.size >= MAX_SEG_CACHE && !segCache.has(k)) {
    const oldest = segCache.keys().next().value;
    if (oldest !== undefined) segCache.delete(oldest);
  }
  segCache.set(k, { row, expiresAt });
}

function getCachedSegment(fileName, quality, segIndex) {
  const k = segKey(fileName, quality, segIndex);
  const hit = segCache.get(k);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    segCache.delete(k);
    return null;
  }
  return hit.row;
}

function invalidateSegment(fileName, quality, segIndex) {
  segCache.delete(segKey(fileName, quality, segIndex));
}

function clearSegmentCache() {
  segCache.clear();
}

async function listDiscordHlsSegments(fileName, quality = null) {
  if (typeof db.listDiscordHlsSegments !== 'function') return [];
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 50000; offset += pageSize) {
    let page = [];
    try {
      page = await db.listDiscordHlsSegments(fileName, { quality, limit: pageSize, offset });
    } catch {
      break;
    }
    if (!Array.isArray(page) || !page.length) break;
    for (const row of page) cacheSegment(row);
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

async function saveDiscordHlsSegment(row) {
  if (typeof db.saveDiscordHlsSegment !== 'function') {
    throw new Error('discord_hls_segments storage is unavailable');
  }
  const res = await db.saveDiscordHlsSegment(row);
  if (row && row.file_name != null) invalidateSegment(row.file_name, row.quality, row.seg_index);
  return res;
}

async function getDiscordHlsSegment(fileName, quality, segIndex) {
  const cached = getCachedSegment(fileName, quality, segIndex);
  if (cached) return cached;
  if (typeof db.getDiscordHlsSegment !== 'function') return null;
  const row = await db.getDiscordHlsSegment(fileName, quality, segIndex);
  if (row) cacheSegment(row);
  return row;
}

async function updateDiscordHlsSegment(id, row) {
  if (typeof db.updateDiscordHlsSegment !== 'function') return null;
  const res = await db.updateDiscordHlsSegment(id, row);
  for (const [k, v] of segCache) {
    if (v && v.row && String(v.row.id) === String(id)) {
      segCache.delete(k);
    }
  }
  return res;
}

module.exports = {
  listDiscordHlsSegments,
  saveDiscordHlsSegment,
  getDiscordHlsSegment,
  updateDiscordHlsSegment,
  clearSegmentCache,
};
