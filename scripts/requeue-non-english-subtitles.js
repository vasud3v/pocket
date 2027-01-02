#!/usr/bin/env node
'use strict';

// Finds videos whose ready subtitles are non-English (by lang code or by
// Cyrillic/Japanese/Korean/Arabic script ratio) and upserts a pending
// `(file_name, lang='en', source='tinyasr')` job for English translation.
//
// Safe by design:
//   - Defaults to --dry-run (never mutates unless --apply is passed).
//   - Never overwrites embedded subtitle tracks.
//   - Uses upsert on (file_name, lang, source) so existing rows never 409.
//   - Skips files that already have a ready/pending/running English track.
//   - Paginates past PostgREST's 1000-row limit.
//
// Usage:
//   node scripts/requeue-non-english-subtitles.js           # dry-run
//   node scripts/requeue-non-english-subtitles.js --apply   # queue updates

require('../src/loadEnv');

const APPLY = process.argv.includes('--apply');
const PAGE_SIZE = 1000;
const FOREIGN_SCRIPT_RE = /[\u0400-\u04FF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF]/g;

function hasForeignScript(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (clean.length < 10) return false;
  const count = (clean.match(FOREIGN_SCRIPT_RE) || []).length;
  return count / clean.length >= 0.15;
}

function isEnglishLang(lang) {
  return /^en(?:[-_]|$)/i.test(String(lang || ''));
}

async function fetchAllRows(baseUrl, headers) {
  const all = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const resp = await fetch(
      `${baseUrl}/rest/v1/video_subtitles?select=id,file_name,lang,label,source,status,transcript_text&order=file_name.asc,id.asc&limit=${PAGE_SIZE}&offset=${offset}`,
      { headers },
    );
    if (!resp.ok) throw new Error(`Failed to list video_subtitles: HTTP ${resp.status}`);
    const page = await resp.json();
    if (!Array.isArray(page) || !page.length) break;
    all.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return all;
}

async function main() {
  const baseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!baseUrl || !key) {
    console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
    process.exit(1);
  }
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    'User-Agent': 'curl/8.5.0',
  };

  const rows = await fetchAllRows(baseUrl, headers);

  // Track files that already have a clean English track (or an in-flight one).
  const hasCleanEnglish = new Set();
  for (const r of rows) {
    if (!r || !r.file_name) continue;
    if (isEnglishLang(r.lang) && !hasForeignScript(r.transcript_text)) {
      if (r.status === 'ready' || r.status === 'pending' || r.status === 'running') {
        hasCleanEnglish.add(r.file_name);
      }
    }
  }

  const targetFiles = new Map();
  for (const r of rows) {
    if (!r || !r.file_name || r.status !== 'ready') continue;
    if (hasCleanEnglish.has(r.file_name)) continue;
    const isForeign = !isEnglishLang(r.lang) || hasForeignScript(r.transcript_text);
    if (!isForeign) continue;
    if (!targetFiles.has(r.file_name)) {
      targetFiles.set(r.file_name, r);
    }
  }

  const candidates = Array.from(targetFiles.values());
  console.log(`Scanned ${rows.length} subtitle row(s); found ${candidates.length} file(s) needing English translation.`);
  for (const r of candidates) {
    console.log(`  - ${r.file_name} [${r.lang}] (${r.source}): ${r.label || ''}`);
  }

  if (!APPLY) {
    console.log('\nDry-run complete. Re-run with --apply to upsert English translation jobs.');
    return;
  }

  let queued = 0;
  for (const r of candidates) {
    const upsertResp = await fetch(
      `${baseUrl}/rest/v1/video_subtitles?on_conflict=file_name,lang,source`,
      {
        method: 'POST',
        headers: { ...headers, Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          file_name: r.file_name,
          lang: 'en',
          label: 'English (Auto)',
          source: 'tinyasr',
          status: 'pending',
          attempts: 0,
          last_error: null,
          locked_by: null,
          locked_at: null,
          updated_at: Date.now(),
        }),
      },
    );
    if (upsertResp.ok) queued += 1;
    else console.warn(`  ! Failed to queue ${r.file_name}: HTTP ${upsertResp.status}`);
  }
  console.log(`\nQueued ${queued}/${candidates.length} file(s) for English translation.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
