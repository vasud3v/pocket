'use strict';

// Large-file uploads via an S3-compatible bucket (Hugging Face Storage Buckets).
//
// The browser uploads parts directly to the bucket with presigned URLs, so no
// large body ever passes through this server, Cloudflare's 100 MB request cap,
// or the ephemeral runner. This module only:
//   1. authorises the upload (account required above MAX_FILE_SIZE),
//   2. creates the multipart upload and signs part URLs,
//   3. validates and completes it,
//   4. writes the metadata row that /files/:name serves from.
//
// The capability token is stateless (HMAC-signed), so a server restart between
// "init" and "complete" does not lose the upload.

const crypto = require('crypto');
const express = require('express');
const { config, publicUrl } = require('./config');
const db = require('./dbAdapter');
const { getStorage } = require('./storage');
const mediaCache = require('./mediaCache');
const edgeWarm = require('./edgeWarm');
const { HfError, randomObjectKey } = require('./storage/hf');
const derivative = require('./derivative');
const { derivativePlan, enqueueDerive } = derivative;
const {
  humanSize, extOf, extForMime, sanitizeOriginalName, isBlockedUpload,
} = require('./util');

const TOKEN_KIND = 'hfu';
const SESSION_SECRET = process.env.NODE_UPLOAD_SECRET
  ? Buffer.from(process.env.NODE_UPLOAD_SECRET)
  : crypto.randomBytes(32);

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function unpack(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const index = token.lastIndexOf('.');
  const body = token.slice(0, index);
  const mac = token.slice(index + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || payload.t !== TOKEN_KIND) return null;
    if (!Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
    if (!/^[a-f0-9]{24,64}$/.test(String(payload.sid || ''))) return null;
    if (!payload.k || !payload.u || !payload.i) return null;
    return payload;
  } catch {
    return null;
  }
}

function text(res, status, body) {
  return res.status(status).type('text/plain; charset=utf-8').send(String(body));
}

function limitMessage(maxBytes = config.large.maxObjectSize) {
  return `That file is larger than your ${humanSize(maxBytes)} limit.`;
}

// Empty/expired rows from a previous attempt must not block a fresh retry.
function isRetryableCompletion(err) {
  return err instanceof HfError && (
    err.code === 'NoSuchUpload'
    || err.code === 'InvalidPart'
    || err.code === 'InvalidPartOrder'
    || err.status === 0
  );
}

// Delete the stored original once a lossless remux made it redundant.
// Metadata first: if the object delete fails, the row still points callers at
// the preview, so nothing 404s. A failure is logged, never thrown — the file
// keeps working either way, we just pay for the duplicate.
async function dropRedundantOriginal(pool, name, objectKey, accountId = null) {
  // The SQLite adapter returns the row directly and the Supabase one returns a
  // promise, so wrap before awaiting: calling .catch on a plain row throws.
  const row = await Promise.resolve().then(() => db.getFile(name)).catch(() => null);
  if (!row) return { dropped: false, bytesFreed: 0 };
  await db.setFilePreview(name, { originalDropped: true });
  originalsDropped += 1;
  const bytes = Number(row.size) || 0;
  try {
    // The caller knows which bucket it just wrote to; the row is only a
    // fallback in case it was written by another session.
    await pool.removeObject(accountId || row.account_id, objectKey, bytes);
    redundantBytesFreed += bytes;
    console.log(`[derivative] ${name} original dropped (${Math.round(bytes / 1024)} KiB freed)`);
    return { dropped: true, bytesFreed: bytes };
  } catch (err) {
    console.warn(`[derivative] ${name} original could not be removed: ${err.message}`);
    return { dropped: true, bytesFreed: 0, error: err.message };
  }
}

// Storage economy: duplicates removed rather than kept. Only counts what this
// process actually freed, so a restart resets it — it is a live signal, not a
// lifetime total.
let originalsDropped = 0;
let redundantBytesFreed = 0;
function storageEconomy() {
  return { originalsDropped, bytesFreed: redundantBytesFreed };
}

