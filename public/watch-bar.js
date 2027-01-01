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
      .mwp-like-btn{position:relative;overflow:visible}
      .mwp-like-btn .mwp-heart{width:15px;height:15px;display:block;flex:none;transform-origin:center;transition:transform .16s ease}
      .mwp-like-btn .mwp-heart path{fill:transparent;stroke:currentColor;stroke-width:2;transition:fill .18s ease,stroke .18s ease}
      .mwp-like-btn.is-active .mwp-heart path{fill:#1b1022;stroke:#1b1022}
      @keyframes mwpHeartPop{0%{transform:scale(1)}22%{transform:scale(.72)}52%{transform:scale(1.38) rotate(-6deg)}76%{transform:scale(.94) rotate(3deg)}100%{transform:scale(1) rotate(0)}}
      @keyframes mwpRingBurst{0%{transform:translate(-50%,-50%) scale(.35);opacity:.9}100%{transform:translate(-50%,-50%) scale(2.1);opacity:0}}
      @keyframes mwpSpark{0%{transform:translate(-50%,-50%) rotate(var(--a)) translateY(0) scale(1);opacity:1}100%{transform:translate(-50%,-50%) rotate(var(--a)) translateY(-22px) scale(0);opacity:0}}
      .mwp-like-btn.is-pop .mwp-heart{animation:mwpHeartPop .52s cubic-bezier(.22,1,.36,1)}
      .mwp-like-ring{position:absolute;left:20px;top:50%;width:18px;height:18px;border-radius:999px;border:2px solid #f472b6;pointer-events:none;animation:mwpRingBurst .48s ease-out forwards}
      .mwp-like-spark{position:absolute;left:20px;top:50%;width:5px;height:5px;border-radius:999px;background:var(--c,#f472b6);pointer-events:none;animation:mwpSpark .52s cubic-bezier(.22,1,.36,1) forwards}
      @media (pointer:coarse){.mwp-wb-btn{min-height:40px;padding:0 14px}}
      @media (prefers-reduced-motion:reduce){.mwp-wb-btn,.mwp-like-btn .mwp-heart{transition:none}.mwp-like-btn.is-pop .mwp-heart,.mwp-like-ring,.mwp-like-spark{animation:none;display:none}}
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
    likeBtn.className = 'mwp-wb-btn mwp-like-btn';
    const heartSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    heartSvg.setAttribute('viewBox', '0 0 24 24');
    heartSvg.setAttribute('aria-hidden', 'true');
    heartSvg.setAttribute('class', 'mwp-heart');
    const heartPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    heartPath.setAttribute('d', 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z');
    heartSvg.appendChild(heartPath);
    const likeText = document.createElement('span');
    likeBtn.append(heartSvg, likeText);

    const fireLikeBurst = () => {
      likeBtn.classList.remove('is-pop');
      void likeBtn.offsetWidth;
      likeBtn.classList.add('is-pop');
      const ring = document.createElement('span');
      ring.className = 'mwp-like-ring';
      likeBtn.appendChild(ring);
      const colors = ['#f472b6', '#fb7185', '#f9a8d4', '#fde047', '#e879f9', '#fda4af'];
      const sparks = [];
      for (let i = 0; i < 6; i += 1) {
        const sp = document.createElement('span');
        sp.className = 'mwp-like-spark';
        sp.style.setProperty('--a', `${i * 60 + 15}deg`);
        sp.style.setProperty('--c', colors[i % colors.length]);
        likeBtn.appendChild(sp);
        sparks.push(sp);
      }
      setTimeout(() => {
        likeBtn.classList.remove('is-pop');
        ring.remove();
        sparks.forEach(sp => sp.remove());
      }, 560);
    };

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
      likeText.textContent = liked ? 'Liked' : 'Like';
    };
    likeBtn.addEventListener('click', () => {
      const arr = readArr(LIKE_KEY);
      const nowLiked = !arr.includes(rawName);
      const next = nowLiked ? [...arr, rawName] : arr.filter(x => x !== rawName);
      writeArr(LIKE_KEY, next);
      syncLike();
      if (nowLiked) fireLikeBurst();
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

    right.append(likeBtn, laterBtn);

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
          chips.className = 'mwp-wb-group mwp-hl-bar';
          const lbl = document.createElement('span');
          lbl.className = 'mwp-hl-label';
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
