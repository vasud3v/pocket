'use strict';

// Crawlers that enumerate bytes we already hold, independent of the metadata DB.
//
// Both take an injected page fetcher so the pagination logic is testable without
// credentials or network:
//   crawlDiscordChannel({ fetchPage, channelId, before, limit, maxPages })
//   crawlHfBuckets({ accounts })
//
// Pagination rules that matter in production:
//   * Discord returns newest-first; `before` walks backwards to the first message.
//   * A short page means the end; an empty page is the end too.
//   * Every page updates a cursor so a killed crawl resumes where it stopped
//     instead of starting over (channels can hold hundreds of thousands of
//     messages, and bot rate limits make a full walk expensive).

const { normaliseDiscordMessage } = require('./orphans');

const DISCORD_PAGE = 100;

/**
 * Walk one channel's history backwards.
 *
 * @param {object} input
 * @param {Function} input.fetchPage  async (channelId, before, limit) => messages[]
 * @param {string}   input.channelId
 * @param {string}   [input.before]   resume point (message id)
 * @param {number}   [input.maxPages]
 * @param {Function} [input.onPage]   async ({ page, oldest, seen, done })
 */
async function crawlDiscordChannel({ fetchPage, channelId, botId = null, before = null, limit = DISCORD_PAGE, maxPages = Infinity, onPage = null }) {
  const attachments = [];
  const messages = [];
  let cursor = before ? String(before) : null;
  let page = 0;

  // Message ids already consumed. An API that repeats a page (or one whose
  // cursor cannot advance) must not double-count attachments, and must not be
  // able to spin forever.
  const seenMessages = new Set();

  for (;;) {
    if (page >= maxPages) return { attachments, messages, pages: page, oldest: cursor, truncated: true };
    const batch = await fetchPage(channelId, cursor, limit);
    if (!Array.isArray(batch) || batch.length === 0) break;

    let fresh = 0;
    for (const message of batch) {
      const id = String((message && (message.id || message.messageId)) || '');
      if (!id || seenMessages.has(id)) continue;
      seenMessages.add(id);
      fresh += 1;
      messages.push({ id, attachmentCount: ((message && message.attachments) || []).length });
      for (const att of normaliseDiscordMessage(message, channelId)) {
        // Remember which bot read this channel: a token may only fetch from a
        // channel that bot is in, and only one of them usually is.
        attachments.push({ ...att, botId: botId || null });
        }
    }
    if (!fresh) break; // the page told us nothing new: stop rather than loop
    page += 1;

    // Discord is newest-first, so the last item is the oldest of this page and
    // becomes the `before` cursor for the next one.
    const last = batch[batch.length - 1];
    const oldest = String((last && (last.id || last.messageId)) || '');
    if (!oldest || oldest === cursor) break;
    cursor = oldest;
    if (onPage) await onPage({ page, oldest: cursor, seen: attachments.length, done: batch.length < limit });
    if (batch.length < limit) break;
  }

  return { attachments, messages, pages: page, oldest: cursor, truncated: false };
}

// Every distinct (bot, channel) pair in the fleet config. The same channel can be
// served by two bots, and its history is then readable by both: one walk each is
// cheaper than de-duplicating duplicate walks.
function discordChannelTargets(bots) {
  const targets = new Map();
  for (const bot of Array.isArray(bots) ? bots : []) {
    if (!bot || !bot.id || !bot.channelId) continue;
    const key = String(bot.channelId);
    if (!targets.has(key)) targets.set(key, { channelId: key, botIds: [] });
    targets.get(key).botIds.push(String(bot.id));
  }
  return [...targets.values()];
}

// Wraps the existing storage request layer, so the crawl inherits the bucket
// concurrency limits, 429 backoff and health tracking that uploads already use.
function discordPageFetcher(storage, botForChannel) {
  return async (channelId, before, limit) => {
    const bot = botForChannel(channelId);
    const query = `limit=${limit}${before ? `&before=${before}` : ''}`;
    const res = await storage.request(bot, 'GET', `/channels/${channelId}/messages?${query}`);
    if (!res || !res.ok) {
      const status = res ? res.status : 'no response';
      throw new Error(`discord history ${channelId} failed (${status})`);
    }
    const body = await res.json();
    return Array.isArray(body) ? body : [];
  };
}

/**
 * List every object in every configured HuggingFace bucket.
 *
 * @param {object} input
 * @param {Array}  input.accounts  [{ id, listObjects(prefix) }]
 * @param {number} [input.maxObjectsPerAccount]
 */
async function crawlHfBuckets({ accounts = [], maxObjectsPerAccount = Infinity, onAccount = null }) {
  const objects = [];
  for (const account of accounts) {
    if (!account || typeof account.listObjects !== 'function') continue;
    const listed = await account.listObjects('');
    const sliced = listed.slice(0, maxObjectsPerAccount === Infinity ? listed.length : maxObjectsPerAccount);
    for (const object of sliced) {
      objects.push({ accountId: String(account.id), key: object.key, size: Number(object.size) || 0 });
    }
    if (onAccount) await onAccount({ accountId: account.id, count: sliced.length, truncated: sliced.length < listed.length });
  }
  return objects;
}

module.exports = {
  crawlDiscordChannel, crawlHfBuckets, discordChannelTargets, discordPageFetcher, DISCORD_PAGE,
};
