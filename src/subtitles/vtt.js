'use strict';

// Smart WebVTT / SRT engine for MewPocket subtitles.
// - Breaks word-timestamp arrays into readable cues (punctuation, pauses >0.6s,
//   max 2 lines x 42 chars, CPS target ~19, min duration 1.0s, no overlaps).
// - Suppresses repeated n-gram hallucination loops over silence/music.
// - Escapes cue text so untrusted ASR output can never inject HTML/VTT directives.
// - Parses WebVTT back into structured cues for the Interactive Transcript Drawer
//   and spoken-word search jump timestamps.

const SENTENCE_END_RE = /[.!?。！？…]$/;
const CLAUSE_END_RE = /[,;:、，；：]$/;

function pad(n, width = 2) {
  return String(Math.max(0, Math.floor(n))).padStart(width, '0');
}

function formatVttTime(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const totalMs = Math.round(safe * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

function formatSrtTime(seconds) {
  return formatVttTime(seconds).replace('.', ',');
}

function parseTimestamp(raw) {
  const m = String(raw || '').trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number(m[4]);
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function escapeCueText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/-->/g, '--\u200B>')
    .trim();
}

function wrapLines(text, maxLineChars = 42, maxLines = 2) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxLineChars) return [clean];
  const words = clean.split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= maxLineChars) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      cur = w;
      if (lines.length >= maxLines - 1) {
        // Remainder stays on last line
        const idx = words.indexOf(w);
        cur = words.slice(idx).join(' ');
        break;
      }
    }
  }
  if (cur) lines.push(cur);
  // Balance two-line cues visually if the second line is much shorter.
  if (lines.length === 2 && lines[0].length - lines[1].length > 14) {
    const mid = Math.floor(clean.length / 2);
    let split = clean.lastIndexOf(' ', mid + 6);
    if (split < Math.floor(clean.length * 0.35)) split = clean.indexOf(' ', mid);
    if (split > 0 && split < clean.length - 1) {
      const a = clean.slice(0, split).trim();
      const b = clean.slice(split + 1).trim();
      if (a.length <= maxLineChars + 4 && b.length <= maxLineChars + 4) {
        return [a, b];
      }
    }
  }
  return lines;
}

// Suppress simple hallucination loops like "yeah yeah yeah yeah yeah"
function collapseLoops(words, maxRepeat = 3) {
  if (!Array.isArray(words) || words.length <= maxRepeat) return words || [];
  const out = [];
  let runNorm = '';
  let runCount = 0;
  for (const w of words) {
    const norm = String(w.word || w.text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (norm && norm === runNorm) {
      runCount += 1;
      if (runCount > maxRepeat) continue;
    } else {
      runNorm = norm;
      runCount = 1;
    }
    out.push(w);
  }
  return out;
}

/**
 * Converts TinyASR word timestamps `[{ word, start, end }, ...]` into readable
 * cues `{ start, end, text, words }[]`.
 */
function buildCuesFromWords(rawWords, opts = {}) {
  const maxChars = Number(opts.maxChars) || 84;
  const maxLineChars = Number(opts.maxLineChars) || 42;
  const maxCueDur = Number(opts.maxCueDur) || 6.5;
  const minCueDur = Number(opts.minCueDur) || 1.0;
  const pauseBreak = Number(opts.pauseBreak) || 0.6;
  const words = collapseLoops(
    (Array.isArray(rawWords) ? rawWords : [])
      .map(w => ({
        word: String(w.word ?? w.text ?? '').trim(),
        start: Number(w.start ?? w.t0 ?? 0),
        end: Number(w.end ?? w.t1 ?? Number(w.start ?? w.t0 ?? 0) + 0.2),
      }))
      .filter(w => w.word && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end >= w.start),
  );
  if (!words.length) return [];

  const cues = [];
  let bucket = [];
  let charCount = 0;

  function flush() {
    if (!bucket.length) return;
    const text = bucket.map(w => w.word).join(' ').replace(/\s+([,.!?;:])/g, '$1').trim();
    const start = bucket[0].start;
    let end = Math.max(bucket[bucket.length - 1].end, start + minCueDur);
    const wrapped = wrapLines(text, maxLineChars, 2).join('\n');
    cues.push({ start, end, text: wrapped, plain: text, words: bucket.slice() });
    bucket = [];
    charCount = 0;
  }

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const prev = bucket[bucket.length - 1];
    if (prev) {
      const gap = w.start - prev.end;
      const dur = w.end - bucket[0].start;
      const wouldExceedChars = charCount + 1 + w.word.length > maxChars;
      const prevSentence = SENTENCE_END_RE.test(prev.word);
      const prevClause = CLAUSE_END_RE.test(prev.word);
      if (gap >= pauseBreak || prevSentence || wouldExceedChars || dur >= maxCueDur || (prevClause && charCount >= 42)) {
        flush();
      }
    }
    bucket.push(w);
    charCount += (charCount ? 1 : 0) + w.word.length;
  }
  flush();

  // Prevent overlapping cues
  for (let i = 0; i < cues.length - 1; i += 1) {
    if (cues[i].end > cues[i + 1].start - 0.02) {
      cues[i].end = Math.max(cues[i].start + 0.2, cues[i + 1].start - 0.02);
    }
  }
  return cues;
}

