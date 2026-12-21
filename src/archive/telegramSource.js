'use strict';

// Telegram as a serving source.
//
// While a file's bytes live on HuggingFace, serving goes through the CDN path.
// Once the original is reclaimed (deleted from HF after its Telegram backup was
// round-trip verified), this module serves the bytes straight from the archive,
// with HTTP range support so players can seek.
//
// A blob's parts tile the file: part N covers the byte range between the running
// sizes of the parts before and including it. Serving a range therefore means
// streaming the overlapping parts in order. Telegram downloads are 4 KiB aligned
// at the protocol level, so a range start is served from the aligned offset at or
// below it and the padding bytes are dropped before anything reaches the client.

const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const TG_ALIGN = 4096;
const DEFAULT_MAX_CONCURRENT_STREAMS = 4;

// Process-wide singleton driver + flood/concurrency state. A FLOOD_WAIT penalty
// applies to the entire Telegram account, so every concurrent HTTP request must
// share one circuit breaker instead of continuing to hammer the DC.
let sharedDriver = null;
let sharedDriverPromise = null;
let floodUntilMs = 0;
let activeStreams = 0;

function hasArchiveCredentials(env = process.env) {
  return Boolean(env.TG_API_ID && env.TG_API_HASH && (env.TG_BOT_TOKENS || env.TG_SESSION));
}

