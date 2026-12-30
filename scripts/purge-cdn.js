'use strict';

// Purge the Cloudflare zone cache after a deploy. Best-effort: a stale cache
// is still caught by scripts/verify-deploy.js, and a missing token should not
// stop the fleet from booting. Logs the real API outcome either way.

const TOKEN = process.env.CLOUDFLARE_CACHE_PURGE_TOKEN
  || process.env.HUB_CLOUDFLARE_FIREWALL_TOKEN
  || process.env.CLOUDFLARE_API_TOKEN
  || '';
const ZONE = process.env.CLOUDFLARE_ZONE_ID || process.env.HUB_CLOUDFLARE_ZONE_ID || '';
const ZONE_NAME = process.env.CLOUDFLARE_ZONE_NAME || 'mew-pocket.de5.net';

async function api(pathname, init = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const errors = Array.isArray(body.errors) ? body.errors.map(e => e.message).join('; ') : response.statusText;
    throw new Error(`Cloudflare API ${response.status}: ${errors || 'request failed'}`);
  }
  return body;
}

async function main() {
  if (!TOKEN) {
    console.log('[purge-cdn] no Cloudflare purge token configured; skipping cache purge');
    return;
  }
  let zone = ZONE;
  if (!zone) {
    const found = await api(`/zones?name=${encodeURIComponent(ZONE_NAME)}`);
    zone = found.result && found.result[0] && found.result[0].id;
  }
  if (!zone) throw new Error(`could not resolve zone id for ${ZONE_NAME}`);
  await api(`/zones/${zone}/purge_cache`, {
    method: 'POST',
    body: JSON.stringify({ purge_everything: true }),
  });
  console.log(`[purge-cdn] purged Cloudflare cache for zone ${zone}`);
}

main().catch(error => {
  console.warn(`[purge-cdn] warning: ${error.message}`);
  // Never fail a deploy on a purge outage: verify-deploy.js is the hard gate.
});
