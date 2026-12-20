'use strict';

// Derivatives for files on the plain Discord path (≤ 20 MB).
//
// Only the bucket path used to convert anything, which left a 12 MB .mkv or a
// .ts transport stream unplayable forever: too small for the bucket, and never
// queued for a transcode. The conversion itself is the same work - the only
// difference is where the bytes live, so this builds the three functions the
// derivative worker needs (read a head, fetch the source, store the result) on
// top of the storage adapter instead of a bucket account.

const path = require('path');
const fs = require('fs');

const db = require('./dbAdapter');
const { config } = require('./config');
const mediaCache = require('./mediaCache');
const { enqueueDerive, derivativePlan } = require('./derivative');
const { extOf } = require('./util');

const MINUTE = 60 * 1000;

// The bytes of a stored file, as fetchable URL + headers. Resolved fresh for
// every job: attachment URLs expire, and a row may have been rewritten since
// the upload finished.
async function sourceFor(row) {
  const { getStorage } = require('./storage');
  const { url, headers } = await getStorage().resolveRequest(row, { method: 'GET' });
  if (/^https?:/i.test(url)) return { url, headers: headers || {} };
  const base = String(config.baseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');
  return { url: `${base}${url.startsWith('/') ? '' : '/'}${url}`, headers: headers || {} };
}

async function readHead(row, length = 64 * 1024) {
  const { url, headers } = await sourceFor(row);
  const res = await fetch(url, {
    headers: { ...headers, range: `bytes=0-${length - 1}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!res.ok && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`derivative head fetch failed (${res.status})`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return buffer.subarray(0, length);
}

async function fetchSource(row, dest) {
  const { url, headers } = await sourceFor(row);
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15 * MINUTE) });
  if (!res.ok || !res.body) throw new Error(`derivative source fetch failed (${res.status})`);
  await new Promise((resolve, reject) => {
    const sink = fs.createWriteStream(dest);
    sink.once('finish', resolve);
    sink.once('error', reject);
    // The reader may be a web stream; pipe through a helper that understands both.
    const body = res.body;
    if (typeof body.pipe === 'function') body.pipe(sink);
    else {
      (async () => {
        try {
          for await (const chunk of body) sink.write(Buffer.from(chunk));
          sink.end();
        } catch (err) {
          sink.destroy(err);
        }
      })();
    }
  });
}

// A converted preview becomes its own stored file. What comes back is enough to
// serve it (url), to find it again (attachment id) and to delete it later.
async function storePreview(row, localPath, mime) {
  const { getStorage } = require('./storage');
  const stem = String(row.original_name || row.name || 'file').replace(/\.[A-Za-z0-9]{1,8}$/, '') || 'file';
  const ext = extOf(`x.${mime === 'video/mp4' ? 'mp4' : 'jpg'}`) || 'mp4';
  const stored = await getStorage().upload({
    filePath: localPath,
    originalName: `${stem}.preview.${ext}`,
    mime,
  });
  const size = Number(stored.size) || fs.statSync(localPath).size;
  return {
    key: String(stored.attachmentId || stored.objectKey || `${row.name}.preview`),
    url: stored.cdnUrl || stored.url,
    size,
    extra: {
      bot_id: stored.botId || null,
      channel_id: stored.channelId || null,
      message_id: stored.messageId || null,
      attachment_id: stored.attachmentId || null,
    },
  };
}

// Queue the conversion for a freshly recorded file, if its format needs one.
// Fire and forget: it runs behind the upload, and a failure leaves the original
// serving exactly as before.
function queueForFile(row) {
  if (!row || !row.name) return false;
  // Callers may hand over a database row (snake_case) or a plain object.
  const originalName = row.original_name || row.originalName || row.name;
  const plan = derivativePlan({
    mime: row.mime,
    originalName: originalName,
    size: row.size,
    expiresAt: row.expires_at || null,
  });
  if (!plan) return false;

  const name = row.name;
  const refresh = async () => db.getFile(name);

  const queued = enqueueDerive({
    name,
    key: name,
    plan,
    size: row.size,
    stillExists: async () => Boolean(await refresh()),
    readHead: async () => readHead(await refresh() || row),
    fetchSource: async dest => fetchSource(await refresh() || row, dest),
    putObject: async (objectKey, mime, localPath) => storePreview(await refresh() || row, localPath, mime),
    onReady: async ({ previewKey, previewMime, previewUrl, previewSize, renditions, storage }) => {
      try {
        // The storage handle travels inside the rendition list: that column
        // already exists, and it is what delete needs to remove the preview
        // attachment along with the file.
        const list = Array.isArray(renditions) ? renditions.slice() : [];
        if (list.length && storage) list[0] = { ...list[0], storage };
        await db.setFilePreview(name, {
          previewKey,
          previewMime,
          previewUrl,
          previewSize,
          previewRenditions: list.length ? list : renditions,
          status: 'ready',
        });
        // The serving cache holds the pre-derivative row: drop it so the player
        // picks up the new bytes on the next request.
        await mediaCache.invalidate(name);
        // Pre-render the seek-bar storyboard so the first hover is instant.
        try { require('./storyboard').warm(name).catch(() => {}); } catch { /* optional */ }
      } catch (err) {
        console.error('derivative save failed:', err);
      }
    },
    onSkip: async () => {
      try {
        await db.setFilePreview(name, { status: 'skipped' });
        await mediaCache.invalidate(name);
        // No conversion needed, but the storyboard still gets pre-rendered.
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
  if (queued) {
    // The SQLite adapter returns nothing here while the Supabase one returns a
    // promise, so the call is wrapped instead of chained.
    Promise.resolve().then(() => db.setFilePreview(name, { status: 'pending' })).catch(() => {});
  }
  return queued;
}

// The durable queue rebuilds the job from the file row it found unfinished.
require('./derivative').registerQueuer((file) => {
  if (!file || file.storage === 'hf') return false;
  return queueForFile(file);
});

module.exports = { queueForFile, sourceFor, storePreview };
