'use strict';

// Parallel multipart uploader (Task 1.3). Bytes are buffered into fixed-size
// parts and uploaded with bounded concurrency through fresh presigned PUT URLs.
// No full-file temp download: memory is a function of the part window only.

const { VaultError } = require('./errors');

const MIN_PART_BYTES = 5 * 1024 * 1024;
const MAX_PARTS = 10000;
const PRIVATE_FALLBACK_COOLDOWN_MS = 5 * 60 * 1000;
let privateCooldownUntil = 0;

function isBucketUnavailableError(err) {
  const status = Number(err && err.status);
  const msg = String((err && err.message) || '');
  return status === 507 || status === 503 || status === 403 || /AccessDenied|NoSuchBucket/i.test(msg);
}

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (!ms || ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    if (signal) {
      const onAbort = () => { clearTimeout(t); reject(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false })); };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function createVaultUploader(options = {}) {
  const {
    ownerHash, itemId, fileId, mime, ext, objectKey, storage,
    signal, putImpl, maxRetries = 2,
  } = options;
  const partSize = options.partSize || envInt('VAULT_PART_SIZE_MB', 16) * 1024 * 1024;
  const concurrency = options.concurrency || envInt('VAULT_PART_CONCURRENCY', 8);
  if (!storage || typeof storage.createMultipart !== 'function') {
    throw new VaultError('storage_unavailable', 'Uploader needs a storage pool.', { retryable: false });
  }
  const key = objectKey || `vault/${ownerHash}/${itemId}/${fileId}${ext || ''}`;

  let uploadInfo = null;        // { account, uploadId }
  let uploadPromise = null;
  let aborted = false;
  let abortCalled = false;
  let finished = false;
  let totalReceived = 0;
  let nextStreamPart = 1;
  let streamBuffer = [];
  let streamBuffered = 0;
  const active = new Set();
  const pending = new Set();
  const completed = new Map();
  let inflight = 0;
  const slotWaiters = [];
  function acquireSlot() {
    if (inflight < concurrency) { inflight += 1; return Promise.resolve(); }
    return new Promise(resolve => slotWaiters.push(resolve));
  }
  function releaseSlot() {
    const next = slotWaiters.shift();
    if (next) next();
    else inflight = Math.max(0, inflight - 1);
  }

  async function ensureUpload() {
    if (uploadInfo) return uploadInfo;
    if (!uploadPromise) {
      const allowPublicFallback = process.env.VAULT_ALLOW_PUBLIC_FALLBACK !== '0';
      const skipPrivate = allowPublicFallback && Date.now() < privateCooldownUntil;
      const initialVisibility = skipPrivate ? null : 'private';
      uploadPromise = Promise.resolve(storage.createMultipart(key, { size: undefined, mime, visibility: initialVisibility }))
        .catch(async (err) => {
          if (!allowPublicFallback || initialVisibility === null) throw err;
          if (!isBucketUnavailableError(err)) throw err;
          privateCooldownUntil = Date.now() + PRIVATE_FALLBACK_COOLDOWN_MS;
          console.warn(`[vault] private bucket unavailable (${(err && err.message) || err.status}); cooling down for 5m and falling back to any available bucket`);
          return storage.createMultipart(key, { size: undefined, mime, visibility: null });
        })
        .then(info => {
          if (!info || !info.uploadId) throw new VaultError('storage_unavailable', 'Storage did not return an upload id.', { retryable: false });
          uploadInfo = info;
          return info;
        });
    }
    return uploadPromise;
  }

  async function abort() {
    if (abortCalled) return;
    abortCalled = true;
    aborted = true;
    try {
      if (uploadPromise) { try { await uploadPromise; } catch { /* nothing to abort */ } }
      if (!uploadInfo || !uploadInfo.uploadId) return;
      const { account, uploadId } = uploadInfo;
      if (account && typeof account.abort === 'function') await account.abort(key, uploadId);
      else if (typeof storage.abort === 'function') await storage.abort(key, uploadId);
    } catch { /* best effort */ }
  }

  async function presign(partNumber) {
    const info = await ensureUpload();
    const account = info.account;
    if (account && typeof account.presignPart === 'function') return account.presignPart(key, info.uploadId, partNumber);
    if (typeof storage.presignPart === 'function') return storage.presignPart(key, info.uploadId, partNumber);
    throw new VaultError('storage_unavailable', 'Storage cannot presign a part.', { retryable: false });
  }

  async function uploadPart(partNumber, bytes) {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (aborted) throw new VaultError('cancelled', 'Transfer cancelled.', { retryable: false });
      try {
        const presigned = await presign(partNumber);
        const url = typeof presigned === 'string' ? presigned : (presigned && presigned.url);
        if (!url) throw new VaultError('storage_unavailable', 'No presigned URL for part.', { retryable: true });
        const doPut = putImpl || fetch;
        const res = await doPut(url, {
          method: 'PUT',
          body: bytes,
          headers: { 'content-type': mime || 'application/octet-stream' },
          signal,
        });
        if (!res.ok) {
          const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
          if (process.env.VAULT_ALLOW_PUBLIC_FALLBACK !== '0'
            && (res.status === 403 || res.status === 507)
            && uploadInfo && uploadInfo.account && uploadInfo.account.visibility === 'private') {
            privateCooldownUntil = Date.now() + PRIVATE_FALLBACK_COOLDOWN_MS;
          }
          const err = new VaultError(retryable ? 'storage_unavailable' : 'storage_rejected',
            `Storage part upload returned ${res.status}.`, { retryable, status: res.status });
          if (retryable && res.headers && typeof res.headers.get === 'function') {
            const ra = Number(res.headers.get('retry-after'));
            if (Number.isFinite(ra) && ra >= 0) err.retryAfterMs = Math.min(ra * 1000, 5000);
          }
          throw err;
        }
        const etag = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null)
          || (presigned && presigned.etag) || `"${partNumber}"`;
        return { number: partNumber, etag: String(etag).replace(/^"|"$/g, '') };
      } catch (err) {
        lastErr = err;
        if (aborted || (err && err.code === 'cancelled')) throw new VaultError('cancelled', 'Transfer cancelled.', { retryable: false });
        const retryable = err && err.code === 'storage_unavailable' && err.retryable !== false;
        if (!retryable || attempt >= maxRetries) throw err;
        const delay = (err.retryAfterMs || 80 * (attempt + 1));
        await sleep(Math.min(delay, 5000), signal);
      }
    }
    throw lastErr;
  }

  // Adds a complete part to the bounded upload window. Returns the upload
  // promise for this part; the caller may hold it or await it.
  function schedulePart(partNumber, bytes) {
    if (aborted) return Promise.reject(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
    if (!Number.isInteger(partNumber) || partNumber < 1) {
      return Promise.reject(new VaultError('integrity_error', 'Invalid part number.', { retryable: false }));
    }
    if (finished) return Promise.reject(new VaultError('integrity_error', 'Upload already finished.', { retryable: false }));
    if (!bytes || !bytes.length) return Promise.reject(new VaultError('empty_file', 'Part is empty.', { retryable: false }));
    if (bytes.length > partSize) return Promise.reject(new VaultError('integrity_error', 'Part is larger than the part size.', { retryable: false }));
    if (completed.has(partNumber) || [...active].some(a => a.partNumber === partNumber)) {
      return Promise.reject(new VaultError('integrity_error', 'Duplicate part number.', { retryable: false }));
    }
    const slot = acquireSlot();
    const run = (async () => {
      await slot;
      const entry = { partNumber };
      entry.promise = uploadPart(partNumber, bytes).then(part => {
        completed.set(partNumber, part);
        return part;
      }).catch(async err => {
        await abort();
        throw err;
      });
      active.add(entry);
      try {
        return await entry.promise;
      } finally {
        active.delete(entry);
        releaseSlot();
      }
    })();
    pending.add(run);
    run.then(() => pending.delete(run), () => pending.delete(run));
    // Prevent an unobserved rejection when the caller does not await immediately.
    run.catch(() => {});
    return run;
  }

  // Ranged mode: the source already fixed the part boundary.
  function putRange(partNumber, bytes) {
    totalReceived += bytes ? bytes.length : 0;
    return schedulePart(partNumber, bytes);
  }

  // Stream mode: buffer chunks until a full part is available.
  async function write(chunk) {
    if (!chunk || !chunk.length) return;
    streamBuffer.push(chunk);
    streamBuffered += chunk.length;
    totalReceived += chunk.length;
    if (totalReceived > maxBytesCap()) {
      await abort();
      throw new VaultError('too_large', 'Source is larger than the allowed size.');
    }
    while (streamBuffered >= partSize) {
      const joined = streamBuffer.length === 1 ? streamBuffer[0] : Buffer.concat(streamBuffer, streamBuffered);
      const part = joined.subarray(0, partSize);
      const rest = joined.subarray(partSize);
      streamBuffer = rest.length ? [rest] : [];
      streamBuffered = rest.length;
      const p = schedulePart(nextStreamPart++, Buffer.from(part));
      p.catch(() => {});
    }
  }

  let maxBytes = Infinity;
  function maxBytesCap() { return maxBytes; }
  function setLimit(bytes) { maxBytes = Number(bytes) || Infinity; }

  async function finish({ totalSize } = {}) {
    if (aborted) throw new VaultError('cancelled', 'Transfer cancelled.', { retryable: false });
    if (finished) throw new VaultError('internal', 'Uploader already finished.');
    try {
      if (totalSize !== undefined && totalSize !== null && Number.isFinite(Number(totalSize))
        && totalReceived !== Number(totalSize)) {
        throw new VaultError('integrity_error', 'Upload received a different number of bytes than the source declared.', { retryable: false });
      }
      if (totalReceived === 0) throw new VaultError('empty_file', 'The source returned an empty file.', { retryable: false });
      if (streamBuffered > 0) {
        const tail = streamBuffer.length === 1 ? streamBuffer[0] : Buffer.concat(streamBuffer, streamBuffered);
        streamBuffer = [];
        streamBuffered = 0;
        schedulePart(nextStreamPart++, Buffer.from(tail)).catch(() => {});
      }
      // Wait for every scheduled upload; the first failure wins.
      while (pending.size) {
        const settled = await Promise.allSettled([...pending]);
        const failed = settled.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
      const parts = [...completed.values()].sort((a, b) => a.number - b.number);
      if (!parts.length) throw new VaultError('empty_file', 'The source returned an empty file.', { retryable: false });
      if (parts.length > MAX_PARTS) throw new VaultError('too_many_parts', 'File needs too many upload parts.', { retryable: false });
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].number !== i + 1) {
          throw new VaultError('integrity_error', 'Upload parts are not contiguous.', { retryable: false });
        }
      }
      const info = await ensureUpload();
      const account = info.account;
      let result;
      if (account && typeof account.complete === 'function') result = await account.complete(key, info.uploadId, parts);
      else if (typeof storage.complete === 'function') result = await storage.complete(key, info.uploadId, parts);
      else throw new VaultError('storage_unavailable', 'Storage cannot complete the upload.', { retryable: false });
      finished = true;
      const etag = result && result.etag ? String(result.etag).replace(/^"|"$/g, '') : null;
      return {
        key, objectKey: key, accountId: account ? account.id : (info.accountId || null),
        uploadId: info.uploadId, etag, size: totalReceived, parts,
      };
    } catch (err) {
      await abort();
      throw err;
    }
  }

  return {
    key, partSize, concurrency,
    putRange, write, finish, abort, setLimit,
    get received() { return totalReceived; },
    get aborted() { return aborted; },
  };
}

module.exports = { createVaultUploader, MIN_PART_BYTES, MAX_PARTS };
