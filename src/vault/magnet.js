'use strict';

// Magnet link support for the vault worker. A magnet link is read with the
// WebTorrent library (loaded lazily because it is ESM-only) and exposed with
// the same source shape as openVaultSource in fetch.js, so the worker can pump
// it into the normal private vault upload path.

const fs = require('fs');
const os = require('os');
const { tmpRoot } = require('../tmp');
const path = require('path');
const crypto = require('crypto');
const { VaultError } = require('./errors');
const { sanitizeFilename } = require('./fetch');

const DEFAULT_TRACKERS = [
  // UDP trackers
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  // HTTP/HTTPS trackers (critical on cloud/CI runners that throttle UDP)
  'http://tracker.opentrackr.org:1337/announce',
  'https://tracker.tamersunion.org:443/announce',
  'https://tracker.loligirl.cn:443/announce',
  // WebTorrent WSS trackers
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
];

const MIME_BY_EXT = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', ogv: 'video/ogg', ts: 'video/mp2t',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aac: 'audio/aac',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
  txt: 'text/plain', srt: 'text/plain', vtt: 'text/plain', nfo: 'text/plain',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  epub: 'application/epub+zip', iso: 'application/x-iso9660-image',
};

const LIVE_TRACKERS_URL = process.env.VAULT_TRACKERS_URL
  || 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt';
const LIVE_TRACKERS_TTL_MS = 6 * 60 * 60 * 1000;
let liveTrackersCache = { at: 0, list: [] };

async function loadLiveTrackers() {
  if (process.env.VAULT_LIVE_TRACKERS === '0') return [];
  const now = Date.now();
  if (liveTrackersCache.list.length && now - liveTrackersCache.at < LIVE_TRACKERS_TTL_MS) {
    return liveTrackersCache.list;
  }
  try {
    const res = await fetch(LIVE_TRACKERS_URL, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return liveTrackersCache.list;
    const text = await res.text();
    const list = text
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => /^(udp|https?|wss?):\/\//i.test(line))
      .slice(0, 60);
    if (list.length) liveTrackersCache = { at: now, list };
    return liveTrackersCache.list;
  } catch {
    return liveTrackersCache.list;
  }
}

let cachedClient = null;

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isMagnetUrl(value) {
  return /^magnet:\?/i.test(String(value || '').trim());
}

function infoHashFromXt(xt) {
  const m = /^urn:btih:([a-z0-9]+)$/i.exec(String(xt || '').trim());
  return m ? m[1].toLowerCase() : null;
}

// Shape check for a magnet link. Accepts BitTorrent v1 (btih, hex or base32),
// v2 (btmh), and hybrid v1+v2 magnets. Extracts display name, embedded
// trackers (`tr`), and WebSeeds (`ws`). Returns null when not usable.
function parseMagnet(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length < 9 || value.length > 4096 || !/^magnet:\?/i.test(value)) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'magnet:') return null;
  let xt = null;
  const allXt = [];
  for (const item of parsed.searchParams.getAll('xt')) {
    const candidate = String(item || '').trim();
    if (/^urn:btih:([a-f0-9]{40}|[a-z2-7]{32})$/i.test(candidate)
      || /^urn:btih:([a-z0-9]{32,40})$/i.test(candidate)
      || /^urn:btmh:1220[a-f0-9]{64}$/i.test(candidate)) {
      allXt.push(candidate);
      // Prefer v1 btih when both v1 and v2 are present for widest peer support.
      if (!xt || (/^urn:btmh:/i.test(xt) && /^urn:btih:/i.test(candidate))) {
        xt = candidate;
      }
    }
  }
  if (!xt) return null;
  const dn = parsed.searchParams.get('dn');
  let name = null;
  if (dn) {
    const clean = String(dn).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    if (clean) name = clean.slice(0, 200);
  }
  const trackers = [];
  const seenTr = new Set();
  for (const tr of parsed.searchParams.getAll('tr')) {
    const clean = String(tr || '').trim();
    if (!clean || seenTr.has(clean)) continue;
    if (/^(udp|https?|wss?):\/\//i.test(clean)) {
      seenTr.add(clean);
      trackers.push(clean);
    }
  }
  const webSeeds = [];
  const seenWs = new Set();
  for (const ws of [...parsed.searchParams.getAll('ws'), ...parsed.searchParams.getAll('as')]) {
    const clean = String(ws || '').trim();
    if (!clean || seenWs.has(clean)) continue;
    if (/^https?:\/\//i.test(clean)) {
      seenWs.add(clean);
      webSeeds.push(clean);
    }
  }
  return { url: value, xt, allXt, hash: infoHashFromXt(xt), name, trackers, webSeeds };
}

