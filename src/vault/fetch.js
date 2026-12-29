'use strict';

// Guarded source fetch (Task 1.2). One ranged GET probes the source; a 206
// enters ranged mode and a 200 becomes a single stream. No HEAD request, no
// temp files, and every connection is pinned to the address validated by the
// SSRF guard. Redirects are followed manually and revalidated hop by hop.

const http = require('http');
const https = require('https');
const net = require('net');
const { resolveSafeTarget } = require('./ssrf');
const { VaultError } = require('./errors');

const USER_AGENT = 'MewPocketVault/1.0';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseContentRange(value) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value || '').trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? null : Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  if (total !== null && (!Number.isFinite(total) || total <= end)) return null;
  return { start, end, total };
}

function sanitizeFilename(raw, fallback) {
  let name = String(raw || '').split(/[\\/]/).pop() || '';
  name = name.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').trim();
  name = name.replace(/[. ]+$/g, '');
  if (name.length > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 11 ? name.slice(dot) : '';
    name = name.slice(0, 180 - ext.length) + ext;
  }
  if (!name || name === '.' || name === '..') return fallback || 'vault-file';
  return name;
}

function filenameFromDisposition(value) {
  const header = String(value || '');
  if (!header) return null;
  let m = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (m) {
    try { return decodeURIComponent(m[2].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  m = /filename\s*=\s*"([^"]+)"/i.exec(header) || /filename\s*=\s*([^;\s]+)/i.exec(header);
  return m ? m[1].trim() : null;
}

function filenameFromUrl(url) {
  try {
    const base = new URL(url).pathname.split('/').filter(Boolean).pop();
    return base ? decodeURIComponent(base) : null;
  } catch { return null; }
}

function sanitizeMime(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  return /^[\w.+-]+\/[\w.+-]+$/.test(raw) ? raw : 'application/octet-stream';
}

function extensionOf(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(String(name || ''));
  return m ? `.${m[1].toLowerCase()}` : '';
}

function makeAgent(target, concurrency, lookup) {
  const mod = target.url.startsWith('https:') ? https : http;
  const opts = {
    keepAlive: true,
    maxSockets: Math.max(2, concurrency),
    maxFreeSockets: Math.max(2, concurrency),
    lookup,
  };
  return new mod.Agent(opts);
}

function pinnedLookup(target) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    if (options && options.all) return cb(null, [{ address: target.address, family: target.family }]);
    return cb(null, target.address, target.family);
  };
}

// One request to one validated target. Resolves with { req, res } on headers.
// idleMs destroys the socket when no bytes arrive; totalMs bounds the whole body.
function requestOnce(target, { headers, method = 'GET', agent, idleMs, totalMs, signal }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(target.url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: parsed.protocol,
      host: parsed.hostname,
      port: target.port,
      path: parsed.pathname + parsed.search,
      method,
      headers,
      agent,
      servername: net.isIP(target.host) ? undefined : target.host,
      lookup: pinnedLookup(target),
    });
    let settled = false;
    let idleTimer = null;
    let totalTimer = null;
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      cleanup();
      if (!settled) { settled = true; try { req.destroy(); } catch { /* ignore */ } reject(err); }
    };
    const touch = () => {
      if (!idleMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new VaultError('source_unavailable', 'Source read timed out.', { retryable: true })), idleMs);
      if (idleTimer.unref) idleTimer.unref();
    };
    const onAbort = () => fail(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (totalMs) {
      totalTimer = setTimeout(() => fail(new VaultError('source_unavailable', 'Source fetch exceeded its time budget.', { retryable: true })), totalMs);
      if (totalTimer.unref) totalTimer.unref();
    }
    req.on('error', err => fail(new VaultError('source_unavailable', err.message || 'Source request failed.', { retryable: true })));
    req.on('response', res => {
      // Do not attach a 'data' listener here: that switches the stream to flowing
      // mode and would drop bytes before the caller attaches its reader.
      res.on('error', err => fail(new VaultError('source_unavailable', err.message || 'Source stream failed.', { retryable: true })));
      res.on('close', cleanup);
      if (!settled) { settled = true; resolve({ req, res }); }
    });
    req.end();
  });
}

