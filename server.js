'use strict';

// File host API and file serving. Browser pages and static UI assets are not included.

require('./bootstrap');
// Load .env for this entry point only (tests and scripts stay env-isolated).
require('./src/loadEnv').load();

// Install the live-log hook before anything else logs, so boot-time warnings
// from config/loading are captured too (see src/logFeed.js).
require('./src/logFeed').hook();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');
const express = require('express');
const multer = require('multer');

const { config, publicUrl } = require('./src/config');
const { getStorage } = require('./src/storage');
const jobs = require('./src/jobs');
const uploadSessions = require('./src/uploadSessions');
const hfUpload = require('./src/hfUpload');
const db = require('./src/dbAdapter');
const util = require('./src/util');
const api = require('./src/api');
const auth = require('./src/auth');
const adminAuth = require('./src/adminAuth');
const bruteForce = require('./src/bruteForce');
const runtimeFlags = require('./src/runtimeFlags');
const adminApi = require('./src/adminApi');
const metadataMirror = require('./src/metadataMirror');
const nodeRouting = require('./src/nodeRouting');
const mediaCache = require('./src/mediaCache');
const { mediaVersion } = require('./src/mediaVersion');
const edgeWarm = require('./src/edgeWarm');
const derivative = require('./src/derivative');
const derivativeProgress = require('./src/derivativeProgress');
const storyboard = require('./src/storyboard');
const storyboardDiscord = require('./src/storyboardDiscord');
const heatmap = require('./src/heatmap');
const apiTokens = require('./src/apiTokens');
const hls = require('./src/hls');
const mediaResolver = require('./src/mediaResolver');
const discordMp4Stream = require('./src/discordMp4Stream');
const { uploadOrigins, mediaConnectSrc } = require('./src/csp');
// Registers the Discord-storage conversion queuer at boot; without it the hub's
// recovery sweep has no queuer for files that spokes stored (see
// derivative.resumePending).
require('./src/discordDerivative');
const cache = require('./src/cache');
const edgePurge = require('./src/edgePurge');
const uptimeMonitor = require('./src/uptimeMonitor');
const storyboardHlsBackfill = require('./src/storyboardHlsBackfill');

const app = express();
app.disable('x-powered-by');

// Wrap async route handlers so a rejected promise reaches Express's error
// handler instead of hanging the request (Express 4 does not await handlers).
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// CORS for browsers that call this API from another origin (a separate dev
// server, the edge worker, or a LAN address). Same-origin requests are not
// affected. Allowed origins come from CORS_ORIGIN / CORS_ORIGINS (comma list);
// outside production any localhost/127.0.0.1 port is also allowed so a local
// frontend on another port works without extra configuration.
const CORS_EXPOSE_HEADERS = [
  'Content-Disposition', 'Content-Length', 'Content-Range', 'Accept-Ranges',
  'Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset',
  'X-Upload-Target', 'X-MewPocket-Cache', 'X-Catbox-Secret',
].join(', ');
function corsAllowedOrigin(value) {
  let parsed;
  try { parsed = new URL(String(value)); } catch { return false; }
  if (!/^https?:$/.test(parsed.protocol)) return false;
  const origin = parsed.origin;
  const configured = [process.env.CORS_ORIGIN, process.env.CORS_ORIGINS, process.env.PUBLIC_BASE_URL]
    .join(',').split(',')
    .map(part => part.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (configured.includes(origin) || configured.includes('*')) return true;
  if (process.env.NODE_ENV !== 'production') {
    if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return true;
  }
  return false;
}
app.use((req, res, next) => {
  const origin = req.get('origin');
  if (!origin) return next();
  if (!corsAllowedOrigin(origin)) {
    if (req.method === 'OPTIONS') return res.status(403).end();
    return next();
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  if (req.method === 'OPTIONS') {
    const requested = req.get('access-control-request-headers');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', requested || 'Authorization, Content-Type, X-Userhash, X-API-Key, X-Catbox-Secret, X-Admin-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
    return res.status(204).end();
  }
  return next();
});

// Baseline protections for every response. Page-specific middleware below and
// in adminSecurity may tighten these further.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), payment=(), usb=()');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// Content Security Policy for the public SPA. All of its scripts and styles are
// same-origin files, so only Turnstile and the configured large-upload bucket
// origins need an external allowance. Without the bucket origins, direct part
// uploads are blocked at the CSP layer and surface as a network error.
const largeUploadAccounts = (config.large && Array.isArray(config.large.accounts)) ? config.large.accounts : [];
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "font-src 'self' data:",
  `connect-src ${mediaConnectSrc(largeUploadAccounts).join(' ')}`,
  "frame-src 'self' https://challenges.cloudflare.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

function setPageCsp(res) {
  res.setHeader('Content-Security-Policy', PAGE_CSP);
}

// Behind a reverse proxy, honour X-Forwarded-* so publicUrl builds correctly.
// Exactly ONE proxy hop is trusted: with `true`, Express would take the
// LEFTMOST X-Forwarded-For entry, which an attacker fully controls (Cloudflare
// APPENDS the real client IP, so spoofed entries stay in front) — that defeated
// every per-IP throttle and the admin attempt limiter (audit F1).
if (process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
  // Cloudflare's CF-Connecting-IP is set by our own edge on every request and
  // cannot be smuggled through it, so it is the authoritative client address.
  app.use((req, res, next) => {
    const cf = req.get('cf-connecting-ip');
    if (cf) Object.defineProperty(req, 'ip', { value: cf, configurable: true });
    next();
  });
}

/* ------------------------------ middleware ------------------------------ */

app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// Mutating album/file requests used to leave the dashboard and album L1
// caches untouched, so a page reload right after an upload or album change
// served the old file list for up to 15 seconds. Drop both caches once any
// successful mutation finishes; reads stay fast and writes stay fresh.
const MUTATING_API_REQTYPES = new Set([
  'fileupload', 'urlupload', 'deletefiles',
  'createalbum', 'editalbum', 'addtoalbum', 'removefromalbum', 'deletealbum', 'deletealbums',
]);
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const pathname = req.path || '';
  const isApiPhp = pathname === '/user/api.php' || pathname === '/litterbox/api.php';
  const isMutatingArea = pathname.startsWith('/api/admin')
    || pathname.startsWith('/api/vault')
    || pathname.startsWith('/api/uploads')
    || pathname === '/api/hf/uploads'
    || pathname.startsWith('/api/hf/uploads/');
  if (!isApiPhp && !isMutatingArea) return next();
  res.once('finish', () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    if (isApiPhp) {
      const reqtype = String(req.body && req.body.reqtype || '').trim();
      if (!MUTATING_API_REQTYPES.has(reqtype)) return;
    }
    invalidateDerivedCaches();
  });
  next();
});

// Coarse per-IP throttle for the upload endpoints.
const uploadHits = new Map();
function makeThrottle({ windowMs, max, name }) {
  // Fixed-window per-IP limiter, shared shape with the upload throttle.
  // Separate maps per name so one endpoint's budget never starves another's.
  const hits = new Map();
  return function throttle(req, res, next) {
    if (req.method !== 'POST') return next();
    const now = Date.now();
    const ip = req.ip || 'unknown';
    let entry = hits.get(ip);
    if (!entry || now - entry.start > windowMs) {
      entry = { start: now, count: 0 };
      hits.set(ip, entry);
      if (hits.size > 5000) {
        for (const [key, value] of hits) if (now - value.start > windowMs) hits.delete(key);
      }
    }
    entry.count++;
    const resetAt = entry.start + windowMs;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.floor(resetAt / 1000)));
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
      return res.status(429).type('text/plain').send(`Slow down a little, okay?`);
    }
    next();
  };
}
function uploadThrottle(req, res, next) {
  if (req.method !== 'POST') return next();
  const now = Date.now();
  const ip = req.ip || 'unknown';
  let entry = uploadHits.get(ip);
  if (!entry || now - entry.start > config.rateLimit.windowMs) {
    entry = { start: now, count: 0 };
    uploadHits.set(ip, entry);
  }
  entry.count++;
  const resetAt = entry.start + config.rateLimit.windowMs;
  res.setHeader('X-RateLimit-Limit', String(config.rateLimit.maxUploads));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, config.rateLimit.maxUploads - entry.count)));
  res.setHeader('X-RateLimit-Reset', String(Math.floor(resetAt / 1000)));
  if (entry.count > config.rateLimit.maxUploads) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
    return res.status(429).type('text/plain').send('Slow down a little, okay?');
  }
  next();
}
app.use(['/user/api.php', '/litterbox/api.php', '/api/hf/uploads'], uploadThrottle);

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.tmpDir),
    filename: (req, file, cb) => cb(null, `up_${crypto.randomBytes(12).toString('hex')}`),
  }),
  limits: { fileSize: config.maxFileSize, files: 1 },
});

// Multer writes a partial temp file before our handler runs. A client that
// disconnects mid-body — or a rejected/oversized file — would otherwise leave
// that orphan behind forever. Release the staged path once a job owns it.
function safeUpload(req, res, next) {
  upload.single('fileToUpload')(req, res, err => {
    const staged = (err && err.file && err.file.path) || (req.file && req.file.path);
    const drop = () => { if (staged) fs.promises.unlink(staged).catch(() => {}); };
    if (err) {
      drop();
      if (err.code === 'LIMIT_FILE_SIZE') {
        // Machine-readable hint: anything above the Discord ceiling belongs on
        // the presigned bucket path, not retried here.
        res.setHeader('X-Upload-Target', 'large');
        if (config.large.enabled) {
          return res.status(413).type('text/plain').send(
            `Files up to ${util.humanSize(config.maxFileSize)} use standard upload. Larger files (up to ${util.humanSize(config.large.maxObjectSize)}) use the direct large-file upload.`,
          );
        }
        return res.status(413).type('text/plain').send(`That file is larger than the ${util.humanSize(config.maxFileSize)} limit.`);
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).type('text/plain').send('No file was supplied.');
      }
      console.error('multipart error:', err);
      return res.status(400).type('text/plain').send('The upload could not be read.');
    }
    if (staged) {
      let released = false;
      req.releaseStaged = () => { released = true; };
      const cleanup = () => { if (!released) drop(); };
      req.on('aborted', cleanup);
      res.on('close', () => { if (!res.writableFinished) cleanup(); });
    }
    next();
  });
}

// A spoke is reachable only through its per-session public tunnel. Require the
// hub secret so a discovered tunnel URL cannot be abused for direct uploads.
// The hub always sends this header when it forwards a staging file.
function spokeAuth(req, res, next) {
  if (config.nodeMode) {
    const secret = process.env.NODE_UPLOAD_SECRET;
    if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
      return res.status(403).type('text/plain').send('Forbidden.');
    }
  }
  next();
}

// Serve 503 artwork, brand icons, favicon, and the standalone status page
// BEFORE session middleware so the Mew 503 page always renders with all assets
// when the metadata store is temporarily unreachable.
app.get('/favicon.ico', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/svg+xml').sendFile(path.join(__dirname, 'public', 'assets', 'mewpocket.svg'));
});
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets'), {
  setHeaders(res) {
    const reqUrl = String((res.req && res.req.originalUrl) || '');
    if (/[?&]v=/.test(reqUrl)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache, no-transform');
  },
}));
app.get('/status.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.sendFile(path.join(__dirname, 'public', 'status.html'));
});

app.use((req, res, next) => {
  if (req.path === '/api/metrics' || req.path === '/api/status' || req.path === '/api/uptime') return next();
  return auth.sessionMiddleware(req, res, next);
});
app.use((req, res, next) => {
  if (req.path === '/api/metrics' || req.path === '/api/status' || req.path === '/api/uptime') return next();
  return adminAuth.middleware(req, res, next);
});
// Personal API tokens (ShareX / CLI) authenticate the upload API only, with
// `Authorization: Bearer mwp_...` or `X-API-Key`. Cookie sessions still work.
app.use('/user/api.php', apiTokens.authenticateMiddleware);

// Operator-controlled maintenance switch. Only upload writes are paused;
// downloads, account pages and the admin console itself keep working.
app.use(['/user/api.php', '/litterbox/api.php', '/api/uploads', '/api/hf/uploads'], (req, res, next) => {
  if (req.method !== 'GET' && runtimeFlags.get().uploadsPaused) {
    return res.status(503).type('text/plain; charset=utf-8').send('Uploads are temporarily paused for maintenance.');
  }
  next();
});

// Short, resumable browser uploads. The signed token is a capability: each
// chunk and the final commit are independently authenticated and short-lived.
// Spokes only accept hub-forwarded multipart uploads; they never claim jobs.
if (!config.nodeMode) {
  uploadSessions.register(app, {
    enqueue: details => jobs.enqueue(details),
  });
  // Large uploads (> MAX_FILE_SIZE) go straight to object storage with
  // presigned URLs. Registered only on the hub, which is the only process that
  // holds the storage credentials and the metadata write path.
  hfUpload.register(app);
}

// Browser experience and static assets.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    const name = path.basename(filePath).toLowerCase();
    const reqUrl = String((res.req && res.req.originalUrl) || '');
    const hasVersion = /[?&]v=/.test(reqUrl);
    // The console and ops pages carry inline scripts and manage their own CSP.
    if (name === 'index.html') setPageCsp(res);
    // Entry HTML and service worker must always revalidate so deploys take
    // effect immediately.
    if (name === 'index.html' || name === 'sw.js') {
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      return;
    }
    // Versioned assets (?v=...) are immutable only because the deploy script
    // stamps ?v from each file's content hash (scripts/stamp-assets.js).
    if (hasVersion) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    // Unversioned assets always revalidate; a deploy is never hidden behind a
    // stale browser/edge cache entry.
    res.setHeader('Cache-Control', 'no-cache, no-transform');
  },
}));

// Service worker at an extensionless URL. Cloudflare's static-asset cache rule
// rewrites Cache-Control on *.js to a 4-hour browser TTL, which would let an old
// worker linger after a deploy. /sw is dynamic and always no-store, so the
// browser checks for updates on every load; /sw.js stays as a migration alias.
app.get('/sw', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store, no-transform');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});

// Operator console and its API. Registered before the generic catch-all so
// /admin resolves to the console instead of the public SPA shell. There is one
// admin console on the hub; spokes do not expose one.
if (!config.nodeMode) adminApi.register(app);

/* ------------------------------- API ---------------------------------- */

// Public runtime configuration so the browser can enforce the same ceiling as
// the server. No secrets are ever exposed here.
// L1 cache for /api/config so repeat page loads never pay a Supabase round-trip.
const configCache = { anonJson: null, anonAt: 0, userTier: new Map() };
const CONFIG_CACHE_TTL_MS = 60 * 1000;

app.get('/api/config', asyncRoute(async (req, res) => {
  const now = Date.now();
  const pool = hfPoolState();
  const largeUploads = Boolean(config.large.enabled && !config.nodeMode && (pool ? pool.isAvailable() : false));
  const userHash = (config.large.enabled && req.user && req.user.userhash) ? String(req.user.userhash) : null;

  let effectiveMaxUpload = config.maxUploadSize;
  let userPlanCode = null;
  if (userHash) {
    const cached = configCache.userTier.get(userHash);
    if (cached && now - cached.at < CONFIG_CACHE_TTL_MS) {
      effectiveMaxUpload = cached.maxBytes;
      userPlanCode = cached.planCode;
    } else {
      const { resolveUserMaxUploadBytes } = require('./src/vault/plans');
      const resolved = await resolveUserMaxUploadBytes(db, userHash, config.maxUploadSize);
      effectiveMaxUpload = resolved.maxBytes;
      userPlanCode = resolved.plan ? resolved.plan.code : null;
      if (configCache.userTier.size > 2000) configCache.userTier.clear();
      configCache.userTier.set(userHash, { maxBytes: effectiveMaxUpload, planCode: userPlanCode, at: now });
    }
    res.setHeader('Cache-Control', 'private, max-age=30, stale-while-revalidate=60');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    if (configCache.anonJson && now - configCache.anonAt < CONFIG_CACHE_TTL_MS && configCache.anonLarge === largeUploads) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('X-MewPocket-Cache', 'hit');
      return res.send(configCache.anonJson);
    }
  }

  const payload = {
    maxFileSize: config.maxFileSize,
    maxFileSizeHuman: util.humanSize(config.maxFileSize),
    // The large-upload path (presigned, direct-to-bucket). `maxUploadSize` is
    // resolved for the signed-in user's plan tier (Free 2 GB, Plus 20 GB, Unlimited 50 GB).
    maxUploadSize: effectiveMaxUpload,
    maxUploadSizeHuman: util.humanSize(effectiveMaxUpload),
    vaultPlan: userPlanCode,
    largeUploads,
    largeUploadRequiresAccount: true,
    largeUploadAccountThreshold: config.large.requireAccountAbove,
    routing: config.routing,
    largeStorage: pool ? pool.snapshot() : { enabled: false, available: false, accounts: [] },
    largePartConcurrency: config.large.partConcurrency,
    largeUploadVisibility: {
      options: config.large.visibilityOptions,
      default: config.large.defaultVisibility,
      selectable: config.large.visibilitySelectable,
    },
    transport: config.discord.transport,
    batchConcurrency: config.batching.concurrency,
    batchMaxConcurrency: config.batching.maxConcurrency,
    adaptiveBatches: config.batching.adaptive,
    maxBatchFiles: config.batching.maxFiles,
    experimental: true,
  };
  if (!userHash) {
    configCache.anonJson = JSON.stringify(payload);
    configCache.anonAt = now;
    configCache.anonLarge = largeUploads;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-MewPocket-Cache', 'miss');
    return res.send(configCache.anonJson);
  }
  return sendMaybeGzipJson(req, res, payload);
}));

// Internal endpoint used by node workers after a successful Discord write.
// Guarded by a shared secret; never exposed to browsers.
app.post('/internal/files', express.json({ limit: '64kb' }), asyncRoute(async (req, res) => {
  const secret = process.env.NODE_UPLOAD_SECRET;
  if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
    return res.status(401).type('text/plain').send('Unauthorized.');
  }
  const b = req.body || {};
  const originalName = b.original_name || b.originalName;
  if (!b.name || !originalName || !b.mime || !Number.isFinite(Number(b.size))) {
    return res.status(400).json({ error: 'Incomplete metadata.' });
  }
  const metadata = {
    name: b.name,
    ownerHash: b.owner_hash || b.ownerHash || null,
    originalName,
    mime: b.mime,
    size: Number(b.size),
    sha256: b.sha256 || null,
    expiresAt: b.expires_at || b.expiresAt || null,
    botId: b.bot_id || b.botId || null,
    channelId: b.channel_id || b.channelId || null,
    messageId: b.message_id || b.messageId || null,
    attachmentId: b.attachment_id || b.attachmentId || null,
    cdnUrl: b.cdn_url || b.cdnUrl || null,
    cdnExpiresAt: b.cdn_expires_at || b.cdnExpiresAt || null,
    status: b.status || 'ready',
  };
  try {
    await db.recordFile(metadata);
    require('./src/subtitles/worker').queueForVideoIfNeeded(metadata).catch(() => {});
    return res.status(201).json({ ok: true });
  } catch (err) {
    // Discord already has the durable bytes. Journal the metadata and let the
    // sweep replay it, so the node does not re-upload and create an orphan.
    console.error('internal recordFile failed; journaling for replay:', err.message);
    try {
      await db.addJournal({
        jobId: b.job_id || '',
        fileName: b.name,
        stage: 'metadata',
        error: err.message,
        metadata,
      });
      return res.status(202).json({ ok: true, pending: true });
    } catch (journalErr) {
      console.error('journal write failed:', journalErr.message);
      return res.status(500).json({ error: 'Could not record file.' });
    }
  }
}));

