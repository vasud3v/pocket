#!/usr/bin/env node
'use strict';

// Finds ready subtitle rows that are non-English (by lang code or by
// Cyrillic/Japanese/Korean/Arabic script ratio) and re-queues them for
// English translation via Whisper (`task=translate`).
//
// Usage:
//   node scripts/requeue-non-english-subtitles.js           # dry-run (default)
//   node scripts/requeue-non-english-subtitles.js --apply   # queue updates

require('../src/loadEnv');

const APPLY = process.argv.includes('--apply');
const FOREIGN_SCRIPT_RE = /[\u0400-\u04FF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\u0600-\u06FF]/g;

function hasForeignScript(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (clean.length < 10) return false;
  const count = (clean.match(FOREIGN_SCRIPT_RE) || []).length;
  return count / clean.length >= 0.15;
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

  const resp = await fetch(
    `${baseUrl}/rest/v1/video_subtitles?status=eq.ready&select=id,file_name,lang,label,source,transcript_text&limit=1000`,
    { headers },
  );
  if (!resp.ok) {
    console.error(`Failed to list video_subtitles: HTTP ${resp.status}`);
    process.exit(1);
  }
  const rows = await resp.json();
  const candidates = (Array.isArray(rows) ? rows : []).filter(r => {
    const lang = String(r.lang || '').toLowerCase();
    return (lang && lang !== 'en') || hasForeignScript(r.transcript_text);
  });

  console.log(`Scanned ${rows.length} ready subtitle row(s); found ${candidates.length} non-English candidate(s).`);
  for (const r of candidates) {
    console.log(`  - ${r.file_name} [${r.lang}] (${r.source}): ${r.label || ''}`);
  }

  if (!APPLY) {
    console.log('\nDry-run complete. Re-run with --apply to queue English re-translation jobs.');
    return;
  }

  let queued = 0;
  for (const r of candidates) {
    const patchResp = await fetch(`${baseUrl}/rest/v1/video_subtitles?id=eq.${encodeURIComponent(r.id)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        status: 'pending',
        lang: 'und',
        label: 'English (Auto)',
        last_error: null,
        locked_by: null,
        locked_at: null,
        attempts: 0,
        updated_at: Date.now(),
      }),
    });
    if (patchResp.ok) queued += 1;
    else console.warn(`  ! Failed to requeue ${r.file_name} (id=${r.id}): HTTP ${patchResp.status}`);
  }
  console.log(`\nRe-queued ${queued}/${candidates.length} row(s) for English translation.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