function maxConcurrentStreams(env = process.env) {
  const n = Number(env.ARCHIVE_MAX_CONCURRENT_STREAMS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_CONCURRENT_STREAMS;
}

function parseFloodWaitSeconds(error) {
  if (!error) return 0;
  const direct = Number(error.seconds || error.retryAfter || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const text = String(error.message || error);
  const match = /FLOOD_(?:PREMIUM_)?WAIT_(\d+)/i.exec(text);
  return match ? Number(match[1]) : 0;
}

function isFileReferenceExpired(error) {
  return /FILE_REFERENCE_(EXPIRED|INVALID|EMPTY)/i.test(String((error && error.message) || error));
}

function recordFloodWait(seconds, now = Date.now()) {
  const waitMs = (Math.max(1, Number(seconds) || 1) + 2) * 1000;
  floodUntilMs = Math.max(floodUntilMs, now + waitMs);
  return Math.ceil((floodUntilMs - now) / 1000);
}

function getFloodWaitRemainingSeconds(now = Date.now()) {
  return floodUntilMs > now ? Math.ceil((floodUntilMs - now) / 1000) : 0;
}

function clearFloodWait() {
  floodUntilMs = 0;
}

async function getSharedDriver(options = {}) {
  if (sharedDriver) return sharedDriver;
  if (!options.driverFactory && !hasArchiveCredentials()) return null;
  if (!sharedDriverPromise) {
    const factory = options.driverFactory || (async () => {
      const { createMtcuteDriver, createBotPoolDriver, parseBotTokens } = require('./tg');
      const botTokens = parseBotTokens(process.env.TG_BOT_TOKENS);
      if (botTokens.length) {
        return createBotPoolDriver({
          apiId: process.env.TG_API_ID,
          apiHash: process.env.TG_API_HASH,
          botTokens,
          session: process.env.TG_SESSION || '',
        });
      }
      return createMtcuteDriver({
        apiId: process.env.TG_API_ID,
        apiHash: process.env.TG_API_HASH,
        session: process.env.TG_SESSION,
      });
    });
    sharedDriverPromise = Promise.resolve()
      .then(factory)
      .then(driver => {
        sharedDriver = driver;
        return driver;
      })
      .catch(err => {
        sharedDriverPromise = null;
        throw err;
      });
  }
  return sharedDriverPromise;
}

async function resetSharedDriver() {
  const current = sharedDriver;
  sharedDriver = null;
  sharedDriverPromise = null;
  if (current && typeof current.close === 'function') {
    await current.close().catch(() => {});
  }
}

/**
 * Parse an HTTP Range header against a known size.
 * Returns { start, end } (inclusive), or null for "no/ignorable range header",
 * or { invalid: true } when the header cannot be satisfied (HTTP 416).
 */
function parseRange(header, size) {
  if (!header || !Number.isFinite(size) || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)\s*$/.exec(String(header).trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return null;
  let start;
  let end;
  if (rawStart === '') {
    // suffix form: last N bytes
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    if (!Number.isFinite(start) || start >= size) return { invalid: true };
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
    if (!Number.isFinite(end) || end < start) return { invalid: true };
  }
  return { start, end };
}

/**
 * Turn a parsed range into Telegram download parameters for ONE part: the
 * protocol-aligned offset inside that part, how many bytes to fetch, and how
 * many leading bytes to drop before anything reaches the client.
 */
function planPart({ partStart, partSize, fileStart, fileEnd }) {
  const withinFrom = Math.max(0, fileStart - partStart);
  const withinTo = Math.min(partSize - 1, fileEnd - partStart);
  if (withinFrom > withinTo) return null; // this part does not overlap the range
  const aligned = Math.floor(withinFrom / TG_ALIGN) * TG_ALIGN;
  return {
    offset: aligned,
    limit: withinTo - aligned + 1,
    skip: withinFrom - aligned,
  };
}

/**
 * Which parts cover the requested file range, each with its download plan.
 * Pure, so the tiling math is testable without Telegram.
 */
function planStream(parts, { start, end }) {
  const chosen = [];
  let offset = 0;
  for (const part of parts) {
    const size = Number(part.size) || 0;
    const plan = planPart({ partStart: offset, partSize: size, fileStart: start, fileEnd: end });
    if (plan) chosen.push({ part, plan });
    offset += size;
  }
  return chosen;
}

/** A Transform that discards the first `skip` bytes (range-start alignment). */
function dropBytes(skip) {
  let dropped = 0;
  return new Transform({
    transform(chunk, _enc, callback) {
      if (dropped >= skip) return callback(null, chunk);
      const need = skip - dropped;
      if (chunk.length <= need) {
        dropped += chunk.length;
        return callback();
      }
      dropped = skip;
      callback(null, chunk.subarray(need));
    },
  });
}

/**
 * Which verified archive blob holds this file's bytes? Two lookups: the file
 * row's own sha256 (originals), and the source table by object key (derived
 * objects such as previews, whose names the crawler records).
 */
async function resolveBlobForName(db, name) {
  const row = await db.getFile(name);
  if (row && row.sha256) {
    const blob = await db.archiveGetBlob(String(row.sha256).toLowerCase());
    if (blob && blob.state === 'verified') return { blob, via: 'files.sha256' };
  }
  const source = await db.archiveGetSource(name);
  if (source && source.blob_id) {
    const blob = await db.archiveGetBlob(String(source.blob_id).toLowerCase());
    if (blob && blob.state === 'verified') return { blob, via: 'archive_sources' };
  }
  return null;
}

/**
 * Serve a byte range (or the whole file) from the archive. Needs a live Telegram
 * driver; without credentials the request fails with a clear message instead of
 * silently pretending the file exists.
 */
async function serveFromArchive({
  db,
  driver,
  req,
  res,
  row,
  blob,
  mime = null,
  cacheControl = null,
  contentDisposition = null,
  varyAccept = false,
  maxStreams = maxConcurrentStreams(),
}) {
  const floodWait = getFloodWaitRemainingSeconds();
  if (floodWait > 0) {
    res.setHeader('Retry-After', String(floodWait));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).type('text/plain').send('Archive is briefly cooling down. Please retry shortly.');
  }

  const size = Number(blob.size) || Number(row.size) || 0;
  const range = parseRange(req.headers.range, size);
  if (range && range.invalid) {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).type('text/plain').send('Requested range not satisfiable.');
  }
  const { start, end } = range || { start: 0, end: Math.max(0, size - 1) };

  const setOkHeaders = () => {
    res.setHeader('X-Archive', '1');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mime || row.mime || 'application/octet-stream');
    res.setHeader('Content-Length', String(end - start + 1));
    if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition);
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    if (varyAccept) res.setHeader('Vary', 'Accept');
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.status(range ? 206 : 200);
  };

  if (req.method === 'HEAD') {
    setOkHeaders();
    return res.end();
  }

  if (activeStreams >= maxStreams) {
    res.setHeader('Retry-After', '3');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).type('text/plain').send('Archive is busy serving other streams. Please retry shortly.');
  }

  const parts = await db.archivePartsFor(blob.blob_id);
  const steps = planStream(parts, { start, end });
  if (!steps.length) throw new Error('no archive part covers the requested range');

  activeStreams += 1;
  let currentStream = null;
  let closed = false;
  const onClose = () => {
    closed = true;
    if (currentStream && typeof currentStream.destroy === 'function') {
      currentStream.destroy();
    }
  };
  res.on('close', onClose);

  let headersSentForBody = false;
  try {
    for (let i = 0; i < steps.length; i += 1) {
      if (closed) break;
      const { part, plan } = steps[i];
      const openPart = () => driver.downloadNodeStream({
        channel: { id: part.channel_id, accessHash: part.access_hash },
        messageId: Number(part.message_id),
        offset: plan.offset,
        limit: plan.limit,
        fileSize: Number(part.size) || undefined,
      });

      let stream;
      try {
        stream = await openPart();
      } catch (error) {
        if (isFileReferenceExpired(error)) {
          stream = await openPart();
        } else {
          throw error;
        }
      }

      if (closed) {
        if (stream && typeof stream.destroy === 'function') stream.destroy();
        break;
      }

      if (!headersSentForBody) {
        setOkHeaders();
        headersSentForBody = true;
      }

      currentStream = stream;
      // end:false keeps the response open across part boundaries; only the final
      // part is allowed to finish the response. pipeline keeps backpressure honest.
      await pipeline(stream, dropBytes(plan.skip), res, { end: i === steps.length - 1 });
      currentStream = null;
    }
  } catch (error) {
    const waitSeconds = parseFloodWaitSeconds(error);
    if (waitSeconds > 0) {
      const retryAfter = recordFloodWait(waitSeconds);
      if (!res.headersSent) {
        res.setHeader('Retry-After', String(retryAfter));
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).type('text/plain').send('Archive is briefly cooling down. Please retry shortly.');
      }
      if (!res.writableEnded) res.end();
      return;
    }
    if (closed) {
      if (!res.writableEnded) res.end();
      return;
    }
    throw error;
  } finally {
    activeStreams = Math.max(0, activeStreams - 1);
    res.off('close', onClose);
  }
}