// Node reports an orphan it could not reach the control plane to record. The
// sweep records the metadata from here (or flags it for manual cleanup).
app.post('/internal/journal', express.json({ limit: '64kb' }), asyncRoute(async (req, res) => {
  const secret = process.env.NODE_UPLOAD_SECRET;
  if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
    return res.status(401).type('text/plain').send('Unauthorized.');
  }
  const b = req.body || {};
  if (!b.job_id && !b.file_name) return res.status(400).json({ error: 'job_id or file_name is required.' });
  await db.addJournal({
    jobId: b.job_id || '', fileName: b.file_name || null, stage: b.stage || 'metadata',
    error: b.error || null, metadata: b.metadata || null, attempts: Number(b.attempts) || 0,
  });
  res.status(201).json({ ok: true });
}));

// Manually trigger a reconciliation pass (used by operators and tests).
app.post('/internal/journal/reconcile', (req, res) => {
  const secret = process.env.NODE_UPLOAD_SECRET;
  if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
    return res.status(401).type('text/plain').send('Unauthorized.');
  }
  jobs.reconcileJournal({ force: true })
    .then(() => res.json({ ok: true }))
    .catch(err => {
      console.error('journal reconcile failed:', err && err.stack ? err.stack : err);
      res.status(500).json({ error: 'Reconciliation failed.' });
    });
});

// Operational metrics for dashboards and health checks. Aggregate counters
// only — no tokens, filenames or user data are exposed.
// Each data source is isolated: a failure in one (for example a transient
// Supabase outage) degrades that field instead of 500-ing the whole metrics
// endpoint.
// Last reclaim pass: how much duplicate storage was freed and when. Registered
// here, with the other API routes, so the SPA catch-all cannot swallow it.
const reclaimState = { running: false, lastRun: 0, freedBytes: 0, dropped: 0 };
app.get('/api/reclaim', (req, res) => res.json({
  ok: true,
  lastRun: reclaimState.lastRun,
  running: reclaimState.running,
  freedBytes: reclaimState.freedBytes,
  dropped: reclaimState.dropped,
}));

// Live per-account HF storage usage/free summary (no secrets or keys).
app.get('/api/storage/usage', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const storage = getStorage();
  const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
  if (!pool || !pool.enabled) return res.json({ ok: true, enabled: false, accounts: [] });
  const accounts = (Array.isArray(pool.accounts) ? pool.accounts : []).map(a => {
    const usedBytes = Number(pool.usage && pool.usage.get(a.id)) || 0;
    const quotaBytes = Number(a.quotaBytes) || 0;
    return {
      id: a.id,
      visibility: a.visibility || 'public',
      usedBytes,
      quotaBytes,
      freeBytes: quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : null,
      usedPct: quotaBytes > 0 ? Number(((usedBytes / quotaBytes) * 100).toFixed(1)) : null,
    };
  });
  return res.json({ ok: true, enabled: true, accounts, at: new Date().toISOString() });
});

// Admin/service-guarded failed conversion inspection & retry.
function isOpsAuthorized(req) {
  const secret = process.env.NODE_UPLOAD_SECRET;
  const adminToken = process.env.ADMIN_TOKEN;
  const gotSecret = req.get('X-Catbox-Secret') || '';
  const gotAdmin = req.get('X-Admin-Token') || '';
  if (secret && gotSecret && util.safeEqual(gotSecret, secret)) return true;
  if (adminToken && gotAdmin && util.safeEqual(gotAdmin, adminToken)) return true;
  return false;
}

app.get('/api/conversions/failed', asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isOpsAuthorized(req)) return res.status(401).json({ error: 'Unauthorized.' });
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  try {
    if (typeof db.listFailedConversions === 'function') {
      const items = await db.listFailedConversions(limit);
      return res.json({ ok: true, count: items.length, items });
    }
    return res.json({ ok: true, count: 0, items: [] });
  } catch (err) {
    console.error('failed conversions lookup failed:', err && err.stack ? err.stack : err);
    return res.status(500).json({ ok: false, error: 'Could not load failed conversions.' });
  }
}));

app.post('/api/conversions/retry', express.json({ limit: '64kb' }), asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isOpsAuthorized(req)) return res.status(401).json({ error: 'Unauthorized.' });
  const names = Array.isArray(req.body && req.body.names)
    ? req.body.names.map(n => String(n || '').trim()).filter(Boolean).slice(0, 50)
    : [];
  if (!names.length) return res.status(400).json({ error: 'names[] required' });
  let retried = 0;
  for (const name of names) {
    try {
      await db.setFilePreview(name, { status: 'pending' });
      retried += 1;
    } catch { /* skip missing/failed row */ }
  }
  return res.json({ ok: true, retried, requested: names.length });
}));

