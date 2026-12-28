'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { config } = require('./config');

/* ---------------- names & hashes ---------------- */

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

// Short, URL-safe storage name like catbox uses: 6 chars of [a-z0-9].
function randomName(len = 6) {
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

// 40-hex-char account token, the "userhash" the API speaks in.
function randomUserhash() {
  return crypto.randomBytes(20).toString('hex');
}

/* ---------------- filenames ---------------- */

function extOf(filename) {
  const base = String(filename || '').split(/[\\/]/).pop();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : null;
}

// Keep a display-friendly version of the client-supplied name (extension
// matters, the rest is cosmetic). Never used for storage paths.
//
// Truncation keeps the extension: "Watch some long title.mp4" cut to 100
// characters used to lose the ".mp4", and a name with no extension is what
// made uploads land as "<id>.bin" - a file the browser then refused to play.
function sanitizeOriginalName(filename) {
  const base = String(filename || '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  if (cleaned.length <= 100) return cleaned || 'file';
  const dot = cleaned.lastIndexOf('.');
  const suffix = dot > 0 && cleaned.length - dot <= 9 ? cleaned.slice(dot) : '';
  const stem = suffix ? cleaned.slice(0, dot) : cleaned;
  const room = Math.max(1, 100 - suffix.length);
  return (stem.slice(0, room) || 'file') + suffix;
}

function isBlockedUpload(filename, mimetype) {
  const ext = extOf(filename);
  if (ext && config.blockedExtensions.includes(ext)) return true;
  if (mimetype === 'application/exe' || mimetype === 'application/x-msdownload') return true;
  return false;
}

/* ---------------- mime types ---------------- */

const MIME_BY_EXT = {
  // images
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon',
  apng: 'image/apng', avif: 'image/avif',
  // video
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime',
  avi: 'video/x-msvideo', m4v: 'video/x-m4v', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  ts: 'video/mp2t', m2ts: 'video/mp2t', mts: 'video/mp2t', ogv: 'video/ogg',
  flv: 'video/x-flv', wmv: 'video/x-ms-wmv', '3gp': 'video/3gpp', '3g2': 'video/3gpp2',
  // audio
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
  m4a: 'audio/mp4', aac: 'audio/aac', wma: 'audio/x-ms-wma', opus: 'audio/opus',
  // documents & misc
  txt: 'text/plain', log: 'text/plain', csv: 'text/csv', json: 'application/json',
  xml: 'application/xml', pdf: 'application/pdf', html: 'text/html', htm: 'text/html',
  css: 'text/css', js: 'text/javascript', md: 'text/markdown',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  exe: 'application/x-msdownload', scr: 'application/x-msdownload',
  doc: 'application/msword', jar: 'application/java-archive',
};

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/avif': 'avif',
  'image/heic': 'heic', 'image/heif': 'heif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov',
  'video/x-msvideo': 'avi', 'video/x-m4v': 'm4v', 'video/mpeg': 'mpg',
  // Browser/add-on spellings of the same containers. "video/vnd.dlna.mpeg-tts"
  // is what Chrome reports for a .ts file; without these an upload landed as
  // "<id>.bin" even though the bytes are a known container.
  'video/mp2t': 'ts', 'video/vnd.dlna.mpeg-tts': 'ts', 'video/x-flv': 'flv',
  'video/x-ms-wmv': 'wmv', 'video/ogg': 'ogv', 'video/3gpp': '3gp', 'video/3gpp2': '3g2',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg',
  'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/opus': 'opus',
  'application/pdf': 'pdf', 'application/json': 'json',
  'text/plain': 'txt', 'text/html': 'html', 'application/zip': 'zip',
};

function mimeFor(name) {
  return MIME_BY_EXT[extOf(name) || ''] || 'application/octet-stream';
}

// Types a browser can render as active documents (scripts, event handlers, or
// embedded objects) when navigated to directly. Untrusted uploads must never be
// displayed inline under our origin: that turns any upload into stored XSS.
const ACTIVE_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:application|text)\/(?:xml|(?:x-)?(?:java|ecma)script)|application\/pdf)$/;

function isActiveContentMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  return ACTIVE_MIME_RE.test(clean);
}

// Container names a fallback may return. Anything else stays "bin": inventing
// an extension from an arbitrary subtype token produces names like "clip.odd".
const CONTAINER_TOKENS = new Set([
  'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts',
  'flv', 'wmv', 'ogv', '3gp', '3g2', 'divx', 'rmvb',
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'wma',
  'heic', 'heif', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'tif', 'tiff',
]);

function extForMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  const known = EXT_BY_MIME[clean];
  if (known) return known;
  // "video/*" that is not in the table still names a container in most cases:
  // keep the last token when it looks like one instead of throwing the type
  // away and calling the file ".bin".
  const family = clean.split('/')[0];
  const subtype = clean.split('/')[1] || '';
  if (family === 'video' || family === 'audio' || family === 'image') {
    const token = subtype.split(/[.+-]/).filter(Boolean).pop() || '';
    if (CONTAINER_TOKENS.has(token)) return token;
  }
  return 'bin';
}

// The media type a request/record should carry. Browsers send
// "application/octet-stream" when they do not know a container, which used to
// beat the extension and left playable videos served as a generic download.
function resolveMime(reported, ...names) {
  const candidate = String(reported || '').split(';')[0].trim().toLowerCase();
  const generic = !candidate || candidate === 'application/octet-stream' || candidate === 'binary/octet-stream';
  if (!generic) return candidate;
  for (const name of names) {
    const guessed = MIME_BY_EXT[extOf(name) || ''];
    if (guessed) return guessed;
  }
  return 'application/octet-stream';
}

function isImageMime(mime) { return /^image\//.test(mime); }
function isVideoMime(mime) { return /^video\//.test(mime); }
function isAudioMime(mime) { return /^audio\//.test(mime); }

/* ---------------- passwords ---------------- */

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return `s1$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const [version, saltHex, hashHex] = String(stored).split('$');
    if (version !== 's1' || !saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------------- cookies ---------------- */

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
  }
  return out;
}

function serializeCookie(name, value, opts = {}) {
  let cookie = `${name}=${encodeURIComponent(value)}`;
  if (opts.maxAge) cookie += `; Max-Age=${Math.floor(opts.maxAge)}`;
  if (opts.expires) cookie += `; Expires=${new Date(opts.expires).toUTCString()}`;
  cookie += `; Path=${opts.path || '/'}`;
  if (opts.httpOnly) cookie += '; HttpOnly';
  if (opts.sameSite) cookie += `; SameSite=${opts.sameSite}`;
  return cookie;
}

/* ---------------- misc ---------------- */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
}

function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// Hash a staged file without loading it into memory.
async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function limitMessage() {
  return `That file is too big. The limit is ${humanSize(config.maxFileSize)}.`;
}

// Constant-time string comparison for shared secrets and tokens. Hash both
// sides so differing lengths do not leak timing information or throw.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ah = crypto.createHash('sha256').update(a).digest();
  const bh = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ah, bh);
}

module.exports = {
  randomName, randomUserhash,
  extOf, sanitizeOriginalName, isBlockedUpload,
  mimeFor, extForMime, resolveMime, isImageMime, isVideoMime, isAudioMime,
  isActiveContentMime,
  hashPassword, verifyPassword, safeEqual,
  parseCookies, serializeCookie,
  escapeHtml, isValidEmail, humanSize, hashFile, limitMessage,
};
