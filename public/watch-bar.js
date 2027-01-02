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

  // Lucide-style vector icon helper (24x24, stroke-width 2, round caps/joins —
  // matches /vendor/plyr-lucide.svg).
  function lucideIcon(paths, cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '15');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (cls) svg.setAttribute('class', cls);
    for (const def of paths) {
      const el = document.createElementNS('http://www.w3.org/2000/svg', def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k !== 'tag') el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  const ICONS = {
    heart: [{ d: 'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z' }],
    bookmark: [{ d: 'm19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z' }],
    link: [
      { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' },
      { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' },
    ],
    check: [{ d: 'M20 6 9 17l-5-5' }],
    trash: [
      { d: 'M3 6h18' },
      { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' },
      { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' },
    ],
    x: [{ d: 'M18 6 6 18' }, { d: 'm6 6 12 12' }],
    download: [
      { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' },
      { d: 'm7 10 5 5 5-5' },
      { d: 'M12 15V3' },
    ],
  };

  function injectStyle() {
    if (document.getElementById('mwp-watch-bar-style')) return;
    const s = document.createElement('style');
    s.id = 'mwp-watch-bar-style';
    s.textContent = `
      .mwp-wb{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:12px 2px 0;padding:10px 0 14px;font-variant-numeric:tabular-nums}
      .mwp-wb-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:rgba(235,226,244,.68);font-size:13px;font-weight:500}
      .mwp-wb-views{letter-spacing:-.01em}
      .mwp-wb-dot{color:rgba(235,226,244,.32);user-select:none}
      .mwp-wb-tag{display:inline-flex;align-items:center;height:19px;padding:0 5px;border-radius:4px;font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:rgba(248,245,252,.78);border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.04);line-height:1}
      .mwp-wb-dock{display:inline-flex;align-items:center;border-radius:999px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.10);overflow:visible}
      .mwp-wb-btn{appearance:none;position:relative;min-height:34px;border:0;border-radius:0;padding:0 14px;background:transparent;color:rgba(248,245,252,.9);font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:background-color .14s ease,color .14s ease}
      .mwp-wb-btn:first-child{border-radius:999px 0 0 999px;padding-left:16px}
      .mwp-wb-btn:last-child{border-radius:0 999px 999px 0;padding-right:16px}
      .mwp-wb-btn:only-child{border-radius:999px}
      .mwp-wb-btn + .mwp-wb-btn::before{content:'';position:absolute;left:0;top:24%;bottom:24%;width:1px;background:rgba(255,255,255,.11);pointer-events:none}
      .mwp-wb-btn svg{width:15px;height:15px;flex:none;display:block;opacity:.88;transition:transform .16s ease,opacity .14s ease,fill .16s ease,stroke .16s ease}
      .mwp-wb-btn:hover{background:rgba(255,255,255,.09);color:#fff}
      .mwp-wb-btn:hover svg{opacity:1}
      .mwp-wb-btn:focus-visible{outline:2px solid #f472b6;outline-offset:-2px;z-index:1}
      .mwp-wb-btn:active svg{transform:scale(.88)}
      .mwp-wb-btn.is-active{color:#f9a8d4;background:rgba(244,114,182,.12)}
      .mwp-wb-btn.is-active svg{opacity:1;stroke:#f472b6;fill:#f472b6}
      .mwp-wb-btn.is-copied{color:#86efac}
      .mwp-wb-btn.is-copied svg{opacity:1;stroke:#86efac}
      .mwp-wb-btn.is-danger{color:rgba(252,165,165,.9)}
      .mwp-wb-btn.is-danger:hover{background:rgba(248,113,113,.16);color:#fecaca}
      .mwp-like-btn{overflow:visible}
      @keyframes mwpHeartPop{0%{transform:scale(1)}22%{transform:scale(.72)}52%{transform:scale(1.36) rotate(-6deg)}76%{transform:scale(.94) rotate(3deg)}100%{transform:scale(1) rotate(0)}}
      @keyframes mwpRingBurst{0%{transform:translate(-50%,-50%) scale(.35);opacity:.9}100%{transform:translate(-50%,-50%) scale(2.1);opacity:0}}
      @keyframes mwpSpark{0%{transform:translate(-50%,-50%) rotate(var(--a)) translateY(0) scale(1);opacity:1}100%{transform:translate(-50%,-50%) rotate(var(--a)) translateY(-20px) scale(0);opacity:0}}
      .mwp-like-btn.is-pop .mwp-heart{animation:mwpHeartPop .52s cubic-bezier(.22,1,.36,1)}
      .mwp-like-ring{position:absolute;left:23px;top:50%;width:18px;height:18px;border-radius:999px;border:2px solid #f472b6;pointer-events:none;animation:mwpRingBurst .48s ease-out forwards}
      .mwp-like-spark{position:absolute;left:23px;top:50%;width:4px;height:4px;border-radius:999px;background:var(--c,#f472b6);pointer-events:none;animation:mwpSpark .52s cubic-bezier(.22,1,.36,1) forwards}
      .mwp-saved-trigger{appearance:none;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:rgba(248,245,252,.88);font-size:12px;font-weight:600;cursor:pointer;font-variant-numeric:tabular-nums;transition:background-color .14s ease,border-color .14s ease}
      .mwp-saved-trigger:hover{background:rgba(255,255,255,.11);border-color:rgba(255,255,255,.22);color:#fff}
      .mwp-saved-trigger:focus-visible{outline:2px solid #f472b6;outline-offset:2px}
      .mwp-saved-trigger svg{width:14px;height:14px;stroke:#f472b6}
      .mwp-saved-count{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:rgba(244,114,182,.2);color:#fbcfe8;font-size:10.5px;font-weight:700}
      .mwp-saved-backdrop{position:fixed;inset:0;z-index:10070;background:rgba(6,3,12,.62);backdrop-filter:blur(6px);display:flex;justify-content:flex-end}
      .mwp-saved-drawer{width:min(380px,100vw);height:100%;background:rgba(16,10,24,.97);border-left:1px solid rgba(255,255,255,.12);display:flex;flex-direction:column;color:#f6f1fa;box-shadow:-20px 0 60px rgba(0,0,0,.5)}
      .mwp-saved-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:16px 18px;border-bottom:1px solid rgba(255,255,255,.09)}
      .mwp-saved-head h3{margin:0;font-size:15px;font-weight:700;display:inline-flex;align-items:center;gap:8px}
      .mwp-saved-head h3 svg{width:16px;height:16px;stroke:#f472b6}
      .mwp-saved-close{appearance:none;width:30px;height:30px;border-radius:999px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#f6f1fa;display:grid;place-items:center;cursor:pointer}
      .mwp-saved-close:hover{background:rgba(255,255,255,.12)}
      .mwp-saved-close:focus-visible{outline:2px solid #f472b6;outline-offset:2px}
      .mwp-saved-list{flex:1;overflow-y:auto;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
      .mwp-saved-item{display:grid;grid-template-columns:88px 1fr auto;align-items:center;gap:10px;padding:8px;border-radius:12px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.03);transition:background-color .14s ease,border-color .14s ease}
      .mwp-saved-item:hover{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.14)}
      .mwp-saved-thumb{width:88px;aspect-ratio:16/9;border-radius:8px;background:#0a0610;background-size:cover;background-position:center;display:block;flex:none}
      .mwp-saved-link{color:inherit;text-decoration:none;min-width:0;display:flex;flex-direction:column;gap:3px}
      .mwp-saved-title{font-size:12.5px;font-weight:600;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
      .mwp-saved-sub{font-size:11px;color:rgba(232,221,242,.56)}
      .mwp-saved-rm{appearance:none;width:28px;height:28px;border-radius:999px;border:0;background:transparent;color:rgba(232,221,242,.56);display:grid;place-items:center;cursor:pointer}
      .mwp-saved-rm:hover{background:rgba(248,113,113,.16);color:#fca5a5}
      .mwp-saved-rm:focus-visible{outline:2px solid #f472b6;outline-offset:1px}
      .mwp-saved-empty{padding:32px 16px;text-align:center;color:rgba(232,221,242,.6);font-size:13px;line-height:1.5}
      .mwp-saved-foot{padding:12px 16px;border-top:1px solid rgba(255,255,255,.08);display:flex;justify-content:space-between;align-items:center;font-size:12px;color:rgba(232,221,242,.56)}
      .mwp-saved-clear{appearance:none;border:0;background:transparent;color:rgba(252,165,165,.85);font-size:12px;font-weight:600;cursor:pointer;padding:4px 8px;border-radius:8px}
      .mwp-saved-clear:hover{background:rgba(248,113,113,.14);color:#fecaca}
      @media (pointer:coarse){.mwp-wb-btn{min-height:40px;padding:0 15px}}
      @media (prefers-reduced-motion:reduce){.mwp-wb-btn,.mwp-wb-btn svg,.mwp-saved-trigger,.mwp-saved-item{transition:none}.mwp-like-btn.is-pop .mwp-heart,.mwp-like-ring,.mwp-like-spark{animation:none;display:none}}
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
    left.className = 'mwp-wb-meta';
    const right = document.createElement('div');
    right.className = 'mwp-wb-dock';

    // Quiet inline metadata: "0 views · HD · CC" (no rainbow pills)
    const viewsBadge = document.createElement('span');
    viewsBadge.className = 'mwp-wb-views';
    viewsBadge.textContent = '0 views';
    viewsBadge.hidden = true;
    left.appendChild(viewsBadge);

    const makeDot = () => {
      const d = document.createElement('span');
      d.className = 'mwp-wb-dot';
      d.textContent = '·';
      d.setAttribute('aria-hidden', 'true');
      d.hidden = true;
      return d;
    };

    const hdDot = makeDot();
    const hdBadge = document.createElement('span');
    hdBadge.className = 'mwp-wb-tag';
    hdBadge.textContent = 'HD';
    hdBadge.hidden = true;
    left.append(hdDot, hdBadge);

    const ccDot = makeDot();
    const ccBadge = document.createElement('span');
    ccBadge.className = 'mwp-wb-tag';
    ccBadge.textContent = 'CC';
    ccBadge.hidden = true;
    left.append(ccDot, ccBadge);

    function syncMetaDots() {
      const hasViews = !viewsBadge.hidden;
      const hasHd = !hdBadge.hidden;
      const hasCc = !ccBadge.hidden;
      hdDot.hidden = !(hasViews && hasHd);
      ccDot.hidden = !((hasViews || hasHd) && hasCc);
    }

    // Unified Lucide icon action buttons inside the segmented dock
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mwp-wb-btn';
    copyBtn.setAttribute('aria-label', 'Copy timestamp link');
    let copyIconEl = lucideIcon(ICONS.link);
    const copyText = document.createElement('span');
    copyText.textContent = 'Copy';
    copyBtn.append(copyIconEl, copyText);
    let copyResetTimer = null;
    copyBtn.addEventListener('click', async () => {
      const t = Math.floor(video.currentTime || 0);
      const u = new URL(window.location.href);
      if (t > 0) u.searchParams.set('t', String(t));
      const text = u.toString();
      let copied = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch { /* fall through */ }
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand('copy');
          ta.remove();
        } catch { /* ignore */ }
      }
      if (copied) {
        const checkEl = lucideIcon(ICONS.check);
        copyIconEl.replaceWith(checkEl);
        copyIconEl = checkEl;
        copyBtn.classList.add('is-copied');
        copyText.textContent = t > 0 ? `Copied @ ${fmtTime(t)}` : 'Copied';
      } else {
        copyText.textContent = 'Failed';
      }
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(() => {
        const linkEl = lucideIcon(ICONS.link);
        copyIconEl.replaceWith(linkEl);
        copyIconEl = linkEl;
        copyBtn.classList.remove('is-copied');
        copyText.textContent = 'Copy';
      }, 1800);
    });

    const likeBtn = document.createElement('button');
    likeBtn.type = 'button';
    likeBtn.className = 'mwp-wb-btn mwp-like-btn';
    const heartSvg = lucideIcon(ICONS.heart, 'mwp-heart');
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
    let signedIn = null; // null = unknown, true/false after initial sync probe
    const syncRemote = (name, patch) => {
      if (!name || signedIn === false) return;
      fetch(`/api/user/video-state/${encodeURIComponent(name)}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
        .then(r => { if (r.status === 401) signedIn = false; else if (r.ok) signedIn = true; })
        .catch(() => { /* keep optimistic localStorage state */ });
    };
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
      syncRemote(rawName, { liked: nowLiked });
    });
    syncLike();

    // Top-bar "Saved (N)" drawer trigger — makes Watch Later actually accessible
    let savedTrigger = null;
    let savedCountEl = null;
    const topbar = document.querySelector('.watch-topbar');
    if (topbar) {
      savedTrigger = document.createElement('button');
      savedTrigger.type = 'button';
      savedTrigger.className = 'mwp-saved-trigger';
      savedTrigger.setAttribute('aria-label', 'Open saved videos');
      savedCountEl = document.createElement('span');
      savedCountEl.className = 'mwp-saved-count';
      savedTrigger.append(lucideIcon(ICONS.bookmark), elText('Saved'), savedCountEl);
      savedTrigger.addEventListener('click', openSavedDrawer);
      topbar.appendChild(savedTrigger);
    }

    function elText(t) {
      const sp = document.createElement('span');
      sp.textContent = t;
      return sp;
    }

    function syncSavedTrigger() {
      if (!savedTrigger) return;
      const list = readArr(LATER_KEY).filter(x => x && x.fileName && x.watchUrl);
      savedTrigger.hidden = list.length === 0;
      if (savedCountEl) savedCountEl.textContent = String(list.length);
    }

    function openSavedDrawer() {
      const existing = document.getElementById('mwpSavedBackdrop');
      if (existing) { existing.remove(); return; }
      const prevFocus = document.activeElement;
      const backdrop = document.createElement('div');
      backdrop.id = 'mwpSavedBackdrop';
      backdrop.className = 'mwp-saved-backdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-label', 'Saved videos');

      const drawer = document.createElement('aside');
      drawer.className = 'mwp-saved-drawer';

      const head = document.createElement('div');
      head.className = 'mwp-saved-head';
      const title = document.createElement('h3');
      title.append(lucideIcon(ICONS.bookmark), elText('Watch Later'));
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mwp-saved-close';
      closeBtn.setAttribute('aria-label', 'Close saved videos');
      closeBtn.appendChild(lucideIcon(ICONS.x));
      head.append(title, closeBtn);

      const listEl = document.createElement('div');
      listEl.className = 'mwp-saved-list';
      const foot = document.createElement('div');
      foot.className = 'mwp-saved-foot';
      const footInfo = document.createElement('span');
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'mwp-saved-clear';
      clearBtn.textContent = 'Clear all';
      foot.append(footInfo, clearBtn);

      function closeDrawer() {
        document.removeEventListener('keydown', onEsc);
        backdrop.remove();
        if (prevFocus && typeof prevFocus.focus === 'function') {
          try { prevFocus.focus(); } catch { /* ignore */ }
        }
      }
      function onEsc(e) {
        if (e.key === 'Escape') { e.stopPropagation(); closeDrawer(); }
      }
      closeBtn.addEventListener('click', closeDrawer);
      backdrop.addEventListener('click', e => { if (e.target === backdrop) closeDrawer(); });
      document.addEventListener('keydown', onEsc);

      function renderList() {
        const items = readArr(LATER_KEY).filter(x => x && x.fileName && x.watchUrl);
        listEl.replaceChildren();
        footInfo.textContent = items.length === 1 ? '1 saved in this browser' : `${items.length} saved in this browser`;
        clearBtn.hidden = !items.length;
        if (!items.length) {
          const empty = document.createElement('p');
          empty.className = 'mwp-saved-empty';
          empty.textContent = 'No saved videos yet. Click Save under any video to bookmark it here.';
          listEl.appendChild(empty);
          return;
        }
        for (const it of items) {
          const row = document.createElement('div');
          row.className = 'mwp-saved-item';
          const thumb = document.createElement('a');
          thumb.href = it.watchUrl;
          thumb.className = 'mwp-saved-thumb';
          thumb.setAttribute('aria-hidden', 'true');
          thumb.tabIndex = -1;
          fetch(`/api/storyboard/${encodeURIComponent(it.fileName)}`, { credentials: 'same-origin' })
            .then(r => (r.ok ? r.json() : null))
            .then(sm => {
              if (!thumb.isConnected || !sm || sm.ready === false || !sm.sheet) return;
              const cols = Math.max(1, Number(sm.cols) || 5);
              const rows = Math.max(1, Number(sm.rows) || 5);
              const tile = Number(sm.count) > 1 ? 1 : 0;
              const col = tile % cols;
              const rw = Math.floor(tile / cols);
              thumb.style.backgroundImage = `url("${String(sm.sheet).replace(/["\\]/g, '\\$&')}")`;
              thumb.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
              thumb.style.backgroundPosition = `${cols > 1 ? (col / (cols - 1)) * 100 : 0}% ${rows > 1 ? (rw / (rows - 1)) * 100 : 0}%`;
            })
            .catch(() => {});

          const link = document.createElement('a');
          link.href = it.watchUrl;
          link.className = 'mwp-saved-link';
          const name = document.createElement('span');
          name.className = 'mwp-saved-title';
          name.textContent = String(it.title || it.fileName).replace(/[_]+/g, ' ').trim();
          const sub = document.createElement('span');
          sub.className = 'mwp-saved-sub';
          sub.textContent = it.fileName === rawName ? 'Currently watching' : 'Open video';
          link.append(name, sub);

          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'mwp-saved-rm';
          rm.setAttribute('aria-label', `Remove ${it.title || it.fileName} from Watch Later`);
          rm.appendChild(lucideIcon(ICONS.x));
          rm.addEventListener('click', () => {
            const next = readArr(LATER_KEY).filter(x => x && x.fileName !== it.fileName);
            writeArr(LATER_KEY, next);
            syncLater();
            syncSavedTrigger();
            renderList();
            syncRemote(it.fileName, { watchLater: false });
          });

          row.append(thumb, link, rm);
          listEl.appendChild(row);
        }
      }

      clearBtn.addEventListener('click', () => {
        const prev = readArr(LATER_KEY).filter(x => x && x.fileName);
        writeArr(LATER_KEY, []);
        syncLater();
        syncSavedTrigger();
        renderList();
        prev.forEach(it => syncRemote(it.fileName, { watchLater: false }));
      });

      renderList();
      drawer.append(head, listEl, foot);
      backdrop.appendChild(drawer);
      document.body.appendChild(backdrop);
      closeBtn.focus();
    }

    const laterBtn = document.createElement('button');
    laterBtn.type = 'button';
    laterBtn.className = 'mwp-wb-btn';
    const bookmarkSvg = lucideIcon(ICONS.bookmark);
    const laterText = document.createElement('span');
    laterBtn.append(bookmarkSvg, laterText);
    const syncLater = () => {
      const saved = readArr(LATER_KEY).some(x => x && x.fileName === rawName);
      laterBtn.classList.toggle('is-active', saved);
      laterBtn.setAttribute('aria-pressed', saved ? 'true' : 'false');
      laterText.textContent = saved ? 'Saved' : 'Save';
      laterBtn.setAttribute('aria-label', saved ? 'Remove from Watch Later' : 'Save to Watch Later');
      syncSavedTrigger();
    };
    laterBtn.addEventListener('click', () => {
      const arr = readArr(LATER_KEY);
      const exists = arr.some(x => x && x.fileName === rawName);
      const next = exists
        ? arr.filter(x => x && x.fileName !== rawName)
        : [{ fileName: rawName, title: pageTitle.trim(), watchUrl: window.location.pathname }, ...arr].slice(0, 40);
      writeArr(LATER_KEY, next);
      syncLater();
      syncRemote(rawName, { watchLater: !exists });
    });
    syncLater();

    // Hydrate Likes & Watch Later from Supabase when signed in (optimistic
    // localStorage stays the instant fallback for anonymous viewers).
    fetch('/api/user/video-state', { credentials: 'same-origin' })
      .then(r => {
        if (r.status === 401) { signedIn = false; return null; }
        if (!r.ok) return null;
        signedIn = true;
        return r.json();
      })
      .then(data => {
        if (!data || !Array.isArray(data.items) || !data.items.length) return;
        const likeSet = new Set(readArr(LIKE_KEY));
        const laterMap = new Map(readArr(LATER_KEY).filter(x => x && x.fileName).map(x => [x.fileName, x]));
        for (const it of data.items) {
          if (!it || !it.file_name) continue;
          if (it.liked === true) likeSet.add(it.file_name);
          else if (it.liked === false) likeSet.delete(it.file_name);
          if (it.watch_later === true && !laterMap.has(it.file_name)) {
            const watchUrl = isVault
              ? `/vault/watch/${encodeURIComponent(it.file_name)}`
              : `/watch/${encodeURIComponent(it.file_name)}`;
            laterMap.set(it.file_name, { fileName: it.file_name, title: it.file_name, watchUrl });
          } else if (it.watch_later === false) {
            laterMap.delete(it.file_name);
          }
        }
        writeArr(LIKE_KEY, Array.from(likeSet));
        writeArr(LATER_KEY, Array.from(laterMap.values()).slice(0, 40));
        syncLike();
        syncLater();

        // Auto-resume ("Continue watching") when no explicit ?t= param is present.
        const hasUrlTime = new URLSearchParams(window.location.search).has('t');
        const curState = data.items.find(x => x && x.file_name === rawName);
        if (!hasUrlTime && curState && Number(curState.position_sec) >= 5) {
          const pos = Number(curState.position_sec);
          const dur = Number(curState.duration_sec) || 0;
          if (!dur || pos / dur < 0.95) {
            const doResume = () => {
              if ((video.currentTime || 0) < 3) {
                try { video.currentTime = pos; } catch { /* ignore */ }
              }
            };
            if (video.readyState >= 1) doResume();
            else video.addEventListener('loadedmetadata', doResume, { once: true });
          }
        }
      })
      .catch(() => {});

    // Periodically save playback position for Continue Watching (signed-in only).
    if (rawName) {
      let lastSavedPos = 0;
      const saveProgress = () => {
        if (signedIn !== true) return;
        const pos = Math.floor(Number(video.currentTime) || 0);
        const dur = Math.floor(Number(video.duration) || 0);
        if (pos < 5 || !dur) return;
        const storedPos = (pos / dur > 0.95) ? 0 : pos;
        if (Math.abs(storedPos - lastSavedPos) < 5) return;
        lastSavedPos = storedPos;
        syncRemote(rawName, { positionSec: storedPos, durationSec: dur });
      };
      video.addEventListener('pause', saveProgress);
      video.addEventListener('ended', () => {
        if (signedIn === true && video.duration > 0) {
          syncRemote(rawName, { positionSec: 0, durationSec: Math.floor(video.duration) });
        }
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) saveProgress();
      });
      setInterval(() => {
        if (!video.paused && !document.hidden) saveProgress();
      }, 10_000);
    }

    right.append(likeBtn, laterBtn, copyBtn);

    // Direct Delete button on Vault watch page (owner-only action, confirmed)
    if (isVault && fileName) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mwp-wb-btn is-danger';
      const delIcon = lucideIcon(ICONS.trash);
      const delText = document.createElement('span');
      delText.textContent = 'Delete';
      delBtn.append(delIcon, delText);
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete "${fileName}" permanently? This cannot be undone.`)) return;
        delBtn.disabled = true;
        delText.textContent = 'Deleting…';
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
          delText.textContent = 'Failed';
          delBtn.disabled = false;
        } catch {
          delText.textContent = 'Failed';
          delBtn.disabled = false;
        }
      });
      right.appendChild(delBtn);
    }

    bar.append(left, right);
    fig.appendChild(bar);

    // Add a crisp Lucide download icon to the primary Download button so it
    // matches the icon language of the action dock below.
    const dlLink = fig.querySelector('figcaption nav a[href*="download=1"]');
    if (dlLink && !dlLink.querySelector('svg')) {
      dlLink.insertBefore(lucideIcon(ICONS.download), dlLink.firstChild);
    }

    video.addEventListener('loadedmetadata', () => {
      if ((video.videoHeight || 0) >= 720) {
        hdBadge.hidden = false;
        syncMetaDots();
      }
    });
    if (fileName) {
      const encName = encodeURIComponent(decodeURIComponent(fileName));
      fetch(`/api/subtitles/${encName}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          const hasReady = Boolean(data && Array.isArray(data.tracks) && data.tracks.some(t => t.status === 'ready'));
          if (hasReady) {
            ccBadge.hidden = false;
            syncMetaDots();
          }
        })
        .catch(() => {});

      fetch(`/api/views/${encName}`, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data && data.label) {
            viewsBadge.textContent = data.label;
            viewsBadge.hidden = false;
            syncMetaDots();
          }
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
              syncMetaDots();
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
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