function register(app) {
  const pool = getStorage().hfPool();
  if (!pool || !pool.enabled) return;

  // Prove the buckets answer before any upload is routed to them: a revoked
  // token then shows up as "large uploads unavailable" instead of a 500 after
  // the user has already picked a 1 GB file. Best effort and non-blocking.
  Promise.resolve()
    .then(() => pool.probe())
    .then(results => {
      const bad = results.filter(r => !r.ok);
      if (bad.length) {
        console.warn(`[hf] ${bad.length}/${results.length} bucket(s) not answering: ${bad.map(b => `${b.id} (${b.error})`).join(', ')}`);
      }
    })
    .catch(() => {});
  Promise.resolve().then(() => pool.refreshUsage()).catch(() => {});
  const jsonBody = express.json({ limit: '128kb' });

  // Background derivative transcode (.mov -> MP4, HEIC -> JPG). Fire-and-forget:
  // the upload response never waits on ffmpeg, and failures only mark the row.
  function queueDerivative(account, key, name, mime, originalName, size, expiresAt, knownPlan = null) {
    const plan = knownPlan || derivativePlan({ mime, originalName, size, expiresAt });
    if (!plan) return false;
    enqueueDerive({
      account, key, name, plan, size,
      // Segment work (resumableEncode) deletes its finished parts once the
      // concatenated file exists; fetching them back uses the default path.
      removeObject: async entry => {
        if (!entry || !entry.key) return;
        try { await pool.removeObject(account.id, entry.key, Number(entry.size) || 0); } catch { /* best-effort */ }
      },
      // A file deleted/expired while its derivative was rendering must not
      // leave an orphan object behind.
      stillExists: async () => {
        try { return Boolean(await db.getFile(name)); } catch { return false; }
      },
      onReady: async ({ previewKey, previewMime, previewUrl, previewSize, renditions, dropOriginal, mode }) => {
        try {
          await db.setFilePreview(name, { previewKey, previewMime, previewUrl, previewSize, previewRenditions: renditions, status: 'ready' });
          // The serving cache still holds the pre-derivative row: drop it so
          // the player picks up the new renditions on the next request.
          await mediaCache.invalidate(name);
          // A pure container rewrite left two copies of the same streams. Keep
          // the one that plays. The row is marked first so ?original=1 already
          // falls back to the preview if the delete below fails.
          if (dropOriginal && mode !== 'adopted') {
            await dropRedundantOriginal(pool, name, key, account.id);
          }
          // The version (and therefore every URL) changed: warm the new ones.
          edgeWarm.warmByName(name, () => db.getFile(name)).catch(() => {});
          // Pre-render the seek-bar storyboard while the file is fresh, so the
          // first hover never waits on a cold render.
          try { require('./storyboard').warm(name).catch(() => {}); } catch { /* optional */ }
        } catch (err) {
          console.error('derivative save failed:', err);
        }
      },
      // The inspector found nothing to fix (already faststart and small enough
      // to stream). Mark it terminal so the boot sweep does not retry it.
      onSkip: async () => {
        try {
          await db.setFilePreview(name, { status: 'skipped' });
          await mediaCache.invalidate(name);
          // An already-streamable video skips conversion, but still wants a
          // pre-rendered seek-bar storyboard before the first hover.
          try { require('./storyboard').warm(name).catch(() => {}); } catch { /* optional */ }
        } catch { /* best-effort */ }
      },
      onFail: async () => {
        try {
          await db.setFilePreview(name, { status: 'failed' });
          await mediaCache.invalidate(name);
        } catch { /* best-effort */ }
      },
    });
    return true;
  }

  // The durable queue asks this module to rebuild a job for a file row it found
  // unfinished (a session that died mid-encode).
  derivative.registerQueuer((file, row) => {
    if (!file || file.storage !== 'hf' || !file.account_id) return false;
    const account = pool.get(file.account_id);
    if (!account) return false;
    // A checkpoint means the job was already segmented: keep the plan it used.
    let rawPlan = row && row.plan;
    for (let i = 0; i < 10 && typeof rawPlan === 'string'; i++) {
      try { rawPlan = JSON.parse(rawPlan); } catch { rawPlan = null; break; }
    }
    const plan = (rawPlan && typeof rawPlan === 'object' && rawPlan.kind) ? rawPlan : derivativePlan({
      mime: file.mime,
      originalName: file.original_name,
      size: file.size,
      expiresAt: file.expires_at || null,
    });
    if (!plan) return false;
    return queueDerivative(account, file.object_key, file.name, file.mime, file.original_name, file.size, file.expires_at, plan);
  });

  // Re-queue derivatives that were pending when a previous session ended
  // mid-job (the runner is ephemeral, so in-memory queues do not survive).
  // Rows that can no longer be queued (account retired, file expired) are
  // marked failed so they do not reappear on every boot.
  if (typeof db.findFilesByPreviewStatus === 'function') {
    (async () => {
      try {
        const stuck = await db.findFilesByPreviewStatus('pending', 10);
        for (const row of stuck || []) {
          // The original may already be gone (a remux made it redundant and the
          // delete landed, but the status write did not). Nothing to convert.
          if (row.original_dropped) {
            try { await db.setFilePreview(row.name, { status: 'skipped' }); } catch { /* best-effort */ }
            continue;
          }
          const account = pool.get(row.account_id);
          const queued = account
            ? queueDerivative(account, row.object_key, row.name, row.mime, row.original_name, row.size, row.expires_at)
            : false;
          if (!queued) {
            try { await db.setFilePreview(row.name, { status: 'failed' }); } catch { /* best-effort */ }
          }
        }
      } catch { /* sweep is best-effort */ }
    })();
  }

  function authorize(req, res) {
    const token = req.get('X-Upload-Token')
      || (req.body && req.body.token)
      || (req.query && req.query.token);
    const payload = unpack(token);
    if (!payload || payload.sid !== req.params.sid) {
      text(res, 401, 'This upload session is invalid or has expired. Please start again.');
      return null;
    }
    const account = pool.get(payload.i);
    if (!account) {
      text(res, 410, 'The storage account for this upload is no longer configured. Please start again.');
      return null;
    }
    return { payload, account };
  }

  // Resolve a real account. The account gate is the single biggest abuse
  // control on this path, so a made-up userhash is not accepted.
  async function ownerOf(req) {
    const hash = (req.user && req.user.userhash)
      || (req.body && typeof req.body.userhash === 'string' ? req.body.userhash : null);
    if (!hash) return { problem: text401() };
    let user = null;
    try { user = await db.findUserByHash(hash); } catch { user = null; }
    if (!user) return { problem: text401() };
    return { ownerHash: String(user.userhash || hash) };
  }

  function text401() {
    return {
      status: 401,
      message: 'Files larger than '
        + `${humanSize(config.large.requireAccountAbove)} need an account. `
        + 'Sign in and try again.',
    };
  }

  function sendProblem(res, problem) {
    return text(res, problem.status, problem.message);
  }

  /* -------------------------------- init -------------------------------- */

  app.post('/api/hf/uploads', jsonBody, async (req, res, next) => {
    try {
      const body = req.body || {};
      const size = Number(body.size);
      if (!Number.isFinite(size) || size <= 0) return text(res, 400, 'That file is empty.');
      if (!pool.isAvailable()) {
        // Every bucket is out (dead credentials, full, or cooling down): say so
        // plainly instead of accepting parts that will fail at completion.
        return text(res, 503, 'Large-file storage is temporarily unavailable. Please upload a file under 20 MB or try again shortly.');
      }

      const originalName = sanitizeOriginalName(String(body.originalName || ''));
      if (!originalName) return text(res, 400, 'A file name is required.');
      const mime = String(body.mime || 'application/octet-stream').slice(0, 120);
      if (isBlockedUpload(originalName, mime)) {
        return text(res, 403, "That file type isn't allowed here.");
      }
      if (body.time && !config.litterboxTimes[String(body.time)]) {
        return text(res, 400, 'That expiry is not valid. Use 1h, 12h, 24h or 72h.');
      }

      // Which bucket policy should hold these bytes? Omitted -> the server's
      // default. Requested -> it must be one the configured buckets can honour,
      // otherwise a "private" upload could land in a public bucket.
      const requestedVisibility = body.visibility == null
        ? null
        : String(body.visibility).toLowerCase();
      if (requestedVisibility && !config.large.visibilityOptions.includes(requestedVisibility)) {
        return text(res, 400, `That storage type is not available here. Choose ${config.large.visibilityOptions.join(' or ')}.`);
      }

      const owner = await ownerOf(req);
      if (owner.problem) return sendProblem(res, owner.problem);
      const ownerHash = owner.ownerHash;
      const { resolveUserMaxUploadBytes } = require('./vault/plans');
      const { maxBytes: userMaxUpload } = await resolveUserMaxUploadBytes(db, ownerHash, config.large.maxObjectSize);
      if (size > userMaxUpload) return text(res, 413, limitMessage(userMaxUpload));

      const ext = extOf(originalName) || extForMime(mime);
      const key = randomObjectKey(ext);
      let created;
      try {
        created = await pool.createMultipart(key, { size, mime, visibility: requestedVisibility });
      } catch (err) {
        if (err instanceof HfError && err.status === 507) {
          if (requestedVisibility) {
            return text(res, 507, `No ${requestedVisibility} storage has room for that file right now. Try the other storage type or a smaller file.`);
          }
          return text(res, 507, 'All large-file storage is full right now. Please try again later or upload a smaller file.');
        }
        throw err;
      }
      const { account, uploadId } = created;

      const now = Date.now();
      const expiresAt = body.time && config.litterboxTimes[String(body.time)]
        ? now + config.litterboxTimes[String(body.time)]
        : null;
      const partSize = config.large.partSize;
      const payload = {
        t: TOKEN_KIND,
        sid: crypto.randomBytes(16).toString('hex'),
        i: account.id,
        k: key,
        u: uploadId,
        s: size,
        p: partSize,
        n: originalName,
        m: mime,
        o: ownerHash,
        x: expiresAt,
        exp: now + config.large.sessionTtlMs,
      };
      pool.reserve(key, account.id, size, ownerHash);

      const partCount = Math.max(1, Math.ceil(size / partSize));
      const parts = [];
      for (let n = 1; n <= partCount; n++) {
        parts.push({
          number: n,
          // Keep a small margin under the session lifetime so a part URL never
          // outlives the capability that produced it.
          url: account.presignPart(key, uploadId, n, {
            expires: Math.min(config.large.presignTtlSeconds, 6 * 60 * 60),
          }),
        });
      }

      res.status(201).json({
        uploadId: payload.sid,
        token: sign(payload),
        size,
        partSize,
        partCount,
        parts,
        expiresAt: payload.exp,
        // Where these bytes actually land, so the UI can say so.
        storage: 'hf',
        visibility: String(account.visibility || config.large.defaultVisibility),
      });
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------------- status ------------------------------- */

  app.get('/api/hf/uploads/:sid', async (req, res, next) => {
    try {
      const auth = authorize(req, res);
      if (!auth) return;
      const { payload, account } = auth;

      // A completed upload whose response was lost should still return the URL.
      try {
        const row = await db.findFileByObjectKey(payload.k);
        if (row && row.name) {
          return res.json({
            uploadId: payload.sid,
            complete: true,
            received: payload.s,
            size: payload.s,
            url: publicUrl(req, `/files/${row.name}`),
          });
        }
      } catch { /* lookup is best-effort */ }

      let parts;
      try {
        parts = await account.listParts(payload.k, payload.u);
      } catch (err) {
        if (err instanceof HfError && (err.code === 'NoSuchUpload' || err.status === 404)) {
          return text(res, 410, 'This upload is no longer available. Please start again.');
        }
        throw err;
      }
      const received = parts.reduce((total, part) => total + part.size, 0);
      const partSize = Number(payload.p) || config.large.partSize;
      res.json({
        uploadId: payload.sid,
        complete: false,
        received,
        size: payload.s,
        partSize,
        partCount: Math.max(1, Math.ceil(payload.s / partSize)),
        parts: parts.map(part => ({ number: part.number, size: part.size, etag: part.etag })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Re-sign part URLs for a resumed upload. Part URLs are deliberately not
  // persisted anywhere: the capability token is enough to regenerate the ones
  // the client still needs.
  app.post('/api/hf/uploads/:sid/parts', jsonBody, async (req, res, next) => {
    try {
      const auth = authorize(req, res);
      if (!auth) return;
      const { payload, account } = auth;
      const partSize = Number(payload.p) || config.large.partSize;
      const partCount = Math.max(1, Math.ceil(payload.s / partSize));
      const requested = Array.isArray(req.body && req.body.numbers) ? req.body.numbers : [];
      const numbers = [...new Set(requested.map(Number))]
        .filter(number => Number.isInteger(number) && number >= 1 && number <= partCount)
        .slice(0, 1000);
      if (!numbers.length) return text(res, 400, 'No valid part numbers were requested.');
      res.json({
        partSize,
        partCount,
        parts: numbers.map(number => ({
          number,
          url: account.presignPart(payload.k, payload.u, number, {
            expires: Math.min(config.large.presignTtlSeconds, 6 * 60 * 60),
          }),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------------ complete ------------------------------ */

  app.post('/api/hf/uploads/:sid/complete', jsonBody, async (req, res, next) => {
    try {
      const auth = authorize(req, res);
      if (!auth) return;
      const { payload, account } = auth;

      // Idempotency: a retried completion returns the same link instead of
      // failing because the multipart upload no longer exists.
      let existing = null;
      try { existing = await db.findFileByObjectKey(payload.k); } catch { existing = null; }
      if (existing && existing.name) {
        pool.commit(payload.k);
        return res.status(202).json({
          status: 'ready',
          name: existing.name,
          url: publicUrl(req, `/files/${existing.name}`),
        });
      }

      const supplied = Array.isArray(req.body && req.body.parts) ? req.body.parts : [];
      const candidates = supplied
        .map(part => ({
          number: Number(part && part.number),
          etag: String((part && part.etag) || ''),
          size: Number(part && part.size) || 0,
        }))
        .filter(part => Number.isInteger(part.number) && part.number >= 1 && part.etag);

      // Publishing is idempotent. The object key is unique per upload, so a
      // retried completion (or one whose metadata write was lost) reuses the
      // row instead of allocating a second name.
      const publish = async () => {
        let row = null;
        let createdNow = false;
        try { row = await db.findFileByObjectKey(payload.k); } catch { row = null; }
        if (!row || !row.name) {
          createdNow = true;
          const api = require('./api');
          const name = await api.allocateName(payload.n, payload.m);
          await db.recordFile({
            name,
            ownerHash: payload.o || null,
            originalName: payload.n,
            mime: payload.m,
            size: payload.s,
            // The server never sees these bytes, so it cannot compute a hash. A
            // client-supplied hash is not trustworthy enough to drive dedupe.
            sha256: null,
            expiresAt: payload.x || null,
            storage: 'hf',
            accountId: account.id,
            objectKey: payload.k,
            // Always store the stable public-style URL, never a signed one:
            // signed URLs expire, and the resolver decides per request whether
            // this account is public or private. Flipping visibility later
            // then works without rewriting rows.
            cdnUrl: account.publicUrl(payload.k),
            status: 'ready',
            previewStatus: derivativePlan({ mime: payload.m, originalName: payload.n, size: payload.s, expiresAt: payload.x || null }) ? 'pending' : null,
          });
          row = { name };
          require('./subtitles/worker').queueForVideoIfNeeded({ name, mime: payload.m, originalName: payload.n }).catch(() => {});
        }
        pool.commit(payload.k);
        // Prime the edge for the first viewer of the original bytes.
        edgeWarm.warmByName(row.name, () => db.getFile(row.name)).catch(() => {});
        if (createdNow || !row.preview_status) {
          queueDerivative(account, payload.k, row.name, payload.m, payload.n, payload.s, payload.x || null);
        }
        return res.status(202).json({
          status: 'ready',
          name: row.name,
          url: publicUrl(req, `/files/${row.name}`),
        });
      };

      // The multipart upload may be gone while the assembled object exists:
      // that is a completion whose response was lost. Only publish then.
      const objectPresent = async () => {
        let head = null;
        try { head = await account.head(payload.k); } catch { head = null; }
        return Boolean(head && head.exists && (!head.size || head.size === payload.s));
      };

      // The server's own ListParts view is authoritative. If the provider does
      // not implement it, fall back to the client's ETags and a strict size
      // check, which still prevents a truncated file being published.
      let finalParts = null;
      let providerParts = null;
      try {
        providerParts = await account.listParts(payload.k, payload.u);
      } catch (err) {
        if (err instanceof HfError && (err.code === 'NoSuchUpload' || err.status === 404)) {
          if (await objectPresent()) return publish();
          return text(res, 410, 'This upload expired before it finished. Please start again.');
        }
        if (!(err instanceof HfError)) throw err;
        // Provider without ListParts support: fall back to client ETags below.
        providerParts = null;
      }

      if (providerParts && providerParts.length) {
        const total = providerParts.reduce((sum, part) => sum + part.size, 0);
        if (total !== payload.s) {
          return text(res, 409, `Only ${humanSize(total)} of ${humanSize(payload.s)} arrived. Please retry the upload.`);
        }
        finalParts = providerParts.map(part => ({ number: part.number, etag: part.etag }));
      } else {
        if (!candidates.length) return text(res, 400, 'The uploaded parts are missing.');
        const numbers = candidates.map(part => part.number).sort((a, b) => a - b);
        const contiguous = numbers.every((n, i) => n === i + 1);
        if (!contiguous) return text(res, 400, 'The uploaded parts are incomplete.');
        const total = candidates.reduce((sum, part) => sum + part.size, 0);
        if (total && total !== payload.s) {
          return text(res, 409, 'The uploaded parts do not add up to the declared size.');
        }
        finalParts = candidates.map(part => ({ number: part.number, etag: part.etag }));
      }

      try {
        await account.complete(payload.k, payload.u, finalParts);
        pool.noteSuccess(account.id);
      } catch (err) {
        if (isRetryableCompletion(err)) {
          // Completing twice, or completing after the upload aged out, means
          // the object may already exist. Confirm before failing the client.
          if (await objectPresent()) return publish();
        }
        throw err;
      }

      return publish();
    } catch (err) {
      next(err);
    }
  });

  /* -------------------------------- abort ------------------------------- */

  app.delete('/api/hf/uploads/:sid', async (req, res, next) => {
    try {
      const auth = authorize(req, res);
      if (!auth) return;
      const { payload, account } = auth;
      try { await account.abort(payload.k, payload.u); } catch (err) {
        console.warn('[hf] abort failed:', err.message);
      }
      pool.release(payload.k);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });
}

// Hourly housekeeping: release capacity held by uploads that were started and
// then forgotten. The provider also aborts abandoned multipart uploads after
// seven days, so this only reclaims our accounting, never the user's data.
function startSweeper(pool) {
  if (!pool || typeof pool.sweepReservations !== 'function') return null;
  const timer = setInterval(() => {
    const released = pool.sweepReservations();
    if (released) console.log(`[hf] released ${released} abandoned upload reservation(s)`);
  }, 60 * 60 * 1000);
  timer.unref();
  return timer;
}

module.exports = {
  register, startSweeper, sign, unpack, storageEconomy, dropRedundantOriginal,
};
