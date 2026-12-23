/* Shared video player initializer for MewPocket:
 * used identically by albums, the modal player (app.js), and the standalone
 * /files/<name> watch page (server.js).
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const QUALITY_PREF_KEY = 'mwp_quality';

  function getSavedQuality() {
    try {
      const saved = localStorage.getItem(QUALITY_PREF_KEY);
      if (saved) return saved;
    } catch { /* ignore */ }
    try {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (conn && (conn.saveData || /^(slow-)?2g|3g$/i.test(conn.effectiveType || ''))) return '720';
    } catch { /* ignore */ }
    return 'auto';
  }

  function saveQuality(val) {
    try { localStorage.setItem(QUALITY_PREF_KEY, String(val)); } catch { /* ignore */ }
  }

  function mountQualityControl(plyr, options, getCurrent, onChange) {
    try {
      const container = plyr && plyr.elements && plyr.elements.controls;
      if (!container || !Array.isArray(options) || options.length < 2) return;
      const existing = container.querySelector('.mwp-quality-select');
      if (existing) existing.remove();
      const select = document.createElement('select');
      select.className = 'mwp-quality-select';
      select.setAttribute('aria-label', 'Video quality');
      select.style.cssText = 'background:rgba(17,24,39,.85);color:#f9fafb;border:1px solid rgba(255,255,255,.22);border-radius:6px;padding:2px 6px;font:600 12px/1.2 system-ui,sans-serif;cursor:pointer;margin:0 4px;height:26px;';
      for (const opt of options) {
        const el = document.createElement('option');
        el.value = String(opt.value);
        el.textContent = opt.label;
        select.appendChild(el);
      }
      const saved = getSavedQuality();
      const matchedOpt = saved === 'auto'
        ? options.find(o => String(o.value) === '-1')
        : options.find(o => o.label === `${saved}p` || String(o.value) === saved);
      if (matchedOpt) {
        select.value = String(matchedOpt.value);
        onChange(select.value);
      } else {
        select.value = String(getCurrent());
      }
      select.addEventListener('change', () => {
        const picked = options.find(o => String(o.value) === String(select.value));
        saveQuality(picked ? (String(picked.value) === '-1' ? 'auto' : picked.label.replace(/p$/, '')) : 'auto');
        onChange(select.value);
      });
      const before = container.querySelector('[data-plyr="fullscreen"]') || null;
      container.insertBefore(select, before);
    } catch { /* progressive enhancement */ }
  }

  function attachProgressiveQuality(video, plyr) {
    const sources = Array.from(video.querySelectorAll('source[size]'))
      .map(s => ({ height: Number(s.getAttribute('size')) || 0, url: s.getAttribute('src') || '' }))
      .filter(s => s.height > 0 && s.url);
    const seen = new Set();
    const unique = [];
    for (const s of sources.sort((a, b) => b.height - a.height)) {
      if (seen.has(s.height)) continue;
      seen.add(s.height);
      unique.push(s);
    }
    if (unique.length < 2) return;
    const options = unique.map(u => ({ value: u.height, label: `${u.height}p` }));
    const activeUrl = video.currentSrc || video.getAttribute('src') || unique[0].url;
    const current = (unique.find(u => activeUrl && activeUrl.includes(u.url)) || unique[0]).height;
    mountQualityControl(plyr, options, () => current, val => {
      const picked = unique.find(u => String(u.height) === String(val));
      if (!picked) return;
      const t = video.currentTime || 0;
      const rate = video.playbackRate || 1;
      const wasPaused = video.paused;
      video.src = picked.url;
      video.load();
      video.addEventListener('loadedmetadata', () => {
        try { video.currentTime = t; } catch { /* ignore */ }
        video.playbackRate = rate;
        if (!wasPaused) video.play().catch(() => {});
      }, { once: true });
    });
  }

  function attachHlsPlayer(video, plyr) {
    const master = video.getAttribute('data-hls');
    if (!master) {
      if (plyr) attachProgressiveQuality(video, plyr);
      return;
    }
    const Hls = window.Hls;
    if (Hls && Hls.isSupported()) {
      try {
        const hls = new Hls({ maxBufferLength: 30, backBufferLength: 30 });
        hls.loadSource(master);
        hls.attachMedia(video);
        video._mwpHls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const levels = (hls.levels || [])
            .map((lvl, idx) => ({ idx, height: Number(lvl && lvl.height) || 0 }))
            .filter(l => l.height > 0);
          const byHeight = new Map();
          for (const l of levels) {
            if (!byHeight.has(l.height)) byHeight.set(l.height, l.idx);
          }
          const sorted = Array.from(byHeight.entries()).sort((a, b) => b[0] - a[0]);
          if (sorted.length < 2) return;
          const options = [
            { value: -1, label: 'Auto' },
            ...sorted.map(([height, idx]) => ({ value: idx, label: `${height}p` })),
          ];
          mountQualityControl(plyr, options, () => hls.currentLevel, val => {
            const idx = Number(val);
            hls.currentLevel = Number.isFinite(idx) ? idx : -1;
          });
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (!data || !data.fatal) return;
          try { hls.destroy(); } catch { /* already gone */ }
          video._mwpHls = null;
          const first = video.querySelector('source');
          if (first) video.src = first.getAttribute('src');
          video.load();
          if (plyr) attachProgressiveQuality(video, plyr);
        });
      } catch {
        if (plyr) attachProgressiveQuality(video, plyr);
      }
    } else if (video.canPlayType && video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = master;
    } else if (plyr) {
      attachProgressiveQuality(video, plyr);
    }
  }

  function init(video, opts) {
    if (!video || video.dataset.plyr === '1' || !window.Plyr) return null;
    video.dataset.plyr = '1';
    try {
      const plyr = new window.Plyr(video, {
        // Exact same control bar everywhere: albums, modal, and /files/<name> watch page.
        controls: ['play-large', 'current-time', 'duration', 'mute', 'volume', 'settings', 'fullscreen', 'progress'],
        speed: { selected: 1, options: [0.5, 0.75, 1, 1.25, 1.5, 2] },
        seekTime: 10,
        iconUrl: '/vendor/plyr-lucide.svg?v=2',
        keyboard: { global: false },
        tooltips: { controls: true, seek: true },
        invertTime: false,
      });
      attachHlsPlayer(video, plyr);
      if (window.MewTimeline) window.MewTimeline.attach(video);
      applyStoryboardPoster(video);
      return plyr;
    } catch {
      return null;
    }
  }

  // Reuse an already-generated storyboard sprite sheet tile as the video's
  // initial poster frame (zero extra ffmpeg work or HF storage).
  function applyStoryboardPoster(video) {
    try {
      if (!video || video.getAttribute('poster')) return;
      const name = (video.getAttribute('data-mwp-file') || '').trim();
      if (!name) return;
      fetch(`/api/storyboard/${encodeURIComponent(name)}`, { cache: 'force-cache' })
        .then(res => (res.status === 200 ? res.json() : null))
        .then(meta => {
          if (!meta || video.getAttribute('poster')) return;
          const sheetUrl = Array.isArray(meta.sheets) && meta.sheets[0]
            ? meta.sheets[0]
            : (meta.sheetUrl || `/api/storyboard/${encodeURIComponent(name)}/sheet.jpg?i=0${meta.version ? `&v=${encodeURIComponent(meta.version)}` : ''}`);
          const cols = Math.max(1, Number(meta.cols) || 5);
          const rows = Math.max(1, Number(meta.rows) || 5);
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            try {
              const tw = Math.floor(img.naturalWidth / cols);
              const th = Math.floor(img.naturalHeight / rows);
              if (!(tw > 0 && th > 0)) return;
              // Pick tile 1 (slightly past frame 0 to avoid black intro frames).
              const tileIdx = cols * rows > 2 ? 1 : 0;
              const cx = (tileIdx % cols) * tw;
              const cy = Math.floor(tileIdx / cols) * th;
              const canvas = document.createElement('canvas');
              canvas.width = tw;
              canvas.height = th;
              canvas.getContext('2d').drawImage(img, cx, cy, tw, th, 0, 0, tw, th);
              if (!video.getAttribute('poster')) {
                video.setAttribute('poster', canvas.toDataURL('image/jpeg', 0.85));
              }
            } catch { /* cross-origin canvas fallback ignored */ }
          };
          img.src = sheetUrl;
        })
        .catch(() => {});
    } catch { /* poster is progressive enhancement */ }
  }

  function scan(root) {
    (root || document).querySelectorAll('video.plyr-player:not([data-plyr])').forEach(v => init(v));
  }

  // Keyboard shortcuts for any active watch-page or modal player.
  if (!window.__mwpPlayerKeys) {
    window.__mwpPlayerKeys = true;
    document.addEventListener('keydown', event => {
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (event.target && event.target.isContentEditable)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const modal = document.querySelector('.media-modal video.plyr-player');
      const video = modal || (document.body.classList.contains('watch-page') ? document.querySelector('video.plyr-player') : null);
      if (!video) return;
      const scope = modal ? modal.closest('.media-modal') : document;
      const key = event.key.toLowerCase();
      if (key === 'k') {
        event.preventDefault();
        if (video.paused) video.play().catch(() => {}); else video.pause();
      } else if (key === 'j') {
        event.preventDefault();
        video.currentTime = Math.max(0, (video.currentTime || 0) - 10);
      } else if (key === 'l') {
        event.preventDefault();
        video.currentTime = Math.min(video.duration || Infinity, (video.currentTime || 0) + 10);
      } else if (key === 'm') {
        event.preventDefault();
        video.muted = !video.muted;
      } else if (key === 'f') {
        event.preventDefault();
        const fsBtn = scope.querySelector('[data-plyr="fullscreen"]');
        if (fsBtn) fsBtn.click();
      } else if (key === 'q') {
        const sel = scope.querySelector('.mwp-quality-select');
        if (sel && sel.options.length > 1) {
          event.preventDefault();
          sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length;
          sel.dispatchEvent(new Event('change'));
        }
      }
    });
  }

  window.MewPlayer = { init, scan, mountQualityControl, attachHlsPlayer, attachProgressiveQuality };
})();
