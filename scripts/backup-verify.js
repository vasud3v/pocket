#!/usr/bin/env node
'use strict';

// Read-only integrity check for HF -> Discord backups.
// Picks 1 random verified file (or a specified file_name), verifies every chunk
// message still exists on Discord, decrypts if encrypted, checks SHA-256, and
// optionally alerts ALERT_WEBHOOK_URL on any failure.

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
  if (!msgRes.ok) throw new Error(`Discord message ${messageId} missing (${msgRes.status})`);
  const msg = await msgRes.json();
  const att = msg && Array.isArray(msg.attachments) ? msg.attachments[0] : null;
  if (!att || !att.url) throw new Error(`Discord message ${messageId} has no attachment.`);
  const binRes = await fetch(att.url);
  if (!binRes.ok) throw new Error(`Attachment download failed (${binRes.status}) for ${messageId}`);
  return Buffer.from(await binRes.arrayBuffer());
}

async function alertWebhook(message) {
  const url = String(process.env.ALERT_WEBHOOK_URL || '').trim();
  if (!url) return;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'MewPocket Alerts', content: message }),
  }).catch(() => {});
}

async function main() {
  const targetName = process.argv[2] || null;
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  const botToken = String(process.env.DISCORD_BOT_TOKEN || '');
  const encryptionKey = process.env.BACKUP_ENCRYPTION_KEY || null;
  if (!base || !key || !botToken) {
    console.error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and DISCORD_BOT_TOKEN.');
    process.exit(2);
  }

  const query = targetName
    ? `hf_backups?file_name=eq.${encodeURIComponent(targetName)}&limit=1`
    : 'hf_backups?state=eq.verified&order=verified_at.desc&limit=50';
  const rows = await sbGet(base, key, query);
  if (!Array.isArray(rows) || !rows.length) {
    console.log('No verified backups found to verify.');
    return;
  }
  const manifest = targetName ? rows[0] : rows[Math.floor(Math.random() * rows.length)];
  const chunks = await sbGet(base, key, `hf_backup_chunks?file_name=eq.${encodeURIComponent(manifest.file_name)}&order=chunk_index.asc`);

  try {
    const res = await restoreFile({
      manifest,
      chunks,
      encryptionKey,
      fetchChunk: (row) => fetchDiscordAttachment(botToken, row.discord_channel_id, row.discord_message_id),
      writeChunk: async () => {}, // discard bytes after SHA-256 check
    });
    console.log(`VERIFIED ${manifest.file_name}: ${res.bytes} bytes, ${res.chunks} chunk(s), sha256=${res.sha256}`);
  } catch (err) {
    const msg = `🚨 Backup verify FAILED for \`${manifest.file_name}\`: ${err && err.message ? err.message : err}`;
    console.error(msg);
    await alertWebhook(msg);
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
