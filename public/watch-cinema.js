/* MewPocket Cinema Watch Enhancements — Theater (T), Lights-Off (L),
 * Copy-Timestamp (Shift+C), Chapters Rail, and Shortcut Cheat Sheet (?).
 * Zero dependencies, 100% XSS-safe (textContent only).
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (document.getElementById('mwp-cinema-ready')) return;

  const marker = document.createElement('meta');
  marker.id = 'mwp-cinema-ready';
  document.head.appendChild(marker);

  const THEATER_KEY = 'mwp_theater';
  const getVideo = () => document.querySelector('video');
  const getFileName = () => {
    const v = document.querySelector('[data-mwp-file]');
    return v ? v.getAttribute('data-mwp-file') : '';
  };

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    let el = document.getElementById('mwpCinemaToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'mwpCinemaToast';
      el.className = 'watch-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2200);
  }

  function applyTheater(on) {
    document.body.classList.toggle('is-theater', Boolean(on));
    const btn = document.getElementById('mwpTheaterBtn');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    try { localStorage.setItem(THEATER_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  }

  function toggleTheater() {
    const next = !document.body.classList.contains('is-theater');
    applyTheater(next);
    showToast(next ? 'Theater mode on' : 'Theater mode off');
  }

  function toggleLights() {
    const next = !document.body.classList.contains('is-lights-off');
    document.body.classList.toggle('is-lights-off', next);
    const btn = document.getElementById('mwpLightsBtn');
    if (btn) btn.setAttribute('aria-pressed', next ? 'true' : 'false');
    showToast(next ? 'Lights dimmed (D to restore)' : 'Lights restored');
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function copyTimestampLink() {
    const v = getVideo();
    const sec = v ? Math.floor(v.currentTime || 0) : 0;
    const url = new URL(window.location.href);
    if (sec > 0) url.searchParams.set('t', String(sec));
    const text = url.toString();
    const done = () => showToast(sec > 0 ? `Copied link at ${fmtTime(sec)}` : 'Copied link');
    const fail = () => showToast(`Link ready (${fmtTime(sec)})`);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => (fallbackCopy(text) ? done() : fail()));
    } else if (fallbackCopy(text)) {
      done();
    } else {
      fail();
    }
  }

  let lastFocusBeforeModal = null;
  function closeShortcuts() {
    const modal = document.getElementById('mwpKeysModal');
    if (modal) {
      modal.remove();
      if (lastFocusBeforeModal && typeof lastFocusBeforeModal.focus === 'function') {
        try { lastFocusBeforeModal.focus(); } catch { /* ignore */ }
      }
      lastFocusBeforeModal = null;
    }
  }

  function toggleShortcuts() {
    if (document.getElementById('mwpKeysModal')) {
      closeShortcuts();
      return;
    }
    lastFocusBeforeModal = document.activeElement;
    const overlay = document.createElement('div');
    overlay.id = 'mwpKeysModal';
    overlay.className = 'watch-keys-backdrop';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Keyboard shortcuts');
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeShortcuts(); });

    const card = document.createElement('div');
    card.className = 'watch-keys-card';

    const head = document.createElement('div');
    head.className = 'watch-keys-head';
    const title = document.createElement('strong');
    title.textContent = 'Keyboard shortcuts';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'watch-keys-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close shortcuts');
    closeBtn.addEventListener('click', closeShortcuts);
    head.append(title, closeBtn);

    const grid = document.createElement('div');
    grid.className = 'watch-keys-grid';
    const pairs = [
      ['Space / K', 'Play / Pause'],
      ['← / →', 'Seek 5s–10s'],
      ['J / L', 'Seek −10s / +10s'],
      ['M', 'Mute / Unmute'],
      ['F', 'Fullscreen'],
      ['C', 'Toggle subtitles (CC)'],
      ['[ / ]', 'Nudge subtitle sync'],
      ['U', 'Video Clarity (HD Boost)'],
      ['A / B', 'Loop start / end'],
      ['T', 'Theater Mode'],
      ['D', 'Lights Off (dim page)'],
      ['Shift + C', 'Copy timestamp link'],
      ['?', 'Toggle this guide'],
      ['Esc', 'Close overlay'],
    ];
    for (const [k, desc] of pairs) {
      const row = document.createElement('div');
      row.className = 'watch-keys-row';
      const kbd = document.createElement('kbd');
      kbd.textContent = k;
      const span = document.createElement('span');
      span.textContent = desc;
      row.append(kbd, span);
      grid.appendChild(row);
    }
    card.append(head, grid);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    closeBtn.focus();
  }

  function injectTopbarControls() {
    // Topbar controls (Lights / Theater / ? / Back) intentionally omitted for a
    // cleaner cinema chrome. Keyboard shortcuts (T, L, ?, Shift+C) still work.
    const isTheater = (() => {
      try { return localStorage.getItem(THEATER_KEY) === '1'; } catch { return false; }
    })();
    if (isTheater) applyTheater(true);
  }

  async function loadChapters() {
    const fileName = getFileName();
    const fig = document.querySelector('body.watch-page figure');
    if (!fileName || !fig || document.getElementById('mwpChaptersRail')) return;
    try {
      const res = await fetch(`/api/chapters/${encodeURIComponent(fileName)}`);
      if (!res.ok) return;
      const data = await res.json();
      const chapters = Array.isArray(data && data.chapters) ? data.chapters : [];
      if (!chapters.length) return;

      const rail = document.createElement('div');
      rail.id = 'mwpChaptersRail';
      rail.className = 'watch-chapters';
      const lbl = document.createElement('span');
      lbl.className = 'watch-chapters-label';
      lbl.textContent = 'Chapters';
      rail.appendChild(lbl);

      for (const ch of chapters) {
        const start = Number(ch.start || ch.time || 0);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'watch-chapter-pill';
        const timeEl = document.createElement('span');
        timeEl.className = 'watch-chapter-time';
        timeEl.textContent = fmtTime(start);
        const nameEl = document.createElement('span');
        nameEl.textContent = String(ch.title || ch.label || `Part ${chapters.indexOf(ch) + 1}`);
        btn.append(timeEl, nameEl);
        btn.addEventListener('click', () => {
          const v = getVideo();
          if (v) {
            v.currentTime = start;
            v.play().catch(() => {});
          }
        });
        rail.appendChild(btn);
      }
      fig.appendChild(rail);
    } catch { /* non-fatal */ }
  }

  function applyStartTime() {
    const params = new URLSearchParams(window.location.search);
    const t = Number(params.get('t'));
    if (!Number.isFinite(t) || t <= 0) return;
    const v = getVideo();
    if (!v) return;
    const seek = () => {
      try { v.currentTime = t; } catch { /* ignore */ }
    };
    if (v.readyState >= 1) seek();
    else v.addEventListener('loadedmetadata', seek, { once: true });
  }

  function onKeyDown(e) {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) return;
    if (e.key === 'Escape') {
      closeShortcuts();
      return;
    }
    if (e.defaultPrevented) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); toggleTheater(); }
    else if (e.key === 'd' || e.key === 'D') { e.preventDefault(); toggleLights(); }
    else if (e.key === '?') {
      // Defer to timeline.js's shortcuts dialog when it owns the player.
      const hasTimeline = Boolean(document.querySelector('.plyr .mwp-tl'));
      if (!hasTimeline) { e.preventDefault(); toggleShortcuts(); }
    }
    else if (e.shiftKey && (e.key === 'C' || e.key === 'c')) { e.preventDefault(); copyTimestampLink(); }
  }

  function init() {
    injectTopbarControls();
    applyStartTime();
    loadChapters();
    document.addEventListener('keydown', onKeyDown);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