function destroyPair(req, res) {
  try { if (res) res.destroy(); } catch { /* ignore */ }
  try { if (req) req.destroy(); } catch { /* ignore */ }
}

async function openRedirected(startUrl, headers, opts) {
  let current = startUrl;
  const seen = new Set();
  const maxRedirects = opts.maxRedirects;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await resolveSafeTarget(current, {
      resolve: opts.resolve,
      allowPrivate: opts.allowPrivate,
      allowedPorts: opts.allowedPorts,
    });
    const agent = makeAgent(target, opts.concurrency || 8, pinnedLookup(target));
    const { req, res } = await requestOnce(target, {
      headers,
      agent,
      idleMs: opts.idleMs,
      totalMs: opts.remainingMs(),
      signal: opts.signal,
    });
    if (REDIRECTS.has(res.statusCode)) {
      const location = res.headers.location;
      destroyPair(req, res);
      if (!location) throw new VaultError('blocked_target', 'Redirect without a target.', { reason: 'redirect_missing' });
      const next = new URL(location, current);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new VaultError('blocked_target', 'Redirect to an unsupported scheme.', { reason: 'scheme' });
      }
      if (seen.has(next.toString())) throw new VaultError('blocked_target', 'Redirect loop.', { reason: 'redirect_loop' });
      seen.add(current);
      current = next.toString();
      continue;
    }
    return { target, req, res, finalUrl: current };
  }
  throw new VaultError('blocked_target', 'Too many redirects.', { reason: 'redirect_limit' });
}

function classifyStatus(res) {
  const status = res.statusCode;
  if (status === 401 || status === 403) return new VaultError('source_denied', `Source returned ${status}.`, { status });
  if (status === 404 || status === 410) return new VaultError('source_missing', `Source returned ${status}.`, { status });
  if (status === 429 || (status >= 500 && status <= 599)) {
    return new VaultError('source_unavailable', `Source returned ${status}.`, {
      retryable: true, status, retryAfterMs: res.headers['retry-after'],
    });
  }
  if (status >= 400) return new VaultError('source_rejected', `Source returned ${status}.`, { status });
  return new VaultError('source_rejected', `Unexpected source status ${status}.`, { status });
}

function parseRetryAfter(value) {
  if (value === undefined) return 0;
  const secs = Number(Array.isArray(value) ? value[0] : value);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 5 * 60 * 1000);
  const when = Date.parse(String(value));
  return Number.isFinite(when) ? Math.max(0, Math.min(when - Date.now(), 5 * 60 * 1000)) : 0;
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

// Reads a response body into memory, bounded by maxLen and idle time.
function readBody(req, res, expectedBytes, opts) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let idleTimer = null;
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
    };
    const finish = (err, buf) => {
      cleanup();
      if (err) { destroyPair(req, res); reject(err); return; }
      resolve(buf);
    };
    const onAbort = () => finish(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
    if (opts.signal) {
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const touch = () => {
      if (!opts.idleMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(new VaultError('source_unavailable', 'Source read timed out.', { retryable: true })), opts.idleMs);
      if (idleTimer.unref) idleTimer.unref();
    };
    touch();
    res.on('data', chunk => {
      touch();
      if (expectedBytes !== null && total + chunk.length > expectedBytes + 1) {
        finish(new VaultError('integrity_error', 'Source sent more bytes than requested.', { retryable: false }));
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
      if (expectedBytes !== null && total >= expectedBytes) {
        const buf = Buffer.concat(chunks, total);
        finish(null, buf.length > expectedBytes ? buf.subarray(0, expectedBytes) : buf);
      }
    });
    res.on('end', () => {
      const buf = Buffer.concat(chunks, total);
      if (expectedBytes !== null && buf.length !== expectedBytes) {
        finish(new VaultError('integrity_error', 'Source range ended early.', { retryable: false }));
        return;
      }
      finish(null, buf);
    });
    res.on('error', err => finish(new VaultError('source_unavailable', err.message || 'Source stream failed.', { retryable: true })));
  });
}

