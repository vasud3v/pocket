'use strict';

// Ticket-gated delivery (Tasks 2.3, 2.4, 3.3). Mounted in the existing hub.
// Fast path: 307 to a short-lived signed private storage URL with safe response
// overrides. Proxy path: stream through the hub using a signed request, used
// only for HLS, plans with delivery_bps > 0, or when redirect delivery is off.

const http = require('http');
const https = require('https');
const { verifyTicket } = require('./tickets');
const { createThrottle } = require('./usage');
const plans = require('./plans');

const INLINE_TYPES = /^(video\/|audio\/|image\/(png|jpeg|gif|webp|avif)$|application\/pdf$)/i;
const MAX_SIGNED_TTL_SECONDS = 900;

function backend() { return require('../dbAdapter'); }

function sanitizeName(name) {
  const clean = String(name || 'vault-file')
    .replace(/[\u0000-\u001f\u007f"\\/:*?<>|]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .replace(/[. ]+$/g, '');
  return clean || 'vault-file';
}

function contentDisposition(name, mime, kind) {
  const safe = sanitizeName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  const inline = kind !== 'download' && INLINE_TYPES.test(String(mime || ''));
  const type = inline ? 'inline' : 'attachment';
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function deliveryHeaders(file, kind) {
  const name = file.original_name || (file.name ? `${file.name}` : 'vault-file');
  const mime = String(file.mime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const inlineOk = kind !== 'download' && INLINE_TYPES.test(mime);
  const enforcedType = inlineOk ? mime : (/^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : 'application/octet-stream');
  return {
    'Content-Type': enforcedType,
    'Content-Disposition': contentDisposition(name, mime, kind),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Accept-Ranges': 'bytes',
  };
}

function parseRange(header, size) {
  if (!header) return { kind: 'full' };
  const value = String(header).trim();
  if (value.includes(',')) return { kind: 'invalid' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m) return { kind: 'invalid' };
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return { kind: 'invalid' };
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'invalid' };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { kind: 'invalid' };
  end = Math.min(end, size - 1);
  return { kind: 'range', start, end };
}

function planCache() {
  return new Map();
}

async function planForOwner(owner, db, now, cache) {
  if (cache) {
    const hit = cache.get(owner);
    if (hit && now - hit.at < 30000) return hit.plan;
  }
  const [planRows, membership] = await Promise.all([db.vaultPlans(), db.vaultMembership(owner)]);
  const plan = plans.resolvePlan(membership, planRows, now);
  if (cache) cache.set(owner, { plan, at: now });
  return plan;
}

function sendEmpty(res, status, headers) {
  for (const [k, v] of Object.entries(headers || {})) res.setHeader(k, v);
  res.status(status).end();
}

// A signed storage request to the provider, streamed back to the client.
// Follows 301/302/303/307/308 redirects (Hugging Face always redirects signed
// bucket GETs to its CDN), preserving Range and stripping Authorization on
// cross-origin hops. Aborts upstream if the client disconnects.
function proxyFromStorage(req, res, signed, { headers, throttle, rangeHeader, method }) {
  return new Promise((resolve) => {
    let activeReq = null;
    let clientClosed = false;
    const onClose = () => {
      clientClosed = true;
      if (activeReq) { try { activeReq.destroy(); } catch { /* ignore */ } }
    };
    req.on('close', onClose);
    const finish = () => {
      req.removeListener('close', onClose);
      try { res.end(); } catch { /* ignore */ }
      resolve();
    };
    const fail = (status) => {
      req.removeListener('close', onClose);
      if (!res.headersSent) sendEmpty(res, status, { 'Cache-Control': 'private, no-store' });
      else { try { res.destroy(); } catch { /* ignore */ } }
      resolve();
    };

    const doRequest = (targetUrl, reqHeaders, hops) => {
      if (clientClosed) return resolve();
      let parsed;
      try { parsed = new URL(targetUrl); } catch { return fail(502); }
      const mod = parsed.protocol === 'https:' ? https : http;
      const upstreamHeaders = { ...reqHeaders };
      if (rangeHeader) upstreamHeaders.Range = rangeHeader;
      const up = mod.request({
        protocol: parsed.protocol, host: parsed.hostname, port: parsed.port || undefined,
        path: parsed.pathname + parsed.search, method: method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
      }, (upRes) => {
        const code = upRes.statusCode || 200;
        const loc = upRes.headers.location;
        if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && loc && hops < 5) {
          upRes.resume();
          let nextUrl;
          try { nextUrl = new URL(loc, targetUrl).toString(); } catch { return fail(502); }
          const nextHeaders = { ...reqHeaders };
          try {
            if (new URL(nextUrl).origin !== parsed.origin) {
              delete nextHeaders.Authorization;
              delete nextHeaders.authorization;
            }
          } catch { /* ignore */ }
          return doRequest(nextUrl, nextHeaders, hops + 1);
        }
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        const passthrough = ['content-range', 'content-length', 'etag', 'last-modified', 'content-type'];
        for (const name of passthrough) {
          if (upRes.headers[name] !== undefined && name !== 'content-type') res.setHeader(name, upRes.headers[name]);
        }
        res.statusCode = code;
        upRes.on('error', () => fail(502));
        if (method === 'HEAD' || !upRes.pipe) { upRes.resume(); return finish(); }
        if (!throttle) {
          upRes.on('end', finish);
          upRes.pipe(res);
          return;
        }
        (async () => {
          try {
            for await (const chunk of upRes) {
              await throttle(chunk.length);
              if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
            }
          } catch { /* client or upstream closed */ }
          finish();
        })();
      });
      activeReq = up;
      up.on('error', () => fail(502));
      up.end();
    };

    doRequest(signed.url, signed.headers || {}, 0);
  });
}

function registerVaultDelivery(app, options = {}) {
  const nowFn = options.now || Date.now;
  const env = options.env || process.env;
  const getDb = () => options.db || backend();
  const cache = options.planCache || planCache();

  async function loadTicket(req, res) {
    const token = String(req.params.ticket || '');
    const now = nowFn();
    const ticket = verifyTicket(token, { secret: options.secret !== undefined ? options.secret : env.VAULT_URL_SECRET, now, production: env.NODE_ENV === 'production' });
    if (!ticket) { sendEmpty(res, 404, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); return null; }
    if (ticket.exp - now < 2000) {
      sendEmpty(res, 401, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      return null;
    }
    const db = getDb();
    const file = await db.getFile(ticket.fid);
    const item = await db.vaultGetItem(ticket.item, ticket.oid, { includeDeleted: true });
    if (!file || file.visibility === 'public' || !file.vault_item_id || file.vault_item_id !== ticket.item
      || !item || item.owner_hash !== ticket.oid || item.deleted_at || item.status === 'takedown'
      || file.deleted_at) {
      sendEmpty(res, 404, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      return null;
    }
    return { ticket, file, item, db, now };
  }

  // Read-only WebDAV (Task 6.1) mounts on the same hub origin.
  require('./webdav').registerVaultWebdav(app, { ...options, db: getDb() });

  app.get('/vault/media/:ticket', async (req, res) => {
    try {
      const ctx = await loadTicket(req, res);
      if (!ctx) return;
      const { ticket, file, now } = ctx;
      const storage = options.storage || require('../storage').getStorage();
      const usePreview = ticket.kind === 'stream'
        && req.query.original !== '1'
        && file.preview_status === 'ready'
        && Boolean(file.preview_key);
      const deliveryFile = usePreview
        ? {
          ...file,
          object_key: file.preview_key,
          mime: file.preview_mime || 'video/mp4',
          size: Number(file.preview_size) || Number(file.size) || 0,
        }
        : file;
      const isRawTsStream = ticket.kind === 'stream'
        && !usePreview
        && (/\.(ts|mts|m2ts)$/i.test(String(deliveryFile.name || ''))
          || /^video\/(mp2t|mpeg2-ts|ts)$/i.test(String(deliveryFile.mime || '')));
      const headers = deliveryHeaders(deliveryFile, ticket.kind === 'download' ? 'download' : 'stream');
      const plan = await planForOwner(ticket.oid, ctx.db, now, cache);
      const size = Number(deliveryFile.size) || 0;

      if (req.method === 'HEAD') {
        if (!size) { sendEmpty(res, 503, { 'Cache-Control': 'private, no-store' }); return; }
        res.setHeader('Content-Length', String(size));
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        res.status(200).end();
        return;
      }

      // Discord-backed small Vault files (<= 20 MiB): refresh the CDN URL and
      // redirect with safe delivery headers.
      if (file.storage === 'discord' && typeof storage.resolve === 'function') {
        const url = await storage.resolve(file);
        if (url) {
          res.setHeader('Location', url);
          for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
          res.status(307).end();
          return;
        }
        sendEmpty(res, 503, { 'Cache-Control': 'private, no-store' });
        return;
      }

      const remaining = Math.floor((ticket.exp - now) / 1000);
      // Proxy raw .ts streams (and explicit ?proxy=1) same-origin so mpegts.js
      // fetch() never fails CORS on a cross-origin 307 redirect to Hugging Face.
      const redirectAllowed = env.VAULT_REDIRECT_DELIVERY !== '0'
        && ticket.kind !== 'hls'
        && req.query.proxy !== '1'
        && !isRawTsStream
        && !(plan.deliveryBps > 0);
      if (redirectAllowed && typeof storage.vaultSignedUrl === 'function') {
        const expires = Math.max(1, Math.min(remaining, MAX_SIGNED_TTL_SECONDS));
        const url = storage.vaultSignedUrl(deliveryFile, {
          expires,
          responseContentDisposition: headers['Content-Disposition'],
          responseContentType: headers['Content-Type'],
        });
        if (url) {
          res.setHeader('Location', url);
          for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
          res.status(307).end();
          return;
        }
      }

      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const parsed = parseRange(rangeHeader, size);
        if (parsed.kind === 'invalid') {
          res.setHeader('Content-Range', `bytes */${size}`);
          sendEmpty(res, 416, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
          return;
        }
      }
      if (typeof storage.vaultSignedRequest !== 'function') {
        sendEmpty(res, 503, { 'Cache-Control': 'private, no-store' });
        return;
      }
      const signed = storage.vaultSignedRequest(deliveryFile, {
        range: rangeHeader || undefined, method: req.method,
        responseContentDisposition: headers['Content-Disposition'],
        responseContentType: headers['Content-Type'],
      });
      if (!signed || !signed.url) { sendEmpty(res, 503, { 'Cache-Control': 'private, no-store' }); return; }
      const throttle = plan.deliveryBps > 0
        ? createThrottle({ rate: plan.deliveryBps, sleep: options.sleep }).take
        : null;
      await proxyFromStorage(req, res, signed, { headers, throttle, rangeHeader, method: req.method });
    } catch (err) {
      if (!res.headersSent) sendEmpty(res, 404, { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
      else { try { res.end(); } catch { /* ignore */ } }
    }
  });
}

module.exports = {
  registerVaultDelivery, contentDisposition, deliveryHeaders, parseRange, INLINE_TYPES,
};
