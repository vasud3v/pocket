'use strict';

// Discord-only byte storage. Bot tokens are read from config; bytes are
// streamed from the staging file to Discord and never buffered in memory.

const fs = require('fs');
const crypto = require('crypto');
const { Readable } = require('stream');
const { sanitizeOriginalName } = require('../util');
const cache = require('../cache');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A bot that returns 401/403 is retired from rotation with exponential backoff
// instead of permanently. This lets a bot rejoin automatically once it has
// been invited to the guild / granted channel permissions, without a redeploy.
const HEALTH_RETRY_BASE_MS = 60_000;
const HEALTH_RETRY_MAX_MS = 60 * 60_000;

// Bounded-concurrency bucket that still obeys Discord's X-RateLimit-* headers.
// A fully serialised bucket left saturated runners idle (four 20 MiB uploads to
// one bot took ~4x a single upload) despite zero 429s. Several requests may now
// be in flight, while remaining/reset headers and the 429 handler remain the
// hard ceiling on real Discord pressure.
class Bucket {
  constructor(concurrency = 4, maxConcurrency = 8) {
    this.baseConcurrency = Math.max(1, concurrency);
    this.maxConcurrency = Math.max(this.baseConcurrency, maxConcurrency);
    this.concurrency = this.baseConcurrency;
    this.remaining = 1;
    this.resetAt = 0;
    this.blockedUntil = 0;
    this.inFlight = 0;
    this.waiters = [];
    // Observability + adaptive tuning state.
    this.rateLimited = 0;
    this.adjustments = 0;
    this.goodRequests = 0;
  }

  // Halve on pressure, grow one step after a run of healthy responses.
  reduceConcurrency() {
    const next = Math.max(1, Math.floor(this.concurrency / 2));
    if (next !== this.concurrency) {
      this.concurrency = next;
      this.adjustments += 1;
    }
  }

  growConcurrency() {
    this.goodRequests += 1;
    if (this.goodRequests < 5 || this.concurrency >= this.maxConcurrency) return;
    this.concurrency += 1;
    this.adjustments += 1;
    this.goodRequests = 0;
    // A freed slot can immediately serve a queued request.
    const next = this.waiters.shift();
    if (next) next();
  }

  stats() {
    return {
      concurrency: this.concurrency,
      rateLimited: this.rateLimited,
      adjustments: this.adjustments,
      inFlight: this.inFlight,
      waiters: this.waiters.length,
      blockedMs: Math.max(0, this.blockedUntil - Date.now()),
      resetMs: Math.max(0, this.resetAt - Date.now()),
    };
  }

  async acquire() {
    for (;;) {
      const now = Date.now();
      if (now < this.blockedUntil) {
        await sleep(Math.min(this.blockedUntil - now, 30_000));
        continue;
      }
      if (this.remaining <= 0 && now < this.resetAt) {
        await sleep(Math.max(0, this.resetAt - now) + 25);
        continue;
      }
      if (this.inFlight >= this.concurrency) {
        await new Promise(resolve => this.waiters.push(resolve));
        continue;
      }
      this.inFlight += 1;
      if (this.remaining > 0) this.remaining -= 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.inFlight -= 1;
        const next = this.waiters.shift();
        if (next) next();
      };
    }
  }

  update(headers) {
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    // Plenty of headroom means the bucket can safely try one more request.
    if (Number.isFinite(remaining) && remaining >= 2) this.growConcurrency();
    else if (Number.isFinite(remaining) && remaining <= 0) this.goodRequests = 0;
    if (Number.isFinite(reset)) {
      const resetMs = reset * 1000;
      if (resetMs > this.resetAt) {
        // New window: the header's remaining count is authoritative.
        this.remaining = Number.isFinite(remaining) ? remaining : 1;
      } else if (Number.isFinite(remaining)) {
        // Same window: never raise our local estimate above the header value.
        this.remaining = Math.min(this.remaining, remaining);
      }
      this.resetAt = resetMs;
    } else if (Number.isFinite(remaining)) {
      this.remaining = remaining;
    }
  }

  block(ms) {
    this.rateLimited += 1;
    this.goodRequests = 0;
    this.reduceConcurrency();
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + ms);
    this.remaining = 0;
  }
}

