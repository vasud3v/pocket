'use strict';

// CSP helpers for browser features that talk to operator-configured origins.
// Large uploads PUT parts straight to the S3-compatible bucket, so the page's
// connect-src must include those exact origins or every part fails as a
// network error before the request leaves the browser.

const DEFAULT_ENDPOINT_SUFFIX = 's3.hf.co';

function bucketEndpoint(account) {
  if (!account) return '';
  const raw = account.endpoint ? String(account.endpoint).trim() : '';
  if (raw) return raw;
  const namespace = account.namespace ? String(account.namespace).trim() : '';
  return namespace ? `https://${namespace}.${DEFAULT_ENDPOINT_SUFFIX}` : '';
}

function uploadOrigins(accounts) {
  const origins = new Set();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const endpoint = bucketEndpoint(account);
    if (!endpoint) continue;
    try {
      const url = new URL(endpoint);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin);
    } catch { /* ignore malformed endpoint */ }
  }
  return [...origins];
}

// Media CDNs that a player's fetch()/XHR can be redirected to when it asks a
// same-origin URL (/files/..., /vault/media/..., /api/hls/...) for video
// segments. hls.js and mpegts.js fetch segments with XHR, so the redirect
// target must be allowed in connect-src or the browser blocks every segment
// and the adaptive stream never starts.
const MEDIA_ORIGINS = [
  'https://huggingface.co',
  'https://*.hf.co',            // mewpocket.s3.hf.co, us.aws.cdn.hf.co, cas-bridge.xethub.hf.co
  'https://cdn.discordapp.com',
  'https://media.discordapp.net',
];

function mediaOrigins() {
  return [...MEDIA_ORIGINS];
}

// connect-src values for a page that plays video: its own origin, the direct
// upload bucket origins and the media delivery CDNs.
function mediaConnectSrc(accounts) {
  return ["'self'", ...uploadOrigins(accounts), ...mediaOrigins()];
}

module.exports = { bucketEndpoint, uploadOrigins, mediaOrigins, mediaConnectSrc, DEFAULT_ENDPOINT_SUFFIX };
