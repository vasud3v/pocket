/* Optional lazy-loaded browser WASM Live CC fallback for TinyASR.
 * Only fetched when a viewer explicitly clicks "Live CC (Browser)" on a video
 * that has no server-generated subtitles yet (0 KB initial page weight).
 * Caches model packs in IndexedDB and offers optional owner save-back to
 * POST /api/subtitles/:name/upload so it only ever runs once per video.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined') return;

  const IDB_NAME = 'mwp-tinyasr-cache';
  const IDB_STORE = 'models';

  function openCache() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function getCachedModel(key) {
    try {
      const db = await openCache();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function putCachedModel(key, bytes) {
    try {
      const db = await openCache();
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(bytes, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch {
      return false;
    }
  }

  async function saveBackToServer(fileName, lang, vttContent) {
    const res = await fetch(`/api/subtitles/${encodeURIComponent(fileName)}/upload`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: lang || 'en', label: `${lang || 'Auto'} (Browser)`, content: vttContent }),
    });
    if (!res.ok) throw new Error(`Save failed (${res.status})`);
    return res.json();
  }

  function supportsWasmSimd() {
    try {
      // Minimal WASM v128.const validation probe
      return typeof WebAssembly === 'object'
        && WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
    } catch {
      return false;
    }
  }

  window.MewSubtitlesWasm = {
    supportsWasmSimd,
    getCachedModel,
    putCachedModel,
    saveBackToServer,
    demoUrl: 'https://dkaraush.github.io/tinyasr/web/',
  };
})();
