'use strict';

// Archive inventory: the read-only analysis behind Phase 0.
//
// This module answers one question and nothing else: *how much do we actually
// hold, and how much of it is duplicated?* It never touches a byte store, never
// writes a row, and never needs a Telegram account. Everything the later phases
// schedule — session count, part budget, whether a 4K rung is even on the table
// — is derived from the report this produces.
//
// Pure by design: the caller feeds it metadata rows (whatever the DB adapter
// returns) and gets back a plain object. No I/O, so the numbers are reproducible
// in tests and can be re-derived from a saved JSON dump after the fact.

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

const SIZE_BUCKETS = [
  { label: '<1 MB', max: MB },
  { label: '1-10 MB', max: 10 * MB },
  { label: '10-100 MB', max: 100 * MB },
  { label: '100 MB-1 GB', max: GB },
  { label: '1-10 GB', max: 10 * GB },
  { label: '>10 GB', max: Infinity },
];

// Mime -> coarse class. The class is what the plan cares about (a video needs a
// ladder, an image does not), so an unknown subtype still lands somewhere useful.
function mimeClass(mime, originalName) {
  const type = String(mime || '').toLowerCase();
  const name = String(originalName || '').toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  if (type.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ts', 'wmv', 'flv'].includes(ext)) return 'video';
  if (type.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'avif', 'bmp', 'tiff'].includes(ext)) return 'image';
  if (type.startsWith('audio/') || ['mp3', 'm4a', 'flac', 'wav', 'opus', 'ogg', 'aac'].includes(ext)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'xz', 'apk', 'iso'].includes(ext)) return 'archive';
  return 'document';
}

function bucketFor(size) {
  const bytes = Number(size) || 0;
  for (const bucket of SIZE_BUCKETS) if (bytes < bucket.max) return bucket.label;
  return SIZE_BUCKETS[SIZE_BUCKETS.length - 1].label;
}

// A row can only be archived if we know where the bytes are. Discovering this
// now is the difference between "backfill everything" and "backfill 96% and
// discover the rest on day three".
function locate(row) {
  const storage = String((row && row.storage) || 'discord').toLowerCase();
  if (storage === 'hf') {
    return row.account_id && row.object_key
      ? { ok: true, storage }
      : { ok: false, storage, reason: 'hf row without account_id/object_key' };
  }
  if (storage === 'discord') {
    return row.message_id && row.channel_id
      ? { ok: true, storage }
      : { ok: false, storage, reason: 'discord row without message_id/channel_id' };
  }
  return { ok: false, storage, reason: `unknown storage "${storage}"` };
}

// Rendition heights already stored for a row, so the report can say how many
// videos already have a ladder and how high it goes. Bad JSON is not fatal:
// the row is counted as "no ladder" and flagged.
function renditionHeights(row) {
  const raw = row && row.preview_renditions;
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .map(entry => Number(entry && entry.height) || 0)
      .filter(h => h > 0)
      .sort((a, b) => b - a);
  } catch {
    return [];
  }
}

function emptyBucketMap() {
  const out = {};
  for (const bucket of SIZE_BUCKETS) out[bucket.label] = { files: 0, bytes: 0 };
  return out;
}

/**
 * The whole Phase 0 report.
 *
 * @param {Array<object>} rows  metadata rows (files table shape)
 * @param {object} [options]    { now } for reproducible expiry counts
 */