function isTorrentUrl(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const u = new URL(value);
    return /\.torrent$/i.test(u.pathname);
  } catch {
    return false;
  }
}

const DEAD_TRACKER_RE = /(?:coppersurfer\.tk|leechers-paradise\.org|internetwarriors\.net|vanitycore\.co|tfile\.me|acgnxtracker\.com|mgtracker\.org|mg64\.net|spark-rostov\.ru|electro-torrent\.pl|cyberia\.is)/i;

function mergeTrackers(extra, defaults = DEFAULT_TRACKERS) {
  const out = [];
  const seen = new Set();
  for (const list of [extra, defaults]) {
    if (!Array.isArray(list)) continue;
    for (const tr of list) {
      const clean = String(tr || '').trim();
      if (!clean || seen.has(clean) || DEAD_TRACKER_RE.test(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToHex(input) {
  const clean = String(input || '').trim().toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]{32}$/.test(clean)) return null;
  let bits = '';
  for (let i = 0; i < clean.length; i++) {
    const val = BASE32_ALPHABET.indexOf(clean[i]);
    if (val < 0) return null;
    bits += val.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length && hex.length < 40; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.length === 40 ? hex.toUpperCase() : null;
}

async function fetchMetadataCacheTorrent(infoHash, signal) {
  const raw = String(infoHash || '').trim().toUpperCase();
  const hex = /^[A-F0-9]{40}$/.test(raw) ? raw : base32ToHex(raw);
  if (!hex) return null;
  const urls = [
    `https://itorrents.org/torrent/${hex}.torrent`,
    `https://torrage.info/torrent.php?h=${hex}`,
  ];
  for (const url of urls) {
    if (signal && signal.aborted) return null;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
          : AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      // Valid bencoded torrent dict starts with 'd', contains the '4:info'
      // dictionary key, and stays well under 10 MiB.
      if (buf.length > 64 && buf.length <= 10 * 1024 * 1024 && buf[0] === 0x64 && buf.includes('4:info')) {
        return buf;
      }
    } catch { /* try next cache */ }
  }
  return null;
}

function magnetTitle(raw) {
  const parsed = parseMagnet(raw);
  if (!parsed) return null;
  if (parsed.name) return sanitizeFilename(parsed.name, parsed.name).slice(0, 200);
  if (parsed.hash) return 'Magnet ' + parsed.hash.slice(0, 8);
  return 'Magnet download';
}

// Keeps the hash but drops trackers and other query parameters.
function maskMagnet(raw) {
  const parsed = parseMagnet(raw);
  if (!parsed) return 'magnet:';
  if (parsed.hash) {
    const scheme = /^urn:btih:/i.test(parsed.xt) ? 'urn:btih' : parsed.xt.split(':').slice(0, 2).join(':');
    return `magnet:?xt=${scheme}:${parsed.hash.slice(0, 10)}…`;
  }
  return 'magnet:?xt=…';
}

function baseName(name) {
  return String(name || '').split(/[\\/]/).pop() || '';
}

function extensionOfName(name) {
  const m = /\.([a-z0-9]{1,10})$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function mimeForName(name) {
  return MIME_BY_EXT[extensionOfName(name)] || 'application/octet-stream';
}

async function loadWebTorrent() {
  if (!cachedClient) {
    const mod = await import('webtorrent');
    cachedClient = mod.default || mod;
  }
  return cachedClient;
}

const BLOCKED_EXTS = new Set(['exe', 'scr', 'cpl', 'doc', 'docm', 'docx', 'jar', 'bat', 'cmd', 'msi', 'vbs', 'ps1', 'lnk']);
const JUNK_EXTS = new Set(['nfo', 'url', 'sfv', 'md5', 'sha1', 'diz']);
const JUNK_NAMES = new Set(['thumbs.db', '.ds_store', 'desktop.ini']);
const SAMPLE_RE = /(?:^|[\s._\-\/\\])sample(?:[\s._\-]|$)/i;
const PROMO_RE = /(?:^|[\s._\-\/\\])rarbg(?:[\s._\-]|$)|yify|yts\.mx/i;

function isJunkOrBlockedFile(file, { hasLargeVideo = false } = {}) {
  const rawName = String((file && file.name) || '');
  const base = baseName(rawName).toLowerCase();
  const ext = extensionOfName(base);
  const size = Number((file && (file.length ?? file.size)) || 0);
  if (!base || size <= 0) return true;
  if (BLOCKED_EXTS.has(ext)) return true;
  if (JUNK_EXTS.has(ext)) return true;
  if (JUNK_NAMES.has(base)) return true;
  if (PROMO_RE.test(base) && (ext === 'txt' || ext === 'mp4' || size < 5 * 1024 * 1024)) return true;
  // Skip tiny sample video clips when a main video (>100 MiB) exists in the torrent.
  if (hasLargeVideo && size < 25 * 1024 * 1024 && SAMPLE_RE.test(rawName)) return true;
  return false;
}

function filterTorrentFiles(files) {
  const list = Array.isArray(files) ? files.filter(f => f && Number(f.length ?? f.size) > 0) : [];
  if (!list.length) return [];
  const hasLargeVideo = list.some(f => {
    const ext = extensionOfName(baseName(f.name));
    const size = Number(f.length ?? f.size) || 0;
    return size > 100 * 1024 * 1024 && ['mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v', 'ts'].includes(ext);
  });
  const clean = list.filter(f => !isJunkOrBlockedFile(f, { hasLargeVideo }));
  // Only fall back to non-blocked files if every file matched the junk filter
  // (never silently pick blocked executables like .exe/.jar/.bat).
  if (clean.length) return clean;
  return list.filter(f => !BLOCKED_EXTS.has(extensionOfName(baseName(f.name))));
}

function deduplicateFilenames(files) {
  const seen = new Map();
  return files.map(f => {
    const safe = sanitizeFilename(baseName(f.name || 'vault-file'));
    const lower = safe.toLowerCase();
    const count = (seen.get(lower) || 0) + 1;
    seen.set(lower, count);
    if (count === 1) return { file: f, filename: safe };
    const dot = safe.lastIndexOf('.');
    const stem = dot > 0 ? safe.slice(0, dot) : safe;
    const ext = dot > 0 ? safe.slice(dot) : '';
    return { file: f, filename: `${stem}-${count}${ext}` };
  });
}

function pickFile(files, preferredName) {
  const eligible = filterTorrentFiles(files);
  if (!eligible.length) return null;
  if (eligible.length === 1) return eligible[0];
  if (preferredName) {
    const wanted = baseName(sanitizeFilename(String(preferredName), '')).toLowerCase();
    if (wanted) {
      const match = eligible.find(f => baseName(f.name).toLowerCase() === wanted);
      if (match) return match;
    }
  }
  return eligible.reduce((best, f) => (f.length > best.length ? f : best), eligible[0]);
}

async function openMagnetSource(options = {}) {
  const {
    url,
    torrentBuffer = null,
    maxBytes = Number.MAX_SAFE_INTEGER, signal,
    idleMs = envInt('VAULT_FETCH_IDLE_MS', 30000),
    torrentIdleMs = envInt('VAULT_TORRENT_IDLE_MS', 120000),
    maxNoChunkMs = envInt('VAULT_TORRENT_MAX_NO_CHUNK_MS', 5 * 60 * 1000),
    minSpeedBps = envInt('VAULT_TORRENT_MIN_BPS', 10 * 1024),
    totalMs = envInt('VAULT_FETCH_TOTAL_MS', 60 * 60 * 1000),
    metadataMs = envInt('VAULT_MAGNET_METADATA_MS', 180000),
    preferredName = null,
    downloadAll = false,
    WebTorrent: InjectedClient = null,
    trackers = null,
  } = options;

  const isBuffer = Buffer.isBuffer(torrentBuffer) && torrentBuffer.length > 0;
  const parsed = isBuffer ? { url: null, name: null, trackers: [], webSeeds: [] } : parseMagnet(url);
  if (!isBuffer && !parsed) throw new VaultError('invalid_url', 'Enter a valid magnet link.');

  const startedAt = Date.now();
  const remainingMs = () => Math.max(1, totalMs - (Date.now() - startedAt));

  const Client = InjectedClient || await loadWebTorrent();
  const client = new Client({
    maxConns: envInt('VAULT_MAGNET_MAX_CONNS', 200),
    dht: true,
    utp: false,
    downloadLimit: -1,
    uploadLimit: 1024 * 1024,
  });
  client.on('error', () => { /* handled per transfer */ });

  const baseTmp = process.env.VAULT_TEMP_DIR || tmpRoot();
  const workDir = (!InjectedClient && baseTmp)
    ? path.join(baseTmp, `mewpocket-wt-${crypto.randomBytes(6).toString('hex')}`)
    : null;
  if (workDir) {
    try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* ignore */ }
  }

  let torrent = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { if (torrent) torrent.destroy({ destroyStore: true }); } catch { /* ignore */ }
    try { client.destroy(); } catch { /* ignore */ }
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
    }
  };

  try {
    // Only fetch live public trackers when using the real WebTorrent client
    // (never hit the network when a test injects a fake client).
    const liveTrackers = InjectedClient || trackers ? [] : await loadLiveTrackers();
    const announceList = mergeTrackers(
      trackers || DEFAULT_TRACKERS,
      mergeTrackers(liveTrackers, parsed.trackers),
    );
    const addOpts = {
      deselect: true,
      announce: announceList,
    };
    if (workDir) addOpts.path = workDir;
    if (parsed.webSeeds && parsed.webSeeds.length) addOpts.urlList = parsed.webSeeds;
    torrent = client.add(isBuffer ? torrentBuffer : parsed.url, addOpts);
  } catch (err) {
    cleanup();
    throw new VaultError('invalid_url', isBuffer ? 'That .torrent file is invalid.' : 'Enter a valid magnet link.');
  }

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let cacheTimer = null;
      let activeTorrent = torrent;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (cacheTimer) clearTimeout(cacheTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (activeTorrent) {
          activeTorrent.removeListener('ready', onReady);
          activeTorrent.removeListener('error', onError);
        }
        client.removeListener('error', onError);
        if (err) reject(err);
        else resolve();
      };
      const onReady = () => finish(null);
      const onError = () => finish(new VaultError('source_unavailable', 'The torrent could not be loaded.', { retryable: true }));
      const onAbort = () => finish(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
      timer = setTimeout(
        () => finish(new VaultError('source_unavailable', 'Timed out waiting for torrent details.', { retryable: true })),
        Math.min(metadataMs, remainingMs()),
      );
      if (timer.unref) timer.unref();
      // If a magnet still has no metadata after 12s, race public HTTPS torrent
      // metadata caches so dead trackers / throttled DHT don't stall the job.
      if (!InjectedClient && !isBuffer && parsed.hash && process.env.VAULT_METADATA_CACHE !== '0') {
        cacheTimer = setTimeout(async () => {
          if (settled || (activeTorrent && activeTorrent.ready)) return;
          const buf = await fetchMetadataCacheTorrent(parsed.hash, signal);
          if (!buf || settled || (activeTorrent && activeTorrent.ready)) return;
          try {
            const old = activeTorrent;
            if (old) {
              old.removeListener('ready', onReady);
              old.removeListener('error', onError);
              await new Promise((resDestroy) => {
                try {
                  old.destroy({ destroyStore: true }, () => resDestroy());
                } catch {
                  resDestroy();
                }
                const t = setTimeout(resDestroy, 1500);
                if (t.unref) t.unref();
              });
            }
            if (settled) return;
            const nextOpts = {
              deselect: true,
              announce: mergeTrackers(trackers || DEFAULT_TRACKERS, parsed.trackers),
            };
            if (workDir) nextOpts.path = workDir;
            activeTorrent = client.add(buf, nextOpts);
            torrent = activeTorrent;
            activeTorrent.once('ready', onReady);
            activeTorrent.once('error', onError);
            if (activeTorrent.ready) finish(null);
          } catch { /* keep waiting on original error/timeout path */ }
        }, 12000);
        if (cacheTimer.unref) cacheTimer.unref();
      }
      activeTorrent.once('ready', onReady);
      activeTorrent.once('error', onError);
      client.once('error', onError);
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (activeTorrent.ready) finish(null);
    });
  } catch (err) {
    cleanup();
    throw err;
  }

  // Keep background errors from becoming unhandled events after metadata.
  torrent.on('error', () => { /* handled by the read stream */ });
  client.on('error', () => { /* handled by the read stream */ });

  const files = Array.isArray(torrent.files) ? torrent.files.filter(f => f && f.length > 0) : [];
  if (!files.length) {
    cleanup();
    throw new VaultError('empty_file', 'The torrent has no files to save.');
  }

  // Multi-file "download all" mode: expose every eligible (non-junk, non-blocked)
  // file so the worker can download, upload, and delete each file sequentially
  // without filling the runner disk.
  if (downloadAll) {
    const eligible = filterTorrentFiles(files);
    if (!eligible.length) {
      cleanup();
      throw new VaultError('source_rejected', 'The torrent contains only blocked or unsupported files.');
    }
    if (eligible.length > 1) {
      for (const f of files) {
        try { f.deselect(); } catch { /* ignore */ }
      }
      const deduped = deduplicateFilenames(eligible);
      const fitting = [];
      let budget = maxBytes;
      for (const entry of deduped) {
        const size = Number(entry.file.length) || 0;
        if (size <= 0 || size > budget) continue;
        fitting.push(entry);
        budget -= size;
      }
      if (!fitting.length) {
        cleanup();
        throw new VaultError('too_large', 'The files in this torrent are larger than the allowed size.');
      }
      const totalSize = fitting.reduce((sum, e) => sum + (Number(e.file.length) || 0), 0);
      const entries = fitting.map(({ file: f, filename }) => {
        const mime = mimeForName(filename) || mimeForName(f.name);
        const size = Number(f.length) || 0;
        const cleanupFile = () => {
          try { f.deselect(); } catch { /* ignore */ }
          if (workDir && f.path) {
            const full = path.join(workDir, f.path);
            try { fs.rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch { /* ignore */ }
          }
        };
        const createStream = (entrySignal) => {
          const effSignal = entrySignal || signal;
          for (const other of files) {
            if (other !== f) {
              try { other.deselect(); } catch { /* ignore */ }
            }
          }
          // Focus 100% of peer bandwidth on the active file so large pieces
          // (8-32 MiB on big packs) finish verifying as fast as possible.
          try { f.select(1); } catch { /* default priority is fine */ }
          let rs = null;
          let idleTimer = null;
          let totalTimer = null;
          let consumed = 0;
          let streamError = null;
          let rejectAbort = null;
          const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
          abortPromise.catch(() => {});
          const stopStream = (err) => {
            if (!streamError) streamError = err;
            try { if (rs) rs.destroy(err); } catch { /* ignore */ }
            if (rejectAbort) { const r = rejectAbort; rejectAbort = null; r(err); }
          };
          const onAbort = () => stopStream(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
          const clearTimers = () => {
            if (idleTimer) clearTimeout(idleTimer);
            if (totalTimer) clearTimeout(totalTimer);
            idleTimer = null;
            totalTimer = null;
          };
          const effectiveIdleMs = torrentIdleMs || idleMs || 120000;
          let lastTorrentBytes = Number(torrent.downloaded) || 0;
          let lastChunkAt = Date.now();
          let lastCheckAt = Date.now();
          const touch = () => {
            if (!effectiveIdleMs) return;
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              const now = Date.now();
              const nowBytes = Number(torrent.downloaded) || 0;
              const elapsedSec = Math.max(1, (now - lastCheckAt) / 1000);
              const avgBps = Math.max(0, (nowBytes - lastTorrentBytes) / elapsedSec);
              const noChunkLong = (now - lastChunkAt) >= maxNoChunkMs;
              // Keep waiting only if pieces are actively flowing at a healthy
              // rate and we have not exceeded the hard no-chunk deadline.
              if (!noChunkLong && nowBytes > lastTorrentBytes && avgBps >= minSpeedBps) {
                lastTorrentBytes = nowBytes;
                lastCheckAt = now;
                touch();
                return;
              }
              stopStream(new VaultError('source_unavailable', 'Torrent download stalled.', { retryable: true }));
            }, effectiveIdleMs);
            if (idleTimer.unref) idleTimer.unref();
          };
          return (async function* () {
            touch();
            totalTimer = setTimeout(
              () => stopStream(new VaultError('source_unavailable', 'Torrent download timed out.', { retryable: true })),
              remainingMs(),
            );
            if (totalTimer.unref) totalTimer.unref();
            if (effSignal) {
              if (effSignal.aborted) onAbort();
              else effSignal.addEventListener('abort', onAbort, { once: true });
            }
            let iter = null;
            try {
              if (streamError) throw streamError;
              rs = f.createReadStream();
              rs.on('error', () => { /* surfaced by iterator below */ });
              iter = rs[Symbol.asyncIterator]();
              while (true) {
                const next = await Promise.race([iter.next(), abortPromise]);
                if (next.done) break;
                const chunk = next.value;
                lastChunkAt = Date.now();
                lastCheckAt = lastChunkAt;
                lastTorrentBytes = Number(torrent.downloaded) || lastTorrentBytes;
                touch();
                consumed += chunk.length;
                if (consumed > maxBytes) {
                  throw new VaultError('too_large', 'The file in this torrent is larger than the allowed size.');
                }
                yield chunk;
              }
              if (streamError) throw streamError;
            } catch (err) {
              if (err instanceof VaultError) throw err;
              throw streamError || new VaultError('source_unavailable', 'The torrent download stopped before it finished.', { retryable: true });
            } finally {
              clearTimers();
              if (effSignal) effSignal.removeEventListener('abort', onAbort);
              try { if (iter && typeof iter.return === 'function') iter.return().catch(() => {}); } catch { /* ignore */ }
              try { if (rs) rs.destroy(); } catch { /* ignore */ }
              cleanupFile();
            }
          })();
        };
        return { filename, mime, size, createStream, cleanupFile };
      });
      return {
        mode: 'multi',
        files: entries,
        totalSize,
        fileCount: entries.length,
        skippedCount: files.length - entries.length,
        filename: (parsed.name ? sanitizeFilename(parsed.name) : entries[0].filename),
        mime: entries[0].mime,
        get numPeers() { return Number(torrent.numPeers) || 0; },
        get downloadSpeed() { return Number(torrent.downloadSpeed) || 0; },
        close: cleanup,
      };
    }
  }

  const chosen = pickFile(files, preferredName);
  if (!chosen) {
    cleanup();
    throw new VaultError('source_rejected', 'The torrent contains only blocked or unsupported files.');
  }
  if (chosen.length > maxBytes) {
    cleanup();
    throw new VaultError('too_large', 'The file in this torrent is larger than the allowed size.');
  }
  for (const file of files) {
    if (file !== chosen) {
      try { file.deselect(); } catch { /* ignore */ }
    }
  }
  try { chosen.select(1); } catch { /* default priority is fine */ }

  const rawName = baseName(chosen.name) || parsed.name || 'vault-file';
  const filename = sanitizeFilename(rawName);
  const mime = mimeForName(filename) || mimeForName(chosen.name);
  const totalSize = Number.isFinite(Number(chosen.length)) ? Number(chosen.length) : null;

  let rs = null;
  let idleTimer = null;
  let totalTimer = null;
  let consumed = 0;
  let streamError = null;
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  abortPromise.catch(() => {});

  const stopStream = (err) => {
    if (!streamError) streamError = err;
    try { if (rs) rs.destroy(err); } catch { /* ignore */ }
    if (rejectAbort) { const r = rejectAbort; rejectAbort = null; r(err); }
  };
  const onAbort = () => stopStream(new VaultError('cancelled', 'Transfer cancelled.', { retryable: false }));
  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    idleTimer = null;
    totalTimer = null;
  };
  const effectiveSingleIdleMs = torrentIdleMs || idleMs || 120000;
  let lastSingleTorrentBytes = Number(torrent.downloaded) || 0;
  let lastSingleChunkAt = Date.now();
  let lastSingleCheckAt = Date.now();
  const touch = () => {
    if (!effectiveSingleIdleMs) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const now = Date.now();
      const nowBytes = Number(torrent.downloaded) || 0;
      const elapsedSec = Math.max(1, (now - lastSingleCheckAt) / 1000);
      const avgBps = Math.max(0, (nowBytes - lastSingleTorrentBytes) / elapsedSec);
      const noChunkLong = (now - lastSingleChunkAt) >= maxNoChunkMs;
      if (!noChunkLong && nowBytes > lastSingleTorrentBytes && avgBps >= minSpeedBps) {
        lastSingleTorrentBytes = nowBytes;
        lastSingleCheckAt = now;
        touch();
        return;
      }
      stopStream(new VaultError('source_unavailable', 'Torrent download stalled.', { retryable: true }));
    }, effectiveSingleIdleMs);
    if (idleTimer.unref) idleTimer.unref();
  };

  const stream = (async function* () {
    touch();
    totalTimer = setTimeout(
      () => stopStream(new VaultError('source_unavailable', 'Torrent download timed out.', { retryable: true })),
      remainingMs(),
    );
    if (totalTimer.unref) totalTimer.unref();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let iter = null;
    try {
      if (streamError) throw streamError;
      rs = chosen.createReadStream();
      rs.on('error', () => { /* surfaced by iterator below */ });
      iter = rs[Symbol.asyncIterator]();
      while (true) {
        const next = await Promise.race([iter.next(), abortPromise]);
        if (next.done) break;
        const chunk = next.value;
        lastSingleChunkAt = Date.now();
        lastSingleCheckAt = lastSingleChunkAt;
        lastSingleTorrentBytes = Number(torrent.downloaded) || lastSingleTorrentBytes;
        touch();
        consumed += chunk.length;
        if (consumed > maxBytes) {
          throw new VaultError('too_large', 'The file in this torrent is larger than the allowed size.');
        }
        yield chunk;
      }
      if (streamError) throw streamError;
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw streamError || new VaultError('source_unavailable', 'The torrent download stopped before it finished.', { retryable: true });
    } finally {
      clearTimers();
      if (signal) signal.removeEventListener('abort', onAbort);
      try { if (iter && typeof iter.return === 'function') iter.return().catch(() => {}); } catch { /* ignore */ }
      try { if (rs) rs.destroy(); } catch { /* ignore */ }
      cleanup();
    }
  })();

  const close = () => {
    clearTimers();
    if (signal) signal.removeEventListener('abort', onAbort);
    try { if (rs) rs.destroy(); } catch { /* ignore */ }
    try { stream.return().catch(() => {}); } catch { /* ignore */ }
    cleanup();
  };

  return {
    mode: 'stream',
    stream,
    totalSize,
    etag: null,
    mime,
    filename,
    fileCount: files.length,
    get numPeers() { return Number(torrent.numPeers) || 0; },
    get downloadSpeed() { return Number(torrent.downloadSpeed) || 0; },
    close,
  };
}

