'use strict';

// The Telegram archive client.
//
// Design rule: this file knows about parts, hashes, captions and retries — it
// does NOT know about mtcute. All Telegram I/O goes through a small `driver`
// object (see DRIVER below), which the real mtcute adapter satisfies and which
// tests replace with an in-memory fake. That is what makes the risky logic
// testable without an account, an api_id, or a network.
//
// DRIVER interface (all async unless noted):
//   self()                                   -> { id, displayName, premium }
//   createChannel({ title, about })           -> { id, accessHash, title }
//   sendDocument({ channel, filePath, fileName, caption, mime, forceFile, video })
//                                            -> { messageId, accessHash, size }
//   downloadDocument({ channel, messageId, toPath, offset })
//                                            -> { bytes }
//   deleteMessages({ channel, ids })          -> void
//   exportSession()                           -> string  (login only)
//   close()                                   -> void

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { planParts, captionFor, parseCaption, partFileName, limitsFor } = require('./partPlan');
const { withFloodRetry, classifyError, backoffDelayMs } = require('./flood');

// Channels hold messages, not bytes, and a single channel should stay small
// enough to crawl quickly. Sealed at the high-water mark and never written again.
const DEFAULT_CHANNEL_MESSAGE_LIMIT = 150_000;

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_STAGING = path.join(os.tmpdir(), 'mparch');

// MTProto upload constants (same boundaries mtcute uses): files above 10 MiB go
// through upload.saveBigFilePart + inputFileBig, everything else through
// upload.saveFilePart + inputFile.
const BIG_FILE_MIN_SIZE = 10 * 1024 * 1024;
const MAX_UPLOAD_CHUNK = 512 * 1024;
const DEFAULT_UPLOAD_CHUNKS_IN_FLIGHT = 2;

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// Copy one byte range of a file to its own file, hashing it on the way past.
// The hash is what the caption carries, so a corrupt part can be proven corrupt
// without re-downloading the original from Discord.
function slicePart({ filePath, offset, length, toPath }) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const source = fs.createReadStream(filePath, { start: offset, end: offset + length - 1 });
    const sink = fs.createWriteStream(toPath);
    let written = 0;
    source.on('error', reject);
    sink.on('error', reject);
    source.on('data', chunk => {
      written += chunk.length;
      hash.update(chunk);
      sink.write(chunk);
    });
    source.on('end', () => sink.end());
    sink.on('close', () => {
      if (written !== length) {
        reject(new Error(`slice short: wrote ${written} of ${length} bytes`));
        return;
      }
      resolve({ bytes: written, sha256: hash.digest('hex') });
    });
  });
}

async function concatParts({ partPaths, toPath }) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  await fsp.mkdir(path.dirname(toPath), { recursive: true });
  const sink = fs.createWriteStream(toPath);
  try {
    for (const partPath of partPaths) {
      await new Promise((resolve, reject) => {
        const source = fs.createReadStream(partPath);
        source.on('error', reject);
        source.on('data', chunk => { bytes += chunk.length; hash.update(chunk); sink.write(chunk); });
        source.on('end', resolve);
      });
    }
  } finally {
    await new Promise(resolve => sink.end(resolve));
  }
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * Upload a local file into Telegram's upload store in chunks, bounded.
 *
 * mtcute's own uploader opens the whole upload pool at once (8 connections x 3
 * requests = up to 24 parallel saveBigFilePart calls) and its flood-waiter
 * keeps the wait per method, so every in-flight part wakes up together and
 * retries into the same flood again. On 2026-12-20 a 494 MiB HLS file sat in
 * "upload.saveBigFilePart resulted in a flood wait, will retry in 13 seconds"
 * for the rest of the session.
 *
 * Here at most `concurrency` chunks are in flight and a FLOOD_WAIT parks every
 * worker behind one shared gate until the wait is over. Transport errors get a
 * short exponential retry; fatal/session errors throw immediately.
 *
 * `call` is `(request) => Promise<boolean>`; `Long` is mtcute's long.js class.
 * Returns the TL inputFile/inputFileBig object to hand to InputMedia.
 */