function analyse(rows, options = {}) {
  const now = Number(options.now) || Date.now();
  const list = Array.isArray(rows) ? rows : [];

  const report = {
    generatedAt: now,
    files: list.length,
    bytes: 0,
    byStorage: {},
    byClass: {},
    byStatus: {},
    sizeBuckets: emptyBucketMap(),
    duplicates: {
      bySha256: { groups: 0, redundantFiles: 0, redundantBytes: 0 },
      byFingerprint: { groups: 0, redundantFiles: 0, redundantBytes: 0 },
    },
    incremental: 0, // bytes we would actually upload after dedupe
    unarchivable: [],
    expiring: 0,
    expiringBytes: 0,
    videos: {
      files: 0,
      bytes: 0,
      withLadder: 0,
      withAv1: 0,
      heights: {}, // max stored rendition height -> count
      source4kCandidates: 0, // best available rung >= 2160 is the only honest signal
    },
    ladderBytes: 0,
    warnings: [],
  };

  const bySha = new Map();
  const byFingerprint = new Map();

  for (const row of list) {
    const size = Number(row && row.size) || 0;
    const mime = String((row && row.mime) || '');
    const name = String((row && row.original_name) || (row && row.name) || '');
    const storage = String((row && row.storage) || 'discord').toLowerCase();
    const status = String((row && row.status) || 'ready').toLowerCase();
    const cls = mimeClass(mime, name);

    report.bytes += size;
    if (!report.byStorage[storage]) report.byStorage[storage] = { files: 0, bytes: 0 };
    report.byStorage[storage].files += 1;
    report.byStorage[storage].bytes += size;
    if (!report.byClass[cls]) report.byClass[cls] = { files: 0, bytes: 0 };
    report.byClass[cls].files += 1;
    report.byClass[cls].bytes += size;
    if (!report.byStatus[status]) report.byStatus[status] = { files: 0, bytes: 0 };
    report.byStatus[status].files += 1;
    report.byStatus[status].bytes += size;

    const bucket = report.sizeBuckets[bucketFor(size)];
    bucket.files += 1;
    bucket.bytes += size;

    // Expiry matters because a file that disappears in an hour is not worth an
    // hour of runner time; the archive still takes it, but last.
    const expires = Number(row && row.expires_at) || 0;
    if (expires > 0 && expires > now) {
      report.expiring += 1;
      report.expiringBytes += size;
    }

    const where = locate(row);
    if (!where.ok) {
      report.unarchivable.push({ name: row && row.name, size, storage, reason: where.reason });
    }

    // Dedupe signal 1: an identical sha256 was already recorded.
    const sha = String((row && row.sha256) || '').trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(sha)) {
      if (!bySha.has(sha)) bySha.set(sha, []);
      bySha.get(sha).push({ name: row && row.name, size });
    }

    // Dedupe signal 2: same size + mime + original file name. Weaker than a
    // hash, but it works for rows that predate sha256 and for the orphan walk,
    // where size+mime+filename is all Telegram/Discord gives us. The name is
    // part of the key on purpose: two different videos of coincidentally equal
    // size must never be collapsed into one archive copy.
    const fingerprint = `${size}:${mime}:${name.toLowerCase()}`;
    if (size > 0) {
      if (!byFingerprint.has(fingerprint)) byFingerprint.set(fingerprint, []);
      byFingerprint.get(fingerprint).push({ name: row && row.name, size, sha });
    }

    if (cls === 'video') {
      report.videos.files += 1;
      report.videos.bytes += size;
      const heights = renditionHeights(row);
      if (heights.length) {
        report.videos.withLadder += 1;
        report.videos.heights[heights[0]] = (report.videos.heights[heights[0]] || 0) + 1;
        if (heights[0] >= 2160) report.videos.source4kCandidates += 1;
      }
      try {
        const list2 = JSON.parse(row && row.preview_renditions ? row.preview_renditions : '[]');
        if (Array.isArray(list2) && list2.some(r => r && String(r.codec || '').toLowerCase() === 'av1')) {
          report.videos.withAv1 += 1;
        }
        for (const r of Array.isArray(list2) ? list2 : []) {
          report.ladderBytes += Number(r && r.size) || 0;
        }
      } catch { /* counted as no ladder above */ }
    }
  }

  // Redundant bytes: everything except one representative per group. This is the
  // number that decides how many sessions the backfill costs, so it is reported
  // as a saving, not as a file count nobody can act on.
  for (const group of bySha.values()) {
    if (group.length < 2) continue;
    report.duplicates.bySha256.groups += 1;
    report.duplicates.bySha256.redundantFiles += group.length - 1;
    for (const entry of group.slice(1)) report.duplicates.bySha256.redundantBytes += entry.size;
  }
  // Fingerprint groups are only counted where no sha256 already proved it,
  // otherwise the same saving would be reported twice.
  for (const group of byFingerprint.values()) {
    if (group.length < 2) continue;
    const shaKnown = group.every(entry => entry.sha);
    if (shaKnown) continue;
    report.duplicates.byFingerprint.groups += 1;
    report.duplicates.byFingerprint.redundantFiles += group.length - 1;
    for (const entry of group.slice(1)) report.duplicates.byFingerprint.redundantBytes += entry.size;
  }

  const saving = report.duplicates.bySha256.redundantBytes + report.duplicates.byFingerprint.redundantBytes;
  report.incremental = Math.max(0, report.bytes - saving);

  if (report.unarchivable.length) {
    report.warnings.push(
      `${report.unarchivable.length} row(s) carry no usable byte location and cannot be archived as-is`
    );
  }
  if (!report.files) {
    report.warnings.push('no rows: run this against the live metadata backend (SUPABASE_URL + SERVICE_ROLE_KEY)');
  }
  return report;
}