// Minimal bencode decoder that records the exact byte slice of the top-level
// `info` dictionary so we can compute the canonical BitTorrent v1 info-hash
// (SHA-1 of the raw bencoded `info` bytes) with zero external dependencies.
function decodeBencode(buf, offset = 0, capture = null) {
  if (offset >= buf.length) throw new Error('Unexpected end of bencode data');
  const ch = buf[offset];
  if (ch === 0x69) { // 'i' integer
    const end = buf.indexOf(0x65, offset + 1); // 'e'
    if (end < 0) throw new Error('Unterminated bencode integer');
    const num = Number(buf.toString('ascii', offset + 1, end));
    if (!Number.isFinite(num)) throw new Error('Invalid bencode integer');
    return { value: num, next: end + 1 };
  }
  if (ch === 0x6c) { // 'l' list
    const list = [];
    let pos = offset + 1;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const item = decodeBencode(buf, pos);
      list.push(item.value);
      pos = item.next;
    }
    if (pos >= buf.length) throw new Error('Unterminated bencode list');
    return { value: list, next: pos + 1 };
  }
  if (ch === 0x64) { // 'd' dict
    const dict = Object.create(null);
    let pos = offset + 1;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const keyRes = decodeBencode(buf, pos);
      if (!Buffer.isBuffer(keyRes.value)) throw new Error('Bencode dict key must be bytes');
      const key = keyRes.value.toString('utf8');
      const valStart = keyRes.next;
      const valRes = decodeBencode(buf, valStart);
      if (capture && offset === 0 && key === 'info') {
        capture.infoStart = valStart;
        capture.infoEnd = valRes.next;
      }
      dict[key] = valRes.value;
      pos = valRes.next;
    }
    if (pos >= buf.length) throw new Error('Unterminated bencode dict');
    return { value: dict, next: pos + 1 };
  }
  if (ch >= 0x30 && ch <= 0x39) { // byte string
    const colon = buf.indexOf(0x3a, offset); // ':'
    if (colon < 0) throw new Error('Unterminated bencode string length');
    const len = Number(buf.toString('ascii', offset, colon));
    if (!Number.isInteger(len) || len < 0 || colon + 1 + len > buf.length) {
      throw new Error('Invalid bencode string length');
    }
    const start = colon + 1;
    return { value: buf.subarray(start, start + len), next: start + len };
  }
  throw new Error('Invalid bencode token');
}

