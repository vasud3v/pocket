'use strict';

// P3 contract: the crawler must never confuse "we already have this" with
// "this is new", in either direction. A false "known" loses a file; a false
// orphan costs an extra upload of bytes we already store.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  discordSourceName, hfSourceName, isOrphanName, normaliseDiscordMessage,
  knownIndex, classifyDiscordAttachment, reconcile, formatReconciliation, NOISE_BYTES,
} = require('../src/archive/orphans');
const { crawlDiscordChannel, crawlHfBuckets, discordChannelTargets } = require('../src/archive/crawl');

const MB = 1024 * 1024;

const row = (name, extra = {}) => ({
  name,
  original_name: `${name}.bin`,
  mime: 'application/octet-stream',
  size: 10 * MB,
  storage: 'discord',
  bot_id: 'primary',
  channel_id: '111',
  message_id: `m-${name}`,
  attachment_id: `a-${name}`,
  ...extra,
});

const message = (id, attachments) => ({ id: String(id), attachments });
const attachment = (id, extra = {}) => ({
  id: String(id), filename: `f-${id}.bin`, size: 5 * MB, content_type: 'application/octet-stream', url: `https://cdn/${id}`, ...extra,
});

test('source names are stable and recognisable as archive-owned', () => {
  assert.equal(discordSourceName({ channelId: '1', messageId: '2', attachmentId: '3' }), 'discord:1:2:3');
  assert.equal(hfSourceName({ accountId: 'acct', objectKey: 'objects/x.mp4' }), 'hf:acct:objects/x.mp4');
  assert.equal(isOrphanName('discord:1:2:3'), true);
  assert.equal(isOrphanName('hf:a:k'), true);
  assert.equal(isOrphanName('aBcD1234'), false);
});

test('one message with several attachments becomes several records', () => {
  const records = normaliseDiscordMessage(message(10, [attachment(1), attachment(2)]), '111');
  assert.equal(records.length, 2);
  assert.deepEqual(records[0].attachmentId, '1');
  assert.equal(records[0].channelId, '111');
  assert.equal(records[0].messageId, '10');
});

test('ids stay strings so snowflakes do not lose precision', () => {
  const big = '1329583102817042432';
  const [record] = normaliseDiscordMessage(message(big, [attachment('99')]), '111');
  assert.equal(record.messageId, big);
  assert.equal(typeof record.messageId, 'string');
});

test('an attachment we already indexed is known', () => {
  const index = knownIndex([row('x')]);
  assert.equal(classifyDiscordAttachment({ channelId: '111', messageId: 'm-x', attachmentId: 'a-x' }, index), 'known');
});

test('a row without attachment_id still claims its whole message', () => {
  // Rows written before the column existed must not turn into 10 orphans.
  const index = knownIndex([{ name: 'old', channel_id: '111', message_id: 'm-old', storage: 'discord' }]);
  assert.equal(classifyDiscordAttachment({ channelId: '111', messageId: 'm-old', attachmentId: 'whatever' }, index), 'known-message');
});

test('a different message on the same channel is an orphan', () => {
  const index = knownIndex([row('x')]);
  assert.equal(classifyDiscordAttachment({ channelId: '111', messageId: 'other', attachmentId: 'a' }, index), 'orphan');
});

test('hf objects are matched by account and key, not by bucket alone', () => {
  const index = knownIndex([{ name: 'f', storage: 'hf', account_id: 'acct-1', object_key: 'objects/a.mp4' }]);
  assert.equal(classifyDiscordAttachment({ channelId: '111', messageId: '1', attachmentId: '1' }, index), 'orphan');
  // Sizes are above the 4 KiB noise floor on purpose: a tiny object would be
  // filtered before the account comparison is even reached.
  assert.equal(reconcile({
    rows: [{ name: 'f', storage: 'hf', account_id: 'acct-1', object_key: 'objects/a.mp4' }],
    hf: [{ accountId: 'acct-1', key: 'objects/a.mp4', size: 10 * MB }],
  }).stats.orphanHf, 0);
  assert.equal(reconcile({
    rows: [{ name: 'f', storage: 'hf', account_id: 'acct-2', object_key: 'objects/a.mp4' }],
    hf: [{ accountId: 'acct-1', key: 'objects/a.mp4', size: 10 * MB }],
  }).stats.orphanHf, 1);
});

test('metadata-mirror snapshots are ignored as noise, not archived', () => {
  const { orphans, noise, stats } = reconcile({
    rows: [],
    discord: [{ channelId: '1', messageId: '2', attachmentId: '3', filename: 'mirror.json', size: 900, contentType: 'application/json' }],
  });
  assert.equal(orphans.length, 0);
  assert.equal(noise.length, 1);
  assert.equal(stats.orphanBytes, 0);
});

test('--include-small keeps them, because someone asked for everything', () => {
  const { orphans } = reconcile({
    rows: [],
    discord: [{ channelId: '1', messageId: '2', attachmentId: '3', filename: 'tiny.txt', size: NOISE_BYTES - 1 }],
    includeSmall: true,
  });
  assert.equal(orphans.length, 1);
});

test('orphans carry everything the restore path needs', () => {
  const { orphans } = reconcile({
    rows: [],
    discord: [{ channelId: '111', messageId: '222', attachmentId: '333', filename: 'gone.mp4', size: 7 * MB, contentType: 'video/mp4', url: 'https://cdn/x' }],
  });
  assert.equal(orphans[0].name, 'discord:111:222:333');
  assert.equal(orphans[0].storage, 'discord-orphan');
  assert.deepEqual(orphans[0].sourceRef, {
    channelId: '111', messageId: '222', attachmentId: '333', url: 'https://cdn/x',
  });
});

