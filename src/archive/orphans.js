'use strict';

// Orphan reconciliation.
//
// The `files` table is the index, and indexes get lost: this fleet has had a
// Supabase flush before (hence src/metadataMirror.js). The bytes do not care —
// they are still sitting in Discord channels and HuggingFace buckets. This module
// answers "what do we physically hold that the index no longer knows about?".
//
// Pure: it takes what the crawlers found and what the database says, and returns
// a classification. Nothing here touches the network or the database.
//
// Naming: a source key is built the same way every time, so a re-crawl is an
// idempotent upsert rather than a duplicate:
//   discord:<channelId>:<messageId>:<attachmentId>
//   hf:<accountId>:<objectKey>

const ORPHAN_PREFIX = 'discord:';
const HF_PREFIX = 'hf:';

// Discord returns snowflakes as strings; comparing them as numbers would lose
// precision, so every id in a key is a string.
function discordSourceName({ channelId, messageId, attachmentId }) {
  return `${ORPHAN_PREFIX}${channelId}:${messageId}:${attachmentId}`;
}

function hfSourceName({ accountId, objectKey }) {
  return `${HF_PREFIX}${accountId}:${objectKey}`;
}

function isOrphanName(name) {
  const text = String(name || '');
  return text.startsWith(ORPHAN_PREFIX) || text.startsWith(HF_PREFIX);
}

// One message can carry several attachments (Discord allows up to 10), so the
// crawler explodes them into one record each before anything is compared.
function normaliseDiscordMessage(message, channelId, botId = '') {
  const id = message && (message.id || message.messageId);
  const attachments = (message && message.attachments) || [];
  if (!id || !Array.isArray(attachments)) return [];
  return attachments
    .filter(att => att && (att.id || att.attachmentId))
    .map(att => ({
      channelId: String(channelId),
      messageId: String(id),
      attachmentId: String(att.id || att.attachmentId),
      filename: String(att.filename || att.name || ''),
      size: Number(att.size) || 0,
      contentType: String(att.content_type || att.contentType || ''),
      url: att.url ? String(att.url) : '',
      botId: String(botId || att.botId || ''),
    }));
}

/**
 * Build the lookup the classifier needs from the metadata rows.
 *
 * `attachmentIds` is the exact key. `messageIds` catches rows written before the
 * attachment column existed: if we already know a message, every attachment on it
 * is treated as known, because that message was uploaded by us.
 */
function knownIndex(rows) {
  const attachmentIds = new Set();
  const messageIds = new Set();
  const objectKeys = new Set();
  const names = new Set();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    if (row.name) names.add(String(row.name));
    if (row.attachment_id && row.message_id) {
      attachmentIds.add(`${row.channel_id}:${row.message_id}:${row.attachment_id}`);
    }
    if (row.message_id) messageIds.add(String(row.message_id));
    if (String(row.storage || '').toLowerCase() === 'hf' && row.object_key) {
      objectKeys.add(`${row.account_id}:${row.object_key}`);
    }
    // Previews and renditions belong to their row: without this they classify
    // as orphans, get archived, and the orphan reclaim then deletes the very
    // preview that serves a dropped original (the original_dropped fallback).
    if (String(row.storage || '').toLowerCase() === 'hf' && row.preview_key) {
      objectKeys.add(`${row.account_id}:${row.preview_key}`);
    }
    try {
      const renditions = JSON.parse(row.preview_renditions || '[]');
      for (const r of Array.isArray(renditions) ? renditions : []) {
        if (!r) continue;
        if (r.key) objectKeys.add(`${row.account_id}:${r.key}`);
        if (r.hls && r.hls.key) objectKeys.add(`${row.account_id}:${r.hls.key}`);
      }
    } catch { /* bad JSON: nothing extra to protect */ }
  }
  return { attachmentIds, messageIds, objectKeys, names };
}

function classifyDiscordAttachment(att, index) {
  const exact = `${att.channelId}:${att.messageId}:${att.attachmentId}`;
  if (index.attachmentIds.has(exact)) return 'known';
  if (index.messageIds.has(String(att.messageId))) return 'known-message';
  return 'orphan';
}

function classifyHfObject(object, accountId, index) {
  if (index.objectKeys.has(`${accountId}:${object.key}`)) return 'known';
  return 'orphan';
}

// Small attachments are usually bot chatter, not user uploads: the metadata
// mirror snapshot is a JSON file, and load tests write kilobyte blobs. Keeping
// them out by default keeps the report about real content.
const NOISE_BYTES = 4096;

