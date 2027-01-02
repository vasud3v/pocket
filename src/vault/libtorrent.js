'use strict';

// Optional libtorrent (C++ rasterbar) fetcher — the same BitTorrent engine
// powering qBittorrent, Deluge, and most cloud seedboxes.
// Adds full uTP + TCP, v1/v2/hybrid magnets, MSE/PE (preferred), Mainline DHT,
// PEX, and sequential piece picking. Falls back cleanly to aria2c -> WebTorrent.

const fs = require('fs');
const os = require('os');
const { tmpRoot } = require('../tmp');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { VaultError } = require('./errors');
const { parseMagnet, mergeTrackers, DEFAULT_TRACKERS, loadLiveTrackers, mimeForName } = require('./magnet');

const SCRIPT_PATH = path.join(__dirname, 'libtorrent_fetch.py');
let cachedPy = null;
let checked = false;

function findPythonWithLibtorrent() {
  if (checked) return cachedPy;
  checked = true;
  if (process.env.VAULT_LIBTORRENT === '0') return null;
  const candidates = process.env.VAULT_PYTHON_BIN
    ? [process.env.VAULT_PYTHON_BIN]
    : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      const res = spawnSync(bin, ['-c', 'import libtorrent; print(libtorrent.version)'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      if (res.status === 0) {
        cachedPy = bin;
        return bin;
      }
    } catch { /* try next */ }
  }
  return null;
}

function hasLibtorrent() {
  return Boolean(findPythonWithLibtorrent());
}

async function openLibtorrentSource(options = {}) {
  const {
    url,
    torrentBuffer = null,
    maxBytes = Number.MAX_SAFE_INTEGER,
    signal,
    preferredName = null,
    trackers = null,
    onBytes = null,
    metadataMs = Number(process.env.VAULT_MAGNET_METADATA_MS) || 180000,
    torrentIdleMs = Number(process.env.VAULT_TORRENT_IDLE_MS) || 120000,
  } = options;

  const pyBin = findPythonWithLibtorrent();
  if (!pyBin) {
    throw new VaultError('source_unavailable', 'libtorrent is not available.', { retryable: true });
  }

  const isBuffer = Buffer.isBuffer(torrentBuffer) && torrentBuffer.length > 0;
  const parsed = isBuffer ? { url: null, name: null, trackers: [] } : parseMagnet(url);
  if (!isBuffer && !parsed) {
    throw new VaultError('invalid_url', 'Enter a valid magnet link.');
  }

  const baseTmp = process.env.VAULT_TEMP_DIR || tmpRoot();
  fs.mkdirSync(baseTmp, { recursive: true });
  const workDir = path.join(baseTmp, `mewpocket-lt-${crypto.randomBytes(6).toString('hex')}`);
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
    const cfg = JSON.stringify({
      target,
      dir: workDir,
      isTorrentFile: isBuffer,
      trackers: merged,
      metadataSec: Math.max(30, Math.round(metadataMs / 1000)),
      idleSec: Math.max(30, Math.round(torrentIdleMs / 1000)),
      maxConns: Number(process.env.VAULT_MAGNET_MAX_CONNS) || 300,
      preferredName,
    });

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let buf = '';
      let lastErr = null;
      let donePayload = null;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(val);
      };
      const onAbort = () => {
        if (proc && proc.exitCode === null) { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
        finish(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
      };
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      proc = spawn(pyBin, [SCRIPT_PATH, cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
      proc.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.event === 'ready' && Number(ev.size) > maxBytes) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            return finish(new VaultError('too_large', 'The file is larger than the allowed size.'));
          }
          if (ev.event === 'progress' && typeof onBytes === 'function') {
            try { onBytes(Number(ev.bytes) || 0, ev); } catch { /* ignore */ }
          }
          if (ev.event === 'done') donePayload = ev;
          if (ev.event === 'error') lastErr = ev;
        }
      });
      proc.on('error', err => {
        finish(new VaultError('source_unavailable', `libtorrent failed to start: ${err.message}`, { retryable: true }));
      });
      proc.on('close', code => {
        if (code === 0 && donePayload && donePayload.path && fs.existsSync(donePayload.path)) {
          return finish(null, donePayload);
        }
        const msg = (lastErr && lastErr.message) || `libtorrent exited (${code})`;
        finish(new VaultError(
          lastErr && lastErr.code === 'invalid_url' ? 'invalid_url' : 'source_unavailable',
          msg,
          { retryable: true },
        ));
      });
    });

    const filename = result.name || parsed.name || 'vault-file';
    const size = Number(result.size) || fs.statSync(result.path).size;
    if (size <= 0) throw new VaultError('empty_file', 'The torrent file is empty.');
    if (size > maxBytes) throw new VaultError('too_large', 'The file is larger than the allowed size.');
    stream = fs.createReadStream(result.path);
    stream.on('close', cleanup);
    return {
      mime: mimeForName(filename),
      size,
      filename,
      engine: 'libtorrent',
      stream,
      close: cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

module.exports = {
  hasLibtorrent,
  openLibtorrentSource,
};
