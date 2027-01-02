'use strict';

// Optional aria2c (C++) torrent/magnet fetcher for headless cloud & CI runners.
// Much faster DHT/BEP-9 metadata resolution and lower memory overhead than
// pure-JS WebTorrent. Falls back cleanly to WebTorrent when aria2c is absent.

const fs = require('fs');
const os = require('os');
const { tmpRoot } = require('../tmp');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { VaultError } = require('./errors');
const { sanitizeFilename } = require('./fetch');
const { DEFAULT_TRACKERS, mergeTrackers, parseMagnet, mimeForName, loadLiveTrackers } = require('./magnet');

let cachedAvailable = null;

function aria2Binary() {
  return process.env.VAULT_ARIA2_BIN || 'aria2c';
}

function hasAria2({ force = false } = {}) {
  if (cachedAvailable !== null && !force) return cachedAvailable;
  try {
    const res = spawnSync(aria2Binary(), ['--version'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    cachedAvailable = res.status === 0;
  } catch {
    cachedAvailable = false;
  }
  return cachedAvailable;
}

function walkFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) {
      if (/\.aria2$/i.test(entry.name) || /\.torrent$/i.test(entry.name)) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch { size = 0; }
      if (size > 0) out.push({ path: full, name: entry.name, size });
    }
  }
  return out;
}

function pickLargest(files, preferredName) {
  if (!files.length) return null;
  if (files.length === 1) return files[0];
  if (preferredName) {
    const target = path.basename(sanitizeFilename(String(preferredName), '')).toLowerCase();
    if (target) {
      const match = files.find(f => f.name.toLowerCase() === target);
      if (match) return match;
    }
  }
  return files.reduce((best, f) => (f.size > best.size ? f : best), files[0]);
}

function buildAria2Args({ target, dir, trackers, maxConns = 200, dhtFilePath = null, stopTimeoutSec = 180 }) {
  const args = [
    '--seed-time=0',
    `--bt-stop-timeout=${Math.max(15, Math.min(600, Math.round(Number(stopTimeoutSec) || 180)))}`,
    '--enable-dht=true',
    // GitHub Actions runners lack reliable external IPv6 UDP routing; dht6=true
    // can hang peer discovery on unreachable IPv6 DHT nodes.
    '--enable-dht6=false',
    '--dht-entry-point=router.bittorrent.com:6881',
    '--dht-listen-port=6881-6999',
    '--listen-port=6881-6999',
    '--bt-enable-lpd=false',
    '--enable-peer-exchange=true',
    '--bt-min-crypto-level=plain',
    '--bt-require-crypto=false',
    '--bt-metadata-only=false',
    '--bt-hash-check-seed=false',
    '--bt-detach-seed-only=true',
    '--bt-tracker-connect-timeout=15',
    '--bt-tracker-timeout=15',
    '--bt-max-open-files=200',
    '--bt-request-peer-speed-limit=100K',
    '--follow-torrent=mem',
    '--file-allocation=none',
    '--summary-interval=1',
    '--continue=true',
    '--max-connection-per-server=16',
    `--bt-max-peers=${Math.max(10, Math.min(200, Number(maxConns) || 200))}`,
    '--console-log-level=warn',
    '--download-result=hide',
    `--dir=${dir}`,
  ];
  const dhtPath = dhtFilePath || process.env.VAULT_DHT_PATH || '';
  if (dhtPath) {
    const dhtDir = path.dirname(dhtPath);
    try { fs.mkdirSync(dhtDir, { recursive: true }); } catch { /* ignore */ }
    if (fs.existsSync(dhtDir)) args.push(`--dht-file-path=${dhtPath}`);
  }
  if (Array.isArray(trackers) && trackers.length) {
    args.push(`--bt-tracker=${trackers.join(',')}`);
  }
  args.push(target);
  return args;
}