// Authenticated file browser search, sort & filter for the owner's library.
app.get('/api/files/search', asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const hash = String(req.query.userhash || (req.cookies && req.cookies.userhash) || '').trim();
  const user = hash ? await db.findUserByHash(hash) : null;
  if (!user) return res.status(401).json({ error: 'Sign in required.' });

  const q = String(req.query.q || '').trim().toLowerCase();
  const type = String(req.query.type || '').trim().toLowerCase();
  const storage = String(req.query.storage || '').trim().toLowerCase();
  const status = String(req.query.status || '').trim().toLowerCase();
  const sort = String(req.query.sort || 'newest').trim().toLowerCase();
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Math.max(1, Math.min(200, Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 24));
  const offsetRaw = parseInt(req.query.offset, 10);
  const offset = Math.max(0, Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0);

  let files = [];
  try {
    files = (typeof db.userFiles === 'function' ? await db.userFiles(user.userhash) : []) || [];
  } catch (err) {
    console.error('file search lookup failed:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'Could not load files.' });
  }

  let filtered = files.filter(f => {
    if (q) {
      const hay = `${f.name || ''} ${f.original_name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (storage && String(f.storage || '').toLowerCase() !== storage) return false;
    if (status && String(f.preview_status || '').toLowerCase() !== status) return false;
    if (type) {
      const mime = String(f.mime || '').toLowerCase();
      if (type === 'video' && !mime.startsWith('video/')) return false;
      if (type === 'image' && !mime.startsWith('image/')) return false;
      if (type === 'audio' && !mime.startsWith('audio/')) return false;
      if (type === 'other' && (mime.startsWith('video/') || mime.startsWith('image/') || mime.startsWith('audio/'))) return false;
    }
    return true;
  });

  if (sort === 'size_desc') filtered.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  else if (sort === 'size_asc') filtered.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
  else if (sort === 'name') filtered.sort((a, b) => String(a.original_name || a.name).localeCompare(String(b.original_name || b.name)));
  else if (sort === 'oldest') filtered.sort((a, b) => (Number(a.uploaded_at) || 0) - (Number(b.uploaded_at) || 0));
  else filtered.sort((a, b) => (Number(b.uploaded_at) || 0) - (Number(a.uploaded_at) || 0));

  const items = filtered.slice(offset, offset + limit);
  const total = filtered.length;
  const hasMore = offset + items.length < total;
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return res.json({
    ok: true,
    total,
    items,
    pagination: {
      limit,
      offset,
      page,
      totalPages,
      total,
      hasMore,
      nextOffset: offset + items.length,
    },
  });
}));

// Seek-bar hover storyboards: JSON metadata (202 while the sheet is being
// rendered), the sprite sheet image, and a real poster frame. See src/storyboard.js.
const requirePublicMedia = asyncRoute(async (req, res, next) => {
  const name = String(req.params.name || '');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const row = await mediaCache.getRow(name, () => db.getFile(name));
  const isOwner = Boolean(row && req.user && (req.user.role === 'admin' || req.user.userhash === row.owner_hash));
  if (!row || (!isPublicFileRow(row) && !isOwner)) {
    mediaCache.invalidate(name).catch(() => {});
    return res.status(404).type('text/plain').send('This file does not exist or has been deleted.');
  }
  req.publicMediaRow = row;
  return next();
});
app.get('/api/storyboard/:name', requirePublicMedia, asyncRoute(storyboard.handleMeta));
app.get('/api/storyboard/:name/sheet.jpg', requirePublicMedia, asyncRoute(storyboard.handleSheet));
app.get('/api/poster/:name.jpg', requirePublicMedia, asyncRoute(storyboard.handlePoster));

// "Most replayed" heat map: aggregate watch/rewind density per video.
// See src/heatmap.js.
app.get('/api/heatmap/:name', asyncRoute(heatmap.handleGet));
// Playback writes are anonymous by design, so cap them per IP. A normal
// player flushes at most a few times a minute; 120 leaves room for shared
// NATs while stopping trivial graph inflation/DoS.
const heatmapThrottle = makeThrottle({ windowMs: 60_000, max: 120, name: 'heatmap' });
app.post('/api/heatmap/:name', heatmapThrottle, express.json({ limit: '8kb' }), asyncRoute(heatmap.handlePost));

// Automatic TinyASR & embedded subtitles + spoken-word search.
require('./src/subtitles/routes').registerSubtitles(app, {
  isPublicFileRow,
  makeThrottle,
  asyncRoute,
});

// Live pipeline status panel + manual lossless A/V sync shift endpoint.
require('./src/pipelineApi').registerPipelineRoutes(app, {
  makeThrottle,
  asyncRoute,
});

// Hybrid video recommendations API (TF-IDF + same-pack + recency).
require('./src/recommendations').registerRecommendations(app, {
  isPublicFileRow,
  asyncRoute,
});

// Video views tracking with 30-min viewer deduplication.
require('./src/views').registerViews(app, {
  isPublicFileRow,
  makeThrottle,
  asyncRoute,
});

// Cross-device sync for Likes, Watch Later, and Continue Watching positions.
require('./src/userVideoState').registerUserVideoState(app, {
  makeThrottle,
  asyncRoute,
});

// Embedded chapters metadata endpoint (zero re-encoding, auth parity with delivery).
app.get('/api/chapters/:name', requirePublicMedia, asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'private, max-age=300');
  return res.json({ fileName: req.publicMediaRow.name, chapters: [] });
}));

// Personal API tokens for ShareX and scripts: list, create, revoke.
apiTokens.register(app);

// Vault ticket delivery. Tickets are stateless HMACs, so these routes stay
// mounted even when VAULT_ENABLED=0: already-issued tickets keep working and
// invalid ones get a plain 404. The edge worker never caches /vault/*.
require('./src/vault/delivery').registerVaultDelivery(app);

// MewPocket Vault. Off by default: with the flag unset these routes are never
// registered, so every /api/vault path stays a plain 404.
if (process.env.VAULT_ENABLED === '1') {
  require('./src/vault/routes').register(app);
}

// Adaptive-bitrate HLS: master playlist and per-rendition media playlists.
// Media segments are byte-range requests to /files/:name?stream=1&hls=1&q=N.
app.get('/api/hls/:name/master.m3u8', asyncRoute(async (req, res) => {
  const name = String(req.params.name || '');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const row = await mediaCache.getRow(name, () => db.getFile(name));
  if (!row || !isPublicFileRow(row) || (row.expires_at && row.expires_at <= Date.now())) return res.status(404).type('text/plain').send('This file does not exist or has been deleted.');
  return hls.sendMaster(res, row);
}));
app.get('/api/hls/:name/:variant', asyncRoute(async (req, res) => {
  const name = String(req.params.name || '');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const row = await mediaCache.getRow(name, () => db.getFile(name));
  if (!row || !isPublicFileRow(row) || (row.expires_at && row.expires_at <= Date.now())) return res.status(404).type('text/plain').send('This file does not exist or has been deleted.');
  return hls.sendVariant(res, row, req.params.variant);
}));

// Discord-backed HLS multi-quality endpoints (reads public.discord_hls_segments
// when DISCORD_HLS_ENABLED=1 and redirects segments directly to Discord CDN).
const hlsDiscord = require('./src/hlsDiscord');
const discordHlsStore = require('./src/discordHlsStore');

async function loadDiscordHlsSegments(fileName, quality = null) {
  return discordHlsStore.listDiscordHlsSegments(fileName, quality);
}

async function ensurePublicDiscordHlsFile(name, res) {
  if (!NAME_RE.test(name)) { res.status(404).type('text/plain').send('Not found.'); return null; }
  const row = await mediaCache.getRow(name, () => db.getFile(name));
  if (!row || !isPublicFileRow(row) || (row.expires_at && row.expires_at <= Date.now())) {
    res.status(404).type('text/plain').send('This file does not exist or has been deleted.');
    return null;
  }
  return row;
}

// In-memory Stale-While-Revalidate cache for Discord HLS playlists.
// Fresh for 10 min, stale-served for up to 2 hours while refreshing in the
// background so users never block on a 1-4s Supabase query on expiry.
const discordPlaylistCache = new Map();
const refreshingPlaylists = new Set();
const DISCORD_PLAYLIST_TTL_MS = 10 * 60 * 1000;
const DISCORD_PLAYLIST_STALE_MS = 2 * 60 * 60 * 1000;
function getCachedPlaylist(key) {
  const hit = discordPlaylistCache.get(key);
  if (!hit) return null;
  const now = Date.now();
  if (now > hit.staleUntil) {
    discordPlaylistCache.delete(key);
    return null;
  }
  return { body: hit.body, stale: now > hit.expiresAt };
}
function setCachedPlaylist(key, body) {
  if (discordPlaylistCache.size >= 300) {
    const oldest = discordPlaylistCache.keys().next().value;
    if (oldest) discordPlaylistCache.delete(oldest);
  }
  const now = Date.now();
  discordPlaylistCache.set(key, {
    body,
    expiresAt: now + DISCORD_PLAYLIST_TTL_MS,
    staleUntil: now + DISCORD_PLAYLIST_STALE_MS,
  });
}
function revalidateMasterPlaylist(name) {
  const key = `m:${name}`;
  if (refreshingPlaylists.has(key)) return;
  refreshingPlaylists.add(key);
  loadDiscordHlsSegments(name).then(segs => {
    if (!segs.length) return;
    const byQ = new Map();
    for (const s of segs) {
      const q = Number(s.quality);
      if (!byQ.has(q)) byQ.set(q, { quality: q, totalBytes: 0, totalDur: 0 });
      const entry = byQ.get(q);
      entry.totalBytes += Number(s.size_bytes) || 0;
      entry.totalDur += Number(s.duration_sec) || 0;
    }
    const variants = [...byQ.values()].map(v => ({
      quality: v.quality,
      width: Math.max(2, Math.round((v.quality * 16) / 9 / 2) * 2),
      codecs: 'avc1.640028,mp4a.40.2',
      bandwidth: v.totalDur > 0 ? Math.round((v.totalBytes * 8) / v.totalDur) : v.quality * 1500,
    }));
    setCachedPlaylist(key, hlsDiscord.buildMasterPlaylist(variants, name));
  }).catch(() => {}).finally(() => refreshingPlaylists.delete(key));
}
function revalidateMediaPlaylist(name, quality) {
  const key = `q:${name}:${quality}`;
  if (refreshingPlaylists.has(key)) return;
  refreshingPlaylists.add(key);
  loadDiscordHlsSegments(name, quality).then(segs => {
    if (!segs.length) return;
    setCachedPlaylist(key, hlsDiscord.buildMediaPlaylist(name, quality, segs));
  }).catch(() => {}).finally(() => refreshingPlaylists.delete(key));
}

app.get(['/api/hls/:name/stream/master.m3u8', '/api/hls/:name/discord/master.m3u8'], asyncRoute(async (req, res) => {
  const name = String(req.params.name || '');
  if (!(await ensurePublicDiscordHlsFile(name, res))) return;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const cacheKey = `m:${name}`;
  const cached = getCachedPlaylist(cacheKey);
  if (cached) {
    if (cached.stale) revalidateMasterPlaylist(name);
    return res.send(cached.body);
  }
  const segs = await loadDiscordHlsSegments(name);
  if (!segs.length) return res.status(404).type('text/plain').send('No Discord HLS segments found.');
  const byQ = new Map();
  for (const s of segs) {
    const q = Number(s.quality);
    if (!byQ.has(q)) byQ.set(q, { quality: q, totalBytes: 0, totalDur: 0 });
    const entry = byQ.get(q);
    entry.totalBytes += Number(s.size_bytes) || 0;
    entry.totalDur += Number(s.duration_sec) || 0;
  }
  const variants = [...byQ.values()].map(v => ({
    quality: v.quality,
    width: Math.max(2, Math.round((v.quality * 16) / 9 / 2) * 2),
    codecs: 'avc1.640028,mp4a.40.2',
    bandwidth: v.totalDur > 0 ? Math.round((v.totalBytes * 8) / v.totalDur) : v.quality * 1500,
  }));
  const body = hlsDiscord.buildMasterPlaylist(variants, name);
  setCachedPlaylist(cacheKey, body);
  res.send(body);
}));

app.get(['/api/hls/:name/stream/:quality.m3u8', '/api/hls/:name/discord/:quality.m3u8'], asyncRoute(async (req, res) => {
  const name = String(req.params.name || '');
  const quality = Number(req.params.quality);
  if (!Number.isInteger(quality) || quality <= 0) return res.status(404).type('text/plain').send('Not found.');
  if (!(await ensurePublicDiscordHlsFile(name, res))) return;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  const cacheKey = `q:${name}:${quality}`;
  const cached = getCachedPlaylist(cacheKey);
  if (cached) {
    if (cached.stale) revalidateMediaPlaylist(name, quality);
    return res.send(cached.body);
  }
  const segs = await loadDiscordHlsSegments(name, quality);
  if (!segs.length) return res.status(404).type('text/plain').send('Not found.');
  const body = hlsDiscord.buildMediaPlaylist(name, quality, segs);
  setCachedPlaylist(cacheKey, body);
  res.send(body);
}));

app.get(['/api/hls/:name/stream/:quality/:seg.ts', '/api/hls/:name/discord/:quality/:seg.ts'], asyncRoute(async (req, res) => {
  const name = String(req.params.name || '');
  const quality = Number(req.params.quality);
  const segIndex = Number(req.params.seg);
  if (!Number.isInteger(quality) || !Number.isInteger(segIndex) || segIndex < 0) {
    return res.status(404).type('text/plain').send('Not found.');
  }
  if (!(await ensurePublicDiscordHlsFile(name, res))) return;
  const seg = await discordHlsStore.getDiscordHlsSegment(name, quality, segIndex);
  if (!seg) return res.status(404).type('text/plain').send('Not found.');
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const resolved = await hlsDiscord.resolveSegmentUrl(seg, {
    forceRefresh,
    fetchMessageUrl: async (s) => {
      const storage = getStorage();
      if (storage && typeof storage.resolve === 'function') {
        const freshUrl = await storage.resolve({
          storage: 'discord',
          bot_id: s.bot_id,
          channel_id: s.channel_id,
          message_id: s.message_id,
          attachment_id: s.attachment_id,
          cdn_url: forceRefresh ? null : s.cdn_url,
          cdn_expires_at: forceRefresh ? 0 : s.cdn_expires_at,
        });
        return freshUrl ? { url: freshUrl, expiresAt: Date.now() + hlsDiscord.URL_CACHE_TTL_MS } : null;
      }
      return null;
    },
    persistUrl: async (s, freshUrl, exp) => {
      await discordHlsStore.updateDiscordHlsSegment(s.id, { cdn_url: freshUrl, cdn_expires_at: exp });
    },
  });
  if (!resolved) return res.status(502).type('text/plain').send('Segment unavailable.');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', forceRefresh ? 'no-store' : 'public, max-age=3600');
  res.redirect(307, resolved);
}));

// Live conversion status for the files a page is showing. Cheap on purpose:
// it reads an in-memory map and never touches storage or the database.
app.get('/api/progress', (req, res) => {
  const names = String(req.query.names || '').split(',').map(n => n.trim()).filter(Boolean).slice(0, 40);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, jobs: derivativeProgress.snapshot(names) });
});

// The one log route: live system logs for the whole fleet, for operator
// accounts. Auth is the account userhash (query, X-Userhash header or body);
// hub entries carry node:"hub", spoke entries arrive via heartbeats tagged
// with their node id, so one endpoint shows everything.
//
//   GET /api/logs?userhash=...                    last 200 entries + cursor
//   GET /api/logs?userhash=...&since=<seq>        poll for what is new
//   GET /api/logs?userhash=...&stream=1           SSE live tail
//   filters: level=warn|error|debug, src=derivative, node=spoke-1, q=text
//
// System logs expose internals, so this is admin-role only, and wrong hashes
// go through the shared brute-force limiter like every other credential.
const logFeed = require('./src/logFeed');
const LOG_IDENTITY = 'logs-userhash';
const LOG_TICKET_TTL_MS = 60 * 1000;
// EventSource cannot attach an X-Userhash header, so the ops console trades its
// in-memory userhash for a short-lived ticket instead of putting the long-lived
// account hash in a URL. Tickets are not persisted and expire on their own.
const logTickets = new Map();
function pruneLogTickets(now = Date.now()) {
  for (const [ticket, entry] of logTickets) {
    if (entry.expiresAt <= now) logTickets.delete(ticket);
  }
}
function issueLogTicket(userhash) {
  const now = Date.now();
  pruneLogTickets(now);
  // Keep the map bounded even under an authenticated ticket-issuance loop.
  if (logTickets.size >= 1000) {
    const oldest = logTickets.keys().next().value;
    if (oldest) logTickets.delete(oldest);
  }
  const ticket = crypto.randomBytes(32).toString('hex');
  logTickets.set(ticket, { userhash, expiresAt: now + LOG_TICKET_TTL_MS });
  return ticket;
}
function userhashFromLogRequest(req) {
  return String(req.get('X-Userhash') || req.query.userhash
    || (req.body && req.body.userhash) || '').trim();
}
function ticketFromLogRequest(req) {
  const ticket = String(req.query.ticket || '').trim();
  if (!ticket) return '';
  const entry = logTickets.get(ticket);
  if (!entry) return '';
  if (entry.expiresAt <= Date.now()) {
    logTickets.delete(ticket);
    return '';
  }
  return entry.userhash;
}
async function authorizeLogRequest(req, res, allowTicket) {
  const ip = req.ip || 'unknown';
  const gate = bruteForce.check(ip, LOG_IDENTITY);
  if (gate.blocked) {
    res.setHeader('Retry-After', Math.ceil(gate.retryAfterMs / 1000));
    res.status(429).type('text/plain').send('Too many attempts. Try again later.');
    return null;
  }
  const hash = userhashFromLogRequest(req) || (allowTicket ? ticketFromLogRequest(req) : '');
  const user = hash ? await db.findUserByHash(hash) : null;
  if (!user) {
    bruteForce.fail(ip, LOG_IDENTITY);
    res.status(401).type('text/plain').send('A valid userhash is required.');
    return null;
  }
  if (user.role !== 'admin') {
    bruteForce.fail(ip, LOG_IDENTITY);
    res.status(403).type('text/plain').send('System logs are limited to admin accounts.');
    return null;
  }
  bruteForce.clear(ip, LOG_IDENTITY);
  return user;
}
app.post('/api/logs/ticket', asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await authorizeLogRequest(req, res, false);
  if (!user) return;
  res.json({ ok: true, ticket: issueLogTicket(user.userhash), expiresIn: Math.floor(LOG_TICKET_TTL_MS / 1000) });
}));
app.get('/api/logs', asyncRoute(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await authorizeLogRequest(req, res, true);
  if (!user) return;
  const filter = { level: req.query.level, src: req.query.src, node: req.query.node, q: req.query.q };
  if (req.query.stream === '1') {
    logFeed.subscribe(res, filter, Number(req.query.since) || 0);
    return;
  }
  const page = logFeed.recent({
    since: req.query.since, limit: req.query.limit,
    level: filter.level, src: filter.src, node: filter.node, q: filter.q,
  });
  res.json({ ok: true, node: config.nodeMode ? config.nodeId : 'hub', ...page, stats: logFeed.stats() });
}));

const METRICS_CACHE_TTL_MS = 15 * 1000;
let metricsCache = { json: null, at: 0 };
let statusCache = { json: null, status: 200, at: 0 };

app.get('/api/metrics', asyncRoute(async (req, res) => {
  const now = Date.now();
  res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
  if (metricsCache.json && now - metricsCache.at < METRICS_CACHE_TTL_MS) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-MewPocket-Cache', 'hit');
    return res.send(metricsCache.json);
  }
  let jobs = null;
  if (db.getDb && db.getDb()) {
    try {
      const row = db.getDb().prepare(
        `SELECT
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'uploading' THEN 1 ELSE 0 END) AS uploading,
           SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END) AS ready,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
        FROM upload_jobs`
      ).get();
      jobs = {
        queued: row.queued || 0, uploading: row.uploading || 0,
        ready: row.ready || 0, failed: row.failed || 0,
      };
    } catch (err) {
      console.warn('[hub] metrics jobs query failed:', err.message);
    }
  }
  let journal = null;
  if (typeof db.journalStats === 'function') {
    try {
      journal = await db.journalStats();
    } catch (err) {
      console.warn('[hub] metrics journal stats failed:', err.message);
    }
  }
  let nodeRows = [];
  try {
    nodeRows = await getNodeRegistry();
  } catch (err) {
    console.warn('[hub] metrics node registry failed:', err.message);
  }
  let storageStats = null;
  try {
    const storage = getStorage();
    storageStats = typeof storage.stats === 'function' ? storage.stats() : null;
  } catch (err) {
    console.warn('[hub] metrics storage stats failed:', err.message);
  }
  const payload = {
    ok: true,
    backend: db.backend || 'sqlite',
    cache: cache.health(),
    vault: (() => {
      if (process.env.VAULT_ENABLED !== '1') return { enabled: false };
      try { return require('./src/vault/worker').getVaultWorkerStats(); } catch { return { enabled: true }; }
    })(),
    edgePurge: edgePurge.configured(),
    edgeWarm: edgeWarm.enabled(),
    large: (() => {
      const pool = hfPoolState();
      if (!pool) return { enabled: false, available: false, accounts: [] };
      const snap = pool.snapshot();
      return {
        enabled: Boolean(snap.enabled),
        available: Boolean(snap.available),
        accounts: (Array.isArray(snap.accounts) ? snap.accounts : []).map((a, idx) => ({
          id: `pool-${idx + 1}`,
          visibility: a.visibility || 'public',
          quotaBytes: a.quotaBytes || 0,
          usedBytes: a.usedBytes || 0,
          headroomBytes: a.headroomBytes || 0,
          healthy: Boolean(a.healthy),
        })),
      };
    })(),
    nodes: nodeRows.map(n => ({
      id: n.node_id, status: n.status, pending: n.pending, active: n.active,
      draining: Boolean(n.draining), lastHeartbeat: n.last_heartbeat,
    })),
    uptimeSeconds: Math.floor(process.uptime()),
  };
  metricsCache = { json: JSON.stringify(payload), at: now };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-MewPocket-Cache', 'miss');
  res.send(metricsCache.json);
}));

// Lightweight public health/status summary for the /status view and restart banner.
let serverDraining = false;
process.once('SIGTERM', () => { serverDraining = true; });

app.get('/api/uptime', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(uptimeMonitor.snapshot());
});

app.get('/api/status', asyncRoute(async (req, res) => {
  const now = Date.now();
  res.setHeader('Cache-Control', serverDraining ? 'no-store' : 'public, max-age=15, stale-while-revalidate=60');
  if (!serverDraining && statusCache.json && now - statusCache.at < METRICS_CACHE_TTL_MS) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-MewPocket-Cache', 'hit');
    return res.status(statusCache.status).send(statusCache.json);
  }
  let registry = 'ok';
  let nodes = [];
  try {
    nodes = await getNodeRegistry();
  } catch {
    registry = 'unavailable';
  }
  const healthy = nodes.filter(n =>
    n.status === 'up' && !n.draining && (now - (Number(n.last_heartbeat) || 0)) <= 90_000
  ).length;
  const httpStatus = serverDraining ? 503 : 200;
  const payload = {
    ok: !serverDraining && registry === 'ok',
    draining: serverDraining,
    uptimeSec: Math.round(process.uptime()),
    registry,
    nodes: {
      total: nodes.length,
      healthy,
    },
    at: new Date(now).toISOString(),
  };
  const body = JSON.stringify(payload);
  if (!serverDraining) statusCache = { json: body, status: httpStatus, at: now };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-MewPocket-Cache', 'miss');
  res.status(httpStatus).send(body);
}));

// Node registry consumed by the Cloudflare Worker for least-loaded routing.
app.get('/api/nodes', asyncRoute(async (req, res) => {
  let registered = [];
  // 'ok' when the registry was actually read, 'unavailable' when the metadata
  // backend failed. Callers must not read an unavailable registry as "zero
  // healthy spokes": during a Supabase restart the watchman did exactly that
  // and dispatched a doomed session for every spoke (2026-12-16).
  let registry = 'ok';
  try {
    registered = (await getNodeRegistry()).map(node => ({
      id: node.node_id,
      url: node.web_url,
      status: node.status,
      pending: node.pending,
      active: node.active,
      draining: node.draining,
      stagedBytes: node.staged_bytes || 0,
      stagedFiles: node.staged_files || 0,
      lastHeartbeat: node.last_heartbeat,
    }));
  } catch (err) {
    // Transient registry failure must not break the node list; serve an
    // empty list so clients keep working, but say the registry is missing.
    registry = 'unavailable';
    console.warn('[hub] node registry unavailable:', err.message);
  }
  if (registered.length) return res.json({ nodes: registered, registry });
  // Local/SQLite fallback used before any node has sent a heartbeat.
  const fallback = String(process.env.NODE_REGISTRY || '');
  let nodes = [];
  try { nodes = fallback ? JSON.parse(fallback) : []; } catch { nodes = []; }
  res.json({ nodes: Array.isArray(nodes) ? nodes : [], registry });
}));

app.post('/internal/nodes/heartbeat', express.json({ limit: '16kb' }), asyncRoute(async (req, res) => {
  const secret = process.env.NODE_UPLOAD_SECRET;
  if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
    return res.status(401).type('text/plain').send('Unauthorized.');
  }
  const b = req.body || {};
  if (!b.node_id) return res.status(400).json({ error: 'node_id is required.' });
  await db.upsertNode({
    nodeId: String(b.node_id),
    hostname: b.hostname,
    webUrl: b.web_url || b.webUrl || '',
    pending: Number(b.pending) || 0,
    active: Number(b.active) || 0,
    draining: b.draining ? 1 : 0,
    stagedBytes: Number(b.staged_bytes) || 0,
    stagedFiles: Number(b.staged_files) || 0,
    status: b.status || 'up',
  });
  // Spoke logs ride the heartbeat so the hub's /api/logs shows the whole
  // fleet, not just the hub process.
  if (Array.isArray(b.logs) && b.logs.length) logFeed.ingest(String(b.node_id), b.logs);
  // A heartbeat may introduce a new spoke or change its load. Make the cached
  // registry reflect it on the very next routing decision / metrics read.
  registryCache = null;
  res.json({ ok: true });
}));

// Poll an async upload. Returns queued/uploading/ready/failed without bytes.
app.get('/api/jobs/:id', asyncRoute(async (req, res) => {
  const job = jobs.publicJob(await db.getJob(String(req.params.id || '')), req);
  if (!job) return res.status(404).json({ error: 'Unknown job.' });
  res.json(job);
}));

// Short L1 per-user cache for /api/dashboard (and public/album views) so
// switching between My files, Albums, and Settings renders in ~15 ms instead
// of re-running sequential Supabase round-trips every click.
const dashboardCache = new Map();
const zlib = require('zlib');
const DASHBOARD_CACHE_TTL_MS = 60 * 1000;
function invalidateDerivedCaches() {
  dashboardCache.clear();
  albumCache.clear();
  try {
    const resolved = require.resolve('./src/vault/routes');
    if (require.cache[resolved] && typeof require.cache[resolved].exports.invalidateCaches === 'function') {
      require.cache[resolved].exports.invalidateCaches();
    }
  } catch { /* vault module not loaded */ }
}
const DASHBOARD_CACHE_MAX = 200;

function readDashboardCache(key) {
  const hit = dashboardCache.get(key);
  if (!hit || hit.expiresAt <= Date.now()) {
    if (hit) dashboardCache.delete(key);
    return null;
  }
  return hit.payload;
}

function writeDashboardCache(key, payload) {
  dashboardCache.set(key, { payload, expiresAt: Date.now() + DASHBOARD_CACHE_TTL_MS });
  while (dashboardCache.size > DASHBOARD_CACHE_MAX) {
    const oldest = dashboardCache.keys().next().value;
    dashboardCache.delete(oldest);
  }
}

app.get('/api/dashboard', asyncRoute(async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Sign in to view your library.' });
  const limitRaw = parseInt(req.query.limit, 10);
  const limit = Math.max(1, Math.min(200, Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 60));
  const offsetRaw = parseInt(req.query.offset, 10);
  const offset = Math.max(0, Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0);
  const q = String(req.query.q || '').trim().slice(0, 120);
  const cacheKey = `${req.user.userhash}:${limit}:${offset}:${q}`;
  if (req.query.fresh !== '1') {
    const cached = readDashboardCache(cacheKey);
    if (cached) {
      res.setHeader('Cache-Control', 'private, max-age=5, stale-while-revalidate=30');
      res.setHeader('X-Mew-Cache', 'hit');
      return sendMaybeGzipJson(req, res, cached);
    }
  }
  const owner = req.user.userhash;
  let pageRows = [];
  let albums = [];
  let stats = null;
  let counts = null;
  let hasMore = false;
  try {
    if (typeof db.filesByOwnerPage === 'function') {
      const results = await Promise.all([
        db.filesByOwnerPage(owner, { limit: limit + 1, offset, q }),
        db.albumsByOwner(owner),
        typeof db.libraryStats === 'function' ? db.libraryStats(owner) : Promise.resolve(null),
        typeof db.albumCountsByOwner === 'function' ? db.albumCountsByOwner(owner) : Promise.resolve(null),
      ]);
      pageRows = Array.isArray(results[0]) ? results[0] : [];
      albums = Array.isArray(results[1]) ? results[1] : [];
      stats = results[2] || null;
      counts = results[3] || null;
      hasMore = pageRows.length > limit;
      if (hasMore) pageRows = pageRows.slice(0, limit);
    } else {
      // Compatibility path for older metadata adapters.
      const [allFiles, albumRows] = await Promise.all([
        db.filesByOwner(owner),
        db.albumsByOwner(owner),
      ]);
      albums = Array.isArray(albumRows) ? albumRows : [];
      let library = (Array.isArray(allFiles) ? allFiles : []).filter(file => !file.vault_item_id);
      if (q) {
        const needle = q.toLowerCase();
        library = library.filter(file => String(file.original_name || '').toLowerCase().includes(needle)
          || String(file.name || '').toLowerCase().includes(needle));
      }
      stats = {
        files: library.length,
        bytes: library.reduce((sum, file) => sum + (Number(file.size) || 0), 0),
      };
      pageRows = library.slice(offset, offset + limit);
      hasMore = offset + pageRows.length < library.length;
    }
  } catch (err) {
    // Metadata store unreachable (for example Supabase is down); do not
    // turn a signed-in user into an error page.
    return res.status(503).json({ error: 'Metadata store unavailable.' });
  }
  if (!stats) {
    try {
      const all = await db.filesByOwner(owner);
      const library = (all || []).filter(file => !file.vault_item_id);
      stats = {
        files: library.length,
        bytes: library.reduce((sum, file) => sum + (Number(file.size) || 0), 0),
      };
    } catch { /* totals stay at the page count below */ }
  }
  if (!stats) {
    stats = {
      files: offset + pageRows.length + (hasMore ? 1 : 0),
      bytes: pageRows.reduce((sum, file) => sum + (Number(file.size) || 0), 0),
    };
  }
  if (!counts) {
    counts = {};
    await Promise.all(albums.map(async album => {
      counts[album.short] = await Promise.resolve().then(() => db.albumCount(album.short)).catch(() => 0);
    }));
  }
  const libraryFiles = pageRows.filter(file => !file.vault_item_id);
  albums = albums.map(album => ({
    ...album,
    fileCount: Number(counts && counts[album.short]) || 0,
  }));
  const totalFiles = Number(stats.files) || 0;
  let paginationTotal = totalFiles;
  if (q) {
    if (!hasMore) {
      paginationTotal = offset + libraryFiles.length;
    } else if (typeof db.filesByOwnerPage === 'function') {
      try {
        const allMatches = await db.filesByOwnerPage(owner, { limit: 1000, offset: 0, q });
        const filteredMatches = (Array.isArray(allMatches) ? allMatches : []).filter(file => !file.vault_item_id);
        paginationTotal = Math.max(offset + libraryFiles.length + 1, filteredMatches.length);
      } catch {
        paginationTotal = offset + libraryFiles.length + 1;
      }
    }
  }
  const page = Math.floor(offset / limit) + 1;
  const totalPages = Math.max(1, Math.ceil(paginationTotal / limit));
  const payload = {
    user: { username: req.user.username, role: req.user.role || 'user', userhash: req.user.userhash },
    files: libraryFiles.map(file => ({
      name: file.name,
      originalName: file.original_name,
      mime: file.mime,
      size: file.size,
      uploadedAt: file.uploaded_at,
      // `url` is the shareable link (a watch page in a browser); `streamUrl`
      // is the versioned byte URL the player should actually play.
      url: publicUrl(req, `/files/${file.name}`),
      streamUrl: publicUrl(req, `/files/${file.name}?stream=1&v=${mediaVersion(file)}`),
      renditions: renditionUrls(req, file),
      hlsUrl: hlsUrlFor(req, file),
      // A conversion running right now (or one that finished a minute ago) so
      // the card can say what is happening without a second request per file.
      processing: derivativeProgress.describe(file.name),
    })),
    stats: { files: totalFiles, bytes: Number(stats.bytes) || 0 },
    pagination: {
      limit,
      offset,
      page,
      totalPages,
      total: paginationTotal,
      filtered: Boolean(q),
      hasMore,
      nextOffset: offset + libraryFiles.length,
    },
    albums,
  };
  writeDashboardCache(cacheKey, payload);
  res.setHeader('Cache-Control', 'private, max-age=5, stale-while-revalidate=30');
  res.setHeader('X-Mew-Cache', 'miss');
  return sendMaybeGzipJson(req, res, payload);
}));

const albumCache = new Map();
const ALBUM_CACHE_TTL_MS = 120 * 1000;
const ALBUM_CACHE_MAX = 200;
const albumInFlight = new Set();

function sendMaybeGzipJson(req, res, payload) {
  const raw = Buffer.from(JSON.stringify(payload));
  const ae = String((req.headers && req.headers['accept-encoding']) || '');
  if (raw.length > 2048 && ae.includes('gzip') && !res.getHeader('Content-Encoding')) {
    try {
      const gz = zlib.gzipSync(raw, { level: 4 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(gz.length));
      return res.end(gz);
    } catch { /* fallback to plain json */ }
  }
  return res.json(payload);
}
// Background upload jobs finish after their HTTP request returned, so hook
// their completion into the same cache invalidation as synchronous writes.
jobs.setOnFileCommitted(() => invalidateDerivedCaches());

app.get('/api/albums/:short', asyncRoute(async (req, res) => {
  const short = String(req.params.short || '');
  const viewer = req.user ? req.user.userhash : 'anon';
  const cacheKey = `${short}:${viewer}`;
  if (req.query.fresh !== '1') {
    const hit = albumCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'private, max-age=30, stale-while-revalidate=120');
      res.setHeader('X-Mew-Cache', 'hit');
      return sendMaybeGzipJson(req, res, hit.payload);
    }
    if (hit) albumCache.delete(cacheKey);
  }
  const album = await db.getAlbum(short);
  if (!album) return res.status(404).json({ error: 'Album not found.' });
  const files = await db.albumFiles(album.short);
  // An album can be a wall of videos: warm the first few storyboards in the
  // background so hovering their seek bars is instant instead of waiting on a
  // cold render. The queue caps concurrent jobs, so this never hogs the CPU.
  files.filter(file => mediaKindOf(file) === 'video').slice(0, 24)
    .forEach(file => { storyboard.warm(file.name).catch(() => {}); });
  // Load storyboard metadata for every video in this album in one query so the
  // album page can render thumbnails without a second request per card.
  const videoNames = files.filter(file => mediaKindOf(file) === 'video').map(file => file.name);
  const storyboardMetas = new Map();
  if (videoNames.length && process.env.DISCORD_STORYBOARDS !== '0') {
    try {
      const metas = await storyboardDiscord.loadStoryboardMetas(videoNames);
      for (const [name, meta] of metas.entries()) {
        if (meta) storyboardMetas.set(name, meta);
      }
    } catch { /* non-fatal: cards fall back to on-demand metadata */ }
  }
  // 'owned' lets the album page show the owner-only delete control without
  // exposing the owner hash; deletealbum re-checks ownership server-side.
  const owned = Boolean(req.user && album.owner_hash && req.user.userhash === album.owner_hash);
  const payload = {
    album: { short: album.short, title: album.title, description: album.description, owned },
    files: files.map(file => ({
      name: file.name,
      originalName: file.original_name,
      mime: file.mime,
      size: file.size,
      vault: Boolean(file.vault_item_id),
      albumShared: Boolean(file.album_shared),
      url: publicUrl(req, `/files/${file.name}`),
      streamUrl: publicUrl(req, `/files/${file.name}?stream=1&v=${mediaVersion(file)}`),
      renditions: renditionUrls(req, file),
      hlsUrl: hlsUrlFor(req, file),
      // A conversion running right now (or one that finished a minute ago) so
      // the card can say what is happening without a second request per file.
      processing: derivativeProgress.describe(file.name),
      storyboard: mediaKindOf(file) === 'video' ? (storyboardMetas.get(file.name) || null) : null,
    })),
  };
  albumCache.set(cacheKey, { payload, expiresAt: Date.now() + ALBUM_CACHE_TTL_MS });
  while (albumCache.size > ALBUM_CACHE_MAX) {
    albumCache.delete(albumCache.keys().next().value);
  }
  res.setHeader('Cache-Control', 'private, max-age=30, stale-while-revalidate=120');
  res.setHeader('X-Mew-Cache', 'miss');
  return sendMaybeGzipJson(req, res, payload);
}));

/* -------------------------- hub / spoke routing ------------------------- */

// The hub forwards synchronous multipart uploads to the least-loaded healthy
// spoke so each bot can live in its own repo. Any failure falls back to the
// local storage path, so a dead spoke never becomes a user-visible outage.
// Async uploads stay local: their job ids are owned by this process.
// Node registry snapshot. Under load every upload previously made its own live
// Supabase round-trip just to pick a target; 80 concurrent uploads meant 80
// concurrent reads and starved the control-plane endpoints (/api/nodes,
// /api/metrics) when Supabase or the tunnel was busy. Heartbeats are 15s apart,
// so a 3s snapshot is fresh enough for load-aware routing. A stale snapshot is
// kept on errors so a transient registry failure never breaks upload routing.
const REGISTRY_TTL_MS = Math.max(500, parseInt(process.env.NODE_REGISTRY_TTL_MS || '3000', 10));
let registryCache = null;
let registryCacheAt = 0;
async function getNodeRegistry() {
  const now = Date.now();
  if (registryCache && now - registryCacheAt < REGISTRY_TTL_MS) return registryCache;
  try {
    registryCache = await db.listNodes();
    registryCacheAt = now;
  } catch (err) {
    if (!registryCache) throw err;
    console.warn('[hub] node registry refresh failed, using stale snapshot:', err.message);
  }
  return registryCache;
}

let routeCursor = 0;
// Live in-flight upload count, published in spoke heartbeats so the hub can
// route by actual pressure instead of assuming every runner is idle.
let activeUploads = 0;
function asyncMode(req) {
  const value = String(req.get('X-Catbox-Async') || '').toLowerCase();
  if (value === '1') return 'always';
  if (value === 'if-overloaded') return 'if-overloaded';
  return 'off';
}

async function cleanupStaged(req) {
  if (typeof req.releaseStaged === 'function') req.releaseStaged();
  const staged = req.file && req.file.path;
  if (staged) await fs.promises.unlink(staged).catch(() => {});
}

// Refuse only when there is nowhere left to send the bytes. A healthy spoke or
// an idle local bot bucket is enough to admit the request, so normal traffic
// never sees a 503 just because one runner is busy.
async function checkAdmission() {
  try {
    const now = Date.now();
    const nodes = (await getNodeRegistry()).filter(node =>
      node && node.web_url
      && node.status !== 'down' && node.status !== 'unhealthy' && !node.draining
      && (now - (Number(node.last_heartbeat) || 0)) <= config.nodeStaleAfterMs
    );
    const spokeSaturated = !nodes.length
      || nodes.every(node => nodeRouting.score(node) >= config.admission.nodeSaturationScore);
    const storage = getStorage();
    const stats = storage && typeof storage.stats === 'function' ? storage.stats() : null;
    const buckets = stats && stats.buckets;
    const localSaturated = activeUploads >= config.admission.localActiveMax
      || Boolean(buckets && (buckets.waiters > 0 || buckets.blockedMs > 0));
    return { admitted: !(spokeSaturated && localSaturated), stats };
  } catch (err) {
    console.warn('[admission] check failed, admitting request:', err.message);
    return { admitted: true, stats: null };
  }
}

function overloadRetryAfter(stats) {
  const buckets = stats && stats.buckets;
  const ms = buckets ? Math.max(buckets.blockedMs || 0, buckets.resetMs || 0) : 0;
  if (ms <= 0) return config.admission.retryAfterSeconds;
  return Math.min(120, Math.max(1, Math.ceil(ms / 1000)));
}

function trackActiveUploads(handler) {
  return async (req, res) => {
    activeUploads += 1;
    let done = false;
    const finish = () => { if (!done) { done = true; activeUploads -= 1; } };
    res.once('finish', finish);
    res.once('close', finish);
    // Browsers already stream chunks through /api/uploads; admission applies to
    // whole-body multipart uploads only, and never to delete/album operations.
    if (req.file && asyncMode(req) !== 'always') {
      const admission = await checkAdmission();
      if (!admission.admitted) {
        if (asyncMode(req) === 'if-overloaded') {
          // Same staged body, but the job runner owns it from here. The plain
          // synchronous contract is untouched for clients with no header.
          req.headers['x-catbox-async'] = '1';
          return handler(req, res);
        }
        res.setHeader('Retry-After', String(overloadRetryAfter(admission.stats)));
        finish();
        await cleanupStaged(req);
        return res.status(503).type('text/plain').send('Uploads are temporarily busy. Please retry shortly.');
      }
    }
    return handler(req, res);
  };
}

async function handleHubUpload(req, res, localHandler) {
  const forwardable = !config.nodeMode
    && req.file
    && req.get('X-Catbox-Async') !== '1';
  if (!forwardable) return localHandler(req, res);

  let node = null;
  try {
    node = nodeRouting.pickNode(await getNodeRegistry(), undefined, undefined, routeCursor++);
  } catch (err) {
    console.warn('[hub] node registry unavailable:', err.message);
  }
  if (!node) return localHandler(req, res);

  try {
    const result = await nodeRouting.forwardUpload(node, req);
    if (result.status >= 200 && result.status < 300 && /^https?:\/\//.test(result.text)) {
      // The spoke stored the bytes, so the hub's staged copy is no longer
      // needed. The local handler normally does this; do it here as well.
      const staged = req.file && req.file.path;
      if (typeof req.releaseStaged === 'function') req.releaseStaged();
      if (staged) await fs.promises.unlink(staged).catch(() => {});
      // A spoke builds its link from its own PUBLIC_BASE_URL, which is not the
      // public origin (spokes answered spokeN.mew-pocket.de5.net, a host that
      // does not resolve, and a quick-tunnel host dies with its session). The
      // bytes live in shared storage, so re-home the link on the hub origin.
      let link = result.text.trim();
      try {
        const parsed = new URL(link);
        link = publicUrl(req, `${parsed.pathname}${parsed.search}`);
      } catch { /* keep the spoke URL verbatim */ }
      return res.status(result.status).type('text/plain; charset=utf-8').send(link);
    }
    // A spoke that is itself overloaded is only a hard failure when there is
    // no spare local capacity either; otherwise keep the existing local fallback.
    if ((result.status === 429 || result.status === 503) && !(await checkAdmission()).admitted) {
      for (const [name, value] of Object.entries(result.headers || {})) res.setHeader(name, value);
      if (!res.getHeader('Retry-After')) res.setHeader('Retry-After', String(config.admission.retryAfterSeconds));
      await cleanupStaged(req);
      return res.status(result.status).type('text/plain').send('Uploads are temporarily busy. Please retry shortly.');
    }
    throw new Error(`spoke returned ${result.status}: ${result.text.slice(0, 120)}`);
  } catch (err) {
    console.warn(`[hub] forward to ${node.node_id || node.id} failed: ${err.message}; using local upload`);
    return localHandler(req, res);
  }
}

function localApiUpload(req, res) {
  api.handleApi(req, res).catch(err => {
    console.error('api error:', err);
    if (res.headersSent) return;
    if (isDbUnavailable(err)) {
      res.setHeader('Retry-After', '15');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(503).type('text/plain; charset=utf-8').send('Service temporarily unavailable. Please try again in a moment.');
    }
    res.status(500).type('text/plain; charset=utf-8').send('Something went wrong. Please try again.');
  });
}

// Multipart parsing first (file uploads); urlencoded bodies were parsed
// by the global middleware above for the form-style request types.
app.all('/user/api.php', spokeAuth, safeUpload, trackActiveUploads((req, res) => {
  handleHubUpload(req, res, localApiUpload);
}));

/* ---------------------------- file serving ----------------------------- */

const NAME_RE = /^[a-z0-9]{1,12}(\.[a-z0-9]{1,8})?$/i;

const BOT_UA_RE = /(bot|crawler|spider|discord|twitter|facebookexternalhit|telegram|whatsapp|slack|linkedin|skype|embedly|pinterest)/i;

function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function mediaKindOf(row) {
  const mime = String(row.mime || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  const ext = String(row.name || '').split('.').pop().toLowerCase();
  if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) return 'video';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg'].includes(ext)) return 'image';
  return null;
}

// Browsers navigating straight to a media link get a watch page with the
// Plyr player. Embed crawlers and non-HTML clients keep the direct
// redirect/proxy delivery below (Discord unfurl depends on it), and
// ?stream=1 always forces the raw bytes.
function isWatchPageRequest(req, row) {
  if (!mediaKindOf(row)) return false;
  if (!String(req.headers.accept || '').includes('text/html')) return false;
  if (BOT_UA_RE.test(String(req.headers['user-agent'] || ''))) return false;
  return true;
}

// Ladder renditions with player-ready URLs (highest first), for the
// dashboard/album APIs and the watch page quality selector.
function renditionUrls(req, row) {
  try {
    const list = JSON.parse(row.preview_renditions || '[]');
    if (!Array.isArray(list)) return [];
    const version = mediaVersion(row);
    return list
      .filter(r => Number(r.height) > 0)
      .sort((a, b) => b.height - a.height)
      .map(r => ({
        height: r.height,
        codec: r.codec || null,
        url: publicUrl(req, `/files/${row.name}?stream=1&q=${r.height}${r.codec ? `&codec=${encodeURIComponent(r.codec)}` : ''}&v=${version}`),
      }));
  } catch { return []; }
}

// Master playlist URL for adaptive streaming, or null when the file has no
// HLS variants yet.
function hlsUrlFor(req, row) {
  const path = hls.masterPathFor(row);
  return path ? publicUrl(req, path) : null;
}

// The name a browser should save the bytes under: the upload's own name, but
// with the extension of whatever is actually being served (a converted .mkv is
// an MP4, a .heic preview is a JPEG).
function downloadNameFor(row, servedMime) {
  const original = String((row && (row.original_name || row.name)) || 'file');
  const base = original.replace(/\.[A-Za-z0-9]{1,8}$/, '') || 'file';
  if (!servedMime) return original;
  const wanted = util.extForMime(servedMime);
  if (!wanted || wanted === 'bin') return original;
  return `${base}.${wanted}`;
}

function sendWatchPage(req, res, row) {
  const kind = mediaKindOf(row);
  // The view needs a few inline scripts (polling, source ordering, player
  // bootstrap). Allow only those by nonce instead of permitting unsafe inline
  // script execution on a page whose title comes from an uploaded filename.
  const scriptNonce = crypto.randomBytes(16).toString('base64');
  // Start the seek-bar storyboard before the browser even asks for it:
  // rendering is a background job, so the first hover finds it ready.
  if (kind === 'video') storyboard.warm(row.name).catch(() => {});
  const title = escHtml(row.original_name || row.name);
  const streamUrl = `/files/${encodeURIComponent(row.name)}?stream=1&v=${mediaVersion(row)}`;
  const version = mediaVersion(row);
  const fileUrl = `/files/${encodeURIComponent(row.name)}`;
  // What the viewer downloads is the bytes that play, named for what they are.
  // The original stays available next to it when a conversion kept it.
  const downloadHref = `${fileUrl}?stream=1&download=1&v=${version}`;
  const originalExt = (String(row.original_name || row.name).match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
  const originalHref = `${fileUrl}?original=1&stream=1&download=1&v=${version}`;
  const links = row.preview_status === 'ready' && row.preview_key && !row.original_dropped
    ? `<a href="${downloadHref}">Download</a><a href="${originalHref}">Original${originalExt ? ` (${escHtml(originalExt.slice(1))})` : ''}</a>`
    : `<a href="${downloadHref}">Download</a>`;
  const renditions = (kind === 'video' && !mediaResolver.shouldServeFromDiscord(row)) ? renditionUrls(req, row) : [];
  const hlsMaster = kind === 'video' ? hls.masterPathFor(row) : null;
  // Files converted before HLS existed get a one-time background remux the
  // first time their watch page opens; the next load plays adaptively.
  if (kind === 'video') {
    // Videos converted before Discord HLS existed get a one-time background
    // upload to Discord on first view; later loads play from Discord segments.
    let discordQueued = false;
    try { discordQueued = require('./src/hlsDiscordPackager').maybePackageRow(row); } catch { /* background */ }
    if (!hlsMaster && !discordQueued) { try { hls.maybePackageRow(row); } catch { /* background */ } }
  }
  const hlsAttrs = hlsMaster
    ? ` data-hls="${escHtml(hlsMaster)}"`
    : '';
  // A video that is being converted cannot play yet: say so on the page rather
  // than showing a player that fails silently.
  const liveState = derivativeProgress.describe(row.name);
  const pending = row.preview_status === 'pending' || (liveState && liveState.busy);
  const processing = pending
    ? {
      title: 'Converting this video so it plays everywhere',
      note: 'The original still downloads below. This page updates by itself when the playable version is ready.',
    }
    : null;
  const sourceTags = renditions.length > 1
    ? renditions
      .slice()
      .sort((a, b) => (b.codec === 'av1' ? 1 : 0) - (a.codec === 'av1' ? 1 : 0) || (b.height || 0) - (a.height || 0))
      .map(r => r.codec === 'av1'
        ? `<source src="${escHtml(r.url)}" type='video/mp4; codecs="av01.0.05M.08"' size="${r.height}" data-codec="av1">`
        : `<source src="${escHtml(r.url)}" type="video/mp4" size="${r.height}">`)
      .join('')
    : `<source src="${escHtml(streamUrl)}" type="video/mp4">`;
  const watchFileAttr = ` data-mwp-file="${escHtml(row.name || '')}"`;
  const media = kind === 'video'
    ? (hlsMaster
      // Adaptive stream first; the progressive sources stay as the fallback
      // when hls.js is unavailable or every level fails.
      ? `<video class="plyr-player" controls playsinline preload="auto"${watchFileAttr}${hlsAttrs}>${sourceTags}</video>`
      : (renditions.length > 1
        // This page exists to play one file, so ask for the bytes immediately
        // instead of waiting for a play click: the edge chunk cache answers the
        // first range before the user reaches the button.
        ? `<video class="plyr-player" controls playsinline preload="auto"${watchFileAttr}>${sourceTags}</video>`
        : `<video class="plyr-player" controls playsinline preload="auto"${watchFileAttr} src="${streamUrl}"></video>`))
    : `<img class="watch-image" src="${streamUrl}" alt="${title}">`;
  const posterUrl = kind === 'video' ? `/api/poster/${encodeURIComponent(row.name)}.jpg?v=${version}` : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#221d27">
<title>${title} · MewPocket</title>
${kind === 'video' ? `<meta property="og:type" content="video.other">
<meta property="og:title" content="${title}">
<meta property="og:image" content="${posterUrl}">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:url" content="/files/${encodeURIComponent(row.name)}">` : ''}
<link rel="icon" type="image/svg+xml" href="/assets/mewpocket.svg?v=2">
<link rel="stylesheet" href="/vendor/plyr.css?v=3.7.8">
${row.storage === 'hf' ? `<link rel="preconnect" href="https://huggingface.co" crossorigin>
<link rel="dns-prefetch" href="//us.aws.cdn.hf.co">
<link rel="dns-prefetch" href="//cas-bridge.xethub.hf.co">` : ''}
<style>
*,*::before,*::after{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:24px 16px;display:flex;align-items:center;justify-content:center;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:radial-gradient(1100px 640px at 50% -12%,#2b1c34 0%,#171120 52%,#0b0810 100%)}
main{width:min(1040px,100%);margin:0 auto}
figure{margin:0}
.plyr{background:#050308}
.watch-image{display:block;max-width:100%;max-height:82vh;margin:0 auto;border-radius:16px;box-shadow:0 24px 80px rgba(0,0,0,.5)}
figcaption{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:14px 4px 0}
figcaption .name{font-size:14.5px;font-weight:650;line-height:1.35;word-break:break-all;color:rgba(255,255,255,.95)}
figcaption h1{margin:0}
figcaption nav{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
figcaption nav a{display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:rgba(255,255,255,.06);color:#fff;font-size:12.5px;font-weight:600;text-decoration:none;transition:background-color .16s ease,border-color .16s ease}
figcaption nav a:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.24);text-decoration:none}
figcaption nav a:focus-visible{outline:2px solid #fdd5ea;outline-offset:2px}
figcaption nav a:first-child{background:#f472b6;border-color:transparent;color:#1a1020;font-weight:700}
figcaption nav a:first-child:hover{background:#f9a8d4}
.processing{display:flex;flex-direction:column;gap:8px;margin:0 0 14px;padding:14px 16px;border-radius:14px;background:rgba(244,114,182,.1);border:1px solid rgba(244,114,182,.32);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
.processing strong{font-size:15px;font-weight:650}
.processing span{font-size:13px;color:rgba(255,255,255,.72)}
.processing-track{height:6px;border-radius:999px;background:rgba(255,255,255,.14);overflow:hidden}
.processing-track i{display:block;height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,#f472b6,#f9a8d4);transition:width .4s ease}
</style>
<link rel="stylesheet" href="/timeline.css?v=mewpocket-13">
<link rel="stylesheet" href="/player.css?v=mewpocket-23">
<link rel="stylesheet" href="/watch-cinema.css?v=12">
</head>
<body class="watch-page">
<main>
<header class="watch-topbar">
  <a class="watch-brand" href="/"><img src="/assets/mewpocket.svg?v=2" alt=""><span>MewPocket</span></a>
</header>
<figure style="margin:0">
${processing ? `<div class="processing" id="processing" role="status" aria-live="polite"><strong id="processing-title">${escHtml(processing.title)}</strong><span id="processing-note">${escHtml(processing.note)}</span><div class="processing-track"><i id="processing-bar"></i></div></div>` : ''}
${media}
<figcaption><h1 class="name">${title}</h1><nav>${links}<a href="/">MewPocket home</a></nav></figcaption>
</figure>
</main>
<script src="/vendor/plyr.min.js?v=3.7.8" defer></script>
${hlsMaster ? '<script src="/vendor/hls.min.js?v=1.6.15" defer></script>' : ''}
<script src="/vendor/mpegts.min.js?v=1.7.3" defer></script>
<script src="/timeline.js?v=mewpocket-18" defer></script>
<script src="/subtitles-ui.js?v=7" defer></script>
<script src="/upscaler.js?v=4" defer></script>
<script src="/watch-bar.js?v=13" defer></script>
<script src="/recommendations.js?v=12" defer></script>
<script src="/watch-cinema.js?v=3" defer></script>
<script src="/player-init.js?v=31" defer></script>
${pending ? `<script nonce="${scriptNonce}">
// Poll the conversion until the playable version exists, then reload onto it.
(function(){
  var name=${JSON.stringify(row.name)};
  var box=document.getElementById('processing');
  var bar=document.getElementById('processing-bar');
  var note=document.getElementById('processing-note');
  var reads={queued:'Waiting for its turn',download:'Fetching the original',probe:'Analysing the video',remux:'Repackaging',encode:'Converting',upload:'Finishing the converted file'};
  function tick(){
    fetch('/api/progress?names='+encodeURIComponent(name),{cache:'no-store'})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(data){
        var job=data&&data.jobs&&data.jobs[name];
        if(!job){note.textContent='Waiting for its turn';return setTimeout(tick,4000);}
        if(job.phase==='done'||job.phase==='skipped'){note.textContent='Ready. Reloading the player…';setTimeout(function(){location.reload();},800);return;}
        if(job.phase==='failed'){note.textContent='The conversion failed, so the original is served instead.';if(box)box.style.borderColor='rgba(255,180,0,.5)';return;}
        var label=reads[job.phase]||'Working';
        note.textContent=Number.isFinite(job.percent)?label+' · '+Math.round(job.percent)+'%':label;
        if(bar&&Number.isFinite(job.percent))bar.style.width=Math.max(2,job.percent)+'%';
        setTimeout(tick,3000);
      })
      .catch(function(){setTimeout(tick,6000);});
  }
  tick();
})();
</script>` : ''}
<script nonce="${scriptNonce}">
// Start on the rendition that fits this connection instead of always the
// highest: reorder the <source> elements before the browser picks one. The
// quality menu still lists every rendition.
(function(){
  var video=document.querySelector('video.plyr-player');
  if(!video)return;
  // hls.js manages the ladder itself when the file has an adaptive stream.
  if(video.hasAttribute('data-hls'))return;
  var sources=[].slice.call(video.querySelectorAll('source'));
  if(sources.length<2)return;
  var conn=navigator.connection||{};
  var type=String(conn.effectiveType||'');
  var screenH=(window.innerHeight||0)*(window.devicePixelRatio||1);
  var target;
  if(conn.saveData||type==='slow-2g'||type==='2g')target=360;
  else if(type==='3g')target=720;
  else target=screenH>=1600?1440:screenH>=900?1080:720;
  // An AV1 sidecar is the smallest copy of the same picture; it stays first so
  // a browser that can decode it takes it and one that cannot skips to the
  // H.264 sources behind it.
  var av1=sources.filter(function(s){return s.getAttribute('data-codec')==='av1';});
  var h264=sources.filter(function(s){return s.getAttribute('data-codec')!=='av1';});
  h264.sort(function(a,b){
    var da=Math.abs((Number(a.getAttribute('size'))||0)-target);
    var db=Math.abs((Number(b.getAttribute('size'))||0)-target);
    return da!==db?da-db:(Number(a.getAttribute('size'))||0)-(Number(b.getAttribute('size'))||0);
  });
  av1.sort(function(a,b){return (Number(b.getAttribute('size'))||0)-(Number(a.getAttribute('size'))||0);});
  av1.concat(h264).forEach(function(source){video.appendChild(source);});

  // Staying smooth matters more than the best pixels: if the chosen rendition
  // stalls, step down to the next smaller one at the same position. It only
  // ever steps down, so a flapping connection cannot ping-pong the player.
  // Step-down ladder is the H.264 set: a stalled connection wants the copy
  // every device can play, not a codec swap.
  var ladder=h264.map(function(s){
    return {url:s.getAttribute('src'),height:Number(s.getAttribute('size'))||0};
  }).sort(function(a,b){return b.height-a.height;});
  function active(){
    var now=video.currentSrc||video.src||'';
    for(var i=0;i<ladder.length;i++){if(now===ladder[i].url||now.indexOf(ladder[i].url)===0)return i;}
    return 0;
  }
  var stallTimer=null;
  function stepDown(){
    var i=active();
    if(i>=ladder.length-1)return;
    var next=ladder[i+1],at=video.currentTime||0,wasPlaying=!video.paused;
    video.src=next.url;
    video.load();
    video.addEventListener('loadedmetadata',function(){
      try{video.currentTime=at;}catch(e){}
      if(wasPlaying)video.play().catch(function(){});
    },{once:true});
  }
  video.addEventListener('waiting',function(){
    if(stallTimer)return;
    stallTimer=setTimeout(function(){stallTimer=null;stepDown();},1800);
  });
  ['playing','canplay','pause'].forEach(function(ev){
    video.addEventListener(ev,function(){if(stallTimer){clearTimeout(stallTimer);stallTimer=null;}});
  });
})();
if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw',{scope:'/'}).catch(function(){});}
document.addEventListener('DOMContentLoaded',function(){
  if(window.MewPlayer){
    window.MewPlayer.scan(document);
  }
});
</script>
</body>
</html>`;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self' 'nonce-${scriptNonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; connect-src ${mediaConnectSrc(largeUploadAccounts).join(' ')}; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`);
  res.setHeader('Cache-Control', 'private, no-store');
  return res.status(200).type('text/html; charset=utf-8').send(html);
}

// Vault rows are private at rest. A private vault file is reachable through
// public routes only while it is explicitly shared to an album (album_shared).
// Legacy public library rows keep visibility='public'.
function isPublicFileRow(row) {
  if (!row || row.deleted_at) return false;
  if (row.visibility === 'private' || row.visibility === 'internal') {
    return Boolean(row.vault_item_id && row.album_shared);
  }
  return true;
}

// Bytes may live in a Discord attachment (cdn_url) or a Hugging Face object
// (object_key / preview_key). Vault files stored on HF never get a cdn_url,
// so gating on cdn_url alone made every shared Vault video answer 503
// "still being uploaded" even though its bytes were ready.
function hasFileBytes(row) {
  if (!row) return false;
  if (row.cdn_url) return true;
  if (mediaResolver.hasDiscordHls(row)) return true;
  if (row.storage === 'hf' && (row.object_key || row.preview_key)) return true;
  return Boolean(row.original_dropped && row.preview_key);
}

async function serveFile(req, res) {
  const name = String(req.params.name || '');
  // Errors must never be pinned at the edge: a 404 cached while a preview was
  // being replaced used to outlive the file itself.
  res.setHeader('Cache-Control', 'no-store');
  // HTML navigation and a media element can hit the same URL with different
  // Accept headers. Without Vary a cached redirect would swallow the watch page.
  // Explicit stream/HLS/raw URLs never content-negotiate, so they stay free of
  // Vary to keep the edge cache key stable for every player.
  const explicitMedia = req.query.stream === '1' || req.query.hls === '1' || req.query.original === '1';
  if (!explicitMedia) res.setHeader('Vary', 'Accept');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  // Metadata is cached in Redis (or in-process) for a minute: a player pulls
  // many ranges per file and each one used to cost a metadata query.
  const row = await mediaCache.getRow(name, () => db.getFile(name));
  if (!row || !isPublicFileRow(row) || (row.expires_at && row.expires_at <= Date.now())) {
    mediaCache.invalidate(name).catch(() => {});
    return res.status(404).type('text/plain').send('This file does not exist or has been deleted.');
  }
  if (!hasFileBytes(row)) {
    mediaCache.invalidate(name).catch(() => {});
    return res.status(503).type('text/plain').send('This file is still being uploaded. Try again shortly.');
  }

  // File names are immutable, so this validator never goes stale for a live
  // file. A conditional GET becomes a 304 the browser answers from its own
  // cache instead of re-asking the origin for a body it already has.
  // The version is part of the validator: when the transcoder swaps the bytes
  // under this name, a conditional GET must not answer 304 for the old ones.
  const wantHls = req.query.hls === '1';
  const etag = `"${row.name}.${Number(row.size) || 0}.${mediaVersion(row)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Accept-Ranges', 'bytes');
  if (req.method === 'GET' && !req.headers.range && req.headers['if-none-match'] === etag) {
    res.setHeader('Cache-Control', fileCacheControl(row.expires_at));
    return res.status(304).end();
  }
  if (req.method === 'GET' && req.query.stream !== '1' && !req.query.original && isWatchPageRequest(req, row)) {
    return sendWatchPage(req, res, row);
  }

  // Discord-only videos whose HF objects have been deleted keep every permanent
  // link (/files/:name, /i/:name, ?download=1, ?original=1) working forever.
  if (mediaResolver.shouldServeFromDiscord(row)) {
    const discRend = mediaResolver.bestDiscordRendition(row, req.query.q);
    if (discRend) {
      if (req.method === 'HEAD') {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('Cache-Control', 'private, no-store');
        return res.status(200).end();
      }
      if (req.query.download !== '1' && req.query.stream !== '1' && !req.query.original && /text\/html/i.test(String(req.headers.accept || ''))) {
        return sendWatchPage(req, res, row);
      }
      const savedName = downloadNameFor(row, 'video/mp4');
      return discordMp4Stream.streamDiscordHlsAsMp4({
        req,
        res,
        fileName: row.name,
        quality: Number(discRend.height),
        savedName,
        storage: getStorage(),
        asAttachment: req.query.download === '1',
      });
    }
  }

  if (!hasFileBytes(row)) {
    mediaCache.invalidate(name).catch(() => {});
    return res.status(503).type('text/plain').send('This file is still being uploaded. Try again shortly.');
  }

  let resolved;
  try {
    // One resolution per (file, quality) instead of one per range request.
    // Header-signed variants are request-bound and never shared (mediaCache
    // returns those without storing them).
    const codec = req.query.codec ? String(req.query.codec).toLowerCase().replace(/[^a-z0-9]/g, '') : null;
    const variantBase = req.query.original === '1'
      ? 'original'
      : (req.query.q
        ? `${wantHls ? 'hls' : 'q'}:${Number(req.query.q)}${!wantHls && codec ? `:${codec}` : ''}`
        : 'default');
    // A HEAD redirect can carry a different signature (S3 signs the method),
    // so it must never be served from a GET's cached redirect.
    const variant = req.method === 'HEAD' ? `${variantBase}:head` : variantBase;
    resolved = await mediaCache.resolve(name, variant, async () => {
      const result = await getStorage().resolveRequest(row, {
        range: req.headers.range,
        method: req.method,
        original: req.query.original === '1',
        quality: req.query.q ? Number(req.query.q) : undefined,
        codec: codec || undefined,
        hls: wantHls,
      });
      // Private/presigned results are request-bound: their ttlSeconds is 0 and
      // mediaCache returns them without storing anything. A shareable URL gets
      // half the presign lifetime at most, so a cached entry can never hand a
      // browser a dead link.
      if (result.ttlSeconds === 0) return result;
      return { ...result, ttlSeconds: Math.min(300, Math.floor(config.large.presignTtlSeconds / 2)) };
    });
  } catch (err) {
    console.error('file resolve failed:', err);
    return res.status(503).type('text/plain').send('This file is temporarily unavailable. Please try again.');
  }
  const target = resolved.url.startsWith('/') ? publicUrl(req, resolved.url) : resolved.url;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Even if a browser ignores Content-Disposition and renders an uploaded
  // document, nothing in it may run or load anything.
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  // The bytes decide the type, not the name the user uploaded. A .mkv/.webm
  // served from its MP4 preview must not claim video/x-matroska: Safari refuses
  // to play a file whose type contradicts its contents.
  const servingPreview = (req.query.original !== '1' || row.original_dropped)
    && row.preview_status === 'ready' && row.preview_key;
  // Rows recorded before the type fix carry application/octet-stream for files
  // whose name (or preview) says exactly what they are. Recover the type at
  // serve time so an older video plays instead of downloading as a blob.
  const servedMime = wantHls
    ? (row.preview_mime || 'video/mp4')
    : ((servingPreview && row.preview_mime)
      ? row.preview_mime
      : util.resolveMime(row.mime, row.original_name, row.name));
  // A saved file must carry the extension of the bytes it holds. The URL slug
  // keeps the name of the *original* upload, so a converted .mkv was saved as
  // "film.mkv" while the content was an MP4 - most players and phones then show
  // it as broken, even though the bytes are fine.
  const savedName = downloadNameFor(row, servingPreview ? servedMime : null);
  if (req.query.download === '1' || util.isActiveContentMime(servedMime)) {
    // Uploaded HTML/SVG/XML/PDF is untrusted input, not part of our UI. Force a
    // download so it can never execute as a document on the MewPocket origin.
    res.setHeader('Content-Disposition', `attachment; filename="${savedName}"; filename*=UTF-8''${encodeURIComponent(savedName)}`);
  }

  if (row && row.storage === 'hf') {
    if (resolved.headers) {
      // Private bucket in proxy mode: stream with a header-signed GET so the
      // gateway never issues a reusable download URL. Never cache the bytes.
      return proxyBytes(target, req, res, servedMime, row.expires_at, resolved.headers, 'private, no-store');
    }
    // Public objects (or private presigned redirects) are served by the bucket
    // CDN. Streaming gigabytes through this origin would defeat a
    // direct-to-storage upload and tie up the runner.
    //
    // The redirect itself is cacheable when the target is stable (a public
    // bucket's /resolve/<key> URL never changes). That matters because a
    // browser issues one request per byte range: with the 302 held at the
    // edge, every range request is answered by the nearest Cloudflare PoP
    // (~20 ms) instead of crossing the tunnel (~300-1400 ms). The Xet signed
    // URL behind it is range-bound and expires in an hour, so it is created
    // fresh by Hugging Face on every range and never cached here.
    const redirectTtl = Number(resolved.ttlSeconds) || 0;
    // Stable public redirects may be held at a shared edge. Presigned private
    // redirects must stay in the requesting browser only: `private` keeps them
    // out of Cloudflare, while max-age lets a player's many Range requests reuse
    // the same signature instead of re-signing through the tunnel each time.
    const cacheScope = resolved.signed ? 'private' : 'public';
    res.setHeader('Cache-Control', redirectTtl > 0
      ? `${cacheScope}, max-age=${Math.min(300, redirectTtl)}`
      : `${cacheScope}, no-store`);
    return res.redirect(302, target);
  }

  // Discord attachments are public CDN objects with a signed URL valid for
  // ~24h. Redirecting the browser there avoids streaming every image/video byte
  // through the CI runner tunnel (the main cause of slow image grids). Keep the
  // download/active-content cases on the proxy so headers and sandboxing apply.
  if (row && row.storage === 'discord' && config.discordDelivery !== 'proxy'
    && !resolved.headers && /^https?:\/\//i.test(target)
    && req.query.download !== '1' && !util.isActiveContentMime(servedMime)) {
    let expiry = Number(row.cdn_expires_at) || 0;
    if (!expiry) {
      try {
        const ex = new URL(target).searchParams.get('ex');
        const seconds = ex ? parseInt(ex, 16) : 0;
        if (Number.isFinite(seconds) && seconds > 0) expiry = seconds * 1000;
      } catch { /* no signed expiry in URL */ }
    }
    const remaining = expiry ? Math.floor((expiry - Date.now()) / 1000) : 300;
    if (!expiry || remaining > 60) {
      const ttl = Math.max(1, Math.min(300, remaining - 30));
      res.setHeader('Cache-Control', `public, max-age=${ttl}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.redirect(302, target);
    }
  }
  if (config.fileDelivery === 'redirect') {
    // The signed storage URL is short-lived, so never cache the redirect.
    res.setHeader('Cache-Control', 'private, no-store');
    return res.redirect(302, target);
  }
  return proxyBytes(target, req, res, servedMime, row.expires_at);
}

// Immutable content can be cached for a year. Temporary files get a cache
// lifetime bounded by their expiry so a link never outlives the file.
function fileCacheControl(expiresAt) {
  if (!expiresAt) return 'public, max-age=31536000, immutable';
  const seconds = Math.floor((Number(expiresAt) - Date.now()) / 1000);
  if (seconds <= 0) return 'no-store';
  return `public, max-age=${seconds}, immutable`;
}

// Stream the signed storage URL to the browser under our own hostname. The
// address bar never changes to the storage CDN, and no byte is written to disk.
async function proxyBytes(sourceUrl, req, res, mime, expiresAt, extraHeaders = null, cacheControl = null) {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.on('close', onClose);

  const headers = { 'user-agent': 'MewPocket/1.0', ...(extraHeaders || {}) };
  // A header-signed request may already carry Range as a signed header; adding
  // a second copy would invalidate the signature.
  const signedRange = Object.keys(headers).some(name => name.toLowerCase() === 'range');
  if (!signedRange && req.headers.range && /^bytes=/i.test(req.headers.range)) {
    headers.range = req.headers.range;
  }

  let upstream;
  try {
    upstream = await fetch(sourceUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch {
    if (!res.headersSent) return res.status(502).type('text/plain').send('The file is temporarily unavailable.');
    return res.end();
  }
  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel().catch(() => {});
    if (!res.headersSent) return res.status(502).type('text/plain').send('The file is temporarily unavailable.');
    return res.end();
  }

  // Forward only safe, useful headers. Never leak the signed storage URL.
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    // A validator we already computed (serveFile's file-identity ETag) wins:
    // storage-side etags differ per backend and would break If-None-Match
    // revalidation across a migration.
    if (name === 'etag' && res.getHeader('etag')) continue;
    // The stored type wins over the storage host's guess. Discord types an
    // attachment by its file name, and .ts is Qt Linguist to that lookup, so a
    // forwarded type turned a video into text/vnd.trolltech.linguist and the
    // browser refused to play it.
    if (name === 'content-type' && mime) continue;
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  if (mime) res.setHeader('Content-Type', mime);
  else if (!res.getHeader('content-type')) res.type('application/octet-stream');
  res.setHeader('Cache-Control', cacheControl || fileCacheControl(expiresAt));
  if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
  // Only the bare /files/<name> URL can answer with either the watch page or
  // the bytes, so only that one needs to vary on Accept. `?stream=1`, `?q=`
  // and `?original=1` are deterministic media: no Vary means the edge cache
  // and the browser cache can share one entry per byte range.
  const deterministic = req.query.stream === '1'
    || req.query.q !== undefined
    || req.query.original === '1';
  if (!deterministic) res.setHeader('Vary', 'Accept');
  res.status(upstream.status);

  if (req.method === 'HEAD' || !upstream.body) {
    await upstream.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  try {
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await once(res, 'drain');
    }
  } catch {
    // Client disconnected or the upstream stream dropped; nothing left to send.
  } finally {
    res.off('close', onClose);
    res.end();
  }
}

// The large path is only "available" when a bucket can actually take bytes.
// /api/config and /api/metrics quote this so the UI never promises 2 GB uploads
// to a fleet whose credentials are dead.
function hfPoolState() {
  try {
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (!pool || !pool.enabled) return null;
    return pool;
  } catch {
    return null;
  }
}

function serveFileSafe(req, res) {
  serveFile(req, res).catch(err => {
    console.error('resolve failed:', err);
    if (!res.headersSent) res.status(503).type('text/plain').send('Could not resolve the file right now.');
  });
}

// Dedicated watch-page URL. Unlike `/files/<name>`, this route is never
// content-negotiated and never answers with a cacheable media redirect, so an
// edge-cached bare file URL can no longer send a click straight to raw bytes.
function sendWatchNotFound(res, message) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'");
  return res.status(404).type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>File not found · MewPocket</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:radial-gradient(1100px 640px at 50% -12%,#2b1c34 0%,#171120 52%,#0b0810 100%)}
main{max-width:460px;text-align:center}
h1{font-size:1.5rem;margin:0 0 10px}
p{margin:0 0 22px;color:rgba(255,255,255,.72);line-height:1.5}
a{display:inline-flex;align-items:center;min-height:40px;padding:0 18px;border-radius:999px;background:#f472b6;color:#1a1020;font-weight:700;text-decoration:none}
a:focus-visible{outline:2px solid #fdd5ea;outline-offset:2px}
</style>
</head>
<body>
<main>
<h1>File not found</h1>
<p>${escHtml(message)}</p>
<a href="/">Go to MewPocket</a>
</main>
</body>
</html>`);
}

async function watchPageSafe(req, res) {
  try {
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return sendWatchNotFound(res, 'That file link is not valid.');
    const row = await mediaCache.getRow(name, () => db.getFile(name));
    if (!row || !isPublicFileRow(row) || (row.expires_at && row.expires_at <= Date.now())) {
      mediaCache.invalidate(name).catch(() => {});
      return sendWatchNotFound(res, 'This file does not exist or has been deleted.');
    }
    if (!mediaKindOf(row)) return res.redirect(302, `/files/${encodeURIComponent(name)}`);
    return sendWatchPage(req, res, row);
  } catch (err) {
    console.error('watch page failed:', err);
    if (!res.headersSent) res.status(503).type('text/plain').send('Could not open this file right now.');
  }
}

app.get('/watch/:name', watchPageSafe);
app.get('/files/:name', serveFileSafe);
app.get('/i/:name', serveFileSafe); // image-host style alias

// Test-only byte source for the mock transport. Production never registers it.
if (config.discord.transport === 'mock') {
  app.get('/__mock_cdn/:id', (req, res) => {
    const item = getStorage().get(req.params.id);
    if (!item) return res.status(404).type('text/plain').send('Not found.');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.type(item.mime).send(item.buffer);
  });
}

/* ----------------------------- browser pages --------------------------- */

// Vault page (Task 1.7). The page itself carries no data; every API call is
// authenticated and owner-scoped, so a signed-out visitor only sees the gate.
app.get('/vault', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(__dirname, 'public', 'vault.html'));
});


const browserPages = ['/', '/nofun.php', '/faq.php', '/tools.php', '/legal.php', '/contact.php', '/credits.php', '/litterbox.php', '/a/:short', '/user/login.php', '/user/register.php', '/user/forgotpassword.php', '/user/index.php', '/user/albums.php', '/user/settings.php'];
app.get(browserPages, (req, res) => {
  // Same reason as the static handler: keep the CDN from rewriting the shell.
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  setPageCsp(res);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/ops', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.sendFile(path.join(__dirname, 'public', 'ops.html'));
});
app.get('/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.sendFile(path.join(__dirname, 'public', 'status.html'));
});

/* ------------------------------ contact -------------------------------- */

const contactThrottle = makeThrottle({ windowMs: 10 * 60_000, max: 5, name: 'contact' });
const registerThrottle = makeThrottle({ windowMs: 60 * 60_000, max: 5, name: 'register' });

app.post('/do_contact.php', contactThrottle, asyncRoute(async (req, res) => {
  // Cloudflare Turnstile human check when configured (free plan). Fail closed
  // only when the operator has enabled it; self-hosted instances without the
  // secret keep the plain form working.
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
  if (turnstileSecret) {
    const token = String(req.body['cf-turnstile-response'] || '');
    const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `secret=${encodeURIComponent(turnstileSecret)}&response=${encodeURIComponent(token)}&remoteip=${encodeURIComponent(req.ip || '')}`,
      signal: AbortSignal.timeout(10_000),
    }).then(r => r.json()).catch(() => null);
    if (!verify || !verify.success) {
      return res.status(403).type('text/plain; charset=utf-8').send('Please complete the human check and try again.');
    }
  }
  const name = String(req.body.sendername || '').slice(0, 100);
  const message = String(req.body.message || '').slice(0, 5000);
  if (!name || !message) return res.status(400).type('text/plain; charset=utf-8').send('Name and message are required.');
  await db.addMessage(name, String(req.body.email || '').slice(0, 200), message);
  res.type('text/plain; charset=utf-8').send('Thanks. Your message has been recorded.');
}));

function localLitterboxUpload(req, res) {
  litterboxUpload(req, res).catch(err => {
    console.error('litterbox error:', err);
    if (res.headersSent) return;
    if (isDbUnavailable(err)) {
      res.setHeader('Retry-After', '15');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(503).type('text/plain; charset=utf-8').send('Service temporarily unavailable. Please try again in a moment.');
    }
    res.status(500).type('text/plain; charset=utf-8').send('Something went wrong. Please try again.');
  });
}

app.all('/litterbox/api.php', spokeAuth, safeUpload, trackActiveUploads((req, res) => {
  handleHubUpload(req, res, localLitterboxUpload);
}));

/* --------------------------- account actions --------------------------- */

app.post('/user/dologin.php', asyncRoute(async (req, res) => {
  const username = String((req.body && req.body.username) || '').trim();
  const identity = `login:${username.toLowerCase() || req.ip}`;
  const state = bruteForce.check(req.ip, identity);
  if (state.blocked) {
    const seconds = Math.max(1, Math.ceil(state.retryAfterMs / 1000));
    return res.status(429).type('text/plain; charset=utf-8')
      .send(`Too many failed attempts. Try again in ${seconds} seconds.`);
  }
  const user = await auth.authenticate(username, req.body && req.body.password);
  if (!user) {
    bruteForce.fail(req.ip, identity);
    return res.status(401).type('text/plain; charset=utf-8').send('Wrong username or password.');
  }
  bruteForce.clear(req.ip, identity);
  await auth.rotateSession(req, res, user);
  res.type('text/plain; charset=utf-8').send('Authenticated. Session cookie set.');
}));

app.post('/user/doregister.php', registerThrottle, asyncRoute(async (req, res) => {
  const { user, errors } = await auth.registerUser(req.body || {});
  if (errors) return res.status(400).type('text/plain; charset=utf-8').send(errors.join(' '));
  await auth.startSession(req, res, user);
  res.status(201).type('text/plain; charset=utf-8').send('Account created. Session cookie set.');
}));

app.post('/user/reset_password.php', (req, res) => {
  // Do not change credentials without a verified delivery channel. This build
  // has no email or token-based recovery flow, so return the same safe response
  // for every address and direct users to the contact page.
  res.status(503).type('text/plain; charset=utf-8').send('Password reset is not configured. Use the contact form to ask the site operator for help.');
});

app.get('/user/logout.php', asyncRoute(async (req, res) => {
  await auth.endSession(req, res);
  res.type('text/plain; charset=utf-8').send('Logged out.');
}));

app.post('/user/delete-account.php', asyncRoute(async (req, res) => {
  if (!req.user) {
    return res.status(401).type('text/plain; charset=utf-8').send('Sign in to delete your account.');
  }
  const password = req.body && req.body.password;
  if (!password) {
    return res.status(400).type('text/plain; charset=utf-8').send('Password is required.');
  }
  try {
    await auth.deleteAccount(req, res, req.user, password);
  } catch (err) {
    if (err && err.code === 'invalid_password') {
      return res.status(401).type('text/plain; charset=utf-8').send(err.message || 'Wrong password.');
    }
    if (err && err.code === 'forbidden') {
      return res.status(403).type('text/plain; charset=utf-8').send(err.message || 'Not allowed.');
    }
    throw err;
  }
  res.type('text/plain; charset=utf-8').send('Account deleted.');
}));

/* ------------------------------ 404 & boot ------------------------------ */

function notFound(req, res) {
  // Browsers that cold-load an unknown URL (mistyped link, stale bookmark)
  // get the SPA shell with a 404 status so the app's own not-found page
  // renders — the API origin is a first-class entry point via the hybrid CDN
  // rotation. Everything else (API clients, curl, asset probes) keeps the
  // plain-text 404 contract.
  const acceptsHtml = String(req.headers.accept || '').includes('text/html');
  const looksLikeAsset = /\.[a-z0-9]{1,8}$/i.test(req.path || '');
  if (req.method === 'GET' && acceptsHtml && !looksLikeAsset) {
    setPageCsp(res);
    return res.status(404).type('html').sendFile(path.join(__dirname, 'public', 'index.html'));
  }
  res.status(404).type('text/plain; charset=utf-8').send('Not found.');
}
if (process.env.NODE_ENV !== 'production') {
  app.get('/_preview/503', (req, res) => sendServiceUnavailable(req, res, { retryAfterSec: 15 }));
}
app.use(notFound);

// Any rejected async route/session middleware lands here instead of hanging.
function isDbUnavailable(err) {
  const msg = String((err && (err.message || err)) || '').toLowerCase();
  return /fetch failed|econn|enotfound|eai_again|timeout|network|socket|supabase|postgrest|cloudflare|530|521|522|523|524/.test(msg)
    || [502,503,504].includes(Number(err && err.status));
}
function sendServiceUnavailable(req, res, { retryAfterSec = 15 } = {}) {
  const retry = Math.max(5, Math.min(120, Math.round(Number(retryAfterSec) || 15)));
  res.setHeader('Retry-After', String(retry));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const accept = String((req && req.headers && req.headers.accept) || '');
  const urlPath = String((req && (req.path || req.originalUrl)) || '');
  const isApi = urlPath.startsWith('/api/') || urlPath.endsWith('.php') || (accept.includes('application/json') && !accept.includes('text/html'));
  if (isApi) {
    return res.status(503).json({
      error: 'Service temporarily unavailable. Please try again in a moment.',
      retryAfter: retry,
    });
  }
  if (!accept.includes('text/html')) {
    return res.status(503).type('text/plain; charset=utf-8').send('Service temporarily unavailable. Please try again in a moment.');
  }
  const initialMood = (req && req.query && String(req.query.mood || '').toLowerCase() === 'sleep') ? 'sleep' : 'reconnect';
  const heroAsset = initialMood === 'sleep' ? '/assets/mew-sleeping.webp?v=2' : '/assets/mew-reconnecting.webp?v=2';
  const heroAlt = initialMood === 'sleep'
    ? 'Mew sleeping peacefully inside a plum stitched pocket surrounded by sakura petals'
    : 'Mew wearing round glasses connecting two glowing star-shaped plugs inside a plum stitched pocket';
  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'self'`,
  );
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#140c1e">
<meta name="robots" content="noindex">
<title>Mew is reconnecting · MewPocket</title>
<style>
:root{
  --bg:#0e0816;
  --bg-top:#261334;
  --bg-accent:#3a1738;
  --card:rgba(24,15,34,0.82);
  --card-edge:rgba(249,168,212,0.16);
  --text:#fdf7fc;
  --muted:rgba(246,232,244,0.70);
  --subtle:rgba(246,232,244,0.48);
  --accent:#f472b6;
  --accent-2:#f9a8d4;
  --accent-ink:#210c1f;
  --pill-bg:rgba(244,114,182,0.14);
  --pill-border:rgba(244,114,182,0.34);
  --track:rgba(255,255,255,0.10);
  --ghost-bg:rgba(255,255,255,0.06);
  --ghost-border:rgba(255,255,255,0.14);
  --ghost-hover:rgba(255,255,255,0.12);
  --shadow:0 32px 90px rgba(0,0,0,0.58),0 0 0 1px rgba(255,255,255,0.04) inset;
  --art-bg:radial-gradient(circle at 50% 48%,#2b1838 0%,#160e20 72%);
}
@media (prefers-color-scheme:light){
  :root{
    --bg:#fcf5fa;
    --bg-top:#f6dcf0;
    --bg-accent:#fde6f2;
    --card:rgba(255,255,255,0.92);
    --card-edge:rgba(165,77,128,0.18);
    --text:#2b1530;
    --muted:rgba(43,21,48,0.72);
    --subtle:rgba(43,21,48,0.50);
    --accent:#c04c8c;
    --accent-2:#d96aa8;
    --accent-ink:#fff;
    --pill-bg:rgba(192,76,140,0.10);
    --pill-border:rgba(192,76,140,0.28);
    --track:rgba(43,21,48,0.10);
    --ghost-bg:rgba(43,21,48,0.04);
    --ghost-border:rgba(43,21,48,0.14);
    --ghost-hover:rgba(43,21,48,0.09);
    --shadow:0 28px 70px rgba(102,64,110,0.16),0 0 0 1px rgba(255,255,255,0.8) inset;
    --art-bg:radial-gradient(circle at 50% 48%,#2b1838 0%,#160e20 72%);
  }
}
*,*::before,*::after{box-sizing:border-box}
html,body{height:100%}
body{
  margin:0;min-height:100dvh;padding:24px 16px;
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;
  color:var(--text);
  background:
    radial-gradient(760px 520px at 18% 12%,var(--bg-accent) 0%,transparent 65%),
    radial-gradient(880px 600px at 82% -8%,var(--bg-top) 0%,transparent 68%),
    var(--bg);
  overflow-x:hidden;
}
/* Floating ambient sakura petals */
.petals{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:0}
.petal{
  position:absolute;top:-40px;width:18px;height:18px;opacity:0.28;
  background:radial-gradient(circle at 35% 35%,#ffd6ea,#f472b6);
  border-radius:70% 10% 70% 10%;
  animation:drift linear infinite;
}
.petal:nth-child(1){left:8%;width:14px;height:14px;animation-duration:18s;animation-delay:-2s}
.petal:nth-child(2){left:24%;width:20px;height:20px;animation-duration:23s;animation-delay:-9s;opacity:.22}
.petal:nth-child(3){left:56%;width:12px;height:12px;animation-duration:16s;animation-delay:-5s}
.petal:nth-child(4){left:78%;width:16px;height:16px;animation-duration:21s;animation-delay:-12s;opacity:.24}
.petal:nth-child(5){left:91%;width:13px;height:13px;animation-duration:19s;animation-delay:-1s}
@keyframes drift{
  0%{transform:translate3d(0,-5vh,0) rotate(0deg)}
  50%{transform:translate3d(26px,50vh,0) rotate(140deg)}
  100%{transform:translate3d(-18px,110vh,0) rotate(300deg)}
}
.shell{position:relative;z-index:1;width:min(860px,100%);display:flex;flex-direction:column;gap:14px}
.topbar{
  display:flex;align-items:center;justify-content:space-between;padding:0 6px;
}
.brand{
  display:inline-flex;align-items:center;gap:9px;
  color:var(--text);font-size:15.5px;font-weight:750;text-decoration:none;letter-spacing:-0.015em;
}
.brand img{width:26px;height:26px;display:block;filter:drop-shadow(0 2px 8px rgba(244,114,182,.35))}
.pill{
  display:inline-flex;align-items:center;gap:8px;
  padding:5px 12px;border-radius:999px;
  background:var(--pill-bg);border:1px solid var(--pill-border);
  color:var(--accent);font-size:12px;font-weight:650;letter-spacing:0.01em;
}
.dot{
  width:7px;height:7px;border-radius:50%;background:var(--accent);
  box-shadow:0 0 10px var(--accent);
  animation:pulse 1.5s ease-in-out infinite;
}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.78)}}
.card{
  display:grid;
  grid-template-columns:minmax(0,320px) minmax(0,1fr);
  gap:32px;
  align-items:center;
  padding:32px;
  border-radius:28px;
  background:var(--card);
  border:1px solid var(--card-edge);
  box-shadow:var(--shadow);
  -webkit-backdrop-filter:blur(22px) saturate(140%);
  backdrop-filter:blur(22px) saturate(140%);
}
/* Hero Mew artwork stage */
.art-stage{
  position:relative;
  aspect-ratio:1/1;
  border-radius:24px;
  background:var(--art-bg);
  overflow:hidden;
  border:1px solid rgba(249,168,212,0.22);
  box-shadow:0 20px 50px rgba(0,0,0,0.42),0 0 60px rgba(244,114,182,0.14);
  display:grid;
  place-items:center;
}
.art-glow{
  position:absolute;inset:-20%;pointer-events:none;
  background:radial-gradient(circle at 50% 52%,rgba(244,114,182,0.24) 0%,transparent 62%);
  animation:breathe 4s ease-in-out infinite;
}
@keyframes breathe{0%,100%{opacity:.7;transform:scale(.96)}50%{opacity:1;transform:scale(1.06)}}
.art-img{
  position:relative;z-index:1;
  width:100%;height:100%;display:block;object-fit:cover;
  border-radius:inherit;
  animation:float 4.8s ease-in-out infinite;
  user-select:none;-webkit-user-drag:none;
}
@keyframes float{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}
.sparkle{
  position:absolute;z-index:2;width:10px;height:10px;pointer-events:none;
  background:#ffe3f0;
  clip-path:polygon(50% 0%,62% 38%,100% 50%,62% 62%,50% 100%,38% 62%,0% 50%,38% 38%);
  filter:drop-shadow(0 0 6px #f472b6);
  animation:twinkle 2.8s ease-in-out infinite;
}
.sparkle.s1{top:14%;left:14%;width:11px;height:11px;animation-delay:0s}
.sparkle.s2{top:20%;right:12%;width:8px;height:8px;animation-delay:0.9s}
.sparkle.s3{bottom:16%;left:12%;width:7px;height:7px;animation-delay:1.6s}
@keyframes twinkle{0%,100%{opacity:.35;transform:scale(.8) rotate(0deg)}50%{opacity:1;transform:scale(1.15) rotate(12deg)}}

/* Content column */
.content{display:flex;flex-direction:column;gap:0;text-align:left}
.eyebrow{
  display:inline-flex;align-items:center;gap:6px;
  color:var(--accent-2);font-size:12px;font-weight:700;
  letter-spacing:0.06em;text-transform:uppercase;margin-bottom:10px;
}
h1{
  margin:0 0 12px;
  font-size:clamp(26px,3.6vw,34px);
  font-weight:800;line-height:1.12;letter-spacing:-0.025em;
}
.desc{
  margin:0 0 22px;color:var(--muted);font-size:15px;line-height:1.6;max-width:44ch;
}
.progress-card{
  padding:14px 16px;border-radius:16px;
  background:rgba(255,255,255,0.035);
  border:1px solid var(--ghost-border);
  margin-bottom:22px;
}
@media (prefers-color-scheme:light){
  .progress-card{background:rgba(165,77,128,0.045)}
}
.progress-meta{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  margin-bottom:9px;font-size:13px;font-variant-numeric:tabular-nums;
}
.progress-label{color:var(--text);font-weight:600}
.progress-secs{color:var(--accent);font-weight:700}
.bar{
  height:7px;width:100%;border-radius:999px;background:var(--track);overflow:hidden;
}
.bar-fill{
  height:100%;width:100%;border-radius:inherit;
  background:linear-gradient(90deg,var(--accent) 0%,var(--accent-2) 100%);
  box-shadow:0 0 14px rgba(244,114,182,0.5);
  transform-origin:left center;
  transition:transform .9s linear;
}
.actions{display:flex;flex-wrap:wrap;gap:10px}
.btn{
  display:inline-flex;align-items:center;justify-content:center;gap:8px;
  min-height:44px;padding:0 20px;border:0;border-radius:13px;
  font:inherit;font-size:14px;font-weight:700;text-decoration:none;cursor:pointer;
  transition:transform .12s ease,background-color .16s ease,box-shadow .16s ease,border-color .16s ease;
}
.btn:active{transform:scale(.97)}
.btn:focus-visible{outline:2px solid var(--accent-2);outline-offset:2px}
.btn-primary{
  background:linear-gradient(135deg,var(--accent) 0%,var(--accent-2) 100%);
  color:var(--accent-ink);
  box-shadow:0 8px 24px rgba(244,114,182,0.34);
}
.btn-primary:hover{box-shadow:0 10px 30px rgba(244,114,182,0.48);transform:translateY(-1px)}
.btn-primary:disabled{opacity:.65;cursor:wait;transform:none}
.btn-ghost{
  background:var(--ghost-bg);color:var(--text);border:1px solid var(--ghost-border);
}
.btn-ghost:hover{background:var(--ghost-hover);border-color:rgba(249,168,212,0.32)}
.mood-row{
  display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;
  padding:0 6px;color:var(--subtle);font-size:12px;
}
.mood-switch{
  display:inline-flex;align-items:center;gap:6px;
  color:var(--subtle);text-decoration:none;
}
.mood-btn{
  appearance:none;border:1px solid var(--ghost-border);background:var(--ghost-bg);
  color:var(--muted);border-radius:999px;padding:4px 10px;
  font:inherit;font-size:11.5px;font-weight:600;cursor:pointer;
  transition:background-color .14s,color .14s,border-color .14s;
}
.mood-btn:hover,.mood-btn.is-active{
  background:var(--pill-bg);border-color:var(--pill-border);color:var(--accent);
}
@media (max-width:720px){
  .card{grid-template-columns:1fr;gap:22px;padding:22px;border-radius:24px}
  .art-stage{max-width:250px;width:100%;margin:0 auto;border-radius:20px}
  .content{text-align:center;align-items:center}
  .desc{max-width:36ch}
  .progress-card{width:100%}
  .actions{width:100%;flex-direction:column}
  .btn{width:100%}
}
@media (prefers-reduced-motion:reduce){
  .petal,.dot,.art-glow,.art-img,.sparkle{animation:none}
  .bar-fill,.btn{transition:none}
}
</style>
</head>
<body>
<div class="petals" aria-hidden="true">
  <span class="petal"></span><span class="petal"></span><span class="petal"></span><span class="petal"></span><span class="petal"></span>
</div>
<div class="shell">
  <header class="topbar">
    <a class="brand" href="/"><img src="/assets/mewpocket.svg?v=2" alt=""><span>MewPocket</span></a>
    <span class="pill"><span class="dot" aria-hidden="true"></span><span>503 · Reconnecting</span></span>
  </header>

  <main class="card" role="status" aria-live="polite">
    <div class="art-stage">
      <div class="art-glow" aria-hidden="true"></div>
      <span class="sparkle s1" aria-hidden="true"></span>
      <span class="sparkle s2" aria-hidden="true"></span>
      <span class="sparkle s3" aria-hidden="true"></span>
      <img class="art-img" id="mewArt" src="${heroAsset}" alt="${heroAlt}" width="640" height="640">
    </div>

    <div class="content">
      <div class="eyebrow">Quick breather</div>
      <h1 id="headline">${initialMood === 'sleep' ? 'Mew is watching over your pocket' : 'Mew is plugging things back in'}</h1>
      <p class="desc" id="desc">${initialMood === 'sleep'
        ? 'The database is taking a little extra nap. Everything in your pocket is safe — we’ll wake you right up as soon as it’s back.'
        : 'Our database is taking a quick breather while we reconnect. Your files are safe and this page will reload automatically.'}</p>

      <div class="progress-card">
        <div class="progress-meta">
          <span class="progress-label" id="timerLabel">Auto-retrying shortly</span>
          <span class="progress-secs" id="secs">${retry}s</span>
        </div>
        <div class="bar" aria-hidden="true"><div class="bar-fill" id="barFill"></div></div>
      </div>

      <div class="actions">
        <button type="button" class="btn btn-primary" id="retryBtn">Try again now</button>
        <a class="btn btn-ghost" href="/status.html">System status</a>
      </div>
    </div>
  </main>

  <footer class="mood-row">
    <span>HTTP 503 · Service Unavailable</span>
    <div class="mood-switch" aria-label="Mascot mood">
      <button type="button" class="mood-btn${initialMood === 'reconnect' ? ' is-active' : ''}" data-mood="reconnect">Tinkering Mew</button>
      <button type="button" class="mood-btn${initialMood === 'sleep' ? ' is-active' : ''}" data-mood="sleep">Sleepy Mew</button>
    </div>
  </footer>
</div>

<script nonce="${nonce}">
(function(){
  var BASE=${retry};
  var KEY='mwp_503_attempt';
  var attempt=0;
  try{attempt=Math.min(4,Math.max(0,Number(sessionStorage.getItem(KEY)||'0')));}catch(e){}
  var steps=[BASE,Math.min(60,BASE+10),Math.min(60,BASE+25),60];
  var total=steps[Math.min(attempt,steps.length-1)];
  var left=total;
  var barFill=document.getElementById('barFill');
  var secs=document.getElementById('secs');
  var timerLabel=document.getElementById('timerLabel');
  var btn=document.getElementById('retryBtn');
  var art=document.getElementById('mewArt');
  var headline=document.getElementById('headline');
  var desc=document.getElementById('desc');
  var moodBtns=document.querySelectorAll('.mood-btn');

  function setMood(mood){
    var isSleep=mood==='sleep';
    if(art){
      art.src=isSleep?'/assets/mew-sleeping.webp?v=2':'/assets/mew-reconnecting.webp?v=2';
      art.alt=isSleep
        ?'Mew sleeping peacefully inside a plum stitched pocket surrounded by sakura petals'
        :'Mew wearing round glasses connecting two glowing star-shaped plugs inside a plum stitched pocket';
    }
    if(headline)headline.textContent=isSleep?'Mew is watching over your pocket':'Mew is plugging things back in';
    if(desc)desc.textContent=isSleep
      ?'The database is taking a little extra nap. Everything in your pocket is safe — we’ll wake you right up as soon as it’s back.'
      :'Our database is taking a quick breather while we reconnect. Your files are safe and this page will reload automatically.';
    for(var i=0;i<moodBtns.length;i++){
      moodBtns[i].classList.toggle('is-active',moodBtns[i].getAttribute('data-mood')===mood);
    }
  }
  if(attempt>=2)setMood('sleep');
  for(var i=0;i<moodBtns.length;i++){
    moodBtns[i].addEventListener('click',function(){setMood(this.getAttribute('data-mood'));});
  }

  function paint(){
    if(secs)secs.textContent=Math.max(0,left)+'s';
    if(barFill)barFill.style.transform='scaleX('+Math.max(0,left)/total+')';
  }
  function reload(manual){
    try{sessionStorage.setItem(KEY,String(manual?0:attempt+1));}catch(e){}
    if(timerLabel)timerLabel.textContent='Reconnecting now…';
    if(secs)secs.textContent='0s';
    if(barFill)barFill.style.transform='scaleX(0)';
    if(btn){btn.disabled=true;btn.textContent='Reconnecting…';}
    window.location.reload();
  }
  if(btn)btn.addEventListener('click',function(){reload(true);});
  paint();
  var iv=setInterval(function(){
    left-=1;
    paint();
    if(left<=0){clearInterval(iv);reload(false);}
  },1000);
})();
</script>
</body>
</html>`;
  return res.status(503).type('html').send(html);
}

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('request failed:', err);
  if (res.headersSent) return next(err);
  if (isDbUnavailable(err)) {
    return sendServiceUnavailable(req, res, { retryAfterSec: 15 });
  }
  res.status(500).type('text/plain; charset=utf-8').send('Something went wrong. Please try again.');
});

fs.mkdirSync(config.tmpDir, { recursive: true });

// Hourly sweep: delete the Discord message first, then the metadata row.
async function purgeExpired() {
  const rows = await db.expiredFiles();
  for (const row of rows) {
    try {
      await getStorage().remove(row);
      await db.deleteFileRows([row.name]);
      await mediaCache.invalidate(row.name, { purge: true, row }).catch(() => {});
      try { await storyboard.forget(row.name); } catch { /* best effort */ }
    } catch (err) {
      console.error('purge failed for', row.name, err);
    }
  }
}
// Only the hub purges expired files: a spoke holds one bot token and cannot
// delete messages belonging to the other bots.
if (!config.nodeMode) {
  setInterval(() => {
    purgeExpired().catch(err => console.error('purge sweep failed:', err));
  }, 60 * 60 * 1000).unref();
}

// Reclaim originals whose only unique content is the container. Runs after any
// conversion settles and on a timer, because the session that finished a remux
// may have died before it could delete the source (which is how a 711 MB .ts
// ended up sitting next to its own MP4).
if (!config.nodeMode) {
  const reclaimTick = async () => {
    if (reclaimState.running) return;
    const derivative = require('./src/derivative');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (!pool || !pool.enabled) return;
    reclaimState.running = true;
    try {
      const result = await require('./src/reclaim').sweep({ limit: 4, probe: derivative.probeMedia, pool });
      reclaimState.lastRun = Date.now();
      reclaimState.dropped += result.dropped;
      reclaimState.freedBytes += result.bytes;
      if (result.dropped) {
        console.log(`[reclaim] freed ${Math.round(result.bytes / 1048576)} MiB from ${result.dropped} file(s)`);
      }
    } catch (err) {
      console.warn('reclaim sweep failed:', err.message);
    } finally {
      reclaimState.running = false;
    }
  };
  setTimeout(() => { reclaimTick(); }, 180 * 1000).unref();
  setInterval(reclaimTick, 60 * 60 * 1000).unref();
}

// Warm seek-bar storyboards for recent videos that do not have one yet: files
// uploaded before eager warming existed, or ones whose local cache did not
// survive a runner restart. A trickle of background jobs (the storyboard queue
// caps concurrency itself), newest first, so a big library warms up without a
// burst of ffmpeg work or blocking a live request.
if (!config.nodeMode) {
  const STORYBOARD_SWEEP_EVERY_MS = 3 * 60 * 1000;
  const STORYBOARD_SWEEP_BATCH = 10;
  let storyboardSweeping = false;
  const storyboardSweep = async () => {
    if (storyboardSweeping) return;
    storyboardSweeping = true;
    try {
      if (!(await require('./src/derivative').hasFfmpeg())) return;
      await storyboard.runWarmSweep({ batch: STORYBOARD_SWEEP_BATCH, scan: 200 });
    } catch (err) {
      console.warn('storyboard warm sweep failed:', err.message);
    } finally {
      storyboardSweeping = false;
    }
  };
  const firstSweepMs = Number(process.env.STORYBOARD_SWEEP_DELAY_MS) > 0
    ? Number(process.env.STORYBOARD_SWEEP_DELAY_MS)
    : 40 * 1000;
  setTimeout(storyboardSweep, firstSweepMs).unref();
  setInterval(storyboardSweep, STORYBOARD_SWEEP_EVERY_MS).unref();

  // Clean up storyboard sheets whose video row is gone (deleted, expired, or
  // removed while this process was down). Local files are cheap to scan; the
  // durable bucket prefix listing is the slow part, so this runs rarely.
  const STORYBOARD_PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
  let storyboardPruning = false;
  const storyboardPrune = async () => {
    if (storyboardPruning) return;
    storyboardPruning = true;
    try {
      await storyboard.pruneOrphans({ limit: 25 });
    } catch (err) {
      console.warn('storyboard prune sweep failed:', err.message);
    } finally {
      storyboardPruning = false;
    }
  };
  const firstPruneMs = Number(process.env.STORYBOARD_PRUNE_DELAY_MS) > 0
    ? Number(process.env.STORYBOARD_PRUNE_DELAY_MS)
    : 90 * 1000;
  setTimeout(storyboardPrune, firstPruneMs).unref();
  setInterval(storyboardPrune, STORYBOARD_PRUNE_EVERY_MS).unref();
}

// Recover conversions that a previous session left unfinished. The durable queue
// knows which ones nobody holds any more (a cancelled run, a killed runner), so
// this needs no signal handling and no shutdown step: whatever was in flight is
// simply free again, with its finished segments still in storage.
// Recover and drain conversion_jobs across hub AND spokes (claimConversion()
// uses an atomic conditional PATCH so two nodes can never claim the same job).
// Spokes skip claiming while running an active Vault transfer so downloads win.
const enableConversionSweep = !config.nodeMode || Number(process.env.DERIVATIVE_CONCURRENCY) > 0;
if (enableConversionSweep) {
  let resuming = false;
  const resumeTick = async () => {
    if (resuming) return;
    if (config.derivativeOffload) return;
    if (config.nodeMode) {
      try {
        const vs = require('./src/vault/worker').getVaultWorkerStats();
        if (vs && vs.active > 0) return;
      } catch { /* ignore */ }
    }
    resuming = true;
    try {
      await require('./src/derivative').resumePending(config.nodeMode ? 1 : 5);
    } catch (err) {
      console.warn('conversion resume sweep failed:', err.message);
    } finally {
      resuming = false;
    }
  };
  const sweepMs = config.nodeMode ? 60 * 1000 : 2 * 60 * 1000;
  setTimeout(() => { resumeTick(); }, 20 * 1000).unref();
  setInterval(resumeTick, sweepMs).unref();

  // Hub-only periodic scan for HF/Vault videos with preview_status IS NULL
  // that aren't already in conversion_jobs.
  if (!config.nodeMode) {
    let sweeping = false;
    const scanUnconvertedTick = async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        await require('./src/derivative').sweepUnconvertedVideos(30);
      } catch (err) {
        console.warn('unconverted video sweep failed:', err.message);
      } finally {
        sweeping = false;
      }
    };
    setTimeout(() => { scanUnconvertedTick(); }, 90 * 1000).unref();
    setInterval(scanUnconvertedTick, 10 * 60 * 1000).unref();

    // Hub-only idle migrator: moves previously-converted HF videos
    // (preview_status = 'ready') to Discord HLS one at a time inside the
    // existing hub runner — zero extra GitHub Actions workflows or queue slots.
    if (process.env.DISCORD_HLS_MIGRATE !== '0') {
      const migrateConcurrency = Math.max(1, Math.min(3, Number(process.env.DISCORD_HLS_MIGRATE_CONCURRENCY) || 2));
      let activeMigrations = 0;
      const spawnOneMigration = () => {
        if (activeMigrations >= migrateConcurrency) return;
        const scriptPath = path.join(__dirname, 'scripts', 'migrate-hf-to-discord-hls.js');
        if (!fs.existsSync(scriptPath)) return;
        activeMigrations += 1;
        const { spawn } = require('child_process');
        const child = spawn(process.execPath, [scriptPath, '--limit', '1', '--drop-hf'], {
          stdio: 'inherit',
          env: process.env,
        });
        child.on('error', err => {
          console.warn('[discord-hls-migrate] spawn failed:', err.message);
          activeMigrations = Math.max(0, activeMigrations - 1);
        });
        child.on('close', code => {
          if (code && code !== 0) console.warn(`[discord-hls-migrate] exited ${code}`);
          activeMigrations = Math.max(0, activeMigrations - 1);
        });
      };
      const migrateTick = () => {
        while (activeMigrations < migrateConcurrency) spawnOneMigration();
      };
      setTimeout(migrateTick, 60 * 1000).unref();
      setInterval(migrateTick, 2 * 60 * 1000).unref();
    }

    // Hub-only HF orphan garbage collector: runs aggressively every 15 min with
    // a 2h grace period to keep Hugging Face storage free, deleting only objects
    // unreferenced by files, transfers, or active jobs (backups always protected).
    if (process.env.HF_ORPHAN_GC !== '0') {
      let gcRunning = false;
      const gcTick = () => {
        if (gcRunning) return;
        const scriptPath = path.join(__dirname, 'scripts', 'hf-orphan-gc.js');
        if (!fs.existsSync(scriptPath)) return;
        gcRunning = true;
        const { spawn } = require('child_process');
        const child = spawn(process.execPath, [scriptPath, '--apply', '--limit', '200', '--grace-hours', '2'], {
          stdio: 'inherit',
          env: process.env,
        });
        child.on('error', err => {
          console.warn('[orphan-gc] spawn failed:', err.message);
          gcRunning = false;
        });
        child.on('close', code => {
          if (code && code !== 0) console.warn(`[orphan-gc] exited ${code}`);
          gcRunning = false;
        });
      };
      setTimeout(gcTick, 240 * 1000).unref();
      setInterval(gcTick, 15 * 60 * 1000).unref();
    }

    // Proactive Discord CDN URL refresher: refreshes expiring attachment URLs
    // (<= 4h remaining) every 30 min so seeking stays instant 24/7.
    if (process.env.DISCORD_URL_REFRESH !== '0') {
      let refreshing = false;
      const refreshTick = async () => {
        if (refreshing) return;
        refreshing = true;
        try {
          await require('./src/discordUrlRefresher').refreshExpiringUrls({
            storage: getStorage(),
            batchSize: 25,
          });
        } catch (err) {
          console.warn('[discord-url-refresh] failed:', err.message);
        } finally {
          refreshing = false;
        }
      };
      setTimeout(refreshTick, 5 * 60 * 1000).unref();
      setInterval(refreshTick, 30 * 60 * 1000).unref();
    }
  }

// Internal signed source resolver for spoke subtitle workers (supports private/vault files).
if (!config.nodeMode) {
  app.get('/api/internal/subtitle-media/:name', async (req, res) => {
    const secret = process.env.NODE_UPLOAD_SECRET;
    if (!secret || !util.safeEqual(req.get('X-Catbox-Secret'), secret)) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }
    try {
      const row = await db.getFile(String(req.params.name || ''));
      if (!row) return res.status(404).json({ error: 'Not found.' });
      const resolved = await getStorage().resolveRequest(row, { method: 'GET' });
      if (!resolved || !resolved.url) return res.status(404).json({ error: 'Source unavailable.' });
      return res.json({ url: String(resolved.url), headers: resolved.headers || null });
    } catch (err) {
      return res.status(502).json({ error: String(err.message || 'Resolve failed').slice(0, 200) });
    }
  });
}

  // Parallel subtitle worker across hub + all spokes: each node claims a
  // different queued job atomically via claimNextSubtitleJob(workerId).
  if (process.env.SUBTITLE_WORKER !== '0') {
    let subRunning = false;
    let subLoggedDiag = false;
    const workerId = String(process.env.NODE_ID || `${config.nodeMode ? 'spoke' : 'hub'}-${require('os').hostname()}-${process.pid}`);
    const resolveSubtitleInput = async (fileName) => {
      const row = await db.getFile(fileName);
      if (!row) return null;
      const rends = (() => {
        try {
          const p = typeof row.preview_renditions === 'string' ? JSON.parse(row.preview_renditions) : row.preview_renditions;
          return Array.isArray(p) ? p : [];
        } catch { return []; }
      })();
      const hubBase = !config.nodeMode
        ? `http://127.0.0.1:${config.port || process.env.PORT || 3000}`
        : String(config.controlPlaneUrl || config.baseUrl || `http://127.0.0.1:${config.port || process.env.PORT || 3000}`).replace(/\/+$/, '');
      const discordR = rends
        .filter(r => r && r.hls && r.hls.provider === 'discord' && Number(r.height) > 0)
        .sort((a, b) => Number(a.height) - Number(b.height))[0];
      if (discordR && (row.album_shared || !row.vault_item_id)) {
        return {
          url: `${hubBase}/api/hls/${encodeURIComponent(fileName)}/discord/${Number(discordR.height)}.m3u8`,
          headers: null,
        };
      }
      try {
        const resolved = await getStorage().resolveRequest(row, { method: 'GET' });
        if (resolved && resolved.url) {
          return { url: String(resolved.url), headers: resolved.headers || null };
        }
      } catch (err) {
        if (!config.nodeMode) throw err;
      }
      // Spokes do not carry HF_ACCOUNTS credentials; ask the hub for a signed
      // source URL (supports private and vault videos without making them public).
      if (config.nodeMode && hubBase) {
        const nodeSecret = process.env.NODE_UPLOAD_SECRET;
        if (nodeSecret) {
          try {
            const r = await fetch(`${hubBase}/api/internal/subtitle-media/${encodeURIComponent(fileName)}`, {
              headers: { 'X-Catbox-Secret': nodeSecret },
              signal: AbortSignal.timeout(15_000),
            });
            if (r.ok) {
              const info = await r.json();
              if (info && info.url) return { url: String(info.url), headers: info.headers || null };
            }
          } catch { /* fall through to public stream URL */ }
        }
        if (!row.vault_item_id) {
          return {
            url: `${hubBase}/files/${encodeURIComponent(fileName)}?stream=1`,
            headers: null,
          };
        }
      }
      return null;
    };
    const subTick = async () => {
      if (subRunning) return;
      const subWorker = require('./src/subtitles/worker');
      if (!subLoggedDiag) {
        subLoggedDiag = true;
        try {
          const diag = await subWorker.getAsrDiagnostics();
          console.log(`[subtitle-worker] node=${workerId} enabled=${diag.enabled} ffmpeg=${diag.ffmpeg} whisper=${diag.whisper} tinyasr=${diag.tinyasr} model=${diag.model} task=${diag.task}`);
        } catch (err) {
          console.warn(`[subtitle-worker] node=${workerId} diagnostics failed: ${err.message}`);
        }
      }
      if (!(await subWorker.hasAsrEngine())) return;
      subRunning = true;
      let ranJob = false;
      try {
        const out = await subWorker.runNextQueuedJob({
          workerId,
          resolveInputPath: resolveSubtitleInput,
        });
        if (out) {
          ranJob = true;
          console.log(`[subtitle-worker] node=${workerId} job=${out.jobId} file=${out.fileName || '?'} status=${out.status}${out.error ? ` err=${out.error}` : ''}`);
        }
      } catch (err) {
        console.warn('[subtitle-worker] tick failed:', err.message);
      } finally {
        subRunning = false;
      }
      // Drain queue without sleeping 60s when a job just finished.
      if (ranJob) setTimeout(subTick, 2000).unref();
    };
    setTimeout(subTick, 30 * 1000).unref();
    setInterval(subTick, 30 * 1000).unref();
  }
}

if (require.main === module) {
  process.on('unhandledRejection', (reason) => {
    const msg = reason && reason.message ? reason.message : String(reason);
    const name = reason && reason.name ? reason.name : '';
    if (name === 'AbortError' || name === 'TimeoutError' || /aborted/i.test(msg)) {
      console.warn('[runtime] ignored transient AbortError rejection:', msg);
      return;
    }
    console.error('[runtime] unhandled rejection:', reason);
  });
  db.getDb();

  // A spoke owns one bot and nothing else. It must not run the job runner,
  // metadata mirror or admin console: all three assume a single writer.
  nodeRouting.startHeartbeat(() => ({ active: activeUploads }));

  if (!config.nodeMode) {
    // Supabase can come back empty after its host restarts. Restore the
    // Discord-backed metadata mirror before the job runner starts, so workers
    // never race a half-restored table.
    metadataMirror.start()
      .catch(err => console.error('metadata mirror failed to start:', err))
      .finally(() => {
        jobs.start().catch(err => console.error('job runner failed to start:', err));
      });

    // A runner that dies without a graceful shutdown leaves status='up' in the
    // registry forever. Reap rows whose heartbeat has gone stale so the hub
    // stops routing uploads to a tunnel that no longer exists.
    const reapStaleNodes = async () => {
      try {
        const now = Date.now();
        for (const node of await db.listNodes()) {
          if (node.node_id === 'local' || node.status === 'down') continue;
          if (now - (Number(node.last_heartbeat) || 0) <= config.nodeStaleAfterMs) continue;
          await db.upsertNode({
            nodeId: node.node_id,
            hostname: node.hostname,
            webUrl: node.web_url,
            status: 'down',
            draining: true,
            pending: 0,
            active: 0,
            stagedBytes: 0,
            stagedFiles: 0,
          });
          console.log(`[hub] reaped stale node ${node.node_id}`);
        }
      } catch (err) {
        console.warn('[hub] stale-node sweep failed:', err.message);
      }
    };
    setInterval(reapStaleNodes, config.nodeHeartbeatMs).unref();

    // Expire temporary files immediately at boot instead of waiting for the
    // first hourly tick (restarts used to leave dead links' bytes behind
    // until the next tick).
    purgeExpired().catch(err => console.error('initial purge sweep failed:', err));

    // Large-upload capacity is our own accounting: seed it from metadata rows
    // and reconcile periodically, then reclaim abandoned reservations hourly.
    const hfPool = typeof getStorage().hfPool === 'function' ? getStorage().hfPool() : null;
    if (hfPool) {
      hfPool.refreshUsage().catch(err => console.warn('[hf] initial usage refresh failed:', err.message));
      setInterval(() => {
        hfPool.refreshUsage().catch(err => console.warn('[hf] usage refresh failed:', err.message));
      }, 6 * 60 * 60 * 1000).unref();
      hfUpload.startSweeper(hfPool);
      console.log(`[hf] large uploads enabled with ${hfPool.accounts.length} account(s)`);
    }
  }

  let vaultWorker = null;
  if (process.env.VAULT_ENABLED === '1') {
    const vaultSecret = process.env.VAULT_URL_SECRET || '';
    if (process.env.NODE_ENV === 'production' && Buffer.byteLength(vaultSecret, 'utf8') < 32) {
      console.error('[vault] VAULT_URL_SECRET must be at least 32 bytes in production; refusing to start.');
      process.exit(1);
    }
    if (process.env.VAULT_WORKER_ENABLED === '1') {
      const vaultStorage = getStorage();
      const vaultHf = vaultStorage && (vaultStorage.hf || (typeof vaultStorage.hfPool === 'function' ? vaultStorage.hfPool() : null));
      if (!vaultHf || typeof vaultHf.createMultipart !== 'function') {
        console.error('[vault] worker not started: private storage is not configured.');
      } else {
        vaultWorker = require('./src/vault/worker').startVaultWorker({});
      }
    }
  }

  if (process.env.HF_BACKUP_ENABLED === '1') {
    try {
      require('./src/backup/scheduler').startBackupScheduler({});
    } catch (err) {
      console.warn('[hf-backup] failed to start scheduler:', err && err.message);
    }
  }

  const server = app.listen(config.port, () => {
    console.log(`File sharing service listening on http://localhost:${config.port}${config.nodeMode ? ' (spoke)' : ' (hub)'}`);
    if (!config.nodeMode) {
      uptimeMonitor.start({
        dataDir: config.dataDir,
        dbBackend: db.backend,
        getStorageHealth: () => {
          const st = hfUpload.status ? hfUpload.status() : null;
          const accts = (st && Array.isArray(st.accounts)) ? st.accounts : [];
          return { total: accts.length, healthy: accts.filter(a => a && a.healthy).length };
        },
        getFleetHealth: async () => {
          if (typeof db.listNodes !== 'function') return { total: 0, up: 0 };
          const nodes = await db.listNodes();
          const list = Array.isArray(nodes) ? nodes : [];
          return { total: list.length, up: list.filter(n => n && n.status === 'up').length };
        },
      });
      storyboardHlsBackfill.start();
      if (process.env.DISCORD_STORYBOARDS !== '0') {
        storyboardDiscord.warmAllMetas()
          .then(n => { if (n > 0) console.log(`[storyboard] pre-warmed ${n} storyboard metadata entries`); })
          .catch(() => {});
      }
    }
  });
  // Never let a half-sent body hold a connection indefinitely. The browser
  // watchdog reports a stalled transfer long before this ceiling is reached.
  server.headersTimeout = 60_000;
  server.requestTimeout = config.uploadRecovery.bodyTimeoutMs;

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    uptimeMonitor.stop();
    storyboardHlsBackfill.stop();
    console.log(`Received ${signal}; shutting down.`);
    const finish = () => {
      if (vaultWorker) {
        const w = vaultWorker;
        vaultWorker = null;
        w.stop().catch(() => {}).finally(() => {
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 5000).unref();
        });
        return;
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    };
    if (config.nodeMode) return finish();
    console.log('Persisting final metadata snapshot.');
    metadataMirror.flush().finally(() => {
      metadataMirror.stop();
      finish();
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { app };

/* Litterbox upload handler (server-side). */
async function litterboxUpload(req, res) {
  const send = (status, body) => res.status(status).type('text/plain; charset=utf-8').send(body);
  let timeRaw = req.body.time;
  if (Array.isArray(timeRaw)) timeRaw = timeRaw[timeRaw.length - 1];
  const timeKey = String(timeRaw || '24h');
  const ttl = config.litterboxTimes[timeKey];
  if (!ttl) return send(400, 'That expiry is not valid. Use 1h, 12h, 24h or 72h.');
  if (!req.file && req.body.reqtype === 'urlupload') return litterboxUrlUpload(req, res, ttl);
  if (!req.file) return send(400, 'No file was supplied.');
  const file = req.file;
  if (util.isBlockedUpload(file.originalname, file.mimetype)) {
    fs.unlink(file.path, () => {});
    return send(403, "That file type isn't allowed here.");
  }
  if (file.size > config.maxFileSize) {
    fs.unlink(file.path, () => {});
    return send(413, util.limitMessage());
  }
  try {
    const name = await api.commitUpload(
      { ownerHash: null }, file.path, file.originalname, file.mimetype, file.size, Date.now() + ttl
    );
    return send(200, publicUrl(req, `/files/${name}`));
  } catch (err) {
    console.error('temporary upload failed:', err);
    fs.unlink(file.path, () => {});
    return send(500, 'Something went wrong storing that file.');
  }
}

async function litterboxUrlUpload(req, res, ttl) {
  const send = (status, body) => res.status(status).type('text/plain; charset=utf-8').send(body);
  let parsed;
  try { parsed = new URL(String(req.body.url || '').trim()); } catch { return send(400, 'That does not look like an http(s) URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) return send(400, 'That does not look like an http(s) URL.');
  // Same SSRF discipline as the home URL upload: validate the host and
  // re-validate every redirect hop, so a public URL cannot bounce the
  // fetcher into internal addresses.
  let target = parsed;
  let response;
  try {
    for (let hop = 0; hop <= 5; hop++) {
      target = await api.assertPublicUrl(target);
      response = await fetch(target, {
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        headers: { 'user-agent': 'FileSharingService/1.0' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) break;
        target = new URL(location, target);
        continue;
      }
      break;
    }
  } catch (err) {
    if (err && (err.message === 'blocked-host' || err.message === 'blocked-scheme')) {
      return send(400, 'That URL points somewhere this service cannot fetch from.');
    }
    return send(412, 'Could not reach that URL.');
  }
  if (!response || !response.ok || !response.body) return send(412, 'Could not download that file.');
  if (Number(response.headers.get('content-length') || 0) > config.maxFileSize) return send(413, util.limitMessage());
  const mime = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  const candidate = match ? decodeURIComponent(match[1]) : path.basename(new URL(response.url).pathname);
  const originalName = util.sanitizeOriginalName(candidate) || `file.${util.extForMime(mime)}`;
  if (util.isBlockedUpload(originalName, mime)) return send(403, "That file type isn't allowed here.");
  const tmpPath = path.join(config.tmpDir, `url_${crypto.randomBytes(12).toString('hex')}`);
  const out = fs.createWriteStream(tmpPath);
  let size = 0;
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > config.maxFileSize) { reader.cancel(); throw new Error('too-big'); }
      if (!out.write(Buffer.from(value))) await new Promise(resolve => out.once('drain', resolve));
    }
    await new Promise((resolve, reject) => out.end(error => error ? reject(error) : resolve()));
  } catch (error) {
    out.destroy(); fs.unlink(tmpPath, () => {});
    return send(error.message === 'too-big' ? 413 : 412, error.message === 'too-big' ? util.limitMessage() : 'Could not download that file.');
  }
  if (!size) { fs.unlink(tmpPath, () => {}); return send(412, 'That URL returned nothing.'); }
  try {
    const name = await api.commitUpload({ ownerHash: null }, tmpPath, originalName, mime, size, Date.now() + ttl);
    return send(200, publicUrl(req, `/files/${name}`));
  } catch (error) {
    fs.unlink(tmpPath, () => {});
    console.error('temporary URL upload failed:', error);
    return send(500, 'Something went wrong storing that file.');
  }
}
