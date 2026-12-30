#!/usr/bin/env node
'use strict';

// Restore a backed-up HF/S3 object from Discord chunks to a local file.
// Usage:
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... DISCORD_BOT_TOKEN=... \
//   [BACKUP_ENCRYPTION_KEY=...] node scripts/backup-restore.js <file_name> <output_path>

const fs = require('fs');
const path = require('path');
const { restoreFile } = require('../src/backup/engine');

async function sbGet(base, key, query) {
  const res = await fetch(`${base}/rest/v1/${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Supabase GET ${query} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function fetchDiscordAttachment(token, channelId, messageId) {
  const msgRes = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, {
    headers: { Authorization: `Bot ${token}` },
  });
  if (!msgRes.ok) throw new Error(`Discord message ${messageId} fetch failed (${msgRes.status})`);
  const msg = await msgRes.json();
  const att = msg && Array.isArray(msg.attachments) ? msg.attachments[0] : null;
  if (!att || !att.url) throw new Error(`Discord message ${messageId} has no attachment.`);
  const binRes = await fetch(att.url);
  if (!binRes.ok) throw new Error(`Attachment download failed (${binRes.status}) for message ${messageId}`);
  return Buffer.from(await binRes.arrayBuffer());
}

async function main() {
  const [fileName, outPath] = process.argv.slice(2);
  if (!fileName || !outPath) {
    console.error('Usage: node scripts/backup-restore.js <file_name> <output_path>');
    process.exit(2);
  }
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  const botToken = String(process.env.DISCORD_BOT_TOKEN || '');
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY || null;
  if (!base || !key || !botToken) {
    console.error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and DISCORD_BOT_TOKEN.');
    process.exit(2);
  }

  const manifests = await sbGet(base, key, `hf_backups?file_name=eq.${encodeURIComponent(fileName)}&limit=1`);
  const manifest = manifests[0];
  if (!manifest) throw new Error(`No backup manifest found for ${fileName}`);
  const chunks = await sbGet(base, key, `hf_backup_chunks?file_name=eq.${encodeURIComponent(fileName)}&order=chunk_index.asc`);

  const target = path.resolve(outPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, 'w');
  try {
    const res = await restoreFile({
      manifest,
      chunks,
      encryptionKey,
      fetchChunk: (row) => fetchDiscordAttachment(botToken, row.discord_channel_id, row.discord_message_id),
      writeChunk: async (plainBuf) => { fs.writeSync(fd, plainBuf); },
    });
    console.log(`Restored ${fileName} -> ${target} (${res.bytes} bytes, ${res.chunks} chunks, sha256=${res.sha256})`);
  } finally {
    fs.closeSync(fd);
  }
}

main().catch(err => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
