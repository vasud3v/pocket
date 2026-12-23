/* ==========================================================================
   MewPocket Timeline
   Progressive enhancement for Plyr's seek input.

   The native <input type="range"> stays in charge of pointer, touch and
   keyboard scrubbing (and keeps its ARIA slider role and Plyr's value text).
   This script draws the rail, buffered spans, watched history, chapter
   buttons, hover preview card, A-B loop region and resume prompt around it,
   then gets out of the way. Everything is optional: if a piece fails, Plyr's
   seek still works.

   Public API:
     MewTimeline.attach(videoOrRoot)   enhance now (the observer also does it)
     MewTimeline.scan(root)            scan for new players
   ========================================================================== */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.MewTimeline && window.MewTimeline.__mewpocket) return;

  const STORAGE_PREFIX = 'mwp.timeline.v1:';
  const LOOP_PREFIX = 'mwp.loop.v1:';
  const PREVIEW_DB = 'mwp-timeline-previews-v1';
  const MIN_DURATION = 15;     // shorter clips are not worth resuming
  const MIN_RESUME = 8;        // don't prompt for the first few seconds
  const MIN_REMAINING = 10;    // nor when only the credits are left
  const PREVIEW_W = 320;
  const PREVIEW_H = 180;
  const MAX_PREVIEWS = 28;
  const MAX_STORED_PREVIEWS = 240;
  const SAVE_EVERY_MS = 2000;
  const LOOP_MIN = 0.3;         // shortest selectable loop (seconds)
  const LOOP_DEFAULT = 5;       // section created by a quick double-click on Loop
  const LOOP_RATES = [0.5, 0.75, 1];
  const ZOOM_MAX_FACTOR = 160;  // deepest timeline zoom (total / span)
  const PREVIEW_DEBOUNCE_MS = 80;

  const containerControllers = new WeakMap();
  const standaloneControllers = new Set();
  let lastStandaloneController = null;
  let globalKeysInstalled = false;
  let deepLinkConsumed = false;
  let uiCounter = 0;
  const coarsePointer = typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)') : null;

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------
  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  function pad2(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function formatTime(value) {
    let total = Math.floor(Number(value) || 0);
    if (total < 0) total = 0;
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    return hours > 0
      ? hours + ':' + pad2(minutes) + ':' + pad2(seconds)
      : minutes + ':' + pad2(seconds);
  }

  // Compact human duration for loop lengths, speed/zoom labels and buffer
  // readouts: "0.5s", "10s", "1:05".
  function formatSpanDuration(value) {
    const seconds = Math.max(0, Number(value) || 0);
    if (seconds >= 60) return formatTime(Math.round(seconds));
    if (seconds > 0 && seconds < 10) {
      const rounded = Math.round(seconds * 10) / 10;
      return (Math.abs(rounded - Math.round(rounded)) < 0.05 ? String(Math.round(rounded)) : rounded.toFixed(1)) + 's';
    }
    return Math.round(seconds) + 's';
  }

  function formatRate(value) {
    const rate = Math.max(0.01, Number(value) || 1);
    return (Math.round(rate * 100) / 100) + '×';
  }

  // Deep-link time values: "83", "83.5", "1:23", "1:02:03", "1h2m3s", "1m23s".
  function parseTimeParam(raw) {
    if (raw == null) return null;
    const text = String(raw).trim().toLowerCase();
    if (!text) return null;
    if (/^\d+(?::\d{1,2}){1,2}(?:\.\d+)?$/.test(text)) {
      const parts = text.split(':');
      let seconds = 0;
      for (let i = 0; i < parts.length; i++) seconds = seconds * 60 + Number(parts[i]);
      return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
    }
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const number = Number(text);
      return Number.isFinite(number) && number >= 0 ? number : null;
    }
    const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(text);
    if (!match || (!match[1] && !match[2] && !match[3])) return null;
    const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }

  function readDeepLinkParams() {
    let search = '';
    try { search = String(window.location.search || ''); } catch { search = ''; }
    if (!search) return { present: false, t: null, loop: null };
    let params;
    try { params = new URLSearchParams(search); } catch { return { present: false, t: null, loop: null }; }
    const hasT = params.has('t');
    const hasLoop = params.has('loop');
    if (!hasT && !hasLoop) return { present: false, t: null, loop: null };
    const t = hasT ? parseTimeParam(params.get('t')) : null;
    let loop = null;
    if (hasLoop) {
      const raw = String(params.get('loop') || '');
      const parts = raw.split(/[,;~-]/);
      if (parts.length === 2) {
        const a = parseTimeParam(parts[0]);
        const b = parseTimeParam(parts[1]);
        if (a !== null && b !== null) {
          const start = Math.min(a, b);
          const end = Math.max(a, b);
          if (end - start >= LOOP_MIN) loop = { start, end };
        }
      }
    }
    return { present: true, t, loop };
  }

  function normalizeLoopRange(start, end, total) {
    if (!total || total < LOOP_MIN) return null;
    let a = Number(start);
    let b = Number(end);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    a = clamp(a, 0, total);
    b = clamp(b, 0, total);
    if (b < a) { const swap = a; a = b; b = swap; }
    const minGap = Math.min(LOOP_MIN, total);
    if (a >= total - 0.01) return null;
    if (b - a < minGap) {
      if (a + minGap <= total) b = a + minGap;
      else { b = total; a = Math.max(0, b - minGap); }
    }
    return b - a > 0.01 ? { start: a, end: b } : null;
  }

  // ---------------------------------------------------------------------
  // ---------------------------------------------------------------------
  // Persistent hover-frame cache (IndexedDB blobs, one small object store).
  // Every failure path is silent: previews simply fall back to the probe.
  // ---------------------------------------------------------------------
  let previewDbPromise = null;
  let previewDbDisabled = false;

  function openPreviewDb() {
    if (previewDbDisabled) return Promise.resolve(null);
    if (previewDbPromise) return previewDbPromise;
    if (typeof indexedDB === 'undefined') {
      previewDbDisabled = true;
      return Promise.resolve(null);
    }
    previewDbPromise = new Promise(resolve => {
      let request;
      try { request = indexedDB.open(PREVIEW_DB, 1); } catch { previewDbDisabled = true; resolve(null); return; }
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          if (!db.objectStoreNames.contains('frames')) {
            const store = db.createObjectStore('frames', { keyPath: 'id' });
            try { store.createIndex('updated', 'updated', { unique: false }); } catch { /* optional */ }
          }
        } catch { /* upgrade raced */ }
      };
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => { previewDbDisabled = true; resolve(null); };
      request.onblocked = () => resolve(null);
    });
    return previewDbPromise;
  }

  function previewDbKey(source, key) {
    return String(source || '') + '\u0000' + String(key || '');
  }

  function blobToPreviewCanvas(blob) {
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).then(bitmap => {
        const canvas = document.createElement('canvas');
        canvas.width = PREVIEW_W;
        canvas.height = PREVIEW_H;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('preview canvas unavailable');
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        try { if (typeof bitmap.close === 'function') bitmap.close(); } catch { /* ignored */ }
        return canvas;
      });
    }
    return new Promise((resolve, reject) => {
      let url = '';
      try { url = URL.createObjectURL(blob); } catch { reject(new Error('preview blob unavailable')); return; }
      const image = new Image();
      image.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = PREVIEW_W;
          canvas.height = PREVIEW_H;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('preview canvas unavailable');
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas);
        } catch (error) {
          reject(error);
        } finally {
          try { URL.revokeObjectURL(url); } catch { /* ignored */ }
        }
      };
      image.onerror = () => {
        try { URL.revokeObjectURL(url); } catch { /* ignored */ }
        reject(new Error('preview blob decode failed'));
      };
      image.src = url;
    });
  }

  function readStoredPreview(source, key) {
    if (previewDbDisabled || !source || !key) return Promise.resolve(null);
    return openPreviewDb().then(db => {
      if (!db) return null;
      return new Promise(resolve => {
        try {
          const tx = db.transaction('frames', 'readonly');
          const request = tx.objectStore('frames').get(previewDbKey(source, key));
          request.onsuccess = () => {
            const record = request.result;
            if (!record || !record.blob) { resolve(null); return; }
            blobToPreviewCanvas(record.blob).then(resolve).catch(() => resolve(null));
          };
          request.onerror = () => resolve(null);
          tx.onerror = () => resolve(null);
        } catch { resolve(null); }
      });
    }).catch(() => null);
  }

  function canvasToBlob(canvas) {
    return new Promise((resolve) => {
      try {
        if (!canvas || typeof canvas.toBlob !== 'function') { resolve(null); return; }
        canvas.toBlob(blob => resolve(blob || null), 'image/jpeg', 0.72);
      } catch { resolve(null); }
    });
  }

  function pruneStoredPreviews() {
    return openPreviewDb().then(db => {
      if (!db) return;
      try {
        const tx = db.transaction('frames', 'readwrite');
        const store = tx.objectStore('frames');
        const countRequest = store.count();
        countRequest.onsuccess = () => {
          let remove = countRequest.result - MAX_STORED_PREVIEWS;
          if (remove <= 0) return;
          try {
            const index = store.index('updated');
            const cursorRequest = index.openCursor();
            cursorRequest.onsuccess = () => {
              const cursor = cursorRequest.result;
              if (!cursor || remove <= 0) return;
              cursor.delete();
              remove--;
              cursor.continue();
            };
          } catch { /* index unavailable */ }
        };
      } catch { /* ignore quota or closed handles */ }
    }).catch(() => {});
  }

  function writeStoredPreview(source, key, canvas) {
    if (previewDbDisabled || !source || !key) return;
    canvasToBlob(canvas).then(blob => {
      if (!blob) return;
      return openPreviewDb().then(db => {
        if (!db) return;
        return new Promise(resolve => {
          try {
            const tx = db.transaction('frames', 'readwrite');
            tx.objectStore('frames').put({
              id: previewDbKey(source, key),
              source,
              key,
              blob,
              updated: Date.now()
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
          } catch { resolve(); }
        });
      }).then(() => pruneStoredPreviews()).catch(() => {});
    }).catch(() => {});
  }

  // ---------------------------------------------------------------------
  // Storyboard sheet image cache (shared by every player on the page)
  // ---------------------------------------------------------------------
  // A sheet URL carries the storyboard version (`?i=..&v=..`) and is served
  // immutable, so one decoded image can be reused across players, across
  // hovers, and across repeat visits (the browser HTTP cache answers the
  // second visit with no network at all). `img.decode()` is awaited so the
  // first drawImage never stalls the hover frame on decoding.
  const SHEET_CACHE_MAX = 16;
  const sheetImageCache = new Map();

  function loadSheetImage(url, options) {
    if (!url) return null;
    const existing = sheetImageCache.get(url);
    if (existing) {
      // Refresh LRU position.
      sheetImageCache.delete(url);
      sheetImageCache.set(url, existing);
      return existing;
    }
    const high = Boolean(options && options.high);
    const image = new Image();
    image.decoding = 'async';
    try { image.fetchPriority = high ? 'high' : 'low'; } catch { /* older engines */ }
    const entry = { image, ready: null };
    entry.ready = new Promise(resolve => {
      image.onload = () => resolve(true);
      image.onerror = () => resolve(false);
    }).then(ok => {
      if (!ok) {
        if (sheetImageCache.get(url) === entry) sheetImageCache.delete(url);
        return false;
      }
      if (typeof image.decode === 'function') {
        return image.decode().then(() => true, () => true);
      }
      return true;
    });
    sheetImageCache.set(url, entry);
    while (sheetImageCache.size > SHEET_CACHE_MAX) {
      const oldest = sheetImageCache.keys().next().value;
      sheetImageCache.delete(oldest);
    }
    image.src = url;
    return entry;
  }

  function prefetchSheetUrl(url) {
    const entry = loadSheetImage(url, { high: false });
    return entry ? entry.ready : null;
  }

  // Remembered storyboard metadata (localStorage, a few hundred bytes per
  // video): a repeat visit adopts the immutable sheet URLs immediately
  // instead of waiting for a meta round trip, then revalidates in the
  // background.
  const SB_META_PREFIX = 'mwp.sbmeta.v1:';
  const SB_META_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const SB_META_MAX_ENTRIES = 40;

  function readCachedStoryboardMeta(name) {
    try {
      const raw = window.localStorage.getItem(SB_META_PREFIX + name);
      if (!raw) return null;
      const doc = JSON.parse(raw);
      if (!doc || !doc.meta || !doc.meta.version || !doc.meta.name) return null;
      if (!Array.isArray(doc.meta.sheets) || !doc.meta.sheets.length) return null;
      if (!(Date.now() - (Number(doc.at) || 0) <= SB_META_MAX_AGE_MS)) {
        window.localStorage.removeItem(SB_META_PREFIX + name);
        return null;
      }
      return doc.meta;
    } catch { return null; }
  }

  // Keep the store tiny: drop expired entries (walking backwards so removing a
  // key never skips the next one) and the oldest when there are too many.
  function pruneCachedStoryboardMeta() {
    try {
      const storage = window.localStorage;
      const entries = [];
      for (let i = storage.length - 1; i >= 0; i--) {
        const key = storage.key(i);
        if (!key || key.indexOf(SB_META_PREFIX) !== 0) continue;
        let at = 0;
        try { at = Number(JSON.parse(storage.getItem(key) || '{}').at) || 0; } catch { at = 0; }
        if (!at || Date.now() - at > SB_META_MAX_AGE_MS) { storage.removeItem(key); continue; }
        entries.push({ key, at });
      }
      if (entries.length > SB_META_MAX_ENTRIES) {
        entries.sort((a, b) => a.at - b.at);
        entries.slice(0, entries.length - SB_META_MAX_ENTRIES)
          .forEach(item => storage.removeItem(item.key));
      }
    } catch { /* storage unavailable */ }
  }

  function writeCachedStoryboardMeta(name, meta) {
    if (!name || !meta || !meta.version) return;
    try {
      window.localStorage.setItem(SB_META_PREFIX + name, JSON.stringify({ at: Date.now(), meta }));
    } catch { /* storage full or unavailable */ }
    pruneCachedStoryboardMeta();
  }

  function clearCachedStoryboardMeta(name) {
    if (!name) return;
    try { window.localStorage.removeItem(SB_META_PREFIX + name); } catch { /* ignore */ }
  }

  function make(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function mediaDuration(video) {
    if (!video) return 0;
    const duration = Number(video.duration);
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  function activeSource(video) {
    // hls.js plays from a MediaSource blob: URL, so src cannot name the file.
    // The player tags the element with data-mwp-file when it knows it.
    const known = video && video.getAttribute && video.getAttribute('data-mwp-file');
    if (known) {
      try { return new URL(`/files/${encodeURIComponent(known)}`, location.href).href; } catch { return `/files/${encodeURIComponent(known)}`; }
    }
    let src = video.currentSrc || video.getAttribute('src') || '';
    if (!src) {
      const sources = video.querySelectorAll('source[src]');
      for (let i = 0; i < sources.length; i++) {
        const value = sources[i].getAttribute('src');
        if (value) { src = value; break; }
      }
    }
    if (!src) return '';
    try { return new URL(src, location.href).href; } catch { return src; }
  }

  // Same file, whatever rendition or cache-busting query is playing. Stream
  // URLs and every rendition share /files/<name>, so progress carries across
  // a quality switch or stall step-down.
  function storageKeyFor(video) {
    const src = activeSource(video);
    if (!src) return '';
    try {
      const url = new URL(src);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        return STORAGE_PREFIX + url.origin + url.pathname;
      }
      return STORAGE_PREFIX + url.href;
    } catch {
      return STORAGE_PREFIX + src;
    }
  }

  // ---------------------------------------------------------------------
  // Watched history + resume persistence
  // ---------------------------------------------------------------------
  function mergeRanges(ranges, duration) {
    const out = [];
    const sorted = ranges
      .map(pair => {
        let start = Number(pair[0]);
        let end = Number(pair[1]);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
        if (end < start) { const swap = start; start = end; end = swap; }
        if (duration > 0) {
          start = clamp(start, 0, duration);
          end = clamp(end, 0, duration);
        } else {
          start = Math.max(0, start);
          end = Math.max(start, end);
        }
        return end - start > 0.15 ? [start, end] : null;
      })
      .filter(Boolean)
      .sort((a, b) => a[0] - b[0]);
    for (const range of sorted) {
      const last = out[out.length - 1];
      if (last && range[0] <= last[1] + 0.6) {
        if (range[1] > last[1]) last[1] = range[1];
      } else {
        out.push([range[0], range[1]]);
      }
    }
    return out.length > 80 ? out.slice(-80) : out;
  }

  function readSaved(key) {
    if (!key) return null;
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') return null;
      const duration = Number(data.d) || 0;
      const time = Number(data.t) || 0;
      return {
        t: Number.isFinite(time) && time > 0 ? time : 0,
        d: Number.isFinite(duration) && duration > 0 ? duration : 0,
        ranges: Array.isArray(data.ranges) ? mergeRanges(data.ranges, duration > 0 ? duration : 0) : [],
        completed: Boolean(data.completed),
        updated: Number(data.updated) || 0,
      };
    } catch { return null; }
  }

  let lastPrune = 0;
  function pruneSaved() {
    const now = Date.now();
    if (now - lastPrune < 300000) return;
    lastPrune = now;
    try {
      const entries = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (!key || key.indexOf(STORAGE_PREFIX) !== 0) continue;
        let updated = 0;
        try { updated = Number(JSON.parse(window.localStorage.getItem(key) || '{}').updated) || 0; } catch { /* skip */ }
        entries.push({ key, updated });
      }
      if (entries.length <= 80) return;
      entries.sort((a, b) => a.updated - b.updated);
      entries.slice(0, entries.length - 80).forEach(entry => {
        try { window.localStorage.removeItem(entry.key); } catch { /* full or blocked */ }
      });
    } catch { /* storage unavailable */ }
  }

  // ---------------------------------------------------------------------
  // Chapters: data-chapters JSON or a <track kind="chapters"> WebVTT file
  // ---------------------------------------------------------------------
  function normalizeChapters(raw) {
    if (!Array.isArray(raw)) return [];
    const list = [];
    raw.forEach(item => {
      let start;
      let title = '';
      if (typeof item === 'number') {
        start = item;
      } else if (typeof item === 'string' && item.trim() !== '' && Number.isFinite(Number(item))) {
        start = Number(item);
      } else if (Array.isArray(item)) {
        start = Number(item[0]);
        title = item[1] == null ? '' : String(item[1]);
      } else if (item && typeof item === 'object') {
        const value = item.start != null ? item.start
          : item.time != null ? item.time
            : item.t != null ? item.t : item.seconds;
        start = Number(value);
        const rawTitle = item.title != null ? item.title
          : item.label != null ? item.label
            : item.name != null ? item.name : item.text;
        title = rawTitle == null ? '' : String(rawTitle);
      }
      if (!Number.isFinite(start) || start < 0) return;
      title = title.replace(/\s+/g, ' ').trim();
      list.push({ start, title });
    });
    list.sort((a, b) => a.start - b.start);
    const deduped = [];
    for (const chapter of list) {
      const last = deduped[deduped.length - 1];
      if (last && Math.abs(last.start - chapter.start) < 0.05) {
        if (!last.title && chapter.title) last.title = chapter.title;
      } else {
        deduped.push(chapter);
      }
    }
    return deduped.slice(0, 150);
  }

  function parseChaptersAttribute(video) {
    const raw = video.getAttribute('data-chapters');
    if (!raw) return [];
    try {
      let data = JSON.parse(raw);
      if (data && !Array.isArray(data) && Array.isArray(data.chapters)) data = data.chapters;
      if (data && !Array.isArray(data) && Array.isArray(data.markers)) data = data.markers;
      return normalizeChapters(data);
    } catch { return []; }
  }

  function decodeEntities(text) {
    const area = document.createElement('textarea');
    area.innerHTML = text;
    return area.value;
  }

  function parseWebVtt(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const timing = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s+-->\s+/;
    const cues = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index].trim();
      const match = timing.exec(line);
      if (!match) { index++; continue; }
      const start = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60
        + Number(match[3] || 0) + Number((match[4] || '0').padEnd(3, '0').slice(0, 3)) / 1000;
      index++;
      const titleLines = [];
      while (index < lines.length && lines[index].trim() !== '') {
        titleLines.push(lines[index].trim());
        index++;
      }
      let title = titleLines.join(' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (title) {
        try { title = decodeEntities(title).replace(/\s+/g, ' ').trim(); } catch { /* keep raw */ }
      }
      cues.push({ start, title });
    }
    return normalizeChapters(cues);
  }

  function loadChapters(video, onChapters) {
    const inline = parseChaptersAttribute(video);
    if (inline.length) { onChapters(inline); return; }

    let track = null;
    const tracks = video.querySelectorAll('track');
    for (let i = 0; i < tracks.length; i++) {
      if (String(tracks[i].getAttribute('kind') || '').toLowerCase() === 'chapters') {
        track = tracks[i];
        break;
      }
    }
    if (!track) return;

    const applyCues = () => {
      try {
        const cues = track.track && track.track.cues;
        if (!cues || !cues.length) return false;
        const list = [];
        for (let i = 0; i < cues.length; i++) {
          const cue = cues[i];
          list.push({
            start: Number(cue.startTime) || 0,
            title: String(cue.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
          });
        }
        const normalized = normalizeChapters(list);
        if (normalized.length) { onChapters(normalized); return true; }
      } catch { /* cues not loadable */ }
      return false;
    };

    const src = track.getAttribute('src');
    if (!src) { applyCues(); return; }
    fetch(new URL(src, document.baseURI).href, { credentials: 'same-origin' })
      .then(response => {
        if (!response.ok) throw new Error('chapters ' + response.status);
        return response.text();
      })
      .then(text => {
        const list = parseWebVtt(text);
        if (list.length) onChapters(list);
        else applyCues();
      })
      .catch(() => { applyCues(); });
  }

  // ---------------------------------------------------------------------
  // Enhanced player
  // ---------------------------------------------------------------------
  function enhanceContainer(container) {
    if (!container || container.nodeType !== 1) return null;
    if (containerControllers.has(container)) return containerControllers.get(container);

    const progress = container.querySelector('.plyr__progress');
    if (!progress || progress.dataset.mwpTimeline === 'active') return null;
    const input = progress.querySelector('input[data-plyr="seek"]');
    const video = container.querySelector('video');
    if (!input || !video) return null;

    progress.dataset.mwpTimeline = 'active';
    progress.classList.add('mwp-tl');

    const compact = Boolean(video.closest('.album-file'));
    const canPersist = !compact;
    const cleanups = [];
    // Shared options object for passive pointer listeners. Must be declared
    // before the first listener below: using it further down threw a TDZ
    // ReferenceError ("Cannot access 'passive' before initialization") that
    // aborted the whole enhancement silently inside the caller's try/catch.
    const passive = { passive: true };

    function listen(target, type, handler, options) {
      target.addEventListener(type, handler, options);
      cleanups.push(() => {
        try { target.removeEventListener(type, handler, options); } catch { /* gone */ }
      });
    }

    // ---- DOM: surface (rail, watched, buffered, played, hover marker) ----
    const surface = make('div', 'mwp-tl__surface');
    surface.setAttribute('aria-hidden', 'true');
    const rail = make('div', 'mwp-tl__rail');
    const watchedLayer = make('div', 'mwp-tl__layer mwp-tl__layer--watched');
    const bufferLayer = make('div', 'mwp-tl__layer mwp-tl__layer--buffer');
    const played = make('div', 'mwp-tl__played');
    const loopFill = make('div', 'mwp-tl__loop-fill');
    loopFill.hidden = true;
    rail.append(bufferLayer, watchedLayer, played, loopFill);
    const hoverMarker = make('div', 'mwp-tl__hover');
    surface.append(rail, hoverMarker);

    // ---- DOM: "Most replayed" heat map (the mountain above the rail) ----
    const heatCanvas = make('canvas', 'mwp-tl__heat');
    heatCanvas.setAttribute('aria-hidden', 'true');
    const heatTag = make('span', 'mwp-tl__heat-tag');
    heatTag.setAttribute('aria-hidden', 'true');
    heatTag.hidden = true;
    heatTag.textContent = 'Most replayed';
    surface.insertBefore(heatCanvas, rail);
    surface.appendChild(heatTag);
    progress.insertBefore(surface, progress.firstChild);

    // ---- DOM: hover / scrub preview card ----
    const preview = make('div', 'mwp-tl__preview');
    preview.setAttribute('aria-hidden', 'true');
    preview.innerHTML = '<div class="mwp-tl__pv-media"><canvas class="mwp-tl__pv-canvas" width="' + PREVIEW_W
      + '" height="' + PREVIEW_H + '"></canvas></div>'
      + '<div class="mwp-tl__pv-info"><span class="mwp-tl__pv-time">0:00</span>'
      + '<span class="mwp-tl__pv-delta" hidden></span>'
      + '<span class="mwp-tl__pv-chapter" hidden></span></div>'
      + '<span class="mwp-tl__pv-buffer" hidden></span>';
    const pvCanvas = preview.querySelector('.mwp-tl__pv-canvas');
    const pvTime = preview.querySelector('.mwp-tl__pv-time');
    const pvDelta = preview.querySelector('.mwp-tl__pv-delta');
    const pvChapter = preview.querySelector('.mwp-tl__pv-chapter');
    const pvBuffer = preview.querySelector('.mwp-tl__pv-buffer');
    let pvCtx = null;
    try { pvCtx = pvCanvas.getContext('2d'); } catch { pvCtx = null; }
    progress.appendChild(preview);

    // ---- DOM: draggable A-B loop band (sits below chapters, above the input) ----
    const loopBand = make('div', 'mwp-tl__loop-band');
    loopBand.hidden = true;
    loopBand.setAttribute('aria-hidden', 'true');
    progress.insertBefore(loopBand, preview.nextSibling);

    // ---- DOM: chapter markers ----
    const chaptersBox = make('div', 'mwp-tl__chapters');
    chaptersBox.hidden = true;
    chaptersBox.setAttribute('role', 'group');
    chaptersBox.setAttribute('aria-label', 'Chapters');
    progress.appendChild(chaptersBox);

    // ---- DOM: loop region handles + tooltip ----
    const loopLayer = make('div', 'mwp-tl__loop');
    loopLayer.hidden = true;
    const loopStartHandle = make('button', 'mwp-tl__loop-handle mwp-tl__loop-handle--start');
    const loopEndHandle = make('button', 'mwp-tl__loop-handle mwp-tl__loop-handle--end');
    [loopStartHandle, loopEndHandle].forEach((handle, index) => {
      handle.type = 'button';
      handle.setAttribute('role', 'slider');
      handle.setAttribute('aria-orientation', 'horizontal');
      handle.setAttribute('aria-label', index === 0 ? 'Loop start' : 'Loop end');
      handle.setAttribute('aria-valuemin', '0');
      handle.innerHTML = '<span class="mwp-tl__loop-tag" aria-hidden="true">' + (index === 0 ? 'A' : 'B') + '</span>';
      handle.hidden = true;
      loopLayer.appendChild(handle);
    });
    progress.appendChild(loopLayer);
    // Wide hit zone that splits tightly packed A/B handles at the midpoint.
    const loopHit = make('div', 'mwp-tl__loop-hit');
    loopHit.hidden = true;
    loopHit.setAttribute('aria-hidden', 'true');
    loopLayer.appendChild(loopHit);
    const loopTip = make('div', 'mwp-tl__loop-tip');
    loopTip.setAttribute('aria-hidden', 'true');
    loopTip.hidden = true;
    progress.appendChild(loopTip);

    // ---- DOM: zoom readout / reset ----
    const zoomPill = make('button', 'mwp-tl__zoom');
    zoomPill.type = 'button';
    zoomPill.hidden = true;
    zoomPill.setAttribute('aria-label', 'Reset timeline zoom');
    zoomPill.innerHTML = '<span class="mwp-tl__zoom-text"></span><span class="mwp-tl__zoom-reset" aria-hidden="true">Reset</span>';
    const zoomText = zoomPill.querySelector('.mwp-tl__zoom-text');
    progress.appendChild(zoomPill);

    // ---- DOM: custom control-bar buttons (loop, loop speed) ----
    let loopButton = null;
    let speedButton = null;
    const controls = container.querySelector('.plyr__controls');
    if (controls) {
      // The settings button lives inside the .plyr__menu wrapper, so anchor
      // the custom buttons to that wrapper (inserting before the settings
      // button would match nothing and append them after fullscreen).
      const settingsButton = controls.querySelector(':scope > .plyr__menu')
        || controls.querySelector(':scope > [data-plyr="settings"]');
      const placeControl = button => {
        if (settingsButton) controls.insertBefore(button, settingsButton);
        else controls.appendChild(button);
      };
      loopButton = make('button', 'plyr__control plyr__controls__item mwp-tl-loopbtn');
      loopButton.type = 'button';
      loopButton.setAttribute('aria-pressed', 'false');
      loopButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
        + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
        + '<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/>'
        + '<path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>'
        + '<span class="mwp-tl-loopbtn__time" aria-hidden="true" hidden></span>';
      placeControl(loopButton);
      speedButton = make('button', 'plyr__control plyr__controls__item mwp-tl-speedbtn');
      speedButton.type = 'button';
      speedButton.hidden = true;
      speedButton.innerHTML = '<span class="mwp-tl-speedbtn__label" aria-hidden="true">1×</span>';
      placeControl(speedButton);
    }

    // ---- DOM: resume pill (standalone players only) ----
    let resumePill = null;
    let resumeGo = null;
    let resumeLabel = null;
    let resumeClose = null;
    if (canPersist) {
      resumePill = make('div', 'mwp-tl-resume');
      resumePill.setAttribute('role', 'group');
      resumePill.setAttribute('aria-label', 'Resume playback');
      resumePill.setAttribute('aria-hidden', 'true');
      resumePill.innerHTML = '<button type="button" class="mwp-tl-resume__go">'
        + '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">'
        + '<path d="M8 5.5v13a1 1 0 0 0 1.52.85l10.2-6.5a1 1 0 0 0 0-1.7L9.52 4.65A1 1 0 0 0 8 5.5Z"/></svg>'
        + '<span></span></button>'
        + '<button type="button" class="mwp-tl-resume__close" aria-label="Dismiss resume prompt and start over">'
        + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false">'
        + '<path d="M6 6l12 12M18 6L6 18"/></svg></button>';
      container.appendChild(resumePill);
      resumeGo = resumePill.querySelector('.mwp-tl-resume__go');
      resumeLabel = resumeGo.querySelector('span');
      resumeClose = resumePill.querySelector('.mwp-tl-resume__close');
    }

    // ---- DOM: transient status message (screen-reader friendly) ----
    const loopToast = make('div', 'mwp-tl-toast');
    loopToast.setAttribute('role', 'status');
    loopToast.setAttribute('aria-live', 'polite');
    loopToast.setAttribute('aria-atomic', 'true');
    container.appendChild(loopToast);
    let toastTimer = 0;
    function announce(message, duration) {
      if (!loopToast || destroyed) return;
      if (toastTimer) clearTimeout(toastTimer);
      loopToast.textContent = message;
      loopToast.classList.add('is-visible');
      toastTimer = window.setTimeout(() => {
        toastTimer = 0;
        loopToast.classList.remove('is-visible');
      }, duration || 3600);
    }

    // ---- DOM: buffering status, autoplay-blocked prompt, shortcut sheet ----
    const statusChip = make('div', 'mwp-tl__status');
    statusChip.setAttribute('role', 'status');
    statusChip.setAttribute('aria-live', 'polite');
    statusChip.hidden = true;
    container.appendChild(statusChip);

    let autoplayPrompt = null;
    let autoplayPlayButton = null;
    if (canPersist) {
      autoplayPrompt = make('div', 'mwp-tl-autoplay');
      autoplayPrompt.setAttribute('role', 'alert');
      autoplayPrompt.hidden = true;
      autoplayPrompt.innerHTML = '<span class="mwp-tl-autoplay__text">Autoplay was blocked by your browser.</span>'
        + '<button type="button" class="mwp-tl-autoplay__play">Play</button>';
      container.appendChild(autoplayPrompt);
      autoplayPlayButton = autoplayPrompt.querySelector('.mwp-tl-autoplay__play');
    }

    uiCounter++;
    const shortcutTitleId = 'mwp-tl-shortcuts-title-' + uiCounter;
    const shortcutRow = (keys, label) => '<div class="mwp-tl-shortcuts__row"><span class="mwp-tl-shortcuts__keys">'
      + keys.map(key => '<kbd>' + key + '</kbd>').join('') + '</span><span class="mwp-tl-shortcuts__label">' + label + '</span></div>';
    const shortcutsOverlay = make('div', 'mwp-tl-shortcuts');
    shortcutsOverlay.setAttribute('role', 'dialog');
    shortcutsOverlay.setAttribute('aria-modal', 'true');
    shortcutsOverlay.setAttribute('aria-labelledby', shortcutTitleId);
    shortcutsOverlay.hidden = true;
    shortcutsOverlay.innerHTML = '<div class="mwp-tl-shortcuts__panel">'
      + '<div class="mwp-tl-shortcuts__head"><h2 class="mwp-tl-shortcuts__title" id="' + shortcutTitleId + '">Keyboard shortcuts</h2>'
      + '<button type="button" class="mwp-tl-shortcuts__close" aria-label="Close keyboard shortcuts">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>'
      + '<div class="mwp-tl-shortcuts__grid">'
      + shortcutRow(['Space', 'K'], 'Play / pause')
      + shortcutRow(['J', 'L'], 'Back / forward 10s')
      + shortcutRow(['Shift', '←/→'], 'Nudge 1s')
      + shortcutRow([',', '.'], 'Frame step while paused')
      + shortcutRow(['PgUp', 'PgDn'], 'Back / forward 30s')
      + shortcutRow(['Home', 'End'], 'Start / end')
      + shortcutRow(['A', 'I'], 'Set loop start')
      + shortcutRow(['B', 'O'], 'Set loop end')
      + shortcutRow(['X'], 'Clear loop')
      + shortcutRow(['M'], 'Mute')
      + shortcutRow(['F'], 'Fullscreen')
      + shortcutRow(['C'], 'Captions')
      + shortcutRow(['↑', '↓'], 'Volume')
      + shortcutRow(['0–9'], 'Jump to 0%–90%')
      + shortcutRow(['?'], 'Show / hide this sheet')
      + shortcutRow(['Esc'], 'Close this sheet / exit fullscreen')
      + '</div>'
      + '<div class="mwp-tl-shortcuts__foot">'
      + '<button type="button" class="mwp-tl-shortcuts__done">Done</button>'
      + '</div></div>';
    container.appendChild(shortcutsOverlay);
    const shortcutsCloseButton = shortcutsOverlay.querySelector('.mwp-tl-shortcuts__close');
    const shortcutsDoneButton = shortcutsOverlay.querySelector('.mwp-tl-shortcuts__done');

    // ---- State ----
    let destroyed = false;
    let duration = 0;
    let loadedKey = '';
    let storageKey = '';
    let saved = null;
    let watched = [];
    let resumeAt = 0;
    let resumeOffered = false;
    let lastTime = null;
    let lastSaveAt = 0;
    let saveTimer = 0;
    let rafFill = 0;
    let chapters = [];
    let chapterSignature = '';

    // Loop state: loop = active { start, end }, loopArmed = start set and
    // waiting for an end point, loopDragging = handle being dragged.
    let loop = null;
    let loopArmed = null;
    let loopDragging = null;
    let loopBandDrag = null;
    let loopTipFor = null;
    let rafLoop = 0;
    let loopRate = 1;              // practice speed applied while a loop is active
    let appliedLoopRate = false;   // true when playbackRate is currently ours
    let baselineRate = 1;          // rate to restore when the loop is cleared
    let expectedRate = null;       // value we are currently assigning to playbackRate
    let loopNeedsRestore = false;

    // Zoom / view window: the rail shows [viewStart, viewEnd] of the media.
    // The native range's min/max become those percentages so Plyr keeps
    // driving it; a capture-phase input listener corrects Plyr's seek math.
    let viewStart = 0;
    let viewEnd = 0;
    let pinch = null;

    // Hover state
    let hoverVisible = false;
    let scrubbing = false;
    let pointerInside = false;
    let hoverRatio = 0;
    let desired = null;

    // Preview probe + cache
    let probe = null;
    let probeUrl = '';
    let previewSource = '';
    let previewsDisabled = false;
    let generation = 0;
    let captureTimer = 0;
    let activeRequest = null;
    let activeStage = '';
    const previewCache = new Map();

    // Exact hover time (not the rounded capture bucket) for storyboard lookup.
    let hoverTime = 0;

    // Server storyboard: one pre-rendered sprite sheet replaces the slow
    // hidden-<video> frame capture as the primary hover preview. The probe is
    // kept as fallback for clips with no sheet (audio, tiny files, first hover
    // before the sheet finishes rendering).
    // While the pointer is on the seek bar the meta endpoint is polled often
    // (it is a tiny JSON reply) so a sheet that finishes rendering a moment
    // after the first hover appears almost at once; away from the bar the
    // polling backs off to one request a second. The probe fallback waits
    // much longer now: a cold sheet renders in seconds, and the hidden-video
    // capture it would fall back to is far slower than that.
    const STORYBOARD_POLL_FAST_MS = 180;
    const STORYBOARD_POLL_SLOW_MS = 1200;
    const STORYBOARD_POLL_FAST_ATTEMPTS = 25;
    const STORYBOARD_MAX_ATTEMPTS = 60;
    const STORYBOARD_SLOW_MS = 5000;
    let storyboard = {
      key: '', state: 'idle', meta: null, attempts: 0,
      timer: 0, slowTimer: 0, slow: false, slowPoll: false,
    };
    // URL of the sheet currently being awaited by a hover; avoids stacking one
    // redraw handler per pointermove while that image is still arriving.
    let sheetWaitUrl = '';

    // Overlay / status / autoplay state
    let shortcutsOpen = false;
    let shortcutsPrevFocus = null;
    let bufferingTimer = 0;
    let originalPlay = null;
    let wrappedPlay = null;
    let hadOwnPlay = false;
    let previousOwnPlay = null;

    // ---- Zoom / view helpers ----
    function zoomLabel(factor) {
      if (!(factor > 1.04)) return '1×';
      if (factor < 10) return (Math.round(factor * 10) / 10).toString().replace(/\.0$/, '') + '×';
      return Math.round(factor) + '×';
    }

    function zoomFactor() {
      const total = duration || mediaDuration(video);
      const span = viewEnd - viewStart;
      if (!(total > 0) || !(span > 0)) return 1;
      return Math.max(1, total / span);
    }

    function ratioToTime(ratio) {
      const total = duration || mediaDuration(video);
      if (!(total > 0)) return 0;
      const span = viewEnd > viewStart ? viewEnd - viewStart : total;
      return clamp(viewStart + clamp(Number(ratio) || 0, 0, 1) * span, 0, total);
    }

    function timeToRatio(time) {
      const total = duration || mediaDuration(video);
      const span = viewEnd - viewStart;
      if (!(total > 0) || !(span > 0)) return 0;
      return clamp((Number(time) - viewStart) / span, 0, 1);
    }

    function clampView() {
      const total = duration || mediaDuration(video);
      if (!(total > 0)) { viewStart = 0; viewEnd = 0; return; }
      const minSpan = Math.min(total, total / ZOOM_MAX_FACTOR);
      let span = viewEnd - viewStart;
      if (!(span > 0)) { viewStart = 0; viewEnd = total; return; }
      if (span < minSpan) span = minSpan;
      if (span >= total - 0.0001) { viewStart = 0; viewEnd = total; return; }
      viewStart = clamp(viewStart, 0, total - span);
      viewEnd = viewStart + span;
    }

    // Keep Plyr's seek range honest: min/max are the visible slice's
    // percentages of the whole duration, value stays absolute percent.
    function syncInputRange() {
      const total = duration || mediaDuration(video);
      if (!(total > 0)) { input.min = '0'; input.max = '100'; return; }
      const min = clamp(viewStart / total * 100, 0, 100);
      const max = clamp(viewEnd / total * 100, 0, 100);
      input.min = min.toFixed(4);
      input.max = Math.max(min + 0.01, max).toFixed(4);
      const time = clamp(Number(video.currentTime) || 0, 0, total);
      const value = clamp(time / total * 100, Number(input.min), Number(input.max));
      input.value = String(value);
    }

    function renderZoomPill() {
      if (!zoomPill) return;
      const factor = zoomFactor();
      const zoomed = factor > 1.04;
      if (zoomPill.hidden === zoomed) zoomPill.hidden = !zoomed;
      zoomPill.classList.toggle('is-zoomed', zoomed);
      if (zoomed) {
        const label = zoomLabel(factor);
        if (zoomText.textContent !== label) zoomText.textContent = label;
        zoomPill.setAttribute('aria-label', 'Timeline zoom ' + label + '. Reset zoom');
        zoomPill.title = 'Timeline zoom ' + label + ' — click to reset (Ctrl + wheel or pinch to zoom)';
      } else {
        zoomText.textContent = '';
        zoomPill.removeAttribute('title');
      }
    }

    function applyView() {
      clampView();
      syncInputRange();
      renderZoomPill();
      renderFills();
      renderChapters();
      renderLoop();
      scheduleHeatRender();
      if (hoverVisible) setHover(hoverRatio);
    }

    function resetView() {
      const total = duration || mediaDuration(video);
      viewStart = 0;
      viewEnd = total;
      applyView();
    }

    function setZoomWithRatio(factor, anchorTime, anchorRatio) {
      const total = duration || mediaDuration(video);
      if (!(total > 0)) return;
      let wanted = clamp(Number(factor) || 1, 1, ZOOM_MAX_FACTOR);
      if (wanted < 1.04) wanted = 1;
      const span = total / wanted;
      const anchor = clamp(Number(anchorTime) || 0, 0, total);
      const ratio = clamp(Number(anchorRatio) || 0, 0, 1);
      if (wanted <= 1.0001 || span >= total - 0.0001) {
        viewStart = 0;
        viewEnd = total;
        applyView();
        return;
      }
      const nextStart = clamp(anchor - ratio * span, 0, total - span);
      viewStart = nextStart;
      viewEnd = nextStart + span;
      applyView();
    }

    function setZoomFactor(factor, anchorTime) {
      const total = duration || mediaDuration(video);
      if (!(total > 0)) return;
      const anchor = Number.isFinite(anchorTime)
        ? clamp(anchorTime, 0, total)
        : clamp(Number(video.currentTime) || 0, 0, total);
      const currentSpan = viewEnd - viewStart;
      const anchorRatio = currentSpan > 0 ? clamp((anchor - viewStart) / currentSpan, 0, 1) : 0.5;
      setZoomWithRatio(factor, anchor, anchorRatio);
    }

    // Called while playing / after seeks: pan the window when the playhead
    // leaves the visible slice so playback never runs "off screen".
    function ensureTimeInView(time) {
      const total = duration || mediaDuration(video);
      const span = viewEnd - viewStart;
      if (!(total > 0) || !(span > 0) || span >= total - 0.0001) return false;
      const t = clamp(Number(time) || 0, 0, total);
      if (t >= viewStart && t <= viewEnd - Math.min(0.2, span * 0.02)) return false;
      let nextStart;
      if (t > viewEnd) nextStart = t - span * 0.08;
      else nextStart = t - span * 0.5;
      nextStart = clamp(nextStart, 0, total - span);
      viewStart = nextStart;
      viewEnd = nextStart + span;
      applyView();
      return true;
    }

    function bufferedAheadAt(time) {
      let best = 0;
      try {
        const buffered = video.buffered;
        const limit = Math.min(buffered.length, 120);
        const t = Number(time) || 0;
        for (let i = 0; i < limit; i++) {
          const start = buffered.start(i);
          const end = buffered.end(i);
          if (end < t - 0.25) continue;
          const ahead = end - Math.max(t, start);
          if (ahead > best) best = ahead;
        }
      } catch { /* no buffered ranges yet */ }
      return Math.max(0, best);
    }

    // ---- Fills ----
    function replaceSegments(layer, ranges, total, className) {
      const viewSig = Math.round(viewStart * 100) + '-' + Math.round(viewEnd * 100);
      let signature = viewSig + '|';
      for (let i = 0; i < ranges.length; i++) {
        signature += Math.round(ranges[i][0] / total * 10000) + ':' + Math.round(ranges[i][1] / total * 10000) + ';';
      }
      if (layer.dataset.mwpSig === signature) return;
      layer.dataset.mwpSig = signature;
      const fragment = document.createDocumentFragment();
      for (let i = 0; i < ranges.length; i++) {
        const start = clamp(ranges[i][0], 0, total);
        const end = clamp(ranges[i][1], 0, total);
        if (end - start <= 0.01) continue;
        const left = timeToRatio(start) * 100;
        const right = timeToRatio(end) * 100;
        if (right - left <= 0.001) continue;
        const segment = make('span', className);
        segment.style.left = left.toFixed(3) + '%';
        segment.style.width = Math.max(0.35, right - left).toFixed(3) + '%';
        fragment.appendChild(segment);
      }
      layer.textContent = '';
      layer.appendChild(fragment);
    }

    // "10s buffered ahead" / "Fully buffered" for the point the viewer is
    // inspecting (the hovered time, or the playhead when not hovering).
    function updatePreviewBuffer(anchorTime) {
      if (!pvBuffer) return;
      const total = mediaDuration(video);
      if (!total || !pvBuffer) { pvBuffer.hidden = true; pvBuffer.textContent = ''; return; }
      const t = clamp(Number(anchorTime) || 0, 0, total);
      const ahead = bufferedAheadAt(t);
      const remaining = Math.max(0, total - t);
      if (ahead > 0.5 && remaining > 0.5) {
        pvBuffer.hidden = false;
        pvBuffer.textContent = ahead >= remaining - 0.75
          ? 'Fully buffered'
          : formatSpanDuration(ahead) + ' buffered ahead';
      } else {
        pvBuffer.hidden = true;
        pvBuffer.textContent = '';
      }
    }

    function bufferedSpans() {
      const ranges = [];
      try {
        const buffered = video.buffered;
        const limit = Math.min(buffered.length, 60);
        for (let i = 0; i < limit; i++) ranges.push([buffered.start(i), buffered.end(i)]);
      } catch { /* no buffered ranges yet */ }
      return ranges;
    }

    function renderFills() {
      if (destroyed) return;
      const total = mediaDuration(video);
      if (!total) {
        played.style.width = '0%';
        if (watchedLayer.firstChild) { watchedLayer.textContent = ''; watchedLayer.dataset.mwpSig = ''; }
        if (bufferLayer.firstChild) { bufferLayer.textContent = ''; bufferLayer.dataset.mwpSig = ''; }
        if (pvBuffer) { pvBuffer.hidden = true; pvBuffer.textContent = ''; }
        return;
      }
      const time = clamp(Number(video.currentTime) || 0, 0, total);
      played.style.width = (timeToRatio(time) * 100).toFixed(3) + '%';
      replaceSegments(watchedLayer, watched, total, 'mwp-tl__seg mwp-tl__watched');
      replaceSegments(bufferLayer, bufferedSpans(), total, 'mwp-tl__seg mwp-tl__buf');
      updatePreviewBuffer(hoverVisible ? ratioToTime(hoverRatio) : time);
    }

    function scheduleFills() {
      if (destroyed || rafFill) return;
      rafFill = window.requestAnimationFrame(() => {
        rafFill = 0;
        renderFills();
      });
    }

    // ---- Persistence ----
    function persistNow() {
      if (!canPersist || !storageKey) return;
      const total = mediaDuration(video);
      if (total < MIN_DURATION) return;
      const time = clamp(Number(video.currentTime) || 0, 0, total);
      if (time < 1 && watched.length === 0) return;
      const payload = {
        t: Math.round(time * 10) / 10,
        d: Math.round(total * 10) / 10,
        ranges: watched.map(range => [Math.round(range[0] * 10) / 10, Math.round(range[1] * 10) / 10]),
        completed: Boolean(video.ended),
        updated: Date.now(),
      };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
        lastSaveAt = Date.now();
        pruneSaved();
      } catch { /* private mode or quota: play on without saving */ }
    }

    function queueSave(immediate) {
      if (!canPersist || destroyed) return;
      if (immediate) {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        persistNow();
        return;
      }
      if (saveTimer) return;
      const wait = Math.max(0, SAVE_EVERY_MS - (Date.now() - lastSaveAt));
      saveTimer = window.setTimeout(() => {
        saveTimer = 0;
        persistNow();
      }, wait);
    }

    function removeSaved() {
      if (!storageKey) return;
      try { window.localStorage.removeItem(storageKey); } catch { /* nothing to clear */ }
    }

    function addWatched(start, end) {
      if (!duration || !(end > start)) return;
      const next = mergeRanges(watched.concat([[start, end]]), duration);
      watched = next;
    }

    // ---- Resume pill ----
    function showResumePill() {
      if (!resumePill || !resumeLabel) return;
      const text = 'Resume from ' + formatTime(resumeAt);
      resumeLabel.textContent = text;
      resumeGo.setAttribute('aria-label', text);
      resumePill.classList.add('is-visible');
      resumePill.setAttribute('aria-hidden', 'false');
    }

    function hideResumePill() {
      if (!resumePill) return;
      resumePill.classList.remove('is-visible');
      resumePill.setAttribute('aria-hidden', 'true');
    }

    function maybeOfferResume() {
      if (!resumePill || compact || resumeOffered) return;
      const total = mediaDuration(video);
      if (total < MIN_DURATION) return;
      resumeOffered = true;
      if (!saved || saved.completed) return;
      const time = Number(saved.t) || 0;
      if (time < MIN_RESUME || time > total - MIN_REMAINING) return;
      resumeAt = time;
      showResumePill();
    }

    if (resumeGo) {
      listen(resumeGo, 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        const time = resumeAt;
        resumeAt = 0;
        hideResumePill();
        const total = mediaDuration(video);
        if (!(time > 0) || !total) return;
        const target = clamp(time, 0, Math.max(0, total - 0.05));
        try { video.currentTime = target; } catch { return; }
        lastTime = target;
        const playing = video.play();
        if (playing && typeof playing.catch === 'function') playing.catch(() => {});
      });
    }
    if (resumeClose) {
      listen(resumeClose, 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        const wasPlaying = !video.paused;
        resumeAt = 0;
        hideResumePill();
        watched = [];
        lastTime = wasPlaying ? (Number(video.currentTime) || 0) : null;
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        removeSaved();
        scheduleFills();
      });
    }

    // ---- Server storyboards ----
    function storyNameFor(source) {
      const explicit = video && video.getAttribute ? (video.getAttribute('data-mwp-file') || '').trim() : '';
      if (explicit) return explicit;
      if (!source) return '';
      try {
        const url = new URL(source, location.href);
        const match = /^\/(?:files|i)\/([^/]+)$/.exec(url.pathname);
        return match ? decodeURIComponent(match[1]) : '';
      } catch { return ''; }
    }

    function storyboardReady() {
      return storyboard.state === 'ready' && Boolean(pvCtx && storyboard.meta);
    }

    function resetStoryboard() {
      if (storyboard.timer) { clearTimeout(storyboard.timer); storyboard.timer = 0; }
      if (storyboard.slowTimer) { clearTimeout(storyboard.slowTimer); storyboard.slowTimer = 0; }
      storyboard = {
        key: '', state: 'idle', meta: null, attempts: 0,
        timer: 0, slowTimer: 0, slow: false, slowPoll: false,
      };
      sheetWaitUrl = '';
      setStoryboardState('idle');
    }

    function setStoryboardState(state) {
      try { progress.dataset.mwpStoryboard = state; } catch { /* dataset unavailable */ }
    }

    function failStoryboard() {
      if (storyboard.timer) { clearTimeout(storyboard.timer); storyboard.timer = 0; }
      if (storyboard.slowTimer) { clearTimeout(storyboard.slowTimer); storyboard.slowTimer = 0; }
      clearCachedStoryboardMeta(storyboard.key);
      storyboard.state = 'failed';
      setStoryboardState('failed');
      if (hoverVisible && desired) refreshPreview();
    }

    function sheetUrlFor(meta, sheetIndex) {
      const list = Array.isArray(meta && meta.sheets) && meta.sheets.length
        ? meta.sheets
        : (meta && meta.sheet ? [meta.sheet] : []);
      if (!list.length) return '';
      return list[clamp(Number(sheetIndex) || 0, 0, list.length - 1)];
    }

    // Which 5x5 sheet, and which tile inside it, a hover time lands on.
    function storyboardTileAt(meta, time) {
      const total = mediaDuration(video) || Number(meta.duration) || 0;
      const cols = Math.max(1, Number(meta.cols) || 5);
      const rows = Math.max(1, Number(meta.rows) || 5);
      const perSheet = Math.max(1, cols * rows);
      const count = Math.max(1, Number(meta.count) || perSheet);
      const ratio = total > 0 ? clamp(time / total, 0, 0.999999) : 0;
      const index = clamp(Math.floor(ratio * count), 0, count - 1);
      const sheetIndex = Math.floor(index / perSheet);
      const local = index % perSheet;
      return {
        cols,
        sheetIndex,
        col: local % cols,
        row: Math.floor(local / cols),
        url: sheetUrlFor(meta, sheetIndex),
      };
    }

    function adoptStoryboardMeta(data, fromCache) {
      if (destroyed || !data || storyboard.key !== data.name) return;
      if (storyboard.timer) { clearTimeout(storyboard.timer); storyboard.timer = 0; }
      if (storyboard.slowTimer) { clearTimeout(storyboard.slowTimer); storyboard.slowTimer = 0; }
      storyboard.meta = data;
      storyboard.state = 'ready';
      setStoryboardState('ready');
      // Warm the sheet under the playhead first (that is where the first hover
      // usually lands), then sheet 0, all at high/low priority respectively.
      const at = storyboardTileAt(data, Number(video.currentTime) || 0);
      const entry = loadSheetImage(at.url, { high: true });
      if (!entry) { failStoryboard(); return; }
      const sheetList = Array.isArray(data.sheets) && data.sheets.length ? data.sheets : [data.sheet];
      entry.ready.then(ok => {
        if (destroyed || storyboard.meta !== data) return;
        if (!ok) {
          // A remembered URL pointed at a sheet that is gone (file deleted or
          // regenerated). Drop the cached meta; the meta request in flight (or
          // the next one) settles the state either way.
          if (fromCache) { clearCachedStoryboardMeta(data.name); return; }
          failStoryboard();
          return;
        }
        writeCachedStoryboardMeta(data.name, data);
        const firstUrl = sheetUrlFor(data, 0);
        if (firstUrl && firstUrl !== at.url) prefetchSheetUrl(firstUrl);
        if (sheetList.length === 2) {
          const secondUrl = sheetUrlFor(data, 1);
          if (secondUrl !== at.url && secondUrl !== firstUrl) prefetchSheetUrl(secondUrl);
        }
        if (hoverVisible && desired) refreshPreview();
      });
    }

    function fetchStoryboard() {
      const name = storyboard.key;
      if (!name || destroyed) return;
      fetch('/api/storyboard/' + encodeURIComponent(name), { credentials: 'same-origin' })
        .then(res => {
          if (res.status === 200) return res.json();
          if (res.status === 202) return { ready: false, status: 'pending' };
          return { ready: false, status: 'unavailable' };
        })
        .then(data => {
          if (destroyed || storyboard.key !== name) return;
          if (data && data.ready && (data.sheets || data.sheet)) {
            if (!Array.isArray(data.sheets) || !data.sheets.length) data.sheets = [data.sheet];
            adoptStoryboardMeta(data, false);
            return;
          }
          if (data && data.status === 'pending' && storyboard.attempts < STORYBOARD_MAX_ATTEMPTS) {
            const fast = hoverVisible && storyboard.attempts < STORYBOARD_POLL_FAST_ATTEMPTS;
            storyboard.attempts += 1;
            storyboard.slowPoll = !fast;
            storyboard.timer = window.setTimeout(fetchStoryboard, fast ? STORYBOARD_POLL_FAST_MS : STORYBOARD_POLL_SLOW_MS);
            return;
          }
          failStoryboard();
        })
        .catch(() => {
          if (destroyed || storyboard.key !== name) return;
          if (storyboard.attempts < 3) {
            storyboard.attempts += 1;
            storyboard.timer = window.setTimeout(fetchStoryboard, 2000);
            return;
          }
          failStoryboard();
        });
    }

    function requestStoryboard() {
      if (destroyed) return;
      const name = storyNameFor(previewSource || activeSource(video));
      if (!name) return;
      requestHeatmap(name);
      if (storyboard.key === name && storyboard.state !== 'idle') return;
      resetStoryboard();
      storyboard.key = name;
      storyboard.state = 'loading';
      setStoryboardState('loading');
      // Repeat visit: the remembered meta carries immutable sheet URLs, so the
      // preview can paint straight from the image cache while the server only
      // confirms in the background (one tiny JSON reply).
      const cached = readCachedStoryboardMeta(name);
      if (cached) adoptStoryboardMeta(cached, true);
      fetchStoryboard();
    }

    function drawStoryboardFrame(time) {
      if (!storyboardReady()) return false;
      try {
        const meta = storyboard.meta;
        if (!meta || !meta.count || !meta.cols || !meta.tileW) return false;
        const tile = storyboardTileAt(meta, time);
        const entry = loadSheetImage(tile.url, { high: true });
        if (!entry) return false;
        const image = entry.image;
        if (!image.complete || !image.naturalWidth) {
          // The 5x5 sheet for this part of the timeline is still downloading:
          // keep the loading state, then redraw once it arrives.
          if (sheetWaitUrl !== tile.url) {
            sheetWaitUrl = tile.url;
            entry.ready.then(ok => {
              sheetWaitUrl = '';
              if (!destroyed && ok && hoverVisible && desired) refreshPreview();
            });
          }
          return false;
        }
        pvCtx.clearRect(0, 0, PREVIEW_W, PREVIEW_H);
        pvCtx.drawImage(
          image,
          tile.col * meta.tileW,
          tile.row * meta.tileH,
          meta.tileW,
          meta.tileH,
          0, 0, PREVIEW_W, PREVIEW_H
        );
        preview.classList.remove('is-loading');
        preview.classList.remove('is-bare');
        // Warm the neighbouring 5x5 sheets while the pointer is already here.
        const sheets = Array.isArray(meta.sheets) && meta.sheets.length ? meta.sheets : [];
        if (tile.sheetIndex + 1 < sheets.length) prefetchSheetUrl(sheets[tile.sheetIndex + 1]);
        if (tile.sheetIndex - 1 >= 0) prefetchSheetUrl(sheets[tile.sheetIndex - 1]);
        return true;
      } catch {
        // A corrupted sheet must not wedge the preview in "loading" forever.
        failStoryboard();
        return false;
      }
    }

    // ---- "Most replayed" heat map ----
    // The mountain above the timeline, like YouTube's most-replayed graph. The
    // server aggregates anonymous watch density (seconds watched per bucket,
    // plus a rewind bonus) over every viewer; this viewer's own contribution
    // shows up immediately and is reported back in small batches.
    const HEAT_BUCKETS = 100;
    const HEAT_FLUSH_WEIGHT = 20;   // flush after this much new watch weight
    const HEAT_FLUSH_MS = 20000;    // ...or at least this often while watching
    const HEAT_REWIND_BONUS = 4;    // seconds-equivalent for a backward seek
    const HEAT_MIN_SHOW = 6;        // hide the curve until it has some weight
    let heatAggregate = null;       // normalised 0..1 curve from the server
    let heatAggregateTotal = 0;
    let heatLocal = new Array(HEAT_BUCKETS).fill(0);
    let heatDelta = new Array(HEAT_BUCKETS).fill(0);
    let heatPending = 0;
    let heatFlushTimer = 0;
    let heatFetchName = '';
    let heatOwnerName = '';
    let heatOwnerDuration = 0;
    let heatLastPlay = null;
    let heatSeekFrom = null;
    let heatPeakRatio = 0;
    let heatPeakTime = -1;
    let heatRenderQueued = false;
    let heatShown = false;

    function heatName() {
      return storyNameFor(previewSource || activeSource(video));
    }

    function resetHeatState() {
      heatAggregate = null;
      heatAggregateTotal = 0;
      heatLocal = new Array(HEAT_BUCKETS).fill(0);
      heatDelta = new Array(HEAT_BUCKETS).fill(0);
      heatPending = 0;
      heatLastPlay = null;
      heatSeekFrom = null;
      heatPeakRatio = 0;
      heatPeakTime = -1;
      setHeatVisible(false);
    }

    function setHeatVisible(visible) {
      if (heatShown === visible) return;
      heatShown = visible;
      progress.classList.toggle('has-heat', visible);
      if (!visible) heatTag.classList.remove('is-visible');
    }

    function heatAdd(index, weight) {
      if (destroyed || !(weight > 0)) return;
      if (index < 0 || index >= HEAT_BUCKETS) return;
      heatLocal[index] += weight;
      heatDelta[index] += weight;
      heatPending += weight;
      if (!heatFlushTimer) {
        heatFlushTimer = window.setTimeout(() => { heatFlushTimer = 0; flushHeat(false); }, HEAT_FLUSH_MS);
      }
      if (heatPending >= HEAT_FLUSH_WEIGHT) flushHeat(false);
      scheduleHeatRender();
    }

    function flushHeat(useBeacon) {
      if (heatFlushTimer) { clearTimeout(heatFlushTimer); heatFlushTimer = 0; }
      const name = heatOwnerName || heatName();
      const total = heatOwnerDuration || duration || mediaDuration(video);
      if (!name || !(total > 0)) { heatPending = 0; return; }
      const buckets = [];
      for (let i = 0; i < HEAT_BUCKETS; i++) {
        const value = heatDelta[i];
        if (value >= 0.5) buckets.push([i, Math.round(Math.min(120, value) * 10) / 10]);
      }
      if (!buckets.length) { heatPending = 0; return; }
      heatDelta = new Array(HEAT_BUCKETS).fill(0);
      heatPending = 0;
      const payload = JSON.stringify({ duration: Math.round(total * 100) / 100, buckets });
      const url = '/api/heatmap/' + encodeURIComponent(name);
      try {
        if (useBeacon && typeof navigator.sendBeacon === 'function') {
          const blob = new Blob([payload], { type: 'application/json' });
          if (navigator.sendBeacon(url, blob)) return;
        }
      } catch { /* fall back to fetch */ }
      try {
        fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        }).catch(() => {});
      } catch { /* best effort */ }
    }

    function requestHeatmap(name) {
      const key = name || heatName();
      if (!key || destroyed || heatFetchName === key) return;
      heatFetchName = key;
      heatOwnerName = key;
      fetch('/api/heatmap/' + encodeURIComponent(key), { credentials: 'same-origin' })
        .then(res => (res.ok ? res.json() : null))
        .then(data => {
          if (destroyed || !data || !data.ok || heatFetchName !== key) return;
          if (data.ready && Array.isArray(data.buckets)) {
            heatAggregate = data.buckets.map(value => Math.max(0, Number(value) || 0));
            heatAggregateTotal = Number(data.total) || 0;
          }
          scheduleHeatRender();
        })
        .catch(() => { /* the mountain stays local until a later visit */ });
    }

    function scheduleHeatRender() {
      if (destroyed || heatRenderQueued) return;
      heatRenderQueued = true;
      const run = () => {
        heatRenderQueued = false;
        renderHeat();
      };
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
      else window.setTimeout(run, 32);
    }

    // Bucket weights for drawing: the aggregate curve plus this viewer's own
    // contribution, scaled so a single viewer on a fresh file still gets a
    // visible mountain.
    function heatValues() {
      let localMax = 0;
      let localTotal = 0;
      for (let i = 0; i < HEAT_BUCKETS; i++) {
        if (heatLocal[i] > localMax) localMax = heatLocal[i];
        localTotal += heatLocal[i];
      }
      const hasAggregate = Boolean(heatAggregate) && heatAggregateTotal > 0;
      if (!hasAggregate && localTotal < HEAT_MIN_SHOW) return null;
      const values = new Array(HEAT_BUCKETS);
      let peak = 0;
      let peakIndex = -1;
      for (let i = 0; i < HEAT_BUCKETS; i++) {
        const agg = hasAggregate ? Math.max(0, Number(heatAggregate[i]) || 0) : 0;
        const own = localMax > 0 ? heatLocal[i] / localMax : 0;
        const value = agg + own * (hasAggregate ? 0.65 : 1);
        values[i] = value;
        if (value > peak) { peak = value; peakIndex = i; }
      }
      if (!(peak > 0)) return null;
      return { values, peak, peakIndex };
    }

    function heatSample(values, time, total) {
      const pos = clamp(time / total, 0, 0.999999) * HEAT_BUCKETS - 0.5;
      const lo = Math.floor(pos);
      const frac = pos - lo;
      const a = values[clamp(lo, 0, HEAT_BUCKETS - 1)] || 0;
      const b = values[clamp(lo + 1, 0, HEAT_BUCKETS - 1)] || 0;
      return a + (b - a) * frac;
    }

    function renderHeat() {
      if (destroyed) return;
      const total = duration || mediaDuration(video);
      const width = heatCanvas.clientWidth;
      if (!(total > 0) || !width) { setHeatVisible(false); return; }
      const curve = heatValues();
      if (!curve) { setHeatVisible(false); return; }
      // Smooth the 100 buckets so the silhouette reads as a mountain rather
      // than a bar chart, then normalise to the peak.
      const smooth = new Array(HEAT_BUCKETS);
      for (let i = 0; i < HEAT_BUCKETS; i++) {
        const a = curve.values[Math.max(0, i - 1)] || 0;
        const b = curve.values[i] || 0;
        const c = curve.values[Math.min(HEAT_BUCKETS - 1, i + 1)] || 0;
        smooth[i] = (a + 2 * b + c) / 4;
      }
      const height = Math.max(8, heatCanvas.clientHeight || 15);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);
      if (heatCanvas.width !== pixelWidth || heatCanvas.height !== pixelHeight) {
        heatCanvas.width = pixelWidth;
        heatCanvas.height = pixelHeight;
      }
      const ctx = heatCanvas.getContext('2d');
      if (!ctx) { setHeatVisible(false); return; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const viewA = viewEnd > viewStart ? viewStart : 0;
      const viewB = viewEnd > viewStart ? viewEnd : total;
      const step = Math.max(2, Math.round(width / 180));
      const points = [];
      for (let x = 0; x <= width; x += step) {
        const time = viewA + (x / width) * (viewB - viewA);
        const ratio = clamp(heatSample(smooth, time, total) / curve.peak, 0, 1);
        const y = height - 1 - Math.pow(ratio, 0.85) * (height - 3);
        points.push([x, y]);
      }
      ctx.beginPath();
      ctx.moveTo(0, height);
      for (let i = 0; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1]);
      ctx.lineTo(width, height);
      ctx.closePath();
      const gradient = ctx.createLinearGradient(0, 0, 0, height);
      gradient.addColorStop(0, 'rgba(243, 166, 211, 0.92)');
      gradient.addColorStop(1, 'rgba(243, 166, 211, 0.16)');
      ctx.fillStyle = gradient;
      ctx.fill();
      ctx.beginPath();
      for (let i = 0; i < points.length; i++) {
        if (i === 0) ctx.moveTo(points[i][0], points[i][1]);
        else ctx.lineTo(points[i][0], points[i][1]);
      }
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = 'rgba(255, 230, 245, 0.9)';
      ctx.stroke();
      heatPeakTime = ((curve.peakIndex + 0.5) / HEAT_BUCKETS) * total;
      heatPeakRatio = timeToRatio(heatPeakTime);
      heatTag.style.left = (clamp(heatPeakRatio, 0, 1) * 100).toFixed(2) + '%';
      setHeatVisible(true);
      updateHeatTag(hoverVisible ? hoverRatio : null);
    }

    function updateHeatTag(ratio) {
      if (!heatShown || heatPeakTime < 0 || ratio === null || !Number.isFinite(ratio)) {
        heatTag.classList.remove('is-visible');
        return;
      }
      // Like YouTube, the "Most replayed" pill appears while the pointer is
      // near the peak (timeline space, so a zoomed view works too).
      const near = Math.abs(ratio - heatPeakRatio) <= 0.045;
      if (near) heatTag.hidden = false;
      heatTag.classList.toggle('is-visible', near);
    }

    // ---- Preview capture queue ----
    function previewsAllowed() {
      if (previewsDisabled || !pvCtx || destroyed) return false;
      if (!duration || duration <= 0) return false;
      if (!video.videoWidth && !storyboardReady()) return false;
      const connection = navigator.connection || {};
      if (connection.saveData) return false;
      const type = String(connection.effectiveType || '');
      if (type === 'slow-2g' || type === '2g') return false;
      return true;
    }

    function bucketFor(time) {
      const step = duration > 1800 ? 3 : duration > 600 ? 2 : 1;
      const maxTime = Math.max(0, duration - 0.05);
      const index = Math.floor(clamp(time, 0, maxTime) / step);
      return {
        key: step + ':' + index,
        time: clamp(index * step + Math.min(step / 2, 0.5), 0, maxTime),
      };
    }

    function clearProbe() {
      if (!probe) return;
      try {
        probe.pause();
        probe.removeAttribute('src');
        probe.load();
      } catch { /* already empty */ }
      probeUrl = '';
    }

    function resetPreviewSource(source) {
      // Report the outgoing video's watch heat before wiping its state.
      flushHeat(true);
      previewSource = source || '';
      generation++;
      previewCache.clear();
      desired = null;
      previewsDisabled = false;
      if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
      if (activeRequest) activeRequest.cancelled = true;
      if (activeStage !== 'capture') { activeRequest = null; activeStage = ''; }
      clearProbe();
      if (pvCtx) {
        try { pvCtx.clearRect(0, 0, PREVIEW_W, PREVIEW_H); } catch { /* noop */ }
      }
      preview.classList.remove('is-loading', 'is-bare');
      resetStoryboard();
      resetHeatState();
      heatFetchName = '';
      heatOwnerName = '';
      heatOwnerDuration = 0;
    }

    function syncPreviewSource() {
      const source = activeSource(video);
      if (!source || source === previewSource) return false;
      resetPreviewSource(source);
      // Standalone players warm the sheet before the first hover; album cards
      // wait for hover so a page of cards does not render every storyboard.
      if (canPersist || hoverVisible) requestStoryboard();
      return true;
    }

    function ensureProbe(source) {
      if (!probe) {
        probe = document.createElement('video');
        probe.className = 'mwp-tl__probe';
        probe.muted = true;
        probe.defaultMuted = true;
        probe.playsInline = true;
        probe.preload = 'auto';
        probe.tabIndex = -1;
        probe.setAttribute('muted', '');
        probe.setAttribute('playsinline', '');
        probe.setAttribute('aria-hidden', 'true');
        (document.body || document.documentElement).appendChild(probe);
        probeUrl = '';
      }
      if (probeUrl !== source) {
        probeUrl = source;
        probe.src = source;
        try { probe.load(); } catch { /* source will load on play/seek */ }
      }
      return probe;
    }

    function probeWait(media, events, timeout, request) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const aborted = () => request.cancelled || request.token !== generation;
        function finish(error) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          events.forEach(name => media.removeEventListener(name, onReady));
          media.removeEventListener('error', onError);
          if (error) reject(error); else resolve();
        }
        function onReady() { finish(null); }
        function onError() { finish(new Error('preview media error')); }
        const timer = setTimeout(() => finish(new Error('preview timeout')), timeout);
        const poll = setInterval(() => {
          if (aborted()) finish(new Error('preview aborted'));
        }, 40);
        events.forEach(name => media.addEventListener(name, onReady));
        media.addEventListener('error', onError);
        if (aborted()) finish(new Error('preview aborted'));
      });
    }

    function waitForFrame(media, request) {
      return new Promise(resolve => {
        let settled = false;
        const aborted = () => request.cancelled || request.token !== generation;
        function done() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
        const timer = setTimeout(done, 300);
        const poll = setInterval(() => {
          if (aborted()) done();
        }, 40);
        if (aborted()) { done(); return; }
        try {
          if (typeof media.requestVideoFrameCallback === 'function') {
            media.requestVideoFrameCallback(done);
          } else {
            done();
          }
        } catch { done(); }
      });
    }

    async function capturePreview(request) {
      const aborted = () => request.cancelled || request.token !== generation;
      if (aborted()) throw new Error('preview aborted');
      const media = ensureProbe(request.source);

      if (media.readyState < 1) {
        await probeWait(media, ['loadedmetadata', 'loadeddata', 'canplay'], 8000, request);
      }
      if (aborted()) throw new Error('preview aborted');
      if (media.error) throw new Error('preview media error');

      const mediaDurationValue = mediaDuration(media) || duration;
      const maxTime = Math.max(0, mediaDurationValue - 0.06);
      const target = clamp(request.time, 0, maxTime);
      if (Math.abs((Number(media.currentTime) || 0) - target) > 0.04) {
        const seeked = probeWait(media, ['seeked'], 6000, request);
        try { media.currentTime = target; } catch (error) { throw error; }
        await seeked;
      }
      if (aborted()) throw new Error('preview aborted');
      if (media.readyState < 2) {
        await probeWait(media, ['loadeddata', 'canplay', 'canplaythrough'], 5000, request);
      }
      if (aborted()) throw new Error('preview aborted');
      await waitForFrame(media, request);
      if (aborted()) throw new Error('preview aborted');
      if (!media.videoWidth || !media.videoHeight) throw new Error('preview has no frame');

      const canvas = document.createElement('canvas');
      canvas.width = PREVIEW_W;
      canvas.height = PREVIEW_H;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('preview canvas unavailable');
      // Cover-crop the frame into the 16:9 card so portrait and ultrawide
      // videos stay recognisable instead of stretching.
      const sourceRatio = media.videoWidth / media.videoHeight;
      const targetRatio = PREVIEW_W / PREVIEW_H;
      let sx = 0;
      let sy = 0;
      let sw = media.videoWidth;
      let sh = media.videoHeight;
      if (sourceRatio > targetRatio) {
        sw = media.videoHeight * targetRatio;
        sx = (media.videoWidth - sw) / 2;
      } else if (sourceRatio < targetRatio) {
        sh = media.videoWidth / targetRatio;
        sy = (media.videoHeight - sh) / 2;
      }
      ctx.drawImage(media, sx, sy, sw, sh, 0, 0, PREVIEW_W, PREVIEW_H);
      return canvas;
    }

    function drawCachedFrame(canvas) {
      try {
        pvCtx.clearRect(0, 0, PREVIEW_W, PREVIEW_H);
        pvCtx.drawImage(canvas, 0, 0, PREVIEW_W, PREVIEW_H);
        preview.classList.remove('is-loading');
        preview.classList.remove('is-bare');
        return true;
      } catch {
        previewsDisabled = true;
        desired = null;
        preview.classList.remove('is-loading');
        preview.classList.add('is-bare');
        return false;
      }
    }

    function rememberCanvas(key, canvas) {
      if (!key || !canvas) return;
      previewCache.delete(key);
      previewCache.set(key, canvas);
      while (previewCache.size > MAX_PREVIEWS) {
        const oldest = previewCache.keys().next().value;
        previewCache.delete(oldest);
      }
    }

    function refreshPreview() {
      if (!hoverVisible) return;
      if (!desired || !desired.allowed) {
        if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
        if (activeRequest) activeRequest.cancelled = true;
        if (activeStage !== 'capture') { activeRequest = null; activeStage = ''; }
        preview.classList.remove('is-loading');
        preview.classList.add('is-bare');
        return;
      }
      // Instant path: the pre-rendered 5x5 sheet is already in memory.
      if (storyboardReady()) {
        if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
        if (activeRequest) {
          activeRequest.cancelled = true;
          if (activeStage !== 'capture') { activeRequest = null; activeStage = ''; }
        }
        if (drawStoryboardFrame(hoverTime || desired.time)) return;
        // Still readable while its 5x5 sheet image downloads: hold the shimmer
        // rather than falling through to the slow probe capture.
        if (storyboardReady()) {
          preview.classList.add('is-loading');
          preview.classList.remove('is-bare');
          return;
        }
      }
      const cached = previewCache.get(desired.key);
      if (cached) {
        if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
        if (activeRequest && activeRequest.key !== desired.key) activeRequest.cancelled = true;
        drawCachedFrame(cached);
        return;
      }
      if (storyboard.state === 'idle') requestStoryboard();
      // While the sheet is being rendered, hold the shimmer for a moment; only
      // fall back to the slow probe capture if the storyboard does not arrive.
      if (storyboard.state === 'loading' && !storyboard.slow) {
        preview.classList.add('is-loading');
        preview.classList.remove('is-bare');
        // Hovering is the moment the sheet matters: if the next poll is on the
        // slow (not-hovering) backoff, pull it forward so a sheet that just
        // finished rendering is picked up within ~200 ms.
        if (storyboard.timer && storyboard.slowPoll) {
          clearTimeout(storyboard.timer);
          storyboard.slowPoll = false;
          storyboard.timer = window.setTimeout(fetchStoryboard, STORYBOARD_POLL_FAST_MS);
        }
        if (!storyboard.slowTimer) {
          storyboard.slowTimer = window.setTimeout(() => {
            storyboard.slowTimer = 0;
            storyboard.slow = true;
            if (hoverVisible && desired) refreshPreview();
          }, STORYBOARD_SLOW_MS);
        }
        return;
      }
      preview.classList.add('is-loading');
      preview.classList.remove('is-bare');
      schedulePreview();
    }

    function schedulePreview() {
      if (captureTimer || destroyed) return;
      captureTimer = window.setTimeout(() => {
        captureTimer = 0;
        pumpPreview();
      }, PREVIEW_DEBOUNCE_MS);
    }

    // Pump the single capture slot toward whatever bucket is hovered now.
    function pumpPreview() {
      if (destroyed || !hoverVisible || !desired || !desired.allowed) return;
      if (storyboardReady()) return;
      const key = desired.key;
      const cached = previewCache.get(key);
      if (cached) {
        drawCachedFrame(cached);
        return;
      }
      preview.classList.add('is-loading');
      preview.classList.remove('is-bare');
      if (activeRequest) {
        if (activeRequest.key === key && activeStage !== '') return;
        activeRequest.cancelled = true;
        if (activeStage === 'capture') return; // its settle handler pumps again
        activeRequest = null;
        activeStage = '';
      }
      startPreviewRequest(key);
    }

    function startPreviewRequest(key) {
      const request = {
        key,
        time: desired.time,
        source: previewSource,
        token: generation,
        cancelled: false,
      };
      activeRequest = request;
      activeStage = 'lookup';
      readStoredPreview(request.source, key).then(stored => {
        if (activeRequest !== request) return;
        if (request.cancelled || request.token !== generation) {
          activeRequest = null;
          activeStage = '';
          pumpPreview();
          return;
        }
        if (stored) {
          activeRequest = null;
          activeStage = '';
          rememberCanvas(key, stored);
          if (hoverVisible && desired && desired.key === key) drawCachedFrame(stored);
          else pumpPreview();
          return;
        }
        activeStage = 'capture';
        return capturePreview(request).then(canvas => {
          if (activeRequest !== request) return;
          activeRequest = null;
          activeStage = '';
          if (request.cancelled || request.token !== generation) { pumpPreview(); return; }
          rememberCanvas(key, canvas);
          if (desired && desired.key === key) writeStoredPreview(request.source, key, canvas);
          if (hoverVisible && desired && desired.key === key) drawCachedFrame(canvas);
          else pumpPreview();
        }).catch(() => {
          if (activeRequest !== request) return;
          activeRequest = null;
          activeStage = '';
          if (request.cancelled || request.token !== generation) { pumpPreview(); return; }
          previewsDisabled = true;
          desired = null;
          if (hoverVisible) {
            preview.classList.remove('is-loading');
            preview.classList.add('is-bare');
          }
        });
      }).catch(() => {
        if (activeRequest !== request) return;
        activeRequest = null;
        activeStage = '';
        pumpPreview();
      });
    }

    // ---- Hover card ----
    function ptrOnLoopHandle(target) {
      return Boolean(target && target.closest
        && target.closest('.mwp-tl__loop-handle, .mwp-tl__loop-hit'));
    }

    function hideHover() {
      if (!hoverVisible && !desired) return;
      hoverVisible = false;
      desired = null;
      if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
      if (activeRequest) {
        activeRequest.cancelled = true;
        if (activeStage !== 'capture') { activeRequest = null; activeStage = ''; }
      }
      progress.classList.remove('is-hovering');
      preview.classList.remove('is-visible');
      updateHeatTag(null);
    }

    function positionPreview(ratio) {
      const rect = progress.getBoundingClientRect();
      const width = rect.width;
      if (!width) return;
      const cardWidth = preview.offsetWidth || 176;
      const half = cardWidth / 2;
      const x = clamp(ratio, 0, 1) * width;
      // Keep the whole card on the rail where there is room; on very narrow
      // players center it instead of pushing it off one side.
      const center = width >= cardWidth + 8
        ? clamp(x, half + 4, width - half - 4)
        : width / 2;
      preview.style.left = center.toFixed(1) + 'px';
    }

    function setHover(ratio) {
      if (destroyed) return;
      const total = mediaDuration(video);
      if (!total) { hideHover(); return; }
      ratio = clamp(Number(ratio) || 0, 0, 1);
      hoverRatio = ratio;
      hoverVisible = true;
      pointerInside = true;
      progress.classList.add('is-hovering');
      hoverMarker.style.left = (ratio * 100).toFixed(3) + '%';

      const time = ratioToTime(ratio);
      hoverTime = time;
      pvTime.textContent = formatTime(time);
      updatePreviewBuffer(time);

      const delta = time - (Number(video.currentTime) || 0);
      if (Math.abs(delta) >= 1) {
        pvDelta.hidden = false;
        pvDelta.textContent = (delta > 0 ? '+' : '\u2212') + formatTime(Math.abs(delta));
      } else {
        pvDelta.hidden = true;
        pvDelta.textContent = '';
      }

      const chapter = chapterAt(time);
      if (chapter && chapter.title) {
        pvChapter.hidden = false;
        pvChapter.textContent = chapter.title;
      } else {
        pvChapter.hidden = true;
        pvChapter.textContent = '';
      }

      preview.classList.add('is-visible');
      syncPreviewSource();
      requestStoryboard();

      if (previewsAllowed()) {
        const bucket = bucketFor(time);
        desired = { key: bucket.key, time: bucket.time, allowed: true };
      } else {
        desired = { key: '', time: 0, allowed: false };
      }
      refreshPreview();
      positionPreview(ratio);
      updateHeatTag(ratio);
    }

    function hoverFromClientX(clientX) {
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      setHover((clientX - rect.left) / rect.width);
    }

    function onPointerEnter() {
      pointerInside = true;
    }

    function onPointerMove(event) {
      pointerInside = true;
      if (event.pointerType === 'touch' && !scrubbing) return;
      if (loopDragging || loopBandDrag || pinch) return;
      if (event.target && event.target.closest && event.target.closest('.mwp-tl__zoom')) {
        hideHover();
        return;
      }
      if (ptrOnLoopHandle(event.target)) { hideHover(); return; }
      if (typeof event.clientX !== 'number') return;
      hoverFromClientX(event.clientX);
    }

    function onPointerDown(event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.target && event.target.closest && event.target.closest('.mwp-tl__zoom')) return;
      scrubbing = true;
      pointerInside = true;
      progress.classList.add('is-scrubbing');
      if (typeof event.clientX === 'number') { try { hoverFromClientX(event.clientX); } catch { /* noop */ } }
    }

    function onPointerLeave() {
      pointerInside = false;
      if (!scrubbing) hideHover();
    }

    function endScrub(event) {
      if (!scrubbing) return;
      scrubbing = false;
      progress.classList.remove('is-scrubbing');
      if (!pointerInside || (event && event.pointerType === 'touch')) {
        hideHover();
      } else if (event && typeof event.clientX === 'number' && event.clientX > 0) {
        hoverFromClientX(event.clientX);
      }
    }

    // ---- Chapters ----
    function chapterAt(time) {
      let match = null;
      for (let i = 0; i < chapters.length; i++) {
        if (chapters[i].start <= time + 0.001) match = chapters[i];
        else break;
      }
      return match;
    }

    function renderChapters() {
      const total = mediaDuration(video);
      const list = total > 0 ? chapters.filter(chapter => chapter.start <= total + 0.05) : [];
      let signature = total > 0
        ? total.toFixed(2) + '|' + Math.round(viewStart * 100) + '-' + Math.round(viewEnd * 100) + '|'
        : '0|';
      for (let i = 0; i < list.length; i++) signature += list[i].start + ':' + list[i].title + '|';
      if (signature === chapterSignature) return;
      chapterSignature = signature;
      chaptersBox.textContent = '';
      if (!list.length) {
        chaptersBox.hidden = true;
        return;
      }
      chaptersBox.hidden = false;
      const fragment = document.createDocumentFragment();
      list.forEach((chapter, index) => {
        const button = make('button', 'mwp-tl__chapter');
        button.type = 'button';
        const chapterRatio = timeToRatio(chapter.start);
        const inView = chapter.start >= viewStart - 0.01 && chapter.start <= viewEnd + 0.01;
        button.style.left = (chapterRatio * 100).toFixed(3) + '%';
        button.hidden = !inView || (chapter.start > 0 && chapterRatio <= 0.001);
        button.dataset.start = String(chapter.start);
        const label = chapter.title || ('Chapter ' + (index + 1));
        button.setAttribute('aria-label', label + ' at ' + formatTime(chapter.start));
        button.addEventListener('pointerdown', event => event.stopPropagation());
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          const wanted = Number(button.dataset.start);
          if (!Number.isFinite(wanted)) return;
          // Choosing a chapter is choosing where to be; drop the old resume offer.
          resumeAt = 0;
          hideResumePill();
          seekTo(wanted);
        });
        fragment.appendChild(button);
      });
      chaptersBox.appendChild(fragment);
    }

    loadChapters(video, list => {
      if (destroyed) return;
      chapters = list;
      chapterSignature = '';
      renderChapters();
    });

    // ---- Seeking ----
    function seekTo(seconds) {
      const total = mediaDuration(video);
      if (!total) return;
      const target = clamp(Number(seconds) || 0, 0, Math.max(0, total - 0.05));
      try { video.currentTime = target; } catch { return; }
      lastTime = null;
      scheduleFills();
    }

    function seekBy(delta) {
      const total = mediaDuration(video);
      if (!total) return;
      seekTo((Number(video.currentTime) || 0) + delta);
    }

    function seekFrame(direction) {
      if (!video.paused) return;
      seekBy(direction / 30);
    }

    // ---- A-B loop region ----
    function stopLoopTicker() {
      if (rafLoop) { window.cancelAnimationFrame(rafLoop); rafLoop = 0; }
    }

    function startLoopTicker() {
      if (rafLoop || destroyed || !loop || video.paused) return;
      const tick = () => {
        rafLoop = 0;
        if (destroyed || !loop || video.paused) return;
        loopWrapIfNeeded();
        if (!destroyed && loop && !video.paused) {
          rafLoop = window.requestAnimationFrame(tick);
        }
      };
      rafLoop = window.requestAnimationFrame(tick);
    }

    // Called on every animation frame while playing, and from timeupdate as
    // a fallback when the tab is in the background (rAF is throttled there).
    function loopWrapIfNeeded() {
      if (!loop || destroyed) return false;
      const total = mediaDuration(video);
      if (!total) return false;
      const start = clamp(loop.start, 0, total);
      const end = clamp(loop.end, 0, total);
      const time = Number(video.currentTime) || 0;
      const paused = video.paused && !video.ended;
      if (!video.ended && (paused || time < end - 0.01)) return false;
      const target = clamp(start, 0, Math.max(0, total - 0.05));
      try { video.currentTime = target; } catch { return false; }
      lastTime = null;
      return true;
    }

    function hideLoopTip() {
      loopTipFor = null;
      if (!loopTip) return;
      loopTip.hidden = true;
      loopTip.classList.remove('is-visible');
    }

    function updateLoopTip() {
      if (!loopTip || !loopTipFor) return;
      const which = loopTipFor;
      let time = null;
      if (which === 'start') time = loop ? loop.start : loopArmed;
      else if (which === 'end' && loop) time = loop.end;
      const total = mediaDuration(video);
      if (!Number.isFinite(time) || !total) { hideLoopTip(); return; }
      loopTip.textContent = (which === 'start' ? 'Loop start' : 'Loop end') + ' · ' + formatTime(time);
      loopTip.hidden = false;
      loopTip.classList.add('is-visible');
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      const width = loopTip.offsetWidth || 124;
      const half = width / 2;
      const x = timeToRatio(time) * rect.width;
      const center = rect.width >= width + 8
        ? clamp(x, half + 4, rect.width - half - 4)
        : rect.width / 2;
      loopTip.style.left = center.toFixed(1) + 'px';
    }

    function showLoopTip(which) {
      loopTipFor = which;
      updateLoopTip();
    }

    function loopStorageKey() {
      return canPersist && storageKey ? LOOP_PREFIX + storageKey : '';
    }

    function saveLoopMemory() {
      const key = loopStorageKey();
      if (!key) return;
      try {
        if (loop) {
          window.localStorage.setItem(key, JSON.stringify({
            a: Math.round(loop.start * 100) / 100,
            b: Math.round(loop.end * 100) / 100,
            rate: loopRate,
            updated: Date.now(),
          }));
        } else if (loopArmed === null) {
          window.localStorage.removeItem(key);
        }
      } catch { /* quota or private mode */ }
    }

    function readLoopMemory(key) {
      if (!canPersist || !key) return null;
      try {
        const raw = window.localStorage.getItem(LOOP_PREFIX + key);
        if (!raw) return null;
        const data = JSON.parse(raw);
        const total = duration || mediaDuration(video);
        const range = normalizeLoopRange(data.a, data.b, total) || normalizeLoopRange(data.start, data.end, total);
        if (!range) return null;
        const rate = LOOP_RATES.indexOf(Number(data.rate)) >= 0 ? Number(data.rate) : 1;
        return { start: range.start, end: range.end, rate };
      } catch { return null; }
    }

    function restoreLoopMemory(key) {
      const remembered = readLoopMemory(key);
      if (!remembered) return false;
      loop = { start: remembered.start, end: remembered.end };
      loopArmed = null;
      loopRate = remembered.rate;
      applyLoopRate();
      if (!video.paused) startLoopTicker();
      return true;
    }

    function setVideoRate(rate) {
      if (Math.abs((Number(video.playbackRate) || 1) - rate) < 0.001) return;
      expectedRate = rate;
      try { video.playbackRate = rate; } catch { expectedRate = null; return; }
      window.setTimeout(() => {
        if (expectedRate === rate) expectedRate = null;
      }, 160);
    }

    // Practice speed (0.5× / 0.75× / 1×) applies while a loop is active and the
    // viewer's own playback rate comes back when the loop is cleared.
    function applyLoopRate() {
      if (loop) {
        if (!appliedLoopRate) {
          baselineRate = Number(video.playbackRate) || 1;
          appliedLoopRate = true;
        }
        setVideoRate(loopRate);
      } else if (appliedLoopRate) {
        appliedLoopRate = false;
        setVideoRate(clamp(baselineRate, 0.0625, 16));
      }
    }

    function onRateChange() {
      const rate = Number(video.playbackRate) || 1;
      if (expectedRate !== null && Math.abs(rate - expectedRate) < 0.001) {
        expectedRate = null;
        return;
      }
      expectedRate = null;
      if (loop && Math.abs(rate - loopRate) < 0.001) {
        // Late echo of our own assignment: keep the captured baseline.
        appliedLoopRate = true;
        return;
      }
      baselineRate = rate;
      if (loop) {
        // Something outside the loop controls changed the rate; remember it
        // as the viewer's normal speed and keep the loop's practice speed on.
        appliedLoopRate = false;
        applyLoopRate();
        renderLoopSpeed();
      }
    }

    function onSpeedButtonClick(event) {
      if (event) { event.preventDefault(); event.stopPropagation(); }
      if (destroyed || !loop) return;
      const index = LOOP_RATES.indexOf(loopRate);
      loopRate = LOOP_RATES[(index + 1) % LOOP_RATES.length];
      applyLoopRate();
      renderLoopSpeed();
      saveLoopMemory();
      announce('Loop speed ' + formatRate(loopRate) + (loopRate === 1 ? ' (normal)' : ''));
    }

    function renderLoopSpeed() {
      if (!speedButton) return;
      const active = Boolean(loop);
      speedButton.hidden = !active;
      if (!active) return;
      const label = speedButton.querySelector('.mwp-tl-speedbtn__label');
      if (label) label.textContent = formatRate(loopRate);
      speedButton.dataset.rate = String(loopRate);
      speedButton.setAttribute('aria-label', 'Loop speed ' + formatRate(loopRate) + ' — click to change');
      speedButton.title = 'Loop practice speed: ' + formatRate(loopRate) + ' — click to change';
    }

    function renderLoopButton() {
      if (!loopButton) return;
      const total = duration || mediaDuration(video);
      const tooShort = total > 0 && total < LOOP_MIN;
      const unavailable = total < LOOP_MIN;
      loopButton.disabled = unavailable;
      let state = 'off';
      let label = 'Loop a section';
      let hint = 'Loop a section (A sets the start, B sets the end)';
      if (loop) {
        state = 'active';
        label = 'Turn off loop ' + formatTime(loop.start) + ' to ' + formatTime(loop.end)
          + ' (' + formatSpanDuration(loop.end - loop.start) + ')';
        hint = 'Looping ' + formatTime(loop.start) + '–' + formatTime(loop.end) + ' · '
          + formatSpanDuration(loop.end - loop.start) + ' (click to clear, or press X)';
      } else if (loopArmed !== null) {
        state = 'armed';
        label = 'Set loop end after ' + formatTime(loopArmed);
        hint = 'Loop start ' + formatTime(loopArmed) + ' — click to set the end at the playhead (or press B)';
      } else if (unavailable) {
        label = tooShort ? 'Video too short to loop' : 'Loop a section';
        hint = tooShort ? label : hint;
      }
      loopButton.dataset.state = state;
      loopButton.setAttribute('aria-pressed', state === 'active' ? 'true' : 'false');
      loopButton.setAttribute('aria-label', label);
      loopButton.setAttribute('title', hint);
      const timeSpan = loopButton.querySelector('.mwp-tl-loopbtn__time');
      if (timeSpan) {
        if (loop) {
          timeSpan.hidden = false;
          timeSpan.textContent = formatTime(loop.start) + '–' + formatTime(loop.end)
            + ' · ' + formatSpanDuration(loop.end - loop.start);
        } else if (loopArmed !== null) {
          timeSpan.hidden = false;
          timeSpan.textContent = 'A ' + formatTime(loopArmed);
        } else {
          timeSpan.hidden = true;
          timeSpan.textContent = '';
        }
      }
    }

    function renderLoop() {
      if (destroyed) return;
      const total = duration || mediaDuration(video);
      const hasRegion = Boolean(loop && total > 0);
      const hasArmed = !hasRegion && loopArmed !== null && total > 0;

      if (!hasRegion && !hasArmed) {
        loopLayer.hidden = true;
        loopFill.hidden = true;
        loopStartHandle.hidden = true;
        loopEndHandle.hidden = true;
        loopBand.hidden = true;
        loopHit.hidden = true;
        loopFill.style.left = '';
        loopFill.style.width = '';
        loopBand.style.left = '';
        loopBand.style.width = '';
        progress.classList.remove('has-loop', 'is-close');
        hideLoopTip();
        renderLoopButton();
        renderLoopSpeed();
        return;
      }

      const startTime = hasRegion ? loop.start : loopArmed;
      const startPct = timeToRatio(startTime) * 100;
      loopLayer.hidden = false;
      loopStartHandle.hidden = false;
      loopStartHandle.style.left = startPct.toFixed(3) + '%';
      loopStartHandle.setAttribute('aria-valuemax', total.toFixed(2));
      loopStartHandle.setAttribute('aria-valuenow', startTime.toFixed(2));
      loopStartHandle.setAttribute('aria-valuetext', formatTime(startTime));

      if (hasRegion) {
        const endPct = timeToRatio(loop.end) * 100;
        loopEndHandle.hidden = false;
        loopEndHandle.style.left = endPct.toFixed(3) + '%';
        loopEndHandle.setAttribute('aria-valuemax', total.toFixed(2));
        loopEndHandle.setAttribute('aria-valuenow', loop.end.toFixed(2));
        loopEndHandle.setAttribute('aria-valuetext', formatTime(loop.end));
        loopFill.hidden = false;
        const leftPct = Math.min(startPct, endPct);
        const widthPct = Math.max(0, Math.abs(endPct - startPct));
        loopFill.style.left = leftPct.toFixed(3) + '%';
        loopFill.style.width = widthPct.toFixed(3) + '%';
        loopBand.hidden = false;
        loopBand.style.left = leftPct.toFixed(3) + '%';
        loopBand.style.width = widthPct.toFixed(3) + '%';
        progress.classList.add('has-loop');

        // Tight loops would stack the two handles on top of each other; hand
        // the pointer to a wider hit zone split at the region midpoint.
        const rect = progress.getBoundingClientRect();
        const pxWidth = rect.width ? widthPct / 100 * rect.width : 999;
        const close = pxWidth < (coarsePointer && coarsePointer.matches ? 34 : 24);
        progress.classList.toggle('is-close', close);
        loopHit.hidden = !close;
        if (close) loopHit.style.left = ((startPct + endPct) / 2).toFixed(3) + '%';
      } else {
        loopEndHandle.hidden = true;
        loopFill.hidden = true;
        loopFill.style.left = '';
        loopFill.style.width = '';
        loopBand.hidden = true;
        loopBand.style.left = '';
        loopBand.style.width = '';
        loopHit.hidden = true;
        progress.classList.remove('has-loop', 'is-close');
      }

      if (loopTipFor) updateLoopTip();
      renderLoopButton();
      renderLoopSpeed();
    }

    function syncLoopDuration() {
      const total = duration || mediaDuration(video);
      if (!total) {
        if (loop || loopArmed !== null) clearLoop(true);
        else { renderLoopButton(); renderLoopSpeed(); }
        return;
      }
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const end = Math.min(loop.end, total);
        const start = clamp(loop.start, 0, Math.max(0, end - minGap));
        if (end - start <= 0.01) {
          loop = null;
          stopLoopTicker();
          applyLoopRate();
        } else {
          loop = { start, end };
        }
      } else if (loopArmed !== null) {
        loopArmed = clamp(loopArmed, 0, Math.max(0, total - minGap));
      }
      renderLoop();
    }

    function clearLoop(silent, forget) {
      if (forget === undefined) forget = !silent;
      if (!loop && loopArmed === null) {
        if (forget) saveLoopMemory();
        return false;
      }
      loop = null;
      loopArmed = null;
      loopDragging = null;
      loopBandDrag = null;
      stopLoopTicker();
      applyLoopRate();
      progress.classList.remove('is-loop-dragging', 'is-band-dragging', 'is-close');
      if (loopStartHandle) loopStartHandle.classList.remove('is-dragging');
      if (loopEndHandle) loopEndHandle.classList.remove('is-dragging');
      renderLoop();
      if (forget) saveLoopMemory();
      if (!silent) announce('Loop cleared');
      return true;
    }

    function activateLoop(start, end) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) return false;
      const minGap = Math.min(LOOP_MIN, total);
      let a = clamp(Number(start) || 0, 0, total);
      let b = clamp(Number(end) || 0, 0, total);
      if (b - a < minGap) {
        b = Math.min(total, a + minGap);
        a = Math.max(0, b - minGap);
      }
      if (b - a <= 0.01) return false;
      loop = { start: a, end: b };
      loopArmed = null;
      applyLoopRate();
      const time = Number(video.currentTime) || 0;
      if (time < a - 0.05 || time >= b - 0.02) {
        try { video.currentTime = a; } catch { /* keep current frame */ }
        lastTime = null;
      }
      renderLoop();
      saveLoopMemory();
      if (!video.paused) startLoopTicker();
      announce('Looping ' + formatTime(a) + ' – ' + formatTime(b) + ' · ' + formatSpanDuration(b - a) + ' · press X to clear');
      return true;
    }

    function armLoopStart(time) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) {
        announce('This video is too short to loop');
        return false;
      }
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const nextStart = clamp(Number(time) || 0, 0, Math.max(0, loop.end - minGap));
        loop = { start: nextStart, end: loop.end };
        renderLoop();
        saveLoopMemory();
        announce('Loop start ' + formatTime(nextStart) + ' · looping ' + formatTime(loop.start) + ' – ' + formatTime(loop.end));
        return true;
      }
      const start = clamp(Number(time) || 0, 0, Math.max(0, total - minGap));
      loopArmed = start;
      renderLoop();
      announce('Loop start ' + formatTime(start) + ' — play to the end point, then press B or click Loop');
      return true;
    }

    function setLoopEndAt(time) {
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) {
        announce('This video is too short to loop');
        return false;
      }
      const t = clamp(Number(time) || 0, 0, total);
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        const end = clamp(t, Math.min(total, loop.start + minGap), total);
        loop = { start: clamp(loop.start, 0, Math.max(0, end - minGap)), end };
        renderLoop();
        saveLoopMemory();
        if (!video.paused && (Number(video.currentTime) || 0) >= loop.end - 0.02) loopWrapIfNeeded();
        announce('Loop end ' + formatTime(end) + ' · looping ' + formatTime(loop.start) + ' – ' + formatTime(loop.end));
        return true;
      }
      if (loopArmed === null) {
        if (t >= minGap) return activateLoop(0, t);
        loopArmed = 0;
        renderLoop();
        announce('Loop start 0:00 — play forward, then press B or click Loop to set the end');
        return false;
      }
      const armed = loopArmed;
      if (t < armed - minGap) {
        // The end point was placed before the start: use the two points as a
        // valid region in their natural order.
        return activateLoop(t, armed);
      }
      let end = t;
      if (end - armed < minGap) end = Math.min(total, armed + minGap);
      let start = armed;
      if (end - start < minGap) start = Math.max(0, end - minGap);
      return activateLoop(start, end);
    }

    function onLoopButtonClick(event) {
      if (!loopButton || destroyed || event.defaultPrevented) return;
      const total = mediaDuration(video);
      if (!total || total < LOOP_MIN) return;
      if (loop) {
        clearLoop();
        return;
      }
      const time = Number(video.currentTime) || 0;
      if (loopArmed === null) {
        armLoopStart(time);
        return;
      }
      const armed = loopArmed;
      if (time >= armed + LOOP_MIN || time <= armed - LOOP_MIN) {
        setLoopEndAt(time);
        return;
      }
      // Clicked again near the same spot: pick a sensible default section
      // starting at A so one quick click-pause-click still produces a loop.
      const span = Math.min(LOOP_DEFAULT, total);
      let a = armed;
      let b = a + span;
      if (b > total) {
        b = total;
        a = Math.max(0, b - span);
      }
      activateLoop(a, b);
    }

    function loopTimeFromPointer(event) {
      const rect = progress.getBoundingClientRect();
      const total = duration || mediaDuration(video);
      if (!rect.width || !total) return null;
      const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      return ratioToTime(ratio);
    }

    function updateLoopHandle(which, time) {
      const total = duration || mediaDuration(video);
      if (!total) return;
      const minGap = Math.min(LOOP_MIN, total);
      if (loop) {
        if (which === 'start') {
          loop.start = clamp(time, 0, Math.max(0, loop.end - minGap));
        } else {
          loop.end = clamp(time, Math.min(total, loop.start + minGap), total);
          loop.start = clamp(loop.start, 0, Math.max(0, loop.end - minGap));
        }
        renderLoop();
        if (!video.paused && (Number(video.currentTime) || 0) >= loop.end - 0.02) loopWrapIfNeeded();
      } else if (which === 'start' && loopArmed !== null) {
        loopArmed = clamp(time, 0, Math.max(0, total - minGap));
        renderLoop();
      }
    }

    function onLoopHandleDown(which, event) {
      if (destroyed || event.defaultPrevented) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (which === 'end' && !loop) return;
      if (which === 'start' && !loop && loopArmed === null) return;
      event.preventDefault();
      event.stopPropagation();
      hideHover();
      loopDragging = which;
      progress.classList.add('is-loop-dragging');
      loopStartHandle.classList.toggle('is-dragging', which === 'start');
      loopEndHandle.classList.toggle('is-dragging', which === 'end');
      if (event.pointerId !== undefined) {
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* optional */ }
      }
      showLoopTip(which);
    }

    function onWindowLoopMove(event) {
      if (loopBandDrag) {
        if (!loop) return;
        const drag = loopBandDrag;
        const dx = (Number(event.clientX) || 0) - drag.startX;
        if (Math.abs(dx) >= 3) drag.moved = true;
        if (!drag.moved) return;
        const total = duration || mediaDuration(video);
        if (!total) return;
        const span = drag.origEnd - drag.origStart;
        const viewSpan = viewEnd > viewStart ? viewEnd - viewStart : total;
        const delta = dx / drag.width * viewSpan;
        let start = drag.origStart + delta;
        start = clamp(start, 0, Math.max(0, total - span));
        const end = Math.min(total, start + span);
        loop = { start, end };
        renderLoop();
        if (!video.paused && (Number(video.currentTime) || 0) >= loop.end - 0.02) loopWrapIfNeeded();
        return;
      }
      if (!loopDragging) return;
      const time = loopTimeFromPointer(event);
      if (time !== null) updateLoopHandle(loopDragging, time);
    }

    function finishLoopDrag() {
      if (!loopDragging) return;
      loopDragging = null;
      progress.classList.remove('is-loop-dragging');
      if (loopStartHandle) loopStartHandle.classList.remove('is-dragging');
      if (loopEndHandle) loopEndHandle.classList.remove('is-dragging');
      hideLoopTip();
      if (loop) {
        saveLoopMemory();
        announce('Loop ' + formatTime(loop.start) + ' – ' + formatTime(loop.end)
          + ' · ' + formatSpanDuration(loop.end - loop.start));
      }
    }

    function onLoopBandDown(event) {
      if (destroyed || event.defaultPrevented || !loop) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      hideHover();
      hideLoopTip();
      const rect = progress.getBoundingClientRect();
      loopBandDrag = {
        pointerId: event.pointerId,
        startX: Number(event.clientX) || 0,
        width: rect.width || 1,
        origStart: loop.start,
        origEnd: loop.end,
        moved: false,
      };
      progress.classList.add('is-loop-dragging', 'is-band-dragging');
      if (event.pointerId !== undefined) {
        try { loopBand.setPointerCapture(event.pointerId); } catch { /* optional */ }
      }
    }

    function finishLoopBandDrag(event) {
      if (!loopBandDrag) return;
      const drag = loopBandDrag;
      loopBandDrag = null;
      progress.classList.remove('is-loop-dragging', 'is-band-dragging');
      if (drag.pointerId !== undefined) {
        try { loopBand.releasePointerCapture(drag.pointerId); } catch { /* optional */ }
      }
      if (!loop) return;
      if (!drag.moved && event && event.type === 'pointerup') {
        // A plain click on the band seeks inside the loop (and keeps it).
        const time = loopTimeFromPointer(event);
        if (time !== null) {
          resumeAt = 0;
          hideResumePill();
          seekTo(time);
        }
        return;
      }
      saveLoopMemory();
      announce('Loop ' + formatTime(loop.start) + ' – ' + formatTime(loop.end)
        + ' · ' + formatSpanDuration(loop.end - loop.start));
    }

    function onLoopHitDown(event) {
      if (!loop || destroyed || event.defaultPrevented) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const time = loopTimeFromPointer(event);
      if (time === null) return;
      const which = time <= (loop.start + loop.end) / 2 ? 'start' : 'end';
      onLoopHandleDown(which, event);
    }

    function onLoopHitMove(event) {
      if (loopDragging || loopBandDrag || !loop || !progress.classList.contains('is-close')) return;
      if (event.pointerType === 'touch') return;
      const time = loopTimeFromPointer(event);
      if (time === null) return;
      const which = time <= (loop.start + loop.end) / 2 ? 'start' : 'end';
      if (loopTipFor !== which) showLoopTip(which);
    }

    function onLoopHandleKey(which, event) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const total = mediaDuration(video);
      if (!total) return;
      const current = which === 'start' ? (loop ? loop.start : loopArmed) : (loop ? loop.end : null);
      if (!Number.isFinite(current)) return;
      const step = event.shiftKey ? 0.1 : 1;
      let next = null;
      switch (event.key) {
        case 'ArrowLeft': case 'ArrowDown': next = current - step; break;
        case 'ArrowRight': case 'ArrowUp': next = current + step; break;
        case 'PageDown': next = current - 10; break;
        case 'PageUp': next = current + 10; break;
        case 'Home': next = 0; break;
        case 'End': next = total; break;
        case 'Delete': case 'Backspace': case 'Escape':
          event.preventDefault();
          event.stopPropagation();
          clearLoop();
          return;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
      showLoopTip(which);
      updateLoopHandle(which, next);
      if (loop) {
        saveLoopMemory();
        updateLoopTip();
      }
    }

    function bindLoopHandle(handle, which) {
      listen(handle, 'pointerdown', event => onLoopHandleDown(which, event));
      listen(handle, 'pointerenter', event => {
        if (event.pointerType === 'touch' || loopDragging || progress.classList.contains('is-close')) return;
        showLoopTip(which);
      });
      listen(handle, 'pointerleave', () => {
        if (!loopDragging && document.activeElement !== handle) hideLoopTip();
      });
      listen(handle, 'focus', () => {
        if (!loopDragging) showLoopTip(which);
      });
      listen(handle, 'blur', () => {
        if (loopDragging === which) return;
        let hovered = false;
        try { hovered = handle.matches(':hover'); } catch { hovered = false; }
        if (!hovered) hideLoopTip();
      });
      listen(handle, 'keydown', event => onLoopHandleKey(which, event));
    }

    bindLoopHandle(loopStartHandle, 'start');
    bindLoopHandle(loopEndHandle, 'end');
    listen(loopHit, 'pointerdown', onLoopHitDown);
    listen(loopHit, 'pointermove', onLoopHitMove, passive);
    listen(loopHit, 'pointerleave', () => {
      if (!loopDragging) hideLoopTip();
    });
    listen(loopBand, 'pointerdown', onLoopBandDown);
    if (loopButton) listen(loopButton, 'click', onLoopButtonClick);
    if (speedButton) listen(speedButton, 'click', onSpeedButtonClick);

    // ---- Deep links (?t=83&loop=10,20) ----
    function applyDeepLinkState() {
      if (!canPersist || deepLinkConsumed) return false;
      const params = readDeepLinkParams();
      if (!params.present) { deepLinkConsumed = true; return false; }
      const total = duration || mediaDuration(video);
      if (!total) return false;
      deepLinkConsumed = true;
      let applied = false;
      if (params.loop) {
        const range = normalizeLoopRange(params.loop.start, params.loop.end, total);
        if (range) {
          loop = { start: range.start, end: range.end };
          loopArmed = null;
          loopRate = 1;
          applyLoopRate();
          saveLoopMemory();
          if (!video.paused) startLoopTicker();
          applied = true;
        }
      }
      let seekTime = null;
      if (params.t !== null && Number.isFinite(params.t)) {
        seekTime = clamp(params.t, 0, Math.max(0, total - 0.05));
      } else if (params.loop && loop) {
        seekTime = loop.start;
      }
      if (params.loop && loop && seekTime !== null) {
        // A shared loop link always opens inside its loop.
        seekTime = clamp(seekTime, loop.start, Math.max(loop.start, loop.end - 0.01));
      } else if (params.t !== null && loop
        && (seekTime < loop.start - 0.05 || seekTime > loop.end + 0.05)) {
        // A timestamp link outranks a locally remembered loop, but leaves the
        // memory in place for when the video is opened normally again.
        clearLoop(true, false);
      }
      if (seekTime !== null) {
        resumeAt = 0;
        hideResumePill();
        try { video.currentTime = seekTime; } catch { /* keep current position */ }
        lastTime = null;
        scheduleFills();
        applied = true;
      }
      if (applied) {
        // A player-handled link wins over any resume prompt for the same file.
        resumeOffered = true;
        hideResumePill();
        renderLoop();
        const at = seekTime !== null ? seekTime : (Number(video.currentTime) || 0);
        announce('Opened at ' + formatTime(at)
          + (loop ? ' · loop ' + formatTime(loop.start) + '–' + formatTime(loop.end) : ''), 4200);
      }
      return applied;
    }

    // ---- Buffering status + autoplay prompt ----
    function setStatus(text, stalled) {
      if (!statusChip) return;
      statusChip.textContent = text;
      statusChip.classList.toggle('is-stalled', Boolean(stalled));
      statusChip.hidden = false;
      statusChip.classList.add('is-visible');
    }

    function clearStatus() {
      if (bufferingTimer) { clearTimeout(bufferingTimer); bufferingTimer = 0; }
      if (!statusChip) return;
      statusChip.classList.remove('is-visible', 'is-stalled');
      statusChip.hidden = true;
      statusChip.textContent = '';
    }

    function onWaiting() {
      if (destroyed || video.paused || video.ended) return;
      if (bufferingTimer) clearTimeout(bufferingTimer);
      bufferingTimer = window.setTimeout(() => {
        bufferingTimer = 0;
        if (destroyed || video.paused || video.ended) return;
        if (video.readyState >= 3) return;
        setStatus('Buffering…', false);
      }, 320);
    }

    function onStalled() {
      if (destroyed || video.paused || video.ended) return;
      if (bufferingTimer) clearTimeout(bufferingTimer);
      bufferingTimer = window.setTimeout(() => {
        bufferingTimer = 0;
        if (destroyed || video.paused || video.ended) return;
        const time = Number(video.currentTime) || 0;
        if (video.readyState >= 3 && bufferedAheadAt(time) > 0.5) return;
        setStatus('Stalled — waiting for more video…', true);
      }, 1000);
    }

    function showAutoplayPrompt() {
      if (destroyed) return;
      if (autoplayPrompt) {
        autoplayPrompt.hidden = false;
        autoplayPrompt.classList.add('is-visible');
        announce('Autoplay was blocked — press Play to start', 4200);
      } else {
        announce('Autoplay was blocked — press Play to start', 4200);
      }
    }

    function hideAutoplayPrompt() {
      if (!autoplayPrompt) return;
      autoplayPrompt.classList.remove('is-visible');
      autoplayPrompt.hidden = true;
    }

    function handlePlayRejection(error) {
      if (destroyed || !error) return;
      if (error.name === 'NotAllowedError') showAutoplayPrompt();
    }

    function installPlayGuard() {
      try {
        if (typeof video.play !== 'function') return;
        hadOwnPlay = Object.prototype.hasOwnProperty.call(video, 'play');
        previousOwnPlay = hadOwnPlay ? video.play : null;
        originalPlay = video.play.bind(video);
        wrappedPlay = function () {
          const result = originalPlay.apply(null, arguments);
          if (result && typeof result.catch === 'function') {
            result.catch(error => handlePlayRejection(error));
          }
          return result;
        };
        let installed = false;
        try {
          video.play = wrappedPlay;
          installed = video.play === wrappedPlay;
        } catch {
          installed = false;
        }
        if (!installed) {
          try {
            Object.defineProperty(video, 'play', { value: wrappedPlay, configurable: true, writable: true });
            installed = video.play === wrappedPlay;
          } catch { installed = false; }
        }
        if (!installed) { originalPlay = null; wrappedPlay = null; }
      } catch {
        originalPlay = null;
        wrappedPlay = null;
      }
    }

    function removePlayGuard() {
      if (!wrappedPlay) return;
      try {
        if (video.play === wrappedPlay) {
          if (hadOwnPlay) video.play = previousOwnPlay;
          else delete video.play;
        }
      } catch { /* ignore */ }
      wrappedPlay = null;
      originalPlay = null;
    }

    if (autoplayPlayButton) {
      listen(autoplayPlayButton, 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        hideAutoplayPrompt();
        try {
          const played = originalPlay ? originalPlay() : video.play();
          if (played && typeof played.catch === 'function') played.catch(error => handlePlayRejection(error));
        } catch { /* ignore */ }
      });
    }

    // ---- Video events ----
    function onLoadedMetadata() {
      if (destroyed) return;
      duration = mediaDuration(video);
      const key = storageKeyFor(video);
      let keyChanged = false;
      if (key && key !== loadedKey) {
        keyChanged = true;
        loadedKey = key;
        storageKey = canPersist ? key : '';
        resumeOffered = false;
        resumeAt = 0;
        hideResumePill();
        lastTime = null;
        clearLoop(true, false);
        if (canPersist) {
          saved = readSaved(key);
          watched = saved ? saved.ranges.map(range => [range[0], range[1]]) : [];
        } else {
          saved = null;
          watched = [];
        }
        viewStart = 0;
        viewEnd = duration;
        loopNeedsRestore = true;
      } else if (key && storageKey !== key) {
        storageKey = canPersist ? key : '';
      }
      if (!(viewEnd > viewStart)) { viewStart = 0; viewEnd = duration; }
      if (keyChanged || loopNeedsRestore) {
        loopNeedsRestore = false;
        if (canPersist && storageKey && !loop) restoreLoopMemory(storageKey);
      }
      if (canPersist) applyDeepLinkState();
      clampView();
      syncLoopDuration();
      maybeOfferResume();
      renderChapters();
      const sourceChanged = syncPreviewSource();
      if (sourceChanged && hoverVisible) setHover(hoverRatio);
      requestHeatmap();
      applyView();
      scheduleFills();
    }

    function onDurationChange() {
      if (destroyed) return;
      duration = mediaDuration(video);
      if (!loadedKey) { onLoadedMetadata(); return; }
      clampView();
      syncLoopDuration();
      applyView();
      scheduleFills();
    }

    function onTimeUpdate() {
      if (destroyed) return;
      duration = mediaDuration(video);
      if (!duration) return;
      if (loop && loopWrapIfNeeded()) {
        scheduleFills();
        queueSave(false);
        return;
      }
      const time = clamp(Number(video.currentTime) || 0, 0, duration);
      if (lastTime !== null) {
        const delta = time - lastTime;
        const rate = Math.max(1, Number(video.playbackRate) || 1);
        if (delta > 0.12 && delta <= 0.6 + rate * 3) addWatched(lastTime, time);
      }
      lastTime = time;

      // Most-replayed heat: seconds actually watched, scaled back to 1x.
      if (!video.paused && !document.hidden) {
        if (heatLastPlay !== null) {
          const step = time - heatLastPlay;
          const playRate = Math.max(0.25, Math.min(4, Number(video.playbackRate) || 1));
          if (step > 0 && step <= 1.5 * playRate + 0.4) {
            const mid = heatLastPlay + step / 2;
            const bucket = clamp(Math.floor(clamp(mid / duration, 0, 0.999999) * HEAT_BUCKETS), 0, HEAT_BUCKETS - 1);
            heatOwnerDuration = duration;
            heatAdd(bucket, step / playRate);
          }
        }
        heatLastPlay = time;
      } else {
        heatLastPlay = null;
      }

      if (resumeAt > 0 && time > resumeAt + 5) {
        // The viewer simply kept watching from the start and passed the mark.
        resumeAt = 0;
        hideResumePill();
      }
      ensureTimeInView(time);
      scheduleFills();
      queueSave(false);
    }

    function onProgress() {
      scheduleFills();
      if (statusChip && !statusChip.hidden && video.readyState >= 3) clearStatus();
    }
    function onPlay() {
      if (loop) {
        loopWrapIfNeeded();
        startLoopTicker();
      }
      scheduleFills();
    }
    function onPlaying() {
      hideAutoplayPrompt();
      clearStatus();
      scheduleFills();
    }
    function onSeeking() {
      heatSeekFrom = heatLastPlay !== null ? heatLastPlay : lastTime;
      heatLastPlay = null;
      lastTime = null;
      scheduleFills();
    }
    function onSeeked() {
      const time = Number(video.currentTime) || 0;
      // A backward jump is the rewatch signal YouTube's "Most replayed" tracks.
      if (heatSeekFrom !== null && duration > 0 && time < heatSeekFrom - 1.5) {
        const bucket = clamp(Math.floor(clamp(time / duration, 0, 0.999999) * HEAT_BUCKETS), 0, HEAT_BUCKETS - 1);
        heatOwnerDuration = duration;
        heatAdd(bucket, Math.min(HEAT_REWIND_BONUS, 1 + (heatSeekFrom - time) * 0.25));
      }
      heatSeekFrom = null;
      lastTime = time;
      if (loop && (time < loop.start - 0.2 || time > loop.end + 0.2)) {
        // An explicit jump outside the region leaves the loop.
        clearLoop();
      }
      ensureTimeInView(time);
      scheduleFills();
      queueSave(false);
    }
    function onPause() {
      stopLoopTicker();
      clearStatus();
      heatLastPlay = null;
      flushHeat(true);
      queueSave(true);
      scheduleFills();
    }
    function onEmptied() {
      flushHeat(true);
      resetHeatState();
      heatFetchName = '';
      heatOwnerName = '';
      heatOwnerDuration = 0;
      duration = 0;
      lastTime = null;
      clearLoop(true, false);
      loopNeedsRestore = true;
      hideHover();
      clearStatus();
      hideAutoplayPrompt();
      viewStart = 0;
      viewEnd = 0;
      renderZoomPill();
      renderFills();
    }
    function onEnded() {
      clearStatus();
      if (loop) {
        try {
          video.currentTime = loop.start;
          lastTime = null;
          const played = video.play();
          if (played && typeof played.catch === 'function') played.catch(() => {});
          return;
        } catch { /* fall through to normal end handling */ }
      }
      resumeAt = 0;
      hideResumePill();
      lastTime = null;
      heatLastPlay = null;
      flushHeat(true);
      const total = mediaDuration(video);
      if (!total) return;
      watched = [[0, total]];
      scheduleFills();
      if (canPersist && storageKey && total >= MIN_DURATION) {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
        try {
          window.localStorage.setItem(storageKey, JSON.stringify({
            t: Math.round(total * 10) / 10,
            d: Math.round(total * 10) / 10,
            ranges: [[0, Math.round(total * 10) / 10]],
            completed: true,
            updated: Date.now(),
          }));
          lastSaveAt = Date.now();
        } catch { /* storage unavailable */ }
      }
    }

    // ---- Keyboard shortcuts (capture, before Plyr's own L = loop) ----
    function cycleShortcutsFocus(event) {
      const focusables = shortcutsOverlay.querySelectorAll('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])');
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !shortcutsOverlay.contains(active)) { event.preventDefault(); last.focus(); }
      } else if (active === last || !shortcutsOverlay.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    function setShortcutsOpen(open) {
      if (destroyed) return;
      open = Boolean(open);
      if (open === shortcutsOpen) return;
      shortcutsOpen = open;
      shortcutsOverlay.hidden = !open;
      container.classList.toggle('mwp-tl-shortcuts-open', open);
      if (open) {
        shortcutsPrevFocus = document.activeElement && typeof document.activeElement.focus === 'function'
          ? document.activeElement : null;
        window.requestAnimationFrame(() => {
          if (!shortcutsOpen || destroyed) return;
          try { shortcutsCloseButton.focus({ preventScroll: true }); } catch { try { shortcutsCloseButton.focus(); } catch { /* ignore */ } }
        });
      } else {
        const prev = shortcutsPrevFocus;
        shortcutsPrevFocus = null;
        if (prev && prev.focus && document.contains(prev)) {
          try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
        } else {
          try {
            const playBtn = container.querySelector('.plyr__control[data-plyr="play"]');
            if (playBtn) playBtn.focus({ preventScroll: true });
          } catch { /* ignore */ }
        }
      }
    }

    if (shortcutsCloseButton) listen(shortcutsCloseButton, 'click', () => setShortcutsOpen(false));
    if (shortcutsDoneButton) listen(shortcutsDoneButton, 'click', () => setShortcutsOpen(false));
    listen(shortcutsOverlay, 'click', event => {
      if (event.target === shortcutsOverlay) setShortcutsOpen(false);
    });

    function togglePlayback() {
      if (video.paused || video.ended) {
        const played = video.play();
        if (played && typeof played.catch === 'function') played.catch(() => {});
      } else {
        video.pause();
      }
    }

    function clickPlayerControl(name) {
      const button = container.querySelector('.plyr__control[data-plyr="' + name + '"], [data-plyr="' + name + '"]');
      if (button && !button.disabled) { button.click(); return true; }
      return false;
    }

    function nudgeVolume(delta) {
      const next = clamp(Math.round(((Number(video.volume) || 0) + delta) * 100) / 100, 0, 1);
      try {
        video.volume = next;
        if (next > 0) video.muted = false;
      } catch { /* ignore */ }
    }

    function exitPlayerFullscreen() {
      if (!container.classList.contains('plyr--fullscreen-active')
        && !container.classList.contains('plyr--fullscreen-fallback')) return false;
      return clickPlayerControl('fullscreen');
    }

    function runExternalPlyrKey(key) {
      switch (key) {
        case ' ': case 'k': case 'K': togglePlayback(); return true;
        case 'm': case 'M': video.muted = !video.muted; return true;
        case 'f': case 'F': return clickPlayerControl('fullscreen');
        case 'c': case 'C': return clickPlayerControl('captions');
        case 'ArrowUp': nudgeVolume(0.1); return true;
        case 'ArrowDown': nudgeVolume(-0.1); return true;
        case 'ArrowLeft': seekBy(-5); return true;
        case 'ArrowRight': seekBy(5); return true;
        case 'Escape': return exitPlayerFullscreen();
        default:
          if (/^[0-9]$/.test(key)) {
            const total = mediaDuration(video);
            if (total) { seekTo(total * Number(key) / 10); return true; }
          }
          return false;
      }
    }

    // Shared timeline + loop keys. `external` is true when the page (not the
    // player) has focus, so Plyr's own keys are emulated as well.
    function runShortcut(event, external) {
      const key = event.key;
      const shift = event.shiftKey;
      let handled = true;
      switch (key) {
        case 'j': case 'J': seekBy(-10); break;
        case 'l': case 'L': seekBy(10); break;
        case 'ArrowLeft':
          if (shift) seekBy(-1);
          else if (external) seekBy(-5);
          else handled = false;
          break;
        case 'ArrowRight':
          if (shift) seekBy(1);
          else if (external) seekBy(5);
          else handled = false;
          break;
        case ',': seekFrame(-1); break;
        case '.': seekFrame(1); break;
        case 'PageUp': seekBy(-30); break;
        case 'PageDown': seekBy(30); break;
        case 'Home': seekTo(0); break;
        case 'End': seekTo(mediaDuration(video) - 0.05); break;
        case 'a': case 'A': case 'i': case 'I':
          armLoopStart(Number(video.currentTime) || 0);
          break;
        case 'b': case 'B': case 'o': case 'O':
          setLoopEndAt(Number(video.currentTime) || 0);
          break;
        case 'x': case 'X':
          if (loop || loopArmed !== null) clearLoop();
          else handled = false;
          break;
        default:
          handled = external ? runExternalPlyrKey(key) : false;
      }
      return handled;
    }

    function finishHandledKey(event) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    }

    function onKeyDown(event) {
      if (destroyed) return;
      if (shortcutsOpen) {
        if (event.key === 'Escape' || event.key === '?') {
          finishHandledKey(event);
          if (!event.repeat) setShortcutsOpen(false);
          return;
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
          cycleShortcutsFocus(event);
          return;
        }
        const inButton = event.target && event.target.closest && event.target.closest('button');
        if (inButton && (event.key === ' ' || event.key === 'Enter')) {
          // Let the button's native activation run, but keep Space/Enter from
          // bubbling out to plyr's page-level key handler.
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
          return;
        }
        if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return;
        finishHandledKey(event);
        return;
      }
      if (event.defaultPrevented) return;
      const target = event.target;
      const tag = target && target.tagName ? target.tagName : '';
      if (target && target.isContentEditable) return;
      if (target && target.closest && target.closest('.mwp-tl__loop-handle, .mwp-tl__loop-hit, .mwp-tl__loop-band')) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (tag === 'INPUT' && !(target.matches && target.matches('[data-plyr="seek"]'))) return;
      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        finishHandledKey(event);
        if (!event.repeat) setShortcutsOpen(true);
        return;
      }
      if (!mediaDuration(video)) return;
      if (!runShortcut(event, false)) return;
      finishHandledKey(event);
    }

    // Entry point for page-level (outside the player) key presses when this is
    // the single visible watch player.
    function handleExternalKey(event) {
      if (destroyed || !event || event.defaultPrevented) return false;
      if (event.altKey || event.ctrlKey || event.metaKey) return false;
      if (shortcutsOpen) {
        if (event.key === 'Escape' || event.key === '?') {
          if (!event.repeat) setShortcutsOpen(false);
          finishHandledKey(event);
          return true;
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
          cycleShortcutsFocus(event);
          return true;
        }
        return false;
      }
      const target = event.target;
      if (target && (target.isContentEditable
        || (target.closest && target.closest('input, textarea, select, button, a, [role="textbox"], [contenteditable="true"]')))) return false;
      const key = event.key;
      if (!event.isComposing && (key === '?' || (key === '/' && event.shiftKey))) {
        if (!event.repeat) setShortcutsOpen(true);
        finishHandledKey(event);
        return true;
      }
      if (!mediaDuration(video)) return false;
      if (!runShortcut(event, true)) return false;
      finishHandledKey(event);
      return true;
    }

    // ---- Zoom interactions (Ctrl/⌘ + wheel, two-finger pinch) ----
    function onZoomWheel(event) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const total = duration || mediaDuration(video);
      if (!total) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      const anchor = ratioToTime(ratio);
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      setZoomFactor(zoomFactor() * Math.exp(-delta * 0.0022), anchor);
    }

    function pinchDistance(touches) {
      const a = touches[0];
      const b = touches[1];
      const dx = a.clientX - b.clientX;
      const dy = a.clientY - b.clientY;
      return Math.sqrt(dx * dx + dy * dy) || 1;
    }

    function onPinchStart(event) {
      if (!event.touches || event.touches.length !== 2) return;
      const total = duration || mediaDuration(video);
      if (!total) return;
      const rect = progress.getBoundingClientRect();
      if (!rect.width) return;
      event.preventDefault();
      event.stopPropagation();
      hideHover();
      scrubbing = false;
      pointerInside = false;
      progress.classList.remove('is-scrubbing');
      const midX = (event.touches[0].clientX + event.touches[1].clientX) / 2;
      const ratio = clamp((midX - rect.left) / rect.width, 0, 1);
      pinch = {
        dist: pinchDistance(event.touches),
        factor: zoomFactor(),
        anchor: ratioToTime(ratio),
        ratio,
      };
      progress.classList.add('is-pinching');
    }

    function onPinchMove(event) {
      if (!pinch || !event.touches || event.touches.length !== 2) return;
      event.preventDefault();
      event.stopPropagation();
      const dist = pinchDistance(event.touches);
      const wanted = pinch.factor * (dist / pinch.dist);
      setZoomWithRatio(wanted, pinch.anchor, pinch.ratio);
    }

    function onPinchEnd(event) {
      if (!pinch) return;
      if (event.touches && event.touches.length >= 2) return;
      pinch = null;
      progress.classList.remove('is-pinching');
    }

    // Plyr computes seek time as `seek-value / max * duration`. With a zoomed
    // view the range's min/max are the visible slice, so rewrite seek-value
    // (capture phase, before Plyr's own input handler) to land on the right
    // absolute time.
    function onSeekInputCapture(event) {
      if (!event || event.target !== input) return;
      const max = Number(input.max);
      if (!Number.isFinite(max) || max <= 0) return;
      const value = Number(input.value);
      if (!Number.isFinite(value)) return;
      const min = Number(input.min) || 0;
      if (min <= 0.0001 && Math.abs(max - 100) <= 0.001) {
        // Full view: native full-width mapping already matches; drop any
        // stale pre-zoom seek-value left by Plyr's mousemove tracker.
        if (input.hasAttribute('seek-value')) input.removeAttribute('seek-value');
        return;
      }
      const corrected = clamp(value * max / 100, 0, max);
      input.setAttribute('seek-value', String(corrected));
    }

    // ---- Wiring ----
    installPlayGuard();
    listen(video, 'loadedmetadata', onLoadedMetadata);
    listen(video, 'durationchange', onDurationChange);
    listen(video, 'timeupdate', onTimeUpdate);
    listen(video, 'progress', onProgress);
    listen(video, 'play', onPlay);
    listen(video, 'playing', onPlaying);
    listen(video, 'waiting', onWaiting);
    listen(video, 'stalled', onStalled);
    listen(video, 'canplay', clearStatus);
    listen(video, 'seeking', onSeeking);
    listen(video, 'seeked', onSeeked);
    listen(video, 'pause', onPause);
    listen(video, 'ended', onEnded);
    listen(video, 'emptied', onEmptied);
    listen(video, 'ratechange', onRateChange);
    listen(video, 'error', clearStatus);
    listen(video, 'destroyed', () => teardown());
    listen(input, 'input', onSeekInputCapture, true);
    listen(input, 'input', scheduleFills);
    listen(input, 'change', scheduleFills);

    listen(progress, 'wheel', onZoomWheel, { passive: false });
    listen(progress, 'touchstart', onPinchStart, { passive: false });
    listen(progress, 'touchmove', onPinchMove, { passive: false });
    listen(progress, 'touchend', onPinchEnd);
    listen(progress, 'touchcancel', onPinchEnd);
    listen(zoomPill, 'click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (zoomFactor() > 1.04) {
        resetView();
        announce('Timeline zoom reset', 1600);
      }
    });

    // Entering the player (not just the rail) is lead time for a compact
    // card, where the sheet is requested on demand rather than at page load.
    listen(container, 'pointerenter', () => {
      if (!destroyed && !storyboard.key) requestStoryboard();
    }, passive);
    // Prefetch the storyboard for players that are actually on screen (album
    // cards otherwise only ask on pointerenter), after a short idle delay so
    // the sheet request never competes with the video metadata/thumbnail.
    if (typeof window.IntersectionObserver === 'function') {
      let prefetchTimer = 0;
      const prefetchObserver = new window.IntersectionObserver(entries => {
        let visible = false;
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting) { visible = true; break; }
        }
        if (!visible) return;
        if (prefetchTimer || destroyed || storyboard.key || hoverVisible) return;
        prefetchTimer = window.setTimeout(() => {
          prefetchTimer = 0;
          if (destroyed || storyboard.key || hoverVisible) return;
          if (container.isConnected) requestStoryboard();
        }, 350);
      }, { rootMargin: '200px' });
      try { prefetchObserver.observe(container); } catch { /* observer optional */ }
      cleanups.push(() => {
        if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = 0; }
        try { prefetchObserver.disconnect(); } catch { /* ignore */ }
      });
    }
    listen(progress, 'pointerenter', onPointerEnter, passive);
    listen(progress, 'pointermove', onPointerMove, passive);
    listen(progress, 'pointerdown', onPointerDown, passive);
    listen(progress, 'pointerleave', onPointerLeave, passive);
    listen(window, 'pointerup', endScrub, passive);
    listen(window, 'pointercancel', endScrub, passive);
    listen(window, 'pointermove', onWindowLoopMove, passive);
    listen(window, 'pointerup', finishLoopDrag, passive);
    listen(window, 'pointercancel', finishLoopDrag, passive);
    listen(window, 'pointerup', finishLoopBandDrag, passive);
    listen(window, 'pointercancel', finishLoopBandDrag, passive);
    listen(window, 'blur', () => {
      scrubbing = false;
      pointerInside = false;
      pinch = null;
      progress.classList.remove('is-scrubbing', 'is-pinching');
      finishLoopDrag();
      finishLoopBandDrag();
      hideHover();
    });
    listen(container, 'keydown', onKeyDown, true);
    listen(window, 'resize', scheduleHeatRender, passive);
    listen(window, 'pagehide', () => {
      flushHeat(true);
      persistNow();
    });
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        heatLastPlay = null;
        flushHeat(true);
        persistNow();
      }
    });

    // Hydrate before the first paint so a saved watched band and resume pill
    // are there as soon as metadata arrives.
    duration = mediaDuration(video);
    if (video.readyState >= 1) onLoadedMetadata();
    else { renderLoop(); scheduleFills(); }

    // ---- Teardown ----
    function teardown() {
      if (destroyed) return;
      flushHeat(true);
      if (heatFlushTimer) { clearTimeout(heatFlushTimer); heatFlushTimer = 0; }
      persistNow();
      destroyed = true;
      if (rafFill) { window.cancelAnimationFrame(rafFill); rafFill = 0; }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
      if (captureTimer) { clearTimeout(captureTimer); captureTimer = 0; }
      if (bufferingTimer) { clearTimeout(bufferingTimer); bufferingTimer = 0; }
      stopLoopTicker();
      loop = null;
      loopArmed = null;
      loopDragging = null;
      loopBandDrag = null;
      loopTipFor = null;
      pinch = null;
      shortcutsOpen = false;
      generation++;
      if (activeRequest) activeRequest.cancelled = true;
      activeRequest = null;
      activeStage = '';
      desired = null;
      removePlayGuard();
      cleanups.splice(0).forEach(off => { try { off(); } catch { /* noop */ } });
      previewCache.clear();
      resetStoryboard();
      if (probe) {
        try {
          probe.pause();
          probe.removeAttribute('src');
          probe.load();
        } catch { /* gone */ }
        if (probe.parentNode) probe.parentNode.removeChild(probe);
        probe = null;
      }
      [surface, preview, loopBand, chaptersBox, loopLayer, loopTip, zoomPill, loopToast,
        resumePill, statusChip, autoplayPrompt, shortcutsOverlay, loopButton,
        speedButton].forEach(node => {
        if (node && node.parentNode) node.parentNode.removeChild(node);
      });
      progress.classList.remove('mwp-tl', 'is-hovering', 'is-scrubbing', 'has-loop', 'has-heat',
        'is-loop-dragging', 'is-band-dragging', 'is-close', 'is-pinching');
      container.classList.remove('mwp-tl-shortcuts-open');
      delete progress.dataset.mwpTimeline;
      containerControllers.delete(container);
      standaloneControllers.delete(controller);
      if (lastStandaloneController === controller) lastStandaloneController = null;
    }

    function controllerVisible() {
      if (destroyed || !container.isConnected) return false;
      try {
        if (container.closest('[hidden], [aria-hidden="true"]')) return false;
        const rect = container.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) return false;
        if (typeof window.getComputedStyle === 'function') {
          let node = container;
          for (let depth = 0; node && node.nodeType === 1 && depth < 8; depth++, node = node.parentElement) {
            const style = window.getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
          }
        }
        return true;
      } catch { return false; }
    }

    const controller = {
      teardown,
      isAlive: () => !destroyed && container.isConnected,
      isVisible: controllerVisible,
      handleExternalKey,
    };
    containerControllers.set(container, controller);
    if (canPersist) {
      standaloneControllers.add(controller);
      lastStandaloneController = controller;
      installGlobalKeys();
    }
    return controller;
  }

  // ---------------------------------------------------------------------
  // Page-level shortcuts: active only when exactly one watch player is on
  // screen and the key press started outside every player.
  // ---------------------------------------------------------------------
  function activeStandaloneController() {
    let found = null;
    let count = 0;
    standaloneControllers.forEach(controller => {
      if (count > 1) return;
      let alive = false;
      let visible = false;
      try {
        alive = controller.isAlive();
        visible = alive && controller.isVisible();
      } catch { alive = false; visible = false; }
      if (!alive || !visible) return;
      count++;
      found = controller;
    });
    return count === 1 ? found : null;
  }

  function installGlobalKeys() {
    if (globalKeysInstalled || typeof document === 'undefined') return;
    globalKeysInstalled = true;
    document.addEventListener('keydown', event => {
      if (event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      if (target && target.closest && target.closest('.plyr, .mwp-tl-shortcuts')) return;
      const controller = activeStandaloneController();
      if (!controller || typeof controller.handleExternalKey !== 'function') return;
      controller.handleExternalKey(event);
    }, true);
  }

  // ---------------------------------------------------------------------
  // Auto-discovery: SPA renders, Plyr construction, watch page
  // ---------------------------------------------------------------------
  function scan(root) {
    const scope = root && root.nodeType === 1 ? root : document;
    if (!scope.querySelectorAll) return;
    const containers = [];
    if (scope.matches && scope.matches('.plyr')) containers.push(scope);
    const found = scope.querySelectorAll('.plyr');
    for (let i = 0; i < found.length; i++) containers.push(found[i]);
    for (let i = 0; i < containers.length; i++) enhanceContainer(containers[i]);
  }

  function attach(target) {
    if (!target) { scan(document); return; }
    if (target.nodeType === 1) {
      if (target.matches && target.matches('video')) {
        const container = target.closest('.plyr');
        if (container) enhanceContainer(container);
        return;
      }
      scan(target);
      return;
    }
    if (target.media && target.media.nodeType === 1) {
      const container = target.media.closest('.plyr');
      if (container) enhanceContainer(container);
      return;
    }
    scan(document);
  }

  function cleanupRemoved(node) {
    if (!node || node.nodeType !== 1) return;
    const containers = [];
    if (node.matches && node.matches('.plyr')) containers.push(node);
    if (node.querySelectorAll) {
      const nested = node.querySelectorAll('.plyr');
      for (let i = 0; i < nested.length; i++) containers.push(nested[i]);
    }
    for (let i = 0; i < containers.length; i++) {
      const controller = containerControllers.get(containers[i]);
      if (controller) controller.teardown();
    }
  }

  let observer = null;
  let scanQueued = false;
  function queueScan() {
    if (scanQueued) return;
    scanQueued = true;
    const run = () => {
      scanQueued = false;
      scan(document);
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else window.setTimeout(run, 32);
  }

  function startObserver() {
    const target = document.documentElement;
    if (!target || observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(mutations => {
      let needScan = false;
      for (let i = 0; i < mutations.length; i++) {
        const mutation = mutations[i];
        if (mutation.type !== 'childList') continue;
        for (let j = 0; j < mutation.addedNodes.length; j++) {
          const node = mutation.addedNodes[j];
          if (!node || node.nodeType !== 1) continue;
          if ((node.matches && node.matches('.plyr, .plyr__controls, [data-plyr="seek"]'))
            || (node.querySelector && node.querySelector('.plyr, [data-plyr="seek"]'))) {
            needScan = true;
            break;
          }
        }
        for (let k = 0; k < mutation.removedNodes.length; k++) {
          cleanupRemoved(mutation.removedNodes[k]);
        }
        if (needScan) break;
      }
      if (needScan) queueScan();
    });
    observer.observe(target, { childList: true, subtree: true });
  }

  function start() {
    pruneCachedStoryboardMeta();
    startObserver();
    scan(document);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
  window.addEventListener('load', () => scan(document), { once: true });

  window.MewTimeline = {
    __mewpocket: true,
    attach,
    scan,
  };
})();
