'use strict';

// Hybrid video recommendation engine for MewPocket (zero external ML deps).
// Ranks candidate videos using:
//   1. Same Vault item / pack co-occurrence (+0.55)
//   2. TF-IDF + cosine similarity on title/filename tokens (+0.35)
//   3. Duration / size similarity (+0.08)
//   4. Recency tie-breaker (+0.05)
// Strict auth parity:
//   - Public /watch/:name only recommends public videos.
//   - Private /vault/watch/:name only recommends the owner's own videos.

const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const VIDEO_EXT_RE = /\.(mp4|m4v|mkv|webm|mov|ts|mts|m2ts|avi|wmv|flv|mpg|mpeg|3gp|ogv)$/i;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'video', 'clip', 'file',
  'mp4', 'mkv', 'webm', 'mov', 'ts', 'hd', 'fhd', 'uhd', '1080p', '720p', '480p',
  '2160p', '4k', 'x264', 'h264', 'x265', 'hevc', 'aac', 'web', 'dl', 'rip',
]);

const CACHE_TTL_MS = 60_000;
const recCache = new Map();

function isVideoRow(row) {
  if (!row || row.deleted_at) return false;
  if (row.mime && String(row.mime).startsWith('video/')) return true;
  return VIDEO_EXT_RE.test(String(row.name || '')) || VIDEO_EXT_RE.test(String(row.original_name || ''));
}

