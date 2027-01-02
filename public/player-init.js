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
  const SPEED_PREF_KEY = 'mwp_speed';
  const VOLUME_PREF_KEY = 'mwp_volume';
  const MUTED_PREF_KEY = 'mwp_muted';
  const AUTOPLAY_PREF_KEY = 'mwp_autoplay';
  const ICON_SPRITE = '/vendor/plyr-lucide.svg?v=b53efbf51de9';
  const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

  function readPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : v;
    } catch { return fallback; }
  }
  function writePref(key, val) {
    try { localStorage.setItem(key, String(val)); } catch { /* ignore */ }
  }
  function isAutoplayOn() {
    return readPref(AUTOPLAY_PREF_KEY, '1') !== '0';
  }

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
      const rawDur = Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : (Number.isFinite(video._mwpDuration) && video._mwpDuration > 0 ? video._mwpDuration : 0);
      const text = rawDur > 0 ? formatClock(rawDur) : '--:--';
      if (text !== lastTotal) { total.textContent = text; lastTotal = text; }
      // timeupdate fires several times a second; only touch the DOM when the
      // announced value actually changes.
      const label = `Time ${now} of ${rawDur > 0 ? formatClock(rawDur) : 'unknown'}`;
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
    title.className = 'vc-settings-heading';
    title.textContent = 'Playback settings';
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'vc-settings-close';
    closeButton.setAttribute('aria-label', 'Close playback settings');
    closeButton.appendChild(icon('plyr-close', { fill: 'none' }));
    header.append(title, closeButton);

    // Speed section: wrapper with its own title, like the other sections.
    const speedSection = document.createElement('div');
    speedSection.className = 'vc-settings-section';
    const speedTitle = document.createElement('h2');
    speedTitle.className = 'vc-settings-title';
    speedTitle.textContent = 'Speed';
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
        writePref(SPEED_PREF_KEY, speed);
        syncSpeed();
      });
      speedButtons.set(speed, option);
      speedGrid.appendChild(option);
    }
    speedSection.append(speedTitle, speedGrid);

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

    // Subtitles / CC section (populated asynchronously by subtitles-ui.js)
    const ccSection = document.createElement('div');
    ccSection.className = 'vc-settings-section vc-cc-section';
    ccSection.hidden = true;
    if (window.MewSubtitles && typeof window.MewSubtitles.mount === 'function') {
      try { window.MewSubtitles.mount(root, video, ccSection); } catch { /* optional */ }
    }

    // Enhance / GPU Upscaler section (populated by upscaler.js)
    const upscaleSection = document.createElement('div');
    upscaleSection.className = 'vc-settings-section vc-upscale-section';
    upscaleSection.hidden = true;
    if (window.MewUpscaler && typeof window.MewUpscaler.attach === 'function') {
      try { window.MewUpscaler.attach(root, video, upscaleSection); } catch { /* optional */ }
    }

    // Autoplay toggle inside the gear panel (watch pages)
    const autoplaySection = document.createElement('div');
    autoplaySection.className = 'vc-settings-section vc-autoplay-section';
    const autoplayTitle = document.createElement('h2');
    autoplayTitle.className = 'vc-settings-title';
    autoplayTitle.textContent = 'Up next';
    const autoplayBtn = document.createElement('button');
    autoplayBtn.type = 'button';
    autoplayBtn.className = 'vc-speed-option vc-autoplay-toggle';
    const syncAutoplay = () => {
      const on = isAutoplayOn();
      autoplayBtn.textContent = on ? 'Autoplay: On' : 'Autoplay: Off';
      autoplayBtn.classList.toggle('is-selected', on);
      autoplayBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    };
    autoplayBtn.addEventListener('click', () => {
      writePref(AUTOPLAY_PREF_KEY, isAutoplayOn() ? '0' : '1');
      syncAutoplay();
    });
    syncAutoplay();
    autoplaySection.append(autoplayTitle, autoplayBtn);

    panel.append(header, speedSection, qualitySection, ccSection, upscaleSection, loopSection, autoplaySection);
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
        // Fetch the first fragment immediately, cap startup quality to player
        // size, offload demuxing to a worker, and auto-recover from tiny .ts
        // timestamp gaps so playback starts fast and stops stalling.
        const hls = new Hls({
          startFragPrefetch: true,
          enableWorker: true,
          lowLatencyMode: false,
          capLevelToPlayerSize: true,
          maxBufferLength: 45,
          maxMaxBufferLength: 90,
          backBufferLength: 30,
          maxBufferHole: 0.5,
          nudgeOffset: 0.1,
          nudgeMaxRetry: 5,
          fragLoadingMaxRetry: 4,
          fragLoadingRetryDelay: 350,
        });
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
    fullscreen: { enabled: true, fallback: true, iosNative: true },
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

  function isMpegTsSource(video) {
    if (!video || video._mwpMpegTsFailed || video.hasAttribute('data-hls')) return false;
    // Check the actual stream URL / <source> FIRST: if a converted .mp4/.webm
    // derivative is already being served for a file originally named *.ts,
    // NEVER hijack it with mpegts.js!
    const srcEl = video.querySelector('source[src]');
    const url = String((srcEl && srcEl.getAttribute('src')) || video.getAttribute('src') || video.src || '').split(/[?#]/)[0];
    if (url && !url.startsWith('blob:')) {
      if (/\.(mp4|m4v|webm|mov|ogv)$/i.test(url)) return false;
      if (/\.(ts|mts|m2ts)$/i.test(url)) return true;
    }
    if (srcEl) {
      const sType = String(srcEl.getAttribute('type') || '').toLowerCase();
      if (/^video\/(mp4|webm|ogg|quicktime)/.test(sType)) return false;
      if (sType === 'video/mp2t' || sType === 'video/mpeg2-ts' || sType === 'video/ts') return true;
    }
    // Only fall back to dataset hints when the stream URL has no extension
    // (e.g. Vault signed /vault/stream/<token> URLs).
    const mime = String(video.dataset.mime || '').toLowerCase();
    if (/^video\/(mp4|webm|ogg|quicktime)/.test(mime)) return false;
    if (mime === 'video/mp2t' || mime === 'video/mpeg2-ts' || mime === 'video/ts') return true;
    const file = String(video.dataset.mwpFile || '').toLowerCase();
    const orig = String(video.dataset.originalName || '').toLowerCase();
    return /\.(ts|mts|m2ts)$/i.test(file) || /\.(ts|mts|m2ts)$/i.test(orig);
  }

  function resolveMpegTsUrl(video) {
    let raw = '';
    const attrSrc = video.getAttribute('src');
    if (attrSrc && !attrSrc.startsWith('blob:')) raw = attrSrc;
    else {
      const srcEl = video.querySelector('source[src]');
      if (srcEl) raw = srcEl.getAttribute('src') || '';
      else {
        const propSrc = video.src || '';
        raw = propSrc && !propSrc.startsWith('blob:') ? propSrc : '';
      }
    }
    if (!raw) return '';
    // Force same-origin proxy on Vault ticket URLs so mpegts.js fetch() never
    // hits a cross-origin CORS block from a 307 redirect to Hugging Face.
    if (/\/vault\/media\//.test(raw) && !/[?&]proxy=1(?:&|$)/.test(raw)) {
      raw += (raw.includes('?') ? '&' : '?') + 'proxy=1';
    }
    return raw;
  }

  function destroyMpegTsPlayer(video) {
    if (!video || !video._mwpMpegTs) return;
    try {
      video._mwpMpegTs.pause();
      video._mwpMpegTs.unload();
      video._mwpMpegTs.detachMediaElement();
      video._mwpMpegTs.destroy();
    } catch { /* already gone */ }
    video._mwpMpegTs = null;
  }

  function attachMpegTsPlayer(video) {
    if (!video || video._mwpMpegTs) return false;
    if (!isMpegTsSource(video)) return false;
    if (!window.mpegts || typeof window.mpegts.isSupported !== 'function' || !window.mpegts.isSupported()) {
      return false;
    }
    const url = resolveMpegTsUrl(video);
    if (!url) return false;
    try {
      const player = window.mpegts.createPlayer({
        type: 'mpegts',
        url,
        isLive: false,
        hasAudio: true,
        hasVideo: true,
      }, {
        // Same-thread remux avoids blob-worker CSP/mobile edge cases and keeps seeking snappy.
        enableWorker: false,
        enableStashBuffer: true,
        stashInitialSize: 512 * 1024,
        lazyLoad: true,
        lazyLoadMaxDuration: 180,
      });
      player.attachMediaElement(video);
      player.load();
      player.on(window.mpegts.Events.MEDIA_INFO, info => {
        const ms = Number(info && info.duration);
        if (Number.isFinite(ms) && ms > 0) {
          video._mwpDuration = ms / 1000;
          video.dispatchEvent(new Event('durationchange'));
        }
      });
      player.on(window.mpegts.Events.ERROR, (errType, errDetail) => {
        console.warn('[player] mpegts.js error:', errType, errDetail);
        if (video._mwpMpegTs !== player) return;
        const fatal = errType === window.mpegts.ErrorTypes.MEDIA_ERROR
          || errType === window.mpegts.ErrorTypes.NETWORK_ERROR;
        if (!fatal) return;
        video._mwpMpegTsFailed = true;
        destroyMpegTsPlayer(video);
        // Restore raw URL once so native playback (e.g. Safari) or the UI
        // error handler can take over cleanly instead of freezing black.
        try {
          video.src = url;
          video.load();
        } catch { /* noop */ }
      });
      video._mwpMpegTs = player;
      return true;
    } catch (err) {
      console.warn('[player] mpegts.js init failed:', err && err.message || err);
      video._mwpMpegTsFailed = true;
      return false;
    }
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
      // Guarantee fullscreen works even if Plyr's container call is blocked
      // inside a modal <dialog> top layer or headless/restricted browsers.
      const fsBtn = plyr.elements && plyr.elements.controls && plyr.elements.controls.querySelector('[data-plyr="fullscreen"]');
      if (fsBtn) {
        const container = plyr.elements && plyr.elements.container;
        const setFallbackFs = (active) => {
          if (!container) return;
          container.classList.toggle('plyr--fullscreen-fallback', active);
          container.classList.toggle('plyr--fullscreen-active', active);
          fsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        };
        document.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape' && container && container.classList.contains('plyr--fullscreen-fallback')) {
            setFallbackFs(false);
          }
        });
        fsBtn.addEventListener('click', () => {
          const hadNative = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
          const hadFallback = Boolean(container && container.classList.contains('plyr--fullscreen-fallback'));
          if (hadFallback) {
            setFallbackFs(false);
            return;
          }
          if (hadNative) return;
          setTimeout(() => {
            try {
              const isNative = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
              const isFallback = Boolean(container && container.classList.contains('plyr--fullscreen-fallback'));
              if (!isNative && !isFallback && container) {
                setFallbackFs(true);
              }
            } catch { /* noop */ }
          }, 120);
        });
      }
      if (!attachMpegTsPlayer(video)) {
        attachHlsPlayer(video, plyr);
      }
      if (window.MewTimeline) window.MewTimeline.attach(video);
      wireLoopSection(plyr);
      applyStoryboardPoster(video);

      // Restore saved playback speed, volume, and mute preferences.
      const savedSpeed = Number(readPref(SPEED_PREF_KEY, '1'));
      if (SPEED_OPTIONS.includes(savedSpeed) && savedSpeed !== 1) {
        try { video.playbackRate = savedSpeed; } catch { /* ignore */ }
      }
      const savedVol = readPref(VOLUME_PREF_KEY, null);
      if (savedVol !== null) {
        const vol = Number(savedVol);
        if (Number.isFinite(vol) && vol >= 0 && vol <= 1) {
          try { video.volume = vol; } catch { /* ignore */ }
        }
      }
      if (readPref(MUTED_PREF_KEY, '0') === '1') {
        try { video.muted = true; } catch { /* ignore */ }
      }
      video.addEventListener('ratechange', () => writePref(SPEED_PREF_KEY, video.playbackRate));
      video.addEventListener('volumechange', () => {
        writePref(VOLUME_PREF_KEY, video.volume);
        writePref(MUTED_PREF_KEY, video.muted ? '1' : '0');
      });

      // Inline "Reconnecting…" pill for brief network / 503 blips.
      const playerRoot = plyr && plyr.elements && plyr.elements.container;
      if (playerRoot) {
        let retryPill = null;
        let retryTimer = null;
        const showReconnecting = (msg) => {
          if (!retryPill) {
            retryPill = document.createElement('div');
            retryPill.className = 'mwp-retry-pill';
            retryPill.setAttribute('role', 'status');
            retryPill.setAttribute('aria-live', 'polite');
            playerRoot.appendChild(retryPill);
          }
          retryPill.textContent = msg || 'Reconnecting…';
          retryPill.classList.add('is-visible');
        };
        const hideReconnecting = () => {
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
          if (retryPill) retryPill.classList.remove('is-visible');
        };
        video.addEventListener('playing', hideReconnecting);
        video.addEventListener('canplay', hideReconnecting);
        video.addEventListener('error', () => {
          showReconnecting('Connection interrupted — retrying…');
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            if (video.error) {
              const t = video.currentTime || 0;
              if (video._mwpHls && typeof video._mwpHls.startLoad === 'function') {
                video._mwpHls.startLoad(t);
              } else {
                try { video.load(); if (t > 1) video.currentTime = t; } catch { /* ignore */ }
              }
            }
          }, 3000);
        });
        if (video._mwpHls && window.Hls && window.Hls.Events) {
          video._mwpHls.on(window.Hls.Events.ERROR, (_, data) => {
            if (data && data.type === window.Hls.ErrorTypes.NETWORK_ERROR && !data.fatal) {
              showReconnecting('Reconnecting…');
            }
          });
        }
      }

      // Auto-play next video overlay (5s cancelable countdown) on watch pages.
      if (playerRoot && document.body.classList.contains('watch-page')) {
        let upNextEl = null;
        let upNextTimer = null;
        const clearUpNext = () => {
          if (upNextTimer) { clearInterval(upNextTimer); upNextTimer = null; }
          if (upNextEl) { upNextEl.remove(); upNextEl = null; }
        };
        video.addEventListener('play', clearUpNext);
        video.addEventListener('ended', () => {
          if (!isAutoplayOn()) return;
          const nextCard = document.querySelector('.mwp-rec-card[href]');
          if (!nextCard) return;
          const href = nextCard.getAttribute('href');
          const titleEl = nextCard.querySelector('.mwp-rec-name');
          const nextTitle = titleEl ? titleEl.textContent.trim() : 'Next video';
          clearUpNext();

          let secs = 5;
          upNextEl = document.createElement('div');
          upNextEl.className = 'mwp-upnext';
          const label = document.createElement('div');
          label.className = 'mwp-upnext-label';
          label.textContent = `Up next in ${secs}s`;
          const name = document.createElement('div');
          name.className = 'mwp-upnext-title';
          name.textContent = nextTitle;
          const actions = document.createElement('div');
          actions.className = 'mwp-upnext-actions';
          const playNow = document.createElement('a');
          playNow.href = href;
          playNow.className = 'mwp-upnext-play';
          playNow.textContent = 'Play now';
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'mwp-upnext-cancel';
          cancel.textContent = 'Cancel';
          cancel.addEventListener('click', clearUpNext);
          actions.append(playNow, cancel);
          upNextEl.append(label, name, actions);
          playerRoot.appendChild(upNextEl);

          upNextTimer = setInterval(() => {
            secs -= 1;
            if (secs <= 0) {
              clearUpNext();
              window.location.href = href;
            } else {
              label.textContent = `Up next in ${secs}s`;
            }
          }, 1000);
        });
      }

      // Double-click / double-tap left or right third of the video to seek ±10s.
      const seekContainer = plyr && plyr.elements && plyr.elements.container;
      if (seekContainer && document.body.classList.contains('watch-page')) {
        let rippleEl = null;
        let rippleTimer = null;
        const showRipple = (dir) => {
          if (!rippleEl) {
            rippleEl = document.createElement('div');
            rippleEl.className = 'mwp-seek-ripple';
            rippleEl.setAttribute('aria-hidden', 'true');
            seekContainer.appendChild(rippleEl);
          }
          rippleEl.classList.toggle('is-left', dir < 0);
          rippleEl.classList.toggle('is-right', dir > 0);
          rippleEl.textContent = dir < 0 ? '« 10s' : '10s »';
          rippleEl.classList.add('is-visible');
          if (rippleTimer) clearTimeout(rippleTimer);
          rippleTimer = setTimeout(() => { if (rippleEl) rippleEl.classList.remove('is-visible'); }, 650);
        };
        seekContainer.addEventListener('dblclick', (ev) => {
          if (ev.target && ev.target.closest && ev.target.closest('.plyr__controls, .vc-settings-menu, .mwp-upscale-divider')) return;
          const rect = seekContainer.getBoundingClientRect();
          if (!rect.width) return;
          const ratio = (ev.clientX - rect.left) / rect.width;
          if (ratio < 0.35) {
            ev.preventDefault();
            ev.stopPropagation();
            video.currentTime = Math.max(0, (video.currentTime || 0) - 10);
            showRipple(-1);
          } else if (ratio > 0.65) {
            ev.preventDefault();
            ev.stopPropagation();
            video.currentTime = Math.min(video.duration || Infinity, (video.currentTime || 0) + 10);
            showRipple(1);
          }
        }, true);
      }
      // Let the service worker warm the 4 MiB aligned chunks for the video the
      // viewer is actually on. This runs after the first playback range has
      // had time to start, and the worker yields to active range requests, so
      // prefetch cannot starve playback.
      schedulePrefetch(video);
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
    try { if (video._mwpUpscaler && typeof video._mwpUpscaler.destroy === 'function') video._mwpUpscaler.destroy(); } catch { /* already gone */ }
    video._mwpUpscaler = null;
    destroyMpegTsPlayer(video);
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
  // initial poster frame (zero extra ffmpeg work or HF storage). Storyboards
  // render in the background, so the sheet may still be pending (202) or not
  // written yet (404) when the player appears. Retry a few times, bounded to
  // roughly 14 seconds, and never block player setup on the result.
  const POSTER_RETRY_MS = [900, 1800, 3500, 3500, 4000];

  function applyStoryboardPoster(video) {
    try {
      if (!video || video.getAttribute('poster')) return;
      const name = (video.getAttribute('data-mwp-file') || '').trim();
      if (!name) return;
      let attempt = 0;

      const scheduleRetry = () => {
        if (video.getAttribute('poster')) return;
        const delay = POSTER_RETRY_MS[attempt++];
        if (delay == null) return;
        setTimeout(tryMeta, delay);
      };

      // Show the full 5x5 storyboard sheet directly as the player poster
      // (Streamtape / Doodstream contact-sheet style) — zero canvas cropping
      // overhead and zero extra storage or network requests.
      const setPoster = (url, meta, isMosaic) => {
        if (!url || video.getAttribute('poster')) return;
        video.setAttribute('poster', url);
        try {
          const plyr = video._mwpPlyr;
          const posterEl = plyr && plyr.elements && plyr.elements.poster;
          if (posterEl) {
            posterEl.style.backgroundImage = `url("${String(url).replace(/["\\]/g, '\\$&')}")`;
            posterEl.style.backgroundSize = 'cover';
            posterEl.style.backgroundRepeat = 'no-repeat';
            posterEl.style.backgroundPosition = 'center';
          }
          const container = plyr && plyr.elements && plyr.elements.container;
          if (container) container.classList.toggle('is-mosaic', Boolean(isMosaic));
        } catch { /* ignore */ }
      };

      const trySheet = meta => {
        if (video.getAttribute('poster')) return;
        const sheetUrl = (Array.isArray(meta.sheets) && meta.sheets[0])
          || meta.sheet
          || `/api/storyboard/${encodeURIComponent(name)}/sheet.jpg?i=0${meta.version ? `&v=${encodeURIComponent(meta.version)}` : ''}`;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => setPoster(sheetUrl, meta, true);
        // Stop on sheet error when metadata already reported ready to avoid
        // repeating 404 requests for a missing sprite sheet.
        img.onerror = () => {};
        img.src = sheetUrl;
      };

      const tryPoster = (posterUrl, fallbackMeta) => {
        if (video.getAttribute('poster')) return;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => setPoster(posterUrl, fallbackMeta, false);
        img.onerror = () => {
          if (fallbackMeta) trySheet(fallbackMeta);
        };
        img.src = posterUrl;
      };

      const tryMeta = async () => {
        if (video.getAttribute('poster')) return;
        try {
          const res = await fetch(`/api/storyboard/${encodeURIComponent(name)}`, { cache: 'no-cache' });
          if (res.status === 200) {
            const meta = await res.json();
            if (meta && meta.ready !== false) {
              // Prefer the full 5x5 storyboard sheet over a single poster frame.
              if (meta.sheet || (Array.isArray(meta.sheets) && meta.sheets[0])) {
                trySheet(meta);
              } else if (meta.poster === true && meta.posterUrl) {
                tryPoster(meta.posterUrl, meta);
              }
              return;
            }
            if (meta && (meta.status === 'unavailable' || meta.status === 'missing')) return;
          } else if (res.status !== 202 && res.status < 500) {
            return; // 404 (missing/unavailable) or other 4xx will not become ready
          }
        } catch { /* network hiccup: retry below */ }
        scheduleRetry();
      };

      tryMeta();
    } catch { /* poster is progressive enhancement */ }
  }

  // Warm the service worker's 4 MiB chunk cache for the video that is playing.
  // It preserves the worker contract: an HLS master (if one exists) with the
  // progressive URL as fallback, otherwise just the progressive URL. saveData
  // and slow 2G connections skip prefetch entirely.
  function schedulePrefetch(video) {
    try {
      if (!video || video._mwpPrefetchScheduled) return;
      video._mwpPrefetchScheduled = true;
      const hls = video.getAttribute('data-hls') || '';
      const firstSource = video.querySelector('source');
      const progressive = (firstSource && firstSource.getAttribute('src')) || video.getAttribute('src') || '';
      if (!hls && !progressive) return;
      const nav = navigator;
      if (!nav || !nav.serviceWorker) return;
      const conn = nav.connection || nav.mozConnection || nav.webkitConnection;
      if (conn && (conn.saveData || /(^|-)2g$/.test(conn.effectiveType || ''))) return;
      setTimeout(async () => {
        try {
          const registration = await nav.serviceWorker.ready;
          const worker = registration.active || nav.serviceWorker.controller;
          if (!worker) return;
          if (hls) worker.postMessage({ type: 'mewpocket-prefetch-hls', url: hls, fallback: progressive });
          else worker.postMessage({ type: 'mewpocket-prefetch', url: progressive });
        } catch { /* offline or SW disabled */ }
      }, 1200);
    } catch { /* prefetch is optional */ }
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
    let keyToastTimer = null;
    const showKeyToast = (video, msg) => {
      try {
        const host = video && video.closest && video.closest('.plyr');
        if (!host) return;
        let el = host.querySelector('.mwp-key-toast');
        if (!el) {
          el = document.createElement('div');
          el.className = 'mwp-key-toast';
          el.setAttribute('role', 'status');
          el.setAttribute('aria-live', 'polite');
          host.appendChild(el);
        }
        el.textContent = msg;
        el.classList.add('is-visible');
        if (keyToastTimer) clearTimeout(keyToastTimer);
        keyToastTimer = setTimeout(() => el.classList.remove('is-visible'), 1100);
      } catch { /* ignore */ }
    };
    document.addEventListener('keydown', event => {
      if (event.defaultPrevented) return;
      const tag = (event.target && event.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (event.target && event.target.isContentEditable)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const modal = document.querySelector('.media-modal video.plyr-player, #playerDialog[open] video.plyr-player, .mwp-player-shell video.plyr-player');
      const video = modal || (document.body.classList.contains('watch-page') ? document.querySelector('video.plyr-player') : null);
      if (!video) return;
      if (typeof event.key !== 'string') return;
      const key = event.key.toLowerCase();
      // Companion keys (CC toggle, subtitle sync nudge, Video Clarity) are not
      // handled by timeline.js, so let them work even when .mwp-tl is active.
      if (key === 'c' && video._mwpSubtitles) {
        event.preventDefault();
        video._mwpSubtitles.toggle();
        showKeyToast(video, 'Subtitles toggled');
        return;
      } else if (key === '[' && video._mwpSubtitles) {
        event.preventDefault();
        video._mwpSubtitles.nudgeOffset(-0.5);
        showKeyToast(video, 'Sync −0.5s');
        return;
      } else if (key === ']' && video._mwpSubtitles) {
        event.preventDefault();
        video._mwpSubtitles.nudgeOffset(0.5);
        showKeyToast(video, 'Sync +0.5s');
        return;
      } else if (key === 'u' && video._mwpUpscaler) {
        event.preventDefault();
        video._mwpUpscaler.cycle();
        const mode = video._mwpUpscaler.getMode ? video._mwpUpscaler.getMode() : '';
        showKeyToast(video, mode === 'cas' ? 'HD Boost: On' : (mode === 'crisp' ? 'Sharpen: On' : 'Video Clarity: Off'));
        return;
      }
      if (video.closest('.plyr') && video.closest('.plyr').querySelector('.mwp-tl')) return;
      const scope = modal ? (modal.closest('.media-modal, #playerDialog, .mwp-player-shell') || document) : document;
      if (key === 'k') {
        event.preventDefault();
        if (video.paused) video.play().catch(() => {}); else video.pause();
      } else if (key === 'j') {
        event.preventDefault();
        video.currentTime = Math.max(0, (video.currentTime || 0) - 10);
        showKeyToast(video, '« 10s');
      } else if (key === 'l') {
        event.preventDefault();
        video.currentTime = Math.min(video.duration || Infinity, (video.currentTime || 0) + 10);
        showKeyToast(video, '10s »');
      } else if (key === 'm') {
        event.preventDefault();
        video.muted = !video.muted;
        showKeyToast(video, video.muted ? 'Muted' : 'Unmuted');
      } else if (key === 'f') {
        event.preventDefault();
        const fsBtn = scope.querySelector('[data-plyr="fullscreen"]');
        if (fsBtn) fsBtn.click();
      } else if (key === 'q') {
        const options = Array.from(scope.querySelectorAll('.vc-quality-option'));
        if (options.length > 1) {
          event.preventDefault();
          const index = options.findIndex(o => o.classList.contains('is-selected'));
          const next = options[(index + 1) % options.length];
          next.click();
          showKeyToast(video, `Quality: ${next.textContent}`);
        }
      }
    });
  }

  // Global mount helper: creates a single unified player inside any container
  // across Dashboard, Albums, Vault, and standalone watch pages.
  function mount(container, opts = {}) {
    if (!container) return null;
    container.classList.add('mwp-player-shell');
    const video = document.createElement('video');
    video.className = 'plyr-player';
    video.setAttribute('controls', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('preload', opts.preload || 'metadata');
    if (opts.fileName) video.dataset.mwpFile = String(opts.fileName);
    if (opts.hlsUrl) video.dataset.hls = String(opts.hlsUrl);
    if (opts.ariaLabel) video.setAttribute('aria-label', String(opts.ariaLabel));
    if (Array.isArray(opts.sources) && opts.sources.length) {
      for (const s of opts.sources) {
        if (!s || !s.src) continue;
        const source = document.createElement('source');
        source.src = s.src;
        if (s.type) source.type = s.type;
        if (s.size) source.setAttribute('size', String(s.size));
        if (s.codec) source.dataset.codec = String(s.codec);
        video.appendChild(source);
      }
    } else if (opts.src) {
      video.src = opts.src;
    }
    container.replaceChildren(video);
    const plyr = init(video);
    return { video, plyr, destroy: () => destroy(video) };
  }

  window.MewPlayer = {
    init,
    scan,
    mount,
    destroy,
    controls: CONTROLS,
    formatClock,
    mountQualityControl,
    attachHlsPlayer,
    attachMpegTsPlayer,
    destroyMpegTsPlayer,
    attachProgressiveQuality,
  };
})();
