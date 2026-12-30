'use strict';

// Storage facade.
//
// Two byte backends coexist:
//   - Discord for files at or below MAX_FILE_SIZE (the original path)
//   - An S3-compatible bucket (Hugging Face Storage Buckets) for larger files
//
// Callers stay unchanged: they still call upload/resolve/remove. Dispatch is by
// the row's `storage` column, so old Discord rows and new bucket rows can be
// served and deleted side by side with no data migration.

const { config } = require('../config');
const { DiscordStorage } = require('./discord');
const { MockStorage } = require('./mock');
const { HfPool } = require('./pool');

let instance = null;

function createPool() {
  if (!config.large.enabled) return null;
  let usageProvider = null;
  try {
    // Required lazily so storage can be constructed in tests that stub the DB.
    const db = require('../dbAdapter');
    if (typeof db.storageUsage === 'function') usageProvider = () => db.storageUsage();
  } catch { /* no metadata backend yet; usage starts at zero */ }
  return new HfPool(config.large.accounts, { logger: console, usageProvider });
}

// A specific ladder rendition by height (the ?q=720 player selector), or
// null when the row has no such rendition stored.
function renditionFor(row, quality, codec = null) {
  const wanted = Number(quality);
  if (!wanted || !row || !row.preview_renditions) return null;
  try {
    const list = JSON.parse(row.preview_renditions);
    if (!Array.isArray(list)) return null;
    const rows = list.filter(r => Number(r.height) === wanted);
    if (!rows.length) return null;
    // A codec request names the sidecar exactly; a plain ?q= asks for the
    // universally playable H.264 rendition, so an AV1 sidecar at the same
    // height is never handed to a browser that did not ask for it.
    if (codec) return rows.find(r => String(r.codec || '').toLowerCase() === String(codec).toLowerCase()) || null;
    return rows.find(r => !r.codec) || rows[0];
  } catch { return null; }
}

// The HLS media object for one rendition height (the ?hls=1&q=720 byte-range
// requests the playlist points at), shaped like a rendition for resolve().
function hlsRenditionFor(row, quality) {
  const wanted = Number(quality);
  if (!wanted || !row || !row.preview_renditions) return null;
  try {
    const list = JSON.parse(row.preview_renditions);
    if (!Array.isArray(list)) return null;
    const entry = list.find(r => r && Number(r.height) === wanted && !r.codec && r.hls && (r.hls.key || r.hls.url));
    if (!entry) return null;
    const hls = entry.hls;
    return {
      height: wanted,
      key: hls.key || null,
      url: hls.url || null,
      mime: 'video/mp4',
      size: Number(hls.size) || 0,
    };
  } catch { return null; }
}