async function openVaultSource(options = {}) {
  const {
    url, maxBytes = Number.MAX_SAFE_INTEGER, partSize = envInt('VAULT_RANGE_PART_BYTES', 16 * 1024 * 1024),
    concurrency = 8, signal, idleMs = envInt('VAULT_FETCH_IDLE_MS', 30000),
    totalMs = envInt('VAULT_FETCH_TOTAL_MS', 60 * 60 * 1000), forceStream = false,
  } = options;
  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, totalMs - (Date.now() - startedAt));
  const common = {
    resolve: options.resolve, allowPrivate: options.allowPrivate, allowedPorts: options.allowedPorts,
    concurrency, idleMs, signal, remainingMs,
    maxRedirects: options.maxRedirects ?? envInt('VAULT_MAX_REDIRECTS', 5),
  };
  const baseHeaders = {
    'accept-encoding': 'identity',
    'user-agent': USER_AGENT,
  };
  if (!forceStream) baseHeaders.range = `bytes=0-${partSize - 1}`;

  let opened = null;
  let attempt = 0;
  for (;;) {
    try {
      opened = await openRedirected(url, baseHeaders, common);
      const status = opened.res.statusCode;
      if (status !== 200 && status !== 206) {
        const err = classifyStatus(opened.res);
        destroyPair(opened.req, opened.res);
        if (err.retryable && attempt < 2) {
          attempt += 1;
          await sleep(parseRetryAfter(opened.res.headers['retry-after']) || 150 * attempt, signal);
          continue;
        }
        throw err;
      }
      // Force-stream must not accept a partial 206 as the whole file.
      if (forceStream && status === 206) {
        const cr = parseContentRange(opened.res.headers['content-range']);
        if (!cr || cr.start !== 0 || cr.total === null || cr.end !== cr.total - 1) {
          destroyPair(opened.req, opened.res);
          throw new VaultError('source_unavailable', 'Source did not return a full body.', { retryable: true });
        }
      }
      break;
    } catch (err) {
      if (err && err.code === 'cancelled') throw err;
      if (err && err.code === 'blocked_target') throw err;
      if (err && err.code === 'source_denied') throw err;
      if (err && err.code === 'source_missing') throw err;
      if (err && err.code === 'source_rejected') throw err;
      if (attempt < 2) { attempt += 1; await sleep(150 * attempt, signal); continue; }
      throw err;
    }
  }

  const { req, res, finalUrl } = opened;
  const headers = res.headers;
  const dispositionName = filenameFromDisposition(headers['content-disposition']);
  const filename = sanitizeFilename(dispositionName || filenameFromUrl(finalUrl) || 'vault-file');
  const mime = sanitizeMime(headers['content-type']);
  const totalTimer = setTimeout(() => destroyPair(req, res), remainingMs());
  if (totalTimer.unref) totalTimer.unref();
  const close = () => {
    clearTimeout(totalTimer);
    destroyPair(req, res);
  };

  if (res.statusCode === 206) {
    const cr = parseContentRange(headers['content-range']);
    if (!cr || cr.start !== 0) {
      close();
      throw new VaultError('source_unavailable', 'Source returned a malformed Content-Range.', { retryable: true });
    }
    const totalSize = cr.total;
    if (totalSize === null) {
      close();
      throw new VaultError('source_unavailable', 'Source did not report the total size.', { retryable: true });
    }
    if (totalSize > maxBytes) {
      close();
      throw new VaultError('too_large', 'Source is larger than the allowed size.');
    }
    const length = Math.min(cr.end - cr.start + 1, totalSize);
    const first = await readBody(req, res, length, { idleMs, signal });
    const etag = headers.etag && !/^W\//.test(headers.etag) ? headers.etag : null;
    const validator = etag || headers['last-modified'] || null;
    const ifRangeKey = etag ? 'etag' : 'last-modified';

    async function fetchRange(start, end) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end >= totalSize) {
        throw new VaultError('integrity_error', 'Range outside the source size.', { retryable: false });
      }
      let lastErr = null;
      for (let tries = 0; tries <= 2; tries++) {
        try {
          const rangeHeaders = {
            ...baseHeaders,
            range: `bytes=${start}-${end}`,
          };
          if (validator) rangeHeaders['if-range'] = validator;
          const hop = await openRedirected(url, rangeHeaders, common);
          const r = hop.res;
          if (r.statusCode === 200) {
            destroyPair(hop.req, r);
            throw new VaultError('integrity_error', 'Source ignored the range or the file changed.', { retryable: false });
          }
          if (r.statusCode !== 206) {
            const err = classifyStatus(r);
            destroyPair(hop.req, r);
            throw err;
          }
          const cr = parseContentRange(r.headers['content-range']);
          const expectedLen = end - start + 1;
          const currentValidator = ifRangeKey === 'etag'
            ? (r.headers.etag && !/^W\//.test(r.headers.etag) ? r.headers.etag : null)
            : (r.headers['last-modified'] || null);
          if (!cr || cr.start !== start || cr.end !== end || cr.total !== totalSize
            || (validator && currentValidator && currentValidator !== validator)) {
            destroyPair(hop.req, r);
            throw new VaultError('integrity_error', 'Source range did not match the request.', { retryable: false });
          }
          const buf = await readBody(hop.req, r, expectedLen, { idleMs, signal });
          if (buf.length !== expectedLen) {
            throw new VaultError('integrity_error', 'Source range size mismatch.', { retryable: false });
          }
          return buf;
        } catch (err) {
          lastErr = err;
          if (err && (err.code === 'cancelled' || err.code === 'blocked_target' || err.code === 'integrity_error'
            || err.code === 'source_denied' || err.code === 'source_missing' || err.code === 'source_rejected')) throw err;
          if (err && err.code === 'too_large') throw err;
          if (tries < 2) {
            const delay = (err && err.retryAfterMs) || 120 * (tries + 1);
            await sleep(Math.min(delay, 5000), signal);
            continue;
          }
        }
      }
      throw lastErr || new VaultError('source_unavailable', 'Range fetch failed.', { retryable: true });
    }

    return {
      mode: 'ranged', totalSize, etag: etag || null, validator, mime, filename,
      first, fetchRange, close,
    };
  }

  // 200: single-stream mode.
  const declared = Number(headers['content-length']);
  const totalSize = Number.isFinite(declared) && declared >= 0 ? declared : null;
  if (totalSize !== null && totalSize > maxBytes) {
    close();
    throw new VaultError('too_large', 'Source is larger than the allowed size.');
  }
  let consumed = 0;
  const source = res;
  let streamIdle = null;
  let streamFailed = null;
  const touchStream = () => {
    if (!idleMs) return;
    if (streamIdle) clearTimeout(streamIdle);
    streamIdle = setTimeout(() => {
      streamFailed = new VaultError('source_unavailable', 'Source read timed out.', { retryable: true });
      source.destroy();
    }, idleMs);
    if (streamIdle.unref) streamIdle.unref();
  };
  const stream = (async function* () {
    touchStream();
    try {
      for await (const chunk of source) {
        touchStream();
        consumed += chunk.length;
        if (consumed > maxBytes) {
          throw new VaultError('too_large', 'Source is larger than the allowed size.');
        }
        yield chunk;
      }
      if (streamFailed) throw streamFailed;
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw streamFailed || new VaultError('source_unavailable', 'Source stream failed.', { retryable: true });
    } finally {
      if (streamIdle) clearTimeout(streamIdle);
      clearTimeout(totalTimer);
    }
  })();
  return {
    mode: 'stream', stream, totalSize, etag: null, mime, filename, close,
  };
}

module.exports = {
  openVaultSource,
  sanitizeFilename,
  filenameFromDisposition,
  filenameFromUrl,
  sanitizeMime,
  parseContentRange,
  extensionOf,
};
