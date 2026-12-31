'use strict';

const path = require('path');

// Parse a size value that may be raw bytes or a friendly "20mb"/"20MiB" string.
function parseSize(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const raw = String(value).trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/.exec(raw);
  if (!match) return fallback;
  const n = Number(match[1]);
  const unit = match[2] || 'b';
  const factors = { b: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3 };
  return Math.floor(n * factors[unit]);
}

// Discord bots may be supplied as a single token/channel pair (handy for the
// first live verification) or as a JSON array for the 20-bot fleet.
function parseBots() {
  const raw = process.env.DISCORD_BOTS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter(b => b && b.id && b.token && b.channelId)
          .map(b => ({ id: String(b.id), token: String(b.token), channelId: String(b.channelId) }));
      }
    } catch { /* fall through to the single-bot form */ }
  }
  const token = process.env.DISCORD_BOT_TOKEN;
  const channelId = process.env.DISCORD_CHANNEL_ID;
  if (token && channelId) {
    return [{ id: process.env.DISCORD_BOT_ID || 'primary', token, channelId }];
  }
  return [];
}

// Large-upload accounts. A JSON array is the multi-account form:
//   HF_ACCOUNTS=[{"id":"a1","namespace":"acct1","bucket":"mewpocket",
//                 "accessKey":"HFAK...","secret":"...","quotaBytes":268435456000}]
// The single-account form below is convenient for the first live check. No
// account is auto-provisioned: provisioning stays an operator action.
// Accepts the JSON the docs show, and also the shape people actually paste:
// `[{id:pub,namespace:mew...,accessKey:...,secret:...}]` — unquoted keys and
// values. The second form used to parse as `undefined` and silently disable the
// whole large-upload path with no message at all.
function repairJson(text) {
  return String(text)
    .replace(/([{,\[]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
    // Values may be plain words or URLs (endpoint, publicBase), which is the
    // part that used to leave a hand-written account list unparseable.
    .replace(/:\s*([A-Za-z0-9_\-\./:@"']+)(?=\s*[,}\]])/g, ': "$1"');
}

function parseAccountList(raw, { defaultProvider = 'hf', label = 'HF_ACCOUNTS' } = {}) {
  const accounts = [];
  if (!raw) return accounts;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(repairJson(raw));
      console.warn(`[hf] ${label} was not strict JSON; interpreted it as {key:value} pairs. Quote the keys and values to silence this.`);
    } catch {
      console.warn(`[hf] ${label} could not be parsed as JSON; ignoring it.`);
      parsed = null;
    }
  }
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || (!entry.namespace && !entry.endpoint)) continue;
      const accessKey = entry.accessKey || entry.access_key || entry.key;
      const secretKey = entry.secret || entry.secretKey || entry.secret_key;
      if (!accessKey || !secretKey) continue;
      const provider = entry.provider
        ? String(entry.provider).toLowerCase()
        : (!entry.namespace && entry.endpoint ? 's3' : defaultProvider);
      const priority = Number.isFinite(Number(entry.priority))
        ? Number(entry.priority)
        : (provider === 's3' ? 10 : 0);
      accounts.push({
        id: String(entry.id || entry.namespace || entry.bucket || provider),
        provider,
        priority,
        namespace: entry.namespace ? String(entry.namespace) : '',
        bucket: String(entry.bucket || process.env.HF_BUCKET || 'mewpocket'),
        accessKey: String(accessKey),
        secretKey: String(secretKey),
        region: entry.region ? String(entry.region) : undefined,
        quotaBytes: Number(entry.quotaBytes || entry.quota_bytes) || undefined,
        visibility: entry.visibility,
        endpoint: entry.endpoint ? String(entry.endpoint) : undefined,
        publicBase: entry.publicBase ? String(entry.publicBase) : undefined,
        publicUrlStyle: entry.publicUrlStyle ? String(entry.publicUrlStyle) : undefined,
      });
    }
  }
  return accounts;
}

function parseHfAccounts() {
  // Owned S3-compatible accounts (MinIO, Garage, SeaweedFS, R2) are parsed
  // ahead of HF_ACCOUNTS and default to higher priority so new writes land on
  // your own storage first while existing HF buckets remain readable fallback.
  const accounts = [
    ...parseAccountList(process.env.S3_ACCOUNTS, { defaultProvider: 's3', label: 'S3_ACCOUNTS' }),
    ...parseAccountList(process.env.HF_ACCOUNTS, { defaultProvider: 'hf', label: 'HF_ACCOUNTS' }),
  ];
  if (!accounts.length) {
    const namespace = process.env.HF_NAMESPACE;
    const accessKey = process.env.HF_S3_ACCESS_KEY;
    const secretKey = process.env.HF_S3_SECRET;
    if (namespace && accessKey && secretKey) {
      accounts.push({
        id: process.env.HF_ACCOUNT_ID || namespace,
        provider: 'hf',
        priority: 0,
        namespace,
        bucket: process.env.HF_BUCKET || 'mewpocket',
        accessKey,
        secretKey,
      });
    }
  }
  // Identical ids would make placement ambiguous; first wins.
  const seen = new Set();
  return accounts.filter(account => {
    if (seen.has(account.id)) return false;
    seen.add(account.id);
    return true;
  });
}

// Bucket accounts are parsed once: the large-upload gate and the account list
// must agree, and parsing is what emits the "your JSON is loose" warning.
const hfAccounts = parseHfAccounts();

const config = {
  // TCP port the HTTP server listens on.
  port: parseInt(process.env.PORT || '3000', 10),

  // Public origin used when building returned upload URLs (e.g. inside API
  // responses). When unset, the origin is derived from each incoming request's
  // Host header, so the clone works on localhost, LAN IPs or real hostnames
  // without reconfiguration.
  baseUrl: process.env.PUBLIC_BASE_URL || null,

  // How /files/:name delivers bytes. "proxy" streams storage bytes through
  // this origin so the browser keeps showing our own domain; "redirect" is the
  // legacy 302-to-CDN behaviour. Discord remains the only durable byte store
  // either way.
  fileDelivery: process.env.FILE_DELIVERY === 'redirect' ? 'redirect' : 'proxy',
  // Public Discord attachments redirect straight to the Discord CDN when the
  // stored signed URL is still valid; set DISCORD_DELIVERY=proxy to force the
  // origin proxy path.
  discordDelivery: process.env.DISCORD_DELIVERY === 'proxy' ? 'proxy' : 'redirect',

  // Where uploaded bytes are staged while they are being sent to Discord.
  // This directory is transient: production must never treat it as storage.
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),

  // In-flight upload bodies are staged on the node's local disk. Production
  // Windows runners set STAGING_DIR=D:\catbox_staging so the body survives a
  // Discord upload failure and is deleted only after Discord confirms it.
  // Local/test runs keep the old ./data/tmp path when the variable is absent.
  stagingDir: process.env.STAGING_DIR || null,
  // Only in-flight upload bodies live here; there is no permanent files dir.
  get tmpDir() { return this.stagingDir || path.join(this.dataDir, 'tmp'); },
  get dbPath() { return path.join(this.dataDir, 'catbox.db'); },

  // Hub-and-spoke deployment. A spoke (NODE_MODE=node) runs exactly one Discord
  // bot, skips the admin console, job runner and metadata mirror (all of which
  // are single-writer), and heartbeats its per-session public URL to the hub.
  // The hub forwards uploads to the least-loaded healthy spoke and falls back
  // to its own bots when no spoke is available.
  nodeMode: process.env.NODE_MODE === 'node',
  // A GPU conversion worker (NODE_MODE=worker, entry: worker.js) runs the
  // durable conversion queue against real storage without any public surface.
  workerMode: process.env.NODE_MODE === 'worker',
  // Set on ephemeral runners that should leave encoding to a GPU worker:
  // the durable row is still written, but nothing is queued in-process and
  // the recovery sweep does not steal rows back (see enqueueDerive and the
  // boot sweep in server.js).
  derivativeOffload: process.env.DERIVATIVE_OFFLOAD === '1',
  nodeId: process.env.NODE_ID || 'local',
  controlPlaneUrl: process.env.CONTROL_PLANE_URL || null,
  nodePublicUrl: process.env.NODE_PUBLIC_URL || null,
  nodeHeartbeatMs: parseInt(process.env.NODE_HEARTBEAT_MS || '15000', 10),
  nodeStaleAfterMs: parseInt(process.env.NODE_STALE_AFTER_MS || '60000', 10),

  // Discord's practical non-Nitro per-file limit. Configurable so chunking can
  // be added later without changing callers.
  maxFileSize: parseSize(process.env.MAX_FILE_SIZE, 20 * 1024 * 1024),


  // Uploads above maxFileSize are stored as single objects in an S3-compatible
  // bucket (Hugging Face Storage Buckets by default). The browser uploads
  // straight to the bucket with presigned multipart URLs, so Cloudflare's
  // 100 MB request cap and the ephemeral runner never see the bytes.
  large: {
    // Parsed once: parsing twice used to log the same repair warning twice and
    // is pure work either way.
    enabled: process.env.STORAGE_PROVIDER !== 'discord' && hfAccounts.length > 0,
    accounts: hfAccounts,
    // Hard per-file ceiling for the large path. The provider allows 500 GB;
    // 2 GB is the product decision and the client enforces the same number.
    maxObjectSize: parseSize(process.env.HF_MAX_OBJECT_SIZE, 2 * 1024 ** 3),
    // Multipart part size. 32 MiB keeps a 2 GB upload at 64 parts, well under
    // the 10,000-part ceiling, and matches provider guidance for large objects.
    // 8 MiB parts: small enough that several are in flight early (that is
    // where the parallelism comes from) and above S3's 5 MiB minimum for every
    // part but the last.
    partSize: parseSize(process.env.HF_PART_SIZE, 8 * 1024 ** 2),
    // Concurrent part uploads. Each one is an independent connection to the
    // bucket, which is what makes a high-latency link usable.
    partConcurrency: Math.max(1, Math.min(16, Number(process.env.HF_PART_CONCURRENCY) || 8)),
    // Anything at or below this many bytes keeps using Discord. Above it the
    // account gate applies. It always equals MAX_FILE_SIZE: one number decides
    // both "which backend" and "does this need an account".
    requireAccountAbove: null,
    // Per-account quota is a policy knob, deliberately below the provider
    // ceiling so no single account looks like bulk file hosting.
    quotaBytesPerAccount: parseSize(process.env.HF_ACCOUNT_QUOTA, 250 * 1024 ** 3),
    bucketVisibility: process.env.HF_BUCKET_VISIBILITY === 'private' ? 'private' : 'public',
    // How a private object reaches the browser:
    //   proxy    - default. Stream through this origin with a header-signed GET.
    //              This is the path every S3 SDK uses, so it always works.
    //   redirect - 302 to a presigned GET. Faster (bytes come from the HF CDN)
    //              but presigned *downloads* are not covered by HF's S3 docs.
    privateDelivery: process.env.HF_PRIVATE_DELIVERY === 'redirect' ? 'redirect' : 'proxy',
    // Derivative transcoding for formats browsers/Discord cannot play inline
    // (.mov -> MP4, HEIC/HEIF -> JPEG). Runs in the background after upload;
    // needs an ffmpeg binary on PATH (or HF_FFMPEG_PATH). Off with HF_DERIVATIVES=off.
    derivativesEnabled: process.env.HF_DERIVATIVES !== 'off',
    ffmpegPath: process.env.HF_FFMPEG_PATH || 'ffmpeg',
    // Planning ceiling for derivative work. It used to be 500 MiB, which left
    // every video above that size with no plan at all - and therefore no way to
    // play: a 700 MB .ts or .mkv stayed unplayable forever. The ceiling now
    // matches the conversion budget below (DERIVATIVE_MAX_SOURCE_BYTES, 1.5 GiB),
    // and the per-file time budget still bounds the CPU any single file can use.
    derivativeMaxBytes: parseSize(
      process.env.HF_DERIV_MAX_SIZE,
      Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES) > 0
        ? Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES)
        : 1536 * 1024 ** 2,
    ),
    publicBase: process.env.HF_PUBLIC_BASE || 'https://huggingface.co/buckets',
    presignTtlSeconds: Math.max(300, parseInt(process.env.HF_PRESIGN_TTL || '21600', 10) || 21600),
    // Upload capability lifetime. Longer than a slow 2 GB upload, short enough
    // that an abandoned token cannot be replayed indefinitely.
    sessionTtlMs: parseInt(process.env.HF_SESSION_TTL_MS || '21600000', 10) || 6 * 60 * 60 * 1000,
  },

  discord: {
    // Only the mock transport exists for tests; production always uses Discord.
    transport: process.env.DISCORD_TRANSPORT === 'mock' ? 'mock' : 'discord',
    apiBase: process.env.DISCORD_API_BASE || 'https://discord.com/api/v10',
    userAgent: process.env.DISCORD_USER_AGENT || 'DiscordBot (catbox-clone, 1.0)',
    timeoutMs: parseInt(process.env.DISCORD_TIMEOUT_MS || '120000', 10),
    maxRetries: parseInt(process.env.DISCORD_MAX_RETRIES || '3', 10),
    // Bounded parallel Discord requests per bucket. The rate-limit headers and
    // 429 handler remain the hard cap; this only lets a saturated runner keep
    // several uploads in flight instead of fully serialising every request.
    requestConcurrency: Math.max(1, parseInt(process.env.DISCORD_REQUEST_CONCURRENCY || '4', 10)),
    // Adaptive ceiling: a bucket halves its concurrency on a 429 and grows
    // back one request at a time while X-RateLimit-Remaining shows headroom.
    maxConcurrency: Math.max(1, parseInt(process.env.DISCORD_MAX_CONCURRENCY || '8', 10)),
    bots: parseBots(),
  },

  // Max files accepted in one album (catbox historically caps albums at 500).
  albumMaxFiles: Math.max(1, parseInt(process.env.ALBUM_MAX_FILES || '500', 10) || 500),

  // Session lifetime for logged-in accounts.
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000,

  // Extensions refused outright, both client- and server-side.
  blockedExtensions: ['exe', 'scr', 'doc', 'jar'],

  // Litterbox-style temporary storage windows.
  litterboxTimes: {
    '1h': 60 * 60 * 1000,
    '12h': 12 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '72h': 72 * 60 * 60 * 1000,
  },

  // Contact address shown on the contact page.
  contactEmail: process.env.CONTACT_EMAIL || 'admin@localhost',

  // Coarse per-IP upload throttle (window -> max upload requests). Tunable so
  // operators can raise it for a controlled load test; production default stays
  // at 40/min to keep a single abusive source from saturating a runner.
  rateLimit: {
    windowMs: 60 * 1000,
    maxUploads: Math.max(1, parseInt(process.env.UPLOAD_MAX_PER_MIN || '40', 10)),
  },

  // Browser batch queue tuning. These are hints only; the queue still caps
  // concurrency locally, and the server remains authoritative on file size.
  batching: {
    concurrency: Math.max(1, Math.min(16, parseInt(process.env.BATCH_CONCURRENCY || '5', 10) || 5)),
    adaptive: process.env.BATCH_ADAPTIVE !== '0',
    maxConcurrency: Math.max(5, Math.min(16, parseInt(process.env.BATCH_MAX_CONCURRENCY || '8', 10) || 8)),
    maxFiles: Math.max(1, Math.min(100, parseInt(process.env.BATCH_MAX_FILES || '100', 10) || 100)),
  },

  // Overload admission. A request is refused only when every healthy spoke AND
  // the hub's own Discord buckets are saturated, so a single busy runner never
  // turns into a user-visible outage while spare capacity exists elsewhere.
  admission: {
    nodeSaturationScore: Math.max(1, parseInt(process.env.NODE_SATURATION_SCORE || '12', 10) || 12),
    localActiveMax: Math.max(1, parseInt(process.env.LOCAL_ACTIVE_MAX || '16', 10) || 16),
    retryAfterSeconds: Math.max(1, parseInt(process.env.OVERLOAD_RETRY_AFTER || '10', 10) || 10),
  },

  // Recovery knobs for uploads that are interrupted mid-flight. A job left in
  // `uploading` past staleAfterMs is assumed abandoned by a dead process and is
  // requeued; orphaned temp files older than tempMaxAgeMs are swept.
  uploadRecovery: {
    staleAfterMs: parseInt(process.env.STALE_JOB_AFTER_MS || '180000', 10),
    sweepMs: parseInt(process.env.JOB_RECOVERY_SWEEP_MS || '30000', 10),
    tempMaxAgeMs: parseInt(process.env.TEMP_MAX_AGE_MS || '1800000', 10),
    tempSweepMs: parseInt(process.env.TEMP_SWEEP_MS || '600000', 10),
    // Wall-clock ceiling for receiving one HTTP upload body. The browser also
    // runs an inactivity watchdog so a stalled client does not wait this long.
    bodyTimeoutMs: parseInt(process.env.UPLOAD_BODY_TIMEOUT_MS || '600000', 10),
  },
};

