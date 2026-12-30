'use strict';

// Post-deploy freshness check (run by the fleet workflow after wrangler
// deploy). Fetches the live index.html and app.js and compares the live bytes
// with the checkout that was just deployed. A deploy that silently kept an old
// edge/browser asset (or a Worker that was skipped) fails here instead of
// looking green while users still get stale code.
//
// Usage:
//   node scripts/verify-deploy.js
//   PUBLIC_URL=https://mew-pocket.de5.net node scripts/verify-deploy.js

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BASE = String(process.env.PUBLIC_URL || 'https://mew-pocket.de5.net').replace(/\/+$/, '');
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const ATTEMPTS = Number(process.env.DEPLOY_VERIFY_ATTEMPTS || 20);
const DELAY_MS = Number(process.env.DEPLOY_VERIFY_DELAY_MS || 3000);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

function expectedAssetRef() {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const match = /src="(\/app\.js\?[^"]+)"/.exec(html);
  if (!match) throw new Error('index.html has no versioned /app.js reference');
  return match[1];
}

function expectedBytes(assetRef) {
  const clean = assetRef.split('?')[0].replace(/^\/+/, '');
  return fs.readFileSync(path.join(PUBLIC_DIR, clean));
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { 'cache-control': 'no-cache', 'user-agent': 'MewPocket-deploy-verify/1.0' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.text();
}

async function verifyOnce(assetRef, expectedHash) {
  const bust = `deploycheck=${Date.now()}`;
  const htmlUrl = `${BASE}/?${bust}`;
  const html = await fetchText(htmlUrl);
  if (!html.includes(assetRef)) {
    return { ok: false, reason: `live index does not reference ${assetRef}` };
  }
  const assetUrl = `${BASE}${assetRef}${assetRef.includes('?') ? '&' : '?'}${bust}`;
  const response = await fetch(assetUrl, {
    headers: { 'cache-control': 'no-cache', 'user-agent': 'MewPocket-deploy-verify/1.0' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return { ok: false, reason: `HTTP ${response.status} for ${assetUrl}` };
  const live = Buffer.from(await response.arrayBuffer());
  const liveHash = sha256(live);
  if (liveHash !== expectedHash) {
    return {
      ok: false,
      reason: `live app.js hash ${liveHash.slice(0, 12)} != local ${expectedHash.slice(0, 12)}`,
    };
  }
  return { ok: true };
}

async function main() {
  const assetRef = expectedAssetRef();
  const hash = sha256(expectedBytes(assetRef));
  let lastReason = 'not checked';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const result = await verifyOnce(assetRef, hash);
      if (result.ok) {
        console.log(`[verify-deploy] fresh: ${BASE} serves ${assetRef} (${hash.slice(0, 12)})`);
        return;
      }
      lastReason = result.reason;
    } catch (error) {
      lastReason = error.message;
    }
    console.log(`[verify-deploy] attempt ${attempt}/${ATTEMPTS}: ${lastReason}`);
    if (attempt < ATTEMPTS) await sleep(DELAY_MS);
  }
  console.error(`[verify-deploy] FAILED: ${lastReason}`);
  process.exit(1);
}

main().catch(error => {
  console.error('[verify-deploy] error:', error.message);
  process.exit(1);
});
