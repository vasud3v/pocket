'use strict';

// Proactive Discord CDN URL refresher.
// Discord signed attachment URLs expire after ~24h. Refreshing rows that will
// expire within the next 4 hours keeps seeking & playback instant 24/7 instead
// of pausing on the first click to re-fetch a message URL.

const discordHlsStore = require('./discordHlsStore');
const { config } = require('./config');

function nextExpiryMs(url, nowMs) {
  try {
    const { expiryFromUrl } = require('./storage/discord');
    if (typeof expiryFromUrl === 'function') {
      const parsed = Number(expiryFromUrl(url));
      if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
    }
  } catch { /* fallback below */ }
  return nowMs + 20 * 3600 * 1000;
}

const DEFAULT_HORIZON_MS = 4 * 3600 * 1000;
const DEFAULT_BATCH = 25;

function isExpiringSoon(row, nowMs = Date.now(), horizonMs = DEFAULT_HORIZON_MS) {
  if (!row || !row.message_id || !row.channel_id) return false;
  const exp = Number(row.cdn_expires_at);
  if (!Number.isFinite(exp) || exp <= 0) return true;
  return exp <= nowMs + horizonMs;
}

async function refreshExpiringUrls({
  storage,
  horizonMs = DEFAULT_HORIZON_MS,
  batchSize = DEFAULT_BATCH,
  nowMs = Date.now(),
  log = console,
} = {}) {
  const url = String(process.env.SUPABASE_URL || config.supabaseUrl || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || config.supabaseServiceKey || '');
  if (!url || !key || !storage || typeof storage.resolve !== 'function') {
    return { checked: 0, refreshed: 0, failed: 0 };
  }
  const cutoff = nowMs + horizonMs;
  let rows = [];
  try {
    const res = await fetch(
      `${url}/rest/v1/discord_hls_segments?select=id,file_name,quality,seg_index,bot_id,channel_id,message_id,attachment_id,cdn_expires_at&or=(cdn_expires_at.is.null,cdn_expires_at.lt.${cutoff})&order=cdn_expires_at.asc.nullsfirst&limit=${batchSize}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (!res.ok) return { checked: 0, refreshed: 0, failed: 0 };
    rows = await res.json();
  } catch {
    return { checked: 0, refreshed: 0, failed: 0 };
  }
  if (!Array.isArray(rows) || !rows.length) return { checked: 0, refreshed: 0, failed: 0 };

  let refreshed = 0;
  let failed = 0;
  for (const row of rows) {
    if (!isExpiringSoon(row, nowMs, horizonMs)) continue;
    try {
      const freshUrl = await storage.resolve({
        storage: 'discord',
        bot_id: row.bot_id,
        channel_id: row.channel_id,
        message_id: row.message_id,
        attachment_id: row.attachment_id,
      });
      if (freshUrl) {
        const nextExp = nextExpiryMs(freshUrl, nowMs);
        await discordHlsStore.updateDiscordHlsSegment(row.id, {
          cdn_url: freshUrl,
          cdn_expires_at: nextExp,
        });
        refreshed += 1;
      }
    } catch {
      failed += 1;
    }
  }
  if (refreshed > 0) {
    log.log(`[discord-url-refresh] refreshed ${refreshed}/${rows.length} expiring segment URL(s) (failed=${failed})`);
  }

  // Also refresh expiring persistent Discord storyboard sheet URLs.
  let sbRefreshed = 0;
  try {
    const sbRes = await fetch(
      `${url}/rest/v1/video_storyboards?select=id,bot_id,channel_id,message_id,attachment_id,cdn_expires_at&or=(cdn_expires_at.is.null,cdn_expires_at.lt.${cutoff})&order=cdn_expires_at.asc.nullsfirst&limit=10`,
      { headers: { apikey: key, Authorization: `Bearer ${key}`, 'User-Agent': 'curl/8.5.0' } },
    );
    if (sbRes.ok) {
      const sbRows = await sbRes.json();
      for (const srow of Array.isArray(sbRows) ? sbRows : []) {
        if (!isExpiringSoon(srow, nowMs, horizonMs)) continue;
        try {
          const freshUrl = await storage.resolve({
            storage: 'discord',
            bot_id: srow.bot_id,
            channel_id: srow.channel_id,
            message_id: srow.message_id,
            attachment_id: srow.attachment_id,
          });
          if (freshUrl) {
            await fetch(`${url}/rest/v1/video_storyboards?id=eq.${encodeURIComponent(srow.id)}`, {
              method: 'PATCH',
              headers: {
                apikey: key,
                Authorization: `Bearer ${key}`,
                'Content-Type': 'application/json',
                'User-Agent': 'curl/8.5.0',
              },
              body: JSON.stringify({ cdn_url: freshUrl, cdn_expires_at: nextExpiryMs(freshUrl, nowMs) }),
            }).catch(() => {});
            sbRefreshed += 1;
          }
        } catch { /* non-fatal */ }
      }
      if (sbRefreshed > 0) {
        log.log(`[discord-url-refresh] refreshed ${sbRefreshed} expiring storyboard URL(s)`);
      }
    }
  } catch { /* table may not exist yet */ }

  return { checked: rows.length, refreshed, failed, sbRefreshed };
}

module.exports = {
  DEFAULT_HORIZON_MS,
  isExpiringSoon,
  refreshExpiringUrls,
};
