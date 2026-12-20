'use strict';

// Warm the edge cache as soon as a file is published.
//
// The Cache Rule makes repeat views free, but the *first* view of a new upload
// still resolves a storage URL and pulls bytes through the tunnel: measured 490
// ms to first frame cold versus 29 ms once the edge holds the bytes. A viewer
// who receives a link two seconds after an upload is that first viewer.
//
// So the origin warms itself: it issues one small ranged GET against its own
// public URL (which travels through Cloudflare and lands in the same cache a
// browser would use), reads a couple of MiB, and stops. Cost is a few MiB of
// egress per upload; the payoff is that the first real play already hits the
// edge at every PoP that has seen traffic.
//
// Everything here is best effort: no answer, a slow tunnel, or an unreachable
// CDN only costs a log line. Warming never delays the upload response.

const { mediaPaths } = require('./mediaVersion');

const DEFAULT_BYTES = 2 * 1024 * 1024;
const MIN_FILE_BYTES = 512 * 1024;
const MIN_LIFETIME_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 20_000;
const MAX_CONCURRENT = 2;
// Bounded on purpose: a thousand-file burst would otherwise queue ~2000 warm
// requests (≈4 GiB of self-traffic) and compete with the uploads it is meant to
// help. Anything dropped is warmed by its first real viewer instead — which is
// exactly what the Cache Rule already does.
const DEFAULT_QUEUE_MAX = 32;

const WARMABLE = /^(video|image)\//i;

let active = 0;
const waiting = [];
let droppedForCapacity = 0;
let lastDropWarn = 0;

function enabled() {
  return String(process.env.EDGE_WARM || 'on').toLowerCase() !== 'off';
}

function baseUrl() {
  return String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
}

function bytesPerUrl() {
  const configured = Number(process.env.EDGE_WARM_BYTES);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_BYTES;
}

// Pure decision + URL building, so the rules are testable without any I/O.
function warmUrls(row) {
  if (!row || !row.name) return [];
  const base = baseUrl();
  if (!base) return [];
  if (!WARMABLE.test(String(row.mime || ''))) return [];
  if (Number(row.size) < MIN_FILE_BYTES) return [];
  const expiresAt = Number(row.expires_at);
  if (expiresAt > 0 && expiresAt - Date.now() < MIN_LIFETIME_MS) return [];
  return mediaPaths(row).map(path => `${base}${path}`);
}

// Read a bounded prefix of one URL. The request is aborted as soon as we have
// enough: warming must not pull a whole 500 MiB original through the runner.
async function warmOne(url, bytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: {
        range: `bytes=0-${bytes - 1}`,
        'user-agent': 'MewPocket-warm/1.0',
      },
      signal: controller.signal,
    });
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const reader = response.body && response.body.getReader ? response.body.getReader() : null;
    if (!reader) return false;
    let read = 0;
    while (read < bytes) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function queueMax() {
  const configured = Number(process.env.EDGE_WARM_QUEUE_MAX);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_QUEUE_MAX;
}

function canQueue(waiting, max) {
  return waiting < max;
}

function schedule(task) {
  return new Promise(resolve => {
    const run = async () => {
      active += 1;
      try {
        resolve(await task());
      } finally {
        active -= 1;
        const next = waiting.shift();
        if (next) next();
      }
    };
    if (active < MAX_CONCURRENT) {
      void run();
      return;
    }
    if (!canQueue(waiting.length, queueMax())) {
      droppedForCapacity += 1;
      // At most one line a minute: a burst must not flood the log.
      const now = Date.now();
      if (now - lastDropWarn > 60_000) {
        lastDropWarn = now;
        console.warn(`[warm] queue full (${waiting.length}), dropping warm-ups (${droppedForCapacity} dropped so far)`);
      }
      resolve(false);
      return;
    }
    waiting.push(run);
  });
}

function stats() {
  return { queued: waiting.length, active, dropped: droppedForCapacity, max: queueMax() };
}

async function warm(urls) {
  if (!urls.length) return 0;
  const bytes = bytesPerUrl();
  let warmed = 0;
  for (const url of urls) {
    // serial per file: two parallel prefixes of the same object would compete
    // for the same origin reader on a runner that is also serving traffic.
    // eslint-disable-next-line no-await-in-loop
    if (await schedule(() => warmOne(url, bytes))) warmed += 1;
  }
  return warmed;
}

// Called from the publish paths. Never throws, never awaited by a request.
// `loadRow` may return the row directly (the SQLite adapter is synchronous) or a
// promise (the Supabase adapter). Promise.resolve().then() accepts both — the
// first version of this called .catch() on a plain object and every warm-up
// silently vanished.
async function warmByName(name, loadRow) {
  if (!enabled() || !name) return 0;
  let row = null;
  if (loadRow) {
    try {
      row = await Promise.resolve().then(loadRow);
    } catch (err) {
      console.warn(`[warm] ${name}: row lookup failed: ${err.message}`);
      row = null;
    }
  }
  const urls = warmUrls(row);
  if (!urls.length) return 0;
  try {
    const warmed = await warm(urls);
    if (warmed) console.log(`[warm] ${name}: ${warmed} edge URL(s) primed`);
    // A miss is worth one line: it means the CDN (or DNS, or the tunnel) did
    // not answer the origin's own request, and every first play stays cold.
    else console.warn(`[warm] ${name}: warm-up got no answer from ${urls[0]}`);
    return warmed;
  } catch (err) {
    console.warn(`[warm] ${name}: warm-up failed: ${err.message}`);
    return 0;
  }
}

module.exports = { enabled, warmUrls, warmOne, warm, warmByName, bytesPerUrl, stats, canQueue, queueMax };