async function uploadFileThrottled({
  call, filePath, size, Long,
  fileName = path.basename(filePath),
  concurrency = DEFAULT_UPLOAD_CHUNKS_IN_FLIGHT,
  chunkSize = MAX_UPLOAD_CHUNK,
  logger = console,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
  now = () => Date.now(),
}) {
  const total = Number(size);
  if (!Number.isInteger(total) || total <= 0) {
    throw new Error(`uploadFileThrottled: size must be a positive integer (got ${size})`);
  }
  if (!Long || typeof Long.fromBits !== 'function') {
    throw new Error('uploadFileThrottled: the Long class is required');
  }
  const partSize = Math.max(1024, Math.min(Number(chunkSize) || MAX_UPLOAD_CHUNK, MAX_UPLOAD_CHUNK));
  const partCount = Math.ceil(total / partSize);
  const isBig = total > BIG_FILE_MIN_SIZE;
  const fileId = Long.fromBits(
    crypto.randomBytes(4).readInt32LE(0),
    crypto.randomBytes(4).readInt32LE(0),
    false,
  );
  const width = Math.min(Math.max(1, Number(concurrency) || DEFAULT_UPLOAD_CHUNKS_IN_FLIGHT), partCount);

  const handle = await fsp.open(filePath, 'r');
  let next = 0;
  let done = 0;
  let gateUntil = 0;
  const pauseGate = async () => {
    for (;;) {
      const wait = gateUntil - now();
      if (wait <= 0) return;
      await sleep(wait + 100);
    }
  };
  const uploadOne = async (index, buffer) => {
    let floodRetries = 0;
    let transportRetries = 0;
    for (;;) {
      await pauseGate();
      const request = isBig
        ? { _: 'upload.saveBigFilePart', fileId, filePart: index, fileTotalParts: partCount, bytes: buffer }
        : { _: 'upload.saveFilePart', fileId, filePart: index, bytes: buffer };
      try {
        const ok = await call(request);
        if (!ok) throw new Error(`uploadFileThrottled: Telegram rejected part ${index + 1}/${partCount}`);
        return;
      } catch (error) {
        const verdict = classifyError(error);
        if (verdict.kind === 'flood' && floodRetries < 30) {
          floodRetries += 1;
          const waitMs = (verdict.seconds + 1) * 1000;
          gateUntil = Math.max(gateUntil, now() + waitMs);
          logger.warn?.(`[upload] ${fileName}: FLOOD_WAIT_${verdict.seconds} at part ${index + 1}/${partCount}; pausing all parts ${Math.round(waitMs / 1000)}s`);
          continue;
        }
        if (verdict.kind === 'transport' && transportRetries < 3) {
          transportRetries += 1;
          const wait = backoffDelayMs({ attempt: transportRetries, random });
          logger.warn?.(`[upload] ${fileName}: ${verdict.reason}; retrying part ${index + 1}/${partCount} in ${Math.round(wait / 1000)}s`);
          await sleep(wait);
          continue;
        }
        throw error;
      }
    }
  };
  try {
    logger.log?.(`[upload] ${fileName}: ${partCount} chunk(s) of ${Math.round(partSize / 1024)} KiB, ${width} in flight`);
    const worker = async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= partCount) return;
        const offset = index * partSize;
        const length = Math.min(partSize, total - offset);
        const raw = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(raw, 0, length, offset);
        if (bytesRead !== length) {
          throw new Error(`uploadFileThrottled: short read at part ${index + 1}/${partCount} (${bytesRead}/${length} bytes)`);
        }
        // Uint8Array view over the exact slice: serialized as TL `bytes`.
        await uploadOne(index, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
        done += 1;
        if (done === partCount || done % 128 === 0) {
          logger.log?.(`[upload] ${fileName}: ${done}/${partCount} chunk(s)`);
        }
      }
    };
    await Promise.all(Array.from({ length: width }, worker));
  } finally {
    await handle.close().catch(() => {});
  }
  if (isBig) {
    return { _: 'inputFileBig', id: fileId, parts: partCount, name: fileName };
  }
  return { _: 'inputFile', id: fileId, parts: partCount, name: fileName, md5Checksum: '' };
}

