'use strict';

// Telegram part planning and the self-describing caption.
//
// Telegram caps one file at 2 GiB (free) / 4 GiB (Premium) and uploads in 512 KiB
// chunks, with a hard ceiling of 4000 chunks (8000 for Premium) per file. So a
// blob larger than the cap must be split into several messages, and the split
// has to be reproducible from the caption alone: if the metadata database is
// ever lost, a crawl of the channel must be able to rebuild the whole manifest.
//
// Everything here is pure arithmetic and string work, which is why it is tested
// before a single byte is sent to Telegram.

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

// Documented ceilings. The message sizes are deliberately below the limit so a
// file whose size changes by a few bytes (container rewrite, trailing metadata)
// never lands exactly on the boundary.
const MAX_CHUNKS_FREE = 4000;
const MAX_CHUNKS_PREMIUM = 8000;
const CHUNK_SIZE = 512 * KiB; // MTProto upload part; fixed by the protocol
const PART_SIZE_FREE = 1900 * MiB; // one Telegram message
const PART_SIZE_PREMIUM = 3900 * MiB;

const CAPTION_VERSION = 1;
const CAPTION_PREFIX = 'MPARCH';

// MTProto cannot send a file larger than its chunk budget, so this is the real
// answer to "what is the biggest thing we can store": parts * part size.
function limitsFor({ premium = false } = {}) {
  const maxChunks = premium ? MAX_CHUNKS_PREMIUM : MAX_CHUNKS_FREE;
  const partSize = premium ? PART_SIZE_PREMIUM : PART_SIZE_FREE;
  const chunkBudget = maxChunks * CHUNK_SIZE; // 2 GiB / 4 GiB
  return {
    premium: Boolean(premium),
    partSize,
    maxChunks,
    chunkBudget,
    // A single message can never hold more than the chunk budget, even if the
    // caller asks for a bigger part size.
    maxPartSize: Math.min(partSize, chunkBudget),
  };
}

/**
 * Split `size` bytes into Telegram messages.
 *
 * Returns offsets rather than buffers: the uploader reads those ranges from the
 * staged file, so a 40 GiB blob never has to be held in memory.
 */
function planParts(size, options = {}) {
  const total = Number(size);
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error('planParts: size must be a positive number of bytes');
  }
  if (!Number.isInteger(total)) {
    throw new Error('planParts: size must be an integer byte count');
  }
  const limits = limitsFor(options);
  const requested = Number(options.partSize);
  const partSize = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), limits.maxPartSize)
    : limits.maxPartSize;

  const count = Math.max(1, Math.ceil(total / partSize));
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    const offset = index * partSize;
    parts.push({ partNo: index + 1, offset, length: Math.min(partSize, total - offset) });
  }

  // A part must fit the chunk budget or Telegram rejects the whole upload.
  for (const part of parts) {
    if (Math.ceil(part.length / CHUNK_SIZE) > limits.maxChunks) {
      throw new Error(
        `planParts: part ${part.partNo} needs ${Math.ceil(part.length / CHUNK_SIZE)} chunks, limit is ${limits.maxChunks}`
      );
    }
  }
  return { size: total, partSize, count, parts, premium: limits.premium };
}

// Captions are the second copy of the index. `parseCaption` must accept exactly
// what `captionFor` writes, including a part whose checksum is not known yet
// (a resumed upload learns it only after the part is hashed).
function captionFor({ blobId, partNo, partCount, size, partSize, partSha, encrypted = false }) {
  const sha = String(blobId || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('captionFor: blobId must be a sha256 hex string');
  const no = Number(partNo);
  const count = Number(partCount);
  if (!Number.isInteger(no) || no < 1) throw new Error('captionFor: partNo must be >= 1');
  if (!Number.isInteger(count) || count < no) throw new Error('captionFor: partCount must be >= partNo');
  const fields = [
    `${CAPTION_PREFIX}|v${CAPTION_VERSION}`,
    `blob=${sha}`,
    `part=${no}/${count}`,
    `size=${Number(size) || 0}`,
  ];
  if (Number(partSize) > 0) fields.push(`psize=${Number(partSize)}`);
  if (partSha && /^[0-9a-f]{64}$/i.test(String(partSha))) fields.push(`sha=${String(partSha).toLowerCase()}`);
  if (encrypted) fields.push('enc=1');
  return fields.join('|');
}

function parseCaption(text) {
  const raw = String(text || '').trim();
  if (!raw.startsWith(`${CAPTION_PREFIX}|`)) return null;
  const fields = raw.split('|');
  if (fields[1] !== `v${CAPTION_VERSION}`) return null;
  const out = { blobId: null, partNo: 0, partCount: 0, size: 0, partSize: 0, partSha: null, encrypted: false };
  for (const field of fields.slice(2)) {
    const at = field.indexOf('=');
    if (at < 0) return null;
    const key = field.slice(0, at);
    const value = field.slice(at + 1);
    if (key === 'blob') {
      if (!/^[0-9a-f]{64}$/i.test(value)) return null;
      out.blobId = value.toLowerCase();
    } else if (key === 'part') {
      const match = /^(\d+)\/(\d+)$/.exec(value);
      if (!match) return null;
      out.partNo = Number(match[1]);
      out.partCount = Number(match[2]);
    } else if (key === 'size') out.size = Number(value) || 0;
    else if (key === 'psize') out.partSize = Number(value) || 0;
    else if (key === 'sha') out.partSha = /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
    else if (key === 'enc') out.encrypted = value === '1';
  }
  if (!out.blobId || out.partNo < 1 || out.partCount < out.partNo) return null;
  return out;
}

// Human-readable name for a part inside the channel: greppable, collision-free.
function partFileName(blobId, partNo, partCount, originalName) {
  const extension = (() => {
    const name = String(originalName || '');
    const at = name.lastIndexOf('.');
    return at > 0 && name.length - at <= 12 ? name.slice(at) : '.bin';
  })();
  const no = String(partNo).padStart(String(partCount).length, '0');
  return `${String(blobId).slice(0, 16)}-p${no}of${partCount}${extension}`;
}

module.exports = {
  planParts, captionFor, parseCaption, partFileName, limitsFor,
  CHUNK_SIZE, PART_SIZE_FREE, PART_SIZE_PREMIUM, MAX_CHUNKS_FREE, MAX_CHUNKS_PREMIUM,
  CAPTION_PREFIX, CAPTION_VERSION,
};
