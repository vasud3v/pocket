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
      // 'auto' (default) shows only the first ready track; a concrete lang
      // shows the track with that language.
      let show;
      if (lang === 'off') show = false;
      else if (lang === 'auto') show = firstSub;
      else show = t.language === lang;
      firstSub = false;
      try { t.mode = show ? 'showing' : 'disabled'; } catch { /* ignore */ }
      if (show) activeTrack = t;
    }
    return activeTrack;
  }

  function openTranscriptDrawer({ fileName, track, video }) {
    const existing = document.getElementById('mwpTranscriptDrawer');
    if (existing) existing.remove();
    if (!fileName || !track || !track.transcriptUrl) return;

    const drawer = document.createElement('aside');
    drawer.id = 'mwpTranscriptDrawer';
    drawer.className = 'mwp-tx-drawer';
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
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mwp-tx-close';
    closeBtn.setAttribute('aria-label', 'Close transcript');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      video.removeEventListener('timeupdate', onTimeUpdate);
      drawer.remove();
    });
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
      b.className = 'vc-cc-mini' + (prefs.size === key ? ' is-selected' : '');
      b.textContent = label;
      b.addEventListener('click', () => {
        savePrefs({ size: key });
        applySizeClass(root, key);
        sizeRow.querySelectorAll('button').forEach(el => el.classList.toggle('is-selected', el === b));
      });
      sizeRow.appendChild(b);
    }

    const statusNote = document.createElement('p');
    statusNote.className = 'vc-loop-hint vc-cc-status';
    statusNote.textContent = 'Checking subtitles…';

    ccSection.append(title, grid, tools, sizeRow, statusNote);
    ccSection.hidden = false;

    function nudgeOffset(delta) {
      const active = selectTrack(video, currentLang);
      if (!active) return;
      applyCueOffset(active, delta);
      offsetSec = Math.round((offsetSec + delta) * 10) / 10;
      offsetLabel.textContent = `Sync ${offsetSec > 0 ? '+' : ''}${offsetSec.toFixed(1)}s`;
    }
    btnMinus.addEventListener('click', () => nudgeOffset(-0.5));
    btnPlus.addEventListener('click', () => nudgeOffset(0.5));

    txBtn.addEventListener('click', () => {
      const active = tracksData.find(t => t.lang === currentLang && t.status === 'ready')
        || tracksData.find(t => t.status === 'ready');
      if (active) openTranscriptDrawer({ fileName, track: active, video });
    });

    function syncButtons() {
      // 'auto' (default) shows the first ready track, so highlight it.
      const readyNow = tracksData.filter(t => t.status === 'ready');
      const selected = currentLang === 'auto' && readyNow.length
        ? readyNow[0].lang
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
      // selectTrack sets mode='showing' on the chosen track; tracks that do
      // not match go to 'disabled'.
      selectTrack(video, lang);
      offsetSec = 0;
      offsetLabel.textContent = 'Sync 0.0s';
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

    function renderMenu(tracks, engineAvailable) {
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
          statusNote.textContent = 'Subtitle generation failed — tap to retry';
        } else {
          statusNote.textContent = engineAvailable
            ? 'No subtitles yet'
            : 'Auto-speech offline (embedded tracks supported)';
        }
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
            .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
            .then(() => {
              genBtn.textContent = 'CC Queued';
              statusNote.textContent = engineAvailable ? 'Queued — waiting for worker' : 'Queued — waiting for TinyASR runner';
              setTimeout(refresh, 10000);
            })
            .catch(() => {
              genBtn.disabled = false;
              genBtn.textContent = 'Retry CC';
              statusNote.textContent = 'Sign in as owner to queue subtitles';
            });
        });
        grid.appendChild(genBtn);
        ccSection.hidden = false;
        syncButtons();
        if (pending) setTimeout(refresh, pending.status === 'running' ? 5000 : 12000);
      }
    }

    function toggle() {
      const ready = tracksData.filter(t => t.status === 'ready');
      if (!ready.length) return;
      if (currentLang === 'off') setLanguage(ready[0].lang);
      else setLanguage('off');
    }

    function refresh() {
      fetch(`/api/subtitles/${encodeURIComponent(fileName)}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
        .then(data => {
          if (!data) return;
          renderMenu(data.tracks || [], Boolean(data.engineAvailable));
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