function tokenize(text) {
  const raw = String(text || '').toLowerCase()
    .replace(/\.[a-z0-9]{1,6}$/i, '')
    .split(/[^a-z0-9]+/i);
  const out = [];
  for (const tok of raw) {
    if (!tok || tok.length < 2) continue;
    if (STOP_WORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

function buildTfIdfVectors(docs) {
  const df = new Map();
  const tokenized = docs.map(d => {
    const toks = tokenize(d.text);
    const unique = new Set(toks);
    for (const t of unique) df.set(t, (df.get(t) || 0) + 1);
    return toks;
  });
  const n = Math.max(1, docs.length);
  return tokenized.map(toks => {
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    const vec = new Map();
    let normSq = 0;
    for (const [t, count] of tf) {
      const idf = Math.log((n + 1) / ((df.get(t) || 0) + 1)) + 1;
      const w = (count / Math.max(1, toks.length)) * idf;
      vec.set(t, w);
      normSq += w * w;
    }
    return { vec, norm: Math.sqrt(normSq) };
  });
}

function cosineSim(a, b) {
  if (!a || !b || !a.norm || !b.norm) return 0;
  let dot = 0;
  const [small, big] = a.vec.size <= b.vec.size ? [a.vec, b.vec] : [b.vec, a.vec];
  for (const [k, v] of small) {
    const ov = big.get(k);
    if (ov) dot += v * ov;
  }
  return dot / (a.norm * b.norm);
}

function hasDiscordHls(row) {
  const pr = row && row.preview_renditions;
  if (!pr) return false;
  let list = pr;
  if (typeof pr === 'string') {
    try { list = JSON.parse(pr); } catch { return false; }
  }
  return Array.isArray(list) && list.some(r => r && r.hls && r.hls.provider === 'discord');
}

// Deterministic pseudo-random jitter in [0, 1) seeded by (targetName, candidateName)
// so fallback recommendations differ per video instead of repeating the same
// newest clips on every watch page.
function seededUnit(a, b) {
  const s = `${a}|${b}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

function rankRecommendations(target, candidates, { limit = 12, nowMs = Date.now(), coViews = null } = {}) {
  const pool = (Array.isArray(candidates) ? candidates : [])
    .filter(c => c && c.name && c.name !== target.name && isVideoRow(c));
  if (!pool.length) return [];

  const docs = [
    { text: `${target.original_name || ''} ${target.name || ''}` },
    ...pool.map(c => ({ text: `${c.original_name || ''} ${c.name || ''}` })),
  ];
  const vecs = buildTfIdfVectors(docs);
  const targetVec = vecs[0];
  const targetSize = Number(target.size) || 0;
  const maxAge = 30 * 24 * 3600 * 1000;

  const scored = pool.map((c, idx) => {
    const sim = cosineSim(targetVec, vecs[idx + 1]);
    const samePack = Boolean(target.vault_item_id && c.vault_item_id && target.vault_item_id === c.vault_item_id);
    const cSize = Number(c.size) || 0;
    const sizeSim = (targetSize > 0 && cSize > 0)
      ? Math.max(0, 1 - Math.abs(Math.log(cSize / targetSize)) / 3)
      : 0;
    const uploadedAt = Number(c.uploaded_at) || 0;
    const recency = uploadedAt > 0 ? Math.max(0, 1 - Math.min(maxAge, nowMs - uploadedAt) / maxAge) : 0;
    const jitter = seededUnit(target.name, c.name);

    const views = Math.max(0, Number(c.view_count) || 0);
    // Hacker News / Reddit inspired time-decayed popularity: fresh popular
    // videos rise naturally without stale old videos dominating forever.
    const ageDays = uploadedAt > 0 ? Math.max(0, (nowMs - uploadedAt) / (24 * 3600 * 1000)) : 7;
    const trending = views > 0 ? (Math.log1p(views) / Math.pow(1 + ageDays / 7, 1.2)) : 0;
    const popularity = Math.min(0.18, trending * 0.08);
    const coScore = (coViews && coViews.get(c.name)) ? Math.min(0.40, Number(coViews.get(c.name)) * 0.12) : 0;

    let score = sim * 0.45 + sizeSim * 0.08 + recency * 0.04 + popularity + coScore + jitter * 0.12;
    if (samePack) score += 0.60;
    if (hasDiscordHls(c)) score += 0.04;

    let reason = 'For you';
    if (samePack) reason = 'Same pack';
    else if (coScore >= 0.12) reason = 'Watchers also liked';
    else if (sim >= 0.18) reason = 'Similar';
    else if (trending >= 1.2) reason = 'Trending';
    else if (views >= 5) reason = 'Popular';
    else if (hasDiscordHls(c)) reason = 'HD';
    else if (recency >= 0.85) reason = 'New';

    const isPrivate = !c.album_shared && (c.visibility || 'public') !== 'public';
    return {
      name: c.name,
      title: c.original_name || c.name,
      size: cSize,
      views,
      watchUrl: isPrivate
        ? `/vault/watch/${encodeURIComponent(c.name)}`
        : `/watch/${encodeURIComponent(c.name)}`,
      thumbUrl: `/api/storyboard/${encodeURIComponent(c.name)}/sheet.jpg?i=0`,
      isReady: c.preview_status === 'ready' || hasDiscordHls(c),
      score: Number(score.toFixed(4)),
      reason,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, Math.min(24, Number(limit) || 12)));
}

function registerRecommendations(app, { isPublicFileRow, asyncRoute }) {
  const wrap = asyncRoute || (fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next));

  app.get('/api/recommendations/:name', wrap(async (req, res) => {
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) return res.status(404).json({ error: 'Not found.' });
    const row = await mediaCache.getRow(name, () => db.getFile(name));
    if (!row || (row.expires_at && row.expires_at <= Date.now())) {
      return res.status(404).json({ error: 'Not found.' });
    }
    const isPublic = typeof isPublicFileRow === 'function'
      ? isPublicFileRow(row)
      : (row.visibility || 'public') === 'public';
    const isOwner = Boolean(req.user && (req.user.role === 'admin' || req.user.userhash === row.owner_hash));
    if (!isPublic && !isOwner) {
      return res.status(404).json({ error: 'Not found.' });
    }

    const limit = Math.max(1, Math.min(24, Number(req.query.limit) || 12));
    const scopeKey = `${name}|${isPublic ? 'pub' : 'priv'}|${limit}`;
    const hit = recCache.get(scopeKey);
    if (hit && hit.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', isPublic ? 'public, max-age=60' : 'private, max-age=60');
      return res.json(hit.data);
    }

    let candidates = [];
    let albumScoped = false;
    try {
      if (!isPublic && row.owner_hash && typeof db.filesByOwner === 'function') {
        const owned = (await db.filesByOwner(row.owner_hash)) || [];
        if (row.vault_item_id) {
          const samePack = owned.filter(c => c.vault_item_id === row.vault_item_id && c.name !== name);
          candidates = samePack.length ? samePack : owned;
        } else {
          candidates = owned;
        }
      } else {
        // Strict same-album scope: if this video belongs to one or more albums,
        // never recommend videos from any other album.
        if (typeof db.albumLinksForFiles === 'function' && typeof db.albumFiles === 'function') {
          const links = (await db.albumLinksForFiles([name])) || [];
          const shorts = [...new Set(links.map(l => l && l.album_short).filter(Boolean))];
          if (shorts.length) {
            albumScoped = true;
            const seen = new Set();
            for (const short of shorts) {
              const rows = (await db.albumFiles(short)) || [];
              for (const f of rows) {
                if (f && f.name && !seen.has(f.name)) {
                  seen.add(f.name);
                  candidates.push(f);
                }
              }
            }
          }
        }
        if (!albumScoped && typeof db.recentFiles === 'function') {
          const recent = (await db.recentFiles(250)) || [];
          candidates = recent.filter(c => (c.visibility || 'public') === 'public');
        }
      }
    } catch {
      candidates = [];
    }

    let coViews = null;
    try {
      const sbUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
      const sbKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '');
      if (sbUrl && sbKey) {
        const cr = await fetch(
          `${sbUrl}/rest/v1/video_co_views?src_name=eq.${encodeURIComponent(name)}&select=dst_name,score&order=score.desc&limit=40`,
          { headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'User-Agent': 'curl/8.5.0' } },
        );
        if (cr.ok) {
          const rows = await cr.json();
          if (Array.isArray(rows) && rows.length) {
            coViews = new Map(rows.map(r => [r.dst_name, Number(r.score) || 0]));
          }
        }
      }
    } catch { /* optional co-view boost */ }

    const items = rankRecommendations(row, candidates, { limit, coViews });
    // Batch-load storyboard metadata in one query so the watch page renders all
    // recommendation thumbnails without firing N separate /api/storyboard calls.
    if (items.length && process.env.DISCORD_STORYBOARDS !== '0') {
      try {
        const sbMetas = await require('./storyboardDiscord').loadStoryboardMetas(items.map(it => it.name));
        for (const it of items) {
          it.storyboard = sbMetas.get(it.name) || null;
        }
        // Show videos that actually have ready storyboard thumbnails first,
        // keeping the relevance order within each group.
        items.sort((a, b) => {
          const aHas = a.storyboard && a.storyboard.ready !== false ? 1 : 0;
          const bHas = b.storyboard && b.storyboard.ready !== false ? 1 : 0;
          return bHas - aHas;
        });
      } catch { /* non-fatal: client falls back to on-demand fetch */ }
    }
    const payload = { fileName: name, items };
    if (recCache.size > 300) {
      const oldest = recCache.keys().next().value;
      if (oldest) recCache.delete(oldest);
    }
    recCache.set(scopeKey, { data: payload, expiresAt: Date.now() + CACHE_TTL_MS });
    res.setHeader('Cache-Control', isPublic ? 'public, max-age=60' : 'private, max-age=60');
    return res.json(payload);
  }));
}

module.exports = {
  isVideoRow,
  tokenize,
  buildTfIdfVectors,
  cosineSim,
  rankRecommendations,
  registerRecommendations,
};