test('crawl walks backwards, one page at a time, and stops on a short page', async () => {
  const pages = [
    [message(300, [attachment(1)]), message(200, [attachment(2)])],
    [message(100, [attachment(3)])],
  ];
  const requests = [];
  const result = await crawlDiscordChannel({
    channelId: '111',
    fetchPage: async (channelId, before, limit) => {
      requests.push({ channelId, before, limit });
      return pages.shift() || [];
    },
    limit: 2,
  });
  assert.equal(result.pages, 2);
  assert.equal(result.attachments.length, 3);
  assert.equal(result.oldest, '100');
  assert.deepEqual(requests.map(r => r.before), [null, '200'], 'cursor is the oldest id of the previous page');
});

test('crawl stops instead of looping when the cursor does not move', async () => {
  let calls = 0;
  const result = await crawlDiscordChannel({
    channelId: '111',
    // A misbehaving API that ignores `before` and returns the same message.
    fetchPage: async () => { calls += 1; return [message(50, [])]; },
    limit: 1,
  });
  // Two calls: the second is what proves the cursor cannot advance.
  assert.equal(calls, 2, 'must not spin forever');
  assert.equal(result.pages, 1, 'the repeated page is not counted twice');
});

test('crawl honours --max-pages and says it was truncated', async () => {
  const result = await crawlDiscordChannel({
    channelId: '111',
    fetchPage: async (channelId, before) => [
      message(before ? Number(before) - 1 : 100, [attachment(before ? `b${before}` : 'a')]),
      message(before ? Number(before) - 2 : 99, [attachment(before ? `c${before}` : 'd')]),
    ],
    limit: 2,
    maxPages: 2,
  });
  assert.equal(result.pages, 2);
  assert.equal(result.truncated, true);
});

test('a crawl resumes from a saved cursor', async () => {
  const seen = [];
  await crawlDiscordChannel({
    channelId: '111',
    before: '900',
    fetchPage: async (channelId, before) => { seen.push(before); return []; },
  });
  assert.deepEqual(seen, ['900']);
});

test('one channel served by two bots is crawled once', () => {
  const targets = discordChannelTargets([
    { id: 'bot-1', channelId: '555' },
    { id: 'bot-2', channelId: '555' },
    { id: 'bot-3', channelId: '666' },
    { id: 'bot-4' },
  ]);
  assert.equal(targets.length, 2);
  assert.deepEqual(targets.find(t => t.channelId === '555').botIds, ['bot-1', 'bot-2']);
});

test('hf crawl visits every account and reports truncation', async () => {
  const seen = [];
  const objects = await crawlHfBuckets({
    accounts: [
      { id: 'acct-1', listObjects: async () => [{ key: 'a', size: 1 }, { key: 'b', size: 2 }] },
      { id: 'acct-2', listObjects: async () => [{ key: 'c', size: 3 }] },
      { id: 'broken' }, // no listObjects: skipped, not fatal
    ],
    maxObjectsPerAccount: 1,
    onAccount: info => seen.push(info),
  });
  assert.deepEqual(objects.map(o => `${o.accountId}/${o.key}`), ['acct-1/a', 'acct-2/c']);
  assert.equal(seen[0].truncated, true);
  assert.equal(seen[1].truncated, false);
});

test('the formatted report states the decision it supports', () => {
  const result = reconcile({
    rows: [row('x')],
    discord: [
      { channelId: '111', messageId: 'm-x', attachmentId: 'a-x', filename: 'known.bin', size: 10 * MB },
      { channelId: '111', messageId: 'new', attachmentId: 'a-new', filename: 'missing.bin', size: 20 * MB },
    ],
    hf: [{ accountId: 'acct-1', key: 'objects/y.mp4', size: 30 * MB }],
  });
  const text = formatReconciliation(result, n => `${Math.round(n / MB)} MB`);
  assert.match(text, /orphans\s+2/);
  assert.match(text, /missing\.bin/);
});

test('a huggingface listing key becomes the source name (not "undefined")', () => {
  // Regression: the crawler emits `key`, the reconciler read `objectKey`, so every
  // HF orphan was named "hf:<account>:undefined" and they all collided into one.
  const result = reconcile({
    rows: [],
    hf: [
      { accountId: 'acct-1', key: 'f/aa/one.mp4', size: 30 * MB },
      { accountId: 'acct-1', key: 'f/bb/two.mp4', size: 40 * MB },
    ],
  });
  assert.equal(result.orphans.length, 2);
  const names = result.orphans.map(o => o.name).sort();
  assert.deepEqual(names, ['hf:acct-1:f/aa/one.mp4', 'hf:acct-1:f/bb/two.mp4']);
  assert.ok(!names.some(n => n.includes('undefined')));
  assert.deepEqual(result.orphans[0].sourceRef.objectKey, 'f/aa/one.mp4');
});

test('an hf object with no key is noise, not a nameless orphan', () => {
  const result = reconcile({ rows: [], hf: [{ accountId: 'acct-1', size: 30 * MB }] });
  assert.equal(result.orphans.length, 0);
  assert.equal(result.stats.orphanHf, 0);
});

test('a crawled attachment remembers which bot could read its channel', () => {
  // Fetching another bot's channel returns a bare 404 that looks like a deleted
  // message, so the bot id has to survive from the crawl into the source ref.
  const attachments = normaliseDiscordMessage(
    { id: '42', attachments: [{ id: '7', filename: 'a.png', size: 50 * 1024, url: 'https://cdn/a' }] },
    '111',
    9
  );
  const { orphans } = reconcile({ rows: [], discord: attachments, hf: [] });
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].sourceRef.botId, '9');
});