function createArchiveClient(options = {}) {
  const driver = options.driver;
  if (!driver) throw new Error('createArchiveClient: a driver is required');

  const logger = options.logger || console;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const random = options.random || Math.random;
  const now = options.now || (() => Date.now());
  const stagingDir = options.stagingDir || DEFAULT_STAGING;
  const channelLimit = Number(options.channelMessageLimit) || DEFAULT_CHANNEL_MESSAGE_LIMIT;
  const concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_CONCURRENCY);
  const premium = Boolean(options.premium);
  // Shared across concurrent uploads for single-account drivers: one 420 teaches
  // every in-flight part. For a multi-bot pool, each bot tracks its own cooldown
  // inside createBotPoolDriver so one cooling bot never stalls healthy bots.
  const floodState = driver.isPool ? null : {};

  const retry = (task, label) => withFloodRetry(task, {
    attempts: options.attempts || 4, sleep, random, now, state: floodState || {}, label, logger,
  });

  /* ------------------------------- channels ------------------------------ */

  // Decide whether the current channel can take another message, or whether a
  // new shard must be created. Pure decision, I/O only when a shard is needed.
  function decideChannel(current) {
    if (!current) return { action: 'create' };
    const highWater = Number(current.msgHighWater) || 0;
    if (highWater >= channelLimit) return { action: 'seal-and-create', sealed: current };
    return { action: 'reuse', channel: current };
  }

  async function ensureChannel({ shard = 0, current = null, onChannel = () => {} } = {}) {
    const decision = decideChannel(current);
    if (decision.action === 'reuse') return decision.channel;
    if (decision.action === 'seal-and-create') {
      onChannel({ ...decision.sealed, state: 'sealed' });
      shard = Number(decision.sealed.shard || shard) + 1;
    }
    const title = `mewpocket-archive-${String(shard).padStart(4, '0')}`;
    const created = await retry(
      () => driver.createChannel({ title, about: 'Catbox cold archive. Parts, not files. Do not delete.' }),
      'createChannel'
    );
    const channel = {
      id: String(created.id),
      accessHash: String(created.accessHash || ''),
      shard,
      title: created.title || title,
      msgHighWater: 0,
      bytes: 0,
      state: 'open',
    };
    onChannel(channel);
    logger.log?.(`[archive] created channel ${channel.title} (shard ${shard})`);
    return channel;
  }

  /* -------------------------------- upload ------------------------------- */

  async function uploadOnePart({ part, channel, filePath, blobId, partCount, originalName, mime, video, onPart }) {
    await fsp.mkdir(stagingDir, { recursive: true });
    const slicePath = path.join(stagingDir, `part-${blobId.slice(0, 8)}-${part.partNo}-${crypto.randomBytes(3).toString('hex')}.bin`);
    const { sha256 } = await slicePart({ filePath, offset: part.offset, length: part.length, toPath: slicePath });
    try {
      const fileName = partFileName(blobId, part.partNo, partCount, originalName);
      const caption = captionFor({
        blobId, partNo: part.partNo, partCount, size: part.length,
        partSize: part.partSize || part.length, partSha: sha256,
      });
      const sent = await retry(() => driver.sendDocument({
        channel,
        filePath: slicePath,
        fileName,
        caption,
        mime: mime || 'application/octet-stream',
        // A single-part video can be a real video (Telegram player + streaming).
        // Multi-part pieces are always opaque files: a fragment is not a video.
        forceFile: partCount > 1 || !video,
        video: partCount === 1 && video ? video : null,
      }), `upload p${part.partNo}`);

      // A part that arrived short is worse than a failed upload: it would be
      // recorded as archived and only discovered by a restore months later.
      const reported = Number(sent && sent.size);
      if (Number.isFinite(reported) && reported > 0 && reported !== part.length) {
        const error = new Error(`part ${part.partNo} stored ${reported} bytes, expected ${part.length}`);
        error.classified = { kind: 'fatal', permanent: false };
        throw error;
      }
      const record = {
        partNo: part.partNo,
        channelId: String(channel.id),
        messageId: Number(sent.messageId),
        accessHash: String((sent && sent.accessHash) || channel.accessHash || ''),
        size: part.length,
        sha256,
      };
      onPart(record);
      return record;
    } finally {
      await fsp.unlink(slicePath).catch(() => {});
    }
  }

  /**
   * Upload one blob as parts.
   *
   * `onPart` is called as each part lands, so a caller can persist progress and
   * resume: a part already recorded is skipped, never re-sent (that is what
   * keeps a killed 6-hour session cheap).
   */
  async function uploadBlob({
    filePath, blobId, size, originalName, mime, video = null,
    channel, onPart = () => {}, onChannel = () => {}, existing = [], onProgress = () => {},
  }) {
    const stat = await fsp.stat(filePath);
    const declared = Number(size) || stat.size;
    if (declared !== stat.size) {
      throw new Error(`uploadBlob: declared size ${declared} does not match file ${stat.size}`);
    }
    const plan = planParts(declared, { premium, partSize: options.partSize });
    const already = new Set((existing || []).filter(p => p && p.messageId).map(p => Number(p.partNo)));
    const parts = plan.parts.filter(part => !already.has(part.partNo));
    const results = (existing || []).filter(p => p && p.messageId).slice();

    let cursor = 0;
    let done = already.size;
    const worker = async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= parts.length) return;
        const part = parts[index];
        const record = await uploadOnePart({
          part, channel, filePath, blobId, partCount: plan.count,
          originalName, mime, video, onPart: (row) => { onPart(row, channel); },
        });
        results.push(record);
        done += 1;
        onProgress({ done, total: plan.count, partNo: part.partNo });
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, parts.length || 1) }, worker));
    results.sort((a, b) => Number(a.partNo) - Number(b.partNo));
    return { parts: results, partSize: plan.partSize, partCount: plan.count, premium: plan.premium };
  }

  /* -------------------------------- restore ------------------------------ */

  // Rebuild a blob from its parts. Every step is verified: contiguous numbering,
  // per-part size, and finally the full sha256 against the blob id.
  async function restoreBlob({ parts, toPath, blobId = null, onProgress = () => {} }) {
    const ordered = (parts || [])
      .filter(part => part && part.messageId)
      .slice()
      .sort((a, b) => Number(a.partNo) - Number(b.partNo));
    if (!ordered.length) throw new Error('restoreBlob: no parts to restore');
    ordered.forEach((part, index) => {
      if (Number(part.partNo) !== index + 1) {
        throw new Error(`restoreBlob: part numbering is not contiguous (expected ${index + 1}, got ${part.partNo})`);
      }
    });

    await fsp.mkdir(path.dirname(toPath), { recursive: true });
    const tempPaths = [];
    try {
      for (const part of ordered) {
        const partPath = `${toPath}.p${part.partNo}`;
        // A part already on disk with the right size is reused: restores are
        // long, and the same dead session often retries the same blob.
        let reuse = false;
        try {
          const stat = await fsp.stat(partPath);
          reuse = stat.size === Number(part.size);
        } catch { reuse = false; }
        if (!reuse) {
          await retry(() => driver.downloadDocument({
            channel: { id: part.channelId, accessHash: part.accessHash },
            messageId: part.messageId,
            toPath: partPath,
          }), `download p${part.partNo}`);
        }
        if (part.sha256) {
          const got = await sha256File(partPath);
          if (got !== String(part.sha256).toLowerCase()) {
            await fsp.unlink(partPath).catch(() => {});
            throw new Error(`restoreBlob: part ${part.partNo} checksum mismatch (stored part is damaged)`);
          }
        }
        tempPaths.push(partPath);
        onProgress({ done: tempPaths.length, total: ordered.length, partNo: part.partNo });
      }
      const combined = await concatParts({ partPaths: tempPaths, toPath });
      if (blobId && combined.sha256 !== String(blobId).toLowerCase()) {
        throw new Error(`restoreBlob: blob checksum mismatch (${combined.sha256} != ${blobId})`);
      }
      return combined;
    } finally {
      for (const partPath of tempPaths) await fsp.unlink(partPath).catch(() => {});
    }
  }

  /* ------------------------------- lifecycle ----------------------------- */

  // Cheap authenticated call. Its only job is to stop Telegram deciding the
  // account is inactive: an unused account is deleted after ~18 months.
  async function keepalive() {
    return retry(() => driver.self(), 'keepalive');
  }

  async function removeParts({ parts, channel }) {
    const ids = (parts || []).map(part => Number(part && part.messageId)).filter(Boolean);
    if (!ids.length) return { deleted: 0 };
    await retry(() => driver.deleteMessages({ channel, ids }), 'delete');
    return { deleted: ids.length };
  }

  return {
    limits: () => limitsFor({ premium }),
    uploadBlob,
    restoreBlob,
    ensureChannel,
    decideChannel,
    keepalive,
    removeParts,
    parsesCaption: parseCaption,
    close: () => (typeof driver.close === 'function' ? driver.close() : undefined),
    // Lets the caller refresh the stored channel record with the hash the driver
    // actually used; drivers that cannot resolve one simply have no method.
    resolveAccessHash: typeof driver.resolveAccessHash === 'function'
      ? channel => driver.resolveAccessHash(channel)
      : undefined,
  };
}

