'use strict';

// Explicit storage state machine for files that migrate from Hugging Face to
// persistent Discord HLS.
//
// States:
//   - 'hf_only'      : bytes live on HF only
//   - 'dual'         : both HF and verified Discord HLS exist (safe window)
//   - 'discord_only' : verified Discord HLS exists, HF deleted
//   - 'missing'      : no live bytes found

function parseRenditions(row) {
  if (!row) return [];
  if (Array.isArray(row.preview_renditions)) return row.preview_renditions;
  if (typeof row.preview_renditions === 'string' && row.preview_renditions) {
    try {
      const parsed = JSON.parse(row.preview_renditions);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function discordRenditions(row) {
  return parseRenditions(row)
    .filter(r => r && !r.codec && Number(r.height) > 0 && r.hls && r.hls.provider === 'discord')
    .sort((a, b) => Number(b.height) - Number(a.height));
}

function hasDiscordHls(row) {
  return discordRenditions(row).length > 0;
}

function hasHfKeys(row) {
  if (!row) return false;
  if (row.original_dropped) return false;
  return Boolean(row.storage === 'hf' && (row.object_key || row.preview_key));
}

function storageState(row) {
  if (!row) return 'missing';
  const disc = hasDiscordHls(row);
  const hf = hasHfKeys(row);
  if (disc && hf) return 'dual';
  if (disc && !hf) return 'discord_only';
  if (row.cdn_url) return 'discord_only';
  if (hf) return 'hf_only';
  if (row.preview_key && !row.original_dropped) return 'hf_only';
  return 'missing';
}

function bestDiscordRendition(row, preferredHeight = 0) {
  const list = discordRenditions(row);
  if (!list.length) return null;
  const want = Number(preferredHeight) || 0;
  if (want > 0) {
    const exact = list.find(r => Number(r.height) === want);
    if (exact) return exact;
    const atMost = list.find(r => Number(r.height) <= want);
    if (atMost) return atMost;
  }
  return list[0];
}

function shouldServeFromDiscord(row) {
  return hasDiscordHls(row) && Boolean(row && row.original_dropped);
}

function versionSuffix(row) {
  const st = storageState(row);
  if (st === 'discord_only') return 'd';
  if (st === 'dual') return 'hd';
  if (st === 'hf_only') return 'h';
  return 'm';
}

module.exports = {
  parseRenditions,
  discordRenditions,
  hasDiscordHls,
  hasHfKeys,
  storageState,
  bestDiscordRendition,
  shouldServeFromDiscord,
  versionSuffix,
};
