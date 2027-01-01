'use strict';

// Hugging Face Storage Buckets client (S3-compatible gateway).
//
// One instance represents one account/namespace. The gateway is addressed per
// namespace (`https://<namespace>.s3.hf.co`), so accounts are independent S3
// clients rather than one client with many buckets.
//
// Only control-plane calls go through this process. File bytes travel directly
// from the browser to the gateway using presigned URLs, which is what makes a
// 2 GB upload possible behind Cloudflare's 100 MB request cap.

const crypto = require('crypto');
const { presignUrl, signedRequest, uriEncode } = require('./sigv4');

const DEFAULT_ENDPOINT_SUFFIX = 's3.hf.co';
const REGION = 'us-east-1';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_PARTS = 10_000;

class HfError extends Error {
  constructor(message, { status = 0, code = '', retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'HfError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }

  get retryable() {
    return !this.status || this.status >= 500 || this.status === 429;
  }
}

/* ------------------------------- XML helpers ------------------------------ */

function decodeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function xmlValue(xml, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(String(xml || ''));
  return match ? decodeXml(match[1]) : null;
}

function xmlBlocks(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  let match;
  while ((match = re.exec(String(xml || '')))) out.push(match[1]);
  return out;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ETags arrive wrapped in double quotes and must be echoed exactly, quotes and
// all, in CompleteMultipartUpload. Normalise so a client that strips them still
// produces a valid request.
function normalizeEtag(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  return raw.startsWith('"') ? raw : `"${raw}"`;
}

function parseError(status, text, headers) {
  const code = xmlValue(text, 'Code') || '';
  const message = xmlValue(text, 'Message') || String(text || '').slice(0, 200);
  let retryAfterMs = 0;
  const header = headers && headers.get ? headers.get('retry-after') : null;
  if (header && /^\d+$/.test(header.trim())) retryAfterMs = Number(header) * 1000;
  return new HfError(`${code || 'StorageError'}: ${message || status}`, { status, code, retryAfterMs });
}

/* -------------------------------- account -------------------------------- */

class HfAccount {
  constructor(options) {
    const opts = options || {};
    this.namespace = String(opts.namespace || '').trim();
    this.bucket = String(opts.bucket || 'mewpocket').trim();
    this.accessKey = String(opts.accessKey || '');
    this.secretKey = String(opts.secretKey || '');
    this.region = String(opts.region || REGION);
    const rawEndpoint = opts.endpoint ? String(opts.endpoint).trim() : '';
    this.provider = opts.provider
      ? String(opts.provider).toLowerCase()
      : (!this.namespace && rawEndpoint ? 's3' : 'hf');
    this.priority = Number.isFinite(Number(opts.priority))
      ? Number(opts.priority)
      : (this.provider === 's3' ? 10 : 0);
    this.id = String(opts.id || this.namespace || this.bucket || this.provider);
    // Quota is a policy knob, not a provider limit. Keeping it well under the
    // provider ceiling is the deliberate lever on abuse-enforcement risk.
    this.quotaBytes = Number(opts.quotaBytes) > 0 ? Number(opts.quotaBytes) : 250 * 1024 ** 3;
    this.visibility = opts.visibility === 'private' ? 'private' : 'public';
    this.endpoint = (rawEndpoint || (this.namespace ? `https://${this.namespace}.${DEFAULT_ENDPOINT_SUFFIX}` : '')).replace(/\/+$/, '');
    this.publicBase = String(
      opts.publicBase || (this.provider === 'hf' ? 'https://huggingface.co/buckets' : this.endpoint)
    ).replace(/\/+$/, '');
    this.publicUrlStyle = opts.publicUrlStyle
      ? String(opts.publicUrlStyle).toLowerCase()
      : (this.provider === 'hf' ? 'hf' : 'path');
  }

  get configured() {
    return Boolean(this.endpoint && this.bucket && this.accessKey && this.secretKey);
  }

  // S3 path for an object key. Keys already contain slashes and are stored
  // verbatim; only unsafe bytes are encoded at request time.
  objectPath(key) {
    const clean = String(key || '').replace(/^\/+/, '');
    return `/${this.bucket}/${clean}`;
  }

  async send(method, { key, query, headers, body, timeout = REQUEST_TIMEOUT_MS }) {
    const objectPath = key === undefined ? `/${this.bucket}` : this.objectPath(key);
    let url;
    let requestHeaders;
    if (method === 'DELETE') {
      // The HF gateway rejects header-signed DELETE requests with
      // SignatureDoesNotMatch (header-signed GET/PUT/HEAD verify fine, and a
      // presigned DELETE is accepted), so deletes go through a presigned URL.
      url = presignUrl({
        method,
        endpoint: this.endpoint,
        path: objectPath,
        query,
        accessKey: this.accessKey,
        secretKey: this.secretKey,
        region: this.region,
        expires: 600,
      });
      requestHeaders = headers || {};
    } else {
      const signed = signedRequest({
        method,
        endpoint: this.endpoint,
        path: objectPath,
        query,
        headers,
        body,
        accessKey: this.accessKey,
        secretKey: this.secretKey,
        region: this.region,
      });
      url = signed.url;
      requestHeaders = signed.headers;
    }
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: requestHeaders,
        body,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new HfError(`network: ${err && err.message ? err.message : err}`, { status: 0 });
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) throw parseError(response.status, text, response.headers);
    return { status: response.status, text, headers: response.headers };
  }

  /* --------------------------- multipart upload --------------------------- */

  async createMultipart(key, { mime } = {}) {
    const headers = {};
    if (mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime)) headers['content-type'] = mime;
    const { text } = await this.send('POST', { key, query: { uploads: '' }, headers });
    const uploadId = xmlValue(text, 'UploadId');
    if (!uploadId) throw new HfError('createMultipart returned no UploadId', { status: 502 });
    return uploadId;
  }

  presignPart(key, uploadId, partNumber, { expires = 6 * 60 * 60 } = {}) {
    return presignUrl({
      method: 'PUT',
      endpoint: this.endpoint,
      path: this.objectPath(key),
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
      expires,
      query: { partNumber: String(partNumber), uploadId },
    });
  }

  async listParts(key, uploadId) {
    const parts = [];
    let marker = 0;
    for (let page = 0; page < 1000; page++) {
      const query = { uploadId };
      if (marker) query['part-number-marker'] = String(marker);
      const { text } = await this.send('GET', { key, query });
      for (const block of xmlBlocks(text, 'Part')) {
        parts.push({
          number: Number(xmlValue(block, 'PartNumber')) || 0,
          size: Number(xmlValue(block, 'Size')) || 0,
          etag: normalizeEtag(xmlValue(block, 'ETag')),
        });
      }
      const truncated = String(xmlValue(text, 'IsTruncated')).toLowerCase() === 'true';
      const next = Number(xmlValue(text, 'NextPartNumberMarker'));
      if (!truncated || !Number.isFinite(next) || next <= marker) break;
      marker = next;
    }
    parts.sort((a, b) => a.number - b.number);
    return parts;
  }

  async complete(key, uploadId, parts) {
    if (!Array.isArray(parts) || !parts.length) throw new HfError('No parts to complete', { status: 400 });
    if (parts.length > MAX_PARTS) throw new HfError('Too many parts', { status: 400 });
    const ordered = [...parts].sort((a, b) => a.number - b.number);
    const body = '<CompleteMultipartUpload>'
      + ordered.map(part => '<Part>'
        + `<PartNumber>${Number(part.number)}</PartNumber>`
        + `<ETag>${escapeXml(normalizeEtag(part.etag))}</ETag>`
        + '</Part>').join('')
      + '</CompleteMultipartUpload>';
    const { text, headers } = await this.send('POST', {
      key,
      query: { uploadId },
      headers: { 'content-type': 'application/xml' },
      body,
      timeout: 120_000,
    });
    return { body: text, etag: normalizeEtag(headers.get('etag')) };
  }

  async abort(key, uploadId) {
    try {
      await this.send('DELETE', { key, query: { uploadId } });
    } catch (err) {
      // An upload that already completed or aged out is not an error worth
      // surfacing to the caller.
      if (err instanceof HfError && (err.status === 404 || err.code === 'NoSuchUpload')) return;
      throw err;
    }
  }

  async remove(key) {
    const cleanKey = String(key);
    try {
      await this.send('DELETE', { key: cleanKey });
      return;
    } catch (err) {
      if (err instanceof HfError && err.status === 404) return;
      const isAuthErr = err instanceof HfError && (err.status === 403 || /SignatureDoesNotMatch/i.test(err.code || err.message || ''));
      const hfToken = this.hfToken || process.env.HF_TOKEN || process.env.SUPA_HF_TOKEN || '';
      if (this.provider !== 'hf' || !isAuthErr || !hfToken || !this.namespace || !this.bucket) throw err;
      // Fallback: HF Buckets HTTP batch API (deleteFile NDJSON) works when
      // S3 presigned DELETE is rejected with SignatureDoesNotMatch / 403.
      const res = await fetch(`https://huggingface.co/api/buckets/${encodeURIComponent(this.namespace)}/${encodeURIComponent(this.bucket)}/batch`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hfToken}`,
          'Content-Type': 'application/x-ndjson',
        },
        body: `${JSON.stringify({ type: 'deleteFile', path: cleanKey })}\n`,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '');
        throw new HfError(`HF bucket batch delete failed (${res.status}): ${text.slice(0, 200)}`, { status: res.status });
      }
    }
  }

  async head(key) {
    try {
      const { headers } = await this.send('HEAD', { key: String(key) });
      return {
        exists: true,
        size: Number(headers.get('content-length')) || 0,
        etag: normalizeEtag(headers.get('etag')),
      };
    } catch (err) {
      if (err instanceof HfError && err.status === 404) return { exists: false, size: 0, etag: '' };
      throw err;
    }
  }

  // Cheapest authenticated call the gateway answers: list a single key. Used to
  // prove a bucket's credentials work before any upload is routed to it, so a
  // revoked token becomes "this bucket is out" instead of a 500 to the user.
  async probe({ timeout = 8000 } = {}) {
    const { status } = await this.send('GET', {
      key: undefined,
      query: { 'list-type': '2', 'max-keys': '1' },
      timeout,
    });
    return status === 200;
  }

  // Capacity reconciliation. HF exposes no quota endpoint, so the sum of stored
  // objects is the only ground truth we can compute.
  async listObjects(prefix = '') {
    const objects = [];
    let token = null;
    for (let page = 0; page < 2000; page++) {
      const query = { 'list-type': '2' };
      if (prefix) query.prefix = prefix;
      if (token) query['continuation-token'] = token;
      const { text } = await this.send('GET', { key: undefined, query });
      for (const block of xmlBlocks(text, 'Contents')) {
        objects.push({
          key: xmlValue(block, 'Key') || '',
          size: Number(xmlValue(block, 'Size')) || 0,
          lastModified: xmlValue(block, 'LastModified') || null,
        });
      }
      const truncated = String(xmlValue(text, 'IsTruncated')).toLowerCase() === 'true';
      token = xmlValue(text, 'NextContinuationToken');
      if (!truncated || !token) break;
    }
    return objects;
  }

  /* ------------------------------- serving ------------------------------- */

  // Public buckets are world-readable and CDN-cached, so a stable URL is the
  // fastest download path. Private buckets fall back to a short-lived presigned
  // GET that our /files/:name route redirects to.
  publicUrl(key) {
    const clean = String(key || '').replace(/^\/+/, '');
    const encodedKey = clean.split('/').map(uriEncode).join('/');
    if (this.publicUrlStyle === 'hf') {
      return `${this.publicBase}/${uriEncode(this.namespace)}/${uriEncode(this.bucket)}/resolve/${encodedKey}`;
    }
    if (this.publicUrlStyle === 'direct') {
      return `${this.publicBase}/${encodedKey}`;
    }
    return `${this.publicBase}/${uriEncode(this.bucket)}/${encodedKey}`;
  }

  signedGetUrl(key, { expires = 60 * 60, method = 'GET', responseContentDisposition, responseContentType } = {}) {
    const query = {};
    if (responseContentDisposition) query['response-content-disposition'] = responseContentDisposition;
    if (responseContentType) query['response-content-type'] = responseContentType;
    return presignUrl({
      method,
      endpoint: this.endpoint,
      path: this.objectPath(key),
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
      expires,
      query,
    });
  }

  // Header-signed GET for the proxy delivery mode. A presigned URL is faster
  // (the browser fetches from the CDN directly), but header signing is the path
  // every S3 SDK uses, so it is the guaranteed fallback for a private bucket
  // whose gateway does not accept query-string authentication.
  signedGetRequest(key, { range, method = 'GET', responseContentDisposition, responseContentType } = {}) {
    const headers = {};
    if (range) headers.Range = range;
    const query = {};
    if (responseContentDisposition) query['response-content-disposition'] = responseContentDisposition;
    if (responseContentType) query['response-content-type'] = responseContentType;
    return signedRequest({
      method,
      endpoint: this.endpoint,
      path: this.objectPath(key),
      query,
      headers,
      accessKey: this.accessKey,
      secretKey: this.secretKey,
      region: this.region,
    });
  }

  resolveUrl(key) {
    return this.visibility === 'private' ? this.signedGetUrl(key) : this.publicUrl(key);
  }
}

// Object keys are unguessable and sharded so a bucket listing is not a single
// request. The user-visible name stays the catbox-style short name in the DB.
function randomObjectKey(ext) {
  const hex = crypto.randomBytes(12).toString('hex'); // 24 chars
  const suffix = ext ? `.${String(ext).replace(/[^a-z0-9]/gi, '').slice(0, 8)}` : '';
  return `f/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}${suffix}`;
}

module.exports = {
  HfAccount,
  HfError,
  randomObjectKey,
  normalizeEtag,
  xmlValue,
  xmlBlocks,
  MAX_PARTS,
  REGION,
};