function torrentBufferToMagnet(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  const capture = { infoStart: -1, infoEnd: -1 };
  let root;
  try {
    root = decodeBencode(buf, 0, capture).value;
  } catch {
    return null;
  }
  if (!root || typeof root !== 'object' || capture.infoStart < 0 || capture.infoEnd <= capture.infoStart) {
    return null;
  }
  const infoSlice = buf.subarray(capture.infoStart, capture.infoEnd);
  const hash = crypto.createHash('sha1').update(infoSlice).digest('hex');
  const info = root.info || {};
  const rawName = info['name.utf-8'] || info.name;
  const name = Buffer.isBuffer(rawName) ? rawName.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 200) : null;

  const trackers = [];
  const seen = new Set();
  const addTr = (val) => {
    if (!Buffer.isBuffer(val)) return;
    const s = val.toString('utf8').trim();
    if (!s || seen.has(s) || !/^(udp|https?|wss?):\/\//i.test(s)) return;
    seen.add(s);
    trackers.push(s);
  };
  addTr(root.announce);
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) tier.forEach(addTr);
      else addTr(tier);
    }
  }

  let magnet = `magnet:?xt=urn:btih:${hash}`;
  if (name) magnet += `&dn=${encodeURIComponent(name)}`;
  for (const tr of trackers.slice(0, 20)) {
    if (magnet.length + tr.length + 10 > 4000) break;
    magnet += `&tr=${encodeURIComponent(tr)}`;
  }
  return { url: magnet, hash, name, trackers };
}

module.exports = {
  openMagnetSource,
  parseMagnet,
  torrentBufferToMagnet,
  isMagnetUrl,
  isTorrentUrl,
  isJunkOrBlockedFile,
  filterTorrentFiles,
  deduplicateFilenames,
  mergeTrackers,
  loadLiveTrackers,
  magnetTitle,
  maskMagnet,
  mimeForName,
  DEFAULT_TRACKERS,
};
