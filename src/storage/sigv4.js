'use strict';

// Minimal AWS Signature Version 4 signer for S3-compatible object stores.
//
// Written against the published AWS test vectors (see test/sigv4.test.js) so it
// can be verified without any provider credentials. Both Hugging Face Storage
// Buckets and Cloudflare R2 speak SigV4, so this one module covers either
// backend; picking a provider is a config change, not a code change.
//
// Two shapes are needed:
//   - presignUrl(): a browser-usable URL whose query string carries the
//     signature. The browser never sees the secret key.
//   - signedRequest(): a fully signed request for control-plane calls
//     (CreateMultipartUpload, ListParts, Complete, Abort, Delete, ListObjects).

const crypto = require('crypto');

const ALGORITHM = 'AWS4-HMAC-SHA256';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// RFC 3986 encoding as SigV4 requires. encodeURIComponent leaves !'()* alone,
// which AWS treats as reserved characters.
function uriEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// S3 canonical URIs keep path separators but encode every other reserved byte.
function encodePath(pathname) {
  const raw = String(pathname || '/');
  return raw.split('/').map(uriEncode).join('/');
}

function amzDates(now) {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function canonicalQuery(params) {
  return Object.keys(params || {})
    .sort()
    .map(key => `${uriEncode(key)}=${uriEncode(params[key])}`)
    .join('&');
}

function signingKey(secretKey, dateStamp, region, service) {
  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

function sign(secretKey, dateStamp, region, service, stringToSign) {
  return crypto.createHmac('sha256', signingKey(secretKey, dateStamp, region, service))
    .update(stringToSign)
    .digest('hex');
}

// Presigned URL for a browser PUT/GET. Only the Host header is signed, so the
// browser may add Content-Type and friends without invalidating the request.
function presignUrl({
  method = 'GET',
  endpoint,
  path,
  accessKey,
  secretKey,
  region = 'us-east-1',
  service = 's3',
  expires = 3600,
  query = {},
  now = new Date(),
}) {
  const { amzDate, dateStamp } = amzDates(now);
  const url = new URL(endpoint);
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const params = {
    ...query,
    'X-Amz-Algorithm': ALGORITHM,
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(Math.max(1, Math.min(604800, Math.floor(expires)))),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalUri = encodePath(path || url.pathname);
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery(params),
    `host:${url.host}\n`,
    'host',
    UNSIGNED_PAYLOAD,
  ].join('\n');
  const stringToSign = [
    ALGORITHM,
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const signature = sign(secretKey, dateStamp, region, service, stringToSign);
  const rendered = Object.keys(params).sort()
    .map(key => `${uriEncode(key)}=${uriEncode(params[key])}`)
    .join('&');
  return `${url.protocol}//${url.host}${canonicalUri}?${rendered}&X-Amz-Signature=${signature}`;
}

// Signed request for server-to-server control-plane calls. Returns the URL and
// the exact headers to send; the body is hashed, not signed by content type.
function signedRequest({
  method = 'GET',
  endpoint,
  path,
  query = {},
  headers = {},
  body,
  accessKey,
  secretKey,
  region = 'us-east-1',
  service = 's3',
  now = new Date(),
}) {
  const { amzDate, dateStamp } = amzDates(now);
  const url = new URL(endpoint);
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const payload = body === undefined || body === null ? '' : body;
  const payloadHash = Buffer.isBuffer(payload) || typeof payload === 'string'
    ? sha256Hex(payload)
    : sha256Hex('');

  const merged = {};
  for (const [key, value] of Object.entries(headers || {})) merged[key.toLowerCase()] = String(value);
  merged.host = url.host;
  merged['x-amz-content-sha256'] = payloadHash;
  merged['x-amz-date'] = amzDate;

  const names = Object.keys(merged).sort();
  const canonicalHeaders = names
    .map(name => `${name}:${String(merged[name]).trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signedHeaders = names.join(';');
  const canonicalUri = encodePath(path || url.pathname);
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery(query),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const stringToSign = [ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = sign(secretKey, dateStamp, region, service, stringToSign);

  const outHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) outHeaders[key] = value;
  outHeaders['x-amz-content-sha256'] = payloadHash;
  outHeaders['x-amz-date'] = amzDate;
  outHeaders.Authorization = `${ALGORITHM} Credential=${accessKey}/${scope}, `
    + `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const rendered = canonicalQuery(query);
  return {
    url: `${url.protocol}//${url.host}${canonicalUri}${rendered ? `?${rendered}` : ''}`,
    headers: outHeaders,
  };
}

module.exports = {
  ALGORITHM,
  EMPTY_SHA256,
  presignUrl,
  signedRequest,
  encodePath,
  uriEncode,
  sha256Hex,
};
