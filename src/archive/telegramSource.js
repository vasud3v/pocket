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
async function serveFromArchive({ db, driver, req, res, row, blob }) {
  const size = Number(blob.size) || Number(row.size) || 0;
  const range = parseRange(req.headers.range, size);
  if (range && range.invalid) {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).type('text/plain').send('Requested range not satisfiable.');
  }
  const { start, end } = range || { start: 0, end: Math.max(0, size - 1) };

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', row.mime || 'application/octet-stream');
  res.setHeader('Content-Length', String(end - start + 1));
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.status(range ? 206 : 200);
  if (req.method === 'HEAD') return res.end();

  const parts = await db.archivePartsFor(blob.blob_id);
  const steps = planStream(parts, { start, end });
  if (!steps.length) throw new Error('no archive part covers the requested range');

  for (let i = 0; i < steps.length; i += 1) {
    const { part, plan } = steps[i];
    const stream = await driver.downloadNodeStream({
      channel: { id: part.channel_id, accessHash: part.access_hash },
      messageId: Number(part.message_id),
      offset: plan.offset,
      limit: plan.limit,
      fileSize: Number(part.size) || undefined,
    });
    // end:false keeps the response open across part boundaries; only the final
    // part is allowed to finish the response. pipeline keeps backpressure honest.
    await pipeline(stream, dropBytes(plan.skip), res, { end: i === steps.length - 1 });
  }
}

module.exports = {
  parseRange, planPart, planStream, dropBytes, resolveBlobForName, serveFromArchive, TG_ALIGN,
};
