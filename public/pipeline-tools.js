/* MewPocket Pipeline Tools:
 * - Compact floating pill ("Pipeline · Search") on Vault & Library pages.
 * - Tab 1: Live Pipeline Status (encodes, Discord HLS, subtitles, orphan GC).
 * - Tab 2: Spoken-Word Transcript Search (jumps straight to ?t=<seconds>).
 * - Strictly XSS-safe: all dynamic text rendered via textContent.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const STYLE_ID = 'mwp-pipeline-tools-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = `
      .mwp-pt-pill{position:fixed;left:16px;right:auto;bottom:16px;z-index:9900;display:flex;align-items:center;gap:6px;padding:6px;border-radius:999px;background:rgba(15,12,22,.94);border:1px solid rgba(255,255,255,.2);box-shadow:0 12px 32px rgba(0,0,0,.5);backdrop-filter:blur(12px)}
      .mwp-pt-btn{appearance:none;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:7px 14px;font-size:12.5px;font-weight:600;line-height:1.1;color:#ffffff;background:rgba(255,255,255,.09);cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease}
      .mwp-pt-btn:hover,.mwp-pt-btn:focus-visible{background:rgba(244,114,182,.26);border-color:rgba(244,114,182,.65);outline:none}
      @media (max-width:600px){.mwp-pt-pill{left:10px;bottom:10px;padding:5px}.mwp-pt-btn{padding:6px 10px;font-size:11.5px}}
      .mwp-pt-overlay{position:fixed;inset:0;z-index:10100;background:rgba(0,0,0,.62);display:flex;align-items:center;justify-content:center;padding:16px}
      .mwp-pt-modal{width:min(640px,100%);max-height:82vh;display:flex;flex-direction:column;border-radius:16px;background:rgba(14,11,20,.97);border:1px solid rgba(255,255,255,.16);color:#f6f0fa;box-shadow:0 24px 70px rgba(0,0,0,.65);overflow:hidden;font-family:inherit}
      .mwp-pt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-bottom:1px solid rgba(255,255,255,.1)}
      .mwp-pt-tabs{display:flex;gap:6px}
      .mwp-pt-tab{appearance:none;border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:5px 12px;font-size:12px;font-weight:600;color:#d9cfe3;background:transparent;cursor:pointer}
      .mwp-pt-tab.is-active{background:#f472b6;border-color:#f472b6;color:#1b1022}
      .mwp-pt-close{border:0;background:transparent;color:#fff;font-size:20px;cursor:pointer;padding:2px 6px}
      .mwp-pt-body{flex:1;overflow-y:auto;padding:14px 16px;font-size:13px}
      .mwp-pt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:14px}
      .mwp-pt-card{padding:10px 12px;border-radius:12px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08)}
      .mwp-pt-card strong{display:block;font-size:16px;color:#fff}
      .mwp-pt-card span{font-size:11px;color:rgba(255,255,255,.62)}
      .mwp-pt-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:6px;font-size:12px}
      .mwp-pt-badge{padding:2px 7px;border-radius:999px;font-size:10px;font-weight:700;text-transform:uppercase;background:rgba(255,255,255,.12)}
      .mwp-pt-badge.is-running{background:rgba(244,114,182,.25);color:#f9a8d4}
      .mwp-pt-badge.is-done{background:rgba(52,211,153,.2);color:#6ee7b7}
      .mwp-pt-badge.is-failed{background:rgba(248,113,113,.25);color:#fca5a5}
      .mwp-pt-input{width:100%;box-sizing:border-box;padding:9px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#fff;font-size:13px;margin-bottom:12px}
      .mwp-pt-hit{display:block;text-decoration:none;color:inherit;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.08);margin-bottom:8px}
      .mwp-pt-hit:hover{background:rgba(244,114,182,.14);border-color:rgba(244,114,182,.4)}
      .mwp-pt-hit strong{display:block;font-size:13px;color:#fff;margin-bottom:3px}
      .mwp-pt-hit span{font-size:12px;color:rgba(255,255,255,.72)}
      .mwp-pt-empty{color:rgba(255,255,255,.58);font-size:12px;text-align:center;padding:18px 0}
    `;
    document.head.appendChild(s);
  }

  function fmtSec(sec) {
    const t = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(t / 60);
    const s = t % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function fmtGiB(bytes) {
    return `${((Number(bytes) || 0) / (1024 ** 3)).toFixed(2)} GiB`;
  }

  function fmtAgo(ms) {
    const diff = Math.max(0, Date.now() - (Number(ms) || Date.now()));
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    return `${Math.floor(min / 60)}h ago`;
  }

  function friendlyState(state) {
    if (state === 'running') return 'Converting video';
    if (state === 'pending') return 'Queued';
    if (state === 'done') return 'Ready';
    if (state === 'failed') return 'Needs attention';
    return state || 'Unknown';
  }

  function openModal(initialTab) {
    injectStyle();
    const existing = document.getElementById('mwpPipelineModal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'mwpPipelineModal';
    overlay.className = 'mwp-pt-overlay';
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });

    const modal = document.createElement('div');
    modal.className = 'mwp-pt-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', 'Pipeline & Transcript Search');

    const head = document.createElement('div');
    head.className = 'mwp-pt-head';
    const tabs = document.createElement('div');
    tabs.className = 'mwp-pt-tabs';
    const tabStatus = document.createElement('button');
    tabStatus.type = 'button';
    tabStatus.className = 'mwp-pt-tab';
    tabStatus.textContent = 'Video Status';
    const tabSearch = document.createElement('button');
    tabSearch.type = 'button';
    tabSearch.className = 'mwp-pt-tab';
    tabSearch.textContent = 'Search Video Speech';
    tabs.append(tabStatus, tabSearch);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mwp-pt-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => overlay.remove());
    head.append(tabs, closeBtn);

    const body = document.createElement('div');
    body.className = 'mwp-pt-body';
    modal.append(head, body);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    function renderStatus() {
      tabStatus.classList.add('is-active');
      tabSearch.classList.remove('is-active');
      body.replaceChildren();
      const loading = document.createElement('p');
      loading.className = 'mwp-pt-empty';
      loading.textContent = 'Loading pipeline status...';
      body.appendChild(loading);

      fetch('/api/pipeline/status', { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
        .then(data => {
          body.replaceChildren();
          const grid = document.createElement('div');
          grid.className = 'mwp-pt-grid';
          const hls = data.discordHls || {};
          const subs = data.subtitles || {};
          const hf = data.hf || {};
          const cards = [
            ['Videos on Discord', `${hls.sampledFiles || 0}`],
            ['HF Freed', fmtGiB(hf.droppedBytes || 0)],
            ['HF Remaining', fmtGiB(hf.remainingBytes || 0)],
            ['CC Ready / Queued', `${subs.ready || 0} / ${(subs.pending || 0) + (subs.running || 0)}`],
          ];
          for (const [label, value] of cards) {
            const c = document.createElement('div');
            c.className = 'mwp-pt-card';
            const st = document.createElement('strong');
            st.textContent = value;
            const sp = document.createElement('span');
            sp.textContent = label;
            c.append(st, sp);
            grid.appendChild(c);
          }
          body.appendChild(grid);

          const totalHf = (hf.droppedBytes || 0) + (hf.remainingBytes || 0);
          if (totalHf > 0) {
            const pct = Math.min(100, Math.round(((hf.droppedBytes || 0) / totalHf) * 100));
            const progWrap = document.createElement('div');
            progWrap.className = 'mwp-pt-card';
            progWrap.style.marginBottom = '12px';
            const lbl = document.createElement('span');
            lbl.textContent = `Moved to Discord / Freed from Hugging Face: ${pct}%`;
            const track = document.createElement('div');
            track.style.cssText = 'height:7px;border-radius:999px;background:rgba(255,255,255,.12);overflow:hidden;margin-top:6px';
            const fill = document.createElement('div');
            fill.style.cssText = `height:100%;width:${pct}%;background:linear-gradient(90deg,#f472b6,#34d399);border-radius:999px`;
            track.appendChild(fill);
            progWrap.append(lbl, track);
            body.appendChild(progWrap);
          }

          const jobs = Array.isArray(data.jobs) ? data.jobs : [];
          if (!jobs.length) {
            const empty = document.createElement('p');
            empty.className = 'mwp-pt-empty';
            empty.textContent = 'No recent encoding jobs.';
            body.appendChild(empty);
            return;
          }
          for (const j of jobs) {
            const row = document.createElement('div');
            row.className = 'mwp-pt-row';
            const name = document.createElement('span');
            const ago = j.updated_at ? ` · ${fmtAgo(j.updated_at)}` : '';
            name.textContent = j.name + ago;
            const badge = document.createElement('span');
            badge.className = 'mwp-pt-badge is-' + (j.state || 'pending');
            badge.textContent = friendlyState(j.state);
            row.append(name, badge);
            body.appendChild(row);
          }
        })
        .catch(() => {
          body.replaceChildren();
          const err = document.createElement('p');
          err.className = 'mwp-pt-empty';
          err.textContent = 'Sign in to view live pipeline status.';
          body.appendChild(err);
        });
    }

    function renderSearch() {
      tabSearch.classList.add('is-active');
      tabStatus.classList.remove('is-active');
      body.replaceChildren();
      const input = document.createElement('input');
      input.type = 'search';
      input.className = 'mwp-pt-input';
      input.placeholder = 'Search spoken words inside videos...';
      const resultsEl = document.createElement('div');
      const hint = document.createElement('p');
      hint.className = 'mwp-pt-empty';
      hint.textContent = 'Type at least 2 characters to search transcripts.';
      resultsEl.appendChild(hint);
      body.append(input, resultsEl);
      input.focus();

      let timer = null;
      input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        if (q.length < 2) {
          resultsEl.replaceChildren(hint);
          return;
        }
        timer = setTimeout(() => {
          const scope = window.location.pathname.includes('vault') ? '&scope=mine' : '';
          fetch(`/api/subtitles/search?q=${encodeURIComponent(q)}${scope}`, { credentials: 'same-origin' })
            .then(r => (r.ok ? r.json() : { results: [] }))
            .then(data => {
              resultsEl.replaceChildren();
              const hits = Array.isArray(data.results) ? data.results : [];
              if (!hits.length) {
                const empty = document.createElement('p');
                empty.className = 'mwp-pt-empty';
                empty.textContent = 'No matching spoken words found.';
                resultsEl.appendChild(empty);
                return;
              }
              for (const h of hits) {
                const a = document.createElement('a');
                a.className = 'mwp-pt-hit';
                a.href = h.watchUrl;
                const st = document.createElement('strong');
                st.textContent = `${h.originalName || h.fileName} · ${fmtSec(h.t)}`;
                const sp = document.createElement('span');
                sp.textContent = h.snippet || '';
                a.append(st, sp);
                resultsEl.appendChild(a);
              }
            })
            .catch(() => {});
        }, 250);
      });
    }

    tabStatus.addEventListener('click', renderStatus);
    tabSearch.addEventListener('click', renderSearch);
    if (initialTab === 'search') renderSearch();
    else renderStatus();
  }

  function mountPill() {
    // Show ONLY on Vault / Admin pages — never clutter public home, albums, login, or watch pages.
    const p = window.location.pathname || '';
    if (!/^\/(vault|admin)(\/|$)/i.test(p)) return;
    if (/^\/vault\/watch\//i.test(p)) return;
    if (document.body.classList.contains('watch-page')) return;
    if (document.getElementById('mwpPipelinePill')) return;
    injectStyle();
    const pill = document.createElement('div');
    pill.id = 'mwpPipelinePill';
    pill.className = 'mwp-pt-pill';
    const b1 = document.createElement('button');
    b1.type = 'button';
    b1.className = 'mwp-pt-btn';
    b1.title = 'Check video encoding, Discord migration, and subtitle status';
    b1.setAttribute('aria-label', 'Video Status: check encoding, Discord, and subtitle progress');
    b1.textContent = '⚙ Video Status';
    b1.addEventListener('click', () => openModal('status'));
    const b2 = document.createElement('button');
    b2.type = 'button';
    b2.className = 'mwp-pt-btn';
    b2.title = 'Search spoken words inside video subtitles and jump to that moment';
    b2.setAttribute('aria-label', 'Search Video Speech: search spoken words inside video subtitles');
    b2.textContent = '⌕ Search Speech';
    b2.addEventListener('click', () => openModal('search'));
    pill.append(b1, b2);
    // Mount cleanly inside the header/nav if available so nothing overlaps cards.
    const navHost = document.querySelector('header nav, .topbar, .site-nav, .vault-head-actions');
    if (navHost) {
      pill.style.position = 'static';
      pill.style.boxShadow = 'none';
      pill.style.padding = '3px';
      navHost.appendChild(pill);
    } else {
      document.body.appendChild(pill);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountPill);
  else mountPill();

  window.MewPipelineTools = { openModal };
})();