async function openAria2Source(options = {}) {
  const {
    url,
    torrentBuffer = null,
    maxBytes = Number.MAX_SAFE_INTEGER,
    signal,
    totalMs = Number(process.env.VAULT_FETCH_TOTAL_MS) || 60 * 60 * 1000,
    preferredName = null,
    trackers = null,
    onBytes = null,
  } = options;

  const isBuffer = Buffer.isBuffer(torrentBuffer) && torrentBuffer.length > 0;
  const parsed = isBuffer ? { url: null, name: null, trackers: [] } : parseMagnet(url);
  if (!isBuffer && !parsed) throw new VaultError('invalid_url', 'Enter a valid magnet link.');

  const baseTmp = process.env.VAULT_TEMP_DIR || tmpRoot();
  fs.mkdirSync(baseTmp, { recursive: true });
  const workDir = path.join(baseTmp, `mewpocket-aria2-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(workDir, { recursive: true });

  let cleaned = false;
  let proc = null;
  let stream = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (stream) { try { stream.destroy(); } catch { /* ignore */ } }
    if (proc && proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
  };

  try {
    let target = parsed.url;
    if (isBuffer) {
      target = path.join(workDir, 'source.torrent');
      fs.writeFileSync(target, torrentBuffer);
    }

    const live = trackers ? [] : await (typeof loadLiveTrackers === 'function' ? loadLiveTrackers() : Promise.resolve([]));
    const merged = mergeTrackers(trackers || DEFAULT_TRACKERS, mergeTrackers(live, parsed.trackers));
    const stopTimeoutSec = Math.max(15, Math.round((Number(options.metadataMs || process.env.VAULT_MAGNET_METADATA_MS) || 180000) / 1000));
    const args = buildAria2Args({
      target,
      dir: workDir,
      trackers: merged,
      maxConns: Number(process.env.VAULT_MAGNET_MAX_CONNS) || 200,
      stopTimeoutSec,
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      let stderrTail = '';
      let progressTimer = null;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (progressTimer) clearInterval(progressTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      if (typeof onBytes === 'function') {
        progressTimer = setInterval(() => {
          if (settled) return;
          const cur = pickLargest(walkFiles(workDir), preferredName);
          if (cur && cur.size > 0) {
            try { onBytes(cur.size); } catch { /* ignore */ }
          }
        }, 1000);
        if (progressTimer.unref) progressTimer.unref();
      }
      const onAbort = () => {
        if (proc && proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
        finish(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
      };
      const timer = setTimeout(() => {
        if (proc && proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
        finish(new VaultError('source_unavailable', 'Torrent download timed out.', { retryable: true }));
      }, totalMs);
      if (timer.unref) timer.unref();

      if (signal && signal.aborted) return onAbort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      proc = spawn(aria2Binary(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
      proc.stderr.on('data', chunk => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
      });
      proc.once('error', err => {
        finish(new VaultError('source_unavailable', `aria2c failed to start: ${err.message}`, { retryable: true }));
      });
      proc.once('close', code => {
        if (code === 0) return finish(null);
        finish(new VaultError('source_unavailable', `aria2c exited (${code})${stderrTail ? ': ' + stderrTail.trim() : ''}`, { retryable: true }));
      });
    });

    const files = walkFiles(workDir);
    const chosen = pickLargest(files, preferredName);
    if (!chosen) throw new VaultError('empty_file', 'The torrent has no files to save.');
    if (chosen.size > maxBytes) {
      throw new VaultError('too_large', 'The file in this torrent is larger than the allowed size.');
    }

    const filename = sanitizeFilename(chosen.name || parsed.name || 'vault-file');
    const mime = mimeForName(filename);
    stream = fs.createReadStream(chosen.path);

    return {
      mode: 'stream',
      stream,
      totalSize: chosen.size,
      etag: null,
      mime,
      filename,
      fileCount: files.length,
      engine: 'aria2c',
      close: cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

module.exports = {
  hasAria2,
  buildAria2Args,
  openAria2Source,
};