// Best-effort Cloudflare edge purge for a deleted file's URL variants, so a
// copy cached at the edge cannot keep serving a deleted (or expired) file.
// No-ops without credentials; failures never block deletion.
let cfZoneId = process.env.CLOUDFLARE_ZONE_ID || null;
let cfZoneLookup = null;
async function resolveCfZone(token, host) {
  if (cfZoneId) return cfZoneId;
  if (!cfZoneLookup) {
    cfZoneLookup = (async () => {
      const names = [host, host.split('.').slice(1).join('.')].filter(Boolean);
      for (const name of names) {
        try {
          const res = await fetch(`https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(name)}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(5000),
          });
          const json = await res.json().catch(() => null);
          const zone = json && Array.isArray(json.result) && json.result[0];
          if (zone && zone.id) { cfZoneId = zone.id; return cfZoneId; }
        } catch { /* try parent domain */ }
      }
      return null;
    })();
  }
  return cfZoneLookup;
}

async function purgeEdgeForRow(row) {
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_FIREWALL_TOKEN;
  if (!token || !row || !row.name || !config.baseUrl) return;
  try {
    const host = new URL(config.baseUrl).host;
    const zoneId = await resolveCfZone(token, host);
    if (!zoneId) return;
    const base = `https://${host}/files/${row.name}`;
    const files = [base, `${base}?stream=1`, `${base}?original=1`, `${base}?stream=1&original=1`];
    try {
      for (const r of JSON.parse(row.preview_renditions || '[]')) {
        if (r && r.height) {
          files.push(`${base}?stream=1&q=${r.height}`);
          if (r.hls) files.push(`${base}?stream=1&hls=1&q=${r.height}`);
        }
      }
      files.push(`https://${host}/api/hls/${row.name}/master.m3u8`);
    } catch { /* bad JSON: purge the base variants only */ }
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [...new Set(files)].slice(0, 30) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.warn(`[cf] purge for ${row.name} failed (${res.status})`);
  } catch (err) {
    console.warn(`[cf] purge for ${row.name} failed: ${err.message}`);
  }
}

function getStorage() {
  if (instance) return instance;
  const discord = config.discord.transport === 'mock'
    ? new MockStorage()
    : new DiscordStorage(config);
  const hf = createPool();

  instance = {
    discord,
    hf,

    // The Discord path is unchanged: staging file in, message metadata out.
    upload: (...args) => discord.upload(...args),

    // Everything a caller needs to fetch the bytes. Public objects are a plain
    // URL. A private object is either a presigned URL (redirect mode) or a
    // header-signed request the caller must fetch itself (proxy mode).
    async resolveRequest(row, { range, method, original, quality, codec, hls } = {}) {
      const verb = method === 'HEAD' ? 'HEAD' : 'GET';
      // When the original was removed after a pure container rewrite there is
      // nothing left to fetch: the preview IS the file.
      original = Boolean(original) && !(row && row.original_dropped);
      if (row && row.storage === 'hf') {
        const account = hf && hf.get(row.account_id);
        if (account && account.visibility === 'private'
          && typeof account.signedGetUrl === 'function') {
          // Private objects can never be served by a stable URL. Proxy mode
          // streams them through this origin; redirect mode hands the browser a
          // signature bound to this exact HTTP method (S3 presigned URLs are not
          // method-agnostic, so a HEAD must be signed as HEAD).
          const rendition = !original ? (hls ? hlsRenditionFor(row, quality) : renditionFor(row, quality)) : null;
          const key = rendition
            ? (rendition.key || rendition.url)
            : (!original && row.preview_status === 'ready' && row.preview_key ? row.preview_key : row.object_key);
          if (config.large.privateDelivery === 'proxy'
            && typeof account.signedGetRequest === 'function') {
            // ttlSeconds: 0 tells callers this result is request-bound and must
            // never be shared between requests.
            return { ...account.signedGetRequest(key, { range, method: verb }), ttlSeconds: 0 };
          }
          // A presigned GET can be reused for every Range of the same resource:
          // the S3 query signature binds the method and object, not the Range
          // header. Keep it in the browser (private, never at a shared edge) for
          // a short window so a player's range requests go straight to the CDN
          // instead of crossing this origin/tunnel every megabyte. HEAD signs a
          // different method and therefore is never shared with GET.
          const shareTtl = Math.max(0, Math.min(300, Number(config.large.presignTtlSeconds) - 60));
          return {
            url: account.signedGetUrl(key, {
              expires: config.large.presignTtlSeconds,
              method: verb,
            }),
            headers: null,
            signed: true,
            ttlSeconds: verb === 'GET' ? shareTtl : 0,
          };
        }
      }
      return { url: await this.resolve(row, { original, quality, codec, hls }), headers: null };
    },

    // Vault delivery: signed URL with response overrides, for the 307 fast
    // path. Supports both private buckets and public-fallback Vault files.
    vaultSignedUrl(row, { expires = 900, responseContentDisposition, responseContentType } = {}) {
      if (!row || row.storage !== 'hf' || !row.object_key) return null;
      const account = hf && hf.get(row.account_id);
      if (!account) return null;
      if (account.visibility === 'public' && typeof account.publicUrl === 'function') {
        return account.publicUrl(row.object_key);
      }
      if (typeof account.signedGetUrl !== 'function') return null;
      return account.signedGetUrl(row.object_key, {
        expires, method: 'GET', responseContentDisposition, responseContentType,
      });
    },

    // Vault delivery: header-signed GET for the proxy path. Supports both
    // private buckets and public-fallback Vault files.
    vaultSignedRequest(row, { range, method = 'GET', responseContentDisposition, responseContentType } = {}) {
      if (!row || row.storage !== 'hf' || !row.object_key) return null;
      const account = hf && hf.get(row.account_id);
      if (!account) return null;
      if (typeof account.signedGetRequest === 'function') {
        return account.signedGetRequest(row.object_key, {
          range, method, responseContentDisposition, responseContentType,
        });
      }
      if (account.visibility === 'public' && typeof account.publicUrl === 'function') {
        return { url: account.publicUrl(row.object_key), headers: range ? { Range: range } : {} };
      }
      return null;
    },

    // A large-path row carries its bucket account and object key. Public
    // buckets resolve to a stable CDN URL; private buckets to a presigned GET.
    // Once a transcoded derivative is ready it is served instead of the
    // original (MP4/JPG plays inline where QuickTime/HEIC does not), unless
    // the caller asks for the original bytes.
    resolve(row, { original, quality, codec, hls } = {}) {
      original = Boolean(original) && !(row && row.original_dropped);
      if (row && row.storage === 'hf') {
        const rendition = !original ? (hls ? hlsRenditionFor(row, quality) : renditionFor(row, quality, codec)) : null;
        const usePreview = !original && row.preview_status === 'ready' && row.preview_key;
        const account = hf && hf.get(row.account_id);
        if (!account) {
          // The account may have been retired from config after the upload. The
          // stored CDN URLs still work for public buckets, so keep serving the
          // file instead of breaking every existing link.
          if (rendition && rendition.url) return rendition.url;
          if (usePreview && row.preview_url) return row.preview_url;
          if (row.cdn_url) return row.cdn_url;
          throw new Error(`Unknown storage account for ${row.name}`);
        }
        if (account.visibility === 'private' && typeof account.signedGetUrl === 'function') {
          // Private buckets are not anonymously readable, so every request
          // gets a fresh short-lived signature. Flipping a bucket from public
          // to private therefore takes effect immediately, with no backfill.
          const key = rendition ? (rendition.key || rendition.url) : (usePreview ? row.preview_key : row.object_key);
          return account.signedGetUrl(key, {
            expires: config.large.presignTtlSeconds,
          });
        }
        if (rendition) return rendition.url || account.publicUrl(rendition.key);
        if (usePreview) return row.preview_url || account.publicUrl(row.preview_key);
        // Public buckets keep the stable, cacheable URL stored at upload time.
        return row.cdn_url || account.publicUrl(row.object_key);
      }
      // A converted preview on this path is its own stored file (see
      // discordDerivative), so serving prefers it exactly like a bucket object.
      if (!original && row.preview_status === 'ready' && row.preview_url) return row.preview_url;
      return discord.resolve(row);
    },

    async remove(row) {
      if (row && row.storage === 'hf') {
        const parseList = value => {
          if (Array.isArray(value)) return value;
          if (typeof value === 'string' && value.trim()) {
            try {
              const parsed = JSON.parse(value);
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          }
          return [];
        };

        const seen = new Set();
        const tryRemove = async (key, size = 0, required = false) => {
          const clean = key ? String(key) : '';
          if (!clean || seen.has(clean)) return;
          seen.add(clean);
          try {
            await hf.removeObject(row.account_id, clean, Number(size) || 0);
          } catch (err) {
            console.error(`[storage:hf] delete failed for ${row.name || '?'} (${clean}): ${err.message}`);
            if (required) throw err;
          }
        };

        // Always delete original object (unless already marked dropped).
        if (row.object_key && !row.original_dropped) {
          await tryRemove(row.object_key, row.size, true);
        } else if (row.object_key) {
          seen.add(String(row.object_key));
        }

        // Delete primary preview + every rendition + any legacy .hls.mp4 copy.
        const renditions = parseList(row.preview_renditions);
        const primaryEntry = renditions.find(r => r && r.key === row.preview_key);
        if (row.preview_key) {
          const primarySize = primaryEntry ? (Number(primaryEntry.size) || 0) : (Number(row.preview_size) || 0);
          await tryRemove(row.preview_key, primarySize, false);
        }
        for (const r of renditions) {
          if (!r) continue;
          if (r.hls && r.hls.key) await tryRemove(r.hls.key, r.hls.size, false);
          if (r.key) await tryRemove(r.key, r.size, false);
        }

        await purgeEdgeForRow(row);
        return;
      }
      const result = await discord.remove(row);
      // A converted preview on this path is a second stored file; deleting the
      // row must not leave it behind. Its bot/channel/message ids travel in the
      // rendition list (see discordDerivative).
      if (row.preview_status === 'ready' && row.preview_renditions) {
        let list = [];
        if (Array.isArray(row.preview_renditions)) list = row.preview_renditions;
        else { try { list = JSON.parse(row.preview_renditions) || []; } catch { list = []; } }
        for (const entry of Array.isArray(list) ? list : []) {
          const handle = entry && entry.storage;
          if (!handle || !handle.message_id) continue;
          try {
            await discord.remove({
              bot_id: handle.bot_id,
              channel_id: handle.channel_id,
              message_id: handle.message_id,
              attachment_id: handle.attachment_id,
            });
          } catch { /* best-effort: the row is going away regardless */ }
        }
      }
      await purgeEdgeForRow(row);
      return result;
    },

    stats() {
      return {
        transport: config.discord.transport,
        discord: typeof discord.stats === 'function' ? discord.stats() : null,
        large: hf ? hf.stats() : null,
      };
    },

    // Test-only mock CDN lookup; real backends do not expose stored bytes.
    get(id) {
      return typeof discord.get === 'function' ? discord.get(id) : null;
    },

    hfPool() {
      return hf;
    },
  };
  return instance;
}

module.exports = { getStorage, renditionFor, hlsRenditionFor };
