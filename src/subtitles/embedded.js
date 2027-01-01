'use strict';

// Embedded subtitle extractor (fast path — zero ASR CPU).
// Detects text-based subtitle streams (mov_text, subrip/srt, ass, ssa, webvtt)
// inside uploaded MKV/MP4/MOV files using ffprobe, skips bitmap tracks
// (PGS/VobSub), and extracts them directly to WebVTT with ffmpeg.

const { spawn } = require('child_process');
const { config } = require('../config');
const vtt = require('./vtt');

const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);

const LANG_LABELS = {
  en: 'English', eng: 'English',
  ja: 'Japanese', jpn: 'Japanese',
  zh: 'Chinese', zho: 'Chinese', chi: 'Chinese',
  hi: 'Hindi', hin: 'Hindi',
  es: 'Spanish', spa: 'Spanish',
  fr: 'French', fra: 'French', fre: 'French',
  de: 'German', deu: 'German', ger: 'German',
  ko: 'Korean', kor: 'Korean',
  ru: 'Russian', rus: 'Russian',
  pt: 'Portuguese', por: 'Portuguese',
  it: 'Italian', ita: 'Italian',
  ar: 'Arabic', ara: 'Arabic',
  und: 'Unknown',
};

function normalizeLang(raw) {
  const code = String(raw || 'und').trim().toLowerCase();
  const map = {
    eng: 'en', jpn: 'ja', zho: 'zh', chi: 'zh', hin: 'hi', spa: 'es',
    fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', kor: 'ko', rus: 'ru',
    por: 'pt', ita: 'it', ara: 'ar',
  };
  return map[code] || (code || 'und').slice(0, 8);
}

function labelForLang(lang, suffix = '') {
  const base = LANG_LABELS[String(lang || 'und').toLowerCase()] || String(lang || 'Auto').toUpperCase();
  return suffix ? `${base} (${suffix})` : base;
}

function runCapture(bin, args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${bin} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-2048); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error(`${bin} exited ${code}: ${stderr.slice(-240)}`));
    });
  });
}

async function probeSubtitleStreams(inputPath) {
  const bin = (config.large && config.large.ffprobePath) || 'ffprobe';
  const out = await runCapture(bin, [
    '-v', 'error',
    '-select_streams', 's',
    '-show_entries', 'stream=index,codec_name:stream_tags=language,title',
    '-of', 'json',
    inputPath,
  ], 20_000);
  let parsed = {};
  try { parsed = JSON.parse(out); } catch { return []; }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  return streams
    .map((s, subIdx) => {
      const codec = String(s.codec_name || '').toLowerCase();
      if (!TEXT_SUB_CODECS.has(codec)) return null;
      const tags = s.tags || {};
      const lang = normalizeLang(tags.language);
      const title = tags.title ? String(tags.title).trim() : '';
      return {
        streamIndex: Number(s.index),
        subIndex: subIdx,
        codec,
        lang,
        title,
        label: title || labelForLang(lang, 'Embedded'),
      };
    })
    .filter(Boolean);
}

async function extractEmbeddedSubtitles(inputPath, { maxTracks = 4 } = {}) {
  const tracks = await probeSubtitleStreams(inputPath).catch(() => []);
  if (!tracks.length) return [];
  const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
  const results = [];
  const seenLang = new Set();
  for (const track of tracks.slice(0, maxTracks)) {
    // Prefer first track per language code to avoid duplicate forced/SDH collisions.
    let lang = track.lang;
    if (seenLang.has(lang)) lang = `${lang}-${track.subIndex}`;
    seenLang.add(lang);
    try {
      const raw = await runCapture(bin, [
        '-hide_banner', '-v', 'error',
        '-i', inputPath,
        '-map', `0:${track.streamIndex}`,
        '-f', 'webvtt',
        'pipe:1',
      ], 60_000);
      const cleanVtt = vtt.sanitizeVtt(raw);
      const cues = vtt.parseVtt(cleanVtt);
      if (!cues.length) continue;
      const transcript = vtt.buildTranscriptText(cues);
      results.push({
        lang,
        label: track.label,
        source: 'embedded',
        status: 'ready',
        vtt_content: cleanVtt,
        transcript_text: transcript,
        word_count: vtt.countWords(transcript),
        duration_s: Math.ceil(cues[cues.length - 1].end || 0),
        engine_version: `ffmpeg-${track.codec}`,
      });
    } catch {
      // Skip broken embedded stream cleanly
    }
  }
  return results;
}

module.exports = {
  TEXT_SUB_CODECS,
  normalizeLang,
  labelForLang,
  probeSubtitleStreams,
  extractEmbeddedSubtitles,
};