function formatCuesToVtt(cues, opts = {}) {
  const karaoke = opts.karaoke === true;
  const lines = ['WEBVTT', ''];
  cues.forEach((cue, idx) => {
    lines.push(String(idx + 1));
    lines.push(`${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}`);
    if (karaoke && Array.isArray(cue.words) && cue.words.length > 1) {
      const tagged = cue.words
        .map((w, i) => (i === 0 ? escapeCueText(w.word) : `<${formatVttTime(w.start)}>${escapeCueText(w.word)}`))
        .join(' ');
      lines.push(tagged);
    } else {
      lines.push(escapeCueText(cue.text || cue.plain || ''));
    }
    lines.push('');
  });
  return lines.join('\n');
}

function buildTranscriptText(cues, paragraphGapSec = 2.0) {
  if (!Array.isArray(cues) || !cues.length) return '';
  const paragraphs = [];
  let cur = [];
  for (let i = 0; i < cues.length; i += 1) {
    const c = cues[i];
    const text = String(c.plain || c.text || '').replace(/\n+/g, ' ').trim();
    if (!text) continue;
    const prev = i > 0 ? cues[i - 1] : null;
    if (prev && (c.start - prev.end >= paragraphGapSec || cur.join(' ').length > 360)) {
      paragraphs.push(cur.join(' '));
      cur = [];
    }
    cur.push(text);
  }
  if (cur.length) paragraphs.push(cur.join(' '));
  return paragraphs.join('\n\n');
}

function parseVtt(vttText) {
  const raw = String(vttText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = raw.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd());
    if (!lines.length) continue;
    if (/^WEBVTT\b/i.test(lines[0]) || /^NOTE\b/i.test(lines[0]) || /^STYLE\b/i.test(lines[0])) continue;
    const timeIdx = lines.findIndex(l => l.includes('-->'));
    if (timeIdx === -1) continue;
    const [startRaw, rest] = lines[timeIdx].split('-->');
    const endRaw = String(rest || '').trim().split(/\s+/)[0];
    const start = parseTimestamp(startRaw);
    const end = parseTimestamp(endRaw);
    if (start === null || end === null || end < start) continue;
    const textLines = lines.slice(timeIdx + 1)
      .map(l => l.replace(/<\d{1,2}:\d{2}:\d{2}\.\d{3}>/g, '').replace(/<[^>]+>/g, '').trim())
      .filter(Boolean);
    if (!textLines.length) continue;
    const plain = textLines.join(' ');
    cues.push({ start, end, text: textLines.join('\n'), plain });
  }
  return cues;
}

function vttToSrt(vttText) {
  const cues = parseVtt(vttText);
  return cues.map((c, idx) => (
    `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`
  )).join('\n');
}

function srtToVtt(srtText) {
  const normalized = String(srtText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  const cues = parseVtt(`WEBVTT\n\n${normalized}`);
  return formatCuesToVtt(cues);
}

function sanitizeVtt(rawText) {
  const text = String(rawText || '');
  if (/^\s*WEBVTT\b/i.test(text)) {
    return formatCuesToVtt(parseVtt(text));
  }
  return srtToVtt(text);
}

function findSnippetAndTimestamp(vttText, query) {
  const cues = parseVtt(vttText);
  const needle = String(query || '').trim().toLowerCase();
  if (!needle || !cues.length) return { t: 0, snippet: '' };
  const hit = cues.find(c => c.plain.toLowerCase().includes(needle));
  if (hit) return { t: Math.floor(hit.start), snippet: hit.plain.slice(0, 180) };
  const terms = needle.split(/\s+/).filter(Boolean);
  const partial = cues.find(c => terms.some(term => c.plain.toLowerCase().includes(term)));
  if (partial) return { t: Math.floor(partial.start), snippet: partial.plain.slice(0, 180) };
  return { t: Math.floor(cues[0].start), snippet: cues[0].plain.slice(0, 180) };
}

function countWords(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
}

module.exports = {
  formatVttTime,
  formatSrtTime,
  parseTimestamp,
  escapeCueText,
  wrapLines,
  collapseLoops,
  buildCuesFromWords,
  formatCuesToVtt,
  buildTranscriptText,
  parseVtt,
  vttToSrt,
  srtToVtt,
  sanitizeVtt,
  findSnippetAndTimestamp,
  countWords,
};