// Discord's `ex` query parameter is a hex Unix timestamp in seconds.
function expiryFromUrl(url) {
  try {
    const ex = new URL(url).searchParams.get('ex');
    const seconds = ex ? parseInt(ex, 16) : 0;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch { return null; }
}

function safeFilename(name) {
  return sanitizeOriginalName(name).replace(/"/g, '');
}

class DiscordStorage {
  constructor(config) {
    this.config = config;
    this.bots = config.discord.bots || [];
    this.health = new Map(this.bots.map(b => [b.id, { up: true, fails: 0, retryAt: 0 }]));
    this.cursor = 0;
    this.buckets = new Map();
    this.requestConcurrency = this.config.discord.requestConcurrency || 4;
    this.maxConcurrency = this.config.discord.maxConcurrency || 8;
    // Cumulative counters exported through /api/metrics. No tokens or paths.
    this.counters = { requests: 0, rateLimited: 0, retries: 0, lastRateLimitAt: null };
  }

  stats() {
    const { requests, rateLimited, retries, lastRateLimitAt } = this.counters;
    const buckets = Array.from(this.buckets.values()).map(b => b.stats());
    return {
      transport: 'discord',
      requests,
      rateLimited,
      retries,
      rateLimitPct: requests ? +(rateLimited / requests * 100).toFixed(2) : 0,
      lastRateLimitAt,
      // Per-bucket concurrency and 429 counts make rate-limit pressure visible
      // without exposing tokens, paths or user data.
      buckets: {
        count: buckets.length,
        concurrency: Math.max(0, ...buckets.map(b => b.concurrency)),
        minConcurrency: buckets.length ? Math.min(...buckets.map(b => b.concurrency)) : 0,
        rateLimited: buckets.reduce((sum, b) => sum + b.rateLimited, 0),
        adjustments: buckets.reduce((sum, b) => sum + b.adjustments, 0),
        inFlight: buckets.reduce((sum, b) => sum + b.inFlight, 0),
        waiters: buckets.reduce((sum, b) => sum + b.waiters, 0),
        blockedMs: Math.max(0, ...buckets.map(b => b.blockedMs)),
        resetMs: Math.max(0, ...buckets.map(b => b.resetMs)),
      },
    };
  }

  bucket(key) {
    if (!this.buckets.has(key)) {
      this.buckets.set(key, new Bucket(this.requestConcurrency, this.maxConcurrency));
    }
    return this.buckets.get(key);
  }

  pickBot() {
    const now = Date.now();
    const alive = this.bots.filter(b => {
      const h = this.health.get(b.id) || { up: true, fails: 0, retryAt: 0 };
      // Put a retired bot back on probation once its backoff has elapsed. If it
      // is still broken it is retired again with a longer delay.
      if (!h.up && now >= h.retryAt) h.up = true;
      return h.up;
    });
    if (!alive.length) throw new Error('No healthy Discord bots configured.');
    const bot = alive[this.cursor % alive.length];
    this.cursor += 1;
    return bot;
  }

  // The token has to match the channel: fetching another bot's channel returns a
  // bare 404, which looks exactly like a deleted message.
  botForChannel(channelId) {
    if (channelId !== undefined && channelId !== null && channelId !== '') {
      const match = this.bots.find(b => String(b.channelId) === String(channelId));
      if (match) return match;
    }
    return this.pickBot();
  }

  botById(id) {
    const bot = this.bots.find(b => b.id === id);
    if (!bot) throw new Error(`Unknown Discord bot id: ${id}`);
    return bot;
  }

  async request(bot, method, path, { body, contentType } = {}) {
    const botBucket = this.bucket(`bot:${bot.id}`);
    const channelBucket = this.bucket(`channel:${bot.channelId}`);
    const url = `${this.config.discord.apiBase.replace(/\/+$/, '')}${path}`;

    for (let attempt = 0; attempt <= this.config.discord.maxRetries; attempt++) {
      const releaseBot = await botBucket.acquire();
      let releaseChannel;
      try {
        releaseChannel = await channelBucket.acquire();
        const headers = {
          Authorization: `Bot ${bot.token}`,
          'User-Agent': this.config.discord.userAgent,
        };
        if (contentType) headers['Content-Type'] = contentType;
        const init = {
          method,
          headers,
          signal: AbortSignal.timeout(this.config.discord.timeoutMs),
        };
        if (body) {
          init.body = body;
          init.duplex = 'half';
        }
        const response = await fetch(url, init);
        this.counters.requests += 1;
        botBucket.update(response.headers);
        channelBucket.update(response.headers);

        if (response.status === 429) {
          this.counters.rateLimited += 1;
          this.counters.lastRateLimitAt = Date.now();
          let retry = 1;
          try {
            const payload = await response.json();
            if (Number.isFinite(Number(payload.retry_after))) retry = Number(payload.retry_after);
          } catch { /* keep the default */ }
          const global = response.headers.get('x-ratelimit-global') === 'true';
          const delay = Math.max(0.25, retry) * 1000 + Math.floor(Math.random() * 250);
          if (global) botBucket.block(delay); else channelBucket.block(delay);
          if (attempt === this.config.discord.maxRetries) {
            throw new Error(`Discord rate limit exceeded after ${attempt + 1} attempts.`);
          }
          this.counters.retries += 1;
          continue;
        }

        const health = this.health.get(bot.id);
        if (response.status === 401 || response.status === 403) {
          if (health) {
            health.up = false;
            health.fails = Math.min((health.fails || 0) + 1, 6);
            health.retryAt = Date.now()
              + Math.min(HEALTH_RETRY_BASE_MS * 2 ** (health.fails - 1), HEALTH_RETRY_MAX_MS);
          }
        } else if (health && response.ok && health.fails) {
          health.up = true;
          health.fails = 0;
          health.retryAt = 0;
        }
        return response;
      } finally {
        if (releaseChannel) releaseChannel();
        releaseBot();
      }
    }
    throw new Error('Discord request failed.');
  }

  buildMultipart(filePath, originalName, mime, idempotencyKey) {
    const boundary = `----catbox${crypto.randomBytes(12).toString('hex')}`;
    const filename = safeFilename(originalName);
    const message = { content: '', allowed_mentions: { parse: [] } };
    // Discord dedupes message creation by nonce for a few minutes. Supplying a
    // stable key for a queued job makes an at-least-once retry safe: if the
    // first upload reached Discord but the metadata write failed, the retry
    // gets the existing message instead of creating a duplicate attachment.
    if (idempotencyKey) {
      message.nonce = String(idempotencyKey).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 25);
      message.enforce_nonce = true;
    }
    const payload = JSON.stringify(message);
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="payload_json"\r\n' +
      'Content-Type: application/json\r\n\r\n' +
      `${payload}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files[1]"; filename="${filename}"\r\n` +
      `Content-Type: ${mime || 'application/octet-stream'}\r\n\r\n`,
      'utf8'
    );
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    async function* chunks() {
      yield preamble;
      for await (const chunk of fs.createReadStream(filePath)) yield chunk;
      yield closing;
    }
    return {
      body: Readable.from(chunks()),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  }

  async upload({ filePath, originalName, mime, idempotencyKey }) {
    const attempted = new Set();
    let lastError;
    // Fail over within the same upload when a bot is missing from the guild or
    // lacks channel permissions. Without this, the first upload after every
    // session restart would fail for each dead bot in the fleet.
    for (let i = 0; i < this.bots.length; i++) {
      let bot;
      try {
        bot = this.pickBot();
      } catch {
        break;
      }
      if (attempted.has(bot.id)) break;
      attempted.add(bot.id);

      const { body, contentType } = this.buildMultipart(filePath, originalName, mime, idempotencyKey);
      const response = await this.request(
        bot,
        'POST',
        `/channels/${bot.channelId}/messages?wait=true`,
        { body, contentType }
      );
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 500);
        lastError = new Error(`Discord upload failed (${response.status}): ${detail}`);
        // request() has already retired this bot on 401/403, so the next
        // pickBot() chooses a sibling. Other errors are not a bot problem.
        if (response.status === 401 || response.status === 403) continue;
        throw lastError;
      }
      const message = await response.json();
      const attachment = (message.attachments || [])[0];
      if (!attachment) throw new Error('Discord response contained no attachment.');
      return {
        botId: bot.id,
        channelId: bot.channelId,
        messageId: String(message.id),
        attachmentId: String(attachment.id),
        cdnUrl: attachment.url,
        cdnExpiresAt: expiryFromUrl(attachment.url),
        status: 'ready',
      };
    }
    throw lastError || new Error('No healthy Discord bots configured.');
  }

  async resolve(row) {
    // The attachment URL stored at upload time is signed for ~24h. Reusing it
    // avoids a Discord API read (and its bucket rate limit) on every cache
    // expiry while the signature is still comfortably valid.
    const now = Date.now();
    const storedUrl = row && row.cdn_url ? String(row.cdn_url) : '';
    if (/^https?:\/\//i.test(storedUrl)) {
      const storedExpiry = Number(row.cdn_expires_at) || expiryFromUrl(storedUrl) || 0;
      if (storedExpiry > now + 60 * 60 * 1000) return storedUrl;
    }
    const cacheKey = `cdn:${row.message_id}:${row.attachment_id}`;
    try {
      const cached = await cache.get(cacheKey);
      if (cached && cached.url) return cached.url;
    } catch { /* cache is an optimisation; fall through to Discord */ }

    const bot = this.botById(row.bot_id);
    const response = await this.request(
      bot,
      'GET',
      `/channels/${row.channel_id}/messages?around=${row.message_id}&limit=1`
    );
    if (!response.ok) throw new Error(`Discord message fetch failed (${response.status}).`);
    const messages = await response.json();
    const message = Array.isArray(messages)
      ? messages.find(m => String(m.id) === String(row.message_id))
      : null;
    const attachment = (message && message.attachments || []).find(a => String(a.id) === String(row.attachment_id));
    if (!attachment) throw new Error('Discord attachment is no longer available.');
    try {
      // Signed URLs last hours; cache them for most of their remaining lifetime
      // so a burst of requests for the same file shares one API lookup.
      const expiry = expiryFromUrl(attachment.url) || 0;
      const ttl = expiry
        ? Math.max(60, Math.min(6 * 3600, Math.floor((expiry - Date.now()) / 1000) - 300))
        : 300;
      await cache.set(cacheKey, { url: attachment.url }, ttl);
    } catch { /* non-fatal */ }
    return attachment.url;
  }

  async remove(row) {
    const bot = this.botById(row.bot_id);
    const response = await this.request(
      bot,
      'DELETE',
      `/channels/${row.channel_id}/messages/${row.message_id}`
    );
    if (response.ok || response.status === 404) {
      try { await cache.del(`cdn:${row.message_id}:${row.attachment_id}`); } catch { /* non-fatal */ }
      return true;
    }
    throw new Error(`Discord message delete failed (${response.status}).`);
  }
}

module.exports = { DiscordStorage, Bucket, expiryFromUrl };
