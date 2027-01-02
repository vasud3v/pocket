/* MewPocket Subtitles (CC) & Interactive Transcript Drawer.
 * Zero-dependency companion to player-init.js:
 * - Fetches /api/subtitles/:name and injects <track kind="subtitles">.
 * - Renders CC language picker, timing offset nudge ([-0.5s / 0 / +0.5s]),
 *   font size preference (S/M/L), and Generate CC button inside the gear menu.
 * - Provides an Interactive Transcript Drawer with click-to-seek, active-cue
 *   auto-scroll, keyword search filter, and .vtt/.srt download links.
 * - Strictly XSS-safe: all text rendered via textContent.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const PREFS_KEY = 'mwp_cc_prefs';

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      return {
        // 'auto' (default) shows the first ready track; 'off' opts out.
        lang: typeof raw.lang === 'string' ? raw.lang : 'auto',
        size: raw.size === 'sm' || raw.size === 'lg' ? raw.size : 'md',
        opacity: Number.isFinite(raw.opacity) ? raw.opacity : 0.72,
      };
    } catch {
      return { lang: 'auto', size: 'md', opacity: 0.72 };
    }
  }

  function savePrefs(patch) {
    const next = Object.assign(loadPrefs(), patch);
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  }

  function formatTime(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = n => (n < 10 ? '0' + n : String(n));
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function applyCueOffset(track, deltaSec) {
    if (!track || !track.cues) return;
    for (let i = 0; i < track.cues.length; i += 1) {
      const cue = track.cues[i];
      try {
        cue.startTime = Math.max(0, cue.startTime + deltaSec);
        cue.endTime = Math.max(cue.startTime + 0.1, cue.endTime + deltaSec);
      } catch { /* read-only cue in some browsers */ }
    }
  }

  function applySizeClass(root, size) {
    if (!root) return;
    root.classList.remove('mwp-cc-sm', 'mwp-cc-md', 'mwp-cc-lg');
    root.classList.add('mwp-cc-' + (size || 'md'));
  }

  function extractFileName(video) {
    if (!video) return '';
    if (video.dataset && video.dataset.mwpFile) return video.dataset.mwpFile;
    const m = window.location.pathname.match(/\/(?:vault\/)?watch\/([^/?#]+)/i);
    if (m) return decodeURIComponent(m[1]);
    return '';
  }

  function selectTrack(video, lang) {
    const tracks = video.textTracks;
    let activeTrack = null;
    let firstSub = true;
    for (let i = 0; i < tracks.length; i += 1) {
      const t = tracks[i];
      if (t.kind !== 'subtitles' && t.kind !== 'captions') continue;
      // Keep native/Plyr textTrack rendering disabled because MewSubtitles
      // renders the active track directly into .mwp-cc-overlay (eliminates
      // Plyr dynamic-track bugs, duplicate cues, and read-only cue timing).
      let match;
      if (lang === 'off') match = false;
      else if (lang === 'auto') match = firstSub;
      else match = t.language === lang;
      firstSub = false;
      try { t.mode = 'disabled'; } catch { /* ignore */ }
      if (match) activeTrack = t;
    }
    return activeTrack;
  }

  function parseVttCues(raw) {
    const lines = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const timingRe = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{3})\s+-->\s+(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{3})/;
    const cues = [];
    for (let i = 0; i < lines.length; i += 1) {
      const m = timingRe.exec(lines[i].trim());
      if (!m) continue;
      const start = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
      const end = Number(m[5] || 0) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
      const textLines = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== '') {
        textLines.push(lines[i].trim().replace(/<[^>]+>/g, ''));
        i += 1;
      }
      const text = textLines.join('\n').trim();
      if (text && end > start) cues.push({ start, end, text });
    }
    return cues;
  }

  function openTranscriptDrawer({ fileName, track, video }) {
    const existing = document.getElementById('mwpTranscriptDrawer');
    if (existing) {
      const sameTrack = existing.dataset.mwpTrack === `${fileName}:${track && track.lang}`;
      if (typeof existing._mwpCleanup === 'function') existing._mwpCleanup();
      existing.remove();
      if (sameTrack) return;
    }
    if (!fileName || !track || !track.transcriptUrl) return;

    const prevFocus = document.activeElement;
    const drawer = document.createElement('aside');
    drawer.id = 'mwpTranscriptDrawer';
    drawer.className = 'mwp-tx-drawer';
    drawer.dataset.mwpTrack = `${fileName}:${track.lang}`;
    drawer.setAttribute('role', 'region');
    drawer.setAttribute('aria-label', 'Video transcript');

    const head = document.createElement('div');
    head.className = 'mwp-tx-head';
    const title = document.createElement('h3');
    title.className = 'mwp-tx-title';
    title.textContent = 'Transcript · ' + (track.label || track.lang);

    const actions = document.createElement('div');
    actions.className = 'mwp-tx-actions';
    if (track.url) {
      const vttLink = document.createElement('a');
      vttLink.href = track.url;
      vttLink.className = 'mwp-tx-btn';
      vttLink.download = `${fileName}.${track.lang}.vtt`;
      vttLink.textContent = 'VTT';
      actions.appendChild(vttLink);
    }
    if (track.srtUrl) {
      const srtLink = document.createElement('a');
      srtLink.href = track.srtUrl;
      srtLink.className = 'mwp-tx-btn';
      srtLink.download = `${fileName}.${track.lang}.srt`;
      srtLink.textContent = 'SRT';
      actions.appendChild(srtLink);
    }
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeDrawer();
      }
    };
    function closeDrawer() {
      video.removeEventListener('timeupdate', onTimeUpdate);
      document.removeEventListener('keydown', onEsc);
      drawer.remove();
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus(); } catch { /* ignore */ }
      }
    }
    drawer._mwpCleanup = () => {
      video.removeEventListener('timeupdate', onTimeUpdate);
      document.removeEventListener('keydown', onEsc);
    };
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mwp-tx-close';
    closeBtn.setAttribute('aria-label', 'Close transcript');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', onEsc);
    actions.appendChild(closeBtn);
    head.append(title, actions);

    const filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'mwp-tx-search';
    filter.placeholder = 'Search spoken words...';
    filter.setAttribute('aria-label', 'Search transcript');

    const list = document.createElement('div');
    list.className = 'mwp-tx-list';
    const status = document.createElement('p');
    status.className = 'mwp-tx-empty';
    status.textContent = 'Loading transcript...';
    list.appendChild(status);

    drawer.append(head, filter, list);
    document.body.appendChild(drawer);

    let cueEls = [];
    let cuesData = [];

    function onTimeUpdate() {
      if (!cueEls.length) return;
      const t = video.currentTime || 0;
      for (let i = 0; i < cuesData.length; i += 1) {
        const active = t >= cuesData[i].start && t <= cuesData[i].end;
        const el = cueEls[i];
        if (!el) continue;
        if (active && !el.classList.contains('is-active')) {
          el.classList.add('is-active');
          el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } else if (!active && el.classList.contains('is-active')) {
          el.classList.remove('is-active');
        }
      }
    }

    function renderCues(query) {
      const needle = String(query || '').trim().toLowerCase();
      list.replaceChildren();
      cueEls = [];
      let shown = 0;
      for (let i = 0; i < cuesData.length; i += 1) {
        const c = cuesData[i];
        if (needle && !c.text.toLowerCase().includes(needle)) {
          cueEls.push(null);
          continue;
        }
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'mwp-tx-cue';
        const ts = document.createElement('span');
        ts.className = 'mwp-tx-time';
        ts.textContent = formatTime(c.start);
        const body = document.createElement('span');
        body.className = 'mwp-tx-text';
        body.textContent = c.text;
        row.append(ts, body);
        row.addEventListener('click', () => {
          try { video.currentTime = c.start; } catch { /* ignore */ }
          video.play().catch(() => {});
        });
        list.appendChild(row);
        cueEls.push(row);
        shown += 1;
      }
      if (!shown) {
        const empty = document.createElement('p');
        empty.className = 'mwp-tx-empty';
        empty.textContent = needle ? 'No matching lines.' : 'No cues available.';
        list.appendChild(empty);
      }
    }

    filter.addEventListener('input', () => renderCues(filter.value));
    video.addEventListener('timeupdate', onTimeUpdate);

    fetch(track.transcriptUrl, { credentials: 'same-origin' })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        cuesData = data && Array.isArray(data.cues) ? data.cues : [];
        renderCues('');
        onTimeUpdate();
      })
      .catch(() => {
        status.textContent = 'Could not load transcript.';
      });
  }

  function mount(root, video, ccSection) {
    const fileName = extractFileName(video);
    if (!fileName || !ccSection) return null;

    const prefs = loadPrefs();
    applySizeClass(root, prefs.size);

    let tracksData = [];
    // Default to 'auto' so a ready track shows up on first open (user can choose Off; choice is saved).
    let currentLang = (prefs && typeof prefs.lang === 'string' && prefs.lang) ? prefs.lang : 'auto';
    let offsetSec = 0;
    let activeCues = [];
    let lastCueText = '';
    const cueCache = new Map();
    let loadToken = 0;

    // Dedicated overlay rendered inside .plyr so subtitles work identically
    // across Chrome, Firefox, Safari, modals, and fullscreen — immune to
    // Plyr's dynamic-track quirks and read-only TextTrackCue timing.
    let overlay = root.querySelector('.mwp-cc-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'mwp-cc-overlay';
      overlay.setAttribute('aria-live', 'off');
      overlay.setAttribute('aria-hidden', 'true');
      root.appendChild(overlay);
    }
    const cueBox = overlay.querySelector('.mwp-cc-cue') || (() => {
      const span = document.createElement('span');
      span.className = 'mwp-cc-cue';
      span.hidden = true;
      overlay.appendChild(span);
      return span;
    })();

    function renderActiveCue() {
      if (currentLang === 'off' || !activeCues.length) {
        if (lastCueText !== '') {
          cueBox.textContent = '';
          cueBox.hidden = true;
          lastCueText = '';
        }
        return;
      }
      const t = (Number(video.currentTime) || 0) - offsetSec;
      let text = '';
      for (let i = 0; i < activeCues.length; i += 1) {
        const c = activeCues[i];
        if (t >= c.start && t <= c.end) {
          text = text ? text + '\n' + c.text : c.text;
        } else if (c.start > t && text) {
          break;
        }
      }
      if (text !== lastCueText) {
        lastCueText = text;
        cueBox.textContent = text;
        cueBox.hidden = !text;
      }
    }

    function loadCuesForTrack(track) {
      if (!track) {
        activeCues = [];
        renderActiveCue();
        return;
      }
      const cacheKey = track.lang + '|' + (track.url || track.transcriptUrl || '');
      if (cueCache.has(cacheKey)) {
        activeCues = cueCache.get(cacheKey);
        renderActiveCue();
        return;
      }
      const token = ++loadToken;
      const fromVtt = () => {
        if (!track.url) return Promise.resolve([]);
        return fetch(track.url, { credentials: 'same-origin' })
          .then(r => (r.ok ? r.text() : ''))
          .then(raw => parseVttCues(raw))
          .catch(() => []);
      };
      const promise = track.transcriptUrl
        ? fetch(track.transcriptUrl, { credentials: 'same-origin' })
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
              const list = data && Array.isArray(data.cues)
                ? data.cues.filter(c => c && Number.isFinite(c.start) && Number.isFinite(c.end) && c.text)
                : [];
              return list.length ? list : fromVtt();
            })
            .catch(() => fromVtt())
        : fromVtt();

      promise.then(cues => {
        cueCache.set(cacheKey, cues);
        if (token !== loadToken) return;
        activeCues = cues;
        renderActiveCue();
      });
    }

    const onCueTick = () => renderActiveCue();
    ['timeupdate', 'seeked', 'seeking', 'loadeddata', 'play'].forEach(ev => {
      video.addEventListener(ev, onCueTick);
    });

    const title = document.createElement('h2');
    title.className = 'vc-settings-title';
    title.textContent = 'Subtitles';

    const grid = document.createElement('div');
    grid.className = 'vc-cc-options';
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', 'Subtitles');

    const tools = document.createElement('div');
    tools.className = 'vc-cc-tools';

    const offsetLabel = document.createElement('span');
    offsetLabel.className = 'vc-cc-offset-label';
    offsetLabel.textContent = 'Sync 0.0s';

    const btnMinus = document.createElement('button');
    btnMinus.type = 'button';
    btnMinus.className = 'vc-cc-mini';
    btnMinus.textContent = '−0.5s';
    btnMinus.setAttribute('aria-label', 'Delay subtitles earlier by 0.5 seconds');

    const btnPlus = document.createElement('button');
    btnPlus.type = 'button';
    btnPlus.className = 'vc-cc-mini';
    btnPlus.textContent = '+0.5s';
    btnPlus.setAttribute('aria-label', 'Shift subtitles later by 0.5 seconds');

    const txBtn = document.createElement('button');
    txBtn.type = 'button';
    txBtn.className = 'vc-cc-mini vc-cc-tx';
    txBtn.textContent = 'Transcript';
    txBtn.hidden = true;

    tools.append(btnMinus, offsetLabel, btnPlus, txBtn);

    const sizeRow = document.createElement('div');
    sizeRow.className = 'vc-cc-sizes';
    for (const [key, label] of [['sm', 'S'], ['md', 'M'], ['lg', 'L']]) {
      const b = document.createElement('button');
      b.type = 'button';
      const active = prefs.size === key;
      b.className = 'vc-cc-mini' + (active ? ' is-selected' : '');
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      b.textContent = label;
      b.addEventListener('click', () => {
        savePrefs({ size: key });
        applySizeClass(root, key);
        sizeRow.querySelectorAll('button').forEach(el => {
          const isOn = el === b;
          el.classList.toggle('is-selected', isOn);
          el.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        });
      });
      sizeRow.appendChild(b);
    }

    const statusNote = document.createElement('p');
    statusNote.className = 'vc-loop-hint vc-cc-status';
    statusNote.setAttribute('aria-live', 'polite');
    statusNote.textContent = 'Checking subtitles…';

    ccSection.append(title, grid, tools, sizeRow, statusNote);
    ccSection.hidden = false;

    function nudgeOffset(delta) {
      if (currentLang === 'off') return;
      offsetSec = Math.round((offsetSec + delta) * 10) / 10;
      offsetLabel.textContent = `Sync ${offsetSec > 0 ? '+' : ''}${offsetSec.toFixed(1)}s`;
      renderActiveCue();
    }
    btnMinus.addEventListener('click', () => nudgeOffset(-0.5));
    btnPlus.addEventListener('click', () => nudgeOffset(0.5));

    txBtn.addEventListener('click', () => {
      const active = tracksData.find(t => t.lang === currentLang && t.status === 'ready')
        || tracksData.find(t => t.status === 'ready');
      if (active) openTranscriptDrawer({ fileName, track: active, video });
    });

    function pickPreferredTrack(ready) {
      if (!Array.isArray(ready) || !ready.length) return null;
      return ready.find(t => /^en(?:[-_]|$)/i.test(String(t.lang || ''))) || ready[0];
    }

    function syncButtons() {
      // 'auto' (default) prefers English, falling back to the first ready track.
      const readyNow = tracksData.filter(t => t.status === 'ready');
      const preferred = pickPreferredTrack(readyNow);
      const selected = currentLang === 'auto' && preferred
        ? preferred.lang
        : currentLang;
      grid.querySelectorAll('.vc-cc-option').forEach(btn => {
        const on = btn.dataset.lang === selected;
        btn.classList.toggle('is-selected', on);
        btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      txBtn.hidden = readyNow.length === 0;
      tools.hidden = readyNow.length === 0;
      sizeRow.hidden = readyNow.length === 0;
    }

    function setLanguage(lang) {
      currentLang = lang;
      savePrefs({ lang });
      selectTrack(video, lang);
      offsetSec = 0;
      offsetLabel.textContent = 'Sync 0.0s';
      const ready = tracksData.filter(t => t.status === 'ready');
      if (lang === 'off' || !ready.length) {
        loadToken += 1;
        activeCues = [];
        renderActiveCue();
      } else {
        const picked = lang === 'auto'
          ? pickPreferredTrack(ready)
          : (ready.find(t => t.lang === lang) || pickPreferredTrack(ready));
        loadCuesForTrack(picked);
      }
      syncButtons();
    }

    function injectTracks(tracks) {
      video.querySelectorAll('track[data-mwp-sub="1"]').forEach(el => el.remove());
      for (const t of tracks) {
        if (t.status !== 'ready' || !t.url) continue;
        const el = document.createElement('track');
        el.kind = 'subtitles';
        el.srclang = t.lang;
        el.label = t.label || t.lang;
        el.src = t.url;
        el.dataset.mwpSub = '1';
        video.appendChild(el);
      }
      const ready = tracks.filter(t => t.status === 'ready');
      // A saved lang that still has a ready track wins; otherwise 'auto'
      // (the default) picks the first ready track, and 'off' only when
      // there is nothing to show.
      const chosen = ready.find(t => t.lang === currentLang && t.status === 'ready');
      const next = chosen ? chosen.lang : (ready.length ? 'auto' : 'off');
      setLanguage(next);
    }

    function renderMenu(tracks, engineAvailable, canGenerate) {
      tracksData = Array.isArray(tracks) ? tracks : [];
      const ready = tracksData.filter(t => t.status === 'ready');
      grid.replaceChildren();

      if (ready.length) {
        statusNote.textContent = `${ready.length} track(s) ready`;
        const offBtn = document.createElement('button');
        offBtn.type = 'button';
        offBtn.className = 'vc-speed-option vc-cc-option';
        offBtn.dataset.lang = 'off';
        offBtn.textContent = 'Off';
        offBtn.addEventListener('click', () => setLanguage('off'));
        grid.appendChild(offBtn);

        for (const t of ready) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'vc-speed-option vc-cc-option';
          btn.dataset.lang = t.lang;
          btn.textContent = t.label || t.lang.toUpperCase();
          btn.addEventListener('click', () => setLanguage(t.lang));
          grid.appendChild(btn);
        }
        const hasEnglish = ready.some(t => /^en(?:[-_]|$)/i.test(String(t.lang || '')));
        const enPending = tracksData.some(t => /^en(?:[-_]|$)/i.test(String(t.lang || '')) && (t.status === 'pending' || t.status === 'running'));
        if (canGenerate && !hasEnglish) {
          const trBtn = document.createElement('button');
          trBtn.type = 'button';
          trBtn.className = 'vc-speed-option vc-cc-option vc-cc-generate';
          trBtn.textContent = enPending ? 'English Queued' : 'Translate to English';
          trBtn.disabled = enPending;
          trBtn.addEventListener('click', () => {
            trBtn.disabled = true;
            trBtn.textContent = 'Queuing…';
            statusNote.textContent = 'Adding English translation to queue…';
            fetch(`/api/subtitles/${encodeURIComponent(fileName)}/generate`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lang: 'en' }),
            })
              .then(r => (r.ok ? r.json() : Promise.reject(Object.assign(new Error('HTTP ' + r.status), { status: r.status }))))
              .then(() => {
                trBtn.textContent = 'English Queued';
                statusNote.textContent = 'Queued for English translation';
                setTimeout(refresh, 10000);
              })
              .catch(err => {
                trBtn.disabled = false;
                trBtn.textContent = 'Translate to English';
                statusNote.textContent = (err && (err.status === 401 || err.status === 403))
                  ? 'Sign in as owner to translate subtitles'
                  : 'Could not queue translation — try again';
              });
          });
          grid.appendChild(trBtn);
        }
        ccSection.hidden = false;
        injectTracks(ready);
      } else {
        const pending = tracksData.find(t => t.status === 'pending' || t.status === 'running');
        const noSpeech = tracksData.find(t => t.status === 'no_speech');
        const failed = tracksData.find(t => t.status === 'failed');
        if (pending) {
          statusNote.textContent = pending.status === 'running'
            ? 'Generating subtitles…'
            : (engineAvailable ? 'Queued — waiting for worker' : 'Queued — waiting for TinyASR runner');
        } else if (noSpeech) {
          statusNote.textContent = 'No speech detected in this video';
        } else if (failed) {
          statusNote.textContent = canGenerate ? 'Subtitle generation failed — tap to retry' : 'No subtitles available';
        } else {
          statusNote.textContent = canGenerate
            ? (engineAvailable ? 'No subtitles yet' : 'Auto-speech offline (embedded tracks supported)')
            : 'No subtitles available';
        }
        if (canGenerate) {
          const genBtn = document.createElement('button');
          genBtn.type = 'button';
          genBtn.className = 'vc-speed-option vc-cc-option vc-cc-generate';
          genBtn.textContent = pending
            ? (pending.status === 'running' ? 'Generating CC…' : 'CC Queued')
            : (failed ? 'Retry CC' : (engineAvailable ? 'Generate CC' : 'Queue CC'));
          genBtn.disabled = Boolean(pending);
          genBtn.addEventListener('click', () => {
            genBtn.disabled = true;
            genBtn.textContent = 'Queuing…';
            statusNote.textContent = 'Adding to subtitle queue…';
            fetch(`/api/subtitles/${encodeURIComponent(fileName)}/generate`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lang: 'auto' }),
            })
              .then(r => (r.ok ? r.json() : Promise.reject(Object.assign(new Error('HTTP ' + r.status), { status: r.status }))))
              .then(() => {
                genBtn.textContent = 'CC Queued';
                statusNote.textContent = engineAvailable ? 'Queued — waiting for worker' : 'Queued — waiting for TinyASR runner';
                setTimeout(refresh, 10000);
              })
              .catch(err => {
                genBtn.disabled = false;
                genBtn.textContent = 'Retry CC';
                statusNote.textContent = (err && (err.status === 401 || err.status === 403))
                  ? 'Sign in as owner to queue subtitles'
                  : 'Could not queue subtitles — try again';
              });
          });
          grid.appendChild(genBtn);
        }
        ccSection.hidden = false;
        syncButtons();
        if (pending) setTimeout(refresh, pending.status === 'running' ? 5000 : 12000);
      }
    }

    function toggle() {
      const ready = tracksData.filter(t => t.status === 'ready');
      if (!ready.length) return;
      if (currentLang === 'off') {
        const pref = pickPreferredTrack(ready);
        setLanguage(pref ? pref.lang : ready[0].lang);
      } else {
        setLanguage('off');
      }
    }

    function refresh() {
      fetch(`/api/subtitles/${encodeURIComponent(fileName)}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
        .then(data => {
          if (!data) return;
          renderMenu(data.tracks || [], Boolean(data.engineAvailable), Boolean(data.canGenerate));
        })
        .catch(() => {
          statusNote.textContent = 'Subtitles unavailable right now';
        });
    }
    refresh();

    const api = { toggle, nudgeOffset, openTranscript: () => txBtn.click() };
    video._mwpSubtitles = api;
    return api;
  }

  window.MewSubtitles = { mount, openTranscriptDrawer };
})();
