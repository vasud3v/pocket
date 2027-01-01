'use strict';

// Embedded video chapter extractor & silent/intro gap detector.
// Zero re-encoding — reads container chapter metadata via ffprobe and parses
// optional ffmpeg silencedetect output for Netflix-style "Skip Intro" markers.

const { spawn } = require('child_process');
const { config } = require('./config');

function parseChapters(probeJson) {
  const raw = Array.isArray(probeJson && probeJson.chapters) ? probeJson.chapters : [];
  return raw
    .map((c, idx) => {
      const start = Math.max(0, Number(c && c.start_time) || 0);
      const end = Math.max(start, Number(c && c.end_time) || start);
      const title = (c && c.tags && c.tags.title ? String(c.tags.title).trim() : '') || `Chapter ${idx + 1}`;
      return {
        index: idx,
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        title: title.slice(0, 80),
      };
    })
    .filter(c => c.end >= c.start);
}

/**
 * Parses ffmpeg silencedetect stderr to find an early intro boundary
 * (e.g., silence gap ending between 15s and 180s marks likely end of intro).
 */
function parseSilenceIntro(stderr, { minIntroSec = 15, maxIntroSec = 180, minSilenceDur = 1.2 } = {}) {
  const text = String(stderr || '');
  const endRe = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/g;
  let m;
  while ((m = endRe.exec(text)) !== null) {
    const endSec = Number(m[1]);
    const durSec = Number(m[2]);
    if (Number.isFinite(endSec) && Number.isFinite(durSec)
      && endSec >= minIntroSec && endSec <= maxIntroSec && durSec >= minSilenceDur) {
      return { start: 0, end: Number(endSec.toFixed(2)), confidence: 'silence_boundary' };
    }
  }
  return null;
}

function probeChapters(inputPath, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const bin = (config.large && config.large.ffprobePath) || 'ffprobe';
    const child = spawn(bin, [
      '-v', 'error',
      '-show_chapters',
      '-of', 'json',
      inputPath,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish([]);
    }, timeoutMs);
    child.stdout.on('data', d => chunks.push(d));
    child.on('error', () => finish([]));
    child.on('close', code => {
      if (code !== 0) return finish([]);
      try {
        finish(parseChapters(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      } catch {
        finish([]);
      }
    });
  });
}

module.exports = {
  parseChapters,
  parseSilenceIntro,
  probeChapters,
};