/* ------------------------- real mtcute driver ---------------------------- */

// Loaded lazily so the whole module (and its tests) works without the package
// installed: only a live run needs @mtcute/node. Note that @mtcute/node is the
// only package that needs requiring — it re-exports InputMedia, the network
// middlewares and tl. There is no "@mtcute/client" package.
function loadMtcute() {
  try {
    const node = require('@mtcute/node');
    return { node, client: node, tl: node.tl || require('@mtcute/tl') };
  } catch (error) {
    const hint = new Error(
      'Telegram driver unavailable: install @mtcute/node and @mtcute/tl (npm i @mtcute/node @mtcute/tl)'
    );
    hint.cause = error;
    throw hint;
  }
}

/**
 * Build the real driver. Kept in one function because the mtcute surface is the
 * part that must be adjusted against the installed version on the first live
 * run — nothing above this line depends on its shape.
 */
async function createMtcuteDriver(options = {}) {
  const apiId = Number(options.apiId || process.env.TG_API_ID);
  const apiHash = String(options.apiHash || process.env.TG_API_HASH || '');
  const botToken = String(options.botToken || '').trim();
  const session = botToken ? '' : String(options.session || process.env.TG_SESSION || '');
  if (!apiId || !apiHash) throw new Error('createMtcuteDriver: TG_API_ID and TG_API_HASH are required');

  const { node, client: mtcute } = loadMtcute();
  const { Long, MemoryStorage } = require('@mtcute/core');
  const tg = new node.TelegramClient({
    apiId,
    apiHash,
    // Ephemeral runners and our pool always pass TG_SESSION or botToken directly;
    // MemoryStorage avoids @mtcute/node's default better-sqlite3 native binding,
    // which fails to load when npm skips install scripts (Node 24 / allowScripts).
    storage: new MemoryStorage(),
    // mtcute parks short floods itself; we handle the long ones in flood.js.
    network: {
      middlewares: mtcute.networkMiddlewares.basic({
        floodWaiter: { maxWait: 5_000, maxRetries: 5 },
        internalErrors: { maxRetries: 5 },
      }),
    },
  });
  try {
    await tg.start(botToken ? { botToken } : { session: session || undefined });
  } catch (error) {
    // A failed start can leave sockets/timers behind; release them before a
    // pool-level retry creates a fresh client.
    try {
      if (typeof tg.destroy === 'function') await tg.destroy();
      else if (typeof tg.close === 'function') await tg.close();
    } catch { /* best effort */ }
    throw error;
  }

  // Raw MTProto wants the *bare* channel id (5710977721), not the -100… form a
  // client-facing chat id uses. Getting this wrong is CHANNEL_INVALID, and the
  // real fix is to keep the inputPeer mtcute built instead of rebuilding it.
  const peerCache = new Map();
  function bareChannelId(id) {
    const text = String(id);
    return text.startsWith('-100') ? text.slice(4) : text.replace(/^-/, '');
  }
  const peer = channel => {
    const cached = peerCache.get(String(channel.id));
    if (cached) return cached;
    // mtcute writes access hashes through its own Long type: a plain string or a
    // BigInt is silently mis-encoded and the server answers CHANNEL_INVALID. This
    // was proven against the live API (scripts/peer-probe.js) - only Long works.
    const raw = channel.accessHash;
    const hash = raw && typeof raw === 'object'
      ? raw
      : Long.fromString(String(raw || '0'));
    return {
      _: 'inputPeerChannel',
      channelId: Number(bareChannelId(channel.id)),
      accessHash: hash,
    };
  };

  // A stored channel without an access hash cannot be addressed at all. Resolving
  // it once per process is far better than creating yet another channel.
  // In MTProto, accessHash is per-account: a bot cannot reuse another account's
  // stored accessHash (CHANNEL_INVALID), so bots always resolve their own peer.
  async function durablePeer(channel) {
    const existing = peerCache.get(String(channel.id));
    if (existing) return existing;
    if (!botToken && channel.accessHash) return peer(channel);
    // `driver` by name: durablePeer is a closure, so `this` is undefined here.
    const recovered = await driver.resolveChannel(channel).catch(() => null);
    return recovered || peer(channel);
  }

  // Bounded cache of message.media handles so video scrubbing (many byte-range
  // requests per second) does not call tg.getMessages() on every range and trip
  // FLOOD_WAIT. Expired file references are refreshed once on demand below.
  const MEDIA_CACHE_TTL_MS = 20 * 60 * 1000;
  const MEDIA_CACHE_MAX = 500;
  const messageMediaCache = new Map();
  function mediaCacheKey(channel, messageId) {
    return `${bareChannelId(channel.id)}:${Number(messageId)}`;
  }
  function getCachedMedia(channel, messageId) {
    const key = mediaCacheKey(channel, messageId);
    const entry = messageMediaCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      messageMediaCache.delete(key);
      return null;
    }
    return entry.media;
  }
  function setCachedMedia(channel, messageId, media) {
    if (messageMediaCache.size >= MEDIA_CACHE_MAX) {
      const oldestKey = messageMediaCache.keys().next().value;
      if (oldestKey !== undefined) messageMediaCache.delete(oldestKey);
    }
    messageMediaCache.set(mediaCacheKey(channel, messageId), {
      media,
      expiresAt: Date.now() + MEDIA_CACHE_TTL_MS,
    });
  }
  function clearCachedMedia(channel, messageId) {
    messageMediaCache.delete(mediaCacheKey(channel, messageId));
  }
  function isFileReferenceExpired(error) {
    return /FILE_REFERENCE_(EXPIRED|INVALID|EMPTY)/i.test(String((error && error.message) || error));
  }

  // Exported for the smoke test below: the media shape is the one place where a
  // library upgrade can silently change behaviour (a "video" that arrives as an
  // opaque file does not stream; a "document" that arrives as a video gets
  // transcoded attributes it cannot honour).
  function documentMedia({ file, fileName, caption, mime, forceFile, video }) {
    if (video && !forceFile) {
      // A whole video: Telegram's own player can stream it quality-selectively
      // when the client asks, and its thumbnail/duration come from these attrs.
      return mtcute.InputMedia.video(file, {
        width: Number(video.width) || 0,
        height: Number(video.height) || 0,
        duration: Number(video.duration) || 0,
        caption,
        fileName,
        supportsStreaming: true,
      });
    }
    // A part (or a non-video): force_file, because a fragment presented as a
    // video would be "playable" in the UI and unplayable in fact.
    return mtcute.InputMedia.document(file, { caption, fileName, fileMime: mime });
  }

  const driver = {
    isBot: Boolean(botToken),
    // The raw mtcute client, for diagnostics and probes only. Everything the
    // archive needs goes through the methods below.
    raw: tg,
    async self() {
      const me = await tg.getMe();
      return { id: me.id, displayName: me.displayName || String(me.username || me.id), premium: Boolean(me.isPremium) };
    },
    async createChannel({ title, about }) {
      // mtcute calls the channel description `description`.
      const channel = await tg.createChannel({ title, description: about });
      const id = String(channel.id);
      const inputPeer = channel.inputPeer || null;
      if (inputPeer) peerCache.set(id, inputPeer);
      // The access hash lives on inputPeer, NOT on the Chat itself. Reading
      // channel.accessHash yields '' and every later download then fails with
      // CHANNEL_INVALID — uploads still work, which is what made this so quiet.
      const accessHash = String(channel.accessHash || (inputPeer && inputPeer.accessHash) || '');
      return { id, accessHash, title: channel.title || title };
    },
    async sendDocument({ channel, filePath, fileName, caption, mime, forceFile, video }) {
      // The peer actually used carries the real access hash; echoing the stored
      // channel's hash (often '') stamps every part with a value no later process
      // can download with, which is how unaddressable parts were born.
      const usedPeer = await durablePeer(channel);
      const stat = await fsp.stat(filePath);
      // Uploaded by our own bounded, flood-gated uploader (see
      // uploadFileThrottled) instead of mtcute's 24-way parallel uploader,
      // which floods and then retries in lockstep for large files.
      const inputFile = await uploadFileThrottled({
        call: request => tg.call(request, {
          kind: 'upload',
          // Flood handling is ours: zero disables mtcute's own sleep/retry so
          // the shared gate inside uploadFileThrottled is the only waiter.
          maxRetryCount: 0,
          floodSleepThreshold: 0,
        }),
        filePath,
        size: stat.size,
        Long,
        fileName,
        logger: options.logger || console,
      });
      // Shape mtcute recognises as an already-uploaded file, so it skips its
      // own upload and keeps our mime type.
      const file = { inputFile, size: stat.size, mime: mime || 'application/octet-stream' };
      const message = await tg.sendMedia(usedPeer, documentMedia({
        file, fileName, caption, mime, forceFile, video,
      }));
      return {
        messageId: message.id,
        accessHash: String((usedPeer && usedPeer.accessHash) || ''),
        size: Number(message.media && message.media.document && message.media.document.size) || 0,
      };
    },
    // The access hash for a channel, resolved if the record does not have one. The
    // uploader saves it back so later sessions never need the dialog walk again.
    async resolveAccessHash(channel) {
      const usedPeer = await durablePeer(channel);
      return String((usedPeer && usedPeer.accessHash) || '');
    },
    async downloadDocument({ channel, messageId, toPath }) {
      const [message] = await tg.getMessages(await durablePeer(channel), [messageId]);
      if (!message || !message.media) throw new Error(`downloadDocument: message ${messageId} has no media`);
      await tg.downloadToFile(toPath, message.media);
      const stat = await fsp.stat(toPath);
      // The caption is the self-describing index: with it, a channel crawl can
      // rebuild the whole manifest even if the metadata store is lost entirely.
      // mtcute exposes media captions as .text — there is no .caption getter.
      return { bytes: stat.size, caption: String(message.text || '') };
    },
    // ranged read for serving: maps an HTTP byte range onto Telegram's own
    // offset/limit download. offset must be 4 KiB aligned — the caller aligns.
    // Reuses cached message.media and transparently refreshes once on
    // FILE_REFERENCE_EXPIRED.
    async downloadNodeStream({ channel, messageId, offset, limit, fileSize }) {
      const params = {};
      if (Number.isFinite(offset) && offset > 0) params.offset = offset;
      if (Number.isFinite(limit) && limit > 0) params.limit = limit;
      if (Number.isFinite(fileSize) && fileSize > 0) params.fileSize = fileSize;

      const fetchMedia = async () => {
        const [message] = await tg.getMessages(await durablePeer(channel), [messageId]);
        if (!message || !message.media) throw new Error(`downloadNodeStream: message ${messageId} has no media`);
        setCachedMedia(channel, messageId, message.media);
        return message.media;
      };

      let media = getCachedMedia(channel, messageId);
      if (!media) media = await fetchMedia();

      try {
        return tg.downloadAsNodeStream(media, params);
      } catch (error) {
        if (!isFileReferenceExpired(error)) throw error;
        clearCachedMedia(channel, messageId);
        media = await fetchMedia();
        return tg.downloadAsNodeStream(media, params);
      }
    },
    // Recover an inputPeer for a channel we know the id of but not the hash of
    // (for example a channel record written by an older build). Dialogs carry the
    // access hash, so walking them is enough and needs no new API surface.
    async resolveChannel(channel) {
      const id = String(channel.id);
      if (peerCache.has(id)) return peerCache.get(id);
      // Bot accounts cannot call iterDialogs(); they address channels using the
      // stored accessHash (or getChat if the bot is already a channel admin).
      if (botToken) {
        if (typeof tg.getChat === 'function') {
          try {
            const chat = await tg.getChat(id.startsWith('-100') ? Number(id) : Number(`-100${bareChannelId(id)}`));
            const inputPeer = chat && chat.inputPeer;
            if (inputPeer) { peerCache.set(id, inputPeer); return inputPeer; }
          } catch (err) {
            options.logger?.warn?.(`[tg] bot getChat(${id}) failed: ${err.message}`);
          }
        }
        // Fallback: channels.getChannels works for admin bots even on a fresh MemoryStorage.
        try {
          const res = await tg.call({
            _: 'channels.getChannels',
            id: [{ _: 'inputChannel', channelId: Number(bareChannelId(id)), accessHash: Long.ZERO }],
          });
          const ch = res && res.chats && res.chats[0];
          if (ch && ch.accessHash) {
            const inputPeer = { _: 'inputPeerChannel', channelId: Number(bareChannelId(id)), accessHash: ch.accessHash };
            peerCache.set(id, inputPeer);
            return inputPeer;
          }
        } catch (err) {
          options.logger?.warn?.(`[tg] bot getChannels(${id}) failed: ${err.message}`);
        }
        return null;
      }
      for await (const dialog of tg.iterDialogs({ limit: 300 })) {
        const chat = dialog && (dialog.chat || dialog.peer);
        const chatId = chat && (chat.id !== undefined ? String(chat.id) : null);
        if (!chatId) continue;
        if (chatId === id || chatId.replace(/^-100/, '') === id.replace(/^-100/, '')) {
          const inputPeer = chat.inputPeer || null;
          if (inputPeer) { peerCache.set(id, inputPeer); return inputPeer; }
        }
      }
      return null;
    },
    async deleteMessages({ channel, ids }) {
      await tg.deleteMessagesById(await durablePeer(channel), ids);
    },
    async exportSession() { return tg.exportSession(); },
    // mtcute exposes destroy(), not close().
    async close() {
      if (typeof tg.destroy === 'function') await tg.destroy();
      else if (typeof tg.close === 'function') await tg.close();
    },
  };
  return driver;
}