// Deterministic, column-aligned text. The plan is read in a terminal, so this
// avoids a dependency and stays readable over SSH.
function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  // Whole numbers stay whole: "3 GB" reads better than "3.0 GB", and a report a
  // human distrusts is a report a human ignores.
  const shown = value >= 100 || unit === 0
    ? String(Math.round(value))
    : value.toFixed(1).replace(/\.0$/, '');
  return `${shown} ${units[unit]}`;
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function padLeft(value, width) {
  const text = String(value);
  return text.length >= width ? text : ' '.repeat(width - text.length) + text;
}

function formatReport(report) {
  const lines = [];
  const rule = '-'.repeat(64);
  lines.push('Catbox archive inventory (Phase 0, read-only)');
  lines.push(rule);
  lines.push(`${pad('files', 22)}${padLeft(report.files, 10)}   ${formatBytes(report.bytes)}`);
  lines.push(`${pad('upload after dedupe', 22)}${padLeft(report.duplicates.bySha256.redundantFiles + report.duplicates.byFingerprint.redundantFiles, 10)} duplicate   ${formatBytes(report.incremental)} to send`);

  const section = (title, map) => {
    const keys = Object.keys(map).sort();
    if (!keys.length) return;
    lines.push('');
    lines.push(title);
    for (const key of keys) {
      const entry = map[key];
      lines.push(`  ${pad(key, 20)}${padLeft(entry.files, 8)}   ${padLeft(formatBytes(entry.bytes), 10)}`);
    }
  };

  section('by storage', report.byStorage);
  section('by class', report.byClass);
  section('by status', report.byStatus);
  section('by size', report.sizeBuckets);

  lines.push('');
  lines.push('duplicates');
  lines.push(`  sha256      ${padLeft(report.duplicates.bySha256.groups, 6)} group(s), ${formatBytes(report.duplicates.bySha256.redundantBytes)} redundant`);
  lines.push(`  size+mime   ${padLeft(report.duplicates.byFingerprint.groups, 6)} group(s), ${formatBytes(report.duplicates.byFingerprint.redundantBytes)} redundant (no sha256 recorded)`);

  lines.push('');
  lines.push('video');
  lines.push(`  files           ${report.videos.files} (${formatBytes(report.videos.bytes)})`);
  lines.push(`  with ladder     ${report.videos.withLadder}   av1 sidecars: ${report.videos.withAv1}`);
  lines.push(`  ladder bytes    ${formatBytes(report.ladderBytes)}`);
  const heights = Object.keys(report.videos.heights).sort((a, b) => Number(b) - Number(a));
  if (heights.length) {
    lines.push(`  best rung       ${heights.map(h => `${h}p:${report.videos.heights[h]}`).join('  ')}`);
  }
  lines.push(`  4K available    ${report.videos.source4kCandidates} file(s) already carry a 2160 rendition`);
  lines.push('                  (source height for the rest is only known after probing in P6)');

  lines.push('');
  lines.push(`expiring          ${report.expiring} file(s), ${formatBytes(report.expiringBytes)}`);
  lines.push(`unarchivable      ${report.unarchivable.length} file(s)`);
  for (const entry of report.unarchivable.slice(0, 10)) {
    lines.push(`  ${entry.name}  ${formatBytes(entry.size)}  ${entry.reason}`);
  }
  if (report.unarchivable.length > 10) lines.push(`  ... ${report.unarchivable.length - 10} more`);
  if (report.warnings.length) {
    lines.push('');
    for (const warning of report.warnings) lines.push(`! ${warning}`);
  }
  return lines.join('\n');
}

module.exports = {
  analyse, formatReport, formatBytes, mimeClass, bucketFor, locate, renditionHeights,
  SIZE_BUCKETS,
};
