'use strict';

// Subtitle & Transcript HTTP routes for MewPocket.
// Auth parity mirrors delivery.js:
// - Public files: anyone can read tracks, VTT, SRT, transcript, and search.
// - Private/Vault files: strictly owner or admin (prevents IDOR).
// - Mutating routes (/generate, /upload): strictly owner or admin.

const crypto = require('crypto');
const express = require('express');
const db = require('../dbAdapter');
const mediaCache = require('../mediaCache');
const store = require('../subtitleStore');
const vtt = require('./vtt');
const { normalizeLang, labelForLang } = require('./embedded');
const tinyasr = require('./tinyasr');
const subWorker = require('./worker');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const LANG_RE = /^[a-z0-9-]{2,12}$/i;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB max for custom .vtt/.srt

// Lightweight in-memory list cache (15s TTL) matching the caching strategy.
const listCache = new Map();
const LIST_CACHE_TTL_MS = 15_000;

function getCachedList(name) {
  const hit = listCache.get(name);
  if (!hit || hit.expiresAt <= Date.now()) {
    listCache.delete(name);
    return null;
  }
  return hit.data;
}

function setCachedList(name, data) {
  if (listCache.size > 500) {
    const oldest = listCache.keys().next().value;
    if (oldest) listCache.delete(oldest);
  }
  listCache.set(name, { data, expiresAt: Date.now() + LIST_CACHE_TTL_MS });
}

function invalidateListCache(name) {
  listCache.delete(name);
}

function isOwnerOrAdmin(req, row) {
  if (!req.user || !row) return false;
  if (req.user.role === 'admin') return true;
  return Boolean(req.user.userhash && row.owner_hash && req.user.userhash === row.owner_hash);
}

function makeEtag(content) {
  return '"' + crypto.createHash('sha1').update(String(content || '')).digest('hex').slice(0, 16) + '"';
}

function formatTrackSummary(fileName, row) {
  const base = `/api/subtitles/${encodeURIComponent(fileName)}/${encodeURIComponent(row.lang)}`;
  return {
    lang: row.lang,
    label: row.label || labelForLang(row.lang),
    source: row.source,
    status: row.status,
    wordCount: Number(row.word_count) || 0,
    durationS: Number(row.duration_s) || 0,
    speechRatio: row.speech_ratio != null ? Number(row.speech_ratio) : null,
    url: row.status === 'ready' ? `${base}.vtt` : null,
    srtUrl: row.status === 'ready' ? `${base}.srt` : null,
    transcriptUrl: row.status === 'ready' ? `${base}/transcript` : null,
  };
}

