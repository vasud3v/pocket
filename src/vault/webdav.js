'use strict';

// Read-only WebDAV (Task 6.1). Mounted from registerVaultDelivery in the
// existing hub on the same origin. Auth is HTTP Basic with a personal API
// token as the password (any username). Only OPTIONS, PROPFIND, GET and HEAD
// are allowed; no PUT/DELETE, and GET always streams through the hub so quota,
// takedown and optional throttling are enforced.

const http = require('http');
const https = require('https');
const express = require('express');
const apiTokens = require('../apiTokens');
const plans = require('./plans');
const { parseRange, deliveryHeaders } = require('./delivery');
const { createThrottle } = require('./usage');

function basicToken(req) {
  const m = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization || '').trim());
  if (!m) return null;
  let decoded;
  try { decoded = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return null; }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return decoded.slice(idx + 1);
}

async function ownerForRequest(req) {
  const token = basicToken(req);
  if (!token) return null;
  if (req.user && req.user.userhash) {
    const resolved = await apiTokens.resolveRequestToken(req).catch(() => null);
    if (resolved && resolved.user && resolved.user.userhash === req.user.userhash) return req.user.userhash;
  }
  if (!apiTokens.TOKEN_RE.test(token)) return null;
  const db = require('../dbAdapter');
  const row = await db.findApiTokenByHash(apiTokens.hashToken(token));
  if (!row) return null;
  const user = await db.findUserById(row.user_id);
  return user ? user.userhash : null;
}

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function propResponse(href, { collection = false, name = '', size = 0, mime = 'application/octet-stream', mtime = null } = {}) {
  const resType = collection ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>';
  const sizeXml = collection ? '' : `<D:getcontentlength>${Number(size) || 0}</D:getcontentlength><D:getcontenttype>${xmlEscape(mime)}</D:getcontenttype><D:getlastmodified>${mtime ? new Date(Number(mtime)).toUTCString() : new Date(0).toUTCString()}</D:getlastmodified>`;
  return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>`
    + `<D:displayname>${xmlEscape(name || href)}</D:displayname>${resType}${sizeXml}`
    + `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function registerVaultWebdav(app, options = {}) {
  const router = express.Router();
  const nowFn = options.now || Date.now;
  const getDb = () => options.db || require('../dbAdapter');

  router.use(async (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('WWW-Authenticate', 'Basic realm="MewPocket Vault"');
    try {
      const owner = await ownerForRequest(req);
      if (!owner) return res.status(401).type('text/plain').send('Authentication required.');
      req.vaultOwner = owner;
      next();
    } catch (err) {
      next(err);
    }
  });

  router.options('*', (req, res) => {
    res.setHeader('DAV', '1');
    res.setHeader('Allow', 'OPTIONS, PROPFIND, GET, HEAD');
    res.setHeader('MS-Author-Via', 'DAV');
    res.status(200).end();
  });

  function allowed(methods) {
    return (req, res, next) => {
      if (!methods.includes(req.method)) {
        res.setHeader('Allow', methods.join(', '));
        return res.status(405).type('text/plain').send('Method not allowed.');
      }
      next();
    };
  }

  router.all('*', allowed(['OPTIONS', 'PROPFIND', 'GET', 'HEAD']));

  router.propfind('*', async (req, res) => {
    try {
      const db = getDb();
      const rawPath = decodeURIComponent(String(req.path || '/'));
      const name = rawPath.replace(/^\/+/, '');
      const base = '/vault/dav/';
      const responses = [];
      if (!name) {
        const depth = String(req.headers.depth === undefined ? '1' : req.headers.depth);
        responses.push(propResponse(base, { collection: true, name: 'vault' }));
        if (depth !== '0') {
          const items = await db.vaultListItems(req.vaultOwner, { limit: 500 });
          for (const item of items) {
            if (item.status === 'takedown') continue;
            const files = await db.vaultItemFiles(item.id, req.vaultOwner);
            for (const file of files) {
              responses.push(propResponse(`${base}${encodeURIComponent(file.name)}`, {
                name: file.original_name || file.name,
                size: file.size,
                mime: file.mime,
                mtime: file.uploaded_at,
              }));
            }
          }
        }
      } else {
        const file = await db.getFile(name);
        const item = file && file.vault_item_id ? await db.vaultGetItem(file.vault_item_id, req.vaultOwner, { includeDeleted: true }) : null;
        if (!file || file.visibility === 'public' || file.deleted_at || file.owner_hash !== req.vaultOwner
          || !item || item.deleted_at || item.status === 'takedown') {
          return res.status(404).type('text/plain').send('Not found.');
        }
        responses.push(propResponse(`${base}${encodeURIComponent(file.name)}`, {
          name: file.original_name || file.name, size: file.size, mime: file.mime, mtime: file.uploaded_at,
        }));
      }
      res.status(207).type('application/xml; charset=utf-8').send(
        `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`
      );
    } catch (err) {
      res.status(500).type('text/plain').send('WebDAV request failed.');
    }
  });

  router.get('*', async (req, res) => {
    try {
      const db = getDb();
      const name = decodeURIComponent(String(req.path || '/')).replace(/^\/+/, '');
      if (!name) return res.status(405).type('text/plain').send('Use a file path.');
      const file = await db.getFile(name);
      const item = file && file.vault_item_id ? await db.vaultGetItem(file.vault_item_id, req.vaultOwner, { includeDeleted: true }) : null;
      if (!file || file.visibility === 'public' || file.deleted_at || file.owner_hash !== req.vaultOwner
        || !item || item.deleted_at || item.status === 'takedown') {
        return res.status(404).type('text/plain').send('Not found.');
      }
      const headers = deliveryHeaders(file, 'download');
      const size = Number(file.size) || 0;
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', String(size));
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        return res.status(200).end();
      }
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const parsed = parseRange(rangeHeader, size);
        if (parsed.kind === 'invalid') {
          res.setHeader('Content-Range', `bytes */${size}`);
          return res.status(416).end();
        }
      }
      const storage = options.storage || require('../storage').getStorage();
      if (typeof storage.vaultSignedRequest !== 'function') return res.status(503).end();
      const signed = storage.vaultSignedRequest(file, {
        range: rangeHeader || undefined, method: 'GET',
        responseContentDisposition: headers['Content-Disposition'],
        responseContentType: headers['Content-Type'],
      });
      if (!signed || !signed.url) return res.status(503).end();
      const [planRows, membership] = await Promise.all([db.vaultPlans(), db.vaultMembership(req.vaultOwner)]);
      const plan = plans.resolvePlan(membership, planRows, nowFn());
      const throttle = plan.deliveryBps > 0
        ? createThrottle({ rate: plan.deliveryBps, sleep: options.sleep }).take
        : null;
      await streamProxy(req, res, signed, headers, rangeHeader, throttle);
    } catch (err) {
      if (!res.headersSent) res.status(500).type('text/plain').send('WebDAV request failed.');
      else { try { res.end(); } catch { /* ignore */ } }
    }
  });

  function streamProxy(req, res, signed, headers, rangeHeader, throttle) {
    return new Promise((resolve) => {
      let parsed;
      try { parsed = new URL(signed.url); } catch { res.status(502).end(); return resolve(); }
      const mod = parsed.protocol === 'https:' ? https : http;
      const upstreamHeaders = { ...(signed.headers || {}) };
      if (rangeHeader) upstreamHeaders.Range = rangeHeader;
      const up = mod.request({
        protocol: parsed.protocol, host: parsed.hostname, port: parsed.port || undefined,
        path: parsed.pathname + parsed.search, method: 'GET', headers: upstreamHeaders,
      }, (upRes) => {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        for (const name of ['content-range', 'content-length', 'etag', 'last-modified', 'accept-ranges']) {
          if (upRes.headers[name] !== undefined) res.setHeader(name, upRes.headers[name]);
        }
        res.statusCode = upRes.statusCode || 200;
        const finish = () => { try { res.end(); } catch { /* ignore */ } resolve(); };
        upRes.on('error', () => { try { res.destroy(); } catch { /* ignore */ } resolve(); });
        if (!throttle) { upRes.on('end', finish); upRes.pipe(res); return; }
        (async () => {
          try {
            for await (const chunk of upRes) {
              await throttle(chunk.length);
              if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
            }
          } catch { /* closed */ }
          finish();
        })();
      });
      up.on('error', () => { if (!res.headersSent) res.status(502).end(); else { try { res.destroy(); } catch { /* ignore */ } } resolve(); });
      req.on('close', () => { try { up.destroy(); } catch { /* ignore */ } });
      up.end();
    });
  }

  app.use('/vault/dav', router);
}

module.exports = { registerVaultWebdav };
