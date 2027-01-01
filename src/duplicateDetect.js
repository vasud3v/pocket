'use strict';

// Smart perceptual duplicate video detector.
// Computes a compact 64-bit difference hash (dHash) over sampled frames using
// ffmpeg raw grayscale output, then compares Hamming distance so even
// re-encoded or resized copies of the same video are flagged as duplicates.

const { spawn } = require('child_process');
const { config } = require('./config');

const SAMPLE_WIDTH = 9;
const SAMPLE_HEIGHT = 8;
const FRAME_BYTES = SAMPLE_WIDTH * SAMPLE_HEIGHT; // 72 bytes per frame
const DEFAULT_MAX_DISTANCE = 10; // out of 64 bits

function computeDHashFromGray9x8(buf) {
  if (!buf || buf.length < FRAME_BYTES) return null;
  let hex = '';
  for (let y = 0; y < SAMPLE_HEIGHT; y += 1) {
    let byte = 0;
    for (let x = 0; x < 8; x += 1) {
      const left = buf[y * SAMPLE_WIDTH + x];
      const right = buf[y * SAMPLE_WIDTH + x + 1];
      byte = (byte << 1) | (left > right ? 1 : 0);
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function hammingDistanceHex(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return 64;
  if (hexA.length !== hexB.length || hexA.length === 0) return 64;
  let dist = 0;
  for (let i = 0; i < hexA.length; i += 2) {
    let x = parseInt(hexA.slice(i, i + 2), 16) ^ parseInt(hexB.slice(i, i + 2), 16);
    while (x) {
      dist += x & 1;
      x >>= 1;
    }
  }
  return dist;
}

function compareSignatures(sigA, sigB, { maxFrameDist = DEFAULT_MAX_DISTANCE } = {}) {
  const a = Array.isArray(sigA) ? sigA : [];
  const b = Array.isArray(sigB) ? sigB : [];
  if (!a.length || !b.length) return { duplicate: false, matchRatio: 0, avgDistance: 64 };
  const count = Math.min(a.length, b.length);
  let matched = 0;
  let totalDist = 0;
  for (let i = 0; i < count; i += 1) {
    const d = hammingDistanceHex(a[i], b[i]);
    totalDist += d;
    if (d <= maxFrameDist) matched += 1;
  }
  const matchRatio = matched / count;
  const avgDistance = totalDist / count;
  return {
    duplicate: matchRatio >= 0.75 && avgDistance <= maxFrameDist,
    matchRatio: Number(matchRatio.toFixed(3)),
    avgDistance: Number(avgDistance.toFixed(2)),
  };
}

function findDuplicates(candidates, targetSignature, opts = {}) {
  const hits = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || !c.name || !Array.isArray(c.signature)) continue;
    const score = compareSignatures(targetSignature, c.signature, opts);
    if (score.duplicate) {
      hits.push({ name: c.name, ...score });
    }
  }
  hits.sort((x, y) => x.avgDistance - y.avgDistance);
  return hits;
}

function extractFrameSignature(inputPath, { samples = 5, durationSec = 0, timeoutMs = 45_000 } = {}) {
  return new Promise((resolve) => {
    const bin = (config.large && config.large.ffmpegPath) || 'ffmpeg';
    const fpsExpr = durationSec > 0
      ? `${Math.max(0.01, samples / durationSec).toFixed(5)}`
      : '0.2';
    const args = [
      '-hide_banner', '-v', 'error',
      '-i', inputPath,
      '-vf', `fps=${fpsExpr},scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:flags=area,format=gray`,
      '-frames:v', String(samples),
      '-f', 'rawvideo',
      'pipe:1',
    ];
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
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
      const buf = Buffer.concat(chunks);
      const hashes = [];
      for (let off = 0; off + FRAME_BYTES <= buf.length && hashes.length < samples; off += FRAME_BYTES) {
        const h = computeDHashFromGray9x8(buf.subarray(off, off + FRAME_BYTES));
        if (h) hashes.push(h);
      }
      finish(hashes);
    });
  });
}

module.exports = {
  SAMPLE_WIDTH,
  SAMPLE_HEIGHT,
  FRAME_BYTES,
  DEFAULT_MAX_DISTANCE,
  computeDHashFromGray9x8,
  hammingDistanceHex,
  compareSignatures,
  findDuplicates,
  extractFrameSignature,
};