/**
 * @param {object} input
 * @param {Array}  input.rows        metadata rows (files table)
 * @param {Array}  input.discord     normalised attachments from the crawler
 * @param {Array}  input.hf          { accountId, key, size } from listObjects
 * @param {boolean} [input.includeSmall]  keep sub-4 KiB attachments
 */
function reconcile({ rows = [], discord = [], hf = [], includeSmall = false } = {}) {
  const index = knownIndex(rows);
  const orphans = [];
  const noise = [];
  const stats = {
    rows: index.names.size,
    seenDiscord: 0,
    seenHf: 0,
    knownDiscord: 0,
    knownMessage: 0,
    knownHf: 0,
    orphanDiscord: 0,
    orphanHf: 0,
    orphanBytes: 0,
  };

  for (const att of discord) {
    stats.seenDiscord += 1;
    const verdict = classifyDiscordAttachment(att, index);
    if (verdict === 'known') { stats.knownDiscord += 1; continue; }
    if (verdict === 'known-message') { stats.knownMessage += 1; continue; }
    if (!includeSmall && att.size > 0 && att.size < NOISE_BYTES) {
      noise.push({ ...att, why: 'below 4 KiB' });
      continue;
    }
    stats.orphanDiscord += 1;
    stats.orphanBytes += att.size;
    orphans.push({
      storage: 'discord-orphan',
      name: discordSourceName(att),
      size: att.size,
      mime: att.contentType || 'application/octet-stream',
      filename: att.filename,
      sourceRef: {
        channelId: att.channelId,
        messageId: att.messageId,
        attachmentId: att.attachmentId,
        url: att.url || null,
        // A token can only read its own channel, so persist which bot listed it.
        // Omitted when unknown, so older refs keep their exact shape.
        ...(att.botId ? { botId: att.botId } : {}),
      },
    });
  }

  for (const object of hf) {
    stats.seenHf += 1;
    // The crawler produces `key`; tolerate `objectKey` so a hand-built fixture and
    // a real listing both work. Reading only `objectKey` made every HF orphan share
    // the name "hf:<account>:undefined" and collide with the next one.
    const objectKey = object.objectKey || object.key;
    object.objectKey = objectKey;
    if (classifyHfObject(object, object.accountId, index) === 'known') {
      stats.knownHf += 1;
      continue;
    }
    if (!includeSmall && object.size > 0 && object.size < NOISE_BYTES) {
      noise.push({ ...object, why: 'below 4 KiB' });
      continue;
    }
    if (!objectKey) { stats.noise += 1; noise.push({ ...object, why: 'no object key' }); continue; }
    stats.orphanHf += 1;
    stats.orphanBytes += Number(object.size) || 0;
    orphans.push({
      storage: 'hf-orphan',
      name: hfSourceName(object),
      size: Number(object.size) || 0,
      mime: 'application/octet-stream',
      filename: objectKey,
      sourceRef: { accountId: object.accountId, objectKey },
    });
  }

  stats.orphans = orphans.length;
  stats.noise = noise.length;
  return { orphans, noise, stats, index };
}

function formatReconciliation({ orphans, noise, stats }, formatBytes) {
  const bytes = formatBytes || (n => `${n} B`);
  const lines = [];
  lines.push('orphan reconciliation');
  lines.push('---------------------');
  lines.push(`  known rows           ${stats.rows}`);
  lines.push(`  discord attachments  ${stats.seenDiscord}  (known ${stats.knownDiscord}, known by message ${stats.knownMessage}, orphan ${stats.orphanDiscord})`);
  lines.push(`  huggingface objects  ${stats.seenHf}  (known ${stats.knownHf}, orphan ${stats.orphanHf})`);
  lines.push(`  orphans              ${stats.orphans}  ${bytes(stats.orphanBytes)}`);
  if (noise.length) lines.push(`  ignored as noise     ${stats.noise}  (below 4 KiB — metadata snapshots, test blobs)`);
  for (const orphan of orphans.slice(0, 10)) {
    lines.push(`    ${bytes(orphan.size).padStart(10)}  ${orphan.storage}  ${orphan.filename || orphan.name}`);
  }
  if (orphans.length > 10) lines.push(`    ... ${orphans.length - 10} more`);
  return lines.join('\n');
}

module.exports = {
  discordSourceName, hfSourceName, isOrphanName, normaliseDiscordMessage,
  knownIndex, classifyDiscordAttachment, classifyHfObject, reconcile, formatReconciliation,
  ORPHAN_PREFIX, HF_PREFIX, NOISE_BYTES,
};
