/* Shared video player for MewPocket — used identically by the album grid, the
 * dashboard modal and the standalone /files/<name> watch page.
 *
 * Chrome: a javquick-style skin (see player.css) built on Plyr's engine.
 *   [ ▶ ] [ 00:32 / 01:06:05 ]        [ vol ] [ mute ] [ gear ] [ ⛶ ]
 *   [ ─────────────────── rail ─────────────────── ]
 *
 * Plyr supplies play/pause, volume, fullscreen, the seek input and the media
 * state; this file adds the duration chip, the gear panel (speed / quality /
 * loop) and the buffering ring, and keeps the time readout zero-padded.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const QUALITY_PREF_KEY = 'mwp_quality';
  const ICON_SPRITE = '/vendor/plyr-lucide.svg?v=2';
  const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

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

  // "00:32" / "01:06:05" — zero padded, hours only when there are hours.
  function formatClock(value) {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const pad = n => (n < 10 ? '0' + n : String(n));
    return hours > 0
      ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
      : `${pad(minutes)}:${pad(seconds)}`;
  }

  function icon(id, extra) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    if (extra) for (const key of Object.keys(extra)) svg.setAttribute(key, extra[key]);
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `${ICON_SPRITE}#${id}`);
    svg.appendChild(use);
    return svg;
  }

  // ---------------------------------------------------------------------
  // Chrome: duration chip, gear button + panel, buffering ring
  // ---------------------------------------------------------------------
  function buildChrome(plyr, video) {
    const controls = plyr && plyr.elements && plyr.elements.controls;
    const root = plyr && plyr.elements && plyr.elements.container;
    if (!controls || !root) return null;

    // --- "00:32 / 01:06:05" chip --------------------------------------
    const duration = document.createElement('span');
    duration.className = 'vc-duration';
    const current = document.createElement('span');
    current.className = 'vc-duration__current';
    current.textContent = '00:00';
    const separator = document.createElement('span');
    separator.className = 'vc-duration__sep';
    separator.textContent = '/';
    const total = document.createElement('span');
    total.className = 'vc-duration__total';
    total.textContent = '00:00';
    duration.append(current, separator, total);
    const playButton = controls.querySelector('[data-plyr="play"]');
    if (playButton && playButton.nextSibling) controls.insertBefore(duration, playButton.nextSibling);
    else if (playButton) controls.appendChild(duration);
    else controls.insertBefore(duration, controls.firstChild);

    let lastCurrent = '';
    let lastTotal = '';
    let lastLabel = '';
    function syncClock() {
      const now = formatClock(video.currentTime || 0);
      if (now !== lastCurrent) { current.textContent = now; lastCurrent = now; }
      const whole = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const text = formatClock(whole);
      if (text !== lastTotal) { total.textContent = text; lastTotal = text; }
      // timeupdate fires several times a second; only touch the DOM when the
      // announced value actually changes.
      const label = `Time ${now} of ${whole > 0 ? formatClock(whole) : 'unknown'}`;
      if (label !== lastLabel) { duration.setAttribute('aria-label', label); lastLabel = label; }
    }
    syncClock();

    // --- gear pill + panel --------------------------------------------
    const settingsButton = document.createElement('button');
    settingsButton.type = 'button';
    settingsButton.className = 'vc-settings-button';
    settingsButton.setAttribute('aria-label', 'Playback settings');
    settingsButton.setAttribute('aria-haspopup', 'true');
    settingsButton.setAttribute('aria-expanded', 'false');
    settingsButton.appendChild(icon('plyr-settings'));
    const fullscreenButton = controls.querySelector('[data-plyr="fullscreen"]');
    if (fullscreenButton) controls.insertBefore(settingsButton, fullscreenButton);
    else controls.appendChild(settingsButton);

    const panel = document.createElement('div');
    panel.className = 'vc-settings-menu';
    panel.hidden = true;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Playback settings');

    const header = document.createElement('div');
    header.className = 'vc-settings-header';
    const title = document.createElement('h2');
    title.className = 'vc-settings-title';
    title.textContent = 'Speed';
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'vc-settings-close';
    closeButton.setAttribute('aria-label', 'Close playback settings');
    closeButton.appendChild(icon('plyr-close', { fill: 'none' }));
    header.append(title, closeButton);

    const speedGrid = document.createElement('div');
    speedGrid.className = 'vc-speed-options';
    speedGrid.setAttribute('role', 'group');
    speedGrid.setAttribute('aria-label', 'Playback speed');
    const speedButtons = new Map();
    for (const speed of SPEED_OPTIONS) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'vc-speed-option';
      option.textContent = speed + '×';
      option.dataset.speed = String(speed);
      option.setAttribute('aria-pressed', 'false');
      option.addEventListener('click', () => {
        try { video.playbackRate = speed; } catch { /* range unsupported */ }
        syncSpeed();
      });
      speedButtons.set(speed, option);
      speedGrid.appendChild(option);
    }

    // Optional quality row (multi-rendition / adaptive videos only).
    const qualitySection = document.createElement('div');
    qualitySection.className = 'vc-settings-section';
    qualitySection.hidden = true;
    const qualityTitle = document.createElement('h2');
    qualityTitle.className = 'vc-settings-title';
    qualityTitle.textContent = 'Quality';
    const qualityGrid = document.createElement('div');
    qualityGrid.className = 'vc-quality-options';
    qualityGrid.setAttribute('role', 'group');
    qualityGrid.setAttribute('aria-label', 'Video quality');
    qualitySection.append(qualityTitle, qualityGrid);

    // Loop: two time chips and a clear button. Tap A where the section should
    // start, tap B where it should end — the loop then runs on its own.
    const loopSection = document.createElement('div');
    loopSection.className = 'vc-settings-section';
    loopSection.hidden = true;
    const loopTitle = document.createElement('h2');
    loopTitle.className = 'vc-settings-title';
    loopTitle.textContent = 'Loop';
    const loopGrid = document.createElement('div');
    loopGrid.className = 'vc-loop-row';
    loopGrid.setAttribute('role', 'group');
    loopGrid.setAttribute('aria-label', 'Loop section');
    const loopChipA = document.createElement('button');
    loopChipA.type = 'button';
    loopChipA.className = 'vc-loop-chip';
    loopChipA.dataset.role = 'a';
    loopChipA.textContent = 'A';
    loopChipA.setAttribute('aria-label', 'Set loop start at the current time');
    const loopChipB = document.createElement('button');
    loopChipB.type = 'button';
    loopChipB.className = 'vc-loop-chip';
    loopChipB.dataset.role = 'b';
    loopChipB.textContent = 'B';
    loopChipB.setAttribute('aria-label', 'Set loop end at the current time');
    const loopClear = document.createElement('button');
    loopClear.type = 'button';
    loopClear.className = 'vc-loop-clear';
    loopClear.setAttribute('aria-label', 'Clear loop');
    loopClear.textContent = '×';
    loopGrid.append(loopChipA, loopChipB, loopClear);
    const loopHint = document.createElement('p');
    loopHint.className = 'vc-loop-hint';
    loopHint.textContent = 'Tap A, play to the end, tap B';
    loopSection.append(loopTitle, loopGrid, loopHint);

    function loopCommand(command) {
      const button = root.querySelector('.mwp-tl-loopbtn');
      if (!button) return;
      button.dispatchEvent(new CustomEvent('mwp-loop-command', { detail: command }));
    }
    loopChipA.addEventListener('click', () => loopCommand('start'));
    loopChipB.addEventListener('click', () => loopCommand('end'));
    loopClear.addEventListener('click', () => loopCommand('clear'));

    const syncLoop = detail => {
      const state = (detail && detail.state) || 'idle';
      const a = (detail && detail.a) || '';
      const b = (detail && detail.b) || '';
      loopChipA.textContent = a ? 'A ' + a : 'A';
      loopChipB.textContent = b ? 'B ' + b : 'B';
      loopChipA.classList.toggle('is-set', Boolean(a));
      loopChipB.classList.toggle('is-set', Boolean(b));
      loopSection.dataset.state = state;
      loopClear.hidden = state === 'idle';
      loopHint.textContent = state === 'active'
        ? ('Looping ' + a + ' – ' + b)
        : (state === 'armed' ? 'Now tap B where it should end' : 'Tap A, play to the end, tap B');
      loopHint.classList.toggle('is-active', state === 'active');
      loopChipA.setAttribute('aria-pressed', a ? 'true' : 'false');
      loopChipB.setAttribute('aria-pressed', b ? 'true' : 'false');
    };
    syncLoop(null);
    root.addEventListener('mwp-loop-state', event => syncLoop(event.detail));

    panel.append(header, speedGrid, qualitySection, loopSection);
    root.appendChild(panel);

    function syncSpeed() {
      const rate = Math.round((Number(video.playbackRate) || 1) * 100) / 100;
      for (const [speed, button] of speedButtons) {
        const on = Math.abs(speed - rate) < 0.01;
        button.classList.toggle('is-selected', on);
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      settingsButton.classList.toggle('is-custom-rate', Math.abs(rate - 1) > 0.01);
    }
    syncSpeed();

    let menuOpen = false;
    function setMenu(open) {
      if (menuOpen === open) return;
      menuOpen = open;
      panel.hidden = !open;
      settingsButton.setAttribute('aria-expanded', open ? 'true' : 'false');
      root.classList.toggle('plyr--vc-menu-open', open);
      if (open) {
        const selected = panel.querySelector('.vc-speed-option.is-selected, .vc-quality-option.is-selected')
          || panel.querySelector('button');
        if (selected) selected.focus();
      }
    }

    settingsButton.addEventListener('click', event => {
      event.stopPropagation();
      setMenu(!menuOpen);
    });
    closeButton.addEventListener('click', () => {
      setMenu(false);
      settingsButton.focus();
    });
    panel.addEventListener('click', event => event.stopPropagation());
    // Document capture is the earliest point in the event path, so a click
    // anywhere else while the panel is open closes it and goes no further:
    // dismissing the panel must not also pause the video or toggle
    // fullscreen on the control that happened to sit under the pointer.
    document.addEventListener('click', event => {
      if (!menuOpen) return;
      if (panel.contains(event.target) || settingsButton.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(false);
    }, true);
    document.addEventListener('keydown', event => {
      if (!menuOpen) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenu(false);
        settingsButton.focus();
        return;
      }
      // The panel is a small dialog: keep Tab inside it while it is open so
      // focus cannot wander to the controls behind.
      if (event.key !== 'Tab') return;
      const focusable = Array.from(panel.querySelectorAll('button:not([disabled])'))
        .filter(node => node.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    });

    // --- buffering ring ------------------------------------------------
    const spinner = document.createElement('div');
    spinner.className = 'vc-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    root.appendChild(spinner);

    // --- clock wiring ----------------------------------------------------
    ['timeupdate', 'seeking', 'seeked', 'loadedmetadata', 'durationchange', 'emptied', 'ratechange']
      .forEach(name => video.addEventListener(name, syncClock));
    video.addEventListener('ratechange', syncSpeed);

    return {
      panel,
      qualityGrid,
      qualitySection,
      loopSection,
      loopGrid,
      setMenu,
      syncClock,
      syncSpeed,
    };
  }

  // ---------------------------------------------------------------------
  // Quality selector (rendered inside the gear panel)
  // ---------------------------------------------------------------------
  function mountQualityControl(plyr, options, getCurrent, onChange) {
    try {
      const chrome = plyr && plyr.__vcChrome;
      if (!chrome || !Array.isArray(options) || options.length < 2) return;
      const grid = chrome.qualityGrid;
      grid.textContent = '';
      chrome.qualitySection.hidden = false;

      const buttons = [];
      const mark = value => {
        for (const button of buttons) {
          const on = String(button.dataset.value) === String(value);
          button.classList.toggle('is-selected', on);
          button.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
      };

      for (const opt of options) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'vc-quality-option';
        button.textContent = opt.label;
        button.dataset.value = String(opt.value);
        button.addEventListener('click', () => {
          const picked = options.find(o => String(o.value) === String(button.dataset.value));
          saveQuality(picked ? (String(picked.value) === '-1' ? 'auto' : picked.label.replace(/p$/, '')) : 'auto');
          onChange(button.dataset.value);
          mark(button.dataset.value);
        });
        buttons.push(button);
        grid.appendChild(button);
      }

      const saved = getSavedQuality();
      const matched = saved === 'auto'
        ? options.find(o => String(o.value) === '-1')
        : options.find(o => o.label === `${saved}p` || String(o.value) === saved);
      if (matched) {
        mark(matched.value);
        onChange(String(matched.value));
      } else {
        mark(String(getCurrent()));
      }
    } catch { /* the panel is progressive enhancement */ }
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
      const previous = video.currentSrc || video.getAttribute('src') || '';
      if (picked.url === previous) return;
      // Switching rendition is a manual src swap, so the seek position has to
      // be restored by hand. If the new copy cannot play (a missing rendition,
      // a dropped connection) put the old one back instead of leaving a dead
      // player on screen.
      const restore = () => {
        try { video.currentTime = t; } catch { /* ignore */ }
        video.playbackRate = rate;
        if (!wasPaused) video.play().catch(() => {});
      };
      const revert = () => {
        if (!previous) return;
        video.src = previous;
        video.load();
      };
      video.addEventListener('loadedmetadata', restore, { once: true });
      video.addEventListener('error', revert, { once: true });
      video.src = picked.url;
      video.load();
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
          // Fall back to the progressive copy. A player that carries its URL in
          // the src attribute (no <source> children) used to fall through here
          // and be left with a destroyed HLS session and no media at all.
          const first = video.querySelector('source');
          const fallback = (first && first.getAttribute('src')) || video.getAttribute('src') || '';
          if (fallback) {
            video.src = fallback;
            video.load();
          }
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

  // One control bar, one order, every surface: album grid card, dashboard
  // modal and the /files/<name> watch page all render this exact set.
  // The gear panel owns speed, quality and loop; the skip buttons of the
  // reference layout are omitted (double-click / arrow keys still seek 10s).
  const CONTROLS = [
    'play-large',
    'play',
    'mute',
    'volume',
    'fullscreen',
    'progress',
  ];

  const PLYR_OPTIONS = {
    controls: CONTROLS,
    speed: { selected: 1, options: SPEED_OPTIONS },
    seekTime: 10,
    iconUrl: ICON_SPRITE,
    keyboard: { global: false },
    tooltips: { controls: false, seek: false },
    invertTime: false,
  };

  // Loop controls live in the gear panel; the timeline owns the behaviour and
  // exposes it through its own (hidden) loop button.
  // The loop row only exists when the timeline layer is present (it owns the
  // A-B behaviour). Until then the section stays hidden.
  function wireLoopSection(plyr) {
    try {
      const chrome = plyr && plyr.__vcChrome;
      const loopButton = plyr && plyr.elements && plyr.elements.controls
        ? plyr.elements.controls.querySelector('.mwp-tl-loopbtn')
        : null;
      if (!chrome || !loopButton) return;
      chrome.loopSection.hidden = false;
    } catch { /* the panel is progressive enhancement */ }
  }

  function init(video) {
    if (!video || !window.Plyr) return null;
    if (video._mwpPlyr) return video._mwpPlyr;
    if (video.dataset.plyr === '1') return null;
    try {
      const plyr = new window.Plyr(video, PLYR_OPTIONS);
      video._mwpPlyr = plyr;
      video.dataset.plyr = '1';
      plyr.__vcChrome = buildChrome(plyr, video);
      attachHlsPlayer(video, plyr);
      if (window.MewTimeline) window.MewTimeline.attach(video);
      wireLoopSection(plyr);
      applyStoryboardPoster(video);
      return plyr;
    } catch {
      // Plyr failed to build: leave the native controls usable and allow a
      // later retry instead of marking the element as permanently handled.
      delete video.dataset.plyr;
      return null;
    }
  }

  // Tear a player down completely: Plyr, hls.js, the timeline enhancer and the
  // media pipeline. Used when the dashboard modal closes so the <video> stops
  // fetching and can be re-initialised if the same element is ever reused.
  function destroy(video) {
    if (!video) return;
    try { if (video._mwpHls) video._mwpHls.destroy(); } catch { /* already gone */ }
    video._mwpHls = null;
    try { if (video._mwpPlyr) video._mwpPlyr.destroy(); } catch { /* already gone */ }
    video._mwpPlyr = null;
    try { if (window.MewTimeline && window.MewTimeline.detach) window.MewTimeline.detach(video); } catch { /* optional */ }
    delete video.dataset.plyr;
    // A <video> with child <source> elements keeps loading when only the src
    // attribute is removed, so clear both and abort the pending fetches.
    try {
      video.pause();
      video.removeAttribute('src');
      video.querySelectorAll('source').forEach(node => node.remove());
      video.load();
    } catch { /* the element is already detached */ }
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

  // Keyboard shortcuts for any active watch-page or modal player. This is the
  // fallback layer: when timeline.js has enhanced the player it owns the key
  // map (and marks the event handled), so this only runs for a player that has
  // no timeline UI — otherwise every key would act twice.
  if (!window.__mwpPlayerKeys) {
    window.__mwpPlayerKeys = true;
    document.addEventListener('keydown', event => {
      if (event.defaultPrevented) return;
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (event.target && event.target.isContentEditable)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const modal = document.querySelector('.media-modal video.plyr-player');
      const video = modal || (document.body.classList.contains('watch-page') ? document.querySelector('video.plyr-player') : null);
      if (!video) return;
      if (video.closest('.plyr') && video.closest('.plyr').querySelector('.mwp-tl')) return;
      const scope = modal ? modal.closest('.media-modal') : document;
      if (typeof event.key !== 'string') return;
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
        const options = Array.from(scope.querySelectorAll('.vc-quality-option'));
        if (options.length > 1) {
          event.preventDefault();
          const index = options.findIndex(o => o.classList.contains('is-selected'));
          options[(index + 1) % options.length].click();
        }
      }
    });
  }

  window.MewPlayer = {
    init,
    scan,
    destroy,
    controls: CONTROLS,
    formatClock,
    mountQualityControl,
    attachHlsPlayer,
    attachProgressiveQuality,
  };
})();
