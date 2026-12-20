'use strict';

// The stager: get a blob's bytes onto local disk exactly once, and learn its hash.
//
// Why staging exists at all: MTProto uploads read from a local source, and the
// blob's identity (sha256) is only knowable by streaming the bytes. So the stager
// does fetch → hash → file, in one pass, and everything after it (part slicing,
// transcode, upload) reads that file.
//
// Two provider rules it enforces:
//   * Discord CDN URLs are signed and expire (~24 h). A URL stored in a row or in
//     a source record is therefore NEVER trusted: the message is re-fetched and a
//     fresh URL is minted at staging time. That is also why an archive job that is
//     queued for a week still works.
//   * HuggingFace private buckets need a presigned URL per request; public ones
//     have a stable CDN path.
//
// fetchImpl is injectable, so the whole thing is testable without the network.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const MiB = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function safeName(text, fallback = 'blob') {
  const clean = String(text || '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean.slice(0, 80) || fallback;
}

// Re-mint a Discord CDN URL from the message itself.
async function resolveDiscordUrl({ discord, bot, ref }) {
  if (!ref || !ref.channelId || !ref.messageId) throw new Error('discord source has no channel/message id');
  const res = await discord.request(bot, 'GET', `/channels/${ref.channelId}/messages/${ref.messageId}`);
  if (!res || !res.ok) throw new Error(`discord message ${ref.messageId} unreadable (${res ? res.status : 'no response'})`);
  const message = await res.json();
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const wanted = attachments.find(att => String(att.id) === String(ref.attachmentId)) || attachments[0];
  if (!wanted || !wanted.url) throw new Error(`discord message ${ref.messageId} has no attachment ${ref.attachmentId}`);
  return { url: wanted.url, size: Number(wanted.size) || 0, filename: wanted.filename || '' };
}

// A stable URL for public buckets, a fresh signature for private ones.
function resolveHfUrl({ account, objectKey }) {
  if (!account) throw new Error('huggingface account is not configured any more');
  if (String(account.visibility || '').toLowerCase() === 'private' && typeof account.signedGetUrl === 'function') {
    return { url: account.signedGetUrl(objectKey, { expires: 3600 }), size: 0, filename: objectKey };
  }
  return { url: account.publicUrl(objectKey), size: 0, filename: objectKey };
}

/**
 * Stream a URL to a file, hashing on the way past.
 *
 * A truncated download is rejected rather than staged: a short file would hash to
 * a different blob id and be archived as a *new*, wrong blob.
 */
async function downloadToFile({ url, filePath, expectedSize = 0, headers = {}, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, logger = console }) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const hash = crypto.createHash('sha256');
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  });
  if (!res || !res.ok) throw new Error(`download failed (${res ? res.status : 'no response'})`);
  if (!res.body) throw new Error('download returned no body');

  const sink = fs.createWriteStream(filePath);
  let bytes = 0;
  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      hash.update(chunk);
      if (!sink.write(chunk)) await new Promise(resolve => sink.once('drain', resolve));
    }
  } finally {
    await new Promise(resolve => sink.end(resolve));
  }

  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0) || 0;
  const expected = Number(expectedSize) || declared;
  if (expected > 0 && bytes !== expected) {
    await fsp.unlink(filePath).catch(() => {});
    throw new Error(`download truncated: ${bytes} of ${expected} bytes`);
  }
  logger.log?.(`[stage] ${path.basename(filePath)} ${(bytes / MiB).toFixed(1)} MiB`);
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * @param {object} options
 * @param {object} options.discord   storage.discord (request + bots)
 * @param {object} options.hfPool    storage.hfPool()
 */
function createStager(options = {}) {
  const discord = options.discord || null;
  const hfPool = options.hfPool || null;
  const logger = options.logger || console;
  const fetchImpl = options.fetchImpl || fetch;
  const stagingDir = options.stagingDir || path.join(os.tmpdir(), 'mparch');
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;

  function parseRef(source) {
    if (source && source.source_ref) {
      try { return JSON.parse(source.source_ref); } catch { return null; }
    }
    return null;
  }

  /**
   * Stage one source. Returns { filePath, size, sha256 } — the caller owns the file
   * and must delete it.
   *
   * `source` is an archive_sources row (snake_case, as the adapters return it).
   */
  async function stage(source) {
    if (!source || !source.storage) throw new Error('stage: source row required');
    const ref = parseRef(source);
    const storage = String(source.storage).toLowerCase();
    let resolved;

    if (storage.startsWith('discord')) {
      if (!discord) throw new Error('stage: discord storage is not configured');
      const bot = ref && ref.botId
        ? discord.botById(ref.botId)
        : (typeof discord.botForChannel === 'function'
          ? discord.botForChannel(ref && ref.channelId)
          : discord.pickBot());
      resolved = await resolveDiscordUrl({ discord, bot, ref });
    } else if (storage.startsWith('hf')) {
      if (!hfPool) throw new Error('stage: huggingface storage is not configured');
      const account = hfPool.get(ref && ref.accountId);
      resolved = resolveHfUrl({ account, objectKey: ref && ref.objectKey });
    } else {
      throw new Error(`stage: unsupported storage "${source.storage}"`);
    }

    await fsp.mkdir(stagingDir, { recursive: true });
    const filePath = path.join(stagingDir, `${safeName(source.name)}-${Date.now().toString(36)}.bin`);
    const result = await downloadToFile({
      url: resolved.url,
      filePath,
      expectedSize: resolved.size,
      fetchImpl,
      timeoutMs,
      logger,
    });
    return { filePath, size: result.bytes, sha256: result.sha256 };
  }

  return { stage, resolveDiscordUrl, resolveHfUrl };
}

module.exports = {
  createStager, downloadToFile, resolveDiscordUrl, resolveHfUrl, safeName, DEFAULT_TIMEOUT_MS,
};
