/* MewPocket Recommended / Up Next Grid + Autoplay Next Countdown.
 * Loaded on /watch/:name and /vault/watch/:name.
 * Strictly XSS-safe: all text rendered via textContent.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const AUTOPLAY_KEY = 'mwp_autoplay_next';
  const COUNTDOWN_SEC = 5;

  function loadAutoplay() {
    try {
      const v = localStorage.getItem(AUTOPLAY_KEY);
      return v === null ? true : v === '1';
    } catch {
      return true;
    }
  }

  function saveAutoplay(on) {
    try { localStorage.setItem(AUTOPLAY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  }

  function fmtSize(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GiB`;
    if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(0)} MiB`;
    return '';
  }

  function injectStyle() {
    if (document.getElementById('mwp-rec-style')) return;
    const s = document.createElement('style');
    s.id = 'mwp-rec-style';
    s.textContent = `
      .mwp-rec{width:min(1240px,100%);margin:24px auto 0;padding:0;font-variant-numeric:tabular-nums}
      .mwp-rec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
      .mwp-rec-title{margin:0;font-size:15px;font-weight:700;letter-spacing:-.01em;color:#f8f2fc;display:inline-flex;align-items:center;gap:8px}
      .mwp-rec-title::before{content:'';width:3px;height:15px;border-radius:999px;background:#f472b6}
      .mwp-rec-toggle{display:inline-flex;align-items:center;gap:7px;padding:5px 10px;border-radius:999px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);font-size:12px;font-weight:600;color:rgba(255,255,255,.86);cursor:pointer;user-select:none}
      .mwp-rec-toggle input{accent-color:#f472b6;cursor:pointer;width:14px;height:14px}
      .mwp-rec-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
      @media (max-width:960px){.mwp-rec-grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}}
      @media (max-width:640px){.mwp-rec-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}}
      .mwp-rec-card{display:flex;flex-direction:column;text-decoration:none;color:inherit;border-radius:14px;overflow:hidden;background:rgba(18,13,26,.82);border:1px solid rgba(255,255,255,.08);box-shadow:0 6px 20px rgba(0,0,0,.22);transition:transform .16s cubic-bezier(.22,1,.36,1),border-color .16s ease,box-shadow .16s ease}
      @media (hover:hover){.mwp-rec-card:hover{transform:translateY(-2px);border-color:rgba(244,114,182,.52);box-shadow:0 16px 34px rgba(0,0,0,.44),0 0 0 1px rgba(244,114,182,.16)}}
      .mwp-rec-card:focus-visible{transform:translateY(-2px);border-color:rgba(244,114,182,.55);box-shadow:0 14px 30px rgba(0,0,0,.42);outline:none}
      .mwp-rec-thumb{position:relative;aspect-ratio:16/9;background:radial-gradient(circle at 50% 40%,#261836,#0c0812);background-repeat:no-repeat;background-position:center;overflow:hidden;outline:1px solid oklch(1 0 0 / .1);outline-offset:-1px}
      @keyframes mwpRecShimmer{0%{background-position:-200% 0}100%{background-position:200% 0}}
      .mwp-rec-thumb.is-loading{background:linear-gradient(90deg,rgba(255,255,255,.04) 25%,rgba(244,114,182,.09) 50%,rgba(255,255,255,.04) 75%);background-size:200% 100%;animation:mwpRecShimmer 1.6s ease-in-out infinite}
      @media (prefers-reduced-motion:reduce){.mwp-rec-thumb.is-loading{animation:none}}
      .mwp-rec-thumb::before{content:'';position:absolute;inset:auto 0 0 0;height:42%;background:linear-gradient(180deg,transparent,rgba(8,5,13,.6));pointer-events:none}
      .mwp-rec-thumb::after{content:'';position:absolute;left:50%;top:50%;width:42px;height:42px;transform:translate(-50%,-50%) scale(.9);border-radius:999px;background:rgba(244,114,182,.92) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%231a0d1d'%3E%3Cpath d='M8 5.5v13l11-6.5z'/%3E%3C/svg%3E") center/18px no-repeat;box-shadow:0 8px 24px rgba(0,0,0,.5);opacity:0;transition:opacity .16s ease,transform .16s ease-out}
      @media (hover:hover){.mwp-rec-card:hover .mwp-rec-thumb::after{opacity:1;transform:translate(-50%,-50%) scale(1)}}
      .mwp-rec-card:focus-visible .mwp-rec-thumb::after{opacity:1;transform:translate(-50%,-50%) scale(1)}
      .mwp-rec-badge{position:absolute;right:8px;bottom:8px;z-index:1;padding:2px 7px;border-radius:6px;font-size:9.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:rgba(12,8,20,.78);border:1px solid rgba(255,255,255,.16);backdrop-filter:blur(6px);color:#f3e8ff}
      .mwp-rec-meta{padding:11px 12px 13px}
      .mwp-rec-name{font-size:13px;font-weight:650;line-height:1.35;letter-spacing:-.005em;color:#f8f4fb;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
      .mwp-rec-sub{margin-top:5px;font-size:11.5px;color:rgba(235,226,244,.62)}
      .mwp-ap-overlay{position:fixed;right:20px;bottom:20px;z-index:10080;width:min(330px,calc(100vw - 32px));padding:15px;border-radius:16px;background:rgba(14,10,20,.96);border:1px solid rgba(244,114,182,.5);box-shadow:0 20px 56px rgba(0,0,0,.62);backdrop-filter:blur(14px);color:#fff}
      .mwp-ap-label{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#f9a8d4;font-weight:700;margin-bottom:4px}
      .mwp-ap-title{font-size:13.5px;font-weight:650;margin-bottom:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .mwp-ap-actions{display:flex;gap:8px}
      .mwp-ap-btn{flex:1;min-height:36px;appearance:none;border:1px solid rgba(255,255,255,.16);border-radius:999px;padding:0 12px;font-size:12px;font-weight:650;cursor:pointer;background:rgba(255,255,255,.08);color:#fff}
      .mwp-ap-btn.is-primary{background:#f472b6;border-color:#f472b6;color:#1b1022}
      .mwp-ap-btn:focus-visible{outline:2px solid #f472b6;outline-offset:2px}
      @media (prefers-reduced-motion:reduce){.mwp-rec-card,.mwp-rec-thumb::after{transition:none}}
    `;
    document.head.appendChild(s);
  }

  function showAutoplayCountdown(nextItem) {
    const old = document.getElementById('mwpAutoplayBox');
    if (old) old.remove();
    let remaining = COUNTDOWN_SEC;

    const box = document.createElement('div');
    box.id = 'mwpAutoplayBox';
    box.className = 'mwp-ap-overlay';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Autoplay next video');

    const label = document.createElement('div');
    label.className = 'mwp-ap-label';
    label.textContent = `Up next in ${remaining}s`;

    const title = document.createElement('div');
    title.className = 'mwp-ap-title';
    title.textContent = nextItem.title || nextItem.name;

    const actions = document.createElement('div');
    actions.className = 'mwp-ap-actions';
    const playNow = document.createElement('button');
    playNow.type = 'button';
    playNow.className = 'mwp-ap-btn is-primary';
    playNow.textContent = 'Play Now';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mwp-ap-btn';
    cancel.textContent = 'Cancel';

    actions.append(playNow, cancel);
    box.append(label, title, actions);
    document.body.appendChild(box);

    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(timer);
        window.location.href = nextItem.watchUrl;
      } else {
        label.textContent = `Up next in ${remaining}s`;
      }
    }, 1000);

    playNow.addEventListener('click', () => {
      clearInterval(timer);
      window.location.href = nextItem.watchUrl;
    });
    cancel.addEventListener('click', () => {
      clearInterval(timer);
      box.remove();
    });
  }

  function mount() {
    const video = document.querySelector('video.plyr-player');
    const main = document.querySelector('main') || document.body;
    if (!video || document.getElementById('mwpRecommendations')) return;

    const fileName = (video.dataset && video.dataset.mwpFile)
      || (window.location.pathname.match(/\/(?:vault\/)?watch\/([^/?#]+)/i) || [])[1]
      || '';
    if (!fileName) return;

    injectStyle();
    let autoplay = loadAutoplay();
    let items = [];

    const section = document.createElement('section');
    section.id = 'mwpRecommendations';
    section.className = 'mwp-rec';
    section.hidden = true;

    const head = document.createElement('div');
    head.className = 'mwp-rec-head';
    const heading = document.createElement('h2');
    heading.className = 'mwp-rec-title';
    heading.textContent = 'Up Next · Recommended';

    const toggleLbl = document.createElement('label');
    toggleLbl.className = 'mwp-rec-toggle';
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.checked = autoplay;
    toggle.addEventListener('change', () => {
      autoplay = toggle.checked;
      saveAutoplay(autoplay);
    });
    toggleLbl.append(toggle, document.createTextNode('Autoplay next'));
    head.append(heading, toggleLbl);

    const grid = document.createElement('div');
    grid.className = 'mwp-rec-grid';
    section.append(head, grid);
    main.appendChild(section);

    video.addEventListener('ended', () => {
      if (!autoplay || !items.length) return;
      showAutoplayCountdown(items[0]);
    });

    fetch(`/api/recommendations/${encodeURIComponent(decodeURIComponent(fileName))}?limit=12`, {
      credentials: 'same-origin',
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        items = data && Array.isArray(data.items) ? data.items : [];
        if (!items.length) return;
        grid.replaceChildren();
        for (const it of items) {
          const card = document.createElement('a');
          card.className = 'mwp-rec-card';
          card.href = it.watchUrl;

          const thumb = document.createElement('div');
          thumb.className = 'mwp-rec-thumb is-loading';
          // Fetch storyboard metadata first so cards never fire a guaranteed-404
          // /api/poster probe for videos that only have a Discord storyboard sheet.
          // If a real single-frame poster exists (sm.poster === true), use it;
          // otherwise crop tile 1 from the 5x5 sheet using cols/rows metadata.
          const loadThumb = (attempt = 0) => {
            if (!thumb.isConnected && attempt > 0) return;
            fetch(`/api/storyboard/${encodeURIComponent(it.name)}`, { credentials: 'same-origin' })
              .then(async sr => ({ status: sr.status, ok: sr.ok, data: sr.ok ? await sr.json().catch(() => null) : null }))
              .then(({ status, data: sm }) => {
                if (!thumb.isConnected) return;
                if (sm && sm.ready !== false) {
                  if (sm.poster === true && sm.posterUrl) {
                    const img = new Image();
                    img.onload = () => {
                      thumb.style.backgroundImage = `url("${String(sm.posterUrl).replace(/["\\]/g, '\\$&')}")`;
                      thumb.style.backgroundSize = 'cover';
                      thumb.style.backgroundPosition = 'center';
                      thumb.classList.remove('is-loading');
                    };
                    img.onerror = () => applySheetCrop(sm);
                    img.src = sm.posterUrl;
                    return;
                  }
                  if (sm.sheet || it.thumbUrl) {
                    applySheetCrop(sm);
                    return;
                  }
                }
                if (status === 202 && attempt < 4) {
                  setTimeout(() => loadThumb(attempt + 1), 1500 * (attempt + 1));
                  return;
                }
                thumb.classList.remove('is-loading');
              })
              .catch(() => { thumb.classList.remove('is-loading'); });
          };
          const applySheetCrop = (sm) => {
            const sheet = sm.sheet || it.thumbUrl;
            if (!sheet) { thumb.classList.remove('is-loading'); return; }
            const cols = Math.max(1, Number(sm.cols) || 5);
            const rows = Math.max(1, Number(sm.rows) || 5);
            const tile = Number(sm.count) > 1 ? 1 : 0;
            const col = tile % cols;
            const row = Math.floor(tile / cols);
            const x = cols > 1 ? (col / (cols - 1)) * 100 : 0;
            const y = rows > 1 ? (row / (rows - 1)) * 100 : 0;
            thumb.style.backgroundImage = `url("${String(sheet).replace(/["\\]/g, '\\$&')}")`;
            thumb.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
            thumb.style.backgroundPosition = `${x}% ${y}%`;
            thumb.classList.remove('is-loading');
          };
          loadThumb(0);
          if (it.isDiscord) {
            const b = document.createElement('span');
            b.className = 'mwp-rec-badge';
            b.textContent = 'Discord';
            thumb.appendChild(b);
          }

          const meta = document.createElement('div');
          meta.className = 'mwp-rec-meta';
          const name = document.createElement('div');
          name.className = 'mwp-rec-name';
          name.textContent = String(it.title || it.name || '').replace(/[_]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
          const sub = document.createElement('div');
          sub.className = 'mwp-rec-sub';
          const viewText = Number(it.views) > 0
            ? (it.views === 1 ? '1 view' : `${it.views >= 1000 ? (it.views / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : it.views} views`)
            : '';
          const parts = [it.reason, viewText, fmtSize(it.size)].filter(Boolean);
          sub.textContent = parts.join(' · ');
          meta.append(name, sub);

          card.append(thumb, meta);
          grid.appendChild(card);
        }
        section.hidden = false;
      })
      .catch(() => {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
