'use strict';

// Persistent Discord-backed storyboard sprite sheets.
// - Uploads generated sheet_i.jpg (~80-150 KiB each) to Discord via DiscordStorage.
// - Saves only tiny metadata rows in Supabase `public.video_storyboards`.
// - Survives every hub restart forever with zero HF storage and zero DB image blobs.

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { mkdtemp } = require('./tmp');
const path = require('path');
const { config } = require('./config');
const hlsDiscord = require('./hlsDiscord');

const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const POS_CACHE_TTL_MS = 60 * 60 * 1000;
const NEG_CACHE_TTL_MS = 60 * 1000;
const MAX_MEM = 2000;
const metaCache = new Map();
const sheetUrlCache = new Map();
const inFlightUploads = new Set();
let cachedDiscordClient = null;

function rememberSheetUrl(fileName, sheetIndex, url, expiresAt) {
  if (!fileName || !url || !/^https?:\/\//i.test(String(url))) return;
  const exp = Number(expiresAt) || (Date.now() + POS_CACHE_TTL_MS);
  if (exp <= Date.now() + EXPIRY_MARGIN_MS) return;
  const key = `${fileName}:${Number(sheetIndex) || 0}`;
  if (sheetUrlCache.size >= MAX_MEM * 2) {
    const oldest = sheetUrlCache.keys().next().value;
    if (oldest) sheetUrlCache.delete(oldest);
  }
  sheetUrlCache.set(key, { url, expiresAt: Math.min(exp - EXPIRY_MARGIN_MS, Date.now() + POS_CACHE_TTL_MS) });
}

function sbCreds() {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  return (url && key) ? { url, key } : null;
}

function getExpiryFromUrl(url) {
  try {
    const { expiryFromUrl } = require('./storage/discord');
    if (typeof expiryFromUrl === 'function') {
      const exp = Number(expiryFromUrl(url));
      if (Number.isFinite(exp) && exp > 0) return exp;
    }
  } catch { /* fallback below */ }
  return Date.now() + 20 * 3600 * 1000;
}

function getDiscordStorage() {
  try {
    const shared = require('./storage').getStorage();
    if (shared && shared.discord && typeof shared.discord.upload === 'function') {
      return shared.discord;
    }
  } catch { /* fallback to memoized instance */ }
  if (cachedDiscordClient) return cachedDiscordClient;
  try {
    const { DiscordStorage } = require('./storage/discord');
    const bots = (config.discord && Array.isArray(config.discord.bots)) ? config.discord.bots : [];
    if (!bots.length) return null;
    cachedDiscordClient = new DiscordStorage(config);
    return cachedDiscordClient;
  } catch {
    return null;
  }
}

function buildMetaFromRows(fileName, rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  // Ignore synthetic/mock URLs (e.g. /__mock_cdn/...) leaked by test runs so
  // the API never advertises ready:true for sheets that will 404.
  const valid = rows.filter(r => r && /^https?:\/\//i.test(String(r.cdn_url || '')));
  if (!valid.length) return null;
  const sorted = [...valid].sort((a, b) => Number(a.sheet_index) - Number(b.sheet_index));
  // Require sheet 0 to exist; otherwise a partial upload would serve the wrong
  // sheet as the thumbnail or fail on ?i=0 requests.
  if (Number(sorted[0].sheet_index) !== 0) return null;
  const first = sorted[0];
  const version = first.version || 'v1';
  const cols = Number(first.cols) || 5;
  const rowsGrid = Number(first.rows) || 5;
  const count = Number(first.frame_count) || (sorted.length * cols * rowsGrid);
  const duration = Number(first.duration_sec) || 0;
  const interval = Number(first.interval_sec) || (count > 0 ? duration / count : 0);
  const enc = encodeURIComponent(fileName);
  const sheets = sorted.map(r => `/api/storyboard/${enc}/sheet.jpg?i=${Number(r.sheet_index)}&v=${encodeURIComponent(version)}`);
  return {
    ready: true,
    name: fileName,
    cols,
    rows: rowsGrid,
    count,
    sheetCount: sheets.length,
    tileW: Number(first.tile_w || first.tileW) > 0 ? Number(first.tile_w || first.tileW) : 0,
    tileH: Number(first.tile_h || first.tileH) > 0 ? Number(first.tile_h || first.tileH) : 0,
    duration,
    interval,
    version,
    sheet: sheets[0] || '',
    sheets,
  };
}

function isUrlFresh(row, nowMs = Date.now()) {
  if (!row || !row.cdn_url) return false;
  const exp = Number(row.cdn_expires_at);
  if (!Number.isFinite(exp) || exp <= 0) return false;
  return exp > nowMs + EXPIRY_MARGIN_MS;
}

async function fetchRows(fileName) {
  const sb = sbCreds();
  if (!sb || !fileName) return [];
  try {
    const resp = await fetch(
      `${sb.url}/rest/v1/video_storyboards?file_name=eq.${encodeURIComponent(fileName)}&order=sheet_index.asc`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return [];
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function loadStoryboardMeta(fileName) {
  if (!fileName) return null;
  const hit = metaCache.get(fileName);
  if (hit && hit.expiresAt > Date.now()) return hit.meta;
  const rows = await fetchRows(fileName);
  for (const r of rows) {
    if (r && r.cdn_url) rememberSheetUrl(fileName, r.sheet_index, r.cdn_url, r.cdn_expires_at);
  }
  const meta = buildMetaFromRows(fileName, rows);
  if (metaCache.size >= MAX_MEM) {
    const oldest = metaCache.keys().next().value;
    if (oldest) metaCache.delete(oldest);
  }
  // Cache misses briefly too so polling 30+ unbackfilled cards does not hammer
  // Supabase on every retry interval.
  metaCache.set(fileName, {
    meta,
    expiresAt: Date.now() + (meta ? POS_CACHE_TTL_MS : NEG_CACHE_TTL_MS),
  });
  return meta;
}

async function resolveSheetUrl(fileName, sheetIndex = 0, { storage = null } = {}) {
  const key = `${fileName}:${Number(sheetIndex) || 0}`;
  const cached = sheetUrlCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  if (cached) sheetUrlCache.delete(key);
  const rows = await fetchRows(fileName);
  const row = rows.find(r => Number(r.sheet_index) === Number(sheetIndex));
  if (!row) return null;
  if (isUrlFresh(row)) {
    rememberSheetUrl(fileName, sheetIndex, row.cdn_url, row.cdn_expires_at);
    return row.cdn_url;
  }

  const client = storage || getDiscordStorage();
  if (!client || typeof client.resolve !== 'function') return row.cdn_url || null;
  try {
    const freshUrl = await client.resolve({
      storage: 'discord',
      bot_id: row.bot_id,
      channel_id: row.channel_id,
      message_id: row.message_id,
      attachment_id: row.attachment_id,
    });
    if (freshUrl) {
      const sb = sbCreds();
      const nextExp = getExpiryFromUrl(freshUrl);
      if (sb) {
        await fetch(`${sb.url}/rest/v1/video_storyboards?id=eq.${encodeURIComponent(row.id)}`, {
          method: 'PATCH',
          headers: {
            apikey: sb.key,
            Authorization: `Bearer ${sb.key}`,
            'Content-Type': 'application/json',
            'User-Agent': 'curl/8.5.0',
          },
          body: JSON.stringify({ cdn_url: freshUrl, cdn_expires_at: nextExp }),
        }).catch(() => {});
      }
      return freshUrl;
    }
  } catch { /* fallback to stale if any */ }
  return row.cdn_url || null;
}

async function saveSheetsToDiscord({ fileName, meta, sheetBuffers, discordStorage = null } = {}) {
  const sb = sbCreds();
  const discord = discordStorage || getDiscordStorage();
  if (!sb || !discord || !fileName || !Array.isArray(sheetBuffers) || !sheetBuffers.length) {
    return { saved: 0 };
  }
  if (inFlightUploads.has(fileName)) return { saved: 0, skipped: 'in_flight' };
  inFlightUploads.add(fileName);
  const dir = await mkdtemp('mwp-sb-disc-');
  let saved = 0;
  try {
    for (let i = 0; i < sheetBuffers.length; i += 1) {
      const buf = sheetBuffers[i];
      if (!Buffer.isBuffer(buf) || !buf.length) {
        if (i === 0) break;
        continue;
      }
      const tmpPath = path.join(dir, `sheet_${i}.jpg`);
      await fsp.writeFile(tmpPath, buf);
      const nonce = hlsDiscord.makeSafeNonce(`sb-${fileName}`, 0, i);
      const uploaded = await discord.upload({
        filePath: tmpPath,
        originalName: `${fileName}-sb-${i}.jpg`,
        mime: 'image/jpeg',
        idempotencyKey: nonce,
      });
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
      const row = {
        file_name: fileName,
        sheet_index: i,
        cols: Number(meta && meta.cols) || 5,
        rows: Number(meta && meta.rows) || 5,
        frame_count: Number(meta && meta.count) || 0,
        duration_sec: Number(meta && meta.duration) || 0,
        interval_sec: Number(meta && meta.interval) || 0,
        version: (meta && meta.version) ? String(meta.version) : 'v1',
        bot_id: String(uploaded.botId || 'hub'),
        channel_id: String(uploaded.channelId),
        message_id: String(uploaded.messageId),
        attachment_id: uploaded.attachmentId ? String(uploaded.attachmentId) : null,
        cdn_url: uploaded.cdnUrl || null,
        cdn_expires_at: uploaded.cdnExpiresAt || getExpiryFromUrl(uploaded.cdnUrl),
        size_bytes: buf.length,
        created_at: Date.now(),
      };
      const resp = await fetch(`${sb.url}/rest/v1/video_storyboards?on_conflict=file_name,sheet_index`, {
        method: 'POST',
        headers: {
          apikey: sb.key,
          Authorization: `Bearer ${sb.key}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates',
          'User-Agent': 'curl/8.5.0',
        },
        body: JSON.stringify(row),
      });
      if (resp.ok) saved += 1;
      else if (i === 0) break;
    }
    if (saved > 0) metaCache.delete(fileName);
    return { saved };
  } catch (err) {
    console.warn(`[storyboard-discord] upload failed for ${fileName}: ${err.message}`);
    return { saved };
  } finally {
    inFlightUploads.delete(fileName);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function listBackedFileNames() {
  const sb = sbCreds();
  const names = new Set();
  if (!sb) return names;
  try {
    const resp = await fetch(
      `${sb.url}/rest/v1/video_storyboards?sheet_index=eq.0&select=file_name,cdn_url&limit=2000`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return names;
    const rows = await resp.json();
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r && r.file_name && /^https?:\/\//i.test(String(r.cdn_url || ''))) {
          names.add(String(r.file_name));
        }
      }
    }
  } catch { /* non-fatal */ }
  return names;
}

async function loadStoryboardMetas(fileNames) {
  const sb = sbCreds();
  const names = [...new Set((fileNames || []).filter(Boolean))];
  const result = new Map();
  if (!sb || !names.length) return result;
  try {
    const inList = names.join(',');
    const resp = await fetch(
      `${sb.url}/rest/v1/video_storyboards?file_name=in.(${encodeURIComponent(inList).replace(/%2C/g, ',')})&select=file_name,sheet_index,cols,rows,frame_count,duration_sec,interval_sec,version,cdn_url,cdn_expires_at&order=file_name.asc,sheet_index.asc`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return result;
    const data = await resp.json();
    const byFile = new Map();
    for (const row of Array.isArray(data) ? data : []) {
      if (!byFile.has(row.file_name)) byFile.set(row.file_name, []);
      byFile.get(row.file_name).push(row);
      if (row.cdn_url) rememberSheetUrl(row.file_name, row.sheet_index, row.cdn_url, row.cdn_expires_at);
    }
    for (const name of names) {
      const meta = buildMetaFromRows(name, byFile.get(name) || []);
      if (meta) {
        result.set(name, meta);
        if (metaCache.size < MAX_MEM) {
          metaCache.set(name, { meta, expiresAt: Date.now() + POS_CACHE_TTL_MS });
        }
      } else if (metaCache.size < MAX_MEM) {
        metaCache.set(name, { meta: null, expiresAt: Date.now() + NEG_CACHE_TTL_MS });
      }
    }
  } catch { /* non-fatal */ }
  return result;
}

async function warmAllMetas(limit = 2000) {
  const sb = sbCreds();
  if (!sb) return 0;
  try {
    const resp = await fetch(
      `${sb.url}/rest/v1/video_storyboards?select=file_name,sheet_index,cols,rows,frame_count,duration_sec,interval_sec,version,cdn_url,cdn_expires_at&order=file_name.asc,sheet_index.asc&limit=${limit}`,
      { headers: { apikey: sb.key, Authorization: `Bearer ${sb.key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!resp.ok) return 0;
    const data = await resp.json();
    const byFile = new Map();
    for (const row of Array.isArray(data) ? data : []) {
      if (!row || !row.file_name) continue;
      if (!byFile.has(row.file_name)) byFile.set(row.file_name, []);
      byFile.get(row.file_name).push(row);
      if (row.cdn_url) rememberSheetUrl(row.file_name, row.sheet_index, row.cdn_url, row.cdn_expires_at);
    }
    let count = 0;
    for (const [name, rows] of byFile.entries()) {
      const meta = buildMetaFromRows(name, rows);
      if (meta && metaCache.size < MAX_MEM) {
        metaCache.set(name, { meta, expiresAt: Date.now() + POS_CACHE_TTL_MS });
        count += 1;
      }
    }
    return count;
  } catch {
    return 0;
  }
}

function clearMetaCache(fileName) {
  if (fileName) {
    metaCache.delete(fileName);
    const prefix = `${fileName}:`;
    for (const k of Array.from(sheetUrlCache.keys())) {
      if (k.startsWith(prefix)) sheetUrlCache.delete(k);
    }
  } else {
    metaCache.clear();
    sheetUrlCache.clear();
  }
}

module.exports = {
  buildMetaFromRows,
  isUrlFresh,
  loadStoryboardMeta,
  loadStoryboardMetas,
  warmAllMetas,
  listBackedFileNames,
  resolveSheetUrl,
  saveSheetsToDiscord,
  clearMetaCache,
};