function parseBotTokens(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(t => String(t || '').trim()).filter(Boolean);
  return String(raw)
    .split(/[\s,;]+/)
    .map(t => t.trim())
    .filter(t => /^\d+:[\w-]{20,}$/.test(t));
}

function parseFloodSeconds(error) {
  if (!error) return 0;
  const direct = Number(error.seconds || error.retryAfter || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const match = /FLOOD_(?:PREMIUM_)?WAIT_(\d+)/i.exec(String(error.text || error.message || error));
  return match ? Number(match[1]) : 0;
}

/**
 * Multi-bot MTProto pool driver.
 *
 * Distributes uploads and streaming downloads across multiple BotFather tokens
 * added as admins to the private archive channel(s). Each bot gets its own
 * FLOOD_WAIT cooldown so one rate-limited or revoked bot never takes down the
 * whole archive or risks a personal user account.
 *
 * Bots support up to 2 GB per message over MTProto (the 50 MB cap only applies
 * to the HTTP Bot API). If a user session is also provided, it is reserved for
 * channel creation (`createChannel`) which bots cannot perform.
 */
async function createBotPoolDriver({
  apiId = process.env.TG_API_ID,
  apiHash = process.env.TG_API_HASH,
  botTokens = [],
  session = '',
  driverFactory = null,
  logger = console,
  startAttempts = 3,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const tokens = parseBotTokens(botTokens);
  if (!tokens.length) throw new Error('createBotPoolDriver: at least one bot token is required');

  const makeDriver = driverFactory || (opts => createMtcuteDriver(opts));
  const maxStartAttempts = Math.max(1, Number(startAttempts) || 3);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    for (let attempt = 1; attempt <= maxStartAttempts; attempt += 1) {
      try {
        const driver = await makeDriver({ apiId, apiHash, botToken: tokens[i], logger });
        entries.push({ index: i, driver, floodUntilMs: 0, dead: false });
        break;
      } catch (error) {
        const waitSec = parseFloodSeconds(error);
        if (waitSec > 0 && attempt < maxStartAttempts) {
          const waitSecs = waitSec + 2;
          logger.warn?.(`[tg-pool] bot #${i + 1} start hit FLOOD_WAIT_${waitSec}, retrying in ${waitSecs}s (attempt ${attempt}/${maxStartAttempts})`);
          await sleep(waitSecs * 1000);
          continue;
        }
        logger.warn?.(`[tg-pool] bot #${i + 1} failed to start: ${error.message}`);
        break;
      }
    }
  }
  if (!entries.length) throw new Error('createBotPoolDriver: no bot clients could start');

  let userDriver = null;
  let userDriverPromise = null;
  async function getUserDriver() {
    if (!session) return null;
    if (userDriver) return userDriver;
    if (!userDriverPromise) {
      userDriverPromise = makeDriver({ apiId, apiHash, session, logger })
        .then(d => { userDriver = d; return d; })
        .catch(err => { userDriverPromise = null; throw err; });
    }
    return userDriverPromise;
  }

  let cursor = 0;
  function pickHealthy(exclude = new Set()) {
    const now = Date.now();
    for (let i = 0; i < entries.length; i += 1) {
      const idx = (cursor + i) % entries.length;
      const entry = entries[idx];
      if (exclude.has(entry.index) || entry.dead || entry.floodUntilMs > now) continue;
      cursor = (idx + 1) % entries.length;
      return entry;
    }
    return null;
  }

  function soonestCooldownError() {
    const now = Date.now();
    const cooling = entries.filter(e => !e.dead && e.floodUntilMs > now);
    if (!cooling.length) return new Error('all Telegram pool bots are unavailable');
    const waitSec = Math.max(1, Math.ceil((Math.min(...cooling.map(e => e.floodUntilMs)) - now) / 1000));
    const err = new Error(`FLOOD_WAIT_${waitSec} (all ${cooling.length} pool bots cooling down)`);
    err.seconds = waitSec;
    return err;
  }

  async function withPool(fn) {
    const tried = new Set();
    let lastError = null;
    while (tried.size < entries.length) {
      const entry = pickHealthy(tried);
      if (!entry) break;
      tried.add(entry.index);
      try {
        return await fn(entry.driver, entry);
      } catch (error) {
        lastError = error;
        const waitSec = parseFloodSeconds(error);
        if (waitSec > 0) {
          entry.floodUntilMs = Date.now() + (waitSec + 2) * 1000;
          logger.warn?.(`[tg-pool] bot #${entry.index + 1} hit FLOOD_WAIT_${waitSec}, rotating`);
          continue;
        }
        if (/AUTH_KEY_UNREGISTERED|USER_DEACTIVATED|TOKEN_INVALID|ACCESS_TOKEN/i.test(String(error.message || error))) {
          entry.dead = true;
          logger.warn?.(`[tg-pool] bot #${entry.index + 1} token dead, disabling`);
          continue;
        }
        throw error;
      }
    }
    throw lastError || soonestCooldownError();
  }

  return {
    isPool: true,
    poolSize: entries.length,
    getHealthyCount: () => {
      const now = Date.now();
      return entries.filter(e => !e.dead && e.floodUntilMs <= now).length;
    },
    async self() {
      // Bots are free tier (2 GB max per part), never Premium (4 GB).
      return withPool(async d => {
        const me = await d.self();
        return { ...me, premium: false, poolSize: entries.length };
      });
    },
    async createChannel(args) {
      const admin = await getUserDriver();
      if (!admin) {
        throw new Error('createBotPoolDriver: bots cannot create channels — set TG_SESSION or pass an existing channel cursor');
      }
      return admin.createChannel(args);
    },
    sendDocument: args => withPool(d => d.sendDocument(args)),
    resolveAccessHash: args => withPool(d => d.resolveAccessHash(args)),
    downloadDocument: args => withPool(d => d.downloadDocument(args)),
    downloadNodeStream: args => withPool(d => d.downloadNodeStream(args)),
    resolveChannel: async args => {
      const found = await withPool(d => d.resolveChannel(args)).catch(() => null);
      if (found) return found;
      const admin = await getUserDriver().catch(() => null);
      return admin ? admin.resolveChannel(args) : null;
    },
    deleteMessages: args => withPool(d => d.deleteMessages(args)),
    async exportSession() { return ''; },
    async close() {
      await Promise.allSettled([
        ...entries.map(e => (typeof e.driver.close === 'function' ? e.driver.close() : null)),
        userDriver && typeof userDriver.close === 'function' ? userDriver.close() : null,
      ]);
    },
  };
}

/**
 * Create the best Telegram driver from environment (and optional local login
 * files). Prefers the multi-bot MTProto pool when TG_BOT_TOKENS is set so
 * uploads/downloads rotate across bots instead of risking a personal account.
 */
async function createArchiveDriverFromEnv(options = {}) {
  const env = options.env || process.env;
  let localState = {};
  if (!env.TG_API_ID || !env.TG_API_HASH) {
    try { localState = JSON.parse(fs.readFileSync('.tg-login.json', 'utf8')); } catch { localState = {}; }
  }
  const apiId = env.TG_API_ID || localState.apiId;
  const apiHash = env.TG_API_HASH || localState.apiHash;
  const session = env.TG_SESSION
    || (fs.existsSync('.tg-session') ? fs.readFileSync('.tg-session', 'utf8').trim() : '');
  const botTokens = parseBotTokens(env.TG_BOT_TOKENS);

  if (!apiId || !apiHash || (!botTokens.length && !session)) {
    throw new Error('need TG_API_ID, TG_API_HASH and either TG_BOT_TOKENS or TG_SESSION');
  }
  if (botTokens.length) {
    return createBotPoolDriver({
      apiId,
      apiHash,
      botTokens,
      session,
      driverFactory: options.driverFactory,
      logger: options.logger || console,
    });
  }
  const makeDriver = options.driverFactory || createMtcuteDriver;
  return makeDriver({ apiId, apiHash, session, logger: options.logger || console });
}

module.exports = {
  createArchiveClient, createMtcuteDriver, createBotPoolDriver, createArchiveDriverFromEnv, parseBotTokens, loadMtcute,
  sha256File, slicePart, concatParts, uploadFileThrottled,
  DEFAULT_CHANNEL_MESSAGE_LIMIT, DEFAULT_CONCURRENCY,
  BIG_FILE_MIN_SIZE, MAX_UPLOAD_CHUNK, DEFAULT_UPLOAD_CHUNKS_IN_FLIGHT,
};