function getArchivePoolSnapshot(env = process.env) {
  const { parseBotTokens } = require('./tg');
  const configuredBots = parseBotTokens(env.TG_BOT_TOKENS).length;
  const hasSession = Boolean(env.TG_SESSION);
  const enabled = hasArchiveCredentials(env);
  const mode = configuredBots > 0 ? 'bot-pool' : (hasSession ? 'user-session' : 'unconfigured');
  const healthyBots = sharedDriver && typeof sharedDriver.getHealthyCount === 'function'
    ? sharedDriver.getHealthyCount()
    : (sharedDriver ? 1 : null);
  const poolSize = sharedDriver && typeof sharedDriver.poolSize === 'number'
    ? sharedDriver.poolSize
    : (configuredBots || (hasSession ? 1 : 0));
  return {
    enabled,
    mode,
    configuredBots,
    poolSize,
    healthyBots,
    driverConnected: Boolean(sharedDriver),
    activeStreams,
    floodWaitSeconds: getFloodWaitRemainingSeconds(),
    serveEnabled: env.ARCHIVE_SERVE !== '0',
    reclaimMode: env.ARCHIVE_RECLAIM_HF || 'apply',
    maxStreams: maxConcurrentStreams(env),
  };
}

module.exports = {
  parseRange,
  planPart,
  planStream,
  dropBytes,
  resolveBlobForName,
  serveFromArchive,
  hasArchiveCredentials,
  getSharedDriver,
  resetSharedDriver,
  parseFloodWaitSeconds,
  isFileReferenceExpired,
  recordFloodWait,
  getFloodWaitRemainingSeconds,
  clearFloodWait,
  getArchivePoolSnapshot,
  getActiveStreamCount: () => activeStreams,
  TG_ALIGN,
  DEFAULT_MAX_CONCURRENT_STREAMS,
};
