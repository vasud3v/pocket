/* MewPocket Continue Watching & Watch Later strip (100% browser-fast).
 * - Tracks playback progress on /watch/:name & /vault/watch/:name.
 * - Renders compact Continue Watching (with resume progress bar) and Watch Later
 *   rows at the top of /vault and / when entries exist.
 * - Strictly XSS-safe: all text rendered via textContent.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const HISTORY_KEY = 'mwp_watch_history';
  const LATER_KEY = 'mwp_watch_later';
  const MAX_HISTORY = 16;

  function readJson(key, fallback) {
    try {
      const val = JSON.parse(localStorage.getItem(key) || 'null');
      return val != null ? val : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ }
  }

  function fmtTime(sec) {
    const t = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const p = n => (n < 10 ? '0' + n : String(n));
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
  }

  function injectStyle() {
    if (document.getElementById('mwp-cw-style')) return;
    const s = document.createElement('style');
    s.id = 'mwp-cw-style';
    s.textContent = `
      .mwp-cw{width:min(1160px,calc(100% - 24px));margin:16px auto;padding:14px 16px;border-radius:16px;background:linear-gradient(180deg,rgba(255,255,255,.055) 0%,rgba(255,255,255,.03) 100%);border:1px solid rgba(255,255,255,.1);box-shadow:0 10px 32px rgba(0,0,0,.22);font-variant-numeric:tabular-nums}
      .mwp-cw-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
      .mwp-cw-title{margin:0;font-size:14px;font-weight:700;letter-spacing:-.01em;color:#f8f2fc;display:inline-flex;align-items:center;gap:8px}
      .mwp-cw-title::before{content:'';width:3px;height:14px;border-radius:999px;background:#f472b6}
      .mwp-cw-clear{border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:4px 10px;background:rgba(255,255,255,.04);color:rgba(255,255,255,.68);font-size:11.5px;font-weight:600;cursor:pointer;transition:background-color .15s ease,color .15s ease,border-color .15s ease}
      .mwp-cw-clear:hover,.mwp-cw-clear:focus-visible{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.26);color:#fff;outline:none}
      .mwp-cw-row{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;scroll-snap-type:x proximity;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.2) transparent}
      .mwp-cw-card{flex:0 0 205px;scroll-snap-align:start;position:relative;text-decoration:none;color:inherit;border-radius:12px;overflow:hidden;background:rgba(16,12,24,.78);border:1px solid rgba(255,255,255,.09);transition:transform .16s cubic-bezier(.22,1,.36,1),border-color .16s ease,box-shadow .16s ease}
      .mwp-cw-card:hover,.mwp-cw-card:focus-visible{transform:translateY(-2px);border-color:rgba(244,114,182,.55);box-shadow:0 12px 26px rgba(0,0,0,.38);outline:none}
      .mwp-cw-thumb{position:relative;aspect-ratio:16/9;background:radial-gradient(circle at 50% 45%,#241831,#0c0812);background-repeat:no-repeat;overflow:hidden}
      .mwp-cw-thumb::after{content:'▶';position:absolute;inset:0;display:grid;place-items:center;font-size:18px;color:#fff;background:rgba(0,0,0,.28);opacity:0;transition:opacity .16s ease}
      .mwp-cw-card:hover .mwp-cw-thumb::after,.mwp-cw-card:focus-visible .mwp-cw-thumb::after{opacity:1}
      .mwp-cw-bar{position:absolute;left:0;right:0;bottom:0;height:3.5px;background:rgba(255,255,255,.22);z-index:1}
      .mwp-cw-bar i{display:block;height:100%;background:linear-gradient(90deg,#f472b6,#f9a8d4)}
      .mwp-cw-meta{padding:8px 10px 9px}
      .mwp-cw-name{font-size:12px;font-weight:650;line-height:1.3;color:#f8f4fb;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .mwp-cw-sub{font-size:10.5px;color:rgba(255,255,255,.6);margin-top:3px}
      .mwp-cw-x{position:absolute;top:6px;right:6px;z-index:2;width:24px;height:24px;border:1px solid rgba(255,255,255,.2);border-radius:999px;background:rgba(10,8,15,.78);color:#fff;font-size:14px;line-height:1;cursor:pointer;display:grid;place-items:center;opacity:0;transition:opacity .14s ease,background-color .14s ease}
      .mwp-cw-card:hover .mwp-cw-x,.mwp-cw-card:focus-within .mwp-cw-x{opacity:1}
      .mwp-cw-x:hover,.mwp-cw-x:focus-visible{background:#ef4444;border-color:#ef4444;outline:none}
      @media (pointer:coarse){.mwp-cw-x{opacity:1}.mwp-cw-card{flex-basis:172px}}
      @media (prefers-reduced-motion:reduce){.mwp-cw-card,.mwp-cw-thumb::after,.mwp-cw-x{transition:none}}
    `;
    document.head.appendChild(s);
  }

  function recordProgress(video, fileName, title) {
    if (!video || !fileName) return;
    let lastSave = 0;
    const save = (force) => {
      const dur = Number(video.duration) || 0;
      const cur = Number(video.currentTime) || 0;
      if (cur < 3 || (dur > 0 && cur / dur > 0.96)) {
        if (dur > 0 && cur / dur > 0.96) {
          const h = readJson(HISTORY_KEY, []).filter(x => x && x.fileName !== fileName);
          writeJson(HISTORY_KEY, h);
        }
        return;
      }
      const now = Date.now();
      if (!force && now - lastSave < 5000) return;
      lastSave = now;
      const url = new URL(window.location.href);
      url.searchParams.set('t', String(Math.floor(cur)));
      const list = readJson(HISTORY_KEY, []).filter(x => x && x.fileName !== fileName);
      list.unshift({
        fileName,
        title: title || fileName,
        watchUrl: url.pathname + url.search,
        currentTime: Math.floor(cur),
        duration: Math.floor(dur),
        updatedAt: now,
      });
      writeJson(HISTORY_KEY, list.slice(0, MAX_HISTORY));
    };
    video.addEventListener('timeupdate', () => save(false));
    video.addEventListener('pause', () => save(true));
    window.addEventListener('pagehide', () => save(true));
  }

  function loadThumb(el, fileName) {
    fetch(`/api/storyboard/${encodeURIComponent(fileName)}`, { credentials: 'same-origin' })
      .then(r => (r.ok ? r.json() : null))
      .then(sm => {
        if (!sm || sm.ready === false) return;
        const sheet = sm.sheet || `/api/storyboard/${encodeURIComponent(fileName)}/sheet.jpg?i=0`;
        const cols = Math.max(1, Number(sm.cols) || 5);
        const rows = Math.max(1, Number(sm.rows) || 5);
        const tile = Number(sm.count) > 1 ? 1 : 0;
        const col = tile % cols;
        const row = Math.floor(tile / cols);
        const x = cols > 1 ? (col / (cols - 1)) * 100 : 0;
        const y = rows > 1 ? (row / (rows - 1)) * 100 : 0;
        el.style.backgroundImage = `url("${String(sheet).replace(/["\\]/g, '\\$&')}")`;
        el.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
        el.style.backgroundPosition = `${x}% ${y}%`;
      })
      .catch(() => {});
  }

  function renderStrip(host, id, headingText, list, onRemove, onClear, showProgress) {
    if (!Array.isArray(list) || !list.length) return;
    const old = document.getElementById(id);
    if (old) old.remove();
    injectStyle();

    const wrap = document.createElement('section');
    wrap.id = id;
    wrap.className = 'mwp-cw';

    const head = document.createElement('div');
    head.className = 'mwp-cw-head';
    const h = document.createElement('h2');
    h.className = 'mwp-cw-title';
    h.textContent = headingText;
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'mwp-cw-clear';
    clear.textContent = 'Clear';
    clear.addEventListener('click', () => { onClear(); wrap.remove(); });
    head.append(h, clear);

    const row = document.createElement('div');
    row.className = 'mwp-cw-row';
    for (const it of list) {
      const card = document.createElement('a');
      card.className = 'mwp-cw-card';
      card.href = it.watchUrl || (`/watch/${encodeURIComponent(it.fileName)}`);

      const thumb = document.createElement('div');
      thumb.className = 'mwp-cw-thumb';
      loadThumb(thumb, it.fileName);

      if (showProgress && it.duration > 0) {
        const pct = Math.min(100, Math.round((it.currentTime / it.duration) * 100));
        const bar = document.createElement('div');
        bar.className = 'mwp-cw-bar';
        const fill = document.createElement('i');
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);
        thumb.appendChild(bar);
      }

      const xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.className = 'mwp-cw-x';
      xBtn.setAttribute('aria-label', 'Remove');
      xBtn.textContent = '×';
      xBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onRemove(it.fileName);
        card.remove();
        if (!row.children.length) wrap.remove();
      });

      const meta = document.createElement('div');
      meta.className = 'mwp-cw-meta';
      const nm = document.createElement('div');
      nm.className = 'mwp-cw-name';
      nm.textContent = it.title || it.fileName;
      const sub = document.createElement('div');
      sub.className = 'mwp-cw-sub';
      sub.textContent = showProgress
        ? `Resume ${fmtTime(it.currentTime)}${it.duration ? ' / ' + fmtTime(it.duration) : ''}`
        : 'Saved for later';
      meta.append(nm, sub);

      card.append(thumb, xBtn, meta);
      row.appendChild(card);
    }

    wrap.append(head, row);
    host.prepend(wrap);
  }

  function init() {
    const video = document.querySelector('video.plyr-player');
    if (video && document.body.classList.contains('watch-page')) {
      const fileName = (video.dataset && video.dataset.mwpFile)
        || (window.location.pathname.match(/\/(?:vault\/)?watch\/([^/?#]+)/i) || [])[1]
        || '';
      const h1 = document.querySelector('figcaption h1, figcaption .name');
      const title = h1 ? h1.textContent.trim() : fileName;
      recordProgress(video, decodeURIComponent(fileName), title);
      return;
    }

    const host = document.querySelector('main');
    if (!host) return;
    const isVault = /^\/vault(\/|$)/i.test(window.location.pathname);
    const history = readJson(HISTORY_KEY, []).filter(x => x && (isVault ? String(x.watchUrl || '').startsWith('/vault/') : !String(x.watchUrl || '').startsWith('/vault/')));
    const later = readJson(LATER_KEY, []).filter(x => x && (isVault ? String(x.watchUrl || '').startsWith('/vault/') : !String(x.watchUrl || '').startsWith('/vault/')));

    if (later.length) {
      renderStrip(
        host,
        'mwpWatchLaterRow',
        'Watch Later',
        later,
        (fn) => writeJson(LATER_KEY, readJson(LATER_KEY, []).filter(x => x && x.fileName !== fn)),
        () => writeJson(LATER_KEY, []),
        false,
      );
    }
    if (history.length) {
      renderStrip(
        host,
        'mwpContinueRow',
        'Continue Watching',
        history,
        (fn) => writeJson(HISTORY_KEY, readJson(HISTORY_KEY, []).filter(x => x && x.fileName !== fn)),
        () => writeJson(HISTORY_KEY, []),
        true,
      );
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
