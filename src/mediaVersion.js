'use strict';

// The identity of the bytes a file currently resolves to.
//
// Every cache layer is told media is `immutable`, but the variant served under a
// name changes once the transcoder finishes: `?stream=1` switches from the
// original QuickTime/HEIC bytes to the MP4 derivative. Hashing the object the
// row points at makes that switch a new URL (and therefore a new cache entry)
// instead of a stale hit, and lets a conditional GET answer 304 only for the
// same variant.
//
// Lives in its own module because both the HTTP layer (URLs, ETag) and the edge
// warm-up (which must hit exactly the URL a player will ask for) need it.

const crypto = require('crypto');

function mediaVersion(row) {
  if (!row) return '0';
  const identity = `${row.preview_key || row.object_key || ''}:${row.size}:${row.preview_status || ''}`;
  return crypto.createHash('sha1').update(identity).digest('hex').slice(0, 8);
}

// The URL shapes a player asks for on first contact: the watch-page stream and
// the smallest ladder rendition (what a phone on a slow link opens with).
function mediaPaths(row, { includeRenditions = true } = {}) {
  if (!row || !row.name) return [];
  const version = mediaVersion(row);
  const base = `/files/${encodeURIComponent(row.name)}?stream=1&v=${version}`;
  const paths = [base];
  if (!includeRenditions) return paths;
  try {
    const list = JSON.parse(row.preview_renditions || '[]');
    const heights = list.map(item => Number(item && item.height)).filter(h => Number.isFinite(h) && h > 0);
    if (heights.length > 1) {
      const smallest = Math.min(...heights);
      paths.push(`${base}&q=${smallest}`);
    }
  } catch { /* a malformed ladder just means one URL is warmed */ }
  return paths;
}

module.exports = { mediaVersion, mediaPaths };
