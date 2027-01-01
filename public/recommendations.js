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
      .mwp-rec{width:min(1040px,100%);margin:22px auto 0;padding:0 4px}
      .mwp-rec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}
      .mwp-rec-title{margin:0;font-size:15px;font-weight:700;color:#f6f0fa}
      .mwp-rec-toggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:rgba(255,255,255,.78);cursor:pointer;user-select:none}
      .mwp-rec-toggle input{accent-color:#f472b6;cursor:pointer}
      .mwp-rec-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
      @media (max-width:520px){.mwp-rec-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}}
      .mwp-rec-card{display:flex;flex-direction:column;text-decoration:none;color:inherit;border-radius:12px;overflow:hidden;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.09);transition:transform .14s ease,border-color .14s ease,background-color .14s ease}
      .mwp-rec-card:hover{transform:translateY(-2px);background:rgba(255,255,255,.08);border-color:rgba(244,114,182,.45)}
      .mwp-rec-thumb{position:relative;aspect-ratio:16/9;background:#0d0914;overflow:hidden}
      .mwp-rec-thumb img{width:100%;height:100%;object-fit:cover;display:block}
      .mwp-rec-badge{position:absolute;right:6px;bottom:6px;padding:2px 6px;border-radius:6px;font-size:9.5px;font-weight:700;text-transform:uppercase;background:rgba(88,101,242,.88);color:#fff}
      .mwp-rec-meta{padding:8px 10px 10px}
      .mwp-rec-name{font-size:12.5px;font-weight:600;line-height:1.35;color:#fff;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
      .mwp-rec-sub{margin-top:4px;font-size:11px;color:rgba(255,255,255,.58)}
      .mwp-ap-overlay{position:fixed;right:20px;bottom:20px;z-index:10080;width:min(320px,calc(100vw - 32px));padding:14px;border-radius:14px;background:rgba(14,10,20,.96);border:1px solid rgba(244,114,182,.45);box-shadow:0 18px 50px rgba(0,0,0,.6);backdrop-filter:blur(12px);color:#fff}
      .mwp-ap-label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#f9a8d4;font-weight:700;margin-bottom:4px}
      .mwp-ap-title{font-size:13px;font-weight:600;margin-bottom:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .mwp-ap-actions{display:flex;gap:8px}
      .mwp-ap-btn{flex:1;appearance:none;border:1px solid rgba(255,255,255,.16);border-radius:999px;padding:7px 12px;font-size:12px;font-weight:600;cursor:pointer;background:rgba(255,255,255,.08);color:#fff}
      .mwp-ap-btn.is-primary{background:#f472b6;border-color:#f472b6;color:#1b1022}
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
          thumb.className = 'mwp-rec-thumb';
          // Crop a single frame from the storyboard sprite sheet using its
          // cols/rows metadata (tile 1 avoids black opening frames).
          fetch(`/api/storyboard/${encodeURIComponent(it.name)}`, { credentials: 'same-origin' })
            .then(sr => (sr.ok ? sr.json() : null))
            .then(sm => {
              if (!sm || sm.ready === false) return;
              const sheet = sm.sheet || it.thumbUrl;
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
            })
            .catch(() => {});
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
          name.textContent = it.title || it.name;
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
