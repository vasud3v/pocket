'use strict';

// Purge a file's cached copies from Cloudflare when its bytes go away.
//
// The media cache rule stores /files/* and /i/* for as long as the origin's
// Cache-Control allows — up to a year for a permanent file. Without a purge, a
// deleted file would keep streaming from the edge until that TTL expires, which
// turns "delete my file" into "delete my file in twelve months".
//
// Purging is best effort and never blocks the delete: metadata is already gone,
// so a failed purge is a stale cache entry, not a data leak the operator cannot
// fix by hand. Purge by URL (exact match, query string included) rather than by
// tag, because Cache-Tag purging is Enterprise-only.
//
// Configuration (all optional):
//   CLOUDFLARE_ZONE_ID            zone that fronts the media URLs
//   CLOUDFLARE_CACHE_PURGE_TOKEN  token with Zone -> Cache Purge: Purge
//                                 (CLOUDFLARE_FIREWALL_TOKEN works too when it
//                                  carries that permission)
//   PUBLIC_BASE_URL              origin used to build the purged URLs

const PURGE_TIMEOUT_MS = 4000;
const MAX_URLS_PER_CALL = 30;
const { mediaVersion } = require('./mediaVersion');

function token() {
  return process.env.CLOUDFLARE_CACHE_PURGE_TOKEN || process.env.CLOUDFLARE_FIREWALL_TOKEN || '';
}

function configured() {
  return Boolean(process.env.CLOUDFLARE_ZONE_ID && token());
}

function baseUrl() {
  return String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
}

// Every URL shape the app hands to a player for one file. Renditions differ
// only by the `q` parameter, and each one is a separate cache entry.
function mediaUrls(name, renditions, version = null) {
  const base = baseUrl();
  if (!base || !name) return [];
  const path = `${base}/files/${encodeURIComponent(name)}`;
  const urls = [path, `${path}?stream=1`];
  if (version) urls.push(`${path}?stream=1&v=${encodeURIComponent(version)}`);
  for (const height of renditions || []) {
    const value = Number(height);
    if (Number.isFinite(value) && value > 0) {
      urls.push(`${path}?stream=1&q=${value}`);
      if (version) urls.push(`${path}?stream=1&q=${value}&v=${encodeURIComponent(version)}`);
    }
  }
  return urls;
}

async function purgeUrls(urls) {
  const zone = process.env.CLOUDFLARE_ZONE_ID;
  if (!zone || !token() || !urls.length) return false;
  let purged = true;
  for (let i = 0; i < urls.length; i += MAX_URLS_PER_CALL) {
    const chunk = urls.slice(i, i + MAX_URLS_PER_CALL);
    try {
      const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ files: chunk }),
        signal: AbortSignal.timeout(PURGE_TIMEOUT_MS),
      });
      if (!response.ok) {
        purged = false;
        const body = await response.text().catch(() => '');
        console.warn(`[purge] ${response.status} ${body.slice(0, 200)}`);
      }
    } catch (err) {
      purged = false;
      console.warn('[purge] request failed:', err.message);
    }
  }
  return purged;
}

// Fire-and-forget from the delete paths. `row` may be partial: only the name and
// the rendition ladder are used.
async function purgeFile(name, row = {}) {
  if (!configured()) return false;
  let entries = [];
  try {
    const list = JSON.parse(row.preview_renditions || '[]');
    if (Array.isArray(list)) entries = list.filter(item => item && typeof item === 'object');
  } catch { /* a malformed ladder must not stop the purge */ }
  const heights = entries.map(item => item.height);
  const hasVersionFields = row && (row.object_key || row.preview_key || row.size != null);
  const version = hasVersionFields ? mediaVersion(row) : null;
  const urls = mediaUrls(name, heights, version);
  const base = baseUrl();
  if (base) {
    const path = `${base}/files/${encodeURIComponent(name)}`;
    for (const entry of entries) {
      if (!entry || !entry.hls || !entry.height) continue;
      urls.push(`${path}?stream=1&hls=1&q=${entry.height}`);
      if (version) urls.push(`${path}?stream=1&hls=1&q=${entry.height}&v=${encodeURIComponent(version)}`);
      urls.push(`${base}/api/hls/${encodeURIComponent(name)}/${entry.height}.m3u8`);
    }
    if (entries.some(entry => entry.hls)) urls.push(`${base}/api/hls/${encodeURIComponent(name)}/master.m3u8`);
  }
  return purgeUrls(urls);
}

module.exports = { configured, purgeFile, purgeUrls, mediaUrls };