function registerSubtitles(app, { isPublicFileRow, makeThrottle, asyncRoute }) {
  const wrap = asyncRoute || (fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next));
  const genThrottle = makeThrottle
    ? makeThrottle({ windowMs: 60_000, max: 20, name: 'subtitles_gen' })
    : (req, res, next) => next();

  async function resolveAuthorizedFile(req, res, { requireOwner = false } = {}) {
    const name = String(req.params.name || '');
    if (!NAME_RE.test(name)) {
      res.status(404).json({ error: 'File not found.' });
      return null;
    }
    const row = await mediaCache.getRow(name, () => db.getFile(name));
    if (!row || (row.expires_at && row.expires_at <= Date.now())) {
      res.status(404).json({ error: 'File not found.' });
      return null;
    }
    const isPublic = typeof isPublicFileRow === 'function'
      ? isPublicFileRow(row)
      : (row.visibility || 'public') === 'public';
    if (requireOwner) {
      if (!isOwnerOrAdmin(req, row)) {
        res.status(req.user ? 403 : 401).json({ error: 'Owner authentication required.' });
        return null;
      }
    } else if (!isPublic && !isOwnerOrAdmin(req, row)) {
      res.status(404).json({ error: 'File not found.' });
      return null;
    }
    return { row, isPublic };
  }

  // Spoken-word full-text search across transcripts
  app.get('/api/subtitles/search', wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 2) {
      return res.json({ query: q, results: [] });
    }
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    const offset = Math.max(0, Math.min(500, Number(req.query.offset) || 0));
    const scope = String(req.query.scope || '').toLowerCase();
    const ownerHash = (scope === 'mine' || scope === 'vault')
      ? (req.user && req.user.userhash ? req.user.userhash : '__none__')
      : null;
    if (ownerHash === '__none__') {
      return res.status(401).json({ error: 'Sign in to search your Vault transcripts.' });
    }
    const allRows = await store.searchSubtitles(q, {
      ownerHash,
      publicOnly: !ownerHash,
      limit: Math.min(550, offset + limit + 1),
    });
    const hasMore = allRows.length > offset + limit;
    const rows = allRows.slice(offset, offset + limit);
    const results = rows.map(r => {
      const hit = vtt.findSnippetAndTimestamp(r.vtt_content || '', q);
      const isVault = (r.visibility || 'public') !== 'public';
      return {
        fileName: r.file_name,
        originalName: r.original_name || r.file_name,
        lang: r.lang,
        label: r.label,
        wordCount: Number(r.word_count) || 0,
        t: hit.t,
        snippet: hit.snippet,
        watchUrl: isVault
          ? `/vault/watch/${encodeURIComponent(r.file_name)}?t=${hit.t}`
          : `/watch/${encodeURIComponent(r.file_name)}?t=${hit.t}`,
      };
    });
    res.setHeader('Cache-Control', 'private, max-age=15');
    return res.json({
      query: q,
      results,
      pagination: {
        limit,
        offset,
        hasMore,
        nextOffset: offset + results.length,
      },
    });
  }));

  // List available subtitle tracks for a video
  app.get('/api/subtitles/:name', wrap(async (req, res) => {
    const ctx = await resolveAuthorizedFile(req, res);
    if (!ctx) return;
    const name = ctx.row.name;
    let payload = getCachedList(name);
    if (!payload) {
      const rows = await store.listSubtitles(name);
      payload = {
        fileName: name,
        engineAvailable: subWorker.hasAsrEngine(),
        tracks: rows.map(r => formatTrackSummary(name, r)),
      };
      setCachedList(name, payload);
    }
    const canGenerate = isOwnerOrAdmin(req, ctx.row);
    res.setHeader('Cache-Control', 'private, no-store');
    if (canGenerate) {
      return res.json({
        ...payload,
        canGenerate: true,
      });
    }
    // Hide internal engine details, source names, and pending/failed jobs from non-owners.
    return res.json({
      fileName: payload.fileName,
      canGenerate: false,
      tracks: (Array.isArray(payload.tracks) ? payload.tracks : [])
        .filter(t => t && t.status === 'ready')
        .map(({ source, ...rest }) => rest),
    });
  }));

  // Structured transcript JSON for the Interactive Transcript Drawer
  app.get('/api/subtitles/:name/:lang/transcript', wrap(async (req, res) => {
    const ctx = await resolveAuthorizedFile(req, res);
    if (!ctx) return;
    const lang = String(req.params.lang || '').toLowerCase();
    if (!LANG_RE.test(lang)) return res.status(404).json({ error: 'Track not found.' });
    const sub = await store.getSubtitle(ctx.row.name, lang);
    if (!sub || sub.status !== 'ready' || !sub.vtt_content) {
      return res.status(404).json({ error: 'Transcript not available.' });
    }
    const cues = vtt.parseVtt(sub.vtt_content).map(c => ({
      start: Number(c.start.toFixed(2)),
      end: Number(c.end.toFixed(2)),
      text: c.plain,
    }));
    const body = {
      fileName: ctx.row.name,
      lang: sub.lang,
      label: sub.label,
      source: sub.source,
      wordCount: Number(sub.word_count) || 0,
      durationS: Number(sub.duration_s) || 0,
      transcript: sub.transcript_text || '',
      cues,
    };
    res.setHeader('Cache-Control', ctx.isPublic ? 'public, max-age=3600' : 'private, max-age=3600');
    return res.json(body);
  }));

  // Serve WebVTT or SRT track
  app.get('/api/subtitles/:name/:lang.:ext', wrap(async (req, res) => {
    const ext = String(req.params.ext || '').toLowerCase();
    if (ext !== 'vtt' && ext !== 'srt') {
      return res.status(404).type('text/plain').send('Not found.');
    }
    const ctx = await resolveAuthorizedFile(req, res);
    if (!ctx) return;
    const lang = String(req.params.lang || '').toLowerCase();
    if (!LANG_RE.test(lang)) return res.status(404).type('text/plain').send('Not found.');
    const sub = await store.getSubtitle(ctx.row.name, lang);
    if (!sub || sub.status !== 'ready' || !sub.vtt_content) {
      return res.status(404).type('text/plain').send('Subtitle track not available.');
    }
    const content = ext === 'srt' ? vtt.vttToSrt(sub.vtt_content) : sub.vtt_content;
    const etag = makeEtag(content);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', ctx.isPublic ? 'public, max-age=3600' : 'private, max-age=3600');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    if (ext === 'srt') {
      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${ctx.row.name}.${sub.lang}.srt"`);
    } else {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    }
    return res.send(content);
  }));

  // On-demand subtitle generation trigger
  app.post('/api/subtitles/:name/generate', genThrottle, express.json({ limit: '4kb' }), wrap(async (req, res) => {
    const ctx = await resolveAuthorizedFile(req, res, { requireOwner: true });
    if (!ctx) return;
    const rawLang = req.body && req.body.lang ? String(req.body.lang) : 'auto';
    const lang = rawLang === 'auto'
      ? (process.env.WHISPER_TASK === 'transcribe' ? 'und' : 'en')
      : normalizeLang(rawLang);
    const saved = await store.saveSubtitle({
      file_name: ctx.row.name,
      lang,
      label: labelForLang(lang, 'Auto'),
      source: 'tinyasr',
      status: 'pending',
      attempts: 0,
      last_error: null,
      locked_by: null,
      locked_at: null,
    });
    invalidateListCache(ctx.row.name);
    return res.status(202).json({
      queued: true,
      engineAvailable: tinyasr.isAvailable(),
      track: saved ? formatTrackSummary(ctx.row.name, saved) : null,
    });
  }));

  // Upload custom .vtt / .srt subtitle file (owner/admin only, sanitized)
  app.post('/api/subtitles/:name/upload', genThrottle, express.json({ limit: '2.5mb' }), wrap(async (req, res) => {
    const ctx = await resolveAuthorizedFile(req, res, { requireOwner: true });
    if (!ctx) return;
    const rawContent = req.body && typeof req.body.content === 'string' ? req.body.content : '';
    if (!rawContent.trim()) return res.status(400).json({ error: 'Subtitle content is required.' });
    if (Buffer.byteLength(rawContent, 'utf8') > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: 'Subtitle file exceeds 2 MiB limit.' });
    }
    const lang = normalizeLang((req.body && req.body.lang) || 'en');
    const cleanVtt = vtt.sanitizeVtt(rawContent);
    const cues = vtt.parseVtt(cleanVtt);
    if (!cues.length) return res.status(400).json({ error: 'No valid subtitle cues found.' });
    const transcript = vtt.buildTranscriptText(cues);
    const label = (req.body && typeof req.body.label === 'string' && req.body.label.trim())
      ? req.body.label.trim().slice(0, 60)
      : labelForLang(lang);
    const saved = await store.saveSubtitle({
      file_name: ctx.row.name,
      lang,
      label,
      source: 'uploaded',
      status: 'ready',
      vtt_content: cleanVtt,
      transcript_text: transcript,
      word_count: vtt.countWords(transcript),
      duration_s: Math.ceil(cues[cues.length - 1].end || 0),
      engine_version: 'upload',
    });
    invalidateListCache(ctx.row.name);
    return res.status(201).json({ track: formatTrackSummary(ctx.row.name, saved) });
  }));
}

module.exports = { registerSubtitles, invalidateListCache };
