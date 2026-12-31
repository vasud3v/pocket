'use strict';

// Thin wrapper over the metadata adapter for `public.discord_hls_segments`.
// All reads/writes go through dbAdapter so production uses the same transport
// as the rest of the metadata layer (curl on GitHub runners, where plain fetch
// gets a Cloudflare challenge from the Supabase zone).

const db = require('./dbAdapter');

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
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

async function saveDiscordHlsSegment(row) {
  if (typeof db.saveDiscordHlsSegment !== 'function') {
    throw new Error('discord_hls_segments storage is unavailable');
  }
  return db.saveDiscordHlsSegment(row);
}

async function getDiscordHlsSegment(fileName, quality, segIndex) {
  if (typeof db.getDiscordHlsSegment !== 'function') return null;
  return db.getDiscordHlsSegment(fileName, quality, segIndex);
}

async function updateDiscordHlsSegment(id, row) {
  if (typeof db.updateDiscordHlsSegment !== 'function') return null;
  return db.updateDiscordHlsSegment(id, row);
}

module.exports = {
  listDiscordHlsSegments,
  saveDiscordHlsSegment,
  getDiscordHlsSegment,
  updateDiscordHlsSegment,
};
