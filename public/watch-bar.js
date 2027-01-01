/* MewPocket Watch Page Action Bar (#1 Delete, #2 1-click controls, #5 Badges).
 * Loaded on /watch/:name and /vault/watch/:name below <figcaption>.
 * Strictly XSS-safe: all text rendered via textContent.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  function fmtTime(sec) {
    const t = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const p = n => (n < 10 ? '0' + n : String(n));
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
  }

  function injectStyle() {
    if (document.getElementById('mwp-watch-bar-style')) return;
    const s = document.createElement('style');
    s.id = 'mwp-watch-bar-style';
    s.textContent = `
      .mwp-wb{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:12px 2px 0;padding:10px 12px;border-radius:14px;background:linear-gradient(180deg,rgba(255,255,255,.06) 0%,rgba(255,255,255,.03) 100%);border:1px solid rgba(255,255,255,.11);font-variant-numeric:tabular-nums}
      .mwp-wb-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
      .mwp-wb-badge{display:inline-flex;align-items:center;min-height:24px;padding:0 9px;border-radius:999px;font-size:10.5px;font-weight:700;letter-spacing:.03em;text-transform:uppercase;background:rgba(255,255,255,.09);color:#efe7f6;border:1px solid rgba(255,255,255,.08)}
      .mwp-wb-badge.is-discord{background:rgba(88,101,242,.26);border-color:rgba(130,141,255,.35);color:#d7ddff}
      .mwp-wb-badge.is-cc{background:rgba(52,211,153,.2);border-color:rgba(52,211,153,.35);color:#86efac}
      .mwp-wb-badge.is-hd{background:rgba(244,114,182,.22);border-color:rgba(244,114,182,.38);color:#fbcfe8}
      .mwp-wb-btn{appearance:none;min-height:34px;border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:0 13px;background:rgba(255,255,255,.07);color:#fff;font-size:12px;font-weight:650;cursor:pointer;display:inline-flex;align-items:center;gap:5px;transition:transform .12s ease,background-color .15s ease,border-color .15s ease}
      .mwp-wb-btn:hover{background:rgba(255,255,255,.15);border-color:rgba(255,255,255,.28)}
      .mwp-wb-btn:focus-visible{outline:2px solid #f472b6;outline-offset:2px}
      .mwp-wb-btn:active{transform:scale(.97)}
      .mwp-wb-btn.is-active{background:#f472b6;border-color:#f472b6;color:#1b1022;box-shadow:0 4px 14px rgba(244,114,182,.32)}
      .mwp-wb-btn.is-danger{border-color:rgba(248,113,113,.38);color:#fca5a5}
      .mwp-wb-btn.is-danger:hover{background:rgba(248,113,113,.22);border-color:rgba(248,113,113,.65);color:#fff}
      @media (pointer:coarse){.mwp-wb-btn{min-height:40px;padding:0 14px}}
      @media (prefers-reduced-motion:reduce){.mwp-wb-btn{transition:none}}
    `;
    document.head.appendChild(s);
  }

  function readCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  function mount() {
    const video = document.querySelector('video.plyr-player');
    const fig = document.querySelector('figure');
    if (!video || !fig || document.getElementById('mwpWatchBar')) return;
    injectStyle();

    const fileName = (video.dataset && video.dataset.mwpFile)
      || (window.location.pathname.match(/\/(?:vault\/)?watch\/([^/?#]+)/i) || [])[1]
      || '';
    const isVault = /^\/vault\/watch\//i.test(window.location.pathname);

    const bar = document.createElement('div');
    bar.id = 'mwpWatchBar';
    bar.className = 'mwp-wb';

    const left = document.createElement('div');
    left.className = 'mwp-wb-group';
    const right = document.createElement('div');
    right.className = 'mwp-wb-group';

    // Subtle status badges
    const hlsUrl = (video.dataset && video.dataset.hls) || '';
    if (hlsUrl && hlsUrl.includes('/discord/')) {
      const b = document.createElement('span');
      b.className = 'mwp-wb-badge is-discord';
      b.textContent = 'Discord';
      left.appendChild(b);
    }

    const ccBadge = document.createElement('span');
    ccBadge.className = 'mwp-wb-badge is-cc';
    ccBadge.textContent = 'CC';
    ccBadge.hidden = true;
    left.appendChild(ccBadge);

    const hdBadge = document.createElement('span');
    hdBadge.className = 'mwp-wb-badge is-hd';
    hdBadge.textContent = 'HD';
    hdBadge.hidden = true;
    left.appendChild(hdBadge);

    const viewsBadge = document.createElement('span');
    viewsBadge.className = 'mwp-wb-badge';
    viewsBadge.textContent = '0 views';
    viewsBadge.hidden = true;
    left.appendChild(viewsBadge);

    // Action buttons
    const ccBtn = document.createElement('button');
    ccBtn.type = 'button';
    ccBtn.className = 'mwp-wb-btn';
    ccBtn.textContent = 'CC';
    ccBtn.addEventListener('click', () => {
      if (video._mwpSubtitles) video._mwpSubtitles.toggle();
    });

    const txBtn = document.createElement('button');
    txBtn.type = 'button';
    txBtn.className = 'mwp-wb-btn';
    txBtn.textContent = 'Transcript';
    txBtn.hidden = true;
    txBtn.addEventListener('click', () => {
      if (video._mwpSubtitles) video._mwpSubtitles.openTranscript();
    });

    const boostBtn = document.createElement('button');
    boostBtn.type = 'button';
    boostBtn.className = 'mwp-wb-btn';
    boostBtn.textContent = 'HD Boost';
    const syncBoost = () => {
      const m = video._mwpUpscaler ? video._mwpUpscaler.getMode() : 'off';
      boostBtn.classList.toggle('is-active', m === 'cas');
      boostBtn.textContent = m === 'cas' ? 'HD Boost: On' : (m === 'crisp' ? 'Sharpen: On' : 'HD Boost');
    };
    boostBtn.addEventListener('click', () => {
      if (!video._mwpUpscaler) return;
      const cur = video._mwpUpscaler.getMode();
      video._mwpUpscaler.setMode(cur === 'cas' ? 'off' : 'cas');
      syncBoost();
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mwp-wb-btn';
    copyBtn.textContent = 'Copy Link';
    copyBtn.addEventListener('click', async () => {
      const t = Math.floor(video.currentTime || 0);
      const u = new URL(window.location.href);
      if (t > 0) u.searchParams.set('t', String(t));
      try {
        await navigator.clipboard.writeText(u.toString());
        copyBtn.textContent = t > 0 ? `Copied @ ${fmtTime(t)}` : 'Copied!';
      } catch {
        copyBtn.textContent = 'Copy failed';
      }
      setTimeout(() => { copyBtn.textContent = 'Copy Link'; }, 1800);
    });

    const likeBtn = document.createElement('button');
    likeBtn.type = 'button';
    likeBtn.className = 'mwp-wb-btn';
    const LIKE_KEY = 'mwp_likes';
    const LATER_KEY = 'mwp_watch_later';
    const readArr = (k) => { try { const a = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
    const writeArr = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
    const rawName = decodeURIComponent(fileName || '');
    const pageTitle = (document.querySelector('figcaption h1, figcaption .name') || {}).textContent || rawName;
    const syncLike = () => {
      const liked = readArr(LIKE_KEY).includes(rawName);
      likeBtn.classList.toggle('is-active', liked);
      likeBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
      likeBtn.textContent = liked ? '♥ Liked' : '♡ Like';
    };
    likeBtn.addEventListener('click', () => {
      const arr = readArr(LIKE_KEY);
      const next = arr.includes(rawName) ? arr.filter(x => x !== rawName) : [...arr, rawName];
      writeArr(LIKE_KEY, next);
      syncLike();
    });
    syncLike();

    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'mwp-wb-btn';
    const syncLater = () => {
      const saved = readArr(LATER_KEY).some(x => x && x.fileName === rawName);
      laterBtn.classList.toggle('is-active', saved);
      laterBtn.setAttribute('aria-pressed', saved ? 'true' : 'false');
      laterBtn.textContent = saved ? '✓ Saved' : '+ Watch Later';
    };
    laterBtn.addEventListener('click', () => {
      const arr = readArr(LATER_KEY);
      const exists = arr.some(x => x && x.fileName === rawName);
      const next = exists
        ? arr.filter(x => x && x.fileName !== rawName)
        : [{ fileName: rawName, title: pageTitle.trim(), watchUrl: window.location.pathname }, ...arr].slice(0, 40);
      writeArr(LATER_KEY, next);
      syncLater();
    });
    syncLater();

    right.append(likeBtn, laterBtn, ccBtn, txBtn, boostBtn, copyBtn);

    // 1-click Picture-in-Picture (PiP) floating mini-player + keyboard shortcut 'I'
    if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
      const pipBtn = document.createElement('button');
      pipBtn.type = 'button';
      pipBtn.className = 'mwp-wb-btn';
      pipBtn.textContent = 'PiP';
      pipBtn.title = 'Pop out floating mini-player (I)';
      const togglePip = async () => {
        try {
          if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
          else await video.requestPictureInPicture();
        } catch { /* user gesture or codec unsupported */ }
      };
      pipBtn.addEventListener('click', togglePip);
      video.addEventListener('enterpictureinpicture', () => pipBtn.classList.add('is-active'));
      video.addEventListener('leavepictureinpicture', () => pipBtn.classList.remove('is-active'));
      document.addEventListener('keydown', (e) => {
        const tag = (e.target && e.target.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key && e.key.toLowerCase() === 'i') { e.preventDefault(); togglePip(); }
      });
      right.appendChild(pipBtn);
    }

    // Direct Delete button on Vault watch page (owner-only action, confirmed)
    if (isVault && fileName) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mwp-wb-btn is-danger';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete "${fileName}" permanently? This cannot be undone.`)) return;
        delBtn.disabled = true;
        delBtn.textContent = 'Deleting…';
        try {
          const fd = new FormData();
          fd.append('reqtype', 'deletefiles');
          const uh = readCookie('userhash');
          if (uh) fd.append('userhash', uh);
          fd.append('files', decodeURIComponent(fileName));
          const res = await fetch('/user/api.php', { method: 'POST', body: fd, credentials: 'same-origin' });
          if (res.ok) {
            window.location.href = '/vault';
            return;
          }
          delBtn.textContent = 'Delete failed';
          delBtn.disabled = false;
        } catch {
          delBtn.textContent = 'Delete failed';
          delBtn.disabled = false;
        }
      });
      right.appendChild(delBtn);
    }

    bar.append(left, right);
    fig.appendChild(bar);

    video.addEventListener('loadedmetadata', () => {
      if ((video.videoHeight || 0) >= 720) hdBadge.hidden = false;
      syncBoost();
    });
    if (fileName) {
      const encName = encodeURIComponent(decodeURIComponent(fileName));
      fetch(`/api/subtitles/${encName}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          const hasReady = Boolean(data && Array.isArray(data.tracks) && data.tracks.some(t => t.status === 'ready'));
          if (hasReady) {
            ccBadge.hidden = false;
            txBtn.hidden = false;
          }
        })
        .catch(() => {});

      fetch(`/api/views/${encName}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data && data.label) {
            viewsBadge.textContent = data.label;
            viewsBadge.hidden = false;
          }
        })
        .catch(() => {});

      // Auto-highlights: top distinct "Most replayed" peaks from video_heatmap.
      fetch(`/api/heatmap/${encName}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(hm => {
          const buckets = hm && Array.isArray(hm.buckets) ? hm.buckets : [];
          const dur = Number(hm && hm.duration) || 0;
          if (!buckets.length || dur < 15) return;
          const ranked = buckets
            .map((val, idx) => ({ idx, val: Number(val) || 0 }))
            .filter(p => p.val > 0.25)
            .sort((a, b) => b.val - a.val);
          const peaks = [];
          for (const p of ranked) {
            if (peaks.every(x => Math.abs(x.idx - p.idx) >= 8)) peaks.push(p);
            if (peaks.length >= 3) break;
          }
          if (!peaks.length) return;
          peaks.sort((a, b) => a.idx - b.idx);
          const chips = document.createElement('div');
          chips.className = 'mwp-wb-group';
          chips.style.marginTop = '8px';
          chips.style.padding = '0 4px';
          const lbl = document.createElement('span');
          lbl.className = 'mwp-wb-badge';
          lbl.textContent = 'Most replayed';
          chips.appendChild(lbl);
          for (const p of peaks) {
            const sec = Math.floor((p.idx / buckets.length) * dur);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'mwp-wb-btn';
            btn.textContent = `🔥 ${fmtTime(sec)}`;
            btn.addEventListener('click', () => {
              try { video.currentTime = sec; } catch { /* ignore */ }
              video.play().catch(() => {});
            });
            chips.appendChild(btn);
          }
          fig.appendChild(chips);
        })
        .catch(() => {});

      // PeerTube-style qualified view threshold: count after 10s of actual
      // playback (or 50% of duration if shorter than 10s) so accidental clicks
      // and quick refreshes do not inflate counts.
      let viewSent = false;
      let watchedSec = 0;
      let lastT = null;
      const sendView = () => {
        if (viewSent) return;
        viewSent = true;
        let prevName = '';
        try { prevName = sessionStorage.getItem('mwp_last_video') || ''; } catch { /* ignore */ }
        try { sessionStorage.setItem('mwp_last_video', decodeURIComponent(fileName)); } catch { /* ignore */ }
        fetch(`/api/views/${encName}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prevName: prevName && prevName !== decodeURIComponent(fileName) ? prevName : null }),
        })
          .then(r => (r.ok ? r.json() : null))
          .then(data => {
            if (data && data.label) {
              viewsBadge.textContent = data.label;
              viewsBadge.hidden = false;
            }
          })
          .catch(() => {});
      };
      video.addEventListener('timeupdate', () => {
        if (viewSent || video.paused) { lastT = video.currentTime || 0; return; }
        const cur = video.currentTime || 0;
        if (lastT !== null && cur > lastT && (cur - lastT) < 2.5) {
          watchedSec += (cur - lastT);
        }
        lastT = cur;
        const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        const threshold = dur > 0 ? Math.min(10, dur * 0.5) : 10;
        if (watchedSec >= threshold) sendView();
      });
    }
    setTimeout(syncBoost, 400);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