// The account gate is the same number as the backend split: anything that needs
// the large path needs an account.
config.large.requireAccountAbove = config.maxFileSize;

// Apply pool-wide defaults to every account. Per-account overrides remain
// possible (a bucket may need a smaller quota or private visibility).
for (const account of config.large.accounts) {
  if (!Number.isFinite(account.quotaBytes) || account.quotaBytes <= 0) {
    account.quotaBytes = config.large.quotaBytesPerAccount;
  }
  if (!account.visibility) account.visibility = config.large.bucketVisibility;
  if (!account.publicBase) account.publicBase = config.large.publicBase;
}

// Which storage visibilities the configured buckets actually offer. A mixed
// fleet (one public bucket, one private) makes the choice per upload possible;
// a uniform fleet keeps the single configured policy.
{
  const normalise = value => (String(value || '').toLowerCase() === 'private' ? 'private' : 'public');
  const options = [...new Set(config.large.accounts.map(account => normalise(account.visibility)))];
  config.large.visibilityOptions = options.length ? options.sort() : [normalise(config.large.bucketVisibility)];
  config.large.defaultVisibility = normalise(config.large.bucketVisibility);
  config.large.visibilitySelectable = config.large.visibilityOptions.length > 1;
}

// The one place that states which backend a file lands in. Both the Discord
// 413 and /api/config quote this, so the split cannot drift between the server,
// the browser and the docs.
config.routing = {
  // <= discordMaxBytes -> Discord attachment (no account needed)
  discordMaxBytes: config.maxFileSize,
  // above discordMaxBytes -> Hugging Face bucket, presigned multipart
  largeMinBytes: config.maxFileSize + 1,
  largeMaxBytes: config.large.enabled ? config.large.maxObjectSize : config.maxFileSize,
  largeEnabled: config.large.enabled,
  largeRequiresAccount: config.large.enabled,
  visibilities: config.large.visibilityOptions,
  defaultVisibility: config.large.defaultVisibility,
  visibilitySelectable: config.large.visibilitySelectable,
};

// Largest file accepted through any path. The browser reads this from
// /api/config so it can give immediate feedback instead of a 413.
config.maxUploadSize = config.large.enabled ? config.large.maxObjectSize : config.maxFileSize;

// Build an absolute public URL for a site-relative path.
function publicUrl(req, sitePath) {
  const base = config.baseUrl || `${req.protocol}://${req.get('host')}`;
  return base.replace(/\/+$/, '') + sitePath;
}

module.exports = { config, publicUrl, parseSize };
